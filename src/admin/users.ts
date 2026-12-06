import { NEWEST_GRANT_APPEND } from "../dashboard/operator-store";
import type { DashboardD1 } from "../dashboard/users";
import { batchCount, pageOffset, type AdminListQuery } from "./list-page";

/** One `GET /_internal_admin/api/users` row as the statement returns it. */
export type AdminUserRow = {
  login: string;
  createdAt: string;
  workspaceCount: number;
  activeGrantCount: number;
};

const SELECT_USERS = `
  SELECT u.github_login AS login,
         u.created_at   AS createdAt,
         (SELECT COUNT(*)
            FROM workspace_members m
            JOIN workspaces w ON w.id = m.workspace_id
           WHERE m.user_id = u.id AND w.deleted_at IS NULL) AS workspaceCount,
         (SELECT COUNT(*)
            FROM support_grants g
           WHERE g.operator_login = u.github_login
             AND g.expires_at > ?1
             AND ${NEWEST_GRANT_APPEND}) AS activeGrantCount
    FROM users u`;

/** `instr` on the lowercased login, never `LIKE` (D1 pattern-complexity 500). */
const searchSql = (ref: string) => `(${ref} = '' OR instr(lower(u.github_login), lower(${ref})) > 0)`;

const LIST_USERS_SQL = `${SELECT_USERS}
   WHERE ${searchSql("?2")}
   ORDER BY u.created_at DESC, u.github_login ASC
   LIMIT ?3 OFFSET ?4`;

const COUNT_USERS_SQL = `
  SELECT COUNT(*) AS n
    FROM users u
   WHERE ${searchSql("?1")}`;

/** One page of known users with their SQL-side counts, plus the matching total. */
export async function listUsers(
  db: DashboardD1,
  now: string,
  query: AdminListQuery,
): Promise<{ rows: AdminUserRow[]; total: number }> {
  const [countResult, pageResult] = await db.batch([
    db.prepare(COUNT_USERS_SQL).bind(query.q),
    db.prepare(LIST_USERS_SQL).bind(now, query.q, query.limit, pageOffset(query)),
  ]);
  return {
    rows: (pageResult?.results ?? []) as AdminUserRow[],
    total: batchCount(countResult),
  };
}
