/**
 * why: Provider auth/endpoint adapter for the zero-key LLM proxy. The review
 * container only ever holds an opaque capability token; the Worker/DO proxy
 * extracts it from whichever position the omp transport used, strips it, and
 * re-issues the request to the frozen upstream with the real provider
 * credential attached in the header that provider/lane actually reads.
 *
 * Matrix verified against the pinned `@oh-my-pi` sources in node_modules:
 * - anthropic.ts:3486-3489: OpenCode Go/Zen and Umans use `X-Api-Key` only.
 * - anthropic-headers.ts:239,263-286: Cloudflare AI Gateway uses
 *   `cf-aig-authorization: Bearer`; official Anthropic uses `X-Api-Key`;
 *   other Anthropic-compatible hosts use `Authorization: Bearer`.
 * - google.ts:43: Google sends `x-goog-api-key`.
 * - azure-openai-responses.ts:322: Azure sends `api-key`.
 * - openai-shared.ts:430-432 + judgment/native.ts:647-649: OpenAI-compatible
 *   lanes and native judgments send `Authorization: Bearer`.
 *
 * Request endpoint suffixes (proxy mode, provider baseUrl overridden to
 * `https://llm-proxy.internal/<id>`; see model-patch.ts:46-61
 * `resolveProviderBaseUrl`):
 * - anthropic.ts:1875: `${baseUrl}/v1/messages`
 * - openai-completions.ts:1023-1024: `${baseUrl}/chat/completions`
 * - openai-responses.ts:834-835: `${baseUrl}/responses`
 * - judgment/systemone.ts:156,163 + judgment/native.ts:642:
 *   `${baseUrl}/v1/systemone`
 * - google.ts:41: `${base}/models/${model.id}:streamGenerateContent?alt=sse`
 * - stream.ts:668-674: `openrouter` routes through OpenAI Responses
 *   (`/responses`) unless `PI_OPENROUTER_RESPONSES=0` (the runner never sets it).
 * The catalog's opencode-zen protocol base paths (`openai-compat.ts:2276-2293`)
 * only change the upstream baseUrl; the request suffix is the same for every
 * provider in proxy mode.
 */

import { CAPABILITY_ENDPOINT_PATHS } from "./capability-token";
import { validateUpstreamBaseUrl } from "./upstream-url";

export const LLM_PROXY_HOST = "llm-proxy.internal";

/** Public proxy URL for one provider block in proxy-mode models.yml. */
export function proxyBaseUrl(providerId: string): string {
  return `https://${LLM_PROXY_HOST}/${encodeURIComponent(providerId)}`;
}

export type UpstreamAuthHeader = { header: string; prefix: string };

export type ProviderEndpoint = {
  runtimeId: string;
  api: string;
  baseUrl: string;
  custom: boolean;
};

/** The official first-party Anthropic origin check, mirroring pi-catalog's
 * `isOfficialAnthropicApiUrl` (exact origin or a `/` path boundary). */
function isOfficialAnthropicBaseUrl(baseUrl: string): boolean {
  const lower = baseUrl.trim().toLowerCase();
  return lower === "https://api.anthropic.com" || lower.startsWith("https://api.anthropic.com/");
}

/**
 * Which real-credential header the upstream provider/lane reads. The proxy
 * drops every container-supplied auth header and injects this one instead.
 */
export function upstreamAuthFor(provider: {
  runtimeId: string;
  api: string;
  baseUrl: string;
  custom: boolean;
}): UpstreamAuthHeader {
  const runtimeId = provider.runtimeId;
  if (runtimeId === "cloudflare-ai-gateway") {
    return { header: "cf-aig-authorization", prefix: "Bearer " };
  }
  if (runtimeId === "azure" || runtimeId === "azure-openai") {
    return { header: "api-key", prefix: "" };
  }
  if (runtimeId === "google" || runtimeId === "gemini") {
    return { header: "x-goog-api-key", prefix: "" };
  }
  if (runtimeId === "umans") {
    return { header: "x-api-key", prefix: "" };
  }
  if (runtimeId === "opencode-zen" || runtimeId === "opencode-go") {
    return provider.api === "anthropic-messages"
      ? { header: "x-api-key", prefix: "" }
      : { header: "Authorization", prefix: "Bearer " };
  }
  if (provider.api === "anthropic-messages") {
    return isOfficialAnthropicBaseUrl(provider.baseUrl)
      ? { header: "x-api-key", prefix: "" }
      : { header: "Authorization", prefix: "Bearer " };
  }
  return { header: "Authorization", prefix: "Bearer " };
}

const AUTH_HEADER_NAMES = ["authorization", "x-api-key", "x-goog-api-key", "api-key"] as const;
const TOKEN_QUERY_NAMES = ["key", "api_key", "api-key"] as const;
const BEARER_RE = /^Bearer\s+(.+)$/i;

function isHeadersInstance(headers: Headers | Readonly<Record<string, string>>): headers is Headers {
  return typeof headers.get === "function";
}

function readHeader(headers: Headers | Readonly<Record<string, string>>, name: string): string[] {
  if (isHeadersInstance(headers)) {
    const value = headers.get(name);
    return value === null ? [] : [value];
  }
  const lower = name.toLowerCase();
  const values: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === "string") values.push(value);
  }
  return values;
}

/**
 * Extract the capability token from every position the container may use:
 * `Authorization: Bearer`, `x-api-key`, `x-goog-api-key`, `api-key`, and the
 * query params `key` / `api_key` / `api-key`. Two different values are a
 * conflict (null) so the caller can reject instead of guessing.
 */
export function extractCapabilityToken(input: {
  headers: Headers | Readonly<Record<string, string>>;
  url: string;
}): string | null {
  const candidates = new Set<string>();
  for (const value of readHeader(input.headers, "authorization")) {
    const match = BEARER_RE.exec(value.trim());
    const token = match?.[1]?.trim();
    if (token) candidates.add(token);
  }
  for (const name of ["x-api-key", "x-goog-api-key", "api-key"] as const) {
    for (const value of readHeader(input.headers, name)) {
      const token = value.trim();
      if (token) candidates.add(token);
    }
  }
  let url: URL | undefined;
  try {
    url = new URL(input.url, "https://llm-proxy.invalid");
  } catch {
    url = undefined;
  }
  if (url !== undefined) {
    for (const name of TOKEN_QUERY_NAMES) {
      for (const value of url.searchParams.getAll(name)) {
        const token = value.trim();
        if (token) candidates.add(token);
      }
    }
  }
  if (candidates.size !== 1) return null;
  return candidates.values().next().value ?? null;
}

/** Remove every capability-token header and query parameter in place. */
export function stripCapabilityToken(headers: Headers, url: URL): void {
  for (const name of AUTH_HEADER_NAMES) headers.delete(name);
  for (const name of TOKEN_QUERY_NAMES) url.searchParams.delete(name);
}

function endpointFromCapabilitySet(path: string): string {
  if (!CAPABILITY_ENDPOINT_PATHS.includes(path)) {
    throw new Error(`provider-auth: endpoint ${path} is not in CAPABILITY_ENDPOINT_PATHS`);
  }
  return path;
}

/**
 * Shared wire shape of a Google Generative AI generate-content request:
 * `${base}/models/${model.id}:streamGenerateContent?alt=sse`.
 */
const GOOGLE_GENERATE_CONTENT_PATH_RE = /^\/models\/([A-Za-z0-9._:-]+):streamGenerateContent$/;

/** The model id a Google generate-content pathname carries, or null. */
export function googleModelFromPath(pathname: string): string | null {
  return GOOGLE_GENERATE_CONTENT_PATH_RE.exec(pathname)?.[1] ?? null;
}

/**
 * The single POST pathname the proxy accepts for one provider/api lane.
 * Source-verified against pinned omp 19.8.10 (see file header); the plan's
 * opencode-zen-specific suffixes were catalog base paths, not request paths.
 * Google Generative AI endpoints are model-scoped and handled by
 * `endpointMatches`, never by this fixed-path switch.
 */
export function expectedEndpointPath(provider: {
  runtimeId: string;
  api: string;
  custom: boolean;
}): string {
  switch (provider.api) {
    case "anthropic-messages":
      return endpointFromCapabilitySet("/v1/messages");
    case "openai-responses":
    case "azure-openai-responses":
    case "openrouter":
      return endpointFromCapabilitySet("/responses");
    case "typesafe":
      return endpointFromCapabilitySet("/v1/systemone");
    case "google-generative-ai":
      throw new Error(
        "provider-auth: google-generative-ai endpoints are model-scoped; use endpointMatches",
      );
    case "openai-completions":
    default:
      return endpointFromCapabilitySet("/chat/completions");
  }
}

/**
 * Whether a request pathname is the endpoint this provider/api lane accepts.
 * Google Generative AI accepts the model-scoped generate-content shape; every
 * other lane has one fixed pathname.
 */
export function endpointMatches(
  provider: { runtimeId: string; api: string; custom: boolean },
  pathname: string,
): boolean {
  if (provider.api === "google-generative-ai") {
    return GOOGLE_GENERATE_CONTENT_PATH_RE.test(pathname);
  }
  return pathname === expectedEndpointPath(provider);
}

/**
 * Compose the frozen upstream URL from a validated provider baseUrl and the
 * container's incoming pathname/search. Only the provider's single allowed
 * endpoint is accepted; the incoming host is never consulted.
 */
export function composeUpstreamUrl(
  provider: ProviderEndpoint,
  incomingPathname: string,
  incomingSearch: string,
): { ok: true; url: URL } | { ok: false; reason: string } {
  const baseCheck = validateUpstreamBaseUrl(provider.baseUrl);
  if (!baseCheck.ok) return baseCheck;
  let expectedPath: string;
  if (provider.api === "google-generative-ai") {
    const modelId = googleModelFromPath(incomingPathname);
    if (modelId === null) return { ok: false, reason: "endpoint" };
    expectedPath = `/models/${modelId}:streamGenerateContent`;
  } else {
    expectedPath = expectedEndpointPath(provider);
    if (incomingPathname !== expectedPath) return { ok: false, reason: "endpoint" };
  }

  let basePath = baseCheck.url.pathname.replace(/\/+$/, "");
  if (provider.api === "anthropic-messages") {
    if (basePath.endsWith("/v1")) basePath = basePath.slice(0, -3);
    basePath = basePath.replace(/\/+$/, "");
  }

  const params = new URLSearchParams(baseCheck.url.search);
  const incoming = new URLSearchParams(incomingSearch);
  for (const name of TOKEN_QUERY_NAMES) incoming.delete(name);
  for (const [key, value] of incoming) params.append(key, value);

  const url = new URL(baseCheck.url.origin);
  url.pathname = `${basePath}${expectedPath}`;
  const search = params.toString();
  url.search = search === "" ? "" : `?${search}`;
  return { ok: true, url };
}

const SAFE_UPSTREAM_HEADERS: Readonly<Record<string, true>> = {
  "content-type": true,
  accept: true,
  "user-agent": true,
  "anthropic-version": true,
  "anthropic-beta": true,
};

const DROPPED_UPSTREAM_HEADERS: Readonly<Record<string, true>> = {
  authorization: true,
  "proxy-authorization": true,
  "x-api-key": true,
  "x-goog-api-key": true,
  "api-key": true,
  cookie: true,
  "set-cookie": true,
  host: true,
  "content-length": true,
};

const SENSITIVE_X_HEADERS: Readonly<Record<string, true>> = {
  "x-auth-token": true,
  "x-access-token": true,
  "x-real-ip": true,
};

/**
 * Build the outbound upstream headers: keep only the safe allowlist (plus
 * non-sensitive `x-*` headers), drop every container credential/hop header
 * and `cf-*`, then inject the real upstream credential.
 */
export function buildUpstreamHeaders(
  incomingHeaders: Headers,
  auth: UpstreamAuthHeader,
  realKey: string,
): Headers {
  const headers = new Headers();
  incomingHeaders.forEach((value, rawName) => {
    const name = rawName.toLowerCase();
    if (DROPPED_UPSTREAM_HEADERS[name] === true) return;
    if (name.startsWith("cf-")) return;
    if (SAFE_UPSTREAM_HEADERS[name] === true) {
      headers.set(rawName, value);
      return;
    }
    if (name.startsWith("x-") && SENSITIVE_X_HEADERS[name] !== true && !name.startsWith("x-forwarded-")) {
      headers.set(rawName, value);
    }
  });
  headers.set(auth.header, `${auth.prefix}${realKey}`);
  return headers;
}

/** Upstream fetch init: redirects are never followed (`redirect: "manual"`). */
export function buildUpstreamInit(
  method: string,
  headers: Headers,
  body: RequestInit["body"],
): RequestInit {
  return { method, headers, body, redirect: "manual" };
}
