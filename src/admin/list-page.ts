/**
 * The Admin console's large-table paging contract (D16): every list route
 * accepts `page`, `limit` and `q`, and answers a `pagination` envelope beside
 * its rows. Validation lives here so the four routes cannot drift.
 */

/** Rows per page when the request names no `limit`. */
export const ADMIN_LIST_LIMIT_DEFAULT = 50;

/** The largest page a caller may request; a bigger `limit` is clamped here. */
export const ADMIN_LIST_LIMIT_MAX = 200;

/** The longest accepted `q`; longer queries are a 400, never truncated. */
export const ADMIN_LIST_Q_MAX = 200;

/** One parsed list query, valid for every Admin large table. */
export type AdminListQuery = { page: number; limit: number; q: string };

export type AdminListParse =
  | { ok: true; query: AdminListQuery }
  | { ok: false; error: string };

/** The `pagination` envelope every list response carries. */
export type AdminPagination = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
};

/**
 * Parse `page` / `limit` / `q` off the request. `page` and `limit` must be
 * decimal digits; `limit` is clamped to {@link ADMIN_LIST_LIMIT_MAX}; `q` is
 * trimmed and bounded. An invalid value is refused with the sentence the 400
 * carries, so the console can show it.
 */
export function parseAdminListQuery(
  get: (name: string) => string | undefined,
): AdminListParse {
  const rawPage = get("page") ?? "1";
  if (!/^[0-9]+$/.test(rawPage)) return { ok: false, error: "page must be a positive integer" };
  const page = Number(rawPage);
  if (!Number.isSafeInteger(page) || page < 1) {
    return { ok: false, error: "page must be a positive integer" };
  }

  const rawLimit = get("limit") ?? String(ADMIN_LIST_LIMIT_DEFAULT);
  if (!/^[0-9]+$/.test(rawLimit)) return { ok: false, error: "limit must be a positive integer" };
  const requestedLimit = Number(rawLimit);
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
    return { ok: false, error: "limit must be a positive integer" };
  }

  const q = (get("q") ?? "").trim();
  if (q.length > ADMIN_LIST_Q_MAX) {
    return { ok: false, error: `q must be ${ADMIN_LIST_Q_MAX} characters or fewer` };
  }

  return {
    ok: true,
    query: { page, limit: Math.min(requestedLimit, ADMIN_LIST_LIMIT_MAX), q },
  };
}

/** The envelope for one list answer; `totalPages` is 0 when nothing matched. */
export function adminPaginationOf(query: AdminListQuery, total: number): AdminPagination {
  return {
    page: query.page,
    limit: query.limit,
    total,
    totalPages: Math.ceil(total / query.limit),
  };
}

/** The `COUNT(*) AS n` row of a batch result's first statement. */
export function batchCount(result: { results: unknown[] } | undefined): number {
  const row = result?.results[0] as { n?: number } | undefined;
  return Number(row?.n ?? 0);
}

/** The bound offset for one page under the parsed `limit`. */
export function pageOffset(query: AdminListQuery): number {
  return (query.page - 1) * query.limit;
}
