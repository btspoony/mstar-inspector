/**
 * The versioned, attempt-correlated log-event envelope: the closed vocabulary
 * and the constructor every emit point builds through.
 *
 * Contract: `docs/specs/architecture/ai-dense-review-logging.md`
 * § Event envelope, § Bounds, § Redaction.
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
  "proxy",
] as const);
export type AttemptEventSource = (typeof ATTEMPT_EVENT_SOURCES)[number];

/**
 * The catalog's 55 unique names. `side_store_fault`, `consumer_settings_degraded`
 * and `check_update_finished` have more than one `source`; the emit point picks
 * it, the name is stored once.
 *
 * `workflow_pre_return_checkpoint` and `workflow_platform_boundary_failed` are
 * the paid step's own boundary record: the callback states what it last did and
 * whether a durable result exists BEFORE returning, so a platform failure of a
 * completed step is never silent.
 */
const ATTEMPT_EVENT_NAMES = Object.freeze([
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
  "consumer_delivery_retry",
  "consumer_settings_degraded",
  "consumer_batch_halted",
  "consumer_halt_settle_failed",
  "workflow_step_started",
  "workflow_step_completed",
  "workflow_step_failed",
  "workflow_pre_return_checkpoint",
  "workflow_platform_boundary_failed",
  "workflow_settlement_unobserved",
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
  "sandbox_process_observed",
  "sandbox_output",
  "sandbox_teardown",
  "sandbox_stream_notice",
  "check_update_finished",
  "check_recovery_finished",
  "reconcile_settlement_replayed",
  "reconcile_lost_reply_settled",
  "reconcile_lost_reply_deferred",
  "reconcile_lost_reply_failed",
  "reconcile_claim_restored",
  "reconcile_publication_finished",
  "side_store_fault",
  "log_budget_exhausted",
  "proxy_key_attempt",
] as const);
export type AttemptEventName = (typeof ATTEMPT_EVENT_NAMES)[number];

const ATTEMPT_EVENT_OUTCOMES = Object.freeze([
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

const WORKFLOW_STEPS = Object.freeze([
  "prepare",
  "launch-runner",
  "wait-runner",
  "settle-runner",
  "generation-fence",
  "review",
  "collect",
  "publish",
  "settle-failure",
  "successor",
  "cleanup",
] as const);

/** What the paid callback proved about its durable result at the boundary. */
const WORKFLOW_PERSISTED_STATES = Object.freeze(["persisted", "unknown"] as const);

/** Whether the pre-return checkpoint itself reached the store. */
const WORKFLOW_CHECKPOINT_STATES = Object.freeze(["recorded", "refused"] as const);

/** Closed reason set for `proxy_key_attempt.reason`; an off-vocabulary value refuses the event. */
export const PROXY_KEY_ATTEMPT_REASONS = Object.freeze([
  "http_401",
  "http_403",
  "http_429",
  "http_5xx",
  "connect_reset",
  "bad_request",
  "context_length",
  "post_first_byte",
  "cooldown",
  "pool_empty",
  "deadline",
  "capability_invalid",
  "scrub_failed",
  "ok",
] as const);
export type ProxyKeyAttemptReason = (typeof PROXY_KEY_ATTEMPT_REASONS)[number];

/**
 * The closed `data` enums of the catalog. A present value outside its set
 * refuses the whole event; an absent or `null` value is the caller's "not
 * applicable". Conditional cross-field rules (a `workflow_settlement_path`
 * reason only on `stop_unrecorded`, a `reconcile_publication_finished` outcome
 * pair per lane) stay the emit point's contract: the set below is the union.
 */
const ATTEMPT_EVENT_DATA_ENUMS: Partial<Record<AttemptEventName, Record<string, readonly string[]>>> = {
  consumer_delivery_finished: {
    kind: ["ok", "routed", "guard-held", "paused", "degraded", "superseded", "budget-exhausted", "unknown"],
  },
  consumer_delivery_dropped: { kind: ["benign_duplicate", "owed"] },
  consumer_drop_decided: { cause: ["retries_exhausted", "claim_restore_failed"] },
  consumer_delivery_probe: {
    probe: ["comment_claim_replay", "live_head_unreadable", "live_head_chosen"],
  },
  consumer_delivery_thrown: { handler: ["process_message", "maintenance"] },
  consumer_delivery_retry: { handler: ["process_message"] },
  consumer_succession_probed: {
    probe_due: ["guard_expired", "hard_stop"],
    evidence: ["no-container", "revoked", "running", "unavailable"],
  },
  consumer_workflow_create: { outcome: ["created", "ambiguous", "failed"] },
  consumer_guard_retry: { reason: ["guard_held", "maintenance"] },
  consumer_settings_degraded: {
    setting: ["check_budgets", "concurrency", "default_review_level", "seat", "recheck_assignment", "attempt_cap"],
  },
  consumer_batch_halted: { halt: REVIEW_HALT_STATES },
  consumer_halt_settle_failed: { halt: REVIEW_HALT_STATES },
  workflow_step_started: { step: WORKFLOW_STEPS },
  workflow_step_completed: { step: WORKFLOW_STEPS },
  workflow_step_failed: { step: WORKFLOW_STEPS },
  workflow_pre_return_checkpoint: {
    step: WORKFLOW_STEPS,
    persisted: WORKFLOW_PERSISTED_STATES,
  },
  workflow_platform_boundary_failed: {
    step: WORKFLOW_STEPS,
    persisted: WORKFLOW_PERSISTED_STATES,
    checkpoint: WORKFLOW_CHECKPOINT_STATES,
  },
  workflow_settlement_unobserved: {
    step: WORKFLOW_STEPS,
    class: ["failure", "unknown", "moved-head", "container-lost", "config-unresolved", "budget"],
    // The launch fence as the settlement saw it: `absent` (no row at all) is a
    // state the incomplete lane selects, `abandoned` is cleanup's, and
    // `unreadable` names a fence nothing could decode.
    launch: ["persisted", "unpayable", "payable", "unreadable", "absent", "abandoned"],
    disposition: ["owed"],
    owner: [
      "incomplete-settlement",
      "lost-reply-sweep",
      "operator",
      "publication-recovery",
      "check-reconciler",
      "adoption-lane",
      "unobserved",
    ],
    // Why a delivered publication is not a concluded settlement: proof or the
    // lifecycle apply is owed to the publication lane, or the Check obligation
    // is the reconciler's.
    discharge: ["not-dispatchable", "recovery-held", "proof-owed", "apply-owed", "check-owed"],
  },
  workflow_review_classified: {
    class: [
      "no_diff",
      "no_increment",
      "recheck_no_fit",
      "moved_head",
      "check_superseded",
      "already_reviewed",
      "publication_exists",
      "trigger_rearmed",
      "trigger_coalesced",
      "trigger_deferred",
      "trigger_refused",
      "adoption_input_overflow",
    ],
  },
  workflow_settlement_path: {
    class: ["unresolved", "unobservable", "failed", "budget_exhausted", "stop_unrecorded"],
    reason: ["no_handoff_or_already_recorded", "no_check_pair"],
  },
  workflow_settlement_finished: { kind: ["ok", "unknown", "budget-exhausted"] },
  workflow_successor_recorded: { outcome: ["enqueued", "owed", "none"] },
  // Optional `key_ids: string[]` (ordered 16-hex) rides only on `accepted` events.
  workflow_credential_pool: { state: ["accepted", "dropped", "empty"] },
  proxy_key_attempt: { reason: PROXY_KEY_ATTEMPT_REASONS },
  workflow_input_capture: {
    input: [
      "report_context",
      "lifecycle_journal",
      "lifecycle_targets",
      "increment_base",
      "increment_diff",
      "diff",
      "discussion",
      "thread_binding",
    ],
    fallback: ["full_diff", "local_clone", "context_unavailable", "later_round", "declined", "none"],
  },
  workflow_usage_applied: { reason: ["row_not_written", "already_charged"] },
  workflow_review_degraded: {
    reason: ["schema_invalid", "settlement_started"],
    phase: ["confirmed", "unknown", "settlement-owned", "failed"],
  },
  workflow_publication_recorded: {
    surface: ["overall", "line_comments", "inline_resolve", "degraded_cleanup"],
    outcome: [
      "staged",
      "not_staged",
      "journal_conflict",
      "discovery_only",
      "not_dispatchable",
      "handed_to_recovery",
      "rejected",
      "proof_unwritten",
      "apply_pending",
      "apply_failed",
      "line_fallback",
      "resolve_enqueued",
      "resolve_deferred",
      "resolve_done",
      "resolve_failed",
      "cleanup_done",
      "cleanup_skipped",
      "cleanup_failed",
    ],
  },
  sandbox_command_finished: {
    method: ["provision", "run_command", "run_marked"],
    result: [
      "ran",
      "timeout_kill",
      "deadline_spent",
      "reply_lost",
      "not_running",
      "marker_mismatch",
      "marker_unreadable",
      "retired",
      "threw",
      "provisioned",
      "unavailable",
      "misconfigured",
    ],
    evidence_status: ["captured", "unavailable", "none"],
  },
  sandbox_stream_notice: {
    notice: ["stderr_capped", "progress_capped", "heartbeat_capped", "stderr_oversized", "stderr_incomplete", "truncated"],
  },
  sandbox_process_observed: {
    state: ["running", "exited", "lost", "unavailable"],
  },
  sandbox_teardown: {
    result: ["destroyed", "stopped", "unknown", "unproven"],
    retention: ["retained", "no-paid-work", "unknown"],
    process_state: ["running", "exited", "lost", "unavailable"],
    stop_reason: ["exited", "lost", "unavailable", "deadline_exhausted", "result_uncollectible", "none"],
  },
  runner_result: { result_kind: ["review_envelope", "budget_exhausted_signal"] },
  runner_fact: {
    fact: [
      "recheck_skipped",
      "recheck_fitted",
      "recheck_seat_aborted",
      "recheck_seat_retried",
      "recheck_seat_failed",
      "report_skipped",
      "report_seat_aborted",
      "report_seat_failed",
      "credential_pool",
      "custom_provider_collision",
      "seat_stopped",
      "seat_lost",
      "no_usable_seat",
      "fatal",
      "truncated",
    ],
  },
  runner_document_read: {
    document: ["applied_model", "report"],
    status: ["read", "overflow", "unreadable", "absent", "read_failed", "invalid_json", "invalid_document", "empty", "stale_head"],
  },
  runner_token_usage: {
    status: ["applied", "read_failed", "overflow", "unreadable", "invalid_json", "invalid_document", "foreign_nonce"],
  },
  webhook_delivery_refused: { outcome: ["skipped", "retry", "failed"] },
  webhook_prepare_failed: { step: WEBHOOK_PREPARE_STEPS },
  side_store_fault: {
    op: ["read", "write", "mixed"],
    store: [
      "idempotency_kv",
      "comment_claim",
      "delivery_refusal",
      "review_failures",
      "pr_head_watermark",
      "publication_journal",
      "reviews",
      "review_checks",
      "supersede_probe",
      "review_threads",
      "inflight",
      "attempt_settlement",
      "attempt_observation",
      "usage_events",
      "degraded_claim",
      "launch",
      "check_generation",
      "recheck_accounting",
      "publication_claim",
      "publication_proof",
      "completion_kv",
      "line_comment_ids",
      "attempt_log",
    ],
  },
  check_update_finished: {
    action: ["begin", "queued_relabel", "in_progress", "terminalize", "abandon", "settle"],
  },
  check_recovery_finished: {
    outcome: [
      "concluded",
      "deferred_pending_publication",
      "deferred_paused",
      "deferred_dispatch_pending",
      "deferred_budget",
      "correction_dropped",
      "correction_held",
      "correction_replaced",
      "correction_reopened",
      "correction_remote_replacement_planned",
      "unconfirmed",
      "stop_unreadable",
      "gave_up",
      "row_failed",
      "claim_moved",
      "deferred_recovery",
    ],
  },
  reconcile_settlement_replayed: { lane: ["incomplete", "unpublished", "adoption"] },
  log_budget_exhausted: { cut: ["events", "chunks", "backfill", "handoff"] },
  reconcile_publication_finished: {
    lane: ["publication", "line"],
    outcome: [
      "sent",
      "superseded",
      "target_busy",
      "authority_busy",
      "claim_moved",
      "failed",
      "budget_refused",
      "discovered",
      "discovery_deferred",
      "discovery_failed",
      "capture_failed",
      "send_failed",
      "unresolved",
      "unresolvable",
      "applied",
    ],
  },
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

/** Optional non-negative safe-integer `data` fields per event; absent or null means not applicable. */
const ATTEMPT_EVENT_DATA_INTEGERS: Partial<Record<AttemptEventName, readonly string[]>> = {
  webhook_enqueued: ["coordinator_generation"],
  proxy_key_attempt: [
    "key_index",
    "key_attempt",
    "pool_size",
    "status",
    "cooldown_until_ms",
    "fallback_reserve_remaining_ms",
  ],
};

/** Present non-null scalar `data` fields whose whole value must match a pattern (16-hex key ids). */
const ATTEMPT_EVENT_DATA_PATTERNS: Partial<Record<AttemptEventName, Record<string, RegExp>>> = {
  proxy_key_attempt: { key_id: /^[0-9a-f]{16}$/ },
};

/** Present non-null array `data` fields whose every item must match a pattern (16-hex key ids). */
const ATTEMPT_EVENT_DATA_ARRAY_PATTERNS: Partial<Record<AttemptEventName, Record<string, RegExp>>> = {
  workflow_credential_pool: { key_ids: /^[0-9a-f]{16}$/ },
};

/**
 * `data` keys whose value is a validated SHA identity. Only a bare 40- or
 * 64-hex value under one of these keys skips the bare-hex secret shape; every
 * other shape, and every exact secret, still redacts (a malformed value keeps
 * the normal hex redaction).
 */
const SHA_IDENTITY_KEYS: Readonly<Record<string, true>> = {
  head_sha: true,
  held_head_sha: true,
  keyed_head_sha: true,
  live_head_sha: true,
  claimed_head_sha: true,
  checked_out_head_sha: true,
  base_sha: true,
  merge_sha: true,
};
/**
 * `runner_result` is the one event whose documented `data.sha256` is the
 * worker's digest of the whole stdout result. Only that event's top-level
 * `sha256` key, and only a bare 64-hex value, skips the bare-hex shape.
 */
const DIGEST_IDENTITY_KEYS: Readonly<Record<string, true>> = { sha256: true };
const NO_DIGEST_IDENTITY_KEYS: Readonly<Record<string, true>> = Object.freeze({});

/** Exact whole-value check: no regex tail match, no trailing newline/CR surfacing. */
function isBareShaIdentity(value: string): boolean {
  if (value.length !== 40 && value.length !== 64) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const isDigit = code >= 48 && code <= 57;
    const isLower = code >= 97 && code <= 102;
    const isUpper = code >= 65 && code <= 70;
    if (!isDigit && !isLower && !isUpper) return false;
  }
  return true;
}

/**
 * The key a generic data cut names its cut keys under. `sandbox_output` keeps
 * its catalog boolean `data.truncated` for the stream itself, so its cut-key
 * list rides beside it under this key instead of replacing the boolean.
 */
const STREAM_TRUNCATED_KEYS = "truncated_keys";
const DATA_TRUNCATED_KEYS = "truncated";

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

function redact(text: string, secrets: readonly string[], skipBareHex = false): string {
  let out = skipBareHex ? redactSecretShapes(text, { skipBareHex: true }) : redactSecretShapes(text);
  for (const secret of new Set(secrets)) {
    if (secret === "") continue;
    out = out.split(secret).join(REDACTED);
  }
  return out;
}

/** Redact a free-text detail exactly as a `data` string is redacted (shapes, then exact secrets). */
export function redactLogText(text: string, secrets: readonly string[] = []): string {
  return redact(text, secrets);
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

function withCutList(
  data: Record<string, unknown>,
  keys: Iterable<string>,
  listKey: string,
): Record<string, unknown> {
  const list = [...keys].sort();
  return list.length === 0 ? data : { ...data, [listKey]: list };
}

function sanitizeValue(
  value: unknown,
  depth: number,
  secrets: readonly string[],
  cut: Set<string>,
  key: string,
  digestKeys: Readonly<Record<string, true>>,
): unknown {
  if (typeof value === "string") {
    // Only a TOP-LEVEL scalar under an identity key skips the bare-hex shape:
    // a nested string never inherits its parent's key.
    if (depth === 1 && digestKeys[key] === true && value.length === 64 && isBareShaIdentity(value)) {
      return redact(value, secrets, true);
    }
    return depth === 1 && SHA_IDENTITY_KEYS[key] === true && isBareShaIdentity(value)
      ? redact(value, secrets, true)
      : redact(value, secrets);
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (depth >= MAX_DATA_DEPTH) {
    cut.add(key);
    return null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1, secrets, cut, key, digestKeys));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
      out[name] = RESERVED_DATA_KEYS.has(name.toLowerCase())
        ? REDACTED
        : sanitizeValue(item, depth + 1, secrets, cut, key, digestKeys);
    }
    return out;
  }
  return null;
}

function sanitizeData(
  input: Record<string, unknown>,
  secrets: readonly string[],
  digestKeys: Readonly<Record<string, true>>,
): { data: Record<string, unknown>; cut: string[] } {
  const cut = new Set<string>();
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    data[key] = RESERVED_DATA_KEYS.has(key.toLowerCase())
      ? REDACTED
      : sanitizeValue(value, 1, secrets, cut, key, digestKeys);
  }
  return { data, cut: [...cut] };
}

/**
 * The longest prefix of `value` whose SERIALIZED form keeps the whole `data`
 * object under `EVENT_DATA_MAX_BYTES`. Measuring the serialized object is what
 * keeps quotes, backslashes and newlines from defeating the byte budget.
 */
function cutStringToFit(
  data: Record<string, unknown>,
  key: string,
  value: string,
  cut: ReadonlySet<string>,
  listKey: string,
): string {
  const fits = (text: string): boolean =>
    jsonBytes(withCutList({ ...data, [key]: text }, new Set([...cut, key]), listKey)) <=
    EVENT_DATA_MAX_BYTES;
  let low = 0;
  let high = encoder.encode(value).length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(cutToBytes(value, mid))) low = mid;
    else high = mid - 1;
  }
  return cutToBytes(value, low);
}

/** Cut the heaviest top-level value once; the cut-key list is writer-owned and never cut. */
function cutHeaviestValue(
  data: Record<string, unknown>,
  cut: ReadonlySet<string>,
  listKey: string,
): { data: Record<string, unknown>; key: string } | null {
  let heaviest: string | null = null;
  let heaviestBytes = -1;
  for (const [key, value] of Object.entries(data)) {
    if (key === listKey) continue;
    const bytes = jsonBytes(value);
    if (bytes > heaviestBytes) {
      heaviest = key;
      heaviestBytes = bytes;
    }
  }
  if (heaviest === null) return null;
  const value = data[heaviest];
  if (typeof value !== "string" || value === "") {
    return { data: { ...data, [heaviest]: null }, key: heaviest };
  }
  return {
    data: { ...data, [heaviest]: cutStringToFit(data, heaviest, value, cut, listKey) },
    key: heaviest,
  };
}

/**
 * Every `data` value over `EVENT_DATA_MAX_BYTES` is cut against its serialized
 * size and its key listed under `listKey`, so a cut is never silent. A key
 * dropped for depth or a value reduced to `null` is listed the same way.
 * `null` only when no cut can bring the object under the bound at all.
 */
function boundData(
  input: Record<string, unknown>,
  initialCut: readonly string[],
  listKey: string,
): Record<string, unknown> | null {
  const cut = new Set(initialCut);
  let data = input;
  for (let guard = 0; guard < 64; guard += 1) {
    const candidate = withCutList(data, cut, listKey);
    if (jsonBytes(candidate) <= EVENT_DATA_MAX_BYTES) return candidate;
    const next = cutHeaviestValue(data, cut, listKey);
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
  for (const key of ATTEMPT_EVENT_DATA_INTEGERS[input.event] ?? []) {
    const value = input.data?.[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  }
  const secrets = input.secrets ?? [];

  // The stream's own metadata is writer-owned: a cut content states `truncated`
  // and the bytes actually kept, never a shorter chunk with stale metadata.
  let content: string | undefined;
  let streamPatch: Record<string, unknown> = {};
  if (input.event === "sandbox_output" && typeof input.content === "string") {
    const redacted = redact(input.content, secrets);
    content = cutToBytes(redacted, CHUNK_MAX_BYTES);
    if (content !== redacted) {
      streamPatch = { truncated: true, bytes_kept: encoder.encode(content).length };
    }
  }

  const sanitized = sanitizeData(
    { ...(input.data ?? {}), ...streamPatch },
    secrets,
    input.event === "runner_result" ? DIGEST_IDENTITY_KEYS : NO_DIGEST_IDENTITY_KEYS,
  );
  const listKey = input.event === "sandbox_output" ? STREAM_TRUNCATED_KEYS : DATA_TRUNCATED_KEYS;
  const data = boundData(sanitized.data, sanitized.cut, listKey);
  if (data === null) return null;

  const enums = ATTEMPT_EVENT_DATA_ENUMS[input.event];
  if (enums !== undefined) {
    for (const [key, allowed] of Object.entries(enums)) {
      const value = data[key];
      if (value === undefined || value === null) continue;
      if (typeof value !== "string" || !allowed.includes(value)) return null;
    }
  }

  for (const [key, pattern] of Object.entries(ATTEMPT_EVENT_DATA_PATTERNS[input.event] ?? {})) {
    const value = data[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || !pattern.test(value)) return null;
  }
  for (const [key, pattern] of Object.entries(ATTEMPT_EVENT_DATA_ARRAY_PATTERNS[input.event] ?? {})) {
    const value = data[key];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) return null;
    for (const item of value) {
      if (typeof item !== "string" || !pattern.test(item)) return null;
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
  if (content !== undefined) envelope.content = content;
  return envelope;
}
