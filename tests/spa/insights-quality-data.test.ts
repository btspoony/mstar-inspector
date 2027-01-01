import { describe, expect, test } from "bun:test";
import {
  formatCategoryLabel,
  formatFixCycleMs,
  formatMicrosAsCredits,
  formatRate,
  parseQualityMetrics,
  topUnverifiableReasons,
  type QualityMetrics,
} from "../../src/spa/pages/insights-quality-data";
import { formatVerdictLabel, verdictLine, type InsightsSummary } from "../../src/spa/pages/data";

const VALID: QualityMetrics = {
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

describe("parseQualityMetrics", () => {
  test("accepts a complete wire payload and nullable rates/costs", () => {
    expect(parseQualityMetrics(structuredClone(VALID))).toEqual(VALID);

    const nullable = structuredClone(VALID);
    nullable.addressed_rate = null;
    nullable.dismissal_rate = null;
    nullable.cost_per_addressed_finding_micros = null;
    nullable.unverifiable_by_reason = {};
    expect(parseQualityMetrics(nullable)).toEqual(nullable);
    expect(parseQualityMetrics(structuredClone(VALID))?.feedback_summary).toBeUndefined();
  });

  test("accepts optional feedback_summary with nullable precision and validates its fields", () => {
    const summary = {
      total_feedback: 12,
      helpful_count: 6,
      false_positive_count: 3,
      intentional_count: 2,
      noisy_style_count: 1,
      precision_rate: 0.5,
      top_false_positive_categories: [{ category: "style", count: 2 }],
    };
    const withSummary = { ...structuredClone(VALID), feedback_summary: summary };
    expect(parseQualityMetrics(withSummary)).toEqual(withSummary);
    expect(
      parseQualityMetrics({
        ...structuredClone(VALID),
        feedback_summary: { ...summary, precision_rate: null, top_false_positive_categories: [] },
      })?.feedback_summary?.precision_rate,
    ).toBeNull();

    for (const bad of [
      { ...summary, precision_rate: "0.5" },
      { ...summary, helpful_count: "6" },
      { ...summary, top_false_positive_categories: [{ category: 1, count: 2 }] },
    ]) {
      expect(parseQualityMetrics({ ...structuredClone(VALID), feedback_summary: bad })).toBeNull();
    }
  });

  test("accepts optional B1 hotspot repo and bot identity fields while legacy payloads omit them", () => {
    const enriched = structuredClone(VALID) as QualityMetrics & {
      hotspot_files: Array<QualityMetrics["hotspot_files"][number] & { repo?: string | null }>;
      by_bot: Array<
        QualityMetrics["by_bot"][number] & {
          bot_name?: string | null;
          bot_workspace_name?: string | null;
          bot_scope?: string | null;
        }
      >;
    };
    enriched.hotspot_files = [
      { ...enriched.hotspot_files[0]!, repo: "acme/web" },
      { ...enriched.hotspot_files[1]!, repo: null },
    ];
    enriched.by_bot = [
      {
        ...enriched.by_bot[0]!,
        bot_name: "Review Bot",
        bot_workspace_name: "Platform",
        bot_scope: "workspace",
      },
      { ...enriched.by_bot[1]!, bot_name: null, bot_workspace_name: null, bot_scope: null },
    ];
    expect(parseQualityMetrics(enriched)).toEqual(enriched);

    const legacy = parseQualityMetrics(structuredClone(VALID));
    expect(legacy).toEqual(VALID);
    expect(legacy?.hotspot_files[0]?.repo).toBeUndefined();
    expect(legacy?.by_bot[0]?.bot_name).toBeUndefined();
    expect(legacy?.by_bot[0]?.bot_workspace_name).toBeUndefined();
    expect(legacy?.by_bot[0]?.bot_scope).toBeUndefined();
  });

  test("rejects non-string B1 fields rather than dropping the quality section", () => {
    const badRepo = structuredClone(VALID) as Record<string, unknown>;
    badRepo.hotspot_files = [{ file_path: "src/a.ts", total: 1, addressed: 1, open: 0, repo: 42 }];
    expect(parseQualityMetrics(badRepo)).toBeNull();

    const badBot = structuredClone(VALID);
    (badBot.by_bot[0] as Record<string, unknown>).bot_name = 42;
    expect(parseQualityMetrics(badBot)).toBeNull();
  });

  test("rejects non-record and non-finite top-level values without throwing", () => {
    for (const bad of [null, undefined, 42, "quality", [], {}, NaN]) {
      expect(parseQualityMetrics(bad)).toBeNull();
    }

    const numericFields = [
      "total_findings",
      "addressed_count",
      "dismissed_count",
      "open_count",
      "verified_fix_count",
      "non_fix_dismissal_count",
      "unverifiable_count",
      "total_credit_micros",
    ] as const;
    for (const field of numericFields) {
      for (const bad of [NaN, Infinity, -Infinity, "3", null, undefined, {}]) {
        const copy: Record<string, unknown> = structuredClone(VALID);
        copy[field] = bad;
        expect(parseQualityMetrics(copy), `${field}=${String(bad)}`).toBeNull();
      }
    }

    for (const field of ["addressed_rate", "dismissal_rate"] as const) {
      for (const bad of [NaN, Infinity, "0.5", true, {}]) {
        const copy: Record<string, unknown> = structuredClone(VALID);
        copy[field] = bad;
        expect(parseQualityMetrics(copy), `${field}`).toBeNull();
      }
    }

    for (const bad of [NaN, Infinity, "100", false, {}, undefined]) {
      const copy: Record<string, unknown> = structuredClone(VALID);
      copy.cost_per_addressed_finding_micros = bad;
      expect(parseQualityMetrics(copy)).toBeNull();
    }
  });

  test("rejects a missing field at the top level or inside any row/merge class", () => {
    for (const key of Object.keys(VALID)) {
      const copy: Record<string, unknown> = structuredClone(VALID);
      delete copy[key];
      expect(parseQualityMetrics(copy), `missing ${key}`).toBeNull();
    }

    for (const mergeClass of ["must-fix", "should-fix", "may-fix", "nit"] as const) {
      const missingKey = structuredClone(VALID) as unknown as Record<string, unknown>;
      missingKey.by_merge_class = { ...VALID.by_merge_class, [mergeClass]: undefined };
      expect(parseQualityMetrics(missingKey), `missing merge class ${mergeClass}`).toBeNull();

      for (const field of ["total", "addressed", "dismissed", "open"] as const) {
        const copy = structuredClone(VALID);
        (copy.by_merge_class[mergeClass] as Record<string, unknown>)[field] = "4";
        expect(parseQualityMetrics(copy), `${mergeClass}.${field} string`).toBeNull();
        const missing = structuredClone(VALID);
        delete (missing.by_merge_class[mergeClass] as Record<string, unknown>)[field];
        expect(parseQualityMetrics(missing), `missing ${mergeClass}.${field}`).toBeNull();
      }
    }

    const badCategory: Array<unknown> = [
      null,
      "categories",
      [{ category: "correctness" }],
      [{ category: 7, count: 2 }],
      [{ category: "correctness", count: NaN }],
    ];
    for (const bad of badCategory) {
      expect(parseQualityMetrics({ ...structuredClone(VALID), top_categories: bad })).toBeNull();
    }

    const badHotspots: Array<unknown> = [
      null,
      [{ file_path: "src/a.ts", total: 1, addressed: 1 }],
      [{ file_path: 123, total: 1, addressed: 1, open: 0 }],
      [{ file_path: "src/a.ts", total: 1, addressed: "1", open: 0 }],
    ];
    for (const bad of badHotspots) {
      expect(parseQualityMetrics({ ...structuredClone(VALID), hotspot_files: bad })).toBeNull();
    }

    const badBots: Array<unknown> = [
      {},
      [{ bot_id: "bot-a", reviews: 1, addressed_findings: 1, total_credit_micros: 10 }],
      [
        {
          bot_id: "bot-a",
          reviews: 1,
          addressed_findings: 1,
          total_credit_micros: 10,
          cost_per_addressed_finding_micros: "1",
        },
      ],
      [
        {
          bot_id: null,
          reviews: 1,
          addressed_findings: 1,
          total_credit_micros: 10,
          cost_per_addressed_finding_micros: null,
        },
      ],
    ];
    for (const bad of badBots) {
      expect(parseQualityMetrics({ ...structuredClone(VALID), by_bot: bad })).toBeNull();
    }
  });

  test("validates unverifiable_by_reason as a string→finite-number record", () => {
    for (const bad of [null, [], "reasons", { timeout: "3" }, { timeout: NaN }, { timeout: Infinity }]) {
      expect(parseQualityMetrics({ ...structuredClone(VALID), unverifiable_by_reason: bad })).toBeNull();
    }
    expect(
      parseQualityMetrics({ ...structuredClone(VALID), unverifiable_by_reason: { timeout: 0, other: 4 } })
        ?.unverifiable_by_reason,
    ).toEqual({ timeout: 0, other: 4 });
  });
});

describe("quality formatting helpers", () => {
  test("formatRate renders a percentage or the em-dash for null", () => {
    expect(formatRate(null)).toBe("—");
    expect(formatRate(0)).toBe("0.0%");
    expect(formatRate(0.625)).toBe("62.5%");
    expect(formatRate(1)).toBe("100.0%");
  });

  test("formatMicrosAsCredits converts credit_micros (1 Credit = 1,000,000 micros) and null → —", () => {
    expect(formatMicrosAsCredits(null)).toBe("—");
    expect(formatMicrosAsCredits(2_500_000)).toBe("2.50 Credits");
    expect(formatMicrosAsCredits(0)).toBe("0.00 Credits");
    expect(formatMicrosAsCredits(50_000_000)).toBe("50.00 Credits");
    expect(formatMicrosAsCredits(1_000_000)).not.toMatch(/\bRP\b/);
  });

  test("formatCategoryLabel localizes backend categories and never leaks raw slugs in zh_CN", () => {
    for (const category of ["correctness", "bug", "security", "performance", "perf", "reliability", "style", "testing", "maintainability", "architecture", "docs", "other"]) {
      expect(formatCategoryLabel("zh_CN", category)).not.toBe(category);
    }
    expect(formatCategoryLabel("zh_CN", "reliability")).toBe("可靠性");
    expect(formatCategoryLabel("zh_CN", "style")).toBe("代码风格");
    expect(formatCategoryLabel("zh_CN", "testing")).toBe("测试");
    expect(formatCategoryLabel("zh_CN", "maintainability")).toBe("可维护性");
    expect(formatCategoryLabel("zh_CN", "architecture")).toBe("架构");
    expect(formatCategoryLabel("zh_CN", "unheard-of-slug")).toBe("其他");
    expect(formatCategoryLabel("en", "unheard-of-slug")).toBe("unheard-of-slug");
  });

  test("verdictLine and formatVerdictLabel localize verdict tokens in zh_CN and keep EN concise", () => {
    const summary = { verdict_distribution: [{ verdict: "ship it", count: 24 }, { verdict: "needs fixes", count: 18 }, { verdict: "blocked", count: 3 }, { verdict: "incomplete", count: 1 }] } as InsightsSummary;
    expect(verdictLine(summary, "zh_CN")).toBe("审查通过 24 · 需修复 18 · 阻断 3 · 未完成 1");
    expect(verdictLine(summary, "en")).toBe("ship it 24 · needs fixes 18 · blocked 3 · incomplete 1");
    expect(formatVerdictLabel("zh_CN", "needs fixes")).toBe("需修复");
  });

  test("formatFixCycleMs renders compact seconds, minutes and hours and em dash for null", () => {
    expect(formatFixCycleMs(45_000)).toBe("45s");
    expect(formatFixCycleMs(84_000)).toBe("1m");
    expect(formatFixCycleMs(5_040_000)).toBe("1.4h");
    expect(formatFixCycleMs(7_200_000)).toBe("2h");
    expect(formatFixCycleMs(null)).toBe("—");
    expect(formatFixCycleMs(undefined)).toBe("—");
  });

  test("topUnverifiableReasons sorts by count desc then reason asc and honours the limit", () => {
    const input = { b: 2, d: 1, a: 2, c: 5 };
    expect(topUnverifiableReasons(input)).toEqual([
      { reason: "c", count: 5 },
      { reason: "a", count: 2 },
      { reason: "b", count: 2 },
    ]);
    expect(topUnverifiableReasons(input, 4)).toEqual([
      { reason: "c", count: 5 },
      { reason: "a", count: 2 },
      { reason: "b", count: 2 },
      { reason: "d", count: 1 },
    ]);
    expect(topUnverifiableReasons({})).toEqual([]);
  });
});
