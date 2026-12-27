import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { HTMLElement as DomHTMLElement } from "happy-dom";
import { t } from "../../src/i18n";
import { AppInsightsTab, QualityMetricsSection } from "../../src/spa/pages/AppInsightsTab";
import type { AppDetailSearch, ReadScope } from "../../src/spa/pages/data";
import type { QualityMetrics } from "../../src/spa/pages/insights-quality-data";
import { installDom, withMarkup } from "./dom";

const METRICS: QualityMetrics = {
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
  top_categories: [
    { category: "correctness", count: 4 },
    { category: "performance", count: 2 },
  ],
  hotspot_files: [
    { file_path: "src/a.ts", total: 5, addressed: 3, open: 2 },
    { file_path: "src/b.ts", total: 3, addressed: 3, open: 0 },
  ],
  total_credit_micros: 15_000_000,
  cost_per_addressed_finding_micros: 2_500_000,
  by_bot: [
    {
      bot_id: "bot-a",
      reviews: 4,
      addressed_findings: 6,
      total_credit_micros: 15_000_000,
      cost_per_addressed_finding_micros: 2_500_000,
    },
    {
      bot_id: "bot-b",
      reviews: 2,
      addressed_findings: 0,
      total_credit_micros: 3_000_000,
      cost_per_addressed_finding_micros: null,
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

const SUMMARY = {
  window_days: 30,
  reviews_total: 8,
  findings_by_severity: [{ severity: "must-fix", count: 4 }],
  verdict_distribution: [{ verdict: "approve", count: 4 }],
  weekly_trend: [],
  daily_trend: [],
  findings_distribution: [],
  repos: [],
};

const EMPTY_SUMMARY = { ...SUMMARY, reviews_total: 0, findings_by_severity: [], verdict_distribution: [] };

const TOKEN_USAGE = {
  window_days: 30,
  buckets: [],
  total: { requests: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, total: 0, cost_usd: 0 },
  attempts: 0,
  trend: { granularity: "day", buckets: [] },
};

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

async function mountTab(summaryBody: Record<string, unknown>, locale: "en" | "zh_CN" = "en") {
  const { win, cleanup } = installDom("http://localhost/dashboard/ws_two/apps/1");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) =>
    json(String(input).includes("token-usage") ? TOKEN_USAGE : summaryBody)) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const search: AppDetailSearch = { tab: "settings", window: "30", repo: "", pr: "" };
  const scope: ReadScope = { kind: "target", targetId: "t-1" };
  await act(async () =>
    root.render(createElement(AppInsightsTab, { locale, scope, search, onSearch: () => {} })),
  );
  await act(async () => {});
  return {
    container: container as unknown as DomHTMLElement,
    close: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

const rowsOf = (root: Element, selector: string) =>
  [...root.querySelectorAll(selector)].map((row) =>
    [...row.querySelectorAll("td")].map((cell) => cell.textContent),
  );

describe("QualityMetricsSection static render", () => {
  for (const locale of ["en", "zh_CN"] as const) {
    test(`${locale}: renders the four KPI groups and all three populated tables`, async () => {
      const html = renderToStaticMarkup(createElement(QualityMetricsSection, { locale, metrics: METRICS }));
      await withMarkup(html, (container) => {
        const root = container.querySelector('[data-slot="insights-quality"]');
        expect(root).not.toBeNull();

        const kpis = [...container.querySelectorAll('[data-slot="insights-quality-kpi"]')];
        expect(kpis).toHaveLength(4);
        expect(kpis[0]?.textContent).toContain(t(locale, "insights.quality.addressedRate"));
        expect(kpis[0]?.textContent).toContain("60.0%");
        expect(kpis[0]?.textContent).toContain("6");
        expect(kpis[0]?.textContent).toContain("10");
        expect(kpis[1]?.textContent).toContain("20.0%");
        expect(kpis[2]?.textContent).toContain("50.0%");
        expect(kpis[2]?.textContent).toContain(
          t(locale, "insights.quality.recheckContext", { verified: 5, nonFix: 2, unverifiable: 3 }),
        );
        expect(kpis[3]?.textContent).toContain("2.50 Credits");
        expect(kpis[3]?.textContent).toContain("15.00 Credits");

        const reasonsText = kpis[2]?.textContent ?? "";
        const cIndex = reasonsText.indexOf("c_reason (5)");
        const aIndex = reasonsText.indexOf("a_reason (2)");
        const bIndex = reasonsText.indexOf("b_reason (2)");
        expect(cIndex).toBeGreaterThan(-1);
        expect(aIndex).toBeGreaterThan(cIndex);
        expect(bIndex).toBeGreaterThan(aIndex);

        expect(rowsOf(container, '[data-slot="insights-quality-categories"] tbody tr')).toEqual([
          ["correctness", "4"],
          ["performance", "2"],
        ]);
        expect(rowsOf(container, '[data-slot="insights-quality-hotspots"] tbody tr')).toEqual([
          ["src/a.ts", "5", "3", "2"],
          ["src/b.ts", "3", "3", "0"],
        ]);
        expect(rowsOf(container, '[data-slot="insights-quality-bots"] tbody tr')).toEqual([
          ["bot-a", "4", "6", "15.00 Credits", "2.50 Credits"],
          ["bot-b", "2", "0", "3.00 Credits", "—"],
        ]);

        expect(container.textContent).not.toMatch(/\bRP\b/);
      });
    });
  }

  test("recheck truthfulness renders verified share rate and — for zero denominator", async () => {
    const partial = renderToStaticMarkup(
      createElement(QualityMetricsSection, {
        locale: "en",
        metrics: { ...METRICS, verified_fix_count: 3, non_fix_dismissal_count: 1, unverifiable_count: 2 },
      }),
    );
    await withMarkup(partial, (container) => {
      const kpi = container.querySelectorAll('[data-slot="insights-quality-kpi"]')[2];
      expect(kpi?.textContent).toContain("50.0%");
      expect(kpi?.textContent).toContain(
        t("en", "insights.quality.recheckContext", { verified: 3, nonFix: 1, unverifiable: 2 }),
      );
    });
  });

  test("empty arrays and zero findings render short muted empty states and — rates/cost", async () => {
    const html = renderToStaticMarkup(createElement(QualityMetricsSection, { locale: "en", metrics: EMPTY_METRICS }));
    await withMarkup(html, (container) => {
      expect(container.querySelectorAll("table")).toHaveLength(0);
      const kpis = container.querySelectorAll('[data-slot="insights-quality-kpi"]');
      expect(kpis).toHaveLength(4);
      expect(kpis[2]?.textContent).toContain("—");
      expect(kpis[2]?.textContent).toContain(
        t("en", "insights.quality.recheckContext", { verified: 0, nonFix: 0, unverifiable: 0 }),
      );
      const text = container.textContent ?? "";
      expect(text).toContain(t("en", "insights.quality.emptyCategories"));
      expect(text).toContain(t("en", "insights.quality.emptyHotspots"));
      expect(text).toContain(t("en", "insights.quality.emptyBots"));
      expect(text).toContain(t("en", "insights.quality.noUnverifiable"));
      expect(text).toContain("—");
    });
  });

  test("zh-CN renders the empty copy", async () => {
    const html = renderToStaticMarkup(createElement(QualityMetricsSection, { locale: "zh_CN", metrics: EMPTY_METRICS }));
    await withMarkup(html, (container) => {
      expect(container.textContent).toContain(t("zh_CN", "insights.quality.emptyCategories"));
      expect(container.textContent).toContain(t("zh_CN", "insights.quality.emptyBots"));
    });
  });

  test("renders Precision KPI and Top False-Positive Categories table when feedback_summary is present", async () => {
    const metrics: QualityMetrics = {
      ...METRICS,
      feedback_summary: {
        total_feedback: 12,
        helpful_count: 6,
        false_positive_count: 4,
        intentional_count: 1,
        noisy_style_count: 1,
        precision_rate: 0.6,
        top_false_positive_categories: [
          { category: "correctness", count: 3 },
          { category: "nit-style", count: 1 },
        ],
      },
    };
    for (const locale of ["en", "zh_CN"] as const) {
      const html = renderToStaticMarkup(createElement(QualityMetricsSection, { locale, metrics }));
      await withMarkup(html, (container) => {
        const kpis = container.querySelectorAll('[data-slot="insights-quality-kpi"]');
        expect(kpis).toHaveLength(5);
        expect(kpis[4]?.textContent).toContain(t(locale, "insights.quality.precision"));
        expect(kpis[4]?.textContent).toContain("60.0%");
        expect(kpis[4]?.textContent).toContain(
          t(locale, "insights.quality.precisionContext", { helpful: 6, falsePositive: 4, noisy: 1, intentional: 1 }),
        );
        const section = container.querySelector('[data-slot="insights-quality-false-positive-categories"]');
        expect(section).not.toBeNull();
        expect(section?.textContent).toContain(t(locale, "insights.quality.falsePositiveHeading"));
        expect(rowsOf(container, '[data-slot="insights-quality-false-positive-categories"] tbody tr')).toEqual([
          ["correctness", "3"],
          ["nit-style", "1"],
        ]);
        expect(container.querySelectorAll("table")).toHaveLength(4);
      });
    }
  });

  test("renders — for null precision_rate and the explicit empty state for zero categories", async () => {
    const metrics: QualityMetrics = {
      ...METRICS,
      feedback_summary: {
        total_feedback: 0,
        helpful_count: 0,
        false_positive_count: 0,
        intentional_count: 0,
        noisy_style_count: 0,
        precision_rate: null,
        top_false_positive_categories: [],
      },
    };
    const html = renderToStaticMarkup(createElement(QualityMetricsSection, { locale: "en", metrics }));
    await withMarkup(html, (container) => {
      const kpis = container.querySelectorAll('[data-slot="insights-quality-kpi"]');
      expect(kpis).toHaveLength(5);
      expect(kpis[4]?.textContent).toContain("—");
      const section = container.querySelector('[data-slot="insights-quality-false-positive-categories"]');
      expect(section?.querySelectorAll("table")).toHaveLength(0);
      expect(section?.textContent).toContain(t("en", "insights.quality.emptyFalsePositiveCategories"));
    });
  });

  test("zh-CN quality KPI labels use 已解决率 and 驳回率", async () => {
    expect(t("zh_CN", "insights.quality.addressedRate")).toBe("已解决率");
    expect(t("zh_CN", "insights.quality.dismissalRate")).toBe("驳回率");
    const html = renderToStaticMarkup(createElement(QualityMetricsSection, { locale: "zh_CN", metrics: METRICS }));
    await withMarkup(html, (container) => {
      const kpis = container.querySelectorAll('[data-slot="insights-quality-kpi"]');
      expect(kpis[0]?.textContent).toContain("已解决率");
      expect(kpis[1]?.textContent).toContain("驳回率");
    });
  });
});

describe("AppInsightsTab quality_metrics wiring", () => {
  test("renders the quality section when quality_metrics is present and valid", async () => {
    const page = await mountTab({ ...SUMMARY, quality_metrics: METRICS });
    try {
      expect(page.container.querySelector('[data-slot="insights-quality"]')).not.toBeNull();
      expect(page.container.querySelector('[data-slot="insights-kpi-strip"]')).not.toBeNull();
      expect(page.container.querySelectorAll('[data-slot="insights-quality-kpi"]')).toHaveLength(4);
      expect(page.container.textContent).toContain("60.0%");
    } finally {
      await page.close();
    }
  });

  test("renders existing UI without the quality section when quality_metrics is absent or invalid", async () => {
    for (const body of [SUMMARY, { ...SUMMARY, quality_metrics: null }, { ...SUMMARY, quality_metrics: { total_findings: "many" } }]) {
      const page = await mountTab(body);
      try {
        expect(page.container.querySelector('[data-slot="insights-quality"]')).toBeNull();
        expect(page.container.querySelector('[data-slot="insights-kpi-strip"]')).not.toBeNull();
        expect(page.container.querySelector('[data-slot="insights-quality-kpis"]')).toBeNull();
        expect(page.container.querySelector('[role="alert"]')).toBeNull();
      } finally {
        await page.close();
      }
    }
  });

  test("renders quality empty states even when the summary itself is empty (0 findings)", async () => {
    const page = await mountTab({ ...EMPTY_SUMMARY, quality_metrics: EMPTY_METRICS });
    try {
      const quality = page.container.querySelector('[data-slot="insights-quality"]');
      expect(quality).not.toBeNull();
      expect(page.container.textContent).toContain(t("en", "insights.emptyTitle"));
      expect(quality?.textContent).toContain(t("en", "insights.quality.emptyCategories"));
      expect(quality?.querySelectorAll("table")).toHaveLength(0);
    } finally {
      await page.close();
    }
  });
});
