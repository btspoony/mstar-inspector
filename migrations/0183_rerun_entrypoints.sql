-- 0183_rerun_entrypoints.sql — manual rerun entry points.
--
-- 1. `reviews` is rebuilt with the 0179 staging-copy recipe to add nullable
--    `rerun_request_id` and replace the table-level head UNIQUE with partial
--    unique indexes: an automatic trigger keeps one row per head, while each
--    manual rerun (`rerun_request_id IS NOT NULL`) persists its own round on
--    the same head.
-- 2. `review_rerun_claims` holds one active claim per PR head, taken before a
--    manual rerun is enqueued.
-- 3. `workspace_rerun_badge_settings` stores per-workspace public-repo badge
--    suppression (absent row = show badge).
-- 4. `pull_requests.author_login` names the PR author so the 403 refusal hint
--    can be answered without a GitHub API call.
--
-- Live `reviews` schema audited through 0182:
--   0001  table, columns, head CHECK, head table-level UNIQUE, idx_reviews_repo
--   0002  envelope CHECK
--   0005  app_id -> github_apps(id)
--   0014  idx_reviews_reviewed_at
--   0046  context_incomplete
--   0049  duration_ms
--   0050  round
--   0057  target_id -> review_targets(id), idx_reviews_target_id,
--         idx_reviews_target_reviewed_at
--   0115  app_id -> bot_id -> app_id rename cycle (final name `app_id`)
--   0125  dropped idx_reviews_bot_id, created idx_reviews_app_id
--   0135  created idx_reviews_target_pr_reviewed and idx_reviews_insights_v1,
--         dropped idx_reviews_target_id
-- Every live column, CHECK, FK and index is preserved verbatim; the dropped
-- idx_reviews_bot_id and idx_reviews_target_id are NOT re-created.
-- `findings` is the only child table referencing `reviews`
-- (`findings.review_id REFERENCES reviews(id) ON DELETE CASCADE`). D1 runs a
-- migration file inside one transaction, where `PRAGMA foreign_keys = OFF` is
-- inert: `DROP TABLE reviews` fires that cascade and empties `findings`.
-- `findings_staging` holds the rows (no FK) across the rebuild and restores
-- them after the re-created `reviews` carries the same ids; `INSERT OR IGNORE`
-- keeps the autocommit path (where the cascade did not fire) idempotent.
--
-- Enforcement stays ON inside D1's transaction, so dropping and re-inserting
-- `reviews` checks every child foreign-key column atomically. Both staging
-- tables are throwaway copy targets without PK, FK, or CHECK constraints.
-- The two secondary `findings` indexes are dropped right before
-- `DROP TABLE reviews` and recreated after the findings copy-back to keep it
-- cheap, while `idx_findings_review_id` is never dropped so the cascade scan
-- on `findings.review_id` stays O(log N). Final constraints and indexes are
-- preserved verbatim.
--
PRAGMA foreign_keys = OFF;
PRAGMA defer_foreign_keys = true;

DROP TABLE IF EXISTS findings_staging;
CREATE TABLE findings_staging (
  id          TEXT,
  review_id   TEXT NOT NULL,
  severity    TEXT NOT NULL,
  category    TEXT,
  file_path   TEXT,
  line_start  INTEGER,
  line_end    INTEGER,
  title       TEXT NOT NULL,
  body        TEXT,
  fingerprint TEXT,
  status      TEXT DEFAULT 'open'
);
INSERT INTO findings_staging (
  id, review_id, severity, category, file_path, line_start, line_end,
  title, body, fingerprint, status
)
SELECT
  id, review_id, severity, category, file_path, line_start, line_end,
  title, body, fingerprint, status
FROM findings;

DROP TABLE IF EXISTS reviews_staging;
CREATE TABLE reviews_staging (
  id                TEXT,
  installation_id   INTEGER NOT NULL,
  owner             TEXT NOT NULL,
  repo              TEXT NOT NULL,
  pr_number         INTEGER NOT NULL,
  head_sha          TEXT NOT NULL,
  base_sha          TEXT,
  reviewed_at       TEXT NOT NULL DEFAULT (datetime('now')),
  verdict           TEXT NOT NULL,
  summary_md        TEXT,
  model             TEXT,
  provider          TEXT,
  skill_version     TEXT,
  raw_output        TEXT,
  envelope          TEXT,
  app_id            TEXT,
  context_incomplete INTEGER NOT NULL DEFAULT 0,
  duration_ms       INTEGER,
  round             INTEGER,
  target_id         TEXT,
  bot_id            TEXT,
  rerun_request_id  TEXT
);

INSERT INTO reviews_staging (
  id, installation_id, owner, repo, pr_number, head_sha, base_sha, reviewed_at,
  verdict, summary_md, model, provider, skill_version, raw_output, envelope,
  app_id, context_incomplete, duration_ms, round, target_id, bot_id
)
SELECT
  id, installation_id, owner, repo, pr_number, head_sha, base_sha, reviewed_at,
  verdict, summary_md, model, provider, skill_version, raw_output, envelope,
  app_id, context_incomplete, duration_ms, round, target_id, bot_id
FROM reviews;

-- Drop the two secondary findings indexes right before the parent rebuild so
-- the findings copy-back stays cheap; idx_findings_review_id stays in place
-- so the ON DELETE CASCADE check on findings.review_id stays O(log N).
DROP INDEX IF EXISTS idx_findings_fingerprint;
DROP INDEX IF EXISTS idx_findings_severity;

DROP TABLE reviews;

CREATE TABLE reviews (
  id                TEXT PRIMARY KEY,
  installation_id   INTEGER NOT NULL,
  owner             TEXT NOT NULL,
  repo              TEXT NOT NULL,
  pr_number         INTEGER NOT NULL,
  head_sha          TEXT NOT NULL,
  base_sha          TEXT,
  reviewed_at       TEXT NOT NULL DEFAULT (datetime('now')),
  verdict           TEXT NOT NULL,
  summary_md        TEXT,
  model             TEXT,
  provider          TEXT,
  skill_version     TEXT,
  raw_output        TEXT,
  envelope          TEXT CHECK (envelope IS NULL OR json_valid(envelope)),
  app_id            TEXT REFERENCES github_apps(id),
  context_incomplete INTEGER NOT NULL DEFAULT 0,
  duration_ms       INTEGER,
  round             INTEGER,
  target_id         TEXT REFERENCES review_targets(id),
  bot_id            TEXT REFERENCES review_bots(id),
  rerun_request_id  TEXT,
  CHECK (head_sha <> '')
);

INSERT INTO reviews (
  id, installation_id, owner, repo, pr_number, head_sha, base_sha, reviewed_at,
  verdict, summary_md, model, provider, skill_version, raw_output, envelope,
  app_id, context_incomplete, duration_ms, round, target_id, bot_id
)
SELECT
  id, installation_id, owner, repo, pr_number, head_sha, base_sha, reviewed_at,
  verdict, summary_md, model, provider, skill_version, raw_output, envelope,
  app_id, context_incomplete, duration_ms, round, target_id, bot_id
FROM reviews_staging;

DROP TABLE reviews_staging;

-- Restore the child rows emptied by the cascade in D1's transaction (a no-op
-- when the autocommit path left them in place).
INSERT OR IGNORE INTO findings (
  id, review_id, severity, category, file_path, line_start, line_end,
  title, body, fingerprint, status
)
SELECT
  id, review_id, severity, category, file_path, line_start, line_end,
  title, body, fingerprint, status
FROM findings_staging;
DROP TABLE findings_staging;

-- Recreate the two deferred findings secondary indexes verbatim from 0001.
CREATE INDEX idx_findings_fingerprint ON findings (fingerprint);
CREATE INDEX idx_findings_severity ON findings (severity);

-- The six live indexes audited through 0182, re-created verbatim.
CREATE INDEX idx_reviews_repo ON reviews (owner, repo);
CREATE INDEX idx_reviews_app_id ON reviews(app_id);
CREATE INDEX idx_reviews_reviewed_at ON reviews(reviewed_at);
CREATE INDEX idx_reviews_target_reviewed_at ON reviews(target_id, reviewed_at);
CREATE INDEX idx_reviews_target_pr_reviewed
  ON reviews(target_id, owner, repo, pr_number, reviewed_at DESC);
CREATE INDEX idx_reviews_insights_v1
  ON reviews(target_id, reviewed_at, verdict, id)
  WHERE envelope IS NOT NULL;

-- One automatic-trigger row per head; manual reruns own their rerun_request_id.
CREATE UNIQUE INDEX idx_reviews_auto_head_unique
  ON reviews (installation_id, owner, repo, pr_number, head_sha)
  WHERE rerun_request_id IS NULL;
CREATE UNIQUE INDEX idx_reviews_rerun_request_unique
  ON reviews (rerun_request_id)
  WHERE rerun_request_id IS NOT NULL;
CREATE INDEX idx_reviews_head_lookup
  ON reviews (installation_id, owner, repo, pr_number, head_sha);

CREATE TABLE review_rerun_claims (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES github_apps(id),
  target_id TEXT NOT NULL REFERENCES review_targets(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL CHECK (head_sha <> ''),
  state TEXT NOT NULL CHECK (state IN ('active', 'completed', 'failed', 'superseded')),
  requested_by TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_review_rerun_claims_active_head
  ON review_rerun_claims (installation_id, owner, repo, pr_number, head_sha)
  WHERE state = 'active';
CREATE INDEX idx_review_rerun_claims_workspace
  ON review_rerun_claims (workspace_id, state);

CREATE TABLE workspace_rerun_badge_settings (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  suppress_public_repo_badge INTEGER NOT NULL DEFAULT 0 CHECK (suppress_public_repo_badge IN (0, 1)),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE pull_requests ADD COLUMN author_login TEXT;
ALTER TABLE pull_requests ADD COLUMN repo_private INTEGER;

PRAGMA foreign_keys = ON;
