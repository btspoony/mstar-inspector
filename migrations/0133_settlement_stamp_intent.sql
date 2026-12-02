-- 0133_settlement_stamp_intent.sql — ownership that survives the external write.
--
-- The head-wide claim stamp is a KV put, and KV has no compare-and-set. The
-- owning settlement pass proved ownership with a D1 read before the put, which
-- left a window: a concurrent replay could name the row's dead letter
-- (`claim-stamp-unowned`) during the awaited read/write and the late `failed`
-- put would land after the name. Eligibility alone cannot fence it, so the pass
-- takes a durable INTENT in one guarded D1 write, performs the put inside that
-- window, and releases the intent. `deadLetterSettlement`'s stamp arm refuses to
-- name the row while a live intent exists, which is what makes the ordering
-- hold: the name cannot be written under an unfinished put, and the put cannot
-- start after a name.
--
-- The row is a transient lock, not a ledger: it exists only for the duration of
-- the write and is deleted afterwards. A crash leaves it behind; it stops
-- blocking the dead letter once it is older than `STAMP_INTENT_STALE_MS` (the
-- route's own recovery window), and a later pass takes it over, so recovery
-- needs no repair path. Additive only: no existing row is touched.
CREATE TABLE review_settlement_stamp_intents (
  attempt_id TEXT PRIMARY KEY,
  created_ms INTEGER NOT NULL
);
