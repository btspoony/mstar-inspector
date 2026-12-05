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
export type SeverityCount = { severity: string; count: number };
/** One verdict bucket of verdictDistribution. */
export type VerdictCount = { verdict: string; count: number };
/** One Monday-anchored UTC week bucket of weeklyTrend. */
export type WeekBucket = { week_start: string; reviews: number; findings: number };
/**
 * One UTC day bucket of dailyTrend (additive `daily_trend`, window-bucketing
 * contract 2026-09-20) — the day-granularity mirror of WeekBucket: the same
 * count semantics, bucketed by day.
 */
export type DayBucket = { day_start: string; reviews: number; findings: number };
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

/** The full insights aggregation shape. */
export type Insights = {
  reviewsTotal: number;
  findingsBySeverity: SeverityCount[];
  verdictDistribution: VerdictCount[];
  weeklyTrend: WeekBucket[];
  dailyTrend: DayBucket[];
  repos: string[];
  findingsDistribution: FindingsDistributionBucket[];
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
const REPO_WHERE_SQL = `r.target_id IN (
      SELECT t.id FROM review_targets t
      WHERE t.workspace_id = ? AND t.deleted_at IS NULL
        AND t.repo_owner = ? COLLATE NOCASE AND t.repo_name = ? COLLATE NOCASE)`;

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

  const tenantWhere =
    opts.kind === "workspace"
      ? "r.target_id IN (SELECT t.id FROM review_targets t WHERE t.workspace_id = ? AND t.deleted_at IS NULL)"
      : "r.target_id = ? AND EXISTS (SELECT 1 FROM review_targets t WHERE t.id = r.target_id AND t.workspace_id = ? AND t.deleted_at IS NULL)";
  const tenantBinds =
    opts.kind === "workspace"
      ? [opts.workspaceId]
      : [opts.targetId, opts.workspaceId];

  const where: string[] = [tenantWhere];
  const binds: unknown[] = [...tenantBinds];
  if (repo !== undefined && opts.kind === "workspace") {
    where.push(REPO_WHERE_SQL);
    binds.push(opts.workspaceId, repo.owner, repo.repo);
  }
  where.push(windowEraWhere);
  binds.push(windowDays);
  const whereSql = where.join(" AND ");

  type DayTrendRow = { day_start: string; reviews: number; findings: number };
  type DistributionRow = { bucket_start: string; severity: string; count: number };

  const statements: InsightsStatement[] = [
    db
      .prepare(
        `SELECT r.verdict AS verdict, COUNT(*) AS count
         FROM reviews r
         WHERE ${whereSql}
         GROUP BY r.verdict
         ORDER BY count DESC, r.verdict ASC`,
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

  const batchResults = await runD1Batch(db, statements);
  const verdictRows = batchResults[0]!.results as VerdictCount[];
  const distributionRows = batchResults[1]!.results as DistributionRow[];
  const trendRaw = batchResults[2]!.results;
  const repoRaw = includeRepos ? (batchResults[3]!.results as Array<{ repo: string }>) : [];

  const reviewsTotal = verdictRows.reduce((sum, row) => sum + Number(row.count), 0);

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

  return {
    reviewsTotal,
    findingsBySeverity,
    verdictDistribution: verdictRows,
    weeklyTrend,
    dailyTrend,
    repos: repoRaw.map((row) => row.repo).filter((name) => name.length > 0),
    findingsDistribution: starts.map((bucket_start) => distributionBuckets.get(bucket_start)!),
  };
}
