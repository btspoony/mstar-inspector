import type { D1Database, KVNamespace } from "@cloudflare/workers-types";
import { idemCommentKey, kvClaimKey, IDEMPOTENCY_SECONDS, IDEM_DONE, IDEM_ENQUEUED } from "../contracts/idem";
import {
  ENTITLEMENT_UNREADABLE_SKIP_REASON,
  QUOTA_BOT_SKIP_REASON,
  QUOTA_PLAN_SKIP_REASON,
  NO_REVIEW_BOT_SKIP_REASON,
  QUOTA_STAGE,
  SHARED_BOT_ACCOUNT_AGE_UNVERIFIED_SKIP_REASON,
  SHARED_BOT_ACCOUNT_TOO_NEW_SKIP_REASON,
  SHARED_BOT_ENTITLEMENT_SKIP_REASON,
  SHARED_BOT_ENTITLEMENT_STAGE,
  SHARED_BOT_PLATFORM_DISABLED_SKIP_REASON,
} from "../contracts/failure-stages";
import type { ReviewJobPayload } from "../contracts/review-job";
import type { SharedBotRefusal } from "../dashboard/entitlement";
import type { SharedBotIneligibleReason } from "./select-review-bot";
import { CHECK_SUMMARIES } from "../pipeline/checks";
import type { IngestReply, PushIntent } from "../pipeline/pr-coordinator";
import { createDiagnosticQueue, enqueueDiagnostic, type DiagnosticQueue } from "../pipeline/review-attempt-execution";
import { FAILURE_SUMMARIES, type FailureCode } from "../contracts/failure-codes";
import { createFailureStore, type FailureStage } from "../store/failure-store";
import { appendAttemptEvents } from "../store/attempt-log-store";
import type { AttemptEventInput, AttemptEventName } from "../contracts/log-event";
import { claimSettlementReplacement, deliveryKeyOf, hasSettlementAbandonment } from "../store/review-route-store";
import {
  claimManualRerun,
  deleteUnenqueuedManualRerunClaim,
  type ManualRerunClaimOutcome,
} from "../store/review-rerun-claims";
import type { Env } from "./env";
import { writeWorkerLog } from "../observability/workers-log";

/** Seven-field structured event log (along M0 gateway semantics). */
type WorkerEventLog = {
  event: ReviewJobPayload["triggered_by"];
  action: string;
  installation_id: number;
  owner: string;
  repo: string;
  pr_number: number;
  head_sha: string | null;
};

/**
 * Structured log fields for a webhook-face rejection/bookkeeping warn (QC
 * F-005; log hygiene): the caller's REAL stage label rides
 * `event` — the literal "unknown" no longer
 * exists anywhere — so e.g. `installation_upsert_failed` /
 * `webhook_body_too_large` warns are filterable by event alone. `reason`
 * keeps the same label for the reason-keyed greps.
 */
export type WebhookStageWarnLog = {
  event: string;
  reason: string;
  detail: string;
};

export type HandlerLog = {
  info: (fields: WorkerEventLog | WebhookStageWarnLog, msg?: string) => void;
  warn: (fields: WorkerEventLog | WebhookStageWarnLog, msg?: string) => void;
};

type CoordinatorIngestRpc = {
  ingestPush(intent: PushIntent): Promise<IngestReply>;
};

export type HandlerDeps = {
  env: Pick<Env, "IDEMPOTENCY_KV" | "REVIEW_QUEUE" | "PR_COORDINATOR"> & { DB: D1Database };
  log: HandlerLog;
  beforeEnqueue?: (payload: ReviewJobPayload) => Promise<ReviewJobPayload | void>;
  /** The invocation's lifetime: queued diagnostic writes must outlive the answer. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** The delivery's real GitHub delivery id, when the webhook face carried one. */
  githubDeliveryId?: string;
  /**
   * This request's diagnostic queue. One request owns one queue, shared by the
   * route-gate refusal and `handleReviewJob`; it is never the isolate's.
   */
  events?: DiagnosticQueue;
  /** Who requested a manual rerun when the payload names no actor. */
  manualRerunRequestedBy?: string;
};

/**
 * Manual rerun claim TTL: one hour, matching the review_inflight convention of
 * outliving the whole round (max 900s round budget + tail). A crashed enqueue
 * leaves an active claim that expires on the next claim for the same head.
 */
const MANUAL_RERUN_CLAIM_TTL_MS = 60 * 60 * 1000;

type HandleOutcome =
  /** The payload the queue accepted — the delivery's FINAL admitted identity. */
  | { kind: "enqueued"; payload: ReviewJobPayload }
  | { kind: "skipped"; reason: string }
  /** A retryable admission fault: answer non-2xx, send nothing. */
  | { kind: "retry"; reason: string }
  /** A manual rerun claim already holds this head: nothing was sent or claimed. */
  | { kind: "already_running"; reason?: string };

/** Default sink: structured objects on stdout. No secrets are logged. */
export const defaultLog: HandlerLog = {
  info: (fields, msg) => writeWorkerLog("info", fields, msg),
  warn: (fields, msg) => writeWorkerLog("warn", fields, msg),
};

/**
 * Diagnostic writes are submitted after the previous one, so each fact keeps
 * the writer's timestamp/id order. Nothing awaits the chain: a slow or blocked
 * store never delays the webhook answer. The queue is per request — the
 * route-gate refusal and `handleReviewJob` share one through the request's
 * `waitUntil` (or an explicit sink field), never through module state.
 */
const webhookQueues = new WeakMap<object, DiagnosticQueue>();

function webhookQueueOf(sink: WebhookEventSink): DiagnosticQueue {
  if (sink.events !== undefined) return sink.events;
  const key: object = sink.waitUntil ?? sink;
  let queue = webhookQueues.get(key);
  if (queue === undefined) {
    queue = createDiagnosticQueue();
    webhookQueues.set(key, queue);
  }
  return queue;
}

function queueWebhookEvents(
  db: D1Database,
  events: readonly AttemptEventInput[],
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  queue: DiagnosticQueue,
): void {
  // The fact's time is fixed here, at submission, not when the queue reaches it.
  const submittedAt = Date.now();
  const stamped = events.map((event) =>
    event.ts_ms === undefined ? { ...event, ts_ms: submittedAt } : event,
  );
  const settled = enqueueDiagnostic(queue, () => appendAttemptEvents(db, stamped));
  waitUntil?.(settled);
}

/** What a webhook-face diagnostic write needs: the store and the invocation's lifetime. */
type WebhookEventSink = Pick<HandlerDeps, "env" | "waitUntil" | "events">;

/**
 * One cataloged webhook-face event. `appendAttemptEvents` never throws, so a
 * log-write fault cannot change the delivery; the write is fire-and-forget.
 * Exported for the Worker entry's route-gate refusal, which runs before
 * `handleReviewJob` and must reuse this one request queue.
 */
export function emitWebhookEvent(
  deps: WebhookEventSink,
  event: AttemptEventName,
  deliveryKey: string,
  data: Record<string, unknown>,
  tsMs?: number,
): void {
  queueWebhookEvents(
    deps.env.DB,
    [{ source: "webhook", event, delivery_key: deliveryKey, data, ...(tsMs === undefined ? {} : { ts_ms: tsMs }) }],
    deps.waitUntil,
    webhookQueueOf(deps),
  );
}

function toEventLog(payload: ReviewJobPayload): WorkerEventLog {
  return {
    event: payload.triggered_by,
    action: payload.action,
    installation_id: payload.installation_id,
    owner: payload.owner,
    repo: payload.repo,
    pr_number: payload.pr_number,
    head_sha: payload.head_sha,
  };
}

/** What the idempotency pre-check decides for one delivery. */
type IdempotencyDecision = { hit: boolean; abandonedDelivery: boolean };

/**
 * The idempotency pre-check's answer: `hit` means this commit needs no new job
 * — "1" (queued) or "done" (already reviewed). A "dropped" (the guard gave the
 * job up), "failed" (the final delivery is heading to the DLQ), "paused" (the
 * App is paused), "degraded" (the run ended in a degraded notice) or
 * "superseded" (a newer commit overtook it at ack time) value means the commit
 * was NEVER reviewed, so a redelivery must enqueue again instead of being
 * skipped. `superseded` is therefore no tombstone: a force-push back to that
 * sha makes it the head again, and the consumer's ledger comparison — not this
 * claim — then decides whether it is a leftover. On KV failure, returns a miss
 * (conservative pass) and logs a warning — for commit jobs the D1 UNIQUE
 * constraint is the durable duplicate guard, and a comment job has its own
 * `comment_trigger_claims` row regardless of KV.
 *
 * `abandonedDelivery` is the DELIVERY-scoped D1 fact the settlement replayer
 * records instead of writing the head-wide key: a stale "1" claims a job that
 * already failed, so a redelivery for that same delivery must enqueue a
 * REPLACEMENT generation (`claimSettlementReplacement`), never the same
 * delivery. `done` is never overridden — a completed review is not abandoned.
 * EVERY other outcome ("1", missing/expired, `failed`, `degraded`, any other
 * value, or a KV read fault) consults the durable abandonment, because any of
 * them can front an abandoned delivery. The D1 read is NOT best-effort: a fault
 * throws so `handleReviewJob` can answer a retryable non-2xx and send nothing
 * (the original payload must never be enqueued under an unread abandonment).
 */
export async function idempotencyHit(
  kv: KVNamespace,
  key: string,
  fields: WorkerEventLog,
  log: HandlerLog,
  abandoned?: {
    db: D1Database;
    deliveryKey: string;
    waitUntil?: (promise: Promise<unknown>) => void;
    events?: DiagnosticQueue;
  },
): Promise<IdempotencyDecision> {
  // The two reads are independent, so they start together and the delivery
  // waits on the slower one instead of their sum. The D1 answer is only
  // CONSULTED on a trajectory that needs it, and a fault is kept so the path
  // that needs it still fails closed (a retryable admission fault) while a
  // `done` KV answer stays authoritative.
  let abandonmentFault: unknown;
  const abandonmentRead =
    abandoned === undefined
      ? null
      : (async () => hasSettlementAbandonment(abandoned.db, abandoned.deliveryKey))().catch((err: unknown) => {
          abandonmentFault = err;
          return false;
        });
  let value: string | null;
  try {
    value = await kv.get(key);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(fields, `idempotency KV error — reading the abandonment without a claim (D1 fallback): ${detail}`);
    value = null;
    if (abandoned !== undefined) {
      queueWebhookEvents(
        abandoned.db,
        [
          {
            source: "webhook",
            event: "side_store_fault",
            delivery_key: abandoned.deliveryKey,
            data: { store: "idempotency_kv", op: "read", detail },
          },
        ],
        abandoned.waitUntil,
        abandoned.events ?? createDiagnosticQueue(),
      );
    }
  }
  // `done` outranks any abandonment: the review completed.
  if (value === IDEM_DONE) return { hit: true, abandonedDelivery: false };
  const claimed = value === IDEM_ENQUEUED;
  if (abandonmentRead === null) return { hit: claimed, abandonedDelivery: false };
  const delivered = await abandonmentRead;
  // Deliberately rethrown: a D1 read fault is a retryable admission fault.
  if (abandonmentFault !== undefined) throw abandonmentFault;
  return delivered
    ? { hit: false, abandonedDelivery: true }
    : { hit: claimed, abandonedDelivery: false };
}

/**
 * Claim the idempotency key AFTER a successful enqueue. A key therefore
 * means "enqueued" — a failed send never leaves a key, so GitHub's retry
 * re-enqueues instead of being KV-skipped. On KV failure, logs a warning
 * and still returns 200 (D1 UNIQUE is the duplicate backstop).
 */
export async function claimIdempotency(
  kv: KVNamespace,
  key: string,
  fields: WorkerEventLog,
  log: HandlerLog,
  identity?: {
    db: D1Database;
    deliveryKey: string;
    waitUntil?: (promise: Promise<unknown>) => void;
    events?: DiagnosticQueue;
  },
): Promise<void> {
  try {
    await kv.put(key, IDEM_ENQUEUED, { expirationTtl: IDEMPOTENCY_SECONDS });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(fields, `idempotency KV error — enqueueing anyway (D1 fallback): ${detail}`);
    if (identity !== undefined) {
      queueWebhookEvents(
        identity.db,
        [
          {
            source: "webhook",
            event: "side_store_fault",
            delivery_key: identity.deliveryKey,
            data: { store: "idempotency_kv", op: "write", detail },
          },
        ],
        identity.waitUntil,
        identity.events ?? createDiagnosticQueue(),
      );
    }
  }
}

async function runBeforeEnqueue(
  payload: ReviewJobPayload,
  deps: HandlerDeps,
  fields: WorkerEventLog,
  onFailure: string,
): Promise<ReviewJobPayload> {
  if (deps.beforeEnqueue === undefined) return payload;
  try {
    return (await deps.beforeEnqueue(payload)) ?? payload;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(fields, `${onFailure}: ${detail}`);
    void emitWebhookEvent(deps, "webhook_prepare_failed", deliveryKeyOf(payload), {
      step: onFailure,
      detail,
    });
    return payload;
  }
}

/**
 * The abandoned delivery's replacement payload: the SAME delivery under its one
 * replacement attachment id. A claim fault (or a vanished abandonment) MUST
 * propagate — enqueueing the original payload would land on the abandoned
 * `created` handoff and be acked without a replacement. The webhook then
 * answers a retryable failure and GitHub's redelivery retries the claim.
 */
async function replacementDelivery(
  payload: ReviewJobPayload,
  deps: HandlerDeps,
): Promise<ReviewJobPayload> {
  const replacement = await claimSettlementReplacement(
    deps.env.DB,
    deliveryKeyOf(payload),
    () => `replacement:${crypto.randomUUID()}`,
  );
  if (replacement === null) {
    throw new Error(
      "review admission: the delivery's abandonment is gone before its replacement was claimed — retrying instead of enqueueing the abandoned delivery",
    );
  }
  return { ...payload, attachDeliveryId: replacement };
}

/**
 * Why a delivery is refused, as ONE union: the route computes at most one
 * verdict (the quota check runs only in the branch the shared-bot check
 * admitted, so both can never fire) and every consumer of the refusal — the
 * failure row, the Check's skip sentence, the log line — reads it here.
 *
 * `quota-exhausted` carries the numbers the verdict compared; they are for the
 * operator's log line only, never for the author-facing sentence.
 */
export type DeliveryRefusal =
  | SharedBotRefusal
  | { kind: "quota-exhausted"; limit: number; used: number; cost: number }
  | { kind: "quota-plan" }
  | { kind: "quota-bot"; botId: string }
  | { kind: "shared-bot-ineligible"; reason: SharedBotIneligibleReason }
  | { kind: "no-review-bot" }
  | { kind: "entitlement-unreadable" };

/** The `review_failures.stage` a refusal is attributed to. */
function deliveryRefusalStage(refusal: DeliveryRefusal): FailureStage {
  switch (refusal.kind) {
    case "quota-exhausted":
    case "quota-plan":
    case "quota-bot":
      return QUOTA_STAGE;
    case "no-review-bot":
      return SHARED_BOT_ENTITLEMENT_STAGE;
    default:
      return SHARED_BOT_ENTITLEMENT_STAGE;
  }
}

/**
 * The one sentence a refusal carries, on all three surfaces that repeat it.
 *
 * `entitlement-unreadable` gets its own sentence rather than reusing the
 * capability's: the author is told nothing that is untrue about their plan, and
 * the operator reading the same row learns the gate could not answer.
 */
export function deliveryRefusalReason(refusal: DeliveryRefusal): string {
  switch (refusal.kind) {
    case "quota-exhausted":
    case "quota-plan":
      return QUOTA_PLAN_SKIP_REASON;
    case "quota-bot":
      return QUOTA_BOT_SKIP_REASON;
    case "entitlement-unreadable":
      return ENTITLEMENT_UNREADABLE_SKIP_REASON;
    case "shared-bot-not-included":
      return SHARED_BOT_ENTITLEMENT_SKIP_REASON;
    case "shared-bot-ineligible":
      if (refusal.reason === "disabled_by_platform") {
        return SHARED_BOT_PLATFORM_DISABLED_SKIP_REASON;
      }
      return refusal.reason === "account_too_new"
        ? SHARED_BOT_ACCOUNT_TOO_NEW_SKIP_REASON
        : SHARED_BOT_ACCOUNT_AGE_UNVERIFIED_SKIP_REASON;
    case "no-review-bot":
      return NO_REVIEW_BOT_SKIP_REASON;
  }
}

/**
 * The closed code a refusal is recorded under: the shared-bot kinds are the
 * deferred delivery the author reads, while a quota refusal and an unreadable
 * gate each say what actually happened.
 */
function deliveryRefusalCode(refusal: DeliveryRefusal): FailureCode {
  switch (refusal.kind) {
    case "quota-exhausted":
    case "quota-plan":
    case "quota-bot":
      return "review.delivery.quota_exhausted";
    case "entitlement-unreadable":
      return "review.delivery.entitlement_unreadable";
    case "shared-bot-ineligible":
      return refusal.reason === "disabled_by_platform"
        ? "review.delivery.shared_bot_platform_disabled"
        : "review.delivery.shared_bot_account_age";
    case "shared-bot-not-included":
    case "no-review-bot":
      return "review.delivery.deferred";
  }
}

function quotaScopeOf(refusal: DeliveryRefusal): { quotaScope: "plan" | "bot" | null; quotaBotId: string | null } {
  if (refusal.kind === "quota-bot") return { quotaScope: "bot", quotaBotId: refusal.botId };
  if (refusal.kind === "quota-plan" || refusal.kind === "quota-exhausted") {
    return { quotaScope: "plan", quotaBotId: null };
  }
  return { quotaScope: null, quotaBotId: null };
}

async function refuseDelivery(
  payload: ReviewJobPayload,
  deps: HandlerDeps,
  fields: WorkerEventLog,
  refusal: DeliveryRefusal,
): Promise<HandleOutcome> {
  const code = deliveryRefusalCode(refusal);
  await runBeforeEnqueue(
    payload,
    deps,
    fields,
    "pre-enqueue hook failed — the refusal still holds",
  );

  try {
    await createFailureStore(deps.env.DB).record({
      target_id: payload.targetId,
      installation_id: payload.installation_id,
      owner: payload.owner,
      repo: payload.repo,
      pr_number: payload.pr_number,
      head_sha: payload.head_sha ?? "",
      stage: deliveryRefusalStage(refusal),
      code,
      trackId: `${payload.owner}/${payload.repo}#${payload.pr_number}@${payload.head_sha ?? ""}`,
      message: FAILURE_SUMMARIES[code],
      error: CHECK_SUMMARIES.skippedByDelivery(deliveryRefusalReason(refusal)),
      ...quotaScopeOf(refusal),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(fields, `delivery refusal not recorded — delivery still skipped: ${detail}`);
    void emitWebhookEvent(deps, "side_store_fault", deliveryKeyOf(payload), {
      store: "review_failures",
      op: "write",
      detail,
    });
  }

  const { quotaScope, quotaBotId } = quotaScopeOf(refusal);
  const scopePart = quotaScope === null ? "" : ` scope=${quotaScope}`;
  const botPart = quotaBotId === null ? "" : ` bot=${quotaBotId}`;
  deps.log.info(
    fields,
    `delivery refused (${refusal.kind})${scopePart}${botPart} — skipping enqueue`,
  );
  void emitWebhookEvent(deps, "webhook_delivery_refused", deliveryKeyOf(payload), {
    outcome: "skipped",
    reason: deliveryRefusalReason(refusal),
    gate_degraded: null,
  });
  return { kind: "skipped", reason: deliveryRefusalReason(refusal) };
}

/**
 * Handle a classified review job: log the seven-field structured event, run
 * the idempotency pre-check (by commit sha, else by comment id), take the
 * durable claim, enqueue, then write the KV key.
 *
 * A comment-triggered job takes a D1 claim BEFORE the send (migration 0048).
 * The row — not the KV key — is the "at most one review per comment id" proof
 * under concurrent deliveries, and its stored payload is the outbox record the
 * cron sweep re-sends if this isolate dies between the claim and the send. A
 * healthy duplicate finds the row and skips. An ABANDONED delivery's
 * replacement requeues that same unique key instead: the key ignores state, so
 * a `DO NOTHING` conflict would leave the replacement with no consumable claim
 * and the consumer would ack it forever as already claimed.
 *
 * `refusal` is the route's verdict (shared-bot capability or the month's RP
 * ceiling): non-null skips the whole idempotency surface and takes the
 * {@link refuseDelivery} tail above.
 */
export async function handleReviewJob(
  payload: ReviewJobPayload,
  deps: HandlerDeps,
  refusal: DeliveryRefusal | null = null,
): Promise<HandleOutcome> {
  const fields = toEventLog(payload);
  const events = (deps.events ??= webhookQueueOf(deps));
  if (refusal !== null) return refuseDelivery(payload, deps, fields, refusal);


  const key = payload.head_sha
    ? kvClaimKey(payload, payload.head_sha)
    : payload.comment_id !== undefined
      ? idemCommentKey({
          installation_id: payload.installation_id,
          owner: payload.owner,
          repo: payload.repo,
          pr_number: payload.pr_number,
          comment_id: payload.comment_id,
        })
      : null;

  // Carried out of the idempotency branch: the comment-claim path below must
  // requeue its unique row when this delivery is the abandoned one's
  // replacement, and dedupe with `DO NOTHING` for every healthy delivery.
  let abandonedDelivery = false;
  if (key !== null) {
    let decision: IdempotencyDecision;
    try {
      decision = await idempotencyHit(deps.env.IDEMPOTENCY_KV, key, fields, deps.log, {
        db: deps.env.DB,
        deliveryKey: deliveryKeyOf(payload),
        waitUntil: deps.waitUntil,
        events,
      });
    } catch (err) {
      // A D1 fault cannot prove the delivery is healthy: send NOTHING (the
      // original key would land on the abandoned handoff) and let the webhook
      // answer a retryable non-2xx. Manual GitHub redelivery is the supported
      // recovery; once D1 answers, the redelivery reuses this delivery's facts.
      const detail = err instanceof Error ? err.message : String(err);
      deps.log.warn(
        fields,
        `review admission: the delivery's abandonment could not be read (${detail}) — no send; redeliver this event to retry (manual GitHub redelivery)`,
      );
      void emitWebhookEvent(deps, "webhook_delivery_refused", deliveryKeyOf(payload), {
        outcome: "retry",
        reason: "abandonment read fault",
        gate_degraded: null,
      });
      return { kind: "retry", reason: "abandonment read fault" };
    }
    if (decision.hit) {
      deps.log.info(fields, "idempotency hit — skipping enqueue");
      void emitWebhookEvent(deps, "webhook_delivery_refused", deliveryKeyOf(payload), {
        outcome: "skipped",
        reason: "idempotency hit",
        gate_degraded: null,
      });
      return { kind: "skipped", reason: "idempotency hit" };
    }
    if (decision.abandonedDelivery) {
      abandonedDelivery = true;
      // The abandoned delivery's own replacement generation. Re-enqueueing its
      // key would land on the abandoned handoff's `created` state and be acked
      // without a start; a replacement attachment id names a DIFFERENT delivery,
      // so `deliveryKeyOf` changes and the consumer starts one new attempt. The
      // id is minted once and reused, so duplicate redeliveries name the same
      // replacement and the consumer's `created` handoff stops a second start.
      try {
        payload = await replacementDelivery(payload, deps);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        deps.log.warn(
          fields,
          `review admission: the replacement claim faulted (${detail}) — no send; redeliver this event to reuse the persisted replacement (manual GitHub redelivery)`,
        );
        void emitWebhookEvent(deps, "webhook_delivery_refused", deliveryKeyOf(payload), {
          outcome: "retry",
          reason: "replacement claim fault",
          gate_degraded: null,
        });
        return { kind: "retry", reason: "replacement claim fault" };
      }
    }
  }

  let manualClaimId: string | null = null;
  if (payload.triggered_by === "manual_rerun" && payload.rerun_request_id !== undefined) {
    if (!payload.head_sha) {
      deps.log.warn(fields, "manual rerun has no head_sha — no claim, no send");
      return { kind: "retry", reason: "manual rerun target unreadable" };
    }
    let workspaceId: string | null = null;
    try {
      const target = await deps.env.DB.prepare(
        `SELECT workspace_id FROM review_targets WHERE id = ?`,
      )
        .bind(payload.targetId)
        .first<{ workspace_id: string | null }>();
      workspaceId = target?.workspace_id ?? null;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.log.warn(fields, `manual rerun target read failed — no claim, no send: ${detail}`);
    }
    if (workspaceId === null || workspaceId === "") {
      deps.log.warn(fields, "manual rerun target unreadable — no claim, no send");
      return { kind: "retry", reason: "manual rerun target unreadable" };
    }
    let claim: ManualRerunClaimOutcome;
    try {
      claim = await claimManualRerun(deps.env.DB, {
        id: payload.rerun_request_id,
        appId: payload.botRef.appId,
        targetId: payload.targetId,
        workspaceId,
        installationId: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.pr_number,
        headSha: payload.head_sha,
        requestedBy: deps.manualRerunRequestedBy ?? "manual_rerun",
        nowMs: Date.now(),
        claimTtlMs: MANUAL_RERUN_CLAIM_TTL_MS,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.log.warn(fields, `manual rerun claim failed — no send: ${detail}`);
      return { kind: "retry", reason: "manual rerun claim failed" };
    }
    if (claim.kind === "already_running") {
      deps.log.info(fields, "manual rerun already running for this head — skipping enqueue");
      void emitWebhookEvent(deps, "webhook_delivery_refused", deliveryKeyOf(payload), {
        outcome: "skipped",
        reason: "already running",
        gate_degraded: null,
      });
      return { kind: "already_running" };
    }
    manualClaimId = claim.id;
  }

  const commentId = payload.comment_id;
  if (commentId !== undefined) {
    const nowMs = Date.now();
    // A healthy duplicate keeps the primary-key proof (`DO NOTHING`). The
    // abandoned delivery's replacement requeues the SAME unique key to a
    // consumable `queued` row bound to its replacement payload, resetting the
    // outbox attempt counter; the minted attachment id is reused by every
    // redelivery, so duplicates still name one replacement.
    const claim = await deps.env.DB.prepare(
      `INSERT INTO comment_trigger_claims
         (installation_id, owner, repo, pr_number, comment_id, state, payload_json, attempts, created_ms, queued_ms)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, 0, ?, ?)
       ON CONFLICT (installation_id, owner, repo, pr_number, comment_id) ${
         abandonedDelivery
           ? `DO UPDATE SET state = 'queued', payload_json = excluded.payload_json, attempts = 0,
                queued_ms = excluded.queued_ms, consumed_ms = NULL`
           : "DO NOTHING"
       }`,
    )
      .bind(
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        commentId,
        JSON.stringify(payload),
        nowMs,
        nowMs,
      )
      .run();
    if (claim.meta.changes === 0) {
      deps.log.info(fields, "duplicate comment trigger — skipping enqueue");
      void emitWebhookEvent(deps, "webhook_delivery_refused", deliveryKeyOf(payload), {
        outcome: "skipped",
        reason: "duplicate comment trigger",
        gate_degraded: null,
      });
      return { kind: "skipped", reason: "duplicate comment trigger" };
    }
  }

  const outgoing = await runBeforeEnqueue(
    payload,
    deps,
    fields,
    "pre-enqueue hook failed — enqueueing anyway",
  );

  // The enqueue fact is timestamped when the send is submitted, so a consumer
  // fact produced by this message can never sort before it.
  const sentAtMs = Date.now();
  // The coordinator module links cloudflare:workers at module-link time; the
  // fetch-path tests run without the workerd builtin, so load it only when bound.
  const coordinator =
    deps.env.PR_COORDINATOR === undefined
      ? null
      : ((await import("../pipeline/pr-coordinator")).coordinatorOf(deps.env, outgoing) as CoordinatorIngestRpc | null);
  let coordinatorGeneration: number | null = null;
  try {
    if (coordinator !== null) {
      const reply = await coordinator.ingestPush({
        payload: outgoing,
        kind: outgoing.triggered_by === "pull_request" ? "push" : "explicit",
        receivedAtMs: sentAtMs,
      });
      coordinatorGeneration = reply.generation;
    } else {
      await deps.env.REVIEW_QUEUE.send(outgoing);
    }
  } catch (err) {
    // A HEALTHY delivery's failed send deletes the claim so GitHub's retry can
    // insert it again. The abandoned delivery's replacement is different: its
    // row is the terminal tombstone AND the only copy of the replacement
    // payload, so deleting it would erase the dedupe proof and let a late
    // redelivery re-insert and execute. Leave it `queued`: the outbox/orphan
    // recovery lane re-sends it, and a redelivery reuses the same replacement
    // id.
    if (manualClaimId !== null) {
      try {
        await deleteUnenqueuedManualRerunClaim(deps.env.DB, manualClaimId);
      } catch (deleteErr) {
        const detail = deleteErr instanceof Error ? deleteErr.message : String(deleteErr);
        deps.log.warn(fields, `manual rerun claim release failed — it expires by TTL: ${detail}`);
        void emitWebhookEvent(deps, "side_store_fault", deliveryKeyOf(outgoing), {
          store: "review_rerun_claims",
          op: "delete",
          detail,
        });
      }
    }
    if (commentId !== undefined && !abandonedDelivery) {
      try {
        await deps.env.DB.prepare(
          `DELETE FROM comment_trigger_claims
            WHERE installation_id = ? AND owner = ? AND repo = ? AND pr_number = ? AND comment_id = ?`,
        )
          .bind(payload.installation_id, payload.owner, payload.repo, payload.pr_number, commentId)
          .run();
      } catch (deleteErr) {
        const detail = deleteErr instanceof Error ? deleteErr.message : String(deleteErr);
        deps.log.warn(fields, `comment claim release failed — the sweep will re-send: ${detail}`);
        void emitWebhookEvent(deps, "side_store_fault", deliveryKeyOf(outgoing), {
          store: "comment_claim",
          op: "write",
          detail,
        });
      }
    }
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(fields, `queue send failed — 500 for GitHub retry: ${detail}`);
    void emitWebhookEvent(deps, "webhook_delivery_refused", deliveryKeyOf(outgoing), {
      outcome: "failed",
      reason: "queue send failed",
      gate_degraded: null,
    });
    throw err;
  }
  // Submitted before the idempotency claim: the send already happened, so the
  // enqueue fact must exist (and be timestamped) ahead of any consumer fact.
  queueWebhookEvents(
    deps.env.DB,
    [
      {
        source: "webhook",
        event: "webhook_enqueued",
        delivery_key: deliveryKeyOf(outgoing),
        outcome: "ok",
        data: {
          // The webhook face holds GitHub's delivery id, not this handler.
          github_delivery_id: deps.githubDeliveryId ?? null,
          event: outgoing.triggered_by,
          action: outgoing.action,
          attach_delivery_id: outgoing.attachDeliveryId ?? null,
          ...(coordinatorGeneration === null ? {} : { coordinator_generation: coordinatorGeneration }),
        },
        ts_ms: sentAtMs,
      },
    ],
    deps.waitUntil,
    events,
  );
  if (key !== null) {
    await claimIdempotency(deps.env.IDEMPOTENCY_KV, key, fields, deps.log, {
      db: deps.env.DB,
      deliveryKey: deliveryKeyOf(outgoing),
      waitUntil: deps.waitUntil,
      events,
    });
  }
  deps.log.info(fields, "review job enqueued");
  return { kind: "enqueued", payload: outgoing };
}
