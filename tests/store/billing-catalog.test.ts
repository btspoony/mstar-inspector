import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import {
  INITIAL_SNAPSHOT_CLOCK_SKEW_MS,
  ensureBillingCatalogSnapshot,
} from "../../src/store/billing-catalog";

const AT = "2026-12-05T00:00:00.000Z";
const LATER = "2026-12-20T00:00:00.000Z";
const JANUARY = "2027-01-01T00:00:00.000Z";
const FEBRUARY = "2027-02-01T00:00:00.000Z";
const MARCH = "2027-03-01T00:00:00.000Z";
const NOW = new Date(AT);

/** One quota version with a ceiling for every plan the tests snapshot. */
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

function catalogRows(db: TestD1): Array<{ id: string; effective_from: string; price_cents: number | null }> {
  return db.raw
    .query("SELECT id, effective_from, price_cents FROM billing_catalog_versions ORDER BY effective_from ASC")
    .all() as Array<{ id: string; effective_from: string; price_cents: number | null }>;
}

describe("the initial snapshot is derived from plans within the clock skew", () => {
  test("an ordinary first start, seconds before the write clock, creates the snapshot", async () => {
    const db = createMigratedTestD1();
    // A checkout mints its period start, then the canonical event resolves it.
    const periodStart = "2026-12-05T00:00:00.000Z";
    const writeClock = new Date("2026-12-05T00:00:40.000Z");

    const snapshot = await ensureBillingCatalogSnapshot(db, "free", periodStart, writeClock);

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
    const db = createMigratedTestD1();
    const writeClock = new Date(Date.parse(AT) + INITIAL_SNAPSHOT_CLOCK_SKEW_MS);

    const snapshot = await ensureBillingCatalogSnapshot(db, "free", AT, writeClock);

    expect(snapshot.effectiveFrom).toBe(AT);
  });

  test("an older first start without an explicit snapshot fails closed", async () => {
    const db = createMigratedTestD1();
    const writeClock = new Date(Date.parse(AT) + INITIAL_SNAPSHOT_CLOCK_SKEW_MS + 1);

    await expect(ensureBillingCatalogSnapshot(db, "free", AT, writeClock)).rejects.toThrow(
      /backfill needs an explicit catalogVersionId/,
    );
    expect(catalogRows(db)).toHaveLength(0);
  });

  test("a first start months in the past never prices from today's catalogue", async () => {
    const db = createMigratedTestD1();
    // A paid plan whose price moved long ago cannot be re-derived for a
    // period that began before the catalog existed.
    await expect(ensureBillingCatalogSnapshot(db, "pro", "2026-06-01T00:00:00.000Z", new Date(FEBRUARY))).rejects.toThrow(
      /no snapshot for plan 'pro'/,
    );
    expect(catalogRows(db)).toHaveLength(0);
  });

  test("the shared-bot capability and the catalogue App cap are frozen for a paid plan", async () => {
    const db = createMigratedTestD1();
    const snapshot = await ensureBillingCatalogSnapshot(db, "pro", AT, NOW);

    expect(snapshot.appsPerWorkspace).toBe(10);
    expect(snapshot.sharedBotAllowed).toBe(true);
  });

  test("a NULL ceiling is the non-commercial flag, never a zero allowance", async () => {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        `INSERT INTO plans (id, name, monthly_price_cents, included_members, extra_member_price_cents,
                            apps_per_workspace, created_at)
         VALUES ('legacy', 'Legacy', NULL, 5, NULL, NULL, ?1)`,
      )
      .run(AT);
    insertProfile(db, {
      id: "quota-test-null",
      effectiveFrom: AT,
      rpPerCredit: 20,
      byokRateBps: 500,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null, legacy: null },
    });

    const snapshot = await ensureBillingCatalogSnapshot(db, "legacy", AT, NOW);

    expect(snapshot.creditsUnlimited).toBe(true);
    expect(snapshot.includedCreditMicros).toBeNull();
    expect(snapshot.priceCents).toBeNull();
  });

  test("the Pro App cap is the frozen catalogue column, not the live operator setting", async () => {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.pro_app_limit', '42', ?1, NULL)`,
      )
      .run(AT);

    const snapshot = await ensureBillingCatalogSnapshot(db, "pro", AT, NOW);

    expect(snapshot.appsPerWorkspace).toBe(10);
    expect(snapshot.priceCents).toBeNull();
  });

  test("a plan the profile does not publish a ceiling for is refused", async () => {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        `INSERT INTO plans (id, name, monthly_price_cents, included_members, extra_member_price_cents,
                            apps_per_workspace, created_at)
         VALUES ('ghost', 'Ghost', 100, 5, NULL, 1, ?1)`,
      )
      .run(AT);

    await expect(ensureBillingCatalogSnapshot(db, "ghost", AT, NOW)).rejects.toThrow(/no ceiling for plan 'ghost'/);
    expect(catalogRows(db)).toHaveLength(0);
  });

  test("an unknown plan and a plan without a sold seat cap are refused", async () => {
    const db = createMigratedTestD1();
    await expect(ensureBillingCatalogSnapshot(db, "nope", AT, NOW)).rejects.toThrow(/no plan 'nope'/);
    // The seeded `unlimited` tier is the operator-only non-commercial state:
    // NULL seats are not a sold term, so it has no snapshot at all.
    await expect(ensureBillingCatalogSnapshot(db, "unlimited", AT, NOW)).rejects.toThrow(/included_members is NULL/);
  });

  test("an instant that is not RFC3339 is refused", async () => {
    const db = createMigratedTestD1();
    await expect(ensureBillingCatalogSnapshot(db, "free", "2026-12-05", NOW)).rejects.toThrow(/RFC3339/);
  });
});

describe("the snapshot is the commercial authority once it exists", () => {
  test("identical quota terms reuse the frozen row at a later instant", async () => {
    const db = createMigratedTestD1();
    const first = await ensureBillingCatalogSnapshot(db, "free", AT, NOW);
    const second = await ensureBillingCatalogSnapshot(db, "free", LATER, new Date(LATER));

    expect(second).toEqual(first);
    expect(catalogRows(db)).toHaveLength(1);
  });

  test("a newer quota profile appends a row for a new period, carrying the frozen plan terms", async () => {
    const db = createMigratedTestD1();
    const first = await ensureBillingCatalogSnapshot(db, "free", AT, NOW);

    insertProfile(db, {
      id: "quota-test-v2",
      effectiveFrom: LATER,
      rpPerCredit: 1_000,
      byokRateBps: 300,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });
    const second = await ensureBillingCatalogSnapshot(db, "free", LATER, new Date(LATER));

    expect(second.id).not.toBe(first.id);
    expect(second.effectiveFrom).toBe(LATER);
    expect(second.rpPerCredit).toBe(1_000);
    expect(second.byokRateBps).toBe(300);
    // 2000 RP at 1000 RP per Credit is 2 Credits.
    expect(second.includedCreditMicros).toBe(2_000_000);
    // The plan-derived half is the covering row's, not a fresh plans read.
    expect(second.priceCents).toBe(first.priceCents);
    expect(second.appsPerWorkspace).toBe(first.appsPerWorkspace);
    expect(second.sharedBotAllowed).toBe(first.sharedBotAllowed);
    // The earlier period keeps its own frozen terms.
    expect(first.rpPerCredit).toBe(20);
    expect(first.includedCreditMicros).toBe(100_000_000);
  });

  test("a newer quota profile at the same instant appends rather than rewriting", async () => {
    const db = createMigratedTestD1();
    const first = await ensureBillingCatalogSnapshot(db, "free", AT, NOW);
    // Quota versions are append-only versions; the later one judges a later
    // month, so a period pinned under the older one must keep its conversion.
    // 0121 already froze a version at 2027-01-01, so this one lands mid-month.
    insertProfile(db, {
      id: "quota-test-v2",
      effectiveFrom: "2027-01-15T00:00:00.000Z",
      rpPerCredit: 1_000,
      byokRateBps: 300,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });

    const january = await ensureBillingCatalogSnapshot(db, "free", JANUARY, new Date(JANUARY));

    expect(january.rpPerCredit).toBe(1_000);
    expect(catalogRows(db)).toHaveLength(2);
    expect(await ensureBillingCatalogSnapshot(db, "free", AT, NOW)).toEqual(first);
  });

  test("the frozen row aborts an update and a delete", async () => {
    const db = createMigratedTestD1();
    await ensureBillingCatalogSnapshot(db, "free", AT, NOW);
    expect(() =>
      db.raw.prepare("UPDATE billing_catalog_versions SET price_cents = 1 WHERE plan_id = 'free'").run(),
    ).toThrow(/immutable/);
    expect(() =>
      db.raw.prepare("DELETE FROM billing_catalog_versions WHERE plan_id = 'free'").run(),
    ).toThrow(/immutable/);
  });

  test("a period before the first snapshot fails closed, never reading mutable plans", async () => {
    const db = createMigratedTestD1();
    await ensureBillingCatalogSnapshot(db, "free", AT, NOW);

    await expect(
      ensureBillingCatalogSnapshot(db, "free", "2026-11-01T00:00:00.000Z", new Date(FEBRUARY)),
    ).rejects.toThrow(/mutable plans are not a historical price source/);
    expect(catalogRows(db)).toHaveLength(1);
  });
});

describe("plans is frozen once a snapshot references it", () => {
  test("an update and a delete of a snapshotted plan are refused", async () => {
    const db = createMigratedTestD1();
    await ensureBillingCatalogSnapshot(db, "free", AT, NOW);

    expect(() => db.raw.prepare("UPDATE plans SET monthly_price_cents = 900 WHERE id = 'free'").run()).toThrow(
      /plans is frozen once a catalog snapshot references it/,
    );
    expect(() => db.raw.prepare("UPDATE plans SET apps_per_workspace = 42 WHERE id = 'free'").run()).toThrow(
      /plans is frozen once a catalog snapshot references it/,
    );
    expect(() => db.raw.prepare("DELETE FROM plans WHERE id = 'free'").run()).toThrow(
      /plans is frozen once a catalog snapshot references it/,
    );

    // The frozen terms are untouched by the refusals.
    const rows = db.raw
      .query("SELECT monthly_price_cents AS price, apps_per_workspace AS apps FROM plans WHERE id = 'free'")
      .all() as Array<{ price: number | null; apps: number | null }>;
    expect(rows).toEqual([{ price: 0, apps: 1 }]);
  });

  test("a plan with no snapshot still follows the catalogue", async () => {
    const db = createMigratedTestD1();
    await ensureBillingCatalogSnapshot(db, "free", AT, NOW);

    // `pro` has no snapshot, so the catalogue row is still editable — and the
    // first snapshot of it then captures the edited terms.
    db.raw.prepare("UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'").run();
    const snapshot = await ensureBillingCatalogSnapshot(db, "pro", AT, NOW);

    expect(snapshot.priceCents).toBe(2900);
  });

  test("a plan-term change cannot silently rewrite catalog history", async () => {
    const db = createMigratedTestD1();
    const december = await ensureBillingCatalogSnapshot(db, "free", AT, NOW);

    expect(() => db.raw.prepare("UPDATE plans SET monthly_price_cents = 1500 WHERE id = 'free'").run()).toThrow(
      /frozen/,
    );
    // The period resolved after the attempt still gets December's own plan
    // terms; the newer quota version in force in January may add a row, but it
    // carries the frozen plan half, never the refused catalogue edit.
    const january = await ensureBillingCatalogSnapshot(db, "free", JANUARY, new Date(JANUARY));
    expect(january.priceCents).toBe(december.priceCents);
    expect(january.includedMembers).toBe(december.includedMembers);
    expect(january.appsPerWorkspace).toBe(december.appsPerWorkspace);
  });
});

describe("a historical period resolves its own snapshot, never today's terms", () => {
  /** December's snapshot, priced at 0. */
  async function december(db: TestD1) {
    return ensureBillingCatalogSnapshot(db, "free", AT, NOW);
  }

  test("January's delayed resolution returns December's snapshot despite a later quota version", async () => {
    const db = createMigratedTestD1();
    const decemberSnapshot = await december(db);
    insertProfile(db, {
      id: "quota-test-v2",
      effectiveFrom: LATER,
      rpPerCredit: 1_000,
      byokRateBps: 300,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });

    // A January period is resolved in February, after the new profile landed.
    const january = await ensureBillingCatalogSnapshot(db, "free", JANUARY, new Date(FEBRUARY));

    expect(january.id).toBe(decemberSnapshot.id);
    expect(january.rpPerCredit).toBe(20);
    expect(january.priceCents).toBe(0);
    expect(catalogRows(db)).toHaveLength(1);
  });

  test("two delayed historical periods both resolve the snapshot that covers them", async () => {
    const db = createMigratedTestD1();
    const decemberSnapshot = await december(db);

    const january = await ensureBillingCatalogSnapshot(db, "free", JANUARY, new Date(FEBRUARY));
    const february = await ensureBillingCatalogSnapshot(db, "free", FEBRUARY, new Date(MARCH));

    expect(january).toEqual(february);
    expect(february.id).toBe(decemberSnapshot.id);
    expect(catalogRows(db)).toHaveLength(1);
  });

  test("a historical period with no covering snapshot fails closed instead of inventing a price", async () => {
    const db = createMigratedTestD1();
    // The catalogue exists, but nothing was frozen for November.
    await december(db);

    await expect(
      ensureBillingCatalogSnapshot(db, "free", "2026-11-01T00:00:00.000Z", new Date(FEBRUARY)),
    ).rejects.toThrow(/no snapshot covering plan 'free'/);
    // A refused historical resolution writes no row.
    expect(catalogRows(db)).toHaveLength(1);
  });

  test("the current instant still appends when a newer quota version is in force", async () => {
    const db = createMigratedTestD1();
    const decemberSnapshot = await december(db);
    insertProfile(db, {
      id: "quota-test-v2",
      effectiveFrom: "2027-01-15T00:00:00.000Z",
      rpPerCredit: 1_000,
      byokRateBps: 300,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });

    const january = await ensureBillingCatalogSnapshot(db, "free", JANUARY, new Date(JANUARY));

    expect(january.id).not.toBe(decemberSnapshot.id);
    expect(january.rpPerCredit).toBe(1_000);
    const rows = catalogRows(db);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ id: decemberSnapshot.id, effective_from: AT, price_cents: 0 });
  });
});
