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
import { readRecordedFailureCode, refundPlatformFaultExecution } from "../store/billing-refund";
import { appendAttemptEvents } from "../store/attempt-log-store";
import { EVENT_WRITE_WAIT_MS } from "../contracts/log-event";

/** A handoff is retried only after this quiet period (a live delivery is still trying). */
export const HANDOFF_RECOVERY_AFTER_MS = 5 * 60_000;
/** Rows per pass per family — the reconciler's own bound. */
export const ROUTE_RECOVERY_LIMIT = 25;
const REVIEW_INPUT_REAP_LIMIT = 1_000;

async function readObservedCause(
  env: ReviewRouteEnv,
  handoff: AttemptHandoff,
): Promise<AttemptObservation | null> {
  const row = await readAttemptHandoffByAttempt(env.DB, handoff.attemptId);
  return row?.observation ?? null;
}

const ATTEMPT_KEY_HEAD_INDEX = 5;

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
  log?: { info?(fields: ReviewRouteLogFields, msg: string): void };
  pipeline?: PipelineEnv;
  checks?: ProcessDeps["checks"];
  overrides?: Parameters<typeof createProcessDeps>[2];
  waitUntil?: (promise: Promise<unknown>) => void;
  eventQueue?: DiagnosticQueue;
};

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
  const submittedAt = Date.now();
  const settled = enqueueDiagnostic((env.eventQueue ??= createDiagnosticQueue()), async () => {
    try {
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
  const db = env.DB as unknown as D1Like;
  const code = knownCode ?? (await readRecordedFailureCode(db, attemptId));
  if (!isAutoRefundFailureCode(code)) return;
  await refundPlatformFaultExecution(db, { attemptId, failureCode: code });
}

async function landSettlementEffects(
  env: ReviewRouteEnv,
  handoff: AttemptHandoff,
  landed: Set<SettlementEffect>,
  detail: string,
  nowMs: number,
  failure: { code?: FailureCode } = {},
  created: boolean | null = null,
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
    if ((recorded?.meta.changes ?? 0) !== 1) return false;
    landed.add("claim-stamp");
  }
  const settled = await settleAttemptIfDischarged(
    env.DB,
    { attemptId: handoff.attemptId, landed: [...landed], replayEligible },
    nowMs,
  );
  if (settled) await finalizeRecheck?.();
  await deadLetterSettlement(env.DB, { attemptId: handoff.attemptId, landed: [...landed], owned, replayEligible }, nowMs);
  return settled;
}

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
    }
  });
  env.waitUntil?.(settled);
}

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
  const proven = await readRecheckDuty(env.DB, handoff.attemptId);
  if (proven === null) return null;
  if (proven.failureError !== null && !(await recheckRowExists(env.DB, proven.attemptId))) return null;
  const attribution = await readRecheckAttribution(env.DB, proven.attemptId);
  if (!attribution) {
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
  if (!attribution) {
    await env.DB.batch([
      recheckAttributionStatement(env.DB, proven.attemptId, nowMs, replayEligible),
    ] as D1PreparedStatement[]);
  }
  return async (): Promise<void> => {
    await env.DB.batch([
      clearRecheckDutyStatement(env.DB, proven.attemptId, false),
      clearRefusalPendingStatement(env.DB, proven.attemptId, false),
    ] as D1PreparedStatement[]);
  };
}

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

const ADOPTION_RETRY_MS = HANDOFF_RECOVERY_AFTER_MS;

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
  await refundSettledPlatformFault(env, handoff.attemptId, null);
  emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
    lane: "adoption",
    landed: landed.inserted ? ["failure-row"] : [],
    reason: landed.inserted ? "artifact-unusable-expired" : "artifact-unusable-lost",
    fault,
  });
}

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
    const claimToken = nowMs + ADOPTION_RETRY_MS;
    try {
      const claimed = await claimAdoption(env.DB, {
        attemptId: handoff.attemptId,
        dueMs,
        nextAttemptMs: claimToken,
        nowMs,
        headSha: await settledHeadSha(env, handoff),
      });
      if (!claimed) continue;
      const stored = await readWorkflowInput(env.pipeline.REVIEW_INPUT_BUCKET, env.DB, handoff.attemptId);
      if (stored.kind !== "ok") {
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
        emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
          lane: "adoption",
          landed: [],
          reason: "snapshot-invalid",
        });
        continue;
      }
      const { createProcessDeps, hydrateAttemptHost } = await import("./consumer");
      const deps = createProcessDeps(
        env.pipeline,
        env.log as never,
        env.overrides ?? {},
        env.waitUntil === undefined ? undefined : { waitUntil: env.waitUntil },
      );
      if (env.checks !== undefined) deps.checks = env.checks;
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
      if (admission !== null && !(await artifactMatchesAdmission(snapshotJson, admission, snapshot.prepared.headSha))) {
        const expired = handoff.deadlineMs !== null && nowMs >= handoff.deadlineMs;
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
          if (journalPhase !== null && journalPhase !== "failed") {
            emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
              lane: "adoption",
              landed: [],
              reason: "publication-appeared",
            });
            continue;
          }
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
        }
        if (journalPhase !== null && journalPhase !== "failed") {
          emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
            lane: "adoption",
            landed: [],
            reason: "publication-appeared",
          });
          continue;
        }
        if (journalPhase !== null) continue;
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
        const expiredHandoff = await readAttemptHandoffByAttempt(env.DB, handoff.attemptId);
        if (expired.failureRowInserted === true && expired.outcome.kind === "ok" && expiredHandoff?.settledMs != null) {
          await cleanupAttempt(deps, ref);
        }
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
      const adoptedJournalPhase = await attemptPublicationPhase(env, handoff.attemptId);
      const published = adoptedJournalPhase === "confirmed" || adoptedJournalPhase === "applied";
      emitRouteEvent(env, "reconcile_settlement_replayed", handoff.attemptId, handoff.deliveryKey, {
        lane: "adoption",
        landed: published && conclusion.outcome.kind !== "unknown" ? ["publication"] : [],
        reason: published ? "publication-confirmed" : conclusion.discharge.discharged ? "nothing-staged" : conclusion.discharge.reason,
      });
      if (conclusion.outcome.kind === "unknown" || !conclusion.discharge.discharged) {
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
      await advanceAdoption(env.DB, {
        attemptId: handoff.attemptId,
        dueMs: nowMs + ADOPTION_RETRY_MS,
        expectedNextAttemptMs: claimToken,
        nowMs,
      }).catch(() => undefined);
    }
  }
}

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
    }
  }
}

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
      if (ref === null) continue;
      const cleaned = await cleanupAttempt(deps, ref, { headSha: handoff.reviewedHeadSha, settledCleanup: true });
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
    }
  }
}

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
  }
  let retentionMs: number;
  let degraded: boolean;
  try {
    const read = await getReconcileSettings(env.DB as never);
    retentionMs = read.values.artifactsOrphanRetentionMs;
    degraded = read.issue !== null;
  } catch {
    return;
  }
  if (degraded) return;
  try {
    await backfillReviewInputs(bucket, env.DB, { limit: REVIEW_INPUT_REAP_LIMIT, retentionMs });
  } catch {
  }
  try {
    const pass = await releaseStaleInputClaims(env.DB, {
      createdBeforeMs: nowMs - retentionMs,
      limit: ROUTE_RECOVERY_LIMIT,
      after: await readInputSweepCursor(env.DB, "claim-retirement"),
    });
    await writeInputSweepCursor(env.DB, "claim-retirement", pass.next);
  } catch {
  }
  try {
    await releaseStaleChunkClaims(env.DB, {
      createdBeforeMs: nowMs - retentionMs,
      limit: ROUTE_RECOVERY_LIMIT,
    });
  } catch {
  }
  try {
    await releaseStaleChunkDeletions(env.DB, { createdBeforeMs: nowMs - retentionMs });
  } catch {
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
