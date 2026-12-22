import { describe, expect, test } from "bun:test";
import {
  BILLING_LOTS_PAGE_CURSOR_SQL,
  BILLING_LOTS_PAGE_SQL,
  LEDGER_HISTORY_SQL,
} from "../../src/dashboard/billing-routes";
import { applyDueBillingEvents } from "../../src/store/billing-events";
import {
  creditDebitStatements,
  expireCreditLots,
  releaseExpiredCreditHolds,
} from "../../src/store/billing-credits";
import { createMigratedTestD1, type TestD1 } from "./helpers";

const AT = "2026-12-05T00:00:00.000Z";
const WORKSPACE = "default";

/** The plan of one statement, as the planner describes it. */
function explain(db: TestD1, sql: string, params: Array<string | number> = []): string {
  return (db.raw.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
    .map((row) => row.detail)
    .join("\n");
}

function capturing(db: TestD1, captured: string[]): TestD1 {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          captured.push(query);
          return target.prepare(query);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as TestD1;
}

function indexRow(db: TestD1, name: string): { tbl_name: string; sql: string } | null {
  return db.raw
    .query("SELECT tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(name) as { tbl_name: string; sql: string } | null;
}

function indexColumns(db: TestD1, name: string): Array<string | null> {
  return (db.raw.query(`PRAGMA index_info(${name})`).all() as Array<{ name: string | null }>).map(
    (row) => row.name,
  );
}

const EXPECTED: Array<{
  name: string;
  table: string;
  columns: string[];
  where: string | null;
}> = [
  {
    name: "billing_credit_entries_workspace_token",
    table: "billing_credit_entries",
    columns: ["workspace_id", "execution_token"],
    where: "WHERE execution_token IS NOT NULL",
  },
  {
    name: "billing_credit_entries_workspace_recent",
    table: "billing_credit_entries",
    columns: ["workspace_id", "created_at", "id"],
    where: null,
  },
  {
    name: "billing_deferred_events_fresh",
    table: "billing_deferred_events",
    columns: ["due_at", "source", "source_event_id"],
    where: "WHERE applied_at IS NULL AND superseded_at IS NULL AND last_attempt_at IS NULL",
  },
  {
    name: "billing_deferred_events_retry",
    table: "billing_deferred_events",
    columns: ["last_attempt_at", "due_at", "source", "source_event_id"],
    where: "WHERE applied_at IS NULL AND superseded_at IS NULL AND last_attempt_at IS NOT NULL",
  },
  {
    name: "billing_credit_lots_expiry",
    table: "billing_credit_lots",
    columns: ["expires_at", "sequence", "id"],
    where: "WHERE remaining_micros > 0 AND expires_at IS NOT NULL",
  },
  {
    name: "billing_credit_holds_expiry",
    table: "billing_credit_holds",
    columns: ["expires_at", "execution_token"],
    where: "WHERE status = 'active'",
  },
];

describe("0146 billing scan indexes", () => {
  test("every scan path has its partial, ordered index", () => {
    const db = createMigratedTestD1();
    for (const expected of EXPECTED) {
      const row = indexRow(db, expected.name);
      expect(row, expected.name).not.toBeNull();
      expect(row?.tbl_name, expected.name).toBe(expected.table);
      expect(indexColumns(db, expected.name), expected.name).toEqual(expected.columns);
      if (expected.where !== null) {
        expect(row?.sql.replace(/\s+/g, " "), expected.name).toContain(expected.where);
      }
    }
    // The superseded due index retained resolved history and could not order
    // retries.
    expect(indexRow(db, "billing_deferred_events_due")).toBeNull();
  });

  test("the due scan seeks the fresh and retry indexes without a sort", async () => {
    const db = createMigratedTestD1();
    seedDeferredRows(db);
    db.raw.run("ANALYZE");

    const captured: string[] = [];
    // A zero cap captures the two bucket statements without applying rows.
    await applyDueBillingEvents(capturing(db, captured), new Date(AT), 0);

    const fresh = captured.find((sql) => sql.includes("d.last_attempt_at IS NULL"));
    const retry = captured.find((sql) => sql.includes("d.last_attempt_at IS NOT NULL"));
    expect(fresh).toBeDefined();
    expect(retry).toBeDefined();

    const freshPlan = explain(db, fresh!, [AT, 4]);
    expect(freshPlan).toContain("billing_deferred_events_fresh");
    expect(freshPlan).not.toContain("TEMP B-TREE");
    expect(freshPlan).not.toMatch(/^SCAN billing_deferred_events/m);

    const retryPlan = explain(db, retry!, [AT, 4]);
    expect(retryPlan).toContain("billing_deferred_events_retry");
    expect(retryPlan).not.toContain("TEMP B-TREE");
    expect(retryPlan).not.toMatch(/^SCAN billing_deferred_events/m);
  });

  test("the expiry janitor seeks its deadline index in scan order", async () => {
    const db = createMigratedTestD1();
    seedLots(db);
    db.raw.run("ANALYZE");

    const captured: string[] = [];
    await expireCreditLots(capturing(db, captured), new Date(AT), 0);
    const sql = captured.find((query) => query.includes("FROM billing_credit_lots"));
    expect(sql).toBeDefined();

    const plan = explain(db, sql!, [AT, 4]);
    expect(plan).toContain("billing_credit_lots_expiry");
    expect(plan).not.toContain("TEMP B-TREE");
    expect(plan).not.toMatch(/^SCAN billing_credit_lots/m);
  });

  test("the hold janitor seeks its active-deadline index", async () => {
    const db = createMigratedTestD1();
    seedHolds(db);
    db.raw.run("ANALYZE");

    const captured: string[] = [];
    await releaseExpiredCreditHolds(capturing(db, captured), new Date(AT), 0);
    const sql = captured.find((query) => query.includes("FROM billing_credit_holds"));
    expect(sql).toBeDefined();

    const plan = explain(db, sql!, [AT, 4]);
    expect(plan).toContain("billing_credit_holds_expiry");
    expect(plan).not.toContain("TEMP B-TREE");
    expect(plan).not.toMatch(/^SCAN billing_credit_holds/m);
  });

  test("the ledger replay aggregate and recent page seek their indexes", async () => {
    const db = createMigratedTestD1();
    seedLedger(db);
    db.raw.run("ANALYZE");

    const captured: string[] = [];
    await creditDebitStatements(capturing(db, captured), {
      workspaceId: WORKSPACE,
      executionToken: "exec-402",
      reviewId: "review-x",
      seq: 1,
      amountMicros: 0,
      now: AT,
    });
    const charged = captured.find((query) => query.includes("AS entries"));
    expect(charged).toBeDefined();
    const tokenPlan = explain(db, charged!, [WORKSPACE, "exec-402"]);
    expect(tokenPlan).toContain("billing_credit_entries_workspace_token");

    const recentPlan = explain(db, LEDGER_HISTORY_SQL, [WORKSPACE, 50]);
    expect(recentPlan).toContain("billing_credit_entries_workspace_recent");
    expect(recentPlan).not.toContain("TEMP B-TREE");
  });
});

describe("0174 billing credit lots workspace sequence index", () => {
  test("adds the non-unique (workspace_id, sequence DESC) index", () => {
    const db = createMigratedTestD1();
    const row = indexRow(db, "billing_credit_lots_workspace_sequence");
    expect(row?.tbl_name).toBe("billing_credit_lots");
    expect(row?.sql).toContain("(workspace_id, sequence DESC)");
    const listed = db.raw
      .query("PRAGMA index_list(billing_credit_lots)")
      .all() as Array<{ name: string; unique: number }>;
    expect(listed.find((index) => index.name === "billing_credit_lots_workspace_sequence")?.unique).toBe(0);
    expect(indexColumns(db, "billing_credit_lots_workspace_sequence")).toEqual([
      "workspace_id",
      "sequence",
    ]);
  });

  test("serves the first and cursor keyset lot pages without a temp B-tree", () => {
    const db = createMigratedTestD1();
    seedLots(db);
    db.raw.run("ANALYZE");

    const first = explain(db, BILLING_LOTS_PAGE_SQL, [WORKSPACE, 26]);
    expect(first).toContain("billing_credit_lots_workspace_sequence");
    expect(first).not.toContain("TEMP B-TREE");

    const next = explain(db, BILLING_LOTS_PAGE_CURSOR_SQL, [WORKSPACE, 300, 26]);
    expect(next).toContain("billing_credit_lots_workspace_sequence");
    expect(next).not.toContain("TEMP B-TREE");
  });
});

/** 400 fresh deferrals, 400 retries and 400 resolved rows the scan must skip. */
function seedDeferredRows(db: TestD1): void {
  const workspace = db.raw.prepare(
    "INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, 0)",
  );
  const event = db.raw.prepare(
    `INSERT INTO billing_events (
       source, source_event_id, workspace_id, sequence, type, occurred_at,
       effective_at, payload, payload_hash, outcome, received_at
     ) VALUES ('gateway', ?, ?, 1, 'subscription.started', ?, ?, '{}', 'h', 'deferred', ?)`,
  );
  const deferred = db.raw.prepare(
    `INSERT INTO billing_deferred_events (source, source_event_id, workspace_id, due_at, last_attempt_at, superseded_at)
     VALUES ('gateway', ?, ?, ?, ?, ?)`,
  );
  for (let i = 0; i < 1_200; i += 1) {
    const id = `ws-due-${i}`;
    workspace.run(id, id, id);
    event.run(`evt-due-${i}`, id, AT, AT, AT);
    const lastAttempt = i >= 400 && i < 800 ? new Date(Date.parse(AT) + i * 1_000).toISOString() : null;
    const superseded = i >= 800 ? new Date(Date.parse(AT) + i * 1_000).toISOString() : null;
    deferred.run(`evt-due-${i}`, id, AT, lastAttempt, superseded);
  }
}

/** 400 live lots and a handful of due ones. */
function seedLots(db: TestD1): void {
  const insert = db.raw.prepare(
    `INSERT INTO billing_credit_lots (
       id, workspace_id, source, granted_micros, remaining_micros, expires_at,
       sequence, catalog_version_id, source_ref, created_at
     ) VALUES (?, ?, 'free', 1000000, 1000000, ?, ?, NULL, 'seed', ?)`,
  );
  for (let i = 0; i < 400; i += 1) {
    insert.run(`lot-live-${i}`, WORKSPACE, "2030-01-01T00:00:00.000Z", i + 1, AT);
  }
  for (let i = 0; i < 5; i += 1) {
    insert.run(`lot-due-${i}`, WORKSPACE, new Date(Date.parse(AT) - (i + 1) * 1_000).toISOString(), 500 + i, AT);
  }
}

/** 400 live holds and a handful of due ones. */
function seedHolds(db: TestD1): void {
  db.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES ('cat-index', 'free', ?, 0, 5, 0, 0, NULL, 1, 20, 500, ?)`,
    )
    .run(AT, AT);
  const insert = db.raw.prepare(
    `INSERT INTO billing_credit_holds (
       execution_token, workspace_id, amount_micros, status, catalog_version_id,
       review_id, quota_profile_id, level, source, multiplier, period_start,
       subscription_ref, created_at, expires_at, resolved_at
     ) VALUES (?, ?, 0, 'active', 'cat-index', NULL, 'quota-v1', 'quick', 'byok',
               1, NULL, NULL, ?, ?, NULL)`,
  );
  for (let i = 0; i < 400; i += 1) {
    insert.run(`hold-live-${i}`, WORKSPACE, AT, "2030-01-01T00:00:00.000Z");
  }
  for (let i = 0; i < 5; i += 1) {
    insert.run(
      `hold-due-${i}`,
      WORKSPACE,
      AT,
      new Date(Date.parse(AT) - (i + 1) * 1_000).toISOString(),
    );
  }
}

/** 400 lot-less zero-rate consumptions for one workspace. */
function seedLedger(db: TestD1): void {
  const insert = db.raw.prepare(
    `INSERT INTO billing_credit_entries (
       id, workspace_id, lot_id, kind, amount_micros, review_id, seq,
       execution_token, catalog_version_id, created_at
     ) VALUES (?, ?, NULL, 'consume', 0, NULL, NULL, ?, NULL, ?)`,
  );
  for (let i = 0; i < 400; i += 1) {
    insert.run(`consume:exec-${i}`, WORKSPACE, `exec-${i}`, AT);
  }
}
