import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyMigration,
  createMigratedTestD1,
  execMigrationScript,
  migrationNumber,
  migrationsAfter,
  wrapDb,
  type TestD1,
} from "./helpers";

const MIGRATION = "0142_billing_catalog_inbox_ledger.sql";
const PREVIOUS = "0141_review_attempt_events_delivery_index.sql";
const WORKSPACE = "default";
const AT = "2026-12-01T00:00:00.000Z";

function db(): TestD1 {
  return createMigratedTestD1();
}

function columns(database: TestD1, table: string): string[] {
  return (database.raw.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (column) => column.name,
  );
}

function triggerNames(database: TestD1): string[] {
  return (
    database.raw
      .query("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function seedCatalog(database: TestD1, id = "cat-free-1"): void {
  database.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, "free", AT, 0, 5, 0, 0, 100_000_000, 0, 20, 500, AT);
}

function seedLot(database: TestD1, id = "lot-1", expiresAt: string | null = null): void {
  database.raw
    .prepare(
      `INSERT INTO billing_credit_lots (
         id, workspace_id, source, granted_micros, remaining_micros, expires_at,
         sequence, catalog_version_id, source_ref, created_at
       ) VALUES (?, ?, 'free', ?, ?, ?, ?, NULL, ?, ?)`,
    )
    .run(id, WORKSPACE, 1_000_000, 1_000_000, expiresAt, 1, "free:default:2026-12", AT);
}

function seedUsage(database: TestD1, reviewId = "review-1", seq = 1): void {
  database.raw
    .prepare(
      `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp)
       VALUES (?, ?, ?, ?, ?, 10)`,
    )
    .run(reviewId, seq, `token-${reviewId}-${seq}`, WORKSPACE, AT);
}

describe("0142 billing schema applies after 0141", () => {
  test("the migration is the next file after 0141 and the helper applies it", () => {
    expect(migrationNumber(MIGRATION)).toBeGreaterThan(migrationNumber(PREVIOUS));
    expect(migrationsAfter(141)).toContain(MIGRATION);

    // The shared apply path is what every migrated fixture uses; a trigger
    // body must not be split into "incomplete input" fragments there.
    expect(triggerNames(db())).toContain("billing_credit_entries_no_delete");
  });

  test("the helper applies a trigger-bearing script as one program", () => {
    const database = db();
    execMigrationScript(
      database.raw,
      `CREATE TABLE trigger_probe (id TEXT PRIMARY KEY, n INTEGER NOT NULL);
       CREATE TRIGGER trigger_probe_immutable
       BEFORE UPDATE ON trigger_probe
       BEGIN
         SELECT RAISE(ABORT, 'trigger_probe is immutable');
       END;
       INSERT INTO trigger_probe (id, n) VALUES ('a', 1);`,
    );

    expect(() => database.raw.prepare("UPDATE trigger_probe SET n = 2").run()).toThrow(
      /trigger_probe is immutable/,
    );
  });
});

describe("0142 table shape", () => {
  test("catalog snapshots carry the frozen commercial terms", () => {
    expect(columns(db(), "billing_catalog_versions")).toEqual([
      "id",
      "plan_id",
      "effective_from",
      "price_cents",
      "included_members",
      "apps_per_workspace",
      "shared_bot_allowed",
      "included_credit_micros",
      "credits_unlimited",
      "rp_per_credit",
      "byok_rate_bps",
      "created_at",
    ]);
  });

  test("the inbox, lots, ledger, holds, commands and projection exist", () => {
    const database = db();
    expect(columns(database, "billing_events")).toEqual([
      "source",
      "source_event_id",
      "workspace_id",
      "sequence",
      "version",
      "type",
      "occurred_at",
      "effective_at",
      "payload",
      "payload_hash",
      "outcome",
      "received_at",
    ]);
    expect(columns(database, "billing_credit_lots")).toContain("remaining_micros");
    expect(columns(database, "billing_credit_entries")).toEqual([
      "id",
      "workspace_id",
      "lot_id",
      "kind",
      "amount_micros",
      "review_id",
      "seq",
      "execution_token",
      "catalog_version_id",
      "created_at",
    ]);
    expect(columns(database, "billing_credit_holds")).toEqual([
      "execution_token",
      "workspace_id",
      "amount_micros",
      "status",
      "catalog_version_id",
      "review_id",
      "quota_profile_id",
      "level",
      "source",
      "multiplier",
      "period_start",
      "subscription_ref",
      "created_at",
      "expires_at",
      "resolved_at",
      // 0177 adds serving-segment attribution.
      "bot_id",
      "segment_id",
    ]);
    // 0142's own columns, asserted as a contract rather than an exact list:
    // later migrations add columns to this journal (0145 adds the intent
    // identity and its lease), and a byte-exact list would make every such
    // additive change look like a regression here.
    expect(columns(database, "billing_gateway_commands")).toEqual(
      expect.arrayContaining([
        "command_id",
        "workspace_id",
        "kind",
        "request",
        "status",
        "response",
        "created_at",
        "updated_at",
      ]),
    );
    expect(columns(database, "workspace_billing_projection")).toEqual([
      "workspace_id",
      "plan_id",
      "subscription_status",
      "payment_status",
      "current_period_start",
      "current_period_end",
      "cancel_at_period_end",
      "grace_until",
      "catalog_version_id",
      "balance_micros",
      "reserved_micros",
      "included_remaining_micros",
      "updated_at",
    ]);
  });

  test("workspace_subscriptions gains the period facts without rewriting a row", () => {
    const database = db();
    expect(columns(database, "workspace_subscriptions")).toEqual([
      "workspace_id",
      "plan_id",
      "status",
      "created_at",
      "updated_at",
      "subscription_ref",
      "catalog_version_id",
      "current_period_start",
      "current_period_end",
      "cancel_at_period_end",
      "payment_status",
      "grace_until",
      "refunded_cents",
    ]);

    database.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
         VALUES (?, 'free', 'active', ?, ?)`,
      )
      .run(WORKSPACE, AT, AT);

    expect(
      database.raw
        .query(
          `SELECT subscription_ref, current_period_start, current_period_end,
                  cancel_at_period_end, payment_status, grace_until, refunded_cents
             FROM workspace_subscriptions WHERE workspace_id = ?`,
        )
        .get(WORKSPACE),
    ).toEqual({
      subscription_ref: null,
      current_period_start: null,
      current_period_end: null,
      cancel_at_period_end: 0,
      payment_status: "current",
      grace_until: null,
      refunded_cents: 0,
    });

    expect(() =>
      database.raw
        .prepare("UPDATE workspace_subscriptions SET payment_status = 'delinquent' WHERE workspace_id = ?")
        .run(WORKSPACE),
    ).toThrow(/CHECK/);
  });
});

describe("0142 immutable catalog snapshots", () => {
  test("a snapshot can be inserted but never rewritten or deleted", () => {
    const database = db();
    seedCatalog(database);

    expect(() => database.raw.prepare("UPDATE billing_catalog_versions SET price_cents = 1").run()).toThrow(
      /billing_catalog_versions is immutable/,
    );
    expect(() => database.raw.prepare("DELETE FROM billing_catalog_versions").run()).toThrow(
      /billing_catalog_versions is immutable/,
    );
  });

  test("one plan has one snapshot per instant", () => {
    const database = db();
    seedCatalog(database);
    expect(() => seedCatalog(database, "cat-free-2")).toThrow(/UNIQUE/);
  });

  test("a snapshotted plan is frozen against update and delete", () => {
    const database = db();
    seedCatalog(database);

    expect(() =>
      database.raw.prepare("UPDATE plans SET monthly_price_cents = 900 WHERE id = 'free'").run(),
    ).toThrow(/plans is frozen once a catalog snapshot references it/);
    expect(() => database.raw.prepare("DELETE FROM plans WHERE id = 'free'").run()).toThrow(
      /plans is frozen once a catalog snapshot references it/,
    );
    // The refusals wrote nothing.
    const plan = database.raw
      .query("SELECT monthly_price_cents AS price FROM plans WHERE id = 'free'")
      .get() as { price: number | null };
    expect(plan.price).toBe(0);
  });

  test("a plan without a snapshot is still editable, so the first snapshot can capture it", () => {
    const database = db();
    seedCatalog(database);

    expect(() =>
      database.raw.prepare("UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'").run(),
    ).not.toThrow();
  });

  test("a NULL ceiling is the only unlimited state, and rates stay in range", () => {
    const database = db();

    expect(() =>
      database.raw
        .prepare(
          `INSERT INTO billing_catalog_versions (
             id, plan_id, effective_from, included_members, apps_per_workspace,
             shared_bot_allowed, included_credit_micros, credits_unlimited,
             rp_per_credit, byok_rate_bps, created_at
           ) VALUES ('bad-finite-unlimited', 'free', ?, 5, 1, 0, 100, 1, 20, 500, ?)`,
        )
        .run(AT, AT),
    ).toThrow(/CHECK/);

    expect(() =>
      database.raw
        .prepare(
          `INSERT INTO billing_catalog_versions (
             id, plan_id, effective_from, included_members, apps_per_workspace,
             shared_bot_allowed, included_credit_micros, credits_unlimited,
             rp_per_credit, byok_rate_bps, created_at
           ) VALUES ('bad-null-finite', 'free', ?, 5, 1, 0, NULL, 0, 20, 500, ?)`,
        )
        .run(AT, AT),
    ).toThrow(/CHECK/);

    expect(() =>
      database.raw
        .prepare(
          `INSERT INTO billing_catalog_versions (
             id, plan_id, effective_from, included_members, apps_per_workspace,
             shared_bot_allowed, included_credit_micros, credits_unlimited,
             rp_per_credit, byok_rate_bps, created_at
           ) VALUES ('bad-rate', 'free', ?, 5, 1, 0, 100, 0, 20, 1501, ?)`,
        )
        .run(AT, AT),
    ).toThrow(/CHECK/);
  });
});

describe("0142 inbox identity", () => {
  function seedEvent(
    database: TestD1,
    source: string,
    sourceEventId: string,
    sequence: number,
  ): void {
    database.raw
      .prepare(
        `INSERT INTO billing_events (
           source, source_event_id, workspace_id, sequence, type, occurred_at, effective_at,
           payload, payload_hash, outcome, received_at
         ) VALUES (?, ?, ?, ?, 'subscription.canceled', ?, ?, '{}', 'h', 'applied', ?)`,
      )
      .run(source, sourceEventId, WORKSPACE, sequence, AT, AT, AT);
  }

  test("a source event cannot be stored twice, but the same id under another source can", () => {
    const database = db();
    seedEvent(database, "gateway", "evt-1", 1);
    expect(() => seedEvent(database, "gateway", "evt-1", 2)).toThrow(/UNIQUE/);
    seedEvent(database, "operator", "evt-1", 2);
  });

  test("one workspace has one position per source stream", () => {
    const database = db();
    seedEvent(database, "gateway", "evt-1", 1);
    // A source partition owns its own positions, so the same number under a
    // different source is a different stream.
    seedEvent(database, "operator", "evt-2", 1);
    expect(() => seedEvent(database, "gateway", "evt-3", 1)).toThrow(/UNIQUE/);
    expect(() => seedEvent(database, "operator", "evt-4", 1)).toThrow(/UNIQUE/);
  });

  test("the outcome vocabulary is closed", () => {
    const database = db();
    expect(() =>
      database.raw
        .prepare(
          `INSERT INTO billing_events (
             source, source_event_id, workspace_id, sequence, type, occurred_at, effective_at,
             payload, payload_hash, outcome, received_at
           ) VALUES ('gateway', 'evt-9', ?, 1, 'subscription.canceled', ?, ?, '{}', 'h', 'replayed', ?)`,
        )
        .run(WORKSPACE, AT, AT, AT),
    ).toThrow(/CHECK/);
  });

  test("stored events are append-only", () => {
    const database = db();
    seedEvent(database, "gateway", "evt-1", 1);
    expect(() =>
      database.raw.prepare("UPDATE billing_events SET outcome = 'ignored_stale'").run(),
    ).toThrow(/append-only/);
    expect(() => database.raw.prepare("DELETE FROM billing_events").run()).toThrow(/append-only/);
  });
});

describe("0142 credit ledger references", () => {
  function seedEntry(
    database: TestD1,
    values: { id: string; lotId?: string | null; kind?: string; amount?: number; reviewId?: string | null; seq?: number | null; token?: string | null },
  ): void {
    database.raw
      .prepare(
        `INSERT INTO billing_credit_entries (
           id, workspace_id, lot_id, kind, amount_micros, review_id, seq, execution_token, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        values.id,
        WORKSPACE,
        values.lotId === undefined ? "lot-1" : values.lotId,
        values.kind ?? "consume",
        values.amount ?? -100,
        values.reviewId === undefined ? null : values.reviewId,
        values.seq === undefined ? null : values.seq,
        values.token === undefined ? null : values.token,
        AT,
      );
  }

  test("a lot's remaining balance can never exceed its grant or go negative", () => {
    const database = db();
    seedLot(database);
    expect(() =>
      database.raw.prepare("UPDATE billing_credit_lots SET remaining_micros = granted_micros + 1").run(),
    ).toThrow(/CHECK/);
    expect(() =>
      database.raw.prepare("UPDATE billing_credit_lots SET remaining_micros = -1").run(),
    ).toThrow(/CHECK/);
  });

  test("an entry cannot reference a lot that does not exist", () => {
    const database = db();
    expect(() => seedEntry(database, { id: "entry-1", lotId: "missing" })).toThrow(/FOREIGN KEY/);
  });

  test("a consumption references the existing usage row, and (review_id, seq) move together", () => {
    const database = db();
    seedLot(database);

    expect(() =>
      seedEntry(database, { id: "entry-1", reviewId: "review-1", seq: 1, token: "token-1" }),
    ).toThrow(/FOREIGN KEY/);

    seedUsage(database, "review-1", 1);
    seedEntry(database, { id: "entry-1", reviewId: "review-1", seq: 1, token: "token-1" });

    expect(() => seedEntry(database, { id: "entry-2", reviewId: "review-2" })).toThrow(/CHECK/);
    expect(() => seedEntry(database, { id: "entry-3", seq: 2 })).toThrow(/CHECK/);
  });

  test("a replayed grant, expiry or consumption cannot land twice", () => {
    const database = db();
    seedLot(database);
    seedUsage(database);

    seedEntry(database, { id: "grant-1", kind: "grant", amount: 1_000_000 });
    expect(() =>
      seedEntry(database, { id: "grant-2", kind: "grant", amount: 1_000_000 }),
    ).toThrow(/UNIQUE/);

    seedEntry(database, { id: "consume-1", reviewId: "review-1", seq: 1, token: "token-1" });
    expect(() =>
      seedEntry(database, { id: "consume-2", reviewId: "review-1", seq: 1, token: "token-1" }),
    ).toThrow(/UNIQUE/);

    seedEntry(database, { id: "expire-1", kind: "expire", amount: 1 });
    expect(() => seedEntry(database, { id: "expire-2", kind: "expire", amount: 1 })).toThrow(/UNIQUE/);
  });

  test("a zero-rate consumption needs no lot; a priced one still does", () => {
    const database = db();
    seedUsage(database, "review-1", 1);

    seedEntry(database, {
      id: "zero-1",
      lotId: null,
      amount: 0,
      reviewId: "review-1",
      seq: 1,
      token: "token-1",
    });
    expect(
      database.raw
        .query("SELECT lot_id, amount_micros FROM billing_credit_entries WHERE id = 'zero-1'")
        .get(),
    ).toEqual({ lot_id: null, amount_micros: 0 });

    expect(() =>
      seedEntry(database, {
        id: "priced-1",
        lotId: null,
        amount: -100,
        reviewId: "review-1",
        seq: 1,
        token: "token-2",
      }),
    ).toThrow(/CHECK/);
    expect(() =>
      seedEntry(database, { id: "grant-null", lotId: null, kind: "grant", amount: 5 }),
    ).toThrow(/CHECK/);
  });

  test("a no-lot zero-rate consumption is still one entry per execution", () => {
    const database = db();
    seedUsage(database);
    seedEntry(database, {
      id: "zero-1",
      lotId: null,
      amount: 0,
      reviewId: "review-1",
      seq: 1,
      token: "token-1",
    });
    expect(() =>
      seedEntry(database, {
        id: "zero-2",
        lotId: null,
        amount: 0,
        reviewId: "review-1",
        seq: 1,
        token: "token-1",
      }),
    ).toThrow(/UNIQUE/);
  });

  test("ledger entries are append-only", () => {
    const database = db();
    seedLot(database);
    seedEntry(database, { id: "entry-1", kind: "grant", amount: 5 });
    expect(() =>
      database.raw.prepare("UPDATE billing_credit_entries SET amount_micros = 1").run(),
    ).toThrow(/append-only/);
    expect(() => database.raw.prepare("DELETE FROM billing_credit_entries").run()).toThrow(
      /append-only/,
    );
  });

  test("an active hold is unresolved; a resolved one is never active", () => {
    const database = db();
    seedCatalog(database);
    const insert = database.raw.prepare(
      `INSERT INTO billing_credit_holds (
         execution_token, workspace_id, amount_micros, status, catalog_version_id,
         quota_profile_id, level, source, multiplier, created_at, expires_at, resolved_at
       ) VALUES (?, ?, ?, ?, 'cat-free-1', 'quota-v1', 'default', 'shared', 1, ?, ?, ?)`,
    );

    expect(() => insert.run("token-1", WORKSPACE, 500, "active", AT, AT, AT)).toThrow(/CHECK/);
    expect(() => insert.run("token-2", WORKSPACE, 500, "consumed", AT, AT, null)).toThrow(/CHECK/);
    insert.run("token-3", WORKSPACE, 500, "active", AT, AT, null);
    expect(() => insert.run("token-3", WORKSPACE, 500, "active", AT, AT, null)).toThrow(/UNIQUE|PRIMARY/);
  });

  test("a zero-rate hold is written and completed; a negative one is refused", () => {
    const database = db();
    seedCatalog(database);
    const insert = database.raw.prepare(
      `INSERT INTO billing_credit_holds (
         execution_token, workspace_id, amount_micros, status, catalog_version_id,
         quota_profile_id, level, source, multiplier, created_at, expires_at, resolved_at
       ) VALUES (?, ?, ?, ?, 'cat-free-1', 'quota-v1', 'default', 'shared', 1, ?, ?, ?)`,
    );
    const resolve = database.raw.prepare(
      "UPDATE billing_credit_holds SET status = 'consumed', resolved_at = ? WHERE execution_token = ?",
    );
    const read = database.raw.prepare(
      "SELECT amount_micros, status, resolved_at FROM billing_credit_holds WHERE execution_token = ?",
    );

    // A zero-rate BYOK preflight reserves nothing but keeps the identity.
    insert.run("token-zero", WORKSPACE, 0, "active", AT, AT, null);
    expect(read.get("token-zero")).toEqual({ amount_micros: 0, status: "active", resolved_at: null });
    resolve.run(AT, "token-zero");
    expect(read.get("token-zero")).toEqual({
      amount_micros: 0,
      status: "consumed",
      resolved_at: AT,
    });

    // A priced preflight and its completion are unchanged.
    insert.run("token-priced", WORKSPACE, 500, "active", AT, AT, null);
    resolve.run(AT, "token-priced");
    expect(read.get("token-priced")).toEqual({
      amount_micros: 500,
      status: "consumed",
      resolved_at: AT,
    });

    expect(() => insert.run("token-negative", WORKSPACE, -1, "active", AT, AT, null)).toThrow(/CHECK/);
  });
});

describe("0142 billing projection invariants", () => {
  test("past due always pins a grace deadline, and bracket dates move together", () => {
    const database = db();
    const insert = database.raw.prepare(
      `INSERT INTO workspace_billing_projection (
         workspace_id, plan_id, subscription_status, payment_status, current_period_start,
         current_period_end, cancel_at_period_end, grace_until, balance_micros,
         reserved_micros, included_remaining_micros, updated_at
       ) VALUES (?, 'free', ?, ?, ?, ?, 0, ?, 0, 0, 0, ?)`,
    );

    expect(() =>
      insert.run(WORKSPACE, "active", "past_due", AT, AT, null, AT),
    ).toThrow(/CHECK/);
    expect(() =>
      insert.run(WORKSPACE, "active", "current", AT, null, null, AT),
    ).toThrow(/CHECK/);
    insert.run(WORKSPACE, "active", "past_due", AT, AT, AT, AT);
  });
});

describe("0145 upgrades an existing command journal without touching its rows", () => {
  /** The schema as it stood BEFORE 0145, built from the real files. */
  function preUpgrade(): TestD1 {
    const database = new Database(":memory:");
    const through0144 = migrationsAfter(0).filter(
      (name) => migrationNumber(name) <= migrationNumber("0144_billing_deferred_last_attempt.sql"),
    );
    applyMigration(database, through0144);
    return wrapDb(database);
  }

  test("a populated pre-0145 row survives the upgrade with NULL identity columns", () => {
    const database = preUpgrade();
    // A journal row written by a release that predates the intent columns: the
    // server minted a random UUID and no lease existed.
    database.raw
      .prepare(
        `INSERT INTO billing_gateway_commands
           (command_id, workspace_id, kind, request, status, response, created_at, updated_at)
         VALUES ('legacy-uuid', ?, 'subscription.portal', '{"kind":"subscription.portal"}',
                 'sent', '{"url":"https://gateway.example.com/legacy"}', ?, ?)`,
      )
      .run(WORKSPACE, AT, AT);

    // The schema really is the pre-upgrade one: no intent columns yet.
    expect(columns(database, "billing_gateway_commands")).not.toContain("request_hash");

    // Apply ONLY the upgrade.
    applyMigration(database.raw, ["0145_billing_command_intent.sql"]);

    expect(columns(database, "billing_gateway_commands")).toEqual(
      expect.arrayContaining(["request_hash", "lease_token", "lease_until"]),
    );
    const row = database.raw
      .query(
        `SELECT command_id, request, status, response, request_hash, lease_token, lease_until
           FROM billing_gateway_commands WHERE command_id = 'legacy-uuid'`,
      )
      .get() as Record<string, unknown>;

    // Readable exactly as written: the response still replays, and the new
    // identity columns are NULL rather than fabricated.
    expect(row).toEqual({
      command_id: "legacy-uuid",
      request: '{"kind":"subscription.portal"}',
      status: "sent",
      response: '{"url":"https://gateway.example.com/legacy"}',
      request_hash: null,
      lease_token: null,
      lease_until: null,
    });
  });
});

describe("0152 partitions the inbox sequence by source", () => {
  const SEQUENCE_MIGRATION = "0152_billing_event_sequence_sources.sql";

  /** The schema as it stood before the source-partition rebuild, from the real files. */
  function preSequence(): TestD1 {
    const database = new Database(":memory:");
    const through0147 = migrationsAfter(0).filter(
      (name) => migrationNumber(name) <= migrationNumber("0147_billing_deferred_catalog_version.sql"),
    );
    applyMigration(database, through0147);
    return wrapDb(database);
  }

  function seedWorkspace(database: TestD1, workspaceId: string): void {
    database.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)")
      .run(workspaceId, workspaceId, workspaceId, AT);
  }

  function seedEvent(
    database: TestD1,
    source: string,
    sourceEventId: string,
    sequence: number,
    options: { outcome?: string; workspaceId?: string } = {},
  ): void {
    database.raw
      .prepare(
        `INSERT INTO billing_events (
           source, source_event_id, workspace_id, sequence, type, occurred_at, effective_at,
           payload, payload_hash, outcome, received_at
         ) VALUES (?, ?, ?, ?, 'subscription.renewed', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        source,
        sourceEventId,
        options.workspaceId ?? WORKSPACE,
        sequence,
        AT,
        AT,
        JSON.stringify({ subscriptionRef: "sub-1", planId: "pro", periodStart: AT, periodEnd: AT }),
        `hash-${sourceEventId}`,
        options.outcome ?? "applied",
        AT,
      );
  }

  function foreignKeys(
    database: TestD1,
    table: string,
  ): Array<{ table: string; from: string; to: string }> {
    return (
      database.raw.query(`PRAGMA foreign_key_list(${table})`).all() as Array<{
        table: string;
        from: string;
        to: string;
      }>
    ).map((row) => ({ table: row.table, from: row.from, to: row.to }));
  }

  test("existing rows, deferrals, foreign keys and append-only guards survive the rebuild", () => {
    const database = preSequence();
    seedEvent(database, "gateway", "evt-g1", 1);
    seedEvent(database, "gateway", "evt-g2", 2, { outcome: "deferred" });
    seedEvent(database, "operator", "evt-o1", 3);
    seedEvent(database, "system", "evt-s1", 4);
    database.raw
      .prepare(
        `INSERT INTO billing_deferred_events (
           source, source_event_id, workspace_id, due_at, applied_at, superseded_at,
           catalog_version_id, last_attempt_at
         ) VALUES ('gateway', 'evt-g2', ?, '2027-01-05T00:00:00.000Z', NULL, NULL, NULL, ?)`,
      )
      .run(WORKSPACE, AT);

    applyMigration(database.raw, [SEQUENCE_MIGRATION]);

    expect(columns(database, "billing_events")).toEqual([
      "source",
      "source_event_id",
      "workspace_id",
      "sequence",
      "version",
      "type",
      "occurred_at",
      "effective_at",
      "payload",
      "payload_hash",
      "outcome",
      "received_at",
    ]);
    // Every row is readable exactly as written: no sequence is renumbered.
    expect(
      database.raw
        .query(
          "SELECT source, source_event_id, workspace_id, sequence, version, outcome FROM billing_events ORDER BY source_event_id",
        )
        .all(),
    ).toEqual([
      { source: "gateway", source_event_id: "evt-g1", workspace_id: WORKSPACE, sequence: 1, version: 1, outcome: "applied" },
      { source: "gateway", source_event_id: "evt-g2", workspace_id: WORKSPACE, sequence: 2, version: 1, outcome: "deferred" },
      { source: "operator", source_event_id: "evt-o1", workspace_id: WORKSPACE, sequence: 3, version: 1, outcome: "applied" },
      { source: "system", source_event_id: "evt-s1", workspace_id: WORKSPACE, sequence: 4, version: 1, outcome: "applied" },
    ]);
    expect(
      database.raw
        .query("SELECT source_event_id, due_at, applied_at, superseded_at FROM billing_deferred_events")
        .get(),
    ).toEqual({
      source_event_id: "evt-g2",
      due_at: "2027-01-05T00:00:00.000Z",
      applied_at: null,
      superseded_at: null,
    });

    // The referencing FK still names the rebuilt parent and is still enforced.
    const keys = foreignKeys(database, "billing_deferred_events");
    expect(keys).toContainEqual({ table: "billing_events", from: "source", to: "source" });
    expect(keys).toContainEqual({ table: "billing_events", from: "source_event_id", to: "source_event_id" });
    expect(() =>
      database.raw
        .prepare(
          `INSERT INTO billing_deferred_events (source, source_event_id, workspace_id, due_at)
           VALUES ('gateway', 'evt-missing', ?, '2027-01-05T00:00:00.000Z')`,
        )
        .run(WORKSPACE),
    ).toThrow(/FOREIGN KEY/);

    expect(triggerNames(database)).toEqual(
      expect.arrayContaining(["billing_events_no_update", "billing_events_no_delete"]),
    );
    expect(() =>
      database.raw.prepare("UPDATE billing_events SET outcome = 'ignored_stale'").run(),
    ).toThrow(/append-only/);
    expect(() => database.raw.prepare("DELETE FROM billing_events").run()).toThrow(/append-only/);
  });

  test("the unique key is per source and the source event identity survives", () => {
    const database = preSequence();
    seedEvent(database, "operator", "evt-1", 1);
    applyMigration(database.raw, [SEQUENCE_MIGRATION]);

    // The same position in another source is a different stream.
    seedEvent(database, "gateway", "evt-9", 1);
    // One stream still owns a position once.
    expect(() => seedEvent(database, "operator", "evt-2", 1)).toThrow(/UNIQUE/);
    // The transport identity is still unique per source.
    expect(() => seedEvent(database, "operator", "evt-1", 2)).toThrow(/UNIQUE/);
    seedEvent(database, "gateway", "evt-1", 2);
  });

  test("source counters are seeded only for local sources from each stream's maximum", () => {
    const database = preSequence();
    seedWorkspace(database, "ws-gateway-only");
    seedWorkspace(database, "ws-operator-only");
    seedEvent(database, "gateway", "evt-g1", 1);
    seedEvent(database, "gateway", "evt-g2", 2);
    seedEvent(database, "system", "evt-s1", 3);
    seedEvent(database, "operator", "evt-o1", 4);
    seedEvent(database, "operator", "evt-o2", 7);
    seedEvent(database, "gateway", "evt-g3", 9, { workspaceId: "ws-gateway-only" });
    seedEvent(database, "operator", "evt-o3", 2, { workspaceId: "ws-operator-only" });

    applyMigration(database.raw, [SEQUENCE_MIGRATION]);

    expect(
      database.raw
        .query(
          "SELECT workspace_id, source, next_sequence FROM billing_event_sequence_counters ORDER BY workspace_id, source",
        )
        .all(),
    ).toEqual([
      { workspace_id: WORKSPACE, source: "operator", next_sequence: 8 },
      { workspace_id: WORKSPACE, source: "system", next_sequence: 4 },
      { workspace_id: "ws-operator-only", source: "operator", next_sequence: 3 },
    ]);
    // The gateway stream stays private to the gateway: no row, no seed.
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM billing_event_sequence_counters WHERE source = 'gateway'")
        .get(),
    ).toEqual({ n: 0 });
  });

  test("a counter is positive and exists only for a local source", () => {
    const database = db();
    // 0 is the allocation-race sentinel the 0154 trigger names; the column
    // CHECK still refuses every other out-of-domain value.
    expect(() =>
      database.raw
        .prepare(
          "INSERT INTO billing_event_sequence_counters (workspace_id, source, next_sequence) VALUES (?, 'operator', 0)",
        )
        .run(WORKSPACE),
    ).toThrow(/billing allocation race/);
    expect(() =>
      database.raw
        .prepare(
          "INSERT INTO billing_event_sequence_counters (workspace_id, source, next_sequence) VALUES (?, 'operator', -1)",
        )
        .run(WORKSPACE),
    ).toThrow(/CHECK/);
    expect(() =>
      database.raw
        .prepare(
          "INSERT INTO billing_event_sequence_counters (workspace_id, source, next_sequence) VALUES (?, 'gateway', 2)",
        )
        .run(WORKSPACE),
    ).toThrow(/CHECK/);
  });
});

describe("0154 admission order is the commit order", () => {
  const ADMISSION_MIGRATION = "0154_billing_event_admission_order.sql";

  /** The schema every deployment reaches before the admission log, from the real files. */
  function preAdmission(): TestD1 {
    const database = new Database(":memory:");
    applyMigration(
      database,
      migrationsAfter(0).filter(
        (name) => migrationNumber(name) < migrationNumber(ADMISSION_MIGRATION),
      ),
    );
    return wrapDb(database);
  }

  function seedEvent(
    database: TestD1,
    source: string,
    sourceEventId: string,
    sequence: number,
    receivedAt: string,
    version = 1,
  ): void {
    database.raw
      .prepare(
        `INSERT INTO billing_events (
           source, source_event_id, workspace_id, sequence, version, type, occurred_at,
           effective_at, payload, payload_hash, outcome, received_at
         ) VALUES (?, ?, ?, ?, ?, 'subscription.started', ?, ?, '{}', ?, 'applied', ?)`,
      )
      .run(
        source,
        sourceEventId,
        WORKSPACE,
        sequence,
        version,
        AT,
        AT,
        `hash-${sourceEventId}`,
        receivedAt,
      );
  }

  test("existing rows are seeded in their version-1 workspace sequence order", () => {
    const database = preAdmission();
    // `received_at` deliberately runs opposite to the stored sequence: version 1
    // ordered one workspace stream, and that sequence is the history to restore.
    seedEvent(database, "gateway", "evt-first", 1, "2026-12-03T00:00:00.000Z");
    seedEvent(database, "operator", "evt-second", 2, "2026-12-01T00:00:00.000Z");
    seedEvent(database, "system", "evt-third", 3, "2026-12-02T00:00:00.000Z");

    applyMigration(database.raw, [ADMISSION_MIGRATION]);

    expect(columns(database, "billing_event_admission_order")).toEqual([
      "ordinal",
      "source",
      "source_event_id",
      "workspace_id",
    ]);
    expect(
      database.raw
        .query("SELECT source_event_id FROM billing_event_admission_order ORDER BY ordinal")
        .all(),
    ).toEqual([
      { source_event_id: "evt-first" },
      { source_event_id: "evt-second" },
      { source_event_id: "evt-third" },
    ]);
    // Every stored event received exactly one admission row.
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_event_admission_order").get(),
    ).toEqual({ n: 3 });
  });

  test("a database that already holds version-2 rows refuses the backfill", () => {
    const database = preAdmission();
    // One stored version-2 row is enough: the envelope version is the contract,
    // and it needs no cross-source collision to be visible.
    seedEvent(database, "gateway", "evt-v2", 1, "2026-12-01T00:00:00.000Z", 2);

    expect(() => applyMigration(database.raw, [ADMISSION_MIGRATION])).toThrow(
      /already holds version-2 rows/,
    );
    // The refused migration left no partial schema behind.
    expect(() =>
      database.raw.query("SELECT COUNT(*) AS n FROM billing_event_admission_order").get(),
    ).toThrow(/no such table/);
  });

  test("one admission row per source event, and new ordinals follow the stored maximum", () => {
    const database = db();
    const insert = database.raw.prepare(
      "INSERT INTO billing_event_admission_order (source, source_event_id, workspace_id) VALUES (?, ?, ?)",
    );
    insert.run("gateway", "evt-1", WORKSPACE);
    insert.run("operator", "evt-1", WORKSPACE);
    // The same event identity under one source is one admission.
    expect(() => insert.run("gateway", "evt-1", WORKSPACE)).toThrow(/UNIQUE/);

    const ordinals = database.raw
      .query<{ ordinal: number }, []>(
        "SELECT ordinal FROM billing_event_admission_order ORDER BY ordinal",
      )
      .all();
    expect(ordinals).toHaveLength(2);
    expect(ordinals[0]!.ordinal).toBeLessThan(ordinals[1]!.ordinal);
  });

  test("the allocation sentinel names the race, and the counter still refuses overflow", () => {
    const database = db();
    expect(() =>
      database.raw
        .prepare(
          "INSERT INTO billing_event_sequence_counters (workspace_id, source, next_sequence) VALUES (?, 'operator', 0)",
        )
        .run(WORKSPACE),
    ).toThrow(/billing allocation race/);
    expect(() =>
      database.raw
        .prepare(
          "INSERT INTO billing_event_sequence_counters (workspace_id, source, next_sequence) VALUES (?, 'operator', 9007199254740992)",
        )
        .run(WORKSPACE),
    ).toThrow(/CHECK/);
  });
});

describe("0153 records a full refund of a not-yet-active period", () => {
  const REFUND_MIGRATION = "0153_billing_period_refunds.sql";

  function columns(database: TestD1, table: string): string[] {
    return (database.raw.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
  }

  function indexColumns(database: TestD1, name: string): string[] {
    return (database.raw.query(`PRAGMA index_info(${name})`).all() as Array<{ name: string | null }>).map(
      (row) => row.name ?? "",
    );
  }

  function seedEvent(database: TestD1, sourceEventId: string, sequence = 1): void {
    database.raw
      .prepare(
        `INSERT INTO billing_events (
           source, source_event_id, workspace_id, sequence, version, type, occurred_at,
           effective_at, payload, payload_hash, outcome, received_at
         ) VALUES ('gateway', ?, ?, ?, 2, 'subscription.refunded', ?, ?, '{}', ?, 'applied', ?)`,
      )
      .run(sourceEventId, WORKSPACE, sequence, AT, AT, `hash-${sourceEventId}`, AT);
  }

  function seedRefund(database: TestD1, overrides: { refundId?: string; eventId?: string } = {}): void {
    database.raw
      .prepare(
        `INSERT INTO billing_period_refunds (
           source, source_event_id, workspace_id, subscription_ref, period_start,
           refund_id, kind, cumulative_amount_cents, received_at
         ) VALUES ('gateway', ?, ?, 'sub-1', '2027-01-05T00:00:00.000Z', ?, 'full', 2000, ?)`,
      )
      .run(overrides.eventId ?? "evt-refund", WORKSPACE, overrides.refundId ?? "refund-1", AT);
  }

  test("the migration applies to a fresh database and sorts before the admission order", () => {
    const chain = migrationsAfter(0);
    const admission = "0154_billing_event_admission_order.sql";
    // Presence first: a missing or renumbered file leaves `indexOf` at -1, so
    // the comparison below only means something once all three are named.
    expect(chain).toContain("0152_billing_event_sequence_sources.sql");
    expect(chain).toContain(REFUND_MIGRATION);
    expect(chain).toContain(admission);
    expect(chain.indexOf(REFUND_MIGRATION)).toBeLessThan(chain.indexOf(admission));
    expect(columns(createMigratedTestD1(), "billing_period_refunds")).toEqual([
      "source",
      "source_event_id",
      "workspace_id",
      "subscription_ref",
      "period_start",
      "refund_id",
      "kind",
      "cumulative_amount_cents",
      "received_at",
    ]);
  });

  test("the period index and the one-refund-per-period identity exist", () => {
    const database = createMigratedTestD1();
    expect(indexColumns(database, "billing_period_refunds_period")).toEqual([
      "workspace_id",
      "subscription_ref",
      "period_start",
    ]);

    seedEvent(database, "evt-refund");
    seedRefund(database);
    // The same transport identity cannot be recorded twice — the primary key.
    // A DIFFERENT refund id keeps the four-column business identity distinct, so
    // only `(source, source_event_id)` can refuse this row.
    expect(() => seedRefund(database, { refundId: "refund-other" })).toThrow(
      /UNIQUE constraint failed: billing_period_refunds\.source, billing_period_refunds\.source_event_id/,
    );

    // A DIFFERENT valid inbox identity carrying the same business refund of the
    // same period is refused by the four-column identity, not by the inbox key:
    // each insert below is a distinct row of `billing_events`.
    seedEvent(database, "evt-refund-other", 2);
    expect(() => seedRefund(database, { eventId: "evt-refund-other" })).toThrow(
      /UNIQUE constraint failed: billing_period_refunds\.workspace_id, billing_period_refunds\.subscription_ref, billing_period_refunds\.period_start, billing_period_refunds\.refund_id/,
    );
    expect(database.raw.query("SELECT COUNT(*) AS n FROM billing_period_refunds").get()).toEqual({ n: 1 });
  });

  test("only a full refund has a defined outcome, and the rows are append-only", () => {
    const database = createMigratedTestD1();
    seedEvent(database, "evt-refund");
    expect(() =>
      database.raw
        .prepare(
          `INSERT INTO billing_period_refunds (
             source, source_event_id, workspace_id, subscription_ref, period_start,
             refund_id, kind, cumulative_amount_cents, received_at
           ) VALUES ('gateway', 'evt-refund', ?, 'sub-1', '2027-01-05T00:00:00.000Z',
                     'refund-1', 'partial', 500, ?)`,
        )
        .run(WORKSPACE, AT),
    ).toThrow(/CHECK/);

    seedRefund(database);
    expect(() =>
      database.raw.prepare("UPDATE billing_period_refunds SET refund_id = 'other'").run(),
    ).toThrow(/append-only/);
    expect(() => database.raw.prepare("DELETE FROM billing_period_refunds").run()).toThrow(
      /append-only/,
    );
  });
});

describe("0175 adds Top-Up packs and widens the command journal", () => {
  const TOPUP_MIGRATION = "0175_billing_topup_packs.sql";
  const PREVIOUS_MIGRATION = "0173_ops_control_plane_keys.sql";

  function insertTopupVersion(
    database: TestD1,
    overrides: {
      id?: string;
      packId?: string;
      effectiveFrom?: string;
      priceCents?: number | null;
      creditMicros?: number;
      maxQuantity?: number;
    } = {},
  ): void {
    const packId = overrides.packId ?? "topup_100";
    const effectiveFrom = overrides.effectiveFrom ?? AT;
    database.raw
      .prepare(
        `INSERT INTO billing_topup_catalog_versions (
           id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        overrides.id ?? `${packId}:${effectiveFrom}`,
        packId,
        effectiveFrom,
        overrides.priceCents === undefined ? 1000 : overrides.priceCents,
        overrides.creditMicros ?? 100_000_000,
        overrides.maxQuantity ?? 10,
        AT,
      );
  }

  test("applies after 0173 with foreign keys on, seeds topup_100 and shapes the three tables", () => {
    expect(migrationsAfter(173)).toContain(TOPUP_MIGRATION);

    const database = createMigratedTestD1();
    expect(
      (database.raw.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys,
    ).toBe(1);
    expect(database.raw.query("PRAGMA foreign_key_check").all()).toEqual([]);

    expect(columns(database, "billing_topup_packs")).toEqual([
      "id",
      "name",
      "credit_micros",
      "max_quantity",
      "sort_order",
      "active",
      "created_at",
      "updated_at",
    ]);
    expect(columns(database, "billing_topup_catalog_versions")).toEqual([
      "id",
      "pack_id",
      "effective_from",
      "price_cents",
      "credit_micros",
      "max_quantity",
      "created_at",
    ]);
    expect(columns(database, "billing_topup_purchases")).toEqual([
      "workspace_id",
      "purchase_ref",
      "lot_id",
      "pack_id",
      "pack_version_id",
      "quantity",
      "amount_cents",
      "refunded_cents",
      "purchased_at",
      "created_at",
      "updated_at",
    ]);
    expect(
      database.raw
        .query(
          `SELECT id, name, credit_micros, max_quantity, sort_order, active
             FROM billing_topup_packs WHERE id = 'topup_100'`,
        )
        .get(),
    ).toEqual({
      id: "topup_100",
      name: "100 Credits",
      credit_micros: 100_000_000,
      max_quantity: 10,
      sort_order: 10,
      active: 1,
    });
  });

  test("rebuilds billing_gateway_commands with all eleven columns and preserves existing rows verbatim", () => {
    const database = new Database(":memory:");
    applyMigration(
      database,
      migrationsAfter(0).filter(
        (name) => migrationNumber(name) <= migrationNumber(PREVIOUS_MIGRATION),
      ),
    );
    const test = wrapDb(database);
    expect(columns(test, "billing_gateway_commands")).toEqual([
      "command_id",
      "workspace_id",
      "kind",
      "request",
      "status",
      "response",
      "created_at",
      "updated_at",
      "request_hash",
      "lease_token",
      "lease_until",
    ]);

    test.raw
      .prepare(
        `INSERT INTO billing_gateway_commands (
           command_id, workspace_id, kind, request, status, response, created_at, updated_at,
           request_hash, lease_token, lease_until
         ) VALUES ('cmd-legacy', ?, 'subscription.checkout', '{"kind":"subscription.checkout"}',
                   'sent', '{"url":"https://gateway.example.com/legacy"}', ?, ?,
                   'legacy-hash', 'legacy-lease', '2026-12-02T00:00:00.000Z')`,
      )
      .run(WORKSPACE, AT, AT);

    applyMigration(database, [TOPUP_MIGRATION]);

    expect(
      (test.raw.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys,
    ).toBe(1);
    expect(columns(test, "billing_gateway_commands")).toEqual([
      "command_id",
      "workspace_id",
      "kind",
      "request",
      "status",
      "response",
      "created_at",
      "updated_at",
      "request_hash",
      "lease_token",
      "lease_until",
    ]);
    expect(
      test.raw
        .query(
          `SELECT command_id, workspace_id, kind, request, status, response, created_at, updated_at,
                  request_hash, lease_token, lease_until
             FROM billing_gateway_commands WHERE command_id = 'cmd-legacy'`,
        )
        .get(),
    ).toEqual({
      command_id: "cmd-legacy",
      workspace_id: WORKSPACE,
      kind: "subscription.checkout",
      request: '{"kind":"subscription.checkout"}',
      status: "sent",
      response: '{"url":"https://gateway.example.com/legacy"}',
      created_at: AT,
      updated_at: AT,
      request_hash: "legacy-hash",
      lease_token: "legacy-lease",
      lease_until: "2026-12-02T00:00:00.000Z",
    });

    test.raw
      .prepare(
        `INSERT INTO billing_gateway_commands (
           command_id, workspace_id, kind, request, status, created_at, updated_at
         ) VALUES ('cmd-topup', ?, 'credit.top_up_checkout', '{}', 'pending', ?, ?)`,
      )
      .run(WORKSPACE, AT, AT);
    expect(() =>
      test.raw
        .prepare(
          `INSERT INTO billing_gateway_commands (
             command_id, workspace_id, kind, request, status, created_at, updated_at
           ) VALUES ('cmd-bad', ?, 'credit.unknown', '{}', 'pending', ?, ?)`,
        )
        .run(WORKSPACE, AT, AT),
    ).toThrow(/CHECK/);
  });

  test("top-up catalog versions reject UPDATE and DELETE and enforce pack references", () => {
    const database = createMigratedTestD1();
    insertTopupVersion(database);

    expect(() =>
      database.raw
        .prepare("UPDATE billing_topup_catalog_versions SET price_cents = 1 WHERE id = ?")
        .run(`topup_100:${AT}`),
    ).toThrow(/immutable/);
    expect(() =>
      database.raw.prepare("DELETE FROM billing_topup_catalog_versions").run(),
    ).toThrow(/immutable/);

    expect(() => insertTopupVersion(database, { packId: "ghost" })).toThrow(/FOREIGN KEY/);
    expect(() =>
      insertTopupVersion(database, { effectiveFrom: "2026-12-02T00:00:00.000Z", priceCents: 0 }),
    ).toThrow(/CHECK/);
    expect(() =>
      insertTopupVersion(database, {
        effectiveFrom: "2026-12-03T00:00:00.000Z",
        maxQuantity: 0,
      }),
    ).toThrow(/CHECK/);
  });
});

describe("0177 adds the proxy call ledger and segment hold attribution", () => {
  const SEGMENT_MIGRATION = "0177_proxy_segment_billing.sql";
  const PREVIOUS_MIGRATION = "0176_user_github_created_at.sql";

  function ledgerColumns(database: TestD1): Array<{
    name: string;
    type: string;
    notnull: number;
    pk: number;
  }> {
    return database.raw
      .query(
        `SELECT name, type, "notnull", pk FROM pragma_table_info('proxy_call_ledger') ORDER BY cid`,
      )
      .all() as Array<{ name: string; type: string; notnull: number; pk: number }>;
  }

  test("applies after 0176 and shapes proxy_call_ledger with its primary key and index", () => {
    expect(migrationsAfter(176)).toContain(SEGMENT_MIGRATION);

    const database = db();
    expect(database.raw.query("PRAGMA foreign_key_check").all()).toEqual([]);

    expect(ledgerColumns(database)).toEqual([
      { name: "attempt_id", type: "TEXT", notnull: 1, pk: 1 },
      { name: "call_seq", type: "INTEGER", notnull: 1, pk: 2 },
      { name: "segment_id", type: "TEXT", notnull: 1, pk: 0 },
      { name: "workspace_id", type: "TEXT", notnull: 1, pk: 0 },
      { name: "bot_id", type: "TEXT", notnull: 1, pk: 0 },
      { name: "source", type: "TEXT", notnull: 1, pk: 0 },
      { name: "multiplier", type: "REAL", notnull: 1, pk: 0 },
      { name: "provider", type: "TEXT", notnull: 1, pk: 0 },
      { name: "model", type: "TEXT", notnull: 0, pk: 0 },
      { name: "key_id", type: "TEXT", notnull: 0, pk: 0 },
      { name: "config_digest", type: "TEXT", notnull: 1, pk: 0 },
      { name: "started_at", type: "TEXT", notnull: 1, pk: 0 },
      { name: "outcome", type: "TEXT", notnull: 1, pk: 0 },
      { name: "token_usage_json", type: "TEXT", notnull: 0, pk: 0 },
    ]);

    const index = database.raw
      .query(
        `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'proxy_call_ledger' AND name = 'proxy_call_ledger_segment'`,
      )
      .get() as { name: string; sql: string } | null;
    expect(index?.name).toBe("proxy_call_ledger_segment");
    expect(index?.sql).toMatch(/ON proxy_call_ledger\(segment_id\)/);
  });

  test("proxy_call_ledger enforces the composite primary key and closed value domains", () => {
    const database = db();
    const insert = database.raw.prepare(
      `INSERT INTO proxy_call_ledger (
         attempt_id, call_seq, segment_id, workspace_id, bot_id, source, multiplier,
         provider, model, key_id, config_digest, started_at, outcome, token_usage_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const base: Array<string | number | null> = [
      "attempt-1",
      1,
      "attempt-1:bot-a",
      WORKSPACE,
      "bot-a",
      "byok",
      1,
      "openai",
      "gpt-test",
      "0123456789abcdef",
      "d".repeat(64),
      AT,
      "ok",
      null,
    ];
    insert.run(...base);
    expect(() => insert.run(...base)).toThrow(/UNIQUE/);
    const second = [...base];
    second[1] = 2;
    expect(() => insert.run(...second)).not.toThrow();

    const badSource = [...base];
    badSource[0] = "attempt-2";
    badSource[5] = "unknown";
    expect(() => insert.run(...badSource)).toThrow(/CHECK/);

    const badMultiplier = [...base];
    badMultiplier[0] = "attempt-3";
    badMultiplier[6] = 0;
    expect(() => insert.run(...badMultiplier)).toThrow(/CHECK/);
  });

  test("billing_credit_holds gains nullable bot_id and segment_id and keeps historical rows readable", () => {
    const database = new Database(":memory:");
    applyMigration(
      database,
      migrationsAfter(0).filter(
        (name) => migrationNumber(name) <= migrationNumber(PREVIOUS_MIGRATION),
      ),
    );
    const test = wrapDb(database);
    seedCatalog(test, "cat-legacy");
    test.raw
      .prepare(
        `INSERT INTO billing_credit_holds (
           execution_token, workspace_id, amount_micros, status, catalog_version_id,
           review_id, quota_profile_id, level, source, multiplier, period_start,
           subscription_ref, created_at, expires_at, resolved_at
         ) VALUES ('hold-legacy', ?, 300000, 'active', 'cat-legacy', 'review-legacy',
                   'quota-v1', 'quick', 'shared', 1, NULL, NULL, ?, ?, NULL)`,
      )
      .run(WORKSPACE, AT, AT);

    applyMigration(database, [SEGMENT_MIGRATION]);

    const columnsInfo = test.raw
      .query(
        `SELECT name, "notnull" FROM pragma_table_info('billing_credit_holds')
          WHERE name IN ('bot_id', 'segment_id') ORDER BY cid`,
      )
      .all() as Array<{ name: string; notnull: number }>;
    expect(columnsInfo).toEqual([
      { name: "bot_id", notnull: 0 },
      { name: "segment_id", notnull: 0 },
    ]);
    expect(
      test.raw
        .query(
          `SELECT execution_token, workspace_id, amount_micros, status, review_id, bot_id, segment_id
             FROM billing_credit_holds WHERE execution_token = 'hold-legacy'`,
        )
        .get(),
    ).toEqual({
      execution_token: "hold-legacy",
      workspace_id: WORKSPACE,
      amount_micros: 300000,
      status: "active",
      review_id: "review-legacy",
      bot_id: null,
      segment_id: null,
    });

    test.raw
      .prepare(
        `INSERT INTO billing_credit_holds (
           execution_token, workspace_id, amount_micros, status, catalog_version_id,
           review_id, quota_profile_id, level, source, multiplier, period_start,
           subscription_ref, created_at, expires_at, resolved_at, bot_id, segment_id
         ) VALUES ('hold-segment', ?, 300000, 'active', 'cat-legacy', 'review-segment',
                   'quota-v1', 'quick', 'shared', 1, NULL, NULL, ?, ?, NULL, 'bot-a', 'attempt-1:bot-a')`,
      )
      .run(WORKSPACE, AT, AT);
    expect(
      test.raw
        .query(
          `SELECT bot_id, segment_id FROM billing_credit_holds WHERE execution_token = 'hold-segment'`,
        )
        .get(),
    ).toEqual({ bot_id: "bot-a", segment_id: "attempt-1:bot-a" });
  });
});

const PRO_UNLIMITED_MIGRATION = "0180_pro_unlimited_members.sql";

function through0179(): TestD1 {
  const database = new Database(":memory:");
  applyMigration(
    database,
    migrationsAfter(0).filter((name) => migrationNumber(name) < migrationNumber(PRO_UNLIMITED_MIGRATION)),
  );
  return wrapDb(database);
}

function insertCatalogVersion(
  database: TestD1,
  input: {
    id: string;
    planId: string;
    effectiveFrom: string;
    priceCents?: number | null;
    includedMembers?: number | null;
    appsPerWorkspace?: number | null;
    sharedBotAllowed?: number;
    includedCreditMicros?: number | null;
    creditsUnlimited?: number;
    rpPerCredit?: number;
    byokRateBps?: number;
  },
): void {
  database.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.planId,
      input.effectiveFrom,
      input.priceCents ?? 0,
      input.includedMembers === undefined ? 5 : input.includedMembers,
      input.appsPerWorkspace === undefined ? 10 : input.appsPerWorkspace,
      input.sharedBotAllowed ?? 1,
      input.includedCreditMicros === undefined ? 1_000_000_000 : input.includedCreditMicros,
      input.creditsUnlimited ?? 0,
      input.rpPerCredit ?? 20,
      input.byokRateBps ?? 500,
      AT,
    );
}

/** Split a migration into statements while keeping CREATE TRIGGER ... END intact. */
function splitMigrationStatements(script: string): string[] {
  const statements: string[] = [];
  let current = "";
  let hasCode = false;
  let quote: string | null = null;
  let inTrigger = false;
  let triggerDepth = 0;
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index]!;
    const next = script[index + 1];
    if (quote !== null) {
      current += char;
      if (char === quote) {
        if (next === quote) {
          current += quote;
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "-" && next === "-") {
      const end = script.indexOf("\n", index);
      const stop = end === -1 ? script.length : end;
      current += script.slice(index, stop);
      index = stop - 1;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      hasCode = true;
      current += char;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let end = index + 1;
      while (end < script.length && /[A-Za-z_]/.test(script[end]!)) end += 1;
      const word = script.slice(index, end);
      if (/^create$/i.test(word) && /^\s+trigger\b/i.test(script.slice(end))) {
        inTrigger = true;
      } else if (inTrigger && /^begin$/i.test(word)) {
        triggerDepth += 1;
      } else if (inTrigger && /^end$/i.test(word)) {
        triggerDepth -= 1;
      }
      current += word;
      hasCode = true;
      index = end - 1;
      continue;
    }
    if (char === ";" && (!inTrigger || triggerDepth === 0)) {
      if (hasCode) statements.push(current.trim());
      current = "";
      hasCode = false;
      inTrigger = false;
      continue;
    }
    if (!/\s/.test(char)) hasCode = true;
    current += char;
  }
  if (hasCode) statements.push(current.trim());
  return statements;
}

function assertLightweightBillingStagingTable(database: TestD1, table: string): void {
  const info = database.raw.query(`PRAGMA table_info(${table})`).all() as Array<{ pk: number }>;
  expect(info.length).toBeGreaterThan(0);
  expect(info.every((column) => column.pk === 0), `${table} pk`).toBe(true);
  expect(database.raw.query(`PRAGMA foreign_key_list(${table})`).all(), `${table} fk`).toEqual([]);
  const indexes = database.raw.query(`PRAGMA index_list(${table})`).all() as Array<{
    unique: number;
  }>;
  expect(indexes.filter((index) => index.unique === 1), `${table} unique`).toEqual([]);
  const sql =
    (
      database.raw
        .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table) as { sql: string } | null
    )?.sql ?? "";
  expect(sql).not.toMatch(/\bPRIMARY\s+KEY\b/i);
  expect(sql).not.toMatch(/\bREFERENCES\b/i);
  expect(sql).not.toMatch(/\bUNIQUE\b/i);
  expect(sql).not.toMatch(/\bCHECK\b/i);
}

describe("0180 pro unlimited members and catalog sellability", () => {
  test("applies after 0179 with existing catalog rows, preserving rows and constraints", () => {
    const database = through0179();
    insertCatalogVersion(database, {
      id: `pro:${AT}`,
      planId: "pro",
      effectiveFrom: AT,
      priceCents: 1900,
      includedMembers: 5,
      appsPerWorkspace: 10,
      sharedBotAllowed: 1,
      includedCreditMicros: 1_000_000_000,
    });
    insertCatalogVersion(database, {
      id: `free:${AT}`,
      planId: "free",
      effectiveFrom: AT,
      priceCents: 0,
      includedMembers: 5,
      appsPerWorkspace: 0,
      sharedBotAllowed: 0,
      includedCreditMicros: 100_000_000,
    });
    const plansBefore = database.raw.query("SELECT * FROM plans ORDER BY id").all() as Array<{
      id: string;
    }>;
    const catalogBefore = database.raw
      .query("SELECT * FROM billing_catalog_versions ORDER BY id")
      .all();
    expect(plansBefore.map((row) => row.id)).toEqual(["free", "pro", "unlimited"]);
    expect(catalogBefore).toHaveLength(2);

    applyMigration(database.raw, [PRO_UNLIMITED_MIGRATION]);

    expect(columns(database, "plans")).toEqual([
      "id",
      "name",
      "monthly_price_cents",
      "included_members",
      "extra_member_price_cents",
      "apps_per_workspace",
      "created_at",
      "shared_bot_allowed",
      "sellable",
    ]);
    expect(database.raw.query("SELECT * FROM plans ORDER BY id").all()).toEqual([
      {
        id: "free",
        name: "Free",
        monthly_price_cents: 0,
        included_members: 5,
        extra_member_price_cents: null,
        apps_per_workspace: 1,
        created_at: "2026-10-24T00:00:00.000Z",
        shared_bot_allowed: 0,
        sellable: 1,
      },
      {
        id: "pro",
        name: "Pro",
        monthly_price_cents: null,
        included_members: null,
        extra_member_price_cents: null,
        apps_per_workspace: 10,
        created_at: "2026-10-24T00:00:00.000Z",
        shared_bot_allowed: 1,
        sellable: 1,
      },
      {
        id: "unlimited",
        name: "Unlimited",
        monthly_price_cents: null,
        included_members: null,
        extra_member_price_cents: null,
        apps_per_workspace: null,
        created_at: "2026-10-25T00:00:00.000Z",
        shared_bot_allowed: 1,
        sellable: 0,
      },
    ]);

    expect(columns(database, "billing_catalog_versions")).toEqual([
      "id",
      "plan_id",
      "effective_from",
      "price_cents",
      "included_members",
      "apps_per_workspace",
      "shared_bot_allowed",
      "included_credit_micros",
      "credits_unlimited",
      "rp_per_credit",
      "byok_rate_bps",
      "created_at",
    ]);
    expect(
      database.raw.query("SELECT * FROM billing_catalog_versions ORDER BY id").all(),
    ).toEqual(catalogBefore);
    expect(triggerNames(database)).toEqual(
      expect.arrayContaining([
        "plans_frozen_once_snapshotted",
        "plans_frozen_once_snapshotted_delete",
        "billing_catalog_versions_no_update",
        "billing_catalog_versions_no_delete",
      ]),
    );
    expect(database.raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      database.raw.query("PRAGMA foreign_key_list(billing_catalog_versions)").all(),
    ).toEqual([
      expect.objectContaining({ table: "plans", from: "plan_id", to: "id" }),
    ]);

    // A pro snapshot with no seat cap is valid after the rebuild.
    insertCatalogVersion(database, {
      id: `pro:${AT}-unlimited`,
      planId: "pro",
      effectiveFrom: "2026-12-02T00:00:00.000Z",
      priceCents: 2000,
      includedMembers: null,
      appsPerWorkspace: 10,
      sharedBotAllowed: 1,
      includedCreditMicros: 1_000_000_000,
    });
    expect(
      database.raw
        .query("SELECT included_members FROM billing_catalog_versions WHERE id = ?")
        .get(`pro:${AT}-unlimited`),
    ).toEqual({ included_members: null });

    // CHECK included_members IS NULL OR included_members >= 0.
    expect(() =>
      insertCatalogVersion(database, {
        id: "pro:negative-members",
        planId: "pro",
        effectiveFrom: "2026-12-03T00:00:00.000Z",
        includedMembers: -1,
      }),
    ).toThrow(/CHECK/);

    // FK plan_id -> plans(id).
    expect(() =>
      insertCatalogVersion(database, {
        id: "ghost:one",
        planId: "ghost",
        effectiveFrom: "2026-12-04T00:00:00.000Z",
      }),
    ).toThrow(/FOREIGN KEY/);

    // UNIQUE (plan_id, effective_from).
    expect(() =>
      insertCatalogVersion(database, {
        id: "pro:duplicate-key",
        planId: "pro",
        effectiveFrom: AT,
      }),
    ).toThrow(/UNIQUE/);

    // CHECK credits_unlimited = (included_credit_micros IS NULL).
    expect(() =>
      insertCatalogVersion(database, {
        id: "pro:bad-credits-flag",
        planId: "pro",
        effectiveFrom: "2026-12-05T00:00:00.000Z",
        includedCreditMicros: null,
        creditsUnlimited: 0,
      }),
    ).toThrow(/CHECK/);
    expect(() =>
      insertCatalogVersion(database, {
        id: "pro:bad-credits-flag-2",
        planId: "pro",
        effectiveFrom: "2026-12-05T00:00:00.000Z",
        includedCreditMicros: 1000,
        creditsUnlimited: 1,
      }),
    ).toThrow(/CHECK/);

    // CHECK sellable IN (0, 1).
    expect(() =>
      database.raw.prepare("UPDATE plans SET sellable = 2 WHERE id = 'unlimited'").run(),
    ).toThrow(/CHECK/);

    // Catalog immutability triggers.
    expect(() =>
      database.raw.prepare("UPDATE billing_catalog_versions SET price_cents = 1").run(),
    ).toThrow(/billing_catalog_versions is immutable/);
    expect(() =>
      database.raw.prepare("DELETE FROM billing_catalog_versions").run(),
    ).toThrow(/billing_catalog_versions is immutable/);

    // Plans freeze triggers for snapshotted plans.
    expect(() =>
      database.raw.prepare("UPDATE plans SET included_members = 7 WHERE id = 'pro'").run(),
    ).toThrow(/plans is frozen once a catalog snapshot references it/);
    expect(() =>
      database.raw.prepare("DELETE FROM plans WHERE id = 'free'").run(),
    ).toThrow(/plans is frozen once a catalog snapshot references it/);

    expect(database.raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  test("index-covers every child FK column onto plans and billing_catalog_versions at DROP TABLE time", () => {
    const database = through0179();
    const script = readFileSync(
      join(import.meta.dir, "../../migrations", PRO_UNLIMITED_MIGRATION),
      "utf8",
    );
    const statements = splitMigrationStatements(script);
    const sqlStatements = statements.map((statement) =>
      statement.replace(/^(?:\s*--[^\n]*(?:\n|$))+/g, "").trimStart(),
    );
    const dropPatterns: Record<string, RegExp> = {
      plans: /^\s*DROP\s+TABLE\s+(?:"|`|\[)?plans(?:"|`|\[)?\s*$/i,
      billing_catalog_versions:
        /^\s*DROP\s+TABLE\s+(?:"|`|\[)?billing_catalog_versions(?:"|`|\[)?\s*$/i,
    };
    const stagingCreatePatterns: Record<string, RegExp> = {
      plans_staging:
        /^\s*CREATE\s+TABLE\s+(?:"|`|\[)?plans_staging(?:"|`|\[)?\s*\(/i,
      billing_catalog_versions_staging:
        /^\s*CREATE\s+TABLE\s+(?:"|`|\[)?billing_catalog_versions_staging(?:"|`|\[)?\s*\(/i,
    };
    const copyBackPatterns: Record<string, RegExp> = {
      plans:
        /^\s*INSERT\s+INTO\s+(?:"|`|\[)?plans(?:"|`|\[)?\s*\([\s\S]*\bFROM\s+(?:"|`|\[)?plans_staging(?:"|`|\[)?\s*$/i,
      billing_catalog_versions:
        /^\s*INSERT\s+INTO\s+(?:"|`|\[)?billing_catalog_versions(?:"|`|\[)?\s*\([\s\S]*\bFROM\s+(?:"|`|\[)?billing_catalog_versions_staging(?:"|`|\[)?\s*$/i,
    };
    const stagingDropPatterns: Record<string, RegExp> = {
      plans_staging:
        /^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"|`|\[)?plans_staging(?:"|`|\[)?\s*$/i,
      billing_catalog_versions_staging:
        /^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"|`|\[)?billing_catalog_versions_staging(?:"|`|\[)?\s*$/i,
    };
    const tempIndexDropPattern =
      /^\s*DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?(?:"|`|\[)?(_mig0180_[A-Za-z0-9_]+)(?:"|`|\[)?/i;
    const planTempIndexes = [
      "_mig0180_workspace_subscriptions_plan",
      "_mig0180_quota_profile_plans_plan",
      "_mig0180_workspace_billing_projection_plan",
    ].sort();
    const catalogTempIndexes = [
      "_mig0180_billing_credit_entries_catalog",
      "_mig0180_billing_credit_holds_catalog",
      "_mig0180_billing_credit_lots_catalog",
      "_mig0180_billing_deferred_events_catalog",
      "_mig0180_workspace_billing_projection_catalog",
      "_mig0180_workspace_subscriptions_catalog",
    ].sort();
    const allTempIndexes = [...planTempIndexes, ...catalogTempIndexes].sort();
    const expectedChildren: Record<string, string[]> = {
      plans: [
        "billing_catalog_versions",
        "quota_profile_plans",
        "workspace_billing_projection",
        "workspace_subscriptions",
      ],
      billing_catalog_versions: [
        "billing_credit_entries",
        "billing_credit_holds",
        "billing_credit_lots",
        "billing_deferred_events",
        "workspace_billing_projection",
        "workspace_subscriptions",
      ],
    };
    const tempIndexes = (): string[] =>
      (
        database.raw
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name GLOB '_mig0180_*' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);

    for (const [table, pattern] of Object.entries(dropPatterns)) {
      expect(
        sqlStatements.filter((sql) => pattern.test(sql)),
        `DROP TABLE ${table}`,
      ).toHaveLength(1);
    }
    for (const [table, pattern] of Object.entries(stagingCreatePatterns)) {
      expect(
        sqlStatements.filter((sql) => pattern.test(sql)),
        `CREATE TABLE ${table}`,
      ).toHaveLength(1);
    }
    for (const [table, pattern] of Object.entries(copyBackPatterns)) {
      expect(
        sqlStatements.filter((sql) => pattern.test(sql)),
        `copy-back ${table}`,
      ).toHaveLength(1);
    }
    for (const [table, pattern] of Object.entries(stagingDropPatterns)) {
      expect(
        sqlStatements.filter((sql) => pattern.test(sql)),
        `DROP TABLE ${table}`,
      ).toHaveLength(1);
    }

    database.raw.run("PRAGMA foreign_keys = ON");
    database.raw.run("BEGIN");
    const dropsObserved: string[] = [];
    const stagingCreatesObserved: string[] = [];
    const copyBacksObserved: string[] = [];
    const stagingDropsObserved: string[] = [];
    const droppedTempIndexes: string[] = [];
    for (let index = 0; index < statements.length; index += 1) {
      const statement = statements[index]!;
      const sql = sqlStatements[index]!;
      const stagingCreate = Object.entries(stagingCreatePatterns).find(([, pattern]) =>
        pattern.test(sql),
      )?.[0];
      const plansCopyBack = copyBackPatterns.plans!.test(sql);
      const catalogCopyBack = copyBackPatterns.billing_catalog_versions!.test(sql);
      const plansStagingDrop = stagingDropPatterns.plans_staging!.test(sql);
      const catalogStagingDrop = stagingDropPatterns.billing_catalog_versions_staging!.test(sql);
      const tempDrop = tempIndexDropPattern.exec(sql);
      if (plansCopyBack) {
        expect(tempIndexes(), "immediately before plans copy-back").toEqual(planTempIndexes);
      }
      if (catalogCopyBack) {
        expect(tempIndexes(), "immediately before billing_catalog_versions copy-back").toEqual(
          allTempIndexes,
        );
      }
      if (plansStagingDrop) {
        expect(tempIndexes(), "immediately before DROP TABLE plans_staging").toEqual(
          planTempIndexes,
        );
      }
      if (catalogStagingDrop) {
        expect(
          tempIndexes(),
          "immediately before DROP TABLE billing_catalog_versions_staging",
        ).toEqual(allTempIndexes);
      }
      if (tempDrop) {
        expect(
          stagingDropsObserved.includes("billing_catalog_versions_staging"),
          `DROP INDEX ${tempDrop[1]} before DROP TABLE billing_catalog_versions_staging`,
        ).toBe(true);
      }
      for (const [table, pattern] of Object.entries(dropPatterns)) {
        if (!pattern.test(sql)) continue;
        dropsObserved.push(table);
        const tables = database.raw
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
          )
          .all() as Array<{ name: string }>;
        const checkedTables = new Set<string>();
        for (const { name } of tables) {
          const foreignKeys = database.raw
            .query(`PRAGMA foreign_key_list(${name})`)
            .all() as Array<{ table: string; from: string }>;
          for (const fk of foreignKeys) {
            if (fk.table !== table) continue;
            checkedTables.add(name);
            const indexes = database.raw
              .query(`PRAGMA index_list(${name})`)
              .all() as Array<{ name: string; partial: number }>;
            const covered = indexes.some((index) => {
              if (index.partial !== 0) return false;
              const columns = database.raw
                .query(`PRAGMA index_info(${index.name})`)
                .all() as Array<{ seqno: number; name: string | null }>;
              return columns.some((column) => column.seqno === 0 && column.name === fk.from);
            });
            expect(covered, `${name}.${fk.from} at DROP TABLE ${table}`).toBe(true);
          }
        }
        expect([...checkedTables].sort()).toEqual([...expectedChildren[table]!].sort());
      }
      database.raw.run(statement);
      if (stagingCreate) {
        stagingCreatesObserved.push(stagingCreate);
        assertLightweightBillingStagingTable(database, stagingCreate);
      }
      if (plansCopyBack) {
        copyBacksObserved.push("plans");
        expect(tempIndexes(), "immediately after plans copy-back").toEqual(planTempIndexes);
      }
      if (catalogCopyBack) {
        copyBacksObserved.push("billing_catalog_versions");
        expect(tempIndexes(), "immediately after billing_catalog_versions copy-back").toEqual(
          allTempIndexes,
        );
      }
      if (plansStagingDrop) {
        stagingDropsObserved.push("plans_staging");
        expect(tempIndexes(), "immediately after DROP TABLE plans_staging").toEqual(
          planTempIndexes,
        );
      }
      if (catalogStagingDrop) {
        stagingDropsObserved.push("billing_catalog_versions_staging");
        expect(
          tempIndexes(),
          "immediately after DROP TABLE billing_catalog_versions_staging",
        ).toEqual(allTempIndexes);
      }
      if (tempDrop) {
        droppedTempIndexes.push(tempDrop[1]!);
      }
    }
    database.raw.run("COMMIT");
    expect(dropsObserved).toEqual(["plans", "billing_catalog_versions"]);
    expect(stagingCreatesObserved).toEqual(["plans_staging", "billing_catalog_versions_staging"]);
    expect(copyBacksObserved).toEqual(["plans", "billing_catalog_versions"]);
    expect(stagingDropsObserved).toEqual(["plans_staging", "billing_catalog_versions_staging"]);
    expect(droppedTempIndexes.sort()).toEqual(allTempIndexes);

    const leftovers = database.raw
      .query("SELECT name FROM sqlite_master WHERE type = 'index' AND name GLOB '_mig0180_*'")
      .all();
    expect(leftovers).toEqual([]);
  });

  test("a fresh migration chain ends with the same shape", () => {
    const database = db();
    expect(
      database.raw
        .query("SELECT id, included_members, sellable FROM plans ORDER BY id")
        .all(),
    ).toEqual([
      { id: "free", included_members: 5, sellable: 1 },
      { id: "pro", included_members: null, sellable: 1 },
      { id: "unlimited", included_members: null, sellable: 0 },
    ]);
    expect(triggerNames(database)).toEqual(
      expect.arrayContaining([
        "plans_frozen_once_snapshotted",
        "plans_frozen_once_snapshotted_delete",
        "billing_catalog_versions_no_update",
        "billing_catalog_versions_no_delete",
      ]),
    );
  });
});
