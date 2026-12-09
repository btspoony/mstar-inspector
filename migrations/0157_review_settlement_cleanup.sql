-- 0157_review_settlement_cleanup.sql — durable cleanup ownership after settlement.
-- A completed settlement used to be the last selectable fact before teardown.
-- A fault in any post-mark read, duty clear or sandbox call then orphaned the
-- retained container and admission row. cleanup_due_ms is written in the SAME
-- statement as settled_ms; a separate bounded lane claims and clears it only
-- after cleanupAttempt proves teardown/release. It never reopens settlement.
ALTER TABLE review_attempt_handoffs ADD COLUMN cleanup_due_ms INTEGER;
ALTER TABLE review_attempt_handoffs ADD COLUMN foreign_publication_id TEXT;

CREATE INDEX idx_review_attempt_handoffs_cleanup
  ON review_attempt_handoffs (cleanup_due_ms)
  WHERE cleanup_due_ms IS NOT NULL;
