-- 0163_review_input_object_pointer.sql — the prepared review input moves out of
-- D1 and into a private R2 object; the row gains the object's key.
--
-- 0155 stored the whole prepared attempt as `workflow_input_json`. It is a
-- multi-megabyte document, so new writes put the bytes in the review-input
-- bucket, addressed by content (`review-input/<attempt_id>/<sha256>`), and D1
-- keeps only that key beside the admission decision (head, size, digest,
-- configuration). The pointer alone proves nothing — only the row does.
--
-- COEXISTENCE, not replacement: deployed databases can hold real rows written by
-- 0155's inline column, so existence means EITHER column (every lane's predicate
-- states both). Those rows keep their exact bytes and are read from there until
-- the reconciler's backfill promotes them (object put, then a pointer CAS that
-- clears the inline value). A later release may drop the inline column, guarded
-- by a migration that refuses while any non-null legacy value remains.
ALTER TABLE review_attempt_handoffs ADD COLUMN workflow_input_key TEXT;

-- The durable release duty scans final rows that still name input; the partial
-- index keeps that scan off the settled backlog that has already been released.
CREATE INDEX idx_review_attempt_handoffs_input_release
  ON review_attempt_handoffs (attempt_id)
  WHERE workflow_input_key IS NOT NULL;

-- Where the orphan sweep resumes. A complete sweep resets it to the start.
CREATE TABLE review_input_sweep (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  after_key TEXT NOT NULL
);
