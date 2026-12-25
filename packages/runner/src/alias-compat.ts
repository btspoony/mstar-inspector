import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { getModelsConfigSchemaBundle } from "@oh-my-pi/pi-coding-agent/config/models-config-schema-bundle";
import type {
  ModelsProxyAliasModel,
  ModelsProxyAliasProvider,
  ModelsProxyCompat,
  ModelsProxyCompatValue,
  ModelsProxyMode,
} from "./models-synthesis";

const compatSchema = getModelsConfigSchemaBundle().ApiCompatSchema;

const OPENAI_COMPAT_KEYS = [
  "supportsStore",
  "supportsDeveloperRole",
  "supportsMultipleSystemMessages",
  "supportsReasoningEffort",
  "reasoningEffortMap",
  "maxTokensField",
  "supportsUsageInStreaming",
  "requiresToolResultName",
  "requiresMistralToolIds",
  "requiresAssistantAfterToolResult",
  "requiresThinkingAsText",
  "reasoningContentField",
  "requiresReasoningContentForToolCalls",
  "allowsSyntheticReasoningContentForToolCalls",
  "requiresAssistantContentForToolCalls",
  "supportsToolChoice",
  "supportsForcedToolChoice",
  "disableReasoningOnForcedToolChoice",
  "disableReasoningOnToolChoice",
  "disableReasoningWithTools",
  "thinkingFormat",
  "reasoningDisableMode",
  "qwenTemplateReasoningEffort",
  "openRouterRouting",
  "vercelGatewayRouting",
  "extraBody",
  "cacheControlFormat",
  "promptCacheSessionHeader",
  "sessionHeader",
  "supportsStrictMode",
  "toolStrictMode",
  "streamIdleTimeoutMs",
  "streamMarkupHealingPattern",
  "supportsPromptCacheBreakpoints",
  "supportsLongPromptCacheRetention",
  "supportsReasoningParams",
  "supportsReasoningSummary",
  "encryptedReasoningTrace",
  "statefulResponses",
  "alwaysSendMaxTokens",
  "strictResponsesPairing",
  "supportsImageDetailOriginal",
  "supportsConfigurationUpdate",
  "supportsSteering",
  "uncachedInstructions",
  "stripImageInput",
  "neutralizeDeepseekSpecialTokens",
  "supportsContextManagement",
  "supportsNoneToolChoice",
  "supportsEagerToolInputStreaming",
  "allowAnthropicHeaderOverrides",
  "requiresToolResultId",
  "replayUnsignedThinking",
  "bedrockMessagesApi",
  "requiresThinkingPresence",
] as const;

const BEDROCK_COMPAT_KEYS = [
  "promptCacheMode",
  "promptCacheMinimumTokens",
  "promptCacheMaximumCheckpoints",
  "supportsThinkingBindingControls",
] as const;

const WHEN_THINKING_KEYS: Readonly<Record<string, true>> = Object.fromEntries(
  OPENAI_COMPAT_KEYS.map((key) => [key, true]),
);

const TOP_LEVEL_KEYS: Readonly<Record<string, true>> = Object.fromEntries(
  [...OPENAI_COMPAT_KEYS, ...BEDROCK_COMPAT_KEYS, "whenThinking"].map((key) => [key, true]),
);

/** Whether a projected value can be serialized by models-synthesis and typed as ModelsProxyCompatValue. */
function isCompatValue(value: unknown): value is ModelsProxyCompatValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => typeof item === "string");
  if (typeof value !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") return false;
    if (!isCompatValue(entry)) return false;
  }
  return true;
}

/** Keep only allowlisted compat entries that models.yml's ApiCompatSchema accepts. */
function projectCompat(source: unknown, allowedKeys: Readonly<Record<string, true>>): ModelsProxyCompat {
  const projected: Record<string, ModelsProxyCompatValue> = {};
  if (source === null || typeof source !== "object" || Array.isArray(source)) return projected;
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (allowedKeys[key] !== true || value === undefined) continue;
    if (key === "whenThinking") {
      const whenThinking = projectCompat(value, WHEN_THINKING_KEYS);
      if (Object.keys(whenThinking).length > 0 && compatSchema.allows({ whenThinking })) {
        projected.whenThinking = whenThinking;
      }
      continue;
    }
    if (isCompatValue(value) && compatSchema.allows({ [key]: value })) {
      projected[key] = value;
    }
  }
  return projected;
}

/** Resolve the real upstream model metadata, or undefined when it cannot be established. */
function resolveUpstreamModel(
  alias: ModelsProxyAliasProvider,
  model: ModelsProxyAliasModel,
  upstreamProvider: string | undefined,
  upstreamBaseUrl: string | undefined,
): Model<Api> | undefined {
  if (upstreamProvider !== undefined) {
    try {
      const bundled = getBundledModel(upstreamProvider, model.id) as Model<Api> | undefined;
      if (
        bundled !== undefined &&
        bundled !== null &&
        (upstreamBaseUrl === undefined ||
          upstreamBaseUrl.replace(/\/+$/, "") === bundled.baseUrl.replace(/\/+$/, ""))
      ) {
        return bundled;
      }
    } catch {
      return undefined;
    }
  }
  const api = model.api ?? alias.api;
  if (upstreamBaseUrl === undefined || api === null || api === undefined) return undefined;
  try {
    return buildModel({
      id: model.id,
      name: model.name ?? model.id,
      provider: alias.alias,
      api: api as Api,
      baseUrl: upstreamBaseUrl,
      reasoning: model.reasoning,
      input: (model.input === undefined ? ["text"] : [...model.input]) as ("text" | "image" | "audio")[],
      contextWindow: model.contextWindow ?? null,
      maxTokens: model.maxTokens ?? null,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
  } catch {
    return undefined;
  }
}

function enrichModel(
  alias: ModelsProxyAliasProvider,
  model: ModelsProxyAliasModel,
): ModelsProxyAliasModel {
  const explicit = projectCompat(model.compat ?? {}, TOP_LEVEL_KEYS);
  const withCompat = (compat: ModelsProxyCompat): ModelsProxyAliasModel => {
    if (Object.keys(compat).length === 0) {
      const copy = { ...model };
      delete copy.compat;
      return copy;
    }
    return { ...model, compat };
  };
  const upstreamProvider = model.upstreamProvider ?? alias.upstreamProvider;
  const upstreamBaseUrl = model.upstreamBaseUrl ?? alias.upstreamBaseUrl;
  if (upstreamProvider === undefined && upstreamBaseUrl === undefined) return withCompat(explicit);
  const real = resolveUpstreamModel(alias, model, upstreamProvider, upstreamBaseUrl);
  if (real === undefined || real.thinking === undefined || real.thinking.dialectUnverified === true) {
    return withCompat(explicit);
  }
  const projected = projectCompat(real.compat, TOP_LEVEL_KEYS);
  const merged: ModelsProxyCompat = { ...projected, ...explicit };
  return withCompat(projectCompat(merged, TOP_LEVEL_KEYS));
}

function enrichAlias(alias: ModelsProxyAliasProvider): ModelsProxyAliasProvider {
  if (alias.models === undefined) return { ...alias };
  return { ...alias, models: alias.models.map((model) => enrichModel(alias, model)) };
}

/** Project real upstream compat metadata onto proxy alias models before YAML synthesis. */
export function enrichProxyAliasesCompat(
  proxyMode: ModelsProxyMode | undefined,
): ModelsProxyMode | undefined {
  if (proxyMode === undefined || proxyMode.aliases === undefined) return proxyMode;
  return { ...proxyMode, aliases: proxyMode.aliases.map((alias) => enrichAlias(alias)) };
}
