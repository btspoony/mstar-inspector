-- 0135_perf_core_indexes.sql — targeted, covering, and partial indexes for
-- multi-tenant dashboard, boot, and ledger queries, plus removal of two
-- strict-prefix indexes superseded by wider leading-column indexes.
--
-- Additive and idempotent (`IF NOT EXISTS` / `IF EXISTS`).

-- 1. Reverse user -> workspace membership lookup (avoids scanning `workspaces`).
CREATE INDEX IF NOT EXISTS idx_workspace_members_user
  ON workspace_members(user_id, workspace_id);

-- 2. Workspace-scoped App->bot mount lists and bot->App reverse lookup.
CREATE INDEX IF NOT EXISTS idx_app_install_bots_workspace
  ON app_install_bots(workspace_id, github_app_id, position);

CREATE INDEX IF NOT EXISTS idx_app_install_bots_ws_bot
  ON app_install_bots(workspace_id, bot_id, github_app_id);

-- 3. Live bound installations per workspace and unbound pending installations.
CREATE INDEX IF NOT EXISTS idx_github_app_installations_ws_live
  ON github_app_installations(bound_workspace_id, app_id, seen_at DESC)
  WHERE removed_at IS NULL AND bound_workspace_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_github_app_installations_pending
  ON github_app_installations(seen_at DESC, installation_id)
  WHERE removed_at IS NULL AND bound_workspace_id IS NULL;

-- 4. Live workspace-owned and shared review bots and shared GitHub Apps.
CREATE INDEX IF NOT EXISTS idx_review_bots_workspace
  ON review_bots(workspace_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_review_bots_shared
  ON review_bots(scope)
  WHERE scope = 'shared' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_github_apps_shared
  ON github_apps(scope)
  WHERE scope = 'shared' AND deleted_at IS NULL;

-- 5. Target-scoped PR review history and v1 envelope insights window.
CREATE INDEX IF NOT EXISTS idx_reviews_target_pr_reviewed
  ON reviews(target_id, owner, repo, pr_number, reviewed_at DESC);

CREATE INDEX IF NOT EXISTS idx_reviews_insights_v1
  ON reviews(target_id, reviewed_at, verdict, id)
  WHERE envelope IS NOT NULL;

-- 6. Target-scoped pull request list ordered by last_seen_at DESC, pr_number DESC.
CREATE INDEX IF NOT EXISTS idx_pull_requests_target_seen
  ON pull_requests(target_id, last_seen_at DESC, pr_number DESC);

-- 7. Live targets per workspace (covering subquery for tenant scope).
CREATE INDEX IF NOT EXISTS idx_review_targets_ws_live
  ON review_targets(workspace_id, id)
  WHERE deleted_at IS NULL;

-- 8. Covering workspace usage aggregation across bot_id, rp, and source.
CREATE INDEX IF NOT EXISTS idx_usage_events_ws_occurred_cover
  ON usage_events(workspace_id, occurred_at, bot_id, rp, source);

-- 9. Open findings count per target PR.
CREATE INDEX IF NOT EXISTS idx_review_findings_target_open
  ON review_findings(target_id, owner, repo, pr_number)
  WHERE state = 'open';

-- 10. Workspace audit log ordered newest-first with deterministic id tiebreaker.
CREATE INDEX IF NOT EXISTS idx_audit_events_ws_created_id
  ON audit_events(workspace_id, created_at DESC, id DESC);

-- Drop strict-prefix indexes superseded by composite leading-column indexes
-- (`idx_reviews_target_reviewed_at` / `idx_reviews_target_pr_reviewed`,
-- `idx_review_targets_app_repo` / `idx_review_targets_app_workspace`, and
-- `idx_usage_events_ws_occurred_cover` / `usage_events_workspace_occurred`).
DROP INDEX IF EXISTS idx_reviews_target_id;
DROP INDEX IF EXISTS idx_review_targets_app_id;
DROP INDEX IF EXISTS usage_events_workspace_occurred;
