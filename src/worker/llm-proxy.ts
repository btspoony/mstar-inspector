/**
 * why: Worker/DO side of the zero-key LLM proxy. The review container holds
 * only a capability token; this handler verifies the frozen declaration
 * (digest, expiry, call budget, provider/model/endpoint allowlist, DO and D1
 * revocation), swaps in the App's real upstream key and forwards the request
 * with redirects disabled. Pre-first-byte failures rotate through the App's
 * key pool with per-key cooldown, deadline reserve and retry budgets; 2xx
 * bodies stream through unbuffered (SSE frames are scrubbed per complete
 * frame); non-2xx error bodies are bounded and scrubbed before they leave the
 * Worker.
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
import { createAppConfigStore, providerKeyId } from "../dashboard/app-config-store";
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
  googleModelFromPath,
  hashCapabilityToken,
  isCapabilityTokenShape,
  resolveCapabilityAlias,
  validateCapabilityAliasRequest,
  validateCapabilityRequest,
  type CapabilityRecord,
  type ProxyAliasRecord,
  type ProxyProviderRecord,
} from "../../packages/shared/src/capability-token";
import {
  DEFAULT_LLM_PROXY_POLICY,
  type LlmProxyPolicy,
} from "../../packages/shared/src/llm-proxy-policy";
import { REDACTED, redactExactSecrets, redactSecrets } from "../pipeline/redact";
import { redactSecretShapes } from "../../packages/shared/src/secret-shapes";
import { appendAttemptEvents } from "../store/attempt-log-store";
import {
  chargeUsage,
  hasUsageEventForExecutionToken,
  segmentExecutionToken,
  type AuthorizedCredit,
  type ChargeRefusal,
} from "../store/usage-store";
import { authorizeReviewExecution, releaseCreditAuthorization } from "../store/review-credits";
import { quotaMonth } from "../store/quota-store";
import type { D1Like } from "../store/types";
import type { AttemptEventInput, ProxyKeyAttemptReason } from "../contracts/log-event";
import {
  createKeyCooldownClient,
  isCredentialRevoked403,
  type CooldownFailureReason,
  type CooldownRecord,
  type KeyCooldownClient,
} from "./key-cooldown";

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
export const LLM_PROXY_KEY_RETRY_MS_KEY = "llm-proxy-key-retry-ms";
export const LLM_PROXY_SEGMENTS_KEY = "llm-proxy-segments";
export const LLM_PROXY_CALL_SEQ_KEY = "llm-proxy-call-seq";
export const SSE_FRAME_MAX_BYTES = 1024 * 1024;
export const MIN_REMAINING_MS = 1000;

export type LlmProxyDeps = {
  storage: DurableObjectStorage;
  revoked: boolean;
  db: D1Database | undefined;
  encryptionKey: string | undefined;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  cooldown?: KeyCooldownClient;
  cooldownNamespace?: DurableObjectNamespace;
  deploymentMode?: "saas" | "self-hosted";
  log?: (fields: Record<string, unknown>, msg?: string) => void;
  recordEvent?: (event: AttemptEventInput) => Promise<void>;
};

const MAX_ERROR_BODY_BYTES = 64 * 1024;

const RESPONSE_HEADER_ALLOWLIST: Readonly<Record<string, true>> = {
  "content-type": true,
  "content-encoding": true,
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

const encoder = new TextEncoder();
const decoder = new TextDecoder();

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

function filterResponseHeaders(headers: Headers, includeContentEncoding: boolean): Headers {
  const filtered = new Headers();
  headers.forEach((value, rawName) => {
    const name = rawName.toLowerCase();
    if (name === "content-encoding" && !includeContentEncoding) return;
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
      Object.entries(value).map(([key, entry]) => [
        redactExactSecrets(redactSecrets(key), forms),
        scrubJsonValue(entry, forms),
      ]),
    );
  }
  return value;
}

function scrubErrorBody(bytes: Uint8Array, contentType: string | null, forms: readonly string[]): string {
  if (bytes.byteLength === 0) return "";
  const text = decoder.decode(bytes);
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

function isRetryableStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || (status >= 500 && status <= 599);
}

function isContextLengthText(text: string): boolean {
  return /context[\s_-]*length|context window|maximum context|too many tokens/i.test(text);
}

function isSseErrorFrame(text: string): boolean {
  if (/^event:\s*error\s*$/im.test(text)) return true;
  const dataLines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return false;
  const payload = dataLines.join("\n").trim();
  if (payload === "" || payload === "[DONE]") return false;
  try {
    const parsed: unknown = JSON.parse(payload);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && "error" in parsed;
  } catch {
    return false;
  }
}

/** Exact key scrubbing for every frame; error frames also scrub secret shapes. */
function scrubSseFrame(text: string, forms: readonly string[]): string {
  const exact = redactExactSecrets(text, forms);
  return isSseErrorFrame(text) ? redactSecretShapes(exact) : exact;
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.byteLength === 0) return right;
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left, 0);
  out.set(right, left.byteLength);
  return out;
}

type ChunkScrubState = { pending: Uint8Array };

function findFormAt(buf: Uint8Array, index: number, forms: readonly Uint8Array[]): number {
  for (const form of forms) {
    if (index + form.byteLength > buf.length) continue;
    let matches = true;
    for (let j = 0; j < form.byteLength; j += 1) {
      if (buf[index + j] !== form[j]) {
        matches = false;
        break;
      }
    }
    if (matches) return form.byteLength;
  }
  return 0;
}

/**
 * Streaming-safe exact-secret scrub: keeps at most (longest form - 1) bytes of
 * carry-over so a secret split across chunks is still replaced.
 */
function scrubChunkBytes(
  state: ChunkScrubState,
  chunk: Uint8Array,
  forms: readonly Uint8Array[],
  replacement: Uint8Array,
): Uint8Array[] {
  const buf = concatBytes(state.pending, chunk);
  const maxLen = forms.reduce((max, form) => Math.max(max, form.byteLength), 0);
  const out: Uint8Array[] = [];
  let pos = 0;
  while (pos < buf.length) {
    let foundIndex = -1;
    let foundLen = 0;
    for (let i = pos; i < buf.length; i += 1) {
      const len = findFormAt(buf, i, forms);
      if (len > 0) {
        foundIndex = i;
        foundLen = len;
        break;
      }
    }
    if (foundIndex >= 0) {
      if (foundIndex > pos) out.push(buf.slice(pos, foundIndex));
      out.push(replacement);
      pos = foundIndex + foundLen;
      continue;
    }
    const safeEnd = Math.max(pos, buf.length - Math.max(0, maxLen - 1));
    if (safeEnd > pos) out.push(buf.slice(pos, safeEnd));
    pos = safeEnd;
    break;
  }
  state.pending = pos >= buf.length ? new Uint8Array(0) : buf.slice(pos);
  return out;
}

type SseReadState = { pending: Uint8Array };

type SseFrameRead =
  | { kind: "frame"; bytes: Uint8Array }
  | { kind: "eof"; leftover: Uint8Array }
  | { kind: "over_limit" };

function findSseDelimiter(bytes: Uint8Array): number {
  for (let i = 0; i < bytes.length; i += 1) {
    if (
      bytes[i] === 0x0d &&
      bytes[i + 1] === 0x0a &&
      bytes[i + 2] === 0x0d &&
      bytes[i + 3] === 0x0a
    ) {
      return i + 4;
    }
    if (bytes[i] === 0x0a && bytes[i + 1] === 0x0a) return i + 2;
  }
  return -1;
}

async function readNextSseFrame(
  reader: ByteReader,
  state: SseReadState,
  maxFrameBytes: number,
): Promise<SseFrameRead> {
  while (true) {
    const end = findSseDelimiter(state.pending);
    if (end >= 0) {
      const frame = state.pending.slice(0, end);
      state.pending = state.pending.slice(end);
      if (frame.byteLength > maxFrameBytes) return { kind: "over_limit" };
      return { kind: "frame", bytes: frame };
    }
    if (state.pending.byteLength > maxFrameBytes) return { kind: "over_limit" };
    const { done, value } = await reader.read();
    if (done) return { kind: "eof", leftover: state.pending };
    if (value !== undefined && value.byteLength > 0) {
      state.pending = concatBytes(state.pending, value);
    }
  }
}

type ByteReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<unknown>;
};

async function cancelReader(reader: ByteReader): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // The upstream is already gone or errored; cancellation is best effort.
  }
}

type FirstByteOptions = {
  forms: readonly string[];
  isSse: boolean;
  maxFrameBytes: number;
  /** Scrub non-SSE chunks with bounded carry-over (alias mode); legacy forwards raw. */
  scrubChunks?: boolean;
  onPostFirstByteError: (reason: "post_first_byte") => Promise<void>;
  /** Best-effort usage capture: each complete SSE frame, or the first non-SSE chunk. */
  onResponseText?: (text: string) => void;
  /** Called once when the forwarded stream closes or is cancelled. */
  onStreamClosed?: () => Promise<void> | void;
};

type FirstByteResult =
  | { ok: true; body: ReadableStream<Uint8Array> }
  | { ok: false; reason: "connect_reset" | "scrub_failed"; timeout: boolean };

/**
 * Wait for the first forwardable byte (a complete SSE frame, or the first
 * non-SSE chunk) before committing the 2xx response. A pre-first-byte drop is
 * reported so the caller can rotate to the next key; any later read error,
 * scrub failure or oversized SSE frame errors the downstream stream without
 * releasing unscrubbed bytes.
 */
async function createFirstByteStream(
  body: ReadableStream<Uint8Array> | null,
  opts: FirstByteOptions,
): Promise<FirstByteResult> {
  if (body === null) return { ok: false, reason: "connect_reset", timeout: false };
  const reader = body.getReader();

  if (opts.isSse) {
    const state: SseReadState = { pending: new Uint8Array(0) };
    let firstFrame: Uint8Array;
    try {
      const result = await readNextSseFrame(reader, state, opts.maxFrameBytes);
      if (result.kind === "over_limit") {
        await cancelReader(reader);
        return { ok: false, reason: "scrub_failed", timeout: false };
      }
      if (result.kind === "eof") {
        await cancelReader(reader);
        return { ok: false, reason: "connect_reset", timeout: false };
      }
      firstFrame = result.bytes;
    } catch (error) {
      await cancelReader(reader);
      return { ok: false, reason: "connect_reset", timeout: isTimeoutError(error) };
    }
    const firstText = decoder.decode(firstFrame);
    opts.onResponseText?.(firstText);
    const firstBytes = encoder.encode(scrubSseFrame(firstText, opts.forms));
    let firstSent = false;
    let finished = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (!finished) {
          if (!firstSent) {
            firstSent = true;
            controller.enqueue(firstBytes);
            return;
          }
          try {
            const next = await readNextSseFrame(reader, state, opts.maxFrameBytes);
            if (next.kind === "frame") {
              const frameText = decoder.decode(next.bytes);
              opts.onResponseText?.(frameText);
              const scrubbed = encoder.encode(scrubSseFrame(frameText, opts.forms));
              if (scrubbed.byteLength > 0) {
                controller.enqueue(scrubbed);
                return;
              }
              continue;
            }
            if (next.kind === "eof") {
              finished = true;
              if (next.leftover.byteLength > 0) {
                const leftover = encoder.encode(
                  redactSecretShapes(redactExactSecrets(decoder.decode(next.leftover), opts.forms)),
                );
                if (leftover.byteLength > 0) controller.enqueue(leftover);
              }
              await opts.onStreamClosed?.();
              controller.close();
              return;
            }
            finished = true;
            await cancelReader(reader);
            await opts.onPostFirstByteError("post_first_byte");
            controller.error(new Error("sse frame exceeded limit"));
            return;
          } catch (error) {
            if (finished) return;
            finished = true;
            await cancelReader(reader);
            await opts.onPostFirstByteError("post_first_byte");
            controller.error(error instanceof Error ? error : new Error("upstream stream error"));
            return;
          }
        }
      },
      async cancel() {
        const wasFinished = finished;
        finished = true;
        await cancelReader(reader);
        if (!wasFinished) await opts.onStreamClosed?.();
      },
    });
    return { ok: true, body: stream };
  }

  let firstChunk: Uint8Array | null = null;
  try {
    while (firstChunk === null) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined && value.byteLength > 0) firstChunk = value;
    }
  } catch (error) {
    await cancelReader(reader);
    return { ok: false, reason: "connect_reset", timeout: isTimeoutError(error) };
  }
  if (firstChunk === null) {
    await cancelReader(reader);
    return { ok: false, reason: "connect_reset", timeout: false };
  }
  opts.onResponseText?.(decoder.decode(firstChunk));
  if (opts.scrubChunks === true) {
    const formsBytes = opts.forms
      .filter((form) => form !== "")
      .map((form) => encoder.encode(form));
    const replacement = encoder.encode(REDACTED);
    const scrubState: ChunkScrubState = { pending: new Uint8Array(0) };
    const queued: Uint8Array[] = [];
    const pushChunk = (chunk: Uint8Array): void => {
      for (const piece of scrubChunkBytes(scrubState, chunk, formsBytes, replacement)) {
        if (piece.byteLength > 0) queued.push(piece);
      }
    };
    pushChunk(firstChunk);
    let finished = false;
    let ended = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (!finished) {
          if (queued.length > 0) {
            controller.enqueue(queued.shift()!);
            return;
          }
          if (ended) {
            finished = true;
            await opts.onStreamClosed?.();
            controller.close();
            return;
          }
          try {
            const { done, value } = await reader.read();
            if (done) {
              ended = true;
              if (scrubState.pending.byteLength > 0) {
                queued.push(scrubState.pending);
                scrubState.pending = new Uint8Array(0);
              }
              continue;
            }
            if (value !== undefined && value.byteLength > 0) pushChunk(value);
          } catch (error) {
            if (finished) return;
            finished = true;
            await cancelReader(reader);
            await opts.onPostFirstByteError("post_first_byte");
            controller.error(error instanceof Error ? error : new Error("upstream stream error"));
            return;
          }
        }
      },
      async cancel() {
        const wasFinished = finished;
        finished = true;
        await cancelReader(reader);
        if (!wasFinished) await opts.onStreamClosed?.();
      },
    });
    return { ok: true, body: stream };
  }
  const first = firstChunk;
  let firstSent = false;
  let finished = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!firstSent) {
        firstSent = true;
        controller.enqueue(first);
        return;
      }
      if (finished) return;
      try {
        const { done, value } = await reader.read();
        if (done) {
          finished = true;
          await opts.onStreamClosed?.();
          controller.close();
          return;
        }
        if (value !== undefined && value.byteLength > 0) controller.enqueue(value);
      } catch (error) {
        if (finished) return;
        finished = true;
        await cancelReader(reader);
        await opts.onPostFirstByteError("post_first_byte");
        controller.error(error instanceof Error ? error : new Error("upstream stream error"));
      }
    },
    async cancel() {
      const wasFinished = finished;
      finished = true;
      await cancelReader(reader);
      if (!wasFinished) await opts.onStreamClosed?.();
    },
  });
  return { ok: true, body: stream };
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

type KeyPoolEntry = { keyId: string; plainKey: string };

async function resolveKeyPool(
  db: D1Database,
  encryptionKey: string | undefined,
  botId: string,
  provider: ProxyProviderRecord,
): Promise<KeyPoolEntry[]> {
  const store = createAppConfigStore(db, encryptionKey);
  let plainKeys: string[] = [];
  if (provider.custom) {
    const custom = await store.getCustomProvidersForConsumer(botId);
    const match = custom.find((entry) => entry.provider_id === provider.id);
    plainKeys = match?.api_keys ?? [];
  } else {
    const config = await store.getAppConfig(botId);
    for (const candidate of storedKeyCandidates(provider)) {
      const keys = config.keys[candidate];
      if (keys !== undefined && keys.some((key) => key.trim() !== "")) {
        plainKeys = keys;
        break;
      }
    }
  }
  const nonEmpty = plainKeys.filter((key) => key.trim() !== "");
  return Promise.all(
    nonEmpty.map(async (plainKey) => ({ keyId: await providerKeyId(plainKey), plainKey })),
  );
}

async function reserveCall(
  storage: DurableObjectStorage,
  record: CapabilityRecord,
): Promise<boolean> {
  return storage.transaction(async (txn) => {
    const calls = (await txn.get<number>(LLM_PROXY_CALLS_KEY)) ?? 0;
    if (calls >= record.maxCalls) return false;
    await txn.put(LLM_PROXY_CALLS_KEY, calls + 1);
    return true;
  });
}

type ProxyCallLedgerOutcome =
  | "ok"
  | "http_401"
  | "http_403"
  | "http_429"
  | "http_5xx"
  | "bad_request"
  | "context_length"
  | "connect_reset"
  | "post_first_byte"
  | "scrub_failed"
  | "deadline"
  | "cooldown"
  | "pool_empty"
  | "billing_refused";

type ProxyAttemptLedgerEntry = {
  outcome: ProxyCallLedgerOutcome;
  keyId: string | null;
  startedAtMs: number;
  tokenUsageJson: string | null;
};

type ProxyCallLedgerRow = {
  attemptId: string;
  segmentId: string;
  workspaceId: string;
  botId: string;
  source: "byok" | "shared";
  multiplier: number;
  provider: string;
  model: string | null;
  keyId: string | null;
  configDigest: string;
  startedAtMs: number;
  outcome: ProxyCallLedgerOutcome;
  tokenUsageJson: string | null;
};

const USAGE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * Keep only validated numeric token-usage fields (finite, non-negative) and
 * nested usage-like maps; every string/array/other value is dropped so an
 * upstream can never smuggle arbitrary text into the ledger.
 */
function sanitizeTokenUsage(value: unknown, depth: number): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value) || depth > 4) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!USAGE_KEY_RE.test(key)) continue;
    if (typeof entry === "number") {
      if (!Number.isFinite(entry) || entry < 0 || !/token/i.test(key)) continue;
      out[key] = entry;
      continue;
    }
    if (
      entry !== null &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      /token|usage|cache|detail/i.test(key)
    ) {
      const nested = sanitizeTokenUsage(entry, depth + 1);
      if (nested !== undefined) out[key] = nested;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Best-effort, unbuffered usage extraction from a complete SSE frame or JSON chunk. */
function extractUsageJson(text: string, forms: readonly string[]): string | null {
  const parse = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed === "[DONE]") return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      if (!("usage" in parsed)) return null;
      const usage = parsed.usage;
      if (usage === null || typeof usage !== "object" || Array.isArray(usage)) return null;
      const sanitized = sanitizeTokenUsage(usage, 0);
      if (sanitized === undefined) return null;
      return redactExactSecrets(JSON.stringify(sanitized), forms);
    } catch {
      return null;
    }
  };
  const direct = parse(text);
  if (direct !== null) return direct;
  const dataLines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return null;
  return parse(dataLines.join("\n"));
}

async function insertProxyCallLedger(
  deps: LlmProxyDeps,
  row: ProxyCallLedgerRow,
): Promise<void> {
  if (deps.db === undefined) return;
  try {
    const callSeq = await deps.storage.transaction(async (txn) => {
      const current = (await txn.get<number>(LLM_PROXY_CALL_SEQ_KEY)) ?? 0;
      const next = current + 1;
      await txn.put(LLM_PROXY_CALL_SEQ_KEY, next);
      return next;
    });
    await deps.db
      .prepare(
        `INSERT INTO proxy_call_ledger (
           attempt_id, call_seq, segment_id, workspace_id, bot_id, source, multiplier,
           provider, model, key_id, config_digest, started_at, outcome, token_usage_json
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
      )
      .bind(
        row.attemptId,
        callSeq,
        row.segmentId,
        row.workspaceId,
        row.botId,
        row.source,
        row.multiplier,
        row.provider,
        row.model,
        row.keyId,
        row.configDigest,
        new Date(row.startedAtMs).toISOString(),
        row.outcome,
        row.tokenUsageJson,
      )
      .run();
  } catch (error) {
    try {
      deps.log?.(
        {
          event: "proxy_call_ledger_failed",
          attempt_id: row.attemptId,
          error: error instanceof Error ? error.message : String(error),
        },
        "llm proxy call ledger write failed",
      );
    } catch {
      // Diagnostic only: a ledger failure never changes the proxy response.
    }
  }
}

type SegmentChargeEntry = { segmentId: string; chargedAtMs: number };
type SegmentChargeMap = Record<string, SegmentChargeEntry>;
type SegmentChargeResult = { ok: true } | { ok: false; status: number; code: string };

async function ensureSegmentCharged(
  deps: LlmProxyDeps,
  record: CapabilityRecord,
  alias: ProxyAliasRecord,
  nowMs: number,
): Promise<SegmentChargeResult> {
  const segments =
    (await deps.storage.get<SegmentChargeMap>(LLM_PROXY_SEGMENTS_KEY)) ?? {};
  if (segments[alias.botId] !== undefined) return { ok: true };

  const db = deps.db;
  if (
    db === undefined ||
    record.workspaceId === undefined ||
    record.reviewId === undefined ||
    record.level === undefined ||
    record.configDigest === undefined ||
    alias.workspaceId !== record.workspaceId ||
    !record.bots?.some((bot) => bot.botId === alias.botId)
  ) {
    return { ok: false, status: 403, code: "not_armed" };
  }

  const segmentId = `${record.attemptId}:${alias.botId}`;
  const executionToken = segmentExecutionToken(record.attemptId, alias.botId);
  const mode = record.deploymentMode ?? deps.deploymentMode ?? "self-hosted";

  let authorization: AuthorizedCredit | undefined;
  let charge: { charged: boolean; refused?: ChargeRefusal };
  const logBillingFailure = (event: string, error?: unknown): void => {
    try {
      deps.log?.(
        {
          event,
          attempt_id: record.attemptId,
          bot_id: alias.botId,
          segment_id: segmentId,
          ...(error === undefined
            ? {}
            : { error: error instanceof Error ? error.message : String(error) }),
        },
        "llm proxy segment billing failed",
      );
    } catch {
      // Diagnostic only: a log failure never changes the proxy response.
    }
  };
  try {
    if (mode === "saas") {
      const decision = await authorizeReviewExecution(db, {
        mode: "saas",
        workspaceId: record.workspaceId,
        reviewId: record.reviewId,
        executionToken,
        level: record.level,
        source: alias.source,
        multiplier: alias.multiplier,
        botId: alias.botId,
        segmentId,
        now: new Date(nowMs),
      });
      if (decision.kind === "refused") {
        return { ok: false, status: 402, code: "billing_refused" };
      }
      if (decision.kind === "authorized") {
        const { kind: _kind, ...credit } = decision;
        authorization = credit;
      }
    }
    charge = await chargeUsage(db, {
      reviewId: record.reviewId,
      executionToken,
      workspaceId: record.workspaceId,
      occurredAt: new Date(nowMs).toISOString(),
      month: quotaMonth(new Date(nowMs)).month,
      level: record.level,
      multiplier: alias.multiplier,
      source: alias.source,
      botId: alias.botId,
      segment: { segmentId },
      ...(authorization === undefined ? {} : { creditAuthorization: authorization }),
      decision: { attemptId: record.attemptId, providerConfigDigest: record.configDigest },
    });
  } catch (error) {
    logBillingFailure("proxy_segment_billing_failed", error);
    if (authorization !== undefined) {
      await releaseCreditAuthorization(db, executionToken).catch((err) =>
        logBillingFailure("proxy_credit_hold_release_failed", err),
      );
    }
    return { ok: false, status: 503, code: "billing_unavailable" };
  }

  if (!charge.charged) {
    if (charge.refused === undefined) {
      // Unproven non-charge: only a durable usage row proves a replay landed.
      let proven = false;
      try {
        proven = await hasUsageEventForExecutionToken(db, executionToken);
      } catch (error) {
        logBillingFailure("proxy_segment_billing_unproven_error", error);
      }
      if (!proven) {
        logBillingFailure("proxy_segment_billing_unproven");
        if (authorization !== undefined) {
          await releaseCreditAuthorization(db, executionToken).catch((err) =>
            logBillingFailure("proxy_credit_hold_release_failed", err),
          );
        }
        return { ok: false, status: 503, code: "billing_unavailable" };
      }
    } else {
      if (authorization !== undefined) {
        await releaseCreditAuthorization(db, executionToken).catch((err) =>
          logBillingFailure("proxy_credit_hold_release_failed", err),
        );
      }
      const insufficient = charge.refused === "insufficient-credits";
      return {
        ok: false,
        status: insufficient ? 402 : 503,
        code: insufficient ? "billing_refused" : "billing_unavailable",
      };
    }
  }

  await deps.storage.transaction(async (txn) => {
    const current = (await txn.get<SegmentChargeMap>(LLM_PROXY_SEGMENTS_KEY)) ?? {};
    current[alias.botId] = { segmentId, chargedAtMs: nowMs };
    await txn.put(LLM_PROXY_SEGMENTS_KEY, current);
  });
  return { ok: true };
}

function logProxyFailure(
  deps: LlmProxyDeps,
  event: "cooldown_read_failed" | "cooldown_write_failed",
  fields: Record<string, unknown>,
): void {
  try {
    deps.log?.({ event, code: event, ...fields }, `llm proxy ${event}`);
  } catch {
    // Diagnostic only: never change the response path.
  }
}

type ProxyAttemptData = {
  key_id: string | null;
  key_index: number;
  key_attempt: number;
  pool_size: number;
  status: number | null;
  reason: ProxyKeyAttemptReason;
  first_byte_forwarded: boolean;
  will_retry: boolean;
  cooldown_until_ms: number | null;
  fallback_reserve_remaining_ms: number;
  scrubbed: boolean;
  cooldown_write_failed?: boolean;
};

async function emitProxyKeyAttempt(
  deps: LlmProxyDeps,
  record: CapabilityRecord,
  requestId: string,
  providerId: string,
  model: string | null,
  data: ProxyAttemptData,
  extra?: Readonly<Record<string, string>>,
): Promise<void> {
  const event: AttemptEventInput = {
    source: "proxy",
    event: "proxy_key_attempt",
    attempt_id: record.attemptId,
    workflow_instance: record.attemptId,
    phase: "review",
    stage: "sandbox",
    data: { request_id: requestId, provider: providerId, model, ...(extra ?? {}), ...data },
  };
  try {
    if (deps.recordEvent !== undefined) {
      await deps.recordEvent(event);
    } else if (deps.db !== undefined) {
      await appendAttemptEvents(deps.db as unknown as D1Like, [event]);
    }
  } catch {
    // Best-effort telemetry: a write failure never changes the proxy response.
  }
}

async function readActiveCooldowns(
  deps: LlmProxyDeps,
  cooldown: KeyCooldownClient | undefined,
  providerId: string,
  keyIds: readonly string[],
  nowMs: number,
): Promise<Record<string, CooldownRecord>> {
  if (cooldown === undefined) return {};
  try {
    return await cooldown.getActiveMany(providerId, keyIds, nowMs);
  } catch (error) {
    logProxyFailure(deps, "cooldown_read_failed", {
      provider: providerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

type LastFailure =
  | {
      kind: "status";
      status: number;
      bodyText: string;
      headers: Headers;
      nullBody: boolean;
    }
  | { kind: "error"; timeout: boolean };

function buildRetryOutcome(lastFailure: LastFailure): Response {
  if (lastFailure.kind === "error") {
    return lastFailure.timeout
      ? refuse(504, "upstream_timeout")
      : refuse(502, "upstream_error");
  }
  const headers = filterResponseHeaders(lastFailure.headers, false);
  headers.set("x-should-retry", "false");
  const body =
    lastFailure.bodyText === "" && lastFailure.nullBody ? null : lastFailure.bodyText;
  return new Response(body, { status: lastFailure.status, headers });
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
  if (token === null || !isCapabilityTokenShape(token)) return refuse(401, "unauthorized");

  const record = (await deps.storage.get<CapabilityRecord>(LLM_PROXY_RECORD_KEY)) ?? null;
  if (record === null) return refuse(403, "not_armed");
  const digest = await hashCapabilityToken(token);
  if (digest !== record.tokenDigest) return refuse(403, "forbidden");

  const policy: LlmProxyPolicy = record.policy ?? DEFAULT_LLM_PROXY_POLICY;
  let cooldown: KeyCooldownClient | undefined = deps.cooldown;
  if (record.aliases === undefined && cooldown === undefined && deps.cooldownNamespace !== undefined) {
    try {
      cooldown = createKeyCooldownClient(
        deps.cooldownNamespace,
        record.botId,
        policy.cooldownRetentionMs,
      );
    } catch {
      cooldown = undefined;
    }
  }
  const now = deps.nowMs ?? Date.now;
  const requestId = crypto.randomUUID();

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

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > policy.maxRequestBodyBytes) {
      return refuse(413, "request_too_large");
    }
  }
  const bodyBytes = await readBoundedBody(request.body, policy.maxRequestBodyBytes + 1);
  if (bodyBytes.byteLength > policy.maxRequestBodyBytes) {
    return refuse(413, "request_too_large");
  }
  const bodyText = decoder.decode(bodyBytes);
  const model = extractModel(bodyText);
  const telemetryModel = model ?? googleModelFromPath(suffixPath) ?? null;

  const requestStartedMs = now();
  let providerRecordForPool: ProxyProviderRecord;
  let endpoint: { runtimeId: string; api: string; baseUrl: string; custom: boolean };
  let upstreamProviderId: string;
  let poolBotId: string;
  let telemetryExtra: Record<string, string> | undefined;
  let ledgerHook: ((entry: ProxyAttemptLedgerEntry) => Promise<void>) | undefined;
  let beforeFirstUpstream: (() => Promise<Response | null>) | undefined;
  let aliasRecord: ProxyAliasRecord | undefined;

  if (record.aliases !== undefined) {
    const aliasCheck = validateCapabilityAliasRequest(record, requestStartedMs, 0, {
      method: request.method,
      alias: providerId,
      pathname: suffixPath,
      ...(model === undefined ? {} : { model }),
    });
    if (!aliasCheck.ok) return refuse(aliasCheck.code === "max_calls" ? 429 : 403, aliasCheck.code);
    const alias = resolveCapabilityAlias(record, providerId);
    if (alias === null) return refuse(403, "scope");
    aliasRecord = alias;
    const lane = alias.lanes.find((entry) =>
      endpointMatches(
        { runtimeId: alias.runtimeId, api: entry.api, custom: alias.custom },
        suffixPath,
      ),
    );
    if (lane === undefined) return refuse(403, "endpoint");
    endpoint = {
      runtimeId: alias.runtimeId,
      api: lane.api,
      baseUrl: lane.baseUrl,
      custom: alias.custom,
    };
    upstreamProviderId = alias.providerId;
    poolBotId = alias.botId;
    providerRecordForPool = {
      id: alias.providerId,
      runtimeId: alias.runtimeId,
      api: lane.api,
      baseUrl: lane.baseUrl,
      models: alias.models,
      custom: alias.custom,
    };
    if (cooldown === undefined && deps.cooldownNamespace !== undefined) {
      try {
        cooldown = createKeyCooldownClient(
          deps.cooldownNamespace,
          alias.botId,
          policy.cooldownRetentionMs,
        );
      } catch {
        cooldown = undefined;
      }
    }
    const segmentId = `${record.attemptId}:${alias.botId}`;
    telemetryExtra = { bot_id: alias.botId, alias: alias.alias };
    ledgerHook = async (entry) => {
      await insertProxyCallLedger(deps, {
        attemptId: record.attemptId,
        segmentId,
        workspaceId: record.workspaceId ?? alias.workspaceId,
        botId: alias.botId,
        source: alias.source,
        multiplier: alias.multiplier,
        provider: alias.providerId,
        model: telemetryModel,
        keyId: entry.keyId,
        configDigest: record.configDigest ?? alias.configDigest,
        startedAtMs: entry.startedAtMs,
        outcome: entry.outcome,
        tokenUsageJson: entry.tokenUsageJson,
      });
    };
    beforeFirstUpstream = async () => {
      const charged = await ensureSegmentCharged(deps, record, alias, now());
      return charged.ok ? null : refuse(charged.status, charged.code);
    };
  } else {
    // Multi-lane providers share one id across catalog protocols; select the
    // lane whose frozen endpoint matches the request pathname.
    const lanes = record.providers.filter((entry) => entry.id === providerId);
    const provider = lanes.find((entry) => endpointMatches(entry, suffixPath));
    const check = validateCapabilityRequest(record, requestStartedMs, 0, {
      method: request.method,
      providerId,
      pathname: suffixPath,
      ...(model === undefined ? {} : { model }),
    });
    if (!check.ok) return refuse(check.code === "max_calls" ? 429 : 403, check.code);
    if (provider === undefined) return refuse(403, "endpoint");
    endpoint = {
      runtimeId: provider.runtimeId,
      api: provider.api,
      baseUrl: provider.baseUrl,
      custom: provider.custom,
    };
    upstreamProviderId = provider.id;
    poolBotId = record.botId;
    providerRecordForPool = provider;
  }

  const composed = composeUpstreamUrl(endpoint, suffixPath, url.search);
  if (!composed.ok) return refuse(composed.reason === "endpoint" ? 403 : 400, composed.reason);

  if (!(await reserveCall(deps.storage, record))) return refuse(429, "max_calls");

  let pool: KeyPoolEntry[];
  try {
    pool = await resolveKeyPool(deps.db, deps.encryptionKey, poolBotId, providerRecordForPool);
  } catch {
    return refuse(502, "upstream_key_missing");
  }

  if (aliasRecord !== undefined) {
    const alias = aliasRecord;
    const frozenKeyIds = record.bots?.find((bot) => bot.botId === alias.botId)?.keyIds?.[
      alias.providerId
    ];
    const resolvedKeyIds = pool.map((entry) => entry.keyId);
    const frozenMatches =
      frozenKeyIds !== undefined &&
      frozenKeyIds.length === resolvedKeyIds.length &&
      frozenKeyIds.every((keyId, index) => keyId === resolvedKeyIds[index]);
    if (!frozenMatches) return refuse(403, "config_drift");
  }

  const emitAttempt = (data: ProxyAttemptData): Promise<void> =>
    emitProxyKeyAttempt(
      deps,
      record,
      requestId,
      upstreamProviderId,
      telemetryModel,
      data,
      telemetryExtra,
    );

  if (pool.length === 0) {
    await emitAttempt({
      key_id: null,
      key_index: 0,
      key_attempt: 0,
      pool_size: 0,
      status: null,
      reason: "pool_empty",
      first_byte_forwarded: false,
      will_retry: false,
      cooldown_until_ms: null,
      fallback_reserve_remaining_ms: 0,
      scrubbed: false,
    });
    return refuse(502, "upstream_key_missing");
  }

  const remainingMs = record.expiresAt - requestStartedMs;
  if (remainingMs <= MIN_REMAINING_MS) {
    await emitAttempt({
      key_id: null,
      key_index: 0,
      key_attempt: 0,
      pool_size: pool.length,
      status: null,
      reason: "deadline",
      first_byte_forwarded: false,
      will_retry: false,
      cooldown_until_ms: null,
      fallback_reserve_remaining_ms: 0,
      scrubbed: false,
    });
    return refuse(504, "deadline");
  }
  const fallbackReserveMs = Math.min(
    policy.fallbackReserveCapMs,
    Math.max(MIN_REMAINING_MS, Math.floor((remainingMs * policy.fallbackReservePct) / 100)),
  );
  const keyDeadlineMs = record.expiresAt - fallbackReserveMs;
  const requestBudgetMs = Math.min(
    policy.preFirstByteTotalBudgetPerRequestMs,
    Math.max(0, keyDeadlineMs - requestStartedMs),
  );
  const fallbackReserveRemainingMs = (): number => Math.max(0, keyDeadlineMs - now());

  const active = await readActiveCooldowns(
    deps,
    cooldown,
    upstreamProviderId,
    pool.map((entry) => entry.keyId),
    now(),
  );
  const cooledAt = (keyId: string): number | null => {
    const entry = active[keyId];
    if (entry === undefined || entry.until_ms <= now()) return null;
    return entry.until_ms;
  };
  const eligible = pool
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => cooledAt(entry.keyId) === null);
  if (eligible.length === 0) {
    const earliest = Math.min(...pool.map((entry) => active[entry.keyId]?.until_ms ?? Number.POSITIVE_INFINITY));
    const retryAfterSec = Math.max(1, Math.ceil((earliest - now()) / 1000));
    await emitAttempt({
      key_id: null,
      key_index: 0,
      key_attempt: 0,
      pool_size: pool.length,
      status: null,
      reason: "cooldown",
      first_byte_forwarded: false,
      will_retry: false,
      cooldown_until_ms: Number.isFinite(earliest) ? earliest : null,
      fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
      scrubbed: false,
    });
    return new Response(JSON.stringify({ error: "cooldown" }), {
      status: 429,
      headers: {
        "content-type": "application/json",
        "x-should-retry": "false",
        "retry-after": String(retryAfterSec),
      },
    });
  }

  if (beforeFirstUpstream !== undefined) {
    const feasibilityAtMs = now();
    const attemptTimeoutMs = Math.min(
      policy.preFirstByteAttemptTimeoutMs,
      keyDeadlineMs - feasibilityAtMs,
      requestBudgetMs - (feasibilityAtMs - requestStartedMs),
    );
    if (attemptTimeoutMs <= 0) {
      await emitAttempt({
        key_id: null,
        key_index: 0,
        key_attempt: 0,
        pool_size: pool.length,
        status: null,
        reason: "deadline",
        first_byte_forwarded: false,
        will_retry: false,
        cooldown_until_ms: null,
        fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
        scrubbed: false,
      });
      return refuse(504, "deadline");
    }
    const refused = await beforeFirstUpstream();
    if (refused !== null) return refused;
  }

  const maxKeyAttempts = Math.min(eligible.length, policy.maxKeyAttempts);
  let keyAttempt = 0;
  let lastFailure: LastFailure | null = null;
  let retryAccumulatedMs = 0;
  let retryCheckpointMs = requestStartedMs;

  const decideWillRetry = async (): Promise<boolean> => {
    if (keyAttempt >= maxKeyAttempts || keyAttempt >= eligible.length) return false;
    const t = now();
    if (requestBudgetMs - (t - requestStartedMs) <= 0) return false;
    if (keyDeadlineMs - t <= 0) return false;
    const elapsedMs = Math.max(0, t - retryCheckpointMs);
    retryCheckpointMs = t;
    const budgetMs = policy.keyRetryTotalBudgetPerReviewAttemptMs;
    try {
      return await deps.storage.transaction(async (txn) => {
        const stored = (await txn.get<number>(LLM_PROXY_KEY_RETRY_MS_KEY)) ?? 0;
        const total = stored + elapsedMs;
        if (total >= budgetMs) return false;
        await txn.put(LLM_PROXY_KEY_RETRY_MS_KEY, total);
        retryAccumulatedMs = total;
        return true;
      });
    } catch {
      // Best-effort: the local accumulator still bounds this request when storage fails.
      const total = retryAccumulatedMs + elapsedMs;
      if (total >= budgetMs) return false;
      retryAccumulatedMs = total;
      return true;
    }
  };

  const recordCooldownFailure = async (
    keyId: string,
    reason: CooldownFailureReason,
    retryAfterHeader?: string | null,
  ): Promise<{ untilMs: number | null; writeFailed: boolean }> => {
    if (cooldown === undefined) return { untilMs: null, writeFailed: false };
    try {
      const rec = await cooldown.recordFailure({
        provider: upstreamProviderId,
        keyId,
        reason,
        ...(retryAfterHeader === undefined ? {} : { retryAfterHeader }),
        nowMs: now(),
        policy,
        expiresAtMs: record.expiresAt,
      });
      return { untilMs: rec?.until_ms ?? null, writeFailed: false };
    } catch (error) {
      logProxyFailure(deps, "cooldown_write_failed", {
        provider: upstreamProviderId,
        key_id: keyId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { untilMs: null, writeFailed: true };
    }
  };

  const auth = upstreamAuthFor(endpoint);

  for (const { entry, index } of eligible) {
    if (keyAttempt >= maxKeyAttempts) break;
    const attemptStartedMs = now();
    const attemptTimeoutMs = Math.min(
      policy.preFirstByteAttemptTimeoutMs,
      keyDeadlineMs - attemptStartedMs,
      requestBudgetMs - (attemptStartedMs - requestStartedMs),
    );
    if (attemptTimeoutMs <= 0) break;
    keyAttempt += 1;
    let tokenUsageJson: string | null = null;
    let attemptLedgerRecorded = false;
    const recordAttemptLedger = async (outcome: ProxyCallLedgerOutcome): Promise<void> => {
      if (attemptLedgerRecorded || ledgerHook === undefined) return;
      attemptLedgerRecorded = true;
      await ledgerHook({
        outcome,
        keyId: entry.keyId,
        startedAtMs: attemptStartedMs,
        tokenUsageJson,
      });
    };
    const forms = exactSecretForms(entry.plainKey);
    const headers = buildUpstreamHeaders(request.headers, auth, entry.plainKey);
    if (
      (upstreamProviderId === "opencode-go" || upstreamProviderId === "opencode-zen") &&
      !headers.has("x-opencode-session")
    ) {
      headers.set("x-opencode-session", `mstar-${record.attemptId}`);
    }
    // Alias mode scrubs non-SSE 2xx bodies, so ask for an unencoded response.
    if (aliasRecord !== undefined) headers.set("accept-encoding", "identity");
    // The timer bounds only fetch -> first forwardable byte; it is cleared on
    // every exit so a committed 2xx stream can run until the capability expires.
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.max(1, Math.floor(attemptTimeoutMs)),
    );
    const init = buildUpstreamInit(request.method, headers, bodyText, controller.signal);

    let upstream: Response | null = null;
    let fetchError: unknown;
    try {
      upstream = await (deps.fetchImpl ?? fetch)(composed.url.toString(), init);
    } catch (error) {
      fetchError = error;
    }

    if (upstream === null) {
      clearTimeout(timer);
      const timedOut = isTimeoutError(fetchError);
      const cd = await recordCooldownFailure(entry.keyId, "connect_reset");
      const willRetry = await decideWillRetry();
      await emitAttempt({
        key_id: entry.keyId,
        key_index: index,
        key_attempt: keyAttempt,
        pool_size: pool.length,
        status: null,
        reason: "connect_reset",
        first_byte_forwarded: false,
        will_retry: willRetry,
        cooldown_until_ms: cd.untilMs,
        fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
        scrubbed: false,
        ...(cd.writeFailed ? { cooldown_write_failed: true } : {}),
      });
      await recordAttemptLedger(timedOut ? "deadline" : "connect_reset");
      lastFailure = { kind: "error", timeout: timedOut };
      if (!willRetry) break;
      continue;
    }

    const status = upstream.status;
    if (status >= 200 && status < 300) {
      if (NULL_BODY_STATUSES.has(status)) {
        clearTimeout(timer);
        await emitAttempt({
          key_id: entry.keyId,
          key_index: index,
          key_attempt: keyAttempt,
          pool_size: pool.length,
          status,
          reason: "ok",
          first_byte_forwarded: false,
          will_retry: false,
          cooldown_until_ms: null,
          fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
          scrubbed: false,
        });
        await recordAttemptLedger("ok");
        return new Response(null, {
          status,
          headers: filterResponseHeaders(upstream.headers, true),
        });
      }
      const contentType = upstream.headers.get("content-type") ?? "";
      const isSse = contentType.toLowerCase().includes("text/event-stream");
      if (aliasRecord !== undefined && !isSse) {
        const contentEncoding = upstream.headers.get("content-encoding");
        const encoding = contentEncoding?.trim().toLowerCase() ?? "";
        if (encoding !== "" && encoding !== "identity") {
          clearTimeout(timer);
          try {
            await upstream.body?.cancel();
          } catch {
            // The upstream body is abandoned; cancellation is best effort.
          }
          await emitAttempt({
            key_id: entry.keyId,
            key_index: index,
            key_attempt: keyAttempt,
            pool_size: pool.length,
            status,
            reason: "scrub_failed",
            first_byte_forwarded: false,
            will_retry: false,
            cooldown_until_ms: null,
            fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
            scrubbed: true,
          });
          await recordAttemptLedger("scrub_failed");
          return refuse(502, "unscrubbable_encoding");
        }
      }
      let first: FirstByteResult;
      try {
        first = await createFirstByteStream(upstream.body, {
          forms,
          isSse,
          ...(aliasRecord === undefined ? {} : { scrubChunks: true }),
          maxFrameBytes: SSE_FRAME_MAX_BYTES,
          onPostFirstByteError: async (reason) => {
            await emitAttempt({
              key_id: entry.keyId,
              key_index: index,
              key_attempt: keyAttempt,
              pool_size: pool.length,
              status,
              reason,
              first_byte_forwarded: true,
              will_retry: false,
              cooldown_until_ms: null,
              fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
              scrubbed: isSse || aliasRecord !== undefined,
            });
            await recordAttemptLedger("post_first_byte");
          },
          ...(ledgerHook === undefined
            ? {}
            : {
                onResponseText: (text: string) => {
                  const usage = extractUsageJson(text, forms);
                  if (usage !== null) tokenUsageJson = usage;
                },
                onStreamClosed: async () => {
                  await recordAttemptLedger("ok");
                },
              }),
        });
      } finally {
        clearTimeout(timer);
      }
      if (first.ok) {
        await emitAttempt({
          key_id: entry.keyId,
          key_index: index,
          key_attempt: keyAttempt,
          pool_size: pool.length,
          status,
          reason: "ok",
          first_byte_forwarded: true,
          will_retry: false,
          cooldown_until_ms: null,
          fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
          scrubbed: isSse || aliasRecord !== undefined,
        });
        return new Response(first.body, {
          status,
          headers: filterResponseHeaders(upstream.headers, true),
        });
      }
      if (first.reason === "scrub_failed") {
        await emitAttempt({
          key_id: entry.keyId,
          key_index: index,
          key_attempt: keyAttempt,
          pool_size: pool.length,
          status,
          reason: "scrub_failed",
          first_byte_forwarded: false,
          will_retry: false,
          cooldown_until_ms: null,
          fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
          scrubbed: true,
        });
        await recordAttemptLedger("scrub_failed");
        const errored = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("sse frame exceeded limit"));
          },
        });
        return new Response(errored, {
          status,
          headers: filterResponseHeaders(upstream.headers, true),
        });
      }
      const cd = await recordCooldownFailure(entry.keyId, "connect_reset");
      const willRetry = await decideWillRetry();
      await emitAttempt({
        key_id: entry.keyId,
        key_index: index,
        key_attempt: keyAttempt,
        pool_size: pool.length,
        status,
        reason: "connect_reset",
        first_byte_forwarded: false,
        will_retry: willRetry,
        cooldown_until_ms: cd.untilMs,
        fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
        scrubbed: false,
        ...(cd.writeFailed ? { cooldown_write_failed: true } : {}),
      });
      await recordAttemptLedger(first.timeout ? "deadline" : "connect_reset");
      lastFailure = { kind: "error", timeout: first.timeout };
      if (!willRetry) break;
      continue;
    }

    if (isRetryableStatus(status)) {
      let bytes: Uint8Array;
      try {
        bytes = await readBoundedBody(upstream.body, MAX_ERROR_BODY_BYTES);
      } catch (error) {
        clearTimeout(timer);
        const timedOut = isTimeoutError(error);
        const cd = await recordCooldownFailure(entry.keyId, "connect_reset");
        const willRetry = await decideWillRetry();
        await emitAttempt({
          key_id: entry.keyId,
          key_index: index,
          key_attempt: keyAttempt,
          pool_size: pool.length,
          status: null,
          reason: "connect_reset",
          first_byte_forwarded: false,
          will_retry: willRetry,
          cooldown_until_ms: cd.untilMs,
          fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
          scrubbed: false,
          ...(cd.writeFailed ? { cooldown_write_failed: true } : {}),
        });
        await recordAttemptLedger(timedOut ? "deadline" : "connect_reset");
        lastFailure = { kind: "error", timeout: timedOut };
        if (!willRetry) break;
        continue;
      }
      clearTimeout(timer);
      const rawText = decoder.decode(bytes);
      const contentType = upstream.headers.get("content-type");
      const scrubbedText = scrubErrorBody(bytes, contentType, forms);
      const reason: ProxyKeyAttemptReason =
        status === 401
          ? "http_401"
          : status === 403
            ? "http_403"
            : status === 429
              ? "http_429"
              : "http_5xx";
      const ledgerOutcome: ProxyCallLedgerOutcome =
        status === 401
          ? "http_401"
          : status === 403
            ? "http_403"
            : status === 429
              ? "http_429"
              : "http_5xx";
      const cooldownReason: CooldownFailureReason =
        status === 401
          ? "http_401"
          : status === 403
            ? isCredentialRevoked403(rawText)
              ? "http_403_revoked"
              : "http_403"
            : status === 429
              ? "http_429"
              : "http_5xx";
      const retryAfter = upstream.headers.get("retry-after");
      const cd = await recordCooldownFailure(entry.keyId, cooldownReason, retryAfter);
      const willRetry = await decideWillRetry();
      await emitAttempt({
        key_id: entry.keyId,
        key_index: index,
        key_attempt: keyAttempt,
        pool_size: pool.length,
        status,
        reason,
        first_byte_forwarded: false,
        will_retry: willRetry,
        cooldown_until_ms: cd.untilMs,
        fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
        scrubbed: true,
        ...(cd.writeFailed ? { cooldown_write_failed: true } : {}),
      });
      await recordAttemptLedger(ledgerOutcome);
      lastFailure = {
        kind: "status",
        status,
        bodyText: scrubbedText,
        headers: upstream.headers,
        nullBody: NULL_BODY_STATUSES.has(status),
      };
      if (!willRetry) break;
      continue;
    }

    // Non-retryable status (400, other 4xx, 3xx): never rotate keys.
    try {
      const bytes = await readBoundedBody(upstream.body, MAX_ERROR_BODY_BYTES);
      clearTimeout(timer);
      const rawText = decoder.decode(bytes);
      const text = scrubErrorBody(bytes, upstream.headers.get("content-type"), forms);
      const reason: ProxyKeyAttemptReason =
        status === 400 && isContextLengthText(rawText) ? "context_length" : "bad_request";
      await emitAttempt({
        key_id: entry.keyId,
        key_index: index,
        key_attempt: keyAttempt,
        pool_size: pool.length,
        status,
        reason,
        first_byte_forwarded: false,
        will_retry: false,
        cooldown_until_ms: null,
        fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
        scrubbed: true,
      });
      await recordAttemptLedger(reason === "context_length" ? "context_length" : "bad_request");
      const body = text === "" && NULL_BODY_STATUSES.has(status) ? null : text;
      return new Response(body, {
        status,
        headers: filterResponseHeaders(upstream.headers, false),
      });
    } catch (error) {
      clearTimeout(timer);
      const timedOut = isTimeoutError(error);
      await recordAttemptLedger(timedOut ? "deadline" : "connect_reset");
      return refuse(timedOut ? 504 : 502, timedOut ? "upstream_timeout" : "upstream_error");
    }
  }

  if (lastFailure === null) {
    await emitAttempt({
      key_id: null,
      key_index: 0,
      key_attempt: keyAttempt,
      pool_size: pool.length,
      status: null,
      reason: "deadline",
      first_byte_forwarded: false,
      will_retry: false,
      cooldown_until_ms: null,
      fallback_reserve_remaining_ms: fallbackReserveRemainingMs(),
      scrubbed: false,
    });
    return refuse(504, "deadline");
  }
  return buildRetryOutcome(lastFailure);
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
