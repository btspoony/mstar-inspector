import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { initLocaleMessages } from "../../src/i18n/load";
import type { Locale } from "../../src/i18n/resolve";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { clearQueryCache } from "../../src/spa/query-cache";
import { OnboardingPage, onboardingNavigation } from "../../src/spa/pages/OnboardingPage";
import { TargetDetailPage, TargetsPage } from "../../src/spa/pages/TargetsPage";
import { WorkspacePlanUsage } from "../../src/spa/pages/WorkspacePlanUsage";
import { BotsPage } from "../../src/spa/pages/BotsPage";
import { AppInstallationFlow } from "../../src/spa/pages/AppInstallationFlow";
import { BotSettingsView } from "../../src/spa/pages/BotSettingsPage";
import { BotDetailPage } from "../../src/spa/pages/BotDetailPage";
import { InstalledAppFace } from "../../src/spa/pages/AppDetailPage";
import { AppsPage } from "../../src/spa/pages/AppsPage";
import { parseTargetPolicyPayload } from "../../src/spa/pages/TargetSettingsTab";
import {
  parseBotSettings,
  parseSettings,
  type AppChainEntry,
  type InstallationBotChoice,
  type ReviewEstimates,
  type SetupAdmitState,
  type SharedBotEligibility,
} from "../../src/spa/pages/data";

type OnboardingHarnessMeasure = {
  documentOverflow: number;
  containerOverflows: Array<{ slot: string; overflow: number }>;
  billingRequests: number;
  setupCompleteRequests: number;
  landedPath: string | null;
};

type OnboardingHarness = {
  state: Record<string, unknown>;
  ready: Promise<void>;
  measure: () => OnboardingHarnessMeasure;
  unmount: () => void;
};

declare global {
  interface Window {
    __BOOT__: SpaBoot;
    __ONBOARDING_HARNESS__: OnboardingHarness;
    __onboardingVisual: {
      readonly billingRequests: number;
      readonly setupCompleteRequests: number;
    };
  }
}

/**
 * Deterministic visual harness for the B2 onboarding UX surfaces. All fixtures
 * are synthetic and held in memory; every fetch is answered locally and no
 * request reaches the network. Product components are mounted unmodified.
 */

const params = new URLSearchParams(window.location.search);

const pick = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
  const raw = params.get(name);
  return raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
};

type View =
  | "repos-empty"
  | "complete-setup"
  | "plan-usage"
  | "bots-install"
  | "bot-settings"
  | "bot-detail"
  | "app-detail"
  | "app-install"
  | "target-detail"
  | "apps-list";

type ScenarioId =
  | "free-eligible-3repos"
  | "free-new-account-5d"
  | "free-age-unverified"
  | "free-platform-off"
  | "free-existing-byok"
  | "pro-org-14repos"
  | "pro-topup-240"
  | "failure-recovery"
  | "member-readonly"
  | "unlimited"
  | "self-hosted";

const SCENARIOS: readonly ScenarioId[] = [
  "free-eligible-3repos",
  "free-new-account-5d",
  "free-age-unverified",
  "free-platform-off",
  "free-existing-byok",
  "pro-org-14repos",
  "pro-topup-240",
  "failure-recovery",
  "member-readonly",
  "unlimited",
  "self-hosted",
];

const VIEWS: readonly View[] = [
  "repos-empty",
  "complete-setup",
  "plan-usage",
  "bots-install",
  "bot-settings",
  "bot-detail",
  "app-detail",
  "app-install",
  "target-detail",
  "apps-list",
];

const appCardParam = params.get("appCard");
const blockedTargets = params.get("targets") === "blocked";
const sharedUnconfigured = params.get("readiness") === "shared-unconfigured";
const view = pick<View>("view", VIEWS, appCardParam === "pending-null-slug" ? "apps-list" : "repos-empty");
const scenario = pick<ScenarioId>("scenario", SCENARIOS, "free-eligible-3repos");
const theme = pick("theme", ["dark", "light"] as const, "dark");
const locale = pick("locale", ["en", "zh_CN"] as const, "en") as Locale;
const viewportParam = params.get("viewport") ?? "1440x900";
const viewportMatch = /^(\d+)x(\d+)$/.exec(viewportParam);
const viewport = viewportMatch
  ? { width: Number(viewportMatch[1]), height: Number(viewportMatch[2]) }
  : { width: 1440, height: 900 };
const byokRateParam = Number(params.get("byokRateBps"));
const byokRateBps = Number.isFinite(byokRateParam) && byokRateParam > 0 ? byokRateParam : 800;
const sharedMultiplierParam = Number(params.get("sharedMultiplier"));
const sharedMultiplier =
  Number.isFinite(sharedMultiplierParam) && sharedMultiplierParam > 0 ? sharedMultiplierParam : 1;
const numParam = (name: string, fallback: number): number => {
  const raw = params.get(name);
  if (raw === null || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
};
const ageMin = numParam("ageMin", 30);
const ageCurrent = numParam("ageCurrent", 5);
const ageRemain = numParam("ageRemain", ageMin - ageCurrent);

const workspaceRef = "ws_synth_visual";
const BASE = `/dashboard/${workspaceRef}`;
const APP_ID = 12345;
const INSTALLATION_ID = 777;
const BOT_OWNED_ID = "bot-owned-1";
const BOT_SHARED_ID = "bot-shared";
const BOT_SHARED_UNCONFIGURED_ID = "bot-shared-unconfigured";

const isMember = scenario === "member-readonly";
const canManage = !isMember;
const verifyErrorParam = params.get("verifyError");
const initialVerifyFailure: "invalid_key" | "quota_exhausted" | "unreachable" | null =
  verifyErrorParam === "invalid_key" || verifyErrorParam === "quota_exhausted" || verifyErrorParam === "unreachable"
    ? verifyErrorParam
    : scenario === "failure-recovery"
      ? "invalid_key"
      : null;
const deploymentMode = scenario === "self-hosted" ? "self-hosted" : "saas";
const planId: string | null =
  scenario === "unlimited"
    ? "unlimited"
    : scenario.startsWith("pro-")
      ? "pro"
      : scenario === "self-hosted"
        ? null
        : "free";
const role = isMember ? "member" : "owner";

const targetPathAndSearch = ((): string => {
  const extra = `view=${view}&scenario=${scenario}&theme=${theme}&locale=${locale}&viewport=${viewport.width}x${viewport.height}`;
  switch (view) {
    case "repos-empty":
      return `${BASE}/repos?${extra}`;
    case "complete-setup":
      return `${BASE}/onboarding?app=${APP_ID}&installation=${INSTALLATION_ID}&${extra}`;
    case "plan-usage":
      return `${BASE}/settings?tab=plan-usage&${extra}`;
    case "bots-install":
      return `${BASE}/bots?${extra}`;
    case "bot-settings":
      return `${BASE}/bots/${BOT_OWNED_ID}?tab=config&${extra}`;
    case "bot-detail":
      return `${BASE}/bots/${BOT_OWNED_ID}?${extra}`;
    case "app-detail":
      return `${BASE}/apps/app-row-1?tab=installations&${extra}`;
    case "app-install":
      return `${BASE}/apps?install=${APP_ID}&${extra}`;
    case "target-detail": {
      const requestedTab = params.get("tab");
      const detailTab =
        requestedTab === "settings" || requestedTab === "insights" || requestedTab === "connection"
          ? requestedTab
          : "pull-requests";
      return `${BASE}/repos/target-1?tab=${detailTab}&${extra}`;
    }
    case "apps-list":
      return `${BASE}/apps?${extra}`;
  }
})();
window.history.replaceState(null, "", targetPathAndSearch);

const boot: SpaBoot = {
  locale,
  login: "synthetic.visual",
  name: "Synthetic Visual User",
  workspaceRef,
  deploymentMode: deploymentMode as SpaBoot["deploymentMode"],
  supportGrants: [],
  memberships:
    scenario === "self-hosted"
      ? []
      : [
          {
            id: workspaceRef,
            slug: "synth-visual",
            name: "Synth Visual Workspace",
            role,
            plan: planId === "free" ? "Free" : planId === "unlimited" ? "Unlimited" : "Pro",
            planId: planId ?? "pro",
          },
        ],
};
window.__BOOT__ = boot;

document.documentElement.dataset.theme = theme;
document.documentElement.dataset.surface = "workspace";
document.documentElement.dataset.viewport = `${viewport.width}x${viewport.height}`;
document.documentElement.lang = locale === "zh_CN" ? "zh-CN" : "en";
Object.defineProperty(window, "innerWidth", { configurable: true, value: viewport.width });
Object.defineProperty(window, "innerHeight", { configurable: true, value: viewport.height });

const ELIGIBLE: SharedBotEligibility = {
  allowed: true,
  reason: "eligible",
  minGithubAgeDays: 30,
  currentAccountAgeDays: null,
  remainingDays: null,
};

function makeEstimates(sharedStandard: number): ReviewEstimates {
  const spendable = sharedStandard * 1_000_000;
  const quickCostMicros = Math.round((500_000 * byokRateBps) / 10_000);
  const standardCostMicros = Math.round((1_000_000 * byokRateBps) / 10_000);
  const deepCostMicros = Math.round((4_000_000 * byokRateBps) / 10_000);
  return {
    byokRateBps,
    shared: {
      quick: { costMicros: 500_000, reviews: sharedStandard * 2 },
      standard: { costMicros: 1_000_000, reviews: sharedStandard },
      deep: { costMicros: 4_000_000, reviews: Math.floor(sharedStandard / 4) },
    },
    byok: {
      quick: { costMicros: quickCostMicros, reviews: Math.floor(spendable / quickCostMicros) },
      standard: { costMicros: standardCostMicros, reviews: Math.floor(spendable / standardCostMicros) },
      deep: { costMicros: deepCostMicros, reviews: Math.floor(spendable / deepCostMicros) },
    },
  };
}

const noEstimates = scenario === "unlimited" || scenario === "self-hosted";
const eligibility: SharedBotEligibility = ((): SharedBotEligibility => {
  if (params.get("oauthReturn") === "1") return ELIGIBLE;
  switch (scenario) {
    case "free-new-account-5d":
      return {
        allowed: false,
        reason: "account_too_new",
        minGithubAgeDays: ageMin,
        currentAccountAgeDays: ageCurrent,
        remainingDays: ageRemain,
      };
    case "free-age-unverified":
      return {
        allowed: false,
        reason: "account_age_unverified",
        minGithubAgeDays: 30,
        currentAccountAgeDays: null,
        remainingDays: null,
      };
    case "free-platform-off":
      return {
        allowed: false,
        reason: "disabled_by_platform",
        minGithubAgeDays: 30,
        currentAccountAgeDays: 10,
        remainingDays: null,
      };
    case "self-hosted":
      // B1 resolveFreeSharedBotEligibility returns allowed:true / not_in_plan for self-hosted.
      return {
        allowed: true,
        reason: "not_in_plan",
        minGithubAgeDays: 0,
        currentAccountAgeDays: null,
        remainingDays: null,
      };
    default:
      return ELIGIBLE;
  }
})();

const estimates: ReviewEstimates | null = noEstimates
  ? null
  : scenario === "pro-topup-240"
    ? makeEstimates(240)
    : scenario.startsWith("pro-")
      ? makeEstimates(100)
      : makeEstimates(10);

function sharedChoice(multiplier = sharedMultiplier): InstallationBotChoice {
  return {
    id: BOT_SHARED_ID,
    name: "Official Shared Reviewer",
    description: null,
    owned: false,
    can_manage: false,
    readiness: { ready: true, reason: null },
    // B1 listUsableBots: eligible = owned || eligibility.allowed, independent of viewer role.
    eligible: eligibility.allowed,
    multiplier,
  };
}

function ownedChoice(id: string, name: string, ready = true): InstallationBotChoice {
  return {
    id,
    name,
    description: null,
    owned: true,
    can_manage: canManage,
    readiness: ready
      ? { ready: true, reason: null }
      : { ready: false, reason: "provider_configuration_missing" },
    eligible: true,
  };
}

function setupBots(): InstallationBotChoice[] {
  // B1 listUsableBots serves owned + shared rows with eligible = owned || eligibility.allowed.
  const base = ((): InstallationBotChoice[] => {
    if (scenario === "self-hosted") {
      return view === "complete-setup"
        ? [sharedChoice()]
        : [ownedChoice(BOT_OWNED_ID, "studio-byok-bot", true), sharedChoice()];
    }
    if (scenario === "free-existing-byok") {
      return [sharedChoice(), ownedChoice("bot-existing-1", "my-deepseek-bot")];
    }
    if (scenario === "pro-topup-240" || scenario === "unlimited") {
      return [sharedChoice(), ownedChoice(BOT_OWNED_ID, "studio-byok-bot")];
    }
    return [sharedChoice()];
  })();
  if (!sharedUnconfigured) return base;
  return [
    ...base,
    {
      ...sharedChoice(),
      id: BOT_SHARED_UNCONFIGURED_ID,
      name: "Team Shared Reviewer",
      readiness: { ready: false, reason: "shared_unconfigured" },
    },
  ];
}

function admitRepositories() {
  if (scenario === "pro-org-14repos") {
    return "abcdefghijklmn".split("").map((letter, index) => ({
      repo_id: index + 1,
      owner: "acme",
      name: `service-${letter}`,
      alreadyAdded: false,
    }));
  }
  return [1, 2, 3].map((n) => ({
    repo_id: n,
    owner: "acme",
    name: `repo-${n}`,
    alreadyAdded: false,
  }));
}

function makeAdmitBody(): Record<string, unknown> {
  if (params.get("admit") === "fallback_required") {
    return {
      status: "fallback_required",
      repositories: [],
      excludedNonAdminCount: 0,
      excludedOtherWorkspaceCount: 0,
      precheckDefault: false,
    };
  }
  const repos = admitRepositories();
  const overrides: Partial<SetupAdmitState> =
    scenario === "failure-recovery"
      ? { status: "expired", precheckDefault: false }
      : scenario === "pro-org-14repos"
        ? { precheckDefault: false, excludedNonAdminCount: 4, excludedOtherWorkspaceCount: 2 }
        : { precheckDefault: repos.length <= 5 };
  return {
    status: "ready",
    repositories: repos,
    excludedNonAdminCount: 1,
    excludedOtherWorkspaceCount: 2,
    ...overrides,
  };
}

function selectedSetupBotIds(): string[] {
  const bots = setupBots();
  return scenario !== "self-hosted" && canManage && eligibility.allowed && bots.some((bot) => bot.id === BOT_SHARED_ID)
    ? [BOT_SHARED_ID]
    : [];
}

function installationStateForSetup(selected: readonly string[]): Record<string, unknown> {
  if (view === "complete-setup" || view === "repos-empty") {
    return { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 };
  }
  return {
    state: "pending",
    next_step: "bots",
    confirmed: false,
    ready_bot_count: selected.filter((id) => setupBots().some((bot) => bot.id === id && bot.readiness.ready)).length,
  };
}

function makeSetupBody(options: { githubAppId?: number; slug?: string; appId?: string } = {}): Record<string, unknown> {
  const selected =
    sharedUnconfigured && (view === "app-install" || view === "bots-install")
      ? [...selectedSetupBotIds(), BOT_SHARED_UNCONFIGURED_ID]
      : view === "complete-setup" || view === "repos-empty" || view === "app-install"
        ? []
        : selectedSetupBotIds();
  const body: Record<string, unknown> = {
    app: {
      id: options.appId ?? "app-row-1",
      github_app_id: options.githubAppId ?? APP_ID,
      name: options.slug ?? "mstar-inspector",
      slug: options.slug ?? "mstar-inspector",
      avatar_url: null,
      description: null,
      owner_workspace_name: null,
      owned: false,
      is_platform: true,
      installation: installationStateForSetup(selected),
    },
    can_manage: canManage,
    connect_available: true,
    legacy_bind_available: false,
    shared_bot_allowed: eligibility.allowed,
    selected_bot_ids: selected,
    bots: setupBots(),
    retained_bots: [],
  };
  body.shared_bot_eligibility = eligibility;
  body.review_estimates = estimates;
  return body;
};

const botSettingsFixture = (botId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  can_manage: canManage,
  owned: true,
  archived: false,
  official_workspace: true,
  app: {
    github_app_id: null,
    id: botId,
    name: botId === BOT_OWNED_ID ? "studio-byok-bot" : botId,
    description: "The team's own review bot.",
    status: null,
    scope: "owned",
    sandbox_image_id: "omp",
    multiplier: 1,
    monthly_rp: null,
    last_webhook_at: null,
    github_name: null,
    github_slug: null,
    github_description: null,
    github_html_url: null,
    github_avatar_url: null,
    github_metadata_synced_at: null,
  },
  installations: [],
  keys: [],
  model_chain: "gpt-4o",
  model_roles: {},
  model_chains: [],
  custom_providers: [],
  configured_providers: [],
  provider_catalog_version: "fixture-catalog",
  provider_eligibility: {},
  model_role_ids: [],
  custom_provider_api_ids: [],
  sandbox_images: [{ id: "omp", enabled: true }, { id: "legacy", enabled: true }],
  overview: {
    provider_workspace: "Synth Visual",
    month_used_rp: 0,
    plan_monthly_rp: null,
    effective_ceiling: null,
    default_chain: "gpt-4o",
    mounted_apps: [],
  },
  ...overrides,
});

const MODEL_GROUPS = [{ provider: "openai", source: "verified" as const, selectors: ["gpt-4o"] }];

const usableBotsPayload = () => {
  const sharedRow = {
    id: BOT_SHARED_ID,
    name: "Official Shared Reviewer",
    description: "Platform shared reviewer",
    workspace_id: "ws_platform",
    workspace_name: "Platform",
    owned: false,
    can_manage: false,
    scope: "shared" as const,
    multiplier: 0.6,
    month_used_rp: 90,
    effective_ceiling: null,
    archived: false,
    eligible: eligibility.allowed,
    standardCostMicros: 1_000_000,
  };
  const ownedRow = {
    id: BOT_OWNED_ID,
    name: "studio-byok-bot",
    description: "Workspace BYOK bot",
    workspace_id: workspaceRef,
    workspace_name: "Synth Visual",
    owned: true,
    can_manage: canManage,
    scope: "owned" as const,
    multiplier: 1,
    month_used_rp: 1240,
    effective_ceiling: null,
    archived: false,
    standardCostMicros: 80_000,
  };
  const body: Record<string, unknown> = {
    workspace_id: workspaceRef,
    plan_monthly_rp: null,
    rp_per_credit: 1000,
    shared_bot_allowed: eligibility.allowed,
    bots: [ownedRow, eligibility.allowed ? sharedRow : { ...sharedRow, eligible: false }],
  };
  body.shared_bot_eligibility = eligibility;
  body.review_estimates = estimates;
  return body;
};

const allChainRows: AppChainEntry[] = [
  {
    position: 1,
    bot_id: BOT_SHARED_ID,
    name: "Official Shared Reviewer",
    description: "Shared review bot (0.6x stored multiplier)",
    provider_workspace: "Platform",
    owned: false,
    available: true,
    scope: "shared",
    multiplier: 0.6,
    month_used_rp: 40,
    effective_monthly_rp: null,
    archived: false,
    default_chain: "gpt-4o, gpt-4o-mini",
    runtime: "omp",
  },
  {
    position: 2,
    bot_id: BOT_OWNED_ID,
    name: "studio-byok-bot",
    description: "Own BYOK review bot",
    provider_workspace: "Synth Visual",
    owned: true,
    available: true,
    scope: "owned",
    multiplier: 1,
    month_used_rp: 620,
    effective_monthly_rp: null,
    archived: false,
    default_chain: "deepseek/deepseek-chat, anthropic/claude-sonnet",
    runtime: "omp",
  },
];

const selfHostedChainRows: AppChainEntry[] = [
  ...allChainRows,
  {
    position: 3,
    bot_id: "bot-owned-2",
    name: "second-byok-bot",
    description: "Second own BYOK review bot",
    provider_workspace: "Synth Visual",
    owned: true,
    available: true,
    scope: "owned",
    multiplier: 1,
    month_used_rp: 310,
    effective_monthly_rp: null,
    archived: false,
    default_chain: "deepseek/deepseek-chat, anthropic/claude-sonnet",
    runtime: "omp",
  },
];

const billingBalanceMicros =
  planId === "free" ? 10_000_000 : scenario === "pro-topup-240" ? 240_000_000 : 100_000_000;
const billingBody = {
  workspaceId: workspaceRef,
  plan: { id: planId ?? "pro", name: planId === "free" ? "Free" : planId === "unlimited" ? "Unlimited" : "Pro" },
  billingConfigured: true,
  subscription: {
    status: "active",
    paymentStatus: "current",
    currentPeriodStart: "2026-12-01T00:00:00.000Z",
    currentPeriodEnd: "2027-01-01T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    graceUntil: null,
  },
  credits: {
    balanceMicros: billingBalanceMicros,
    reservedMicros: 0,
    includedRemainingMicros: scenario === "pro-topup-240" ? 100_000_000 : billingBalanceMicros,
  },
  lots: scenario === "pro-topup-240"
    ? [
        {
          id: "lot_topup_140",
          source: "top_up",
          grantedMicros: 140_000_000,
          remainingMicros: 140_000_000,
          expiresAt: null,
          createdAt: "2026-12-20T00:00:00.000Z",
        },
      ]
    : [],
  ledger: [],
};

const usageBody = () => {
  const body: Record<string, unknown> = {
    month: "2026-12",
    sharedReviews: 4,
    ownReviews: 2,
    sharedBot: eligibility.allowed ? "available" : "not-in-plan",
    plan: { id: planId ?? "pro", name: planId === "free" ? "Free" : planId === "unlimited" ? "Unlimited" : "Pro" },
    usageBreakdown: noEstimates
      ? { sharedCreditsMicros: 0, ownCreditsMicros: 0 }
      : { sharedCreditsMicros: 4_000_000, ownCreditsMicros: 1_500_000 },
    quota: null,
  };
  body.shared_bot_eligibility = eligibility;
  body.review_estimates = estimates;
  return body;
};

const availableCard = {
  id: BOT_SHARED_ID,
  github_app_id: APP_ID,
  name: "mstar-inspector",
  slug: "mstar-inspector",
  avatar_url: null,
  description: "Official review App",
  owner_workspace_name: null,
  owned: false,
  is_platform: true,
  installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 },
};

const pendingAppCard = {
  ...availableCard,
  slug: null,
  installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
};

const appsWirePayload = {
  viewer: { login: "synthetic.visual", role },
  month_plan_rp: null,
  available_apps: [appCardParam === "pending-null-slug" ? pendingAppCard : availableCard],
  apps: [],
  default_app: {
    bot_id: BOT_SHARED_ID,
    github_app_id: APP_ID,
    platform_app: {
      id: BOT_SHARED_ID,
      github_app_id: APP_ID,
      name: "mstar-inspector",
      slug: "mstar-inspector",
      installed: false,
    },
  },
};

const botSettingsForMount = (() => {
  const parsed = parseBotSettings(botSettingsFixture(BOT_OWNED_ID));
  if (parsed === null) throw new Error("synthetic BotSettings fixture failed to parse");
  return parsed;
})();

const settingsPayloadForDetail = (() => {
  const parsed = parseSettings({
    viewer_relation: "installed",
    can_manage: canManage,
    can_edit_chain: canManage,
    workspace_id: workspaceRef,
    rp_per_credit: 1000,
    blocked: false,
    blocked_reason: null,
    installation: null,
    installations: [],
    chain: deploymentMode === "self-hosted" ? selfHostedChainRows : allChainRows,
    app: {
      id: "app-row-1",
      github_app_id: APP_ID,
      name: "mstar-inspector",
      status: "active",
      created_by: "synthetic.visual",
      created_at: "2026-12-01 00:00:00",
      github_name: "mstar-inspector",
      github_slug: "mstar-inspector",
      github_description: null,
      github_html_url: null,
      github_avatar_url: null,
      github_metadata_synced_at: null,
      github_visibility: "unknown",
      scope: "owned",
      sandbox_image_id: "omp",
    },
    official_workspace: true,
    can_configure_bot: true,
    keys: [],
    model_chain: null,
    model_roles: {},
    model_chains: [],
    custom_providers: [],
    configured_providers: [],
    provider_catalog_version: "fixture-catalog",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: [],
    sandbox_images: [{ id: "omp", enabled: true }],
  });
  if (parsed === null) throw new Error("synthetic SettingsPayload fixture failed to parse");
  return parsed;
})();

const targetPolicyFixture = (() => {
  const payload = {
    target: {
      target_id: "target-1",
      repo_owner: "acme",
      repo_name: "repo-1",
      app_name: "mstar-inspector",
      app_id: APP_ID,
      app_avatar_url: null,
      review_enabled: 1,
      follow_workspace_defaults: 1,
      review_drafts: 1,
    },
    effective: {
      trigger_mode: "every_push",
      review_level: "deep",
      check_min_score: 45,
      check_pass_verdicts: ["ship it"],
      check_pass_verdicts_readable: true,
      review_drafts: true,
      review_enabled: true,
    },
    defaults: {
      trigger_mode: "open",
      review_level: "default",
      check_min_score: 60,
      check_pass_verdicts: ["ship it", "blocked"],
      check_pass_verdicts_readable: true,
      review_drafts: true,
      review_enabled: true,
    },
    overrides: {
      trigger_mode: false,
      review_level: false,
      check_min_score: false,
      check_pass_verdicts: false,
      review_drafts: false,
      review_enabled: false,
    },
  };
  if (parseTargetPolicyPayload(payload) === null) throw new Error("synthetic target policy fixture failed to parse");
  return payload;
})();

let billingRequests = 0;
let setupCompleteRequests = 0;
let detailChain: AppChainEntry[] | null = null;
let verifyAttempts = 0;
let landedPath: string | null = null;
const landingListeners = new Set<(path: string | null) => void>();

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : input.url;
  const url = new URL(raw, window.location.origin);
  const path = url.pathname;
  const method = (init?.method ?? "GET").toUpperCase();

  if (path.includes("/api/billing")) billingRequests += 1;

  if (path.includes("/api/setup/admit-state")) {
    if (!canManage) return json({ error: "forbidden" }, 403);
    if (scenario === "failure-recovery" && method === "GET") return json(makeAdmitBody());
    return json(makeAdmitBody());
  }
  if (path.endsWith(`/api/apps/${APP_ID}/installation-setup`)) return json(makeSetupBody());
  if (path.endsWith("/api/setup/complete") && method === "POST") {
    setupCompleteRequests += 1;
    return json({
      completed: true,
      installation: { state: "installed", next_step: null, confirmed: true, ready_bot_count: 1 },
      created: [],
      duplicates: [],
      refused: [],
    });
  }
  if (path.endsWith("/connect-installations") && method === "POST") {
    return json({ authorize_url: "https://github.com/login/oauth/authorize?client_id=synthetic" });
  }
  if (path.endsWith("/api/review-bots/quick-setup/verify") && method === "POST") {
    verifyAttempts += 1;
    if (initialVerifyFailure !== null && verifyAttempts === 1) {
      return json({ ok: false, reason: initialVerifyFailure });
    }
    return json({ ok: true, models: ["model-alpha", "model-beta"], defaultModel: "model-alpha" });
  }
  if (path.endsWith("/api/review-bots/quick-setup") && method === "POST") {
    return json({
      id: "bot-quick-1",
      name: "Quick Setup Bot",
      readiness: { ready: true, reason: null },
      defaultChain: "model-alpha",
    });
  }
  if (/\/api\/apps\/[^/]+\/chain$/.test(path) && method === "PATCH") {
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as { botIds?: unknown };
    const botIds = Array.isArray(body.botIds) ? body.botIds.filter((id): id is string => typeof id === "string") : [];
    const chain = botIds.map((botId, index) => ({
      position: index + 1,
      bot_id: botId,
      name:
        botId === BOT_SHARED_ID
          ? "Official Shared Reviewer"
          : botId === "bot-owned-2"
            ? "second-byok-bot"
            : botId,
      description: "Synthetic review bot",
      provider_workspace: "Synth Visual",
      owned: botId !== BOT_SHARED_ID,
      available: true,
      scope: (botId === BOT_SHARED_ID ? "shared" : "owned") as "owned" | "shared",
      multiplier: 1,
      month_used_rp: 0,
      effective_monthly_rp: null,
      archived: false,
      default_chain: "model-alpha",
      runtime: "omp",
    }));
    detailChain = chain;
    return json({
      saved: true,
      refresh_needed: false,
      chain,
      installation: { state: "installed", next_step: null, confirmed: true, ready_bot_count: botIds.length },
    });
  }
  if (path.endsWith("/api/targets/target-1/pull-requests")) {
    return json({ pull_requests: [], repos: ["acme/repo-1"] });
  }
  if (path.endsWith("/api/targets/target-1")) return json(targetPolicyFixture);
  if (path.endsWith("/api/targets")) {
    if (blockedTargets) {
      return json({
        targets: [
          {
            target_id: "target-1",
            repo_id: 1,
            repo_owner: "acme",
            repo_name: "blocked-repo",
            bot_id: BOT_SHARED_ID,
            app_name: "mstar-inspector",
            review_enabled: 1,
            follow_workspace_defaults: 1,
            last_reviewed_at: null,
            reviews_total: 0,
            reviews_7d: 0,
            blocked: true,
            blocked_reason: "bot_not_shared",
          },
          {
            target_id: "target-2",
            repo_id: 2,
            repo_owner: "acme",
            repo_name: "reviewable-repo",
            bot_id: BOT_SHARED_ID,
            app_name: "mstar-inspector",
            review_enabled: 1,
            follow_workspace_defaults: 1,
            last_reviewed_at: null,
            reviews_total: 0,
            reviews_7d: 0,
            blocked: false,
            blocked_reason: null,
          },
        ],
      });
    }
    if (setupCompleteRequests === 0) return json({ targets: [] });
    return json({
      targets: admitRepositories().slice(0, 3).map((repo, index) => ({
        target_id: `target-${index + 1}`,
        repo_id: repo.repo_id,
        repo_owner: repo.owner,
        repo_name: repo.name,
        bot_id: BOT_SHARED_ID,
        app_name: "mstar-inspector",
        review_enabled: 1,
        follow_workspace_defaults: 0,
        last_reviewed_at: null,
        reviews_total: 0,
        reviews_7d: 0,
        blocked: false,
        blocked_reason: null,
      })),
    });
  }
  if (path.endsWith("/api/apps")) return json(appsWirePayload);
  if (path.endsWith("/api/review-bots") && method === "GET") return json(usableBotsPayload());
  if (path.endsWith(`/api/review-bots/${BOT_OWNED_ID}/bot`)) {
    return json(botSettingsFixture(BOT_OWNED_ID));
  }
  if (path.endsWith("/models") && path.includes("/api/review-bots/")) return json({ groups: MODEL_GROUPS });
  if (path.includes("/api/provider-catalog")) {
    return json({ provider_catalog: [], model_limits_snapshot: "fixture" });
  }
  if (path.endsWith("/api/settings/review-usage")) return json(usageBody());
  if (path.endsWith("/api/billing")) return json(billingBody);
  if (path.endsWith("/api/billing/catalog")) return json({ checkoutOpen: true, plans: [], packs: [] });
  if (path.endsWith("/api/billing/lots") || path.endsWith("/api/billing/ledger")) {
    return json({ items: [], nextCursor: null });
  }
  return json({ items: [], nextCursor: null });
}) as typeof fetch;

clearQueryCache();

function SurfaceBody({ landed }: { landed: string | null }) {
  switch (view) {
    case "repos-empty":
      return (
        <div data-overflow-probe="repos-empty" className="flex min-w-0 flex-col gap-6">
          <TargetsPage boot={boot} />
        </div>
      );
    case "complete-setup":
      return (
        <div data-overflow-probe="complete-setup" className="flex min-w-0 flex-col gap-6">
          {landed !== null ? (
            <div data-slot="onboarding-landed-targets" data-landed-path={landed}>
              <TargetsPage boot={boot} />
            </div>
          ) : (
            <OnboardingPage boot={boot} />
          )}
        </div>
      );
    case "plan-usage":
      return (
        <div data-overflow-probe="plan-usage" className="flex min-w-0 flex-col gap-6">
          <WorkspacePlanUsage
            locale={locale}
            deploymentMode={boot.deploymentMode}
            planId={planId}
            canManage={canManage}
            workspaceName="Synth Visual Workspace"
            workspaceRef={workspaceRef}
          />
        </div>
      );
    case "bots-install":
      return (
        <div data-overflow-probe="bots-install" className="flex min-w-0 flex-col gap-8">
          <div data-overflow-probe="bots-list" className="min-w-0">
            <BotsPage boot={boot} />
          </div>
          <section data-overflow-probe="install-flow" aria-label="Install flow" className="min-w-0">
            <AppInstallationFlow
              locale={locale}
              base={BASE}
              githubAppId={APP_ID}
              onClose={() => {}}
              onInstalled={() => {}}
            />
          </section>
        </div>
      );
    case "bot-settings":
      return (
        <div data-overflow-probe="bot-settings" className="flex min-w-0 flex-col gap-6">
          {canManage ? (
            <BotSettingsView
              locale={locale}
              base={BASE}
              payload={botSettingsForMount}
              groups={MODEL_GROUPS}
              notice={null}
              onReload={async () => true}
            />
          ) : (
            <BotDetailPage boot={boot} botId={BOT_OWNED_ID} />
          )}
        </div>
      );
    case "bot-detail":
      return (
        <div data-overflow-probe="bot-detail" className="flex min-w-0 flex-col gap-6">
          <BotDetailPage boot={boot} botId={BOT_OWNED_ID} />
        </div>
      );
    case "app-detail":
      return <AppDetailFixture />;
    case "app-install":
      return (
        <div data-overflow-probe="app-install" className="flex min-w-0 flex-col gap-6">
          <AppInstallationFlow
            locale={locale}
            base={BASE}
            githubAppId={APP_ID}
            onClose={() => {}}
            onInstalled={() => {}}
          />
        </div>
      );
    case "target-detail":
      return (
        <div data-overflow-probe="target-detail" className="flex min-w-0 flex-col gap-6">
          <TargetDetailPage boot={boot} targetId="target-1" />
        </div>
      );
    case "apps-list":
      return (
        <div data-overflow-probe="apps-list" className="flex min-w-0 flex-col gap-6">
          <AppsPage boot={boot} />
        </div>
      );
  }
}

function AppDetailFixture() {
  const [payload, setPayload] = useState(settingsPayloadForDetail);
  return (
    <div data-overflow-probe="app-detail" className="flex min-w-0 flex-col gap-6">
      <InstalledAppFace
        locale={locale}
        appId="app-row-1"
        payload={payload}
        notice={null}
        usableBots={[
          { id: BOT_OWNED_ID, name: "studio-byok-bot", provider: "Synth Visual" },
          { id: "bot-owned-2", name: "second-byok-bot", provider: "Synth Visual" },
        ]}
        deploymentMode={deploymentMode}
        onReload={async () => {
          if (detailChain !== null) setPayload({ ...settingsPayloadForDetail, chain: detailChain });
          return true;
        }}
      />
    </div>
  );
}

const mountedGate = Promise.withResolvers<void>();

function App() {
  const [landed, setLanded] = useState<string | null>(landedPath);
  useEffect(() => {
    mountedGate.resolve();
    landingListeners.add(setLanded);
    return () => {
      landingListeners.delete(setLanded);
    };
  }, []);
  return (
    <div data-overflow-probe="harness-page" className="min-h-svh bg-(--surface-page) text-(--text-primary)">
      <Layout boot={boot} pathname={window.location.pathname} flash={null}>
        <SurfaceBody landed={landed} />
      </Layout>
    </div>
  );
}

const state: Record<string, unknown> & { landedPath: string | null } = {
  view,
  scenario,
  viewport,
  theme,
  locale,
  planId,
  deploymentMode,
  role,
  estimates,
  eligibility,
  landedPath,
};

const defaultAssign = onboardingNavigation.assign;
onboardingNavigation.assign = (href: string) => {
  landedPath = new URL(href, window.location.origin).pathname;
  state.landedPath = landedPath;
  for (const listener of landingListeners) listener(landedPath);
};

let unmountHarness: () => void = () => {};
window.__ONBOARDING_HARNESS__ = {
  state,
  ready: mountedGate.promise,
  unmount: () => {
    onboardingNavigation.assign = defaultAssign;
    unmountHarness();
  },
  measure: () => {
    const root = document.documentElement;
    return {
      documentOverflow: root.scrollWidth - root.clientWidth,
      containerOverflows: [...document.querySelectorAll<HTMLElement>("[data-overflow-probe]")].map((node) => ({
        slot: node.dataset["overflowProbe"] ?? "",
        overflow: node.scrollWidth - node.clientWidth,
      })),
      billingRequests,
      setupCompleteRequests,
      landedPath,
    };
  },
};

window.__onboardingVisual = {
  get billingRequests() {
    return billingRequests;
  },
  get setupCompleteRequests() {
    return setupCompleteRequests;
  },
};

await initLocaleMessages(locale, "workspace");

const container = document.getElementById("harness-root")!;
const harnessRoot = createRoot(container);
unmountHarness = () => harnessRoot.unmount();
harnessRoot.render(<App />);
