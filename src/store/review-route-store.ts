/**
 * The review route's durable handoffs: `review_attempt_handoffs` — the
 * admission's handoff record and its settle-once mark — and `review_successors`,
 * the moved head's outbox.
 *
 * See `docs/specs/architecture/review-budget.md` § Deployment gate — the review
 * route for the recovery claims those records exist to satisfy.
 */
import { REVIEW_ATTEMPT_CAP_MAX_MS } from "../dashboard/runtime-config-store";
import type { ReviewJobPayload } from "../contracts/review-job";
import { FAILURE_SUMMARIES, isFailureCode, type FailureCode } from "../contracts/failure-codes";
import { ATTRIBUTION_EXCLUDED_STAGES, sqlStageList } from "../contracts/failure-stages";
import { APP_VERSION } from "../version";
import { assertFailureStage, settlementFailureRowStatement, type ReviewFailureInput } from "./failure-store";
import { tokenUsageStatements, type ReviewTokenUsageWrite } from "./token-usage-store";
import { REMOTE_OBSERVED_STATES_SQL, remoteObservedCheckPairSql } from "./check-pair-sql";
import type { BudgetExhaustedOutcome, LimitedBy } from "../../packages/shared/src/budget-exhausted-wire";
import type { D1Like, D1StatementLike } from "./types";

export type AttemptHandoffState = "owed" | "ambiguous" | "created" | "failed";

/**
 * What a live settlement OBSERVED about an outcome it could not conclude: the
 * throw site's own classification, its composed message verbatim (`error` on
 * the failure row is that raw text) and the bounded, already-redacted cause
 * it carried as data (`cause`), which is what the reconciler renders into the
 * author-facing message. No part is reconstructed from another part.
 *
 * It rides the delivery's handoff row because that row is the durable evidence
 * the recovery lanes already read for this attempt, and because neither
 * `review_launches` slot could hold it: `result_json` is CHECK-coupled to
 * `state = 'persisted'` (writing one would forge a durable result), and the
 * frozen Check triple is coupled to `check_owed_ms`. No new column is needed —
 * the observation is row state, never queue payload (`toHandoff` keeps it out
 * of `payload`), and the reconciler remains the ONLY failure-row writer.
 */
export type AttemptObservation = { code: FailureCode; message: string; cause?: string };

const OBSERVATION_KEY = "attemptObservation";
const REVIEWED_HEAD_KEY = "reviewedHeadSha";

/**
 * The fallback `review_failures.error` the lost-reply lane writes when no
 * observation existed yet — two constants (anchored / pre-column), which is what
 * lets the late-observation sync PROVE a row is that lane's own before rewriting
 * it. The deadline and the grace are durable on the launch and handoff rows; the
 * sentence states the conclusion.
 *
 * Owned HERE because two readers must agree on it: the sync selector that
 * rewrites such a row, and the settlement's guard deciding whether a row already
 * tells the attempt's story (a fallback row does not — it is a placeholder
 * awaiting exactly that cause).
 */
export const LOST_REPLY_FALLBACK_ERROR =
  "its attempt deadline plus the post-deadline grace elapsed, and no reply ever arrived";
export const LOST_REPLY_FALLBACK_ERROR_UNANCHORED =
  "a pre-column legacy attempt carries no frozen deadline; its launch outlived the maximum attempt cap plus the post-deadline grace, and no reply ever arrived";

/**
 * The exact row shape the lost-reply lane writes for an attempt with no
 * observation: attempt-keyed, the lane's own code, and one of its fallback
 * sentences. The late-observation sync binds this shape — a row any other
 * producer wrote is never selected, never rewritten.
 */
export const LOST_REPLY_FALLBACK_SHAPE = {
  fallbackCode: "review.paid.reply_lost",
  fallbackErrors: [LOST_REPLY_FALLBACK_ERROR, LOST_REPLY_FALLBACK_ERROR_UNANCHORED],
  fallbackMessage: FAILURE_SUMMARIES["review.paid.reply_lost"],
} as const;

/**
 * One handoff row. `deadlineMs`, `createdMs` and the row-state keys
 * (`observation`, `reviewedHeadSha`) are specified in
 * `docs/specs/architecture/review-budget.md` § One absolute deadline and § Row
 * state beside the payload — the store writes and reads them, it does not restate
 * their contract here.
 */
export type AttemptHandoff = {
  deliveryKey: string;
  attemptId: string;
  payload: ReviewJobPayload;
  state: AttemptHandoffState;
  deadlineMs: number | null;
  enqueuedMs: number | null;
  createdMs: number;
  settledMs: number | null;
  settledEffects: SettlementEffect[] | null;
  settlingMs: number | null;
  settlementDeadLetter: SettlementDeadLetter | null;
  observation: AttemptObservation | null;
  knownStop: KnownStop | null;
  reviewedHeadSha: string | null;
  /** The immutable adoption input written before the paid step, or null. */
  adoption: AdoptionSnapshotRow | null;
  /** The persisted-adoption lane's due instant, or null. */
  adoptionNextAttemptMs: number | null;
  /** The exclusive host that currently owns this attempt's adoption, or null. */
  adoptionFence: AdoptionFence | null;
  /** Teardown remains due after durable settlement, or null once completed. */
  cleanupDueMs: number | null;
  /** A scope/head journal owned by another attempt, when collect observed it. */
  foreignPublicationId: string | null;
};

/**
 * What the handoff row keeps of the adoption input: the object key, or `null`
 * for a legacy row whose bytes are still inline (read through the store's
 * fallback). Presence means "this attempt owns an input", never "the bytes are
 * here".
 */
export type AdoptionSnapshotRow = { key: string | null };

/** Who owns one attempt's adoption right now, and until when. */
export type AdoptionFence = { owner: string; untilMs: number | null };

function parseAdoptionFence(raw: string | null): AdoptionFence | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { owner?: unknown; until?: unknown };
    return {
      owner: typeof parsed.owner === "string" ? parsed.owner : "",
      untilMs: typeof parsed.until === "number" ? parsed.until : null,
    };
  } catch {
    // An unreadable fence is an expired one: nobody can prove ownership.
    return { owner: "", untilMs: 0 };
  }
}

/**
 * The stable identity of one queue message. A redelivery carries the same body,
 * so it maps to the same handoff row; a genuinely new delivery (another
 * comment, another push) differs in at least one of these fields.
 */
export function deliveryKeyOf(payload: ReviewJobPayload): string {
  const botRef = payload.botRef as { appId?: string } | undefined;
  const tuple: unknown[] = [
    payload.installation_id,
    payload.owner,
    payload.repo,
    payload.pr_number,
    payload.head_sha,
    payload.head_at ?? null,
    payload.comment_id ?? null,
    payload.attachDeliveryId ?? null,
    payload.successor_of ?? null,
    botRef?.appId ?? null,
    payload.targetId,
    payload.action,
    payload.triggered_by,
  ];
  // Appended only for manual reruns so every existing trigger's key stays byte-identical.
  if (payload.rerun_request_id !== undefined) tuple.push(payload.rerun_request_id);
  // Tagged tuple so a replacement delivery never collides with `rerun_request_id`.
  if (payload.container_loss_retry_of !== undefined) {
    tuple.push(["container_loss_retry_of", payload.container_loss_retry_of]);
  }
  return JSON.stringify(tuple);
}

function successorDedupeKeyOf(input: {
  appId: string;
  targetId: string;
  installation_id: number;
  owner: string;
  repo: string;
  pr_number: number;
  headSha: string;
  origin: string;
}): string {
  return JSON.stringify([
    "successor",
    input.appId,
    input.targetId,
    input.installation_id,
    input.owner.toLowerCase(),
    input.repo.toLowerCase(),
    input.pr_number,
    input.headSha,
    input.origin,
  ]);
}

/**
 * The successor intent for a moved head: the outbox row's identity plus the
 * delivery admission will re-run. Built BEFORE the settlement that
 * terminalizes the old Check (the record precedes the effect) and rebuilt
 * identically by every replay, because it reads only durable fields.
 */
export function successorIntentOf(
  payload: ReviewJobPayload,
  movedHeadSha: string | null,
): { dedupeKey: string; payload: ReviewJobPayload } | null {
  if (movedHeadSha === null) return null;
  const origin = deliveryKeyOf(payload);
  const dedupeKey = successorDedupeKeyOf({
    appId: payload.botRef.appId,
    targetId: payload.targetId,
    installation_id: payload.installation_id,
    owner: payload.owner,
    repo: payload.repo,
    pr_number: payload.pr_number,
    headSha: movedHeadSha,
    origin,
  });
  return {
    dedupeKey,
    payload: {
      ...payload,
      head_sha: movedHeadSha,
      head_at: movedHeadSha === payload.head_sha ? payload.head_at : undefined,
      successor_of: origin,
      attachDeliveryId: successorAttachIdOf(dedupeKey),
    },
  };
}

/**
 * The successor delivery's own Check-attach identity. It names the successor
 * delivery (stable across outbox retries), never the webhook attach of the
 * head that moved: a skip of the successor settles the run this identity
 * created, which is none, so the lifecycle answers a clean no-op instead of
 * taking another head's run.
 */
export function successorAttachIdOf(dedupeKey: string): string {
  return `successor:${dedupeKey}`;
}

/**
 * The single bounded replacement delivery for a confirmed pre-paid container
 * loss: its outbox identity, its fresh attach identity and the payload carrying
 * `container_loss_retry_of`. Returns null when this delivery is already a
 * replacement (hard one-retry cap) or when no head SHA is knowable.
 */
export function containerLossRetryIntentOf(
  payload: ReviewJobPayload,
  attemptId: string,
  headSha: string | null,
): { dedupeKey: string; payload: ReviewJobPayload } | null {
  if (payload.container_loss_retry_of !== undefined) return null;
  const effectiveHeadSha = headSha ?? payload.head_sha;
  if (effectiveHeadSha === null) return null;
  const dedupeKey = JSON.stringify([
    "container-loss-retry",
    payload.botRef.appId,
    payload.targetId,
    payload.installation_id,
    payload.owner.toLowerCase(),
    payload.repo.toLowerCase(),
    payload.pr_number,
    effectiveHeadSha,
    attemptId,
  ]);
  return {
    dedupeKey,
    payload: {
      ...payload,
      head_sha: effectiveHeadSha,
      head_at: effectiveHeadSha === payload.head_sha ? payload.head_at : undefined,
      container_loss_retry_of: attemptId,
      attachDeliveryId: containerLossRetryAttachIdOf(dedupeKey),
    },
  };
}

/** The replacement delivery's own Check-attach identity; never reuses the lost delivery's attach identity. */
export function containerLossRetryAttachIdOf(dedupeKey: string): string {
  return `container-loss-retry:${dedupeKey}`;
}

type HandoffRow = {
  delivery_key: string;
  attempt_id: string;
  payload_json: string;
  state: AttemptHandoffState;
  deadline_ms: number | null;
  enqueued_ms: number | null;
  created_ms: number;
  settled_ms: number | null;
  settled_effects: string | null;
  settling_ms: number | null;
  settlement_dead_letter: SettlementDeadLetter | null;
  settle_attempt_ms: number | null;
  workflow_input_key?: string | null;
  /** Legacy inline bytes (pre-object-store rows): existence is inline OR key. */
  workflow_input_json?: string | null;
  adoption_next_attempt_ms?: number | null;
  adoption_fence?: string | null;
  cleanup_due_ms?: number | null;
  foreign_publication_id?: string | null;
};

function toHandoff(row: HandoffRow): AttemptHandoff {
  const {
    [OBSERVATION_KEY]: raw,
    [REVIEWED_HEAD_KEY]: reviewedHead,
    [KNOWN_STOP_KEY]: storedKnownStop,
    ...payload
  } = JSON.parse(row.payload_json) as ReviewJobPayload & Record<string, unknown>;
  return {
    deliveryKey: row.delivery_key,
    attemptId: row.attempt_id,
    payload: payload as ReviewJobPayload,
    state: row.state,
    deadlineMs: row.deadline_ms,
    enqueuedMs: row.enqueued_ms,
    createdMs: row.created_ms,
    settledMs: row.settled_ms,
    settledEffects: row.settled_effects === null ? null : (JSON.parse(row.settled_effects) as SettlementEffect[]),
    settlingMs: row.settling_ms,
    settlementDeadLetter: row.settlement_dead_letter,
    observation: toObservation(raw),
    knownStop: toKnownStop(storedKnownStop),
    // Existence is inline OR pointer: a deployed legacy row owns its inline
    // bytes until the backfill promotes them, and no lane may call it input-less.
    adoption:
      row.workflow_input_key == null && row.workflow_input_json == null
        ? null
        : { key: row.workflow_input_key ?? null },
    adoptionNextAttemptMs: row.adoption_next_attempt_ms ?? null,
    adoptionFence: parseAdoptionFence(row.adoption_fence ?? null),
    cleanupDueMs: row.cleanup_due_ms ?? null,
    foreignPublicationId: row.foreign_publication_id ?? null,
    reviewedHeadSha: typeof reviewedHead === "string" && reviewedHead !== "" ? reviewedHead : null,
  };
}

function toObservation(value: unknown): AttemptObservation | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { code, message, cause } = value as Record<string, unknown>;
  if (!isFailureCode(code) || typeof message !== "string" || message === "") return null;
  if (cause !== undefined && typeof cause !== "string") return null;
  return { code, message, ...(cause === undefined ? {} : { cause }) };
}

/**
 * The typed budget stop an attempt already decided: the failure code its
 * settlement chose, the anchor verdict that limited the window, and the whole
 * typed outcome. Carried as row state on the handoff (never queue payload), so
 * the Check's reconcile reads the ONE stop fact instead of re-deriving a
 * category from a window. First writer wins — a replay must not replace the
 * fact the frozen Check pair already points at.
 */
export type KnownStop = {
  code: "review.budget.preparation_spent" | "review.budget.runner_spent";
  limitedBy: LimitedBy;
  budgetOutcome: BudgetExhaustedOutcome;
};

const KNOWN_STOP_KEY = "knownStop";

/** The window each stop code must name; the two halves cannot contradict. */
const KNOWN_STOP_WINDOW: Record<KnownStop["code"], BudgetExhaustedOutcome["budgetWindow"]> = {
  "review.budget.preparation_spent": "preparation",
  "review.budget.runner_spent": "runner",
};

const BUDGET_OUTCOME_KEYS = [
  "kind",
  "cause",
  "budgetWindow",
  "limitedBy",
  "tier",
  "budgetMs",
  "seatsDispatched",
  "seatsStopped",
  "changedLines",
] as const;

const BUDGET_CAUSES: Record<BudgetExhaustedOutcome["cause"], true> = {
  "runner-deadline": true,
  "consumer-deadline": true,
  "sandbox-kill": true,
};

const BUDGET_WINDOWS: Record<BudgetExhaustedOutcome["budgetWindow"], true> = {
  runner: true,
  preparation: true,
};

const BUDGET_TIERS: Record<BudgetExhaustedOutcome["tier"], true> = {
  quick: true,
  default: true,
  deep: true,
};

const BUDGET_LIMITS: Record<LimitedBy, true> = {
  "tier-ceiling": true,
  "derived-cap": true,
};

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isCountOrNull(value: unknown): value is number | null {
  return value === null || isCount(value);
}

/**
 * The whole stored outcome: the exact key set, every enum in its vocabulary,
 * a finite non-negative window, non-negative integer counters (stop ≤ dispatch)
 * and changed lines. A fully keyed document that breaks any of these is not a
 * fact this build can name a category from.
 */
function isBudgetOutcome(value: unknown): value is BudgetExhaustedOutcome {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== BUDGET_OUTCOME_KEYS.length) return false;
  if (!BUDGET_OUTCOME_KEYS.every((key) => Object.hasOwn(record, key))) return false;
  if (record.kind !== "budget-exhausted") return false;
  if (typeof record.cause !== "string" || !Object.hasOwn(BUDGET_CAUSES, record.cause)) return false;
  if (typeof record.budgetWindow !== "string" || !Object.hasOwn(BUDGET_WINDOWS, record.budgetWindow)) return false;
  if (typeof record.limitedBy !== "string" || !Object.hasOwn(BUDGET_LIMITS, record.limitedBy)) return false;
  if (typeof record.tier !== "string" || !Object.hasOwn(BUDGET_TIERS, record.tier)) return false;
  // A preparation stop happens before runner allocation: it is derived-cap by
  // definition, so a tier ceiling in that window is a contradictory fact.
  if (record.budgetWindow === "preparation" && record.limitedBy === "tier-ceiling") return false;
  if (typeof record.budgetMs !== "number" || !Number.isFinite(record.budgetMs) || record.budgetMs < 0) return false;
  if (!isCountOrNull(record.seatsDispatched) || !isCountOrNull(record.seatsStopped)) return false;
  if (
    record.seatsDispatched !== null &&
    record.seatsStopped !== null &&
    record.seatsStopped > record.seatsDispatched
  ) {
    return false;
  }
  return isCountOrNull(record.changedLines);
}

/**
 * Validate a stored leaf. Anything that is not this exact vocabulary reads as
 * `null`: a row written by another build must leave the Check on its own
 * fallback rather than name a category the facts do not prove.
 */
function toKnownStop(value: unknown): KnownStop | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { code, limitedBy, budgetOutcome } = value as Record<string, unknown>;
  if (typeof code !== "string" || !Object.hasOwn(KNOWN_STOP_WINDOW, code) || !isFailureCode(code)) return null;
  if (limitedBy !== "tier-ceiling" && limitedBy !== "derived-cap") return null;
  if (!isBudgetOutcome(budgetOutcome)) return null;
  // The outer verdict and the persisted outcome are one fact; so are the code
  // and the window it names. Either disagreement answers null.
  if (limitedBy !== budgetOutcome.limitedBy) return null;
  if (KNOWN_STOP_WINDOW[code as KnownStop["code"]] !== budgetOutcome.budgetWindow) return null;
  return { code: code as KnownStop["code"], limitedBy, budgetOutcome };
}

/** `json_extract` hands an object leaf back as JSON text on both engines. */
function parseStoredJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * Persist the attempt's one typed stop. `false` means no handoff row carries
 * this attempt (a delivery that never reached admission) or one is already
 * recorded — the first writer wins, and the settlement never retries a write.
 */
export async function recordKnownStop(
  db: D1Like,
  input: { attemptId: string; stop: KnownStop; nowMs: number },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET payload_json = json_set(payload_json, '$.${KNOWN_STOP_KEY}', json(?)),
              updated_ms = ?
        WHERE attempt_id = ?
          AND json_extract(payload_json, '$.${KNOWN_STOP_KEY}') IS NULL`,
    )
    .bind(JSON.stringify(input.stop), input.nowMs, input.attemptId)
    .run();
  return written.meta.changes === 1;
}

export async function readKnownStop(db: D1Like, attemptId: string): Promise<KnownStop | null> {
  const row = await db
    .prepare(
      `SELECT payload_json -> '$.${KNOWN_STOP_KEY}' AS leaf,
              json_type(payload_json, '$.${KNOWN_STOP_KEY}') AS leaf_type
         FROM review_attempt_handoffs WHERE attempt_id = ?`,
    )
    .bind(attemptId)
    .first<{ leaf: string | null; leaf_type: string | null }>();
  // Same rule as the evidence read: only a JSON OBJECT is decoded; a JSON
  // string that merely contains an object's text is not a typed stop.
  if (row === null || row.leaf === null || row.leaf_type !== "object") return null;
  return toKnownStop(parseStoredJson(row.leaf));
}

/** The exact stop evidence a read was computed from — what a fallback guard compares. */
export type StopEvidenceSnapshot = {
  /** `payload_json -> '$.knownStop'` — JSON-preserving text, lossless for wide integers. */
  leaf: string | null;
  /** `json_type(...)` — distinguishes an object from a JSON string of that object's text. */
  type: string | null;
  launches: number;
};

/**
 * Read the stop through a Check attempt id, together with the EVIDENCE the
 * answer was computed from. The pair the Check froze at creation resolves the
 * launch, and the launch names the attempt whose handoff carries the fact.
 *
 * ONE statement observes the launch cardinality, the JSON-preserving leaf text
 * (`->`) and its `json_type`, so all three facts are from the same SQLite
 * snapshot: a rival launch that freezes the pair mid-pass either appears in
 * `launches` (no usable stop) or commits after the statement (the guard then
 * sees changed evidence). `->` keeps wide integers lossless (they never pass
 * through a JS `Number`), and `json_type` is what lets a JSON OBJECT be
 * decoded while a JSON STRING that merely contains an object's text is not.
 * The pair is INDEXED, not unique on the launch side, so `stop` is answered
 * only when that same statement observed exactly one launch and the leaf is a
 * valid object stop. An unfrozen pair (or any missing hop) answers `null` too.
 *
 * `snapshot` is `null` only when the Check row itself does not exist (nothing
 * can be associated with it yet).
 */
export async function readStopEvidenceForCheck(
  db: D1Like,
  checkAttemptId: string,
): Promise<{ stop: KnownStop | null; snapshot: StopEvidenceSnapshot | null }> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM review_launches l
           WHERE l.attempt_key = c.attempt_key
             AND l.attempt_generation = c.generation) AS launches,
         (SELECT h.payload_json -> '$.${KNOWN_STOP_KEY}'
            FROM review_launches l
            JOIN review_attempt_handoffs h ON h.attempt_id = l.attempt_id
           WHERE l.attempt_key = c.attempt_key
             AND l.attempt_generation = c.generation) AS leaf,
         (SELECT json_type(h.payload_json, '$.${KNOWN_STOP_KEY}')
            FROM review_launches l
            JOIN review_attempt_handoffs h ON h.attempt_id = l.attempt_id
           WHERE l.attempt_key = c.attempt_key
             AND l.attempt_generation = c.generation) AS leaf_type
         FROM review_checks c
        WHERE c.id = ?`,
    )
    .bind(checkAttemptId)
    .first<{ launches: number; leaf: string | null; leaf_type: string | null }>();
  if (row === null) return { stop: null, snapshot: null };
  const launches = row.launches ?? 0;
  const snapshot: StopEvidenceSnapshot = {
    leaf: row.leaf ?? null,
    type: row.leaf_type ?? null,
    launches,
  };
  // Decode ONLY after the type confirms a JSON object: a JSON string holding
  // the same characters is text, never a typed stop.
  if (launches !== 1 || snapshot.type !== "object" || snapshot.leaf === null) {
    return { stop: null, snapshot };
  }
  return { stop: toKnownStop(parseStoredJson(snapshot.leaf)), snapshot };
}

/** The stop alone, for callers that do not guard a fallback against it. */
export async function readKnownStopForCheck(db: D1Like, checkAttemptId: string): Promise<KnownStop | null> {
  return (await readStopEvidenceForCheck(db, checkAttemptId)).stop;
}

/**
 * The typed input refusal a Check must conclude when the attempt that decided it
 * never settled: the deterministic size refusal has no publication and no paid
 * step, so recovery cannot derive its category from execution state. The
 * measurements are the operator's fixed facts; the head binds the refusal to the
 * commit the prepare phase resolved.
 */
export type KnownInputRefusal = {
  code: "review.input.oversized";
  headSha: string;
  bytes: number;
  limit: number;
  sections: string[];
};

const KNOWN_REFUSAL_KEY = "knownInputRefusal";

/**
 * The carrier's statement, exposed so the refusal decision commits it and its
 * classified event in ONE batch: same fixed-point write, `AND ... IS NULL`
 * making it apply-once, and a redelivery never rewrites it.
 */
export function inputRefusalStatement(
  db: D1Like,
  input: {
    attemptId: string;
    refusal: KnownInputRefusal;
    nowMs: number;
    /**
     * Only write while this attempt has NO usage row. The pre-charge refusal must
     * never land beside a charge that raced its lookup; a lost write means the
     * caller re-reads the durable facts.
     */
    onlyIfUncharged?: boolean;
  },
): D1StatementLike {
  const guard = input.onlyIfUncharged
    ? ` AND NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.execution_token = ?)
          AND NOT EXISTS (SELECT 1 FROM review_launches l
                           WHERE l.attempt_id = ? AND l.state IN ('launched', 'persisted', 'failed'))`
    : "";
  return db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET payload_json = json_set(payload_json, '$.${KNOWN_REFUSAL_KEY}', json(?)),
              updated_ms = ?
        WHERE attempt_id = ?
          AND json_extract(payload_json, '$.${KNOWN_REFUSAL_KEY}') IS NULL${guard}`,
    )
    .bind(
      JSON.stringify(input.refusal),
      input.nowMs,
      input.attemptId,
      ...(input.onlyIfUncharged
        ? [`usage-attempt:${input.attemptId}`, input.attemptId]
        : []),
    );
}

/** The refusal a stored leaf names, or null when the leaf is not one. */
function toKnownInputRefusal(raw: unknown): KnownInputRefusal | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Partial<KnownInputRefusal>;
  if (value.code !== "review.input.oversized") return null;
  if (typeof value.headSha !== "string" || value.headSha === "") return null;
  if (!Number.isInteger(value.bytes) || !Number.isInteger(value.limit)) return null;
  if (!Array.isArray(value.sections) || value.sections.some((section) => typeof section !== "string")) return null;
  return {
    code: value.code,
    headSha: value.headSha,
    bytes: value.bytes as number,
    limit: value.limit as number,
    sections: value.sections as string[],
  };
}

/**
 * The ADMITTED decision, on the same carrier: the workspace bound this attempt's
 * snapshot was measured against. Written BEFORE the charge, so a retry consumes
 * the decision instead of re-reading a bound that may since have changed.
 */
/**
 * The SMALL control fields the review callback, cleanup and the route sweep read
 * from a prepared attempt. Large bodies stay in R2; this summary rides the
 * admission so the paid step never has to load the full artifact just to learn
 * its deadline or whether a recheck/report side document exists.
 */
export type KnownRunnerSummary = {
  headSha: string;
  runnerDeadlineMs: number;
  runnerRequestedMs: number;
  runnerEffectiveMs: number;
  runnerLimitedBy: string;
  budget: {
    requested_ms: number;
    effective_ms: number;
    cutoff_ms: number;
    deadline_ms: number;
    work_units: number | null;
  };
  observedChangedLines: number | null;
  reconFacts: string[];
  recheckPresent: boolean;
  prContextPresent: boolean;
  /** The recheck round's identity only; bodies stay in the R2 snapshot. */
  recheckHeadSha?: string;
  recheckRowIds?: string[];
  seats?: number;
  recheckAssignmentMaxBytes?: number;
  /** The manifest object's own identity, so the descriptor never reads it. */
  manifestBytes?: number;
  manifestDigest?: string;
};

export type KnownInputAdmission = {
  code: "review.input.admitted";
  headSha: string;
  bytes: number;
  limit: number;
  /** SHA-256 of the admitted artifact: a rebuilt snapshot never inherits it. */
  digest: string;
  /**
   * The small control fields of the admitted snapshot. Absent on admissions
   * written before this summary existed; those fall back to a full artifact load.
   */
  runnerSummary?: KnownRunnerSummary;
  /**
   * The provider configuration the decision was charged with: the exact bytes
   * the runner document adds outside the artifact, and their digest. A replay
   * that resolves a different configuration is refused before any paid step.
   * Absent on admissions written before this binding existed.
   */
  providerConfigBytes?: number;
  providerConfigDigest?: string;
};

const KNOWN_ADMISSION_KEY = "knownInputAdmission";

/** The admission's apply-once statement (exposed for batch composition). */
export function inputAdmissionStatement(
  db: D1Like,
  input: { attemptId: string; admission: KnownInputAdmission; nowMs: number },
): D1StatementLike {
  return db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET payload_json = json_set(payload_json, '$.${KNOWN_ADMISSION_KEY}', json(?)),
              updated_ms = ?
        WHERE attempt_id = ?
          AND json_extract(payload_json, '$.${KNOWN_ADMISSION_KEY}') IS NULL`,
    )
    .bind(JSON.stringify(input.admission), input.nowMs, input.attemptId);
}

/**
 * Rebind an UNCHARGED admission to the configuration the next charge will use.
 * Guarded inside the write: a usage row for this attempt's execution token (or a
 * settled attempt) means the decision already priced other settings, so the
 * rebind loses and the caller must re-read. A CLAIMED paid step is equally
 * final: once the launch is `launched` (or beyond), no later callback may move
 * the decision under the runner that already started.
 */
export async function rebindInputAdmission(
  db: D1Like,
  input: {
    attemptId: string;
    /** The binding THIS caller read: a competing rebind must lose the CAS. */
    priorProviderConfigDigest: string | null;
    admission: KnownInputAdmission;
    nowMs: number;
  },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET payload_json = json_set(payload_json, '$.${KNOWN_ADMISSION_KEY}', json(?)),
              updated_ms = ?
        WHERE attempt_id = ?
          AND json_extract(payload_json, '$.${KNOWN_ADMISSION_KEY}.providerConfigDigest') IS ?
          AND settled_ms IS NULL
          AND NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.execution_token = ?)
          AND NOT EXISTS (SELECT 1 FROM review_launches l
                           WHERE l.attempt_id = ? AND l.state IN ('launched', 'persisted', 'failed'))`,
    )
    .bind(
      JSON.stringify(input.admission),
      input.nowMs,
      input.attemptId,
      input.priorProviderConfigDigest,
      `usage-attempt:${input.attemptId}`,
      input.attemptId,
    )
    .run();
  return written.meta.changes === 1;
}

export async function recordInputAdmission(
  db: D1Like,
  input: { attemptId: string; admission: KnownInputAdmission; nowMs: number },
): Promise<boolean> {
  const written = await inputAdmissionStatement(db, input).run();
  return written.meta.changes === 1;
}

const isInteger = (value: unknown, minimum = 0): value is number =>
  Number.isInteger(value) && (value as number) >= minimum;

/** A malformed summary is ABSENT (the legacy full-load fallback), never a guess. */
function toKnownRunnerSummary(raw: unknown): KnownRunnerSummary | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Partial<KnownRunnerSummary>;
  if (typeof value.headSha !== "string" || value.headSha === "") return undefined;
  if (!isInteger(value.runnerDeadlineMs) || !isInteger(value.runnerRequestedMs) || !isInteger(value.runnerEffectiveMs)) {
    return undefined;
  }
  if (typeof value.runnerLimitedBy !== "string" || value.runnerLimitedBy === "") return undefined;
  const budget = value.budget;
  if (budget === null || typeof budget !== "object" || Array.isArray(budget)) return undefined;
  const { requested_ms, effective_ms, cutoff_ms, deadline_ms, work_units } = budget as Partial<
    KnownRunnerSummary["budget"]
  >;
  if (!isInteger(requested_ms) || !isInteger(effective_ms) || !isInteger(cutoff_ms) || !isInteger(deadline_ms)) {
    return undefined;
  }
  if (
    value.observedChangedLines !== null &&
    !isInteger(value.observedChangedLines)
  ) {
    return undefined;
  }
  if (
    !Array.isArray(value.reconFacts) ||
    value.reconFacts.some((fact) => typeof fact !== "string")
  ) {
    return undefined;
  }
  if (typeof value.recheckPresent !== "boolean" || typeof value.prContextPresent !== "boolean") return undefined;
  if (
    value.recheckRowIds !== undefined &&
    (!Array.isArray(value.recheckRowIds) || value.recheckRowIds.some((row) => typeof row !== "string"))
  ) {
    return undefined;
  }
  if (
    (value.recheckHeadSha === undefined && value.recheckRowIds !== undefined) ||
    (value.recheckHeadSha !== undefined && value.recheckRowIds === undefined) ||
    (value.recheckHeadSha !== undefined && (typeof value.recheckHeadSha !== "string" || value.recheckHeadSha === ""))
  ) {
    return undefined;
  }
  // A summary written before the recheck identity existed cannot drive the
  // runner's side documents: treat it as absent so the caller full-loads.
  if (value.recheckPresent) {
    if (
      typeof value.recheckHeadSha !== "string" ||
      value.recheckHeadSha === "" ||
      !Array.isArray(value.recheckRowIds) ||
      value.recheckRowIds.some((row) => typeof row !== "string")
    ) {
      return undefined;
    }
  }
  if (value.seats !== undefined && !isInteger(value.seats)) return undefined;
  if (value.recheckAssignmentMaxBytes !== undefined && !isInteger(value.recheckAssignmentMaxBytes)) return undefined;
  const manifestBound = isInteger(value.manifestBytes) && typeof value.manifestDigest === "string";
  if ((value.manifestBytes === undefined) !== (value.manifestDigest === undefined)) return undefined;
  return {
    headSha: value.headSha,
    runnerDeadlineMs: value.runnerDeadlineMs,
    runnerRequestedMs: value.runnerRequestedMs,
    runnerEffectiveMs: value.runnerEffectiveMs,
    runnerLimitedBy: value.runnerLimitedBy,
    budget: {
      requested_ms,
      effective_ms,
      cutoff_ms,
      deadline_ms,
      work_units: isInteger(work_units) ? work_units : null,
    },
    observedChangedLines: value.observedChangedLines as number | null,
    reconFacts: value.reconFacts as string[],
    recheckPresent: value.recheckPresent,
    prContextPresent: value.prContextPresent,
    ...(value.recheckHeadSha === undefined
      ? {}
      : { recheckHeadSha: value.recheckHeadSha, recheckRowIds: value.recheckRowIds as string[] }),
    ...(value.seats === undefined ? {} : { seats: value.seats }),
    ...(value.recheckAssignmentMaxBytes === undefined
      ? {}
      : { recheckAssignmentMaxBytes: value.recheckAssignmentMaxBytes }),
    ...(manifestBound
      ? { manifestBytes: value.manifestBytes as number, manifestDigest: value.manifestDigest as string }
      : {}),
  };
}

function toKnownInputAdmission(raw: unknown): KnownInputAdmission | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Partial<KnownInputAdmission>;
  if (value.code !== "review.input.admitted") return null;
  if (typeof value.headSha !== "string" || value.headSha === "") return null;
  if (!Number.isInteger(value.bytes) || !Number.isInteger(value.limit)) return null;
  if (typeof value.digest !== "string" || value.digest === "") return null;
  const providerConfigBytes = value.providerConfigBytes;
  const providerConfigDigest = value.providerConfigDigest;
  const bound =
    Number.isInteger(providerConfigBytes) &&
    (providerConfigBytes as number) >= 0 &&
    typeof providerConfigDigest === "string" &&
    providerConfigDigest !== "";
  const runnerSummary = toKnownRunnerSummary(value.runnerSummary);
  return {
    code: value.code,
    headSha: value.headSha,
    bytes: value.bytes as number,
    limit: value.limit as number,
    digest: value.digest,
    ...(bound
      ? { providerConfigBytes: providerConfigBytes as number, providerConfigDigest: providerConfigDigest as string }
      : {}),
    ...(runnerSummary === undefined ? {} : { runnerSummary }),
  };
}

/** The attempt's own admitted decision, or null. */
export async function readInputAdmission(db: D1Like, attemptId: string): Promise<KnownInputAdmission | null> {
  const row = await db
    .prepare(
      `SELECT payload_json -> '$.${KNOWN_ADMISSION_KEY}' AS leaf,
              json_type(payload_json, '$.${KNOWN_ADMISSION_KEY}') AS leaf_type
         FROM review_attempt_handoffs WHERE attempt_id = ?`,
    )
    .bind(attemptId)
    .first<{ leaf: string | null; leaf_type: string | null }>();
  if (row === null || row.leaf === null || row.leaf_type !== "object") return null;
  return toKnownInputAdmission(parseStoredJson(row.leaf));
}

/** The attempt's own refusal fact, unassociated. */
export async function readInputRefusal(db: D1Like, attemptId: string): Promise<KnownInputRefusal | null> {
  const row = await db
    .prepare(
      `SELECT payload_json -> '$.${KNOWN_REFUSAL_KEY}' AS leaf,
              json_type(payload_json, '$.${KNOWN_REFUSAL_KEY}') AS leaf_type
         FROM review_attempt_handoffs WHERE attempt_id = ?`,
    )
    .bind(attemptId)
    .first<{ leaf: string | null; leaf_type: string | null }>();
  if (row === null || row.leaf === null || row.leaf_type !== "object") return null;
  return toKnownInputRefusal(parseStoredJson(row.leaf));
}

/**
 * The refusal read through a Check attempt id: the pair the Check froze at
 * creation resolves exactly one launch, and the launch names the attempt whose
 * handoff carries the fact — the same association rule as the known stop. A
 * missing hop, a rival launch or a non-object leaf answers `null`, so nothing is
 * inferred from a head or from "the latest attempt".
 */
export async function readInputRefusalForCheck(
  db: D1Like,
  checkAttemptId: string,
): Promise<KnownInputRefusal | null> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM review_launches l
           WHERE l.attempt_key = c.attempt_key
             AND l.attempt_generation = c.generation) AS launches,
         (SELECT h.payload_json -> '$.${KNOWN_REFUSAL_KEY}'
            FROM review_launches l
            JOIN review_attempt_handoffs h ON h.attempt_id = l.attempt_id
           WHERE l.attempt_key = c.attempt_key
             AND l.attempt_generation = c.generation) AS leaf,
         (SELECT json_type(h.payload_json, '$.${KNOWN_REFUSAL_KEY}')
            FROM review_launches l
            JOIN review_attempt_handoffs h ON h.attempt_id = l.attempt_id
           WHERE l.attempt_key = c.attempt_key
             AND l.attempt_generation = c.generation) AS leaf_type
         FROM review_checks c
        WHERE c.id = ?`,
    )
    .bind(checkAttemptId)
    .first<{ launches: number; leaf: string | null; leaf_type: string | null }>();
  if (row === null || (row.launches ?? 0) !== 1 || row.leaf_type !== "object" || row.leaf === null) return null;
  // The carrier and its required classified event commit together, so a carrier
  // WITHOUT that event is not a completed refusal (a pre-fix row or a torn
  // write): recovery must not conclude from half the pair.
  if (!(await requiredEventPresent(db, checkAttemptId))) return null;
  return toKnownInputRefusal(parseStoredJson(row.leaf));
}

/** Whether the Check's attempt owns the required classified event of the refusal. */
async function requiredEventPresent(db: D1Like, checkAttemptId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS present
         FROM review_checks c
         JOIN review_launches l
           ON l.attempt_key = c.attempt_key AND l.attempt_generation = c.generation
         JOIN review_attempt_events e
           ON e.attempt_id = l.attempt_id
        WHERE c.id = ?
          AND e.event = 'workflow_review_classified'
          AND json_extract(e.data_json, '$.class') = 'adoption_input_overflow'
        LIMIT 1`,
    )
    .bind(checkAttemptId)
    .first<{ present: number }>();
  return row !== null;
}

/**
 * The review attempt a Check row belongs to: `review_checks.id` → its frozen
 * `(attempt_key, generation)` → `review_launches.attempt_id`. The Check row id
 * is never an attempt id; only exactly one matching launch identifies it, so
 * zero or several matches answer `null` (the fact keeps its `check_id`).
 */
export async function readReviewAttemptIdForCheck(db: D1Like, checkId: string): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM review_launches l
           WHERE l.attempt_key = c.attempt_key
             AND l.attempt_generation = c.generation) AS launches,
         (SELECT l.attempt_id FROM review_launches l
           WHERE l.attempt_key = c.attempt_key
             AND l.attempt_generation = c.generation) AS attempt_id
         FROM review_checks c
        WHERE c.id = ?`,
    )
    .bind(checkId)
    .first<{ launches: number; attempt_id: string | null }>();
  if (row === null || (row.launches ?? 0) !== 1) return null;
  return typeof row.attempt_id === "string" && row.attempt_id !== "" ? row.attempt_id : null;
}

/**
 * The review attempt a publication's payload recorded when it was admitted.
 * `json_extract` yields the scalar; absent, JSON null, numeric, object and
 * array values are not an attempt id and answer `null`.
 */
export async function readReviewAttemptIdForPublication(db: D1Like, publicationId: string): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT json_extract(payload_json, '$.admittedAttemptId') AS attempt_id,
              json_type(payload_json, '$.admittedAttemptId') AS attempt_type
         FROM review_publications WHERE id = ?`,
    )
    .bind(publicationId)
    .first<{ attempt_id: unknown; attempt_type: string | null }>();
  // Only a JSON string is an id: a number, object or array is not, and an
  // absent or JSON-null value has no type at all.
  if (row?.attempt_type !== "text") return null;
  return typeof row.attempt_id === "string" && row.attempt_id !== "" ? row.attempt_id : null;
}

/**
 * Record the head this attempt's checkout actually resolved — the commit its
 * review runs on. Row state, never queue payload (same convention as the
 * observation above), and written by prepare BEFORE the paid step, so recovery
 * can attribute a failure to the head that was reviewed even when the host that
 * knew it is gone.
 *
 * The value is bound through `json_quote`, not as bare text: `json_set`'s value
 * argument is JSON-text-typed on some engines, so a digits-only SHA would land
 * as a JSON NUMBER (which `toHandoff`'s string guard would then drop) and a bare
 * SHA is not well-formed JSON at all (`json(?)` would raise `malformed JSON`).
 * Quoting makes the stored leaf a string on every engine, which is what the
 * reader's type check relies on.
 *
 * The write is not guarded on an existing value: a re-prepared attempt resolves
 * its head again, and the LAST resolution is the one its paid step used. `false`
 * means no handoff row carries this attempt (a delivery that never reached
 * admission), which leaves the frozen Check identity as the only evidence.
 */
export async function recordReviewedHead(
  db: D1Like,
  input: { attemptId: string; headSha: string; nowMs: number },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET payload_json = json_set(payload_json, '$.${REVIEWED_HEAD_KEY}', json_quote(?)),
              updated_ms = ?
        WHERE attempt_id = ?`,
    )
    .bind(input.headSha, input.nowMs, input.attemptId)
    .run();
  return written.meta.changes === 1;
}

/**
 * Record what the live settlement observed about an outcome it could not
 * conclude. The FIRST observation for the attempt stands: a replay of the same
 * settlement carries the same cause, and a later lane has strictly less
 * evidence than the phase that was there. `false` means the row does not exist
 * or an observation was already recorded.
 *
 * An existing `review_failures` row is deliberately NOT a reason to refuse: the
 * pass may settle the attempt before the phase records its cause, and the late
 * observation is then applied to that same row by
 * `listLateObservedFailures`/`syncSettledFailureRow`. `nowMs` lands on
 * `updated_ms` — the same clock the recovery quiet period reads (the sync
 * orders by content, never by time).
 */
export async function recordAttemptObservation(
  db: D1Like,
  input: { attemptId: string; observation: AttemptObservation; nowMs: number },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET payload_json = json_set(payload_json, '$.${OBSERVATION_KEY}', json(?)),
              updated_ms = ?
        WHERE attempt_id = ?
          AND json_extract(payload_json, '$.${OBSERVATION_KEY}') IS NULL`,
    )
    .bind(JSON.stringify(input.observation), input.nowMs, input.attemptId)
    .run();
  return written.meta.changes === 1;
}

/**
 * Failure rows still carrying the writer's own fallback while their attempt
 * holds an observation. Idempotence is content, never a clock: no timestamp is
 * compared anywhere here, so an observation recorded between the composer's
 * read and its insert — across any second boundary — still reaches the row.
 *
 * `f.error IS NOT` the observation's own message is exactly "not synced yet": a
 * synced row leaves this lane for good, a second pass selects nothing and
 * writes nothing.
 *
 * The writer's OWN shape is what keeps a foreign row out: `f.track_id` must
 * name the attempt, `f.error_code` the lane's code, `f.error` one of the
 * writer's exact fallback sentences and `f.message` its fallback summary — the
 * caller binds its own constants, so a row another producer wrote is never
 * selected even when an observation exists.
 */
export async function listLateObservedFailures(
  db: D1Like,
  input: { limit: number; fallbackCode: string; fallbackErrors: readonly string[]; fallbackMessage: string },
): Promise<AttemptHandoff[]> {
  const rows = await db
    .prepare(
      `SELECT h.delivery_key, h.attempt_id, h.payload_json, h.state, h.deadline_ms,
              h.enqueued_ms, h.created_ms, h.settled_ms, h.settled_effects, h.settling_ms, h.settlement_dead_letter, h.settle_attempt_ms, h.workflow_input_key, h.workflow_input_json, h.adoption_next_attempt_ms, h.adoption_fence, h.cleanup_due_ms, h.foreign_publication_id
         FROM review_attempt_handoffs h
         JOIN review_failures f ON f.id = h.attempt_id
        WHERE json_extract(h.payload_json, '$.${OBSERVATION_KEY}.message') IS NOT NULL
          AND f.error IS NOT json_extract(h.payload_json, '$.${OBSERVATION_KEY}.message')
          AND f.track_id = h.attempt_id
          AND f.error_code = ?
          AND f.error IN (${input.fallbackErrors.map(() => "?").join(",")})
          AND f.message = ?
        ORDER BY h.updated_ms
        LIMIT ?`,
    )
    .bind(input.fallbackCode, ...input.fallbackErrors, input.fallbackMessage, input.limit)
    .all<HandoffRow>();
  return rows.results.map(toHandoff);
}

/**
 * Apply a late observation to the attempt's existing failure row: the SAME row,
 * keyed by the attempt, rewritten to the story the phase actually observed.
 * The selector above is the ownership proof — only the reconciler's own
 * fallback shape reaches this call — so a keyed update is enough, and a row
 * already carrying the observation leaves the lane for good.
 */
export async function syncSettledFailureRow(
  db: D1Like,
  input: { attemptId: string; code: FailureCode; error: string; message: string },
): Promise<boolean> {
  const written = await db
    .prepare(`UPDATE review_failures SET error_code = ?, error = ?, message = ? WHERE id = ?`)
    .bind(input.code, input.error, input.message, input.attemptId)
    .run();
  return written.meta.changes === 1;
}

/** The delivery's handoff record, or `null` when this body was never handed off. */
export async function readAttemptHandoff(db: D1Like, deliveryKey: string): Promise<AttemptHandoff | null> {
  const row = await db
    .prepare(
      `SELECT delivery_key, attempt_id, payload_json, state, deadline_ms, enqueued_ms, created_ms, settled_ms, settled_effects, settling_ms, settlement_dead_letter, settle_attempt_ms, workflow_input_key, workflow_input_json, adoption_next_attempt_ms, adoption_fence, cleanup_due_ms, foreign_publication_id
         FROM review_attempt_handoffs WHERE delivery_key = ?`,
    )
    .bind(deliveryKey)
    .first<HandoffRow>();
  return row === null ? null : toHandoff(row);
}

/**
 * The handoff row by its attempt id — the handle a recovery lane holds (a
 * publication names its attempt, never the delivery key). `attempt_id` is
 * UNIQUE, so this is the same row `readAttemptHandoff` answers.
 */
export async function readAttemptHandoffByAttempt(db: D1Like, attemptId: string): Promise<AttemptHandoff | null> {
  const row = await db
    .prepare(
      `SELECT delivery_key, attempt_id, payload_json, state, deadline_ms, enqueued_ms, created_ms, settled_ms, settled_effects, settling_ms, settlement_dead_letter, settle_attempt_ms, workflow_input_key, workflow_input_json, adoption_next_attempt_ms, adoption_fence, cleanup_due_ms, foreign_publication_id
         FROM review_attempt_handoffs WHERE attempt_id = ?`,
    )
    .bind(attemptId)
    .first<HandoffRow>();
  return row === null ? null : toHandoff(row);
}

/**
 * What the attempt's own Check proves: only a remotely observed conclusion may
 * land `check`. `terminal_ms` alone is not proof — `markCheckLocalError` and
 * `parkCheckCorrection` also set it, with `recovery_state = 'local-error'`.
 */
export type CheckProof = "remote-observed" | "local-abandoned" | "absent";

/**
 * The Check conclusion as an EXISTS over the row being settled: the attempt's
 * frozen `(attempt_key, generation)` pair, terminal only when a remote
 * observation recorded it. Unioned into BOTH halves of `settlementStatement`,
 * so the proof is evaluated at write time against the row's own `attempt_id`
 * and no read-then-write window remains.
 *
 * The fragment itself is shared with the post-deadline succession proof
 * (`priorHardStopSql`), so a proof-policy change cannot leave one reader on a
 * stale rule (I-000888).
 */
const CHECK_REMOTE_OBSERVED_SQL = remoteObservedCheckPairSql("review_attempt_handoffs");

/**
 * Classify the attempt's Check from its frozen pair. A conclusion this process
 * did not observe remotely (a local error, a state no writer produces with
 * `terminal_ms`) is never `remote-observed`.
 */
export async function readAttemptCheckProof(db: D1Like, attemptId: string): Promise<CheckProof> {
  const row = await db
    .prepare(
      `SELECT CASE
                WHEN c.terminal_ms IS NULL THEN 'absent'
                WHEN c.recovery_state IN (${REMOTE_OBSERVED_STATES_SQL}) THEN 'remote-observed'
                WHEN c.recovery_state = 'local-error' THEN 'local-abandoned'
                ELSE 'absent'
              END AS proof
         FROM review_launches l
         JOIN review_checks c
           ON c.attempt_key = l.attempt_key AND c.generation = l.attempt_generation
        WHERE l.attempt_id = ?`,
    )
    .bind(attemptId)
    .first<{ proof: CheckProof }>();
  return row === null ? "absent" : row.proof;
}

/**
 * Write the handoff BEFORE the create, or read back the row a previous delivery
 * of the same message wrote. `INSERT … ON CONFLICT DO NOTHING` makes two
 * concurrent attempts to reserve the same delivery harmless: both read back the
 * one row, and the caller uses ITS attempt id.
 *
 * `createdMs` is the ORIGIN of `deadlineMs` — the instant the claiming delivery
 * froze its cap from — and the FIRST writer binds it to `created_ms` in the same
 * insert. `created_ms` is therefore never "when the row was inserted": every
 * later delivery reads the origin back from the row (`budgetStartMs`), so no two
 * deliveries of one attempt can derive two origins for one deadline. `nowMs` is
 * the write's own clock and lands on `updated_ms` only.
 *
 * `deadlineMs` is frozen by the FIRST writer too: a conflicting insert changes
 * nothing, and the conditional UPDATE only fills the column a pre-migration row
 * left NULL. So a redelivery, a concurrent duplicate or a recovery re-enqueue
 * can never move the attempt's hard stop. The caller derives the candidate for
 * a NULL row from that row's `createdMs`, so two deliveries of one attempt
 * compute the same instant even before the write lands. A row that is STILL
 * unanchored after this call refuses to run: no caller may execute an attempt
 * without the instant its Check row will carry.
 */
export async function reserveAttemptHandoff(
  db: D1Like,
  input: {
    deliveryKey: string;
    attemptId: string;
    payload: ReviewJobPayload;
    nowMs: number;
    createdMs: number;
    deadlineMs: number;
    enqueuedMs: number | null;
  },
): Promise<AttemptHandoff> {
  await db
    .prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, deadline_ms, enqueued_ms, created_ms, updated_ms, app_version)
       VALUES (?, ?, ?, 'owed', ?, ?, ?, ?, ?)
       ON CONFLICT (delivery_key) DO NOTHING`,
    )
    .bind(
      input.deliveryKey,
      input.attemptId,
      JSON.stringify(input.payload),
      input.deadlineMs,
      input.enqueuedMs,
      input.createdMs,
      input.nowMs,
      APP_VERSION,
    )
    .run();
  await db
    .prepare(
      `UPDATE review_attempt_handoffs SET deadline_ms = ?
        WHERE delivery_key = ? AND deadline_ms IS NULL`,
    )
    .bind(input.deadlineMs, input.deliveryKey)
    .run();
  const row = await readAttemptHandoff(db, input.deliveryKey);
  if (row === null) {
    throw new Error(`review attempt handoff for ${input.deliveryKey} disappeared after its insert`);
  }
  if (row.deadlineMs === null) {
    throw new Error(
      `review attempt handoff for ${input.deliveryKey} carries no deadline and could not be anchored — refusing to run an attempt on an unrecorded instant`,
    );
  }
  return row;
}

/** Record a create outcome's state on the delivery's handoff row. */
export async function markAttemptHandoff(
  db: D1Like,
  deliveryKey: string,
  state: AttemptHandoffState,
  nowMs: number,
): Promise<void> {
  await db
    .prepare(`UPDATE review_attempt_handoffs SET state = ?, updated_ms = ? WHERE delivery_key = ?`)
    .bind(state, nowMs, deliveryKey)
    .run();
}

/** Bump the recovery clock after a re-enqueue, so one sweep cannot hot-loop. */
export async function touchAttemptHandoff(db: D1Like, deliveryKey: string, nowMs: number): Promise<void> {
  await db
    .prepare(`UPDATE review_attempt_handoffs SET updated_ms = ? WHERE delivery_key = ?`)
    .bind(nowMs, deliveryKey)
    .run();
}

/**
 * The effects a settlement can make durable (see `settleAttemptFailure`).
 *
 * `recheck-row` and `recheck-attribution` are the refused round's two durable
 * effects. They are REQUIRED while the attempt's duty row (`review_recheck_duties`)
 * names them as still owed, and their existence — not a host's claim, a log call
 * or a timestamp — is what lets the settlement rule discharge the attempt.
 */
export type SettlementEffect =
  | "failure-row"
  | "check"
  | "claim-stamp"
  | "skip"
  | "publication"
  | "recheck-row"
  | "recheck-attribution";

/**
 * The reason a settlement left the incomplete lane without settling. Exactly two
 * arms exist (contract: `docs/specs/architecture/review-budget.md` § What replays
 * an incomplete settlement): a locally abandoned Check, and a claim stamp this
 * pass may not write because it did not create the record.
 */
export type SettlementDeadLetter = "check-local-abandoned" | "claim-stamp-unowned";

/** The seat's own round outcome — the vocabulary the attribution line reports. */
export type RecheckOutcome = "ok" | "failed" | "absent" | "skipped";

/** The round accounting a refusal still owes (everything a replay needs). */
export type RecheckDuty = {
  attemptId: string;
  headSha: string;
  failureError: string | null;
  outcome: RecheckOutcome;
};

const RECORD_RECHECK_DUTY_SQL = `
INSERT INTO review_recheck_duties (attempt_id, head_sha, failure_error, outcome, created_ms)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(attempt_id) DO NOTHING
`;
const READ_RECHECK_DUTY_SQL = `
SELECT attempt_id, head_sha, failure_error, outcome FROM review_recheck_duties WHERE attempt_id = ?
`;
/**
 * The round's accounting is DISCHARGED for `alias`: its attribution fact is
 * durable, and no duty still owes a `${attemptId}:recheck` row. Both discharges
 * re-evaluate this inside their DELETE, so a discharge can never outrun the
 * evidence it certifies — renewed eligibility is not proof that a refused
 * insert landed, and the marker's durable obligations are exactly this fact.
 */
function accountingDischargedSql(alias: string): string {
  return `EXISTS (
    SELECT 1 FROM review_recheck_attributions a WHERE a.attempt_id = ${alias}.attempt_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM review_recheck_duties d
     WHERE d.attempt_id = ${alias}.attempt_id
       AND d.failure_error IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM review_failures f WHERE f.id = d.attempt_id || ':recheck')
  )`;
}
const CLEAR_RECHECK_DUTY_SQL = `DELETE FROM review_recheck_duties AS d WHERE d.attempt_id = ?1
  AND ${accountingDischargedSql("d")}`;
const RECORD_RECHECK_ATTRIBUTION_SQL = `
INSERT INTO review_recheck_attributions (attempt_id, created_ms) VALUES (?, ?)
ON CONFLICT(attempt_id) DO NOTHING
`;
const READ_RECHECK_ATTRIBUTION_SQL = `SELECT 1 AS present FROM review_recheck_attributions WHERE attempt_id = ?`;
const FAILURE_ROW_EXISTS_SQL = `SELECT 1 AS present FROM review_failures WHERE id = ?`;

/**
 * See `docs/specs/architecture/review-budget.md` § The settlement record is one
 * guarded insert.
 */
const SETTLEMENT_RECORD_EXISTS = `(f.id = ?1 OR (f.track_id = ?1
   AND substr(f.id, 1, length(?1) + 1) <> (?1 || ':')
   AND f.stage NOT IN (${sqlStageList(ATTRIBUTION_EXCLUDED_STAGES)})))`;
const SETTLEMENT_RECORD_MISSING = `NOT EXISTS (SELECT 1 FROM review_failures f WHERE ${SETTLEMENT_RECORD_EXISTS})`;
const SETTLEMENT_RECORD_PRESENT = `EXISTS (SELECT 1 FROM review_failures f WHERE ${SETTLEMENT_RECORD_EXISTS})`;

/**
 * The settlement record's insert, guarded by its OWN existence predicate — see
 * `docs/specs/architecture/review-budget.md` § The settlement record is one
 * guarded insert.
 *
 * `extraGuard` is a caller's own precondition, ANDed into the guard. It may only
 * use the same `?1` (attempt) bind, because the release batch passes its launch
 * precondition and a race that terminalized the row another way must write no
 * record at all.
 */
export function settlementRecordInsertStatement(
  db: D1Like,
  input: ReviewFailureInput,
  attemptId: string,
  extraGuard = "",
): D1StatementLike {
  assertFailureStage(input.stage);
  return db
    .prepare(
      `INSERT INTO review_failures (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, message)
       SELECT ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13
        WHERE ${SETTLEMENT_RECORD_MISSING}${extraGuard === "" ? "" : ` AND ${extraGuard}`}
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(
      attemptId,
      attemptId,
      input.target_id,
      input.installation_id,
      input.owner,
      input.repo,
      input.pr_number,
      input.head_sha,
      input.stage,
      input.error,
      input.code ?? null,
      input.trackId ?? attemptId,
      input.message ?? null,
    );
}

/**
 * The revocation, for a lane that may only retire a row whose record THIS pass
 * created: the same guarded move as `markAttemptRevokedStatement` plus
 * `changes() > 0` — the row count of the statement placed IMMEDIATELY before it
 * in the same batch, i.e. `settlementRecordInsertStatement`. SQL cannot read a
 * later statement's result, so the insert goes FIRST and the revoke follows it:
 * an insert that throws (the batch rolls back), that finds an existing record,
 * or that a caller skipped therefore revokes nothing. The row keeps its stop
 * proof and stays tearable down.
 */
export function revokeUnsettledLaunchStatement(db: D1Like, attemptId: string, nowMs: number): D1StatementLike {
  return db
    .prepare(
      `UPDATE review_launches SET revoked_ms = ?2
        WHERE attempt_id = ?1 AND state = 'launched' AND result_outcome IS NULL AND revoked_ms IS NULL
          AND changes() > 0`,
    )
    .bind(attemptId, nowMs);
}

/**
 * Record one landed settlement effect as a durable fact, inside the batch that
 * moves the attempt's launch row. It lands only when the attempt's settlement
 * record is durable at this point of the batch — an insert earlier in the same
 * batch counts, so a stop right after the batch never leaves the release without
 * its fact. `settled_ms` is NOT set here: the settlement rule still decides
 * completeness.
 *
 * `extraGuard` is a caller's own precondition on the same `?1` (attempt) bind,
 * for the same reason as `settlementRecordInsertStatement`.
 */
export function recordLandedEffectStatement(
  db: D1Like,
  attemptId: string,
  effect: SettlementEffect,
  extraGuard = "",
  extraBinds: readonly unknown[] = [],
): D1StatementLike {
  return db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET settled_effects = (
                SELECT json_group_array(value) FROM (
                  SELECT value FROM json_each(COALESCE(settled_effects, '[]'))
                  UNION
                  SELECT ?2
                )
              )
        WHERE attempt_id = ?1 AND ${SETTLEMENT_RECORD_PRESENT}${extraGuard === "" ? "" : ` AND ${extraGuard}`}`,
    )
    .bind(attemptId, effect, ...extraBinds);
}
/**
 * See `docs/specs/architecture/review-budget.md` § The settlement record is one
 * guarded insert.
 *
 * Keyed on `id`, which every settlement writer sets to the ATTEMPT id, so the
 * guard is one primary-key lookup. The `track_id` arm belongs to
 * `SETTLEMENT_RECORD_MISSING` and is not needed here: a row this guard must judge
 * was written by a build whose id IS the attempt, and the per-stage
 * `<attempt>:recheck` row is deliberately not this attempt's story. COALESCE keeps
 * a NULL code/message (a pre-0106 row) on the "story" side.
 */
const ATTEMPT_FAILURE_STORY_SQL = `
SELECT 1 AS present FROM review_failures
 WHERE id = ?
   AND NOT (
     COALESCE(error_code, '') = ?
     AND COALESCE(error, '') IN (?, ?)
     AND COALESCE(message, '') = ?
   )`;

/**
 * Whether the attempt's own failure row already tells its story in words the
 * phase cannot improve on. That row is attempt-keyed whoever wrote it — the live
 * settlement, or a recovery lane that saw materially more — and its sentence
 * must stand, so a phase arriving after it records no observation (its own
 * attempt-keyed insert would be a no-op anyway; this read keeps it from being
 * attempted). A fallback-shaped row is excluded: see `ATTEMPT_FAILURE_STORY_SQL`.
 *
 * A row a PRE-CHANGE build wrote under a random id is not consulted: it is not
 * this attempt's key, and recording the observation beside it changes nothing —
 * the settlement lookup reuses that row and the sync lane only rewrites fallback
 * shapes.
 */
export async function attemptFailureStoryExists(db: D1Like, attemptId: string): Promise<boolean> {
  const row = await db
    .prepare(ATTEMPT_FAILURE_STORY_SQL)
    .bind(
      attemptId,
      LOST_REPLY_FALLBACK_SHAPE.fallbackCode,
      ...LOST_REPLY_FALLBACK_SHAPE.fallbackErrors,
      LOST_REPLY_FALLBACK_SHAPE.fallbackMessage,
    )
    .first<{ present: number }>();
  return row !== null;
}
const MARK_REFUSAL_PENDING_SQL = `
INSERT INTO review_refusal_pending (attempt_id, created_ms) VALUES (?, ?)
ON CONFLICT(attempt_id) DO NOTHING
`;
const READ_REFUSAL_PENDING_SQL = `SELECT 1 AS present FROM review_refusal_pending WHERE attempt_id = ?`;
const CLEAR_REFUSAL_PENDING_SQL = `DELETE FROM review_refusal_pending AS m WHERE m.attempt_id = ?1
  AND ${accountingDischargedSql("m")}`;

/**
 * Record the refusal INTENT, before any accounting effect. Its presence — not
 * the duty's — is what tells every settlement lane downstream that this attempt
 * refused a review and owes its round's effects; see
 * `docs/specs/architecture/review-budget.md` § The settlement record is one
 * guarded insert.
 */
export async function markRefusalPending(db: D1Like, attemptId: string, nowMs: number): Promise<void> {
  await db.prepare(MARK_REFUSAL_PENDING_SQL).bind(attemptId, nowMs).run();
}

/** Whether this attempt refused a review and still owes its round's accounting. */
export async function readRefusalPending(db: D1Like, attemptId: string): Promise<boolean> {
  const row = await db.prepare(READ_REFUSAL_PENDING_SQL).bind(attemptId).first<{ present: number }>();
  return row !== null;
}

/** Discharge the refusal marker — its round's effects are durable. */
export function clearRefusalPendingStatement(
  db: D1Like,
  attemptId: string,
  replayEligible = false,
): D1StatementLike {
  const guard = replayEligible ? ` AND ${REPLAY_ELIGIBLE_GUARD_SQL}` : "";
  return db
    .prepare(`${CLEAR_REFUSAL_PENDING_SQL}${guard}`)
    .bind(...(replayEligible ? [attemptId, attemptId] : [attemptId]));
}

export async function clearRefusalPending(db: D1Like, attemptId: string): Promise<void> {
  await clearRefusalPendingStatement(db, attemptId).run();
}

/**
 * Open the round's duty: written BEFORE any effect, so a host that dies mid-way
 * leaves the recovery owner everything it needs. Idempotent.
 *
 * The builders below take `replayEligible` because the RECOVERY pass is one of
 * their writers: its writes must re-evaluate the replayer's shape inside the
 * statement, or a stale replay can register, ship or discharge accounting for a
 * row that lost eligibility after the take. The live path passes `false` and
 * keeps its own shape.
 */
export function recheckDutyStatement(
  db: D1Like,
  duty: RecheckDuty,
  nowMs: number,
  replayEligible = false,
): D1StatementLike {
  const values = [duty.attemptId, duty.headSha, duty.failureError, duty.outcome, nowMs];
  if (!replayEligible) return db.prepare(RECORD_RECHECK_DUTY_SQL).bind(...values);
  return db
    .prepare(
      `INSERT INTO review_recheck_duties (attempt_id, head_sha, failure_error, outcome, created_ms)
       SELECT ?, ?, ?, ?, ? WHERE ${REPLAY_ELIGIBLE_GUARD_SQL} ON CONFLICT(attempt_id) DO NOTHING`,
    )
    .bind(...values, duty.attemptId);
}

export async function recordRecheckDuty(db: D1Like, duty: RecheckDuty, nowMs: number): Promise<void> {
  await recheckDutyStatement(db, duty, nowMs).run();
}

/** The attempt's open round duty, or `null` when nothing is owed. */
export async function readRecheckDuty(db: D1Like, attemptId: string): Promise<RecheckDuty | null> {
  const row = await db.prepare(READ_RECHECK_DUTY_SQL).bind(attemptId).first<{
    attempt_id: string;
    head_sha: string;
    failure_error: string | null;
    outcome: RecheckOutcome;
  }>();
  if (row === null) return null;
  return {
    attemptId: row.attempt_id,
    headSha: row.head_sha,
    failureError: row.failure_error,
    outcome: row.outcome,
  };
}

/**
 * Discharge the duty — its attribution fact is durable and, when it shipped a
 * failure, its `${attemptId}:recheck` row is too. Refused while either is
 * missing: the duty and its marker survive for a later pass.
 */
export function clearRecheckDutyStatement(db: D1Like, attemptId: string, replayEligible = false): D1StatementLike {
  const guard = replayEligible ? ` AND ${REPLAY_ELIGIBLE_GUARD_SQL}` : "";
  return db
    .prepare(`${CLEAR_RECHECK_DUTY_SQL}${guard}`)
    .bind(...(replayEligible ? [attemptId, attemptId] : [attemptId]));
}

export async function clearRecheckDuty(db: D1Like, attemptId: string): Promise<void> {
  await clearRecheckDutyStatement(db, attemptId).run();
}

/** Whether the round's attribution line was already emitted for this attempt. */
export async function readRecheckAttribution(db: D1Like, attemptId: string): Promise<boolean> {
  const row = await db.prepare(READ_RECHECK_ATTRIBUTION_SQL).bind(attemptId).first<{ present: number }>();
  return row !== null;
}

/**
 * Record that the round's attribution line was emitted. Inserted AFTER the log
 * call, so the delivery contract is at-least-once: a crash in between re-emits,
 * and the sink accepts a duplicate; it can never claim a line that never ran.
 */
export function recheckAttributionStatement(
  db: D1Like,
  attemptId: string,
  nowMs: number,
  replayEligible = false,
): D1StatementLike {
  if (!replayEligible) return db.prepare(RECORD_RECHECK_ATTRIBUTION_SQL).bind(attemptId, nowMs);
  return db
    .prepare(
      `INSERT INTO review_recheck_attributions (attempt_id, created_ms)
       SELECT ?, ? WHERE ${REPLAY_ELIGIBLE_GUARD_SQL} ON CONFLICT(attempt_id) DO NOTHING`,
    )
    .bind(attemptId, nowMs, attemptId);
}

export async function recordRecheckAttribution(db: D1Like, attemptId: string, nowMs: number): Promise<void> {
  await db.prepare(RECORD_RECHECK_ATTRIBUTION_SQL).bind(attemptId, nowMs).run();
}

/** Whether the attempt's `recheck` shipped-failure row is durable. */
export async function recheckRowExists(db: D1Like, attemptId: string): Promise<boolean> {
  const row = await db.prepare(FAILURE_ROW_EXISTS_SQL).bind(`${attemptId}:recheck`).first<{ present: number }>();
  return row !== null;
}

/**
 * Complete the settle-once mark. It is written by the settlement itself, and it
 * records **which effects landed**: `settled_ms` is set only when the required
 * set is complete, so the mark can never certify an effect that is missing,
 * while `settled_effects` tells a replay (and an operator) what is still owed.
 * `true` means this caller completed it; `false` means a previous execution got
 * there first or the set is not complete (the replay finishes it).
 */
export async function markAttemptSettled(
  db: D1Like,
  deliveryKey: string,
  landed: readonly SettlementEffect[],
  required: readonly SettlementEffect[],
  nowMs: number,
): Promise<boolean> {
  // The receipt is the RETURNING row, never `meta.changes`: D1 counts rows a
  // trigger wrote into that number (0167), so an exact count would report a
  // completed settlement as a miss.
  const written = await settlementStatement(
    db,
    "delivery_key = ?",
    [deliveryKey],
    landed,
    required,
    nowMs,
    { returningSettled: true },
  ).run<{ settled_ms: number | null }>();
  return written.results[0]?.settled_ms != null;
}

/** What one settlement execution actually made durable for its attempt. */
export type AttemptSettlementInput = {
  attemptId: string;
  landed: readonly SettlementEffect[];
  /**
   * Re-evaluate the replayer's current eligibility INSIDE the writes this input
   * plans: the route's take and every effect it lands (C-002). Only the
   * incomplete lane sets it — live and publication settlements keep their own
   * launch shapes.
   */
  replayEligible?: boolean;
};

async function settlementPlan(
  db: D1Like,
  input: AttemptSettlementInput,
): Promise<{
  deliveryKey: string;
  landed: SettlementEffect[];
  required: SettlementEffect[];
  /** The refusal marker as THIS read saw it — the dead letter guards that exact fact. */
  refusalPending: boolean;
  /** The marker is present but its accounting duty is not recorded yet. */
  refusalDutyMissing: boolean;
} | null> {
  const handoff = await readAttemptHandoffByAttempt(db, input.attemptId);
  if (handoff === null) return null;
  const landed = new Set<SettlementEffect>([...(handoff.settledEffects ?? []), ...input.landed]);
  // `check` is never "landed": a stored one is an earlier write's claim, and the
  // statement re-derives it from the row's CURRENT proof. Keeping it here would
  // let a Check that reopened or was locally abandoned cover its own obligation
  // — in the completeness check and in the dead-letter missing set alike.
  landed.delete("check");
  const checkInvolved = (await readAttemptCheckKey(db, input.attemptId)) !== null;

  let required: SettlementEffect[];
  if (landed.has("skip")) {
    required = ["skip"];
  } else if (landed.has("failure-row")) {
    required = settlementObligationsOf(handoff.payload, checkInvolved);
  } else if (landed.has("publication")) {
    required = ["publication"];
    if (checkInvolved) required.push("check");
  } else {
    return null;
  }
  const refusalPending = required.includes("failure-row") && (await readRefusalPending(db, input.attemptId));
  let refusalDutyMissing = false;
  if (refusalPending) {
    const duty = await readRecheckDuty(db, input.attemptId);
    refusalDutyMissing = duty === null;
    if (duty !== null && duty.failureError !== null) {
      if (await recheckRowExists(db, input.attemptId)) landed.add("recheck-row");
      else required.push("recheck-row");
    }
    if (await readRecheckAttribution(db, input.attemptId)) landed.add("recheck-attribution");
    else required.push("recheck-attribution");
  }
  return { deliveryKey: handoff.deliveryKey, landed: [...landed], required, refusalPending, refusalDutyMissing };
}

/**
 * Whether a replay has an effect plan at all — the route refuses BEFORE any
 * write (the fairness stamp included) when it does not. Every refusal decision
 * passes `failure-row`, and a landing carrying `skip`, `failure-row` or
 * `publication` always closes a lane, so only the handoff's own existence can
 * answer no; the full plan read this used to make added nothing but D1 round
 * trips before another plan read persisted the settlement (C-006).
 */
export async function canReplaySettlement(
  db: D1Like,
  input: AttemptSettlementInput,
): Promise<boolean> {
  const laneClosed =
    input.landed.includes("skip") ||
    input.landed.includes("failure-row") ||
    input.landed.includes("publication");
  return laneClosed && (await readAttemptHandoffByAttempt(db, input.attemptId)) !== null;
}

/**
 * A journal row that belongs to the SAME attempt and still owns its outcome.
 * A terminal (`failed`/`superseded`) journal concluded nothing to publish, so
 * it does not shield the attempt from the failure lane; `prepared`, `sending`,
 * `unknown`, `confirmed` and `applied` do — the publication lane holds their
 * proof, application and Check obligations, and a failure replay that consumed
 * them would record a failed review for work that may already be on the PR.
 *
 * The legs are the unpublished lane's: the producer's own identity
 * (`admittedAttemptId`, else `attemptId`) is head-independent, and rows written
 * before that identity existed keep the conservative scope/head rule.
 */
function ownJournalAntiJoinSql(alias: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM review_publications p
     WHERE (
       p.app_id = json_extract(${alias}.payload_json, '$.botRef.appId')
       AND p.installation_id = json_extract(${alias}.payload_json, '$.installation_id')
       AND p.owner = json_extract(${alias}.payload_json, '$.owner')
       AND p.repo = json_extract(${alias}.payload_json, '$.repo')
       AND p.pr_number = json_extract(${alias}.payload_json, '$.pr_number')
       AND COALESCE(
         json_extract(p.payload_json, '$.admittedAttemptId'),
         json_extract(p.payload_json, '$.attemptId')
       ) = ${alias}.attempt_id
     )
     OR (
       COALESCE(
         json_extract(p.payload_json, '$.admittedAttemptId'),
         json_extract(p.payload_json, '$.attemptId')
       ) IS NULL
       AND json_extract(${alias}.payload_json, '$.head_sha') IS NOT NULL
       AND p.app_id = json_extract(${alias}.payload_json, '$.botRef.appId')
       AND p.installation_id = json_extract(${alias}.payload_json, '$.installation_id')
       AND p.owner = json_extract(${alias}.payload_json, '$.owner')
       AND p.repo = json_extract(${alias}.payload_json, '$.repo')
       AND p.pr_number = json_extract(${alias}.payload_json, '$.pr_number')
       AND p.head_sha = json_extract(${alias}.payload_json, '$.head_sha')
     )
     AND p.phase NOT IN ('failed', 'superseded')
  )`;
}

/**
 * A landed `publication` effect: the review DID reach the PR. No failure
 * replay may add anything to an attempt whose settlement already certifies
 * that effect.
 */
function noLandedPublicationSql(alias: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM json_each(COALESCE(${alias}.settled_effects, '[]')) WHERE value = 'publication'
  )`;
}

/**
 * A persisted result that OWNS its adoption input. The scheduled adoption lane
 * is its only owner: generic failure replay must not record a failure, abandon
 * the delivery, take a settlement stamp or dead-letter it, because the review
 * can still be published from the snapshot without paying again.
 */
function snapshotBackedSql(alias: string): string {
  return `NOT (${adoptionOwnedSql(alias)})`;
}

/**
 * "This row carries an adoption input": the object pointer OR the legacy inline
 * bytes. Every ownership, expiry and existence predicate below states BOTH, so a
 * deployed row written before the object store existed keeps its owners until the
 * backfill actually promotes it — a delayed or failed promotion strands nothing.
 */
function hasStoredInputSql(alias: string): string {
  return `(${alias}.workflow_input_key IS NOT NULL OR ${alias}.workflow_input_json IS NOT NULL)`;
}

/**
 * "This row carries no adoption snapshot". The generic lanes qualify a snapshot
 * row ONLY through `expiryRecoverableSql`: ownership alone is not enough, so a
 * different failure code or a sub-record id can never reopen adoption.
 */
function hasNoSnapshotSql(alias: string): string {
  return `NOT ${hasStoredInputSql(alias)}`;
}

/**
 * A snapshot row the GENERIC lane may still finish: a refusal round it owns
 * (the refusal is pending, or its own recheck record is open) or the exact
 * expiry shape. Ownership alone is never enough, so a different failure code or
 * a sub-record id cannot reopen adoption.
 */
function genericSnapshotSql(alias: string): string {
  // A pending refusal belongs to its own settlement, never to adoption. Other
  // snapshot rows qualify only when their OWN attempt-keyed settlement record
  // exists; a foreign/sub-record failure must never reopen adoption.
  return `(${hasNoSnapshotSql(alias)}
    OR ${expiryRecoverableSql(alias)}
    OR (${hasStoredInputSql(alias)}
        AND EXISTS (SELECT 1 FROM review_refusal_pending rp WHERE rp.attempt_id = ${alias}.attempt_id)))`;
}

/**
 * The ONE deliberate terminal-expiry recovery exception: an adoption row whose
 * guarded batch already recorded `review.publish.deadline_spent` (keyed by the
 * attempt) but could not mark the settlement, still started (`settling_ms`), has
 * no journal and lacks a required effect. That row is the generic lane's to
 * FINISH — this is not adoption being reopened.
 */
function expiryRecoverableSql(alias: string): string {
  return `(${hasStoredInputSql(alias)}
    AND ${alias}.settling_ms IS NOT NULL
    AND ${alias}.settled_ms IS NULL
    AND EXISTS (SELECT 1 FROM review_failures ef
                 WHERE ef.id = ${alias}.attempt_id
                   AND ef.track_id = ${alias}.attempt_id
                   AND ef.error_code = 'review.publish.deadline_spent')
    AND NOT EXISTS (SELECT 1 FROM review_failures expiry_sibling
                     WHERE expiry_sibling.track_id = ${alias}.attempt_id
                       AND expiry_sibling.id <> ${alias}.attempt_id
                       AND expiry_sibling.id NOT IN (${alias}.attempt_id || ':parse', ${alias}.attempt_id || ':recheck'))
    AND NOT EXISTS (SELECT 1 FROM review_publications ep
                     WHERE COALESCE(json_extract(ep.payload_json, '$.admittedAttemptId'),
                                    json_extract(ep.payload_json, '$.attemptId')) = ${alias}.attempt_id)
    AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(${alias}.settled_effects, '[]'))
                     WHERE value IN ('skip', 'publication')))`;
}

/**
 * The exact shape the adoption lane owns: a persisted result, an adoption input,
 * and NO settlement of its own in flight. A pending refusal is excluded on
 * purpose — that round refused to publish, and its own settlement (row, Check,
 * recheck accounting) must finish before anything could adopt it.
 */
function adoptionOwnedSql(alias: string): string {
  return `${hasStoredInputSql(alias)}
    AND EXISTS (
      SELECT 1 FROM review_launches sl
       WHERE sl.attempt_id = ${alias}.attempt_id AND sl.state = 'persisted'
    )
    AND NOT EXISTS (SELECT 1 FROM review_refusal_pending rp WHERE rp.attempt_id = ${alias}.attempt_id)
    AND NOT EXISTS (
      SELECT 1 FROM review_failures f
       WHERE f.id = ${alias}.attempt_id OR f.track_id = ${alias}.attempt_id
    )`;
}

/** Open losing handoffs whose observed foreign winner has already applied. */
export async function listAppliedForeignLosers(
  db: D1Like,
  limit: number,
): Promise<Array<AttemptHandoff & { appliedPublicationId: string }>> {
  const rows = await db
    .prepare(
      `SELECT h.delivery_key, h.attempt_id, h.payload_json, h.state, h.deadline_ms,
              h.enqueued_ms, h.created_ms, h.settled_ms, h.settled_effects, h.settling_ms,
              h.settlement_dead_letter, h.settle_attempt_ms, h.workflow_input_key, h.workflow_input_json,
              h.adoption_next_attempt_ms, h.adoption_fence, h.cleanup_due_ms,
              h.foreign_publication_id, p.id AS applied_publication_id
         FROM review_attempt_handoffs h
         JOIN review_publications p
           ON p.phase = 'applied'
          AND ((h.foreign_publication_id IS NOT NULL AND p.id = h.foreign_publication_id)
               OR (h.foreign_publication_id IS NULL
                   AND p.app_id = json_extract(h.payload_json, '$.botRef.appId')
                   AND p.installation_id = json_extract(h.payload_json, '$.installation_id')
                   AND p.owner = json_extract(h.payload_json, '$.owner')
                   AND p.repo = json_extract(h.payload_json, '$.repo')
                   AND p.pr_number = json_extract(h.payload_json, '$.pr_number')
                   AND p.head_sha = COALESCE(json_extract(h.payload_json, '$.reviewedHeadSha'),
                                             NULLIF(json_extract(h.payload_json, '$.head_sha'), ''))
                   AND p.kind = 'review'
                   AND COALESCE(json_extract(p.payload_json, '$.admittedAttemptId'),
                                json_extract(p.payload_json, '$.attemptId')) <> h.attempt_id))
        WHERE h.settled_ms IS NULL AND h.settlement_dead_letter IS NULL
          AND NOT EXISTS (SELECT 1 FROM review_publications own
                           WHERE COALESCE(json_extract(own.payload_json, '$.admittedAttemptId'),
                                          json_extract(own.payload_json, '$.attemptId')) = h.attempt_id)
        ORDER BY h.created_ms, h.delivery_key
        LIMIT ?`,
    )
    .bind(limit)
    .all<HandoffRow & { applied_publication_id: string }>();
  return rows.results.map((row) => ({ ...toHandoff(row), appliedPublicationId: row.applied_publication_id }));
}

/** Completed settlements whose teardown/admission release is still owed. */
export async function listSettledCleanups(
  db: D1Like,
  input: { dueBeforeMs: number; limit: number },
): Promise<AttemptHandoff[]> {
  const rows = await db
    .prepare(
      `SELECT delivery_key, attempt_id, payload_json, state, deadline_ms, enqueued_ms, created_ms,
              settled_ms, settled_effects, settling_ms, settlement_dead_letter, settle_attempt_ms,
              workflow_input_key, workflow_input_json, adoption_next_attempt_ms, adoption_fence, cleanup_due_ms, foreign_publication_id
         FROM review_attempt_handoffs
        WHERE settled_ms IS NOT NULL AND cleanup_due_ms IS NOT NULL AND cleanup_due_ms <= ?
        ORDER BY cleanup_due_ms, delivery_key
        LIMIT ?`,
    )
    .bind(input.dueBeforeMs, input.limit)
    .all<HandoffRow>();
  return rows.results.map(toHandoff);
}

export async function recordForeignPublication(
  db: D1Like,
  input: { attemptId: string; publicationId: string; nowMs: number },
): Promise<void> {
  await db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET foreign_publication_id = ?, updated_ms = ?
        WHERE attempt_id = ? AND settled_ms IS NULL AND foreign_publication_id IS NULL`,
    )
    .bind(input.publicationId, input.nowMs, input.attemptId)
    .run();
}

export async function settleForeignPublicationLoser(
  db: D1Like,
  input: { attemptId: string; deliveryKey: string; publicationId: string; nowMs: number },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET settled_effects = '["skip"]', settled_ms = ?, cleanup_due_ms = ?, updated_ms = ?
        WHERE attempt_id = ? AND delivery_key = ? AND settled_ms IS NULL AND settlement_dead_letter IS NULL
          AND (foreign_publication_id = ?
               OR (foreign_publication_id IS NULL AND EXISTS (
                     SELECT 1 FROM review_publications p
                      WHERE p.id = ? AND p.phase = 'applied'
                        AND p.app_id = json_extract(review_attempt_handoffs.payload_json, '$.botRef.appId')
                        AND p.installation_id = json_extract(review_attempt_handoffs.payload_json, '$.installation_id')
                        AND p.owner = json_extract(review_attempt_handoffs.payload_json, '$.owner')
                        AND p.repo = json_extract(review_attempt_handoffs.payload_json, '$.repo')
                        AND p.pr_number = json_extract(review_attempt_handoffs.payload_json, '$.pr_number')
                        AND p.head_sha = COALESCE(json_extract(review_attempt_handoffs.payload_json, '$.reviewedHeadSha'),
                                                  NULLIF(json_extract(review_attempt_handoffs.payload_json, '$.head_sha'), ''))
                        AND p.kind = 'review'
                        AND COALESCE(json_extract(p.payload_json, '$.admittedAttemptId'),
                                     json_extract(p.payload_json, '$.attemptId')) <> review_attempt_handoffs.attempt_id
                   )))
          AND NOT EXISTS (SELECT 1 FROM review_publications own
                           WHERE COALESCE(json_extract(own.payload_json, '$.admittedAttemptId'),
                                          json_extract(own.payload_json, '$.attemptId')) = review_attempt_handoffs.attempt_id)`,
    )
    .bind(input.nowMs, input.nowMs, input.nowMs, input.attemptId, input.deliveryKey, input.publicationId, input.publicationId)
    .run();
  return written.meta.changes === 1;
}

export async function readAttemptSettledMs(db: D1Like, attemptId: string): Promise<number | null> {
  const row = await db
    .prepare(`SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?`)
    .bind(attemptId)
    .first<{ settled_ms: number | null }>();
  return row?.settled_ms ?? null;
}

/** Take one cleanup due instant; a later pass retries a faulted teardown. */
export async function claimSettlementCleanup(
  db: D1Like,
  input: { attemptId: string; dueMs: number; nextAttemptMs: number; nowMs: number },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET cleanup_due_ms = ?, updated_ms = ?
        WHERE attempt_id = ? AND settled_ms IS NOT NULL AND cleanup_due_ms = ?`,
    )
    .bind(input.nextAttemptMs, input.nowMs, input.attemptId, input.dueMs)
    .run();
  return written.meta.changes === 1;
}

/** Clear only the exact cleanup lease this host took. */
export function finishSettlementCleanupStatement(
  db: D1Like,
  input: { attemptId: string; expectedDueMs: number; nowMs: number },
): D1StatementLike {
  return db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET cleanup_due_ms = NULL, updated_ms = ?
        WHERE attempt_id = ? AND settled_ms IS NOT NULL AND cleanup_due_ms = ?
          AND NOT EXISTS (SELECT 1 FROM review_refusal_pending rp WHERE rp.attempt_id = ?)
          AND NOT EXISTS (SELECT 1 FROM review_recheck_duties rd WHERE rd.attempt_id = ?)`,
    )
    .bind(input.nowMs, input.attemptId, input.expectedDueMs, input.attemptId, input.attemptId);
}

export async function finishSettlementCleanup(
  db: D1Like,
  input: { attemptId: string; expectedDueMs: number; nowMs: number },
): Promise<boolean> {
  const written = await finishSettlementCleanupStatement(db, input).run();
  return written.meta.changes === 1;
}

/** One row's own shape: still open, no completed settlement and no named dead letter. */
export function settlementOpenSql(alias: string): string {
  return `${alias}.settled_ms IS NULL AND ${alias}.settlement_dead_letter IS NULL`;
}
/**
 * The replayer's write-time eligibility — the same shape the incomplete selector
 * requires, re-evaluated by every write the route makes so a row that becomes a
 * refused shape after the deciding read takes no fairness stamp and lands no
 * effect (C-002). `alias` is the handoff row's name at the call site; the text
 * is assembled from module constants only, like the dead letter's guards.
 *
 * A publication this attempt still owns is NOT replayable work: the journal (or
 * a landed `publication` effect) means its outcome belongs to the publication
 * lane, and a failure row here would report a review that may already be on
 * the PR.
 */
function replayEligibleSql(alias: string): string {
  return `${settlementOpenSql(alias)}
    AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(${alias}.settled_effects, '[]')) WHERE value = 'skip')
    AND ${noLandedPublicationSql(alias)}
    AND NOT EXISTS (
      SELECT 1 FROM review_launches l
       WHERE l.attempt_id = ${alias}.attempt_id AND l.state NOT IN ('failed', 'persisted')
    )
    AND ${ownJournalAntiJoinSql(alias)}
    AND (${genericSnapshotSql(alias)})`;
}
const REPLAY_ELIGIBLE_SQL = replayEligibleSql("review_attempt_handoffs");
/**
 * The same predicate on a bound attempt id, for a write to another table. The
 * bind is spelled by the caller: `?1` in a numbered statement, `?` in a
 * positional one whose guard binds come last.
 */
function replayEligibleForAttemptSql(bind: string): string {
  return `EXISTS (
    SELECT 1 FROM review_attempt_handoffs h WHERE h.attempt_id = ${bind} AND ${replayEligibleSql("h")}
  )`;
}
export const REPLAY_ELIGIBLE_FOR_ATTEMPT_SQL = replayEligibleForAttemptSql("?1");
/**
 * The same CURRENT authority for the lanes that are not the replayer's replay:
 * the row is still open (no completed settlement, no named dead letter). Both
 * settlement writes of one batch and the delivery's abandonment use it, so the
 * fact and the effect it certifies can never stand on different row shapes.
 */
export const SETTLEMENT_OPEN_FOR_ATTEMPT_SQL = `EXISTS (
    SELECT 1 FROM review_attempt_handoffs h WHERE h.attempt_id = ?1 AND ${settlementOpenSql("h")}
  )`;
/**
 * The replay's write-time eligibility for a statement that binds positionally:
 * its guard takes one bind, the attempt id, placed after the statement's own.
 */
export const REPLAY_ELIGIBLE_GUARD_SQL = replayEligibleForAttemptSql("?");

/**
 * The settlement rule as a plain statement for the attempt's OWN handoff row —
 * the batchable form of `settleAttemptIfDischarged` (same plan, same union, same
 * completeness rule). `null` means no lane has closed (or no handoff row): there
 * is nothing to mark.
 */
export async function settlementStatementForEffects(
  db: D1Like,
  input: AttemptSettlementInput,
  nowMs: number,
  options: { returningSettled?: boolean } = {},
): Promise<D1StatementLike | null> {
  const plan = await settlementPlan(db, input);
  if (plan === null) return null;
  // The recovery take (`settle_attempt_ms`) is ownership: a live settlement
  // that lost the row to the replayer must not certify an effect over it. The
  // replay's own lanes already hold the stamp, so only they are exempt.
  const whereSql = `attempt_id = ?${
    input.replayEligible ? ` AND ${REPLAY_ELIGIBLE_SQL}` : " AND settle_attempt_ms IS NULL"
  }`;
  return settlementStatement(db, whereSql, [input.attemptId], plan.landed, plan.required, nowMs, options);
}

/**
 * Land the failure effect and its settle-once fact as ONE persistence step. The
 * row is inserted and the fact recorded in a single D1 batch, so no interruption
 * (a crash, a KV fault, a second pass) can ever see one without the other; the
 * insert's deterministic attempt-scoped id makes a concurrent pass a no-op.
 *
 * `landed` is THIS pass's proof that the row is durable — on a zero-change batch
 * it is the record's own existence read back, so a duplicate (another pass, or
 * earlier execution, wrote it) is a fact while a REFUSED write (the insert's
 * guard no longer matched) is not. `owned` is the stricter proof the head-wide
 * claim needs: only the insert that reported a change proves THIS pass created
 * the record. `landed: false` means the pass wrote nothing and owns nothing: the
 * caller must stop before adding `failure-row` to its plan, or a later mark or
 * dead-letter computation would certify a record that was never written.
 */
export async function landFailureEffect(
  db: D1Like,
  input: AttemptSettlementInput & {
    failure: ReviewFailureInput;
  },
  nowMs: number,
): Promise<{ landed: boolean; owned: boolean }> {
  const landed: SettlementEffect[] = input.landed.includes("failure-row")
    ? [...input.landed]
    : [...input.landed, "failure-row"];
  const mark = await settlementStatementForEffects(db, { ...input, landed }, nowMs);
  if (mark === null) return { landed: false, owned: false };
  const results = await db.batch([
    settlementRecordInsertStatement(
      db,
      input.failure,
      input.attemptId,
      input.replayEligible ? REPLAY_ELIGIBLE_FOR_ATTEMPT_SQL : "",
    ),
    mark,
  ]);
  const insert = results[results.length - 2];
  if ((insert?.meta.changes ?? 0) === 1) return { landed: true, owned: true };
  return { landed: await settlementRecordIsDurable(db, input.attemptId), owned: false };
}

/** Whether the attempt's settlement record exists NOW — the zero-change batch's answer. */
async function settlementRecordIsDurable(db: D1Like, attemptId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS present FROM review_failures f WHERE ${SETTLEMENT_RECORD_EXISTS}`)
    .bind(attemptId)
    .first<{ present: number }>();
  return row !== null;
}

/**
 * Record the delivery's own abandonment once its failure record is durable.
 *
 * The head-wide claim is a KV put with no compare-and-set, so a delayed pass
 * writing it can overwrite a newer delivery's `1` — or a completed `done` — for
 * the same commit. This fact is scoped to ONE delivery (`deliveryKeyOf`), so it
 * grants no ownership a generation could lose: any pass may record it, and the
 * insert is idempotent. Admission reads it to let a redelivery enqueue over a
 * stale `1`; it never overrides `done`.
 *
 * The record's existence is evaluated inside the insert, so a pass that has not
 * yet landed the failure row records nothing. `changes === 0` on an existing key
 * is the same durable fact, not a refusal.
 *
 * The insert carries the SAME current lane authority as the `claim-stamp` effect
 * it is batched with, re-evaluated here rather than at the earlier read: a row
 * another owner settled or dead-lettered in between then records neither the
 * fact nor the effect. A successful INSERT followed by a refused UPDATE would
 * leave admission-visible evidence for an attempt this pass does not own, and a
 * zero-change UPDATE does not roll its batch back.
 */
export function settlementAbandonmentStatement(
  db: D1Like,
  input: { deliveryKey: string; attemptId: string; replayEligible?: boolean },
  nowMs: number,
): D1StatementLike {
  const laneGuard =
    input.replayEligible === true ? REPLAY_ELIGIBLE_FOR_ATTEMPT_SQL : SETTLEMENT_OPEN_FOR_ATTEMPT_SQL;
  return db
    .prepare(
      `INSERT INTO review_settlement_abandonments (delivery_key, attempt_id, created_ms)
       SELECT ?2, ?1, ?3
        WHERE EXISTS (SELECT 1 FROM review_failures f WHERE ${SETTLEMENT_RECORD_EXISTS})
          AND ${laneGuard}
       ON CONFLICT(delivery_key) DO NOTHING`,
    )
    .bind(input.attemptId, input.deliveryKey, nowMs);
}

/** Whether a durable settlement abandoned this delivery. */
export async function hasSettlementAbandonment(db: D1Like, deliveryKey: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS present FROM review_settlement_abandonments WHERE delivery_key = ?`)
    .bind(deliveryKey)
    .first<{ present: number }>();
  return row !== null;
}

/**
 * Whether a RECOVERY pass took this attempt — the fairness take
 * (`settle_attempt_ms`) is the ownership marker. The live consumer starts a
 * settlement with `settling_ms` alone, so only this stamp fences a live write:
 * journal staging, Check terminalization and the degraded contention yield all
 * read it, and the live settlement's own write predicate requires it NULL.
 */
export async function isSettlementRecoveryOwned(db: D1Like, attemptId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS present FROM review_attempt_handoffs
        WHERE attempt_id = ? AND settle_attempt_ms IS NOT NULL`,
    )
    .bind(attemptId)
    .first<{ present: number }>();
  return row !== null;
}

/**
 * The delivery's stable replacement generation: the attachment id admission
 * queues a redelivery of an abandoned delivery under. The abandoned handoff
 * keeps its own delivery key, so re-enqueueing the SAME payload would land on
 * that handoff's `created` state and be acked without a start. The replacement
 * key is a different delivery, so the consumer starts one new attempt.
 *
 * The first claimant mints the id (`UPDATE` with `replacement_attach_delivery_id IS
 * NULL`); every later redelivery reads the SAME id, so repeated webhook/queue
 * deliveries name one replacement and the consumer's `created` handoff stops a
 * second paid start. `null` means this delivery was not abandoned — nothing to
 * replace, enqueue exactly as before.
 */
export async function claimSettlementReplacement(
  db: D1Like,
  deliveryKey: string,
  mint: () => string,
): Promise<string | null> {
  const proposed = mint();
  const claimed = await db
    .prepare(
      `UPDATE review_settlement_abandonments SET replacement_attach_delivery_id = ?
        WHERE delivery_key = ? AND replacement_attach_delivery_id IS NULL`,
    )
    .bind(proposed, deliveryKey)
    .run();
  if (claimed.meta.changes === 1) return proposed;
  const row = await db
    .prepare(`SELECT replacement_attach_delivery_id FROM review_settlement_abandonments WHERE delivery_key = ?`)
    .bind(deliveryKey)
    .first<{ replacement_attach_delivery_id: string | null }>();
  return row?.replacement_attach_delivery_id ?? null;
}

/**
 * Apply the rule now: merge what this execution landed and complete the mark
 * only when the attempt's obligations are discharged. `false` means nothing was
 * written (no lane closed, or no handoff row).
 */
export async function settleAttemptIfDischarged(
  db: D1Like,
  input: AttemptSettlementInput,
  nowMs: number,
): Promise<boolean> {
  const mark = await settlementStatementForEffects(db, input, nowMs, { returningSettled: true });
  if (mark === null) return false;
  const result = await mark.run<{ settled_ms: number | null; cleanup_due_ms: number | null }>();
  return result.results[0]?.settled_ms != null;
}

/**
 * The rule as a STATEMENT for a caller that must record it inside another
 * transaction (a recovery apply). The publication guard makes the statement
 * self-checking: it only lands when the journal really reached `applied`. The
 * obligations are read from durable facts NOW, before the batch.
 */
export async function settlementStatementIfDischarged(
  db: D1Like,
  input: AttemptSettlementInput & { publicationId: string },
  nowMs: number,
): Promise<D1StatementLike | null> {
  const plan = await settlementPlan(db, input);
  if (plan === null) return null;
  return settlementStatement(
    db,
    `attempt_id = ? AND settle_attempt_ms IS NULL AND EXISTS (
       SELECT 1 FROM review_publications WHERE id = ? AND phase = 'applied'
     )`,
    [input.attemptId, input.publicationId],
    plan.landed,
    plan.required,
    nowMs,
  );
}

/**
 * The dead letter as ONE guarded statement: the arm's own condition is
 * re-evaluated against the row at write time, so a proof read that went stale
 * (or a missing set that changed) writes nothing and leaves the row selected.
 *
 * The row must always be an open settlement — settled and named rows are
 * terminal. The REPLAYER's shape (no landed `skip`, a launch that failed or
 * persisted or none) is added only for the incomplete lane: the lost-reply lane
 * reaches this write over a `launched` launch by construction, and borrowing the
 * replayer's launch term there would refuse the arm forever.
 */
function deadLetterStatement(db: D1Like, guardSql: string, replayEligible: boolean): D1StatementLike {
  const rowGuard = replayEligible ? REPLAY_ELIGIBLE_SQL : settlementOpenSql("review_attempt_handoffs");
  // RETURNING is the receipt: D1's `meta.changes` also counts rows a trigger
  // wrote (0167), so an exact count cannot say whether this guarded move landed.
  return db.prepare(
    `UPDATE review_attempt_handoffs
        SET settling_ms = NULL, settlement_dead_letter = ?, updated_ms = ?
      WHERE attempt_id = ? AND ${rowGuard}
        AND ${guardSql}
      RETURNING settlement_dead_letter`,
  );
}

/** The `check` obligation still unsatisfied: a locally parked, terminal Check. */
const CHECK_LOCAL_ABANDONED_SQL = `EXISTS (
  SELECT 1 FROM review_launches l
    JOIN review_checks c
      ON c.attempt_key = l.attempt_key AND c.generation = l.attempt_generation
   WHERE l.attempt_id = review_attempt_handoffs.attempt_id
     AND c.terminal_ms IS NOT NULL
     AND c.recovery_state = 'local-error'
)`;

const CLAIM_STAMP_MISSING_SQL = `NOT EXISTS (
  SELECT 1 FROM json_each(COALESCE(settled_effects, '[]')) WHERE value = 'claim-stamp'
)`;

const REFUSAL_MARKER_PRESENT_SQL = `EXISTS (
  SELECT 1 FROM review_refusal_pending m
   WHERE m.attempt_id = review_attempt_handoffs.attempt_id
)`;

const REFUSAL_MARKER_ABSENT_SQL = `NOT ${REFUSAL_MARKER_PRESENT_SQL}`;

/**
 * The refusal round's accounting obligations are already durable. It is only
 * half the guard: the marker's presence/absence must still be the fact the plan
 * read (a marker that appears later can register its duty afterwards, and one
 * that clears stops owing anything).
 */
const RECHECK_OBLIGATIONS_SETTLED_SQL = `(${accountingDischargedSql("review_attempt_handoffs")})`;

/**
 * The refusal fact the arm was decided on, re-evaluated at write time. A marker
 * that appeared AFTER the read writes nothing — its duty may not exist yet, so
 * attribution presence alone cannot prove its obligations durable — and a marker
 * that CLEARED stops owing the recheck effects the plan may still carry.
 */
function refusalGuardSql(refusalPending: boolean): string {
  return refusalPending
    ? `${REFUSAL_MARKER_PRESENT_SQL} AND ${RECHECK_OBLIGATIONS_SETTLED_SQL}`
    : REFUSAL_MARKER_ABSENT_SQL;
}

/**
 * Leave the incomplete lane BY NAME: the settlement owes exactly one effect no
 * replay is allowed to write. Two arms exist, each an exact missing-set match
 * (contract: `docs/specs/architecture/review-budget.md` § What replays an
 * incomplete settlement):
 *
 * - `missing == ["check"]` and the Check proof is `local-abandoned`: the row was
 *   parked by a local error, not concluded remotely, and `reopenTerminalCorrection`
 *   only revives `remote-unconfirmed` — no later pass can land it.
 * - `missing == ["claim-stamp"]` and this pass does not own the record
 *   (`owned === false`): preserved for a caller that cannot record the
 *   delivery-scoped abandonment. The replayer always can once the failure
 *   record is durable, so it normally records the fact and continues instead of
 *   naming this arm.
 *
 * The disposition is not trusted from the read that chose the arm: each UPDATE
 * re-evaluates the row's CURRENT missing set — the Check proof, the claim
 * stamp's absence, and the refusal fact the plan read: the marker's exact
 * presence/absence, plus (when it was present) its durable obligations. A
 * marker that appeared after the read may not have registered its duty yet, so
 * attribution presence alone never proves the new obligations durable. Any of
 * these changing between the read and this write leaves the row selected with
 * nothing written. Any other missing effect keeps
 * the row selected for its existing owner, and a missing `check` whose proof is
 * `absent` is still owed to the check reconciler.
 *
 * Clearing the settlement-start marker is the disposition:
 * `listIncompleteSettlements` stops selecting the row, which would otherwise take
 * a bounded batch slot on every pass for an effect it can never land and starve
 * fresh work. `settled_ms` stays NULL on purpose — this pass did NOT settle the
 * attempt and must not certify the missing effect.
 *
 * `replayEligible` selects the ROW GUARD, never the arm: the replay's launch
 * shape is required only by the incomplete lane. The lost-reply lane always
 * reaches this write over the `launched` launch it just released, so applying
 * the replayer's term there would refuse an arm the contract grants it.
 *
 * `null` means nothing was written: the handoff is settled (or already named),
 * no lane has closed, the refusal marker has no accounting duty yet — the
 * recheck accounting owner must register it and finish the round first — no
 * arm matches, or the guarded write re-read a different missing set.
 */
export async function deadLetterSettlement(
  db: D1Like,
  input: AttemptSettlementInput & { owned: boolean },
  nowMs: number,
): Promise<SettlementDeadLetter | null> {
  const plan = await settlementPlan(db, input);
  if (plan === null || plan.refusalDutyMissing) return null;
  const checkRequired = plan.required.includes("check");
  // `check` is counted from the CURRENT proof, never from a stored or supplied
  // effect: an earlier write's `check` must not hide the obligation, and a
  // remote observation that landed now must satisfy it.
  const proof = checkRequired ? await readAttemptCheckProof(db, input.attemptId) : "absent";
  const missing = plan.required.filter((effect) =>
    effect === "check" ? proof !== "remote-observed" : !plan.landed.includes(effect),
  );
  if (missing.length !== 1) return null;
  let reason: SettlementDeadLetter;
  let guardSql: string;
  if (missing[0] === "claim-stamp" && !input.owned) {
    reason = "claim-stamp-unowned";
    // The row may have lost its Check proof since the read: then `check` is
    // missing too, and this arm no longer names the whole missing set.
    guardSql = `${checkRequired ? `${CHECK_REMOTE_OBSERVED_SQL} AND ` : ""}${CLAIM_STAMP_MISSING_SQL} AND ${refusalGuardSql(plan.refusalPending)}`;
  } else if (missing[0] === "check" && proof === "local-abandoned") {
    reason = "check-local-abandoned";
    // The row must still prove `local-abandoned`: a Check that concluded (or
    // reopened) since the read is not this arm's missing set any more.
    guardSql = `${CHECK_LOCAL_ABANDONED_SQL} AND ${refusalGuardSql(plan.refusalPending)}`;
  } else {
    return null;
  }
  const written = await deadLetterStatement(db, guardSql, input.replayEligible === true)
    .bind(reason, nowMs, input.attemptId)
    .run<{ settlement_dead_letter: string | null }>();
  return written.results[0]?.settlement_dead_letter === reason ? reason : null;
}

/**
 * The settlement rule as ONE statement, so the current Check proof is read by
 * the write itself. A stored or caller-supplied `check` is stripped first — it
 * records what an EARLIER write observed, not what the row proves now — and
 * `check` is then unioned in only where the row's own frozen Check is remotely
 * observed, in the effects merge AND in the completeness check. A Check that
 * reopened or was parked locally after an earlier write therefore lands
 * nothing and certifies nothing.
 *
 * The WHERE also fences the row's terminal facts: a completed settlement's
 * stored effects are immutable, and a named dead letter can never be rewritten
 * into a settlement (C-001/C-005).
 */
function settlementStatement(
  db: D1Like,
  whereSql: string,
  whereBinds: readonly (string | number)[],
  landed: readonly SettlementEffect[],
  required: readonly SettlementEffect[],
  nowMs: number,
  options: { returningSettled?: boolean; receipt?: string } = {},
): D1StatementLike {
  return db
    .prepare(
      `UPDATE review_attempt_handoffs
         SET settled_effects = (
               SELECT json_group_array(value) FROM (
                 SELECT value FROM json_each(COALESCE(settled_effects, '[]')) WHERE value <> 'check'
                 UNION
                 SELECT value FROM json_each(?) WHERE value <> 'check'
                 UNION
                 SELECT 'check' WHERE ${CHECK_REMOTE_OBSERVED_SQL}
               )
             ),
             settled_ms = CASE
               WHEN NOT EXISTS (
                 SELECT 1 FROM json_each(?) req
                  WHERE req.value NOT IN (
                    SELECT value FROM json_each(COALESCE(settled_effects, '[]')) WHERE value <> 'check'
                    UNION
                    SELECT value FROM json_each(?) WHERE value <> 'check'
                    UNION
                    SELECT 'check' WHERE ${CHECK_REMOTE_OBSERVED_SQL}
                  )
               ) THEN ?
               ELSE NULL
             END,
             cleanup_due_ms = CASE
               WHEN NOT EXISTS (
                 SELECT 1 FROM json_each(?) req
                  WHERE req.value NOT IN (
                    SELECT value FROM json_each(COALESCE(settled_effects, '[]')) WHERE value <> 'check'
                    UNION
                    SELECT value FROM json_each(?) WHERE value <> 'check'
                    UNION
                    SELECT 'check' WHERE ${CHECK_REMOTE_OBSERVED_SQL}
                  )
               ) THEN ?
               ELSE cleanup_due_ms
             END${options.receipt === undefined ? "" : ",\n             settlement_receipt = ?"}
        WHERE (${whereSql}) AND settled_ms IS NULL AND settlement_dead_letter IS NULL${options.returningSettled === true ? " RETURNING settled_ms, cleanup_due_ms" : ""}`,
    )
    .bind(
      JSON.stringify(landed),
      JSON.stringify(required),
      JSON.stringify(landed),
      nowMs,
      JSON.stringify(required),
      JSON.stringify(landed),
      nowMs,
      ...(options.receipt === undefined ? [] : [options.receipt]),
      ...whereBinds,
    );
}

/**
 * Mark that a settlement STARTED. Written before the settlement's effects, so
 * a settlement that never completes is distinguishable from an attempt that has
 * not failed yet — and therefore recoverable by the route's pass.
 */
export async function beginAttemptSettlement(db: D1Like, deliveryKey: string, nowMs: number): Promise<void> {
  await db.prepare(BEGIN_SETTLEMENT_SQL).bind(nowMs, deliveryKey).run();
}

const BEGIN_SETTLEMENT_SQL = `UPDATE review_attempt_handoffs SET settling_ms = COALESCE(settling_ms, ?)
  WHERE delivery_key = ? AND settled_ms IS NULL AND settlement_dead_letter IS NULL`;

/**
 * The settlement-start mark as a batchable statement. `changes() > 0` reads the
 * row count of the statement placed IMMEDIATELY before it in the same batch —
 * it must follow the guarded write whose match proves this pass owns the
 * settlement, so a pass that lost its terminal move never enters
 * `listIncompleteSettlements` claiming work it never began.
 */
export function beginAttemptSettlementStatement(
  db: D1Like,
  deliveryKey: string,
  nowMs: number,
): D1StatementLike {
  return db.prepare(`${BEGIN_SETTLEMENT_SQL} AND changes() > 0`).bind(nowMs, deliveryKey);
}

/**
 * The effects a settlement OWES for this delivery: its own durable failure row,
 * and the commit's abandoned-claim fact when the delivery names a commit. The
 * live settlement records `claim-stamp` with its KV `failed` claim; a replayer
 * records it as the delivery-scoped D1 abandonment and never touches the
 * head-wide key. The Check conclusion is not listed: a settlement only writes
 * the mark after its `terminalize` returned, so a Check that never concluded
 * leaves no mark at all (and the Check row's own lease hands it to the check
 * reconciler), while a concluded one is already recorded in the effects.
 */
export function settlementObligationsOf(payload: ReviewJobPayload, checkInvolved: boolean): SettlementEffect[] {
  return [
    "failure-row",
    ...(checkInvolved ? (["check"] as const) : []),
    ...(payload.head_sha ? (["claim-stamp"] as const) : []),
  ];
}

/** The Check identity the attempt froze on its launch row (`null` = no Check). */
export async function readAttemptCheckKey(
  db: D1Like,
  attemptId: string,
): Promise<{ key: string; generation: number } | null> {
  const row = await db
    .prepare(`SELECT attempt_key, attempt_generation FROM review_launches WHERE attempt_id = ?`)
    .bind(attemptId)
    .first<{ attempt_key: string | null; attempt_generation: number | null }>();
  if (row === null || row.attempt_key === null) return null;
  return { key: row.attempt_key, generation: row.attempt_generation ?? 0 };
}

/**
 * Settlements that STARTED and never completed, quiet long enough that a live
 * step is not racing this pass — and NOT permanently refused. Refused shapes are
 * excluded here so they can never take a bounded-batch slot ahead of healthy
 * work: a handoff whose landed effects carry `skip` belongs to the successor
 * outbox, and a launch row in `launched` (unknown paid state), `provisioned` or
 * `abandoned` never failed. A settlement whose attempt has NO launch row stays
 * eligible — it replays from the handoff's durable effects. The route re-checks
 * the same refusals before it writes, so a launch that changes between this
 * selection and that read is still refused without a stamp.
 *
 * An attempt that still OWNS a publication is refused too: its journal (or a
 * landed `publication` effect) means the publication lane holds the proof,
 * application and Check obligations, and a generic failure row would report a
 * review that may already be on the PR. The unreached case — a persisted
 * result that never staged anything and whose adoption did not fault into the
 * lane — keeps this lane, which is its only route.
 *
 * Bounded retry discipline (I-000709): rows the pass already attempted and could
 * not settle sort BEHIND rows not yet attempted (then by their last attempt
 * stamp, oldest first), so a handful of permanently faulting settlements cannot
 * consume the whole batch before newer work is reached — and none of them is
 * ever skipped: once every open row has been attempted, they take their turns
 * again oldest-stamp first. `delivery_key` breaks ties deterministically (every
 * stamp of one pass shares one clock value).
 */
export async function listIncompleteSettlements(
  db: D1Like,
  input: { settlingBeforeMs: number; limit: number },
): Promise<AttemptHandoff[]> {
  const rows = await db
    .prepare(
      `SELECT h.delivery_key, h.attempt_id, h.payload_json, h.state, h.deadline_ms, h.enqueued_ms, h.created_ms, h.settled_ms, h.settled_effects, h.settling_ms, h.settlement_dead_letter, h.settle_attempt_ms, h.workflow_input_key, h.workflow_input_json, h.adoption_next_attempt_ms, h.adoption_fence, h.cleanup_due_ms, h.foreign_publication_id
         FROM review_attempt_handoffs h
         LEFT JOIN review_launches l ON l.attempt_id = h.attempt_id
        WHERE h.settled_ms IS NULL AND h.settling_ms IS NOT NULL AND h.settling_ms <= ?
          AND h.settlement_dead_letter IS NULL
          AND (l.attempt_id IS NULL OR l.state IN ('failed', 'persisted'))
          AND NOT EXISTS (
            SELECT 1 FROM json_each(COALESCE(h.settled_effects, '[]')) WHERE value = 'skip'
          )
          AND ${noLandedPublicationSql("h")}
          AND ${ownJournalAntiJoinSql("h")}
          AND (${genericSnapshotSql("h")})
        ORDER BY (h.settle_attempt_ms IS NOT NULL), COALESCE(h.settle_attempt_ms, h.settling_ms), h.delivery_key
        LIMIT ?`,
    )
    .bind(input.settlingBeforeMs, input.limit)
    .all<HandoffRow>();
  return rows.results.map(toHandoff);
}

/**
 * Stamp that this pass TOOK the row for a settlement attempt — the fairness
 * mark behind `listIncompleteSettlements`' bounded retry order (I-000709).
 * The pass takes the row it ACCEPTED, and also a still-eligible row whose
 * deciding read faulted, so the fault yields to fresher work and is retried
 * after it instead of dropping the row; a refused row is never taken. Written
 * BEFORE the settlement work, so a row that faults (or is skipped)
 * still yields to unattempted rows on the next pass and takes its own next
 * turn after them. Rows settled in between are not re-stamped: the mark
 * describes an attempt the lane owes, and a settled row owes nothing.
 *
 * The take is also the route's write-boundary eligibility check (C-002): the
 * UPDATE re-evaluates the row's CURRENT shape — settled, named dead letter,
 * landed `skip`, launch state — so a row that became a refused shape after the
 * deciding read is not stamped and `false` tells the route to leave all its
 * effects unwritten.
 */
export async function recordSettlementAttempt(
  db: D1Like,
  deliveryKey: string,
  nowMs: number,
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET settle_attempt_ms = ?
        WHERE delivery_key = ? AND settling_ms IS NOT NULL AND ${REPLAY_ELIGIBLE_SQL}`,
    )
    .bind(nowMs, deliveryKey)
    .run();
  return written.meta.changes === 1;
}

/**
 * The persisted-but-unpublished crash window (I-000684): the attempt's paid
 * result is durable, its own hard stop has passed, and NOTHING was ever staged
 * for THIS attempt — so the publication lane (which only ever walks journal
 * rows) can never pick it up and no settlement ever started. The pass turns that
 * into the recorded terminal failure a failed review already gets, so the state
 * is visible and re-triggerable instead of a paid result hidden behind a queued
 * Check.
 *
 * `state = 'created'` keeps the instances that never got one in the re-enqueue
 * family's hands; `settling_ms IS NULL` keeps a settlement that already started
 * in `listIncompleteSettlements`. The journal anti-join is keyed FIRST on the
 * PRODUCER's own identity (`payload.admittedAttemptId`, else `payload.attemptId`
 * — the fields `collect` freezes into the staged payload), which is
 * head-independent: a headless delivery resolves its checkout head and stages
 * that body, and a resolved head that differs from the payload's is still this
 * attempt's publication. One row exists per scope/head/kind, so a PRIOR
 * generation's terminal `failed`/`degraded` journal must not suppress this
 * attempt's failure record. Rows written before the identity existed carry
 * neither field: those keep the old conservative scope/head rule (no migration
 * invents an identity), and a headless delivery can never match that arm. A
 * headless launch with NO journal of its own is recorded with the empty-head
 * convention and without a claim write.
 *
 * A row whose durable effects carry `failure-row` but NOT `claim-stamp` stays
 * selected: the missing effect is the delivery-scoped abandonment, which any
 * pass records once the record is durable (no ownership is granted, so there is
 * nothing a later pass could overwrite). Hiding it would strand exactly the
 * crash-window rows this lane exists to finish. The pass moves an accepted row
 * into `listIncompleteSettlements` with `settling_ms` before it writes effects,
 * so a row that keeps faulting yields to younger unpublished rows on the next
 * sweep instead of taking a slot here forever.
 */
export async function listUnpublishedLaunchSettlements(
  db: D1Like,
  input: { deadlineBeforeMs: number; limit: number },
): Promise<AttemptHandoff[]> {
  const rows = await db
    .prepare(
      `SELECT h.delivery_key, h.attempt_id, h.payload_json, h.state, h.deadline_ms,
              h.enqueued_ms, h.created_ms, h.settled_ms, h.settled_effects, h.settling_ms, h.settlement_dead_letter, h.settle_attempt_ms, h.workflow_input_key, h.workflow_input_json, h.adoption_next_attempt_ms, h.adoption_fence, h.cleanup_due_ms, h.foreign_publication_id
         FROM review_attempt_handoffs h
        WHERE ${unpublishedOwnershipSql("h", "?1")}
        ORDER BY h.deadline_ms, h.delivery_key
        LIMIT ?2`,
    )
    .bind(input.deadlineBeforeMs, input.limit)
    .all<HandoffRow>();
  return rows.results.map(toHandoff);
}

/**
 * The unpublished lane's ownership predicate — the ONE definition the selector
 * and the guarded transition below share. A row is the lane's only while
 * nothing else took it: still open and never started, `state = 'created'`, a
 * `persisted` launch, its frozen deadline passed, no landed `skip`, no named
 * dead letter and no journal of its own.
 *
 * Evaluating it INSIDE the transition's UPDATE is what keeps the promotion and
 * journal staging mutually exclusive: a journal staged after selection now
 * blocks the settlement start (and its failure diagnosis), while a settlement
 * start blocks that journal's INSERT at `stagePublication` (F-015).
 */
function unpublishedOwnershipSql(alias: string, nowBind: string): string {
  return `${alias}.settled_ms IS NULL AND ${alias}.settling_ms IS NULL
    AND ${alias}.state = 'created'
    AND ${alias}.settlement_dead_letter IS NULL
    AND EXISTS (SELECT 1 FROM review_launches l WHERE l.attempt_id = ${alias}.attempt_id AND l.state = 'persisted')
    AND ${alias}.deadline_ms IS NOT NULL AND ${alias}.deadline_ms <= ${nowBind}
    AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(${alias}.settled_effects, '[]')) WHERE value = 'skip')
    AND ${snapshotBackedSql(alias)}
    AND (${genericSnapshotSql(alias)})
    AND NOT EXISTS (
      SELECT 1 FROM review_publications p
       WHERE (
         -- OWNERSHIP FIRST, head-independent: a journal this attempt staged is
         -- its own body (a headless delivery's checkout head, or a resolved head
         -- that differs from the payload) and the publication lane owns it. The
         -- tenant scope leads so the expression index (0101) seeks by prefix and
         -- an unrelated tenant's history is never touched.
         p.app_id = json_extract(${alias}.payload_json, '$.botRef.appId')
         AND p.installation_id = json_extract(${alias}.payload_json, '$.installation_id')
         AND p.owner = json_extract(${alias}.payload_json, '$.owner')
         AND p.repo = json_extract(${alias}.payload_json, '$.repo')
         AND p.pr_number = json_extract(${alias}.payload_json, '$.pr_number')
         AND COALESCE(
           json_extract(p.payload_json, '$.admittedAttemptId'),
           json_extract(p.payload_json, '$.attemptId')
         ) = ${alias}.attempt_id
       )
       OR (
         -- Legacy rows carry no identity: keep the old conservative scope/head
         -- rule. A headless delivery has no head to match, so it never lands
         -- here (no migration invents an identity).
         COALESCE(
           json_extract(p.payload_json, '$.admittedAttemptId'),
           json_extract(p.payload_json, '$.attemptId')
         ) IS NULL
         AND json_extract(${alias}.payload_json, '$.head_sha') IS NOT NULL
         AND p.app_id = json_extract(${alias}.payload_json, '$.botRef.appId')
         AND p.installation_id = json_extract(${alias}.payload_json, '$.installation_id')
         AND p.owner = json_extract(${alias}.payload_json, '$.owner')
         AND p.repo = json_extract(${alias}.payload_json, '$.repo')
         AND p.pr_number = json_extract(${alias}.payload_json, '$.pr_number')
         AND p.head_sha = json_extract(${alias}.payload_json, '$.head_sha')
       )
    )`;
}

/**
 * Take an unpublished row into the FAIR incomplete lane: the settlement start
 * (`settling_ms`) and the fairness take (`settle_attempt_ms`) in ONE guarded
 * write, re-evaluating the selector's ownership at the write boundary. A row
 * that gained its own journal, a landed `skip`, or another owner's terminal
 * move after selection is neither stamped nor diagnosed: `false` means this
 * pass writes NOTHING for it — no failure row, no abandonment, no mark.
 */
export async function beginUnpublishedSettlement(
  db: D1Like,
  deliveryKey: string,
  nowMs: number,
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET settling_ms = ?1, settle_attempt_ms = ?1
        WHERE delivery_key = ?2 AND ${unpublishedOwnershipSql("review_attempt_handoffs", "?1")}`,
    )
    .bind(nowMs, deliveryKey)
    .run();
  return written.meta.changes === 1;
}

/**
 * The lost-reply observation window (I-000694): the paid exec was issued, its
 * reply never arrived, and the grace past the attempt's own deadline has now
 * elapsed. `settleAttemptFailure` leaves exactly this shape on purpose —
 * `launched` with no `result_outcome` and `containerStateUnknown: true`,
 * because a paid child may still be running — but nothing used to move the row
 * afterwards, so the attempt held capacity forever and its Check never
 * terminalized.
 *
 * `deadline_ms + window <= now` is the liveness proxy there is: the attempt's
 * hard stop is the instant its paid exec is killed, so a row whose deadline
 * passed longer than the grace ago has no live child left to protect. The row's
 * FROZEN `deadline_ms` is that instant and nothing else is: a `created_ms + cap`
 * synthesis would read a cap resolved in THIS pass, which either degrades to
 * the default while the row was admitted under a stored larger cap or shrinks
 * when an operator lowers the cap afterwards — both settle a live paid child
 * early. So an anchored row is settled from `deadline_ms` alone.
 *
 * The pre-column legacy set (`deadline_ms IS NULL`, written before migration
 * 0084) has no frozen anchor and no other lane reaches it: the incomplete-
 * settlement lane selects `settling_ms IS NOT NULL`, which a row that never
 * started a settlement cannot match. Its bound is the CAP's own validation
 * ceiling instead: an attempt's hard stop is `created_ms + cap` and `cap` can
 * never exceed `REVIEW_ATTEMPT_CAP_MAX_MS`, so the launched row cannot have a
 * live child later than `launched_at_ms + REVIEW_ATTEMPT_CAP_MAX_MS` (the
 * launch never precedes the create). That ceiling is a constant upper bound,
 * not a tunable read, so neither a degraded read nor a lowered cap can move it
 * earlier. A row with no `launched_at_ms` matches neither branch.
 *
 * Idempotence is the launch row itself: `recordReviewFailureStatement` moves
 * only a `launched` row, so a row that settled once — by this lane, or by the
 * live settlement that got as far as its failure row — is never selected again,
 * and a concurrent pass can never mint a second one. An anti-join on
 * `review_failures` cannot stand in for that: the record is written BEFORE the
 * row moves (it is what authorises the move), so a producer that died between
 * the two leaves exactly the shape the join would hide — a `launched` row with
 * no outcome and a durable failure record — holding its PR's slot forever with
 * nothing left to release it.
 *
 * `state = 'launched'` and `result_outcome IS NULL` are the shape that holds
 * capacity (`PAID_STATE_UNKNOWN` in `inflight-store`); once the settlement
 * moves the row to `failed` it stops matching both, so this pass is the ONE
 * mechanism that releases the hold — no second time bound is added there.
 */
export async function listLostReplyLaunchSettlements(
  db: D1Like,
  input: { deadlineBeforeMs: number; limit: number },
): Promise<AttemptHandoff[]> {
  const rows = await db
    .prepare(
      `SELECT h.delivery_key, h.attempt_id, h.payload_json, h.state, h.deadline_ms,
              h.enqueued_ms, h.created_ms, h.settled_ms, h.settled_effects, h.settling_ms, h.settlement_dead_letter, h.settle_attempt_ms, h.workflow_input_key, h.workflow_input_json, h.adoption_next_attempt_ms, h.adoption_fence, h.cleanup_due_ms, h.foreign_publication_id
         FROM review_attempt_handoffs h
         JOIN review_launches l ON l.attempt_id = h.attempt_id
        WHERE l.state = 'launched' AND l.result_outcome IS NULL
          AND (
            (h.deadline_ms IS NOT NULL AND h.deadline_ms <= ?1)
            OR (h.deadline_ms IS NULL AND l.launched_at_ms <= ?2)
          )
        ORDER BY h.deadline_ms, h.delivery_key
        LIMIT ?3`,
    )
    .bind(
      input.deadlineBeforeMs,
      input.deadlineBeforeMs - REVIEW_ATTEMPT_CAP_MAX_MS,
      input.limit,
    )
    .all<HandoffRow>();
  return rows.results.map(toHandoff);
}

/**
 * Handoffs whose create is not confirmed and whose last touch is old enough to
 * retry. `ambiguous` rows are included on purpose: the instance may exist, and
 * the replay is idempotent (create answers "already exists").
 */
export async function listHandoffsForRecovery(
  db: D1Like,
  input: { updatedBeforeMs: number; limit: number },
): Promise<AttemptHandoff[]> {
  const rows = await db
    .prepare(
      `SELECT delivery_key, attempt_id, payload_json, state, deadline_ms, enqueued_ms, created_ms, settled_ms, settled_effects, settling_ms, settlement_dead_letter, settle_attempt_ms, workflow_input_key, workflow_input_json, adoption_next_attempt_ms, adoption_fence, cleanup_due_ms, foreign_publication_id
         FROM review_attempt_handoffs
        WHERE state IN ('owed', 'ambiguous') AND updated_ms <= ?
        ORDER BY updated_ms
        LIMIT ?`,
    )
    .bind(input.updatedBeforeMs, input.limit)
    .all<HandoffRow>();
  return rows.results.map(toHandoff);
}

/**
 * Record the moved head's successor intent. Idempotent: one row per intent.
 * Returns the row's STORED payload — the winner's — because that is what
 * admission must be handed: a second caller that builds a different payload for
 * the same intent (another `successor_of`, another attach id) must not send its
 * own version beside the recorded one.
 */
export async function recordSuccessorIntent(
  db: D1Like,
  input: { dedupeKey: string; payload: ReviewJobPayload; nowMs: number },
): Promise<{ payload: ReviewJobPayload; generation: number }> {
  await db
    .prepare(
      `INSERT INTO review_successors (dedupe_key, payload_json, state, created_ms, generation)
       VALUES (?, ?, 'owed', ?, 0)
       ON CONFLICT (dedupe_key) DO NOTHING`,
    )
    .bind(input.dedupeKey, JSON.stringify(input.payload), input.nowMs)
    .run();
  const row = await db
    .prepare(`SELECT payload_json, generation FROM review_successors WHERE dedupe_key = ?`)
    .bind(input.dedupeKey)
    .first<{ payload_json: string; generation: number }>();
  if (row === null) {
    throw new Error(`review successor intent for ${input.dedupeKey} disappeared after its insert`);
  }
  return { payload: JSON.parse(row.payload_json) as ReviewJobPayload, generation: row.generation };
}

/** Successor intents still owed a queue send. */
export async function listOwedSuccessors(
  db: D1Like,
  limit: number,
): Promise<Array<{ dedupeKey: string; payload: ReviewJobPayload; generation: number }>> {
  const rows = await db
    .prepare(
      `SELECT dedupe_key, payload_json, generation FROM review_successors
        WHERE state = 'owed' ORDER BY created_ms LIMIT ?`,
    )
    .bind(limit)
    .all<{ dedupe_key: string; payload_json: string; generation: number }>();
  return rows.results.map((row) => ({
    dedupeKey: row.dedupe_key,
    payload: JSON.parse(row.payload_json) as ReviewJobPayload,
    generation: row.generation,
  }));
}

/**
 * The row's CURRENT generation. A sender that read the row earlier carries the
 * old number and must not deliver over a re-arm: this is the pre-send check.
 */
export async function successorGeneration(db: D1Like, dedupeKey: string): Promise<number | null> {
  const row = await db
    .prepare(`SELECT generation FROM review_successors WHERE dedupe_key = ?`)
    .bind(dedupeKey)
    .first<{ generation: number }>();
  return row?.generation ?? null;
}

/** Mark a successor delivered AFTER the queue accepted it. */
export async function markSuccessorDelivered(
  db: D1Like,
  dedupeKey: string,
  generation: number,
  nowMs: number,
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_successors SET state = 'delivered', delivered_ms = ?
        WHERE dedupe_key = ? AND generation = ? AND state = 'owed'`,
    )
    .bind(nowMs, dedupeKey, generation)
    .run();
  return written.meta.changes === 1;
}

/**
 * The outbox identity of a delivery the guard gave up on for good.
 */
export function guardDropDedupeKeyOf(payload: ReviewJobPayload): string {
  return JSON.stringify(["guard-drop", deliveryKeyOf(payload)]);
}

/**
 * Record — or RE-ARM — the owed retry for a dropped delivery. The upsert is
 * deliberate: once a delivery's first owed row has been delivered, a LATER
 * ladder of the same delivery that is dropped again must make that row owed
 * again. Without it the first re-delivery would consume the only chance and a
 * guard still held would lose the review for good — ack-and-forget by another
 * name. Each re-arm costs one full retry ladder, because only a drop reaches
 * this line.
 */
export async function recordGuardDropIntent(
  db: D1Like,
  input: { dedupeKey: string; payload: ReviewJobPayload; nowMs: number },
): Promise<{ payload: ReviewJobPayload; generation: number }> {
  await db
    .prepare(
      `INSERT INTO review_successors (dedupe_key, payload_json, state, created_ms, generation)
       VALUES (?, ?, 'owed', ?, 1)
       ON CONFLICT (dedupe_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         state = 'owed',
         delivered_ms = NULL,
         generation = review_successors.generation + 1`,
    )
    .bind(input.dedupeKey, JSON.stringify(input.payload), input.nowMs)
    .run();
  const row = await db
    .prepare(`SELECT payload_json, generation FROM review_successors WHERE dedupe_key = ?`)
    .bind(input.dedupeKey)
    .first<{ payload_json: string; generation: number }>();
  if (row === null) {
    throw new Error(`guard-drop record for ${input.dedupeKey} disappeared after its write`);
  }
  return { payload: JSON.parse(row.payload_json) as ReviewJobPayload, generation: row.generation };
}

/** One consumed comment claim whose delivery died before it recorded anything. */
export type CommentClaimRecovery = {
  installation_id: number;
  owner: string;
  repo: string;
  pr_number: number;
  comment_id: number;
  payload: ReviewJobPayload;
};

/**
 * Consumed comment claims that STILL CARRY their payload. The consumer clears
 * the payload once the delivery's handoff row exists (or once an ordinary
 * failure ends the delivery), so a row that keeps it is a delivery that died
 * between consuming the claim and writing the handoff — the one window the
 * claim row itself has to record.
 */
export async function listCommentClaimsForRecovery(
  db: D1Like,
  input: { consumedBeforeMs: number; limit: number },
): Promise<CommentClaimRecovery[]> {
  const rows = await db
    .prepare(
      `SELECT installation_id, owner, repo, pr_number, comment_id, payload_json
         FROM comment_trigger_claims
        WHERE state = 'consumed' AND payload_json IS NOT NULL AND consumed_ms <= ?
        ORDER BY consumed_ms
        LIMIT ?`,
    )
    .bind(input.consumedBeforeMs, input.limit)
    .all<{
      installation_id: number;
      owner: string;
      repo: string;
      pr_number: number;
      comment_id: number;
      payload_json: string;
    }>();
  return rows.results.map((row) => ({
    installation_id: row.installation_id,
    owner: row.owner,
    repo: row.repo,
    pr_number: row.pr_number,
    comment_id: row.comment_id,
    payload: JSON.parse(row.payload_json) as ReviewJobPayload,
  }));
}

/**
 * Hand one orphaned claim back to the queue. The conditional update IS the
 * hand-back: only one recovery pass can move the row out of `consumed`, so a
 * second pass sends nothing. The row goes back to `queued` (not to a new
 * state) so the re-delivery takes the ordinary claim path, and so a failed send
 * is retried by the existing comment outbox lane, which owns the attempt cap.
 */
export async function restoreCommentClaimForRecovery(
  db: D1Like,
  claim: CommentClaimRecovery,
  nowMs: number,
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE comment_trigger_claims
          SET state = 'queued', consumed_ms = NULL, queued_ms = ?
        WHERE installation_id = ? AND owner = ? AND repo = ? AND pr_number = ? AND comment_id = ?
          AND state = 'consumed' AND payload_json IS NOT NULL`,
    )
    .bind(nowMs, claim.installation_id, claim.owner, claim.repo, claim.pr_number, claim.comment_id)
    .run();
  return written.meta.changes === 1;
}

/**
 * Drop a comment claim's payload once the delivery no longer needs the claim
 * row to carry it: the handoff row now owns recovery, or an ordinary failure
 * ended the delivery (a comment review is re-run by posting a new comment).
 * Best-effort by contract — a fault only leaves the row recoverable.
 */
export async function clearCommentClaimPayload(db: D1Like, payload: ReviewJobPayload): Promise<void> {
  if (payload.comment_id === undefined) return;
  await db
    .prepare(
      `UPDATE comment_trigger_claims SET payload_json = NULL
        WHERE installation_id = ? AND owner = ? AND repo = ? AND pr_number = ? AND comment_id = ?
          AND state = 'consumed'`,
    )
    .bind(payload.installation_id, payload.owner, payload.repo, payload.pr_number, payload.comment_id)
    .run();
}

/**
 * Close a comment claim the halt settlement ended WITHOUT a review: the row
 * flips to 'consumed' and drops its payload, so the sweep's outbox scan (which
 * reads only 'queued' rows) and the orphaned-payload recovery pass (which
 * requires `payload_json`) both leave it alone — the mention cannot resend
 * itself into a platform that cannot run it, or replay on resume. The
 * tombstone stays the dedup proof: a redelivery of the same comment finds a
 * non-'queued' row and acks without running, and a mention that was never
 * claimed ('expired') is left as it is.
 */
export async function closeCommentClaim(db: D1Like, payload: ReviewJobPayload): Promise<void> {
  if (payload.comment_id === undefined) return;
  await db
    .prepare(
      `UPDATE comment_trigger_claims
          SET state = 'consumed', consumed_ms = COALESCE(consumed_ms, ?), payload_json = NULL
        WHERE installation_id = ? AND owner = ? AND repo = ? AND pr_number = ? AND comment_id = ?
          AND state IN ('queued', 'consumed')`,
    )
    .bind(Date.now(), payload.installation_id, payload.owner, payload.repo, payload.pr_number, payload.comment_id)
    .run();
}

/**
 * A journal that has ALREADY MOVED PAST the adoption lane. `prepared` is still
 * adoptable (the lane sends it under its own lease); `sending`, `unknown`,
 * `confirmed` and `applied` belong to publication/Check recovery, and a
 * terminal `failed`/`superseded` row means nothing is left to send. Selecting
 * any of those would re-enter a lane that can only report "held" forever.
 */
function adoptionJournalBlockedSql(alias: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM review_publications p
     WHERE p.app_id = json_extract(${alias}.payload_json, '$.botRef.appId')
       AND p.installation_id = json_extract(${alias}.payload_json, '$.installation_id')
       AND p.owner = json_extract(${alias}.payload_json, '$.owner')
       AND p.repo = json_extract(${alias}.payload_json, '$.repo')
       AND p.pr_number = json_extract(${alias}.payload_json, '$.pr_number')
       AND COALESCE(
         json_extract(p.payload_json, '$.admittedAttemptId'),
         json_extract(p.payload_json, '$.attemptId')
       ) = ${alias}.attempt_id
       AND p.phase IN ('sending', 'unknown', 'confirmed', 'applied')
    )`;
}

function frozenHeadSql(alias: string): string {
  return `COALESCE(json_extract(${alias}.payload_json, '$.reviewedHeadSha'),
                   NULLIF(json_extract(${alias}.payload_json, '$.head_sha'), ''),
                   (SELECT c.head_sha FROM review_launches l
                      JOIN review_checks c ON c.attempt_key = l.attempt_key AND c.generation = l.attempt_generation
                     WHERE l.attempt_id = ${alias}.attempt_id))`;
}

function foreignJournalBlocksSql(alias: string, headSql: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM review_publications unknown_fp
     WHERE unknown_fp.app_id = json_extract(${alias}.payload_json, '$.botRef.appId')
       AND unknown_fp.installation_id = json_extract(${alias}.payload_json, '$.installation_id')
       AND unknown_fp.owner = json_extract(${alias}.payload_json, '$.owner')
       AND unknown_fp.repo = json_extract(${alias}.payload_json, '$.repo')
       AND unknown_fp.pr_number = json_extract(${alias}.payload_json, '$.pr_number')
       AND unknown_fp.head_sha = ${headSql}
       AND unknown_fp.kind IN ('review', 'degraded')
       AND unknown_fp.phase NOT IN ('failed', 'superseded')
       AND NOT (unknown_fp.kind = 'degraded' AND unknown_fp.phase = 'applied')
       AND COALESCE(json_extract(unknown_fp.payload_json, '$.admittedAttemptId'),
                    json_extract(unknown_fp.payload_json, '$.attemptId')) <> ${alias}.attempt_id
  )`;
}

function adoptionExpirySql(alias: string, nowBind: string): string {
  return `(${hasStoredInputSql(alias)}
    AND EXISTS (SELECT 1 FROM review_launches el
                 WHERE el.attempt_id = ${alias}.attempt_id AND el.state = 'persisted')
    AND ${alias}.deadline_ms IS NOT NULL AND ${alias}.deadline_ms <= ${nowBind}
    AND NOT EXISTS (SELECT 1 FROM review_refusal_pending erp WHERE erp.attempt_id = ${alias}.attempt_id)
    AND (${alias}.foreign_publication_id IS NULL
         OR EXISTS (SELECT 1 FROM review_publications fp
                     WHERE fp.id = ${alias}.foreign_publication_id
                       AND fp.phase IN ('failed', 'superseded')))
    AND ${foreignJournalBlocksSql(alias, frozenHeadSql(alias))}
    AND NOT EXISTS (
      SELECT 1 FROM review_publications ep
       WHERE COALESCE(json_extract(ep.payload_json, '$.admittedAttemptId'),
                      json_extract(ep.payload_json, '$.attemptId')) = ${alias}.attempt_id
    ))`;
}

function failedJournalFinalizationSql(alias: string): string {
  return `EXISTS (
    SELECT 1 FROM review_publications p
     WHERE p.app_id = json_extract(${alias}.payload_json, '$.botRef.appId')
       AND p.installation_id = json_extract(${alias}.payload_json, '$.installation_id')
       AND p.owner = json_extract(${alias}.payload_json, '$.owner')
       AND p.repo = json_extract(${alias}.payload_json, '$.repo')
       AND p.pr_number = json_extract(${alias}.payload_json, '$.pr_number')
       AND COALESCE(
         json_extract(p.payload_json, '$.admittedAttemptId'),
         json_extract(p.payload_json, '$.attemptId')
       ) = ${alias}.attempt_id
       AND p.phase = 'failed'
  )`;
}

/**
 * Persisted attempts that own an adoption input and are due for the adoption
 * lane: quiet long enough, still open, no named dead letter, no landed
 * publication or skip, and a `persisted` launch. Fairness mirrors the settlement
 * lane: rows already attempted sort behind fresh ones, oldest first.
 */
export async function listAdoptionSettlements(
  db: D1Like,
  input: { dueBeforeMs: number; limit: number },
): Promise<AttemptHandoff[]> {
  const rows = await db
    .prepare(
      `SELECT h.delivery_key, h.attempt_id, h.payload_json, h.state, h.deadline_ms,
              h.enqueued_ms, h.created_ms, h.settled_ms, h.settled_effects, h.settling_ms,
              h.settlement_dead_letter, h.settle_attempt_ms, h.workflow_input_key, h.workflow_input_json, h.adoption_next_attempt_ms, h.adoption_fence, h.cleanup_due_ms, h.foreign_publication_id
         FROM review_attempt_handoffs h
        WHERE h.settled_ms IS NULL
          AND h.settlement_dead_letter IS NULL
          AND h.settle_attempt_ms IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM review_failures f
             WHERE f.id = h.attempt_id OR f.track_id = h.attempt_id
          )
          AND ${hasStoredInputSql("h")}
          AND h.adoption_next_attempt_ms IS NOT NULL
          AND h.adoption_next_attempt_ms <= ?1
          AND ((${adoptionOwnedSql("h")}
                AND ${foreignJournalBlocksSql("h", frozenHeadSql("h"))})
               OR ${failedJournalFinalizationSql("h")}
               OR ${adoptionExpirySql("h", "?1")})
          AND (NOT EXISTS (SELECT 1 FROM json_each(COALESCE(h.settled_effects, '[]'))
                           WHERE value IN ('skip', 'publication'))
               OR ${failedJournalFinalizationSql("h")})
          AND ${adoptionJournalBlockedSql("h")}
          AND ${adoptionFenceFreeSql("h", "adoption", "?3")}
        ORDER BY h.adoption_next_attempt_ms, h.delivery_key
        LIMIT ?2`,
    )
    .bind(input.dueBeforeMs, input.limit, input.dueBeforeMs)
    .all<HandoffRow>();
  return rows.results.map(toHandoff);
}

/**
 * Take the adoption due instant by compare-and-swap: exactly one host may work
 * a row per due value. `settle_attempt_ms` is deliberately untouched — that
 * column means generic settlement recovery and would withdraw the row from the
 * publication lane.
 */
export async function claimAdoption(
  db: D1Like,
  input: { attemptId: string; dueMs: number; nextAttemptMs: number; nowMs: number; headSha: string },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET adoption_next_attempt_ms = ?, adoption_fence = ?, updated_ms = ?
        WHERE attempt_id = ? AND adoption_next_attempt_ms = ?
          AND settled_ms IS NULL AND settlement_dead_letter IS NULL
          AND ((${adoptionOwnedSql("review_attempt_handoffs")}
                AND ${foreignJournalBlocksSql("review_attempt_handoffs", "?7")})
               OR ${failedJournalFinalizationSql("review_attempt_handoffs")}
               OR ${adoptionExpirySql("review_attempt_handoffs", "?6")})
          AND ${adoptionJournalBlockedSql("review_attempt_handoffs")}
          AND ${adoptionFenceFreeSql("review_attempt_handoffs", "adoption", "?6")}
          AND (NOT EXISTS (SELECT 1 FROM json_each(COALESCE(review_attempt_handoffs.settled_effects, '[]'))
                           WHERE value IN ('skip', 'publication'))
               OR ${failedJournalFinalizationSql("review_attempt_handoffs")})`,
    )
    .bind(
      input.nextAttemptMs,
      adoptionFenceJson("adoption", input.nextAttemptMs),
      input.nowMs,
      input.attemptId,
      input.dueMs,
      input.nowMs,
      input.headSha,
    )
    .run();
  return written.meta.changes === 1;
}

/** Re-arm the lane after a fault that leaves the result adoptable. */
export async function advanceAdoption(
  db: D1Like,
  input: { attemptId: string; dueMs: number; expectedNextAttemptMs: number; nowMs: number },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_attempt_handoffs SET adoption_next_attempt_ms = ?, updated_ms = ?
        WHERE attempt_id = ? AND adoption_next_attempt_ms = ?
          AND json_extract(adoption_fence, '$.owner') = 'adoption'
          AND json_extract(adoption_fence, '$.until') = ?
          AND settled_ms IS NULL AND settlement_dead_letter IS NULL
          AND ((${adoptionOwnedSql("review_attempt_handoffs")})
               OR ${failedJournalFinalizationSql("review_attempt_handoffs")}
               OR ${adoptionExpirySql("review_attempt_handoffs", "?4")})
          AND (NOT EXISTS (SELECT 1 FROM json_each(COALESCE(review_attempt_handoffs.settled_effects, '[]'))
                           WHERE value IN ('skip', 'publication'))
               OR ${failedJournalFinalizationSql("review_attempt_handoffs")})`,
    )
    .bind(
      input.dueMs,
      input.nowMs,
      input.attemptId,
      input.expectedNextAttemptMs,
      input.expectedNextAttemptMs,
    )
    .run();
  return written.meta.changes === 1;
}

/**
 * The adoption fence is free: absent, expired, or already held by the asking
 * owner. A LIVE Workflow's unexpired fence blocks the scheduled lane, and a
 * scheduled claim can never overwrite it.
 */
function adoptionFenceFreeSql(alias: string, owner: "adoption" | "live", bind: string): string {
  const ownerValue = owner === "adoption" ? "adoption" : "";
  return `(${alias}.adoption_fence IS NULL
    OR COALESCE(json_extract(${alias}.adoption_fence, '$.until'), 0) <= ${bind}
    ${ownerValue === "" ? "" : `OR json_extract(${alias}.adoption_fence, '$.owner') = '${ownerValue}'`})`;
}

/** The live owner's lease: its own post-runner reserve past the frozen deadline. */
export function adoptionFenceJson(owner: string, untilMs: number | null): string {
  return JSON.stringify(untilMs === null ? { owner } : { owner, until: untilMs });
}

/**
 * Take the adoption fence for THIS attempt (the live Workflow). Absent, expired
 * or already-own fences are acquirable; a scheduled owner blocks. `false` means
 * another host owns the lane right now.
 */
export async function acquireAdoptionFence(
  db: D1Like,
  input: { attemptId: string; owner: string; untilMs: number | null; nowMs: number },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_attempt_handoffs SET adoption_fence = ?, updated_ms = ?
        WHERE attempt_id = ?
          AND (adoption_fence IS NULL
               OR json_extract(adoption_fence, '$.owner') = ?
               OR COALESCE(json_extract(adoption_fence, '$.until'), 0) <= ?)`,
    )
    .bind(
      adoptionFenceJson(input.owner, input.untilMs),
      input.nowMs,
      input.attemptId,
      input.owner,
      input.nowMs,
    )
    .run();
  if (written.meta.changes === 1) return true;
  // No handoff row means no route record exists, so no scheduled lane can ever
  // address this attempt: the live host is the only possible owner.
  const row = await db
    .prepare(`SELECT 1 AS present FROM review_attempt_handoffs WHERE attempt_id = ?`)
    .bind(input.attemptId)
    .first<{ present: number }>();
  return row === null;
}

/** Clear the fence for its OWNER only: a successor's fence is never erased. */
export async function releaseAdoptionFence(
  db: D1Like,
  input: { attemptId: string; owner: string; nowMs: number },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE review_attempt_handoffs SET adoption_fence = NULL, updated_ms = ?
        WHERE attempt_id = ? AND json_extract(adoption_fence, '$.owner') = ?`,
    )
    .bind(input.nowMs, input.attemptId, input.owner)
    .run();
  return written.meta.changes === 1;
}

/**
 * The adoption-expiry WRITE guard: every fact the precheck read is re-proved
 * inside the INSERT. Losing it means another host now owns the row (a journal
 * appeared, a settlement effect landed, the fence moved), so the failure row
 * must not be written.
 *
 * A FAILED own journal does not block: it published no body, so this attempt's
 * terminal failure and cleanup are still its own to land. Any non-failed journal
 * (prepared/sending/unknown/confirmed/applied) keeps owning the outcome.
 */
function adoptionExpiryGuardSql(h: string, attemptBind: string, tokenBind: string): string {
  return `${h}.attempt_id = ${attemptBind}
    AND ${hasStoredInputSql(h)}
    AND ${h}.adoption_next_attempt_ms = ${tokenBind}
    AND json_extract(${h}.adoption_fence, '$.owner') = 'adoption'
    AND json_extract(${h}.adoption_fence, '$.until') = ${tokenBind}
    AND ${h}.settled_ms IS NULL AND ${h}.settlement_dead_letter IS NULL
    AND (${h}.foreign_publication_id IS NULL
         OR EXISTS (SELECT 1 FROM review_publications fp
                     WHERE fp.id = ${h}.foreign_publication_id
                       AND fp.phase IN ('failed', 'superseded')))
    AND NOT EXISTS (SELECT 1 FROM review_refusal_pending egp WHERE egp.attempt_id = ${h}.attempt_id)
    AND EXISTS (SELECT 1 FROM review_launches el
                 WHERE el.attempt_id = ${h}.attempt_id AND el.state = 'persisted')
    AND ${foreignJournalBlocksSql(h, frozenHeadSql(h))}
    AND NOT EXISTS (SELECT 1 FROM review_publications ep
                     WHERE COALESCE(json_extract(ep.payload_json, '$.admittedAttemptId'),
                                    json_extract(ep.payload_json, '$.attemptId')) = ${h}.attempt_id
                       AND ep.phase <> 'failed')
    AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(${h}.settled_effects, '[]'))
                     WHERE value IN ('skip', 'publication'))`;
}

/**
 * The expired adoption's ONE guarded batch: the failure row and the settle-once
 * mark, both re-proving the adoption shape at write time. `inserted` is the
 * receipt THIS pass created the row (`meta.changes === 1`); a pre-existing row
 * or an ON CONFLICT no-op is not proof that this pass landed anything.
 *
 * `launchFailed` lands the launch `launched`→`failed` transition in this SAME
 * batch. It follows the mark, not the INSERT: the mark's own `changes() = 1`
 * reads the INSERT, and the transition must not be the row count it reads. The
 * caller builds it with the same `changes() = 1` guard, so a losing INSERT (the
 * mark then changes nothing) transitions no launch.
 *
 * The usage writes ride on a per-call `settlement_receipt` this batch's guarded
 * mark writes: a pre-existing failure row (zero-change INSERT) or a stale claim
 * leaves the receipt unmatched, so neither DELETE nor UPSERT changes a row.
 */
export async function landAdoptionExpiryFailure(
  db: D1Like,
  input: {
    attemptId: string;
    failure: ReviewFailureInput;
    /** The exact due instant THIS host claimed: the claim's identity. */
    expectedNextAttemptMs: number;
    nowMs: number;
    launchFailed?: D1StatementLike;
    /** The attempt's attributable usage, landed only with the guarded INSERT. */
    usage?: ReviewTokenUsageWrite | null;
  },
): Promise<{ inserted: boolean; marked: boolean }> {
  const plan = await settlementPlan(db, { attemptId: input.attemptId, landed: ["failure-row"] });
  if (plan === null) return { inserted: false, marked: false };
  const receipt = `${input.attemptId}:${input.nowMs}:${crypto.randomUUID()}`;
  const guard = `EXISTS (SELECT 1 FROM review_attempt_handoffs h
     WHERE ${adoptionExpiryGuardSql("h", "?", "?")})`;
  const insert = settlementFailureRowStatement(db, input.failure, input.attemptId, {
    guard,
    // attempt bind + the claim token twice (next-due and fence-until).
    binds: [input.attemptId, input.expectedNextAttemptMs, input.expectedNextAttemptMs],
  });
  const mark = settlementStatement(
    db,
    // The mark follows the INSERT in the same batch, so `changes() = 1` is that
    // insert's own receipt: a zero-change/conflict insert can never mark.
    `attempt_id = ? AND changes() = 1 AND ${adoptionExpiryGuardSql("review_attempt_handoffs", "?", "?")}`,
    [
      input.attemptId,
      input.attemptId,
      input.expectedNextAttemptMs,
      input.expectedNextAttemptMs,
    ],
    plan.landed,
    plan.required,
    input.nowMs,
    { returningSettled: true, receipt },
  );
  // The start fact is what lets the generic lane FINISH an interrupted expiry
  // (the documented recovery exception); it is guarded by the same token.
  const started = db
    .prepare(
      `UPDATE review_attempt_handoffs SET settling_ms = COALESCE(settling_ms, ?)
        WHERE attempt_id = ? AND ${adoptionExpiryGuardSql("review_attempt_handoffs", "?", "?")}`,
    )
    .bind(
      input.nowMs,
      input.attemptId,
      input.attemptId,
      input.expectedNextAttemptMs,
      input.expectedNextAttemptMs,
    );
  const results = await db.batch([
    insert,
    mark,
    ...(input.launchFailed === undefined ? [] : [input.launchFailed]),
    ...(input.usage == null
      ? []
      : tokenUsageStatements(db, input.usage, {
          sql: "EXISTS (SELECT 1 FROM review_attempt_handoffs h WHERE h.attempt_id = ? AND h.settlement_receipt = ?)",
          binds: [input.attemptId, receipt],
        })),
    started,
  ]);
  // `marked` reads the mark's RETURNING row: D1's `meta.changes` also counts the
  // outbox row a trigger wrote (0167), so it can be 2 for this one-row update.
  const marked = results[1]?.results[0];
  return {
    inserted: (results[0]?.meta.changes ?? 0) === 1,
    marked: typeof marked === "object" && marked !== null && "settled_ms" in marked && marked.settled_ms != null,
  };
}

/** The current adoption fence, for a caller that must prove its own token. */
export async function readAdoptionFence(
  db: D1Like,
  attemptId: string,
): Promise<{ owner: string; untilMs: number | null } | null> {
  const row = await db
    .prepare(`SELECT adoption_fence FROM review_attempt_handoffs WHERE attempt_id = ?`)
    .bind(attemptId)
    .first<{ adoption_fence: string | null }>();
  if (row === null || row.adoption_fence === null) return null;
  try {
    const parsed = JSON.parse(row.adoption_fence) as { owner?: unknown; until?: unknown };
    return {
      owner: typeof parsed.owner === "string" ? parsed.owner : "",
      untilMs: typeof parsed.until === "number" ? parsed.until : null,
    };
  } catch {
    return { owner: "", untilMs: 0 };
  }
}
