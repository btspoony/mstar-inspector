-- 0142_billing_catalog_inbox_ledger.sql — business-owned billing schema.
--
-- The business runtime owns the commercial system of record: immutable
-- catalog snapshots, an idempotent canonical inbox, Credit grant lots, an
-- append-only Credit ledger, one pre-start execution hold per review, an
-- outbound gateway-command journal, and a rebuildable read projection. A
-- deployment-private adapter may translate provider events into these
-- canonical rows; it owns none of them and no provider-shaped column exists
-- here.
--
-- Credits are the only user-visible commercial denomination and money is
-- integer micro-Credits (1 Credit = 1_000_000). RP stays internal: the ledger
-- references the existing `usage_events` row instead of storing a second
-- price. No column here rewrites historical usage.
--
-- Immutability is enforced by triggers, not by writer discipline: a catalog
-- version, an inbox event and a ledger entry are evidence, so UPDATE and
-- DELETE abort. `billing_credit_lots.remaining_micros` is the one mutable
-- balance and its CHECK is the column-level double-spend guard; the guarded
-- FEFO writes arrive in a later task.

-- One row is one frozen commercial term snapshot. `effective_from` is the
-- instant a subscription period resolves its snapshot at; `included_members`,
-- `apps_per_workspace`, `shared_bot_allowed` and `price_cents` come from
-- `plans`, the conversion and BYOK rate from the selected `quota_profiles`
-- version. `apps_per_workspace` is the snapshot's OWN capability, so the seeded
-- `free` row's catalogue column is not what a snapshot freezes: Free owns no
-- App on any plan, and the writer records `0`. A NULL ceiling is the
-- explicit legacy non-commercial state, never a finite sentinel: the CHECK
-- ties `credits_unlimited = 1` to exactly the NULL case, and a NULL price
-- means "not configured" while 0 is a real free price.
CREATE TABLE billing_catalog_versions (
  id                     TEXT PRIMARY KEY,
  plan_id                TEXT    NOT NULL REFERENCES plans(id),
  effective_from         TEXT    NOT NULL,
  price_cents            INTEGER CHECK (price_cents IS NULL OR price_cents >= 0),
  included_members       INTEGER NOT NULL CHECK (included_members >= 0),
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

-- Once a snapshot references a plan, the catalogue row behind it is frozen. The
-- snapshot is the commercial authority from its first row on, so an UPDATE here
-- could otherwise change terms that no snapshot captured — and a later snapshot
-- would then inherit a history it never froze. DELETE is refused for the same
-- reason (the FK would also refuse it, but this says why). Phase 1 ships no plan
-- editor: new terms arrive as a new catalog version, not as an UPDATE.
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

-- The canonical inbox. `(source, source_event_id)` is the transport identity:
-- a replay of the same source event cannot be stored twice, and the writer
-- compares `payload_hash` to tell an identical replay (no-op) from a
-- conflicting one (refused). `(workspace_id, sequence)` orders one source's
-- events per tenant: a lower sequence is recorded once as `ignored_stale` and
-- moves no entitlement, so the unique key also keeps a stale replay from
-- landing twice. `deferred` is a real delivery whose effect is not due yet: the
-- event is evidence in the inbox and its application is scheduled in
-- `billing_deferred_events` (below), so no future period has to be delivered
-- twice. `payload` holds the validated canonical JSON.
CREATE TABLE billing_events (
  source          TEXT    NOT NULL CHECK (source IN ('gateway', 'operator', 'system')),
  source_event_id TEXT    NOT NULL,
  workspace_id    TEXT    NOT NULL REFERENCES workspaces(id),
  sequence        INTEGER NOT NULL CHECK (sequence > 0),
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

-- The durable deferral of an accepted-but-not-yet-due event. A renewal whose
-- `periodStart` is still in the future is recorded in the inbox as `deferred`
-- and scheduled here, so it is applied once its period actually starts instead
-- of being dropped as stale. The primary key is the inbox identity (the event
-- itself), which makes a repeated early delivery schedule nothing new, and a
-- single row resolves once: `applied_at` or `superseded_at` moves from NULL to
-- an instant and neither is ever cleared.
--
-- `superseded_at` is the other exit. A deferral describes a period that has not
-- begun, so anything applied later that changes what the tenant's entitlement
-- IS — a cancellation, an operator override, a refund, an expiry, the
-- retirement of the workspace — makes that future period moot. The scanner
-- marks such a row superseded instead of activating a period the tenant has
-- already moved past.
CREATE TABLE billing_deferred_events (
  source          TEXT    NOT NULL,
  source_event_id TEXT    NOT NULL,
  workspace_id    TEXT    NOT NULL REFERENCES workspaces(id),
  due_at          TEXT    NOT NULL,
  applied_at      TEXT,
  superseded_at   TEXT,
  PRIMARY KEY (source, source_event_id),
  FOREIGN KEY (source, source_event_id) REFERENCES billing_events(source, source_event_id),
  CHECK (applied_at IS NULL OR superseded_at IS NULL)
);

-- The due scan reads due rows only, oldest first.
CREATE INDEX billing_deferred_events_due
  ON billing_deferred_events(due_at) WHERE applied_at IS NULL;

-- One grant is one spendable lot. `id` is the deterministic grant identity
-- (free:<workspace>:<YYYY-MM>, subscription:<workspace>:<ref>:<period>, comp:<grantId>) so
-- a replayed grant insert cannot mint a second lot. FEFO reads order by an
-- earliest non-NULL `expires_at`, then the stable `sequence`, with
-- non-expiring lots last; `expires_at IS NULL` therefore means "never
-- expires" and is not a missing value. `remaining_micros` never exceeds the
-- grant and never goes negative.
CREATE TABLE billing_credit_lots (
  id                 TEXT    PRIMARY KEY,
  workspace_id       TEXT    NOT NULL REFERENCES workspaces(id),
  source             TEXT    NOT NULL CHECK (source IN ('free', 'subscription', 'comp', 'top_up')),
  granted_micros     INTEGER NOT NULL CHECK (granted_micros > 0),
  remaining_micros   INTEGER NOT NULL CHECK (remaining_micros >= 0 AND remaining_micros <= granted_micros),
  expires_at         TEXT,
  sequence           INTEGER NOT NULL CHECK (sequence > 0),
  catalog_version_id TEXT REFERENCES billing_catalog_versions(id),
  source_ref         TEXT,
  created_at         TEXT    NOT NULL
);

CREATE INDEX billing_credit_lots_workspace_fefo
  ON billing_credit_lots(workspace_id, expires_at, sequence);

-- The append-only ledger. Entries add history; they never rewrite it, so the
-- balance is reconstructable as the sum of a lot's entries. A consumption
-- references the existing review-level RP fact through `(review_id, seq)` and
-- its durable `execution_token`; `amount_micros` is signed (grants positive,
-- spends negative). A zero-rate BYOK review records a zero Credit consumption
-- rather than losing the identity, and a zero amount has nothing to allocate,
-- so exactly that case may omit `lot_id`; any other entry needs its lot.
-- The partial unique indexes make a replayed grant, expiry sweep or
-- consumption a no-op, including the no-lot zero-rate replay.
CREATE TABLE billing_credit_entries (
  id                 TEXT    PRIMARY KEY,
  workspace_id       TEXT    NOT NULL REFERENCES workspaces(id),
  lot_id             TEXT REFERENCES billing_credit_lots(id),
  kind               TEXT    NOT NULL CHECK (kind IN ('grant', 'consume', 'expire', 'revoke', 'adjust')),
  amount_micros      INTEGER NOT NULL,
  review_id          TEXT,
  seq                INTEGER,
  execution_token    TEXT,
  catalog_version_id TEXT REFERENCES billing_catalog_versions(id),
  created_at         TEXT    NOT NULL,
  CHECK ((kind = 'consume' AND amount_micros = 0) OR lot_id IS NOT NULL),
  CHECK ((review_id IS NULL) = (seq IS NULL)),
  FOREIGN KEY (review_id, seq) REFERENCES usage_events(review_id, seq)
);

CREATE UNIQUE INDEX billing_credit_entries_one_grant
  ON billing_credit_entries(lot_id) WHERE kind = 'grant';
CREATE UNIQUE INDEX billing_credit_entries_one_expiry
  ON billing_credit_entries(lot_id) WHERE kind = 'expire';
CREATE UNIQUE INDEX billing_credit_entries_one_consumption
  ON billing_credit_entries(lot_id, execution_token) WHERE execution_token IS NOT NULL;
CREATE UNIQUE INDEX billing_credit_entries_one_loose_consumption
  ON billing_credit_entries(workspace_id, execution_token)
  WHERE execution_token IS NOT NULL AND lot_id IS NULL;

CREATE TRIGGER billing_credit_entries_no_update
BEFORE UPDATE ON billing_credit_entries
BEGIN
  SELECT RAISE(ABORT, 'billing_credit_entries is append-only');
END;

CREATE TRIGGER billing_credit_entries_no_delete
BEFORE DELETE ON billing_credit_entries
BEGIN
  SELECT RAISE(ABORT, 'billing_credit_entries is append-only');
END;

-- The only pre-start reservation: one review-execution authorization keyed by
-- the durable `execution_token`, which is why the token is the primary key
-- and a replay cannot open a second hold. `active` means unresolved and only
-- `active` holds subtract from the available balance; the CHECK keeps the
-- status and its resolution instant from disagreeing. A zero-rate BYOK
-- preflight still opens a hold with amount 0 so the execution identity and
-- refusal path are the same as a priced one, so zero is valid and a negative
-- reservation is not.
--
-- The row also PINS everything the price was derived from — the frozen catalog
-- snapshot, the quota profile whose level weight priced the review, the review
-- level, key source and executing bot's multiplier, the review and subscription
-- identity, and the paid period — because the settlement must charge exactly
-- what was authorized: a replay whose identity or terms differ is refused, and
-- the final debit uses these terms instead of re-resolving them. `period_start`
-- and `subscription_ref` are NULL for the Free tier, which has no paid period.
CREATE TABLE billing_credit_holds (
  execution_token    TEXT    PRIMARY KEY,
  workspace_id       TEXT    NOT NULL REFERENCES workspaces(id),
  amount_micros      INTEGER NOT NULL CHECK (amount_micros >= 0),
  status             TEXT    NOT NULL CHECK (status IN ('active', 'consumed', 'released')),
  catalog_version_id TEXT    NOT NULL REFERENCES billing_catalog_versions(id),
  review_id          TEXT,
  quota_profile_id   TEXT    NOT NULL REFERENCES quota_profiles(id),
  level              TEXT    NOT NULL CHECK (level IN ('quick', 'default', 'deep')),
  source             TEXT    NOT NULL CHECK (source IN ('byok', 'shared')),
  multiplier         REAL    NOT NULL CHECK (multiplier > 0),
  period_start       TEXT,
  subscription_ref   TEXT,
  created_at         TEXT    NOT NULL,
  expires_at         TEXT    NOT NULL,
  resolved_at        TEXT,
  CHECK ((status = 'active') = (resolved_at IS NULL))
);

CREATE INDEX billing_credit_holds_active
  ON billing_credit_holds(workspace_id, status);

-- The outbound command journal. A command is persisted before it is sent so a
-- retry reuses `command_id`; only status/response move after creation. The
-- request/response bodies are canonical JSON strings, and the command kind
-- vocabulary is the closed set the tenant route may ask for.
CREATE TABLE billing_gateway_commands (
  command_id   TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  kind         TEXT NOT NULL CHECK (kind IN ('subscription.checkout', 'subscription.portal', 'subscription.cancel')),
  request      TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  response     TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- The rebuildable read model. It serves display and reconstruction only; no
-- authorization reads it, so lag can never permit spend. `balance_micros`,
-- `reserved_micros` and `included_remaining_micros` are unexpired remaining,
-- active holds and subscription-grant remainder at `updated_at`.
CREATE TABLE workspace_billing_projection (
  workspace_id              TEXT    PRIMARY KEY REFERENCES workspaces(id),
  plan_id                   TEXT    NOT NULL REFERENCES plans(id),
  subscription_status       TEXT    NOT NULL CHECK (subscription_status IN ('active', 'canceled', 'expired', 'refunded')),
  payment_status            TEXT    NOT NULL CHECK (payment_status IN ('current', 'past_due')),
  current_period_start      TEXT,
  current_period_end        TEXT,
  cancel_at_period_end      INTEGER NOT NULL CHECK (cancel_at_period_end IN (0, 1)),
  grace_until               TEXT,
  catalog_version_id        TEXT REFERENCES billing_catalog_versions(id),
  balance_micros            INTEGER NOT NULL CHECK (balance_micros >= 0),
  reserved_micros           INTEGER NOT NULL CHECK (reserved_micros >= 0),
  included_remaining_micros INTEGER NOT NULL CHECK (included_remaining_micros >= 0),
  updated_at                TEXT    NOT NULL,
  CHECK ((current_period_start IS NULL) = (current_period_end IS NULL)),
  CHECK (payment_status <> 'past_due' OR grace_until IS NOT NULL)
);

-- Additive subscription period facts. The existing row stays the tenant's one
-- subscription; these columns let a canonical event record the paid period,
-- its pinned snapshot, cancellation, payment/grace state and the cumulative
-- refunded amount. Every default is the pre-billing state, so the Free row
-- and every historical row keep their current meaning without an UPDATE.
-- A consumption is the one ledger insert that moves a lot balance and changes a
-- workspace's Credit position, so both effects live here instead of in a
-- writer. The trigger only fires for a row that was actually inserted: a
-- prepared duplicate inserts nothing, so it neither debits nor re-stamps the
-- read model — the decisive property is that no insert means no effect at all,
-- not that a writer remembered to skip.
--
-- The entry's `created_at` is minted by the inserting statement's own SQL clock,
-- so the expiry and FEFO checks below and the projection's instant are the same
-- one value — never a caller's preparation-time read.
CREATE TRIGGER billing_credit_entries_consume
AFTER INSERT ON billing_credit_entries
-- A lot-less row (a zero-rate spend) has no balance to move but still refreshes
-- the projection. A lot id that does not exist is the foreign key's refusal, not
-- this trigger's: skipping the body lets the FK abort with its own diagnostic.
WHEN NEW.kind = 'consume'
 AND (NEW.lot_id IS NULL
      OR EXISTS (SELECT 1 FROM billing_credit_lots WHERE id = NEW.lot_id))
BEGIN
  SELECT RAISE(ABORT, 'billing consumption targets an expired Credit lot')
   WHERE NEW.lot_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM billing_credit_lots l
        WHERE l.id = NEW.lot_id AND l.workspace_id = NEW.workspace_id
          AND (l.expires_at IS NULL OR l.expires_at > NEW.created_at));

  SELECT RAISE(ABORT, 'billing consumption skips an earlier FEFO Credit lot')
   WHERE NEW.lot_id IS NOT NULL
     AND EXISTS (
       SELECT 1
         FROM billing_credit_lots l, billing_credit_lots cur
        WHERE cur.id = NEW.lot_id
          AND l.workspace_id = NEW.workspace_id
          AND cur.workspace_id = NEW.workspace_id
          AND l.id <> cur.id
          AND l.remaining_micros > 0
          AND (l.expires_at IS NULL OR l.expires_at > NEW.created_at)
          AND (
            (l.expires_at IS NULL) < (cur.expires_at IS NULL)
            OR ((l.expires_at IS NULL) = 0 AND (cur.expires_at IS NULL) = 0
                AND (l.expires_at < cur.expires_at
                     OR (l.expires_at = cur.expires_at
                         AND (l.sequence < cur.sequence
                              OR (l.sequence = cur.sequence AND l.id < cur.id)))))
            OR ((l.expires_at IS NULL) = 1 AND (cur.expires_at IS NULL) = 1
                AND (l.sequence < cur.sequence
                     OR (l.sequence = cur.sequence AND l.id < cur.id)))));

  -- The column CHECKs (`remaining_micros >= 0` and `<= granted_micros`) are the
  -- overdraw and over-credit guards on this decrement.
  UPDATE billing_credit_lots
     SET remaining_micros = remaining_micros + NEW.amount_micros
   WHERE id = NEW.lot_id AND workspace_id = NEW.workspace_id;

  -- The read model, refreshed in the same trigger: it mirrors the derivation in
  -- `src/store/billing-projection.ts` but stamped with THIS entry's instant, so
  -- a spend is visible to the next display read without a second time boundary.
  INSERT INTO workspace_billing_projection (
    workspace_id, plan_id, subscription_status, payment_status,
    current_period_start, current_period_end, cancel_at_period_end, grace_until,
    catalog_version_id, balance_micros, reserved_micros, included_remaining_micros,
    updated_at
  )
  SELECT
    NEW.workspace_id,
    COALESCE(s.plan_id, 'free'),
    COALESCE(s.status, 'active'),
    COALESCE(s.payment_status, 'current'),
    s.current_period_start,
    s.current_period_end,
    COALESCE(s.cancel_at_period_end, 0),
    CASE WHEN COALESCE(s.payment_status, 'current') = 'past_due' THEN s.grace_until END,
    s.catalog_version_id,
    (SELECT COALESCE(SUM(l.remaining_micros), 0) FROM billing_credit_lots l
      WHERE l.workspace_id = NEW.workspace_id AND l.remaining_micros > 0
        AND (l.expires_at IS NULL OR l.expires_at > NEW.created_at)),
    (SELECT COALESCE(SUM(h.amount_micros), 0) FROM billing_credit_holds h
      WHERE h.workspace_id = NEW.workspace_id AND h.status = 'active'),
    (SELECT COALESCE(SUM(l.remaining_micros), 0) FROM billing_credit_lots l
      WHERE l.workspace_id = NEW.workspace_id AND l.source IN ('free', 'subscription')
        AND l.remaining_micros > 0
        AND (l.expires_at IS NULL OR l.expires_at > NEW.created_at)),
    NEW.created_at
  FROM (SELECT 1) AS one
  LEFT JOIN workspace_subscriptions s ON s.workspace_id = NEW.workspace_id
  WHERE EXISTS (SELECT 1 FROM workspaces w WHERE w.id = NEW.workspace_id)
  ON CONFLICT (workspace_id) DO UPDATE SET
    plan_id = excluded.plan_id,
    subscription_status = excluded.subscription_status,
    payment_status = excluded.payment_status,
    current_period_start = excluded.current_period_start,
    current_period_end = excluded.current_period_end,
    cancel_at_period_end = excluded.cancel_at_period_end,
    grace_until = excluded.grace_until,
    catalog_version_id = excluded.catalog_version_id,
    balance_micros = excluded.balance_micros,
    reserved_micros = excluded.reserved_micros,
    included_remaining_micros = excluded.included_remaining_micros,
    updated_at = excluded.updated_at;
END;

ALTER TABLE workspace_subscriptions ADD COLUMN subscription_ref TEXT;
ALTER TABLE workspace_subscriptions ADD COLUMN catalog_version_id TEXT REFERENCES billing_catalog_versions(id);
ALTER TABLE workspace_subscriptions ADD COLUMN current_period_start TEXT;
ALTER TABLE workspace_subscriptions ADD COLUMN current_period_end TEXT;
ALTER TABLE workspace_subscriptions ADD COLUMN cancel_at_period_end INTEGER NOT NULL DEFAULT 0 CHECK (cancel_at_period_end IN (0, 1));
ALTER TABLE workspace_subscriptions ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'current' CHECK (payment_status IN ('current', 'past_due'));
ALTER TABLE workspace_subscriptions ADD COLUMN grace_until TEXT;
ALTER TABLE workspace_subscriptions ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0);
