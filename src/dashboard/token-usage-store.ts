import { runD1Batch } from "../store/d1-batch";
import { dayGrid, weekGrid } from "./insights-dates";
import { clampWindow, weekBucketSql, type InsightsScope } from "./insights-store";

/**
 * The bucket columns one aggregate row carries — identical on every
 * (provider, model) row and on the `total` face, declared once so the two
 * cannot drift apart. Wire shape is snake_case and passes through the route
 * untouched, mirroring the other dashboard store leaves.
 */
export type TokenUsageTotals = {
  requests: number;
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  total: number;
  cost_usd: number;
};

/** One (provider, model) bucket of the scoped token-usage aggregate. */
export type TokenUsageBucketRow = TokenUsageTotals & { provider: string; model: string };

/** One zero-filled time bucket of the trend, carrying its own attempt count. */
export type TokenUsageTrendPoint = TokenUsageTotals & { bucket_start: string; attempts: number };

/** The window's time buckets, on the shared Insights day/week grid. */
export type TokenUsageTrend = {
  granularity: "day" | "week";
  buckets: TokenUsageTrendPoint[];
};

/** The token-usage route payload body (target and workspace scopes). */
export type TokenUsagePayload = {
  window_days: number;
  buckets: TokenUsageBucketRow[];
  total: TokenUsageTotals;
  attempts: number;
  trend: TokenUsageTrend;
};

type TokenUsageStatement = {
  bind(...values: unknown[]): TokenUsageStatement;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
};

/** Narrow D1 face the read depends on (read-only, mirrors InsightsD1). */
export type TokenUsageD1 = {
  prepare(query: string): TokenUsageStatement;
  batch?(statements: TokenUsageStatement[]): Promise<Array<{ results?: unknown[] }>>;
};

const zeroTotals = (): TokenUsageTotals => ({
  requests: 0,
  input: 0,
  cache_read: 0,
  cache_write: 0,
  output: 0,
  total: 0,
  cost_usd: 0,
});

/**
 * The tenant predicate every token query shares. Target reads bind the
 * caller-resolved target plus its workspace (both ride the rows at write
 * time, so a path-supplied workspace can never widen the read). Workspace
 * reads bind the caller's workspace through the live-target join, so a
 * deleted target's spend leaves the aggregate. A repo filter joins
 * `review_targets` and matches the LIVE target's current owner/name (NOCASE),
 * the same identity the Insights repo selector offers.
 */
function tokenScope(scope: InsightsScope, repo?: { owner: string; repo: string }) {
  const joins: string[] = [];
  const where: string[] = [];
  const binds: unknown[] = [];
  if (scope.kind === "workspace") {
    joins.push("JOIN review_targets t ON t.id = u.target_id");
    where.push("t.workspace_id = ?", "t.deleted_at IS NULL");
    binds.push(scope.workspaceId);
  } else {
    where.push("u.target_id = ?", "u.workspace_id = ?");
    binds.push(scope.targetId, scope.workspaceId);
  }
  if (repo !== undefined) {
    if (scope.kind !== "workspace") joins.push("JOIN review_targets t ON t.id = u.target_id");
    where.push("t.repo_owner = ? COLLATE NOCASE", "t.repo_name = ? COLLATE NOCASE");
    binds.push(repo.owner, repo.repo);
  }
  return { joins: joins.join(" "), where: where.join(" AND "), binds };
}

const TOTAL_COLUMNS = `u.provider AS provider,
         u.model AS model,
         SUM(u.requests) AS requests,
         SUM(u.input_tokens) AS input,
         SUM(u.cache_read_tokens) AS cache_read,
         SUM(u.cache_write_tokens) AS cache_write,
         SUM(u.output_tokens) AS output,
         SUM(u.total_tokens) AS total,
         SUM(u.cost_usd) AS cost_usd`;

/**
 * One tenant's token spend per (provider, model) plus the zero-filled
 * day/week trend for the insights window (default 30 days, clamped to 90 —
 * the same clamp and grid the insights summary applies). `occurred_at` is
 * the write-time instant (`new Date().toISOString()`), so both half-open
 * `[now - window, now)` bounds are generated as ISO-8601 UTC strings from
 * one `nowMs` and bound verbatim — a pure string comparison over the
 * production format. No live rows in the window yields an empty `buckets`
 * list, a zero total, zero attempts and an all-zero trend grid.
 *
 * `attempts` counts DISTINCT attempts, not usage rows: one attempt writes one
 * row per (provider, model), and a retry is a new attempt. The total is the
 * sum of the trend's per-bucket counts — every row of an attempt shares one
 * `occurred_at` and the writer replaces those rows atomically, so each attempt
 * lands in exactly one bucket and no second count query is needed. Buckets and
 * total keep their original shape; the trend is additive.
 */
export async function readTokenUsage(
  db: TokenUsageD1,
  scope: InsightsScope,
  options: {
    windowDays?: number;
    nowMs?: number;
    repo?: { owner: string; repo: string };
  } = {},
): Promise<TokenUsagePayload> {
  const days = clampWindow(options.windowDays);
  const nowMs = options.nowMs ?? Date.now();
  const granularity: TokenUsageTrend["granularity"] = days > 30 ? "week" : "day";
  const bucketSql = granularity === "week" ? weekBucketSql("u.occurred_at") : "date(u.occurred_at)";
  const { joins, where, binds } = tokenScope(scope, options.repo);
  const windowWhere = `${where} AND u.occurred_at >= ? AND u.occurred_at < ?`;
  const windowBinds = [
    ...binds,
    new Date(nowMs - days * 86_400_000).toISOString(),
    new Date(nowMs).toISOString(),
  ];

  const [aggregateResult, trendResult] = await runD1Batch(db, [
    db
      .prepare(
        `SELECT ${TOTAL_COLUMNS}
         FROM review_token_usage u ${joins}
         WHERE ${windowWhere}
         GROUP BY u.provider, u.model
         ORDER BY u.provider ASC, u.model ASC`,
      )
      .bind(...windowBinds),
    db
      .prepare(
        `SELECT
           ${bucketSql} AS bucket_start,
           SUM(u.requests) AS requests,
           SUM(u.input_tokens) AS input,
           SUM(u.cache_read_tokens) AS cache_read,
           SUM(u.cache_write_tokens) AS cache_write,
           SUM(u.output_tokens) AS output,
           SUM(u.total_tokens) AS total,
           SUM(u.cost_usd) AS cost_usd,
           COUNT(DISTINCT u.attempt_id) AS attempts
         FROM review_token_usage u ${joins}
         WHERE ${windowWhere}
         GROUP BY bucket_start
         ORDER BY bucket_start ASC`,
      )
      .bind(...windowBinds),
  ]);
  const aggregate = { results: aggregateResult!.results as TokenUsageBucketRow[] };
  const trendRows = { results: trendResult!.results as TokenUsageTrendPoint[] };

  // `total` and `attempts` come from the trend result set, so the displayed
  // arithmetic shares one snapshot; the provider/model aggregate only feeds
  // `buckets`.
  const total = zeroTotals();
  let attempts = 0;
  for (const bucket of trendRows.results) {
    total.requests += bucket.requests;
    total.input += bucket.input;
    total.cache_read += bucket.cache_read;
    total.cache_write += bucket.cache_write;
    total.output += bucket.output;
    total.total += bucket.total;
    total.cost_usd += bucket.cost_usd;
    attempts += bucket.attempts;
  }

  // Zero-fill the full shared grid and union observed bucket starts — the
  // clock-drift guard the findings distribution uses. Observed rows carry
  // real aggregates, so the union can only add observed buckets.
  const grid = granularity === "week" ? weekGrid(days, nowMs) : dayGrid(days, nowMs);
  const starts = [
    ...new Set([...grid, ...trendRows.results.map((row) => row.bucket_start)]),
  ].sort();
  const trendBuckets = new Map<string, TokenUsageTrendPoint>(
    starts.map((bucket_start) => [bucket_start, { bucket_start, ...zeroTotals(), attempts: 0 }]),
  );
  for (const row of trendRows.results) {
    trendBuckets.set(row.bucket_start, { ...row });
  }

  return {
    window_days: days,
    buckets: aggregate.results,
    total,
    attempts,
    trend: { granularity, buckets: starts.map((bucket_start) => trendBuckets.get(bucket_start)!) },
  };
}
