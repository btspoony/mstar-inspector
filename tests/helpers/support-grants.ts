import type { SupportGrantRow } from "../../src/dashboard/operator-store";
import type { TestD1 } from "../store/helpers";

const GRANT_INSERT_SQL = `INSERT INTO support_grants
   (id, workspace_id, operator_login, reason, granted_by, created_at, expires_at)
 VALUES (?, ?, ?, ?, ?, ?, ?)`;

/**
 * Seed one `support_grants` row with NO `support.grant.create` audit row.
 *
 * Fixtures count only the rows the code under test appends, so they must not
 * write through the console's audited create path.
 */
export async function seedSupportGrant(
  db: TestD1,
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
  await db
    .prepare(GRANT_INSERT_SQL)
    .bind(
      row.id,
      row.workspace_id,
      row.operator_login,
      row.reason,
      row.granted_by,
      row.created_at,
      row.expires_at,
    )
    .run();
  return row;
}
