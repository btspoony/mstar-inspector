-- 0171_review_signal_outbox_halt_codes.sql — keep deliberate halt codes out
-- of the review-signal outbox (architecture §4.4 / AC-I4).
--
-- The three 0167 triggers emit a `kind='failure'` row for every terminal
-- failure, including the deliberate halt codes in `REVIEW_HALT_CODES`
-- (`src/contracts/failure-codes.ts`): operator pause, deployment-gate block
-- and supersession. Those are not incidents and must not page the signal lane;
-- the `review_failures` rows themselves stay untouched so dashboard history
-- keeps counting them.
--
-- SQLite cannot ALTER TRIGGER, so the three triggers are dropped and recreated
-- verbatim from 0167 with one added halt-code predicate each. The literals are
-- the closed REVIEW_HALT_CODES list; a trigger cannot import TS, so the tests
-- pin drift. Any rows already queued for a halt code are drained to
-- `failed` / `halt-code-suppressed` (never deleted — 0167 keeps rows as the
-- replay source and audit trail).
--
-- Forward-only, additive.
DROP TRIGGER IF EXISTS review_signal_on_attempt_settled;
DROP TRIGGER IF EXISTS review_signal_on_settlement_dead_letter;
DROP TRIGGER IF EXISTS review_signal_on_unowned_failure;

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
  WHERE NOT EXISTS (SELECT 1 FROM review_signal_outbox o WHERE o.event_id = NEW.attempt_id)
    AND COALESCE(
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
          END, '') NOT IN ('review.paused.platform', 'review.blocked.deployment_gate', 'review.superseded.preempted');
END;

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
  WHERE NOT EXISTS (SELECT 1 FROM review_signal_outbox o WHERE o.event_id = NEW.attempt_id)
    AND COALESCE(
          (SELECT f.error_code FROM review_failures f
            WHERE f.id = NEW.attempt_id
               OR (f.track_id = NEW.attempt_id
                   AND substr(f.id, 1, length(NEW.attempt_id) + 1) <> NEW.attempt_id || ':'
                   AND f.stage NOT IN ('recheck', 'usage', 'rate-limit'))
            ORDER BY (f.id = NEW.attempt_id) DESC, f.created_at ASC LIMIT 1),
          (SELECT p.error_code FROM review_failures p WHERE p.id = NEW.attempt_id || ':parse'),
          'review.internal.unclassified'
        ) NOT IN ('review.paused.platform', 'review.blocked.deployment_gate', 'review.superseded.preempted');
END;

CREATE TRIGGER review_signal_on_unowned_failure
AFTER INSERT ON review_failures
WHEN NEW.stage <> 'maintenance_deferred'
 AND COALESCE(NEW.error_code, '') NOT IN ('review.paused.platform', 'review.blocked.deployment_gate', 'review.superseded.preempted')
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

UPDATE review_signal_outbox
   SET state = 'failed',
       last_error = 'halt-code-suppressed',
       sent_ms = NULL
 WHERE state = 'pending'
   AND cause IN ('review.paused.platform', 'review.blocked.deployment_gate', 'review.superseded.preempted');
