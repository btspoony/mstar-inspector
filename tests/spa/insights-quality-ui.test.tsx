import { describe, expect, test } from "bun:test";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { HTMLElement as DomHTMLElement } from "happy-dom";
import { t } from "../../src/i18n";
import { AppInsightsTab, QualityMetricsSection } from "../../src/spa/pages/AppInsightsTab";
import { appDetailSearchQuery, type AppDetailSearch, type ReadScope } from "../../src/spa/pages/data";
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
  buckets: [
    { provider: "ark", model: "deepseek-v4-flash", requests: 2, input: 120, cache_read: 10, cache_write: 0, output: 20, total: 150, cost_usd: 0.5 },
  ],
  total: { requests: 2, input: 120, cache_read: 10, cache_write: 0, output: 20, total: 150, cost_usd: 0.5 },
  attempts: 2,
  trend: {
    granularity: "day",
    buckets: [
      { bucket_start: "2026-08-17", requests: 2, input: 120, cache_read: 10, cache_write: 0, output: 20, total: 150, cost_usd: 0.5, attempts: 2 },
    ],
  },
};

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

async function mountTab(
  summaryBody: Record<string, unknown>,
  locale: "en" | "zh_CN" = "en",
  options?: {
    scope?: ReadScope;
    search?: AppDetailSearch;
    onSearch?: (next: AppDetailSearch) => void;
  },
) {
  const { win, cleanup } = installDom("http://localhost/dashboard/ws_two/apps/1");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) =>
    json(String(input).includes("token-usage") ? TOKEN_USAGE : summaryBody)) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const search: AppDetailSearch = options?.search ?? { tab: "settings", window: "30", repo: "", pr: "" };
  const scope: ReadScope = options?.scope ?? { kind: "target", targetId: "t-1" };
  await act(async () =>
    root.render(
      createElement(AppInsightsTab, {
        locale,
        scope,
        search,
        onSearch: options?.onSearch ?? (() => {}),
      }),
    ),
  );
  await act(async () => {});
  return {
    win,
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
    test(`${locale}: renders 4 two-line KPI cards with tooltip details, category bars, .kv reasons and card tables`, async () => {
      const html = renderToStaticMarkup(createElement(QualityMetricsSection, { locale, metrics: METRICS }));
      await withMarkup(html, (container) => {
        const root = container.querySelector('[data-slot="insights-quality"]');
        expect(root).not.toBeNull();
        expect(
          container.querySelector('[data-slot="insights-quality-categories"]')?.getAttribute("class") ?? "",
        ).toContain("rounded-(--radius-container)");

        const kpis = [...container.querySelectorAll('[data-slot="insights-quality-kpi"]')];
        expect(kpis).toHaveLength(4);
        // Fallback mode (additive metrics absent): addressed_rate / dismissal_rate / closure / unverifiable.
        for (const card of kpis) {
          expect(card.children).toHaveLength(3);
          expect(card.className).not.toContain("bg-(--surface-card)");
          expect(card.className).not.toContain("rounded-(--radius-control)");
          expect(card.querySelector(".typo-numeral-28")?.textContent?.trim()).not.toBe("");
          const delta = card.querySelector('[data-slot="kpi-delta"]');
          expect(delta?.textContent).toBe("+0");
          expect(delta?.getAttribute("class") ?? "").toContain("text-(--text-muted)");
          const deltaBaseline = card.querySelector('[data-slot="kpi-delta-baseline"]');
          expect(deltaBaseline?.textContent).toBe(locale === "zh_CN" ? "较上一期" : "vs previous");
          expect(deltaBaseline?.getAttribute("class") ?? "").toContain("text-(--text-muted)");
          expect(deltaBaseline?.previousElementSibling).toBe(delta ?? undefined);
        }
        expect(kpis[0]?.textContent).toContain(t(locale, "insights.quality.addressedRate"));
        expect(kpis[0]?.textContent).toContain("60.0%");
        expect(kpis[0]?.getAttribute("title")).toContain("10");
        expect(kpis[0]?.getAttribute("title")).toContain("2.50 Credits");
        expect(kpis[0]?.getAttribute("title")).toContain("15.00 Credits");
        expect(kpis[1]?.textContent).toContain(t(locale, "insights.quality.dismissalRate"));
        expect(kpis[1]?.textContent).toContain("20.0%");
        expect(kpis[2]?.textContent).toContain(t(locale, "insights.quality.recheckTruthfulness"));
        expect(kpis[2]?.textContent).toContain("50.0%");
        expect(kpis[2]?.getAttribute("title")).toContain(
          t(locale, "insights.quality.recheckContext", { verified: 5, nonFix: 2, unverifiable: 3 }),
        );
        expect(kpis[3]?.textContent).toContain(t(locale, "insights.quality.costPerAddressed"));
        expect(kpis[3]?.textContent).toContain("2.50 Credits");

        const reasonRows = [...container.querySelectorAll('[data-slot="unverifiable-reason-row"]')].map(
          (row) => row.textContent,
        );
        expect(reasonRows[0]).toContain("c_reason");
        expect(reasonRows[1]).toContain("a_reason");
        expect(reasonRows[2]).toContain("b_reason");

        // Top categories: horizontal progress bars, not a full-width table.
        const categories = container.querySelector('[data-slot="insights-quality-categories"]')!;
        expect(categories.querySelector("table")).toBeNull();
        const bars = [...categories.querySelectorAll<HTMLElement>('[data-slot="category-bar-fill"]')];
        expect(bars).toHaveLength(2);
        expect(bars[0]?.style.width).toBe("100%");
        expect(bars[1]?.style.width).toBe("50%");
        expect(categories.textContent).toContain(locale === "zh_CN" ? "正确性" : "Correctness");
        expect(categories.textContent).toContain(locale === "zh_CN" ? "性能" : "Performance");

        // Right .kv card lists unverifiable_by_reason.
        expect(container.querySelectorAll('[data-slot="unverifiable-reason-row"]')).toHaveLength(3);

        // Hotspot columns: file | findings | must_fix (fallback open) | action.
        const hotspotSection = container.querySelector('[data-slot="insights-quality-hotspots"]');
        const actionLink = hotspotSection?.querySelector("tbody a[href]");
        const actionClass = actionLink?.getAttribute("class") ?? "";
        expect(actionClass).toContain("mobile:inline-flex");
        expect(actionClass).toContain("mobile:items-center");
        expect(actionClass).toContain("mobile:min-h-11");
        expect(actionLink?.textContent).toBe(locale === "zh_CN" ? "在队列查看 →" : "View queue →");
        expect(actionLink?.getAttribute("aria-label")).toContain(
          locale === "zh_CN" ? "打开筛选 PR 队列" : "Open filtered PR queue",
        );
        const fileCode = hotspotSection?.querySelector("tbody code.font-mono");
        expect(fileCode?.textContent).toBe("src/a.ts");
        expect(fileCode?.closest("a")).toBeNull();
        const actionLabel = locale === "zh_CN" ? "在队列查看 →" : "View queue →";
        expect(rowsOf(container, '[data-slot="insights-quality-hotspots"] tbody tr')).toEqual([
          ["src/a.ts", "5", "2", actionLabel],
          ["src/b.ts", "3", "0", actionLabel],
        ]);
        expect(rowsOf(container, '[data-slot="insights-quality-bots"] tbody tr')).toEqual([
          ["bot-a", "4", "6", "15.00 Credits", "2.50 Credits"],
          ["bot-b", "2", "0", "3.00 Credits", "—"],
        ]);
        expect(container.querySelectorAll("table")).toHaveLength(2);
        expect(container.textContent).not.toMatch(/\bRP\b/);
      });
    });
  }

  test("additive metrics switch top 4 cards to median fix cycle, first-pass, closure and unverifiable, and hotspot must_fix wins", async () => {
    const metrics: QualityMetrics = {
      ...METRICS,
      median_fix_cycle_ms: 5_040_000,
      first_pass_rate: 0.64,
      first_pass_reviews: 50,
      first_pass_passed: 32,
      hotspot_files: [{ file_path: "src/a.ts", repo: "acme/web", total: 5, addressed: 3, open: 2, must_fix: 4 }],
    };
    const html = renderToStaticMarkup(
      createElement(QualityMetricsSection, {
        locale: "zh_CN",
        metrics,
        scope: { kind: "workspace" },
        repo: "",
      }),
    );
    await withMarkup(html, (container) => {
      const kpis = [...container.querySelectorAll('[data-slot="insights-quality-kpi"]')];
      expect(kpis.map((k) => k.children[0]?.textContent)).toEqual([
        "平均修复周期",
        "首轮通过率",
        "复验闭环率",
        "无法验证",
      ]);
      expect(kpis.map((k) => k.children[1]?.textContent)).toEqual(["1.4h", "64.0%", "50.0%", "3"]);
      expect(kpis[1]?.getAttribute("title")).toContain("32");
      expect(kpis[1]?.getAttribute("title")).toContain("50");
      const headers = [...container.querySelectorAll('[data-slot="insights-quality-hotspots"] thead th')].map(
        (th) => th.textContent,
      );
      expect(headers).toEqual(["仓库", "热点文件", "发现数", "必须修复", "操作"]);
      expect(rowsOf(container, '[data-slot="insights-quality-hotspots"] tbody tr')[0]).toEqual([
        "acme/web",
        "src/a.ts",
        "5",
        "4",
        "在队列查看 →",
      ]);
    });
  });

  test("quality KPI cells are centered with symmetric horizontal padding", async () => {
    const html = renderToStaticMarkup(createElement(QualityMetricsSection, { locale: "en", metrics: METRICS }));
    await withMarkup(html, (container) => {
      const strip = container.querySelector('[data-slot="insights-quality-kpis"]')!;
      const cells = [...strip.querySelectorAll('[data-slot="insights-quality-kpi"]')];
      expect(cells).toHaveLength(4);
      for (const cell of cells) {
        expect(cell.className).toContain("items-start");
        expect(cell.className).toContain("text-start");
        expect(cell.className).toContain("px-(--spacing-4)");
        for (const banned of ["items-center", "text-center", "first:pl-0", "last:pr-0", "sm:pl-4", "sm:pr-4"]) {
          expect(cell.className).not.toContain(banned);
        }
      }
    });
  });

  test("recheck closure renders verified share rate and — for zero denominator with breakdown in tooltip", async () => {
    const partial = renderToStaticMarkup(
      createElement(QualityMetricsSection, {
        locale: "en",
        metrics: { ...METRICS, verified_fix_count: 3, non_fix_dismissal_count: 1, unverifiable_count: 2 },
      }),
    );
    await withMarkup(partial, (container) => {
      const kpi = container.querySelectorAll('[data-slot="insights-quality-kpi"]')[2];
      expect(kpi?.textContent).toContain("50.0%");
      expect(kpi?.getAttribute("title")).toContain(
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
      expect(kpis[2]?.getAttribute("title")).toContain(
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

  test("renders Precision badge beside Feedback title and restrained false-positive list when feedback_summary is present", async () => {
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
        expect(container.querySelectorAll('[data-slot="insights-quality-kpi"]')).toHaveLength(4);
        const feedback = container.querySelector('[data-slot="insights-quality-feedback"]')!;
        expect(feedback.className).toContain("bg-(--surface-card)");
        const badge = feedback.querySelector('[data-slot="quality-precision-badge"]')!;
        expect(badge.textContent).toContain(t(locale, "insights.quality.precision"));
        expect(badge.textContent).toContain("60.0%");
        expect(badge.getAttribute("title")).toBe(
          t(locale, "insights.quality.precisionContext", { helpful: 6, falsePositive: 4, noisy: 1, intentional: 1 }),
        );
        const section = container.querySelector('[data-slot="insights-quality-false-positive-categories"]');
        expect(section?.textContent).toContain(t(locale, "insights.quality.falsePositiveHeading"));
        expect(section?.textContent).toContain(locale === "zh_CN" ? "正确性" : "Correctness");
        expect(section?.querySelectorAll('[data-slot="false-positive-row"]')).toHaveLength(2);
        expect(section?.querySelector("table")).toBeNull();
      });
    }
  });

  test("renders restrained no-data copy and null precision badge when feedback is empty", async () => {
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
      expect(container.querySelectorAll('[data-slot="insights-quality-kpi"]')).toHaveLength(4);
      expect(container.querySelector('[data-slot="quality-precision-badge"]')?.textContent).toContain("—");
      const section = container.querySelector('[data-slot="insights-quality-false-positive-categories"]');
      expect(section?.querySelectorAll("table")).toHaveLength(0);
      expect(section?.textContent).toBe(t("en", "insights.quality.emptyFalsePositiveCategories"));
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
  test("insights-kpi-strip cells are centered with symmetric padding and no asymmetric sm padding", async () => {
    const page = await mountTab(SUMMARY);
    try {
      const strip = page.container.querySelector('[data-slot="insights-kpi-strip"]')!;
      const cells = [...strip.querySelectorAll('[data-slot="insights-kpi"]')];
      expect(cells).toHaveLength(3);
      for (const cell of cells) {
        expect(cell.className).toContain("items-start");
        expect(cell.className).toContain("text-start");
        expect(cell.className).toContain("px-(--spacing-4)");
        for (const banned of ["items-center", "text-center", "first:pl-0", "last:pr-0", "sm:pl-4", "sm:pr-4"]) {
          expect(cell.className).not.toContain(banned);
        }
      }
    } finally {
      await page.close();
    }
  });

  test("renders the quality section when quality_metrics is present and valid and section is quality", async () => {
    const page = await mountTab(
      { ...SUMMARY, quality_metrics: METRICS },
      "en",
      { search: { tab: "settings", window: "30", repo: "", pr: "", section: "quality" } },
    );
    try {
      expect(page.container.querySelector('[data-slot="insights-quality"]')).not.toBeNull();
      expect(page.container.querySelector('[data-slot="insights-kpi-strip"]')).toBeNull();
      expect(page.container.querySelector('[data-slot="token-usage-kpis"]')).toBeNull();
      expect(page.container.querySelectorAll('[data-slot="insights-quality-kpi"]')).toHaveLength(4);
      expect(page.container.textContent).toContain("60.0%");
      expect(page.container.querySelector('[data-slot="feedback-promotion-candidates"]')).not.toBeNull();
    } finally {
      await page.close();
    }
  });

  test("omits QualityMetricsSection in quality section when quality_metrics is absent or invalid, and omits quality from trends", async () => {
    for (const body of [SUMMARY, { ...SUMMARY, quality_metrics: null }, { ...SUMMARY, quality_metrics: { total_findings: "many" } }]) {
      const page = await mountTab(body, "en", {
        search: { tab: "settings", window: "30", repo: "", pr: "", section: "quality" },
      });
      try {
        expect(page.container.querySelector('[data-slot="insights-quality"]')).toBeNull();
        expect(page.container.querySelector('[data-slot="insights-kpi-strip"]')).toBeNull();
        expect(page.container.querySelector('[data-slot="insights-quality-kpis"]')).toBeNull();
        expect(page.container.querySelector('[role="alert"]')).toBeNull();
      } finally {
        await page.close();
      }
      const trends = await mountTab({ ...body, quality_metrics: METRICS });
      try {
        expect(trends.container.querySelector('[data-slot="insights-quality"]')).toBeNull();
        expect(trends.container.querySelector('[data-slot="insights-kpi-strip"]')).not.toBeNull();
        expect(trends.container.querySelector('[data-slot="feedback-promotion-candidates"]')).toBeNull();
      } finally {
        await trends.close();
      }
    }
  });

  test("renders quality empty states even when the summary itself is empty (0 findings)", async () => {
    const page = await mountTab(
      { ...EMPTY_SUMMARY, quality_metrics: EMPTY_METRICS },
      "en",
      { search: { tab: "settings", window: "30", repo: "", pr: "", section: "quality" } },
    );
    try {
      const quality = page.container.querySelector('[data-slot="insights-quality"]');
      expect(quality).not.toBeNull();
      expect(page.container.querySelector('[data-slot="insights-kpi-strip"]')).toBeNull();
      expect(quality?.textContent).toContain(t("en", "insights.quality.emptyCategories"));
      expect(quality?.querySelectorAll("table")).toHaveLength(0);
    } finally {
      await page.close();
    }
  });
});

describe("AppInsightsTab workspace switch isolation", () => {
  test("a same-page workspace ref change refetches summary and quality for the new workspace", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws1/insights");
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/ws2/")) {
        return json({
          ...SUMMARY,
          reviews_total: 22,
          quality_metrics: {
            ...METRICS,
            addressed_rate: 0.8,
            hotspot_files: [{ file_path: "src/ws2.ts", repo: "acme/ws2", total: 7, addressed: 4, open: 3 }],
          },
        });
      }
      return json({
        ...SUMMARY,
        reviews_total: 11,
        quality_metrics: {
          ...METRICS,
          addressed_rate: 0.3,
          hotspot_files: [{ file_path: "src/ws1.ts", repo: "acme/ws1", total: 5, addressed: 3, open: 2 }],
        },
      });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const search: AppDetailSearch = { tab: "settings", window: "30", repo: "", pr: "", section: "quality" };
    try {
      await act(async () =>
        root.render(
          createElement(AppInsightsTab, {
            locale: "en",
            scope: { kind: "workspace" },
            search,
            onSearch: () => {},
          }),
        ),
      );
      await act(async () => {});
      expect(calls.filter((url) => url.includes("/insights/summary?"))).toEqual([
        "/dashboard/ws1/api/insights/summary?window=30&include=repos",
      ]);
      expect(container.querySelector('[data-slot="insights-quality"]')?.textContent).toContain("acme/ws1");
      expect(container.querySelector('[data-slot="insights-quality-kpi"]')?.textContent).toContain("30.0%");

      win.history.pushState(null, "", "/dashboard/ws2/insights");
      await act(async () => {
        win.dispatchEvent(new win.PopStateEvent("popstate"));
      });
      await act(async () => {});
      expect(calls.filter((url) => url.includes("/insights/summary?"))).toEqual([
        "/dashboard/ws1/api/insights/summary?window=30&include=repos",
        "/dashboard/ws2/api/insights/summary?window=30&include=repos",
      ]);
      expect(container.querySelector('[data-slot="insights-quality"]')?.textContent).toContain("acme/ws2");
      expect(container.querySelector('[data-slot="insights-quality-kpi"]')?.textContent).toContain("80.0%");
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("workspace title renders a header row with filter controls above a tab-only tabs row", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws1/insights");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) =>
      json(String(input).includes("token-usage") ? TOKEN_USAGE : { ...SUMMARY, quality_metrics: METRICS })) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const search: AppDetailSearch = { tab: "settings", window: "30", repo: "", pr: "" };
    try {
      await act(async () =>
        root.render(
          createElement(AppInsightsTab, {
            locale: "en",
            scope: { kind: "workspace" },
            search,
            onSearch: () => {},
            title: "Insights",
            subtitle: "Throughput, hotspots, and model costs.",
          }),
        ),
      );
      await act(async () => {});
      const region = container.querySelector('[role="region"]');
      const header = region?.querySelector('[data-slot="insights-header"]');
      expect(header?.querySelector("h1")?.textContent).toBe("Insights");
      expect(header?.querySelector('[data-slot="page-header-subtitle"]')?.textContent).toContain(
        "Throughput, hotspots, and model costs.",
      );
      expect(header?.getAttribute("class") ?? "").not.toContain("mobile:flex-col");
      const segment = header?.querySelector('[data-slot="insights-window-segment"]');
      expect(segment?.getAttribute("class") ?? "").toContain("max-w-full flex-wrap");
      const controls = header?.querySelector("div.ml-auto")?.getAttribute("class") ?? "";
      expect(controls).toContain("mobile:w-full");
      expect(controls).toContain("mobile:flex-nowrap");
      const combo = header?.querySelector('[data-slot="searchable-combobox"]');
      expect(combo?.getAttribute("class") ?? "").toContain(
        "[&_[data-slot=searchable-combobox-trigger]]:rounded-(--radius-pill)",
      );
      expect(combo?.getAttribute("class") ?? "").toContain("mobile:flex-1");
      const tablist = region?.querySelector('[role="tablist"]');
      expect(tablist).not.toBeNull();
      expect(tablist?.parentElement?.querySelector('[data-slot="insights-window-segment"]')).toBeNull();
      expect(
        Boolean(header!.compareDocumentPosition(tablist!) & win.Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});

describe("Task 4 quality filters and tables", () => {
  const WITH_SCOPE: QualityMetrics = {
    ...METRICS,
    hotspot_files: [
      { file_path: "src/a.ts", repo: "acme/web", total: 5, addressed: 3, open: 2 },
      { file_path: "src/b.ts", repo: "acme/api", total: 3, addressed: 3, open: 0 },
    ],
    by_bot: [
      {
        bot_id: "bot-a",
        bot_name: "Sentinel",
        bot_workspace_name: "Platform Workspace",
        bot_scope: "workspace",
        reviews: 4,
        addressed_findings: 6,
        total_credit_micros: 15_000_000,
        cost_per_addressed_finding_micros: 2_500_000,
      },
      {
        bot_id: "legacy-bot",
        reviews: 2,
        addressed_findings: 0,
        total_credit_micros: 3_000_000,
        cost_per_addressed_finding_micros: null,
      },
      {
        bot_id: "bot-shared",
        bot_name: "Shared Sentinel",
        bot_workspace_name: "Wood",
        bot_scope: "shared",
        reviews: 3,
        addressed_findings: 2,
        total_credit_micros: 4_000_000,
        cost_per_addressed_finding_micros: 2_000_000,
      },
      {
        bot_id: "legacy-shared",
        bot_scope: "shared",
        reviews: 1,
        addressed_findings: 0,
        total_credit_micros: 1_000_000,
        cost_per_addressed_finding_micros: null,
      },
    ],
  };

  test("workspace-wide hotspot table shows repo column while single-repo filter and target scope hide it", async () => {
    const htmlWorkspace = renderToStaticMarkup(
      createElement(QualityMetricsSection, {
        locale: "zh_CN",
        metrics: WITH_SCOPE,
        scope: { kind: "workspace" },
        repo: "",
      }),
    );
    await withMarkup(htmlWorkspace, (container) => {
      const headers = [...container.querySelectorAll('[data-slot="insights-quality-hotspots"] thead th')].map(
        (th) => th.textContent,
      );
      expect(headers[0]).toBe("仓库");
      expect(headers[1]).toBe(t("zh_CN", "insights.quality.file"));
      expect(headers[headers.length - 1]).toBe("操作");
      const rows = rowsOf(container, '[data-slot="insights-quality-hotspots"] tbody tr');
      expect(rows.map((row) => row.slice(0, 2))).toEqual([
        ["acme/web", "src/a.ts"],
        ["acme/api", "src/b.ts"],
      ]);
    });

    for (const props of [
      { scope: { kind: "workspace" } as ReadScope, repo: "acme/web" },
      { scope: { kind: "target", targetId: "t-1" } as ReadScope, repo: "" },
    ]) {
      const html = renderToStaticMarkup(
        createElement(QualityMetricsSection, { locale: "zh_CN", metrics: WITH_SCOPE, ...props }),
      );
      await withMarkup(html, (container) => {
        const headers = [
          ...container.querySelectorAll('[data-slot="insights-quality-hotspots"] thead th'),
        ].map((th) => th.textContent);
        expect(headers).not.toContain("仓库");
        expect(headers[0]).toBe(t("zh_CN", "insights.quality.file"));
      });
    }
  });

  test("bot table prefers bot_name and workspace name and falls back to bot_id", async () => {
    const html = renderToStaticMarkup(
      createElement(QualityMetricsSection, { locale: "en", metrics: WITH_SCOPE }),
    );
    await withMarkup(html, (container) => {
      const rows = rowsOf(container, '[data-slot="insights-quality-bots"] tbody tr');
      expect(rows[0]?.[0]).toContain("Sentinel");
      expect(rows[0]?.[0]).toContain("Platform Workspace");
      expect(rows[1]?.[0]).toBe("legacy-bot");
      const sharedRow = container.querySelectorAll('[data-slot="insights-quality-bots"] tbody tr')[2]!;
      const sharedBadge = sharedRow.querySelector('[data-slot="status-badge"]');
      expect(sharedBadge?.textContent).toBe("Shared");
      expect(sharedBadge?.getAttribute("data-tone")).toBe("accent");
      expect(sharedBadge?.getAttribute("data-strength")).toBe("soft");
      expect(sharedRow.textContent).not.toContain("shared");
      const fallbackRow = container.querySelectorAll('[data-slot="insights-quality-bots"] tbody tr')[3]!;
      expect(fallbackRow.textContent).toContain("legacy-shared");
      expect(fallbackRow.querySelector('[data-slot="status-badge"]')?.textContent).toBe("Shared");
    });
  });

  test("topbar has 3 category tabs beside window/repo controls in one flex-wrap justify-between toolbar and switches sections", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws_two/insights?window=7&repo=acme%2Fweb");
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      return json(url.includes("token-usage") ? TOKEN_USAGE : { ...SUMMARY, repos: ["acme/web", "acme/api"], quality_metrics: METRICS });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const initialSearch: AppDetailSearch = { tab: "settings", window: "7", repo: "acme/web", pr: "" };
    const searched: AppDetailSearch[] = [];
    function Host() {
      const [search, setSearch] = useState<AppDetailSearch>(initialSearch);
      return createElement(AppInsightsTab, {
        locale: "zh_CN",
        scope: { kind: "workspace" },
        search,
        onSearch: (next: AppDetailSearch) => {
          searched.push(next);
          setSearch(next);
          win.history.replaceState(null, "", `${win.location.pathname}${appDetailSearchQuery(next)}`);
        },
      });
    }
    await act(async () => {
      root.render(createElement(Host));
    });
    await act(async () => {});

    const clickTab = async (label: string) => {
      const tab = [...container.querySelectorAll('[role="tab"]')].find(
        (el) => el.textContent === label,
      ) as HTMLButtonElement | undefined;
      expect(tab).not.toBeUndefined();
      await act(async () => {
        tab!.click();
      });
      await act(async () => {});
    };

    try {
      const tablist = container.querySelector('[role="tablist"]');
      expect(tablist).not.toBeNull();
      expect(tablist?.getAttribute("aria-label")).toBe("洞察分类");
      const tabs = [...(tablist?.querySelectorAll('[role="tab"]') ?? [])];
      expect(tabs.map((tab) => tab.textContent)).toEqual(["审查趋势", "质量与热点", "用量与费用"]);
      expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
      for (const tab of tabs) {
        expect(tab.className).toContain("text-(length:--typo-label-13-size)");
        expect(tab.className).toContain("after:bg-(--tone-accent-fg)");
        expect(tab.className).not.toContain("heading-16");
        expect(tab.className).not.toContain("brand-mark-gold");
      }
      expect(tabs[0]?.getAttribute("data-state")).toBe("active");
      expect(tabs[1]?.getAttribute("data-state")).toBe("inactive");

      const toolbar = tablist?.parentElement;
      expect(toolbar).not.toBeNull();
      expect(toolbar?.className).toContain("flex-wrap");
      expect(toolbar?.className).toContain("justify-between");
      const windowToggle = toolbar?.querySelector(`[aria-label="${t("zh_CN", "insights.windowSegment")}"]`);
      const repoCombo = toolbar?.querySelector('input[role="combobox"]');
      expect(windowToggle).not.toBeNull();
      expect(repoCombo).not.toBeNull();
      expect(toolbar?.contains(windowToggle!)).toBe(true);
      expect(toolbar?.contains(repoCombo!)).toBe(true);
      expect(Boolean(tablist!.compareDocumentPosition(windowToggle!) & win.Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

      // Default trends section: 3 .kp KPI cards, verdict breakdown in hover tooltip, 2 CSV charts, no token fetch.
      expect(container.querySelectorAll('[data-slot="insights-kpi"]')).toHaveLength(3);
      expect(container.textContent).not.toContain("结论：");
      expect(
        [...container.querySelectorAll("[title]")].some((el) => (el.getAttribute("title") ?? "").includes("approve 4")),
      ).toBe(true);
      expect(container.querySelectorAll('[data-slot="chart-csv"]')).toHaveLength(2);
      expect(container.querySelector('[data-slot="insights-quality"]')).toBeNull();
      expect(container.querySelector('[data-slot="token-usage-kpis"]')).toBeNull();
      expect(calls.some((url) => url.includes("token-usage"))).toBe(false);

      await clickTab("质量与热点");
      expect(searched.at(-1)).toEqual({ ...initialSearch, section: "quality" });
      let params = new URLSearchParams(win.location.search);
      expect(params.get("section")).toBe("quality");
      expect(params.get("window")).toBe("7");
      expect(params.get("repo")).toBe("acme/web");
      expect(container.querySelector('[data-slot="insights-quality"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="insights-quality-hotspots"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="insights-quality-bots"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="feedback-promotion-candidates"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="insights-kpi-strip"]')).toBeNull();
      expect(container.querySelector('[data-slot="token-usage-kpis"]')).toBeNull();
      expect(container.querySelectorAll('[data-slot="chart-csv"]')).toHaveLength(0);
      expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);

      await clickTab("用量与费用");
      expect(searched.at(-1)).toEqual({ ...initialSearch, section: "usage" });
      params = new URLSearchParams(win.location.search);
      expect(params.get("section")).toBe("usage");
      expect(params.get("window")).toBe("7");
      expect(params.get("repo")).toBe("acme/web");
      expect(container.querySelectorAll('[data-slot="token-usage-kpi"]')).toHaveLength(4);
      expect(container.querySelectorAll('[data-slot="chart-csv"]')).toHaveLength(2);
      expect(container.textContent).toContain("deepseek-v4-flash");
      expect(container.querySelector('[data-slot="insights-kpi-strip"]')).toBeNull();
      expect(container.querySelector('[data-slot="insights-quality"]')).toBeNull();
      expect(calls.some((url) => url.includes("token-usage"))).toBe(true);
      expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "false", "true"]);

      await clickTab("审查趋势");
      expect(searched.at(-1)).toEqual({ ...initialSearch, section: "trends" });
      params = new URLSearchParams(win.location.search);
      expect(params.get("section")).toBeNull();
      expect(params.get("window")).toBe("7");
      expect(container.querySelectorAll('[data-slot="insights-kpi"]')).toHaveLength(3);
      expect(container.querySelectorAll('[data-slot="chart-csv"]')).toHaveLength(2);
      expect(container.querySelector('[data-slot="token-usage-kpis"]')).toBeNull();
      expect(container.querySelector('[data-slot="insights-quality"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("tabs expose roving tabIndex, tabpanel association and ArrowLeft/ArrowRight/Home/End activation with focus", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws_two/insights");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) =>
      json(String(input).includes("token-usage") ? TOKEN_USAGE : { ...SUMMARY, quality_metrics: METRICS })) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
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
        locale: "en",
        scope: { kind: "target", targetId: "t-1" },
        search,
        onSearch: setSearch,
      });
    }
    await act(async () => {
      root.render(createElement(Host));
    });
    await act(async () => {});

    try {
      const keys = ["trends", "quality", "usage"] as const;
      const tabAt = (key: string) =>
        container.querySelector(`[role="tab"][data-section="${key}"]`) as unknown as HTMLButtonElement;
      const panel = () => container.querySelector('[role="tabpanel"]') as unknown as HTMLElement;
      const expectActive = (active: string) => {
        expect(keys.map((key) => tabAt(key).getAttribute("aria-selected"))).toEqual(
          keys.map((key) => String(key === active)),
        );
        expect(keys.map((key) => tabAt(key).tabIndex)).toEqual(keys.map((key) => (key === active ? 0 : -1)));
        expect(panel().id).toBe("insights-panel");
        expect(panel().getAttribute("aria-labelledby")).toBe(`insights-tab-${active}`);
        expect(panel().tabIndex).toBe(0);
        expect(container.querySelectorAll('[role="tabpanel"]')).toHaveLength(1);
      };

      for (const key of keys) {
        expect(tabAt(key).id).toBe(`insights-tab-${key}`);
        expect(tabAt(key).getAttribute("aria-controls")).toBe("insights-panel");
      }
      expectActive("trends");
      expect(panel().getAttribute("aria-labelledby")).toBe(tabAt("trends").id);
      for (const key of keys) {
        expect(tabAt(key).getAttribute("aria-controls")).toBe(panel().id);
        expect(win.document.getElementById(tabAt(key).getAttribute("aria-controls")!)?.id).toBe(panel().id);
      }

      const press = async (target: Element, key: string, expectedSection: string) => {
        await act(async () => {
          target.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event);
        });
        await act(async () => {});
        expect((win.document.activeElement as unknown as HTMLElement | null)?.id).toBe(`insights-tab-${expectedSection}`);
        expectActive(expectedSection);
      };

      await act(async () => tabAt("trends").focus());
      await press(tabAt("trends"), "ArrowRight", "quality");
      await press(tabAt("quality"), "ArrowRight", "usage");
      await press(tabAt("usage"), "ArrowRight", "trends");
      await press(tabAt("trends"), "ArrowLeft", "usage");
      await press(tabAt("usage"), "Home", "trends");
      await press(tabAt("trends"), "End", "usage");
      await press(tabAt("usage"), "Home", "trends");
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("usage cold deep link renders only usage skeleton, not summary skeleton or summary error", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws_two/insights?section=usage");
    const realFetch = globalThis.fetch;
    const summaryGate = Promise.withResolvers<Response>();
    globalThis.fetch = (async (input: unknown) =>
      String(input).includes("token-usage") ? json(TOKEN_USAGE) : summaryGate.promise) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        createElement(AppInsightsTab, {
          locale: "en",
          scope: { kind: "target", targetId: "t-1" },
          search: { tab: "settings", window: "30", repo: "", pr: "", section: "usage" },
          onSearch: () => {},
        }),
      );
    });
    await act(async () => {});

    try {
      expect(Boolean(container.querySelector('[data-slot="insights-skeleton"]'))).toBe(false);
      expect(container.querySelector('[role="tabpanel"]')?.id).toBe("insights-panel");
      expect(container.querySelectorAll('[data-slot="token-usage-kpi"]').length).toBeGreaterThan(0);
      await act(async () => summaryGate.resolve(new Response("boom", { status: 500 })));
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(container.querySelectorAll('[data-slot="error-state"]').length).toBe(0);
      expect(container.querySelectorAll('[data-slot="token-usage-kpi"]').length).toBe(4);
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("workspace repo filter is a SearchableCombobox whose selection calls onSearch with repo", async () => {
    const searched: AppDetailSearch[] = [];
    const summary = { ...SUMMARY, repos: ["acme/api", "acme/web"], quality_metrics: WITH_SCOPE };
    const page = await mountTab(summary, "en", {
      scope: { kind: "workspace" },
      search: { tab: "settings", window: "30", repo: "", pr: "" },
      onSearch: (next) => searched.push(next),
    });
    try {
      const input = page.container.querySelector('input[role="combobox"]') as HTMLInputElement | null;
      expect(input).not.toBeNull();
      expect(input?.getAttribute("aria-label")).toBe(t("en", "insights.filterRepo"));
      expect(input?.value).toBe(t("en", "insights.filterRepoAll"));

      await act(async () => {
        input!.dispatchEvent(new page.win.MouseEvent("click", { bubbles: true }) as unknown as Event);
      });
      const options = [...page.container.querySelectorAll('[role="option"]')];
      expect(options.length).toBeGreaterThanOrEqual(3);
      const target = options.find((option) => option.textContent?.includes("acme/api"));
      expect(target).not.toBeUndefined();
      await act(async () => {
        target!.dispatchEvent(new page.win.MouseEvent("click", { bubbles: true }));
      });
      expect(searched.at(-1)).toEqual({ tab: "settings", window: "30", repo: "acme/api", pr: "" });
    } finally {
      await page.close();
    }
  });
});
