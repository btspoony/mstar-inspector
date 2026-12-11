-- 0160_review_check_input_refused.sql — the `input-refused` terminal Check
-- category (spec review-lifecycle §7.9, oversized adoption input).
--
-- An adoption input above the workspace's effective bound is a DETERMINISTIC
-- refusal: nothing paid runs, and the Check must say so in its own words rather
-- than borrowing the generic infrastructure sentence. `input-refused` is that
-- category; the approved sentence stays in `TERMINAL_FAILURE_TEXT`, and the
-- measured bytes/limit/section names remain operator diagnostics only.
--
-- SQLite cannot ALTER a CHECK constraint, so the category set is widened by the
-- standard rebuild. The 0032 recipe is followed exactly: copy into a staging
-- table, drop, re-create under the FINAL name, copy back, drop the staging
-- table. Re-creating through `ALTER TABLE ... RENAME TO` is deliberately NOT
-- used — a deferred violation is not cleared by that form.
--
-- Every column, both UNIQUE constraints, all three foreign keys and the six
-- indexes are preserved verbatim; only `terminal_failure_status`'s allowed set
-- gains a member. No data changes: a row's existing category is copied as-is.
-- Requires 0126 (the last column this shape carries) and 0159 (the workspace
-- bound the refusal reads).

PRAGMA foreign_keys = OFF;
PRAGMA defer_foreign_keys = true;

CREATE TABLE review_checks_staging (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES github_apps(id), github_app_id INTEGER NOT NULL,
  installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL, triggered_by TEXT NOT NULL, action TEXT NOT NULL,
  attempt_key TEXT NOT NULL, generation INTEGER NOT NULL,
  external_id TEXT NOT NULL UNIQUE, check_run_id INTEGER,
  create_state TEXT NOT NULL CHECK(create_state IN ('not-sent','sending','known','unknown')),
  holder TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, lease_until_ms INTEGER,
  execution_deadline_ms INTEGER NOT NULL,
  desired TEXT NOT NULL CHECK(desired IN ('in_progress','success','neutral','failure')),
  desired_title TEXT, desired_summary TEXT,
  observed TEXT NOT NULL CHECK(observed IN ('unknown','in_progress','success','neutral','failure')),
  recovery_state TEXT NOT NULL CHECK(recovery_state IN ('pending','done','remote-unconfirmed','local-error','suspended')),
  publication_id TEXT REFERENCES review_publications(id),
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_ms INTEGER,
  last_error TEXT, terminal_ms INTEGER,
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
  terminalize_outcome TEXT
    CHECK (terminalize_outcome IS NULL
           OR terminalize_outcome IN ('completed', 'handed-off', 'budget-exceeded',
                                      'hook-failed', 'no-handle')),
  terminalize_elapsed_ms INTEGER,
  attach_delivery_id TEXT,
  terminal_failure_status TEXT
    CHECK (terminal_failure_status IS NULL
           OR terminal_failure_status IN ('paused', 'unknown-failure', 'budget-stop', 'cap-stop', 'input-refused')),
  terminal_dispatch_ms INTEGER,
  correction_desired TEXT
    CHECK (correction_desired IS NULL OR correction_desired IN ('success','neutral','failure')),
  correction_generation INTEGER
    CHECK ((correction_desired IS NULL) = (correction_generation IS NULL)),
  correction_dispatched_ms INTEGER,
  executor_bot_id TEXT REFERENCES review_bots(id),
  UNIQUE(attempt_key,generation)
);

INSERT INTO review_checks_staging (
  id, app_id, github_app_id, installation_id, owner, repo, pr_number, head_sha,
  triggered_by, action, attempt_key, generation, external_id, check_run_id,
  create_state, holder, lease_epoch, lease_until_ms, execution_deadline_ms,
  desired, desired_title, desired_summary, observed, recovery_state,
  publication_id, attempts, next_attempt_ms, last_error, terminal_ms,
  created_ms, updated_ms, terminalize_outcome, terminalize_elapsed_ms,
  attach_delivery_id, terminal_failure_status, terminal_dispatch_ms,
  correction_desired, correction_generation, correction_dispatched_ms,
  executor_bot_id
)
SELECT
  id, app_id, github_app_id, installation_id, owner, repo, pr_number, head_sha,
  triggered_by, action, attempt_key, generation, external_id, check_run_id,
  create_state, holder, lease_epoch, lease_until_ms, execution_deadline_ms,
  desired, desired_title, desired_summary, observed, recovery_state,
  publication_id, attempts, next_attempt_ms, last_error, terminal_ms,
  created_ms, updated_ms, terminalize_outcome, terminalize_elapsed_ms,
  attach_delivery_id, terminal_failure_status, terminal_dispatch_ms,
  correction_desired, correction_generation, correction_dispatched_ms,
  executor_bot_id
FROM review_checks;

DROP TABLE review_checks;

CREATE TABLE review_checks (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES github_apps(id), github_app_id INTEGER NOT NULL,
  installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL, triggered_by TEXT NOT NULL, action TEXT NOT NULL,
  attempt_key TEXT NOT NULL, generation INTEGER NOT NULL,
  external_id TEXT NOT NULL UNIQUE, check_run_id INTEGER,
  create_state TEXT NOT NULL CHECK(create_state IN ('not-sent','sending','known','unknown')),
  holder TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, lease_until_ms INTEGER,
  execution_deadline_ms INTEGER NOT NULL,
  desired TEXT NOT NULL CHECK(desired IN ('in_progress','success','neutral','failure')),
  desired_title TEXT, desired_summary TEXT,
  observed TEXT NOT NULL CHECK(observed IN ('unknown','in_progress','success','neutral','failure')),
  recovery_state TEXT NOT NULL CHECK(recovery_state IN ('pending','done','remote-unconfirmed','local-error','suspended')),
  publication_id TEXT REFERENCES review_publications(id),
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_ms INTEGER,
  last_error TEXT, terminal_ms INTEGER,
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
  terminalize_outcome TEXT
    CHECK (terminalize_outcome IS NULL
           OR terminalize_outcome IN ('completed', 'handed-off', 'budget-exceeded',
                                      'hook-failed', 'no-handle')),
  terminalize_elapsed_ms INTEGER,
  attach_delivery_id TEXT,
  terminal_failure_status TEXT
    CHECK (terminal_failure_status IS NULL
           OR terminal_failure_status IN ('paused', 'unknown-failure', 'budget-stop', 'cap-stop', 'input-refused')),
  terminal_dispatch_ms INTEGER,
  correction_desired TEXT
    CHECK (correction_desired IS NULL OR correction_desired IN ('success','neutral','failure')),
  correction_generation INTEGER
    CHECK ((correction_desired IS NULL) = (correction_generation IS NULL)),
  correction_dispatched_ms INTEGER,
  executor_bot_id TEXT REFERENCES review_bots(id),
  UNIQUE(attempt_key,generation)
);

INSERT INTO review_checks (
  id, app_id, github_app_id, installation_id, owner, repo, pr_number, head_sha,
  triggered_by, action, attempt_key, generation, external_id, check_run_id,
  create_state, holder, lease_epoch, lease_until_ms, execution_deadline_ms,
  desired, desired_title, desired_summary, observed, recovery_state,
  publication_id, attempts, next_attempt_ms, last_error, terminal_ms,
  created_ms, updated_ms, terminalize_outcome, terminalize_elapsed_ms,
  attach_delivery_id, terminal_failure_status, terminal_dispatch_ms,
  correction_desired, correction_generation, correction_dispatched_ms,
  executor_bot_id
)
SELECT
  id, app_id, github_app_id, installation_id, owner, repo, pr_number, head_sha,
  triggered_by, action, attempt_key, generation, external_id, check_run_id,
  create_state, holder, lease_epoch, lease_until_ms, execution_deadline_ms,
  desired, desired_title, desired_summary, observed, recovery_state,
  publication_id, attempts, next_attempt_ms, last_error, terminal_ms,
  created_ms, updated_ms, terminalize_outcome, terminalize_elapsed_ms,
  attach_delivery_id, terminal_failure_status, terminal_dispatch_ms,
  correction_desired, correction_generation, correction_dispatched_ms,
  executor_bot_id
FROM review_checks_staging;

DROP TABLE review_checks_staging;

-- The six indexes the dropped table carried, re-created verbatim (0021, 0109,
-- 0110, 0138).
CREATE UNIQUE INDEX idx_check_one_open ON review_checks(attempt_key) WHERE terminal_ms IS NULL;
CREATE INDEX idx_check_recovery ON review_checks(recovery_state,next_attempt_ms,lease_until_ms);
CREATE INDEX idx_review_checks_app_run
  ON review_checks(github_app_id, check_run_id)
  WHERE check_run_id IS NOT NULL;
CREATE INDEX idx_review_checks_open_head
  ON review_checks(app_id, head_sha)
  WHERE terminal_ms IS NULL;
CREATE INDEX idx_review_checks_open_due
  ON review_checks(recovery_state, next_attempt_ms, lease_until_ms)
  WHERE terminal_ms IS NULL AND recovery_state IN ('pending', 'remote-unconfirmed');
CREATE INDEX idx_review_checks_late_correctable
  ON review_checks(publication_id)
  WHERE terminal_ms IS NOT NULL AND recovery_state = 'remote-unconfirmed'
    AND desired = 'failure' AND observed = 'failure' AND publication_id IS NOT NULL;

PRAGMA foreign_keys = ON;
