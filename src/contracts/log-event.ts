/**
 * The versioned, attempt-correlated log-event envelope: the closed vocabulary
 * and the constructor every emit point builds through.
 *
 * Contract: `.mstar/iterations/v1.33-review-recovery-observability/specs/
 * ai-dense-review-logging.md` § Event envelope, § Bounds, § Redaction.
 *
 * Deliberately pure: no I/O, no `src/pipeline` import and no store import. A
 * caller that holds the session's exact secret values passes them in through
 * `secrets`; the contract never reads them itself.
 */
import { REDACTED, redactSecretShapes } from "../../packages/shared/src/secret-shapes";
import { isFailureCode, type FailureCode } from "./failure-codes";
import { FAILURE_STAGES, type FailureStage } from "../store/failure-store";

/** Bumped when a key's meaning changes, never for a new catalog event. */
export const LOG_EVENT_VERSION = 1;

export const ATTEMPT_EVENT_SOURCES = Object.freeze([
  "webhook",
  "consumer",
  "workflow",
  "runner",
  "sandbox",
  "check",
  "reconcile",
  "log",
] as const);
export type AttemptEventSource = (typeof ATTEMPT_EVENT_SOURCES)[number];

/**
 * The catalog's 47 unique names. `side_store_fault`, `consumer_settings_degraded`
 * and `check_update_finished` have more than one `source`; the emit point picks
 * it, the name is stored once.
 */
export const ATTEMPT_EVENT_NAMES = Object.freeze([
  "webhook_enqueued",
  "webhook_delivery_refused",
  "webhook_prepare_failed",
  "consumer_delivery_finished",
  "consumer_admission_decided",
  "consumer_succession_probed",
  "consumer_handoff_created",
  "consumer_workflow_create",
  "consumer_guard_retry",
  "consumer_drop_decided",
  "consumer_delivery_dropped",
  "consumer_delivery_probe",
  "consumer_maintenance_settled",
  "consumer_delivery_thrown",
  "consumer_settings_degraded",
  "consumer_batch_halted",
  "consumer_halt_settle_failed",
  "workflow_step_started",
  "workflow_step_completed",
  "workflow_step_failed",
  "workflow_review_classified",
  "workflow_settlement_finished",
  "workflow_successor_recorded",
  "workflow_input_capture",
  "workflow_credential_pool",
  "workflow_credentials_assembled",
  "workflow_usage_applied",
  "workflow_review_degraded",
  "workflow_publication_recorded",
  "workflow_settlement_path",
  "runner_milestone",
  "runner_token_usage",
  "runner_result",
  "runner_fact",
  "runner_document_read",
  "sandbox_command_finished",
  "sandbox_output",
  "sandbox_teardown",
  "sandbox_stream_notice",
  "check_update_finished",
  "check_recovery_finished",
  "reconcile_settlement_replayed",
  "reconcile_lost_reply_settled",
  "reconcile_claim_restored",
  "reconcile_publication_finished",
  "side_store_fault",
  "log_budget_exhausted",
] as const);
export type AttemptEventName = (typeof ATTEMPT_EVENT_NAMES)[number];

export const ATTEMPT_EVENT_OUTCOMES = Object.freeze([
  "ok",
  "failed",
  "unknown",
  "skipped",
  "refused",
] as const);
export type AttemptEventOutcome = (typeof ATTEMPT_EVENT_OUTCOMES)[number];

/** Mirrors `AttemptPhase` (`src/pipeline/review-attempt-execution.ts`); the contract test pins parity. */
export const ATTEMPT_PHASES = Object.freeze(["prepare", "review", "collect", "publish"] as const);
export type AttemptPhase = (typeof ATTEMPT_PHASES)[number];

/** The thirteen always-present keys, plus `content` (sandbox_output only). */
export const LOG_EVENT_KEYS = Object.freeze([
  "v",
  "ts",
  "source",
  "event",
  "attempt_id",
  "delivery_key",
  "workflow_instance",
  "phase",
  "stage",
  "outcome",
  "error_code",
  "duration_ms",
  "data",
  "content",
] as const);

export const EVENT_DATA_MAX_BYTES = 8_192;
export const CHUNK_MAX_BYTES = 65_536;
export const STDOUT_TAIL_BYTES = 16_384;
export const MILESTONE_MAX_ENTRIES = 160;
export const COMMAND_TAIL_BYTES = 3_072;
export const COMMAND_HEAD_BYTES = 2_048;
export const ATTEMPT_MAX_EVENTS = 512;
export const ATTEMPT_MAX_CHUNKS = 8;
export const NOTICE_MAX_ENTRIES = 32;
export const FACT_MAX_ENTRIES = 64;
export const RESULT_SUMMARY_MAX_BYTES = 4_096;
export const EVENT_WRITE_WAIT_MS = 500;
export const ATTEMPT_LOG_RETENTION_DAYS = 30;
export const PRUNE_BATCH_ROWS = 5_000;

/**
 * `consumer_batch_halted.halt` / `consumer_halt_settle_failed.halt`: exactly
 * `HALT_SETTLEMENT`'s keys (`src/pipeline/consumer.ts`). A new halt state
 * extends this enum in the same change; the contract test fails on drift.
 */
export const REVIEW_HALT_STATES = Object.freeze([
  "paused-platform",
  "blocked-deployment-gate",
] as const);
export type ReviewHaltState = (typeof REVIEW_HALT_STATES)[number];

/**
 * `webhook_prepare_failed.step`: the `onFailure` label of `runBeforeEnqueue`'s
 * two call sites (`src/worker/handlers.ts`). Passing the call site's own label
 * closes the enum; a renamed or new label is a deliberate extension.
 */
export const WEBHOOK_PREPARE_STEPS = Object.freeze([
  "pre-enqueue hook failed — the refusal still holds",
  "pre-enqueue hook failed — enqueueing anyway",
] as const);
export type WebhookPrepareStep = (typeof WEBHOOK_PREPARE_STEPS)[number];

/**
 * The closed `data` enums a stored event must satisfy. The envelope enums are
 * always checked; an event absent here has no closed data enum yet.
 */
const EVENT_DATA_ENUMS: Partial<Record<AttemptEventName, Record<string, readonly string[]>>> = {
  consumer_batch_halted: { halt: REVIEW_HALT_STATES },
  consumer_halt_settle_failed: { halt: REVIEW_HALT_STATES },
  webhook_prepare_failed: { step: WEBHOOK_PREPARE_STEPS },
};

const RESERVED_DATA_KEYS: ReadonlySet<string> = new Set([
  "authorization",
  "token",
  "access_token",
  "refresh_token",
  "api_key",
  "apikey",
  "secret",
  "client_secret",
  "password",
  "private_key",
  "credential",
  "credentials",
  "cookie",
  "set_cookie",
]);

const INPUT_KEYS: ReadonlySet<string> = new Set([
  "source",
  "event",
  "attempt_id",
  "delivery_key",
  "workflow_instance",
  "phase",
  "stage",
  "outcome",
  "error_code",
  "duration_ms",
  "data",
  "content",
  "secrets",
  "ts_ms",
]);

const MAX_DATA_DEPTH = 4;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type AttemptEventEnvelope = {
  v: typeof LOG_EVENT_VERSION;
  ts: string;
  source: AttemptEventSource;
  event: AttemptEventName;
  attempt_id: string | null;
  delivery_key: string | null;
  workflow_instance: string | null;
  phase: AttemptPhase | null;
  stage: FailureStage | null;
  outcome: AttemptEventOutcome | null;
  error_code: FailureCode | null;
  duration_ms: number | null;
  data: Record<string, unknown>;
  content?: string;
};

/** One emit point's fact, before the writer fills `v`, `ts` and the null states. */
export type AttemptEventInput = {
  source: AttemptEventSource;
  event: AttemptEventName;
  attempt_id?: string | null;
  delivery_key?: string | null;
  workflow_instance?: string | null;
  phase?: AttemptPhase | null;
  stage?: FailureStage | null;
  outcome?: AttemptEventOutcome | null;
  error_code?: FailureCode | null;
  duration_ms?: number | null;
  data?: Record<string, unknown>;
  content?: string;
  secrets?: readonly string[];
  ts_ms?: number;
};

function redact(text: string, secrets: readonly string[]): string {
  let out = redactSecretShapes(text);
  for (const secret of new Set(secrets)) {
    if (secret === "") continue;
    out = out.split(secret).join(REDACTED);
  }
  return out;
}

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value) ?? "").length;
}

/** Cut at a UTF-8 byte bound without splitting a code point. */
function cutToBytes(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end] ?? 0) >= 0x80 && (bytes[end] ?? 0) < 0xc0) end -= 1;
  return decoder.decode(bytes.subarray(0, end));
}

function withTruncated(data: Record<string, unknown>, keys: Iterable<string>): Record<string, unknown> {
  const list = [...keys].sort();
  return list.length === 0 ? data : { ...data, truncated: list };
}

function sanitizeValue(
  value: unknown,
  depth: number,
  secrets: readonly string[],
  cut: Set<string>,
  key: string,
): unknown {
  if (typeof value === "string") return redact(value, secrets);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (depth >= MAX_DATA_DEPTH) {
    cut.add(key);
    return null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1, secrets, cut, key));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
      out[name] = RESERVED_DATA_KEYS.has(name.toLowerCase())
        ? REDACTED
        : sanitizeValue(item, depth + 1, secrets, cut, key);
    }
    return out;
  }
  return null;
}

function sanitizeData(
  input: Record<string, unknown>,
  secrets: readonly string[],
): { data: Record<string, unknown>; cut: string[] } {
  const cut = new Set<string>();
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    data[key] = RESERVED_DATA_KEYS.has(key.toLowerCase())
      ? REDACTED
      : sanitizeValue(value, 1, secrets, cut, key);
  }
  return { data, cut: [...cut] };
}

/** Cut the heaviest top-level value once; `truncated` is writer-owned and never cut. */
function cutHeaviestValue(
  data: Record<string, unknown>,
  cut: ReadonlySet<string>,
): { data: Record<string, unknown>; key: string } | null {
  let heaviest: string | null = null;
  let heaviestBytes = -1;
  for (const [key, value] of Object.entries(data)) {
    if (key === "truncated") continue;
    const bytes = jsonBytes(value);
    if (bytes > heaviestBytes) {
      heaviest = key;
      heaviestBytes = bytes;
    }
  }
  if (heaviest === null) return null;
  const value = data[heaviest];
  if (typeof value !== "string") return { data: { ...data, [heaviest]: null }, key: heaviest };
  const headroom =
    EVENT_DATA_MAX_BYTES -
    jsonBytes(withTruncated({ ...data, [heaviest]: "" }, new Set([...cut, heaviest])));
  return {
    data: { ...data, [heaviest]: cutToBytes(value, Math.max(0, headroom)) },
    key: heaviest,
  };
}

/**
 * Every `data` value over `EVENT_DATA_MAX_BYTES` is cut and its key listed in
 * `data.truncated`. A key dropped for depth or a non-string value replaced by
 * `null` is listed the same way, so a cut is never silent. `null` when no cut
 * can bring the object under the bound.
 */
function boundData(input: Record<string, unknown>, initialCut: readonly string[]): Record<string, unknown> | null {
  const cut = new Set(initialCut);
  let data = input;
  for (let guard = 0; guard < 64; guard += 1) {
    const candidate = withTruncated(data, cut);
    if (jsonBytes(candidate) <= EVENT_DATA_MAX_BYTES) return candidate;
    const next = cutHeaviestValue(data, cut);
    if (next === null) return null;
    cut.add(next.key);
    data = next.data;
  }
  return null;
}

function isNullableString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

/**
 * Fill every envelope key, validate the closed sets, redact and bound.
 * `null` for an unknown top-level key or an unknown enum member — the envelope
 * is closed, so a value off the vocabulary is never stored.
 */
export function buildAttemptEvent(
  input: AttemptEventInput,
  nowMs: number,
): AttemptEventEnvelope | null {
  if (input === null || typeof input !== "object") return null;
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.has(key)) return null;
  }
  if (!ATTEMPT_EVENT_SOURCES.includes(input.source)) return null;
  if (!ATTEMPT_EVENT_NAMES.includes(input.event)) return null;
  if (!isNullableString(input.attempt_id)) return null;
  if (!isNullableString(input.delivery_key)) return null;
  if (!isNullableString(input.workflow_instance)) return null;

  const phase = input.phase ?? null;
  if (phase !== null && !ATTEMPT_PHASES.includes(phase)) return null;
  const stage = input.stage ?? null;
  if (stage !== null && !FAILURE_STAGES.includes(stage)) return null;
  const outcome = input.outcome ?? null;
  if (outcome !== null && !ATTEMPT_EVENT_OUTCOMES.includes(outcome)) return null;
  const errorCode = input.error_code ?? null;
  if (errorCode !== null && !isFailureCode(errorCode)) return null;
  const durationMs = input.duration_ms ?? null;
  if (durationMs !== null && (!Number.isSafeInteger(durationMs) || durationMs < 0)) return null;

  if (
    input.data !== undefined &&
    (input.data === null || typeof input.data !== "object" || Array.isArray(input.data))
  ) {
    return null;
  }
  const secrets = input.secrets ?? [];
  const sanitized = sanitizeData(input.data ?? {}, secrets);
  const data = boundData(sanitized.data, sanitized.cut);
  if (data === null) return null;

  const enums = EVENT_DATA_ENUMS[input.event];
  if (enums !== undefined) {
    for (const [key, allowed] of Object.entries(enums)) {
      const value = data[key];
      if (value === undefined || value === null) continue;
      if (typeof value !== "string" || !allowed.includes(value)) return null;
    }
  }

  const tsMs = typeof input.ts_ms === "number" && Number.isFinite(input.ts_ms) ? input.ts_ms : nowMs;
  const envelope: AttemptEventEnvelope = {
    v: LOG_EVENT_VERSION,
    ts: new Date(tsMs).toISOString(),
    source: input.source,
    event: input.event,
    attempt_id: input.attempt_id ?? null,
    delivery_key: input.delivery_key ?? null,
    workflow_instance: input.workflow_instance ?? null,
    phase,
    stage,
    outcome,
    error_code: errorCode,
    duration_ms: durationMs,
    data,
  };
  if (input.event === "sandbox_output" && typeof input.content === "string") {
    envelope.content = cutToBytes(redact(input.content, secrets), CHUNK_MAX_BYTES);
  }
  return envelope;
}
