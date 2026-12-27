-- 0180_pro_unlimited_members.sql — Pro workspaces get unlimited members, and
-- sellability becomes an explicit `plans` flag.
--
-- 0032 made `plans.included_members` nullable so the operator-only `unlimited`
-- tier could have no seat cap, and the catalog store treated NULL seats as the
-- "non-commercial, never snapshotted" marker. Pro now also has no seat cap
-- (`included_members = NULL`), so NULL can no longer stand for "not sold".
-- `plans.sellable` carries that decision explicitly: free and pro are sold
-- (`1`), unlimited is operator-only (`0`).
--
-- `billing_catalog_versions.included_members` relaxes from NOT NULL to nullable
-- for the same reason: a new Pro snapshot freezes `included_members = NULL`,
-- meaning "no seat cap", while historical rows keep their stored values
-- verbatim. `plans` is frozen once a snapshot references it, so the new plan
-- values are written during the rebuild's copy-back, not by a later UPDATE.
--
-- Both tables are rebuilt with the standard 0032/0179 staging-copy recipe:
-- copy into a staging table, drop, re-create under the FINAL name, copy back,
-- drop the staging table. Re-creating through `ALTER TABLE ... RENAME TO` is
-- deliberately NOT used — a deferred violation is not cleared by that form.
-- `PRAGMA defer_foreign_keys = true` carries the FK gaps from child tables
-- (workspace_subscriptions, quota_profile_plans, billing_catalog_versions and
-- the credit tables) to the end of the migration's transaction, where the
-- re-created parent rows satisfy every reference again.
--
-- D1 executes the whole file in one transaction, where `PRAGMA foreign_keys
-- = OFF` is inert and enforcement stays ON. Dropping or re-inserting the
-- parent checks every child foreign key, so each child FK column needs a
-- covering non-partial index or SQLite scans the whole child table per
-- operation and can blow D1's CPU limit on a populated database. Temporary
-- `_mig0180_*` indexes cover the child FK columns onto `plans` and
-- `billing_catalog_versions` during the rebuild and are dropped after the
-- copy-back; the staging tables omit PK, FK, UNIQUE, and CHECK constraints
-- because they are only throwaway copy targets.
--
-- The live shape below is the schema audited through 0179:
--   0031/0032  plans: id, name, monthly_price_cents, included_members,
--              extra_member_price_cents, apps_per_workspace, created_at
--   0061       plans.shared_bot_allowed
--   0142       billing_catalog_versions (12 columns), its two immutability
--              triggers and the two plans freeze triggers
-- Neither table carries an explicit index (only the PRIMARY KEY and the
-- table-level UNIQUE autoindexes), so none are recreated.
--
-- No data is dropped: every `plans` row survives with its existing columns,
-- `pro.included_members` becomes NULL, and every existing
-- `billing_catalog_versions` row is copied back unchanged.

PRAGMA foreign_keys = OFF;
PRAGMA defer_foreign_keys = true;

-- Temporary child FK indexes for the plans rebuild; dropped after copy-back.
CREATE INDEX IF NOT EXISTS _mig0180_workspace_subscriptions_plan ON workspace_subscriptions(plan_id);
CREATE INDEX IF NOT EXISTS _mig0180_quota_profile_plans_plan ON quota_profile_plans(plan_id);
CREATE INDEX IF NOT EXISTS _mig0180_workspace_billing_projection_plan ON workspace_billing_projection(plan_id);

-- plans: stage the existing rows, drop (which removes its freeze triggers),
-- re-create with `sellable`, copy back with the new Pro seat cap and flags.
CREATE TABLE plans_staging (
  id                       TEXT,
  name                     TEXT NOT NULL,
  monthly_price_cents      INTEGER,
  included_members         INTEGER,
  extra_member_price_cents INTEGER,
  apps_per_workspace       INTEGER,
  created_at               TEXT NOT NULL,
  shared_bot_allowed       INTEGER NOT NULL DEFAULT 0
);

INSERT INTO plans_staging (
  id, name, monthly_price_cents, included_members, extra_member_price_cents,
  apps_per_workspace, created_at, shared_bot_allowed
)
SELECT
  id, name, monthly_price_cents, included_members, extra_member_price_cents,
  apps_per_workspace, created_at, shared_bot_allowed
FROM plans;

DROP TABLE plans;

CREATE TABLE plans (
  id                       TEXT PRIMARY KEY,
  name                     TEXT NOT NULL,
  monthly_price_cents      INTEGER,
  included_members         INTEGER,
  extra_member_price_cents INTEGER,
  apps_per_workspace       INTEGER,
  created_at               TEXT NOT NULL,
  shared_bot_allowed       INTEGER NOT NULL DEFAULT 0,
  sellable                 INTEGER NOT NULL DEFAULT 0 CHECK (sellable IN (0, 1))
);

INSERT INTO plans (
  id, name, monthly_price_cents, included_members, extra_member_price_cents,
  apps_per_workspace, created_at, shared_bot_allowed, sellable
)
SELECT
  id, name, monthly_price_cents,
  CASE WHEN id = 'pro' THEN NULL ELSE included_members END,
  extra_member_price_cents, apps_per_workspace, created_at, shared_bot_allowed,
  CASE WHEN id IN ('free', 'pro') THEN 1 ELSE 0 END
FROM plans_staging;

DROP TABLE plans_staging;

-- Re-create 0142's freeze triggers verbatim: once a snapshot references a
-- plan, its row is commercial history and UPDATE/DELETE abort.
CREATE TRIGGER plans_frozen_once_snapshotted
BEFORE UPDATE ON plans
WHEN EXISTS (SELECT 1 FROM billing_catalog_versions WHERE plan_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'plans is frozen once a catalog snapshot references it');
END;

CREATE TRIGGER plans_frozen_once_snapshotted_delete
BEFORE DELETE ON plans
WHEN EXISTS (SELECT 1 FROM billing_catalog_versions WHERE plan_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'plans is frozen once a catalog snapshot references it');
END;

-- billing_catalog_versions: only `included_members` changes from NOT NULL to
-- nullable with a NULL-or-non-negative CHECK; every other column, default,
-- CHECK, FK and the table-level UNIQUE stay identical to 0142.
CREATE TABLE billing_catalog_versions_staging (
  id                     TEXT,
  plan_id                TEXT    NOT NULL,
  effective_from         TEXT    NOT NULL,
  price_cents            INTEGER,
  included_members       INTEGER NOT NULL,
  apps_per_workspace     INTEGER,
  shared_bot_allowed     INTEGER NOT NULL,
  included_credit_micros INTEGER,
  credits_unlimited      INTEGER NOT NULL,
  rp_per_credit          INTEGER NOT NULL,
  byok_rate_bps          INTEGER NOT NULL,
  created_at             TEXT    NOT NULL
);

INSERT INTO billing_catalog_versions_staging (
  id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
  shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
  byok_rate_bps, created_at
)
SELECT
  id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
  shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
  byok_rate_bps, created_at
FROM billing_catalog_versions;

-- Temporary child FK indexes for the billing_catalog_versions rebuild;
-- dropped after copy-back.
CREATE INDEX IF NOT EXISTS _mig0180_workspace_subscriptions_catalog ON workspace_subscriptions(catalog_version_id);
CREATE INDEX IF NOT EXISTS _mig0180_billing_deferred_events_catalog ON billing_deferred_events(catalog_version_id);
CREATE INDEX IF NOT EXISTS _mig0180_billing_credit_lots_catalog ON billing_credit_lots(catalog_version_id);
CREATE INDEX IF NOT EXISTS _mig0180_billing_credit_entries_catalog ON billing_credit_entries(catalog_version_id);
CREATE INDEX IF NOT EXISTS _mig0180_billing_credit_holds_catalog ON billing_credit_holds(catalog_version_id);
CREATE INDEX IF NOT EXISTS _mig0180_workspace_billing_projection_catalog ON workspace_billing_projection(catalog_version_id);

DROP TABLE billing_catalog_versions;

CREATE TABLE billing_catalog_versions (
  id                     TEXT PRIMARY KEY,
  plan_id                TEXT    NOT NULL REFERENCES plans(id),
  effective_from         TEXT    NOT NULL,
  price_cents            INTEGER CHECK (price_cents IS NULL OR price_cents >= 0),
  included_members       INTEGER CHECK (included_members IS NULL OR included_members >= 0),
  apps_per_workspace     INTEGER CHECK (apps_per_workspace IS NULL OR apps_per_workspace >= 0),
  shared_bot_allowed     INTEGER NOT NULL CHECK (shared_bot_allowed IN (0, 1)),
  included_credit_micros INTEGER CHECK (included_credit_micros IS NULL OR included_credit_micros > 0),
  credits_unlimited      INTEGER NOT NULL CHECK (credits_unlimited IN (0, 1)),
  rp_per_credit          INTEGER NOT NULL CHECK (rp_per_credit > 0),
  byok_rate_bps          INTEGER NOT NULL CHECK (byok_rate_bps BETWEEN 0 AND 1500),
  created_at             TEXT    NOT NULL,
  UNIQUE (plan_id, effective_from),
  CHECK (credits_unlimited = (included_credit_micros IS NULL))
);

INSERT INTO billing_catalog_versions (
  id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
  shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
  byok_rate_bps, created_at
)
SELECT
  id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
  shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
  byok_rate_bps, created_at
FROM billing_catalog_versions_staging;

DROP TABLE billing_catalog_versions_staging;

-- The copy-back is complete; drop the temporary child FK indexes.
DROP INDEX IF EXISTS _mig0180_workspace_subscriptions_plan;
DROP INDEX IF EXISTS _mig0180_quota_profile_plans_plan;
DROP INDEX IF EXISTS _mig0180_workspace_billing_projection_plan;
DROP INDEX IF EXISTS _mig0180_workspace_subscriptions_catalog;
DROP INDEX IF EXISTS _mig0180_billing_deferred_events_catalog;
DROP INDEX IF EXISTS _mig0180_billing_credit_lots_catalog;
DROP INDEX IF EXISTS _mig0180_billing_credit_entries_catalog;
DROP INDEX IF EXISTS _mig0180_billing_credit_holds_catalog;
DROP INDEX IF EXISTS _mig0180_workspace_billing_projection_catalog;

-- Re-create 0142's immutability triggers verbatim: a catalog version is
-- evidence, so UPDATE and DELETE abort.
CREATE TRIGGER billing_catalog_versions_no_update
BEFORE UPDATE ON billing_catalog_versions
BEGIN
  SELECT RAISE(ABORT, 'billing_catalog_versions is immutable');
END;

CREATE TRIGGER billing_catalog_versions_no_delete
BEFORE DELETE ON billing_catalog_versions
BEGIN
  SELECT RAISE(ABORT, 'billing_catalog_versions is immutable');
END;

PRAGMA foreign_keys = ON;
