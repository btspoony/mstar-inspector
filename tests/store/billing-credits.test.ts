import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import {
  creditDebitStatements,
  ensureFreeCreditGrant,
  expireCreditLots,
  readCreditBalance,
  releaseExpiredCreditHolds,
  type CreditDebitInput,
} from "../../src/store/billing-credits";

// Fixed instants: migration 0121 seeds a quota version from the database clock,
// so the fixture removes it and the profile in force is 0063's seed (free
// 2000 RP at 20 RP per Credit = 100 Credits).
const AT = "2026-12-05T00:00:00.000Z";
const NOW = new Date(AT);
const JANUARY = "2027-01-01T00:00:00.000Z";
const WORKSPACE = "default";
const FREE_MICROS = 100_000_000;

function db(): TestD1 {
  const database = createMigratedTestD1();
  database.raw.prepare("DELETE FROM quota_profile_plans WHERE profile_id = 'quota-v2-large-base'").run();
  database.raw.prepare("DELETE FROM quota_profiles WHERE id = 'quota-v2-large-base'").run();
  return database;
}

function count(database: TestD1, sql: string): number {
  const row = database.raw.query(sql).get() as { n: number };
  return Number(row.n);
}

function seedLot(
  database: TestD1,
  input: {
    id: string;
    micros: number;
    expiresAt?: string | null;
    sequence: number;
    source?: string;
    workspaceId?: string;
    createdAt?: string;
  },
): void {
  database.raw
    .prepare(
      `INSERT INTO billing_credit_lots (
         id, workspace_id, source, granted_micros, remaining_micros, expires_at,
         sequence, catalog_version_id, source_ref, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    )
    .run(
      input.id,
      input.workspaceId ?? WORKSPACE,
      input.source ?? "comp",
      input.micros,
      input.micros,
      input.expiresAt ?? null,
      input.sequence,
      input.createdAt ?? AT,
    );
}

/** One usage fact: a consumption entry's `(review_id, seq)` foreign key. */
function seedUsage(database: TestD1, reviewId: string, seq: number, executionToken: string): void {
  database.raw
    .prepare(
      `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
       VALUES (?, ?, ?, ?, ?, 10, 'shared', NULL)`,
    )
    .run(reviewId, seq, executionToken, WORKSPACE, AT);
}

function seedHold(
  database: TestD1,
  input: { executionToken: string; amountMicros: number; expiresAt: string; status?: string },
): void {
  database.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES ('cat-hold', 'free', ?, 0, 5, 0, 0, 100000000, 0, 20, 500, ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(AT, AT);
  const status = input.status ?? "active";
  database.raw
    .prepare(
      `INSERT INTO billing_credit_holds (
         execution_token, workspace_id, amount_micros, status, catalog_version_id,
         review_id, created_at, expires_at, resolved_at
       ) VALUES (?, ?, ?, ?, 'cat-hold', NULL, ?, ?, ?)`,
    )
    .run(
      input.executionToken,
      WORKSPACE,
      input.amountMicros,
      status,
      AT,
      input.expiresAt,
      status === "active" ? null : AT,
    );
}

function debitInput(overrides: Partial<CreditDebitInput> = {}): CreditDebitInput {
  return {
    workspaceId: WORKSPACE,
    executionToken: "exec-1",
    reviewId: "review-1",
    seq: 1,
    amountMicros: 100,
    now: AT,
    ...overrides,
  };
}

/** Compose the debit and run its statements as one batch, like Task 8 will. */
async function runDebit(database: TestD1, input: CreditDebitInput) {
  const prepared = await creditDebitStatements(database, input);
  if (prepared.statements.length > 0) await database.batch(prepared.statements);
  return prepared;
}

function remaining(database: TestD1, lotId: string): number {
  const row = database.raw
    .query("SELECT remaining_micros AS n FROM billing_credit_lots WHERE id = ?")
    .get(lotId) as { n: number };
  return Number(row.n);
}

describe("Free monthly grants", () => {
  test("the grant is deterministic and a replay appends no second lot or entry", async () => {
    const database = db();

    const first = await ensureFreeCreditGrant(database, WORKSPACE, NOW);
    const replay = await ensureFreeCreditGrant(database, WORKSPACE, NOW);

    expect(first.id).toBe("free:default:2026-12");
    expect(first.grantedMicros).toBe(FREE_MICROS);
    expect(first.remainingMicros).toBe(FREE_MICROS);
    expect(first.expiresAt).toBe("2027-01-01T00:00:00.000Z");
    expect(replay).toEqual(first);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_lots")).toBe(1);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries WHERE kind = 'grant'")).toBe(1);
  });

  test("a UTC month rollover opens January's lot and December's stops being spendable", async () => {
    const database = db();

    const december = await ensureFreeCreditGrant(database, WORKSPACE, new Date("2026-12-31T23:59:59.000Z"));
    expect(december.id).toBe("free:default:2026-12");
    expect((await readCreditBalance(database, WORKSPACE, new Date("2026-12-31T23:59:59.000Z")))
      .availableMicros).toBe(FREE_MICROS);

    const january = await ensureFreeCreditGrant(database, WORKSPACE, new Date(JANUARY));
    expect(january.id).toBe("free:default:2027-01");
    expect(january.expiresAt).toBe("2027-02-01T00:00:00.000Z");
    // December's lot ended at 2027-01-01T00:00:00.000Z, the half-open month end.
    expect((await readCreditBalance(database, WORKSPACE, new Date(JANUARY))).availableMicros)
      .toBe(FREE_MICROS);
  });

  test("a workspace on a paid subscription gets no Free lot", async () => {
    const database = db();
    database.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
         VALUES (?, 'pro', 'active', ?, ?)`,
      )
      .run(WORKSPACE, AT, AT);

    await expect(ensureFreeCreditGrant(database, WORKSPACE, NOW)).rejects.toThrow(/active paid subscription/);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_lots")).toBe(0);
  });
});

describe("FEFO allocation", () => {
  test("the earliest expiry spends first and non-expiring lots sort last", async () => {
    const database = db();
    seedLot(database, { id: "lot-late", micros: 60, expiresAt: "2026-12-20T00:00:00.000Z", sequence: 1 });
    seedLot(database, { id: "lot-early", micros: 60, expiresAt: "2026-12-10T00:00:00.000Z", sequence: 9 });
    seedLot(database, { id: "lot-never", micros: 60, sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");

    await runDebit(database, debitInput({ amountMicros: 100 }));

    expect(remaining(database, "lot-early")).toBe(0);
    expect(remaining(database, "lot-late")).toBe(20);
    expect(remaining(database, "lot-never")).toBe(60);
  });

  test("equal expiry instants spend in stable sequence order", async () => {
    const database = db();
    seedLot(database, { id: "lot-second", micros: 100, expiresAt: "2026-12-20T00:00:00.000Z", sequence: 2 });
    seedLot(database, { id: "lot-first", micros: 100, expiresAt: "2026-12-20T00:00:00.000Z", sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");

    await runDebit(database, debitInput({ amountMicros: 50 }));

    expect(remaining(database, "lot-first")).toBe(50);
    expect(remaining(database, "lot-second")).toBe(100);
  });

  test("an expired lot is never allocated, and a debit it alone could cover aborts", async () => {
    const database = db();
    seedLot(database, { id: "lot-expired", micros: 500, expiresAt: "2026-12-04T00:00:00.000Z", sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");

    const prepared = await creditDebitStatements(database, debitInput({ amountMicros: 100 }));
    expect(prepared.allocatedMicros).toBe(0);
    expect(prepared.shortfallMicros).toBe(100);
    expect((await readCreditBalance(database, WORKSPACE, NOW)).availableMicros).toBe(0);

    await expect(database.batch(prepared.statements)).rejects.toThrow();
    expect(remaining(database, "lot-expired")).toBe(500);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(0);
  });

  test("a lot that moved after the read aborts the batch instead of charging partially", async () => {
    const database = db();
    seedLot(database, { id: "lot-1", micros: 100, sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");

    const prepared = await creditDebitStatements(database, debitInput({ amountMicros: 100 }));
    database.raw.prepare("UPDATE billing_credit_lots SET remaining_micros = 30 WHERE id = 'lot-1'").run();

    await expect(database.batch(prepared.statements)).rejects.toThrow();
    expect(remaining(database, "lot-1")).toBe(30);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(0);
  });
});

describe("zero-rate consumption", () => {
  test("a zero charge records its identity once and never touches a lot", async () => {
    const database = db();
    seedLot(database, { id: "lot-1", micros: 100, sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");
    database.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp)
         VALUES ('review-1', 2, 'exec-zero', ?, ?, 0)`,
      )
      .run(WORKSPACE, AT);

    const prepared = await runDebit(
      database,
      debitInput({ executionToken: "exec-zero", amountMicros: 0, seq: 2 }),
    );
    expect(prepared.allocatedMicros).toBe(0);
    expect(prepared.shortfallMicros).toBe(0);

    const entries = await database.raw
      .query(
        `SELECT lot_id, amount_micros, review_id, seq, execution_token FROM billing_credit_entries
          WHERE execution_token = 'exec-zero'`,
      )
      .all();
    expect(entries).toEqual([
      { lot_id: null, amount_micros: 0, review_id: "review-1", seq: 2, execution_token: "exec-zero" },
    ]);
    expect(remaining(database, "lot-1")).toBe(100);

    const replay = await creditDebitStatements(
      database,
      debitInput({ executionToken: "exec-zero", amountMicros: 0, seq: 2 }),
    );
    await database.batch(replay.statements);
    expect(
      count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries WHERE execution_token = 'exec-zero'"),
    ).toBe(1);
  });
});

describe("the append-only ledger reconciles to the lots", () => {
  test("every lot's entries sum to its remaining balance after grant, spend and expiry", async () => {
    const database = db();
    await ensureFreeCreditGrant(database, WORKSPACE, NOW);
    seedUsage(database, "review-1", 1, "exec-1");
    await runDebit(database, debitInput({ amountMicros: 40_000_000 }));

    // A second, already closed lot exercises the expiry entry.
    seedLot(database, { id: "lot-closed", micros: 25, expiresAt: "2026-12-04T00:00:00.000Z", sequence: 99 });
    database.raw
      .prepare(
        `INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, created_at)
         VALUES ('grant:lot-closed', ?, 'lot-closed', 'grant', 25, ?)`,
      )
      .run(WORKSPACE, AT);
    expect(await expireCreditLots(database, NOW)).toBe(1);

    const rows = await database.raw
      .query(
        `SELECT l.id AS id, l.granted_micros AS granted, l.remaining_micros AS remaining,
                COALESCE(SUM(e.amount_micros), 0) AS entries
           FROM billing_credit_lots l
           LEFT JOIN billing_credit_entries e ON e.lot_id = l.id
          GROUP BY l.id ORDER BY l.id`,
      )
      .all() as Array<{ id: string; granted: number; remaining: number; entries: number }>;
    expect(rows.length).toBe(2);
    for (const row of rows) expect(row.entries).toBe(row.remaining);
  });

  test("ledger and lot rows cannot be rewritten", async () => {
    const database = db();
    seedLot(database, { id: "lot-1", micros: 100, sequence: 1 });
    await ensureFreeCreditGrant(database, WORKSPACE, NOW);

    expect(() =>
      database.raw.prepare("UPDATE billing_credit_entries SET amount_micros = 0").run(),
    ).toThrow(/append-only/);
    expect(() => database.raw.prepare("DELETE FROM billing_credit_entries").run()).toThrow(/append-only/);
  });
});

describe("balance, reservations, expiry and holds", () => {
  test("available is unexpired remainder minus active holds", async () => {
    const database = db();
    seedLot(database, { id: "lot-open", micros: 100, sequence: 1 });
    seedLot(database, { id: "lot-expired", micros: 900, expiresAt: "2026-12-04T00:00:00.000Z", sequence: 2 });
    seedHold(database, { executionToken: "hold-1", amountMicros: 30, expiresAt: "2026-12-06T00:00:00.000Z" });

    expect(await readCreditBalance(database, WORKSPACE, NOW)).toEqual({
      availableMicros: 70,
      reservedMicros: 30,
    });
  });

  test("the expiry sweep is bounded, idempotent, and appends one entry per lot", async () => {
    const database = db();
    seedLot(database, { id: "lot-old-1", micros: 10, expiresAt: "2026-12-01T00:00:00.000Z", sequence: 1 });
    seedLot(database, { id: "lot-old-2", micros: 20, expiresAt: "2026-12-02T00:00:00.000Z", sequence: 2 });
    seedLot(database, { id: "lot-live", micros: 30, expiresAt: "2027-01-01T00:00:00.000Z", sequence: 3 });

    expect(await expireCreditLots(database, NOW)).toBe(2);
    expect(remaining(database, "lot-old-1")).toBe(0);
    expect(remaining(database, "lot-old-2")).toBe(0);
    expect(remaining(database, "lot-live")).toBe(30);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries WHERE kind = 'expire'")).toBe(2);
    expect(await expireCreditLots(database, NOW)).toBe(0);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(2);
  });

  test("stale holds are released once and live or resolved holds are left alone", async () => {
    const database = db();
    seedHold(database, { executionToken: "hold-stale", amountMicros: 30, expiresAt: "2026-12-04T00:00:00.000Z" });
    seedHold(database, { executionToken: "hold-live", amountMicros: 30, expiresAt: "2026-12-06T00:00:00.000Z" });
    seedHold(database, {
      executionToken: "hold-done",
      amountMicros: 30,
      expiresAt: "2026-12-04T00:00:00.000Z",
      status: "released",
    });

    expect(await releaseExpiredCreditHolds(database, NOW)).toBe(1);
    const statuses = await database.raw
      .query("SELECT execution_token, status, resolved_at FROM billing_credit_holds ORDER BY execution_token")
      .all() as Array<{ execution_token: string; status: string; resolved_at: string | null }>;
    expect(statuses).toEqual([
      { execution_token: "hold-done", status: "released", resolved_at: AT },
      { execution_token: "hold-live", status: "active", resolved_at: null },
      { execution_token: "hold-stale", status: "released", resolved_at: AT },
    ]);
    expect(await releaseExpiredCreditHolds(database, NOW)).toBe(0);
  });
});
