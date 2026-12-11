-- 0163_review_input_object_pointer.sql — the prepared review input moves out of
-- D1 and into a private R2 object; the row gains the object's key.
--
-- 0155 stored the whole prepared attempt as `workflow_input_json`. It is a
-- multi-megabyte document, so new writes put the bytes in the review-input
-- bucket under a FRESH key (`review-input/<attempt_id>/<uuid>`), and D1 keeps
-- only that key beside the admission decision (head, size, digest,
-- configuration). No writer ever reuses a key, so an object a sweep deletes can
-- never be one a later publication needs; the pointer alone proves nothing —
-- only the row, and the decision digest it carries, does.
--
-- COEXISTENCE, not replacement: deployed databases can hold real rows written by
-- 0155's inline column, so existence means EITHER column (every lane's predicate
-- states both). Those rows keep their exact bytes and are read from there until
-- the reconciler's backfill promotes them (object put, then a pointer CAS that
-- clears the inline value). A later release may drop the inline column, guarded
-- by a migration that refuses while any non-null legacy value remains.
ALTER TABLE review_attempt_handoffs ADD COLUMN workflow_input_key TEXT;

-- A publication claim fences a key BEFORE its object exists, so the orphan sweep
-- can never have selected it when the pointer lands — no matter how long the put
-- → CAS delay is. The claim is deleted by the CAS that publishes the pointer; a
-- claim whose publication never finished ages out with the same retention.
CREATE TABLE review_input_claims (
  object_key TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  created_ms INTEGER NOT NULL
);

-- Retirement walks claims in (created_ms, object_key) order: the key is the
-- tie-breaker its bounded age page resumes on, so the scan is an indexed range in
-- order with no sort.
CREATE INDEX idx_review_input_claims_created ON review_input_claims (created_ms, object_key);

-- The pointer lookups (`workflow_input_key IN (...)`, used by the orphan sweep's
-- candidate and pre-delete re-checks) must be index seeks, so this partial index
-- LEADS with the key. The release duty orders by attempt_id over final rows and
-- needs no second index: it reuses whatever the planner picks while paging.
CREATE INDEX idx_review_attempt_handoffs_input_key
  ON review_attempt_handoffs (workflow_input_key)
  WHERE workflow_input_key IS NOT NULL;

-- Where a lane's last pass stopped: `orphan` is the object sweep's key, `release`
-- the durable input-release duty's attempt id. A completed pass resets its row to
-- the empty string, so a lane that keeps failing cannot starve what follows.
CREATE TABLE review_input_sweep (
  id TEXT PRIMARY KEY,
  after_key TEXT NOT NULL
);
