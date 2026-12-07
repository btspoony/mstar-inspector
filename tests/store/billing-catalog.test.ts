import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import { ensureBillingCatalogSnapshot } from "../../src/store/billing-catalog";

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

describe("ensureBillingCatalogSnapshot freezes the catalogue terms", () => {
  test("the free snapshot carries the plan's price and capabilities and the profile's conversion", async () => {
    const db = createMigratedTestD1();
    const snapshot = await ensureBillingCatalogSnapshot(db, "free", AT, NOW);

    expect(snapshot).toEqual({
      id: `free:${AT}`,
      planId: "free",
      effectiveFrom: AT,
      priceCents: 0,
      includedMembers: 5,
      // The authoritative Free capability, not the catalogue's stray 1.
      appsPerWorkspace: 0,
      sharedBotAllowed: false,
      includedCreditMicros: 100_000_000,
      creditsUnlimited: false,
      rpPerCredit: 20,
      byokRateBps: 500,
      createdAt: AT,
    });
  });

  test("the shared-bot capability and the catalogue App cap are frozen for a paid plan", async () => {
    const db = createMigratedTestD1();
    const snapshot = await ensureBillingCatalogSnapshot(db, "pro", AT, NOW);

    expect(snapshot.appsPerWorkspace).toBe(10);
    expect(snapshot.sharedBotAllowed).toBe(true);
  });

  test("a later capability change freezes a new row and leaves the historical terms untouched", async () => {
    const db = createMigratedTestD1();
    const before = await ensureBillingCatalogSnapshot(db, "pro", AT, NOW);

    db.raw.prepare("UPDATE plans SET shared_bot_allowed = 0 WHERE id = 'pro'").run();
    const after = await ensureBillingCatalogSnapshot(db, "pro", LATER, new Date(LATER));

    expect(after.id).not.toBe(before.id);
    expect(after.sharedBotAllowed).toBe(false);
    const rows = catalogRows(db);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.effective_from).toBe(AT);
  });

  test("identical terms reuse the frozen row even when asked at a later instant", async () => {
    const db = createMigratedTestD1();
    const first = await ensureBillingCatalogSnapshot(db, "free", AT, NOW);
    const second = await ensureBillingCatalogSnapshot(db, "free", LATER, new Date(LATER));

    expect(second).toEqual(first);
    expect(catalogRows(db)).toHaveLength(1);
  });

  test("a price change freezes a new row and leaves the historical terms untouched", async () => {
    const db = createMigratedTestD1();
    const before = await ensureBillingCatalogSnapshot(db, "free", AT, NOW);

    db.raw.prepare("UPDATE plans SET monthly_price_cents = 900 WHERE id = 'free'").run();
    const after = await ensureBillingCatalogSnapshot(db, "free", LATER, new Date(LATER));

    expect(after.id).not.toBe(before.id);
    expect(after.priceCents).toBe(900);
    expect(after.effectiveFrom).toBe(LATER);
    const rows = catalogRows(db);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ id: before.id, effective_from: AT, price_cents: 0 });
  });

  test("a later quota version freezes new conversion terms without altering an existing period", async () => {
    const db = createMigratedTestD1();
    const before = await ensureBillingCatalogSnapshot(db, "free", AT, NOW);

    insertProfile(db, {
      id: "quota-test-v2",
      effectiveFrom: LATER,
      rpPerCredit: 1_000,
      byokRateBps: 300,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });
    const after = await ensureBillingCatalogSnapshot(db, "free", LATER, new Date(LATER));

    expect(after.id).not.toBe(before.id);
    expect(after.rpPerCredit).toBe(1_000);
    expect(after.byokRateBps).toBe(300);
    // 2000 RP at 1000 RP per Credit is 2 Credits.
    expect(after.includedCreditMicros).toBe(2_000_000);
    // The period pinned before the version existed keeps its own frozen terms.
    expect(before.rpPerCredit).toBe(20);
    expect(before.byokRateBps).toBe(500);
    expect(before.includedCreditMicros).toBe(100_000_000);
  });

  test("the frozen row aborts an update", async () => {
    const db = createMigratedTestD1();
    await ensureBillingCatalogSnapshot(db, "free", AT, NOW);
    expect(() =>
      db.raw.prepare("UPDATE billing_catalog_versions SET price_cents = 1 WHERE plan_id = 'free'").run(),
    ).toThrow(/immutable/);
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

  test("a second call at an already frozen instant returns that row instead of appending", async () => {
    const db = createMigratedTestD1();
    // Freeze an older row, then change the terms and ask at the SAME instant:
    // one row per (plan, instant) means the first writer's terms win.
    const first = await ensureBillingCatalogSnapshot(db, "free", AT, NOW);
    db.raw.prepare("UPDATE plans SET monthly_price_cents = 900 WHERE id = 'free'").run();
    const again = await ensureBillingCatalogSnapshot(db, "free", AT, NOW);

    expect(again).toEqual(first);
    expect(catalogRows(db)).toHaveLength(1);
  });

  test("an instant that is not RFC3339 is refused", async () => {
    const db = createMigratedTestD1();
    await expect(ensureBillingCatalogSnapshot(db, "free", "2026-12-05", NOW)).rejects.toThrow(/RFC3339/);
  });
});

describe("a historical period resolves its own snapshot, never today's terms", () => {
  /** December's snapshot, priced at 0. */
  async function december(db: TestD1) {
    const snapshot = await ensureBillingCatalogSnapshot(db, "free", AT, NOW);
    db.raw.prepare("UPDATE plans SET monthly_price_cents = 1500 WHERE id = 'free'").run();
    return snapshot;
  }

  test("January's delayed resolution returns December's snapshot despite the later price", async () => {
    const db = createMigratedTestD1();
    const decemberSnapshot = await december(db);
    const writeNow = new Date(FEBRUARY);

    // A January period is resolved in February, after the price moved.
    const january = await ensureBillingCatalogSnapshot(db, "free", JANUARY, writeNow);

    expect(january.id).toBe(decemberSnapshot.id);
    expect(january.effectiveFrom).toBe(AT);
    expect(january.priceCents).toBe(0);
    expect(catalogRows(db)).toHaveLength(1);
  });

  test("two delayed historical periods both resolve the snapshot that covers them", async () => {
    const db = createMigratedTestD1();
    const decemberSnapshot = await december(db);
    const writeNow = new Date(FEBRUARY);

    const january = await ensureBillingCatalogSnapshot(db, "free", JANUARY, writeNow);
    const february = await ensureBillingCatalogSnapshot(db, "free", FEBRUARY, new Date(MARCH));

    expect(january).toEqual(february);
    expect(february.priceCents).toBe(decemberSnapshot.priceCents);
    expect(catalogRows(db)).toHaveLength(1);
  });

  test("a historical period with no covering snapshot fails closed instead of inventing a price", async () => {
    const db = createMigratedTestD1();
    // The catalogue exists and is priced, but nothing was frozen for November.
    await december(db);

    await expect(
      ensureBillingCatalogSnapshot(db, "free", "2026-11-01T00:00:00.000Z", new Date(FEBRUARY)),
    ).rejects.toThrow(/no snapshot covering plan 'free'/);
    // A refused historical resolution writes no row.
    expect(catalogRows(db)).toHaveLength(1);
  });

  test("a historical resolution never consults the mutable catalogue, even for a new plan", async () => {
    const db = createMigratedTestD1();
    insertProfile(db, {
      id: "quota-test-v2",
      // 0121 already froze its own version at the next month's 1st.
      effectiveFrom: "2027-01-15T00:00:00.000Z",
      rpPerCredit: 1_000,
      byokRateBps: 300,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });
    // A January period resolved after the fact, with a later version in force.
    await expect(
      ensureBillingCatalogSnapshot(db, "free", JANUARY, new Date(FEBRUARY)),
    ).rejects.toThrow(/no snapshot covering plan 'free'/);
    expect(catalogRows(db)).toHaveLength(0);
  });

  test("the current instant still derives and appends past a historical row", async () => {
    const db = createMigratedTestD1();
    const decemberSnapshot = await december(db);

    // January is still current at the January write instant: the changed price
    // appends a new row, and December keeps its frozen terms.
    const january = await ensureBillingCatalogSnapshot(db, "free", JANUARY, new Date(JANUARY));

    expect(january.id).not.toBe(decemberSnapshot.id);
    expect(january.priceCents).toBe(1500);
    const rows = catalogRows(db);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ id: decemberSnapshot.id, effective_from: AT, price_cents: 0 });
  });
});
