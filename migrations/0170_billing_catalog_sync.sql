-- The last accepted catalog sync state: one row pins the newest accepted
-- signed catalog snapshot's generatedAt and canonical payload digest, so an
-- older snapshot is stale, an identical replay is a no-op and a same-instant
-- different snapshot is a conflict.
CREATE TABLE billing_catalog_sync (
  id             TEXT PRIMARY KEY CHECK (id = 'catalog'),
  generated_at   TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  received_at    TEXT NOT NULL
);

-- The sync state only moves forward: a concurrent writer that accepted a
-- newer snapshot cannot be rewound, and a same-instant different payload
-- cannot replace the accepted digest.
CREATE TRIGGER billing_catalog_sync_no_stale
BEFORE UPDATE ON billing_catalog_sync
WHEN NEW.generated_at < OLD.generated_at
BEGIN
  SELECT RAISE(ABORT, 'billing_catalog_sync_stale');
END;

CREATE TRIGGER billing_catalog_sync_no_conflict
BEFORE UPDATE ON billing_catalog_sync
WHEN NEW.generated_at = OLD.generated_at AND NEW.payload_digest <> OLD.payload_digest
BEGIN
  SELECT RAISE(ABORT, 'billing_catalog_sync_conflict');
END;
