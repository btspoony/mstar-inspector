-- 0161_review_event_class_once.sql — the input refusal's classified fact is
-- once per attempt (spec review-lifecycle §7.9, oversized adoption input).
--
-- The diagnostic rides the ordinary attempt-event stream, but the fact itself
-- must never be doubled: a lost reply or an overlapping retry re-issues the
-- insert while the first one may still be pending, and no read-then-insert can
-- close that window. The partial UNIQUE index makes the insert atomically
-- once-per-attempt for this ONE class; the writer's `ON CONFLICT DO NOTHING`
-- turns the second attempt into a no-op. Every other event and class keeps the
-- ordinary insert path, which this index does not constrain.
--
-- Apply-once by construction: `CREATE UNIQUE INDEX` on a table whose only
-- matching rows are this new fact's, so an existing database has nothing to
-- backfill and a replay of the writer is the intended no-op.

CREATE UNIQUE INDEX IF NOT EXISTS idx_review_events_input_refusal_once
  ON review_attempt_events (attempt_id, event, json_extract(data_json, '$.class'))
  WHERE event = 'workflow_review_classified'
    AND attempt_id IS NOT NULL
    AND json_extract(data_json, '$.class') = 'adoption_input_overflow';
