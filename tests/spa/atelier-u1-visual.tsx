import { useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { initLocaleMessages, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { PrQueueStream } from "../../src/spa/components/PrQueueStream";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { MembersPage } from "../../src/spa/pages/MembersPage";
import { PrQueuePage } from "../../src/spa/pages/PrQueuePage";
import { clearQueryCache } from "../../src/spa/query-cache";
import type { PullRequestRow } from "../../src/spa/pages/data";

export const ATELIER_U1_VIEWS = [
  "queue",
  "queue-detail",
  "sidebar-collapsed",
  "settings-members",
  "legacy-members",
] as const;
export type AtelierU1View = (typeof ATELIER_U1_VIEWS)[number];

export const ATELIER_U1_THEMES = ["dark", "light"] as const;
export type AtelierU1Theme = (typeof ATELIER_U1_THEMES)[number];

export const ATELIER_U1_LOCALES = ["en", "zh_CN"] as const;
export type AtelierU1Locale = (typeof ATELIER_U1_LOCALES)[number];

export const ATELIER_U1_VIEWPORTS = [
  "1440x900",
  "375x812",
  "768x900",
  "1024x900",
  "1180x900",
] as const;
export type AtelierU1Viewport = (typeof ATELIER_U1_VIEWPORTS)[number];

export const ATELIER_U1_SCENARIOS = ["default", "fallback-fields", "member-readonly"] as const;
export type AtelierU1Scenario = (typeof ATELIER_U1_SCENARIOS)[number];

export type AtelierU1Config = {
  view: AtelierU1View;
  theme: AtelierU1Theme;
  locale: AtelierU1Locale;
  viewport: AtelierU1Viewport;
  scenario: AtelierU1Scenario;
};

export type AtelierU1ScenarioEntry = AtelierU1Config & { search: string };

export type AtelierU1Measure = {
  documentOverflow: number;
  containerOverflows: Array<{ slot: string; overflow: number }>;
  reviewingCount: number;
  queueRowLineCounts: number[];
  queueRailsInFirstLine: boolean;
  memberMetaOverlapCount: number;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  sidebarReviewingCountVisible: boolean;
  searchPlaceholderTruncated: boolean;
  topbarHeight: number;
  breadcrumbVisible: boolean;
  pulseVisible: boolean;
  activeTabVisible: boolean;
};

declare global {
  interface Window {
    __ATELIER_U1_HARNESS__?: {
      config: AtelierU1Config;
      measure: () => AtelierU1Measure;
    };
  }
}

const pick = <T extends string>(raw: string | null, allowed: readonly T[], fallback: T): T =>
  raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;

export function parseAtelierU1Config(search: string): AtelierU1Config {
  const params = new URLSearchParams(search);
  return {
    view: pick(params.get("view"), ATELIER_U1_VIEWS, "queue"),
    theme: pick(params.get("theme"), ATELIER_U1_THEMES, "dark"),
    locale: pick(params.get("locale"), ATELIER_U1_LOCALES, "en"),
    viewport: pick(params.get("viewport"), ATELIER_U1_VIEWPORTS, "1440x900"),
    scenario: pick(params.get("scenario"), ATELIER_U1_SCENARIOS, "default"),
  };
}

export function buildAtelierU1ScenarioTable(): AtelierU1ScenarioEntry[] {
  const entries: AtelierU1ScenarioEntry[] = [];
  for (const view of ATELIER_U1_VIEWS) {
    for (const theme of ATELIER_U1_THEMES) {
      for (const locale of ATELIER_U1_LOCALES) {
        for (const viewport of ATELIER_U1_VIEWPORTS) {
          const config: AtelierU1Config = { view, theme, locale, viewport, scenario: "default" };
          entries.push({ ...config, search: `?${new URLSearchParams({ view, theme, locale, viewport }).toString()}` });
        }
      }
    }
  }
  return entries;
}

export const ATELIER_U1_SCENARIO_TABLE: readonly AtelierU1ScenarioEntry[] = buildAtelierU1ScenarioTable();

function countVisualBands(elements: Element[], win: Window | null): number {
  const centers: number[] = [];
  for (const el of elements) {
    if (win && win.getComputedStyle(el).display === "none") continue;
    const rect = el.getBoundingClientRect();
    centers.push((rect.top + rect.bottom) / 2);
  }
  centers.sort((a, b) => a - b);
  let bands = 0;
  let last = Number.NEGATIVE_INFINITY;
  for (const center of centers) {
    if (center - last > 8) {
      bands += 1;
      last = center;
    }
  }
  return bands;
}

export function isSearchPlaceholderTruncated(input: HTMLInputElement | null): boolean {
  if (input === null || input.placeholder === "") return false;
  const win = input.ownerDocument.defaultView;
  // happy-dom has no canvas 2D context and no glyph layout; real browsers measure glyph width.
  const ctx = input.ownerDocument.createElement("canvas").getContext("2d");
  if (win === null || ctx === null) return false;
  const style = win.getComputedStyle(input);
  ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const horizontalPadding =
    (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
  if (input.clientWidth === 0) return false;
  const contentWidth = Math.max(0, input.clientWidth - horizontalPadding);
  return ctx.measureText(input.placeholder).width > contentWidth + 1;
}

function isRenderedWithin(
  el: Element | null,
  doc: Document,
  clipTo: Element | null = null,
): boolean {
  if (el === null) return false;
  const win = doc.defaultView;
  const cs = win?.getComputedStyle(el);
  if (cs?.display === "none" || cs?.visibility === "hidden") return false;
  for (let node: Element | null = el; node !== null; node = node.parentElement) {
    if (node.classList.contains("hidden")) return false;
  }
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0 && rect.left === 0 && rect.top === 0) return true;
  if (rect.width <= 0 || rect.height <= 0) return false;
  const vw = win?.innerWidth ?? Number.POSITIVE_INFINITY;
  if (rect.left < -0.5 || rect.right > vw + 0.5) return false;
  if (clipTo !== null) {
    const clip = clipTo.getBoundingClientRect();
    if (clip.width > 0 && (rect.left < clip.left - 0.5 || rect.right > clip.right + 0.5)) {
      return false;
    }
  }
  return true;
}

export function measureAtelierU1(doc: Document = document): AtelierU1Measure {
  const root = doc.documentElement;
  const win = doc.defaultView ?? null;
  const probes = Array.from(doc.querySelectorAll("[data-overflow-probe]"));
  const rows = Array.from(doc.querySelectorAll("[data-row-key]"));
  const railChecks: boolean[] = [];
  const queueRowLineCounts = rows.map((row) => {
    const line1 = row.querySelector('[data-slot="queue-line-1"]');
    const line2 = row.querySelector('[data-slot="queue-line-2"]');
    const children = [
      ...Array.from(line1?.children ?? []),
      ...Array.from(line2?.children ?? []),
    ];
    const r1 = line1?.getBoundingClientRect();
    for (const rail of row.querySelectorAll('[data-slot="queue-rail"]')) {
      const rr = rail.getBoundingClientRect();
      railChecks.push(
        r1 !== undefined && Math.abs((rr.top + rr.bottom) / 2 - (r1.top + r1.bottom) / 2) <= 4,
      );
    }
    return countVisualBands(children, win);
  });

  let memberMetaOverlapCount = 0;
  let prevRowBottom = Number.NEGATIVE_INFINITY;
  let prevMetaBottom = Number.NEGATIVE_INFINITY;
  for (const memberRow of doc.querySelectorAll('[data-slot="list-row"]')) {
    const rowRect = memberRow.getBoundingClientRect();
    const meta = memberRow.querySelector('[data-slot="list-row-meta"]');
    const metaRect = meta?.getBoundingClientRect();
    if (
      rowRect.top < prevRowBottom - 0.5 ||
      (metaRect !== undefined &&
        (metaRect.bottom > rowRect.bottom + 0.5 ||
          metaRect.top < rowRect.top - 0.5 ||
          metaRect.top < prevMetaBottom - 0.5))
    ) {
      memberMetaOverlapCount += 1;
    }
    prevRowBottom = rowRect.bottom;
    if (metaRect !== undefined) prevMetaBottom = metaRect.bottom;
  }

  const sidebar = doc.querySelector('[data-slot="sidebar"][data-collapsed]');
  const sidebarRect = sidebar?.getBoundingClientRect();
  const sidebarCollapsed = sidebar?.getAttribute("data-collapsed") === "true";
  const countBadge = sidebar?.querySelector('[data-slot="nav-reviewing-count"]');
  const countRect = countBadge?.getBoundingClientRect();
  const searchInput = doc.querySelector<HTMLInputElement>('input[type="search"]');
  const breadcrumbEl = doc.querySelector('[data-slot="topbar-breadcrumb"]');
  const topbarEl = breadcrumbEl?.closest("header") ?? doc.querySelector("header");
  const activeTabEl = doc.querySelector('[role="tab"][aria-selected="true"]');

  return {
    documentOverflow: Math.max(0, root.scrollWidth - root.clientWidth),
    containerOverflows: probes.map((el, index) => {
      const explicit = el.getAttribute("data-overflow-probe");
      const rowKey = el.getAttribute("data-row-key");
      const named =
        explicit !== null && explicit !== "" && explicit !== "true" ? explicit : null;
      const slot =
        named ??
        (rowKey !== null
          ? `row:${rowKey}`
          : el.getAttribute("data-slot") ?? `probe-${index}`);
      return { slot, overflow: Math.max(0, el.scrollWidth - el.clientWidth) };
    }),
    reviewingCount: doc.querySelectorAll('[data-group="reviewing"] [data-row-key]').length,
    queueRowLineCounts,
    queueRailsInFirstLine: railChecks.length === 0 ? true : railChecks.every(Boolean),
    memberMetaOverlapCount,
    sidebarWidth: sidebarRect?.width ?? 0,
    sidebarCollapsed,
    sidebarReviewingCountVisible:
      countBadge != null &&
      !countBadge.classList.contains("sr-only") &&
      (sidebarRect?.width === 0 || (countRect?.width ?? 0) > 0),
    searchPlaceholderTruncated: isSearchPlaceholderTruncated(searchInput),
    topbarHeight: topbarEl?.getBoundingClientRect().height ?? 0,
    breadcrumbVisible: isRenderedWithin(breadcrumbEl, doc, topbarEl),
    pulseVisible: isRenderedWithin(doc.querySelector('[data-slot="reviewing-pulse"]'), doc),
    activeTabVisible: isRenderedWithin(
      activeTabEl,
      doc,
      activeTabEl?.closest('[role="tablist"]') ?? null,
    ),
  };
}

const WORKSPACE_REF = "atelier-synth";
const BASE = `/dashboard/${WORKSPACE_REF}`;
const REPO_OWNER = "synth-labs";
const DETAIL_PR_NUMBER = 418;
const DETAIL_PR_KEY = `${REPO_OWNER}/web/${DETAIL_PR_NUMBER}`;

function buildQueueRows(scenario: AtelierU1Scenario): PullRequestRow[] {
  const rows: PullRequestRow[] = [
    {
      number: DETAIL_PR_NUMBER,
      owner: REPO_OWNER,
      repo: "web",
      title: "Add workspace billing export filter",
      state: "open",
      head_sha: `synth-head-${DETAIL_PR_NUMBER}`,
      first_seen_at: "2026-12-27 10:00:00",
      last_seen_at: "2026-12-28 09:30:00",
      reviewing: {
        state: "live",
        head_sha: `synth-head-${DETAIL_PR_NUMBER}`,
        acquired_at: "2026-12-28T08:00:00.000Z",
      },
      latest_review: {
        verdict: "needs fixes",
        reviewed_at: "2026-12-28 08:50:00",
        round: 2,
        severity_counts: { must_fix: 1, should_fix: 2, nit: 1 },
      },
      failure_count: 0,
    },
    {
      number: 417,
      owner: REPO_OWNER,
      repo: "api",
      title: "Guard workspace tenant gate on insights routes",
      state: "open",
      head_sha: "synth-head-417",
      first_seen_at: "2026-12-27 11:00:00",
      last_seen_at: "2026-12-28 09:25:00",
      reviewing: {
        state: "live",
        head_sha: "synth-head-417",
        acquired_at: "2026-12-28T08:00:00.000Z",
      },
      latest_review: null,
      failure_count: 0,
    },
    {
      number: 416,
      owner: REPO_OWNER,
      repo: "web",
      title: "Refactor settings members tab layout",
      state: "open",
      head_sha: "synth-head-416",
      first_seen_at: "2026-12-26 14:00:00",
      last_seen_at: "2026-12-28 08:40:00",
      reviewing: { state: "none" },
      latest_review: {
        verdict: "blocked",
        reviewed_at: "2026-12-28 08:40:00",
        round: 3,
        severity_counts: { must_fix: 3, should_fix: 1, nit: 0 },
      },
      failure_count: 2,
    },
    {
      number: 415,
      owner: REPO_OWNER,
      repo: "mobile",
      title: "Align collapsible sidebar touch targets",
      state: "open",
      head_sha: "synth-head-415",
      first_seen_at: "2026-12-26 15:00:00",
      last_seen_at: "2026-12-28 08:10:00",
      reviewing: { state: "none" },
      latest_review: { verdict: "needs fixes", reviewed_at: "2026-12-28 08:10:00" },
      failure_count: 0,
    },
    {
      number: 414,
      owner: REPO_OWNER,
      repo: "api",
      title: "Cache workspace insights summary reads",
      state: "open",
      head_sha: "synth-head-414",
      first_seen_at: "2026-12-25 09:00:00",
      last_seen_at: "2026-12-28 07:55:00",
      reviewing: { state: "unknown" },
      latest_review: {
        verdict: "ship it",
        reviewed_at: "2026-12-28 07:55:00",
        round: 1,
        severity_counts: { must_fix: 0, should_fix: 0, nit: 0 },
      },
      failure_count: 0,
    },
    {
      number: 413,
      owner: REPO_OWNER,
      repo: "web",
      title: "Tighten PR queue keyboard focus outline",
      state: "merged",
      head_sha: "synth-head-413",
      first_seen_at: "2026-12-24 09:00:00",
      last_seen_at: "2026-12-27 19:00:00",
      reviewing: { state: "none" },
      latest_review: { verdict: "ship it", reviewed_at: "2026-12-27 19:00:00" },
      failure_count: 0,
    },
  ];
  if (scenario !== "fallback-fields") return rows;
  return rows.map((row) =>
    row.latest_review === null
      ? row
      : { ...row, latest_review: { verdict: row.latest_review.verdict, reviewed_at: row.latest_review.reviewed_at } },
  );
}

const USAGE_BODY = {
  month: "2026-12",
  sharedReviews: 12,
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

const BILLING_BODY = {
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

const MEMBERS_PAYLOAD = (role: "owner" | "member") => ({
  viewer: { role },
  workspace: {
    plan: { id: "pro", name: "Pro" },
    memberLimit: 10,
    reviewAttemptsThisMonth: 12,
    pendingInvites: role === "owner" ? 1 : 0,
  },
  members: [
    { id: "u-synth-dana", github_login: "synth-dana", role: "owner", created_at: "2026-01-01T00:00:00.000Z" },
    { id: "u-synth-lee", github_login: "synth-lee", role: "admin", created_at: "2026-02-01T00:00:00.000Z" },
    { id: "u-synth-morgan", github_login: "synth-morgan", role: "member", created_at: "2026-03-01T00:00:00.000Z" },
    { id: "u-synth-rin", github_login: "synth-rin", role: "member", created_at: "2026-04-01T00:00:00.000Z" },
  ],
});

const INVITES_PAYLOAD = {
  invites: [
    {
      id: "inv-synth-1",
      github_login: "synth-invitee",
      role: "member",
      created_at: "2026-12-26T00:00:00.000Z",
      expires_at: "2027-01-02T00:00:00.000Z",
    },
  ],
};

const DETAIL_BODY = {
  pull_request: {
    number: DETAIL_PR_NUMBER,
    owner: REPO_OWNER,
    repo: "web",
    title: "Add workspace billing export filter",
    state: "open",
    head_sha: `synth-head-${DETAIL_PR_NUMBER}`,
    first_seen_at: "2026-12-27 10:00:00",
    last_seen_at: "2026-12-28 09:30:00",
    reviewing: {
      state: "live",
      head_sha: `synth-head-${DETAIL_PR_NUMBER}`,
      acquired_at: "2026-12-28T08:00:00.000Z",
    },
  },
  counts: { findings: 0, reviews: 0, failures: 0, must_fix: 0 },
  latest_review: {
    verdict: "ship it",
    model: "synth-model",
    provider: "synth-provider",
    reviewed_at: "2026-12-28 09:30:00",
    head_sha: `synth-head-${DETAIL_PR_NUMBER}`,
  },
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function targetUrlForView(config: AtelierU1Config): string {
  switch (config.view) {
    case "queue":
    case "sidebar-collapsed":
      return `${BASE}/prs`;
    case "queue-detail":
      return `${BASE}/prs?pr=${encodeURIComponent(DETAIL_PR_KEY)}`;
    case "settings-members":
      return `${BASE}/settings?tab=members`;
    case "legacy-members":
      return `${BASE}/members`;
  }
}

function buildBoot(config: AtelierU1Config): SpaBoot {
  const role = config.scenario === "member-readonly" ? "member" : "owner";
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
        name: "Atelier Synth Workspace",
        role,
        plan: "Pro",
        planId: "pro",
      },
    ],
  };
}

/**
 * Point the window at the view's real product route, install local-only fetch
 * answers and register `window.__ATELIER_U1_HARNESS__`. Shared by the browser
 * entry and the Bun contract test; `restore()` undoes globals for test teardown.
 */
export function installAtelierU1Environment(search: string): {
  config: AtelierU1Config;
  boot: SpaBoot;
  restore: () => void;
} {
  const config = parseAtelierU1Config(search);
  const boot = buildBoot(config);
  const [width, height] = config.viewport.split("x").map(Number);

  window.history.replaceState(null, "", targetUrlForView(config));
  window.__BOOT__ = boot;
  clearQueryCache();

  document.documentElement.dataset.theme = config.theme;
  document.documentElement.dataset.surface = "workspace";
  document.documentElement.dataset.viewport = config.viewport;
  document.documentElement.lang = config.locale === "zh_CN" ? "zh-CN" : "en";
  try {
    window.localStorage.setItem("mstar-theme", config.theme);
    window.localStorage.setItem("mstar.dashboard.theme", config.theme);
  } catch {
    // Storage unavailable (privacy mode): data-theme already carries the choice.
  }
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });

  const role = boot.memberships?.[0]?.role ?? "owner";
  const allRows = buildQueueRows(config.scenario);
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const raw = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    const url = new URL(raw, "http://127.0.0.1");
    const path = url.pathname;
    if (path.endsWith("/api/pull-requests")) {
      if (config.scenario === "member-readonly") return json({ error: "forbidden" }, 403);
      const repoParam = url.searchParams.get("repo");
      const pull_requests = repoParam
        ? allRows.filter((row) => `${row.owner}/${row.repo}` === repoParam || row.repo === repoParam)
        : allRows;
      return json({ pull_requests, repos: Array.from(new Set(allRows.map((row) => `${row.owner}/${row.repo}`))) });
    }
    if (path.endsWith("/feedback")) return json({ items: [] });
    if (path.includes("/pull-requests/")) {
      if (path.endsWith("/findings") || path.endsWith("/reviews") || path.endsWith("/failures")) {
        return json({ items: [], total: 0, limit: 10 });
      }
      return json(DETAIL_BODY);
    }
    if (path.endsWith("/api/members/invites")) return json(role === "member" ? { invites: [] } : INVITES_PAYLOAD);
    if (path.endsWith("/api/members")) return json(MEMBERS_PAYLOAD(role === "member" ? "member" : "owner"));
    if (path.endsWith("/api/settings/review-usage")) return json(USAGE_BODY);
    if (path.endsWith("/api/billing/catalog")) return json({ packs: [] });
    if (path.endsWith("/api/billing")) return json(BILLING_BODY);
    return json({});
  }) as typeof fetch;

  const prevWindowFetch = window.fetch;
  const prevGlobalFetch = globalThis.fetch;
  window.fetch = fetchImpl;
  globalThis.fetch = fetchImpl;

  window.__ATELIER_U1_HARNESS__ = {
    config,
    measure: () => measureAtelierU1(),
  };

  return {
    config,
    boot,
    restore() {
      window.fetch = prevWindowFetch;
      globalThis.fetch = prevGlobalFetch;
      delete window.__ATELIER_U1_HARNESS__;
    },
  };
}

function QueueStreamFixture({ locale, scenario }: { locale: Locale; scenario: AtelierU1Scenario }) {
  const [repoFilter, setRepoFilter] = useState("");
  const allRows = buildQueueRows(scenario);
  const rows = repoFilter === "" ? allRows : allRows.filter((row) => `${row.owner}/${row.repo}` === repoFilter);
  return (
    <PrQueueStream
      locale={locale}
      rows={rows}
      repos={Array.from(new Set(allRows.map((row) => `${row.owner}/${row.repo}`)))}
      repoFilter={repoFilter}
      onRepoFilterChange={setRepoFilter}
      onOpen={(row) => {
        window.history.replaceState(null, "", `${BASE}/prs?pr=${row.owner}/${row.repo}/${row.number}`);
      }}
      onRefresh={() => {}}
      refreshing={false}
      loading={false}
    />
  );
}

function SidebarCollapseEffect() {
  useEffect(() => {
    document.documentElement.dataset.sidebarSettled = "false";
    const timer = window.setTimeout(() => {
      document.querySelector<HTMLButtonElement>('[data-slot="sidebar-collapse-toggle"]')?.click();
      const startedAt = performance.now();
      const checkSettled = () => {
        const sidebar = document.querySelector<HTMLElement>('[data-slot="sidebar"][data-collapsed="true"]');
        const width = sidebar?.getBoundingClientRect().width ?? 0;
        if (width > 0 && Math.abs(width - 56) < 0.5) {
          document.documentElement.dataset.sidebarSettled = "true";
          return;
        }
        if (performance.now() - startedAt >= 2000) {
          document.documentElement.dataset.sidebarSettled = "timeout";
          return;
        }
        window.requestAnimationFrame(checkSettled);
      };
      window.requestAnimationFrame(checkSettled);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      delete document.documentElement.dataset.sidebarSettled;
    };
  }, []);
  return null;
}

export function AtelierU1HarnessApp({ boot, config }: { boot: SpaBoot; config: AtelierU1Config }) {
  const pathname = window.location.pathname;
  let body: ReactNode;
  switch (config.view) {
    case "queue":
      body = <PrQueuePage boot={boot} />;
      break;
    case "queue-detail":
      body = <PrQueuePage boot={boot} />;
      break;
    case "sidebar-collapsed":
      body = (
        <>
          <SidebarCollapseEffect />
          <QueueStreamFixture locale={boot.locale} scenario={config.scenario} />
        </>
      );
      break;
    case "settings-members":
      body = <WorkspaceSettingsPage boot={boot} />;
      break;
    case "legacy-members":
      body = <MembersPage boot={boot} />;
      break;
  }

  return (
    <Layout boot={boot} pathname={pathname} flash={null}>
      <div data-overflow-probe="page-content" className="flex min-w-0 flex-col">
        {body}
      </div>
    </Layout>
  );
}

if (typeof document !== "undefined" && document.getElementById("harness-root") !== null) {
  const env = installAtelierU1Environment(window.location.search);
  void initLocaleMessages(env.boot.locale, "workspace").then(() => {
    const container = document.getElementById("harness-root")!;
    createRoot(container).render(<AtelierU1HarnessApp boot={env.boot} config={env.config} />);
  });
}
