import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { installDom } from "./dom";
import { CHART_SLOTS, chartClasses, type ChartSlot } from "../../src/spa/components/charts/chartSlots";
import { formatDateLabel } from "../../src/spa/components/charts/dateLabel";
import type { StackedBucket, StackedSeries } from "../../src/spa/components/charts/StackedBarChart";
import type { TrendPoint } from "../../src/spa/components/charts/TrendChart";

// recharts 3 reads its SSR flag when the module is imported and renders an
// empty wrapper until a layout effect reports the chart size. Install the DOM
// first, then import the chart modules (and recharts through them).
const { win, cleanup } = installDom("http://localhost/");
afterAll(cleanup);

const { TrendChart } = await import("../../src/spa/components/charts/TrendChart");
const { StackedBarChart, stackedXAxisInterval } = await import(
  "../../src/spa/components/charts/StackedBarChart"
);

const CHARTS_CSS = readFileSync(
  join(import.meta.dir, "../../src/spa/components/charts/charts.css"),
  "utf8",
);

function resolveDeclared(classList: string, prop: string): string | undefined {
  for (const cls of classList.split(/\s+/).filter(Boolean)) {
    const rule = new RegExp(`\\.${cls}\\s*\\{([^}]*)\\}`).exec(CHARTS_CSS)?.[1];
    const value = rule === undefined ? null : new RegExp(`(?:^|;)\\s*${prop}:\\s*([^;]+)`).exec(rule)?.[1];
    if (value !== null && value !== undefined) return value.trim();
  }
  return undefined;
}

const swatchClasses = (html: string): string[] =>
  [...html.matchAll(/<span class="(chart-legend-swatch[^"]*)"/g)].map((m) => m[1]!);

const seriesClasses = (html: string): string[] =>
  [...html.matchAll(/<path [^>]*class="([^"]*)"/g)].map((m) => m[1]!);

async function mountDom(el: ReactElement): Promise<{
  container: HTMLElement;
  cleanup: () => Promise<void>;
}> {
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(el));
  return {
    container: container as unknown as HTMLElement,
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const mount = async (el: ReactElement): Promise<string> => {
  const { container, cleanup: unmount } = await mountDom(el);
  const html = container.innerHTML;
  await unmount();
  return html;
};

const trendChart = (
  points: TrendPoint[],
  overrides: { seriesLabels?: { reviews: string; findings: string }; ariaLabel?: string } = {},
) =>
  mount(
    createElement(TrendChart, {
      points,
      seriesLabels: overrides.seriesLabels ?? { reviews: "Reviews", findings: "Findings" },
      ariaLabel: overrides.ariaLabel ?? "Weekly trend",
    }),
  );

describe("formatDateLabel", () => {
  test("full ISO timestamps (Z and offsets) format the date portion as M/D without timezone shift", () => {
    expect(formatDateLabel("2026-12-22T00:00:00Z")).toBe("12/22");
    expect(formatDateLabel("2026-12-22T23:30:00-05:00")).toBe("12/22");
    expect(formatDateLabel("2026-01-05T00:30:00+08:00")).toBe("1/5");
  });

  test("date-only values keep M/D without leading zeros and unknown formats fall back raw", () => {
    expect(formatDateLabel("2026-12-22")).toBe("12/22");
    expect(formatDateLabel("2026-01-05")).toBe("1/5");
    expect(formatDateLabel("W1")).toBe("W1");
    expect(formatDateLabel("not-a-date")).toBe("not-a-date");
  });
});

describe("TrendChart render (recharts face)", () => {
  const weeks: TrendPoint[] = [
    { week: "2026-08-17", reviews: 1, findings: 2 },
    { week: "2026-08-24", reviews: 3, findings: 4 },
  ];

  test("renders an svg role=img with the aria-label, the dual-series legend, and swatches matching line strokes", async () => {
    const html = await trendChart(weeks);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Weekly trend"');
    expect(html).toContain('data-chart="trend"');
    expect(html).toContain("<title>Weekly trend</title>");
    const reviews = html.indexOf(">Reviews</span>");
    const findings = html.indexOf(">Findings</span>");
    const swatches = swatchClasses(html);
    expect(swatches).toHaveLength(2);
    const firstSwatch = html.indexOf(swatches[0]!);
    const secondSwatch = html.indexOf(swatches[1]!);
    expect(firstSwatch).toBeGreaterThanOrEqual(0);
    expect(firstSwatch).toBeLessThan(reviews);
    expect(reviews).toBeLessThan(secondSwatch);
    expect(secondSwatch).toBeLessThan(findings);
    expect(resolveDeclared(swatches[0]!, "background-color")).toBe("var(--chart-5)");
    expect(resolveDeclared(swatches[1]!, "background-color")).toBe("var(--chart-1)");
    const strokeClasses = [...html.matchAll(/<g class="recharts-layer recharts-line (chart-stroke-[0-9]+)"/g)].map(
      (match) => match[1]!,
    );
    expect(strokeClasses).toEqual(["chart-stroke-5", "chart-stroke-1"]);
    const strokes = new Set(strokeClasses.map((classes) => resolveDeclared(classes, "stroke")));
    expect(strokes).toEqual(new Set(["var(--chart-5)", "var(--chart-1)"]));
    for (const [swatch, slot] of [[swatches[0]!, 5], [swatches[1]!, 1]] as const) {
      expect(resolveDeclared(swatch, "background-color")).toBe(
        resolveDeclared(chartClasses(slot).fill, "fill"),
      );
    }
  });

  test("each series renders one line curve with its token stroke class and no bars", async () => {
    const html = await trendChart(weeks);
    expect(html).not.toContain("recharts-rectangle");
    expect(html.split('class="recharts-curve recharts-line-curve"').length - 1).toBe(2);
  });

  test("line curves track the value scale (proportion face, F-01 class)", async () => {
    const html = await trendChart(weeks);
    const curves = [...html.matchAll(/<path name="(Reviews|Findings)" class="recharts-curve recharts-line-curve"[^>]*d="([^"]+)"/g)];
    expect(curves.map((match) => match[1])).toEqual(["Reviews", "Findings"]);
    expect(new Set(curves.map((match) => match[2])).size).toBe(2);
    for (const match of curves) expect(match[2]).toContain("L");
  });

  test("date labels are the pinned M/D format in every locale (2026-09-16 user-feedback pin)", async () => {
    const html = await trendChart(weeks);
    expect(html).toContain("8/17");
    expect(html).not.toContain("月");
  });

  test("full ISO timestamp buckets render short M/D ticks rather than raw ISO strings", async () => {
    const isoWeeks: TrendPoint[] = [
      { week: "2026-12-22T00:00:00Z", reviews: 2, findings: 1 },
      { week: "2026-12-23T00:00:00+00:00", reviews: 3, findings: 2 },
    ];
    const html = await trendChart(isoWeeks);
    expect(html).toContain("12/22");
    expect(html).toContain("12/23");
    expect(html).not.toContain("2026-12-22T00:00:00Z");
  });

  test("more than 8 weeks thins to every-other-week date labels", async () => {
    const mondays = ["06-29", "07-06", "07-13", "07-20", "07-27", "08-03", "08-10", "08-17", "08-24", "08-31"];
    const dense: TrendPoint[] = mondays.map((week) => ({ week: `2026-${week}`, reviews: 1, findings: 1 }));
    const html = await trendChart(dense);
    expect(html).toContain("6/29");
    expect(html).toContain("7/13");
    expect(html).toContain("8/24");
    expect(html).not.toContain("7/6");
    expect(html).not.toContain("8/31");
  });

  test("all-zero series stay a coherent chart: zero tick, no geometry, legend intact (AC2)", async () => {
    const html = await trendChart([{ week: "2026-08-17", reviews: 0, findings: 0 }]);
    expect(html).toContain(">0</tspan>");
    expect(html).not.toContain("<path");
    expect(html).toContain("Reviews");
    expect(html).toContain("Findings");
  });

  test("a single week renders both series dots (no division blowups)", async () => {
    const html = await trendChart([{ week: "2026-08-17", reviews: 2, findings: 1 }]);
    expect(html.split("<circle").length - 1).toBe(2);
    expect(html).toContain("8/17");
  });

  test("empty input renders null — the page owns the readable empty state", async () => {
    expect(await trendChart([])).toBe("");
  });
});

describe("StackedBarChart render (stacked face)", () => {
  const severityBuckets: StackedBucket[] = [
    {
      bucket_start: "2026-08-17",
      granularity: "day",
      values: { "must-fix": 7, "should-fix": 5, "may-fix": 4, nit: 3 },
    },
  ];
  const severitySeries: StackedSeries[] = [
    { key: "must-fix", label: "must-fix", slot: 4 },
    { key: "should-fix", label: "should-fix", slot: 3 },
    { key: "may-fix", label: "may-fix", slot: 6 },
    { key: "nit", label: "nit", slot: 5 },
  ];

  const stackedChart = (
    buckets: StackedBucket[],
    series: StackedSeries[],
    overrides: { ariaLabel?: string } = {},
  ) =>
    mount(
      createElement(StackedBarChart, {
        buckets,
        series,
        ariaLabel: overrides.ariaLabel ?? "Findings by severity",
      }),
    );

  const segment = (html: string, slot: ChartSlot): { y: number; height: number } => {
    const fill = chartClasses(slot).fill;
    const tag = new RegExp(`<path [^>]*class="recharts-rectangle ${fill}"[^>]*>`).exec(html)?.[0];
    const y = tag ? /\by="([0-9.]+)"/.exec(tag) : null;
    const height = tag ? /\bheight="([0-9.]+)"/.exec(tag) : null;
    if (!tag || !y || !height) throw new Error(`stacked segment not found: slot ${slot}`);
    return { y: Number(y[1]), height: Number(height[1]) };
  };

  test("renders role=img with the aria-label, the svg <title> mirror, and the legend row in series order", async () => {
    const html = await stackedChart(severityBuckets, severitySeries);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Findings by severity"');
    expect(html).toContain("<title>Findings by severity</title>");
    const swatches = swatchClasses(html);
    const labels = ["must-fix", "should-fix", "may-fix", "nit"];
    expect(swatches).toHaveLength(labels.length);
    let cursor = -1;
    for (const [index, label] of labels.entries()) {
      const swatchAt = html.indexOf(swatches[index]!, cursor + 1);
      const labelAt = html.indexOf(`>${label}</span>`, cursor + 1);
      expect(swatchAt, label).toBeGreaterThan(cursor);
      expect(swatchAt, label).toBeLessThan(labelAt);
      cursor = labelAt;
      expect(resolveDeclared(swatches[index]!, "background-color"), label).toBe(
        `var(--chart-${severitySeries[index]!.slot})`,
      );
    }
  });

  test("stacked segments carry the series fill faces and the tooltip series names", async () => {
    const html = await stackedChart(severityBuckets, severitySeries);
    const resolved = new Set(seriesClasses(html).map((classes) => resolveDeclared(classes, "fill")));
    expect(resolved).toEqual(new Set(severitySeries.map((series) => `var(--chart-${series.slot})`)));
    expect(html).toContain('name="must-fix"');
    expect(html).toContain('name="should-fix"');
    expect(html).toContain('name="may-fix"');
    expect(html).toContain('name="nit"');
  });

  test("stackId stacking face: segments pile bottom-up in series order, heights track the values", async () => {
    const html = await stackedChart(severityBuckets, severitySeries);
    const must = segment(html, 4);
    const should = segment(html, 3);
    const may = segment(html, 6);
    const nit = segment(html, 5);
    expect(must.y + must.height).toBeCloseTo(146);
    expect(should.y + should.height).toBeCloseTo(must.y);
    expect(may.y + may.height).toBeCloseTo(should.y);
    expect(nit.y + nit.height).toBeCloseTo(may.y);
    expect(must.height / nit.height).toBeCloseTo(7 / 3);
    expect(should.height / nit.height).toBeCloseTo(5 / 3);
    expect(may.height / nit.height).toBeCloseTo(4 / 3);
  });

  test("zero-count buckets stay on the axis (time continuity) without geometry", async () => {
    const buckets: StackedBucket[] = [
      {
        bucket_start: "2026-08-17",
        granularity: "day",
        values: { "must-fix": 0, "should-fix": 0, "may-fix": 0, nit: 0 },
      },
      {
        bucket_start: "2026-08-18",
        granularity: "day",
        values: { "must-fix": 2, "should-fix": 1, "may-fix": 1, nit: 1 },
      },
    ];
    const html = await stackedChart(buckets, severitySeries);
    expect(html).toContain(">8/17</tspan>");
    expect(html).toContain(">8/18</tspan>");
    expect(html.split("<path").length - 1).toBe(4);
  });

  test("day and week buckets share one axis face; the pinned M/D label holds for both", async () => {
    const weekBuckets: StackedBucket[] = [
      {
        bucket_start: "2026-08-17",
        granularity: "week",
        values: { "must-fix": 1, "should-fix": 0, "may-fix": 0, nit: 0 },
      },
    ];
    expect(await stackedChart(weekBuckets, severitySeries)).toContain("8/17");
    expect(await stackedChart(weekBuckets, severitySeries)).not.toContain("月");
  });

  test("more than 8 buckets thin to every-other date labels; 8 or fewer keep every label", async () => {
    const days = ["08-10", "08-11", "08-12", "08-13", "08-14", "08-15", "08-16", "08-17", "08-18", "08-19"];
    const bucket = (bucket_start: string): StackedBucket => ({
      bucket_start,
      granularity: "day",
      values: { "must-fix": 1, "should-fix": 0, "may-fix": 0, nit: 0 },
    });
    const dense = await stackedChart(days.map((day) => bucket(`2026-${day}`)), severitySeries);
    expect(dense).toContain("8/10");
    expect(dense).toContain("8/18");
    expect(dense).not.toContain("8/11");
    expect(dense).not.toContain("8/19");
    const full = await stackedChart(days.slice(0, 8).map((day) => bucket(`2026-${day}`)), severitySeries);
    expect(full).toContain("8/10");
    expect(full).toContain("8/11");
    expect(full).toContain("8/13");
    expect(full).toContain("8/17");
  });

  test("a populated 31-point series keeps the first date and thins by measured width (QC3-02)", async () => {
    const bucket = (day: number): StackedBucket => ({
      bucket_start: `2026-08-${String(day).padStart(2, "0")}`,
      granularity: "day",
      values: { "must-fix": 1, "should-fix": 0, "may-fix": 0, nit: 0 },
    });
    const days = Array.from({ length: 31 }, (_, i) => bucket(i + 1));
    const html = await stackedChart(days, severitySeries);
    // Default measured width: the wide every-other face holds and index 0 stays.
    expect(html).toContain(">8/1</tspan>");
    expect(html).toContain(">8/3</tspan>");
    expect(html).not.toContain(">8/2</tspan>");

    const visible = (interval: number) => Math.ceil(31 / (interval + 1));
    const narrow = stackedXAxisInterval(31, 320, 64, 8);
    const wide = stackedXAxisInterval(31, 560, 28, 8);
    // Narrow measured width: fewer visible labels, each inside its slot.
    expect(visible(narrow)).toBeLessThan(visible(wide));
    expect(visible(narrow) * 32).toBeLessThanOrEqual(320 - 64 - 8);
    // The wide default face keeps the pre-fix cadence exactly.
    expect(wide).toBe(1);
    expect(stackedXAxisInterval(10, 560, 28, 8)).toBe(1);
    expect(stackedXAxisInterval(8, 560, 28, 8)).toBe(0);
  });

  test("8 points thin at a 320 px width with a 64 px axis — interval 0 only when every label fits", () => {
    // The 7-day window's 8 buckets at the token card's narrow face: 8 × 32 px
    // does not fit the 248 px plot, so the cadence must thin (QC fix round 2).
    const narrow = stackedXAxisInterval(8, 320, 64, 8);
    expect(narrow).toBeGreaterThan(0);
    expect(Math.ceil(8 / (narrow + 1)) * 32).toBeLessThanOrEqual(320 - 64 - 8);
    // Wide default face: 8 labels still all show.
    expect(stackedXAxisInterval(8, 560, 28, 8)).toBe(0);
    // Narrow width with the small default axis is roomier but still honest.
    expect(stackedXAxisInterval(8, 560, 64, 8)).toBe(0);
  });

  test("a hostile series label renders as inert text on every label surface (legend + tooltip name)", async () => {
    const hostileSeries: StackedSeries[] = [
      { key: "<img src=x>", label: "<img src=x>", slot: 5 },
      { key: "<script>alert(1)</script>", label: "<script>alert(1)</script>", slot: 1 },
    ];
    const hostileBuckets: StackedBucket[] = [
      {
        bucket_start: "2026-08-17",
        granularity: "day",
        values: { "<img src=x>": 2, "<script>alert(1)</script>": 5 },
      },
    ];
    const { container, cleanup: unmount } = await mountDom(
      createElement(StackedBarChart, {
        buckets: hostileBuckets,
        series: hostileSeries,
        ariaLabel: "Hostile labels",
      }),
    );
    try {
      expect(container.querySelectorAll("script, img")).toHaveLength(0);
      expect(container.textContent).toContain("<img src=x>");
      expect(container.textContent).toContain("<script>alert(1)</script>");
      const names = [...container.querySelectorAll("path")].map((path) => path.getAttribute("name"));
      expect(names).toContain("<img src=x>");
    } finally {
      await unmount();
    }
  });

  test("a hostile bucket_start renders as escaped tick text — the non-ISO fallback stays a React text node", async () => {
    const html = await stackedChart(
      [
        {
          bucket_start: "<script>alert(1)</script>",
          granularity: "day",
          values: { "must-fix": 2, "should-fix": 0, "may-fix": 0, nit: 0 },
        },
      ],
      severitySeries,
    );
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script");
  });

  test("the tooltip is token-styled: contentStyle/labelStyle ride the chart face", async () => {
    const html = await stackedChart(severityBuckets, severitySeries);
    expect(html).toContain("recharts-default-tooltip");
    const tooltip = html.slice(html.indexOf("recharts-default-tooltip"));
    expect(tooltip).toContain("background-color: var(--surface-card)");
    expect(tooltip).toContain("border-color: var(--border-default)");
    expect(tooltip).toContain("border-radius: 6px");
    expect(tooltip).toContain("color: var(--text-primary)");
    expect(tooltip).toContain("font-weight: 500");
  });

  test("empty buckets or empty series render null — the page owns the readable empty state", async () => {
    expect(await stackedChart([], severitySeries)).toBe("");
    expect(await stackedChart(severityBuckets, [])).toBe("");
  });
});

describe("StackedBarChart generic values + value formatting", () => {
  const tokenSeries: StackedSeries[] = [
    { key: "input", label: "Input", slot: 1 },
    { key: "cache_read", label: "Cache read", slot: 2 },
    { key: "cache_write", label: "Cache write", slot: 5 },
    { key: "output", label: "Output", slot: 3 },
  ];
  const tokenBuckets: StackedBucket[] = [
    {
      bucket_start: "2026-08-17",
      granularity: "day",
      values: { input: 150, cache_read: 10, cache_write: 5, output: 60 },
    },
  ];

  test("arbitrary numeric series keys render in series order with their slot fill faces", async () => {
    const html = await mount(
      createElement(StackedBarChart, { buckets: tokenBuckets, series: tokenSeries, ariaLabel: "Tokens" }),
    );
    const resolved = new Set(seriesClasses(html).map((classes) => resolveDeclared(classes, "fill")));
    expect(resolved).toEqual(new Set(tokenSeries.map((series) => `var(--chart-${series.slot})`)));
    let cursor = -1;
    for (const label of ["Input", "Cache read", "Cache write", "Output"]) {
      const at = html.indexOf(`>${label}</span>`, cursor + 1);
      expect(at, label).toBeGreaterThan(cursor);
      cursor = at;
    }
  });

  test("formatValue formats the value axis with USD decimals", async () => {
    const html = await mount(
      createElement(StackedBarChart, {
        buckets: [{ bucket_start: "2026-08-17", granularity: "day", values: { cost: 0.75 } }],
        series: [{ key: "cost", label: "Cost", slot: 4 }],
        ariaLabel: "Estimated cost",
        formatValue: (value: number) => `$${value.toFixed(2)}`,
      }),
    );
    expect(html).toContain("$0.00");
  });

  /** Plot area left offset = YAxis layout width when outer margin.left is 0 (no solid axis line is drawn). */
  const yAxisWidth = (html: string): number => {
    const match = /<clipPath[^>]*>\s*<rect x="(\d+)"/.exec(html);
    if (!match) throw new Error("Plot clipPath rect not found");
    return Number(match[1]);
  };

  test("axisWidth lays out the YAxis at the requested width; the default stays 28px", async () => {
    const buckets: StackedBucket[] = [
      { bucket_start: "2026-08-17", granularity: "day", values: { cost: 0.75 } },
    ];
    const wide = await mount(
      createElement(StackedBarChart, {
        buckets,
        series: [{ key: "cost", label: "Cost", slot: 4 }],
        ariaLabel: "Estimated cost",
        formatValue: (value: number) => `$${value.toFixed(4)}`,
        axisWidth: 64,
      }),
    );
    expect(yAxisWidth(wide)).toBe(64);
    // Full 4-decimal ticks fit the reserved width.
    expect(wide).toContain("$0.0000");
    const fallback = await mount(
      createElement(StackedBarChart, {
        buckets,
        series: [{ key: "cost", label: "Cost", slot: 4 }],
        ariaLabel: "Estimated cost",
      }),
    );
    expect(yAxisWidth(fallback)).toBe(28);
  });

  test("without formatValue the axis keeps the plain integer face", async () => {
    const html = await mount(
      createElement(StackedBarChart, { buckets: tokenBuckets, series: tokenSeries, ariaLabel: "Tokens" }),
    );
    expect(html).not.toContain("$");
  });

  test("p1 chrome: no solid Y-axis line, faint token ticks, bottom wrapping legend after svg, formatTick decoupled", async () => {
    const html = await mount(
      createElement(StackedBarChart, {
        buckets: tokenBuckets,
        series: tokenSeries,
        ariaLabel: "Tokens",
        formatTick: (value: number) => `${Math.round(value / 1000)}K`,
        formatValue: (value: number) => value.toLocaleString("en-US"),
      }),
    );
    expect(html).not.toMatch(/recharts-yAxis[^>]*>\s*<line/);
    expect(CHARTS_CSS).toContain("fill: var(--text-faint) !important");
    expect(html).toContain("0K");
    const svgEnd = html.indexOf("</svg>");
    const legendAt = html.indexOf("chart-legend");
    expect(svgEnd).toBeGreaterThan(0);
    expect(legendAt).toBeGreaterThan(svgEnd);
  });

  test("stacked bars round only the top segment while lower segments stay square", async () => {
    const html = await mount(
      createElement(StackedBarChart, {
        buckets: [
          {
            bucket_start: "2026-08-17",
            granularity: "day",
            values: { a: 40, b: 60 },
          },
        ],
        series: [
          { key: "a", label: "A", slot: 4 },
          { key: "b", label: "B", slot: 3 },
        ],
        ariaLabel: "Stack",
      }),
    );
    const lower = new RegExp(`<path [^>]*class="recharts-rectangle ${chartClasses(4).fill}"[^>]*>`).exec(html)?.[0] ?? "";
    const top = new RegExp(`<path [^>]*class="recharts-rectangle ${chartClasses(3).fill}"[^>]*>`).exec(html)?.[0] ?? "";
    expect(lower).not.toBe("");
    expect(top).not.toBe("");
    expect(lower).not.toMatch(/A 4,4/);
    expect(top).toMatch(/A 4,4/);
  });
});

describe("chart sources keep the no-raw-hex token discipline (global constraint)", () => {
  test("zero raw hex in the charts module — colors ride var(--token) only", () => {
    for (const file of ["StackedBarChart.tsx", "TrendChart.tsx", "charts.css"]) {
      const source = readFileSync(join(import.meta.dir, `../../src/spa/components/charts/${file}`), "utf8");
      expect(source, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
  });
});

describe("the closed chart vocabulary shares one fill token per slot (D14)", () => {
  test("every slot's fill and legend swatch both read --chart-{n}", () => {
    for (const slot of CHART_SLOTS) {
      const { fill, swatch, stroke } = chartClasses(slot);
      expect(resolveDeclared(fill, "fill"), fill).toBe(`var(--chart-${slot})`);
      expect(resolveDeclared(swatch, "background-color"), swatch).toBe(`var(--chart-${slot})`);
      expect(resolveDeclared(stroke, "stroke"), stroke).toBe(`var(--chart-${slot})`);
      expect(resolveDeclared(swatch, "background-color")).toBe(resolveDeclared(fill, "fill"));
    }
    expect(CHARTS_CSS).toContain("font-variant-numeric: tabular-nums");
    expect(CHARTS_CSS).toContain("font-weight: 500");
  });

  test("the stylesheet answers exactly the six slots — no seventh family", () => {
    const declared = [...CHARTS_CSS.matchAll(/\.chart-(?:fill|swatch)-[a-z0-9-]+/g)].map((m) => m[0]);
    const expected = CHART_SLOTS.flatMap((slot) => {
      const { fill, swatch } = chartClasses(slot);
      return [`.${fill}`, `.${swatch}`];
    });
    expect(declared.sort()).toEqual(expected.sort());
  });

  test("a series value outside the six slots does not typecheck", () => {
    const inRange: StackedSeries = { key: "k", label: "k", slot: 6 };
    // note: 7 is outside chart-1..6: a chart cannot name a face
    // @ts-expect-error
    // note: the stylesheet does not answer.
    const outOfRange: StackedSeries = { key: "k", label: "k", slot: 7 };
    // @ts-expect-error
    // note: the slot union has no zero.
    const zero: ChartSlot = 0;
    // note: The teeth are the two `@ts-expect-error` lines above (a value outside
    // the union is a compile error); the runtime asserts the same facts as
    // numbers, so a widened slot type shows up here too.
    expect(inRange.slot).toBe(6);
    expect([outOfRange.slot as number, zero as number]).toEqual([7, 0]);
    expect(CHART_SLOTS).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
