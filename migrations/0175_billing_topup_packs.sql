-- 0175_billing_topup_packs.sql — runtime Top-Up pack definitions, immutable
-- price/Credit snapshots, purchase/refund state, and the widened command journal.
--
-- Pack definitions are operator-owned runtime configuration in D1: identity,
-- Credit amount, quantity limit, display order and active flag. Prices arrive
-- only through the signed Wire 1 catalog and are frozen into immutable
-- `billing_topup_catalog_versions` rows; a NULL price means the pack is not
-- sellable at that instant, never "free". `billing_topup_purchases` pins one
-- purchase to its exact pack version and tracks cumulative refunded cents per
-- Top-Up lot.
--
-- SQLite cannot widen a CHECK constraint in place, so `billing_gateway_commands`
-- is rebuilt with the copy-back form (create staging → copy → drop → create
-- final → copy back) used by 0152. All eleven existing columns and every
-- existing row survive verbatim; only the `kind` vocabulary widens.
PRAGMA foreign_keys = OFF;
PRAGMA defer_foreign_keys = true;

CREATE TABLE billing_topup_packs (
  id            TEXT    PRIMARY KEY,
  name          TEXT    NOT NULL,
  credit_micros INTEGER NOT NULL CHECK (credit_micros > 0),
  max_quantity  INTEGER NOT NULL CHECK (max_quantity BETWEEN 1 AND 100),
  sort_order    INTEGER NOT NULL DEFAULT 0,
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);

-- The default pack is seeded with fixed timestamps (the 0031 seed convention)
-- so every fresh database is byte-identical.
INSERT INTO billing_topup_packs (
  id, name, credit_micros, max_quantity, sort_order, active, created_at, updated_at
) VALUES (
  'topup_100', '100 Credits', 100000000, 10, 10, 1,
  '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z'
);

CREATE TABLE billing_topup_catalog_versions (
  id            TEXT    PRIMARY KEY,
  pack_id       TEXT    NOT NULL REFERENCES billing_topup_packs(id),
  effective_from TEXT   NOT NULL,
  price_cents   INTEGER CHECK (price_cents IS NULL OR price_cents > 0),
  credit_micros INTEGER NOT NULL CHECK (credit_micros > 0),
  max_quantity  INTEGER NOT NULL CHECK (max_quantity BETWEEN 1 AND 100),
  created_at    TEXT    NOT NULL,
  UNIQUE (pack_id, effective_from)
);

CREATE TRIGGER billing_topup_catalog_versions_no_update
BEFORE UPDATE ON billing_topup_catalog_versions
BEGIN
  SELECT RAISE(ABORT, 'billing_topup_catalog_versions is immutable');
END;

CREATE TRIGGER billing_topup_catalog_versions_no_delete
BEFORE DELETE ON billing_topup_catalog_versions
BEGIN
  SELECT RAISE(ABORT, 'billing_topup_catalog_versions is immutable');
END;

CREATE TABLE billing_topup_purchases (
  workspace_id    TEXT    NOT NULL REFERENCES workspaces(id),
  purchase_ref    TEXT    NOT NULL,
  lot_id          TEXT    NOT NULL UNIQUE REFERENCES billing_credit_lots(id),
  pack_id         TEXT    NOT NULL REFERENCES billing_topup_packs(id),
  pack_version_id TEXT    NOT NULL REFERENCES billing_topup_catalog_versions(id),
  quantity        INTEGER NOT NULL CHECK (quantity > 0),
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  refunded_cents  INTEGER NOT NULL DEFAULT 0
    CHECK (refunded_cents >= 0 AND refunded_cents <= amount_cents),
  purchased_at    TEXT    NOT NULL,
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL,
  PRIMARY KEY (workspace_id, purchase_ref)
);

CREATE TABLE billing_gateway_commands_staging (
  command_id   TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  kind         TEXT NOT NULL CHECK (kind IN ('subscription.checkout', 'subscription.portal', 'subscription.cancel', 'credit.top_up_checkout')),
  request      TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  response     TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  request_hash TEXT,
  lease_token  TEXT,
  lease_until  TEXT
);

INSERT INTO billing_gateway_commands_staging (
  command_id, workspace_id, kind, request, status, response, created_at, updated_at,
  request_hash, lease_token, lease_until
)
SELECT
  command_id, workspace_id, kind, request, status, response, created_at, updated_at,
  request_hash, lease_token, lease_until
FROM billing_gateway_commands;

DROP TABLE billing_gateway_commands;

CREATE TABLE billing_gateway_commands (
  command_id   TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  kind         TEXT NOT NULL CHECK (kind IN ('subscription.checkout', 'subscription.portal', 'subscription.cancel', 'credit.top_up_checkout')),
  request      TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  response     TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  request_hash TEXT,
  lease_token  TEXT,
  lease_until  TEXT
);

INSERT INTO billing_gateway_commands (
  command_id, workspace_id, kind, request, status, response, created_at, updated_at,
  request_hash, lease_token, lease_until
)
SELECT
  command_id, workspace_id, kind, request, status, response, created_at, updated_at,
  request_hash, lease_token, lease_until
FROM billing_gateway_commands_staging;

DROP TABLE billing_gateway_commands_staging;

PRAGMA foreign_keys = ON;
