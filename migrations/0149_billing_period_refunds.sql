-- 0149_billing_period_refunds.sql — a full refund of a period that has not
-- started yet is an accepted fiscal fact, not stale evidence.
--
-- A future period is admitted as a deferral and only becomes the live period
-- when its start arrives. A refund of that sale can arrive in between, and the
-- canonical inbox has nowhere to put it: the live subscription still names an
-- earlier period, so the ordinary refund path would read the delivery as one
-- describing money that no longer belongs to the live period and acknowledge it
-- `ignored_stale` — the refund would be lost and the due sweep would then grant
-- the period that was given back.
--
-- This table is that fact's home. One row records which future period was
-- given back; the same applying batch supersedes the matching deferral, so the
-- refunded period can never activate. The live period, its allowance and its
-- cumulative refunded cents are untouched, because none of them belongs to the
-- refunded sale.
--
-- Append-only: a refund already recorded is evidence. A replay of the same
-- business refund resolves against this row instead of writing a second effect.
CREATE TABLE billing_period_refunds (
  source                 TEXT    NOT NULL CHECK (source IN ('gateway', 'operator', 'system')),
  source_event_id        TEXT    NOT NULL,
  workspace_id           TEXT    NOT NULL REFERENCES workspaces(id),
  subscription_ref       TEXT    NOT NULL,
  period_start           TEXT    NOT NULL,
  refund_id              TEXT    NOT NULL,
  -- Only a full refund of a not-yet-active period has a defined outcome here;
  -- a partial one would need an activation policy this schema must not infer.
  kind                   TEXT    NOT NULL CHECK (kind = 'full'),
  cumulative_amount_cents INTEGER NOT NULL CHECK (cumulative_amount_cents >= 0),
  received_at            TEXT    NOT NULL,
  PRIMARY KEY (source, source_event_id),
  UNIQUE (workspace_id, subscription_ref, period_start, refund_id),
  FOREIGN KEY (source, source_event_id) REFERENCES billing_events(source, source_event_id)
);

-- The activation fence and the refund's own preparation read both ask for the
-- refunds of one exact period.
CREATE INDEX billing_period_refunds_period
  ON billing_period_refunds(workspace_id, subscription_ref, period_start);

CREATE TRIGGER billing_period_refunds_no_update
BEFORE UPDATE ON billing_period_refunds
BEGIN
  SELECT RAISE(ABORT, 'billing_period_refunds is append-only');
END;

CREATE TRIGGER billing_period_refunds_no_delete
BEFORE DELETE ON billing_period_refunds
BEGIN
  SELECT RAISE(ABORT, 'billing_period_refunds is append-only');
END;
