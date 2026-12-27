-- 0182_workspace_repo_review_rules.sql — workspace default review rules and
-- per-repository overrides.
--
-- `workspace_review_rules` holds one row of owner/admin defaults per workspace.
-- `target_review_rules` holds per-target overrides: a NULL column inherits the
-- workspace default, while explicit `""`, `"[]"`, and `"auto"` values override
-- it. No seed rows, and no ALTER on `workspaces`, `review_targets`, or
-- `review_config_override_mask`.

CREATE TABLE workspace_review_rules (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  custom_rules TEXT,
  path_ignore_globs_json TEXT NOT NULL DEFAULT '[]',
  target_branches_json TEXT NOT NULL DEFAULT '[]',
  output_language TEXT,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE target_review_rules (
  target_id TEXT PRIMARY KEY REFERENCES review_targets(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  custom_rules TEXT,
  path_ignore_globs_json TEXT,
  target_branches_json TEXT,
  output_language TEXT,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_target_review_rules_workspace ON target_review_rules (workspace_id);
