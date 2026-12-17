import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import {
  INITIAL_SNAPSHOT_CLOCK_SKEW_MS,
  ensureBillingCatalogSnapshot,
  quoteBillingCatalog,
  quoteBillingPlan,
} from "../../src/store/billing-catalog";
import { resolveQuotaProfile } from "../../src/store/quota-store";

// Every instant below is fixed. Migration 0121 seeds a quota version at the
// NEXT month's 1st from the database clock, so `db()` removes it: a test that
// inherited it would select a profile by wall-clock date instead of by the row
// it inserted, and would fail on the month boundary.
const AT = "2026-12-05T00:00:00.000Z";
const LATER = "2026-12-20T00:00:00.000Z";
const JANUARY = "2027-01-01T00:00:00.000Z";
const FEBRUARY = "2027-02-01T00:00:00.000Z";
const MARCH = "2027-03-01T00:00:00.000Z";
const NOW = new Date(AT);

/** The deterministic migrated database: the migrations' static seed only. */
function db(): TestD1 {
  const database = createMigratedTestD1();
  database.raw.prepare("DELETE FROM quota_profile_plans WHERE profile_id = 'quota-v2-large-base'").run();
  database.raw.prepare("DELETE FROM quota_profiles WHERE id = 'quota-v2-large-base'").run();
  return database;
}

/** One quota version, at a fixed instant, with a ceiling per plan. */
function insertProfile(
  db: TestD1,
  input: {
    id: string;
    effectiveFrom: string;
    rpPerCredit: number;
    byokRateBps: number;
    ceilings: Record<string, number | null>;
  },
): void {
  const version = (
    db.raw.query("SELECT COALESCE(MAX(version), 0) + 1 AS n FROM quota_profiles").get() as { n: number }
  ).n;
  db.raw
    .prepare(
      `INSERT INTO quota_profiles (
         id, version, effective_from, base_quick, base_standard, base_deep,
         rp_per_credit, byok_rate_bps, notes, created_at, created_by
       ) VALUES (?, ?, ?, 50, 100, 300, ?, ?, NULL, ?, 'test')`,
    )
    .run(input.id, version, input.effectiveFrom, input.rpPerCredit, input.byokRateBps, input.effectiveFrom);
  for (const [planId, monthlyRp] of Object.entries(input.ceilings)) {
    db.raw
      .prepare(`INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES (?, ?, ?)`)
      .run(input.id, planId, monthlyRp);
  }
}

function catalogRows(database: TestD1): Array<{ id: string; effective_from: string; price_cents: number | null }> {
  return database.raw
    .query("SELECT id, effective_from, price_cents FROM billing_catalog_versions ORDER BY effective_from ASC")
    .all() as Array<{ id: string; effective_from: string; price_cents: number | null }>;
}

describe("the initial snapshot is derived from plans within the clock skew", () => {
  test("an ordinary first start, seconds before the write clock, creates the snapshot", async () => {
    const database = db();
    // The migrations' static seed is `quota-v1` (2026-10-24, 20 RP/Credit, 500 bps).
    expect((await resolveQuotaProfile(database, AT)).id).toBe("quota-v1");

    // A checkout mints its period start, then the canonical event resolves it.
    const periodStart = "2026-12-05T00:00:00.000Z";
    const writeClock = new Date("2026-12-05T00:00:40.000Z");

    const snapshot = await ensureBillingCatalogSnapshot(database, "free", periodStart, writeClock);

    expect(snapshot).toEqual({
      id: `free:${periodStart}`,
      planId: "free",
      effectiveFrom: periodStart,
      priceCents: 0,
      includedMembers: 5,
      // The authoritative Free capability, not the catalogue's stray 1.
      appsPerWorkspace: 0,
      sharedBotAllowed: false,
      includedCreditMicros: 100_000_000,
      creditsUnlimited: false,
      rpPerCredit: 20,
      byokRateBps: 500,
      createdAt: writeClock.toISOString(),
    });
  });

  test("a start exactly at the skew bound is still the ordinary first snapshot", async () => {
    const database = db();
    const writeClock = new Date(Date.parse(AT) + INITIAL_SNAPSHOT_CLOCK_SKEW_MS);

    const snapshot = await ensureBillingCatalogSnapshot(database, "free", AT, writeClock);

    expect(snapshot.effectiveFrom).toBe(AT);
  });

  test("an older first start without an explicit snapshot fails closed", async () => {
    const database = db();
    const writeClock = new Date(Date.parse(AT) + INITIAL_SNAPSHOT_CLOCK_SKEW_MS + 1);

    await expect(ensureBillingCatalogSnapshot(database, "free", AT, writeClock)).rejects.toThrow(
      /backfill needs an explicit catalogVersionId/,
    );
    expect(catalogRows(database)).toHaveLength(0);
  });

  test("a first start months in the past never prices from today's catalogue", async () => {
    const database = db();

    await expect(
      ensureBillingCatalogSnapshot(database, "pro", "2026-06-01T00:00:00.000Z", new Date(FEBRUARY)),
    ).rejects.toThrow(/no snapshot for plan 'pro'/);
    expect(catalogRows(database)).toHaveLength(0);
  });

  test("the shared-bot capability and the catalogue App cap are frozen for a paid plan", async () => {
    const database = db();
    const snapshot = await ensureBillingCatalogSnapshot(database, "pro", AT, NOW);

    expect(snapshot.appsPerWorkspace).toBe(10);
    expect(snapshot.sharedBotAllowed).toBe(true);
  });

  test("a NULL ceiling is the non-commercial flag, never a zero allowance", async () => {
    const database = db();
    database.raw
      .prepare(
        `INSERT INTO plans (id, name, monthly_price_cents, included_members, extra_member_price_cents,
                            apps_per_workspace, created_at)
         VALUES ('legacy', 'Legacy', NULL, 5, NULL, NULL, ?1)`,
      )
      .run(AT);
    insertProfile(database, {
      id: "quota-test-null",
      effectiveFrom: "2026-11-01T00:00:00.000Z",
      rpPerCredit: 40,
      byokRateBps: 250,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null, legacy: null },
    });
    expect((await resolveQuotaProfile(database, AT)).id).toBe("quota-test-null");

    const snapshot = await ensureBillingCatalogSnapshot(database, "legacy", AT, NOW);

    expect(snapshot.creditsUnlimited).toBe(true);
    expect(snapshot.includedCreditMicros).toBeNull();
    expect(snapshot.priceCents).toBeNull();
    expect(snapshot.rpPerCredit).toBe(40);
    expect(snapshot.byokRateBps).toBe(250);
  });

  test("the Pro App cap is the frozen catalogue column, not the live operator setting", async () => {
    const database = db();
    database.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.pro_app_limit', '42', ?1, NULL)`,
      )
      .run(AT);

    const snapshot = await ensureBillingCatalogSnapshot(database, "pro", AT, NOW);

    expect(snapshot.appsPerWorkspace).toBe(10);
    expect(snapshot.priceCents).toBeNull();
  });

  test("a plan the profile does not publish a ceiling for is refused", async () => {
    const database = db();
    database.raw
      .prepare(
        `INSERT INTO plans (id, name, monthly_price_cents, included_members, extra_member_price_cents,
                            apps_per_workspace, created_at)
         VALUES ('ghost', 'Ghost', 100, 5, NULL, 1, ?1)`,
      )
      .run(AT);

    await expect(ensureBillingCatalogSnapshot(database, "ghost", AT, NOW)).rejects.toThrow(
      /no ceiling for plan 'ghost'/,
    );
    expect(catalogRows(database)).toHaveLength(0);
  });

  test("an unknown plan and a plan without a sold seat cap are refused", async () => {
    const database = db();
    await expect(ensureBillingCatalogSnapshot(database, "nope", AT, NOW)).rejects.toThrow(/no plan 'nope'/);
    // The seeded `unlimited` tier is the operator-only non-commercial state:
    // NULL seats are not a sold term, so it has no snapshot at all.
    await expect(ensureBillingCatalogSnapshot(database, "unlimited", AT, NOW)).rejects.toThrow(
      /included_members is NULL/,
    );
  });

  test("an instant that is not RFC3339 is refused", async () => {
    const database = db();
    await expect(ensureBillingCatalogSnapshot(database, "free", "2026-12-05", NOW)).rejects.toThrow(/RFC3339/);
  });
});

describe("the snapshot is the commercial authority once it exists", () => {
  test("identical quota terms reuse the frozen row at a later instant", async () => {
    const database = db();
    const first = await ensureBillingCatalogSnapshot(database, "free", AT, NOW);
    const second = await ensureBillingCatalogSnapshot(database, "free", LATER, new Date(LATER));

    expect(second).toEqual(first);
    expect(catalogRows(database)).toHaveLength(1);
  });

  test("a newer quota profile appends a row for a new period, carrying the frozen plan terms", async () => {
    const database = db();
    const first = await ensureBillingCatalogSnapshot(database, "free", AT, NOW);

    insertProfile(database, {
      id: "quota-test-v2",
      effectiveFrom: LATER,
      rpPerCredit: 1_000,
      byokRateBps: 300,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });
    expect((await resolveQuotaProfile(database, LATER)).id).toBe("quota-test-v2");

    const second = await ensureBillingCatalogSnapshot(database, "free", LATER, new Date(LATER));

    expect(second.id).not.toBe(first.id);
    expect(second.effectiveFrom).toBe(LATER);
    // The profile selected AT the period start, in its own numbers.
    expect(second.rpPerCredit).toBe(1_000);
    expect(second.byokRateBps).toBe(300);
    // 2000 RP at 1000 RP per Credit is 2 Credits.
    expect(second.includedCreditMicros).toBe(2_000_000);
    // The plan-derived half is the covering row's, not a fresh plans read.
    expect(second.priceCents).toBe(first.priceCents);
    expect(second.appsPerWorkspace).toBe(first.appsPerWorkspace);
    expect(second.sharedBotAllowed).toBe(first.sharedBotAllowed);
    expect(second.includedMembers).toBe(first.includedMembers);
    // The earlier period keeps its own frozen terms.
    expect(first.rpPerCredit).toBe(20);
    expect(first.includedCreditMicros).toBe(100_000_000);
  });

  test("a newer quota profile for a new period appends rather than rewriting", async () => {
    const database = db();
    const first = await ensureBillingCatalogSnapshot(database, "free", AT, NOW);
    insertProfile(database, {
      id: "quota-test-january",
      effectiveFrom: JANUARY,
      rpPerCredit: 1_000,
      byokRateBps: 300,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });
    expect((await resolveQuotaProfile(database, JANUARY)).id).toBe("quota-test-january");

    const january = await ensureBillingCatalogSnapshot(database, "free", JANUARY, new Date(JANUARY));

    expect(january.rpPerCredit).toBe(1_000);
    expect(catalogRows(database)).toHaveLength(2);
    expect(await ensureBillingCatalogSnapshot(database, "free", AT, NOW)).toEqual(first);
  });

  test("the frozen row aborts an update and a delete", async () => {
    const database = db();
    await ensureBillingCatalogSnapshot(database, "free", AT, NOW);
    expect(() =>
      database.raw.prepare("UPDATE billing_catalog_versions SET price_cents = 1 WHERE plan_id = 'free'").run(),
    ).toThrow(/immutable/);
    expect(() =>
      database.raw.prepare("DELETE FROM billing_catalog_versions WHERE plan_id = 'free'").run(),
    ).toThrow(/immutable/);
  });

  test("a period before the first snapshot fails closed, never reading mutable plans", async () => {
    const database = db();
    await ensureBillingCatalogSnapshot(database, "free", AT, NOW);

    await expect(
      ensureBillingCatalogSnapshot(database, "free", "2026-11-01T00:00:00.000Z", new Date(FEBRUARY)),
    ).rejects.toThrow(/mutable plans are not a historical price source/);
    expect(catalogRows(database)).toHaveLength(1);
  });
});

describe("plans is frozen once a snapshot references it", () => {
  test("an update and a delete of a snapshotted plan are refused", async () => {
    const database = db();
    await ensureBillingCatalogSnapshot(database, "free", AT, NOW);

    expect(() =>
      database.raw.prepare("UPDATE plans SET monthly_price_cents = 900 WHERE id = 'free'").run(),
    ).toThrow(/plans is frozen once a catalog snapshot references it/);
    expect(() => database.raw.prepare("UPDATE plans SET apps_per_workspace = 42 WHERE id = 'free'").run()).toThrow(
      /plans is frozen once a catalog snapshot references it/,
    );
    expect(() => database.raw.prepare("DELETE FROM plans WHERE id = 'free'").run()).toThrow(
      /plans is frozen once a catalog snapshot references it/,
    );

    // The frozen terms are untouched by the refusals.
    const rows = database.raw
      .query("SELECT monthly_price_cents AS price, apps_per_workspace AS apps FROM plans WHERE id = 'free'")
      .all() as Array<{ price: number | null; apps: number | null }>;
    expect(rows).toEqual([{ price: 0, apps: 1 }]);
  });

  test("a plan with no snapshot still follows the catalogue", async () => {
    const database = db();
    await ensureBillingCatalogSnapshot(database, "free", AT, NOW);

    // `pro` has no snapshot, so the catalogue row is still editable — and the
    // first snapshot of it then captures the edited terms.
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'").run();
    const snapshot = await ensureBillingCatalogSnapshot(database, "pro", AT, NOW);

    expect(snapshot.priceCents).toBe(2900);
  });

  test("a plan-term change cannot silently rewrite catalog history", async () => {
    const database = db();
    const december = await ensureBillingCatalogSnapshot(database, "free", AT, NOW);

    expect(() =>
      database.raw.prepare("UPDATE plans SET monthly_price_cents = 1500 WHERE id = 'free'").run(),
    ).toThrow(/frozen/);
    // The period resolved after the attempt still carries December's plan terms.
    const january = await ensureBillingCatalogSnapshot(database, "free", JANUARY, new Date(JANUARY));
    expect(january.priceCents).toBe(december.priceCents);
    expect(january.includedMembers).toBe(december.includedMembers);
    expect(january.appsPerWorkspace).toBe(december.appsPerWorkspace);
  });
});

describe("a renewal inside the clock-skew window is the current period", () => {
  test("a renewal resolving a few seconds late picks up the profile in force at its start", async () => {
    const database = db();
    const december = await ensureBillingCatalogSnapshot(database, "free", AT, NOW);

    // The renewal's period starts at the boundary; the event lands 8 seconds
    // later, inside the window, so it is CURRENT and the new profile prices it.
    const renewalStart = "2027-01-01T00:00:00.000Z";
    insertProfile(database, {
      id: "quota-test-renewal",
      effectiveFrom: "2027-01-01T00:00:00.000Z",
      rpPerCredit: 1_000,
      byokRateBps: 300,
      ceilings: { free: 2_500, pro: 25_000, unlimited: null },
    });
    expect((await resolveQuotaProfile(database, renewalStart)).id).toBe("quota-test-renewal");

    const renewal = await ensureBillingCatalogSnapshot(
      database,
      "free",
      renewalStart,
      new Date("2027-01-01T00:00:08.000Z"),
    );

    // A new row, because the quota half moved…
    expect(renewal.id).not.toBe(december.id);
    expect(renewal.rpPerCredit).toBe(1_000);
    expect(renewal.byokRateBps).toBe(300);
    // 2500 RP at 1000 RP per Credit is 2.5 Credits.
    expect(renewal.includedCreditMicros).toBe(2_500_000);
    // …carrying the frozen plan half, never a fresh plans read.
    expect(renewal.priceCents).toBe(december.priceCents);
    expect(renewal.includedMembers).toBe(december.includedMembers);
    expect(renewal.appsPerWorkspace).toBe(december.appsPerWorkspace);
    expect(renewal.sharedBotAllowed).toBe(december.sharedBotAllowed);
    expect(catalogRows(database)).toHaveLength(2);
  });

  test("a renewal seconds late under an unchanged profile reuses the covering row", async () => {
    const database = db();
    const december = await ensureBillingCatalogSnapshot(database, "free", AT, NOW);

    const renewal = await ensureBillingCatalogSnapshot(
      database,
      "free",
      "2027-01-01T00:00:00.000Z",
      new Date("2027-01-01T00:00:08.000Z"),
    );

    expect(renewal).toEqual(december);
    expect(catalogRows(database)).toHaveLength(1);
  });

  test("the window boundary decides current versus history", async () => {
    const database = db();
    const december = await ensureBillingCatalogSnapshot(database, "free", AT, NOW);
    insertProfile(database, {
      id: "quota-test-boundary",
      effectiveFrom: JANUARY,
      rpPerCredit: 1_000,
      byokRateBps: 300,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });

    // Exactly at the window: still current, so the profile appends a row.
    const atBoundary = await ensureBillingCatalogSnapshot(
      database,
      "free",
      JANUARY,
      new Date(Date.parse(JANUARY) + INITIAL_SNAPSHOT_CLOCK_SKEW_MS),
    );
    expect(atBoundary.id).not.toBe(december.id);
    expect(atBoundary.rpPerCredit).toBe(1_000);

    // One millisecond past it: history, so the covering row comes back as-is.
    const past = await ensureBillingCatalogSnapshot(
      database,
      "free",
      JANUARY,
      new Date(Date.parse(JANUARY) + INITIAL_SNAPSHOT_CLOCK_SKEW_MS + 1),
    );
    expect(past).toEqual(atBoundary);
  });
});

describe("a historical period resolves its own snapshot, never today's terms", () => {
  test("January's delayed resolution returns the snapshot that covers it", async () => {
    const database = db();
    const decemberSnapshot = await ensureBillingCatalogSnapshot(database, "free", AT, NOW);
    insertProfile(database, {
      id: "quota-test-v2",
      effectiveFrom: LATER,
      rpPerCredit: 1_000,
      byokRateBps: 300,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });

    // A January period resolved in March, well past the window, is history.
    const january = await ensureBillingCatalogSnapshot(database, "free", JANUARY, new Date(MARCH));

    expect(january.id).toBe(decemberSnapshot.id);
    expect(january.rpPerCredit).toBe(20);
    expect(january.priceCents).toBe(0);
    expect(catalogRows(database)).toHaveLength(1);
  });

  test("two delayed historical periods both resolve the snapshot that covers them", async () => {
    const database = db();
    const decemberSnapshot = await ensureBillingCatalogSnapshot(database, "free", AT, NOW);

    const january = await ensureBillingCatalogSnapshot(database, "free", JANUARY, new Date(FEBRUARY));
    const february = await ensureBillingCatalogSnapshot(database, "free", FEBRUARY, new Date(MARCH));

    expect(january).toEqual(february);
    expect(february.id).toBe(decemberSnapshot.id);
    expect(catalogRows(database)).toHaveLength(1);
  });

  test("a historical period with no covering snapshot fails closed instead of inventing a price", async () => {
    const database = db();
    // The catalogue exists, but nothing was frozen for November.
    await ensureBillingCatalogSnapshot(database, "free", AT, NOW);

    await expect(
      ensureBillingCatalogSnapshot(database, "free", "2026-11-01T00:00:00.000Z", new Date(FEBRUARY)),
    ).rejects.toThrow(/no snapshot covering plan 'free'/);
    // A refused historical resolution writes no row.
    expect(catalogRows(database)).toHaveLength(1);
  });
});

describe("the sale boundary never freezes an unpriced plan", () => {
  test("reads never create or freeze a snapshot; only published plans quote", async () => {
    const database = db();
    // No snapshot exists yet: a read-only quote omits Free and Pro and writes nothing.
    expect(await quoteBillingCatalog(database, AT)).toEqual([]);
    expect(await quoteBillingPlan(database, "free", AT)).toBeNull();
    expect(await quoteBillingPlan(database, "pro", AT)).toBeNull();
    expect(catalogRows(database)).toHaveLength(0);

    // Operator publishes Free; the plan row freezes on its first snapshot.
    const published = await ensureBillingCatalogSnapshot(database, "free", AT, NOW);
    expect(await quoteBillingCatalog(database, AT)).toMatchObject([
      { planId: "free", catalogVersion: published },
    ]);
    expect(await quoteBillingPlan(database, "free", AT)).toEqual(published);
    expect(await quoteBillingPlan(database, "pro", AT)).toBeNull();
    expect(catalogRows(database)).toHaveLength(1);
  });

  test("pricing an unpublished plan does not freeze it, and publishing then quotes it", async () => {
    const database = db();
    await ensureBillingCatalogSnapshot(database, "free", AT, NOW);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'").run();

    // Priced but not yet published: a tenant read still omits Pro and never freezes it.
    expect((await quoteBillingCatalog(database, AT)).map((quote) => quote.planId)).toEqual([
      "free",
    ]);
    expect(await quoteBillingPlan(database, "pro", AT)).toBeNull();
    expect(catalogRows(database)).toHaveLength(1);

    const publishedPro = await ensureBillingCatalogSnapshot(database, "pro", AT, NOW);
    const quotes = await quoteBillingCatalog(database, AT);
    expect(quotes.map((quote) => quote.planId)).toEqual(["free", "pro"]);
    expect(quotes.find((quote) => quote.planId === "pro")?.catalogVersion.priceCents).toBe(2900);
    expect(await quoteBillingPlan(database, "pro", AT)).toEqual(publishedPro);
  });

  test("an unknown plan and the operator-only tier are never quoted", async () => {
    const database = db();

    expect(await quoteBillingPlan(database, "nope", AT)).toBeNull();
    // `unlimited` has NULL seats: not a sold plan, and not a snapshot either.
    expect(await quoteBillingPlan(database, "unlimited", AT)).toBeNull();
    expect(catalogRows(database)).toHaveLength(0);
  });

  test("the event path still resolves an unpriced plan's snapshot for a paid event", async () => {
    const database = db();
    // `ensureBillingCatalogSnapshot` is the event path's resolver as well, and a
    // paid event must be recorded even when its plan has no price yet.
    const snapshot = await ensureBillingCatalogSnapshot(database, "pro", AT, NOW);

    expect(snapshot.planId).toBe("pro");
    expect(snapshot.priceCents).toBeNull();
  });
});
