import { z } from "zod";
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
  hotspot_files: z.array(
    z.object({
      file_path: z.string(),
      repo: z.string().nullable().optional(),
      total: z.number(),
      addressed: z.number(),
      open: z.number(),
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
