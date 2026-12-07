-- 0149_check_recovery_owed.sql — durable obligation for a Check an accepted
-- user trigger could not create or conclude itself (§7.2).
--
-- A publication retrigger must never be acknowledged silently when its Check
-- is missing, failed, uncertain or blocked: the request still owes the operator
-- a visible, actionable Check. One row per (App, trigger); M7 reads the
-- unresolved due rows, creates the Check at the authoritative head, links the
-- exact publication, and resolves the obligation without creating a duplicate.
-- `publication_id`/`head_sha` are NULLABLE: an accepted trigger whose checkout
-- could not resolve a head still owes a visible obligation, and M7 upgrades the
-- row to the exact publication once the PR head is knowable — it never guesses
-- a commit. The unique key is therefore the trigger, not the (yet unknown)
-- publication.
CREATE TABLE check_recovery_owed (
  id TEXT PRIMARY KEY,
  publication_id TEXT REFERENCES review_publications(id),
  trigger_id TEXT NOT NULL,
  app_id TEXT NOT NULL REFERENCES github_apps(id),
  installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT,
  triggered_by TEXT NOT NULL,
  action TEXT NOT NULL,
  cause TEXT NOT NULL
    CHECK (cause IN ('no-adapter','create-failed','create-uncertain','store-fault','coalesced',
                     'refused','head-unresolved','link-failed')),
  create_state TEXT NOT NULL
    CHECK (create_state IN ('not-sent','sending','known','unknown')),
  check_attempt_id TEXT,
  alert TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_ms INTEGER NOT NULL,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  resolved_ms INTEGER,
  UNIQUE (app_id, trigger_id)
);
CREATE INDEX idx_check_recovery_owed_due
  ON check_recovery_owed (resolved_ms, next_attempt_ms)
  WHERE resolved_ms IS NULL;
