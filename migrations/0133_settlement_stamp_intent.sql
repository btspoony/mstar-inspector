-- 0133_settlement_stamp_intent.sql — a resumable receipt for the external write.
--
-- The head-wide claim stamp is a KV put, and KV has no compare-and-set. The
-- owning settlement pass proved ownership with a D1 read before the put, which
-- left a window: a concurrent replay could name the row's dead letter
-- (`claim-stamp-unowned`) during the awaited read/write and the late `failed`
-- put would land after the name. Eligibility alone cannot fence it, so the
-- record's owner writes a durable INTENT in one guarded D1 write, performs the
-- put inside that window, and removes the intent in the SAME batch that records
-- the proven `claim-stamp`. `deadLetterSettlement`'s stamp arm refuses to name
-- the row while ANY intent row exists, so the fence ends only after the write's
-- success is durable.
--
-- The row is a receipt, not a timeout lock: it carries the identity a later
-- pass needs to resume the exact write (the head-wide claim key and its TTL)
-- and a token that scopes every deletion to the row this pass acquired. A crash
-- leaves the receipt behind; a later pass resumes the same put (idempotent, the
-- value cannot downgrade a completed review), so a genuine pre-put crash is
-- completed instead of being named missing. Both recovery lanes keep such a row
-- selectable, which bounds this table: it only holds receipts for rows a lane
-- can still reach. `created_ms` is the acquisition time, kept as operational
-- metadata only. Additive only: no existing row is touched.
CREATE TABLE review_settlement_stamp_intents (
  attempt_id TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  claim_key TEXT NOT NULL,
  ttl_seconds INTEGER NOT NULL,
  created_ms INTEGER NOT NULL
);
