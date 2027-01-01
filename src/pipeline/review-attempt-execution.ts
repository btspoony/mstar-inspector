
import type { D1Database, DurableObjectNamespace, KVNamespace, R2Bucket } from "@cloudflare/workers-types";
import type { ReviewJobPayload } from "../contracts/review-job";
import {
  classifyGithubRateLimit,
  GITHUB_PRIMARY_RATE_LIMIT_PREFIX,
  GITHUB_RATE_LIMIT_PREFIX,
  QUOTA_STAGE,
  SHARED_BOT_ENTITLEMENT_STAGE,
} from "../contracts/failure-stages";
import {
  idemKey,
  kvClaimKey,
  IDEMPOTENCY_SECONDS,
  IDEM_DEGRADED,
  IDEM_DONE,
  IDEM_FAILED,
  IDEM_SUPERSEDED,
  putAbandonClaim,
  type IdempotencyKey,
} from "../contracts/idem";
import { dropAllSuggestionFences, dropRedactedSuggestions, parseReviewOutput, capFindings, clampFindingSizes, SUGGESTION_OMITTED } from "../review/schema";
import type { BudgetExhaustedOutcome, ReviewFinding, ReviewOutput } from "../review/schema";
import type { LimitedBy } from "../../packages/shared/src/budget-exhausted-wire";
import type { LlmProxyPolicy } from "../../packages/shared/src/llm-proxy-policy";
import type { FallbackPlan } from "../../packages/shared/src/capability-token";
import {
  validatePriorFindings,
  type PriorFinding,
} from "../../packages/shared/src/prior-findings-wire";
import type { TokenUsageBucket } from "../../packages/shared/src/token-usage-wire";
import type { ReviewLevel } from "../../packages/shared/src/runtime";
import { partialSeatCoverageLine } from "../../packages/shared/src/coverage-wire";
import { REVIEW_SEATS } from "../../packages/shared/src/runtime";
import {
  REPO_BASE_RULES_PATHS,
  buildReviewPolicyInput,
  parseReviewPolicyInput,
  sanitizeRepoBaseRulesForPrompt,
  type RepoBaseRulesPath,
  type ReviewPolicyInput,
} from "../../packages/shared/src/review-rules";
import { readEffectiveReviewRules } from "../store/review-rules-policy";
import { listPriorFindingsForPrompt } from "../store/prior-findings";
import {
  carriesSecretForm,
  redactExactSecrets,
  redactLedgerText,
  redactReviewOutput,
  redactReviewOutputExact,
  redactSecrets,
} from "./redact";
import { type D1ArtifactStore } from "../store/artifact-store";
import {
  describeStoredReviewInput,
  readWorkflowInput,
  releaseReviewInput,
  storeWorkflowInput,
  type ReviewInputRead,
} from "../store/review-input-store";
import { planReviewInputManifest } from "../store/review-input-manifest";
import {
  reclassifyFailureStatement,
  settlementFailureRowStatement,
  type FailureStage,
  type FailureStore,
  type ReviewFailureInput,
} from "../store/failure-store";
import { terminalSettlementStatements } from "../store/token-usage-store";
import { readRecordedFailureCode, refundPlatformFaultExecution } from "../store/billing-refund";
import {
  hasUsageEventForAttempt,
  hasUsageEventForExecutionToken,
  chargeUsage,
  type AuthorizedCredit,
  type UsageSource,
} from "../store/usage-store";
import {
  authorizeReviewExecution,
  releaseCreditAuthorization,
  type CreditAuthorization,
} from "../store/review-credits";
import { QUOTA_PROFILES_EMPTY_ERROR, quotaMonth, readBotMultiplier } from "../store/quota-store";
import { computeFindingFingerprint } from "../store/fingerprint";
import {
  CHECK_BACKOFF_MS,
  deferCheckRecovery,
  readCheckAttemptByPair,
  readCheckIdentity,
  readLatestCheckForKey,
  readOpenCheckIdentityForKey,
  linkCheckPublication,
  reclaimExpiredCheckForSettlement,
  recordTerminalizeOutcome,
  type LatestCheckForKey,
} from "../store/review-checks";
import {
  rebindInputAdmission,
  beginAttemptSettlement,
  clearRefusalPending,
  clearRecheckDuty,
  deliveryKeyOf,
  isSettlementRecoveryOwned,
  readRecheckAttribution,
  markRefusalPending,
  recordAttemptObservation,
  inputRefusalStatement,
  readAttemptHandoffByAttempt,
  readInputAdmission,
  readInputRefusal,
  recordInputAdmission,
  type KnownInputAdmission,
  recordKnownStop,
  recordReviewedHead,
  attemptFailureStoryExists,
  recordRecheckAttribution,
  recordRecheckDuty,
  readAttemptHandoff,
  acquireAdoptionFence,
  readAdoptionFence,
  landAdoptionExpiryFailure,
  recordForeignPublication,
  readAttemptSettledMs,
  readAttemptCheckProof,
  recordSuccessorIntent,
  settleAttemptIfDischarged,
  settlementOpenSql,
  settlementStatementIfDischarged,
  successorIntentOf,
  type SettlementEffect,
  type KnownStop,
  type KnownRunnerSummary,
} from "../store/review-route-store";
import type { ReviewInputUrlSigner } from "../store/review-input-url";
import {
  applyPublishedLifecycle,
  captureLineComments,
  claimDegradedTarget,
  claimPublication,
  countRecheckableFindings,
  findPublicationJournal,
  hasUnprovenDegradedPublication,
  PUBLICATION_HANDOFF_PHASES,
  markPublicationFailed,
  readLineBatchState,
  recordLineDiscoveryFailure,
  recordPublicationProof,
  recordLineDispatchIntent,
  rearmPublicationFromTrigger,
  releaseDegradedTarget,
  releaseLineDispatch,
  releaseUnspentPublicationClaim,
  readPublication,
  settlePublicationDispatch,
  type PublicationTriggerRearmResult,
  selectAssessmentTargets,
  stagePublication,
  type Lease,
  type LineIntent,
  type LifecycleRound,
  type PublicationDispatchState,
  type PublicationPayload,
  type PublicationPhase,
  type PublicationRow,
  type StoredOriginalFinding,
  type VerifiedResolution,
} from "../store/finding-lifecycle";
import {
  ASSESSMENT_TARGET_CAP,
  RECHECK_ASSIGNMENT_PROSE_BYTES,
  RECHECK_STATUS_ERROR_MAX_CHARS,
  type Assessment,
  type Coverage,
  type Discussion,
  type EvidenceSlice,
  type RecheckDoc,
  type RecheckInput,
  type RecheckStatus,
  type RecheckTarget,
  type Scope,
} from "../../packages/shared/src/recheck-wire";
import { BODY_TRUNCATED_SUFFIX, boundDiscussion } from "./discussion-context";
import { buildLineIntent, sha256Hex } from "./review-threads";
import {
  isSandboxTeardownObservation,
  sandboxTeardownObservation,
  type SandboxStopReason,
  type SandboxTeardownObservation,
} from "./sandbox-observation";
import {
  type DestroyOutcome,
  type MarkedRun,
  type RetentionProof,
  type ReviewSandbox,
} from "./sandbox";
import type { ShellCommand } from "./shell-command";
import {
  BudgetExhaustedError,
  RoundBudgetSpent,
  STDERR_TAIL_MAX,
  attemptMarker,
  attemptSandboxId,
  readAttemptActivation,
  reviewAttemptSandbox,
  boundedStepTimeout,
  chainHeadSelector,
  effectiveModelChain,
  mintSandboxReadToken,
  boundedReadPrefix,
  parseBoundedRead,
  buildFallbackPlan,
  prepareReviewAttempt,
  reviewIdForPayload,
  readReviewLaunch,
  recordReviewFailureStatement,
  abandonReviewLaunch,
  markAttemptRevoked,
  clearGateSecretsEnvelope,
  launchVerdict,
  readAttemptIdentity,
  freezeAttemptIdentity,
  revalidateFallbackPlanDigest,
  type AttemptIdentity,
  checkKeyOf,
  MovedHeadError,
  noLaunchState,
  noteCheckOwed,
  lastStageField,
  openGateSecrets,
  launchReviewRunner,
  settleReviewRunner,
  runReviewAttempt,
  priorFindingsSnapshotField,
  ConfigDecisionMovedError,
  runnerProviderConfigJson,
  readGateSecretsEnvelope,
  AttemptUnknownError,
  AttemptRetiredError,
  PaidExecReplyLostError,
  ContainerLostAfterClaimError,
  ConfigUnresolvedError,
  ContainerLostBeforePaidError,
  discardReviewAttempt,
  LLM_PROXY_CA_CERT_PATH,
  type LaunchVerdict,
  type PaidLaunch,
  type ReviewAttemptExecution,
  type ReviewAttemptProgress,
  type ReviewLaunchState,
  type RunnerAppConfig,
} from "./review-attempt";
import {
  CLONE_DIR,
  compareGateCommand,
  DIFF_PATH,
  fetchDepthOneCommand,
  gitTransportEnv,
  incrementDiffCommand,
  isApiSha,
  isDiffTooLarge,
  issueViewCommand,
  localDiffCommand,
  mergeBaseCommand,
  parseCompareGate,
  prBodyCommand,
  pullRequestBaseRefCommand,
  pullRequestBaseShaCommand,
  repoBaseRulesContentCommand,
  repoBaseRulesSizeCommand,
  REPO_BASE_RULES_BASE64_MAX_CHARS,
  REPO_BASE_RULES_MAX_BYTES,
} from "./gitops";
import {
  PR_CONTEXT_MAX_CHARS,
  PR_CONTEXT_MAX_ISSUES,
  type PrContext,
} from "../../packages/shared/src/report-wire";
import { isCiStatus, type CiStatus } from "../../packages/shared/src/runtime";
import { ciStatusTimeoutMs, readCiStatusTimeoutMs } from "./ci-status";
import {
  FAILURE_SUMMARIES,
  isAutoRefundFailureCode,
  REVIEW_HALT_CODES,
  type FailureCode,
} from "../contracts/failure-codes";
import {
  RECONCILE_DEFAULTS,
  publicationTriggerBudgetOf,
} from "../contracts/reconcile-settings";
import { getReconcileSettings, readPublicOrigin } from "../dashboard/runtime-config-store";
import {
  checkRecoveryOwedId,
  readCheckRecoveryOwedById,
  recordCheckRecoveryOwed,
  resolveCheckRecoveryOwed,
  upgradeCheckRecoveryOwedTarget,
  type CheckRecoveryOwedCause,
  type CheckRecoveryOwedCreateState,
} from "../store/check-recovery-owed";
import {
  type AttemptEventInput,
  type AttemptEventName,
  type AttemptEventOutcome,
  type AttemptEventSource,
} from "../contracts/log-event";
import { appendAttemptEvents, requiredClassifiedEventStatement } from "../store/attempt-log-store";
import type { D1Like } from "../store/types";
import { nextAttemptEventMs } from "./sandbox-observer";
import {
  buildPreparedDegradedBody,
  buildPreparedReviewBody,
  buildPublicationMarker,
  buildRevalidatedSection,
  filterLineCommentFindings,
  dispatchFactOfSendFailure,
  isDeterministicReviewValidationRejection,
  isLineCommentSendRefusal,
  PreparedSendRejected,
  PublicationAuthorityUnavailable,
  PublicationDeadlineSpent,
  renderLineCommentText,
  type ClosureRow,
  type CommenterEnv,
  type PostPreparedLineCommentsInput,
  type RerunBadge,
  type ReviewCommenter,
  type UpsertPlan,
} from "./comment";
import { readWorkspaceRerunBadgeSettings } from "../store/workspace-rerun-badge";
import { deploymentModeOf, type DeploymentMode } from "../worker/env";
import {
  checkGateOf,
  createTargetsStore,
  effectiveTargetSettings,
  parseWorkspaceDefaults,
  reviewConfigOverrideMask,
  REVIEW_CONFIG_OVERRIDE_BITS,
} from "../dashboard/targets-store";
import { DEFAULT_CHECK_MIN_SCORE, isCheckMinScoreValue } from "../contracts/review-gate";
import {
  getLlmProxyEnabled,
  getLlmProxyPolicy,
  getRecheckAssignmentMaxBytes,
  getReviewSeatSettings,
  type SeatSettingsRead,
} from "../dashboard/runtime-config-store";
import { type CustomProviderConsumerConfig } from "../dashboard/app-config-store";
import {
  CHECK_SUMMARIES,
  createCheckBeginLatch,
  evaluateReviewGate,
  type CheckBeginLatch,
  type CheckPromotion,
  type CheckTerminalOutcome,
  type ReviewGate,
} from "./checks";
import { releaseInflight, type InflightKey, type InflightRefusal } from "../store/inflight-store";
import { releaseManualRerunClaim } from "../store/review-rerun-claims";
import { type DegradedReason } from "./concurrency-reader";
import {
  CHECK_TERMINALIZE_DEFAULT,
  CHECK_UPDATE_DEFAULT,
  type CheckBudgets,
} from "./check-budgets-reader";
import {
  anchorRunnerBudget,
  CHECK_HOOK_TIMEOUT_MS,
  deriveReviewBudget,
  EXEC_TIMEOUT_GIT_MS,
  INLINE_RESOLVE_BUDGET_MS,
  POST_RUNNER_READ_BUDGET_MS,
  runnerTimeoutMs,
  WORKFLOW_INPUT_MAX_BYTES,
  documentFitsTransport,
  parseNumstatSize,
  requestRunnerBudget,
} from "../review-budget";

export type PipelineEnv = {
  DB: D1Database;
  IDEMPOTENCY_KV: KVNamespace;
  SANDBOX: unknown;
  /** The per-PR review coordinator (issue: multi-push preemption). Absent in fetch-face unit tests. */
  PR_COORDINATOR?: DurableObjectNamespace;
  /**
   * The private bucket holding the full prepared review input. D1 keeps the
   * pointer; the object alone proves neither admission nor payment.
   */
  REVIEW_INPUT_BUCKET: R2Bucket;
  /** R2 S3 endpoint account id — a deployment-shape var, not a secret. */
  REVIEW_INPUT_ACCOUNT_ID?: string;
  /** The bucket's own name (the binding does not expose it) — deployment shape. */
  REVIEW_INPUT_BUCKET_NAME?: string;
  /** Object Read Only for the one bucket: presigned GETs, never the API token. */
  R2_PRESIGN_ACCESS_KEY_ID?: string;
  R2_PRESIGN_SECRET_ACCESS_KEY?: string;
  DASHBOARD_ENCRYPTION_KEY?: string;
  /**
   * The deployment shape the delivery runs in. Absent reads as self-hosted, the
   * same fallback the ops sweep uses: only the commercial shape ever authorizes
   * Credits, and a deployment that never declared itself commercial is not one.
   */
  DEPLOYMENT_MODE?: string;
};

/**
 * Inline resolution admission (§7.11.1's thread-lane discipline applied to
 * the fast path, P67-QC-017). The inline lane runs AFTER the paid review in a
 * queue message that already spent most of its wall clock, so it must not
 * fan out unbounded sequential GitHub work: at most this many entries start,
 * each with its own slice of the budget, and everything else stays `pending`
 * for M8 — which owns long convergence with proper backoff.
 */
export const INLINE_RESOLVE_MAX_ENTRIES = 3;
/**
 * Discovery bound for the associations a round must bind BEFORE its discussion
 * capture (§7.5/§7.8): at most this many sequential GitHub lookups per message,
 * the rest stay unbound for a later round — same admission discipline as the
 * inline resolve lane above.
 */
export const BIND_UNBOUND_THREADS_MAX_ENTRIES = 5;
/** Per-entry slice (ms) — one §7.5 discover + resolve must fit inside it. */
export const INLINE_RESOLVE_ENTRY_MS = 6_000;

/** The named causes of a failed PR-context capture (`ConsumerLogFields.report_context`). */
export type ReportContextFailure = "pr-view" | "pr-view-json" | "issue-view" | "issue-view-json" | "budget";

/**
 * Why the oversized-diff fallback produced no capture
 * (`ConsumerLogFields.diff_fallback`). Each name is a distinct operational
 * fact: an admission decline is not a step failure, an exit-0 answer that is
 * not a sha is not an exec failure, and a hostile ref refused by a builder
 * guard is not a sandbox transport fault.
 */
export type DiffCaptureDeclineReason =
  | "budget"
  | "step-timeout"
  | "base-ref-empty"
  | "merge-base-empty"
  | "merge-base-unreadable"
  | "fetch-exit"
  | "local-diff-exit"
  | "guard-rejected"
  | "transport";

type DiffCaptureDecline = {
  reason: DiffCaptureDeclineReason;
  step: string;
  run?: { stdout: string; stderr: string; exitCode: number };
};

/** Structured log fields: seven event fields + sandbox id + idempotency key
 * + the d5-budget visibility quartet (level / runner_timeout_ms /
 * elapsed_ms / orchestration — spec d5-budget L5: they ride THIS channel;
 * no new APM, no webhook sink). `error_code` is the classified failure, so one
 * query finds every occurrence; `last_stage` is the runner's last traced stage,
 * the only structured answer to where a review stopped without a dashboard read. */
export type ConsumerLogFields = {
  event: "pull_request" | "issue_comment" | "check_run" | "manual_rerun" | "review_paused" | "review_superseded" | "review_concurrency_degraded" | "review_multi_push_degraded" | "review_check_budgets_degraded" | "review_attempt_cap_degraded" | "review_level_degraded" | "review_recheck_assignment_degraded" | "review_seat_settings_degraded" | "review_trigger_budget_degraded" | "review_recheck_no_fit" | "review_no_increment" | "review_no_diff" | "review_unresolved" | "sandbox_teardown_unproven" | "review_succession_refused" | "check_terminalize_budget_exceeded" | "check_terminalize_failed" | "check_abandon_released" | "check_abandon_not_owned" | "check_abandon_failed" | "check_settlement_not_adopted" | "check_settlement_owed" | "review_moved_head" | "check_skip_settle_failed" | "check_queued_relabel_failed" | "check_in_progress_failed" | "maintenance_defer" | "review_blocked_deployment_gate" | "review_workflow_create_ambiguous" | "review_moved_head_successor" | "review_moved_head_no_successor" | "review_successor_enqueue_failed" | "review_halt_settle_failed" | "review_preemption_grace_degraded" | "review_preempt_refused" | "review_wait_platform_fault" | "review_container_loss_retry_enqueued" | "review_container_loss_retry_owed";
  action: string;
  installation_id: number;
  owner: string;
  repo: string;
  pr_number: number;
  head_sha: string | null;
  sandbox_id?: string;
  app_id?: string;
  target_id?: string;
  queue?: string;
  batch_size?: number;
  idempotency_key?: string;
  attempt_id?: string;
  prior_attempt_id?: string;
  succession?: "no-container" | "revoked" | "running" | "unavailable";
  check_reason?: string;
  check_recovery_owed?: boolean;
  review_id?: string;
  workspace_id?: string;
  effective?: number;
  max_bytes?: number;
  assignment_max_bytes?: number;
  required_bytes?: number;
  selected?: number;
  degraded_reason?: DegradedReason;
  reason?: DegradedReason | InflightRefusal | "superseded" | "sealed-secrets-unopenable" | "not-launched" | "unusable-document";
  superseded_by_head_at?: string;
  system_cap?: number;
  workspace_cap?: number;
  error_cause?: string;
  usage_applied?: boolean | "unknown";
  level?: ReviewLevel;
  runner_timeout_ms?: number;
  runner_requested_ms?: number;
  runner_effective_ms?: number;
  runner_cutoff_ms?: number;
  runner_deadline_ms?: number;
  runner_work_units?: number | null;
  runner_seats?: number;
  seats_reason?: "small-diff" | "level";
  elapsed_ms?: number;
  orchestration?: "bun-fanout" | "parent";
  provider?: string;
  key_source?: "app" | "custom";
  config_source?: "app";
  line_comments_fallback?: boolean;
  degraded_delete_deleted?: number;
  degraded_delete_skipped?: number;
  dedup?: "degraded";
  recheck_outcome?: RecheckStatus["outcome"] | "absent";
  recheck_reason?: string | null;
  recheck_error?: string | null;
  rejected?: number;
  rejected_unnamed_ignored?: number;
  assessed?: number;
  diff_capture?: "empty" | "overflow" | "unreadable";
  diff_source?: "oversized-local";
  diff_fallback?: DiffCaptureDeclineReason;
  diff_fallback_step?: string;
  increment_status?: string;
  increment_since?: string;
  increment_base?: "lookup-failed";
  increment_capture?: "empty" | "unreadable" | "too_large";
  report_context?: ReportContextFailure;
  report_context_issue?: number;
  applied_model?: "absent" | "unreadable" | "overflow" | "empty" | "invalid-json" | "invalid-document";
  report_doc?: "absent" | "unreadable" | "overflow" | "empty" | "invalid-json" | "invalid-document" | "stale-head";
  report_doc_error?: string;
  report_doc_head_sha?: string;
  budget_outcome?: BudgetExhaustedOutcome;
  error_code?: FailureCode;
  stderr_tail?: string;
  last_stage?: string;
  phase?: AttemptPhase;
  stage?: FailureStage;
};

export type ConsumerLog = {
  info: (fields: ConsumerLogFields, msg?: string) => void;
  warn: (fields: ConsumerLogFields, msg?: string) => void;
  error: (fields: ConsumerLogFields, msg?: string) => void;
};

/**
 * Outcome of one message pass (bugbot BB-3 + architect lock L4 + AL-1).
 * SIX DISTINCT typed outcomes never throw: a guard-held message
 * is scheduled for a per-message delayed retry and finally acked with a
 * warning — it is never rethrown into the immediate-retry ×3 → DLQ path; a
 * PAUSED message (the App's review_enabled=0) is acked directly after its
 * payload sha's claim is stamped `paused` — no review, no sandbox, never a
 * retry or a DLQ entry (a throw would be the wrong semantics for an operator
 * pause); a DEGRADED message (parse-fail) is acked directly after its
 * best-effort review_failures row + degraded comment and a `degraded` claim
 * stamp — a deterministic model-output failure where retry is deterministic
 * waste; a SUPERSEDED message is acked
 * directly because the ledger already holds a newer commit for its PR; a
 * BUDGET-EXHAUSTED message (the wall clock ended the review) is acked
 * directly after its Check `failure` and `budget-exhausted:` failure row —
 * a confirmed stop is terminal, so another paid delivery can only lose the
 * same clock again; an UNKNOWN message (the attempt's container could not be
 * proven) is acked directly with nothing changed — no result claimed, no
 * failure recorded, no container destroyed, no capacity released. Infra
 * failures keep the existing throw → retry → DLQ behavior (plus the AL-6
 * best-effort failure row before the rethrow).
 */
export type ProcessOutcome =
  | { kind: "ok" }
  | { kind: "routed" }
  | {
      kind: "guard-held";
      admission: AdmissionRefusalFields;
      heldHeadSha: string | null;
      commentClaimConsumed: boolean;
      level: ReviewLevel;
    }
  | { kind: "paused" }
  | { kind: "degraded" }
  | { kind: "superseded" }
  | { kind: "budget-exhausted"; outcome: BudgetExhaustedOutcome }
  | { kind: "unknown" };

/**
 * Why the guard held a message plus the caps it was measured against
 * (spec §1.3: the refusal is otherwise invisible — a held line without the
 * reason cannot tell a busy PR from a full deployment). `error` additionally
 * carries the storage cause, so a D1 fault is never read as the benign
 * released-between-statements race.
 */
export type AdmissionRefusalFields = Required<Pick<ConsumerLogFields, "system_cap" | "workspace_cap">> &
  Pick<ConsumerLogFields, "error_cause"> & {
    reason: InflightRefusal;
  };

/**
 * Release the `review_rerun_claims` row a manual rerun took before enqueue.
 * Terminal-state mapping for every terminal exit of a manual rerun:
 * - `completed`: publication applied (publishPhase) or degraded notice confirmed;
 * - `superseded`: skip/drop/paused (including every `settleSkippedRow` call),
 *   publication handoff, moved-head;
 * - `failed`: attempt failure, rejected/degraded publication failure.
 * Best-effort: a release fault is logged and never masks settlement. A non-manual
 * payload is a no-op.
 */
export async function releaseManualRerunClaimForPayload(
  db: PipelineEnv["DB"],
  payload: ReviewJobPayload,
  state: "completed" | "failed" | "superseded",
  log: Pick<ConsumerLog, "warn">,
): Promise<void> {
  if (payload.rerun_request_id === undefined) return;
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await releaseManualRerunClaim(db as unknown as D1Like, {
        id: payload.rerun_request_id,
        state,
        nowMs: Date.now(),
      });
      return;
    } catch (err) {
      lastError = err;
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  // ConsumerLogFields' event union is closed; keep this structured warning local to the helper.
  const fields = {
    ...payloadIdentityFields(payload),
    event: "manual_rerun_claim_release_failed",
    rerun_request_id: payload.rerun_request_id,
    target_state: state,
  } as unknown as ConsumerLogFields;
  log.warn(fields, `manual rerun claim release failed (${state}): ${detail}`);
}

/**
 * §7.9 skip settlement over one delivery's identity: a delivery that ACKs
 * before (or without) a handle leaves its attached run with nobody to
 * terminalize it, so the lifecycle takes that row and concludes it from the
 * head's own persisted review against the App's current gate — `neutral`
 * (with the skip reason) only when there is nothing to inherit.
 *
 * `attachedHeadSha` MUST be the head the delivery ATTACHED with — the payload's
 * own `head_sha`, or the PR watermark a mention carried — never the
 * authoritative checkout SHA: after a force push the checkout names a commit
 * with no attach row, and settling on it would be a silent no-op while the
 * stale run waited out its window. Dedup KEYS still use the checkout SHA; only
 * this settlement identity follows the attach.
 *
 * Best-effort by contract: one warn on a fault, and the caller's ACK/return is
 * never changed. A delivery with nothing to settle is announced only when the
 * caller asks for it (`announceNoOp`): every other caller has already logged
 * WHY it skipped, so a second line would merely repeat the reason — a paused
 * App must log exactly one line.
 */
export async function settleSkippedRow(
  deps: ProcessDeps,
  payload: ReviewJobPayload,
  attachedHeadSha: string | null | undefined,
  reason: string,
  opts: {
    announceNoOp?: boolean;
    paused?: boolean;
    attemptId?: string;
    /** Manual rerun claim state for this skip event; omitted maps to `"superseded"`. */
    claimState?: "superseded" | "failed";
  } = {},
): Promise<void> {
  // Released BEFORE the early-return guards: a missing Check attachment still
  // concludes the manual rerun's claim.
  await releaseManualRerunClaimForPayload(
    deps.env.DB,
    payload,
    opts.claimState ?? "superseded",
    deps.log,
  );
  // Pre-attempt callers hold no attempt id; the delivery key is the correlation
  // identity the read path and the backfill can still resolve.
  const deliveryKey = opts.attemptId === undefined ? deliveryKeyOf(payload) : undefined;
  const emitOutcome = (outcome: AttemptEventOutcome, detail: string): void =>
    emitCheckUpdate(deps, opts.attemptId ?? null, "settle", outcome, detail, deliveryKey);
  if (
    deps.checks?.settleSkipped === undefined ||
    attachedHeadSha === null ||
    attachedHeadSha === undefined ||
    payload.attachDeliveryId === undefined
  ) {
    if (opts.announceNoOp) {
      deps.log.info(
        payloadIdentityFields(payload),
        `check skip settlement skipped — nothing to settle for this delivery (${reason})`,
      );
      emitOutcome("skipped", `nothing to settle (${reason})`);
    }
    return;
  }
  // A warning is the only failure fact: the returned boolean may also be false
  // after it, and a second event would double-report the same decision.
  let failed = false;
  const failOnce = (detail: string): void => {
    if (failed) return;
    failed = true;
    emitOutcome("failed", detail);
  };
  try {
    const applied = await deps.checks.settleSkipped({
      scope: {
        appId: payload.botRef.appId,
        installationId: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.pr_number,
      },
      headSha: attachedHeadSha,
      triggeredBy: payload.triggered_by,
      action: payload.action,
      rerunCheckRunId: payload.rerun_check_run_id,
      rerunRequestId: payload.rerun_request_id,
      attachDeliveryId: payload.attachDeliveryId,
      reason,
      ...(opts.paused === true ? { paused: true } : {}),
      warn: (detail) => {
        deps.log.warn(payloadIdentityFields(payload), detail);
        failOnce(detail);
      },
    });
    if (failed) return;
    emitOutcome(applied ? "ok" : "skipped", applied ? reason : "settlement not applied");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(
      { ...payloadIdentityFields(payload), event: "check_skip_settle_failed" },
      `check skip settlement failed (the row is left to the recovery lane): ${detail}`,
    );
    failOnce(detail);
  }
}

async function settleAttemptPublication(
  deps: ProcessDeps,
  attemptId: string,
  fields: ConsumerLogFields,
  landed: readonly SettlementEffect[],
): Promise<void> {
  try {
    await settleAttemptIfDischarged(deps.env.DB, { attemptId, landed }, Date.now());
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(
      fields,
      `attempt settlement mark failed — the attempt stays unsettled in the duration report: ${detail}`,
    );
    emitStoreFault(deps, attemptId, "attempt_settlement", "write", detail);
  }
}

/**
 * Run one best-effort step under a hard deadline. Resolves `null` when the
 * deadline wins: the step keeps running (a fetch or a D1 statement cannot be
 * cancelled from here) but the caller stops waiting for it. A rejection still
 * propagates — the caller's single catch is what reports it.
 */
export async function boundedBestEffort<T>(step: Promise<T>, budgetMs: number): Promise<{ value: T } | null> {
  const { promise: deadline, resolve } = Promise.withResolvers<null>();
  const timer = setTimeout(() => resolve(null), budgetMs);
  try {
    return await Promise.race([step.then((value) => ({ value })), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export type CheckHandle = { attemptId: string; reviewAttemptId?: string; scope: Scope; githubAppId: number; headSha: string; lease: Lease;
  executorBotId?: string | null };

/**
 * The invocation's lifetime hook: the queue handler passes
 * `ctx.waitUntil` so a terminalize promise that outlives the consumer still
 * finishes. A rejection it sees after the consumer's budget elapsed is
 * reported from the hand-off as a warn, never left as an unhandled rejection.
 */
export type CheckBackgroundSink = { waitUntil(promise: Promise<unknown>): void };

/**
 * One invocation's ordered diagnostic writes. The queue belongs to the request,
 * delivery or Workflow run that created it, so a slow store on one invocation
 * can never hold another invocation's tail. The stored promise never rejects.
 */
export type DiagnosticQueue = { tail: Promise<unknown> };

export function createDiagnosticQueue(): DiagnosticQueue {
  return { tail: Promise.resolve() };
}

/** Submit a diagnostic write after this invocation's previous one. */
export function enqueueDiagnostic(
  queue: DiagnosticQueue,
  write: () => Promise<unknown>,
): Promise<unknown> {
  // A rejected write is recovered by invoking the next write from the rejection
  // handler, so one fault never stops the facts behind it.
  const next = queue.tail.then(write, write);
  queue.tail = next;
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  return settled;
}

/**
 * Every direct diagnostic write is submitted in fact order and never awaited:
 * a slow or blocked store must not spend the review's deadline or delay
 * settlement. `attempt_id` is always the REVIEW attempt id, never a Check
 * handle's own id. Attempt-correlated facts are stamped by the attempt's shared
 * logical clock, so they cannot sort before an observer or step fact that
 * already advanced it beyond wall time.
 */
type ExecutionEventSink = {
  env: { DB: D1Database };
  background?: CheckBackgroundSink;
  eventQueue?: DiagnosticQueue;
};

type ExecutionEventFields = {
  source?: AttemptEventSource;
  phase?: AttemptPhase | null;
  stage?: FailureStage | null;
  outcome?: AttemptEventOutcome | null;
  error_code?: FailureCode | null;
  duration_ms?: number | null;
};

function queueExecutionEvents(
  sink: ExecutionEventSink,
  attemptId: string | null,
  events: readonly AttemptEventInput[],
  secrets?: readonly string[],
): void {
  if (events.length === 0) return;
  // One stamp per batch, issued at submission by the attempt's shared clock.
  // A pre-attempt fact has no clock to share and keeps wall time.
  const submittedAt = attemptId === null ? Date.now() : nextAttemptEventMs(attemptId);
  const stamped = events.map((event) => ({
    ...event,
    ...(event.ts_ms === undefined ? { ts_ms: submittedAt } : {}),
    ...(secrets === undefined || event.secrets !== undefined ? {} : { secrets }),
  }));
  const queue = (sink.eventQueue ??= createDiagnosticQueue());
  const settled = enqueueDiagnostic(queue, () => appendAttemptEvents(sink.env.DB, stamped));
  sink.background?.waitUntil(settled);
}

function emitExecutionEvent(
  sink: ExecutionEventSink,
  attemptId: string | null,
  event: AttemptEventName,
  data: Record<string, unknown>,
  fields: ExecutionEventFields = {},
  secrets?: readonly string[],
): void {
  queueExecutionEvents(sink, attemptId, [
    {
      ...fields,
      source: fields.source ?? "workflow",
      event,
      attempt_id: attemptId,
      workflow_instance: attemptId,
      data,
    },
  ]);
}

function emitCheckUpdate(
  sink: ExecutionEventSink,
  attemptId: string | null,
  action: string,
  outcome: AttemptEventOutcome,
  detail: string,
  deliveryKey?: string,
  secrets?: readonly string[],
): void {
  queueExecutionEvents(sink, attemptId, [
    {
      source: "check",
      event: "check_update_finished",
      attempt_id: attemptId,
      delivery_key: deliveryKey ?? null,
      // The Workflow instance IS the attempt; a pre-attempt fact has neither.
      workflow_instance: attemptId,
      outcome,
      data: { action, outcome, detail: redactSecrets(detail) },
    },
  ], secrets);
}

function emitStoreFault(
  sink: ExecutionEventSink,
  attemptId: string | null,
  store: string,
  op: "read" | "write" | "mixed",
  detail: string,
  secrets?: readonly string[],
): void {
  emitExecutionEvent(sink, attemptId, "side_store_fault", {
    store,
    op,
    detail: redactSecrets(detail),
  }, {}, secrets);
}

function emitInputCapture(
  sink: ExecutionEventSink,
  attemptId: string | null,
  phase: AttemptPhase,
  input: string,
  fallback: string,
  step: string | null,
  reason: string | null,
  detail: string,
  secrets?: readonly string[],
): void {
  emitExecutionEvent(
    sink,
    attemptId,
    "workflow_input_capture",
    { input, fallback, step, reason, detail: redactSecrets(detail) },
    { phase },
    secrets,
  );
}

function emitReviewClassified(
  sink: ExecutionEventSink,
  attemptId: string | null,
  phase: AttemptPhase | null,
  data: Record<string, unknown>,
  secrets?: readonly string[],
): void {
  emitExecutionEvent(sink, attemptId, "workflow_review_classified", data, { phase }, secrets);
}

function emitPublicationRecorded(
  sink: ExecutionEventSink,
  attemptId: string | null,
  surface: string,
  outcome: string,
  detail: string,
  secrets?: readonly string[],
): void {
  emitExecutionEvent(
    sink,
    attemptId,
    "workflow_publication_recorded",
    { surface, outcome, detail: redactSecrets(detail) },
    { phase: "publish" },
    secrets,
  );
}

function emitSettlementPath(
  sink: ExecutionEventSink,
  attemptId: string | null,
  failure: { phase: AttemptPhase; stage: FailureStage },
  className: string,
  fields: {
    error_code: FailureCode;
    detail: string;
    reason?: string;
    budget_outcome?: unknown;
  },
  secrets?: readonly string[],
): void {
  emitExecutionEvent(
    sink,
    attemptId,
    "workflow_settlement_path",
    {
      class: className,
      reason: fields.reason ?? null,
      error_code: fields.error_code,
      budget_outcome: fields.budget_outcome ?? null,
      detail: redactSecrets(fields.detail),
    },
    { phase: failure.phase, stage: failure.stage, error_code: fields.error_code },
    secrets,
  );
}

export type CheckLifecycleHooks = {
  begin(input: {
    scope: Scope;
    githubAppId: number;
    headSha: string;
    triggeredBy: string;
    action: string;
    rerunCheckRunId?: number;
    rerunRequestId?: string;
    executionDeadlineMs: number;
    latch?: CheckBeginLatch;
    botId?: string;
    noTerminal?: boolean;
    reviewAttemptId?: string;
  }): Promise<CheckHandle | null>;
  beginForSettlement?(input: {
    scope: Scope;
    githubAppId: number;
    headSha: string;
    triggeredBy: string;
    action: string;
    rerunCheckRunId?: number;
    rerunRequestId?: string;
    owned?: { attemptId: string; lease: Lease };
    attachDeliveryId?: string;
    botId?: string;
  }): Promise<CheckHandle | null>;
  markInProgress?(input: {
    handle: CheckHandle;
    summary: string;
    updateBudgetMs: number;
    warn: (detail: string) => void;
  }): Promise<CheckPromotion>;
  terminalize(input: { handle: CheckHandle; publicationId: string | null;
    outcome: CheckTerminalOutcome;
    inheritedHeadSha?: string;
    budgetExhaustion?: BudgetExhaustedOutcome;
    failureDetail?: string;
    updateBudgetMs: number }): Promise<void>;
  abandonTerminalize?(input: {
    handle: CheckHandle;
    reason: string;
    outcome?: CheckTerminalOutcome;
    budgetExhaustion?: BudgetExhaustedOutcome;
    inheritedHeadSha?: string;
    firstRecoveryDelayMs?: number;
    failureDetail?: string;
  }): Promise<boolean>;
  settleSkipped?(input: {
    scope: Scope;
    headSha: string;
    triggeredBy: string;
    action: string;
    rerunCheckRunId?: number;
    rerunRequestId?: string;
    attachDeliveryId?: string;
    reason: string;
    warn?: (detail: string) => void;
    updateBudgetMs?: number;
  }): Promise<boolean>;
  markQueuedBehindInflight?(input: {
    scope: Scope;
    headSha: string;
    triggeredBy: string;
    action: string;
    rerunCheckRunId?: number;
    rerunRequestId?: string;
    attachDeliveryId?: string;
    summary: string;
    updateBudgetMs: number;
    warn: (detail: string) => void;
  }): Promise<boolean>;
};

const RECHECK_CATALOG_MAX_BYTES = 262_144;
const RECHECK_SLICE_MAX_LINES = 80;
const RECHECK_SLICE_MAX_BYTES = 8 * 1024;
const RECHECK_SLICES_PER_TARGET = 4;
const RECHECK_INPUT_MAX_BYTES = 512 * 1024;
const RECHECK_INPUT_SCHEMA = "mstar.recheck-input/v1";

async function withHookTimeout<T>(
  promise: Promise<T>,
  fallback: T,
  budgetMs: number,
  onBudgetElapsed?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      onBudgetElapsed?.();
      resolve(fallback);
    }, budgetMs);
  });
  promise.catch(() => {});
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function truncatedBody(body: string, length: number): string {
  const cut = Math.max(0, Math.min(length, body.length));
  if (cut >= body.length) return body;
  const end = cut > 0 && /[\uD800-\uDBFF]/.test(body[cut - 1]!) ? cut - 1 : cut;
  return body.slice(0, end) + BODY_TRUNCATED_SUFFIX;
}

/**
 * §7.7 step 2 journal check: an existing non-terminal publication row for
 * this exact scope/SHA (prepared/sending/unknown/confirmed) hands off to
 * recovery and ACKs — never a second paid review for the same head.
 * Terminal rows (applied/failed/superseded) do not hand off: the D1
 * idempotency check above already covered applied rows, and failed/superseded
 * heads are legitimately re-reviewable on a new trigger.
 */
export async function journalHandoffRow(
  db: PipelineEnv["DB"],
  scope: Scope,
  headSha: string,
): Promise<{ id: string; phase: PublicationRow["phase"] } | null> {
  return findPublicationJournal(db, { scope, headSha, phases: PUBLICATION_HANDOFF_PHASES });
}

/**
 * An explicit user retrigger (§7.1): the mention, or a GitHub Check rerequest
 * (which keeps its own Check generation rule). Both may re-arm a parked row.
 */
export function isExplicitTrigger(payload: ReviewJobPayload): boolean {
  if (payload.triggered_by === "issue_comment") return payload.comment_id !== undefined;
  if (payload.triggered_by === "manual_rerun") return payload.rerun_request_id !== undefined;
  return payload.triggered_by === "check_run" && payload.rerun_check_run_id !== undefined;
}

/**
 * The stable identity of one explicit trigger. A rerequest is identified by the
 * run the user asked to rerun: a redelivery of the same event is the same
 * trigger, while the next concluded generation is a new one.
 */
export function triggerIdentityOf(payload: ReviewJobPayload): string {
  if (payload.triggered_by === "manual_rerun") return `manual:${payload.rerun_request_id}`;
  return payload.triggered_by === "check_run"
    ? `rerun:${payload.rerun_check_run_id}`
    : `comment:${payload.comment_id}`;
}

/**
 * §7.1/§8.3: route ONE explicit user retrigger onto the SAME publication's
 * bounded recovery action, using the operator's trigger budget/cooldown. No
 * review, collect, publish, model or usage path is reachable from this helper;
 * the re-armed action still needs the normal absence-evidence gate before any
 * send. A non-explicit delivery returns `null` — the automatic lane owns those
 * rows, and a trigger must not spend its budget on them.
 */
export async function rearmPublicationForTrigger(
  deps: Pick<ProcessDeps, "env" | "log">,
  payload: ReviewJobPayload,
  scope: Scope,
  publicationId: string,
): Promise<PublicationTriggerRearmResult | null> {
  if (!isExplicitTrigger(payload)) return null;
  let budget = publicationTriggerBudgetOf(RECONCILE_DEFAULTS);
  try {
    const settings = await getReconcileSettings(deps.env.DB);
    budget = publicationTriggerBudgetOf(settings.values);
    if (settings.issue !== null) {
      deps.log.warn(
        { ...toBaseFields(payload), event: "review_trigger_budget_degraded" },
        `trigger budget settings unreadable (${JSON.stringify(settings.issue)}) — using the documented defaults`,
      );
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(
      { ...toBaseFields(payload), event: "review_trigger_budget_degraded" },
      `trigger budget settings read failed (${detail}) — using the documented defaults`,
    );
  }
  return await rearmPublicationFromTrigger(deps.env.DB, {
    publicationId,
    scope,
    triggerId: triggerIdentityOf(payload),
    actor: null,
    nowMs: Date.now(),
    maxAttempts: budget.maxAttempts,
    cooldownMs: budget.cooldownMs,
  });
}

/**
 * §7.1/§7.2: the ONE handoff both trigger kinds share. It links the Check to
 * the exact publication, routes an explicit mention into the bounded re-arm,
 * concludes visibly on refusal, and records the durable owed-Check obligation
 * whenever this delivery cannot itself give the user a truthful Check. An
 * automatic delivery keeps its old behavior: link + defer, no trigger budget.
 */
async function settlePublicationHandoff(input: {
  deps: ProcessDeps;
  ref: AttemptRef;
  payload: ReviewJobPayload;
  fields: ConsumerLogFields;
  scope: Scope;
  sandboxId: string;
  headSha: string;
  check: CheckSettlement;
  publication: { id: string; phase: PublicationRow["phase"]; hasProof?: boolean };
  checkCreate: { state: CheckRecoveryOwedCreateState; fault: string | null };
}): Promise<void> {
  const { deps, ref, payload, fields, scope, sandboxId, headSha, check, publication } = input;
  const attemptId = ref.attemptId;
  const nowMs = Date.now();
  deps.log.info(
    fields,
    `publication journal hit (phase ${publication.phase}, id ${publication.id}) — handing off to recovery, ack without a second paid review`,
  );
  emitReviewClassified(deps, attemptId, "prepare", {
    class: "publication_exists",
    assignment_max_bytes: null,
    required_bytes: null,
    claimed_head_sha: payload.head_sha,
    checked_out_head_sha: headSha,
  });

  const explicit = isExplicitTrigger(payload);
  const triggerId = explicit ? triggerIdentityOf(payload) : `delivery:${attemptId}`;
  const debtId = explicit ? checkRecoveryOwedId(scope.appId, triggerId) : null;
  const reliableHeadSha = payload.head_sha ?? null;
  // §7.2: an owed row is the record of what this trigger may retry. It must be
  // checked BEFORE any re-arm: a different (or unverifiable) target is never
  // re-armed, and an unreadable row cannot grant that authority either.
  let debtBlocked = false;
  if (debtId !== null) {
    try {
      const debt = await readCheckRecoveryOwedById(deps.env.DB, debtId);
      if (debt !== null && owedDebtBlocks(debt, publication.id, headSha, reliableHeadSha)) {
        debtBlocked = true;
        deps.log.warn(
          fields,
          `owed Check ${debtId} records another target (publication ${debt.publicationId ?? "none"}, head ${debt.headSha?.slice(0, 7) ?? "unknown"}) or has no reliable trigger head — no re-arm; the debt stays open`,
        );
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      // Without the row we cannot tell "no debt" from "another target": the
      // handoff must NOT complete silently. A throw keeps the step retryable.
      throw new Error(
        `owed Check ${debtId} could not be read before re-arm (${detail}) — no recovery was authorised and the delivery is retried`,
      );
    }
  }
  let trigger: PublicationTriggerRearmResult | null = null;
  let triggerFault: string | null = null;
  if (explicit && !debtBlocked && publication.phase !== "applied") {
    try {
      trigger = await rearmPublicationForTrigger(deps, payload, scope, publication.id);
    } catch (err) {
      triggerFault = err instanceof Error ? err.message : String(err);
    }
    const triggerClass =
      triggerFault !== null
        ? "trigger_refused"
        : trigger!.kind === "armed"
          ? "trigger_rearmed"
          : trigger!.kind === "coalesced"
            ? "trigger_coalesced"
            : trigger!.kind === "deferred"
              ? "trigger_deferred"
              : "trigger_refused";
    emitReviewClassified(deps, attemptId, "prepare", {
      class: triggerClass,
      assignment_max_bytes: null,
      required_bytes: null,
      claimed_head_sha: payload.head_sha,
      checked_out_head_sha: headSha,
    });
    if (triggerFault !== null) {
      deps.log.warn(
        fields,
        `publication retrigger re-arm faulted (${triggerFault}) — the obligation is recorded against this trigger, no second review`,
      );
    } else {
      deps.log.info(
        fields,
        trigger!.kind === "armed"
          ? "publication retrigger re-armed one bounded recovery action; no paid review, a send still needs absence evidence"
          : `publication retrigger ${trigger!.kind}; no paid review started`,
      );
    }
  }
  const refused = trigger?.kind === "refused" ? trigger : null;
  const handoffReason =
    publication.phase === "applied"
      ? "publication already applied"
      : refused !== null
        ? `publication recovery refused (${refused.reason}); no new review was run`
        : triggerFault !== null
          ? "publication retrigger could not be armed; no new review was run"
          : trigger?.kind === "armed"
            ? "publication retrigger armed"
            : "publication journal handoff";
  const nextAttemptMs = trigger?.kind === "deferred" ? trigger.nextMs : nowMs + CHECK_BACKOFF_MS[0]!;
  // An applied publication is one answer for the publication, not for this
  // trigger: without a Check of its own the request still owes one.
  const cause: CheckRecoveryOwedCause | null =
    !explicit
      ? null
      : triggerFault !== null
        ? "store-fault"
        : refused !== null
          ? "refused"
          : trigger?.kind === "coalesced"
            ? "coalesced"
            : check.handle === null
              ? input.checkCreate.state === "unknown"
                ? "create-uncertain"
                : "create-failed"
              : null;

  let linkRefused = false;
  // A THROW from the link/handoff write is not a refusal: the assignment never
  // ran, so the debt below must carry this exact trigger, head, publication and
  // Check attempt for the recovery lane to replay.
  let linkFault: string | null = null;
  if (check.handle !== null) {
    const handoffFields = {
      ...fields,
      sandbox_id: sandboxId,
      attempt_id: check.handle.attemptId,
      check_reason: handoffReason,
    };
    try {
      linkRefused = !(await linkCheckPublication(
        deps.env.DB,
        check.handle.attemptId,
        check.handle.lease,
        publication.id,
        nowMs,
      ));
      if (linkRefused) {
        deps.log.warn(
          { ...handoffFields, event: "check_abandon_not_owned" },
          "publication link refused by the check lease fence — the obligation is recorded and the recovery lane adopts the row",
        );
        emitCheckUpdate(deps, attemptId, "abandon", "failed", "publication link refused by the check lease fence");
      }
      if (refused !== null || triggerFault !== null) {
        // A refused retrigger or a failed re-arm is a visible failure, never a
        // deferral into a recovery nothing armed. The row keeps its
        // publication link, so late proof can still correct it.
        await check.abandon(check.handle, handoffReason, {
          outcome: "local-error",
          failureDetail: triggerFault === null ? handoffReason : `${handoffReason} (${triggerFault})`,
        });
      } else if (
        !(await deferCheckRecovery(
          deps.env.DB,
          check.handle.attemptId,
          check.handle.lease,
          { state: "remote-unconfirmed", nextAttemptMs, reason: handoffReason },
          nowMs,
        ))
      ) {
        deps.log.warn(
          { ...handoffFields, event: "check_abandon_not_owned" },
          "claim release refused by the check lease fence — the row keeps its lease and the deadline path concludes it",
        );
        emitCheckUpdate(deps, attemptId, "abandon", "failed", "claim release refused by the check lease fence");
      } else if (!linkRefused) {
        // The Check is now precisely linked to this trigger's publication and
        // the recovery lane owns it, so this trigger's obligation is discharged.
        await resolveCompatibleOwedCheck(
          deps,
          fields,
          checkRecoveryOwedId(scope.appId, triggerId),
          publication.id,
          headSha,
          reliableHeadSha,
          check.handle.attemptId,
          nowMs,
        ).catch(() => false);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      linkFault = detail;
      deps.log.warn(
        { ...handoffFields, event: "check_abandon_failed" },
        `publication journal handoff faulted (the exact obligation is recorded for the recovery lane): ${detail}`,
      );
      emitCheckUpdate(deps, attemptId, "abandon", "failed", detail);
    }
  } else {
    await settleSkippedRow(deps, payload, payload.head_sha, "a publication for this head already exists", {
      attemptId,
    });
  }

  const recordDebt = async (
    debtTriggerId: string,
    debtCause: CheckRecoveryOwedCause,
    alert: string,
  ): Promise<void> => {
    await recordCheckRecoveryOwed(deps.env.DB, {
      publicationId: publication.id,
      triggerId: debtTriggerId,
      appId: scope.appId,
      installationId: scope.installationId,
      owner: scope.owner,
      repo: scope.repo,
      prNumber: scope.prNumber,
      headSha,
      triggeredBy: payload.triggered_by,
      action: payload.action,
      cause: debtCause,
      createState: check.handle !== null ? "known" : input.checkCreate.state,
      checkAttemptId: check.handle?.attemptId ?? null,
      alert,
      nowMs,
      nextAttemptMs,
    });
    deps.log.warn(
      fields,
      `owed Check recorded for ${debtTriggerId} (${debtCause}) — M7 creates/adopts it later; the user request is not silently dropped`,
    );
  };
  if (debtBlocked) {
    // Nothing is written for a target this trigger does not own or cannot
    // prove: the existing row (if any) stays exactly as it is.
  } else if (explicit && triggerFault !== null && linkFault !== null) {
    // TWO distinct faults: the action debt keeps its own row (priority) and
    // the link fault is persisted separately, so one can never overwrite the
    // other's cause or retry path.
    await recordDebt(
      triggerId,
      "store-fault",
      `trigger ${triggerId} on publication ${publication.id}: the recovery re-arm did not commit (${triggerFault}); no new review was started, and another mention may retry the same stored publication`,
    );
    await recordDebt(
      `${triggerId}:link`,
      "link-failed",
      `trigger ${triggerId} on publication ${publication.id}: the Check handoff write also faulted (${linkFault}); Check ${check.handle?.attemptId ?? "attempt"} is recorded for a safe link and no duplicate is created`,
    );
  } else if (explicit) {
    const debtCause: CheckRecoveryOwedCause | null =
      linkFault !== null ? "link-failed" : linkRefused ? "store-fault" : cause;
    if (debtCause !== null) {
      const alert =
        debtCause === "link-failed"
          ? `trigger ${triggerId} on publication ${publication.id}: the Check handoff write faulted (${linkFault}); the Check ${check.handle?.attemptId ?? "attempt"} is recorded for recovery and no duplicate is created`
          : debtCause === "store-fault"
          ? `trigger ${triggerId} on publication ${publication.id}: the recovery re-arm or Check link did not commit (${triggerFault ?? "link refused"}); no new review was started, and another mention may retry the same stored publication`
          : debtCause === "refused"
            ? `trigger ${triggerId} on publication ${publication.id}: publication recovery refused (${refused?.reason ?? "unknown"}); no new review was run`
            : debtCause === "coalesced"
              ? `trigger ${triggerId} on publication ${publication.id}: recovery already owns this publication (${trigger?.kind === "coalesced" ? trigger.action : "active"}); the Check is concluded from its proof when it lands`
              : `trigger ${triggerId} on publication ${publication.id}: no Check could be created for ${headSha.slice(0, 7)} (${debtCause}); publication recovery still ran and no new review was started`;
      await recordDebt(triggerId, debtCause, alert);
    }
  }
  await releaseManualRerunClaimForPayload(deps.env.DB, payload, "superseded", deps.log);
}

async function applyPendingLifecycleJournals(
  db: PipelineEnv["DB"],
  scope: Scope,
  nowMs: number,
): Promise<boolean> {
  const rows = await db
    .prepare(
      `SELECT id FROM review_publications
       WHERE app_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ?
         AND phase = 'confirmed' AND recovery_state = 'pending'
       ORDER BY created_ms, id LIMIT 10`,
    )
    .bind(scope.appId, scope.installationId, scope.owner, scope.repo, scope.prNumber)
    .all<{ id: string }>();
  for (const { id } of rows.results) {
    const lease = await claimPublication(db, id, `consumer-journal-apply:${id}`, nowMs, "confirmed");
    if (lease === null) return false;
    let applied = false;
    try {
      const at = Date.now();
      const publication = await readPublication(db, id);
      if (publication === null) return false;
      const attemptId = publication.payload.attemptId;
      const settlement =
        attemptId === undefined
          ? null
          : await settlementStatementIfDischarged(
              db,
              {
                attemptId,
                publicationId: id,
                landed: ["publication"],
              },
              at,
            );
      applied = await applyPublishedLifecycle(db, id, lease, at, undefined, () =>
        settlement === null ? [] : [settlement],
      );
    } catch {
      return false;
    }
    if (!applied) return false;
  }
  return true;
}

/**
 * The most recent REVIEWED head of this PR, BY THIS APP, whose review was not
 * an `incomplete` (stopped) run and whose own capture did not fail — the base
 * an incremental round diffs against. Both exclusions are on purpose: a stopped
 * round never scanned its scope, and a round whose diff capture failed
 * published a verdict without evidence. Diffing against either would silently
 * inherit that gap.
 *
 * `bot_id` is part of the identity: two bots can review one installation's PRs,
 * and `reviews` is keyed per (installation, owner, repo, pr) without it, so an
 * unfiltered read could hand bot B the head bot A reviewed and skip exactly the
 * commits B never saw. Legacy rows (`bot_id` NULL) predate per-bot attribution
 * and belong to the retired global bot, so no current bot can match them.
 *
 * One row per reviewed sha, and `reviewed_at` is second-resolution, so `rowid`
 * breaks same-second ties in insertion order.
 */
export async function findIncrementBase(db: PipelineEnv["DB"], scope: Scope): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT head_sha FROM reviews
       WHERE bot_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ?
         AND verdict <> 'incomplete'
         AND context_incomplete = 0
       ORDER BY reviewed_at DESC, rowid DESC
       LIMIT 1`,
    )
    .bind(scope.appId, scope.installationId, scope.owner, scope.repo, scope.prNumber)
    .first<{ head_sha: string }>();
  return row?.head_sha ?? null;
}

const ISSUE_REF_RE =
  /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved|refs?|references?)(?::\s*|\s+)#(\d+)\b/gi;

/**
 * Extract the issue numbers a PR body claims to close or reference. A finite
 * keyword table over the body text; duplicates collapse, order is first
 * appearance, and the list is capped by the caller (`PR_CONTEXT_MAX_ISSUES`).
 */
export function extractIssueRefs(prBody: string): number[] {
  const seen = new Set<number>();
  for (const match of prBody.matchAll(ISSUE_REF_RE)) {
    const issueNumber = Number(match[1]);
    if (Number.isInteger(issueNumber) && issueNumber > 0) seen.add(issueNumber);
  }
  return [...seen];
}

function clampContextText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n[... truncated ...]`;
}

/**
 * Per-call bound for the capture's own `gh` reads (ms). Far below
 * `EXEC_TIMEOUT_GIT_MS` because the capture is best-effort narrative, and each
 * read is further capped by what the DERIVED runner deadline still owes.
 *
 * Budget arithmetic (the attempt's frozen deadline minus the 234_000 ms reserve
 * at the defaults → a 966_000 ms pre-runner cutoff at the 20-minute cap): the
 * gate needs the capture's worst case (1 + PR_CONTEXT_MAX_ISSUES) × 30_000 =
 * 120_000 ms plus the post-runner bounded reads (3 × POST_RUNNER_READ_TIMEOUT_MS
 * = 90_000 ms) still ahead of that cutoff, so it fits on every level — `deep`
 * included, whose 646_000 ms maximum is a ceiling the cutoff never grants in
 * full. Changing any term re-derives the gate.
 */
export const PR_CONTEXT_EXEC_TIMEOUT_MS = 30_000;

/**
 * Worst-case cost of the whole capture: the PR read plus every allowed issue
 * read, each able to consume its full `PR_CONTEXT_EXEC_TIMEOUT_MS` window.
 * 120_000ms at the current cap — the sum the gate reserves before it runs.
 */
export const PR_CONTEXT_WORST_CASE_MS = (1 + PR_CONTEXT_MAX_ISSUES) * PR_CONTEXT_EXEC_TIMEOUT_MS;

async function capturePrContext(
  sandbox: ReviewSandbox,
  payload: ReviewJobPayload,
  token: string,
  log: ConsumerLog,
  fields: ConsumerLogFields,
  runnerDeadlineMs: number,
  onCapture?: (cause: ReportContextFailure, detail: string) => void,
  caCertPath?: string,
): Promise<PrContext | undefined> {
  const ghEnv = { GH_TOKEN: token, ...(caCertPath === undefined ? {} : { SSL_CERT_FILE: caCertPath }) };
  const warn = (cause: ReportContextFailure, issue?: number): void => {
    const detail = `report context ${cause}${issue === undefined ? "" : ` (issue #${issue})`} — report sections degrade to none`;
    log.warn(
      { ...fields, report_context: cause, ...(issue === undefined ? {} : { report_context_issue: issue }) },
      detail,
    );
    onCapture?.(cause, detail);
  };
  const readBudget = (): number | null => {
    const left = Math.min(PR_CONTEXT_EXEC_TIMEOUT_MS, runnerDeadlineMs - Date.now());
    return left > 0 ? left : null;
  };
  const remainingMs = runnerDeadlineMs - Date.now();
  const captureBudgetMs = PR_CONTEXT_WORST_CASE_MS + POST_RUNNER_READ_BUDGET_MS;
  if (remainingMs < captureBudgetMs) {
    const detail = `report context budget — ${remainingMs}ms left before the derived runner deadline, the capture costs up to ${PR_CONTEXT_WORST_CASE_MS}ms and the post-runner reads ${POST_RUNNER_READ_BUDGET_MS}ms — skipped, report sections degrade to none`;
    log.warn({ ...fields, report_context: "budget" }, detail);
    onCapture?.("budget", detail);
    return undefined;
  }
  const prTimeout = readBudget();
  if (prTimeout === null) {
    warn("budget");
    return undefined;
  }
  const prRead = await sandbox
    .runCommand(prBodyCommand(payload.owner, payload.repo, payload.pr_number), {
      env: ghEnv,
      timeout: prTimeout,
    })
    .catch(() => null);
  if (prRead === null || prRead.exitCode !== 0) {
    warn("pr-view");
    return undefined;
  }
  let prBody: string;
  try {
    const parsed = JSON.parse(prRead.stdout) as { body?: unknown };
    prBody = typeof parsed.body === "string" ? parsed.body : "";
  } catch {
    warn("pr-view-json");
    return undefined;
  }
  const issues: PrContext["issues"] = [];
  const maxIssueReads = Math.min(
    PR_CONTEXT_MAX_ISSUES,
    Math.floor((runnerDeadlineMs - Date.now()) / PR_CONTEXT_EXEC_TIMEOUT_MS),
  );
  for (const issueNumber of extractIssueRefs(prBody).slice(0, Math.max(0, maxIssueReads))) {
    const issueTimeout = readBudget();
    if (issueTimeout === null) {
      warn("budget");
      break;
    }
    const issueRead = await sandbox
      .runCommand(issueViewCommand(payload.owner, payload.repo, issueNumber), {
        env: ghEnv,
        timeout: issueTimeout,
      })
      .catch(() => null);
    if (issueRead === null || issueRead.exitCode !== 0) {
      warn("issue-view", issueNumber);
      continue;
    }
    try {
      const parsed = JSON.parse(issueRead.stdout) as { number?: unknown; title?: unknown; body?: unknown };
      if (typeof parsed.number !== "number" || typeof parsed.title !== "string") {
        warn("issue-view-json", issueNumber);
        continue;
      }
      issues.push({
        number: parsed.number,
        title: clampContextText(parsed.title, PR_CONTEXT_MAX_CHARS),
        body: clampContextText(typeof parsed.body === "string" ? parsed.body : "", PR_CONTEXT_MAX_CHARS),
      });
    } catch {
      warn("issue-view-json", issueNumber);
      continue;
    }
  }
  return { prBody: clampContextText(prBody, PR_CONTEXT_MAX_CHARS), issues };
}

type HunkLine = { old: number | null; new: number | null; oldBefore: number; newBefore: number; text: string };

type ParsedDiffHunk = {
  oldStart: number;
  oldLines: string[];
  newStart: number;
  newLines: string[];
  lines: HunkLine[];
};

type ParsedDiffFile = {
  path: string;
  oldPath: string | null;
  deleted: boolean;
  oldBlobOid: string | null;
  headBlobOid: string | null;
  hunks: ParsedDiffHunk[];
};

const MAX_PR_CHANGED_PATHS = 2_000;
const MAX_PR_CHANGED_PATH_CHARS = 500;

/** Decode git's C-quoted path form (`"a/ren\tamed.txt"`, octal UTF-8 bytes). */
function unquoteGitPath(raw: string): string {
  const text = raw.endsWith("\t") ? raw.slice(0, -1) : raw;
  if (!text.startsWith('"') || !text.endsWith('"') || text.length < 2) return text;
  const bytes: number[] = [];
  const inner = text.slice(1, -1);
  const encoder = new TextEncoder();
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      bytes.push(...encoder.encode(ch));
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) break;
    if (next >= "0" && next <= "7") {
      const octal = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(octal)) {
        bytes.push(parseInt(octal, 8));
        i += 3;
        continue;
      }
    }
    const escapes: Record<string, number> = { t: 9, n: 10, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, "\\": 92 };
    if (escapes[next] !== undefined) {
      bytes.push(escapes[next]!);
      i += 1;
      continue;
    }
    bytes.push(...encoder.encode(next));
    i += 1;
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function stripDiffPathPrefix(path: string, prefix: "a/" | "b/"): string {
  return path.startsWith(prefix) ? path.slice(2) : path;
}

/** Collect every changed path from a complete unified diff, including binary/mode-only/rename records. */
export function parseFullDiffChangedPaths(diffText: string): string[] {
  const paths: string[] = [];
  let gitHeaderRest: string | null = null;
  let renameFrom: string | null = null;
  let renameTo: string | null = null;
  let oldPath: string | null = null;
  let newPath: string | null = null;
  let inHunk = false;

  const flush = (): void => {
    const record: string[] = [];
    if (renameTo !== null) record.push(renameTo);
    if (renameFrom !== null) record.push(renameFrom);
    if (record.length === 0) {
      if (newPath !== null) record.push(newPath);
      if (oldPath !== null) record.push(oldPath);
    }
    if (record.length === 0 && gitHeaderRest !== null) {
      const header = gitHeaderRest;
      const quoted = /^"((?:[^"\\]|\\.)*)"\s+"((?:[^"\\]|\\.)*)"$/.exec(header);
      if (quoted !== null) {
        record.push(stripDiffPathPrefix(unquoteGitPath(`"${quoted[2]!}"`), "b/"));
      } else if (header.startsWith("a/")) {
        const body = header.slice(2);
        let selected: string | undefined;
        let searchFrom = 0;
        while (true) {
          const at = body.indexOf(" b/", searchFrom);
          if (at < 0) break;
          const left = body.slice(0, at);
          const right = body.slice(at + 3);
          if (left === right) {
            selected = right;
            break;
          }
          if (selected === undefined) selected = right;
          searchFrom = at + 3;
        }
        if (selected !== undefined) record.push(selected);
      }
    }
    paths.push(...record);
    gitHeaderRest = null;
    renameFrom = null;
    renameTo = null;
    oldPath = null;
    newPath = null;
    inHunk = false;
  };

  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      gitHeaderRest = line.slice("diff --git ".length);
      continue;
    }
    if (gitHeaderRest === null) continue;
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (inHunk) continue;
    if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
      renameFrom = unquoteGitPath(line.slice(line.indexOf(" from ") + 6));
      continue;
    }
    if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      renameTo = unquoteGitPath(line.slice(line.indexOf(" to ") + 4));
      continue;
    }
    if (line.startsWith("--- ")) {
      const target = unquoteGitPath(line.slice(4));
      if (target !== "/dev/null") oldPath = stripDiffPathPrefix(target, "a/");
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = unquoteGitPath(line.slice(4));
      if (target !== "/dev/null") newPath = stripDiffPathPrefix(target, "b/");
      continue;
    }
  }
  flush();
  return paths;
}

/** Expand numstat path fields, including `{old => new}` rename forms. */
export function expandNumstatChangedPaths(numstatLines: readonly string[]): string[] {
  const paths: string[] = [];
  for (const line of numstatLines) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const rawPath = unquoteGitPath(parts.slice(2).join("\t"));
    if (rawPath.includes(" => ")) {
      const braced = /^(.*)\{([^{}]*) => ([^{}]*)\}(.*)$/.exec(rawPath);
      if (braced !== null) {
        const [, head, oldMiddle, newMiddle, tail] = braced;
        paths.push(`${head}${oldMiddle}${tail}`, `${head}${newMiddle}${tail}`);
      } else {
        const at = rawPath.indexOf(" => ");
        paths.push(rawPath.slice(0, at), rawPath.slice(at + 4));
      }
      continue;
    }
    paths.push(rawPath);
  }
  return paths;
}

/** Parse only complete lines of a bounded diff prefix; a clipped last line is dropped. */
function parseDiffPrefixPaths(prefix: string | undefined): string[] {
  if (prefix === undefined) return [];
  const lastNewline = prefix.lastIndexOf("\n");
  return lastNewline < 0 ? [] : parseFullDiffChangedPaths(prefix.slice(0, lastNewline + 1));
}

export function resolvePrChangedPaths(input: {
  parsedFullPaths: readonly string[] | undefined;
  sinceSha: string | null;
  lineCommentDiffPrefix: string | undefined;
  numstatLines: readonly string[];
}): string[] {
  const raw =
    input.parsedFullPaths !== undefined
      ? input.parsedFullPaths
      : input.sinceSha === null
        ? expandNumstatChangedPaths(input.numstatLines)
        : [
            ...parseDiffPrefixPaths(input.lineCommentDiffPrefix),
            ...expandNumstatChangedPaths(input.numstatLines),
          ];
  return sanitizeChangedPaths(raw);
}

/** Single-line, non-empty, deduplicated and bounded repo-relative paths. */
export function sanitizeChangedPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const trimmed = raw.replace(/\r/g, "").trim();
    if (trimmed === "" || trimmed.includes("\n") || trimmed.includes("\0") || trimmed === "/dev/null") continue;
    const bounded = trimmed.slice(0, MAX_PR_CHANGED_PATH_CHARS);
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    out.push(bounded);
    if (out.length >= MAX_PR_CHANGED_PATHS) break;
  }
  return out;
}

function parseUnifiedDiffFiles(diffText: string): ParsedDiffFile[] {
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let hunk: ParsedDiffHunk | null = null;
  let remainingOld = 0;
  let remainingNew = 0;
  let oldNo = 0;
  let newNo = 0;
  for (const line of diffText.split("\n")) {
    if (hunk !== null && (remainingOld > 0 || remainingNew > 0)) {
      const marker = line.charAt(0);
      const text = line.slice(1);
      if (marker === " " || marker === "-" || marker === "+") {
        hunk.lines.push({
          old: marker === "+" ? null : oldNo,
          new: marker === "-" ? null : newNo,
          oldBefore: oldNo,
          newBefore: newNo,
          text,
        });
      }
      if (marker === " " || marker === "-") {
        hunk.oldLines.push(text);
        oldNo += 1;
        remainingOld -= 1;
      }
      if (marker === " " || marker === "+") {
        hunk.newLines.push(text);
        newNo += 1;
        remainingNew -= 1;
      }
      if (remainingOld <= 0 && remainingNew <= 0) hunk = null;
      continue;
    }
    if (line.startsWith("diff --git ")) {
      current = { path: "", oldPath: null, deleted: false, oldBlobOid: null, headBlobOid: null, hunks: [] };
      files.push(current);
      hunk = null;
      continue;
    }
    if (current === null) continue;
    if (line.startsWith("index ")) {
      const match = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line);
      if (match) {
        current.oldBlobOid = match[1]!;
        current.headBlobOid = match[2]!;
      }
      continue;
    }
    if (line.startsWith("--- ")) {
      const target = line.slice(4).trim();
      current.oldPath = target === "/dev/null" ? null : target.startsWith("a/") ? target.slice(2) : target;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target === "/dev/null") {
        current.deleted = true;
        current.path = current.oldPath ?? "";
      } else {
        current.path = target.startsWith("b/") ? target.slice(2) : target;
      }
      continue;
    }
    const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkHeader) {
      hunk = {
        oldStart: Number(hunkHeader[1]),
        oldLines: [],
        newStart: Number(hunkHeader[3]),
        newLines: [],
        lines: [],
      };
      current.hunks.push(hunk);
      remainingOld = hunkHeader[2] === undefined ? 1 : Number(hunkHeader[2]);
      remainingNew = hunkHeader[4] === undefined ? 1 : Number(hunkHeader[4]);
      oldNo = hunk.oldStart;
      newNo = hunk.newStart;
      if (remainingOld <= 0 && remainingNew <= 0) hunk = null;
    }
  }
  return files;
}

function buildEvidenceCatalog(
  diffText: string,
  targets: RecheckTarget[],
  captureSha: string,
): {
  slices: EvidenceSlice[];
  excludedTargets: Set<string>;
  catalogBudgetExcluded: Set<string>;
  sliceIdsByRowId: Map<string, string[]>;
} {
  const slices: EvidenceSlice[] = [];
  const excludedTargets = new Set<string>();
  const catalogBudgetExcluded = new Set<string>();
  const sliceIdsByRowId = new Map<string, string[]>();
  if (diffText === "") {
    for (const target of targets) {
      if (target.original.filePath === null) excludedTargets.add(target.rowId);
    }
    return { slices, excludedTargets, catalogBudgetExcluded, sliceIdsByRowId };
  }
  const files = parseUnifiedDiffFiles(diffText);
  let budget = RECHECK_CATALOG_MAX_BYTES;
  const sliceIdByKey = new Map<string, string>();
  const sizeOf = (slice: EvidenceSlice): number => jsonByteLength(slice);

  type Draft = {
    file: ParsedDiffFile;
    kind: EvidenceSlice["kind"];
    oldStart: number;
    oldLines: string[];
    newStart: number;
    newLines: string[];
    addedNewLines: number[];
    complete: boolean;
  };

  const windowDraft = (file: ParsedDiffFile, hunk: ParsedDiffHunk, from: number, to: number): Draft => {
    const window = hunk.lines.slice(from, to);
    return {
      file,
      kind: "hunk",
      oldStart: window[0]!.oldBefore,
      oldLines: window.flatMap((line) => (line.old === null ? [] : [line.text])),
      newStart: window[0]!.newBefore,
      newLines: window.flatMap((line) => (line.new === null ? [] : [line.text])),
      addedNewLines: window.flatMap((line) => (line.old === null && line.new !== null ? [line.new] : [])),
      complete: true,
    };
  };

  const draftsOf = (file: ParsedDiffFile, hunk: ParsedDiffHunk): Draft[] => {
    const fits =
      hunk.oldLines.length <= RECHECK_SLICE_MAX_LINES && hunk.newLines.length <= RECHECK_SLICE_MAX_LINES;
    if (fits) {
      return [
        {
          file,
          kind: file.deleted ? "deleted-file" : "hunk",
          oldStart: hunk.oldStart,
          oldLines: hunk.oldLines,
          newStart: hunk.newStart,
          newLines: hunk.newLines,
          addedNewLines: file.deleted
            ? []
            : hunk.lines.flatMap((line) => (line.old === null && line.new !== null ? [line.new] : [])),
          complete: file.deleted ? hunk.oldStart === 1 : true,
        },
      ];
    }
    if (file.deleted) return [];
    const drafts: Draft[] = [];
    for (let from = 0; from < hunk.lines.length; from += RECHECK_SLICE_MAX_LINES) {
      drafts.push(windowDraft(file, hunk, from, Math.min(from + RECHECK_SLICE_MAX_LINES, hunk.lines.length)));
    }
    return drafts;
  };

  const addSlice = (draft: Draft, id: string): EvidenceSlice | "size" | "catalog" => {
    const slice: EvidenceSlice = {
      id,
      headSha: captureSha,
      baseSha: captureSha,
      path: draft.file.path,
      oldPath: draft.file.oldPath,
      kind: draft.kind,
      oldStart: draft.oldStart,
      oldLines: draft.oldLines,
      newStart: draft.newStart,
      newLines: draft.newLines,
      addedNewLines: draft.addedNewLines,
      oldBlobOid: draft.file.oldBlobOid,
      headBlobOid: draft.file.headBlobOid,
      absentAtHead: draft.file.deleted,
      complete: draft.complete,
    };
    const bytes = sizeOf(slice);
    if (bytes > RECHECK_SLICE_MAX_BYTES) return "size";
    if (bytes > budget) return "catalog";
    return slice;
  };

  for (const target of targets) {
    const filePath = target.original.filePath;
    if (filePath === null) {
      excludedTargets.add(target.rowId);
      continue;
    }
    const matching = files.filter((f) => f.path === filePath || f.oldPath === filePath);
    if (matching.length === 0) {
      continue;
    }
    const lineAnchor = target.original.lineStart ?? 0;
    const candidates: Draft[] = matching.flatMap((file) => file.hunks.flatMap((hunk) => draftsOf(file, hunk)));
    candidates.sort(
      (a, b) =>
        Math.abs(a.oldStart - lineAnchor) - Math.abs(b.oldStart - lineAnchor) ||
        a.oldStart - b.oldStart,
    );
    let included = 0;
    let catalogDenied = false;
    const referenced: string[] = [];
    for (const draft of candidates) {
      if (included >= RECHECK_SLICES_PER_TARGET) break;
      const key = `${draft.file.path}\u0000${draft.oldStart}:${draft.oldLines.length}+${draft.newStart}:${draft.newLines.length}`;
      const shared = sliceIdByKey.get(key);
      if (shared !== undefined) {
        referenced.push(shared);
        included += 1;
        continue;
      }
      const built = addSlice(draft, `ev-${slices.length + 1}`);
      if (built === "size") continue;
      if (built === "catalog") {
        catalogDenied = true;
        continue;
      }
      slices.push(built);
      budget -= sizeOf(built);
      sliceIdByKey.set(key, built.id);
      referenced.push(built.id);
      included += 1;
    }
    if (included === 0) {
      if (catalogDenied) catalogBudgetExcluded.add(target.rowId);
    } else sliceIdsByRowId.set(target.rowId, referenced);
  }
  return { slices, excludedTargets, catalogBudgetExcluded, sliceIdsByRowId };
}

function projectOriginalFinding(finding: ReviewFinding): StoredOriginalFinding {
  return {
    title: finding.title,
    body: finding.body,
    filePath: finding.file_path ?? null,
    lineStart: finding.line_start ?? null,
    lineEnd: finding.line_end ?? null,
    mergeClass: finding.mergeClass,
    category: finding.category ?? null,
    fingerprintHint: finding.fingerprint_hint ?? null,
    ...(typeof finding.fix === "string" && finding.fix.trim() !== "" && finding.fix !== SUGGESTION_OMITTED
      ? { fix: finding.fix }
      : {}),
  };
}

function reconcileRecheckRound(input: {
  targets: RecheckTarget[];
  doc: RecheckDoc | null;
  status: RecheckStatus | null;
  discussion: Discussion;
  findings: readonly ReviewFinding[];
  staleContext: boolean;
  catalogExcluded: ReadonlySet<string>;
  catalogBudgetExcluded: ReadonlySet<string>;
  budgetExcluded: ReadonlySet<string>;
  rejectedRowIds: ReadonlySet<string>;
  anonymousRejectedRows: number;
}): {
  assessments: Assessment[];
  outcomeByRowId: Map<string, Assessment>;
  resolutions: { associationId: string; verified: VerifiedResolution }[];
  assessedCount: number;
  invalidOutputCount: number;
  unansweredCount: number;
  anonymousRejectedCount: number;
} {
  const {
    targets,
    doc,
    status,
    discussion,
    findings,
    staleContext,
    catalogExcluded,
    catalogBudgetExcluded,
    budgetExcluded,
    rejectedRowIds,
    anonymousRejectedRows,
  } = input;
  const outcomeByRowId = new Map<string, Assessment>();
  const assessments: Assessment[] = [];
  const forceUnverifiable = (rowId: string, reason: Assessment["reason"]): Assessment => ({
    rowId,
    disposition: "unverifiable",
    reason,
    evidence: null,
    relatedCurrentFindingIndexes: [],
  });

  const currentFingerprints = new Set(findings.map((f) => computeFindingFingerprint(f)));
  const currentComposites = new Set(
    findings.map((f) => computeFindingFingerprint({ ...f, fingerprint_hint: null })),
  );
  const answeredRowIds = new Set((doc?.results ?? []).map((row) => row.rowId));

  const anonymousPool = targets.filter(
    (target) =>
      !answeredRowIds.has(target.rowId) &&
      !rejectedRowIds.has(target.rowId) &&
      !catalogExcluded.has(target.rowId) &&
      !catalogBudgetExcluded.has(target.rowId) &&
      !budgetExcluded.has(target.rowId),
  );
  const anonymousRejectedCount = Math.min(anonymousRejectedRows, anonymousPool.length);
  const anonymouslyRejected = new Set<string>();
  for (const target of anonymousPool.slice(0, anonymousRejectedCount)) {
    anonymouslyRejected.add(target.rowId);
  }

  const emptyResultRound = status?.reason === "empty-result";

  for (const target of targets) {
    const docResult = doc?.results.find((r) => r.rowId === target.rowId) ?? undefined;
    const neverSent =
      catalogExcluded.has(target.rowId) ||
      catalogBudgetExcluded.has(target.rowId) ||
      budgetExcluded.has(target.rowId);
    const rejected =
      rejectedRowIds.has(target.rowId) ||
      anonymouslyRejected.has(target.rowId) ||
      (emptyResultRound && docResult === undefined && !neverSent);
    let assessment: Assessment;
    if (staleContext) {
      assessment = forceUnverifiable(target.rowId, "context-incomplete");
    } else if (catalogExcluded.has(target.rowId)) {
      assessment = forceUnverifiable(target.rowId, "no-evidence");
    } else if (catalogBudgetExcluded.has(target.rowId)) {
      assessment = forceUnverifiable(target.rowId, "budget");
    } else if (rejected) {
      assessment = forceUnverifiable(target.rowId, "invalid-output");
    } else if (docResult === undefined) {
      const reason: Assessment["reason"] = budgetExcluded.has(target.rowId)
        ? "budget"
        : status?.outcome === "skipped"
          ? status.reason === "aborted"
            ? "omitted"
            : "budget"
          : doc === null
            ? "invalid-output"
            : "omitted";
      assessment = forceUnverifiable(target.rowId, reason);
    } else {
      assessment = { ...docResult };
      const original = target.original;
      const projected = {
        file_path: original.filePath,
        line_start: original.lineStart,
        line_end: original.lineEnd,
        title: original.title,
        category: original.category,
        mergeClass: original.mergeClass,
        fingerprint_hint: original.fingerprintHint,
      };
      const fingerprint = computeFindingFingerprint(projected);
      const composite = computeFindingFingerprint({ ...projected, fingerprint_hint: null });
      if (currentFingerprints.has(fingerprint) || currentComposites.has(composite)) {
        assessment = forceUnverifiable(target.rowId, "conflict");
      } else {
        const inRange = assessment.relatedCurrentFindingIndexes.every((i) => i < findings.length);
        if (!inRange) {
          assessment = forceUnverifiable(target.rowId, "conflict");
        } else if (
          assessment.disposition === "addressed" &&
          assessment.relatedCurrentFindingIndexes.length > 0
        ) {
          assessment = forceUnverifiable(target.rowId, "conflict");
        }
      }
    }
    outcomeByRowId.set(target.rowId, assessment);
    if (docResult !== undefined || rejected) assessments.push(assessment);
  }

  const resolutions: { associationId: string; verified: VerifiedResolution }[] = [];
  for (const target of targets) {
    const assessment = outcomeByRowId.get(target.rowId);
    if (assessment === undefined || assessment.disposition !== "addressed") continue;
    if (
      discussion.issueCoverage !== "complete" ||
      discussion.issueModelCoverage !== "complete" ||
      discussion.issueDigest === ""
    ) {
      continue;
    }
    for (const associationId of target.associationIds) {
      const snapshot = discussion.threads.find((t) => t.associationId === associationId);
      if (
        snapshot === undefined ||
        snapshot.coverage !== "complete" ||
        snapshot.modelCoverage !== "complete" ||
        snapshot.digest === ""
      ) {
        continue;
      }
      resolutions.push({
        associationId,
        verified: {
          assessment,
          snapshot,
          issueDigest: discussion.issueDigest,
          issueCoverage: discussion.issueCoverage,
        },
      });
    }
  }

  let assessedCount = 0;
  let invalidOutputCount = 0;
  for (const target of targets) {
    if (answeredRowIds.has(target.rowId)) {
      assessedCount += 1;
    } else if (outcomeByRowId.get(target.rowId)?.reason === "invalid-output") {
      invalidOutputCount += 1;
    }
  }
  return {
    assessments,
    outcomeByRowId,
    resolutions,
    assessedCount,
    invalidOutputCount,
    unansweredCount: targets.length - assessedCount - invalidOutputCount,
    anonymousRejectedCount,
  };
}

function emptyDiscussion(nowMs: number): Discussion {
  return {
    items: [],
    issueCoverage: "complete",
    issueModelCoverage: "complete",
    issueDigest: "",
    capturedMs: nowMs,
    threads: [],
  };
}

function roundContextCoverage(discussion: Discussion): Coverage {
  if (discussion.issueCoverage === "unavailable") return "unavailable";
  if (discussion.issueCoverage !== "complete" || discussion.issueModelCoverage !== "complete") {
    return "truncated";
  }
  for (const thread of discussion.threads) {
    if (thread.coverage !== "complete" || thread.modelCoverage !== "complete") return "truncated";
  }
  return "complete";
}

type DegradedPublicationOutcome =
  | { phase: "confirmed"; publicationId: string }
  | { phase: "unknown"; publicationId: string }
  | { phase: "settlement-owned" }
  | { phase: "failed"; reason: string; publicationClosed: boolean; foreignPublicationId?: string };

function refusePublicationPastDeadline(deadlineMs: number): void {
  const lateMs = Date.now() - deadlineMs;
  if (lateMs < 0) return;
  throw new RoundBudgetSpent(
    `round budget spent: no first publication ${lateMs}ms past the attempt's frozen deadline`,
    "runner",
  );
}

/**
 * Persist what one publication send durably proved (§7.7 step 8 /
 * recovery §3.2) — the same facts the recovery lane records, so the first
 * send's row can later be certified absent instead of staying unprovable. The
 * fact never changes this caller's own outcome: a store fault is swallowed on
 * purpose, because no fact only means absence can never be certified for this
 * row (fail closed, adopt-only).
 */
async function recordPublicationDispatch(
  db: PipelineEnv["DB"],
  publicationId: string,
  lease: Lease,
  fact: { state: PublicationDispatchState; evidence: string },
): Promise<void> {
  try {
    await settlePublicationDispatch(db, publicationId, lease, fact, Date.now());
  } catch {
    // No durable fact: recovery stays observation-only for this row.
  }
}

async function publishDegradedPublication(input: {
  db: PipelineEnv["DB"];
  commenter: ReviewCommenter;
  scope: Scope;
  headSha: string;
  admittedAttemptId: string;
  attemptId: string;
  checkAttemptId?: string;
  redactedError: string;
  redactedStdout: string;
  notAfterMs: number;
  /** This host's adoption token: the live attempt id + its frozen deadline. */
  adoptionToken: { owner: string; untilMs: number | null };
}): Promise<DegradedPublicationOutcome> {
  const { commenter } = input;
  const target = {
    installationId: input.scope.installationId,
    owner: input.scope.owner,
    repo: input.scope.repo,
    prNumber: input.scope.prNumber,
  };
  let targetRef: { commentId: number } | null = null;
  let targetLease: Lease | null = null;
  try {
    const plan = await commenter.planDegradedUpsert(target);
    const publicationId = crypto.randomUUID();
    const publicationMarker = buildPublicationMarker({ publicationId, headSha: input.headSha, kind: "degraded" });
    const body = buildPreparedDegradedBody({
      error: input.redactedError,
      rawOutput: input.redactedStdout,
      round: plan.round,
      publicationMarker,
    });
    const payload: PublicationPayload = {
      version: 1,
      scope: input.scope,
      headSha: input.headSha,
      kind: "degraded",
      round: plan.round,
      targetCommentId: plan.action === "update" ? plan.commentId : null,
      body,
      bodySha256: await sha256Hex(body),
      artifact: null,
      lifecycle: null,
      lineIntents: [],
      attemptId: input.attemptId,
      admittedAttemptId: input.admittedAttemptId,
    };
    targetRef = plan.action === "update" ? { commentId: plan.commentId } : null;
    if (targetRef !== null) {
      targetLease = await claimDegradedTarget(input.db, {
        scope: input.scope,
        commentId: targetRef.commentId,
        holder: `degraded-stage:${publicationId}`,
        nowMs: Date.now(),
      });
      if (targetLease === null) {
        // Recovery owns the attempt: the held target is irrelevant, and this
        // caller must write no Check conclusion, publication effect or KV
        // claim. The `settlement-owned` outcome is the same early exit the
        // staging fence uses.
        if (await isSettlementRecoveryOwned(input.db, input.admittedAttemptId)) {
          return { phase: "settlement-owned" };
        }
        return {
          phase: "failed",
          reason: `the degraded target ${targetRef.commentId} is held by its cleanup (or its delete is unresolved) — the notice was not staged`,
          publicationClosed: true,
        };
      }
    }
    const staged = await stagePublication(input.db, {
      id: publicationId,
      payload,
      nowMs: Date.now(),
      adoptionToken: input.adoptionToken,
    });
    if (staged === null) {
      // Another owner (the settlement lane) has this attempt. That is NOT a
      // failed publication: this caller must write no Check conclusion, no
      // publication effect and no KV claim — the settlement owns the outcome.
      return { phase: "settlement-owned" };
    }
    if (staged.id !== publicationId) {
      return {
        phase: "failed",
        reason: `publication journal conflict (existing row ${staged.id}, phase ${staged.phase}) — the immutable payload wins; not sending a second degraded notice`,
        publicationClosed: true,
        foreignPublicationId: staged.id,
      };
    }
    const lease = await claimPublication(input.db, staged.id, `consumer-degraded:${staged.id}`, Date.now(), "prepared");
    if (lease === null) {
      return { phase: "failed", reason: "publication journal claim failed — degraded notice not sent", publicationClosed: false };
    }
    let sent: { posted: boolean; commentId: number | null };
    try {
      sent = await commenter.postPreparedDegraded({
        ...target,
        appId: input.scope.appId,
        headSha: input.headSha,
        round: plan.round,
        targetCommentId: plan.action === "update" ? plan.commentId : null,
        body,
        publicationId: staged.id,
        notAfterMs: input.notAfterMs,
        journalClaim: lease,
        ...(input.checkAttemptId === undefined ? {} : { attemptId: input.checkAttemptId }),
      });
    } catch (err) {
      // Record what the dispatch proved BEFORE any row transition: a typed
      // pre-send stop is zero-dispatch, a received response (any status, a 502
      // included) is completed, and everything else may already have landed.
      const refusal = (message: string) =>
        recordPublicationDispatch(input.db, staged.id, lease, {
          state: "zero-dispatch",
          evidence: `zero dispatch observed: ${message}`,
        });
      if (err instanceof PublicationDeadlineSpent) {
        await refusal(err.message);
        throw new RoundBudgetSpent(`round budget spent: ${err.message}`, "runner");
      }
      if (err instanceof PublicationAuthorityUnavailable) {
        await refusal(err.message);
        try {
          await releaseUnspentPublicationClaim(input.db, staged.id, lease, Date.now());
        } catch {
        }
        return { phase: "unknown", publicationId: staged.id };
      }
      if (err instanceof PreparedSendRejected) {
        await refusal(err.message);
        let publicationClosed = false;
        try {
          publicationClosed = await markPublicationFailed(input.db, staged.id, lease, err.message, Date.now());
        } catch {
          publicationClosed = false;
        }
        return { phase: "failed", reason: err.message, publicationClosed };
      }
      await recordPublicationDispatch(input.db, staged.id, lease, dispatchFactOfSendFailure(err));
      return { phase: "unknown", publicationId: staged.id };
    }
    await recordPublicationDispatch(input.db, staged.id, lease, {
      state: "completed",
      evidence: `HTTP response received (comment ${sent.commentId ?? "none"})`,
    });
    const proof = {
      publicationId: staged.id,
      scope: input.scope,
      headSha: input.headSha,
      kind: "degraded" as const,
      round: plan.round,
      commentId: sent.commentId ?? 0,
      bodySha256: payload.bodySha256,
      confirmedMs: Date.now(),
    };
    let proofOk = false;
    try {
      proofOk = await recordPublicationProof(input.db, staged.id, lease, proof);
    } catch {
      proofOk = false;
    }
    if (!proofOk) {
      return { phase: "unknown", publicationId: staged.id };
    }
    let applied = false;
    try {
      const at = Date.now();
      const settlement = await settlementStatementIfDischarged(
        input.db,
        { attemptId: input.attemptId, publicationId: staged.id, landed: ["publication"] },
        at,
      );
      applied = await applyPublishedLifecycle(input.db, staged.id, lease, at, undefined, () =>
        settlement === null ? [] : [settlement],
      );
    } catch {
      applied = false;
    }
    if (!applied) {
      return { phase: "unknown", publicationId: staged.id };
    }
    return { phase: "confirmed", publicationId: staged.id };
  } catch (err) {
    if (err instanceof RoundBudgetSpent) throw err;
    return { phase: "failed", reason: err instanceof Error ? err.message : String(err), publicationClosed: false };
  } finally {
    if (targetRef !== null && targetLease !== null) {
      await releaseDegradedTarget(input.db, {
        scope: input.scope,
        commentId: targetRef.commentId,
        lease: targetLease,
        nowMs: Date.now(),
        keep: false,
      });
    }
  }
}

export type ProcessDeps = {
  env: PipelineEnv;
  store: D1ArtifactStore;
  targets: ReturnType<typeof createTargetsStore>;
  failureStore: FailureStore;
  appCommenters: Map<string, { commenter: ReviewCommenter; fingerprint: string; githubAppId: number }>;
  createAppCommenter: (cred: CommenterEnv) => ReviewCommenter;
  log: ConsumerLog;
  getSandbox: (binding: unknown, id: string) => Promise<ReviewSandbox>;
  checks?: CheckLifecycleHooks;
  background?: CheckBackgroundSink;
  selectPrHead: (input: {
    targetId: string;
    owner: string;
    repo: string;
    prNumber: number;
  }) => Promise<{ headSha: string | null; headAt: string | null } | null>;
  findIncrementBase: (db: PipelineEnv["DB"], scope: Scope) => Promise<string | null>;
  attemptCapMs?: number;
  runnerConfigs: Map<string, RunnerConfig>;
  checkSettlements: Map<string, CheckSettlement>;
  credentials: Map<string, string>;
  /** This invocation's diagnostic write queue; never shared across invocations. */
  eventQueue?: DiagnosticQueue;
  /** Test seam for the private URL signer; production resolves it from env. */
  reviewInputUrls?: ReviewInputUrlSigner;
};

/**
 * The job's PR identity, derivable WITHOUT either id — the AL-24-4 in-flight
 * legacy message (no `botRef`) throws in toBaseFields, but the structured
 * failure channel still carries these (only app_id needed the deref, and
 * ConsumerLogFields requires the base identity).
 */
export function payloadIdentityFields(payload: ReviewJobPayload): ConsumerLogFields {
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

/** Structured base fields derived from the job payload (no sandbox/sha yet). */
export function toBaseFields(payload: ReviewJobPayload): ConsumerLogFields {
  return {
    ...payloadIdentityFields(payload),
    app_id: payload.botRef.appId,
    target_id: payload.targetId,
  };
}

function gitStageFailureDetail(
  stage: string,
  run: { stdout: string; stderr: string; exitCode: number },
  secretValues: readonly string[],
): string {
  const base = `${stage} failed: exit ${run.exitCode}, stdout ${new TextEncoder().encode(run.stdout).length}B`;
  const tail = redactExactSecrets(redactSecrets(run.stderr), secretValues).trim().slice(-STDERR_TAIL_MAX);
  return tail === "" ? `${base}, stderr empty` : `${base}, stderr tail: ${tail}`;
}

async function oversizedDiffCapture(
  sandbox: ReviewSandbox,
  token: string,
  target: { owner: string; repo: string; prNumber: number },
  headSha: string,
  runnerDeadlineMs: number,
  diffCaptureDeadlineMs: number,
  caCertPath?: string,
): Promise<{ run: { stdout: string; stderr: string; exitCode: number } } | DiffCaptureDecline> {
  const ghEnv = { GH_TOKEN: token, ...(caCertPath === undefined ? {} : { SSL_CERT_FILE: caCertPath }) };
  if (runnerDeadlineMs - Date.now() <= EXEC_TIMEOUT_GIT_MS) {
    return { reason: "budget", step: "admission" };
  }
  const stepTimeout = (): number | null => {
    const left = Math.min(PR_CONTEXT_EXEC_TIMEOUT_MS, diffCaptureDeadlineMs - Date.now());
    return left > 0 ? left : null;
  };
  const buildCommand = (step: string, make: () => ShellCommand): ShellCommand | DiffCaptureDecline => {
    try {
      return make();
    } catch {
      return { reason: "guard-rejected", step };
    }
  };
  let step = "base ref";
  try {
    let left = stepTimeout();
    if (left === null) return { reason: "step-timeout", step };
    const baseCmd = buildCommand(step, () => pullRequestBaseRefCommand(target.owner, target.repo, target.prNumber));
    if (typeof baseCmd !== "string") return baseCmd;
    const base = await sandbox.runCommand(baseCmd, { env: ghEnv, timeout: left });
    const baseRef = base.stdout.trim();
    if (base.exitCode !== 0 || baseRef === "") return { reason: "base-ref-empty", step, run: base };

    step = "merge base";
    left = stepTimeout();
    if (left === null) return { reason: "step-timeout", step };
    const mergeCmd = buildCommand(step, () => mergeBaseCommand(target.owner, target.repo, baseRef, headSha));
    if (typeof mergeCmd !== "string") return mergeCmd;
    const merge = await sandbox.runCommand(mergeCmd, { env: ghEnv, timeout: left });
    const mergeBaseSha = merge.stdout.trim();
    if (merge.exitCode !== 0 || mergeBaseSha === "") return { reason: "merge-base-empty", step, run: merge };
    if (!isApiSha(mergeBaseSha)) return { reason: "merge-base-unreadable", step, run: merge };

    step = "fetch";
    left = stepTimeout();
    if (left === null) return { reason: "step-timeout", step };
    const fetchCmd = buildCommand(step, () => fetchDepthOneCommand(CLONE_DIR, mergeBaseSha));
    if (typeof fetchCmd !== "string") return fetchCmd;
    const fetched = await sandbox.runCommand(fetchCmd, {
      env: gitTransportEnv(token, caCertPath === undefined ? undefined : { caInfo: caCertPath }),
      timeout: left,
    });
    if (fetched.exitCode !== 0) return { reason: "fetch-exit", step, run: fetched };

    step = "local diff";
    left = stepTimeout();
    if (left === null) return { reason: "step-timeout", step };
    const diffCmd = buildCommand(step, () => localDiffCommand(CLONE_DIR, mergeBaseSha, headSha, DIFF_PATH));
    if (typeof diffCmd !== "string") return diffCmd;
    const local = await sandbox.runCommand(diffCmd, { timeout: left });
    return local.exitCode === 0 ? { run: local } : { reason: "local-diff-exit", step, run: local };
  } catch {
    return { reason: "transport", step };
  }
}

/**
 * KV done-state read (B3): `done` means a review was already POSTED for this
 * sha (the consumer writes it right after posting, before the D1 insert).
 * The worker's enqueue marker uses the SAME key format with value "1", so
 * only the literal "done" counts as completed — "1" means "enqueued, not yet
 * processed" and falls through to the D1 check. KV failure → warn + fall
 * through (D1 is the durable backstop).
 */
export async function kvDoneHit(
  kv: KVNamespace,
  key: string,
  fields: ConsumerLogFields,
  log: ConsumerLog,
  onFault?: (detail: string) => void,
): Promise<boolean> {
  try {
    return (await kv.get(key)) === IDEM_DONE;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(fields, `idempotency KV read failed — falling back to D1: ${detail}`);
    onFault?.(detail);
    return false;
  }
}

/**
 * §7.5 discovery ahead of the §7.8 discussion capture. The recheck round can
 * only emit a resolution for an association whose thread id is BOUND, but the
 * lane that binds it runs after the capture — so an association whose send
 * response was lost would never appear in the discussion and could never earn
 * a verified resolution. Binding here spends at most
 * {@link BIND_UNBOUND_THREADS_MAX_ENTRIES} sequential GitHub discoveries per
 * message; anything left over stays unbound for a later round and is counted
 * in `skipped`. `discoverThreadWithDeps` persists the ids itself — this helper
 * writes no SQL.
 */
export async function bindUnboundThreads(
  deps: {
    DB: D1Database;
    commenter: ReviewCommenter;
    log: ConsumerLog;
    fields: ConsumerLogFields;
    attemptId?: string;
    background?: CheckBackgroundSink;
    eventQueue?: DiagnosticQueue;
  },
  scope: Scope,
  targets: RecheckTarget[],
): Promise<{ bound: number; skipped: number }> {
  const result = { bound: 0, skipped: 0 };
  if (targets.length === 0 || deps.commenter.discoverThread === undefined) return result;
  const sink = {
    env: { DB: deps.DB },
    background: deps.background,
    eventQueue: deps.eventQueue,
  };
  const attemptId = deps.attemptId ?? null;
  const placeholders = targets.map(() => "?").join(",");
  let rows: Array<{ id: string; intent_json: string }>;
  try {
    const read = await deps.DB
      .prepare(
        `SELECT id, intent_json FROM review_threads
         WHERE finding_row_id IN (${placeholders}) AND thread_id IS NULL
           AND superseded_by_publication_id IS NULL
         ORDER BY updated_ms, id
         LIMIT ?`,
      )
      .bind(...targets.map((target) => target.rowId), BIND_UNBOUND_THREADS_MAX_ENTRIES)
      .all<{ id: string; intent_json: string }>();
    rows = read.results;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(deps.fields, `unbound thread read failed — binding left to a later round: ${detail}`);
    emitStoreFault(sink, attemptId, "review_threads", "read", detail);
    return result;
  }
  const stampRotation = async (rowId: string): Promise<void> => {
    try {
      await deps.DB.prepare(`UPDATE review_threads SET updated_ms = ? WHERE id = ? AND thread_id IS NULL`)
        .bind(Date.now(), rowId)
        .run();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.log.warn(deps.fields, `bind rotation stamp failed for association ${rowId}: ${detail}`);
      emitStoreFault(sink, attemptId, "review_threads", "write", detail);
    }
  };
  for (const row of rows) {
    let intent: LineIntent;
    try {
      intent = JSON.parse(row.intent_json) as LineIntent;
    } catch {
      result.skipped += 1;
      const detail = `association ${row.id} intent_json unreadable — left unbound for a later round`;
      deps.log.warn(deps.fields, detail);
      emitInputCapture(
        sink,
        attemptId,
        "prepare",
        "thread_binding",
        "later_round",
        null,
        null,
        detail,
      );
      await stampRotation(row.id);
      continue;
    }
    try {
      const discovery = await deps.commenter.discoverThread({ scope, intent, reviewId: null });
      if (discovery.kind === "found") {
        result.bound += 1;
        continue;
      }
      result.skipped += 1;
      const detail = `thread discovery for association ${row.id} returned ${discovery.kind} — left unbound for a later round`;
      deps.log.warn(deps.fields, detail);
      emitInputCapture(
        sink,
        attemptId,
        "prepare",
        "thread_binding",
        "later_round",
        null,
        null,
        detail,
      );
    } catch (err) {
      result.skipped += 1;
      const detail = err instanceof Error ? err.message : String(err);
      const message = `thread binding for association ${row.id} failed (left unbound for a later round): ${detail}`;
      deps.log.warn(deps.fields, message);
      emitInputCapture(
        sink,
        attemptId,
        "prepare",
        "thread_binding",
        "later_round",
        null,
        null,
        message,
      );
    }
    await stampRotation(row.id);
  }
  return result;
}

/**
 * The data every phase receives: the attempt's durable ids plus the delivery's
 * own facts. Nothing here is live, secret or mutable — a step host rebuilds it
 * from the queue message and the admission row it already read. `roundStartedAt`
 * is this delivery's claim instant and is logging-only; `budgetStartMs` is the
 * cap's one origin (the handoff row's `created_ms`, identical on every delivery),
 * and it is what `deriveReviewBudget` is called with.
 */
export type AttemptRef = {
  attemptId: string;
  payload: ReviewJobPayload;
  level: ReviewLevel;
  roundStartedAt: number;
  budgetStartMs: number;
  deadlineMs: number;
  githubAppId: number;
  usageWorkspaceId: string;
  usageSource: UsageSource;
  checkBudgets: CheckBudgets | null;
  checkClaimSha: string | null;
  inflight: { key: InflightKey; attemptId: string; ttlSeconds: number };
  attempts: number;
};

/**
 * The App's resolved runner config for ONE delivery: the keys-bearing config
 * the host resolved, plus the two optional overrides. It is a host-side
 * credential holder (`deps.runnerConfigs`), never a phase handoff — a phase
 * reads it to build the runner env and persists nothing of it.
 */
export type RunnerConfig = {
  appCfg: RunnerAppConfig;
  modelOverrides: Record<string, string> | undefined;
  customProviders: readonly CustomProviderConsumerConfig[] | undefined;
};

/**
 * What teardown reads from an attempt: the PR it holds admission for, the
 * container it may own and the logging level. A settled row whose adoption
 * snapshot was never written has no paid `AttemptRef`; its cleanup identity
 * comes from the authoritative handoff row instead.
 */
export type CleanupRef = Pick<AttemptRef, "attemptId" | "payload" | "inflight"> & {
  level?: ReviewLevel;
};

export type AttemptPhase = "prepare" | "review" | "collect" | "publish";

type PhaseFailureBase = {
  phase: AttemptPhase;
  stage: FailureStage;
  headSha: string | null;
  runnerReturned: boolean;
  message: string;
  cause?: string;
  rateLimited?: "primary" | "secondary" | null;
  lastStage?: string;
  errorClass?: string;
  /**
   * The recovery lane's final observation and stop reason, when the throw site
   * observed the process. It rides EVERY class: a recovered exit can classify
   * as `budget`, an ordinary `failure`, or an `unknown`, and teardown still
   * needs to record what that exit proved.
   */
  observation?: SandboxTeardownObservation;
  stopReason?: SandboxStopReason;
  /**
   * Buckets read from TOKEN_USAGE_PATH at the throw site (runner exited,
   * document valid, nonce matched); absent when none was readable. Rides
   * every class like `observation`.
   */
  tokenUsage?: TokenUsageBucket[];
};

export type PhaseFailure =
  | (PhaseFailureBase & {
      class: "budget";
      window: BudgetExhaustedOutcome["budgetWindow"];
      outcome: BudgetExhaustedOutcome;
      sendAttemptPublicationId: string | null;
    })
  /**
   * The outcome could not be observed. `containerStateUnknown` says WHICH kind:
   * true means a paid step may be running on a slot nobody can read (hold
   * capacity); false means the attempt never got far enough to pay and the
   * launch row proves it (release and fence). `code` is the throw site's own
   * operator-facing classification — `containerStateUnknown` keeps driving
   * capacity alone.
   */
  | (PhaseFailureBase & {
      class: "unknown";
      containerStateUnknown: boolean;
      code: FailureCode;
      /**
       * THIS invocation issued the PAID exec and lost its reply, so a live
       * child may still be running: cleanup may stop the container before
       * releasing capacity. Absent for every other unknown — a store fault, a
       * concurrent invocation, or a replay fence may still own an active paid
       * child, so those keep the retention veto.
       */
      paidChildMayRun?: true;
      /**
       * The recovery lane's final observation and why it stopped, carried to
       * cleanup as plain data so teardown records it instead of probing a
       * container it is about to destroy.
       */
      observation?: SandboxTeardownObservation;
      stopReason?: SandboxStopReason;
    })
  | (PhaseFailureBase & { class: "moved-head"; phase: "prepare" })
  | (PhaseFailureBase & { class: "container-lost"; phase: "review" })
  | (PhaseFailureBase & { class: "config-unresolved" })
  | (PhaseFailureBase & {
      class: "failure";
      sendAttemptPublicationId: string | null;
      /**
       * A definitive classification the throw site already owns. Absent means
       * the outcome is unproven, and `failureCodeOf` uses the closed set's
       * unclassified record instead of inventing one.
       */
      code?: FailureCode;
      /**
       * The newer commit a coordinator preemption names (`code:
       * "review.superseded.preempted"`): the Check's neutral sentence names it
       * as being reviewed. Rides the record unchanged across the step boundary.
       */
      supersededByHeadSha?: string | null;
    });

/** A phase wrapper's terminal return: the Workflow turns this into a signal. */
export type PhaseFailureStep = { kind: "failed"; failure: PhaseFailure };

/**
 * What the publish phase actually made durable. An `ok` acknowledgement keeps
 * the existing delivery contract (never send twice), but it is NOT a concluded
 * settlement: a send whose proof or lifecycle apply is owed, or a confirmed
 * publication whose Check obligation the reconciler still holds, leaves work
 * behind and must be reported as owed under its real owner.
 */
export type PublishDischarge =
  | { discharged: true }
  | {
      discharged: false;
      owner: "publication-recovery" | "check-reconciler" | "adoption-lane" | "incomplete-settlement" | "operator";
      reason: "not-dispatchable" | "recovery-held" | "proof-owed" | "apply-owed" | "check-owed";
    };

/** One publish phase result: its delivery acknowledgement plus what it discharged. */
export type PublishResult = { outcome: ProcessOutcome; discharge: PublishDischarge };

/**
 * A phase wrapper's UNCLASSIFIED throw: it stays a throw so the platform retries
 * the step, and it carries the facts the settlement needs as plain data.
 *
 * Without it the rebuilt record lost the stage the failing step actually
 * reported — a clone failure (`sandbox`) and a runner failure (`runner`) both
 * settled as `pipeline`. The facts are read from `facts`, never re-derived from
 * the error object's prototype.
 */
export class PhaseTransientError extends Error {
  readonly facts: TransientFacts;

  constructor(
    facts: {
      stage: FailureStage;
      headSha: string | null;
      runnerReturned: boolean;
      sendAttemptPublicationId: string | null;
      rateLimited: "primary" | "secondary" | null;
      lastStage?: string;
    },
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : safeStringify(cause));
    this.name = "PhaseTransientError";
    // The error's class is captured HERE, while the prototype still exists: a
    // rebuild across the retry boundary keeps `facts` as plain data but cannot
    // be asked for the constructor again. A NESTED transient error answers for
    // itself: when its facts exist they are authoritative — including their
    // absence of a class, because the wrapper's own name is not a class that
    // threw anything.
    const nestedFacts = transientFactsOf(cause);
    const nested = nestedFacts === undefined ? errorClassOf(cause) : nestedFacts.errorClass;
    this.facts = nested === undefined ? facts : { ...facts, errorClass: nested };
  }
}


/**
 * The §7.10 Check seam: the claim that opens this attempt's run and the ONE
 * terminalize that settles it. The D1 row is the authority — every write below
 * is lease-fenced, and a refused or faulted write is a warn, never a second
 * claim — so this object is the invocation's live handle on it, not a handoff.
 * A resumed invocation that did not claim leaves the run to the reconciler.
 */
export type CheckSettlement = {
  handle: CheckHandle | null;
  claimAttempted: boolean;
  fields?: ConsumerLogFields;
  promotionAbandoned: string | null;
  terminalized: boolean;
  begin(
    scope: Scope,
    githubAppId: number,
    headSha: string,
    expect?: AttemptIdentity,
    options?: {
      /**
       * The late settlement's exclusive claim: the mint's own predicate refuses
       * a TERMINAL generation, so a terminalization racing the read cannot be
       * overwritten. Ordinary claims keep the rerun behavior.
       */
      noTerminal?: boolean;
    },
  ): Promise<CheckHandle | null>;
  /**
   * Take the settlement lease a spent execution window leaves behind: this
   * attempt's own claim (its lease IS the frozen deadline) or, before any
   * claim, the row this delivery attached. `null` when the deadline is still
   * open or nothing settlement-shaped is available.
   */
  beginForSettlement(scope: Scope, githubAppId: number, headSha: string): Promise<CheckHandle | null>;
  abandon(
    handle: CheckHandle,
    reason: string,
    options?: {
      outcome?: CheckTerminalOutcome;
      inheritedHeadSha?: string;
      budgetExhaustion?: BudgetExhaustedOutcome;
      failureDetail?: string;
    },
  ): Promise<boolean>;
  terminalize(
    publicationId: string | null,
    outcome: CheckTerminalOutcome,
    inheritedHeadSha?: string,
    budgetExhaustion?: BudgetExhaustedOutcome,
    failureDetail?: string,
    options?: { supersededByHeadSha?: string | null },
  ): Promise<void>;
};

export type CheckSettlementInput = {
  deps: ProcessDeps;
  payload: ReviewJobPayload;
  attemptId: string;
  checkBudgets: CheckBudgets | null;
  deadlineMs: number;
};

/** A phase's early settlement: the attempt owes nothing more. */
export type SettledAttempt = { kind: "settled"; outcome: ProcessOutcome };

function scopeOf(payload: ReviewJobPayload): Scope | undefined {
  const bot = payload.botRef as { appId?: string } | undefined;
  if (bot?.appId === undefined) return undefined;
  return {
    appId: bot.appId,
    installationId: payload.installation_id,
    owner: payload.owner,
    repo: payload.repo,
    prNumber: payload.pr_number,
  };
}

/** Why the attempt runs its seat count: the small-diff rule, or the tier's own fan-out. */
export type AttemptSeatSelection = { seats: number | undefined; reason: "small-diff" | "level" };

/**
 * The seat count this attempt asks the runner for. A diff at or under
 * `smallDiffMaxLines` changed lines takes `smallDiffSeats`, clamped to the
 * level's own fan-out; anything else takes `REVIEW_SEATS[level]`. `deep` has no
 * seat partition, so it asks for nothing (`seats` undefined) and never reads
 * the small-diff rows.
 */
export function selectAttemptSeats(
  level: ReviewLevel,
  observedChangedLines: number | null,
  settings: SeatSettingsRead,
): AttemptSeatSelection {
  const levelSeats = Object.hasOwn(REVIEW_SEATS, level)
    ? REVIEW_SEATS[level as keyof typeof REVIEW_SEATS]
    : undefined;
  if (levelSeats === undefined) return { seats: undefined, reason: "level" };
  if (observedChangedLines !== null && observedChangedLines <= settings.smallDiffMaxLines) {
    return { seats: Math.min(settings.smallDiffSeats, levelSeats), reason: "small-diff" };
  }
  return { seats: levelSeats, reason: "level" };
}

async function selectAttemptSeatsFrom(
  deps: ProcessDeps,
  fields: ConsumerLogFields,
  level: ReviewLevel,
  observedChangedLines: number | null,
  attemptId?: string,
): Promise<AttemptSeatSelection> {
  const settings = await getReviewSeatSettings(deps.env.DB);
  if (settings.degraded) {
    deps.log.warn(
      { ...fields, event: "review_seat_settings_degraded" },
      "seat settings read degraded — the documented defaults drive the seat count",
    );
    emitExecutionEvent(
      deps,
      attemptId ?? null,
      "consumer_settings_degraded",
      { setting: "seat", fallback: "defaults" },
    );
  }
  return selectAttemptSeats(level, observedChangedLines, settings);
}

/**
 * What `prepare` hands the paid step, as data: the authoritative checkout, the
 * round's captured context and the ONE anchored deadline. No container handle,
 * no token, no `Set` — a resumed `review` re-derives those from `deps` plus
 * this document, and a JSON round-trip of it is a faithful restart input.
 */
export type PreparedAttempt = {
  headSha: string;
  runnerDeadlineMs: number;
  runnerRequestedMs: number;
  runnerEffectiveMs: number;
  runnerLimitedBy: LimitedBy;
  budget: {
    requested_ms: number;
    effective_ms: number;
    cutoff_ms: number;
    deadline_ms: number;
    work_units: number | null;
  };
  modelChain: string | undefined;
  observedChangedLines: number | null;
  seatSelection?: AttemptSeatSelection;
  reviewPolicy?: ReviewPolicyInput;
  /** Effective Check gate floor resolved during prepare; omitted when unavailable. */
  gateFloor?: number;
  /** Effective Check gate resolved during prepare; `null` when unreadable, omitted on legacy snapshots. */
  reviewGate?: ReviewGate | null;
  reconFacts: string[];
  recheckInput: RecheckInput | undefined;
  recheckAssignmentMaxBytes: number | undefined;
  prContext: PrContext | undefined;
  priorFindings?: PriorFinding[];
  /** Full-PR changed paths (mergeBase..head), independent of the increment diff. */
  prChangedPaths?: string[];
  /** Non-self CI status of the reviewed head, collected Worker-side. */
  ciStatus?: CiStatus;
  sinceSha: string | null;
  diffText: string;
  /** Bounded diff prefix retained on overflow; proves only the hunks it contains. */
  lineCommentDiffPrefix?: string;
  targets: RecheckTarget[];
  totalOpen: number;
  captureFailed: boolean;
  pendingApplyFailed: boolean;
  discussion: Discussion;
  askedDiscussion: Discussion;
  catalogExcluded: string[];
  catalogBudgetExcluded: string[];
  budgetExcluded: string[];
};

/**
 * The small control fields the review callback, cleanup and settlement read. It
 * is persisted on the admission so a new admission never loads the full R2
 * artifact merely to learn its deadline or seat count.
 */
export type ReviewExecutionSummary = {
  headSha: string;
  runnerDeadlineMs: number;
  runnerRequestedMs: number;
  runnerEffectiveMs: number;
  runnerLimitedBy: LimitedBy;
  budget: PreparedAttempt["budget"];
  observedChangedLines: number | null;
  reconFacts: string[];
  recheckPresent: boolean;
  prContextPresent: boolean;
  recheckHeadSha?: string;
  recheckRowIds?: string[];
  seats?: number;
  recheckAssignmentMaxBytes?: number;
  /** The manifest object's own identity when the stored input is chunked. */
  manifestBytes?: number;
  manifestDigest?: string;
};

export function reviewExecutionSummaryOf(prepared: PreparedAttempt): ReviewExecutionSummary {
  return {
    headSha: prepared.headSha,
    runnerDeadlineMs: prepared.runnerDeadlineMs,
    runnerRequestedMs: prepared.runnerRequestedMs,
    runnerEffectiveMs: prepared.runnerEffectiveMs,
    runnerLimitedBy: prepared.runnerLimitedBy,
    budget: prepared.budget,
    observedChangedLines: prepared.observedChangedLines,
    reconFacts: prepared.reconFacts,
    recheckPresent: prepared.recheckInput !== undefined,
    prContextPresent: prepared.prContext !== undefined,
    ...(prepared.recheckInput === undefined
      ? {}
      : {
          recheckHeadSha: prepared.recheckInput.headSha,
          recheckRowIds: prepared.recheckInput.targets.map((target) => target.rowId),
        }),
    ...(prepared.seatSelection === undefined ? {} : { seats: prepared.seatSelection.seats }),
    ...(prepared.recheckAssignmentMaxBytes === undefined
      ? {}
      : { recheckAssignmentMaxBytes: prepared.recheckAssignmentMaxBytes }),
  };
}

/** The stored admission's summary, or null for a legacy/full-load admission. */
export function runnerSummaryOf(admission: { runnerSummary?: KnownRunnerSummary }): ReviewExecutionSummary | null {
  const summary = admission.runnerSummary;
  if (summary === undefined) return null;
  return {
    headSha: summary.headSha,
    runnerDeadlineMs: summary.runnerDeadlineMs,
    runnerRequestedMs: summary.runnerRequestedMs,
    runnerEffectiveMs: summary.runnerEffectiveMs,
    runnerLimitedBy: summary.runnerLimitedBy as LimitedBy,
    budget: summary.budget,
    observedChangedLines: summary.observedChangedLines,
    reconFacts: summary.reconFacts,
    recheckPresent: summary.recheckPresent,
    prContextPresent: summary.prContextPresent,
    ...(summary.recheckHeadSha === undefined
      ? {}
      : { recheckHeadSha: summary.recheckHeadSha, recheckRowIds: summary.recheckRowIds as string[] }),
    ...(summary.seats === undefined ? {} : { seats: summary.seats }),
    ...(summary.recheckAssignmentMaxBytes === undefined
      ? {}
      : { recheckAssignmentMaxBytes: summary.recheckAssignmentMaxBytes }),
    ...(summary.manifestBytes === undefined || summary.manifestDigest === undefined
      ? {}
      : { manifestBytes: summary.manifestBytes, manifestDigest: summary.manifestDigest }),
  };
}

export type PrepareStep =
  | {
      kind: "prepared";
      prepared: PreparedAttempt;
      llmProxy?: { enabled: boolean; policy: LlmProxyPolicy; plan?: FallbackPlan };
    }
  | SettledAttempt
  | PhaseFailureStep;

/**
 * The paid step's durable outcome: the launch row's own state, or the
 * classified terminal failure that ended it (design D6).
 */
export type ReviewOutcome = { state: "persisted"; persistedAtMs: number } | PhaseFailureStep;

/**
 * What `collect` hands `publish`: the durable reference. The staged journal row
 * is the authority for everything the send needs, so a restart after staging
 * publishes from that row alone.
 */
export type CollectedAttempt = { publicationId: string };

export type CollectStep =
  | { kind: "collected"; collected: CollectedAttempt }
  | { kind: "settled"; outcome: ProcessOutcome; discharge?: PublishDischarge }
  | PhaseFailureStep;

/** What `cleanup` concluded about the container, from durable facts only. */
export type CleanupOutcome = {
  retention: "no-paid-work" | "retained" | "unknown";
  /** Both teardown and this attempt's admission release are proven. */
  released?: boolean;
};

/**
 * The §7.10 Check settlement of one attempt. Hook exceptions and timeouts are
 * isolated warns; the begin is bounded by the 2 s consumer hook bound and the
 * terminalize by the operator's update budget, and every terminal path reports
 * exactly one outcome.
 */
export function createCheckSettlement(input: CheckSettlementInput): CheckSettlement {
  const { deps, payload, attemptId, checkBudgets, deadlineMs } = input;
  const sandboxId = attemptSandboxId(attemptId);
  const baseLog = (): ConsumerLogFields => toBaseFields(payload);
  const roundLog = (): ConsumerLogFields => settlement.fields ?? baseLog();
  const abandonCheck = (
    handle: CheckHandle,
    reason: string,
    options?: {
      outcome?: CheckTerminalOutcome;
      inheritedHeadSha?: string;
      budgetExhaustion?: BudgetExhaustedOutcome;
      failureDetail?: string;
    },
  ): Promise<boolean> => {
    const abandon = deps.checks?.abandonTerminalize;
    if (abandon === undefined) return Promise.resolve(false);
    const line = {
      ...baseLog(),
      sandbox_id: sandboxId,
      attempt_id: handle.attemptId,
      check_reason: reason,
    };
    const firstRecoveryDelayMs =
      settlement.promotionAbandoned === handle.attemptId
        ? Math.max(
            CHECK_BACKOFF_MS[0]!,
            2 * (checkBudgets?.updateMs ?? CHECK_UPDATE_DEFAULT) + 60_000,
          )
        : undefined;
    const release = abandon({
      handle,
      reason,
      ...(options?.outcome === undefined ? {} : { outcome: options.outcome }),
      ...(options?.inheritedHeadSha === undefined ? {} : { inheritedHeadSha: options.inheritedHeadSha }),
      ...(options?.budgetExhaustion === undefined ? {} : { budgetExhaustion: options.budgetExhaustion }),
      ...(options?.failureDetail === undefined ? {} : { failureDetail: options.failureDetail }),
      ...(firstRecoveryDelayMs === undefined ? {} : { firstRecoveryDelayMs }),
    }).then(
      (released) => {
        if (released) {
          deps.log.warn(
            { ...line, event: "check_abandon_released" },
            `check attempt released to the recovery lane (${reason})`,
          );
          emitCheckUpdate(deps, attemptId, "abandon", "ok", reason);
          return true;
        }
        deps.log.warn(
          { ...line, event: "check_abandon_not_owned" },
          `check attempt not released — recovery already owns it, or its lease is no longer live (${reason})`,
        );
        emitCheckUpdate(deps, attemptId, "abandon", "refused", reason);
        return false;
      },
      (err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        deps.log.warn(
          { ...line, event: "check_abandon_failed" },
          `check attempt release failed (the hand-off itself faulted): ${detail}`,
        );
        emitCheckUpdate(deps, attemptId, "abandon", "failed", detail);
        return false;
      },
    );
    deps.background?.waitUntil(release);
    return release;
  };

  const runTerminalize = async (
    handle: CheckHandle,
    publicationId: string | null,
    outcome: CheckTerminalOutcome,
    inheritedHeadSha?: string,
    budgetExhaustion?: BudgetExhaustedOutcome,
    failureDetail?: string,
    options?: { supersededByHeadSha?: string | null },
  ): Promise<void> => {
    const budgets = checkBudgets ?? {
      terminalizeMs: CHECK_TERMINALIZE_DEFAULT,
      updateMs: CHECK_UPDATE_DEFAULT,
      degraded: false,
    };
    let abandoned = false;
    let giveUpRelease: Promise<boolean> | undefined;
    const startedMs = Date.now();
    const record = (outcome: "completed" | "budget-exceeded" | "hook-failed"): Promise<void> =>
      recordTerminalizeOutcome(deps.env.DB, handle.attemptId, outcome, Date.now() - startedMs).catch(
        () => {},
      );
    const recordDetached = (outcome: "budget-exceeded"): void => {
      void record(outcome);
    };
    if (settlement.promotionAbandoned === handle.attemptId) {
      const release = abandonCheck(
        handle,
        "check promotion exceeded its update budget (the terminal send is left to recovery)",
        {
          outcome,
          ...(budgetExhaustion === undefined ? {} : { budgetExhaustion }),
          ...(inheritedHeadSha === undefined ? {} : { inheritedHeadSha }),
          ...(failureDetail === undefined ? {} : { failureDetail }),
        },
      );
      if (deps.background === undefined) await release;
      await recordTerminalizeOutcome(deps.env.DB, handle.attemptId, "completed", null).catch(() => {});
      return;
    }
    try {
      const terminalize = deps.checks!.terminalize({
        handle,
        publicationId,
        outcome,
        ...(budgetExhaustion === undefined ? {} : { budgetExhaustion }),
        ...(inheritedHeadSha === undefined ? {} : { inheritedHeadSha }),
        ...(failureDetail === undefined ? {} : { failureDetail }),
        ...(options?.supersededByHeadSha === undefined ? {} : { supersededByHeadSha: options.supersededByHeadSha }),
        updateBudgetMs: budgets.updateMs,
      });
      deps.background?.waitUntil(
        terminalize.catch((err: unknown) => {
          if (!abandoned) return;
          const detail = err instanceof Error ? err.message : String(err);
          deps.log.warn(
            {
              ...baseLog(),
              sandbox_id: sandboxId,
              attempt_id: handle.attemptId,
            },
            `check terminalize hook failed after its budget (detached): ${detail}`,
          );
          emitCheckUpdate(deps, attemptId, "terminalize", "failed", detail);
        }),
      );
      await withHookTimeout(
        terminalize,
        undefined as void,
        budgets.terminalizeMs,
        () => {
          abandoned = true;
          deps.log.warn(
            {
              ...baseLog(),
              sandbox_id: sandboxId,
              attempt_id: handle.attemptId,
              event: "check_terminalize_budget_exceeded",
            },
            deps.background === undefined
              ? "check terminalize hook exceeded its budget (detached; no invocation context to finish it)"
              : "check terminalize hook exceeded its budget (left to the invocation context)",
          );
          emitCheckUpdate(
            deps,
            attemptId,
            "terminalize",
            "failed",
            `terminalize budget exceeded (${budgets.terminalizeMs}ms)`,
          );
          giveUpRelease = abandonCheck(handle, `terminalize budget exceeded (${budgets.terminalizeMs}ms)`, {
            // The give-up freeze derives its category from the SAME outcome the
            // send carried: dropping it would freeze `unknown-failure` over a
            // refusal the settlement already classified.
            outcome,
            ...(inheritedHeadSha === undefined ? {} : { inheritedHeadSha }),
            ...(outcome === "budget-exhausted" && budgetExhaustion !== undefined ? { budgetExhaustion } : {}),
            ...(failureDetail === undefined ? {} : { failureDetail }),
          });
          recordDetached("budget-exceeded");
        },
      );
      if (giveUpRelease !== undefined && deps.background === undefined) await giveUpRelease;
      if (!abandoned) {
        await record("completed");
        emitCheckUpdate(deps, attemptId, "terminalize", "ok", String(outcome));
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.log.warn(
        {
          ...baseLog(),
          sandbox_id: sandboxId,
          attempt_id: handle.attemptId,
          event: "check_terminalize_failed",
        },
        `check terminalize hook failed (isolated): ${detail}`,
      );
      emitCheckUpdate(deps, attemptId, "terminalize", "failed", detail);
      await record("hook-failed");
      const release = abandonCheck(handle, `terminalize hook threw: ${detail}`, {
        outcome,
        ...(inheritedHeadSha === undefined ? {} : { inheritedHeadSha }),
        ...(outcome === "budget-exhausted" && budgetExhaustion !== undefined ? { budgetExhaustion } : {}),
        ...(failureDetail === undefined ? {} : { failureDetail }),
      });
      if (deps.background === undefined) await release;
    }
  };

  const terminalizeCheck = async (
    publicationId: string | null,
    outcome: CheckTerminalOutcome,
    inheritedHeadSha?: string,
    budgetExhaustion?: BudgetExhaustedOutcome,
    failureDetail?: string,
    options?: { supersededByHeadSha?: string | null },
  ): Promise<void> => {
    if (deps.checks === undefined || settlement.handle === null || settlement.terminalized) return;
    settlement.terminalized = true;
    await runTerminalize(
      settlement.handle,
      publicationId,
      outcome,
      inheritedHeadSha,
      budgetExhaustion,
      failureDetail,
      options,
    );
  };

  const promoteCheckInProgress = async (handle: CheckHandle): Promise<CheckPromotion["kind"]> => {
    if (deps.checks?.markInProgress === undefined) return "settled";
    const budgetMs = checkBudgets?.updateMs ?? CHECK_UPDATE_DEFAULT;
    // A warning already states the failure; the returned result must not add a
    // second, contradictory event for the same decision.
    let warned = false;
    const warn = (detail: string) => {
      deps.log.warn(
        {
          ...roundLog(),
          attempt_id: handle.attemptId,
          event: "check_in_progress_failed",
        },
        detail,
      );
      if (warned) return;
      warned = true;
      emitCheckUpdate(deps, attemptId, "in_progress", "failed", detail);
    };
    try {
      const waited = await boundedBestEffort(
        deps.checks
          .markInProgress({
            handle,
            summary: CHECK_SUMMARIES.inProgress(handle.headSha.slice(0, 7)),
            updateBudgetMs: budgetMs,
            warn,
          })
          .catch((err: unknown): CheckPromotion => {
            warn(`check in-progress promotion failed (the review is unaffected): ${err instanceof Error ? err.message : String(err)}`);
            return { kind: "settled", promoted: false };
          }),
        budgetMs,
      );
      if (waited === null) {
        if (!warned) {
          // The detached operation is still live: its later warning or
          // rejection must log, never emit a second event for this decision.
          warned = true;
          emitCheckUpdate(deps, attemptId, "in_progress", "failed", `promotion budget spent (${budgetMs}ms)`);
        }
        return "abandoned";
      }
      if (!warned) {
        emitCheckUpdate(
          deps,
          attemptId,
          "in_progress",
          waited.value.kind === "abandoned" ? "failed" : waited.value.promoted ? "ok" : "skipped",
          waited.value.kind === "abandoned" ? "promotion abandoned" : `promoted=${waited.value.promoted}`,
        );
      }
      return waited.value.kind;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      warn(`check in-progress promotion failed (the review is unaffected): ${detail}`);
      return "settled";
    }
  };

  const reclaimFrozenCheck = async (expect: AttemptIdentity): Promise<CheckHandle | null> => {
    try {
      const row = await readCheckAttemptByPair(deps.env.DB, expect.key, expect.generation);
      if (row === null || row.terminalMs !== null || row.lease === null) return null;
      const lease = await reclaimExpiredCheckForSettlement(deps.env.DB, {
        attemptId: row.identity.attemptId,
        lease: row.lease,
        holder: `settlement:${crypto.randomUUID()}`,
        nowMs: Date.now(),
      });
      if (lease === null) return null;
      return {
        attemptId: row.identity.attemptId,
        reviewAttemptId: attemptId,
        scope: row.identity.scope,
        githubAppId: row.identity.githubAppId,
        headSha: row.identity.headSha,
        lease,
        executorBotId: row.executorBotId,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.log.warn(roundLog(), `check settlement reclaim failed (isolated, no Check): ${detail}`);
      emitCheckUpdate(deps, attemptId, "settle", "failed", detail);
      return null;
    }
  };
  const beginCheck = async (
    scope: Scope,
    githubAppId: number,
    headSha: string,
    expect?: AttemptIdentity,
    options?: { noTerminal?: boolean },
  ): Promise<CheckHandle | null> => {
    if (deps.checks === undefined) return null;
    settlement.promotionAbandoned = null;
    // The deadline is admission's frozen instant; a spent one claims nothing
    // rather than minting a fresh settlement window over it. A resumed
    // settlement holding the frozen identity may still exchange this attempt's
    // own expired execution lease for the settlement lease, never a new
    // generation; every other deadline-boundary begin refuses deterministically.
    if (deadlineMs <= Date.now()) {
      if (expect === undefined) return null;
      const reclaimed = await reclaimFrozenCheck(expect);
      if (reclaimed === null) return null;
      settlement.handle = reclaimed;
      emitCheckUpdate(deps, attemptId, "begin", "ok", `check ${reclaimed.attemptId}`);
      return reclaimed;
    }
    const beginLatch = createCheckBeginLatch();
    let handle: CheckHandle | null;
    try {
      handle = await withHookTimeout(
        deps.checks.begin({
          scope,
          githubAppId,
          headSha,
          triggeredBy: payload.triggered_by,
          action: payload.action,
          rerunCheckRunId: payload.rerun_check_run_id,
          rerunRequestId: payload.rerun_request_id,
          executionDeadlineMs: deadlineMs,
          latch: beginLatch,
          botId: payload.botRef.botId,
          reviewAttemptId: attemptId,
          ...(expect === undefined ? {} : { expect }),
          ...(options?.noTerminal === true ? { noTerminal: true } : {}),
        }),
        null,
        CHECK_HOOK_TIMEOUT_MS,
        () => {
          beginLatch.abandon();
        },
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.log.warn(
        roundLog(),
        `check begin hook failed (isolated, no Check): ${detail}`,
      );
      emitCheckUpdate(deps, attemptId, "begin", "failed", detail);
      return null;
    }
    // The review attempt id is what the settlement record is keyed by; the
    // Check row's own id never names it. Stamp it for the ownership guard.
    if (handle !== null) {
      handle = { ...handle, reviewAttemptId: attemptId };
      emitCheckUpdate(deps, attemptId, "begin", "ok", `check ${handle.attemptId}`);
    }
    settlement.handle = handle;
    if (handle !== null && (await promoteCheckInProgress(handle)) === "abandoned") {
      settlement.promotionAbandoned = handle.attemptId;
    }
    return handle;
  };
  const beginForSettlementCheck = async (
    scope: Scope,
    githubAppId: number,
    headSha: string,
  ): Promise<CheckHandle | null> => {
    const hook = deps.checks?.beginForSettlement;
    // An open execution window still owns its claim; the settlement claim is
    // for the instant the attempt's frozen deadline has already spent.
    if (hook === undefined || deadlineMs > Date.now()) return null;
    const owned = settlement.handle;
    try {
      const handle = await withHookTimeout(
        hook({
          scope,
          githubAppId,
          headSha,
          triggeredBy: payload.triggered_by,
          action: payload.action,
          rerunCheckRunId: payload.rerun_check_run_id,
          rerunRequestId: payload.rerun_request_id,
          ...(owned === null ? {} : { owned: { attemptId: owned.attemptId, lease: owned.lease } }),
          ...(payload.attachDeliveryId === undefined ? {} : { attachDeliveryId: payload.attachDeliveryId }),
          botId: payload.botRef.botId,
        }),
        null,
        CHECK_HOOK_TIMEOUT_MS,
      );
      if (handle !== null) settlement.handle = handle;
      return handle;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.log.warn(roundLog(), `check settlement claim failed (isolated): ${detail}`);
      emitCheckUpdate(deps, attemptId, "settle", "failed", detail);
      return null;
    }
  };
  const settlement: CheckSettlement = {
    handle: null,
    claimAttempted: false,
    fields: undefined,
    promotionAbandoned: null,
    terminalized: false,
    begin: beginCheck,
    beginForSettlement: beginForSettlementCheck,
    abandon: abandonCheck,
    terminalize: terminalizeCheck,
  };
  return settlement;
}

function beginProgress(): ReviewAttemptProgress {
  return {
    failureStage: "pipeline",
    secretValues: [],
    runnerStartedAt: undefined,
    runnerReturned: false,
  };
}

function requireCommenter(deps: ProcessDeps, payload: ReviewJobPayload): ReviewCommenter {
  const entry = deps.appCommenters.get(payload.botRef.appId);
  if (entry === undefined) {
    throw new Error(
      `review attempt: no credential adapter is registered for app ${payload.botRef.appId} — the host resolves the App before it runs an attempt step`,
    );
  }
  return entry.commenter;
}

function requireRunnerConfig(deps: ProcessDeps, payload: ReviewJobPayload): RunnerConfig {
  const config = deps.runnerConfigs.get(`${payload.botRef.appId}:${payload.botRef.botId}`);
  if (config === undefined) {
    throw new Error(
      `review attempt: no runner config is registered for app ${payload.botRef.appId} bot ${payload.botRef.botId} — the host resolves the bot's AI config before it runs an attempt step`,
    );
  }
  return config;
}

function maybeSettlement(deps: ProcessDeps, attemptId: string): CheckSettlement | undefined {
  return deps.checkSettlements.get(attemptId);
}

/**
 * Ensure the stop fact will be readable through THIS attempt's exact Check:
 * recovery joins the Check row to the launch on the frozen
 * `(attempt_key, generation)` pair, while the fact itself is keyed by attempt
 * id. When settlement owns a Check, its own row identity is the exact
 * association (never a head SHA or "the latest generation") and it is frozen
 * with the same CAS every other writer uses, so a losing writer can never
 * overwrite another call's pair. Without an owned Check, an already frozen pair
 * is the only association there is. `false` means the fact must not be relied
 * on: writing it would attribute the stop to a Check this attempt does not own.
 */
async function establishStopAssociation(
  deps: ProcessDeps,
  attemptId: string,
  check: CheckSettlement | undefined,
): Promise<boolean> {
  const owned = check?.handle ?? null;
  if (owned === null) return (await readAttemptIdentity(deps.env.DB, attemptId)) !== null;
  const identity = await readCheckIdentity(deps.env.DB, owned.attemptId);
  if (identity === null) return false;
  const frozen = await readAttemptIdentity(deps.env.DB, attemptId);
  if (frozen !== null) {
    return frozen.key === identity.key && frozen.generation === identity.generation;
  }
  if (await freezeAttemptIdentity(deps.env.DB, attemptId, identity)) return true;
  const winner = await readAttemptIdentity(deps.env.DB, attemptId);
  return winner !== null && winner.key === identity.key && winner.generation === identity.generation;
}

async function settlementFor(
  deps: ProcessDeps,
  ref: AttemptRef,
  headSha: string,
): Promise<CheckSettlement | undefined> {
  const cached = deps.checkSettlements.get(ref.attemptId);
  if (cached !== undefined) return cached;
  const scope = scopeOf(ref.payload);
  if (deps.checks === undefined || scope === undefined) return undefined;
  const settlement = createCheckSettlement({
    deps,
    payload: ref.payload,
    attemptId: ref.attemptId,
    checkBudgets: ref.checkBudgets,
    deadlineMs: ref.deadlineMs,
  });
  settlement.fields = attemptFields(ref.payload, ref.level, ref.attemptId, headSha);
  settlement.claimAttempted = true;
  const identity = await readAttemptIdentity(deps.env.DB, ref.attemptId);
  if (identity === null) {
    deps.log.warn(
      { ...settlement.fields, event: "check_settlement_not_adopted" },
      "check settlement not adopted on a resumed step — the attempt row froze no Check identity, so nothing is claimed",
    );
    emitCheckUpdate(
      deps,
      ref.attemptId,
      "settle",
      "refused",
      "the attempt row froze no Check identity",
    );
    return undefined;
  }
  const handle = await settlement.begin(scope, ref.githubAppId, headSha, identity);
  if (handle === null) {
    deps.log.warn(
      { ...settlement.fields, event: "check_settlement_not_adopted" },
      "check settlement not adopted on a resumed step — the obligation is recorded once its publication is durable",
    );
    emitCheckUpdate(deps, ref.attemptId, "settle", "refused", "the settlement claim minted no handle");
    return undefined;
  }
  deps.checkSettlements.set(ref.attemptId, settlement);
  return settlement;
}

async function ownedCheckAttemptId(deps: ProcessDeps, attemptId: string): Promise<string | undefined> {
   let identity: AttemptIdentity | null;
   try {
     identity = await readAttemptIdentity(deps.env.DB, attemptId);
   } catch (err) {
     const detail = err instanceof Error ? err.message : String(err);
     throw new AttemptUnknownError(
       `attempt ${attemptId}: its frozen Check identity could not be read (${detail}) — no send authority can be established`,
       "review.internal.unclassified",
     );
   }
   if (identity === null) return undefined;
   try {
     const row = await deps.env.DB.prepare(`SELECT id FROM review_checks WHERE attempt_key = ? AND generation = ?`)
       .bind(identity.key, identity.generation)
       .first<{ id: string }>();
     return row?.id;
   } catch (err) {
     const detail = err instanceof Error ? err.message : String(err);
     throw new AttemptUnknownError(
       `attempt ${attemptId}: its Check row could not be read (${detail}) — no send authority can be established`,
       "review.internal.unclassified",
     );
   }
 }

function assertFrozenIdentity(identity: AttemptIdentity | null, attemptId: string, headSha: string): void {
  if (identity !== null) return;
  throw new Error(
    `attempt ${attemptId}: the launch row carries no frozen attempt identity (head ${headSha}) — refusing to associate a derived one`,
  );
}

async function settleMovedHead(
  deps: ProcessDeps,
  ref: AttemptRef,
  check: CheckSettlement,
  headSha: string,
  frozenKey: string,
  observedKey: string,
): Promise<never> {
  const intent = successorIntentOf(ref.payload, headSha);
  if (intent !== null) {
    await recordSuccessorIntent(deps.env.DB, {
      dedupeKey: intent.dedupeKey,
      payload: intent.payload,
      nowMs: Date.now(),
    });
  }
  await check.terminalize(null, "skipped", headSha);
  await settleSkippedRow(deps, ref.payload, headSha, "the head moved between admission and the checkout", {
    announceNoOp: true,
    attemptId: ref.attemptId,
  }).catch(
    () => {},
  );
  emitReviewClassified(deps, ref.attemptId, "prepare", {
    class: "moved_head",
    assignment_max_bytes: null,
    required_bytes: null,
    claimed_head_sha: ref.payload.head_sha ?? null,
    checked_out_head_sha: headSha,
    detail: `frozen ${frozenKey} is not the observed ${observedKey}`,
  });
  deps.log.warn(
    { ...attemptFields(ref.payload, ref.level, ref.attemptId, headSha), event: "review_moved_head" },
    `observed head ${observedKey} is not the frozen ${frozenKey} — settled as skipped; the delivery retries under a new attempt`,
  );
  throw new MovedHeadError(ref.attemptId, frozenKey, observedKey);
}

async function noteOwedCheck(
  deps: ProcessDeps,
  ref: AttemptRef,
  headSha: string,
  checkAttemptId?: string,
  releaseLease?: boolean,
): Promise<boolean> {
  const scope = scopeOf(ref.payload);
  if (scope === undefined || deps.checks === undefined) return false;
  const identity = await readAttemptIdentity(deps.env.DB, ref.attemptId);
  if (identity === null) {
    if (checkAttemptId !== undefined && (await readCheckIdentity(deps.env.DB, checkAttemptId)) !== null) {
      assertFrozenIdentity(identity, ref.attemptId, headSha);
    }
    return false;
  }
  const nowMs = Date.now();
  const owed = await noteCheckOwed(deps.env.DB, {
    attemptId: ref.attemptId,
    checkKey: identity.key,
    checkGeneration: identity.generation,
    dueMs: nowMs + CHECK_BACKOFF_MS[0]!,
    nowMs,
    releaseLease: releaseLease ?? checkAttemptId === undefined,
  });
  if (!owed) return false;
  deps.log.warn(
    { ...attemptFields(ref.payload, ref.level, ref.attemptId, headSha), event: "check_settlement_owed" },
    "check settlement owed — the attempt row carries the obligation for the recovery lane",
  );
  emitCheckUpdate(deps, ref.attemptId, "settle", "ok", "settlement owed to the recovery lane");
  return true;
}

function attemptFields(
  payload: ReviewJobPayload,
  level: ReviewLevel,
  attemptId: string,
  headSha: string | null,
  budget?: PreparedAttempt["budget"],
): ConsumerLogFields {
  return {
    ...toBaseFields(payload),
    level,
    runner_timeout_ms: runnerTimeoutMs(level),
    orchestration: level === "deep" ? "parent" : "bun-fanout",
    sandbox_id: attemptSandboxId(attemptId),
    ...(budget === undefined
      ? {}
      : {
          runner_requested_ms: budget.requested_ms,
          runner_effective_ms: budget.effective_ms,
          runner_cutoff_ms: budget.cutoff_ms,
          runner_deadline_ms: budget.deadline_ms,
          runner_work_units: budget.work_units,
        }),
    ...(headSha === null
      ? {}
      : {
          head_sha: headSha,
          idempotency_key: kvClaimKey(payload, headSha),
        }),
  };
}

function strippedMessage(err: unknown): string {
  let text: string;
  try {
    text = err instanceof Error ? String(err.message) : safeStringify(err);
  } catch {
    text = "(unprintable throw value)";
  }
  return text.replace(/^[A-Za-z][\w.]*Error: /, "");
}

/** A `String()` conversion that can never throw — a null-prototype value has no toString. */
export function safeStringify(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "(unprintable throw value)";
  }
}

/**
 * One property read that can never throw: a hostile getter or a revoked proxy
 * must not turn the classification of a failure into a second failure. Any
 * fault reads as `undefined`, which the composition renders as "no class
 * survived" rather than as an unsettled attempt.
 */
function safeStringProp(value: object, key: string): unknown {
  try {
    if (!(key in value)) return undefined;
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/**
 * The throw's identity as one serializable token: its constructor name, or the
 * platform error's own `name`/`code` when a retry rebuilt the object without
 * its prototype. Never re-derived from the message — a generic platform
 * sentence is still an answer about WHERE it failed, and this answers WHAT.
 *
 * A specific constructor wins over everything. When only the generic `Error`
 * prototype survived a rebuild, a more specific surviving `name` (a rebuilt
 * platform error keeps it) outranks the constructor, and a `code` outranks a
 * generic name. Every read is guarded: this function itself never throws.
 */
export function errorClassOf(err: unknown): string | undefined {
  if (err === null || (typeof err !== "object" && typeof err !== "function")) return undefined;
  const value = err as object;
  const constructorValue = safeStringProp(value, "constructor");
  const constructorRawName =
    constructorValue !== null && (typeof constructorValue === "object" || typeof constructorValue === "function")
      ? safeStringProp(constructorValue, "name")
      : undefined;
  const constructorName = typeof constructorRawName === "string" ? constructorRawName : undefined;
  const name = safeStringProp(value, "name");
  const code = safeStringProp(value, "code");
  if (constructorName !== undefined && constructorName !== "" && constructorName !== "Object" && constructorName !== "Error") {
    return constructorName;
  }
  const nameText = typeof name === "string" && name !== "" ? name : undefined;
  const codeText = typeof code === "string" && code !== "" ? code : undefined;
  if (nameText !== undefined && nameText !== "Error") return nameText;
  if (codeText !== undefined) return codeText;
  if (nameText !== undefined) return nameText;
  return undefined;
}

function boundFailureMessage(text: string, maxChars = 400): string {
  const single = text.replace(/[\r\n]+/g, " ").trim();
  return single.length <= maxChars ? single : `${single.slice(0, maxChars - 1)}…`;
}

function normalizedErrorClass(errorClass: string): string {
  const token = errorClass.replace(/\s+/g, "");
  return token.length <= 60 ? token : `${token.slice(0, 59)}…`;
}

/**
 * The operator-facing detail of an unclassified internal failure: the phase the
 * throw was observed at, the stage the step reported, the throw's class, a
 * bounded message and the attempt it belongs to — never the platform's sentence
 * alone. The class clause is absent only when the platform replaced the error
 * wholesale and no facts survived; an empty message says so instead of leaving
 * a bare colon.
 *
 * The caller hands in ALREADY-SANITIZED text (exact secrets replaced before the
 * cut): bounding here can never slice a credential into two unredactable halves.
 */
export function internalFailureDetail(input: {
  phase: AttemptPhase;
  stage: FailureStage;
  errorClass: string | undefined;
  message: string;
  lastStage: string | undefined;
  attemptId: string;
}): string {
  const phaseClause = `internal error in phase ${input.phase} (stage ${input.stage})`;
  // The traced stage is structural, ours, and must survive a flood of runner
  // diagnostics: the clause's room is reserved BEFORE the free-text message is
  // shortened, so no length of stderr can push it out of the row again.
  const stageToken =
    input.lastStage === undefined || input.lastStage.trim() === ""
      ? undefined
      : input.lastStage.replace(/\s+/g, " ").trim().slice(0, 60);
  // The structural clause is the ONLY one the row carries: the runner's detail
  // text appends its own in-text suffix for lanes that never thread the data,
  // so a short enough message would otherwise read the stage twice.
  const rawMessage = input.message.trim() === "" ? "(no message recorded)" : input.message;
  const stripped =
    stageToken === undefined ? rawMessage : rawMessage.replace(/\s*\(last stage: [^()]*\)\s*$/, "").trim();
  const message = stripped === "" ? "(no message recorded)" : stripped;
  const stageClause = stageToken === undefined ? "" : ` (last stage: ${stageToken})`;
  const bounded = boundFailureMessage(message, Math.max(40, 400 - stageClause.length - 20));
  const what =
    input.errorClass === undefined
      ? `${phaseClause}: ${bounded}`
      : `${phaseClause}: ${normalizedErrorClass(input.errorClass)}: ${bounded}`;
  return `${what}${stageClause} (attempt ${input.attemptId})`;
}

/**
 * The publishable half of an unclassified failure's detail: the phase and stage
 * (structural, ours), the throw's class (a JS class name, ours) and the attempt
 * reference — and NEVER the message body. The message can carry the runner's
 * stderr excerpt, provider errors and model-chain diagnostics the reviewed
 * code controls; the failure row keeps it for the operator, but a public Check
 * is readable by anyone who can read the repo. An absent class degrades to the
 * phase and stage alone — it never makes the message publishable.
 */
export function internalFailureCheckText(input: {
  phase: AttemptPhase;
  stage: FailureStage;
  errorClass: string | undefined;
  recorded: boolean;
  attemptId: string;
}): string {
  const phaseClause = `internal error in phase ${input.phase} (stage ${input.stage})`;
  const recordClause = input.recorded
    ? "the detail is recorded with the failure, not published here"
    : "the failure row could not be written — the detail survives only in this step's log";
  const what =
    input.errorClass === undefined
      ? `${phaseClause} — ${recordClause}`
      : `${phaseClause}: ${normalizedErrorClass(input.errorClass)} — ${recordClause}`;
  return `${what} (attempt ${input.attemptId})`;
}

/** What one phase wrapper knows when it classifies its own failure. */
export type PhaseFailureContext = {
  phase: AttemptPhase;
  stage: FailureStage;
  headSha: string | null;
  runnerReturned: boolean;
  tier: ReviewLevel;
  budgetMs: number;
  /** The anchor verdict: which limit set the runner window (defaults to the derived cap). */
  limitedBy?: LimitedBy;
  changedLines: number | null;
  sendAttemptPublicationId: string | null;
  rateLimited?: "primary" | "secondary" | null;
  lastStage?: string;
};

/** The facts a transient phase error carries, readable WITHOUT its prototype. */
export type TransientFacts = {
  stage: FailureStage;
  headSha: string | null;
  runnerReturned: boolean;
  sendAttemptPublicationId: string | null;
  rateLimited: "primary" | "secondary" | null;
  lastStage?: string;
  errorClass?: string;
};

/**
 * Required keys: every one of these must be present for the record to be
 * trusted. `lastStage` is deliberately absent — it is optional evidence, and an
 * older build (or a phase with no runner) legitimately carries none.
 */
const TRANSIENT_FACTS_KEYS: ReadonlyArray<keyof TransientFacts> = [
  "stage",
  "headSha",
  "runnerReturned",
  "sendAttemptPublicationId",
  "rateLimited",
];

/**
 * Read `PhaseTransientError.facts` off an error a Workflows retry REBUILT. The
 * platform keeps `name`, `message` and the serializable own properties but not
 * the prototype, so `instanceof` cannot be the gate: a thrown runner failure
 * would otherwise lose the evidence that its paid command returned.
 */
export function transientFactsOf(err: unknown): TransientFacts | undefined {
  // Every read is guarded once: a hostile getter or a primitive `facts` must
  // degrade the classification, never abort the settlement that depends on it.
  if (err === null || typeof err !== "object") return undefined;
  const rawFacts = safeStringProp(err, "facts");
  if (rawFacts === null || rawFacts === undefined || typeof rawFacts !== "object") return undefined;
  const facts = rawFacts as Partial<TransientFacts>;
  try {
    for (const key of TRANSIENT_FACTS_KEYS) {
      if (!(key in facts)) return undefined;
    }
    if (typeof facts.runnerReturned !== "boolean") return undefined;
    if (typeof facts.headSha !== "string" && facts.headSha !== null) return undefined;
    if (typeof facts.stage !== "string") return undefined;
    // Optional fields are validated inside the SAME guard: a `has` trap that
    // throws only on `errorClass` must degrade the classification, never abort
    // the settlement. Garbage-shaped values are rejected either way.
    if ("errorClass" in facts && typeof facts.errorClass !== "string") return undefined;
    if ("lastStage" in facts && typeof facts.lastStage !== "string") return undefined;
  } catch {
    return undefined;
  }
  return facts as TransientFacts;
}

/**
 * The teardown evidence a lost paid reply carries as own properties: the
 * nonce-free projection, so no launch comparison value crosses a durable
 * boundary. Only its shape is validated here, and anything unreadable is
 * dropped rather than repaired.
 */
const SANDBOX_STOP_REASONS: readonly SandboxStopReason[] = [
  "exited",
  "lost",
  "unavailable",
  "deadline_exhausted",
  "result_uncollectible",
  "none",
];

const TOKEN_USAGE_BUCKET_NUMBER_FIELDS = [
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "total",
  "requests",
  "costUsd",
] as const;

function isTokenUsageBuckets(value: unknown): value is TokenUsageBucket[] {
  if (!Array.isArray(value)) return false;
  try {
    return value.every((item) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return false;
      const bucket = item as Record<string, unknown>;
      if (typeof bucket["provider"] !== "string" || typeof bucket["model"] !== "string") return false;
      return TOKEN_USAGE_BUCKET_NUMBER_FIELDS.every((key) => {
        const field = bucket[key];
        return typeof field === "number" && Number.isFinite(field) && field >= 0;
      });
    });
  } catch {
    return false;
  }
}

export function teardownEvidenceOf(err: object): {
  observation?: SandboxTeardownObservation;
  stopReason?: SandboxStopReason;
  tokenUsage?: TokenUsageBucket[];
} {
  const observation = safeStringProp(err, "observation");
  const stopReason = safeStringProp(err, "stopReason");
  const tokenUsage = safeStringProp(err, "tokenUsage");
  return {
    ...(isSandboxTeardownObservation(observation)
      ? { observation: sandboxTeardownObservation(observation) }
      : {}),
    ...(SANDBOX_STOP_REASONS.includes(stopReason as SandboxStopReason)
      ? { stopReason: stopReason as SandboxStopReason }
      : {}),
    ...(isTokenUsageBuckets(tokenUsage) ? { tokenUsage } : {}),
  };
}

/**
 * The D6 classifier: a phase wrapper's terminal outcome becomes a `PhaseFailure`
 * record, everything else stays a THROW so the STEP's own retry policy decides:
 * the non-paid steps declare none and inherit the platform default, the paid
 * `review` step declares `limit: 0`, so there an ordinary throw reaches the
 * settlement at once, which classifies it from durable paid state
 * (docs/specs/feature/review-lifecycle.md §7.7, Paid-step failure classes).
 */
export function phaseFailureRecord(ctx: PhaseFailureContext, err: unknown): PhaseFailure | null {
  const cause = err === null || typeof err !== "object" ? undefined : safeStringProp(err, "cause");
  const facts = transientFactsOf(err);
  // A plain throw carries the stage the same way it carries `cause`: as an own
  // property on the error, which the platform preserves across a step boundary.
  const ownStage = err === null || typeof err !== "object" ? undefined : safeStringProp(err, "lastStage");
  const lastStage =
    facts?.lastStage ??
    (typeof ownStage === "string" && ownStage !== "" ? ownStage : undefined) ??
    ctx.lastStage;
  // A throw site's own process evidence rides EVERY class it can classify into:
  // a recovered exit can become a budget stop, an ordinary failure, or unknown.
  const evidence = err !== null && typeof err === "object" ? teardownEvidenceOf(err) : {};
  // A decision / launch / refusal error can only be raised BEFORE the paid
  // runner starts. Whatever the caller derived from `prepared !== null`, the
  // runner did NOT return: settlement's paid-unknown guard must keep a live
  // launch (and its container) instead of releasing or terminalizing it.
  const preRunnerDecision =
    err instanceof ConfigDecisionMovedError ||
    err instanceof WorkflowInputConfigChangedError ||
    err instanceof WorkflowInputOverflowError;
  const base = {
    phase: ctx.phase,
    stage: ctx.stage,
    headSha: ctx.headSha,
    runnerReturned: preRunnerDecision ? false : ctx.runnerReturned,
    message: strippedMessage(err),
    ...(typeof cause === "string" ? { cause } : {}),
    ...(ctx.rateLimited === undefined || ctx.rateLimited === null ? {} : { rateLimited: ctx.rateLimited }),
    ...(lastStage === undefined ? {} : { lastStage }),
    ...evidence,
  };
  if (err instanceof BudgetExhaustedError) {
    return {
      ...base,
      class: "budget",
      window: err.outcome.budgetWindow,
      outcome: err.outcome,
      ...(err.lastStage === undefined ? {} : { lastStage: err.lastStage }),
      sendAttemptPublicationId: ctx.sendAttemptPublicationId,
    };
  }
  if (err instanceof RoundBudgetSpent) {
    return {
      ...base,
      class: "budget",
      window: err.window,
      outcome: {
        kind: "budget-exhausted",
        cause: "consumer-deadline",
        tier: ctx.tier,
        budgetWindow: err.window,
        limitedBy: err.window === "preparation" ? "derived-cap" : (ctx.limitedBy ?? "derived-cap"),
        budgetMs: ctx.budgetMs,
        seatsDispatched: 0,
        seatsStopped: 0,
        changedLines: ctx.changedLines,
      },
      sendAttemptPublicationId: ctx.sendAttemptPublicationId,
    };
  }
  if (err instanceof ConfigUnresolvedError) {
    return { ...base, class: "config-unresolved" };
  }
  if (err instanceof InsufficientCreditsError) {
    // Consumption refusal: the quota stage, reusing the delivery-time quota
    // record's definitive "nothing was charged" classification.
    return {
      ...base,
      class: "failure",
      stage: QUOTA_STAGE,
      code: "review.delivery.quota_exhausted",
      sendAttemptPublicationId: null,
    };
  }
  if (err instanceof BillingAuthorizationError) {
    // Capability, billing-period or price refusal — or an unproven debit. The
    // entitlement stage keeps it apart from consumption, and an absent `code`
    // records an outcome this build cannot prove.
    return {
      ...base,
      class: "failure",
      stage: SHARED_BOT_ENTITLEMENT_STAGE,
      ...(err.code === undefined ? {} : { code: err.code }),
      sendAttemptPublicationId: null,
    };
  }
  if (err instanceof AttemptUnknownError || err instanceof AttemptRetiredError) {
    // `AttemptRetiredError` is a slot that can never start, so nothing paid can
    // be lost. For the rest, the code is the throw site's own classification,
    // never an inference from the phase: a retired slot in `prepare` must not
    // render as a retryable environment fault, and a read that may hide a live
    // paid child must not render as "nothing was paid". The record must not
    // infer liveness from the phase either: `ctx.runnerReturned === false` with
    // the row already `launched` is exactly the case that may hide a live child.
    // The settlement re-checks the row, so this flag is only the record's own
    // observation.
    const code: FailureCode = err instanceof AttemptUnknownError ? err.code : "review.container.retired";
    const containerStateUnknown = !(err instanceof AttemptRetiredError) && (ctx.runnerReturned || ctx.phase !== "prepare");
    return {
      ...base,
      class: "unknown",
      containerStateUnknown,
      code,
      ...(err instanceof PaidExecReplyLostError ? { paidChildMayRun: true as const } : {}),
    };
  }
  if (err instanceof ContainerLostBeforePaidError || err instanceof ContainerLostAfterClaimError) {
    return { ...base, class: "container-lost", phase: "review" };
  }
  if (err instanceof MovedHeadError && ctx.phase === "prepare") {
    return { ...base, class: "moved-head", phase: "prepare" };
  }
  if (err instanceof ConfigDecisionMovedError) {
    // The launch-time CAS lost to a competing decision: the paid step never
    // started. The public classification follows the DURABLE charge evidence the
    // throw site proved — never the admission, and never a guessed payment.
    return {
      ...base,
      class: "failure",
      code: err.charged ? "review.input.config_changed" : "review.input.decision_moved",
      sendAttemptPublicationId: null,
    };
  }
  if (err instanceof WorkflowInputConfigChangedError) {
    // The attempt was charged before this decision: the record must say the
    // configuration changed, never that nothing was charged.
    return {
      ...base,
      headSha: ctx.headSha ?? err.headSha,
      class: "failure",
      code: "review.input.config_changed",
      sendAttemptPublicationId: null,
    };
  }
  if (err instanceof WorkflowInputOverflowError) {
    // A deterministic refusal, so it is a TERMINAL record rather than a throw:
    // the platform's retry policy never sees it, and nothing paid was started.
    // The head rides the error because a replayed prepare hands no `prepared`.
    return {
      ...base,
      headSha: ctx.headSha ?? err.headSha,
      class: "failure",
      code: "review.input.oversized",
      sendAttemptPublicationId: null,
    };
  }
  return null;
}

async function readPersistedLaunch(deps: ProcessDeps, attemptId: string): Promise<ReviewOutcome> {
  const verdict = launchVerdict(await readReviewLaunch(deps.env.DB, attemptId));
  switch (verdict.kind) {
    case "persisted":
      return { state: "persisted", persistedAtMs: verdict.persistedAtMs };
    case "never-claimed":
    case "never-paid":
    case "owned-by-cleanup":
    case "unrecognised":
    case "paid-unknown":
    case "paid-failed":
      throw new AttemptUnknownError(
        `attempt ${attemptId}: the paid result is not durable (${verdict.kind}) — nothing may be published from it`,
        unpayableCodeOf(verdict.kind),
      );
    default:
      return noLaunchState(verdict);
  }
}

async function readPaidExecution(deps: ProcessDeps, attemptId: string): Promise<ReviewAttemptExecution> {
  const verdict = launchVerdict(await readReviewLaunch(deps.env.DB, attemptId));
  switch (verdict.kind) {
    case "persisted":
      return verdict.execution;
    case "never-claimed":
    case "never-paid":
    case "owned-by-cleanup":
    case "unrecognised":
    case "paid-unknown":
    case "paid-failed":
      throw new AttemptUnknownError(
        `attempt ${attemptId}: the paid result is not durable (${verdict.kind}) — nothing may be published from it`,
        unpayableCodeOf(verdict.kind),
      );
    default:
      return noLaunchState(verdict);
  }
}

/**
 * The workspace cannot pay for this execution. A FINANCIAL refusal, never a
 * metering degrade: the attempt ends as a terminal `quota` failure and the
 * sandbox is never provisioned.
 */
export class InsufficientCreditsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InsufficientCreditsError";
  }
}

/**
 * The commercial execution could not be authorized (entitlement, billing period
 * or price) or its final debit could not be proven. Terminal `entitlement`
 * failure. `code` names a definitive refusal; its absence means the outcome is
 * unproven and the closed vocabulary's unclassified record is the honest one.
 */
export class BillingAuthorizationError extends Error {
  constructor(
    message: string,
    readonly code?: FailureCode,
  ) {
    super(message);
    this.name = "BillingAuthorizationError";
  }
}

/**
 * The one pre-start reservation a prepare owns. `authorization` is the pinned
 * Credit hold, `consumed` whether the final charge settled it, and the identity
 * beside them (`reviewId`, `executionToken`, `usageNow`, `multiplier`) is what
 * the preflight priced — so the charge settles exactly that pin instead of
 * re-deriving a second price.
 */
type PrepareCredit = {
  reviewId: string;
  executionToken: string;
  usageNow: Date;
  multiplier: number | null;
  authorization: AuthorizedCredit | null;
  consumed: boolean;
};

/**
 * Reserve this execution's Credits BEFORE the sandbox exists, or refuse.
 *
 * Self-hosted (and an undeclared deployment shape) performs no billing read at
 * all: the operator's non-commercial mode records RP on the unchanged path. The
 * SaaS preflight prices from server-pinned state only and its refusals are
 * typed, so `phaseFailureRecord` can land them on the `quota` / `entitlement`
 * stages instead of the non-blocking usage catch.
 */
async function preflightPrepareCredit(
  deps: ProcessDeps,
  ref: AttemptRef,
  credit: PrepareCredit,
  llmProxy: { enabled: boolean; policy: LlmProxyPolicy },
): Promise<void> {
  if (llmProxy.enabled) return;
  if (deps.env.DEPLOYMENT_MODE !== "saas") return;
  const { payload, level, usageWorkspaceId, usageSource } = ref;
  // The pinned price factor: read once here so the authorization and the final
  // charge settle the same multiplier even if the bot's row changes meanwhile.
  // A missing row or a read fault is NOT refused here: the store classifies the
  // execution first, and only a commercial plan needs a factor — the
  // non-commercial tiers must keep the RP-only path, whose own metering gate
  // treats the same fault as the non-blocking `review.metering.unrecorded`.
  let multiplier: number | null = null;
  let readFault: unknown = null;
  try {
    multiplier = await readBotMultiplier(deps.env.DB, payload.botRef.botId, usageWorkspaceId);
  } catch (err) {
    readFault = err;
  }
  credit.multiplier = multiplier;
  let decision: CreditAuthorization;
  try {
    decision = await authorizeReviewExecution(deps.env.DB, {
      mode: "saas",
      workspaceId: usageWorkspaceId,
      reviewId: credit.reviewId,
      executionToken: credit.executionToken,
      level,
      source: usageSource,
      multiplier,
      now: credit.usageNow,
    });
  } catch (err) {
    // A preflight that cannot answer (a store or catalogue fault) is a refusal:
    // a financial fail-closed execution may not start unpaid.
    throw new BillingAuthorizationError(
      `the Credit preflight could not answer: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (decision.kind === "authorized") {
    // The reservation is authoritative: a replay (including one whose bot row
    // can no longer be read) settles the factor it pinned.
    credit.multiplier = decision.multiplier;
    credit.authorization = decision;
    return;
  }
  if (decision.kind === "refused") {
    if (decision.refusal === "insufficient-credits") {
      throw new InsufficientCreditsError(`the workspace has no Credits left for this ${level} review`);
    }
    // A price refusal caused by a READ fault is not "unpriceable": retry it
    // transiently instead of turning a store fault into a terminal refusal.
    if (decision.refusal === "price-out-of-domain" && readFault !== null) throw readFault;
    throw new BillingAuthorizationError(
      `the workspace's commercial state does not authorize this ${level} review (${decision.refusal})`,
      "review.config.unresolved",
    );
  }
  // `unlimited` is the operator's non-commercial tier: RP only, no reservation,
  // no debit — the unchanged path the charge below still takes.
}

/**
 * Surrender a reservation the prepare never charged. Only an `active` hold is
 * flipped, so a consumed reservation is untouched and a repeat is a no-op; a
 * failed release is left to the sweep's TTL rather than masking the outcome.
 */
async function releaseUnconsumedCredit(
  deps: ProcessDeps,
  ref: AttemptRef,
  credit: PrepareCredit,
): Promise<void> {
  if (credit.authorization === null || credit.consumed) return;
  try {
    await releaseCreditAuthorization(deps.env.DB, credit.executionToken);
  } catch (err) {
    deps.log.warn(
      { ...payloadIdentityFields(ref.payload), attempt_id: ref.attemptId },
      `Credit hold release failed (the sweep surrenders it at its TTL): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Phase 1 — prepare. Container, purpose-scoped credential and the
 * authoritative checkout, then the dedupe/journal/usage gates, the lifecycle
 * context, the trusted diff evidence and the ONE derived round budget. Every
 * early exit here is a settlement: the attempt owes nothing more.
 *
 * The Credit preflight runs BEFORE any of that: a workspace that cannot pay
 * must never provision a container, and every exit that did not consume the
 * reservation releases it in `finally`.
 */
export async function prepareAttempt(deps: ProcessDeps, ref: AttemptRef): Promise<PrepareStep> {
  const progress = beginProgress();
  const observed: { headSha: string | null; runnerEffectiveBudgetMs: number | undefined } = {
    headSha: null,
    runnerEffectiveBudgetMs: undefined,
  };
  const credit: PrepareCredit = {
    reviewId: reviewIdForPayload(ref.payload),
    executionToken: `usage-attempt:${ref.attemptId}`,
    usageNow: new Date(),
    multiplier: null,
    authorization: null,
    consumed: false,
  };
  const llmProxy = {
    enabled: (await getLlmProxyEnabled(deps.env.DB)).value,
    policy: (await getLlmProxyPolicy(deps.env.DB)).value,
  };
  let retryable = false;
  try {
    await preflightPrepareCredit(deps, ref, credit, llmProxy);
    return await preparePhase(deps, ref, progress, observed, credit, llmProxy);
  } catch (err) {
    const failure = phaseFailureRecord(
      {
        phase: "prepare",
        stage: progress.failureStage,
        headSha: observed.headSha,
        runnerReturned: progress.runnerReturned,
        ...(progress.lastStage === undefined ? {} : { lastStage: progress.lastStage }),
        tier: ref.level,
        budgetMs:
          observed.runnerEffectiveBudgetMs ??
          deriveReviewBudget({
            roundStartMs: ref.budgetStartMs,
            deadlineMs: ref.deadlineMs,
            terminalizeMs: ref.checkBudgets?.terminalizeMs ?? CHECK_TERMINALIZE_DEFAULT,
            level: ref.level,
          }).preparationBudgetMs,
        changedLines: null,
        sendAttemptPublicationId: null,
        rateLimited: classifyGithubRateLimit(err),
      },
      err,
    );
    if (failure === null) {
      // A retryable step failure: the same-token retry must reuse the
      // reservation this attempt already won, so it is NOT surrendered here.
      retryable = true;
      throw new PhaseTransientError(
        {
          stage: progress.failureStage,
          headSha: observed.headSha,
          runnerReturned: progress.runnerReturned,
          sendAttemptPublicationId: null,
          rateLimited: classifyGithubRateLimit(err),
          ...(progress.lastStage === undefined ? {} : { lastStage: progress.lastStage }),
        },
        err,
      );
    }
    return { kind: "failed", failure };
  } finally {
    // Terminal outcomes (a classified failure, a cancel/skip, a consumed
    // charge) release; a retry keeps the hold so the next same-token prepare
    // replays the authorization it already won. The sweep's TTL surrenders a
    // reservation whose attempt never comes back.
    if (!retryable) await releaseUnconsumedCredit(deps, ref, credit);
  }
}

export type FetchRepoBaseRulesInput = {
  owner: string;
  repo: string;
  prNumber: number;
  env: Record<string, string>;
  secretValues: readonly string[];
  timeoutMs: (step: string) => number;
  deadlineEpochMs: number;
};

export type FetchedRepoBaseRules = {
  repoBaseRules: string;
  repoBaseRulesPath: RepoBaseRulesPath;
};

const REPO_BASE_RULES_BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Fetch repo-base review rules strictly from the resolved PR base commit SHA
 * (never the PR head branch or worktree), bounded, secret-scrubbed, and
 * completely fail-open: any 404/absent, timeout, oversized, invalid, or API
 * error returns `undefined` and never fails or degrades the review.
 */
export async function fetchRepoBaseRules(
  sandbox: Pick<ReviewSandbox, "runCommand">,
  input: FetchRepoBaseRulesInput,
): Promise<FetchedRepoBaseRules | undefined> {
  try {
    const run = (command: ShellCommand, step: string) =>
      sandbox.runCommand(command, {
        env: input.env,
        timeout: input.timeoutMs(step),
        deadlineEpochMs: input.deadlineEpochMs,
      });

    const base = await run(
      pullRequestBaseShaCommand(input.owner, input.repo, input.prNumber),
      "repo base sha",
    );
    if (base.exitCode !== 0) return undefined;
    const baseSha = base.stdout.trim();
    if (!isApiSha(baseSha)) return undefined;

    for (const path of REPO_BASE_RULES_PATHS) {
      const sizeRun = await run(
        repoBaseRulesSizeCommand(input.owner, input.repo, path, baseSha),
        "repo base rules size",
      );
      if (sizeRun.exitCode !== 0) continue;
      const sizeText = sizeRun.stdout.trim();
      if (!/^\d+$/.test(sizeText)) continue;
      if (Number(sizeText) > REPO_BASE_RULES_MAX_BYTES) return undefined;

      const contentRun = await run(
        repoBaseRulesContentCommand(input.owner, input.repo, path, baseSha),
        "repo base rules content",
      );
      if (contentRun.exitCode !== 0) return undefined;
      const encoded = contentRun.stdout.replace(/\s+/g, "");
      if (encoded.length === 0) continue;
      if (encoded.length > REPO_BASE_RULES_BASE64_MAX_CHARS) return undefined;
      if (!REPO_BASE_RULES_BASE64_RE.test(encoded)) return undefined;
      const binary = atob(encoded);
      if (binary.length > REPO_BASE_RULES_MAX_BYTES) return undefined;
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const trimmed = decoded.trim();
      if (trimmed.length === 0) continue;
      const scrubbed = redactExactSecrets(redactSecrets(trimmed), input.secretValues);
      const cleaned = sanitizeRepoBaseRulesForPrompt(scrubbed).trim();
      if (cleaned.length === 0) continue;
      return { repoBaseRules: cleaned, repoBaseRulesPath: path };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function preparePhase(
  deps: ProcessDeps,
  ref: AttemptRef,
  progress: ReviewAttemptProgress,
  observed: { headSha: string | null; runnerEffectiveBudgetMs: number | undefined },
  credit: PrepareCredit,
  llmProxy: { enabled: boolean; policy: LlmProxyPolicy },
): Promise<PrepareStep> {
  const {
    payload,
    attemptId,
    level,
    githubAppId,
    usageWorkspaceId,
    usageSource,
  } = ref;
  const roundBudget = deriveReviewBudget({
    roundStartMs: ref.budgetStartMs,
    deadlineMs: ref.deadlineMs,
    terminalizeMs: ref.checkBudgets?.terminalizeMs ?? CHECK_TERMINALIZE_DEFAULT,
    level,
  });
  boundedStepTimeout(roundBudget.runnerCutoffMs, EXEC_TIMEOUT_GIT_MS, "attempt preparation", "preparation");
  const sandboxId = attemptSandboxId(attemptId);
  const commenter = requireCommenter(deps, payload);
  const check = createCheckSettlement({
    deps,
    payload,
    attemptId,
    checkBudgets: ref.checkBudgets,
    deadlineMs: ref.deadlineMs,
  });
  deps.checkSettlements.set(attemptId, check);
  let baseFields: ConsumerLogFields | undefined;
  let fields: ConsumerLogFields | undefined;
  let sandbox: ReviewSandbox | null = null;
  let lifecycleScope: Scope | undefined;
  let observedChangedLines: number | null = null;
  baseFields = toBaseFields(payload);
  lifecycleScope = {
    appId: payload.botRef.appId,
    installationId: payload.installation_id,
    owner: payload.owner,
    repo: payload.repo,
    prNumber: payload.pr_number,
  };
  if (ref.checkClaimSha !== null) {
    check.claimAttempted = true;
    await check.begin(lifecycleScope, githubAppId, ref.checkClaimSha);
  }
  const prepared = await prepareReviewAttempt({
    payload,
    deps,
    commenter,
    attemptId,
    identity: null,
    runnerCutoffMs: roundBudget.runnerCutoffMs,
    sandbox,
    onSandbox: (acquired) => {
      sandbox = acquired;
    },
    progress,
    llmProxy,
  });
  sandbox = prepared.sandbox;
  const token = prepared.token;
  const cmds = prepared.cmds;
  const headSha = prepared.headSha;
  observed.headSha = headSha;
  const caCertPath = llmProxy.enabled ? LLM_PROXY_CA_CERT_PATH : undefined;
  const ghEnv = { GH_TOKEN: token, ...(caCertPath === undefined ? {} : { SSL_CERT_FILE: caCertPath }) };
  await recordReviewedHead(deps.env.DB, { attemptId, headSha, nowMs: Date.now() });
  deps.credentials.set(attemptId, token);

  const key: IdempotencyKey = {
    installation_id: payload.installation_id,
    owner: payload.owner,
    repo: payload.repo,
    pr_number: payload.pr_number,
    head_sha: headSha,
  };
  fields = {
    ...baseFields,
    level,
    runner_timeout_ms: runnerTimeoutMs(level),
    orchestration: level === "deep" ? "parent" : "bun-fanout",
    head_sha: headSha,
    idempotency_key: kvClaimKey(payload, headSha),
    sandbox_id: sandboxId,
  };
  check.fields = fields;

  let supersededClaimReleased = false;
  if (check.handle !== null && check.handle.headSha !== headSha) {
    const supersededHandle = check.handle;
    check.handle = null;
    deps.log.warn(
      fields,
      `check attempt superseded: claimed ${supersededHandle.headSha.slice(0, 7)}, checked out ${headSha.slice(0, 7)}`,
    );
    emitReviewClassified(deps, attemptId, "prepare", {
      class: "check_superseded",
      assignment_max_bytes: null,
      required_bytes: null,
      claimed_head_sha: supersededHandle.headSha,
      checked_out_head_sha: headSha,
    });
    supersededClaimReleased = await check.abandon(
      supersededHandle,
      "the checkout proved a newer commit than the claim",
      { outcome: "superseded" },
    );
    if (!supersededClaimReleased) {
      deps.log.warn(
        fields,
        `check supersede handoff failed — continuing the review for ${headSha.slice(0, 7)} with no Check`,
      );
      emitCheckUpdate(
        deps,
        attemptId,
        "abandon",
        "failed",
        `supersede handoff failed for ${headSha.slice(0, 7)}`,
      );
    }
  }
  // §7.1: an explicit mention resolves its exact publication (and gets its
  // Check at the checked-out head) BEFORE generic review idempotency — the
  // stored publication is what the user is retrying, not a new review.
  let checkCreate: { state: CheckRecoveryOwedCreateState; fault: string | null } = {
    state: check.handle === null ? "not-sent" : "known",
    fault: null,
  };
  if (isExplicitTrigger(payload) && check.handle === null) {
    try {
      const begun = await check.begin(lifecycleScope, githubAppId, headSha);
      checkCreate = { state: begun === null ? "not-sent" : "known", fault: null };
    } catch (err) {
      // A throwing begin may have created a remote run: the Check lane must
      // adopt before creating, so the obligation records uncertainty.
      checkCreate = { state: "unknown", fault: err instanceof Error ? err.message : String(err) };
    }
  }
  // A manual rerun is a NEW round, never a retry of an earlier publication: an
  // applied publication must not hand it off. An unresolved non-terminal
  // publication still hands off below via the active-only `journalHandoffRow`.
  if (isExplicitTrigger(payload) && payload.rerun_request_id === undefined) {
    const exact = await findPublicationJournal(deps.env.DB, {
      scope: lifecycleScope,
      headSha,
      phases: [...PUBLICATION_HANDOFF_PHASES, "applied"],
      order: "newest",
    });
    const publication = exact !== null && exact.phase === "applied" && !exact.hasProof ? null : exact;
    if (publication !== null) {
      await settlePublicationHandoff({
        deps, ref, payload, fields, scope: lifecycleScope, sandboxId, headSha, check,
        publication, checkCreate,
      });
      return { kind: "settled", outcome: { kind: "ok" } };
    }
  }
  const done = await kvDoneHit(deps.env.IDEMPOTENCY_KV, kvClaimKey(payload, headSha), fields, deps.log, (detail) =>
    emitStoreFault(deps, attemptId, "idempotency_kv", "read", detail),
  );
  if (done) {
    deps.log.info(fields, "KV idempotency hit — ack");
    emitReviewClassified(deps, attemptId, "prepare", {
      class: "already_reviewed",
      assignment_max_bytes: null,
      required_bytes: null,
      claimed_head_sha: payload.head_sha,
      checked_out_head_sha: headSha,
    });
    await check?.terminalize(null, "skipped", headSha);
    await settleSkippedRow(deps, payload, payload.head_sha, "already reviewed for this head", { attemptId });
    return { kind: "settled", outcome: { kind: "ok" } };
  }
  const existing =
    payload.rerun_request_id !== undefined
      ? await deps.store.findByRerunRequestId(payload.rerun_request_id)
      : await deps.store.findByIdempotencyKey(key);
  if (existing) {
    deps.log.info(fields, "idempotency hit — ack");
    emitReviewClassified(deps, attemptId, "prepare", {
      class: "already_reviewed",
      assignment_max_bytes: null,
      required_bytes: null,
      claimed_head_sha: payload.head_sha,
      checked_out_head_sha: headSha,
    });
    await check?.terminalize(null, "skipped", headSha);
    await settleSkippedRow(deps, payload, payload.head_sha, "already reviewed for this head", { attemptId });
    return { kind: "settled", outcome: { kind: "ok" } };
  }
  const journalRow = await journalHandoffRow(deps.env.DB, lifecycleScope, headSha);
  if (journalRow !== null) {
    await settlePublicationHandoff({
      deps, ref, payload, fields, scope: lifecycleScope, sandboxId, headSha, check,
      publication: journalRow,
      checkCreate,
    });
    return { kind: "settled", outcome: { kind: "ok" } };
  }
  if (supersededClaimReleased && check.handle === null) {
    await check.begin(lifecycleScope, githubAppId, headSha);
  }

  const captureMs = Date.now();
  let pendingApplyFailed = false;
  try {
    pendingApplyFailed = !(await applyPendingLifecycleJournals(deps.env.DB, lifecycleScope, captureMs));
    if (pendingApplyFailed) {
      const detail = "pending lifecycle journal apply failed — proceeding with context-unavailable coverage (no closure this round)";
      deps.log.warn(fields, detail);
      emitInputCapture(
        deps,
        attemptId,
        "prepare",
        "lifecycle_journal",
        "context_unavailable",
        null,
        null,
        detail,
      );
    }
  } catch (err) {
    pendingApplyFailed = true;
    const detail = err instanceof Error ? err.message : String(err);
    const message = `pending lifecycle journal read failed — context-unavailable: ${detail}`;
    deps.log.warn(fields, message);
    emitInputCapture(
      deps,
      attemptId,
      "prepare",
      "lifecycle_journal",
      "context_unavailable",
      null,
      null,
      message,
    );
  }

  let targets: RecheckTarget[] = [];
  let totalOpen = 0;
  let captureFailed = false;
  try {
    targets = await selectAssessmentTargets(deps.env.DB, lifecycleScope, ASSESSMENT_TARGET_CAP);
    totalOpen = await countRecheckableFindings(deps.env.DB, lifecycleScope);
  } catch (err) {
    captureFailed = true;
    const detail = err instanceof Error ? err.message : String(err);
    const message = `lifecycle target capture failed — context-unavailable: ${detail}`;
    deps.log.warn(fields, message);
    emitInputCapture(
      deps,
      attemptId,
      "prepare",
      "lifecycle_targets",
      "context_unavailable",
      null,
      null,
      message,
    );
  }

  let incrementBase: string | null = null;
  try {
    incrementBase = await deps.findIncrementBase(deps.env.DB, lifecycleScope);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const message = `increment base lookup failed — reviewing the full diff: ${detail}`;
    deps.log.warn({ ...fields, increment_base: "lookup-failed" }, message);
    emitInputCapture(
      deps,
      attemptId,
      "prepare",
      "increment_base",
      "full_diff",
      null,
      null,
      message,
    );
  }
  let sinceSha: string | null = null;
  if (incrementBase !== null && incrementBase !== headSha) {
    try {
      const compare = await sandbox.runCommand(
        compareGateCommand(payload.owner, payload.repo, incrementBase, headSha),
        { env: ghEnv, timeout: EXEC_TIMEOUT_GIT_MS },
      );
      if (compare.exitCode !== 0) {
        const message = "incremental base not an ancestor of this head — reviewing the full diff";
        deps.log.info({ ...fields, increment_status: `exit ${compare.exitCode}` }, message);
        emitInputCapture(
          deps,
          attemptId,
          "prepare",
          "increment_base",
          "full_diff",
          null,
          null,
          message,
        );
      } else {
        const gate = parseCompareGate(compare.stdout);
        // shortcut: any merge commit in the increment forces a full-diff round,
        // upgrade: revisit once merge-heavy PR branches make re-reviews common.
        if (gate === null) {
          const message = "compare answer unusable — reviewing the full diff";
          deps.log.info({ ...fields, increment_status: "unusable" }, message);
          emitInputCapture(
            deps,
            attemptId,
            "prepare",
            "increment_base",
            "full_diff",
            null,
            null,
            message,
          );
        } else if (gate.branchWork) {
          sinceSha = incrementBase;
        } else if (gate.status === "ahead") {
          const message = "increment cannot be proven to be this branch's own work — reviewing the full PR diff";
          deps.log.info({ ...fields, increment_status: "ahead-merge" }, message);
          emitInputCapture(
            deps,
            attemptId,
            "prepare",
            "increment_base",
            "full_diff",
            null,
            null,
            message,
          );
        } else {
          const message = "incremental base not an ancestor of this head — reviewing the full diff";
          deps.log.info({ ...fields, increment_status: gate.status }, message);
          emitInputCapture(
            deps,
            attemptId,
            "prepare",
            "increment_base",
            "full_diff",
            null,
            null,
            message,
          );
        }
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const message = `compare status unavailable — full diff: ${detail}`;
      deps.log.info({ ...fields, increment_status: "unavailable" }, message);
      emitInputCapture(
        deps,
        attemptId,
        "prepare",
        "increment_base",
        "full_diff",
        null,
        null,
        message,
      );
    }
  }

  const runnerDeadlineMs = roundBudget.runnerCutoffMs;
  const diffStageNow = Date.now();
  const diffWindowMs = boundedStepTimeout(runnerDeadlineMs, EXEC_TIMEOUT_GIT_MS, "diff capture", "preparation");
  const diffCaptureDeadlineMs = diffStageNow + diffWindowMs;
  const diff = await sandbox.runCommand(cmds.diff, {
    env: ghEnv,
    timeout: diffWindowMs,
  });
  let diffStdout = diff.stdout;
  if (diff.exitCode !== 0) {
    const captured = isDiffTooLarge(diff.stderr)
      ? await oversizedDiffCapture(
          sandbox,
          token,
          { owner: payload.owner, repo: payload.repo, prNumber: payload.pr_number },
          headSha,
          runnerDeadlineMs,
          diffCaptureDeadlineMs,
          caCertPath,
        )
      : null;
    if (captured === null) {
      throw new Error(gitStageFailureDetail("diff", diff, progress.secretValues));
    }
    if ("reason" in captured) {
      const tail =
        captured.run === undefined
          ? ""
          : redactExactSecrets(redactSecrets(captured.run.stderr), progress.secretValues).trim().slice(-STDERR_TAIL_MAX);
      deps.log.warn(
        { ...fields, diff_fallback: captured.reason, diff_fallback_step: captured.step },
        `oversized diff fallback declined: ${captured.step} (${captured.reason})` +
          (captured.run === undefined ? ", no exec ran" : `, exit ${captured.run.exitCode}`) +
          (tail === "" ? ", stderr empty" : `, stderr tail: ${tail}`),
      );
      emitInputCapture(
        deps,
        attemptId,
        "prepare",
        "diff",
        "declined",
        captured.step,
        captured.reason,
        `oversized diff fallback declined at ${captured.step} (${captured.reason})`,
      );
      if (captured.reason === "budget") {
        throw new RoundBudgetSpent(
          `${gitStageFailureDetail("diff", diff, progress.secretValues)}; oversized fallback: ${captured.reason} at ${captured.step}`,
          "preparation",
        );
      }
      throw new Error(`${gitStageFailureDetail("diff", diff, progress.secretValues)}; oversized fallback: ${captured.reason} at ${captured.step}`);
    }
    diffStdout = captured.run.stdout;
    deps.log.info(
      { ...fields, diff_source: "oversized-local" },
      "oversized PR diff (github 406) — captured the merge-base..head diff from the clone",
    );
    emitInputCapture(
      deps,
      attemptId,
      "prepare",
      "diff",
      "local_clone",
      null,
      null,
      "the GitHub diff was too large — captured the merge-base..head diff from the clone",
    );
  }
  const diffRead = parseBoundedRead(diffStdout);
  const diffText = diffRead.text ?? "";
  const lineCommentDiffPrefix =
    diffRead.failure === "overflow" ? boundedReadPrefix(diffStdout) : undefined;
  const parsedFullPaths =
    diffRead.failure === null && diffRead.text !== null && diffRead.text !== ""
      ? parseFullDiffChangedPaths(diffRead.text)
      : undefined;
  let diffFileState: "empty" | "captured" | "overflow" | "unreadable" =
    diffRead.failure ?? (diffRead.text === "" ? "empty" : "captured");

  if (sinceSha !== null) {
    const increment = await sandbox.runCommand(
      incrementDiffCommand(payload.owner, payload.repo, sinceSha, headSha, DIFF_PATH),
      {
        env: ghEnv,
        timeout: boundedStepTimeout(runnerDeadlineMs, EXEC_TIMEOUT_GIT_MS, "increment diff", "preparation"),
      },
    );
    if (increment.exitCode !== 0) {
      if (!isDiffTooLarge(increment.stderr)) {
        throw new Error(gitStageFailureDetail("increment diff", increment, progress.secretValues));
      }
      const tail = redactExactSecrets(redactSecrets(increment.stderr), progress.secretValues).trim().slice(-STDERR_TAIL_MAX);
      const message =
        `increment diff capture too large (github 406) — reviewing the full diff instead, exit ${increment.exitCode}` +
        (tail === "" ? ", stderr empty" : `, stderr tail: ${tail}`);
      deps.log.warn({ ...fields, increment_capture: "too_large", increment_since: sinceSha }, message);
      emitInputCapture(
        deps,
        attemptId,
        "prepare",
        "increment_diff",
        "full_diff",
        null,
        null,
        message,
      );
      sinceSha = null;
    } else {
      const incrementRead = parseBoundedRead(increment.stdout);
      diffFileState = incrementRead.failure ?? (incrementRead.text === "" ? "empty" : "captured");
      if (incrementRead.failure === "unreadable") {
        captureFailed = true;
        const message =
          "increment diff capture unreadable — context-unavailable (no evidence catalog; rows stay context-incomplete)";
        deps.log.warn({ ...fields, increment_capture: "unreadable", increment_since: sinceSha }, message);
        emitInputCapture(
          deps,
          attemptId,
          "prepare",
          "increment_diff",
          "context_unavailable",
          null,
          null,
          message,
        );
      } else if (diffFileState === "empty") {
        captureFailed = true;
      }
    }
  }

  const catalog =
    targets.length > 0
      ? buildEvidenceCatalog(diffText, targets, headSha)
      : {
          slices: [] as EvidenceSlice[],
          excludedTargets: new Set<string>(),
          catalogBudgetExcluded: new Set<string>(),
          sliceIdsByRowId: new Map<string, string[]>(),
        };
  const catalogExcluded: ReadonlySet<string> = catalog.excludedTargets;
  const catalogBudgetExcluded: ReadonlySet<string> = catalog.catalogBudgetExcluded;

  const bound = await bindUnboundThreads(
    {
      DB: deps.env.DB,
      commenter,
      log: deps.log,
      fields,
      attemptId,
      background: deps.background,
      eventQueue: deps.eventQueue,
    },
    lifecycleScope,
    targets,
  );
  if (bound.skipped > 0) {
    const detail = `${bound.skipped} association(s) left unbound for a later round`;
    deps.log.warn(fields, detail);
    emitInputCapture(
      deps,
      attemptId,
      "prepare",
      "thread_binding",
      "later_round",
      null,
      null,
      detail,
    );
  }

  let discussion = emptyDiscussion(captureMs);
  if (targets.length > 0) {
    try {
      const placeholders = targets.map(() => "?").join(",");
      const threadRows = await deps.env.DB
        .prepare(
          `SELECT id, thread_id FROM review_threads
           WHERE finding_row_id IN (${placeholders}) AND thread_id IS NOT NULL
             AND superseded_by_publication_id IS NULL`,
        )
        .bind(...targets.map((t) => t.rowId))
        .all<{ id: string; thread_id: string }>();
      discussion = await commenter.listDiscussion({
        installationId: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.pr_number,
        threads: threadRows.results.map((row) => ({ associationId: row.id, threadId: row.thread_id })),
        nowMs: captureMs,
      });
      discussion = boundDiscussion(discussion);
    } catch (err) {
      captureFailed = true;
      discussion = {
        items: [],
        issueCoverage: "unavailable",
        issueModelCoverage: "unavailable",
        issueDigest: "",
        capturedMs: captureMs,
        threads: [],
      };
      const detail = err instanceof Error ? err.message : String(err);
      const message = `discussion capture failed — context-unavailable: ${detail}`;
      deps.log.warn(fields, message);
      emitInputCapture(
        deps,
        attemptId,
        "prepare",
        "discussion",
        "context_unavailable",
        null,
        null,
        message,
      );
    }
  }

  if (deps.checks !== undefined && !check.claimAttempted) {
    check.claimAttempted = true;
    await check.begin(lifecycleScope, githubAppId, headSha);
  }


  const admittedKey = ref.checkClaimSha === null ? null : checkKeyOf(payload, ref.checkClaimSha);
  const liveIdentity =
    check.handle !== null
      ? await readCheckIdentity(deps.env.DB, check.handle.attemptId)
      :
        admittedKey === null
        ? null
        : await readOpenCheckIdentityForKey(deps.env.DB, admittedKey);
  if (liveIdentity !== null) {
    const frozenNow = await readAttemptIdentity(deps.env.DB, attemptId);
    if (frozenNow === null) {
      if (!(await freezeAttemptIdentity(deps.env.DB, attemptId, liveIdentity))) {
        const winner = await readAttemptIdentity(deps.env.DB, attemptId);
        await settleMovedHead(
          deps,
          ref,
          check,
          headSha,
          winner?.key ?? "another caller's head",
          liveIdentity.key,
        );
      }
    } else if (frozenNow.key !== liveIdentity.key || frozenNow.generation !== liveIdentity.generation) {
      await settleMovedHead(deps, ref, check, headSha, frozenNow.key, liveIdentity.key);
    }
  }

  const numstat = await sandbox.runCommand(cmds.numstat, {
    timeout: boundedStepTimeout(runnerDeadlineMs, EXEC_TIMEOUT_GIT_MS, "numstat", "preparation"),
  });
  if (numstat.exitCode !== 0 && diffFileState !== "empty") {
    throw new Error(`${gitStageFailureDetail("numstat", numstat, progress.secretValues)}; diff file: ${diffFileState}`);
  }
  const numstatLines = numstat.stdout
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");
  const prChangedPaths = resolvePrChangedPaths({
    parsedFullPaths,
    sinceSha,
    lineCommentDiffPrefix,
    numstatLines,
  });

  const emptyDiffFile =
    diffFileState === "empty" && numstatLines.length === 0 && (sinceSha !== null || numstat.exitCode !== 0);
  if (emptyDiffFile) {
    if (sinceSha !== null) {
      deps.log.info(
        { ...fields, event: "review_no_increment", increment_since: sinceSha },
        `no increment to review — ${sinceSha.slice(0, 7)}..${headSha.slice(0, 7)} is empty and the last reviewed head already covers this content; acking without a new review`,
      );
      emitReviewClassified(deps, attemptId, "prepare", {
        class: "no_increment",
        assignment_max_bytes: null,
        required_bytes: null,
        claimed_head_sha: sinceSha,
        checked_out_head_sha: headSha,
      });
      await check?.terminalize(null, "skipped", sinceSha);
    } else {
      deps.log.info(
        { ...fields, event: "review_no_diff" },
        `no diff to review — ${headSha.slice(0, 7)} adds no changes; acking without a new review`,
      );
      emitReviewClassified(deps, attemptId, "prepare", {
        class: "no_diff",
        assignment_max_bytes: null,
        required_bytes: null,
        claimed_head_sha: null,
        checked_out_head_sha: headSha,
      });
      await check?.terminalize(null, "skipped");
    }
    return { kind: "settled", outcome: { kind: "ok" } };
  }
  if (sinceSha !== null && diffFileState === "empty") {
    const detail = "increment diff capture empty — context-unavailable (no evidence catalog; rows stay context-incomplete)";
    deps.log.warn({ ...fields, increment_capture: "empty", increment_since: sinceSha }, detail);
    emitInputCapture(
      deps,
      attemptId,
      "prepare",
      "increment_diff",
      "context_unavailable",
      null,
      null,
      detail,
    );
  }

  const diffCaptureFailure =
    diffRead.failure ?? (diffRead.text === "" && numstatLines.length > 0 ? "empty" : undefined);
  if (diffCaptureFailure !== undefined) {
    captureFailed = true;
    const detail = `diff capture ${diffCaptureFailure} — context-unavailable (no evidence catalog; rows stay context-incomplete)`;
    deps.log.warn({ ...fields, diff_capture: diffCaptureFailure }, detail);
    emitInputCapture(
      deps,
      attemptId,
      "prepare",
      "diff",
      "context_unavailable",
      null,
      null,
      detail,
    );
  }

  let recheckInput: RecheckInput | undefined;
  const budgetExcluded = new Set<string>();
  let askedDiscussion = discussion;
  let recheckAssignmentMaxBytes: number | undefined;
  if (targets.length > 0 && !captureFailed) {
    const budget = await getRecheckAssignmentMaxBytes(deps.env.DB);
    if (budget.degraded) {
      deps.log.warn(
        {
          ...(baseFields ?? payloadIdentityFields(payload)),
          event: "review_recheck_assignment_degraded",
          max_bytes: budget.maxBytes,
        },
        "recheck assignment budget read degraded — using the documented default",
      );
      emitExecutionEvent(deps, attemptId, "consumer_settings_degraded", {
        setting: "recheck_assignment",
        fallback: "default",
      });
    }
    const documentMaxBytes = Math.min(
      RECHECK_INPUT_MAX_BYTES,
      budget.maxBytes - RECHECK_ASSIGNMENT_PROSE_BYTES,
    );
    const candidates = targets.filter(
      (target) => !catalogExcluded.has(target.rowId) && !catalogBudgetExcluded.has(target.rowId),
    );
    const included: RecheckTarget[] = [];
    const referenced = new Set<string>();
    let evidence: EvidenceSlice[] = [];
    for (const target of candidates) {
      const withRow = new Set([...referenced, ...(catalog.sliceIdsByRowId.get(target.rowId) ?? [])]);
      const nextEvidence = catalog.slices.filter((slice) => withRow.has(slice.id));
      const candidate = {
        schema: RECHECK_INPUT_SCHEMA,
        headSha,
        targets: [...included, target],
        evidence: nextEvidence,
        discussion,
      };
      if (jsonByteLength(candidate) > documentMaxBytes) continue;
      included.push(target);
      evidence = nextEvidence;
      for (const id of withRow) referenced.add(id);
    }
    const head = candidates[0];
    if (head !== undefined && !included.some((target) => target.rowId === head.rowId)) {
      const bytesOf = (targets: RecheckTarget[], slices: EvidenceSlice[], target: RecheckTarget): number =>
        jsonByteLength({
          schema: RECHECK_INPUT_SCHEMA,
          headSha,
          targets: [...targets, target],
          evidence: slices,
          discussion,
        });
      const withBody = (length: number): RecheckTarget => ({
        ...head,
        original: { ...head.original, body: truncatedBody(head.original.body, length) },
      });
      const rescue = (targets: RecheckTarget[], slices: EvidenceSlice[]): RecheckTarget | null => {
        if (bytesOf(targets, slices, withBody(0)) > documentMaxBytes) return null;
        let low = 0;
        let high = head.original.body.length;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (bytesOf(targets, slices, withBody(mid)) <= documentMaxBytes) low = mid;
          else high = mid - 1;
        }
        return withBody(low);
      };
      const own = new Set(catalog.sliceIdsByRowId.get(head.rowId) ?? []);
      const headSlices = catalog.slices.filter((slice) => own.has(slice.id));
      const withOwn = catalog.slices.filter((slice) => own.has(slice.id) || referenced.has(slice.id));
      const attempts: { targets: RecheckTarget[]; slices: EvidenceSlice[] }[] =
        included.length === 0
          ? [
              { targets: [], slices: headSlices },
              { targets: [], slices: [] },
            ]
          : [
              { targets: included, slices: withOwn },
              { targets: included, slices: evidence },
              { targets: [], slices: headSlices },
              { targets: [], slices: [] },
            ];
      for (const attempt of attempts) {
        const bounded = rescue(attempt.targets, attempt.slices);
        if (bounded === null) continue;
        included.splice(0, included.length, ...attempt.targets);
        included.unshift(bounded);
        evidence = attempt.slices;
        break;
      }
    }
    const sentIds = new Set(included.map((target) => target.rowId));
    for (const target of candidates) if (!sentIds.has(target.rowId)) budgetExcluded.add(target.rowId);
    if (included.length === 0) {
      const requiredBytes =
        RECHECK_ASSIGNMENT_PROSE_BYTES +
        jsonByteLength({
          schema: RECHECK_INPUT_SCHEMA,
          headSha,
          targets:
            head === undefined ? [] : [{ ...head, original: { ...head.original, body: "" } }],
          evidence: [],
          discussion,
        });
      deps.log.warn(
        {
          ...(baseFields ?? payloadIdentityFields(payload)),
          event: "review_recheck_no_fit",
          assignment_max_bytes: budget.maxBytes,
          required_bytes: requiredBytes,
          selected: targets.length,
        },
        `recheck ask cannot fit the assignment budget — the smallest document this round can ask (prose + one finding's fixed fields + discussion) needs ${requiredBytes} bytes, the budget is ${budget.maxBytes}; nothing was sent, so every row keeps its budget reason and its rotation clock (raise review.recheck.assignment_max_bytes to let the round run)`,
      );
      emitReviewClassified(deps, attemptId, "prepare", {
        class: "recheck_no_fit",
        assignment_max_bytes: budget.maxBytes,
        required_bytes: requiredBytes,
        claimed_head_sha: null,
        checked_out_head_sha: headSha,
      });
    }
    const sentAssociations = new Set(included.flatMap((target) => target.associationIds));
    askedDiscussion = {
      ...discussion,
      items: discussion.items.filter(
        (item) =>
          item.source === "issue" ||
          (item.associationId !== null && sentAssociations.has(item.associationId)),
      ),
      threads: discussion.threads.filter((thread) => sentAssociations.has(thread.associationId)),
    };
    if (included.length > 0) {
      recheckAssignmentMaxBytes = budget.maxBytes;
      recheckInput = {
        schema: RECHECK_INPUT_SCHEMA,
        headSha,
        targets: included,
        evidence,
        discussion: askedDiscussion,
      };
    }
  }

  const reconFacts = [
    `${payload.owner}/${payload.repo}#${payload.pr_number}`,
    `head ${headSha}`,
    ...(sinceSha !== null ? [`since ${sinceSha}`] : []),
    ...numstatLines,
  ];
  const prContext = await capturePrContext(
    sandbox,
    payload,
    token,
    deps.log,
    fields,
    runnerDeadlineMs,
    (_cause, detail) =>
      emitInputCapture(
        deps,
        attemptId,
        "prepare",
        "report_context",
        "context_unavailable",
        null,
        null,
        detail,
      ),
    caCertPath,
  );
  let ciStatus: CiStatus = "none";
  const ciStatusCapMs = await readCiStatusTimeoutMs(deps.env.DB);
  const ciBudgetMs = ciStatusTimeoutMs(roundBudget.runnerCutoffMs, Date.now(), ciStatusCapMs);
  if (ciBudgetMs > 0) {
    try {
      ciStatus =
        (await commenter.getCiStatus?.({
          scope: lifecycleScope,
          headSha,
          githubAppId,
          timeoutMs: ciBudgetMs,
        })) ?? "none";
    } catch {
      ciStatus = "none";
    }
  }

  // Bound the whole base-rules fetch to ONE aggregate window before anchoring
  // the runner budget, so slow/failed fetches cannot eat anchored runner time.
  const fetchDeadlineMs = Math.min(Date.now() + EXEC_TIMEOUT_GIT_MS, roundBudget.runnerCutoffMs);
  const repoBaseRules = await fetchRepoBaseRules(sandbox, {
    owner: payload.owner,
    repo: payload.repo,
    prNumber: payload.pr_number,
    env: ghEnv,
    secretValues: [token, ...progress.secretValues],
    timeoutMs: (step) =>
      boundedStepTimeout(fetchDeadlineMs, EXEC_TIMEOUT_GIT_MS, step, "preparation"),
    deadlineEpochMs: fetchDeadlineMs,
  });
  const diffSize = parseNumstatSize(numstat.stdout, diffFileState === "empty");
  observedChangedLines = diffSize?.changedLines ?? null;
  const sizeRequest = requestRunnerBudget(level, diffSize);

  const anchor = anchorRunnerBudget(roundBudget, Date.now(), sizeRequest.requestedBudgetMs);
  if (anchor.kind === "invalid") {
    throw new Error(
      `runner request declined — an explicit ${anchor.requestedBudgetMs}ms is not a usable duration`,
    );
  }
  if (anchor.kind === "oversized") {
    throw new Error(
      `runner request declined — ${anchor.requestedBudgetMs}ms exceeds the tier maximum (${anchor.tierMaxMs}ms)`,
    );
  }
  if (anchor.kind === "exhausted") {
    throw new RoundBudgetSpent(
      `round budget spent: runner declined — the pre-runner cutoff is spent (${anchor.remainingMs}ms left for it)`,
      "preparation",
    );
  }
  observed.runnerEffectiveBudgetMs = anchor.effectiveBudgetMs;
  const seatSelection = Object.hasOwn(REVIEW_SEATS, level)
    ? await selectAttemptSeatsFrom(deps, fields, level, observedChangedLines, attemptId)
    : { seats: undefined, reason: "level" as const };
  fields = {
    ...fields,
    runner_requested_ms: anchor.requestedBudgetMs,
    runner_effective_ms: anchor.effectiveBudgetMs,
    runner_cutoff_ms: roundBudget.runnerCutoffMs,
    runner_deadline_ms: anchor.execDeadlineMs,
    runner_work_units: sizeRequest.kind === "requested" ? sizeRequest.workUnits : null,
    runner_seats: seatSelection.seats,
    seats_reason: seatSelection.reason,
  };
  check.fields = fields;
  // The runner configuration the document will carry beside the artifact: read
  // once here, measured into the admission below.
  const runnerConfig = requireRunnerConfig(deps, payload);
  // Policy comes from the reviewed target's own workspace, never the usage tenant.
  const targetRow = await deps.targets.getForExecution(payload.targetId);
  const effectiveReviewRules =
    targetRow === null
      ? null
      : await readEffectiveReviewRules(deps.env.DB, targetRow.workspace_id, payload.targetId);
  const basePolicy =
    effectiveReviewRules === null ? undefined : buildReviewPolicyInput(effectiveReviewRules);
  const reviewPolicy: ReviewPolicyInput | undefined =
    basePolicy === undefined && repoBaseRules === undefined
      ? undefined
      : { ...(basePolicy ?? {}), ...(repoBaseRules ?? {}) };
  const priorFindings =
    targetRow === null
      ? undefined
      : await listPriorFindingsForPrompt(deps.env.DB, {
          workspaceId: targetRow.workspace_id,
          targetId: payload.targetId,
          owner: payload.owner,
          repo: payload.repo,
          prNumber: payload.pr_number,
        });
  let gateFloor: number | undefined;
  let reviewGate: ReviewGate | null | undefined;
  if (targetRow !== null) {
    const overridden =
      (reviewConfigOverrideMask(targetRow) & REVIEW_CONFIG_OVERRIDE_BITS.check_min_score) !== 0;
    const raw = overridden ? targetRow.check_min_score : targetRow.workspace_check_min_score;
    gateFloor = isCheckMinScoreValue(raw) ? raw : DEFAULT_CHECK_MIN_SCORE;
    const defaults = parseWorkspaceDefaults({
      check_min_score: targetRow.workspace_check_min_score ?? null,
      default_review_trigger_mode: targetRow.workspace_default_review_trigger_mode ?? null,
      default_review_level: targetRow.workspace_default_review_level ?? null,
      default_check_pass_verdicts: targetRow.workspace_default_check_pass_verdicts ?? null,
      default_review_drafts: targetRow.workspace_default_review_drafts ?? null,
      default_review_enabled: targetRow.workspace_default_review_enabled ?? null,
    });
    reviewGate = checkGateOf(effectiveTargetSettings(targetRow, defaults));
  }
  const admittedSnapshot: PreparedAttempt = {
      headSha,
      runnerDeadlineMs: anchor.execDeadlineMs,
      runnerRequestedMs: anchor.requestedBudgetMs,
      runnerEffectiveMs: anchor.effectiveBudgetMs,
      runnerLimitedBy: anchor.limitedBy,
      budget: {
        requested_ms: anchor.requestedBudgetMs,
        effective_ms: anchor.effectiveBudgetMs,
        cutoff_ms: roundBudget.runnerCutoffMs,
        deadline_ms: anchor.execDeadlineMs,
        work_units: sizeRequest.kind === "requested" ? sizeRequest.workUnits : null,
      },
      modelChain: effectiveModelChain(runnerConfig.appCfg).chain,
      observedChangedLines,
      seatSelection,
      ...(reviewPolicy === undefined ? {} : { reviewPolicy }),
      ...(gateFloor === undefined ? {} : { gateFloor }),
      ...(reviewGate === undefined ? {} : { reviewGate }),
      reconFacts,
      recheckInput,
      recheckAssignmentMaxBytes,
      prContext,
      ...priorFindingsSnapshotField(priorFindings, [token, ...progress.secretValues]),
      ...(prChangedPaths.length === 0 ? {} : { prChangedPaths }),
      ciStatus,
      sinceSha,
      diffText,
      lineCommentDiffPrefix,
      targets,
      totalOpen,
      captureFailed,
      pendingApplyFailed,
      discussion,
      askedDiscussion,
      catalogExcluded: [...catalogExcluded],
      catalogBudgetExcluded: [...catalogBudgetExcluded],
      budgetExcluded: [...budgetExcluded],
  };
  let proxySnapshot: { enabled: boolean; policy: LlmProxyPolicy; plan?: FallbackPlan } | undefined =
    llmProxy;
  if (llmProxy.enabled) {
    const planResult = await buildFallbackPlan({
      db: deps.env.DB as unknown as D1Like,
      mode: deps.env.DEPLOYMENT_MODE === "saas" ? "saas" : "self-hosted",
      appId: payload.botRef.appId,
      workspaceId: usageWorkspaceId,
      level,
      now: new Date(),
      encryptionKey: deps.env.DASHBOARD_ENCRYPTION_KEY,
      attemptId,
      admissionBotId: payload.botRef.botId,
    });
    if (planResult.kind === "refused") {
      throw new ConfigUnresolvedError(
        `attempt ${attemptId}: no eligible multi-bot fallback chain (${planResult.refusal.kind}) — nothing was launched`,
      );
    }
    proxySnapshot = { ...llmProxy, plan: planResult.plan };
  }
  // Input admission is decided BEFORE any billing or paid step: a deterministic
  // refusal must cost nothing and record itself once.
  const providerConfig = await measureProviderConfig(
    runnerConfig.modelOverrides,
    runnerConfig.customProviders,
    proxySnapshot?.plan,
  );
  const admission = await admitAttemptInput(deps, ref, admittedSnapshot, providerConfig);
  if (admission.kind === "refused") return { kind: "failed", failure: admission.failure };
  // Proxy mode bills per serving segment inside the DO, so no upfront
  // `usage-attempt` row or Credit reservation belongs to prepare.
  if (!llmProxy.enabled) {
    const { reviewId, executionToken, authorization } = credit;
    const usageNow = new Date();
    const usageOccurredAt = usageNow.toISOString();
    const usageMonth = quotaMonth(usageNow);
    try {
      // A SaaS execution settles the multiplier the preflight pinned, so a bot
      // row that changed while the container was provisioned cannot split the
      // reservation from the charge that must settle it.
      const multiplier =
        credit.multiplier ?? (await readBotMultiplier(deps.env.DB, payload.botRef.botId, usageWorkspaceId));
      if (multiplier === null) {
        throw new Error(`no live review bot '${payload.botRef.botId}' to price this execution`);
      }
      const { charged, refused } = await chargeUsage(deps.env.DB, {
        reviewId,
        executionToken,
        workspaceId: usageWorkspaceId,
        occurredAt: usageOccurredAt,
        month: usageMonth.month,
        level,
        multiplier,
        source: usageSource,
        botId: payload.botRef.botId,
        ...(authorization === null ? {} : { creditAuthorization: authorization }),
        // The binding, the settlement and the no-charge refusal are ONE decision:
        // a charge that no longer matches them writes no usage row at all. The
        // expected digest is THIS caller's measured configuration (the one the
        // admission was just decided on), never a fresh competitor read. A bare
        // pipeline call owns no handoff row and carries no durable decision, so
        // it is exempt exactly like every other handoff-backed guard.
        ...((await readAttemptHandoffByAttempt(deps.env.DB as unknown as D1Like, ref.attemptId)) === null
          ? {}
          : {
              decision: { attemptId: ref.attemptId, providerConfigDigest: providerConfig.digest },
            }),
      });
      if (!charged) {
        if (authorization !== null && refused !== undefined) {
          // A settlement that did not land is a FINANCIAL answer: it blocks here
          // instead of degrading to the RP-only "review continues" rule.
          throw refused === "insufficient-credits"
            ? new InsufficientCreditsError(`the workspace's Credits no longer cover this ${level} review`)
            : new BillingAuthorizationError(
                `the Credit charge was refused for this ${level} review (${refused})`,
                "review.config.unresolved",
              );
        }
        if (refused === "price-out-of-domain") {
          throw new Error(
            `charge refused: bot '${payload.botRef.botId}' prices this ${level} review outside the RP domain`,
          );
        }
        if (!(await hasUsageEventForExecutionToken(deps.env.DB, executionToken))) {
          const handoff = await readAttemptHandoffByAttempt(
            deps.env.DB as unknown as D1Like,
            ref.attemptId,
          );
          const decisionLost =
            handoff !== null &&
            (handoff.settledMs !== null ||
              (await readInputRefusal(deps.env.DB as unknown as D1Like, ref.attemptId)) !== null);
          if (decisionLost) {
            throw new Error("the attempt's input decision changed before its charge — retrying the prepare step");
          }
          throw new Error(QUOTA_PROFILES_EMPTY_ERROR);
        }
        deps.log.info(
          { ...fields, review_id: reviewId, workspace_id: usageWorkspaceId },
          "usage already charged for this execution token — nothing appended",
        );
        emitExecutionEvent(deps, attemptId, "workflow_usage_applied", {
          applied: false,
          reason: "already_charged",
        });
      }
      // The usage fact holds (this charge or a replay), so the reservation is
      // settled: `prepareAttempt`'s `finally` must not surrender it.
      if (authorization !== null) credit.consumed = true;
    } catch (err) {
      if (authorization !== null) {
        // Financial fail-closed: a refused or unproven SaaS debit ends the
        // attempt terminally. The hold is surrendered by `prepareAttempt`'s
        // `finally`, and nothing here may log a degraded usage row.
        throw err instanceof InsufficientCreditsError || err instanceof BillingAuthorizationError
          ? err
          : new BillingAuthorizationError(
              `the Credit charge could not be settled: ${err instanceof Error ? err.message : String(err)}`,
            );
      }
      const detail = err instanceof Error ? err.message : String(err);
      const applied: true | false | "unknown" = await hasUsageEventForExecutionToken(
        deps.env.DB,
        executionToken,
      ).catch(() => "unknown" as const);
      deps.log.warn(
        { ...fields, review_id: reviewId, workspace_id: usageWorkspaceId, usage_applied: applied },
        `usage_events row not written (review continues): ${detail}`,
      );
      emitExecutionEvent(
        deps,
        attemptId,
        "workflow_usage_applied",
        { applied, reason: "row_not_written" },
        { outcome: applied === true ? "ok" : applied === false ? "failed" : "unknown" },
      );
      try {
        await deps.failureStore.record({
          target_id: payload.targetId,
          installation_id: payload.installation_id,
          owner: payload.owner,
          repo: payload.repo,
          pr_number: payload.pr_number,
          head_sha: headSha,
          stage: "usage",
          code: "review.metering.unrecorded",
          trackId: attemptId,
          message: FAILURE_SUMMARIES["review.metering.unrecorded"],
          error: `usage_events row not written: ${detail} ${JSON.stringify({
            reviewId,
            workspaceId: usageWorkspaceId,
            executionToken,
            source: usageSource,
            applied,
          })}`,
        });
      } catch (recordErr) {
        const recordDetail = recordErr instanceof Error ? recordErr.message : String(recordErr);
        deps.log.warn(fields, `review_failures insert failed (usage failure, review continues): ${recordDetail}`);
        emitStoreFault(deps, attemptId, "review_failures", "write", recordDetail);
      }
    }
  }

  return {
    kind: "prepared",
    prepared: admission.prepared,
    ...(proxySnapshot === undefined ? {} : { llmProxy: proxySnapshot }),
  };
}

/**
 * The ONE owner of the "is this attempt's paid result durable?" probe and its
 * read-fault semantics, shared by the Workflow callback and `reviewAttempt`.
 *
 * An UNOBSERVABLE fence is UNKNOWN, exactly as the paid-entry ladder treats it:
 * the attempt may already own a paid result nobody can read, so a store fault
 * must never become an ordinary failure (which would write a failure row,
 * conclude the Check and stamp the claim on a review that was already paid).
 * `persistedAtMs: null` means "not durable — carry on"; a fault throws
 * `AttemptUnknownError`. A `persisted` result belongs to collect, a `payable`
 * row may still be paid once, and an `unpayable` row is terminal: never pay,
 * never resolve config.
 */
export type PaidFence =
  | { kind: "persisted"; persistedAtMs: number }
  | { kind: "payable" }
  | { kind: "unpayable"; code: FailureCode };

/**
 * The operator-facing code for a verdict that leaves this attempt permanently
 * unpayable. Three different histories share "cannot be paid again": one where
 * the paid step was SENT and its reply was lost, one where it ran and failed,
 * and one where nothing was ever charged and a fresh attempt is the answer.
 */
function unpayableCodeOf(kind: "never-claimed" | "never-paid" | "owned-by-cleanup" | "unrecognised" | "paid-unknown" | "paid-failed"): FailureCode {
  switch (kind) {
    case "paid-unknown":
      return "review.paid.reply_lost";
    case "paid-failed":
      return "review.container.lost_after_claim";
    case "never-claimed":
    case "never-paid":
    case "owned-by-cleanup":
    case "unrecognised":
      return "review.container.lost_before_paid";
  }
}

export async function readDurablePaid(deps: Pick<ProcessDeps, "env">, attemptId: string): Promise<PaidFence> {
  let verdict: ReturnType<typeof launchVerdict>;
  try {
    verdict = launchVerdict(await readReviewLaunch(deps.env.DB, attemptId));
  } catch (err) {
    if (err instanceof AttemptUnknownError) throw err;
    throw new AttemptUnknownError(
      `attempt ${attemptId}: the launch fence could not be read (${err instanceof Error ? err.message : String(err)}) — the paid outcome is unconfirmed`,
      "review.paid.reply_lost",
    );
  }
  switch (verdict.kind) {
    case "persisted":
      return { kind: "persisted", persistedAtMs: verdict.persistedAtMs };
    case "never-claimed":
      return { kind: "unpayable", code: unpayableCodeOf(verdict.kind) };
    case "never-paid":
      return { kind: "payable" };
    case "paid-failed":
    case "owned-by-cleanup":
    case "unrecognised":
      return { kind: "unpayable", code: unpayableCodeOf(verdict.kind) };
    case "paid-unknown":
      return { kind: "unpayable", code: unpayableCodeOf(verdict.kind) };
    default:
      return noLaunchState(verdict);
  }
}

export type RunnerLaunch = PaidLaunch;

function reviewSummaryOf(
  summaryOrPrepared: ReviewExecutionSummary | PreparedAttempt,
): { summary: ReviewExecutionSummary; preparedOnly: PreparedAttempt | null } {
  const preparedOnly = "recheckPresent" in summaryOrPrepared ? null : summaryOrPrepared;
  const summary: ReviewExecutionSummary =
    preparedOnly === null ? (summaryOrPrepared as ReviewExecutionSummary) : reviewExecutionSummaryOf(preparedOnly);
  return { summary, preparedOnly };
}

function runnerAnchorOf(summary: ReviewExecutionSummary) {
  return {
    kind: "allocated" as const,
    requestedBudgetMs: summary.runnerRequestedMs,
    effectiveBudgetMs: summary.runnerEffectiveMs,
    execDeadlineMs: summary.runnerDeadlineMs,
    limitedBy: summary.runnerLimitedBy,
  };
}

function legacyInputOf(preparedOnly: PreparedAttempt | null) {
  return preparedOnly === null
    ? {}
    : {
        legacy: {
          recheckInput: preparedOnly.recheckInput,
          recheckAssignmentMaxBytes: preparedOnly.recheckAssignmentMaxBytes,
          prContext: preparedOnly.prContext,
          priorFindings: preparedOnly.priorFindings,
          reviewPolicy: preparedOnly.reviewPolicy,
          ...(preparedOnly.prChangedPaths === undefined ? {} : { prChangedPaths: preparedOnly.prChangedPaths }),
          ...(preparedOnly.ciStatus === undefined ? {} : { ciStatus: preparedOnly.ciStatus }),
          seats: preparedOnly.seatSelection?.seats,
          ...(preparedOnly.captureFailed || preparedOnly.pendingApplyFailed ? { contextIncomplete: true } : {}),
        },
      };
}

function classifyReviewFailure(
  ref: AttemptRef,
  summary: ReviewExecutionSummary,
  progress: ReviewAttemptProgress,
  err: unknown,
): ReviewOutcome {
  const failure = phaseFailureRecord(
    {
      phase: "review",
      stage: progress.failureStage,
      headSha: summary.headSha,
      runnerReturned: progress.runnerReturned,
      ...(progress.lastStage === undefined ? {} : { lastStage: progress.lastStage }),
      tier: ref.level,
      budgetMs: summary.runnerEffectiveMs,
      limitedBy: summary.runnerLimitedBy,
      changedLines: summary.observedChangedLines,
      sendAttemptPublicationId: null,
    },
    err,
  );
  if (failure === null) {
    throw new PhaseTransientError(
      {
        stage: progress.failureStage,
        headSha: summary.headSha,
        runnerReturned: progress.runnerReturned,
        sendAttemptPublicationId: null,
        rateLimited: classifyGithubRateLimit(err),
        ...(progress.lastStage === undefined ? {} : { lastStage: progress.lastStage }),
      },
      err,
    );
  }
  return { kind: "failed", failure };
}

export async function launchReviewAttempt(
  deps: ProcessDeps,
  ref: AttemptRef,
  summaryOrPrepared: ReviewExecutionSummary | PreparedAttempt,
  artifact?: ArtifactRef,
  llmProxy?: { enabled: boolean; policy: LlmProxyPolicy; plan?: FallbackPlan },
): Promise<ReviewOutcome | RunnerLaunch> {
  const { payload, attemptId, level } = ref;
  const reviewId = reviewIdForPayload(payload);
  const deploymentMode: "saas" | "self-hosted" =
    deps.env.DEPLOYMENT_MODE === "saas" ? "saas" : "self-hosted";
  const segmentBilling = llmProxy?.enabled === true && llmProxy?.plan !== undefined;
  const { summary, preparedOnly } = reviewSummaryOf(summaryOrPrepared);
  const admission = await readInputAdmission(deps.env.DB as unknown as D1Like, attemptId);
  const artifactRef: ArtifactRef =
    artifact ??
    (admission === null
      ? { attemptId, headSha: summary.headSha, bytes: 0, digest: "" }
      : { attemptId, headSha: admission.headSha, bytes: admission.bytes, digest: admission.digest });
  // A callback replayed after this attempt's paid result became durable owns
  // nothing here: the credentials the model saw are sealed on the row, and a
  // set derived from today's config would be a DIFFERENT one. Return the row's
  // state before minting a token, resolving a config or caching anything.
  const fence = await readDurablePaid(deps, attemptId);
  if (fence.kind === "persisted") return { state: "persisted", persistedAtMs: fence.persistedAtMs };
  if (fence.kind === "unpayable") {
    // Nothing may be paid or collected from this row, and today's config must not
    // be consulted to say so (a broken config would turn an unpayable replay into
    // an ordinary failure).
    throw new AttemptUnknownError(
      `attempt ${attemptId}: the launch row records a non-payable outcome — no paid step may be taken`,
      fence.code,
    );
  }
  if (llmProxy?.plan !== undefined) {
    const revalidated = await revalidateFallbackPlanDigest({
      db: deps.env.DB as unknown as D1Like,
      encryptionKey: deps.env.DASHBOARD_ENCRYPTION_KEY,
      plan: llmProxy.plan,
    });
    if (!revalidated.ok) {
      throw new ConfigUnresolvedError(
        `attempt ${attemptId}: the admitted multi-bot fallback chain changed (${revalidated.reason}) — nothing was launched`,
      );
    }
  }
  const runner = requireRunnerConfig(deps, payload);
  // The provider configuration is part of the ADMITTED decision: a replay that
  // resolves a different one (or one that no longer fits beside the admitted
  // artifact) must not take a new paid step. The typed refusal classifies as
  // `review.input.oversized`, so the settlement states it cost nothing.
  const admittedDecision = await readInputAdmission(deps.env.DB as unknown as D1Like, attemptId);
  let launchDecision: string | undefined;
  if (admittedDecision !== null) {
    const providerConfig = await measureProviderConfig(
      runner.modelOverrides,
      runner.customProviders,
      llmProxy?.plan,
    );
    const binding = configBindingState(admittedDecision, providerConfig);
    // The decision is resolved on the CHARGE, not on the binding: a cached
    // prepare replay with the ORIGINAL configuration is just as uncharged as one
    // with a changed configuration.
    if (await chargeEvidenceForReview(deps, attemptId, toBaseFields(ref.payload))) {
      // After payment the decision is frozen: an admission without a REAL digest
      // never proves which configuration was billed, and nothing may rebind it.
      const boundDigest = admittedDecision.providerConfigDigest;
      const proofsMatch =
        boundDigest !== undefined &&
        boundDigest === providerConfig.digest &&
        admittedDecision.providerConfigBytes === providerConfig.bytes;
      if (binding !== "ok" || !proofsMatch) {
        throw new WorkflowInputConfigChangedError(admittedDecision.headSha);
      }
      launchDecision = providerConfig.digest;
    } else {
      launchDecision = await resolveUnchargedDecision(
        deps,
        ref,
        admittedDecision,
        providerConfig,
        binding,
        level,
        admittedDecision.headSha,
        ref.usageWorkspaceId,
        segmentBilling,
      );
    }
  }
  const progress = beginProgress();
  const sandbox = await reviewAttemptSandbox(deps, attemptId, { attemptId, progress });
  const token =
    deps.credentials.get(attemptId) ??
    (await mintSandboxReadToken({ payload, commenter: requireCommenter(deps, payload) }));
  const fields = attemptFields(payload, level, attemptId, summary.headSha, summary.budget);
  try {
    const launched = await launchReviewRunner({
      deps,
      sandbox,
      token,
      level,
      appCfg: runner.appCfg,
      fields,
      botId: payload.botRef.botId,
      modelOverrides: runner.modelOverrides,
      customProviders: runner.customProviders,
      ...(launchDecision === undefined
        ? {}
        : { decision: { providerConfigDigest: launchDecision } }),
      summary,
      artifact: artifactRef,
      ...legacyInputOf(preparedOnly),
      ...(llmProxy === undefined ? {} : { llmProxy }),
      reviewId,
      deploymentMode,
      ...(llmProxy?.plan === undefined
        ? {}
        : { fallback: { plan: llmProxy.plan, reviewId, deploymentMode } }),
      runnerAnchor: runnerAnchorOf(summary),
      progress,
      attemptId,
      targetId: payload.targetId,
      usageWorkspaceId: ref.usageWorkspaceId,
    });
    if (!("kind" in launched)) return readPersistedLaunch(deps, attemptId);
    return launched;
  } catch (err) {
    return classifyReviewFailure(ref, summary, progress, err);
  }
}

export async function settleReviewAttempt(
  deps: ProcessDeps,
  ref: AttemptRef,
  summaryOrPrepared: ReviewExecutionSummary | PreparedAttempt,
  artifact: ArtifactRef | undefined,
  launch: RunnerLaunch,
  read?: MarkedRun | "absent",
): Promise<ReviewOutcome> {
  const { payload, attemptId, level } = ref;
  const { summary, preparedOnly } = reviewSummaryOf(summaryOrPrepared);
  const admission = await readInputAdmission(deps.env.DB as unknown as D1Like, attemptId);
  const artifactRef: ArtifactRef =
    artifact ??
    (admission === null
      ? { attemptId, headSha: summary.headSha, bytes: 0, digest: "" }
      : { attemptId, headSha: admission.headSha, bytes: admission.bytes, digest: admission.digest });
  const progress = beginProgress();
  const sandbox = await reviewAttemptSandbox(deps, attemptId, { attemptId, progress });
  const fields = attemptFields(payload, level, attemptId, summary.headSha, summary.budget);
  const taken =
    read ??
    (await sandbox
      .takeRun?.(attemptMarker(attemptId), attemptId)
      .catch(() => ({ kind: "absent" as const }))) ?? { kind: "absent" as const };
  const readValue: MarkedRun | "absent" =
    taken === "absent" || taken.kind === "absent" ? "absent" : taken;
  try {
    await settleReviewRunner({
      deps,
      sandbox,
      token: "",
      level,
      appCfg: { keys: {}, modelChain: null },
      fields,
      modelOverrides: undefined,
      customProviders: undefined,
      summary,
      artifact: artifactRef,
      ...legacyInputOf(preparedOnly),
      runnerAnchor: runnerAnchorOf(summary),
      progress,
      attemptId,
      targetId: payload.targetId,
      usageWorkspaceId: ref.usageWorkspaceId,
      launch,
      read: readValue,
    });
  } catch (err) {
    return classifyReviewFailure(ref, summary, progress, err);
  }
  return readPersistedLaunch(deps, attemptId);
}

export async function reviewAttempt(
  deps: ProcessDeps,
  ref: AttemptRef,
  summaryOrPrepared: ReviewExecutionSummary | PreparedAttempt,
  artifact?: ArtifactRef,
  llmProxy?: { enabled: boolean; policy: LlmProxyPolicy; plan?: FallbackPlan },
): Promise<ReviewOutcome> {
  const { payload, attemptId, level } = ref;
  const reviewId = reviewIdForPayload(payload);
  const deploymentMode: "saas" | "self-hosted" =
    deps.env.DEPLOYMENT_MODE === "saas" ? "saas" : "self-hosted";
  const segmentBilling = llmProxy?.enabled === true && llmProxy?.plan !== undefined;
  const preparedOnly = "recheckPresent" in summaryOrPrepared ? null : summaryOrPrepared;
  const summary: ReviewExecutionSummary =
    preparedOnly === null ? (summaryOrPrepared as ReviewExecutionSummary) : reviewExecutionSummaryOf(preparedOnly);
  const admission = await readInputAdmission(deps.env.DB as unknown as D1Like, attemptId);
  const artifactRef: ArtifactRef =
    artifact ??
    (admission === null
      ? { attemptId, headSha: summary.headSha, bytes: 0, digest: "" }
      : { attemptId, headSha: admission.headSha, bytes: admission.bytes, digest: admission.digest });
  // A callback replayed after this attempt's paid result became durable owns
  // nothing here: the credentials the model saw are sealed on the row, and a
  // set derived from today's config would be a DIFFERENT one. Return the row's
  // state before minting a token, resolving a config or caching anything.
  const fence = await readDurablePaid(deps, attemptId);
  if (fence.kind === "persisted") return { state: "persisted", persistedAtMs: fence.persistedAtMs };
  if (fence.kind === "unpayable") {
    // Nothing may be paid or collected from this row, and today's config must not
    // be consulted to say so (a broken config would turn an unpayable replay into
    // an ordinary failure).
    throw new AttemptUnknownError(
      `attempt ${attemptId}: the launch row records a non-payable outcome — no paid step may be taken`,
      fence.code,
    );
  }
  if (llmProxy?.plan !== undefined) {
    const revalidated = await revalidateFallbackPlanDigest({
      db: deps.env.DB as unknown as D1Like,
      encryptionKey: deps.env.DASHBOARD_ENCRYPTION_KEY,
      plan: llmProxy.plan,
    });
    if (!revalidated.ok) {
      throw new ConfigUnresolvedError(
        `attempt ${attemptId}: the admitted multi-bot fallback chain changed (${revalidated.reason}) — nothing was launched`,
      );
    }
  }
  const runner = requireRunnerConfig(deps, payload);
  // The provider configuration is part of the ADMITTED decision: a replay that
  // resolves a different one (or one that no longer fits beside the admitted
  // artifact) must not take a new paid step. The typed refusal classifies as
  // `review.input.oversized`, so the settlement states it cost nothing.
  const admittedDecision = await readInputAdmission(deps.env.DB as unknown as D1Like, attemptId);
  let launchDecision: string | undefined;
  if (admittedDecision !== null) {
    const providerConfig = await measureProviderConfig(
      runner.modelOverrides,
      runner.customProviders,
      llmProxy?.plan,
    );
    const binding = configBindingState(admittedDecision, providerConfig);
    // The decision is resolved on the CHARGE, not on the binding: a cached
    // prepare replay with the ORIGINAL configuration is just as uncharged as one
    // with a changed configuration.
    if (await chargeEvidenceForReview(deps, attemptId, toBaseFields(ref.payload))) {
      // After payment the decision is frozen: an admission without a REAL digest
      // never proves which configuration was billed, and nothing may rebind it.
      const boundDigest = admittedDecision.providerConfigDigest;
      const proofsMatch =
        boundDigest !== undefined &&
        boundDigest === providerConfig.digest &&
        admittedDecision.providerConfigBytes === providerConfig.bytes;
      if (binding !== "ok" || !proofsMatch) {
        throw new WorkflowInputConfigChangedError(admittedDecision.headSha);
      }
      launchDecision = providerConfig.digest;
    } else {
      launchDecision = await resolveUnchargedDecision(
        deps,
        ref,
        admittedDecision,
        providerConfig,
        binding,
        level,
        admittedDecision.headSha,
        ref.usageWorkspaceId,
        segmentBilling,
      );
    }
  }
  const progress = beginProgress();
  const sandbox = await reviewAttemptSandbox(deps, attemptId, { attemptId, progress });
  const token =
    deps.credentials.get(attemptId) ??
    (await mintSandboxReadToken({ payload, commenter: requireCommenter(deps, payload) }));
  const fields = attemptFields(payload, level, attemptId, summary.headSha, summary.budget);
  try {
    await runReviewAttempt({
      deps,
      sandbox,
      token,
      level,
      appCfg: runner.appCfg,
      fields,
      botId: payload.botRef.botId,
      modelOverrides: runner.modelOverrides,
      customProviders: runner.customProviders,
      ...(launchDecision === undefined
        ? {}
        : { decision: { providerConfigDigest: launchDecision } }),
      summary,
      artifact: artifactRef,
      ...(preparedOnly === null
        ? {}
        : {
            legacy: {
              recheckInput: preparedOnly.recheckInput,
              recheckAssignmentMaxBytes: preparedOnly.recheckAssignmentMaxBytes,
              prContext: preparedOnly.prContext,
              priorFindings: preparedOnly.priorFindings,
              reviewPolicy: preparedOnly.reviewPolicy,
              ...(preparedOnly.prChangedPaths === undefined ? {} : { prChangedPaths: preparedOnly.prChangedPaths }),
              ...(preparedOnly.ciStatus === undefined ? {} : { ciStatus: preparedOnly.ciStatus }),
              seats: preparedOnly.seatSelection?.seats,
              ...(preparedOnly.captureFailed || preparedOnly.pendingApplyFailed ? { contextIncomplete: true } : {}),
            },
          }),
      runnerAnchor: {
        kind: "allocated",
        requestedBudgetMs: summary.runnerRequestedMs,
        effectiveBudgetMs: summary.runnerEffectiveMs,
        execDeadlineMs: summary.runnerDeadlineMs,
        limitedBy: summary.runnerLimitedBy,
      },
      progress,
      attemptId,
      targetId: payload.targetId,
      usageWorkspaceId: ref.usageWorkspaceId,
      reviewId,
      deploymentMode,
      ...(llmProxy === undefined ? {} : { llmProxy }),
      ...(llmProxy?.plan === undefined
        ? {}
        : { fallback: { plan: llmProxy.plan, reviewId, deploymentMode } }),
    });
  } catch (err) {
    return classifyReviewFailure(ref, summary, progress, err);
  }
  return readPersistedLaunch(deps, attemptId);
}

/**
 * Phase 3 — collect. Parses and validates the envelope, takes the degrade
 * path when the output is not a verdict, reconciles the recheck round, builds
 * the FINAL body and stages the complete private payload BEFORE any GitHub
 * mutation. Staging failure means no publication, no line comments and no
 * local result writes at all.
 */
export async function collectAttempt(
  deps: ProcessDeps,
  ref: AttemptRef,
  prepared: PreparedAttempt,
  options: { liveOwnership?: boolean; adoptionToken?: { owner: string; untilMs: number | null } } = {},
): Promise<CollectStep> {
  const progress = beginProgress();
  try {
    return await collectPhase(deps, ref, prepared, progress, options);
  } catch (err) {
    const failure = phaseFailureRecord(
      {
        phase: "collect",
        stage: progress.failureStage,
        headSha: prepared.headSha,
        runnerReturned: progress.runnerReturned,
        ...(progress.lastStage === undefined ? {} : { lastStage: progress.lastStage }),
        tier: ref.level,
        budgetMs: prepared.runnerEffectiveMs,
        limitedBy: prepared.runnerLimitedBy,
        changedLines: prepared.observedChangedLines,
        sendAttemptPublicationId: null,
      },
      err,
    );
    if (failure === null) {
      throw new PhaseTransientError(
        {
          stage: progress.failureStage,
          headSha: prepared.headSha,
          runnerReturned: progress.runnerReturned,
          sendAttemptPublicationId: null,
          rateLimited: classifyGithubRateLimit(err),
          ...(progress.lastStage === undefined ? {} : { lastStage: progress.lastStage }),
        },
        err,
      );
    }
    return { kind: "failed", failure };
  }
}

function modelTexts(
  output: ReviewOutput,
  report: ReviewAttemptExecution["report"],
  priorTitles: readonly string[],
): string[] {
  const texts: string[] = [];
  texts.push(...priorTitles);
  if (output.summary_md !== undefined) texts.push(output.summary_md);
  if (output.coverage_notes !== undefined) texts.push(...output.coverage_notes);
  if (output.truncated_scopes !== undefined) texts.push(...output.truncated_scopes);
  if (output.incomplete !== undefined) texts.push(output.incomplete.reason, ...output.incomplete.unscanned);
  if (output.tally !== undefined) {
    texts.push(output.tally.chatHeader);
    if (output.tally.incomplete !== undefined) {
      texts.push(output.tally.incomplete.reason, ...output.tally.incomplete.unscanned);
    }
  }
  for (const finding of output.findings) {
    texts.push(finding.title, finding.body);
    if (finding.fix !== undefined) texts.push(finding.fix);
    if (finding.category !== undefined) texts.push(finding.category);
    if (finding.file_path != null) texts.push(finding.file_path);
    if (finding.fingerprint_hint !== undefined) texts.push(finding.fingerprint_hint);
  }
  if (report !== null) {
    texts.push(report.overview, report.linkedIssueAc, report.verified, report.rejected, report.planToFix);
  }
  return texts.filter((text) => text !== "");
}

async function attemptGateSecrets(deps: ProcessDeps, ref: AttemptRef): Promise<string[] | null> {
  const sealed = await readGateSecretsEnvelope(deps.env.DB, ref.attemptId);
  if (sealed === null) return null;
  return openGateSecrets(deps.env.DASHBOARD_ENCRYPTION_KEY, ref.attemptId, sealed);
}

function credentialEchoRefusal(secrets: readonly string[] | null, texts: readonly string[]): Error | null {
  if (secrets === null) {
    return new Error("publish gate refused the review — this attempt predates the sealed credential set");
  }
  return texts.some((text) => carriesSecretForm(text, secrets))
    ? new Error("publish gate refused the review — the outgoing body carries a credential echo")
    : null;
}

async function settleGateRefusal(
  deps: ProcessDeps,
  ref: AttemptRef,
  prepared: PreparedAttempt,
  refusal: Error,
): Promise<"settled" | "unknown"> {
  const deliveryKey = deliveryKeyOf(ref.payload);
  if ((await readAttemptHandoff(deps.env.DB, deliveryKey)) !== null) {
    await beginAttemptSettlement(deps.env.DB, deliveryKey, Date.now());
  }
  const settlement = await settleAttemptFailure(
    deps,
    ref,
    {
      class: "failure",
      phase: "collect",
      stage: "pipeline",
      headSha: prepared.headSha,
      runnerReturned: true,
      message: strippedMessage(refusal),
      sendAttemptPublicationId: null,
    },
    prepared,
    // The refusal IS the collect phase's conclusion: re-entering adoption here
    // would collect the same persisted row again.
    { adoptPersisted: false },
  );
  return settlement.kind === "unknown" ? "unknown" : "settled";
}

/** The handoff's own completion fact: a durable receipt, never a phase guess. */
async function readHandoffSettledMs(db: ProcessDeps["env"]["DB"], attemptId: string): Promise<number | null> {
  const row = await db
    .prepare(`SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?`)
    .bind(attemptId)
    .first<{ settled_ms: number | null }>();
  return row?.settled_ms ?? null;
}

/**
 * Finish a definitively rejected pre-send publication: conclude the Check on
 * the JOURNAL's identity, record the publication effect, and report what is
 * actually durable. The same helper serves the live publish phase and an
 * adoption replay that finds a `failed` journal with no settlement yet.
 */
async function finalizeRejectedPublication(
  deps: ProcessDeps,
  ref: AttemptRef,
  check: CheckSettlement | undefined,
  checkAttemptId: string | undefined,
  stagedId: string,
  publicationClosed: boolean,
): Promise<PublishDischarge> {
  if (publicationClosed) await check?.terminalize(stagedId, "pre-publication-failure");
  await settleAttemptPublication(deps, ref.attemptId, attemptFields(ref.payload, ref.level, ref.attemptId, null), publicationClosed ? ["publication"] : []);
  await releaseManualRerunClaimForPayload(deps.env.DB, ref.payload, "failed", deps.log);
  let journalFailed = false;
  try {
    journalFailed = (await readPublication(deps.env.DB, stagedId))?.phase === "failed";
  } catch {
    journalFailed = false;
  }
  if (!publicationClosed || !journalFailed) {
    return { discharged: false, owner: "publication-recovery", reason: "recovery-held" };
  }
  const settled = await readHandoffSettledMs(deps.env.DB, ref.attemptId);
  if (settled === null) {
    const proof = await readAttemptCheckProof(deps.env.DB, ref.attemptId);
    if (proof === "local-abandoned") {
      return { discharged: false, owner: "operator", reason: "recovery-held" };
    }
    if (checkAttemptId !== undefined) {
      const open = await deps.env.DB
        .prepare(`SELECT 1 AS present FROM review_checks WHERE id = ? AND terminal_ms IS NULL`)
        .bind(checkAttemptId)
        .first<{ present: number }>();
      if (open !== null) return { discharged: false, owner: "check-reconciler", reason: "check-owed" };
    }
    return { discharged: false, owner: "publication-recovery", reason: "recovery-held" };
  }
  if (checkAttemptId !== undefined) {
    const open = await deps.env.DB
      .prepare(`SELECT 1 AS present FROM review_checks WHERE id = ? AND terminal_ms IS NULL`)
      .bind(checkAttemptId)
      .first<{ present: number }>();
    if (open !== null) return { discharged: false, owner: "check-reconciler", reason: "check-owed" };
  }
  return { discharged: true };
}

/** Whether one journal row is THIS attempt's own staged publication. */
async function publicationBelongsToAttempt(
  db: ProcessDeps["env"]["DB"],
  publicationId: string,
  attemptId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT COALESCE(
         json_extract(payload_json, '$.admittedAttemptId'),
         json_extract(payload_json, '$.attemptId')
       ) AS owner FROM review_publications WHERE id = ?`,
    )
    .bind(publicationId)
    .first<{ owner: string | null }>();
  return row?.owner === attemptId;
}

/**
 * A terminal (failed/superseded) foreign journal cannot publish this attempt:
 * no automatic recovery lane selects it, so the attempt settles terminally
 * (failure row, Check conclusion, handoff settlement, teardown) instead of
 * remaining recovery-held with a stranded handoff.
 */
function terminalJournalFailure(headSha: string, id: string, phase: string): PhaseFailure {
  return {
    class: "failure",
    phase: "collect",
    stage: "pipeline",
    headSha,
    runnerReturned: true,
    message: `publication journal conflict (existing row ${id}, phase ${phase}) — the existing journal is terminal, so no publication can be staged for this head; settling the attempt as failed`,
    sendAttemptPublicationId: null,
    code: "review.internal.unclassified",
  };
}

/**
 * Resolve the static GitHub review-comment rerun badge for one publication.
 *
 * Omits the badge when no public origin is configured, when the target cannot
 * be read, or when the workspace suppresses public-repo badges and repository
 * privacy is not proven private (`repo_private = 1`, fail-closed). Reads D1
 * only — zero GitHub API calls.
 */
export async function resolveRerunBadge(
  deps: ProcessDeps,
  payload: ReviewJobPayload,
): Promise<RerunBadge | null> {
  try {
    let mode: DeploymentMode;
    try {
      mode = deploymentModeOf(deps.env.DEPLOYMENT_MODE);
    } catch {
      mode = "self-hosted";
    }
    const publicOrigin = await readPublicOrigin(deps.env.DB, mode);
    if (publicOrigin === null) return null;
    const target = await deps.targets.getForExecution(payload.targetId);
    if (target === null) return null;
    const { suppressPublicRepoBadge } = await readWorkspaceRerunBadgeSettings(
      deps.env.DB,
      target.workspace_id,
    );
    if (suppressPublicRepoBadge) {
      const row = await deps.env.DB.prepare(
        `SELECT repo_private FROM pull_requests
          WHERE target_id = ? AND owner = ? COLLATE NOCASE AND repo = ? COLLATE NOCASE AND pr_number = ?`,
      )
        .bind(payload.targetId, payload.owner, payload.repo, payload.pr_number)
        .first<{ repo_private: number | null }>();
      if (row?.repo_private !== 1) return null;
    }
    return {
      publicOrigin,
      workspaceRef: target.workspace_id,
      targetId: payload.targetId,
      owner: payload.owner,
      repo: payload.repo,
      prNumber: payload.pr_number,
    };
  } catch {
    return null;
  }
}

async function collectPhase(
  deps: ProcessDeps,
  ref: AttemptRef,
  prepared: PreparedAttempt,
  progress: ReviewAttemptProgress,
  options: { liveOwnership?: boolean; adoptionToken?: { owner: string; untilMs: number | null } } = {},
): Promise<CollectStep> {
  const { payload, attemptId, level, roundStartedAt } = ref;
  // One host enters collection for one attempt. A scheduled adoption host that
  // already owns the lane blocks this one: handing off publishes nothing and
  // concludes nothing, which is what keeps a proof-less Check impossible.
  // Only the LIVE host gates itself here. A scheduled adoption host already
  // claimed the fence for this due instant, so it proceeds as the holder.
  const liveOwner = attemptId;
  const acquired =
    options.liveOwnership === false
      ? true
      : await acquireAdoptionFence(deps.env.DB, {
          attemptId,
          owner: liveOwner,
          untilMs: ref.deadlineMs,
          nowMs: Date.now(),
        });
  if (!acquired) {
    deps.log.warn(
      attemptFields(payload, level, attemptId, prepared.headSha),
      "another host owns this attempt's adoption right now — collection hands off without publishing or concluding",
    );
    // OWED, not ok: the scheduled adoption/publication owner must still finish.
    return {
      kind: "settled",
      outcome: { kind: "unknown" },
      discharge: { discharged: false, owner: "adoption-lane", reason: "recovery-held" },
    };
  }
  const commenter = requireCommenter(deps, payload);
  const check = await settlementFor(deps, ref, prepared.headSha);
  const {
    headSha,
    targets,
    totalOpen,
    captureFailed,
    pendingApplyFailed,
    sinceSha,
    diffText,
    lineCommentDiffPrefix,
    discussion,
    askedDiscussion,
    recheckInput,
  } = prepared;
  const fields = attemptFields(payload, level, attemptId, headSha, prepared.budget);
  const lifecycleScope: Scope = {
    appId: payload.botRef.appId,
    installationId: payload.installation_id,
    owner: payload.owner,
    repo: payload.repo,
    prNumber: payload.pr_number,
  };
  const key: IdempotencyKey = {
    installation_id: payload.installation_id,
    owner: payload.owner,
    repo: payload.repo,
    pr_number: payload.pr_number,
    head_sha: headSha,
  };
  const catalogExcluded: ReadonlySet<string> = new Set(prepared.catalogExcluded);
  const catalogBudgetExcluded: ReadonlySet<string> = new Set(prepared.catalogBudgetExcluded);
  const budgetExcluded = new Set(prepared.budgetExcluded);
  const execution = await readPaidExecution(deps, attemptId);
  const gateSecrets = await attemptGateSecrets(deps, ref);
  progress.secretValues = gateSecrets ?? [];
  const { run, recheck, report, appliedProvider } = execution;
  const recheckDoc = recheck?.doc ?? null;
  const rejectedRowIds = recheck?.rejected ?? new Set<string>();
  const anonymousRejectedRows = recheck?.anonymousRejectedRows ?? 0;
  // The stale-context flag belongs to the ROUND, not to one parse outcome: the
  // degraded refusal path accounts the same round.
  const staleContext = pendingApplyFailed || captureFailed;
  const accountRecheckRound = async (
    findings: readonly ReviewFinding[],
    required: boolean,
  ): Promise<ReturnType<typeof reconcileRecheckRound>> => {
    const reconciled = reconcileRecheckRound({
      targets,
      doc: recheckDoc,
      status: recheck?.status ?? null,
      discussion: askedDiscussion,
      findings,
      staleContext,
      catalogExcluded,
      catalogBudgetExcluded,
      budgetExcluded,
      rejectedRowIds,
      anonymousRejectedRows,
    });
    if (targets.length === 0) return reconciled;
    const status = recheck?.status ?? null;
    const recheckOutcome = status?.outcome ?? "absent";
    const roundCancelled = recheckOutcome === "skipped" && status?.reason === "aborted";
    const docFailure = recheck?.docFailure ?? null;
    // The seat's `reason`/`error` are MODEL text: a credential can ride them in a
    // form only the exact set recognizes. They are emitted only when that set is
    // available — every form of it removed — and withheld entirely when it is not
    // (the round is still accounted by its counts). Nothing from the seat is
    // persisted without the set that can prove it clean.
    const seatText = (text: string): string | null =>
      progress.secretValues.length === 0
        ? null
        : redactLedgerText(redactSecrets(text), progress.secretValues);
    const detailSource =
      recheckDoc === null && docFailure !== null && recheckOutcome === "ok"
        ? `document ${docFailure}: ${recheckOutcome}: ${status?.reason ?? null}: ${status?.error ?? null}`
        : `${recheckOutcome}: ${status?.reason ?? null}: ${status?.error ?? null}`;
    const recheckDetail = (
      progress.secretValues.length === 0
        ? `${recheckOutcome}: status text withheld — the attempt carries no sealed credential set`
        : redactLedgerText(redactSecrets(detailSource), progress.secretValues)
    ).slice(0, RECHECK_STATUS_ERROR_MAX_CHARS);
    const shipped =
      recheckInput !== undefined && !roundCancelled && (recheckDoc === null || recheckOutcome === "failed");
    if (required) await markRefusalPending(deps.env.DB, attemptId, Date.now());
    const emitAttribution = (): void =>
      deps.log[recheckDoc === null && !roundCancelled ? "warn" : "info"](
        {
          ...fields,
          recheck_outcome: recheckOutcome,
          recheck_reason: status?.reason === null || status?.reason === undefined
            ? null
            : seatText(status.reason),
          recheck_error: status?.error === null || status?.error === undefined
            ? null
            : seatText(status.error),
          rejected: rejectedRowIds.size + reconciled.anonymousRejectedCount,
          rejected_unnamed_ignored: anonymousRejectedRows - reconciled.anonymousRejectedCount,
          assessed: reconciled.assessedCount,
        },
        recheckInput !== undefined
          ? recheckDoc === null
            ? roundCancelled
              ? "recheck round cancelled by the runner — no row was answered, no failure recorded"
              : "recheck output absent or failed validation — proceeding with selected rows conservatively unverifiable"
            : "recheck round accounted"
          : captureFailed
            ? "recheck round accounted — no input sent: lifecycle context capture failed, so no recheck could run"
            : "recheck round accounted — no input sent: no selected row was both catalog-provable and within the §7.3 size budget",
      );
    const accountDurably = async (clearAfterSettlement: boolean): Promise<void> => {
      await recordRecheckDuty(
        deps.env.DB,
        { attemptId, headSha, failureError: shipped ? recheckDetail : null, outcome: recheckOutcome },
        Date.now(),
      );
      if (shipped) {
        await deps.failureStore.record({
          id: `${attemptId}:recheck`,
          target_id: payload.targetId,
          installation_id: payload.installation_id,
          owner: payload.owner,
          repo: payload.repo,
          pr_number: payload.pr_number,
          head_sha: headSha,
          stage: "recheck",
          code: "review.recheck.unaccounted",
          trackId: attemptId,
          message: FAILURE_SUMMARIES["review.recheck.unaccounted"],
          error: recheckDetail,
        });
      }
      if (!(await readRecheckAttribution(deps.env.DB, attemptId))) {
        emitAttribution();
        await recordRecheckAttribution(deps.env.DB, attemptId, Date.now());
      }
      if (clearAfterSettlement) {
        await clearRecheckDuty(deps.env.DB, attemptId);
        if (required) await clearRefusalPending(deps.env.DB, attemptId);
      }
    };
    if (!required) {
      try {
        await accountDurably(false);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        deps.log.warn(fields, `recheck round accounting failed (continuing to publish): ${detail}`);
        emitStoreFault(deps, attemptId, "recheck_accounting", "mixed", detail, progress.secretValues);
      }
      return reconciled;
    }
    await accountDurably(false);
    return reconciled;
  };

  const parsed = parseReviewOutput(run.stdout);
  if (!parsed.ok) {
    const redactedError = redactExactSecrets(redactSecrets(parsed.error), progress.secretValues);
    const redactedStdout = redactExactSecrets(redactSecrets(run.stdout), progress.secretValues);
    const diagnostic =
      progress.secretValues.length === 0
        ? "parse diagnostic withheld — the attempt carries no sealed credential set"
        : redactLedgerText(redactSecrets(parsed.error), progress.secretValues);
    try {
      // Attempt+stage identity: the stdout is immutable, so a re-entered collect
      // must not append a second diagnostic for the same parse failure (F-008).
      await deps.failureStore.record({
        id: `${attemptId}:parse`,
        target_id: payload.targetId,
        installation_id: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        pr_number: payload.pr_number,
        head_sha: headSha,
        stage: "parse",
        code: "review.output.invalid",
        trackId: attemptId,
        message: FAILURE_SUMMARIES["review.output.invalid"],
        error: diagnostic,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.log.warn(fields, `review_failures insert failed (degrade continues): ${detail}`);
      emitStoreFault(deps, attemptId, "review_failures", "write", detail, progress.secretValues);
    }
    const degradedRefusal = credentialEchoRefusal(gateSecrets, [redactedStdout, redactedError]);
    if (degradedRefusal !== null) {
      await accountRecheckRound([], true);
      const outcome = await settleGateRefusal(deps, ref, prepared, degradedRefusal);
      return { kind: "settled", outcome: { kind: outcome === "unknown" ? "unknown" : "ok" } };
    }
    refusePublicationPastDeadline(ref.deadlineMs);
    const degradedCheckAttemptId = check?.handle?.attemptId ?? (await ownedCheckAttemptId(deps, ref.attemptId));
    const degradedOutcome = await publishDegradedPublication({
      db: deps.env.DB,
      adoptionToken: options.adoptionToken ?? { owner: attemptId, untilMs: ref.deadlineMs },
      commenter,
      scope: lifecycleScope,
      headSha,
      admittedAttemptId: ref.attemptId,
      ...(degradedCheckAttemptId === undefined ? {} : { checkAttemptId: degradedCheckAttemptId }),
      redactedError,
      redactedStdout,
      attemptId,
      notAfterMs: ref.deadlineMs,
    });
    if (degradedOutcome.phase === "settlement-owned") {
      // The settlement owns this attempt: no Check conclusion, no publication
      // effect, no `IDEM_DEGRADED` claim. Return BEFORE every write so recovery
      // remains the row's only owner and a later skip cannot treat this commit
      // as degraded. The target lease is released by publishDegradedPublication's
      // own `finally`.
      deps.log.warn(
        fields,
        "review degraded: the attempt's settlement already started — no Check conclusion, no publication effect, no degraded claim; the settlement lane owns the outcome",
      );
      emitExecutionEvent(
        deps,
        attemptId,
        "workflow_review_degraded",
        {
          reason: "settlement_started",
          diagnostic: null,
          phase: "settlement-owned",
          detail:
            "the attempt's settlement already started — the settlement lane owns the outcome",
        },
        { phase: "collect" },
      );
      return {
        kind: "settled",
        outcome: { kind: "degraded" },
        discharge: { discharged: false, owner: "incomplete-settlement", reason: "recovery-held" },
      };
    }
    if (degradedOutcome.phase === "failed") {
      if (degradedOutcome.foreignPublicationId !== undefined) {
        // The immutable journal wins, and it is the recovery lane's row: the
        // reason must stay on the live tail or the conflict is invisible.
        deps.log.warn(fields, degradedOutcome.reason);
        await recordForeignPublication(deps.env.DB, {
          attemptId: ref.attemptId,
          publicationId: degradedOutcome.foreignPublicationId,
          nowMs: Date.now(),
        });
        const foreign = await readPublication(deps.env.DB, degradedOutcome.foreignPublicationId).catch(() => null);
        if (foreign !== null && (foreign.phase === "failed" || foreign.phase === "superseded")) {
          return {
            kind: "failed",
            failure: terminalJournalFailure(headSha, foreign.id, foreign.phase),
          };
        }
        return {
          kind: "settled",
          outcome: { kind: "unknown" },
          discharge: { discharged: false, owner: "publication-recovery", reason: "recovery-held" },
        };
      }
      await check?.terminalize(null, "degraded-not-posted");
      await settleAttemptPublication(
        deps,
        attemptId,
        fields,
        degradedOutcome.publicationClosed ? ["publication"] : [],
      );
      await refundRecordedPlatformFault(deps, attemptId);
    } else {
      await check?.terminalize(degradedOutcome.publicationId, "publication-unknown");
      if (degradedOutcome.phase === "confirmed") {
        await noteOwedCheck(deps, ref, headSha, degradedCheckAttemptId, check === undefined);
        await settleAttemptPublication(deps, attemptId, fields, ["publication"]);
        try {
          await deps.failureStore.reclassify({
            id: `${attemptId}:parse`,
            code: "review.output.degraded_published",
            message: FAILURE_SUMMARIES["review.output.degraded_published"],
          });
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          deps.log.warn(fields, `degraded row reclassify failed (falling back to the non-refund message): ${detail}`);
          emitStoreFault(deps, attemptId, "review_failures", "write", detail, progress.secretValues);
          try {
            await reclassifyFailureStatement(deps.env.DB as unknown as D1Like, {
              id: `${attemptId}:parse`,
              code: "review.output.degraded_published",
              message: FAILURE_SUMMARIES["review.output.degraded_published"],
            }).run();
          } catch (fallbackErr) {
            const fallbackDetail = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
            // One store-fault record is kept for the failure-store reclassify
            // fault; a fallback refusal is logged here without emitting a
            // second record for the same write.
            deps.log.warn(
              fields,
              `degraded row fallback message update failed (the row keeps its pre-publish summary): ${fallbackDetail}`,
            );
          }
        }
      }
    }
    deps.log.warn(
      fields,
      `review degraded: output failed schema validation (${diagnostic}) — degraded publication ${degradedOutcome.phase}` +
        `${degradedOutcome.phase === "failed" ? ` (${degradedOutcome.reason})` : ""}; acked, no retry/DLQ`,
    );
    emitExecutionEvent(
      deps,
      attemptId,
      "workflow_review_degraded",
      {
        reason: "schema_invalid",
        diagnostic,
        phase: degradedOutcome.phase,
        detail: `degraded publication ${degradedOutcome.phase}`,
      },
      { phase: "collect" },
    );
    if (payload.head_sha) {
      // BEST-EFFORT narrowing, not a fence: KV has no compare-and-set, so
      // recovery can take the row after this read. A late `degraded` value is
      // safe because admission reads the delivery's abandonment for EVERY
      // non-`done` outcome and starts the replacement generation instead.
      let recoveryOwned = true;
      try {
        recoveryOwned = await isSettlementRecoveryOwned(deps.env.DB, attemptId);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        deps.log.warn(fields, `degraded-claim ownership read failed — skipping the KV claim: ${detail}`);
        emitStoreFault(deps, attemptId, "attempt_settlement", "read", detail, progress.secretValues);
      }
      if (!recoveryOwned) {
        try {
          await putAbandonClaim(
            deps.env.IDEMPOTENCY_KV,
            kvClaimKey(payload, payload.head_sha!),
            IDEM_DEGRADED,
            IDEMPOTENCY_SECONDS,
          );
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          deps.log.warn(fields, `degraded-claim KV write failed (the skip may still treat this commit as queued): ${detail}`);
          emitStoreFault(deps, attemptId, "idempotency_kv", "write", detail, progress.secretValues);
        }
      }
    }
    await releaseManualRerunClaimForPayload(
      deps.env.DB,
      payload,
      degradedOutcome.phase === "confirmed" ? "completed" : "failed",
      deps.log,
    );
    return { kind: "settled", outcome: { kind: "degraded" } };
  }

  const redacted = redactReviewOutputExact(redactReviewOutput(parsed.output), progress.secretValues);
  const seatCoverage = parsed.coverage;
  const suggestionsDropped: ReviewOutput = {
    ...redacted,
    findings: redacted.findings.map((finding) => {
      const { fix, ...rest } = finding;
      const droppedFix = fix === undefined ? undefined : dropRedactedSuggestions(fix);
      return {
        ...rest,
        body: dropRedactedSuggestions(finding.body),
        ...(droppedFix === undefined || droppedFix.trim() === "" || droppedFix === SUGGESTION_OMITTED
          ? {}
          : { fix: droppedFix }),
      };
    }),
  };
  const capped = capFindings(clampFindingSizes(suggestionsDropped));
  const output = capped.output;
  const publishRefusal = credentialEchoRefusal(
    gateSecrets,
    modelTexts(
      output,
      report,
      targets.map((target) => target.original.title),
    ),
  );
  const reconciled = await accountRecheckRound(output.findings, publishRefusal !== null);
  if (publishRefusal !== null) {
    const outcome = await settleGateRefusal(deps, ref, prepared, publishRefusal);
    if (outcome === "settled" && (await readAttemptSettledMs(deps.env.DB, ref.attemptId)) !== null) {
      await clearRecheckDuty(deps.env.DB, ref.attemptId);
      await clearRefusalPending(deps.env.DB, ref.attemptId);
    }
    return { kind: "settled", outcome: { kind: outcome === "unknown" ? "unknown" : "ok" } };
  }
  const contextCoverage: Coverage = staleContext
    ? "unavailable"
    : roundContextCoverage(discussion);
  const coverage = {
    totalOpen,
    selected: targets.length,
    assessed: reconciled.assessedCount,
    invalidOutput: reconciled.invalidOutputCount,
    omitted: reconciled.unansweredCount,
    capped: Math.max(0, totalOpen - targets.length),
    contextCoverage,
  };
  const queuedAssociations = new Set(reconciled.resolutions.map((r) => r.associationId));
  const closureRows: ClosureRow[] = targets.map((target) => {
    const outcome = reconciled.outcomeByRowId.get(target.rowId)!;
    return {
      title: target.original.title,
      disposition: outcome.disposition,
      reason: outcome.reason,
      evidenceKind: outcome.evidence?.kind ?? null,
      thread: target.associationIds.some((id) => queuedAssociations.has(id)) ? "not yet resolved" : "-",
    };
  });
  const plan: UpsertPlan = await commenter.planReviewUpsert({
    installationId: payload.installation_id,
    owner: payload.owner,
    repo: payload.repo,
    prNumber: payload.pr_number,
  });
  const round = plan.round;
  const publicationId = crypto.randomUUID();
  const publicationMarker = buildPublicationMarker({ publicationId, headSha, kind: "review" });
  const rerunBadge = await resolveRerunBadge(deps, payload);
  const gatePassed =
    prepared.gateFloor !== undefined && prepared.reviewGate !== undefined
      ? prepared.reviewGate === null
        ? false
        : evaluateReviewGate(prepared.reviewGate, {
            verdict: output.verdict,
            scorePct: output.tally?.scorePct ?? null,
            confidence: output.tally?.confidence ?? null,
          }).pass
      : undefined;
  const preparedBody = buildPreparedReviewBody({
    output,
    // A recovered result was capped before it crossed the step boundary, so the
    // count dropped THERE is added to the cap this path applied.
    omittedFindings: capped.omitted + (execution.omitted_findings ?? 0),
    round,
    headSha,
    publicationMarker,
    ...(sinceSha !== null ? { sinceSha } : {}),
    reportParts: { report, revalidated: buildRevalidatedSection(coverage, closureRows) },
    seatCoverage,
    pr: { owner: payload.owner, repo: payload.repo, prNumber: payload.pr_number },
    fixPrompt: { secretValues: progress.secretValues },
    rerunBadge,
    ...(prepared.gateFloor === undefined ? {} : { gateFloor: prepared.gateFloor }),
    ...(gatePassed === undefined ? {} : { gatePassed }),
  });
  const bodySha256 = await sha256Hex(preparedBody);

  const seenRowIdByFindingId = new Map<string, string>();
  if (output.findings.length > 0) {
    const findingIdPlaceholders = output.findings.map(() => "?").join(",");
    const findingIds = output.findings.map((f) => computeFindingFingerprint(f));
    const knownRows = await deps.env.DB
      .prepare(
        `SELECT id, finding_id FROM review_findings
         WHERE app_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ?
           AND finding_id IN (${findingIdPlaceholders})`,
      )
      .bind(
        lifecycleScope.appId,
        lifecycleScope.installationId,
        lifecycleScope.owner,
        lifecycleScope.repo,
        lifecycleScope.prNumber,
        ...findingIds,
      )
      .all<{ id: string; finding_id: string }>();
    for (const known of knownRows.results) seenRowIdByFindingId.set(known.finding_id, known.id);
  }
  const seen: LifecycleRound["seen"] = output.findings.map((finding) => {
    const findingId = computeFindingFingerprint(finding);
    let rowId = seenRowIdByFindingId.get(findingId);
    if (rowId === undefined) {
      rowId = crypto.randomUUID();
      seenRowIdByFindingId.set(findingId, rowId);
    }
    return { rowId, findingId, original: projectOriginalFinding(finding) };
  });

  const lineDiff = diffText !== "" ? diffText : lineCommentDiffPrefix;
  const qualifying = filterLineCommentFindings(
    output.findings,
    lineDiff === "" ? undefined : lineDiff,
  );
  const lineIntents: LineIntent[] = [];
  for (const { finding, lineStart } of qualifying) {
    const rowId = seenRowIdByFindingId.get(computeFindingFingerprint(finding));
    if (rowId === undefined) continue;
    const rangeDemoted =
      typeof finding.line_start === "number" &&
      finding.line_start < finding.line_end! &&
      !(typeof lineStart === "number" && lineStart >= 1 && lineStart < finding.line_end!);
    lineIntents.push(
      await buildLineIntent({
        findingRowId: rowId,
        publicationId,
        associationId: crypto.randomUUID(),
        scope: lifecycleScope,
        originalSha: headSha,
        round,
        path: finding.file_path!,
        line: finding.line_end!,
        lineStart,
        body: renderLineCommentText(
          rangeDemoted ? { ...finding, body: dropAllSuggestionFences(finding.body) } : finding,
        ),
      }),
    );
  }

  const lifecycleRound: LifecycleRound = {
    selectedRowIds: targets
      .filter((target) => !budgetExcluded.has(target.rowId))
      .map((target) => target.rowId),
    assessments: reconciled.assessments,
    seen,
    resolutions: reconciled.resolutions,
    coverage,
  };
  const payloadDoc: PublicationPayload = {
    version: 1,
    scope: lifecycleScope,
    headSha,
    kind: "review",
    round,
    targetCommentId: plan.action === "update" ? plan.commentId : null,
    body: preparedBody,
    bodySha256,
    attemptId,
    artifact: {
      kind: "review",
      key: idemKey(key),
      schema: "mstar.review/v1",
      payload: output,
      appId: payload.botRef.appId,
      targetId: payload.targetId,
      model: chainHeadSelector(prepared.modelChain),
      provider: appliedProvider,
      contextIncomplete: staleContext || partialSeatCoverageLine(seatCoverage) !== "",
      durationMs: Date.now() - roundStartedAt,
      ...(payload.rerun_request_id === undefined ? {} : { rerunRequestId: payload.rerun_request_id }),
    },
    lifecycle: lifecycleRound,
    lineIntents,
    admittedAttemptId: ref.attemptId,
    seatCoverage,
  };
  const staged = await stagePublication(deps.env.DB, {
    id: publicationId,
    payload: payloadDoc,
    nowMs: Date.now(),
    // The token from the caller: the live host (its attempt id + frozen
    // deadline, which is also what it acquired) or the scheduled host (its
    // claimed due instant). Omitting it means the LIVE identity, because this
    // phase is only reached by a live workflow or an adoption holder.
    adoptionToken: options.adoptionToken ?? { owner: attemptId, untilMs: ref.deadlineMs },
    // Only a manual rerun may supersede a prior applied publication for Round N+1.
    allowSupersedeApplied: payload.rerun_request_id !== undefined,
  });
  if (staged === null) {
    // The settlement lane already owns this attempt (its window closed and its
    // guarded promotion started). Staging now would mint a journal the lane's
    // own anti-join must never see; the paid result stays with the settlement's
    // failure record, and nothing here concludes the Check — the owner does.
    deps.log.warn(
      fields,
      "the attempt's settlement already started — the collected result was not staged; the settlement lane owns the outcome",
    );
    // Which refusal is it? (a) our own candidate id already exists, (b) a
    // foreign immutable journal owns the scope/head, or (c) the adoption fence
    // is somebody else's. Only (c) names that owner; (a)/(b) hand the journal to
    // publication recovery. NONE of them concludes a Check here.
    const fence = await readAdoptionFence(deps.env.DB, attemptId).catch(() => null);
    const token = options.adoptionToken ?? { owner: attemptId, untilMs: ref.deadlineMs };
    const tokenMismatch =
      fence !== null && (fence.owner !== token.owner || fence.untilMs !== token.untilMs);
    const journal = await findPublicationJournal(deps.env.DB, {
      scope: lifecycleScope,
      headSha,
      phases: [...PUBLICATION_HANDOFF_PHASES, "applied"],
    }).catch(() => null);
    // A stale token outranks a foreign journal: the row is the NEW owner's.
    const owner =
      tokenMismatch ? "adoption-lane" : journal !== null ? "publication-recovery" : "incomplete-settlement";
    emitPublicationRecorded(
      deps,
      attemptId,
      "overall",
      "not_staged",
      `nothing was staged: ${journal !== null ? "a journal owns this scope/head" : `the ${owner} owns the row`}`,
    );
    // Owning work remains: that owner finishes it. Carry the disposition so the
    // adoption boundary cannot mistake a handoff for a discharged collection.
    return {
      kind: "settled",
      outcome: { kind: "unknown" },
      discharge: { discharged: false, owner, reason: "recovery-held" },
    };
  }
  if (staged.id !== publicationId) {
    deps.log.warn(
      fields,
      `publication journal conflict (existing row ${staged.id}, phase ${staged.phase}) — the immutable payload wins; not sending a second publication`,
    );
    emitPublicationRecorded(
      deps,
      attemptId,
      "overall",
      "journal_conflict",
      `existing row ${staged.id} in phase ${staged.phase}`,
    );
    const ownedByThisAttempt = await publicationBelongsToAttempt(deps.env.DB, staged.id, attemptId);
    if (ownedByThisAttempt) {
      // The winner is THIS attempt's own journal — a concurrent host staged it.
      // JOIN it: publication/Check recovery owns whatever proof is still
      // missing, and a proof-less failure conclusion here would be a lie.
      deps.log.warn(
        fields,
        `the conflicting journal belongs to this attempt — handing it to publication recovery instead of concluding a failure`,
      );
      return {
        kind: "settled",
        outcome: { kind: "unknown" },
        discharge: { discharged: false, owner: "publication-recovery", reason: "recovery-held" },
      };
    }
    await recordForeignPublication(deps.env.DB, { attemptId: ref.attemptId, publicationId: staged.id, nowMs: Date.now() });
    if (staged.phase === "failed" || staged.phase === "superseded") {
      deps.log.warn(
        fields,
        `publication journal conflict (existing row ${staged.id}, phase ${staged.phase}) is terminal — settling the attempt as failed instead of holding it for recovery`,
      );
      return {
        kind: "failed",
        failure: terminalJournalFailure(headSha, staged.id, staged.phase),
      };
    }
    return {
      kind: "settled",
      outcome: { kind: "unknown" },
      discharge: { discharged: false, owner: "publication-recovery", reason: "recovery-held" },
    };
  }
  const stagedId = staged.id;
  return {
    kind: "collected",
    collected: { publicationId: stagedId },
  };
}

/**
 * Phase 4 — publish. Epoch-fenced claim, phase `sending`, the EXACT prepared
 * upsert, validated proof and the applied mark, then the intent-prepared line
 * comments and the resolution lane. No runner work: the paid result is already
 * durable before this phase starts.
 */
export async function publishAttempt(
  deps: ProcessDeps,
  ref: AttemptRef,
  publicationId: string,
): Promise<PublishResult | PhaseFailureStep> {
  const progress = beginProgress();
  const sent: { publicationId: string | null } = { publicationId: null };
  try {
    return await publishPhase(deps, ref, publicationId, sent);
  } catch (err) {
    const failure = phaseFailureRecord(
      {
        phase: "publish",
        stage: progress.failureStage,
        headSha: null,
        runnerReturned: progress.runnerReturned,
        ...(progress.lastStage === undefined ? {} : { lastStage: progress.lastStage }),
        tier: ref.level,
        budgetMs: 0,
        changedLines: null,
        sendAttemptPublicationId: sent.publicationId,
      },
      err,
    );
    if (failure === null) {
      throw new PhaseTransientError(
        {
          stage: progress.failureStage,
          headSha: null,
          runnerReturned: progress.runnerReturned,
          sendAttemptPublicationId: sent.publicationId,
          rateLimited: classifyGithubRateLimit(err),
          ...(progress.lastStage === undefined ? {} : { lastStage: progress.lastStage }),
        },
        err,
      );
    }
    return { kind: "failed", failure };
  }
}

async function discoverLineBatch(
  deps: ProcessDeps,
  commenter: ReviewCommenter,
  input: PostPreparedLineCommentsInput,
  fields: ConsumerLogFields,
  attemptId: string | null = null,
): Promise<void> {
  try {
    const recovered = await commenter.recoverLineComments(input);
    await captureLineComments(deps.env.DB, input.publicationId, recovered.reviewId, recovered.posted, Date.now());
    if (!recovered.captured) {
      deps.log.info(
        fields,
        "line-comment batch stays discovery-only — its dispatch intent is recorded, so no second send is permitted",
      );
      emitPublicationRecorded(
        deps,
        attemptId,
        "line_comments",
        "discovery_only",
        "the line-comment batch stays discovery-only",
      );
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(
      { ...fields, line_comments_fallback: true },
      `line-comment discovery failed (dispatch intent retained, no resend): ${detail}`,
    );
    emitPublicationRecorded(
      deps,
      attemptId,
      "line_comments",
      "line_fallback",
      `line-comment discovery failed: ${detail}`,
    );
  }
}

async function publishPhase(
  deps: ProcessDeps,
  ref: AttemptRef,
  publicationId: string,
  sentRecord: { publicationId: string | null },
): Promise<PublishResult> {
  const { payload, attemptId, level } = ref;
  const owed = (
    owner: Extract<PublishDischarge, { discharged: false }>["owner"],
    reason: Extract<PublishDischarge, { discharged: false }>["reason"],
  ): PublishResult => ({ outcome: { kind: "ok" }, discharge: { discharged: false, owner, reason } });
  const discharged = (): PublishResult => ({ outcome: { kind: "ok" }, discharge: { discharged: true } });
  const commenter = requireCommenter(deps, payload);
  const sandboxId = attemptSandboxId(attemptId);
  const publication = await readPublication(deps.env.DB, publicationId);
  if (publication === null) {
    throw new Error(`publication ${publicationId}: its staged journal row is gone — nothing may be sent`);
  }
  const stagedPayload = publication.payload;
  const lifecycleScope = stagedPayload.scope;
  const headSha = stagedPayload.headSha;
  const round = stagedPayload.round;
  const preparedBody = stagedPayload.body;
  const bodySha256 = stagedPayload.bodySha256;
  const lineIntents = stagedPayload.lineIntents;
  const resolutions: { associationId: string; verified: VerifiedResolution }[] =
    stagedPayload.lifecycle?.resolutions ?? [];
  const fields = attemptFields(payload, level, attemptId, headSha);
  const check = await settlementFor(deps, ref, headSha);
  const checkAttemptId = check?.handle?.attemptId ?? (await ownedCheckAttemptId(deps, ref.attemptId));
  const stagedId = publicationId;
  refusePublicationPastDeadline(ref.deadlineMs);
  const lease = await claimPublication(deps.env.DB, stagedId, `consumer:${sandboxId}`, Date.now(), "prepared");
  if (lease === null) {
    deps.log.warn(
      fields,
      `publication is no longer dispatchable from this phase (read ${publication.phase}) — nothing sent, handing it to recovery/discovery`,
    );
    emitPublicationRecorded(
      deps,
      attemptId,
      "overall",
      "not_dispatchable",
      `publication read ${publication.phase}`,
    );
    await check?.terminalize(stagedId, "publication-unknown");
    return owed("publication-recovery", "not-dispatchable");
  }
  sentRecord.publicationId = stagedId;
  let sent: { commentId: number };
  try {
    sent = await commenter.postPreparedReview({
      installationId: payload.installation_id,
      owner: payload.owner,
      repo: payload.repo,
      prNumber: payload.pr_number,
      headSha,
      round,
      targetCommentId: stagedPayload.targetCommentId,
      body: preparedBody,
      publicationId: stagedId,
      notAfterMs: ref.deadlineMs,
      journalClaim: lease,
      ...(checkAttemptId === undefined ? {} : { attemptId: checkAttemptId }),
    });
  } catch (err) {
    // Record what the dispatch proved BEFORE any row transition (§7.7 step 8):
    // a typed pre-send stop is zero-dispatch, a received response is completed,
    // and everything else may already have landed. A later absence certificate
    // can only be built from this durable fact.
    const refusal = (message: string) =>
      recordPublicationDispatch(deps.env.DB, stagedId, lease, {
        state: "zero-dispatch",
        evidence: `zero dispatch observed: ${message}`,
      });
    if (err instanceof PublicationDeadlineSpent) {
      await refusal(err.message);
      throw new RoundBudgetSpent(`round budget spent: ${err.message}`, "runner");
    }
    if (err instanceof PublicationAuthorityUnavailable) {
      await refusal(err.message);
      try {
        await releaseUnspentPublicationClaim(deps.env.DB, stagedId, lease, Date.now());
      } catch (releaseErr) {
        const detail = releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
        deps.log.warn(fields, `unspent publication claim could not be returned: ${detail}`);
        emitStoreFault(deps, attemptId, "publication_claim", "write", detail);
      }
      deps.log.warn(fields, `publication handed to the lane holding its action — ${err.message}`);
      emitPublicationRecorded(
        deps,
        attemptId,
        "overall",
        "handed_to_recovery",
        err.message,
      );
      await check?.terminalize(stagedId, "publication-unknown");
      return owed("publication-recovery", "recovery-held");
    }
    if (err instanceof PreparedSendRejected) {
      await refusal(err.message);
      let publicationClosed = false;
      try {
        publicationClosed = await markPublicationFailed(deps.env.DB, stagedId, lease, err.message, Date.now());
      } catch (markErr) {
        const detail = markErr instanceof Error ? markErr.message : String(markErr);
        deps.log.warn(fields, `failed-phase mark could not be persisted: ${detail}`);
        emitStoreFault(deps, attemptId, "publication_journal", "write", detail);
      }
      const discharge = await finalizeRejectedPublication(
        deps,
        ref,
        check,
        checkAttemptId,
        stagedId,
        publicationClosed,
      );
      return discharge.discharged ? discharged() : owed(discharge.owner, discharge.reason);
    }
    await recordPublicationDispatch(deps.env.DB, stagedId, lease, dispatchFactOfSendFailure(err));
    throw err;
  }
  await recordPublicationDispatch(deps.env.DB, stagedId, lease, {
    state: "completed",
    evidence: `HTTP response received (comment ${sent.commentId})`,
  });
  const proof = {
    publicationId: stagedId,
    scope: lifecycleScope,
    headSha,
    kind: "review" as const,
    round,
    commentId: sent.commentId,
    bodySha256,
    confirmedMs: Date.now(),
  };
  let proofOk = false;
  try {
    proofOk = await recordPublicationProof(deps.env.DB, stagedId, lease, proof);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(fields, `publication proof write threw: ${detail}`);
    emitStoreFault(deps, attemptId, "publication_proof", "write", detail);
  }
  if (!proofOk) {
    deps.log.warn(
      fields,
      "publication proof could not be persisted after the send — retaining staged/sending for read-only discovery; no local completion is claimed",
    );
    emitPublicationRecorded(
      deps,
      attemptId,
      "overall",
      "proof_unwritten",
      "publication proof could not be persisted after the send",
    );
    await check?.terminalize(stagedId, "publication-unknown");
    // The comment exists and its proof does not: read-only discovery owns the
    // completion, so this delivery acknowledged without settling anything.
    return owed("publication-recovery", "proof-owed");
  }
  try {
    await deps.env.IDEMPOTENCY_KV.put(kvClaimKey(payload, headSha), IDEM_DONE, {
      expirationTtl: IDEMPOTENCY_SECONDS,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(fields, `KV completion write failed: ${detail}`);
    emitStoreFault(deps, attemptId, "completion_kv", "write", detail);
  }

  let applied = false;
  try {
    const at = Date.now();
    const settlement = await settlementStatementIfDischarged(
      deps.env.DB,
      { attemptId, publicationId: stagedId, landed: ["publication"] },
      at,
    );
    applied = await applyPublishedLifecycle(deps.env.DB, stagedId, lease, at, undefined, () =>
      settlement === null ? [] : [settlement],
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(fields, `lifecycle apply threw after a confirmed publication: ${detail}`);
    emitPublicationRecorded(deps, attemptId, "overall", "apply_failed", detail);
  }
  if (!applied) {
    deps.log.warn(
      fields,
      "review published and confirmed but the lifecycle apply did not complete — publication stays confirmed for M8 recovery; acking to avoid a duplicate comment",
    );
    emitPublicationRecorded(
      deps,
      attemptId,
      "overall",
      "apply_pending",
      "the lifecycle apply did not complete",
    );
    await check?.terminalize(stagedId, "publication-unknown");
    return owed("publication-recovery", "apply-owed");
  }
  await releaseManualRerunClaimForPayload(deps.env.DB, payload, "completed", deps.log);

  if (lineIntents.length > 0) {
    const lineAttemptId = checkAttemptId;
    const lineInput = {
      installationId: payload.installation_id,
      owner: payload.owner,
      repo: payload.repo,
      prNumber: payload.pr_number,
      headSha,
      round,
      publicationId: stagedId,
      intents: lineIntents,
    };
    let lineLease: Lease | null = null;
    try {
      lineLease = await recordLineDispatchIntent(deps.env.DB, stagedId, `consumer-lines:${sandboxId}`, Date.now());
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.log.warn(
        { ...fields, line_comments_fallback: true },
        `line-comment dispatch intent could not be recorded (nothing sent, intents stay discoverable): ${detail}`,
      );
      emitPublicationRecorded(
        deps,
        attemptId,
        "line_comments",
        "line_fallback",
        `dispatch intent could not be recorded: ${detail}`,
      );
    }
    if (lineLease === null) {
      let pending = false;
      try {
        pending = (await readLineBatchState(deps.env.DB, stagedId)).pending;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        deps.log.warn(
          { ...fields, line_comments_fallback: true },
          `line-comment batch state unreadable (nothing sent, discovery owns it): ${detail}`,
        );
        emitPublicationRecorded(
          deps,
          attemptId,
          "line_comments",
          "discovery_only",
          `batch state unreadable: ${detail}`,
        );
      }
      if (pending) {
        deps.log.info(
          fields,
          "line-comment batch already dispatched or owned by another lane — discovery only, never a second send",
        );
        emitPublicationRecorded(
          deps,
          attemptId,
          "line_comments",
          "discovery_only",
          "already dispatched or owned by another lane",
        );
        await discoverLineBatch(deps, commenter, lineInput, fields, attemptId);
      }
    } else {
      let outcome: "sent" | "refused" | "unknown" = "unknown";
      let terminalRefusal = false;
      try {
        const postedLine = await commenter.postLineComments({
          ...lineInput,
          journalClaim: lineLease,
          ...(lineAttemptId === undefined ? {} : { attemptId: lineAttemptId }),
        });
        try {
          await captureLineComments(deps.env.DB, stagedId, postedLine.reviewId, postedLine.posted, Date.now());
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          deps.log.warn(fields, `line-comment id capture failed (intents stay discoverable): ${detail}`);
          emitStoreFault(deps, attemptId, "line_comment_ids", "write", detail);
        }
        outcome = "sent";
        if (!postedLine.captured || postedLine.ambiguous.length > 0) {
          deps.log.warn(
            { ...fields, line_comments_fallback: true },
            `line-comment capture incomplete (ambiguous: ${postedLine.ambiguous.join(", ") || "none"}) — never fabricated, discovery owns the rest`,
          );
          emitPublicationRecorded(
            deps,
            attemptId,
            "line_comments",
            "line_fallback",
            `capture incomplete (ambiguous: ${postedLine.ambiguous.join(", ") || "none"})`,
          );
        }
      } catch (err) {
        terminalRefusal = isDeterministicReviewValidationRejection(err);
        outcome = isLineCommentSendRefusal(err) ? "refused" : "unknown";
        const detail = err instanceof Error ? err.message : String(err);
        deps.log.warn(
          { ...fields, line_comments_fallback: true },
          `line comments failed — overall comment already published, continuing overall-only: ${detail}`,
        );
        emitPublicationRecorded(
          deps,
          attemptId,
          "line_comments",
          "line_fallback",
          `line comments failed: ${detail}`,
        );
      } finally {
        if (outcome !== "unknown") {
          try {
            await releaseLineDispatch(deps.env.DB, stagedId, lineLease, Date.now(), outcome === "sent");
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            deps.log.warn(
              { ...fields, line_comments_fallback: true },
              `line-comment dispatch release failed (the recorded intent stays for discovery): ${detail}`,
            );
            emitPublicationRecorded(
              deps,
              attemptId,
              "line_comments",
              "line_fallback",
              `dispatch release failed: ${detail}`,
            );
          }
        }
        if (terminalRefusal) {
          try {
            const captures = (await readLineBatchState(deps.env.DB, stagedId)).captures;
            const settled = await recordLineDiscoveryFailure(deps.env.DB, stagedId, "refused", captures, Date.now(), 1);
            if (settled !== null && settled.unresolvable) {
              deps.log.warn(
                { ...fields, line_comments_fallback: true },
                "line-comment batch deterministically refused (HTTP 422) — retired with reason=refused; no discovery pass or resend will follow",
              );
              emitPublicationRecorded(
                deps,
                attemptId,
                "line_comments",
                "rejected",
                "refused (HTTP 422 validation rejection); batch terminally retired",
              );
            }
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            deps.log.warn(
              { ...fields, line_comments_fallback: true },
              `line-comment batch retirement failed after HTTP 422 (the refusal outcome and dispatch release stand): ${detail}`,
            );
            emitPublicationRecorded(
              deps,
              attemptId,
              "line_comments",
              "line_fallback",
              `batch retirement failed: ${detail}`,
            );
          }
        }
      }
    }
  }

  if (resolutions.length > 0) {
    const MAX_D1_IN_CHUNK = 90;
    const uniqueAssocIds = [...new Set(resolutions.map((r) => r.associationId))];
    const intentById = new Map<string, string>();
    for (let offset = 0; offset < uniqueAssocIds.length; offset += MAX_D1_IN_CHUNK) {
      const chunk = uniqueAssocIds.slice(offset, offset + MAX_D1_IN_CHUNK);
      const assocPlaceholders = chunk.map(() => "?").join(",");
      const assocRows = await deps.env.DB
        .prepare(`SELECT id, intent_json FROM review_threads WHERE id IN (${assocPlaceholders})`)
        .bind(...chunk)
        .all<{ id: string; intent_json: string }>();
      for (const row of assocRows.results) intentById.set(row.id, row.intent_json);
    }
    let inlineResolveBudgetMs = INLINE_RESOLVE_BUDGET_MS;
    let inlineResolveAttempts = 0;
    for (const resolution of resolutions) {
      try {
        const enqueued = await deps.env.DB
          .prepare(
            `UPDATE review_threads
             SET verified_json = ?, resolution_state = 'pending', attempts = 0,
                 next_attempt_ms = NULL, last_error = NULL, updated_ms = ?
             WHERE id = ? AND superseded_by_publication_id IS NULL`,
          )
          .bind(JSON.stringify(resolution.verified), Date.now(), resolution.associationId)
          .run();
        if (enqueued.meta.changes === 0) continue;
        if (inlineResolveAttempts >= INLINE_RESOLVE_MAX_ENTRIES || inlineResolveBudgetMs <= 0) {
          deps.log.warn(
            fields,
            `inline resolution admission exhausted (${inlineResolveAttempts}/${INLINE_RESOLVE_MAX_ENTRIES} entries, ${inlineResolveBudgetMs}ms left) — association ${resolution.associationId} stays pending for scheduled recovery`,
          );
          emitPublicationRecorded(
            deps,
            attemptId,
            "inline_resolve",
            "resolve_deferred",
            `admission exhausted for ${resolution.associationId}`,
          );
          continue;
        }
        const intentJson = intentById.get(resolution.associationId);
        if (intentJson === undefined || commenter.discoverThread === undefined || commenter.resolveFindingThread === undefined) {
          deps.log.warn(
            fields,
            `resolution for association ${resolution.associationId} enqueued but discovery is unavailable — left pending for recovery`,
          );
          emitPublicationRecorded(
            deps,
            attemptId,
            "inline_resolve",
            "resolve_deferred",
            `discovery unavailable for ${resolution.associationId}`,
          );
          continue;
        }
        inlineResolveAttempts += 1;
        const entryDeadline = Date.now() + Math.min(INLINE_RESOLVE_ENTRY_MS, inlineResolveBudgetMs);
        const entryStartedMs = Date.now();
        const discovery = await commenter.discoverThread({
          scope: lifecycleScope,
          intent: JSON.parse(intentJson) as LineIntent,
          reviewId: null,
        });
        inlineResolveBudgetMs -= Date.now() - entryStartedMs;
        if (discovery.kind !== "found") {
          deps.log.warn(
            fields,
            `thread discovery for association ${resolution.associationId} returned ${discovery.kind} — verified resolve stays queued (never claims a foreign or ambiguous thread)`,
          );
          emitPublicationRecorded(
            deps,
            attemptId,
            "inline_resolve",
            "resolve_deferred",
            `discovery ${discovery.kind} for ${resolution.associationId}`,
          );
          continue;
        }
        if (Date.now() >= entryDeadline || inlineResolveBudgetMs <= 0) {
          deps.log.warn(
            fields,
            `inline resolve deadline passed before the mutation for association ${resolution.associationId} — left pending for scheduled recovery`,
          );
          emitPublicationRecorded(
            deps,
            attemptId,
            "inline_resolve",
            "resolve_deferred",
            `deadline passed for ${resolution.associationId}`,
          );
          continue;
        }
        const outcome = await commenter.resolveFindingThread({
          scope: lifecycleScope,
          associationId: resolution.associationId,
          verified: resolution.verified,
        });
        inlineResolveBudgetMs -= Date.now() - entryStartedMs;
        if (outcome.kind === "resolved") {
          deps.log.info(
            fields,
            `resolved association ${resolution.associationId} (thread ${outcome.threadId}${outcome.adopted ? ", adopted" : ""}${outcome.lateChange ? ", LATE CHANGE recorded" : ""})`,
          );
          emitPublicationRecorded(
            deps,
            attemptId,
            "inline_resolve",
            "resolve_done",
            `resolved ${resolution.associationId}`,
          );
        } else {
          const reason = outcome.kind === "needs-recheck" || outcome.kind === "retry" || outcome.kind === "abandoned" ? outcome.reason : "";
          deps.log.warn(
            fields,
            `resolve for association ${resolution.associationId} returned ${outcome.kind} (${reason}) — durable queue state owns the follow-up`,
          );
          emitPublicationRecorded(
            deps,
            attemptId,
            "inline_resolve",
            "resolve_failed",
            `${outcome.kind} for ${resolution.associationId}`,
          );
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        deps.log.warn(fields, `resolution attempt for ${resolution.associationId} failed (queued state intact): ${detail}`);
        emitPublicationRecorded(
          deps,
          attemptId,
          "inline_resolve",
          "resolve_failed",
          `resolution attempt for ${resolution.associationId} failed: ${detail}`,
        );
      }
    }
  }

  try {
    const mustPreserve = await hasUnprovenDegradedPublication(deps.env.DB, lifecycleScope);
    if (mustPreserve) {
      deps.log.warn(
        fields,
        "stale degraded comment cleanup skipped — an unconfirmed degraded publication still depends on its body as recovery evidence",
      );
      emitPublicationRecorded(
        deps,
        attemptId,
        "degraded_cleanup",
        "cleanup_skipped",
        "an unconfirmed degraded publication still depends on its body",
      );
    } else {
      const deleteOutcome = await commenter.deleteDegradedComment({
        appId: lifecycleScope.appId,
        installationId: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.pr_number,
        error: "",
        rawOutput: "",
      });
      if (deleteOutcome.deleted > 0 || deleteOutcome.skipped > 0 || deleteOutcome.errors.length > 0) {
        deps.log.warn(
          { ...fields, degraded_delete_deleted: deleteOutcome.deleted, degraded_delete_skipped: deleteOutcome.skipped },
          `stale degraded comment cleanup (review stands): deleted=${deleteOutcome.deleted}, skipped=${deleteOutcome.skipped}${
            deleteOutcome.errors.length > 0 ? `, errors=[${deleteOutcome.errors.join("; ")}]` : ""
          }`,
        );
        emitPublicationRecorded(
          deps,
          attemptId,
          "degraded_cleanup",
          deleteOutcome.errors.length > 0 ? "cleanup_failed" : "cleanup_done",
          `deleted=${deleteOutcome.deleted}, skipped=${deleteOutcome.skipped}, errors=${deleteOutcome.errors.length}`,
        );
      }
      const rateLimitKinds = [
        { kind: "primary", prefix: GITHUB_PRIMARY_RATE_LIMIT_PREFIX, count: deleteOutcome.rateLimited.primary },
        { kind: "secondary", prefix: GITHUB_RATE_LIMIT_PREFIX, count: deleteOutcome.rateLimited.secondary },
      ] as const;
      for (const { kind, prefix, count } of rateLimitKinds) {
        if (count === 0) continue;
        try {
          await deps.failureStore.record({
            target_id: payload.targetId,
            installation_id: payload.installation_id,
            owner: payload.owner,
            repo: payload.repo,
            pr_number: payload.pr_number,
            head_sha: headSha,
            stage: "rate-limit",
            code: "review.github.cleanup_limited",
            trackId: attemptId,
            message: FAILURE_SUMMARIES["review.github.cleanup_limited"],
            error: `${prefix}${count} stale degraded comment deletion(s) rejected by the GitHub ${kind} rate limit — the review stands`,
          });
        } catch (recordErr) {
          const recordDetail = recordErr instanceof Error ? recordErr.message : String(recordErr);
          deps.log.warn(fields, `review_failures insert failed (degraded cleanup continues): ${recordDetail}`);
          emitStoreFault(deps, attemptId, "review_failures", "write", recordDetail);
        }
      }
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(fields, `stale degraded comment delete failed (review stands): ${detail}`);
    emitPublicationRecorded(deps, attemptId, "degraded_cleanup", "cleanup_failed", detail);
  }

  await check?.terminalize(stagedId, "publication-unknown");
  const checkOwed = await noteOwedCheck(deps, ref, headSha, checkAttemptId, check === undefined);
  await settleAttemptPublication(deps, attemptId, fields, ["publication"]);
  // The review is published and applied. What is NOT settled is the Check: its
  // own obligation mark is the reconciler's entry, so this conclusion is owed.
  return checkOwed ? owed("check-reconciler", "check-owed") : discharged();
}

/**
 * The fixed sentence an unopenable sealed set leaves behind. Nothing derived
 * from the failure may be written there, so this text is the whole story: the
 * reconciler quotes it after the window instead of guessing at a cause.
 */
export const SEALED_SETTLEMENT_OBSERVATION_MESSAGE =
  "the sealed credential set could not be opened — the failure detail is withheld; the attempt stays unknown";

export async function sealedSecretValues(deps: ProcessDeps, attemptId: string): Promise<string[] | null> {
  const sealed = await readGateSecretsEnvelope(deps.env.DB, attemptId);
  if (sealed === null) return [];
  try {
    // The await must sit INSIDE the try: a decryption rejection is a fault this
    // guard exists to absorb, and a bare `return promise` would let it escape
    // into the settlement's outcome path as a throw.
    return await openGateSecrets(deps.env.DASHBOARD_ENCRYPTION_KEY, attemptId, sealed);
  } catch {
    return null;
  }
}

/**
 * The redactor every diagnostic that names a failure must go through: the exact
 * sealed set first, then the shape pass. `null` from the returned function means
 * the set exists but cannot be opened, so NOTHING derived from the raw text may
 * be written — callers state fixed fields instead.
 */
export async function diagnosticSanitizer(
  deps: ProcessDeps,
  attemptId: string,
): Promise<(text: string) => string | null> {
  // An observability helper must never throw past its caller: a failed envelope
  // read is "the set cannot be opened", exactly like a decryption failure, so
  // the caller withholds derived text and still states its fixed facts.
  let secrets: string[] | null = null;
  try {
    secrets = await sealedSecretValues(deps, attemptId);
  } catch {
    secrets = null;
  }
  return (text: string): string | null =>
    secrets === null ? null : redactSecrets(redactExactSecrets(text, secrets));
}

/**
 * The ONE classification point (design D10/§9.3): a phase failure's record
 * becomes the operator-facing code its row is stored and searched by.
 *
 * Total by construction — the closed set's `review.internal.unclassified` is
 * the fallthrough, so a new class (or a class this build cannot tell apart)
 * still yields a member, never a made-up string and never a code derived from
 * the error text. Only facts the record already carries are read: the budget
 * stop's own `window` (D7: settlement never infers it) and the stage the
 * failure was observed at, which is what tells a slot lost before the paid
 * claim (`sandbox`) from one lost after it (`runner`).
 */
export function failureCodeOf(failure: PhaseFailure): FailureCode {
  if (failure.rateLimited === "primary" || failure.rateLimited === "secondary") {
    return "review.github.rate_limited";
  }
  switch (failure.class) {
    case "budget":
      // A budget stop in the PUBLISH phase is a publication deadline, not
      // runner exhaustion: different incidents, different owners. A stop during
      // collection still means the runner window ran out, so it keeps the
      // runner code.
      if (failure.phase === "publish") {
        return "review.publish.deadline_spent";
      }
      return failure.window === "preparation"
        ? "review.budget.preparation_spent"
        : "review.budget.runner_spent";
    case "container-lost":
      return failure.stage === "runner"
        ? "review.container.lost_after_claim"
        : "review.container.lost_before_paid";
    case "config-unresolved":
      return "review.config.unresolved";
    case "unknown":
      return failure.code;
    case "failure":
      return failure.code ?? "review.internal.unclassified";
    default:
      return "review.internal.unclassified";
  }
}

/**
 * The attempt's failure settlement: every terminal phase outcome lands here —
 * the exhaustion stop, an unprovable container, or an ordinary failure. It
 * records the durable outcome, resolves the Check's conclusion from it and
 * decides whether this delivery may be retried. An unproven container is never
 * a failure: it changes nothing and is left to the reconciler.
 *
 * `failure` is the `step.do` RETURN VALUE (design D6), so nothing here depends
 * on a thrown object's prototype after a retry boundary. `prepared` is the
 * `prepare` checkpoint when one exists: it carries the facts the record no
 * longer repeats (`runnerEffectiveMs`, `changedLines`).
 */
/**
 * §7.2: an accepted explicit trigger whose checkout never resolved a head still
 * owes its operator a visible Check. Record that obligation with the head and
 * publication left unknown; the owed-Check lane upgrades it to the exact
 * publication once the PR watermark names both — it never guesses a commit.
 */
async function recordUnresolvedHeadDebt(
  deps: ProcessDeps,
  ref: AttemptRef,
  failure: PhaseFailure,
): Promise<void> {
  if (!isExplicitTrigger(ref.payload)) return;
  if (failure.class === "unknown" || failure.class === "moved-head") return;
  // A coordinator preemption names its successor through the Check's own
  // neutral sentence; the newer commit's review is already owed to it.
  if (failure.class === "failure" && failure.code === "review.superseded.preempted") return;
  if (failure.headSha !== null) return;
  if (ref.checkClaimSha !== null) return;
  if (maybeSettlement(deps, ref.attemptId)?.handle != null) return;
  const scope = scopeOf(ref.payload);
  if (scope === undefined) return;
  const triggerId = triggerIdentityOf(ref.payload);
  const nowMs = Date.now();
  // Only a head the TRIGGER EVENT itself carried is an identity. The PR
  // watermark read at settlement time may already be another commit, so it is
  // never persisted here: an unknown head stays null until a reliable
  // re-delivery of this exact trigger supplies one.
  const triggerHeadSha: string | null = ref.payload.head_sha ?? null;
  // A failed write MUST leave the settlement unmarked and propagate: the step
  // retries, while a swallowed fault would drop the only operator-visible debt
  // for an accepted trigger.
  await recordCheckRecoveryOwed(deps.env.DB, {
    publicationId: null,
    triggerId,
    appId: scope.appId,
    installationId: scope.installationId,
    owner: scope.owner,
    repo: scope.repo,
    prNumber: scope.prNumber,
    headSha: triggerHeadSha,
    triggeredBy: ref.payload.triggered_by,
    action: ref.payload.action,
    cause: "head-unresolved",
    createState: "not-sent",
    checkAttemptId: null,
    // Fixed wording only: the failure message is runner/store-derived and may
    // carry credentials. The class/stage are closed enums and safe to persist.
    alert:
      `trigger ${triggerId} on app ${scope.appId} ${scope.owner}/${scope.repo}#${scope.prNumber}: ` +
      `the review resolved no head (${failure.class}/${failure.stage}); ` +
      "no Check exists yet and the recovery lane creates it once the PR head and its publication are knowable",
    nowMs,
    nextAttemptMs: nowMs + CHECK_BACKOFF_MS[0]!,
  });
  deps.log.warn(
    { ...payloadIdentityFields(ref.payload), attempt_id: ref.attemptId },
    `owed Check recorded for ${triggerId}: the accepted trigger resolved no head — the obligation stays operator-visible`,
  );
}

/**
 * May this delivery act for an existing owed row? A recorded target must BE
 * this handoff's exact pair. A row with no head is only fillable when the
 * TRIGGER EVENT carried the same head — the checkout alone is not identity.
 */
function owedDebtBlocks(
  debt: { publicationId: string | null; headSha: string | null },
  publicationId: string,
  headSha: string,
  reliableHeadSha: string | null,
): boolean {
  if (debt.publicationId !== null && debt.publicationId !== publicationId) return true;
  if (debt.headSha !== null && debt.headSha !== headSha) return true;
  if (debt.headSha === null && reliableHeadSha !== headSha) return true;
  return false;
}

/**
 * Resolve an owed row only when the handoff's exact target agrees with what the
 * debt already records. A null side is filled from this reliable delivery;
 * a mismatch is never "repaired" by overwriting it.
 */
async function resolveCompatibleOwedCheck(
  deps: ProcessDeps,
  fields: ConsumerLogFields,
  debtId: string,
  publicationId: string,
  headSha: string,
  reliableHeadSha: string | null,
  checkAttemptId: string,
  nowMs: number,
): Promise<boolean> {
  const debt = await readCheckRecoveryOwedById(deps.env.DB, debtId);
  if (debt === null) return false;
  if (owedDebtBlocks(debt, publicationId, headSha, reliableHeadSha)) {
    deps.log.warn(
      fields,
      `owed Check ${debtId} records another target (publication ${debt.publicationId ?? "none"}, head ${debt.headSha?.slice(0, 7) ?? "unknown"}) — this delivery neither re-arms nor resolves it`,
    );
    return false;
  }
  if (debt.publicationId === null || debt.headSha === null) {
    await upgradeCheckRecoveryOwedTarget(deps.env.DB, debtId, { publicationId, headSha, nowMs });
  }
  return await resolveCheckRecoveryOwed(deps.env.DB, debtId, checkAttemptId, nowMs);
}

/**
 * The attempt's own review journal, in whatever phase a previous invocation
 * left it. A settlement retried after an interruption resumes THAT journal: its
 * payload, its epoch lease and its publication ID are the attempt's authority
 * for the Check and for recovery. Minting a second candidate would lose the
 * publication to the journal-conflict branch, which concludes a not-yet-sent
 * review as a failure.
 */
type StagedJournal = { id: string; phase: PublicationPhase };

async function stagedPublicationFor(
  deps: ProcessDeps,
  ref: AttemptRef,
  headSha: string,
): Promise<StagedJournal | null> {
  const { payload } = ref;
  const row = await deps.env.DB
    .prepare(
      `SELECT id, phase FROM review_publications
        WHERE app_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ?
          AND head_sha = ? AND kind = 'review'
          AND json_extract(payload_json, '$.admittedAttemptId') = ?
        ORDER BY created_ms DESC, id DESC
        LIMIT 1`,
    )
    .bind(
      payload.botRef.appId,
      payload.installation_id,
      payload.owner,
      payload.repo,
      payload.pr_number,
      headSha,
      ref.attemptId,
    )
    .first<{ id: string; phase: PublicationPhase }>();
  return row === null ? null : { id: row.id, phase: row.phase };
}

/** Where one adoption stopped, and what that leaves owed. */
type AdoptionStep = {
  outcome: ProcessOutcome | null;
  failure: PhaseFailure | null;
  discharge: PublishDischarge;
  /** The fault happened BEFORE any journal existed, so only a retry can adopt. */
  retryable: boolean;
};

/**
 * Adopt a paid result that is already durable. The launch row reached
 * `persisted`, so the review itself finished and the failing workflow step is a
 * delivery fault: the result goes through the ordinary collect → publish phases
 * (`collectAttempt`/`publishAttempt`), which is why no paid call is issued and
 * no second publication path exists.
 *
 * `outcome` non-null is the concluded result; otherwise the failure that
 * stopped adoption is handed back to the ordinary classification — a persisted
 * row is never itself a success, and an unreadable one stays unresolved.
 */
async function adoptPersistedResult(
  deps: ProcessDeps,
  ref: AttemptRef,
  prepared: PreparedAttempt,
  options: { liveOwnership?: boolean; adoptionToken?: { owner: string; untilMs: number | null }; finalizeOnly?: boolean } = {},
): Promise<AdoptionStep> {
  const fields = attemptFields(ref.payload, ref.level, ref.attemptId, prepared.headSha);
  // Diagnostics are a durable surface too: exact secrets first, then shapes,
  // and NOTHING derived from the failure when the sealed set cannot be opened.
  /**
   * Read ONLY on a warning path: a successful adoption never pays for the
   * sealed set. Bounded, because a slow read must not delay the caller, and a
   * timeout is the same "cannot be opened" answer.
   */
  const sanitizeUnresolved = async (err: unknown): Promise<string | null> => {
    const read = await boundedBestEffort(diagnosticSanitizer(deps, ref.attemptId), 500);
    if (read === null) return null;
    return read.value(err instanceof Error ? err.message : String(err));
  };
  const unresolved = async (
    err: unknown,
    stage: string,
    discharge: PublishDischarge = { discharged: true },
    retryable = false,
  ): Promise<AdoptionStep> => {
    const detail = await sanitizeUnresolved(err);
    deps.log.warn(
      {
        ...fields,
        event: "review_unresolved",
        ...(detail === null ? { reason: "sealed-secrets-unopenable" } : {}),
      },
      detail === null
        ? `review adoption: the persisted result could not be ${stage} — the failure detail is withheld; the attempt stays unresolved`
        : `review adoption: the persisted result could not be ${stage} — the attempt stays unresolved: ${boundFailureMessage(detail)}`,
    );
    return { outcome: { kind: "unknown" }, failure: null, discharge, retryable };
  };
  const publish = async (publicationId: string): Promise<AdoptionStep> => {
    let published: PublishResult | PhaseFailureStep;
    try {
      published = await publishAttempt(deps, ref, publicationId);
    } catch (err) {
      // The journal exists: its own recovery lane owns proof and application, so
      // this fault is NOT retried here (a retry would not re-collect anything).
      return await unresolved(err, "published", {
        discharged: false,
        owner: "publication-recovery",
        reason: "recovery-held",
      });
    }
    return "failure" in published
      ? { outcome: null, failure: published.failure, discharge: { discharged: true }, retryable: false }
      : { outcome: published.outcome, failure: null, discharge: published.discharge, retryable: false };
  };
  // Resolve the same-attempt journal BEFORE collecting, whatever phase it
  // reached: only `prepared` may be sent, and an advanced phase must keep its
  // publication ID and its proof/application/Check ownership.
  let staged: StagedJournal | null;
  try {
    staged = await stagedPublicationFor(deps, ref, prepared.headSha);
  } catch (err) {
    return await unresolved(err, "resumed", { discharged: true }, true);
  }
  if (staged === null && options.finalizeOnly === true) {
    const owned = await deps.env.DB
      .prepare(
        `SELECT id, phase FROM review_publications
          WHERE app_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ?
            AND COALESCE(json_extract(payload_json, '$.admittedAttemptId'),
                         json_extract(payload_json, '$.attemptId')) = ?
          ORDER BY created_ms DESC, id DESC LIMIT 1`,
      )
      .bind(
        ref.payload.botRef.appId,
        ref.payload.installation_id,
        ref.payload.owner,
        ref.payload.repo,
        ref.payload.pr_number,
        ref.attemptId,
      )
      .first<{ id: string; phase: string }>();
    if (owned?.phase === "failed") {
      const discharge = await finalizeRejectedPublication(
        deps,
        ref,
        undefined,
        await ownedCheckAttemptId(deps, ref.attemptId),
        owned.id,
        true,
      );
      return { outcome: discharge.discharged ? { kind: "ok" } : { kind: "unknown" }, failure: null, discharge, retryable: false };
    }
    return {
      outcome: { kind: "unknown" },
      failure: null,
      discharge: { discharged: false, owner: "publication-recovery", reason: "recovery-held" },
      retryable: false,
    };
  }
  if (staged !== null) {
    if (staged.phase === "prepared") return await publish(staged.id);
    const settledMs = await readHandoffSettledMs(deps.env.DB, ref.attemptId);
    if (staged.phase === "applied" && settledMs !== null) {
      // The publication applied AND the handoff says its settlement completed.
      return { outcome: { kind: "ok" }, failure: null, discharge: { discharged: true }, retryable: false };
    }
    if (staged.phase === "failed" && settledMs !== null) {
      return { outcome: { kind: "ok" }, failure: null, discharge: { discharged: true }, retryable: false };
    }
    if (staged.phase === "applied") {
      // The publication applied; what may still be missing is the CHECK's own
      // discharge (terminalize/noteOwedCheck/handoff mark). Without reading that
      // proof, the honest answer is owed to the Check reconciler — never a
      // silent success.
      return {
        outcome: { kind: "unknown" },
        failure: null,
        discharge: { discharged: false, owner: "check-reconciler", reason: "check-owed" },
        retryable: false,
      };
    }
    if (staged.phase === "failed") {
      if (settledMs !== null) {
        return { outcome: { kind: "ok" }, failure: null, discharge: { discharged: true }, retryable: false };
      }
      // The mark landed but the settlement did not: DO the remaining work here
      // instead of naming a lane that would only repeat it.
      const check = options.finalizeOnly === true
        ? undefined
        : await settlementFor(deps, ref, prepared.headSha);
      const discharge = await finalizeRejectedPublication(
        deps,
        ref,
        check,
        check?.handle?.attemptId ?? (await ownedCheckAttemptId(deps, ref.attemptId)),
        staged.id,
        true,
      );
      return {
        outcome: discharge.discharged ? { kind: "ok" } : { kind: "unknown" },
        failure: null,
        discharge,
        retryable: false,
      };
    }
    if (staged.phase === "superseded") {
      // A newer round owns the PR surface; this one owes nothing it could send.
      return { outcome: { kind: "ok" }, failure: null, discharge: { discharged: true }, retryable: false };
    }
    // `sending`/`unknown`/`confirmed`: a send may already have landed. Collecting
    // again would mint a second candidate for a journal the publication lane
    // owns, and a proofless Check conclusion here would freeze the wrong
    // outcome — so the original publication ID and its recovery keep them.
    return {
      outcome: { kind: "unknown" },
      failure: null,
      discharge: { discharged: false, owner: "publication-recovery", reason: "recovery-held" },
      retryable: false,
    };
  }
  let step: CollectStep;
  try {
    step = await collectAttempt(deps, ref, prepared, options);
  } catch (err) {
    // No journal exists yet: a transient store/GitHub read can still be
    // retried, and that retry is the no-paid-replay route to publication.
    return await unresolved(err, "collected", { discharged: true }, true);
  }
  if (step.kind === "settled") {
    return {
      outcome: step.outcome,
      failure: null,
      discharge: step.discharge ?? { discharged: true },
      retryable: false,
    };
  }
  if ("failure" in step) {
    return { outcome: null, failure: step.failure, discharge: { discharged: true }, retryable: false };
  }
  return await publish(step.collected.publicationId);
}

/** Which recovery lane actually SELECTS the launch state a settlement saw. */
export type SettlementOwner =
  | "incomplete-settlement"
  | "lost-reply-sweep"
  | "operator"
  | "publication-recovery"
  | "check-reconciler"
  /** The scheduled lane that owns a snapshot-backed persisted result. */
  | "adoption-lane"
  /** The ownership fact could not be read: no lane may be named. */
  | "unobserved";

/**
 * The settlement's own launch reading, handed to the owed diagnostic so the
 * Workflow never re-reads (and re-decodes) the paid execution to describe it.
 * `absent` and `abandoned` stay distinct: the incomplete lane DOES select a
 * handoff that never got a launch row, while cleanup's abandoned row is
 * selected by neither automatic lane.
 */
export type SettlementFence = {
  launch: "persisted" | "unpayable" | "payable" | "unreadable" | "absent" | "abandoned";
  owner: SettlementOwner;
  /** The exact unpayable code, when the fence carries one. */
  code: FailureCode | null;
  persistedAtMs: number | null;
};

export function settlementFenceOf(launch: ReviewLaunchState | null | "unreadable"): SettlementFence {
  if (launch === "unreadable") {
    return { launch: "unreadable", owner: "operator", code: null, persistedAtMs: null };
  }
  if (launch === null) {
    return { launch: "absent", owner: "incomplete-settlement", code: null, persistedAtMs: null };
  }
  switch (launch.state) {
    case "persisted":
      return {
        launch: "persisted",
        owner: "incomplete-settlement",
        code: null,
        persistedAtMs: launch.persistedAtMs,
      };
    case "failed":
      return {
        launch: "unpayable",
        owner: "incomplete-settlement",
        code: "review.container.lost_after_claim",
        persistedAtMs: null,
      };
    case "launched":
      return { launch: "unpayable", owner: "lost-reply-sweep", code: "review.paid.reply_lost", persistedAtMs: null };
    case "provisioned":
      return { launch: "payable", owner: "operator", code: null, persistedAtMs: null };
    case "abandoned":
      return {
        launch: "abandoned",
        owner: "operator",
        code: "review.container.lost_before_paid",
        persistedAtMs: null,
      };
    default:
      // A row this build cannot decode is unreadable, never a state to guess.
      return { launch: "unreadable", owner: "operator", code: null, persistedAtMs: null };
  }
}

/**
 * One bounded re-read of the launch fence. A single store fault is not evidence
 * about the launch, and a decode refusal is stable — either way the settlement
 * then says `unreadable` instead of throwing past its owed disposition.
 */
async function readLaunchFence(
  deps: ProcessDeps,
  attemptId: string,
): Promise<{ launch: ReviewLaunchState | null; unreadable: boolean }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return { launch: await readReviewLaunch(deps.env.DB, attemptId), unreadable: false };
    } catch {
      // Bounded: the second failure is the answer, and no raw detail is logged
      // (a store/decode message is not proven clean).
    }
  }
  return { launch: null, unreadable: true };
}

/**
 * The immutable adoption input: the Workflow's own prepared attempt, written
 * down once so a persisted result can still be collected AFTER its instance is
 * gone. It carries no RunnerConfig, credential, token or container handle —
 * those stay in the attempt's sealed/launch rows, and adoption re-reads only
 * what collect already needs.
 */
export type WorkflowInputSnapshot = {
  version: typeof WORKFLOW_INPUT_VERSION;
  ref: AttemptRef;
  prepared: PreparedAttempt;
};

/**
 * The quiet window the adoption lane waits after the snapshot is stored: the
 * live Workflow owns the attempt's adoption right until its own frozen deadline,
 * and the scheduled lane may not race a running instance.
 */
export const SETTLEMENT_ADOPTION_QUIET_MS = 60_000;

export const WORKFLOW_INPUT_VERSION = 1;

/**
 * The recovery projection of a prepared attempt. The snapshot exists so a host
 * that lost its instance can COLLECT and PUBLISH the paid result; the runner
 * inputs it prepared (recheck targets/evidence, PR and discussion context, seat
 * plan) were consumed by the paid step, whose own step result already carries
 * them. Storing them a second time duplicated nearly a megabyte of side
 * documents, so a legitimate maximal prepare could not arm its snapshot at all.
 *
 * Only fields `collectAttempt`/`publishAttempt` read are kept:
 * - `recheckInput` keeps its PRESENCE, schema and head — collect reads only
 *   `!== undefined` to ship the round's accounting — while its targets,
 *   evidence and discussion bodies stay out;
 * - the target rows keep the identity fingerprint fields, never the body;
 * - the discussions keep coverage/digest/thread snapshots only.
 */
/** How many heaviest retained fields an overflow attributes. */
const OVERFLOW_SECTIONS_MAX = 3;

/**
 * One measured look at the adoption snapshot: the serialized form when it fits,
 * or the measurements a refusal needs. `unserializable` stays a THIRD outcome
 * because it is a defect in the value, not a size decision.
 */
export type WorkflowInputInspection =
  | { kind: "ok"; json: string; bytes: number; limit: number }
  | {
      kind: "overflow";
      bytes: number;
      limit: number;
      /**
       * Attribution HINTS, never a partition: the heaviest retained top-level
       * prepared fields by serialized size. Names and integers only — no value
       * ever leaves this function.
       */
      sections: string[];
    }
  | { kind: "unserializable" };

/**
 * The typed deterministic refusal: an adoption input above its effective bound
 * is not a transient fault, so the phase settles it instead of retrying it.
 * Carries measurements and field names only.
 */
export class WorkflowInputOverflowError extends Error {
  constructor(
    readonly bytes: number,
    readonly limit: number,
    readonly sections: readonly string[],
    /**
     * The head the prepare phase had already resolved. A replayed step has no
     * `prepared` checkpoint, so the refusal itself carries the identity its
     * settlement and Check claim must use.
     */
    readonly headSha: string | null,
  ) {
    super(`the adoption input is ${bytes} bytes, above its ${limit}-byte bound (heaviest fields: ${sections.join(", ")})`);
    this.name = "WorkflowInputOverflowError";
  }
}

/**
 * The provider configuration resolved for a NEW paid step is not the one the
 * attempt was charged with. Distinct from the size refusal: the charge stands,
 * so the public text must not claim otherwise.
 */
export class WorkflowInputConfigChangedError extends Error {
  constructor(readonly headSha: string | null) {
    super("the provider configuration could not be verified as the one this input was admitted with");
    this.name = "WorkflowInputConfigChangedError";
  }
}

/** The heaviest retained prepared fields, by serialized UTF-8 size. */
function heaviestSections(prepared: PreparedAttempt): string[] {
  const encoder = new TextEncoder();
  return Object.entries(prepared as unknown as Record<string, unknown>)
    .map(([name, value]) => ({ name, bytes: encoder.encode(JSON.stringify(value) ?? "").byteLength }))
    .sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : 1))
    .slice(0, OVERFLOW_SECTIONS_MAX)
    .map((section) => section.name);
}

/** Serialize one snapshot variant and measure its UTF-8 size. */
function measureSnapshot(
  ref: AttemptRef,
  prepared: PreparedAttempt,
): { json: string; bytes: number } {
  const snapshot: WorkflowInputSnapshot = {
    version: WORKFLOW_INPUT_VERSION,
    ref,
    prepared,
  };
  const json = JSON.stringify(snapshot);
  return { json, bytes: new TextEncoder().encode(json).byteLength };
}

/**
 * Serialize the snapshot and measure it against the effective bound.
 *
 * The DURABLE ARTIFACT is what the paid replay runs on and it is the FULL
 * prepared input: nothing is truncated or projected to fit. The ceiling is the
 * artifact-transport bound, so an input above it is a policy refusal, not a
 * storage problem.
 */
export function inspectWorkflowInput(
  ref: AttemptRef,
  prepared: PreparedAttempt,
  limitBytes: number,
): WorkflowInputInspection {
  const limit = Math.min(limitBytes, WORKFLOW_INPUT_MAX_BYTES);
  let full: { json: string; bytes: number };
  try {
    full = measureSnapshot(ref, prepared);
  } catch {
    return { kind: "unserializable" };
  }
  if (full.bytes <= limit) return { kind: "ok", json: full.json, bytes: full.bytes, limit };
  // The full input is never truncated or projected to fit: the ceiling derives
  // from the artifact transport, so an input above it is a policy refusal.
  return { kind: "overflow", bytes: full.bytes, limit, sections: heaviestSections(prepared) };
}

/**
 * The durable review input a Workflow step hands over: identity, never bodies.
 * The full artifact lives in the private review-input bucket, and the row's
 * `review_attempt_handoffs.workflow_input_key` is what makes it readable; the
 * step-loading side resolves this reference and refuses before any paid work
 * when the object is missing, corrupt or names another attempt.
 */
export type ArtifactRef = {
  attemptId: string;
  headSha: string;
  bytes: number;
  digest: string;
};

/**
 * Whether a stored artifact is EXACTLY the bytes its admission approved: same
 * head, same size, same digest. A same-attempt, same-head artifact whose content
 * was replaced is therefore never adopted or collected as if it were approved.
 */
export async function artifactMatchesAdmission(
  json: string,
  admission: KnownInputAdmission | null,
  preparedHeadSha: string,
): Promise<boolean> {
  if (admission === null || admission.headSha !== preparedHeadSha) return false;
  if (admission.bytes !== new TextEncoder().encode(json).byteLength) return false;
  return admission.digest === (await sha256Hex(json));
}

/**
 * Resolve an artifact reference to the FULL prepared input. Throws (never
 * returns a projection) when the artifact is absent, its digest or size does not
 * match the reference, or it does not round-trip to this attempt — the caller
 * must refuse the paid step, not review something else.
 */
export async function loadAdmittedArtifact(
  deps: ProcessDeps,
  ref: AttemptRef,
  artifact: ArtifactRef,
): Promise<PreparedAttempt> {
  if (artifact.attemptId !== ref.attemptId) {
    throw new Error("the artifact reference names another attempt — refusing the paid step");
  }
  const db = deps.env.DB as unknown as D1Like;
  // The store re-reads a TRANSIENT get/body fault a bounded number of times.
  // A persistent rejection still throws; definite absence, pointer faults and
  // digest contradictions return immediately and are never retried as transport.
  const stored = await readWorkflowInput(deps.env.REVIEW_INPUT_BUCKET, db, ref.attemptId);
  if (stored.kind !== "ok") {
    throw new Error(
      stored.kind === "absent"
        ? "the admitted adoption input is missing from the attempt — refusing the paid step"
        : `the admitted adoption input could not be read (${stored.fault}) — refusing the paid step`,
    );
  }
  if (!stored.verified) {
    throw new Error("the admitted adoption input does not match its stored address — refusing the paid step");
  }
  const json = stored.json;
  const admission = await readInputAdmission(db, ref.attemptId);
  // The REFERENCE and the recorded DECISION must name the same artifact, and the
  // stored bytes must be exactly it: a reference with a wrong size or digest is
  // refused even when the stored artifact itself is intact.
  if (
    admission === null ||
    artifact.headSha !== admission.headSha ||
    artifact.bytes !== admission.bytes ||
    artifact.digest !== admission.digest ||
    !(await artifactMatchesAdmission(json, admission, artifact.headSha))
  ) {
    throw new Error("the admitted artifact does not match its recorded decision — refusing the paid step");
  }
  const handoff = await readAttemptHandoff(db, deliveryKeyOf(ref.payload));
  const decoded = decodeWorkflowInput(json, {
    attemptId: ref.attemptId,
    payload: ref.payload,
    deadlineMs: ref.deadlineMs,
    reviewedHeadSha: handoff?.reviewedHeadSha ?? null,
  });
  if (decoded === null || decoded.prepared.headSha !== artifact.headSha) {
    throw new Error("the admitted artifact does not round-trip to this attempt — refusing the paid step");
  }
  return decoded.prepared;
}

/** What the prepare's ONE input admission concluded. */
export type InputAdmission =
  | {
      kind: "admitted";
      /**
       * The snapshot the paid step runs on: the rebuilt one on a first decision,
       * the STORED ARTIFACT on any replay. A rebuilt snapshot never replaces an
       * admitted artifact.
       */
      prepared: PreparedAttempt;
    }
  | { kind: "refused"; failure: PhaseFailure };

/** The terminal record for a measured refusal, through the ONE classifier. */
export function inputRefusalPhaseFailure(
  ref: AttemptRef,
  headSha: string,
  measurements: { bytes: number; limit: number; sections: readonly string[] },
): PhaseFailure {
  const failure = phaseFailureRecord(
    {
      phase: "prepare",
      stage: "pipeline",
      headSha,
      runnerReturned: false,
      tier: ref.level,
      budgetMs: 0,
      changedLines: null,
      sendAttemptPublicationId: null,
    },
    new WorkflowInputOverflowError(measurements.bytes, measurements.limit, measurements.sections, headSha),
  );
  if (failure === null) throw new Error("the typed input refusal produced no phase record");
  return failure;
}

/**
 * Commit the refusal's TWO facts in ONE batch: the attempt's carrier and the
 * required classified event. A failed batch leaves neither, so the caller's
 * retry re-measures and commits the pair once; it never records half a pair.
 */
async function recordInputRefusalAtomic(
  deps: ProcessDeps,
  ref: AttemptRef,
  headSha: string,
  overflow: { bytes: number; limit: number; sections: readonly string[] },
  options?: { onlyIfUncharged?: boolean },
): Promise<boolean> {
  const nowMs = Date.now();
  const carrier = inputRefusalStatement(deps.env.DB, {
    attemptId: ref.attemptId,
    refusal: {
      code: "review.input.oversized",
      headSha,
      bytes: overflow.bytes,
      limit: overflow.limit,
      sections: [...overflow.sections],
    },
    nowMs,
    ...(options?.onlyIfUncharged === true ? { onlyIfUncharged: true } : {}),
  });
  const event = requiredClassifiedEventStatement(
    deps.env.DB,
    {
    source: "workflow",
    event: "workflow_review_classified",
    attempt_id: ref.attemptId,
    delivery_key: deliveryKeyOf(ref.payload),
    workflow_instance: ref.attemptId,
    phase: "prepare",
    outcome: "refused",
    error_code: "review.input.oversized",
    data: {
      class: "adoption_input_overflow",
      max_bytes: overflow.limit,
      required_bytes: overflow.bytes,
      overflow_sections: [...overflow.sections],
    },
    },
    options?.onlyIfUncharged === true
      ? { onlyIfUnchargedToken: `usage-attempt:${ref.attemptId}` }
      : undefined,
  );
  const db = deps.env.DB as unknown as D1Like;
  const results = await db.batch([carrier, event]);
  // The carrier's UPDATE is the authority: a batch that matched no handoff row
  // (and left no fact behind) is a store fault, never a refusal without
  // evidence. An attempt that owns no handoff at all has nowhere to record it —
  // the Workflow creates that row before prepare in every real path.
  if ((results[0]?.meta.changes ?? 0) === 0) {
    if (options?.onlyIfUncharged === true) return false;
    if ((await readInputRefusal(db, ref.attemptId)) === null) {
      if ((await readAttemptHandoffByAttempt(db, ref.attemptId)) !== null) {
        throw new Error("the input refusal was not recorded on the attempt — retrying the prepare step");
      }
    }
  }
  return true;
}

/**
 * The ONE input admission, decided BEFORE billing and before any paid step.
 *
 * The admitted ARTIFACT is authoritative, not a rebuilt object: a fresh decision
 * serializes the snapshot once, stores it as the attempt's workflow input, and
 * records the admission (head, measured bytes, effective limit and the artifact's
 * digest) before the charge. Any replay — after a charge fault, a lost reply or a
 * host restart — DECODES that stored artifact and runs on ITS prepared attempt,
 * so a rebuilt snapshot that differs (in size or content) can never silently
 * inherit the admission or replace the admitted bytes. A changed-but-smaller
 * rebuild is therefore still not admitted: the stored artifact is used instead.
 *
 * A recorded refusal is consumed first and wins over everything. A refused
 * snapshot whose attempt already owns a stored artifact is the same rule: the
 * stored artifact is the admitted one, so no second decision is taken.
 */
/**
 * The provider configuration a paid step would carry beside the artifact: the
 * exact bytes and their digest. Bound in the admission so a replay that resolves
 * a DIFFERENT configuration is refused before any new paid step.
 */
export type ProviderConfigMeasure = { bytes: number; digest: string };

/**
 * Whether THIS attempt's charge is durably recorded. The token is the attempt's
 * own (`usage-attempt:<id>`), so a lost admission-before-charge window reads as
 * "not charged" instead of being inferred from the admission itself.
 */
async function attemptChargeRecorded(deps: ProcessDeps, attemptId: string): Promise<boolean> {
  return hasUsageEventForAttempt(deps.env.DB as unknown as D1Like, attemptId);
}

/**
 * The review step's charge lookup. An UNREADABLE ledger is NOT a failure: the
 * pre-existing RP-only contract records the fault as `applied: "unknown"` and
 * continues the review, so the charge evidence here is likewise "unproven,
 * never charged-claimed". The metering election (or a later guarded charge)
 * decides what happens next.
 */
async function chargeEvidenceForReview(
  deps: ProcessDeps,
  attemptId: string,
  fields: ConsumerLogFields,
): Promise<boolean> {
  try {
    return await attemptChargeRecorded(deps, attemptId);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(
      { ...fields, attempt_id: attemptId, error_cause: detail },
      `attempt charge lookup failed — treating charge evidence as unproven: ${detail}`,
    );
    return false;
  }
}

/**
 * Whether the prepare already ELECTED the RP-only metering-fault contract for
 * this attempt: its charge could not be recorded and the durable
 * `review.metering.unrecorded` row says the review continues anyway. That
 * election is NOT payment, but it is the production decision that this attempt
 * runs once, uncharged — a cached replay must respect it instead of billing a
 * second time (the original consumer semantics: post-paid lifecycle/usage
 * failures still reach their own handlers).
 */
/** Whether a paid launch already owns this attempt (launched or beyond). */
async function launchClaimed(deps: ProcessDeps, attemptId: string): Promise<boolean> {
  const row = await (deps.env.DB as unknown as D1Like)
    .prepare(
      `SELECT 1 AS present FROM review_launches
        WHERE attempt_id = ? AND state IN ('launched', 'persisted', 'failed')
        LIMIT 1`,
    )
    .bind(attemptId)
    .first<{ present: number }>();
  return row !== null;
}

async function meteringFaultElected(deps: ProcessDeps, attemptId: string): Promise<boolean> {
  const row = await (deps.env.DB as unknown as D1Like)
    .prepare(
      `SELECT 1 AS present FROM review_failures
        WHERE track_id = ? AND error_code = 'review.metering.unrecorded'
        LIMIT 1`,
    )
    .bind(attemptId)
    .first<{ present: number }>();
  return row !== null;
}

/**
 * Charge an attempt whose admission is durable but whose charge never landed
 * (a prepare that died between the decision and the bill, e.g. the RP-only
 * usage-write failure). Reuses the production charge path and token; the caller
 * only proceeds once the row is provably there.
 */
async function chargeUnchargedAttempt(
  deps: ProcessDeps,
  ref: AttemptRef,
  level: ReviewLevel,
  headSha: string,
  usageWorkspaceId: string,
  decisionDigest: string | undefined,
): Promise<void> {
  const payload = ref.payload;
  const reviewId = reviewIdForPayload(payload);
  const executionToken = `usage-attempt:${ref.attemptId}`;
  const usageNow = new Date();
  const multiplier = await readBotMultiplier(deps.env.DB, payload.botRef.botId, usageWorkspaceId);
  if (multiplier === null) {
    throw new Error(`no live review bot '${payload.botRef.botId}' to price this execution`);
  }
  try {
    await chargeUsage(deps.env.DB, {
      reviewId,
      executionToken,
      workspaceId: usageWorkspaceId,
      occurredAt: usageNow.toISOString(),
      month: quotaMonth(usageNow).month,
      level,
      multiplier,
      source: ref.usageSource,
      botId: payload.botRef.botId,
      decision: {
        attemptId: ref.attemptId,
        ...(decisionDigest === undefined ? {} : { providerConfigDigest: decisionDigest }),
      },
    });
  } catch (err) {
    // A lost decision aborts the charge batch. Name it as the decision change it
    // is (the attempt may already be charged by the winner), never as a generic
    // billing fault.
    const chargedNow = await attemptChargeRecorded(deps, ref.attemptId);
    const bindingNow = (await readInputAdmission(deps.env.DB as unknown as D1Like, ref.attemptId))
      ?.providerConfigDigest;
    const bindingMoved = decisionDigest !== undefined && bindingNow !== decisionDigest;
    // Payment is the ONLY basis for the charged wording. A competitor rebind
    // that aborted the batch proves nothing about a charge.
    if (chargedNow) throw new WorkflowInputConfigChangedError(headSha);
    if (bindingMoved) throw new ConfigDecisionMovedError(ref.attemptId, false);
    throw new Error(
      `the uncharged admission could not be billed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!(await hasUsageEventForExecutionToken(deps.env.DB as unknown as D1Like, executionToken))) {
    // The decision authority moved under us (a settlement, a refusal or a
    // competing rebind): the charge writes nothing and NOTHING may execute.
    throw new Error(`the input decision changed before its charge (${headSha}) — refusing the paid step`);
  }
}

/** What a lost rebind re-read proves about the decision it tried to update. */
type DecisionFacts =
  | { kind: "charged" }
  | { kind: "admission-missing" }
  | { kind: "settled" }
  | { kind: "already-ours" }
  | { kind: "changed" };

async function rereadDecisionFacts(
  deps: ProcessDeps,
  ref: AttemptRef,
  providerConfig: ProviderConfigMeasure,
): Promise<DecisionFacts> {
  if (await attemptChargeRecorded(deps, ref.attemptId)) return { kind: "charged" };
  const db = deps.env.DB as unknown as D1Like;
  const admission = await readInputAdmission(db, ref.attemptId);
  if (admission === null) return { kind: "admission-missing" };
  if (
    admission.providerConfigDigest === providerConfig.digest &&
    admission.providerConfigBytes === providerConfig.bytes
  ) {
    return { kind: "already-ours" };
  }
  const handoff = await readAttemptHandoffByAttempt(db, ref.attemptId);
  if (handoff === null) return { kind: "admission-missing" };
  if (handoff.settledMs !== null) return { kind: "settled" };
  return { kind: "changed" };
}

/**
 * The cached-prepare path: the admission is durable but its charge may never
 * have landed. Resolve it BEFORE the paid command — a fitting configuration is
 * rebound and billed once through the production charge path; one that cannot
 * fit records the existing atomic refusal (guarded so a charge that raced the
 * lookup wins and the honest post-charge classification applies). Every lost
 * race re-reads the durable facts instead of guessing.
 */
export async function resolveUnchargedDecision(
  deps: ProcessDeps,
  ref: AttemptRef,
  admission: KnownInputAdmission,
  providerConfig: ProviderConfigMeasure,
  binding: "ok" | "changed" | "overflow",
  level: ReviewLevel,
  headSha: string,
  usageWorkspaceId: string,
  segmentBilling = false,
): Promise<string> {
  const db = deps.env.DB as unknown as D1Like;
  const chargeLogFields = toBaseFields(ref.payload);
  if (await chargeEvidenceForReview(deps, ref.attemptId, chargeLogFields)) {
    throw new WorkflowInputConfigChangedError(headSha);
  }
  if (binding === "overflow") {
    const overflow = {
      bytes: admission.bytes + providerConfig.bytes,
      limit: WORKFLOW_INPUT_MAX_BYTES,
      sections: ["provider_config"],
    };
    const recorded = await recordInputRefusalAtomic(deps, ref, headSha, overflow, {
      onlyIfUncharged: true,
    });
    if (await attemptChargeRecorded(deps, ref.attemptId)) {
      // A charge landed between the lookup and the refusal: state that, never
      // "nothing was charged".
      throw new WorkflowInputConfigChangedError(headSha);
    }
    if (!recorded) {
      // A CLAIMED launch owns the attempt now: the no-charge refusal must never
      // be written beside a runner that already started. The classification
      // follows durable charge evidence, never the admission.
      if (await launchClaimed(deps, ref.attemptId)) {
        const charged = await attemptChargeRecorded(deps, ref.attemptId).catch((err) => {
          const detail = err instanceof Error ? err.message : String(err);
          deps.log.warn(
            { ...chargeLogFields, attempt_id: ref.attemptId, error_cause: detail },
            `attempt charge lookup failed after launch claim — treating charge evidence as unproven: ${detail}`,
          );
          return false;
        });
        if (charged) throw new WorkflowInputConfigChangedError(headSha);
        throw new ConfigDecisionMovedError(ref.attemptId, false);
      }
      throw new Error("the input refusal raced a concurrent writer — retrying the review step");
    }
    throw new WorkflowInputOverflowError(overflow.bytes, overflow.limit, overflow.sections, headSha);
  }
  if (await meteringFaultElected(deps, ref.attemptId)) {
    // The prepare already decided this attempt continues once, uncharged, on a
    // recorded metering fault. Rebinding an unapproved/unbound decision is
    // still allowed (no payment), but a NEW charge is not: the election is the
    // durable outcome a cached replay must respect.
    if (binding === "changed" || admission.providerConfigDigest === undefined) {
      const rebound = await rebindInputAdmission(db, {
        attemptId: ref.attemptId,
        priorProviderConfigDigest: admission.providerConfigDigest ?? null,
        admission: {
          ...admission,
          providerConfigBytes: providerConfig.bytes,
          providerConfigDigest: providerConfig.digest,
        },
        nowMs: Date.now(),
      });
      if (!rebound) {
        const facts = await rereadDecisionFacts(deps, ref, providerConfig);
        if (facts.kind === "charged") throw new WorkflowInputConfigChangedError(headSha);
        if (facts.kind === "already-ours") return providerConfig.digest;
        if (facts.kind === "settled") {
          throw new Error("the attempt was settled before its charge — a new attempt is required");
        }
        if (facts.kind === "admission-missing") {
          throw new Error("the input decision disappeared — refusing the paid step");
        }
        throw new Error("the input decision changed concurrently — retrying the review step");
      }
    }
    return providerConfig.digest;
  }
  let decisionDigest = admission.providerConfigDigest;
  if (binding === "changed" || decisionDigest === undefined) {
    // Changed but fitting: rebind FIRST (CAS on the binding THIS caller read).
    const rebound = await rebindInputAdmission(db, {
      attemptId: ref.attemptId,
      priorProviderConfigDigest: admission.providerConfigDigest ?? null,
      admission: {
        ...admission,
        providerConfigBytes: providerConfig.bytes,
        providerConfigDigest: providerConfig.digest,
      },
      nowMs: Date.now(),
    });
    if (!rebound) {
      const facts = await rereadDecisionFacts(deps, ref, providerConfig);
      if (facts.kind === "charged") throw new WorkflowInputConfigChangedError(headSha);
      if (facts.kind === "settled") {
        throw new Error("the attempt was settled before its charge — a new attempt is required");
      }
      if (facts.kind === "admission-missing") {
        throw new Error("the input decision disappeared — refusing the paid step");
      }
      if (facts.kind === "changed") {
        throw new Error("the input decision changed concurrently — retrying the review step");
      }
      // `already-ours`: the binding IS this configuration, but authority still
      // requires an unsettled, refusal-free attempt — the guarded charge below
      // is what proves it.
    }
    decisionDigest = providerConfig.digest;
  }
  if (segmentBilling) {
    // Proxy mode bills per serving segment inside the DO; the admission binding
    // still has to match this configuration and the launch claim freezes it.
    const bindingNow = (await readInputAdmission(db, ref.attemptId))?.providerConfigDigest;
    if (decisionDigest === undefined || bindingNow !== decisionDigest) {
      throw new WorkflowInputConfigChangedError(headSha);
    }
    return providerConfig.digest;
  }
  // Uncharged (original binding or just rebound): bill through the production
  // path under the decision guard, then run.
  await chargeUnchargedAttempt(deps, ref, level, headSha, usageWorkspaceId, decisionDigest);
  // A concurrent host may have rebound again OR charged a different decision:
  // proceed only when the durable usage row is OURS and the durable binding is
  // still the one this runner config was billed under.
  const ownCharge = await attemptChargeRecorded(deps, ref.attemptId);
  const bindingNow = (await readInputAdmission(db, ref.attemptId))?.providerConfigDigest;
  // An UNBOUND decision never counts as a match: the charge must have been
  // written under a digest that still equals the durable binding.
  const bindingMatches = decisionDigest !== undefined && bindingNow === decisionDigest;
  // ownCharge first: without a durable usage row there is no charge to word,
  // whatever the binding says.
  if (!ownCharge) throw new ConfigDecisionMovedError(ref.attemptId, false);
  if (!bindingMatches) throw new WorkflowInputConfigChangedError(headSha);
  return providerConfig.digest;
}

/** Measure the provider members the runner document will carry right now. */
export async function measureProviderConfig(
  modelOverrides: Record<string, string> | undefined,
  customProviders: readonly CustomProviderConsumerConfig[] | undefined,
  fallbackPlan?: FallbackPlan,
): Promise<ProviderConfigMeasure> {
  const json = runnerProviderConfigJson(modelOverrides, customProviders);
  return {
    bytes: new TextEncoder().encode(json).byteLength,
    // The frozen plan digest covers every bot's configuration and is the
    // capability record's digest, so proxy segment charging shares one identity.
    digest: fallbackPlan === undefined ? await sha256Hex(json) : fallbackPlan.configDigest,
  };
}

export async function admitAttemptInput(
  deps: ProcessDeps,
  ref: AttemptRef,
  prepared: PreparedAttempt,
  providerConfig: ProviderConfigMeasure | null = null,
): Promise<InputAdmission> {
  const db = deps.env.DB as unknown as D1Like;
  const recorded = await readInputRefusal(db, ref.attemptId);
  if (recorded !== null) {
    return { kind: "refused", failure: inputRefusalPhaseFailure(ref, recorded.headSha, recorded) };
  }
  const stored = await readStoredAdmission(deps, ref, providerConfig);
  if (stored.kind === "artifact") return { kind: "admitted", prepared: stored.prepared };
  if (stored.kind === "fault") throw new Error(stored.detail);
  if (stored.kind === "config-changed") {
    return { kind: "refused", failure: configChangedPhaseFailure(ref, stored.headSha) };
  }
  if (stored.kind === "overflow") {
    const overflow = { bytes: stored.bytes, limit: stored.limit, sections: stored.sections };
    const recorded = await recordInputRefusalAtomic(deps, ref, prepared.headSha, overflow, {
      onlyIfUncharged: true,
    });
    if (await attemptChargeRecorded(deps, ref.attemptId)) {
      // A charge raced the lookup: refuse with the post-charge classification
      // instead of a "Nothing was charged" record that is no longer true.
      return { kind: "refused", failure: configChangedPhaseFailure(ref, prepared.headSha) };
    }
    if (!recorded) throw new Error("the input refusal raced a concurrent writer — retrying the prepare step");
    return { kind: "refused", failure: inputRefusalPhaseFailure(ref, prepared.headSha, overflow) };
  }

  const inspection = inspectWorkflowInput(ref, prepared, WORKFLOW_INPUT_MAX_BYTES);
  if (inspection.kind === "unserializable") {
    throw new Error("the adoption input did not serialize — refusing the paid step");
  }
  // The artifact is not the whole document: provider configuration rides beside
  // it. Measure both against the transport BEFORE anything is charged, so an
  // admitted input can never fail the document guard after its charge.
  const providerConfigBytes = providerConfig?.bytes ?? 0;
  const documentOverflow =
    inspection.kind === "ok" && !documentFitsTransport(inspection.bytes, providerConfigBytes);
  if (inspection.kind === "overflow" || documentOverflow) {
    const overflow =
      inspection.kind === "overflow"
        ? inspection
        : {
            kind: "overflow" as const,
            bytes: inspection.bytes + providerConfigBytes,
            limit: inspection.limit,
            // The combined document is what did not fit; attribute the refusal
            // to the provider configuration rather than the artifact's heaviest
            // fields, which did fit on their own.
            sections: ["provider_config"],
          };
    await recordInputRefusalAtomic(deps, ref, prepared.headSha, overflow);
    return { kind: "refused", failure: inputRefusalPhaseFailure(ref, prepared.headSha, overflow) };
  }
  // Artifact FIRST, then the decision: a crash between them leaves an artifact
  // the next pass adopts (and records), never a decision with no bytes to run.
  // The platform's retention window is what makes a stored key publishable: a
  // key the sweep could already have selected is never pointed at.
  const { values: reconcile } = await getReconcileSettings(db as never);
  const written = await storeWorkflowInput(deps.env.REVIEW_INPUT_BUCKET, db, {
    attemptId: ref.attemptId,
    deliveryKey: deliveryKeyOf(ref.payload),
    json: inspection.json,
    dueMs: Date.now() + SETTLEMENT_ADOPTION_QUIET_MS,
    nowMs: Date.now(),
    retentionMs: reconcile.artifactsOrphanRetentionMs,
    deadlineMs: ref.deadlineMs,
    identity: {
      appId: ref.payload.botRef.appId,
      owner: ref.payload.owner,
      repo: ref.payload.repo,
      prNumber: ref.payload.pr_number,
      headSha: prepared.headSha,
      attemptId: ref.attemptId,
    },
  });
  if (written === "missing") {
    // Only an attempt that owns NO handoff can reach this (a bare pipeline call;
    // the Workflow creates the row before prepare). There is nothing to store on
    // and nothing that could adopt the attempt.
    if ((await readAttemptHandoffByAttempt(db, ref.attemptId)) !== null) {
      throw new Error("the attempt's adoption input could not be stored — refusing the paid step");
    }
    return { kind: "admitted", prepared };
  }
  if (written === "conflict" || written === "object-missing") {
    // Another writer stored different bytes first (adopt THEM, never ours), or
    // the row points at bytes nobody can produce (a store fault, never a
    // different-bytes conflict). The reader classifies both.
    const adopted = await readStoredAdmission(deps, ref, providerConfig);
    if (adopted.kind === "fault") throw new Error(adopted.detail);
    if (adopted.kind !== "artifact") throw new Error("the stored adoption input could not be adopted");
    return { kind: "admitted", prepared: adopted.prepared };
  }
  await recordInputAdmissionOnce(deps, ref, prepared, inspection, inspection.json, providerConfig, true);
  return { kind: "admitted", prepared };
}

/**
 * The attempt's stored artifact, decoded and (when a decision exists) matched
 * against its recorded digest. `null` means there is nothing durable yet.
 */
async function readStoredAdmission(
  deps: ProcessDeps,
  ref: AttemptRef,
  providerConfig: ProviderConfigMeasure | null,
): Promise<
  | { kind: "artifact"; prepared: PreparedAttempt }
  | { kind: "none" }
  | { kind: "config-changed"; headSha: string }
  | { kind: "overflow"; bytes: number; limit: number; sections: readonly string[] }
  | { kind: "fault"; detail: string }
> {
  const db = deps.env.DB as unknown as D1Like;
  const stored = await readWorkflowInput(deps.env.REVIEW_INPUT_BUCKET, db, ref.attemptId);
  const admission = await readInputAdmission(db, ref.attemptId);
  if (stored.kind !== "ok") {
    if (stored.kind === "fault") {
      return {
        kind: "fault",
        detail: `the admitted adoption input could not be read (${stored.fault}) — refusing the paid step`,
      };
    }
    if (admission !== null) {
      return {
        kind: "fault",
        detail: "the admitted adoption input is missing from the attempt — refusing the paid step",
      };
    }
    return { kind: "none" };
  }
  const json = stored.json;
  if (!stored.verified) {
    return {
      kind: "fault",
      detail: "the stored adoption input does not match its stored address — refusing the paid step",
    };
  }
  const handoff = await readAttemptHandoff(db, deliveryKeyOf(ref.payload));
  const decoded = decodeWorkflowInput(json, {
    attemptId: ref.attemptId,
    payload: ref.payload,
    deadlineMs: ref.deadlineMs,
    reviewedHeadSha: handoff?.reviewedHeadSha ?? null,
  });
  if (decoded === null) {
    return {
      kind: "fault",
      detail: "the stored adoption input does not round-trip to this attempt — refusing the paid step",
    };
  }
  const digest = await sha256Hex(json);
  const bytes = new TextEncoder().encode(json).byteLength;
  if (admission !== null) {
    if (admission.digest !== digest || admission.headSha !== decoded.prepared.headSha) {
      return {
        kind: "fault",
        detail: "the rebuilt adoption input does not match its admitted artifact — refusing the paid step",
      };
    }
    // The configuration the decision was charged with is part of the decision:
    // a replay that resolves a DIFFERENT one (or one that no longer fits) must
    // not take a paid step.
    if (providerConfig !== null && admission.providerConfigDigest === undefined) {
      // A legacy/unbound admission is not proof of the configuration it will be
      // charged under. The TRANSPORT fit is checked first: a configuration that
      // cannot fit is the same pre-charge refusal as a bound one, never a charge
      // followed by a review-step refusal.
      if (!documentFitsTransport(bytes, providerConfig.bytes)) {
        if (await attemptChargeRecorded(deps, ref.attemptId)) {
          // A charge raced this read: the post-charge classification is honest.
          return { kind: "config-changed", headSha: decoded.prepared.headSha };
        }
        return {
          kind: "overflow",
          bytes: bytes + providerConfig.bytes,
          limit: WORKFLOW_INPUT_MAX_BYTES,
          sections: ["provider_config"],
        };
      }
      // Bind the ACTUAL measured configuration first, so the charge (and every
      // later replay) carries a real digest.
      const rebound = await rebindInputAdmission(db, {
        attemptId: ref.attemptId,
        priorProviderConfigDigest: null,
        admission: {
          ...admission,
          providerConfigBytes: providerConfig.bytes,
          providerConfigDigest: providerConfig.digest,
        },
        nowMs: Date.now(),
      });
      if (rebound) return { kind: "artifact", prepared: decoded.prepared };
      const facts = await rereadDecisionFacts(deps, ref, providerConfig);
      if (facts.kind === "charged") {
        return { kind: "config-changed", headSha: decoded.prepared.headSha };
      }
      if (facts.kind === "already-ours") return { kind: "artifact", prepared: decoded.prepared };
      if (facts.kind === "settled") {
        return { kind: "fault", detail: "the attempt was settled before its charge — refusing the paid step" };
      }
      if (facts.kind === "admission-missing") {
        return { kind: "fault", detail: "the input decision disappeared — refusing the paid step" };
      }
      return { kind: "fault", detail: "the input decision changed concurrently — retrying the prepare step" };
    }
    if (providerConfig !== null) {
      const binding = configBindingState(admission, providerConfig);
      if (binding !== "ok") {
        // NEITHER kind infers payment from the admission: only durable charge
        // evidence makes the attempt "already charged".
        if (!(await attemptChargeRecorded(deps, ref.attemptId))) {
          if (binding === "overflow") {
            return {
              kind: "overflow",
              bytes: admission.bytes + providerConfig.bytes,
              limit: WORKFLOW_INPUT_MAX_BYTES,
              sections: ["provider_config"],
            };
          }
          // Changed but fitting and never charged: the approved bytes still fit,
          // so the attempt may proceed — and the decision is REBOUND to the
          // configuration this charge will actually use. A lost rebind means a
          // charge appeared since the read: the post-charge rule applies.
          const rebound = await rebindInputAdmission(db, {
            attemptId: ref.attemptId,
            priorProviderConfigDigest: admission.providerConfigDigest ?? null,
            admission: {
              ...admission,
              providerConfigBytes: providerConfig.bytes,
              providerConfigDigest: providerConfig.digest,
            },
            nowMs: Date.now(),
          });
          if (rebound) return { kind: "artifact", prepared: decoded.prepared };
          // A lost CAS is NOT proof of a charge: re-read the durable facts.
          const facts = await rereadDecisionFacts(deps, ref, providerConfig);
          if (facts.kind === "charged") {
            return { kind: "config-changed", headSha: decoded.prepared.headSha };
          }
          if (facts.kind === "already-ours") return { kind: "artifact", prepared: decoded.prepared };
          if (facts.kind === "settled") {
            return {
              kind: "fault",
              detail: "the attempt was settled before its charge — refusing the paid step",
            };
          }
          if (facts.kind === "admission-missing") {
            return { kind: "fault", detail: "the input decision disappeared — refusing the paid step" };
          }
          return {
            kind: "fault",
            detail: "the input decision changed concurrently — retrying the prepare step",
          };
        }
        return { kind: "config-changed", headSha: decoded.prepared.headSha };
      }
    }
    return { kind: "artifact", prepared: decoded.prepared };
  }
  // An artifact without a decision: record the decision for THESE bytes.
  if (bytes > WORKFLOW_INPUT_MAX_BYTES) {
    // Bytes above the platform ceiling are a deterministic refusal, not a
    // retryable fault: nothing runs and nothing is charged.
    return { kind: "overflow", bytes, limit: WORKFLOW_INPUT_MAX_BYTES, sections: ["artifact"] };
  }
  // This window can still precede a charge, so the ACTUAL configuration must fit
  // BEFORE the decision (and the charge that follows it) is taken.
  if (providerConfig !== null && !documentFitsTransport(bytes, providerConfig.bytes)) {
    return { kind: "overflow", bytes: bytes + providerConfig.bytes, limit: WORKFLOW_INPUT_MAX_BYTES, sections: ["provider_config"] };
  }
  const shape = await describeStoredReviewInput(db, ref.attemptId);
  await recordInputAdmissionOnce(
    deps,
    ref,
    decoded.prepared,
    { bytes, limit: WORKFLOW_INPUT_MAX_BYTES },
    json,
    providerConfig,
    shape?.kind === "manifest",
  );
  return { kind: "artifact", prepared: decoded.prepared };
}

/**
 * Whether THIS configuration is the one the decision was charged with and still
 * fits beside the admitted artifact. An unbound decision (written before the
 * binding) is accepted only when the document still fits. Both failure kinds are
 * POST-charge conditions, so neither may claim that nothing was charged.
 */
export function configBindingState(
  admission: KnownInputAdmission,
  providerConfig: ProviderConfigMeasure,
): "ok" | "changed" | "overflow" {
  if (!documentFitsTransport(admission.bytes, providerConfig.bytes)) return "overflow";
  if (admission.providerConfigDigest === undefined) return "ok";
  return admission.providerConfigDigest === providerConfig.digest &&
    admission.providerConfigBytes === providerConfig.bytes
    ? "ok"
    : "changed";
}

/** The terminal record for a post-charge configuration change. */
function configChangedPhaseFailure(ref: AttemptRef, headSha: string): PhaseFailure {
  const failure = phaseFailureRecord(
    {
      phase: "prepare",
      stage: "pipeline",
      headSha,
      runnerReturned: false,
      tier: ref.level,
      budgetMs: 0,
      changedLines: null,
      sendAttemptPublicationId: null,
    },
    new WorkflowInputConfigChangedError(headSha),
  );
  if (failure === null) throw new Error("the config-changed refusal produced no phase record");
  return failure;
}

/** Record the admission once; a write that cannot prove the decision is a fault. */
async function recordInputAdmissionOnce(
  deps: ProcessDeps,
  ref: AttemptRef,
  prepared: PreparedAttempt,
  measurements: { bytes: number; limit: number },
  json: string,
  providerConfig: ProviderConfigMeasure | null,
  /**
   * Whether the stored shape is a MANIFEST. A legacy inline/whole-object row
   * gets NO summary: the review callback must full-load it exactly as before,
   * never demand a pointer or a descriptor it does not have.
   */
  manifestStored: boolean,
): Promise<void> {
  const db = deps.env.DB as unknown as D1Like;
  const manifest = manifestStored
    ? await planReviewInputManifest({
        attemptId: ref.attemptId,
        headSha: prepared.headSha,
        bytes: new TextEncoder().encode(json),
      })
    : null;
  const recorded = await recordInputAdmission(db, {
    attemptId: ref.attemptId,
    admission: {
      code: "review.input.admitted",
      headSha: prepared.headSha,
      bytes: measurements.bytes,
      limit: measurements.limit,
      digest: await sha256Hex(json),
      ...(manifest === null
        ? {}
        : {
            runnerSummary: {
              ...reviewExecutionSummaryOf(prepared),
              manifestBytes: new TextEncoder().encode(manifest.json).byteLength,
              manifestDigest: await sha256Hex(manifest.json),
            },
          }),
      ...(providerConfig === null
        ? {}
        : { providerConfigBytes: providerConfig.bytes, providerConfigDigest: providerConfig.digest }),
    },
    nowMs: Date.now(),
  });
  if (!recorded && (await readInputAdmission(db, ref.attemptId)) === null) {
    if ((await readAttemptHandoffByAttempt(db, ref.attemptId)) !== null) {
      throw new Error("the input admission was not recorded on the attempt — retrying the prepare step");
    }
  }
}

/**
 * Decode and VALIDATE a stored snapshot against the attempt it claims to be.
 * Anything that does not round-trip to the same attempt, head and version is a
 * refusal: adoption never guesses an input.
 */
export function decodeWorkflowInput(
  json: string,
  expect: {
    attemptId: string;
    payload: ReviewJobPayload;
    deadlineMs: number | null;
    /**
     * The handoff's authoritative reviewed head. When recorded it is the
     * identity, whatever the payload says (an event head can go stale while the
     * checkout reviews the live one); otherwise the payload head stands.
     */
    reviewedHeadSha?: string | null;
  },
): WorkflowInputSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const candidate = parsed as Partial<WorkflowInputSnapshot>;
  if (candidate.version !== WORKFLOW_INPUT_VERSION) return null;
  if (typeof candidate.ref !== "object" || candidate.ref === null) return null;
  if (typeof candidate.prepared !== "object" || candidate.prepared === null) return null;
  if (candidate.ref.attemptId !== expect.attemptId) return null;
  const snapshotHead = candidate.prepared.headSha;
  if (typeof snapshotHead !== "string" || snapshotHead === "") return null;
  const snapshotPayload = candidate.ref.payload;
  if (typeof snapshotPayload !== "object" || snapshotPayload === null) return null;
  // The snapshot's identity must MATCH THE AUTHORITATIVE ROW in every field
  // collect/publish would use. A mismatch is refused here, before any host is
  // hydrated and before anything is collected or cleaned up.
  const same = (a: unknown, b: unknown): boolean => a === b;
  if (!same(snapshotPayload.botRef?.appId, expect.payload.botRef?.appId)) return null;
  if (!same(snapshotPayload.targetId, expect.payload.targetId)) return null;
  if (!same(snapshotPayload.installation_id, expect.payload.installation_id)) return null;
  if (!same(snapshotPayload.owner, expect.payload.owner)) return null;
  if (!same(snapshotPayload.repo, expect.payload.repo)) return null;
  if (!same(snapshotPayload.pr_number, expect.payload.pr_number)) return null;
  if (!same(snapshotPayload.head_sha ?? null, expect.payload.head_sha ?? null)) return null;
  // The reviewed head the prepare phase recorded on the authoritative row is
  // the authority: a delivery whose payload head went stale still checked out
  // (and snapshotted) the head the attempt actually reviewed. Without that
  // record the payload head is the only identity there is, and when neither
  // exists nothing names the commit.
  const reviewedHead = expect.reviewedHeadSha ?? null;
  if (reviewedHead !== null) {
    if (snapshotHead !== reviewedHead) return null;
  } else if (expect.payload.head_sha == null || snapshotHead !== expect.payload.head_sha) {
    return null;
  }
  if (typeof candidate.ref.deadlineMs !== "number") return null;
  if (expect.deadlineMs === null) {
    // No authoritative deadline means the row cannot name the attempt.
    return null;
  }
  if (candidate.ref.deadlineMs !== expect.deadlineMs) {
    // The frozen deadline is part of the attempt's identity, not a hint.
    return null;
  }
  // The structural fields collect reads: a corrupt snapshot must be refused
  // HERE, never discovered halfway through building a publication.
  const prepared = candidate.prepared;
  if (typeof prepared.diffText !== "string") return null;
  if (prepared.lineCommentDiffPrefix !== undefined && typeof prepared.lineCommentDiffPrefix !== "string") {
    return null;
  }
  if (!Array.isArray(prepared.targets)) return null;
  if (!Array.isArray(prepared.catalogExcluded)) return null;
  if (!Array.isArray(prepared.budgetExcluded)) return null;
    if (prepared.reviewPolicy !== undefined) {
      const policy = parseReviewPolicyInput(prepared.reviewPolicy);
      if (!policy.ok) return null;
      prepared.reviewPolicy = policy.value;
    }
  if (prepared.prChangedPaths !== undefined) {
    if (
      !Array.isArray(prepared.prChangedPaths) ||
      prepared.prChangedPaths.some((path) => typeof path !== "string" || path.trim() === "" || /[\r\n]/.test(path))
    ) {
      return null;
    }
    prepared.prChangedPaths = sanitizeChangedPaths(prepared.prChangedPaths);
  }
  if (prepared.ciStatus !== undefined && !isCiStatus(prepared.ciStatus)) return null;
  if (prepared.gateFloor !== undefined) {
    if (!isCheckMinScoreValue(prepared.gateFloor)) return null;
  }
  if (prepared.reviewGate !== undefined && prepared.reviewGate !== null) {
    const gate = prepared.reviewGate as unknown as Record<string, unknown>;
    if (
      typeof gate.minScore !== "number" ||
      !Number.isFinite(gate.minScore) ||
      !Array.isArray(gate.passVerdicts) ||
      !gate.passVerdicts.every((verdict) => typeof verdict === "string") ||
      (gate.minConfidence !== undefined &&
        gate.minConfidence !== null &&
        (typeof gate.minConfidence !== "number" || !Number.isFinite(gate.minConfidence)))
    ) {
      return null;
    }
  }
  if (prepared.priorFindings !== undefined) {
    const priorFindings = validatePriorFindings(prepared.priorFindings);
    if (!priorFindings.ok) return null;
    prepared.priorFindings = priorFindings.findings;
  }
  if (typeof prepared.runnerDeadlineMs !== "number") return null;
  if (typeof candidate.ref.attemptId !== "string") return null;
  if (typeof candidate.ref.payload !== "object" || candidate.ref.payload === null) return null;
  return { version: WORKFLOW_INPUT_VERSION, ref: candidate.ref, prepared: candidate.prepared };
}

/**
 * The scheduled host's adoption entry: the SAME journal resolution, collect and
 * publish the live settlement uses. It never prepares, reviews or resolves a
 * runner config, so it cannot pay again.
 */
export async function adoptStoredResult(
  deps: ProcessDeps,
  ref: AttemptRef,
  prepared: PreparedAttempt,
  options: { adoptionToken?: { owner: string; untilMs: number | null }; finalizeOnly?: boolean } = {},
): Promise<SettlementConclusion> {
  // The scheduled lane CLAIMED the fence for this due instant: it is the holder.
  const adopted = await adoptPersistedResult(deps, ref, prepared, {
    liveOwnership: false,
    finalizeOnly: options.finalizeOnly,
    ...(options.adoptionToken === undefined ? {} : { adoptionToken: options.adoptionToken }),
  });
  // The launch row is THIS adoption's own read: the fence it states, and the
  // persisted instant it reports, come from that row — never a synthetic one.
  const { launch, unreadable } = await readLaunchFence(deps, ref.attemptId);
  if (adopted.outcome !== null) {
    const fence = settlementFenceOf(unreadable ? "unreadable" : launch);
    return {
      outcome: adopted.outcome,
      adopted: true,
      fence,
      persistedAtMs: fence.persistedAtMs,
      errorClass: null,
      discharge: adopted.discharge,
      adoptionRetryable: adopted.retryable,
    };
  }
  if (adopted.failure !== null) {
    // A TYPED collect/publish failure is a classification, not a transient
    // fault: the existing settlement owns it (row, Check, claim stamp). Only an
    // untyped fault keeps the result adoptable for a later pass.
    return await settleAttemptFailureResult(deps, ref, adopted.failure, reviewExecutionSummaryOf(prepared), {
      adoptPersisted: false,
      prepared,
    });
  }
  return {
    outcome: { kind: "unknown" },
    adopted: true,
    fence: settlementFenceOf("unreadable"),
    persistedAtMs: null,
    errorClass: null,
    discharge: adopted.discharge,
    adoptionRetryable: adopted.retryable,
  };
}

/** What one settlement concluded, and the facts its boundary needs to state it. */
export type SettlementConclusion = {
  outcome: ProcessOutcome;
  /** The settlement published an already-persisted paid result (never a retry). */
  adopted: boolean;
  /** The launch fence this settlement itself read (never a second decode). */
  fence: SettlementFence;
  /**
   * The paid result's persisted instant as the fence read it, or null when no
   * launch row proved one. The owed diagnostic states THIS, never epoch 0.
   */
  persistedAtMs: number | null;
  /** The sanitized failure class, or null when nothing could be proven clean. */
  errorClass: string | null;
  /** What the delivery discharged; `discharged: false` means work is still owed. */
  discharge: PublishDischarge;
  /** Adoption stopped on a transient pre-journal fault: one bounded retry is owed. */
  adoptionRetryable: boolean;
  /** THIS settlement pass inserted the failure row (never "a row exists"). */
  failureRowInserted?: boolean;
};

async function refundRecordedPlatformFault(deps: ProcessDeps, attemptId: string): Promise<void> {
  const db = deps.env.DB as unknown as D1Like;
  const code = await readRecordedFailureCode(db, attemptId);
  if (!isAutoRefundFailureCode(code)) return;
  await refundPlatformFaultExecution(db, { attemptId, failureCode: code });
}

export async function settleAttemptFailure(
  deps: ProcessDeps,
  ref: AttemptRef,
  failure: PhaseFailure,
  prepared: PreparedAttempt | null,
  options: { adoptPersisted?: boolean } = {},
): Promise<ProcessOutcome> {
  return (
    await settleAttemptFailureResult(
      deps,
      ref,
      failure,
      prepared === null ? null : reviewExecutionSummaryOf(prepared),
      { ...options, prepared },
    )
  ).outcome;
}

/**
 * `settleAttemptFailure` plus the facts its Workflow boundary needs: whether the
 * settlement actually discharged its work, and whether a persisted result can
 * still be adopted by a retry.
 */
export async function settleAttemptFailureResult(
  deps: ProcessDeps,
  ref: AttemptRef,
  failure: PhaseFailure,
  summaryOrPrepared: ReviewExecutionSummary | PreparedAttempt | null,
  options: {
    /** A legacy caller that already holds the full snapshot. */
    prepared?: PreparedAttempt | null;
    adoptPersisted?: boolean;
    /**
     * The scheduled expiry path: the failure row + mark go through ONE guarded
     * batch that re-proves the adoption shape (and THIS host's claim token) at
     * write time. Normal settlement never passes this.
     */
    expiry?: { expectedNextAttemptMs: number };
  } = {},
): Promise<SettlementConclusion> {
  const summary =
    summaryOrPrepared === null
      ? null
      : "recheckPresent" in summaryOrPrepared
        ? summaryOrPrepared
        : reviewExecutionSummaryOf(summaryOrPrepared);
  const heldPrepared =
    options.prepared ??
    (summaryOrPrepared === null || "recheckPresent" in summaryOrPrepared ? null : summaryOrPrepared);
  // The launch row is read BEFORE any failure classification: a `persisted` row
  // means the paid result is durable, so the failure settles into collecting
  // that result instead of into a failure row and a failed Check.
  const { launch, unreadable } = await readLaunchFence(deps, ref.attemptId);
  let fence = settlementFenceOf(unreadable ? "unreadable" : launch);
  if (fence.launch === "persisted") {
    // A result that owns a stored input is the scheduled adoption lane's, not
    // the generic incomplete lane's. Legacy rows (no pointer) keep the
    // incomplete-settlement owner.
    let read: { value: ReviewInputRead } | null = null;
    try {
      read = await boundedBestEffort(
        readWorkflowInput(deps.env.REVIEW_INPUT_BUCKET, deps.env.DB, ref.attemptId),
        500,
      );
    } catch {
      // A rejected lookup is UNAVAILABLE: it must not escape the owed path and
      // must never be reported as the generic lane's.
      read = null;
    }
    if (read === null) {
      // UNAVAILABLE is not "absent": nobody observed which lane owns it.
      fence = { ...fence, owner: "unobserved" };
    } else if (read.value.kind !== "absent") {
      // A pointer whose bytes cannot be read is still the adoption lane's row:
      // ownership is the durable pointer, and that lane is the one that must
      // conclude the artifact.
      fence = { ...fence, owner: "adoption-lane" };
    }
  }
  if (unreadable) {
    // Nothing may be published, concluded or released from a fence nobody
    // observed: the attempt stays owed, and the Workflow states it as such.
    deps.log.warn(
      {
        ...payloadIdentityFields(ref.payload),
        attempt_id: ref.attemptId,
        event: "review_unresolved",
        error_code: failureCodeOf(failure),
      },
      "review unresolved: the launch fence could not be read after a bounded retry — the settlement concluded nothing and released nothing",
    );
    return {
      outcome: { kind: "unknown" },
      adopted: false,
      fence,
      persistedAtMs: fence.persistedAtMs,
      errorClass: null,
      discharge: { discharged: true },
      adoptionRetryable: false,
    };
  }
  const launchJudgement = launchVerdict(launch);
  let retryable = false;
  const failureCode = failureCodeOf(failure);
  // A coordinator preemption owns the attempt's conclusion: even a result that
  // persisted before the fence learned it was superseded is never published.
  const preempted =
    failureCode === "review.superseded.preempted" || failureCode === "review.runner.unresponsive";
  if (
    options.adoptPersisted !== false &&
    (summary !== null || heldPrepared !== null) &&
    !preempted &&
    // Only the paid step's own failure is adopted: `collect`/`publish` have
    // already concluded (or are re-throwing) their own outcome, and an
    // `unknown` failure is the workflow's "unobserved" verdict, not a paid result.
    failure.class === "failure" &&
    failure.phase === "review" &&
    launchJudgement.kind === "persisted"
  ) {
    // Adoption genuinely needs the full snapshot, so it loads it here rather
    // than making the tradeoff hold the bytes for a failure path.
    let prepared = heldPrepared;
    if (prepared === null) {
      try {
        const admission = await readInputAdmission(deps.env.DB as unknown as D1Like, ref.attemptId);
        prepared =
          admission === null
            ? null
            : await loadAdmittedArtifact(deps, ref, {
                attemptId: ref.attemptId,
                headSha: admission.headSha,
                bytes: admission.bytes,
                digest: admission.digest,
              });
      } catch {
        // The persisted result exists but cannot be read: keep the attempt owed
        // rather than settling a result nobody observed.
        return {
          outcome: { kind: "unknown" },
          adopted: false,
          fence,
          persistedAtMs: fence.persistedAtMs,
          errorClass: null,
          discharge: { discharged: true },
          adoptionRetryable: true,
        };
      }
    }
    if (prepared === null) {
      return {
        outcome: { kind: "unknown" },
        adopted: false,
        fence,
        persistedAtMs: fence.persistedAtMs,
        errorClass: null,
        discharge: { discharged: true },
        adoptionRetryable: true,
      };
    }
    const adopted = await adoptPersistedResult(deps, ref, prepared);
    retryable = adopted.retryable;
    if (adopted.outcome !== null) {
      return {
        outcome: adopted.outcome,
        adopted: true,
        fence,
        persistedAtMs: fence.persistedAtMs,
        errorClass: null,
        discharge: adopted.discharge,
        adoptionRetryable: retryable,
      };
    }
    if (adopted.failure !== null) failure = adopted.failure;
    if (!adopted.discharge.discharged) {
      const settled = await settleAttemptFailureCore(deps, ref, failure, launch, launchJudgement, options.expiry);
      return {
        outcome: settled.outcome,
        adopted: false,
        fence,
        persistedAtMs: fence.persistedAtMs,
        errorClass: settled.errorClass,
        discharge: adopted.discharge,
        adoptionRetryable: retryable,
      };
    }
  }
  const settled = await settleAttemptFailureCore(deps, ref, failure, launch, launchJudgement, options.expiry);
  return {
    outcome: settled.outcome,
    adopted: false,
    fence,
    persistedAtMs: fence.persistedAtMs,
    errorClass: settled.errorClass,
    discharge: { discharged: true },
    adoptionRetryable: retryable,
    failureRowInserted: settled.failureRowInserted,
  };
}

async function settleAttemptFailureCore(
  deps: ProcessDeps,
  ref: AttemptRef,
  failure: PhaseFailure,
  launch: ReviewLaunchState | null,
  launchJudgement: LaunchVerdict,
  expiry?: { expectedNextAttemptMs: number },
): Promise<{ outcome: ProcessOutcome; errorClass: string | null; failureRowInserted?: boolean }> {
  const { payload, level, attemptId, githubAppId } = ref;
  const code = failureCodeOf(failure);
  const summary = FAILURE_SUMMARIES[code];
  const markSettled = async (landed: readonly SettlementEffect[]): Promise<void> => {
    try {
      await settleAttemptIfDischarged(deps.env.DB, { attemptId, landed }, Date.now());
    } catch (markErr) {
      const detail = markErr instanceof Error ? markErr.message : String(markErr);
      deps.log.warn(
        { ...payloadIdentityFields(payload), attempt_id: attemptId },
        `settle-once mark write failed — a replay will settle again: ${detail}`,
      );
      emitStoreFault(deps, attemptId, "attempt_settlement", "write", detail);
    }
  };
  // Every result states which fault class it settled under: the owed diagnostic
  // reuses that sanitized value instead of re-reading the failure text.
  const done = (outcome: ProcessOutcome): { outcome: ProcessOutcome; errorClass: string | null } => ({
    outcome,
    errorClass: sanitizedErrorClass ?? null,
  });
  if (failure.class === "moved-head") {
    await markSettled(["skip"]);
    await releaseManualRerunClaimForPayload(deps.env.DB, payload, "superseded", deps.log);
    return { outcome: { kind: "ok" }, errorClass: null };
  }
  // The sealed credential set is read ONCE per settlement, lazily. Exact
  // redaction runs FIRST: the shape pass rewriting a credential's prefix would
  // destroy the verbatim match the exact pass needs. `null` means the set
  // exists but cannot be opened — and then NOTHING derived from the raw text
  // may be written anywhere, because nothing can be proven clean.
  let secretsMemo: Promise<string[] | null> | undefined;
  const secretsOnce = (): Promise<string[] | null> => {
    secretsMemo ??= sealedSecretValues(deps, attemptId);
    return secretsMemo;
  };
  const sanitize = async (text: string): Promise<string | null> => {
    const secrets = await secretsOnce();
    if (secrets === null) return null;
    return redactSecrets(redactExactSecrets(text, secrets));
  };
  const sanitizedMessage = await sanitize(failure.message);
  if (sanitizedMessage === null) {
    // Nothing derived from the failure can be proven clean, so only fixed text
    // is written: the operator sees why the attempt stays unknown, and the
    // reconciler can say the same after the window. A storage fault here never
    // changes the outcome — unknown is already the honest answer.
    deps.log.warn(
      {
        ...payloadIdentityFields(payload),
        attempt_id: attemptId,
        event: "review_unresolved",
        reason: "sealed-secrets-unopenable",
        error_code: code,
        phase: failure.phase,
        stage: failure.stage,
      },
      "review unresolved: the sealed credential set could not be opened — the failure detail is withheld; the settlement concluded nothing and released nothing",
    );
    emitSettlementPath(deps, attemptId, failure, "unresolved", {
      error_code: code,
      detail:
        "the sealed credential set could not be opened — the failure detail is withheld; the settlement concluded nothing and released nothing",
    });
    try {
      if (!(await attemptFailureStoryExists(deps.env.DB, attemptId))) {
        await recordAttemptObservation(deps.env.DB, {
          attemptId,
          observation: { code, message: SEALED_SETTLEMENT_OBSERVATION_MESSAGE },
          nowMs: Date.now(),
        });
      }
    } catch (recordErr) {
      const recordDetail = recordErr instanceof Error ? recordErr.message : String(recordErr);
      deps.log.warn(
        { ...payloadIdentityFields(payload), attempt_id: attemptId, event: "review_unresolved", reason: "sealed-secrets-unopenable" },
        `the sealed set's observation could not be recorded (the attempt stays unknown): ${recordDetail}`,
      );
      emitStoreFault(deps, attemptId, "attempt_observation", "mixed", recordDetail);
    }
    return { outcome: { kind: "unknown" }, errorClass: null };
  }
  const sanitizedErrorClass =
    failure.errorClass === undefined ? undefined : ((await sanitize(failure.errorClass)) ?? undefined);
  // The log sink is a durable surface too: the stage token joins the log fields
  // ONLY as its exact-redacted self, and when nothing can be proven clean the
  // field is omitted rather than shape-redacted on hope.
  const sanitizedLastStage =
    failure.lastStage === undefined ? undefined : ((await sanitize(failure.lastStage)) ?? undefined);
  const detail =
    code === "review.internal.unclassified"
      ? internalFailureDetail({
          phase: failure.phase,
          stage: failure.stage,
          errorClass: sanitizedErrorClass,
          message: sanitizedMessage,
          lastStage: sanitizedLastStage ?? undefined,
          attemptId,
        })
      : sanitizedMessage;
  const headSha = failure.headSha;
  const sandboxId = attemptSandboxId(attemptId);
  const fields = headSha === null ? undefined : attemptFields(payload, level, attemptId, headSha);
  const baseFields: ConsumerLogFields | undefined = undefined;
  const lifecycleScope = scopeOf(payload);
  const sendAttempt =
    "sendAttemptPublicationId" in failure && failure.sendAttemptPublicationId !== null
      ? { publicationId: failure.sendAttemptPublicationId }
      : null;
  // A resumed step has no in-memory settlement. Only the DETERMINISTIC input
  // refusal and a coordinator preemption — both of which must conclude the
  // Check they already claimed before the host settled them — re-adopt the
  // attempt's FROZEN identity; every other failure class keeps its existing
  // rule (an in-memory settlement or nothing), so an unrelated head-bearing
  // failure can never adopt a Check.
  const check =
    maybeSettlement(deps, attemptId) ??
    ((code === "review.input.oversized" ||
      code === "review.superseded.preempted" ||
      code === "review.runner.unresponsive") &&
    headSha !== null
      ? await settlementFor(deps, ref, headSha)
      : undefined);
  const sandboxMayExist = launch !== null;
  const runnerStartedAt = launch !== null && "launchedAtMs" in launch ? launch.launchedAtMs : undefined;
  const elapsed = runnerStartedAt === undefined ? {} : { elapsed_ms: Date.now() - runnerStartedAt };
  const paidStateObserved = failure.runnerReturned;
  const outcomeUnobservable =
    launchJudgement.kind === "unrecognised" ||
    (launchJudgement.kind === "paid-unknown" && !paidStateObserved);
  /**
   * Recording is INDEPENDENT of the retention veto below: a returned runner means
   * the paid child is provably gone, so nothing has to be held — but the cause a
   * read lost AFTER that return is still the only evidence of what the failing
   * read was, and it would otherwise be replaced by the reconciler's generic
   * sentence (docs/specs/architecture/review-budget.md).
   */
  const recordObservation = async (): Promise<void> => {
    const observedMessage = detail;
    // A stage token is free text the runner produced: it enters the same exact
    // pass as everything else, and when nothing can be proven clean it is
    // omitted entirely rather than shape-redacted and hoped for.
    const messageWithStage =
      sanitizedLastStage === undefined || sanitizedLastStage === null || sanitizedLastStage === ""
        ? observedMessage
        : `${observedMessage} (last stage: ${sanitizedLastStage})`;
    const sanitizedCause = failure.cause === undefined ? undefined : await sanitize(failure.cause);
    const observedCause =
      failure.cause === undefined
        ? undefined
        : sanitizedCause === null || sanitizedCause === undefined
          ? undefined
          : sanitizedCause.length <= 500
            ? sanitizedCause
            : `${sanitizedCause.slice(0, 499)}…`;
    try {
      if (await attemptFailureStoryExists(deps.env.DB, attemptId)) return;
      await recordAttemptObservation(deps.env.DB, {
        attemptId,
        observation: {
          code,
          message: messageWithStage,
          ...(observedCause === undefined ? {} : { cause: observedCause }),
        },
        nowMs: Date.now(),
      });
    } catch (recordErr) {
      const recordDetail = recordErr instanceof Error ? recordErr.message : String(recordErr);
      deps.log.warn(
        {
          ...(fields ?? { ...(baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId }),
          event: "review_unresolved",
        },
        `the unobservable outcome's cause could not be recorded (the attempt stays unknown): ${recordDetail}`,
      );
      emitStoreFault(deps, attemptId, "attempt_observation", "mixed", recordDetail);
    }
  };
  if (outcomeUnobservable) {
    await recordObservation();
    deps.log.warn(
      {
        ...(fields ?? { ...(baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId }),
        event: "review_unresolved",
        error_code: code,
        attempt_id: attemptId,
        ...lastStageField(sanitizedLastStage),
      },
      `review unresolved: ${detail} — the launch row records no readable paid outcome (${launchJudgement.kind}), so the settlement concluded nothing and released nothing`,
    );
    emitSettlementPath(deps, attemptId, failure, "unobservable", {
      error_code: code,
      detail: `the launch row records no readable paid outcome (${launchJudgement.kind})`,
    });
    return done({ kind: "unknown" });
  }
  let durableOutcome = false;
  let failureRowInserted: boolean | undefined;
  const usageWorkspaceId: string | undefined = ref.usageWorkspaceId;
  /**
   * Record the terminal failure. With the paid state observed, the failure row,
   * the launched→failed transition and any attributable usage land in ONE batch;
   * without it, the launch stays `launched` and only today's row is written.
   */
  const settleFailureRecord = async (input: ReviewFailureInput): Promise<boolean> => {
    if (!paidStateObserved) {
      await deps.failureStore.record(input);
      return true;
    }
    const db = deps.env.DB as unknown as D1Like;
    const now = Date.now();
    const results = await db.batch(
      terminalSettlementStatements(db, {
        failureRow: settlementFailureRowStatement(db, input, attemptId),
        launchFailed: recordReviewFailureStatement(db, attemptId, now),
        usage:
          failure.tokenUsage === undefined || usageWorkspaceId === undefined
            ? null
            : {
                attemptId,
                targetId: payload.targetId,
                workspaceId: usageWorkspaceId,
                occurredAt: new Date(now).toISOString(),
                buckets: failure.tokenUsage,
              },
      }),
    );
    return (
      results[0]?.meta.changes === 1 ||
      (await db.prepare("SELECT 1 AS present FROM review_failures WHERE id = ?").bind(attemptId).first()) !== null
    );
  };
  /**
   * Give this invocation the Check authority its conclusion needs. A claim made
   * inside the attempt's frozen deadline holds a lease capped AT that instant,
   * so past it every fenced write is refused: the settlement exchange (or, when
   * nothing was claimed yet, the row this delivery attached) is what lets the
   * Check carry this attempt's own category instead of waiting for a generic
   * close. Applies to every failure class that owes a conclusion, not to the
   * budget stop alone.
   */
  const claimCheckForConclusion = async (): Promise<void> => {
    if (deps.checks === undefined || check === undefined || lifecycleScope === undefined || headSha === null) {
      return;
    }
    if (check.handle === null && !check.claimAttempted) {
      // Minting over a TERMINAL generation of this attempt key would publish a
      // SECOND, user-visible Check for work that is already concluded. The
      // refusal is ATOMIC in the claim INSERT (`noTerminal`), so a
      // terminalization racing this read cannot be overwritten; the read below
      // is only the cheap early exit that skips a doomed mint. A terminal row
      // this invocation minted comes with a handle, so the branch cannot see
      // one.
      const key = checkKeyOf(payload, headSha);
      if (key !== null) {
        let latest: LatestCheckForKey | null;
        try {
          latest = await readLatestCheckForKey(deps.env.DB, key);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          deps.log.warn(
            { ...(fields ?? payloadIdentityFields(payload)), attempt_id: attemptId },
            `check generation read failed (nothing is claimed over an unknown terminal state): ${detail}`,
          );
          emitStoreFault(deps, attemptId, "review_checks", "read", detail);
          return;
        }
        if (latest !== null && latest.terminalMs !== null) return;
      }
      check.claimAttempted = true;
      await check.begin(lifecycleScope, githubAppId, headSha, undefined, { noTerminal: true });
    }
    if (check.handle === null || check.handle.lease.untilMs <= Date.now()) {
      await check.beginForSettlement(lifecycleScope, githubAppId, headSha);
    }
  };
  if (failure.class === "budget") {
    const budgetOutcome = failure.outcome;
    // A preparation stop can land after its own claim's lease died (or before
    // any claim at all). The Check authority comes FIRST, so the typed fact
    // below has an exact Check to be read through; then freeze that Check's own
    // pair and persist the fact BEFORE the live terminalization.
    await claimCheckForConclusion();
    // The typed stop is persisted before the failure row and the Check's live
    // conclusion: recovery reads it through the frozen pair, so a failed write
    // must stop this settlement at that point. Only "already recorded" / "no
    // row" continues (false); no exact association means the fact is not
    // attributable and is not written.
    if (await establishStopAssociation(deps, attemptId, check)) {
      const recorded = await recordKnownStop(deps.env.DB, {
        attemptId,
        // `failure.class === "budget"` fixes the code to one of this pair.
        stop: { code: code as KnownStop["code"], limitedBy: budgetOutcome.limitedBy, budgetOutcome },
        nowMs: Date.now(),
      });
      if (!recorded) {
        deps.log.warn(
          { ...(baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId, attempt_id: attemptId },
          "known stop not recorded: no handoff row carries this attempt, or one is already recorded",
        );
        emitSettlementPath(deps, attemptId, failure, "stop_unrecorded", {
          error_code: code,
          reason: "no_handoff_or_already_recorded",
          detail: "no handoff row carries this attempt, or one is already recorded",
        });
      }
    } else {
      deps.log.warn(
        { ...(baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId, attempt_id: attemptId },
        "known stop not recorded: this attempt owns no Check row and has no frozen Check pair to attribute it to",
      );
      emitSettlementPath(deps, attemptId, failure, "stop_unrecorded", {
        error_code: code,
        reason: "no_check_pair",
        detail: "this attempt owns no Check row and has no frozen Check pair to attribute it to",
      });
    }
    const budgetDetail = `budget-exhausted: ${JSON.stringify(budgetOutcome)} — ${detail}`;
    deps.log.error(
      {
        ...(fields ?? { ...(baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId }),
        ...(level === undefined
          ? {}
          : {
              level,
              runner_timeout_ms: runnerTimeoutMs(level),
              orchestration: level === "deep" ? "parent" : "bun-fanout",
            }),
        budget_outcome: budgetOutcome,
        ...elapsed,
        error_code: code,
        attempt_id: attemptId,
        ...lastStageField(sanitizedLastStage),
      },
      `review failed: ${budgetDetail}`,
    );
    emitSettlementPath(deps, attemptId, failure, "budget_exhausted", {
      error_code: code,
      budget_outcome: budgetOutcome,
      detail: budgetDetail,
    });
    try {
      durableOutcome = await settleFailureRecord({
        target_id: payload.targetId,
        installation_id: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        pr_number: payload.pr_number,
        head_sha: fields?.head_sha ?? payload.head_sha ?? "",
        stage: failure.stage,
        code,
        id: attemptId,
        trackId: attemptId,
        message: summary,
        error: budgetDetail,
      });
    } catch (recordErr) {
      const recordDetail = recordErr instanceof Error ? recordErr.message : String(recordErr);
      deps.log.warn(
        fields ?? { ...(baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId },
        `review_failures insert failed (exhaustion path continues): ${recordDetail}`,
      );
      emitStoreFault(deps, attemptId, "review_failures", "write", recordDetail);
    }
    if (!durableOutcome) {
      deps.log.warn(
        {
          ...(fields ?? { ...(baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId }),
          ...(level === undefined
            ? {}
            : {
                level,
                runner_timeout_ms: runnerTimeoutMs(level),
                orchestration: level === "deep" ? "parent" : "bun-fanout",
              }),
          event: "review_unresolved",
          error_code: code,
          attempt_id: attemptId,
          ...lastStageField(sanitizedLastStage),
        },
        `review unresolved: ${budgetDetail} — no durable outcome was recorded, so the settlement released nothing`,
      );
      emitSettlementPath(deps, attemptId, failure, "unresolved", {
        error_code: code,
        detail: "no durable outcome was recorded, so the settlement released nothing",
      });
      return done({ kind: "unknown" });
    }
    await recordUnresolvedHeadDebt(deps, ref, failure);
    await refundRecordedPlatformFault(deps, attemptId);
    await check?.terminalize(null, "budget-exhausted", undefined, budgetOutcome);
    await markSettled(["failure-row"]);
    await releaseManualRerunClaimForPayload(deps.env.DB, payload, "failed", deps.log);
    return done({ kind: "budget-exhausted", outcome: budgetOutcome });
  }

  if (failure.class === "unknown") {
    await recordObservation();
    deps.log.warn(
      {
        ...(fields ?? { ...(baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId }),
        ...(level === undefined
          ? {}
          : {
              level,
              runner_timeout_ms: runnerTimeoutMs(level),
              orchestration: level === "deep" ? "parent" : "bun-fanout",
            }),
        event: "review_unresolved",
        error_code: code,
        attempt_id: attemptId,
        ...lastStageField(sanitizedLastStage),
      },
      `review unresolved: ${detail} — the settlement collected nothing and released nothing`,
    );
    emitSettlementPath(deps, attemptId, failure, "unresolved", {
      error_code: code,
      detail: "the settlement collected nothing and released nothing",
    });
    return done({ kind: "unknown" });
  }
  // Halt codes are deliberate stops, not incidents: an error-level line would
  // let the Cloudflare error-log Issue collector open a new alert per preemption.
  const logSettlement = (REVIEW_HALT_CODES as readonly string[]).includes(code)
    ? deps.log.warn
    : deps.log.error;
  logSettlement(
    {
      ...(fields ?? { ...(baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId }),
      ...(level === undefined
        ? {}
        : {
            level,
            runner_timeout_ms: runnerTimeoutMs(level),
            orchestration: level === "deep" ? "parent" : "bun-fanout",
          }),
      ...elapsed,
      error_code: code,
      attempt_id: attemptId,
      ...lastStageField(sanitizedLastStage),
    },
    `review failed: ${detail}`,
  );
  emitSettlementPath(deps, attemptId, failure, "failed", {
    error_code: code,
    detail,
  });

  // The detail is already the sanitized, redacted text the row and the Check
  // share: the exact pass ran on the COMPLETE message before any bounding, so no
  // cut can have split a credential into two unredactable halves
  // (docs/specs/architecture/operator-admin-surface.md).
  const redactedDetail =
    failure.rateLimited === "secondary" ? `${GITHUB_RATE_LIMIT_PREFIX}${detail}` : detail;
  try {
    if (expiry !== undefined) {
      // The scheduled expiry path: the row and the mark land only if the
      // adoption shape AND this host's claim token still hold at INSERT time.
      const nowMs = Date.now();
      const landed = await landAdoptionExpiryFailure(deps.env.DB, {
        attemptId,
        nowMs,
        expectedNextAttemptMs: expiry.expectedNextAttemptMs,
        // The launch transition rides the SAME guarded batch as the row it
        // stands for; its own `changes() = 1` reads the mark, which already
        // proves the INSERT landed, so a losing guard transitions nothing.
        ...(paidStateObserved
          ? {
              launchFailed: recordReviewFailureStatement(deps.env.DB as unknown as D1Like, attemptId, nowMs, {
                onlyAfterLandedRow: true,
              }),
            }
          : {}),
        usage:
          failure.tokenUsage === undefined || usageWorkspaceId === undefined
            ? null
            : {
                attemptId,
                targetId: payload.targetId,
                workspaceId: usageWorkspaceId,
                occurredAt: new Date(nowMs).toISOString(),
                buckets: failure.tokenUsage,
              },
        failure: {
          target_id: payload.targetId,
          installation_id: payload.installation_id,
          owner: payload.owner,
          repo: payload.repo,
          pr_number: payload.pr_number,
          head_sha: fields?.head_sha ?? payload.head_sha ?? "",
          stage: failure.stage,
          code,
          id: attemptId,
          trackId: attemptId,
          message: summary,
          error: redactedDetail,
        },
      });
      durableOutcome = landed.inserted;
      failureRowInserted = landed.inserted;
      if (!landed.inserted) {
        // A pre-existing row may still owe its idempotent refund; a row that
        // never landed has no settled code and the lookup is a no-op.
        await refundRecordedPlatformFault(deps, attemptId);
        // The guard lost: no failure effect, no Check conclusion, no release.
        return { outcome: { kind: "unknown" }, errorClass: sanitizedErrorClass ?? null, failureRowInserted: false };
      }
    } else {
      durableOutcome = await settleFailureRecord({
        target_id: payload.targetId,
        installation_id: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        pr_number: payload.pr_number,
        head_sha: fields?.head_sha ?? payload.head_sha ?? "",
        stage: failure.stage,
        code,
        id: attemptId,
        trackId: attemptId,
        message: summary,
        error: redactedDetail,
      });
    }
  } catch (recordErr) {
    const recordDetail = recordErr instanceof Error ? recordErr.message : String(recordErr);
    deps.log.warn(
      fields ?? { ...(baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId },
      `review_failures insert failed: ${recordDetail}`,
    );
    emitStoreFault(deps, attemptId, "review_failures", "write", recordDetail);
  }
  if (!durableOutcome && sandboxMayExist) {
    deps.log.warn(
      {
        ...(fields ?? { ...(baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId }),
        ...(level === undefined
          ? {}
          : {
              level,
              runner_timeout_ms: runnerTimeoutMs(level),
              orchestration: level === "deep" ? "parent" : "bun-fanout",
            }),
        event: "review_unresolved",
        error_code: code,
        attempt_id: attemptId,
        ...lastStageField(sanitizedLastStage),
      },
      `review unresolved: ${detail} — no durable outcome was recorded, so the settlement released nothing`,
    );
    emitSettlementPath(deps, attemptId, failure, "unresolved", {
      error_code: code,
      detail: "no durable outcome was recorded, so the settlement released nothing",
    });
    return done({ kind: "unknown" });
  }
  await recordUnresolvedHeadDebt(deps, ref, failure);
  if (durableOutcome) {
    await refundRecordedPlatformFault(deps, attemptId);
  }
  // The Check carries the PUBLISHABLE half — phase, stage, class, attempt —
  // never the runner-controlled message body the row keeps for the operator.
  const failureDetail =
    code === "review.internal.unclassified"
      ? internalFailureCheckText({
          phase: failure.phase,
          stage: failure.stage,
          errorClass: sanitizedErrorClass,
          recorded: durableOutcome,
          attemptId,
        })
      : undefined;
  await claimCheckForConclusion();
  if (sendAttempt !== null) {
    await check?.terminalize(sendAttempt.publicationId, "publication-unknown", undefined, undefined, failureDetail);
  } else if (code === "review.superseded.preempted") {
    // Not a fault: the newer commit's review takes over, so the Check reads as
    // an author-friendly neutral supersession naming that commit.
    await check?.terminalize(null, "preempted", undefined, undefined, undefined, {
      supersededByHeadSha: "supersededByHeadSha" in failure ? (failure.supersededByHeadSha ?? null) : null,
    });
  } else if (code === "review.input.oversized") {
    // Its own category: a deterministic input refusal is neither an
    // infrastructure fault nor a publication loss, and the approved sentence
    // carries no measurement.
    await check?.terminalize(null, "input-refused");
  } else if (code === "review.runner.unresponsive") {
    // A watchdog stop is an infrastructure failure, not a supersession; the
    // author-facing Check carries the approved runner-unresponsive sentence.
    await check?.terminalize(null, "pre-publication-failure", undefined, undefined, summary);
  } else {
    await check?.terminalize(null, "pre-publication-failure", undefined, undefined, failureDetail);
  }

  let claimStampLanded = payload.head_sha === null || payload.head_sha === undefined || payload.head_sha === "";
  if (payload.head_sha) {
    try {
      await putAbandonClaim(
        deps.env.IDEMPOTENCY_KV,
        kvClaimKey(payload, payload.head_sha!),
        // A preemption is a supersession, not a failed delivery of this head.
        code === "review.superseded.preempted" ? IDEM_SUPERSEDED : IDEM_FAILED,
        IDEMPOTENCY_SECONDS,
      );
      claimStampLanded = true;
    } catch (kvErr) {
      const kvDetail = kvErr instanceof Error ? kvErr.message : String(kvErr);
      deps.log.warn(
        fields ?? { ...(baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId },
        `failed-claim KV write failed — the mark records the missing stamp and a replay finishes it (the skip may still treat this commit as queued): ${kvDetail}`,
      );
      emitStoreFault(deps, attemptId, "idempotency_kv", "write", kvDetail);
    }
  }
  const effects: SettlementEffect[] = [];
  if (durableOutcome) effects.push("failure-row");
  if (claimStampLanded) effects.push("claim-stamp");
  await markSettled(effects);
  await releaseManualRerunClaimForPayload(deps.env.DB, payload, "failed", deps.log);
  return { outcome: { kind: "ok" }, errorClass: sanitizedErrorClass ?? null, failureRowInserted };
}
/**
 * Phase 5 — cleanup. Destroy only the proven container, once its result or a
 * confirmed no-result outcome is durable, then release the admission row. The
 * one exception is a lost PAID reply: its child can never be collected, so the
 * container is destroyed outright and that destroy is the stop proof the
 * release requires — but only when the recovery lane's final observation proves
 * the stop (an exited process, or an exhausted observation window under this
 * invocation's explicit stop intent). An unavailable observation proves
 * nothing, so capacity stays held. Cleanup never probes a destroyed container
 * and never replaces collection.
 */
export type CleanupInput = {
  headSha?: string | null;
  /**
   * The settlement concluded "unknown": the container could not be read, so no
   * proof of what runs on it exists. The D1 row cannot express that (it proves
   * only that nothing was paid), so the veto rides here.
   */
  unproven?: boolean;
  /**
   * The originating invocation observed the PAID exec's reply loss: a live
   * child may still be running on a container whose result can never be
   * collected. Destroying the container is then the affirmative stop proof the
   * successor's guard waits for, and capacity is released only after it
   * (I-000913). A store fault or a replay fence never sets this — another
   * owner may still be active there.
   */
  stopPaidChild?: boolean;
  /**
   * The recovery lane's FINAL observation, or an explicit `null` when it
   * answered nothing. Teardown records its state; it never probes a container
   * it is about to destroy.
   */
  observation?: SandboxTeardownObservation | null;
  /** Why the observation lane stopped; "none" when no observation existed. */
  stopReason?: SandboxStopReason;
  /** The durable settled-cleanup lease may resume a no-paid teardown it started. */
  settledCleanup?: boolean;
};

/**
 * Whether a terminal launch can be retired at teardown: its state is
 * `persisted` or `failed` (an unsettled `launched` row keeps its authority) and
 * no consumer can still read its sealed gate set — no owed Check, no open
 * settlement handoff, and no pending refusal/recheck duty (the sweep's
 * retention predicate without its 24h window). A missing handoff row is
 * settled/none and does not block.
 */
async function launchRetirable(db: D1Database, attemptId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS present FROM review_launches l
        WHERE l.attempt_id = ?
          AND l.state IN ('persisted', 'failed')
          AND l.check_owed_ms IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM review_attempt_handoffs h
             WHERE h.attempt_id = l.attempt_id AND ${settlementOpenSql("h")}
          )
          AND NOT EXISTS (SELECT 1 FROM review_refusal_pending rp WHERE rp.attempt_id = l.attempt_id)
          AND NOT EXISTS (SELECT 1 FROM review_recheck_duties rd WHERE rd.attempt_id = l.attempt_id)`,
    )
    .bind(attemptId)
    .first<{ present: number }>();
  return row !== null;
}

export type TerminalLaunchRetirement = {
  fields: ConsumerLogFields;
  warn?: (fields: ConsumerLogFields, message: string) => void;
};

/**
 * Retire a terminal launch once no consumer can still read its sealed gate
 * set: revoke the launch and drop the sealed gate secrets. Never emits a
 * teardown event — the caller owns that. Each step is isolated so one fault
 * never blocks the next; a predicate read fault fails closed.
 */
export async function retireTerminalLaunchIfSafe(
  db: D1Database,
  attemptId: string,
  options: TerminalLaunchRetirement,
): Promise<boolean> {
  const { fields, warn } = options;
  let retirable = false;
  try {
    retirable = await launchRetirable(db, attemptId);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    warn?.(
      fields,
      `launch retirement check failed after teardown (the retention sweep retries the purge): ${detail}`,
    );
    return false;
  }
  if (!retirable) return false;
  try {
    await markAttemptRevoked(db, attemptId, Date.now());
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    warn?.(
      fields,
      `launch revocation failed after teardown (the retention sweep does not cover revocation): ${detail}`,
    );
  }
  try {
    await clearGateSecretsEnvelope(db, attemptId);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    warn?.(
      fields,
      `gate secrets purge failed after teardown (the retention sweep retries it): ${detail}`,
    );
  }
  return true;
}

export async function cleanupAttempt(
  deps: ProcessDeps,
  ref: CleanupRef,
  input: CleanupInput = {},
): Promise<CleanupOutcome> {
  const { payload, attemptId, inflight } = ref;
  const sandboxId = attemptSandboxId(attemptId);
  // The stored input (the attempt's full private bytes) is released HERE, before
  // any teardown work and guarded only by the row's own finality: a teardown
  // that faults or is retried must never keep private input alive. A row whose
  // settlement is still open keeps its input for the lane that may collect it.
  try {
    await releaseReviewInput(deps.env.REVIEW_INPUT_BUCKET, deps.env.DB, attemptId);
  } catch (err) {
    // A FINAL row that still names input is the release duty's
    // (`releaseFinalInputs`): a still-pointed object is never the orphan sweep's.
    deps.log.warn(
      { ...payloadIdentityFields(payload), attempt_id: attemptId },
      `review input release failed (the final-input release duty retries it on the next pass): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // A snapshot-less settled row has no recorded level; its log fields then
  // carry the payload identity alone.
  const fields = ref.level === undefined ? undefined : attemptFields(payload, ref.level, attemptId, input.headSha ?? null);
  const baseFields: ConsumerLogFields | undefined = undefined;
  // Financial terminal cleanup: a retry whose policy is exhausted, or one that
  // exits before `prepareAttempt` runs, must not leave this attempt's Credits
  // reserved until the sweep's TTL. Only THIS attempt's token is named, and
  // `releaseCreditAuthorization` flips only an `active` hold — so a consumed
  // reservation, or another attempt's, is never touched. A failure here never
  // changes the cleanup outcome: the sweep is the fallback. The commercial
  // shape is the only one that owns billing rows, so self-hosted (and an
  // undeclared shape) returns before touching them — the same classification
  // the preflight uses.
  if (deps.env.DEPLOYMENT_MODE === "saas") {
    try {
      await releaseCreditAuthorization(deps.env.DB, `usage-attempt:${attemptId}`);
    } catch (err) {
      deps.log.warn(
        { ...(fields ?? baseFields ?? payloadIdentityFields(payload)), attempt_id: attemptId },
        `Credit hold release failed (the sweep surrenders it at its TTL): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  let claimed = false;
  try {
    claimed = await abandonReviewLaunch(deps.env.DB, attemptId, Date.now());
  } catch {
    claimed = false;
  }
  let retention: RetentionProof | undefined;
  let containerMayExist = claimed;
  let discarded: DestroyOutcome | null = null;
  let inflightReleased = false;
  let persistedObservation: SandboxTeardownObservation | null = null;
  let launchState: ReviewLaunchState | null = null;
  if (claimed) {
    retention = { kind: "no-paid-work" };
    containerMayExist = (await readAttemptActivation(deps.env.DB, attemptId))?.activated === true;
  } else {
    launchState = await readReviewLaunch(deps.env.DB, attemptId);
    const verdict = launchVerdict(launchState);
    switch (verdict.kind) {
      case "never-claimed":
      case "never-paid":
        containerMayExist = false;
        retention = undefined;
        break;
      case "persisted":
      case "paid-failed":
        containerMayExist = true;
        retention = { kind: "retained" };
        if (verdict.kind === "persisted") persistedObservation = verdict.execution.observation ?? null;
        break;
      case "owned-by-cleanup":
        containerMayExist = input.settledCleanup === true;
        retention = input.settledCleanup === true ? { kind: "no-paid-work" } : undefined;
        break;
      case "unrecognised":
        containerMayExist = true;
        retention = undefined;
        break;
      case "paid-unknown":
        containerMayExist = true;
        retention = undefined;
        break;
      default:
        return noLaunchState(verdict);
    }
  }
  const observation = input.observation !== undefined ? input.observation : persistedObservation;
  const stopReason: SandboxStopReason =
    input.stopReason ??
    (observation === null ? "none" : observation.state === "exited" ? "exited" : "unavailable");
  const processState = observation?.state ?? "unavailable";
  const observationComplete = observation?.complete === true;
  // A stop is proven by an EXITED process, or by an observation window that is
  // exhausted: `lost` needs this invocation's explicit stop intent, and a
  // deadline spent without an answer proves the window, not the process state.
  // `unavailable` alone is never a stop (ADR sandbox-observation).
  const stopProven =
    observation?.state === "exited" ||
    (input.stopPaidChild === true && (stopReason === "lost" || stopReason === "deadline_exhausted"));
  let containerUnproven = retention === undefined || input.unproven === true;
  if (input.stopPaidChild === true && containerMayExist && !stopProven) {
    containerUnproven = true;
    deps.log.warn(
      {
        ...(fields ?? baseFields ?? payloadIdentityFields(payload)),
        sandbox_id: sandboxId,
        event: "sandbox_teardown_unproven",
      },
      `sandbox stop unproven: the final observation is ${processState} (${stopReason}) — capacity held, nothing released`,
    );
  } else if (input.stopPaidChild === true && containerMayExist) {
    // The originating invocation's lost paid reply is not evidence the child
    // stopped, so no retention proof authorises a marked destroy. The attempt's
    // own container is the one that may still run its uncollectable child: a
    // plain destroy is the stop proof, and capacity moves only once it
    // resolves.
    try {
      const sandbox = await reviewAttemptSandbox(deps, attemptId);
      await sandbox.destroy();
      discarded = "destroyed";
      containerUnproven = false;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      containerUnproven = true;
      deps.log.warn(
        {
          ...(fields ?? baseFields ?? payloadIdentityFields(payload)),
          sandbox_id: sandboxId,
          event: "sandbox_teardown_unproven",
        },
        `sandbox stop unproven: ${detail} — capacity held, nothing released`,
      );
    }
  } else if (containerUnproven) {
    deps.log.warn(
      {
        ...(fields ?? baseFields ?? payloadIdentityFields(payload)),
        sandbox_id: sandboxId,
        event: "sandbox_teardown_unproven",
      },
      "sandbox not destroyed: no durable outcome to justify it — capacity held, nothing released",
    );
  } else if (containerMayExist) {
    try {
      const sandbox = await reviewAttemptSandbox(deps, attemptId);
      discarded = await discardReviewAttempt(sandbox, attemptId, retention!);
      if (discarded === "unknown") {
        containerUnproven = true;
        deps.log.warn(
          {
            ...(fields ?? baseFields ?? payloadIdentityFields(payload)),
            sandbox_id: sandboxId,
            event: "sandbox_teardown_unproven",
          },
          "sandbox not destroyed: the container is not proven to be this attempt's — capacity held, nothing released",
        );
      }
    } catch (err) {
      containerUnproven = true;
      const detail = err instanceof Error ? err.message : String(err);
      deps.log.warn(
        {
          ...(fields ?? baseFields ?? payloadIdentityFields(payload)),
          sandbox_id: sandboxId,
          event: "sandbox_teardown_unproven",
        },
        `sandbox teardown unproven: ${detail} — capacity held, nothing released`,
      );
    }
  }
  if (inflight !== null && !containerUnproven) {
    try {
      await releaseInflight(deps.env.DB, inflight.key, inflight.attemptId);
      inflightReleased = true;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.log.warn(
        { ...(fields ?? baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId },
        `review admission release failed — the row expires by TTL (${inflight.ttlSeconds}s): ${detail}`,
      );
      emitStoreFault(deps, attemptId, "inflight", "write", detail);
    }
  }
  // A terminal paid launch retires its authority and drops the sealed gate
  // set here, at teardown time, instead of leaving both to the retention sweep.
  // Only a PROVEN stop retires: an unproven teardown must not write
  // `revoked_ms` (capacity stays held), and only once no consumer can still
  // read the sealed set (no owed Check, open handoff, or refusal/recheck
  // duty). An unsettled `launched` row is deliberately untouched: its paid
  // child may still need the launch's authority.
  if ((launchState?.state === "persisted" || launchState?.state === "failed") && !containerUnproven) {
    await retireTerminalLaunchIfSafe(deps.env.DB, attemptId, {
      fields: { ...(fields ?? baseFields ?? payloadIdentityFields(payload)), sandbox_id: sandboxId },
      warn: (logFields, message) => deps.log.warn(logFields, message),
    });
  }
  emitExecutionEvent(
    deps,
    attemptId,
    "sandbox_teardown",
    {
      result: containerUnproven ? "unproven" : (discarded ?? "unknown"),
      retention: retention === undefined ? "unknown" : retention.kind,
      inflight_released: inflightReleased,
      process_state: processState,
      stop_reason: stopReason,
      observation_complete: observationComplete,
    },
    { source: "sandbox" },
  );
  return {
    retention:
      retention === undefined ? "unknown" : retention.kind === "retained" ? "retained" : "no-paid-work",
    released: !containerUnproven && (inflight === null || inflightReleased),
  };
}
