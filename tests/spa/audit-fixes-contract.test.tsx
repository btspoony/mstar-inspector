import { describe, expect, test } from "bun:test";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { Window } from "happy-dom";
import { SidebarProvider } from "@design-system";
import type { SpaBoot } from "../../src/spa/boot";
import { AppSidebar } from "../../src/spa/components/AppSidebar";
import { PrQueueStream, prQueueGroupOf } from "../../src/spa/components/PrQueueStream";
import {
  AppInsightsTab,
  InsightsRecordsView,
  QualityMetricsSection,
  TokenUsageCharts,
  TokenUsageSection,
} from "../../src/spa/pages/AppInsightsTab";
import { BotsPage } from "../../src/spa/pages/BotsPage";
import { MembersPage } from "../../src/spa/pages/MembersPage";
import type {
  AppDetailSearch,
  FeedbackCandidates,
  InsightsSummary,
  PullRequestRow,
  TokenUsagePayload,
  UsableBotsPayload,
} from "../../src/spa/pages/data";
import type { QualityMetrics } from "../../src/spa/pages/insights-quality-data";
import { usePathname } from "../../src/spa/router";
import { buildSidebarModel } from "../../src/spa/shell";
import { WorkspaceBillingProvider } from "../../src/spa/workspace-billing";
import { installDom, withMarkup } from "./dom";
import { mountDetailView, scene } from "./pull-request-fixtures";

const NOW = "2026-12-28 10:00:00";

const QUALITY_METRICS: QualityMetrics = {
  total_findings: 10,
  addressed_count: 6,
  dismissed_count: 2,
  open_count: 2,
  addressed_rate: 0.6,
  dismissal_rate: 0.2,
  by_merge_class: {
    "must-fix": { total: 4, addressed: 3, dismissed: 0, open: 1 },
    "should-fix": { total: 3, addressed: 2, dismissed: 1, open: 0 },
    "may-fix": { total: 2, addressed: 1, dismissed: 1, open: 0 },
    nit: { total: 1, addressed: 0, dismissed: 0, open: 1 },
  },
  verified_fix_count: 5,
  non_fix_dismissal_count: 2,
  unverifiable_count: 3,
  unverifiable_by_reason: { b_reason: 2, a_reason: 2, c_reason: 5 },
  top_categories: [{ category: "correctness", count: 4 }],
  hotspot_files: [{ file_path: "src/a.ts", total: 5, addressed: 3, open: 2 }],
  total_credit_micros: 15_000_000,
  cost_per_addressed_finding_micros: 2_500_000,
  by_bot: [],
};

const SUMMARY: InsightsSummary = {
  window_days: 30,
  reviews_total: 8,
  findings_by_severity: [{ severity: "must-fix", count: 4 }],
  verdict_distribution: [{ verdict: "approve", count: 4 }],
  weekly_trend: [],
  daily_trend: [],
  findings_distribution: [],
  repos: [],
};

const TOKEN_USAGE: TokenUsagePayload = {
  window_days: 30,
  buckets: [
    {
      provider: "ark",
      model: "model-a",
      requests: 2,
      input: 120,
      cache_read: 10,
      cache_write: 0,
      output: 20,
      total: 150,
      cost_usd: 0.5,
    },
  ],
  total: { requests: 2, input: 120, cache_read: 10, cache_write: 0, output: 20, total: 150, cost_usd: 0.5 },
  attempts: 2,
  trend: {
    granularity: "day",
    buckets: [
      {
        bucket_start: "2026-08-17",
        requests: 2,
        input: 120,
        cache_read: 10,
        cache_write: 0,
        output: 20,
        total: 150,
        cost_usd: 0.5,
        attempts: 2,
      },
    ],
  },
};

const CANDIDATES: FeedbackCandidates = {
  path_ignore: [
    {
      kind: "path_ignore",
      key: "pi-1",
      filePath: "src/a.ts",
      count: 1,
      feedbackIds: ["fb-1"],
      signals: ["noisy_style"],
    },
  ],
  custom_rule: [],
};

const summaryFor = (tag: string, rate: number, filePath: string) => ({
  ...SUMMARY,
  quality_metrics: {
    ...QUALITY_METRICS,
    addressed_rate: rate,
    hotspot_files: [{ file_path: filePath, repo: `acme/${tag}`, total: 5, addressed: 3, open: 2 }],
  },
});

const usageFor = (model: string): TokenUsagePayload => ({
  ...TOKEN_USAGE,
  buckets: [{ ...TOKEN_USAGE.buckets[0]!, model }],
});

const workspaceBoot = (extra: Partial<SpaBoot> = {}): SpaBoot => ({
  locale: "en",
  login: "mallory",
  name: null,
  deploymentMode: "saas",
  workspaceRef: "ws-a",
  memberships: [
    { id: "ws-a", slug: "ws-a", name: "A", role: "owner", plan: "Pro", planId: "pro" },
    { id: "ws-b", slug: "ws-b", name: "B", role: "owner", plan: "Pro", planId: "pro" },
  ],
  ...extra,
});

const botsPayload = (name: string, workspaceId: string): UsableBotsPayload => ({
  workspace_id: workspaceId,
  plan_monthly_rp: null,
  rp_per_credit: 1000,
  shared_bot_allowed: true,
  bots: [
    {
      id: `bot-${workspaceId}`,
      name,
      description: null,
      workspace_id: workspaceId,
      workspace_name: workspaceId,
      owned: true,
      can_manage: true,
      scope: "owned",
      multiplier: 1,
      month_used_rp: 0,
      effective_ceiling: null,
      archived: false,
    },
  ],
});

const membersPayload = (login: string, workspaceId: string) => ({
  viewer: { role: "owner" },
  workspace: {
    plan: { id: "free", name: "Free" },
    memberLimit: 5,
    reviewAttemptsThisMonth: 0,
    pendingInvites: 0,
  },
  members: [
    {
      id: `u-${workspaceId}`,
      github_login: login,
      role: "member",
      created_at: "2026-01-01T00:00:00Z",
    },
  ],
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type FetchCall = { url: string; method: string; body?: Record<string, unknown> };

function recordingFetch(
  calls: FetchCall[],
  respond: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ url, method: init?.method ?? "GET", body });
    return respond(url, init);
  }) as typeof globalThis.fetch;
}

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) await act(async () => {});
}

async function mountNode(
  element: ReactElement,
  options: {
    url: string;
    fetchImpl?: typeof globalThis.fetch;
    boot?: SpaBoot;
    flushTimes?: number;
  },
) {
  const { win, cleanup } = installDom(options.url);
  if (options.boot !== undefined) {
    (win as unknown as { __BOOT__?: SpaBoot }).__BOOT__ = options.boot;
  }
  const realFetch = globalThis.fetch;
  if (options.fetchImpl !== undefined) globalThis.fetch = options.fetchImpl;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => root.render(element));
    await flush(options.flushTimes ?? 6);
  } catch (error) {
    globalThis.fetch = realFetch;
    cleanup();
    throw error;
  }
  return {
    container: container as unknown as HTMLElement,
    win: win as unknown as Window,
    rerender: async (next: ReactElement) => {
      await act(async () => root.render(next));
      await flush();
    },
    close: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

/** Re-renders the child when the router pathname changes, like the shell does. */
function PathnameHost({ render }: { render: () => ReactElement }) {
  usePathname();
  return render();
}

async function switchPathname(win: Window, next: string): Promise<void> {
  await act(async () => {
    win.history.pushState(null, "", next);
    win.dispatchEvent(new win.PopStateEvent("popstate"));
  });
  await flush(2);
}

const rowForVerdict = (verdict: string): PullRequestRow => ({
  owner: "acme",
  repo: "api",
  number: 1,
  title: "PR",
  state: "open",
  head_sha: "abc1234",
  first_seen_at: NOW,
  last_seen_at: NOW,
  reviewing: { state: "none" },
  latest_review: { verdict, reviewed_at: NOW },
  failure_count: 0,
});

describe("finding 005: workspace-switch cancellation and stale data clearing", () => {
  test("BotsPage ignores a stale ws-a response that resolves after ws-b is active", async () => {
    const wsA = Promise.withResolvers<Response>();
    const wsB = Promise.withResolvers<Response>();
    const calls: FetchCall[] = [];
    const fetchImpl = recordingFetch(calls, (url) => {
      if (url === "/dashboard/ws-a/api/review-bots") return wsA.promise;
      if (url === "/dashboard/ws-b/api/review-bots") return wsB.promise;
      return json({});
    });
    const boot = workspaceBoot();
    const view = await mountNode(
      createElement(PathnameHost, { render: () => createElement(BotsPage, { boot }) }),
      { url: "http://localhost/dashboard/ws-a/bots", fetchImpl },
    );
    try {
      const botReads = () =>
        calls.filter((call) => call.url.endsWith("/api/review-bots")).map((call) => call.url);
      expect(botReads()).toEqual(["/dashboard/ws-a/api/review-bots"]);

      await switchPathname(view.win, "/dashboard/ws-b/bots");
      expect(botReads()).toEqual(["/dashboard/ws-a/api/review-bots", "/dashboard/ws-b/api/review-bots"]);

      wsB.resolve(json(botsPayload("Workspace B Bot", "ws-b")));
      await flush();
      expect(view.container.textContent).toContain("Workspace B Bot");

      wsA.resolve(json(botsPayload("Workspace A Bot", "ws-a")));
      await flush();
      expect(view.container.textContent).toContain("Workspace B Bot");
      expect(view.container.textContent).not.toContain("Workspace A Bot");
    } finally {
      await view.close();
    }
  });

  test("MembersPage ignores a stale ws-a response that resolves after ws-b is active", async () => {
    const wsA = Promise.withResolvers<Response>();
    const wsB = Promise.withResolvers<Response>();
    const calls: FetchCall[] = [];
    const fetchImpl = recordingFetch(calls, (url) => {
      if (url === "/dashboard/ws-a/api/members") return wsA.promise;
      if (url === "/dashboard/ws-b/api/members") return wsB.promise;
      if (url.endsWith("/api/members/invites")) return json({ invites: [] });
      return json({});
    });
    const boot = workspaceBoot();
    const view = await mountNode(
      createElement(PathnameHost, {
        render: () => createElement(MembersPage, { boot, embedded: true }),
      }),
      { url: "http://localhost/dashboard/ws-a/members", fetchImpl },
    );
    try {
      const memberReads = () =>
        calls.filter((call) => call.url.endsWith("/api/members")).map((call) => call.url);
      expect(memberReads()).toEqual(["/dashboard/ws-a/api/members"]);

      await switchPathname(view.win, "/dashboard/ws-b/members");
      expect(memberReads()).toEqual(["/dashboard/ws-a/api/members", "/dashboard/ws-b/api/members"]);

      wsB.resolve(json(membersPayload("ws-b-member", "ws-b")));
      await flush();
      expect(view.container.textContent).toContain("ws-b-member");

      wsA.resolve(json(membersPayload("ws-a-member", "ws-a")));
      await flush();
      expect(view.container.textContent).toContain("ws-b-member");
      expect(view.container.textContent).not.toContain("ws-a-member");
    } finally {
      await view.close();
    }
  });

  test("AppInsightsTab clears stale quality when the workspace or scope changes", async () => {
    const wsB = Promise.withResolvers<Response>();
    const targetT2 = Promise.withResolvers<Response>();
    const calls: FetchCall[] = [];
    const fetchImpl = recordingFetch(calls, (url) => {
      if (url.includes("/api/targets/t-2/insights/summary")) return targetT2.promise;
      if (url.includes("/insights/summary")) {
        if (url.startsWith("/dashboard/ws-b/")) return wsB.promise;
        return json(summaryFor("ws-a", 0.3, "src/ws-a.ts"));
      }
      if (url.includes("/feedback/candidates")) return json({ custom_rule: [], path_ignore: [] });
      if (url.includes("token-usage")) return json(usageFor("model-a"));
      return json({});
    });
    const search: AppDetailSearch = { tab: "settings", window: "30", repo: "", pr: "", section: "quality" };
    const view = await mountNode(
      createElement(AppInsightsTab, {
        locale: "en",
        scope: { kind: "workspace" },
        search,
        onSearch: () => {},
      }),
      { url: "http://localhost/dashboard/ws-a/insights?section=quality", fetchImpl },
    );
    try {
      expect(view.container.querySelector('[data-slot="insights-quality"]')?.textContent).toContain("30.0%");
      expect(view.container.textContent).toContain("src/ws-a.ts");

      await switchPathname(view.win, "/dashboard/ws-b/insights?section=quality");
      expect(calls.some((call) => call.url.startsWith("/dashboard/ws-b/api/insights/summary?"))).toBe(true);
      expect(view.container.querySelector('[data-slot="insights-quality"]') === null).toBe(true);
      expect(view.container.querySelector('[data-slot="insights-quality-kpis"]') === null).toBe(true);
      expect(view.container.textContent).not.toContain("30.0%");
      expect(view.container.textContent).not.toContain("src/ws-a.ts");

      wsB.resolve(json(summaryFor("ws-b", 0.8, "src/ws-b.ts")));
      await flush();
      expect(view.container.querySelector('[data-slot="insights-quality"]')?.textContent).toContain("80.0%");
      expect(view.container.textContent).toContain("src/ws-b.ts");

      await view.rerender(
        createElement(AppInsightsTab, {
          locale: "en",
          scope: { kind: "target", targetId: "t-2" },
          search,
          onSearch: () => {},
        }),
      );
      expect(calls.some((call) => call.url.includes("/api/targets/t-2/insights/summary?"))).toBe(true);
      expect(view.container.querySelector('[data-slot="insights-quality"]') === null).toBe(true);
      expect(view.container.textContent).not.toContain("80.0%");
      expect(view.container.textContent).not.toContain("src/ws-b.ts");

      targetT2.resolve(json(summaryFor("target", 0.9, "src/target.ts")));
      await flush();
      expect(view.container.querySelector('[data-slot="insights-quality"]')?.textContent).toContain("90.0%");
      expect(view.container.textContent).toContain("src/target.ts");
    } finally {
      await view.close();
    }
  });

  test("TokenUsageSection clears stale usage when the workspace or scope changes", async () => {
    const wsB = Promise.withResolvers<Response>();
    const targetT9 = Promise.withResolvers<Response>();
    const calls: FetchCall[] = [];
    const fetchImpl = recordingFetch(calls, (url) => {
      if (url.includes("/api/targets/t-9/token-usage")) return targetT9.promise;
      if (url.includes("token-usage")) {
        if (url.startsWith("/dashboard/ws-b/")) return wsB.promise;
        return json(usageFor("model-ws-a"));
      }
      return json({});
    });
    const view = await mountNode(
      createElement(TokenUsageSection, {
        locale: "en",
        scope: { kind: "workspace" },
        windowDays: "30",
        repo: "",
      }),
      { url: "http://localhost/dashboard/ws-a/insights?section=usage", fetchImpl },
    );
    try {
      expect(view.container.querySelector('[data-slot="token-usage-kpis"]')).not.toBeNull();
      expect(view.container.textContent).toContain("model-ws-a");

      await switchPathname(view.win, "/dashboard/ws-b/insights?section=usage");
      expect(calls.some((call) => call.url.startsWith("/dashboard/ws-b/api/insights/token-usage?"))).toBe(true);
      expect(view.container.querySelector('[data-slot="token-usage-kpis"]') === null).toBe(true);
      expect(view.container.querySelector('[data-slot="token-usage-skeleton"]') === null).toBe(false);
      expect(view.container.textContent).not.toContain("model-ws-a");

      wsB.resolve(json(usageFor("model-ws-b")));
      await flush();
      expect(view.container.textContent).toContain("model-ws-b");

      await view.rerender(
        createElement(TokenUsageSection, {
          locale: "en",
          scope: { kind: "target", targetId: "t-9" },
          windowDays: "30",
          repo: "",
        }),
      );
      expect(calls.some((call) => call.url.includes("/api/targets/t-9/token-usage?"))).toBe(true);
      expect(view.container.querySelector('[data-slot="token-usage-kpis"]') === null).toBe(true);
      expect(view.container.textContent).not.toContain("model-ws-b");

      targetT9.resolve(json(usageFor("model-target")));
      await flush();
      expect(view.container.textContent).toContain("model-target");
    } finally {
      await view.close();
    }
  });
});

describe("finding 006: prQueueGroupOf verdict parity", () => {
  test("request_changes and fix prompt verdicts with zero failures group under attention", () => {
    for (const verdict of ["request_changes", "fix prompt"]) {
      expect(prQueueGroupOf(rowForVerdict(verdict)), verdict).toBe("attention");
    }
  });
});

describe("finding 007: truthful KPI cards", () => {
  test("KPI cards omit synthetic +0 and baseline copy when no real delta is supplied", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const markup = [
        renderToStaticMarkup(
          createElement(QualityMetricsSection, {
            locale,
            metrics: QUALITY_METRICS,
            scope: { kind: "workspace" },
            repo: "",
          }),
        ),
        renderToStaticMarkup(createElement(InsightsRecordsView, { locale, data: SUMMARY })),
        renderToStaticMarkup(createElement(TokenUsageCharts, { locale, usage: TOKEN_USAGE })),
      ];
      const forbidden = locale === "zh_CN" ? ["+0", "较上一期"] : ["+0", "vs previous"];
      for (const html of markup) {
        await withMarkup(html, (container) => {
          const cells = [
            ...container.querySelectorAll(
              '[data-slot="insights-quality-kpi"], [data-slot="insights-kpi"], [data-slot="token-usage-kpi"]',
            ),
          ];
          expect(cells.length).toBeGreaterThan(0);
          for (const cell of cells) {
            expect(cell.querySelector('[data-slot="metric-value"]')?.textContent?.trim()).not.toBe("");
            expect(cell.querySelector('[data-slot="kpi-delta"]') === null).toBe(true);
            expect(cell.querySelector('[data-slot="kpi-delta-baseline"]') === null).toBe(true);
            for (const text of forbidden) expect(cell.textContent ?? "").not.toContain(text);
          }
        });
      }
    }
  });
});

describe("finding 014: sidebar, PR queue, PR detail and insights a11y/i18n", () => {
  test("sidebar renders a localized zh-CN credits label instead of hardcoded English Credits", async () => {
    const calls: FetchCall[] = [];
    const billing = {
      workspaceId: "ws-a",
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
      credits: { balanceMicros: 90_000_000, reservedMicros: 0, includedRemainingMicros: 90_000_000 },
      lowBalanceWarningPercent: 22,
      pendingFreeGrant: null,
      lots: [],
      ledger: [],
    };
    const fetchImpl = recordingFetch(calls, (url) => {
      if (url.endsWith("/api/settings/review-usage")) {
        return json({
          month: "2026-12",
          sharedReviews: 2,
          ownReviews: 0,
          sharedBot: "available",
          plan: { id: "pro", name: "Pro" },
          usageBreakdown: { sharedCreditsMicros: 10_000_000, ownCreditsMicros: 0 },
          quota: null,
        });
      }
      if (url.endsWith("/api/billing/catalog")) return json({ checkoutOpen: true, plans: [], packs: [] });
      if (url.endsWith("/api/billing")) return json(billing);
      return json({});
    });
    const boot = workspaceBoot({
      locale: "zh_CN",
      workspaceRef: "ws-a",
      memberships: [{ id: "ws-a", slug: "ws-a", name: "A", role: "owner", plan: "Pro", planId: "pro" }],
    });
    const view = await mountNode(
      createElement(
        SidebarProvider,
        { defaultOpen: true },
        createElement(
          WorkspaceBillingProvider,
          { boot, workspaceRef: "ws-a" },
          createElement(AppSidebar, { model: buildSidebarModel(boot, "/dashboard/ws-a/repos") }),
        ),
      ),
      { url: "http://localhost/dashboard/ws-a/repos", fetchImpl, flushTimes: 16 },
    );
    try {
      const pill = view.container.querySelector('[data-slot="sidebar-footer"] [data-slot="top-up-pill"]');
      expect(pill).not.toBeNull();
      const leafTexts = [...pill!.querySelectorAll("*")]
        .filter((element) => element.children.length === 0)
        .map((element) => (element.textContent ?? "").trim())
        .filter((text) => text !== "");
      expect(leafTexts).not.toContain("Credits");
      expect(leafTexts.some((text) => /[\u4e00-\u9fff]/.test(text))).toBe(true);
    } finally {
      await view.close();
    }
  });

  test("PrQueueStream table or grid exposes valid row and cell ARIA roles", async () => {
    const markup = renderToStaticMarkup(
      createElement(PrQueueStream, {
        locale: "en",
        rows: [rowForVerdict("needs fixes"), rowForVerdict("ship it")],
        repos: ["acme/api"],
        repoFilter: "",
        onRepoFilterChange: () => {},
        onOpen: () => {},
        onRefresh: () => {},
        refreshing: false,
        loading: false,
      }),
    );
    await withMarkup(markup, (container) => {
      const surfaces = [...container.querySelectorAll('[role="table"], [role="grid"]')];
      expect(surfaces.length).toBeGreaterThan(0);
      for (const surface of surfaces) {
        const role = surface.getAttribute("role");
        expect(role === "table" || role === "grid").toBe(true);
        const rows = [...surface.querySelectorAll('[role="row"]')];
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          expect(row.getAttribute("role")).toBe("row");
          const children = [...row.children];
          expect(children.length).toBeGreaterThan(0);
          if (row.hasAttribute("data-row-key")) {
            for (const cell of children) {
              expect(cell.getAttribute("role")).toBe(role === "grid" ? "gridcell" : "cell");
            }
            if (role === "table") expect(row.getAttribute("aria-selected")).toBeNull();
          } else {
            expect(children.some((cell) => cell.getAttribute("role") === "columnheader")).toBe(true);
          }
        }
      }
    });
  });

  test("PR detail finding checkbox sits inside a 44px hit-area label while staying size-3.5", async () => {
    const { container, unmount } = await mountDetailView(scene());
    try {
      const boxes = [...container.querySelectorAll<HTMLInputElement>('[data-slot="finding-select"]')];
      expect(boxes.length).toBeGreaterThan(0);
      for (const box of boxes) {
        const boxClass = box.getAttribute("class") ?? "";
        expect(boxClass).toContain("size-3.5");
        expect(boxClass).not.toMatch(/(?:^|\s)(?:mobile:)?min-h-11(?:\s|$)/);
        expect(boxClass).not.toMatch(/(?:^|\s)(?:mobile:)?min-w-11(?:\s|$)/);
        const label = box.closest("label");
        expect(label).not.toBeNull();
        const labelClass = label!.getAttribute("class") ?? "";
        expect(labelClass).toMatch(/(?:^|\s)(?:mobile:)?min-h-11(?:\s|$)/);
        expect(labelClass).toMatch(/(?:^|\s)(?:mobile:)?min-w-11(?:\s|$)/);
      }
    } finally {
      await unmount();
    }
  });

  test("AppInsightsTab fails closed and renders no manager controls when membership is undefined", async () => {
    const fetchImpl = recordingFetch([], (url) => {
      if (url.includes("/feedback/candidates")) return json(CANDIDATES);
      if (url.includes("token-usage")) return json(TOKEN_USAGE);
      return json({ ...SUMMARY, quality_metrics: QUALITY_METRICS });
    });
    const search: AppDetailSearch = { tab: "settings", window: "30", repo: "", pr: "", section: "quality" };
    const view = await mountNode(
      createElement(AppInsightsTab, {
        locale: "en",
        scope: { kind: "workspace" },
        search,
        onSearch: () => {},
      }),
      {
        url: "http://localhost/dashboard/ws-a/insights?section=quality",
        fetchImpl,
        boot: {
          locale: "en",
          login: "octocat",
          name: "Octo Cat",
          workspaceRef: "ws-a",
          memberships: [],
        },
      },
    );
    try {
      const card = view.container.querySelector('[data-slot="feedback-promotion-candidates"]');
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain("src/a.ts");
      expect(card?.querySelector('[data-slot="feedback-promotion-submit"]') === null).toBe(true);
      expect(card?.querySelector("textarea") === null).toBe(true);
      expect(card?.querySelector("input") === null).toBe(true);
      expect(card?.querySelector('[role="combobox"]') === null).toBe(true);
      expect(card?.querySelector("button") === null).toBe(true);
    } finally {
      await view.close();
    }
  });
});
