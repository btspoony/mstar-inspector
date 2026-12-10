-- 0158_workspace_installations.sql — the workspace-to-installation fact.
--
-- An App installation on a GitHub Owner is a fact independent of repository
-- admission. One row says workspace W attached installation N of App A; it
-- grants NO repository — `installation_repo_claims`, the legacy
-- `bound_workspace_id` and `review_targets` still decide admission. What it
-- does grant is installation status and a place in the workspace's
-- add-repository walk, which is why it survives the removal of the workspace's
-- last repository (before this table, a claim-only workspace lost its install
-- state and chain on the next reconcile).
--
-- No foreign keys: a browser can attach an installation before the
-- `installation` webhook writes its row (the claim path proves it through the
-- App JWT), so a key to `github_app_installations` would refuse a legal write.
-- `account_login` is not copied — it is read from the installation row, the
-- single source of truth. `installed_at` is the caller's clock read, so one
-- batch stamps one instant.
--
-- `(workspace_id, app_id)` is the index every read leads with (connection
-- status, the workspace's installation ids, the orphan-state sweep). The
-- primary key ends with `workspace_id` because the installation row it names
-- is global, not per workspace.
--
-- Additive, and replay-safe as a whole file: the DDL is `IF NOT EXISTS` and
-- both backfills deduplicate against the key with `ON CONFLICT DO NOTHING`, so
-- a repair re-runs the file without adding rows.
--
-- Backfill 1 mirrors the claim branch of `installationConnectedSql`: every
-- distinct claim triple of a LIVE claiming workspace whose installation is not
-- known-removed (an ABSENT installation row still counts — the claim outran a
-- webhook). A retired claimant contributes nothing, exactly like the claim
-- branch of the orphan-state predicate, so the fact can never preserve a
-- retired workspace's installer authority.
-- Backfill 2 is the live legacy installation-wide binding, which requires a
-- live bound workspace.
--
-- Must apply AFTER 0157.

CREATE TABLE IF NOT EXISTS workspace_installations (
  app_id          TEXT    NOT NULL,
  installation_id INTEGER NOT NULL,
  workspace_id    TEXT    NOT NULL,
  installed_at    TEXT    NOT NULL,
  PRIMARY KEY (app_id, installation_id, workspace_id)
);

CREATE INDEX IF NOT EXISTS idx_workspace_installations_workspace_app
  ON workspace_installations (workspace_id, app_id);

INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
SELECT DISTINCT c.app_id, c.installation_id, c.workspace_id, strftime('%Y-%m-%d %H:%M:%f','now')
  FROM installation_repo_claims c
  JOIN workspaces cw ON cw.id = c.workspace_id AND cw.deleted_at IS NULL
 WHERE NOT EXISTS (SELECT 1 FROM github_app_installations i
                    WHERE i.app_id = c.app_id
                      AND i.installation_id = c.installation_id
                      AND i.removed_at IS NOT NULL)
ON CONFLICT DO NOTHING;

INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
SELECT i.app_id, i.installation_id, i.bound_workspace_id, strftime('%Y-%m-%d %H:%M:%f','now')
  FROM github_app_installations i
  JOIN workspaces w ON w.id = i.bound_workspace_id AND w.deleted_at IS NULL
 WHERE i.removed_at IS NULL
ON CONFLICT DO NOTHING;
