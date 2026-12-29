import { z } from "zod";
import { t, type Locale } from "../../i18n";
import { formatCreditMicros } from "./data";

const mergeClassCountsSchema = z.object({
  total: z.number(),
  addressed: z.number(),
  dismissed: z.number(),
  open: z.number(),
});

const qualityMetricsSchema = z.object({
  total_findings: z.number(),
  addressed_count: z.number(),
  dismissed_count: z.number(),
  open_count: z.number(),
  addressed_rate: z.number().nullable(),
  dismissal_rate: z.number().nullable(),
  by_merge_class: z.object({
    "must-fix": mergeClassCountsSchema,
    "should-fix": mergeClassCountsSchema,
    "may-fix": mergeClassCountsSchema,
    nit: mergeClassCountsSchema,
  }),
  verified_fix_count: z.number(),
  non_fix_dismissal_count: z.number(),
  unverifiable_count: z.number(),
  unverifiable_by_reason: z.record(z.string(), z.number()),
  top_categories: z.array(z.object({ category: z.string(), count: z.number() })),
  first_pass_rate: z.number().nullable().optional().catch(null),
  first_pass_reviews: z.number().optional().catch(undefined),
  first_pass_passed: z.number().optional().catch(undefined),
  median_fix_cycle_ms: z.number().nullable().optional().catch(null),
  hotspot_files: z.array(
    z.object({
      file_path: z.string(),
      repo: z.string().nullable().optional(),
      total: z.number(),
      addressed: z.number(),
      open: z.number(),
      must_fix: z.number().optional().catch(undefined),
    }),
  ),
  total_credit_micros: z.number(),
  cost_per_addressed_finding_micros: z.number().nullable(),
  by_bot: z.array(
    z.object({
      bot_id: z.string(),
      bot_name: z.string().nullable().optional(),
      bot_workspace_name: z.string().nullable().optional(),
      bot_scope: z.string().nullable().optional(),
      reviews: z.number(),
      addressed_findings: z.number(),
      total_credit_micros: z.number(),
      cost_per_addressed_finding_micros: z.number().nullable(),
    }),
  ),
  feedback_summary: z
    .object({
      total_feedback: z.number(),
      helpful_count: z.number(),
      false_positive_count: z.number(),
      intentional_count: z.number(),
      noisy_style_count: z.number(),
      precision_rate: z.number().nullable(),
      top_false_positive_categories: z.array(z.object({ category: z.string(), count: z.number() })),
    })
    .optional(),
});

/**
 * Browser-local mirror of the backend `QualityMetrics` wire shape (snake_case,
 * carried as `quality_metrics` on the insights summary response). Inferred from
 * the schema so the SPA never imports from `src/dashboard/**`.
 */
export type QualityMetrics = z.infer<typeof qualityMetricsSchema>;

/** Parses `quality_metrics` independently of `parseInsights`; malformed or absent input yields `null`. */
export function parseQualityMetrics(raw: unknown): QualityMetrics | null {
  const parsed = qualityMetricsSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function formatRate(rate: number | null): string {
  return rate === null ? "—" : `${(rate * 100).toFixed(1)}%`;
}

export function formatMicrosAsCredits(micros: number | null): string {
  return micros === null ? "—" : formatCreditMicros(micros);
}

/** Compact fix-cycle duration (`45s`, `12m`, `1.4h`) matching the p1 KPI face; `null` renders `—`. */
export function formatFixCycleMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.max(1, Math.round(ms / 60_000))}m`;
  return `${(ms / 3_600_000).toFixed(1).replace(/\.0$/, "")}h`;
}

/** Top unverifiable reasons by count desc, then reason asc (code-unit order). */
export function topUnverifiableReasons(
  reasons: Record<string, number>,
  limit = 3,
): Array<{ reason: string; count: number }> {
  return Object.entries(reasons)
    .sort(([aReason, aCount], [bReason, bCount]) => bCount - aCount || (aReason < bReason ? -1 : aReason > bReason ? 1 : 0))
    .slice(0, limit)
    .map(([reason, count]) => ({ reason, count }));
}

// Engine PR_REVIEW_CATEGORIES plus its published aliases (review-qc).
const CATEGORY_LABEL_KEYS = {
  correctness: "insights.quality.categoryLabels.correctness",
  bug: "insights.quality.categoryLabels.correctness",
  bugs: "insights.quality.categoryLabels.correctness",
  security: "insights.quality.categoryLabels.security",
  sec: "insights.quality.categoryLabels.security",
  perf: "insights.quality.categoryLabels.performance",
  performance: "insights.quality.categoryLabels.performance",
  tests: "insights.quality.categoryLabels.tests",
  test: "insights.quality.categoryLabels.tests",
  coverage: "insights.quality.categoryLabels.tests",
  "tech-debt": "insights.quality.categoryLabels.techDebt",
  debt: "insights.quality.categoryLabels.techDebt",
  tech_debt: "insights.quality.categoryLabels.techDebt",
  migration: "insights.quality.categoryLabels.migration",
  dep: "insights.quality.categoryLabels.migration",
  deps: "insights.quality.categoryLabels.migration",
  dependency: "insights.quality.categoryLabels.migration",
  dependencies: "insights.quality.categoryLabels.migration",
  dx: "insights.quality.categoryLabels.dx",
  docs: "insights.quality.categoryLabels.docs",
  doc: "insights.quality.categoryLabels.docs",
  documentation: "insights.quality.categoryLabels.docs",
  reliability: "insights.quality.categoryLabels.reliability",
  style: "insights.quality.categoryLabels.style",
  testing: "insights.quality.categoryLabels.tests",
  maintainability: "insights.quality.categoryLabels.maintainability",
  architecture: "insights.quality.categoryLabels.architecture",
  other: "insights.quality.categoryLabels.other",
} as const;

export function formatCategoryLabel(locale: Locale, category: string): string {
  const key = CATEGORY_LABEL_KEYS[category.trim().toLowerCase() as keyof typeof CATEGORY_LABEL_KEYS];
  if (key !== undefined) return t(locale, key);
  return locale === "zh_CN" ? t(locale, "insights.quality.categoryLabels.other") : category;
}

const UNVERIFIABLE_REASON_LABEL_KEYS = {
  sandbox_unavailable: "insights.quality.reasonLabels.sandboxUnavailable",
  timeout: "insights.quality.reasonLabels.timeout",
  conflict: "insights.quality.reasonLabels.conflict",
  "identity-drift": "insights.quality.reasonLabels.identityDrift",
  "no-evidence": "insights.quality.reasonLabels.noEvidence",
  omitted: "insights.quality.reasonLabels.omitted",
  "invalid-output": "insights.quality.reasonLabels.invalidOutput",
  budget: "insights.quality.reasonLabels.budget",
  "context-incomplete": "insights.quality.reasonLabels.contextIncomplete",
  "stale-head": "insights.quality.reasonLabels.staleHead",
  unknown: "insights.quality.reasonLabels.unknown",
} as const;

export function formatUnverifiableReason(locale: Locale, reason: string): string {
  const key = UNVERIFIABLE_REASON_LABEL_KEYS[reason as keyof typeof UNVERIFIABLE_REASON_LABEL_KEYS];
  return key === undefined ? reason : t(locale, key);
}
