import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { HTMLElement as DomHTMLElement, Window as HappyWindow } from "happy-dom";
import { t, type Locale } from "../../src/i18n";
import {
  AppInsightsTab,
  InsightsRecordsView,
  TokenUsageCharts,
  TokenUsageSection,
  TokenUsageTable,
} from "../../src/spa/pages/AppInsightsTab";
import {
  scopedTokenUsageUrl,
  type AppDetailSearch,
  type InsightsSummary,
  type ReadScope,
  type TokenUsagePayload,
} from "../../src/spa/pages/data";
import { installDom, withMarkup } from "./dom";
import { toCsv } from "../../src/spa/components/charts/csv-export";

const USAGE: TokenUsagePayload = {
  window_days: 30,
  buckets: [
    { provider: "ark", model: "deepseek-v4-flash", requests: 5, input: 150, cache_read: 10, cache_write: 5, output: 60, total: 225, cost_usd: 0.75 },
    { provider: "openai", model: "gpt-5.2", requests: 1, input: 7, cache_read: 0, cache_write: 0, output: 3, total: 10, cost_usd: 0.125 },
  ],
  total: { requests: 6, input: 157, cache_read: 10, cache_write: 5, output: 63, total: 235, cost_usd: 0.875 },
  attempts: 4,
  trend: {
    granularity: "day",
    buckets: [
      { bucket_start: "2026-08-17", requests: 4, input: 100, cache_read: 8, cache_write: 4, output: 40, total: 152, cost_usd: 0.5, attempts: 3 },
      { bucket_start: "2026-08-18", requests: 2, input: 57, cache_read: 2, cache_write: 1, output: 23, total: 83, cost_usd: 0.375, attempts: 1 },
    ],
  },
};

const ZERO_COST: TokenUsagePayload = {
  window_days: 7,
  buckets: [
    { provider: "ark", model: "deepseek-v4-flash", requests: 1, input: 10, cache_read: 0, cache_write: 0, output: 5, total: 15, cost_usd: 0 },
  ],
  total: { requests: 1, input: 10, cache_read: 0, cache_write: 0, output: 5, total: 15, cost_usd: 0 },
  attempts: 1,
  trend: {
    granularity: "day",
    buckets: [
      { bucket_start: "2026-08-17", requests: 1, input: 10, cache_read: 0, cache_write: 0, output: 5, total: 15, cost_usd: 0, attempts: 1 },
    ],
  },
};

const EMPTY: TokenUsagePayload = {
  window_days: 7,
  buckets: [],
  total: { requests: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, total: 0, cost_usd: 0 },
  attempts: 0,
  trend: { granularity: "day", buckets: [] },
};

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

type SectionProps = { scope: ReadScope; windowDays: string; repo?: string; locale?: Locale };

async function mount(
  props: SectionProps,
  respond: (url: string) => Response | Promise<Response>,
): Promise<{
  container: DomHTMLElement;
  win: HappyWindow;
  calls: string[];
  rerender: (next: SectionProps) => Promise<void>;
  close: () => Promise<void>;
}> {
  const { win, cleanup } = installDom("http://localhost/dashboard/ws_two/apps/1");
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    return respond(url);
  }) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const render = async (next: SectionProps) => {
    await act(async () =>
      root.render(
        createElement(TokenUsageSection, {
          locale: next.locale ?? "en",
          scope: next.scope,
          windowDays: next.windowDays,
          repo: next.repo ?? "",
        }),
      ),
    );
    await act(async () => {});
  };
  await render(props);
  return {
    container,
    win,
    calls,
    rerender: render,
    close: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

describe("scopedTokenUsageUrl", () => {
  test("the target face rides the target path and stays window-only even when a repo is selected", () => {
    expect(scopedTokenUsageUrl("/dashboard/ws_two", { kind: "target", targetId: "t-1" }, "7", "")).toBe(
      "/dashboard/ws_two/api/targets/t-1/token-usage?window=7",
    );
    expect(scopedTokenUsageUrl("/dashboard", { kind: "target", targetId: "t 1" }, "90", "o/r")).toBe(
      "/dashboard/api/targets/t%201/token-usage?window=90",
    );
  });

  test("the workspace face carries the repo filter only when one is selected", () => {
    expect(scopedTokenUsageUrl("/dashboard/ws_two", { kind: "workspace" }, "30", "o/r")).toBe(
      "/dashboard/ws_two/api/insights/token-usage?window=30&repo=o%2Fr",
    );
    expect(scopedTokenUsageUrl("/dashboard", { kind: "workspace" }, "30", "")).toBe(
      "/dashboard/api/insights/token-usage?window=30",
    );
  });
});

/** The provider/model table rows (the only remaining Token usage table). */
const providerRows = (container: DomHTMLElement) =>
  [...container.querySelectorAll("table")].flatMap((table) => [...table.querySelectorAll("tbody tr")]);

describe("TokenUsageSection", () => {
  test("target scope: table rows, charts, and the attempt summary from one read", async () => {
    const page = await mount({ scope: { kind: "target", targetId: "t-1" }, windowDays: "30" }, () => json(USAGE));
    try {
      const rows = providerRows(page.container);
      expect(rows).toHaveLength(2);
      const cells = rows.map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
      expect(cells[0]).toEqual(["ark", "deepseek-v4-flash", "5", "150", "10", "5", "60", "225", "$0.7500"]);
      expect(cells[1]).toEqual(["openai", "gpt-5.2", "1", "7", "0", "0", "3", "10", "$0.1250"]);
      const tfoot = page.container.querySelector("tfoot");
      expect(tfoot?.textContent).toContain("235");
      expect(tfoot?.textContent).toContain("$0.8750");
      expect(page.container.querySelector('[data-slot="token-usage-table"]')?.className).toContain("bg-(--surface-card)");
      expect(page.calls).toEqual(["/dashboard/ws_two/api/targets/t-1/token-usage?window=30"]);
    } finally {
      await page.close();
    }
  });

  test("workspace scope reads the workspace face with the repo filter", async () => {
    const page = await mount(
      { scope: { kind: "workspace" }, windowDays: "30", repo: "o/r" },
      () => json(USAGE),
    );
    try {
      expect(page.calls).toEqual(["/dashboard/ws_two/api/insights/token-usage?window=30&repo=o%2Fr"]);
      expect(providerRows(page.container)).toHaveLength(2);
    } finally {
      await page.close();
    }
  });

  test("window, repo, and scope changes each refetch through the scoped URL", async () => {
    const page = await mount({ scope: { kind: "target", targetId: "t-1" }, windowDays: "30" }, () => json(USAGE));
    try {
      await page.rerender({ scope: { kind: "target", targetId: "t-1" }, windowDays: "7" });
      await page.rerender({ scope: { kind: "workspace" }, windowDays: "7", repo: "o/r" });
      await page.rerender({ scope: { kind: "workspace" }, windowDays: "7", repo: "o/other" });
      expect(page.calls).toEqual([
        "/dashboard/ws_two/api/targets/t-1/token-usage?window=30",
        "/dashboard/ws_two/api/targets/t-1/token-usage?window=7",
        "/dashboard/ws_two/api/insights/token-usage?window=7&repo=o%2Fr",
        "/dashboard/ws_two/api/insights/token-usage?window=7&repo=o%2Fother",
      ]);
    } finally {
      await page.close();
    }
  });

  test("target scope: a repo-only change neither refetches nor flashes loading (QC2 F-001)", async () => {
    const page = await mount(
      { scope: { kind: "target", targetId: "t-1" }, windowDays: "30", repo: "" },
      () => json(USAGE),
    );
    try {
      await page.rerender({ scope: { kind: "target", targetId: "t-1" }, windowDays: "30", repo: "o/r" });
      // The repo never reaches the wire on the target face, so the effect key
      // must not change: one call total, and the settled card stays settled.
      expect(page.calls).toEqual(["/dashboard/ws_two/api/targets/t-1/token-usage?window=30"]);
      expect(page.container.textContent).not.toContain(t("en", "common.loading"));
      expect(providerRows(page.container)).toHaveLength(2);
    } finally {
      await page.close();
    }
  });

  test("renders the token and cost charts plus the estimate note without duplicate KPI summary paragraphs", async () => {
    const page = await mount({ scope: { kind: "target", targetId: "t-1" }, windowDays: "30" }, () => json(USAGE));
    try {
      const charts = [...page.container.querySelectorAll('svg[role="img"]')];
      expect(charts).toHaveLength(2);
      const text = page.container.textContent ?? "";
      for (const key of ["input", "cacheRead", "cacheWrite", "output"] as const) {
        expect(text).toContain(t("en", `insights.tokenUsage.${key}`));
      }
      // Exact totals stay in the table tfoot instead of a duplicate paragraph below the charts.
      expect(text).not.toContain(
        t("en", "insights.tokenUsage.chartSummary", { tokens: 235, cost: "0.8750", attempts: 4 }),
      );
      expect(text).not.toContain("Per attempt with recorded usage:");
      expect(text).not.toContain(
        t("en", "insights.tokenUsage.totalSummary", { tokens: 235, cost: "0.8750" }),
      );
      const tableCard = page.container.querySelector('[data-slot="token-usage-table"]');
      expect(tableCard?.textContent).toContain(t("en", "insights.tokenUsage.estimateNote"));
      expect(tableCard?.querySelector("tfoot")?.textContent).toContain("$0.8750");
    } finally {
      await page.close();
    }
  });

  test("the attempt copy moves into the first KPI's accessible label rather than an asymmetric subtext", async () => {
    const page = await mount({ scope: { kind: "target", targetId: "t-1" }, windowDays: "30" }, () => json(USAGE));
    try {
      const kpis = page.container.querySelector('[data-slot="token-usage-kpis"]')!;
      expect(kpis.textContent).not.toContain("4 attempts with recorded usage");
      expect(kpis.querySelectorAll('[data-slot="token-usage-kpi"]')[0]?.getAttribute("aria-label")).toContain(
        "4 attempts with recorded usage",
      );
    } finally {
      await page.close();
    }
  });

  test("renders no <details> or raw chart-data table and puts a 4-cell KPI strip above a 2-col chart grid with CSV buttons", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const page = await mount({ scope: { kind: "target", targetId: "t-1" }, windowDays: "30", locale }, () => json(USAGE));
      try {
        const kpis = page.container.querySelector('[data-slot="token-usage-kpis"]');
        expect(kpis).not.toBeNull();
        const cells = [...page.container.querySelectorAll('[data-slot="token-usage-kpi"]')];
        expect(cells).toHaveLength(4);
        for (const cell of cells) {
          expect(cell.className).toContain("items-center");
          expect(cell.className).toContain("text-center");
          expect(cell.className).toContain("px-(--spacing-4)");
          for (const banned of ["items-start", "text-left", "first:pl-0", "last:pr-0", "sm:pl-4", "sm:pr-4"]) {
            expect(cell.className).not.toContain(banned);
          }
        }
        expect(cells[0]?.getAttribute("title")).toContain("235");
        expect(cells[1]?.getAttribute("title")).toBe(String(USAGE.total.cost_usd));
        expect(cells[2]?.getAttribute("title")).toBe(String(USAGE.total.total / USAGE.attempts));
        expect(cells[2]?.getAttribute("title")).toBe("58.75");
        expect(cells[3]?.getAttribute("title")).toBe(String(USAGE.total.cost_usd / USAGE.attempts));
        expect(cells[3]?.getAttribute("title")).toBe("0.21875");
        expect(kpis?.textContent).not.toContain(
          t(locale, "insights.tokenUsage.kpiAttemptsContext", { count: 4 }),
        );
        expect(cells[0]?.getAttribute("aria-label")).toContain(
          t(locale, "insights.tokenUsage.kpiAttemptsContext", { count: 4 }),
        );

        const firstChart = page.container.querySelector('[data-slot="charts-grid"]');
        expect(firstChart).not.toBeNull();
        expect(kpis!.compareDocumentPosition(firstChart!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

        expect(page.container.querySelector("details")).toBeNull();
        expect(page.container.textContent).not.toContain(t(locale, "insights.tokenUsage.viewData"));
        expect(page.container.querySelectorAll("table")).toHaveLength(1);

        expect(firstChart?.className).toContain("grid-cols-1");
        expect(firstChart?.className).toContain("lg:grid-cols-2");
        const csvButtons = [...firstChart!.querySelectorAll('[data-slot="chart-csv"]')];
        expect(csvButtons).toHaveLength(2);
        for (const button of csvButtons) {
          expect(button.getAttribute("aria-label")).toBe(t(locale, "insights.downloadCsv"));
          expect(button.getAttribute("title")).toBe(t(locale, "insights.downloadCsv"));
        }
      } finally {
        await page.close();
      }
    }
  });

  test("chart CSV button click downloads a Blob whose parsed rows match the rendered token chart data (S-004)", async () => {
    const page = await mount({ scope: { kind: "target", targetId: "t-1" }, windowDays: "30" }, () => json(USAGE));
    const blobs: Blob[] = [];
    const downloads: string[] = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalClick = page.win.HTMLAnchorElement.prototype.click;
    URL.createObjectURL = ((blob: Blob) => {
      blobs.push(blob);
      return "blob:mock-token-csv";
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
    page.win.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    };
    try {
      const grid = page.container.querySelector('[data-slot="charts-grid"]') as unknown as HTMLElement;
      const tokenSection = grid.children[0] as HTMLElement;
      expect(tokenSection.querySelector("h3")?.textContent).toBe(t("en", "insights.tokenUsage.tokensHeading"));
      const button = tokenSection.querySelector<HTMLButtonElement>('[data-slot="chart-csv"]');
      expect(button).not.toBeNull();

      await act(async () => {
        button!.click();
      });

      expect(blobs).toHaveLength(1);
      expect(blobs[0]?.type).toBe("text/csv;charset=utf-8");
      expect(downloads).toEqual(["token-usage.csv"]);
      const rawText = new TextDecoder().decode(await blobs[0]!.arrayBuffer()).replace(/^\uFEFF/, "");
      const csvRows = rawText.split("\r\n").map((line) => line.split(","));
      for (const row of csvRows) expect(row.some((cell) => cell.includes('"'))).toBe(false);

      const renderedLegend = [...tokenSection.querySelectorAll(".chart-legend-label")].map(
        (el) => el.textContent ?? "",
      );
      expect(csvRows[0]).toEqual([
        t("en", "insights.tokenUsage.date"),
        ...renderedLegend,
        t("en", "insights.tokenUsage.total"),
      ]);
      const expectedRows = [
        [
          t("en", "insights.tokenUsage.date"),
          t("en", "insights.tokenUsage.input"),
          t("en", "insights.tokenUsage.cacheRead"),
          t("en", "insights.tokenUsage.cacheWrite"),
          t("en", "insights.tokenUsage.output"),
          t("en", "insights.tokenUsage.total"),
        ],
        ...USAGE.trend.buckets.map((point) => [
          point.bucket_start,
          String(point.input),
          String(point.cache_read),
          String(point.cache_write),
          String(point.output),
          String(point.total),
        ]),
      ];
      expect(csvRows).toEqual(expectedRows);
      expect(rawText).toBe(toCsv(expectedRows).replace(/^\uFEFF/, ""));
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      page.win.HTMLAnchorElement.prototype.click = originalClick;
      await page.close();
    }
  });

  test("severity and trend charts also pair inside a 2-column charts-grid with CSV buttons", () => {
    const data: InsightsSummary = {
      window_days: 7,
      reviews_total: 3,
      findings_by_severity: [{ severity: "must-fix", count: 2 }],
      verdict_distribution: [],
      weekly_trend: [],
      daily_trend: [{ day_start: "2026-09-10", reviews: 3, findings: 2 }],
      findings_distribution: [
        {
          bucket_start: "2026-09-10",
          granularity: "day",
          by_severity: { "must-fix": 2, "should-fix": 0, "may-fix": 0, nit: 0 },
        } as InsightsSummary["findings_distribution"][number],
      ],
    };
    const html = renderToStaticMarkup(createElement(InsightsRecordsView, { locale: "en", data }));
    return withMarkup(html, (container) => {
      const grid = container.querySelector('[data-slot="charts-grid"]');
      expect(grid).not.toBeNull();
      expect(grid?.className).toContain("lg:grid-cols-2");
      expect(grid?.querySelectorAll('[data-slot="chart-csv"]')).toHaveLength(2);
    });
  });

  test("both charts use compact 40px YAxis slots with simplified ticks, no axis line, and thousands-formatted table totals", async () => {
    const BIG: TokenUsagePayload = {
      ...USAGE,
      buckets: [
        { provider: "ark", model: "deepseek-v4-flash", requests: 9, input: 1234567, cache_read: 400000, cache_write: 90000, output: 234567, total: 1959134, cost_usd: 12.3456 },
      ],
      total: { requests: 9, input: 1234567, cache_read: 400000, cache_write: 90000, output: 234567, total: 1959134, cost_usd: 12.3456 },
      attempts: 9,
      trend: {
        granularity: "day",
        buckets: [
          { bucket_start: "2026-08-17", requests: 9, input: 1234567, cache_read: 400000, cache_write: 90000, output: 234567, total: 1959134, cost_usd: 12.3456, attempts: 9 },
        ],
      },
    };
    const page = await mount({ scope: { kind: "target", targetId: "t-1" }, windowDays: "30" }, () => json(BIG));
    try {
      expect(page.container.querySelectorAll(".recharts-yAxis line")).toHaveLength(0);
      const clipRects = [...page.container.querySelectorAll("clipPath rect")];
      expect(clipRects.length).toBeGreaterThanOrEqual(2);
      for (const rect of clipRects.slice(0, 2)) expect(rect.getAttribute("x")).toBe("40");
      const yTickTexts = [...page.container.querySelectorAll(".recharts-yAxis .recharts-cartesian-axis-tick-value")].map(
        (el) => el.textContent ?? "",
      );
      expect(yTickTexts.some((tick) => tick.includes("1,234"))).toBe(false);
      expect(page.container.querySelector("tfoot")?.textContent).toContain("1,234,567");
      expect(page.container.querySelector("tfoot")?.textContent).toContain("1,959,134");
      expect(page.container.textContent).toContain("$12.3456");
    } finally {
      await page.close();
    }
  });

  test("renders the empty state when the window has no buckets — no charts, honest copy", async () => {
    const page = await mount({ scope: { kind: "target", targetId: "t-1" }, windowDays: "7" }, () => json(EMPTY));
    try {
      expect(page.container.querySelector("tbody")).toBeNull();
      expect(page.container.querySelector('svg[role="img"]')).toBeNull();
      expect(page.container.querySelector("details")).toBeNull();
      expect(page.container.textContent).toContain(t("en", "insights.tokenUsage.empty"));
    } finally {
      await page.close();
    }
  });

  test("a $0 estimate renders as $0.00 KPI and $0.0000 exact value, not a hidden or fabricated value", async () => {
    const page = await mount({ scope: { kind: "target", targetId: "t-1" }, windowDays: "7" }, () => json(ZERO_COST));
    try {
      const text = page.container.textContent ?? "";
      expect(text).toContain("$0.00");
      expect(text).toContain("$0.0000");
      const cells = [...page.container.querySelectorAll('[data-slot="token-usage-kpi"]')];
      expect(cells[1]?.getAttribute("title")).toBe("0");
    } finally {
      await page.close();
    }
  });

  test("a window switch keeps the settled charts mounted while the new window loads", async () => {
    const held = Promise.withResolvers<void>();
    const page = await mount(
      { scope: { kind: "target", targetId: "t-1" }, windowDays: "30" },
      (url) => (url.includes("window=7") ? held.promise.then(() => json(USAGE)) : json(USAGE)),
    );
    try {
      expect(page.container.querySelectorAll('svg[role="img"]')).toHaveLength(2);
      await page.rerender({ scope: { kind: "target", targetId: "t-1" }, windowDays: "7" });
      // The new read is still in flight: the settled charts and table remain
      // mounted instead of collapsing into a loading paragraph.
      expect(page.container.querySelector('[data-slot="token-usage-skeleton"]')).toBeNull();
      expect(page.container.querySelectorAll('svg[role="img"]')).toHaveLength(2);
      expect(providerRows(page.container)).toHaveLength(2);
      held.resolve();
      await page.rerender({ scope: { kind: "target", targetId: "t-1" }, windowDays: "7" });
      expect(providerRows(page.container)).toHaveLength(2);
    } finally {
      await page.close();
    }
  });

  test("a cold read owns the chart height with a skeleton, not a bare loading line", async () => {
    const held = Promise.withResolvers<void>();
    const page = await mount(
      { scope: { kind: "target", targetId: "t-1" }, windowDays: "30" },
      () => held.promise.then(() => json(USAGE)),
    );
    try {
      const skeleton = page.container.querySelector('[data-slot="token-usage-skeleton"]');
      expect(skeleton).not.toBeNull();
      expect(skeleton?.textContent).toContain(t("en", "common.loading"));
      expect(page.container.querySelector('svg[role="img"]')).toBeNull();
    } finally {
      await page.close();
    }
  });

  test("a drifted payload is a failed read, not a half-rendered table", async () => {
    const page = await mount(
      { scope: { kind: "target", targetId: "t-1" }, windowDays: "30" },
      () => json({ window_days: 30, buckets: "no", total: {} }),
    );
    try {
      expect(page.container.querySelector("tbody")).toBeNull();
      expect(page.container.textContent).toContain(t("en", "common.loadFailed"));
    } finally {
      await page.close();
    }
  });
});

describe("TokenUsageCharts", () => {
  for (const locale of ["en", "zh_CN"] as const) {
    test(`${locale} renders translated chart headings without floating estimate note (note lives in table footer)`, () => {
      const html = renderToStaticMarkup(createElement(TokenUsageCharts, { locale, usage: USAGE }));
      expect(html).toContain(t(locale, "insights.tokenUsage.tokensHeading"));
      expect(html).toContain(t(locale, "insights.tokenUsage.costHeading"));
      expect(html).not.toContain(t(locale, "insights.tokenUsage.estimateNote"));
      const tableHtml = renderToStaticMarkup(createElement(TokenUsageTable, { locale, usage: USAGE }));
      expect(tableHtml).toContain(t(locale, "insights.tokenUsage.estimateNote"));
    });
  }

  test("no usage renders nothing — the table owns the empty copy", () => {
    expect(renderToStaticMarkup(createElement(TokenUsageCharts, { locale: "en", usage: EMPTY }))).toBe("");
  });
});

describe("TokenUsageTable locales", () => {
  for (const locale of ["en", "zh_CN"] as const) {
    test(`${locale} renders translated headers and tfoot totals`, () => {
      const html = renderToStaticMarkup(createElement(TokenUsageTable, { locale, usage: USAGE }));
      expect(html).toContain(t(locale, "insights.tokenUsage.provider"));
      expect(html).toContain(t(locale, "insights.tokenUsage.cacheRead"));
      expect(html).not.toContain(
        t(locale, "insights.tokenUsage.totalSummary", { tokens: 235, cost: "0.8750" }),
      );
      expect(html).toContain("<tfoot>");
      expect(html).toContain("$0.8750");
    });
  }

  test("zh-CN renders the empty copy", () => {
    const html = renderToStaticMarkup(createElement(TokenUsageTable, { locale: "zh_CN", usage: EMPTY }));
    expect(html).toContain(t("zh_CN", "insights.tokenUsage.empty"));
  });
});

describe("InsightsRecordsView KPI locales", () => {
  const SUMMARY: InsightsSummary = {
    window_days: 7,
    reviews_total: 3,
    findings_by_severity: [{ severity: "must-fix", count: 2 }],
    verdict_distribution: [],
    weekly_trend: [{ week_start: "2026-09-07", reviews: 3, findings: 2 }],
    daily_trend: [{ day_start: "2026-09-10", reviews: 3, findings: 2 }],
    findings_distribution: [],
  };

  for (const locale of ["en", "zh_CN"] as const) {
    test(`${locale} localizes the must-fix KPI label`, async () => {
      const html = renderToStaticMarkup(createElement(InsightsRecordsView, { locale, data: SUMMARY }));
      await withMarkup(html, (container) => {
        const labels = [...container.querySelectorAll('[data-slot="insights-kpi"]')].map(
          (cell) => cell.textContent ?? "",
        );
        expect(labels.some((label) => label.includes(t(locale, "insights.severityMustFix")))).toBe(true);
        if (locale === "zh_CN") {
          expect(labels.some((label) => label.includes("must-fix"))).toBe(false);
        }
      });
    });
  }
});

describe("AppInsightsTab repo filter scope (QC1-001)", () => {
  const SUMMARY = {
    window_days: 30,
    reviews_total: 0,
    findings_by_severity: [],
    verdict_distribution: [],
    weekly_trend: [],
    daily_trend: [],
    findings_distribution: [],
    repos: ["acme/web"],
  };

  async function mountTab(
    scope: ReadScope,
    search: AppDetailSearch,
    respond?: (url: string) => Response | Promise<Response>,
  ): Promise<{
    container: DomHTMLElement;
    calls: string[];
    rerender: (nextScope: ReadScope, nextSearch: AppDetailSearch) => Promise<void>;
    close: () => Promise<void>;
  }> {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws_two/apps/1");
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (respond) return respond(url);
      return url.includes("token-usage") ? json(USAGE) : json(SUMMARY);
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const render = async (nextScope: ReadScope, nextSearch: AppDetailSearch) => {
      await act(async () =>
        root.render(
          createElement(AppInsightsTab, {
            locale: "en",
            scope: nextScope,
            search: nextSearch,
            onSearch: () => {},
          }),
        ),
      );
      await act(async () => {});
    };
    await render(scope, search);
    return {
      container,
      calls,
      rerender: render,
      close: async () => {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      },
    };
  }

  test("target scope renders no repo Select and omits repo from both reads despite stale search state", async () => {
    const page = await mountTab(
      { kind: "target", targetId: "t-1" },
      { tab: "settings", window: "30", repo: "acme/web", pr: "", section: "usage" },
    );
    try {
      expect(page.calls).toEqual([
        "/dashboard/ws_two/api/targets/t-1/token-usage?window=30",
        "/dashboard/ws_two/api/targets/t-1/insights/summary?window=30&include=repos",
      ]);
      expect(
        page.container.querySelector(`[aria-label="${t("en", "insights.filterRepo")}"]`),
      ).toBeNull();
    } finally {
      await page.close();
    }
  });

  test("workspace scope keeps the repo Select and sends the repo filter", async () => {
    const page = await mountTab(
      { kind: "workspace" },
      { tab: "settings", window: "30", repo: "acme/web", pr: "", section: "usage" },
    );
    try {
      expect(page.calls).toEqual([
        "/dashboard/ws_two/api/insights/token-usage?window=30&repo=acme%2Fweb",
        "/dashboard/ws_two/api/insights/summary?window=30&include=repos&repo=acme%2Fweb",
      ]);
      expect(
        page.container.querySelector(`[aria-label="${t("en", "insights.filterRepo")}"]`),
      ).not.toBeNull();
    } finally {
      await page.close();
    }
  });

  test("a window switch keeps the settled content and chart height while the new window loads", async () => {
    const held = Promise.withResolvers<void>();
    const page = await mountTab(
      { kind: "target", targetId: "t-1" },
      { tab: "settings", window: "30", repo: "", pr: "", section: "usage" },
      (url) =>
        url.includes("window=7")
          ? held.promise.then(() => json(url.includes("token-usage") ? USAGE : SUMMARY))
          : json(url.includes("token-usage") ? USAGE : SUMMARY),
    );
    try {
      expect(page.container.querySelector('[data-slot="token-usage-kpis"]')).not.toBeNull();
      expect(page.container.querySelectorAll('svg[role="img"]')).toHaveLength(2);
      await page.rerender(
        { kind: "target", targetId: "t-1" },
        { tab: "settings", window: "7", repo: "", pr: "", section: "usage" },
      );
      // In flight: the usage section and both charts stay mounted; no skeleton
      // replaces settled content.
      expect(page.container.querySelector('[data-slot="token-usage-skeleton"]')).toBeNull();
      expect(page.container.querySelector('[data-slot="token-usage-kpis"]')).not.toBeNull();
      expect(page.container.querySelectorAll('svg[role="img"]')).toHaveLength(2);
      held.resolve();
      await page.rerender(
        { kind: "target", targetId: "t-1" },
        { tab: "settings", window: "7", repo: "", pr: "", section: "usage" },
      );
      expect(page.container.querySelectorAll('svg[role="img"]')).toHaveLength(2);
    } finally {
      await page.close();
    }
  });

  test("usage section renders only token KPIs, 2 CSV charts and model table, and default trends never fetches usage", async () => {
    const page = await mountTab(
      { kind: "workspace" },
      { tab: "settings", window: "30", repo: "", pr: "" },
    );
    try {
      expect(page.calls.some((url) => url.includes("token-usage"))).toBe(false);
      expect(page.container.querySelector('[data-slot="token-usage-kpis"]')).toBeNull();
      expect(page.container.textContent).toContain(t("en", "insights.emptyTitle"));

      await page.rerender(
        { kind: "workspace" },
        { tab: "settings", window: "30", repo: "", pr: "", section: "usage" },
      );
      expect(page.calls.some((url) => url.includes("token-usage"))).toBe(true);
      const kpis = page.container.querySelectorAll('[data-slot="token-usage-kpi"]');
      expect(kpis).toHaveLength(4);
      expect(page.container.querySelectorAll('[data-slot="chart-csv"]')).toHaveLength(2);
      expect(page.container.querySelector('[data-slot="insights-kpi-strip"]')).toBeNull();
      expect(page.container.querySelector('[data-slot="insights-quality"]')).toBeNull();
      expect(page.container.textContent).toContain("deepseek-v4-flash");
      expect(page.container.querySelectorAll("table").length).toBeGreaterThanOrEqual(1);
    } finally {
      await page.close();
    }
  });
});
