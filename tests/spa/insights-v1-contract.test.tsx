import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { HTMLElement as DomHTMLElement } from "happy-dom";
import { t } from "../../src/i18n";
import {
  AppInsightsTab,
  InsightsRecordsView,
  QualityMetricsSection,
  TokenUsageCharts,
} from "../../src/spa/pages/AppInsightsTab";
import { StackedBarChart } from "../../src/spa/components/charts/StackedBarChart";
import { TrendChart } from "../../src/spa/components/charts/TrendChart";
import {
  INSIGHTS_WINDOWS,
  parseInsights,
  scopedInsightsSummaryUrl,
  type AppDetailSearch,
  type InsightsSummary,
  type ReadScope,
  type TokenUsagePayload,
} from "../../src/spa/pages/data";
import type { QualityMetrics } from "../../src/spa/pages/insights-quality-data";
import { installDom, withMarkup } from "./dom";

const SUMMARY: InsightsSummary = {
  window_days: 30,
  reviews_total: 42,
  findings_by_severity: [
    { severity: "must-fix", count: 12 },
    { severity: "should-fix", count: 20 },
    { severity: "may-fix", count: 6 },
    { severity: "nit", count: 4 },
  ],
  verdict_distribution: [{ verdict: "approve", count: 30 }],
  weekly_trend: [],
  daily_trend: [
    { day_start: "2026-12-01", reviews: 20, findings: 22 },
    { day_start: "2026-12-02", reviews: 22, findings: 20 },
  ],
  findings_distribution: [
    {
      bucket_start: "2026-12-01",
      granularity: "day",
      by_severity: { "must-fix": 12, "should-fix": 20, "may-fix": 6, nit: 4 },
    },
  ],
  repos: ["acme/web", "acme/api"],
};

const EMPTY_SUMMARY: InsightsSummary = {
  ...SUMMARY,
  reviews_total: 0,
  findings_by_severity: [],
  verdict_distribution: [],
  daily_trend: [],
  findings_distribution: [],
};

const METRICS: QualityMetrics = {
  total_findings: 42,
  addressed_count: 30,
  dismissed_count: 4,
  open_count: 8,
  addressed_rate: 30 / 42,
  dismissal_rate: 4 / 42,
  by_merge_class: {
    "must-fix": { total: 12, addressed: 9, dismissed: 1, open: 2 },
    "should-fix": { total: 20, addressed: 15, dismissed: 2, open: 3 },
    "may-fix": { total: 6, addressed: 4, dismissed: 1, open: 1 },
    nit: { total: 4, addressed: 2, dismissed: 0, open: 2 },
  },
  verified_fix_count: 20,
  non_fix_dismissal_count: 2,
  unverifiable_by_reason: { sandbox_unavailable: 5, timeout: 3 },
  unverifiable_count: 9,
  top_categories: [
    { category: "correctness", count: 18 },
    { category: "security", count: 12 },
  ],
  hotspot_files: [
    { file_path: "src/a.ts", repo: "acme/web", total: 10, addressed: 6, open: 4, must_fix: 4 },
    { file_path: "src/b.ts", repo: "acme/api", total: 6, addressed: 4, open: 2, must_fix: 2 },
  ],
  total_credit_micros: 15_000_000,
  cost_per_addressed_finding_micros: 500_000,
  by_bot: [
    {
      bot_id: "bot-a",
      bot_name: "Sentinel",
      reviews: 42,
      addressed_findings: 30,
      total_credit_micros: 15_000_000,
      cost_per_addressed_finding_micros: 500_000,
    },
  ],
};

const EMPTY_METRICS: QualityMetrics = {
  ...METRICS,
  total_findings: 0,
  addressed_count: 0,
  dismissed_count: 0,
  open_count: 0,
  addressed_rate: null,
  dismissal_rate: null,
  verified_fix_count: 0,
  non_fix_dismissal_count: 0,
  unverifiable_count: 0,
  unverifiable_by_reason: {},
  top_categories: [],
  hotspot_files: [],
  total_credit_micros: 0,
  cost_per_addressed_finding_micros: null,
  by_bot: [],
};

const USAGE: TokenUsagePayload = {
  window_days: 30,
  buckets: [
    {
      provider: "openai",
      model: "gpt-5.2",
      requests: 42,
      input: 400000,
      cache_read: 100000,
      cache_write: 40000,
      output: 200000,
      total: 740000,
      cost_usd: 5.76,
    },
  ],
  total: { requests: 42, input: 400000, cache_read: 100000, cache_write: 40000, output: 200000, total: 740000, cost_usd: 5.76 },
  attempts: 42,
  trend: {
    granularity: "day",
    buckets: [
      {
        bucket_start: "2026-12-01",
        requests: 42,
        input: 400000,
        cache_read: 100000,
        cache_write: 40000,
        output: 200000,
        total: 740000,
        cost_usd: 5.76,
        attempts: 42,
      },
    ],
  },
};

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

const CHART_DIR = join(import.meta.dir, "..", "..", "src", "spa", "components", "charts");

function deepestWithText(root: Element, needles: readonly string[]): Element | null {
  const matches = [...root.querySelectorAll("*")].filter((node) => {
    const text = node.textContent ?? "";
    return needles.every((needle) => text.includes(needle));
  });
  matches.sort((left, right) => (left.textContent ?? "").length - (right.textContent ?? "").length);
  return matches[0] ?? null;
}

function isZeroDeltaText(value: string): boolean {
  return /^[+-]?0(?:[.,]0+)?%?$/.test(value.trim());
}

async function expectHairlineKpis(
  markup: string,
  cellSlot: string,
  stripSlot: string,
  expectedCells: number,
): Promise<void> {
  await withMarkup(markup, (container) => {
    const cells = [...container.querySelectorAll(`[data-slot="${cellSlot}"]`)];
    expect(cells).toHaveLength(expectedCells);
    for (const cell of cells) {
      const classList = cell.getAttribute("class") ?? "";
      expect(classList).not.toContain("bg-(--surface-card)");
      expect(classList).not.toContain("rounded-(--radius-control)");
      const numeral = [...cell.querySelectorAll("*")].find((node) =>
        /(?:^|\s)typo-numeral-28(?:\s|$)/.test(node.getAttribute("class") ?? ""),
      );
      expect(numeral, `KPI value uses typo-numeral-28 in ${cell.textContent ?? ""}`).toBeDefined();
      expect((numeral?.textContent ?? "").trim()).not.toBe("");
      const delta = cell.querySelector('[data-slot="kpi-delta"]');
      if (delta !== null && isZeroDeltaText(delta.textContent ?? "")) {
        expect(delta.getAttribute("class") ?? "").not.toMatch(/tone-(?:success|danger)-fg/);
      }
    }
    const strip = container.querySelector(`[data-slot="${stripSlot}"]`);
    expect(strip).not.toBeNull();
    expect(strip?.getAttribute("class") ?? "").toMatch(/(?:^|\s)(?:divide-|border-)/);
    for (const delta of container.querySelectorAll('[data-slot="kpi-delta"]')) {
      if (isZeroDeltaText(delta.textContent ?? "")) {
        expect(delta.getAttribute("class") ?? "").not.toMatch(/tone-(?:success|danger)-fg/);
      }
    }
  });
}

async function mountInsights(options: {
  scope: ReadScope;
  search?: AppDetailSearch;
  locale?: "en" | "zh_CN";
  summary?: unknown;
}) {
  const { win, cleanup } = installDom("http://localhost/dashboard");
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  const searches: AppDetailSearch[] = [];
  const body = options.summary ?? SUMMARY;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    return json(url.includes("token-usage") ? USAGE : body);
  }) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const search: AppDetailSearch = options.search ?? { tab: "settings", window: "30", repo: "", pr: "" };
  const locale = options.locale ?? "en";
  const render = async (scope: ReadScope): Promise<void> => {
    await act(async () =>
      root.render(
        createElement(AppInsightsTab, {
          locale,
          scope,
          search,
          onSearch: (next: AppDetailSearch) => {
            searches.push(next);
          },
          canManage: true,
        }),
      ),
    );
    await act(async () => {});
  };
  await render(options.scope);
  return {
    win,
    container: container as unknown as DomHTMLElement,
    urls,
    searches,
    rerender: render,
    close: async (): Promise<void> => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

function expectCrosshairTooltip(fileName: string): void {
  const source = readFileSync(join(CHART_DIR, fileName), "utf8");
  const tooltip = /<Tooltip\b[\s\S]*?\/>/.exec(source)?.[0] ?? "";
  expect(tooltip, `${fileName} renders a Tooltip`).not.toBe("");
  expect(source).not.toMatch(/cursor\s*=\s*\{\s*false\s*\}/);
  expect(tooltip).not.toMatch(/cursor\s*=\s*\{\s*false\s*\}/);
  expect(tooltip).toMatch(/\bcursor\s*=/);
  const inlineObject = /cursor\s*=\s*\{\s*\{([\s\S]*?)\}\s*\}/.exec(tooltip);
  if (inlineObject !== null) {
    expect(inlineObject[1], `${fileName} crosshair cursor stroke token`).toMatch(/--border-(?:strong|default)/);
    return;
  }
  if (/cursor\s*=\s*\{\s*</.test(tooltip)) {
    expect(source, `${fileName} custom crosshair stroke token`).toMatch(/--border-(?:strong|default)/);
    return;
  }
  const identifier = /\bcursor\s*=\s*\{\s*([A-Za-z_$][\w$]*)\s*\}/.exec(tooltip)?.[1];
  if (identifier !== undefined) {
    expect(source, `${fileName} crosshair cursor config`).toMatch(/--border-(?:strong|default)/);
    return;
  }
  throw new Error(`${fileName} Tooltip cursor must not be false and must use a crosshair border token`);
}

describe("insights hairline KPI contract", () => {
  test("trend, quality and token-usage KPI strips render hairline cells with numeral-28 values", async () => {
    const trendHtml = renderToStaticMarkup(
      createElement(InsightsRecordsView, { locale: "en", data: SUMMARY }),
    );
    await expectHairlineKpis(trendHtml, "insights-kpi", "insights-kpi-strip", 3);

    const qualityHtml = renderToStaticMarkup(
      createElement(QualityMetricsSection, {
        locale: "en",
        metrics: METRICS,
        scope: { kind: "workspace" },
        repo: "",
      }),
    );
    await expectHairlineKpis(qualityHtml, "insights-quality-kpi", "insights-quality-kpis", 4);

    const usageHtml = renderToStaticMarkup(
      createElement(TokenUsageCharts, { locale: "en", usage: USAGE }),
    );
    await expectHairlineKpis(usageHtml, "token-usage-kpi", "token-usage-kpis", 4);
  });
});

describe("insights controls and scope isolation", () => {
  test("mounted workspace tab renders a pill segmented window switch and searchable repo combobox", async () => {
    const page = await mountInsights({ scope: { kind: "workspace" } });
    try {
      const segment = page.container.querySelector('[data-slot="insights-window-segment"]');
      expect(segment).not.toBeNull();
      const segmentClass = segment?.getAttribute("class") ?? "";
      expect(segmentClass).toMatch(/rounded-\(--radius-pill\)|rounded-full/);
      const buttons = [...(segment?.querySelectorAll("button") ?? [])];
      expect(buttons).toHaveLength(3);
      expect(buttons.map((button) => (button.textContent ?? "").trim())).toEqual(["7d", "30d", "90d"]);
      expect(buttons.map((button) => button.getAttribute("aria-pressed"))).toEqual(["false", "true", "false"]);

      const toolbar = page.container.querySelector('[role="region"]');
      expect(toolbar?.querySelector('input[role="combobox"]')).not.toBeNull();
      expect(toolbar?.querySelectorAll("select")).toHaveLength(0);

      const sevenDays = buttons[0];
      expect(sevenDays).toBeDefined();
      await act(async () => {
        sevenDays?.click();
      });
      expect(page.searches.length).toBeGreaterThan(0);
      expect(page.searches[page.searches.length - 1]?.window).toBe("7");
    } finally {
      await page.close();
    }
  });

  test("workspace and target summary URLs stay isolated and a scope change re-fetches the new scope path", async () => {
    expect(INSIGHTS_WINDOWS).toEqual(["7", "30", "90"]);
    expect(parseInsights(SUMMARY)).not.toBeNull();

    const workspaceUrl = scopedInsightsSummaryUrl("/dashboard", { kind: "workspace" }, "30", "");
    expect(workspaceUrl.startsWith("/dashboard/api/insights/summary?")).toBe(true);
    const workspaceParams = new URL(workspaceUrl, "http://localhost").searchParams;
    expect(workspaceParams.get("window")).toBe("30");
    expect(workspaceParams.get("include")).toBe("repos");

    const targetUrl = scopedInsightsSummaryUrl(
      "/dashboard",
      { kind: "target", targetId: "t-1" },
      "30",
      "",
    );
    expect(targetUrl.startsWith("/dashboard/api/targets/t-1/insights/summary?")).toBe(true);
    const targetParams = new URL(targetUrl, "http://localhost").searchParams;
    expect(targetParams.get("window")).toBe("30");
    expect(targetParams.get("include")).toBe("repos");

    const page = await mountInsights({ scope: { kind: "workspace" } });
    try {
      expect(page.urls[0]).toBe("/dashboard/api/insights/summary?window=30&include=repos");
      const before = page.urls.length;
      await page.rerender({ kind: "target", targetId: "t-2" });
      expect(page.urls.length).toBeGreaterThan(before);
      expect(page.urls.some((url) => url.startsWith("/dashboard/api/targets/t-2/insights/summary?"))).toBe(true);
      const refetched = page.urls[page.urls.length - 1] ?? "";
      expect(refetched.startsWith("/dashboard/api/targets/t-2/insights/summary?")).toBe(true);
      expect(refetched).toContain("window=30");
      expect(refetched).toContain("include=repos");
    } finally {
      await page.close();
    }
  });
});

describe("insights honest empty states", () => {
  test("empty records render the muted empty copy without a KPI strip and zero-finding quality keeps neutral rates", async () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(InsightsRecordsView, { locale: "en", data: EMPTY_SUMMARY }),
    );
    expect(emptyHtml).toContain(t("en", "insights.emptyTitle"));
    expect(emptyHtml).not.toContain('data-slot="insights-kpi"');
    expect(emptyHtml).not.toContain('data-slot="insights-kpi-strip"');

    const qualityHtml = renderToStaticMarkup(
      createElement(QualityMetricsSection, {
        locale: "en",
        metrics: EMPTY_METRICS,
        scope: { kind: "workspace" },
        repo: "",
      }),
    );
    await withMarkup(qualityHtml, (container) => {
      expect(container.textContent ?? "").toContain("—");
      const emptyCopies = [
        t("en", "insights.quality.emptyCategories"),
        t("en", "insights.quality.emptyHotspots"),
        t("en", "insights.quality.emptyBots"),
      ];
      for (const copy of emptyCopies) {
        const node = deepestWithText(container, [copy]);
        expect(node, copy).not.toBeNull();
        expect(node?.getAttribute("class") ?? "").toMatch(/text-muted|text-\(--text-muted\)/);
      }
      const hotspots = container.querySelector('[data-slot="insights-quality-hotspots"]');
      expect(hotspots?.textContent ?? "").not.toMatch(/近\s*\d+\s*天|last\s+\d+\s+days?/i);
    });
  });
});

describe("insights charts and hotspots", () => {
  test("trend and stacked charts use a non-false crosshair tooltip and a pill CSV export trigger", async () => {
    expectCrosshairTooltip("TrendChart.tsx");
    expectCrosshairTooltip("StackedBarChart.tsx");
    expect(typeof TrendChart).toBe("function");
    expect(typeof StackedBarChart).toBe("function");

    const html = renderToStaticMarkup(createElement(TokenUsageCharts, { locale: "en", usage: USAGE }));
    await withMarkup(html, (container) => {
      const triggers = [...container.querySelectorAll('[data-slot="chart-csv"]')];
      expect(triggers.length).toBeGreaterThan(0);
      for (const trigger of triggers) {
        expect(trigger.getAttribute("class") ?? "").toMatch(/rounded-\(--radius-pill\)|rounded-full/);
      }
    });
  });

  test("workspace-wide hotspots include a repo column, hover highlight and filtered PR queue drill-down", async () => {
    const html = renderToStaticMarkup(
      createElement(QualityMetricsSection, {
        locale: "en",
        metrics: METRICS,
        scope: { kind: "workspace" },
        repo: "",
      }),
    );
    await withMarkup(html, (container) => {
      const section = container.querySelector('[data-slot="insights-quality-hotspots"]');
      expect(section).not.toBeNull();
      const headers = [...(section?.querySelectorAll("th") ?? [])].map((node) => (node.textContent ?? "").trim());
      expect(headers).toContain("Repo");
      const rows = [...(section?.querySelectorAll("tbody tr") ?? [])];
      expect(rows.length).toBe(2);
      const expectedRepos = ["acme/web", "acme/api"];
      rows.forEach((row, index) => {
        expect(row.getAttribute("class") ?? "").toMatch(/hover:|orbit-row/);
        const link = row.querySelector("a[href]");
        expect(link).not.toBeNull();
        const href = link?.getAttribute("href") ?? "";
        const url = new URL(href, "http://localhost");
        expect(url.pathname).toMatch(/\/prs$/);
        expect(url.pathname).not.toContain("/api/");
        expect(url.pathname).not.toContain("/pull-requests");
        expect(url.searchParams.get("repo")).toBe(expectedRepos[index] ?? null);
      });
    });

    const zhHtml = renderToStaticMarkup(
      createElement(QualityMetricsSection, {
        locale: "zh_CN",
        metrics: METRICS,
        scope: { kind: "workspace" },
        repo: "",
      }),
    );
    expect(zhHtml).toContain("仓库");

    const hiddenCases: Array<{ scope: ReadScope; repo: string }> = [
      { scope: { kind: "workspace" }, repo: "acme/web" },
      { scope: { kind: "target", targetId: "t-1" }, repo: "" },
    ];
    for (const item of hiddenCases) {
      const scoped = renderToStaticMarkup(
        createElement(QualityMetricsSection, {
          locale: "en",
          metrics: METRICS,
          scope: item.scope,
          repo: item.repo,
        }),
      );
      await withMarkup(scoped, (container) => {
        const headers = [...container.querySelectorAll('[data-slot="insights-quality-hotspots"] th')].map((node) =>
          (node.textContent ?? "").trim(),
        );
        expect(headers).not.toContain("Repo");
      });
    }
  });
});
