import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { initLocaleMessages, t, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { PrQueuePage } from "../../src/spa/pages/PrQueuePage";
import { InsightsPage } from "../../src/spa/pages/InsightsPage";
import type {
  PullRequestDetail as PullRequestDetailPayload,
  PullRequestFailure,
  PullRequestFinding,
  PullRequestReview,
  PullRequestRow,
} from "../../src/spa/pages/data";
import { clearQueryCache } from "../../src/spa/query-cache";

export const DASHBOARD_UX_V2_VIEWS = [
  "pr-queue",
  "pr-queue-empty",
  "pr-detail",
  "insights",
  "topbar",
] as const;
export type DashboardUxV2View = (typeof DASHBOARD_UX_V2_VIEWS)[number];

export const DASHBOARD_UX_V2_THEMES = ["dark", "light"] as const;
export type DashboardUxV2Theme = (typeof DASHBOARD_UX_V2_THEMES)[number];

export const DASHBOARD_UX_V2_LOCALES = ["en", "zh_CN"] as const;
export type DashboardUxV2Locale = (typeof DASHBOARD_UX_V2_LOCALES)[number];

export const DASHBOARD_UX_V2_VIEWPORTS = ["1440x900", "375x812"] as const;
export type DashboardUxV2Viewport = (typeof DASHBOARD_UX_V2_VIEWPORTS)[number];

export type DashboardUxV2Config = {
  view: DashboardUxV2View;
  theme: DashboardUxV2Theme;
  locale: DashboardUxV2Locale;
  viewport: DashboardUxV2Viewport;
  /** Only meaningful for view=pr-queue-empty: renders the member read-only notice. */
  member: boolean;
  /** Only meaningful for view=insights: preselects the workspace repo filter ("" = all repos). */
  repo: string;
  /** Only meaningful for view=insights: omits bot_name/workspace so the table falls back to bot_id. */
  botFallback: boolean;
};

export type DashboardUxV2ScenarioEntry = DashboardUxV2Config & { search: string };

export type DashboardUxV2Measure = {
  documentOverflow: number;
  containerOverflows: Array<{ slot: string; overflow: number }>;
  /** The real overflow-y-auto parent of #content (documentElement never scrolls in the shell). */
  scrollContainer: {
    id: string;
    tagName: string;
    scrollHeight: number;
    clientHeight: number;
    scrollWidth: number;
    clientWidth: number;
  };
  detailsCount: number;
  csvButtonCount: number;
  csvButtonSamples: Array<{ ariaLabel: string | null; title: string | null }>;
  tokenKpiCount: number;
  tokenKpiTitles: Array<string | null>;
  tokenKpiAboveCharts: boolean;
  hotspotRepoColumnVisible: boolean;
  botNameVisible: boolean;
  botWorkspaceVisible: boolean;
  botFallbackBotIdVisible: boolean;
};

export type DashboardUxV2Environment = {
  config: DashboardUxV2Config;
  boot: SpaBoot;
  restore: () => void;
};

declare global {
  interface Window {
    __DASHBOARD_UX_V2_HARNESS__?: {
      config: DashboardUxV2Config;
      measure: () => DashboardUxV2Measure;
      ready: boolean;
    };
  }
}

const WORKSPACE_REF = "atelier-synth";
const WORKSPACE_NAME = "Atelier Synth Workspace";
const BASE = `/dashboard/${WORKSPACE_REF}`;
const OWNER = "synth-labs";
const REPO = "web";
export const DASHBOARD_UX_V2_SINGLE_REPO = `${OWNER}/${REPO}`;
export const DASHBOARD_UX_V2_BOT_FALLBACK_ID = "bot-gamma";
const NUMBER = 418;
const PR_KEY = `${OWNER}/${REPO}/${NUMBER}`;

const pick = <T extends string>(raw: string | null, allowed: readonly T[], fallback: T): T =>
  raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;

export function parseDashboardUxV2Config(search: string): DashboardUxV2Config {
  const params = new URLSearchParams(search);
  return {
    view: pick(params.get("view"), DASHBOARD_UX_V2_VIEWS, "pr-queue"),
    theme: pick(params.get("theme"), DASHBOARD_UX_V2_THEMES, "dark"),
    locale: pick(params.get("locale"), DASHBOARD_UX_V2_LOCALES, "en"),
    viewport: pick(params.get("viewport"), DASHBOARD_UX_V2_VIEWPORTS, "1440x900"),
    member: params.get("member") === "1",
    repo: params.get("repo") ?? "",
    botFallback: params.get("botFallback") === "1",
  };
}

/** Optional Launch V1 matrix knobs; defaults preserve the original UX v2 harness behavior. */
export type LaunchV1Extras = {
  score: number | null;
  rerun: boolean;
  section: "trends" | "quality" | "usage";
  palette: boolean;
  drawer: boolean;
};

export function parseLaunchV1Extras(search: string): LaunchV1Extras {
  const params = new URLSearchParams(search);
  const rawScore = params.get("score");
  const parsedScore = rawScore !== null && rawScore.trim() !== "" ? Number(rawScore) : Number.NaN;
  return {
    score: Number.isFinite(parsedScore) && parsedScore >= 0 && parsedScore <= 100 ? parsedScore : null,
    rerun: params.get("rerun") === "1",
    section: pick(params.get("section"), ["trends", "quality", "usage"] as const, "trends"),
    palette: params.get("palette") === "1",
    drawer: params.get("drawer") !== "0",
  };
}

let launchV1Extras: LaunchV1Extras = parseLaunchV1Extras("");

function searchFor(config: DashboardUxV2Config): string {
  const params = new URLSearchParams({
    view: config.view,
    theme: config.theme,
    locale: config.locale,
    viewport: config.viewport,
  });
  if (config.member) params.set("member", "1");
  if (config.repo !== "") params.set("repo", config.repo);
  if (config.botFallback) params.set("botFallback", "1");
  return `?${params.toString()}`;
}

function buildInsightsVariantTable(
  overrides: Pick<DashboardUxV2Config, "repo" | "botFallback">,
): readonly DashboardUxV2ScenarioEntry[] {
  const table: DashboardUxV2ScenarioEntry[] = [];
  for (const theme of DASHBOARD_UX_V2_THEMES) {
    for (const locale of DASHBOARD_UX_V2_LOCALES) {
      for (const viewport of DASHBOARD_UX_V2_VIEWPORTS) {
        const config: DashboardUxV2Config = {
          view: "insights",
          theme,
          locale,
          viewport,
          member: false,
          ...overrides,
        };
        table.push({ ...config, search: searchFor(config) });
      }
    }
  }
  return table;
}

export const DASHBOARD_UX_V2_SCENARIO_TABLE: readonly DashboardUxV2ScenarioEntry[] = (() => {
  const table: DashboardUxV2ScenarioEntry[] = [];
  for (const view of DASHBOARD_UX_V2_VIEWS) {
    for (const theme of DASHBOARD_UX_V2_THEMES) {
      for (const locale of DASHBOARD_UX_V2_LOCALES) {
        for (const viewport of DASHBOARD_UX_V2_VIEWPORTS) {
          const config: DashboardUxV2Config = {
            view,
            theme,
            locale,
            viewport,
            member: false,
            repo: "",
            botFallback: false,
          };
          table.push({ ...config, search: searchFor(config) });
        }
      }
    }
  }
  return table;
})();

/** Member read-only variants of pr-queue-empty across all theme × locale × viewport combinations. */
export const DASHBOARD_UX_V2_MEMBER_EMPTY_TABLE: readonly DashboardUxV2ScenarioEntry[] = (() => {
  const table: DashboardUxV2ScenarioEntry[] = [];
  for (const theme of DASHBOARD_UX_V2_THEMES) {
    for (const locale of DASHBOARD_UX_V2_LOCALES) {
      for (const viewport of DASHBOARD_UX_V2_VIEWPORTS) {
        const config: DashboardUxV2Config = {
          view: "pr-queue-empty",
          theme,
          locale,
          viewport,
          member: true,
          repo: "",
          botFallback: false,
        };
        table.push({ ...config, search: searchFor(config) });
      }
    }
  }
  return table;
})();

/** Single-repository filtered insights across all theme × locale × viewport combinations. */
export const DASHBOARD_UX_V2_SINGLE_REPO_TABLE = buildInsightsVariantTable({
  repo: DASHBOARD_UX_V2_SINGLE_REPO,
  botFallback: false,
});

/** bot_name-absent (bot_id fallback) insights across all theme × locale × viewport combinations. */
export const DASHBOARD_UX_V2_BOT_FALLBACK_TABLE = buildInsightsVariantTable({
  repo: "",
  botFallback: true,
});

export function measureDashboardUxV2(doc: Document = document): DashboardUxV2Measure {
  const root = doc.documentElement;
  const locale: Locale = root.lang === "zh-CN" ? "zh_CN" : "en";
  const probes = Array.from(
    doc.querySelectorAll('header, [data-overflow-probe], [data-slot="fix-prompt-drawer"]'),
  );
  const content = doc.getElementById("content");
  const scrollEl: HTMLElement = content?.parentElement ?? doc.getElementById("main") ?? root;
  const tokenKpis = doc.querySelector('[data-slot="token-usage-kpis"]');
  const tokenKpiCells = Array.from(doc.querySelectorAll('[data-slot="token-usage-kpi"]'));
  const tokenGrid = tokenKpis?.parentElement?.querySelector('[data-slot="charts-grid"]') ?? null;
  const following = doc.defaultView?.Node.DOCUMENT_POSITION_FOLLOWING ?? 4;
  const csvButtons = Array.from(doc.querySelectorAll('[data-slot="chart-csv"]'));
  const hotspot = doc.querySelector('[data-slot="insights-quality-hotspots"]');
  const hotspotHeaders = [...(hotspot?.querySelectorAll("th") ?? [])].map((th) => th.textContent?.trim());
  const botsText = doc.querySelector('[data-slot="insights-quality-bots"]')?.textContent ?? "";
  return {
    documentOverflow: Math.max(0, root.scrollWidth - root.clientWidth),
    containerOverflows: probes.map((el, index) => {
      const explicit = el.getAttribute("data-overflow-probe");
      const named = explicit !== null && explicit !== "" && explicit !== "true" ? explicit : null;
      const rowKey = el.getAttribute("data-row-key");
      const slot =
        named ??
        (rowKey !== null
          ? `row:${rowKey}`
          : el.tagName === "HEADER"
            ? "topbar-header"
            : (el.getAttribute("data-slot") ?? `probe-${index}`));
      return { slot, overflow: Math.max(0, el.scrollWidth - el.clientWidth) };
    }),
    scrollContainer: {
      id: scrollEl.id,
      tagName: scrollEl.tagName.toLowerCase(),
      scrollHeight: scrollEl.scrollHeight,
      clientHeight: scrollEl.clientHeight,
      scrollWidth: scrollEl.scrollWidth,
      clientWidth: scrollEl.clientWidth,
    },
    detailsCount: doc.querySelectorAll("details").length,
    csvButtonCount: csvButtons.length,
    csvButtonSamples: csvButtons.slice(0, 6).map((button) => ({
      ariaLabel: button.getAttribute("aria-label"),
      title: button.getAttribute("title"),
    })),
    tokenKpiCount: tokenKpiCells.length,
    tokenKpiTitles: tokenKpiCells.map((cell) => cell.getAttribute("title")),
    tokenKpiAboveCharts:
      tokenKpis !== null && tokenGrid !== null && Boolean(tokenKpis.compareDocumentPosition(tokenGrid) & following),
    hotspotRepoColumnVisible: hotspotHeaders.includes(t(locale, "insights.quality.repo")),
    botNameVisible: botsText.includes("Review Bot Alpha"),
    botWorkspaceVisible: botsText.includes("Synth Bot Workspace"),
    botFallbackBotIdVisible: botsText.includes(DASHBOARD_UX_V2_BOT_FALLBACK_ID),
  };
}

const QUEUE_ROWS: PullRequestRow[] = [
  {
    number: 418,
    owner: OWNER,
    repo: "web",
    title: "Bind session tokens and parameterize workspace export queries across tenants",
    state: "open",
    head_sha: "b7c9d2e418ab",
    first_seen_at: "2026-12-27 10:00:00",
    last_seen_at: "2026-12-28 09:30:00",
    reviewing: { state: "live", head_sha: "b7c9d2e418ab", acquired_at: "2026-12-28T09:20:00.000Z" },
    latest_review: {
      verdict: "needs fixes",
      reviewed_at: "2026-12-28 09:30:00",
      round: 3,
      score: 72,
      severity_counts: { must_fix: 3, should_fix: 2, nit: 1 },
    },
    failure_count: 1,
  },
  {
    number: 417,
    owner: OWNER,
    repo: "api",
    title: "Guard workspace tenant gate on insights aggregation routes and cache keys",
    state: "open",
    head_sha: "a1b2c3d4e5f6",
    first_seen_at: "2026-12-27 11:00:00",
    last_seen_at: "2026-12-28 09:25:00",
    reviewing: { state: "none" },
    latest_review: {
      verdict: "blocked",
      reviewed_at: "2026-12-28 09:25:00",
      round: 2,
      score: 58,
      severity_counts: { must_fix: 2, should_fix: 3, nit: 0 },
    },
    failure_count: 2,
  },
  {
    number: 416,
    owner: OWNER,
    repo: "web",
    title: "Refactor settings members table layout for narrow screens",
    state: "open",
    head_sha: "c3d4e5f6a1b2",
    first_seen_at: "2026-12-26 14:00:00",
    last_seen_at: "2026-12-28 08:40:00",
    reviewing: { state: "none" },
    latest_review: {
      verdict: "needs fixes",
      reviewed_at: "2026-12-28 08:40:00",
      round: 1,
      score: 81,
      severity_counts: { must_fix: 1, should_fix: 0, nit: 4 },
    },
    failure_count: 0,
  },
  {
    number: 415,
    owner: OWNER,
    repo: "mobile",
    title: "Align collapsible sidebar touch targets and focus rings on iOS Safari",
    state: "open",
    head_sha: "d4e5f6a1b2c3",
    first_seen_at: "2026-12-26 15:00:00",
    last_seen_at: "2026-12-28 08:10:00",
    reviewing: { state: "none" },
    latest_review: {
      verdict: "ship it",
      reviewed_at: "2026-12-28 08:10:00",
      round: 4,
      score: 96,
      severity_counts: { must_fix: 0, should_fix: 1, nit: 2 },
    },
    failure_count: 0,
  },
  {
    number: 414,
    owner: OWNER,
    repo: "api",
    title: "Cache workspace insights summary reads by window and repository",
    state: "open",
    head_sha: "e5f6a1b2c3d4",
    first_seen_at: "2026-12-25 09:00:00",
    last_seen_at: "2026-12-28 07:55:00",
    reviewing: { state: "none" },
    latest_review: {
      verdict: "ship it",
      reviewed_at: "2026-12-28 07:55:00",
      round: 1,
      score: 99,
      severity_counts: { must_fix: 0, should_fix: 0, nit: 0 },
    },
    failure_count: 0,
  },
  {
    number: 413,
    owner: OWNER,
    repo: "web",
    title: "Tighten PR queue keyboard focus outline and shortcut hints",
    state: "merged",
    head_sha: "f6a1b2c3d4e5",
    first_seen_at: "2026-12-24 09:00:00",
    last_seen_at: "2026-12-27 19:00:00",
    reviewing: { state: "none" },
    latest_review: {
      verdict: "ship it",
      reviewed_at: "2026-12-27 19:00:00",
      round: 2,
      score: 94,
      severity_counts: { must_fix: 0, should_fix: 0, nit: 0 },
    },
    failure_count: 0,
  },
];

const REPO_OPTIONS_LIST = Array.from(new Set(QUEUE_ROWS.map((row) => `${row.owner}/${row.repo}`)));

const FINDINGS_ITEMS: PullRequestFinding[] = [
  {
    finding_id: "f-synth-1",
    severity: "must-fix",
    title: "Use a parameterized query for workspace export filter",
    file_path: "src/export/query.ts",
    line: 42,
    body: "String interpolation reaches the SQL engine when the filter is user supplied. Pass a bound parameter through the query builder instead.",
    review_round: 3,
  },
  {
    finding_id: "f-synth-2",
    severity: "must-fix",
    title: "Verify webhook signature before mutating workspace state",
    file_path: "src/server/routes/webhook.test.ts",
    line: 64,
    body: "Unsigned requests can currently reach the state transition branch.",
    review_round: 3,
  },
  {
    finding_id: "f-synth-3",
    severity: "should-fix",
    title: "Set HttpOnly and SameSite on session cookie",
    file_path: "src/auth/session.ts",
    line: 104,
    body: "The refresh cookie is set with secure only.",
    review_round: 3,
  },
  {
    finding_id: "f-synth-4",
    severity: "nit",
    title: "Rename tmp variable to pendingToken",
    file_path: "src/auth/token.ts",
    line: 19,
    body: "Clearer local name for readers.",
    review_round: 3,
  },
];

const REVIEW_ITEMS: PullRequestReview[] = [
  {
    verdict: "needs fixes",
    model: "synth-model",
    provider: "openrouter",
    reviewed_at: "2026-12-28 09:30:00",
    head_sha: "b7c9d2e418ab",
    round: 3,
    duration_ms: 48_000,
    severity_counts: { "must-fix": 2, "should-fix": 1, nit: 1 },
  },
];

const FAILURE_ITEMS: PullRequestFailure[] = [
  {
    stage: "sandbox",
    error: "exit 1: synthetic build failure in fixture",
    message: null,
    error_code: null,
    track_id: null,
    created_at: "2026-12-28 08:00:00",
    token_total: null,
    cost_usd: null,
    rp: null,
  },
];

const DETAIL_BODY: PullRequestDetailPayload = {
  pull_request: QUEUE_ROWS[0]!,
  counts: { findings: 4, reviews: 1, failures: 1, must_fix: 2 },
  latest_review: {
    verdict: "needs fixes",
    model: "synth-model",
    provider: "openrouter",
    reviewed_at: "2026-12-28 09:30:00",
    head_sha: "b7c9d2e418ab",
  },
};

const targetRow = (targetId: string, repoName: string, repoId: number) => ({
  target_id: targetId,
  bot_id: "bot-synth-1",
  app_name: "Synth Review App",
  repo_id: repoId,
  repo_owner: OWNER,
  repo_name: repoName,
  review_enabled: 1,
  follow_workspace_defaults: 1,
  last_reviewed_at: "2026-12-28 09:00:00",
  reviews_total: 24,
  reviews_7d: 6,
  blocked: false,
  blocked_reason: null,
});

const TARGETS_BODY = {
  targets: [targetRow("tgt_web", "web", 101), targetRow("tgt_api", "api", 102), targetRow("tgt_mobile", "mobile", 103)],
};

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

const USAGE_BODY = {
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
};

function buildBillingBody() {
  return {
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
  };
}

const MEMBERS_BODY = (role: "owner" | "member") => ({
  viewer: { role },
  workspace: {
    plan: { id: "pro", name: "Pro" },
    memberLimit: 10,
    reviewAttemptsThisMonth: 12,
    pendingInvites: 0,
  },
  members: [{ id: "u-synth-dana", github_login: "synth-dana", role, created_at: "2026-01-01T00:00:00.000Z" }],
});

function buildBoot(config: DashboardUxV2Config): SpaBoot {
  const role = config.member && config.view === "pr-queue-empty" ? "member" : "owner";
  return {
    locale: config.locale as Locale,
    login: "synth-dana",
    name: "Synth Dana",
    workspaceRef: WORKSPACE_REF,
    deploymentMode: "saas",
    supportGrants: [],
    memberships: [
      {
        id: WORKSPACE_REF,
        slug: WORKSPACE_REF,
        name: WORKSPACE_NAME,
        role,
        plan: "Pro",
        planId: "pro",
      },
    ],
  };
}

function targetUrlForView(config: DashboardUxV2Config, extras: LaunchV1Extras = launchV1Extras): string {
  switch (config.view) {
    case "pr-queue":
    case "pr-queue-empty":
      return `${BASE}/prs`;
    case "pr-detail": {
      const params = new URLSearchParams({ pr: PR_KEY });
      if (extras.rerun) params.set("rerun", "1");
      return `${BASE}/prs?${params.toString()}`;
    }
    case "insights": {
      const params = new URLSearchParams();
      if (config.repo !== "") params.set("repo", config.repo);
      const query = params.toString();
      return `${BASE}/insights${query === "" ? "" : `?${query}`}`;
    }
    case "topbar":
      return `${BASE}/prs?pr=${encodeURIComponent(PR_KEY)}`;
  }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function pageSlice<T>(items: readonly T[], url: URL, defaultLimit: number) {
  const offset = Math.max(0, Number(url.searchParams.get("offset") ?? "0") || 0);
  const limit = Math.max(1, Number(url.searchParams.get("limit") ?? String(defaultLimit)) || defaultLimit);
  return { items: items.slice(offset, offset + limit), total: items.length, limit };
}

export function installDashboardUxV2Environment(search: string): DashboardUxV2Environment {
  const config = parseDashboardUxV2Config(search);
  launchV1Extras = parseLaunchV1Extras(search);
  const boot = buildBoot(config);
  const [width, height] = config.viewport.split("x").map(Number);
  const isEmptyQueue = config.view === "pr-queue-empty";
  const role = boot.memberships?.[0]?.role === "member" ? "member" : "owner";

  window.history.replaceState(null, "", targetUrlForView(config, launchV1Extras));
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

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const raw = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    const url = new URL(raw, "http://127.0.0.1");
    const path = url.pathname;
    if (path.includes("/feedback/candidates")) return json({ path_ignore: [], custom_rule: [] });
    if (path.endsWith("/feedback")) return json({ items: [] });
    if (path.endsWith("/findings")) {
      const severity = url.searchParams.get("severity");
      const rows = severity ? FINDINGS_ITEMS.filter((row) => row.severity === severity) : FINDINGS_ITEMS;
      return json(pageSlice(rows, url, 20));
    }
    if (path.endsWith("/reviews")) return json(pageSlice(REVIEW_ITEMS, url, 20));
    if (path.endsWith("/failures")) return json(pageSlice(FAILURE_ITEMS, url, 20));
    if (new RegExp(`/pull-requests/${OWNER}/${REPO}/${NUMBER}$`).test(path)) {
      const score = launchV1Extras.score;
      if (score === null) return json(DETAIL_BODY);
      return json({
        ...DETAIL_BODY,
        latest_review: {
          ...DETAIL_BODY.latest_review,
          score,
          confidence_pct: 88,
          confidence_tier: "high",
          dimensions: {
            correctness: { score, weight: 40 },
            security_contracts: { score: Math.min(100, score + 6), weight: 25 },
            spec_alignment: { score: Math.max(0, score - 8), weight: 20 },
            verification_hygiene: { score: Math.min(100, score + 12), weight: 15 },
          },
        },
      });
    }
    if (path.endsWith("/api/pull-requests")) {
      if (isEmptyQueue) return json({ pull_requests: [], repos: [] });
      const repoParam = url.searchParams.get("repo");
      const pull_requests = repoParam
        ? QUEUE_ROWS.filter((row) => `${row.owner}/${row.repo}` === repoParam)
        : QUEUE_ROWS;
      return json({ pull_requests, repos: REPO_OPTIONS_LIST });
    }
    if (path.endsWith("/api/targets")) {
      return json(isEmptyQueue ? { targets: [] } : TARGETS_BODY);
    }
    if (path.includes("/api/insights/token-usage")) return json(TOKEN_USAGE_BODY);
    if (path.includes("/api/insights/summary")) {
      const repoFilter = url.searchParams.get("repo") ?? "";
      const quality = {
        ...SUMMARY_BODY.quality_metrics,
        hotspot_files:
          repoFilter === ""
            ? SUMMARY_BODY.quality_metrics.hotspot_files
            : SUMMARY_BODY.quality_metrics.hotspot_files.filter((row) => row.repo === repoFilter),
        by_bot: config.botFallback
          ? [
              {
                bot_id: DASHBOARD_UX_V2_BOT_FALLBACK_ID,
                reviews: 9,
                addressed_findings: 11,
                total_credit_micros: 3_500_000,
                cost_per_addressed_finding_micros: 318_182,
              },
            ]
          : SUMMARY_BODY.quality_metrics.by_bot,
      };
      return json({ ...SUMMARY_BODY, quality_metrics: quality });
    }
    if (path.endsWith("/api/settings/review-usage")) return json(USAGE_BODY);
    if (path.endsWith("/api/billing/catalog")) return json({ packs: [] });
    if (path.endsWith("/api/billing")) return json(buildBillingBody());
    if (path.endsWith("/api/members")) return json(MEMBERS_BODY(role));
    if (path.endsWith("/api/members/invites")) return json({ invites: [] });
    return json({});
  }) as typeof fetch;

  const prevWindowFetch = window.fetch;
  const prevGlobalFetch = globalThis.fetch;
  window.fetch = fetchImpl;
  globalThis.fetch = fetchImpl;

  window.__DASHBOARD_UX_V2_HARNESS__ = {
    config,
    measure: () => measureDashboardUxV2(),
    ready: false,
  };

  return {
    config,
    boot,
    restore() {
      window.fetch = prevWindowFetch;
      globalThis.fetch = prevGlobalFetch;
      delete window.__DASHBOARD_UX_V2_HARNESS__;
      delete document.documentElement.dataset.harnessReady;
    },
  };
}

export function scenarioDomReady(config: DashboardUxV2Config): boolean {
  const doc = document;
  const paletteOk = !launchV1Extras.palette || doc.querySelector('[data-slot="command-palette-dialog"]') !== null;
  switch (config.view) {
    case "pr-queue": {
      return (
        doc.querySelectorAll("[data-group]").length === 4 &&
        doc.querySelectorAll('[data-slot="queue-score"]').length >= 4 &&
        doc.querySelectorAll('[data-slot="queue-failures"]').length >= 1 &&
        doc.querySelector('[role="combobox"]') !== null &&
        paletteOk
      );
    }
    case "pr-queue-empty":
      return (
        (config.member
          ? doc.querySelector('[data-slot="zero-repo-readonly-notice"]') !== null
          : doc.querySelector('[data-slot="zero-repo-onboarding"]') !== null) && paletteOk
      );
    case "pr-detail": {
      if (!paletteOk) return false;
      if (launchV1Extras.rerun && doc.querySelector('[data-slot="rerun-confirmation-banner"]') === null) return false;
      if (!launchV1Extras.drawer) {
        if (doc.querySelectorAll('[data-slot="finding-select"]').length < 2) return false;
        return launchV1Extras.score === null
          ? doc.querySelector('[data-slot="decision-brief"]') !== null
          : (doc.querySelector('[data-slot="score-gate-value"]')?.textContent ?? "").includes(String(launchV1Extras.score));
      }
      const textarea = doc.querySelector<HTMLTextAreaElement>('[data-slot="fix-prompt-textarea"]');
      return (
        doc.querySelectorAll('[data-slot="finding-select"]').length >= 2 &&
        doc.querySelector('[data-slot="fix-prompt-drawer"]') !== null &&
        textarea !== null &&
        textarea.value.length > 0
      );
    }
    case "insights": {
      if (!paletteOk) return false;
      const section = launchV1Extras.section;
      const activeOk =
        doc.querySelector(`[role="tab"][data-section="${section}"]`)?.getAttribute("data-state") === "active";
      const combo = doc.querySelector<HTMLInputElement>('[role="combobox"]');
      const comboRepoOk = config.repo === "" || combo?.value === config.repo;
      if (!activeOk || combo === null || !comboRepoOk) return false;
      if (section === "quality") return doc.querySelector('[data-slot="insights-quality-hotspots"]') !== null;
      if (section === "usage") {
        return (
          doc.querySelector('[data-slot="token-usage-kpis"]') !== null &&
          doc.querySelectorAll('[data-slot="chart-csv"]').length === 2
        );
      }
      return (
        doc.querySelectorAll('[role="tablist"] [role="tab"]').length === 3 &&
        doc.querySelector('[data-slot="insights-kpi-strip"]') !== null &&
        doc.querySelectorAll('[data-slot="chart-csv"]').length === 2
      );
    }
    case "topbar":
      return doc.querySelector('[data-slot="topbar-breadcrumb"] a') !== null && paletteOk;
  }
}

function HarnessController({ config }: { config: DashboardUxV2Config }) {
  useEffect(() => {
    let stopped = false;
    let openedDrawer = false;
    let clickedSection = false;
    let clickedPalette = false;
    let timer = 0;
    const tick = () => {
      if (stopped) return;
      if (config.view === "pr-detail" && launchV1Extras.drawer && !openedDrawer) {
        const trigger = document.querySelector<HTMLButtonElement>('[data-slot="copy-fix-prompt"]');
        if (trigger !== null && !trigger.disabled) {
          openedDrawer = true;
          trigger.click();
        }
      }
      if (config.view === "insights" && !clickedSection) {
        const tab = document.querySelector<HTMLButtonElement>(
          `[role="tab"][data-section="${launchV1Extras.section}"]`,
        );
        if (tab !== null) {
          clickedSection = true;
          if (tab.getAttribute("data-state") !== "active") tab.click();
        }
      }
      if (launchV1Extras.palette && !clickedPalette) {
        const trigger = document.querySelector<HTMLButtonElement>('[data-slot="command-palette-trigger"]');
        if (trigger !== null) {
          clickedPalette = true;
          trigger.click();
        }
      }
      if (scenarioDomReady(config)) {
        if (window.__DASHBOARD_UX_V2_HARNESS__) window.__DASHBOARD_UX_V2_HARNESS__.ready = true;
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

export function DashboardUxV2HarnessApp({ boot, config }: { boot: SpaBoot; config: DashboardUxV2Config }) {
  const pathname = window.location.pathname;
  const locale = config.locale;
  let body: React.ReactNode;
  switch (config.view) {
    case "pr-queue":
    case "pr-queue-empty":
    case "pr-detail":
      body = <PrQueuePage boot={boot} />;
      break;
    case "insights":
      body = <InsightsPage boot={boot} />;
      break;
    case "topbar":
      body = (
        <div
          data-overflow-probe="topbar-detail-content"
          className="flex flex-col gap-3 rounded-lg border border-(--border-default) bg-(--surface-card) p-4"
        >
          <h2 className="text-base font-semibold text-(--text-primary)">
            {t(locale, "nav.prs")} #{NUMBER}
          </h2>
          <p className="text-sm text-(--text-muted)">
            {t(locale, "pullRequests.queueSubtitle", { workspace: WORKSPACE_NAME, count: 6, live: 1 })}
          </p>
        </div>
      );
      break;
  }

  return (
    <Layout boot={boot} pathname={pathname} flash={null}>
      <div data-overflow-probe="view-content" className="flex min-w-0 flex-col gap-4">
        {body}
        <HarnessController config={config} />
      </div>
    </Layout>
  );
}

if (typeof document !== "undefined" && document.getElementById("harness-root") !== null) {
  const env = installDashboardUxV2Environment(window.location.search);
  void initLocaleMessages(env.boot.locale, "workspace").then(() => {
    const container = document.getElementById("harness-root")!;
    createRoot(container).render(<DashboardUxV2HarnessApp boot={env.boot} config={env.config} />);
  });
}
