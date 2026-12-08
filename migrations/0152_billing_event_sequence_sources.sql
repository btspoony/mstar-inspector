-- 0152_billing_event_sequence_sources.sql — one ordered event stream per
-- `(workspace_id, source)`.
--
-- Version 1 ordered one tenant's events as ONE numbered stream. That made the
-- gateway, operator and system identities compete for the same position even
-- though they are independent canonical sources: a locally authored comp grant
-- between two gateway deliveries either collided with the gateway's next
-- position or made the gateway's own delivery look stale. Version 2 gives each
-- source its own contiguous stream, so `sequence` is unique and monotonic only
-- within `(workspace_id, source)` and the unique key becomes
-- `(workspace_id, source, sequence)`.
--
-- Nothing is renumbered. Every stored row keeps its exact `source`,
-- `source_event_id` and `sequence`: historical positions, gaps included, are
-- evidence. `(source, source_event_id)` stays the transport identity, so an
-- exact replay still resolves before any ordering decision.
--
-- Version 2 also makes the envelope version a stored column: history is copied
-- as version 1 and every new insert names its parsed version, so a migration
-- later in this release can tell pure version-1 history from a database that
-- already accepted version-2 events. The column changes no payload or hash.
--
-- SQLite cannot change a unique constraint, so this is the standard table
-- rebuild: create → copy → drop → re-create. The rows are copied back into a
-- table created under the FINAL name rather than into a staging table renamed
-- afterwards — a rename does not clear the deferred foreign-key violation that
-- the parent's implicit DELETE raises (verified against local D1; the copy-back
-- form applies and the FK stays enforced).
--
-- `PRAGMA foreign_keys = OFF` is the plain-SQLite half of the swap (the test
-- double runs a migration file in autocommit for this form) and is inert
-- inside a transaction, where `PRAGMA defer_foreign_keys` carries the gap
-- between DROP and the re-created parent to COMMIT. It is restored at the end
-- either way.
--
-- `billing_deferred_events` references the inbox by `(source, source_event_id)`
-- and is NOT rebuilt: its rows, its columns added by later migrations, and its
-- foreign key all survive untouched. The append-only triggers must be recreated
-- because dropping the parent drops them with it.

PRAGMA foreign_keys = OFF;
PRAGMA defer_foreign_keys = true;

CREATE TABLE billing_events_staging (
  source          TEXT    NOT NULL CHECK (source IN ('gateway', 'operator', 'system')),
  source_event_id TEXT    NOT NULL,
  workspace_id    TEXT    NOT NULL REFERENCES workspaces(id),
  sequence        INTEGER NOT NULL CHECK (sequence > 0),
  version         INTEGER NOT NULL DEFAULT 1 CHECK (version IN (1, 2)),
  type            TEXT    NOT NULL,
  occurred_at     TEXT    NOT NULL,
  effective_at    TEXT    NOT NULL,
  payload         TEXT    NOT NULL,
  payload_hash    TEXT    NOT NULL,
  outcome         TEXT    NOT NULL CHECK (outcome IN ('applied', 'ignored_stale', 'deferred')),
  received_at     TEXT    NOT NULL,
  PRIMARY KEY (source, source_event_id),
  UNIQUE (workspace_id, sequence)
);

INSERT INTO billing_events_staging (
  source, source_event_id, workspace_id, sequence, version, type, occurred_at,
  effective_at, payload, payload_hash, outcome, received_at
)
SELECT
  source, source_event_id, workspace_id, sequence, 1, type, occurred_at,
  effective_at, payload, payload_hash, outcome, received_at
FROM billing_events;

DROP TABLE billing_events;

CREATE TABLE billing_events (
  source          TEXT    NOT NULL CHECK (source IN ('gateway', 'operator', 'system')),
  source_event_id TEXT    NOT NULL,
  workspace_id    TEXT    NOT NULL REFERENCES workspaces(id),
  sequence        INTEGER NOT NULL CHECK (sequence > 0),
  version         INTEGER NOT NULL DEFAULT 1 CHECK (version IN (1, 2)),
  type            TEXT    NOT NULL,
  occurred_at     TEXT    NOT NULL,
  effective_at    TEXT    NOT NULL,
  payload         TEXT    NOT NULL,
  payload_hash    TEXT    NOT NULL,
  outcome         TEXT    NOT NULL CHECK (outcome IN ('applied', 'ignored_stale', 'deferred')),
  received_at     TEXT    NOT NULL,
  PRIMARY KEY (source, source_event_id),
  UNIQUE (workspace_id, source, sequence)
);

INSERT INTO billing_events (
  source, source_event_id, workspace_id, sequence, version, type, occurred_at,
  effective_at, payload, payload_hash, outcome, received_at
)
SELECT
  source, source_event_id, workspace_id, sequence, version, type, occurred_at,
  effective_at, payload, payload_hash, outcome, received_at
FROM billing_events_staging;

DROP TABLE billing_events_staging;

CREATE TRIGGER billing_events_no_update
BEFORE UPDATE ON billing_events
BEGIN
  SELECT RAISE(ABORT, 'billing_events is append-only');
END;

CREATE TRIGGER billing_events_no_delete
BEFORE DELETE ON billing_events
BEGIN
  SELECT RAISE(ABORT, 'billing_events is append-only');
END;

-- The next free position of each LOCAL source stream. Inspector allocates
-- operator and system events itself, inside the applying batch, so a concurrent
-- delivery cannot take the position it prepared against and a failed batch
-- rolls the allocation back with it (no gap). The gateway stream is NOT here:
-- the gateway is its own allocator and its counter never enters this database,
-- so a local writer cannot consume or observe a gateway position.
--
-- Seeded only for workspaces that already carry local events, from that
-- source's own maximum. Existing positions are never rewritten; a workspace
-- with no local event gets its row lazily on the first allocation.
CREATE TABLE billing_event_sequence_counters (
  workspace_id  TEXT    NOT NULL REFERENCES workspaces(id),
  source        TEXT    NOT NULL CHECK (source IN ('operator', 'system')),
  next_sequence INTEGER NOT NULL CHECK (next_sequence BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (workspace_id, source)
);

INSERT INTO billing_event_sequence_counters (workspace_id, source, next_sequence)
SELECT workspace_id, source, MAX(sequence) + 1
  FROM billing_events
 WHERE source IN ('operator', 'system')
 GROUP BY workspace_id, source;

PRAGMA foreign_keys = ON;
