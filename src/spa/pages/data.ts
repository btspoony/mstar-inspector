import { FREE_SLOT_REFUSAL, WORKSPACE_CREATION_CLOSED_REFUSAL } from "../../dashboard/entitlement";
import {
  BILLING_ENTRY_KINDS,
  BILLING_LOT_SOURCES,
  BILLING_PAYMENT_STATUSES,
  BILLING_SUBSCRIPTION_STATUSES,
  CREDIT_MICROS_PER_CREDIT,
} from "../../contracts/billing";
import {
  isRpAmount,
  isServedChainProduct,
  isStoredBotMultiplier,
  isStoredRpCeiling,
  isStoredRpPerCredit,
} from "../../contracts/rp-limits";
import { t, type DictionaryKey, type Locale } from "../../i18n";
export type Role = "admin" | "member";
/** A workspace member's role (migration 0026 CHECK domain). */
export type WorkspaceRole = "owner" | "admin" | "member";
/** One row of the workspace member list (`GET /:ref/api/members`). */
export type MemberRow = {
  id: string;
  github_login: string;
  role: WorkspaceRole;
  created_at: string;
};
/** The workspace's plan, seat limit, meter and waiting invites. */
export type WorkspaceSummary = {
  plan: { id: string; name: string };
  memberLimit: number | null;
  reviewAttemptsThisMonth: number;
  pendingInvites: number;
};
/**
 * The member-list payload: the caller's own role, the workspace summary and
 * every workspace member.
 */
export type MembersPayload = {
  viewer: { role: WorkspaceRole };
  workspace: WorkspaceSummary;
  members: MemberRow[];
};
/** One live pending invite (`GET /:ref/api/members/invites`). */
export type InviteRow = {
  id: string;
  github_login: string;
  role: Role;
  created_at: string;
  expires_at: string;
};
export type InsightsSearch = { window: string; repo: string };
/**
 * One per-bucket distribution row of `findings_distribution` (AD-652) —
 * structurally mirrors the store's FindingsDistributionBucket
 * (the dashboard leaf exports no types). `by_severity` is zero-filled over
 * the fixed merge-class set {must-fix, should-fix, may-fix, nit} — identical
 * key set on every bucket, so the SPA's series vocabulary is stable per
 * window.
 */
export type FindingsDistributionBucket = {
  bucket_start: string;
  granularity: "day" | "week";
  by_severity: Record<string, number>;
};
export type CalibrationDimensionKey =
  | "correctness"
  | "security_contracts"
  | "spec_alignment"
  | "verification_hygiene";
export type InsightsCalibrationDimension = {
  applicable_count: number;
  avg_score: number | null;
};
export type InsightsCalibration = {
  /** 0–100 average delivery score, rendered directly. */
  avg_score_pct: number | null;
  /** 0–100 average confidence percentage; converted to a ratio via `/ 100`. */
  avg_confidence_pct: number | null;
  /** Ratio in [0, 1]. */
  high_confidence_share: number | null;
  by_calibration_status?: {
    beta: number;
    calibrated: number;
    legacy_unversioned: number;
  };
  dimensions?: Partial<Record<CalibrationDimensionKey, InsightsCalibrationDimension>>;
  /** Reviews whose tally.caps array is non-empty (defensive optional). */
  capped_reviews?: number;
};
export type InsightsSummary = {
  window_days: number;
  repo?: string;
  reviews_total: number;
  findings_by_severity: Array<{ severity: string; count: number }>;
  verdict_distribution: Array<{ verdict: string; count: number }>;
  weekly_trend: Array<{ week_start: string; reviews: number; findings: number }>;
  daily_trend: Array<{ day_start: string; reviews: number; findings: number }>;
  findings_distribution: FindingsDistributionBucket[];
  repos?: string[];
  calibration?: InsightsCalibration;
};
/** Radix Select forbids empty-string item values — "all" maps to no repo filter. */
export const INSIGHTS_REPO_ALL = "all";
export function insightsRepoSelectValue(repo: string): string {
  return repo === "" ? INSIGHTS_REPO_ALL : repo;
}
export function insightsRepoFromSelect(value: string): string {
  return value === INSIGHTS_REPO_ALL ? "" : value;
}
/**
 * Repo Select items (excluding 全部). Window-set repos plus the current
 * filter when it is a legal deep-link value outside the set — applied, not
 * swallowed. Sorted, de-duped.
 */
export function insightsRepoOptions(repos: readonly string[], current: string): string[] {
  const set = new Set(repos.filter((repo) => repo.length > 0));
  if (current !== "") set.add(current);
  return [...set].sort();
}
export type AppsPayload = {
  viewer: { login: string; role: WorkspaceRole };
  apps: Array<{
    github_app_id: number;
    owned?: boolean;
    installed?: boolean;
    scope?: "owned" | "shared";
    month?: { used_rp: number; owned: boolean; multiplier: number | null } | null;
    installations?: InstallationRow[];
    chain?: AppChainEntry[];
    bot_id?: string;
    github_name: string | null;
    github_slug: string | null;
    github_avatar_url: string | null;
    status: string;
    review_enabled: number;
    created_by: string;
    health: {
      latest: { event_name: string | null; outcome: string; status_code: number | null; created_at: string } | null;
      rejected24h: number;
    };
  }>;
  shared_bots?: SharedBotRow[];
  available_apps: AvailableAppCard[];
  default_app: ResolvedDefaultAppPayload | null;
  month_plan_rp?: number | null;
  quota_error?: boolean;
  rp_per_credit?: number;
};
function isAppsRowMonth(
  value: unknown,
): value is { used_rp: number; owned: boolean; multiplier: number | null } {
  return (
    isRecord(value) &&
    isRpAmount(value.used_rp) &&
    typeof value.owned === "boolean" &&
    (value.multiplier === null || isServedChainProduct(value.multiplier))
  );
}
export type ReviewEstimateTier = { costMicros: number; reviews: number };
export type ReviewEstimates = {
  byokRateBps: number;
  shared: Record<"quick" | "standard" | "deep", ReviewEstimateTier>;
  byok: Record<"quick" | "standard" | "deep", ReviewEstimateTier>;
};
export type SharedBotEligibility = {
  allowed: boolean;
  reason: "eligible" | "disabled_by_platform" | "account_too_new" | "account_age_unverified" | "not_in_plan";
  minGithubAgeDays: number;
  currentAccountAgeDays: number | null;
  remainingDays: number | null;
};

const SHARED_BOT_ELIGIBILITY_REASONS: readonly SharedBotEligibility["reason"][] = [
  "eligible",
  "disabled_by_platform",
  "account_too_new",
  "account_age_unverified",
  "not_in_plan",
];

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseReviewEstimateTier(value: unknown): ReviewEstimateTier | null {
  if (!isRecord(value) || !isNonNegativeSafeInteger(value.costMicros) || !isNonNegativeSafeInteger(value.reviews)) {
    return null;
  }
  return { costMicros: value.costMicros, reviews: value.reviews };
}

/** Server Credit projection; `null` means no Credit estimates (e.g. Unlimited / self-hosted). */
export function parseReviewEstimates(value: unknown): ReviewEstimates | null {
  if (value === null || !isRecord(value) || hasRpKey(value) || !isNonNegativeSafeInteger(value.byokRateBps)) {
    return null;
  }
  if (!isRecord(value.shared) || !isRecord(value.byok)) return null;
  const side = (raw: Record<string, unknown>): Record<"quick" | "standard" | "deep", ReviewEstimateTier> | null => {
    const quick = parseReviewEstimateTier(raw.quick);
    const standard = parseReviewEstimateTier(raw.standard);
    const deep = parseReviewEstimateTier(raw.deep);
    return quick && standard && deep ? { quick, standard, deep } : null;
  };
  const shared = side(value.shared);
  const byok = side(value.byok);
  return shared && byok ? { byokRateBps: value.byokRateBps, shared, byok } : null;
}

export function parseSharedBotEligibility(value: unknown): SharedBotEligibility | null {
  if (
    !isRecord(value) ||
    typeof value.allowed !== "boolean" ||
    !isOneOf(SHARED_BOT_ELIGIBILITY_REASONS, value.reason) ||
    !isNonNegativeSafeInteger(value.minGithubAgeDays) ||
    (value.currentAccountAgeDays !== null && !isNonNegativeSafeInteger(value.currentAccountAgeDays)) ||
    (value.remainingDays !== null && !isNonNegativeSafeInteger(value.remainingDays))
  ) {
    return null;
  }
  return {
    allowed: value.allowed,
    reason: value.reason,
    minGithubAgeDays: value.minGithubAgeDays,
    currentAccountAgeDays: value.currentAccountAgeDays,
    remainingDays: value.remainingDays,
  };
}

/** One row of the "Bots I can use" read (D6): the bot plus the caller's month. */
export type UsableBotRow = {
  id: string;
  name: string;
  description: string | null;
  workspace_id: string;
  workspace_name: string;
  owned: boolean;
  can_manage: boolean;
  scope: BotScope;
  multiplier: number;
  month_used_rp: number;
  effective_ceiling: number | null;
  archived: boolean;
  eligible?: boolean;
  standardCostMicros?: number | null;
};
export type UsableBotsPayload = {
  workspace_id: string;
  plan_monthly_rp: number | null;
  quota_error?: boolean;
  rp_per_credit?: number;
  shared_bot_allowed: boolean;
  bots: UsableBotRow[];
  review_estimates?: ReviewEstimates | null;
  shared_bot_eligibility?: SharedBotEligibility;
};
function isUsableBotRow(value: unknown): value is UsableBotRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    isNullableString(value.description) &&
    typeof value.workspace_id === "string" &&
    typeof value.workspace_name === "string" &&
    typeof value.owned === "boolean" &&
    typeof value.can_manage === "boolean" &&
    isBotScope(value.scope) &&
    isStoredBotMultiplier(value.multiplier) &&
    isRpAmount(value.month_used_rp) &&
    (value.effective_ceiling === null || isStoredRpCeiling(value.effective_ceiling)) &&
    typeof value.archived === "boolean" &&
    (value.eligible === undefined || typeof value.eligible === "boolean") &&
    (value.standardCostMicros === undefined || value.standardCostMicros === null || isNonNegativeSafeInteger(value.standardCostMicros))
  );
}
export function parseUsableBots(data: unknown): UsableBotsPayload | null {
  if (!isRecord(data)) return null;
  if (typeof data.workspace_id !== "string") return null;
  if (typeof data.shared_bot_allowed !== "boolean") return null;
  if (data.quota_error !== undefined && typeof data.quota_error !== "boolean") return null;
  if (data.plan_monthly_rp !== undefined && data.plan_monthly_rp !== null && !isStoredRpCeiling(data.plan_monthly_rp)) {
    return null;
  }
  if (data.plan_monthly_rp === undefined && data.quota_error !== true) return null;
  if (data.rp_per_credit !== undefined && !isStoredRpPerCredit(data.rp_per_credit)) return null;
  let reviewEstimates: ReviewEstimates | null | undefined;
  if (data.review_estimates !== undefined) {
    const parsed = parseReviewEstimates(data.review_estimates);
    if (data.review_estimates !== null && parsed === null) return null;
    reviewEstimates = parsed;
  }
  let sharedBotEligibility: SharedBotEligibility | undefined;
  if (data.shared_bot_eligibility !== undefined) {
    const parsed = parseSharedBotEligibility(data.shared_bot_eligibility);
    if (parsed === null) return null;
    sharedBotEligibility = parsed;
  }
  if (!Array.isArray(data.bots)) return null;
  const bots: UsableBotRow[] = [];
  for (const row of data.bots) {
    if (!isUsableBotRow(row)) return null;
    bots.push(row);
  }
  return {
    workspace_id: data.workspace_id,
    plan_monthly_rp: data.plan_monthly_rp ?? null,
    ...(data.quota_error === true ? { quota_error: true } : {}),
    ...(data.rp_per_credit === undefined ? {} : { rp_per_credit: data.rp_per_credit }),
    shared_bot_allowed: data.shared_bot_allowed,
    bots,
    ...(reviewEstimates === undefined ? {} : { review_estimates: reviewEstimates }),
    ...(sharedBotEligibility === undefined ? {} : { shared_bot_eligibility: sharedBotEligibility }),
  };
}
/** One `shared` bot the workspace may create a target on. */
export type SharedBotRow = {
  id: string;
  github_slug: string | null;
  name: string;
  github_description?: string | null;
  owner_workspace_name?: string | null;
  capability?: string | null;
  target_count: number;
};
export type AppInstallation = {
  state: "not_installed" | "pending" | "installed";
  next_step: "github" | "bots" | null;
  confirmed: boolean;
  ready_bot_count: number;
};
export type AvailableAppCard = {
  id: string;
  github_app_id: number;
  name: string;
  slug: string | null;
  avatar_url: string | null;
  description: string | null;
  owner_workspace_name: string | null;
  owned: boolean;
  is_platform: boolean;
  installation: AppInstallation;
  connect_available?: boolean;
};
function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function isAppInstallation(value: unknown): value is AppInstallation {
  if (!isRecord(value) || typeof value.confirmed !== "boolean" ||
      typeof value.ready_bot_count !== "number" || !Number.isSafeInteger(value.ready_bot_count) ||
      value.ready_bot_count < 0) return false;
  return (value.state === "not_installed" && value.next_step === "github") ||
    (value.state === "pending" && value.next_step === "bots") ||
    (value.state === "installed" && value.next_step === null && value.confirmed && value.ready_bot_count > 0);
}
function isAvailableAppCard(value: unknown): value is AvailableAppCard {
  return isRecord(value) && typeof value.id === "string" && value.id.length > 0 &&
    isPositiveSafeInteger(value.github_app_id) && typeof value.name === "string" &&
    isNullableString(value.slug) && isNullableString(value.avatar_url) &&
    isNullableString(value.description) && isNullableString(value.owner_workspace_name) &&
    typeof value.owned === "boolean" && typeof value.is_platform === "boolean" &&
    isAppInstallation(value.installation) &&
    (value.connect_available === undefined || typeof value.connect_available === "boolean");
}
export type BotSetupReadiness = {
  ready: boolean;
  reason: "unavailable" | "archived" | "runtime_unavailable" | "model_chain_missing" |
    "provider_configuration_missing" | "configuration_invalid" | "shared_unconfigured" | null;
};
export type InstallationBotChoice = {
  id: string;
  name: string;
  description: string | null;
  owned: boolean;
  can_manage: boolean;
  readiness: BotSetupReadiness;
  eligible?: boolean;
  multiplier?: number;
};
export type AppInstallationSetupPayload = {
  app: AvailableAppCard;
  can_manage: boolean;
  /** The App-user `connect` start is usable (complete OAuth credentials). */
  connect_available: boolean;
  /** The retained secret-less org-admin bind is the App's install path. */
  legacy_bind_available: boolean;
  shared_bot_allowed: boolean;
  selected_bot_ids: string[];
  bots: InstallationBotChoice[];
  /** Selected bots absent from `bots`; kept for display/confirm but never addable. */
  retained_bots: InstallationBotChoice[];
  review_estimates?: ReviewEstimates | null;
  spendable_credit_micros?: number | null;
  shared_bot_eligibility?: SharedBotEligibility;
};
export type AppChainSavePayload =
  | { saved: true; refresh_needed: false; chain: AppChainEntry[]; installation: AppInstallation }
  | { saved: true; refresh_needed: true; key: "apps.installation.savedRefreshNeeded"; message: string };

function isNonblankId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function isBotSetupReadiness(value: unknown): value is BotSetupReadiness {
  return isRecord(value) && ((value.ready === true && value.reason === null) ||
    (value.ready === false && typeof value.reason === "string" && ["unavailable", "archived", "runtime_unavailable", "model_chain_missing",
      "provider_configuration_missing", "configuration_invalid", "shared_unconfigured"].includes(value.reason)));
}
function isInstallationBotChoice(value: unknown): value is InstallationBotChoice {
  return isRecord(value) && isNonblankId(value.id) && typeof value.name === "string" &&
    isNullableString(value.description) && typeof value.owned === "boolean" &&
    typeof value.can_manage === "boolean" && isBotSetupReadiness(value.readiness) &&
    (value.eligible === undefined || typeof value.eligible === "boolean") &&
    (value.multiplier === undefined || isStoredBotMultiplier(value.multiplier)) &&
    (!value.can_manage || (value.owned && value.readiness.reason !== "archived" && value.readiness.reason !== "unavailable")) &&
    (value.owned || value.readiness.ready || value.readiness.reason === "unavailable" ||
      value.readiness.reason === "shared_unconfigured");
}
export function parseAppInstallationSetup(data: unknown): AppInstallationSetupPayload | null {
  if (!isRecord(data) || !isAvailableAppCard(data.app) || typeof data.can_manage !== "boolean" ||
      typeof data.connect_available !== "boolean" ||
      typeof data.legacy_bind_available !== "boolean" ||
      typeof data.shared_bot_allowed !== "boolean" ||
      !Array.isArray(data.selected_bot_ids) || !data.selected_bot_ids.every(isNonblankId) ||
      new Set(data.selected_bot_ids).size !== data.selected_bot_ids.length ||
      !Array.isArray(data.bots) || !data.bots.every(isInstallationBotChoice) ||
      new Set(data.bots.map((bot) => bot.id)).size !== data.bots.length ||
      data.bots.some((bot) => bot.can_manage && !data.can_manage)) return null;
  const retainedInput = data.retained_bots === undefined ? [] : data.retained_bots;
  if (!Array.isArray(retainedInput) || !retainedInput.every(isInstallationBotChoice)) return null;
  let reviewEstimates: ReviewEstimates | null | undefined;
  if (data.review_estimates !== undefined) {
    const parsed = parseReviewEstimates(data.review_estimates);
    if (data.review_estimates !== null && parsed === null) return null;
    reviewEstimates = parsed;
  }
  let spendableCreditMicros: number | null | undefined;
  if (data.spendable_credit_micros !== undefined) {
    if (
      data.spendable_credit_micros !== null &&
      !isNonNegativeSafeInteger(data.spendable_credit_micros)
    ) {
      return null;
    }
    spendableCreditMicros = data.spendable_credit_micros;
  }
  let sharedBotEligibility: SharedBotEligibility | undefined;
  if (data.shared_bot_eligibility !== undefined) {
    const parsed = parseSharedBotEligibility(data.shared_bot_eligibility);
    if (parsed === null) return null;
    sharedBotEligibility = parsed;
  }
  const retainedBots = retainedInput as InstallationBotChoice[];
  const choiceIds = new Set(data.bots.map((bot) => bot.id));
  const selectedIds = new Set(data.selected_bot_ids);
  if (new Set(retainedBots.map((bot) => bot.id)).size !== retainedBots.length ||
      retainedBots.some((bot) => bot.can_manage && !data.can_manage) ||
      retainedBots.some((bot) => choiceIds.has(bot.id) || !selectedIds.has(bot.id))) return null;
  const ready = new Set(
    [...data.bots, ...retainedBots].filter((bot) => bot.readiness.ready).map((bot) => bot.id),
  );
  const installation = data.app.installation;
  if (installation.ready_bot_count !== data.selected_bot_ids.filter((id) => ready.has(id)).length ||
      (installation.state === "installed" && installation.ready_bot_count !== data.selected_bot_ids.length) ||
      (installation.next_step === "bots" && installation.confirmed && data.selected_bot_ids.length > 0 &&
        installation.ready_bot_count === data.selected_bot_ids.length)) return null;
  return {
    app: data.app,
    can_manage: data.can_manage,
    connect_available: data.connect_available,
    legacy_bind_available: data.legacy_bind_available,
    shared_bot_allowed: data.shared_bot_allowed,
    selected_bot_ids: data.selected_bot_ids,
    bots: data.bots,
    retained_bots: retainedBots,
    ...(reviewEstimates === undefined ? {} : { review_estimates: reviewEstimates }),
    ...(spendableCreditMicros === undefined ? {} : { spendable_credit_micros: spendableCreditMicros }),
    ...(sharedBotEligibility === undefined ? {} : { shared_bot_eligibility: sharedBotEligibility }),
  };
}

export type SetupAdmitState = {
  status: "ready" | "expired" | "fallback_required";
  repositories: Array<{ repo_id: number; owner: string; name: string; alreadyAdded: boolean }>;
  excludedNonAdminCount: number;
  excludedOtherWorkspaceCount: number;
  precheckDefault: boolean;
};
export function parseSetupAdmitState(value: unknown): SetupAdmitState | null {
  if (!isRecord(value)) return null;
  const status = value.status;
  if (status !== "ready" && status !== "expired" && status !== "fallback_required") return null;
  if (
    !Array.isArray(value.repositories) ||
    !isNonNegativeSafeInteger(value.excludedNonAdminCount) ||
    !isNonNegativeSafeInteger(value.excludedOtherWorkspaceCount) ||
    typeof value.precheckDefault !== "boolean"
  ) {
    return null;
  }
  const repositories: SetupAdmitState["repositories"] = [];
  for (const entry of value.repositories) {
    if (
      !isRecord(entry) ||
      !isPositiveSafeInteger(entry.repo_id) ||
      typeof entry.owner !== "string" ||
      typeof entry.name !== "string" ||
      typeof entry.alreadyAdded !== "boolean"
    ) {
      return null;
    }
    repositories.push({ repo_id: entry.repo_id, owner: entry.owner, name: entry.name, alreadyAdded: entry.alreadyAdded });
  }
  return {
    status,
    repositories,
    excludedNonAdminCount: value.excludedNonAdminCount,
    excludedOtherWorkspaceCount: value.excludedOtherWorkspaceCount,
    precheckDefault: value.precheckDefault,
  };
}

export type QuickSetupVerifyResult =
  | { ok: true; models: string[]; defaultModel: string }
  | { ok: false; reason: string };
export function parseQuickSetupVerify(value: unknown): QuickSetupVerifyResult | null {
  if (!isRecord(value)) return null;
  if (value.ok === true) {
    if (
      !Array.isArray(value.models) ||
      value.models.length === 0 ||
      !value.models.every((model) => typeof model === "string" && model.trim().length > 0) ||
      typeof value.defaultModel !== "string" ||
      value.defaultModel.trim().length === 0
    ) {
      return null;
    }
    return { ok: true, models: value.models, defaultModel: value.defaultModel };
  }
  if (value.ok === false && typeof value.reason === "string" && value.reason.length > 0) {
    return { ok: false, reason: value.reason };
  }
  return null;
}

export type QuickSetupCreateResult = {
  id: string;
  name: string;
  readiness: BotSetupReadiness;
  defaultChain: string;
};
export function parseQuickSetupCreate(value: unknown): QuickSetupCreateResult | null {
  if (
    !isRecord(value) ||
    !isNonblankId(value.id) ||
    typeof value.name !== "string" ||
    !isBotSetupReadiness(value.readiness) ||
    !isNonblankId(value.defaultChain)
  ) {
    return null;
  }
  return { id: value.id, name: value.name, readiness: value.readiness, defaultChain: value.defaultChain };
}

export type SetupCompleteResult = {
  completed: true;
  installation: AppInstallation;
  created: unknown[];
  duplicates: unknown[];
  refused: unknown[];
};
export function parseSetupComplete(value: unknown): SetupCompleteResult | null {
  if (
    !isRecord(value) ||
    value.completed !== true ||
    !isAppInstallation(value.installation) ||
    !Array.isArray(value.created) ||
    !Array.isArray(value.duplicates) ||
    !Array.isArray(value.refused)
  ) {
    return null;
  }
  return {
    completed: true,
    installation: value.installation,
    created: value.created,
    duplicates: value.duplicates,
    refused: value.refused,
  };
}
export function parseAppChainSave(data: unknown): AppChainSavePayload | null {
  if (!isRecord(data) || data.saved !== true) return null;
  if (data.refresh_needed === true) {
    if (data.key !== "apps.installation.savedRefreshNeeded" || typeof data.message !== "string" ||
        data.message.trim() === "" || "chain" in data || "installation" in data) return null;
    return { saved: true, refresh_needed: true, key: data.key, message: data.message };
  }
  if (data.refresh_needed !== false || !Array.isArray(data.chain) || !data.chain.every(isAppChainEntry) ||
      !isAppInstallation(data.installation) || "key" in data || "message" in data) return null;
  const { chain, installation } = data;
  if (new Set(chain.map((row) => row.bot_id)).size !== chain.length ||
      chain.some((row, index) => !isNonblankId(row.bot_id) || row.position <= 0 ||
        (index > 0 && row.position <= chain[index - 1]!.position)) ||
      installation.ready_bot_count > chain.length ||
      (installation.state === "installed" && (installation.ready_bot_count !== chain.length ||
        chain.some((row) => !row.available || row.archived)))) return null;
  return { saved: true, refresh_needed: false, chain, installation };
}

/**
 * How far along the two-step install (GitHub install, then Bot choice) one
 * served installation fact has travelled. `proven` is a step the server's own
 * state has passed — no local inference — `current` is the step that fact
 * names, and `upcoming` is a step whose work depends on the current one.
 */
export type InstallationStep = "proven" | "current" | "upcoming";

export function installationStepFacts(installation: AppInstallation): {
  github: InstallationStep;
  bots: InstallationStep;
} {
  if (installation.state === "installed") {
    return { github: "proven", bots: "proven" };
  }
  if (installation.state === "not_installed" || installation.next_step === "github") {
    return { github: "current", bots: "upcoming" };
  }
  return { github: "proven", bots: "current" };
}
function isSharedBotRow(value: unknown): value is SharedBotRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id !== "" &&
    (value.github_slug === null || typeof value.github_slug === "string") &&
    typeof value.name === "string" &&
    typeof value.target_count === "number" &&
    (value.github_description === undefined || value.github_description === null || typeof value.github_description === "string") &&
    (value.owner_workspace_name === undefined || value.owner_workspace_name === null || typeof value.owner_workspace_name === "string") &&
    (value.capability === undefined || value.capability === null || typeof value.capability === "string")
  );
}
/**
 * The chooser's shared-bot list, all-or-nothing: one row that does not carry
 * a usable id would offer a bot the create route answers `404` for, so a
 * partially readable list is no list. A missing or non-array block is the
 * empty list — official mode is then unavailable and the manifest flow stays
 * usable.
 */
export function parseSharedBots(value: unknown): SharedBotRow[] {
  if (!Array.isArray(value)) return [];
  const rows = value.filter(isSharedBotRow);
  return rows.length === value.length ? rows : [];
}
/**
 * (spec § Provider configuration contract): whether a catalog entry
 * is usable by the App's SELECTED sandbox runtime image — `builtin` consumes
 * it via env names, `template` needs custom-provider materialization,
 * `unavailable` cannot run on that image at all. Judged server-side against
 * `app.sandbox_image_id`, never inferred client-side.
 */
export type ProviderEligibility = "builtin" | "template" | "unavailable";
/** One model's catalog-supplied sizes, in tokens. */
export type CatalogModelLimit = { contextWindow: number; maxTokens: number };
/** One selectable protocol of a mixed-protocol catalog row (server `protocols`). */
export type CatalogProtocolOption = {
  api: string;
  base_url: string | null;
  models: string[];
};
export type CatalogProvider = {
  id: string;
  label: string;
  tier: "builtin" | "template";
  base_url: string | null;
  api: string | null;
  models: string[];
  model_limits?: Record<string, CatalogModelLimit>;
  verifiable: boolean;
  usage_probe: boolean;
  eligibility: ProviderEligibility;
  display_group: "common" | "catalog";
  protocols?: CatalogProtocolOption[];
  /** Discoverable only: native protocols are not declarable, so the add flow
   *  uses the console/custom-endpoint branch instead of materialization. */
  catalog_only?: boolean;
};
/** The row's vocabulary for the protocol a declaration materialized: the
 *  matching option's list, else the row's own (the default protocol's). */
export function modelsForProtocol(
  provider: CatalogProvider | undefined,
  api: string | null | undefined,
): readonly string[] {
  if (provider === undefined) return [];
  const option =
    api === null || api === undefined
      ? undefined
      : provider.protocols?.find((candidate) => candidate.api === api);
  return option?.models ?? provider.models;
}
/**
 * The store-enforced verification vocabulary (mirrors
 * `bot_provider_keys.verified_status`): `ok` = the probe proved the KEY,
 * `reachable` = it only proved the ENDPOINT answered (the host is not known to
 * reject a bogus key), `failed` = a recorded failed verify, NULL = never
 * verified.
 */
export type KeyVerifiedStatus = "ok" | "reachable" | "failed" | null;
/**
 * One row of the settings `keys` face (the store's ProviderKeySummary): the
 * provider it belongs to, its pool identity, the masked tail and the per-key
 * bookkeeping. ONE ROW PER STORED KEY — the add flow lists every row of a
 * provider, never a single slot per provider id. The plaintext never appears
 * on this face.
 */
export type ProviderKeyRow = {
  provider: string;
  keyId: string;
  last4: string;
  updatedAt: string | null;
  verifiedAt: string | null;
  verifiedStatus: KeyVerifiedStatus;
};
/**
 * What the App owner stated about ONE declared model. An absent field is
 * genuinely unstated — never zero and never a guess — so the form renders it
 * blank and the synthesis writes no line for it.
 */
export type CustomProviderModelMeta = {
  contextWindow?: number;
  maxTokens?: number;
  name?: string;
  reasoning?: boolean;
  input?: string[];
};
/** The per-model overlay of one declaration, keyed by a declared model id. */
export type CustomProviderModelsMeta = Record<string, CustomProviderModelMeta>;
/**
 * The stored key rows of one provider, in payload order (provider-ascending,
 * then pool order). Every row comes back — a second key of a provider is its
 * own row, not an overwrite of the first.
 */
export function providerKeyRows(keys: readonly ProviderKeyRow[], provider: string): ProviderKeyRow[] {
  return keys.filter((key) => key.provider === provider);
}
/**
 * The slot a dialog-confirmed key removal's outcome renders at: the configured
 * row the delete POST targets, matched on the SAME composite identity the
 * store's primary key `(bot_id, provider, key_id)` and the POST body carry.
 * Key ids hash the plaintext alone, so one key stored under two providers
 * shares its id — the provider is part of the match. `-1` when the payload
 * holds no such row (the caller clamps the outcome to the list's end).
 */
export function configuredKeySlot(
  rows: readonly ConfiguredProvider[],
  provider: string,
  keyId: string,
): number {
  return rows.findIndex((row) => row.kind === "key" && row.provider === provider && row.key_id === keyId);
}
/**
 * The tolerant remove routes (key delete / custom provider remove) answer
 * their no-op case as a 2xx `{ changed: false, message }` — nothing matched,
 * so nothing was removed. `false` is the SPA's no-change outcome (it must not
 * render the generic saved notice); `true` is a removal; `null` — any other
 * body — keeps the caller's default (the plain-text 2xx faces).
 */
export function removeChanged(body: string): boolean | null {
  try {
    const parsed = JSON.parse(body) as { changed?: unknown };
    return typeof parsed.changed === "boolean" ? parsed.changed : null;
  } catch {
    return null;
  }
}
/**
 * One row of the App's PERSISTED provider state: a stored builtin
 * key (masked tail only) or a saved custom-provider declaration. The `kind`
 * discriminator keeps this shape disjoint from {@link CatalogProvider} — a
 * catalog entry (id/label/tier/models, no `kind`) can never be mistaken for
 * configured state, and no plaintext key ever appears here.
 */
export type ConfiguredProvider =
  | {
      kind: "key";
      provider: string;
      key_id: string;
      last4: string;
      updated_at: string | null;
      verified_at: string | null;
      verified_status: KeyVerifiedStatus;
    }
  | { kind: "custom"; provider_id: string; base_url: string; api: string; model_ids: string[] };
export type ModelChainEntry = {
  name: string;
  chain: string;
  is_default: boolean;
  created_at: string;
  updated_at: string;
};
/**
 * The reserved Default chain name — mirrors DEFAULT_CHAIN_NAME in
 * src/dashboard/app-config-store.ts. The store rejects it as a named-chain
 * name, so it can never collide with a named tab id.
 */
export const DEFAULT_CHAIN_NAME = "default";
/**
 * One peer tab of the chain tab model: Default and every named
 * chain sit at the same hierarchy.
 */
export type ChainTab = {
  id: string;
  isDefault: boolean;
  chain: string | null;
};
/**
 * The chain tab list: the Default tab is ALWAYS synthesized first —
 * an empty, legacy, or malformed `model_chains` payload can never remove it —
 * and payload rows named "default" collapse into that tab instead of becoming
 * named tabs. Named tab ids are the stored names, de-duplicated (first row
 * wins), keeping the payload's name-ascending order.
 */
export function modelChainTabs(modelChains: readonly ModelChainEntry[]): ChainTab[] {
  const tabs: ChainTab[] = [{ id: DEFAULT_CHAIN_NAME, isDefault: true, chain: null }];
  const seen = new Set<string>([DEFAULT_CHAIN_NAME]);
  for (const entry of modelChains) {
    if (seen.has(entry.name)) continue;
    seen.add(entry.name);
    tabs.push({ id: entry.name, isDefault: false, chain: entry.chain });
  }
  return tabs;
}
/**
 * The selected tab id coerced to a tab that actually exists — after a delete
 * or a stale payload the selection falls back to the non-removable Default
 * tab instead of pointing at a chain that no longer renders.
 */
export function activeChainTabId(tabs: readonly ChainTab[], selected: string | null | undefined): string {
  return selected !== null && selected !== undefined && tabs.some((tab) => tab.id === selected)
    ? selected
    : DEFAULT_CHAIN_NAME;
}
/**
 * Seat select value, derived from the same tab model: an absent
 * mapping, the empty string, and the reserved "default" name all mean the
 * Default chain; a stored name that no current named tab offers (deleted
 * chain, stale payload) renders as Default too — so the select never shows a
 * missing chain and the op=save-roles form never submits an invalid
 * reference (the route 400s on unknown names).
 */
export function seatSelectValue(tabs: readonly ChainTab[], stored: string | null | undefined): string {
  if (stored === null || stored === undefined || stored === "") return DEFAULT_CHAIN_NAME;
  return tabs.some((tab) => !tab.isDefault && tab.id === stored) ? stored : DEFAULT_CHAIN_NAME;
}
/**
 * One coerced seat value per role id — the SeatsCard state seed and its
 * post-reload re-derivation share this single derivation.
 */
export function seatRoleValues(
  roleIds: readonly string[],
  roles: Readonly<Record<string, string>>,
  tabs: readonly ChainTab[],
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const role of roleIds) {
    next[role] = seatSelectValue(tabs, roles[role]);
  }
  return next;
}
/**
 * Per-App review trigger modes (spec review-trigger-policy §2) — the
 * migration 0022 CHECK enum. Mirrors the store's frozen
 * `REVIEW_TRIGGER_MODES` across the bundle boundary (documented, deliberately
 * not imported — the DEFAULT_CHAIN_NAME duplication-lock convention; the
 * lock test pins drift). Values are wire-verbatim; only labels localize.
 */
export const REVIEW_TRIGGER_MODES = ["open", "every_push", "manual"] as const;
export type ReviewTriggerMode = (typeof REVIEW_TRIGGER_MODES)[number];
export function isReviewTriggerMode(value: unknown): value is ReviewTriggerMode {
  return (REVIEW_TRIGGER_MODES as readonly string[]).includes(value as string);
}
/**
 * Per-App review levels (migration 0047) — the `review_targets.review_level`
 * closed vocabulary. Mirrors packages/shared/src/runtime `REVIEW_LEVELS`
 * across the bundle boundary (the REVIEW_TRIGGER_MODES convention: documented,
 * deliberately not imported). Values are wire-verbatim; only labels localize.
 * `null`/absent is not a member — it is "no App choice" (follow the operator
 * default).
 */
export const REVIEW_LEVELS = ["quick", "default", "deep"] as const;
export type ReviewLevel = (typeof REVIEW_LEVELS)[number];
export function isReviewLevel(value: unknown): value is ReviewLevel {
  return (REVIEW_LEVELS as readonly string[]).includes(value as string);
}
/**
 * One row of an App's ordered chain in this workspace (F7): the App's only
 * App→bot relation. `position` is the stored order, `month_used_rp` this
 * workspace's spend through that bot this month, and `owned` says whether this
 * workspace provides it (a shared bot reads false).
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
/**
 * One live installation of the App as the settings read serves it. An owner
 * reads the physical roster and sees who attached each installation
 * (`installed_workspaces`); a consumer reads the accounts its own workspace
 * attached, where `seen_at` is null until GitHub's webhook reports the row.
 */
export type InstallationRow = {
  installation_id: number;
  account_login: string | null;
  seen_at: string | null;
  installed_workspaces?: string | null;
};
/**
 * The install-state slice every App face carries: this workspace's live
 * installations of this App and its ordered chain.
 */
export type AppChain = {
  chain?: AppChainEntry[];
  installations?: InstallationRow[];
};
function isAppChainEntry(value: unknown): value is AppChainEntry {
  return (
    isRecord(value) &&
    typeof value.position === "number" &&
    Number.isSafeInteger(value.position) &&
    typeof value.bot_id === "string" &&
    typeof value.name === "string" &&
    (value.description === null || typeof value.description === "string") &&
    typeof value.provider_workspace === "string" &&
    typeof value.owned === "boolean" &&
    typeof value.available === "boolean" &&
    isBotScope(value.scope) &&
    isStoredBotMultiplier(value.multiplier) &&
    isRpAmount(value.month_used_rp) &&
    (value.effective_monthly_rp === null || isStoredRpCeiling(value.effective_monthly_rp)) &&
    typeof value.archived === "boolean" &&
    (value.default_chain === null || typeof value.default_chain === "string") &&
    (value.runtime === null || (typeof value.runtime === "string" && value.runtime.length > 0))
  );
}
export type SettingsIdentityAppMeta = {
  github_app_id: number | null;
  status: string | null;
  review_enabled?: boolean;
  created_by: string | null;
  created_at: string;
  id: string;
  github_name: string | null;
  github_slug: string | null;
  github_description: string | null;
  github_html_url: string | null;
  github_avatar_url: string | null;
  github_metadata_synced_at?: string | null;
};
/**
 * The fields the identity card reads. Every face carries them; a Blocked face
 * omits the bot's metadata stamp, so the field is optional at the type level
 * and required-when-readable in `parseSettings`.
 */
export type AppIdentityCardApp = {
  github_app_id: number | null;
  id: string;
  github_name: string | null;
  github_description: string | null;
  github_html_url: string | null;
  github_avatar_url: string | null;
  github_metadata_synced_at?: string | null;
};
/**
 * Cached GitHub App visibility (migration 0045): the anonymous
 * `GET /apps/{slug}` probe's last answer. `unknown` = never probed or the
 * probe could not answer — treated as "cannot prove private".
 */
export type GithubVisibility = "public" | "private" | "unknown";
/**
 * The review gate's verdict vocabulary, mirroring the engine `PR_VERDICTS`
 * tuple the server validates against (`@mstar-harness/engine` is Node-only,
 * so the browser bundle cannot import it). Keep the two in step.
 */
export const PR_VERDICTS = ["ship it", "needs fixes", "blocked", "incomplete"] as const;
/**
 * The per-App review gate (migration 0045): the Check concludes `success`
 * only when the published verdict is one of `pass_verdicts` AND the tally
 * score is at least `min_score`. `pass_verdicts` is the engine `PR_VERDICTS`
 * vocabulary — the server validates it before any write.
 */
export type CheckGateSettings = {
  min_score: number;
  pass_verdicts: string[];
};
/**
 * A bot's scope (migration 0058) — the `review_bots.scope` closed vocabulary,
 * mirrored across the bundle boundary (the REVIEW_TRIGGER_MODES convention:
 * documented, deliberately not imported). `owned` serves its own workspace
 * only; `shared` is offered platform-wide and resolves nothing until an
 * installation is bound to a target.
 */
export const BOT_SCOPES = ["owned", "shared"] as const;
export type BotScope = (typeof BOT_SCOPES)[number];
export function isBotScope(value: unknown): value is BotScope {
  return (BOT_SCOPES as readonly string[]).includes(value as string);
}
/**
 * The target's bound installation on the MANAGER face; `null` = unbound.
 * `removed` is the `bot_installations.removed_at` stamp: the binding survives
 * an uninstall and reviews stop until the installation comes back.
 */
export type BoundInstallation = {
  id: number;
  account_login: string | null;
  removed: boolean;
};
/**
 * Why a target's bot no longer serves it, as the server derives it on every
 * read (no stored status): the bot is `owned` and the target belongs to
 * another workspace. Closed vocabulary — a re-share clears it.
 */
export const BLOCKED_REASONS = ["bot_not_shared"] as const;
export type BlockedReason = (typeof BLOCKED_REASONS)[number];
export function isBlockedReason(value: unknown): value is BlockedReason {
  return (BLOCKED_REASONS as readonly unknown[]).includes(value);
}
type TargetOwnedSections = {
  check_gate: CheckGateSettings | null;
};
/**
 * The identity a Blocked face carries: enough to name and link the App, plus
 * the target-owned review switches. Deliberately absent: `sandbox_image_id`,
 * `last_webhook_at` and `github_metadata_synced_at` — the bot's own data.
 */
export type AppInstallApp = {
  github_app_id: number | null;
  id: string;
  github_name: string | null;
  github_slug: string | null;
  github_avatar_url: string | null;
  scope: BotScope;
};
export type BlockedAppIdentityBase = {
  github_app_id: number | null;
  id: string;
  status: string | null;
  created_by: string | null;
  scope: BotScope;
  github_name: string | null;
  github_slug: string | null;
  github_description: string | null;
  github_html_url: string | null;
  github_avatar_url: string | null;
  github_visibility: GithubVisibility | null;
  github_metadata_synced_at?: string | null;
};
export type BlockedAppIdentity = BlockedAppIdentityBase & {
  review_enabled: boolean;
  review_trigger_mode: ReviewTriggerMode;
  review_level: ReviewLevel | null;
  default_review_level: ReviewLevel;
};
/**
 * The target-owned slice every review-policy control reads. Both manager faces
 * carry it, so one component serves the full face and the Blocked face.
 */
export type TargetReviewSlice = {
  app: Pick<
    BlockedAppIdentity,
    "status" | "review_enabled" | "review_trigger_mode" | "review_level" | "default_review_level" | "github_slug"
  >;
  check_gate: CheckGateSettings | null;
};
/** A roster row: `seen_at` may be null until a webhook reports the row. */
function isInstallationRow(value: unknown): value is InstallationRow {
  return (
    isRecord(value) &&
    typeof value.installation_id === "number" &&
    Number.isSafeInteger(value.installation_id) &&
    value.installation_id > 0 &&
    isNullableString(value.account_login) &&
    isNullableString(value.seen_at ?? null) &&
    (value.installed_workspaces === undefined || isNullableString(value.installed_workspaces))
  );
}
function isInstallationRowList(value: unknown): value is InstallationRow[] {
  return Array.isArray(value) && value.every(isInstallationRow);
}
/**
 * The manager face's App meta: the bot's identity plus the review policy the
 * workspace's target holds. Those four review fields ride with the target —
 * see {@link SettingsTargetFacts} — so an App with no repository carries the
 * bot identity alone.
 */
export type SettingsAppMeta = BotSettingsAppMeta & {
  created_by: string | null;
  github_visibility: GithubVisibility | null;
  review_trigger_mode: ReviewTriggerMode;
  review_level: ReviewLevel | null;
  default_review_level: ReviewLevel;
  review_enabled: boolean;
};
type SettingsHealth = {
  installations: InstallationRow[];
  delivery_summary?: {
    latest: { event_name: string | null; outcome: string; status_code: number | null; created_at: string } | null;
    rejected24h: number;
  };
};
/**
 * One row of the delivery-status face. `reason` is the classifier's refusal
 * sentence (migration 0074) and is present only on a `rejected` row written
 * after that migration; the table renders it as the outcome's explanation.
 */
export type DeliveryStatusRow = {
  event_name: string | null;
  outcome: string;
  status_code: number | null;
  repository_full_name: string | null;
  reason: string | null;
  created_at: string;
};
/**
 * One filtered page of deliveries. `repos` and `types` are the App's WHOLE
 * option sets (not narrowed by the filters), so a filter whose next value sits
 * outside the current result stays selectable. `total` counts the filtered set
 * — it is what the pager walks, not the unfiltered table.
 */
export type DeliveryStatusPage = {
  rows: DeliveryStatusRow[];
  total: number;
  repos: string[];
  types: string[];
};
/** The delivery-status filters, one vocabulary for the URL and the read. */
export type DeliveryFilters = {
  repo: string;
  since: string;
  type: string;
};
export const DELIVERY_PAGE_SIZE = 20;
/**
 * The bot's identity as the bot settings face serves it: the cached GitHub
 * profile plus the bot's own execution identity. A subset of
 * {@link SettingsAppMeta} — the target detail's payload carries the same fields
 * with the workspace's review policy added.
 */
export type BotSettingsAppMeta = {
  github_app_id: number | null;
  id: string;
  name?: string | null;
  description?: string | null;
  shared_at?: string | null;
  multiplier?: number | null;
  monthly_rp?: number | null;
  status: string | null;
  scope: BotScope;
  sandbox_image_id?: string;
  last_webhook_at: string | null;
  github_name: string | null;
  github_slug: string | null;
  github_description: string | null;
  github_html_url: string | null;
  github_avatar_url: string | null;
  github_metadata_synced_at: string | null;
};
/**
 * The BOT-owned sections. They are one set on purpose: the settings face
 * composes them with the target's review policy, and the bot page serves them
 * alone. Every component that renders one of these sections takes this shape,
 * so both faces feed them the same data.
 */
export type BotConfigSections = {
  app: BotSettingsAppMeta & { sandbox_image_id: string };
  keys: ProviderKeyRow[];
  model_chain: string | null;
  model_roles: Record<string, string>;
  model_chains: ModelChainEntry[];
  custom_providers: Array<{
    provider_id: string;
    base_url: string;
    api: string;
    model_ids: string[];
    models_meta?: CustomProviderModelsMeta;
    legacy_of?: string;
  }>;
  configured_providers: ConfiguredProvider[];
  provider_catalog_version: string;
  provider_eligibility: Record<string, ProviderEligibility>;
  model_role_ids: readonly string[];
  custom_provider_api_ids: readonly string[];
  sandbox_images: Array<{ id: string; enabled: boolean }>;
} & SettingsHealth;
/**
 * The bot detail page's overview block (D23): the provider, the caller's
 * month, the plan ceiling, the ceiling this bot actually enforces on the
 * caller's workspace, and the mounts — the editable sections stay out of this
 * shape so the read-only region proves nothing the API did not serve.
 */
export type BotOverview = {
  provider_workspace: string;
  month_used_rp: number;
  plan_monthly_rp: number | null;
  effective_ceiling: number | null;
  default_chain: string | null;
  mounted_apps: Array<{ id: string; github_app_id: number; name: string }>;
  mounted_bot_ids?: string[];
};
function parseBotOverview(value: unknown): BotOverview | null {
  if (!isRecord(value)) return null;
  if (typeof value.provider_workspace !== "string") return null;
  if (!isRpAmount(value.month_used_rp)) return null;
  if (value.plan_monthly_rp !== undefined && value.plan_monthly_rp !== null && !isStoredRpCeiling(value.plan_monthly_rp)) {
    return null;
  }
  if (value.effective_ceiling === undefined) return null;
  if (value.effective_ceiling !== null && !isStoredRpCeiling(value.effective_ceiling)) return null;
  if (value.default_chain !== null && typeof value.default_chain !== "string") return null;
  if (!Array.isArray(value.mounted_apps)) return null;
  for (const row of value.mounted_apps) {
    if (
      !isRecord(row) ||
      typeof row.id !== "string" ||
      typeof row.github_app_id !== "number" ||
      typeof row.name !== "string"
    ) {
      return null;
    }
  }
  if (value.mounted_bot_ids !== undefined && !isStringArray(value.mounted_bot_ids)) return null;
  return {
    provider_workspace: value.provider_workspace,
    month_used_rp: value.month_used_rp,
    plan_monthly_rp: value.plan_monthly_rp ?? null,
    effective_ceiling: value.effective_ceiling,
    default_chain: value.default_chain,
    mounted_apps: value.mounted_apps.map((row) => ({
      id: row.id,
      github_app_id: row.github_app_id,
      name: row.name,
    })),
    ...(value.mounted_bot_ids === undefined ? {} : { mounted_bot_ids: value.mounted_bot_ids }),
  };
}
/** One owner-set per-workspace ceiling exception. */
export type BotQuotaOverride = { workspaceId: string; monthlyRp: number };
export type BotSettingsPayload = {
  can_manage: boolean;
  archived: boolean;
  quota_overrides?: BotQuotaOverride[];
  quota_error?: boolean;
  owned?: boolean;
  official_workspace?: boolean;
  rp_per_credit?: number;
  overview?: BotOverview;
  /**
   * The App credentials as the bot face states them. `app.github_app_id` is
   * null by contract on this face, so `client_secret_github_app_id` is the only
   * name of the App a save targets — the NUMERIC GitHub App id the credential
   * route resolves, present only while `client_secret_settable`.
   */
  client_secret_configured?: boolean;
  client_secret_settable?: boolean;
  client_secret_github_app_id?: number | null;
} & BotConfigSections;
/** Provider-management data after the static catalog has loaded. */
export type ProviderManagementPayload = BotConfigSections & {
  provider_catalog: CatalogProvider[];
  model_limits_snapshot: string;
};
/**
 * Which of the two App faces a reader came for, resolved by the server from
 * facts that hold for every member — never from the role, because the SPA
 * picks the face before it knows whether the viewer manages. Required on
 * every App-detail payload: a payload without it parses to `null`.
 */
export type ViewerRelation = "installed" | "created" | "both";
function isViewerRelation(value: unknown): value is ViewerRelation {
  return value === "installed" || value === "created" || value === "both";
}
type AppDetailViewerFacts = {
  viewer_relation: ViewerRelation;
  rp_per_credit?: number;
  can_edit_chain: boolean;
  /**
   * The App's OAuth client secret as the server states it: whether one is
   * stored, and whether THIS viewer may set it (the App creator who manages
   * the workspace). Optional because a payload that omits them degrades to
   * "not configured, no control" — never to an input the server would refuse.
   */
  client_secret_configured?: boolean;
  client_secret_settable?: boolean;
  /** The numeric App a save targets when `app.github_app_id` is null (bot face). */
  client_secret_github_app_id?: number | null;
};
/** (spec §2): a non-manager gets the identity-only face (no ops stores). */
export type SettingsReadOnlyPayload = AppDetailViewerFacts & {
  can_manage: false;
  workspace_id: string;
  blocked: boolean;
  blocked_reason: BlockedReason | null;
  target_id?: string;
  targets_many?: boolean;
  app: SettingsIdentityAppMeta;
} & AppChain;
/**
 * The App's operator-facing display name (D0): GitHub's current name, then
 * its slug, then the immutable numeric App id — mirrors the server's
 * appDisplayName, so a rename shows up wherever the SPA names the App.
 */
export function appDisplayName(app: {
  name?: string | null;
  github_name: string | null;
  github_slug: string | null;
  github_app_id: number | null;
}): string {
  return (
    app.name ??
    app.github_name ??
    app.github_slug ??
    (app.github_app_id === null ? "the app" : String(app.github_app_id))
  );
}
type SettingsManageBase = AppDetailViewerFacts & {
  can_manage: true;
  workspace_id: string;
  installation: BoundInstallation | null;
  blocked: false;
  blocked_reason: null;
  targets_many?: boolean;
  official_workspace?: boolean;
  can_configure_bot?: boolean;
} & AppChain & BotConfigSections;
/**
 * The manager face of an App whose workspace holds a repository under it: the
 * App's own facts, the bot's sections and the target-owned review policy.
 */
export type SettingsManagePayload = SettingsManageBase & {
  target_id: string;
  app: SettingsAppMeta;
  check_gate: CheckGateSettings | null;
};
type AppFaceSandbox = { sandbox_image_id?: string };
export type SettingsUntargetedPayload = SettingsManageBase & {
  target_id?: undefined;
  check_gate?: undefined;
  app: BotSettingsAppMeta & AppFaceSandbox & {
    created_by: string;
    github_visibility: GithubVisibility | null;
  };
};
/**
 * The Blocked manager face: this workspace's target on another workspace's
 * bot. It carries the target's own review configuration and the identity the
 * page needs, and NOTHING the bot owns — no installations, delivery log, keys,
 * chains, custom providers, sandbox image or metadata. Those belong to the
 * owning workspace, so their absence is the contract, not a degradation.
 */
export type SettingsBlockedPayload = AppDetailViewerFacts & {
  can_manage: true;
  blocked: true;
  blocked_reason: BlockedReason;
  workspace_id: string;
  target_id: string;
  app: BlockedAppIdentity;
  targets_many?: false;
  installation: BoundInstallation | null;
} & TargetOwnedSections & AppChain;
/**
 * The Blocked manager face of a bot this workspace holds SEVERAL repositories
 * under: no single one's policy is the App page's subject, so the
 * target-owned slice is absent and `target_id` is an explicit `null` — the
 * shape the SPA's `targets_many` notice reads.
 */
export type SettingsBlockedManyPayload = AppDetailViewerFacts & AppChain & {
  can_manage: true;
  blocked: true;
  blocked_reason: BlockedReason;
  workspace_id: string;
  target_id: null;
  targets_many: true;
  app: BlockedAppIdentityBase;
  installation: BoundInstallation | null;
};
/**
 * The Blocked manager face of an INSTALLATION-ONLY manager: the workspace holds
 * a bound installation of a bot whose owner stopped sharing, and has no target
 * of its own (or lost the last one). Zero targets is a DIFFERENT fact from
 * several, and the payload states it differently — `targets_many: false` with an
 * explicit `target_id: null`. Nothing else distinguishes the two: both carry
 * no target-owned slice, so the two flags together are the discriminant.
 *
 * The installed face renders for it: the blocked warning, the installation
 * roster and the chain the workspace still mounts.
 */
export type SettingsBlockedInstallPayload = AppDetailViewerFacts & AppChain & {
  can_manage: true;
  blocked: true;
  blocked_reason: BlockedReason;
  workspace_id: string;
  target_id: null;
  targets_many: false;
  app: BlockedAppIdentityBase;
  installation: BoundInstallation | null;
};
export type SettingsPayload =
  | SettingsReadOnlyPayload
  | SettingsManagePayload
  | SettingsUntargetedPayload
  | SettingsBlockedPayload
  | SettingsBlockedManyPayload
  | SettingsBlockedInstallPayload;
/**
 * The faces that carry the target-owned review policy — the ones whose
 * review controls a page may render. The server sends that slice
 * all-or-nothing, so a STRING `target_id` decides: the several-repository
 * Blocked face says `null` and carries no policy to render.
 */
export type TargetSettingsPayload = SettingsManagePayload | SettingsBlockedPayload;
export function hasTargetFacts(payload: SettingsPayload): payload is TargetSettingsPayload {
  return payload.can_manage && typeof payload.target_id === "string";
}
export type ModelOptionSource = "verified" | "probe" | "custom";
export type ModelOptionGroup = {
  provider: string;
  source: ModelOptionSource;
  selectors: string[];
};
export type ModelsPayload = { groups: ModelOptionGroup[] };
/** The member list is visible to every member; the manager actions are not. */
export function canInviteMembers(role: WorkspaceRole | null): boolean {
  return role === "owner" || role === "admin";
}
/**
 * Is reviewing switched on for this App? The two wire representations of
 * `review_enabled` — raw integer on the apps list face (dashboard/index.ts),
 * boolean on the settings face (`!== 0` coercion) — are normalized here, so
 * every reader shares one derivation: the pause axis (`isPaused`), the Apps
 * band's review-off count, and the status pill. An absent value is the App
 * with no repository: there is no pause switch to report, so reviews are not
 * switched off.
 */
export function reviewEnabled(app: { review_enabled?: number | boolean }): boolean {
  const value = app.review_enabled;
  if (value === undefined) return true;
  return typeof value === "boolean" ? value : value !== 0;
}
/**
 * Paused = active but reviews switched off (one predicate for
 * both faces) — over the same normalization, so the App status pill and
 * SettingsPage's OpsCard share one derivation.
 */
export function isPaused(app: { status: string | null; review_enabled?: number | boolean }): boolean {
  return app.status === "active" && !reviewEnabled(app);
}
/**
 * The App status pill's copy + tone, derived once for both faces that show it
 * (the Apps list and the App detail shell). The face itself belongs to
 * `StatusBadge` in `@design-system`; only what a status MEANS lives here.
 */
export function appStatusPill(
  locale: Locale,
  app: { status: string | null; review_enabled?: number | boolean },
): { label: string; tone: "success" | "warn" } {
  const paused = isPaused(app);
  return {
    label:
      app.status === "disabled"
        ? t(locale, "apps.status.disabled")
        : paused
          ? t(locale, "apps.status.paused")
          : t(locale, "apps.status.active"),
    tone: app.status === "disabled" || paused ? "warn" : "success",
  };
}
export function parseInsightsSearch(search: string): InsightsSearch {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  return { window: params.get("window") ?? "30", repo: params.get("repo") ?? "" };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
function isNumberRecord(value: unknown): value is Record<string, number> {
  return isRecord(value) && Object.values(value).every((count) => typeof count === "number");
}
function isDistributionList(value: unknown): value is FindingsDistributionBucket[] {
  return (
    Array.isArray(value) &&
    value.every(
      (row) =>
        isRecord(row) &&
        typeof row.bucket_start === "string" &&
        (row.granularity === "day" || row.granularity === "week") &&
        isNumberRecord(row.by_severity),
    )
  );
}
function isDailyTrendList(
  value: unknown,
): value is Array<{ day_start: string; reviews: number; findings: number }> {
  return (
    Array.isArray(value) &&
    value.every(
      (row) =>
        isRecord(row) &&
        typeof row.day_start === "string" &&
        typeof row.reviews === "number" &&
        typeof row.findings === "number",
    )
  );
}
const CALIBRATION_DIMENSION_KEYS: readonly CalibrationDimensionKey[] = [
  "correctness",
  "security_contracts",
  "spec_alignment",
  "verification_hygiene",
];
/** Optional Scoring V2 calibration summary; kept when any average, status record, or dimension is valid. */
export function parseInsightsCalibration(value: unknown): InsightsCalibration | undefined {
  if (!isRecord(value)) return undefined;
  const pct = (raw: unknown): number | null =>
    typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 100 ? raw : null;
  const share = (raw: unknown): number | null =>
    typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : null;
  const avg_score_pct = pct(value.avg_score_pct);
  const avg_confidence_pct = pct(value.avg_confidence_pct);
  const high_confidence_share = share(value.high_confidence_share);
  let byCalibrationStatus: InsightsCalibration["by_calibration_status"];
  if (isRecord(value.by_calibration_status)) {
    const beta = nonNegativeInteger(value.by_calibration_status.beta);
    const calibrated = nonNegativeInteger(value.by_calibration_status.calibrated);
    const legacy = nonNegativeInteger(value.by_calibration_status.legacy_unversioned);
    if (beta !== null && calibrated !== null && legacy !== null) {
      byCalibrationStatus = { beta, calibrated, legacy_unversioned: legacy };
    }
  }
  const validDimensions: Partial<Record<CalibrationDimensionKey, InsightsCalibrationDimension>> = {};
  if (isRecord(value.dimensions)) {
    const rawDimensions = value.dimensions;
    for (const key of CALIBRATION_DIMENSION_KEYS) {
      const entry = rawDimensions[key];
      if (!isRecord(entry)) continue;
      const count = nonNegativeInteger(entry.applicable_count);
      const avg = entry.avg_score === null ? null : pct(entry.avg_score);
      if (count !== null && (entry.avg_score === null || avg !== null)) {
        validDimensions[key] = { applicable_count: count, avg_score: avg };
      }
    }
  }
  const cappedReviews = nonNegativeInteger(value.capped_reviews);
  const hasDimensions = Object.keys(validDimensions).length > 0;
  const hasAverage =
    avg_score_pct !== null || avg_confidence_pct !== null || high_confidence_share !== null;
  if (!hasAverage && byCalibrationStatus === undefined && !hasDimensions && cappedReviews === null) {
    return undefined;
  }
  return {
    avg_score_pct,
    avg_confidence_pct,
    high_confidence_share,
    ...(byCalibrationStatus !== undefined ? { by_calibration_status: byCalibrationStatus } : {}),
    ...(hasDimensions ? { dimensions: validDimensions } : {}),
    ...(cappedReviews !== null ? { capped_reviews: cappedReviews } : {}),
  };
}
export function parseInsights(data: unknown): InsightsSummary | null {
  if (!isRecord(data) || typeof data.window_days !== "number" || typeof data.reviews_total !== "number") return null;
  if (
    !Array.isArray(data.findings_by_severity) ||
    !Array.isArray(data.verdict_distribution) ||
    !Array.isArray(data.weekly_trend)
  ) {
    return null;
  }
  if (!isDistributionList(data.findings_distribution)) return null;
  if (!isDailyTrendList(data.daily_trend)) return null;
  if (data.repos !== undefined && !isStringArray(data.repos)) return null;
  const { calibration: rawCalibration, ...rest } = data;
  const calibration = parseInsightsCalibration(rawCalibration);
  return { ...(rest as unknown as InsightsSummary), ...(calibration !== undefined ? { calibration } : {}) };
}
/**
 * Segmented window options (days) for the insights window ToggleGroup — a
 * legal subset of the API window domain (`^\d+$`, store clamp ≤90), zero API
 * extension. (Lives here since the home module was retired; the names
 * say insights — these helpers serve only the records page.)
 */
export const INSIGHTS_WINDOWS = ["7", "30", "90"] as const;
export type InsightsWindow = (typeof INSIGHTS_WINDOWS)[number];
export const INSIGHTS_SECTIONS = ["trends", "quality", "usage"] as const;
export type InsightsSection = (typeof INSIGHTS_SECTIONS)[number];
/** Missing or unrecognized `section` params open the default `trends` section. */
export function parseInsightsSection(search: string): InsightsSection {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const raw = params.get("section");
  return (INSIGHTS_SECTIONS as readonly string[]).includes(raw ?? "") ? (raw as InsightsSection) : "trends";
}
const VERDICT_LABEL_KEYS = {
  "ship it": "pullRequests.verdictShipIt",
  "needs fixes": "pullRequests.verdictNeedsFixes",
  "needs-fixes": "pullRequests.verdictNeedsFixes",
  blocked: "pullRequests.verdictBlocked",
  incomplete: "pullRequests.verdictIncomplete",
} as const;

/** Localizes the closed review verdict vocabulary in zh_CN; EN keeps the concise wire token. */
export function formatVerdictLabel(locale: Locale, verdict: string): string {
  if (locale === "zh_CN") {
    const key = VERDICT_LABEL_KEYS[verdict.trim().toLowerCase() as keyof typeof VERDICT_LABEL_KEYS];
    if (key !== undefined) return t(locale, key);
  }
  return verdict;
}

/** One-line verdict distribution for the summary card. */
export function verdictLine(data: InsightsSummary, locale: Locale = "en"): string {
  return data.verdict_distribution.map((row) => `${formatVerdictLabel(locale, row.verdict)} ${row.count}`).join(" · ");
}

/** One trend-bucket row the trend card renders — a day (day windows) or a Monday (week windows). */
export type InsightsTrendPoint = { bucket_start: string; reviews: number; findings: number };
/**
 * The trend card's buckets for the payload's window (window-bucketing
 * contract 2026-09-20): day windows (clamped `window_days <= 30`) map
 * `daily_trend` directly; week windows read the frozen `weekly_trend`
 * zero-filled over the `findings_distribution` bucket grid (the store's
 * weekGrid — every `weekly_trend` bucket start is on it by construction),
 * so each window carries exactly as many buckets as the stacked charts.
 * The `> 30` predicate deliberately mirrors the store's granularity
 * derivation (insights-store.ts, clamped window): the wire echoes the
 * clamped window and the SPA re-derives from it by contract, not by
 * import — the dashboard leaf exports no types.
 */
export function insightsTrendPoints(data: InsightsSummary): InsightsTrendPoint[] {
  if (data.window_days <= 30) {
    return data.daily_trend.map((row) => ({
      bucket_start: row.day_start,
      reviews: row.reviews,
      findings: row.findings,
    }));
  }
  const countsByWeekStart = new Map<string, { reviews: number; findings: number }>(
    data.weekly_trend.map((row) => [row.week_start, { reviews: row.reviews, findings: row.findings }]),
  );
  return data.findings_distribution.map((bucket) => {
    const row = countsByWeekStart.get(bucket.bucket_start);
    return { bucket_start: bucket.bucket_start, reviews: row?.reviews ?? 0, findings: row?.findings ?? 0 };
  });
}
/**
 * What a read covers: one target (a repository the workspace reviews) or the
 * whole workspace ("所有仓库"). A workspace scope is every LIVE target of the
 * caller's own workspace, resolved server-side.
 */
export type ReadScope = { kind: "target"; targetId: string } | { kind: "workspace" };
/** The scope's read stamp — two scopes with the same key are the same read. */
export function readScopeKey(scope: ReadScope): string {
  return scope.kind === "target" ? `target:${scope.targetId}` : "workspace";
}
function scopePath(scope: ReadScope): string {
  return scope.kind === "target" ? `/api/targets/${encodeURIComponent(scope.targetId)}` : "/api";
}
/**
 * Insights summary URL — `base` is the page's workspace prefix (`/dashboard`,
 * or `/dashboard/<slug>` under strict) plus the scope's own summary face:
 * `GET /api/targets/:targetId/insights/summary` for one target,
 * `GET /api/insights/summary` for the workspace. `repo` is omitted when empty
 * (the no-filter default). `include=repos` rides every read: the repo Select
 * needs the window-scoped distinct repo set on every face it can render (the
 * insights tab has no repo-less summary consumer).
 */
export function scopedInsightsSummaryUrl(
  base: string,
  scope: ReadScope,
  window: string,
  repo: string,
): string {
  const params = new URLSearchParams({ window, include: "repos" });
  if (repo !== "") params.set("repo", repo);
  return `${base}${scopePath(scope)}/insights/summary?${params.toString()}`;
}
/** The bucket sums one token-usage row (or the payload's `total`) carries. */
export type TokenUsageTotals = {
  requests: number;
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  total: number;
  cost_usd: number;
};
/** One (provider, model) bucket of the scoped token-usage read. */
export type TokenUsageBucket = TokenUsageTotals & { provider: string; model: string };
/** One zero-filled time bucket of the trend, carrying its own attempt count. */
export type TokenUsageTrendPoint = TokenUsageTotals & { bucket_start: string; attempts: number };
/** The window's time buckets, on the shared Insights day/week grid. */
export type TokenUsageTrend = {
  granularity: "day" | "week";
  buckets: TokenUsageTrendPoint[];
};
/** The token-usage payload (target and workspace scopes) — mirrors the dashboard store's wire shape. */
export type TokenUsagePayload = {
  window_days: number;
  buckets: TokenUsageBucket[];
  total: TokenUsageTotals;
  attempts: number;
  trend: TokenUsageTrend;
};
function isTokenUsageTotals(value: unknown): value is TokenUsageTotals {
  return (
    isRecord(value) &&
    typeof value.requests === "number" &&
    typeof value.input === "number" &&
    typeof value.cache_read === "number" &&
    typeof value.cache_write === "number" &&
    typeof value.output === "number" &&
    typeof value.total === "number" &&
    typeof value.cost_usd === "number"
  );
}
function isTokenUsageBucket(value: unknown): value is TokenUsageBucket {
  return (
    isRecord(value) &&
    typeof value.provider === "string" &&
    typeof value.model === "string" &&
    isTokenUsageTotals(value)
  );
}
function isTokenUsageTrendPoint(value: unknown): value is TokenUsageTrendPoint {
  return (
    isRecord(value) &&
    typeof value.bucket_start === "string" &&
    typeof value.attempts === "number" &&
    isTokenUsageTotals(value)
  );
}
/** The token-usage routes' 200 body, validated field by field — unknown shapes → null. */
export function parseTokenUsage(data: unknown): TokenUsagePayload | null {
  if (!isRecord(data) || typeof data.window_days !== "number") return null;
  if (!Array.isArray(data.buckets) || !data.buckets.every(isTokenUsageBucket)) return null;
  if (!isTokenUsageTotals(data.total) || typeof data.attempts !== "number") return null;
  const trend = data.trend;
  if (!isRecord(trend) || (trend.granularity !== "day" && trend.granularity !== "week")) return null;
  if (!Array.isArray(trend.buckets) || !trend.buckets.every(isTokenUsageTrendPoint)) return null;
  return data as TokenUsagePayload;
}
/**
 * Token-usage URL — `GET /api/targets/:targetId/token-usage` for one target,
 * `GET /api/insights/token-usage` for the whole workspace. `window` rides the
 * page's insights window verbatim. The `repo` filter is workspace-only (the
 * target face is window-only by contract) and omitted when empty.
 */
export function scopedTokenUsageUrl(base: string, scope: ReadScope, window: string, repo: string): string {
  const params = new URLSearchParams({ window });
  if (scope.kind === "workspace") {
    if (repo !== "") params.set("repo", repo);
    return `${base}/api/insights/token-usage?${params.toString()}`;
  }
  return `${base}/api/targets/${encodeURIComponent(scope.targetId)}/token-usage?${params.toString()}`;
}
export type PullRequestState = "open" | "closed" | "merged";
/**
 * The PR's reviewing-now projection (compass D11/D16), as the server decides
 * it: `live` = that PR's `review_inflight` row is held right now by an active
 * review, carrying the holding attempt's head sha (`""` for a comment trigger)
 * and its acquisition instant; `none` = a successful read with no active lock,
 * which is also every queued / superseded / released / abandoned / expired
 * attempt and a live row held by a pending unknown settlement; `unknown` = the
 * read failed, and the client renders it as neither reviewing nor idle. The
 * client never infers this field from anything else.
 */
export type PullRequestReviewing =
  | { state: "live"; head_sha: string; acquired_at: string }
  | { state: "none" }
  | { state: "unknown" };
/**
 * The per-App pull-request ledger's head row — the list's rows and the
 * detail's `pull_request` are ONE shape: the list adds its two aggregates, the
 * detail its record totals. `failure_count` is the list's alone; the detail
 * already carries `counts.failures`, so one number has one carrier.
 */
export type PullRequestHead = {
  number: number;
  owner: string;
  repo: string;
  title: string;
  state: PullRequestState;
  head_sha: string;
  first_seen_at: string;
  last_seen_at: string;
  reviewing: PullRequestReviewing;
  /** Optional author login projected from pull_requests.author_login. */
  author_login?: string | null;
  /** Effective gate minimum score for this PR (frontend falls back to 80). */
  check_min_score?: number | null;
};
export type PullRequestRowSeverityCounts = {
  must_fix?: number;
  should_fix?: number;
  may_fix?: number;
  nit?: number;
};
export type PullRequestRow = PullRequestHead & {
  latest_review: {
    verdict: string;
    reviewed_at: string;
    round?: number | null;
    score?: number | null;
    severity_counts?: PullRequestRowSeverityCounts | null;
    confidence_pct?: number | null;
    confidence_tier?: string | null;
    calibration_status?: string | null;
  } | null;
  failure_count: number;
};
export type PullRequestReview = {
  verdict: string;
  model: string;
  provider: string;
  reviewed_at: string;
  head_sha: string;
  round: number | null;
  duration_ms: number | null;
  severity_counts: Record<string, number>;
  score?: number | null;
  confidence_pct?: number | null;
  caps?: string | string[] | null;
  score_version?: string | null;
};
/**
 * The detail head's newest review. The head read carries the attribution
 * columns alone — the round ordinal, its run clock and its finding tally
 * belong to the paged reviews section, which is the only payload that counts
 * them.
 */
export type PullRequestScoreFactor = string | Record<string, unknown>;
export type PullRequestScoreDimension = {
  score: number | null;
  weight?: number;
  applicable?: boolean;
  factors?: PullRequestScoreFactor[];
};
export type PullRequestScoreDimensions = Record<string, PullRequestScoreDimension>;
export type PullRequestLatestReview = {
  verdict: string;
  model: string;
  provider: string;
  reviewed_at: string;
  head_sha: string;
  score?: number | null;
  confidence_pct?: number | null;
  confidence_tier?: string | null;
  calibration_status?: string | null;
  dimensions?: PullRequestScoreDimensions | null;
  round?: number | null;
  caps?: string | string[] | null;
  score_version?: string | null;
};
/**
 * One review-failure log row — the diagnostic payload this tab exists for.
 * `error_code` and `track_id` are NULL on rows recorded before migration 0106;
 * such a row renders exactly as it did before the code existed.
 */
export type PullRequestFailure = {
  stage: string;
  error: string;
  message: string | null;
  error_code: string | null;
  track_id: string | null;
  created_at: string;
  token_total: number | null;
  cost_usd: number | null;
  rp: number | null;
};
/**
 * One attempt the ledger counts as paid but whose terminal outcome was never
 * observed: the launch row stays `launched`, the handoff is settling and not
 * settled, and only the lost-reply sweep can settle it. `observation_*` are
 * empty strings (and `observation_cause` null) when the attempt recorded no
 * observation; `settlement_eligible_at_ms` is null for a legacy row with no
 * frozen deadline. Only the failures route answers this list.
 */
export type PendingUnknownSettlement = {
  attempt_id: string;
  observation_code: string;
  observation_message: string;
  observation_cause: string | null;
  launched_at_ms: number | null;
  deadline_ms: number | null;
  settling_ms: number | null;
  settle_ms: number;
  settle_degraded: boolean;
  settlement_eligible_at_ms: number | null;
  capacity_held: boolean;
  inflight_expires_at: string | null;
};
export type PullRequestFinding = {
  finding_id: string;
  severity: string;
  title: string;
  file_path: string;
  line: number | null;
  body: string;
  review_round: number | null;
  review_finding_id?: string;
  fix?: string;
  state?: "open" | "addressed" | "dismissed";
  last_seen_round?: number | null;
  resolution_summary?: string | null;
};

export type FindingFeedbackSignal = "helpful" | "false_positive" | "intentional" | "noisy_style";
export type PromotionKind = "custom_rule" | "path_ignore";
export type PromotionScope = "workspace" | "target";

export type FindingFeedback = {
  id: string;
  workspaceId: string;
  targetId: string;
  reviewFindingId: string;
  owner: string;
  repo: string;
  prNumber: number;
  findingId: string;
  signal: FindingFeedbackSignal;
  note: string | null;
  category: string | null;
  filePath: string | null;
  mergeClass: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
  promotedAt: string | null;
  promotedKind: PromotionKind | null;
  promotedValue: string | null;
  promotedScope: PromotionScope | null;
};

export type PathIgnoreCandidate = {
  kind: "path_ignore";
  key: string;
  filePath: string;
  count: number;
  feedbackIds: string[];
  signals: FindingFeedbackSignal[];
};

export type CustomRuleCandidate = {
  kind: "custom_rule";
  key: string;
  category: string;
  mergeClass: string | null;
  count: number;
  feedbackIds: string[];
  sampleNotes: string[];
  draftRuleText: string;
};

export type FeedbackCandidates = {
  path_ignore: PathIgnoreCandidate[];
  custom_rule: CustomRuleCandidate[];
};

export type PromoteFeedbackResult = {
  value: string;
  feedback_updated: number;
  rules: Record<string, unknown>;
};
/** The PR detail payload's record totals — one number per record family, plus
 * the PR's own must-fix tally (the family dot's source, page-independent). */
export type PullRequestCounts = {
  findings: number;
  reviews: number;
  failures: number;
  must_fix: number;
};
/**
 * The PR detail payload (`GET …/pull-requests/:owner/:repo/:number`): the head
 * row plus its record totals. The families themselves are paged reads.
 * `latest_review` is the PR's newest review — the header's ONE source for
 * verdict and attribution, independent of whichever reviews page is loaded.
 */
export type PullRequestDetail = {
  pull_request: PullRequestHead;
  counts: PullRequestCounts;
  latest_review: PullRequestLatestReview | null;
};
/** The three record families, one paged read each. */
export type RecordSection = "findings" | "reviews" | "failures";
/**
 * One record section's page: the rows that could be shown, the server's own
 * total, and the read's two bookkeeping facts. `dropped` counts rows this
 * parser refused (they are inside `total`, so the pager would otherwise
 * promise rows no window can render); `limit` is the page size the server
 * actually applied — it clamps, so the pager must stride on this rather than
 * on the size it asked for. `limit` is absent from a payload that predates
 * the echo, and the pager then falls back to its own constant.
 */
export type RecordPage<T> = {
  items: T[];
  total: number;
  dropped: number;
  limit?: number;
  /** The failures route also answers the PR's pending unknown settlements; absent from a payload that predates the field. */
  pending?: PendingUnknownSettlement[];
};
/** Each section's row type — what `parseRecordPage` yields for that section. */
export type RecordPageItems = {
  findings: PullRequestFinding;
  reviews: PullRequestReview;
  failures: PullRequestFailure;
};
/**
 * The detail address: one App can be installed on several repos, so the
 * same number exists in more than one and owner/repo ride with it (the
 * number-only path was retired for exactly that ambiguity).
 */
export type PullRequestRef = { owner: string; repo: string; number: number };
function parsePullRequestHead(value: unknown): PullRequestHead | null {
  if (!isRecord(value)) return null;
  if (typeof value.number !== "number" || !Number.isFinite(value.number)) return null;
  if (typeof value.owner !== "string" || typeof value.repo !== "string") return null;
  if (typeof value.first_seen_at !== "string" || typeof value.last_seen_at !== "string") return null;
  const authorLogin =
    typeof value.author_login === "string" && value.author_login.trim() !== ""
      ? value.author_login.trim()
      : null;
  const checkMinScore =
    typeof value.check_min_score === "number" && Number.isFinite(value.check_min_score)
      ? value.check_min_score
      : null;
  return {
    number: value.number,
    owner: value.owner,
    repo: value.repo,
    title: typeof value.title === "string" ? value.title : "",
    state: value.state === "closed" || value.state === "merged" ? value.state : "open",
    head_sha: typeof value.head_sha === "string" ? value.head_sha : "",
    first_seen_at: value.first_seen_at,
    last_seen_at: value.last_seen_at,
    reviewing: parsePullRequestReviewing(value.reviewing),
    ...(authorLogin !== null ? { author_login: authorLogin } : {}),
    ...(checkMinScore !== null ? { check_min_score: checkMinScore } : {}),
  };
}
function parsePullRequestReviewing(value: unknown): PullRequestReviewing {
  if (!isRecord(value)) return { state: "unknown" };
  if (value.state === "none") return { state: "none" };
  if (
    value.state === "live" &&
    typeof value.head_sha === "string" &&
    typeof value.acquired_at === "string"
  ) {
    return { state: "live", head_sha: value.head_sha, acquired_at: value.acquired_at };
  }
  return { state: "unknown" };
}
function parsePullRequestRow(value: unknown): PullRequestRow | null {
  const head = parsePullRequestHead(value);
  if (head === null || !isRecord(value)) return null;
  if (typeof value.failure_count !== "number") return null;
  return {
    ...head,
    latest_review: parseRowLatestReview(value.latest_review),
    failure_count: value.failure_count,
  };
}
function parseRowLatestReview(value: unknown): PullRequestRow["latest_review"] {
  if (!isRecord(value) || typeof value.reviewed_at !== "string") return null;
  const round = positiveInteger(value.round);
  const severityCounts: PullRequestRowSeverityCounts = {};
  if (isRecord(value.severity_counts)) {
    for (const [key, wireKeys] of [
      ["must_fix", ["must-fix", "must_fix"]],
      ["should_fix", ["should-fix", "should_fix"]],
      ["may_fix", ["may-fix", "may_fix"]],
      ["nit", ["nit"]],
    ] as const) {
      for (const wireKey of wireKeys) {
        const count = nonNegativeInteger(value.severity_counts[wireKey]);
        if (count !== null) {
          severityCounts[key] = count;
          break;
        }
      }
    }
  }
  const hasCounts = Object.keys(severityCounts).length > 0;
  const score =
    typeof value.score === "number" && Number.isFinite(value.score) && value.score >= 0 && value.score <= 100
      ? value.score
      : null;
  const confidencePct =
    typeof value.confidence_pct === "number" &&
    Number.isFinite(value.confidence_pct) &&
    value.confidence_pct >= 0 &&
    value.confidence_pct <= 100
      ? value.confidence_pct
      : null;
  const confidenceTier =
    typeof value.confidence_tier === "string" && value.confidence_tier.trim() !== ""
      ? value.confidence_tier.trim()
      : null;
  const calibrationStatus =
    typeof value.calibration_status === "string" && value.calibration_status.trim() !== ""
      ? value.calibration_status.trim()
      : null;
  const caps = parseCaps(value.caps);
  const scoreVersion =
    typeof value.score_version === "string" && value.score_version.trim() !== ""
      ? value.score_version.trim()
      : null;
  return {
    verdict: typeof value.verdict === "string" ? value.verdict : "",
    reviewed_at: value.reviewed_at,
    ...(round !== null ? { round } : {}),
    ...(score !== null ? { score } : {}),
    ...(isRecord(value.severity_counts) && hasCounts ? { severity_counts: severityCounts } : {}),
    ...(confidencePct !== null ? { confidence_pct: confidencePct } : {}),
    ...(confidenceTier !== null ? { confidence_tier: confidenceTier } : {}),
    ...(calibrationStatus !== null ? { calibration_status: calibrationStatus } : {}),
    ...(caps !== null ? { caps } : {}),
    ...(scoreVersion !== null ? { score_version: scoreVersion } : {}),
  };
}
function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}
function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}
function parsePullRequestReview(value: unknown): PullRequestReview | null {
  if (!isRecord(value)) return null;
  if (typeof value.reviewed_at !== "string" || typeof value.head_sha !== "string") return null;
  const score =
    typeof value.score === "number" && Number.isFinite(value.score) && value.score >= 0 && value.score <= 100
      ? value.score
      : null;
  const confidencePct =
    typeof value.confidence_pct === "number" &&
    Number.isFinite(value.confidence_pct) &&
    value.confidence_pct >= 0 &&
    value.confidence_pct <= 100
      ? value.confidence_pct
      : null;
  const caps = parseCaps(value.caps);
  const scoreVersion =
    typeof value.score_version === "string" && value.score_version.trim() !== ""
      ? value.score_version.trim()
      : null;
  return {
    verdict: typeof value.verdict === "string" ? value.verdict : "",
    model: typeof value.model === "string" ? value.model : "",
    provider: typeof value.provider === "string" ? value.provider : "",
    reviewed_at: value.reviewed_at,
    head_sha: value.head_sha,
    round: positiveInteger(value.round),
    duration_ms: nonNegativeInteger(value.duration_ms),
    severity_counts: parseSeverityCounts(value.severity_counts),
    ...(score !== null ? { score } : {}),
    ...(confidencePct !== null ? { confidence_pct: confidencePct } : {}),
    ...(caps !== null ? { caps } : {}),
    ...(scoreVersion !== null ? { score_version: scoreVersion } : {}),
  };
}
function parseCaps(raw: unknown): string | string[] | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed === "" ? null : trimmed;
  }
  if (Array.isArray(raw) && raw.every((entry) => typeof entry === "string")) {
    return raw as string[];
  }
  return null;
}
function parseSeverityCounts(raw: unknown): Record<string, number> {
  if (typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isNumberRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function parsePullRequestFailure(value: unknown): PullRequestFailure | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.stage !== "string" ||
    typeof value.error !== "string" ||
    typeof value.created_at !== "string"
  ) {
    return null;
  }
  return {
    stage: value.stage,
    error: value.error,
    message: typeof value.message === "string" ? value.message : null,
    error_code: typeof value.error_code === "string" ? value.error_code : null,
    track_id: typeof value.track_id === "string" ? value.track_id : null,
    created_at: value.created_at,
    token_total: finiteCount(value.token_total),
    cost_usd: finiteCount(value.cost_usd),
    rp: finiteCount(value.rp),
  };
}
function parsePendingUnknownSettlement(value: unknown): PendingUnknownSettlement | null {
  if (!isRecord(value) || typeof value.attempt_id !== "string" || value.attempt_id === "") {
    return null;
  }
  const settle_ms = finiteCount(value.settle_ms);
  if (settle_ms === null) return null;
  return {
    attempt_id: value.attempt_id,
    observation_code: typeof value.observation_code === "string" ? value.observation_code : "",
    observation_message:
      typeof value.observation_message === "string" ? value.observation_message : "",
    observation_cause: typeof value.observation_cause === "string" ? value.observation_cause : null,
    launched_at_ms: finiteCount(value.launched_at_ms),
    deadline_ms: finiteCount(value.deadline_ms),
    settling_ms: finiteCount(value.settling_ms),
    settle_ms,
    settle_degraded: value.settle_degraded === true,
    settlement_eligible_at_ms: finiteCount(value.settlement_eligible_at_ms),
    capacity_held: value.capacity_held === true,
    inflight_expires_at: typeof value.inflight_expires_at === "string" ? value.inflight_expires_at : null,
  };
}
export function parsePullRequestFinding(value: unknown): PullRequestFinding | null {
  if (!isRecord(value)) return null;
  if (typeof value.finding_id !== "string") return null;
  if (typeof value.line !== "number" && value.line !== null) return null;
  const state =
    value.state === "open" || value.state === "addressed" || value.state === "dismissed"
      ? value.state
      : undefined;
  const lastSeenRound = positiveInteger(value.last_seen_round);
  const resolutionSummary =
    typeof value.resolution_summary === "string" && value.resolution_summary.trim() !== ""
      ? value.resolution_summary.trim()
      : null;
  return {
    finding_id: value.finding_id,
    severity: typeof value.severity === "string" ? value.severity : "",
    title: typeof value.title === "string" ? value.title : "",
    file_path: typeof value.file_path === "string" ? value.file_path : "",
    line: value.line,
    body: typeof value.body === "string" ? value.body : "",
    review_round: positiveInteger(value.review_round),
    ...(typeof value.review_finding_id === "string" ? { review_finding_id: value.review_finding_id } : {}),
    ...(typeof value.fix === "string" && value.fix.trim() !== "" ? { fix: value.fix } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(lastSeenRound !== null ? { last_seen_round: lastSeenRound } : {}),
    ...(resolutionSummary !== null ? { resolution_summary: resolutionSummary } : {}),
  };
}

function isFeedbackSignal(value: unknown): value is FindingFeedbackSignal {
  return value === "helpful" || value === "false_positive" || value === "intentional" || value === "noisy_style";
}

function isPromotionKind(value: unknown): value is PromotionKind {
  return value === "custom_rule" || value === "path_ignore";
}

function isPromotionScope(value: unknown): value is PromotionScope {
  return value === "workspace" || value === "target";
}

function nullableString(value: unknown): string | null | undefined {
  return value === null ? null : typeof value === "string" ? value : undefined;
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return null;
  return value as string[];
}

export function parseFindingFeedback(value: unknown): FindingFeedback | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== "string" ||
    typeof value.workspaceId !== "string" ||
    typeof value.targetId !== "string" ||
    typeof value.reviewFindingId !== "string" ||
    typeof value.owner !== "string" ||
    typeof value.repo !== "string" ||
    typeof value.prNumber !== "number" ||
    !Number.isFinite(value.prNumber) ||
    typeof value.findingId !== "string" ||
    !isFeedbackSignal(value.signal) ||
    typeof value.createdBy !== "string" ||
    typeof value.createdAt !== "string" ||
    typeof value.updatedBy !== "string" ||
    typeof value.updatedAt !== "string"
  ) {
    return null;
  }
  const note = nullableString(value.note);
  const category = nullableString(value.category);
  const filePath = nullableString(value.filePath);
  const mergeClass = nullableString(value.mergeClass);
  const promotedAt = nullableString(value.promotedAt);
  const promotedValue = nullableString(value.promotedValue);
  const promotedKind = value.promotedKind === null ? null : isPromotionKind(value.promotedKind) ? value.promotedKind : undefined;
  const promotedScope = value.promotedScope === null ? null : isPromotionScope(value.promotedScope) ? value.promotedScope : undefined;
  if (
    note === undefined ||
    category === undefined ||
    filePath === undefined ||
    mergeClass === undefined ||
    promotedAt === undefined ||
    promotedKind === undefined ||
    promotedValue === undefined ||
    promotedScope === undefined
  ) {
    return null;
  }
  return {
    id: value.id,
    workspaceId: value.workspaceId,
    targetId: value.targetId,
    reviewFindingId: value.reviewFindingId,
    owner: value.owner,
    repo: value.repo,
    prNumber: value.prNumber,
    findingId: value.findingId,
    signal: value.signal,
    note,
    category,
    filePath,
    mergeClass,
    createdBy: value.createdBy,
    createdAt: value.createdAt,
    updatedBy: value.updatedBy,
    updatedAt: value.updatedAt,
    promotedAt,
    promotedKind,
    promotedValue,
    promotedScope,
  };
}

export function parseFindingFeedbackList(data: unknown): FindingFeedback[] | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  return data.items.map(parseFindingFeedback).filter(present);
}

function parsePathIgnoreCandidate(value: unknown): PathIgnoreCandidate | null {
  if (!isRecord(value) || value.kind !== "path_ignore") return null;
  if (typeof value.key !== "string" || typeof value.filePath !== "string" || typeof value.count !== "number") return null;
  const feedbackIds = stringList(value.feedbackIds);
  if (feedbackIds === null || !Array.isArray(value.signals) || !value.signals.every(isFeedbackSignal)) return null;
  return { kind: "path_ignore", key: value.key, filePath: value.filePath, count: value.count, feedbackIds, signals: value.signals };
}

function parseCustomRuleCandidate(value: unknown): CustomRuleCandidate | null {
  if (!isRecord(value) || value.kind !== "custom_rule") return null;
  if (typeof value.key !== "string" || typeof value.category !== "string" || typeof value.count !== "number" || typeof value.draftRuleText !== "string") {
    return null;
  }
  const mergeClass = nullableString(value.mergeClass);
  const feedbackIds = stringList(value.feedbackIds);
  const sampleNotes = stringList(value.sampleNotes);
  if (mergeClass === undefined || feedbackIds === null || sampleNotes === null) return null;
  return { kind: "custom_rule", key: value.key, category: value.category, mergeClass, count: value.count, feedbackIds, sampleNotes, draftRuleText: value.draftRuleText };
}

export function parseFeedbackCandidates(data: unknown): FeedbackCandidates | null {
  if (!isRecord(data) || !Array.isArray(data.path_ignore) || !Array.isArray(data.custom_rule)) return null;
  return {
    path_ignore: data.path_ignore.map(parsePathIgnoreCandidate).filter(present),
    custom_rule: data.custom_rule.map(parseCustomRuleCandidate).filter(present),
  };
}

export function parsePromoteFeedbackResult(data: unknown): PromoteFeedbackResult | null {
  if (!isRecord(data) || typeof data.value !== "string" || typeof data.feedback_updated !== "number" || !Number.isFinite(data.feedback_updated) || !isRecord(data.rules)) {
    return null;
  }
  return { value: data.value, feedback_updated: data.feedback_updated, rules: data.rules };
}
function present<T>(value: T | null): value is T {
  return value !== null;
}
/**
 * The list payload: `{ pull_requests: [...], repos: [...] }` — rows parsed per
 * entry, never all-or-nothing. `repos` is the App's whole distinct repository
 * set (the server's option list), strings only; an ABSENT `repos` (an older
 * payload) yields `[]`, so the toolbar offers just the all option — never a
 * re-derivation from the loaded rows, which could not see past the row cap.
 */
export function parsePullRequestList(
  data: unknown,
): { rows: PullRequestRow[]; repos: string[] } | null {
  if (!isRecord(data) || !Array.isArray(data.pull_requests)) return null;
  const repos = Array.isArray(data.repos)
    ? data.repos.filter((value): value is string => typeof value === "string")
    : [];
  return { rows: data.pull_requests.map(parsePullRequestRow).filter(present), repos };
}
const SCORE_DIMENSION_KEYS = [
  "correctness",
  "security_contracts",
  "spec_alignment",
  "verification_hygiene",
] as const;
/** Track 1 projects `dimensions` as JSON text on the detail head, but tolerate an already-parsed object. */
function parseScoreDimensions(raw: unknown): PullRequestScoreDimensions | null {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;
  const dimensions: PullRequestScoreDimensions = {};
  for (const key of SCORE_DIMENSION_KEYS) {
    const entry = value[key];
    if (!isRecord(entry)) continue;
    const score = entry.score === null ? null : finiteCount(entry.score);
    if (score === null && entry.score !== null) continue;
    if (score !== null && (score < 0 || score > 100)) continue;
    const rawWeight = finiteCount(entry.weight);
    const weight = rawWeight !== null && rawWeight >= 0 && rawWeight <= 100 ? rawWeight : null;
    const factors = Array.isArray(entry.factors)
      ? entry.factors.filter(
          (factor): factor is PullRequestScoreFactor => typeof factor === "string" || isRecord(factor),
        )
      : undefined;
    dimensions[key] = {
      score,
      ...(weight !== null ? { weight } : {}),
      ...(typeof entry.applicable === "boolean" ? { applicable: entry.applicable } : {}),
      ...(factors !== undefined && factors.length > 0 ? { factors } : {}),
    };
  }
  return Object.keys(dimensions).length > 0 ? dimensions : null;
}
function parseLatestReview(value: unknown): PullRequestLatestReview | null {
  if (!isRecord(value) || typeof value.reviewed_at !== "string" || typeof value.head_sha !== "string") {
    return null;
  }
  const score =
    typeof value.score === "number" &&
    Number.isFinite(value.score) &&
    value.score >= 0 &&
    value.score <= 100
      ? value.score
      : null;
  const confidencePct =
    typeof value.confidence_pct === "number" &&
    Number.isFinite(value.confidence_pct) &&
    value.confidence_pct >= 0 &&
    value.confidence_pct <= 100
      ? value.confidence_pct
      : null;
  const confidenceTier =
    typeof value.confidence_tier === "string" && value.confidence_tier.trim() !== ""
      ? value.confidence_tier.trim()
      : null;
  const calibrationStatus =
    typeof value.calibration_status === "string" && value.calibration_status.trim() !== ""
      ? value.calibration_status.trim()
      : null;
  const dimensions = parseScoreDimensions(value.dimensions);
  const round = positiveInteger(value.round);
  const caps = parseCaps(value.caps);
  const scoreVersion =
    typeof value.score_version === "string" && value.score_version.trim() !== ""
      ? value.score_version.trim()
      : null;
  return {
    verdict: typeof value.verdict === "string" ? value.verdict : "",
    model: typeof value.model === "string" ? value.model : "",
    provider: typeof value.provider === "string" ? value.provider : "",
    reviewed_at: value.reviewed_at,
    head_sha: value.head_sha,
    ...(score !== null ? { score } : {}),
    ...(confidencePct !== null ? { confidence_pct: confidencePct } : {}),
    ...(confidenceTier !== null ? { confidence_tier: confidenceTier } : {}),
    ...(calibrationStatus !== null ? { calibration_status: calibrationStatus } : {}),
    ...(dimensions !== null ? { dimensions } : {}),
    ...(round !== null ? { round } : {}),
    ...(caps !== null ? { caps } : {}),
    ...(scoreVersion !== null ? { score_version: scoreVersion } : {}),
  };
}
/**
 * The detail payload: the head row plus its record totals. The envelope is
 * strict — a missing row or a missing/non-finite tab count fails the whole
 * parse, because a silent zero would disable a tab's count. `must_fix` is the
 * exception: it is a head fact newer than the envelope, so a payload that
 * predates it is tolerated at zero (no danger dot) rather than turning the
 * whole face into an error, exactly as an absent `RecordPage.limit` is.
 */
export function parsePullRequestDetail(data: unknown): PullRequestDetail | null {
  if (!isRecord(data)) return null;
  const pull_request = parsePullRequestHead(data.pull_request);
  if (pull_request === null) return null;
  const counts = parsePullRequestCounts(data.counts);
  if (counts === null) return null;
  return { pull_request, counts, latest_review: parseLatestReview(data.latest_review) };
}
function finiteCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function parsePullRequestCounts(value: unknown): PullRequestCounts | null {
  if (!isRecord(value)) return null;
  const findings = finiteCount(value.findings);
  const reviews = finiteCount(value.reviews);
  const failures = finiteCount(value.failures);
  if (findings === null || reviews === null || failures === null) return null;
  const must_fix = value.must_fix === undefined ? 0 : finiteCount(value.must_fix);
  if (must_fix === null) return null;
  return { findings, reviews, failures, must_fix };
}
const RECORD_PARSERS = {
  findings: parsePullRequestFinding,
  reviews: parsePullRequestReview,
  failures: parsePullRequestFailure,
} satisfies { [K in RecordSection]: (value: unknown) => RecordPageItems[K] | null };
/**
 * One record page: `{ items, total, limit }` in, `{ items, total, dropped,
 * limit }` out. The envelope is strict (a missing `items` array or a
 * non-finite `total` fails the page), but every row is parsed per entry — one
 * drifted record is dropped, not the whole page — and the drop is REPORTED,
 * because the server's `total` still counts the row it could not render.
 */
export function parseRecordPage<S extends RecordSection>(
  section: S,
  data: unknown,
): RecordPage<RecordPageItems[S]> | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  const total = finiteCount(data.total);
  if (total === null) return null;
  const parse = RECORD_PARSERS[section] as (value: unknown) => RecordPageItems[S] | null;
  const items = data.items.map(parse).filter(present);
  const limit = finiteCount(data.limit);
  const page: RecordPage<RecordPageItems[S]> = {
    items,
    total,
    dropped: data.items.length - items.length,
    ...(limit === null || limit <= 0 ? {} : { limit }),
  };
  if (section === "failures" && Array.isArray(data.pending)) {
    page.pending = data.pending.map(parsePendingUnknownSettlement).filter(present);
  }
  return page;
}
export function scopedPullRequestsUrl(base: string, scope: ReadScope, repo?: string): string {
  const path = `${base}${scopePath(scope)}/pull-requests`;
  return repo ? `${path}?repo=${encodeURIComponent(repo)}` : path;
}
/**
 * The delivery-status read URL. Filters and paging are REQUEST parameters, so
 * the server narrows and pages BEFORE the response exists — the tab never
 * hides rows it already holds. An unset filter is simply absent from the query.
 * `includeFacets: false` adds `include_facets=0`, which skips the two facet
 * scans for a page whose repos/types the tab already cached.
 */
export function appDeliveriesUrl(
  base: string,
  appId: string,
  filters: DeliveryFilters,
  offset: number,
  includeFacets = true,
): string {
  const params = new URLSearchParams();
  if (filters.repo !== "") params.set("repo", filters.repo);
  if (filters.since !== "") params.set("since", filters.since);
  if (filters.type !== "") params.set("type", filters.type);
  if (offset > 0) params.set("offset", String(offset));
  // The first read carries the repo/type facets; later pages reuse them
  // instead of paying the server's two DISTINCT scans again.
  if (!includeFacets) params.set("include_facets", "0");
  const query = params.toString();
  const path = `${base}/api/apps/${encodeURIComponent(appId)}/deliveries`;
  return query === "" ? path : `${path}?${query}`;
}
/**
 * The delivery page payload: `{ deliveries: [...], total, repos, types }`.
 * The envelope is strict on `total` (a page without it cannot page), while the
 * rows parse per entry — a drifted row is dropped rather than failing the whole
 * table, and the pager still walks the server's total.
 */
export function parseDeliveryPage(data: unknown): DeliveryStatusPage | null {
  if (!isRecord(data) || !Array.isArray(data.deliveries)) return null;
  const total = finiteCount(data.total);
  if (total === null) return null;
  const names = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  return {
    rows: data.deliveries.map(parseDeliveryRow).filter(present),
    total,
    repos: names(data.repos),
    types: names(data.types),
  };
}
function parseDeliveryRow(value: unknown): DeliveryStatusRow | null {
  if (!isRecord(value)) return null;
  if (typeof value.outcome !== "string" || typeof value.created_at !== "string") return null;
  return {
    event_name: typeof value.event_name === "string" ? value.event_name : null,
    outcome: value.outcome,
    status_code: typeof value.status_code === "number" ? value.status_code : null,
    repository_full_name: typeof value.repository_full_name === "string" ? value.repository_full_name : null,
    reason: typeof value.reason === "string" ? value.reason : null,
    created_at: value.created_at,
  };
}
/**
 * The detail read URL, built from the ROW's owner/repo/number — never the
 * number alone. owner/repo are passed through `encodeURIComponent` so a
 * value carrying a segment boundary (`/`, `?`, `#`) cannot escape the
 * pull-requests path family, and {@link pullRequestRefOf} rejects `.`/`..`
 * segments before this builder runs, so a dot-segment can only reach the
 * API by normalising into a same-family 404 — never another route. The
 * `number` segment is validated decimal digits at the parse site.
 *
 * The record sections hang off this SAME address ({@link scopedPullRequestRecordsUrl}),
 * so the detail and its pages can never name different PRs.
 */
export function scopedPullRequestDetailUrl(
  base: string,
  scope: ReadScope,
  ref: PullRequestRef,
): string {
  return `${base}${scopePath(scope)}/pull-requests/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/${ref.number}`;
}
export function scopedPullRequestFeedbackUrl(
  base: string,
  scope: ReadScope,
  ref: PullRequestRef,
): string {
  return `${scopedPullRequestDetailUrl(base, scope, ref)}/feedback`;
}
export function scopedFindingFeedbackUrl(base: string, reviewFindingId: string): string {
  return `${base}/api/findings/${encodeURIComponent(reviewFindingId)}/feedback`;
}
export function scopedFeedbackCandidatesUrl(base: string, scope: ReadScope, limit?: number): string {
  const path = `${base}${scopePath(scope)}/feedback/candidates`;
  return limit === undefined ? path : `${path}?limit=${encodeURIComponent(String(limit))}`;
}
export function scopedFeedbackPromoteUrl(base: string): string {
  return `${base}/api/feedback/promote`;
}
/**
 * The findings filter's catch-all choice: the rows whose `mergeClass` is
 * outside the merge-class vocabulary. It maps to the record route's
 * `unclassified` flag, never to a `severity` spelling — the route admits only
 * the vocabulary there, and a fifth spelling would be a rejected filter.
 */
export const CATCH_ALL_SEVERITY = "other";
/**
 * One record section's page URL. `offset`/`limit` ride every request — the
 * server's bounds are the contract — and `severity` only when the findings
 * filter is set; the query is encoded, so a free-form value cannot break out
 * of it.
 */
export function scopedPullRequestRecordsUrl(
  base: string,
  scope: ReadScope,
  ref: PullRequestRef,
  section: RecordSection,
  page: { offset: number; limit: number; severity?: string },
): string {
  const params = new URLSearchParams({ offset: String(page.offset), limit: String(page.limit) });
  if (page.severity === CATCH_ALL_SEVERITY) params.set("unclassified", "1");
  else if (page.severity !== undefined && page.severity !== "") params.set("severity", page.severity);
  return `${scopedPullRequestDetailUrl(base, scope, ref)}/${section}?${params.toString()}`;
}
/**
 * The PR's own repository on GitHub, built from the ROW's owner/repo. Each
 * segment is passed through `encodeURIComponent`, so a hostile segment stays
 * inside the URL path — it cannot rewrite the host, the query or the fragment.
 */
export function githubRepoUrl(owner: string, repo: string): string {
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}
/** The PR on GitHub: the same repository address plus its `/pull/<number>`. */
export function githubPullRequestUrl(owner: string, repo: string, number: number): string {
  return `${githubRepoUrl(owner, repo)}/pull/${encodeURIComponent(String(number))}`;
}
/** One commit of the PR's head on GitHub: the repository address plus `/commit/<sha>`. */
export function githubCommitUrl(owner: string, repo: string, sha: string): string {
  return `${githubRepoUrl(owner, repo)}/commit/${encodeURIComponent(sha)}`;
}
/**
 * The PR state pill's copy + tone, derived once for the list and the
 * detail face. The state vocabulary is the API contract's closed set; the
 * face itself belongs to `StatusBadge` in `@design-system`.
 */
export function pullRequestStatePill(
  locale: Locale,
  state: PullRequestState,
): { label: string; tone: "accent" | "success" | "neutral" } {
  if (state === "merged") return { label: t(locale, "pullRequests.state.merged"), tone: "success" };
  if (state === "closed") return { label: t(locale, "pullRequests.state.closed"), tone: "neutral" };
  return { label: t(locale, "pullRequests.state.open"), tone: "accent" };
}
/**
 * The App detail page's faces: 应用设置 (the App's own configuration, the
 * default), 投递状态 (the bot's webhook deliveries, filtered and paged) and
 * 已安装. The chain is the installed face's subject, so 机器人 is not a tab
 * here; the data faces — 洞察 and
 * Pull requests — belong to the repository detail, so they are not values a
 * URL can open here.
 */
export type AppDetailTab = "settings" | "delivery" | "installations";
/**
 * URL-derived detail state: the App detail's active tab. `window`/`repo`/`pr`
 * are the repository detail's data-tab state, carried by the shared
 * {@link AppDetailSearch} shape until that surface owns them.
 */
export type AppDetailSearch = {
  tab: AppDetailTab;
  window: InsightsWindow;
  repo: string;
  pr: string;
  section?: InsightsSection;
};
/**
 * The `from` wayfinding param: the list the App was opened from picks the
 * face. It rides beside the shared `AppDetailSearch` state because
 * `parseAppDetailSearch` owns only the tab grammar.
 */
export type AppDetailFrom = "installed" | "created";
/** The two App detail faces: a mount this workspace installed, or the owner's creation. */
export type AppDetailFace = "installed" | "creator";
/** Only the two valid `from` values win; anything else reads as absent. */
export function parseAppDetailFrom(search: string): AppDetailFrom | null {
  const from = new URLSearchParams(search).get("from");
  return from === "installed" || from === "created" ? from : null;
}
/**
 * Face selection. The served relation is the authority: an installed-only App
 * is a mount and a created-only App is its owner's creation, whatever the URL
 * says. `from` only picks between faces when BOTH relations hold, and without
 * it that case opens as the owner's creation (the creator face is the default).
 */
export function appDetailFace(relation: ViewerRelation, from: AppDetailFrom | null): AppDetailFace {
  if (relation === "both" && from !== null) return from === "installed" ? "installed" : "creator";
  return relation === "installed" ? "installed" : "creator";
}
/**
 * The `pr` param string → a detail address, or null when the param is absent
 * or malformed (the tab then renders the list). This function IS the `pr`
 * grammar — `parseAppDetailSearch` accepts exactly what it resolves, so the
 * URL state can never carry an address the detail read refuses. `.`/`..`
 * segments are rejected outright — encoding cannot neutralise a dot-segment
 * (`encodeURIComponent("..")` is `".."`), so the boundary has to be here —
 * and exactly three segments are accepted, so a longer path is not silently
 * read as its first three.
 */
export function pullRequestRefOf(pr: string): PullRequestRef | null {
  const parts = pr.split("/");
  if (parts.length !== 3) return null;
  const [owner, repo, number] = parts;
  if (owner === undefined || repo === undefined || number === undefined) return null;
  if (!/^\d+$/.test(number) || owner === "" || repo === "") return null;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;
  return { owner, repo, number: Number(number) };
}
/**
 * The search string as the App detail states it — the ONE derivation shared by
 * the mount initializer and the popstate re-sync (the spa-url-state-resync
 * contract). The bare path IS the 应用设置 tab; `?tab=delivery` and
 * `?tab=installations` are the other addresses this page opens, and any other
 * value (including the retired `bots` and data-tab spellings) resolves to the
 * default. `pr` rides verbatim only when
 * `pullRequestRefOf` resolves it — the same predicate the detail face reads —
 * so the address bar never advertises an open detail that can never open.
 */
export function parseAppDetailSearch(search: string): AppDetailSearch {
  const insights = parseInsightsSearch(search);
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const rawTab = params.get("tab");
  const tab: AppDetailTab =
    rawTab === "installations" || rawTab === "delivery" ? rawTab : "settings";
  const window = (INSIGHTS_WINDOWS as readonly string[]).includes(insights.window)
    ? (insights.window as InsightsWindow)
    : "30";
  const rawPr = params.get("pr");
  const pr = rawPr !== null && pullRequestRefOf(rawPr) !== null ? rawPr : "";
  return { tab, window, repo: insights.repo, pr, section: parseInsightsSection(search) };
}
/**
 * The query string for a detail state — the inverse of
 * {@link parseAppDetailSearch}: the tab param on every non-default tab (the
 * bare path IS 应用设置), the window param only off the 30 default, the repo
 * param only when set, the pr param only when a detail is open. Loop-free by
 * construction: consumers write it with replaceState only.
 */
export function appDetailSearchQuery(search: AppDetailSearch): string {
  const params = new URLSearchParams();
  if (search.tab !== "settings") params.set("tab", search.tab);
  if (search.window !== "30") params.set("window", search.window);
  if (search.repo !== "") params.set("repo", search.repo);
  if (search.pr !== "") params.set("pr", search.pr);
  if (search.section !== undefined && search.section !== "trends") params.set("section", search.section);
  const query = params.toString();
  return query === "" ? "" : `?${query}`;
}
/**
 * The repository detail's tabs, one vocabulary for BOTH detail variants
 * (`…/repos/<uuid>` and `…/repos/all`). Kept apart from
 * {@link AppDetailTab}: the App detail's two faces are a different page.
 * The `connection` tab (仓库配置) renders only on the individual target — the
 * 所有仓库 row has no App binding or target to detach — but stays in this
 * shared vocabulary so `?tab=connection` parses on both instead of
 * redirecting. `pull-requests` is the bare-path default, so it has no `tab`
 * param of its own.
 */
export type TargetDetailTab = "pull-requests" | "insights" | "settings" | "connection";
/**
 * The search string as the repository detail states it: a `tab` value outside
 * the vocabulary (or its absence) is the 拉取请求 default. The inverse is
 * {@link targetDetailTabQuery}.
 */
export function parseTargetDetailTab(search: string): TargetDetailTab {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const tab = params.get("tab");
  return tab === "insights" || tab === "settings" || tab === "connection" ? tab : "pull-requests";
}
/** The query string for a detail tab — the bare path IS 拉取请求. */
export function targetDetailTabQuery(tab: TargetDetailTab): string {
  return tab === "pull-requests" ? "" : `?tab=${tab}`;
}
function isWorkspaceRole(value: unknown): value is WorkspaceRole {
  return value === "owner" || value === "admin" || value === "member";
}
function parseWorkspaceSummary(data: unknown): WorkspaceSummary | null {
  if (!isRecord(data) || !isRecord(data.plan)) return null;
  const { plan } = data;
  if (typeof plan.id !== "string" || typeof plan.name !== "string") return null;
  if (
    (data.memberLimit !== null && typeof data.memberLimit !== "number") ||
    typeof data.reviewAttemptsThisMonth !== "number"
  ) {
    return null;
  }
  if (typeof data.pendingInvites !== "number") return null;
  return {
    plan: { id: plan.id, name: plan.name },
    memberLimit: data.memberLimit,
    reviewAttemptsThisMonth: data.reviewAttemptsThisMonth,
    pendingInvites: data.pendingInvites,
  };
}
/**
 * `GET /:ref/api/members` — the caller's own workspace role plus the member
 * list. A drifted row (unknown role) fails the parse instead of rendering a
 * role the server never grants.
 */
export function parseMembers(data: unknown): MembersPayload | null {
  if (!isRecord(data) || !isRecord(data.viewer) || !Array.isArray(data.members)) return null;
  const viewerRole = data.viewer.role;
  if (!isWorkspaceRole(viewerRole)) return null;
  const workspace = parseWorkspaceSummary(data.workspace);
  if (!workspace) return null;
  const members: MemberRow[] = [];
  for (const row of data.members) {
    if (!isRecord(row)) return null;
    if (typeof row.id !== "string" || typeof row.github_login !== "string" || typeof row.created_at !== "string") {
      return null;
    }
    if (!isWorkspaceRole(row.role)) return null;
    members.push({
      id: row.id,
      github_login: row.github_login,
      role: row.role,
      created_at: row.created_at,
    });
  }
  return { viewer: { role: viewerRole }, workspace, members };
}
/**
 * `GET /:ref/api/members/invites` — the live pending invites. An invite role is
 * `admin` or `member` only (`owner` is never invitable, migration 0028).
 */
export function parseInvites(data: unknown): InviteRow[] | null {
  if (!isRecord(data) || !Array.isArray(data.invites)) return null;
  const invites: InviteRow[] = [];
  for (const row of data.invites) {
    if (!isRecord(row)) return null;
    if (
      typeof row.id !== "string" ||
      typeof row.github_login !== "string" ||
      typeof row.created_at !== "string" ||
      typeof row.expires_at !== "string"
    ) {
      return null;
    }
    if (row.role !== "admin" && row.role !== "member") return null;
    invites.push({
      id: row.id,
      github_login: row.github_login,
      role: row.role,
      created_at: row.created_at,
      expires_at: row.expires_at,
    });
  }
  return invites;
}
/**
 * One active support grant — the members' undismissable notice row
 * (`GET /:ref/api/support/grants`): who, why, and until when. Nothing here is
 * actionable by the tenant: the server has no route that ends or edits a grant.
 */
export type SupportGrantRow = {
  operator_login: string;
  reason: string;
  expires_at: string;
};
/** `GET /:ref/api/support/grants` — the workspace's live grants. */
export function parseSupportGrants(data: unknown): SupportGrantRow[] | null {
  if (!isRecord(data) || !Array.isArray(data.grants)) return null;
  const grants: SupportGrantRow[] = [];
  for (const row of data.grants) {
    if (!isRecord(row)) return null;
    if (
      typeof row.operator_login !== "string" ||
      typeof row.reason !== "string" ||
      typeof row.expires_at !== "string"
    ) {
      return null;
    }
    grants.push({
      operator_login: row.operator_login,
      reason: row.reason,
      expires_at: row.expires_at,
    });
  }
  return grants;
}
/**
 * The granted operator's read-only view (`GET /:ref/api/support/workspace`) —
 * exactly the AC2 field set: the workspace's four identity fields, members as
 * login + role, and the active grants. A drifted payload fails the parse rather
 * than rendering a field the server never grants.
 */
export type SupportWorkspaceView = {
  workspace: { id: string; name: string; slug: string; created_at: string };
  members: Array<{ github_login: string; role: WorkspaceRole }>;
  grants: SupportGrantRow[];
};
export function parseSupportView(data: unknown): SupportWorkspaceView | null {
  if (!isRecord(data) || !isRecord(data.workspace) || !Array.isArray(data.members)) return null;
  const workspace = data.workspace;
  if (
    typeof workspace.id !== "string" ||
    typeof workspace.name !== "string" ||
    typeof workspace.slug !== "string" ||
    typeof workspace.created_at !== "string"
  ) {
    return null;
  }
  const members: SupportWorkspaceView["members"] = [];
  for (const row of data.members) {
    if (!isRecord(row) || typeof row.github_login !== "string" || !isWorkspaceRole(row.role)) return null;
    members.push({ github_login: row.github_login, role: row.role });
  }
  const grants = parseSupportGrants({ grants: data.grants });
  if (grants === null) return null;
  return {
    workspace: {
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      created_at: workspace.created_at,
    },
    members,
    grants,
  };
}
export function parseApps(data: unknown): AppsPayload | null {
  if (!isRecord(data) || !isRecord(data.viewer) || !Array.isArray(data.apps)) return null;
  const login = data.viewer.login;
  const role = data.viewer.role;
  if (typeof login !== "string" || !isWorkspaceRole(role)) return null;
  if (data.rp_per_credit !== undefined && !isStoredRpPerCredit(data.rp_per_credit)) return null;
  if (data.month_plan_rp !== undefined && data.month_plan_rp !== null && !isStoredRpCeiling(data.month_plan_rp)) {
    return null;
  }
  if (data.quota_error !== undefined && typeof data.quota_error !== "boolean") return null;
  // An explicit `null` is the accepted "no resolved default" value; an absent
  // or malformed block is a payload this face cannot read.
  const defaultApp = parseDefaultApp(data.default_app);
  if (defaultApp === undefined) return null;
  if (!Array.isArray(data.available_apps) || !data.available_apps.every(isAvailableAppCard)) return null;
  if (data.month_plan_rp === undefined && data.quota_error !== true) return null;
  for (const app of data.apps) {
    if (!isRecord(app)) return null;
    if (app.chain !== undefined && (!Array.isArray(app.chain) || !app.chain.every(isAppChainEntry))) {
      return null;
    }
    if (app.scope !== undefined && app.scope !== "owned" && app.scope !== "shared") return null;
    if (app.month !== undefined && app.month !== null && !isAppsRowMonth(app.month)) return null;
    if (app.installations !== undefined && !isInstallationRowList(app.installations)) return null;
  }
  return {
    ...(data as AppsPayload),
    default_app: defaultApp,
    shared_bots: parseSharedBots(data.shared_bots),
    available_apps: data.available_apps,
  };
}
/** One repository target row of `GET /:ref/api/targets` (product spec J1). */
export type TargetListRow = {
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
/** The add-repository dialog's application option (derived from `GET /api/apps`). */
export type RepositoryAppOption = {
  app_id: number;
  bot_id: string;
  name: string;
  slug: string | null;
  avatar_url: string | null;
  description: string | null;
  owner_workspace_name: string | null;
  owned: boolean;
  is_platform: boolean;
  installation: AppInstallation;
  connect_available?: boolean;
  account_logins: string[];
};
/**
 * Parses `GET /api/apps` for the add-repository dialog: validates
 * `available_apps` with the same strict `AvailableAppCard` guard the Apps page
 * uses, parses `default_app` (failing closed on a present-but-unreadable
 * block), and merges installation `account_login` context from `apps[]` by
 * `bot_id` / `github_app_id`.
 */
export function parseRepositoryApps(data: unknown): {
  apps: RepositoryAppOption[];
  defaultApp: ResolvedDefaultAppPayload | null;
} | null {
  if (!isRecord(data)) return null;
  const parsedDefault = "default_app" in data ? parseDefaultApp(data.default_app) : null;
  if (parsedDefault === undefined) return null;
  if (!Array.isArray(data.available_apps) || !data.available_apps.every(isAvailableAppCard)) {
    return null;
  }
  const loginsByBotId = new Map<string, string[]>();
  const loginsByAppId = new Map<number, string[]>();
  if (Array.isArray(data.apps)) {
    for (const raw of data.apps) {
      if (!isRecord(raw) || !Array.isArray(raw.installations)) continue;
      const seen = new Set<string>();
      for (const inst of raw.installations) {
        if (isRecord(inst) && typeof inst.account_login === "string" && inst.account_login.length > 0) {
          seen.add(inst.account_login);
        }
      }
      if (seen.size === 0) continue;
      const logins = [...seen];
      if (typeof raw.bot_id === "string" && raw.bot_id.length > 0) loginsByBotId.set(raw.bot_id, logins);
      if (typeof raw.github_app_id === "number") loginsByAppId.set(raw.github_app_id, logins);
    }
  }
  const apps: RepositoryAppOption[] = data.available_apps.map((card) => {
    const slug = card.slug !== null && card.slug !== "" ? card.slug : null;
    return {
      app_id: card.github_app_id,
      bot_id: card.id,
      name: card.name !== "" ? card.name : (slug ?? String(card.github_app_id)),
      slug,
      avatar_url: card.avatar_url,
      description: card.description,
      owner_workspace_name: card.owner_workspace_name,
      owned: card.owned,
      is_platform: card.is_platform,
      installation: card.installation,
      ...(card.connect_available === undefined ? {} : { connect_available: card.connect_available }),
      account_logins: loginsByBotId.get(card.id) ?? loginsByAppId.get(card.github_app_id) ?? [],
    };
  });
  return { apps, defaultApp: parsedDefault };
}
/**
 * The resolved default App and the platform App beside it — the one
 * `default_app` block both Apps routes answer. `platform_app` is NULL exactly
 * when no platform App is resolvable for this deployment; `installed` means
 * the workspace can use it.
 */
export type ResolvedDefaultAppPayload = {
  bot_id: string | null;
  github_app_id: number | null;
  official_workspace?: boolean;
  platform_app: { id: string; github_app_id: number; name: string; slug: string | null; installed: boolean } | null;
};
/**
 * The `default_app` block, all-or-nothing like every other payload field:
 * `null` is the accepted "nothing resolved" value, `undefined` means the value
 * is present but unreadable. One parser for the read payload and the write's
 * re-resolved answer.
 */
export function parseDefaultApp(value: unknown): ResolvedDefaultAppPayload | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  if (value.bot_id !== null && typeof value.bot_id !== "string") return undefined;
  if (value.github_app_id !== null && typeof value.github_app_id !== "number") return undefined;
  if (value.official_workspace !== undefined && typeof value.official_workspace !== "boolean") return undefined;
  const officialField = value.official_workspace === undefined ? {} : { official_workspace: value.official_workspace };
  const platform = value.platform_app;
  if (platform === null) {
    return { bot_id: value.bot_id, github_app_id: value.github_app_id, ...officialField, platform_app: null };
  }
  if (!isRecord(platform)) return undefined;
  if (typeof platform.id !== "string" || platform.id.length === 0 ||
      !isPositiveSafeInteger(platform.github_app_id) || typeof platform.name !== "string") return undefined;
  if (platform.slug !== null && typeof platform.slug !== "string") return undefined;
  if (typeof platform.installed !== "boolean") return undefined;
  return {
    bot_id: value.bot_id,
    github_app_id: value.github_app_id,
    ...officialField,
    platform_app: { id: platform.id, github_app_id: platform.github_app_id, name: platform.name,
      slug: platform.slug, installed: platform.installed },
  };
}
/** One repository an installation grants — the dialog's multi-select option. */
export type InstallationRepositoryOption = { repo_id: number; owner: string; name: string };
/**
 * The most repositories one add can carry. Mirrors the server's
 * `APP_USER_STATE_MAX_REPOS`: the one signed authorization takes 1–25 unique
 * pairs, so the dialog never builds a request the server must refuse.
 */
export const ADD_REPOSITORY_LIMIT = 25;

/**
 * One option of the installation-repositories walk: the repository, whether
 * THIS workspace already has a live target for it (the dialog's "added" lock),
 * and whether the workspace already added it. Rows this workspace has not added
 * are selectable and start the GitHub authorization on submit; the already-added
 * ones are created directly.
 */
export type InstallationRepository = InstallationRepositoryOption & {
  claimed: boolean;
  claim_state: "claimed" | "unclaimed";
};
function parseTargetListRow(value: unknown): TargetListRow | null {
  if (!isRecord(value)) return null;
  const { target_id, bot_id, app_name } = value;
  if (typeof target_id !== "string" || typeof bot_id !== "string" || typeof app_name !== "string") return null;
  const repoId = value.repo_id;
  const repoOwner = value.repo_owner;
  const repoName = value.repo_name;
  if (repoId !== null && typeof repoId !== "number") return null;
  if (repoOwner !== null && typeof repoOwner !== "string") return null;
  if (repoName !== null && typeof repoName !== "string") return null;
  const reviewed = value.last_reviewed_at;
  if (reviewed !== null && typeof reviewed !== "string") return null;
  if (typeof value.review_enabled !== "number") return null;
  if (typeof value.follow_workspace_defaults !== "number") return null;
  if (typeof value.reviews_total !== "number" || typeof value.reviews_7d !== "number") return null;
  if (typeof value.blocked !== "boolean") return null;
  if (value.blocked_reason !== null && !isBlockedReason(value.blocked_reason)) return null;
  if (value.blocked !== (value.blocked_reason !== null)) return null;
  return {
    target_id,
    repo_id: repoId,
    repo_owner: repoOwner,
    repo_name: repoName,
    bot_id,
    app_name,
    review_enabled: value.review_enabled,
    follow_workspace_defaults: value.follow_workspace_defaults,
    last_reviewed_at: reviewed,
    reviews_total: value.reviews_total,
    reviews_7d: value.reviews_7d,
    blocked: value.blocked,
    blocked_reason: value.blocked_reason,
  };
}
/**
 * The repository list, all-or-nothing: a row the page cannot read would render
 * a repository with no identity or no status, so one bad row is no list (the
 * `parseSharedBots` rule). A payload without a `targets` array is not this face.
 */
export function parseTargets(data: unknown): TargetListRow[] | null {
  if (!isRecord(data) || !Array.isArray(data.targets)) return null;
  const rows: TargetListRow[] = [];
  for (const value of data.targets) {
    const row = parseTargetListRow(value);
    if (row === null) return null;
    rows.push(row);
  }
  return rows;
}
/**
 * Human `owner/repo` label for one target from an already-read payload (the
 * target list or the target detail), derived defensively field by field so a
 * partial or legacy row never throws. Never calls the network.
 */
export function targetRepoLabelOf(data: unknown, targetId: string): string | null {
  if (!isRecord(data)) return null;
  const rows: unknown[] = Array.isArray(data.targets)
    ? data.targets.filter((row) => isRecord(row) && row.target_id === targetId)
    : [];
  if (isRecord(data.target) && data.target.target_id === targetId) rows.push(data.target);
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const { repo_owner: owner, repo_name: name } = row;
    if (typeof owner === "string" && owner.trim() !== "" && typeof name === "string" && name.trim() !== "") {
      return `${owner}/${name}`;
    }
  }
  return null;
}

/**
 * Human bot display name for `botId` from an already-read bot list or bot
 * settings payload; null when no readable name is present.
 */
export function botNameLabelOf(data: unknown, botId: string): string | null {
  if (!isRecord(data)) return null;
  const rows: unknown[] = Array.isArray(data.bots)
    ? data.bots.filter((row) => isRecord(row) && row.id === botId)
    : [];
  if (isRecord(data.app)) rows.push(data.app);
  for (const row of rows) {
    if (!isRecord(row) || row.id !== botId) continue;
    if (typeof row.name === "string" && row.name.trim() !== "") return row.name;
    if (typeof row.github_name === "string" && row.github_name.trim() !== "") return row.github_name;
  }
  return null;
}
/**
 * The installation-repositories face. `degraded` says some installation failed
 * while the rest answered, so the dialog can offer what it has and say so.
 * `claimed` is the bot-wide duplicate predicate the insert will apply: a
 * repository this workspace already added, or one another workspace's live
 * target holds. A row without it would be offered as selectable and could only
 * fail.
 */
export function parseInstallationRepositories(
  data: unknown,
): { repositories: InstallationRepository[]; degraded: boolean } | null {
  if (!isRecord(data) || !Array.isArray(data.repositories)) return null;
  const repositories: InstallationRepository[] = [];
  for (const value of data.repositories) {
    if (!isRecord(value)) return null;
    const { repo_id, owner, name, claimed, claim_state } = value;
    if (typeof repo_id !== "number" || typeof owner !== "string" || typeof name !== "string") return null;
    if (typeof claimed !== "boolean") return null;
    if (claim_state !== "claimed" && claim_state !== "unclaimed") return null;
    repositories.push({ repo_id, owner, name, claimed, claim_state });
  }
  return { repositories, degraded: data.degraded === true };
}
/** One row `POST /api/targets` reports under `created` — a written target. */
export type CreatedTarget = { target_id: string; repo_id: number; repo_owner: string; repo_name: string };

/**
 * The add flow's authorization handoff: the GitHub App-user authorize URL and
 * the repository ids the whole batch will be authorized for. The server writes
 * nothing when it answers this; the dialog navigates and the App-user callback
 * creates the repositories.
 */
export type RepositoryAuthorization = { authorizeUrl: string; repoIds: number[] };

/**
 * The one URL the dialog may navigate to from a server answer. The response
 * must belong to THIS workspace's dashboard base — a payload minted for another
 * workspace (or a foreign URL) is refused rather than followed — and the target
 * must be GitHub's own App-user authorization endpoint with a signed state.
 */
export function authorizationRedirectHref(base: string, authorizeUrl: string): string | null {
  if (!/^\/dashboard\/[^/]+$/.test(base)) return null;
  try {
    const url = new URL(authorizeUrl);
    if (url.origin !== "https://github.com" || url.pathname !== "/login/oauth/authorize") return null;
    if ((url.searchParams.get("state") ?? "") === "") return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * `POST /api/targets` body. `duplicates` is the partial outcome the dialog
 * reports: the rows in `created` are written, the listed repositories are not.
 * `authorization` is the not-yet-added-batch handoff (zero writes): the dialog
 * validates its URL and navigates to GitHub.
 *
 * A refusal arrives in one of two shapes and both must survive parsing, or the
 * dialog loses the cause and can only say "could not save":
 * - a bare `error` token — the early plan/platform rules, answered before the
 *   create loop, with no `created` list at all;
 * - a keyed body — the shared-bot capability refusal — also without `created`.
 * `refusal` reports that shape, and only that shape: a body carrying a `created`
 * list is an outcome (the route's partial answers carry `error` beside it), so
 * the caller can never read a refusal as an empty successful creation. Any
 * other body stays unreadable, so a malformed answer is never mistaken for a
 * refusal the dialog can name.
 */
export function parseTargetCreate(body: string): {
  created: CreatedTarget[];
  duplicates: InstallationRepositoryOption[];
  refused: InstallationRepositoryOption[];
  /** Repo ids the admission gate named (`target_repo_unclaimed`'s `repo_ids`). */
  unclaimedRepoIds: number[];
  /** The not-yet-added-batch authorization handoff, or `null` for an ordinary answer. */
  authorization: RepositoryAuthorization | null;
  error: string | null;
  refusal: boolean;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.authorization_required !== undefined) {
    if (typeof parsed.authorization_required !== "boolean") return null;
    if (parsed.authorization_required) {
      const { authorize_url, repo_ids } = parsed;
      if (typeof authorize_url !== "string" || authorize_url === "") return null;
      if (!Array.isArray(repo_ids) || !repo_ids.every((value) => typeof value === "number")) return null;
      return {
        created: [],
        duplicates: [],
        refused: [],
        unclaimedRepoIds: [],
        authorization: { authorizeUrl: authorize_url, repoIds: repo_ids as number[] },
        error: null,
        refusal: false,
      };
    }
  }
  const refusal = typeof parsed.error === "string" || typeof parsed.key === "string";
  const written = Array.isArray(parsed.created) ? parsed.created : refusal ? [] : null;
  if (written === null) return null;
  const created: CreatedTarget[] = [];
  for (const value of written) {
    if (!isRecord(value)) continue;
    const { target_id, repo_id, repo_owner, repo_name } = value;
    if (
      typeof target_id !== "string" ||
      typeof repo_id !== "number" ||
      typeof repo_owner !== "string" ||
      typeof repo_name !== "string"
    ) {
      continue;
    }
    created.push({ target_id, repo_id, repo_owner, repo_name });
  }
  const parseRows = (value: unknown): InstallationRepositoryOption[] => {
    const rows: InstallationRepositoryOption[] = [];
    if (!Array.isArray(value)) return rows;
    for (const entry of value) {
      if (!isRecord(entry)) continue;
      const { repo_id, owner, name } = entry;
      if (typeof repo_id !== "number" || typeof owner !== "string" || typeof name !== "string") continue;
      rows.push({ repo_id, owner, name });
    }
    return rows;
  };
  return {
    created,
    duplicates: parseRows(parsed.duplicates),
    refused: parseRows(parsed.refused),
    unclaimedRepoIds: Array.isArray(parsed.repo_ids)
      ? parsed.repo_ids.filter((value): value is number => typeof value === "number")
      : [],
    authorization: null,
    error: typeof parsed.error === "string" ? parsed.error : null,
    // Only a body with no `created` list is a refusal. A partial outcome uses
    // the same `error` field to name the rule that cut it short.
    refusal: refusal && !Array.isArray(parsed.created),
  };
}

/**
 * The admission gate's two refusal shapes, resolved to the dialog copy they
 * render: `target_repo_unclaimed` (a `404` carrying `repo_ids`, with or
 * without the partial `created` settlement) and `repository_not_installed` (a
 * `400` carrying the same `repo_ids` for repositories the App's installations
 * do not grant). Names come from the refused rows first, then the walked
 * repository list; unknown ids degrade to `#id`. Any other error is none of
 * this helper's shapes.
 */
export function targetCreateRefusal(
  parsed: {
    error: string | null;
    refused: InstallationRepositoryOption[];
    unclaimedRepoIds: number[];
  },
  nameOf: (repoId: number) => string | null,
): { key: "unclaimed" | "notInstalled"; names: string } | null {
  const key =
    parsed.error === "target_repo_unclaimed"
      ? "unclaimed"
      : parsed.error === "repository_not_installed"
        ? "notInstalled"
        : null;
  if (key === null) return null;
  const names = new Set<string>();
  if (key === "unclaimed") {
    // `refused` is the actual gate refusal plus the untouched tail (the
    // request stops at the first refusal): only the head was ever rejected,
    // so the notice names it alone and the tail stays selected for a retry.
    const head = parsed.refused[0];
    if (head) names.add(`${head.owner}/${head.name}`);
    for (const repoId of parsed.unclaimedRepoIds) names.add(nameOf(repoId) ?? `#${repoId}`);
  } else {
    for (const repoId of parsed.unclaimedRepoIds) names.add(nameOf(repoId) ?? `#${repoId}`);
  }
  return { key, names: [...names].join(", ") };
}

/**
 * `POST /api/workspaces` 201 body — the new workspace's ref plus the page the
 * creator lands on (that workspace's repository overview). The landing is
 * server-chosen: only the Worker knows the deployment's tenant read mode, and
 * `strict`'s sole-workspace resolver cannot name a workspace once a second one
 * exists.
 */
export function parseCreatedWorkspace(data: string): { id: string; homePath: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.id !== "string" || typeof parsed.homePath !== "string") {
    return null;
  }
  return { id: parsed.id, homePath: parsed.homePath };
}
function isConfiguredProviderList(value: unknown): value is ConfiguredProvider[] {
  return (
    Array.isArray(value) &&
    value.every((row) => {
      if (!isRecord(row)) return false;
      if (row.kind === "key") {
        return (
          typeof row.provider === "string" &&
          typeof row.key_id === "string" &&
          typeof row.last4 === "string" &&
          isNullableString(row.updated_at) &&
          isNullableString(row.verified_at) &&
          isKeyVerifiedStatus(row.verified_status)
        );
      }
      if (row.kind === "custom") {
        return (
          typeof row.provider_id === "string" &&
          typeof row.base_url === "string" &&
          typeof row.api === "string" &&
          isStringArray(row.model_ids)
        );
      }
      return false;
    })
  );
}
function isKeyVerifiedStatus(value: unknown): value is KeyVerifiedStatus {
  return value === null || value === "ok" || value === "reachable" || value === "failed";
}
function isProviderKeyRowList(value: unknown): value is ProviderKeyRow[] {
  return (
    Array.isArray(value) &&
    value.every(
      (row) =>
        isRecord(row) &&
        typeof row.provider === "string" &&
        typeof row.keyId === "string" &&
        typeof row.last4 === "string" &&
        isNullableString(row.updatedAt) &&
        isNullableString(row.verifiedAt) &&
        isKeyVerifiedStatus(row.verifiedStatus),
    )
  );
}
function isCatalogModelLimit(value: unknown): value is CatalogModelLimit {
  return (
    isRecord(value) &&
    typeof value.contextWindow === "number" &&
    Number.isInteger(value.contextWindow) &&
    value.contextWindow > 0 &&
    typeof value.maxTokens === "number" &&
    Number.isInteger(value.maxTokens) &&
    value.maxTokens > 0
  );
}
function isCatalogModelLimits(value: unknown): value is Record<string, CatalogModelLimit> {
  return isRecord(value) && Object.values(value).every(isCatalogModelLimit);
}
function isCatalogProtocolOptions(value: unknown): value is CatalogProtocolOption[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (option) =>
        isRecord(option) &&
        typeof option.api === "string" &&
        (option.base_url === null || typeof option.base_url === "string") &&
        isStringArray(option.models),
    )
  );
}
function isCatalogProviderList(value: unknown): value is CatalogProvider[] {
  return (
    Array.isArray(value) &&
    value.every(
      (row) =>
        isRecord(row) &&
        typeof row.id === "string" &&
        typeof row.label === "string" &&
        (row.tier === "builtin" || row.tier === "template") &&
        (row.eligibility === "builtin" ||
          row.eligibility === "template" ||
          row.eligibility === "unavailable") &&
        (row.display_group === "common" || row.display_group === "catalog") &&
        (row.base_url === null || typeof row.base_url === "string") &&
        (row.api === null || typeof row.api === "string") &&
        isCatalogModelLimits(row.model_limits) &&
        typeof row.verifiable === "boolean" &&
        typeof row.usage_probe === "boolean" &&
        (row.protocols === undefined || isCatalogProtocolOptions(row.protocols)) &&
        (row.catalog_only === undefined || typeof row.catalog_only === "boolean") &&
        isStringArray(row.models),
    )
  );
}
export type StaticProviderCatalog = {
  provider_catalog: Omit<CatalogProvider, "eligibility">[];
  model_limits_snapshot: string;
};
export function parseProviderCatalog(value: unknown): StaticProviderCatalog | null {
  if (!isRecord(value) || !Array.isArray(value.provider_catalog) ||
    typeof value.model_limits_snapshot !== "string" || value.model_limits_snapshot.length === 0) return null;
  const rows = value.provider_catalog.map((row: unknown) =>
    isRecord(row) ? { ...row, eligibility: row.tier } : row);
  return isCatalogProviderList(rows) ? value as StaticProviderCatalog : null;
}
function parseCatalogReference(data: Record<string, unknown>): boolean {
  if (typeof data.provider_catalog_version !== "string" || data.provider_catalog_version.length === 0 ||
    !isRecord(data.provider_eligibility) || !Object.values(data.provider_eligibility).every((value) =>
      value === "builtin" || value === "template" || value === "unavailable")) return false;
  return true;
}
/**
 * Which configuration form a selected Add Provider entry requires:
 * `key` = verifiable builtin (verify-first `/keys/verify`), `template` =
 * custom-provider materialization (`op=add-template-provider`), `console` =
 * console-only provider with no in-app verify path.
 */
export type ProviderFormKind = "key" | "template" | "console";
/** Resolves the Add Provider selection to its catalog entry (null = nothing picked / unknown id). */
export function selectedCatalogProvider(
  catalog: readonly CatalogProvider[],
  selectedId: string | null | undefined,
): CatalogProvider | null {
  if (typeof selectedId !== "string" || selectedId === "") return null;
  return catalog.find((provider) => provider.id === selectedId) ?? null;
}
/** The selected entry's configuration requirements — the form the add flow transitions to. */
export function providerFormKind(provider: CatalogProvider): ProviderFormKind {
  if (provider.catalog_only === true) return "console";
  if (provider.tier === "template") return "template";
  if (!provider.verifiable) return "console";
  return "key";
}
/** One allowance of the usage-probe snapshot (the usage route's fixed wire contract). */
export type UsageLimit = {
  id: string;
  kind: "window" | "balance";
  usedFraction?: number;
  remaining?: number;
  extraRemaining?: number;
  limit?: number;
  unit: "percent" | "requests" | "credits" | "usd" | "tokens";
  resetsAt?: number;
  shared?: boolean;
};
export type UsageSnapshot = {
  status: "ok" | "absent" | "unauthorized" | "error";
  fetchedAt: number;
  limits: UsageLimit[];
  reason?: string;
  absentCause?: "no-probe" | "reported-nothing";
};
const USAGE_STATUSES = ["ok", "absent", "unauthorized", "error"] as const;
const USAGE_LIMIT_KINDS = ["window", "balance"] as const;
const USAGE_UNITS = ["percent", "requests", "credits", "usd", "tokens"] as const;
function isUsageStatus(value: unknown): value is UsageSnapshot["status"] {
  return typeof value === "string" && (USAGE_STATUSES as readonly string[]).includes(value);
}
function isUsageLimitKind(value: unknown): value is UsageLimit["kind"] {
  return typeof value === "string" && (USAGE_LIMIT_KINDS as readonly string[]).includes(value);
}
function isUsageUnit(value: unknown): value is UsageLimit["unit"] {
  return typeof value === "string" && (USAGE_UNITS as readonly string[]).includes(value);
}
function isAbsentCause(value: unknown): value is NonNullable<UsageSnapshot["absentCause"]> {
  return value === "no-probe" || value === "reported-nothing";
}
function parseUsageLimit(raw: unknown): UsageLimit | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string") return null;
  if (!isUsageLimitKind(raw.kind)) return null;
  if (!isUsageUnit(raw.unit)) return null;
  const limit: UsageLimit = { id: raw.id, kind: raw.kind, unit: raw.unit };
  if (raw.usedFraction !== undefined) {
    if (typeof raw.usedFraction !== "number" || !Number.isFinite(raw.usedFraction)) return null;
    limit.usedFraction = raw.usedFraction;
  }
  if (raw.remaining !== undefined) {
    if (typeof raw.remaining !== "number" || !Number.isFinite(raw.remaining)) return null;
    limit.remaining = raw.remaining;
  }
  if (raw.extraRemaining !== undefined) {
    if (typeof raw.extraRemaining !== "number" || !Number.isFinite(raw.extraRemaining)) return null;
    limit.extraRemaining = raw.extraRemaining;
  }
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== "number" || !Number.isFinite(raw.limit)) return null;
    limit.limit = raw.limit;
  }
  if (raw.resetsAt !== undefined) {
    if (typeof raw.resetsAt !== "number" || !Number.isFinite(raw.resetsAt)) return null;
    limit.resetsAt = raw.resetsAt;
  }
  if (raw.shared !== undefined) {
    if (typeof raw.shared !== "boolean") return null;
    limit.shared = raw.shared;
  }
  return limit;
}
/** `POST /keys/usage`'s 200 body, validated field by field — unknown shapes → null. */
export function parseUsageSnapshot(raw: unknown): UsageSnapshot | null {
  if (!isRecord(raw)) return null;
  if (!isUsageStatus(raw.status)) return null;
  if (typeof raw.fetchedAt !== "number") return null;
  if (!Array.isArray(raw.limits)) return null;
  const limits: UsageLimit[] = [];
  for (const row of raw.limits) {
    const limit = parseUsageLimit(row);
    if (limit === null) return null;
    limits.push(limit);
  }
  const snapshot: UsageSnapshot = { status: raw.status, fetchedAt: raw.fetchedAt, limits };
  if (raw.reason !== undefined) {
    if (typeof raw.reason !== "string") return null;
    snapshot.reason = raw.reason;
  }
  if (raw.absentCause !== undefined) {
    if (!isAbsentCause(raw.absentCause)) return null;
    snapshot.absentCause = raw.absentCause;
  }
  return snapshot;
}
function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}
/**
 * RP rendered as Credits. The 1,000 fallback is the ADR-documented rate
 * (1 Credit = 1,000 RP) for when the operator profile is unreadable and the
 * payload carries no `rp_per_credit`.
 */
export function formatCredits(rp: number, rpPerCredit?: number): string {
  return `${(rp / (rpPerCredit ?? 1000)).toFixed(2)} Credits`;
}
export function parseSettings(data: unknown): SettingsPayload | null {
  if (!isRecord(data)) return null;
  if (!isViewerRelation(data.viewer_relation)) return null;
  if (data.rp_per_credit !== undefined && !isStoredRpPerCredit(data.rp_per_credit)) return null;
  if (!isRecord(data.app)) return null;
  if (typeof data.can_manage !== "boolean") return null;
  if (typeof data.can_edit_chain !== "boolean") return null;
  if (typeof data.workspace_id !== "string" || data.workspace_id.length === 0) return null;
  if (data.app.status !== null && typeof data.app.status !== "string") return null;
  if (!isNullableString(data.app.created_by)) return null;
  if (data.app.github_app_id !== null && typeof data.app.github_app_id !== "number") return null;
  if (typeof data.app.id !== "string") return null;
  if (!isNullableString(data.app.github_slug)) return null;
  if (typeof data.blocked !== "boolean") return null;
  if (data.blocked_reason !== null && !isBlockedReason(data.blocked_reason)) return null;
  if (data.blocked !== (data.blocked_reason !== null)) return null;
  if (data.targets_many !== undefined && typeof data.targets_many !== "boolean") return null;
  if (data.client_secret_configured !== undefined && typeof data.client_secret_configured !== "boolean") {
    return null;
  }
  if (data.client_secret_settable !== undefined && typeof data.client_secret_settable !== "boolean") {
    return null;
  }
  if (
    data.chain !== undefined &&
    (!Array.isArray(data.chain) || !data.chain.every(isAppChainEntry))
  ) {
    return null;
  }
  if (data.blocked) {
    if (
      data.app.github_metadata_synced_at !== undefined &&
      !isNullableString(data.app.github_metadata_synced_at)
    ) {
      return null;
    }
  }
  const hasTarget = data.target_id !== undefined;
  const blockedNullTarget = data.blocked && data.target_id === null;
  const blockedMany = blockedNullTarget && data.targets_many === true;
  const blockedInstall = blockedNullTarget && data.targets_many === false;
  if (blockedNullTarget && !blockedMany && !blockedInstall) return null;
  if (hasTarget && !blockedNullTarget && (typeof data.target_id !== "string" || data.target_id.length === 0)) {
    return null;
  }
  if (!blockedNullTarget && (data.app.review_enabled !== undefined) !== hasTarget) return null;
  if (!data.can_manage) {
    if (typeof data.app.created_at !== "string") return null;
    if (hasTarget && typeof data.app.review_enabled !== "boolean") return null;
    if (
      !isNullableString(data.app.github_name) ||
      !isNullableString(data.app.github_description) ||
      !isNullableString(data.app.github_html_url) ||
      !isNullableString(data.app.github_avatar_url)
    ) {
      return null;
    }
    if (!data.blocked && !isNullableString(data.app.github_metadata_synced_at)) return null;
    return data as SettingsPayload;
  }
  if (data.blocked) {
    if (!hasTarget) return null;
    if (
      !isNullableString(data.app.github_name) ||
      !isNullableString(data.app.github_description) ||
      !isNullableString(data.app.github_html_url) ||
      !isNullableString(data.app.github_avatar_url) ||
      !isNullableGithubVisibility(data.app.github_visibility)
    ) {
      return null;
    }
    if (!isBotScope(data.app.scope)) return null;
    if (blockedNullTarget) {
      if (data.app.review_enabled !== undefined) return null;
      if (data.installation !== null && !isBoundInstallation(data.installation)) return null;
      return data as SettingsPayload;
    }
    if (typeof data.app.review_enabled !== "boolean") return null;
    if (!isReviewTriggerMode(data.app.review_trigger_mode)) return null;
    if (data.app.review_level !== null && !isReviewLevel(data.app.review_level)) return null;
    if (!isReviewLevel(data.app.default_review_level)) return null;
    if (data.check_gate !== null && !isCheckGateSettings(data.check_gate)) return null;
    if (data.installation !== null && !isBoundInstallation(data.installation)) return null;
    return data as SettingsPayload;
  }
  if (typeof data.official_workspace !== "boolean") return null;
  if (typeof data.can_configure_bot !== "boolean") return null;
  if (data.app.sandbox_image_id !== undefined && typeof data.app.sandbox_image_id !== "string") return null;
  if (!isBotScope(data.app.scope)) return null;
  if (data.installation !== null && !isBoundInstallation(data.installation)) return null;
  if (!isInstallationRowList(data.installations)) return null;
  if (!isProviderKeyRowList(data.keys)) return null;
  if (!Array.isArray(data.model_role_ids) || !isStringArray(data.model_role_ids)) return null;
  if (!Array.isArray(data.custom_provider_api_ids) || !isStringArray(data.custom_provider_api_ids)) return null;
  if (!Array.isArray(data.model_chains)) return null;
  if (!isConfiguredProviderList(data.configured_providers)) return null;
  if (!parseCatalogReference(data)) return null;
  if (!isSandboxImageList(data.sandbox_images)) return null;
  if (!isNullableGithubVisibility(data.app.github_visibility)) return null;
  if (!hasTarget) return data as SettingsPayload;
  if (!isReviewTriggerMode(data.app.review_trigger_mode)) return null;
  if (data.app.review_level !== null && !isReviewLevel(data.app.review_level)) return null;
  if (!isReviewLevel(data.app.default_review_level)) return null;
  if (data.check_gate !== null && !isCheckGateSettings(data.check_gate)) return null;
  return data as SettingsPayload;
}
function isSandboxImageList(value: unknown): value is Array<{ id: string; enabled: boolean }> {
  return (
    Array.isArray(value) &&
    value.every((row) => isRecord(row) && typeof row.id === "string" && typeof row.enabled === "boolean")
  );
}
interface BreadcrumbEventGlobal {
  CustomEvent?: new (type: string, init?: { detail: unknown }) => unknown;
  dispatchEvent?: (event: unknown) => boolean;
}

/**
 * The bot page's payload: the bot-owned sections plus `can_manage`. Validated
 * field by field like {@link parseSettings} — a payload that cannot round-trip
 * fails the parse instead of rendering a control the server would refuse.
 */
export const BREADCRUMB_LABELS_EVENT = "mstar:breadcrumb-labels";

export function parseBotSettings(data: unknown): BotSettingsPayload | null {
  if (!isRecord(data)) return null;
  if (!isRecord(data.app)) return null;
  if (typeof data.can_manage !== "boolean") return null;
  if (typeof data.archived !== "boolean") return null;
  let quotaOverrides: BotQuotaOverride[] | undefined;
  if (data.quota_overrides !== undefined) {
    if (!Array.isArray(data.quota_overrides)) return null;
    quotaOverrides = [];
    for (const row of data.quota_overrides) {
      if (!isRecord(row) || typeof row.workspaceId !== "string" || !isStoredRpCeiling(row.monthlyRp)) return null;
      quotaOverrides.push({ workspaceId: row.workspaceId, monthlyRp: row.monthlyRp });
    }
  }
  const app = data.app;
  if ((app.github_app_id !== null && typeof app.github_app_id !== "number") || typeof app.id !== "string") return null;
  if (app.status !== null && typeof app.status !== "string") return null;
  if (!isBotScope(app.scope)) return null;
  if (typeof app.sandbox_image_id !== "string") return null;
  if (app.multiplier !== undefined && app.multiplier !== null && !isStoredBotMultiplier(app.multiplier)) return null;
  if (app.monthly_rp !== undefined && app.monthly_rp !== null && !isStoredRpCeiling(app.monthly_rp)) return null;
  if (data.rp_per_credit !== undefined && !isStoredRpPerCredit(data.rp_per_credit)) return null;
  if (
    !isNullableString(app.last_webhook_at) ||
    !isNullableString(app.github_name) ||
    !isNullableString(app.github_slug) ||
    !isNullableString(app.github_description) ||
    !isNullableString(app.github_html_url) ||
    !isNullableString(app.github_avatar_url) ||
    !isNullableString(app.github_metadata_synced_at)
  ) {
    return null;
  }
  if (!isInstallationRowList(data.installations)) return null;
  if (!isProviderKeyRowList(data.keys)) return null;
  if (data.model_chain !== null && typeof data.model_chain !== "string") return null;
  if (!isRecord(data.model_roles) || !Array.isArray(data.model_chains)) return null;
  if (!Array.isArray(data.custom_providers)) return null;
  if (!isConfiguredProviderList(data.configured_providers)) return null;
  if (!parseCatalogReference(data)) return null;
  if (!Array.isArray(data.model_role_ids) || !isStringArray(data.model_role_ids)) return null;
  if (!Array.isArray(data.custom_provider_api_ids) || !isStringArray(data.custom_provider_api_ids)) return null;
  if (!isSandboxImageList(data.sandbox_images)) return null;
  if (data.overview !== undefined && data.overview !== null && parseBotOverview(data.overview) === null) return null;
  if (data.owned !== undefined && typeof data.owned !== "boolean") return null;
  if (data.quota_error !== undefined && typeof data.quota_error !== "boolean") return null;
  if (data.client_secret_configured !== undefined && typeof data.client_secret_configured !== "boolean") {
    return null;
  }
  if (data.client_secret_settable !== undefined && typeof data.client_secret_settable !== "boolean") {
    return null;
  }
  if (
    data.client_secret_github_app_id !== undefined &&
    data.client_secret_github_app_id !== null &&
    (typeof data.client_secret_github_app_id !== "number" ||
      !Number.isSafeInteger(data.client_secret_github_app_id) ||
      data.client_secret_github_app_id <= 0)
  ) {
    return null;
  }
  const globalScope = globalThis as unknown as BreadcrumbEventGlobal & {
    document?: { defaultView?: BreadcrumbEventGlobal | null } | null;
  };
  const eventGlobal = globalScope.document?.defaultView ?? globalScope;
  if (typeof eventGlobal.dispatchEvent === "function" && typeof eventGlobal.CustomEvent === "function") {
    const rawLabel = (typeof app.name === "string" ? app.name : null) ?? app.github_name ?? app.github_slug;
    const botLabel = rawLabel?.trim() ?? "";
    if (app.id.trim() !== "" && botLabel !== "") {
      eventGlobal.dispatchEvent(
        new eventGlobal.CustomEvent(BREADCRUMB_LABELS_EVENT, {
          detail: { botId: app.id, botLabel },
        }),
      );
    }
  }
  return {
    ...(data as BotSettingsPayload),
    overview: data.overview == null ? undefined : parseBotOverview(data.overview) ?? undefined,
  };
}
function isPrVerdict(value: unknown): value is (typeof PR_VERDICTS)[number] {
  return (PR_VERDICTS as readonly string[]).includes(value as string);
}
function isCheckGateSettings(value: unknown): value is CheckGateSettings {
  return (
    isRecord(value) &&
    typeof value.min_score === "number" &&
    Number.isInteger(value.min_score) &&
    value.min_score >= 0 &&
    value.min_score <= 100 &&
    isStringArray(value.pass_verdicts) &&
    value.pass_verdicts.every(isPrVerdict)
  );
}
function isNullableGithubVisibility(value: unknown): value is GithubVisibility | null {
  return value === null || value === "public" || value === "private" || value === "unknown";
}
function isBoundInstallation(value: unknown): value is BoundInstallation {
  return (
    isRecord(value) &&
    typeof value.id === "number" &&
    Number.isSafeInteger(value.id) &&
    isNullableString(value.account_login) &&
    typeof value.removed === "boolean"
  );
}
export function parseModels(data: unknown): ModelsPayload | null {
  if (!isRecord(data) || !Array.isArray(data.groups)) return null;
  const groups: ModelOptionGroup[] = [];
  for (const group of data.groups) {
    if (!isRecord(group) || typeof group.provider !== "string") return null;
    if (group.source !== "verified" && group.source !== "probe" && group.source !== "custom") return null;
    if (!isStringArray(group.selectors)) return null;
    groups.push({ provider: group.provider, source: group.source, selectors: group.selectors });
  }
  return { groups };
}
/**
 * Whether a concurrency form must not submit: a degraded read's conservative
 * fallback is never a value anyone stored, and an empty draft cannot be a
 * repair. A typed value IS the repair, so the form stays usable.
 */
export function concurrencySubmitBlocked(degraded: boolean, draft: string | null): boolean {
  if (draft === null) return degraded;
  return draft.trim() === "";
}
/**
 * The card's credit block, all integer RP: the month's spend, the ceiling the
 * judging profile sets for this workspace's plan, the source split and the
 * profile label. `null` on the payload means `self-hosted` (no ceiling to
 * report, no card).
 */
export type ReviewUsageQuota = {
  usedRp: number;
  limitRp: number | null;
  sharedRp: number;
  byokRp: number;
  rpPerCredit: number;
  profileVersion: number;
  profileFrom: string;
  resetOn: string;
};
export type ReviewUsagePlan = { id: string; name: string };
export type ReviewUsageBreakdown = {
  sharedCreditsMicros: number;
  ownCreditsMicros: number;
};
/**
 * The Plan & Usage payload: the UTC month, the two published-review counts,
 * the shared-bot row's state, the live plan, the month's actual consumed
 * debits by source, and the legacy RP quota block. A drifted field fails the
 * parse instead of rendering an undefined number.
 */
export type ReviewUsage = {
  month: string;
  sharedReviews: number;
  ownReviews: number;
  sharedBot: "available" | "not-in-plan" | "not-designated";
  plan: ReviewUsagePlan;
  usageBreakdown: ReviewUsageBreakdown;
  quota: ReviewUsageQuota | null;
  review_estimates?: ReviewEstimates | null;
  shared_bot_eligibility?: SharedBotEligibility;
};
function parseReviewUsageQuota(value: unknown): ReviewUsageQuota | null {
  if (!isRecord(value)) return null;
  const { usedRp, limitRp, sharedRp, byokRp, rpPerCredit, profileVersion, profileFrom, resetOn } = value;
  if (
    typeof usedRp !== "number" ||
    typeof sharedRp !== "number" ||
    typeof byokRp !== "number" ||
    typeof rpPerCredit !== "number" ||
    typeof profileVersion !== "number" ||
    typeof profileFrom !== "string" ||
    typeof resetOn !== "string"
  ) {
    return null;
  }
  if (limitRp !== null && typeof limitRp !== "number") return null;
  return { usedRp, limitRp, sharedRp, byokRp, rpPerCredit, profileVersion, profileFrom, resetOn };
}
export function parseReviewUsage(data: unknown): ReviewUsage | null {
  if (!isRecord(data)) return null;
  const { month, sharedReviews, ownReviews, sharedBot, plan, usageBreakdown, quota } = data;
  if (typeof month !== "string") return null;
  if (typeof sharedReviews !== "number" || typeof ownReviews !== "number") return null;
  if (sharedBot !== "available" && sharedBot !== "not-in-plan" && sharedBot !== "not-designated") return null;
  if (!isRecord(plan) || typeof plan.id !== "string" || typeof plan.name !== "string") return null;
  if (plan.id.length === 0 || plan.name.length === 0) return null;
  if (!isRecord(usageBreakdown)) return null;
  const { sharedCreditsMicros, ownCreditsMicros } = usageBreakdown;
  if (!isCreditMicros(sharedCreditsMicros) || !isCreditMicros(ownCreditsMicros)) return null;
  const parsedQuota = quota === undefined || quota === null ? null : parseReviewUsageQuota(quota);
  if (quota !== undefined && quota !== null && parsedQuota === null) return null;
  let reviewEstimates: ReviewEstimates | null | undefined;
  if (data.review_estimates !== undefined) {
    const parsed = parseReviewEstimates(data.review_estimates);
    if (data.review_estimates !== null && parsed === null) return null;
    reviewEstimates = parsed;
  }
  let sharedBotEligibility: SharedBotEligibility | undefined;
  if (data.shared_bot_eligibility !== undefined) {
    const parsed = parseSharedBotEligibility(data.shared_bot_eligibility);
    if (parsed === null) return null;
    sharedBotEligibility = parsed;
  }
  return {
    month,
    sharedReviews,
    ownReviews,
    sharedBot,
    plan: { id: plan.id, name: plan.name },
    usageBreakdown: { sharedCreditsMicros, ownCreditsMicros },
    quota: parsedQuota,
    ...(reviewEstimates === undefined ? {} : { review_estimates: reviewEstimates }),
    ...(sharedBotEligibility === undefined ? {} : { shared_bot_eligibility: sharedBotEligibility }),
  };
}
export function splitModelChain(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((selector) => selector.trim())
    .filter((selector) => selector.length > 0);
}
/**
 * I-000645: swap one chain entry with its neighbour. The stored order IS the
 * chain string (no ordinal column), so reordering is a pure array swap the
 * existing `join(", ")` save persists. `delta` is -1 (up) or +1 (down); an index
 * at the end, or a list too short to have a neighbour there, comes back
 * unchanged rather than wrapping — the end buttons are disabled anyway, and a
 * wrap would silently reorder a chain the operator only nudged.
 */
export function moveChainEntry(chain: readonly string[], index: number, delta: -1 | 1): string[] {
  const target = index + delta;
  const moved = chain[index];
  const displaced = chain[target];
  if (moved === undefined || displaced === undefined) return [...chain];
  const next = [...chain];
  next[index] = displaced;
  next[target] = moved;
  return next;
}
/**
 * One chain row's React key. Keyed by INDEX a swap remounts both rows and drops
 * keyboard focus mid-reorder (I-000645: "focus stays on the moved row's
 * control"). The selector plus its occurrence ordinal is stable across a move:
 * React re-parents the existing node — focus, hover and the pressed control all
 * travel with it — and duplicate selectors still get one key each.
 */
export function chainRowKey(chain: readonly string[], index: number): string {
  const selector = chain[index] ?? "";
  let occurrence = 0;
  for (let i = 0; i < index; i += 1) if (chain[i] === selector) occurrence += 1;
  return `${selector}#${occurrence}`;
}
/** Same GitHub login grammar the invite route enforces. */
export const GITHUB_LOGIN_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/;
export function inviteLoginNoticeKey(login: string): "notice.error.enterLogin" | "notice.error.invalidLogin" | null {
  const trimmed = login.trim();
  if (trimmed.length === 0) return "notice.error.enterLogin";
  if (!GITHUB_LOGIN_PATTERN.test(trimmed)) return "notice.error.invalidLogin";
  return null;
}
/**
 * Which localized copy a creation POST's 409 refusal reads as. The route
 * answers two named bodies in English only (`FREE_SLOT_REFUSAL` /
 * `WORKSPACE_CREATION_CLOSED_REFUSAL`), and the shell already states those two
 * rules for the disabled menu row — so the same rule keeps one wording in both
 * locales instead of a second English paragraph on a zh-CN page. `null` = an
 * unrecognised refusal: the caller renders the server's own words.
 */
export function createWorkspaceRefusalKey(status: number, body: string): DictionaryKey | null {
  if (status !== 409) return null;
  if (body === FREE_SLOT_REFUSAL) return "nav.newWorkspaceBlockedFreeSlot";
  if (body === WORKSPACE_CREATION_CLOSED_REFUSAL) return "nav.newWorkspaceBlockedFlag";
  return null;
}

/**
 * The tenant billing read (`GET /api/billing`) in Credits only.
 *
 * Every amount is an integer number of micro-Credits (1 Credit = 1_000_000).
 * A negative, fractional or unsafe amount is not a value this surface can
 * print, so it refuses the whole read instead of rounding into a lie. RP is an
 * internal metering fact: a payload that carries one is contract drift, and the
 * read is refused rather than rendered under a unit the tenant never buys.
 */
export type BillingPlanRef = { id: string; name: string };
export type BillingSubscriptionState = {
  status: (typeof BILLING_SUBSCRIPTION_STATUSES)[number];
  paymentStatus: (typeof BILLING_PAYMENT_STATUSES)[number];
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  graceUntil: string | null;
};
export type BillingCreditBalance = {
  balanceMicros: number;
  reservedMicros: number;
  includedRemainingMicros: number;
};
export type BillingLotRow = {
  id: string;
  source: (typeof BILLING_LOT_SOURCES)[number];
  grantedMicros: number;
  remainingMicros: number;
  expiresAt: string | null;
  createdAt: string;
};
export type BillingLedgerRow = {
  id: string;
  kind: (typeof BILLING_ENTRY_KINDS)[number];
  amountMicros: number;
  createdAt: string;
};
export type BillingRead = {
  plan: BillingPlanRef;
  billingConfigured: boolean;
  subscription: BillingSubscriptionState;
  credits: BillingCreditBalance;
  pendingFreeGrant: { amountMicros: number; expiresAt: string } | null;
  lowBalanceWarningPercent: number | null;
  lots: BillingLotRow[];
  ledger: BillingLedgerRow[];
  review_estimates?: ReviewEstimates | null;
};
function isOneOf<T extends string>(domain: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (domain as readonly string[]).includes(value);
}
/** A non-negative integer micro-Credit amount: `isSafeInteger` also refuses fractions. */
function isCreditMicros(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
/**
 * The same domain for a signed ledger amount: a spend is negative by design,
 * but a fractional or unsafe integer is still not a storable fact.
 */
function isSignedCreditMicros(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}
/**
 * True when any key in the payload spells RP, in camelCase, snake_case or an
 * acronym run (`balanceRPMicros`, `RPMicros`, `granted_rp_micros`). Two
 * boundaries are inserted: lower→upper, and the end of an acronym run before
 * its last capital and a lowercase letter, so `RPMicros` splits at `RP`.
 */
function hasRpKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasRpKey);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, entry]) => {
    const segments = key
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
      .split(/[^A-Za-z0-9]+/)
      .map((segment) => segment.toLowerCase());
    return segments.includes("rp") || hasRpKey(entry);
  });
}
function parseBillingLot(value: unknown): BillingLotRow | null {
  if (!isRecord(value)) return null;
  const { id, source, grantedMicros, remainingMicros, expiresAt, createdAt } = value;
  if (typeof id !== "string" || !isOneOf(BILLING_LOT_SOURCES, source)) return null;
  if (!isCreditMicros(grantedMicros) || !isCreditMicros(remainingMicros)) return null;
  if (!isNullableString(expiresAt) || typeof createdAt !== "string") return null;
  return { id, source, grantedMicros, remainingMicros, expiresAt, createdAt };
}
function parseBillingLedgerRow(value: unknown): BillingLedgerRow | null {
  if (!isRecord(value)) return null;
  const { id, kind, amountMicros, createdAt } = value;
  if (typeof id !== "string" || !isOneOf(BILLING_ENTRY_KINDS, kind)) return null;
  if (!isSignedCreditMicros(amountMicros) || typeof createdAt !== "string") return null;
  return { id, kind, amountMicros, createdAt };
}
export function parseBillingRead(data: unknown): BillingRead | null {
  if (!isRecord(data) || hasRpKey(data)) return null;
  const plan = data.plan;
  if (!isRecord(plan) || typeof plan.id !== "string" || typeof plan.name !== "string") return null;
  const billingConfigured = data.billingConfigured === undefined ? true : data.billingConfigured;
  if (typeof billingConfigured !== "boolean") return null;
  const subscription = data.subscription;
  if (!isRecord(subscription)) return null;
  const { status, paymentStatus, currentPeriodStart, currentPeriodEnd, cancelAtPeriodEnd, graceUntil } =
    subscription;
  if (!isOneOf(BILLING_SUBSCRIPTION_STATUSES, status)) return null;
  if (!isOneOf(BILLING_PAYMENT_STATUSES, paymentStatus)) return null;
  if (typeof cancelAtPeriodEnd !== "boolean") return null;
  if (
    !isNullableString(currentPeriodStart) ||
    !isNullableString(currentPeriodEnd) ||
    !isNullableString(graceUntil)
  ) {
    return null;
  }
  const credits = data.credits;
  if (!isRecord(credits)) return null;
  const { balanceMicros, reservedMicros, includedRemainingMicros } = credits;
  if (
    !isCreditMicros(balanceMicros) ||
    !isCreditMicros(reservedMicros) ||
    !isCreditMicros(includedRemainingMicros)
  ) {
    return null;
  }
  let pendingFreeGrant: BillingRead["pendingFreeGrant"] = null;
  if (data.pendingFreeGrant !== undefined && data.pendingFreeGrant !== null) {
    const raw = data.pendingFreeGrant;
    if (!isRecord(raw)) return null;
    const { amountMicros, expiresAt } = raw;
    if (!isCreditMicros(amountMicros) || typeof expiresAt !== "string" || expiresAt.trim() === "") {
      return null;
    }
    pendingFreeGrant = { amountMicros, expiresAt };
  }
  let lowBalanceWarningPercent: number | null = null;
  if (data.lowBalanceWarningPercent !== undefined && data.lowBalanceWarningPercent !== null) {
    const raw = data.lowBalanceWarningPercent;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 99) return null;
    lowBalanceWarningPercent = raw;
  }
  if (!Array.isArray(data.lots) || !Array.isArray(data.ledger)) return null;
  const lots: BillingLotRow[] = [];
  for (const entry of data.lots) {
    const lot = parseBillingLot(entry);
    if (lot === null) return null;
    lots.push(lot);
  }
  const ledger: BillingLedgerRow[] = [];
  for (const entry of data.ledger) {
    const row = parseBillingLedgerRow(entry);
    if (row === null) return null;
    ledger.push(row);
  }
  const reviewEstimates = data.review_estimates === undefined ? undefined : parseReviewEstimates(data.review_estimates);
  if (data.review_estimates !== undefined && data.review_estimates !== null && reviewEstimates === null) return null;
  return {
    plan: { id: plan.id, name: plan.name },
    billingConfigured,
    subscription: {
      status,
      paymentStatus,
      currentPeriodStart,
      currentPeriodEnd,
      cancelAtPeriodEnd,
      graceUntil,
    },
    credits: { balanceMicros, reservedMicros, includedRemainingMicros },
    pendingFreeGrant,
    lowBalanceWarningPercent,
    lots,
    ledger,
    ...(reviewEstimates === undefined ? {} : { review_estimates: reviewEstimates }),
  };
}
/** One sellable plan as the tenant catalog quotes it (USD cents, no internal RP). */
export type BillingCatalogPlan = {
  id: string;
  name: string;
  priceCents: number;
  includedMembers: number | null;
  includedCreditMicros: number | null;
  creditsUnlimited: boolean;
  appsPerWorkspace: number | null;
  sharedBotAllowed: boolean;
};
export function parseBillingCatalog(data: unknown): BillingCatalogPlan[] | null {
  if (!isRecord(data) || hasRpKey(data) || !Array.isArray(data.plans)) return null;
  const plans: BillingCatalogPlan[] = [];
  for (const entry of data.plans) {
    if (!isRecord(entry)) return null;
    const {
      id,
      name,
      priceCents,
      includedMembers,
      includedCreditMicros,
      creditsUnlimited,
      appsPerWorkspace,
      sharedBotAllowed,
    } = entry;
    if (typeof id !== "string" || id.length === 0 || typeof name !== "string") return null;
    if (typeof priceCents !== "number" || !Number.isSafeInteger(priceCents) || priceCents < 0) {
      return null;
    }
    if (
      includedMembers !== null &&
      (typeof includedMembers !== "number" ||
        !Number.isSafeInteger(includedMembers) ||
        includedMembers < 0)
    ) {
      return null;
    }
    if (includedCreditMicros !== null && !isCreditMicros(includedCreditMicros)) return null;
    if (typeof creditsUnlimited !== "boolean" || typeof sharedBotAllowed !== "boolean") return null;
    if (
      appsPerWorkspace !== null &&
      (typeof appsPerWorkspace !== "number" ||
        !Number.isSafeInteger(appsPerWorkspace) ||
        appsPerWorkspace < 0)
    ) {
      return null;
    }
    plans.push({
      id,
      name,
      priceCents,
      includedMembers,
      includedCreditMicros,
      creditsUnlimited,
      appsPerWorkspace,
      sharedBotAllowed,
    });
  }
  return plans;
}

export type BillingCatalogPack = {
  id: string;
  name: string;
  priceCents: number;
  creditMicros: number;
  maxQuantity: number;
  sortOrder: number;
  packVersionId: string;
};

export type BillingCatalogSnapshot = {
  plans: BillingCatalogPlan[];
  packs: BillingCatalogPack[];
  checkoutOpen: boolean;
};

export function parseBillingCatalogPacks(data: unknown): BillingCatalogPack[] | null {
  if (!isRecord(data) || hasRpKey(data)) return null;
  if (data.packs === undefined) return [];
  if (!Array.isArray(data.packs)) return null;
  const packs: BillingCatalogPack[] = [];
  for (const entry of data.packs) {
    if (!isRecord(entry) || hasRpKey(entry)) return null;
    const { id, name, priceCents, creditMicros, maxQuantity, sortOrder, packVersionId } = entry;
    if (typeof id !== "string" || id.trim() === "") return null;
    if (typeof name !== "string" || name.trim() === "") return null;
    if (typeof priceCents !== "number" || !Number.isSafeInteger(priceCents) || priceCents <= 0) return null;
    if (typeof creditMicros !== "number" || !Number.isSafeInteger(creditMicros) || creditMicros <= 0) return null;
    if (
      typeof maxQuantity !== "number" ||
      !Number.isSafeInteger(maxQuantity) ||
      maxQuantity < 1 ||
      maxQuantity > 100
    ) {
      return null;
    }
    if (typeof sortOrder !== "number" || !Number.isSafeInteger(sortOrder)) return null;
    if (typeof packVersionId !== "string" || packVersionId.trim() === "") return null;
    packs.push({ id, name, priceCents, creditMicros, maxQuantity, sortOrder, packVersionId });
  }
  return packs.sort((a, b) => a.sortOrder - b.sortOrder);
}

export function parseBillingCatalogSnapshot(data: unknown): BillingCatalogSnapshot | null {
  if (!isRecord(data) || hasRpKey(data)) return null;
  const plans = parseBillingCatalog(data);
  if (plans === null) return null;
  const checkoutOpen = data.checkoutOpen === undefined ? true : data.checkoutOpen;
  if (typeof checkoutOpen !== "boolean") return null;
  const packs = parseBillingCatalogPacks(data);
  if (packs === null) return null;
  return { plans, packs, checkoutOpen };
}

/**
 * Only a safe, same-workspace `/dashboard/<ref>/...` path may be returned to.
 * Returned verbatim so callers never normalize away an already-safe string.
 */
export function parseBillingReturnFrom(
  raw: unknown,
  workspaceRef: string | null | undefined,
): string | null {
  if (typeof raw !== "string" || !raw.startsWith("/dashboard/") || raw.startsWith("//")) return null;
  if (typeof workspaceRef !== "string" || workspaceRef.trim() === "") return null;
  if (raw.includes("\\") || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.includes("\\") || /[\u0000-\u001f\u007f]/.test(decoded)) return null;

  const hashIndex = raw.indexOf("#");
  const beforeHash = hashIndex === -1 ? raw : raw.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  const rawPath = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const segments = decodeURIComponent(rawPath).split("/");
  if (segments[0] !== "" || segments[1] !== "dashboard") return null;
  if (segments.length < 4 || segments[2] !== workspaceRef || segments[3] === "") return null;
  for (const segment of segments.slice(2)) {
    if (segment === "" || segment === "." || segment === "..") return null;
  }
  if (workspaceRef.includes("/") || workspaceRef.includes("\\")) return null;

  if (queryIndex !== -1) {
    const query = beforeHash.slice(queryIndex + 1);
    for (const [, value] of new URLSearchParams(query)) {
      const trimmed = value.trim();
      if (trimmed.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) return null;
    }
  }
  return raw;
}
export type BillingLedgerPageRow = {
  id: string;
  lotId: string | null;
  lotSource: (typeof BILLING_LOT_SOURCES)[number] | null;
  kind: (typeof BILLING_ENTRY_KINDS)[number];
  amountMicros: number;
  createdAt: string;
};
export type BillingLedgerPage = {
  items: BillingLedgerPageRow[];
  nextCursor: string | null;
};
function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return (
    keys.length === expected.length &&
    expected.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}
function parseBillingLedgerPageRow(value: unknown): BillingLedgerPageRow | null {
  if (!isRecord(value)) return null;
  if (!hasExactKeys(value, ["id", "lotId", "lotSource", "kind", "amountMicros", "createdAt"])) {
    return null;
  }
  const { id, lotId, lotSource, kind, amountMicros, createdAt } = value;
  if (typeof id !== "string" || id.length === 0) return null;
  if (!isNullableString(lotId)) return null;
  if (lotSource !== null && !isOneOf(BILLING_LOT_SOURCES, lotSource)) return null;
  if (!isOneOf(BILLING_ENTRY_KINDS, kind)) return null;
  if (!isSignedCreditMicros(amountMicros) || typeof createdAt !== "string") return null;
  return { id, lotId, lotSource, kind, amountMicros, createdAt };
}
export function parseBillingLedgerPage(data: unknown): BillingLedgerPage | null {
  if (!isRecord(data) || hasRpKey(data)) return null;
  if (!hasExactKeys(data, ["items", "nextCursor"])) return null;
  if (!Array.isArray(data.items)) return null;
  const nextCursor = data.nextCursor;
  if (nextCursor !== null && (typeof nextCursor !== "string" || nextCursor.length === 0)) return null;
  const items: BillingLedgerPageRow[] = [];
  for (const entry of data.items) {
    const row = parseBillingLedgerPageRow(entry);
    if (row === null) return null;
    items.push(row);
  }
  return { items, nextCursor };
}
export type BillingLotPageStatus = "active" | "depleted" | "expired";
export type BillingLotPageRow = {
  id: string;
  source: (typeof BILLING_LOT_SOURCES)[number];
  grantedMicros: number;
  remainingMicros: number;
  expiresAt: string | null;
  createdAt: string;
  status: BillingLotPageStatus;
};
export type BillingLotPage = {
  items: BillingLotPageRow[];
  nextCursor: string | null;
};
const BILLING_LOT_PAGE_STATUSES: readonly BillingLotPageStatus[] = ["active", "depleted", "expired"];
function parseBillingLotsPageRow(value: unknown): BillingLotPageRow | null {
  if (!isRecord(value)) return null;
  if (
    !hasExactKeys(value, [
      "id",
      "source",
      "grantedMicros",
      "remainingMicros",
      "expiresAt",
      "createdAt",
      "status",
    ])
  ) {
    return null;
  }
  const { id, source, grantedMicros, remainingMicros, expiresAt, createdAt, status } = value;
  if (typeof id !== "string" || id.length === 0) return null;
  if (!isOneOf(BILLING_LOT_SOURCES, source)) return null;
  if (!isCreditMicros(grantedMicros) || !isCreditMicros(remainingMicros)) return null;
  if (!isNullableString(expiresAt) || typeof createdAt !== "string") return null;
  if (!isOneOf(BILLING_LOT_PAGE_STATUSES, status)) return null;
  return { id, source, grantedMicros, remainingMicros, expiresAt, createdAt, status };
}
export function parseBillingLotsPage(data: unknown): BillingLotPage | null {
  if (!isRecord(data) || hasRpKey(data)) return null;
  if (!hasExactKeys(data, ["items", "nextCursor"])) return null;
  if (!Array.isArray(data.items)) return null;
  const nextCursor = data.nextCursor;
  if (nextCursor !== null && (typeof nextCursor !== "string" || nextCursor.length === 0)) return null;
  const items: BillingLotPageRow[] = [];
  for (const entry of data.items) {
    const row = parseBillingLotsPageRow(entry);
    if (row === null) return null;
    items.push(row);
  }
  return { items, nextCursor };
}
/** The signed browser handoff a subscription command answers with. */
export type BillingHandoffResponse = {
  commandId: string;
  handoffUrl: string;
  payload: string;
  signature: string;
};

/**
 * Parse the browser handoff response strictly before submitting its form.
 * The endpoint must be an absolute HTTPS URL; the base64url payload and the
 * lowercase hex HMAC signature must both be present and shaped correctly.
 */
export function parseBillingHandoff(body: string): BillingHandoffResponse | null {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(data) || !hasExactKeys(data, ["commandId", "handoffUrl", "payload", "signature"])) {
    return null;
  }
  const { commandId, handoffUrl, payload, signature } = data;
  if (typeof commandId !== "string" || commandId.length === 0) return null;
  if (typeof handoffUrl !== "string") return null;
  let url: URL;
  try {
    url = new URL(handoffUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (typeof payload !== "string" || !/^[A-Za-z0-9_-]+$/.test(payload)) return null;
  if (typeof signature !== "string" || !/^[0-9a-f]{64}$/.test(signature)) return null;
  return { commandId, handoffUrl: url.href, payload, signature };
}
/**
 * Micro-Credits as the tenant's Credits string. `formatCredits` divides an
 * amount by its units-per-Credit, so micro-Credits pass 1_000_000 — the same
 * helper the RP-era cards use, one unit domain over.
 */
export function formatCreditMicros(micros: number): string {
  return formatCredits(micros, CREDIT_MICROS_PER_CREDIT);
}
/** A ledger amount with its sign made explicit, so a spend never reads as a grant. */
export function formatSignedCreditMicros(micros: number): string {
  return `${micros < 0 ? "-" : "+"}${formatCreditMicros(Math.abs(micros))}`;
}
