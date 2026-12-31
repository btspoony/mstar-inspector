import type { D1Database, D1PreparedStatement, D1Result, KVNamespace, Queue } from "@cloudflare/workers-types";
import {
  FAILURE_SUMMARIES,
  isAutoRefundFailureCode,
  type FailureCode,
} from "../contracts/failure-codes";
import type { ReviewJobPayload } from "../contracts/review-job";
import type { createProcessDeps } from "./consumer";
import { getLostReplySettleMs, getReconcileSettings } from "../dashboard/runtime-config-store";
import { expireInflightStatement } from "../store/inflight-store";
import { attemptSandboxId, readReviewLaunch, recordReviewFailureStatement } from "./review-attempt";
import {
  adoptStoredResult,
  artifactMatchesAdmission,
  cleanupAttempt,
  createDiagnosticQueue,
  decodeWorkflowInput,
  enqueueDiagnostic,
  payloadIdentityFields,
  retireTerminalLaunchIfSafe,
  settleAttemptFailureResult,
  type AttemptRef,
  reviewExecutionSummaryOf,
  type CleanupRef,
  type PipelineEnv,
  type ProcessDeps,
} from "./review-attempt-execution";
import { readAttemptEventClock } from "./sandbox-observer";
import type { ConsumerLogFields, DiagnosticQueue } from "./review-attempt-execution";
import { settlementFailureRowStatement, type ReviewFailureInput } from "../store/failure-store";
import {
  backfillReviewInputs,
  readInputSweepCursor,
  releaseStaleChunkClaims,
  releaseStaleChunkDeletions,
  releaseStaleInputClaims,
  readWorkflowInput,
  reapReviewInputOrphans,
  releaseFinalInputs,
  writeInputSweepCursor,
} from "../store/review-input-store";

import {
  beginAttemptSettlementStatement,
  beginUnpublishedSettlement,
  canReplaySettlement,
  clearRefusalPendingStatement,
  clearRecheckDutyStatement,
  deadLetterSettlement,
  deliveryKeyOf,
  landFailureEffect,
  recordLandedEffectStatement,
  revokeUnsettledLaunchStatement,
  REPLAY_ELIGIBLE_FOR_ATTEMPT_SQL,
  REPLAY_ELIGIBLE_GUARD_SQL,
  SETTLEMENT_OPEN_FOR_ATTEMPT_SQL,
  recheckAttributionStatement,
  recheckDutyStatement,
  settlementRecordInsertStatement,
  listCommentClaimsForRecovery,
  listHandoffsForRecovery,
  listIncompleteSettlements,
  listLateObservedFailures,
  LOST_REPLY_FALLBACK_ERROR,
  LOST_REPLY_FALLBACK_ERROR_UNANCHORED,
  LOST_REPLY_FALLBACK_SHAPE,
  listLostReplyLaunchSettlements,
  readAttemptHandoffByAttempt,
  readRefusalPending,
  readRecheckAttribution,
  readRecheckDuty,
  recheckRowExists,
  listOwedSuccessors,
  listAdoptionSettlements,
  listSettledCleanups,
  listAppliedForeignLosers,
  claimSettlementCleanup,
  finishSettlementCleanupStatement,
  settleForeignPublicationLoser,
  claimAdoption,
  advanceAdoption,
  landAdoptionExpiryFailure,
  readInputAdmission,
  listUnpublishedLaunchSettlements,
  markSuccessorDelivered,
  recordSettlementAttempt,
  restoreCommentClaimForRecovery,
  settleAttemptIfDischarged,
  settlementAbandonmentStatement,
  successorGeneration,
  syncSettledFailureRow,
  touchAttemptHandoff,
  type AttemptHandoff,
  type AttemptObservation,
  type SettlementEffect,
} from "../store/review-route-store";
import type { D1Like, D1StatementLike } from "../store/types";
import { refundPlatformFaultExecution } from "../store/billing-refund";
import { appendAttemptEvents } from "../store/attempt-log-store";
import { EVENT_WRITE_WAIT_MS } from "../contracts/log-event";

/** A handoff is retried only after this quiet period (a live delivery is still trying). */
export const HANDOFF_RECOVERY_AFTER_MS = 5 * 60_000;
/** Rows per pass per family — the reconciler's own bound. */
export const ROUTE_RECOVERY_LIMIT = 25;
/** Objects per pass in the input-orphan sweep: one full R2 list page. */
const REVIEW_INPUT_REAP_LIMIT = 1_000;

/**
 * The observation the attempt holds RIGHT NOW — never the selector's copy: the
 * selector read the row before it decided to settle, and the live phase may have
 * recorded its cause since. A FAILED read throws on purpose: it is not evidence
 * that nothing was observed, so the attempt is skipped for this pass and its
 * lane selects it again (the next cron pass retries). A successful read returns
 * exactly what the row holds, `null` included.
 */
async function readObservedCause(
  env: ReviewRouteEnv,
  handoff: AttemptHandoff,
): Promise<AttemptObservation | null> {
  const row = await readAttemptHandoffByAttempt(env.DB, handoff.attemptId);
  return row?.observation ?? null;
}

const ATTEMPT_KEY_HEAD_INDEX = 5;

/**
 * The frozen Check identity's head — the LAST resort for a row whose own
 * reviewed-head record is missing (an attempt prepared before that record
 * existed). Admission can pin this identity to a commit the PR ledger already
 * knew while the checkout landed on a newer one, so it is never preferred over
 * the attempt's own record; `null` when it names no head at all, so the
 * dashboard's empty-head rule keeps its own case. A FAILED read throws, exactly
 * like `readObservedCause`: a row whose head cannot be read is not evidence that
 * it names none, so the lane retries.
 */
async function readFrozenIdentityHead(env: ReviewRouteEnv, attemptId: string): Promise<string | null> {
  const row = await env.DB.prepare(`SELECT attempt_key FROM review_launches WHERE attempt_id = ?`)
    .bind(attemptId)
    .first<{ attempt_key: string | null }>();
  if (row?.attempt_key == null) return null;
  let tuple: unknown;
  try {
    tuple = JSON.parse(row.attempt_key.split("#rerun:")[0] as string);
  } catch {
    return null;
  }
  if (!Array.isArray(tuple)) return null;
  const head = tuple[ATTEMPT_KEY_HEAD_INDEX];
  return typeof head === "string" && head !== "" ? head : null;
}

/**
 * Mechanism vocabulary a cause can carry, and the plain noun an author reads
 * instead. A closed list on purpose: whoever threw wrote the cause, and only
 * this row is author-visible. Anything absent stays — "GitHub" or "the diff" is
 * the author's own language. Plurals first so a plural never half-matches.
 */
const MECHANISM_TERMS: readonly (readonly [RegExp, string])[] = [
  [/\bdurable\s+objects\b/gi, "review service"],
  [/\bdurable\s+object\b/gi, "review service"],
  [/\bcontainer(s?)\b/gi, "review environment$1"],
  [/\bsandbox(es)?\b/gi, "review environment$1"],
  [/\bmarker(s?)\b/gi, "attempt setup$1"],
  [/\bexec(s?)\b/gi, "review step$1"],
  [/\bworkflow\s+instances?\b/gi, "review run"],
  [/\bworkflows?\b/gi, "review run"],
  [/\bchild\s+process(?:es)?\b/gi, "review step"],
  [/\b(?:\d+|thousands?)\s*ms\b/gi, "a short time"],
];

function authorFacingCause(observed: AttemptObservation): string {
  let cause = (observed.cause ?? "")
    .replace(/^[A-Za-z]*Error:\s*/, "")
    .replace(/\(\s*after\s+\d+\s*ms\s*\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  for (const [pattern, plain] of MECHANISM_TERMS) cause = cause.replace(pattern, plain);
  cause = cause.replace(/\s+([.,;:])/g, "$1").trim();
  if (cause === "") return "";
  cause = `${cause[0]!.toUpperCase()}${cause.slice(1)}`;
  return cause.length > 200 ? `${cause.slice(0, 197)}…` : cause;
}

/**
 * The `review_failures.message` sentence for a row: the code's own summary
 * ("what happened, was anything charged") and then the cause the phase actually
 * observed in author-facing words. The observation's composed text stays in
 * `error`, which is the operator's text — that is the whole split, so this
 * function grows no option, no policy read and no second dialect.
 *
 * No observation means no cause to name: the summary alone stands, which is the
 * pass's honest statement of what IT saw (a deadline that passed in silence).
 */
function authorFacingMessage(code: FailureCode, observed: AttemptObservation | null): string {
  const summary = FAILURE_SUMMARIES[code];
  if (observed === null) return summary;
  const cause = authorFacingCause(observed);
  return cause === "" ? summary : `${summary} ${cause}`;
}

/**
 * What this pass logs through `log.info`. One sink carries two shapes: the
 * PR-scoped lines a settlement or recheck replay names, and this pass's own
 * fault lines. A selector fault covers every selected row at once, so it names
 * no PR; a per-row sync fault names the attempt it left selected.
 */
export type ReviewRouteLogFields =
  | (ConsumerLogFields & { recheck_replayed?: boolean })
  | {
      event: "review_late_observation_selector_failed" | "review_late_observation_sync_failed";
      error_cause: string;
      attempt_id?: string;
    };

export type ReviewRouteEnv = {
  DB: D1Database;
  REVIEW_QUEUE: Queue<ReviewJobPayload>;
  IDEMPOTENCY_KV: KVNamespace;
  /**
   * The pass's log sink. The recheck accounting's attribution LINE is a durable
   * effect owned by whoever finishes the round, so a replay this pass performs
   * has to emit it too. Absent only in a caller that does not log.
   *
   * Declared as a method on purpose: the production sweep sink accepts
   * `Record<string, unknown>` while the consumer/test sink accepts the narrower
   * `ConsumerLogFields`, and method parameters are checked bivariantly — one
   * port serves both without casting at either call site.
   */
  log?: { info?(fields: ReviewRouteLogFields, msg: string): void };
  /**
   * The pipeline bindings the persisted-adoption lane builds its own deps from.
   * Absent in a caller that cannot pay or publish (tests of other lanes): the
   * adoption family then does nothing and leaves every row to the next host
   * that can.
   */
  pipeline?: PipelineEnv;
  /** The Check settlement factory, when the host has one. */
  checks?: ProcessDeps["checks"];
  /** Host-supplied deps overrides (the sandbox handle factory), when any. */
  overrides?: Parameters<typeof createProcessDeps>[2];
  /**
   * The scheduled invocation's lifetime hook: a diagnostic write that outlives
   * this pass still finishes. Never awaited on the lane.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** This pass's diagnostic queue; allocated per invocation, never per isolate. */
  eventQueue?: DiagnosticQueue;
};

/**
 * One cataloged reconciliation fact. The write runs inside the invocation's
 * tail, so fact order is write order; `appendAttemptEvents` never throws, so a
 * fault can never change what the pass settles.
 */
function emitRouteEvent(
  env: ReviewRouteEnv,
  event:
    | "reconcile_settlement_replayed"
    | "reconcile_lost_reply_settled"
    | "reconcile_lost_reply_deferred"
    | "reconcile_lost_reply_failed"
    | "reconcile_claim_restored"
    | "side_store_fault",
  attemptId: string | null,
  deliveryKey: string | null,
  data: Record<string, unknown>,
  errorCode: FailureCode | null = null,
): void {
  // The fact's time is fixed at submission, not when the writer reaches it.
  const submittedAt = Date.now();
  const settled = enqueueDiagnostic((env.eventQueue ??= createDiagnosticQueue()), async () => {
    try {
      // A known attempt shares the Workflow's logical clock: its persisted
      // floor outranks a frozen or lagging wall clock. A null identity keeps
      // submission time (there is no attempt clock to join).
      const floor =
        attemptId === null ? null : await readAttemptEventClock(env.DB, attemptId, deliveryKey);
      const tsMs = floor === null ? submittedAt : Math.max(submittedAt, floor + 1);
      await appendAttemptEvents(env.DB, [
        {
          source: "reconcile",
          event,
          attempt_id: attemptId,
          delivery_key: deliveryKey,
          workflow_instance: attemptId,
          ts_ms: tsMs,
          error_code: errorCode,
          data,
        },
      ]);
    } catch {
      // The diagnostic never changes the pass.
    }
  });
  env.waitUntil?.(settled);
}

/**
 * The head the row is attributed to: the reviewed head first, the delivery's own
 * head only as a fallback (the review that failed ran on whatever the checkout
 * landed on), and the frozen Check identity last — see
 * docs/specs/architecture/review-budget.md.
 */
async function settledHeadSha(env: ReviewRouteEnv, handoff: AttemptHandoff): Promise<string> {
  if (handoff.reviewedHeadSha !== null) return handoff.reviewedHeadSha;
  const carried = handoff.payload.head_sha;
  if (carried !== null && carried !== undefined && carried !== "") return carried;
  return (await readFrozenIdentityHead(env, handoff.attemptId)) ?? "";
}

async function settlementFailureInput(
  env: ReviewRouteEnv,
  handoff: AttemptHandoff,
  detail: string,
  failure: { code?: FailureCode },
): Promise<ReviewFailureInput> {
  const observed = await readObservedCause(env, handoff);
  const code = observed?.code ?? failure.code ?? "review.internal.unclassified";
  return {
    id: handoff.attemptId,
    target_id: handoff.payload.targetId,
    installation_id: handoff.payload.installation_id,
    owner: handoff.payload.owner,
    repo: handoff.payload.repo,
    pr_number: handoff.payload.pr_number,
    head_sha: await settledHeadSha(env, handoff),
    stage: "pipeline",
    code,
    trackId: handoff.attemptId,
    message: authorFacingMessage(code, observed),
    error: observed?.message ?? detail,
  };
}

/**
 * Land the effects a settlement owes that need no dead host's memory, then let the
 * ONE settlement rule decide completeness from durable facts
 * (docs/specs/architecture/review-budget.md).
 *
 * `failure.code` defaults to the unclassified crash-window code, and the handoff's
 * own `observation` WINS over it: that read happens HERE rather than from the
 * selector's snapshot, because a phase that records its cause between this pass's
 * selection and its insert must still be described. It is a GATE — a failed read
 * throws, the row is not written, and the lane retries.
 */
async function refundSettledPlatformFault(
  env: ReviewRouteEnv,
  attemptId: string,
  knownCode: FailureCode | string | null,
): Promise<void> {
  let code = knownCode;
  if (code === null) {
    const row = await env.DB
      .prepare(
        `SELECT error_code FROM review_failures
          WHERE id = ?1
             OR (track_id = ?1 AND stage NOT IN ('recheck', 'usage', 'rate-limit'))
          ORDER BY CASE
                     WHEN id = ?1 THEN 0
                     WHEN id = (?1 || ':parse') THEN 1
                     ELSE 2
                   END, rowid
          LIMIT 1`,
      )
      .bind(attemptId)
      .first<{ error_code: string | null }>();
    code = row?.error_code ?? null;
  }
  if (!isAutoRefundFailureCode(code)) return;
  await refundPlatformFaultExecution(env.DB as unknown as D1Like, { attemptId, failureCode: code });
}

async function landSettlementEffects(
  env: ReviewRouteEnv,
  handoff: AttemptHandoff,
  landed: Set<SettlementEffect>,
  detail: string,
  nowMs: number,
  failure: { code?: FailureCode } = {},
  /**
   * Whether THIS pass created the record, when the caller already landed it in
   * its own guarded batch. `null` means this call lands it (the publication and
   * incomplete lanes); `false` means the attempt's record already existed, so
   * nothing here may stamp the head.
   */
  created: boolean | null = null,
  /**
   * Whether every write here must re-evaluate the replayer's CURRENT
   * eligibility (the incomplete lane's replay). A row that became a refused
   * shape after the deciding read then lands neither the failure record nor the
   * settlement mark (C-002). Other lanes keep their own launch shapes.
   */
  replayEligible = false,
): Promise<boolean> {
  const finalizeRecheck = await ensureRecheckAccounting(env, handoff, nowMs, replayEligible);
  let owned = created === true;
  let recordedFailure: ReviewFailureInput | null = null;
  let recordedOwned = false;
  if (!landed.has("failure-row")) {
    recordedFailure = await settlementFailureInput(env, handoff, detail, failure);
    const recorded = await landFailureEffect(
      env.DB,
      {
        attemptId: handoff.attemptId,
        landed: [...landed],
        failure: recordedFailure,
        replayEligible,
      },
      nowMs,
    );
    // A refused batch proves nothing: the guard no longer matched, so neither
    // the record nor the mark was written. Stop HERE — adding `failure-row` to a
    // plan nothing landed would let a later mark or dead letter certify a
    // record that does not exist (F-005).
    if (!recorded.landed) return false;
    owned = recorded.owned;
    recordedOwned = recorded.owned;
    landed.add("failure-row");
  }
  await refundSettledPlatformFault(
    env,
    handoff.attemptId,
    recordedOwned ? (recordedFailure?.code ?? null) : null,
  );
  if (!landed.has("claim-stamp") && handoff.payload.head_sha) {
    // The delivery's OWN abandonment, never the head-wide claim key: KV has no
    // compare-and-set, so a delayed pass writing the shared key could overwrite a
    // newer delivery's `1` — or a completed `done` — for the same commit. This
    // fact is scoped to one delivery and grants no ownership a generation could
    // lose. The effect and the fact land in ONE batch, so no interruption can
    // record one without the other; a refused or faulted write stops the pass
    // before `claim-stamp` is certified, and the row stays owed.
    //
    // BOTH statements carry the SAME current lane authority, and the effect
    // additionally proves THIS delivery's fact exists: a row another owner
    // settled or dead-lettered after the deciding read then records neither the
    // fact nor the effect. A zero-change UPDATE rolls nothing back, so an insert
    // that matched a wider predicate would otherwise leave admission-visible
    // evidence for an attempt this pass refused (F-014).
    const laneGuard = replayEligible ? REPLAY_ELIGIBLE_FOR_ATTEMPT_SQL : SETTLEMENT_OPEN_FOR_ATTEMPT_SQL;
    const [, recorded] = await env.DB.batch([
      settlementAbandonmentStatement(
        env.DB,
        { deliveryKey: handoff.deliveryKey, attemptId: handoff.attemptId, replayEligible },
        nowMs,
      ),
      recordLandedEffectStatement(
        env.DB,
        handoff.attemptId,
        "claim-stamp",
        `${laneGuard} AND EXISTS (
           SELECT 1 FROM review_settlement_abandonments a
            WHERE a.delivery_key = ?3 AND a.attempt_id = ?1
         )`,
        [handoff.deliveryKey],
      ),
    ] as D1PreparedStatement[]);
    // A refused (or already-recorded-elsewhere) effect proves nothing HERE: the
    // settlement may not continue to the mark or the dead letter with
    // `claim-stamp` unmarked while the abandonment row exists.
    if ((recorded?.meta.changes ?? 0) !== 1) return false;
    landed.add("claim-stamp");
  }
  const settled = await settleAttemptIfDischarged(
    env.DB,
    { attemptId: handoff.attemptId, landed: [...landed], replayEligible },
    nowMs,
  );
  // A pass that could not land the record itself owns nothing here, and the one
  // effect it may never write is the head-wide claim stamp. Name that dead letter
  // so the row leaves the incomplete lane instead of taking a batch slot on every
  // pass for an effect no replay can own; any other missing effect keeps it
  // selected. The replayer's launch shape is this lane's guard only — the
  // lost-reply lane reaches the same write over the `launched` launch it released.
  // Only a settlement that actually landed clears its duties (before the dead
  // letter reads the row's completeness); a refused mark keeps them so the next
  // pass can retry with the same plan.
  if (settled) await finalizeRecheck?.();
  await deadLetterSettlement(env.DB, { attemptId: handoff.attemptId, landed: [...landed], owned, replayEligible }, nowMs);
  return settled;
}

/**
 * Bound a diagnostic read to the writer's wait: a slow store answers "not
 * settled" and never holds the pass's tail past its budget. The timer is
 * cleared on success and on rejection.
 */
async function withinDiagnosticBudget<T>(read: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { promise, resolve } = Promise.withResolvers<null>();
    timer = setTimeout(() => resolve(null), EVENT_WRITE_WAIT_MS);
    return await Promise.race([read, promise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The proof that an attempt actually settled, for the lost-reply FACT only.
 * It runs after the lane, on the invocation's event tail, bounded by the
 * writer's own wait: a slow or failing read answers "not settled" and never
 * delays or changes a settlement.
 */
function queueLostReplyProof(env: ReviewRouteEnv, handoff: AttemptHandoff): void {
  const submittedAt = Date.now();
  const settled = enqueueDiagnostic((env.eventQueue ??= createDiagnosticQueue()), async () => {
    try {
      const marked = await withinDiagnosticBudget(readAttemptHandoffByAttempt(env.DB, handoff.attemptId));
      if (marked === null || marked.settledMs == null) return;
      const floor = await readAttemptEventClock(env.DB, handoff.attemptId, handoff.deliveryKey);
      const tsMs = floor === null ? submittedAt : Math.max(submittedAt, floor + 1);
      await appendAttemptEvents(env.DB, [
        {
          source: "reconcile",
          event: "reconcile_lost_reply_settled",
          attempt_id: handoff.attemptId,
          delivery_key: handoff.deliveryKey,
          workflow_instance: handoff.attemptId,
          ts_ms: tsMs,
          error_code: "review.paid.reply_lost",
          data: { code: "review.paid.reply_lost" },
        },
      ]);
    } catch {
      // A proof read that faults is not evidence of settlement.
    }
  });
  env.waitUntil?.(settled);
}

/**
 * Finish a refused round's durable accounting that the dead host started: the
 * duty row (`review_recheck_duties`) says what is owed, and this pass — the named
 * owner of an incomplete settlement — writes what is missing. Idempotent: the row
 * is attempt+stage keyed, the attribution fact is keyed by attempt, and a delivery
 * that already emitted is not re-emitted once its fact exists.
 *
 * Every write here is `replayEligible`-guarded in the recovery lane: the pass
 * took the row, and a row that lost the replayer's shape must not gain a duty, a
 * `:recheck` row, an attribution fact or a discharge afterwards. The duty and
 * its row are one batch (so a crash cannot leave one without the other), and so
 * are the attribution fact and the two discharges (a discharge is only valid
 * once the fact is durable).
 *
 * The first batch's RESULT is then proven by reading the duty (and its owed
 * `${attemptId}:recheck` row) back: renewed eligibility is not evidence that a
 * guarded insert landed, so an unproven first phase stops the round before the
 * attribution is emitted or anything is discharged. The duty and marker survive
 * for a later sweep, which lands the real row.
 *
 * A fault leaves the duty open; the row stays on the incomplete list and the next
 * pass retries.
 */
async function ensureRecheckAccounting(
  env: ReviewRouteEnv,
  handoff: AttemptHandoff,
  nowMs: number,
  replayEligible: boolean,
): Promise<(() => Promise<void>) | null> {
  const refusalPending = await readRefusalPending(env.DB, handoff.attemptId);
  let duty = await readRecheckDuty(env.DB, handoff.attemptId);
  if (duty === null && !refusalPending) return null;
  const owed: D1StatementLike[] = [];
  if (duty === null) {
    // The marker is all that survived: register the duty FIRST (so the row and
    // the main failure row this pass writes can never exist without it), owing
    // the attribution alone — the row's content was never recorded.
    duty = {
      attemptId: handoff.attemptId,
      headSha: handoff.payload.head_sha ?? "",
      failureError: null,
      outcome: "absent",
    };
    owed.push(recheckDutyStatement(env.DB, duty, nowMs, replayEligible));
  }
  if (duty.failureError !== null && !(await recheckRowExists(env.DB, duty.attemptId))) {
    owed.push(
      settlementFailureRowStatement(
        env.DB,
        {
          target_id: handoff.payload.targetId,
          installation_id: handoff.payload.installation_id,
          owner: handoff.payload.owner,
          repo: handoff.payload.repo,
          pr_number: handoff.payload.pr_number,
          head_sha: duty.headSha,
          stage: "recheck",
          code: "review.recheck.unaccounted",
          trackId: handoff.attemptId,
          message: FAILURE_SUMMARIES["review.recheck.unaccounted"],
          error: duty.failureError,
        },
        `${duty.attemptId}:recheck`,
        replayEligible ? { guard: REPLAY_ELIGIBLE_GUARD_SQL, binds: [handoff.attemptId] } : undefined,
      ),
    );
  }
  if (owed.length > 0) await env.DB.batch(owed as D1PreparedStatement[]);
  // The proof: this pass may only certify what a read-back shows durable.
  const proven = await readRecheckDuty(env.DB, handoff.attemptId);
  if (proven === null) return null;
  if (proven.failureError !== null && !(await recheckRowExists(env.DB, proven.attemptId))) return null;
  const attribution = await readRecheckAttribution(env.DB, proven.attemptId);
  if (!attribution) {
    // At-least-once, like the live emission: log first, then the fact. A pass
    // with no sink cannot certify a line it never emitted, so the duty stays open.
    const sink = env.log?.info;
    if (sink === undefined) {
      throw new Error(`recheck attribution cannot be replayed for ${proven.attemptId}: no log sink`);
    }
    sink(
      {
        ...payloadIdentityFields(handoff.payload),
        attempt_id: proven.attemptId,
        head_sha: proven.headSha,
        recheck_outcome: proven.outcome,
        recheck_replayed: true,
      },
      "recheck round accounted — replayed by the route recovery pass",
    );
  }
  // The discharges re-check the attribution fact and the owed row inside their
  // DELETEs, so a row that lost eligibility between the batches keeps its duty
  // and marker for the next pass.
  //
  // ORDER MATTERS: the settlement plan READS these duties to decide what it still
  // owes. Clearing them before the final mark made the plan blind and let it
  // stamp a settlement whose recheck row it never saw. The caller therefore runs
  // this batch only AFTER a successful settle; a failed settle leaves both in
  // place for the next pass.
  // The ATTRIBUTION is part of what the settlement plan must see, so it lands
  // now; the clears wait for a successful settle (a refused mark keeps them).
  if (!attribution) {
    await env.DB.batch([
      recheckAttributionStatement(env.DB, proven.attemptId, nowMs, replayEligible),
    ] as D1PreparedStatement[]);
  }
  return async (): Promise<void> => {
    // `replayEligible=false`: the settle already proved eligibility, and its own
    // mark sets `settled_ms`, which the replay guard would now refuse.
    await env.DB.batch([
      clearRecheckDutyStatement(env.DB, proven.attemptId, false),
      clearRefusalPendingStatement(env.DB, proven.attemptId, false),
    ] as D1PreparedStatement[]);
  };
}

/**
 * The release batch's precondition, on the same `?1` (attempt) bind every
 * statement of that batch carries: the launch row still reads `launched` with no
 * outcome. The guarded insert and the landed fact AND it into their own guards,
 * so a race that terminalized the row another way (`persisted`, by a live
 * settlement writing its result) writes neither — the release would not have won
 * the row, and nothing may claim it did.
 */
const LAUNCH_STILL_LIVE_SQL = `EXISTS (SELECT 1 FROM review_launches l
  WHERE l.attempt_id = ?1 AND l.state = 'launched' AND l.result_outcome IS NULL)`;

/**
 * Settle a row whose paid reply was lost and whose grace past its own deadline has
 * elapsed. The revoke rides in front of the guarded move because its own
 * `state = 'launched'` predicate can only match there, and the settlement-start
 * mark trails the move so a crash before the failure record still leaves the row
 * inside `listIncompleteSettlements`' lane; from there the settlement is the
 * NEIGHBOURING one (`landSettlementEffects`), so the Check lane and the head-wide
 * claim behave as for every other settled failure
 * (docs/specs/architecture/review-budget.md).
 */
async function settleLostReplies(
  env: ReviewRouteEnv,
  windowMs: number,
  nowMs: number,
  log: Pick<NonNullable<ReviewRouteEnv["log"]>, "info"> | undefined,
): Promise<void> {
  let candidates: AttemptHandoff[] = [];
  try {
    candidates = await listLostReplyLaunchSettlements(env.DB, {
      deadlineBeforeMs: nowMs - windowMs,
      limit: ROUTE_RECOVERY_LIMIT,
    });
  } catch {
    return;
  }
  for (const handoff of candidates) {
    const detail =
      handoff.deadlineMs === null ? LOST_REPLY_FALLBACK_ERROR_UNANCHORED : LOST_REPLY_FALLBACK_ERROR;
    // The RELEASE is all this pass owes unconditionally. Revoking a row this pass
    // did not settle would retire the attempt, and a retired row can never be torn
    // down (`reviewAttemptSandbox` refuses it), so the container's stop proof would
    // be lost and the PR would stay held after its lease expired
    // (docs/specs/architecture/review-budget.md).
    let failure: ReviewFailureInput | null = null;
    try {
      failure = await settlementFailureInput(env, handoff, detail, { code: "review.paid.reply_lost" });
    } catch {
      failure = null;
    }
    const statements = [
      ...(failure === null
        ? []
        : [
            settlementRecordInsertStatement(env.DB, failure, handoff.attemptId, LAUNCH_STILL_LIVE_SQL),
            revokeUnsettledLaunchStatement(env.DB, handoff.attemptId, nowMs),
          ]),
      recordLandedEffectStatement(env.DB, handoff.attemptId, "failure-row", LAUNCH_STILL_LIVE_SQL),
      expireInflightStatement(
        env.DB,
        {
          installation_id: handoff.payload.installation_id,
          owner: handoff.payload.owner,
          repo: handoff.payload.repo,
          pr_number: handoff.payload.pr_number,
        },
        handoff.attemptId,
        nowMs,
        LAUNCH_STILL_LIVE_SQL,
      ),
      recordReviewFailureStatement(env.DB, handoff.attemptId, nowMs),
      beginAttemptSettlementStatement(env.DB, handoff.deliveryKey, nowMs),
    ];
    let moved: D1Result[];
    try {
      moved = await env.DB.batch(statements as D1PreparedStatement[]);
    } catch {
      continue;
    }
    if ((moved[moved.length - 2]?.meta.changes ?? 0) !== 1) continue;
    // ...composed, but never gating the release: a lost observation read is not
    // evidence that nothing was observed, so the release above stands, the record
    // waits for the next pass (the settlement start gave the incomplete lane
    // ownership of it), and nothing is settled from the selector's older snapshot.
    if (failure === null) {
      emitRouteEvent(
        env,
        "reconcile_lost_reply_deferred",
        handoff.attemptId,
        handoff.deliveryKey,
        { code: "review.paid.reply_lost" },
        "review.paid.reply_lost",
      );
      log?.info?.(
        { ...payloadIdentityFields(handoff.payload), attempt_id: handoff.attemptId, error_code: "review.paid.reply_lost" },
        `lost reply released past its attempt's hard-stop bound — its record could not be composed, so the settlement lane owes it`,
      );
      continue;
    }
    const owned = failure !== null && (moved[0]?.meta.changes ?? 0) === 1;
    const landed = new Set<SettlementEffect>(handoff.settledEffects ?? []);
    landed.add("failure-row");
    try {
      const settled = await landSettlementEffects(env, handoff, landed, detail, nowMs, { code: "review.paid.reply_lost" }, owned);
      // A refused failure row or claim stamp returns early; only the settled
      // result earns the fact, and its proof is read off the lane.
      if (settled) queueLostReplyProof(env, handoff);
      log?.info?.(
        { ...payloadIdentityFields(handoff.payload), attempt_id: handoff.attemptId, error_code: "review.paid.reply_lost" },
        owned
          ? `lost reply settled past its attempt's hard-stop bound — capacity released, the attempt is terminal`
          : `lost reply released past its attempt's hard-stop bound — its durable record already existed, so this pass wrote no second one, claimed nothing, and left the row to the stop proof`,
      );
    } catch (err) {
      const errorCause = err instanceof Error ? err.message : String(err);
      emitRouteEvent(
        env,
        "reconcile_lost_reply_failed",
        handoff.attemptId,
        handoff.deliveryKey,
        { code: "review.paid.reply_lost", detail: errorCause },
        "review.paid.reply_lost",
      );
      log?.info?.(
        {
          ...payloadIdentityFields(handoff.payload),
          attempt_id: handoff.attemptId,
          error_cause: errorCause,
        },
        "lost-reply settlement faulted after the attempt became terminal — the incomplete-settlement lane owes the rest",
      );
    }
  }
}


/**
 * Whether this pass must REFUSE a selected incomplete settlement. Decided before
 * any write — the fairness stamp included — because a refused row was not this
 * pass's attempt: mutating it would reorder a row someone else owns. The three
 * refusals keep their existing owners: a landed `skip` belongs to the successor
 * outbox; a `launched` launch with no outcome is an unknown paid state, and a
 * `provisioned` or `abandoned` launch never failed. The last is the lane
 * itself: a handoff row that no longer exists has nothing to plan. Every
 * decision includes the failure row the replay would land, and that alone
 * closes a lane, so the check is the handoff's existence and not a full effect
 * plan read (C-006). A settlement that started before any launch row existed is
 * NOT refused: it replays from the handoff's durable effects and the
 * attempt-keyed failure row, its Check obligation empty because no pair is
 * frozen.
 */
async function settlementRefusal(
  env: ReviewRouteEnv,
  handoff: AttemptHandoff,
  landed: ReadonlySet<SettlementEffect>,
): Promise<boolean> {
  if (landed.has("skip")) return true;
  const launch = await readReviewLaunch(env.DB, handoff.attemptId);
  if (launch !== null && launch.state !== "failed" && launch.state !== "persisted") return true;
  return !(await canReplaySettlement(env.DB, { attemptId: handoff.attemptId, landed: [...landed, "failure-row"] }));
}

/** The attempt's own journal phase, for an effect receipt (never a guess). */
async function attemptPublicationPhase(env: ReviewRouteEnv, attemptId: string): Promise<string | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT phase FROM review_publications
        WHERE COALESCE(json_extract(payload_json, '$.admittedAttemptId'),
                       json_extract(payload_json, '$.attemptId')) = ?
        ORDER BY created_ms DESC, id DESC LIMIT 1`,
    )
      .bind(attemptId)
      .first<{ phase: string }>();
    return row?.phase ?? null;
  } catch (err) {
    throw new Error(`the attempt's publication phase could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function readPublicationPhase(env: ReviewRouteEnv, publicationId: string): Promise<string | null> {
  const row = await env.DB.prepare(`SELECT phase FROM review_publications WHERE id = ?`)
    .bind(publicationId)
    .first<{ phase: string }>();
  return row?.phase ?? null;
}

/** The adoption lane's quiet period: the same window every other lane waits. */
const ADOPTION_RETRY_MS = HANDOFF_RECOVERY_AFTER_MS;

/**
 * The adoption lane's expiry for an artifact that no read can produce: a pointer
 * or object the store cannot answer, or a body that contradicts the recorded
 * digest. Only the attempt's FROZEN clock makes it terminal — a transient read
 * rejection never reaches here. The write is the ONE guarded adoption-expiry
 * batch, which re-proves the adoption shape and this host's claim token at write
 * time, and its failure identity comes from D1 (the handoff and the admission),
 * never from bytes nobody can verify. Teardown then belongs to the
 * settled-cleanup lane, which reads its identity from the same rows.
 */
async function settleUnusableAdoption(
  env: ReviewRouteEnv,
  handoff: AttemptHandoff,
  claimToken: number,
  nowMs: number,
  fault: string,
): Promise<void> {
  const failure = await settlementFailureInput(
    env,
    handoff,
    `the adoption input is unusable after the attempt's deadline (${fault})`,
    { code: "review.publish.deadline_spent" },
  );
  const landed = await landAdoptionExpiryFailure(env.DB, {
    attemptId: handoff.attemptId,
    failure,
    expectedNextAttemptMs: claimToken,
    nowMs,
  });
  // Only an existing settled record may refund; a lost guard writes nothing.
  await refundSettledPlatformFault(env, handoff.attemptId, null);
  emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
    lane: "adoption",
    landed: landed.inserted ? ["failure-row"] : [],
    reason: landed.inserted ? "artifact-unusable-expired" : "artifact-unusable-lost",
    fault,
  });
}

/**
 * The persisted-adoption family: a durable paid result whose Workflow instance
 * is gone is COLLECTED and PUBLISHED here, from the immutable snapshot its live
 * path wrote before the paid step. It never prepares, reviews or resolves a
 * runner config, so no paid work is replayed.
 *
 * Ownership is a compare-and-swap on `adoption_next_attempt_ms`; the generic
 * settlement stamp stays untouched, so the publication and Check lanes keep
 * their authority. A CAS loser does no work. A fault before any journal exists
 * re-arms the due time and keeps the result adoptable; at/after the attempt's
 * frozen deadline the lane settles through the existing failure classification
 * and cleanup, without extending the clock.
 */
async function adoptPersistedSettlements(env: ReviewRouteEnv, nowMs: number): Promise<void> {
  if (env.pipeline === undefined) return;
  let candidates: Awaited<ReturnType<typeof listAdoptionSettlements>>;
  try {
    candidates = await listAdoptionSettlements(env.DB, { dueBeforeMs: nowMs, limit: ROUTE_RECOVERY_LIMIT });
  } catch {
    return;
  }
  for (const handoff of candidates) {
    const dueMs = handoff.adoptionNextAttemptMs;
    if (dueMs === null || handoff.adoption === null) continue;
    // The claim's own due instant IS this host's identity for the whole pass:
    // staging, re-arming and the terminal write all carry it.
    const claimToken = nowMs + ADOPTION_RETRY_MS;
    try {
      const claimed = await claimAdoption(env.DB, {
        attemptId: handoff.attemptId,
        dueMs,
        nextAttemptMs: claimToken,
        nowMs,
        headSha: await settledHeadSha(env, handoff),
      });
      // A CAS loser does no adoption work: the winner owns this due instant.
      if (!claimed) continue;
      // The row names the object; only the object holds the bytes. A pointer
      // whose bytes cannot be produced is a fault, never an absence.
      const stored = await readWorkflowInput(env.pipeline.REVIEW_INPUT_BUCKET, env.DB, handoff.attemptId);
      if (stored.kind !== "ok") {
        // A fault is DEFINITE: no later pass can produce different bytes. At or
        // after the frozen deadline the attempt expires through the guarded
        // batch; inside the window it stays adoptable. A rejected read never
        // lands here — it throws into the outer catch, which re-arms this row.
        if (stored.kind === "fault" && handoff.deadlineMs !== null && nowMs >= handoff.deadlineMs) {
          await settleUnusableAdoption(env, handoff, claimToken, nowMs, stored.fault);
          continue;
        }
        emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
          lane: "adoption",
          landed: [],
          reason: "snapshot-invalid",
          fault: stored.kind === "fault" ? stored.fault : "absent",
        });
        continue;
      }
      const admission = await readInputAdmission(env.DB, handoff.attemptId);
      // A pointer's bytes are only input when they answer the recorded
      // decision. A row whose admission is unusable has just the store's own
      // digest, and a body that contradicts it is never decoded or published.
      if (admission === null && !stored.verified) {
        if (handoff.deadlineMs !== null && nowMs >= handoff.deadlineMs) {
          await settleUnusableAdoption(env, handoff, claimToken, nowMs, "digest-mismatch");
          continue;
        }
        emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
          lane: "adoption",
          landed: [],
          reason: "snapshot-invalid",
          fault: "digest-mismatch",
        });
        continue;
      }
      const snapshotJson = stored.json;
      const snapshot = decodeWorkflowInput(snapshotJson, {
        attemptId: handoff.attemptId,
        payload: handoff.payload,
        deadlineMs: handoff.deadlineMs,
        reviewedHeadSha: handoff.reviewedHeadSha,
      });
      if (snapshot === null) {
        // Fail closed: an unreadable or mismatched input is NEVER guessed. The
        // due time was already advanced, so the row retries quietly instead of
        // publishing something the snapshot does not name.
        emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
          lane: "adoption",
          landed: [],
          reason: "snapshot-invalid",
        });
        continue;
      }
      // Loaded lazily: the consumer graph reaches the sandbox binding, and the
      // route module must stay importable by every caller that does not adopt.
      const { createProcessDeps, hydrateAttemptHost } = await import("./consumer");
      const deps = createProcessDeps(
        env.pipeline,
        env.log as never,
        env.overrides ?? {},
        env.waitUntil === undefined ? undefined : { waitUntil: env.waitUntil },
      );
      if (env.checks !== undefined) deps.checks = env.checks;
      // Identity comes from the AUTHORITATIVE row, never from snapshot nesting:
      // the handoff payload names the delivery, and the attempt id is the
      // stored one. An unverifiable identity refuses (no side effects).
      const authoritative = { ...snapshot.ref, attemptId: handoff.attemptId, payload: handoff.payload };
      if (authoritative.inflight?.attemptId !== undefined && authoritative.inflight.attemptId !== handoff.attemptId) {
        emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
          lane: "adoption",
          landed: [],
          reason: "identity-mismatch",
        });
        continue;
      }
      const ref: AttemptRef = {
        ...authoritative,
        inflight: {
          key: {
            installation_id: handoff.payload.installation_id,
            owner: handoff.payload.owner,
            repo: handoff.payload.repo,
            pr_number: handoff.payload.pr_number,
            workspace_id: authoritative.inflight?.key.workspace_id ?? "default",
          },
          attemptId: handoff.attemptId,
          ttlSeconds: authoritative.inflight?.ttlSeconds ?? 900,
        },
      };
      if ((await hydrateAttemptHost(handoff.payload, deps)) === "paused") {
        await advanceAdoption(env.DB, {
          attemptId: handoff.attemptId,
          dueMs: nowMs + ADOPTION_RETRY_MS,
          expectedNextAttemptMs: claimToken,
          nowMs,
        });
        continue;
      }
      const journalPhase = await attemptPublicationPhase(env, handoff.attemptId);
      // Both adoption branches below MUST collect the artifact the admission
      // approved: a valid-JSON, same-attempt, same-head replacement is a store
      // fault, never a licence to publish different content. A mismatch still
      // reaches a TERMINAL resolution, and never from the replaced bytes: a
      // rejected journal parks operator-owned, an expired attempt settles its
      // failure on the admission's head, and only an attempt inside its window
      // re-arms.
      // A handoff written before the admission contract records no decision, so
      // there is nothing to verify: it keeps the pre-change adoption path. A
      // RECORDED admission must match the stored bytes exactly.
      if (admission !== null && !(await artifactMatchesAdmission(snapshotJson, admission, snapshot.prepared.headSha))) {
        const expired = handoff.deadlineMs !== null && nowMs >= handoff.deadlineMs;
        // A rejected journal is settlement-only at ANY point in the window: it
        // published no body, so this attempt's terminal failure is its own to
        // land (the expiry write guard admits it) — never fabricated from bytes
        // the admission did not approve, and never left ownerless.
        if (journalPhase === "failed" || expired) {
          if (handoff.foreignPublicationId !== null) {
            const winner = await readPublicationPhase(env, handoff.foreignPublicationId);
            if (winner === null || winner === "prepared" || winner === "sending" || winner === "unknown" || winner === "confirmed") {
              emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
                lane: "adoption",
                landed: [],
                reason: "foreign-publication-owns-outcome",
              });
              continue;
            }
          }
          // Any non-failed journal that appeared after the CAS owns the outcome;
          // a FAILED journal published no body, so this attempt's expiry stands.
          if (journalPhase !== null && journalPhase !== "failed") {
            emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
              lane: "adoption",
              landed: [],
              reason: "publication-appeared",
            });
            continue;
          }
          // The frozen clock has run out and the artifact cannot be trusted, so
          // the failure carries the ADMISSION's identity and NO prepared bytes.
          const failure = {
            class: "failure" as const,
            phase: "publish" as const,
            stage: "pipeline" as const,
            headSha: admission?.headSha ?? handoff.reviewedHeadSha ?? snapshot.prepared.headSha,
            runnerReturned: true,
            message: "the adoption input no longer matches its admitted artifact",
            code: "review.publish.deadline_spent" as const,
            sendAttemptPublicationId: null,
          };
          const settlement = await settleAttemptFailureResult(deps, ref, failure, null, {
            adoptPersisted: false,
            expiry: { expectedNextAttemptMs: claimToken },
          });
          const settledHandoff = await readAttemptHandoffByAttempt(env.DB, handoff.attemptId);
          if (settlement.failureRowInserted === true && settlement.outcome.kind === "ok" && settledHandoff?.settledMs != null) {
            await cleanupAttempt(deps, ref);
          }
          const mismatchedReason =
            journalPhase === "failed" && !expired ? "artifact-mismatch-failed-journal" : "artifact-mismatch-expired";
          emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
            lane: "adoption",
            landed: settlement.failureRowInserted === true ? ["failure-row"] : [],
            reason: settlement.failureRowInserted === true ? mismatchedReason : "artifact-mismatch-lost",
          });
          continue;
        }
        await advanceAdoption(env.DB, {
          attemptId: handoff.attemptId,
          dueMs: nowMs + ADOPTION_RETRY_MS,
          expectedNextAttemptMs: claimToken,
          nowMs,
        });
        emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
          lane: "adoption",
          landed: [],
          reason: "artifact-mismatch",
        });
        continue;
      }
      if (journalPhase === "failed") {
        // A selected rejected journal is settlement-only BEFORE and AFTER the
        // deadline. Never recollect, stage a degraded body or claim a new Check.
        const conclusion = await adoptStoredResult(deps, ref, snapshot.prepared, {
          adoptionToken: { owner: "adoption", untilMs: claimToken },
          finalizeOnly: true,
        });
        if (!conclusion.discharge.discharged) {
          if (conclusion.discharge.owner === "operator") {
            const parked = await deadLetterSettlement(env.DB, {
              attemptId: handoff.attemptId,
              landed: ["publication"],
              owned: true,
            }, nowMs);
            emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
              lane: "adoption",
              landed: ["publication"],
              reason: parked ?? "operator-review-required",
            });
            continue;
          }
          await advanceAdoption(env.DB, {
            attemptId: handoff.attemptId,
            dueMs: nowMs + ADOPTION_RETRY_MS,
            expectedNextAttemptMs: claimToken,
            nowMs,
          });
          continue;
        }
        const finalized = await readAttemptHandoffByAttempt(env.DB, handoff.attemptId);
        if (finalized?.settledMs != null) await cleanupAttempt(deps, ref);
        continue;
      }
      if (handoff.deadlineMs !== null && nowMs >= handoff.deadlineMs) {
        if (handoff.foreignPublicationId !== null) {
          const winner = await readPublicationPhase(env, handoff.foreignPublicationId);
          if (winner === null || winner === "prepared" || winner === "sending" || winner === "unknown" || winner === "confirmed") {
            emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
              lane: "adoption",
              landed: [],
              reason: "foreign-publication-owns-outcome",
            });
            continue;
          }
          // The winner is terminal (failed/superseded): it published no body.
          // This losing attempt may now finish its own deadline settlement.
        }
        // Any non-failed journal that appeared after the CAS owns the outcome:
        // a terminal settlement must not write failure effects over a publication.
        if (journalPhase !== null && journalPhase !== "failed") {
          emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
            lane: "adoption",
            landed: [],
            reason: "publication-appeared",
          });
          continue;
        }
        if (journalPhase !== null) continue;
        // The frozen clock has run out: the existing failure settlement owns the
        // attempt now. Nothing here extends the deadline or re-enters the paid
        // step.
        // An EXPLICIT, classifiable failure: a plain Error would classify as
        // null and silently leave the row owed with its due time advanced. The
        // closed `failure` class with a publish code is what the settlement can
        // record, conclude and clean up.
        const failure = {
          class: "failure" as const,
          phase: "publish" as const,
          stage: "pipeline" as const,
          headSha: snapshot.prepared.headSha,
          runnerReturned: true,
          message: "the adoption window closed before a publication journal existed",
          code: "review.publish.deadline_spent" as const,
          sendAttemptPublicationId: null,
        };
        const expired = await settleAttemptFailureResult(deps, ref, failure, reviewExecutionSummaryOf(snapshot.prepared), {
          adoptPersisted: false,
          prepared: snapshot.prepared,
          expiry: { expectedNextAttemptMs: claimToken },
        });
        // The insert receipt proves only the failure row. Cleanup belongs to the
        // final settlement: a deferred Check/claim keeps the attempt open.
        const expiredHandoff = await readAttemptHandoffByAttempt(env.DB, handoff.attemptId);
        if (expired.failureRowInserted === true && expired.outcome.kind === "ok" && expiredHandoff?.settledMs != null) {
          await cleanupAttempt(deps, ref);
        }
        // Only THIS pass's own insert is a receipt: a pre-existing row or an
        // ON CONFLICT no-op proves nothing.
        emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
          lane: "adoption",
          landed: expired.failureRowInserted === true ? ["failure-row"] : [],
          reason: expired.failureRowInserted === true ? "adoption-window-closed" : "adoption-window-lost",
        });
        continue;
      }
      const conclusion = await adoptStoredResult(deps, ref, snapshot.prepared, {
        adoptionToken: { owner: "adoption", untilMs: claimToken },
      });
      // Effects are only what a DURABLE receipt proves: an `ok`/unknown without
      // a confirmed journal staged nothing this pass, so it lands no effect.
      const adoptedJournalPhase = await attemptPublicationPhase(env, handoff.attemptId);
      const published = adoptedJournalPhase === "confirmed" || adoptedJournalPhase === "applied";
      emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
        lane: "adoption",
        landed: published && conclusion.outcome.kind !== "unknown" ? ["publication"] : [],
        reason: published ? "publication-confirmed" : conclusion.discharge.discharged ? "nothing-staged" : conclusion.discharge.reason,
      });
      if (conclusion.outcome.kind === "unknown" || !conclusion.discharge.discharged) {
        // Still adoptable or owed: keep it under its own due time.
        await advanceAdoption(env.DB, {
          attemptId: handoff.attemptId,
          dueMs: nowMs + ADOPTION_RETRY_MS,
          expectedNextAttemptMs: claimToken,
          nowMs,
        });
        continue;
      }
      const adoptedHandoff = await readAttemptHandoffByAttempt(env.DB, handoff.attemptId);
      if (adoptedHandoff?.settledMs == null) continue;
      await cleanupAttempt(deps, ref);
    } catch {
      // A transient fault is never a terminal decision: the result stays
      // adoptable and the next pass retries it.
      await advanceAdoption(env.DB, {
        attemptId: handoff.attemptId,
        dueMs: nowMs + ADOPTION_RETRY_MS,
        expectedNextAttemptMs: claimToken,
        nowMs,
      }).catch(() => undefined);
    }
  }
}

/**
 * Deliver what the route owes. Per-row faults are isolated: one bad row never
 * stops the pass, and the row stays owed for the next one.
 */
async function settleAppliedForeignLosers(env: ReviewRouteEnv, nowMs: number): Promise<void> {
  for (const handoff of await listAppliedForeignLosers(env.DB, ROUTE_RECOVERY_LIMIT)) {
    try {
      const winnerId = handoff.appliedPublicationId;
      const settled = await settleForeignPublicationLoser(env.DB, {
        attemptId: handoff.attemptId,
        deliveryKey: handoff.deliveryKey,
        publicationId: winnerId,
        nowMs,
      });
      if (!settled) continue;
      emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
        lane: "adoption",
        landed: ["skip"],
        reason: "foreign-publication-applied",
      });
    } catch {
      // The open pin remains selectable until the guarded skip lands.
    }
  }
}

/**
 * The teardown identity a settled row still carries when its adoption snapshot
 * was never written (an attempt settled after a prepare-phase failure, say).
 * The authoritative handoff payload names the PR, its admission row and the
 * attempt; the snapshot's extra fields are paid-step state cleanup never reads.
 * An incomplete payload is not guessed: null keeps the cleanup lease due so a
 * later pass retries, and teardown never runs on an identity nobody proved.
 */
function cleanupIdentityOf(handoff: AttemptHandoff): CleanupRef | null {
  const { payload, attemptId } = handoff;
  if (attemptId === "") return null;
  if (typeof payload.installation_id !== "number" || typeof payload.pr_number !== "number") return null;
  if (typeof payload.owner !== "string" || payload.owner === "") return null;
  if (typeof payload.repo !== "string" || payload.repo === "") return null;
  return {
    attemptId,
    payload,
    inflight: {
      key: {
        installation_id: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        pr_number: payload.pr_number,
        // Scopes acquisition only; the release matches the PR tuple and the
        // attempt id.
        workspace_id: "default",
      },
      attemptId,
      ttlSeconds: 900,
    },
  };
}

async function cleanupSettledAttempts(env: ReviewRouteEnv, nowMs: number): Promise<void> {
  for (const handoff of await listSettledCleanups(env.DB, { dueBeforeMs: nowMs, limit: ROUTE_RECOVERY_LIMIT })) {
    try {
      const dueMs = handoff.cleanupDueMs;
      if (dueMs === null) continue;
      const nextAttemptMs = nowMs + HANDOFF_RECOVERY_AFTER_MS;
      if (!(await claimSettlementCleanup(env.DB, { attemptId: handoff.attemptId, dueMs, nextAttemptMs, nowMs }))) continue;
      // Lazy: keep the sandbox binding out of callers that only reconcile rows.
      const { createProcessDeps } = await import("./consumer");
      if (env.pipeline === undefined) continue;
      const deps = createProcessDeps(
        env.pipeline,
        env.log as never,
        env.overrides ?? {},
        env.waitUntil === undefined ? undefined : { waitUntil: env.waitUntil },
      );
      if (env.checks !== undefined) deps.checks = env.checks;
      const finalizeRecheck = await ensureRecheckAccounting(env, handoff, nowMs, false);
      if (finalizeRecheck !== null) await finalizeRecheck();
      // A snapshot-less row still has an authoritative teardown identity; a row
      // whose stored snapshot does not decode is never guessed.
      let ref: CleanupRef | null = null;
      if (handoff.adoption === null) {
        ref = cleanupIdentityOf(handoff);
      } else {
        const stored = await readWorkflowInput(env.pipeline.REVIEW_INPUT_BUCKET, env.DB, handoff.attemptId);
        const decoded = stored.kind === "ok" && stored.verified
          ? decodeWorkflowInput(stored.json, {
              attemptId: handoff.attemptId,
              payload: handoff.payload,
              deadlineMs: handoff.deadlineMs,
              reviewedHeadSha: handoff.reviewedHeadSha,
            })
          : null;
        // Released between the selection and this read: the payload's own
        // identity still tears the attempt down. Bytes that exist but do not
        // decode are never guessed.
        ref =
          decoded === null
            ? (stored.kind === "absent" ? cleanupIdentityOf(handoff) : null)
            : {
                ...decoded.ref,
                attemptId: handoff.attemptId,
                payload: handoff.payload,
                inflight: {
                  key: {
                    installation_id: handoff.payload.installation_id,
                    owner: handoff.payload.owner,
                    repo: handoff.payload.repo,
                    pr_number: handoff.payload.pr_number,
                    workspace_id: decoded.ref.inflight?.key.workspace_id ?? "default",
                  },
                  attemptId: handoff.attemptId,
                  ttlSeconds: decoded.ref.inflight?.ttlSeconds ?? 900,
                },
              };
      }
      // No identity, no teardown: the due instant stays durable.
      if (ref === null) continue;
      const cleaned = await cleanupAttempt(deps, ref, { headSha: handoff.reviewedHeadSha, settledCleanup: true });
      // An unproven teardown KEEPS the lease: the next pass retries it.
      if (!cleaned.released) continue;
      const finished = await env.DB.batch([
        clearRecheckDutyStatement(env.DB, handoff.attemptId, false),
        clearRefusalPendingStatement(env.DB, handoff.attemptId, false),
        finishSettlementCleanupStatement(env.DB, { attemptId: handoff.attemptId, expectedDueMs: nextAttemptMs, nowMs }),
      ] as D1PreparedStatement[]);
      if ((finished[2]?.meta.changes ?? 0) !== 1) {
        emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
          lane: "incomplete",
          landed: [],
          reason: "accounting-still-owed",
        });
      }
      // The batch clears refusal/recheck duties and finishes the settlement
      // cleanup; a terminal launch held by a duty retires now, without a
      // second teardown event.
      const retirementFields = {
        ...payloadIdentityFields(handoff.payload),
        attempt_id: handoff.attemptId,
        sandbox_id: attemptSandboxId(handoff.attemptId),
      };
      try {
        await retireTerminalLaunchIfSafe(env.DB, handoff.attemptId, {
          fields: retirementFields,
          warn: (logFields, message) => deps.log.warn(logFields, message),
        });
      } catch (err) {
        deps.log.warn(
          retirementFields,
          `launch retirement failed after settled cleanup (the retention sweep retries the purge): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    } catch {
      // The due instant remains durable; a later pass retries teardown.
    }
  }
}

/**
 * Keep the input byte store honest, in three bounded steps.
 *
 * 1. RELEASE: every FINAL row (settled, or dead-lettered) that still names input
 *    is released here until it succeeds. This is the durable duty, not a lane's
 *    side effect: a failed R2 delete, a corrupt body the cleanup lane refused to
 *    decode, and a dead letter are all retried on the next pass. Keyset paging
 *    from a persisted cursor keeps a stuck batch of 25 from starving the rows
 *    behind it.
 * 2. BACKFILL: a row written before the object store existed still holds its
 *    exact bytes inline. Promoting it (object put, then a pointer CAS that
 *    clears the inline value) is the cutover that lets a later release drop the
 *    column; until then, reads fall back to those bytes. A row whose settlement
 *    is already final has its inline bytes reclaimed instead.
 * 3. REAP: an object no row points at AND no publication claims is an orphan — a
 *    writer that died before recording its pointer, a conflict's losing bytes, or
 *    a promotion that lost its CAS to a settlement — and is deleted once it is
 *    past the platform's retention window. A claim outlives a failed publication
 *    for exactly that window, so an object a writer may still point at is never
 *    selected. One list page per pass, resuming where the last pass stopped, so a
 *    page full of retained objects cannot hide the pages behind it.
 */
async function maintainStoredReviewInputs(env: ReviewRouteEnv, nowMs: number): Promise<void> {
  const bucket = env.pipeline?.REVIEW_INPUT_BUCKET;
  if (bucket === undefined) return;
  try {
    const pass = await releaseFinalInputs(bucket, env.DB, {
      limit: ROUTE_RECOVERY_LIMIT,
      after: await readInputSweepCursor(env.DB, "release"),
    });
    await writeInputSweepCursor(env.DB, "release", pass.next);
  } catch {
    // The rows stay due; the next pass retries them, cursor unchanged.
  }
  let retentionMs: number;
  let degraded: boolean;
  try {
    const read = await getReconcileSettings(env.DB as never);
    retentionMs = read.values.artifactsOrphanRetentionMs;
    degraded = read.issue !== null;
  } catch {
    // No policy read, no sweep or promotion this pass: neither may invent one.
    return;
  }
  // A degraded read (a failed query, or a row off the shared vocabulary) answers
  // the DEFAULT window, which is shorter than a configured one: it must never
  // authorize an early deletion. Every policy-dependent lane waits for the next
  // trustworthy read; the release above is row-finality-driven and stays.
  if (degraded) return;
  try {
    await backfillReviewInputs(bucket, env.DB, { limit: REVIEW_INPUT_REAP_LIMIT, retentionMs });
  } catch {
    // A fault leaves every legacy row readable from its own bytes.
  }
  try {
    // A claim whose publication never finalized ages out with the same window;
    // only then can its object be swept.
    const pass = await releaseStaleInputClaims(env.DB, {
      createdBeforeMs: nowMs - retentionMs,
      limit: ROUTE_RECOVERY_LIMIT,
      after: await readInputSweepCursor(env.DB, "claim-retirement"),
    });
    await writeInputSweepCursor(env.DB, "claim-retirement", pass.next);
  } catch {
    // A fault leaves the claims (and their objects) fenced for the next pass.
  }
  // Chunk publication claims cover only the publication window; once it is
  // past, the manifest reference rows are the authority. Deletion locks left by
  // a failed R2 delete retire here so a later pass can retry.
  try {
    await releaseStaleChunkClaims(env.DB, {
      createdBeforeMs: nowMs - retentionMs,
      limit: ROUTE_RECOVERY_LIMIT,
    });
  } catch {
    // A fault leaves the claims for the next pass.
  }
  try {
    await releaseStaleChunkDeletions(env.DB, { createdBeforeMs: nowMs - retentionMs });
  } catch {
    // A stuck lock keeps its chunk fenced until a later pass retires it.
  }
  for (const lane of ["orphan", "orphan-manifests", "orphan-chunks"] as const) {
    try {
      const pass = await reapReviewInputOrphans(bucket, env.DB, {
        lane,
        uploadedBeforeMs: nowMs - retentionMs,
        limit: REVIEW_INPUT_REAP_LIMIT,
        after: await readInputSweepCursor(env.DB, lane),
      });
      await writeInputSweepCursor(env.DB, lane, pass.next);
    } catch {
      // A fault leaves the object and the cursor for the next pass.
    }
  }
}

export async function reconcileReviewRoute(env: ReviewRouteEnv, nowMs = Date.now()): Promise<void> {
  env.eventQueue = createDiagnosticQueue();
  const queue = env.REVIEW_QUEUE;
  for (const successor of await listOwedSuccessors(env.DB, ROUTE_RECOVERY_LIMIT)) {
    try {
      if ((await successorGeneration(env.DB, successor.dedupeKey)) !== successor.generation) continue;
      await queue.send(successor.payload);
      await markSuccessorDelivered(env.DB, successor.dedupeKey, successor.generation, nowMs);
    } catch {
    }
  }
  for (const handoff of await listHandoffsForRecovery(env.DB, {
    updatedBeforeMs: nowMs - HANDOFF_RECOVERY_AFTER_MS,
    limit: ROUTE_RECOVERY_LIMIT,
  })) {
    try {
      await queue.send(handoff.payload);
      await touchAttemptHandoff(env.DB, handoff.deliveryKey, nowMs);
    } catch {
    }
  }
  await settleAppliedForeignLosers(env, nowMs);
  await cleanupSettledAttempts(env, nowMs);
  await maintainStoredReviewInputs(env, nowMs);
  await adoptPersistedSettlements(env, nowMs);
  for (const handoff of await listIncompleteSettlements(env.DB, {
    settlingBeforeMs: nowMs - HANDOFF_RECOVERY_AFTER_MS,
    limit: ROUTE_RECOVERY_LIMIT,
  })) {
    try {
      const landed = new Set<SettlementEffect>(handoff.settledEffects ?? []);
      // Every refusal is decided BEFORE the fairness stamp: a refused row was not
      // attempted, so it must not be mutated — its bounded-retry order included.
      // A read fault while deciding is NOT a refusal: the row was this pass's
      // attempt, so it spends the stamp and retries behind fresher work (I-000709).
      let decision: "refuse" | "fault" | "accept";
      try {
        decision = (await settlementRefusal(env, handoff, landed)) ? "refuse" : "accept";
      } catch {
        decision = "fault";
      }
      if (decision === "refuse") continue;
      // Accepted, or a deciding read faulted: TAKE the row with the same
      // eligibility re-evaluated inside the write (launch state, landed
      // `skip`, settled and dead-letter facts included), so a row that became
      // a refused shape after the deciding read is not stamped and lands
      // nothing. The mark is written BEFORE the settlement work, so a row that
      // faults still yields to rows not yet attempted on the next pass — and
      // is retried after them, never dropped
      // (docs/specs/architecture/review-budget.md, "What replays an incomplete
      // settlement").
      if (!(await recordSettlementAttempt(env.DB, handoff.deliveryKey, nowMs))) continue;
      if (decision === "fault") continue;
      const completed = await landSettlementEffects(
        env,
        handoff,
        landed,
        `settlement replay: the attempt's settlement did not finish (landed: ${
          landed.size === 0 ? "nothing" : [...landed].join(", ")
        }); the route's recovery pass recorded this failure in the attempt's settlement record`,
        nowMs,
        {},
        null,
        true,
      );
      if (completed) {
        const completedHandoff = await readAttemptHandoffByAttempt(env.DB, handoff.attemptId);
        if (completedHandoff?.settledMs != null && completedHandoff.adoption !== null && env.pipeline !== undefined) {
          // Lazy: importing consumer here would pull the sandbox binding into
          // every reconciliation caller before it is needed.
          const { createProcessDeps } = await import("./consumer");
          const deps = createProcessDeps(
            env.pipeline,
            env.log as never,
            env.overrides ?? {},
            env.waitUntil === undefined ? undefined : { waitUntil: env.waitUntil },
          );
          if (env.checks !== undefined) deps.checks = env.checks;
          const headSha = await settledHeadSha(env, completedHandoff);
          const stored = await readWorkflowInput(env.pipeline.REVIEW_INPUT_BUCKET, env.DB, completedHandoff.attemptId);
          const decoded = stored.kind === "ok" && stored.verified
            ? decodeWorkflowInput(stored.json, {
                attemptId: completedHandoff.attemptId,
                payload: completedHandoff.payload,
                deadlineMs: completedHandoff.deadlineMs,
                reviewedHeadSha: completedHandoff.reviewedHeadSha,
              })
            : null;
          if (decoded !== null) {
            await cleanupAttempt(deps, {
              ...decoded.ref,
              attemptId: completedHandoff.attemptId,
              payload: completedHandoff.payload,
              inflight: {
                key: {
                  installation_id: completedHandoff.payload.installation_id,
                  owner: completedHandoff.payload.owner,
                  repo: completedHandoff.payload.repo,
                  pr_number: completedHandoff.payload.pr_number,
                  workspace_id: decoded.ref.inflight?.key.workspace_id ?? "default",
                },
                attemptId: completedHandoff.attemptId,
                ttlSeconds: decoded.ref.inflight?.ttlSeconds ?? 900,
              },
            }, { headSha });
          }
        }
      }
      emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
        lane: "incomplete",
        landed: [...landed],
      });
    } catch {
    }
  }
  // A durable paid result with NOTHING ever staged for its scope/head starts no
  // settlement, and the publication lane walks journal rows only, so no lane can
  // ever own it. Landing the effects a failed review gets is what makes the loss
  // VISIBLE and re-triggerable, and it is a recorded terminal failure, not a
  // publication: the staged body was never written anywhere, so nothing here can
  // re-render it (docs/specs/architecture/review-budget.md).
  //
  // The SELECTOR is contained with its family: a fault there (a corrupt JSON
  // payload, a store hiccup) yields this pass's selection only — the re-enqueue,
  // settlement and claim families below still run, and the next pass retries.
  let unpublished: AttemptHandoff[] = [];
  try {
    unpublished = await listUnpublishedLaunchSettlements(env.DB, {
      deadlineBeforeMs: nowMs,
      limit: ROUTE_RECOVERY_LIMIT,
    });
  } catch {
    unpublished = [];
  }
  for (const handoff of unpublished) {
    try {
      const landed = new Set<SettlementEffect>(handoff.settledEffects ?? []);
      // Accepted rows join the FAIR incomplete lane BEFORE any effect. The start
      // and the fairness take are ONE guarded write that re-evaluates the
      // selector's own ownership — its journal anti-join, `skip`, open/started
      // state and persisted launch included — so a row that gained its own
      // journal or a `skip` after this batch's selection is neither stamped nor
      // diagnosed as unpublished. A no-match writes nothing at all: no
      // `publication never started` failure for work the publication lane owns.
      if (!(await beginUnpublishedSettlement(env.DB, handoff.deliveryKey, nowMs))) continue;
      await landSettlementEffects(
        env,
        handoff,
        landed,
        `publication never started: the attempt persisted its paid result but no publication was staged for ${handoff.payload.head_sha} before its window closed; the route's recovery pass recorded this failure — re-trigger the review to publish it`,
        nowMs,
        {},
        null,
        true,
      );
      emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
        lane: "unpublished",
        landed: [...landed],
      });
    } catch {
    }
  }
  // The window is read once per pass, never cached: an operator change applies to
  // the next sweep. No attempt cap is read here either — an anchored row settles
  // from its frozen `deadline_ms`, and a pre-column row from the cap's constant
  // validation ceiling, so neither can move a live child's stop earlier
  // (docs/specs/architecture/review-budget.md).
  const lostReply = await getLostReplySettleMs(env.DB);
  await settleLostReplies(env, lostReply.settleMs, nowMs, env.log);
  let lateObserved: AttemptHandoff[] = [];
  try {
    lateObserved = await listLateObservedFailures(env.DB, {
      ...LOST_REPLY_FALLBACK_SHAPE,
      limit: ROUTE_RECOVERY_LIMIT,
    });
  } catch (err) {
    env.log?.info?.(
      {
        event: "review_late_observation_selector_failed",
        error_cause: err instanceof Error ? err.message : String(err),
      },
      "late-observation repair is inert for this pass — the selector failed, so the next pass retries it",
    );
    lateObserved = [];
  }
  for (const handoff of lateObserved) {
    const observed = handoff.observation;
    if (observed === null) continue;
    try {
      await syncSettledFailureRow(env.DB, {
        attemptId: handoff.attemptId,
        code: observed.code,
        error: observed.message,
        message: authorFacingMessage(observed.code, observed),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      emitRouteEvent(env, "side_store_fault", handoff.attemptId, handoff.deliveryKey, {
        store: "attempt_observation",
        op: "write",
        detail,
      });
      env.log?.info?.(
        {
          event: "review_late_observation_sync_failed",
          attempt_id: handoff.attemptId,
          error_cause: detail,
        },
        "the late-observation sync faulted — the row stays selected for the next pass",
      );
    }
  }
  // A claim whose delivery died before recording anything. The state transition
  // is the exclusive hand-back (a second pass finds it `queued`), and sending
  // AFTER it means a failed send is still owned by the comment outbox lane,
  // which applies that row's own attempt cap.
  for (const claim of await listCommentClaimsForRecovery(env.DB, {
    consumedBeforeMs: nowMs - HANDOFF_RECOVERY_AFTER_MS,
    limit: ROUTE_RECOVERY_LIMIT,
  })) {
    try {
      if (!(await restoreCommentClaimForRecovery(env.DB, claim, nowMs))) continue;
      emitRouteEvent(env, "reconcile_claim_restored", null, deliveryKeyOf(claim.payload), { queued_ms: nowMs });
      await queue.send(claim.payload);
    } catch {
    }
  }
}
