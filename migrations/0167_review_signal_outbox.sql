-- 0167_review_signal_outbox.sql — the terminal-fact outbox for review result
-- monitoring (architecture note `review-result-monitoring-architecture`
-- §4.2–§4.4).
--
-- Inspector records a review's TERMINAL fact in `review_attempt_handoffs`
-- (`settled_ms`, `settlement_dead_letter`) and in `review_failures`. This
-- migration adds one durable outbox row at those write points so the signal can
-- be POSTed later by a sweep lane, without any settlement call site having to
-- remember to write it. Three triggers own the steady-state insert; they are
-- the only `pending` writers in steady state, so every existing and future
-- settlement path is covered by the database itself.
--
-- The row is SELF-CONTAINED: cause, stage, pull request and version are
-- snapshotted at the write point, so a sender never re-reads `payload_json` and
-- keeps working after a retention runbook removes the failure rows. Rows are
-- never deleted — `sent`/`failed` are the replay source and the audit trail,
-- the same reason `comment_trigger_claims` keeps tombstones.
--
-- Invariant: a trigger must NEVER raise on a row the existing writers can
-- produce — they run inside the statement that settles a review, so a thrown
-- constraint would roll back a settlement or a failure record on the review's
-- critical path. Every value written is therefore a literal, a `COALESCE` with
-- a constant default, or a column that is already NOT NULL at its source. A row
-- that turns out malformed (`owner = ''`, `pr_number = 0`) is filed by the
-- sender as `failed` / `invalid-row`, never at the write point.
--
-- `app_version` is the APP_VERSION of the build that RESERVED the attempt
-- (bound by `reserveAttemptHandoff`) or that WROTE the failure row (bound by
-- `createFailureStore`). It is deliberately not the settling build's version: a
-- late settlement still reports the build that ran the attempt. Rows written
-- before this migration, and every backfilled signal, read as `unknown`.
--
-- Forward-only, additive: two nullable columns, one table, one index, three
-- triggers. No existing row is touched and no existing statement changes shape.
ALTER TABLE review_attempt_handoffs ADD COLUMN app_version TEXT;
ALTER TABLE review_failures ADD COLUMN app_version TEXT;

CREATE TABLE review_signal_outbox (
  -- `attempt_id`, or `'rf:' || review_failures.id` for a failure that belongs
  -- to no attempt. Producer-side idempotency key; opaque to the Console.
  event_id        TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN ('failure', 'success')),
  -- `review_failures.error_code`; NULL for success or an unclassified row.
  cause           TEXT,
  stage           TEXT,
  app_version     TEXT NOT NULL,
  -- '' only on a malformed source row; the sender refuses to post it.
  owner           TEXT NOT NULL DEFAULT '',
  repo            TEXT NOT NULL DEFAULT '',
  -- 0 only on a malformed source row.
  pr_number       INTEGER NOT NULL DEFAULT 0,
  -- '' when the checkout never resolved a sha.
  head_sha        TEXT NOT NULL DEFAULT '',
  -- `handoff.created_ms` (attempt) or the failure row's own instant.
  occurred_ms     INTEGER NOT NULL,
  -- `settled_ms` / dead-letter stamp / row instant.
  recorded_ms     INTEGER NOT NULL,
  settlement      TEXT NOT NULL CHECK (settlement IN ('settled', 'dead-lettered', 'unowned')),
  origin          TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live', 'backfill')),
  state           TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'failed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_ms INTEGER NOT NULL,
  created_ms      INTEGER NOT NULL,
  sent_ms         INTEGER,
  -- fixed token only: 'http <status> <category>' | 'network' | 'timeout'
  --   | 'unparseable-response' | 'exhausted' | 'invalid-row'
  last_error      TEXT
);

CREATE INDEX idx_review_signal_outbox_due ON review_signal_outbox (state, next_attempt_ms);

-- The settlement-record predicate, restated for a trigger (`SETTLEMENT_RECORD_EXISTS`
-- in `src/store/review-route-store.ts`): the attempt-keyed row first, else the
-- earliest row carrying the attempt's `track_id` that is neither a
-- `<attemptId>:…` sub-row nor an attribution-excluded stage (`recheck`, `usage`,
-- `rate-limit` — those rows are visible on the dashboard but are not the
-- attempt's terminal story). Cause, stage and head all read the SAME row, so a
-- publication-only success can never inherit a non-fatal row's cause, and a
-- failure row that carries the attempt's identity keeps its own head.
--
-- (1) An attempt reaches a terminal settlement: `settled_ms` moves NULL → value
-- with a terminal effect landed. A skip-only settlement writes nothing (the
-- successor delivery owns the outcome), and a dead letter never completes the
-- mark (0132), so (1) and (2) are mutually exclusive by CHECK.
--
-- `instr` replaces `json_each`: `settled_effects` is always a
-- `json_group_array` of the closed `SettlementEffect` vocabulary, so a substring
-- test is exact and avoids a table-valued function inside a trigger.
--
-- A degraded publication settles with `publication` only, but its
-- `<attemptId>:parse` row is already durable at that instant: that row is
-- FAILURE evidence, so the attempt emits `kind='failure'` with the parse row's
-- code/stage — never a success. The parse code is snapshotted here, at
-- settlement, because the later reclassify (`review.output.degraded_published`)
-- happens after this statement and must not decide the signal.
CREATE TRIGGER review_signal_on_attempt_settled
AFTER UPDATE OF settled_ms ON review_attempt_handoffs
WHEN NEW.settled_ms IS NOT NULL AND OLD.settled_ms IS NULL
 AND NEW.settlement_dead_letter IS NULL
 AND (instr(NEW.settled_effects, '"failure-row"') > 0 OR instr(NEW.settled_effects, '"publication"') > 0)
BEGIN
  INSERT INTO review_signal_outbox
    (event_id, kind, cause, stage, app_version, owner, repo, pr_number, head_sha,
     occurred_ms, recorded_ms, settlement, next_attempt_ms, created_ms)
  SELECT NEW.attempt_id,
         CASE WHEN instr(NEW.settled_effects, '"failure-row"') > 0
                   OR EXISTS (SELECT 1 FROM review_failures p WHERE p.id = NEW.attempt_id || ':parse')
              THEN 'failure' ELSE 'success' END,
         CASE WHEN instr(NEW.settled_effects, '"failure-row"') > 0
                   OR EXISTS (SELECT 1 FROM review_failures p WHERE p.id = NEW.attempt_id || ':parse')
              THEN COALESCE(
                     (SELECT f.error_code FROM review_failures f
                       WHERE f.id = NEW.attempt_id
                          OR (f.track_id = NEW.attempt_id
                              AND substr(f.id, 1, length(NEW.attempt_id) + 1) <> NEW.attempt_id || ':'
                              AND f.stage NOT IN ('recheck', 'usage', 'rate-limit'))
                       ORDER BY (f.id = NEW.attempt_id) DESC, f.created_at ASC LIMIT 1),
                     (SELECT p.error_code FROM review_failures p WHERE p.id = NEW.attempt_id || ':parse'))
         END,
         CASE WHEN instr(NEW.settled_effects, '"failure-row"') > 0
                   OR EXISTS (SELECT 1 FROM review_failures p WHERE p.id = NEW.attempt_id || ':parse')
              THEN COALESCE(
                     (SELECT f.stage FROM review_failures f
                       WHERE f.id = NEW.attempt_id
                          OR (f.track_id = NEW.attempt_id
                              AND substr(f.id, 1, length(NEW.attempt_id) + 1) <> NEW.attempt_id || ':'
                              AND f.stage NOT IN ('recheck', 'usage', 'rate-limit'))
                       ORDER BY (f.id = NEW.attempt_id) DESC, f.created_at ASC LIMIT 1),
                     (SELECT p.stage FROM review_failures p WHERE p.id = NEW.attempt_id || ':parse'))
         END,
         COALESCE(NEW.app_version, 'unknown'),
         COALESCE(lower(json_extract(NEW.payload_json, '$.owner')), ''),
         COALESCE(lower(json_extract(NEW.payload_json, '$.repo')), ''),
         COALESCE(json_extract(NEW.payload_json, '$.pr_number'), 0),
         COALESCE(
           (SELECT f.head_sha FROM review_failures f WHERE f.id = NEW.attempt_id),
           (SELECT f.head_sha FROM review_failures f
             WHERE f.track_id = NEW.attempt_id
               AND substr(f.id, 1, length(NEW.attempt_id) + 1) <> NEW.attempt_id || ':'
               AND f.stage NOT IN ('recheck', 'usage', 'rate-limit')
             ORDER BY f.created_at ASC LIMIT 1),
           (SELECT p.head_sha FROM review_failures p WHERE p.id = NEW.attempt_id || ':parse'),
           ''),
         NEW.created_ms, NEW.settled_ms, 'settled', NEW.settled_ms, NEW.settled_ms
  WHERE NOT EXISTS (SELECT 1 FROM review_signal_outbox o WHERE o.event_id = NEW.attempt_id);
END;

-- (2) Settlement dead letter: the failure record is durable, the mark can never
-- complete. `settled_ms` stays NULL, so this is the row's only terminal fact.
-- No `settled_ms IS NULL` term is repeated here: CHECK (0132) already makes (1)
-- and (2) mutually exclusive, so one attempt yields one row under either outcome.
--
-- A publication-only dead letter has no failure row to attribute: the cause
-- falls back to the closed `review.internal.unclassified` token so the sender
-- can post it (the §3.3 contract requires a cause for every failure). The three
-- stamps are clamped to the handoff's `created_ms`, because `julianday('now')`
-- has second precision and a settlement in the attempt's birth second could
-- otherwise record before it (the sender refuses `occurred_at > recorded_at`).
CREATE TRIGGER review_signal_on_settlement_dead_letter
AFTER UPDATE OF settlement_dead_letter ON review_attempt_handoffs
WHEN NEW.settlement_dead_letter IS NOT NULL AND OLD.settlement_dead_letter IS NULL
BEGIN
  INSERT INTO review_signal_outbox
    (event_id, kind, cause, stage, app_version, owner, repo, pr_number, head_sha,
     occurred_ms, recorded_ms, settlement, next_attempt_ms, created_ms)
  SELECT NEW.attempt_id, 'failure',
         COALESCE(
           (SELECT f.error_code FROM review_failures f
             WHERE f.id = NEW.attempt_id
                OR (f.track_id = NEW.attempt_id
                    AND substr(f.id, 1, length(NEW.attempt_id) + 1) <> NEW.attempt_id || ':'
                    AND f.stage NOT IN ('recheck', 'usage', 'rate-limit'))
             ORDER BY (f.id = NEW.attempt_id) DESC, f.created_at ASC LIMIT 1),
           (SELECT p.error_code FROM review_failures p WHERE p.id = NEW.attempt_id || ':parse'),
           'review.internal.unclassified'),
         (SELECT f.stage FROM review_failures f
           WHERE f.id = NEW.attempt_id
              OR (f.track_id = NEW.attempt_id
                  AND substr(f.id, 1, length(NEW.attempt_id) + 1) <> NEW.attempt_id || ':'
                  AND f.stage NOT IN ('recheck', 'usage', 'rate-limit'))
           ORDER BY (f.id = NEW.attempt_id) DESC, f.created_at ASC LIMIT 1),
         COALESCE(NEW.app_version, 'unknown'),
         COALESCE(lower(json_extract(NEW.payload_json, '$.owner')), ''),
         COALESCE(lower(json_extract(NEW.payload_json, '$.repo')), ''),
         COALESCE(json_extract(NEW.payload_json, '$.pr_number'), 0),
         COALESCE(
           (SELECT f.head_sha FROM review_failures f WHERE f.id = NEW.attempt_id),
           (SELECT f.head_sha FROM review_failures f
             WHERE f.track_id = NEW.attempt_id
               AND substr(f.id, 1, length(NEW.attempt_id) + 1) <> NEW.attempt_id || ':'
               AND f.stage NOT IN ('recheck', 'usage', 'rate-limit')
             ORDER BY f.created_at ASC LIMIT 1),
           (SELECT p.head_sha FROM review_failures p WHERE p.id = NEW.attempt_id || ':parse'),
           ''),
         NEW.created_ms,
         MAX(NEW.created_ms, CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)),
         'dead-lettered',
         MAX(NEW.created_ms, CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)),
         MAX(NEW.created_ms, CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER))
  WHERE NOT EXISTS (SELECT 1 FROM review_signal_outbox o WHERE o.event_id = NEW.attempt_id);
END;

-- (3) A failure row that belongs to no attempt: a delivery refused before any
-- attempt existed (quota, admission, platform pause, delivery refusal). The row
-- is unowned exactly when no handoff carries its id or its track id; the handoff
-- is written BEFORE the Workflow instance is created (0083), so every row
-- written inside an attempt already finds its `attempt_id` here and is owned by
-- (1)/(2) instead. `maintenance_deferred` is silent: it has its own alert lane
-- and an operator replay.
--
-- `INSERT OR IGNORE` because the same outbox id can only be written once: a
-- second catch (a retried insert of the same failure id) must not raise inside
-- the statement that records the failure.
CREATE TRIGGER review_signal_on_unowned_failure
AFTER INSERT ON review_failures
WHEN NEW.stage <> 'maintenance_deferred'
 AND NOT EXISTS (SELECT 1 FROM review_attempt_handoffs h
                  WHERE h.attempt_id = NEW.id OR h.attempt_id = NEW.track_id)
BEGIN
  INSERT OR IGNORE INTO review_signal_outbox
    (event_id, kind, cause, stage, app_version, owner, repo, pr_number, head_sha,
     occurred_ms, recorded_ms, settlement, next_attempt_ms, created_ms)
  VALUES ('rf:' || NEW.id, 'failure', NEW.error_code, NEW.stage, COALESCE(NEW.app_version, 'unknown'),
          lower(NEW.owner), lower(NEW.repo), NEW.pr_number, NEW.head_sha,
          CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER),
          CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER),
          'unowned',
          CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER),
          CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER));
END;
