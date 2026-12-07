import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { runSweep, type SweepCreditFields, type SweepLog } from "../../src/worker/sweep";

const WORKSPACE = "default";
const AT = "2026-11-01T00:00:00.000Z";
/** Long past for any real clock, so the sweep always sees it as lapsed. */
const PAST = "2020-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";

function db(): TestD1 {
  return createMigratedTestD1();
}

function captureLog(): { log: SweepLog; calls: Array<{ fields: SweepCreditFields; msg?: string }> } {
  const calls: Array<{ fields: SweepCreditFields; msg?: string }> = [];
  return { log: { warn: (fields) => void calls.push({ fields: fields as SweepCreditFields }) }, calls };
}

function seedLot(database: TestD1, id: string, expiresAt: string, remaining: number, sequence: number): void {
  database.raw
    .prepare(
      `INSERT INTO billing_credit_lots (
         id, workspace_id, source, granted_micros, remaining_micros, expires_at,
         sequence, catalog_version_id, source_ref, created_at
       ) VALUES (?, ?, 'free', ?, ?, ?, ?, NULL, NULL, ?)`,
    )
    .run(id, WORKSPACE, remaining, remaining, expiresAt, sequence, AT);
}

function seedCatalog(database: TestD1): void {
  database.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES ('cat-sweep', 'free', ?, 0, 5, 0, 0, 100000000, 0, 20, 500, ?)`,
    )
    .run(AT, AT);
}

function seedHold(database: TestD1, token: string, expiresAt: string): void {
  database.raw
    .prepare(
      `INSERT INTO billing_credit_holds (
         execution_token, workspace_id, amount_micros, status, catalog_version_id,
         review_id, created_at, expires_at, resolved_at
       ) VALUES (?, ?, 40, 'active', 'cat-sweep', NULL, ?, ?, NULL)`,
    )
    .run(token, WORKSPACE, AT, expiresAt);
}

function remaining(database: TestD1, lotId: string): number {
  const row = database.raw
    .query("SELECT remaining_micros AS n FROM billing_credit_lots WHERE id = ?")
    .get(lotId) as { n: number };
  return Number(row.n);
}

function holdStatus(database: TestD1, token: string): string {
  const row = database.raw
    .query("SELECT status AS s FROM billing_credit_holds WHERE execution_token = ?")
    .get(token) as { s: string };
  return row.s;
}

describe("the sweep's Credit lanes", () => {
  test("expired lots are zeroed with one expire entry each, and a second run is quiet", async () => {
    const database = db();
    seedLot(database, "lot-expired", PAST, 70, 1);
    seedLot(database, "lot-live", FUTURE, 70, 2);
    const first = captureLog();
    await runSweep(database, { log: first.log });

    expect(remaining(database, "lot-expired")).toBe(0);
    expect(remaining(database, "lot-live")).toBe(70);
    expect(first.calls).toEqual([{ fields: { event: "credit_lots_expired", expired: 1 } }]);

    const second = captureLog();
    await runSweep(database, { log: second.log });
    expect(second.calls).toEqual([]);
    const entries = database.raw
      .query("SELECT COUNT(*) AS n FROM billing_credit_entries WHERE kind = 'expire'")
      .get() as { n: number };
    expect(Number(entries.n)).toBe(1);
  });

  test("stale active holds are released while live ones are kept", async () => {
    const database = db();
    seedCatalog(database);
    seedHold(database, "hold-stale", PAST);
    seedHold(database, "hold-live", FUTURE);
    const capture = captureLog();
    await runSweep(database, { log: capture.log });

    expect(holdStatus(database, "hold-stale")).toBe("released");
    expect(holdStatus(database, "hold-live")).toBe("active");
    expect(capture.calls).toEqual([{ fields: { event: "credit_holds_released", released: 1 } }]);

    const second = captureLog();
    await runSweep(database, { log: second.log });
    expect(second.calls).toEqual([]);
  });

  test("a failing expiry lane is warn-only and the sweep still returns", async () => {
    const database = db();
    seedLot(database, "lot-expired", PAST, 70, 1);
    database.raw.run(
      `CREATE TRIGGER sweep_expiry_boom BEFORE INSERT ON billing_credit_entries
       BEGIN SELECT RAISE(ABORT, 'expiry boom'); END`,
    );

    const capture = captureLog();
    const result = await runSweep(database, { log: capture.log });

    expect(result.failures24h).toBe(0);
    expect(capture.calls).toEqual([
      { fields: { event: "credit_lots_expire_failed", detail: "expiry boom" } },
    ]);
    expect(remaining(database, "lot-expired")).toBe(70);
  });
});
