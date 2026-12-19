-- 0172_review_settlement_receipt.sql — a per-call receipt on the handoff row
-- that proves THIS guarded settlement mark updated it.
--
-- The adoption-expiry batch records a unique receipt in the same guarded UPDATE
-- as its settle-once mark, then guards its usage DELETE/UPSERT statements on
-- that receipt. A pre-existing failure row (ON CONFLICT DO NOTHING) or a stale
-- claim token leaves the receipt unmatched, so usage rows stay untouched.
--
-- Forward-only, additive: existing rows keep NULL until a guarded mark writes.
ALTER TABLE review_attempt_handoffs ADD COLUMN settlement_receipt TEXT;
