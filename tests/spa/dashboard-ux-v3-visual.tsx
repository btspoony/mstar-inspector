import { useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { initLocaleMessages, t, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { InsightsPage } from "../../src/spa/pages/InsightsPage";
import { BotDetailPage } from "../../src/spa/pages/BotDetailPage";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { clearQueryCache } from "../../src/spa/query-cache";

export const DASHBOARD_UX_V3_VIEWS = [
  "insights-trends",
  "insights-quality",
  "insights-usage",
  "mcp",
  "bot-detail",
  "bot-chains",
] as const;
export type DashboardUxV3View = (typeof DASHBOARD_UX_V3_VIEWS)[number];

export const DASHBOARD_UX_V3_THEMES = ["dark", "light"] as const;
export type DashboardUxV3Theme = (typeof DASHBOARD_UX_V3_THEMES)[number];

export const DASHBOARD_UX_V3_LOCALES = ["en", "zh_CN"] as const;
export type DashboardUxV3Locale = (typeof DASHBOARD_UX_V3_LOCALES)[number];

export const DASHBOARD_UX_V3_VIEWPORTS = ["1440x900", "375x812"] as const;
export type DashboardUxV3Viewport = (typeof DASHBOARD_UX_V3_VIEWPORTS)[number];

export type DashboardUxV3Config = {
  view: DashboardUxV3View;
  theme: DashboardUxV3Theme;
  locale: DashboardUxV3Locale;
  viewport: DashboardUxV3Viewport;
};

export type DashboardUxV3ScenarioEntry = DashboardUxV3Config & { search: string };

export type DashboardUxV3ChainRow = {
  id: string;
  title: string;
  isDefault: boolean;
  removable: boolean;
  hasEdit: boolean;
  models: string;
};

export type DashboardUxV3ChainValidation = {
  open: boolean;
  inputValue: string;
  ariaInvalid: string | null;
  role: string | null;
  message: string;
  ruleText: string;
  saveDisabled: boolean | null;
};

export type DashboardUxV3Measure = {
  documentOverflow: number;
  containerOverflows: Array<{ slot: string; overflow: number }>;
  metricCellCount: number;
  metricCentered: boolean;
  insightsToolbarSameRow: boolean | null;
  insightsTabCount: number;
  activeInsightsSection: string | null;
  urlSection: string | null;
  surfaceCardBoxes: number;
  mcpSettingsCards: number;
  chainRows: DashboardUxV3ChainRow[];
  defaultRowRemovable: boolean | null;
  firstChainRowIsDefault: boolean;
  chainValidation: DashboardUxV3ChainValidation | null;
  botHeaderReadOnly: boolean;
  quotaCapInputWide: boolean | null;
};

export type DashboardUxV3Environment = {
  config: DashboardUxV3Config;
  boot: SpaBoot;
  unmatchedRequests: string[];
  restore: () => void;
};

declare global {
  interface Window {
    __DASHBOARD_UX_V3_HARNESS__?: {
      config: DashboardUxV3Config;
      measure: () => DashboardUxV3Measure;
      ready: boolean;
      unmatchedRequests: string[];
    };
  }
}

const WORKSPACE_REF = "atelier-synth";
const WORKSPACE_NAME = "Atelier Synth Workspace";
const BASE = `/dashboard/${WORKSPACE_REF}`;
export const DASHBOARD_UX_V3_BOT_ID = "bot-synth-v3";
export const DASHBOARD_UX_V3_NAMED_CHAINS = ["deep", "fast-triage"] as const;

const pick = <T extends string>(raw: string | null, allowed: readonly T[], fallback: T): T =>
  raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;

export function parseDashboardUxV3Config(search: string): DashboardUxV3Config {
  const params = new URLSearchParams(search);
  return {
    view: pick(params.get("view"), DASHBOARD_UX_V3_VIEWS, "insights-trends"),
    theme: pick(params.get("theme"), DASHBOARD_UX_V3_THEMES, "dark"),
    locale: pick(params.get("locale"), DASHBOARD_UX_V3_LOCALES, "en"),
    viewport: pick(params.get("viewport"), DASHBOARD_UX_V3_VIEWPORTS, "1440x900"),
  };
}

function searchFor(config: DashboardUxV3Config): string {
  return `?${new URLSearchParams({
    view: config.view,
    theme: config.theme,
    locale: config.locale,
    viewport: config.viewport,
  }).toString()}`;
}

export const DASHBOARD_UX_V3_SCENARIO_TABLE: readonly DashboardUxV3ScenarioEntry[] =
  DASHBOARD_UX_V3_VIEWS.flatMap((view) =>
    DASHBOARD_UX_V3_THEMES.flatMap((theme) =>
      DASHBOARD_UX_V3_LOCALES.flatMap((locale) =>
        DASHBOARD_UX_V3_VIEWPORTS.map((viewport) => {
          const config: DashboardUxV3Config = { view, theme, locale, viewport };
          return { ...config, search: searchFor(config) };
        }),
      ),
    ),
  );

export function targetUrlForV3View(config: DashboardUxV3Config): string {
  switch (config.view) {
    case "insights-trends":
    case "insights-quality":
    case "insights-usage":
      return `${BASE}/insights`;
    case "mcp":
      return `${BASE}/settings?tab=mcp`;
    case "bot-detail":
    case "bot-chains":
      return `${BASE}/bots/${DASHBOARD_UX_V3_BOT_ID}`;
  }
}

const METRIC_CELL_SELECTOR = [
  '[data-slot="metric"]',
  '[data-slot="insights-kpi"]',
  '[data-slot="insights-quality-kpi"]',
  '[data-slot="token-usage-kpi"]',
].join(", ");

export function measureDashboardUxV3(doc: Document = document): DashboardUxV3Measure {
  const root = doc.documentElement;
  const locale: Locale = root.lang === "zh-CN" ? "zh_CN" : "en";
  const probes = Array.from(doc.querySelectorAll("header, [data-overflow-probe]"));
  const metricCells = Array.from(doc.querySelectorAll(METRIC_CELL_SELECTOR));
  const insightsTablist =
    Array.from(doc.querySelectorAll('[role="tablist"]')).find(
      (el) => el.querySelector('[data-section="trends"]') !== null,
    ) ?? null;
  const insightsTabs = insightsTablist
    ? Array.from(insightsTablist.querySelectorAll('[role="tab"]'))
    : [];
  const rightControls = insightsTablist?.nextElementSibling ?? null;
  let insightsToolbarSameRow: boolean | null = null;
  if (insightsTablist !== null && rightControls !== null) {
    const tabsRect = insightsTablist.getBoundingClientRect();
    const rightRect = rightControls.getBoundingClientRect();
    insightsToolbarSameRow =
      rightRect.top < tabsRect.bottom - 2 && rightRect.bottom > tabsRect.top + 2;
  }

  const mcpPanel = doc.querySelector('[data-slot="workspace-mcp-panel"]');
  const mcpSections = mcpPanel ? Array.from(mcpPanel.querySelectorAll("section")) : [];
  const surfaceCardBoxes = mcpPanel
    ? Array.from(mcpPanel.querySelectorAll("section, div")).filter(
        (el) =>
          el.classList.contains("bg-(--surface-card)") &&
          (el.tagName === "SECTION" || el.classList.contains("p-4")),
      ).length
    : 0;

  const chainRows: DashboardUxV3ChainRow[] = Array.from(
    doc.querySelectorAll('[data-slot="settings-row"][data-setting^="model-chain-"]'),
  ).map((row) => {
    const id = (row.getAttribute("data-setting") ?? "").slice("model-chain-".length);
    const removeLabel = t(locale, "settings.remove");
    const removable = Array.from(row.querySelectorAll("button")).some(
      (button) =>
        button.textContent?.trim() === removeLabel &&
        button.closest('[data-slot="settings-row-editor"]') === null,
    );
    return {
      id,
      title: row.querySelector("h3")?.textContent?.trim() ?? "",
      isDefault: id === "default",
      removable,
      hasEdit: row.querySelector('[data-slot="settings-row-edit"]') !== null,
      models: row.querySelector('[data-slot="settings-row-value"]')?.textContent?.trim() ?? "",
    };
  });
  const defaultRow = chainRows.find((row) => row.isDefault) ?? null;

  const createPanel = doc.querySelector('[data-slot="chain-create-panel"]');
  let chainValidation: DashboardUxV3ChainValidation | null = null;
  if (createPanel !== null) {
    const input = createPanel.querySelector("#chain-create-name");
    const statusEl = createPanel.querySelector("#chain-create-name-validation");
    const saveButton = Array.from(createPanel.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === t(locale, "common.save"),
    ) as HTMLButtonElement | undefined;
    chainValidation = {
      open: true,
      inputValue: (input as HTMLInputElement | null)?.value ?? "",
      ariaInvalid: input?.getAttribute("aria-invalid") ?? null,
      role: statusEl?.getAttribute("role") ?? null,
      message: statusEl?.textContent?.trim() ?? "",
      ruleText: createPanel.querySelector("#chain-create-name-helper")?.textContent?.trim() ?? "",
      saveDisabled: saveButton ? saveButton.disabled : null,
    };
  }

  const botDefaultChain = doc.querySelector('[data-slot="bot-default-chain"]');
  const botHeaderReadOnly =
    botDefaultChain !== null &&
    botDefaultChain.querySelector("button, input, [role='combobox']") === null &&
    (doc.querySelector('[data-slot="bot-default-chain-value"]')?.textContent ?? "").includes("→");

  const quotaInputs = doc.querySelectorAll("[data-slot='bot-quota-overrides'] input.w-48, [data-slot='bot-quota-overrides'] input.w-32");
  const quotaCapInputWide =
    quotaInputs.length === 0
      ? null
      : Array.from(quotaInputs).some(
          (el) => el.classList.contains("w-48") && !el.classList.contains("w-32"),
        );

  return {
    documentOverflow: Math.max(0, root.scrollWidth - root.clientWidth),
    containerOverflows: probes.map((el, index) => {
      const explicit = el.getAttribute("data-overflow-probe");
      const named = explicit !== null && explicit !== "" && explicit !== "true" ? explicit : null;
      const slot =
        named ??
        (el.tagName === "HEADER" ? "topbar-header" : (el.getAttribute("data-slot") ?? `probe-${index}`));
      return { slot, overflow: Math.max(0, el.scrollWidth - el.clientWidth) };
    }),
    metricCellCount: metricCells.length,
    metricCentered:
      metricCells.length > 0 &&
      metricCells.every(
        (cell) => cell.classList.contains("items-center") && cell.classList.contains("text-center"),
      ),
    insightsToolbarSameRow,
    insightsTabCount: insightsTabs.length,
    activeInsightsSection:
      insightsTabs.find((tab) => tab.getAttribute("aria-selected") === "true")?.getAttribute("data-section") ??
      null,
    urlSection: new URLSearchParams(window.location.search).get("section"),
    surfaceCardBoxes,
    mcpSettingsCards: mcpSections.filter((el) => el.getAttribute("data-slot") === "settings-card").length,
    chainRows,
    defaultRowRemovable: defaultRow ? defaultRow.removable : null,
    firstChainRowIsDefault: chainRows.length > 0 && chainRows[0]!.isDefault,
    chainValidation,
    botHeaderReadOnly,
    quotaCapInputWide,
  };
}

const DAILY_TREND = Array.from({ length: 7 }, (_, index) => ({
  day_start: `2026-12-${String(22 + index).padStart(2, "0")}T00:00:00Z`,
  reviews: 4 + index,
  findings: 6 + index,
}));

const DISTRIBUTION = DAILY_TREND.map((row) => ({
  bucket_start: row.day_start,
  granularity: "day",
  by_severity: { "must-fix": 1, "should-fix": 3, "may-fix": 1, nit: 2 },
}));

const tokenTotals = (input: number, output: number, costUsd: number) => ({
  requests: 20,
  input,
  cache_read: Math.floor(input / 4),
  cache_write: Math.floor(input / 8),
  output,
  total: input + output,
  cost_usd: costUsd,
});

const TOKEN_USAGE_BODY = {
  window_days: 30,
  buckets: [
    { provider: "openrouter", model: "synth-model-large", ...tokenTotals(420_000, 96_000, 4.82) },
    { provider: "openrouter", model: "synth-model-fast", ...tokenTotals(180_000, 44_000, 0.94) },
  ],
  total: tokenTotals(600_000, 140_000, 5.76),
  attempts: 42,
  trend: {
    granularity: "day",
    buckets: DAILY_TREND.map((row, index) => ({
      bucket_start: row.day_start,
      attempts: row.reviews,
      ...tokenTotals(60_000 + index * 4_000, 14_000 + index * 1_000, 0.6 + index * 0.05),
    })),
  },
};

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
  findings_distribution: DISTRIBUTION,
  repos: ["synth-labs/web", "synth-labs/api"],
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
        bot_id: "bot-alpha",
        bot_name: "Review Bot Alpha",
        bot_workspace_name: "Synth Bot Workspace",
        bot_scope: "workspace",
        reviews: 28,
        addressed_findings: 36,
        total_credit_micros: 12_000_000,
        cost_per_addressed_finding_micros: 333_333,
      },
      {
        bot_id: "bot-beta",
        bot_name: "Security Bot Beta",
        bot_workspace_name: "Synth Bot Workspace",
        bot_scope: "repository",
        reviews: 14,
        addressed_findings: 18,
        total_credit_micros: 6_500_000,
        cost_per_addressed_finding_micros: 361_111,
      },
    ],
  },
};

const MCP_TOKENS_BODY = {
  mcp_allowed: true,
  plan_id: "pro",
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

const MODEL_GROUPS = [
  {
    provider: "anthropic",
    source: "verified",
    selectors: ["anthropic/claude-sonnet-4", "anthropic/claude-opus-4"],
  },
  {
    provider: "openai",
    source: "verified",
    selectors: ["openai/gpt-5.2", "openai/gpt-5-mini"],
  },
];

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

function initialBotPayload(): Record<string, unknown> {
  return {
    can_manage: true,
    owned: true,
    archived: false,
    official_workspace: true,
    app: {
      github_app_id: 4803300,
      id: DASHBOARD_UX_V3_BOT_ID,
      name: "Atelier Reviewer",
      description: "Synthetic repository review bot for visual matrix checks.",
      status: "active",
      scope: "owned",
      sandbox_image_id: "omp",
      multiplier: 1,
      monthly_rp: 50_000,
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
    ],
    model_chain: "anthropic/claude-sonnet-4,openai/gpt-5.2",
    model_roles: {},
    model_chains: [
      {
        name: "deep",
        chain: "anthropic/claude-opus-4,openai/gpt-5.2",
        is_default: false,
        created_at: "2026-12-10T00:00:00.000Z",
        updated_at: "2026-12-10T00:00:00.000Z",
      },
      {
        name: "fast-triage",
        chain: "openai/gpt-5-mini",
        is_default: false,
        created_at: "2026-12-11T00:00:00.000Z",
        updated_at: "2026-12-11T00:00:00.000Z",
      },
    ],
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
    ],
    quota_overrides: [{ workspaceId: "ws-synth-child", monthlyRp: 12_000 }],
    provider_catalog_version: "fixture-catalog-v3",
    provider_eligibility: { anthropic: "builtin", openai: "builtin" },
    model_role_ids: ["mstar-review-seat"],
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
}

const TARGETS_BODY = {
  targets: [{ id: "tgt-web", target_id: "tgt-web", repo_owner: "synth-labs", repo_name: "web", full_name: "synth-labs/web" }],
};

function buildBoot(config: DashboardUxV3Config): SpaBoot {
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
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export function installDashboardUxV3Environment(search: string): DashboardUxV3Environment {
  const config = parseDashboardUxV3Config(search);
  const boot = buildBoot(config);
  const [width, height] = config.viewport.split("x").map(Number);
  let botPayload = initialBotPayload();

  window.history.replaceState(null, "", targetUrlForV3View(config));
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
  const settingsPathSuffix = `/review-bots/${DASHBOARD_UX_V3_BOT_ID}/settings`;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    const url = new URL(raw, "http://127.0.0.1");
    const path = url.pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "POST" && path.endsWith(settingsPathSuffix)) {
      const fields = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")).entries());
      if (fields.op === "add-chain" && fields.name) {
        const name = fields.name;
        const chain = fields.chain ?? "";
        const list = (botPayload.model_chains as Array<Record<string, unknown>>) ?? [];
        const existing = list.find((entry) => entry.name === name);
        const nextEntry = {
          name,
          chain,
          is_default: false,
          created_at: "2026-12-28T00:00:00.000Z",
          updated_at: "2026-12-28T00:00:00.000Z",
        };
        botPayload = {
          ...botPayload,
          model_chains: existing
            ? list.map((entry) => (entry.name === name ? nextEntry : entry))
            : [...list, nextEntry],
        };
      } else if (fields.op === "save-chain") {
        botPayload = { ...botPayload, model_chain: fields.model_chain ?? "" };
      }
      return json({ ok: true });
    }
    if (path.includes("/feedback/candidates")) return json({ path_ignore: [], custom_rule: [] });
    if (path.endsWith("/feedback")) return json({ items: [] });
    if (path.includes("/api/insights/token-usage")) return json(TOKEN_USAGE_BODY);
    if (path.includes("/api/insights/summary")) return json(SUMMARY_BODY);
    if (path.endsWith("/api/settings/mcp-tokens")) return json(MCP_TOKENS_BODY);
    if (path.endsWith("/api/settings/bot-pr-policy")) return json({ mode: "ignore", allowlist: [] });
    if (path.endsWith("/api/settings/review-usage")) {
      return json({
        month: "2026-12",
        sharedReviews: 24,
        ownReviews: 0,
        sharedBot: "available",
        plan: { id: "pro", name: "Pro" },
        usageBreakdown: { sharedCreditsMicros: 15_000_000, ownCreditsMicros: 1_500_000 },
        quota: {
          usedRp: 750,
          limitRp: 2000,
          sharedRp: 620,
          byokRp: 130,
          rpPerCredit: 20,
          profileVersion: 2,
          profileFrom: "2026-12-01",
          resetOn: "2027-01-01",
        },
      });
    }
    if (path.endsWith("/api/billing/catalog")) return json({ plans: [], packs: [] });
    if (path.endsWith("/api/billing")) {
      return json({
        workspaceId: WORKSPACE_REF,
        plan: { id: "pro", name: "Pro" },
        billingConfigured: false,
        subscription: {
          status: "active",
          paymentStatus: "current",
          currentPeriodStart: "2026-12-01T00:00:00.000Z",
          currentPeriodEnd: "2027-01-01T00:00:00.000Z",
          cancelAtPeriodEnd: false,
          graceUntil: null,
        },
        credits: { balanceMicros: 83_500_000, reservedMicros: 0, includedRemainingMicros: 83_500_000 },
        lowBalanceWarningPercent: 20,
        pendingFreeGrant: null,
        lots: [],
        ledger: [],
      });
    }
    if (path.includes("/api/billing/ledger") || path.includes("/api/billing/lots")) {
      return json({ items: [], nextCursor: null });
    }
    if (path.endsWith("/api/members/invites")) return json({ invites: [] });
    if (path.endsWith("/api/members")) {
      return json({
        viewer: { role: "owner" },
        workspace: { plan: { id: "pro", name: "Pro" }, memberLimit: 10, reviewAttemptsThisMonth: 12, pendingInvites: 0 },
        members: [{ id: "u-synth-dana", github_login: "synth-dana", role: "owner", created_at: "2026-01-01T00:00:00.000Z" }],
      });
    }
    if (path.endsWith("/api/pull-requests")) return json({ pull_requests: [], repos: [] });
    if (path.endsWith("/api/targets")) return json(TARGETS_BODY);
    if (path.includes("/api/provider-catalog")) return json(PROVIDER_CATALOG_BODY);
    if (path.endsWith(`/api/review-bots/${DASHBOARD_UX_V3_BOT_ID}/models`)) {
      return json({ groups: MODEL_GROUPS });
    }
    if (path.endsWith(`/api/review-bots/${DASHBOARD_UX_V3_BOT_ID}/bot`)) return json(botPayload);
    if (path.endsWith("/api/review-bots")) return json({ bots: [] });
    if (path.endsWith("/api/apps")) return json({ apps: [], available_apps: [], shared_bots: [] });
    unmatchedRequests.push(`${method} ${path}`);
    return json({});
  }) as typeof fetch;

  const prevWindowFetch = window.fetch;
  const prevGlobalFetch = globalThis.fetch;
  window.fetch = fetchImpl;
  globalThis.fetch = fetchImpl;

  window.__DASHBOARD_UX_V3_HARNESS__ = {
    config,
    measure: () => measureDashboardUxV3(),
    ready: false,
    unmatchedRequests,
  };

  return {
    config,
    boot,
    unmatchedRequests,
    restore() {
      window.fetch = prevWindowFetch;
      globalThis.fetch = prevGlobalFetch;
      delete window.__DASHBOARD_UX_V3_HARNESS__;
      delete document.documentElement.dataset.harnessReady;
    },
  };
}

function insightsSectionForView(view: DashboardUxV3View): string | null {
  if (view === "insights-trends") return "trends";
  if (view === "insights-quality") return "quality";
  if (view === "insights-usage") return "usage";
  return null;
}

function insightsTablistIn(doc: Document): Element | null {
  return (
    Array.from(doc.querySelectorAll('[role="tablist"]')).find(
      (el) => el.querySelector('[data-section="trends"]') !== null,
    ) ?? null
  );
}

export function scenarioDomReady(config: DashboardUxV3Config): boolean {
  const doc = document;
  const locale = config.locale;
  const section = insightsSectionForView(config.view);
  if (section !== null) {
    const tablist = insightsTablistIn(doc);
    const active = tablist?.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute("data-section");
    const urlSection = new URLSearchParams(window.location.search).get("section");
    if (active !== section || (tablist?.querySelectorAll('[role="tab"]').length ?? 0) !== 3) return false;
    if (section === "trends") {
      return (
        doc.querySelector('[data-slot="insights-kpi-strip"]') !== null &&
        doc.querySelectorAll('[data-slot="insights-kpi"]').length === 3
      );
    }
    if (section === "quality") {
      return (
        urlSection === "quality" &&
        doc.querySelector('[data-slot="insights-quality-hotspots"]') !== null &&
        doc.querySelectorAll('[data-slot="insights-quality-kpi"]').length === 4
      );
    }
    return urlSection === "usage" && doc.querySelectorAll('[data-slot="token-usage-kpi"]').length === 4;
  }
  if (config.view === "mcp") {
    const panel = doc.querySelector('[data-slot="workspace-mcp-panel"]');
    return (
      panel !== null &&
      (panel.textContent ?? "").includes("Laptop CLI") &&
      panel.querySelectorAll('section[data-slot="settings-card"]').length === 3 &&
      panel.querySelector('[data-slot="mcp-token-load-error"]') === null
    );
  }
  if (config.view === "bot-detail") {
    const chainLine = doc.querySelector('[data-slot="bot-default-chain"]');
    return (
      chainLine !== null &&
      chainLine.querySelector("button, input") === null &&
      doc.querySelectorAll('[data-slot="metric-band"] [data-slot="metric"]').length === 3
    );
  }
  const activeConfigTab = Array.from(doc.querySelectorAll('[role="tab"]')).find(
    (el) => el.textContent?.trim() === t(locale, "botDetail.tab.config"),
  );
  const input = doc.querySelector<HTMLInputElement>("#chain-create-name");
  return (
    activeConfigTab?.getAttribute("data-state") === "active" &&
    doc.querySelector('[data-setting="model-chain-default"]') !== null &&
    DASHBOARD_UX_V3_NAMED_CHAINS.every(
      (name) => doc.querySelector(`[data-setting="model-chain-${name}"]`) !== null,
    ) &&
    doc.querySelector('[data-slot="chain-create-panel"]') !== null &&
    input !== null &&
    input.value === "other" &&
    input.getAttribute("aria-invalid") === "false"
  );
}

function tabEvents(): Event[] {
  const pointer = (type: string) =>
    new PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) =>
    new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  return [
    pointer("pointerdown"),
    mouse("mousedown"),
    pointer("pointerup"),
    mouse("mouseup"),
    mouse("click"),
  ];
}

function typeNativeValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function HarnessController({ config }: { config: DashboardUxV3Config }) {
  useEffect(() => {
    let stopped = false;
    let timer = 0;
    let tabClicks = 0;
    let mcpLoads = 0;
    let lowerTyped = false;
    const tick = () => {
      if (stopped) return;
      const section = insightsSectionForView(config.view);
      if (section !== null && section !== "trends") {
        const button = document.querySelector<HTMLButtonElement>(
          `[role="tab"][data-section="${section}"]`,
        );
        if (button !== null && button.getAttribute("aria-selected") !== "true") {
          button.click();
        }
      }
      if (config.view === "mcp") {
        const panel = document.querySelector('[data-slot="workspace-mcp-panel"]');
        if (panel !== null && !(panel.textContent ?? "").includes("Laptop CLI") && mcpLoads < 4) {
          const loadButton = Array.from(panel.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === t(config.locale, "workspace.mcpTokensLoadAction"),
          );
          if (loadButton !== undefined && !loadButton.disabled) {
            mcpLoads += 1;
            loadButton.click();
          }
        }
      }
      if (config.view === "bot-chains") {
        const configTab = Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]')).find(
          (el) => el.textContent?.trim() === t(config.locale, "botDetail.tab.config"),
        );
        if (configTab !== undefined && configTab.getAttribute("data-state") !== "active" && tabClicks < 8) {
          tabClicks += 1;
          for (const event of tabEvents()) configTab.dispatchEvent(event);
        } else if (
          configTab !== undefined &&
          configTab.getAttribute("data-state") === "active" &&
          document.querySelector('[data-setting="model-chain-default"]') !== null
        ) {
          const panel = document.querySelector('[data-slot="chain-create-panel"]');
          if (panel === null) {
            const addButton = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
              (button) =>
                button.getAttribute("aria-expanded") === "false" &&
                button.textContent?.trim() === t(config.locale, "settings.addChain"),
            );
            if (addButton !== undefined) addButton.click();
          } else if (!lowerTyped) {
            const input = panel.querySelector<HTMLInputElement>("#chain-create-name");
            if (input !== null && input.value === "") {
              typeNativeValue(input, "Other");
              lowerTyped = true;
            }
          }
        }
      }
      if (scenarioDomReady(config)) {
        if (window.__DASHBOARD_UX_V3_HARNESS__) window.__DASHBOARD_UX_V3_HARNESS__.ready = true;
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

export function DashboardUxV3HarnessApp({
  boot,
  config,
}: {
  boot: SpaBoot;
  config: DashboardUxV3Config;
}): ReactNode {
  const pathname = window.location.pathname;
  let body: ReactNode;
  switch (config.view) {
    case "insights-trends":
    case "insights-quality":
    case "insights-usage":
      body = <InsightsPage boot={boot} />;
      break;
    case "mcp":
      body = <WorkspaceSettingsPage boot={boot} />;
      break;
    case "bot-detail":
    case "bot-chains":
      body = <BotDetailPage boot={boot} botId={DASHBOARD_UX_V3_BOT_ID} />;
      break;
  }

  return (
    <Layout boot={boot} pathname={pathname} flash={null}>
      <div data-overflow-probe="view-content" className="flex min-w-0 flex-col gap-4">
        <div data-overflow-probe="page-body" className="flex min-w-0 flex-col gap-4">
          {body}
        </div>
        <HarnessController config={config} />
      </div>
    </Layout>
  );
}

if (typeof document !== "undefined" && document.getElementById("harness-root") !== null) {
  const env = installDashboardUxV3Environment(window.location.search);
  void initLocaleMessages(env.boot.locale, "workspace").then(() => {
    const container = document.getElementById("harness-root")!;
    createRoot(container).render(<DashboardUxV3HarnessApp boot={env.boot} config={env.config} />);
  });
}
