import { getReconcileSettings } from "../dashboard/runtime-config-store";
import {
  PUBLICATION_SCAN_RESERVED_PAGES,
  RECONCILE_REQUEST_ESTIMATES,
  publicationScanReservationRequests,
  type ReconcileValues,
} from "../contracts/reconcile-settings";
import type { ScheduledEnv } from "./env";
import type { Scope } from "../../packages/shared/src/recheck-wire";
import type { D1Like, D1StatementLike } from "../store/types";
import { RecoveryBudgetRefused, isBudgetRefusal } from "../contracts/recovery-budget";
import {
  applyPublishedLifecycle,
  authorizePublicationRepublish,
  authorizedDispatchOperation,
  captureLineComments,
  claimDegradedTarget,
  claimPublication,
  claimPublicationRecovery,
  claimPublicationRepublish,
  deferPublicationRecovery,
  deferPausedPublication,
  deferResolutionRecovery,
  getPublicationCreatedMs,
  getResolutionRecoveryRow,
  listLineBatchRecovery,
  listPublicationRecovery,
  listResolutionRecovery,
  listSuspendedLifecycleApps,
  LIFECYCLE_BACKOFF_MS,
  markPublicationAdoptionCandidate,
  markPublicationFailed,
  markPublicationLocalError,
  markPublicationUnknown,
  markResolutionLocalError,
  parkExhaustedPublicationAction,
  PREPARED_SEND_MIN_AGE_MS,
  readLineBatchState,
  recordLineDiscoveryFailure,
  recordNeedsRecheck,
  resetLineDiscoveryFailures,
  publicationDispatchFact,
  readPublication,
  readPublicationAbsence,
  recordPublicationActionOutcome,
  refundPublicationRecoveryClaim,
  recordPublicationAbsence,
  recordPublicationProof,
  refundRepublishAuthorization,
  settlePublicationDispatch,
  recordLineDispatchIntent,
  reenableLifecycleForApps,
  releaseDegradedTarget,
  releaseLineDispatch,
  releaseUnspentPublicationClaim,
  supersedePublication,
  suspendPublicationRecovery,
  suspendResolutionRecovery,
  type Lease,
  type PublicationAbsenceEvidence,
  type PublicationDispatchState,
  type PublicationRow,
} from "../store/finding-lifecycle";
import type { PublicationObservation, PublicationObservationEvidence } from "../pipeline/publication-observation";
import { createSecretbox } from "../dashboard/secretbox";
import { createReviewCommenter, dispatchFactOfSendFailure, isDeterministicReviewValidationRejection, isLineCommentSendRefusal, PreparedSendRejected, PublicationAuthorityUnavailable, PublicationDeadlineSpent, PublicationDispatchDrift, type CommenterFetch, type LineDiscoveryFailure, type PostPreparedLineCommentsInput, type PostedLineComments, type ReviewCommenter, type UpsertPlan } from "../pipeline/comment";
import { sha256Hex } from "../pipeline/review-threads";
import { settlementStatementIfDischarged } from "../store/review-route-store";
import { appendAttemptEvents } from "../store/attempt-log-store";
import { readRecordedFailureCode, refundPlatformFaultExecution } from "../store/billing-refund";
import { writeWorkerLog } from "../observability/workers-log";
import { readAttemptEventClock } from "../pipeline/sandbox-observer";
import {
  createDiagnosticQueue,
  enqueueDiagnostic,
  type DiagnosticQueue,
} from "../pipeline/review-attempt-execution";


export type LifecycleReconcileSummary = {
  examined: number;
  applied: number;
  resolved: number;
  unknown: number;
  suspended: number;
  errors: number;
};

const PLAN_REQUESTS = RECONCILE_REQUEST_ESTIMATES.plan;
const SEND_REQUESTS = RECONCILE_REQUEST_ESTIMATES.send;
const DISCOVERY_REQUESTS = RECONCILE_REQUEST_ESTIMATES.discovery;
const IDENTITY_REQUESTS = RECONCILE_REQUEST_ESTIMATES.identity;

const HOLDER = "lifecycle-reconcile";


/**
 * The GitHub surface M8 needs. `resolveFindingThread` is the §7.5 adapter
 * (wired by `createReviewCommenter(env, { db })`) — the reconciler consumes
 * it; it never re-implements ownership proofs or fences.
 */
export type ReconcileReviewer = Pick<
  ReviewCommenter,
  | "planReviewUpsert"
  | "postPreparedReview"
  | "postPreparedDegraded"
  | "postLineComments"
  | "recoverLineComments"
  | "listDiscussion"
> & {
  /** Exact observation is the ONLY discovery authority (recovery §5.3). */
  observePublication: NonNullable<ReviewCommenter["observePublication"]>;
  resolveFindingThread: NonNullable<ReviewCommenter["resolveFindingThread"]>;
};

/** Why a pair's credentials cannot be used (spec §7.6). */
export type ReviewerUnavailableReason = "missing" | "deleted" | "disabled" | "decrypt-failed" | "identity-mismatch";

export type ReviewerResolution =
  | {
      kind: "ok";
      reviewer: ReconcileReviewer;
      paused: boolean;
      botLogin: string;
      /** Numeric App id proven by the live identity probe; the observer's
       *  exact-provenance predicate needs it. */
      githubAppId: number;
    }
  | {
      kind: "unavailable";
      reason: ReviewerUnavailableReason;
      credentialFingerprint?: string;
    };

/**
 * The run's transport bound, handed to the reviewer factory so every request
 * the lane issues is aborted at `min(5s, remaining run time)`. `boundMs()`
 * is read at each request, so a request issued late in the run gets only the
 * remaining time; the run deadline is the ceiling either way.
 */
export type ReconcileTransport = {
  boundMs: () => number;
  fetchImpl: CommenterFetch;
};

/**
 * Exact `(app_id, installation_id)` credential routing (spec §7.6): the
 * routing query binds BOTH durable ids through `github_app_installations` into the
 * matching `github_apps` row. Missing mapping / soft-deleted / disabled →
 * `unavailable` (the reconciler suspends the pair durably); a decrypted PEM
 * builds THIS bot's commenter — the only credential source, never another
 * App's. `paused` rides the ok resolution (review_enabled = 0): the frozen
 * pause policy is enforced by the lanes, not by refusing credentials.
 * `transport` carries the run's per-request bound; when supplied, the built
 * commenter (and its token mint) issues EVERY request through it.
 */
export type ReviewerFactory = (input: {
  db: D1Like;
  env: ScheduledEnv;
  appId: string;
  installationId: number;
  transport?: ReconcileTransport;
  now?: () => number;
}) => Promise<ReviewerResolution>;

type RoutingRow = {
  id: string;
  github_app_id: number;
  status: string;
  deleted_at: string | null;
  review_enabled: number;
  private_key_enc: string;
};

async function routingRow(db: D1Like, appId: string, installationId: number): Promise<RoutingRow | null> {
  return db
    // shortcut: tenant-bypass — reconciler credential routing by exact (app_id,
    // installation_id); returns no tenant-facing field. Upgrade: tenant-filter it
    // once reconciliation itself becomes workspace-scoped.
    .prepare(
      `SELECT ga.id AS id, ga.github_app_id AS github_app_id, ga.status AS status,
              ga.deleted_at AS deleted_at, ga.review_enabled AS review_enabled,
              ga.private_key_enc AS private_key_enc
       FROM github_app_installations ai
       JOIN github_apps ga ON ga.id = ai.app_id
       WHERE ai.app_id = ? AND ai.installation_id = ?`,
    )
    .bind(appId, installationId)
    .first<RoutingRow>();
}

/**
 * The production reviewer factory: routing gates → decrypt → per-App
 * commenter → live App-identity proof. The identity probe happens BEFORE the
 * resolution is handed out (spec §7.6: an identity mismatch must make no
 * GitHub mutation), so a mismatched pair is suspended durably by the caller
 * and never reaches a publication/discovery/resolution surface. A failed or
 * malformed probe is `identity-mismatch` too — the lanes must not mutate
 * under an unproven identity.
 */
export const productionReviewerFactory: ReviewerFactory = async ({ db, env, appId, installationId, transport, now }) => {
  const row = await routingRow(db, appId, installationId);
  if (row === null) return { kind: "unavailable", reason: "missing" };
  if (row.deleted_at !== null) return { kind: "unavailable", reason: "deleted" };
  if (row.status !== "active") return { kind: "unavailable", reason: "disabled" };
  const credentialFingerprint = await sha256Hex(row.private_key_enc);
  try {
    const pem = await createSecretbox(env.DASHBOARD_ENCRYPTION_KEY).decryptSecret(
      row.private_key_enc,
      `github_apps.private_key_enc:${row.id}`,
    );
    const commenter = createReviewCommenter({ APP_ID: String(row.github_app_id), PRIVATE_KEY: pem }, {
      db,
      ...(now === undefined ? {} : { nowMs: now }),
      ...(transport === undefined ? {} : { fetchImpl: transport.fetchImpl }),
    });
    const { resolveFindingThread, getAppIdentity } = commenter;
    if (resolveFindingThread === undefined || getAppIdentity === undefined) {
      return { kind: "unavailable", reason: "decrypt-failed", credentialFingerprint };
    }
    const identity = await getAppIdentity();
    if (identity === null || identity.githubAppId !== row.github_app_id) {
      return { kind: "unavailable", reason: "identity-mismatch", credentialFingerprint };
    }
    return {
      kind: "ok",
      paused: row.review_enabled === 0,
      botLogin: `${identity.slug}[bot]`,
      githubAppId: identity.githubAppId,
      reviewer: {
        planReviewUpsert: (input) => commenter.planReviewUpsert(input),
        postPreparedReview: (input) => commenter.postPreparedReview(input),
        postPreparedDegraded: (input) => commenter.postPreparedDegraded(input),
        postLineComments: (input) => commenter.postLineComments(input),
        recoverLineComments: (input) => commenter.recoverLineComments(input),
        listDiscussion: (input) => commenter.listDiscussion(input),
        observePublication: (input) => commenter.observePublication!(input),
        resolveFindingThread,
      },
    };
  } catch {
    return { kind: "unavailable", reason: "decrypt-failed", credentialFingerprint };
  }
};


/** Structured log (warn for failures, one info summary line). */
export type ReconcileLog = {
  warn: (fields: { event: string; detail: string }, msg?: string) => void;
  info: (fields: Record<string, unknown>, msg?: string) => void;
};

export const defaultReconcileLog: ReconcileLog = {
  warn: (fields, msg) => writeWorkerLog("warn", fields, msg),
  info: (fields, msg) => writeWorkerLog("info", fields, msg),
};

export type LifecycleReconcileDeps = {
  now?: () => number;
  reviewer?: ReviewerFactory;
  log?: ReconcileLog;
  /**
   * The scheduled invocation's lifetime hook: a diagnostic write that outlives
   * this pass still finishes. Never awaited on the lane.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
};

/**
 * One cataloged publication or thread-line fact. The attempt is the staged
 * payload's own `admittedAttemptId` — never re-queried — and the write runs
 * inside the invocation's tail, so fact order is write order. Fire-and-forget:
 * a fault can never change what the pass settles.
 */
function emitPublicationEvent(
  queue: DiagnosticQueue,
  db: D1Like,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  payload: { admittedAttemptId?: string },
  lane: "publication" | "line",
  outcome: string,
  detail?: string,
): void {
  const attemptId = payload.admittedAttemptId ?? null;
  const submittedAt = Date.now();
  const settled = enqueueDiagnostic(queue, async () => {
    try {
      // A known attempt shares the Workflow's logical clock: its persisted
      // floor outranks a frozen or lagging wall clock. A null identity keeps
      // submission time (there is no attempt clock to join).
      const floor = attemptId === null ? null : await readAttemptEventClock(db, attemptId, null);
      const tsMs = floor === null ? submittedAt : Math.max(submittedAt, floor + 1);
      await appendAttemptEvents(db, [
        {
          source: "reconcile",
          event: "reconcile_publication_finished",
          attempt_id: attemptId,
          workflow_instance: attemptId,
          ts_ms: tsMs,
          data: { lane, outcome, ...(detail === undefined ? {} : { detail }) },
        },
      ]);
    } catch {
      // The diagnostic never changes the pass.
    }
  });
  waitUntil?.(settled);
}


type RunBudget = {
  settings: ReconcileValues;
  spent: number;
  deadline: number;
  laneCap: number;
};

function canSpend(budget: RunBudget, nowMs: number, cost: number, laneScoped: boolean): boolean {
  if (budget.spent + cost > budget.settings.lifecycleMaxRequests) return false;
  if (laneScoped && budget.spent + cost > budget.settings.lifecyclePublicationLaneMaxRequests) return false;
  if (budget.spent + cost > budget.laneCap) return false;
  if (nowMs >= budget.deadline) return false;
  return true;
}

function reserve(budget: RunBudget, cost: number): void {
  budget.spent += cost;
}

function buildTransport(budget: RunBudget, now: () => number): ReconcileTransport {
  const boundMs = (): number => Math.max(1, Math.min(budget.settings.lifecyclePerRequestMs, budget.deadline - now()));
  return {
    boundMs,
    fetchImpl: (input, init) => {
      if (!canSpend(budget, now(), 1, false)) {
        return Promise.reject(
          new RecoveryBudgetRefused(
            `recovery request budget exhausted (spent=${budget.spent}/${budget.settings.lifecycleMaxRequests}, deadline=${budget.deadline}) — request not dispatched; work stays due`,
          ),
        );
      }
      reserve(budget, 1);
      const timeout = AbortSignal.timeout(boundMs());
      const signal = init?.signal == null ? timeout : AbortSignal.any([init.signal, timeout]);
      return fetch(input, { ...init, signal });
    },
  };
}

function backoffFor(attemptsAfter: number): number {
  const index = Math.min(Math.max(attemptsAfter - 1, 0), LIFECYCLE_BACKOFF_MS.length - 1);
  return LIFECYCLE_BACKOFF_MS[index]!;
}

function giveUpLine(scope: Scope, workId: string, attempts: number, reason: string): string {
  return `gave up after ${attempts} attempts (app=${scope.appId}, installation=${scope.installationId}, owner=${scope.owner}, repo=${scope.repo}, pr=${scope.prNumber}, work=${workId}): ${reason}`;
}


/**
 * One bounded M8 recovery pass. Never throws (the §7.11 composition
 * contract: each cron stage is caught independently — a throw here must
 * never escape into `scheduled`). Returns the per-lane summary counts.
 */
export async function reconcileReviewLifecycle(
  env: ScheduledEnv,
  deps: LifecycleReconcileDeps = {},
): Promise<LifecycleReconcileSummary> {
  const log = deps.log ?? defaultReconcileLog;
  const summary: LifecycleReconcileSummary = {
    examined: 0, applied: 0, resolved: 0, unknown: 0, suspended: 0, errors: 0,
  };
  try {
    const db = env.DB;
    if (!db) {
      log.warn(
        { event: "ops_lifecycle_reconcile_db_unbound", detail: "DB binding missing — reconcile skipped" },
        "lifecycle reconcile skipped",
      );
      return summary;
    }
    const settings = await getReconcileSettings(db);
    if (settings.issue) log.warn({ event: "ops_lifecycle_reconcile_settings_degraded", detail: JSON.stringify(settings.issue) }, "lifecycle reconcile settings unavailable — using defaults");
    const now = deps.now ?? (() => Date.now());
    const budget: RunBudget = { settings: settings.values, spent: 0, deadline: now() + settings.values.lifecycleRunBudgetMs, laneCap: settings.values.lifecycleMaxRequests };
    const reviewerFactory = deps.reviewer ?? productionReviewerFactory;
    const transport = buildTransport(budget, now);
    const reviewerCache = new Map<string, Promise<ReviewerResolution>>();

    const suspendedPairs = await listSuspendedLifecycleApps(db, budget.settings.lifecycleSelectLimit);
    for (const pair of suspendedPairs) {
      try {
        const row = await routingRow(db, pair.appId, pair.installationId);
        const active = row !== null && row.deleted_at === null && row.status === "active";
        if (!active) continue;
        if (pair.requiresIdentityProof) {
          const currentFingerprint = row === null ? null : await sha256Hex(row.private_key_enc);
          if (currentFingerprint === null || currentFingerprint === pair.credentialFingerprint) {
            continue;
          }
          if (!canSpend(budget, now(), IDENTITY_REQUESTS, false)) continue;
          const proof = await reviewerFactory({
            db,
            env,
            appId: pair.appId,
            installationId: pair.installationId,
            transport,
            now,
          });
          if (proof.kind !== "ok") {
            const suspension = {
              kind: proof.reason,
              reason: UNAVAILABLE_REASON_TEXT[proof.reason],
              ...(proof.credentialFingerprint === undefined
                ? {}
                : { credentialFingerprint: proof.credentialFingerprint }),
            };
            await suspendPublicationRecovery(db, pair, suspension, now());
            await suspendResolutionRecovery(db, pair, suspension, now());
            continue;
          }
          reviewerCache.set(`${pair.appId}:${pair.installationId}`, Promise.resolve(proof));
        }
        await reenableLifecycleForApps(db, [pair], now());
      } catch (error) {
        log.warn(
          { event: "ops_lifecycle_reenable_probe_failed", detail: error instanceof Error ? error.message : String(error) },
          "suspension re-enable probe failed — pair stays suspended",
        );
      }
    }

    budget.laneCap = budget.settings.lifecyclePublicationLaneMaxRequests;
    const events = createDiagnosticQueue();
    // Production runs on the wall clock, so the proof liveness predicate is
    // left to SQL (`strftime('now')`) and never pre-sampled here. A run that
    // injected its own clock (replay, frozen-clock tests) must hand that same
    // clock to the write instead.
    const proofClock = deps.now === undefined ? undefined : now;
    await reconcilePublications(env, db, now, budget, reviewerFactory, transport, reviewerCache, log, summary, deps.waitUntil, events, proofClock);

    await reconcileLineBatches(db, now, budget, reviewerFactory, env, transport, reviewerCache, log, summary, deps.waitUntil, events);

    budget.laneCap = budget.settings.lifecycleMaxRequests;
    await reconcileResolutions(env, db, now, budget, reviewerFactory, transport, reviewerCache, log, summary);

    log.info({ event: "ops_lifecycle_reconcile", ...summary }, "lifecycle reconcile pass complete");
    return summary;
  } catch (error) {
    summary.errors += 1;
    log.warn(
      { event: "ops_lifecycle_reconcile_failed", detail: error instanceof Error ? error.message : String(error) },
      "lifecycle reconcile failed — retained rows stay due",
    );
    return summary;
  }
}

const pairKeyOf = (scope: Scope): string => `${scope.appId}:${scope.installationId}`;

async function reviewerForPair(
  db: D1Like,
  env: ScheduledEnv,
  scope: Scope,
  now: () => number,
  reviewerFactory: ReviewerFactory,
  transport: ReconcileTransport,
  reviewerCache: Map<string, Promise<ReviewerResolution>>,
  log: ReconcileLog,
  summary: LifecycleReconcileSummary,
): Promise<ReviewerResolution> {
  const pairKey = pairKeyOf(scope);
  const cached = reviewerCache.get(pairKey);
  if (cached !== undefined) return cached;
  const resolution = (async () => {
    try {
      return await reviewerFactory({ db, env, appId: scope.appId, installationId: scope.installationId, transport, now });
    } catch (error) {
      log.warn(
        { event: "ops_lifecycle_reviewer_factory_failed", detail: error instanceof Error ? error.message : String(error) },
        "reviewer factory threw — pair suspended",
      );
      return { kind: "unavailable", reason: "decrypt-failed" } satisfies ReviewerResolution;
    }
  })();
  reviewerCache.set(pairKey, resolution);
  const settled = await resolution;
  if (settled.kind === "unavailable") {
    const reason = `app ${UNAVAILABLE_REASON_TEXT[settled.reason]} — no GitHub mutation for this (${scope.appId}, ${scope.installationId}) pair`;
    const pair = { appId: scope.appId, installationId: scope.installationId };
    const suspension = {
      kind: settled.reason,
      reason,
      ...(settled.credentialFingerprint === undefined
        ? {}
        : { credentialFingerprint: settled.credentialFingerprint }),
    };
    const pubs = await suspendPublicationRecovery(db, pair, suspension, now());
    const threads = await suspendResolutionRecovery(db, pair, suspension, now());
    summary.suspended += pubs + threads;
    log.warn(
      { event: "ops_lifecycle_pair_suspended", detail: reason },
      "credential routing unavailable — pair suspended durably",
    );
  }
  return settled;
}

const UNAVAILABLE_REASON_TEXT: Record<ReviewerUnavailableReason, string> = {
  missing: "mapping missing",
  deleted: "deleted",
  disabled: "disabled",
  "decrypt-failed": "credential decrypt failed",
  "identity-mismatch": "live App identity does not match the routed github_app_id — no GitHub mutation",
};


async function reconcilePublications(
  env: ScheduledEnv,
  db: D1Like,
  now: () => number,
  budget: RunBudget,
  reviewerFactory: ReviewerFactory,
  transport: ReconcileTransport,
  reviewerCache: Map<string, Promise<ReviewerResolution>>,
  log: ReconcileLog,
  summary: LifecycleReconcileSummary,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  queue: DiagnosticQueue,
  proofClock: (() => number) | undefined,
): Promise<void> {
  const rows = await listPublicationRecovery(db, now(), budget.settings.lifecycleSelectLimit, budget.settings.lifecycleMaxAttempts);
  for (const row of rows) {
    summary.examined += 1;
    if (row.phase === "failed" || row.phase === "applied" || row.phase === "superseded") continue;
    if (row.phase === "confirmed") {
      await applyConfirmedPublication(db, now, row, summary, waitUntil, queue);
      continue;
    }
    // A budget a crash spent on the final claim leaves nothing the lanes can
    // admit: park it explicitly (inspectable) instead of a fake `pending` the
    // selector would surface forever.
    if (row.triggerArmed === false && row.attempts >= budget.settings.lifecycleMaxAttempts
        && row.proof === null
        && await parkExhaustedPublicationAction(db, row.id, budget.settings.lifecycleMaxAttempts, now())) {
      summary.errors += 1;
      continue;
    }
    const scope = row.payload.scope;
    // Reservation, not one request: a discovery claim spends an attempt, so
    // the whole absence walk plus its stability re-pass (and the target read a
    // target-bearing publication owes) must fit first. A row that does not fit
    // is skipped unclaimed and spends nothing (§8.1).
    if (!canSpend(
      budget, now(),
      publicationScanReservationRequests(PUBLICATION_SCAN_RESERVED_PAGES, row.payload.targetCommentId !== null),
      true,
    )) continue;
    const resolved = await reviewerForPair(db, env, scope, now, reviewerFactory, transport, reviewerCache, log, summary);
    if (resolved.kind === "unavailable") continue;
    if (resolved.paused) {
      // Paused App: no claim, no attempt, no mutation. Leaving the row due made
      // an old paused row take this pass's only slot forever (select_limit 1).
      await deferPausedPublication(db, {
        publicationId: row.id,
        nextAttemptMs: now() + LIFECYCLE_BACKOFF_MS[0]!,
        reason: "app paused — recovery deferred without an attempt",
        nowMs: now(),
      });
      continue;
    }
    if (row.action === "ready-to-send") {
      await republishStoredPayload(db, now, budget, resolved, row, log, summary, waitUntil, queue, proofClock);
    } else if (row.phase === "prepared" && row.action === "idle") {
      await sendPreparedPublication(db, now, budget, resolved, row, log, summary, waitUntil, queue, proofClock);
    } else {
      await discoverUncertainPublication(db, now, budget, resolved, row, log, summary, waitUntil, queue, proofClock);
    }
  }
}

async function settlementTailStatements(
  db: D1Like,
  row: PublicationRow,
  nowMs: number,
): Promise<D1StatementLike[]> {
  const attemptId = row.payload.attemptId;
  if (attemptId === undefined) return [];
  const statement = await settlementStatementIfDischarged(
    db,
    {
      attemptId,
      publicationId: row.id,
      landed: ["publication"],
    },
    nowMs,
  );
  return statement === null ? [] : [statement];
}

/**
 * Local apply of a CONFIRMED publication. Its failures are NOT discovery
 * failures: a proven publication must never be parked `local-error` because a
 * chunk of its local write failed. The retry is bounded by the same attempt
 * cap and always stays due, so the next pass resumes from the durable proof and
 * converges — the confirmed selector keeps such rows even past the cap.
 */
async function applyConfirmedPublication(
  db: D1Like,
  now: () => number,
  row: PublicationRow,
  summary: LifecycleReconcileSummary,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  queue: DiagnosticQueue,
): Promise<void> {
  const lease = await claimPublication(db, row.id, HOLDER, now(), row.phase);
  if (lease === null) return;
  await applyProvenPublication(db, now, row, lease, summary, waitUntil, queue);
}

/**
 * Apply a row that already carries proof, and treat EVERY failure — a `false`
 * result or a thrown chunk — as a deferrable apply failure. Proof is durable, so
 * nothing here may be parked as a discovery exhaustion.
 */
async function applyProvenPublication(
  db: D1Like,
  now: () => number,
  row: PublicationRow,
  lease: Lease,
  summary: LifecycleReconcileSummary,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  queue: DiagnosticQueue,
): Promise<void> {
  let reason: string | null = null;
  try {
    const at = now();
    const tail = await settlementTailStatements(db, row, at);
    const applied = await applyPublishedLifecycle(db, row.id, lease, at, now, () => tail);
    if (applied) {
      summary.applied += 1;
      emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "applied");
      return;
    }
    reason = "post-proof apply did not complete";
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  await deferProvenApply(db, now, row, lease, reason, summary);
}

/**
 * The apply retry for a row that already carries proof (§6.2 step 7). It is a
 * separate lane from discovery: `deferPublicationRecovery` keeps the phase
 * (`confirmed`) and recovery `pending`, schedules its own due time behind the
 * same bounded backoff, and the confirmed selector surfaces it again whatever
 * the discovery attempt cap says — so a partial-chunk apply always converges
 * and never becomes `local-error`.
 */
async function deferProvenApply(
  db: D1Like,
  now: () => number,
  row: PublicationRow,
  lease: Lease,
  reason: string,
  summary: LifecycleReconcileSummary,
): Promise<void> {
  summary.errors += 1;
  await deferPublicationRecovery(db, row.id, lease, now() + backoffFor(row.attempts + 1), reason, now());
}

async function reconcileLineBatches(
  db: D1Like,
  now: () => number,
  budget: RunBudget,
  reviewerFactory: NonNullable<LifecycleReconcileDeps["reviewer"]>,
  env: ScheduledEnv,
  transport: ReconcileTransport,
  reviewerCache: Map<string, Promise<ReviewerResolution>>,
  log: ReconcileLog,
  summary: LifecycleReconcileSummary,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  queue: DiagnosticQueue,
): Promise<void> {
  const handled = new Set<string>();
  for (;;) {
    const rows = await listLineBatchRecovery(db, now(), budget.settings.lifecycleSelectLimit);
    let retired = 0;
    for (const row of rows) {
      if (handled.has(row.id)) continue;
      handled.add(row.id);
      const scope = row.payload.scope;
      if (!canSpend(budget, now(), 1, true)) continue;
      const lease = await recordLineDispatchIntent(db, row.id, `recovery-lines:${row.id}`, now());
      if (lease === null) {
        const state = await readLineBatchState(db, row.id);
        if (!state.pending) continue;
        const resolved = await reviewerForPair(db, env, scope, now, reviewerFactory, transport, reviewerCache, log, summary);
        if (resolved.kind === "unavailable") continue;
        let recovered: PostedLineComments;
        try {
          recovered = await resolved.reviewer.recoverLineComments(lineInputOf(row));
        } catch (error) {
          if (isBudgetRefusal(error)) {
            log.info(
              { event: "ops_lifecycle_line_discovery_deferred", detail: `publication=${row.id}: request budget exhausted` },
              "line-comment discovery deferred — nothing was read and no attempt is spent",
            );
            emitPublicationEvent(queue, db, waitUntil, row.payload, "line", "discovery_deferred");
            continue;
          }
          if (await noteLineDiscoveryFailure(db, row, "readback-scope", state.captures, now(), budget.settings.lifecycleMaxAttempts, log, waitUntil, queue)) retired += 1;
          log.warn(
            { event: "ops_lifecycle_line_discovery_failed", detail: `publication=${row.id}: ${error instanceof Error ? error.message : String(error)}` },
            "line-comment discovery failed — the dispatch intent keeps the batch discovery-only",
          );
          emitPublicationEvent(queue, db, waitUntil, row.payload, "line", "discovery_failed");
          continue;
        }
        let newlyCaptured = 0;
        try {
          newlyCaptured = await captureLineComments(db, row.id, recovered.reviewId, recovered.posted, now());
        } catch (error) {
          log.warn(
            { event: "ops_lifecycle_line_capture_failed", detail: `publication=${row.id}: ${error instanceof Error ? error.message : String(error)}` },
            "line-comment id capture failed — the intent stays, discovery owns the rest",
          );
          emitPublicationEvent(queue, db, waitUntil, row.payload, "line", "capture_failed", error instanceof Error ? error.message : String(error));
        }
        if (newlyCaptured > 0) {
          await resetLineDiscoveryFailures(db, row.id);
        } else if (recovered.failure !== "budget-refused") {
          const reason: LineDiscoveryFailure =
            recovered.captured || recovered.failure === undefined ? "capture-failed" : recovered.failure;
          if (await noteLineDiscoveryFailure(db, row, reason, state.captures, now(), budget.settings.lifecycleMaxAttempts, log, waitUntil, queue)) retired += 1;
        }
        log.info(
          { event: "ops_lifecycle_line_discovery", detail: `publication=${row.id} captured=${recovered.captured}` },
          "line-comment batch discovered without a second send",
        );
        emitPublicationEvent(queue, db, waitUntil, row.payload, "line", "discovered");
        continue;
      }
      const resolved = await reviewerForPair(db, env, scope, now, reviewerFactory, transport, reviewerCache, log, summary);
      if (resolved.kind === "unavailable") {
        await releaseLineDispatch(db, row.id, lease, now(), false);
        continue;
      }
      const input = lineInputOf(row);
      const admitted = await admittedAttemptOf(db, row.payload.admittedAttemptId);
      if (admitted.kind === "unresolved") {
        await releaseLineDispatch(db, row.id, lease, now(), false);
        log.warn(
          { event: "ops_lifecycle_line_unresolved", detail: `publication=${row.id}: ${admitted.reason}` },
          "line-comment batch not sent — its admitted attempt cannot be resolved",
        );
        emitPublicationEvent(queue, db, waitUntil, row.payload, "line", "unresolved", admitted.reason);
        continue;
      }
      let outcome: "sent" | "refused" | "unknown" = "unknown";
      let terminalRefusal = false;
      try {
        const posted = await resolved.reviewer.postLineComments({
          ...input,
          journalClaim: lease,
          ...(admitted.kind === "check" ? { attemptId: admitted.attemptId } : {}),
        });
        try {
          await captureLineComments(db, row.id, posted.reviewId, posted.posted, now());
        } catch (error) {
          log.warn(
            { event: "ops_lifecycle_line_capture_failed", detail: `publication=${row.id}: ${error instanceof Error ? error.message : String(error)}` },
            "line-comment id capture failed — the intent stays, discovery owns the rest",
          );
          emitPublicationEvent(queue, db, waitUntil, row.payload, "line", "capture_failed", error instanceof Error ? error.message : String(error));
        }
        outcome = "sent";
        emitPublicationEvent(queue, db, waitUntil, row.payload, "line", "sent");
      } catch (error) {
        terminalRefusal = isDeterministicReviewValidationRejection(error);
        if (isLineCommentSendRefusal(error)) outcome = "refused";
        log.warn(
          { event: "ops_lifecycle_line_send_failed", detail: `publication=${row.id}: ${error instanceof Error ? error.message : String(error)}` },
          "line-comment batch send failed — an unresolved send stays discovery-only",
        );
        emitPublicationEvent(queue, db, waitUntil, row.payload, "line", "send_failed", error instanceof Error ? error.message : String(error));
      } finally {
        if (outcome !== "unknown") {
          try {
            await releaseLineDispatch(db, row.id, lease, now(), outcome === "sent");
          } catch (error) {
            log.warn(
              { event: "ops_lifecycle_line_release_failed", detail: `publication=${row.id}: ${error instanceof Error ? error.message : String(error)}` },
              "line-comment dispatch release failed — the recorded intent keeps the batch discovery-only",
            );
          }
        }
        if (terminalRefusal) {
          try {
            const captures = (await readLineBatchState(db, row.id)).captures;
            const settled = await recordLineDiscoveryFailure(db, row.id, "refused", captures, now(), 1);
            if (settled !== null && settled.unresolvable) {
              log.warn(
                { event: "ops_lifecycle_line_unresolvable", detail: `publication=${row.id} reason=refused attempts=${settled.attempts}` },
                "line-comment batch left the recovery set — GitHub deterministically rejected its review validation (HTTP 422)",
              );
              emitPublicationEvent(queue, db, waitUntil, row.payload, "line", "unresolvable", "refused");
            }
          } catch (error) {
            log.warn(
              { event: "ops_lifecycle_line_retire_failed", detail: `publication=${row.id}: ${error instanceof Error ? error.message : String(error)}` },
              "line-comment batch retirement failed after HTTP 422 — the refusal outcome and dispatch release stand",
            );
          }
        }
      }
    }
    if (retired === 0) return;
  }
}

async function noteLineDiscoveryFailure(
  db: D1Like,
  row: PublicationRow,
  reason: LineDiscoveryFailure,
  observedCaptures: number,
  nowMs: number,
  maxAttempts: number,
  log: ReconcileLog,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  queue: DiagnosticQueue,
): Promise<boolean> {
  const settled = await recordLineDiscoveryFailure(db, row.id, reason, observedCaptures, nowMs, maxAttempts);
  if (settled === null || !settled.unresolvable) return false;
  log.warn(
    {
      event: "ops_lifecycle_line_unresolvable",
      detail: `publication=${row.id} reason=${reason} attempts=${settled.attempts}`,
    },
    "line-comment batch left the recovery set — its remote batch cannot be read back",
  );
  emitPublicationEvent(queue, db, waitUntil, row.payload, "line", "unresolvable", reason);
  return true;
}

function lineInputOf(row: PublicationRow): PostPreparedLineCommentsInput {
  const scope = row.payload.scope;
  return {
    installationId: scope.installationId,
    owner: scope.owner,
    repo: scope.repo,
    prNumber: scope.prNumber,
    headSha: row.payload.headSha,
    round: row.payload.round,
    publicationId: row.id,
    intents: row.payload.lineIntents,
  };
}

type AdmittedAttempt =
  | { kind: "check"; attemptId: string }
  | { kind: "no-check" }
  | { kind: "unresolved"; reason: string };

async function admittedAttemptOf(db: D1Like, admittedAttemptId: string | undefined): Promise<AdmittedAttempt> {
  if (admittedAttemptId === undefined) {
    return { kind: "unresolved", reason: "the staged payload records no admitted attempt (pre-binding row)" };
  }
  const launch = await db
    .prepare(`SELECT attempt_key, attempt_generation FROM review_launches WHERE attempt_id = ?`)
    .bind(admittedAttemptId)
    .first<{ attempt_key: string | null; attempt_generation: number | null }>();
  if (launch === null) return { kind: "unresolved", reason: `admitted attempt ${admittedAttemptId} has no launch row` };
  if (launch.attempt_key === null || launch.attempt_generation === null) return { kind: "no-check" };
  const check = await db
    .prepare(`SELECT id FROM review_checks WHERE attempt_key = ? AND generation = ?`)
    .bind(launch.attempt_key, launch.attempt_generation)
    .first<{ id: string }>();
  if (check === null) {
    return { kind: "no-check" };
  }
  return { kind: "check", attemptId: check.id };
}

async function sendPreparedPublication(
  db: D1Like,
  now: () => number,
  budget: RunBudget,
  resolved: Extract<ReviewerResolution, { kind: "ok" }>,
  row: PublicationRow,
  log: ReconcileLog,
  summary: LifecycleReconcileSummary,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  queue: DiagnosticQueue,
  proofClock: (() => number) | undefined,
): Promise<void> {
  const scope = row.payload.scope;
  if (resolved.paused) return;
  const createdMs = await getPublicationCreatedMs(db, row.id);
  if (createdMs === null || now() - createdMs < PREPARED_SEND_MIN_AGE_MS) return;
  if (!canSpend(budget, now(), PLAN_REQUESTS + SEND_REQUESTS, true)) return;
  let plan: UpsertPlan;
  try {
    plan = await resolved.reviewer.planReviewUpsert({
      installationId: scope.installationId,
      owner: scope.owner,
      repo: scope.repo,
      prNumber: scope.prNumber,
    });
  } catch {
    return;
  }
  if (plan.action === "update" && plan.round - 1 >= row.payload.round) {
    const superseded = await supersedePublication(
      db,
      row.id,
      `a newer publication round (${plan.round - 1}) already owns the PR surface`,
      now(),
    );
    if (superseded) {
      log.warn(
        { event: "ops_lifecycle_publication_superseded", detail: `publication=${row.id} round=${row.payload.round}` },
        "stale prepared publication superseded — never sent over a newer round",
      );
      emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "superseded");
    }
    return;
  }
  const degradedTarget =
    row.payload.kind === "degraded" && row.payload.targetCommentId !== null
      ? { scope, commentId: row.payload.targetCommentId }
      : null;
  let degradedTargetLease: Lease | null = null;
  if (degradedTarget !== null) {
    degradedTargetLease = await claimDegradedTarget(db, {
      ...degradedTarget,
      holder: `recovery-degraded:${row.id}`,
      nowMs: now(),
    });
    if (degradedTargetLease === null) {
      log.warn(
        { event: "ops_lifecycle_degraded_target_busy", detail: `publication=${row.id} comment=${degradedTarget.commentId}` },
        "degraded target is held by its cleanup or unresolved — no send",
      );
      emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "target_busy");
      return;
    }
  }
  const lease = await claimPublication(db, row.id, HOLDER, now(), "prepared");
  if (lease === null) {
    if (degradedTarget !== null && degradedTargetLease !== null) {
      await releaseDegradedTarget(db, { ...degradedTarget, lease: degradedTargetLease, nowMs: now(), keep: false });
    }
    return;
  }
  try {
    const admitted = await admittedAttemptOf(db, row.payload.admittedAttemptId);
    if (admitted.kind === "unresolved") {
      throw new PublicationAuthorityUnavailable(`${admitted.reason} — nothing was sent`);
    }
    const target = {
      appId: scope.appId,
      installationId: scope.installationId,
      owner: scope.owner,
      repo: scope.repo,
      prNumber: scope.prNumber,
      headSha: row.payload.headSha,
      round: row.payload.round,
      targetCommentId: row.payload.targetCommentId,
      body: row.payload.body,
      publicationId: row.id,
      journalClaim: lease,
      githubAppId: resolved.githubAppId,
      appLogin: resolved.botLogin,
      ...(admitted.kind === "check" ? { attemptId: admitted.attemptId } : {}),
    };
    let commentId: number;
    if (row.payload.kind === "degraded") {
      const sent = await resolved.reviewer.postPreparedDegraded(target);
      commentId = sent.commentId ?? 0;
    } else {
      const sent = await resolved.reviewer.postPreparedReview(target);
      commentId = sent.commentId;
    }
    const confirmedAt = now();
    const recorded = await recordPublicationProof(
      db,
      row.id,
      lease,
      {
        publicationId: row.id,
        scope,
        headSha: row.payload.headSha,
        kind: row.payload.kind,
        round: row.payload.round,
        commentId,
        bodySha256: row.payload.bodySha256,
        confirmedMs: confirmedAt,
      },
      { ...(proofClock === undefined ? {} : { atMs: proofClock }) },
    );
    if (!recorded) {
      await settleFailedPublicationAttempt(db, now, budget.settings, row, lease, "proof persistence rejected the confirmation", summary, true);
      return;
    }
    emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "sent");
    const at = now();
    const tail = await settlementTailStatements(db, row, at);
    const applied = await applyPublishedLifecycle(db, row.id, lease, at, now, () => tail);
    if (applied) {
      summary.applied += 1;
      return;
    }
    await settleFailedPublicationAttempt(db, now, budget.settings, row, lease, "post-proof apply did not complete", summary, false);
  } catch (error) {
    if (error instanceof PublicationAuthorityUnavailable) {
      const restored = await releaseUnspentPublicationClaim(db, row.id, lease, now());
      if (!restored) {
        summary.errors += 1;
        log.warn(
          { event: "ops_lifecycle_publication_claim_restore_missed", detail: `publication=${row.id}` },
          "action contended by another lane and the claim had already moved — row left to its current owner",
        );
        emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "claim_moved");
        return;
      }
      log.info(
        { event: "ops_lifecycle_publication_authority_busy", detail: `publication=${row.id}: ${error.message}` },
        "publication action held by another lane — no send, claim returned, row stays due",
      );
      emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "authority_busy");
      return;
    }
    if (error instanceof PreparedSendRejected) {
      const marked = await markPublicationFailed(db, row.id, lease, error.message, now());
      if (marked) {
        const attemptId = row.payload.admittedAttemptId ?? row.payload.attemptId;
        if (attemptId !== undefined && attemptId.length > 0) {
          const failureCode = await readRecordedFailureCode(db, attemptId);
          await refundPlatformFaultExecution(db, {
            attemptId,
            failureCode,
            now: new Date(now()),
          });
        }
        log.warn(
          { event: "ops_lifecycle_publication_failed", detail: `publication=${row.id}: ${error.message}` },
          "prepared publication definitively rejected before send — recorded failed, never re-sent",
        );
        emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "failed");
      }
      summary.errors += 1;
      return;
    }
    if (isBudgetRefusal(error)) {
      const restored = await releaseUnspentPublicationClaim(db, row.id, lease, now());
      if (!restored) {
        summary.errors += 1;
        log.warn(
          { event: "ops_lifecycle_publication_claim_restore_missed", detail: `publication=${row.id}` },
          "budget refusal hit a claim that had already moved — row left to its current owner",
        );
        emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "claim_moved");
        return;
      }
      log.warn(
        { event: "ops_lifecycle_publication_budget_refused", detail: `publication=${row.id}` },
        "publication send refused before dispatch — claim released, row stays due, no attempt spent",
      );
      emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "budget_refused");
      return;
    }
    // Record what the dispatch proved BEFORE the row's own transition: a
    // completed exchange (a 502 included) is quiescent, a lost response is
    // possibly-sent, and only the durable fact may later certify absence.
    await recordDispatchFact(db, row, lease, dispatchFactOfSendFailure(error), now());
    await settleFailedPublicationAttempt(db, now, budget.settings, row, lease, error instanceof Error ? error.message : String(error), summary, true);
  } finally {
    if (degradedTarget !== null && degradedTargetLease !== null) {
      await releaseDegradedTarget(db, { ...degradedTarget, lease: degradedTargetLease, nowMs: now(), keep: false });
    }
  }
}

/**
 * Return the claim of a scan the run budget refused (§8.1): no request was
 * dispatched by the refused call, so neither the automatic attempt nor the
 * user trigger unit may be spent, and the row stays due for the next pass.
 */
async function refundRefusedPublicationScan(
  db: D1Like,
  row: PublicationRow,
  lease: Lease,
  reason: string,
  summary: LifecycleReconcileSummary,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  queue: DiagnosticQueue,
  nowMs: number,
): Promise<void> {
  const refunded = await refundPublicationRecoveryClaim(db, {
    publicationId: row.id, lease, reason, nowMs,
  });
  if (refunded) summary.errors += 1;
  emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "budget_refused");
}

/**
 * Exact discovery for an uncertain publication (recovery architecture §5
 * step 3 / §6). The action is claimed through the recovery fence, then the
 * durable payload identity is observed in full. Only one exact hit is
 * adoptable: it records the adoption candidate and the proof, then reuses the
 * existing idempotent apply. Anything else defers and sends nothing — this
 * slice never authorizes a republish.
 */
async function discoverUncertainPublication(
  db: D1Like,
  now: () => number,
  budget: RunBudget,
  resolved: Extract<ReviewerResolution, { kind: "ok" }>,
  row: PublicationRow,
  log: ReconcileLog,
  summary: LifecycleReconcileSummary,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  queue: DiagnosticQueue,
  proofClock: (() => number) | undefined,
): Promise<void> {
  const scope = row.payload.scope;
  if (!canSpend(budget, now(), DISCOVERY_REQUESTS, true)) return;
  // A3: a new comment id may only be claimed as a create when THIS certificate
  // already authorized a send. `send_authorized_ms` is that durable fact
  // (written by `authorizePublicationRepublish`, cleared only by a refund that
  // proves nothing was dispatched or by a fresh certificate); it is INDEPENDENT
  // of the adoption candidate and of `recovery_action`, so it survives the
  // candidate write, a failed proof write, a crash and every discovery retry.
  // The claim is fenced on the selected action generation.
  const claim = await claimPublicationRecovery(db, {
    publicationId: row.id,
    holder: HOLDER,
    nowMs: now(),
    expectedActionEpoch: row.actionGeneration,
  });
  if (claim === null) return;
  const lease = claim.lease;
  // The selector snapshot is a CANDIDATE. Between selection and claim another
  // holder may have proven or applied this row; only the row read after the
  // claim decides what this holder does next (§4.3).
  const current = await readPublication(db, row.id);
  if (current === null) return;
  if (current.phase === "failed" || current.phase === "applied" || current.phase === "superseded") return;
  if (current.proof !== null) {
    // A proven row needs its local apply, never another observation: applying
    // under this claim also lands the terminal action for the adoption.
    await applyProvenPublication(db, now, current, lease, summary, waitUntil, queue);
    return;
  }
  row = current;
  // A certificate that ALREADY AUTHORIZED a create lets discovery adopt the
  // comment that create left behind when its response was lost (the
  // certified-absent target was replaced by a new comment id). A merely
  // certified (`ready-to-send`), expired or never-authorized row may not claim
  // a new id: `action='sending'` + `action_success='republished'` is the
  // durable mark authorization leaves, and a refund clears both.
  const absence = await readPublicationAbsence(db, row.id);
  const createAuthorized =
    row.sendAuthorizedMs !== null &&
    absence !== null &&
    authorizedDispatchOperation(absence) === "create";
  let observation: PublicationObservation;
  try {
    observation = await resolved.reviewer.observePublication({
      installationId: scope.installationId,
      owner: scope.owner,
      repo: scope.repo,
      prNumber: scope.prNumber,
      githubAppId: resolved.githubAppId,
      publicationId: row.id,
      headSha: row.payload.headSha,
      kind: row.payload.kind,
      round: row.payload.round,
      targetCommentId: row.payload.targetCommentId,
      body: row.payload.body,
      bodySha256: row.payload.bodySha256,
      deadlineMs: budget.deadline,
      ...(createAuthorized ? { authorizedCreate: true } : {}),
    });
  } catch (error) {
    if (isBudgetRefusal(error)) {
      await refundRefusedPublicationScan(db, row, lease, "observation refused by the run budget", summary, waitUntil, queue, now());
      return;
    }
    // A read failure proves nothing about the remote effect: stay unconfirmed.
    await settleFailedPublicationAttempt(
      db, now, budget.settings, row, lease,
      `observation failed: ${error instanceof Error ? error.message : String(error)}`,
      summary, true,
    );
    return;
  }
  // A budget refusal is an admission outcome, never a failed attempt (§8.1):
  // the whole scan (walk + stability re-pass + target/head reads) may not fit
  // this pass even when one page's reservation did. Return the unit and stay
  // due. A row that can never fit the ROUND cap is parked with its reason.
  if ((observation.kind === "unavailable" && observation.reason === "budget-refused")
      || (observation.kind === "incomplete" && observation.reason === "budget-spent")) {
    const declaredPages = observation.evidence.declaredPages ?? null;
    const needed = declaredPages === null
      ? null
      : publicationScanReservationRequests(declaredPages, row.payload.targetCommentId !== null);
    if (needed !== null && needed > budget.settings.lifecycleMaxRequests) {
      await markPublicationLocalError(
        db, row.id, lease,
        giveUpLine(scope, row.id, row.attempts,
          `scan needs ${needed} requests for ${declaredPages} pages, above the ${budget.settings.lifecycleMaxRequests}-request round cap`),
        now(),
      );
      summary.errors += 1;
      return;
    }
    await refundRefusedPublicationScan(db, row, lease, "scan budget refused before completion", summary, waitUntil, queue, now());
    return;
  }
  // Absence is a DECISION, not a failure (§3.2/§5 step 4): it needs a complete
  // stable walk with zero exact/conflicting candidates AND a durable quiescent
  // dispatch fact. Anything less stays unconfirmable and sends nothing.
  if (observation.kind === "absent") {
    const dispatch = publicationDispatchFact(row);
    if (dispatch === null) {
      log.info(
        { event: "ops_lifecycle_publication_unconfirmed", detail: `publication=${row.id} observation=absent dispatch-unproven` },
        "absence observation without a quiescent dispatch fact — no certificate, no send",
      );
      emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "discovery_deferred", "dispatch-unproven");
      await settleFailedPublicationAttempt(
        db, now, budget.settings, row, lease,
        "exact discovery observed no publication but the prior dispatch is not proven quiescent",
        summary, true,
      );
      return;
    }
    const certificate = await absenceCertificateOf(row, lease, claim.action.generation, observation.evidence, dispatch);
    if (await recordPublicationAbsence(db, row.id, lease, certificate, now())) {
      log.info(
        { event: "ops_lifecycle_publication_absence", detail: `publication=${row.id} digest=${certificate.evidenceDigest}` },
        "authoritative absence certified — one stored-payload republish is now authorized-eligible",
      );
      emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "discovery_deferred", "confirmed-absent");
      // The certificate is durable and this claim is still live; the send runs
      // in its own fenced step, so a crash between the two is recoverable by
      // `republishStoredPayload` on the next pass.
      await republishStoredPayload(db, now, budget, resolved, row, log, summary, waitUntil, queue, proofClock, lease, false);
      return;
    }
    // The evidence/lease/action moved under this holder: stale, never a send.
    summary.errors += 1;
    emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "claim_moved");
    return;
  }
  if (observation.kind !== "found") {
    const detail = `${observation.kind}:${observation.reason}`;
    log.info(
      { event: "ops_lifecycle_publication_unconfirmed", detail: `publication=${row.id} observation=${detail}` },
      "exact discovery did not find this publication — no send, row stays unconfirmable",
    );
    emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "discovery_deferred", detail);
    await settleFailedPublicationAttempt(
      db, now, budget.settings, row, lease,
      `exact discovery found no adoptable publication (${detail})`,
      summary, true,
    );
    return;
  }
  const candidate = await markPublicationAdoptionCandidate(db, row.id, lease, now());
  if (!candidate) {
    // The lease/action moved after the observation: that result is stale and
    // must not be converted into proof by this holder.
    summary.errors += 1;
    emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "claim_moved");
    return;
  }
  const confirmedAt = now();
  const recorded = await recordPublicationProof(
    db,
    row.id,
    lease,
    {
      publicationId: row.id,
      scope,
      headSha: row.payload.headSha,
      kind: row.payload.kind,
      round: row.payload.round,
      commentId: observation.commentId,
      bodySha256: row.payload.bodySha256,
      confirmedMs: confirmedAt,
    },
    { ...(proofClock === undefined ? {} : { atMs: proofClock }) },
  );
  if (!recorded) {
    // Remote fact is found, local proof is not: rediscover next pass, never resend.
    await settleFailedPublicationAttempt(
      db, now, budget.settings, row, lease,
      "proof persistence rejected the discovered publication",
      summary, true,
    );
    return;
  }
  log.info(
    { event: "ops_lifecycle_publication_adopted", detail: `publication=${row.id} comment=${observation.commentId}` },
    "exact publication adopted without mutation",
  );
  emitPublicationEvent(queue, db, waitUntil, row.payload, "publication", "discovered");
  // Proof is already durable: from here EVERY failure is an apply failure, not
  // a discovery one, so it takes the proven-apply lane and can never be capped
  // into local-error.
  await applyProvenPublication(db, now, row, lease, summary, waitUntil, queue);
}

/**
 * Translate the observer's own evidence record into the durable absence
 * certificate (§3.2). Every field comes from the observation; nothing is
 * inferred, and the dispatch fact is the one the sender durably recorded.
 */
async function absenceCertificateOf(
  row: PublicationRow,
  lease: Lease,
  generation: number,
  evidence: PublicationObservationEvidence,
  dispatch: { state: PublicationDispatchState; evidence: string },
): Promise<PublicationAbsenceEvidence> {
  const conflictCount = (reasons: readonly string[]): number =>
    evidence.conflicts.filter((conflict) => reasons.includes(conflict.reason)).length;
  const digest = await sha256Hex(
    JSON.stringify([
      row.id, evidence.scope.owner, evidence.scope.repo, evidence.scope.prNumber,
      evidence.observedAtMs, evidence.pagesRead, evidence.commentsRead,
      evidence.headSha, evidence.bodySha256, dispatch.state,
      evidence.target.state, evidence.target.bodySha256,
      evidence.exactCandidateIds, evidence.conflicts,
    ]),
  );
  return {
    publicationId: row.id,
    scope: row.payload.scope,
    headSha: row.payload.headSha,
    kind: row.payload.kind,
    round: row.payload.round,
    targetCommentId: row.payload.targetCommentId,
    bodySha256: row.payload.bodySha256,
    observationId: `${row.id}:${evidence.observedAtMs}:${evidence.pagesRead}:${evidence.commentsRead}`,
    observedMs: evidence.observedAtMs,
    claimEpoch: lease.epoch,
    actionGeneration: generation,
    appId: row.payload.scope.appId,
    provenance: `rest:performed_via_github_app:${evidence.app.githubAppId}`,
    dispatch,
    coverage: {
      pages: evidence.pagesRead,
      complete: evidence.coverage === "complete",
      finalCount: evidence.commentsRead,
      stable: evidence.finalPageStable,
    },
    // A create publication has no target to update, so a complete walk
    // satisfies absence. An update accepts exactly two authoritative target
    // shapes: the target gone, or the target still holding the VERIFIED
    // previous round (the observer only reports `previous-round` when its
    // provenance is our App and its round is this round minus one).
    targetObservation:
      row.payload.targetCommentId === null || evidence.target.state === "missing"
        ? "absent"
        : evidence.target.state === "previous-round"
          ? "expected-previous-target"
          : "present-other",
    // The certified target CONTENT: the dispatch re-verifies it, so a
    // same-round in-place rewrite cannot be overwritten by this certificate.
    targetBodySha256: evidence.target.bodySha256 ?? null,
    candidates: {
      exact: evidence.exactCandidateIds.length,
      samePublicationId: conflictCount(["same-publication-id"]),
      sameTarget: conflictCount(["target-changed", "target-mismatch"]),
      newerRound: conflictCount(["newer-round"]),
      foreignApp: conflictCount(["foreign-app"]),
    },
    evidenceDigest: digest,
  };
}

/**
 * The single authorized stored-payload republish (§5 steps 4–7). It consumes a
 * DURABLE absence certificate and sends the immutable payload verbatim — the
 * same publication id, body, target, round and digest, with no new row, no
 * round increment, no model call and no usage write.
 *
 * The fence chain is: claim (fresh epoch, certificate still fresh and the row
 * still quiescent) → authorization (`ready-to-send` → `sending`, digest must
 * match) → dispatch guard (holder/epoch/expiry re-verified immediately before
 * the create/update). A lost response becomes `unknown` and the action returns
 * to discovery; the same action never sends twice.
 */
async function republishStoredPayload(
  db: D1Like,
  now: () => number,
  budget: RunBudget,
  resolved: Extract<ReviewerResolution, { kind: "ok" }>,
  row: PublicationRow,
  log: ReconcileLog,
  summary: LifecycleReconcileSummary,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  queue: DiagnosticQueue,
  proofClock: (() => number) | undefined,
  held?: Lease,
  rediscoverWhenStale = true,
): Promise<void> {
  if (resolved.paused) return;
  if (!canSpend(budget, now(), SEND_REQUESTS, true)) return;
  // The certificate is the authorization token AND the operation binding:
  // without one there is nothing to authorize, and with one the send may only
  // perform the create/update it certified (recovery §5 step 6).
  const current = await readPublication(db, row.id);
  if (current === null || current.action !== "ready-to-send") return;
  const certificate = await readPublicationAbsence(db, current.id);
  if (certificate === null) return;
  // Either this holder still owns the discovery claim that produced the
  // certificate, or a later pass takes the row under a fresh epoch. The
  // certificate stays pinned to the generation that observed it; the send
  // right is granted only under the live lease this holder owns.
  const lease = held ?? (await claimPublicationRepublish(db, { publicationId: current.id, holder: HOLDER, nowMs: now() }));
  if (lease === null) {
    // A stored certificate that is no longer usable (stale, a moved generation
    // or a lost claim) must not strand the row in `ready-to-send`: fall back to
    // discovery, which re-observes under its own fence before any new
    // certificate exists. `rediscoverWhenStale` stops the two steps recursing.
    if (rediscoverWhenStale) {
      await discoverUncertainPublication(db, now, budget, resolved, current, log, summary, waitUntil, queue, proofClock);
    }
    return;
  }
  const authorized = await authorizePublicationRepublish(db, current.id, lease, certificate.evidenceDigest, now());
  if (authorized === null) {
    // Evidence, generation or lease moved: refuse, never send.
    summary.errors += 1;
    emitPublicationEvent(queue, db, waitUntil, current.payload, "publication", "claim_moved");
    return;
  }
  const scope = current.payload.scope;
  const target = {
    appId: scope.appId,
    installationId: scope.installationId,
    owner: scope.owner,
    repo: scope.repo,
    prNumber: scope.prNumber,
    headSha: current.payload.headSha,
    round: current.payload.round,
    targetCommentId: current.payload.targetCommentId,
    body: current.payload.body,
    publicationId: current.id,
    journalClaim: lease,
    githubAppId: resolved.githubAppId,
    appLogin: resolved.botLogin,
    // The ONE operation this certificate authorizes; the sender re-verifies
    // the head and target shape at dispatch and refuses to swap it.
    authorizedDispatch: {
      operation: authorizedDispatchOperation(certificate),
      evidenceDigest: certificate.evidenceDigest,
      targetBodySha256: certificate.targetBodySha256,
    },
  };
  let commentId: number;
  try {
    if (current.payload.kind === "degraded") {
      const sent = await resolved.reviewer.postPreparedDegraded(target);
      commentId = sent.commentId ?? 0;
    } else {
      const sent = await resolved.reviewer.postPreparedReview(target);
      commentId = sent.commentId;
    }
  } catch (error) {
    if (error instanceof PublicationDispatchDrift) {
      // The certified remote state moved (head, target or operation). The
      // certificate may not authorize a different operation: drop it and let
      // discovery re-observe. A refused update (403/404) DID reach GitHub, so
      // its attempt is charged — only a typed zero-dispatch refusal returns it.
      const fact = error.dispatched
        ? dispatchFactOfSendFailure(error)
        : { state: "zero-dispatch" as const, evidence: error.message };
      await refundRepublishAuthorization(db, current.id, lease, error.message, now(), {
        rediscover: true,
        dispatch: fact,
        refundAttempts: !error.dispatched,
      });
      summary.errors += 1;
      log.warn(
        { event: "ops_lifecycle_republish_drift", detail: `publication=${current.id}: ${error.message}` },
        "certified dispatch state moved — certificate dropped, rediscovery required",
      );
      emitPublicationEvent(queue, db, waitUntil, current.payload, "publication", "discovery_deferred", "certificate-drift");
      return;
    }
    if (error instanceof PublicationDeadlineSpent || error instanceof PublicationAuthorityUnavailable) {
      // A typed zero-dispatch stop: no request left the Worker. Refund and
      // return to a fenced recoverable state, never `unknown`.
      await refundRepublishAuthorization(db, current.id, lease, error.message, now());
      log.warn(
        { event: "ops_lifecycle_republish_refunded", detail: `publication=${current.id}: ${error.message}` },
        "republish refused before dispatch — attempt refunded, no send",
      );
      emitPublicationEvent(queue, db, waitUntil, current.payload, "publication", "budget_refused");
      return;
    }
    if (isBudgetRefusal(error)) {
      await refundRepublishAuthorization(db, current.id, lease, "request budget exhausted before dispatch", now());
      emitPublicationEvent(queue, db, waitUntil, current.payload, "publication", "budget_refused");
      return;
    }
    if (error instanceof PreparedSendRejected) {
      // A definitive target/authority rejection: zero dispatch, refund, and
      // the action stays recoverable rather than terminal.
      await refundRepublishAuthorization(db, current.id, lease, error.message, now());
      summary.errors += 1;
      emitPublicationEvent(queue, db, waitUntil, current.payload, "publication", "failed", error.message);
      return;
    }
    // Possibly sent: record the dispatch fact, go `unknown`, and require a new
    // complete discovery before any second send.
    const fact = dispatchFactOfSendFailure(error);
    await settlePublicationDispatch(db, current.id, lease, fact, now());
    await settleFailedPublicationAttempt(
      db, now, budget.settings, row, lease,
      `republish response uncertain (${fact.state}): ${error instanceof Error ? error.message : String(error)}`,
      summary, true,
    );
    return;
  }
  if (commentId <= 0) {
    // A response without a usable id is an unprovable publication, not a
    // success: record it as possibly sent and rediscover.
    const fact = { state: "completed" as const, evidence: "response carried no usable comment id" };
    await settlePublicationDispatch(db, current.id, lease, fact, now());
    await settleFailedPublicationAttempt(
      db, now, budget.settings, row, lease,
      "republish returned no usable comment id — proof not recorded, rediscovery required",
      summary, true,
    );
    return;
  }
  const confirmedAt = now();
  const recorded = await recordPublicationProof(
    db,
    current.id,
    lease,
    {
      publicationId: current.id,
      scope,
      headSha: current.payload.headSha,
      kind: current.payload.kind,
      round: current.payload.round,
      commentId,
      bodySha256: current.payload.bodySha256,
      confirmedMs: confirmedAt,
    },
    { ...(proofClock === undefined ? {} : { atMs: proofClock }) },
  );
  if (!recorded) {
    // The remote effect exists but proof is not local: stay unconfirmed and
    // rediscover. Never send again inside this action.
    await settleFailedPublicationAttempt(
      db, now, budget.settings, row, lease,
      "republish proof persistence rejected the confirmed publication",
      summary, true,
    );
    return;
  }
  log.info(
    { event: "ops_lifecycle_publication_republished", detail: `publication=${current.id} comment=${commentId}` },
    "stored payload republished once under the certified absence",
  );
  emitPublicationEvent(queue, db, waitUntil, current.payload, "publication", "sent");
  await applyProvenPublication(db, now, current, lease, summary, waitUntil, queue);
}

/** Persist what a failed dispatch proved. The dispatch fact never changes the
 *  phase/recovery decision that follows, so a store refusal is not escalated:
 *  the row's own transition already carries the uncertainty. */
async function recordDispatchFact(
  db: D1Like,
  row: PublicationRow,
  lease: Lease,
  fact: { state: PublicationDispatchState; evidence: string },
  nowMs: number,
): Promise<void> {
  await settlePublicationDispatch(db, row.id, lease, fact, nowMs);
}

async function settleFailedPublicationAttempt(
  db: D1Like,
  now: () => number,
  settings: ReconcileValues,
  row: PublicationRow,
  lease: Lease,
  reason: string,
  summary: LifecycleReconcileSummary,
  uncertain: boolean,
): Promise<void> {
  // The claim already counted this attempt in the row. Re-read it and settle
  // against the lane's OWN persisted count: a snapshot plus one would charge
  // two units and compare the user lane against the automatic cap, closing a
  // retriggered row after its first failure (§8.1/§8.3).
  const current = await readPublication(db, row.id);
  if (current === null) {
    summary.errors += 1;
    return;
  }
  const triggered = current.triggerArmed;
  const attemptsAfter = triggered ? current.triggerAttempts : current.attempts;
  const maxAttempts = triggered
    ? current.triggerMaxAttempts ?? settings.lifecycleTriggerMaxAttempts
    : settings.lifecycleMaxAttempts;
  if (attemptsAfter >= maxAttempts) {
    const giveUp = giveUpLine(current.payload.scope, current.id, attemptsAfter, reason);
    if (triggered) {
      // The user lane parks as `blocked`: inspectable, and a new accepted
      // trigger may re-arm it with its own fresh budget.
      await recordPublicationActionOutcome(db, current.id, lease, "blocked", giveUp, now());
    } else {
      await markPublicationLocalError(db, current.id, lease, giveUp, now());
    }
    summary.errors += 1;
    return;
  }
  const nextAttemptMs = now() + backoffFor(attemptsAfter);
  const deferred = uncertain
    ? await markPublicationUnknown(db, current.id, lease, nextAttemptMs, reason, now())
    : await deferPublicationRecovery(db, current.id, lease, nextAttemptMs, reason, now());
  if (deferred && uncertain) summary.unknown += 1;
  summary.errors += 1;
}


async function reconcileResolutions(
  env: ScheduledEnv,
  db: D1Like,
  now: () => number,
  budget: RunBudget,
  reviewerFactory: ReviewerFactory,
  transport: ReconcileTransport,
  reviewerCache: Map<string, Promise<ReviewerResolution>>,
  log: ReconcileLog,
  summary: LifecycleReconcileSummary,
): Promise<void> {
  const rows = await listResolutionRecovery(db, now(), budget.settings.lifecycleSelectLimit, budget.settings.lifecycleMaxAttempts);
  for (const { associationId, scope } of rows) {
    if (!canSpend(budget, now(), budget.settings.lifecycleThreadOperationRequests, false)) return;
    summary.examined += 1;
    const resolved = await reviewerForPair(db, env, scope, now, reviewerFactory, transport, reviewerCache, log, summary);
    if (resolved.kind === "unavailable") continue;
    const work = await getResolutionRecoveryRow(db, associationId);
    if (work === null) continue;
    let verified;
    try {
      verified = JSON.parse(work.verifiedJson);
    } catch {
      await markResolutionLocalError(db, associationId, giveUpLine(work.scope, associationId, work.attempts, "stored verified snapshot is unreadable"), now());
      summary.errors += 1;
      continue;
    }
    try {
      const outcome = await resolved.reviewer.resolveFindingThread({ scope, associationId, verified });
      switch (outcome.kind) {
        case "resolved":
          summary.resolved += 1;
          break;
        case "abandoned":
          break;
        case "needs-recheck":
          await recordNeedsRecheck(db, associationId, `resolve deferred to the next real review: ${outcome.reason}`, now());
          summary.unknown += 1;
          break;
        case "retry":
          await settleFailedResolveAttempt(db, now, budget.settings.lifecycleMaxAttempts, associationId, work, outcome.reason, summary);
          break;
      }
    } catch (error) {
      await settleFailedResolveAttempt(db, now, budget.settings.lifecycleMaxAttempts, associationId, work, error instanceof Error ? error.message : String(error), summary);
    }
  }
}

async function settleFailedResolveAttempt(
  db: D1Like,
  now: () => number,
  maxAttempts: number,
  associationId: string,
  work: { scope: Scope; attempts: number },
  reason: string,
  summary: LifecycleReconcileSummary,
): Promise<void> {
  const attemptsAfter = work.attempts + 1;
  if (attemptsAfter >= maxAttempts) {
    await markResolutionLocalError(db, associationId, giveUpLine(work.scope, associationId, attemptsAfter, reason), now());
    summary.errors += 1;
    return;
  }
  const nextAttemptMs = now() + backoffFor(attemptsAfter);
  const deferred = await deferResolutionRecovery(db, associationId, nextAttemptMs, reason, now());
  if (deferred) summary.errors += 1;
}
