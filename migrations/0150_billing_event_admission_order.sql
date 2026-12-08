-- 0150_billing_event_admission_order.sql — the transaction-serialized order in
-- which accepted events committed.
--
-- Version 2 partitions `sequence` by source, so cross-source supersession needs
-- a different total order: an operator override or a system retirement must
-- displace only the deferred periods that were already admitted when it
-- committed. `received_at` cannot prove that — it is the caller's instant, two
-- deliveries can share a millisecond, and a request that prepared first can
-- commit second.
--
-- This table records the real order. `ordinal` is assigned by the database when
-- an accepted event's applying batch inserts its row, and SQLite's
-- single-writer transaction serializes those inserts, so ordinal order is commit
-- order. One row exists per accepted event (an `applied` or `deferred` receipt);
-- an exact replay resolves from the stored identity before any write and
-- therefore allocates no new ordinal, and an `ignored_stale` receipt records no
-- admission.
--
-- Existing rows are seeded in their stored `received_at` order, the best
-- evidence history offers. That ordering is a migration input only: no new
-- event reads a caller clock to establish order again.
CREATE TABLE billing_event_admission_order (
  ordinal         INTEGER PRIMARY KEY AUTOINCREMENT,
  source          TEXT    NOT NULL,
  source_event_id TEXT    NOT NULL,
  workspace_id    TEXT    NOT NULL,
  UNIQUE (source, source_event_id)
);

INSERT INTO billing_event_admission_order (source, source_event_id, workspace_id)
SELECT source, source_event_id, workspace_id
  FROM billing_events
 ORDER BY received_at, source, source_event_id;

-- The allocation-race sentinel. A counter allocation that changed no row is a
-- lost position: the applying batch inserts `next_sequence = 0`, and this trigger
-- turns that into the one error the store treats as retryable contention. It
-- runs before the column CHECK, so the message is explicit instead of a generic
-- constraint failure, and 0 can never be a stored counter value.
CREATE TRIGGER billing_event_sequence_counters_allocation_race
BEFORE INSERT ON billing_event_sequence_counters
WHEN NEW.next_sequence = 0
BEGIN
  SELECT RAISE(ABORT, 'billing allocation race');
END;
