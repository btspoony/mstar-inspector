-- 0132_settlement_dead_letter.sql — the replayer's named terminal disposition.
--
-- A settlement can owe exactly one effect no replay is allowed to write: the
-- commit's claim, when the pass never recorded its delivery-scoped abandonment
-- and the live settlement never wrote the head-wide KV claim. Such a row leaves
-- `listIncompleteSettlements` by clearing `settling_ms`, which used to record
-- no reason: nothing could say why it stopped, and nothing could select it
-- again. `settlement_dead_letter` names the reason, closed to the two arms the
-- contract allows (`check-local-abandoned`, `claim-stamp-unowned`).
--
-- The second CHECK keeps the two facts apart: a dead letter is never written
-- beside a `settled_ms` that certifies completion. Additive only: existing
-- rows keep their columns untouched, and a pre-column row reads as never
-- dead-lettered (NULL).
ALTER TABLE review_attempt_handoffs
  ADD COLUMN settlement_dead_letter TEXT NULL
  CHECK (
    settlement_dead_letter IS NULL
    OR settlement_dead_letter IN ('check-local-abandoned', 'claim-stamp-unowned')
  )
  CHECK (settlement_dead_letter IS NULL OR settled_ms IS NULL);
