import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { t, type Locale } from "../../src/i18n";
import {
  parseInsights,
  parseInsightsCalibration,
  parseRecordPage,
  type AppDetailSearch,
  type InsightsSummary,
} from "../../src/spa/pages/data";
import { AppInsightsTab, CalibrationSummary, QualityMetricsSection } from "../../src/spa/pages/AppInsightsTab";
import { PullRequestDetailView } from "../../src/spa/pages/PullRequestDetail";
import type { QualityMetrics } from "../../src/spa/pages/insights-quality-data";
import { installDom, withMarkup } from "./dom";
import { page, recordsOf, scene } from "./pull-request-fixtures";

const SUMMARY: InsightsSummary = {
  window_days: 30,
  reviews_total: 14,
  findings_by_severity: [{ severity: "must-fix", count: 3 }],
  verdict_distribution: [{ verdict: "approve", count: 12 }],
  weekly_trend: [],
  daily_trend: [{ day_start: "2026-12-01", reviews: 14, findings: 3 }],
  findings_distribution: [
    {
      bucket_start: "2026-12-01",
      granularity: "day",
      by_severity: { "must-fix": 3 },
    },
  ],
  repos: ["acme/web"],
};

const WIRE_CALIBRATION = {
  reviews_total: 14,
  scored_reviews: 12,
  legacy_v1_reviews: 2,
  confidence_reviews: 12,
  confidence_missing: 0,
  confidence_unrecognized: 2,
  confidence_high: 6,
  confidence_medium: 4,
  confidence_low: 2,
  avg_score_pct: 86,
  avg_confidence_pct: 84,
  high_confidence_share: 0.75,
  by_calibration_status: { beta: 3, calibrated: 9, legacy_unversioned: 2 },
  dimensions: {
    correctness: { applicable_count: 12, avg_score: 88 },
    security_contracts: { applicable_count: 0, avg_score: null },
    spec_alignment: { applicable_count: 10, avg_score: 0 },
    verification_hygiene: { applicable_count: 11, avg_score: 76 },
  },
  trend: [],
};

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
  unverifiable_by_reason: { timeout: 2 },
  top_categories: [{ category: "correctness", count: 4 }],
  hotspot_files: [{ file_path: "src/a.ts", total: 5, addressed: 3, open: 2 }],
  total_credit_micros: 15_000_000,
  cost_per_addressed_finding_micros: 2_500_000,
  by_bot: [],
  feedback_summary: {
    total_feedback: 12,
    helpful_count: 6,
    false_positive_count: 4,
    intentional_count: 1,
    noisy_style_count: 1,
    precision_rate: 0.6,
    top_false_positive_categories: [{ category: "correctness", count: 4 }],
  },
};

function renderPrReviews(wireItems: Array<Record<string, unknown>>, locale: Locale = "en"): string {
  const parsed = parseRecordPage("reviews", { items: wireItems, total: wireItems.length, limit: 50 });
  if (parsed === null) throw new Error("reviews page failed to parse");
  const built = scene(
    { findings: page([]), failures: page([]), reviews: page(parsed.items, parsed.total) },
    {},
    { verdict: "ship it", reviewed_at: "2026-11-01 09:00:00" },
  );
  return renderToStaticMarkup(
    createElement(PullRequestDetailView, {
      locale,
      detail: built.detail,
      records: recordsOf(built.pages),
      onEnsureSection: () => {},
      onLoadPage: () => {},
    }),
  );
}

async function mountAppInsightsWithSummary(
  summaryBody: Record<string, unknown>,
  locale: Locale = "en",
  section: "trends" | "quality" = "quality",
): Promise<{ text: () => string; html: () => string; close: () => Promise<void> }> {
  const { win, cleanup } = installDom("http://localhost/dashboard/ws_one/apps/1");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(summaryBody), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const search: AppDetailSearch = { tab: "settings", window: "30", repo: "", pr: "", section };
  await act(async () => {
    root.render(
      createElement(AppInsightsTab, {
        locale,
        scope: { kind: "target", targetId: "t-1" },
        search,
        onSearch: () => {},
      }),
    );
  });
  await act(async () => {});
  return {
    text: () => container.textContent ?? "",
    html: () => container.innerHTML,
    close: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

describe("AC-6 Scoring V2 live UI finishing", () => {
  test("paged reviews parser preserves 0 score/confidence and drops malformed values without faking fields", () => {
    const base = {
      verdict: "ship it",
      model: "m",
      provider: "p",
      reviewed_at: "2026-11-01 09:00:00",
      head_sha: "aaa111b",
      round: 1,
      duration_ms: 1000,
      severity_counts: "{}",
    };
    const parsed = parseRecordPage("reviews", {
      items: [
        { ...base, score: 0, confidence_pct: 0 },
        { ...base, head_sha: "bbb222c", score: 86 },
        { ...base, head_sha: "ccc333d", confidence_pct: 0 },
        { ...base, head_sha: "ddd444d", score: -1, confidence_pct: 120 },
        { ...base, head_sha: "eee555e", score: "91", confidence_pct: Number.NaN },
        { ...base, head_sha: "fff666f" },
      ],
      total: 6,
    });
    expect(parsed?.items).toHaveLength(6);
    expect(parsed?.items[0]).toMatchObject({ score: 0, confidence_pct: 0 });
    expect(parsed?.items[1]?.score).toBe(86);
    expect("confidence_pct" in (parsed?.items[1] ?? {})).toBe(false);
    expect(parsed?.items[2]?.confidence_pct).toBe(0);
    expect("score" in (parsed?.items[2] ?? {})).toBe(false);
    expect("score" in (parsed?.items[3] ?? {})).toBe(false);
    expect("confidence_pct" in (parsed?.items[3] ?? {})).toBe(false);
    expect("score" in (parsed?.items[4] ?? {})).toBe(false);
    expect("score" in (parsed?.items[5] ?? {})).toBe(false);
  });

  test("PR detail reviews rows render only the single review-score badge and never review-confidence", async () => {
    const base = {
      verdict: "ship it",
      model: "m",
      provider: "p",
      reviewed_at: "2026-11-01 09:00:00",
      head_sha: "aaa111b",
      round: 1,
      duration_ms: 1000,
      severity_counts: JSON.stringify({}),
    };
    const html = renderPrReviews([
      { ...base, score: 0, confidence_pct: 0 },
      { ...base, head_sha: "bbb222c", score: 85, confidence_pct: null },
      { ...base, head_sha: "ccc333d", score: 65, confidence_pct: 72 },
      { ...base, head_sha: "ddd444d" },
    ]);
    await withMarkup(html, (container) => {
      const rows = [...container.querySelectorAll("li")].filter(
        (li) => li.querySelector('[data-slot="review-head"]') !== null,
      );
      expect(rows).toHaveLength(4);

      const r0Score = rows[0]?.querySelector('[data-slot="review-score"]');
      expect(r0Score?.textContent).toBe("0");
      expect(r0Score?.getAttribute("data-tone")).toBe("danger");
      expect(container.querySelector('[data-slot="review-confidence"]')).toBeNull();

      expect(rows[1]?.querySelector('[data-slot="review-score"]')?.textContent).toBe("85");
      expect(rows[1]?.querySelector('[data-slot="review-score"]')?.getAttribute("data-tone")).toBe("success");

      expect(rows[2]?.querySelector('[data-slot="review-score"]')?.getAttribute("data-tone")).toBe("warn");
      expect(container.textContent).not.toContain("72%");

      expect(rows[3]?.querySelector('[data-slot="review-scores"]')).toBeNull();
      expect(rows[3]?.querySelector('[data-slot="review-score"]')).toBeNull();
      expect(rows[3]?.querySelector('[data-slot="review-confidence"]')).toBeNull();
    });
  });

  test("parseInsightsCalibration parses status counts and dimensions defensively, preserving 0 and rejecting bad shapes", () => {
    const parsed = parseInsights({ ...SUMMARY, calibration: WIRE_CALIBRATION });
    expect(parsed?.calibration).toMatchObject({
      avg_score_pct: 86,
      avg_confidence_pct: 84,
      high_confidence_share: 0.75,
      by_calibration_status: { beta: 3, calibrated: 9, legacy_unversioned: 2 },
      dimensions: {
        correctness: { applicable_count: 12, avg_score: 88 },
        security_contracts: { applicable_count: 0, avg_score: null },
        spec_alignment: { applicable_count: 10, avg_score: 0 },
        verification_hygiene: { applicable_count: 11, avg_score: 76 },
      },
    });

    const zero = parseInsightsCalibration({ avg_score_pct: 0, avg_confidence_pct: 0, high_confidence_share: 0 });
    expect(zero?.avg_score_pct).toBe(0);
    expect(zero?.avg_confidence_pct).toBe(0);
    expect(zero?.high_confidence_share).toBe(0);

    const degraded = parseInsightsCalibration({
      avg_score_pct: 70,
      by_calibration_status: { beta: "3", calibrated: -1, legacy_unversioned: 0 },
      dimensions: {
        correctness: { applicable_count: -2, avg_score: 90 },
        security_contracts: { applicable_count: 4, avg_score: 101 },
        spec_alignment: "bad",
      },
    });
    expect(degraded?.by_calibration_status).toBeUndefined();
    expect(degraded?.dimensions).toBeUndefined();

    const partial = parseInsightsCalibration({
      avg_score_pct: 70,
      dimensions: {
        correctness: { applicable_count: 0, avg_score: null },
        security_contracts: { applicable_count: -1, avg_score: 50 },
        spec_alignment: { applicable_count: 3 },
        verification_hygiene: { applicable_count: 2, avg_score: 0 },
      },
    });
    expect(partial?.dimensions).toEqual({
      correctness: { applicable_count: 0, avg_score: null },
      verification_hygiene: { applicable_count: 2, avg_score: 0 },
    });
    expect(parseInsightsCalibration({ avg_score_pct: 50, dimensions: {} })?.dimensions).toBeUndefined();
    expect(parseInsightsCalibration({ dimensions: {} })).toBeUndefined();
    expect(parseInsights({ ...SUMMARY, calibration: { avg_score_pct: "86" } })?.calibration).toBeUndefined();
  });

  test("partial valid dimensions render only present entries, never N/A for omitted invalid ones", async () => {
    const parsed = parseInsightsCalibration({
      avg_score_pct: 70,
      dimensions: {
        correctness: { applicable_count: 4, avg_score: 0 },
        security_contracts: { applicable_count: "4", avg_score: 50 },
      },
    });
    expect(parsed?.dimensions).toEqual({ correctness: { applicable_count: 4, avg_score: 0 } });
    const html = renderToStaticMarkup(
      createElement(CalibrationSummary, { locale: "en", calibration: parsed! }),
    );
    await withMarkup(html, (container) => {
      const rendered = [...container.querySelectorAll('[data-slot="calibration-dimension"]')].map(
        (el) => el.getAttribute("data-dimension"),
      );
      expect(rendered).toEqual(["correctness"]);
      expect(container.querySelector('[data-dimension="security_contracts"]')).toBeNull();
      expect(container.textContent).not.toContain("N/A");
    });
  });

  test("null headline averages with valid status/dimensions keep calibration and render Beta/Calibrated and all-N/A dims", async () => {
    const zeroAverages = {
      ...WIRE_CALIBRATION,
      scored_reviews: 0,
      avg_score_pct: null,
      avg_confidence_pct: null,
      high_confidence_share: null,
      by_calibration_status: { beta: 2, calibrated: 3, legacy_unversioned: 5 },
      dimensions: {
        correctness: { applicable_count: 0, avg_score: null },
        security_contracts: { applicable_count: 0, avg_score: null },
        spec_alignment: { applicable_count: 0, avg_score: null },
        verification_hygiene: { applicable_count: 0, avg_score: null },
      },
    };
    const parsed = parseInsightsCalibration(zeroAverages);
    expect(parsed?.by_calibration_status).toEqual({ beta: 2, calibrated: 3, legacy_unversioned: 5 });
    expect(
      parseInsightsCalibration({
        avg_score_pct: null,
        avg_confidence_pct: null,
        high_confidence_share: null,
        by_calibration_status: { beta: -1, calibrated: 0, legacy_unversioned: 0 },
        dimensions: {},
      }),
    ).toBeUndefined();

    const mounted = await mountAppInsightsWithSummary({ ...SUMMARY, calibration: zeroAverages }, "en");
    try {
      await withMarkup(mounted.html(), (container) => {
        const section = container.querySelector('[data-slot="insights-calibration"]');
        expect(section).not.toBeNull();
        expect(section?.querySelectorAll('[data-slot="insights-calibration-kpi"]')).toHaveLength(0);
        expect(section?.querySelector('[data-status="beta"]')?.textContent).toBe("Beta · 2");
        expect(section?.querySelector('[data-status="calibrated"]')?.textContent).toBe("Calibrated · 3");
        const dims = [...section!.querySelectorAll('[data-slot="calibration-dimension-value"]')].map(
          (el) => el.textContent,
        );
        expect(dims).toEqual(["N/A", "N/A", "N/A", "N/A"]);
      });
    } finally {
      await mounted.close();
    }
  });

  test("AppInsightsTab renders Calibration summary on Tab 2 bottom only when data.calibration is present, collapsed by default", async () => {
    const without = await mountAppInsightsWithSummary(SUMMARY, "en");
    expect(without.html()).not.toContain('data-slot="insights-calibration"');
    expect(without.text()).not.toContain("Avg delivery score");
    await without.close();

    const onTrends = await mountAppInsightsWithSummary(
      { ...SUMMARY, calibration: WIRE_CALIBRATION },
      "en",
      "trends",
    );
    expect(onTrends.html()).not.toContain('data-slot="insights-calibration"');
    await onTrends.close();

    const withCalibration = await mountAppInsightsWithSummary(
      { ...SUMMARY, calibration: WIRE_CALIBRATION },
      "en",
      "quality",
    );
    try {
      const html = withCalibration.html();
      expect(html).toContain('data-slot="insights-calibration"');
      const text = withCalibration.text();
      expect(text).toContain("Avg delivery score");
      expect(text).toContain("86");
      expect(text).toContain("Avg confidence");
      expect(text).toContain("84%");
      expect(text).toContain("High-conf share");
      expect(text).toContain("75%");
      expect(text).toContain("Beta · 3");
      expect(text).toContain("Calibrated · 9");
      expect(text).toContain(t("en", "pullRequests.dimensionCorrectness"));
      expect(text).toContain(t("en", "pullRequests.dimensionSecurityContracts"));
      expect(text).toContain(t("en", "pullRequests.dimensionSpecAlignment"));
      expect(text).toContain(t("en", "pullRequests.dimensionVerificationHygiene"));
      expect(text).toContain("N/A");
      expect(text).not.toContain("NaN");
      expect(html).toContain('data-slot="calibration-details"');
      expect(html).toMatch(/data-slot="calibration-details"[^>]*hidden/);
    } finally {
      await withCalibration.close();
    }
  });

  test("CalibrationSummary renders N/A for zero-applicable even when avg_score is non-null, 0 averages, and only real status pills", async () => {
    const html = renderToStaticMarkup(
      createElement(CalibrationSummary, {
        locale: "zh_CN",
        calibration: {
          avg_score_pct: 0,
          avg_confidence_pct: 0,
          high_confidence_share: 0,
          by_calibration_status: { beta: 4, calibrated: 0, legacy_unversioned: 10 },
          dimensions: {
            correctness: { applicable_count: 0, avg_score: 90 },
            security_contracts: { applicable_count: 5, avg_score: 0 },
            spec_alignment: { applicable_count: 3, avg_score: 81 },
            verification_hygiene: { applicable_count: 0, avg_score: null },
          },
        },
      }),
    );
    await withMarkup(html, (container) => {
      const section = container.querySelector('[data-slot="insights-calibration"]');
      expect(section?.textContent).toContain("平均交付分");
      expect(section?.textContent).toContain("0%");
      expect(section?.querySelector('[data-status="beta"]')?.textContent).toBe("Beta · 4");
      expect(section?.querySelector('[data-status="calibrated"]')).toBeNull();
      const dims = [...section!.querySelectorAll('[data-slot="calibration-dimension"]')].map((el) => ({
        key: el.getAttribute("data-dimension"),
        value: el.querySelector('[data-slot="calibration-dimension-value"]')?.textContent,
      }));
      expect(dims).toEqual([
        { key: "correctness", value: "N/A" },
        { key: "security_contracts", value: "0" },
        { key: "spec_alignment", value: "81" },
        { key: "verification_hygiene", value: "N/A" },
      ]);
      expect(section?.textContent).not.toContain("90");
    });
  });

  test("Quality KPI cards keep label and value with breakdowns in hover tooltips instead of multi-line context walls", async () => {
    for (const locale of ["zh_CN", "en"] as const) {
      const html = renderToStaticMarkup(createElement(QualityMetricsSection, { locale, metrics: METRICS }));
      await withMarkup(html, (container) => {
        const kpis = [...container.querySelectorAll('[data-slot="insights-quality-kpi"]')];
        expect(kpis).toHaveLength(4);
        expect(container.querySelectorAll('[data-slot="insights-quality-kpi-context"]')).toHaveLength(0);
        for (const kpi of kpis) {
          expect(kpi.children).toHaveLength(2);
          expect(kpi.querySelector('[data-slot="metric-value"]')).not.toBeNull();
          expect(kpi.querySelector('[data-slot="kpi-delta"]')).toBeNull();
          expect(kpi.querySelector('[data-slot="kpi-delta-baseline"]')).toBeNull();
        }

        const recheckTip = kpis[2]?.getAttribute("title");
        expect(recheckTip).toBe(
          t(locale, "insights.quality.recheckContext", { verified: 5, nonFix: 2, unverifiable: 3 }),
        );
        expect(recheckTip?.endsWith(locale === "zh_CN" ? "无法验证" : "unverifiable")).toBe(true);

        const badge = container.querySelector('[data-slot="quality-precision-badge"]');
        expect(badge?.getAttribute("title")).toBe(
          t(locale, "insights.quality.precisionContext", { helpful: 6, falsePositive: 4, noisy: 1, intentional: 1 }),
        );
        expect(badge?.getAttribute("title")?.endsWith(locale === "zh_CN" ? "有意为之" : "intentional")).toBe(true);
      });
    }
  });
});
