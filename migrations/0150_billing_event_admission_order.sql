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
-- History is different: version-1 rows were written under ONE numbered stream
-- per workspace, so their existing `(workspace_id, sequence)` IS the remembered
-- supersession order. The backfill restores exactly that order — never
-- `received_at`, which reorders events by the clock their sender happened to
-- stamp. `billing_events.version` (0148) records each row's envelope version, so
-- a database that already holds a version-2 row cannot be ordered this way: the
-- backfill refuses instead of guessing a mixed order. Finish the v1→v2 cutover
-- (a v1-only history) before applying this migration.
CREATE TABLE billing_event_admission_order (
  ordinal         INTEGER PRIMARY KEY AUTOINCREMENT,
  source          TEXT    NOT NULL,
  source_event_id TEXT    NOT NULL,
  workspace_id    TEXT    NOT NULL,
  UNIQUE (source, source_event_id)
);

-- The stored envelope version is the authoritative signal: 0148 copies history
-- as version 1 and every live writer names its parsed version, so any row with
-- version <> 1 means version-2 events were already accepted and their history
-- cannot be reconstructed by one workspace stream. The guard inserts one
-- sentinel row only when such a row exists, and the trigger turns it into a
-- readable refusal instead of a silent wrong order.
CREATE TRIGGER billing_event_admission_order_mixed_history
BEFORE INSERT ON billing_event_admission_order
WHEN NEW.source = 'version-2-history'
BEGIN
  SELECT RAISE(
    ABORT,
    'billing_events already holds version-2 rows: finish the v1-to-v2 cutover before 0150_billing_event_admission_order'
  );
END;

INSERT INTO billing_event_admission_order (source, source_event_id, workspace_id)
SELECT 'version-2-history', 'mixed', workspace_id
  FROM billing_events
 WHERE version <> 1
 LIMIT 1;

DROP TRIGGER billing_event_admission_order_mixed_history;

-- The version-1 order: one workspace stream. `source`/`source_event_id` only
-- break a tie no v1 database can actually contain.
INSERT INTO billing_event_admission_order (source, source_event_id, workspace_id)
SELECT source, source_event_id, workspace_id
  FROM billing_events
 ORDER BY workspace_id, sequence, source, source_event_id;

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
