import { describe, expect, test } from "bun:test";
import { act, createElement, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { HTMLElement as DomHTMLElement } from "happy-dom";
import {
  AppInsightsTab,
  CalibrationSummary,
  InsightsRecordsView,
  QualityMetricsSection,
  TokenUsageCharts,
  TokenUsageTable,
  formatCompactTokens,
} from "../../src/spa/pages/AppInsightsTab";
import { StackedBarChart } from "../../src/spa/components/charts/StackedBarChart";
import { TrendChart } from "../../src/spa/components/charts/TrendChart";
import { parseInsights, parseInsightsCalibration, type AppDetailSearch, type InsightsSummary } from "../../src/spa/pages/data";
import type { QualityMetrics } from "../../src/spa/pages/insights-quality-data";
import { installDom, withMarkup } from "./dom";

const USAGE = {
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
  total: {
    requests: 42,
    input: 400000,
    cache_read: 100000,
    cache_write: 40000,
    output: 200000,
    total: 740000,
    cost_usd: 5.76,
  },
  attempts: 42,
  trend: {
    granularity: "day" as const,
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
  daily_trend: [{ day_start: "2026-12-01", reviews: 42, findings: 42 }],
  findings_distribution: [
    {
      bucket_start: "2026-12-01",
      granularity: "day",
      by_severity: { "must-fix": 12, "should-fix": 20, "may-fix": 6, nit: 4 },
    },
  ],
  repos: ["acme/web"],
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
  unverifiable_by_reason: { sandbox_unavailable: 5, timeout: 3, custom_reason: 1 },
  unverifiable_count: 9,
  top_categories: [
    { category: "correctness", count: 18 },
    { category: "security", count: 12 },
    { category: "perf", count: 7 },
    { category: "custom_cat", count: 5 },
  ],
  hotspot_files: [{ file_path: "src/a.ts", repo: "acme/web", total: 10, addressed: 6, open: 4 }],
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

async function mountElement(el: ReactElement): Promise<{
  container: DomHTMLElement;
  unmount: () => Promise<void>;
}> {
  const { win, cleanup } = installDom("http://localhost/");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(el);
  });
  return {
    container: container as unknown as DomHTMLElement,
    unmount: async () => {
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

describe("AC-6 Quality Insights hero polish", () => {
  test("formatCompactTokens produces 740K / 17.6K and keeps sub-thousand counts exact", () => {
    expect(formatCompactTokens(740000)).toBe("740K");
    expect(formatCompactTokens(17600)).toBe("17.6K");
    expect(formatCompactTokens(999)).toBe("999");
    expect(formatCompactTokens(0)).toBe("0");
  });

  test("TokenUsageCharts formats hero KPIs with exact title tooltips and table values, cost slot 1, and no duplicate summary paragraphs", async () => {
    const { container, unmount } = await mountElement(
      createElement(
        "div",
        null,
        createElement(TokenUsageCharts, { locale: "en", usage: USAGE }),
        createElement(TokenUsageTable, { locale: "en", usage: USAGE }),
      ),
    );
    try {
      const cells = [...container.querySelectorAll('[data-slot="token-usage-kpi"]')];
      expect(cells).toHaveLength(4);
      const valueText = (cell: Element) => cell.querySelectorAll("span")[1]?.textContent ?? "";
      expect(valueText(cells[0] as unknown as Element)).toBe("740K");
      expect(cells[0]?.getAttribute("title")).toBe("740000");
      expect(valueText(cells[1] as unknown as Element)).toBe("$5.76");
      expect(cells[1]?.getAttribute("title")).toBe("5.76");
      expect(valueText(cells[2] as unknown as Element)).toBe("17.6K");
      expect(cells[2]?.getAttribute("title")).toBe(String(740000 / 42));
      expect(valueText(cells[3] as unknown as Element)).toBe("$0.14");
      expect(cells[3]?.getAttribute("title")).toBe(String(5.76 / 42));

      const grid = container.querySelector('[data-slot="charts-grid"]')!;
      const costChart = grid.children[1]!;
      expect(costChart.className).toContain("rounded-(--radius-container)");
      expect(costChart.querySelector(".chart-legend-swatch")?.className).toContain("chart-swatch-1");
      expect(costChart.querySelector(".chart-legend")).toBeNull();
      expect(costChart.querySelector('[data-slot="chart-csv"]')?.parentElement?.firstElementChild?.textContent).toContain(
        "Cost",
      );
      const csvHeader = costChart.querySelector('[data-slot="chart-csv"]')?.parentElement;
      expect(csvHeader?.getAttribute("class") ?? "").toContain("flex min-w-0 flex-wrap items-center gap-2");
      expect(csvHeader?.parentElement?.getAttribute("class") ?? "").toContain(
        "flex-wrap items-start justify-between gap-2",
      );
      const costBars = [...costChart.querySelectorAll("path.recharts-rectangle")];
      expect(costBars.length).toBeGreaterThan(0);
      for (const bar of costBars) expect(bar.getAttribute("class")).toContain("chart-fill-1");
      expect(costChart.querySelectorAll(".chart-fill-4")).toHaveLength(0);

      for (const cell of cells) {
        expect(cell.className).not.toContain("bg-(--surface-card)");
        expect(cell.className).not.toContain("rounded-(--radius-control)");
        expect(cell.querySelector(".typo-numeral-28")?.textContent?.trim()).not.toBe("");
        expect(cell.children).toHaveLength(3);
        const delta = cell.querySelector('[data-slot="kpi-delta"]');
        expect(delta?.textContent).toBe("+0");
        expect(delta?.getAttribute("class") ?? "").toContain("text-(--text-muted)");
        expect(delta?.getAttribute("class") ?? "").not.toMatch(/tone-(?:success|danger)-fg/);
        const deltaBaseline = cell.querySelector('[data-slot="kpi-delta-baseline"]');
        expect(deltaBaseline?.textContent).toBe("vs previous");
        expect(deltaBaseline?.getAttribute("class") ?? "").toContain("text-(--text-muted)");
        expect(deltaBaseline?.previousElementSibling).toBe(delta ?? undefined);
      }
      const text = container.textContent ?? "";
      expect(text).not.toContain("Window total:");
      expect(text).not.toContain("Per attempt with recorded usage:");
      expect(text).toContain("estimate");
      expect(text).toContain("740,000");
      expect(text).toContain("$5.7600");
    } finally {
      await unmount();
    }
  });

  test("charts render dashed horizontal-only grids, bottom legends, no axis lines, and only top stacked bars rounded", async () => {
    for (const [index, el] of [
      createElement(StackedBarChart, {
        ariaLabel: "Severity",
        buckets: [
          { bucket_start: "2026-12-01", granularity: "day" as const, values: { a: 50, b: 100 } },
          { bucket_start: "2026-12-02", granularity: "day" as const, values: { a: 80, b: 120 } },
        ],
        series: [
          { key: "a", label: "A", slot: 4 as const },
          { key: "b", label: "B", slot: 3 as const },
        ],
      }),
      createElement(TrendChart, {
        ariaLabel: "Trend",
        points: [
          { week: "2026-12-01", reviews: 60, findings: 100 },
          { week: "2026-12-08", reviews: 90, findings: 120 },
        ],
        seriesLabels: { reviews: "Reviews", findings: "Findings" },
      }),
    ].entries()) {
      const { container, unmount } = await mountElement(el);
      try {
        const hLines = [...container.querySelectorAll(".recharts-cartesian-grid-horizontal line")];
        expect(hLines.length).toBeGreaterThan(0);
        for (const line of hLines) expect(line.getAttribute("stroke-dasharray")).toBe("3 3");
        expect(container.querySelectorAll(".recharts-cartesian-grid-vertical line")).toHaveLength(0);
        expect(container.querySelectorAll(".recharts-cartesian-axis-line")).toHaveLength(0);

        const legend = container.querySelector(".chart-legend");
        const svg = container.querySelector("svg");
        expect(legend && svg ? svg.compareDocumentPosition(legend) & 4 : 0).toBeTruthy();

        const lower = [...container.querySelectorAll("path.chart-fill-4")];
        const top = [...container.querySelectorAll("path.chart-fill-3")];
        if (index === 0) {
          expect(lower.length).toBeGreaterThan(0);
          for (const bar of lower) expect(bar.getAttribute("d") ?? "").not.toMatch(/A 4,4/);
          for (const bar of top) expect(bar.getAttribute("d") ?? "").toMatch(/A 4,4/);
        } else {
          expect(container.querySelectorAll(".recharts-rectangle")).toHaveLength(0);
          const lineClasses = [...container.querySelectorAll("g.recharts-line")].map(
            (node) => node.getAttribute("class") ?? "",
          );
          expect(lineClasses.some((cls) => cls.includes("chart-stroke-5"))).toBe(true);
          expect(lineClasses.some((cls) => cls.includes("chart-stroke-1"))).toBe(true);
        }
      } finally {
        await unmount();
      }
    }
  });

  test("severity legends localize in zh_CN and en with zero raw severity slugs in zh_CN", async () => {
    const zhHtml = renderToStaticMarkup(createElement(InsightsRecordsView, { locale: "zh_CN", data: SUMMARY }));
    await withMarkup(zhHtml, (container) => {
      const labels = [...container.querySelectorAll(".chart-legend-label")].map((el) => el.textContent);
      expect(labels).toEqual(["必须修复", "建议修复", "可选改进", "细微提示", "审查", "发现"]);
      expect(container.querySelectorAll(".chart-legend")).toHaveLength(0);
      expect(container.textContent).not.toContain("must-fix");
      expect(container.textContent).not.toContain("should-fix");
      expect(
        [...container.querySelectorAll('[data-slot="chart-subtitle"]')].map((el) => el.textContent),
      ).toEqual(["必须修复占 29%，峰值在 建议修复", "窗口内共 42 次审查 · 42 个发现"]);
    });
    const enHtml = renderToStaticMarkup(createElement(InsightsRecordsView, { locale: "en", data: SUMMARY }));
    await withMarkup(enHtml, (container) => {
      const labels = [...container.querySelectorAll(".chart-legend-label")].map((el) => el.textContent);
      expect(labels).toEqual(["Must fix", "Should fix", "May fix", "Nit", "Reviews", "Findings"]);
      expect(
        [...container.querySelectorAll('[data-slot="chart-subtitle"]')].map((el) => el.textContent),
      ).toEqual(["Must-fix 29%; peak Should fix", "In this window: 42 reviews · 42 findings"]);
    });
  });

  test("QualityMetricsSection localizes categories and failure reasons with safe fallback and keeps all tables", async () => {
    const html = renderToStaticMarkup(
      createElement(QualityMetricsSection, { locale: "zh_CN", metrics: METRICS }),
    );
    await withMarkup(html, (container) => {
      const text = container.textContent ?? "";
      expect(text).not.toContain("sandbox_unavailable");
      expect(text).toContain("沙箱暂不可用 (5)");
      expect(text).toContain("超时 (3)");
      expect(text).toContain("custom_reason (1)");
      const categories = container.querySelector('[data-slot="insights-quality-categories"]')?.textContent ?? "";
      expect(categories).toContain("正确性");
      expect(categories).toContain("安全性");
      expect(categories).toContain("性能");
      expect(categories).toContain("其他");
      expect(categories).not.toContain("custom_cat");
      expect(container.querySelector('[data-slot="insights-quality-hotspots"] tbody tr')).not.toBeNull();
      expect(container.querySelector('[data-slot="insights-quality-bots"] tbody tr')?.textContent).toContain("Sentinel");
    });
  });

  test("parseInsights parses optional calibration defensively and AppInsightsTab renders it only when present with all real controls", async () => {
    const without = parseInsights(SUMMARY);
    expect(without).not.toBeNull();
    expect(without?.calibration).toBeUndefined();

    const parsed = parseInsights({
      ...SUMMARY,
      calibration: { avg_score_pct: 86, avg_confidence_pct: 84, high_confidence_share: 0.71 },
    });
    expect(parsed?.calibration).toEqual({ avg_score_pct: 86, avg_confidence_pct: 84, high_confidence_share: 0.71 });

    // Additive metric null combinations and boundary 1% / 0 values.
    expect(parseInsightsCalibration({ avg_score_pct: 88, avg_confidence_pct: null, high_confidence_share: null })).toEqual({
      avg_score_pct: 88,
      avg_confidence_pct: null,
      high_confidence_share: null,
    });
    expect(parseInsightsCalibration({ avg_score_pct: null, avg_confidence_pct: 1, high_confidence_share: null })).toEqual({
      avg_score_pct: null,
      avg_confidence_pct: 1,
      high_confidence_share: null,
    });
    expect(parseInsightsCalibration({ avg_score_pct: 0, avg_confidence_pct: 0, high_confidence_share: 0 })).toEqual({
      avg_score_pct: 0,
      avg_confidence_pct: 0,
      high_confidence_share: 0,
    });

    for (const bad of [
      null,
      42,
      "score",
      {},
      { avg_score: 86, avg_delivery_score: 86, avg_confidence: 84 },
      { avg_score_pct: "86" },
      { avg_confidence_pct: -1 },
      { avg_score_pct: 101, avg_confidence_pct: 101, high_confidence_share: 1.2 },
    ]) {
      const result = parseInsights({ ...SUMMARY, calibration: bad });
      expect(result).not.toBeNull();
      expect(result?.calibration).toBeUndefined();
    }

    // Boundary avg_confidence_pct=1 renders 1% (never 100%), and score-only summary stays mounted.
    const boundaryHtml = renderToStaticMarkup(
      createElement(CalibrationSummary, {
        locale: "en",
        calibration: { avg_score_pct: 72, avg_confidence_pct: 1, high_confidence_share: null },
      }),
    );
    await withMarkup(boundaryHtml, (el) => {
      expect(el.querySelector('[data-slot="insights-calibration"]')?.textContent).toContain("72");
      expect(el.querySelector('[data-slot="insights-calibration"]')?.textContent).toContain("1%");
      expect(el.querySelector('[data-slot="insights-calibration"]')?.textContent).not.toContain("100%");
    });
    const scoreOnlyHtml = renderToStaticMarkup(
      createElement(CalibrationSummary, {
        locale: "en",
        calibration: { avg_score_pct: 91, avg_confidence_pct: null, high_confidence_share: null },
      }),
    );
    await withMarkup(scoreOnlyHtml, (el) => {
      const text = el.querySelector('[data-slot="insights-calibration"]')?.textContent ?? "";
      expect(text).toContain("Avg delivery score");
      expect(text).toContain("91");
      expect(text).not.toContain("Avg confidence");
      expect(text).not.toContain("NaN");
    });

    const mountTab = async (calibration?: unknown) => {
      const summary = { ...SUMMARY, quality_metrics: METRICS, ...(calibration !== undefined ? { calibration } : {}) };
      const realFetch = globalThis.fetch;
      const { win: tabWin, cleanup: domCleanup } = installDom("http://localhost/dashboard/ws/insights");
      globalThis.fetch = (async (input: unknown) =>
        json(String(input).includes("token-usage") ? USAGE : summary)) as unknown as typeof fetch;
      const container = tabWin.document.createElement("div");
      tabWin.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      function Host() {
        const [search, setSearch] = useState<AppDetailSearch>({
          tab: "settings",
          window: "30",
          repo: "",
          pr: "",
          section: "trends",
        });
        return createElement(AppInsightsTab, {
          locale: "zh_CN",
          scope: { kind: "workspace" },
          search,
          onSearch: setSearch,
        });
      }
      await act(async () => root.render(createElement(Host)));
      await act(async () => {});
      const clickTab = async (label: string) => {
        const tab = [...container.querySelectorAll('[role="tab"]')].find(
          (el) => el.textContent === label,
        ) as unknown as HTMLButtonElement | undefined;
        expect(tab).not.toBeUndefined();
        await act(async () => tab!.click());
        await act(async () => {});
      };
      return {
        container: container as unknown as DomHTMLElement,
        clickTab,
        close: async () => {
          await act(async () => root.unmount());
          globalThis.fetch = realFetch;
          domCleanup();
        },
      };
    };

    const page = await mountTab({ avg_score_pct: 86, avg_confidence_pct: 84, high_confidence_share: 0.71 });
    try {
      expect([...page.container.querySelectorAll('[role="tab"]')].map((el) => el.textContent)).toEqual([
        "审查趋势",
        "质量与热点",
        "用量与费用",
      ]);
      const toggleGroup = page.container.querySelector('[aria-label="时间窗口"]');
      expect([...(toggleGroup?.querySelectorAll("button") ?? [])].map((el) => el.textContent)).toEqual([
        "7 天",
        "30 天",
        "90 天",
      ]);
      expect(page.container.querySelector('input[role="combobox"]')).not.toBeNull();
      expect(page.container.querySelectorAll('[data-slot="chart-csv"]')).toHaveLength(2);
      // p1: Calibration lives on Tab 2 bottom, not Tab 1; no FlowSection h2 or Verdicts bare line.
      expect(page.container.querySelector('[data-slot="insights-calibration"]')).toBeNull();
      expect(page.container.textContent).not.toContain("结论：");
      expect(page.container.textContent).not.toContain("窗口：");
      const trendCards = page.container.querySelectorAll('[data-slot="insights-kpi"]');
      expect(trendCards).toHaveLength(3);
      for (const card of trendCards) {
        expect(card.children).toHaveLength(3);
        expect(card.className).not.toContain("bg-(--surface-card)");
        expect(card.querySelector(".typo-numeral-28")?.textContent?.trim()).not.toBe("");
        expect(card.querySelector('[data-slot="kpi-delta"]')?.textContent).toBe("+0");
      }

      await page.clickTab("质量与热点");
      expect(page.container.querySelector('[data-slot="insights-quality-categories"]')).not.toBeNull();
      expect(page.container.querySelector('[data-slot="insights-quality-hotspots"]')).not.toBeNull();
      expect(page.container.querySelector('[data-slot="insights-quality-bots"]')).not.toBeNull();
      const qualityText = page.container.querySelector('[data-slot="insights-quality"]')?.textContent ?? "";
      expect(qualityText).not.toContain("sandbox_unavailable");
      expect(qualityText).toContain("沙箱暂不可用");
      expect(qualityText).toContain("超时");
      expect(qualityText).toContain("正确性");

      const cal = page.container.querySelector('[data-slot="insights-calibration"]');
      expect(cal).not.toBeNull();
      expect(cal?.className).toContain("bg-(--surface-recessed)");
      expect(cal?.textContent).toContain("平均交付分");
      expect(cal?.textContent).toContain("86");
      expect(cal?.textContent).toContain("平均置信度");
      expect(cal?.textContent).toContain("84%");
      expect(cal?.textContent).toContain("高置信占比");
      expect(cal?.textContent).toContain("71%");
      const details = cal?.querySelector('[data-slot="calibration-details"]') as HTMLElement | null;
      const toggle = cal?.querySelector('[data-slot="calibration-details-toggle"]') as HTMLButtonElement | null;
      expect(details?.hidden).toBe(true);
      expect(toggle?.getAttribute("aria-expanded")).toBe("false");
      await act(async () => toggle?.click());
      expect(details?.hidden).toBe(false);
      expect(toggle?.getAttribute("aria-expanded")).toBe("true");
      expect(page.container.textContent).not.toContain("must-fix");

      await page.clickTab("用量与费用");
      expect(page.container.textContent).toContain("gpt-5.2");
      expect(page.container.querySelectorAll('[data-slot="chart-csv"]')).toHaveLength(2);
    } finally {
      await page.close();
    }

    const legacy = await mountTab();
    try {
      expect(legacy.container.querySelector('[data-slot="insights-calibration"]')).toBeNull();
    } finally {
      await legacy.close();
    }
  });
});
