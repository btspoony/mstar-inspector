import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import {
  creditDebitStatements,
  ensureFreeCreditGrant,
  expireCreditLots,
  planFreeMonthlyGrant,
  readCreditBalance,
  releaseExpiredCreditHolds,
  resolveEffectiveCreditPosition,
  type CreditDebitInput,
} from "../../src/store/billing-credits";
import { readWorkspaceBillingProjection } from "../../src/store/billing-projection";
import type { D1Like, D1StatementLike } from "../../src/store/types";

// Fixed instants: migration 0121 seeds a quota version from the database clock,
// so the fixture removes it and the profile in force is 0063's seed (free
// 2000 RP at 20 RP per Credit = 100 Credits).
//
// Consumption is checked by the 0142 trigger against the SQL clock, so every
// lot a consumption may touch is either non-expiring or expires in 2999 —
// never at a wall-clock date this suite would outlive.
const AT = "2026-12-05T00:00:00.000Z";
const NOW = new Date(AT);
const JANUARY = "2027-01-01T00:00:00.000Z";
const WORKSPACE = "default";
const FREE_MICROS = 100_000_000;
const NEVER = null;
const LONG_LIVED = "2999-01-01T00:00:00.000Z";
const EARLIER = "2999-01-10T00:00:00.000Z";
const LATER = "2999-01-20T00:00:00.000Z";
const LONG_EXPIRED = "2000-01-01T00:00:00.000Z";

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
    remaining?: number;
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
      input.remaining ?? input.micros,
      input.expiresAt ?? null,
      input.sequence,
      input.createdAt ?? AT,
    );
}

/** The `grant` entry a raw-seeded lot needs to keep the ledger reconciling. */
function seedGrantEntry(database: TestD1, lotId: string, micros: number): void {
  database.raw
    .prepare(
      `INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, created_at)
       VALUES (?, ?, ?, 'grant', ?, ?)`,
    )
    .run(`grant:${lotId}`, WORKSPACE, lotId, micros, AT);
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

function seedCatalog(database: TestD1): void {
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
}

function seedHold(
  database: TestD1,
  input: {
    executionToken: string;
    amountMicros: number;
    expiresAt: string;
    status?: string;
    workspaceId?: string;
  },
): void {
  seedCatalog(database);
  const status = input.status ?? "active";
  database.raw
    .prepare(
      `INSERT INTO billing_credit_holds (
         execution_token, workspace_id, amount_micros, status, catalog_version_id,
         review_id, quota_profile_id, level, source, multiplier,
         created_at, expires_at, resolved_at
       ) VALUES (?, ?, ?, ?, 'cat-hold', NULL, 'quota-v1', 'quick', 'shared', 1, ?, ?, ?)`,
    )
    .run(
      input.executionToken,
      input.workspaceId ?? WORKSPACE,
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

function holdStatus(database: TestD1, token: string): string {
  const row = database.raw
    .query("SELECT status AS s FROM billing_credit_holds WHERE execution_token = ?")
    .get(token) as { s: string };
  return row.s;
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

  test("the grant refreshes the projection in the same batch", async () => {
    const database = db();
    await ensureFreeCreditGrant(database, WORKSPACE, NOW);

    const projection = await readWorkspaceBillingProjection(database, WORKSPACE);
    expect(projection?.balanceMicros).toBe(FREE_MICROS);
    expect(projection?.includedRemainingMicros).toBe(FREE_MICROS);
    expect(projection?.updatedAt).toBe(AT);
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

describe("Free monthly grant planner and effective position", () => {
  test("the planner reports the month's lot and allowance without writing", async () => {
    const database = db();

    const planned = await planFreeMonthlyGrant(database, WORKSPACE, NOW);

    expect(planned).toEqual({
      lotId: "free:default:2026-12",
      month: "2026-12",
      expiresAt: "2027-01-01T00:00:00.000Z",
      snapshotId: `free:${AT}`,
      amountMicros: FREE_MICROS,
    });
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_catalog_versions")).toBe(0);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_lots")).toBe(0);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(0);
    expect(count(database, "SELECT COUNT(*) AS n FROM workspace_billing_projection")).toBe(0);

    const minted = await ensureFreeCreditGrant(database, WORKSPACE, NOW);
    expect(minted.id).toBe(planned.lotId);
    expect(minted.grantedMicros).toBe(planned.amountMicros);
    expect(minted.expiresAt).toBe(planned.expiresAt);
    expect(minted.catalogVersionId).toBe(planned.snapshotId);
  });

  test("an unminted Free workspace shows the pending grant without writing", async () => {
    const database = db();

    const position = await resolveEffectiveCreditPosition(database, WORKSPACE, "free", NOW);

    expect(position).toEqual({
      balanceMicros: FREE_MICROS,
      reservedMicros: 0,
      includedRemainingMicros: FREE_MICROS,
      pendingFreeGrant: {
        amountMicros: FREE_MICROS,
        expiresAt: "2027-01-01T00:00:00.000Z",
      },
    });
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_catalog_versions")).toBe(0);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_lots")).toBe(0);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(0);
    expect(count(database, "SELECT COUNT(*) AS n FROM workspace_billing_projection")).toBe(0);
  });

  test("after the month's lot is minted the pending grant is null", async () => {
    const database = db();
    await ensureFreeCreditGrant(database, WORKSPACE, NOW);

    const position = await resolveEffectiveCreditPosition(database, WORKSPACE, "free", NOW);

    expect(position).toEqual({
      balanceMicros: FREE_MICROS,
      reservedMicros: 0,
      includedRemainingMicros: FREE_MICROS,
      pendingFreeGrant: null,
    });
  });

  test("an exhausted current-month Free lot reads zero with no pending grant", async () => {
    const database = db();
    seedLot(database, {
      id: "free:default:2026-12",
      micros: FREE_MICROS,
      remaining: 0,
      expiresAt: "2027-01-01T00:00:00.000Z",
      source: "free",
      sequence: 1,
    });

    const position = await resolveEffectiveCreditPosition(database, WORKSPACE, "free", NOW);

    expect(position).toEqual({
      balanceMicros: 0,
      reservedMicros: 0,
      includedRemainingMicros: 0,
      pendingFreeGrant: null,
    });
  });

  test("comp balance composes with the pending grant but is excluded from includedRemaining", async () => {
    const database = db();
    seedLot(database, { id: "comp-lot", micros: 300_000, expiresAt: NEVER, source: "comp", sequence: 1 });

    const position = await resolveEffectiveCreditPosition(database, WORKSPACE, "free", NOW);

    expect(position).toEqual({
      balanceMicros: FREE_MICROS + 300_000,
      reservedMicros: 0,
      includedRemainingMicros: FREE_MICROS,
      pendingFreeGrant: {
        amountMicros: FREE_MICROS,
        expiresAt: "2027-01-01T00:00:00.000Z",
      },
    });
  });

  test("cross-month reads exclude the expired prior lot and show the new pending grant", async () => {
    const database = db();
    seedLot(database, {
      id: "free:default:2026-11",
      micros: 5_000_000,
      expiresAt: "2026-12-01T00:00:00.000Z",
      source: "free",
      sequence: 1,
    });

    const position = await resolveEffectiveCreditPosition(database, WORKSPACE, "free", NOW);

    expect(position).toEqual({
      balanceMicros: FREE_MICROS,
      reservedMicros: 0,
      includedRemainingMicros: FREE_MICROS,
      pendingFreeGrant: {
        amountMicros: FREE_MICROS,
        expiresAt: "2027-01-01T00:00:00.000Z",
      },
    });
  });

  test("paid and unlimited plans never plan a Free grant and active holds subtract", async () => {
    const database = db();
    seedLot(database, {
      id: "sub-lot",
      micros: 50_000_000,
      expiresAt: NEVER,
      source: "subscription",
      sequence: 1,
    });
    seedHold(database, {
      executionToken: "hold-active",
      amountMicros: 500_000,
      expiresAt: "2026-12-06T00:00:00.000Z",
    });

    expect(await resolveEffectiveCreditPosition(database, WORKSPACE, "pro", NOW)).toEqual({
      balanceMicros: 50_000_000,
      reservedMicros: 500_000,
      includedRemainingMicros: 50_000_000,
      pendingFreeGrant: null,
    });

    const unlimitedDb = db();
    expect(await resolveEffectiveCreditPosition(unlimitedDb, WORKSPACE, "unlimited", NOW)).toEqual({
      balanceMicros: 0,
      reservedMicros: 0,
      includedRemainingMicros: 0,
      pendingFreeGrant: null,
    });
  });
});

describe("FEFO allocation", () => {
  test("the earliest expiry spends first and non-expiring lots sort last", async () => {
    const database = db();
    seedLot(database, { id: "lot-late", micros: 60, expiresAt: LATER, sequence: 1 });
    seedLot(database, { id: "lot-early", micros: 60, expiresAt: EARLIER, sequence: 9 });
    seedLot(database, { id: "lot-never", micros: 60, expiresAt: NEVER, sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");

    await runDebit(database, debitInput({ amountMicros: 100 }));

    expect(remaining(database, "lot-early")).toBe(0);
    expect(remaining(database, "lot-late")).toBe(20);
    expect(remaining(database, "lot-never")).toBe(60);
  });

  test("equal expiry instants spend in stable sequence order", async () => {
    const database = db();
    seedLot(database, { id: "lot-second", micros: 100, expiresAt: LATER, sequence: 2 });
    seedLot(database, { id: "lot-first", micros: 100, expiresAt: LATER, sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");

    await runDebit(database, debitInput({ amountMicros: 50 }));

    expect(remaining(database, "lot-first")).toBe(50);
    expect(remaining(database, "lot-second")).toBe(100);
  });

  test("an expired lot is never allocated, and a debit it alone could cover aborts", async () => {
    const database = db();
    seedLot(database, { id: "lot-expired", micros: 500, expiresAt: LONG_EXPIRED, sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");

    const prepared = await creditDebitStatements(database, debitInput({ amountMicros: 100 }));
    expect(prepared.allocatedMicros).toBe(0);
    expect(prepared.shortfallMicros).toBe(100);
    expect((await readCreditBalance(database, WORKSPACE, NOW)).availableMicros).toBe(0);

    await expect(database.batch(prepared.statements)).rejects.toThrow();
    expect(remaining(database, "lot-expired")).toBe(500);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(0);
  });

  test("a lot that expires between preparation and commit is refused at commit", async () => {
    const database = db();
    seedLot(database, { id: "lot-1", micros: 500, expiresAt: LONG_LIVED, sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");

    const prepared = await creditDebitStatements(database, debitInput({ amountMicros: 100 }));
    database.raw
      .prepare("UPDATE billing_credit_lots SET expires_at = ? WHERE id = 'lot-1'")
      .run(LONG_EXPIRED);

    await expect(database.batch(prepared.statements)).rejects.toThrow(/expired Credit lot/);
    expect(remaining(database, "lot-1")).toBe(500);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(0);
  });

  test("a lot granted with an earlier expiry after preparation forces a FEFO abort", async () => {
    const database = db();
    seedLot(database, { id: "lot-late", micros: 500, expiresAt: LATER, sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");

    const prepared = await creditDebitStatements(database, debitInput({ amountMicros: 100 }));
    seedLot(database, { id: "lot-earlier", micros: 500, expiresAt: EARLIER, sequence: 2 });

    await expect(database.batch(prepared.statements)).rejects.toThrow(/earlier FEFO/);
    expect(remaining(database, "lot-late")).toBe(500);
    expect(remaining(database, "lot-earlier")).toBe(500);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(0);
  });

  test("a lot that moved after the read aborts the batch instead of charging partially", async () => {
    const database = db();
    seedLot(database, { id: "lot-1", micros: 100, expiresAt: NEVER, sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");

    const prepared = await creditDebitStatements(database, debitInput({ amountMicros: 100 }));
    database.raw.prepare("UPDATE billing_credit_lots SET remaining_micros = 30 WHERE id = 'lot-1'").run();

    await expect(database.batch(prepared.statements)).rejects.toThrow();
    expect(remaining(database, "lot-1")).toBe(30);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(0);
  });

  test("one multi-row debit writes every entry with the same statement timestamp", async () => {
    const database = db();
    seedLot(database, { id: "lot-first", micros: 60, expiresAt: EARLIER, sequence: 1 });
    seedLot(database, { id: "lot-second", micros: 60, expiresAt: LATER, sequence: 2 });
    seedUsage(database, "review-1", 1, "exec-1");

    await runDebit(database, debitInput({ amountMicros: 100 }));

    const times = await database.raw
      .query(
        `SELECT created_at FROM billing_credit_entries
          WHERE execution_token = 'exec-1' AND kind = 'consume' ORDER BY lot_id`,
      )
      .all() as Array<{ created_at: string }>;
    expect(times.length).toBe(2);
    expect(times[0]!.created_at).toBe(times[1]!.created_at);
    expect(times[0]!.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  test("a commit-time expiry correction that reorders the lots still writes the ledger in FEFO order", async () => {
    const database = db();
    seedLot(database, { id: "lot-a", micros: 60, expiresAt: LATER, sequence: 1 });
    seedLot(database, { id: "lot-b", micros: 60, expiresAt: EARLIER, sequence: 2 });
    seedUsage(database, "review-1", 1, "exec-1");

    const prepared = await creditDebitStatements(database, debitInput({ amountMicros: 120 }));
    expect(prepared.allocatedMicros).toBe(120);
    // The plan was built as [lot-b, lot-a]; lot-a is now the earliest lot. The
    // rows must be emitted in the lots' CURRENT FEFO order, or the trigger
    // refuses lot-b while lot-a still holds a balance.
    database.raw
      .prepare("UPDATE billing_credit_lots SET expires_at = '2999-01-05T00:00:00.000Z' WHERE id = 'lot-a'")
      .run();

    await database.batch(prepared.statements);

    const order = await database.raw
      .query(
        `SELECT lot_id FROM billing_credit_entries
          WHERE execution_token = 'exec-1' AND kind = 'consume' ORDER BY rowid`,
      )
      .all() as Array<{ lot_id: string }>;
    expect(order.map((row) => row.lot_id)).toEqual(["lot-a", "lot-b"]);
    expect(remaining(database, "lot-a")).toBe(0);
    expect(remaining(database, "lot-b")).toBe(0);
  });

  test("a debit refreshes the projection in the same batch", async () => {
    const database = db();
    seedLot(database, { id: "lot-1", micros: 100, expiresAt: NEVER, sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");

    await runDebit(database, debitInput({ amountMicros: 40 }));

    const entry = database.raw
      .query("SELECT created_at FROM billing_credit_entries WHERE execution_token = 'exec-1'")
      .get() as { created_at: string };
    const projection = await readWorkspaceBillingProjection(database, WORKSPACE);
    expect(projection?.balanceMicros).toBe(60);
    expect(projection?.updatedAt).toBe(entry.created_at);
  });

  test("a cross-month debit stamps the projection with the entry's commit instant, not the preparation one", async () => {
    const database = db();
    // The month-boundary lot is live at the November preparation instant and
    // already expired at the December commit instant.
    seedLot(database, { id: "lot-november", micros: 50, expiresAt: "2026-12-01T00:00:00.000Z", sequence: 1 });
    seedLot(database, { id: "lot-live", micros: 40, expiresAt: NEVER, sequence: 2 });
    database.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp)
         VALUES ('review-1', 4, 'exec-zero', ?, ?, 0)`,
      )
      .run(WORKSPACE, "2026-11-20T00:00:00.000Z");

    // Zero-rate: no lot is touched, so only the projection's instant decides
    // whether November's lot is still counted.
    await runDebit(
      database,
      debitInput({
        executionToken: "exec-zero",
        amountMicros: 0,
        seq: 4,
        now: "2026-11-20T00:00:00.000Z",
      }),
    );

    const entry = database.raw
      .query("SELECT created_at FROM billing_credit_entries WHERE execution_token = 'exec-zero'")
      .get() as { created_at: string };
    const projection = await readWorkspaceBillingProjection(database, WORKSPACE);
    expect(projection?.balanceMicros).toBe(40);
    expect(projection?.updatedAt).toBe(entry.created_at);
    expect(projection?.updatedAt).not.toBe("2026-11-20T00:00:00.000Z");
  });

  test("a December zero-rate replay leaves January's granted projection untouched", async () => {
    const database = db();
    await ensureFreeCreditGrant(database, WORKSPACE, NOW);
    database.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp)
         VALUES ('review-1', 5, 'exec-zero', ?, ?, 0)`,
      )
      .run(WORKSPACE, AT);
    await runDebit(
      database,
      debitInput({ executionToken: "exec-zero", amountMicros: 0, seq: 5 }),
    );

    // January's Free grant replaces December's, and its batch is the last word
    // on the read model.
    const january = new Date(JANUARY);
    await ensureFreeCreditGrant(database, WORKSPACE, january);
    const before = await readWorkspaceBillingProjection(database, WORKSPACE);
    expect(before?.balanceMicros).toBe(FREE_MICROS);
    expect(before?.updatedAt).toBe(JANUARY);

    // The same zero-rate token replays in January: a true no-op, not a refresh
    // stamped with December's entry instant (which would re-count December's
    // lot and overwrite January's balance).
    const replay = await creditDebitStatements(
      database,
      debitInput({ executionToken: "exec-zero", amountMicros: 0, seq: 5, now: JANUARY }),
    );
    expect(replay.statements).toEqual([]);
    await database.batch(replay.statements);

    const after = await readWorkspaceBillingProjection(database, WORKSPACE);
    expect(after).toEqual(before);
    expect(
      count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries WHERE execution_token = 'exec-zero'"),
    ).toBe(1);
  });

  test("two prepared zero-rate batches leave the read model alone on the second commit", async () => {
    const database = db();
    await ensureFreeCreditGrant(database, WORKSPACE, NOW);
    database.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp)
         VALUES ('review-1', 6, 'exec-zero', ?, ?, 0)`,
      )
      .run(WORKSPACE, AT);
    const input = debitInput({ executionToken: "exec-zero", amountMicros: 0, seq: 6 });

    // Both batches are prepared before either commits, so the second carries a
    // first-charge insert rather than the empty replay composition.
    const first = await creditDebitStatements(database, input);
    const second = await creditDebitStatements(database, input);
    expect(second.statements.length).toBeGreaterThan(0);

    await database.batch(first.statements);
    const january = new Date(JANUARY);
    await ensureFreeCreditGrant(database, WORKSPACE, january);
    const januaryProjection = await readWorkspaceBillingProjection(database, WORKSPACE);
    expect(januaryProjection?.balanceMicros).toBe(FREE_MICROS);
    expect(januaryProjection?.updatedAt).toBe(JANUARY);

    // The stale prepared batch inserts no entry, so its trigger never fires and
    // January's projection survives untouched.
    await database.batch(second.statements);

    expect(await readWorkspaceBillingProjection(database, WORKSPACE)).toEqual(januaryProjection);
    expect(
      count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries WHERE execution_token = 'exec-zero'"),
    ).toBe(1);
  });

  test("a debit spanning more than 47 lots still fits one statement", async () => {
    const database = db();
    for (let index = 1; index <= 60; index += 1) {
      seedLot(database, { id: `lot-${index}`, micros: 1, expiresAt: NEVER, sequence: index });
    }
    seedUsage(database, "review-1", 1, "exec-1");
    const bindsBefore = database.boundValueCounts?.length ?? 0;

    const prepared = await runDebit(database, debitInput({ amountMicros: 60 }));

    expect(prepared.shortfallMicros).toBe(0);
    expect(
      count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries WHERE kind = 'consume'"),
    ).toBe(60);
    expect(
      count(
        database,
        "SELECT COUNT(*) AS n FROM billing_credit_lots WHERE remaining_micros = 0",
      ),
    ).toBe(60);
    const counts = (database.boundValueCounts ?? []).slice(bindsBefore);
    expect(counts.length).toBeGreaterThan(0);
    expect(Math.max(...counts)).toBeLessThanOrEqual(100);
  });

  test("two prepared batches for one token debit exactly once", async () => {
    const database = db();
    seedLot(database, { id: "lot-1", micros: 100, expiresAt: NEVER, sequence: 1 });
    seedUsage(database, "review-1", 1, "exec-1");

    const first = await creditDebitStatements(database, debitInput({ amountMicros: 60 }));
    const second = await creditDebitStatements(database, debitInput({ amountMicros: 60 }));
    await database.batch(first.statements);
    await database.batch(second.statements);

    expect(remaining(database, "lot-1")).toBe(40);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries WHERE kind = 'consume'")).toBe(1);
  });
});

describe("zero-rate consumption", () => {
  test("a zero charge records its identity once and never touches a lot", async () => {
    const database = db();
    seedLot(database, { id: "lot-1", micros: 100, expiresAt: NEVER, sequence: 1 });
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
    seedLot(database, { id: "lot-open", micros: 80_000_000, expiresAt: NEVER, sequence: 1 });
    seedGrantEntry(database, "lot-open", 80_000_000);
    seedUsage(database, "review-1", 1, "exec-1");
    await runDebit(database, debitInput({ amountMicros: 40_000_000 }));

    // A second, already closed lot exercises the expiry entry.
    seedLot(database, { id: "lot-closed", micros: 25, expiresAt: LONG_EXPIRED, sequence: 99 });
    seedGrantEntry(database, "lot-closed", 25);
    expect(await expireCreditLots(database, NOW)).toBe(1);

    const rows = await database.raw
      .query(
        `SELECT l.id AS id, l.remaining_micros AS remaining,
                COALESCE(SUM(e.amount_micros), 0) AS entries
           FROM billing_credit_lots l
           LEFT JOIN billing_credit_entries e ON e.lot_id = l.id
          GROUP BY l.id ORDER BY l.id`,
      )
      .all() as Array<{ id: string; remaining: number; entries: number }>;
    expect(rows.length).toBe(2);
    for (const row of rows) expect(row.entries).toBe(row.remaining);
  });

  test("ledger and lot rows cannot be rewritten", async () => {
    const database = db();
    seedLot(database, { id: "lot-1", micros: 100, expiresAt: NEVER, sequence: 1 });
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
    seedLot(database, { id: "lot-open", micros: 100, expiresAt: NEVER, sequence: 1 });
    seedLot(database, { id: "lot-expired", micros: 900, expiresAt: LONG_EXPIRED, sequence: 2 });
    seedHold(database, { executionToken: "hold-1", amountMicros: 30, expiresAt: "2999-01-01T00:00:00.000Z" });

    expect(await readCreditBalance(database, WORKSPACE, NOW)).toEqual({
      availableMicros: 70,
      reservedMicros: 30,
    });
  });

  test("a balance past the safe-integer domain is refused, never rounded", async () => {
    const database = db();
    seedLot(database, { id: "lot-a", micros: 9_000_000_000_000_000, expiresAt: NEVER, sequence: 1 });
    seedLot(database, { id: "lot-b", micros: 9_000_000_000_000_000, expiresAt: NEVER, sequence: 2 });

    await expect(readCreditBalance(database, WORKSPACE, NOW)).rejects.toThrow(/safe integer/);
  });

  test("the expiry sweep is bounded, idempotent, appends one entry per lot, and refreshes the projection", async () => {
    const database = db();
    seedLot(database, { id: "lot-old-1", micros: 10, expiresAt: "2026-12-01T00:00:00.000Z", sequence: 1 });
    seedLot(database, { id: "lot-old-2", micros: 20, expiresAt: "2026-12-02T00:00:00.000Z", sequence: 2 });
    seedLot(database, { id: "lot-live", micros: 30, expiresAt: "2027-01-01T00:00:00.000Z", sequence: 3 });

    expect(await expireCreditLots(database, NOW)).toBe(2);
    expect(remaining(database, "lot-old-1")).toBe(0);
    expect(remaining(database, "lot-old-2")).toBe(0);
    expect(remaining(database, "lot-live")).toBe(30);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries WHERE kind = 'expire'")).toBe(2);

    const projection = await readWorkspaceBillingProjection(database, WORKSPACE);
    expect(projection?.balanceMicros).toBe(30);
    expect(projection?.updatedAt).toBe(AT);

    expect(await expireCreditLots(database, NOW)).toBe(0);
    expect(count(database, "SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(2);
  });

  test("stale holds are released once, live or resolved holds are left alone, and the projection follows", async () => {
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

    const projection = await readWorkspaceBillingProjection(database, WORKSPACE);
    expect(projection?.reservedMicros).toBe(30);
    expect(projection?.updatedAt).toBe(AT);

    expect(await releaseExpiredCreditHolds(database, NOW)).toBe(0);
  });

  test("limit-1 hold release pins the token it selected, not one that went stale by update time", async () => {
    const database = db();
    database.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at)
         VALUES ('ws-2', 'ws-2', 'Second', NULL, ?, NULL)`,
      )
      .run(AT);
    seedHold(database, {
      executionToken: "hold-a",
      amountMicros: 10,
      expiresAt: "2026-12-01T00:00:00.000Z",
      workspaceId: WORKSPACE,
    });
    seedHold(database, {
      executionToken: "hold-b",
      amountMicros: 10,
      expiresAt: "2026-12-02T00:00:00.000Z",
      workspaceId: "ws-2",
    });

    // Between the selection read and the UPDATE, another worker releases `hold-a`
    // and a NEW stale hold appears in a different workspace with an earlier
    // expiry. A re-selecting UPDATE would release that one instead.
    let interleaved = false;
    const interleavedDb: D1Like = {
      prepare(query: string): D1StatementLike {
        if (!interleaved && query.includes("UPDATE billing_credit_holds")) {
          interleaved = true;
          database.raw
            .prepare("UPDATE billing_credit_holds SET status = 'released', resolved_at = ? WHERE execution_token = 'hold-a'")
            .run(AT);
          seedHold(database, {
            executionToken: "hold-c",
            amountMicros: 10,
            expiresAt: "2026-11-01T00:00:00.000Z",
            workspaceId: "ws-2",
          });
        }
        return database.prepare(query);
      },
      batch(statements: D1StatementLike[]) {
        return database.batch(statements);
      },
    };

    expect(await releaseExpiredCreditHolds(interleavedDb, NOW, 1)).toBe(0);
    expect(holdStatus(database, "hold-c")).toBe("active");
    expect((await readWorkspaceBillingProjection(database, WORKSPACE))?.updatedAt).toBe(AT);
    expect(await readWorkspaceBillingProjection(database, "ws-2")).toBeNull();
  });

  test("clamps limit > 90 below D1's bind ceiling while preserving limit = 0", async () => {
    const database = db();
    const seenLimits: number[] = [];
    const spyingDb: D1Like = {
      prepare(query: string): D1StatementLike {
        const stmt = database.prepare(query);
        if (query.includes("FROM billing_credit_holds")) {
          return {
            bind(...values: unknown[]) {
              seenLimits.push(Number(values[1]));
              return stmt.bind(...values);
            },
            first: () => stmt.first(),
            all: () => stmt.all(),
            run: () => stmt.run(),
          };
        }
        return stmt;
      },
      batch: (statements: D1StatementLike[]) => database.batch(statements),
    };

    expect(await releaseExpiredCreditHolds(spyingDb, NOW, 0)).toBe(0);
    expect(await releaseExpiredCreditHolds(spyingDb, NOW, 250)).toBe(0);
    expect(seenLimits).toEqual([0, 90]);
  });
});
