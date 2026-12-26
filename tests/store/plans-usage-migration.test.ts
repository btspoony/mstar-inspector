import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyMigration,
  createMigratedTestD1,
  migrationNumber,
  migrationsAfter,
  type TestD1,
} from "./helpers";

const MIGRATION = "0031_plans_usage.sql";

describe("migration 0031 (plans + workspace_subscriptions + usage_events)", () => {
  test("plans has the three catalogue rows — free, pro and the unlimited tier — with the fixed timestamps", () => {
    const db = createMigratedTestD1();
    expect(db.raw.query("SELECT * FROM plans ORDER BY id").all()).toEqual([
      {
        id: "free",
        name: "Free",
        monthly_price_cents: 0,
        included_members: 5,
        extra_member_price_cents: null,
        apps_per_workspace: 1,
        shared_bot_allowed: 0,
        created_at: "2026-10-24T00:00:00.000Z",
        sellable: 1,
      },
      {
        id: "pro",
        name: "Pro",
        monthly_price_cents: null,
        included_members: null,
        extra_member_price_cents: null,
        apps_per_workspace: 10,
        shared_bot_allowed: 1,
        created_at: "2026-10-24T00:00:00.000Z",
        sellable: 1,
      },
      {
        id: "unlimited",
        name: "Unlimited",
        monthly_price_cents: null,
        included_members: null,
        extra_member_price_cents: null,
        apps_per_workspace: null,
        shared_bot_allowed: 1,
        created_at: "2026-10-25T00:00:00.000Z",
        sellable: 0,
      },
    ]);
    db.raw.close();
  });

  test("a workspace without a subscription row is the free default (no backfill)", () => {
    const db = createMigratedTestD1();
    const row = db.raw
      .query("SELECT count(*) AS n FROM workspace_subscriptions")
      .get() as { n: number };
    expect(row.n).toBe(0);
    db.raw.close();
  });

  test("workspace_subscriptions points at an existing workspace and plan", () => {
    const db = createMigratedTestD1();
    const insert = db.raw.prepare(
      "INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
    );
    const ts = "2026-10-24T00:00:00.000Z";
    insert.run("default", "free", ts, ts);
    expect(() => insert.run("missing", "free", ts, ts)).toThrow();
    expect(() => insert.run("default", "missing", ts, ts)).toThrow();
    db.raw.close();
  });

  test("usage_events keys usage per (review_id, seq) and needs a real workspace", () => {
    const db = createMigratedTestD1();
    const insert = db.raw.prepare(
      "INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at) VALUES (?, ?, ?, ?, ?)",
    );
    const at = "2026-10-24T00:00:00.000Z";
    insert.run("review-1", 1, "token-1", "default", at);
    expect(() => insert.run("review-1", 1, "token-2", "default", at)).toThrow();
    insert.run("review-1", 2, "token-3", "default", at);
    expect(() => insert.run("review-1", 3, "token-3", "default", at)).toThrow();
    expect(() => insert.run("review-2", 1, "token-4", "missing", at)).toThrow();
    db.raw.close();
  });

  test("the month-window count has its own index", () => {
    const db = createMigratedTestD1();
    const indexes = db.raw.query("PRAGMA index_list('usage_events')").all() as Array<{ name: string }>;
    const names = indexes.map((index) => index.name);
    expect(names).toContain("usage_events_execution_token");
    // 0135 supersedes the (workspace_id, occurred_at) prefix with the covering
    // (workspace_id, occurred_at, bot_id, rp, source) index; 0137 drops it.
    expect(names).toContain("idx_usage_events_ws_occurred_cover");
    expect(names).not.toContain("usage_events_workspace_occurred");
    db.raw.close();
  });

  test("the file is not re-runnable: a second apply fails on the existing tables", () => {
    const db = createMigratedTestD1();
    const sql = readFileSync(join(import.meta.dir, "../../migrations", MIGRATION), "utf8");
    expect(() => db.raw.run(sql)).toThrow(/already exists/);
    db.raw.close();
  });
});

describe("migration 0137 (usage_events strict-prefix cleanup)", () => {
  const CLEANUP = "0137_perf_usage_events_index_cleanup.sql";
  const PREFIX = "usage_events_workspace_occurred";
  const COVERING = "idx_usage_events_ws_occurred_cover";

  function usageIndexes(db: TestD1 | Database): string[] {
    const query = db instanceof Database ? db : db.raw;
    const rows = query.query("PRAGMA index_list('usage_events')").all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  function migratedThrough(through: number): Database {
    const db = new Database(":memory:");
    applyMigration(
      db,
      migrationsAfter(0).filter((name) => migrationNumber(name) <= through),
    );
    return db;
  }

  test("a fresh install ends with the covering index and without the strict prefix", () => {
    const db = createMigratedTestD1();
    const names = usageIndexes(db);
    expect(names).toContain(COVERING);
    expect(names).not.toContain(PREFIX);
    db.raw.close();
  });

  test("a database that stopped at 0135 still carries the prefix, and 0137 removes it", () => {
    const db = migratedThrough(135);
    // 0135 no longer performs the cleanup: the old index survives that point.
    expect(usageIndexes(db)).toContain(PREFIX);
    expect(usageIndexes(db)).toContain(COVERING);
    applyMigration(db, [CLEANUP]);
    expect(usageIndexes(db)).not.toContain(PREFIX);
    expect(usageIndexes(db)).toContain(COVERING);
    db.close();
  });

  test("the cleanup replays as a no-op on a database that already ran it", () => {
    const db = createMigratedTestD1();
    const sql = readFileSync(join(import.meta.dir, "../../migrations", CLEANUP), "utf8");
    expect(() => db.raw.run(sql)).not.toThrow();
    expect(usageIndexes(db)).not.toContain(PREFIX);
    db.raw.close();
  });
});
