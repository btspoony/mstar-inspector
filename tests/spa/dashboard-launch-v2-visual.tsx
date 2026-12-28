import { useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { initLocaleMessages, t, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { clearQueryCache } from "../../src/spa/query-cache";
import { AppsPage } from "../../src/spa/pages/AppsPage";
import { BotDetailPage } from "../../src/spa/pages/BotDetailPage";
import { HomePage } from "../../src/spa/pages/HomePage";
import { InsightsPage } from "../../src/spa/pages/InsightsPage";
import { LoginPage } from "../../src/spa/pages/LoginPage";
import { PrQueuePage } from "../../src/spa/pages/PrQueuePage";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";

export const LAUNCH_V2_VIEWS = [
  "login",
  "home",
  "pr-queue-empty",
  "settings-plan-usage",
  "settings-billing",
  "settings-policy",
  "settings-mcp",
  "settings-members",
  "settings-general",
  "bot-detail",
  "bot-chains",
  "apps",
  "insights-quality-calibration",
] as const;
export type LaunchV2View = (typeof LAUNCH_V2_VIEWS)[number];

export const LAUNCH_V2_THEMES = ["dark", "light"] as const;
export type LaunchV2Theme = (typeof LAUNCH_V2_THEMES)[number];

export const LAUNCH_V2_LOCALES = ["en", "zh_CN"] as const;
export type LaunchV2Locale = (typeof LAUNCH_V2_LOCALES)[number];

export const LAUNCH_V2_VIEWPORTS = ["1440x900", "375x812"] as const;
export type LaunchV2Viewport = (typeof LAUNCH_V2_VIEWPORTS)[number];

export type LaunchV2Config = {
  view: LaunchV2View;
  theme: LaunchV2Theme;
  locale: LaunchV2Locale;
  viewport: LaunchV2Viewport;
};

export type LaunchV2ScenarioEntry = LaunchV2Config & { search: string };

export type LaunchV2Measure = {
  documentOverflow: number;
  containerOverflows: Array<{ slot: string; overflow: number }>;
  scrollContainerOverflow: number;
};

export type LaunchV2Environment = {
  config: LaunchV2Config;
  boot: SpaBoot;
  unmatchedRequests: string[];
  restore: () => void;
};

declare global {
  interface Window {
    __DASHBOARD_LAUNCH_V2_HARNESS__?: {
      config: LaunchV2Config;
      measure: () => LaunchV2Measure;
      unmatchedRequests: string[];
      ready: boolean;
    };
  }
}

const WORKSPACE_REF = "atelier-synth";
const WORKSPACE_NAME = "Atelier Synth Workspace";
const BASE = `/dashboard/${WORKSPACE_REF}`;
const BOT_ID = "bot-synth";
const TARGET_ID = "tgt_web";
const MEMBER_OWNER_LOGIN = "synth-owner";
const MEMBER_PEER_LOGIN = "octo-reviewer";
export const LAUNCH_V2_LONG_SELECTOR = "anthropic/claude-sonnet-4-5-20250929";

const pick = <T extends string>(raw: string | null, allowed: readonly T[], fallback: T): T =>
  raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;

export function parseLaunchV2Config(search: string): LaunchV2Config {
  const params = new URLSearchParams(search);
  return {
    view: pick(params.get("view"), LAUNCH_V2_VIEWS, "login"),
    theme: pick(params.get("theme"), LAUNCH_V2_THEMES, "dark"),
    locale: pick(params.get("locale"), LAUNCH_V2_LOCALES, "en"),
    viewport: pick(params.get("viewport"), LAUNCH_V2_VIEWPORTS, "1440x900"),
  };
}

function searchFor(config: LaunchV2Config): string {
  const params = new URLSearchParams({
    view: config.view,
    theme: config.theme,
    locale: config.locale,
    viewport: config.viewport,
  });
  return `?${params.toString()}`;
}

export const LAUNCH_V2_SCENARIO_TABLE: readonly LaunchV2ScenarioEntry[] = LAUNCH_V2_VIEWS.flatMap((view) =>
  LAUNCH_V2_THEMES.flatMap((theme) =>
    LAUNCH_V2_LOCALES.flatMap((locale) =>
      LAUNCH_V2_VIEWPORTS.map((viewport) => {
        const config: LaunchV2Config = { view, theme, locale, viewport };
        return { ...config, search: searchFor(config) };
      }),
    ),
  ),
);

export function targetUrlForView(config: LaunchV2Config): string {
  switch (config.view) {
    case "login":
      return "/login";
    case "home":
      return "/";
    case "pr-queue-empty":
      return `${BASE}/prs`;
    case "settings-plan-usage":
      return `${BASE}/settings?tab=plan-usage`;
    case "settings-billing":
      return `${BASE}/settings?tab=billing`;
    case "settings-policy":
      return `${BASE}/settings?tab=review-policy`;
    case "settings-mcp":
      return `${BASE}/settings?tab=mcp`;
    case "settings-members":
      return `${BASE}/settings?tab=members`;
    case "settings-general":
      return `${BASE}/settings?tab=configuration`;
    case "bot-detail":
    case "bot-chains":
      return `${BASE}/bots/${BOT_ID}`;
    case "apps":
      return `${BASE}/apps`;
    case "insights-quality-calibration":
      return `${BASE}/insights?section=quality`;
  }
}

export function measureLaunchV2(doc: Document = document): LaunchV2Measure {
  const root = doc.documentElement;
  const probes = Array.from(doc.querySelectorAll("header, [data-overflow-probe]"));
  const content = doc.getElementById("content");
  const scrollEl: HTMLElement = content?.parentElement ?? doc.getElementById("main") ?? root;
  return {
    documentOverflow: Math.max(0, root.scrollWidth - root.clientWidth),
    containerOverflows: probes.map((el, index) => {
      const explicit = el.getAttribute("data-overflow-probe");
      const named = explicit !== null && explicit !== "" && explicit !== "true" ? explicit : null;
      return {
        slot: named ?? (el.tagName === "HEADER" ? `topbar-header-${index}` : `probe-${index}`),
        overflow: Math.max(0, el.scrollWidth - el.clientWidth),
      };
    }),
    scrollContainerOverflow: Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth),
  };
}

const QUOTA = {
  usedRp: 750,
  limitRp: 2000,
  sharedRp: 620,
  byokRp: 130,
  rpPerCredit: 20,
  profileVersion: 2,
  profileFrom: "2026-11-01",
  resetOn: "2027-01-01",
};

const USAGE_BODY = {
  month: "2026-12",
  sharedReviews: 12,
  ownReviews: 3,
  sharedBot: "available",
  plan: { id: "pro", name: "Pro" },
  usageBreakdown: { sharedCreditsMicros: 15_000_000, ownCreditsMicros: 1_500_000 },
  quota: QUOTA,
};

function buildBillingBody() {
  return {
    workspaceId: WORKSPACE_REF,
    plan: { id: "pro", name: "Pro" },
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
      balanceMicros: 83_500_000,
      reservedMicros: 0,
      includedRemainingMicros: 83_500_000,
    },
    lowBalanceWarningPercent: 20,
    pendingFreeGrant: null,
    lots: [],
    ledger: [],
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
}

const WORKSPACE_RULES = {
  customRules: "Prefer small, reviewable diffs and explicit error handling.",
  pathIgnoreGlobs: ["dist/**", "vendor/**"],
  targetBranches: ["main", "release/**"],
  outputLanguage: "en",
};

const DEFAULT_POLICY = {
  trigger_mode: "open",
  review_level: "default",
  check_min_score: 80,
  check_pass_verdicts: ["ship it"],
  check_pass_verdicts_readable: true,
  review_drafts: true,
  review_enabled: true,
};

const WORKSPACE_DEFAULTS_BODY = {
  defaults: DEFAULT_POLICY,
  target_count: 3,
};

const targetRow = (targetId: string, repoId: number, name: string, follow: 0 | 1 = 1) => ({
  target_id: targetId,
  repo_id: repoId,
  repo_owner: "synth-labs",
  repo_name: name,
  bot_id: BOT_ID,
  app_name: "Atelier Reviewer App",
  review_enabled: 1,
  follow_workspace_defaults: follow,
  last_reviewed_at: "2026-12-27T12:00:00.000Z",
  reviews_total: 42,
  reviews_7d: 5,
  blocked: false,
  blocked_reason: null,
});

const TARGETS_BODY = {
  targets: [
    targetRow(TARGET_ID, 501, "web"),
    targetRow("tgt_api", 502, "api", 0),
    targetRow("tgt_docs", 503, "docs-site"),
  ],
};

const MCP_TOKENS_BODY = {
  tokens: [
    {
      id: "11111111-1111-4111-8111-111111111111",
      label: "Laptop CLI",
      fingerprint: "sha256:abc123def456",
      scopesJson: '["read"]',
      createdBy: "synth-dana",
      createdAt: "2026-12-20T10:30:00.000Z",
      lastUsedAt: null,
      revokedAt: null,
      revokedBy: null,
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      label: "CI review reader",
      fingerprint: "sha256:999888777666",
      scopesJson: '["read"]',
      createdBy: "synth-dana",
      createdAt: "2026-12-21T09:15:00.000Z",
      lastUsedAt: "2026-12-27T08:15:00.000Z",
      revokedAt: null,
      revokedBy: null,
    },
  ],
};

const MEMBERS_BODY = {
  viewer: { role: "owner" },
  members: [
    { id: "u-owner", github_login: MEMBER_OWNER_LOGIN, role: "owner", created_at: "2026-01-01T00:00:00.000Z" },
    { id: "u-peer", github_login: MEMBER_PEER_LOGIN, role: "member", created_at: "2026-02-01T00:00:00.000Z" },
  ],
  workspace: {
    plan: { id: "pro", name: "Pro" },
    memberLimit: 10,
    reviewAttemptsThisMonth: 14,
    pendingInvites: 0,
  },
};

const usableBot = (id: string, name: string, scope: "owned" | "shared", multiplier: number, used: number) => ({
  id,
  name,
  description: `${name} synthetic fixture`,
  workspace_id: scope === "owned" ? "ws_atelier" : "ws_platform",
  workspace_name: scope === "owned" ? "Atelier Synth" : "Platform Workspace",
  owned: scope === "owned",
  can_manage: scope === "owned",
  scope,
  multiplier,
  month_used_rp: used,
  effective_ceiling: null,
  archived: false,
});

const USABLE_BOTS_BODY = {
  workspace_id: "ws_atelier",
  plan_monthly_rp: null,
  rp_per_credit: 1000,
  shared_bot_allowed: true,
  bots: [
    usableBot(BOT_ID, "Atelier Reviewer", "owned", 1, 1240),
    usableBot("linter-synth", "Nightly Linter", "owned", 2, 380),
    usableBot("docs-scanner", "Platform Docs Scanner", "shared", 4, 90),
  ],
};

const LONG_CHAIN = `${LAUNCH_V2_LONG_SELECTOR},openai/gpt-5.2`;

const BOT_DETAIL_BODY = {
  can_manage: true,
  owned: true,
  archived: false,
  official_workspace: true,
  app: {
    github_app_id: 4803300,
    id: BOT_ID,
    name: "Atelier Reviewer",
    description: "Repository review bot with a primary and fallback model chain.",
    status: "active",
    scope: "owned",
    sandbox_image_id: "omp",
    multiplier: 1,
    monthly_rp: null,
    last_webhook_at: null,
    github_name: "Atelier Reviewer",
    github_slug: "atelier-reviewer",
    github_description: null,
    github_html_url: null,
    github_avatar_url: null,
    github_metadata_synced_at: null,
  },
  installations: [],
  keys: [
    {
      provider: "anthropic",
      keyId: "key-anthropic-1",
      last4: "7f3a",
      updatedAt: "2026-12-20T10:00:00.000Z",
      verifiedAt: "2026-12-20T10:05:00.000Z",
      verifiedStatus: "ok",
    },
    {
      provider: "openai",
      keyId: "key-openai-1",
      last4: "91bc",
      updatedAt: "2026-12-21T10:00:00.000Z",
      verifiedAt: "2026-12-21T10:05:00.000Z",
      verifiedStatus: "ok",
    },
  ],
  model_chain: LONG_CHAIN,
  model_roles: {},
  model_chains: [{ name: "fast-lane", chain: `${LAUNCH_V2_LONG_SELECTOR},anthropic/claude-haiku-4-5` }],
  custom_providers: [],
  configured_providers: [
    {
      kind: "key",
      provider: "anthropic",
      key_id: "key-anthropic-1",
      last4: "7f3a",
      updated_at: "2026-12-20T10:00:00.000Z",
      verified_at: "2026-12-20T10:05:00.000Z",
      verified_status: "ok",
    },
    {
      kind: "key",
      provider: "openai",
      key_id: "key-openai-1",
      last4: "91bc",
      updated_at: "2026-12-21T10:00:00.000Z",
      verified_at: "2026-12-21T10:05:00.000Z",
      verified_status: "ok",
    },
  ],
  provider_catalog_version: "fixture-catalog-v2",
  provider_eligibility: { anthropic: "builtin", openai: "builtin" },
  model_role_ids: [],
  custom_provider_api_ids: [],
  sandbox_images: [{ id: "omp", enabled: true }],
  overview: {
    provider_workspace: "Atelier Synth",
    month_used_rp: 1240,
    plan_monthly_rp: null,
    effective_ceiling: null,
    default_chain: LONG_CHAIN,
    mounted_apps: [{ id: "app-1", github_app_id: 4803300, name: "Atelier Reviewer App" }],
  },
};

const MODEL_GROUPS_BODY = {
  groups: [
    {
      provider: "anthropic",
      source: "verified",
      selectors: [LAUNCH_V2_LONG_SELECTOR, "anthropic/claude-haiku-4-5"],
    },
    { provider: "openai", source: "verified", selectors: ["openai/gpt-5.2"] },
  ],
};

const catalogEntry = (id: string, label: string) => ({
  id,
  label,
  tier: "builtin",
  base_url: null,
  api: null,
  models: [],
  model_limits: {},
  verifiable: true,
  usage_probe: false,
  eligibility: "builtin",
  display_group: "catalog",
});

const PROVIDER_CATALOG_BODY = {
  provider_catalog: [catalogEntry("anthropic", "Anthropic"), catalogEntry("openai", "OpenAI")],
  model_limits_snapshot: "2026-12-01",
};

const availableCard = (id: string, githubAppId: number, name: string, isPlatform: boolean) => ({
  id,
  github_app_id: githubAppId,
  name,
  slug: name.toLowerCase().replace(/\s+/g, "-"),
  avatar_url: null,
  description: `${name} review integration`,
  owner_workspace_name: isPlatform ? "Platform Team" : WORKSPACE_NAME,
  owned: !isPlatform,
  is_platform: isPlatform,
  installation: { state: "installed", next_step: null, confirmed: true, ready_bot_count: 1 },
});

const ownedAppRow = (githubAppId: number, botId: string, name: string) => ({
  github_app_id: githubAppId,
  bot_id: botId,
  owned: true,
  installed: true,
  scope: "owned",
  month: null,
  github_slug: name.toLowerCase().replace(/\s+/g, "-"),
  github_name: name,
  github_avatar_url: null,
  status: "active",
  review_enabled: 1,
  created_by: "synth-dana",
  health: { latest: null, rejected24h: 0 },
});

const APPS_BODY = {
  viewer: { login: "synth-dana", role: "owner" },
  apps: [
    ownedAppRow(4803300, BOT_ID, "Atelier Reviewer App"),
    ownedAppRow(4803301, "linter-synth", "Second Synth App"),
  ],
  available_apps: [
    availableCard("app-platform", 900001, "Platform Inspector", true),
    availableCard("app-owned", 4803300, "Atelier Reviewer App", false),
  ],
  shared_bots: [],
  default_app: { bot_id: BOT_ID, github_app_id: 4803300, platform_app: null },
  month_plan_rp: null,
};

const DAILY_TREND = Array.from({ length: 7 }, (_, index) => ({
  day_start: `2026-12-${String(22 + index).padStart(2, "0")}T00:00:00Z`,
  reviews: 4 + index,
  findings: 6 + index,
}));

const SUMMARY_BODY = {
  window_days: 30,
  reviews_total: 42,
  findings_by_severity: [
    { severity: "must-fix", count: 18 },
    { severity: "should-fix", count: 42 },
    { severity: "nit", count: 30 },
  ],
  verdict_distribution: [
    { verdict: "ship it", count: 24 },
    { verdict: "needs fixes", count: 18 },
  ],
  weekly_trend: [],
  daily_trend: DAILY_TREND,
  findings_distribution: DAILY_TREND.map((row) => ({
    bucket_start: row.day_start,
    granularity: "day",
    by_severity: { "must-fix": 1, "should-fix": 3, "may-fix": 1, nit: 2 },
  })),
  repos: ["synth-labs/web", "synth-labs/api"],
  calibration: {
    reviews_total: 42,
    scored_reviews: 38,
    legacy_v1_reviews: 4,
    confidence_reviews: 38,
    confidence_missing: 0,
    confidence_unrecognized: 0,
    confidence_high: 27,
    confidence_medium: 9,
    confidence_low: 2,
    avg_score_pct: 84.2,
    avg_confidence_pct: 91.5,
    high_confidence_share: 0.71,
    by_calibration_status: { beta: 18, calibrated: 20, legacy_unversioned: 4 },
    dimensions: {
      correctness: { applicable_count: 38, avg_score: 86 },
      security_contracts: { applicable_count: 31, avg_score: 91 },
      spec_alignment: { applicable_count: 0, avg_score: null },
      verification_hygiene: { applicable_count: 27, avg_score: 79 },
    },
    trend: [],
  },
  quality_metrics: {
    total_findings: 90,
    addressed_count: 54,
    dismissed_count: 12,
    open_count: 24,
    addressed_rate: 0.6,
    dismissal_rate: 0.13,
    by_merge_class: {
      "must-fix": { total: 18, addressed: 14, dismissed: 1, open: 3 },
      "should-fix": { total: 42, addressed: 26, dismissed: 5, open: 11 },
      "may-fix": { total: 12, addressed: 6, dismissed: 2, open: 4 },
      nit: { total: 18, addressed: 8, dismissed: 4, open: 6 },
    },
    verified_fix_count: 40,
    non_fix_dismissal_count: 4,
    unverifiable_count: 8,
    unverifiable_by_reason: { sandbox_unavailable: 5, timeout: 3 },
    top_categories: [
      { category: "correctness", count: 34 },
      { category: "security", count: 22 },
      { category: "performance", count: 18 },
      { category: "reliability", count: 15 },
      { category: "style", count: 11 },
      { category: "testing", count: 9 },
    ],
    hotspot_files: [
      { file_path: "src/export/query.ts", repo: "synth-labs/web", total: 14, addressed: 8, open: 6 },
      { file_path: "src/webhooks/handler.ts", repo: "synth-labs/api", total: 11, addressed: 7, open: 4 },
      { file_path: "src/auth/session.ts", repo: "synth-labs/web", total: 9, addressed: 5, open: 4 },
    ],
    total_credit_micros: 18_500_000,
    cost_per_addressed_finding_micros: 342_592,
    by_bot: [
      {
        bot_id: BOT_ID,
        bot_name: "Atelier Reviewer",
        bot_workspace_name: "Atelier Synth",
        bot_scope: "workspace",
        reviews: 28,
        addressed_findings: 36,
        total_credit_micros: 12_000_000,
        cost_per_addressed_finding_micros: 333_333,
      },
      {
        bot_id: "linter-synth",
        bot_name: "Nightly Linter",
        bot_workspace_name: "Atelier Synth",
        bot_scope: "repository",
        reviews: 14,
        addressed_findings: 18,
        total_credit_micros: 6_500_000,
        cost_per_addressed_finding_micros: 361_111,
      },
    ],
  },
};

function buildBoot(config: LaunchV2Config): SpaBoot {
  const signedOut = config.view === "login";
  return {
    locale: config.locale as Locale,
    login: signedOut ? null : "synth-dana",
    name: signedOut ? null : "Synth Dana",
    workspaceRef: WORKSPACE_REF,
    deploymentMode: "saas",
    canCreateApp: true,
    supportGrants: [],
    memberships: [
      {
        id: WORKSPACE_REF,
        slug: WORKSPACE_REF,
        name: WORKSPACE_NAME,
        role: "owner",
        plan: "Pro",
        planId: "pro",
      },
    ],
  };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export function installLaunchV2Environment(search: string): LaunchV2Environment {
  const config = parseLaunchV2Config(search);
  const boot = buildBoot(config);
  const [width, height] = config.viewport.split("x").map(Number);

  window.history.replaceState(null, "", targetUrlForView(config));
  const bootWindow = window as unknown as { __BOOT__?: SpaBoot };
  bootWindow.__BOOT__ = boot;
  clearQueryCache();

  document.documentElement.dataset.theme = config.theme;
  document.documentElement.dataset.surface = "workspace";
  document.documentElement.dataset.viewport = config.viewport;
  document.documentElement.dataset.harnessReady = "false";
  document.documentElement.lang = config.locale === "zh_CN" ? "zh-CN" : "en";
  try {
    window.localStorage.setItem("mstar-theme", config.theme);
    window.localStorage.setItem("mstar.dashboard.theme", config.theme);
  } catch {
    // Storage unavailable: data-theme already carries the choice.
  }
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });

  const unmatchedRequests: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    const path = new URL(raw, "http://127.0.0.1").pathname;
    if (path.endsWith("/api/settings/review-usage")) return json(USAGE_BODY);
    if (path.endsWith("/api/settings/bot-pr-policy")) {
      return json({ mode: "allow_list", allowlist: ["renovate[bot]"] });
    }
    if (path.endsWith("/api/settings/rerun-badge")) return json({ suppressPublicRepoBadge: false });
    if (path.endsWith("/api/targets/all")) return json(WORKSPACE_DEFAULTS_BODY);
    if (path.endsWith("/api/settings/review-rules")) return json(WORKSPACE_RULES);
    if (/\/api\/targets\/[^/]+\/review-rules$/.test(path)) {
      return json({
        target: {
          target_id: TARGET_ID,
          workspace_id: "ws_atelier",
          repo_owner: "synth-labs",
          repo_name: "web",
        },
        effective: WORKSPACE_RULES,
        defaults: WORKSPACE_RULES,
        overrides: {
          customRules: false,
          pathIgnoreGlobs: false,
          targetBranches: false,
          outputLanguage: false,
        },
      });
    }
    if (path.endsWith("/api/settings/mcp-tokens")) return json(MCP_TOKENS_BODY);
    if (path.endsWith("/api/members/invites")) return json({ invites: [] });
    if (path.endsWith("/api/members")) return json(MEMBERS_BODY);
    if (path.endsWith("/api/billing/catalog")) return json({ plans: [], packs: [] });
    if (path.includes("/api/billing/ledger") || path.includes("/api/billing/lots")) {
      return json({ items: [], nextCursor: null });
    }
    if (path.endsWith("/api/billing")) return json(buildBillingBody());
    if (path.endsWith("/api/pull-requests")) return json({ pull_requests: [], repos: [] });
    if (path.endsWith("/api/targets")) {
      return json(config.view === "pr-queue-empty" ? { targets: [] } : TARGETS_BODY);
    }
    if (path.includes("/api/provider-catalog")) return json(PROVIDER_CATALOG_BODY);
    if (path.endsWith(`/api/review-bots/${BOT_ID}/models`)) return json(MODEL_GROUPS_BODY);
    if (path.endsWith(`/api/review-bots/${BOT_ID}/bot`)) return json(BOT_DETAIL_BODY);
    if (path.endsWith("/api/review-bots")) return json(USABLE_BOTS_BODY);
    if (path.endsWith("/api/apps")) return json(APPS_BODY);
    if (path.includes("/api/insights/summary")) return json(SUMMARY_BODY);
    if (path.includes("/feedback/candidates")) return json({ path_ignore: [], custom_rule: [] });
    if (path.endsWith("/feedback")) return json({ items: [] });
    unmatchedRequests.push(`${init?.method ?? "GET"} ${path}`);
    return json({});
  }) as typeof fetch;

  const prevWindowFetch = window.fetch;
  const prevGlobalFetch = globalThis.fetch;
  window.fetch = fetchImpl;
  globalThis.fetch = fetchImpl;

  window.__DASHBOARD_LAUNCH_V2_HARNESS__ = {
    config,
    measure: () => measureLaunchV2(),
    unmatchedRequests,
    ready: false,
  };

  return {
    config,
    boot,
    unmatchedRequests,
    restore() {
      window.fetch = prevWindowFetch;
      globalThis.fetch = prevGlobalFetch;
      delete window.__DASHBOARD_LAUNCH_V2_HARNESS__;
      delete document.documentElement.dataset.harnessReady;
    },
  };
}

function activePageTabText(doc: Document): string {
  return (
    doc.querySelector('[role="tablist"] [role="tab"][data-state="active"]')?.textContent?.trim() ?? ""
  );
}

function tabEvents(): Event[] {
  const pointer = (type: string) =>
    new window.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) =>
    new window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  return [
    pointer("pointerdown"),
    mouse("mousedown"),
    pointer("pointerup"),
    mouse("mouseup"),
    mouse("click"),
  ];
}

export function chainEditorRemoveButtons(
  locale: Locale,
  doc: Document = document,
): HTMLButtonElement[] {
  const editor = doc.querySelector('[data-slot="bot-chains-editor"]');
  if (editor === null) return [];
  return Array.from(editor.querySelectorAll("li")).flatMap((li) => {
    const button = Array.from(li.querySelectorAll("button")).find(
      (candidate) => candidate.textContent?.trim() === t(locale, "settings.remove"),
    );
    return button instanceof HTMLButtonElement ? [button] : [];
  });
}

export function scenarioDomReady(config: LaunchV2Config): boolean {
  const doc = document;
  const locale = config.locale;
  switch (config.view) {
    case "login":
      return (
        doc.querySelector('form[action="/dashboard/login"]') !== null &&
        (doc.querySelector("h1, [data-slot=\"card-title\"]")?.textContent ?? "").includes(
          t(locale, "login.title"),
        )
      );
    case "home":
      return doc.querySelector('[data-slot="home-summary-card"]') !== null &&
        (doc.body.textContent ?? "").includes(t(locale, "home.enterDashboard"));
    case "pr-queue-empty":
      return (
        doc.querySelector('[data-slot="zero-repo-onboarding"]') !== null &&
        (doc.querySelector('[data-slot="zero-repo-onboarding"]')?.textContent ?? "").includes(
          "Morning Star Inspector",
        )
      );
    case "settings-plan-usage":
      return (
        activePageTabText(doc) === t(locale, "workspace.tabPlanUsage") &&
        doc.querySelector('[data-slot="plan-usage-hero"]') !== null
      );
    case "settings-billing":
      return (
        activePageTabText(doc) === t(locale, "workspace.tabBilling") &&
        doc.querySelector('[data-slot="workspace-billing-tab"]') !== null &&
        doc.querySelector('[data-slot="billing-banner"]') === null
      );
    case "settings-policy": {
      const panel = doc.querySelector('[data-slot="workspace-review-policy"]');
      return (
        activePageTabText(doc) === t(locale, "workspace.tabReviewPolicy") &&
        panel !== null &&
        panel.querySelector('[data-slot="workspace-behavior-policy"]') !== null
      );
    }
    case "settings-mcp": {
      const panel = doc.querySelector('[data-slot="workspace-mcp-panel"]');
      return (
        activePageTabText(doc) === t(locale, "workspace.tabMcp") &&
        panel !== null &&
        (panel.textContent ?? "").includes("Laptop CLI") &&
        panel.querySelector('[data-slot="mcp-token-load-error"]') === null
      );
    }
    case "settings-members": {
      const panel = doc.querySelector('[role="tabpanel"][data-state="active"]');
      const text = panel?.textContent ?? "";
      return (
        activePageTabText(doc) === t(locale, "workspace.tabMembers") &&
        text.includes(MEMBER_OWNER_LOGIN) &&
        text.includes(MEMBER_PEER_LOGIN)
      );
    }
    case "settings-general": {
      const panel = doc.querySelector('[data-slot="workspace-configuration"]');
      return (
        activePageTabText(doc) === t(locale, "workspace.tabConfiguration") &&
        panel !== null &&
        panel.querySelector('[data-slot="workspace-danger-zone"] button[data-variant="destructive-outline"]') !==
          null &&
        (panel.textContent ?? "").includes(WORKSPACE_NAME)
      );
    }
    case "bot-detail": {
      const chainValue = doc.querySelector('[data-slot="bot-default-chain-value"]')?.textContent ?? "";
      return (
        activePageTabText(doc) === t(locale, "botDetail.tab.overview") &&
        doc.querySelector('[data-slot="bot-detail-tab-header"] [data-slot="tabs-list"][data-variant="line"]') !==
          null &&
        doc.querySelector('[data-slot="bot-overview-grid"]') !== null &&
        chainValue.includes("→")
      );
    }
    case "bot-chains": {
      if (activePageTabText(doc) !== t(locale, "botDetail.tab.config")) return false;
      const removes = chainEditorRemoveButtons(locale, doc);
      return (
        removes.length >= 2 &&
        (doc.querySelector('[data-slot="bot-chains-editor"]')?.textContent ?? "").includes(
          LAUNCH_V2_LONG_SELECTOR,
        )
      );
    }
    case "apps":
      return (
        doc.querySelectorAll('[data-slot="available-app-card"]').length === 2 &&
        doc.querySelector('[data-slot="default-app"] input[role="combobox"]') !== null &&
        doc.querySelector('[role="tab"]') === null &&
        (doc.body.textContent ?? "").includes("Second Synth App") &&
        (doc.body.textContent ?? "").includes(t(locale, "apps.appId", { id: 4803300 }))
      );
    case "insights-quality-calibration":
      return (
        doc.querySelector('[data-section="quality"]')?.getAttribute("aria-selected") === "true" &&
        doc.querySelector('[data-slot="insights-quality"]') !== null &&
        doc.querySelector('[data-slot="insights-quality-hotspots"]') !== null
      );
  }
}

function HarnessController({ config }: { config: LaunchV2Config }) {
  useEffect(() => {
    let stopped = false;
    let mcpClicks = 0;
    let lastConfigClickAt = 0;
    let openedEditor = false;
    let timer = 0;
    const tick = () => {
      if (stopped) return;
      if (config.view === "settings-mcp" && mcpClicks < 5) {
        const panel = document.querySelector('[data-slot="workspace-mcp-panel"]');
        if (panel && !(panel.textContent ?? "").includes("Laptop CLI")) {
          const loadButton = Array.from(panel.querySelectorAll("button")).find(
            (button) =>
              button.textContent?.trim() === t(config.locale, "workspace.mcpTokensLoadAction") &&
              !button.disabled,
          );
          if (loadButton instanceof HTMLButtonElement) {
            mcpClicks += 1;
            loadButton.click();
          }
        }
      }
      if (config.view === "bot-chains") {
        const configTab = Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]')).find(
          (node) => node.textContent?.trim() === t(config.locale, "botDetail.tab.config"),
        );
        if (configTab !== undefined && configTab.getAttribute("data-state") !== "active") {
          const now = Date.now();
          if (now - lastConfigClickAt > 200) {
            lastConfigClickAt = now;
            for (const event of tabEvents()) configTab.dispatchEvent(event);
          }
        } else if (!openedEditor) {
          const row = document.querySelector('[data-setting="model-chain-fast-lane"]');
          const editButton =
            row?.querySelector<HTMLButtonElement>('[data-slot="settings-row-edit"]') ??
            document.querySelector<HTMLButtonElement>(
              '[data-slot="bot-chains-editor"] [data-slot="settings-row-edit"]',
            );
          if (editButton && !editButton.disabled) {
            openedEditor = true;
            editButton.click();
          }
        }
      }
      if (scenarioDomReady(config)) {
        if (window.__DASHBOARD_LAUNCH_V2_HARNESS__) {
          window.__DASHBOARD_LAUNCH_V2_HARNESS__.ready = true;
        }
        document.documentElement.dataset.harnessReady = "true";
        return;
      }
      timer = window.setTimeout(tick, 25);
    };
    timer = window.setTimeout(tick, 0);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [config]);
  return null;
}

export function LaunchV2HarnessApp({ boot, config }: { boot: SpaBoot; config: LaunchV2Config }) {
  const pathname = window.location.pathname;
  let body: ReactNode;
  switch (config.view) {
    case "login":
      body = <LoginPage boot={boot} />;
      break;
    case "home":
      body = <HomePage boot={boot} />;
      break;
    case "pr-queue-empty":
      body = <PrQueuePage boot={boot} />;
      break;
    case "settings-plan-usage":
    case "settings-billing":
    case "settings-policy":
    case "settings-mcp":
    case "settings-members":
    case "settings-general":
      body = <WorkspaceSettingsPage boot={boot} />;
      break;
    case "bot-detail":
    case "bot-chains":
      body = <BotDetailPage boot={boot} botId={BOT_ID} />;
      break;
    case "apps":
      body = <AppsPage boot={boot} />;
      break;
    case "insights-quality-calibration":
      body = <InsightsPage boot={boot} />;
      break;
  }

  if (config.view === "login" || config.view === "home") {
    return (
      <div data-overflow-probe="standalone-surface" className="min-w-0">
        {body}
        <HarnessController config={config} />
      </div>
    );
  }

  return (
    <Layout boot={boot} pathname={pathname} flash={null}>
      <div data-overflow-probe="view-content" className="flex min-w-0 flex-col gap-4">
        <div data-overflow-probe="page-body" className="min-w-0">
          {body}
        </div>
        <HarnessController config={config} />
      </div>
    </Layout>
  );
}

if (typeof document !== "undefined" && document.getElementById("harness-root") !== null) {
  const env = installLaunchV2Environment(window.location.search);
  void initLocaleMessages(env.boot.locale, "workspace").then(() => {
    const container = document.getElementById("harness-root")!;
    createRoot(container).render(<LaunchV2HarnessApp boot={env.boot} config={env.config} />);
  });
}
