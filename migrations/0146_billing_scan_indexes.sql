-- 0146_billing_scan_indexes.sql — access paths for the ledger and the two
-- scheduled scans.
--
-- 0142's consumption indexes lead with `lot_id`, and its only
-- `(workspace_id, execution_token)` index is partial to lot-less rows, so the
-- replay aggregate on every settlement could not seek ordinary consumption by
-- workspace and token. The tenant's recent-history read likewise had no
-- workspace-leading time index, so `LIMIT` capped the response size but not the
-- ledger scan or its sort.
CREATE INDEX billing_credit_entries_workspace_token
  ON billing_credit_entries(workspace_id, execution_token)
  WHERE execution_token IS NOT NULL;

CREATE INDEX billing_credit_entries_workspace_recent
  ON billing_credit_entries(workspace_id, created_at DESC, id DESC);

-- The due scan reads two disjoint bounded sets: rows never attempted (due
-- first) and retries (least recently attempted first). The old due index kept
-- every superseded row — supersession leaves `applied_at` NULL — and could not
-- serve the retry order, so a quiet tick still walked growing resolved history.
-- Both replacements exclude every resolved row.
DROP INDEX billing_deferred_events_due;

CREATE INDEX billing_deferred_events_fresh
  ON billing_deferred_events(due_at, source, source_event_id)
  WHERE applied_at IS NULL AND superseded_at IS NULL AND last_attempt_at IS NULL;

CREATE INDEX billing_deferred_events_retry
  ON billing_deferred_events(last_attempt_at, due_at, source, source_event_id)
  WHERE applied_at IS NULL AND superseded_at IS NULL AND last_attempt_at IS NOT NULL;

-- The expiry and hold janitors are global scans in deadline order; the
-- remaining credit indexes all lead with `workspace_id` and could not supply
-- that order. Both partial predicates keep resolved history out of the scan.
CREATE INDEX billing_credit_lots_expiry
  ON billing_credit_lots(expires_at, sequence, id)
  WHERE remaining_micros > 0 AND expires_at IS NOT NULL;

CREATE INDEX billing_credit_holds_expiry
  ON billing_credit_holds(expires_at, execution_token)
  WHERE status = 'active';
