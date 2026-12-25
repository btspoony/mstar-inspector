/**
 * why: Capability token core for the zero-key LLM proxy. The review container
 * never sees a BYOK key; it holds only an opaque `mstcap_...` token that the
 * Worker/DO proxy validates against a frozen CapabilityRecord (attempt scope,
 * provider/model/endpoint whitelist, expiry, call budget) before injecting the
 * real upstream credential. Zero-dependency so the Worker and the runner graph
 * can both import it.
 */

import type { LlmProxyPolicy } from "./llm-proxy-policy";
import type { ReviewLevel } from "./runtime";

const CAPABILITY_TOKEN_PREFIX = "mstcap_";
const TOKEN_RANDOM_BYTES = 32;
const TOKEN_SHAPE_RE = /^mstcap_[A-Za-z0-9_-]{43}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

const B64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** One provider declared into a capability record. `baseUrl` is the real
 * upstream and lives only in DO storage, never in the container. */
export type ProxyProviderRecord = {
  id: string;
  runtimeId: string;
  api: string;
  baseUrl: string;
  models: readonly string[];
  custom: boolean;
};

/** Frozen authorization declaration bound to one capability token digest. */
export type CapabilityRecord = {
  attemptId: string;
  botId: string;
  tokenDigest: string;
  providers: readonly ProxyProviderRecord[];
  models: readonly string[];
  maxCalls: number;
  expiresAt: number;
  policy?: LlmProxyPolicy;
  workspaceId?: string;
  appId?: string;
  reviewId?: string;
  level?: ReviewLevel;
  deploymentMode?: "saas" | "self-hosted";
  bots?: readonly ProxyBotRecord[];
  aliases?: readonly ProxyAliasRecord[];
  configDigest?: string;
};

/** One declared custom model as the frozen fallback plan carries it (no key). */
export type FrozenCustomProviderModelMeta = {
  name?: string;
  reasoning?: boolean;
  input?: readonly string[];
  contextWindow?: number;
  maxTokens?: number;
};

/** One declared custom provider as the frozen fallback plan carries it (no key). */
export type FrozenCustomProvider = {
  provider_id: string;
  base_url: string;
  api: string;
  model_ids: readonly string[];
  models_meta?: Record<string, FrozenCustomProviderModelMeta>;
};

/** One bot frozen into a fallback plan at admission: config only, key ids only. */
export type FallbackPlanBot = {
  botId: string;
  position: number;
  scope: "own" | "shared";
  workspaceId: string;
  source: "byok" | "shared";
  multiplier: number;
  modelChain: string;
  modelOverrides: Record<string, string>;
  customProviders: readonly FrozenCustomProvider[];
  keyIds: Record<string, readonly string[]>;
  sandboxImageId: string;
};

/** The ordered multi-bot fallback plan frozen at admission for one attempt. */
export type FallbackPlan = {
  attemptId: string;
  workspaceId: string;
  appId: string;
  bots: readonly FallbackPlanBot[];
  configDigest: string;
};

/** One bot the alias-mode capability record may route to. */
export type ProxyBotRecord = {
  botId: string;
  workspaceId: string;
  scope: "own" | "shared";
  source: "byok" | "shared";
  multiplier: number;
  configDigest: string;
  /** Frozen key ids per runtime/custom provider, in admitted pool order. */
  keyIds?: Record<string, readonly string[]>;
};

/** One upstream lane behind a logical alias. */
export type ProxyAliasLane = { api: string; baseUrl: string };

/** One logical provider alias bound to a bot and its provider lanes/models. */
export type ProxyAliasRecord = {
  alias: string;
  botId: string;
  providerId: string;
  runtimeId: string;
  custom: boolean;
  lanes: readonly ProxyAliasLane[];
  models: readonly string[];
  scope: "own" | "shared";
  source: "byok" | "shared";
  multiplier: number;
  configDigest: string;
  workspaceId: string;
};

/**
 * Shared wire shape of a Google Generative AI generate-content request
 * (`provider-auth.ts` accepts the same shape): model-scoped request path.
 */
const GOOGLE_GENERATE_CONTENT_PATH_RE = /^\/models\/([A-Za-z0-9._:-]+):streamGenerateContent$/;

/** The model id a Google generate-content pathname carries, or null. */
export function googleModelFromPath(pathname: string): string | null {
  return GOOGLE_GENERATE_CONTENT_PATH_RE.exec(pathname)?.[1] ?? null;
}

/**
 * Endpoint pathnames the proxy may forward (POST only). Single source shared
 * with the provider adapter: `validateCapabilityRequest` rejects any pathname
 * outside this set (or the Google generate-content shape), and
 * `provider-auth.ts`'s `expectedEndpointPath` returns one of these per
 * provider/lane, so neither module needs to import the other.
 */
export const CAPABILITY_ENDPOINT_PATHS: readonly string[] = Object.freeze([
  "/v1/messages",
  "/v1/chat/completions",
  "/chat/completions",
  "/v1/responses",
  "/responses",
  "/v1/systemone",
  "/systemone",
]);

function base64UrlEncode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64URL_ALPHABET[(b0 >> 2) & 0x3f] ?? "";
    out += B64URL_ALPHABET[((b0 << 4) | ((b1 ?? 0) >> 4)) & 0x3f] ?? "";
    if (b1 === undefined) break;
    out += B64URL_ALPHABET[((b1 << 2) | ((b2 ?? 0) >> 6)) & 0x3f] ?? "";
    if (b2 === undefined) break;
    out += B64URL_ALPHABET[b2 & 0x3f] ?? "";
  }
  return out;
}

/** SHA-256 lowercase hex of a capability token (WebCrypto, Worker + Bun). */
export async function hashCapabilityToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Mint one capability token: `mstcap_` + base64url(32 random bytes) = 49 chars.
 * Never starts with `!` (the SDK's command-config marker) and never matches an
 * env-var name shape, so it cannot be confused with either channel.
 */
export async function mintCapabilityToken(): Promise<{ token: string; digest: string }> {
  const bytes = new Uint8Array(TOKEN_RANDOM_BYTES);
  crypto.getRandomValues(bytes);
  const token = CAPABILITY_TOKEN_PREFIX + base64UrlEncode(bytes);
  if (token.startsWith("!") || ENV_NAME_RE.test(token)) {
    throw new Error("minted capability token has a forbidden shape");
  }
  return { token, digest: await hashCapabilityToken(token) };
}

/** Whether a string has the exact minted token shape. */
export function isCapabilityTokenShape(value: string): boolean {
  return typeof value === "string" && TOKEN_SHAPE_RE.test(value);
}

export type CapabilityCheckCode =
  | "expired"
  | "scope"
  | "endpoint"
  | "model"
  | "max_calls"
  | "not_armed";

export type CapabilityRequest = {
  method: string;
  providerId: string;
  pathname: string;
  model?: string;
};

export type CapabilityCheckResult = { ok: true } | { ok: false; code: CapabilityCheckCode };

/**
 * Pure authorization check for one proxied request, in fixed precedence:
 * not armed → expired → max_calls → provider scope → model whitelist →
 * endpoint (POST + `CAPABILITY_ENDPOINT_PATHS` or the Google generate-content
 * shape). No IO, no clock read.
 */
export function validateCapabilityRequest(
  record: CapabilityRecord | null,
  nowMs: number,
  callsUsed: number,
  request: CapabilityRequest,
): CapabilityCheckResult {
  if (record === null) return { ok: false, code: "not_armed" };
  if (nowMs >= record.expiresAt) return { ok: false, code: "expired" };
  if (callsUsed >= record.maxCalls) return { ok: false, code: "max_calls" };
  const provider = record.providers.find((entry) => entry.id === request.providerId);
  if (provider === undefined) return { ok: false, code: "scope" };
  const googleModel = googleModelFromPath(request.pathname) ?? undefined;
  for (const model of [request.model, googleModel]) {
    if (model === undefined) continue;
    if (!record.models.includes(model) || !provider.models.includes(model)) {
      return { ok: false, code: "model" };
    }
  }
  const endpointOk =
    request.method.toUpperCase() === "POST" &&
    (CAPABILITY_ENDPOINT_PATHS.includes(request.pathname) || googleModel !== undefined);
  if (!endpointOk) return { ok: false, code: "endpoint" };
  return { ok: true };
}

/** The alias declaration a capability record carries for `alias`, or null. */
export function resolveCapabilityAlias(
  record: CapabilityRecord,
  alias: string,
): ProxyAliasRecord | null {
  return record.aliases?.find((entry) => entry.alias === alias) ?? null;
}

/**
 * Pure authorization check for one alias-mode proxied request, in fixed
 * precedence: not armed → expired → max_calls → alias/bot/workspace scope →
 * model whitelist (request model and Google path model) → endpoint. No IO, no
 * clock read.
 */
export function validateCapabilityAliasRequest(
  record: CapabilityRecord | null,
  nowMs: number,
  callsUsed: number,
  request: { method: string; alias: string; pathname: string; model?: string },
): CapabilityCheckResult {
  if (record === null) return { ok: false, code: "not_armed" };
  if (nowMs >= record.expiresAt) return { ok: false, code: "expired" };
  if (callsUsed >= record.maxCalls) return { ok: false, code: "max_calls" };
  const alias = resolveCapabilityAlias(record, request.alias);
  if (alias === null) return { ok: false, code: "scope" };
  if (!record.bots?.some((bot) => bot.botId === alias.botId)) return { ok: false, code: "scope" };
  if (record.workspaceId !== undefined && alias.workspaceId !== record.workspaceId) {
    return { ok: false, code: "scope" };
  }
  const googleModel = googleModelFromPath(request.pathname) ?? undefined;
  for (const model of [request.model, googleModel]) {
    if (model === undefined) continue;
    if (!alias.models.includes(model)) return { ok: false, code: "model" };
  }
  const endpointOk =
    request.method.toUpperCase() === "POST" &&
    (CAPABILITY_ENDPOINT_PATHS.includes(request.pathname) || googleModel !== undefined);
  if (!endpointOk) return { ok: false, code: "endpoint" };
  return { ok: true };
}
