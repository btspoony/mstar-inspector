-- 0133_settlement_abandonment.sql — the delivery-scoped abandonment fact.
--
-- The head-wide claim stamp is a KV put, and KV has no compare-and-set: a
-- delayed or overlapping recovery pass that writes it could overwrite a newer
-- delivery's `1` — or a completed `done` — for the same commit. The replayer
-- therefore never writes the shared key. What a failed attempt must leave is a
-- fact about its OWN delivery: this queue message was abandoned. Admission reads
-- it to let a redelivery enqueue over a stale `1` (never over `done`), and the
-- settlement effect `claim-stamp` certifies it.
--
-- `delivery_key` is `deliveryKeyOf(payload)` — the identity the attempt's
-- handoff row carries — so the fact is scoped to one delivery, not one head. Any
-- pass may record it idempotently once the failure record is durable; it grants
-- no ownership, so there is no generation to overwrite. `created_ms` is the
-- first recorder's clock, operational metadata only. Additive only: no existing
-- row is touched.
--
-- `replacement_attach_delivery_id` is the ONE authorized replacement
-- generation: the attachment id admission queues a redelivery under (the first
-- claimant mints it, every later redelivery reads it back). It is the
-- abandonment's own fact, not a head-wide claim — a queued payload keyed by it
-- is a DIFFERENT delivery from the abandoned handoff, so the consumer starts a
-- replacement attempt once and its `created` handoff stops every duplicate from
-- paying twice.
CREATE TABLE review_settlement_abandonments (
  delivery_key TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  replacement_attach_delivery_id TEXT NULL
);
