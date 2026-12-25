/**
 * why: Worker/DO side of the zero-key LLM proxy. The review container holds
 * only a capability token; this handler verifies the frozen declaration
 * (digest, expiry, call budget, provider/model/endpoint allowlist, DO and D1
 * revocation), swaps in the App's real upstream key and forwards the request
 * with redirects disabled. 2xx bodies stream through unbuffered; non-2xx
 * error bodies are bounded and scrubbed before they leave the Worker.
 */

import type {
  D1Database,
  DurableObjectNamespace,
  DurableObjectStorage,
  ExecutionContext,
} from "@cloudflare/workers-types";
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  LEGACY_BUILTIN_RUNTIME_IDS,
  PROVIDER_RUNTIME_IDS,
} from "../contracts/provider-catalog.generated";
import { createAppConfigStore } from "../dashboard/app-config-store";
import {
  buildUpstreamHeaders,
  buildUpstreamInit,
  composeUpstreamUrl,
  endpointMatches,
  extractCapabilityToken,
  LLM_PROXY_HOST,
  upstreamAuthFor,
} from "../../packages/shared/src/provider-auth";
import {
  hashCapabilityToken,
  validateCapabilityRequest,
  type CapabilityRecord,
  type ProxyProviderRecord,
} from "../../packages/shared/src/capability-token";
import { redactExactSecrets, redactSecrets } from "../pipeline/redact";

// The repository's ambient `cloudflare:workers` declaration only carries the
// DO and Workflow bases; the loopback gateway needs the WorkerEntrypoint base
// the workerd runtime actually exports.
declare module "cloudflare:workers" {
  export abstract class WorkerEntrypoint<Env = unknown, Props = unknown> {
    protected ctx: ExecutionContext<Props>;
    protected env: Env;
    constructor(ctx: ExecutionContext<Props>, env: Env);
  }
}

export const LLM_PROXY_RECORD_KEY = "llm-proxy-capability";
export const LLM_PROXY_CALLS_KEY = "llm-proxy-calls";

export type LlmProxyDeps = {
  storage: DurableObjectStorage;
  revoked: boolean;
  db: D1Database | undefined;
  encryptionKey: string | undefined;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
};

const MAX_ERROR_BODY_BYTES = 64 * 1024;

const RESPONSE_HEADER_ALLOWLIST: Readonly<Record<string, true>> = {
  "content-type": true,
  "retry-after": true,
  "retry-after-ms": true,
  "x-request-id": true,
  "request-id": true,
  "cf-ray": true,
  "x-should-retry": true,
  "cache-control": true,
};

const FORBIDDEN_RESPONSE_HEADERS: Readonly<Record<string, true>> = {
  authorization: true,
  "x-api-key": true,
  "x-goog-api-key": true,
  "api-key": true,
  "set-cookie": true,
  "www-authenticate": true,
  "proxy-authenticate": true,
};

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

function refuse(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: { "content-type": "application/json", "x-should-retry": "false" },
  });
}

function isTimeoutError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const name = "name" in error ? error.name : undefined;
  return name === "TimeoutError" || name === "AbortError";
}

function extractModel(bodyText: string): string | undefined {
  if (bodyText === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "model" in parsed &&
      typeof parsed.model === "string"
    ) {
      return parsed.model;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function filterResponseHeaders(headers: Headers): Headers {
  const filtered = new Headers();
  headers.forEach((value, rawName) => {
    const name = rawName.toLowerCase();
    if (FORBIDDEN_RESPONSE_HEADERS[name] === true) return;
    if (RESPONSE_HEADER_ALLOWLIST[name] === true || name.startsWith("x-ratelimit-")) {
      filtered.set(rawName, value);
    }
  });
  return filtered;
}

async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array> {
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      const remaining = limit - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The original read error (if any) is the one that must surface.
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** The raw key plus the form a JSON string literal would carry. */
function exactSecretForms(realKey: string): string[] {
  const forms = [realKey];
  const escaped = JSON.stringify(realKey).slice(1, -1);
  if (escaped !== "" && escaped !== realKey) forms.push(escaped);
  return forms;
}

function scrubJsonValue(value: unknown, forms: readonly string[]): unknown {
  if (typeof value === "string") return redactExactSecrets(redactSecrets(value), forms);
  if (Array.isArray(value)) return value.map((entry) => scrubJsonValue(entry, forms));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, scrubJsonValue(entry, forms)]),
    );
  }
  return value;
}

function scrubErrorBody(bytes: Uint8Array, contentType: string | null, realKey: string): string {
  if (bytes.byteLength === 0) return "";
  const forms = exactSecretForms(realKey);
  const text = new TextDecoder().decode(bytes);
  if (contentType !== null && contentType.toLowerCase().includes("json")) {
    try {
      const parsed: unknown = JSON.parse(text);
      return JSON.stringify(scrubJsonValue(parsed, forms));
    } catch {
      return redactExactSecrets(redactSecrets(text), forms);
    }
  }
  return redactExactSecrets(redactSecrets(text), forms);
}

/**
 * Candidate storage ids for a built-in provider key. The App stores keys under
 * the product id (`opencode`) while the runner-facing runtime id is
 * `opencode-zen`; the proxy record carries the runtime id, so both spellings
 * are checked before reporting a missing key.
 */
function storedKeyCandidates(provider: ProxyProviderRecord): string[] {
  const candidates = [provider.runtimeId, provider.id];
  for (const [stored, runtime] of Object.entries(PROVIDER_RUNTIME_IDS)) {
    if (runtime === provider.runtimeId) candidates.push(stored);
  }
  for (const [stored, runtime] of Object.entries(LEGACY_BUILTIN_RUNTIME_IDS)) {
    if (runtime === provider.runtimeId) candidates.push(stored);
  }
  return candidates;
}

async function resolveRealKey(
  db: D1Database,
  encryptionKey: string | undefined,
  botId: string,
  provider: ProxyProviderRecord,
): Promise<string | null> {
  const store = createAppConfigStore(db, encryptionKey);
  if (provider.custom) {
    const custom = await store.getCustomProvidersForConsumer(botId);
    const match = custom.find((entry) => entry.provider_id === provider.id);
    return match?.api_keys[0] ?? null;
  }
  const config = await store.getAppConfig(botId);
  for (const candidate of storedKeyCandidates(provider)) {
    const key = config.keys[candidate]?.[0];
    if (key !== undefined && key !== "") return key;
  }
  return null;
}

export async function handleLlmProxyRequest(
  request: Request,
  deps: LlmProxyDeps,
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") return refuse(405, "method_not_allowed");

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return refuse(400, "invalid_request");
  }
  if (url.hostname.toLowerCase() !== LLM_PROXY_HOST) return refuse(404, "not_found");

  const pathname = url.pathname;
  const slash = pathname.indexOf("/", 1);
  if (slash <= 1) return refuse(400, "invalid_request");
  let providerId: string;
  try {
    providerId = decodeURIComponent(pathname.slice(1, slash));
  } catch {
    return refuse(400, "invalid_request");
  }
  if (providerId === "") return refuse(400, "invalid_request");
  const suffixPath = pathname.slice(slash);

  const token = extractCapabilityToken({ headers: request.headers, url: request.url });
  if (token === null) return refuse(401, "unauthorized");

  const record = (await deps.storage.get<CapabilityRecord>(LLM_PROXY_RECORD_KEY)) ?? null;
  if (record === null) return refuse(403, "not_armed");
  const digest = await hashCapabilityToken(token);
  if (digest !== record.tokenDigest) return refuse(403, "forbidden");

  if (deps.revoked) return refuse(403, "revoked");
  if (deps.db === undefined) return refuse(503, "unavailable");
  let launch: { state: string; revoked_ms: number | null } | null;
  try {
    launch = await deps.db
      .prepare("SELECT state, revoked_ms FROM review_launches WHERE attempt_id = ?1")
      .bind(record.attemptId)
      .first<{ state: string; revoked_ms: number | null }>();
  } catch {
    return refuse(503, "unavailable");
  }
  if (launch === null || launch === undefined) return refuse(403, "not_launched");
  if (launch.state !== "launched") return refuse(403, "not_launched");
  if (launch.revoked_ms !== null && launch.revoked_ms !== undefined) return refuse(403, "revoked");

  const callsUsed = (await deps.storage.get<number>(LLM_PROXY_CALLS_KEY)) ?? 0;
  const bodyText = await request.text();
  const model = extractModel(bodyText);
  // Multi-lane providers share one id across catalog protocols; select the
  // lane whose frozen endpoint matches the request pathname.
  const lanes = record.providers.filter((entry) => entry.id === providerId);
  const provider = lanes.find((entry) => endpointMatches(entry, suffixPath));
  const nowMs = deps.nowMs ?? Date.now;
  const check = validateCapabilityRequest(record, nowMs(), callsUsed, {
    method: request.method,
    providerId,
    pathname: suffixPath,
    ...(model === undefined ? {} : { model }),
  });
  if (!check.ok) return refuse(check.code === "max_calls" ? 429 : 403, check.code);
  if (provider === undefined) return refuse(403, "endpoint");

  const composed = composeUpstreamUrl(
    {
      runtimeId: provider.runtimeId,
      api: provider.api,
      baseUrl: provider.baseUrl,
      custom: provider.custom,
    },
    suffixPath,
    url.search,
  );
  if (!composed.ok) return refuse(composed.reason === "endpoint" ? 403 : 400, composed.reason);

  await deps.storage.put(LLM_PROXY_CALLS_KEY, callsUsed + 1);

  let realKey: string | null;
  try {
    realKey = await resolveRealKey(deps.db, deps.encryptionKey, record.botId, provider);
  } catch {
    return refuse(502, "upstream_key_missing");
  }
  if (realKey === null || realKey === "") return refuse(502, "upstream_key_missing");

  const auth = upstreamAuthFor({
    runtimeId: provider.runtimeId,
    api: provider.api,
    baseUrl: provider.baseUrl,
    custom: provider.custom,
  });
  const headers = buildUpstreamHeaders(request.headers, auth, realKey);
  const init = buildUpstreamInit(request.method, headers, bodyText);

  let upstream: Response;
  try {
    upstream = await (deps.fetchImpl ?? fetch)(composed.url.toString(), init);
  } catch (error) {
    const timedOut = isTimeoutError(error);
    return refuse(timedOut ? 504 : 502, timedOut ? "upstream_timeout" : "upstream_error");
  }

  if (upstream.status >= 200 && upstream.status < 300) {
    return new Response(upstream.body, {
      status: upstream.status,
      headers: filterResponseHeaders(upstream.headers),
    });
  }

  try {
    const bytes = await readBoundedBody(upstream.body, MAX_ERROR_BODY_BYTES);
    const text = scrubErrorBody(bytes, upstream.headers.get("content-type"), realKey);
    const body = text === "" && NULL_BODY_STATUSES.has(upstream.status) ? null : text;
    return new Response(body, {
      status: upstream.status,
      headers: filterResponseHeaders(upstream.headers),
    });
  } catch (error) {
    const timedOut = isTimeoutError(error);
    return refuse(timedOut ? 504 : 502, timedOut ? "upstream_timeout" : "upstream_error");
  }
}

/**
 * Loopback Fetcher the container's intercepted `llm-proxy.internal` requests
 * land on; forwards to the per-attempt SandboxV1 DO that owns the capability
 * record and the upstream credentials.
 */
export class LlmProxyGateway extends WorkerEntrypoint<
  { SANDBOX?: DurableObjectNamespace },
  { sandboxId: string }
> {
  async fetch(request: Request): Promise<Response> {
    // workers-types' Fetcher speaks its own Request/Response globals; the DO
    // stub at runtime is the same fetch contract as the Worker's global types.
    const stub = this.env.SANDBOX?.getByName(this.ctx.props.sandboxId) as unknown as
      | { fetch(request: Request): Promise<Response> }
      | undefined;
    if (!stub) {
      return new Response("proxy unavailable", {
        status: 502,
        headers: { "x-should-retry": "false" },
      });
    }
    return stub.fetch(request);
  }
}
