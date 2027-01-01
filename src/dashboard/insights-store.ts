import { FINDING_SEVERITIES } from "../contracts/finding-severity";
import { runD1Batch } from "../store/d1-batch";
import { dayGrid, mondayOf, weekGrid } from "./insights-dates";

/**
 * The tenant scope of an aggregation, mirroring `LedgerScope` in the ledger
 * store: a target arm binds its id AND the workspace that must own it; a
 * workspace arm resolves to a subquery over the workspace's live targets.
 * Either arm binds a CONSTANT number of values — never one per target (D1's
 * parameter cap). REQUIRED: there is no unscoped tenant insights read. Rows
 * with `target_id` NULL (legacy unattributed) stay excluded.
 */
export type InsightsScope =
  | { kind: "target"; targetId: string; workspaceId: string }
  | { kind: "workspace"; workspaceId: string };

/** Optional filters for the insights aggregation (AL-22-1). */
export type InsightsWindow = InsightsScope & {
  windowDays?: number;
  /** Workspace-scope live-target owner/name; a target-scope read ignores it — the id already names one repo. */
  repo?: { owner: string; repo: string };
  includeRepos?: boolean;
};

/** One severity bucket of findingsBySeverity. */
type SeverityCount = { severity: string; count: number };
/** One verdict bucket of verdictDistribution. */
type VerdictCount = { verdict: string; count: number };
/** One Monday-anchored UTC week bucket of weeklyTrend. */
type WeekBucket = { week_start: string; reviews: number; findings: number };
/**
 * One UTC day bucket of dailyTrend (additive `daily_trend`, window-bucketing
 * contract 2026-09-20) — the day-granularity mirror of WeekBucket: the same
 * count semantics, bucketed by day.
 */
type DayBucket = { day_start: string; reviews: number; findings: number };
/**
 * One per-bucket distribution row of findingsDistribution (AD-652).
 * Wire shape is snake_case and passes through the route untouched, mirroring
 * the other store types.
 */
export type FindingsDistributionBucket = {
  bucket_start: string;
  granularity: "day" | "week";
  by_severity: Record<string, number>;
};

/** Lifecycle counts for one merge class of `qualityMetrics.by_merge_class`. */
export type MergeClassCounts = { total: number; addressed: number; dismissed: number; open: number };

/** Additive feedback summary for `qualityMetrics.feedback_summary`. */
export type FeedbackSummary = {
  total_feedback: number;
  helpful_count: number;
  false_positive_count: number;
  intentional_count: number;
  noisy_style_count: number;
  precision_rate: number | null;
  top_false_positive_categories: Array<{ category: string; count: number }>;
};

/**
 * The truthful quality metrics aggregation (additive on `Insights`). Wire
 * shape is snake_case and passes through the route untouched; zero internal
 * RP terminology appears here.
 */
export type InsightsCalibrationDimension = {
  applicable_count: number;
  avg_score: number | null;
};

export type InsightsCalibrationTrendBucket = {
  bucket_start: string;
  granularity: "day" | "week";
  scored_reviews: number;
  confidence_reviews: number;
  confidence_unrecognized: number;
  avg_score_pct: number | null;
  avg_confidence_pct: number | null;
  high_confidence_share: number | null;
  by_calibration_status: {
    beta: number;
    calibrated: number;
    legacy_unversioned: number;
  };
};

export type InsightsCalibration = {
  reviews_total: number;
  capped_reviews: number;
  scored_reviews: number;
  legacy_v1_reviews: number;
  confidence_reviews: number;
  confidence_missing: number;
  confidence_unrecognized: number;
  confidence_high: number;
  confidence_medium: number;
  confidence_low: number;
  avg_score_pct: number | null;
  avg_confidence_pct: number | null;
  high_confidence_share: number | null;
  by_calibration_status: {
    beta: number;
    calibrated: number;
    legacy_unversioned: number;
  };
  dimensions: Record<
    "correctness" | "security_contracts" | "spec_alignment" | "verification_hygiene",
    InsightsCalibrationDimension
  >;
  trend: InsightsCalibrationTrendBucket[];
};

export type QualityMetrics = {
  total_findings: number;
  addressed_count: number;
  dismissed_count: number;
  open_count: number;
  addressed_rate: number | null;
  dismissal_rate: number | null;
  first_pass_rate: number | null;
  first_pass_reviews: number;
  first_pass_passed: number;
  median_fix_cycle_ms: number | null;
  by_merge_class: Record<"must-fix" | "should-fix" | "may-fix" | "nit", MergeClassCounts>;
  verified_fix_count: number;
  non_fix_dismissal_count: number;
  unverifiable_count: number;
  unverifiable_by_reason: Record<string, number>;
  top_categories: Array<{ category: string; count: number }>;
  hotspot_files: Array<{
    repo: string;
    file_path: string;
    total: number;
    addressed: number;
    open: number;
    must_fix: number;
  }>;
  total_credit_micros: number;
  cost_per_addressed_finding_micros: number | null;
  by_bot: Array<{
    bot_id: string;
    bot_name: string | null;
    bot_workspace_name: string | null;
    bot_scope: "owned" | "shared" | null;
    reviews: number;
    addressed_findings: number;
    total_credit_micros: number;
    cost_per_addressed_finding_micros: number | null;
  }>;
  feedback_summary: FeedbackSummary;
};

/** The full insights aggregation shape. */
export type Insights = {
  reviewsTotal: number;
  findingsBySeverity: SeverityCount[];
  verdictDistribution: VerdictCount[];
  weeklyTrend: WeekBucket[];
  dailyTrend: DayBucket[];
  repos: string[];
  findingsDistribution: FindingsDistributionBucket[];
  qualityMetrics: QualityMetrics;
  calibration: InsightsCalibration;
};

type InsightsStatement = {
  bind(...values: unknown[]): InsightsStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
};

/** Narrow D1 face the insights store depends on (read-only). */
export type InsightsD1 = {
  prepare(query: string): InsightsStatement;
  batch?(statements: InsightsStatement[]): Promise<Array<{ results?: unknown[] }>>;
};

/** The clamped window (default 30, >90 → 90) — the single clamp point. */
export function clampWindow(windowDays: number | undefined): number {
  return windowDays === undefined ? 30 : Math.min(windowDays, 90);
}

/**
 * The one Monday-anchored UTC week expression, for any ISO-8601 text column
 * (`reviewed_at`, `occurred_at`). Every week-bucketed face builds its SQL
 * through here, so the repository never grows a second week definition.
 */
export function weekBucketSql(column: string): string {
  return `date(${column}, '-' || ((strftime('%w', ${column})+6)%7) || ' days')`;
}

const WEEK_BUCKET_SQL = weekBucketSql("r.reviewed_at");

/**
 * The workspace-scope repo filter matches the LIVE target identity, never the
 * historical owner/repo strings on review rows: a rename updates
 * `repo_owner/repo_name` in place on the same target, so one selection keeps
 * the review and token cards on the same repository. A target-scope read never
 * applies it: the target id already names one repository and survives a
 * rename, so a stale saved name must not zero the target's history.
 * Constant shape — one subquery, one workspace
 * bind — and the same NOCASE collation as the target store's identity rules.
 */
function repoWhereSql(alias: string): string {
  return `${alias}.target_id IN (
      SELECT t.id FROM review_targets t
      WHERE t.workspace_id = ? AND t.deleted_at IS NULL
        AND t.repo_owner = ? COLLATE NOCASE AND t.repo_name = ? COLLATE NOCASE)`;
}

const REPO_WHERE_SQL = repoWhereSql("r");

/**
 * The live-target tenant predicate for `alias` (`reviews r`, `review_findings
 * rf`, or `finding_feedback ff`): workspace arm resolves to the workspace's live
 * targets, target arm binds the target id AND the workspace that must own it.
 * Constant shape — one subquery, never one bind per target. See
 * docs/specs/architecture/insights-window-bucketing.md.
 */
function tenantWhereSql(alias: string, kind: InsightsScope["kind"]): string {
  return kind === "workspace"
    ? `${alias}.target_id IN (SELECT t.id FROM review_targets t WHERE t.workspace_id = ? AND t.deleted_at IS NULL)`
    : `${alias}.target_id = ? AND EXISTS (SELECT 1 FROM review_targets t WHERE t.id = ${alias}.target_id AND t.workspace_id = ? AND t.deleted_at IS NULL)`;
}

/** Integer-ms window predicate (`review_findings` / `review_finding_rounds`). */
function windowMsSql(alias: string): string {
  return `${alias}.created_ms >= CAST(strftime('%s','now','-' || ? || ' days') AS INTEGER) * 1000`;
}

/** ISO-8601 window predicate (`usage_events.occurred_at`). */
const USAGE_WINDOW_SQL = "u.occurred_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-' || ? || ' days')";

/** ISO-8601 window predicate (`billing_credit_entries.created_at`). */
const LEDGER_WINDOW_SQL = "e.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-' || ? || ' days')";

const DIMENSION_KEYS = [
  "correctness",
  "security_contracts",
  "spec_alignment",
  "verification_hygiene",
] as const;
type DimensionKey = (typeof DIMENSION_KEYS)[number];

function scorePctSql(column: string): string {
  return `CASE WHEN json_valid(${column}) AND json_type(${column}, '$.tally.scorePct') = 'integer' AND json_extract(${column}, '$.tally.scorePct') BETWEEN 0 AND 100 THEN json_extract(${column}, '$.tally.scorePct') ELSE NULL END`;
}

function confidencePctSql(column: string): string {
  return `CASE WHEN json_valid(${column}) AND json_type(${column}, '$.tally.confidence.pct') = 'integer' AND json_extract(${column}, '$.tally.confidence.pct') BETWEEN 0 AND 100 THEN json_extract(${column}, '$.tally.confidence.pct') ELSE NULL END`;
}

function confidenceTierSql(column: string): string {
  return `CASE WHEN json_valid(${column}) AND json_type(${column}, '$.tally.confidence.pct') = 'integer' AND json_extract(${column}, '$.tally.confidence.pct') BETWEEN 0 AND 100 AND json_type(${column}, '$.tally.confidence.tier') = 'text' AND json_extract(${column}, '$.tally.confidence.tier') IN ('high', 'medium', 'low') THEN json_extract(${column}, '$.tally.confidence.tier') ELSE NULL END`;
}

function calibrationStatusSql(column: string): string {
  return `CASE WHEN json_valid(${column}) AND json_type(${column}, '$.tally.calibration_status') = 'text' AND json_extract(${column}, '$.tally.calibration_status') IN ('beta', 'calibrated') THEN json_extract(${column}, '$.tally.calibration_status') ELSE NULL END`;
}

function cappedReviewSql(column: string): string {
  return `CASE WHEN json_valid(${column}) AND json_type(${column}, '$.tally.caps') = 'array' AND json_array_length(json_extract(${column}, '$.tally.caps')) > 0 THEN 1 ELSE 0 END`;
}

function dimensionScoreSql(column: string, dim: DimensionKey): string {
  return `CASE WHEN json_valid(${column}) AND json_extract(${column}, '$.tally.dimensions.${dim}.applicable') = 1 AND json_type(${column}, '$.tally.dimensions.${dim}.score') = 'integer' AND json_extract(${column}, '$.tally.dimensions.${dim}.score') BETWEEN 0 AND 100 THEN json_extract(${column}, '$.tally.dimensions.${dim}.score') ELSE NULL END`;
}

function roundHalfUp(numerator: number, denominator: number): number {
  return Math.floor((numerator + Math.floor(denominator / 2)) / denominator);
}

type CalibrationGroupRow = {
  bucket_start: string;
  verdict: string;
  confidence_tier: string | null;
  calibration_status: string | null;
  count: number;
  score_sum: number;
  scored_count: number;
  confidence_sum: number;
  confidence_count: number;
  first_pass_reviews: number;
  first_pass_passed: number;
  capped_reviews: number;
} & Record<`d_${DimensionKey}_sum` | `d_${DimensionKey}_count`, number>;

type CalibrationAccumulator = {
  reviews_total: number;
  first_pass_reviews: number;
  first_pass_passed: number;
  capped_reviews: number;
  scored_reviews: number;
  score_sum: number;
  confidence_reviews: number;
  confidence_sum: number;
  confidence_high: number;
  confidence_medium: number;
  confidence_low: number;
  beta: number;
  calibrated: number;
  dimensions: Record<DimensionKey, { sum: number; count: number }>;
};

function emptyCalibrationAccumulator(): CalibrationAccumulator {
  return {
    reviews_total: 0,
    first_pass_reviews: 0,
    first_pass_passed: 0,
    capped_reviews: 0,
    scored_reviews: 0,
    score_sum: 0,
    confidence_reviews: 0,
    confidence_sum: 0,
    confidence_high: 0,
    confidence_medium: 0,
    confidence_low: 0,
    beta: 0,
    calibrated: 0,
    dimensions: {
      correctness: { sum: 0, count: 0 },
      security_contracts: { sum: 0, count: 0 },
      spec_alignment: { sum: 0, count: 0 },
      verification_hygiene: { sum: 0, count: 0 },
    },
  };
}

function accumulateCalibration(acc: CalibrationAccumulator, row: CalibrationGroupRow): void {
  const count = Number(row.count);
  acc.reviews_total += count;
  acc.first_pass_reviews += Number(row.first_pass_reviews);
  acc.first_pass_passed += Number(row.first_pass_passed);
  acc.capped_reviews += Number(row.capped_reviews);
  if (row.confidence_tier === "high") acc.confidence_high += count;
  else if (row.confidence_tier === "medium") acc.confidence_medium += count;
  else if (row.confidence_tier === "low") acc.confidence_low += count;
  if (row.calibration_status === "beta") acc.beta += count;
  else if (row.calibration_status === "calibrated") acc.calibrated += count;
  acc.scored_reviews += Number(row.scored_count);
  acc.score_sum += Number(row.score_sum);
  acc.confidence_reviews += Number(row.confidence_count);
  acc.confidence_sum += Number(row.confidence_sum);
  for (const dim of DIMENSION_KEYS) {
    acc.dimensions[dim].count += Number(row[`d_${dim}_count`]);
    acc.dimensions[dim].sum += Number(row[`d_${dim}_sum`]);
  }
}

function calibrationAverages(acc: CalibrationAccumulator) {
  const recognized = acc.confidence_high + acc.confidence_medium + acc.confidence_low;
  return {
    scored_reviews: acc.scored_reviews,
    confidence_reviews: acc.confidence_reviews,
    confidence_unrecognized: acc.confidence_reviews - recognized,
    avg_score_pct: acc.scored_reviews === 0 ? null : roundHalfUp(acc.score_sum, acc.scored_reviews),
    avg_confidence_pct:
      acc.confidence_reviews === 0 ? null : roundHalfUp(acc.confidence_sum, acc.confidence_reviews),
    high_confidence_share: recognized === 0 ? null : acc.confidence_high / recognized,
    by_calibration_status: {
      beta: acc.beta,
      calibrated: acc.calibrated,
      legacy_unversioned: acc.reviews_total - acc.beta - acc.calibrated,
    },
  };
}

const MERGE_CLASSES = ["must-fix", "should-fix", "may-fix", "nit"] as const;
type MergeClass = (typeof MERGE_CLASSES)[number];

function isMergeClass(value: unknown): value is MergeClass {
  return typeof value === "string" && (MERGE_CLASSES as readonly string[]).includes(value);
}

/**
 * Resolve the insights aggregation for the review store behind `db`.
 *
 * @param db   a D1 handle (real D1Database or the bun:sqlite test double)
 * @param opts windowDays (default 30, >90 clamped to 90) + an optional
 *             workspace-scope live-target owner/name filter (ignored for a
 *             target-scope read) + the REQUIRED tenant `scope` (one
 *             target, or the workspace's live targets), each applied to EVERY
 *             aggregation; the opt-in `repos` list offers the CURRENT target
 *             names and excludes legacy `target_id` NULL rows. A workspace
 *             with no live target resolves to the zero-filled shape.
 */
export async function createInsightsStore(db: InsightsD1, opts: InsightsWindow): Promise<Insights> {
  const windowDays = clampWindow(opts.windowDays);
  const repo = opts.repo;
  const includeRepos = opts.includeRepos ?? false;

  const granularity: FindingsDistributionBucket["granularity"] = windowDays > 30 ? "week" : "day";
  const bucketSql = granularity === "week" ? WEEK_BUCKET_SQL : "date(r.reviewed_at)";

  const windowEraWhere = "r.reviewed_at >= datetime('now', '-' || ? || ' days') AND r.envelope IS NOT NULL";

  const tenantWhere = tenantWhereSql("r", opts.kind);
  const tenantBinds = opts.kind === "workspace" ? [opts.workspaceId] : [opts.targetId, opts.workspaceId];
  const repoFilter = repo !== undefined && opts.kind === "workspace" ? repo : undefined;

  const where: string[] = [tenantWhere];
  const binds: unknown[] = [...tenantBinds];
  if (repoFilter !== undefined) {
    where.push(REPO_WHERE_SQL);
    binds.push(opts.workspaceId, repoFilter.owner, repoFilter.repo);
  }
  where.push(windowEraWhere);
  binds.push(windowDays);
  const whereSql = where.join(" AND ");

  const repoBinds = repoFilter === undefined ? [] : [opts.workspaceId, repoFilter.owner, repoFilter.repo];
  const rWhere = repoFilter === undefined ? tenantWhere : `${tenantWhere} AND ${REPO_WHERE_SQL}`;
  const rBinds = [...tenantBinds, ...repoBinds];
  const rfTenantWhere = tenantWhereSql("rf", opts.kind);
  const rfWhere = repoFilter === undefined ? rfTenantWhere : `${rfTenantWhere} AND ${repoWhereSql("rf")}`;
  const rfBinds = [...tenantBinds, ...repoBinds];
  const rfWindowWhere = `${rfWhere} AND ${windowMsSql("rf")}`;
  const rfWindowBinds = [...rfBinds, windowDays];
  const ffTenantWhere = `${tenantWhereSql("ff", opts.kind)} AND ff.workspace_id = ?`;
  const ffBinds = [...tenantBinds, opts.workspaceId];
  const ffWhere = repoFilter === undefined ? ffTenantWhere : `${ffTenantWhere} AND ${repoWhereSql("ff")}`;
  const ffWhereBinds = repoFilter === undefined ? ffBinds : [...ffBinds, opts.workspaceId, repoFilter.owner, repoFilter.repo];
  const ffWindowWhere = `${ffWhere} AND ff.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-' || ? || ' days')`;
  const ffWindowBinds = [...ffWhereBinds, windowDays];

  const dimensionColumns = DIMENSION_KEYS.map(
    (dim) =>
      `COALESCE(SUM(${dimensionScoreSql("r.envelope", dim)}), 0) AS d_${dim}_sum,
       SUM(CASE WHEN ${dimensionScoreSql("r.envelope", dim)} IS NOT NULL THEN 1 ELSE 0 END) AS d_${dim}_count`,
  ).join(",\n");

  type DayTrendRow = { day_start: string; reviews: number; findings: number };
  type DistributionRow = { bucket_start: string; severity: string; count: number };
  type LifecycleRow = {
    merge_class: string | null;
    state: string;
    count: number;
    addressed_durations: string | null;
  };
  type RecheckRow = { disposition: string | null; reason: string; count: number };
  type CategoryRow = { category: string; count: number };
  type HotspotRow = {
    repo: string;
    file_path: string;
    total: number;
    addressed: number;
    open: number;
    must_fix: number;
  };
  type TotalCostRow = { total: number };
  type BotRow = {
    bot_id: string;
    bot_name: string | null;
    bot_workspace_name: string | null;
    bot_scope: string | null;
    reviews: number;
    addressed_findings: number;
    total_credit_micros: number;
  };
  type FeedbackRow = { kind: string; key: string; count: number };

  const statements: InsightsStatement[] = [
    db
      .prepare(
        `SELECT ${bucketSql} AS bucket_start,
                r.verdict AS verdict,
                ${confidenceTierSql("r.envelope")} AS confidence_tier,
                ${calibrationStatusSql("r.envelope")} AS calibration_status,
                COUNT(*) AS count,
                COALESCE(SUM(${scorePctSql("r.envelope")}), 0) AS score_sum,
                COUNT(${scorePctSql("r.envelope")}) AS scored_count,
                COALESCE(SUM(${confidencePctSql("r.envelope")}), 0) AS confidence_sum,
                COUNT(${confidencePctSql("r.envelope")}) AS confidence_count,
                SUM(CASE WHEN r.round = 1 THEN 1 ELSE 0 END) AS first_pass_reviews,
                SUM(CASE WHEN r.round = 1 AND r.verdict = 'ship it' THEN 1 ELSE 0 END) AS first_pass_passed,
                COALESCE(SUM(${cappedReviewSql("r.envelope")}), 0) AS capped_reviews,
                ${dimensionColumns}
         FROM reviews r
         WHERE ${whereSql}
         GROUP BY bucket_start, verdict, confidence_tier, calibration_status`,
      )
      .bind(...binds),
    db
      .prepare(
        `SELECT ${bucketSql} AS bucket_start, f.severity AS severity, COUNT(*) AS count
         FROM findings f JOIN reviews r ON r.id = f.review_id
         WHERE ${whereSql}
         GROUP BY bucket_start, f.severity`,
      )
      .bind(...binds),
    granularity === "day"
      ? db
          .prepare(
            `SELECT
               ${bucketSql} AS day_start,
               COUNT(DISTINCT r.id) AS reviews,
               COUNT(f.id) AS findings
             FROM reviews r
             LEFT JOIN findings f ON f.review_id = r.id
             WHERE ${whereSql}
             GROUP BY day_start`,
          )
          .bind(...binds)
      : db
          .prepare(
            `SELECT
               ${WEEK_BUCKET_SQL} AS week_start,
               COUNT(DISTINCT r.id) AS reviews,
               COUNT(f.id) AS findings
             FROM reviews r
             LEFT JOIN findings f ON f.review_id = r.id
             WHERE ${whereSql}
             GROUP BY week_start
             ORDER BY week_start ASC`,
          )
          .bind(...binds),
  ];
  if (includeRepos) {
    statements.push(
      db
        .prepare(
          `SELECT DISTINCT rt.repo_owner || '/' || rt.repo_name AS repo
           FROM reviews r JOIN review_targets rt ON rt.id = r.target_id
           WHERE ${tenantWhere} AND ${windowEraWhere}
             AND rt.repo_owner IS NOT NULL AND rt.repo_name IS NOT NULL
           ORDER BY repo ASC`,
        )
        .bind(...tenantBinds, windowDays),
    );
  }

  const qualityBase = statements.length;
  statements.push(
    db
      .prepare(
        `SELECT json_extract(rf.original_json,'$.mergeClass') AS merge_class,
                rf.state AS state,
                COUNT(*) AS count,
                json_group_array(
                  CASE WHEN rf.state = 'addressed' AND rf.last_assessed_ms IS NOT NULL
                       THEN rf.last_assessed_ms - rf.created_ms END
                ) AS addressed_durations
         FROM review_findings rf
         WHERE ${rfWindowWhere}
         GROUP BY merge_class, state`,
      )
      .bind(...rfWindowBinds),
    db
      .prepare(
        `SELECT json_extract(rfr.assessment_json,'$.disposition') AS disposition,
                COALESCE(NULLIF(json_extract(rfr.assessment_json,'$.reason'), ''), 'unknown') AS reason,
                COUNT(*) AS count
         FROM review_finding_rounds rfr JOIN review_findings rf ON rf.id = rfr.finding_row_id
         WHERE ${rfWhere} AND ${windowMsSql("rfr")}
         GROUP BY disposition, reason`,
      )
      .bind(...rfWindowBinds),
    db
      .prepare(
        `SELECT COALESCE(NULLIF(LOWER(TRIM(json_extract(rf.original_json,'$.category'))), ''), 'uncategorized') AS category,
                COUNT(*) AS count
         FROM review_findings rf
         WHERE ${rfWindowWhere}
         GROUP BY category
         ORDER BY count DESC, category ASC
         LIMIT 10`,
      )
      .bind(...rfWindowBinds),
    db
      .prepare(
        `SELECT rf.owner || '/' || rf.repo AS repo,
                json_extract(rf.original_json,'$.filePath') AS file_path,
                COUNT(*) AS total,
                SUM(CASE WHEN rf.state = 'addressed' THEN 1 ELSE 0 END) AS addressed,
                SUM(CASE WHEN rf.state = 'open' THEN 1 ELSE 0 END) AS open,
                SUM(CASE WHEN json_extract(rf.original_json,'$.mergeClass') = 'must-fix' THEN 1 ELSE 0 END) AS must_fix
         FROM review_findings rf
         WHERE ${rfWindowWhere}
           AND json_extract(rf.original_json,'$.filePath') IS NOT NULL
           AND TRIM(json_extract(rf.original_json,'$.filePath')) <> ''
         GROUP BY repo, file_path
         ORDER BY total DESC, repo ASC, file_path ASC
         LIMIT 10`,
      )
      .bind(...rfWindowBinds),
    db
      .prepare(
        `SELECT COALESCE(SUM(-e.amount_micros), 0) AS total
         FROM billing_credit_entries e
         JOIN usage_events u ON u.review_id = e.review_id AND u.seq = e.seq AND u.workspace_id = e.workspace_id
         JOIN reviews r ON r.id = u.review_id
         WHERE e.kind = 'consume' AND e.workspace_id = ? AND u.workspace_id = ?
           AND ${USAGE_WINDOW_SQL}
           AND ${rWhere}
           AND ${LEDGER_WINDOW_SQL}`,
      )
      .bind(opts.workspaceId, opts.workspaceId, windowDays, ...rBinds, windowDays),
    db
      .prepare(
        `WITH usage_agg AS (
           SELECT u.bot_id AS bot_id, COUNT(DISTINCT u.review_id) AS reviews
           FROM usage_events u JOIN reviews r ON r.id = u.review_id
           WHERE u.bot_id IS NOT NULL AND u.workspace_id = ?
             AND ${USAGE_WINDOW_SQL}
             AND ${rWhere}
           GROUP BY u.bot_id
         ),
         credit_agg AS (
           SELECT u.bot_id AS bot_id, COALESCE(SUM(-e.amount_micros), 0) AS total_credit_micros
           FROM billing_credit_entries e
           JOIN usage_events u ON u.review_id = e.review_id AND u.seq = e.seq AND u.workspace_id = e.workspace_id
           JOIN reviews r ON r.id = u.review_id
           WHERE e.kind = 'consume' AND e.workspace_id = ? AND u.workspace_id = ?
             AND u.bot_id IS NOT NULL
             AND ${USAGE_WINDOW_SQL}
             AND ${rWhere}
             AND ${LEDGER_WINDOW_SQL}
           GROUP BY u.bot_id
         ),
        addressed_agg AS (
          SELECT r2.bot_id AS bot_id, COUNT(DISTINCT rf.id) AS addressed_findings
          FROM review_findings rf
          JOIN reviews r2 ON r2.id = (
            SELECT r3.id FROM reviews r3
             WHERE r3.target_id = rf.target_id
               AND r3.owner = rf.owner
               AND r3.repo = rf.repo
               AND r3.pr_number = rf.pr_number
               AND r3.bot_id IS NOT NULL
               AND (CASE
                 WHEN r3.round = rf.first_seen_round AND r3.head_sha = rf.first_seen_sha THEN 0
                 WHEN r3.round = rf.first_seen_round THEN 1
                 WHEN r3.head_sha = rf.first_seen_sha THEN 2
                 ELSE 3
               END) = (
                 SELECT MIN(CASE
                   WHEN r3b.round = rf.first_seen_round AND r3b.head_sha = rf.first_seen_sha THEN 0
                   WHEN r3b.round = rf.first_seen_round THEN 1
                   WHEN r3b.head_sha = rf.first_seen_sha THEN 2
                   ELSE 3
                 END)
                 FROM reviews r3b
                  WHERE r3b.target_id = rf.target_id
                    AND r3b.owner = rf.owner
                    AND r3b.repo = rf.repo
                    AND r3b.pr_number = rf.pr_number
                    AND r3b.bot_id IS NOT NULL
               )
             ORDER BY r3.reviewed_at DESC, r3.id DESC
             LIMIT 1
          )
          WHERE rf.state = 'addressed'
            AND ${rfWhere}
            AND ${windowMsSql("rf")}
          GROUP BY r2.bot_id
        )
         SELECT ua.bot_id AS bot_id,
                CASE WHEN w.id IS NOT NULL THEN rb.name ELSE NULL END AS bot_name,
                CASE WHEN w.id IS NOT NULL THEN w.name ELSE NULL END AS bot_workspace_name,
                CASE WHEN w.id IS NOT NULL THEN rb.scope ELSE NULL END AS bot_scope,
                ua.reviews AS reviews,
                COALESCE(aa.addressed_findings, 0) AS addressed_findings,
                COALESCE(ca.total_credit_micros, 0) AS total_credit_micros
         FROM usage_agg ua
         LEFT JOIN credit_agg ca ON ca.bot_id = ua.bot_id
         LEFT JOIN addressed_agg aa ON aa.bot_id = ua.bot_id
         LEFT JOIN review_bots rb ON rb.id = ua.bot_id AND rb.deleted_at IS NULL AND (rb.workspace_id = ? OR rb.scope = 'shared')
         LEFT JOIN workspaces w ON w.id = rb.workspace_id AND w.deleted_at IS NULL
         ORDER BY total_credit_micros DESC, ua.bot_id ASC
         LIMIT 10`,
      )
      .bind(
        opts.workspaceId,
        windowDays,
        ...rBinds,
        opts.workspaceId,
        opts.workspaceId,
        windowDays,
        ...rBinds,
        windowDays,
        ...rfWindowBinds,
        opts.workspaceId,
      ),
    db
      .prepare(
        `SELECT 'signal' AS kind, ff.signal AS key, COUNT(*) AS count
         FROM finding_feedback ff
         WHERE ${ffWindowWhere}
         GROUP BY ff.signal
         UNION ALL
         SELECT 'category' AS kind, category AS key, count FROM (
           SELECT LOWER(TRIM(ff.category)) AS category, COUNT(*) AS count
             FROM finding_feedback ff
            WHERE ${ffWindowWhere}
              AND ff.signal IN ('false_positive','noisy_style')
              AND ff.category IS NOT NULL AND TRIM(ff.category) <> ''
            GROUP BY LOWER(TRIM(ff.category))
            ORDER BY count DESC, category ASC
            LIMIT 10
         )`,
      )
      .bind(...ffWindowBinds, ...ffWindowBinds),
  );

  const batchResults = await runD1Batch(db, statements);
  const verdictRows = batchResults[0]!.results as CalibrationGroupRow[];
  const distributionRows = batchResults[1]!.results as DistributionRow[];
  const trendRaw = batchResults[2]!.results;
  const repoRaw = includeRepos ? (batchResults[3]!.results as Array<{ repo: string }>) : [];
  const lifecycleRows = batchResults[qualityBase]!.results as LifecycleRow[];
  const recheckRows = batchResults[qualityBase + 1]!.results as RecheckRow[];
  const categoryRows = batchResults[qualityBase + 2]!.results as CategoryRow[];
  const hotspotRows = batchResults[qualityBase + 3]!.results as HotspotRow[];
  const totalCostRows = batchResults[qualityBase + 4]!.results as TotalCostRow[];
  const botRows = batchResults[qualityBase + 5]!.results as BotRow[];
  const feedbackRows = batchResults[qualityBase + 6]!.results as FeedbackRow[];
  const feedbackSignalRows = feedbackRows.filter((row) => row.kind === "signal");
  const feedbackCategoryRows = feedbackRows
    .filter((row) => row.kind === "category")
    .sort((a, b) => Number(b.count) - Number(a.count) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const reviewsTotal = verdictRows.reduce((sum, row) => sum + Number(row.count), 0);

  const verdictTotals = new Map<string, number>();
  for (const row of verdictRows) {
    verdictTotals.set(row.verdict, (verdictTotals.get(row.verdict) ?? 0) + Number(row.count));
  }
  const verdictDistribution: VerdictCount[] = [...verdictTotals.entries()]
    .map(([verdict, count]) => ({ verdict, count }))
    .sort((a, b) => b.count - a.count || (a.verdict < b.verdict ? -1 : a.verdict > b.verdict ? 1 : 0));

  const severityTotals = new Map<string, number>();
  for (const row of distributionRows) {
    severityTotals.set(row.severity, (severityTotals.get(row.severity) ?? 0) + Number(row.count));
  }
  const findingsBySeverity: SeverityCount[] = [...severityTotals.entries()]
    .map(([severity, count]) => ({ severity, count }))
    .sort((a, b) => b.count - a.count || (a.severity < b.severity ? -1 : a.severity > b.severity ? 1 : 0));

  const grid = granularity === "week" ? weekGrid(windowDays) : dayGrid(windowDays);
  const starts = [
    ...new Set([...grid, ...distributionRows.map((row) => row.bucket_start)]),
  ].sort();
  const distributionBuckets = new Map<string, FindingsDistributionBucket>(
    starts.map((bucket_start) => [
      bucket_start,
      {
        bucket_start,
        granularity,
        by_severity: Object.fromEntries(FINDING_SEVERITIES.map((key) => [key, 0])),
      },
    ]),
  );
  for (const row of distributionRows) {
    const bucket = distributionBuckets.get(row.bucket_start)!;
    bucket.by_severity[row.severity] = (bucket.by_severity[row.severity] ?? 0) + row.count;
  }

  const calibrationTotals = emptyCalibrationAccumulator();
  const calibrationByBucket = new Map<string, CalibrationAccumulator>();
  for (const row of verdictRows) {
    accumulateCalibration(calibrationTotals, row);
    let bucketAcc = calibrationByBucket.get(row.bucket_start);
    if (bucketAcc === undefined) {
      bucketAcc = emptyCalibrationAccumulator();
      calibrationByBucket.set(row.bucket_start, bucketAcc);
    }
    accumulateCalibration(bucketAcc, row);
  }
  const totalsAverages = calibrationAverages(calibrationTotals);
  const calibration: InsightsCalibration = {
    reviews_total: calibrationTotals.reviews_total,
    capped_reviews: calibrationTotals.capped_reviews,
    scored_reviews: totalsAverages.scored_reviews,
    legacy_v1_reviews: calibrationTotals.reviews_total - totalsAverages.scored_reviews,
    confidence_reviews: totalsAverages.confidence_reviews,
    confidence_missing: calibrationTotals.reviews_total - totalsAverages.confidence_reviews,
    confidence_unrecognized: totalsAverages.confidence_unrecognized,
    confidence_high: calibrationTotals.confidence_high,
    confidence_medium: calibrationTotals.confidence_medium,
    confidence_low: calibrationTotals.confidence_low,
    avg_score_pct: totalsAverages.avg_score_pct,
    avg_confidence_pct: totalsAverages.avg_confidence_pct,
    high_confidence_share: totalsAverages.high_confidence_share,
    by_calibration_status: totalsAverages.by_calibration_status,
    dimensions: Object.fromEntries(
      DIMENSION_KEYS.map((dim) => {
        const { count, sum } = calibrationTotals.dimensions[dim];
        return [dim, { applicable_count: count, avg_score: count === 0 ? null : roundHalfUp(sum, count) }];
      }),
    ) as InsightsCalibration["dimensions"],
    trend: grid.map((bucket_start) => {
      const bucketAcc = calibrationByBucket.get(bucket_start) ?? emptyCalibrationAccumulator();
      const bucketAverages = calibrationAverages(bucketAcc);
      return {
        bucket_start,
        granularity,
        scored_reviews: bucketAverages.scored_reviews,
        confidence_reviews: bucketAverages.confidence_reviews,
        confidence_unrecognized: bucketAverages.confidence_unrecognized,
        avg_score_pct: bucketAverages.avg_score_pct,
        avg_confidence_pct: bucketAverages.avg_confidence_pct,
        high_confidence_share: bucketAverages.high_confidence_share,
        by_calibration_status: bucketAverages.by_calibration_status,
      };
    }),
  };

  let weeklyTrend: WeekBucket[];
  let dailyTrend: DayBucket[] = [];
  if (granularity === "day") {
    const dailyRows = trendRaw as DayTrendRow[];
    const weeklyByStart = new Map<string, WeekBucket>();
    for (const row of dailyRows) {
      const week_start = mondayOf(row.day_start);
      const existing = weeklyByStart.get(week_start);
      if (existing === undefined) {
        weeklyByStart.set(week_start, { week_start, reviews: row.reviews, findings: row.findings });
      } else {
        existing.reviews += row.reviews;
        existing.findings += row.findings;
      }
    }
    weeklyTrend = [...weeklyByStart.values()].sort((a, b) =>
      a.week_start < b.week_start ? -1 : a.week_start > b.week_start ? 1 : 0,
    );

    const dayStarts = [
      ...new Set([...grid, ...dailyRows.map((row) => row.day_start)]),
    ].sort();
    const dailyBuckets = new Map(
      dayStarts.map((day_start) => [day_start, { day_start, reviews: 0, findings: 0 }]),
    );
    for (const row of dailyRows) {
      const bucket = dailyBuckets.get(row.day_start)!;
      bucket.reviews = row.reviews;
      bucket.findings = row.findings;
    }
    dailyTrend = dayStarts.map((day_start) => dailyBuckets.get(day_start)!);
  } else {
    weeklyTrend = trendRaw as WeekBucket[];
  }

  const by_merge_class: Record<MergeClass, MergeClassCounts> = {
    "must-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
    "should-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
    "may-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
    nit: { total: 0, addressed: 0, dismissed: 0, open: 0 },
  };
  let totalFindings = 0;
  let addressedCount = 0;
  let dismissedCount = 0;
  let openCount = 0;
  const addressedDurations: number[] = [];
  for (const row of lifecycleRows) {
    const count = Number(row.count);
    totalFindings += count;
    if (row.addressed_durations !== null) {
      for (const duration of JSON.parse(row.addressed_durations) as unknown[]) {
        if (typeof duration === "number" && Number.isFinite(duration)) addressedDurations.push(duration);
      }
    }
    if (row.state === "addressed") addressedCount += count;
    else if (row.state === "dismissed") dismissedCount += count;
    else if (row.state === "open") openCount += count;
    if (isMergeClass(row.merge_class)) {
      const bucket = by_merge_class[row.merge_class];
      bucket.total += count;
      if (row.state === "addressed") bucket.addressed += count;
      else if (row.state === "dismissed") bucket.dismissed += count;
      else if (row.state === "open") bucket.open += count;
    }
  }

  addressedDurations.sort((a, b) => a - b);
  let medianFixCycleMs: number | null = null;
  if (addressedDurations.length > 0) {
    const mid = Math.floor(addressedDurations.length / 2);
    medianFixCycleMs =
      addressedDurations.length % 2 === 1
        ? addressedDurations[mid]!
        : roundHalfUp(addressedDurations[mid - 1]! + addressedDurations[mid]!, 2);
  }

  let verifiedFixCount = 0;
  let nonFixDismissalCount = 0;
  let unverifiableCount = 0;
  // Null prototype so a reason such as "__proto__" cannot pollute Object.prototype.
  const unverifiableReasons: Record<string, number> = Object.create(null);
  for (const row of recheckRows) {
    const count = Number(row.count);
    if (row.disposition === "addressed") verifiedFixCount += count;
    else if (row.disposition === "dismissed") nonFixDismissalCount += count;
    else if (row.disposition === "unverifiable") {
      unverifiableCount += count;
      const reason = row.reason ?? "unknown";
      unverifiableReasons[reason] = (unverifiableReasons[reason] ?? 0) + count;
    }
  }
  const unverifiable_by_reason = Object.fromEntries(
    Object.entries(unverifiableReasons).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );

  let helpfulCount = 0;
  let falsePositiveCount = 0;
  let intentionalCount = 0;
  let noisyStyleCount = 0;
  for (const row of feedbackSignalRows) {
    const count = Number(row.count);
    if (row.key === "helpful") helpfulCount += count;
    else if (row.key === "false_positive") falsePositiveCount += count;
    else if (row.key === "intentional") intentionalCount += count;
    else if (row.key === "noisy_style") noisyStyleCount += count;
  }
  const precisionDenominator = helpfulCount + falsePositiveCount + noisyStyleCount;

  const totalCreditMicros = Number(totalCostRows[0]?.total ?? 0);
  const qualityMetrics: QualityMetrics = {
    total_findings: totalFindings,
    addressed_count: addressedCount,
    dismissed_count: dismissedCount,
    open_count: openCount,
    addressed_rate: totalFindings === 0 ? null : addressedCount / totalFindings,
    dismissal_rate: totalFindings === 0 ? null : dismissedCount / totalFindings,
    first_pass_rate:
      calibrationTotals.first_pass_reviews === 0
        ? null
        : calibrationTotals.first_pass_passed / calibrationTotals.first_pass_reviews,
    first_pass_reviews: calibrationTotals.first_pass_reviews,
    first_pass_passed: calibrationTotals.first_pass_passed,
    median_fix_cycle_ms: medianFixCycleMs,
    by_merge_class,
    verified_fix_count: verifiedFixCount,
    non_fix_dismissal_count: nonFixDismissalCount,
    unverifiable_count: unverifiableCount,
    unverifiable_by_reason,
    top_categories: categoryRows.map((row) => ({ category: String(row.category), count: Number(row.count) })),
    hotspot_files: hotspotRows.map((row) => ({
      repo: String(row.repo),
      file_path: String(row.file_path),
      total: Number(row.total),
      addressed: Number(row.addressed),
      open: Number(row.open),
      must_fix: Number(row.must_fix ?? 0),
    })),
    total_credit_micros: totalCreditMicros,
    cost_per_addressed_finding_micros:
      addressedCount === 0 ? null : Math.round(totalCreditMicros / addressedCount),
    by_bot: botRows.map((row) => {
      const total_credit_micros = Number(row.total_credit_micros);
      const addressed_findings = Number(row.addressed_findings);
      return {
        bot_id: String(row.bot_id),
        bot_name: typeof row.bot_name === "string" ? row.bot_name : null,
        bot_workspace_name: typeof row.bot_workspace_name === "string" ? row.bot_workspace_name : null,
        bot_scope: row.bot_scope === "owned" || row.bot_scope === "shared" ? row.bot_scope : null,
        reviews: Number(row.reviews),
        addressed_findings,
        total_credit_micros,
        cost_per_addressed_finding_micros:
          addressed_findings === 0 ? null : Math.round(total_credit_micros / addressed_findings),
      };
    }),
    feedback_summary: {
      total_feedback: helpfulCount + falsePositiveCount + intentionalCount + noisyStyleCount,
      helpful_count: helpfulCount,
      false_positive_count: falsePositiveCount,
      intentional_count: intentionalCount,
      noisy_style_count: noisyStyleCount,
      precision_rate: precisionDenominator === 0 ? null : helpfulCount / precisionDenominator,
      top_false_positive_categories: feedbackCategoryRows.map((row) => ({
        category: String(row.key),
        count: Number(row.count),
      })),
    },
  };

  return {
    reviewsTotal,
    findingsBySeverity,
    verdictDistribution,
    weeklyTrend,
    dailyTrend,
    repos: repoRaw.map((row) => row.repo).filter((name) => name.length > 0),
    findingsDistribution: starts.map((bucket_start) => distributionBuckets.get(bucket_start)!),
    qualityMetrics,
    calibration,
  };
}
