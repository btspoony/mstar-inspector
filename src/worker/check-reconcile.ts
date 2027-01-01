import { getReconcileSettings } from "../dashboard/runtime-config-store";
import {
  RECONCILE_REQUEST_ESTIMATES,
  checkLanesMustRotate,
  checkOwedLaneReserve,
  publicationTriggerBudgetOf,
  type ReconcileValues,
} from "../contracts/reconcile-settings";
import type { ScheduledEnv } from "./env";
import type { Scope } from "../../packages/shared/src/recheck-wire";
import { clearCheckOwed, clearConcludedCheckOwed, deferCheckWithOwed } from "../pipeline/review-attempt";
import { readCheckLaneRotation, writeCheckLaneRotation, type CheckLane } from "../store/check-lane-rotation";
import type { D1Like } from "../store/types";
import {
  attachCheckRunId,
  CHECK_BACKOFF_MS,
  CHECK_NAME,
  CHECK_RECOVERY_LEASE_MS,
  checkSuspensionKindOf,
  checkSuspensionReason,
  claimCheckRecovery,
  deferCheckRecovery,
  dropCheckCorrection,
  linkCheckPublication,
  type CheckAttempt,
  type CheckConclusion,
  type CheckRemote,
  getCheckAttempt,
  getCheckOwnership,
  listCheckReconcileBatch,
  listReenableableCheckPairs,
  markCheckLocalError,
  parkCheckCorrection,
  readPublicationProof,
  readPublishedReview,
  readTerminalDispatch,
  recordCheckObservation,
  repairCheckPublicationLink,
  reenableChecksForApps,
  releaseCheckClaim,
  releaseExpiredCheckClaim,
  replaceCheckCorrection,
  reopenTerminalCorrection,
  setCheckDesired,
  setCheckDesiredIfStopEvidenceUnchanged,
  suspendCheckForPause,
  suspendCheckRecovery,
} from "../store/review-checks";
import type {
  CheckDesired,
  CheckFailureStatus,
  CheckIdentity,
  CheckOwnership,
  Lease,
  PublicationProof,
  PublishedReview,
} from "../store/review-checks";
import {
  readInputRefusalForCheck,
  readReviewAttemptIdForCheck,
  readStopEvidenceForCheck,
  type KnownInputRefusal,
  type KnownStop,
  type StopEvidenceSnapshot,
} from "../store/review-route-store";
import { appendAttemptEvents } from "../store/attempt-log-store";
import { EVENT_WRITE_WAIT_MS } from "../contracts/log-event";
import { writeWorkerLog } from "../observability/workers-log";
import { readAttemptEventClock } from "../pipeline/sandbox-observer";
import {
  createDiagnosticQueue,
  enqueueDiagnostic,
  type DiagnosticQueue,
} from "../pipeline/review-attempt-execution";
import {
  findPublicationJournal,
  PUBLICATION_HANDOFF_PHASES,
  PUBLICATION_PROOF_WAIT_PHASES,
  rearmPublicationFromTrigger,
} from "../store/finding-lifecycle";
import {
  CHECK_SUMMARIES,
  CheckRequestNotDispatched,
  createCheckLifecycle,
  decideConclusion,
  isRequestNotDispatched,
  readCheckExecutor,
  type CheckExecutor,
  type ChecksAdapter,
  type ReviewGate,
} from "../pipeline/checks";
import type { ReviewCommenter } from "../pipeline/comment";
import { createReviewCommenter, safeDeploymentMode } from "../pipeline/comment";
import {
  checkGateOf,
  readEffectiveTargetSettings,
  type ReviewTargetRow,
} from "../dashboard/targets-store";
import { createSecretbox } from "../dashboard/secretbox";
import { getCheckBudgets } from "../dashboard/runtime-config-store";
import { sha256Hex } from "../pipeline/review-threads";
import type { ReconcileTransport } from "./lifecycle-reconcile";
import {
  bindCheckRecoveryOwedCheckAttempt,
  listCheckRecoveryOwed,
  manualRerunRequestIdFromTrigger,
  markCheckRecoveryOwedAttempt,
  recordCheckRecoveryOwedRetry,
  resolveCheckRecoveryOwed,
  upgradeCheckRecoveryOwedTarget,
} from "../store/check-recovery-owed";
import { reconcileOrphanedManualRerunClaims } from "../store/review-rerun-claims";


export type CheckReconcileSummary = {
  examined: number;
  completed: number;
  unconfirmed: number;
  suspended: number;
  gaveUp: number;
  errors: number;
  deferred: number;
};

const CREDENTIAL_REQUESTS = RECONCILE_REQUEST_ESTIMATES.credentials;

const HOLDER = "check-reconcile";


/** Structured log (warn for failures, one info summary line). */
export type CheckReconcileLog = {
  warn: (fields: { event: string; detail: string }, msg?: string) => void;
  info: (fields: Record<string, unknown>, msg?: string) => void;
};

export const defaultCheckReconcileLog: CheckReconcileLog = {
  warn: (fields, msg) => writeWorkerLog("warn", fields, msg),
  info: (fields, msg) => writeWorkerLog("info", fields, msg),
};

/**
 * The per-request bound contract (§7.11): the same shape the M8 lane hands to
 * its reviewer factory, so both independent reconcilers enforce one contract.
 */
export type CheckTransport = ReconcileTransport;

/** Why a pair's Check credential path cannot be used (spec §7.6). */
export type CheckCredentialReason = "missing" | "deleted" | "disabled" | "decrypt-failed" | "identity-mismatch";

export type CheckCredentialResolution =
  | {
      kind: "ok";
      adapter: ChecksAdapter;
      paused: boolean;
    }
  | {
      kind: "unavailable";
      reason: CheckCredentialReason;
      credentialFingerprint?: string;
    };

/**
 * Exact `(app_id, installation_id)` credential routing for the Check lane.
 * The production implementation is the §7.6 chain — routing gates → decrypt →
 * the ONE `createReviewCommenter` construction point per pair per run (whose
 * `checks: "write"` mint and Checks client are the §7.9 adapter) → live
 * `GET /app` identity proof. No second `createAppAuth`, no second client.
 */
export type CheckCredentialFactory = (input: {
  db: D1Like;
  env: ScheduledEnv;
  scope: Scope;
  now: () => number;
  transport: CheckTransport;
  updateBudgetMs?: number;
}) => Promise<CheckCredentialResolution>;

export type CheckReconcileDeps = {
  now?: () => number;
  credentials?: CheckCredentialFactory;
  log?: CheckReconcileLog;
  fetchImpl?: typeof fetch;
  /**
   * The scheduled invocation's lifetime hook: a diagnostic write that outlives
   * this pass still finishes. Never awaited on the lane.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
};

type CheckRecoveryOutcome =
  | "concluded"
  | "deferred_pending_publication"
  | "deferred_paused"
  | "deferred_dispatch_pending"
  | "deferred_budget"
  | "deferred_recovery"
  | "correction_dropped"
  | "correction_held"
  | "correction_replaced"
  | "correction_reopened"
  | "correction_remote_replacement_planned"
  | "unconfirmed"
  | "stop_unreadable"
  | "gave_up"
  | "row_failed"
  | "claim_moved";

/**
 * One pass's diagnostic context: the frozen-pair reader answers once per Check
 * row, and every write is scheduled on one tail so fact order is write order.
 */
type CheckEventContext = {
  db: D1Like;
  waitUntil?: (promise: Promise<unknown>) => void;
  attemptIds: Map<string, Promise<string | null>>;
  /** This reconcile invocation's diagnostic queue; never the isolate's. */
  queue: DiagnosticQueue;
};

/** One pass's diagnostic queue, allocated with its context. */
function checkEventContext(
  db: D1Like,
  waitUntil?: (promise: Promise<unknown>) => void,
): CheckEventContext {
  return { db, waitUntil, attemptIds: new Map(), queue: createDiagnosticQueue() };
}

/**
 * What a cataloged Check fact states. `desired` is the intent the row held at
 * the fact, `observed` is a REMOTE conclusion only — a locally recomputed
 * conclusion is never `observed` — and `conclusion_unproven` is null unless
 * the fact is a conclusion.
 */
type CheckFact = {
  desired: CheckDesired | null;
  observed: string | null;
  failure_status: CheckFailureStatus | null;
  conclusion_unproven: boolean | null;
};

const NO_CHECK_FACT: CheckFact = {
  desired: null,
  observed: null,
  failure_status: null,
  conclusion_unproven: null,
};

/** The fact a frozen intent states; `observed` is the remote conclusion or null. */
function frozenCheckFact(
  frozen: CheckConclusion,
  observed: string | null,
  /** `true` for a failure exit: the remote never CONFIRMED this conclusion. */
  conclusionUnproven: boolean,
): CheckFact {
  return {
    desired: frozen.desired,
    observed,
    failure_status: frozen.failureStatus ?? null,
    conclusion_unproven: conclusionUnproven,
  };
}

function reviewAttemptIdOf(ctx: CheckEventContext, checkId: string): Promise<string | null> {
  const cached = ctx.attemptIds.get(checkId);
  if (cached !== undefined) return cached;
  // The pending lookup is shared: a second fact for the same Check joins it.
  // A failed or slow read is not evidence of a pair, so it answers `null` — and
  // it can never hold the pass's tail past the diagnostic budget.
  const lookup = boundedReviewAttemptId(ctx.db, checkId);
  ctx.attemptIds.set(checkId, lookup);
  return lookup;
}

async function boundedReviewAttemptId(db: D1Like, checkId: string): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { promise: bound, resolve } = Promise.withResolvers<null>();
    timer = setTimeout(() => resolve(null), EVENT_WRITE_WAIT_MS);
    const answer = await Promise.race([
      readReviewAttemptIdForCheck(db, checkId).catch(() => null),
      bound,
    ]);
    return answer ?? null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One cataloged Check fact. The read and the write run INSIDE the tail, so a
 * later fact never commits before an earlier one; `ts_ms` is fixed at
 * submission. `appendAttemptEvents` never throws, so a fault can never change
 * the pass, and the write is registered with the invocation, never awaited on
 * the lane.
 */
function emitCheckEvent(
  ctx: CheckEventContext,
  checkId: string,
  outcome: CheckRecoveryOutcome,
  fact: CheckFact = NO_CHECK_FACT,
  extra: Record<string, unknown> = {},
): void {
  // The fact's time is fixed at submission, not when the writer reaches it.
  const submittedAt = Date.now();
  const settled = enqueueDiagnostic(ctx.queue, async () => {
    try {
      const attemptId = await reviewAttemptIdOf(ctx, checkId);
      // A known attempt shares the Workflow's logical clock: its persisted
      // floor outranks a frozen or lagging wall clock. A null identity keeps
      // submission time (there is no attempt clock to join).
      const floor = attemptId === null ? null : await readAttemptEventClock(ctx.db, attemptId, null);
      const tsMs = floor === null ? submittedAt : Math.max(submittedAt, floor + 1);
      await appendAttemptEvents(ctx.db, [
        {
          source: "check",
          event: "check_recovery_finished",
          attempt_id: attemptId,
          workflow_instance: attemptId,
          ts_ms: tsMs,
          data: {
            check_id: checkId,
            outcome,
            desired: fact.desired,
            observed: fact.observed,
            failure_status: fact.failure_status,
            conclusion_unproven: fact.conclusion_unproven,
            ...extra,
          },
        },
      ]);
    } catch {
      // The diagnostic never changes the pass.
    }
  });
  ctx.waitUntil?.(settled);
}


type CheckRoutingRow = {
  id: string;
  github_app_id: number;
  status: string;
  deleted_at: string | null;
  review_enabled: number;
  private_key_enc: string;
};

async function checkRoutingRow(db: D1Like, appId: string, installationId: number): Promise<CheckRoutingRow | null> {
  return db
    // shortcut: tenant-bypass — check credential routing by exact (app_id,
    // installation_id); returns no tenant-facing field. Upgrade: tenant-filter it
    // once check reconciliation becomes workspace-scoped.
    .prepare(
      `SELECT ga.id AS id, ga.github_app_id AS github_app_id, ga.status AS status,
              ga.deleted_at AS deleted_at, ga.review_enabled AS review_enabled,
              ga.private_key_enc AS private_key_enc
       FROM github_app_installations ai
       JOIN github_apps ga ON ga.id = ai.app_id
       WHERE ai.app_id = ? AND ai.installation_id = ?`,
    )
    .bind(appId, installationId)
    .first<CheckRoutingRow>();
}

/**
 * The production Check credential factory: the same §7.6 gates M8 applies
 * (missing mapping / soft-deleted / disabled → `unavailable`, no GitHub), the
 * encrypted-envelope decrypt, and the single purpose-scoped commenter whose
 * `checks` adapter is the only mint surface. The live identity probe proves the
 * routed `github_app_id` is the App these credentials actually authenticate
 * as before any Check request is allowed.
 *
 * Pause (`review_enabled = 0`) does NOT make the pair unusable — credentials
 * are still minted so the lane can adopt and terminalize a Check that already
 * exists — but the flag rides the resolution because §7.6 forbids a paused App
 * from producing a NEW Check. The lane, not this factory, owns that gate.
 */
export const productionCheckCredentials: CheckCredentialFactory = async ({ db, env, scope, now, transport, updateBudgetMs }) => {
  const row = await checkRoutingRow(db, scope.appId, scope.installationId);
  if (row === null) return { kind: "unavailable", reason: "missing" };
  if (row.deleted_at !== null) return { kind: "unavailable", reason: "deleted" };
  if (row.status !== "active") return { kind: "unavailable", reason: "disabled" };
  const credentialFingerprint = await sha256Hex(row.private_key_enc);
  try {
    const pem = await createSecretbox(env.DASHBOARD_ENCRYPTION_KEY).decryptSecret(
      row.private_key_enc,
      `github_apps.private_key_enc:${row.id}`,
    );
    const commenter: ReviewCommenter = createReviewCommenter(
      { APP_ID: String(row.github_app_id), PRIVATE_KEY: pem },
      {
        db,
        nowMs: now,
        fetchImpl: transport.fetchImpl,
        checksUpdateBudgetMs: updateBudgetMs,
        deploymentMode: safeDeploymentMode(env.DEPLOYMENT_MODE),
      },
    );
    const identity = (await commenter.getAppIdentity?.()) ?? null;
    if (identity === null || identity.githubAppId !== row.github_app_id) {
      return { kind: "unavailable", reason: "identity-mismatch", credentialFingerprint };
    }
    const adapter = commenter.checks;
    if (adapter === undefined) return { kind: "unavailable", reason: "decrypt-failed", credentialFingerprint };
    return { kind: "ok", adapter, paused: row.review_enabled === 0 };
  } catch {
    return { kind: "unavailable", reason: "decrypt-failed", credentialFingerprint };
  }
};

const UNAVAILABLE_REASON_TEXT: Record<CheckCredentialReason, string> = {
  missing: "mapping missing",
  deleted: "deleted",
  disabled: "disabled",
  "decrypt-failed": "credential decrypt failed",
  "identity-mismatch": "live App identity does not match the routed github_app_id",
};


type RunBudget = {
  settings: ReconcileValues;
  spent: number;
  deadline: number;
  rowSpent: number;
  rowActive: boolean;
  refused: boolean;
  /** Requests/time held for the owed lane while ordinary lanes run. */
  reservedRequests: number;
  reservedMs: number;
};

function canSpend(budget: RunBudget, nowMs: number, cost: number, rowScoped: boolean): boolean {
  if (budget.spent + cost > budget.settings.checkMaxRequests - budget.reservedRequests) return false;
  if (nowMs + budget.reservedMs >= budget.deadline) return false;
  if (rowScoped && budget.rowActive && budget.rowSpent + cost > budget.settings.checkRowMaxRequests) return false;
  return true;
}

/**
 * True when an ordinary lane must hand the round over: the debt's reserved
 * window has opened. `reservedMs` is 0 for owed and for rotating passes, so
 * this never cuts a pass that owns the whole round.
 *
 * shortcut: one non-interruptible local DB statement can still overrun the
 * window; every step BOUNDARY yields, a single statement cannot be preempted.
 * Upgrade: if a slow statement must be hard-bounded (needs a statement deadline).
 */
function outOfOrdinaryTime(budget: RunBudget, nowMs: number): boolean {
  return budget.reservedMs > 0 && nowMs >= budget.deadline - budget.reservedMs;
}

function reserve(budget: RunBudget, cost: number): void {
  budget.spent += cost;
  if (budget.rowActive) budget.rowSpent += cost;
}

function buildTransport(budget: RunBudget, now: () => number, fetchImpl: typeof fetch = fetch): CheckTransport {
  // A request started by an ordinary lane must also FINISH before the owed
  // lane's reserved window: the timeout is clamped to that boundary, not only
  // to the round deadline.
  const usableDeadline = (): number => budget.deadline - budget.reservedMs;
  const boundMs = (): number => Math.max(1, Math.min(budget.settings.checkPerRequestMs, usableDeadline() - now()));
  return {
    boundMs,
    fetchImpl: (input, init) => {
      if (!canSpend(budget, now(), 1, true)) {
        budget.refused = true;
        return Promise.reject(
          new CheckRequestNotDispatched(
            `check recovery request budget exhausted (spent=${budget.spent}/${budget.settings.checkMaxRequests}, row=${budget.rowSpent}/${budget.settings.checkRowMaxRequests}) — request not dispatched; work stays due`,
          ),
        );
      }
      reserve(budget, 1);
      const timeout = AbortSignal.timeout(boundMs());
      const signal = init?.signal == null ? timeout : AbortSignal.any([init.signal, timeout]);
      return fetchImpl(input, { ...init, signal });
    },
  };
}

function backoffFor(attemptsAfter: number): number {
  const index = Math.min(Math.max(attemptsAfter - 1, 0), CHECK_BACKOFF_MS.length - 1);
  return CHECK_BACKOFF_MS[index]!;
}

function giveUpLine(scope: Scope, workId: string, attempts: number, reason: string): string {
  return `gave up after ${attempts} attempts (app=${scope.appId}, installation=${scope.installationId}, owner=${scope.owner}, repo=${scope.repo}, pr=${scope.prNumber}, work=${workId}): ${reason}`;
}

/**
 * §7.2 owed-Check lane: an accepted trigger whose Check could not be created,
 * concluded or linked leaves one durable obligation. This bounded pass
 * discharges it at the authoritative head. Duplicate safety comes from durable
 * facts, never from this pass's own memory: an existing Check linked to the
 * publication resolves the row outright, and a known attempt id resolves it
 * too, so the mint happens at most once per obligation.
 */
/**
 * The exact target of a debt whose head WAS known when it settled: the
 * publication journal at that exact head names the row. There is no watermark
 * fallback — a later PR head may belong to another commit and must never be
 * used to guess this trigger's target.
 */
async function resolveOwedCheckTarget(
  db: D1Like,
  scope: Scope,
  headSha: string,
): Promise<{ publicationId: string } | null> {
  const journal = await findPublicationJournal(db, {
    scope,
    headSha,
    phases: [...PUBLICATION_HANDOFF_PHASES, "applied"],
    order: "newest",
  });
  return journal === null ? null : { publicationId: journal.id };
}

async function reconcileRecoveryDebt(
  env: ScheduledEnv,
  db: D1Like,
  now: () => number,
  budget: RunBudget,
  transport: CheckTransport,
  credentials: CheckCredentialFactory,
  cache: Map<string, Promise<CheckCredentialResolution>>,
  log: CheckReconcileLog,
  summary: CheckReconcileSummary,
  updateBudgetMs: number | undefined,
): Promise<{ examined: number; resolved: number }> {
  const out = { examined: 0, resolved: 0 };
  const debts = await listCheckRecoveryOwed(db, now(), budget.settings.checkSelectLimit);
  for (const debt of debts) {
    budget.rowSpent = 0;
    budget.refused = false;
    budget.rowActive = true;
    out.examined += 1;
    try {
      const nowMs = now();
      const retryAt = (): number => now() + backoffFor(debt.attempts + 1);

      // §7.2: a debt advances only from the identity that was knowable when
      // its trigger settled. A head unknown THEN is never inferred from a later
      // watermark (it may be another commit): only a reliable re-delivery of
      // this exact trigger can upgrade it.
      let publicationId = debt.publicationId;
      const headSha = debt.headSha;
      if (headSha === null) {
        await markCheckRecoveryOwedAttempt(db, debt.id, {
          createState: "not-sent",
          alert:
            `check recovery owed: trigger ${debt.triggerId} settled before its head was knowable — ` +
            "no later watermark is used to guess the target; only a reliable re-delivery of this trigger can create the Check (operator action required)",
          nextAttemptMs: now() + backoffFor(debt.attempts + 1),
          nowMs: now(),
        });
        continue;
      }
      if (publicationId === null) {
        const exact = await resolveOwedCheckTarget(db, {
          appId: debt.appId,
          installationId: debt.installationId,
          owner: debt.owner,
          repo: debt.repo,
          prNumber: debt.prNumber,
        }, headSha);
        if (exact === null) {
          await markCheckRecoveryOwedAttempt(db, debt.id, {
            createState: "not-sent",
            alert:
              `check recovery owed: the exact publication at ${headSha.slice(0, 7)} is not journaled yet ` +
              `for ${debt.owner}/${debt.repo}#${debt.prNumber} (trigger ${debt.triggerId}) — no Check is created on a guessed target`,
            nextAttemptMs: now() + backoffFor(debt.attempts + 1),
            nowMs: now(),
          });
          continue;
        }
        publicationId = exact.publicationId;
        await upgradeCheckRecoveryOwedTarget(db, debt.id, { publicationId, headSha, nowMs: now() });
      }

      // §7.2: the action the user requested is re-executed FIRST, idempotently
      // through its own audit, before any Check work. A link fault has no
      // action debt of its own (a double fault is stored as a sibling row).
      if (debt.cause !== "link-failed" && publicationId !== null) {
        const triggerBudget = publicationTriggerBudgetOf(budget.settings);
        try {
          const retried = await rearmPublicationFromTrigger(db, {
            publicationId,
            scope: {
              appId: debt.appId,
              installationId: debt.installationId,
              owner: debt.owner,
              repo: debt.repo,
              prNumber: debt.prNumber,
            },
            triggerId: debt.triggerId,
            actor: null,
            nowMs: now(),
            maxAttempts: triggerBudget.maxAttempts,
            cooldownMs: triggerBudget.cooldownMs,
          });
          if (debt.cause === "store-fault") {
            await recordCheckRecoveryOwedRetry(db, debt.id, {
              cause: retried.kind === "refused" ? "refused" : "coalesced",
              alert:
                retried.kind === "refused"
                  ? `check recovery owed: trigger re-arm retry refused (${retried.reason}); no new review was run`
                  : retried.kind === "deferred"
                    ? `check recovery owed: trigger re-arm retry cools down until ${retried.nextMs}`
                    : `check recovery owed: trigger re-arm retry ${retried.kind}; the Check is still owed`,
              nextAttemptMs: retried.kind === "deferred" ? retried.nextMs : retryAt(),
              nowMs: now(),
            });
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          if (debt.cause === "store-fault") {
            await recordCheckRecoveryOwedRetry(db, debt.id, {
              cause: "store-fault",
              alert: `check recovery owed: trigger re-arm retry failed (${detail}) — it will be retried`,
              nextAttemptMs: retryAt(),
              nowMs: now(),
            }).catch(() => false);
          } else {
            await markCheckRecoveryOwedAttempt(db, debt.id, {
              createState: "not-sent",
              alert: `check recovery owed: trigger re-arm retry failed (${detail}) — the action debt is retried before any Check`,
              nextAttemptMs: retryAt(),
              nowMs: now(),
            }).catch(() => false);
          }
          // The ACTION debt survives: a pass without a persisted retry outcome
          // must never fall through to a Check resolution or mint.
          continue;
        }
      }

      // Discharge is proven by THIS debt's own Check identity, never by "some
      // Check is linked to the publication": another trigger's Check cannot
      // answer this trigger.
      if (debt.checkAttemptId !== null) {
        const own = await getCheckAttempt(db, debt.checkAttemptId);
        // No row yet means the crash landed before the claim: the persisted id
        // is still claimable, and the create below reuses it unchanged.
        if (own === null) {
          // fall through to the claim with the exact persisted identity
        } else {
          const exactLinked = own.publicationId === publicationId && own.identity.headSha === headSha;
          // A terminal row with no link may be repaired only when its head is
          // the exact one this debt resolved to.
          const repairable =
            !exactLinked &&
            own.publicationId === null &&
            own.identity.headSha === headSha &&
            own.terminalMs !== null;
          if (exactLinked || repairable) {
            let resumed = own;
            if (repairable) {
              if (!(await repairCheckPublicationLink(db, own.identity.attemptId, publicationId, headSha, nowMs))) {
                await markCheckRecoveryOwedAttempt(db, debt.id, {
                  createState: "known",
                  alert: `check recovery owed: recorded Check ${own.identity.attemptId} could not be linked to ${publicationId} at ${headSha.slice(0, 7)} — the debt stays visible; operator action required`,
                  nextAttemptMs: now() + backoffFor(debt.attempts + 1),
                  nowMs: now(),
                });
                continue;
              }
              resumed = (await getCheckAttempt(db, own.identity.attemptId)) ?? own;
            }
            // The durable correction-owed state IS the Check row's own
            // correction columns. A terminal row (whose proof may contradict
            // it) goes through the existing proof-based terminal path, whose
            // tri-state separates "decided" from "could not decide"; a row
            // whose correction is already pending resumes that correction. The
            // debt closes only after a definite decision and no pending
            // correction — a crash anywhere replays through this branch.
            let undetermined = false;
            if (resumed.terminalMs !== null) {
              const outcome = await reopenTerminalCheck(
                env, db, now, budget, transport, credentials, cache, resumed, log, summary,
                updateBudgetMs, checkEventContext(db, undefined),
              );
              undetermined = outcome === "undetermined";
            } else if (resumed.correctionDesired !== null) {
              await reconcileCheckAttempt(
                env, db, now, budget, transport, credentials, cache, resumed, log, summary,
                updateBudgetMs, true, checkEventContext(db, undefined),
              );
            }
            if (undetermined) {
              await markCheckRecoveryOwedAttempt(db, debt.id, {
                createState: "known",
                alert: `check recovery owed: recorded Check ${resumed.identity.attemptId} could not decide its late correction (proof/gate/App read unavailable) — the debt stays due and the same row is retried`,
                nextAttemptMs: now() + backoffFor(debt.attempts + 1),
                nowMs: now(),
              });
              continue;
            }
            const after = await getCheckAttempt(db, resumed.identity.attemptId);
            if (
              after !== null &&
              (after.correctionDesired !== null ||
                (resumed.terminalMs !== null && after.terminalMs === null))
            ) {
              // Still a pending correction, or the resume did not conclude:
              // never clear the obligation on a half state.
              await markCheckRecoveryOwedAttempt(db, debt.id, {
                createState: "known",
                alert:
                  after.correctionDesired !== null
                    ? `check recovery owed: recorded Check ${resumed.identity.attemptId} still owes a correction after the resume — the debt stays due and the same row is retried`
                    : `check recovery owed: recorded Check ${resumed.identity.attemptId} was reopened but its conclusion is not durable yet — the debt stays due and the same row is retried`,
                nextAttemptMs: now() + backoffFor(debt.attempts + 1),
                nowMs: now(),
              });
              continue;
            }
            if (await resolveCheckRecoveryOwed(db, debt.id, resumed.identity.attemptId, nowMs)) out.resolved += 1;
            continue;
          }
          if (own.terminalMs !== null) {
            // Unlinked terminal on another head/publication: never rewritten.
            await markCheckRecoveryOwedAttempt(db, debt.id, {
              createState: "known",
              alert: `check recovery owed: recorded Check ${own.identity.attemptId} ended without a provable publication link (publication ${own.publicationId ?? "none"}, head ${own.identity.headSha.slice(0, 7)}) — the debt stays visible; operator action required to repair or replace it`,
              nextAttemptMs: now() + backoffFor(debt.attempts + 1),
              nowMs: now(),
            });
            continue;
          }
          // Still unlinked and live: adopt it below by its exact identity.
        }
      }

      // Keep going: later debts may be dischargeable from local facts alone.
      if (!canSpend(budget, now(), CREDENTIAL_REQUESTS + 2, true)) continue;
      const scope: Scope = {
        appId: debt.appId,
        installationId: debt.installationId,
        owner: debt.owner,
        repo: debt.repo,
        prNumber: debt.prNumber,
      };
      const resolution = await credentialsForPair(
        db, env, scope, now, budget, transport, credentials, cache, log, summary, updateBudgetMs,
      );
      if (resolution.kind !== "ok") {
        await markCheckRecoveryOwedAttempt(db, debt.id, {
          createState: "not-sent",
          alert: `check recovery owed: ${UNAVAILABLE_REASON_TEXT[resolution.reason]} — no Check created yet; the publication recovery is unaffected`,
          nextAttemptMs: now() + backoffFor(debt.attempts + 1),
          nowMs: now(),
        });
        continue;
      }
      const routing = await checkRoutingRow(db, debt.appId, debt.installationId);
      if (routing === null) {
        await markCheckRecoveryOwedAttempt(db, debt.id, {
          createState: "not-sent",
          alert: "check recovery owed: no App routing row — no Check created",
          nextAttemptMs: now() + backoffFor(debt.attempts + 1),
          nowMs: now(),
        });
        continue;
      }
      if (!canSpend(budget, now(), 2, true)) continue;
      const lifecycle = createCheckLifecycle({
        db,
        nowMs: now,
        getAdapter: (candidate) =>
          candidate.appId === scope.appId && candidate.installationId === scope.installationId
            ? resolution.adapter
            : null,
        // Creation needs no gate; the Check lane's own next pass reads it.
        getCheckGate: async () => null,
      });
      // Persist the identity BEFORE the remote create: a crash after the run is
      // created (and possibly linked/released) replays this exact row.
      const plannedAttemptId = debt.checkAttemptId ?? crypto.randomUUID();
      if (debt.checkAttemptId === null) {
        await bindCheckRecoveryOwedCheckAttempt(db, debt.id, {
          checkAttemptId: plannedAttemptId,
          publicationId,
          headSha,
          nowMs: now(),
        });
      }
      let handle: { attemptId: string; lease: Lease } | null = null;
      try {
        handle = await lifecycle.begin({
          scope,
          githubAppId: routing.github_app_id,
          headSha,
          triggeredBy: debt.triggeredBy,
          action: debt.action,
          rerunRequestId: manualRerunRequestIdFromTrigger(debt.triggeredBy, debt.triggerId),
          attemptId: plannedAttemptId,
          executionDeadlineMs: now() + CHECK_RECOVERY_LEASE_MS,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        await markCheckRecoveryOwedAttempt(db, debt.id, {
          createState: "unknown",
          alert: `check recovery owed: Check create faulted (${detail}) — a remote run may exist; the next pass adopts before creating`,
          nextAttemptMs: now() + backoffFor(debt.attempts + 1),
          nowMs: now(),
        });
        continue;
      }
      if (handle === null) {
        await markCheckRecoveryOwedAttempt(db, debt.id, {
          createState: debt.checkAttemptId === null ? "not-sent" : "sending",
          alert:
            debt.checkAttemptId === null
              ? "check recovery owed: the Check lane refused the mint (no claim) — retrying on its backoff"
              : `check recovery owed: recorded Check ${plannedAttemptId} is not adoptable yet — the Check lane concludes it`,
          nextAttemptMs: now() + backoffFor(debt.attempts + 1),
          nowMs: now(),
        });
        continue;
      }
      const mintedAt = now();
      if (!(await linkCheckPublication(db, handle.attemptId, handle.lease, publicationId, mintedAt))) {
        await markCheckRecoveryOwedAttempt(db, debt.id, {
          createState: "known",
          checkAttemptId: handle.attemptId,
          alert: "check recovery owed: the Check exists but its publication link was fenced off — the Check lane adopts it by id",
          nextAttemptMs: now() + backoffFor(debt.attempts + 1),
          nowMs: now(),
        });
        continue;
      }
      await deferCheckRecovery(
        db,
        handle.attemptId,
        handle.lease,
        {
          state: "pending",
          nextAttemptMs: now() + CHECK_BACKOFF_MS[0]!,
          reason: "check created from trigger recovery debt",
        },
        now(),
      );
      if (await resolveCheckRecoveryOwed(db, debt.id, handle.attemptId, now())) out.resolved += 1;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const last = CHECK_BACKOFF_MS[CHECK_BACKOFF_MS.length - 1]!;
      await markCheckRecoveryOwedAttempt(db, debt.id, {
        createState: "unknown",
        alert: `check recovery owed: reconcile fault (${detail})`,
        nextAttemptMs: now() + last,
        nowMs: now(),
      }).catch(() => false);
      log.warn({ event: "ops_check_recovery_owed_failed", detail: `${debt.id}: ${detail}` }, "owed-Check reconciliation failed — the debt stays due");
    } finally {
      budget.rowActive = false;
    }
  }
  return out;
}

/**
 * One bounded M7 Check recovery pass. Never throws (the §7.11 composition
 * contract: each cron stage is caught independently — a throw here must never
 * escape into `scheduled`). Returns the per-outcome summary counts.
 */
export async function reconcileReviewChecks(
  env: ScheduledEnv,
  deps: CheckReconcileDeps = {},
): Promise<CheckReconcileSummary> {
  const log = deps.log ?? defaultCheckReconcileLog;
  const summary: CheckReconcileSummary = {
    examined: 0, completed: 0, unconfirmed: 0, suspended: 0, gaveUp: 0, errors: 0, deferred: 0,
  };
  try {
    const db = env.DB;
    if (!db) {
      log.warn(
        { event: "ops_check_reconcile_db_unbound", detail: "DB binding missing — check reconcile skipped" },
        "check reconcile skipped",
      );
      return summary;
    }
    const settings = await getReconcileSettings(db);
    if (settings.issue) log.warn({ event: "ops_check_reconcile_settings_degraded", detail: JSON.stringify(settings.issue) }, "check reconcile settings unavailable — using defaults");
    const now = deps.now ?? (() => Date.now());
    const checkBudgets = await getCheckBudgets(db);
    if (checkBudgets.degraded) {
      log.warn(
        {
          event: "ops_check_reconcile_budgets_degraded",
          detail: "check budgets unreadable — using the documented defaults",
        },
        "check reconcile budgets degraded",
      );
    }
    const budget: RunBudget = {
      settings: settings.values,
      spent: 0,
      deadline: now() + settings.values.checkRunBudgetMs,
      rowSpent: 0,
      rowActive: false,
      refused: false,
      reservedRequests: 0,
      reservedMs: 0,
    };
    const transport = buildTransport(budget, now, deps.fetchImpl);
    const credentials = deps.credentials ?? productionCheckCredentials;
    const credentialCache = new Map<string, Promise<CheckCredentialResolution>>();
    const events: CheckEventContext = checkEventContext(db, deps.waitUntil);
    // Hoisted so the claim reconcile respects the owed lane's protected floor
    // without reading the debt queue twice. No due debt leaves the full budget.
    // An unreadable debt probe must never abort the pass: continue as
    // no-known-debt and let the owed lane own its own retry/backoff.
    let dueDebt = false;
    try {
      dueDebt = (await listCheckRecoveryOwed(db, now(), 1)).length > 0;
    } catch (error) {
      log.warn(
        {
          event: "ops_check_recovery_owed_probe_failed",
          detail: error instanceof Error ? error.message : String(error),
        },
        "owed-Check debt probe failed — continuing without the owed reserve",
      );
    }
    const owedReserve = checkOwedLaneReserve(settings.values);
    const owedOwnsTheClock = owedReserve.ms >= settings.values.checkRunBudgetMs;
    let rotationFirst: CheckLane | null = null;
    if (dueDebt && checkLanesMustRotate(settings.values)) {
      const last = await readCheckLaneRotation(db);
      rotationFirst = owedOwnsTheClock
        ? last === "owed" ? "ordinary" : "owed"
        : last === "ordinary" ? "owed" : "ordinary";
    }
    // A rotating ordinary-first pass owns the whole round (reservedMs = 0), so
    // it keeps the full budget; owed-first and non-rotating due-debt passes
    // leave the owed lane's protected floor untouched.
    const claimReconcileDeadlineMs =
      budget.deadline -
      (dueDebt && rotationFirst !== "ordinary" ? owedReserve.ms : 0);

    try {
      // Same run budget and injected clock as ordinary/owed lanes: once the
      // deadline is spent (including the owed lane owning the whole clock)
      // this pass does no claim-reconcile D1 work at all.
      const reconciled = await reconcileOrphanedManualRerunClaims(db, {
        nowMs: now(),
        deadlineMs: claimReconcileDeadlineMs,
        clockMs: now,
      });
      if (reconciled.released > 0) {
        log.info(
          { event: "ops_check_manual_rerun_claims_reconciled", ...reconciled },
          "orphaned manual rerun claims reconciled",
        );
      }
    } catch (error) {
      log.warn(
        {
          event: "ops_check_manual_rerun_claims_failed",
          detail: error instanceof Error ? error.message : String(error),
        },
        "manual rerun claim reconciliation failed — claims stay for the next pass",
      );
    }

    // With a reserved debt window, EVERY ordinary step — not only a request —
    // must yield once the window opens: a local query or a slow re-enable probe
    // otherwise eats the debt's time.
    const ordinaryOpen = (): boolean => !outOfOrdinaryTime(budget, now());
    const runOrdinary = async (): Promise<void> => {
      if (!ordinaryOpen()) return;
      await reenableHealthyAppChecks(env, db, now, budget, credentials, transport, log, checkBudgets.updateMs);
      if (!ordinaryOpen()) return;
      await clearConcludedCheckOwed(db).catch(() => {});
      if (!ordinaryOpen()) return;
      const rows = await listCheckReconcileBatch(db, now(), budget.settings.checkMaxAttempts, budget.settings.checkSelectLimit);
      for (const row of rows) {
        if (!ordinaryOpen()) break;
        summary.examined += 1;
        budget.rowSpent = 0;
        budget.refused = false;
        budget.rowActive = true;
        try {
          await reconcileCheckAttempt(env, db, now, budget, transport, credentials, credentialCache, row, log, summary, checkBudgets.updateMs, false, events);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          summary.errors += 1;
          log.warn(
            {
              event: "ops_check_reconcile_row_failed",
              detail: `${row.identity.attemptId}: ${detail}`,
            },
            "check reconcile row failed — row left to its next due time",
          );
          emitCheckEvent(events, row.identity.attemptId, "row_failed", NO_CHECK_FACT, { detail });
        } finally {
          budget.rowActive = false;
        }
      }
    };
    const runOwed = async (): Promise<void> => {
      // The owed lane owns whatever the ordinary lanes left alone.
      budget.reservedRequests = 0;
      budget.reservedMs = 0;
      try {
        await reconcileRecoveryDebt(
          env, db, now, budget, transport, credentials, credentialCache, log,
          summary, checkBudgets.updateMs,
        );
      } catch (error) {
        log.warn(
          { event: "ops_check_recovery_owed_failed", detail: error instanceof Error ? error.message : String(error) },
          "owed-Check lane failed — its debts stay due",
        );
      }
    };

    if (rotationFirst !== null) {
      // The round cannot fund a cold row AND a debt: serve one lane per pass
      // and alternate, so neither a persistent backlog nor a steady ordinary
      // stream can starve the other. When the debt's time share is the whole
      // run, the SAME rotation applies with the whole round given to the first
      // lane: a cursor of `owed` gives ordinary the entire pass (so a persistent
      // backlog cannot lock ordinary out), anything else gives owed the pass.
      const first = rotationFirst;
      if (first === "ordinary") {
        budget.reservedRequests = 0;
        budget.reservedMs = 0;
        await runOrdinary();
        await runOwed();
      } else {
        // With the debt owning the clock the whole pass belongs to owed: its
        // floor is the entire round, and ordinary gets no window afterwards.
        if (owedOwnsTheClock) {
          budget.reservedRequests = settings.values.checkMaxRequests;
          budget.reservedMs = settings.values.checkRunBudgetMs;
        }
        await runOwed();
        if (owedOwnsTheClock) {
          budget.reservedRequests = settings.values.checkMaxRequests;
          budget.reservedMs = settings.values.checkRunBudgetMs;
        }
        await runOrdinary();
      }
      await writeCheckLaneRotation(db, first);
    } else {
      // Carve the owed lane's floor out before any ordinary work runs: a busy
      // ordinary batch must never leave a due debt unprocessed every pass. No
      // due debt means no share is held back, so ordinary work keeps the round.
      if (dueDebt) {
        budget.reservedRequests = owedReserve.requests;
        budget.reservedMs = owedReserve.ms;
      }
      await runOrdinary();
      await runOwed();
    }

    log.info({ event: "ops_check_reconcile", ...summary }, "check reconcile pass complete");
    return summary;
  } catch (error) {
    summary.errors += 1;
    log.warn(
      { event: "ops_check_reconcile_failed", detail: error instanceof Error ? error.message : String(error) },
      "check reconcile failed — retained rows stay due",
    );
    return summary;
  }
}

async function reenableHealthyAppChecks(
  env: ScheduledEnv,
  db: D1Like,
  now: () => number,
  budget: RunBudget,
  credentials: CheckCredentialFactory,
  transport: CheckTransport,
  log: CheckReconcileLog,
  updateBudgetMs: number | undefined,
): Promise<void> {
  if (outOfOrdinaryTime(budget, now())) return;
  const { results: suspended } = await db
    // shortcut: tenant-bypass — bounded reconciliation scan selecting ids only;
    // no tenant-facing field. Upgrade: tenant-filter it once check
    // reconciliation becomes workspace-scoped.
    .prepare(
      `SELECT DISTINCT rc.app_id AS app_id, rc.installation_id AS installation_id,
              CASE WHEN cur.id IS NULL OR (rc.installation_id, rc.app_id) > (cur.installation_id, cur.app_id)
                   THEN 0 ELSE 1 END AS wrapped
         FROM review_checks rc
         JOIN github_apps ga ON ga.id = rc.app_id
         LEFT JOIN check_reenable_cursor cur ON cur.id = 1
        WHERE rc.recovery_state = 'suspended'
          AND ga.status = 'active' AND ga.deleted_at IS NULL
        ORDER BY wrapped, rc.installation_id, rc.app_id
        LIMIT ?`,
    )
    .bind(budget.settings.checkSelectLimit)
    .all<{ app_id: string; installation_id: number }>();
  if (suspended.length === 0) return;

  const last = suspended[suspended.length - 1]!;
  await db
    .prepare(
      `INSERT INTO check_reenable_cursor (id, installation_id, app_id) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET installation_id = excluded.installation_id, app_id = excluded.app_id`,
    )
    .bind(last.installation_id, last.app_id)
    .run();

  const candidates: { appId: string; installationId: number; currentFingerprint: string | null }[] = [];
  for (const pair of suspended) {
    if (outOfOrdinaryTime(budget, now())) return;
    const routing = await checkRoutingRow(db, pair.app_id, pair.installation_id);
    const currentFingerprint = routing === null ? null : await sha256Hex(routing.private_key_enc);
    candidates.push({
      appId: pair.app_id,
      installationId: pair.installation_id,
      currentFingerprint,
    });
  }

  let resumable: { appId: string; installationId: number }[];
  try {
    resumable = await listReenableableCheckPairs(db, candidates);
  } catch (error) {
    log.warn(
      { event: "ops_check_reconcile_reenable_read_failed", detail: error instanceof Error ? error.message : String(error) },
      "check re-enable scan failed — suspended rows stay suspended",
    );
    return;
  }
  if (resumable.length === 0) return;

  const confirmed: { appId: string; installationId: number }[] = [];
  for (const pair of resumable) {
    if (outOfOrdinaryTime(budget, now())) break;
    const probe = await reenableProbe(db, env, pair, now, budget, transport, credentials, updateBudgetMs);
    if (probe.kind === "resume") confirmed.push(pair);
    else if (probe.kind === "resuspend") {
      const reason = checkSuspensionReason(
        probe.reason,
        `app ${UNAVAILABLE_REASON_TEXT[probe.reason]} — no Check mutation for (${pair.appId}, ${pair.installationId})`,
        probe.credentialFingerprint,
      );
      await suspendCheckRecovery(db, pair, reason, now());
    } else if (probe.kind === "refused") {
      log.warn(
        { event: "ops_check_reconcile_reenable_probe_deferred", detail: `pair=(${pair.appId}, ${pair.installationId})` },
        "re-enable probe deferred — budget refused before dispatch, prior state retained",
      );
    }
  }
  if (confirmed.length === 0) return;
  try {
    await reenableChecksForApps(db, confirmed, now());
  } catch (error) {
    log.warn(
      { event: "ops_check_reconcile_reenable_failed", detail: error instanceof Error ? error.message : String(error) },
      "check re-enable skipped — suspended rows stay suspended",
    );
  }
}

async function reenableProbe(
  db: D1Like,
  env: ScheduledEnv,
  pair: { appId: string; installationId: number },
  now: () => number,
  budget: RunBudget,
  transport: CheckTransport,
  credentials: CheckCredentialFactory,
  updateBudgetMs: number | undefined,
): Promise<
  | { kind: "resume" }
  | { kind: "unchanged" }
  | { kind: "refused" }
  | { kind: "resuspend"; reason: CheckCredentialReason; credentialFingerprint?: string }
> {
  const rows = await db
    // shortcut: tenant-bypass — per-pair Check resume probe selecting the kill
    // switch only; no tenant-facing field. Upgrade: tenant-filter it once the
    // check store becomes workspace-scoped.
    .prepare(
      `SELECT rc.last_error, ga.review_enabled
         FROM review_checks rc
         JOIN github_apps ga ON ga.id = rc.app_id
        WHERE rc.app_id = ? AND rc.installation_id = ? AND rc.recovery_state = 'suspended'`,
    )
    .bind(pair.appId, pair.installationId)
    .all<{ last_error: string | null; review_enabled: number }>();
  const kinds = rows.results.map((row) => checkSuspensionKindOf(row.last_error));
  if (rows.results.some((row, index) => kinds[index] === "paused" && row.review_enabled === 0)) {
    return { kind: "unchanged" };
  }
  if (kinds.length > 0 && kinds.every((kind) => kind === "disabled" || kind === "paused")) {
    return { kind: "resume" };
  }
  if (!canSpend(budget, now(), CREDENTIAL_REQUESTS, false)) return { kind: "refused" };
  budget.refused = false;
  try {
    const settled = await credentials({
      db,
      env,
      scope: { appId: pair.appId, installationId: pair.installationId, owner: "", repo: "", prNumber: 0 },
      now,
      transport,
      updateBudgetMs,
    });
    if (budget.refused) return { kind: "refused" };
    if (settled.kind === "ok") return { kind: "resume" };
    return {
      kind: "resuspend",
      reason: settled.reason,
      ...(settled.credentialFingerprint === undefined ? {} : { credentialFingerprint: settled.credentialFingerprint }),
    };
  } catch (error) {
    if (budget.refused || isRequestNotDispatched(error)) return { kind: "refused" };
    return { kind: "resuspend", reason: "decrypt-failed" };
  }
}

type TerminalCorrectionOutcome = "decided" | "reopened" | "undetermined";

async function reopenTerminalCheck(
  env: ScheduledEnv,
  db: D1Like,
  now: () => number,
  budget: RunBudget,
  transport: CheckTransport,
  credentials: CheckCredentialFactory,
  credentialCache: Map<string, Promise<CheckCredentialResolution>>,
  row: CheckAttempt,
  log: CheckReconcileLog,
  summary: CheckReconcileSummary,
  updateBudgetMs: number | undefined,
  events: CheckEventContext,
): Promise<TerminalCorrectionOutcome> {
  const attemptId = row.identity.attemptId;
  const scope = row.identity.scope;
  const publicationId = row.publicationId;
  // No publication: the terminal conclusion is the whole answer, decided.
  if (publicationId === null) return "decided";
  const proofRead = await readProof(db, row.identity, publicationId);
  // A read fault is NOT "nothing to correct"; the caller must keep the debt.
  if (proofRead.kind === "unreadable") return "undetermined";
  // No proof yet / a proof for another row: nothing can contradict the row.
  if (proofRead.kind !== "read") return "decided";
  if (outOfOrdinaryTime(budget, now())) return "undetermined";
  let unusable: CheckCredentialReason | null;
  try {
    unusable = await pairUnusableReason(db, scope);
  } catch {
    return "undetermined";
  }
  // Proof was read but no conclusion was decided: an App that cannot act right
  // now is NOT "nothing to correct". Keep the obligation until the App can.
  if (unusable !== null) return "undetermined";
  if (outOfOrdinaryTime(budget, now())) return "undetermined";
  const [gateRead, reviewRead] = await Promise.all([
    readRecoveryGate(db, scope),
    readRecoveryReview(db, row.identity, publicationId),
  ]);
  if (gateRead.kind !== "read" || reviewRead.kind !== "read") return "undetermined";
  if (outOfOrdinaryTime(budget, now())) return "undetermined";
  const owed = decideConclusion({
    proof: proofRead.proof,
    outcome: "expired",
    gate: gateRead.value,
    review: reviewRead.value,
    executor: await readCheckExecutor(db, scope, row.executorBotId),
  });
  if (outOfOrdinaryTime(budget, now())) return "undetermined";
  const reopenedNow = await reopenTerminalCorrection(db, attemptId, publicationId, owed.desired, now());
  // Either result may need another read to act on; past the window this pass
  // leaves it undetermined (the lease expires, the terminal row stays).
  if (outOfOrdinaryTime(budget, now())) return "undetermined";
  if (!reopenedNow) {
    // The CAS can refuse because the row no longer carries the unconfirmed
    // failure this correction targets: if it already concludes what the proof
    // decides, there is nothing to correct (decided); anything else is a
    // state we could not judge.
    const current = await getCheckAttempt(db, attemptId).catch(() => null);
    if (current !== null && current.terminalMs !== null && current.desired === owed.desired) {
      return "decided";
    }
    return "undetermined";
  }
  log.info(
    { event: "ops_check_terminal_correction_reopened", attempt_id: attemptId, publication_id: publicationId },
    "terminal Check reopened for its own publication's confirmed outcome — one revision",
  );
  emitCheckEvent(events, attemptId, "correction_reopened", {
    desired: owed.desired,
    observed: null,
    failure_status: owed.failureStatus ?? null,
    conclusion_unproven: null,
  });
  const reopened = await getCheckAttempt(db, attemptId);
  if (reopened === null) return "undetermined";
  await reconcileCheckAttempt(
    env, db, now, budget, transport, credentials, credentialCache, reopened, log, summary, updateBudgetMs,
    true, events,
  );
  return "reopened";
}

async function reconcileCheckAttempt(
  env: ScheduledEnv,
  db: D1Like,
  now: () => number,
  budget: RunBudget,
  transport: CheckTransport,
  credentials: CheckCredentialFactory,
  credentialCache: Map<string, Promise<CheckCredentialResolution>>,
  row: CheckAttempt,
  log: CheckReconcileLog,
  summary: CheckReconcileSummary,
  updateBudgetMs: number | undefined,
  correction = false,
  events: CheckEventContext,
): Promise<void> {
  const attemptId = row.identity.attemptId;
  const scope = row.identity.scope;

  if (outOfOrdinaryTime(budget, now())) return;
  if (row.terminalMs !== null) {
    await reopenTerminalCheck(env, db, now, budget, transport, credentials, credentialCache, row, log, summary, updateBudgetMs, events);
    return;
  }

  let isCorrection =
    correction ||
    (row.correctionGeneration === row.identity.generation && row.correctionDesired !== null);

  let proofPublicationId: string | null = row.publicationId;
  const beforeDeadline = now() < row.executionDeadlineMs;
  const pending = await probePendingPublication(db, row);
  if (outOfOrdinaryTime(budget, now())) return;
  if (pending.kind === "proven") proofPublicationId = pending.publicationId;
  else if (pending.kind === "pending" && proofPublicationId === null) {
    proofPublicationId = pending.publicationId;
  }
  const staleAbandoned =
    !isCorrection &&
    row.desired === "in_progress" &&
    pending.kind === "none" &&
    proofPublicationId === null &&
    (await isStaleAbandonedCheck(db, row));
  if (outOfOrdinaryTime(budget, now())) return;
  if (!isCorrection && beforeDeadline && row.desired !== "neutral" && !staleAbandoned) {
    const unusable = await pairUnusableReason(db, scope);
    if (outOfOrdinaryTime(budget, now())) return;
    if (unusable !== null) {
      await suspendUnusablePair(db, scope, unusable, undefined, now, log, summary);
      return;
    }
    const pendingWait =
      waitIsTerminal(pending, proofPublicationId) ||
      pending.kind === "pending" ||
      pending.kind === "unknown";
    const proofRead = pendingWait ? null : await readProof(db, row.identity, proofPublicationId);
    if (outOfOrdinaryTime(budget, now())) return;
    const waiting = pendingWait || proofRead === null || proofRead.kind !== "read";
    if (waiting) {
      const waitingLease = await claimCheckRecovery(db, attemptId, HOLDER, now(), budget.settings.checkMaxAttempts);
      if (waitingLease === null) return;
      // No send follows a proof wait; a claim won past the window is simply
      // left to expire rather than doing one more local write.
      if (outOfOrdinaryTime(budget, now())) return;
      const nextAttemptMs = Math.min(now() + CHECK_BACKOFF_MS[0]!, row.executionDeadlineMs);
      const rearmed = await deferCheckWithOwed(db, {
        checkAttemptId: attemptId,
        lease: waitingLease,
        nextAttemptMs,
        nowMs: now(),
        kind: "proof-wait",
      });
      if (!rearmed) return;
      summary.deferred += 1;
      log.info(
        {
          event: "check_recovery_deferred_pending_publication",
          attempt_id: attemptId,
          probe_state: pending.kind,
          ...(pending.kind === "pending" ? { phase: pending.phase } : {}),
          next_attempt_ms: nextAttemptMs,
        },
        "check recovery waiting for the publication proof — claim given back, no attempt spent",
      );
      emitCheckEvent(events, attemptId, "deferred_pending_publication", NO_CHECK_FACT);
      return;
    }
  }

  if (outOfOrdinaryTime(budget, now())) return;
  const resolved = await credentialsForPair(db, env, scope, now, budget, transport, credentials, credentialCache, log, summary, updateBudgetMs);
  if (resolved.kind !== "ok") return;
  // Do not claim a row whose work would land inside the debt's window.
  if (outOfOrdinaryTime(budget, now())) return;

  const claimed = await claimCheckRecovery(db, attemptId, HOLDER, now(), budget.settings.checkMaxAttempts);
  if (claimed === null) return;
  // Nothing has been sent or concluded; a claim that landed past the ordinary
  // window is left to its lease rather than starting a mutation.
  if (outOfOrdinaryTime(budget, now())) return;
  const lease: Lease = claimed;

  const owned = await getCheckOwnership(db, attemptId, lease, now());
  if (owned === null) return;
  // Past the claim, every further read must yield to the debt window: returning
  // stops all later reads/mutations, the lease simply expires (no extension,
  // no deferral), and the row stays due for the next pass.
  if (outOfOrdinaryTime(budget, now())) return;

  const current = await getCheckAttempt(db, attemptId);
  if (current === null) return;
  if (outOfOrdinaryTime(budget, now())) return;
  const attemptsBefore = current.attempts;

  const owedDesired =
    current.correctionGeneration === current.identity.generation ? current.correctionDesired : null;
  isCorrection = correction || owedDesired !== null;
  if (!correction && current.correctionGeneration !== null && owedDesired === null) {
    await parkCheckCorrection(
      db,
      attemptId,
      lease,
      `a correction owed for generation ${current.correctionGeneration} no longer targets this row (generation ${current.identity.generation}) — cannot conclude`,
      now(),
    );
    log.info(
      {
        event: "ops_check_terminal_correction_dropped",
        attempt_id: attemptId,
        detail: `generation ${current.identity.generation} no longer matches the owed correction`,
      },
      "owed correction dropped — its target generation moved, row parked, nothing sent",
    );
    emitCheckEvent(events, attemptId, "correction_dropped", {
      desired: current.desired,
      observed: null,
      failure_status: current.terminalFailureStatus,
      conclusion_unproven: null,
    }, {
      detail: `generation ${current.identity.generation} no longer matches the owed correction`,
    });
    return;
  }

  const proofSourceId = proofPublicationId ?? owned.publicationId;
  const proofRead = await readProof(db, owned.identity, proofSourceId);
  if (outOfOrdinaryTime(budget, now())) return;
  const proof = proofRead.kind === "read" ? proofRead.proof : null;
  const [gateRead, reviewRead] = await Promise.all([
    readRecoveryGate(db, scope),
    readRecoveryReview(db, owned.identity, proof?.publicationId ?? null),
  ]);
  if (outOfOrdinaryTime(budget, now())) return;
  if (
    isCorrection &&
    (gateRead.kind !== "read" || reviewRead.kind !== "read" || proofRead.kind === "unreadable")
  ) {
    await releaseCheckClaim(db, attemptId, lease, now());
    log.info(
      { event: "ops_check_terminal_correction_held", attempt_id: attemptId },
      "correction held — evidence unreadable this pass; the owed conclusion is retried",
    );
    emitCheckEvent(events, attemptId, "correction_held", {
      desired: owned.desired,
      observed: null,
      failure_status: owned.terminalFailureStatus,
      conclusion_unproven: null,
    }, {
      detail: "correction evidence unreadable this pass",
    });
    return;
  }
  const gate = gateRead.kind === "read" ? gateRead.value : null;
  const review = reviewRead.kind === "read" ? reviewRead.value : null;
  // A row with no recorded executor has no id to name: `readCheckExecutor`
  // answers `null` for it — the documented omission — so the sentence stays out
  // instead of printing "unknown".
  const executor = await readCheckExecutor(db, scope, owned.executorBotId);
  if (outOfOrdinaryTime(budget, now())) return;
  const stopDerived = proof === null && owned.desired === "in_progress";
  let stopSnapshot: StopEvidenceSnapshot | null = null;
  let conclusion: CheckConclusion;
  /**
   * Whether THIS pass derived the conclusion from the attempt's typed, durable
   * input-refusal fact. Only that derivation needs no publication proof; a frozen
   * intent that merely NAMES the category (and every remote that is unavailable,
   * absent or mismatched) stays unproven.
   */
  let inputRefusalDerived = false;
  if (stopDerived) {
    // A deterministic input refusal is decided before any paid step, so it has
    // no publication and no budget stop. Its own durable fact, read through the
    // Check's frozen pair, is the classification: without it, a host that died
    // before settling would leave the refusal as a generic unconfirmed failure.
    const evidence = await readStopEvidence(db, attemptId, log, {
      desired: owned.desired,
      observed: null,
      failure_status: owned.terminalFailureStatus,
      conclusion_unproven: null,
    }, events);
    // Stop evidence and, after it, the typed input refusal are the last reads
    // this pass may START: past the debt window the intent stays unfrozen
    // (nothing was derived yet) and the lease expires. The refusal read is
    // guarded twice — a stop fact wins it, and a fault on the read itself leaves
    // the intent unfrozen for a later pass rather than freezing a generic
    // conclusion.
    if (outOfOrdinaryTime(budget, now())) return;
    if (evidence.kind === "unreadable") {
      // Unvalidated evidence is not absence: leave the intent unfrozen and let
      // the recovery lane retry rather than freeze a generic conclusion.
      await releaseCheckClaim(db, attemptId, lease, now());
      log.info(
        { event: "check_recovery_stop_unreadable", attempt_id: attemptId },
        "stop evidence unreadable — the open intent is left for a later pass",
      );
      return;
    }
    stopSnapshot = evidence.snapshot;
    if (evidence.stop !== null) {
      conclusion = terminalConclusion(owned, proof, gate, review, executor, evidence.stop);
    } else {
      // No paid stop exists, so the attempt may instead have refused the input
      // before any paid step. Its own typed fact (read through the Check's
      // frozen pair) then supplies the category; a fault on that read is
      // unreadable evidence, never absence, and freezes nothing.
      let refusal: KnownInputRefusal | null;
      try {
        refusal = await readInputRefusalForCheck(db, attemptId);
      } catch (err) {
        await releaseCheckClaim(db, attemptId, lease, now());
        log.warn(
          {
            event: "ops_check_refusal_fact_unreadable",
            detail: `attempt=${attemptId} ${err instanceof Error ? err.message : String(err)}`,
          },
          "the recorded input refusal could not be read — the open intent is left for a later pass",
        );
        return;
      }
      if (outOfOrdinaryTime(budget, now())) return;
      inputRefusalDerived = refusal !== null;
      conclusion = terminalConclusion(owned, proof, gate, review, executor, null, refusal);
    }
  } else {
    conclusion = terminalConclusion(owned, proof, gate, review, executor, null);
  }
  if (staleAbandoned && proof === null) {
    conclusion = {
      desired: "neutral",
      title: CHECK_NAME,
      summary: CHECK_SUMMARIES.superseded(row.identity.headSha.slice(0, 7)),
    };
  }
  // The local classification only decides whether the pass WAITS for a
  // publication proof before it may send: a refusal has no publication to wait
  // for — whether this pass DERIVED it from the durable fact or the row already
  // carries it as its frozen category. Whether the conclusion is PROVEN is a
  // property of the actual remote evidence and is decided per exit below.
  const refusalClassified = inputRefusalDerived || owned.terminalFailureStatus === "input-refused";
  const waitForProof = proof === null && !refusalClassified;
  let authorizedReplacement = false;
  if (!correction && owedDesired !== null && conclusion.desired !== owedDesired) {
    if (current.correctionDispatchedMs !== null) {
      await dropCheckCorrection(db, attemptId, lease, now());
      // The row is already recoverable (`pending`, due). A release would be a
      // new write; past the window the lease is simply left to expire.
      if (outOfOrdinaryTime(budget, now())) return;
      await releaseCheckClaim(db, attemptId, lease, now());
      log.info(
        {
          event: "ops_check_terminal_correction_dropped",
          attempt_id: attemptId,
          detail: `evidence now concludes ${conclusion.desired}, owed ${owedDesired}, revision may be dispatched`,
        },
        "owed correction dropped — the sent revision is read back, never rewritten",
      );
      emitCheckEvent(events, attemptId, "correction_dropped", {
        desired: owedDesired,
        observed: null,
        failure_status: null,
        conclusion_unproven: null,
      }, {
        recomputed_desired: conclusion.desired,
        recomputed_failure_status: conclusion.failureStatus ?? null,
      });
      return;
    }
    if (outOfOrdinaryTime(budget, now())) return;
    const replaced = await replaceCheckCorrection(db, attemptId, lease, conclusion, now());
    // A failed CAS would normally be judged by another read; past the window the
    // outcome stays undetermined and nothing else is written.
    if (outOfOrdinaryTime(budget, now())) return;
    if (!replaced) {
      await releaseCheckClaim(db, attemptId, lease, now());
      return;
    }
    authorizedReplacement = true;
    log.info(
      {
        event: "ops_check_terminal_correction_replaced",
        attempt_id: attemptId,
        detail: `owed ${owedDesired} → ${conclusion.desired}`,
      },
      "owed correction re-decided in place — the evidence changed before anything was sent",
    );
    emitCheckEvent(events, attemptId, "correction_replaced", {
      desired: conclusion.desired,
      observed: null,
      failure_status: conclusion.failureStatus ?? null,
      conclusion_unproven: null,
    }, {
      owed_desired: owedDesired,
    });
  }
  if (waitForProof && !beforeDeadline) {
    const cause = deadlineCause(pending, proofSourceId, proofRead);
    log.info(
      {
        event: "check_recovery_unconfirmed",
        attempt_id: attemptId,
        cause,
      },
      "check recovery concluding unconfirmed — the evidence the deadline could not read",
    );
    emitCheckEvent(events, attemptId, "unconfirmed", {
      desired: owned.desired,
      observed: null,
      failure_status: owned.terminalFailureStatus,
      conclusion_unproven: true,
    }, { detail: cause });
  }

  const intentPublicationId = proof?.publicationId ?? null;
  let intentFrozen = false;
  if (stopDerived) {
    // The intent is derived from stop evidence: freeze it only while that
    // exact evidence is unchanged, so a rival launch or a late fact wins.
    if (outOfOrdinaryTime(budget, now())) return;
    intentFrozen = await setCheckDesiredIfStopEvidenceUnchanged(
      db,
      attemptId,
      lease,
      conclusion,
      intentPublicationId,
      now(),
      stopSnapshot,
      { recovery: true },
    );
    // A frozen intent is durable and recoverable: stop here rather than judging
    // it or starting another read inside the debt's window.
    if (outOfOrdinaryTime(budget, now())) return;
    if (!intentFrozen) {
      // The storage boundary refused: the evidence changed between the read and
      // the freeze. Re-evaluate under the SAME recovery lease; an unreadable
      // re-read leaves the intent unfrozen for a later pass.
      const late = await readStopEvidence(db, attemptId, log, {
        desired: owned.desired,
        observed: null,
        failure_status: owned.terminalFailureStatus,
        conclusion_unproven: null,
      }, events);
      if (outOfOrdinaryTime(budget, now())) return;
      if (late.kind === "read") {
        conclusion = terminalConclusion(owned, proof, gate, review, executor, late.stop);
        intentFrozen = await setCheckDesiredIfStopEvidenceUnchanged(
          db,
          attemptId,
          lease,
          conclusion,
          intentPublicationId,
          now(),
          late.snapshot,
          { recovery: true },
        );
        if (outOfOrdinaryTime(budget, now())) return;
      }
    }
  } else {
    if (outOfOrdinaryTime(budget, now())) return;
    intentFrozen = await setCheckDesired(db, attemptId, lease, conclusion, intentPublicationId, now(), { recovery: true });
    if (outOfOrdinaryTime(budget, now())) return;
  }
  const intent = await getCheckOwnership(db, attemptId, lease, now());
  if (outOfOrdinaryTime(budget, now())) return;
  if (intent === null) return;
  if (intent.desired === "in_progress") {
    await releaseCheckClaim(db, attemptId, lease, now());
    return;
  }
  if (intent.desiredTitle === null || intent.desiredSummary === null) return;

  const supersededPositive =
    !authorizedReplacement &&
    !intentFrozen &&
    intent.desired !== "failure" &&
    conclusion.desired === "failure";

  const frozen: CheckConclusion = {
    desired: intent.desired,
    title: intent.desiredTitle,
    summary: intent.desiredSummary,
    ...(intent.terminalFailureStatus === null ? {} : { failureStatus: intent.terminalFailureStatus }),
  };

  let checkRunId = intent.checkRunId;
  if (checkRunId === null) {
    const adopted = await resolved.adapter.adoptCheckRun({ identity: intent.identity });
    if (budget.refused) {
      await releaseCheckClaim(db, attemptId, lease, now());
      return;
    }
    if (adopted.kind === "found") {
      const attached = await attachCheckRunId(db, attemptId, lease, adopted.remote.id, now());
      if (!attached) {
        await settleFailedAttempt(
          db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease,
          `a matching run exists but the attempt's durable create state is '${intent.createState}' — attachment refused`,
          log, summary, frozenCheckFact(frozen, adopted.remote.conclusion, true), events,
        );
        return;
      }
      checkRunId = adopted.remote.id;
    } else if (adopted.kind === "absent") {
      if (intent.createState !== "not-sent") {
        await settleFailedAttempt(
          db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease,
          "a create may already have been sent and no run is observable — read-only adoption only",
          log, summary, frozenCheckFact(frozen, null, true), events,
        );
        return;
      }
      if (resolved.paused) {
        const deferred = await suspendCheckForPause(
          db,
          attemptId,
          lease,
          "App is paused (review_enabled = 0) — never-sent Check held until work is allowed",
          now(),
        );
        if (deferred) {
          summary.suspended += 1;
          log.info(
            { event: "ops_check_reconcile_paused_deferral", detail: `attempt=${attemptId}` },
            "paused App holds a never-sent Check — deferred out of the due batch, no create",
          );
          emitCheckEvent(events, attemptId, "deferred_paused", {
            desired: intent.desired,
            observed: null,
            failure_status: intent.terminalFailureStatus,
            conclusion_unproven: null,
          });
        } else {
          summary.errors += 1;
        }
        return;
      }
      const ready = await resolved.adapter.beginCheck({ identity: intent.identity, lease });
      if (budget.refused) {
        await releaseCheckClaim(db, attemptId, lease, now());
        return;
      }
      if (ready.kind === "unavailable") {
        if (ready.requests === 0) {
          const released = await releaseExpiredCheckClaim(db, attemptId, lease, now());
          if (!released) {
            log.warn(
              { event: "ops_check_reconcile_zero_dispatch_release_missed", detail: `attempt=${attemptId}` },
              "zero-dispatch refusal hit a claim that had already moved",
            );
            emitCheckEvent(events, attemptId, "claim_moved", {
              desired: intent.desired,
              observed: null,
              failure_status: intent.terminalFailureStatus,
              conclusion_unproven: null,
            }, {
              detail: "zero-dispatch refusal hit a claim that had already moved",
            });
            return;
          }
          log.info(
            { event: "ops_check_reconcile_zero_dispatch_deferral", detail: `attempt=${attemptId}` },
            "no-request create refusal — row released, no attempt spent",
          );
          emitCheckEvent(events, attemptId, "deferred_budget", {
            desired: intent.desired,
            observed: null,
            failure_status: intent.terminalFailureStatus,
            conclusion_unproven: null,
          });
          return;
        }
        await settleFailedAttempt(db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease, ready.reason, log, summary, frozenCheckFact(frozen, null, true), events);
        return;
      }
      const attached = await attachCheckRunId(db, attemptId, lease, ready.remote.id, now());
      if (!attached) {
        await settleFailedAttempt(
          db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease,
          "the created run could not be attached to this attempt's durable state",
          log, summary, frozenCheckFact(frozen, null, true), events,
        );
        return;
      }
      checkRunId = ready.remote.id;
    } else {
      await settleFailedAttempt(
        db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease,
        `adoption is ${adopted.kind} — absence unproven, no create`,
        log, summary, frozenCheckFact(frozen, null, true), events,
      );
      return;
    }
  }

  const fetched = await resolved.adapter.fetchCheckRun({ identity: intent.identity, checkRunId });
  if (budget.refused) {
    await releaseCheckClaim(db, attemptId, lease, now());
    return;
  }
  if (fetched.kind === "unavailable") {
    if (fetched.requests === 0) {
      await releaseUndispatchedClaim(db, attemptId, lease, now, log, "fetch", fetched.reason, frozenCheckFact(frozen, null, true), events);
      return;
    }
    await settleFailedAttempt(db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease, fetched.reason, log, summary, frozenCheckFact(frozen, null, true), events);
    return;
  }
  if (fetched.kind === "absent") {
    await settleFailedAttempt(db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease, "the recorded check run is absent remotely", log, summary, frozenCheckFact(frozen, null, true), events);
    return;
  }
  if (fetched.remote.status === "completed") {
    if (fetched.remote.conclusion !== frozen.desired) {
      if (!isCorrection) {
        await settleFailedAttempt(
          db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease,
          `remote run concluded ${fetched.remote.conclusion ?? "null"}, persisted intent is ${frozen.desired}`,
          log, summary, frozenCheckFact(frozen, fetched.remote.conclusion, true), events,
        );
        return;
      }
      log.info(
        { event: "ops_check_terminal_correction_replaces", attempt_id: attemptId, publication_id: proof?.publicationId ?? null },
        `terminal Check run carries the unconfirmed ${fetched.remote.conclusion ?? "null"} this row published — replacing it with the proof's ${frozen.desired}`,
      );
      emitCheckEvent(events, attemptId, "correction_remote_replacement_planned", {
        desired: frozen.desired,
        observed: fetched.remote.conclusion,
        failure_status: frozen.failureStatus ?? null,
        conclusion_unproven: true,
      });
    } else if (fetched.remote.summary === frozen.summary) {
      const recorded = await recordTerminal(db, attemptId, lease, fetched.remote, frozen, now, summary, proof === null, events);
      if (recorded === "mismatch") {
        await settleFailedAttempt(
          db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease,
          "the reread run is not the persisted terminal intent",
          log, summary, frozenCheckFact(frozen, fetched.remote.conclusion, true), events,
        );
      }
      return;
    }
    if (!isCorrection) {
      if ((await readTerminalDispatch(db, attemptId)) !== null && beforeDeadline) {
        await releaseCheckClaim(db, attemptId, lease, now());
        log.info(
          { event: "ops_check_reconcile_dispatch_pending", detail: `attempt=${attemptId}` },
          "a terminal update was already dispatched — concluded-run readback only, no second send",
        );
        emitCheckEvent(events, attemptId, "deferred_dispatch_pending", {
          desired: frozen.desired,
          observed: fetched.remote.conclusion,
          failure_status: frozen.failureStatus ?? null,
          conclusion_unproven: true,
        });
        return;
      }
      await settleFailedAttempt(
        db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease,
        `remote run is already concluded ${fetched.remote.conclusion ?? "null"} with different text — an already-concluded Check is never rewritten`,
        log, summary, frozenCheckFact(frozen, fetched.remote.conclusion, true), events,
      );
      return;
    }
  }

  if ((await readTerminalDispatch(db, attemptId)) !== null) {
    if (beforeDeadline) {
      await releaseCheckClaim(db, attemptId, lease, now());
      log.info(
        { event: "ops_check_reconcile_dispatch_pending", detail: `attempt=${attemptId}` },
        "a terminal update was already dispatched — readback only, no second send",
      );
      emitCheckEvent(events, attemptId, "deferred_dispatch_pending", {
        desired: frozen.desired,
        observed: fetched.remote.conclusion,
        failure_status: frozen.failureStatus ?? null,
        conclusion_unproven: true,
      });
      return;
    }
    await settleFailedAttempt(
      db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease,
      "a terminal update was dispatched and could not be confirmed by readback — never re-sent",
      log, summary, frozenCheckFact(frozen, null, true), events,
    );
    return;
  }

  if (supersededPositive) {
    await settleFailedAttempt(
      db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease,
      `the persisted ${intent.desired} intent could not be replaced by ${conclusion.desired} — not sent`,
      log, summary, frozenCheckFact(frozen, null, true), events,
    );
    return;
  }

  const completed = await resolved.adapter.completeCheck({
    identity: intent.identity,
    lease,
    checkRunId,
    desired: frozen.desired,
    // The Check lane concludes its own row; the settlement replayer's take
    // fences LIVE collectors, never this reconciler.
    recovery: true,
  });
  if (budget.refused) {
    await releaseCheckClaim(db, attemptId, lease, now());
    return;
  }
  if (completed.kind === "unavailable") {
    if (completed.requests === 0) {
      await releaseUndispatchedClaim(db, attemptId, lease, now, log, "complete", completed.reason, frozenCheckFact(frozen, null, true), events);
      return;
    }
    await settleFailedAttempt(db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease, completed.reason, log, summary, frozenCheckFact(frozen, null, true), events);
    return;
  }
  const recorded = await recordTerminal(db, attemptId, lease, completed.remote, frozen, now, summary, proof === null, events);
  if (recorded === "mismatch") {
    await settleFailedAttempt(
      db, now, budget.settings.checkMaxAttempts, attemptsBefore, row, lease,
      "the validated response did not match the persisted terminal intent",
      log, summary, frozenCheckFact(frozen, completed.remote.conclusion, true), events,
    );
  }
}

async function recordTerminal(
  db: D1Like,
  attemptId: string,
  lease: Lease,
  remote: CheckRemote,
  frozen: CheckConclusion,
  now: () => number,
  summary: CheckReconcileSummary,
  /**
   * The ROW's own marker, not the event's: `true` when no publication proof
   * exists, which keeps the row recoverable for a later proof. The RECORDED FACT
   * is always confirmed, because the caller only reaches this function with a
   * remote that matched identity, conclusion AND summary.
   */
  conclusionUnproven: boolean,
  events: CheckEventContext,
): Promise<"recorded" | "mismatch" | "lost"> {
  const agrees =
    remote.status === "completed" &&
    remote.conclusion === frozen.desired &&
    remote.summary === frozen.summary;
  if (!agrees) return "mismatch";
  const written = await recordCheckObservation(db, attemptId, lease, remote, now(), { conclusionUnproven });
  if (!written) return "lost";
  await clearCheckOwed(db, attemptId).catch(() => {});
  summary.completed += 1;
  emitCheckEvent(events, attemptId, "concluded", {
    desired: frozen.desired,
    observed: remote.conclusion,
    failure_status: frozen.failureStatus ?? null,
    // The transport AGREED on identity, conclusion and summary: this conclusion
    // is confirmed even when no publication proof exists.
    conclusion_unproven: false,
  });
  return "recorded";
}

async function releaseUndispatchedClaim(
  db: D1Like,
  attemptId: string,
  lease: Lease,
  now: () => number,
  log: CheckReconcileLog,
  op: string,
  reason: string,
  fact: CheckFact,
  events: CheckEventContext,
): Promise<void> {
  const detail = `attempt=${attemptId} op=${op} reason=${reason}`;
  const released = await releaseExpiredCheckClaim(db, attemptId, lease, now());
  if (!released) {
    log.warn({ event: "ops_check_reconcile_zero_dispatch_release_missed", detail }, "zero-dispatch refusal hit a claim that had already moved");
    emitCheckEvent(events, attemptId, "claim_moved", fact, { detail });
    return;
  }
  log.info({ event: "ops_check_reconcile_zero_dispatch_deferral", detail }, "no-request refusal — row released, no attempt spent");
  emitCheckEvent(events, attemptId, "deferred_budget", fact);
}

async function settleFailedAttempt(
  db: D1Like,
  now: () => number,
  maxAttempts: number,
  attemptsBefore: number,
  row: CheckAttempt,
  lease: Lease,
  reason: string,
  log: CheckReconcileLog,
  summary: CheckReconcileSummary,
  fact: CheckFact,
  events: CheckEventContext,
): Promise<void> {
  const attemptId = row.identity.attemptId;
  const attemptsAfter = attemptsBefore + 1;
  if (attemptsAfter >= maxAttempts) {
    const line = giveUpLine(row.identity.scope, attemptId, attemptsAfter, reason);
    const marked = await markCheckLocalError(db, attemptId, lease, line, now());
    if (marked) {
      await clearCheckOwed(db, attemptId).catch(() => {});
      summary.gaveUp += 1;
      log.warn({ event: "ops_check_reconcile_gave_up", detail: line }, "check recovery gave up at the attempt cap");
      emitCheckEvent(events, attemptId, "gave_up", fact, { detail: reason });
    } else {
      summary.errors += 1;
    }
    return;
  }
  const nextAttemptMs = now() + backoffFor(attemptsAfter);
  const deferred = await deferCheckWithOwed(db, {
    checkAttemptId: attemptId,
    lease,
    nextAttemptMs,
    nowMs: now(),
    kind: "recovery",
    state: "remote-unconfirmed",
    reason,
  });
  if (deferred) {
    summary.unconfirmed += 1;
    emitCheckEvent(events, attemptId, "deferred_recovery", fact, { detail: reason });
  }
  summary.errors += 1;
}

async function credentialsForPair(
  db: D1Like,
  env: ScheduledEnv,
  scope: Scope,
  now: () => number,
  budget: RunBudget,
  transport: CheckTransport,
  credentials: CheckCredentialFactory,
  cache: Map<string, Promise<CheckCredentialResolution>>,
  log: CheckReconcileLog,
  summary: CheckReconcileSummary,
  updateBudgetMs: number | undefined,
): Promise<CheckCredentialResolution> {
  const key = `${scope.appId}:${scope.installationId}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  if (!canSpend(budget, now(), CREDENTIAL_REQUESTS, false)) {
    budget.refused = true;
    return { kind: "unavailable", reason: "decrypt-failed" };
  }
  let refusedDuringProbe = false;
  const resolution = (async () => {
    try {
      const settled = await credentials({ db, env, scope, now, transport, updateBudgetMs });
      if (settled.kind === "unavailable" && budget.refused) refusedDuringProbe = true;
      return settled;
    } catch (error) {
      log.warn(
        { event: "ops_check_reconcile_credential_failed", detail: error instanceof Error ? error.message : String(error) },
        "check credential factory threw — pair treated as unavailable",
      );
      return { kind: "unavailable", reason: "decrypt-failed" } satisfies CheckCredentialResolution;
    }
  })();
  cache.set(key, resolution);
  const settled = await resolution;
  if (refusedDuringProbe) {
    cache.delete(key);
    return { kind: "unavailable", reason: "decrypt-failed" };
  }
  if (settled.kind === "unavailable") {
    await suspendUnusablePair(db, scope, settled.reason, settled.credentialFingerprint, now, log, summary);
  }
  return settled;
}

async function suspendUnusablePair(
  db: D1Like,
  scope: Scope,
  credentialReason: CheckCredentialReason,
  credentialFingerprint: string | undefined,
  now: () => number,
  log: CheckReconcileLog,
  summary: CheckReconcileSummary,
): Promise<void> {
  const detail = `app ${UNAVAILABLE_REASON_TEXT[credentialReason]} — no Check mutation for (${scope.appId}, ${scope.installationId})`;
  const suspended = await suspendCheckRecovery(
    db,
    { appId: scope.appId, installationId: scope.installationId },
    checkSuspensionReason(credentialReason, detail, credentialFingerprint),
    now(),
  );
  summary.suspended += suspended;
  log.warn({ event: "ops_check_reconcile_pair_suspended", detail }, "credential routing unavailable — pair suspended durably");
}

async function pairUnusableReason(db: D1Like, scope: Scope): Promise<CheckCredentialReason | null> {
  const routing = await checkRoutingRow(db, scope.appId, scope.installationId);
  if (routing === null) return "missing";
  if (routing.deleted_at !== null) return "deleted";
  if (routing.status !== "active") return "disabled";
  return null;
}

type ProofRead =
  | { kind: "read"; proof: PublicationProof }
  | { kind: "unlinked" }
  | { kind: "unproven" }
  | { kind: "unreadable" };

async function readProof(
  db: D1Like,
  identity: CheckIdentity,
  publicationId?: string | null,
): Promise<ProofRead> {
  if (publicationId === null || publicationId === undefined) return { kind: "unlinked" };
  try {
    const proof = await readPublicationProof(db, {
      scope: identity.scope,
      headSha: identity.headSha,
      publicationId,
    });
    return proof !== null && proof.publicationId === publicationId
      ? { kind: "read", proof }
      : { kind: "unproven" };
  } catch {
    return { kind: "unreadable" };
  }
}

type EvidenceRead<T> = { kind: "read"; value: T } | { kind: "unavailable" };

async function readRecoveryGate(db: D1Like, scope: Scope): Promise<EvidenceRead<ReviewGate | null>> {
  try {
    const row = await db
      .prepare(
        `SELECT * FROM review_targets
          WHERE app_id = ? AND repo_owner = ? COLLATE NOCASE AND repo_name = ? COLLATE NOCASE
            AND deleted_at IS NULL
          ORDER BY created_at, id LIMIT 1`,
      )
      .bind(scope.appId, scope.owner, scope.repo)
      .first<ReviewTargetRow>();
    if (row === null) return { kind: "read", value: null };
    return { kind: "read", value: checkGateOf(await readEffectiveTargetSettings(db, row)) };
  } catch {
    return { kind: "unavailable" };
  }
}

async function readRecoveryReview(
  db: D1Like,
  identity: CheckIdentity,
  publicationId: string | null,
): Promise<EvidenceRead<PublishedReview | null>> {
  try {
    return {
      kind: "read",
      value: await readPublishedReview(db, {
        scope: identity.scope,
        headSha: identity.headSha,
        ...(publicationId === null ? {} : { publicationId }),
      }),
    };
  } catch {
    return { kind: "unavailable" };
  }
}

type PendingPublication =
  | { kind: "pending"; phase: string; publicationId: string }
  | { kind: "proven"; publicationId: string }
  | { kind: "none" }
  | { kind: "unknown" };

function waitIsTerminal(pending: PendingPublication, publicationId: string | null): boolean {
  return pending.kind === "none" && publicationId === null;
}

/**
 * A Check abandoned without a handle (the creating invocation lost its budget)
 * is a stale duplicate or an old-head leftover when another Check row for the
 * same PR either already concluded on this head or was created for a newer
 * head. Waiting for publication proof on such a row can only end as the
 * generic deadline failure, so it concludes as a neutral supersession.
 */
async function isStaleAbandonedCheck(db: D1Like, row: CheckAttempt): Promise<boolean> {
  if (row.terminalizeOutcome !== "no-handle") return false;
  const { scope } = row.identity;
  const found = await db
    .prepare(
      `SELECT 1 AS present FROM review_checks o
        WHERE o.app_id = ? AND o.installation_id = ? AND o.owner = ? AND o.repo = ? AND o.pr_number = ?
          AND o.id <> ?
          AND ((o.head_sha = ? AND o.terminal_ms IS NOT NULL)
            OR (o.head_sha <> ? AND o.created_ms > ?))
        LIMIT 1`,
    )
    .bind(
      scope.appId,
      scope.installationId,
      scope.owner,
      scope.repo,
      scope.prNumber,
      row.identity.attemptId,
      row.identity.headSha,
      row.identity.headSha,
      row.createdAtMs,
    )
    .first<{ present: number }>();
  return found !== null;
}

async function probePendingPublication(db: D1Like, attempt: CheckAttempt): Promise<PendingPublication> {
  try {
    const journal = await findPublicationJournal(db, {
      scope: attempt.identity.scope,
      headSha: attempt.identity.headSha,
      phases: PUBLICATION_PROOF_WAIT_PHASES,
      order: "newest",
      writtenAtOrAfterMs: attempt.createdAtMs,
    });
    if (journal === null) return { kind: "none" };
    return journal.hasProof
      ? { kind: "proven", publicationId: journal.id }
      : { kind: "pending", phase: journal.phase, publicationId: journal.id };
  } catch {
    return { kind: "unknown" };
  }
}

function deadlineCause(
  pending: PendingPublication,
  publicationId: string | null,
  read: ProofRead,
): "unstaged" | "unproven" | "unreadable" {
  if (pending.kind === "unknown" || read.kind === "unreadable") return "unreadable";
  if (waitIsTerminal(pending, publicationId)) return "unstaged";
  return "unproven";
}

/**
 * The attempt's stop evidence, read through the frozen Check pair. A read
 * failure is NOT validated absence: it is `unreadable`, so the caller leaves
 * the intent unfrozen and retries on a later pass instead of freezing a
 * generic conclusion over evidence it could not see.
 */
async function readStopEvidence(
  db: D1Like,
  attemptId: string,
  log: CheckReconcileLog,
  fact: CheckFact,
  events: CheckEventContext,
): Promise<
  | { kind: "read"; stop: KnownStop | null; snapshot: StopEvidenceSnapshot | null }
  | { kind: "unreadable" }
> {
  try {
    const evidence = await readStopEvidenceForCheck(db, attemptId);
    return { kind: "read", stop: evidence.stop, snapshot: evidence.snapshot };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(
      { event: "ops_check_stop_fact_unreadable", detail: `attempt=${attemptId} ${detail}` },
      "the recorded stop could not be read — the row keeps its open intent for a later pass",
    );
    emitCheckEvent(events, attemptId, "stop_unreadable", fact, { detail });
    return { kind: "unreadable" };
  }
}

function terminalConclusion(
  owned: CheckOwnership,
  proof: PublicationProof | null,
  gate: ReviewGate | null,
  review: PublishedReview | null,
  executor: CheckExecutor | null,
  stop: KnownStop | null,
  refusal: KnownInputRefusal | null = null,
): CheckConclusion {
  if (proof !== null) return decideConclusion({ proof, outcome: "expired", gate, review, executor });
  if (owned.desired === "in_progress") {
    if (refusal !== null) {
      return decideConclusion({ proof: null, outcome: "input-refused", gate, review, executor });
    }
    if (stop !== null) {
      // The stop fact outranks the deadline's unconfirmed default: the live and
      // recovery lanes map their category from this one typed record.
      return decideConclusion({
        proof: null,
        outcome: "budget-exhausted",
        gate,
        review,
        executor,
        budgetExhaustion: stop.budgetOutcome,
      });
    }
    return decideConclusion({ proof: null, outcome: "expired", gate, review, executor });
  }
  return {
    desired: owned.desired,
    title: owned.desiredTitle ?? CHECK_NAME,
    summary: owned.desiredSummary ?? CHECK_SUMMARIES.unconfirmed,
    ...(owned.terminalFailureStatus === null ? {} : { failureStatus: owned.terminalFailureStatus }),
  };
}

/**
 * The §7.11.2 operator surface: reopen RECOVERY of the same historical Check
 * identity (the store owns the fenced conditional UPDATE — see
 * `src/store/review-checks.ts`). Generation, external id, remote run id, the
 * published proof link and `observed` are all retained; nothing restarts model
 * work, a live lease is refused, and a suspended App stays suspended until its
 * explicit re-enable.
 */
export { retryCheckRecovery } from "../store/review-checks";
