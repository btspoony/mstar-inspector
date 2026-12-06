-- The delivery-key read is unrestricted (`WHERE delivery_key = ? ORDER BY
-- ts_ms, id`) so it serves both pre-attempt rows and rows already bound to an
-- attempt. 0140's index was partial (`WHERE attempt_id IS NULL`), which SQLite
-- cannot use for that predicate; replace it with a full key-ordered index.
DROP INDEX IF EXISTS idx_review_attempt_events_delivery;
CREATE INDEX idx_review_attempt_events_delivery
  ON review_attempt_events(delivery_key, ts_ms, id);
