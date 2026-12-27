/**
 * Per-workspace public-repo rerun badge suppression (migration 0183).
 *
 * The absent-row default is `suppressPublicRepoBadge: false` (show the badge).
 * A stored row records who last changed the setting and when.
 */

export type WorkspaceRerunBadgeSettings = {
  suppressPublicRepoBadge: boolean;
};

export type SetWorkspaceRerunBadgeSettingsInput = {
  workspaceId: string;
  suppressPublicRepoBadge: boolean;
  updatedBy: string;
  updatedAt: string;
};

type RerunBadgeStatement = {
  bind(...values: unknown[]): RerunBadgeStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ meta: { changes: number } }>;
};

export type WorkspaceRerunBadgeDb = {
  prepare(query: string): RerunBadgeStatement;
};

type StoredRerunBadgeRow = {
  suppress_public_repo_badge: number;
};

const READ_SQL = `
  SELECT s.suppress_public_repo_badge
    FROM workspace_rerun_badge_settings s
    JOIN workspaces w ON w.id = s.workspace_id AND w.deleted_at IS NULL
   WHERE s.workspace_id = ?`;

const UPSERT_SQL = `
  INSERT INTO workspace_rerun_badge_settings
    (workspace_id, suppress_public_repo_badge, updated_by, updated_at)
  SELECT ?1, ?2, ?3, ?4
   WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?1 AND deleted_at IS NULL)
  ON CONFLICT (workspace_id) DO UPDATE SET
    suppress_public_repo_badge = excluded.suppress_public_repo_badge,
    updated_by = excluded.updated_by,
    updated_at = excluded.updated_at`;

/** Read a live workspace's rerun badge settings; an absent row answers `false`. */
export async function readWorkspaceRerunBadgeSettings(
  db: WorkspaceRerunBadgeDb,
  workspaceId: string,
): Promise<WorkspaceRerunBadgeSettings> {
  const row = await db.prepare(READ_SQL).bind(workspaceId).first<StoredRerunBadgeRow>();
  return { suppressPublicRepoBadge: row?.suppress_public_repo_badge === 1 };
}

/**
 * Persist a workspace's rerun badge settings. The upsert is guarded by the live
 * workspace row, so a missing or retired workspace answers `null` with no write.
 */
export async function setWorkspaceRerunBadgeSettings(
  db: WorkspaceRerunBadgeDb,
  input: SetWorkspaceRerunBadgeSettingsInput,
): Promise<WorkspaceRerunBadgeSettings | null> {
  const result = await db
    .prepare(UPSERT_SQL)
    .bind(
      input.workspaceId,
      input.suppressPublicRepoBadge ? 1 : 0,
      input.updatedBy,
      input.updatedAt,
    )
    .run();
  if (result.meta.changes === 0) return null;
  return { suppressPublicRepoBadge: input.suppressPublicRepoBadge };
}
