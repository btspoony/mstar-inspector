-- The attempt-correlated event log: one row per durable review-pipeline event.
-- Append-only and best-effort: the writer caps one attempt at
-- ATTEMPT_MAX_EVENTS rows (ATTEMPT_MAX_CHUNKS sandbox_output chunks) and the
-- fifteen-minute cron prunes rows older than ATTEMPT_LOG_RETENTION_DAYS.
-- `id` is commit order and breaks `ts_ms` ties; `ts` is re-derived on read.
-- `data_json` is validated where it is written; json_valid is the storage guard.
CREATE TABLE review_attempt_events (
  id                INTEGER PRIMARY KEY,
  attempt_id        TEXT,
  ts_ms             INTEGER NOT NULL,
  source            TEXT NOT NULL,
  event             TEXT NOT NULL,
  delivery_key      TEXT,
  workflow_instance TEXT,
  phase             TEXT,
  stage             TEXT,
  outcome           TEXT,
  error_code        TEXT,
  duration_ms       INTEGER,
  data_json         TEXT NOT NULL CHECK (json_valid(data_json)),
  content           TEXT
);
CREATE INDEX idx_review_attempt_events_attempt
  ON review_attempt_events(attempt_id, ts_ms, id);
CREATE INDEX idx_review_attempt_events_delivery
  ON review_attempt_events(delivery_key, id) WHERE attempt_id IS NULL;
CREATE INDEX idx_review_attempt_events_ts
  ON review_attempt_events(ts_ms);
