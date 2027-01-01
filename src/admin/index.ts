import { RECONCILE_LIMITS } from "../contracts/reconcile-settings";
import { Hono } from "hono";
import { invalidateInstallationReposCacheFor, isPlatformOperator } from "../dashboard/index";
import {
  listBotScopes,
  readBotOwnerWorkspace,
  setAppScope,
  setReviewBotScope,
  type BotScope,
} from "../dashboard/apps-store";
import { listAllActiveSupportGrants } from "../dashboard/operator-store";
import { retryLifecycleWork as retryLifecycleRow } from "../store/finding-lifecycle";
import {
  BILLING_LOW_BALANCE_WARN_PERCENT_MAX,
  BILLING_LOW_BALANCE_WARN_PERCENT_MIN,
  BILLING_PAST_DUE_GRACE_MAX,
  BILLING_PAST_DUE_GRACE_MIN,
  CHECK_TERMINALIZE_MAX,
  CHECK_TERMINALIZE_MIN,
  CHECK_PROGRESS_MAX_MS,
  CHECK_PROGRESS_MIN_MS,
  CHECK_UPDATE_MAX,
  CHECK_UPDATE_MIN,
  CI_STATUS_TIMEOUT_MAX_MS,
  CI_STATUS_TIMEOUT_MIN_MS,
  COMMENT_CLAIM_ATTEMPTS_MAX,
  COMMENT_CLAIM_ATTEMPTS_MIN,
  COMMENT_CLAIM_OUTBOX_MAX,
  COMMENT_CLAIM_OUTBOX_MIN,
  COMMENT_CLAIM_RETRY_MAX,
  COMMENT_CLAIM_RETRY_MIN,
  CONCURRENCY_MIN,
  DRAIN_CUSHION_MAX,
  DRAIN_CUSHION_MIN,
  FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MAX,
  FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MIN,
  GATE_SECRETS_RETENTION_HOURS_MAX,
  GATE_SECRETS_RETENTION_HOURS_MIN,
  LIVENESS_HEARTBEAT_TIMEOUT_MAX_MS,
  LIVENESS_HEARTBEAT_TIMEOUT_MIN_MS,
  LOST_REPLY_SETTLE_MAX_MS,
  LOST_REPLY_SETTLE_MIN_MS,
  MULTI_PUSH_STRATEGIES,
  PREEMPTION_GRACE_MAX_MS,
  PREEMPTION_GRACE_MIN_MS,
  PUBLIC_ORIGIN_KEY,
  PUBLIC_ORIGIN_SAAS_DEFAULT,
  PRO_APP_LIMIT_MAX,
  PRO_APP_LIMIT_MIN,
  RAPID_PUSH_DEBOUNCE_MAX_MS,
  RAPID_PUSH_DEBOUNCE_MIN_MS,
  RECHECK_ASSIGNMENT_MAX,
  RECHECK_ASSIGNMENT_MIN,
  REVIEW_ATTEMPT_CAP_MAX_MS,
  SEATS_SMALL_DIFF_LINES_MAX,
  SEATS_SMALL_DIFF_LINES_MIN,
  SEATS_SMALL_DIFF_SEATS_MAX,
  SEATS_SMALL_DIFF_SEATS_MIN,
  REVIEW_ATTEMPT_CAP_MIN_MS,
  REVIEW_SIGNAL_ATTEMPTS_MAX,
  REVIEW_SIGNAL_ATTEMPTS_MIN,
  REVIEW_SIGNAL_OUTBOX_MAX,
  REVIEW_SIGNAL_OUTBOX_MIN,
  REVIEW_SIGNAL_RETRY_MAX,
  REVIEW_SIGNAL_RETRY_MIN,
  RuntimeConfigError,
  OfficialWorkspaceRefusalError,
  SWEEP_LIMITS,
  SYSTEM_CONCURRENCY_MAX,
  UnknownWorkspaceError,
  WORKSPACE_CONCURRENCY_MAX,
  getMaintenanceMode,
  isConcurrencyValue,
  parseBillingLowBalanceWarnPercent,
  parseBillingPastDueGrace,
  parseCheckBudgets,
  parseCheckProgress,
  parseCiStatusTimeout,
  parseCommentClaimSettings,
  parseDefaultReviewLevel,
  parseDrainCushion,
  parseFreeSharedBotAllowed,
  parseFreeSharedBotMinGithubAgeDays,
  parseGateSecretsRetention,
  parseLivenessHeartbeatTimeout,
  parseLlmProxyEnabled,
  parseLlmProxyPolicySetting,
  parseLostReplySettle,
  parseMaintenanceSettings,
  parseMultiPushSettings,
  parsePreemptionGrace,
  parseProAppLimit,
  parsePublicOrigin,
  parseRecheckAssignmentMaxBytes,
  parseReconcileSettings,
  parseReviewAttemptCapSetting,
  parseReviewRouteWorkflowGate,
  parseReviewSeatSettings,
  parseReviewSignalSettings,
  parseRuntimeSettingsRows,
  parseSweepSettings,
  parseSystemConcurrency,
  parseWorkspaceConcurrency,
  resolveReviewRunState,
  runtimeSettingsStatement,
  setBillingLowBalanceWarnPercent,
  setBillingPastDueGrace,
  setCheckBudgets,
  setCheckProgressIntervalMs,
  setCiStatusTimeoutMs,
  setCommentClaimSettings,
  setDefaultReviewLevel,
  setDrainCushion,
  setFreeSharedBotAllowed,
  setFreeSharedBotMinGithubAgeDays,
  setGateSecretsRetentionHours,
  setLivenessHeartbeatTimeoutMs,
  setLlmProxyEnabled,
  setLlmProxyPolicy,
  setLostReplySettleMs,
  setMaintenanceMode,
  setMultiPushSettings,
  setOfficialWorkspace,
  setPreemptionGraceMs,
  setProAppLimit,
  setPublicOrigin,
  setRecheckAssignmentMaxBytes,
  setReconcileSettings,
  setReviewAttemptCap,
  setReviewSeatSettings,
  setReviewSignalSettings,
  setSweepSettings,
  setSystemConcurrency,
  setWorkspaceDefaultConcurrency,
  type CheckBudgetValues,
  type CommentClaimValues,
  type MultiPushStrategy,
  type ReviewPlatformRead,
  type ReviewSignalValues,
  type RuntimeSettings,
} from "../dashboard/runtime-config-store";
import { REVIEW_LEVELS, type ReviewLevel } from "../../packages/shared/src/runtime";
import { LLM_PROXY_POLICY_FIELDS } from "../../packages/shared/src/llm-proxy-policy";
import { resolveLocale, t } from "../i18n/server";
import { injectSpaBoot } from "../spa/boot";
import { localizeDocument } from "../worker/document-locale";
import {
  applySecurityHeaders,
  generateCspNonce,
  nonceInlineScripts,
} from "../worker/security-headers";
import { ADMIN_PAGES } from "../spa/admin/pages";
import { RESERVED_WORKSPACE_SLUGS } from "../spa/routes";
import {
  admissionDropsStatement,
  githubRateLimitedStatement,
  parseAdmissionDrops,
  parseGithubRateLimited,
  type AdmissionDropCounts,
  type AdmissionDropReason,
} from "../store/failure-store";
import { deleteUser, getUserByLogin, type DashboardD1 } from "../dashboard/users";
import { deploymentModeOf, type Env } from "../worker/env";
import { flagEnabledStatement, isServerFlagKey, listFlags, parseFlagEnabledRow } from "./flags";
import {
  parseSoleWorkspaceAccessRows,
  soleWorkspaceAccessStatement,
  workspaceMembershipOptionsStatement,
  type WorkspaceAccess,
  type WorkspaceAccessRow,
  type WorkspaceMembershipOption,
} from "../dashboard/workspace-store";
import {
  DURATION_REPORT_CAP_MAX_MS,
  DURATION_REPORT_CAP_MIN_MS,
} from "../contracts/duration-report";
import { readReviewDurationReport } from "./duration-report";
import { readBotMultipliers } from "./bot-multipliers";
import {
  WORKSPACE_BILLING_INBOX_OUTCOMES,
  WORKSPACE_BILLING_VIEW_LIMIT,
  WORKSPACE_BILLING_VIEW_LIMIT_MAX,
  readWorkspaceBillingTroubleshooting,
  type WorkspaceBillingInboxOutcome,
  type WorkspaceBillingQuery,
} from "./workspace-billing";
import {
  findDataUpgrade,
  listDataUpgrades,
  resetDataUpgrade,
  stepDataUpgrade,
  verifyDataUpgrade,
  type PreflightRecheck,
} from "./data-upgrades";
import { sameOriginGuard } from "../dashboard/request-origin";
import { operatorLogin, type AdminContext } from "./gate";
import { createRepoLookup } from "./installation-repositories";
import { redactSecrets } from "../pipeline/redact";
import { requestMaintenanceReplay, type MaintenanceReplayOutcome } from "./maintenance-replay";
import { createSupportGrant, revokeSupportGrant } from "./support-grants";
import {
  createOpsKey as createOpsKeyRecord,
  isOpsKeyId,
  listOpsKeys,
  parseOpsKeyLabel,
  revokeOpsKey as revokeOpsKeyRecord,
} from "./ops-control-plane-keys";
import { listUsers } from "./users";
import { ADMIN_LIST_Q_MAX, adminPaginationOf, parseAdminListQuery } from "./list-page";
import { readReviewUsagePage, reviewUsageMonth } from "../dashboard/review-usage-store";
import { WORKSPACE_SLUG_PATTERN, listWorkspaces, readOfficialWorkspace, setWorkspacePlan, setWorkspaceSlug } from "./workspaces";
import { applyOperatorCreditGrant } from "../store/billing-events";
import { listQuotaVersions, runQuotaPreview, runQuotaPublish } from "./quota-versions";
import { runTopupPackCreate, runTopupPackUpdate } from "./topup-packs";
import { listTopupCatalogVersions, listTopupPacks } from "../store/billing-topup-packs";
import {
  appendD1BookmarkCookie,
  readD1Bookmark,
  sessionForPrimary,
  sessionForRead,
  type D1SessionResult,
} from "../store/d1-session";

type AdminRoute = {
  method: "get" | "post" | "patch" | "delete";
  path: string;
  handler: (c: AdminContext) => Response | Promise<Response>;
};

async function readFlags(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  return c.json({ flags: await listFlags(db) });
}

async function setFlag(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  let key: unknown;
  let enabled: unknown;
  try {
    const body = (await c.req.json()) as { key?: unknown; enabled?: unknown };
    key = body.key;
    enabled = body.enabled;
  } catch {
  }
  if (!isServerFlagKey(key) || typeof enabled !== "boolean") {
    return c.json({ error: "body must be { key: <server flag key>, enabled: <boolean> }" }, 400);
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `INSERT INTO platform_audit_events
           (id, actor_login, action, target_type, target_id, detail_json, created_at)
         SELECT ?, ?, 'flag.set', 'flag', ?,
                json_object(
                  'before',
                  json(CASE WHEN COALESCE((SELECT enabled FROM server_flags WHERE key = ?), 1) = 1
                            THEN 'true' ELSE 'false' END),
                  'after',
                  json(?)
                ),
                ?`,
      )
      .bind(crypto.randomUUID(), login, key, key, enabled ? "true" : "false", now),
    db
      .prepare(
        `INSERT INTO server_flags (key, enabled, updated_at, updated_by) VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET
           enabled = excluded.enabled,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      )
      .bind(key, enabled ? 1 : 0, now, login),
  ]);
  return c.json({ key, enabled });
}

type RuntimeQueue = {
  backlogCount: number;
  backlogBytes: number;
  oldestMessageTimestamp: string | null;
};

type QueueGaugeSource = {
  metrics?: () => Promise<{ backlogCount: number; backlogBytes: number; oldestMessageTimestamp?: Date }>;
};

async function readQueueBacklog(queue: QueueGaugeSource | undefined): Promise<RuntimeQueue | null> {
  try {
    const metrics = await queue?.metrics?.();
    if (!metrics) return null;
    return {
      backlogCount: metrics.backlogCount,
      backlogBytes: metrics.backlogBytes,
      oldestMessageTimestamp: metrics.oldestMessageTimestamp?.toISOString() ?? null,
    };
  } catch {
    return null;
  }
}

const PAUSED_APPS_SQL = `
  SELECT COUNT(*) AS n
    FROM github_apps
   WHERE deleted_at IS NULL AND review_enabled = 0`;

/**
 * The Apps link from the membership rows already read in the snapshot batch:
 * the operator's managed workspace, else the resolved workspace, else the first
 * membership. Empty memberships answer no link — an operator who belongs to no
 * workspace has no Apps page to open.
 */
function appsHrefOf(
  access: WorkspaceAccess | null,
  memberships: readonly WorkspaceMembershipOption[],
): string | null {
  if (memberships.length === 0) return null;
  const managed = memberships.find((row) => row.role === "owner" || row.role === "admin");
  const ref = managed?.id ?? access?.id ?? memberships[0]!.id;
  return `/dashboard/${ref}/apps`;
}

type RuntimeSnapshot = {
  settings: RuntimeSettings | null;
  officialWorkspaceId: string | null;
  pausedApps: number | null;
  admissionDrops: AdmissionDropCounts | null;
  /** `null` = the count could not be read; never a measured zero. */
  githubRateLimited24h: number | null;
  platform: ReviewPlatformRead;
  appsHref: string | null;
};

/**
 * The snapshot's non-auth D1 reads in ONE batch: every setting row once (with
 * the designation its own value resolves to), the paused-App count, both
 * failure gauges, the uncached `review_global` flag, and the membership rows
 * the Apps link is derived from. A failed batch leaves every reading unread —
 * the derived answer degrades honestly instead of throwing — so the card can
 * still say which read could not be asked.
 */
async function readRuntimeSnapshot(db: DashboardD1, login: string): Promise<RuntimeSnapshot> {
  try {
    const [settings, pausedApps, drops, rateLimited, platformFlag, access, memberships] = await db.batch([
      runtimeSettingsStatement(db),
      db.prepare(PAUSED_APPS_SQL),
      admissionDropsStatement(db),
      githubRateLimitedStatement(db),
      flagEnabledStatement(db, "review_global"),
      soleWorkspaceAccessStatement(db, login),
      workspaceMembershipOptionsStatement(db, login),
    ]);
    const snapshot = parseRuntimeSettingsRows(
      (settings?.results ?? []) as Array<{
        key: string;
        value: unknown;
        official_workspace_id?: string | null;
      }>,
    );
    return {
      settings: snapshot.settings,
      officialWorkspaceId: snapshot.officialWorkspaceId,
      pausedApps: (pausedApps?.results[0] as { n: number } | undefined)?.n ?? 0,
      admissionDrops: parseAdmissionDrops(
        (drops?.results ?? []) as Array<{ reason: AdmissionDropReason; drops: number }>,
      ),
      githubRateLimited24h: parseGithubRateLimited(
        rateLimited?.results[0] as { count: number } | undefined,
      ),
      platform: {
        enabled: parseFlagEnabledRow(platformFlag?.results[0] as { enabled: number } | undefined),
        unreadable: false,
      },
      appsHref: appsHrefOf(
        parseSoleWorkspaceAccessRows((access?.results ?? []) as WorkspaceAccessRow[]),
        (memberships?.results ?? []) as WorkspaceMembershipOption[],
      ),
    };
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "runtime_read_failed",
        detail: error instanceof Error ? error.message : String(error),
      }),
    );
    return {
      settings: null,
      officialWorkspaceId: null,
      pausedApps: null,
      admissionDrops: null,
      githubRateLimited24h: null,
      platform: { enabled: false, unreadable: true },
      appsHref: null,
    };
  }
}

async function readRuntime(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  const [snapshot, queue] = await Promise.all([
    readRuntimeSnapshot(db, login),
    readQueueBacklog(c.env.REVIEW_QUEUE),
  ]);
  const settings = snapshot.settings;
  const system = parseSystemConcurrency(settings);
  const workspaceConcurrency = parseWorkspaceConcurrency(settings);
  const multiPush = parseMultiPushSettings(settings);
  const proLimit = parseProAppLimit(settings);
  const freeSharedBotAllowed = parseFreeSharedBotAllowed(settings);
  const freeSharedBotMinGithubAgeDays = parseFreeSharedBotMinGithubAgeDays(settings);
  const llmProxyEnabled = parseLlmProxyEnabled(settings);
  const llmProxyPolicy = parseLlmProxyPolicySetting(settings);
  const billingGrace = parseBillingPastDueGrace(settings);
  const gateSecretsRetention = parseGateSecretsRetention(settings);
  const lowBalanceWarn = parseBillingLowBalanceWarnPercent(settings);
  const budgets = parseCheckBudgets(settings);
  const claim = parseCommentClaimSettings(settings);
  const signal = parseReviewSignalSettings(settings);
  const sweep = parseSweepSettings(settings);
  const ciStatusTimeout = parseCiStatusTimeout(settings);
  const reconcile = parseReconcileSettings(settings);
  const level = parseDefaultReviewLevel(settings);
  const recheck = parseRecheckAssignmentMaxBytes(settings);
  const attemptCap = parseReviewAttemptCapSetting(settings);
  const seats = parseReviewSeatSettings(settings);
  const lostReplySettle = parseLostReplySettle(settings);
  const preemptionGrace = parsePreemptionGrace(settings);
  const livenessHeartbeat = parseLivenessHeartbeatTimeout(settings);
  const drainCushion = parseDrainCushion(settings);
  const checkProgress = parseCheckProgress(settings);
  const maintenance = parseMaintenanceSettings(settings);
  const deploymentMode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const publicOrigin = parsePublicOrigin(
    settings === null ? undefined : settings.get(PUBLIC_ORIGIN_KEY),
    deploymentMode,
  );
  const reviews = resolveReviewRunState(
    parseReviewRouteWorkflowGate(settings),
    snapshot.platform,
    maintenance,
  );
  return c.json({
    concurrency: system.concurrency,
    min: CONCURRENCY_MIN,
    max: SYSTEM_CONCURRENCY_MAX,
    degraded: system.degraded,
    workspaceConcurrency: {
      value: workspaceConcurrency.value,
      min: CONCURRENCY_MIN,
      max: WORKSPACE_CONCURRENCY_MAX,
      degraded: workspaceConcurrency.degraded,
    },
    multiPush: {
      strategy: multiPush.strategy,
      debounceMs: multiPush.debounceMs,
      strategies: MULTI_PUSH_STRATEGIES,
      debounceMin: RAPID_PUSH_DEBOUNCE_MIN_MS,
      debounceMax: RAPID_PUSH_DEBOUNCE_MAX_MS,
      degraded: multiPush.degraded,
    },
    officialWorkspaceId: snapshot.officialWorkspaceId,
    proAppLimit: {
      value: proLimit.value,
      min: PRO_APP_LIMIT_MIN,
      max: PRO_APP_LIMIT_MAX,
      degraded: proLimit.degraded,
    },
    freeSharedBotAllowed: {
      value: freeSharedBotAllowed.value,
      degraded: freeSharedBotAllowed.degraded,
    },
    freeSharedBotMinGithubAgeDays: {
      value: freeSharedBotMinGithubAgeDays.value,
      min: FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MIN,
      max: FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MAX,
      degraded: freeSharedBotMinGithubAgeDays.degraded,
    },
    llmProxyEnabled: {
      value: llmProxyEnabled.value,
      degraded: llmProxyEnabled.degraded,
    },
    llmProxyPolicy: {
      value: llmProxyPolicy.value,
      bounds: LLM_PROXY_POLICY_FIELDS,
      degraded: llmProxyPolicy.degraded,
    },
    billingPastDueGraceHours: {
      hours: billingGrace.hours,
      min: BILLING_PAST_DUE_GRACE_MIN,
      max: BILLING_PAST_DUE_GRACE_MAX,
      degraded: billingGrace.degraded,
    },
    gateSecretsRetentionHours: {
      value: gateSecretsRetention.hours,
      min: GATE_SECRETS_RETENTION_HOURS_MIN,
      max: GATE_SECRETS_RETENTION_HOURS_MAX,
      degraded: gateSecretsRetention.degraded,
    },
    billingLowBalanceWarnPercent: {
      percent: lowBalanceWarn.percent,
      min: BILLING_LOW_BALANCE_WARN_PERCENT_MIN,
      max: BILLING_LOW_BALANCE_WARN_PERCENT_MAX,
      degraded: lowBalanceWarn.degraded,
    },
    checkBudgets: {
      terminalizeMs: budgets.terminalizeMs,
      updateMs: budgets.updateMs,
      terminalizeMin: CHECK_TERMINALIZE_MIN,
      terminalizeMax: CHECK_TERMINALIZE_MAX,
      updateMin: CHECK_UPDATE_MIN,
      updateMax: CHECK_UPDATE_MAX,
      degraded: budgets.degraded,
    },
    commentClaim: {
      retryMs: claim.retryMs,
      maxAttempts: claim.maxAttempts,
      outboxCap: claim.outboxCap,
      retryMin: COMMENT_CLAIM_RETRY_MIN,
      retryMax: COMMENT_CLAIM_RETRY_MAX,
      attemptsMin: COMMENT_CLAIM_ATTEMPTS_MIN,
      attemptsMax: COMMENT_CLAIM_ATTEMPTS_MAX,
      outboxMin: COMMENT_CLAIM_OUTBOX_MIN,
      outboxMax: COMMENT_CLAIM_OUTBOX_MAX,
      degraded: claim.degraded,
    },
    reviewSignal: {
      retryMs: signal.retryMs,
      maxAttempts: signal.maxAttempts,
      outboxCap: signal.outboxCap,
      backfillFrom: signal.backfillFrom,
      backfillTo: signal.backfillTo,
      retryMin: REVIEW_SIGNAL_RETRY_MIN,
      retryMax: REVIEW_SIGNAL_RETRY_MAX,
      attemptsMin: REVIEW_SIGNAL_ATTEMPTS_MIN,
      attemptsMax: REVIEW_SIGNAL_ATTEMPTS_MAX,
      outboxMin: REVIEW_SIGNAL_OUTBOX_MIN,
      outboxMax: REVIEW_SIGNAL_OUTBOX_MAX,
      degraded: signal.degraded,
    },
    reconcile: { values: reconcile.values, limits: RECONCILE_LIMITS, degraded: reconcile.issue !== null },
    sweep: {
      values: sweep.values,
      limits: SWEEP_LIMITS,
      degraded: sweep.issue !== null,
      invalid: sweep.issue?.kind === "invalid_rows" ? sweep.issue.fields : [],
    },
    ciStatusTimeout: {
      value: ciStatusTimeout.timeoutMs,
      min: CI_STATUS_TIMEOUT_MIN_MS,
      max: CI_STATUS_TIMEOUT_MAX_MS,
      degraded: ciStatusTimeout.degraded,
    },
    reviewLevel: { value: level.value, levels: REVIEW_LEVELS, degraded: level.degraded },
    recheckAssignment: {
      maxBytes: recheck.maxBytes,
      min: RECHECK_ASSIGNMENT_MIN,
      max: RECHECK_ASSIGNMENT_MAX,
      degraded: recheck.degraded,
    },
    attemptCap: {
      capMs: attemptCap.capMs,
      saved: attemptCap.saved,
      min: REVIEW_ATTEMPT_CAP_MIN_MS,
      max: REVIEW_ATTEMPT_CAP_MAX_MS,
      degraded: attemptCap.degraded,
    },
    seatSettings: {
      smallDiffMaxLines: seats.smallDiffMaxLines,
      smallDiffSeats: seats.smallDiffSeats,
      linesMin: SEATS_SMALL_DIFF_LINES_MIN,
      linesMax: SEATS_SMALL_DIFF_LINES_MAX,
      seatsMin: SEATS_SMALL_DIFF_SEATS_MIN,
      seatsMax: SEATS_SMALL_DIFF_SEATS_MAX,
      degraded: seats.degraded,
    },
    routeWorkflow: reviews.gate,
    lostReplySettle: {
      settleMs: lostReplySettle.settleMs,
      min: LOST_REPLY_SETTLE_MIN_MS,
      max: LOST_REPLY_SETTLE_MAX_MS,
      degraded: lostReplySettle.degraded,
    },
    preemptionGrace: {
      graceMs: preemptionGrace.graceMs,
      min: PREEMPTION_GRACE_MIN_MS,
      max: PREEMPTION_GRACE_MAX_MS,
      degraded: preemptionGrace.degraded,
    },
    livenessHeartbeat: {
      heartbeatTimeoutMs: livenessHeartbeat.heartbeatTimeoutMs,
      min: LIVENESS_HEARTBEAT_TIMEOUT_MIN_MS,
      max: LIVENESS_HEARTBEAT_TIMEOUT_MAX_MS,
      degraded: livenessHeartbeat.degraded,
    },
    drainCushion: {
      cushion: drainCushion.cushion,
      min: DRAIN_CUSHION_MIN,
      max: DRAIN_CUSHION_MAX,
      degraded: drainCushion.degraded,
    },
    checkProgress: {
      progressIntervalMs: checkProgress.progressIntervalMs,
      min: CHECK_PROGRESS_MIN_MS,
      max: CHECK_PROGRESS_MAX_MS,
      degraded: checkProgress.degraded,
    },
    admissionDrops24h: snapshot.admissionDrops,
    githubRateLimited24h: snapshot.githubRateLimited24h,
    queue,
    reviewsRunning: {
      answer: reviews.state,
      platform: reviews.platform,
      unreadableSource: reviews.unreadableSource ?? null,
      pausedApps: snapshot.pausedApps,
      appsHref: snapshot.appsHref,
    },
    publicOrigin: {
      value: publicOrigin,
      default: deploymentMode === "saas" ? PUBLIC_ORIGIN_SAAS_DEFAULT : null,
    },
    maintenance,
  });
}

async function readDurationReport(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  const rawCap = c.req.query("capMs");
  let capMs: number | null = null;
  if (rawCap !== undefined) {
    const parsed = Number(rawCap);
    if (!Number.isInteger(parsed) || parsed < DURATION_REPORT_CAP_MIN_MS || parsed > DURATION_REPORT_CAP_MAX_MS) {
      return c.json(
        {
          error: `capMs must be an integer in ${DURATION_REPORT_CAP_MIN_MS}..${DURATION_REPORT_CAP_MAX_MS}`,
        },
        400,
      );
    }
    capMs = parsed;
  }
  const readDb = sessionForRead(db, readD1Bookmark(c));
  return c.json(await readReviewDurationReport(readDb, { nowMs: Date.now(), capMs }));
}

function commentClaimBody(value: unknown): CommentClaimValues | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { retryMs, maxAttempts, outboxCap } = value as {
    retryMs?: unknown;
    maxAttempts?: unknown;
    outboxCap?: unknown;
  };
  return typeof retryMs === "number" && typeof maxAttempts === "number" && typeof outboxCap === "number"
    ? { retryMs, maxAttempts, outboxCap }
    : null;
}

function reviewSignalBody(value: unknown): ReviewSignalValues | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { retryMs, maxAttempts, outboxCap, backfillFrom, backfillTo } = value as {
    retryMs?: unknown;
    maxAttempts?: unknown;
    outboxCap?: unknown;
    backfillFrom?: unknown;
    backfillTo?: unknown;
  };
  if (typeof retryMs !== "number" || typeof maxAttempts !== "number" || typeof outboxCap !== "number") {
    return null;
  }
  if (backfillFrom !== null && typeof backfillFrom !== "string") return null;
  if (backfillTo !== null && typeof backfillTo !== "string") return null;
  return {
    retryMs,
    maxAttempts,
    outboxCap,
    backfillFrom: backfillFrom ?? null,
    backfillTo: backfillTo ?? null,
  };
}

function reviewLevelValue(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { value: level } = value as { value?: unknown };
  return typeof level === "string" ? level : null;
}
function checkBudgetsBody(value: unknown): CheckBudgetValues | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { terminalizeMs, updateMs } = value as { terminalizeMs?: unknown; updateMs?: unknown };
  return typeof terminalizeMs === "number" && typeof updateMs === "number"
    ? { terminalizeMs, updateMs }
    : null;
}

function maintenanceBody(value: unknown): { enabled: boolean; reason?: string | null } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { enabled, reason } = value as { enabled?: unknown; reason?: unknown };
  if (typeof enabled !== "boolean") return null;
  if (reason !== undefined && reason !== null && typeof reason !== "string") return null;
  return { enabled, reason };
}

async function setRuntime(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  let concurrency: unknown;
  let rawWorkspaceConcurrency: unknown;
  let rawMultiPush: unknown;
  let rawBudgets: unknown;
  let rawClaim: unknown;
  let rawSignal: unknown;
  let rawSweep: unknown;
  let rawCiStatusTimeout: unknown;
  let rawReconcile: unknown;
  let rawLevel: unknown;
  let rawRecheck: unknown;
  let rawAttemptCap: unknown;
  let rawLostReply: unknown;
  let rawPreemptionGrace: unknown;
  let rawLiveness: unknown;
  let rawDrainCushion: unknown;
  let rawCheckProgress: unknown;
  let rawMaintenance: unknown;
  let rawRouteWorkflow: unknown;
  let rawSeatSettings: unknown;
  let rawProAppLimit: unknown;
  let rawFreeSharedBotAllowed: unknown;
  let rawFreeSharedBotMinGithubAgeDays: unknown;
  let rawLlmProxyEnabled: unknown;
  let rawLlmProxyPolicy: unknown;
  let rawPublicOrigin: unknown;
  let rawBillingGrace: unknown;
  let rawBillingLowBalanceWarn: unknown;
  let rawGateSecretsRetentionHours: unknown;
  try {
    const body = (await c.req.json()) as {
      concurrency?: unknown;
      workspaceConcurrency?: unknown;
      multiPush?: unknown;
      checkBudgets?: unknown;
      commentClaim?: unknown;
      reviewSignal?: unknown;
      sweep?: unknown;
      ciStatusTimeout?: unknown;
      reconcile?: unknown;
      reviewLevel?: unknown;
      recheckAssignment?: unknown;
      attemptCap?: unknown;
      lostReplySettle?: unknown;
      preemptionGrace?: unknown;
      livenessHeartbeat?: unknown;
      drainCushion?: unknown;
      checkProgress?: unknown;
      maintenance?: unknown;
      routeWorkflow?: unknown;
      seatSettings?: unknown;
      proAppLimit?: unknown;
      freeSharedBotAllowed?: unknown;
      freeSharedBotMinGithubAgeDays?: unknown;
      llmProxyEnabled?: unknown;
      llmProxyPolicy?: unknown;
      publicOrigin?: unknown;
      billingPastDueGraceHours?: unknown;
      billingLowBalanceWarnPercent?: unknown;
      gateSecretsRetentionHours?: unknown;
    };
    concurrency = body.concurrency;
    rawWorkspaceConcurrency = body.workspaceConcurrency;
    rawMultiPush = body.multiPush;
    rawBudgets = body.checkBudgets;
    rawClaim = body.commentClaim;
    rawSignal = body.reviewSignal;
    rawSweep = body.sweep;
    rawCiStatusTimeout = body.ciStatusTimeout;
    rawReconcile = body.reconcile;
    rawLevel = body.reviewLevel;
    rawRecheck = body.recheckAssignment;
    rawAttemptCap = body.attemptCap;
    rawLostReply = body.lostReplySettle;
    rawPreemptionGrace = body.preemptionGrace;
    rawLiveness = body.livenessHeartbeat;
    rawDrainCushion = body.drainCushion;
    rawCheckProgress = body.checkProgress;
    rawMaintenance = body.maintenance;
    rawRouteWorkflow = body.routeWorkflow;
    rawSeatSettings = body.seatSettings;
    rawProAppLimit = body.proAppLimit;
    rawFreeSharedBotAllowed = body.freeSharedBotAllowed;
    rawFreeSharedBotMinGithubAgeDays = body.freeSharedBotMinGithubAgeDays;
    rawLlmProxyEnabled = body.llmProxyEnabled;
    rawLlmProxyPolicy = body.llmProxyPolicy;
    rawPublicOrigin = body.publicOrigin;
    rawBillingGrace = body.billingPastDueGraceHours;
    rawBillingLowBalanceWarn = body.billingLowBalanceWarnPercent;
    rawGateSecretsRetentionHours = body.gateSecretsRetentionHours;
  } catch {
  }
  if (rawRouteWorkflow !== undefined) {
    return c.json(
      {
        error:
          "routeWorkflow is no longer writable here: the review routing gate is owned by the deploy pipeline and opens after a successful deploy",
      },
      400,
    );
  }
  if (
    [
      concurrency,
      rawWorkspaceConcurrency,
      rawMultiPush,
      rawBudgets,
      rawClaim,
      rawSignal,
      rawSweep,
      rawCiStatusTimeout,
      rawReconcile,
      rawLevel,
      rawRecheck,
      rawAttemptCap,
      rawLostReply,
      rawPreemptionGrace,
      rawLiveness,
      rawDrainCushion,
      rawCheckProgress,
      rawMaintenance,
      rawSeatSettings,
      rawProAppLimit,
      rawFreeSharedBotAllowed,
      rawFreeSharedBotMinGithubAgeDays,
      rawLlmProxyEnabled,
      rawLlmProxyPolicy,
      rawPublicOrigin,
      rawBillingGrace,
      rawBillingLowBalanceWarn,
      rawGateSecretsRetentionHours,
    ].filter((value) => value !== undefined).length > 1
  ) {
    return c.json(
      {
        error:
          "body must carry exactly one of concurrency | workspaceConcurrency | multiPush | checkBudgets | commentClaim | reviewSignal | sweep | ciStatusTimeout | reconcile | reviewLevel | recheckAssignment | attemptCap | lostReplySettle | preemptionGrace | livenessHeartbeat | drainCushion | checkProgress | maintenance | seatSettings | proAppLimit | freeSharedBotAllowed | freeSharedBotMinGithubAgeDays | llmProxyEnabled | billingPastDueGraceHours | billingLowBalanceWarnPercent | llmProxyPolicy | publicOrigin | gateSecretsRetentionHours",
      },
      400,
    );
  }
  if (rawWorkspaceConcurrency !== undefined) {
    const value =
      typeof rawWorkspaceConcurrency === "object" &&
      rawWorkspaceConcurrency !== null &&
      !Array.isArray(rawWorkspaceConcurrency) &&
      "value" in rawWorkspaceConcurrency
        ? rawWorkspaceConcurrency.value
        : undefined;
    if (typeof value !== "number") {
      return c.json(
        {
          error: `body must be { workspaceConcurrency: { value: <integer in ${CONCURRENCY_MIN}..${WORKSPACE_CONCURRENCY_MAX}> } }`,
        },
        400,
      );
    }
    try {
      const saved = await setWorkspaceDefaultConcurrency(db, value, login);
      return c.json({
        workspaceConcurrency: {
          value: saved,
          min: CONCURRENCY_MIN,
          max: WORKSPACE_CONCURRENCY_MAX,
          degraded: false,
        },
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawMultiPush !== undefined) {
    const group =
      typeof rawMultiPush === "object" &&
      rawMultiPush !== null &&
      !Array.isArray(rawMultiPush)
        ? rawMultiPush
        : null;
    if (
      group === null ||
      !("strategy" in group) ||
      !("debounceMs" in group) ||
      typeof group.strategy !== "string" ||
      typeof group.debounceMs !== "number"
    ) {
      return c.json(
        {
          error:
            "body must be { multiPush: { strategy: 'preempt' | 'coalesce_wait', debounceMs: <integer in 0..60000> } }",
        },
        400,
      );
    }
    try {
      const saved = await setMultiPushSettings(
        db,
        { strategy: group.strategy as MultiPushStrategy, debounceMs: group.debounceMs },
        login,
      );
      return c.json({
        multiPush: {
          strategy: saved.strategy,
          debounceMs: saved.debounceMs,
          strategies: MULTI_PUSH_STRATEGIES,
          debounceMin: RAPID_PUSH_DEBOUNCE_MIN_MS,
          debounceMax: RAPID_PUSH_DEBOUNCE_MAX_MS,
          degraded: false,
        },
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawMaintenance !== undefined) {
    const mode = maintenanceBody(rawMaintenance);
    if (mode === null) {
      return c.json({ error: "body must be { maintenance: { enabled, reason? } }" }, 400);
    }
    const now = new Date().toISOString();
    await setMaintenanceMode(db, { ...mode, actor: login }, now);
    return c.json({ maintenance: await getMaintenanceMode(db) });
  }
  if (rawClaim !== undefined) {
    const trio = commentClaimBody(rawClaim);
    if (trio === null) {
      return c.json(
        { error: "body must be { commentClaim: { retryMs, maxAttempts, outboxCap } }" },
        400,
      );
    }
    try {
      return c.json({ commentClaim: await setCommentClaimSettings(db, trio, login) });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawSignal !== undefined) {
    const group = reviewSignalBody(rawSignal);
    if (group === null) {
      return c.json(
        {
          error:
            "body must be { reviewSignal: { retryMs, maxAttempts, outboxCap, backfillFrom, backfillTo } }",
        },
        400,
      );
    }
    try {
      return c.json({ reviewSignal: await setReviewSignalSettings(db, group, login) });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawReconcile !== undefined) {
    try {
      return c.json({ reconcile: await setReconcileSettings(db, rawReconcile, login) });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawSweep !== undefined) {
    try {
      return c.json({ sweep: await setSweepSettings(db, rawSweep, login) });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawCiStatusTimeout !== undefined) {
    const group =
      typeof rawCiStatusTimeout === "object" &&
      rawCiStatusTimeout !== null &&
      !Array.isArray(rawCiStatusTimeout)
        ? (rawCiStatusTimeout as Record<string, unknown>)
        : null;
    const value =
      group !== null && Object.keys(group).length === 1 && "value" in group ? group.value : undefined;
    if (typeof value !== "number") {
      return c.json(
        {
          error: `body must be { ciStatusTimeout: { value: <integer in ${CI_STATUS_TIMEOUT_MIN_MS}..${CI_STATUS_TIMEOUT_MAX_MS}> } }`,
        },
        400,
      );
    }
    try {
      const saved = await setCiStatusTimeoutMs(db, value, login);
      return c.json({
        ciStatusTimeout: {
          value: saved,
          min: CI_STATUS_TIMEOUT_MIN_MS,
          max: CI_STATUS_TIMEOUT_MAX_MS,
          degraded: false,
        },
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawRecheck !== undefined) {
    const maxBytes =
      typeof rawRecheck === "object" && rawRecheck !== null && "maxBytes" in rawRecheck
        ? rawRecheck.maxBytes
        : undefined;
    if (typeof maxBytes !== "number") {
      return c.json({ error: "body must be { recheckAssignment: { maxBytes } }" }, 400);
    }
    try {
      return c.json({
        recheckAssignment: {
          maxBytes: await setRecheckAssignmentMaxBytes(db, maxBytes, login),
        },
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawAttemptCap !== undefined) {
    const capMs =
      typeof rawAttemptCap === "object" && rawAttemptCap !== null && "capMs" in rawAttemptCap
        ? rawAttemptCap.capMs
        : undefined;
    if (typeof capMs !== "number") {
      return c.json({ error: "body must be { attemptCap: { capMs } }" }, 400);
    }
    try {
      return c.json({ attemptCap: { capMs: await setReviewAttemptCap(db, capMs, login) } });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawLostReply !== undefined) {
    const settleMs =
      typeof rawLostReply === "object" && rawLostReply !== null && "settleMs" in rawLostReply
        ? rawLostReply.settleMs
        : undefined;
    if (typeof settleMs !== "number") {
      return c.json({ error: "body must be { lostReplySettle: { settleMs } }" }, 400);
    }
    try {
      return c.json({ lostReplySettle: { settleMs: await setLostReplySettleMs(db, settleMs, login) } });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawPreemptionGrace !== undefined) {
    const graceMs =
      typeof rawPreemptionGrace === "object" &&
      rawPreemptionGrace !== null &&
      "graceMs" in rawPreemptionGrace
        ? rawPreemptionGrace.graceMs
        : undefined;
    if (typeof graceMs !== "number") {
      return c.json({ error: "body must be { preemptionGrace: { graceMs } }" }, 400);
    }
    try {
      return c.json({ preemptionGrace: { graceMs: await setPreemptionGraceMs(db, graceMs, login) } });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawLiveness !== undefined) {
    const heartbeatTimeoutMs =
      typeof rawLiveness === "object" &&
      rawLiveness !== null &&
      "heartbeatTimeoutMs" in rawLiveness
        ? rawLiveness.heartbeatTimeoutMs
        : undefined;
    if (typeof heartbeatTimeoutMs !== "number") {
      return c.json({ error: "body must be { livenessHeartbeat: { heartbeatTimeoutMs } }" }, 400);
    }
    try {
      return c.json({
        livenessHeartbeat: {
          heartbeatTimeoutMs: await setLivenessHeartbeatTimeoutMs(db, heartbeatTimeoutMs, login),
        },
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawDrainCushion !== undefined) {
    const cushion =
      typeof rawDrainCushion === "object" &&
      rawDrainCushion !== null &&
      "cushion" in rawDrainCushion
        ? rawDrainCushion.cushion
        : undefined;
    if (typeof cushion !== "number") {
      return c.json({ error: "body must be { drainCushion: { cushion } }" }, 400);
    }
    try {
      return c.json({ drainCushion: { cushion: await setDrainCushion(db, cushion, login) } });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawCheckProgress !== undefined) {
    const progressIntervalMs =
      typeof rawCheckProgress === "object" &&
      rawCheckProgress !== null &&
      "progressIntervalMs" in rawCheckProgress
        ? rawCheckProgress.progressIntervalMs
        : undefined;
    if (typeof progressIntervalMs !== "number") {
      return c.json({ error: "body must be { checkProgress: { progressIntervalMs } }" }, 400);
    }
    try {
      return c.json({
        checkProgress: {
          progressIntervalMs: await setCheckProgressIntervalMs(db, progressIntervalMs, login),
        },
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawLevel !== undefined) {
    const level = reviewLevelValue(rawLevel);
    if (level === null) {
      return c.json({ error: "body must be { reviewLevel: { value } }" }, 400);
    }
    try {
      return c.json({
        reviewLevel: { value: await setDefaultReviewLevel(db, level as ReviewLevel, login) },
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawSeatSettings !== undefined) {
    const pair =
      typeof rawSeatSettings === "object" && rawSeatSettings !== null
        ? (rawSeatSettings as { smallDiffMaxLines?: unknown; smallDiffSeats?: unknown })
        : {};
    if (typeof pair.smallDiffMaxLines !== "number" || typeof pair.smallDiffSeats !== "number") {
      return c.json(
        { error: "body must be { seatSettings: { smallDiffMaxLines, smallDiffSeats } }" },
        400,
      );
    }
    try {
      return c.json({
        seatSettings: await setReviewSeatSettings(
          db,
          { smallDiffMaxLines: pair.smallDiffMaxLines, smallDiffSeats: pair.smallDiffSeats },
          login,
        ),
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawBudgets !== undefined) {
    const pair = checkBudgetsBody(rawBudgets);
    if (pair === null) {
      return c.json({ error: "body must be { checkBudgets: { terminalizeMs, updateMs } }" }, 400);
    }
    try {
      return c.json({ checkBudgets: await setCheckBudgets(db, pair, login) });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawProAppLimit !== undefined) {
    if (typeof rawProAppLimit !== "number") {
      return c.json(
        { error: `body must be { proAppLimit: <integer in ${PRO_APP_LIMIT_MIN}..${PRO_APP_LIMIT_MAX}> }` },
        400,
      );
    }
    try {
      return c.json({ proAppLimit: await setProAppLimit(db, rawProAppLimit, login) });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawFreeSharedBotAllowed !== undefined) {
    if (typeof rawFreeSharedBotAllowed !== "boolean") {
      return c.json({ error: "body must be { freeSharedBotAllowed: <boolean> }" }, 400);
    }
    try {
      return c.json({
        freeSharedBotAllowed: await setFreeSharedBotAllowed(db, rawFreeSharedBotAllowed, login),
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawLlmProxyEnabled !== undefined) {
    if (typeof rawLlmProxyEnabled !== "boolean") {
      return c.json({ error: "body must be { llmProxyEnabled: <boolean> }" }, 400);
    }
    try {
      return c.json({
        llmProxyEnabled: await setLlmProxyEnabled(db, rawLlmProxyEnabled, login),
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawLlmProxyPolicy !== undefined) {
    if (
      typeof rawLlmProxyPolicy !== "object" ||
      rawLlmProxyPolicy === null ||
      Array.isArray(rawLlmProxyPolicy)
    ) {
      return c.json({ error: "body must be { llmProxyPolicy: <object> }" }, 400);
    }
    try {
      return c.json({
        llmProxyPolicy: await setLlmProxyPolicy(db, rawLlmProxyPolicy, login),
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawPublicOrigin !== undefined) {
    const deploymentMode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
    if (rawPublicOrigin !== null && typeof rawPublicOrigin !== "string") {
      return c.json({ error: "body must be { publicOrigin: <https origin | null> }" }, 400);
    }
    try {
      const saved = await setPublicOrigin(db, rawPublicOrigin, login, new Date().toISOString());
      return c.json({
        publicOrigin: {
          value: saved,
          default: deploymentMode === "saas" ? PUBLIC_ORIGIN_SAAS_DEFAULT : null,
        },
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawFreeSharedBotMinGithubAgeDays !== undefined) {
    if (typeof rawFreeSharedBotMinGithubAgeDays !== "number") {
      return c.json(
        {
          error: `body must be { freeSharedBotMinGithubAgeDays: <integer in ${FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MIN}..${FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MAX}> }`,
        },
        400,
      );
    }
    try {
      return c.json({
        freeSharedBotMinGithubAgeDays: await setFreeSharedBotMinGithubAgeDays(
          db,
          rawFreeSharedBotMinGithubAgeDays,
          login,
        ),
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawBillingGrace !== undefined) {
    if (typeof rawBillingGrace !== "number") {
      return c.json(
        {
          error: `body must be { billingPastDueGraceHours: <integer in ${BILLING_PAST_DUE_GRACE_MIN}..${BILLING_PAST_DUE_GRACE_MAX}> }`,
        },
        400,
      );
    }
    try {
      return c.json({
        billingPastDueGraceHours: await setBillingPastDueGrace(db, rawBillingGrace, login),
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawGateSecretsRetentionHours !== undefined) {
    if (typeof rawGateSecretsRetentionHours !== "number") {
      return c.json(
        {
          error: `body must be { gateSecretsRetentionHours: <integer in ${GATE_SECRETS_RETENTION_HOURS_MIN}..${GATE_SECRETS_RETENTION_HOURS_MAX}> }`,
        },
        400,
      );
    }
    try {
      return c.json({
        gateSecretsRetentionHours: await setGateSecretsRetentionHours(
          db,
          rawGateSecretsRetentionHours,
          login,
        ),
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (rawBillingLowBalanceWarn !== undefined) {
    if (typeof rawBillingLowBalanceWarn !== "number") {
      return c.json(
        {
          error: `body must be { billingLowBalanceWarnPercent: <integer in ${BILLING_LOW_BALANCE_WARN_PERCENT_MIN}..${BILLING_LOW_BALANCE_WARN_PERCENT_MAX}> }`,
        },
        400,
      );
    }
    try {
      return c.json({
        billingLowBalanceWarnPercent: await setBillingLowBalanceWarnPercent(
          db,
          rawBillingLowBalanceWarn,
          login,
        ),
      });
    } catch (error) {
      if (error instanceof RuntimeConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  }
  if (!isConcurrencyValue(concurrency, SYSTEM_CONCURRENCY_MAX)) {
    return c.json(
      { error: `body must be { concurrency: <integer in ${CONCURRENCY_MIN}..${SYSTEM_CONCURRENCY_MAX}> }` },
      400,
    );
  }
  return c.json({ concurrency: await setSystemConcurrency(db, concurrency, login) });
}

async function assignOfficialWorkspace(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  let value: unknown;
  try {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body === "object" && body !== null && "workspaceId" in body) {
      value = body.workspaceId;
    }
  } catch {
  }
  if (!(value === null || (typeof value === "string" && value.length > 0))) {
    return c.json({ error: "body must be { workspaceId: <id> | null }" }, 400);
  }
  try {
    return c.json({
      workspaceId: await setOfficialWorkspace(db, {
        workspaceId: value,
        actor: login,
        now: new Date().toISOString(),
        // The operator console is mounted only on `saas` (`src/worker/index.ts`),
        // so this route never runs in the unlimited `self-hosted` shape.
        mode: "saas",
      }),
    });
  } catch (error) {
    if (error instanceof UnknownWorkspaceError) return c.json({ error: "workspace not found" }, 400);
    if (error instanceof OfficialWorkspaceRefusalError) {
      return c.json({ error: error.message, code: error.reason }, 409);
    }
    throw error;
  }
}

function assignScopeSwitch(kind: "app" | "bot") {
  return async function assignScope(c: AdminContext): Promise<Response> {
    const login = await operatorLogin(c);
    if (!login) return c.notFound();
    const db = adminMutationDb(c);
    if (!db) return c.notFound();
    let scope: unknown;
    let confirm: unknown;
    try {
      const body = (await c.req.json()) as { scope?: unknown; confirm?: unknown };
      scope = body.scope;
      confirm = body.confirm;
    } catch {
    }
    if (scope !== "owned" && scope !== "shared") {
      return c.json({ error: 'body must be { scope: "owned" | "shared" }' }, 400);
    }
    const botId = c.req.param("botId");
    if (!botId) return c.notFound();
    const args = {
      scope: scope as BotScope,
      confirm: confirm === true,
      actor: login,
      now: new Date().toISOString(),
    };
    const ownerWorkspace =
      kind === "app" ? null : await readBotOwnerWorkspace(db, botId);
    const outcome =
      kind === "app"
        ? await setAppScope(db, { appId: botId, ...args })
        : await setReviewBotScope(db, {
            botId,
            ...args,
            authority: { workspaceId: ownerWorkspace ?? "", role: "owner" },
          });
    const noun = kind === "app" ? "app" : "bot";
    if (outcome.outcome === "bot_not_found") return c.json({ error: `${noun} not found` }, 404);
    if (outcome.outcome === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (outcome.outcome === "archived") {
      return c.json({ error: `${noun} is archived — restore it before changing its scope` }, 409);
    }
    if (outcome.outcome === "outside_official_workspace") {
      return c.json({ error: `${noun} is outside the official workspace` }, 409);
    }
    if (outcome.outcome === "official_default_app") {
      return c.json({ error: `${noun} is the official workspace's default App` }, 409);
    }
    if (outcome.outcome === "confirm_required") {
      return c.json({ error: "unsharing requires confirm: true" }, 400);
    }
    // The same base-binding generation the dashboard switch advances: the
    // operator mount opens its own primary session, and a session-keyed
    // invalidation would miss the entry the picker serves.
    if (kind === "app") invalidateInstallationReposCacheFor(c.env.DB ?? null, botId);
    return c.json({ botId, scope: outcome.scope, sharedAt: outcome.sharedAt });
  };
}

const assignAppScope = assignScopeSwitch("app");
const assignReviewBotScope = assignScopeSwitch("bot");

async function readBots(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  const parsed = parseAdminListQuery((name) => c.req.query(name));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const page = await listBotScopes(db, parsed.query);
  return c.json({
    bots: page.rows.map((row) => ({
      botId: row.id,
      name: row.name,
      githubAppId: row.github_app_id,
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_name,
      isOfficial: Boolean(row.is_official),
      scope: row.scope,
      sharedAt: row.shared_at,
      botScope: row.bot_scope,
      botSharedAt: row.bot_shared_at,
      installationCount: row.installation_count,
      liveTargetCount: row.live_target_count,
      deletedAt: row.deleted_at,
    })),
    pagination: adminPaginationOf(parsed.query, page.total),
  });
}

async function readWorkspaces(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  const parsed = parseAdminListQuery((name) => c.req.query(name));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const [page, official] = await Promise.all([
    listWorkspaces(db, new Date().toISOString(), parsed.query),
    readOfficialWorkspace(db),
  ]);
  return c.json({
    workspaces: page.rows,
    officialWorkspaceId: official?.id ?? null,
    officialWorkspaceName: official?.name ?? null,
    pagination: adminPaginationOf(parsed.query, page.total),
  });
}

async function readUsage(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  const parsed = parseAdminListQuery((name) => c.req.query(name));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const window = reviewUsageMonth(new Date());
  const page = await readReviewUsagePage(db, window, parsed.query);
  return c.json({
    month: window.month,
    workspaces: page.rows,
    pagination: adminPaginationOf(parsed.query, page.total),
  });
}

/**
 * Deployment-operator removal of one user account: tombstone and row delete
 * commit together (the store's batch), and the acting operator is recorded as
 * `removed_by`. Refuses removing oneself and refuses a sole workspace owner.
 */
async function removeUserRoute(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  const targetLogin = c.req.param("login");
  if (!targetLogin) return c.json({ error: "user_not_found" }, 404);
  if (targetLogin.toLowerCase() === login.toLowerCase()) {
    return c.json({ error: "self_removal_forbidden" }, 400);
  }
  const target = await getUserByLogin(db, targetLogin);
  if (target === null) return c.json({ error: "user_not_found" }, 404);
  const removed = await deleteUser(db, target.id, login);
  if (!removed) return c.json({ error: "user_removal_refused" }, 409);
  return c.json({ deleted: true });
}

async function readUsers(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  const parsed = parseAdminListQuery((name) => c.req.query(name));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const page = await listUsers(db, new Date().toISOString(), parsed.query);
  return c.json({
    users: page.rows.map((user) => ({ ...user, isOperator: isPlatformOperator(c.env, user.login) })),
    pagination: adminPaginationOf(parsed.query, page.total),
  });
}

async function assignPlan(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  let planId: unknown;
  try {
    const body = (await c.req.json()) as { planId?: unknown };
    planId = body.planId;
  } catch {
  }
  if (typeof planId !== "string" || planId.length === 0) {
    return c.json({ error: "body must be { planId: <id from the plans catalogue> }" }, 400);
  }
  const workspaceId = c.req.param("id");
  if (!workspaceId) return c.notFound();
  const outcome = await setWorkspacePlan(db, {
    workspaceId,
    planId,
    actorLogin: login,
    now: new Date().toISOString(),
  });
  if (outcome.kind === "unknown_plan") {
    return c.json(
      { error: `unknown planId ${JSON.stringify(planId)}: the plans catalogue has no such row` },
      400,
    );
  }
  if (outcome.kind === "unknown_workspace") {
    return c.json({ error: "workspace not found" }, 404);
  }
  return c.json({ workspaceId, planId: outcome.planId });
}

/**
 * `POST /api/workspaces/:id/credit-grants` — the one operator comp writer.
 *
 * It applies an audited `credit.comp_granted` event: a `comp` lot, never a
 * top-up purchase, so nothing here can stand in for a paid Phase 2 product. The
 * amount is positive safe-integer micro-Credits and the reason is required,
 * because the audit row is the operator's only record.
 *
 * A refused grant is a CLIENT error, never a 500: the store reports the
 * canonical rejection (`rejected`) or an unapplyable state (`refused`), and only
 * an applied grant answers 201 with its id.
 */
async function grantCredits(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  const workspaceId = c.req.param("id");
  if (!workspaceId) return c.notFound();

  let parsed: unknown = {};
  try {
    parsed = await c.req.json();
  } catch {
  }
  const invalid = (detail: string) => c.json({ error: `invalid credit grant: ${detail}` }, 400);
  if (parsed === null || typeof parsed !== "object") return invalid("body must be a JSON object");
  const { amountMicros, expiresAt, reason, intentKey } = parsed as {
    amountMicros?: unknown;
    expiresAt?: unknown;
    reason?: unknown;
    intentKey?: unknown;
  };
  if (typeof amountMicros !== "number" || !Number.isSafeInteger(amountMicros) || amountMicros <= 0) {
    return invalid("amountMicros must be a positive safe integer of micro-Credits");
  }
  if (typeof reason !== "string" || reason.trim().length === 0) {
    return invalid("reason must be non-empty");
  }
  if (
    intentKey !== undefined &&
    (typeof intentKey !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(intentKey))
  ) {
    return invalid("intentKey must be 8-128 letters, digits, dot, colon, underscore or hyphen");
  }
  const now = new Date().toISOString();
  if (expiresAt !== undefined && expiresAt !== null) {
    if (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt))) {
      return invalid("expiresAt must be an RFC3339 instant");
    }
    if (new Date(expiresAt).toISOString() <= now) {
      return invalid("expiresAt must be in the future");
    }
  }

  const workspace = await db
    .prepare("SELECT 1 AS found FROM workspaces WHERE id = ? AND deleted_at IS NULL")
    .bind(workspaceId)
    .first<{ found: number }>();
  if (workspace === null) return c.json({ error: "workspace not found" }, 404);

  const normalizedExpiry = typeof expiresAt === "string" ? new Date(expiresAt).toISOString() : null;
  const outcome = await applyOperatorCreditGrant(db, {
    workspaceId,
    amountMicros,
    expiresAt: normalizedExpiry,
    reason,
    actorLogin: login,
    now,
    ...(typeof intentKey === "string" ? { intentKey } : {}),
  });
  if (outcome.status === "rejected") return invalid(outcome.reason);
  if (outcome.status === "refused") {
    return c.json({ error: `credit grant refused: ${outcome.reason}` }, 409);
  }
  return c.json(
    { grantId: outcome.grantId, workspaceId, amountMicros, expiresAt: normalizedExpiry },
    201,
  );
}

async function setSlug(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  let slug: unknown;
  try {
    const body = (await c.req.json()) as { slug?: unknown };
    slug = body.slug;
  } catch {
  }
  if (typeof slug !== "string" || !WORKSPACE_SLUG_PATTERN.test(slug)) {
    return c.json(
      { error: "body must be { slug: 2-39 lowercase letters, digits or hyphens, starting with a letter or digit }" },
      400,
    );
  }
  if (RESERVED_WORKSPACE_SLUGS.has(slug)) {
    return c.json({ error: `slug ${JSON.stringify(slug)} is reserved by the dashboard` }, 409);
  }
  const workspaceId = c.req.param("id");
  if (!workspaceId) return c.notFound();
  const outcome = await setWorkspaceSlug(db, {
    workspaceId,
    slug,
    actorLogin: login,
    now: new Date().toISOString(),
  });
  if (outcome.kind === "slug_taken") {
    return c.json({ error: `another workspace already uses the slug ${JSON.stringify(slug)}` }, 409);
  }
  if (outcome.kind === "slug_is_workspace_id") {
    return c.json({ error: `slug ${JSON.stringify(slug)} is another workspace's id` }, 409);
  }
  if (outcome.kind === "unknown_workspace") {
    return c.json({ error: "workspace not found" }, 404);
  }
  return c.json({ workspaceId, slug: outcome.slug });
}

async function readQuotaVersions(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  return c.json(await listQuotaVersions(db, new Date()));
}

async function previewQuotaVersion(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  let parsed: unknown = {};
  try {
    parsed = await c.req.json();
  } catch {
  }
  const outcome = await runQuotaPreview(db, parsed, new Date());
  return outcome.ok ? c.json(outcome.value) : c.json({ error: outcome.error }, outcome.status);
}

async function readTopupPacks(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  const [packs, catalog] = await Promise.all([listTopupPacks(db), listTopupCatalogVersions(db)]);
  return c.json({ packs, catalog });
}

async function createTopupPackRoute(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  let parsed: unknown = {};
  try {
    parsed = await c.req.json();
  } catch {
  }
  const outcome = await runTopupPackCreate(db, parsed, login, new Date().toISOString());
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  return c.json(outcome.value, 201);
}

async function updateTopupPackRoute(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  const packId = c.req.param("id");
  if (!packId) return c.notFound();
  let parsed: unknown = {};
  try {
    parsed = await c.req.json();
  } catch {
  }
  const outcome = await runTopupPackUpdate(db, packId, parsed, login, new Date().toISOString());
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  return c.json(outcome.value);
}

async function publishQuotaVersion(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  let parsed: unknown = {};
  try {
    parsed = await c.req.json();
  } catch {
  }
  const outcome = await runQuotaPublish(db, parsed, new Date(), login);
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  return c.json(outcome.value, 201);
}

type WorkspaceBillingQueryParse =
  | { ok: true; query: WorkspaceBillingQuery }
  | { ok: false; error: string };

function parseWorkspaceBillingPage(
  get: (name: string) => string | undefined,
  name: "lotsPage" | "ledgerPage" | "inboxPage",
): number | { error: string } {
  const raw = get(name);
  if (raw === undefined) return 1;
  const error = { error: `${name} must be a positive integer` };
  if (!/^[0-9]+$/.test(raw)) return error;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) return error;
  return value;
}

function parseWorkspaceBillingQuery(get: (name: string) => string | undefined): WorkspaceBillingQueryParse {
  const lotsPage = parseWorkspaceBillingPage(get, "lotsPage");
  if (typeof lotsPage !== "number") return { ok: false, ...lotsPage };
  const ledgerPage = parseWorkspaceBillingPage(get, "ledgerPage");
  if (typeof ledgerPage !== "number") return { ok: false, ...ledgerPage };
  const inboxPage = parseWorkspaceBillingPage(get, "inboxPage");
  if (typeof inboxPage !== "number") return { ok: false, ...inboxPage };

  const rawLimit = get("limit");
  let limit = WORKSPACE_BILLING_VIEW_LIMIT;
  if (rawLimit !== undefined) {
    const invalid = {
      error: `limit must be an integer in 1..${WORKSPACE_BILLING_VIEW_LIMIT_MAX}`,
    };
    if (!/^[0-9]+$/.test(rawLimit)) return { ok: false, ...invalid };
    const parsed = Number(rawLimit);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > WORKSPACE_BILLING_VIEW_LIMIT_MAX) {
      return { ok: false, ...invalid };
    }
    limit = parsed;
  }

  for (const [name, page] of [
    ["lotsPage", lotsPage],
    ["ledgerPage", ledgerPage],
    ["inboxPage", inboxPage],
  ] as const) {
    if (!Number.isSafeInteger((page - 1) * limit)) {
      return { ok: false, error: `${name} is out of range for limit ${limit}` };
    }
  }

  const rawOutcome = get("inboxOutcome");
  let inboxOutcome: WorkspaceBillingInboxOutcome | null = null;
  if (rawOutcome !== undefined) {
    if (!WORKSPACE_BILLING_INBOX_OUTCOMES.includes(rawOutcome as WorkspaceBillingInboxOutcome)) {
      return {
        ok: false,
        error: `inboxOutcome must be one of ${WORKSPACE_BILLING_INBOX_OUTCOMES.join(", ")}`,
      };
    }
    inboxOutcome = rawOutcome as WorkspaceBillingInboxOutcome;
  }

  const inboxQuery = (get("inboxQuery") ?? "").trim();
  if (inboxQuery.length > ADMIN_LIST_Q_MAX) {
    return { ok: false, error: `inboxQuery must be ${ADMIN_LIST_Q_MAX} characters or fewer` };
  }

  return {
    ok: true,
    query: {
      lotsPage,
      ledgerPage,
      inboxPage,
      limit,
      inboxOutcome,
      inboxQuery,
    },
  };
}

/** `GET /api/workspaces/:id/billing` — read-only billing troubleshooting view. */
async function readWorkspaceBilling(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  const workspaceId = c.req.param("id");
  if (!workspaceId) return c.notFound();
  const parsed = parseWorkspaceBillingQuery((name) => c.req.query(name));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const view = await readWorkspaceBillingTroubleshooting(db, workspaceId, parsed.query);
  if (view === null) return c.json({ error: "workspace not found" }, 404);
  return c.json(view);
}

async function readSupportGrants(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  return c.json({ grants: await listAllActiveSupportGrants(db, new Date().toISOString()) });
}

type GrantBody = {
  workspaceId?: unknown;
  operatorLogin?: unknown;
  reason?: unknown;
  ttlHours?: unknown;
};

async function createGrant(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  let parsed: unknown = {};
  try {
    parsed = await c.req.json();
  } catch {
  }
  const invalid = (detail: string) => c.json({ error: `invalid support grant: ${detail}` }, 400);
  if (parsed === null || typeof parsed !== "object") return invalid("body must be a JSON object");
  const { workspaceId, operatorLogin: targetLogin, reason, ttlHours } = parsed as GrantBody;
  if (typeof workspaceId !== "string" || workspaceId.length === 0) {
    return invalid("workspaceId must be a non-empty workspace id");
  }
  if (typeof targetLogin !== "string" || targetLogin.length === 0) {
    return invalid("operatorLogin must be a non-empty GitHub login");
  }
  if (typeof reason !== "string" || reason.trim().length === 0) {
    return invalid("reason must be non-empty");
  }
  const now = new Date();
  const expires =
    typeof ttlHours === "number" && Number.isFinite(ttlHours) && ttlHours > 0
      ? new Date(now.getTime() + ttlHours * 3_600_000)
      : null;
  if (expires === null || Number.isNaN(expires.getTime())) {
    return invalid("ttlHours must be a positive number of hours");
  }
  const outcome = await createSupportGrant(db, {
    workspaceId,
    operatorLogin: targetLogin,
    reason,
    grantedBy: login,
    now: now.toISOString(),
    expiresAt: expires.toISOString(),
  });
  if (outcome.kind === "unknown_workspace") {
    return invalid(`workspaceId ${JSON.stringify(workspaceId)} is not a live workspace`);
  }
  return c.json({ grant: outcome.grant }, 201);
}

async function readOpsKeys(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  return c.json({ keys: await listOpsKeys(db) });
}

async function createOpsKey(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  let parsed: unknown = null;
  try {
    parsed = await c.req.json();
  } catch {
  }
  const validation = parseOpsKeyLabel(parsed);
  if (!validation.ok) return c.json({ error: validation.error }, 400);
  const outcome = await createOpsKeyRecord(db, {
    label: validation.label,
    createdBy: login,
    now: new Date().toISOString(),
    masterKey: c.env.DASHBOARD_ENCRYPTION_KEY,
  });
  if (outcome.kind === "unconfigured") {
    return c.json({ error: "ops_control_plane_unconfigured" }, 503);
  }
  if (outcome.kind === "limit_reached") {
    return c.json({ error: "ops_key_limit_reached" }, 409);
  }
  return c.json({ key: outcome.key, secret: outcome.secret }, 201);
}

async function revokeOpsKey(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  const id = c.req.param("id");
  if (id === undefined || !isOpsKeyId(id)) {
    return c.json({ error: "invalid ops key: id must be a UUID" }, 400);
  }
  const now = new Date().toISOString();
  const outcome = await revokeOpsKeyRecord(db, { id, revokedBy: login, now });
  if (outcome.kind === "not_found") {
    return c.json({ error: "ops_key_not_found" }, 404);
  }
  return c.json({ ok: true, id, revokedAt: outcome.revokedAt });
}

async function revokeGrant(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  const id = c.req.param("id");
  if (!id) return c.notFound();
  const outcome = await revokeSupportGrant(db, {
    id,
    actorLogin: login,
    now: new Date().toISOString(),
  });
  if (outcome.kind === "not_found") {
    return c.json({ error: `no support grant with id ${JSON.stringify(id)}` }, 404);
  }
  return c.json({ id, workspaceId: outcome.workspaceId });
}

async function readDataUpgrades(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  const rawRecheck = c.req.query("recheck");
  const recheck: PreflightRecheck | undefined =
    rawRecheck === undefined
      ? undefined
      : rawRecheck === "all"
        ? "all"
        : new Set(rawRecheck.split(",").map((id) => id.trim()).filter((id) => id.length > 0));
  return c.json({ upgrades: await listDataUpgrades(db, recheck) });
}

async function dataUpgradeAction(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  const id = c.req.param("id");
  const action = c.req.param("action");
  const item = id === undefined ? null : findDataUpgrade(id);
  if (item === null) return c.json({ error: `no data upgrade with id ${JSON.stringify(id)}` }, 404);
  const now = new Date().toISOString();
  if (action === "preflight") {
    return c.json({ id: item.id, preflight: await item.preflight(db) });
  }
  if (action === "step") {
    const outcome = await stepDataUpgrade(db, item, login, now, {
      repoLookup: createRepoLookup(db, c.env.DASHBOARD_ENCRYPTION_KEY),
    });
    return outcome.kind === "refused"
      ? c.json({ error: outcome.reason, state: outcome.state }, 409)
      : c.json({ state: outcome.state, batch: outcome.batch });
  }
  if (action === "verify") {
    const outcome = await verifyDataUpgrade(db, item, login, now);
    return outcome.kind === "refused"
      ? c.json({ error: outcome.reason, state: outcome.state }, 409)
      : c.json({ state: outcome.state, checks: outcome.checks });
  }
  if (action === "reset") {
    const outcome = await resetDataUpgrade(db, item, login, now);
    return outcome.kind === "refused"
      ? c.json({ error: outcome.reason, state: outcome.state }, 409)
      : c.json({ state: outcome.state });
  }
  return c.notFound();
}

async function replayMaintenanceDeferred(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  const failureId = c.req.param("failureId");
  if (failureId === undefined) return c.notFound();
  let outcome: MaintenanceReplayOutcome;
  try {
    outcome = await requestMaintenanceReplay(db, c.env.REVIEW_QUEUE, {
      failureId,
      actor: login,
      now: new Date().toISOString(),
    });
  } catch {
    return c.json({ error: "replay_request_failed" }, 500);
  }
  if (outcome.kind === "refused") return c.json({ error: outcome.error }, outcome.status);
  if (outcome.kind === "repeat") return c.json({ failureId, state: outcome.state }, 200);
  return c.json({ failureId, state: outcome.state }, 202);
}

/** The scope/work identity one operator retry addresses (validated once). */
type LifecycleRetryRequest = {
  scope: { appId: string; installationId: number; owner: string; repo: string; prNumber: number };
  publicationId: string;
  reason: string;
};

function parseLifecycleRetry(raw: unknown): LifecycleRetryRequest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const scope = value.scope;
  if (typeof scope !== "object" || scope === null) return null;
  const fields = scope as Record<string, unknown>;
  const { appId, installationId, owner, repo, prNumber } = fields;
  if (typeof appId !== "string" || appId.length === 0) return null;
  if (typeof installationId !== "number" || !Number.isSafeInteger(installationId)) return null;
  if (typeof owner !== "string" || owner.length === 0) return null;
  if (typeof repo !== "string" || repo.length === 0) return null;
  if (typeof prNumber !== "number" || !Number.isSafeInteger(prNumber)) return null;
  if (typeof value.reason !== "string" || value.reason.trim().length === 0) return null;
  const publicationId = typeof value.publicationId === "string" && value.publicationId.length > 0 ? value.publicationId : undefined;
  if (publicationId === undefined || value.associationId !== undefined) return null;
  return {
    scope: { appId, installationId, owner, repo, prNumber },
    publicationId,
    reason: value.reason.trim(),
  };
}

/**
 * Operator retry of ONE parked review publication row. The operator session
 * login is the audited actor and the reason is required; the store writes its
 * append-only audit in the same transaction, and a refused transition
 * (terminal phase, live lease, unknown row) changes nothing.
 */
async function retryLifecycleWork(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = adminMutationDb(c);
  if (!db) return c.notFound();
  let parsed: unknown = {};
  try {
    parsed = await c.req.json();
  } catch {
  }
  const request = parseLifecycleRetry(parsed);
  if (request === null) return c.json({ error: "invalid_retry_request" }, 400);
  const retried = await retryLifecycleRow(db, {
    scope: request.scope,
    nowMs: Date.now(),
    operator: { actor: login, reason: request.reason },
    publicationId: request.publicationId,
  });
  if (!retried) return c.json({ error: "retry_refused" }, 409);
  return c.json({ retried: true });
}

async function serveDocument(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const document = await c.env.ASSETS?.fetch(new URL("/admin.html", c.req.url));
  if (!document?.ok) return c.notFound();
  const locale = resolveLocale(c.req.raw);
  const nonce = c.get("cspNonce");
  const html = nonceInlineScripts(
    localizeDocument(
      injectSpaBoot(
        await document.text(),
        {
          locale,
          login,
          name: null,
        },
        nonce,
      ),
      locale,
      t(locale, "admin.documentTitle"),
    ),
    nonce,
  );
  return c.html(html, 200, { "cache-control": "private, no-store" });
}

export const ADMIN_ROUTES: readonly AdminRoute[] = [
  { method: "get", path: "/api/flags", handler: readFlags },
  { method: "patch", path: "/api/flags", handler: setFlag },
  { method: "get", path: "/api/runtime", handler: readRuntime },
  { method: "get", path: "/api/runtime/duration-report", handler: readDurationReport },
  { method: "get", path: "/api/runtime/bot-multipliers", handler: readBotMultipliers },
  { method: "patch", path: "/api/runtime", handler: setRuntime },
  { method: "get", path: "/api/workspaces", handler: readWorkspaces },
  { method: "get", path: "/api/users", handler: readUsers },
  { method: "delete", path: "/api/users/:login", handler: removeUserRoute },
  { method: "get", path: "/api/usage", handler: readUsage },
  { method: "get", path: "/api/quota-versions", handler: readQuotaVersions },
  { method: "post", path: "/api/quota-versions/preview", handler: previewQuotaVersion },
  { method: "post", path: "/api/quota-versions", handler: publishQuotaVersion },
  { method: "get", path: "/api/topup-packs", handler: readTopupPacks },
  { method: "post", path: "/api/topup-packs", handler: createTopupPackRoute },
  { method: "patch", path: "/api/topup-packs/:id", handler: updateTopupPackRoute },
  { method: "get", path: "/api/workspaces/:id/billing", handler: readWorkspaceBilling },
  { method: "patch", path: "/api/workspaces/:id/plan", handler: assignPlan },
  { method: "post", path: "/api/workspaces/:id/credit-grants", handler: grantCredits },
  { method: "patch", path: "/api/workspaces/:id/slug", handler: setSlug },
  { method: "patch", path: "/api/official-workspace", handler: assignOfficialWorkspace },
  { method: "patch", path: "/api/bots/:botId/scope", handler: assignAppScope },
  { method: "patch", path: "/api/review-bots/:botId/scope", handler: assignReviewBotScope },
  { method: "get", path: "/api/bots", handler: readBots },
  { method: "get", path: "/api/support-grants", handler: readSupportGrants },
  { method: "post", path: "/api/support-grants", handler: createGrant },
  { method: "delete", path: "/api/support-grants/:id", handler: revokeGrant },
  { method: "get", path: "/api/ops-keys", handler: readOpsKeys },
  { method: "post", path: "/api/ops-keys", handler: createOpsKey },
  { method: "delete", path: "/api/ops-keys/:id", handler: revokeOpsKey },
  { method: "get", path: "/api/data-upgrades", handler: readDataUpgrades },
  { method: "post", path: "/api/data-upgrades/:id/:action", handler: dataUpgradeAction },
  { method: "post", path: "/api/maintenance-deferred/:failureId/replay", handler: replayMaintenanceDeferred },
  { method: "post", path: "/api/lifecycle/retry", handler: retryLifecycleWork },
  { method: "get", path: "/", handler: serveDocument },
  ...ADMIN_PAGES.map((page) => ({ method: "get" as const, path: `/${page.id}`, handler: serveDocument })),
];

declare module "hono" {
  interface ContextVariableMap {
    cspNonce: string;
  }
}

/** The admin sub-app. Exported as a mountable Hono instance for `src/worker/index.ts`. */
export const adminApp = new Hono<{ Bindings: Env }>();

const ADMIN_MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
type AdminPrimaryDb = NonNullable<Env["DB"]> | D1SessionResult<NonNullable<Env["DB"]>>;
const adminPrimarySessions = new WeakMap<Request, D1SessionResult<NonNullable<Env["DB"]>>>();

function adminMutationDb(c: AdminContext): AdminPrimaryDb | undefined {
  return adminPrimarySessions.get(c.req.raw) ?? c.env.DB;
}

adminApp.use("/api/ops-keys", async (c, next) => {
  c.header("cache-control", "private, no-store");
  await next();
});
adminApp.use("/api/ops-keys/*", async (c, next) => {
  c.header("cache-control", "private, no-store");
  await next();
});
adminApp.use("*", async (c, next) => {
  const nonce = generateCspNonce();
  c.set("cspNonce", nonce);
  await next();
  const contentType = c.res.headers.get("content-type") ?? "";
  applySecurityHeaders(
    c.res.headers,
    contentType.toLowerCase().includes("text/html") ? { nonce } : {},
  );
});
adminApp.use("*", sameOriginGuard);

adminApp.use("*", async (c, next) => {
  if (!ADMIN_MUTATION_METHODS.has(c.req.method) || !c.env.DB) return next();
  const session = sessionForPrimary(c.env.DB);
  adminPrimarySessions.set(c.req.raw, session);
  await next();
  appendD1BookmarkCookie(c, session);
});

for (const route of ADMIN_ROUTES) {
  if (route.method === "get") adminApp.get(route.path, route.handler);
  else if (route.method === "post") adminApp.post(route.path, route.handler);
  else if (route.method === "patch") adminApp.patch(route.path, route.handler);
  else adminApp.delete(route.path, route.handler);
}

adminApp.onError((error, c) => {
  const detail = redactSecrets(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  console.error(JSON.stringify({ event: "admin_route_failed", path: new URL(c.req.url).pathname, detail }));
  return c.json({ error: "internal_error", detail }, 500);
});
