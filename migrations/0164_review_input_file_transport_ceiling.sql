-- 0164_review_input_file_transport_ceiling.sql — the adoption-input ceiling
-- follows the runner-input FILE transport instead of the credential stdin pipe.
--
-- `workspaces.adoption_input_max_bytes` was capped at `1302528`, derived from
-- the runner-input document crossing the sandbox exec stdin base64-encoded
-- under `MAX_EXEC_STDIN_BYTES`. The document no longer touches that pipe: the
-- review input is streamed to a sandbox file through the Sandbox SDK
-- `Files.writeFile`, while stdin carries credentials only. The binding bound is
-- therefore the documented platform file cap (`MAX_RUNNER_INPUT_FILE_BYTES`,
-- 8 MiB), less the provider-configuration reserve that still rides in the
-- document: `src/review-budget.ts` derives `WORKFLOW_INPUT_MAX_BYTES` and the
-- literal below is that constant, asserted by the migration and budget tests.
--
-- SQLite cannot ALTER a CHECK, so `workspaces` is rebuilt with the 0032 recipe
-- for a PARENT table: create the staging copy, drop, re-create under the FINAL
-- name, copy back, drop staging. The drop fires on children
-- (`app_workspaces.workspace_id REFERENCES workspaces(id)`), so the deferred
-- pragma carries that gap to the end of the migration's transaction. No row is
-- rewritten: a NULL bound still reads the ceiling, and a stored tenant bound is
-- copied as-is (all of them are below the new ceiling).

PRAGMA foreign_keys = OFF;
PRAGMA defer_foreign_keys = true;

CREATE TABLE workspaces_staging (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  max_concurrent_reviews INTEGER,
  check_min_score INTEGER
    CHECK(check_min_score BETWEEN 0 AND 100 AND check_min_score = CAST(check_min_score AS INTEGER)),
  default_review_trigger_mode TEXT NOT NULL DEFAULT 'every_push'
    CHECK (default_review_trigger_mode IN ('open','every_push','manual')),
  default_review_level TEXT
    CHECK (default_review_level IN ('quick','default','deep')),
  default_check_pass_verdicts TEXT NOT NULL DEFAULT '["ship it"]'
    CHECK (json_valid(default_check_pass_verdicts)),
  default_review_drafts INTEGER NOT NULL DEFAULT 1
    CHECK (default_review_drafts IN (0, 1)),
  default_review_enabled INTEGER NOT NULL DEFAULT 1
    CHECK (default_review_enabled IN (0, 1)),
  default_app_id TEXT REFERENCES github_apps(id),
  adoption_input_max_bytes INTEGER
    CHECK (adoption_input_max_bytes BETWEEN 1 AND 8167424
           AND adoption_input_max_bytes = CAST(adoption_input_max_bytes AS INTEGER))
);

INSERT INTO workspaces_staging (
  id, slug, name, created_by, created_at, deleted_at, max_concurrent_reviews,
  check_min_score, default_review_trigger_mode, default_review_level,
  default_check_pass_verdicts, default_review_drafts, default_review_enabled,
  default_app_id, adoption_input_max_bytes
)
SELECT
  id, slug, name, created_by, created_at, deleted_at, max_concurrent_reviews,
  check_min_score, default_review_trigger_mode, default_review_level,
  default_check_pass_verdicts, default_review_drafts, default_review_enabled,
  default_app_id, adoption_input_max_bytes
FROM workspaces;

DROP TABLE workspaces;

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  max_concurrent_reviews INTEGER,
  check_min_score INTEGER
    CHECK(check_min_score BETWEEN 0 AND 100 AND check_min_score = CAST(check_min_score AS INTEGER)),
  default_review_trigger_mode TEXT NOT NULL DEFAULT 'every_push'
    CHECK (default_review_trigger_mode IN ('open','every_push','manual')),
  default_review_level TEXT
    CHECK (default_review_level IN ('quick','default','deep')),
  default_check_pass_verdicts TEXT NOT NULL DEFAULT '["ship it"]'
    CHECK (json_valid(default_check_pass_verdicts)),
  default_review_drafts INTEGER NOT NULL DEFAULT 1
    CHECK (default_review_drafts IN (0, 1)),
  default_review_enabled INTEGER NOT NULL DEFAULT 1
    CHECK (default_review_enabled IN (0, 1)),
  default_app_id TEXT REFERENCES github_apps(id),
  adoption_input_max_bytes INTEGER
    CHECK (adoption_input_max_bytes BETWEEN 1 AND 8167424
           AND adoption_input_max_bytes = CAST(adoption_input_max_bytes AS INTEGER))
);

INSERT INTO workspaces (
  id, slug, name, created_by, created_at, deleted_at, max_concurrent_reviews,
  check_min_score, default_review_trigger_mode, default_review_level,
  default_check_pass_verdicts, default_review_drafts, default_review_enabled,
  default_app_id, adoption_input_max_bytes
)
SELECT
  id, slug, name, created_by, created_at, deleted_at, max_concurrent_reviews,
  check_min_score, default_review_trigger_mode, default_review_level,
  default_check_pass_verdicts, default_review_drafts, default_review_enabled,
  default_app_id, adoption_input_max_bytes
FROM workspaces_staging;

DROP TABLE workspaces_staging;

PRAGMA foreign_keys = ON;
