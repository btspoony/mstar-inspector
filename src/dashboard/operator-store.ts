
/**
 * Closed `audit_events.action` vocabulary (free TEXT in the DDL, checked
 * here). The two `support.grant.*` rows are the console's grant maintenance:
 * the actor is the operator who wrote, the workspace is the grant's target.
 * `target.park` is the workspace manager's overlapping-claim repair — its row
 * also names the target it parked.
 */
export type SupportAuditAction =
  | "support.read"
  | "support.forbidden"
  | "support.denied"
  | "support.grant.create"
  | "support.grant.delete"
  | "target.park";

/** A `support_grants` row (migration 0029). */
export type SupportGrantRow = {
  id: string;
  workspace_id: string;
  operator_login: string;
  reason: string;
  granted_by: string;
  created_at: string;
  expires_at: string;
};

/** An `audit_events` row (migration 0029). */
export type AuditEventRow = {
  id: string;
  workspace_id: string;
  actor_login: string;
  action: SupportAuditAction;
  created_at: string;
};

type OperatorStoreStatement = {
  bind(...values: unknown[]): OperatorStoreStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run<T = Record<string, unknown>>(): Promise<{
    results: T[];
    meta: { changes: number; last_row_id: number };
  }>;
};

type OperatorStoreBatchResult = {
  results: unknown[];
  meta: { changes: number; last_row_id: number };
};

type OperatorStoreD1 = {
  prepare(query: string): OperatorStoreStatement;
  batch(statements: OperatorStoreStatement[]): Promise<OperatorStoreBatchResult[]>;
};

const GRANT_COLUMNS = `id, workspace_id, operator_login, reason, granted_by, created_at, expires_at`;

const GRANT_INSERT_SQL = `INSERT INTO support_grants
   (id, workspace_id, operator_login, reason, granted_by, created_at, expires_at)
 VALUES (?, ?, ?, ?, ?, ?, ?)`;

const AUDIT_INSERT_SQL = `INSERT INTO audit_events (id, workspace_id, actor_login, action, created_at)
   VALUES (?, ?, ?, ?, ?)`;

const AUDIT_INSERT_FROM_GRANT_SQL = `INSERT INTO audit_events (id, workspace_id, actor_login, action, created_at)
 SELECT ?, g.workspace_id, ?, ?, ? FROM support_grants g WHERE g.id = ?`;

const GRANT_PAIR_DELETE_SQL = `DELETE FROM support_grants
 WHERE workspace_id = (SELECT workspace_id FROM support_grants WHERE id = ?)
   AND operator_login = (SELECT operator_login FROM support_grants WHERE id = ?)`;

/**
 * The newest append for one (workspace, operator) — the ONE row every grant
 * read judges. `rowid` is insertion order because `created_at` is
 * caller-supplied and may tie.
 */
export const NEWEST_GRANT_APPEND = `g.rowid = (
            SELECT MAX(x.rowid) FROM support_grants x
             WHERE x.workspace_id = g.workspace_id
               AND x.operator_login = g.operator_login
          )`;

const AUDIT_COLUMNS = `id, workspace_id, actor_login, action, created_at`;

export type SupportGrantSummaryRow = {
  operator_login: string;
  reason: string;
  expires_at: string;
};

export function hasValidGrantForRefStatement(
  db: Pick<OperatorStoreD1, "prepare">,
  ref: string,
  login: string,
  now: string,
): OperatorStoreStatement {
  return db
    .prepare(
      `SELECT g.expires_at > ?1 AS live
         FROM support_grants g
         JOIN workspaces w ON w.id = g.workspace_id
        WHERE (w.slug = ?2 OR w.id = ?2) AND w.deleted_at IS NULL
          AND g.operator_login = ?3
        ORDER BY g.rowid DESC LIMIT 1`,
    )
    .bind(now, ref, login);
}

export function hasValidGrantForSoleWorkspaceStatement(
  db: Pick<OperatorStoreD1, "prepare">,
  login: string,
  now: string,
): OperatorStoreStatement {
  return db
    .prepare(
      `SELECT g.expires_at > ?1 AS live
         FROM support_grants g
         JOIN workspaces w ON w.id = g.workspace_id
        WHERE w.deleted_at IS NULL
          AND g.operator_login = ?2
        ORDER BY g.rowid DESC LIMIT 1`,
    )
    .bind(now, login);
}

export function activeSupportGrantsForRefStatement(
  db: Pick<OperatorStoreD1, "prepare">,
  ref: string,
  login: string,
  now: string,
): OperatorStoreStatement {
  return db
    .prepare(
      `SELECT g.operator_login AS operator_login, g.reason AS reason, g.expires_at AS expires_at
         FROM support_grants g
        WHERE g.expires_at > ?1
          AND g.workspace_id = (
            SELECT w.id
              FROM workspaces w
              JOIN users u ON u.github_login = ?3 COLLATE NOCASE
              JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = u.id
             WHERE (w.slug = ?2 OR w.id = ?2) AND w.deleted_at IS NULL
             LIMIT 1
          )
          AND (
            SELECT COUNT(*) FROM workspaces w2
             WHERE (w2.slug = ?2 OR w2.id = ?2) AND w2.deleted_at IS NULL
          ) = 1
          AND ${NEWEST_GRANT_APPEND}
        ORDER BY g.expires_at DESC, g.id ASC`,
    )
    .bind(now, ref, login);
}

export function activeSupportGrantsForSoleWorkspaceStatement(
  db: Pick<OperatorStoreD1, "prepare">,
  login: string,
  now: string,
): OperatorStoreStatement {
  return db
    .prepare(
      `SELECT g.operator_login AS operator_login, g.reason AS reason, g.expires_at AS expires_at
         FROM support_grants g
        WHERE g.expires_at > ?1
          AND g.workspace_id = (
            SELECT w.id
              FROM workspaces w
              JOIN users u ON u.github_login = ?2 COLLATE NOCASE
              JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = u.id
             WHERE w.deleted_at IS NULL
             LIMIT 1
          )
          AND (SELECT COUNT(*) FROM workspaces w2 WHERE w2.deleted_at IS NULL) = 1
          AND ${NEWEST_GRANT_APPEND}
        ORDER BY g.expires_at DESC, g.id ASC`,
    )
    .bind(now, login);
}

export function parseSupportGrantSummaries(
  rows: ReadonlyArray<SupportGrantSummaryRow>,
): SupportGrantSummaryRow[] {
  return rows.map((row) => ({
    operator_login: row.operator_login,
    reason: row.reason,
    expires_at: row.expires_at,
  }));
}

/**
 * Whether `login` holds an open support window on `workspaceId` — the
 * `operator-granted` half of the gate's principal classification. The lookup
 * is workspace-keyed in the WHERE clause, so a grant on another workspace can
 * never answer true here; `operator_login` matches case-insensitively through
 * the column collation.
 *
 * Exactly ONE row decides: the newest append for that (workspace, login),
 * ordered by `rowid` (insertion order — `created_at` is caller-supplied and may
 * tie). Revocation is an append, so the superseding row must be able to end a
 * window its predecessor still claims; filtering every row by `expires_at`
 * would leave the revoked grant live.
 */
export async function hasValidGrant(
  db: OperatorStoreD1,
  workspaceId: string,
  login: string,
  now: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT expires_at > ? AS live FROM support_grants
        WHERE workspace_id = ? AND operator_login = ?
        ORDER BY rowid DESC LIMIT 1`,
    )
    .bind(now, workspaceId, login)
    .first<{ live: number }>();
  return row !== null && row.live === 1;
}

/**
 * Record one grant AND its `support.grant.create` audit row in ONE `batch`
 * (one transaction) — the console's create path.
 *
 * The pair is deliberately one call: a grant that lands without its audit row
 * breaks the spec §4 invariant ("no admin action loses its audit trail"), and
 * nothing outside the transaction can detect or undo it. A failed audit append
 * aborts the batch, so the grant rolls back with it and the caller sees the
 * same failure a failed write raises.
 *
 * The audit row is ordered SECOND here because its `workspace_id` is bound from
 * the caller (`input.workspaceId`), not read back from the grant.
 */
export async function insertSupportGrantWithAudit(
  db: OperatorStoreD1,
  input: {
    workspaceId: string;
    operatorLogin: string;
    reason: string;
    grantedBy: string;
    now: string;
    expiresAt: string;
  },
): Promise<SupportGrantRow> {
  const row: SupportGrantRow = {
    id: crypto.randomUUID(),
    workspace_id: input.workspaceId,
    operator_login: input.operatorLogin,
    reason: input.reason,
    granted_by: input.grantedBy,
    created_at: input.now,
    expires_at: input.expiresAt,
  };
  await db.batch([
    db
      .prepare(GRANT_INSERT_SQL)
      .bind(
        row.id,
        row.workspace_id,
        row.operator_login,
        row.reason,
        row.granted_by,
        row.created_at,
        row.expires_at,
      ),
    db
      .prepare(AUDIT_INSERT_SQL)
      .bind(crypto.randomUUID(), row.workspace_id, input.grantedBy, "support.grant.create", input.now),
  ]);
  return row;
}

/**
 * Remove one grant's whole (workspace, operator) window AND append its
 * `support.grant.delete` audit row in ONE `batch` — the console's revoke path.
 *
 * Returns the removed row (rebuilt from the caller's `id` and the workspace the
 * audit statement read back), or null when no such grant exists: the audit
 * statement is a guarded `INSERT … SELECT` whose subquery finds nothing, so the
 * batch writes nothing at all and the caller can tell "no such id" from "wrote".
 *
 * The audit statement is ordered FIRST — it reads `support_grants` to learn the
 * workspace, which the DELETE behind it removes. Its `RETURNING workspace_id` is
 * the existence proof for the batch, so no separate read is needed.
 */
export async function deleteSupportGrantWithAudit(
  db: OperatorStoreD1,
  input: { id: string; actorLogin: string; now: string },
): Promise<{ workspaceId: string } | null> {
  const results = await db.batch([
    db
      .prepare(`${AUDIT_INSERT_FROM_GRANT_SQL} RETURNING workspace_id`)
      .bind(crypto.randomUUID(), input.actorLogin, "support.grant.delete", input.now, input.id),
    db.prepare(GRANT_PAIR_DELETE_SQL).bind(input.id, input.id),
  ]);
  const appended = results[0]?.results[0] as { workspace_id: string } | undefined;
  return appended === undefined ? null : { workspaceId: appended.workspace_id };
}

/**
 * The workspace's open support windows, longest-lived first — the members'
 * undismissable notice read. Same one-row-per-operator rule as
 * `hasValidGrant`: only the NEWEST append for each operator may raise a
 * notice, so a revocation removes the notice on the next request.
 */
export async function listActiveSupportGrants(
  db: OperatorStoreD1,
  workspaceId: string,
  now: string,
): Promise<SupportGrantRow[]> {
  const { results } = await db
    .prepare(
      `SELECT ${GRANT_COLUMNS} FROM support_grants g
        WHERE g.workspace_id = ? AND g.expires_at > ?
          AND ${NEWEST_GRANT_APPEND}
        ORDER BY expires_at DESC, id ASC`,
    )
    .bind(workspaceId, now)
    .all<SupportGrantRow>();
  return results;
}

/**
 * Every open support window across ALL workspaces, longest-lived first — the
 * console's list. Same one-row-per-(workspace, operator) rule as
 * `listActiveSupportGrants`, without the workspace filter, so one statement
 * answers the whole console table. Each row carries the workspace's own name,
 * resolved in SQL so a name never depends on a client page of workspaces.
 */
export async function listAllActiveSupportGrants(
  db: OperatorStoreD1,
  now: string,
): Promise<Array<SupportGrantRow & { workspace_name: string | null }>> {
  const { results } = await db
    .prepare(
      `SELECT g.id AS id,
              g.workspace_id AS workspace_id,
              g.operator_login AS operator_login,
              g.reason AS reason,
              g.granted_by AS granted_by,
              g.created_at AS created_at,
              g.expires_at AS expires_at,
              w.name AS workspace_name
         FROM support_grants g
         LEFT JOIN workspaces w ON w.id = g.workspace_id
        WHERE g.expires_at > ?
          AND ${NEWEST_GRANT_APPEND}
        ORDER BY g.expires_at DESC, g.id ASC`,
    )
    .bind(now)
    .all<SupportGrantRow & { workspace_name: string | null }>();
  return results;
}

/**
 * Append one audit row. Written by the workspace gate before dispatch, so the
 * row records the attempted access, not the handler's outcome.
 */
export async function insertAuditEvent(
  db: OperatorStoreD1,
  input: {
    workspaceId: string;
    actorLogin: string;
    action: SupportAuditAction;
    now: string;
  },
): Promise<AuditEventRow> {
  const row: AuditEventRow = {
    id: crypto.randomUUID(),
    workspace_id: input.workspaceId,
    actor_login: input.actorLogin,
    action: input.action,
    created_at: input.now,
  };
  await db
    .prepare(
      `INSERT INTO audit_events (id, workspace_id, actor_login, action, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(row.id, row.workspace_id, row.actor_login, row.action, row.created_at)
    .run();
  return row;
}

/**
 * The workspace's audit rows, newest first, at most `limit` of them — the
 * owner/admin read. `id` breaks the tie so a same-millisecond batch keeps a
 * stable order. A negative or non-finite `limit` would bind as SQLite's
 * "no upper bound", so the store refuses it rather than fail open.
 */
export async function listAuditEvents(
  db: OperatorStoreD1,
  workspaceId: string,
  limit: number,
): Promise<AuditEventRow[]> {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError(`listAuditEvents: limit must be a non-negative integer, got ${limit}`);
  }
  const { results } = await db
    .prepare(
      `SELECT ${AUDIT_COLUMNS} FROM audit_events
        WHERE workspace_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
    )
    .bind(workspaceId, limit)
    .all<AuditEventRow>();
  return results;
}
