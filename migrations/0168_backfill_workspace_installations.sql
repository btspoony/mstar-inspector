-- 0168_backfill_workspace_installations.sql — re-materialise the
-- workspace-to-installation fact for every row 0158 could not see.
--
-- 0158 built `workspace_installations` out of the two relations that already
-- meant "this workspace installed this App", but it did so once, while every
-- writer still lived in `installation_repo_claims` and
-- `github_app_installations.bound_workspace_id`. Repository admission is now
-- decoupled from installation attachment: the claim table becomes a
-- rollback-only artefact with no runtime reader, so the installation facts it
-- implied must exist first. A claim written after 0158, and a legacy binding
-- whose workspace was not live at that instant, still have no fact; without
-- them the cutover would silently drop a live installation from its workspace.
--
-- Same sources, same liveness predicates as 0158, restated here instead of
-- edited there: a claim counts only for a live claiming workspace whose
-- installation is not known-removed (an ABSENT installation row still counts —
-- the claim outran the webhook), and a legacy binding only for a live bound
-- workspace on a live installation. A retired claimant contributes nothing
-- either way, so the fact can never preserve a retired workspace's installer
-- authority.
--
-- Additive and replay-safe, with no schema or data destruction: both
-- statements are `INSERT ... SELECT ... ON CONFLICT DO NOTHING` against the
-- composite key, so a repair re-runs the file without adding a row, without
-- rewriting an existing fact's `installed_at` stamp, and without touching
-- `installation_repo_claims` — rollback keeps that table exactly as it is.
--
-- Must apply AFTER 0167.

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
