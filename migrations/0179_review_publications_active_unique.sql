-- 0179_review_publications_active_unique.sql — replace the unconditional
-- table-level UNIQUE with a partial unique index that excludes `superseded`.
--
-- A same-head republish could never stage a new row: the old
-- UNIQUE(app_id, installation_id, owner, repo, pr_number, head_sha, kind)
-- rejected every later insert for the key even after the prior row reached a
-- terminal `failed` phase. SQLite cannot drop a table-level UNIQUE, so the
-- table is rebuilt with the standard 0032/0160 staging-copy recipe: copy into
-- a staging table, drop, re-create under the FINAL name, copy back, drop the
-- staging table. Re-creating through `ALTER TABLE ... RENAME TO` is
-- deliberately NOT used — a deferred violation is not cleared by that form.
--
-- The replacement is
--   UNIQUE(app_id, installation_id, owner, repo, pr_number, head_sha, kind)
--   WHERE phase <> 'superseded'
-- which excludes ONLY `superseded`, never `failed`. A `failed` row therefore
-- stays mutually exclusive at the index layer until `stagePublication`
-- explicitly supersedes it under its live-lease and open-settlement-handoff
-- guard; there is no window in which a new row can race a still-failed row.
-- Only explicitly superseded history can coexist with a new active row, and
-- multiple superseded rows for one key are allowed.
--
-- The table shape below is the exact live schema audited through 0178:
--   0020  table, columns, CHECKs, app_id FK, idx_publication_recovery,
--         idx_publication_scope, and the table-level UNIQUE (dropped here)
--   0056/0115  app_id -> bot_id -> app_id rename cycle (final name `app_id`)
--   0088  line_dispatch_ms
--   0094  line_discovery_attempts, line_unresolvable_ms,
--         line_unresolvable_reason
--   0101  idx_review_publications_attempt_identity expression index
--   0148  publication_evidence, recovery_action, action_generation,
--         action_reason, action_ms, action_evidence_json,
--         action_evidence_digest, action_evidence_ms, action_success,
--         dispatch_state, dispatch_evidence_json, trigger_* columns and
--         their CHECKs
--   0151  send_authorized_ms, adoption_candidate_ms
-- Every column in order with its type/default/NOT NULL/CHECK, the
-- app_id -> github_apps(id) foreign key, and all three non-auto indexes are
-- preserved verbatim; no data changes. Child tables that reference
-- review_publications (review_checks, review_findings,
-- review_finding_rounds, review_threads, review_publication_trigger_actions,
-- check_recovery_owed) keep their foreign keys onto the re-created table.
--
-- D1 executes the whole file in one transaction, where `PRAGMA foreign_keys
-- = OFF` is inert and enforcement stays ON. Dropping or re-inserting the
-- parent checks every child foreign key, so each child FK column needs a
-- covering non-partial index or SQLite scans the whole child table per
-- operation and can blow D1's CPU limit on a populated database. The five
-- child FK columns below lack such an index (review_threads and
-- review_publication_trigger_actions are already covered by their own
-- indexes), so temporary indexes are created for the rebuild and dropped
-- after the copy-back; the staging table omits PK, FK, and CHECK
-- constraints because it is only a throwaway copy target.

PRAGMA foreign_keys = OFF;
PRAGMA defer_foreign_keys = true;

-- Temporary child FK indexes covering the rebuild; dropped after copy-back.
CREATE INDEX IF NOT EXISTS _mig0179_review_findings_first_pub ON review_findings(first_publication_id);
CREATE INDEX IF NOT EXISTS _mig0179_review_findings_last_pub ON review_findings(last_publication_id);
CREATE INDEX IF NOT EXISTS _mig0179_review_finding_rounds_pub ON review_finding_rounds(publication_id);
CREATE INDEX IF NOT EXISTS _mig0179_review_checks_pub ON review_checks(publication_id);
CREATE INDEX IF NOT EXISTS _mig0179_check_recovery_owed_pub ON check_recovery_owed(publication_id);

CREATE TABLE review_publications_staging (
  id TEXT,
  app_id TEXT NOT NULL,
  installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL, kind TEXT NOT NULL,
  phase TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  proof_json TEXT,
  holder TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, lease_until_ms INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_ms INTEGER,
  recovery_state TEXT NOT NULL DEFAULT 'pending',
  last_error TEXT, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
  confirmed_ms INTEGER, applied_ms INTEGER,
  line_dispatch_ms INTEGER,
  line_discovery_attempts INTEGER NOT NULL DEFAULT 0,
  line_unresolvable_ms INTEGER,
  line_unresolvable_reason TEXT,
  publication_evidence TEXT NULL,
  recovery_action TEXT NOT NULL DEFAULT 'idle',
  action_generation INTEGER NOT NULL DEFAULT 0,
  action_reason TEXT NULL,
  action_ms INTEGER NULL,
  action_evidence_json TEXT NULL,
  action_evidence_digest TEXT NULL,
  action_evidence_ms INTEGER NULL,
  action_success TEXT NULL,
  dispatch_state TEXT NOT NULL DEFAULT 'unknown',
  dispatch_evidence_json TEXT NULL,
  trigger_attempts INTEGER NOT NULL DEFAULT 0,
  trigger_max_attempts INTEGER NULL,
  trigger_action_armed INTEGER NOT NULL DEFAULT 0,
  trigger_current_id TEXT NULL,
  trigger_last_started_ms INTEGER NULL,
  trigger_next_ms INTEGER NULL,
  send_authorized_ms INTEGER NULL,
  adoption_candidate_ms INTEGER NULL
);

INSERT INTO review_publications_staging (
  id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
  payload_json, proof_json, holder, lease_epoch, lease_until_ms, attempts,
  next_attempt_ms, recovery_state, last_error, created_ms, updated_ms,
  confirmed_ms, applied_ms, line_dispatch_ms, line_discovery_attempts,
  line_unresolvable_ms, line_unresolvable_reason, publication_evidence,
  recovery_action, action_generation, action_reason, action_ms,
  action_evidence_json, action_evidence_digest, action_evidence_ms,
  action_success, dispatch_state, dispatch_evidence_json, trigger_attempts,
  trigger_max_attempts, trigger_action_armed, trigger_current_id,
  trigger_last_started_ms, trigger_next_ms, send_authorized_ms,
  adoption_candidate_ms
)
SELECT
  id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
  payload_json, proof_json, holder, lease_epoch, lease_until_ms, attempts,
  next_attempt_ms, recovery_state, last_error, created_ms, updated_ms,
  confirmed_ms, applied_ms, line_dispatch_ms, line_discovery_attempts,
  line_unresolvable_ms, line_unresolvable_reason, publication_evidence,
  recovery_action, action_generation, action_reason, action_ms,
  action_evidence_json, action_evidence_digest, action_evidence_ms,
  action_success, dispatch_state, dispatch_evidence_json, trigger_attempts,
  trigger_max_attempts, trigger_action_armed, trigger_current_id,
  trigger_last_started_ms, trigger_next_ms, send_authorized_ms,
  adoption_candidate_ms
FROM review_publications;

DROP TABLE review_publications;

CREATE TABLE review_publications (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES github_apps(id),
  installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('review','degraded')),
  phase TEXT NOT NULL CHECK(phase IN ('prepared','sending','confirmed','applied','failed','unknown','superseded')),
  payload_json TEXT NOT NULL,
  proof_json TEXT,
  holder TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, lease_until_ms INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_ms INTEGER,
  recovery_state TEXT NOT NULL DEFAULT 'pending' CHECK(recovery_state IN ('pending','done','local-error','suspended')),
  last_error TEXT, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
  confirmed_ms INTEGER, applied_ms INTEGER,
  line_dispatch_ms INTEGER,
  line_discovery_attempts INTEGER NOT NULL DEFAULT 0,
  line_unresolvable_ms INTEGER,
  line_unresolvable_reason TEXT,
  publication_evidence TEXT NULL
    CHECK (publication_evidence IS NULL OR publication_evidence IN ('published','confirmed-absent','unconfirmable')),
  recovery_action TEXT NOT NULL DEFAULT 'idle'
    CHECK (recovery_action IN ('idle','discovering','ready-to-send','sending','applying','adopted','republished','blocked')),
  action_generation INTEGER NOT NULL DEFAULT 0,
  action_reason TEXT NULL,
  action_ms INTEGER NULL,
  action_evidence_json TEXT NULL,
  action_evidence_digest TEXT NULL,
  action_evidence_ms INTEGER NULL,
  action_success TEXT NULL
    CHECK (action_success IS NULL OR action_success IN ('adopted','republished')),
  dispatch_state TEXT NOT NULL DEFAULT 'unknown'
    CHECK (dispatch_state IN ('unknown','zero-dispatch','completed','timeout','possibly-sent')),
  dispatch_evidence_json TEXT NULL,
  trigger_attempts INTEGER NOT NULL DEFAULT 0,
  trigger_max_attempts INTEGER NULL,
  trigger_action_armed INTEGER NOT NULL DEFAULT 0
    CHECK (trigger_action_armed IN (0,1)),
  trigger_current_id TEXT NULL,
  trigger_last_started_ms INTEGER NULL,
  trigger_next_ms INTEGER NULL,
  send_authorized_ms INTEGER NULL,
  adoption_candidate_ms INTEGER NULL
);

INSERT INTO review_publications (
  id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
  payload_json, proof_json, holder, lease_epoch, lease_until_ms, attempts,
  next_attempt_ms, recovery_state, last_error, created_ms, updated_ms,
  confirmed_ms, applied_ms, line_dispatch_ms, line_discovery_attempts,
  line_unresolvable_ms, line_unresolvable_reason, publication_evidence,
  recovery_action, action_generation, action_reason, action_ms,
  action_evidence_json, action_evidence_digest, action_evidence_ms,
  action_success, dispatch_state, dispatch_evidence_json, trigger_attempts,
  trigger_max_attempts, trigger_action_armed, trigger_current_id,
  trigger_last_started_ms, trigger_next_ms, send_authorized_ms,
  adoption_candidate_ms
)
SELECT
  id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
  payload_json, proof_json, holder, lease_epoch, lease_until_ms, attempts,
  next_attempt_ms, recovery_state, last_error, created_ms, updated_ms,
  confirmed_ms, applied_ms, line_dispatch_ms, line_discovery_attempts,
  line_unresolvable_ms, line_unresolvable_reason, publication_evidence,
  recovery_action, action_generation, action_reason, action_ms,
  action_evidence_json, action_evidence_digest, action_evidence_ms,
  action_success, dispatch_state, dispatch_evidence_json, trigger_attempts,
  trigger_max_attempts, trigger_action_armed, trigger_current_id,
  trigger_last_started_ms, trigger_next_ms, send_authorized_ms,
  adoption_candidate_ms
FROM review_publications_staging;

DROP TABLE review_publications_staging;

-- The copy-back is complete; drop the temporary child FK indexes.
DROP INDEX IF EXISTS _mig0179_review_findings_first_pub;
DROP INDEX IF EXISTS _mig0179_review_findings_last_pub;
DROP INDEX IF EXISTS _mig0179_review_finding_rounds_pub;
DROP INDEX IF EXISTS _mig0179_review_checks_pub;
DROP INDEX IF EXISTS _mig0179_check_recovery_owed_pub;
-- The three indexes the dropped table carried, re-created verbatim (0020, 0101).
CREATE INDEX idx_publication_recovery ON review_publications(recovery_state,next_attempt_ms,lease_until_ms);
CREATE INDEX idx_publication_scope ON review_publications(app_id,installation_id,owner,repo,pr_number,kind,phase);
CREATE INDEX idx_review_publications_attempt_identity
  ON review_publications (
    app_id,
    installation_id,
    owner,
    repo,
    pr_number,
    COALESCE(json_extract(payload_json, '$.admittedAttemptId'), json_extract(payload_json, '$.attemptId'))
  );

-- Only explicitly superseded history is outside the key; a failed row still
-- owns its key until the application supersedes it under its guard.
CREATE UNIQUE INDEX idx_publication_active_key
  ON review_publications(app_id, installation_id, owner, repo, pr_number, head_sha, kind)
  WHERE phase <> 'superseded';

PRAGMA foreign_keys = ON;
