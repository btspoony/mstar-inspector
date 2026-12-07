-- 0142_publication_recovery_action.sql — durable publication evidence, the
-- bounded recovery action, and its fences (recovery architecture §4, §9.1).
--
-- The publication row stays the identity and the source of truth. This
-- migration only adds columns and one audit relation; it never rewrites the
-- payload, proof, publication id, phase or lease epoch.
--
--   publication_evidence  the three-valued remote-publication fact, owned
--                         independently of phase/recovery_state. Persisted
--                         proof always wins on read, so a NULL is only ever
--                         "unconfirmable", never "not published".
--   recovery_action       the bounded action state. It is claimed under the
--                         same row lease, with its own monotonic generation,
--                         so a stale selector can neither send nor settle.
--   dispatch_state        the prior dispatch's quiescence evidence. Absence
--                         is certifiable only from zero-dispatch, a completed
--                         HTTP exchange, or the existing timeout/abort proof.
--   trigger_*             the explicit-user recovery budget/cooldown, kept
--                         separate from the automatic `attempts` history.
--
-- The trigger audit is append-only by contract: writers insert, nothing
-- updates or deletes a row, and one row per (publication, trigger) makes a
-- redelivered trigger idempotent.

ALTER TABLE review_publications
  ADD COLUMN publication_evidence TEXT NULL
  CHECK (publication_evidence IS NULL OR publication_evidence IN ('published','confirmed-absent','unconfirmable'));

ALTER TABLE review_publications
  ADD COLUMN recovery_action TEXT NOT NULL DEFAULT 'idle'
  CHECK (recovery_action IN ('idle','discovering','ready-to-send','sending','applying','adopted','republished','blocked'));

ALTER TABLE review_publications
  ADD COLUMN action_generation INTEGER NOT NULL DEFAULT 0;

ALTER TABLE review_publications
  ADD COLUMN action_reason TEXT NULL;

ALTER TABLE review_publications
  ADD COLUMN action_ms INTEGER NULL;

ALTER TABLE review_publications
  ADD COLUMN action_evidence_json TEXT NULL;

ALTER TABLE review_publications
  ADD COLUMN action_evidence_digest TEXT NULL;

ALTER TABLE review_publications
  ADD COLUMN action_evidence_ms INTEGER NULL;

-- The pending terminal success that the apply completion lands atomically.
ALTER TABLE review_publications
  ADD COLUMN action_success TEXT NULL
  CHECK (action_success IS NULL OR action_success IN ('adopted','republished'));

ALTER TABLE review_publications
  ADD COLUMN dispatch_state TEXT NOT NULL DEFAULT 'unknown'
  CHECK (dispatch_state IN ('unknown','zero-dispatch','completed','timeout','possibly-sent'));

ALTER TABLE review_publications
  ADD COLUMN dispatch_evidence_json TEXT NULL;

ALTER TABLE review_publications
  ADD COLUMN trigger_attempts INTEGER NOT NULL DEFAULT 0;

ALTER TABLE review_publications
  ADD COLUMN trigger_max_attempts INTEGER NULL;

ALTER TABLE review_publications
  ADD COLUMN trigger_action_armed INTEGER NOT NULL DEFAULT 0
  CHECK (trigger_action_armed IN (0,1));

ALTER TABLE review_publications
  ADD COLUMN trigger_current_id TEXT NULL;

ALTER TABLE review_publications
  ADD COLUMN trigger_last_started_ms INTEGER NULL;

ALTER TABLE review_publications
  ADD COLUMN trigger_next_ms INTEGER NULL;

-- Conservative backfill: proof alone establishes published; no row is ever
-- backfilled absent. An exhausted legacy row becomes unconfirmable + blocked,
-- which is exactly the state an accepted user trigger may re-arm.
UPDATE review_publications
   SET publication_evidence = CASE WHEN proof_json IS NOT NULL THEN 'published' ELSE 'unconfirmable' END
 WHERE publication_evidence IS NULL;

UPDATE review_publications
   SET recovery_action = 'blocked', action_reason = 'legacy-exhausted'
 WHERE recovery_state = 'local-error';

CREATE TABLE review_publication_trigger_actions (
  id TEXT PRIMARY KEY,
  publication_id TEXT NOT NULL REFERENCES review_publications(id),
  trigger_id TEXT NOT NULL, actor TEXT,
  prior_evidence TEXT, prior_recovery_state TEXT NOT NULL, prior_action TEXT NOT NULL,
  prior_reason TEXT,
  action_generation INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('armed','coalesced','deferred','refused')),
  reason TEXT, next_ms INTEGER, created_ms INTEGER NOT NULL,
  UNIQUE(publication_id,trigger_id)
);
