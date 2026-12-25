
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type CapabilityHost, type CustomProviderDeclaration } from "../../shared/src/runtime";

const MODELS_YAML_NAME = "models.yml";

/** One bundled omp provider whose bundled models must resolve through the
 * proxy host. Explicit blocks pin each model's wire api; wide-scope blocks
 * cover providers whose internal api is not in omp's models.yml api enum. */
export type ModelsProxyBuiltinProvider =
  | { id: string; api: string; models: readonly { id: string; api: string }[] }
  | { id: string; wideScope: true; modelIds: readonly string[] };

/** One scalar/array/nested-map value in an alias model's `compat` block. */
export type ModelsProxyCompatValue =
  | boolean
  | number
  | string
  | null
  | readonly string[]
  | { readonly [key: string]: ModelsProxyCompatValue };

/** Alias model `compat` overrides, serialized deterministically into models.yml. */
export type ModelsProxyCompat = { readonly [key: string]: ModelsProxyCompatValue };

/** One logical alias model in proxy alias mode. */
export type ModelsProxyAliasModel = {
  id: string;
  api?: string;
  name?: string;
  reasoning?: boolean;
  input?: readonly string[];
  contextWindow?: number;
  maxTokens?: number;
  upstreamProvider?: string;
  upstreamBaseUrl?: string;
  compat?: ModelsProxyCompat;
};

/** One logical alias provider block in proxy alias mode. */
export type ModelsProxyAliasProvider = {
  alias: string;
  api: string | null;
  models?: readonly ModelsProxyAliasModel[];
  wideScopeModelIds?: readonly string[];
  upstreamProvider?: string;
  upstreamBaseUrl?: string;
};

/** Proxy-mode synthesis: every provider block points at the LLM proxy host
 * instead of its real upstream and pins SSE-only models. */
export type ModelsProxyMode = {
  host: string;
  builtinProviders?: readonly ModelsProxyBuiltinProvider[];
  aliases?: readonly ModelsProxyAliasProvider[];
};

function proxyProviderBaseUrl(proxyMode: ModelsProxyMode, providerId: string): string {
  const host = proxyMode.host.trim().replace(/\/+$/, "");
  if (host === "") {
    throw new Error("models-synthesis: proxy mode requires a non-empty host");
  }
  return `https://${host}/${encodeURIComponent(providerId)}`;
}

const TOP_LEVEL_KEY_RE = /^[A-Za-z0-9_-]+:\s*(?:#.*)?$/;

const PROVIDER_KEY_RE = /^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/;

function yamlQuote(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/g, (char) => {
      return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
    });
  return `"${escaped}"`;
}

function capabilityHostBlock(host: CapabilityHost, proxyMode?: ModelsProxyMode): string {
  const lines = [`  ${host.id}:`];
  lines.push(
    proxyMode === undefined
      ? `    baseUrl: ${host.baseUrl}`
      : `    baseUrl: ${yamlQuote(proxyProviderBaseUrl(proxyMode, host.id))}`,
  );
  lines.push(`    api: ${host.api}`);
  lines.push("    auth: oauth");
  lines.push("    models:");
  for (const model of host.models) {
    lines.push(`      - id: ${model.id}`);
    lines.push(`        name: ${model.name}`);
    lines.push(`        reasoning: ${model.reasoning}`);
    lines.push(`        input: [${[...model.input].join(", ")}]`);
    lines.push(`        contextWindow: ${model.contextWindow}`);
    lines.push(`        maxTokens: ${model.maxTokens}`);
    if (proxyMode !== undefined) lines.push("        preferWebsockets: false");
  }
  return lines.join("\n");
}

/**
 * Generate the COMPLETE base models.yml from the selected image's capability
 * hosts: a top-level `providers:` map with one entry per host, in host order.
 * Deterministic bytes (pure function of the registry data). This is the base
 * the custom-provider merge lands in — capability hosts are runtime
 * capabilities of the image, never App configuration.
 */
function builtinProviderBlock(
  provider: ModelsProxyBuiltinProvider,
  proxyMode: ModelsProxyMode,
): string {
  const lines = [
    `  ${provider.id}:`,
    `    baseUrl: ${yamlQuote(proxyProviderBaseUrl(proxyMode, provider.id))}`,
  ];
  if ("wideScope" in provider) {
    // why: omp's models.yml api enum omits this provider's internal api, so an
    // explicit api:/models: block cannot be expressed; modelOverrides pins SSE-only.
    lines.push("    auth: oauth");
    const modelIds = [...new Set(provider.modelIds.filter((id) => id !== ""))];
    if (modelIds.length > 0) {
      lines.push("    modelOverrides:");
      for (const modelId of modelIds) {
        lines.push(`      ${yamlQuote(modelId)}:`);
        lines.push("        preferWebsockets: false");
      }
    }
    return lines.join("\n");
  }
  lines.push(`    api: ${provider.api}`);
  lines.push("    auth: oauth");
  lines.push("    models:");
  for (const model of provider.models) {
    lines.push(`      - id: ${model.id}`);
    lines.push(`        api: ${model.api}`);
    lines.push("        preferWebsockets: false");
  }
  return lines.join("\n");
}

const COMPAT_SAFE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const COMPAT_RESERVED_KEYS: Readonly<Record<string, true>> = {
  true: true,
  false: true,
  null: true,
  yes: true,
  no: true,
  on: true,
  off: true,
  "~": true,
};

function compatKey(key: string): string {
  return COMPAT_SAFE_KEY_RE.test(key) && COMPAT_RESERVED_KEYS[key.toLowerCase()] !== true
    ? key
    : yamlQuote(key);
}

function compatEntries(map: ModelsProxyCompat): Array<[string, ModelsProxyCompatValue]> {
  return Object.keys(map)
    .sort()
    .flatMap((key): Array<[string, ModelsProxyCompatValue]> => {
      const value = map[key];
      return value === undefined ? [] : [[key, value]];
    });
}

function compatValueLines(key: string, value: ModelsProxyCompatValue, indent: number): string[] {
  const label = `${" ".repeat(indent)}${compatKey(key)}:`;
  if (typeof value === "boolean") return [`${label} ${value ? "true" : "false"}`];
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`models-synthesis: compat field \`${key}\` must be a finite number`);
    }
    return [`${label} ${String(value)}`];
  }
  if (typeof value === "string") return [`${label} ${yamlQuote(value)}`];
  if (value === null) return [`${label} null`];
  if (Array.isArray(value)) {
    const items = (value as readonly string[]).map((item) => yamlQuote(item));
    return [`${label} [${items.join(", ")}]`];
  }
  const entries = compatEntries(value as ModelsProxyCompat);
  if (entries.length === 0) return [`${label} {}`];
  return [
    label,
    ...entries.flatMap(([childKey, childValue]) =>
      compatValueLines(childKey, childValue, indent + 2),
    ),
  ];
}

function compatBlock(compat: ModelsProxyCompat | undefined): string[] {
  if (compat === undefined) return [];
  const entries = compatEntries(compat);
  if (entries.length === 0) return [];
  return [
    "        compat:",
    ...entries.flatMap(([key, value]) => compatValueLines(key, value, 10)),
  ];
}

function aliasProviderBlock(alias: ModelsProxyAliasProvider, proxyMode: ModelsProxyMode): string {
  const lines = [
    `  ${alias.alias}:`,
    `    baseUrl: ${yamlQuote(proxyProviderBaseUrl(proxyMode, alias.alias))}`,
  ];
  if (alias.api !== null) lines.push(`    api: ${alias.api}`);
  lines.push("    auth: oauth");
  if (alias.wideScopeModelIds !== undefined) {
    const modelIds = [...new Set(alias.wideScopeModelIds.filter((id) => id !== ""))];
    if (modelIds.length > 0) {
      lines.push("    modelOverrides:");
      for (const modelId of modelIds) {
        lines.push(`      ${yamlQuote(modelId)}:`);
        lines.push("        preferWebsockets: false");
      }
    }
    return lines.join("\n");
  }
  lines.push("    models:");
  for (const model of alias.models ?? []) {
    lines.push(`      - id: ${yamlQuote(model.id)}`);
    if (model.api !== undefined) lines.push(`        api: ${yamlQuote(model.api)}`);
    if (model.name !== undefined) lines.push(`        name: ${yamlQuote(model.name)}`);
    if (model.reasoning !== undefined) lines.push(`        reasoning: ${model.reasoning}`);
    if (model.input !== undefined) {
      lines.push(`        input: [${model.input.map((modality) => yamlQuote(modality)).join(", ")}]`);
    }
    if (model.contextWindow !== undefined) lines.push(`        contextWindow: ${model.contextWindow}`);
    if (model.maxTokens !== undefined) lines.push(`        maxTokens: ${model.maxTokens}`);
    lines.push("        preferWebsockets: false");
    lines.push(...compatBlock(model.compat));
  }
  return lines.join("\n");
}

export function capabilityHostsYaml(hosts: readonly CapabilityHost[], proxyMode?: ModelsProxyMode): string {
  if (proxyMode?.aliases !== undefined) {
    const host = proxyMode.host.trim().replace(/\/+$/, "");
    if (host === "") {
      throw new Error("models-synthesis: proxy mode requires a non-empty host");
    }
    const blocks = proxyMode.aliases.map((alias) => aliasProviderBlock(alias, proxyMode));
    return ["providers:", ...blocks].join("\n") + "\n";
  }
  const blocks: string[] = [];
  if (proxyMode?.builtinProviders !== undefined) {
    const seen = new Set<string>();
    for (const provider of proxyMode.builtinProviders) {
      if (provider.id === "" || seen.has(provider.id)) continue;
      seen.add(provider.id);
      blocks.push(builtinProviderBlock(provider, proxyMode));
    }
  }
  for (const host of hosts) blocks.push(capabilityHostBlock(host, proxyMode));
  return ["providers:", ...blocks].join("\n") + "\n";
}

function providerBlock(decl: CustomProviderDeclaration, proxyMode?: ModelsProxyMode): string {
  const lines = [`  ${yamlQuote(decl.provider_id)}:`];
  const baseUrl =
    proxyMode === undefined ? decl.base_url : proxyProviderBaseUrl(proxyMode, decl.provider_id);
  lines.push(`    baseUrl: ${yamlQuote(baseUrl)}`);
  lines.push(`    api: ${yamlQuote(decl.api)}`);
  lines.push("    auth: oauth");
  lines.push("    models:");
  for (const id of decl.model_ids) {
    lines.push(`      - id: ${yamlQuote(id)}`);
    const meta = decl.models_meta?.[id];
    if (meta !== undefined) {
      if (meta.name !== undefined) lines.push(`        name: ${yamlQuote(meta.name)}`);
      if (meta.reasoning !== undefined) lines.push(`        reasoning: ${meta.reasoning}`);
      if (meta.input !== undefined) {
        lines.push(`        input: [${meta.input.map((modality) => yamlQuote(modality)).join(", ")}]`);
      }
      if (meta.contextWindow !== undefined) lines.push(`        contextWindow: ${meta.contextWindow}`);
      if (meta.maxTokens !== undefined) lines.push(`        maxTokens: ${meta.maxTokens}`);
    }
    if (proxyMode !== undefined) lines.push("        preferWebsockets: false");
  }
  return lines.join("\n");
}

function parseProviderKeyLine(line: string): string | undefined {
  const unquoted = PROVIDER_KEY_RE.exec(line)?.[1];
  if (unquoted !== undefined) return unquoted;
  const quoted = /^  "((?:[^"\\]|\\.)*)":\s*(?:#.*)?$/.exec(line)?.[1];
  if (quoted === undefined) return undefined;
  return quoted.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function rewriteProviderBlockLines(
  providerId: string,
  block: readonly string[],
  proxyMode: ModelsProxyMode,
): string[] {
  const proxyUrl = proxyProviderBaseUrl(proxyMode, providerId);
  const out: string[] = [];
  let sawBaseUrl = false;
  let sawApi = false;
  let sawAuth = false;
  let modelsIndex = -1;
  let pendingModel: string[] | null = null;

  const flushModel = (): void => {
    if (pendingModel === null) return;
    if (!pendingModel.some((line) => /^        preferWebsockets:/.test(line))) {
      pendingModel.push("        preferWebsockets: false");
    }
    out.push(...pendingModel);
    pendingModel = null;
  };

  for (const line of block) {
    if (/^      - /.test(line)) {
      flushModel();
      pendingModel = [line];
      continue;
    }
    if (pendingModel !== null) {
      if (line.startsWith("        ")) {
        pendingModel.push(line);
        continue;
      }
      flushModel();
    }
    if (/^    baseUrl:/.test(line)) {
      out.push(`    baseUrl: ${yamlQuote(proxyUrl)}`);
      sawBaseUrl = true;
      continue;
    }
    if (/^    api:/.test(line)) {
      out.push(line);
      sawApi = true;
      continue;
    }
    if (/^    auth:/.test(line)) {
      out.push("    auth: oauth");
      sawAuth = true;
      continue;
    }
    if (/^    apiKey:/.test(line)) continue;
    if (/^    models:/.test(line)) modelsIndex = out.length;
    out.push(line);
  }
  flushModel();
  if (!sawBaseUrl) out.unshift(`    baseUrl: ${yamlQuote(proxyUrl)}`);
  if (!sawApi && block.some((line) => /^    models:/.test(line))) {
    throw new Error(`synthesizeModelsYaml: provider ${providerId} has no api for proxy mode`);
  }
  if (!sawAuth) {
    out.splice(modelsIndex === -1 ? out.length : modelsIndex, 0, "    auth: oauth");
  }
  return out;
}

/** Rewrite the capability base into proxy mode: proxy baseUrl per provider,
 * explicit api/auth, `preferWebsockets: false` on every model, no apiKey. */
function proxyRewriteBaseYaml(baseYaml: string, providersIndex: number, proxyMode: ModelsProxyMode): string {
  const lines = baseYaml.split("\n");
  let sectionEnd = lines.length;
  for (let index = providersIndex + 1; index < lines.length; index++) {
    if (TOP_LEVEL_KEY_RE.test(lines[index] ?? "")) {
      sectionEnd = index;
      break;
    }
  }
  const out: string[] = lines.slice(0, providersIndex + 1);
  let index = providersIndex + 1;
  while (index < sectionEnd) {
    const line = lines[index] ?? "";
    const providerId = parseProviderKeyLine(line);
    if (providerId === undefined) {
      out.push(line);
      index += 1;
      continue;
    }
    let blockEnd = index + 1;
    while (blockEnd < sectionEnd && parseProviderKeyLine(lines[blockEnd] ?? "") === undefined) {
      blockEnd += 1;
    }
    out.push(line);
    out.push(...rewriteProviderBlockLines(providerId, lines.slice(index + 1, blockEnd), proxyMode));
    index = blockEnd;
  }
  out.push(...lines.slice(sectionEnd));
  return out.join("\n");
}

/**
 * Merge the custom-provider blocks into the base models.yml text: the base
 * declaration set is preserved verbatim and the custom blocks land INSIDE
 * the `providers:` map (a second top-level `providers:` key would be a
 * duplicate-key error in the strict YAML parser). Deterministic line-based
 * merge — the capability-host base has a fixed top-level shape; a base
 * WITHOUT a top-level `providers:` map is a deployment bug and fails loud
 * (never a partial merge). Colliding custom ids are skipped (capability/base
 * wins, AL-23-1) and reported through `onCollision` (the runner emits a
 * structured warn — a colliding declaration is never silently dead); no
 * declarations → base text unchanged (byte-identical). In proxy mode both the
 * base blocks and the custom blocks point at the proxy host and pin
 * `preferWebsockets: false`.
 */
export function synthesizeModelsYaml(
  baseYaml: string,
  customProviders: readonly CustomProviderDeclaration[],
  onCollision?: (providerId: string) => void,
  proxyMode?: ModelsProxyMode,
): string {
  if (proxyMode?.aliases !== undefined) {
    return capabilityHostsYaml([], proxyMode);
  }
  const rawLines = baseYaml.split("\n");
  const rawProvidersIndex = rawLines.findIndex((line) => /^providers:\s*(?:#.*)?$/.test(line));
  if (rawProvidersIndex === -1) {
    throw new Error(
      `synthesizeModelsYaml: base models.yml has no top-level \`providers:\` map (${rawLines.length} lines)`,
    );
  }
  const baseForMerge =
    proxyMode === undefined ? baseYaml : proxyRewriteBaseYaml(baseYaml, rawProvidersIndex, proxyMode);
  const lines = baseForMerge.split("\n");
  const providersIndex = lines.findIndex((line) => /^providers:\s*(?:#.*)?$/.test(line));

  const baseProviderIds = new Set<string>();
  for (let index = providersIndex + 1; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const providerId = PROVIDER_KEY_RE.exec(line)?.[1];
    if (providerId !== undefined) {
      baseProviderIds.add(providerId);
    } else if (TOP_LEVEL_KEY_RE.test(line)) {
      break;
    }
  }

  let insertAt = lines.length;
  for (let index = providersIndex + 1; index < lines.length; index++) {
    if (TOP_LEVEL_KEY_RE.test(lines[index] ?? "")) {
      insertAt = index;
      break;
    }
  }

  const blocks: string[] = [];
  for (const decl of customProviders) {
    if (baseProviderIds.has(decl.provider_id)) {
      onCollision?.(decl.provider_id);
      continue;
    }
    blocks.push(providerBlock(decl, proxyMode));
  }
  if (blocks.length === 0) return baseForMerge;

  const insertion: string[] = [];
  if ((lines[insertAt - 1] ?? "").trim() !== "") insertion.push("");
  for (const block of blocks) {
    insertion.push(block);
  }
  if ((lines[insertAt] ?? "").trim() !== "") insertion.push("");
  lines.splice(insertAt, 0, ...insertion);
  return lines.join("\n");
}

/**
 * Synthesize the COMPLETE per-review models.yml under a fresh
 * /tmp/omp-agent-<uuid>/ directory and return that directory (the `agentDir`
 * the runner passes to createAgentSession). ALWAYS runs — the baked
 * in-image models.yml was removed, so every omp review synthesizes its own:
 * capability hosts are the base, `customProviders` (OPTIONAL — zero
 * declarations yield the byte-identical capability base) merge under it.
 * Fail-loud on any generation/merge/write problem — a review must never run
 * against a partial or missing models.yml. The /tmp directory belongs to the
 * per-attempt container and dies with it. Self-cleaning: a throw between
 * mkdir and writeFile removes the dir before rethrowing, so no exit path
 * leaks /tmp/omp-agent-<uuid>.
 */
export async function writePerReviewModelsYaml(
  capabilityHosts: readonly CapabilityHost[],
  customProviders: readonly CustomProviderDeclaration[] = [],
  onCollision?: (providerId: string) => void,
  proxyMode?: ModelsProxyMode,
): Promise<string> {
  const baseYaml = capabilityHostsYaml(capabilityHosts, proxyMode);
  const dir = join("/tmp", `omp-agent-${crypto.randomUUID()}`);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, MODELS_YAML_NAME),
      synthesizeModelsYaml(baseYaml, customProviders, onCollision, proxyMode),
    );
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
  return dir;
}
