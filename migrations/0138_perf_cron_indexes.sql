-- 0138_perf_cron_indexes.sql — partial/covering indexes for the Cron scans:
-- lost-reply launches, unpublished handoffs, comment-claim recovery, Check
-- reconcile, and the quota-impact preview month lookup.
--
-- Additive and idempotent (`IF NOT EXISTS`).

-- 1. Lost-reply launches: the sweep joins `review_launches` by attempt and
--    selects exactly this shape, so the partial index seeks the live launch
--    side instead of scanning every historical launch.
CREATE INDEX IF NOT EXISTS idx_review_launches_lost_reply
  ON review_launches(launched_at_ms, attempt_id)
  WHERE state = 'launched' AND result_outcome IS NULL;

-- 2. Unpublished handoffs: the route reconcile only ever scans rows that can
--    still be settled. Keyed in the selector's own ORDER BY.
CREATE INDEX IF NOT EXISTS idx_review_attempt_handoffs_unpublished
  ON review_attempt_handoffs(deadline_ms, delivery_key)
  WHERE state = 'created' AND settled_ms IS NULL AND settling_ms IS NULL
    AND settlement_dead_letter IS NULL;

-- 3. Consumed comment claims that still carry their payload: the crash window
--    the recovery lane scans, ordered by `consumed_ms`.
CREATE INDEX IF NOT EXISTS idx_comment_claim_recovery
  ON comment_trigger_claims(consumed_ms)
  WHERE state = 'consumed' AND payload_json IS NOT NULL;

-- 4. Check reconcile: open due rows (a smaller twin of idx_check_recovery —
--    terminal history is not in it), and terminal rows awaiting one late
--    correction (spec §7.9a).
CREATE INDEX IF NOT EXISTS idx_review_checks_open_due
  ON review_checks(recovery_state, next_attempt_ms, lease_until_ms)
  WHERE terminal_ms IS NULL AND recovery_state IN ('pending', 'remote-unconfirmed');

CREATE INDEX IF NOT EXISTS idx_review_checks_late_correctable
  ON review_checks(publication_id)
  WHERE terminal_ms IS NOT NULL AND recovery_state = 'remote-unconfirmed'
    AND desired = 'failure' AND observed = 'failure' AND publication_id IS NOT NULL;

-- 5. Quota preview: every workspace already bound this month, by month.
CREATE INDEX IF NOT EXISTS idx_workspace_quota_binding_month
  ON workspace_quota_binding(month, workspace_id);
