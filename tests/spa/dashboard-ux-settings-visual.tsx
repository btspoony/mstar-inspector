import { useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { initLocaleMessages, t, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { clearQueryCache } from "../../src/spa/query-cache";
import { PageHeader } from "../../src/spa/components/PageHeader";
import { AppsPage } from "../../src/spa/pages/AppsPage";
import { BotDetailPage } from "../../src/spa/pages/BotDetailPage";
import { BotsPage } from "../../src/spa/pages/BotsPage";
import { ReviewRulesCard } from "../../src/spa/pages/ReviewRulesCard";
import { TargetDetailPage, TargetsPage } from "../../src/spa/pages/TargetsPage";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";

export const DASHBOARD_UX_SETTINGS_VIEWS = [
  "settings-plan",
  "settings-review-policy",
  "settings-mcp",
  "settings-members",
  "settings-general",
  "repos",
  "repo-settings",
  "review-rules",
  "bot-detail",
  "bots",
  "apps",
] as const;
export type DashboardUxSettingsView = (typeof DASHBOARD_UX_SETTINGS_VIEWS)[number];

export const DASHBOARD_UX_SETTINGS_THEMES = ["dark", "light"] as const;
export type DashboardUxSettingsTheme = (typeof DASHBOARD_UX_SETTINGS_THEMES)[number];

export const DASHBOARD_UX_SETTINGS_LOCALES = ["en", "zh_CN"] as const;
export type DashboardUxSettingsLocale = (typeof DASHBOARD_UX_SETTINGS_LOCALES)[number];

export const DASHBOARD_UX_SETTINGS_VIEWPORTS = ["1440x900", "375x812"] as const;
export type DashboardUxSettingsViewport = (typeof DASHBOARD_UX_SETTINGS_VIEWPORTS)[number];

export type DashboardUxSettingsConfig = {
  view: DashboardUxSettingsView;
  theme: DashboardUxSettingsTheme;
  locale: DashboardUxSettingsLocale;
  viewport: DashboardUxSettingsViewport;
};

export type DashboardUxSettingsScenarioEntry = DashboardUxSettingsConfig & { search: string };

export type DashboardUxSettingsMeasure = {
  documentOverflow: number;
  containerOverflows: Array<{ slot: string; overflow: number }>;
};

export type DashboardUxSettingsEnvironment = {
  config: DashboardUxSettingsConfig;
  boot: SpaBoot;
  unmatchedRequests: string[];
  restore: () => void;
};

declare global {
  interface Window {
    __DASHBOARD_UX_SETTINGS_HARNESS__?: {
      config: DashboardUxSettingsConfig;
      measure: () => DashboardUxSettingsMeasure;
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

const pick = <T extends string>(raw: string | null, allowed: readonly T[], fallback: T): T =>
  raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;

export function parseDashboardUxSettingsConfig(search: string): DashboardUxSettingsConfig {
  const params = new URLSearchParams(search);
  return {
    view: pick(params.get("view"), DASHBOARD_UX_SETTINGS_VIEWS, "settings-plan"),
    theme: pick(params.get("theme"), DASHBOARD_UX_SETTINGS_THEMES, "dark"),
    locale: pick(params.get("locale"), DASHBOARD_UX_SETTINGS_LOCALES, "en"),
    viewport: pick(params.get("viewport"), DASHBOARD_UX_SETTINGS_VIEWPORTS, "1440x900"),
  };
}

function searchFor(config: DashboardUxSettingsConfig): string {
  const params = new URLSearchParams({
    view: config.view,
    theme: config.theme,
    locale: config.locale,
    viewport: config.viewport,
  });
  return `?${params.toString()}`;
}

export const DASHBOARD_UX_SETTINGS_SCENARIO_TABLE: readonly DashboardUxSettingsScenarioEntry[] =
  DASHBOARD_UX_SETTINGS_VIEWS.flatMap((view) =>
    DASHBOARD_UX_SETTINGS_THEMES.flatMap((theme) =>
      DASHBOARD_UX_SETTINGS_LOCALES.flatMap((locale) =>
        DASHBOARD_UX_SETTINGS_VIEWPORTS.map((viewport) => {
          const config: DashboardUxSettingsConfig = { view, theme, locale, viewport };
          return { ...config, search: searchFor(config) };
        }),
      ),
    ),
  );

export function targetUrlForView(config: DashboardUxSettingsConfig): string {
  switch (config.view) {
    case "settings-plan":
      return `${BASE}/settings?tab=plan-usage`;
    case "settings-review-policy":
      return `${BASE}/settings?tab=review-policy`;
    case "settings-mcp":
      return `${BASE}/settings?tab=mcp`;
    case "settings-members":
      return `${BASE}/settings?tab=members`;
    case "settings-general":
      return `${BASE}/settings?tab=configuration`;
    case "repos":
      return `${BASE}/repos`;
    case "repo-settings":
      return `${BASE}/repos/${TARGET_ID}?tab=settings`;
    case "review-rules":
      return `${BASE}/settings?tab=review-policy`;
    case "bot-detail":
      return `${BASE}/bots/${BOT_ID}`;
    case "bots":
      return `${BASE}/bots`;
    case "apps":
      return `${BASE}/apps`;
  }
}

export function measureDashboardUxSettings(doc: Document = document): DashboardUxSettingsMeasure {
  const root = doc.documentElement;
  const probes = Array.from(doc.querySelectorAll("header, [data-overflow-probe]"));
  return {
    documentOverflow: Math.max(0, root.scrollWidth - root.clientWidth),
    containerOverflows: probes.map((el, index) => {
      const explicit = el.getAttribute("data-overflow-probe");
      const named = explicit !== null && explicit !== "" && explicit !== "true" ? explicit : null;
      const slot =
        named ??
        (el.tagName === "HEADER"
          ? "topbar-header"
          : (el.getAttribute("data-slot") ?? `probe-${index}`));
      return { slot, overflow: Math.max(0, el.scrollWidth - el.clientWidth) };
    }),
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

const BILLING_BODY = {
  workspaceId: "ws_atelier",
  plan: { id: "pro", name: "Pro" },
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
  lots: [],
  ledger: [],
  updatedAt: "2026-12-16T00:00:00.000Z",
};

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

const TARGET_DETAIL_BODY = {
  target: {
    target_id: TARGET_ID,
    repo_owner: "synth-labs",
    repo_name: "web",
    app_name: "Atelier Reviewer App",
    app_id: 101,
    app_avatar_url: null,
    review_enabled: 1,
    follow_workspace_defaults: 1,
    review_drafts: 1,
  },
  effective: {
    trigger_mode: "open",
    review_level: "deep",
    check_min_score: 80,
    check_pass_verdicts: ["ship it"],
    check_pass_verdicts_readable: true,
    review_drafts: true,
    review_enabled: true,
  },
  defaults: DEFAULT_POLICY,
  overrides: {
    trigger_mode: false,
    review_level: true,
    check_min_score: false,
    check_pass_verdicts: false,
    review_drafts: false,
    review_enabled: false,
  },
};

const targetRow = (
  targetId: string,
  repoId: number,
  name: string,
  follow: 0 | 1 = 1,
) => ({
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
    {
      id: "u-owner",
      github_login: MEMBER_OWNER_LOGIN,
      role: "owner",
      created_at: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "u-peer",
      github_login: MEMBER_PEER_LOGIN,
      role: "member",
      created_at: "2026-02-01T00:00:00.000Z",
    },
  ],
  workspace: {
    plan: { id: "pro", name: "Pro" },
    memberLimit: 10,
    reviewAttemptsThisMonth: 14,
    pendingInvites: 0,
  },
};

const usableBot = (
  id: string,
  name: string,
  scope: "owned" | "shared",
  multiplier: number,
  used: number,
) => ({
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
    usableBot("bot-synth", "Atelier Reviewer", "owned", 1, 1240),
    usableBot("bot-linter", "Nightly Linter", "owned", 2, 380),
    usableBot("bot-shared-docs", "Platform Docs Scanner", "shared", 4, 90),
  ],
};

const BOT_DETAIL_BODY = {
  can_manage: true,
  owned: true,
  archived: false,
  official_workspace: true,
  app: {
    github_app_id: 4803300,
    id: BOT_ID,
    name: "Atelier Reviewer",
    description: "Synthetic repository review bot for visual matrix checks.",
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
  model_chain: "anthropic/claude-sonnet-4,openai/gpt-5.2",
  model_roles: {},
  model_chains: [],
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
  provider_catalog_version: "fixture-catalog-u4",
  provider_eligibility: { anthropic: "builtin", openai: "builtin" },
  model_role_ids: [],
  custom_provider_api_ids: [],
  sandbox_images: [{ id: "omp", enabled: true }],
  overview: {
    provider_workspace: "Atelier Synth",
    month_used_rp: 1240,
    plan_monthly_rp: null,
    effective_ceiling: null,
    default_chain: "anthropic/claude-sonnet-4,openai/gpt-5.2",
    mounted_apps: [{ id: "app-1", github_app_id: 4803300, name: "Atelier Reviewer App" }],
  },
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

const availableCard = (
  id: string,
  githubAppId: number,
  name: string,
  isPlatform: boolean,
) => ({
  id,
  github_app_id: githubAppId,
  name,
  slug: name.toLowerCase().replace(/\s+/g, "-"),
  avatar_url: null,
  description: `${name} review integration`,
  owner_workspace_name: isPlatform ? "Platform" : WORKSPACE_NAME,
  owned: !isPlatform,
  is_platform: isPlatform,
  installation: { state: "installed", next_step: null, confirmed: true, ready_bot_count: 1 },
});

const ownedAppRow = (
  githubAppId: number,
  botId: string,
  name: string,
) => ({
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
    ownedAppRow(4803300, "bot-synth", "Atelier Reviewer App"),
    ownedAppRow(4803301, "bot-linter", "Second Synth App"),
  ],
  available_apps: [
    availableCard("app-platform", 900001, "Platform Inspector", true),
    availableCard("app-owned", 4803300, "Atelier Reviewer App", false),
  ],
  shared_bots: [],
  default_app: { bot_id: "bot-synth", github_app_id: 4803300, platform_app: null },
  month_plan_rp: null,
};

function buildBoot(config: DashboardUxSettingsConfig): SpaBoot {
  return {
    locale: config.locale as Locale,
    login: "synth-dana",
    name: "Synth Dana",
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

export function installDashboardUxSettingsEnvironment(search: string): DashboardUxSettingsEnvironment {
  const config = parseDashboardUxSettingsConfig(search);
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
    if (path.endsWith("/api/billing/catalog")) return json({ plans: [] });
    if (path.endsWith("/api/billing")) return json(BILLING_BODY);
    if (path.includes("/api/billing/ledger") || path.includes("/api/billing/lots")) {
      return json({ items: [], nextCursor: null });
    }
    if (path.endsWith("/api/pull-requests")) return json({ pull_requests: [], repos: [] });
    if (path.endsWith("/api/targets")) return json(TARGETS_BODY);
    if (path.endsWith(`/api/targets/${TARGET_ID}`)) return json(TARGET_DETAIL_BODY);
    if (path.includes("/api/provider-catalog")) return json(PROVIDER_CATALOG_BODY);
    if (path.endsWith(`/api/review-bots/${BOT_ID}/models`)) return json({ groups: [] });
    if (path.endsWith(`/api/review-bots/${BOT_ID}/bot`)) return json(BOT_DETAIL_BODY);
    if (path.endsWith("/api/review-bots")) return json(USABLE_BOTS_BODY);
    if (path.endsWith("/api/apps")) return json(APPS_BODY);
    unmatchedRequests.push(`${init?.method ?? "GET"} ${path}`);
    return json({ error: "unmatched visual fixture path" }, 404);
  }) as typeof fetch;

  const prevWindowFetch = window.fetch;
  const prevGlobalFetch = globalThis.fetch;
  window.fetch = fetchImpl;
  globalThis.fetch = fetchImpl;

  window.__DASHBOARD_UX_SETTINGS_HARNESS__ = {
    config,
    measure: () => measureDashboardUxSettings(),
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
      delete window.__DASHBOARD_UX_SETTINGS_HARNESS__;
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
    new PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) => new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  return [
    pointer("pointerdown"),
    mouse("mousedown"),
    pointer("pointerup"),
    mouse("mouseup"),
    mouse("click"),
  ];
}

export function scenarioDomReady(config: DashboardUxSettingsConfig): boolean {
  const doc = document;
  const locale = config.locale;
  switch (config.view) {
    case "settings-plan":
      return (
        activePageTabText(doc) === t(locale, "workspace.tabPlanUsage") &&
        doc.querySelector('[data-slot="plan-usage-hero"]') !== null
      );
    case "settings-review-policy": {
      const panel = doc.querySelector('[data-slot="workspace-review-policy"]');
      if (activePageTabText(doc) !== t(locale, "workspace.tabReviewPolicy") || panel === null) return false;
      const policyRows = panel.querySelectorAll('[data-slot="repo-config-row"]').length;
      const summaryRows = panel.querySelectorAll('[data-slot="settings-row"]').length;
      return (
        policyRows === 5 &&
        summaryRows === 6 &&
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
        panel.querySelector('[data-slot="workspace-danger-zone"]') !== null &&
        (panel.textContent ?? "").includes(WORKSPACE_NAME)
      );
    }
    case "repos":
      return (
        doc.querySelector(`a[href="${BASE}/repos/${TARGET_ID}"]`) !== null &&
        doc.querySelectorAll(`a[href^="${BASE}/repos/"]`).length >= 3 &&
        doc.querySelector('a[href*="/repos/all"]') === null
      );
    case "repo-settings": {
      const tabs = [...doc.querySelectorAll('[role="tab"]')].map((el) => el.textContent?.trim());
      return (
        tabs.includes(t(locale, "targets.settings.heading")) &&
        tabs.includes(t(locale, "targets.connection.heading")) &&
        activePageTabText(doc) === t(locale, "targets.settings.heading") &&
        doc.querySelectorAll('[data-slot="repo-config-row"]').length === 5 &&
        doc.querySelectorAll('[data-slot="review-rules-card"] [data-slot="settings-row"]').length === 4
      );
    }
    case "review-rules": {
      const card = doc.querySelector('[data-slot="review-rules-card"]');
      return (
        card !== null &&
        card.querySelectorAll('[data-slot="settings-row"]').length === 4 &&
        card.querySelector('[data-slot="settings-row-editor"]') === null
      );
    }
    case "bot-detail": {
      const chainValue = doc.querySelector('[data-slot="bot-default-chain-value"]')?.textContent ?? "";
      const summaries = doc.querySelectorAll('[data-slot="providers-summary"]');
      const manageButtons = [...doc.querySelectorAll('[data-slot="providers-manage"]')];
      return (
        doc.querySelector('[data-slot="bot-default-chain"]') !== null &&
        doc.querySelector('[data-slot="bot-default-chain"] button') === null &&
        chainValue.includes("→") &&
        activePageTabText(doc) === t(locale, "botDetail.tab.config") &&
        summaries.length === 2 &&
        manageButtons.length === 2 &&
        manageButtons.every((button) => button.getAttribute("aria-expanded") === "false") &&
        doc.querySelector('[data-slot="providers-keys"]') === null
      );
    }
    case "bots": {
      const groups = [...doc.querySelectorAll('[data-slot="table-group-row"]')].map(
        (el) => el.textContent ?? "",
      );
      const text = doc.body.textContent ?? "";
      return (
        groups.length === 2 &&
        (groups[0] ?? "").includes(t(locale, "bots.list.ownedSection")) &&
        (groups[1] ?? "").includes(t(locale, "bots.list.sharedSection")) &&
        text.includes("Atelier Reviewer") &&
        text.includes("Platform Docs Scanner")
      );
    }
    case "apps":
      return (
        doc.querySelectorAll('[data-slot="available-app-card"]').length === 2 &&
        doc.querySelector('[data-slot="default-app"] input[role="combobox"]') !== null &&
        doc.querySelector('[role="tab"]') === null &&
        (doc.body.textContent ?? "").includes("Second Synth App")
      );
  }
}

function HarnessController({ config }: { config: DashboardUxSettingsConfig }) {
  useEffect(() => {
    let stopped = false;
    let configClicks = 0;
    let mcpLoads = 0;
    let timer = 0;
    const tick = () => {
      if (stopped) return;
      if (config.view === "settings-mcp" && mcpLoads < 3) {
        const panel = document.querySelector('[data-slot="workspace-mcp-panel"]');
        const loadButton = [...(panel?.querySelectorAll("button") ?? [])].find(
          (button) => button.textContent?.trim() === t(config.locale, "workspace.mcpTokensLoadAction"),
        );
        if (loadButton !== undefined && loadButton instanceof HTMLButtonElement && !loadButton.disabled) {
          mcpLoads += 1;
          loadButton.click();
        }
      }
      if (config.view === "bot-detail" && configClicks < 6) {
        const trigger = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find(
          (node) => node.textContent?.trim() === t(config.locale, "botDetail.tab.config"),
        );
        if (
          trigger !== undefined &&
          trigger.getAttribute("data-state") !== "active"
        ) {
          configClicks += 1;
          for (const event of tabEvents()) trigger.dispatchEvent(event);
        }
      }
      if (scenarioDomReady(config)) {
        if (window.__DASHBOARD_UX_SETTINGS_HARNESS__) {
          window.__DASHBOARD_UX_SETTINGS_HARNESS__.ready = true;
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

export function DashboardUxSettingsHarnessApp({
  boot,
  config,
}: {
  boot: SpaBoot;
  config: DashboardUxSettingsConfig;
}) {
  const pathname = window.location.pathname;
  const locale = config.locale;
  let body: ReactNode;
  switch (config.view) {
    case "settings-plan":
    case "settings-review-policy":
    case "settings-mcp":
    case "settings-members":
    case "settings-general":
      body = <WorkspaceSettingsPage boot={boot} />;
      break;
    case "repos":
      body = <TargetsPage boot={boot} />;
      break;
    case "repo-settings":
      body = <TargetDetailPage boot={boot} targetId={TARGET_ID} />;
      break;
    case "review-rules":
      body = (
        <div className="flex min-w-0 flex-col gap-4">
          <PageHeader title={t(locale, "workspace.tabReviewPolicy")} />
          <div
            data-overflow-probe="review-rules-card"
            className="min-w-0 rounded-lg border border-(--border-default) bg-(--surface-card) p-4"
          >
            <ReviewRulesCard locale={locale} mode="workspace" canManage />
          </div>
        </div>
      );
      break;
    case "bot-detail":
      body = <BotDetailPage boot={boot} botId={BOT_ID} />;
      break;
    case "bots":
      body = <BotsPage boot={boot} />;
      break;
    case "apps":
      body = <AppsPage boot={boot} />;
      break;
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
  const env = installDashboardUxSettingsEnvironment(window.location.search);
  void initLocaleMessages(env.boot.locale, "workspace").then(() => {
    const container = document.getElementById("harness-root")!;
    createRoot(container).render(
      <DashboardUxSettingsHarnessApp boot={env.boot} config={env.config} />,
    );
  });
}
