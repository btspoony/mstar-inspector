-- 0129_app_visibility_indexes.sql — workspace-keyed reads of an App's relations.
--
-- A workspace's visible Apps are the ones it owns (`app_workspaces`) plus the
-- ones its install state names (`app_installations`), and the App delete's
-- last-App veto asks that question in the other direction: given an App, which
-- workspaces hold it, and does each of them hold a second visible App? Both
-- probes filter on `workspace_id`, which is the SECOND column of each table's
-- primary key (`app_id` / `(github_app_id, workspace_id)`), so they scanned the
-- whole relation table once per holder. Each index leads with `workspace_id`
-- and carries the App id beside it, so the probe is answered from the index
-- alone — the same shape the owner/installer lookup already gets from the
-- primary key.
--
-- Additive: no column, no row, no default, and no read changes behaviour. A
-- table scan and an index probe return the same rows, so a database that has
-- not applied this file still answers correctly. `IF NOT EXISTS` keeps a
-- replayed run (a retried deploy, a hand-applied file) from aborting on the
-- name that already exists.
--
-- Must apply AFTER 0115, which created `app_installations`.

CREATE INDEX IF NOT EXISTS idx_app_workspaces_workspace
  ON app_workspaces(workspace_id, app_id);

CREATE INDEX IF NOT EXISTS idx_app_installations_workspace
  ON app_installations(workspace_id, github_app_id);
