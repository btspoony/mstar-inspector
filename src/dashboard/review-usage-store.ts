import type { DashboardD1 } from "./users";

/** One workspace's review totals for one UTC month. */
export type WorkspaceReviewUsage = {
  workspaceId: string;
  workspaceName: string;
  workspaceSlug: string;
  sharedReviews: number;
  ownReviews: number;
};

/**
 * The month a usage face reports: the label it shows and the half-open bounds
 * the statement binds. Both bounds are UTC, and `end` is the next month's
 * first instant, so a review stamped exactly at `end` belongs to the next
 * month — no local-time bucketing, no rolling window.
 */
export type ReviewUsageMonth = { month: string; start: string; end: string };

/** The UTC calendar month `now` falls in, as the label plus its half-open bounds. */
export function reviewUsageMonth(now: Date): ReviewUsageMonth {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const stamp = (at: Date) => at.toISOString().slice(0, 19).replace("T", " ");
  const start = stamp(new Date(Date.UTC(year, month, 1)));
  return {
    month: start.slice(0, 7),
    start,
    end: stamp(new Date(Date.UTC(year, month + 1, 1))),
  };
}

const REVIEW_USAGE_SELECT = `
  SELECT w.id   AS workspace_id,
         w.name AS workspace_name,
         w.slug AS workspace_slug,
         COALESCE(SUM(CASE WHEN r.id IS NOT NULL AND b.scope =  'shared' THEN 1 ELSE 0 END), 0) AS shared_reviews,
         COALESCE(SUM(CASE WHEN r.id IS NOT NULL AND b.scope <> 'shared' THEN 1 ELSE 0 END), 0) AS own_reviews
    FROM workspaces w
    LEFT JOIN review_targets t ON t.workspace_id = w.id
    LEFT JOIN reviews r
           ON r.target_id = t.id
          AND r.reviewed_at >= ?1 AND r.reviewed_at < ?2
    LEFT JOIN review_bots b ON b.id = t.app_id`;

const REVIEW_USAGE_GROUP_ORDER = `
   GROUP BY w.id, w.name, w.slug
   ORDER BY shared_reviews DESC, own_reviews DESC, w.name ASC, w.id ASC`;

const REVIEW_USAGE_ALL_SQL = `${REVIEW_USAGE_SELECT}
   WHERE w.deleted_at IS NULL${REVIEW_USAGE_GROUP_ORDER}`;

const REVIEW_USAGE_ONE_SQL = `${REVIEW_USAGE_SELECT}
   WHERE w.id = ?3 AND w.deleted_at IS NULL${REVIEW_USAGE_GROUP_ORDER}`;

/** `instr` on the lowercased name and slug, never `LIKE` (D1 pattern 500). */
const usageSearchSql = (ref: string) => `(${ref} = ''
        OR instr(lower(w.name), lower(${ref})) > 0
        OR instr(lower(w.slug), lower(${ref})) > 0)`;

const REVIEW_USAGE_PAGE_SQL = `${REVIEW_USAGE_SELECT}
   WHERE w.deleted_at IS NULL AND ${usageSearchSql("?3")}${REVIEW_USAGE_GROUP_ORDER}
   LIMIT ?4 OFFSET ?5`;

// The total counts live workspaces matching the query, so it reads that table
// alone: the page's review joins cannot change the number.
const REVIEW_USAGE_COUNT_SQL = `
  SELECT COUNT(*) AS n
    FROM workspaces w
   WHERE w.deleted_at IS NULL AND ${usageSearchSql("?1")}`;

const REVIEW_USAGE_BREAKDOWN_SQL = `
  SELECT
    CAST(COALESCE(SUM(CASE WHEN b.scope =  'shared' THEN -e.amount_micros ELSE 0 END), 0) AS TEXT) AS shared_credits,
    CAST(COALESCE(SUM(CASE WHEN b.scope <> 'shared' THEN -e.amount_micros ELSE 0 END), 0) AS TEXT) AS own_credits
    FROM billing_credit_entries e
    JOIN reviews r ON r.id = e.review_id
    LEFT JOIN review_targets t ON t.id = r.target_id
    LEFT JOIN review_bots b ON b.id = t.app_id
   WHERE e.workspace_id = ?3
     AND e.kind = 'consume'
     AND r.reviewed_at >= ?1 AND r.reviewed_at < ?2`;

const MAX_SAFE_MICROS = BigInt(Number.MAX_SAFE_INTEGER);

function exactUsageMicros(value: string, label: string): number {
  let micros: bigint;
  try {
    micros = BigInt(value);
  } catch {
    throw new Error(`review usage ${label} '${value}' is not an exact integer`);
  }
  if (micros < 0n || micros > MAX_SAFE_MICROS) {
    throw new Error(`review usage ${label} ${value} is outside the safe integer micro-Credit domain`);
  }
  return Number(micros);
}

/** One workspace's actual consumed ledger debits for the UTC review window. */
export type ReviewUsageBreakdown = {
  sharedCreditsMicros: number;
  ownCreditsMicros: number;
};

type ReviewUsageBreakdownRow = {
  shared_credits: string;
  own_credits: string;
};

/**
 * The month's consumed Credits, attributed by each review's target bot scope.
 * The statement sums signed ledger debits as text so a sum past the safe
 * integer domain is refused instead of rounded; values are never count × rate.
 */
export async function readReviewUsageBreakdown(
  db: DashboardD1,
  window: ReviewUsageMonth,
  workspaceId: string,
): Promise<ReviewUsageBreakdown> {
  const row = await db
    .prepare(REVIEW_USAGE_BREAKDOWN_SQL)
    .bind(window.start, window.end, workspaceId)
    .first<ReviewUsageBreakdownRow>();
  return {
    sharedCreditsMicros: exactUsageMicros(row?.shared_credits ?? "0", "sharedCreditsMicros"),
    ownCreditsMicros: exactUsageMicros(row?.own_credits ?? "0", "ownCreditsMicros"),
  };
}

type ReviewUsageRow = {
  workspace_id: string;
  workspace_name: string;
  workspace_slug: string;
  shared_reviews: number;
  own_reviews: number;
};

/**
 * The review totals of `workspaceId` for `window`, or of every live workspace
 * when it is `null`. The caller passes the id it resolved from the request; a
 * value from the path is never this parameter.
 */
export async function readReviewUsage(
  db: DashboardD1,
  window: ReviewUsageMonth,
  workspaceId: string | null,
): Promise<WorkspaceReviewUsage[]> {
  const res =
    workspaceId !== null
      ? await db
          .prepare(REVIEW_USAGE_ONE_SQL)
          .bind(window.start, window.end, workspaceId)
          .all<ReviewUsageRow>()
      : await db
          .prepare(REVIEW_USAGE_ALL_SQL)
          .bind(window.start, window.end)
          .all<ReviewUsageRow>();
  return res.results.map(mapUsageRow);
}

/** One Admin page of the month's usage; `q` matches the workspace name or slug. */
export async function readReviewUsagePage(
  db: DashboardD1,
  window: ReviewUsageMonth,
  query: { page: number; limit: number; q: string },
): Promise<{ rows: WorkspaceReviewUsage[]; total: number }> {
  const offset = (query.page - 1) * query.limit;
  const [countResult, pageResult] = await db.batch([
    db.prepare(REVIEW_USAGE_COUNT_SQL).bind(query.q),
    db
      .prepare(REVIEW_USAGE_PAGE_SQL)
      .bind(window.start, window.end, query.q, query.limit, offset),
  ]);
  const total = Number((countResult?.results[0] as { n?: number } | undefined)?.n ?? 0);
  return {
    rows: ((pageResult?.results ?? []) as ReviewUsageRow[]).map(mapUsageRow),
    total,
  };
}

function mapUsageRow(row: ReviewUsageRow): WorkspaceReviewUsage {
  return {
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    workspaceSlug: row.workspace_slug,
    sharedReviews: Number(row.shared_reviews),
    ownReviews: Number(row.own_reviews),
  };
}
