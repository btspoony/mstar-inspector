-- 0184_finding_feedback.sql — per-finding feedback and dismissal-to-rule
-- promotion metadata.
--
-- One row per (workspace, review finding) records the reviewer's signal on a
-- published finding plus a snapshot of the original finding fields needed for
-- promotion candidates. `promoted_*` columns record the rule or path-ignore
-- glob the feedback was folded into. Cascading foreign keys keep feedback
-- rows tied to live parents; no existing table is altered.

CREATE TABLE finding_feedback (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES review_targets(id) ON DELETE CASCADE,
  review_finding_id TEXT NOT NULL REFERENCES review_findings(id) ON DELETE CASCADE,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  finding_id TEXT NOT NULL,
  signal TEXT NOT NULL CHECK (signal IN ('helpful','false_positive','intentional','noisy_style')),
  note TEXT,
  category TEXT,
  file_path TEXT,
  merge_class TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  promoted_at TEXT,
  promoted_kind TEXT CHECK (promoted_kind IS NULL OR promoted_kind IN ('custom_rule','path_ignore')),
  promoted_value TEXT,
  promoted_scope TEXT CHECK (promoted_scope IS NULL OR promoted_scope IN ('workspace','target')),
  UNIQUE (workspace_id, review_finding_id)
);

CREATE INDEX idx_finding_feedback_pr ON finding_feedback (workspace_id, target_id, owner, repo, pr_number);
CREATE INDEX idx_finding_feedback_ws_signal ON finding_feedback (workspace_id, signal, created_at);
CREATE INDEX idx_finding_feedback_target ON finding_feedback (target_id, promoted_at);
