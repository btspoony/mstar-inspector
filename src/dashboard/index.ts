/// <reference path="../pipeline/cloudflare-workers.d.ts" />
import type { D1Database } from "@cloudflare/workers-types";
import { Hono, type Context, type Handler } from "hono";
import { getCookie } from "hono/cookie";
import { orderedReads } from "./ordered-reads";
import { providerCatalog } from "./provider-catalog";
import {
  billingCancelRoute,
  billingCatalogRoute,
  billingCheckoutRoute,
  billingLedgerReadRoute,
  billingLotsReadRoute,
  billingPortalRoute,
  billingReadRoute,
} from "./billing-routes";
import { billingTopupCheckoutRoute } from "./billing-topup-routes";
import { PR_VERDICTS, type PrVerdict } from "@mstar-harness/engine/review-qc";
import { deploymentModeOf, type DeploymentMode, type Env } from "../worker/env";
import { applySecurityHeaders } from "../worker/security-headers";
import {
  BIND_OAUTH_SCOPE,
  buildAppAuthorizeUrl,
  buildAuthorizeUrl,
  exchangeCodeForToken,
  fetchGitHubUser,
  installationVisibility,
  orgAdminStatus,
  logOAuthFailure,
} from "./oauth";
import {
  FIRST_INSTANCE_COOKIE,
  FIRST_INSTANCE_MAX_AGE_SEC,
  LAST_WORKSPACE_COOKIE,
  LAST_WORKSPACE_MAX_AGE_SEC,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_MAX_AGE_SEC,
  SESSION_COOKIE,
  SESSION_MAX_AGE_SEC,
  createFirstInstanceValue,
  createLastWorkspaceValue,
  createSessionValue,
  createStateValue,
  expireCookie,
  randomToken,
  readLastWorkspaceValue,
  readSessionValue,
  safeReturnPath,
  serializeCookie,
  signValue,
  timingSafeEqual,
  verifyStateValue,
  verifyValue,
  type SessionPayload,
} from "./session";
import {
  MANIFEST_HOLD_COOKIE,
  MANIFEST_STATE_COOKIE,
  MANIFEST_STATE_MAX_AGE_SEC,
  buildHoldCookie,
  buildHoldPayload,
  buildManifest,
  buildManifestCreateUrl,
  createManifestStateValue,
  exchangeManifestCode,
  logManifestFailure,
  readHoldValue,
  readManifestStateValue,
  type ManifestHoldPayload,
} from "./manifest";
import { GITHUB_CODE_SHAPE } from "./github-code-shape";
import {
  AppCountExceededError,
  AppPlanRefusedError,
  INSTALL_CHAIN_WIRE_MAX_BOTS,
  createReviewBotsStore,
  deleteQuickSetupBot,
  type AppInstallationSetupFacts,
  type DeliveryFilters,
  type GuardedCreateOutcome,
  type ReplaceInstallChainOutcome,
  type DeliverySummary,
  type GithubAppRow,
  type GithubAppTenantRow,
  type LedgerScope,
  type PullRequestReviewing,
  type ResolvedDefaultApp,
  type SharedAppCardRow,
  type SharedBotRow,
  type WorkspaceAppRow,
  type BotScope,
  type BotScopedRow,
  type BotWriteOutcome,
  liveInstallerSql,
  resolveAddRepositoryApp,
  resolveDefaultApp,
  setAppScope,
  setBotArchived,
  setDefaultApp,
  setReviewBotScope,
  updateBotPricing,
  updateBotProfile,
} from "./apps-store";
import {
  botSetupReadinessStatements,
  decodeBotSetupReadiness,
  readBotSetupReadiness,
  type BotSetupReadiness,
} from "./bot-setup-readiness";
import { runD1Batch } from "../store/d1-batch";
import {
  appendD1BookmarkCookie,
  readD1Bookmark,
  sessionForPrimary,
  sessionForRead,
  type D1SessionResult,
} from "../store/d1-session";
import {
  checkGateOf,
  createTargetsStore,
  effectiveTargetSettings,
  getWorkspaceReviewDefaults,
  parseWorkspaceDefaults,
  reviewConfigOverrides,
  reviewConfigTouchesGate,
  REVIEW_CONFIG_OVERRIDE_BITS,
  REVIEW_TRIGGER_MODES,
  setWorkspaceReviewDefaults,
  workspaceDefaultsOfListRow,
  workspaceReviewDefaultsAndDefaultAppStatement,
  workspaceReviewDefaultsStatement,
  type EffectiveTargetSettings,
  type ReviewConfigOverrideKey,
  type ReviewConfigOverrides,
  type ReviewTargetRow,
  type ReviewTriggerMode,
  type TargetReviewConfig,
  type WorkspaceDefaultsColumns,
  type WorkspaceReviewDefaults,
} from "./targets-store";
import {
  countFreeMembershipsForLogin,
  countLiveWorkspaces,
  countMembersAndPendingInvites,
  countPendingInvitesStatement,
  createWorkspace,
  deleteWorkspace,
  getSoleWorkspaceAccess,
  getWorkspaceAccessById,
  getWorkspaceAccessByRef,
  getWorkspaceByRef,
  getWorkspaceMember,
  getWorkspaceRequestAccess,
  listWorkspaceMembers,
  listWorkspaceMembersStatement,
  listWorkspaceMembershipOptions,
  parseWorkspaceRequestAccessRows,
  setWorkspaceName,
  workspaceRequestAccessStatement,
  type WorkspaceAccess,
  type WorkspaceMemberRow,
  type WorkspaceMembershipOption,
  type WorkspaceRequestAccessRow,
  type WorkspaceRole,
  type WorkspaceRow,
} from "./workspace-store";
import {
  parseBotPrPolicyInput,
  readWorkspaceBotPrPolicy,
  setWorkspaceBotPrPolicy,
} from "../store/workspace-bot-pr-policy";
import {
  readTargetReviewRules,
  readWorkspaceReviewRules,
  setTargetReviewRules,
  setWorkspaceReviewRules,
} from "../store/review-rules-policy";
import {
  deleteFindingFeedback,
  listFeedbackPromotionCandidates,
  listPullRequestFindingFeedback,
  promoteFindingFeedbackToRule,
  recordFindingFeedback,
} from "../store/finding-feedback";
import {
  listWorkspaceMcpTokens,
  mintWorkspaceMcpToken,
  revokeWorkspaceMcpToken,
} from "../store/workspace-mcp-tokens";
import {
  readWorkspaceRerunBadgeSettings,
  setWorkspaceRerunBadgeSettings,
} from "../store/workspace-rerun-badge";
import { deliveryRefusalReason } from "../worker/handlers";
import {
  dispatchManualRerun,
  prepareManualRerun,
  rerunLedgerRow,
} from "../worker/manual-rerun";
import {
  ACCEPT_MEMBER_CAP_REFUSAL,
  FREE_SLOT_REFUSAL,
  FreeWorkspaceSlotError,
  INVITE_FREE_SLOT_REFUSAL,
  MEMBER_CAP_REFUSAL,
  MemberCapError,
  WORKSPACE_CREATION_CLOSED_REFUSAL,
  checkEntitlement,
  decodeWorkspacePlanRows,
  isFreeTierPlan,
  isMcpAllowedForPlan,
  UNLIMITED_PLAN_ID,
  parseMinGithubAgeDaysRow,
  parseOwnerGithubCreatedAtRow,
  resolveFreeSharedBotEligibility,
  resolveSharedBotEligibilityForPlan,
  resolveWorkspacePlan,
  resolveWorkspacePlans,
  sharedBotAvailability,
  WORKSPACE_OWNER_GITHUB_CREATED_AT_SQL,
  workspacePlanStatement,
  type FreeSharedBotEligibility,
  type PlanLimits,
} from "./entitlement";
import {
  readReviewUsage,
  readReviewUsageBreakdown,
  reviewUsageMonth,
  type ReviewUsageBreakdown,
} from "./review-usage-store";
import {
  botStandardCostMicros,
  readReviewEstimateBasis,
  readWorkspaceQuota,
  reviewEstimatesFor,
  spendableCreditMicrosFor,
} from "./quota-faces";
import type { ReviewEstimates } from "../store/review-credits";
import {
  decodeWorkspaceQuotaProfileWithPlans,
  quotaMonth,
  resolveWorkspaceMonthlyQuota,
  resolveWorkspaceQuotaProfile,
  workspaceQuotaProfileWithPlansStatement,
} from "../store/quota-store";
import { countUsageEventsSinceStatement } from "../store/usage-store";
import {
  type AcceptInviteOutcome,
  InvitePendingExistsError,
  acceptInvite,
  createInvite,
  getInviteInWorkspace,
  getPendingInviteByLogin,
  listInviteDiscoveryForLogin,
  listPendingInvites,
  revokeInvite,
} from "./invite-store";
import {
  fetchAppClientId,
  fetchAppInstallations,
  fetchAppMetadata,
  fetchAppVisibility,
  fetchInstallationRepositories,
  fetchUserInstallationRepositories,
  fetchUserInstallations,
  isGithubMetadataStale,
  fetchInstallationAccount,
  isInstallationVisibleToUser,
  mintInstallationAccessToken,
  mintInstallationJwt,
  type InstallationAccount,
  type InstallationRepository,
} from "./github-app-metadata";
import { sameOriginGuard } from "./request-origin";
import { SecretboxKeyError, createSecretbox } from "./secretbox";
import {
  CLOUDFLARE_ACCOUNT_ID_PATTERN,
  CUSTOM_PROVIDER_API_IDS,
  CUSTOM_PROVIDER_ID_PATTERN,
  DEFAULT_CHAIN_NAME,
  InvalidCustomProviderError,
  isValidCustomProviderBaseUrl,
  MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH,
  MAX_CUSTOM_PROVIDER_COUNT,
  MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH,
  MAX_MODEL_CHAIN_NAME_LENGTH,
  MAX_MODEL_SELECTOR_LENGTH,
  MAX_KEYS_PER_PROVIDER,
  MAX_PROVIDER_KEY_LENGTH,
  MODEL_CHAIN_NAME_PATTERN,
  MODEL_ROLE_IDS,
  PROVIDER_IDS,
  PROVIDER_META,
  ProviderEndpointLockedError,
  ProviderKeyLimitError,
  LegacyProviderIdInUseError,
  BotArchivedError,
  createAppConfigStore,
  findLegacyProviderCollision,
  parseModelChain,
  type AppConfigBatchFace,
  type AppConfigBatchResult,
  type AppConfigStatement,
  type AppConfigStore,
  type BotWriteAuthority,
  type CustomProviderApi,
  type CustomProviderModelMeta,
  type CustomProviderModelsMeta,
} from "./app-config-store";
import {
  LEGACY_PROVIDER_IDS,
  PROVIDER_RUNTIME_IDS,
} from "../contracts/provider-catalog.generated";
import { isFindingSeverity } from "../contracts/finding-severity";
import { MAX_CUSTOM_PROVIDER_MODEL_IDS } from "../contracts/provider-models";
import { isBotMultiplier, isRpCeiling } from "../contracts/rp-limits";
import { enabledSandboxImages, getSandboxImage } from "../contracts/sandbox-images";
import { isCommandConfigKey } from "../../packages/shared/src/credential-key";
import { composeModelOptions, findFailingSelector } from "./model-membership";
import {
  fetchDeclaredProviderModels,
  modelIdsForProtocol,
  verifyFetch,
  verifyProviderKey,
  verifyQuickSetupProviderKey,
  type QuickSetupVerifyTarget,
  type VerifyFailureReason,
} from "./provider-verify";
import { endpointHost, probeProviderUsage, usageProbeHosts } from "./provider-usage";
import {
  countUsers,
  deleteWorkspaceMember,
  getUserByLogin,
  isLoginRemoved,
  parseLoginList,
  signInDashboardUser,
  updateUserGithubCreatedAt,
  updateWorkspaceMemberRole,
  userByLoginStatement,
  type DashboardD1,
  type DashboardUserRow,
} from "./users";
import {
  hasValidGrant,
  insertAuditEvent,
  listActiveSupportGrants,
  listAuditEvents,
} from "./operator-store";
import { isFlagEnabled } from "../admin/flags";
import {
  DASHBOARD_THEME_SCRIPT_SHA256,
  errorPage,
  forbiddenPage,
  maintenancePage,
  manifestConfirmPage,
  manifestErrorPage,
  manifestOnboardingPage,
  manifestStartPage,
  notFoundPage,
  noticePage,
  removedPage,
  taskPage,
  type TaskNotice,
} from "./views";
import { clampWindow, createInsightsStore } from "./insights-store";
import {
  FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_DEFAULT,
  FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY,
  UnknownWorkspaceError,
  defaultReviewLevelStatement,
  getLostReplySettleMs,
  getMaintenanceMode,
  getWorkspaceCheckMinScore,
  maintenanceClosed,
  maintenanceModeStatement,
  officialWorkspaceIdStatement,
  parseDefaultReviewLevelRows,
  parseMaintenanceModeRows,
  type DegradedReason,
  type MaintenanceMode,
} from "./runtime-config-store";
import { readTokenUsage } from "./token-usage-store";

import { isReviewLevel, type ReviewLevel } from "../../packages/shared/src/runtime";
import {
  CHECK_MIN_SCORE_MAX,
  CHECK_MIN_SCORE_MIN,
  isCheckMinScoreValue,
} from "../contracts/review-gate";
import { isLocale, resolveLocale, serializeLocaleCookie, t, type DictionaryKey, type Locale } from "../i18n/server";
import {
  DASHBOARD_ROOT_PATHS,
  RESERVED_WORKSPACE_SLUGS,
  WORKSPACE_FAMILY_SEGMENTS,
  matchSpaRoute,
  prsHomePath,
  reposHomePath,
  wantsHtml,
} from "../spa/routes";
import { SPA_POST_FORM_HEADER, SPA_POST_FORM_VALUE } from "../spa/post-form-headers";

type WorkspacePrincipal =
  | "member"
  | "invitee"
  | "operator-granted"
  | "operator-denied"
  | "outsider";

/**
 * Per-request values the workspace tenancy middleware attaches: `tenant`
 * exists only on a workspace path (the workspace ref was classified from the
 * first path segment). The routing gate classifies WITHOUT a database read (an
 * anonymous request must not learn whether a workspace exists or pay a D1
 * round trip);
 * `workspaceScope` then resolves the live workspace and the caller's principal
 * after the session and user row are known.
 */
export type PreloadedAuth = {
  login: string;
  user: DashboardUserRow | null;
  ref: string | null;
  access?: { user: DashboardUserRow; workspace: WorkspaceRow | null; role: WorkspaceRole | null } | null;
};

export type DashboardVariables = {
  tenant?: {
    ref: string;
    workspaceId: string | null;
    workspaceRow?: WorkspaceRow;
    role: WorkspaceRole | null;
    principal: WorkspacePrincipal | null;
  };
  authUser?: DashboardUserRow;
  authSession?: SessionPayload;
  authWorkspace?: { workspace: WorkspaceRow; role: WorkspaceRole | null };
  preloadedAuth?: PreloadedAuth;
  workspaceScope?: WorkspaceScope | null;
  maintenance?: MaintenanceMode;
  primarySession?: D1SessionResult<DashboardDb>;
};

export type DashboardContext = Context<{ Bindings: Env; Variables: DashboardVariables }>;

type WorkspaceScope = { workspaceId: string; role: WorkspaceRole };

export const dashboardApp = new Hono<{ Bindings: Env; Variables: DashboardVariables }>();

const DASHBOARD_SHELL_REDIRECT = "/dashboard";
const REPOS_LIST_REDIRECT = "/dashboard/repos";
const APPS_LIST_REDIRECT = "/dashboard/apps";

function scopedAppPath(c: DashboardContext, path: string): string {
  const tenant = c.get("tenant");
  if (!tenant) return path;
  const inFamily = [REPOS_LIST_REDIRECT, APPS_LIST_REDIRECT].some(
    (base) => path === base || path.startsWith(`${base}/`),
  );
  return inFamily ? `/dashboard/${tenant.ref}${path.slice(DASHBOARD_MOUNT.length)}` : path;
}

/**
 * The workspace ref a platform operator is visiting under a live support
 * grant, or null when this login is not such a visitor: the shell asks the ONE
 * classifier the gate uses ({@link classifyWorkspacePrincipal}), so the boot
 * and the request can never disagree about who the caller is.
 *
 * Every fact the decision needs — the workspace row, the login's membership
 * role and its users row — is already in {@link workspaceBoot}'s result, so
 * this reads nothing of its own. An unresolved workspace, a membership, a live
 * invite, no grant and a lapsed grant all answer null — and the shell then
 * behaves exactly as before.
 */
export async function operatorSupportWorkspace(
  env: Env,
  boot: WorkspaceBoot,
): Promise<string | null> {
  const access = boot.access;
  if (access === null || access === undefined || access.user === null) return null;
  if (!isPlatformOperator(env, access.user.github_login)) return null;
  const db = dashboardD1(env);
  if (db === null) return null;
  const { principal } = await classifyWorkspacePrincipal(
    env,
    db,
    access,
    access.user,
    new Date().toISOString(),
    access.role,
  );
  return principal === "operator-granted" ? access.id : null;
}

/**
 * The boot result: the extras the SPA shell reads plus the ONE workspace-access
 * resolution they were derived from.
 */
export type WorkspaceBoot = {
  workspaceRef?: string;
  canCreateApp?: boolean;
  needsWorkspace?: boolean;
  workspaceRequired?: boolean;
  access: WorkspaceAccess | null;
  memberships: WorkspaceMembershipOption[];
};

/**
 * The boot extras for one signed-in login: whether the login belongs to no
 * live workspace yet, the workspace ref the SHELL should navigate with, and
 * whether this login may run the App-creation flow.
 *
 * `requestedRef` is the workspace the request addresses — the `/:workspaceRef`
 * segment of the page that carries the shell. Creation is judged in THAT
 * workspace (owner/admin there), because the App the flow creates lands there.
 * A request that names no workspace (the root workbench, `/index.html`, a
 * client-side navigation whose boot outlived its pathname) falls back to the
 * deployment's sole workspace, and only when the deployment really has one:
 * several workspaces leave nothing to attribute the App to, so the shell says
 * so instead of guessing.
 *
 * An unbound store answers nothing at all: storage is a configuration failure,
 * not a permission answer, and every caller already has its own honest
 * `db_unbound` outcome — `/manifest/start` 500s before minting a slug or
 * cookie, the callback parks the hold and serves the resumable confirm link
 * (QC F-005), and confirm keeps the hold. Reporting `canCreateApp: false` here
 * would 403 a storage outage and burn the only copy of the App credentials.
 */
export function assembleWorkspaceBoot(
  access: WorkspaceAccess | null,
  memberships: WorkspaceMembershipOption[],
  liveWorkspaceCount?: number,
): WorkspaceBoot {
  const boot = { access, memberships };
  if (memberships.length === 0) return { ...boot, canCreateApp: false, needsWorkspace: true };
  if (access !== null) {
    return {
      ...boot,
      workspaceRef: access.id,
      canCreateApp: canManageRole(access.role),
    };
  }
  if (liveWorkspaceCount === undefined) return { ...boot, canCreateApp: false };
  if (liveWorkspaceCount > 1) {
    return { ...boot, workspaceRequired: true, canCreateApp: false };
  }
  return { ...boot, canCreateApp: false };
}

export async function workspaceBoot(
  env: Env,
  login: string,
  requestedRef?: string,
): Promise<WorkspaceBoot> {
  const db = dashboardD1(env);
  if (db === null) return { access: null, memberships: [] };
  const [access, memberships] = await Promise.all([
    requestedRef === undefined
      ? getSoleWorkspaceAccess(db, login)
      : getWorkspaceAccessByRef(db, requestedRef, login),
    listWorkspaceMembershipOptions(db, login),
  ]);
  if (memberships.length > 0 && access === null && requestedRef === undefined) {
    return assembleWorkspaceBoot(access, memberships, await countLiveWorkspaces(db));
  }
  return assembleWorkspaceBoot(access, memberships);
}

/**
 * The signed-in login's live workspace memberships as the SPA boot's switcher
 * rows (`{id, slug, name, role, plan}`) — the shell's only source of a
 * workspace ref and of the caller's role there. An unbound store answers `[]`.
 *
 * `plan` answers the top bar's chip for EVERY row, not just the addressed
 * workspace: a switch only rewrites the URL and never re-boots, so the chip
 * must read the plan of whichever workspace the URL then names. Both modes
 * carry it (D16: the mode gates rendering, never the payload) — `self-hosted`
 * resolves `Unlimited` before any DB read.
 *
 * The plans are resolved for the whole list at once ({@link resolveWorkspacePlans}),
 * so the switcher costs one subscription read however many workspaces it names;
 * resolving row by row would repeat that read per row. `plan` is the chip's
 * display name; `planId` is the resolved tier id the SPA gates creation with,
 * so a client-side rule never has to match on a display string.
 */
export async function workspaceMembershipsWithPlans(
  env: Env,
  rows: WorkspaceMembershipOption[],
): Promise<Array<WorkspaceMembershipOption & { plan: string; planId: string }>> {
  const db = dashboardD1(env);
  if (db === null) return [];
  const mode = deploymentModeOf(env.DEPLOYMENT_MODE);
  const plans = await resolveWorkspacePlans(
    db,
    rows.map((row) => row.id),
    mode,
    { includeAppCaps: false },
  );
  return rows.map((row) => {
    const plan = plans.get(row.id)!;
    return { ...row, plan: plan.name, planId: plan.id };
  });
}

/**
 * The signed-in login's live pending invitations — the invitee's discovery
 * surface in the SPA boot, so an invited outsider sees a path to accept without
 * knowing the workspace's ref (they are not a member yet).
 *
 * An unbound store answers `[]` (no discovery is possible, not "no invite");
 * the accept POST still fails closed on its own storage check.
 */
export async function pendingInvitesForLogin(
  env: Env,
  login: string,
): Promise<Array<{ workspaceRef: string; inviteId: string; role: "admin" | "member"; expiresAt: string }>> {
  const db = dashboardD1(env);
  if (db === null) return [];
  return listInviteDiscoveryForLogin(db, login, new Date().toISOString());
}

type CreationTarget =
  | { kind: "ok"; workspaceId: string; workspaceRef: string }
  | { kind: "denied" }
  | { kind: "workspace_required" }
  | { kind: "db_unbound" };

async function resolveCreationTarget(
  env: Env,
  login: string,
  requestedRef: string | undefined,
  byId = false,
): Promise<CreationTarget> {
  const db = dashboardD1(env);
  if (db === null) return { kind: "db_unbound" };
  const access =
    requestedRef === undefined
      ? await getSoleWorkspaceAccess(db, login)
      : byId
        ? await getWorkspaceAccessById(db, requestedRef, login)
        : await getWorkspaceAccessByRef(db, requestedRef, login);
  if (access === null) {
    if (requestedRef === undefined && (await countLiveWorkspaces(db)) > 1) {
      return { kind: "workspace_required" };
    }
    return { kind: "denied" };
  }
  if (!canManageRole(access.role)) return { kind: "denied" };
  return { kind: "ok", workspaceId: access.id, workspaceRef: access.id };
}

function creationRefusal(
  c: DashboardContext,
  login: string,
  target: Exclude<CreationTarget, { kind: "ok" | "db_unbound" }>,
): Response {
  const locale = requestLocale(c);
  switch (target.kind) {
    case "workspace_required":
      return creationDeniedResponse(c, t(locale, "manifest.error.workspaceRequired"));
    case "denied":
      return c.html(forbiddenPage(login, locale), 403);
  }
}

function creationDeniedResponse(c: DashboardContext, message: string): Response {
  if (!wantsHtml(c.req.header("Accept") ?? null) && !wantsHtmlFormNavigation(c)) {
    return c.json({ code: "workspace_required", message }, 409);
  }
  return c.html(manifestErrorPage(message, false, requestLocale(c)), 409);
}

function floorRepairLink(
  locale: Locale,
  target: CreationTarget,
): { phrase: string; text: string; href: string; end: string } | null {
  return target.kind === "ok"
    ? {
        phrase: t(locale, "manifest.error.floorRepair"),
        text: t(locale, "manifest.error.floorRepairLink"),
        href: `/dashboard/${target.workspaceRef}/settings`,
        end: t(locale, "manifest.error.floorRepairEnd"),
      }
    : null;
}

function workspaceFloorUnreadablePage(
  locale: Locale,
  reason: DegradedReason | undefined,
  target: CreationTarget,
): string {
  if (reason === "read-failed") {
    return manifestErrorPage(t(locale, "manifest.error.workspaceFloorReadFailed"), true, locale);
  }
  if (reason === "malformed") {
    return manifestErrorPage(t(locale, "manifest.error.workspaceFloorMalformed"), true, locale);
  }
  return manifestErrorPage(
    t(locale, "manifest.error.workspaceFloorUnreadable"),
    true,
    locale,
    floorRepairLink(locale, target),
  );
}

/**
 * The post-authentication landing page. `/dashboard` (the root workbench) has
 * no workspace segment, so its data reads have no base to hang off; every
 * signed-in producer (OAuth callback, the login bounce) names a workspace route
 * instead.
 *
 * A login with NO live membership never lands on a workspace page: it would
 * answer the outsider 404, so sign-in ends on `/dashboard`, whose shell offers
 * workspace creation. A multi-workspace deployment has no sole workspace, so
 * when `preferredWorkspaceId` matches one of the login's live memberships the
 * landing honors it; otherwise it falls back to the login's OWN first
 * membership — a real route, and the order (`name`, then `id`) is stable, so
 * the same login lands in the same place. The switcher keeps offering every
 * other membership from there.
 */
export async function signedInLanding(
  env: Env,
  login: string,
  boot?: WorkspaceBoot,
  preferredWorkspaceId?: string | null,
): Promise<string> {
  const extras = boot ?? (await workspaceBoot(env, login));
  if (extras.workspaceRef !== undefined) {
    const role =
      extras.memberships.find((m) => m.id === extras.workspaceRef)?.role ??
      extras.access?.role ??
      null;
    return canManageRole(role) ? prsHomePath(extras.workspaceRef) : reposHomePath(extras.workspaceRef);
  }
  if (extras.needsWorkspace === true) return DASHBOARD_MOUNT;
  if (preferredWorkspaceId) {
    const preferred = extras.memberships.find((m) => m.id === preferredWorkspaceId);
    if (preferred !== undefined) {
      return canManageRole(preferred.role) ? prsHomePath(preferred.id) : reposHomePath(preferred.id);
    }
  }
  const first = extras.memberships[0];
  if (first !== undefined) {
    return canManageRole(first.role) ? prsHomePath(first.id) : reposHomePath(first.id);
  }
  console.warn(JSON.stringify({ event: "dashboard_landing", reason: "no_sole_workspace" }));
  return DASHBOARD_MOUNT;
}

type ManifestSuccessTarget = { kind: "ok"; path: string } | { kind: "workspace_gone" };

async function manifestSuccessTarget(
  env: Env,
  workspaceId: string,
  githubAppId: number,
): Promise<ManifestSuccessTarget> {
  const db = dashboardD1(env);
  const workspace = db === null || workspaceId === "" ? null : await getWorkspaceByRef(db, workspaceId);
  if (workspace === null) return { kind: "workspace_gone" };
  return { kind: "ok", path: `/dashboard/${workspace.id}/apps/${githubAppId}/onboarding` };
}

function isSpaFetchPost(c: DashboardContext): boolean {
  return c.req.header(SPA_POST_FORM_HEADER) === SPA_POST_FORM_VALUE;
}

function wantsHtmlFormNavigation(c: DashboardContext): boolean {
  return wantsHtml(c.req.header("Accept") ?? null) && !isSpaFetchPost(c);
}

function pinnedPostMutationResponse(
  c: DashboardContext,
  redirectTo: string,
  message: string,
  status: 200 | 400 | 404 | 409 | 500 = 200,
): Response {
  const htmlNavigation = wantsHtmlFormNavigation(c);
  if (status === 404 && c.get("tenant")) {
    return htmlNavigation ? c.html(notFoundPage(requestLocale(c)), 404) : c.text(message, status);
  }
  if (htmlNavigation) {
    return c.redirect(scopedAppPath(c, redirectTo), 302);
  }
  return c.text(message, status);
}

function requestLocale(c: DashboardContext): Locale {
  return resolveLocale(c.req.raw);
}


type DashboardOAuthSecrets = {
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
};

function dashboardSecrets(env: Env): DashboardOAuthSecrets | null {
  const clientId = env.GITHUB_OAUTH_CLIENT_ID;
  const clientSecret = env.GITHUB_OAUTH_CLIENT_SECRET;
  const sessionSecret = env.DASHBOARD_SESSION_SECRET;
  return clientId && clientSecret && sessionSecret ? { clientId, clientSecret, sessionSecret } : null;
}

type DashboardDb = DashboardD1 & AppConfigBatchFace;

function dashboardD1(env: Env): DashboardDb | null {
  const db = (env as Env & { DB?: DashboardDb }).DB;
  return db ?? null;
}

function dashboardMutationDb(c: DashboardContext): DashboardDb | null {
  return c.get("primarySession") ?? dashboardD1(c.env);
}


function errorTypeName(err: unknown): string {
  return err instanceof Error ? err.name : String(err);
}

function isAppsUniqueViolation(err: unknown, column: "github_app_id"): boolean {
  return (
    err instanceof Error &&
    (err.message.includes(`github_apps.${column}`) || err.message.includes(`review_bots.${column}`))
  );
}

const DASHBOARD_MOUNT = "/dashboard";

function isRetiredAppPath(pathname: string): boolean {
  const relative = pathname.startsWith(`${DASHBOARD_MOUNT}/`)
    ? pathname.slice(DASHBOARD_MOUNT.length)
    : pathname;
  const [, first, second] = relative.split("/");
  return (first === "apps" && second !== undefined) || (first === "api" && second === "apps");
}

const WORKSPACE_SEGMENTS: ReadonlySet<string> = new Set(
  WORKSPACE_FAMILY_SEGMENTS.filter((segment) => segment !== "settings" && segment !== "repos"),
);

function classifyDashboardPath(pathname: string): { kind: "workspace"; ref: string } | { kind: "other" } {
  const relative =
    pathname === DASHBOARD_MOUNT || pathname.startsWith(`${DASHBOARD_MOUNT}/`)
      ? pathname.slice(DASHBOARD_MOUNT.length)
      : pathname;
  const [, first, second] = relative.split("/");
  if (
    first !== undefined &&
    !RESERVED_WORKSPACE_SLUGS.has(first) &&
    second !== undefined &&
    WORKSPACE_SEGMENTS.has(second)
  ) {
    return { kind: "workspace", ref: first };
  }
  return { kind: "other" };
}

export async function tenantNotFound(c: DashboardContext): Promise<Response> {
  return wantsHtml(c.req.header("Accept") ?? null)
    ? c.html(notFoundPage(requestLocale(c)), 404)
    : await c.notFound();
}

/**
 * The maintenance window's answer, split by surface: every `/api/` path
 * (`/dashboard/api/*` and `/dashboard/<ref>/api/*`) answers the documented JSON
 * so the SPA parses a state, and every page answers the J7 HTML (operator
 * reason + start time, no ETA promise).
 */
export function maintenanceResponse(c: DashboardContext, mode: MaintenanceMode): Response {
  c.header("Cache-Control", "private, no-store");
  if (/^\/dashboard\/(?:api\/|[^/]+\/api\/)/.test(c.req.path)) {
    const res = c.json({ maintenance: true, reason: mode.reason, since: mode.since }, 503);
    applySecurityHeaders(res.headers);
    return res;
  }
  const res = c.html(maintenancePage(mode.reason, mode.since, requestLocale(c)), 503);
  applySecurityHeaders(res.headers, { scriptHashes: [DASHBOARD_THEME_SCRIPT_SHA256] });
  return res;
}

/**
 * The maintenance gate (D20) — the ONE middleware both dashboard mounts use.
 * Every workspace route table `access` class is unchanged: this gate sits
 * ahead of dispatch, so it closes the surface wholesale rather than widening
 * or narrowing any route's declared access.
 *
 * Mounted twice, for the same reason `dashboardTenantGate` is: the SPA shell
 * pages are answered by `spaDispatch` in `src/worker/index.ts` BEFORE
 * `app.route("/dashboard", dashboardApp)`, so a gate mounted only inside
 * `dashboardApp` would let `GET /dashboard` and every browser page load through
 * while closing the API. The worker mount covers every page and API request;
 * the `dashboardApp` mount (after the workspace/member gate) keeps a direct
 * mount correct. The first run wins, so the read happens once per request.
 *
 * Ungated: `/healthz` is an `app` route and `/_internal_admin/*` mounts on the
 * operator sub-app, so none is under the `/dashboard/*` prefix
 * this gate is mounted on. `/dashboard/login` and `/dashboard/oauth/callback`
 * stay open (the member guard's own exempt pair): the console that reopens the
 * platform needs a session, so an expired cookie must be renewable during the
 * window. Both answer a page the window has nothing to add to.
 * `/dashboard/locale` and `/dashboard/logout` join them
 * ({@link WINDOW_OPEN_PATHS}): the login page this gate still serves carries the
 * EN/中文 toggle, and a closed platform must never trap a cookie on the browser
 * — neither route touches workspace data.
 *
 * The window is read ONCE per request and parked on the context; an unreadable
 * window (`getMaintenanceMode`) counts as CLOSED — the fence around the
 * destructive backfill must not vanish because a settings read broke.
 */
function isSpaShellNavigation(c: DashboardContext): boolean {
  const method = c.req.method;
  if (method !== "GET" && method !== "HEAD") return false;
  if (!c.env.ASSETS) return false;
  const pathname = c.req.path;
  if (DASHBOARD_ROOT_PATHS.has(pathname) || pathname === "/index.html") return true;
  return matchSpaRoute(pathname) !== null && wantsHtml(c.req.header("Accept") ?? null);
}

async function readBatchedMaintenanceAndAuth(
  db: DashboardDb,
  login: string,
  tenantRef: string | null,
): Promise<{ mode: MaintenanceMode; preloaded: PreloadedAuth }> {
  try {
    const maintenanceStmt = maintenanceModeStatement(db);
    const authStmt =
      tenantRef !== null
        ? workspaceRequestAccessStatement(db, login, tenantRef)
        : userByLoginStatement(db, login);
    const results = await db.batch([maintenanceStmt, authStmt]);
    const mode = parseMaintenanceModeRows(
      (results[0]?.results ?? []) as Array<{ key: string; value: string }>,
    );
    if (tenantRef !== null) {
      const access = parseWorkspaceRequestAccessRows(
        (results[1]?.results ?? []) as WorkspaceRequestAccessRow[],
        tenantRef,
      );
      return {
        mode,
        preloaded: {
          login,
          user: access?.user ?? null,
          ref: tenantRef,
          access,
        },
      };
    }
    const user = ((results[1]?.results ?? [])[0] as DashboardUserRow | undefined) ?? null;
    return {
      mode,
      preloaded: {
        login,
        user,
        ref: null,
      },
    };
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "maintenance_read_failed",
        detail: error instanceof Error ? error.message : String(error),
      }),
    );
    // A batch that cannot run is not an unreadable window: the same two reads
    // are one statement each. Falling back keeps the gate honest (and fail
    // closed) for bindings without working batch reads, instead of turning a
    // broken batch into a closed platform.
    try {
      const mode = await getMaintenanceMode(db);
      if (tenantRef !== null) {
        const access = await getWorkspaceRequestAccess(db, login, tenantRef);
        return {
          mode,
          preloaded: { login, user: access?.user ?? null, ref: tenantRef, access },
        };
      }
      return {
        mode,
        preloaded: { login, user: await getUserByLogin(db, login), ref: null },
      };
    } catch (fallbackError) {
      console.warn(
        JSON.stringify({
          event: "maintenance_read_failed",
          stage: "fallback",
          detail: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
        }),
      );
      return {
        mode: { enabled: false, reason: null, since: null, unreadable: true },
        preloaded: { login, user: null, ref: null },
      };
    }
  }
}

export const dashboardMaintenanceGate: Handler<{
  Bindings: Env;
  Variables: DashboardVariables;
}> = async (c, next) => {
  if (c.get("maintenance") !== undefined) return next();
  if (WINDOW_OPEN_PATHS.has(c.req.path)) return next();
  const db = dashboardD1(c.env);
  if (db === null) {
    c.set("maintenance", { enabled: false, reason: null, since: null, unreadable: false });
    return next();
  }
  const sessionSecret = c.env.DASHBOARD_SESSION_SECRET;
  const session = sessionSecret
    ? await readSessionValue(getCookie(c, SESSION_COOKIE), sessionSecret)
    : null;
  if (session !== null && typeof db.batch === "function") {
    const tenantRef = !isSpaShellNavigation(c) ? (c.get("tenant")?.ref ?? null) : null;
    const { mode, preloaded } = await readBatchedMaintenanceAndAuth(db, session.login, tenantRef);
    c.set("maintenance", mode);
    if (maintenanceClosed(mode)) return maintenanceResponse(c, mode);
    c.set("preloadedAuth", preloaded);
    return next();
  }
  const mode = await getMaintenanceMode(db);
  c.set("maintenance", mode);
  return maintenanceClosed(mode) ? maintenanceResponse(c, mode) : next();
};

/**
 * The tenant route-family gate. Mounted twice: by `src/worker/index.ts` on
 * `/dashboard/*` BEFORE SPA dispatch (so a retired App HTML request cannot be
 * served by the SPA shell before the 404 decision) and by `dashboardApp` ahead
 * of its routes. It only CLASSIFIES: it issues no D1 read, and the workspace
 * row plus the caller's membership are resolved by the session guard after
 * cookie verification. The first run wins — the second returns on the
 * `tenant` it already set.
 */
export const dashboardTenantGate: Handler<{
  Bindings: Env;
  Variables: DashboardVariables;
}> = async (c, next) => {
  if (c.get("tenant")) return next();
  if (isRetiredAppPath(c.req.path)) return tenantNotFound(c);
  const target = classifyDashboardPath(c.req.path);
  if (target.kind !== "workspace") return next();
  c.set("tenant", {
    ref: target.ref,
    workspaceId: null,
    role: null,
    principal: null,
  });
  return next();
};

dashboardApp.use("*", async (c, next) => {
  await next();
  // Responses that already carry their own CSP (maintenance pages) keep it.
  if (c.res.headers.has("content-security-policy")) return;
  const contentType = c.res.headers.get("content-type") ?? "";
  // SSR HTML carries only the static theme script, so a static hash keeps the
  // body byte-identical across identical pages (no per-request nonce rewrite).
  if (!contentType.toLowerCase().includes("text/html")) {
    applySecurityHeaders(c.res.headers);
    return;
  }
  applySecurityHeaders(c.res.headers, { scriptHashes: [DASHBOARD_THEME_SCRIPT_SHA256] });
});
dashboardApp.use("*", dashboardTenantGate);
dashboardApp.use("*", sameOriginGuard);

const GUARD_EXEMPT_PATHS = new Set([
  "/dashboard/login",
  "/dashboard/oauth/callback",
  "/dashboard/oauth/app-callback",
]);

const WINDOW_OPEN_PATHS = new Set([
  ...GUARD_EXEMPT_PATHS,
  "/dashboard/locale",
  "/dashboard/logout",
]);

dashboardApp.use("*", async (c, next) => {
  if (GUARD_EXEMPT_PATHS.has(c.req.path)) return next();
  const sessionSecret = c.env.DASHBOARD_SESSION_SECRET;
  if (!sessionSecret) return c.text("dashboard OAuth is not configured", 500);
  const session = await readSessionValue(getCookie(c, SESSION_COOKIE), sessionSecret);
  if (!session) {
    if (c.req.path === "/dashboard/locale") return next();
    const url = new URL(c.req.url);
    const target =
      wantsHtml(c.req.header("Accept") ?? null) && url.pathname.startsWith("/dashboard/")
        ? safeReturnPath(`${url.pathname}${url.search}`)
        : null;
    return c.redirect(
      target === null ? "/dashboard/login" : `/dashboard/login?return_to=${encodeURIComponent(target)}`,
      302,
    );
  }
  if (c.req.path === "/dashboard/logout" || c.req.path === "/dashboard/locale") return next();
  const db = dashboardD1(c.env);
  if (!db) {
    if (c.req.path === "/dashboard/manifest/callback" || c.req.path === "/dashboard/manifest/confirm") {
      return next();
    }
    return c.text("dashboard storage is not configured", 500);
  }
  const tenant = c.get("tenant");
  const preloaded = c.get("preloadedAuth");
  let access: { user: DashboardUserRow; workspace: WorkspaceRow | null; role: WorkspaceRole | null } | null;
  let user: DashboardUserRow | null | undefined;
  if (
    preloaded &&
    preloaded.login === session.login &&
    (!tenant || (preloaded.ref === tenant.ref && preloaded.access !== undefined))
  ) {
    access = tenant ? (preloaded.access ?? null) : null;
    user = tenant ? access?.user : (preloaded.user ?? undefined);
  } else if (
    c.get("maintenance") === undefined &&
    !WINDOW_OPEN_PATHS.has(c.req.path) &&
    typeof db.batch === "function"
  ) {
    const { mode, preloaded: batched } = await readBatchedMaintenanceAndAuth(
      db,
      session.login,
      tenant ? tenant.ref : null,
    );
    c.set("maintenance", mode);
    if (maintenanceClosed(mode)) return maintenanceResponse(c, mode);
    access = tenant ? (batched.access ?? null) : null;
    user = tenant ? access?.user : (batched.user ?? undefined);
  } else {
    access = tenant ? await getWorkspaceRequestAccess(db, session.login, tenant.ref) : null;
    user = tenant ? access?.user : await getUserByLogin(db, session.login);
  }
  if (!user) {
    console.warn(
      JSON.stringify({
        event: "dashboard_access",
        stage: "guard",
        reason: "not_a_member",
        login: session.login,
      }),
    );
    c.header("Set-Cookie", expireCookie(SESSION_COOKIE));
    c.header("Set-Cookie", expireCookie(LAST_WORKSPACE_COOKIE), { append: true });
    if (wantsHtmlFormNavigation(c)) {
      return c.redirect("/dashboard/login", 302);
    }
    return c.html(removedPage(session.login, requestLocale(c)), 403);
  }
  c.set("authUser", user);
  c.set("authSession", session);
  if (access?.workspace) c.set("authWorkspace", { workspace: access.workspace, role: access.role });
  return next();
});

async function classifyWorkspacePrincipal(
  env: Env,
  db: DashboardDb,
  workspace: { id: string },
  user: { id: string; github_login: string },
  now: string,
  role: WorkspaceRole | null,
): Promise<{ principal: WorkspacePrincipal; role: WorkspaceRole | null }> {
  if (role !== null) return { principal: "member", role };
  const invited = await getPendingInviteByLogin(db, workspace.id, user.github_login, now);
  if (invited !== null) return { principal: "invitee", role: null };
  if (!isPlatformOperator(env, user.github_login)) return { principal: "outsider", role: null };
  const granted = await hasValidGrant(db, workspace.id, user.github_login, now);
  return { principal: granted ? "operator-granted" : "operator-denied", role: null };
}

dashboardApp.use("/:workspaceRef/api/*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  return next();
});

dashboardApp.use("*", async (c, next) => {
  if (c.get("workspaceScope") !== undefined) return next();
  const tenant = c.get("tenant");
  const db = dashboardD1(c.env);
  const access = c.get("authWorkspace");
  const user = c.get("authUser");
  if (!tenant || !db || !access || !user) {
    c.set("workspaceScope", null);
    return next();
  }
  const { workspace } = access;
  const now = new Date().toISOString();
  const { principal, role } = await classifyWorkspacePrincipal(c.env, db, workspace, user, now, access.role);
  if (role !== null) {
    c.set("tenant", { ref: tenant.ref, workspaceId: workspace.id, workspaceRow: workspace, role, principal });
    c.set("workspaceScope", { workspaceId: workspace.id, role });
    return next();
  }
  if (principal === "operator-denied") {
    await insertAuditEvent(db, {
      workspaceId: workspace.id,
      actorLogin: user.github_login,
      action: "support.denied",
      now,
    });
    c.set("tenant", { ref: tenant.ref, workspaceId: workspace.id, workspaceRow: workspace, role: null, principal });
    c.set("workspaceScope", null);
    return await tenantNotFound(c);
  }
  if (principal === "operator-granted") {
    const read = isOperatorReadPath(c.req.path, c.req.method);
    await insertAuditEvent(db, {
      workspaceId: workspace.id,
      actorLogin: user.github_login,
      action: read ? "support.read" : "support.forbidden",
      now,
    });
    c.set("tenant", { ref: tenant.ref, workspaceId: workspace.id, workspaceRow: workspace, role: null, principal });
    c.set("workspaceScope", null);
    if (!read) return c.json({ error: "forbidden" }, 403);
    return next();
  }
  c.set("tenant", {
    ref: tenant.ref,
    workspaceId: workspace.id,
    workspaceRow: workspace,
    role: null,
    principal,
  });
  c.set("workspaceScope", null);
  return next();
});

dashboardApp.use("*", dashboardMaintenanceGate);

const MUTATING_HTTP_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

dashboardApp.use("*", async (c, next) => {
  if (!MUTATING_HTTP_METHODS.has(c.req.method)) return next();
  const db = dashboardD1(c.env);
  if (!db) return next();
  const session = sessionForPrimary(db);
  c.set("primarySession", session);
  await next();
  appendD1BookmarkCookie(c, session);
});

/**
 * Platform-operator allowlist membership — NOCASE, same parser as every login
 * list. The ONE allowlist predicate: the admin gate (`src/admin/gate.ts`)
 * imports this rather than restating it.
 */
export function isPlatformOperator(env: Env, login: string): boolean {
  return parseLoginList(env.PLATFORM_OPERATORS).some(
    (entry) => entry.toLowerCase() === login.toLowerCase(),
  );
}

function isOperatorReadPath(path: string, method: string): boolean {
  const routeMethod = method === "HEAD" ? "get" : method.toLowerCase();
  return APP_ROUTES.some(
    (route) => route.access === "read" && route.method === routeMethod && path.endsWith(route.path),
  );
}

/**
 * The login leg's return path: the `return_to` query when present, else the
 * same-origin `/dashboard/login` URL in the Referer — a browser form POST
 * drops the query, and the setup route bounces here with the return preserved.
 */
function loginReturnTo(c: DashboardContext): string | null {
  const asked = c.req.query("return_to");
  if (asked !== undefined) return safeReturnPath(asked);
  const referer = c.req.header("Referer");
  if (!referer) return null;
  try {
    const url = new URL(referer);
    if (url.origin !== new URL(c.req.url).origin) return null;
    if (url.pathname !== "/dashboard/login") return null;
    return safeReturnPath(url.searchParams.get("return_to"));
  } catch {
    return null;
  }
}

async function startOAuthLogin(c: DashboardContext): Promise<Response> {
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  const returnTo = loginReturnTo(c);
  const session = await readSessionValue(getCookie(c, SESSION_COOKIE), secrets.sessionSecret);
  if (session) {
    const preferredWorkspaceId = returnTo
      ? null
      : await readLastWorkspaceValue(
          getCookie(c, LAST_WORKSPACE_COOKIE),
          session.login,
          secrets.sessionSecret,
        );
    return c.redirect(
      returnTo ?? (await signedInLanding(c.env, session.login, undefined, preferredWorkspaceId)),
      302,
    );
  }
  const state = await createStateValue(secrets.sessionSecret, returnTo);
  c.header("Set-Cookie", serializeCookie(OAUTH_STATE_COOKIE, state, OAUTH_STATE_MAX_AGE_SEC));
  const callbackUri = `${new URL(c.req.url).origin}/dashboard/oauth/callback`;
  return c.redirect(buildAuthorizeUrl(secrets.clientId, callbackUri, state), 302);
}

dashboardApp.get("/login", startOAuthLogin);
dashboardApp.post("/login", startOAuthLogin);

dashboardApp.get("/oauth/callback", async (c) => {
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  const bindCookie = getCookie(c, BIND_STATE_COOKIE);
  if (bindCookie !== undefined && bindCookie === c.req.query("state")) {
    return completeInstallationBind(c, secrets, bindCookie);
  }
  c.header("Set-Cookie", expireCookie(OAUTH_STATE_COOKIE));
  const state = await verifyStateValue(
    getCookie(c, OAUTH_STATE_COOKIE),
    c.req.query("state"),
    secrets.sessionSecret,
  );
  if (state === null) {
    logOAuthFailure("state_verify", "state_mismatch");
    return c.html(errorPage(t(requestLocale(c), "common.oauth.stateInvalid"), requestLocale(c)), 400);
  }
  const code = c.req.query("code");
  if (!code) {
    logOAuthFailure("callback", "missing_code");
    return c.html(errorPage(t(requestLocale(c), "common.oauth.missingCode"), requestLocale(c)), 400);
  }
  if (!GITHUB_CODE_SHAPE.test(code)) {
    logOAuthFailure("callback", "unsafe_code_shape");
    return c.html(errorPage(t(requestLocale(c), "common.oauth.codeRejected"), requestLocale(c)), 400);
  }
  const callbackUri = `${new URL(c.req.url).origin}/dashboard/oauth/callback`;
  const token = await exchangeCodeForToken(code, secrets.clientId, secrets.clientSecret, callbackUri);
  if (!token) {
    return c.html(errorPage(t(requestLocale(c), "common.oauth.codeRejected"), requestLocale(c)), 502);
  }
  const user = await fetchGitHubUser(token);
  if (!user) {
    return c.html(errorPage(t(requestLocale(c), "common.oauth.profileFailed"), requestLocale(c)), 502);
  }
  const db = dashboardD1(c.env);
  if (!db) return c.text("dashboard storage is not configured", 500);
  let deploymentMode: DeploymentMode;
  try {
    deploymentMode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  } catch (error) {
    return c.text((error as Error).message, 500);
  }
  const emptyInstance = deploymentMode === "self-hosted" && (await countUsers(db)) === 0;
  if (!(await isFlagEnabled(db, "signup_open")) && (await getUserByLogin(db, user.login)) === null) {
    logOAuthFailure("sign_in", "signup_closed", { login: user.login });
    c.header("Set-Cookie", undefined);
    return c.html(errorPage(t(requestLocale(c), "common.oauth.signupClosed"), requestLocale(c)), 403);
  }
  const decision = await signInDashboardUser(db, user.login);
  if (decision.outcome === "deny") {
    logOAuthFailure("sign_in", "removed", { login: user.login });
    c.header("Set-Cookie", undefined);
    return c.html(removedPage(user.login, requestLocale(c)), 403);
  }
  await updateUserGithubCreatedAt(db, user.login, user.githubCreatedAt);
  const session = await createSessionValue(user.login, user.name, secrets.sessionSecret);
  c.header("Set-Cookie", serializeCookie(SESSION_COOKIE, session, SESSION_MAX_AGE_SEC), {
    append: true,
  });
  const preferredWorkspaceId = state.returnTo
    ? null
    : await readLastWorkspaceValue(
        getCookie(c, LAST_WORKSPACE_COOKIE),
        user.login,
        secrets.sessionSecret,
      );
  const landing =
    state.returnTo ?? (await signedInLanding(c.env, user.login, undefined, preferredWorkspaceId));
  if (emptyInstance && decision.created) {
    c.header(
      "Set-Cookie",
      serializeCookie(
        FIRST_INSTANCE_COOKIE,
        await createFirstInstanceValue(user.login, secrets.sessionSecret),
        FIRST_INSTANCE_MAX_AGE_SEC,
      ),
      { append: true },
    );
  }
  return c.redirect(landing, 302);
});

/** The App USER authorization's landing; see `appUserOAuthCallback`. */
dashboardApp.get("/oauth/app-callback", appUserOAuthCallback);

dashboardApp.get("/logout", (c) => {
  c.header("Set-Cookie", expireCookie(SESSION_COOKIE));
  c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE), { append: true });
  c.header("Set-Cookie", expireCookie(MANIFEST_STATE_COOKIE), { append: true });
  c.header("Set-Cookie", expireCookie(LAST_WORKSPACE_COOKIE), { append: true });
  return c.redirect("/dashboard/login", 302);
});

const WORKSPACE_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const WORKSPACE_ID_ATTEMPTS = 6;
export const WORKSPACE_NAME_MAX_LENGTH = 80;

function createWorkspaceId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(22));
  const suffix = Array.from(
    bytes,
    (b) => WORKSPACE_ID_ALPHABET[b % WORKSPACE_ID_ALPHABET.length]!,
  ).join("");
  return `ws_${suffix}`;
}

dashboardApp.post("/api/workspaces", async (c) => {
  const db = dashboardMutationDb(c);
  if (!db) return c.text("dashboard storage is not configured", 500);
  const user = c.get("authUser");
  if (!user) return c.redirect("/dashboard/login", 302);
  const form = await c.req.parseBody();
  const name = typeof form.name === "string" ? form.name.trim() : "";
  if (name.length === 0) return c.text("Enter a workspace name.", 400);
  if (name.length > WORKSPACE_NAME_MAX_LENGTH) {
    return c.text(`Workspace name must be at most ${WORKSPACE_NAME_MAX_LENGTH} characters.`, 400);
  }
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  try {
    if (!(await isFlagEnabled(db, "workspace_creation_open"))) {
      return c.text(WORKSPACE_CREATION_CLOSED_REFUSAL, 409);
    }
    if (mode === "saas") {
      const verdict = await checkEntitlement({
        db,
        mode,
        workspaceId: null,
        kind: "free-workspace-slot",
        freeMembershipCount: () => countFreeMembershipsForLogin(db, user.github_login),
      });
      if (!verdict.ok) throw new FreeWorkspaceSlotError(FREE_SLOT_REFUSAL);
    }
    const createdAt = new Date().toISOString();
    for (let attempt = 0; attempt < WORKSPACE_ID_ATTEMPTS; attempt++) {
      const id = createWorkspaceId();
      const created = await createWorkspace(
        db,
        {
          id,
          name,
          userId: user.id,
          githubLogin: user.github_login,
          createdAt,
        },
        mode,
      );
      if (created) {
        const sessionSecret = c.env.DASHBOARD_SESSION_SECRET;
        if (sessionSecret) {
          const login = c.get("authSession")?.login ?? user.github_login;
          const cookie = await createLastWorkspaceValue(login, id, sessionSecret);
          c.header(
            "Set-Cookie",
            serializeCookie(LAST_WORKSPACE_COOKIE, cookie, LAST_WORKSPACE_MAX_AGE_SEC),
            { append: true },
          );
        }
        return c.json(
          { id, slug: id, name, role: "owner" as const, homePath: reposHomePath(id) },
          201,
        );
      }
    }
    return c.text("Could not allocate a workspace id — try again.", 500);
  } catch (err) {
    if (err instanceof FreeWorkspaceSlotError) return c.text(err.message, 409);
    throw err;
  }
});


/**
 * Safe 302 target for the locale toggle. The Referer header is
 * attacker-influenced (open-redirect surface): EVERY non-empty value is
 * parsed with `new URL(referer, origin)` — never echoed raw — and accepted
 * only when the resolved origin equals the request origin AND the resulting
 * pathname+search starts with `/` without a `//` prefix (a `//` pathname is
 * protocol-relative, e.g. `https://origin/\evil.example` normalizes to
 * `//evil.example`). Missing/empty Referer, off-origin URLs, protocol-
 * relative `//host`, backslash-authority tricks (`/\evil.example` parses as
 * `https://evil.example/`), and unparseable junk all fall back to
 * /dashboard. Never echoes an absolute or protocol-relative URL.
 */
function safeLocaleRedirect(referer: string | null | undefined, origin: string): string {
  if (!referer) return "/dashboard";
  try {
    const url = new URL(referer, origin);
    if (url.origin === origin) {
      const path = `${url.pathname}${url.search}`;
      if (path.startsWith("/") && !path.startsWith("//")) return path;
    }
  } catch {
  }
  return "/dashboard";
}

async function readLocaleFromBody(c: DashboardContext): Promise<Locale | null> {
  const contentType = c.req.header("Content-Type") ?? "";
  try {
    if (contentType.includes("application/json")) {
      const body = (await c.req.json()) as { locale?: unknown };
      return isLocale(body.locale) ? body.locale : null;
    }
    const form = await c.req.parseBody();
    return isLocale(form.locale) ? form.locale : null;
  } catch {
    return null;
  }
}

dashboardApp.post("/locale", async (c) => {
  const locale = await readLocaleFromBody(c);
  if (!locale) return c.text("invalid locale", 400);
  c.header("Set-Cookie", serializeLocaleCookie(locale));
  const location = safeLocaleRedirect(c.req.header("Referer"), new URL(c.req.raw.url).origin);
  return c.redirect(location, 302);
});


// Start: logged-in only. The SPA's create form posts under the workspace page
// it is on (`/:workspaceRef/manifest/start`), so the target workspace comes
// from the request itself; the deployment-level path resolves the sole
// workspace instead. Then: mint the row id (a UUID — the manifest form needs
// the hook URL before GitHub creates the App, and this id is the URL's app
// segment) and the single-use CSRF state cookie CARRYING both that id and the
// target workspace (createManifestStateValue — same createStateValue HMAC
// discipline), and render the zero-JS form POST to
// https://github.com/settings/apps/new (state rides the form-action query).
// The manifest's webhook URL is the App's own route
// /webhook/{workspaceId}/{appId}.
// Logged out → 302 to login (IA routing table).
async function manifestStartRoute(c: DashboardContext, workspaceRef: string | undefined): Promise<Response> {
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  const session = await readSessionValue(getCookie(c, SESSION_COOKIE), secrets.sessionSecret);
  if (!session) return c.redirect("/dashboard/login", 302);
  const target = await resolveCreationTarget(c.env, session.login, workspaceRef);
  if (target.kind === "db_unbound") return c.text("dashboard storage is not configured", 500);
  if (target.kind !== "ok") return creationRefusal(c, session.login, target);
  const locale = requestLocale(c);
  const db = dashboardD1(c.env);
  if (db === null) return c.text("dashboard storage is not configured", 500);
  // The SAME plan + App-cap answer the commit uses, BEFORE minting a state or
  // rendering the GitHub form: a workspace that would be refused at commit is
  // never sent to GitHub to create an App.
  const gate = await appCreationGate({
    db,
    mode: deploymentModeOf(c.env.DEPLOYMENT_MODE),
    workspaceId: target.workspaceId,
    apps: createReviewBotsStore(db),
  });
  if (gate.kind === "plan_refuses_app") {
    logManifestFailure("start", "plan_refuses_app", { plan_id: gate.plan.id });
    return c.html(manifestErrorPage(t(locale, "manifest.error.appPlanRefuses"), false, locale), 403);
  }
  if (gate.kind === "app_cap_reached") {
    logManifestFailure("start", "app_cap_reached", { apps_per_workspace: gate.limit });
    return c.html(
      manifestErrorPage(t(locale, "manifest.error.appCapReached", { limit: gate.limit }), false, locale),
      409,
    );
  }
  const appId = crypto.randomUUID();
  const state = await createManifestStateValue(secrets.sessionSecret, appId, target.workspaceId);
  c.header("Set-Cookie", serializeCookie(MANIFEST_STATE_COOKIE, state, MANIFEST_STATE_MAX_AGE_SEC));
  const manifest = buildManifest(
    new URL(c.req.url).origin,
    session.login,
    target.workspaceId,
    appId,
  );
  return c.html(
    manifestStartPage(
      session,
      manifest.name,
      JSON.stringify(manifest),
      buildManifestCreateUrl(state),
      locale,
      target.workspaceRef,
    ),
  );
}

dashboardApp.post("/manifest/start", (c) => manifestStartRoute(c, undefined));
dashboardApp.post("/:workspaceRef/manifest/start", (c) => manifestStartRoute(c, c.req.param("workspaceRef")));

dashboardApp.get("/manifest/callback", async (c) => {
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  c.header("Set-Cookie", expireCookie(MANIFEST_STATE_COOKIE));
  const session = await readSessionValue(getCookie(c, SESSION_COOKIE), secrets.sessionSecret);
  if (!session) return c.redirect("/dashboard/login", 302);
  const state = await readManifestStateValue(
    getCookie(c, MANIFEST_STATE_COOKIE),
    c.req.query("state"),
    secrets.sessionSecret,
  );
  if (!state) {
    logManifestFailure("state_verify", "state_mismatch");
    return c.html(
      manifestErrorPage(t(requestLocale(c), "manifest.error.stateMismatch"), false, requestLocale(c)),
      400,
    );
  }
  const target = await resolveCreationTarget(c.env, session.login, state.workspaceId, true);
  if (target.kind === "denied" || target.kind === "workspace_required") {
    logManifestFailure("callback", "not_a_creator");
    return creationRefusal(c, session.login, target);
  }
  const code = c.req.query("code");
  if (!code) {
    logManifestFailure("callback", "missing_code");
    return c.html(manifestErrorPage(t(requestLocale(c), "manifest.error.missingCode"), false, requestLocale(c)), 400);
  }
  if (!GITHUB_CODE_SHAPE.test(code)) {
    logManifestFailure("callback", "unsafe_code_shape");
    return c.html(manifestErrorPage(t(requestLocale(c), "manifest.error.codeRejected"), false, requestLocale(c)), 400);
  }
  const conversion = await exchangeManifestCode(code);
  if (!conversion) {
    return c.html(manifestErrorPage(t(requestLocale(c), "manifest.error.codeRejected"), false, requestLocale(c)), 502);
  }
  const locale = requestLocale(c);
  let mode: DeploymentMode;
  try {
    mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  } catch (error) {
    return c.text((error as Error).message, 500);
  }
  const holdPayload = buildHoldPayload(conversion, session.login, state.appId, state.workspaceId);
  const hold = await buildHoldCookie(holdPayload, secrets.sessionSecret);
  if (hold.kind === "too_large") {
    logManifestFailure("callback", "hold_cookie_too_large", { bytes: hold.bytes });
    return c.html(
      manifestErrorPage(t(locale, "manifest.error.holdCookieTooLarge"), false, locale),
      500,
    );
  }
  const rawDb = dashboardD1(c.env);
  const primary = rawDb ? sessionForPrimary(rawDb) : null;
  const outcome = await commitManifestApp({
    db: primary,
    encryptionKey: c.env.DASHBOARD_ENCRYPTION_KEY,
    hold: holdPayload,
    login: session.login,
    workspaceId: target.kind === "ok" ? target.workspaceId : null,
    mode,
  });
  const parkHold = () =>
    c.header("Set-Cookie", hold.cookie, {
      append: true,
    });
  switch (outcome.kind) {
    case "success": {
      c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE), { append: true });
      appendD1BookmarkCookie(c, primary);
      const target = await manifestSuccessTarget(c.env, outcome.workspaceId, outcome.row.github_app_id);
      if (target.kind === "workspace_gone") {
        logManifestFailure("callback", "workspace_gone");
        return c.html(manifestErrorPage(t(locale, "manifest.error.workspaceGone"), false, locale), 409);
      }
      return c.redirect(target.path, 302);
    }
    case "login_mismatch": {
      c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE), { append: true });
      return c.html(manifestErrorPage(t(locale, "manifest.error.loginMismatch"), false, locale), 403);
    }
    case "db_unbound":
      parkHold();
      return c.html(manifestErrorPage(t(locale, "manifest.error.dbUnbound"), true, locale), 500);
    case "encrypt_failed":
      parkHold();
      return c.html(manifestErrorPage(t(locale, "manifest.error.noEncryptionKey"), true, locale), 500);
    case "already_connected":
      c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE), { append: true });
      return c.html(manifestErrorPage(t(locale, "manifest.error.alreadyConnected"), false, locale), 409);
    case "app_cap_reached":
      c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE), { append: true });
      return c.html(
        manifestErrorPage(t(locale, "manifest.error.appCapReached", { limit: outcome.limit }), false, locale),
        409,
      );
    case "plan_refuses_app":
      c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE), { append: true });
      return c.html(manifestErrorPage(t(locale, "manifest.error.appPlanRefuses"), false, locale), 403);
    case "workspace_gate_unreadable":
      parkHold();
      return c.html(workspaceFloorUnreadablePage(locale, outcome.reason, target), 500);
    case "db_rejected":
      parkHold();
      return c.html(manifestErrorPage(t(locale, "manifest.error.dbRejected"), true, locale), 500);
  }
});

dashboardApp.post("/manifest/commit", async (c) => {
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  const session = await readSessionValue(getCookie(c, SESSION_COOKIE), secrets.sessionSecret);
  if (!session) return c.redirect("/dashboard/login", 302);
  const hold = await readHoldValue(getCookie(c, MANIFEST_HOLD_COOKIE), secrets.sessionSecret);
  if (!hold) {
    logManifestFailure("commit", "hold_missing_or_expired");
    c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE));
    return c.redirect("/dashboard", 302);
  }
  const target = await resolveCreationTarget(c.env, session.login, hold.workspaceId, true);
  if (target.kind === "denied" || target.kind === "workspace_required") {
    logManifestFailure("commit", "not_a_creator");
    return creationRefusal(c, session.login, target);
  }
  const locale = requestLocale(c);
  const outcome = await commitManifestApp({
    db: dashboardMutationDb(c),
    encryptionKey: c.env.DASHBOARD_ENCRYPTION_KEY,
    hold,
    login: session.login,
    workspaceId: target.kind === "ok" ? target.workspaceId : null,
    mode: deploymentModeOf(c.env.DEPLOYMENT_MODE),
  });
  switch (outcome.kind) {
    case "success": {
      c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE));
      const target = await manifestSuccessTarget(c.env, outcome.workspaceId, outcome.row.github_app_id);
      if (target.kind === "workspace_gone") {
        logManifestFailure("commit", "workspace_gone");
        return c.html(manifestErrorPage(t(locale, "manifest.error.workspaceGone"), false, locale), 409);
      }
      return c.redirect(target.path, 302);
    }
    case "login_mismatch": {
      c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE));
      return c.html(manifestErrorPage(t(locale, "manifest.error.loginMismatch"), false, locale), 403);
    }
    case "db_unbound":
      return c.text("dashboard storage is not configured", 500);
    case "encrypt_failed":
      return c.html(manifestErrorPage(t(locale, "manifest.error.noEncryptionKey"), true, locale), 500);
    case "already_connected":
      c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE));
      return c.html(manifestErrorPage(t(locale, "manifest.error.alreadyConnected"), false, locale), 409);
    case "app_cap_reached":
      c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE));
      return c.html(
        manifestErrorPage(t(locale, "manifest.error.appCapReached", { limit: outcome.limit }), false, locale),
        409,
      );
    case "plan_refuses_app":
      c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE));
      return c.html(manifestErrorPage(t(locale, "manifest.error.appPlanRefuses"), false, locale), 403);
    case "workspace_gate_unreadable":
      return c.html(workspaceFloorUnreadablePage(locale, outcome.reason, target), 500);
    case "db_rejected":
      return c.html(manifestErrorPage(t(locale, "manifest.error.dbRejected"), true, locale), 500);
  }
});


type ManifestCommitOutcome =
  | { kind: "success"; row: GithubAppRow; workspaceId: string }
  | { kind: "login_mismatch" }
  | { kind: "db_unbound" }
  | { kind: "encrypt_failed" }
  | { kind: "already_connected" }
  | { kind: "workspace_gate_unreadable"; reason?: DegradedReason }
  | { kind: "app_cap_reached"; limit: number }
  /**
   * Free owns no App at all (the cap is the product constant 0), so its refusal
   * is a plan rule with no number in it — never `app_cap_reached` with a 0.
   */
  | { kind: "plan_refuses_app" }
  | { kind: "db_rejected" };

/**
 * The ONE plan + App-cap answer an App-creation attempt needs, taken before
 * any creation-specific work: Free is refused without counting a single App
 * (its zero cap refuses every count), and a plan at its configured cap is
 * refused with that cap. Both the manifest start and the commit call it, so a
 * user is never sent to GitHub for an App that would be refused, and the
 * commit keeps its own guarded insert as the write-time backstop.
 */
async function appCreationGate(args: {
  db: DashboardDb;
  mode: DeploymentMode;
  workspaceId: string;
  apps: { countLiveApps(workspaceId: string): Promise<number> };
}): Promise<
  | { kind: "ok"; plan: PlanLimits }
  | { kind: "plan_refuses_app"; plan: PlanLimits }
  | { kind: "app_cap_reached"; plan: PlanLimits; limit: number }
> {
  const verdict = await checkEntitlement({
    db: args.db,
    mode: args.mode,
    workspaceId: args.workspaceId,
    kind: "app-count",
    liveAppCount: () => args.apps.countLiveApps(args.workspaceId),
  });
  if (verdict.ok) return { kind: "ok", plan: verdict.plan };
  if (verdict.refusal.kind !== "app-count") {
    // checkEntitlement answers THIS question only with app-count refusals.
    throw new Error(`app-count entitlement answered a ${verdict.refusal.kind} refusal`);
  }
  if (isFreeTierPlan(verdict.plan.id)) {
    return { kind: "plan_refuses_app", plan: verdict.plan };
  }
  return { kind: "app_cap_reached", plan: verdict.plan, limit: verdict.refusal.limit };
}

async function commitManifestApp(args: {
  db: DashboardDb | null;
  encryptionKey: string | undefined;
  hold: ManifestHoldPayload;
  login: string;
  workspaceId: string | null;
  mode: DeploymentMode;
}): Promise<ManifestCommitOutcome> {
  const { db, encryptionKey, hold, login, workspaceId, mode } = args;
  if (hold.login !== login) {
    logManifestFailure("commit", "login_mismatch");
    return { kind: "login_mismatch" };
  }
  if (!db || workspaceId === null) return { kind: "db_unbound" };
  const apps = createReviewBotsStore(db);
  // Plan + App cap BEFORE any creation-specific work: a Free workspace is
  // refused without counting, sealing credentials or reading its floor, and a
  // capped one before the GitHub round trip's secrets are touched.
  const gate = await appCreationGate({ db, mode, workspaceId, apps });
  if (gate.kind === "plan_refuses_app") {
    logManifestFailure("commit", "plan_refuses_app", { plan_id: gate.plan.id });
    return { kind: "plan_refuses_app" };
  }
  if (gate.kind === "app_cap_reached") {
    logManifestFailure("commit", "app_cap_reached", { apps_per_workspace: gate.limit });
    return { kind: "app_cap_reached", limit: gate.limit };
  }
  let privateKeyEnc: string;
  let webhookSecretEnc: string;
  let clientSecretEnc: string;
  try {
    const box = createSecretbox(encryptionKey);
    privateKeyEnc = await box.encryptSecret(
      hold.pem,
      `github_apps.private_key_enc:${hold.appId}`,
    );
    webhookSecretEnc = await box.encryptSecret(
      hold.webhook_secret,
      `github_apps.webhook_secret_enc:${hold.appId}`,
    );
    clientSecretEnc = await box.encryptSecret(
      hold.client_secret,
      `github_apps.client_secret_enc:${hold.appId}`,
    );
  } catch (err) {
    logManifestFailure("commit", "encrypt_failed", {
      error_type: errorTypeName(err),
      key_error: err instanceof SecretboxKeyError,
    });
    return { kind: "encrypt_failed" };
  }
  const workspaceFloor = await getWorkspaceCheckMinScore(db, workspaceId);
  if (workspaceFloor.degraded) {
    logManifestFailure("commit", "db_error", { error_type: "workspace_gate_unreadable" });
    return { kind: "workspace_gate_unreadable", reason: workspaceFloor.reason };
  }
  try {
    const row = await apps.createApp({
      id: hold.appId,
      githubSlug: hold.slug,
      githubAppId: hold.id,
      name: hold.name,
      privateKeyEnc,
      webhookSecretEnc,
      clientId: hold.client_id,
      clientSecretEnc,
      createdBy: login,
      workspaceId,
      // `mode` is the authority: the insert re-resolves the plan and cap in its
      // own transaction. This snapshot is only the fallback if it is lost.
      maxApps: gate.plan.appsPerWorkspace,
      mode,
    });
    return { kind: "success", row, workspaceId };
  } catch (err) {
    if (err instanceof AppPlanRefusedError) {
      logManifestFailure("commit", "plan_refuses_app");
      return { kind: "plan_refuses_app" };
    }
    if (err instanceof AppCountExceededError) {
      logManifestFailure("commit", "app_cap_reached", { apps_per_workspace: err.limit });
      return { kind: "app_cap_reached", limit: err.limit };
    }
    if (isAppsUniqueViolation(err, "github_app_id")) {
      logManifestFailure("commit", "github_app_id_conflict", { github_app_id: hold.id });
      return { kind: "already_connected" };
    }
    logManifestFailure("commit", "db_error", { error_type: errorTypeName(err) });
    return { kind: "db_rejected" };
  }
}

dashboardApp.get("/manifest/confirm", async (c) => {
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  const session = await readSessionValue(getCookie(c, SESSION_COOKIE), secrets.sessionSecret);
  if (!session) return c.redirect("/dashboard/login", 302);
  const hold = await readHoldValue(getCookie(c, MANIFEST_HOLD_COOKIE), secrets.sessionSecret);
  if (!hold || hold.login !== session.login) return c.redirect("/dashboard", 302);
  const target = await resolveCreationTarget(c.env, session.login, hold.workspaceId, true);
  if (target.kind === "denied" || target.kind === "workspace_required") {
    c.header("Set-Cookie", expireCookie(MANIFEST_HOLD_COOKIE));
    logManifestFailure("confirm", "not_a_creator");
    return creationRefusal(c, session.login, target);
  }
  return c.html(
    manifestConfirmPage(
      session,
      {
        id: hold.id,
        name: hold.name,
        slug: hold.slug,
        webhookUrl: `${new URL(c.req.url).origin}/webhook/${hold.workspaceId}/${hold.appId}`,
      },
      requestLocale(c),
      target.kind === "ok" ? target.workspaceRef : null,
    ),
  );
});

const appOnboardingRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const app = await resolveScopedApp(
    createReviewBotsStore(member.db),
    c.req.param("appId") ?? "",
    member.scope,
  );
  if (!app) {
    return pinnedPostMutationResponse(c, DASHBOARD_SHELL_REDIRECT, "unknown app", 404);
  }
  if (!canManageApp(member.scope)) {
    return c.html(forbiddenPage(member.session.login, requestLocale(c)), 403);
  }
  const origin = new URL(c.req.url).origin;
  const live = await liveTargetsForBot(member.db, member.scope.workspaceId, app.id);
  return c.html(
    manifestOnboardingPage(
      member.session,
      {
        id: app.github_app_id,
        name: app.name,
        slug: app.github_slug,
        webhookUrl: `${origin}/webhook/${member.scope.workspaceId}/${app.id}`,
      },
      requestLocale(c),
      c.get("tenant")?.ref ?? null,
      live.length === 1 ? live[0]!.id : null,
    ),
  );
};


type AdminGate =
  | {
      ok: true;
      session: SessionPayload;
      db: DashboardDb;
      user: DashboardUserRow;
      scope: WorkspaceScope;
    }
  | { ok: false; response: Response };

const GITHUB_LOGIN_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/;

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

async function requireAdmin(c: DashboardContext): Promise<AdminGate> {
  const member = await requireMember(c);
  if (!member.ok) return { ok: false, response: member.response };
  const { scope } = member;
  if (scope === null || (scope.role !== "owner" && scope.role !== "admin")) {
    return {
      ok: false,
      response: c.html(forbiddenPage(member.session.login, requestLocale(c)), 403),
    };
  }
  return { ok: true, session: member.session, db: member.db, user: member.user, scope };
}

function inviteMutationResponse(
  c: DashboardContext,
  message: string,
  status: 200 | 400 | 403 | 404 | 409 | 410,
): Response {
  return c.text(message, status);
}

const memberListRoute = async (c: DashboardContext) => {
  const tenant = c.get("tenant");
  if (tenant?.principal === "operator-granted") {
    const db = dashboardD1(c.env);
    if (!db || tenant.workspaceId === null) return await tenantNotFound(c);
    const rows = await listWorkspaceMembers(db, tenant.workspaceId);
    return c.json({
      viewer: { login: c.get("authUser")?.github_login ?? null, role: null },
      members: rows.map((row) => ({ github_login: row.github_login, role: row.role })),
    });
  }
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const statements = [
    listWorkspaceMembersStatement(member.db, member.scope.workspaceId),
    countUsageEventsSinceStatement(member.db, member.scope.workspaceId, monthStart),
    countPendingInvitesStatement(member.db, member.scope.workspaceId, now.toISOString()),
    ...(mode === "saas" ? [workspacePlanStatement(member.db, member.scope.workspaceId, now)] : []),
  ];
  const results = await runD1Batch(member.db, statements);
  const members = results[0]!.results as WorkspaceMemberRow[];
  const reviewAttemptsThisMonth = Number(
    ((results[1]!.results[0] as { n: number } | undefined)?.n) ?? 0,
  );
  const pendingInvites = Number(
    ((results[2]!.results[0] as { n: number } | undefined)?.n) ?? 0,
  );
  const plan = decodeWorkspacePlanRows(mode === "saas" ? results[3]!.results : [], mode);
  return c.json({
    viewer: { login: member.user.github_login, role: member.scope.role },
    workspace: {
      plan: { id: plan.id, name: plan.name },
      memberLimit: plan.includedMembers,
      reviewAttemptsThisMonth,
      pendingInvites,
    },
    members: members.map((row) => ({
      id: row.id,
      github_login: row.github_login,
      role: row.role,
      created_at: row.created_at,
    })),
  });
};

const inviteListRoute = async (c: DashboardContext) => {
  const gate = await requireAdmin(c);
  if (!gate.ok) return gate.response;
  const now = new Date().toISOString();
  const invites = await listPendingInvites(gate.db, gate.scope.workspaceId, now);
  return c.json({
    invites: invites.map((row) => ({
      id: row.id,
      github_login: row.github_login,
      role: row.role,
      created_at: row.created_at,
      expires_at: row.expires_at,
    })),
  });
};

const inviteCreateRoute = async (c: DashboardContext) => {
  const gate = await requireAdmin(c);
  if (!gate.ok) return gate.response;
  const form = await c.req.parseBody();
  const login = typeof form.login === "string" ? form.login.trim() : "";
  const role = typeof form.role === "string" ? form.role : "member";
  if (role !== "admin" && role !== "member") {
    return inviteMutationResponse(c, "Role must be admin or member.", 400);
  }
  if (login.length === 0) {
    return inviteMutationResponse(c, "Enter a GitHub login to invite.", 400);
  }
  if (!GITHUB_LOGIN_PATTERN.test(login)) {
    return inviteMutationResponse(
      c,
      `${login} is not a valid GitHub login — use 1–39 letters, digits, or hyphens.`,
      400,
    );
  }
  if (await isLoginRemoved(gate.db, login)) {
    return inviteMutationResponse(
      c,
      "invite.login_removed — this login was removed on this deployment; a deployment operator must clear the removal record before it can be invited.",
      409,
    );
  }
  const now = new Date();
  const members = await listWorkspaceMembers(gate.db, gate.scope.workspaceId);
  if (members.some((row) => row.github_login.toLowerCase() === login.toLowerCase())) {
    return inviteMutationResponse(c, "Already a member.", 409);
  }
  try {
    const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
    const seats = await countMembersAndPendingInvites(
      gate.db,
      gate.scope.workspaceId,
      now.toISOString(),
    );
    const verdict = await checkEntitlement({
      db: gate.db,
      mode,
      workspaceId: gate.scope.workspaceId,
      kind: "member-slot",
      seats,
    });
    if (!verdict.ok && verdict.refusal.kind === "member-slot") {
      throw new MemberCapError(MEMBER_CAP_REFUSAL(verdict.refusal.limit));
    }
    await createInvite(
      gate.db,
      {
        workspaceId: gate.scope.workspaceId,
        login,
        role,
        invitedBy: gate.user.id,
        now: now.toISOString(),
        expiresAt: new Date(now.getTime() + INVITE_TTL_MS).toISOString(),
      },
      mode,
    );
  } catch (err) {
    if (err instanceof MemberCapError) {
      return inviteMutationResponse(c, err.message, 409);
    }
    if (err instanceof InvitePendingExistsError) {
      return inviteMutationResponse(c, "invite.pending_exists", 409);
    }
    throw err;
  }
  return inviteMutationResponse(c, "ok", 200);
};

const inviteRevokeRoute = async (c: DashboardContext) => {
  const gate = await requireAdmin(c);
  if (!gate.ok) return gate.response;
  const revoked = await revokeInvite(gate.db, gate.scope.workspaceId, c.req.param("id") ?? "");
  if (!revoked) return inviteMutationResponse(c, "unknown invite", 404);
  return inviteMutationResponse(c, "ok", 200);
};

const inviteAcceptRoute = async (c: DashboardContext) => {
  const db = dashboardMutationDb(c);
  if (!db) return c.text("dashboard storage is not configured", 500);
  const tenant = c.get("tenant");
  if (!tenant || tenant.workspaceId === null) return await tenantNotFound(c);
  const user = c.get("authUser");
  if (!user) return await tenantNotFound(c);
  const inviteId = c.req.param("id") ?? "";
  const invite = await getInviteInWorkspace(db, tenant.workspaceId, inviteId);
  if (!invite) return await tenantNotFound(c);

  const now = new Date().toISOString();
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const wouldAccept =
    invite.status === "pending" &&
    invite.expires_at > now &&
    invite.github_login.toLowerCase() === user.github_login.toLowerCase();
  if (wouldAccept) {
    const verdict = await checkEntitlement({
      db,
      mode,
      workspaceId: tenant.workspaceId,
      kind: "free-workspace-slot",
      freeMembershipCount: () => countFreeMembershipsForLogin(db, user.github_login),
    });
    if (!verdict.ok) return inviteMutationResponse(c, INVITE_FREE_SLOT_REFUSAL, 409);
  }

  let outcome: AcceptInviteOutcome;
  try {
    outcome = await acceptInvite(db, inviteId, user.github_login, now, mode);
  } catch (err) {
    if (err instanceof FreeWorkspaceSlotError) {
      return inviteMutationResponse(c, err.message, 409);
    }
    throw err;
  }
  switch (outcome.kind) {
    case "accepted":
      return inviteMutationResponse(c, `ok ${outcome.role}`, 200);
    case "member_cap":
      return inviteMutationResponse(c, ACCEPT_MEMBER_CAP_REFUSAL(outcome.limit), 409);
    case "expired":
      return inviteMutationResponse(c, "invite.expired", 409);
    case "gone":
      return inviteMutationResponse(c, "invite is no longer pending", 410);
    case "not_found":
      return await tenantNotFound(c);
  }
};

const memberRemoveRoute = async (c: DashboardContext) => {
  const gate = await requireAdmin(c);
  if (!gate.ok) return gate.response;
  const form = await c.req.parseBody();
  const userId = typeof form.userId === "string" ? form.userId : "";
  const target = await getWorkspaceMember(gate.db, gate.scope.workspaceId, userId);
  if (!target) {
    return inviteMutationResponse(c, "unknown member", 404);
  }
  if (gate.scope.role === "owner" && target.role === "owner") {
    const owners = (await listWorkspaceMembers(gate.db, gate.scope.workspaceId)).filter(
      (row) => row.role === "owner",
    );
    if (owners.length <= 1) {
      return inviteMutationResponse(c, "Cannot remove the last owner.", 409);
    }
  }
  if (target.github_login.toLowerCase() === gate.user.github_login.toLowerCase()) {
    return inviteMutationResponse(c, "You cannot remove yourself.", 400);
  }
  if (gate.scope.role === "admin" && target.role !== "member") {
    return c.html(forbiddenPage(gate.session.login, requestLocale(c)), 403);
  }
  if (!(await deleteWorkspaceMember(gate.db, gate.scope.workspaceId, target.id))) {
    return inviteMutationResponse(c, "Cannot remove the last owner.", 409);
  }
  return inviteMutationResponse(c, "ok", 200);
};

const workspacePreferenceRoute = async (c: DashboardContext): Promise<Response> => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const sessionSecret = c.env.DASHBOARD_SESSION_SECRET;
  if (!sessionSecret) return c.text("dashboard OAuth is not configured", 500);
  const cookie = await createLastWorkspaceValue(
    member.session.login,
    member.scope.workspaceId,
    sessionSecret,
  );
  c.header("Set-Cookie", serializeCookie(LAST_WORKSPACE_COOKIE, cookie, LAST_WORKSPACE_MAX_AGE_SEC), {
    append: true,
  });
  return c.body(null, 204);
};

const workspaceDeleteRoute = async (c: DashboardContext) => {
  const gate = await requireAdmin(c);
  if (!gate.ok) return gate.response;
  if (gate.scope.role !== "owner") {
    return c.text("Only the workspace owner can delete it.", 403);
  }
  const outcome = await deleteWorkspace(
    gate.db,
    gate.scope.workspaceId,
    new Date().toISOString(),
    deploymentModeOf(c.env.DEPLOYMENT_MODE),
  );
  if (outcome === "official_workspace") {
    // The platform App is this workspace's stored default: retiring it would
    // leave every Free workspace without one. The operator designates another
    // workspace first (or clears the designation).
    return c.json({ error: "official_workspace" }, 409);
  }
  return c.json({ deleted: true, next: "/dashboard" }, 200);
};

const memberRoleRoute = async (c: DashboardContext) => {
  const gate = await requireAdmin(c);
  if (!gate.ok) return gate.response;
  const form = await c.req.parseBody();
  const userId = typeof form.userId === "string" ? form.userId : "";
  const role = typeof form.role === "string" ? form.role : "";
  if (role !== "owner" && role !== "admin" && role !== "member") {
    return inviteMutationResponse(c, "Role must be owner, admin or member.", 400);
  }
  const target = await getWorkspaceMember(gate.db, gate.scope.workspaceId, userId);
  if (!target) {
    return inviteMutationResponse(c, "unknown member", 404);
  }
  if (gate.scope.role === "admin") {
    return c.html(forbiddenPage(gate.session.login, requestLocale(c)), 403);
  }
  if (target.role === role) return inviteMutationResponse(c, "ok", 200);
  if (target.github_login.toLowerCase() === gate.user.github_login.toLowerCase()) {
    const owners = (await listWorkspaceMembers(gate.db, gate.scope.workspaceId)).filter(
      (row) => row.role === "owner",
    );
    if (owners.length <= 1) {
      return inviteMutationResponse(c, "You cannot demote yourself while you are the only owner.", 409);
    }
  }
  if (!(await updateWorkspaceMemberRole(gate.db, gate.scope.workspaceId, target.id, role))) {
    return inviteMutationResponse(c, "Cannot demote the last owner.", 409);
  }
  return inviteMutationResponse(c, "ok", 200);
};


const onlyOwnGrant = <T extends { operator_login: string }>(rows: T[], login: string): T[] =>
  rows.filter((row) => row.operator_login.toLowerCase() === login.toLowerCase());

const supportWorkspaceRoute = async (c: DashboardContext) => {
  const tenant = c.get("tenant");
  const db = dashboardD1(c.env);
  if (!tenant || tenant.workspaceId === null || !db) return await tenantNotFound(c);
  if (tenant.principal !== "operator-granted") {
    return tenant.principal === "member"
      ? c.json({ error: "forbidden" }, 403)
      : await tenantNotFound(c);
  }
  const workspace = tenant.workspaceRow;
  const login = c.get("authUser")?.github_login;
  if (!workspace || login === undefined) return await tenantNotFound(c);
  const now = new Date().toISOString();
  const [members, all] = await Promise.all([
    listWorkspaceMembers(db, workspace.id),
    listActiveSupportGrants(db, workspace.id, now),
  ]);
  const grants = onlyOwnGrant(all, login);
  return c.json({
    workspace: {
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      created_at: workspace.created_at,
    },
    members: members.map((row) => ({ github_login: row.github_login, role: row.role })),
    grants: grants.map((row) => ({
      operator_login: row.operator_login,
      reason: row.reason,
      expires_at: row.expires_at,
    })),
  });
};

const supportGrantsRoute = async (c: DashboardContext) => {
  const tenant = c.get("tenant");
  const db = dashboardD1(c.env);
  if (!tenant || !db) return await tenantNotFound(c);
  let workspaceId: string | null;
  let ownLogin: string | null = null;
  if (tenant.principal === "operator-granted") {
    workspaceId = tenant.workspaceId;
    ownLogin = c.get("authUser")?.github_login ?? null;
  } else {
    const member = await requireMember(c);
    if (!member.ok) return member.response;
    workspaceId = member.scope.workspaceId;
  }
  if (workspaceId === null) return c.json({ error: "not_found" }, 404);
  const live = await listActiveSupportGrants(db, workspaceId, new Date().toISOString());
  const grants = ownLogin === null ? live : onlyOwnGrant(live, ownLogin);
  return c.json({
    grants: grants.map((row) => ({
      operator_login: row.operator_login,
      reason: row.reason,
      expires_at: row.expires_at,
    })),
  });
};

const AUDIT_DEFAULT_LIMIT = 50;
const AUDIT_MAX_LIMIT = 200;

const auditListRoute = async (c: DashboardContext) => {
  const gate = await requireAdmin(c);
  if (!gate.ok) return gate.response;
  const raw = c.req.query("limit");
  let limit = AUDIT_DEFAULT_LIMIT;
  if (raw !== undefined) {
    if (!/^\d+$/.test(raw)) return c.json({ error: "limit must be a positive integer" }, 400);
    limit = Math.min(Number(raw), AUDIT_MAX_LIMIT);
  }
  const readDb = sessionForRead(gate.db, readD1Bookmark(c));
  const events = await listAuditEvents(readDb, gate.scope.workspaceId, limit);
  return c.json({
    events: events.map((row) => ({
      actor_login: row.actor_login,
      action: row.action,
      created_at: row.created_at,
    })),
  });
};

const workspaceNameRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (member.scope.role !== "owner") {
    return wantsHtml(c.req.header("Accept") ?? null)
      ? c.html(forbiddenPage(member.session.login, requestLocale(c)), 403)
      : c.json({ error: "forbidden" }, 403);
  }
  let name = "";
  try {
    const body = (await c.req.json()) as { name?: unknown };
    name = typeof body.name === "string" ? body.name.trim() : "";
  } catch {
  }
  if (name.length === 0) {
    return c.json({ key: "workspace.nameRequired", message: t("en", "workspace.nameRequired") }, 400);
  }
  if (name.length > WORKSPACE_NAME_MAX_LENGTH) {
    return c.json(
      {
        key: "workspace.nameTooLong",
        params: { max: WORKSPACE_NAME_MAX_LENGTH },
        message: t("en", "workspace.nameTooLong", { max: WORKSPACE_NAME_MAX_LENGTH }),
      },
      400,
    );
  }
  const row = await setWorkspaceName(member.db, member.scope.workspaceId, name);
  if (row === null) return await tenantNotFound(c);
  return c.json({ name: row.name });
};

const botPrPolicyReadRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) {
    return c.json({ error: "forbidden" }, 403);
  }
  const policy = await readWorkspaceBotPrPolicy(member.db, member.scope.workspaceId);
  return c.json(policy);
};

const botPrPolicyWriteRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) {
    return c.json({ error: "forbidden" }, 403);
  }
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const parsed = parseBotPrPolicyInput(raw);
  if (!parsed.ok) {
    return c.json({ error: parsed.error }, 400);
  }
  const updated = await setWorkspaceBotPrPolicy(member.db, member.scope.workspaceId, parsed.policy);
  if (!updated) return await tenantNotFound(c);
  return c.json(parsed.policy);
};

const reviewRulesReadRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) {
    return c.json({ error: "forbidden" }, 403);
  }
  const rules = await readWorkspaceReviewRules(member.db, member.scope.workspaceId);
  return c.json(rules);
};

const reviewRulesWriteRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) {
    return c.json({ error: "forbidden" }, 403);
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const result = await setWorkspaceReviewRules(member.db, member.scope.workspaceId, body, {
    updatedBy: member.session.login,
    now: new Date().toISOString(),
  });
  if (result.kind === "invalid") return c.json({ error: result.error }, 400);
  if (result.kind === "not_found") return await tenantNotFound(c);
  return c.json(result.rules);
};

const targetReviewRulesReadRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) {
    return c.json({ error: "forbidden" }, 403);
  }
  const state = await readTargetReviewRules(
    member.db,
    member.scope.workspaceId,
    c.req.param("targetId") ?? "",
  );
  if (state === null) return c.json({ error: "unknown target" }, 404);
  return c.json(state);
};

const targetReviewRulesWriteRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) {
    return c.json({ error: "forbidden" }, 403);
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const result = await setTargetReviewRules(
    member.db,
    member.scope.workspaceId,
    c.req.param("targetId") ?? "",
    body,
    { updatedBy: member.session.login, now: new Date().toISOString() },
  );
  if (result.kind === "invalid") return c.json({ error: result.error }, 400);
  if (result.kind === "not_found") return c.json({ error: "unknown target" }, 404);
  return c.json(result.state);
};

const MCP_TOKEN_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MCP_TOKEN_LABEL_MAX_LENGTH = 64;

const mcpTokenListRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) {
    return c.json({ error: "forbidden" }, 403);
  }
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const plan = await resolveWorkspacePlan(member.db, member.scope.workspaceId, mode, {
    includeAppCaps: false,
  });
  const tokens = await listWorkspaceMcpTokens(member.db, member.scope.workspaceId);
  return c.json({ tokens, mcp_allowed: isMcpAllowedForPlan(plan.id, mode), plan_id: plan.id });
};

const mcpTokenCreateRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) {
    return c.json({ error: "forbidden" }, 403);
  }
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const plan = await resolveWorkspacePlan(member.db, member.scope.workspaceId, mode, {
    includeAppCaps: false,
  });
  if (!isMcpAllowedForPlan(plan.id, mode)) {
    return c.json({ error: "mcp_requires_pro" }, 403);
  }
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }
  const label =
    typeof raw === "object" && raw !== null && "label" in raw && typeof raw.label === "string"
      ? raw.label.trim()
      : "";
  if (label.length === 0 || label.length > MCP_TOKEN_LABEL_MAX_LENGTH) {
    return c.json({ error: "invalid_label" }, 400);
  }
  let scopes: string[] | undefined;
  if (typeof raw === "object" && raw !== null && "scopes" in raw && raw.scopes !== undefined) {
    const rawScopes = raw.scopes;
    if (
      !Array.isArray(rawScopes) ||
      rawScopes.length === 0 ||
      !rawScopes.every((scope) => scope === "mcp:read" || scope === "mcp:write") ||
      new Set(rawScopes).size !== rawScopes.length
    ) {
      return c.json({ error: "invalid_scopes" }, 400);
    }
    scopes = rawScopes as string[];
  }
  const outcome = await mintWorkspaceMcpToken(member.db, {
    workspaceId: member.scope.workspaceId,
    label,
    createdBy: member.user.github_login,
    now: new Date().toISOString(),
    masterKey: c.env.DASHBOARD_ENCRYPTION_KEY,
    ...(scopes === undefined ? {} : { scopes }),
  });
  if (outcome.kind === "limit_reached") {
    return c.json({ error: "mcp_token_limit_reached" }, 409);
  }
  if (outcome.kind === "unconfigured") {
    return c.json({ error: "mcp_unconfigured" }, 503);
  }
  return c.json({ token: outcome.token, secret: outcome.secret }, 201);
};

const mcpTokenRevokeRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) {
    return c.json({ error: "forbidden" }, 403);
  }
  const id = c.req.param("id") ?? "";
  if (!MCP_TOKEN_ID_PATTERN.test(id)) {
    return c.json({ error: "invalid_token_id" }, 400);
  }
  const outcome = await revokeWorkspaceMcpToken(member.db, {
    workspaceId: member.scope.workspaceId,
    id,
    revokedBy: member.user.github_login,
    now: new Date().toISOString(),
  });
  if (outcome.kind === "not_found") {
    return c.json({ error: "mcp_token_not_found" }, 404);
  }
  return c.json({ token: outcome.token });
};

const reviewUsageReadRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const { db, scope } = member;
  const readDb = sessionForRead(db, readD1Bookmark(c));
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const now = new Date();
  const window = reviewUsageMonth(now);
  // Only the usage aggregates ride the caller's replica bookmark. The plan,
  // the shared-bot designation, and the quota profile/ceiling are LIVE
  // configuration: a replica may still answer the previous plan.
  const emptyBreakdown: ReviewUsageBreakdown = { sharedCreditsMicros: 0, ownCreditsMicros: 0 };
  const [rows, plan, sharedBots, usageBreakdown] = await Promise.all([
    readReviewUsage(readDb, window, scope.workspaceId),
    resolveWorkspacePlan(db, scope.workspaceId, mode, { includeAppCaps: false }),
    createReviewBotsStore(db).listSharedBots(scope.workspaceId),
    mode === "saas"
      ? readReviewUsageBreakdown(readDb, window, scope.workspaceId)
      : Promise.resolve(emptyBreakdown),
  ]);
  const row = rows[0];
  if (!row) return await tenantNotFound(c);
  const [quota, reviewEstimates] = await Promise.all([
    mode === "saas" ? readWorkspaceQuota(db, scope.workspaceId, plan.id, now) : Promise.resolve(null),
    readReviewEstimateBasis(db, scope.workspaceId, plan.id, mode, now).then(reviewEstimatesFor),
  ]);
  const eligibility = await resolveSharedBotEligibilityForPlan(db, scope.workspaceId, plan, mode, now);
  return c.json({
    month: window.month,
    sharedReviews: row.sharedReviews,
    ownReviews: row.ownReviews,
    sharedBot: eligibility.allowed ? sharedBotAvailability(plan, sharedBots.length > 0) : "not-in-plan",
    shared_bot_eligibility: eligibility,
    plan: { id: plan.id, name: plan.name },
    usageBreakdown,
    quota,
    review_estimates: reviewEstimates,
  });
};

const rerunBadgeReadRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) {
    return c.json({ error: "forbidden" }, 403);
  }
  return c.json(await readWorkspaceRerunBadgeSettings(member.db, member.scope.workspaceId));
};

const rerunBadgeWriteRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) {
    return c.json({ error: "forbidden" }, 403);
  }
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const suppress =
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    "suppressPublicRepoBadge" in raw
      ? raw.suppressPublicRepoBadge
      : undefined;
  if (typeof suppress !== "boolean") {
    return c.json({ error: "suppressPublicRepoBadge must be a boolean" }, 400);
  }
  const saved = await setWorkspaceRerunBadgeSettings(member.db, {
    workspaceId: member.scope.workspaceId,
    suppressPublicRepoBadge: suppress,
    updatedBy: member.session.login,
    updatedAt: new Date().toISOString(),
  });
  if (saved === null) return await tenantNotFound(c);
  return c.json(saved);
};

/** Whether the signed-in viewer may still rerun through the GitHub comment trigger. */
function canUseCommentTrigger(
  viewerLogin: string,
  authorLogin: string | null,
  repoOwner: string,
): boolean {
  const viewer = viewerLogin.toLowerCase();
  if (authorLogin !== null && authorLogin.trim() !== "" && authorLogin.toLowerCase() === viewer) {
    return true;
  }
  const owner = repoOwner.trim().toLowerCase();
  return owner !== "" && owner === viewer;
}

async function handleRerunRequest(
  c: DashboardContext,
  targetIdParam: string | null,
): Promise<Response> {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const number = pullRequestNumberOf(c);
  if (number === null) return c.json({ error: "unknown pull request" }, 404);
  const owner = c.req.param("owner") ?? "";
  const repo = c.req.param("repo") ?? "";
  const workspaceId = member.scope.workspaceId;
  const ledger = await rerunLedgerRow(member.db, workspaceId, targetIdParam, owner, repo, number);

  if (!canManageApp(member.scope)) {
    const authorLogin =
      ledger !== null && ledger !== "ambiguous" ? ledger.authorLogin : null;
    return c.json(
      {
        error: "forbidden",
        can_use_comment_trigger: canUseCommentTrigger(member.session.login, authorLogin, owner),
      },
      403,
    );
  }

  const targets = createTargetsStore(member.db);
  let target: ReviewTargetRow | null = null;
  if (targetIdParam !== null) {
    target = await targets.getInWorkspace(workspaceId, targetIdParam);
    if (target === null) return c.json({ error: "unknown target" }, 404);
  }
  if (ledger === null || ledger === "ambiguous") {
    return c.json({ error: "unknown pull request" }, 404);
  }
  if (target === null) {
    target = await targets.getInWorkspace(workspaceId, ledger.targetId);
    if (target === null) return c.json({ error: "unknown target" }, 404);
  }

  const prepared = await prepareManualRerun({
    db: member.db,
    workspaceId,
    target,
    owner,
    headSha: ledger.headSha,
    deploymentMode: c.env.DEPLOYMENT_MODE,
  });
  if (!prepared.ok) {
    switch (prepared.reason) {
      case "no_head":
        return c.json({ error: "no_head" }, 409);
      case "no_app":
        return c.json({ error: "unknown app" }, 404);
      case "no_installation":
        return c.json({ error: "no_installation" }, 409);
      case "maintenance":
        return maintenanceResponse(c, await getMaintenanceMode(member.db));
      default:
        return c.json({ status: "refused", reason: prepared.reason }, 409);
    }
  }

  let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  try {
    const ctx = c.executionCtx;
    waitUntil = (promise) => ctx.waitUntil(promise);
  } catch {
    waitUntil = undefined;
  }
  const outcome = await dispatchManualRerun({
    db: member.db,
    prepared: prepared.prepared,
    owner,
    repo,
    prNumber: number,
    env: {
      IDEMPOTENCY_KV: c.env.IDEMPOTENCY_KV,
      REVIEW_QUEUE: c.env.REVIEW_QUEUE,
      PR_COORDINATOR: c.env.PR_COORDINATOR,
    },
    waitUntil,
    requestedBy: member.session.login,
  });
  if (outcome.kind === "enqueued") {
    return c.json(
      {
        status: "starting",
        rerun_request_id: outcome.rerunRequestId,
        head_sha: prepared.prepared.headSha,
      },
      202,
    );
  }
  if (outcome.kind === "already_running") {
    return c.json({ status: "already_running" }, 409);
  }
  if (outcome.kind === "skipped") {
    return c.json(
      {
        status: "refused",
        reason: outcome.refusal !== null ? deliveryRefusalReason(outcome.refusal) : "duplicate",
      },
      409,
    );
  }
  return c.json({ status: "retry" }, 503);
}

const targetRerunRoute = async (c: DashboardContext) =>
  handleRerunRequest(c, c.req.param("targetId") ?? null);
const workspaceRerunRoute = async (c: DashboardContext) => handleRerunRequest(c, null);


/**
 * Route-local member gate shared by every workspace App route. Exported so a
 * test can drive the gate on a mount without the session guard (the only
 * caller shape that takes the fallback read below).
 */
export async function requireMember(c: DashboardContext): Promise<
  | {
      ok: true;
      session: SessionPayload;
      db: DashboardDb;
      user: DashboardUserRow;
      scope: WorkspaceScope;
    }
  | { ok: false; response: Response }
> {
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return { ok: false, response: c.text("dashboard OAuth is not configured", 500) };
  const session =
    c.get("authSession") ?? (await readSessionValue(getCookie(c, SESSION_COOKIE), secrets.sessionSecret));
  if (!session) return { ok: false, response: c.redirect("/dashboard/login", 302) };
  const db = dashboardMutationDb(c);
  if (!db) return { ok: false, response: c.text("dashboard storage is not configured", 500) };
  const user = c.get("authUser") ?? (await getUserByLogin(db, session.login));
  if (!user) return { ok: false, response: c.html(forbiddenPage(session.login, requestLocale(c)), 403) };
  const tenant = c.get("tenant");
  const scope = c.get("workspaceScope") ?? null;
  if (!tenant || scope === null || tenant.principal !== "member") {
    return { ok: false, response: await tenantNotFound(c) };
  }
  return { ok: true, session, db, user, scope };
}

export function canManageRole(role: WorkspaceRole | null): boolean {
  return role === "owner" || role === "admin";
}

function canManageApp(scope: WorkspaceScope): boolean {
  return canManageRole(scope.role);
}

function canWriteBotScope(
  // `workspace_id` is NULL for an install-only App: this workspace neither
  // owns nor maps it.
  app: Pick<GithubAppRow, "scope"> & { workspace_id?: string | null },
  scope: WorkspaceScope,
): boolean {
  return app.workspace_id === scope.workspaceId;
}

async function resolveScopedApp(
  apps: ReturnType<typeof createReviewBotsStore>,
  appIdParam: string,
  scope: WorkspaceScope,
): Promise<GithubAppRow | null> {
  const githubAppId = parseGithubAppId(appIdParam);
  if (githubAppId === null) return null;
  return apps.getScopedAppByGithubId(githubAppId, scope.workspaceId);
}

async function liveTargetsForBot(
  db: DashboardD1,
  workspaceId: string,
  botId: string,
): Promise<ReviewTargetRow[]> {
  return (await createTargetsStore(db).listLiveByBot(botId)).filter(
    (target) => target.workspace_id === workspaceId,
  );
}

function appDisplayName(
  app: {
    name?: string | null;
    github_name: string | null;
    github_slug: string | null;
    github_app_id: number | null;
  },
): string {
  return (
    app.github_name ??
    app.github_slug ??
    app.name ??
    (app.github_app_id === null ? "the app" : String(app.github_app_id))
  );
}

type BlockedReason = "bot_not_shared";

function blockedReasonFor(
  app: Pick<GithubAppRow, "scope" | "workspace_id">,
  targetWorkspaceId: string,
): BlockedReason | null {
  return app.scope === "owned" && app.workspace_id !== targetWorkspaceId
    ? "bot_not_shared"
    : null;
}

function servedChainProduct(factors: readonly number[]): number | null {
  for (const factor of factors) {
    if (!Number.isFinite(factor) || factor <= 0) return null;
  }
  let mantissa = 1;
  let exponent = 0;
  for (const factor of [...factors].sort((a, b) => a - b)) {
    let scaled = factor;
    while (scaled >= 2) {
      scaled /= 2;
      exponent += 1;
    }
    while (scaled < 1) {
      scaled *= 2;
      exponent -= 1;
    }
    mantissa *= scaled;
    while (mantissa >= 2) {
      mantissa /= 2;
      exponent += 1;
    }
  }
  const whole = Math.trunc(exponent / 2);
  const product = mantissa * 2 ** whole * 2 ** (exponent - whole);
  return Number.isFinite(product) && product > 0 ? product : null;
}

export type AppInstallationProjection = {
  state: "not_installed" | "pending" | "installed";
  next_step: "github" | "bots" | null;
  confirmed: boolean;
  ready_bot_count: number;
};

function installationProjection(
  facts: AppInstallationSetupFacts | undefined,
  readiness: ReadonlyMap<string, BotSetupReadiness>,
): AppInstallationProjection {
  const ids = facts?.botIds ?? [];
  const confirmed = facts?.botSelectionConfirmedAt != null;
  const ready_bot_count = ids.filter((id) => readiness.get(id)?.ready === true).length;
  if (!facts?.connected) {
    return { state: "not_installed", next_step: "github", confirmed, ready_bot_count };
  }
  const installed = confirmed && ids.length > 0 && ready_bot_count === ids.length;
  return { state: installed ? "installed" : "pending", next_step: installed ? null : "bots",
    confirmed, ready_bot_count };
}

type AvailableAppIdentity = { id: string; github_app_id: number; name: string; slug: string | null;
  avatar_url: string | null; description: string | null; owner_workspace_name: string | null; owned: boolean };

function availableAppIdentities(
  scope: WorkspaceScope,
  rows: readonly (Omit<GithubAppRow, "workspace_id"> & { workspace_id?: string | null })[],
  shared: readonly SharedAppCardRow[],
  facts: ReadonlyMap<string, AppInstallationSetupFacts>,
  resolved: ResolvedDefaultApp,
): AvailableAppIdentity[] {
  const identities = new Map<string, AvailableAppIdentity>();
  for (const app of shared) {
    if (!facts.has(app.id)) continue;
    identities.set(app.id, { id: app.id, github_app_id: app.github_app_id, name: app.name,
      slug: app.github_slug, avatar_url: app.github_avatar_url, description: app.github_description,
      owner_workspace_name: app.owner_workspace_name, owned: app.owner_workspace_id === scope.workspaceId });
  }
  for (const app of rows) {
    identities.set(app.id, { id: app.id, github_app_id: app.github_app_id, name: appDisplayName(app),
      slug: app.github_slug, avatar_url: app.github_avatar_url, description: app.github_description,
      owner_workspace_name: identities.get(app.id)?.owner_workspace_name ?? null,
      owned: app.workspace_id === scope.workspaceId });
  }
  const platform = resolved.platform?.app;
  if (platform && !identities.has(platform.id)) {
    identities.set(platform.id, { id: platform.id, github_app_id: platform.githubAppId, name: platform.name,
      slug: platform.slug, avatar_url: null, description: null, owner_workspace_name: null, owned: false });
  }
  return [...identities.values()];
}

function availableAppProjection(
  app: AvailableAppIdentity,
  facts: AppInstallationSetupFacts | undefined,
  readiness: ReadonlyMap<string, BotSetupReadiness>,
  platformId: string | undefined,
) {
  return {
    ...app,
    is_platform: app.id === platformId,
    installation: installationProjection(facts, readiness),
  };
}

const appInstallationSetupRoute = async (c: DashboardContext): Promise<Response> => {
  c.header("Cache-Control", "private, no-store");
  try {
    const member = await requireMember(c);
    if (!member.ok) return member.response;
    const githubId = parseGithubAppId(c.req.param("appId") ?? "");
    if (githubId === null) return installationError(c, "appUnavailable", 404);
    const store = createReviewBotsStore(member.db);
    const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
    const [scoped, shared, facts, resolved, plan] = await Promise.all([
      store.getScopedAppByGithubId(githubId, member.scope.workspaceId),
      store.listSharedApps(member.scope.workspaceId),
      store.readInstallationSetupFacts(member.scope.workspaceId),
      resolveDefaultApp(member.db, member.scope.workspaceId, mode),
      resolveWorkspacePlan(member.db, member.scope.workspaceId, mode, { includeAppCaps: false }),
    ]);
    const identity = availableAppIdentities(member.scope, scoped ? [scoped] : [], shared, facts, resolved)
      .find((app) => app.github_app_id === githubId && facts.has(app.id));
    if (!identity) return installationError(c, "appUnavailable", 404);
    const appFacts = facts.get(identity.id)!;
    // The two credential-derived entries the flow offers when this App has no
    // workspace attachment yet: the App-user `connect` start (credentials
    // complete) and the retained secret-less org-admin bind.
    const credentialApp = scoped ?? (await store.getBindableAppByGithubId(githubId));
    const connectAvailable =
      credentialApp !== null && credentialApp.client_secret_enc !== null && credentialApp.client_id !== null;
    // A secret-less App keeps the installation-wide bind: the owner through
    // its owned row, a consumer through the SHARED binding. A private App this
    // workspace merely relates to gets neither entry (the route would 404).
    const legacyBindAvailable =
      credentialApp !== null &&
      credentialApp.client_secret_enc === null &&
      (identity.owned === true || credentialApp.scope === "shared");
    const now = new Date();
    const [eligibility, usableBots, estimateBasis] = await Promise.all([
      resolveSharedBotEligibilityForPlan(member.db, member.scope.workspaceId, plan, mode, now),
      store.listUsableBots(member.scope.workspaceId),
      readReviewEstimateBasis(member.db, member.scope.workspaceId, plan.id, mode, now),
    ]);
    const choices = usableBots;
    const readiness = await readBotSetupReadiness(member.db, member.scope.workspaceId,
      [...new Set([...appFacts.botIds, ...choices.map((bot) => bot.id)])]);
    const app = availableAppProjection(identity, appFacts, readiness, resolved.platform?.app.id);
    const manages = canManageApp(member.scope);
    const toChoice = (bot: (typeof usableBots)[number]) => ({
      id: bot.id, name: bot.name, description: bot.description,
      owned: bot.workspace_id === member.scope.workspaceId,
      eligible: bot.workspace_id === member.scope.workspaceId || eligibility.allowed,
      can_manage: manages && bot.workspace_id === member.scope.workspaceId && bot.archived_at === null,
      readiness: readiness.get(bot.id)!,
      multiplier: bot.multiplier,
    });
    return c.json({
      app,
      can_manage: manages,
      shared_bot_allowed: eligibility.allowed,
      shared_bot_eligibility: eligibility,
      connect_available: connectAvailable,
      legacy_bind_available: legacyBindAvailable,
      selected_bot_ids: appFacts.botIds,
      review_estimates: reviewEstimatesFor(estimateBasis),
      spendable_credit_micros: spendableCreditMicrosFor(estimateBasis),
      bots: choices.map(toChoice),
      retained_bots: [],
    });
  } catch {
    return installationError(c, "readFailed", 503);
  }
};

class AppListInstallationReadError extends Error {}

const appListRoute = async (c: DashboardContext) => {
  const gate = await requireMember(c);
  if (!gate.ok) return gate.response;
  c.header("Cache-Control", "private, no-store");
  try {
    return await appListResponse(c, gate);
  } catch (error) {
    if (error instanceof AppListInstallationReadError) return installationError(c, "readFailed", 503);
    return c.json({ key: "apps.loadFailed", message: t("en", "apps.loadFailed") }, 503);
  }
};

async function appListResponse(
  c: DashboardContext,
  gate: Extract<Awaited<ReturnType<typeof requireMember>>, { ok: true }>,
) {
  const workspaceId = gate.scope.workspaceId;
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const now = new Date();
  const month = quotaMonth(now);
  const apps = createReviewBotsStore(gate.db);
  const targetsStore = createTargetsStore(gate.db);

  let wave1: Array<{ results: unknown[] }>;
  try {
    const wave1Statements = [
      targetsStore.listLiveStatement(workspaceId),
      workspaceReviewDefaultsAndDefaultAppStatement(gate.db, workspaceId),
      apps.listWorkspaceAppsStatement(workspaceId),
      gate.db
        .prepare(
          `SELECT bot_id, COALESCE(SUM(rp), 0) AS total FROM usage_events
            WHERE workspace_id = ?1 AND occurred_at >= ?2 AND occurred_at < ?3 AND bot_id IS NOT NULL
            GROUP BY bot_id`,
        )
        .bind(workspaceId, month.startIso, month.endIso),
      apps.listInstallChainBotsStatement(workspaceId),
      apps.listBoundInstallationsByWorkspaceStatement(workspaceId),
      apps.listSharedAppsStatement(workspaceId),
      ...apps.installationSetupFactsStatements(workspaceId),
      apps.listSharedBotsStatement(workspaceId),
      officialWorkspaceIdStatement(gate.db),
      apps.platformAppStatement(),
      workspaceQuotaProfileWithPlansStatement(gate.db, workspaceId, month.month, now.toISOString()),
      ...(mode === "saas" ? [workspacePlanStatement(gate.db, workspaceId, now)] : []),
    ];
    wave1 = await runD1Batch(gate.db, wave1Statements);
  } catch (error) {
    // The mixed list read cannot name the failing statement; re-read the installation projection alone to choose its copy.
    try {
      await runD1Batch(gate.db, apps.installationSetupFactsStatements(workspaceId));
    } catch {
      throw new AppListInstallationReadError("installation projection read failed");
    }
    throw error;
  }

  const targetByBot = new Map(
    (wave1[0]!.results as ReviewTargetRow[]).map((target) => [target.app_id, target]),
  );
  const wsDefaultsRow = (wave1[1]!.results[0] as (WorkspaceDefaultsColumns & {
    default_app_id: string | null;
  }) | undefined) ?? null;
  const defaults = parseWorkspaceDefaults(wsDefaultsRow);
  const storedDefaultAppId = wsDefaultsRow?.default_app_id ?? null;

  const workspaceApps = wave1[2]!.results as WorkspaceAppRow[];
  const installedIds = new Set(
    workspaceApps.filter((app) => app.installed === 1).map((app) => app.id),
  );
  const spend = new Map(
    (wave1[3]!.results as Array<{ bot_id: string; total: number }>).map((row) => [
      row.bot_id,
      Number(row.total),
    ]),
  );
  const chains = apps.decodeInstallChainBots(workspaceId, wave1[4]!.results);
  const boundInstallations = apps.decodeBoundInstallationsByWorkspace(wave1[5]!.results);
  const sharedApps = wave1[6]!.results as SharedAppCardRow[];
  const setupFacts = apps.decodeInstallationSetupFacts(
    wave1.slice(7, 9).map((r) => ({ results: r.results, meta: { changes: 0, last_row_id: 0 } })),
  );
  const sharedBots = wave1[9]!.results as SharedBotRow[];
  const officialWorkspaceId =
    ((wave1[10]!.results[0] as { id: string } | undefined)?.id) ?? null;
  const platformRow = (wave1[11]!.results[0] as GithubAppRow | undefined) ?? null;
  const decodedQuota = decodeWorkspaceQuotaProfileWithPlans(
    wave1[12]!.results as Parameters<typeof decodeWorkspaceQuotaProfileWithPlans>[0],
  );
  const plan = decodeWorkspacePlanRows(mode === "saas" ? wave1[13]!.results : [], mode);

  const rpPerCredit = decodedQuota?.profile.rpPerCredit ?? null;
  if (rpPerCredit === null) {
    logSettingsFailure(
      "api_quota_profile_list",
      workspaceId,
      new Error("quota_profiles is empty; apply migration 0063_quota_profiles.sql"),
    );
  }
  let quota: PlanMonthlyRpResult;
  if (mode !== "saas" || plan.id === UNLIMITED_PLAN_ID) {
    quota = { kind: "unlimited", rpPerCredit };
  } else if (decodedQuota === null || !Object.hasOwn(decodedQuota.monthlyRpByPlan, plan.id)) {
    quota = { kind: "unknown", rpPerCredit };
  } else {
    const monthlyRp = decodedQuota.monthlyRpByPlan[plan.id]!;
    quota =
      monthlyRp === null
        ? { kind: "unlimited", rpPerCredit }
        : { kind: "ceiling", rp: monthlyRp, rpPerCredit };
  }

  const visibleAsc = [...workspaceApps].sort((a, b) =>
    a.created_at < b.created_at
      ? -1
      : a.created_at > b.created_at
        ? 1
        : a.id < b.id
          ? -1
          : a.id > b.id
            ? 1
            : 0,
  );
  const defaultApp: ResolvedDefaultApp = {
    plan,
    app: isFreeTierPlan(plan.id)
      ? platformRow
      : (visibleAsc.find((candidate) => candidate.id === storedDefaultAppId) ?? visibleAsc[0] ?? null),
    platform:
      platformRow === null
        ? null
        : {
            app: {
              id: platformRow.id,
              githubAppId: platformRow.github_app_id,
              slug: platformRow.github_slug,
              name: platformRow.name,
            },
            visible: visibleAsc.some((app) => app.id === platformRow.id),
          },
  };

  const ownedAppIds = workspaceApps
    .filter((app) => canWriteBotScope(app, gate.scope))
    .map((app) => app.id);
  const consumedAppIds = workspaceApps
    .filter((app) => !canWriteBotScope(app, gate.scope))
    .map((app) => app.id);
  const botIds = [...new Set([...setupFacts.values()].flatMap((value) => value.botIds))];

  const connectAvailableById = new Map<string, boolean>();
  for (const app of workspaceApps) {
    connectAvailableById.set(app.id, app.client_secret_enc !== null && app.client_id !== null);
  }
  if (platformRow !== null) {
    connectAvailableById.set(
      platformRow.id,
      platformRow.client_secret_enc !== null && platformRow.client_id !== null,
    );
  }
  const availableIdentities = availableAppIdentities(
    gate.scope,
    workspaceApps,
    sharedApps,
    setupFacts,
    defaultApp,
  );
  const missingConnectIds = availableIdentities
    .map((app) => app.id)
    .filter((id) => !connectAvailableById.has(id));
  const connectStmts =
    missingConnectIds.length === 0
      ? []
      : [
          gate.db
            .prepare(
              `SELECT id, (client_secret_enc IS NOT NULL AND client_id IS NOT NULL) AS connect_available
                 FROM github_apps
                WHERE deleted_at IS NULL AND scope = 'shared' AND id IN (SELECT value FROM json_each(?1))`,
            )
            .bind(JSON.stringify(missingConnectIds)),
        ];

  const summariesPlan = apps.deliverySummariesPairPlan(ownedAppIds, consumedAppIds, workspaceId);
  let readinessStmts: AppConfigStatement[];
  try {
    readinessStmts = botSetupReadinessStatements(gate.db, workspaceId, botIds);
  } catch {
    throw new AppListInstallationReadError("installation readiness read failed");
  }
  const wave2Statements = [...summariesPlan.statements, ...readinessStmts, ...connectStmts];
  let wave2: Array<{ results: unknown[] }>;
  try {
    wave2 =
      wave2Statements.length === 0
        ? []
        : await runD1Batch(gate.db, wave2Statements);
  } catch (error) {
    if (readinessStmts.length > 0) {
      try {
        await runD1Batch(gate.db, readinessStmts);
      } catch {
        throw new AppListInstallationReadError("installation readiness read failed");
      }
    }
    throw error;
  }
  const summaries =
    summariesPlan.statements.length === 0
      ? {}
      : summariesPlan.decode(wave2.slice(0, summariesPlan.statements.length));
  const readiness =
    readinessStmts.length === 0
      ? new Map<string, BotSetupReadiness>()
      : decodeBotSetupReadiness(workspaceId, botIds, wave2.slice(summariesPlan.statements.length, summariesPlan.statements.length + readinessStmts.length));
  if (connectStmts.length > 0) {
    const connectRows = wave2[summariesPlan.statements.length + readinessStmts.length]!.results as Array<{
      id: string;
      connect_available: number;
    }>;
    for (const row of connectRows) {
      connectAvailableById.set(row.id, row.connect_available === 1);
    }
  }

  const rows = workspaceApps.map((app) => ({ ...app, health: summaries[app.id]! }));
  const chainProducts = new Map<string, number | null>();
  for (const app of rows) {
    const chain = chains.get(app.id) ?? [];
    if (chain.length === 0) continue;
    chainProducts.set(
      app.id,
      servedChainProduct(
        chain
          .filter((bot) => bot.available && !bot.archived)
          .map((bot) => bot.multiplier),
      ),
    );
  }
  const availableApps = availableIdentities
    .map((app) => ({
      ...availableAppProjection(app, setupFacts.get(app.id), readiness, defaultApp.platform?.app.id),
      connect_available: connectAvailableById.get(app.id) ?? false,
    }))
    .sort(
      (a, b) =>
        Number(b.is_platform) - Number(a.is_platform) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );
  const officialWorkspace = officialWorkspaceId !== null && officialWorkspaceId === workspaceId;
  return c.json({
    viewer: { login: gate.user.github_login, role: gate.scope.role },
    ...(quota.rpPerCredit === null ? {} : { rp_per_credit: quota.rpPerCredit }),
    ...(quota.kind === "unknown" ? { quota_error: true } : {}),
    ...(quota.kind === "unknown" ? {} : { month_plan_rp: quota.kind === "unlimited" ? null : quota.rp }),
    apps: rows.map((app) => {
      const target = targetByBot.get(app.id);
      const chain = chains.get(app.id) ?? [];
      return {
        github_app_id: app.github_app_id,
        owned: app.workspace_id === workspaceId,
        installed: installedIds.has(app.id),
        scope: app.scope,
        installations: boundInstallations.get(app.id) ?? [],
        chain: chain.map((bot) => ({
          position: bot.position,
          bot_id: bot.botId,
          name: bot.name,
          description: bot.description,
          provider_workspace: bot.providerWorkspace,
          owned: bot.owned,
          available: bot.available,
          scope: bot.scope,
          multiplier: bot.multiplier,
          month_used_rp: spend.get(bot.botId) ?? 0,
          effective_monthly_rp: bot.effectiveMonthlyRp,
          archived: bot.archived,
          default_chain: bot.defaultChain,
          runtime: bot.runtime,
        })),
        month:
          chain.length === 0
            ? null
            : {
                used_rp: chain.reduce((total, bot) => total + (spend.get(bot.botId) ?? 0), 0),
                owned: chain.every((bot) => bot.owned),
                multiplier: chainProducts.get(app.id) ?? null,
              },
        bot_id: app.id,
        github_name: app.github_name ?? null,
        github_slug: app.github_slug ?? null,
        github_avatar_url: app.github_avatar_url ?? null,
        status: app.status,
        ...(target === undefined
          ? {}
          : { review_enabled: effectiveTargetSettings(target, defaults).reviewEnabled ? 1 : 0 }),
        created_by: app.created_by,
        health: {
          latest: app.health.latest
            ? {
                event_name: app.health.latest.event_name,
                outcome: app.health.latest.outcome,
                status_code: app.health.latest.status_code,
                created_at: app.health.latest.created_at,
              }
            : null,
          rejected24h: app.health.rejected24h,
        },
      };
    }),
    default_app: defaultAppPayload(defaultApp, officialWorkspace),
    available_apps: availableApps,
    shared_bots: sharedBots,
  });
}

/**
 * The `default_app` block both Apps routes answer, built from ONE resolver
 * result: `app` is the resolved default (Free's fixed platform App included)
 * and `platform_app` is NULL exactly when no platform App is resolvable.
 * `installed` is the resolver's visibility fact, never re-derived here.
 */
function defaultAppPayload(resolved: ResolvedDefaultApp, officialWorkspace: boolean) {
  return {
    bot_id: resolved.app?.id ?? null,
    github_app_id: resolved.app?.github_app_id ?? null,
    official_workspace: officialWorkspace,
    platform_app:
      resolved.platform === null
        ? null
        : { id: resolved.platform.app.id, github_app_id: resolved.platform.app.githubAppId,
            name: resolved.platform.app.name, slug: resolved.platform.app.slug, installed: resolved.platform.visible },
  };
}

/**
 * The only default-App mutation. The store decides every refusal from one
 * facts row inside the write's transaction, and answers the App plus the
 * platform face it read in that same batch — the route never resolves again
 * after the commit, so a write that landed cannot surface as a failure.
 */
const defaultAppWriteRoute = async (c: DashboardContext): Promise<Response> => {
  const gate = await requireMember(c);
  if (!gate.ok) return gate.response;
  if (!canManageApp(gate.scope)) return c.json({ error: "forbidden" }, 403);
  let botId: unknown;
  try {
    botId = ((await c.req.json()) as { bot_id?: unknown } | null)?.bot_id;
  } catch {
    botId = undefined;
  }
  if (typeof botId !== "string" || botId.length === 0) {
    return keyed400(c, "apps.defaultApp.invalid");
  }
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const outcome = await setDefaultApp(gate.db, {
    workspaceId: gate.scope.workspaceId,
    appId: botId,
    mode,
  });
  if (outcome.outcome === "plan_default_app_fixed") {
    return keyed400(c, "apps.defaultApp.planFixed", undefined, 409);
  }
  if (outcome.outcome === "app_not_visible") {
    return keyed400(c, "apps.defaultApp.notVisible", undefined, 404);
  }
  // An App the official workspace only installs can never be its default: the
  // same refusal as an unshared one, so no copy is invented for the second face.
  if (outcome.outcome === "official_app_not_shared" || outcome.outcome === "official_app_not_owned") {
    return keyed400(c, "apps.defaultApp.officialNotShared", undefined, 409);
  }
  if (outcome.outcome === "official_app_disabled") {
    return keyed400(c, "apps.defaultApp.officialDisabled", undefined, 409);
  }
  if (outcome.outcome === "workspace_not_found") {
    return c.json({ error: "workspace not found" }, 404);
  }
  if (outcome.outcome === "app_row_missing_after_write") {
    return c.json({ error: "default App write landed without its row" }, 500);
  }
  return c.json({
    default_app: {
      bot_id: outcome.app.id,
      github_app_id: outcome.app.github_app_id,
      official_workspace: outcome.official,
      platform_app: outcome.platform,
    },
  });
};

async function usableBotsRead(
  db: DashboardDb,
  workspaceId: string,
  role: WorkspaceRole,
  mode: DeploymentMode,
): Promise<{
  workspace_id: string;
  plan_monthly_rp?: number | null;
  rp_per_credit?: number;
  shared_bot_allowed: boolean;
  shared_bot_eligibility: FreeSharedBotEligibility;
  review_estimates: ReviewEstimates | null;
  bots: Array<Record<string, unknown>>;
}> {
  const now = new Date();
  const plan = await resolveWorkspacePlan(db, workspaceId, mode, { includeAppCaps: false, now });
  const [eligibility, basis, allRows] = await Promise.all([
    resolveSharedBotEligibilityForPlan(db, workspaceId, plan, mode, now),
    readReviewEstimateBasis(db, workspaceId, plan.id, mode, now),
    createReviewBotsStore(db).listUsableBots(workspaceId),
  ]);
  const reviewEstimates = reviewEstimatesFor(basis);
  const month = quotaMonth(now);
  const spendRows = (
    await db
      .prepare(
        `SELECT bot_id, COALESCE(SUM(rp), 0) AS total
           FROM usage_events
          WHERE workspace_id = ?1 AND occurred_at >= ?2 AND occurred_at < ?3 AND bot_id IS NOT NULL
          GROUP BY bot_id`,
      )
      .bind(workspaceId, month.startIso, month.endIso)
      .all<{ bot_id: string; total: number }>()
  ).results;
  const spend = new Map(spendRows.map((row) => [row.bot_id, Number(row.total)]));
  const quota = await readPlanMonthlyRp(db, workspaceId, now, mode);
  if (quota.rpPerCredit === null) {
    logSettingsFailure(
      "api_quota_profile_bots",
      workspaceId,
      new Error("quota_profiles is empty; apply migration 0063_quota_profiles.sql"),
    );
  }
  return {
    workspace_id: workspaceId,
    ...(quota.rpPerCredit === null ? {} : { rp_per_credit: quota.rpPerCredit }),
    ...(quota.kind === "unknown" ? { quota_error: true } : {}),
    ...(quota.kind === "unknown" ? {} : { plan_monthly_rp: quota.kind === "unlimited" ? null : quota.rp }),
    shared_bot_allowed: eligibility.allowed,
    shared_bot_eligibility: eligibility,
    review_estimates: reviewEstimates,
    bots: allRows.map((bot) => ({
      id: bot.id,
      name: bot.name,
      description: bot.description,
      workspace_id: bot.workspace_id,
      workspace_name: bot.workspace_name,
      owned: bot.workspace_id === workspaceId,
      eligible: bot.workspace_id === workspaceId || eligibility.allowed,
      can_manage: bot.workspace_id === workspaceId && canManageRole(role),
      scope: bot.scope,
      multiplier: bot.multiplier,
      month_used_rp: spend.get(bot.id) ?? 0,
      effective_ceiling: bot.effective_ceiling,
      archived: bot.archived_at !== null,
      standardCostMicros: botStandardCostMicros(
        basis,
        bot.scope === "shared" ? "shared" : "byok",
        bot.workspace_id === workspaceId ? 1 : bot.multiplier,
      ),
    })),
  };
}

type PlanMonthlyRpResult =
  | { kind: "ceiling"; rp: number; rpPerCredit: number | null }
  | { kind: "unlimited"; rpPerCredit: number | null }
  | { kind: "unknown"; rpPerCredit: number | null };

async function readPlanMonthlyRp(
  db: DashboardDb,
  workspaceId: string,
  now: Date,
  mode: DeploymentMode,
): Promise<PlanMonthlyRpResult> {
  if (mode !== "saas") {
    const rpPerCredit = await rpPerCreditRead(db, workspaceId).catch(() => null);
    return { kind: "unlimited", rpPerCredit };
  }
  try {
    const plan = await resolveWorkspacePlan(db, workspaceId, "saas", { includeAppCaps: false });
    if (plan.id === UNLIMITED_PLAN_ID) {
      const rpPerCredit = await rpPerCreditRead(db, workspaceId).catch(() => null);
      return { kind: "unlimited", rpPerCredit };
    }
    const { profile, monthlyRp } = await resolveWorkspaceMonthlyQuota(db, workspaceId, plan.id, now);
    return monthlyRp === null
      ? { kind: "unlimited", rpPerCredit: profile.rpPerCredit }
      : { kind: "ceiling", rp: monthlyRp, rpPerCredit: profile.rpPerCredit };
  } catch {
    return { kind: "unknown", rpPerCredit: null };
  }
}

const usableBotsRoute = async (c: DashboardContext) => {
  const gate = await requireMember(c);
  if (!gate.ok) return gate.response;
  c.header("Cache-Control", "private, no-store");
  return c.json(
    await usableBotsRead(
      gate.db,
      gate.scope.workspaceId,
      gate.scope.role,
      deploymentModeOf(c.env.DEPLOYMENT_MODE),
    ),
  );
};

const botCreateRoute = async (c: DashboardContext): Promise<Response> => {
  const gate = await requireMember(c);
  if (!gate.ok) return gate.response;
  if (!canManageRole(gate.scope.role)) return c.json({ error: "forbidden" }, 403);
  let body: { name?: unknown; description?: unknown } | null = null;
  try {
    const parsed = (await c.req.json()) as unknown;
    body = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
  }
  if (body === null) return c.json({ error: "body must be { name, description? }" }, 400);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length === 0) return c.json({ error: "name must be a non-empty string" }, 400);
  const rawDescription = body.description;
  if (rawDescription !== undefined && rawDescription !== null && typeof rawDescription !== "string") {
    return c.json({ error: "description must be a string or null" }, 400);
  }
  const id = crypto.randomUUID();
  const created = await createReviewBotsStore(gate.db).createBot({
    id,
    workspaceId: gate.scope.workspaceId,
    name,
    description: rawDescription === undefined || rawDescription === null ? null : rawDescription,
  });
  if (!created) return c.json({ error: "the workspace is no longer live" }, 409);
  return c.json({ id }, 201);
};

async function appStatusAction(
  c: DashboardContext,
  action: "disable" | "enable" | "delete",
): Promise<Response> {
  const gate = await requireMember(c);
  if (!gate.ok) return gate.response;
  const apps = createReviewBotsStore(gate.db);
  const app = await resolveScopedApp(apps, c.req.param("appId") ?? "", gate.scope);
  if (!app) return pinnedPostMutationResponse(c, DASHBOARD_SHELL_REDIRECT, "unknown app", 404);
  if (!canManageApp(gate.scope)) return c.html(forbiddenPage(gate.session.login, requestLocale(c)), 403);
  if (!canWriteBotScope(app, gate.scope)) return botReadOnlyResponse(c);
  if (action === "delete") {
    const outcome = await apps.softDeleteApp(app.id);
    if (outcome.outcome === "last_app") return keyed400(c, "settings.deleteRefusedLastApp", undefined, 409);
    if (outcome.outcome === "official_default_app") {
      return keyed400(c, "settings.deleteRefusedOfficialDefault", undefined, 409);
    }
    if (outcome.outcome === "not_found") {
      return pinnedPostMutationResponse(c, DASHBOARD_SHELL_REDIRECT, "unknown app", 404);
    }
    invalidateInstallationReposCache(c, app.id);
  } else {
    const outcome = await apps.setAppStatus(app.id, action === "disable" ? "disabled" : "active");
    if (outcome.outcome === "official_default_app") {
      return keyed400(c, "settings.disableRefusedOfficialDefault", undefined, 409);
    }
    if (outcome.outcome === "not_found") {
      return pinnedPostMutationResponse(c, DASHBOARD_SHELL_REDIRECT, "unknown app", 404);
    }
    invalidateInstallationReposCache(c, app.id);
  }
  return pinnedPostMutationResponse(c, DASHBOARD_SHELL_REDIRECT, "ok");
}


/**
 * The bot-shaped row bot-configuration routes serve (task 4 F2): the bot's own
 * columns — scope, shared_at, sandbox image, workspace — and the keys the
 * payload keeps as PLACEHOLDERS. No App field is sourced through a same-id
 * join: metadata/operational keys are constant null and `github_app_id` is
 * null until `install-state-chain` resolves mounts through `app_install_bots`.
 * For migrated rows, where the ids happen to be equal, the bot id still keys
 * the bot-scoped config tables, so every bot write keeps working.
 */
export type BotRouteRow = {
  id: string;
  workspace_id: string;
  name: string;
  scope: BotScope;
  shared_at: string | null;
  sandbox_image_id: string;
  created_at: string;
  github_app_id: number | null;
  status: null;
  created_by: null;
  last_webhook_at: null;
  github_name: null;
  github_slug: null;
  github_description: null;
  github_html_url: null;
  github_avatar_url: null;
  github_metadata_synced_at: null;
  review_enabled: null;
  archived: boolean;
};

function botRouteRow(bot: BotScopedRow): BotRouteRow {
  return {
    id: bot.id,
    workspace_id: bot.workspace_id,
    name: bot.name,
    scope: bot.scope,
    shared_at: bot.shared_at,
    sandbox_image_id: bot.sandbox_image_id,
    created_at: bot.created_at,
    github_app_id: null,
    status: null,
    created_by: null,
    last_webhook_at: null,
    github_name: null,
    github_slug: null,
    github_description: null,
    github_html_url: null,
    github_avatar_url: null,
    github_metadata_synced_at: null,
    review_enabled: null,
    archived: bot.archived_at !== null,
  };
}

type AppSettingsGate =
  | {
      ok: true;
      session: SessionPayload;
      db: DashboardDb;
      app: BotRouteRow;
      target: ReviewTargetRow | null;
      targets_many: boolean;
      user: DashboardUserRow;
      scope: WorkspaceScope;
    }
  | { ok: false; response: Response };

async function requireAppVisible(c: DashboardContext): Promise<AppSettingsGate> {
  const member = await requireMember(c);
  if (!member.ok) return member;
  const bot = await createReviewBotsStore(member.db).getScopedBotById(
    c.req.param("botId") ?? "",
    member.scope.workspaceId,
  );
  if (!bot) return { ok: false, response: pinnedPostMutationResponse(c, DASHBOARD_SHELL_REDIRECT, "unknown app", 404) };
  const app = botRouteRow(bot);
  const live = await liveTargetsForBot(member.db, member.scope.workspaceId, bot.id);
  return {
    ok: true,
    session: member.session,
    db: member.db,
    app,
    target: live.length === 1 ? live[0]! : null,
    targets_many: live.length > 1,
    user: member.user,
    scope: member.scope,
  };
}

const appDetailSettingsRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const workspaceId = member.scope.workspaceId;
  const store = createReviewBotsStore(member.db);
  const githubAppId = parseGithubAppId(c.req.param("appId") ?? "");
  const appRow = githubAppId === null ? null : await store.getScopedAppByGithubId(githubAppId, workspaceId);
  if (!appRow) return c.json({ error: "unknown app" }, 404);
  const blockedReason = blockedReasonFor(appRow, workspaceId);
  const owned = appRow.workspace_id === workspaceId;
  const manages = canManageApp(member.scope);
  const creator = owned;
  const clientSecretFacts = appClientSecretFacts(appRow, member.session.login, member.scope);
  if (manages && blockedReason === null && !c.env.DASHBOARD_ENCRYPTION_KEY) {
    return c.text("the app settings need a configured DASHBOARD_ENCRYPTION_KEY", 500);
  }
  try {
    c.header("Cache-Control", "private, no-store");
    const targetsStore = createTargetsStore(member.db);
    const now = new Date();
    const month = quotaMonth(now);
    const batchStatements = [
      targetsStore.listLiveForBotInWorkspaceStatement(workspaceId, appRow.id),
      workspaceReviewDefaultsStatement(member.db, workspaceId),
      member.db
        .prepare(`SELECT 1 AS present WHERE ${liveInstallerSql("?1", "?2")}`)
        .bind(appRow.id, workspaceId),
      workspaceQuotaProfileWithPlansStatement(member.db, workspaceId, month.month, now.toISOString()),
      // The installation roster is the OWNER's physical list and the consumer's
      // own attached accounts — never a cross-workspace claim view.
      owned
        ? store.installationsStatement(appRow.id)
        : store.workspaceInstallationsStatement(appRow.id, workspaceId),
      store.listInstallChainBotsStatement(workspaceId, appRow.id),
      member.db
        .prepare(
          `SELECT bot_id, COALESCE(SUM(rp), 0) AS total FROM usage_events
            WHERE workspace_id = ?1 AND occurred_at >= ?2 AND occurred_at < ?3 AND bot_id IS NOT NULL
            GROUP BY bot_id`,
        )
        .bind(workspaceId, month.startIso, month.endIso),
    ];
    let idxBound = -1;
    let idxDefaultLevel = -1;
    let idxOfficial = -1;
    let idxDelivery = -1;
    if (manages) {
      idxBound = batchStatements.length;
      batchStatements.push(store.boundInstallationForWorkspaceStatement(appRow.id, workspaceId));
      idxDefaultLevel = batchStatements.length;
      batchStatements.push(defaultReviewLevelStatement(member.db));
      if (blockedReason === null) {
        idxOfficial = batchStatements.length;
        batchStatements.push(officialWorkspaceIdStatement(member.db));
        if (creator) {
          idxDelivery = batchStatements.length;
          batchStatements.push(...store.deliverySummaryStatements(appRow.id, workspaceId));
        }
      }
    }

    const batchResults = await runD1Batch(member.db, batchStatements);
    const live = batchResults[0]!.results as ReviewTargetRow[];
    const target = live.length === 1 ? live[0]! : null;
    const targetsMany = live.length > 1;
    const defaults = parseWorkspaceDefaults(
      (batchResults[1]!.results[0] as WorkspaceDefaultsColumns | undefined) ?? null,
    );
    const installed = batchResults[2]!.results.length > 0;
    const viewerRelation = viewerRelationOf(owned, installed || live.length > 0);
    const chainCapability = chainCapabilityOf(member.scope, installed);
    const decodedQuota = decodeWorkspaceQuotaProfileWithPlans(
      batchResults[3]!.results as Parameters<typeof decodeWorkspaceQuotaProfileWithPlans>[0],
    );
    const rpPerCredit = decodedQuota?.profile.rpPerCredit ?? null;
    if (rpPerCredit === null) {
      logSettingsFailure(
        "api_quota_profile",
        appRow.id,
        new Error("quota_profiles is empty; apply migration 0063_quota_profiles.sql"),
      );
    }
    // Owner: the physical roster with the workspaces that attached each row.
    // Consumer: this workspace's own attached accounts (a removed one stays
    // out of the live roster; the bound installation block reports it).
    const installations = owned
      ? (batchResults[4]!.results as Array<{
          installation_id: number;
          account_login: string | null;
          seen_at: string;
          installed_workspaces: string | null;
        }>).map(({ installation_id, account_login, seen_at, installed_workspaces }) => ({
          installation_id,
          account_login,
          seen_at,
          installed_workspaces,
        }))
      : (batchResults[4]!.results as Array<{
          installation_id: number;
          account_login: string | null;
          seen_at: string | null;
          removed_at: string | null;
        }>)
          .filter((row) => row.removed_at === null)
          .map(({ installation_id, account_login, seen_at }) => ({
            installation_id,
            account_login,
            seen_at,
          }));
    const chainRows = store.decodeInstallChainBots(workspaceId, batchResults[5]!.results).get(appRow.id) ?? [];
    const spend = new Map(
      (batchResults[6]!.results as Array<{ bot_id: string; total: number }>).map((row) => [
        row.bot_id,
        Number(row.total),
      ]),
    );
    const chain: AppChainEntry[] = chainRows.map((bot) => ({
      position: bot.position,
      bot_id: bot.botId,
      name: bot.name,
      description: bot.description,
      provider_workspace: bot.providerWorkspace,
      owned: bot.owned,
      available: bot.available,
      scope: bot.scope,
      multiplier: bot.multiplier,
      month_used_rp: spend.get(bot.botId) ?? 0,
      effective_monthly_rp: bot.effectiveMonthlyRp,
      archived: bot.archived,
      default_chain: bot.defaultChain,
      runtime: bot.runtime,
    }));

    if (!manages) {
      return c.json({
        can_manage: false,
        workspace_id: workspaceId,
        viewer_relation: viewerRelation,
        ...clientSecretFacts,
        ...chainCapability,
        ...(rpPerCredit === null ? {} : { rp_per_credit: rpPerCredit }),
        ...(target === null ? {} : { target_id: target.id }),
        blocked: blockedReason !== null,
        blocked_reason: blockedReason,
        installations,
        chain,
        app: {
          github_app_id: appRow.github_app_id,
          status: appRow.status,
          ...(target === null
            ? {}
            : { review_enabled: effectiveTargetSettings(target, defaults).reviewEnabled }),
          created_by: appRow.created_by,
          created_at: appRow.created_at,
          github_name: appRow.github_name ?? null,
          github_slug: appRow.github_slug ?? null,
          id: appRow.id,
          github_description: appRow.github_description ?? null,
          github_html_url: appRow.github_html_url ?? null,
          github_avatar_url: appRow.github_avatar_url ?? null,
          ...(blockedReason === null
            ? { github_metadata_synced_at: appRow.github_metadata_synced_at ?? null }
            : {}),
        },
      });
    }

    const claimed =
      (batchResults[idxBound]!.results[0] as
        | { installation_id: number; account_login: string | null; removed_at: string | null }
        | undefined) ?? null;
    const binding =
      claimed === null
        ? null
        : { id: claimed.installation_id, account_login: claimed.account_login, removed: claimed.removed_at !== null };
    const defaultReviewLevel =
      target === null ? null : parseDefaultReviewLevelRows(batchResults[idxDefaultLevel]!.results).value;
    const effective = target === null ? null : effectiveTargetSettings(target, defaults);
    const checkGate = effective === null ? null : checkGateOf(effective);

    if (blockedReason !== null) {
      return c.json({
        can_manage: true,
        ...chainCapability,
        blocked: true,
        blocked_reason: blockedReason,
        workspace_id: workspaceId,
        viewer_relation: viewerRelation,
        ...clientSecretFacts,
        ...(rpPerCredit === null ? {} : { rp_per_credit: rpPerCredit }),
        targets_many: targetsMany,
        target_id: target === null ? null : target.id,
        ...(target === null
          ? {}
          : {
              check_gate:
                checkGate === null
                  ? null
                  : { min_score: checkGate.minScore, pass_verdicts: [...checkGate.passVerdicts] },
            }),
        app: {
          github_app_id: appRow.github_app_id,
          id: appRow.id,
          status: appRow.status,
          created_by: appRow.created_by,
          ...(target === null
            ? {}
            : {
                review_enabled: effective!.reviewEnabled,
                review_trigger_mode: effective!.triggerMode,
                review_level: effective!.level,
                default_review_level: defaultReviewLevel,
              }),
          scope: appRow.scope,
          github_name: appRow.github_name ?? null,
          github_slug: appRow.github_slug ?? null,
          github_description: appRow.github_description ?? null,
          github_html_url: appRow.github_html_url ?? null,
          github_avatar_url: appRow.github_avatar_url ?? null,
          github_visibility: appRow.github_visibility ?? null,
        },
        installation: binding,
        installations,
        chain,
      });
    }

    const officialWorkspaceId =
      ((batchResults[idxOfficial]!.results[0] as { id: string } | undefined)?.id) ?? null;
    const targetOwned =
      !creator || target === null
        ? { app: {}, top: {} }
        : {
            app: {
              review_enabled: effective!.reviewEnabled,
              review_trigger_mode: effective!.triggerMode,
              review_level: effective!.level,
              default_review_level: defaultReviewLevel,
            },
            top: {
              target_id: target.id,
              check_gate:
                checkGate === null
                  ? null
                  : { min_score: checkGate.minScore, pass_verdicts: [...checkGate.passVerdicts] },
            },
          };
    const catalog = await providerCatalog();
    const hasNamedTarget = live.some((t) => t.repo_owner !== null && t.repo_name !== null);
    const appDelivery = !creator
      ? null
      : hasNamedTarget
        ? store.decodeDeliverySummary(
            { results: batchResults[idxDelivery]!.results, meta: { changes: 0, last_row_id: 0 } },
            { results: batchResults[idxDelivery + 1]!.results, meta: { changes: 0, last_row_id: 0 } },
          )
        : { latest: null, rejected24h: 0 };
    const sections = {
      installations: [] as Array<unknown>,
      keys: [] as Array<unknown>,
      model_chain: null as string | null,
      model_roles: {} as Record<string, string>,
      model_chains: [] as Array<unknown>,
      custom_providers: [] as Array<unknown>,
      configured_providers: [] as Array<unknown>,
      provider_catalog_version: catalog.version,
      provider_eligibility: {} as Record<string, string>,
      model_role_ids: MODEL_ROLE_IDS,
      custom_provider_api_ids: CUSTOM_PROVIDER_API_IDS,
      sandbox_images: enabledSandboxImages().map((image) => ({ id: image.id, enabled: image.enabled })),
      ...(appDelivery === null
        ? {}
        : {
            delivery_summary: {
              latest: appDelivery.latest
                ? {
                    event_name: appDelivery.latest.event_name,
                    outcome: appDelivery.latest.outcome,
                    status_code: appDelivery.latest.status_code,
                    created_at: appDelivery.latest.created_at,
                  }
                : null,
              rejected24h: appDelivery.rejected24h,
            },
          }),
    };
    return c.json({
      can_manage: true,
      ...chainCapability,
      workspace_id: workspaceId,
      viewer_relation: viewerRelation,
      ...clientSecretFacts,
      ...(rpPerCredit === null ? {} : { rp_per_credit: rpPerCredit }),
      targets_many: targetsMany,
      ...targetOwned.top,
      app: {
        github_app_id: appRow.github_app_id,
        status: appRow.status,
        created_by: appRow.created_by,
        ...(creator
          ? {
              last_webhook_at: appRow.last_webhook_at ?? null,
              github_metadata_synced_at: appRow.github_metadata_synced_at ?? null,
            }
          : {}),
        github_name: appRow.github_name ?? null,
        github_slug: appRow.github_slug ?? null,
        github_visibility: appRow.github_visibility ?? null,
        scope: appRow.scope,
        id: appRow.id,
        github_description: appRow.github_description ?? null,
        github_html_url: appRow.github_html_url ?? null,
        github_avatar_url: appRow.github_avatar_url ?? null,
        ...targetOwned.app,
      },
      installation: binding,
      chain,
      blocked: false,
      blocked_reason: null,
      official_workspace: officialWorkspaceId !== null && officialWorkspaceId === appRow.workspace_id,
      can_configure_bot: canWriteBotScope(appRow, member.scope),
      ...sections,
      installations,
    });
  } catch (err) {
    logSettingsFailure("api_render", appRow.id, err);
    return c.text("the app settings could not be read from encrypted storage", 500);
  }
};

async function requireAppSettings(c: DashboardContext): Promise<AppSettingsGate> {
  const gate = await requireAppVisible(c);
  if (!gate.ok) return gate;
  if (!canManageApp(gate.scope)) {
    return { ok: false, response: c.html(forbiddenPage(gate.session.login, requestLocale(c)), 403) };
  }
  if (!c.env.DASHBOARD_ENCRYPTION_KEY) {
    return {
      ok: false,
      response: c.text("the app settings need a configured DASHBOARD_ENCRYPTION_KEY", 500),
    };
  }
  return gate;
}

function logSettingsFailure(stage: string, appId: string, err: unknown): void {
  console.warn(
    JSON.stringify({
      event: "dashboard_settings",
      stage,
      app_id: appId,
      error_type: errorTypeName(err),
      key_error: err instanceof SecretboxKeyError,
    }),
  );
}

function settingsFailureNotice(err: unknown): string {
  return err instanceof SecretboxKeyError
    ? "This deployment has no valid DASHBOARD_ENCRYPTION_KEY for its stored keys — ask the operator to configure it, then resubmit."
    : "The dashboard database rejected the change — nothing was stored. You can resubmit.";
}

function settingsStoreFailure(c: DashboardContext, landing: string | null, err: unknown): Response {
  if (err instanceof BotArchivedError) return botArchivedResponse(c);
  return settingsPostResponse(c, landing, settingsFailureNotice(err), 500);
}

function isOmpRuntimeImage(sandboxImageId: string): boolean {
  return getSandboxImage(sandboxImageId)?.runtime === "omp";
}

function repositoryLandingPath(gate: { target: ReviewTargetRow | null }): string | null {
  return gate.target === null ? null : `${REPOS_LIST_REDIRECT}/${gate.target.id}`;
}

function botWriteAuthority(gate: { app: { id: string }; scope: WorkspaceScope }): BotWriteAuthority {
  return { botId: gate.app.id, workspaceId: gate.scope.workspaceId, role: gate.scope.role };
}

function settingsPostResponse(
  c: DashboardContext,
  landing: string | null,
  message: string,
  status: 200 | 500 = 200,
): Response {
  return pinnedPostMutationResponse(c, landing ?? REPOS_LIST_REDIRECT, message, status);
}

function settingsRemoveResponse(
  c: DashboardContext,
  landing: string | null,
  changed: boolean,
  message: string,
): Response {
  if (wantsHtmlFormNavigation(c)) {
    return c.redirect(scopedAppPath(c, landing ?? REPOS_LIST_REDIRECT), 302);
  }
  return c.json({ changed, message }, 200);
}

const SETTINGS_400_KEYS = {
  providerRequired: "settings.error.providerRequired",
  providerUnknown: "settings.error.providerUnknown",
  providerUnavailableOnHarness: "settings.error.providerUnavailableOnHarness",
  apiKeyRequired: "settings.error.apiKeyRequired",
  apiKeyTooLong: "settings.error.apiKeyTooLong",
  apiKeyCommandPrefix: "settings.error.apiKeyCommandPrefix",
  providerKeyLimit: "settings.error.providerKeyLimit",
  chainFieldDuplicated: "settings.error.chainFieldDuplicated",
  chainTooLong: "settings.error.chainTooLong",
  chainEmpty: "settings.error.chainEmpty",
  roleFieldDuplicated: "settings.error.roleFieldDuplicated",
  roleUnknown: "settings.error.roleUnknown",
  roleFieldsMissingAll: "settings.error.roleFieldsMissingAll",
  roleFieldMissing: "settings.error.roleFieldMissing",
  roleFieldsMissing: "settings.error.roleFieldsMissing",
  roleChainUnknown: "settings.error.roleChainUnknown",
  chainNameInvalid: "settings.error.chainNameInvalid",
  chainValueRequired: "settings.error.chainValueRequired",
  defaultChainRemoveProtected: "settings.error.defaultChainRemoveProtected",
  providerIdRequired: "settings.error.providerIdRequired",
  providerIdInvalid: "settings.error.providerIdInvalid",
  providerIdBuiltin: "settings.error.providerIdBuiltin",
  providerIdLegacyInUse: "settings.error.providerIdLegacyInUse",
  providerIdBaseConfig: "settings.error.providerIdBaseConfig",
  customProviderMax: "settings.error.customProviderMax",
  baseUrlRequired: "settings.error.baseUrlRequired",
  baseUrlInvalid: "settings.error.baseUrlInvalid",
  baseUrlTooLong: "settings.error.baseUrlTooLong",
  apiProtocolRequired: "settings.error.apiProtocolRequired",
  apiProtocolUnknown: "settings.error.apiProtocolUnknown",
  modelIdsRequired: "settings.error.modelIdsRequired",
  modelIdsTooMany: "settings.error.modelIdsTooMany",
  modelIdTooLong: "settings.error.modelIdTooLong",
  customProviderDeclRejected: "settings.error.customProviderDeclRejected",
  customProviderUndeclared: "settings.error.customProviderUndeclared",
  modelMetaInvalid: "settings.error.modelMetaInvalid",
  modelMetaMalformed: "settings.error.modelMetaMalformed",
  providerModelsEmpty: "settings.error.providerModelsEmpty",
  providerModelsKeyRequired: "settings.error.providerModelsKeyRequired",
  providerEndpointLocked: "settings.error.providerEndpointLocked",
  templateUnknown: "settings.error.templateUnknown",
  templateIncomplete: "settings.error.templateIncomplete",
  accountIdRequired: "settings.error.accountIdRequired",
  accountIdInvalid: "settings.error.accountIdInvalid",
  templateIdBuiltin: "settings.error.templateIdBuiltin",
  templateIdBaseConfig: "settings.error.templateIdBaseConfig",
  materializedBaseUrlInvalid: "settings.error.materializedBaseUrlInvalid",
  templateApiUnsupported: "settings.error.templateApiUnsupported",
  templateNoModels: "settings.error.templateNoModels",
  templateMaterializeMax: "settings.error.templateMaterializeMax",
  catalogOnlyUnsupported: "settings.error.catalogOnlyUnsupported",
  runtimeHarnessUnknown: "settings.error.runtimeHarnessUnknown",
  triggerModeUnknown: "settings.error.triggerModeUnknown",
  reviewLevelUnknown: "settings.error.reviewLevelUnknown",
  checkScoreInvalid: "settings.error.checkScoreInvalid",
  checkVerdictUnknown: "settings.error.checkVerdictUnknown",
  allowlistToggleInvalid: "settings.error.allowlistToggleInvalid",
  allowlistTooManyOwners: "settings.error.allowlistTooManyOwners",
  allowlistInvalidOwner: "settings.error.allowlistInvalidOwner",
  fieldDuplicated: "settings.error.fieldDuplicated",
  unknownOperation: "settings.error.unknownOperation",
  githubMetadataRefreshFailed: "settings.error.githubMetadataRefreshFailed",
  usageProbeOffVendorHost: "settings.error.usageProbeOffVendorHost",
  usageProbeUnreadableEndpoint: "settings.error.usageProbeUnreadableEndpoint",
} as const satisfies Record<string, DictionaryKey>;

const MODEL_SIZE_FIELDS = [
  ["contextWindow", "context window"],
  ["maxTokens", "max token count"],
] as const;

function parseCustomProviderModelsMeta(
  raw: string,
  modelIds: readonly string[],
): { meta: CustomProviderModelsMeta } | { error: DictionaryKey; params: Record<string, string> } {
  let entries: Record<string, unknown> = {};
  if (raw.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { error: SETTINGS_400_KEYS.modelMetaMalformed, params: {} };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: SETTINGS_400_KEYS.modelMetaMalformed, params: {} };
    }
    entries = parsed as Record<string, unknown>;
  }
  const invalid = (model: string, field: string) => ({
    error: SETTINGS_400_KEYS.modelMetaInvalid,
    params: { model, field },
  });
  const meta: CustomProviderModelsMeta = {};
  for (const modelId of modelIds) {
    const entry = entries[modelId];
    if (entry !== undefined && entry !== null && (typeof entry !== "object" || Array.isArray(entry))) {
      return invalid(modelId, "model metadata");
    }
    const record = (entry ?? {}) as Record<string, unknown>;
    const statement: CustomProviderModelMeta = {};
    for (const [field, label] of MODEL_SIZE_FIELDS) {
      const value = record[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        return invalid(modelId, label);
      }
      statement[field] = value;
    }
    if (record.name !== undefined) {
      if (typeof record.name !== "string") return invalid(modelId, "display name");
      statement.name = record.name;
    }
    if (record.reasoning !== undefined) {
      if (typeof record.reasoning !== "boolean") return invalid(modelId, "reasoning");
      statement.reasoning = record.reasoning;
    }
    if (record.input !== undefined) {
      if (!Array.isArray(record.input) || record.input.some((modality) => typeof modality !== "string")) {
        return invalid(modelId, "accepted inputs");
      }
      statement.input = [...record.input];
    }
    for (const key of Object.keys(record)) {
      if (key !== "contextWindow" && key !== "maxTokens" && key !== "name" && key !== "reasoning" && key !== "input") {
        return invalid(modelId, key);
      }
    }
    if (Object.keys(statement).length > 0) meta[modelId] = statement;
  }
  for (const modelId of Object.keys(entries)) {
    if (!modelIds.includes(modelId)) return invalid(modelId, "model id");
  }
  return { meta };
}

function settings400Response(
  c: DashboardContext,
  landing: string | null,
  key: DictionaryKey,
  params?: Record<string, string | number>,
): Response {
  if (wantsHtmlFormNavigation(c)) {
    return c.redirect(scopedAppPath(c, landing ?? REPOS_LIST_REDIRECT), 302);
  }
  return keyed400(c, key, params);
}

function keyed400(
  c: DashboardContext,
  key: DictionaryKey,
  params?: Record<string, string | number>,
  status: 400 | 404 | 409 = 400,
): Response {
  return c.json({ key, message: t("en", key, params), ...(params ? { params } : {}) }, status);
}

function settingsKeyLimitResponse(
  c: DashboardContext,
  landing: string | null,
  provider: string,
): Response {
  return settings400Response(c, landing, SETTINGS_400_KEYS.providerKeyLimit, {
    provider,
    limit: MAX_KEYS_PER_PROVIDER,
  });
}

type MappedVerifyReason =
  | "invalid_key"
  | "quota_exhausted"
  | "rate_limited"
  | "unreachable"
  | "unexpected"
  | "unsupported_provider";

function mapVerifyReason(reason: VerifyFailureReason): MappedVerifyReason {
  return reason === "unexpected_response" ? "unexpected" : reason;
}
function verifyFailCopy(reason: MappedVerifyReason): string {
  if (reason === "invalid_key") return "That API key was rejected by the provider — nothing was stored.";
  if (reason === "quota_exhausted") {
    return "That provider account is out of quota or credit — nothing was stored. The key itself may still be valid.";
  }
  if (reason === "rate_limited") {
    return "The provider throttled the verification request — nothing was stored, and the key was not judged. Retry shortly; if it keeps happening, the account may genuinely be out of quota.";
  }
  if (reason === "unreachable") return "The provider could not be reached — nothing was stored.";
  if (reason === "unsupported_provider") {
    return "This provider can't be verified here — manage the key in the provider console. Nothing was stored.";
  }
  return "The provider returned an unexpected response — nothing was stored.";
}

function settingsVerifyFailResponse(
  c: DashboardContext,
  landing: string | null,
  reason: VerifyFailureReason,
): Response {
  const mapped = mapVerifyReason(reason);
  const message = verifyFailCopy(mapped);
  if (wantsHtmlFormNavigation(c)) {
    return c.redirect(scopedAppPath(c, landing ?? REPOS_LIST_REDIRECT), 302);
  }
  return c.json({ ok: false, reason: mapped, message }, 400);
}

function membershipFailCopy(selector: string): string {
  return `Selector ${selector} is not in this App's verified models.`;
}

const MEMBERSHIP_FAIL_CODE = "not_in_verified_models" as const;

function settingsMembershipFailResponse(
  c: DashboardContext,
  landing: string | null,
  selector: string,
): Response {
  const message = membershipFailCopy(selector);
  if (wantsHtmlFormNavigation(c)) {
    return c.redirect(scopedAppPath(c, landing ?? REPOS_LIST_REDIRECT), 302);
  }
  return c.json({ code: MEMBERSHIP_FAIL_CODE, message, selector }, 400);
}

type GithubMetadataRefresh =
  | { status: "refreshed"; row: GithubAppRow }
  | { status: "fresh"; row: GithubAppRow }
  | { status: "skipped"; row: GithubAppRow }
  | { status: "failed"; row: GithubAppRow };

async function refreshGithubMetadata(
  app: GithubAppRow,
  apps: ReturnType<typeof createReviewBotsStore>,
  encryptionKey: string | undefined,
  options: { force: boolean },
): Promise<GithubMetadataRefresh> {
  if (!options.force) {
    const stale = isGithubMetadataStale(
      app.github_slug === null ? app.github_metadata_attempted_at : app.github_metadata_synced_at,
    );
    if (!stale) return { status: "fresh", row: app };
  }
  if (!encryptionKey) return { status: "skipped", row: app };
  const markAttempt = async (stillUnsynced: boolean): Promise<void> => {
    if (!stillUnsynced) return;
    try {
      await apps.touchGithubMetadataAttempt(app.id);
    } catch (err) {
      logSettingsFailure("github_metadata_attempt", app.id, err);
    }
  };
  const probeVisibility = async (slug: string | null): Promise<void> => {
    if (slug === null) return;
    try {
      const visibility = await fetchAppVisibility(slug);
      if (visibility !== null) await apps.saveGithubVisibility(app.id, visibility);
    } catch (err) {
      logSettingsFailure("github_visibility", app.id, err);
    }
  };
  const reconcileInstallations = async (decryptedPem: string): Promise<void> => {
    try {
      const observedAt = await apps.currentTimestamp();
      const result = await fetchAppInstallations(app.github_app_id, decryptedPem);
      if (result.ok) await apps.reconcileInstallations(app.id, result.installationIds, observedAt);
    } catch (err) {
      logSettingsFailure("github_installations", app.id, err);
    }
  };
  try {
    const decryptedPem = await createSecretbox(encryptionKey).decryptSecret(
      app.private_key_enc,
      `github_apps.private_key_enc:${app.id}`,
    );
    const result = await fetchAppMetadata(app.github_app_id, decryptedPem);
    if (!result.ok) {
      console.warn(
        JSON.stringify({ event: "dashboard_settings", stage: "github_metadata_fetch", app_id: app.id }),
      );
      await markAttempt(app.github_slug === null);
      return { status: "failed", row: app };
    }
    await apps.saveGithubMetadata(app.id, result.metadata);
    await reconcileInstallations(decryptedPem);
    await probeVisibility(result.metadata.githubSlug ?? app.github_slug);
    const row = (await apps.getAppById(app.id)) ?? app;
    await markAttempt(row.github_slug === null);
    return { status: "refreshed", row };
  } catch (err) {
    logSettingsFailure("github_metadata_refresh", app.id, err);
    await markAttempt(app.github_slug === null);
    return { status: "failed", row: app };
  }
}

async function formatBotScopedSections(
  app: BotRouteRow,
  deliverySummary: DeliverySummary,
  decoded: Awaited<ReturnType<AppConfigStore["decodeBotSections"]>> | null,
) {
  const catalog = await providerCatalog();
  const maskedKeys = decoded?.maskedKeys ?? [];
  const customKeys = decoded?.customKeys ?? [];
  const modelChain = decoded?.modelChain ?? null;
  const modelChainSeats = decoded?.modelChainSeats ?? {};
  const modelChains = decoded?.modelChains ?? [];
  const customProviders = decoded?.customProviders ?? [];
  const keyRows = [...maskedKeys, ...customKeys];
  const ompRuntime = isOmpRuntimeImage(app.sandbox_image_id);
  return {
    installations: [] as Array<unknown>,
    delivery_summary: {
      latest: deliverySummary.latest
        ? {
            event_name: deliverySummary.latest.event_name,
            outcome: deliverySummary.latest.outcome,
            status_code: deliverySummary.latest.status_code,
            created_at: deliverySummary.latest.created_at,
          }
        : null,
      rejected24h: deliverySummary.rejected24h,
    },
    keys: keyRows,
    model_chain: modelChain,
    model_roles: modelChainSeats,
    model_chains: modelChains,
    custom_providers: customProviders.map(({ provider_id, base_url, api, model_ids, models_meta }) => ({
      provider_id,
      base_url,
      api,
      model_ids: [...model_ids],
      ...(Object.hasOwn(LEGACY_PROVIDER_IDS, provider_id)
        ? { legacy_of: LEGACY_PROVIDER_IDS[provider_id]! }
        : {}),
      ...(models_meta === undefined ? {} : { models_meta }),
    })),
    configured_providers: [
      ...keyRows.map((key) => ({
        kind: "key" as const,
        provider: key.provider,
        key_id: key.keyId,
        last4: key.last4,
        updated_at: key.updatedAt,
        verified_at: key.verifiedAt,
        verified_status: key.verifiedStatus,
      })),
      ...customProviders.map((row) => ({
        kind: "custom" as const,
        provider_id: row.provider_id,
        base_url: row.base_url,
        api: row.api,
        model_ids: [...row.model_ids],
      })),
    ],
    provider_catalog_version: catalog.version,
    provider_eligibility: Object.fromEntries(
      Object.entries(PROVIDER_META).map(([id, meta]) => [id, ompRuntime ? meta.tier : "unavailable"]),
    ),
    model_role_ids: MODEL_ROLE_IDS,
    custom_provider_api_ids: CUSTOM_PROVIDER_API_IDS,
    sandbox_images: enabledSandboxImages().map((image) => ({ id: image.id, enabled: image.enabled })),
  };
}

const appSettingsRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const apps = createReviewBotsStore(member.db);
  const bot = await apps.getScopedBotById(c.req.param("botId") ?? "", member.scope.workspaceId);
  if (!bot) return pinnedPostMutationResponse(c, DASHBOARD_SHELL_REDIRECT, "unknown app", 404);
  const app = botRouteRow(bot);
  const workspaceId = member.scope.workspaceId;
  const blockedReason = blockedReasonFor(app, workspaceId);
  const manages = canManageApp(member.scope);
  const isConfigOwner = canWriteBotScope(app, member.scope) && manages;
  if (manages && blockedReason === null && !c.env.DASHBOARD_ENCRYPTION_KEY) {
    return c.text("the app settings need a configured DASHBOARD_ENCRYPTION_KEY", 500);
  }
  try {
    c.header("Cache-Control", "private, no-store");
    const targetsStore = createTargetsStore(member.db);
    const configStore =
      manages && blockedReason === null && isConfigOwner
        ? createAppConfigStore(member.db, c.env.DASHBOARD_ENCRYPTION_KEY!)
        : null;
    const statements = [
      targetsStore.listLiveForBotInWorkspaceStatement(workspaceId, app.id),
      apps.mountedAppForBotStatement(app.id, workspaceId),
      workspaceReviewDefaultsStatement(member.db, workspaceId),
    ];
    let idxDefaultLevel = -1;
    let idxOfficial = -1;
    let idxDelivery = -1;
    let idxBotSections = -1;
    if (manages) {
      idxDefaultLevel = statements.length;
      statements.push(defaultReviewLevelStatement(member.db));
      if (blockedReason === null) {
        idxOfficial = statements.length;
        statements.push(officialWorkspaceIdStatement(member.db));
        idxDelivery = statements.length;
        statements.push(...apps.deliverySummaryStatements(app.id, isConfigOwner ? null : workspaceId));
        if (configStore !== null) {
          idxBotSections = statements.length;
          statements.push(...configStore.botSectionsStatements(app.id));
        }
      }
    }
    const batch = await runD1Batch(member.db, statements);
    const live = batch[0]!.results as ReviewTargetRow[];
    const target = live.length === 1 ? live[0]! : null;
    const targetsMany = live.length > 1;
    const mountedApps = batch[1]!.results as GithubAppTenantRow[];
    const appRow = mountedApps.length === 1 ? mountedApps[0]! : null;
    const defaults = parseWorkspaceDefaults(
      (batch[2]!.results[0] as WorkspaceDefaultsColumns | undefined) ?? null,
    );
    const facts =
      appRow === null
        ? { client_secret_configured: false, client_secret_settable: false }
        : appClientSecretFacts(appRow, member.session.login, member.scope);
    const clientSecretFacts = {
      ...facts,
      client_secret_github_app_id:
        facts.client_secret_settable && appRow !== null ? appRow.github_app_id : null,
    };
    const viewerRelation = viewerRelationOf(
      app.workspace_id === workspaceId,
      target !== null || targetsMany,
    );
    if (!manages) {
      return c.json({
        can_manage: false,
        can_edit_chain: false,
        workspace_id: workspaceId,
        viewer_relation: viewerRelation,
        ...clientSecretFacts,
        ...(target === null ? {} : { target_id: target.id }),
        blocked: blockedReason !== null,
        blocked_reason: blockedReason,
        app: {
          github_app_id: app.github_app_id,
          status: app.status,
          ...(target === null
            ? {}
            : { review_enabled: effectiveTargetSettings(target, defaults).reviewEnabled }),
          created_by: app.created_by,
          created_at: app.created_at,
          github_name: app.github_name ?? null,
          github_slug: app.github_slug ?? null,
          id: app.id,
          github_description: app.github_description ?? null,
          github_html_url: app.github_html_url ?? null,
          github_avatar_url: app.github_avatar_url ?? null,
          ...(blockedReason === null
            ? { github_metadata_synced_at: app.github_metadata_synced_at ?? null }
            : {}),
        },
      });
    }
    const githubVisibility = null;
    const installationPayload = null;
    const effective = target === null ? null : effectiveTargetSettings(target, defaults);
    const checkGate = effective === null ? null : checkGateOf(effective);
    const defaultReviewLevel =
      target === null ? null : parseDefaultReviewLevelRows(batch[idxDefaultLevel]!.results).value;
    if (blockedReason !== null) {
      return c.json({
        can_manage: true,
        can_edit_chain: false,
        blocked: true,
        blocked_reason: blockedReason,
        workspace_id: workspaceId,
        viewer_relation: viewerRelation,
        ...clientSecretFacts,
        targets_many: targetsMany,
        target_id: target === null ? null : target.id,
        ...(target === null
          ? {}
          : {
              check_gate:
                checkGate === null
                  ? null
                  : { min_score: checkGate.minScore, pass_verdicts: [...checkGate.passVerdicts] },
            }),
        app: {
          github_app_id: app.github_app_id,
          id: app.id,
          status: app.status,
          created_by: app.created_by,
          ...(target === null
            ? {}
            : {
                review_enabled: effective!.reviewEnabled,
                review_trigger_mode: effective!.triggerMode,
                review_level: effective!.level,
                default_review_level: defaultReviewLevel,
              }),
          scope: app.scope,
          github_name: app.github_name ?? null,
          github_slug: app.github_slug ?? null,
          github_description: app.github_description ?? null,
          github_html_url: app.github_html_url ?? null,
          github_avatar_url: app.github_avatar_url ?? null,
          github_visibility: githubVisibility,
        },
        installation: installationPayload,
      });
    }
    const officialWorkspaceId =
      ((batch[idxOfficial]!.results[0] as { id: string } | undefined)?.id) ?? null;
    const hasNamedTarget = isConfigOwner || live.some((t) => t.repo_owner !== null && t.repo_name !== null);
    const deliverySummary = hasNamedTarget
      ? apps.decodeDeliverySummary(
          { results: batch[idxDelivery]!.results, meta: { changes: 0, last_row_id: 0 } },
          { results: batch[idxDelivery + 1]!.results, meta: { changes: 0, last_row_id: 0 } },
        )
      : { latest: null, rejected24h: 0 };
    const decodedSections =
      configStore !== null
        ? await configStore.decodeBotSections(
            batch.slice(idxBotSections, idxBotSections + 5) as AppConfigBatchResult[],
          )
        : null;
    const botSections = await formatBotScopedSections(app, deliverySummary, decodedSections);
    const targetOwned =
      target === null
        ? { app: {}, top: {} }
        : {
            app: {
              review_enabled: effective!.reviewEnabled,
              review_trigger_mode: effective!.triggerMode,
              review_level: effective!.level,
              default_review_level: defaultReviewLevel,
            },
            top: {
              target_id: target.id,
              check_gate:
                checkGate === null
                  ? null
                  : { min_score: checkGate.minScore, pass_verdicts: [...checkGate.passVerdicts] },
            },
          };
    const base = {
      workspace_id: workspaceId,
      viewer_relation: viewerRelation,
      ...clientSecretFacts,
      can_edit_chain: false,
      targets_many: targetsMany,
      app: {
        github_app_id: app.github_app_id,
        status: app.status,
        created_by: app.created_by,
        last_webhook_at: app.last_webhook_at ?? null,
        sandbox_image_id: app.sandbox_image_id,
        github_name: app.github_name ?? null,
        github_slug: app.github_slug ?? null,
        github_visibility: githubVisibility,
        scope: app.scope,
        id: app.id,
        github_description: app.github_description ?? null,
        github_html_url: app.github_html_url ?? null,
        github_avatar_url: app.github_avatar_url ?? null,
        github_metadata_synced_at: app.github_metadata_synced_at ?? null,
      },
      installation: installationPayload,
      blocked: blockedReason !== null,
      blocked_reason: blockedReason,
      official_workspace: officialWorkspaceId !== null && officialWorkspaceId === app.workspace_id,
      can_configure_bot: canWriteBotScope(app, member.scope),
    };
    return c.json({
      can_manage: true,
      ...base,
      ...targetOwned.top,
      app: { ...base.app, ...targetOwned.app },
      ...botSections,
    });
  } catch (err) {
    logSettingsFailure("api_render", app.id, err);
    return c.text("the app settings could not be read from encrypted storage", 500);
  }
};

function parseGithubAppId(appIdParam: string): number | null {
  if (!/^[0-9]+$/.test(appIdParam)) return null;
  const githubAppId = Number(appIdParam);
  return Number.isSafeInteger(githubAppId) && githubAppId > 0 ? githubAppId : null;
}

const appBotRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const workspaceId = member.scope.workspaceId;
  const apps = createReviewBotsStore(member.db);
  const bot = await apps.getVisibleBotById(c.req.param("botId") ?? "", workspaceId);
  if (!bot) return c.json({ error: "unknown app" }, 404);
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const owned = bot.workspace_id === workspaceId;
  const app = botRouteRow(bot);
  if (!c.env.DASHBOARD_ENCRYPTION_KEY) {
    return c.text("the app settings need a configured DASHBOARD_ENCRYPTION_KEY", 500);
  }
  const now = new Date();
  const month = quotaMonth(now);
  const canManage = owned && canManageApp(member.scope);
  const configStore = canManage ? createAppConfigStore(member.db, c.env.DASHBOARD_ENCRYPTION_KEY) : null;

  const statements = [
    ...apps.deliverySummaryStatements(app.id, canManage ? null : workspaceId),
    member.db
      .prepare(`SELECT name FROM workspaces WHERE id = ? AND deleted_at IS NULL`)
      .bind(bot.workspace_id),
    member.db
      .prepare(
        `SELECT COALESCE(SUM(rp), 0) AS total FROM usage_events
          WHERE workspace_id = ?1 AND bot_id = ?2 AND occurred_at >= ?3 AND occurred_at < ?4`,
      )
      .bind(workspaceId, bot.id, month.startIso, month.endIso),
    apps.botMountedAppsStatement(workspaceId, bot.id),
    workspaceQuotaProfileWithPlansStatement(member.db, workspaceId, month.month, now.toISOString()),
    apps.readDefaultChainSummaryStatement(bot.id),
    officialWorkspaceIdStatement(member.db),
    apps.botEffectiveOverrideStatement(bot.id, workspaceId),
  ];
  let idxPlan = -1;
  let idxMinAge = -1;
  let idxOwner = -1;
  let idxOverrides = -1;
  let idxBotSections = -1;
  if (mode === "saas") {
    idxPlan = statements.length;
    statements.push(workspacePlanStatement(member.db, workspaceId, now));
    idxMinAge = statements.length;
    statements.push(
      member.db
        .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
        .bind(FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY),
    );
    idxOwner = statements.length;
    statements.push(
      member.db.prepare(WORKSPACE_OWNER_GITHUB_CREATED_AT_SQL).bind(workspaceId),
    );
  }
  if (canManage) {
    idxOverrides = statements.length;
    statements.push(apps.listBotQuotaOverridesStatement(bot.id));
    idxBotSections = statements.length;
    statements.push(...configStore!.botSectionsStatements(app.id));
  }

  const batch = await runD1Batch(member.db, statements);
  const deliverySummary = apps.decodeDeliverySummary(
    { results: batch[0]!.results, meta: { changes: 0, last_row_id: 0 } },
    { results: batch[1]!.results, meta: { changes: 0, last_row_id: 0 } },
  );
  const provider = (batch[2]!.results[0] as { name: string } | undefined) ?? null;
  const spendRow = (batch[3]!.results[0] as { total: number } | undefined) ?? null;
  const mountRows = batch[4]!.results as Array<{ id: string; github_app_id: number | null; name: string | null }>;
  const decodedQuota = decodeWorkspaceQuotaProfileWithPlans(
    batch[5]!.results as Parameters<typeof decodeWorkspaceQuotaProfileWithPlans>[0],
  );
  const defaultChain = ((batch[6]!.results[0] as { chain: string } | undefined)?.chain) ?? null;
  const officialWorkspaceId =
    ((batch[7]!.results[0] as { id: string } | undefined)?.id) ?? null;
  const overrideRow = (batch[8]!.results[0] as { monthly_rp: number } | undefined) ?? null;
  const plan = decodeWorkspacePlanRows(idxPlan >= 0 ? batch[idxPlan]!.results : [], mode);
  const overrides =
    idxOverrides >= 0
      ? (batch[idxOverrides]!.results as Array<{ workspaceId: string; monthlyRp: number }>)
      : [];
  const eligibility = resolveFreeSharedBotEligibility({
    planId: plan.id,
    planSharedBotAllowed: plan.sharedBotAllowed,
    platformAllowed: plan.sharedBotAllowed,
    minAgeDays:
      idxMinAge >= 0
        ? parseMinGithubAgeDaysRow(
            batch[idxMinAge]!.results[0] as { value?: unknown } | undefined,
          )
        : FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_DEFAULT,
    ownerGithubCreatedAt:
      idxOwner >= 0
        ? parseOwnerGithubCreatedAtRow(
            batch[idxOwner]!.results[0] as { githubCreatedAt?: unknown } | undefined,
          )
        : null,
    now,
    mode,
  });
  if (!owned && bot.scope === "shared" && !eligibility.allowed) {
    return c.json({ error: "unknown app" }, 404);
  }

  const rpPerCredit = decodedQuota?.profile.rpPerCredit ?? null;
  if (rpPerCredit === null) {
    logSettingsFailure(
      "api_quota_profile_bot",
      bot.id,
      new Error("quota_profiles is empty; apply migration 0063_quota_profiles.sql"),
    );
  }
  let quota: PlanMonthlyRpResult;
  if (mode !== "saas" || plan.id === UNLIMITED_PLAN_ID) {
    quota = { kind: "unlimited", rpPerCredit };
  } else if (decodedQuota === null || !Object.hasOwn(decodedQuota.monthlyRpByPlan, plan.id)) {
    quota = { kind: "unknown", rpPerCredit };
  } else {
    const monthlyRp = decodedQuota.monthlyRpByPlan[plan.id]!;
    quota =
      monthlyRp === null
        ? { kind: "unlimited", rpPerCredit }
        : { kind: "ceiling", rp: monthlyRp, rpPerCredit };
  }

  const decodedSections =
    configStore !== null
      ? await configStore.decodeBotSections(
          batch.slice(idxBotSections, idxBotSections + 5) as AppConfigBatchResult[],
        )
      : null;
  const sections = await formatBotScopedSections(app, deliverySummary, decodedSections);
  const mountIdentities = mountRows.filter(
    (row): row is { id: string; github_app_id: number; name: string } =>
      row.github_app_id !== null && row.name !== null,
  );
  return c.json({
    can_manage: canManage,
    owned,
    archived: bot.archived_at !== null,
    shared_bot_allowed: eligibility.allowed,
    shared_bot_eligibility: eligibility,
    ...(canManage ? { quota_overrides: overrides } : {}),
    ...(canManage ? { official_workspace: officialWorkspaceId === bot.workspace_id } : {}),
    ...(quota.rpPerCredit === null ? {} : { rp_per_credit: quota.rpPerCredit }),
    ...(quota.kind === "unknown" ? { quota_error: true } : {}),
    app: {
      github_app_id: app.github_app_id,
      id: app.id,
      name: bot.name,
      description: bot.description,
      status: app.status,
      scope: app.scope,
      shared_at: bot.shared_at,
      sandbox_image_id: app.sandbox_image_id,
      multiplier: bot.multiplier,
      ...(canManage ? { monthly_rp: bot.monthly_rp } : {}),
      last_webhook_at: app.last_webhook_at ?? null,
      github_name: app.github_name ?? null,
      github_slug: app.github_slug ?? null,
      github_description: app.github_description ?? null,
      github_html_url: app.github_html_url ?? null,
      github_avatar_url: app.github_avatar_url ?? null,
      github_metadata_synced_at: app.github_metadata_synced_at ?? null,
    },
    overview: {
      provider_workspace: provider?.name ?? bot.workspace_id,
      month_used_rp: Number(spendRow?.total ?? 0),
      plan_quota: quota.kind,
      plan_monthly_rp: quota.kind === "ceiling" ? quota.rp : null,
      effective_ceiling: overrideRow === null ? bot.monthly_rp : overrideRow.monthly_rp,
      default_chain: defaultChain,
      mounted_apps: mountIdentities.map((row) => ({
        id: row.id,
        github_app_id: row.github_app_id,
        name: row.name,
      })),
      mounted_bot_ids: mountRows.map((row) => row.id),
    },
    ...sections,
  });
};

type ScopeSwitchKind = "app" | "bot";

const SCOPE_SWITCH_COPY: Record<
  ScopeSwitchKind,
  { notFound: string; outsideOfficial: string; officialDefault: string }
> = {
  app: {
    notFound: "app not found",
    outsideOfficial: "app is outside the official workspace",
    officialDefault: "app is the official workspace's default App — choose another default first",
  },
  bot: {
    notFound: "bot not found",
    outsideOfficial: "bot is outside the official workspace",
    officialDefault: "bot is the official workspace's default App — choose another default first",
  },
};

function scopeSwitchRoute(kind: ScopeSwitchKind) {
  return async (c: DashboardContext): Promise<Response> => {
    const gate = await requireMember(c);
    if (!gate.ok) return gate.response;
    const copy = SCOPE_SWITCH_COPY[kind];
    let entity: { id: string; workspace_id?: string } | null = null;
    if (kind === "app") {
      entity = await resolveScopedApp(
        createReviewBotsStore(gate.db),
        c.req.param("appId") ?? "",
        gate.scope,
      );
    } else {
      entity = await createReviewBotsStore(gate.db).getScopedBotById(
        c.req.param("botId") ?? "",
        gate.scope.workspaceId,
      );
    }
    if (!entity) return c.json({ error: "unknown app" }, 404);
    if (!canManageApp(gate.scope)) return c.json({ error: "forbidden" }, 403);
    if (!canWriteBotScope(entity as GithubAppRow, gate.scope)) return botReadOnlyResponse(c);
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
    const args = {
      scope: scope as BotScope,
      confirm: confirm === true,
      actor: gate.session.login,
      now: new Date().toISOString(),
    };
    const outcome =
      kind === "app"
        ? await setAppScope(gate.db, { appId: entity.id, ...args })
        : await setReviewBotScope(gate.db, {
            botId: entity.id,
            ...args,
            authority: { workspaceId: gate.scope.workspaceId, role: gate.scope.role },
          });
    if (outcome.outcome === "bot_not_found") return c.json({ error: copy.notFound }, 404);
    if (outcome.outcome === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (outcome.outcome === "archived") return botArchivedResponse(c);
    if (outcome.outcome === "outside_official_workspace") {
      return c.json({ error: copy.outsideOfficial }, 409);
    }
    if (outcome.outcome === "official_default_app") {
      return c.json({ error: copy.officialDefault }, 409);
    }
    if (outcome.outcome === "confirm_required") {
      return c.json({ error: "confirm required" }, 409);
    }
    // App scope decides which installations the picker may walk.
    if (kind === "app") invalidateInstallationReposCache(c, entity.id);
    return c.json({ scope: outcome.scope, sharedAt: outcome.sharedAt });
  };
}

const botQuotaOverrideRoute = async (c: DashboardContext): Promise<Response> => {
  const gate = await requireMember(c);
  if (!gate.ok) return gate.response;
  if (!canManageApp(gate.scope)) return c.json({ error: "forbidden" }, 403);
  const bot = await createReviewBotsStore(gate.db).getScopedBotById(
    c.req.param("botId") ?? "",
    gate.scope.workspaceId,
  );
  if (!bot) return c.json({ error: "unknown bot" }, 404);
  let body: { workspaceId?: unknown; monthlyRp?: unknown } | null = null;
  try {
    body = (await c.req.json()) as { workspaceId?: unknown; monthlyRp?: unknown };
  } catch {
    return c.json({ error: "body must be JSON" }, 400);
  }
  if (body === null || typeof body.workspaceId !== "string" || body.workspaceId.length === 0) {
    return c.json({ error: "workspaceId must be a non-empty workspace id" }, 400);
  }
  const monthlyRp =
    body.monthlyRp === null
      ? null
      : typeof body.monthlyRp === "number"
        ? body.monthlyRp
        : Number.NaN;
  if (monthlyRp !== null && !isRpCeiling(monthlyRp)) {
    return c.json({ error: "monthlyRp must be a whole number of RP greater than 0, or null" }, 400);
  }
  const outcome = await createReviewBotsStore(gate.db).setBotQuotaOverride({
    botId: bot.id,
    workspaceId: body.workspaceId,
    ownerWorkspaceId: gate.scope.workspaceId,
    monthlyRp,
    now: new Date().toISOString(),
  });
  if (outcome === "not_owner") return c.json({ error: "only the bot's owner writes its ceilings" }, 403);
  if (outcome === "archived") return botArchivedResponse(c);
  if (outcome === "invalid") {
    return c.json({ error: "monthlyRp must be a whole number of RP greater than 0, or null" }, 400);
  }
  return c.json({ overrides: await createReviewBotsStore(gate.db).listBotQuotaOverrides(bot.id) });
};

const appScopeRoute = scopeSwitchRoute("app");
const botScopeRoute = scopeSwitchRoute("bot");

type BotFaceWriteKind = "profile" | "pricing" | "archive";

const BOT_FACE_WRITE_COPY: Record<
  BotFaceWriteKind,
  { notFound: string; shape: string; invalid: string }
> = {
  profile: {
    notFound: "unknown bot",
    shape: "body must be { name, description? }",
    invalid: "name must be a non-empty string and description a string or null",
  },
  pricing: {
    notFound: "unknown bot",
    shape: "body must be { multiplier?, monthly_rp? } with at least one of them",
    invalid: "multiplier must be between 0.01 and 10 when given, and monthly_rp a whole number greater than 0, or null",
  },
  archive: {
    notFound: "unknown bot",
    shape: "body must be { archived: boolean }",
    invalid: "archived must be a boolean",
  },
};

function botFaceWriteRoute(kind: BotFaceWriteKind) {
  return async (c: DashboardContext): Promise<Response> => {
    const gate = await requireMember(c);
    if (!gate.ok) return gate.response;
    const copy = BOT_FACE_WRITE_COPY[kind];
    const bot = await createReviewBotsStore(gate.db).getScopedBotById(
      c.req.param("botId") ?? "",
      gate.scope.workspaceId,
    );
    if (!bot) return c.json({ error: copy.notFound }, 404);
    if (!canManageApp(gate.scope)) return c.json({ error: "forbidden" }, 403);
    let body: Record<string, unknown> | null = null;
    try {
      const parsed = (await c.req.json()) as unknown;
      body = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
    }
    if (body === null) return c.json({ error: copy.shape }, 400);
    const authority = { workspaceId: gate.scope.workspaceId, role: gate.scope.role };
    const now = new Date().toISOString();
    const invalid = () => c.json({ error: copy.invalid }, 400);
    let outcome: BotWriteOutcome;
    if (kind === "profile") {
      const name = body.name;
      if (typeof name !== "string" || name.trim().length === 0) return invalid();
      const rawDescription = body.description;
      if (rawDescription !== undefined && rawDescription !== null && typeof rawDescription !== "string") return invalid();
      outcome = await updateBotProfile(gate.db, {
        botId: bot.id,
        name,
        ...(rawDescription === undefined ? {} : { description: rawDescription as string | null }),
        authority,
        now,
      });
    } else if (kind === "pricing") {
      const rawMultiplier = body.multiplier;
      if (rawMultiplier !== undefined && !isBotMultiplier(rawMultiplier)) return invalid();
      const rawMonthly = body.monthly_rp;
      if (rawMonthly !== undefined && rawMonthly !== null && !isRpCeiling(rawMonthly)) {
        return invalid();
      }
      if (rawMultiplier === undefined && rawMonthly === undefined) return invalid();
      outcome = await updateBotPricing(gate.db, {
        botId: bot.id,
        ...(rawMultiplier === undefined ? {} : { multiplier: rawMultiplier as number }),
        ...(rawMonthly === undefined ? {} : { monthlyRp: rawMonthly as number | null }),
        authority,
        now,
      });
    } else {
      if (typeof body.archived !== "boolean") return invalid();
      outcome = await setBotArchived(gate.db, {
        botId: bot.id,
        archived: body.archived,
        authority,
        now,
      });
    }
    if (outcome === "bot_not_found") return c.json({ error: copy.notFound }, 404);
    if (outcome === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (outcome === "archived") return botArchivedResponse(c);
    if (outcome === "invalid") return invalid();
    return c.json({ ok: true });
  };
}

const botProfileRoute = botFaceWriteRoute("profile");
const botPricingRoute = botFaceWriteRoute("pricing");
const botArchiveRoute = botFaceWriteRoute("archive");

const DELIVERY_PAGE_LIMIT = 20;
const DELIVERY_PAGE_OFFSET_MAX = 100_000;

const DELIVERY_SINCE_DAYS_MAX = 3650;

type DeliveryQueryResult =
  | { ok: true; filters: DeliveryFilters }
  | { ok: false; error: string };

function parseDeliveryQuery(c: DashboardContext): DeliveryQueryResult {
  const repo = c.req.query("repo") ?? "";
  const since = c.req.query("since") ?? "";
  const type = c.req.query("type") ?? "";
  const rawOffset = c.req.query("offset") ?? "0";
  const rawIncludeFacets = c.req.query("include_facets");
  if (repo !== "" && !/^[^/]+\/[^/]+$/.test(repo)) {
    return { ok: false, error: "invalid repo" };
  }
  let sinceDays: number | null = null;
  if (since !== "") {
    if (!/^[0-9]+$/.test(since)) return { ok: false, error: "invalid since" };
    const days = Number(since);
    if (!Number.isSafeInteger(days) || days < 1 || days > DELIVERY_SINCE_DAYS_MAX) {
      return { ok: false, error: "invalid since" };
    }
    sinceDays = days;
  }
  if (!/^[0-9]+$/.test(rawOffset)) return { ok: false, error: "invalid offset" };
  const offset = Number(rawOffset);
  if (!Number.isSafeInteger(offset) || offset > DELIVERY_PAGE_OFFSET_MAX) {
    return { ok: false, error: "invalid offset" };
  }
  if (rawIncludeFacets !== undefined && rawIncludeFacets !== "0" && rawIncludeFacets !== "1") {
    return { ok: false, error: "invalid include_facets" };
  }
  return {
    ok: true,
    filters: {
      repo: repo === "" ? null : repo,
      sinceDays,
      eventName: type === "" ? null : type,
      limit: DELIVERY_PAGE_LIMIT,
      offset,
      includeFacets: rawIncludeFacets !== "0",
    },
  };
}

const appDeliveriesRoute = async (c: DashboardContext) => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const app = await resolveScopedApp(
    createReviewBotsStore(member.db),
    c.req.param("appId") ?? "",
    member.scope,
  );
  if (!app) return c.json({ error: "unknown app" }, 404);
  const query = parseDeliveryQuery(c);
  if (!query.ok) return c.json({ error: query.error }, 400);
  const readDb = sessionForRead(member.db, readD1Bookmark(c));
  const page = await createReviewBotsStore(readDb).listDeliveries(
    app.id,
    query.filters,
    canWriteBotScope(app, member.scope) ? null : member.scope.workspaceId,
  );
  c.header("Cache-Control", "private, no-store");
  return c.json({
    deliveries: page.rows.map((row) => ({
      event_name: row.event_name,
      outcome: row.outcome,
      status_code: row.status_code,
      repository_full_name: row.repository_full_name,
      reason: row.reason,
      created_at: row.created_at,
    })),
    total: page.total,
    repos: page.repos,
    types: page.types,
  });
};

const appRefreshMetadataRoute = async (c: DashboardContext): Promise<Response> => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const apps = createReviewBotsStore(member.db);
  const app = await resolveScopedApp(apps, c.req.param("appId") ?? "", member.scope);
  if (!app) return c.json({ error: "unknown app" }, 404);
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  if (!canWriteBotScope(app, member.scope)) return botReadOnlyResponse(c);
  if (!c.env.DASHBOARD_ENCRYPTION_KEY) {
    return c.text("the app settings need a configured DASHBOARD_ENCRYPTION_KEY", 500);
  }
  const live = await liveTargetsForBot(member.db, member.scope.workspaceId, app.id);
  const landing = repositoryLandingPath({ target: live.length === 1 ? live[0]! : null });
  const refresh = await refreshGithubMetadata(app, apps, c.env.DASHBOARD_ENCRYPTION_KEY, {
    force: true,
  });
  if (refresh.status !== "refreshed") {
    return settings400Response(c, landing, SETTINGS_400_KEYS.githubMetadataRefreshFailed);
  }
  invalidateInstallationReposCache(c, app.id);
  return settingsPostResponse(c, landing, `Refreshed ${appDisplayName(refresh.row)} from GitHub.`);
};

type DeclaredVocabulary =
  | {
      ok: true;
      api: CustomProviderApi;
      baseUrl: string;
      current: readonly string[];
      models: string[];
    }
  | { ok: false; response: Response };

async function loadDeclaredVocabulary(
  c: DashboardContext,
  gate: { app: { id: string }; target: ReviewTargetRow | null },
  store: AppConfigStore,
  providerId: string,
): Promise<DeclaredVocabulary> {
  const landing = repositoryLandingPath(gate);
  if (!CUSTOM_PROVIDER_ID_PATTERN.test(providerId)) {
    return { ok: false, response: settings400Response(c, landing, SETTINGS_400_KEYS.providerIdInvalid) };
  }
  const declared = (await store.listCustomProviders(gate.app.id)).find((row) => row.provider_id === providerId);
  if (declared === undefined) {
    return {
      ok: false,
      response: settings400Response(c, landing, SETTINGS_400_KEYS.customProviderUndeclared, {
        provider: providerId,
      }),
    };
  }
  const plainKey = await store.getFirstCustomProviderKeyPlaintext(gate.app.id, providerId);
  const fetched = await fetchDeclaredProviderModels(
    { fetch: verifyFetch },
    { baseUrl: declared.base_url, api: declared.api },
    plainKey,
  );
  if (!fetched.ok) {
    if (fetched.keyless && (fetched.reason === "invalid_key" || fetched.reason === "quota_exhausted")) {
      return {
        ok: false,
        response: settings400Response(c, landing, SETTINGS_400_KEYS.providerModelsKeyRequired, {
          provider: providerId,
        }),
      };
    }
    return { ok: false, response: settingsVerifyFailResponse(c, landing, fetched.reason) };
  }
  const models = modelIdsForProtocol(fetched.entries, declared.api);
  if (models.length === 0) {
    return {
      ok: false,
      response: settings400Response(c, landing, SETTINGS_400_KEYS.providerModelsEmpty, { provider: providerId }),
    };
  }
  if (models.length > MAX_CUSTOM_PROVIDER_MODEL_IDS) {
    return {
      ok: false,
      response: settings400Response(c, landing, SETTINGS_400_KEYS.modelIdsTooMany, {
        count: models.length,
        limit: MAX_CUSTOM_PROVIDER_MODEL_IDS,
      }),
    };
  }
  if (models.some((id) => id.length > MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH)) {
    return {
      ok: false,
      response: settings400Response(c, landing, SETTINGS_400_KEYS.modelIdTooLong, {
        limit: MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH,
      }),
    };
  }
  return { ok: true, api: declared.api, baseUrl: declared.base_url, current: declared.model_ids, models };
}

const appProviderModelsPreviewRoute = async (c: DashboardContext): Promise<Response> => {
  const gate = await requireAppSettings(c);
  if (!gate.ok) return gate.response;
  const refused = requireBotEditor(c, gate);
  if (refused !== null) return refused;
  const providerId = (c.req.query("provider") ?? "").trim();
  const store = createAppConfigStore(gate.db, c.env.DASHBOARD_ENCRYPTION_KEY);
  try {
    const vocabulary = await loadDeclaredVocabulary(c, gate, store, providerId);
    if (!vocabulary.ok) return vocabulary.response;
    const current = new Set(vocabulary.current);
    const fetched = new Set(vocabulary.models);
    c.header("Cache-Control", "private, no-store");
    return c.json({
      ok: true,
      provider: providerId,
      current: vocabulary.current.length,
      fetched: vocabulary.models.length,
      kept: vocabulary.models.filter((id) => current.has(id)).length,
      added: vocabulary.models.filter((id) => !current.has(id)).length,
      dropped: vocabulary.current.filter((id) => !fetched.has(id)).length,
    });
  } catch (err) {
    logSettingsFailure("provider_models_preview", gate.app.id, err);
    return settingsStoreFailure(c, repositoryLandingPath(gate), err);
  }
};

/** The two custom protocols Quick Setup accepts for a fresh declaration. */
const QUICK_SETUP_CUSTOM_APIS: readonly CustomProviderApi[] = ["openai-completions", "anthropic-messages"];

type QuickSetupCustomInput = { api?: string; baseUrl?: string };

type QuickSetupGate =
  | { ok: true; target: QuickSetupVerifyTarget; apiKey: string }
  | { ok: false; response: Response };

async function readQuickSetupBody(c: DashboardContext): Promise<Record<string, unknown> | null> {
  try {
    const parsed = (await c.req.json()) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseQuickSetupCustom(
  c: DashboardContext,
  raw: unknown,
): { ok: true; value: QuickSetupCustomInput } | { ok: false; response: Response } {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.customProviderDeclRejected) };
  }
  const record = raw as Record<string, unknown>;
  const read = (field: "api" | "baseUrl"): string | undefined | null => {
    const value = record[field];
    if (value === undefined || value === null) return undefined;
    return typeof value === "string" ? value.trim() : null;
  };
  const api = read("api");
  const baseUrl = read("baseUrl");
  if (api === null || baseUrl === null) {
    return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.customProviderDeclRejected) };
  }
  return { ok: true, value: { ...(api === undefined ? {} : { api }), ...(baseUrl === undefined ? {} : { baseUrl }) } };
}

const NON_CHAT_MODEL_PATTERN = /image|embed|audio|tts|whisper|moderation|realtime|search/i;

/** First chat-capable model, falling back to the first listed model. */
function pickQuickSetupDefaultModel(models: readonly string[]): string {
  return models.find((id) => !NON_CHAT_MODEL_PATTERN.test(id)) ?? models[0]!;
}

/**
 * The one materializable-provider gate both Quick Setup routes share:
 * builtin `opencode`; a non-catalogOnly catalog template (with its own
 * protocol/base URL/models, overridable through `custom`); or a custom
 * declaration using one of the two supported protocols and a valid HTTPS
 * base URL. Explicit catalogOnly rows stay refused with a keyed 400.
 */
function quickSetupGate(c: DashboardContext, body: Record<string, unknown>): QuickSetupGate {
  const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
  if (providerId === "") {
    return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.providerRequired) };
  }
  const custom = parseQuickSetupCustom(c, body.custom);
  if (!custom.ok) return custom;
  const { api: customApi, baseUrl: customBaseUrl } = custom.value;
  const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  if (apiKey === "") {
    return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.apiKeyRequired) };
  }
  if (apiKey.length > MAX_PROVIDER_KEY_LENGTH) {
    return {
      ok: false,
      response: keyed400(c, SETTINGS_400_KEYS.apiKeyTooLong, {
        count: apiKey.length,
        limit: MAX_PROVIDER_KEY_LENGTH,
      }),
    };
  }
  if (isCommandConfigKey(apiKey)) {
    return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.apiKeyCommandPrefix) };
  }
  if (PROVIDER_IDS.includes(providerId)) {
    return { ok: true, target: { kind: "builtin", providerId }, apiKey };
  }
  const template = PROVIDER_META[providerId];
  if (template !== undefined && template.tier === "template") {
    if (template.catalogOnly === true) {
      return {
        ok: false,
        response: keyed400(c, SETTINGS_400_KEYS.catalogOnlyUnsupported, {
          provider: providerId,
        }),
      };
    }
    const protocolOptions =
      template.protocols ??
      [{ api: template.api, baseUrl: template.baseUrl, models: template.models }];
    const protocol =
      customApi === undefined || customApi === ""
        ? protocolOptions[0]
        : protocolOptions.find((option) => option.api === customApi);
    if (protocol === undefined) {
      return {
        ok: false,
        response: keyed400(c, SETTINGS_400_KEYS.templateApiUnsupported, { api: customApi ?? "" }),
      };
    }
    if (protocol.api === null || !CUSTOM_PROVIDER_API_IDS.includes(protocol.api as CustomProviderApi)) {
      return {
        ok: false,
        response: keyed400(c, SETTINGS_400_KEYS.templateApiUnsupported, {
          api: String(protocol.api ?? ""),
        }),
      };
    }
    const baseUrlTemplate =
      customBaseUrl !== undefined && customBaseUrl !== "" ? customBaseUrl : protocol.baseUrl;
    if (
      baseUrlTemplate === null ||
      baseUrlTemplate === undefined ||
      baseUrlTemplate === "" ||
      baseUrlTemplate.includes("{") ||
      baseUrlTemplate.includes("<")
    ) {
      return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.templateIncomplete) };
    }
    if (!isValidCustomProviderBaseUrl(baseUrlTemplate)) {
      return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.materializedBaseUrlInvalid) };
    }
    if (baseUrlTemplate.length > MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH) {
      return {
        ok: false,
        response: keyed400(c, SETTINGS_400_KEYS.baseUrlTooLong, {
          count: baseUrlTemplate.length,
          limit: MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH,
        }),
      };
    }
    const modelIds = [...protocol.models].slice(0, MAX_CUSTOM_PROVIDER_MODEL_IDS);
    if (modelIds.length === 0) {
      return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.templateNoModels) };
    }
    if (modelIds.some((id) => id.length > MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH)) {
      return {
        ok: false,
        response: keyed400(c, SETTINGS_400_KEYS.modelIdTooLong, {
          limit: MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH,
        }),
      };
    }
    return {
      ok: true,
      target: {
        kind: "template",
        providerId,
        baseUrl: baseUrlTemplate,
        api: protocol.api as CustomProviderApi,
        modelIds,
      },
      apiKey,
    };
  }
  if (customApi === undefined && customBaseUrl === undefined) {
    return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.providerUnknown, { provider: providerId }) };
  }
  if (!CUSTOM_PROVIDER_ID_PATTERN.test(providerId)) {
    return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.providerIdInvalid) };
  }
  if (Object.values(PROVIDER_RUNTIME_IDS).includes(providerId)) {
    return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.providerIdBuiltin, { provider: providerId }) };
  }
  const api = customApi ?? "";
  if (api === "") {
    return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.apiProtocolRequired) };
  }
  if (!QUICK_SETUP_CUSTOM_APIS.includes(api as CustomProviderApi)) {
    return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.apiProtocolUnknown, { api }) };
  }
  const baseUrl = customBaseUrl ?? "";
  if (baseUrl === "") {
    return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.baseUrlRequired) };
  }
  if (!isValidCustomProviderBaseUrl(baseUrl)) {
    return { ok: false, response: keyed400(c, SETTINGS_400_KEYS.baseUrlInvalid) };
  }
  if (baseUrl.length > MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH) {
    return {
      ok: false,
      response: keyed400(c, SETTINGS_400_KEYS.baseUrlTooLong, {
        count: baseUrl.length,
        limit: MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH,
      }),
    };
  }
  return {
    ok: true,
    target: { kind: "custom", providerId, baseUrl, api: api as CustomProviderApi },
    apiKey,
  };
}

function quickSetupLog(stage: string, botId: string, err: unknown): void {
  console.warn(
    JSON.stringify({
      event: "dashboard_quick_setup",
      stage,
      bot_id: botId,
      error_type: errorTypeName(err),
    }),
  );
}

const quickSetupVerifyRoute = async (c: DashboardContext): Promise<Response> => {
  const gate = await requireMember(c);
  if (!gate.ok) return gate.response;
  if (!canManageRole(gate.scope.role)) return c.json({ error: "forbidden" }, 403);
  const body = await readQuickSetupBody(c);
  if (body === null) return c.json({ error: "body must be a JSON object" }, 400);
  const resolved = quickSetupGate(c, body);
  if (!resolved.ok) return resolved.response;
  const verified = await verifyQuickSetupProviderKey({ fetch: verifyFetch }, resolved.target, resolved.apiKey);
  c.header("Cache-Control", "private, no-store");
  if (!verified.ok) return c.json({ ok: false, reason: verified.reason });
  if (verified.models.length === 0) {
    return c.json({ ok: false, reason: "unexpected_response" as const });
  }
  return c.json({ ok: true, models: verified.models, defaultModel: pickQuickSetupDefaultModel(verified.models) });
};

const quickSetupCreateRoute = async (c: DashboardContext): Promise<Response> => {
  const gate = await requireMember(c);
  if (!gate.ok) return gate.response;
  if (!canManageRole(gate.scope.role)) return c.json({ error: "forbidden" }, 403);
  if (!c.env.DASHBOARD_ENCRYPTION_KEY) {
    return c.text("quick setup needs a configured DASHBOARD_ENCRYPTION_KEY", 500);
  }
  const body = await readQuickSetupBody(c);
  if (body === null) return c.json({ error: "body must be a JSON object" }, 400);
  const resolved = quickSetupGate(c, body);
  if (!resolved.ok) return resolved.response;
  const { target, apiKey } = resolved;
  if (body.name !== undefined && body.name !== null && typeof body.name !== "string") {
    return c.json({ error: "name must be a string" }, 400);
  }
  if (body.modelId !== undefined && body.modelId !== null && typeof body.modelId !== "string") {
    return c.json({ error: "modelId must be a string" }, 400);
  }
  const requestedName = typeof body.name === "string" ? body.name.trim() : "";
  const name =
    requestedName !== "" ? requestedName : (PROVIDER_META[target.providerId]?.label ?? target.providerId);
  const requestedModelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
  const verified = await verifyQuickSetupProviderKey({ fetch: verifyFetch }, target, apiKey);
  if (!verified.ok) return c.json({ ok: false, reason: verified.reason }, 400);
  if (verified.models.length === 0) {
    return c.json({ ok: false, reason: "unexpected_response" as const }, 400);
  }
  if (target.kind === "custom") {
    if (verified.models.length > MAX_CUSTOM_PROVIDER_MODEL_IDS) {
      return keyed400(c, SETTINGS_400_KEYS.modelIdsTooMany, {
        count: verified.models.length,
        limit: MAX_CUSTOM_PROVIDER_MODEL_IDS,
      });
    }
    if (verified.models.some((id) => id.length > MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH)) {
      return keyed400(c, SETTINGS_400_KEYS.modelIdTooLong, {
        limit: MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH,
      });
    }
  }
  const modelId = requestedModelId === "" ? pickQuickSetupDefaultModel(verified.models) : requestedModelId;
  const defaultChain = `${target.providerId}/${modelId}`;
  if (!verified.models.includes(modelId)) {
    return keyed400(c, "settings.membership.not_in_verified_models", { selector: defaultChain });
  }
  const id = crypto.randomUUID();
  if (
    !(await createReviewBotsStore(gate.db).createBot({
      id,
      workspaceId: gate.scope.workspaceId,
      name,
      description: null,
    }))
  ) {
    return c.json({ error: "the workspace is no longer live" }, 409);
  }
  try {
    const store = createAppConfigStore(gate.db, c.env.DASHBOARD_ENCRYPTION_KEY);
    const authority: BotWriteAuthority = {
      botId: id,
      workspaceId: gate.scope.workspaceId,
      role: gate.scope.role,
    };
    if (target.kind === "builtin") {
      await store.saveVerifiedKey(authority, id, target.providerId, apiKey, verified.models);
    } else {
      await store.upsertCustomProvider(
        authority,
        id,
        {
          provider_id: target.providerId,
          base_url: target.baseUrl,
          api: target.api,
          model_ids: verified.models,
        },
        apiKey,
      );
    }
    await store.setModelChain(authority, id, defaultChain);
    const readiness = (await readBotSetupReadiness(gate.db, gate.scope.workspaceId, [id])).get(id) ?? {
      ready: false,
      reason: "unavailable" as const,
    };
    if (!readiness.ready) {
      await deleteQuickSetupBot(gate.db, id);
      return c.json({ error: "the quick-setup Bot did not become ready", readiness }, 500);
    }
    c.header("Cache-Control", "private, no-store");
    return c.json({ id, name, readiness, defaultChain }, 201);
  } catch (err) {
    try {
      await deleteQuickSetupBot(gate.db, id);
    } catch (cleanupErr) {
      quickSetupLog("cleanup", id, cleanupErr);
    }
    if (err instanceof InvalidCustomProviderError) {
      return keyed400(c, SETTINGS_400_KEYS.customProviderDeclRejected);
    }
    if (err instanceof LegacyProviderIdInUseError) {
      return keyed400(c, SETTINGS_400_KEYS.providerIdLegacyInUse, {
        provider: target.providerId,
        legacy: err.legacyProviderId,
      });
    }
    if (err instanceof ProviderEndpointLockedError) {
      return keyed400(c, SETTINGS_400_KEYS.providerEndpointLocked, { provider: target.providerId });
    }
    if (err instanceof ProviderKeyLimitError) {
      return keyed400(c, SETTINGS_400_KEYS.providerKeyLimit, {
        provider: target.providerId,
        limit: MAX_KEYS_PER_PROVIDER,
      });
    }
    quickSetupLog("create", id, err);
    return c.json({ error: "quick setup failed — nothing was stored" }, 500);
  }
};

const providerCatalogRoute = async (c: DashboardContext) => {
  if (c.get("tenant")?.principal !== "operator-granted") {
    const member = await requireMember(c);
    if (!member.ok) return member.response;
  }
  const catalog = await providerCatalog();
  const etag = `"${catalog.version}"`;
  c.header("ETag", etag);
  c.header("Cache-Control", c.req.query("v") === catalog.version
    ? "private, max-age=31536000, immutable"
    : "private, no-cache");
  if (c.req.header("If-None-Match")?.split(",").some((value) =>
    value.trim() === "*" || value.trim().replace(/^W\//, "") === etag)) {
    return c.body(null, 304);
  }
  c.header("Content-Type", "application/json; charset=UTF-8");
  return c.body(catalog.json);
};

const appModelsRoute = async (c: DashboardContext) => {
  const gate = await requireAppSettings(c);
  if (!gate.ok) return gate.response;
  const refused = requireBotEditor(c, gate);
  if (refused !== null) return refused;
  const store = createAppConfigStore(gate.db, c.env.DASHBOARD_ENCRYPTION_KEY);
  try {
    const [verified, custom] = await orderedReads([
      store.getVerifiedModels(gate.app.id),
      store.listCustomProviders(gate.app.id),
    ]);
    c.header("Cache-Control", "private, no-store");
    return c.json({ groups: composeModelOptions(verified, custom) });
  } catch (err) {
    logSettingsFailure("api_models", gate.app.id, err);
    return c.text("the app models could not be read", 500);
  }
};

type DeclaredKeyAppendOutcome =
  | { status: "appended" }
  | { status: "undeclared" }
  | { status: "endpoint-locked" }
  | { status: "limit" }
  | { status: "rejected"; reason: VerifyFailureReason };

async function appendDeclaredProviderKey(
  store: AppConfigStore,
  authority: BotWriteAuthority,
  appId: string,
  providerId: string,
  plainKey: string,
): Promise<DeclaredKeyAppendOutcome> {
  const declared = (await store.listCustomProviders(appId)).find((row) => row.provider_id === providerId);
  if (declared === undefined) return { status: "undeclared" };
  const verified = await verifyProviderKey({ fetch: verifyFetch }, providerId, plainKey, {
    baseUrl: declared.base_url,
    api: declared.api,
    modelIds: declared.model_ids,
  });
  if (!verified.ok) return { status: "rejected", reason: verified.reason };
  try {
    await store.addCustomProviderKey(authority, appId, providerId, plainKey, {
      base_url: declared.base_url,
      api: declared.api,
    });
  } catch (err) {
    if (err instanceof InvalidCustomProviderError) return { status: "undeclared" };
    if (err instanceof ProviderEndpointLockedError) return { status: "endpoint-locked" };
    if (err instanceof ProviderKeyLimitError) return { status: "limit" };
    throw err;
  }
  return { status: "appended" };
}

function verifyKeyed400(
  c: DashboardContext,
  key: DictionaryKey,
  params: Record<string, string | number>,
): Response {
  return c.json({ ok: false, reason: "unexpected" as const, key, message: t("en", key, params), params }, 400);
}

const appKeyVerifyRoute = async (c: DashboardContext) => {
  const gate = await requireAppSettings(c);
  if (!gate.ok) return gate.response;
  if (!canWriteBotScope(gate.app, gate.scope)) return botReadOnlyResponse(c);
  if (gate.app.archived) return botArchivedResponse(c);
  const form = await c.req.parseBody();
  const provider = typeof form.provider === "string" ? form.provider.trim() : "";
  const plainKey = typeof form.key === "string" ? form.key.trim() : "";
  if (provider === "" || plainKey === "" || plainKey.length > MAX_PROVIDER_KEY_LENGTH) {
    return c.json({ ok: false, reason: "unexpected" as const }, 400);
  }
  // note: A `!`-prefixed key would be run as a shell command by the review
  // runtime's config-value resolver (packages/shared/src/credential-key.ts) — the
  // same rule the runner's payload decoder enforces fail-closed. The keyed
  // face reuses the existing `unexpected` reason (the enum is closed; the
  // ProviderKeyLimit path below sets the precedent).
  if (isCommandConfigKey(plainKey)) {
    return c.json(
      {
        ok: false,
        reason: "unexpected" as const,
        key: SETTINGS_400_KEYS.apiKeyCommandPrefix,
        message: t("en", SETTINGS_400_KEYS.apiKeyCommandPrefix),
      },
      400,
    );
  }
  const store = createAppConfigStore(gate.db, c.env.DASHBOARD_ENCRYPTION_KEY);
  if (!PROVIDER_IDS.includes(provider)) {
    try {
      const outcome = await appendDeclaredProviderKey(store, botWriteAuthority(gate), gate.app.id, provider, plainKey);
      if (outcome.status === "undeclared") {
        return verifyKeyed400(c, SETTINGS_400_KEYS.customProviderUndeclared, { provider });
      }
      if (outcome.status === "endpoint-locked") {
        return verifyKeyed400(c, SETTINGS_400_KEYS.providerEndpointLocked, { provider });
      }
      if (outcome.status === "limit") {
        return verifyKeyed400(c, SETTINGS_400_KEYS.providerKeyLimit, {
          provider,
          limit: MAX_KEYS_PER_PROVIDER,
        });
      }
      if (outcome.status === "rejected") {
        return c.json({ ok: false, reason: mapVerifyReason(outcome.reason) }, 400);
      }
      return c.json({ ok: true, provider });
    } catch (err) {
      logSettingsFailure("verify_key", gate.app.id, err);
      return c.json({ ok: false, reason: "unexpected" as const }, 500);
    }
  }
  if (!isOmpRuntimeImage(gate.app.sandbox_image_id)) {
    return c.json(
      {
        ok: false,
        reason: "unsupported_provider" as const,
        key: SETTINGS_400_KEYS.providerUnavailableOnHarness,
        message: t("en", SETTINGS_400_KEYS.providerUnavailableOnHarness, {
          provider,
          image: gate.app.sandbox_image_id,
        }),
        params: { provider, image: gate.app.sandbox_image_id },
      },
      400,
    );
  }
  try {
    const verified = await verifyProviderKey({ fetch: verifyFetch }, provider, plainKey);
    if (!verified.ok) {
      return c.json({ ok: false, reason: mapVerifyReason(verified.reason) }, 400);
    }
    await store.saveVerifiedKey(botWriteAuthority(gate), gate.app.id, provider, plainKey, verified.models);
    return c.json({ ok: true, provider, models: verified.models });
  } catch (err) {
    logSettingsFailure("verify_key", gate.app.id, err);
    if (err instanceof ProviderKeyLimitError) {
      return verifyKeyed400(c, SETTINGS_400_KEYS.providerKeyLimit, {
        provider,
        limit: MAX_KEYS_PER_PROVIDER,
      });
    }
    return c.json({ ok: false, reason: "unexpected" as const }, 500);
  }
};

const appKeyUsageRoute = async (c: DashboardContext) => {
  const gate = await requireAppSettings(c);
  if (!gate.ok) return gate.response;
  const refused = requireBotEditor(c, gate);
  if (refused !== null) return refused;
  const form = await c.req.parseBody();
  const provider = typeof form.provider === "string" ? form.provider.trim() : "";
  const keyId = typeof form.keyId === "string" ? form.keyId.trim() : "";
  const probeHosts = usageProbeHosts(provider);
  if (probeHosts === null) {
    return c.json({ ok: false, reason: "unsupported_provider" as const }, 400);
  }
  const store = createAppConfigStore(gate.db, c.env.DASHBOARD_ENCRYPTION_KEY);
  try {
    const stored = await store.getProviderKeyPlaintext(gate.app.id, provider, keyId);
    if (stored === null) return c.json({ ok: false, reason: "unknown_key" as const }, 400);
    if (stored.custom) {
      const declaredBaseUrl = await store.getCustomProviderBaseUrl(gate.app.id, provider);
      const declaredHost = declaredBaseUrl === null ? null : endpointHost(declaredBaseUrl);
      if (declaredHost === null || !probeHosts.includes(declaredHost)) {
        const key =
          declaredHost === null
            ? SETTINGS_400_KEYS.usageProbeUnreadableEndpoint
            : SETTINGS_400_KEYS.usageProbeOffVendorHost;
        const params: Record<string, string | number> =
          declaredHost === null ? { provider } : { provider, host: declaredHost };
        return c.json(
          {
            ok: false,
            reason: "unsupported_provider" as const,
            key,
            message: t("en", key, params),
            params,
          },
          400,
        );
      }
    }
    const snapshot = await probeProviderUsage({ fetch: verifyFetch }, provider, stored.plainKey);
    c.header("Cache-Control", "private, no-store");
    return c.json({ ok: true, ...snapshot });
  } catch (err) {
    logSettingsFailure("key_usage", gate.app.id, err);
    return c.json({ ok: false, reason: "unexpected" as const }, 400);
  }
};

const BOT_SCOPED_SETTINGS_OPS: ReadonlySet<string> = new Set([
  "add-key",
  "save-chain",
  "save-roles",
  "add-chain",
  "remove-chain",
  "add-custom-provider",
  "add-custom-provider-key",
  "add-template-provider",
  "update-provider-models",
  "sync-provider-models",
  "remove-custom-provider",
  "save-sandbox-image",
]);

function botReadOnlyResponse(c: DashboardContext): Response {
  return c.json({ key: "settings.error.botReadOnly", message: t("en", "settings.error.botReadOnly") }, 403);
}

function requireBotEditor(
  c: DashboardContext,
  gate: { app: BotRouteRow; scope: WorkspaceScope },
): Response | null {
  return canWriteBotScope(gate.app, gate.scope) ? null : botReadOnlyResponse(c);
}

function botArchivedResponse(c: DashboardContext): Response {
  return c.json({ key: "settings.error.botArchived", message: t("en", "settings.error.botArchived") }, 409);
}

const appSettingsSaveRoute = async (c: DashboardContext) => {
  const gate = await requireAppSettings(c);
  if (!gate.ok) return gate.response;
  const form = await c.req.parseBody({ all: true });
  const op = typeof form.op === "string" ? form.op : "";
  if (BOT_SCOPED_SETTINGS_OPS.has(op) && !canWriteBotScope(gate.app, gate.scope)) {
    return botReadOnlyResponse(c);
  }
  if (BOT_SCOPED_SETTINGS_OPS.has(op) && gate.app.archived) return botArchivedResponse(c);
  const store = createAppConfigStore(gate.db, c.env.DASHBOARD_ENCRYPTION_KEY);
  if (op === "add-key") {
    const provider = typeof form.provider === "string" ? form.provider.trim() : "";
    const plainKey = typeof form.key === "string" ? form.key.trim() : "";
    if (!PROVIDER_IDS.includes(provider)) {
      return provider === ""
        ? settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerRequired)
        : settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerUnknown, { provider });
    }
    if (!isOmpRuntimeImage(gate.app.sandbox_image_id)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerUnavailableOnHarness, {
        provider,
        image: gate.app.sandbox_image_id,
      });
    }
    if (plainKey === "") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiKeyRequired);
    }
    if (plainKey.length > MAX_PROVIDER_KEY_LENGTH) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiKeyTooLong, {
        count: plainKey.length,
        limit: MAX_PROVIDER_KEY_LENGTH,
      });
    }
    // note: A `!`-prefixed key would be run as a shell command by the review
    // runtime's config-value resolver (packages/shared/src/credential-key.ts) — the
    // same rule the runner's payload decoder enforces fail-closed.
    if (isCommandConfigKey(plainKey)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiKeyCommandPrefix);
    }
    try {
      const verified = await verifyProviderKey({ fetch: verifyFetch }, provider, plainKey);
      if (!verified.ok) {
        return settingsVerifyFailResponse(c, repositoryLandingPath(gate), verified.reason);
      }
      await store.saveVerifiedKey(botWriteAuthority(gate), gate.app.id, provider, plainKey, verified.models);
    } catch (err) {
      logSettingsFailure("add_key", gate.app.id, err);
      if (err instanceof ProviderKeyLimitError) {
        return settingsKeyLimitResponse(c, repositoryLandingPath(gate), provider);
      }
      return settingsStoreFailure(c, repositoryLandingPath(gate), err);
    }
    return settingsPostResponse(c, repositoryLandingPath(gate), `Stored the ${provider} key for ${appDisplayName(gate.app)} — it is only ever shown masked.`,
    );
  }
  if (op === "save-chain") {
    if (Array.isArray(form.model_chain)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.chainFieldDuplicated);
    }
    const raw = typeof form.model_chain === "string" ? form.model_chain : "";
    try {
      if (raw.trim() === "") {
        await store.setModelChain(botWriteAuthority(gate), gate.app.id, null);
        return settingsPostResponse(c, repositoryLandingPath(gate), `Cleared the model chain for ${appDisplayName(gate.app)} — reviews fail closed until a chain + provider keys are configured (per-App only).`,
        );
      }
      if (raw.length > MAX_MODEL_SELECTOR_LENGTH) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.chainTooLong, {
          count: raw.length,
          limit: MAX_MODEL_SELECTOR_LENGTH,
        });
      }
      const selectors = parseModelChain(raw);
      if (selectors.length === 0) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.chainEmpty);
      }
      const failing = findFailingSelector(
        selectors,
        await store.getVerifiedModels(gate.app.id),
        await store.listCustomProviders(gate.app.id),
      );
      if (failing) {
        return settingsMembershipFailResponse(c, repositoryLandingPath(gate), failing);
      }
      await store.setModelChain(botWriteAuthority(gate), gate.app.id, raw);
    } catch (err) {
      logSettingsFailure("save_chain", gate.app.id, err);
      return settingsStoreFailure(c, repositoryLandingPath(gate), err);
    }
    return settingsPostResponse(c, repositoryLandingPath(gate), `Saved the model chain for ${appDisplayName(gate.app)}.`);
  }
  if (op === "save-roles") {
    const refs: Record<string, string> = {};
    for (const [field, value] of Object.entries(form)) {
      if (!field.startsWith("role_")) continue;
      if (Array.isArray(value)) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.roleFieldDuplicated, { field });
      }
      if (typeof value !== "string") continue;
      const role = field.slice("role_".length);
      if (!MODEL_ROLE_IDS.includes(role)) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.roleUnknown, { role });
      }
      refs[role] = value.trim();
    }
    const missingSeats = MODEL_ROLE_IDS.filter((role) => !(role in refs));
    if (missingSeats.length === MODEL_ROLE_IDS.length) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.roleFieldsMissingAll);
    }
    if (missingSeats.length > 0) {
      return settings400Response(
        c,
        repositoryLandingPath(gate),
        missingSeats.length === 1 ? SETTINGS_400_KEYS.roleFieldMissing : SETTINGS_400_KEYS.roleFieldsMissing,
        { roles: missingSeats.join(", ") },
      );
    }
    try {
      const chains = await store.getModelChains(gate.app.id);
      const knownChains = new Set(chains.map((chain) => chain.name));
      for (const [role, chainName] of Object.entries(refs)) {
        if (chainName === "" || chainName === DEFAULT_CHAIN_NAME) continue;
        if (!knownChains.has(chainName)) {
          return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.roleChainUnknown, { role });
        }
      }
      await store.setModelChainSeats(botWriteAuthority(gate), gate.app.id, refs);
    } catch (err) {
      logSettingsFailure("save_roles", gate.app.id, err);
      return settingsStoreFailure(c, repositoryLandingPath(gate), err);
    }
    return settingsPostResponse(c, repositoryLandingPath(gate), `Saved the role models for ${appDisplayName(gate.app)}.`);
  }
  if (op === "add-chain") {
    const name = typeof form.name === "string" ? form.name.trim() : "";
    const chain = typeof form.chain === "string" ? form.chain : "";
    if (name === "" || name === DEFAULT_CHAIN_NAME || !MODEL_CHAIN_NAME_PATTERN.test(name)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.chainNameInvalid, {
        limit: MAX_MODEL_CHAIN_NAME_LENGTH,
      });
    }
    if (chain.trim() === "") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.chainValueRequired);
    }
    if (chain.length > MAX_MODEL_SELECTOR_LENGTH) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.chainTooLong, {
        count: chain.length,
        limit: MAX_MODEL_SELECTOR_LENGTH,
      });
    }
    const selectors = parseModelChain(chain);
    if (selectors.length === 0) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.chainEmpty);
    }
    const failing = findFailingSelector(
      selectors,
      await store.getVerifiedModels(gate.app.id),
      await store.listCustomProviders(gate.app.id),
    );
    if (failing) {
      return settingsMembershipFailResponse(c, repositoryLandingPath(gate), failing);
    }
    try {
      await store.upsertModelChain(botWriteAuthority(gate), gate.app.id, name, chain);
    } catch (err) {
      logSettingsFailure("add_chain", gate.app.id, err);
      return settingsStoreFailure(c, repositoryLandingPath(gate), err);
    }
    return settingsPostResponse(c, repositoryLandingPath(gate), `Saved the ${name} model chain for ${appDisplayName(gate.app)}.`);
  }
  if (op === "remove-chain") {
    const name = typeof form.name === "string" ? form.name.trim() : "";
    if (name === "" || name === DEFAULT_CHAIN_NAME) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.defaultChainRemoveProtected);
    }
    try {
      await store.removeModelChain(botWriteAuthority(gate), gate.app.id, name);
    } catch (err) {
      logSettingsFailure("remove_chain", gate.app.id, err);
      return settingsStoreFailure(c, repositoryLandingPath(gate), err);
    }
    return settingsPostResponse(c, repositoryLandingPath(gate), `Removed the ${name} model chain for ${appDisplayName(gate.app)} — seats using it fall back to the default chain.`);
  }
  if (op === "add-custom-provider") {
    const providerId = typeof form.provider_id === "string" ? form.provider_id.trim() : "";
    const baseUrl = typeof form.base_url === "string" ? form.base_url.trim() : "";
    const api = typeof form.api === "string" ? form.api.trim() : "";
    const modelIds = parseModelChain(typeof form.model_ids === "string" ? form.model_ids : "");
    const plainKey = typeof form.key === "string" ? form.key.trim() : "";
    if (providerId === "") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerIdRequired);
    }
    if (!CUSTOM_PROVIDER_ID_PATTERN.test(providerId)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerIdInvalid);
    }
    if (PROVIDER_IDS.includes(providerId)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerIdBuiltin, { provider: providerId });
    }
    if (Object.values(PROVIDER_RUNTIME_IDS).includes(providerId)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerIdBuiltin, { provider: providerId });
    }
    const declaredCustomProviders = await store.listCustomProviders(gate.app.id);
    const legacyCollision = await findLegacyProviderCollision(
      gate.db,
      gate.app.id,
      providerId,
      declaredCustomProviders.some((provider) => provider.provider_id === providerId) ? "update" : "create",
    );
    if (legacyCollision !== null) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerIdLegacyInUse, {
        provider: providerId,
        legacy: legacyCollision,
      });
    }
    if (
      !declaredCustomProviders.some((p) => p.provider_id === providerId) &&
      declaredCustomProviders.length >= MAX_CUSTOM_PROVIDER_COUNT
    ) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.customProviderMax, {
        limit: MAX_CUSTOM_PROVIDER_COUNT,
      });
    }
    if (baseUrl === "") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.baseUrlRequired);
    }
    if (!isValidCustomProviderBaseUrl(baseUrl)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.baseUrlInvalid);
    }
    if (baseUrl.length > MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.baseUrlTooLong, {
        count: baseUrl.length,
        limit: MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH,
      });
    }
    if (api === "") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiProtocolRequired);
    }
    if (!CUSTOM_PROVIDER_API_IDS.includes(api as (typeof CUSTOM_PROVIDER_API_IDS)[number])) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiProtocolUnknown, { api });
    }
    if (modelIds.length === 0) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.modelIdsRequired);
    }
    if (modelIds.length > MAX_CUSTOM_PROVIDER_MODEL_IDS) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.modelIdsTooMany, {
        count: modelIds.length,
        limit: MAX_CUSTOM_PROVIDER_MODEL_IDS,
      });
    }
    if (modelIds.some((id) => id.length > MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.modelIdTooLong, {
        limit: MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH,
      });
    }
    if (plainKey === "") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiKeyRequired);
    }
    if (plainKey.length > MAX_PROVIDER_KEY_LENGTH) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiKeyTooLong, {
        count: plainKey.length,
        limit: MAX_PROVIDER_KEY_LENGTH,
      });
    }
    // note: A `!`-prefixed key would be run as a shell command by the review
    // runtime's config-value resolver (packages/shared/src/credential-key.ts) — the
    // same rule the runner's payload decoder enforces fail-closed.
    if (isCommandConfigKey(plainKey)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiKeyCommandPrefix);
    }
    try {
      const verified = await verifyProviderKey(
        { fetch: verifyFetch },
        providerId,
        plainKey,
        {
          baseUrl,
          api: api as (typeof CUSTOM_PROVIDER_API_IDS)[number],
          modelIds,
        },
      );
      if (!verified.ok) {
        return settingsVerifyFailResponse(c, repositoryLandingPath(gate), verified.reason);
      }
      await store.upsertCustomProvider(
        botWriteAuthority(gate),
        gate.app.id,
        { provider_id: providerId, base_url: baseUrl, api: api as (typeof CUSTOM_PROVIDER_API_IDS)[number], model_ids: modelIds },
        plainKey,
      );
    } catch (err) {
      logSettingsFailure("add_custom_provider", gate.app.id, err);
      if (err instanceof ProviderEndpointLockedError) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerEndpointLocked, {
          provider: providerId,
        });
      }
      if (err instanceof LegacyProviderIdInUseError) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerIdLegacyInUse, {
          provider: err.providerId,
          legacy: err.legacyProviderId,
        });
      }
      if (err instanceof InvalidCustomProviderError) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.customProviderDeclRejected);
      }
      if (err instanceof ProviderKeyLimitError) {
        return settingsKeyLimitResponse(c, repositoryLandingPath(gate), providerId);
      }
      return settingsStoreFailure(c, repositoryLandingPath(gate), err);
    }
    return settingsPostResponse(c, repositoryLandingPath(gate), `Declared custom provider ${providerId} for ${appDisplayName(gate.app)} — its key is stored encrypted and injected by environment variable name.`,
    );
  }
  if (op === "add-custom-provider-key") {
    const providerId = typeof form.provider_id === "string" ? form.provider_id.trim() : "";
    const plainKey = typeof form.key === "string" ? form.key.trim() : "";
    if (providerId === "") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerIdRequired);
    }
    if (!CUSTOM_PROVIDER_ID_PATTERN.test(providerId)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerIdInvalid);
    }
    if (plainKey === "") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiKeyRequired);
    }
    if (plainKey.length > MAX_PROVIDER_KEY_LENGTH) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiKeyTooLong, {
        count: plainKey.length,
        limit: MAX_PROVIDER_KEY_LENGTH,
      });
    }
    // note: A `!`-prefixed key would be run as a shell command by the review
    // runtime's config-value resolver (packages/shared/src/credential-key.ts).
    if (isCommandConfigKey(plainKey)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiKeyCommandPrefix);
    }
    try {
      const outcome = await appendDeclaredProviderKey(store, botWriteAuthority(gate), gate.app.id, providerId, plainKey);
      if (outcome.status === "undeclared") {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.customProviderUndeclared, {
          provider: providerId,
        });
      }
      if (outcome.status === "endpoint-locked") {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerEndpointLocked, {
          provider: providerId,
        });
      }
      if (outcome.status === "limit") {
        return settingsKeyLimitResponse(c, repositoryLandingPath(gate), providerId);
      }
      if (outcome.status === "rejected") {
        return settingsVerifyFailResponse(c, repositoryLandingPath(gate), outcome.reason);
      }
    } catch (err) {
      logSettingsFailure("add_custom_provider_key", gate.app.id, err);
      return settingsStoreFailure(c, repositoryLandingPath(gate), err);
    }
    return settingsPostResponse(
      c,
      repositoryLandingPath(gate),
      `Added another ${providerId} key for ${appDisplayName(gate.app)} — it is only ever shown masked.`,
    );
  }
  if (op === "add-template-provider") {
    const templateId = typeof form.template_id === "string" ? form.template_id.trim() : "";
    const accountId = typeof form.account_id === "string" ? form.account_id.trim() : "";
    const formBaseUrl = typeof form.base_url === "string" ? form.base_url.trim() : "";
    const plainKey = typeof form.key === "string" ? form.key.trim() : "";
    const template = PROVIDER_META[templateId];
    if (template === undefined || template.tier !== "template") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.templateUnknown);
    }
    // A catalog-only row is not materializable regardless of stored data: say
    // so before the legacy-availability refusal names a key collision.
    if (template.catalogOnly === true) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.templateApiUnsupported, {
        api: String(template.api ?? ""),
      });
    }
    const declaredCustomProviders = await store.listCustomProviders(gate.app.id);
    const storedDeclaration = declaredCustomProviders.find((p) => p.provider_id === templateId);
    const legacyCollision = await findLegacyProviderCollision(
      gate.db,
      gate.app.id,
      templateId,
      storedDeclaration === undefined ? "create" : "update",
    );
    if (legacyCollision !== null) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerIdLegacyInUse, {
        provider: templateId,
        legacy: legacyCollision,
      });
    }
    const requestedApi = typeof form.api === "string" ? form.api.trim() : "";
    const protocolOptions = template.protocols ?? [
      { api: template.api, baseUrl: template.baseUrl, models: template.models },
    ];
    const protocol =
      requestedApi === "" ? protocolOptions[0] : protocolOptions.find((option) => option.api === requestedApi);
    if (protocol === undefined) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.templateApiUnsupported, {
        api: requestedApi,
      });
    }
    const baseUrlTemplate = formBaseUrl !== "" ? formBaseUrl : protocol.baseUrl;
    if (baseUrlTemplate === null || baseUrlTemplate === "") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.templateIncomplete);
    }
    if (baseUrlTemplate.includes("{account_id}")) {
      if (accountId === "") {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.accountIdRequired);
      }
      if (!CLOUDFLARE_ACCOUNT_ID_PATTERN.test(accountId)) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.accountIdInvalid);
      }
    }
    if (PROVIDER_IDS.includes(templateId)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.templateIdBuiltin, { template: templateId });
    }
    const baseUrl = baseUrlTemplate.replace("{account_id}", accountId);
    if (!isValidCustomProviderBaseUrl(baseUrl)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.materializedBaseUrlInvalid);
    }
    if (baseUrl.length > MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.baseUrlTooLong, {
        count: baseUrl.length,
        limit: MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH,
      });
    }
    if (!CUSTOM_PROVIDER_API_IDS.includes(protocol.api as (typeof CUSTOM_PROVIDER_API_IDS)[number])) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.templateApiUnsupported, {
        api: String(protocol.api),
      });
    }
    const modelIds = [...protocol.models].slice(0, MAX_CUSTOM_PROVIDER_MODEL_IDS);
    if (modelIds.length === 0) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.templateNoModels);
    }
    if (modelIds.some((id) => id.length > MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.modelIdTooLong, {
        limit: MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH,
      });
    }
    if (plainKey === "") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiKeyRequired);
    }
    if (plainKey.length > MAX_PROVIDER_KEY_LENGTH) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiKeyTooLong, {
        count: plainKey.length,
        limit: MAX_PROVIDER_KEY_LENGTH,
      });
    }
    // note: A `!`-prefixed key would be run as a shell command by the review
    // runtime's config-value resolver (packages/shared/src/credential-key.ts) — the
    // same rule the runner's payload decoder enforces fail-closed.
    if (isCommandConfigKey(plainKey)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.apiKeyCommandPrefix);
    }
    if (
      storedDeclaration === undefined &&
      declaredCustomProviders.length >= MAX_CUSTOM_PROVIDER_COUNT
    ) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.templateMaterializeMax, {
        limit: MAX_CUSTOM_PROVIDER_COUNT,
      });
    }
    const declApi = storedDeclaration?.api ?? (protocol.api as (typeof CUSTOM_PROVIDER_API_IDS)[number]);
    const declModelIds = storedDeclaration?.model_ids ?? modelIds;
    try {
      const verified = await verifyProviderKey(
        { fetch: verifyFetch },
        templateId,
        plainKey,
        {
          baseUrl,
          api: declApi,
          modelIds: declModelIds,
        },
      );
      if (!verified.ok) {
        return settingsVerifyFailResponse(c, repositoryLandingPath(gate), verified.reason);
      }
      await store.upsertCustomProvider(
        botWriteAuthority(gate),
        gate.app.id,
        { provider_id: templateId, base_url: baseUrl, api: declApi, model_ids: declModelIds },
        plainKey,
      );
    } catch (err) {
      logSettingsFailure("add_template_provider", gate.app.id, err);
      if (err instanceof ProviderEndpointLockedError) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerEndpointLocked, {
          provider: templateId,
        });
      }
      if (err instanceof LegacyProviderIdInUseError) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerIdLegacyInUse, {
          provider: err.providerId,
          legacy: err.legacyProviderId,
        });
      }
      if (err instanceof InvalidCustomProviderError) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.customProviderDeclRejected);
      }
      if (err instanceof ProviderKeyLimitError) {
        return settingsKeyLimitResponse(c, repositoryLandingPath(gate), templateId);
      }
      return settingsStoreFailure(c, repositoryLandingPath(gate), err);
    }
    return settingsPostResponse(c, repositoryLandingPath(gate), `Materialized the ${template.label} template as custom provider ${templateId} for ${appDisplayName(gate.app)} — its key is stored encrypted and injected by environment variable name.`,
    );
  }
  if (op === "update-provider-models") {
    const providerId = typeof form.provider === "string" ? form.provider.trim() : "";
    const modelIds = parseModelChain(typeof form.model_ids === "string" ? form.model_ids : "");
    if (providerId === "") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerIdRequired);
    }
    if (!CUSTOM_PROVIDER_ID_PATTERN.test(providerId)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.providerIdInvalid);
    }
    if (modelIds.length === 0) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.modelIdsRequired);
    }
    if (modelIds.length > MAX_CUSTOM_PROVIDER_MODEL_IDS) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.modelIdsTooMany, {
        count: modelIds.length,
        limit: MAX_CUSTOM_PROVIDER_MODEL_IDS,
      });
    }
    if (modelIds.some((id) => id.length > MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH)) {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.modelIdTooLong, {
        limit: MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH,
      });
    }
    let statedMeta: CustomProviderModelsMeta | undefined;
    const rawMeta = form.models_meta;
    if (rawMeta !== undefined) {
      if (typeof rawMeta !== "string") {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.modelMetaMalformed);
      }
      if (rawMeta.trim() !== "") {
        const stated = parseCustomProviderModelsMeta(rawMeta, modelIds);
        if ("error" in stated) {
          return settings400Response(c, repositoryLandingPath(gate), stated.error, stated.params);
        }
        statedMeta = stated.meta;
      }
    }
    try {
      await store.updateCustomProviderModels(
        botWriteAuthority(gate),
        gate.app.id,
        providerId,
        modelIds,
        statedMeta,
      );
    } catch (err) {
      logSettingsFailure("update_provider_models", gate.app.id, err);
      if (err instanceof InvalidCustomProviderError) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.customProviderUndeclared, {
          provider: providerId,
        });
      }
      return settingsStoreFailure(c, repositoryLandingPath(gate), err);
    }
    return settingsPostResponse(
      c,
      repositoryLandingPath(gate),
      `Saved the ${providerId} model list for ${appDisplayName(gate.app)}.`,
    );
  }
  if (op === "sync-provider-models") {
    const providerId = typeof form.provider === "string" ? form.provider.trim() : "";
    try {
      const vocabulary = await loadDeclaredVocabulary(c, gate, store, providerId);
      if (!vocabulary.ok) return vocabulary.response;
      await store.updateCustomProviderModels(
        botWriteAuthority(gate),
        gate.app.id,
        providerId,
        vocabulary.models,
      );
      return settingsPostResponse(
        c,
        repositoryLandingPath(gate),
        `Synced ${vocabulary.models.length} models for ${providerId} from its endpoint for ${appDisplayName(gate.app)}.`,
      );
    } catch (err) {
      logSettingsFailure("sync_provider_models", gate.app.id, err);
      if (err instanceof InvalidCustomProviderError) {
        return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.customProviderUndeclared, {
          provider: providerId,
        });
      }
      return settingsStoreFailure(c, repositoryLandingPath(gate), err);
    }
  }
  if (op === "remove-custom-provider") {
    const providerId = typeof form.provider_id === "string" ? form.provider_id.trim() : "";
    let removed: boolean;
    try {
      removed = await store.removeCustomProvider(botWriteAuthority(gate), gate.app.id, providerId);
    } catch (err) {
      logSettingsFailure("remove_custom_provider", gate.app.id, err);
      return settingsStoreFailure(c, repositoryLandingPath(gate), err);
    }
    return settingsRemoveResponse(
      c,
      repositoryLandingPath(gate),
      removed,
      removed
        ? `Removed the custom provider ${providerId} from ${appDisplayName(gate.app)}.`
        : `No custom provider ${providerId === "" ? "(unspecified)" : providerId} on ${appDisplayName(gate.app)} — nothing changed.`,
    );
  }
  if (op === "save-sandbox-image") {
    const imageId = typeof form.sandbox_image_id === "string" ? form.sandbox_image_id.trim() : "";
    const image = getSandboxImage(imageId);
    if (!image || !image.enabled || image.runtime !== "omp") {
      return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.runtimeHarnessUnknown);
    }
    try {
      if (!(await createReviewBotsStore(gate.db).setSandboxImage(gate.app.id, image.id))) {
        return botArchivedResponse(c);
      }
    } catch (err) {
      logSettingsFailure("save_sandbox_image", gate.app.id, err);
      return settingsStoreFailure(c, repositoryLandingPath(gate), err);
    }
    return settingsPostResponse(c, repositoryLandingPath(gate), `Saved the ${image.id} runtime harness for ${appDisplayName(gate.app)}.`);
  }
  return settings400Response(c, repositoryLandingPath(gate), SETTINGS_400_KEYS.unknownOperation);
};

const appKeyDeleteRoute = async (c: DashboardContext) => {
  const gate = await requireAppSettings(c);
  if (!gate.ok) return gate.response;
  if (!canWriteBotScope(gate.app, gate.scope)) return botReadOnlyResponse(c);
  if (gate.app.archived) return botArchivedResponse(c);
  const form = await c.req.parseBody();
  const provider = typeof form.provider === "string" ? form.provider.trim() : "";
  const keyId = typeof form.key_id === "string" ? form.key_id.trim() : "";
  const store = createAppConfigStore(gate.db, c.env.DASHBOARD_ENCRYPTION_KEY);
  let removed: boolean;
  try {
    const declaredCustom = (await store.listCustomProviders(gate.app.id)).some(
      (row) => row.provider_id === provider,
    );
    removed = declaredCustom
      ? await store.deleteCustomProviderKey(botWriteAuthority(gate), gate.app.id, provider, keyId)
      : await store.deleteProviderKey(botWriteAuthority(gate), gate.app.id, provider, keyId);
  } catch (err) {
    logSettingsFailure("remove_key", gate.app.id, err);
    return settingsStoreFailure(c, repositoryLandingPath(gate), err);
  }
  return settingsRemoveResponse(
    c,
    repositoryLandingPath(gate),
    removed,
    removed
      ? `Removed the stored ${provider} key for ${appDisplayName(gate.app)}.`
      : `No stored ${provider === "" ? "(unspecified)" : provider} key on ${appDisplayName(gate.app)} — nothing changed.`,
  );
};

const INSIGHTS_REPO_PATTERN = /^[^/\s]+\/[^/\s]+$/;
const INSIGHTS_INCLUDE_VALUES = ["repos"] as const;

type InsightsParams =
  | {
      ok: true;
      windowDays: number;
      repoFilter?: { owner: string; repo: string };
      rawRepo?: string;
      includeRepos: boolean;
    }
  | { ok: false; reason: string };

function parseInsightsParams(query: { window?: string; repo?: string; include?: string }): InsightsParams {
  let windowDays = 30;
  const rawWindow = query.window;
  if (rawWindow !== undefined) {
    if (!/^\d+$/.test(rawWindow)) {
      return { ok: false, reason: "window must be a non-negative integer number of days" };
    }
    windowDays = Number(rawWindow);
  }

  let repoFilter: { owner: string; repo: string } | undefined;
  let rawRepo: string | undefined;
  const rawRepoParam = query.repo;
  if (rawRepoParam !== undefined) {
    if (!INSIGHTS_REPO_PATTERN.test(rawRepoParam)) {
      return { ok: false, reason: "repo must be owner/repo" };
    }
    rawRepo = rawRepoParam;
    const slash = rawRepoParam.indexOf("/");
    repoFilter = { owner: rawRepoParam.slice(0, slash), repo: rawRepoParam.slice(slash + 1) };
  }

  let includeRepos = false;
  const rawInclude = query.include;
  if (rawInclude !== undefined) {
    const parts = rawInclude.split(",").map((part) => part.trim());
    if (parts.length === 0 || parts.some((part) => !(INSIGHTS_INCLUDE_VALUES as readonly string[]).includes(part))) {
      return { ok: false, reason: "include must be a comma-separated list of: repos" };
    }
    includeRepos = parts.includes("repos");
  }

  return { ok: true, windowDays, repoFilter, rawRepo, includeRepos };
}

async function insightsSummaryJson(
  c: DashboardContext,
  params: Extract<InsightsParams, { ok: true }>,
  scope: LedgerScope,
  db: DashboardDb,
): Promise<Response> {
  const insights = await createInsightsStore(db, {
    windowDays: params.windowDays,
    repo: params.repoFilter,
    includeRepos: params.includeRepos,
    ...scope,
  });
  return c.json({
    window_days: clampWindow(params.windowDays),
    ...(scope.kind === "workspace" && params.repoFilter !== undefined ? { repo: params.rawRepo } : {}),
    reviews_total: insights.reviewsTotal,
    findings_by_severity: insights.findingsBySeverity,
    verdict_distribution: insights.verdictDistribution,
    weekly_trend: insights.weeklyTrend,
    daily_trend: insights.dailyTrend,
    findings_distribution: insights.findingsDistribution,
    repos: insights.repos,
    quality_metrics: insights.qualityMetrics,
    calibration: insights.calibration,
  });
}

const targetInsightsRoute = async (c: DashboardContext) => {
  const gate = await requireTargetManagerJson(c);
  if (!gate.ok) return gate.response;
  const params = parseInsightsParams({
    window: c.req.query("window"),
    repo: c.req.query("repo"),
    include: c.req.query("include"),
  });
  if (!params.ok) return c.json({ error: params.reason }, 400);
  return insightsSummaryJson(c, params, gate.scope, sessionForRead(gate.db, readD1Bookmark(c)));
};

const targetTokenUsageRoute = async (c: DashboardContext) => {
  const gate = await requireTargetManagerJson(c);
  if (!gate.ok) return gate.response;
  const params = parseInsightsParams({ window: c.req.query("window") });
  if (!params.ok) return c.json({ error: params.reason }, 400);
  return c.json(
    await readTokenUsage(sessionForRead(gate.db, readD1Bookmark(c)), gate.scope, {
      windowDays: params.windowDays,
    }),
  );
};

async function requireWorkspaceManagerJson(
  c: DashboardContext,
): Promise<
  | { ok: true; scope: LedgerScope; db: DashboardDb; store: ReturnType<typeof createReviewBotsStore> }
  | { ok: false; response: Response }
> {
  const member = await requireMember(c);
  if (!member.ok) return member;
  if (!canManageApp(member.scope)) return { ok: false, response: c.json({ error: "forbidden" }, 403) };
  return {
    ok: true,
    scope: { kind: "workspace", workspaceId: member.scope.workspaceId },
    db: member.db,
    store: createReviewBotsStore(member.db),
  };
}

const workspaceInsightsRoute = async (c: DashboardContext) => {
  const gate = await requireWorkspaceManagerJson(c);
  if (!gate.ok) return gate.response;
  const params = parseInsightsParams({
    window: c.req.query("window"),
    repo: c.req.query("repo"),
    include: c.req.query("include"),
  });
  if (!params.ok) return c.json({ error: params.reason }, 400);
  return insightsSummaryJson(c, params, gate.scope, sessionForRead(gate.db, readD1Bookmark(c)));
};

const workspaceTokenUsageRoute = async (c: DashboardContext) => {
  const gate = await requireWorkspaceManagerJson(c);
  if (!gate.ok) return gate.response;
  const params = parseInsightsParams({ window: c.req.query("window"), repo: c.req.query("repo") });
  if (!params.ok) return c.json({ error: params.reason }, 400);
  return c.json(
    await readTokenUsage(sessionForRead(gate.db, readD1Bookmark(c)), gate.scope, {
      windowDays: params.windowDays,
      repo: params.repoFilter,
    }),
  );
};

async function requireTargetManagerJson(
  c: DashboardContext,
): Promise<
  | {
      ok: true;
      target: ReviewTargetRow;
      scope: Extract<LedgerScope, { kind: "target" }>;
      db: DashboardDb;
      store: ReturnType<typeof createReviewBotsStore>;
    }
  | { ok: false; response: Response }
> {
  const member = await requireMember(c);
  if (!member.ok) return member;
  const target = await createTargetsStore(member.db).getInWorkspace(
    member.scope.workspaceId,
    c.req.param("targetId") ?? "",
  );
  if (!target) return { ok: false, response: c.json({ error: "unknown target" }, 404) };
  if (!canManageApp(member.scope)) return { ok: false, response: c.json({ error: "forbidden" }, 403) };
  return {
    ok: true,
    target,
    scope: { kind: "target", targetId: target.id, workspaceId: member.scope.workspaceId },
    db: member.db,
    store: createReviewBotsStore(member.db),
  };
}

/**
 * The installations `workspaceId` may ACT ON — the authorization scope every
 * reader that walks GitHub needs, so keep it a narrow read: the repository
 * walker mints installation tokens from whatever it returns.
 *
 * The source is the workspace's own INSTALLATION FACT (`workspace_installations`,
 * written by attach/connect) plus the compatibility fact older rows carry: its
 * live legacy bindings. The legacy binding marks the installation `legacy`
 * because it admits every repository of that installation installation-wide;
 * an attachment does not. A legacy binding held by another live workspace
 * excludes the installation elsewhere (the walk filters it), so it can never
 * enter this scope.
 */
async function installationsVisibleTo(
  apps: ReturnType<typeof createReviewBotsStore>,
  app: Pick<GithubAppRow, "id" | "scope" | "workspace_id">,
  workspaceId: string,
): Promise<Array<{ installation_id: number; legacy: boolean }>> {
  const [attached, bound, owned] = await Promise.all([
    apps.listWorkspaceInstallationIds(app.id, workspaceId),
    apps.listInstallationsBoundTo(app.id, workspaceId),
    // The App's OWNER keeps its history-wide walk: ownership admits every
    // repository of the App, and the migration deliberately backfills no
    // installation fact for the owner (its scope never depended on one).
    app.workspace_id === workspaceId
      ? apps.listInstallationsClaimedOrUnclaimed(app.id, workspaceId)
      : Promise.resolve([]),
  ]);
  const boundIds = new Set(bound.map((row) => row.installation_id));
  const ids = new Set<number>(attached);
  for (const row of owned) {
    ids.add(row.installation_id);
    if (row.bound_workspace_id === workspaceId) boundIds.add(row.installation_id);
  }
  for (const installationId of boundIds) ids.add(installationId);
  return [...ids]
    .sort((left, right) => left - right)
    .map((installationId) => ({ installation_id: installationId, legacy: boundIds.has(installationId) }));
}

export type ViewerRelation = "both" | "created" | "installed";

type AppDetailChainCapability = { can_edit_chain: boolean };

function chainCapabilityOf(scope: WorkspaceScope, installed: boolean): AppDetailChainCapability {
  return { can_edit_chain: installed && canManageApp(scope) };
}

function viewerRelationOf(owned: boolean, reachedOtherwise: boolean): ViewerRelation {
  if (!owned) return "installed";
  return reachedOtherwise ? "both" : "created";
}

async function rpPerCreditRead(db: DashboardDb, workspaceId: string): Promise<number> {
  const now = new Date();
  const profile = await resolveWorkspaceQuotaProfile(db, workspaceId, quotaMonth(now).month, now.toISOString());
  return profile.rpPerCredit;
}

/**
 * One chain row of the App detail's `bots` tab. Only what the VIEWER may see:
 * the bot's own ceiling never leaves the server, and its default selector and
 * runtime harness are withheld once the bot is no longer available here (or is
 * archived) — the mount and its recorded spend stay.
 */
export type AppChainEntry = {
  position: number;
  bot_id: string;
  name: string;
  description: string | null;
  provider_workspace: string;
  owned: boolean;
  available: boolean;
  scope: BotScope;
  multiplier: number;
  month_used_rp: number;
  effective_monthly_rp: number | null;
  archived: boolean;
  default_chain: string | null;
  runtime: string | null;
};

async function appChainRead(
  db: DashboardDb,
  appId: string,
  workspaceId: string,
): Promise<AppChainEntry[]> {
  const chains = await createReviewBotsStore(db).listInstallChainBots(workspaceId);
  const chain = chains.get(appId) ?? [];
  if (chain.length === 0) return [];
  const month = quotaMonth(new Date());
  const spendRows = (
    await db
      .prepare(
        `SELECT bot_id, COALESCE(SUM(rp), 0) AS total FROM usage_events
          WHERE workspace_id = ?1 AND occurred_at >= ?2 AND occurred_at < ?3 AND bot_id IS NOT NULL
          GROUP BY bot_id`,
      )
      .bind(workspaceId, month.startIso, month.endIso)
      .all<{ bot_id: string; total: number }>()
  ).results;
  const spend = new Map(spendRows.map((row) => [row.bot_id, Number(row.total)]));
  return chain.map((bot) => ({
    position: bot.position,
    bot_id: bot.botId,
    name: bot.name,
    description: bot.description,
    provider_workspace: bot.providerWorkspace,
    owned: bot.owned,
    available: bot.available,
    scope: bot.scope,
    multiplier: bot.multiplier,
    month_used_rp: spend.get(bot.botId) ?? 0,
    effective_monthly_rp: bot.effectiveMonthlyRp,
    archived: bot.archived,
    default_chain: bot.defaultChain,
    runtime: bot.runtime,
  }));
}

const BIND_STATE_COOKIE = "__Host-mstar-bind-state";
const BIND_STATE_MAX_AGE_SEC = 600;
const BIND_STATE_KIND = "installation-bind";

type BindStatePayload = {
  kind: typeof BIND_STATE_KIND;
  nonce: string;
  login: string;
  workspaceId: string;
  botId: string;
  githubAppId: number;
  installationId: number;
  returnTo: string;
  exp: number;
};

async function readBindState(
  cookieValue: string,
  stateParam: string | undefined,
  secret: string,
): Promise<BindStatePayload | null> {
  if (!stateParam) return null;
  const enc = new TextEncoder();
  if (!timingSafeEqual(enc.encode(cookieValue), enc.encode(stateParam))) return null;
  const raw = await verifyValue(cookieValue, secret);
  if (raw === null) return null;
  let payload: Partial<BindStatePayload>;
  try {
    payload = JSON.parse(raw) as Partial<BindStatePayload>;
  } catch {
    return null;
  }
  if (payload.kind !== BIND_STATE_KIND) return null;
  if (typeof payload.exp !== "number" || payload.exp <= Math.floor(Date.now() / 1000)) return null;
  if (
    typeof payload.login !== "string" ||
    typeof payload.workspaceId !== "string" ||
    typeof payload.botId !== "string" ||
    typeof payload.githubAppId !== "number" ||
    !Number.isSafeInteger(payload.githubAppId) ||
    payload.githubAppId <= 0 ||
    typeof payload.installationId !== "number" ||
    typeof payload.returnTo !== "string" ||
    !payload.returnTo.startsWith("/dashboard/")
  ) {
    return null;
  }
  return payload as BindStatePayload;
}

const APP_USER_STATE_COOKIE = "__Host-mstar-app-user-state";
const APP_USER_STATE_MAX_AGE_SEC = 600;
const APP_USER_STATE_KIND = "app-user";
/** The most repositories one signed repository authorization may carry. */
export const APP_USER_STATE_MAX_REPOS = 25;

/** A positive safe integer, the shape every id in the state must have. */
function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Single-OAuth setup admit ticket: the `attach` callback signs the admin-only,
 * unoccupied repository snapshot into this cookie; onboarding reads it once and
 * completes against the same signed proof without a second OAuth round trip.
 */
export const SETUP_ADMIT_COOKIE = "__Host-mstar-setup-admit";
export const SETUP_ADMIT_MAX_AGE_SEC = 300;
/** Larger serializations degrade to a compact fallback marker, never a truncated list. */
export const SETUP_ADMIT_MAX_COOKIE_BYTES = 4096;
const SETUP_ADMIT_KIND = "setup-admit";

export type SetupAdmitRepository = {
  repo_id: number;
  owner: string;
  name: string;
  alreadyAdded: boolean;
};

export type SetupAdmitTicket = {
  login: string;
  workspaceId: string;
  appId: string;
  githubAppId: number;
  installationId: number;
  exp: number;
  adminRepoIds: number[];
  repositories: SetupAdmitRepository[];
  excludedNonAdminCount: number;
  excludedOtherWorkspaceCount: number;
  fallbackRequired: boolean;
};

type SetupAdmitPayload = SetupAdmitTicket & { kind: typeof SETUP_ADMIT_KIND };

export type SetupAdmitTicketRead =
  | { status: "valid"; ticket: SetupAdmitTicket }
  | { status: "expired"; ticket: SetupAdmitTicket }
  | { status: "invalid" };

function parseSetupAdmitRepository(value: unknown): SetupAdmitRepository | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    !isPositiveSafeInteger(row.repo_id) ||
    typeof row.owner !== "string" ||
    row.owner === "" ||
    typeof row.name !== "string" ||
    row.name === "" ||
    typeof row.alreadyAdded !== "boolean"
  ) {
    return null;
  }
  return { repo_id: row.repo_id, owner: row.owner, name: row.name, alreadyAdded: row.alreadyAdded };
}

export async function encodeSetupAdmitCookie(
  input: Omit<SetupAdmitTicket, "fallbackRequired">,
  secret: string,
  fallbackRequired: boolean = false,
): Promise<string> {
  const payload: SetupAdmitPayload = { kind: SETUP_ADMIT_KIND, ...input, fallbackRequired };
  const serialized = serializeCookie(
    SETUP_ADMIT_COOKIE,
    await signValue(JSON.stringify(payload), secret),
    SETUP_ADMIT_MAX_AGE_SEC,
  );
  if (!fallbackRequired && new TextEncoder().encode(serialized).byteLength <= SETUP_ADMIT_MAX_COOKIE_BYTES) {
    return serialized;
  }
  const compact: SetupAdmitPayload = {
    kind: SETUP_ADMIT_KIND,
    login: payload.login,
    workspaceId: payload.workspaceId,
    appId: payload.appId,
    githubAppId: payload.githubAppId,
    installationId: payload.installationId,
    exp: payload.exp,
    adminRepoIds: [],
    repositories: [],
    excludedNonAdminCount: payload.excludedNonAdminCount,
    excludedOtherWorkspaceCount: payload.excludedOtherWorkspaceCount,
    fallbackRequired: true,
  };
  return serializeCookie(
    SETUP_ADMIT_COOKIE,
    await signValue(JSON.stringify(compact), secret),
    SETUP_ADMIT_MAX_AGE_SEC,
  );
}

export async function readSetupAdmitTicket(
  cookieValue: string | undefined,
  secret: string,
  nowMs: number = Date.now(),
): Promise<SetupAdmitTicketRead> {
  if (cookieValue === undefined || cookieValue === "") return { status: "invalid" };
  const raw = await verifyValue(cookieValue, secret);
  if (raw === null) return { status: "invalid" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "invalid" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { status: "invalid" };
  }
  const row = parsed as Record<string, unknown>;
  if (
    row.kind !== SETUP_ADMIT_KIND ||
    typeof row.login !== "string" ||
    row.login === "" ||
    typeof row.workspaceId !== "string" ||
    row.workspaceId === "" ||
    typeof row.appId !== "string" ||
    row.appId === "" ||
    !isPositiveSafeInteger(row.githubAppId) ||
    !isPositiveSafeInteger(row.installationId) ||
    typeof row.exp !== "number" ||
    !Number.isFinite(row.exp) ||
    typeof row.excludedNonAdminCount !== "number" ||
    !Number.isSafeInteger(row.excludedNonAdminCount) ||
    row.excludedNonAdminCount < 0 ||
    typeof row.excludedOtherWorkspaceCount !== "number" ||
    !Number.isSafeInteger(row.excludedOtherWorkspaceCount) ||
    row.excludedOtherWorkspaceCount < 0 ||
    (row.fallbackRequired !== undefined && typeof row.fallbackRequired !== "boolean") ||
    !Array.isArray(row.adminRepoIds) ||
    !Array.isArray(row.repositories)
  ) {
    return { status: "invalid" };
  }
  const adminRepoIds: number[] = [];
  for (const value of row.adminRepoIds) {
    if (!isPositiveSafeInteger(value) || adminRepoIds.includes(value)) return { status: "invalid" };
    adminRepoIds.push(value);
  }
  const repositories: SetupAdmitRepository[] = [];
  const seen = new Set<number>();
  for (const value of row.repositories) {
    const repository = parseSetupAdmitRepository(value);
    if (repository === null || seen.has(repository.repo_id)) return { status: "invalid" };
    seen.add(repository.repo_id);
    repositories.push(repository);
  }
  const ticket: SetupAdmitTicket = {
    login: row.login,
    workspaceId: row.workspaceId,
    appId: row.appId,
    githubAppId: row.githubAppId,
    installationId: row.installationId,
    exp: row.exp,
    adminRepoIds,
    repositories,
    excludedNonAdminCount: row.excludedNonAdminCount,
    excludedOtherWorkspaceCount: row.excludedOtherWorkspaceCount,
    fallbackRequired: row.fallbackRequired === true,
  };
  return row.exp <= Math.floor(nowMs / 1000)
    ? { status: "expired", ticket }
    : { status: "valid", ticket };
}

/**
 * What an App-user authorization was started FOR. There is no free-form
 * landing URL: the callback derives its destination from these signed fields,
 * so a tampered state can never redirect the browser elsewhere.
 *
 * - `attach` records one installation the caller confirmed in the setup flow;
 *   it never claims a repository.
 * - `connect` attaches every installation of this App GitHub says the caller
 *   can reach.
 * - `add-repositories` carries the repositories the caller selected; each pair
 *   is `[repository id, installation id]`, 1–25 unique repositories, and the
 *   callback still re-proves every one of them with GitHub.
 */
export type AppUserIntent =
  | { intent: "attach"; installationId: number }
  | { intent: "connect" }
  | { intent: "add-repositories"; repos: Array<[repoId: number, installationId: number]> };

/**
 * The App user authorization's signed state. `appId` is the `github_apps` row
 * id; `githubAppId` is the numeric id the claimable-App read takes as its
 * second argument.
 */
export type AppUserStatePayload = {
  kind: typeof APP_USER_STATE_KIND;
  nonce: string;
  login: string;
  workspaceId: string;
  appId: string;
  githubAppId: number;
  exp: number;
} & AppUserIntent;

/**
 * Verifying reader of {@link AppUserStatePayload}, `readBindState`'s twin.
 * `reason` tells the two null cases apart: a cookie/param difference is a
 * mismatch, while a payload that verified but carries an elapsed `exp` is an
 * expiry — the operator log names which. Each intent is validated field by
 * field; an unknown intent or a repository list outside 1–25 unique pairs is a
 * mismatch, never something the callback tries to interpret.
 */
export type AppUserStateRead =
  | { ok: true; state: AppUserStatePayload }
  | { ok: false; reason: "state_mismatch" | "state_expired" };

export async function readAppUserState(
  cookieValue: string | undefined,
  stateParam: string | undefined,
  secret: string,
): Promise<AppUserStateRead> {
  const mismatch = { ok: false, reason: "state_mismatch" } as const;
  if (cookieValue === undefined || stateParam === undefined) return mismatch;
  const enc = new TextEncoder();
  if (!timingSafeEqual(enc.encode(cookieValue), enc.encode(stateParam))) return mismatch;
  const raw = await verifyValue(cookieValue, secret);
  if (raw === null) return mismatch;
  let payload: Partial<AppUserStatePayload>;
  try {
    payload = JSON.parse(raw) as Partial<AppUserStatePayload>;
  } catch {
    return mismatch;
  }
  if (payload.kind !== APP_USER_STATE_KIND) return mismatch;
  if (
    typeof payload.appId !== "string" ||
    payload.appId === "" ||
    !isPositiveSafeInteger(payload.githubAppId) ||
    typeof payload.workspaceId !== "string" ||
    payload.workspaceId === "" ||
    typeof payload.login !== "string" ||
    payload.login === "" ||
    typeof payload.nonce !== "string" ||
    typeof payload.exp !== "number"
  ) {
    return mismatch;
  }
  let intent: AppUserIntent;
  if (payload.intent === "attach") {
    if (!isPositiveSafeInteger(payload.installationId)) return mismatch;
    intent = { intent: "attach", installationId: payload.installationId };
  } else if (payload.intent === "connect") {
    intent = { intent: "connect" };
  } else if (payload.intent === "add-repositories") {
    const repos = payload.repos;
    if (!Array.isArray(repos) || repos.length < 1 || repos.length > APP_USER_STATE_MAX_REPOS) {
      return mismatch;
    }
    const seen = new Set<number>();
    const pairs: Array<[number, number]> = [];
    for (const entry of repos as unknown[]) {
      if (!Array.isArray(entry) || entry.length !== 2) return mismatch;
      const [repoId, installationId] = entry as unknown[];
      if (!isPositiveSafeInteger(repoId) || !isPositiveSafeInteger(installationId)) return mismatch;
      if (seen.has(repoId)) return mismatch;
      seen.add(repoId);
      pairs.push([repoId, installationId]);
    }
    intent = { intent: "add-repositories", repos: pairs };
  } else {
    return mismatch;
  }
  if (payload.exp <= Math.floor(Date.now() / 1000)) return { ok: false, reason: "state_expired" };
  return {
    ok: true,
    state: {
      kind: APP_USER_STATE_KIND,
      nonce: payload.nonce,
      login: payload.login,
      workspaceId: payload.workspaceId,
      appId: payload.appId,
      githubAppId: payload.githubAppId,
      exp: payload.exp,
      ...intent,
    },
  };
}

/**
 * Mint the App user authorization state — the authorization start's cookie.
 * There is no result URL in the payload: `attach`/`connect` land on the
 * workspace's Apps page, and an `add-repositories` callback renders its own
 * result page. The cookie expires the moment the callback answers (one-time use
 * rides the cookie and GitHub's single-use `code`, not a nonce store).
 *
 * The authorize URL carries the APP's own OAuth `client_id`, never the
 * dashboard's: the callback exchanges the code with that App's
 * `client_id`/`client_secret`, and GitHub refuses a code minted for another
 * client. `null` means the App stores no client id, so no authorization can
 * start — the caller refuses (409 `credentials_incomplete`) rather than
 * falling back to the global id.
 */
export async function mintAppUserState(
  c: DashboardContext,
  secrets: DashboardOAuthSecrets,
  input: {
    login: string;
    workspaceId: string;
    app: Pick<GithubAppTenantRow, "id" | "github_app_id" | "client_id">;
  } & AppUserIntent,
): Promise<{ authorizeUrl: string } | null> {
  if (input.app.client_id === null) return null;
  const payload: AppUserStatePayload = {
    kind: APP_USER_STATE_KIND,
    nonce: randomToken(),
    login: input.login,
    workspaceId: input.workspaceId,
    appId: input.app.id,
    githubAppId: input.app.github_app_id,
    exp: Math.floor(Date.now() / 1000) + APP_USER_STATE_MAX_AGE_SEC,
    ...(input.intent === "attach"
      ? { intent: "attach" as const, installationId: input.installationId }
      : input.intent === "connect"
        ? { intent: "connect" as const }
        : { intent: "add-repositories" as const, repos: input.repos }),
  };
  const state = await signValue(JSON.stringify(payload), secrets.sessionSecret);
  c.header("Set-Cookie", serializeCookie(APP_USER_STATE_COOKIE, state, APP_USER_STATE_MAX_AGE_SEC));
  const callbackUri = `${new URL(c.req.url).origin}/dashboard/oauth/app-callback`;
  return { authorizeUrl: buildAppAuthorizeUrl(input.app.client_id, callbackUri, state) };
}

type InstallationNotice = "appUnavailable" | "managerRequired" | "invalidSelection" |
  "connectionRequired" | "botNotReady" | "botNotConfigured" | "botUnavailable" | "chainTooLarge" |
  "sharedBotNotInPlan" | "readFailed" | "saveFailed";

function installationError(c: DashboardContext, notice: InstallationNotice, status: 400 | 403 | 404 | 409 | 503,
  error?: string, extra?: Record<string, unknown>): Response {
  const key = `apps.installation.${notice}` as const;
  return c.json({ ...(error === undefined ? {} : { error }), key, message: t("en", key), ...extra }, status);
}

type AppChainSaveResponse =
  | {
      saved: true;
      refresh_needed: false;
      chain: AppChainEntry[];
      installation: AppInstallationProjection;
      shared_bot_allowed: boolean;
      shared_bot_eligibility: FreeSharedBotEligibility;
    }
  | {
      saved: true;
      refresh_needed: true;
      key: "apps.installation.savedRefreshNeeded";
      message: string;
    };

const appChainRoute = async (c: DashboardContext): Promise<Response> => {
  c.header("Cache-Control", "private, no-store");
  try {
    const member = await requireMember(c);
    if (!member.ok) return member.response;
    if (!canManageApp(member.scope)) return installationError(c, "managerRequired", 403);
    const body = (await c.req.json().catch(() => null)) as { botIds?: unknown; confirmInstallation?: unknown } | null;
    const botIds = body?.botIds;
    const confirm = body?.confirmInstallation === true;
    if ((body?.confirmInstallation !== undefined && typeof body.confirmInstallation !== "boolean") ||
        !Array.isArray(botIds) || botIds.length > INSTALL_CHAIN_WIRE_MAX_BOTS ||
        !botIds.every((id): id is string => typeof id === "string" && id.trim() !== "") ||
        new Set(botIds).size !== botIds.length || (confirm && botIds.length === 0)) {
      return installationError(c, "invalidSelection", 400);
    }
    const apps = createReviewBotsStore(member.db);
    const app = await resolveScopedApp(apps, c.req.param("appId") ?? "", member.scope);
    if (!app) return installationError(c, "appUnavailable", 404);
    const now = new Date();
    const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
    const plan = await resolveWorkspacePlan(member.db, member.scope.workspaceId, mode, {
      includeAppCaps: false,
      now,
    });
    const eligibility = await resolveSharedBotEligibilityForPlan(
      member.db,
      member.scope.workspaceId,
      plan,
      mode,
      now,
    );
    const outcome = await apps.replaceInstallChain({
      appId: app.id, workspaceId: member.scope.workspaceId, botIds, sharedBotEligibility: eligibility,
      ...(confirm ? { confirmInstallation: true, actorUserId: member.user.id } : { confirmInstallation: false }),
    });
    switch (outcome) {
      case "not_installer": return installationError(c, "appUnavailable", 404);
      case "not_manager": return installationError(c, "managerRequired", 403);
      case "not_connected": return installationError(c, "connectionRequired", 409);
      case "invalid_selection": return installationError(c, "invalidSelection", 400);
      case "bot_not_ready":
        return confirm ? installationError(c, "botNotReady", 409) : installationError(c, "botNotConfigured", 409);
      case "bot_unavailable":
        return confirm ? installationError(c, "botNotReady", 409) : installationError(c, "botUnavailable", 400);
      case "chain_too_large": return installationError(c, "chainTooLarge", 400,
        "the chain's combined multiplier is priced above what this workspace can be served");
      case "shared_bot_not_in_plan": return installationError(c, "sharedBotNotInPlan", 400, "shared_bot_not_in_plan", {
        shared_bot_allowed: eligibility.allowed,
        shared_bot_eligibility: eligibility,
      });
      case "ok": break;
      default: {
        const exhaustive: never = outcome;
        return exhaustive;
      }
    }
    let response: AppChainSaveResponse;
    try {
      const chain = await appChainRead(member.db, app.id, member.scope.workspaceId);
      const facts = (await apps.readInstallationSetupFacts(member.scope.workspaceId)).get(app.id);
      if (!facts) throw new Error("installation no longer readable");
      const readiness = await readBotSetupReadiness(member.db, member.scope.workspaceId, facts.botIds);
      response = {
        saved: true,
        refresh_needed: false,
        chain,
        installation: installationProjection(facts, readiness),
        shared_bot_allowed: eligibility.allowed,
        shared_bot_eligibility: eligibility,
      };
    } catch {
      response = { saved: true, refresh_needed: true, key: "apps.installation.savedRefreshNeeded",
        message: t("en", "apps.installation.savedRefreshNeeded") };
    }
    return c.json(response);
  } catch {
    return installationError(c, "saveFailed", 503);
  }
};

const setupAdmitStateRoute = async (c: DashboardContext): Promise<Response> => {
  c.header("Cache-Control", "private, no-store");
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  const githubAppId = parseGithubAppId(c.req.query("app") ?? "");
  const installationRaw = c.req.query("installation") ?? "";
  const installationId = /^[0-9]+$/.test(installationRaw) ? Number(installationRaw) : NaN;
  if (githubAppId === null || !isPositiveSafeInteger(installationId)) {
    return c.json({ error: "invalid_request" }, 400);
  }
  const read = await readSetupAdmitTicket(getCookie(c, SETUP_ADMIT_COOKIE), secrets.sessionSecret);
  if (read.status === "invalid") return c.json({ error: "invalid_setup_ticket" }, 401);
  const ticket = read.ticket;
  if (
    ticket.login.toLowerCase() !== member.session.login.toLowerCase() ||
    ticket.workspaceId !== member.scope.workspaceId
  ) {
    return c.json({ error: "invalid_setup_ticket" }, 403);
  }
  if (ticket.githubAppId !== githubAppId || ticket.installationId !== installationId) {
    return c.json({ error: "invalid_setup_ticket" }, 400);
  }
  const apps = createReviewBotsStore(member.db);
  const app = await apps.getClaimableAppById(
    ticket.appId,
    ticket.githubAppId,
    member.scope.workspaceId,
  );
  if (app === null) return c.json({ error: "invalid_setup_ticket" }, 403);
  const status =
    read.status === "expired" ? "expired" : ticket.fallbackRequired ? "fallback_required" : "ready";
  return c.json({
    status,
    repositories: ticket.repositories,
    excludedNonAdminCount: ticket.excludedNonAdminCount,
    excludedOtherWorkspaceCount: ticket.excludedOtherWorkspaceCount,
    precheckDefault: ticket.repositories.length <= 5,
  });
};

const setupCompleteRoute = async (c: DashboardContext): Promise<Response> => {
  c.header("Cache-Control", "private, no-store");
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    githubAppId?: unknown;
    installationId?: unknown;
    botIds?: unknown;
    repoIds?: unknown;
  } | null;
  const githubAppId = body?.githubAppId;
  const installationId = body?.installationId;
  const rawBotIds = body?.botIds;
  const rawRepoIds = body?.repoIds;
  if (
    !isPositiveSafeInteger(githubAppId) ||
    !isPositiveSafeInteger(installationId) ||
    !Array.isArray(rawBotIds) ||
    rawBotIds.length === 0 ||
    rawBotIds.length > INSTALL_CHAIN_WIRE_MAX_BOTS ||
    !rawBotIds.every((id): id is string => typeof id === "string" && id.trim() !== "") ||
    new Set(rawBotIds).size !== rawBotIds.length ||
    !Array.isArray(rawRepoIds) ||
    rawRepoIds.length === 0 ||
    !rawRepoIds.every((id): id is number => isPositiveSafeInteger(id)) ||
    new Set(rawRepoIds).size !== rawRepoIds.length
  ) {
    return c.json({ error: "invalid_request" }, 400);
  }
  const botIds = rawBotIds as string[];
  const repoIds = rawRepoIds as number[];
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  const read = await readSetupAdmitTicket(getCookie(c, SETUP_ADMIT_COOKIE), secrets.sessionSecret);
  if (read.status === "invalid") return c.json({ error: "invalid_setup_ticket" }, 401);
  const ticket = read.ticket;
  if (
    ticket.login.toLowerCase() !== member.session.login.toLowerCase() ||
    ticket.workspaceId !== member.scope.workspaceId
  ) {
    return c.json({ error: "invalid_setup_ticket" }, 403);
  }
  if (ticket.githubAppId !== githubAppId || ticket.installationId !== installationId) {
    return c.json({ error: "invalid_setup_ticket" }, 400);
  }
  if (read.status === "expired") return c.json({ error: "setup_ticket_expired" }, 400);
  if (ticket.fallbackRequired) return c.json({ error: "setup_fallback_required" }, 409);
  const adminRepoIds = new Set(ticket.adminRepoIds);
  const repoMeta = new Map(ticket.repositories.map((repository) => [repository.repo_id, repository]));
  for (const repoId of repoIds) {
    if (!adminRepoIds.has(repoId) || !repoMeta.has(repoId)) {
      return c.json({ error: "repo_not_admitted" }, 403);
    }
  }
  const apps = createReviewBotsStore(member.db);
  const app = await apps.getClaimableAppById(ticket.appId, githubAppId, member.scope.workspaceId);
  if (app === null) return c.json({ error: "unknown app" }, 404);
  const now = new Date();
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const plan = await resolveWorkspacePlan(member.db, member.scope.workspaceId, mode, {
    includeAppCaps: false,
    now,
  });
  const eligibility = await resolveSharedBotEligibilityForPlan(
    member.db,
    member.scope.workspaceId,
    plan,
    mode,
    now,
  );
  const created: Array<{
    target_id: string;
    repo_id: number;
    repo_owner: string;
    repo_name: string;
  }> = [];
  const duplicates: Array<{ repo_id: number; owner: string; name: string }> = [];
  const refused: Array<{ repo_id: number; owner: string; name: string; reason: string }> = [];
  for (const repoId of repoIds) {
    const repository = repoMeta.get(repoId);
    if (repository === undefined) return c.json({ error: "repo_not_admitted" }, 403);
    let outcome: GuardedCreateOutcome;
    try {
      outcome = await apps.createAdmittedTarget({
        appId: app.id,
        installationId,
        workspaceId: member.scope.workspaceId,
        actorUserId: member.user.id,
        actorLogin: member.session.login,
        repo: { repoId, owner: repository.owner, name: repository.name },
        mode,
        recheckAppClaimability: true,
        repositoryProven: true,
      });
    } catch (err) {
      logSettingsFailure("setup_complete_target", app.id, err);
      return c.json({ error: "complete_failed" }, 500);
    }
    if (outcome.outcome === "created") {
      created.push({
        target_id: outcome.target.id,
        repo_id: repoId,
        repo_owner: repository.owner,
        repo_name: repository.name,
      });
    } else if (outcome.outcome === "duplicate") {
      duplicates.push({ repo_id: repoId, owner: repository.owner, name: repository.name });
    } else if (outcome.outcome === "not_manager") {
      return c.json({ error: "forbidden" }, 403);
    } else if (outcome.outcome === "app_unavailable") {
      return c.json({ error: "app_unavailable" }, 404);
    } else {
      refused.push({
        repo_id: repoId,
        owner: repository.owner,
        name: repository.name,
        reason: outcome.outcome,
      });
    }
  }
  let chainOutcome: ReplaceInstallChainOutcome;
  try {
    chainOutcome = await apps.replaceInstallChain({
      appId: app.id,
      workspaceId: member.scope.workspaceId,
      botIds,
      sharedBotEligibility: eligibility,
      confirmInstallation: true,
      actorUserId: member.user.id,
    });
  } catch (err) {
    logSettingsFailure("setup_complete_chain", app.id, err);
    return c.json({ error: "complete_failed" }, 500);
  }
  if (chainOutcome !== "ok") {
    switch (chainOutcome) {
      case "not_manager":
        return c.json({ error: "forbidden" }, 403);
      case "not_installer":
        return c.json({ error: "unknown_app" }, 404);
      case "not_connected":
        return c.json({ error: "not_connected" }, 409);
      case "invalid_selection":
        return c.json({ error: "invalid_selection" }, 400);
      case "bot_not_ready":
      case "bot_unavailable":
        return c.json({ error: "bot_not_ready" }, 409);
      case "chain_too_large":
        return c.json({ error: "chain_too_large" }, 400);
      case "shared_bot_not_in_plan":
        return c.json(
          {
            error: "shared_bot_not_in_plan",
            shared_bot_allowed: eligibility.allowed,
            shared_bot_eligibility: eligibility,
          },
          400,
        );
      default:
        return c.json({ error: "complete_failed" }, 500);
    }
  }
  let installation: AppInstallationProjection | null = null;
  try {
    const facts = (await apps.readInstallationSetupFacts(member.scope.workspaceId)).get(app.id);
    if (facts !== undefined) {
      const readiness = await readBotSetupReadiness(member.db, member.scope.workspaceId, facts.botIds);
      installation = installationProjection(facts, readiness);
    }
  } catch (err) {
    logSettingsFailure("setup_complete_readback", app.id, err);
    return c.json({ error: "complete_failed" }, 500);
  }
  c.header("Set-Cookie", expireCookie(SETUP_ADMIT_COOKIE));
  return c.json({ completed: true, installation, created, duplicates, refused });
};

/**
 * The installation's own state, read at the callback. The App-level admission
 * is the caller's lookup: the POST route reads a shared App, the setup route
 * and the callback read a claimable one (owner or shared), so what is left
 *  here is whether THIS installation may still be bound.
 */
async function bindAdmission(
  apps: ReturnType<typeof createReviewBotsStore>,
  app: Pick<GithubAppTenantRow, "id">,
  installationId: number,
  workspaceId: string,
): Promise<
  | { kind: "bound" }
  | { kind: "bound_elsewhere" }
  | { kind: "unknown_installation" }
  | { kind: "pending" }
> {
  const binding = await apps.getInstallationBinding(app.id, installationId);
  if (binding === null || binding.removed_at !== null) return { kind: "unknown_installation" };
  if (binding.bound_workspace_id === workspaceId) return { kind: "bound" };
  if (binding.bound_workspace_id !== null) return { kind: "bound_elsewhere" };
  return { kind: "pending" };
}

/**
 * Mint the step-up state both claim starts hand GitHub: the POST bind route
 * and the setup route. One shape, one landing, so the callback verifies a
 * single payload. Sets the bind cookie and answers the authorize URL.
 */
async function mintBindState(
  c: DashboardContext,
  secrets: DashboardOAuthSecrets,
  input: {
    login: string;
    workspaceId: string;
    workspaceRef: string;
    app: Pick<GithubAppTenantRow, "id" | "github_app_id">;
    installationId: number;
  },
): Promise<{ authorizeUrl: string }> {
  const payload: BindStatePayload = {
    kind: BIND_STATE_KIND,
    nonce: randomToken(),
    login: input.login,
    workspaceId: input.workspaceId,
    botId: input.app.id,
    githubAppId: input.app.github_app_id,
    installationId: input.installationId,
    returnTo: `/dashboard/${encodeURIComponent(input.workspaceRef)}/apps?install=${input.app.github_app_id}`,
    exp: Math.floor(Date.now() / 1000) + BIND_STATE_MAX_AGE_SEC,
  };
  const state = await signValue(JSON.stringify(payload), secrets.sessionSecret);
  c.header("Set-Cookie", serializeCookie(BIND_STATE_COOKIE, state, BIND_STATE_MAX_AGE_SEC));
  const callbackUri = `${new URL(c.req.url).origin}/dashboard/oauth/callback`;
  return { authorizeUrl: buildAuthorizeUrl(secrets.clientId, callbackUri, state, BIND_OAUTH_SCOPE) };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** The intent cookie's lifetime: enough to read the page, short enough to expire. */
const SETUP_INTENT_COOKIE = "__Host-mstar-setup-intent";
const SETUP_INTENT_MAX_AGE_SEC = 600;
/**
 * Reuse floor for a GET. A form handed out with seconds left would expire while
 * the reader is filling it in, so anything below this mints a fresh intent.
 */
const SETUP_INTENT_REUSE_MIN_REMAINING_SEC = 120;
const SETUP_INTENT_KIND = "installation-setup-intent";

type SetupIntentPayload = {
  kind: typeof SETUP_INTENT_KIND;
  nonce: string;
  login: string;
  installationId: number;
  exp: number;
};

/**
 * The already-bound notice for a live legacy binding (compass D9). A caller who
 * does not manage the owning workspace is told the installation is bound,
 * never by whom: no other workspace's name, id or continuation reaches the page.
 * A caller who DOES manage it can continue installation in that workspace.
 */
function boundNotice(
  app: Pick<GithubAppTenantRow, "github_app_id">,
  boundWorkspaceId: string,
  candidates: Array<{ id: string; name: string }>,
  locale: Locale,
): string {
  const mine = candidates.find((workspace) => workspace.id === boundWorkspaceId);
  return setupNoticePage({
    titleKey: "settings.setupBoundTitle",
    messageKey: mine === undefined ? "settings.setupBoundOther" : "settings.setupBound",
    params: mine === undefined ? undefined : { workspace: mine.name },
    tone: mine === undefined ? "warn" : "neutral",
    locale,
    link:
      mine === undefined
        ? undefined
        : {
            href: `/dashboard/${encodeURIComponent(mine.id)}/apps?install=${app.github_app_id}`,
            label: t(locale, "settings.installContinue"),
          },
  });
}

/**
 * A setup notice with an optional way back into the console: the legacy
 * binding's bound face links the owning workspace's installation
 * continuation. Refusal copy takes the warn tone;
 * a settled no-op face stays neutral.
 */
export function setupNoticePage(input: {
  titleKey: Parameters<typeof t>[1];
  messageKey: Parameters<typeof t>[1];
  params?: Record<string, string>;
  tone?: TaskNotice["tone"];
  locale: Locale;
  link?: { href: string; label: string } | undefined;
  /** A second sentence the notice face has to carry (e.g. what unblocks it). */
  hint?: string;
}): string {
  const title = t(input.locale, input.titleKey);
  return taskPage({
    title,
    heading: title,
    notice: {
      tone: input.tone ?? "warn",
      text: escapeHtml(t(input.locale, input.messageKey, input.params)),
    },
    meta: input.hint === undefined ? undefined : `<p>${escapeHtml(input.hint)}</p>`,
    actions:
      input.link === undefined
        ? undefined
        : `<a class="btn btn-secondary" href="${escapeHtml(input.link.href)}">${escapeHtml(input.link.label)}</a>`,
    locale: input.locale,
  });
}

/**
 * The confirmation page for the App-level setup URL. A GET never starts OAuth:
 * the caller must submit one of these zero-JS forms, which carry the signed
 * intent as a hidden token. One candidate renders one form; several render one
 * form each, so the workspace is an explicit choice rather than a redirect
 * parameter.
 *
 * Confirming only ATTACHES: the installation becomes usable by the chosen
 * workspace, and repositories are added later from the Apps page. `legacyBind`
 * is an App without a stored client secret — it has no App-user authorization
 * to start, so its installation binds as a whole to the account's admins.
 */
export function setupConfirmPage(input: {
  user: { login: string; name?: string };
  /** The installation's GitHub account, from the row or the App-JWT probe. */
  accountLogin: string | null;
  installationId: number;
  appPath: string;
  candidates: Array<{ id: string; name: string }>;
  /** Pre-select/highlight only: the POST still re-checks eligibility. */
  preselected: string | null;
  intentToken: string;
  /** The secret-less legacy face: the whole installation binds to one workspace. */
  legacyBind: boolean;
  locale: Locale;
}): string {
  const title = t(input.locale, "settings.setupConfirmHeading");
  const display = input.user.name ? `${input.user.name} (${input.user.login})` : input.user.login;
  // The choice rows carry the page's only actions: one zero-JS POST per
  // candidate, the preselected (or first) holding the single primary button.
  const primaryId = input.preselected ?? input.candidates[0]?.id ?? "";
  const choices = `      <ul class="rows choices">
${input.candidates
  .map((workspace) => {
    const selected = workspace.id === primaryId;
    return `        <li${selected ? ' class="selected" aria-current="true"' : ""}>
          <span class="pick">${escapeHtml(workspace.name)}</span>
          <form method="post" action="/setup/${escapeHtml(encodeURIComponent(input.appPath))}">
            <input type="hidden" name="installation_id" value="${input.installationId}">
            <input type="hidden" name="workspace" value="${escapeHtml(workspace.id)}">
            <input type="hidden" name="intent" value="${escapeHtml(input.intentToken)}">
            <button type="submit" class="btn btn-sm ${
              selected ? "btn-primary" : "btn-secondary"
            }" aria-label="${escapeHtml(`${t(input.locale, "settings.setupAttachAction")}: ${workspace.name}`)}">${escapeHtml(t(input.locale, "settings.setupAttachAction"))}</button>
          </form>
        </li>`;
  })
  .join("\n")}
      </ul>
`;
  return taskPage({
    title,
    heading: title,
    lede: t(input.locale, "settings.setupConfirmLede"),
    facts: [
      {
        label: t(input.locale, "settings.installationsAccount"),
        value: input.accountLogin ?? t(input.locale, "targets.addDialog.installationNoAccount"),
      },
      {
        label: t(input.locale, "settings.installationsId"),
        value: String(input.installationId),
        mono: true,
      },
    ],
    content: choices,
    notice:
      input.legacyBind === false
        ? undefined
        : { tone: "neutral", text: escapeHtml(t(input.locale, "settings.setupLegacyNotice")) },
    who: t(input.locale, "nav.signedInAs", { name: display }),
    locale: input.locale,
  });
}

/**
 * A browser can reach the setup URL before GitHub's `installation` webhook has
 * written `github_app_installations`. The App's own JWT is proof enough that
 * the installation belongs to this App — `GET /app/installations/{id}` — which
 * is all this read needs: it rejects an installation that is not ours.
 *
 * It deliberately writes NOTHING. Neither a plain GET nor a refused
 * confirmation is a claim: the row is recorded by `completeInstallationBind`,
 * after the account-admin proof, so only a completed claim ever writes one.
 * `null` means "not ours, or no usable answer".
 */
async function installationAccountOf(
  app: Pick<GithubAppTenantRow, "id" | "github_app_id" | "private_key_enc">,
  installationId: number,
  encryptionKey: string | undefined,
): Promise<InstallationAccount | null> {
  if (!encryptionKey) return null;
  try {
    const pem = await createSecretbox(encryptionKey).decryptSecret(
      app.private_key_enc,
      `github_apps.private_key_enc:${app.id}`,
    );
    return await fetchInstallationAccount(
      installationId,
      await mintInstallationJwt(app.github_app_id, pem),
    );
  } catch (err) {
    logSettingsFailure("installation_setup_key", app.id, err);
    return null;
  }
}

/** Why a credentialed attach/connect installation could not be proven. */
type InstallationVisibilityRefusal = "not_visible" | "unavailable";

/**
 * The credentialed attach/connect proof: the App JWT confirms the installation
 * is live and belongs to this App, and the user token sees it in
 * `GET /user/installations`. An empty installation is valid; a not-visible or
 * unreadable installation fails closed.
 */
async function proveInstallationVisible(input: {
  app: Pick<GithubAppTenantRow, "id" | "github_app_id" | "private_key_enc">;
  installationId: number;
  userToken: string;
  encryptionKey: string | undefined;
}): Promise<{ ok: true } | { ok: false; reason: InstallationVisibilityRefusal }> {
  const account = await installationAccountOf(input.app, input.installationId, input.encryptionKey);
  if (account === null) return { ok: false, reason: "unavailable" };
  const visibility = await installationVisibility(
    input.userToken,
    input.app.github_app_id,
    input.installationId,
  );
  if (!visibility.ok) return { ok: false, reason: "unavailable" };
  if (!visibility.visible) return { ok: false, reason: "not_visible" };
  return { ok: true };
}

async function mintSetupIntent(
  secret: string,
  login: string,
  installationId: number,
  nowMs = Date.now(),
): Promise<string> {
  const payload: SetupIntentPayload = {
    kind: SETUP_INTENT_KIND,
    nonce: randomToken(),
    login,
    installationId,
    exp: Math.floor(nowMs / 1000) + SETUP_INTENT_MAX_AGE_SEC,
  };
  return signValue(JSON.stringify(payload), secret);
}

/**
 * Cookie === token, valid signature, unexpired, and naming the same login +
 * install. `minRemainingSec` lets the GET path refuse to hand out a nearly-dead
 * form; the POST path asks only for "not expired".
 */
async function readSetupIntent(
  cookieValue: string | undefined,
  token: string,
  secret: string,
  login: string,
  installationId: number,
  nowMs = Date.now(),
  minRemainingSec = 0,
): Promise<boolean> {
  if (!cookieValue) return false;
  // Same byte-compare `readBindState` uses: a length/prefix difference must not
  // be observable from timing.
  const enc = new TextEncoder();
  if (!timingSafeEqual(enc.encode(cookieValue), enc.encode(token))) return false;
  const raw = await verifyValue(token, secret);
  if (raw === null) return false;
  try {
    const payload = JSON.parse(raw) as Partial<SetupIntentPayload>;
    return (
      payload.kind === SETUP_INTENT_KIND &&
      payload.login === login &&
      payload.installationId === installationId &&
      typeof payload.exp === "number" &&
      payload.exp - Math.floor(nowMs / 1000) > minRemainingSec
    );
  } catch {
    return false;
  }
}

/**
 * `GET /setup/{appId}`: the manifest's `setup_url`. GitHub returns a fresh
 * installation here with the untrusted `installation_id`. The URL names the App
 * only — one GitHub App has one setup URL, so every consumer installing a
 * shared App arrives here — and the route resolves WHICH of the caller's managed
 * workspaces may receive it. It never starts OAuth: it renders a confirmation
 * page whose zero-JS forms POST the chosen workspace back. Nothing here writes;
 * the row is recorded by `completeInstallationBind` or `attachInstallations`,
 * after the account-admin proof.
 *
 * Three faces follow the refusals:
 *  - a live legacy binding owns the installation outright (compass D9), so the
 *    page only reports who owns it — it offers nothing and writes nothing;
 *  - an App without a stored secret keeps the installation-wide org-admin step;
 *  - an App with a stored secret starts the App-user authorization, which only
 *    attaches (repositories are added later from the Apps page).
 *
 * A secret with a NULL `client_id` is an INCOMPLETE credential (the App-user
 * authorization has no client to start with), so it answers its own notice
 * before any GitHub call.
 */
export async function installationSetupRoute(c: DashboardContext): Promise<Response> {
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  const locale = requestLocale(c);
  const installationId = Number(c.req.query("installation_id") ?? "");
  if (!Number.isSafeInteger(installationId) || installationId <= 0) {
    return c.html(errorPage(t(locale, "common.oauth.bindUnavailable"), locale, true), 400);
  }
  const db = dashboardD1(c.env);
  if (!db) return c.text("dashboard storage is not configured", 500);
  const apps = createReviewBotsStore(db);
  // The path segment is the App's row id (what the manifest mints, never the
  // numeric GitHub id); a retired or unknown App answers the same 404.
  const appPath = c.req.param("appId") ?? "";
  const app = await apps.getAppById(appPath);
  if (app === null || app.deleted_at !== null) return c.html(notFoundPage(locale), 404);

  // The login bounce must be the SAME decision input, so the whole setup query
  // rides along — `installation_id` AND a chosen `workspace=`, not the path alone.
  const setupRequest = new URL(c.req.url);
  const setupPath = `${setupRequest.pathname}${setupRequest.search}`;
  const session = await readSessionValue(getCookie(c, SESSION_COOKIE), secrets.sessionSecret);
  if (!session) return c.redirect(`/dashboard/login?return_to=${encodeURIComponent(setupPath)}`, 302);

  // Refusals come first and write nothing: a caller with no claimable
  // workspace — or with a `workspace` it does not manage — is turned away
  // before any GitHub call.
  const candidates = await apps.listClaimableWorkspacesForUser(app.id, session.login);
  if (candidates.length === 0) return c.html(forbiddenPage(session.login, locale), 403);
  const preselected = c.req.query("workspace");
  if (preselected !== undefined && !candidates.some((workspace) => workspace.id === preselected)) {
    return c.html(forbiddenPage(session.login, locale), 403);
  }

  // A stored secret with a NULL client id is an INCOMPLETE credential: the
  // App-user authorization can never start (the authorize URL needs the App's
  // client id, and the callback exchanges with it), so this face is answered
  // before any GitHub call and offers nothing to submit.
  if (app.client_secret_enc !== null && app.client_id === null) {
    c.header("Cache-Control", "private, no-store");
    return c.html(
      setupNoticePage({
        titleKey: "settings.setupCredentialsTitle",
        messageKey: "settings.setupCredentials",
        locale,
      }),
      409,
    );
  }

  // The browser can beat GitHub's `installation` webhook here. A missing row is
  // therefore not a refusal yet: the App JWT asks GitHub whether this App owns
  // the installation. This READ writes nothing.
  const binding = await apps.getInstallationBinding(app.id, installationId);
  // The page names the GitHub account this installation lives on: the row's
  // stored login when one exists, else GitHub's own answer to the App-JWT probe
  // (the install race). A refusal on either path writes nothing.
  let accountLogin: string | null;
  if (binding === null) {
    const account = await installationAccountOf(app, installationId, c.env.DASHBOARD_ENCRYPTION_KEY);
    if (account === null) {
      return c.html(errorPage(t(locale, "common.oauth.bindUnavailable"), locale, true), 404);
    }
    accountLogin = account.login;
  } else if (binding.removed_at !== null) {
    return c.html(errorPage(t(locale, "common.oauth.bindUnavailable"), locale, true), 404);
  } else if (binding.bound_workspace_id !== null) {
    // A live legacy binding owns the WHOLE installation (compass D9): the
    // repositories are its own, so this page reports that and offers nothing.
    // A caller who manages the owning workspace keeps the old landing; anyone
    // else is told the installation is bound without learning by whom.
    c.header("Cache-Control", "private, no-store");
    return c.html(boundNotice(app, binding.bound_workspace_id, candidates, locale));
  } else {
    accountLogin = (await apps.getInstallation(app.id, installationId))?.account_login ?? null;
  }

  // A second tab or a reload must not silently invalidate the first page's
  // forms, so a live intent for THIS login and installation is reused — but only
  // while at least SETUP_INTENT_REUSE_MIN_REMAINING_SEC remains, so the reader is
  // never handed a form that expires while being filled in.
  const existingIntent = getCookie(c, SETUP_INTENT_COOKIE);
  const reusableIntent =
    existingIntent !== undefined &&
    (await readSetupIntent(
      existingIntent,
      existingIntent,
      secrets.sessionSecret,
      session.login,
      installationId,
      Date.now(),
      SETUP_INTENT_REUSE_MIN_REMAINING_SEC,
    ))
      ? existingIntent
      : null;
  const intentToken =
    reusableIntent ?? (await mintSetupIntent(secrets.sessionSecret, session.login, installationId));
  // The page carries a signed token and the caller's workspace scope: never cache it.
  c.header("Cache-Control", "private, no-store");
  if (reusableIntent === null) {
    c.header("Set-Cookie", serializeCookie(SETUP_INTENT_COOKIE, intentToken, SETUP_INTENT_MAX_AGE_SEC));
  }
  return c.html(
    setupConfirmPage({
      user: session,
      accountLogin,
      installationId,
      appPath,
      candidates,
      preselected: preselected ?? null,
      intentToken,
      legacyBind: app.client_secret_enc === null,
      locale,
    }),
  );
}

/**
 * `POST /setup/{appId}`: the explicit confirmation. The intent cookie, the
 * hidden token, the session login and the chosen workspace must all agree
 * before anything starts — otherwise 403 with no write and no OAuth. This is
 * the only half that can start an install.
 *
 * Three starts follow the refusals: a live legacy binding answers the bound
 * notice (nothing to start), an App without a stored secret keeps today's
 * installation-wide org-admin step-up, and an App with a stored secret starts
 * the App USER authorization, whose `attach` intent only attaches.
 */
export async function installationSetupConfirmRoute(c: DashboardContext): Promise<Response> {
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  const locale = requestLocale(c);
  const db = dashboardD1(c.env);
  if (!db) return c.text("dashboard storage is not configured", 500);
  const apps = createReviewBotsStore(db);
  const appPath = c.req.param("appId") ?? "";
  const app = await apps.getAppById(appPath);
  if (app === null || app.deleted_at !== null) return c.html(notFoundPage(locale), 404);

  const session = await readSessionValue(getCookie(c, SESSION_COOKIE), secrets.sessionSecret);
  if (!session) return c.html(forbiddenPage("", locale), 403);

  const form = await c.req.parseBody();
  const installationId = Number(form["installation_id"] ?? "");
  const workspaceId = typeof form["workspace"] === "string" ? form["workspace"] : "";
  const token = typeof form["intent"] === "string" ? form["intent"] : "";
  if (!Number.isSafeInteger(installationId) || installationId <= 0 || workspaceId === "" || token === "") {
    return c.html(forbiddenPage(session.login, locale), 403);
  }
  const intentOk = await readSetupIntent(
    getCookie(c, SETUP_INTENT_COOKIE),
    token,
    secrets.sessionSecret,
    session.login,
    installationId,
  );
  if (!intentOk) return c.html(forbiddenPage(session.login, locale), 403);

  // The workspace must be a CURRENT candidate: the page's list is a suggestion,
  // and a role removed after it rendered must not authorize anything.
  const candidates = await apps.listClaimableWorkspacesForUser(app.id, session.login);
  const chosen = candidates.find((workspace) => workspace.id === workspaceId);
  if (chosen === undefined) {
    // The page's list is a suggestion. With NO candidate left, this is the same
    // refusal the GET guard answers; with others still available, the caller has
    // a real next step, so it gets the unavailable notice. Either way: never
    // the sign-in-failed face, no write, no OAuth.
    if (candidates.length === 0) return c.html(forbiddenPage(session.login, locale), 403);
    return c.html(
      noticePage("settings.setupCandidateGoneTitle", "settings.setupCandidateGone", locale),
      403,
    );
  }

  const binding = await apps.getInstallationBinding(app.id, installationId);
  if (binding === null) {
    const account = await installationAccountOf(app, installationId, c.env.DASHBOARD_ENCRYPTION_KEY);
    if (account === null) {
      return c.html(errorPage(t(locale, "common.oauth.bindUnavailable"), locale, true), 404);
    }
  } else if (binding.removed_at !== null) {
    return c.html(errorPage(t(locale, "common.oauth.bindUnavailable"), locale, true), 404);
  } else if (binding.bound_workspace_id !== null) {
    // A live legacy binding owns the installation in full (compass D9): this
    // start has nothing to offer, whatever App secret state the App is in.
    return c.html(boundNotice(app, binding.bound_workspace_id, candidates, locale));
  }

  // The intent is single-use: the step-up starts and the confirmation form must
  // not stay replayable. Each mint WRITES its cookie with `c.header(...)`, so
  // the expiry has to be APPENDED after it — appending first would be replaced.
  if (app.client_secret_enc === null) {
    const { authorizeUrl } = await mintBindState(c, secrets, {
      login: session.login,
      workspaceId: chosen.id,
      workspaceRef: chosen.id,
      app,
      installationId,
    });
    c.header("Set-Cookie", expireCookie(SETUP_INTENT_COOKIE), { append: true });
    return c.redirect(authorizeUrl, 302);
  }

  // A stored secret without a client id is an incomplete credential, not a
  // legacy App (those store neither): no authorization can start, so the POST
  // refuses before minting anything — the GET already explains it.
  if (app.client_secret_enc !== null && app.client_id === null) {
    logOAuthFailure("app_user_claim", "credentials_incomplete");
    c.header("Cache-Control", "private, no-store");
    return c.html(
      setupNoticePage({
        titleKey: "settings.setupCredentialsTitle",
        messageKey: "settings.setupCredentials",
        locale,
      }),
      409,
    );
  }

  const started = await mintAppUserState(c, secrets, {
    login: session.login,
    workspaceId: chosen.id,
    app,
    intent: "attach",
    installationId,
  });
  // The preflight above makes this unreachable; a null here is still a refusal,
  // never a fallback to another client id.
  if (started === null) {
    logOAuthFailure("app_user_claim", "credentials_incomplete");
    c.header("Cache-Control", "private, no-store");
    return c.html(
      setupNoticePage({
        titleKey: "settings.setupCredentialsTitle",
        messageKey: "settings.setupCredentials",
        locale,
      }),
      409,
    );
  }
  c.header("Set-Cookie", expireCookie(SETUP_INTENT_COOKIE), { append: true });
  return c.redirect(started.authorizeUrl, 302);
}


/**
 * `POST /api/apps/{appId}/connect-installations`: the App detail's connect
 * entry. It starts the App-user authorization with Task 2's `connect` intent,
 * whose callback attaches every installation GitHub says this user can reach.
 * Manager-only; a secret-less App (or a stored secret without its client id)
 * has no authorization to start, so it refuses instead of redirecting.
 */
const appConnectInstallationsRoute = async (c: DashboardContext): Promise<Response> => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  const apps = createReviewBotsStore(member.db);
  const githubAppId = parseGithubAppId(c.req.param("appId") ?? "");
  if (githubAppId === null) return c.json({ error: "unknown app" }, 404);
  // A shared App this workspace has NOT installed yet is exactly the consumer
  // that needs its first attachment: the scoped read cannot see it, so fall
  // back to the claimable/shared visibility (`APP_BINDABLE_SQL`).
  const app =
    (await resolveScopedApp(apps, String(githubAppId), member.scope)) ??
    (await apps.getBindableAppByGithubId(githubAppId));
  if (app === null) return c.json({ error: "unknown app" }, 404);
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  const started = await mintAppUserState(c, secrets, {
    login: member.session.login,
    workspaceId: member.scope.workspaceId,
    app,
    intent: "connect",
  });
  if (started === null) return c.json({ error: "credentials_incomplete" }, 409);
  return c.json({ authorize_url: started.authorizeUrl });
};

/** The wire form of the client secret: 1–256 characters once trimmed, no control characters. */
const CLIENT_SECRET_MAX_LENGTH = 256;
/** C0 (U+0000–U+001F), DEL (U+007F) and C1 (U+0080–U+009F): anywhere in the submitted value. */
const CLIENT_SECRET_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * The App credential facts both detail payloads carry — never the secret and
 * never the ciphertext. `settable` is the whole creator rule as the page reads
 * it: the request workspace OWNS this App, the viewer manages that workspace,
 * and the viewer created the App. A consumer workspace's manager — even the
 * creator's own login — may not set the credential.
 */
function appClientSecretFacts(
  app: Pick<GithubAppRow, "id" | "created_by" | "client_secret_enc" | "workspace_id">,
  login: string,
  scope: WorkspaceScope,
): { client_secret_configured: boolean; client_secret_settable: boolean } {
  return {
    client_secret_configured: app.client_secret_enc !== null,
    client_secret_settable:
      app.workspace_id !== undefined &&
      app.workspace_id === scope.workspaceId &&
      canManageApp(scope) &&
      app.created_by.toLowerCase() === login.toLowerCase(),
  };
}

/**
 * The creator-only client-secret write (v130). The route checks the creator,
 * the workspace's ownership of the App and the manager role up front, and the
 * guarded store UPDATE repeats all three in its WHERE, so a consumer workspace
 * or a role change between the two cannot land the write. The
 * Client ID is read once from `GET /app` while it is still NULL, is never
 * overwritten afterwards, and a failed read writes neither value. The secret
 * is encrypted under this App's AAD and is never echoed, logged or carried in
 * an error.
 */
const appClientSecretRoute = async (c: DashboardContext): Promise<Response> => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const apps = createReviewBotsStore(member.db);
  const app = await resolveScopedApp(apps, c.req.param("appId") ?? "", member.scope);
  if (!app) return c.json({ error: "unknown app" }, 404);
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  // The credential belongs to the App's OWNING workspace: managing a consumer
  // workspace that merely installs it never grants this write.
  if (app.workspace_id !== member.scope.workspaceId) return c.json({ error: "forbidden" }, 403);
  if (app.created_by.toLowerCase() !== member.session.login.toLowerCase()) {
    return c.json({ error: "not_app_creator" }, 403);
  }
  const body = (await c.req.json().catch(() => null)) as { client_secret?: unknown } | null;
  const raw = typeof body?.client_secret === "string" ? body.client_secret : "";
  // Two independent rules, on the two different values they belong to:
  //  - the CONTROL-CHARACTER rule reads the RAW submission, so a leading tab or
  //    trailing newline is refused instead of being trimmed away;
  //  - the 1–256 LENGTH rule reads the TRIMMED value, because ordinary
  //    surrounding whitespace is documented and never part of the secret.
  if (CLIENT_SECRET_CONTROL_CHARS.test(raw)) return c.json({ error: "invalid client secret" }, 400);
  const clientSecret = raw.trim();
  if (clientSecret.length === 0 || clientSecret.length > CLIENT_SECRET_MAX_LENGTH) {
    return c.json({ error: "invalid client secret" }, 400);
  }
  const encryptionKey = c.env.DASHBOARD_ENCRYPTION_KEY;
  if (!encryptionKey) {
    return c.text("the app settings need a configured DASHBOARD_ENCRYPTION_KEY", 500);
  }
  const box = createSecretbox(encryptionKey);
  let clientId: string | null = null;
  if (app.client_id === null) {
    let pem: string;
    try {
      pem = await box.decryptSecret(app.private_key_enc, `github_apps.private_key_enc:${app.id}`);
    } catch (err) {
      // A decrypt failure is a storage/key fault, not an unreachable App.
      logSettingsFailure("app_client_secret_private_key", app.id, err);
      return c.text("the app settings need a configured DASHBOARD_ENCRYPTION_KEY", 500);
    }
    clientId = await fetchAppClientId(app.github_app_id, pem);
    if (clientId === null) return c.json({ error: "app_unreachable" }, 502);
  }
  let clientSecretEnc: string;
  try {
    clientSecretEnc = await box.encryptSecret(clientSecret, `github_apps.client_secret_enc:${app.id}`);
  } catch (err) {
    logSettingsFailure("app_client_secret_encrypt", app.id, err);
    return c.text("the app settings need a configured DASHBOARD_ENCRYPTION_KEY", 500);
  }
  const outcome = await apps.setAppClientCredentials(
    app.id,
    member.scope.workspaceId,
    { clientId, clientSecretEnc },
    member.session.login,
  );
  if (outcome === "unknown_app") return c.json({ error: "unknown app" }, 404);
  if (outcome === "not_creator") return c.json({ error: "not_app_creator" }, 403);
  // A consumer workspace, or a role revoked while this request waited on
  // decrypt/GET /app: neither may store the owning App's credential.
  if (outcome !== "set") return c.json({ error: "forbidden" }, 403);
  return c.json({ configured: true });
};

const appBindInstallationRoute = async (c: DashboardContext): Promise<Response> => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const apps = createReviewBotsStore(member.db);
  const form = await c.req.parseBody();
  const raw = form["installationId"];
  const installationId = typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(installationId) || installationId <= 0) {
    return c.json({ error: "installationId required" }, 400);
  }
  const githubAppId = parseGithubAppId(c.req.param("appId") ?? "");
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  // The App's OWNER keeps this installation-wide bind for its secret-less
  // Apps: its GitHub setup URL may be unavailable for an installation that
  // already exists. A CONSUMER reaches the same surface only for a SHARED App
  // (`APP_BINDABLE_SQL`); a merely related private App stays invisible here.
  const scoped = githubAppId === null ? null : await apps.getScopedAppByGithubId(githubAppId, member.scope.workspaceId);
  const app =
    scoped !== null && scoped.workspace_id === member.scope.workspaceId
      ? scoped
      : githubAppId === null
        ? null
        : await apps.getBindableAppByGithubId(githubAppId);
  if (app === null) return c.json({ error: "unknown app" }, 404);
  // An App with complete App-user credentials attaches through the setup URL
  // (or the connect start), never through the installation-wide bind: that
  // surface is the secret-less compatibility path only. The refusal names the
  // supported recovery — the scoped setup URL, complete with the installation
  // and the caller's workspace, because the setup GET refuses a path without an
  // `installation_id` and pre-selects the workspace it names.
  if (app.client_secret_enc !== null) {
    // A secret with a NULL client id cannot start the App-user authorization:
    // the credential is incomplete, and the setup page itself refuses — so the
    // direction is the App creator's settings, not the attach handoff.
    if (app.client_id === null) {
      return c.json({ error: "credentials_incomplete" }, 409);
    }
    return c.json(
      {
        error: "setup_attaches_only",
        setup_path: `/setup/${app.id}?installation_id=${installationId}&workspace=${encodeURIComponent(member.scope.workspaceId)}`,
      },
      409,
    );
  }
  const admission = await bindAdmission(apps, app, installationId, member.scope.workspaceId);
  if (admission.kind === "bound") {
    return c.json({ botId: app.id, installationId, bound: true });
  }
  if (admission.kind !== "pending") return c.json({ error: "unknown app" }, 404);
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  const workspaceRef = c.req.param("workspaceRef") ?? member.scope.workspaceId;
  const { authorizeUrl } = await mintBindState(c, secrets, {
    login: member.session.login,
    workspaceId: member.scope.workspaceId,
    workspaceRef,
    app,
    installationId,
  });
  return c.json({ botId: app.id, installationId, bound: false, authorize_url: authorizeUrl });
};

async function completeInstallationBind(
  c: DashboardContext,
  secrets: DashboardOAuthSecrets,
  bindCookie: string,
): Promise<Response> {
  c.header("Set-Cookie", expireCookie(BIND_STATE_COOKIE));
  const locale = requestLocale(c);
  const fail = (key: Parameters<typeof t>[1], status: 400 | 403 | 404 | 409 | 500 | 502, reason: string) => {
    logOAuthFailure("installation_bind", reason);
    return c.html(errorPage(t(locale, key), locale), status);
  };
  const state = await readBindState(bindCookie, c.req.query("state"), secrets.sessionSecret);
  if (state === null) return fail("common.oauth.stateInvalid", 400, "state_mismatch");
  const session = await readSessionValue(getCookie(c, SESSION_COOKIE), secrets.sessionSecret);
  if (!session || session.login.toLowerCase() !== state.login.toLowerCase()) {
    return fail("common.oauth.stateInvalid", 400, "session_mismatch");
  }
  const code = c.req.query("code");
  if (!code) return fail("common.oauth.missingCode", 400, "missing_code");
  if (!GITHUB_CODE_SHAPE.test(code)) return fail("common.oauth.codeRejected", 400, "unsafe_code_shape");
  const callbackUri = `${new URL(c.req.url).origin}/dashboard/oauth/callback`;
  const token = await exchangeCodeForToken(code, secrets.clientId, secrets.clientSecret, callbackUri);
  if (!token) return fail("common.oauth.codeRejected", 502, "token_exchange");
  const user = await fetchGitHubUser(token);
  if (!user) return fail("common.oauth.profileFailed", 502, "user_fetch");
  if (user.login.toLowerCase() !== session.login.toLowerCase()) {
    return fail("common.oauth.bindDenied", 403, "user_mismatch");
  }
  const rawDb = dashboardD1(c.env);
  if (!rawDb) return c.text("dashboard storage is not configured", 500);
  // A GET that writes: no method-based middleware opens a primary session for
  // it, so open one here. The first statement is the manager check below.
  const db = sessionForPrimary(rawDb);
  const manager = async () => {
    const access = await getWorkspaceAccessById(db, state.workspaceId, session.login);
    return access !== null && access.user !== null && canManageRole(access.role) ? access.user.id : null;
  };
  if ((await manager()) === null) return fail("common.oauth.bindDenied", 403, "not_workspace_manager");
  const apps = createReviewBotsStore(db);
  const app = await apps.getClaimableAppById(state.botId, state.githubAppId, state.workspaceId);
  if (app === null) {
    return fail("common.oauth.bindUnavailable", 404, "unknown_app");
  }
  // A row that exists is admitted by its own state; a MISSING row is the install
  // race the setup route could only probe, so it proceeds to the account proof
  // below and is recorded there. A REMOVED row still fails closed here.
  if ((await apps.getInstallationBinding(app.id, state.installationId)) !== null) {
    const admission = await bindAdmission(apps, app, state.installationId, state.workspaceId);
    if (admission.kind === "bound_elsewhere") return fail("common.oauth.bindConflict", 409, "bound_elsewhere");
    if (admission.kind !== "pending") {
      return fail("common.oauth.bindUnavailable", 404, "unknown_installation");
    }
  }
  if (!c.env.DASHBOARD_ENCRYPTION_KEY) return c.text("dashboard encryption is not configured", 500);
  let account: Awaited<ReturnType<typeof fetchInstallationAccount>>;
  try {
    const pem = await createSecretbox(c.env.DASHBOARD_ENCRYPTION_KEY).decryptSecret(
      app.private_key_enc,
      `github_apps.private_key_enc:${app.id}`,
    );
    account = await fetchInstallationAccount(state.installationId, await mintInstallationJwt(app.github_app_id, pem));
  } catch (err) {
    logSettingsFailure("installation_bind_key", app.id, err);
    account = null;
  }
  if (account === null) return fail("common.oauth.bindUnavailable", 502, "installation_fetch");
  // Strict proof first; for an ORGANIZATION, GitHub's own `/user/installations`
  // answer is the fallback. The membership read can be unable to prove admin —
  // a token minted before `read:org` was requested, or an org that restricts
  // OAuth apps — while the caller plainly sees the installation. A User
  // installation still proves by login match only.
  const userLoginMatch =
    account.type === "User" && account.login.toLowerCase() === user.login.toLowerCase();
  // Tri-state: a PROVEN "member"/"pending" answer is a refusal, never something
  // the association check may override. Only an UNREADABLE read falls back.
  const orgStatus =
    account.type === "Organization" ? await orgAdminStatus(token, account.login) : "unknown";
  const seenByUser =
    account.type === "Organization" &&
    orgStatus === "unknown" &&
    (await isInstallationVisibleToUser(token, state.installationId));
  const administers = userLoginMatch || orgStatus === "admin" || seenByUser;
  if (!administers) {
    logOAuthFailure("installation_bind", "not_account_admin", {
      account_type: account.type,
      account_login: account.login,
      org_status: orgStatus,
      login: user.login,
      installation_id: state.installationId,
    });
    // A permission refusal, not a sign-in failure: the account is named and the
    // reader is told which account can manage it.
    return c.html(
      setupNoticePage({
        titleKey: "common.error.forbiddenTitle",
        messageKey: "common.oauth.accountAdminRequired",
        params: { account: account.login },
        locale,
      }),
      403,
    );
  }
  if (seenByUser) {
    // A SUCCESS is not an OAuth failure: its own event, and no token anywhere.
    console.info(
      JSON.stringify({
        event: "dashboard_oauth_bind_fallback",
        stage: "installation_bind",
        branch: "user_installations",
        account_type: account.type,
        account_login: account.login,
        org_status: orgStatus,
        login: user.login,
        installation_id: state.installationId,
      }),
    );
  }
  // The window is a LIVE gate: read it on the raw primary binding. The write
  // session above pins only its first statement, so a later read may still hit
  // a replica that has not seen the operator's close.
  const maintenance = await getMaintenanceMode(rawDb);
  if (maintenanceClosed(maintenance)) return maintenanceResponse(c, maintenance);
  const actorUserId = await manager();
  if (actorUserId === null) return fail("common.oauth.bindDenied", 403, "not_workspace_manager");
  // The installation row may still be missing: the browser can reach the setup
  // URL before GitHub's `installation` webhook lands, and the setup route only
  // PROBES. One batch records it (INSERT-only, stamped with a single clock read)
  // and binds it, then compensates the insert when the bind did not land — so a
  // refusal can never leave the row behind, and a row the webhook wrote or
  // another workspace claimed is never touched. The account above is GitHub's
  // own answer, so no second call is needed.
  const stamp = await apps.currentTimestamp();
  const outcome = await apps.bindInstallation(app.id, state.installationId, state.workspaceId, actorUserId, {
    id: crypto.randomUUID(),
    accountLogin: account.login,
    stamp,
  });
  if (outcome === "bound_elsewhere") return fail("common.oauth.bindConflict", 409, "bound_elsewhere");
  if (outcome === "not_manager") return fail("common.oauth.bindDenied", 403, "not_workspace_manager");
  if (outcome === "app_unavailable") return fail("common.oauth.bindUnavailable", 404, "app_unbindable");
  if (outcome === "unknown") return fail("common.oauth.bindUnavailable", 404, "unknown_installation");
  invalidateInstallationReposCache(c, app.id);
  appendD1BookmarkCookie(c, db);
  return c.redirect(state.returnTo, 302);
}

/** One named repository of the add-repositories result page, with its verdict. */
type AuthorizationResultRow = {
  owner: string;
  name: string;
  reason: "duplicate" | AddRepositoryRefusal;
};

/**
 * The add-repositories callback's own result page: what the attempt ADDED and
 * what it refused, both by name, plus the way back to the workspace's
 * repository list. It renders inside the callback instead of a redirect, so no
 * result cookie or extra endpoint is needed; the page carries no cross-workspace
 * admission state.
 */
export function repositoryAuthorizationResultPage(input: {
  locale: Locale;
  workspaceName: string;
  workspaceId: string;
  added: ReadonlyArray<{ owner: string; name: string }>;
  refused: ReadonlyArray<AuthorizationResultRow>;
}): string {
  const heading = t(input.locale, "settings.authorizationResultHeading", { workspace: input.workspaceName });
  const addedLabel = escapeHtml(t(input.locale, "settings.authorizationResultAdded"));
  const refusedLabel = escapeHtml(t(input.locale, "apps.health.outcome.refused"));
  const duplicateLabel = escapeHtml(t(input.locale, "targets.addDialog.alreadyAdded"));
  const rows = [
    ...input.added.map(
      (repo) =>
        `        <li><span class="repo">${escapeHtml(`${repo.owner}/${repo.name}`)}</span> <span class="pill ok">${addedLabel}</span></li>`,
    ),
    ...input.refused.map(
      (repo) =>
        `        <li><span class="repo">${escapeHtml(repo.owner === "" ? repo.name : `${repo.owner}/${repo.name}`)}</span> <span class="pill accent">${
          repo.reason === "duplicate" ? duplicateLabel : refusedLabel
        }</span></li>`,
    ),
  ];
  return taskPage({
    title: heading,
    heading,
    lede:
      input.added.length > 0
        ? t(input.locale, "settings.authorizationResultLede", { workspace: input.workspaceName })
        : undefined,
    content: rows.length === 0 ? undefined : `      <ul class="rows">\n${rows.join("\n")}\n      </ul>\n`,
    actions: `<a class="btn btn-primary" href="/dashboard/${encodeURIComponent(input.workspaceId)}/repos">${escapeHtml(t(input.locale, "targets.heading"))}</a>`,
    locale: input.locale,
  });
}

/**
 * Mint the signed setup-admit cookie for a single attached installation using
 * the in-memory App user token. The token is dropped when this helper returns
 * and never persisted or logged. A repository listing or occupancy lookup
 * failure degrades to the compact `fallbackRequired: true` ticket instead of
 * failing after the attachment already committed.
 */
async function mintSetupAdmitCookie(input: {
  apps: ReturnType<typeof createReviewBotsStore>;
  token: string;
  login: string;
  workspaceId: string;
  appId: string;
  githubAppId: number;
  installationId: number;
  sessionSecret: string;
}): Promise<string> {
  const listing = await fetchUserInstallationRepositories(input.token, input.installationId);
  let repositories: SetupAdmitRepository[] = [];
  let excludedNonAdminCount = 0;
  let excludedOtherWorkspaceCount = 0;
  let fallbackRequired = !listing.ok;
  if (listing.ok) {
    try {
      const occupancy = await input.apps.listRepoOccupancy(input.appId, input.workspaceId);
      for (const repository of listing.repositories) {
        if (!repository.admin) {
          excludedNonAdminCount += 1;
          continue;
        }
        const key = `${repository.owner}/${repository.name}`.toLowerCase();
        const alreadyAdded =
          occupancy.ownIds.has(repository.repo_id) || occupancy.ownNames.has(key);
        if (
          !alreadyAdded &&
          (occupancy.otherIds.has(repository.repo_id) || occupancy.otherNames.has(key))
        ) {
          excludedOtherWorkspaceCount += 1;
          continue;
        }
        repositories.push({
          repo_id: repository.repo_id,
          owner: repository.owner,
          name: repository.name,
          alreadyAdded,
        });
      }
    } catch (err) {
      logSettingsFailure("setup_admit_occupancy", input.appId, err);
      repositories = [];
      excludedNonAdminCount = 0;
      excludedOtherWorkspaceCount = 0;
      fallbackRequired = true;
    }
  }
  return encodeSetupAdmitCookie(
    {
      login: input.login,
      workspaceId: input.workspaceId,
      appId: input.appId,
      githubAppId: input.githubAppId,
      installationId: input.installationId,
      exp: Math.floor(Date.now() / 1000) + SETUP_ADMIT_MAX_AGE_SEC,
      adminRepoIds: repositories.map((repository) => repository.repo_id),
      repositories,
      excludedNonAdminCount,
      excludedOtherWorkspaceCount,
    },
    input.sessionSecret,
    fallbackRequired,
  );
}

/**
 * `GET /dashboard/oauth/app-callback`: the App USER authorization's landing.
 * It proves, in this order, the signed state, the session, the code, the App
 * and its stored credential, the user GitHub attributes to that code, and the
 * caller's management of the state's workspace. Then, by intent:
 *
 * - `attach` proves the user can reach the installation and attaches it only;
 * - `connect` attaches every installation of this App GitHub says the user can
 *   reach, skipping ones another live workspace owns;
 * - `add-repositories` re-lists each installation with the USER token, keeps
 *   only the selected repositories GitHub still shows with `permissions.admin`,
 *   and creates each of them (an already-admitted repository needs no admin
 *   bit). Per-repository refusals are reported; earlier successes stay written.
 *
 * Every refusal answers an error/notice page and writes nothing. The state
 * cookie is expired as the FIRST header of every answer, so one callback can
 * never be replayed (GitHub's `code` is single-use besides).
 *
 * The App user token is used for the profile read and the repository listings
 * only; it is dropped here and never stored or logged. Neither is the App
 * secret.
 */
export async function appUserOAuthCallback(c: DashboardContext): Promise<Response> {
  c.header("Set-Cookie", expireCookie(APP_USER_STATE_COOKIE));
  const secrets = dashboardSecrets(c.env);
  if (!secrets) return c.text("dashboard OAuth is not configured", 500);
  const locale = requestLocale(c);
  const fail = (
    key: Parameters<typeof t>[1],
    status: 400 | 403 | 404 | 409 | 500 | 502 | 503,
    reason: string,
  ) => {
    logOAuthFailure("app_user_claim", reason);
    return c.html(errorPage(t(locale, key), locale), status);
  };
  const tooLarge = (id: number): Response =>
    c.html(
      setupNoticePage({
        titleKey: "settings.setupTooLargeTitle",
        messageKey: "settings.setupTooLarge",
        params: { id: String(id) },
        locale,
      }),
      413,
    );

  // 1. The signed state, cookie and query param compared byte for byte.
  const read = await readAppUserState(
    getCookie(c, APP_USER_STATE_COOKIE),
    c.req.query("state"),
    secrets.sessionSecret,
  );
  if (!read.ok) return fail("common.oauth.stateInvalid", 400, read.reason);
  const state = read.state;

  // 2. The same login that started the flow, and nobody else's.
  const session = await readSessionValue(getCookie(c, SESSION_COOKIE), secrets.sessionSecret);
  if (!session || session.login.toLowerCase() !== state.login.toLowerCase()) {
    return fail("common.oauth.stateInvalid", 400, "session_mismatch");
  }

  // 3. The authorization code's presence and shape, before any GitHub call.
  const code = c.req.query("code");
  if (!code) return fail("common.oauth.missingCode", 400, "missing_code");
  if (!GITHUB_CODE_SHAPE.test(code)) return fail("common.oauth.codeRejected", 400, "unsafe_code_shape");

  const rawDb = dashboardD1(c.env);
  if (!rawDb) return c.text("dashboard storage is not configured", 500);
  // A GET that writes: open the primary session the method middleware cannot,
  // before any statement, so every read below agrees with the write batch.
  const db = sessionForPrimary(rawDb);
  const apps = createReviewBotsStore(db);

  // 4. The App is still claimable by the state's workspace.
  const app = await apps.getClaimableAppById(state.appId, state.githubAppId, state.workspaceId);
  if (app === null) return fail("common.oauth.bindUnavailable", 404, "unknown_app");

  // 5. Both credential halves are stored: a secret without a client id is an
  // incomplete credential, not a legacy App (those have neither).
  if (app.client_id === null || app.client_secret_enc === null) {
    return fail("common.oauth.bindUnavailable", 409, "credentials_missing");
  }

  // 6. The secret decrypts under this App's AAD; a storage/key fault, not a
  // refusal of anything the caller did.
  const encryptionKey = c.env.DASHBOARD_ENCRYPTION_KEY;
  if (!encryptionKey) return fail("common.oauth.bindUnavailable", 500, "credentials_unreadable");
  let clientSecret: string;
  try {
    clientSecret = await createSecretbox(encryptionKey).decryptSecret(
      app.client_secret_enc,
      `github_apps.client_secret_enc:${app.id}`,
    );
  } catch (err) {
    logSettingsFailure("app_user_secret", app.id, err);
    return fail("common.oauth.bindUnavailable", 500, "credentials_unreadable");
  }

  // 7. One exchange, the App's own credential — no second exchange function.
  const callbackUri = `${new URL(c.req.url).origin}/dashboard/oauth/app-callback`;
  const token = await exchangeCodeForToken(code, app.client_id, clientSecret, callbackUri);
  if (!token) return fail("common.oauth.codeRejected", 502, "token_exchange");

  // 8. GitHub's own answer to "whose token is this" must be the same login.
  const user = await fetchGitHubUser(token);
  if (!user) return fail("common.oauth.profileFailed", 502, "user_fetch");
  if (user.login.toLowerCase() !== session.login.toLowerCase()) {
    return fail("common.oauth.bindDenied", 403, "user_mismatch");
  }

  // 9. The caller still manages the state's workspace — the actor every write
  // batch re-checks inside its own guard.
  const access = await getWorkspaceAccessById(db, state.workspaceId, session.login);
  if (access === null || access.user === null || !canManageRole(access.role)) {
    return fail("common.oauth.bindDenied", 403, "not_workspace_manager");
  }
  const actorUserId = access.user.id;
  await updateUserGithubCreatedAt(db, user.login, user.githubCreatedAt);

  if (state.intent === "attach") {
    // A local removed tombstone is authoritative even when GitHub no longer
    // lists the installation for this user.
    const binding = await apps.getInstallationBinding(app.id, state.installationId);
    if (binding !== null && binding.removed_at !== null) {
      return fail("common.oauth.bindUnavailable", 404, "installation_removed");
    }
    // A live App installation the signed-in user can see is enough to attach;
    // no organization-admin or repository listing is consulted.
    const proof = await proveInstallationVisible({
      app,
      installationId: state.installationId,
      userToken: token,
      encryptionKey: c.env.DASHBOARD_ENCRYPTION_KEY,
    });
    if (!proof.ok) {
      if (proof.reason === "not_visible") {
        return fail("common.oauth.installationNotVisible", 403, "installation_not_visible");
      }
      return fail("common.oauth.bindUnavailable", 502, "installation_listing");
    }
    if (binding !== null && binding.bound_workspace_id !== null && binding.bound_workspace_id !== state.workspaceId) {
      return fail("common.oauth.bindConflict", 409, "legacy_bound");
    }
    const maintenance = await getMaintenanceMode(rawDb);
    if (maintenanceClosed(maintenance)) return maintenanceResponse(c, maintenance);
    const outcome = await apps.attachInstallations({
      appId: app.id,
      installationIds: [state.installationId],
      workspaceId: state.workspaceId,
      actorUserId,
      stamp: await apps.currentTimestamp(),
    });
    const refusal = outcome.attached.length > 0 ? null : (outcome.refused[0]?.reason ?? null);
    if (refusal === "not_manager") return fail("common.oauth.bindDenied", 403, "not_manager");
    if (refusal === "app_unavailable") return fail("common.oauth.bindUnavailable", 404, "app_unavailable");
    if (refusal === "legacy_bound") return fail("common.oauth.bindConflict", 409, "legacy_bound");
    if (refusal === "removed") return fail("common.oauth.bindUnavailable", 404, "installation_removed");
    const admitCookie = await mintSetupAdmitCookie({
      apps,
      token,
      login: state.login,
      workspaceId: state.workspaceId,
      appId: app.id,
      githubAppId: state.githubAppId,
      installationId: state.installationId,
      sessionSecret: secrets.sessionSecret,
    });
    invalidateInstallationReposCache(c, app.id);
    appendD1BookmarkCookie(c, db);
    c.header("Set-Cookie", admitCookie, { append: true });
    return c.redirect(
      `/dashboard/${encodeURIComponent(state.workspaceId)}/onboarding?app=${state.githubAppId}&installation=${state.installationId}`,
      302,
    );
  }

  if (state.intent === "connect") {
    // The App's installations are discovered through GitHub's user listing,
    // never by enumerating the App's installations (that would expose accounts
    // this login cannot see).
    const visible = await fetchUserInstallations(token, state.githubAppId);
    if (!visible.ok) {
      if (visible.reason === "too_many") return tooLarge(state.githubAppId);
      return fail("common.oauth.bindUnavailable", 502, "installation_listing");
    }
    const boundElsewhere = await apps.listInstallationsBoundElsewhere(app.id, state.workspaceId);
    const candidates = visible.installationIds.filter(
      (installationId) => !boundElsewhere.has(installationId),
    );
    // Connect follows the same per-installation proof: live App installation
    // and user visibility. A refused candidate is skipped for the rest; if
    // none passes, the attempt fails closed with zero writes.
    const approved: number[] = [];
    let firstRefusal: { reason: InstallationVisibilityRefusal; installationId: number } | null = null;
    for (const installationId of candidates) {
      const proof = await proveInstallationVisible({
        app,
        installationId,
        userToken: token,
        encryptionKey: c.env.DASHBOARD_ENCRYPTION_KEY,
      });
      if (proof.ok) {
        approved.push(installationId);
        continue;
      }
      firstRefusal ??= { reason: proof.reason, installationId };
    }
    if (approved.length === 0 && firstRefusal !== null) {
      logOAuthFailure("app_user_connect", `installation_${firstRefusal.reason}`, {
        installation_id: firstRefusal.installationId,
      });
      if (firstRefusal.reason === "not_visible") {
        return fail("common.oauth.installationNotVisible", 403, "installation_not_visible");
      }
      return fail("common.oauth.bindUnavailable", 502, "installation_listing");
    }
    if (approved.length > 0) {
      const maintenance = await getMaintenanceMode(rawDb);
      if (maintenanceClosed(maintenance)) return maintenanceResponse(c, maintenance);
      const outcome = await apps.attachInstallations({
        appId: app.id,
        installationIds: approved,
        workspaceId: state.workspaceId,
        actorUserId,
        stamp: await apps.currentTimestamp(),
      });
      if (outcome.attached.length > 0) {
        if (outcome.attached.length === 1) {
          const installationId = outcome.attached[0]!;
          const admitCookie = await mintSetupAdmitCookie({
            apps,
            token,
            login: state.login,
            workspaceId: state.workspaceId,
            appId: app.id,
            githubAppId: state.githubAppId,
            installationId,
            sessionSecret: secrets.sessionSecret,
          });
          invalidateInstallationReposCache(c, app.id);
          appendD1BookmarkCookie(c, db);
          c.header("Set-Cookie", admitCookie, { append: true });
          return c.redirect(
            `/dashboard/${encodeURIComponent(state.workspaceId)}/onboarding?app=${state.githubAppId}&installation=${installationId}`,
            302,
          );
        }
        invalidateInstallationReposCache(c, app.id);
        appendD1BookmarkCookie(c, db);
      } else {
        const refusal = outcome.refused[0]?.reason;
        if (refusal === "not_manager") return fail("common.oauth.bindDenied", 403, "not_manager");
        if (refusal === "removed") return fail("common.oauth.bindUnavailable", 404, "installation_removed");
        if (refusal === "legacy_bound") return fail("common.oauth.bindConflict", 409, "legacy_bound");
        if (refusal === "app_unavailable") return fail("common.oauth.bindUnavailable", 404, "app_unavailable");
      }
    }
    return c.redirect(
      `/dashboard/${encodeURIComponent(state.workspaceId)}/apps?install=${state.githubAppId}`,
      302,
    );
  }

  // 10. add-repositories: every selected installation's repository listing is
  // read with the USER token BEFORE any write. One unusable listing fails the
  // whole attempt closed; a replay cannot invent repositories from the state.
  const installationIds = [...new Set(state.repos.map(([, installationId]) => installationId))];
  const listings = new Map<number, Map<number, { owner: string; name: string; admin: boolean }>>();
  for (const installationId of installationIds) {
    // A removed row, or a live legacy binding of another workspace, refuses:
    // this installation's repositories are not this workspace's to add.
    const binding = await apps.getInstallationBinding(app.id, installationId);
    if (binding !== null && binding.removed_at !== null) {
      return fail("common.oauth.bindUnavailable", 404, "installation_removed");
    }
    if (binding !== null && binding.bound_workspace_id !== null && binding.bound_workspace_id !== state.workspaceId) {
      return fail("common.oauth.bindConflict", 409, "legacy_bound");
    }
    const listing = await fetchUserInstallationRepositories(token, installationId);
    if (!listing.ok) {
      if (listing.reason === "too_large") return tooLarge(installationId);
      return fail("common.oauth.bindUnavailable", 502, "installation_listing");
    }
    listings.set(
      installationId,
      new Map(
        listing.repositories.map((repository) => [
          repository.repo_id,
          { owner: repository.owner, name: repository.name, admin: repository.admin },
        ]),
      ),
    );
  }

  const refused: AuthorizationResultRow[] = [];
  const admissions: RepositoryAdmissionRef[] = [];
  for (const [repoId, installationId] of state.repos) {
    const row = listings.get(installationId)?.get(repoId);
    if (row === undefined) {
      // The selection is no longer granted by that installation. The name is
      // not trusted from anywhere: only the id is known, so that is what the
      // result page can say.
      refused.push({ repo_id: repoId, owner: "", name: `#${repoId}`, reason: "not_installed" } as never);
      continue;
    }
    // An existing standing admission (legacy binding, ownership — never a bare
    // attachment, and no target exists yet for this repository) needs no admin
    // bit; otherwise GitHub's own per-repository answer is the authority.
    const admitted = await apps.hasStandingAdmission(app.id, state.workspaceId, installationId);
    if (!admitted && !row.admin) {
      refused.push({ repo_id: repoId, owner: row.owner, name: row.name, reason: "not_admin" } as never);
      continue;
    }
    admissions.push({
      repo_id: repoId,
      owner: row.owner,
      name: row.name,
      installation_id: installationId,
      admin: row.admin,
      admitted,
    });
  }

  if (admissions.length > 0) {
    // The window is checked right before the write, as the bind does — on the
    // raw primary binding, because the write session pins only its first
    // statement and a later read may hit a replica that has not seen the close.
    const maintenance = await getMaintenanceMode(rawDb);
    if (maintenanceClosed(maintenance)) return maintenanceResponse(c, maintenance);
  }
  const outcome =
    admissions.length === 0
      ? { ok: true as const, created: [], duplicates: [], refused: [] }
      : await addRepositories({
          db,
          mode: deploymentModeOf(c.env.DEPLOYMENT_MODE),
          workspaceId: state.workspaceId,
          actorUserId,
          actorLogin: user.login,
          app,
          recheckAppClaimability: true,
          repositories: admissions,
        });
  if (!outcome.ok) {
    if (
      (outcome.error === "not_manager" || outcome.error === "app_unavailable") &&
      outcome.created.length + outcome.duplicates.length > 0
    ) {
      // The authority failure came mid-loop: report the rows already written
      // and the refused remainder instead of discarding them.
      invalidateInstallationReposCache(c, app.id);
      appendD1BookmarkCookie(c, db);
      const workspaceName =
        (
          await db
            .prepare("SELECT name FROM workspaces WHERE id = ? AND deleted_at IS NULL")
            .bind(state.workspaceId)
            .first<{ name: string }>()
        )?.name ?? state.workspaceId;
      c.header("Cache-Control", "private, no-store");
      return c.html(
        repositoryAuthorizationResultPage({
          locale,
          workspaceName,
          workspaceId: state.workspaceId,
          added: outcome.created.map((repository) => ({
            owner: repository.repo_owner,
            name: repository.repo_name,
          })),
          refused: [
            ...outcome.duplicates.map((repository) => ({ ...repository, reason: "duplicate" as const })),
            ...outcome.refused.map((repository) => ({
              repo_id: repository.repo_id,
              owner: repository.owner,
              name: repository.name,
              reason: repository.reason,
            })),
          ],
        }),
        200,
      );
    }
    if (outcome.error === "not_manager") return fail("common.oauth.bindDenied", 403, "not_manager");
    if (outcome.error === "app_unavailable") {
      return fail("common.oauth.bindUnavailable", 404, "app_unavailable");
    }
    const copy: Record<"platform_app_unavailable" | "platform_app_required" | "platform_app_not_installed" | "shared_bot_not_in_plan", Parameters<typeof t>[1]> = {
      platform_app_unavailable: "targets.addDialog.platformUnavailable",
      platform_app_required: "targets.addDialog.platformFixed",
      platform_app_not_installed: "targets.addDialog.platformInstallRequired",
      shared_bot_not_in_plan: "targets.addDialog.sharedBotNotInPlan",
    };
    const key = copy[outcome.error];
    return c.html(
      setupNoticePage({
        titleKey: key,
        messageKey: key,
        params: outcome.error === "shared_bot_not_in_plan" ? { plan: outcome.plan ?? "" } : undefined,
        locale,
      }),
      409,
    );
  }

  // 11. The result page names what landed and what did not. Writes happened (or
  // were attempted), so the walk cache this isolate holds is stale either way.
  invalidateInstallationReposCache(c, app.id);
  appendD1BookmarkCookie(c, db);
  const workspaceName =
    (
      await db
        .prepare("SELECT name FROM workspaces WHERE id = ? AND deleted_at IS NULL")
        .bind(state.workspaceId)
        .first<{ name: string }>()
    )?.name ?? state.workspaceId;
  const refusedRows: AuthorizationResultRow[] = [
    ...refused,
    ...outcome.duplicates.map((repository) => ({ ...repository, reason: "duplicate" as const })),
    ...outcome.refused.map((repository) => ({
      repo_id: repository.repo_id,
      owner: repository.owner,
      name: repository.name,
      reason: repository.reason,
    })),
  ];
  c.header("Cache-Control", "private, no-store");
  return c.html(
    repositoryAuthorizationResultPage({
      locale,
      workspaceName,
      workspaceId: state.workspaceId,
      added: outcome.created.map((repository) => ({
        owner: repository.repo_owner,
        name: repository.repo_name,
      })),
      refused: refusedRows,
    }),
    200,
  );
}

function pullRequestWireColumns(row: {
  title: string | null;
  state: string;
  head_sha: string | null;
  author_login: string | null;
  reviewing: PullRequestReviewing;
}) {
  return {
    title: row.title ?? "",
    state: row.state === "merged" || row.state === "closed" ? row.state : "open",
    head_sha: row.head_sha ?? "",
    author_login: row.author_login ?? null,
    reviewing: row.reviewing,
  };
}

type ParseRepoFilterResult =
  | { ok: true; filter: { owner: string; repo: string } | null }
  | { ok: false };

function parseRepoFilter(c: DashboardContext): ParseRepoFilterResult {
  const raw = c.req.query("repo");
  if (raw === undefined) return { ok: true, filter: null };
  const slash = raw.indexOf("/");
  if (slash <= 0) return { ok: false };
  const owner = raw.slice(0, slash);
  const repo = raw.slice(slash + 1);
  if (repo === "" || repo.includes("/")) return { ok: false };
  return { ok: true, filter: { owner, repo } };
}

async function pullRequestsJson(
  c: DashboardContext,
  scope: LedgerScope,
  db: DashboardDb,
  filter: { owner: string; repo: string } | null,
): Promise<Response> {
  const { rows, repos } = await createReviewBotsStore(db).listPullRequests(scope, filter ?? undefined);
  return c.json({
    pull_requests: rows.map((row) => ({ ...row, ...pullRequestWireColumns(row) })),
    repos,
  });
}

const targetPullRequestsRoute = async (c: DashboardContext) => {
  c.header("Cache-Control", "private, no-store");
  const gate = await requireTargetManagerJson(c);
  if (!gate.ok) return gate.response;
  const parsed = parseRepoFilter(c);
  if (!parsed.ok) return c.json({ error: "invalid repo" }, 400);
  return pullRequestsJson(c, gate.scope, sessionForRead(gate.db, readD1Bookmark(c)), parsed.filter);
};

const workspacePullRequestsRoute = async (c: DashboardContext) => {
  c.header("Cache-Control", "private, no-store");
  const gate = await requireWorkspaceManagerJson(c);
  if (!gate.ok) return gate.response;
  const parsed = parseRepoFilter(c);
  if (!parsed.ok) return c.json({ error: "invalid repo" }, 400);
  return pullRequestsJson(c, gate.scope, sessionForRead(gate.db, readD1Bookmark(c)), parsed.filter);
};

const RECORD_PAGE_LIMIT = { default: 10, min: 1, max: 50 } as const;

const RECORD_PAGE_OFFSET_MAX = 100_000;

type ParsePagingResult = { ok: true; offset: number; limit: number } | { ok: false };

function parseRecordPaging(c: DashboardContext): ParsePagingResult {
  const rawLimit = c.req.query("limit");
  const rawOffset = c.req.query("offset");
  if (rawLimit !== undefined && !/^[0-9]+$/.test(rawLimit)) return { ok: false };
  if (rawOffset !== undefined && !/^[0-9]+$/.test(rawOffset)) return { ok: false };
  const requestedLimit = rawLimit === undefined ? RECORD_PAGE_LIMIT.default : Number(rawLimit);
  const offset = rawOffset === undefined ? 0 : Number(rawOffset);
  if (!Number.isSafeInteger(requestedLimit) || !Number.isSafeInteger(offset)) return { ok: false };
  if (offset > RECORD_PAGE_OFFSET_MAX) return { ok: false };
  const limit = Math.min(RECORD_PAGE_LIMIT.max, Math.max(RECORD_PAGE_LIMIT.min, requestedLimit));
  return { ok: true, offset, limit };
}

function pullRequestNumberOf(c: DashboardContext): number | null {
  const raw = c.req.param("number") ?? "";
  const number = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

type LedgerGate = () => Promise<
  | {
      ok: true;
      scope: LedgerScope;
      db: DashboardDb;
      store: ReturnType<typeof createReviewBotsStore>;
    }
  | { ok: false; response: Response }
>;

const pullRequestDetailRoute = async (c: DashboardContext, gateOf: LedgerGate) => {
  c.header("Cache-Control", "private, no-store");
  const gate = await gateOf();
  if (!gate.ok) {
    // A non-manager opening a rerun badge link lands on the PR detail route and gets
    // the immediate refusal banner; carry the comment-route hint on that 403 without
    // touching the manager read's D1 budget.
    if (gate.response.status !== 403) return gate.response;
    const member = await requireMember(c);
    if (!member.ok) return gate.response;
    const number = pullRequestNumberOf(c);
    const owner = c.req.param("owner") ?? "";
    const repo = c.req.param("repo") ?? "";
    const targetIdParam = c.req.param("targetId") ?? null;
    const ledger =
      number === null
        ? null
        : await rerunLedgerRow(member.db, member.scope.workspaceId, targetIdParam, owner, repo, number);
    const authorLogin = ledger !== null && ledger !== "ambiguous" ? ledger.authorLogin : null;
    return c.json(
      {
        error: "forbidden",
        can_use_comment_trigger: canUseCommentTrigger(member.session.login, authorLogin, owner),
      },
      403,
    );
  }
  const number = pullRequestNumberOf(c);
  if (number === null) return c.json({ error: "unknown pull request" }, 404);
  const owner = c.req.param("owner") ?? "";
  const repo = c.req.param("repo") ?? "";
  const readStore = createReviewBotsStore(sessionForRead(gate.db, readD1Bookmark(c)));
  const detail = await readStore.getPullRequestDetail(gate.scope, owner, repo, number);
  if (detail === null) return c.json({ error: "unknown pull request" }, 404);
  const { head, counts } = detail;
  return c.json({
    pull_request: {
      number: head.pr_number,
      owner: head.owner,
      repo: head.repo,
      ...pullRequestWireColumns(head),
      check_min_score: head.check_min_score ?? null,
      first_seen_at: head.first_seen_at,
      last_seen_at: head.last_seen_at,
    },
    counts,
    latest_review:
      head.latest_review === null
        ? null
        : {
            verdict: head.latest_review.verdict,
            model: head.latest_review.model ?? "",
            provider: head.latest_review.provider ?? "",
            reviewed_at: head.latest_review.reviewed_at,
            head_sha: head.latest_review.head_sha,
            round: head.latest_review.round ?? null,
            caps: head.latest_review.caps ?? null,
            score_version: head.latest_review.score_version ?? null,
            score: head.latest_review.score ?? null,
            confidence_pct: head.latest_review.confidence_pct ?? null,
            confidence_tier: head.latest_review.confidence_tier ?? null,
            calibration_status: head.latest_review.calibration_status ?? null,
            dimensions: head.latest_review.dimensions ?? null,
          },
  });
};

type PullRequestRecordSection = "findings" | "reviews" | "failures";

const pullRequestRecordsRoute = async (
  c: DashboardContext,
  gateOf: LedgerGate,
  section: PullRequestRecordSection,
) => {
  c.header("Cache-Control", "private, no-store");
  const gate = await gateOf();
  if (!gate.ok) return gate.response;
  const number = pullRequestNumberOf(c);
  if (number === null) return c.json({ error: "unknown pull request" }, 404);
  const paging = parseRecordPaging(c);
  if (!paging.ok) return c.json({ error: "invalid paging" }, 400);
  const owner = c.req.param("owner") ?? "";
  const repo = c.req.param("repo") ?? "";
  const { offset, limit } = paging;
  const readStore = createReviewBotsStore(sessionForRead(gate.db, readD1Bookmark(c)));
  if (section === "findings") {
    const rawSeverity = c.req.query("severity") ?? "";
    const rawUnclassified = c.req.query("unclassified") ?? "";
    const rawIncludeResolved = c.req.query("include_resolved") ?? "";
    const unclassified = rawUnclassified === "1";
    const includeResolved = rawIncludeResolved === "1";
    const malformed =
      (rawUnclassified !== "" && !unclassified) ||
      (rawIncludeResolved !== "" && !includeResolved) ||
      (unclassified && rawSeverity !== "") ||
      (rawSeverity !== "" && !isFindingSeverity(rawSeverity));
    if (malformed) {
      const head = await readStore.getPullRequestHead(gate.scope, owner, repo, number);
      if (head === null) return c.json({ error: "unknown pull request" }, 404);
      const outsideVocabulary = rawSeverity !== "" && !isFindingSeverity(rawSeverity);
      return c.json({ error: outsideVocabulary ? "invalid severity" : "invalid filter" }, 400);
    }
    const page = await readStore.listPullRequestFindings(gate.scope, owner, repo, number, {
      offset,
      limit,
      severity: rawSeverity === "" ? null : rawSeverity,
      unclassified,
      includeResolved,
    });
    if (page === null) return c.json({ error: "unknown pull request" }, 404);
    return c.json({
      items: page.items.map((finding) => ({
        review_finding_id: finding.review_finding_id,
        finding_id: finding.finding_id,
        severity: finding.severity ?? "",
        title: finding.title ?? "",
        file_path: finding.file_path ?? "",
        line: finding.line,
        body: finding.body ?? "",
        fix: finding.fix ?? null,
        review_round: finding.review_round,
        state: finding.state,
        last_seen_round: finding.last_seen_round ?? null,
        resolution_summary: finding.resolution_summary ?? null,
      })),
      total: page.total,
      limit,
    });
  }
  if (section === "reviews") {
    const page = await readStore.listPullRequestReviews(gate.scope, owner, repo, number, { offset, limit });
    if (page === null) return c.json({ error: "unknown pull request" }, 404);
    return c.json({
      items: page.items.map((review) => ({
        verdict: review.verdict,
        model: review.model ?? "",
        provider: review.provider ?? "",
        reviewed_at: review.reviewed_at,
        head_sha: review.head_sha,
        round: review.round,
        severity_counts: review.severity_counts,
        score: review.score,
        confidence_pct: review.confidence_pct,
        confidence_tier: review.confidence_tier,
        calibration_status: review.calibration_status,
        dimensions: review.dimensions,
        caps: review.caps ?? null,
        score_version: review.score_version ?? null,
        duration_ms: review.duration_ms,
      })),
      total: page.total,
      limit,
    });
  }
  const rawScope = c.req.query("scope") ?? "";
  if (rawScope !== "" && rawScope !== "head" && rawScope !== "all") {
    return c.json({ error: "invalid scope" }, 400);
  }
  const lostReply = await getLostReplySettleMs(gate.db);
  const page = await readStore.listPullRequestFailures(
    gate.scope,
    owner,
    repo,
    number,
    {
      offset,
      limit,
      history: rawScope === "all",
    },
    { settleMs: lostReply.settleMs, settleDegraded: lostReply.degraded },
  );
  if (page === null) return c.json({ error: "unknown pull request" }, 404);
  return c.json({ items: page.items, total: page.total, limit, pending: page.pending ?? [] });
};

const pullRequestFeedbackRoute = async (c: DashboardContext, gateOf: LedgerGate) => {
  c.header("Cache-Control", "private, no-store");
  const gate = await gateOf();
  if (!gate.ok) return gate.response;
  const number = pullRequestNumberOf(c);
  if (number === null) return c.json({ error: "unknown pull request" }, 404);
  const owner = c.req.param("owner") ?? "";
  const repo = c.req.param("repo") ?? "";
  const items = await listPullRequestFindingFeedback(gate.db, {
    workspaceId: gate.scope.workspaceId,
    ...(gate.scope.kind === "target" ? { targetId: gate.scope.targetId } : {}),
    owner,
    repo,
    prNumber: number,
  });
  return c.json({ items });
};

const findingFeedbackWriteRoute = async (c: DashboardContext) => {
  c.header("Cache-Control", "private, no-store");
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return c.json({ error: "invalid body" }, 400);
  }
  const body = raw as Record<string, unknown>;
  const signal = typeof body.signal === "string" ? body.signal : "";
  const rawNote = body.note;
  let note: string | null | undefined;
  if (rawNote === undefined || rawNote === null) note = rawNote;
  else if (typeof rawNote === "string") note = rawNote;
  else return c.json({ error: "invalid note" }, 400);
  const result = await recordFindingFeedback(member.db, {
    id: crypto.randomUUID(),
    workspaceId: member.scope.workspaceId,
    reviewFindingId: c.req.param("reviewFindingId") ?? "",
    signal,
    note,
    actor: member.session.login,
    now: new Date().toISOString(),
  });
  if (result.kind === "invalid") return c.json({ error: result.error }, 400);
  if (result.kind === "not_found") return c.json({ error: "not found" }, 404);
  return c.json({ feedback: result.feedback });
};

const findingFeedbackDeleteRoute = async (c: DashboardContext) => {
  c.header("Cache-Control", "private, no-store");
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  const result = await deleteFindingFeedback(member.db, {
    workspaceId: member.scope.workspaceId,
    reviewFindingId: c.req.param("reviewFindingId") ?? "",
  });
  return c.json({ deleted: result.deleted });
};

const feedbackCandidatesRoute = async (c: DashboardContext, gateOf: LedgerGate) => {
  c.header("Cache-Control", "private, no-store");
  const gate = await gateOf();
  if (!gate.ok) return gate.response;
  const rawLimit = c.req.query("limit");
  let limit: number | undefined;
  if (rawLimit !== undefined) {
    if (!/^[0-9]+$/.test(rawLimit) || !Number.isSafeInteger(Number(rawLimit))) {
      return c.json({ error: "invalid limit" }, 400);
    }
    limit = Number(rawLimit);
  }
  const result = await listFeedbackPromotionCandidates(gate.db, {
    workspaceId: gate.scope.workspaceId,
    ...(gate.scope.kind === "target" ? { targetId: gate.scope.targetId } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  return c.json({ path_ignore: result.pathIgnore, custom_rule: result.customRule });
};

const feedbackPromoteRoute = async (c: DashboardContext) => {
  c.header("Cache-Control", "private, no-store");
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return c.json({ error: "invalid body" }, 400);
  }
  const body = raw as Record<string, unknown>;
  if (!Array.isArray(body.feedback_ids)) {
    return c.json({ error: "feedback_ids must be an array of strings" }, 400);
  }
  const scope = typeof body.scope === "string" ? body.scope : "";
  const kind = typeof body.kind === "string" ? body.kind : "";
  const value = typeof body.value === "string" ? body.value : "";
  const targetId = typeof body.target_id === "string" ? body.target_id : undefined;
  const result = await promoteFindingFeedbackToRule(member.db, {
    workspaceId: member.scope.workspaceId,
    ...(targetId !== undefined ? { targetId } : {}),
    scope,
    kind,
    value,
    feedbackIds: body.feedback_ids as string[],
    updatedBy: member.session.login,
    now: new Date().toISOString(),
  });
  if (result.kind === "invalid") return c.json({ error: result.error }, 400);
  if (result.kind === "not_found") return c.json({ error: "not found" }, 404);
  return c.json({ value: result.value, feedback_updated: result.feedbackUpdated, rules: result.rules });
};


type TargetListRow = {
  target_id: string;
  repo_id: number | null;
  repo_owner: string | null;
  repo_name: string | null;
  bot_id: string;
  app_name: string;
  review_enabled: number;
  follow_workspace_defaults: number;
  last_reviewed_at: string | null;
  reviews_total: number;
  reviews_7d: number;
  blocked: boolean;
  blocked_reason: BlockedReason | null;
};

const targetListRoute = async (c: DashboardContext): Promise<Response> => {
  const gate = await requireMember(c);
  if (!gate.ok) return gate.response;
  const targets = await createTargetsStore(gate.db).listLiveWithApp(gate.scope.workspaceId);
  const defaults = workspaceDefaultsOfListRow(targets[0]);
  const appIds = [...new Set(targets.map((target) => target.app_id))];
  const appTenancy = new Map<string, Pick<GithubAppRow, "id" | "scope" | "workspace_id">>();
  if (appIds.length > 0) {
    const { results } = await gate.db
      .prepare(
        `SELECT g.id, g.scope,
                (SELECT w.workspace_id FROM app_workspaces w
                   JOIN workspaces ws ON ws.id = w.workspace_id AND ws.deleted_at IS NULL
                  WHERE w.app_id = g.id
                  ORDER BY (w.workspace_id = ?2) DESC, w.workspace_id
                  LIMIT 1) AS workspace_id
           FROM github_apps g
          WHERE g.id IN (SELECT value FROM json_each(?1)) AND g.deleted_at IS NULL`,
      )
      .bind(JSON.stringify(appIds), gate.scope.workspaceId)
      .all<Pick<GithubAppRow, "id" | "scope" | "workspace_id">>();
    for (const row of results) appTenancy.set(row.id, row);
  }
  const rows: TargetListRow[] = targets.map((target) => {
    const app = appTenancy.get(target.app_id);
    const blockedReason = app === undefined ? null : blockedReasonFor(app, gate.scope.workspaceId);
    return {
      target_id: target.id,
      repo_id: target.repo_id,
      repo_owner: target.repo_owner,
      repo_name: target.repo_name,
      bot_id: target.app_id,
      app_name: target.app_name,
      review_enabled: effectiveTargetSettings(target, defaults).reviewEnabled ? 1 : 0,
      follow_workspace_defaults: target.follow_workspace_defaults,
      last_reviewed_at: target.last_reviewed_at,
      reviews_total: target.reviews_total,
      reviews_7d: target.reviews_7d,
      blocked: blockedReason !== null,
      blocked_reason: blockedReason,
    };
  });
  return c.json({ targets: rows });
};

const INSTALLATION_REPOS_CACHE_TTL_MS = 30_000;
/** Per-isolate entry ceiling: the TTL bounds reuse, this bounds retained payloads. */
const INSTALLATION_REPOS_CACHE_MAX_ENTRIES = 16;
const INSTALLATION_REPOS_CONCURRENCY = 5;

type WalkedInstallationRepos = {
  /** Every listed repository of the walked installations, by id. */
  byRepoId: Map<number, InstallationRepository>;
  installations: Array<{ installationId: number; legacy: boolean }>;
  /** Listed and directly admissible here (live target, legacy binding, or App ownership): creation needs no authorization. */
  usableRepoIds: Set<number>;
  /** Listed but not admitted: selecting one starts the App-user authorization. */
  availableRepoIds: Set<number>;
  /** Listed but held by another workspace: hidden from the dialog and refused as unclaimed. */
  takenRepoIds: Set<number>;
  /** The installation that admitted each usable repository — the write-time admission gate's legacy branch is bound to it. */
  admittedBy: Map<number, number>;
  /** The installation that LISTED each repository — the authorization request pairs it with the repository. */
  installationByRepo: Map<number, number>;
  failures: number;
};

type InstallationReposCacheBucket = {
  /** Bumped by every invalidation, so an older in-flight walk cannot reinsert. */
  version: number;
  /**
   * Keys are `appId\0installationId`: ONLY GitHub's own listing is cached.
   * Workspace facts (live targets, legacy bindings) are re-read on every
   * response, so another isolate's target cannot leak through this cache.
   */
  entries: Map<string, { expiresAt: number; value: InstallationRepository[] }>;
};

const installationReposCache = new WeakMap<object, InstallationReposCacheBucket>();

/**
 * The cache host is the STABLE base binding, never a request's session handle:
 * a `first-primary` session keys its own WeakMap entry, and an entry written
 * under one is invisible to the other.
 */
function cacheHostOf(base: object | null): object | null {
  if (base === null) return null;
  if ("raw" in base) {
    const raw = base.raw;
    if (raw !== null && typeof raw === "object") return raw;
  }
  return base;
}

function installationReposCacheBucket(host: object): InstallationReposCacheBucket {
  let bucket = installationReposCache.get(host);
  if (!bucket) {
    bucket = { version: 0, entries: new Map() };
    installationReposCache.set(host, bucket);
  }
  return bucket;
}

/**
 * Advance the base-binding generation and drop this App's entries. Exported
 * for the operator console: its App scope switch writes the same column from a
 * different mount, so it must reach this same generation.
 */
export function invalidateInstallationReposCacheFor(base: object | null, appId: string): void {
  const host = cacheHostOf(base);
  if (host === null) return;
  const bucket = installationReposCacheBucket(host);
  bucket.version += 1;
  const prefix = `${appId}\u0000`;
  for (const key of bucket.entries.keys()) {
    if (key.startsWith(prefix)) bucket.entries.delete(key);
  }
}

function invalidateInstallationReposCache(c: DashboardContext, appId: string): void {
  invalidateInstallationReposCacheFor(dashboardD1(c.env), appId);
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await fn(items[index]!, index);
      }
    }),
  );
  return results;
}

async function walkInstallationRepositories(
  db: DashboardDb,
  app: GithubAppRow,
  workspaceId: string,
  encryptionKey: string | undefined,
  options: { refresh?: boolean; cacheHost?: object | null } = {},
): Promise<WalkedInstallationRepos | null> {
  const cacheHost = options.cacheHost ?? null;
  const nowMs = Date.now();
  const bucket = cacheHost === null ? null : installationReposCacheBucket(cacheHost);
  const version = bucket?.version ?? 0;
  const apps = createReviewBotsStore(db);
  const owner = app.workspace_id === workspaceId;
  const targets = createTargetsStore(db);
  // Repositories this workspace already holds: the live target is the
  // ownership fact (numeric id, or a legacy name-only row matched by
  // owner/name), so a listed one needs no new authorization.
  const ownRepos = owner
    ? null
    : { ids: new Set<number>(), names: new Set<string>() };
  if (ownRepos !== null) {
    for (const target of await targets.listLiveByWorkspaceBot(app.id, workspaceId)) {
      if (target.repo_id !== null) ownRepos.ids.add(target.repo_id);
      else if (target.repo_owner !== null && target.repo_name !== null) {
        ownRepos.names.add(`${target.repo_owner}/${target.repo_name}`.toLowerCase());
      }
    }
  }
  const [visibleInstallations, takenRepoIds, takenRepoNames, boundElsewhere] = await Promise.all([
    installationsVisibleTo(apps, app, workspaceId),
    // Repository-level ownership filtering applies to the App owner too: an
    // installation's account does not make another workspace's target this
    // workspace's option.
    apps.listTakenRepoIds(app.id, workspaceId),
    apps.listTakenRepoNames(app.id, workspaceId),
    apps.listInstallationsBoundElsewhere(app.id, workspaceId),
  ]);
  // Another live workspace's legacy binding owns that installation outright
  // (D9), whatever compatibility fact put it in this scope.
  const installations = visibleInstallations.filter(
    (installation) => !boundElsewhere.has(installation.installation_id),
  );

  const listingKey = (installationId: number): string => `${app.id}\u0000${installationId}`;
  const cachedListing = (installationId: number): InstallationRepository[] | null => {
    if (bucket === null || options.refresh === true) return null;
    const cached = bucket.entries.get(listingKey(installationId));
    if (cached === undefined) return null;
    if (cached.expiresAt <= nowMs) {
      bucket.entries.delete(listingKey(installationId));
      return null;
    }
    return cached.value;
  };
  const rememberListing = (installationId: number, repositories: InstallationRepository[]): void => {
    if (bucket === null || bucket.version !== version) return;
    const entries = bucket.entries;
    entries.delete(listingKey(installationId));
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= nowMs) entries.delete(key);
    }
    // All entries share one TTL and are re-inserted at the tail, so insertion
    // order is expiry order: the head is the entry closest to its deadline.
    while (entries.size >= INSTALLATION_REPOS_CACHE_MAX_ENTRIES) {
      const oldest = entries.keys().next();
      if (oldest.done === true) break;
      entries.delete(oldest.value);
    }
    entries.set(listingKey(installationId), {
      expiresAt: Date.now() + INSTALLATION_REPOS_CACHE_TTL_MS,
      value: repositories,
    });
  };

  const needsFetch = installations.some(
    (installation) => cachedListing(installation.installation_id) === null,
  );
  let jwt = "";
  if (needsFetch) {
    if (!encryptionKey) return null;
    try {
      const pem = await createSecretbox(encryptionKey).decryptSecret(
        app.private_key_enc,
        `github_apps.private_key_enc:${app.id}`,
      );
      jwt = await mintInstallationJwt(app.github_app_id, pem);
    } catch (err) {
      logSettingsFailure("installation_repositories_key", app.id, err);
      return null;
    }
  }

  const perInstallation = await mapBounded(
    installations,
    INSTALLATION_REPOS_CONCURRENCY,
    async (installation) => {
      const cached = cachedListing(installation.installation_id);
      if (cached !== null) return cached;
      const token = await mintInstallationAccessToken(installation.installation_id, jwt);
      if (token === null) return null;
      const repositories = await fetchInstallationRepositories(token);
      if (repositories !== null) rememberListing(installation.installation_id, repositories);
      return repositories;
    },
  );

  const byRepoId = new Map<number, InstallationRepository>();
  const usableRepoIds = new Set<number>();
  const availableRepoIds = new Set<number>();
  const taken = new Set<number>();
  const admittedBy = new Map<number, number>();
  const installationByRepo = new Map<number, number>();
  const legacyInstallation = new Map(
    installations.map((installation) => [installation.installation_id, installation.legacy]),
  );
  let failures = 0;
  for (let i = 0; i < installations.length; i += 1) {
    const installation = installations[i]!;
    const repositories = perInstallation[i] ?? null;
    if (repositories === null) {
      failures += 1;
      continue;
    }
    for (const repository of repositories) {
      // Another workspace's live target is not this workspace's option —
      // for the App owner as well: keep the id (so a submit answers 404) and
      // nothing else. A legacy name-only target matches the walked canonical
      // identity case-insensitively.
      if (
        takenRepoIds.has(repository.repo_id) ||
        takenRepoNames.has(`${repository.owner}/${repository.name}`.toLowerCase())
      ) {
        taken.add(repository.repo_id);
        continue;
      }
      if (!byRepoId.has(repository.repo_id)) byRepoId.set(repository.repo_id, repository);
      if (!installationByRepo.has(repository.repo_id)) {
        installationByRepo.set(repository.repo_id, installation.installation_id);
      }
      if (
        legacyInstallation.get(installation.installation_id) === true ||
        owner ||
        (ownRepos !== null &&
          (ownRepos.ids.has(repository.repo_id) ||
            ownRepos.names.has(`${repository.owner}/${repository.name}`.toLowerCase())))
      ) {
        usableRepoIds.add(repository.repo_id);
        admittedBy.set(repository.repo_id, installation.installation_id);
      } else {
        availableRepoIds.add(repository.repo_id);
      }
    }
  }
  return {
    byRepoId,
    installations: installations.map((installation) => ({
      installationId: installation.installation_id,
      legacy: installation.legacy,
    })),
    usableRepoIds,
    availableRepoIds,
    takenRepoIds: taken,
    admittedBy,
    installationByRepo,
    failures,
  };
}

const appInstallationRepositoriesRoute = async (c: DashboardContext): Promise<Response> => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const app = await resolveScopedApp(
    createReviewBotsStore(member.db),
    c.req.param("appId") ?? "",
    member.scope,
  );
  if (!app) return c.json({ error: "unknown app" }, 404);
  // Repository names/ids are member-readable; adding and reviewing keep their own gates.
  // Forcing a walk mints installation tokens, so `refresh` is a manager switch.
  // Members ignore it and reuse a warm cache; a cold or expired cache still fetches.
  const refresh = canManageApp(member.scope) && c.req.query("refresh") === "1";
  const walked = await walkInstallationRepositories(
    member.db,
    app,
    member.scope.workspaceId,
    c.env.DASHBOARD_ENCRYPTION_KEY,
    { refresh, cacheHost: cacheHostOf(dashboardD1(c.env)) },
  );
  if (walked === null || (walked.installations.length > 0 && walked.failures === walked.installations.length)) {
    return c.json({ error: "installation_repositories_unavailable" }, 502);
  }
  // Workspace-scoped read: another workspace's live rows are never loaded.
  const liveTargets = await createTargetsStore(member.db).listLiveByWorkspaceBot(
    app.id,
    member.scope.workspaceId,
  );
  const ownRepoIds = new Set<number>();
  const ownNames = new Set<string>();
  for (const target of liveTargets) {
    if (target.repo_id !== null) ownRepoIds.add(target.repo_id);
    else if (target.repo_owner !== null && target.repo_name !== null) {
      ownNames.add(`${target.repo_owner}/${target.repo_name}`.toLowerCase());
    }
  }
  return c.json({
    // Accessible repositories, directly admissible or not: an unadmissible one
    // is offered and its submit starts the authorization. Repositories another
    // workspace holds never reach this list.
    repositories: [...walked.byRepoId.values()]
      .filter((repository) => !walked.takenRepoIds.has(repository.repo_id))
      .map((repository) => ({
        ...repository,
        // The dialog's "already added" predicate: THIS workspace's live target.
        claimed:
          ownRepoIds.has(repository.repo_id) ||
          ownNames.has(`${repository.owner}/${repository.name}`.toLowerCase()),
        claim_state: walked.usableRepoIds.has(repository.repo_id) ? "claimed" : "unclaimed",
      })),
    degraded: walked.failures > 0,
  });
};

function parseRepositoryBodyRow(value: unknown): { repo_id: number; owner: string; name: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as { repo_id?: unknown; owner?: unknown; name?: unknown };
  if (typeof row.repo_id !== "number" || !Number.isInteger(row.repo_id) || row.repo_id <= 0) return null;
  if (typeof row.owner !== "string" || row.owner.trim() === "") return null;
  if (typeof row.name !== "string" || row.name.trim() === "") return null;
  return { repo_id: row.repo_id, owner: row.owner.trim(), name: row.name.trim() };
}

/** Why one selected repository was not added. */
type AddRepositoryRefusal =
  | "not_admin"
  | "repo_unclaimed"
  | "platform_app_unavailable"
  | "platform_app_required"
  | "platform_app_not_installed"
  | "legacy_ambiguous"
  | "not_manager"
  | "app_unavailable";

/** One repository the caller selected, with the facts the loop needs. */
type RepositoryAdmissionRef = {
  repo_id: number;
  owner: string;
  name: string;
  installation_id: number;
  /** GitHub's user-token listing proved this login administers it. */
  admin: boolean;
  /** A live target, legacy binding or App ownership already admits it. */
  admitted: boolean;
};

type AddedRepository = {
  target_id: string;
  repo_id: number;
  repo_owner: string;
  repo_name: string;
};

type RefusedRepository = { repo_id: number; owner: string; name: string; reason: AddRepositoryRefusal };

type AddRepositoriesOutcome =
  | {
      ok: false;
      error:
        | "platform_app_unavailable"
        | "platform_app_required"
        | "platform_app_not_installed"
        | "shared_bot_not_in_plan"
        | "not_manager"
        | "app_unavailable";
      plan?: string;
      /** Rows written before the authority failure, reported not swallowed. */
      created: AddedRepository[];
      duplicates: Array<{ repo_id: number; owner: string; name: string }>;
      refused: RefusedRepository[];
    }
  | {
      ok: true;
      created: AddedRepository[];
      duplicates: Array<{ repo_id: number; owner: string; name: string }>;
      refused: RefusedRepository[];
    };

/**
 * The ONE target-creation loop, shared by `POST /api/targets` and the App-user
 * callback. The plan/platform and shared-bot gates are written once here, so a
 * repository added after authorization cannot skip a rule the route enforces.
 *
 * Per repository: an already-admitted repository is created directly (live
 * target, legacy binding or App ownership); otherwise GitHub's admin bit is
 * the authority to create in one guarded batch. A refusal is per repository —
 * earlier successes stay written, later repositories are still attempted, and
 * the caller reports the exact list.
 */
async function addRepositories(input: {
  db: DashboardDb;
  mode: DeploymentMode;
  workspaceId: string;
  actorUserId: string;
  actorLogin: string;
  app: Pick<GithubAppRow, "id">;
  /**
   * `true` for the App-user callback. The route holds the actor guard alone:
   * its compatibility admissions (a live target or legacy binding on a
   * since-unshared App) are the admission gate's, not the App-catalog's, to
   * decide.
   */
  recheckAppClaimability: boolean;
  repositories: readonly RepositoryAdmissionRef[];
}): Promise<AddRepositoriesOutcome> {
  const empty: Pick<AddRepositoriesOutcome & { ok: false }, "created" | "duplicates" | "refused"> = {
    created: [],
    duplicates: [],
    refused: [],
  };
  const platform = await resolveAddRepositoryApp(input.db, input.workspaceId, input.mode, input.app.id);
  if (!platform.ok) return { ok: false, error: platform.reason, ...empty };
  const apps = createReviewBotsStore(input.db);
  const botScope = (await apps.chainNeedsSharedBot(input.app.id, input.workspaceId)) ? "shared" : "own";
  const verdict = await checkEntitlement({
    db: input.db,
    mode: input.mode,
    workspaceId: input.workspaceId,
    kind: "shared-bot",
    botScope,
  });
  if (!verdict.ok && verdict.refusal.kind === "shared-bot") {
    return {
      ok: false,
      error: "shared_bot_not_in_plan",
      plan: verdict.refusal.planId,
      ...empty,
    };
  }
  const created: AddedRepository[] = [];
  const duplicates: Array<{ repo_id: number; owner: string; name: string }> = [];
  const refused: RefusedRepository[] = [];
  for (const [index, repository] of input.repositories.entries()) {
    const repo = { repo_id: repository.repo_id, owner: repository.owner, name: repository.name };
    const repositoryRef = { repoId: repository.repo_id, owner: repository.owner, name: repository.name };
    if (!repository.admitted && !repository.admin) {
      refused.push({ ...repo, reason: "not_admin" });
      continue;
    }
    // EVERY path re-checks the acting manager and the App's claimability
    // inside the write — the route's direct create included. An already
    // admitted repository keeps the owner/legacy admission gate; one GitHub's
    // repository-admin answer just proved is admitted by that proof alone.
    const outcome = await apps.createAdmittedTarget({
      appId: input.app.id,
      installationId: repository.installation_id,
      workspaceId: input.workspaceId,
      actorUserId: input.actorUserId,
      actorLogin: input.actorLogin,
      repo: repositoryRef,
      mode: input.mode,
      recheckAppClaimability: input.recheckAppClaimability,
      repositoryProven: !repository.admitted,
    });
    // A demotion or an unshared App refuses the WRITE, not just the pre-check:
    // the actor is shared by the whole attempt, so the loop stops here — but
    // the rows already written are REPORTED, never swallowed.
    if (outcome.outcome === "not_manager" || outcome.outcome === "app_unavailable") {
      return {
        ok: false,
        error: outcome.outcome,
        created,
        duplicates,
        refused: input.repositories.slice(index).map((rest) => ({
          repo_id: rest.repo_id,
          owner: rest.owner,
          name: rest.name,
          reason: outcome.outcome,
        })),
      };
    }
    if (outcome.outcome === "created") {
      created.push({
        target_id: outcome.target.id,
        repo_id: repository.repo_id,
        repo_owner: repository.owner,
        repo_name: repository.name,
      });
      continue;
    }
    if (outcome.outcome === "duplicate") {
      duplicates.push(repo);
      continue;
    }
    refused.push({ ...repo, reason: outcome.outcome });
  }
  return { ok: true, created, duplicates, refused };
}

const targetCreateRoute = async (c: DashboardContext): Promise<Response> => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  let botId = "";
  let rawRepositories: unknown = null;
  try {
    const body = (await c.req.json()) as { bot_id?: unknown; repositories?: unknown };
    botId = typeof body.bot_id === "string" ? body.bot_id.trim() : "";
    rawRepositories = body.repositories;
  } catch {
  }
  const repositories: Array<{ repo_id: number; owner: string; name: string }> = [];
  if (Array.isArray(rawRepositories)) {
    for (const entry of rawRepositories) {
      const parsed = parseRepositoryBodyRow(entry);
      if (parsed === null) return c.json({ error: "invalid repository" }, 400);
      repositories.push(parsed);
    }
  }
  if (botId === "" || repositories.length === 0) {
    return c.json({ error: "no repositories selected" }, 400);
  }
  // A signed authorization names each repository once; a duplicate id would
  // mint a state the callback must reject, so refuse it here instead.
  if (new Set(repositories.map((repository) => repository.repo_id)).size !== repositories.length) {
    return c.json({ error: "invalid repository" }, 400);
  }
  // One signed authorization carries at most this many repositories; refuse
  // before any GitHub call so an oversized request costs nothing.
  if (repositories.length > APP_USER_STATE_MAX_REPOS) {
    return c.json({ error: "too_many_repositories" }, 400);
  }
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  // The Free block runs before any App lookup: it answers from the workspace's
  // own plan/default state and the requested id alone, so naming an App the
  // workspace cannot see still gets the platform verdict, and a crafted
  // request never reaches GitHub. Pro/Unlimited pass straight through.
  const platformVerdict = await resolveAddRepositoryApp(
    member.db,
    member.scope.workspaceId,
    mode,
    botId,
  );
  if (!platformVerdict.ok) return c.json({ error: platformVerdict.reason }, 409);
  const apps = createReviewBotsStore(member.db);
  const named = await apps.getAppById(botId);
  if (!named || named.deleted_at !== null) return c.json({ error: "unknown app" }, 404);
  const app = await resolveScopedApp(apps, String(named.github_app_id), member.scope);
  if (!app) return c.json({ error: "unknown app" }, 404);
  const walked = await walkInstallationRepositories(
    member.db,
    app,
    member.scope.workspaceId,
    c.env.DASHBOARD_ENCRYPTION_KEY,
    { refresh: true, cacheHost: cacheHostOf(dashboardD1(c.env)) },
  );
  if (walked === null || walked.failures > 0) {
    return c.json({ error: "installation_repositories_unavailable" }, 502);
  }
  // A repository another workspace holds is not this workspace's to add: the
  // dialog never listed it, and a crafted submit answers the unclaimed 404 with
  // zero writes (responses start only for repositories this walk admitted).
  const takenRepoIds = repositories
    .filter((repository) => walked.takenRepoIds.has(repository.repo_id))
    .map((repository) => repository.repo_id);
  if (takenRepoIds.length > 0) {
    return c.json({ error: "target_repo_unclaimed", repo_ids: [...new Set(takenRepoIds)] }, 404);
  }
  const missingRepoIds = repositories
    .filter((repository) => !walked.byRepoId.has(repository.repo_id))
    .map((repository) => repository.repo_id);
  if (missingRepoIds.length > 0) {
    return c.json({ error: "repository_not_installed", repo_ids: [...new Set(missingRepoIds)] }, 400);
  }
  // Owner and name come from GitHub's walked row, never from the request: a
  // crafted pair must not land in a target or evade the legacy name-only
  // duplicate guard.
  const canonical = repositories.map((repository) => {
    const row = walked.byRepoId.get(repository.repo_id);
    if (row === undefined) throw new Error("dashboards: walked repository lost its identity");
    return row;
  });
  // Any unclaimed selection sends the WHOLE batch through one authorization:
  // the batch is all-or-nothing before the callback, which then reports each
  // repository's outcome. Zero writes happen here.
  if (canonical.some((repository) => walked.availableRepoIds.has(repository.repo_id))) {
    const secrets = dashboardSecrets(c.env);
    if (!secrets) return c.text("dashboard OAuth is not configured", 500);
    const pairs = canonical.map((repository) => {
      const installationId = walked.installationByRepo.get(repository.repo_id);
      if (installationId === undefined) {
        throw new Error("dashboards: walked repository lost its installation");
      }
      return [repository.repo_id, installationId] as [number, number];
    });
    const started = await mintAppUserState(c, secrets, {
      login: member.session.login,
      workspaceId: member.scope.workspaceId,
      app,
      intent: "add-repositories",
      repos: pairs,
    });
    if (started === null) return c.json({ error: "credentials_incomplete" }, 409);
    return c.json({
      authorization_required: true,
      authorize_url: started.authorizeUrl,
      repo_ids: [...new Set(canonical.map((repository) => repository.repo_id))],
    });
  }
  const outcome = await addRepositories({
    db: member.db,
    mode,
    workspaceId: member.scope.workspaceId,
    actorUserId: member.user.id,
    actorLogin: member.user.github_login,
    app,
    recheckAppClaimability: false,
    repositories: canonical.map((repository) => {
      // The admission's own installation (legacy binding or live target) wins
      // over the listing's: the write gate's legacy branch is bound to it.
      const installationId =
        walked.admittedBy.get(repository.repo_id) ?? walked.installationByRepo.get(repository.repo_id);
      if (installationId === undefined) {
        throw new Error("dashboards: walked repository lost its installation");
      }
      return {
        ...repository,
        installation_id: installationId,
        // The walk admitted every remaining selection (live target,
        // legacy-bound or owned), so the loop's create path runs here.
        admin: true,
        admitted: true,
      };
    }),
  });
  // The write loop may have changed the target facts the walk caches;
  // invalidate even for partial refusals so the next dialog read is fresh.
  invalidateInstallationReposCache(c, app.id);
  if (!outcome.ok) {
    if (outcome.error === "shared_bot_not_in_plan") {
      return keyed400(c, "targets.addDialog.sharedBotNotInPlan", { plan: outcome.plan ?? "" });
    }
    if (outcome.error === "not_manager") {
      return c.json(
        { error: "forbidden", created: outcome.created, duplicates: outcome.duplicates, refused: outcome.refused },
        403,
      );
    }
    if (outcome.error === "app_unavailable") {
      return c.json(
        { error: "unknown app", created: outcome.created, duplicates: outcome.duplicates, refused: outcome.refused },
        404,
      );
    }
    return c.json(
      { error: outcome.error, created: outcome.created, duplicates: outcome.duplicates, refused: outcome.refused },
      409,
    );
  }
  // The write re-checked the plan/platform and admission rules inside its own
  // batch: a downgrade during the walk refuses there, not as a duplicate.
  // Rows already created stay written and every refusal is named.
  const unclaimed = outcome.refused.filter((repository) => repository.reason === "repo_unclaimed");
  if (unclaimed.length > 0) {
    return c.json(
      {
        error: "target_repo_unclaimed",
        created: outcome.created,
        duplicates: outcome.duplicates,
        refused: outcome.refused,
        repo_ids: [...new Set(unclaimed.map((repository) => repository.repo_id))],
      },
      404,
    );
  }
  const ambiguous = outcome.refused.find((repository) => repository.reason === "legacy_ambiguous");
  if (ambiguous !== undefined) {
    return c.json(
      {
        error: "legacy_ambiguous",
        created: outcome.created,
        duplicates: outcome.duplicates,
        refused: outcome.refused,
      },
      409,
    );
  }
  const planRefusal = outcome.refused.find(
    (repository) =>
      repository.reason === "platform_app_unavailable" ||
      repository.reason === "platform_app_required" ||
      repository.reason === "platform_app_not_installed",
  );
  if (planRefusal !== undefined) {
    return c.json(
      {
        error: planRefusal.reason,
        created: outcome.created,
        duplicates: outcome.duplicates,
        refused: outcome.refused,
      },
      409,
    );
  }
  if (outcome.refused.length > 0) {
    return c.json(
      {
        error: outcome.refused[0]!.reason,
        created: outcome.created,
        duplicates: outcome.duplicates,
        refused: outcome.refused,
      },
      403,
    );
  }
  return c.json({ created: outcome.created, duplicates: outcome.duplicates }, 201);
};


type ReviewSettingsPayload = {
  trigger_mode: ReviewTriggerMode;
  review_level: ReviewLevel | null;
  check_min_score: number;
  check_pass_verdicts: PrVerdict[];
  check_pass_verdicts_readable: boolean;
  review_drafts: boolean;
  review_enabled: boolean;
};

type TargetEffectivePayload = ReviewSettingsPayload;

function reviewSettingsPayload(settings: EffectiveTargetSettings): ReviewSettingsPayload {
  return {
    trigger_mode: settings.triggerMode,
    review_level: settings.level,
    check_min_score: settings.checkMinScore,
    check_pass_verdicts: [...settings.checkPassVerdicts],
    check_pass_verdicts_readable: settings.checkPassVerdictsReadable,
    review_drafts: settings.reviewDrafts,
    review_enabled: settings.reviewEnabled,
  };
}

function workspaceDefaultsPayload(defaults: WorkspaceReviewDefaults): ReviewSettingsPayload {
  return reviewSettingsPayload(defaults);
}

type TargetSettingsPayload = {
  target_id: string;
  repo_id: number | null;
  repo_owner: string | null;
  repo_name: string | null;
  bot_id: string;
  app_name: string;
  app_id: number | null;
  app_avatar_url: string | null;
  review_enabled: number;
  follow_workspace_defaults: number;
  review_drafts: 0 | 1;
};

async function targetSettingsPayload(
  db: DashboardDb,
  target: ReviewTargetRow,
  defaults: WorkspaceReviewDefaults,
): Promise<{
  target: TargetSettingsPayload;
  effective: TargetEffectivePayload;
  defaults: ReviewSettingsPayload;
  overrides: ReviewConfigOverrides;
}> {
  const app = await createReviewBotsStore(db).getAppById(target.app_id);
  const effective = effectiveTargetSettings(target, defaults);
  return {
    target: {
      target_id: target.id,
      repo_id: target.repo_id,
      repo_owner: target.repo_owner,
      repo_name: target.repo_name,
      bot_id: target.app_id,
      app_name: app === null ? "" : appDisplayName(app),
      app_id: app === null ? null : app.github_app_id,
      app_avatar_url: app === null ? null : app.github_avatar_url,
      review_enabled: target.review_enabled,
      follow_workspace_defaults: target.follow_workspace_defaults,
      review_drafts: target.review_drafts === 0 ? 0 : 1,
    },
    effective: reviewSettingsPayload(effective),
    defaults: workspaceDefaultsPayload(defaults),
    overrides: reviewConfigOverrides(target),
  };
}

const targetSettingsReadRoute = async (c: DashboardContext): Promise<Response> => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const store = createTargetsStore(member.db);
  const context = await store.getInWorkspaceWithContext(
    member.scope.workspaceId,
    c.req.param("targetId") ?? "",
  );
  if (!context) return c.json({ error: "unknown target" }, 404);
  const { target, app, defaults } = context;
  const effective = effectiveTargetSettings(target, defaults);
  return c.json({
    target: {
      target_id: target.id,
      repo_id: target.repo_id,
      repo_owner: target.repo_owner,
      repo_name: target.repo_name,
      bot_id: target.app_id,
      app_name: app === null ? "" : appDisplayName(app),
      app_id: app === null ? null : app.github_app_id,
      app_avatar_url: app === null ? null : app.github_avatar_url,
      review_enabled: target.review_enabled,
      follow_workspace_defaults: target.follow_workspace_defaults,
      review_drafts: target.review_drafts === 0 ? 0 : 1,
    },
    effective: reviewSettingsPayload(effective),
    defaults: workspaceDefaultsPayload(defaults),
    overrides: reviewConfigOverrides(target),
  });
};

const workspaceDefaultsReadRoute = async (c: DashboardContext): Promise<Response> => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const targetsStore = createTargetsStore(member.db);
  const results = await runD1Batch(member.db, [
    workspaceReviewDefaultsStatement(member.db, member.scope.workspaceId),
    targetsStore.countLiveStatement(member.scope.workspaceId),
  ]);
  const defaults = parseWorkspaceDefaults(
    (results[0]!.results[0] as WorkspaceDefaultsColumns | undefined) ?? null,
  );
  const targetCount = Number(((results[1]!.results[0] as { n: number } | undefined)?.n) ?? 0);
  return c.json({
    defaults: workspaceDefaultsPayload(defaults),
    target_count: targetCount,
  });
};

type ReviewSettingsPatch = {
  triggerMode?: ReviewTriggerMode;
  level?: ReviewLevel | null;
  checkMinScore?: number;
  checkPassVerdicts?: PrVerdict[];
  follow?: 0 | 1;
  restore?: ReviewConfigOverrideKey[];
  reviewEnabled?: boolean;
  reviewDrafts?: boolean;
};

type ReviewSettingsParse =
  | { ok: true; patch: ReviewSettingsPatch }
  | { ok: false; error: string; key?: DictionaryKey; params?: Record<string, string | number> };

function parseReviewSettingsBody(raw: unknown): ReviewSettingsParse {
  if (typeof raw !== "object" || raw === null) return { ok: false, error: "invalid body" };
  const body = raw as Record<string, unknown>;
  const patch: ReviewSettingsPatch = {};
  if ("trigger_mode" in body) {
    const mode = body.trigger_mode;
    if (!REVIEW_TRIGGER_MODES.includes(mode as ReviewTriggerMode)) {
      return {
        ok: false,
        error: "invalid trigger mode",
        key: SETTINGS_400_KEYS.triggerModeUnknown,
        params: { mode: typeof mode === "string" ? mode : "" },
      };
    }
    patch.triggerMode = mode as ReviewTriggerMode;
  }
  if ("review_level" in body) {
    const level = body.review_level;
    if (level !== null && !isReviewLevel(level)) {
      return {
        ok: false,
        error: "invalid review level",
        key: SETTINGS_400_KEYS.reviewLevelUnknown,
        params: { level: typeof level === "string" ? level : "" },
      };
    }
    patch.level = level;
  }
  if ("check_min_score" in body) {
    if (!isCheckMinScoreValue(body.check_min_score)) {
      return {
        ok: false,
        error: "invalid check min score",
        key: SETTINGS_400_KEYS.checkScoreInvalid,
        params: { min: CHECK_MIN_SCORE_MIN, max: CHECK_MIN_SCORE_MAX },
      };
    }
    patch.checkMinScore = body.check_min_score;
  }
  if ("check_pass_verdicts" in body) {
    const verdicts = body.check_pass_verdicts;
    const list = Array.isArray(verdicts) ? verdicts : [verdicts];
    const unknownVerdict = list.find((entry) => !PR_VERDICTS.includes(entry as PrVerdict));
    if (unknownVerdict !== undefined) {
      return {
        ok: false,
        error: "invalid check pass verdict",
        key: SETTINGS_400_KEYS.checkVerdictUnknown,
        params: {
          verdict: typeof unknownVerdict === "string" ? unknownVerdict : "",
          verdicts: PR_VERDICTS.join(", "),
        },
      };
    }
    patch.checkPassVerdicts = [...new Set(list as PrVerdict[])];
  }
  if ("review_drafts" in body) {
    if (typeof body.review_drafts !== "boolean") {
      return { ok: false, error: "invalid review_drafts" };
    }
    patch.reviewDrafts = body.review_drafts;
  }
  if ("follow" in body) {
    if (body.follow !== 0 && body.follow !== 1) return { ok: false, error: "invalid follow" };
    patch.follow = body.follow;
  }
  if ("restore" in body) {
    if (!Array.isArray(body.restore)) return { ok: false, error: "invalid restore" };
    const keys: ReviewConfigOverrideKey[] = [];
    for (const entry of body.restore) {
      if (typeof entry !== "string" || !Object.hasOwn(REVIEW_CONFIG_OVERRIDE_BITS, entry)) {
        return { ok: false, error: "invalid restore" };
      }
      keys.push(entry as ReviewConfigOverrideKey);
    }
    patch.restore = [...new Set(keys)];
  }
  if ("review_enabled" in body) {
    const raw = body.review_enabled;
    const enabled =
      typeof raw === "boolean"
        ? raw
        : raw === 1 || raw === "1"
          ? true
          : raw === 0 || raw === "0"
            ? false
            : undefined;
    if (enabled === undefined) return { ok: false, error: "invalid review_enabled" };
    patch.reviewEnabled = enabled;
  }
  // A setting cannot be both written and given back in one body: the store's
  // mask would net to zero while the value column is still written, which is
  // exactly the shape a value-column trigger reads as an override.
  if (patch.restore !== undefined) {
    const written = new Set<ReviewConfigOverrideKey>();
    if (patch.triggerMode !== undefined) written.add("trigger_mode");
    if (patch.level !== undefined) written.add("review_level");
    if (patch.checkMinScore !== undefined || patch.checkPassVerdicts !== undefined) {
      // The gate is one setting: either half written and either half restored
      // is the same contradiction.
      written.add("check_min_score").add("check_pass_verdicts");
    }
    if (patch.reviewDrafts !== undefined) written.add("review_drafts");
    if (patch.reviewEnabled !== undefined) written.add("review_enabled");
    if (patch.restore.some((key) => written.has(key))) {
      return { ok: false, error: "invalid conflicting settings" };
    }
  }
  return { ok: true, patch };
}

const targetSettingsWriteRoute = async (c: DashboardContext): Promise<Response> => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  const store = createTargetsStore(member.db);
  const target = await store.getInWorkspace(member.scope.workspaceId, c.req.param("targetId") ?? "");
  if (!target) return c.json({ error: "unknown target" }, 404);
  let raw: unknown = null;
  try {
    raw = await c.req.json();
  } catch {
  }
  const parsed = parseReviewSettingsBody(raw);
  if (!parsed.ok) {
    return parsed.key === undefined
      ? c.json({ error: parsed.error }, 400)
      : keyed400(c, parsed.key, parsed.params);
  }
  const { patch } = parsed;
  const defaults = await getWorkspaceReviewDefaults(member.db, member.scope.workspaceId);
  // `follow` is the legacy global switch: 1 inherits everything and writes no
  // column; 0 pins the values the target runs with right now. Every other body
  // changes exactly the fields it names.
  const effective = effectiveTargetSettings(target, defaults);
  const snapshot = patch.follow === 0 ? effective : null;
  // The gate is one setting: a body naming one half pins the other at the value
  // it answers with right now, so a half patch can never reach the row's
  // dormant copy of the other column.
  const gatePin =
    patch.checkMinScore !== undefined || patch.checkPassVerdicts !== undefined ? effective : snapshot;
  const config: TargetReviewConfig =
    patch.follow === 1
      ? { follow: 1 }
      : {
          follow: patch.follow,
          restore: patch.restore,
          triggerMode: patch.triggerMode ?? snapshot?.triggerMode,
          level: patch.level === undefined ? snapshot?.level : patch.level,
          checkMinScore: patch.checkMinScore ?? gatePin?.checkMinScore,
          checkPassVerdicts: patch.checkPassVerdicts ?? gatePin?.checkPassVerdicts,
          reviewDrafts: patch.reviewDrafts ?? snapshot?.reviewDrafts,
          reviewEnabled: patch.reviewEnabled ?? snapshot?.reviewEnabled,
        };
  // Fail closed: a request that would rewrite which gate answers must not run
  // while the gate it is replacing is unreadable.
  if (reviewConfigTouchesGate(config)) {
    if (!effective.checkPassVerdictsReadable) {
      return c.json({ error: "review_gate_unreadable" }, 400);
    }
  }
  try {
    await store.setReviewConfig(member.scope.workspaceId, target.id, config);
  } catch (err) {
    logSettingsFailure("target_settings_save", target.id, err);
    return c.json({ error: "save failed" }, 500);
  }
  const saved = await store.getInWorkspace(member.scope.workspaceId, target.id);
  if (!saved) return c.json({ error: "unknown target" }, 404);
  return c.json(await targetSettingsPayload(member.db, saved, defaults));
};

const targetRemoveRoute = async (c: DashboardContext): Promise<Response> => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  const store = createTargetsStore(member.db);
  const target = await store.getInWorkspace(member.scope.workspaceId, c.req.param("targetId") ?? "");
  if (!target) return c.json({ error: "unknown target" }, 404);
  const outcome = await store.remove(
    member.scope.workspaceId,
    target.id,
    member.user.id,
    target.updated_at,
  );
  if (outcome === "forbidden") return c.json({ error: "forbidden" }, 403);
  if (outcome !== "removed") return c.json({ error: "unknown target" }, 404);
  return c.json({ removed: true });
};

const workspaceDefaultsWriteRoute = async (c: DashboardContext): Promise<Response> => {
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageApp(member.scope)) return c.json({ error: "forbidden" }, 403);
  let raw: unknown = null;
  try {
    raw = await c.req.json();
  } catch {
  }
  const parsed = parseReviewSettingsBody(raw);
  if (!parsed.ok) {
    return parsed.key === undefined
      ? c.json({ error: parsed.error }, 400)
      : keyed400(c, parsed.key, parsed.params);
  }
  const { patch } = parsed;
  try {
    await setWorkspaceReviewDefaults(
      member.db,
      member.scope.workspaceId,
      {
        triggerMode: patch.triggerMode,
        level: patch.level,
        checkPassVerdicts: patch.checkPassVerdicts,
        checkMinScore: patch.checkMinScore,
        reviewDrafts: patch.reviewDrafts,
        reviewEnabled: patch.reviewEnabled,
      },
      member.user.github_login,
    );
  } catch (err) {
    if (err instanceof UnknownWorkspaceError) return await tenantNotFound(c);
    logSettingsFailure("workspace_defaults_save", member.scope.workspaceId, err);
    return c.json({ error: "save failed" }, 500);
  }
  return c.json({
    defaults: workspaceDefaultsPayload(await getWorkspaceReviewDefaults(member.db, member.scope.workspaceId)),
  });
};

type AppRouteHandler = (c: DashboardContext) => Response | Promise<Response>;

type AppRoute = {
  method: "get" | "post" | "patch";
  path: string;
  handler: AppRouteHandler;
  access?: "read" | "write";
};

/**
 * Exported for the tests that must prove a page's request is a route this
 * table actually registers — a page and a route that each pin their own URL
 * string can drift apart while both stay green.
 */
export const APP_ROUTES: ReadonlyArray<AppRoute> = [
  { method: "get", path: "/api/provider-catalog", handler: providerCatalogRoute, access: "read" },
  { method: "get", path: "/apps/:appId/onboarding", handler: appOnboardingRoute, access: "write" },
  { method: "get", path: "/api/apps", handler: appListRoute, access: "write" },
  { method: "patch", path: "/api/default-app", handler: defaultAppWriteRoute, access: "write" },
  { method: "post", path: "/apps/:appId/disable", handler: (c) => appStatusAction(c, "disable"), access: "write" },
  { method: "post", path: "/apps/:appId/enable", handler: (c) => appStatusAction(c, "enable"), access: "write" },
  { method: "post", path: "/apps/:appId/delete", handler: (c) => appStatusAction(c, "delete"), access: "write" },
  { method: "get", path: "/api/targets", handler: targetListRoute, access: "read" },
  { method: "post", path: "/api/targets", handler: targetCreateRoute, access: "write" },
  { method: "get", path: "/api/targets/all", handler: workspaceDefaultsReadRoute, access: "read" },
  { method: "post", path: "/api/targets/defaults", handler: workspaceDefaultsWriteRoute, access: "write" },
  { method: "get", path: "/api/targets/:targetId", handler: targetSettingsReadRoute, access: "read" },
  { method: "post", path: "/api/targets/:targetId", handler: targetSettingsWriteRoute, access: "write" },
  { method: "post", path: "/api/targets/:targetId/remove", handler: targetRemoveRoute, access: "write" },
  {
    method: "get",
    path: "/api/apps/:appId/installation-repositories",
    handler: appInstallationRepositoriesRoute,
    access: "write",
  },
  { method: "get", path: "/api/review-bots", handler: usableBotsRoute, access: "write" },
  { method: "post", path: "/api/review-bots", handler: botCreateRoute, access: "write" },
  {
    method: "post",
    path: "/api/review-bots/quick-setup/verify",
    handler: quickSetupVerifyRoute,
    access: "write",
  },
  { method: "post", path: "/api/review-bots/quick-setup", handler: quickSetupCreateRoute, access: "write" },
  { method: "get", path: "/api/setup/admit-state", handler: setupAdmitStateRoute, access: "write" },
  { method: "post", path: "/api/setup/complete", handler: setupCompleteRoute, access: "write" },
  { method: "get", path: "/api/apps/:appId", handler: appDetailSettingsRoute, access: "write" },
  { method: "get", path: "/api/review-bots/:botId/settings", handler: appSettingsRoute, access: "write" },
  { method: "get", path: "/api/review-bots/:botId/bot", handler: appBotRoute, access: "write" },
  { method: "patch", path: "/api/apps/:appId/scope", handler: appScopeRoute, access: "write" },
  { method: "patch", path: "/api/review-bots/:botId/scope", handler: botScopeRoute, access: "write" },
  { method: "patch", path: "/api/review-bots/:botId/profile", handler: botProfileRoute, access: "write" },
  { method: "patch", path: "/api/review-bots/:botId/pricing", handler: botPricingRoute, access: "write" },
  { method: "patch", path: "/api/review-bots/:botId/archive", handler: botArchiveRoute, access: "write" },
  {
    method: "patch",
    path: "/api/review-bots/:botId/quota-overrides",
    handler: botQuotaOverrideRoute,
    access: "write",
  },
  { method: "get", path: "/api/apps/:appId/deliveries", handler: appDeliveriesRoute, access: "write" },
  { method: "get", path: "/api/review-bots/:botId/models", handler: appModelsRoute, access: "write" },
  {
    method: "get",
    path: "/api/review-bots/:botId/provider-models/preview",
    handler: appProviderModelsPreviewRoute,
    access: "write",
  },
  { method: "post", path: "/api/apps/:appId/refresh-metadata", handler: appRefreshMetadataRoute, access: "write" },
  { method: "post", path: "/api/apps/:appId/bind-installation", handler: appBindInstallationRoute, access: "write" },
  {
    method: "post",
    path: "/api/apps/:appId/connect-installations",
    handler: appConnectInstallationsRoute,
    access: "write",
  },
  { method: "post", path: "/api/apps/:appId/client-secret", handler: appClientSecretRoute, access: "write" },
  { method: "get", path: "/api/apps/:appId/installation-setup", handler: appInstallationSetupRoute, access: "write" },
  { method: "patch", path: "/api/apps/:appId/chain", handler: appChainRoute, access: "write" },
  { method: "post", path: "/api/review-bots/:botId/keys/verify", handler: appKeyVerifyRoute, access: "write" },
  { method: "post", path: "/api/review-bots/:botId/keys/usage", handler: appKeyUsageRoute, access: "write" },
  { method: "post", path: "/review-bots/:botId/settings", handler: appSettingsSaveRoute, access: "write" },
  { method: "post", path: "/review-bots/:botId/settings/key/delete", handler: appKeyDeleteRoute, access: "write" },
  { method: "get", path: "/api/targets/:targetId/insights/summary", handler: targetInsightsRoute, access: "write" },
  { method: "get", path: "/api/targets/:targetId/pull-requests", handler: targetPullRequestsRoute, access: "write" },
  { method: "get", path: "/api/targets/:targetId/token-usage", handler: targetTokenUsageRoute, access: "write" },
  { method: "get", path: "/api/targets/:targetId/pull-requests/:owner/:repo/:number", handler: (c) => pullRequestDetailRoute(c, () => requireTargetManagerJson(c)), access: "write" },
  { method: "get", path: "/api/targets/:targetId/pull-requests/:owner/:repo/:number/findings", handler: (c) => pullRequestRecordsRoute(c, () => requireTargetManagerJson(c), "findings"), access: "write" },
  { method: "get", path: "/api/targets/:targetId/pull-requests/:owner/:repo/:number/reviews", handler: (c) => pullRequestRecordsRoute(c, () => requireTargetManagerJson(c), "reviews"), access: "write" },
  { method: "get", path: "/api/targets/:targetId/pull-requests/:owner/:repo/:number/failures", handler: (c) => pullRequestRecordsRoute(c, () => requireTargetManagerJson(c), "failures"), access: "write" },
  { method: "get", path: "/api/targets/:targetId/pull-requests/:owner/:repo/:number/feedback", handler: (c) => pullRequestFeedbackRoute(c, () => requireTargetManagerJson(c)), access: "write" },
  { method: "get", path: "/api/targets/:targetId/feedback/candidates", handler: (c) => feedbackCandidatesRoute(c, () => requireTargetManagerJson(c)), access: "write" },
  { method: "get", path: "/api/insights/summary", handler: workspaceInsightsRoute, access: "write" },
  { method: "get", path: "/api/insights/token-usage", handler: workspaceTokenUsageRoute, access: "write" },
  { method: "get", path: "/api/pull-requests", handler: workspacePullRequestsRoute, access: "write" },
  { method: "get", path: "/api/pull-requests/:owner/:repo/:number", handler: (c) => pullRequestDetailRoute(c, () => requireWorkspaceManagerJson(c)), access: "write" },
  { method: "get", path: "/api/pull-requests/:owner/:repo/:number/findings", handler: (c) => pullRequestRecordsRoute(c, () => requireWorkspaceManagerJson(c), "findings"), access: "write" },
  { method: "get", path: "/api/pull-requests/:owner/:repo/:number/reviews", handler: (c) => pullRequestRecordsRoute(c, () => requireWorkspaceManagerJson(c), "reviews"), access: "write" },
  { method: "get", path: "/api/pull-requests/:owner/:repo/:number/failures", handler: (c) => pullRequestRecordsRoute(c, () => requireWorkspaceManagerJson(c), "failures"), access: "write" },
  { method: "get", path: "/api/pull-requests/:owner/:repo/:number/feedback", handler: (c) => pullRequestFeedbackRoute(c, () => requireWorkspaceManagerJson(c)), access: "write" },
  { method: "get", path: "/api/feedback/candidates", handler: (c) => feedbackCandidatesRoute(c, () => requireWorkspaceManagerJson(c)), access: "write" },
  { method: "post", path: "/api/findings/:reviewFindingId/feedback", handler: findingFeedbackWriteRoute, access: "write" },
  { method: "post", path: "/api/feedback/promote", handler: feedbackPromoteRoute, access: "write" },
  { method: "get", path: "/api/members", handler: memberListRoute, access: "read" },
  { method: "get", path: "/api/billing", handler: billingReadRoute, access: "read" },
  { method: "get", path: "/api/billing/lots", handler: billingLotsReadRoute, access: "read" },
  { method: "get", path: "/api/billing/ledger", handler: billingLedgerReadRoute, access: "read" },
  { method: "get", path: "/api/billing/catalog", handler: billingCatalogRoute, access: "read" },
  {
    method: "post",
    path: "/api/billing/subscription/checkout",
    handler: billingCheckoutRoute,
    access: "write",
  },
  {
    method: "post",
    path: "/api/billing/subscription/portal",
    handler: billingPortalRoute,
    access: "write",
  },
  {
    method: "post",
    path: "/api/billing/subscription/cancel",
    handler: billingCancelRoute,
    access: "write",
  },
  {
    method: "post",
    path: "/api/billing/top-up/checkout",
    handler: billingTopupCheckoutRoute,
    access: "write",
  },
  { method: "get", path: "/api/members/invites", handler: inviteListRoute, access: "write" },
  { method: "post", path: "/api/members/invites", handler: inviteCreateRoute, access: "write" },
  { method: "post", path: "/api/members/invites/:id/revoke", handler: inviteRevokeRoute, access: "write" },
  { method: "post", path: "/api/members/invites/:id/accept", handler: inviteAcceptRoute, access: "write" },
  { method: "post", path: "/members/role", handler: memberRoleRoute, access: "write" },
  { method: "post", path: "/members/remove", handler: memberRemoveRoute, access: "write" },
  { method: "post", path: "/api/workspace/delete", handler: workspaceDeleteRoute, access: "write" },
  { method: "post", path: "/api/workspace-preference", handler: workspacePreferenceRoute, access: "write" },
  { method: "get", path: "/api/support/workspace", handler: supportWorkspaceRoute, access: "read" },
  { method: "get", path: "/api/support/grants", handler: supportGrantsRoute, access: "read" },
  { method: "get", path: "/api/audit", handler: auditListRoute, access: "write" },
];

function workspaceOnly(
  handler: AppRouteHandler,
): Handler<{ Bindings: Env; Variables: DashboardVariables }> {
  return (c, next) => (c.get("tenant") ? handler(c) : next());
}

for (const route of APP_ROUTES) {
  const path = `/:workspaceRef${route.path}`;
  if (route.method === "get") dashboardApp.get(path, workspaceOnly(route.handler));
  else if (route.method === "patch") dashboardApp.patch(path, workspaceOnly(route.handler));
  else dashboardApp.post(path, workspaceOnly(route.handler));
}

dashboardApp.put("/:workspaceRef/api/settings/name", workspaceOnly(workspaceNameRoute));
dashboardApp.get(
  "/:workspaceRef/api/settings/bot-pr-policy",
  workspaceOnly(botPrPolicyReadRoute),
);
dashboardApp.put(
  "/:workspaceRef/api/settings/bot-pr-policy",
  workspaceOnly(botPrPolicyWriteRoute),
);
dashboardApp.get(
  "/:workspaceRef/api/settings/review-rules",
  workspaceOnly(reviewRulesReadRoute),
);
dashboardApp.put(
  "/:workspaceRef/api/settings/review-rules",
  workspaceOnly(reviewRulesWriteRoute),
);
dashboardApp.get(
  "/:workspaceRef/api/targets/:targetId/review-rules",
  workspaceOnly(targetReviewRulesReadRoute),
);
dashboardApp.put(
  "/:workspaceRef/api/targets/:targetId/review-rules",
  workspaceOnly(targetReviewRulesWriteRoute),
);
dashboardApp.get(
  "/:workspaceRef/api/settings/review-usage",
  workspaceOnly(reviewUsageReadRoute),
);
dashboardApp.get(
  "/:workspaceRef/api/settings/mcp-tokens",
  workspaceOnly(mcpTokenListRoute),
);
dashboardApp.post(
  "/:workspaceRef/api/settings/mcp-tokens",
  workspaceOnly(mcpTokenCreateRoute),
);
dashboardApp.delete(
  "/:workspaceRef/api/settings/mcp-tokens/:id",
  workspaceOnly(mcpTokenRevokeRoute),
);
dashboardApp.delete(
  "/:workspaceRef/api/findings/:reviewFindingId/feedback",
  workspaceOnly(findingFeedbackDeleteRoute),
);
dashboardApp.get(
  "/:workspaceRef/api/settings/rerun-badge",
  workspaceOnly(rerunBadgeReadRoute),
);
dashboardApp.put(
  "/:workspaceRef/api/settings/rerun-badge",
  workspaceOnly(rerunBadgeWriteRoute),
);
dashboardApp.post(
  "/:workspaceRef/api/targets/:targetId/pull-requests/:owner/:repo/:number/rerun",
  workspaceOnly(targetRerunRoute),
);
dashboardApp.post(
  "/:workspaceRef/api/pull-requests/:owner/:repo/:number/rerun",
  workspaceOnly(workspaceRerunRoute),
);
const DELETED_BOT_CONFIG_PATH =
  /^\/[^/]+\/(?:api\/apps\/[^/]+\/(?:settings|models|keys\/(?:verify|usage)|provider-models\/preview|bot(?:\/scope)?)|apps\/[^/]+\/settings(?:\/key\/delete)?)\/?$/;

dashboardApp.post("*", async (c) => {
  const sessionSecret = c.env.DASHBOARD_SESSION_SECRET;
  if (!sessionSecret) return c.text("dashboard OAuth is not configured", 500);
  const session = await readSessionValue(getCookie(c, SESSION_COOKIE), sessionSecret);
  if (!session) return c.redirect("/dashboard/login", 302);
  if (DELETED_BOT_CONFIG_PATH.test(new URL(c.req.url).pathname.replace(/^\/dashboard/, ""))) {
    return c.text("unknown app", 404);
  }
  return c.text("placeholder actions are not implemented", 405);
});
