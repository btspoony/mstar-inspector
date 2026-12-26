import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import {
  applyBillingCatalogSnapshot,
  ensureBillingCatalogSnapshot,
  listCoveringCatalogVersions,
  materializeCatalogForActiveQuota,
  planCatalogMaterializationForQuota,
  quotaTermsForCeiling,
  quoteBillingCatalog,
  type BillingCatalogPlanInput,
  type BillingCatalogSnapshotInput,
  type CatalogMaterializationPlan,
} from "../../src/store/billing-catalog";
import { ensureFreeCreditGrant, planFreeMonthlyGrant } from "../../src/store/billing-credits";
import type { D1Like } from "../../src/store/types";

// Fixed instants: migration 0121 seeds a quota version from the database
// clock, so the fixture removes it and the profile in force is 0063's seed
// (free 2000 RP, pro 20000 RP, unlimited NULL at 20 RP per Credit, 500 bps).
const AT = "2026-12-05T00:00:00.000Z";
const LATER = "2026-12-20T00:00:00.000Z";
const JANUARY = "2027-01-01T00:00:00.000Z";
const NOW = new Date(AT);
const SYNC_NOW = new Date("2026-12-05T00:00:05.000Z");

const V1_TERMS = { rpPerCredit: 20, byokRateBps: 500 };
const V2_TERMS = { rpPerCredit: 1_000, byokRateBps: 300 };

function db(): TestD1 {
  const database = createMigratedTestD1();
  database.raw.prepare("DELETE FROM quota_profile_plans WHERE profile_id = 'quota-v2-large-base'").run();
  database.raw.prepare("DELETE FROM quota_profiles WHERE id = 'quota-v2-large-base'").run();
  return database;
}

function insertProfile(
  database: TestD1,
  input: {
    id: string;
    effectiveFrom: string;
    rpPerCredit: number;
    byokRateBps: number;
    ceilings: Record<string, number | null>;
  },
): void {
  const version = (
    database.raw.query("SELECT COALESCE(MAX(version), 0) + 1 AS n FROM quota_profiles").get() as { n: number }
  ).n;
  database.raw
    .prepare(
      `INSERT INTO quota_profiles (
         id, version, effective_from, base_quick, base_standard, base_deep,
         rp_per_credit, byok_rate_bps, notes, created_at, created_by
       ) VALUES (?, ?, ?, 50, 100, 300, ?, ?, NULL, ?, 'test')`,
    )
    .run(input.id, version, input.effectiveFrom, input.rpPerCredit, input.byokRateBps, input.effectiveFrom);
  for (const [planId, monthlyRp] of Object.entries(input.ceilings)) {
    database.raw
      .prepare(`INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES (?, ?, ?)`)
      .run(input.id, planId, monthlyRp);
  }
}

/** One covering snapshot row with explicit frozen terms. */
function insertSnapshot(
  database: TestD1,
  input: {
    planId: string;
    effectiveFrom: string;
    priceCents: number | null;
    includedMembers?: number | null;
    appsPerWorkspace?: number | null;
    sharedBotAllowed?: boolean;
    includedCreditMicros: number | null;
    creditsUnlimited?: boolean;
    rpPerCredit: number;
    byokRateBps: number;
    createdAt?: string;
  },
): void {
  database.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members,
         apps_per_workspace, shared_bot_allowed, included_credit_micros,
         credits_unlimited, rp_per_credit, byok_rate_bps, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `${input.planId}:${input.effectiveFrom}`,
      input.planId,
      input.effectiveFrom,
      input.priceCents,
      input.includedMembers === undefined
        ? (input.planId === "free" ? 5 : null)
        : input.includedMembers,
      input.appsPerWorkspace === undefined ? (input.planId === "free" ? 0 : 10) : input.appsPerWorkspace,
      input.sharedBotAllowed === false ? 0 : 1,
      input.includedCreditMicros,
      input.creditsUnlimited ? 1 : 0,
      input.rpPerCredit,
      input.byokRateBps,
      input.createdAt ?? input.effectiveFrom,
    );
}

function catalogRows(
  database: TestD1,
): Array<{ id: string; plan_id: string; effective_from: string; price_cents: number | null; rp_per_credit: number }> {
  return database.raw
    .query(
      `SELECT id, plan_id, effective_from, price_cents, rp_per_credit
         FROM billing_catalog_versions ORDER BY plan_id, effective_from`,
    )
    .all() as Array<{
    id: string;
    plan_id: string;
    effective_from: string;
    price_cents: number | null;
    rp_per_credit: number;
  }>;
}

function planInput(
  overrides: Partial<BillingCatalogPlanInput> & { planId: string },
): BillingCatalogPlanInput {
  return {
    sku: `${overrides.planId}_monthly`,
    priceCents: 0,
    currency: "USD",
    billingPeriod: "month",
    active: true,
    ...overrides,
  };
}

function syncSnapshot(plans: BillingCatalogPlanInput[], generatedAt = AT): BillingCatalogSnapshotInput {
  return { version: 1, generatedAt, plans };
}

/** A handle that refuses any read outside `plans` and `billing_catalog_versions`. */
function materializerDb(base: TestD1): D1Like {
  const forbidden = /quota_profile|billing_catalog_sync/i;
  return {
    prepare(query: string) {
      if (forbidden.test(query)) {
        throw new Error(`catalog materialization must not touch quota or sync state: ${query}`);
      }
      return base.prepare(query);
    },
    batch(statements) {
      return base.batch(statements);
    },
  };
}

const V2_QUOTA = {
  profileId: "quota-test-v2",
  effectiveFrom: JANUARY,
  ...V2_TERMS,
  monthlyRp: { free: 2_000, pro: 20_000, unlimited: null },
};

describe("the pure quota-term calculator", () => {
  test("derives finite and unlimited terms from one ceiling and profile", () => {
    expect(quotaTermsForCeiling("free", 2_000, V1_TERMS)).toEqual({
      includedCreditMicros: 100_000_000,
      creditsUnlimited: false,
      rpPerCredit: 20,
      byokRateBps: 500,
    });
    expect(quotaTermsForCeiling("unlimited", null, V2_TERMS)).toEqual({
      includedCreditMicros: null,
      creditsUnlimited: true,
      rpPerCredit: 1_000,
      byokRateBps: 300,
    });
  });

  test("matches the database resolver's quota terms for the same profile", async () => {
    const database = db();
    const snapshot = await ensureBillingCatalogSnapshot(database, "free", AT, NOW);

    expect({
      includedCreditMicros: snapshot.includedCreditMicros,
      creditsUnlimited: snapshot.creditsUnlimited,
      rpPerCredit: snapshot.rpPerCredit,
      byokRateBps: snapshot.byokRateBps,
    }).toEqual(quotaTermsForCeiling("free", 2_000, V1_TERMS));
  });
});

describe("catalog materialization planning", () => {
  test("reads only plans and catalog versions, never quota or gateway sync state", async () => {
    const database = db();
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom: AT,
      priceCents: 0,
      includedCreditMicros: 100_000_000,
      ...V1_TERMS,
    });
    insertProfile(database, {
      id: "quota-test-v2",
      effectiveFrom: JANUARY,
      ...V2_TERMS,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });

    const planned = await planCatalogMaterializationForQuota(
      materializerDb(database),
      V2_QUOTA,
      new Date(Date.parse(JANUARY) + 30_000),
      "profile-boundary",
    );

    expect(planned.versions).toEqual([
      { planId: "free", catalogVersionId: `free:${JANUARY}`, effectiveFrom: JANUARY },
    ]);
    expect(planned.statements).toHaveLength(2);
  });

  test("filters unpriced, uncovered and non-commercial plans", async () => {
    const database = db();
    database.raw
      .prepare(
        `INSERT INTO plans (id, name, monthly_price_cents, included_members, extra_member_price_cents,
                            apps_per_workspace, created_at)
         VALUES ('solo', 'Solo', 500, 5, NULL, 1, ?1)`,
      )
      .run(AT);
    // Free is covered and priced; Pro is covered at a NULL price; Solo has no
    // snapshot at all; Unlimited is the operator-only tier with NULL seats.
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom: AT,
      priceCents: 0,
      includedCreditMicros: 100_000_000,
      ...V1_TERMS,
    });
    insertSnapshot(database, {
      planId: "pro",
      effectiveFrom: AT,
      priceCents: null,
      includedCreditMicros: 1_000_000_000,
      ...V1_TERMS,
    });
    const quota = {
      profileId: "quota-test-v2",
      effectiveFrom: JANUARY,
      ...V2_TERMS,
      monthlyRp: { free: 2_000, pro: 20_000, unlimited: null, solo: 5_000 },
    };

    const planned = await planCatalogMaterializationForQuota(
      database,
      quota,
      new Date(Date.parse(JANUARY) + 30_000),
      "profile-boundary",
    );

    expect(planned.versions).toEqual([
      { planId: "free", catalogVersionId: `free:${JANUARY}`, effectiveFrom: JANUARY },
    ]);
    expect(planned.statements).toHaveLength(2);
    // Planning is read-only: nothing was inserted.
    expect(catalogRows(database)).toHaveLength(2);
  });

  test("equal quota terms are a no-op", async () => {
    const database = db();
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom: AT,
      priceCents: 0,
      includedCreditMicros: 100_000_000,
      ...V1_TERMS,
    });
    const sameQuota = {
      profileId: "quota-test-same",
      effectiveFrom: JANUARY,
      ...V1_TERMS,
      monthlyRp: { free: 2_000, pro: 20_000, unlimited: null },
    };

    const planned = await planCatalogMaterializationForQuota(
      database,
      sameQuota,
      new Date(JANUARY),
      "profile-boundary",
    );

    expect(planned).toEqual({ versions: [], statements: [] });
  });

  test("immediate materialization lands on nowIso and quotes the new terms", async () => {
    const database = db();
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom: AT,
      priceCents: 0,
      includedCreditMicros: 100_000_000,
      ...V1_TERMS,
    });
    const now = new Date("2026-12-20T00:00:05.000Z");
    const immediateQuota = {
      profileId: "quota-test-immediate",
      effectiveFrom: "2026-12-20T00:00:00.000Z",
      ...V2_TERMS,
      monthlyRp: { free: 2_000, pro: 20_000, unlimited: null },
    };

    const planned = await planCatalogMaterializationForQuota(database, immediateQuota, now, "now");

    expect(planned.versions).toEqual([
      { planId: "free", catalogVersionId: `free:${now.toISOString()}`, effectiveFrom: now.toISOString() },
    ]);
    await database.batch(planned.statements);
    expect(await quoteBillingCatalog(database, now.toISOString())).toMatchObject([
      {
        planId: "free",
        catalogVersion: {
          id: `free:${now.toISOString()}`,
          priceCents: 0,
          includedCreditMicros: 2_000_000,
          creditsUnlimited: false,
          rpPerCredit: 1_000,
          byokRateBps: 300,
        },
      },
    ]);
  });

  test("scheduled materialization lands on the profile boundary and is idempotent", async () => {
    const database = db();
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom: AT,
      priceCents: 0,
      includedCreditMicros: 100_000_000,
      ...V1_TERMS,
    });
    insertProfile(database, {
      id: "quota-test-v2",
      effectiveFrom: JANUARY,
      ...V2_TERMS,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });

    const first = await materializeCatalogForActiveQuota(
      database,
      new Date(Date.parse(JANUARY) + 30_000),
    );
    const second = await materializeCatalogForActiveQuota(
      database,
      new Date(Date.parse(JANUARY) + 60_000),
    );

    expect(first).toEqual({
      profileId: "quota-test-v2",
      versions: [{ planId: "free", catalogVersionId: `free:${JANUARY}`, effectiveFrom: JANUARY }],
    });
    expect(second).toEqual({ profileId: "quota-test-v2", versions: [] });
    expect(await quoteBillingCatalog(database, JANUARY)).toMatchObject([
      {
        planId: "free",
        catalogVersion: {
          id: `free:${JANUARY}`,
          priceCents: 0,
          includedMembers: 5,
          appsPerWorkspace: 0,
          sharedBotAllowed: true,
          includedCreditMicros: 2_000_000,
          creditsUnlimited: false,
          rpPerCredit: 1_000,
          byokRateBps: 300,
        },
      },
    ]);
    expect(catalogRows(database)).toHaveLength(2);
  });

  test("a same-day Gateway row after profile midnight is never backdated over", async () => {
    const database = db();
    const gatewayAt = "2027-01-01T00:05:00.000Z";
    // The Gateway snapshot lands under the old profile, after the new
    // profile's midnight boundary but before the new profile is published.
    const applied = await applyBillingCatalogSnapshot(
      database,
      syncSnapshot([planInput({ planId: "free", priceCents: 0 })], gatewayAt),
      new Date(gatewayAt),
    );
    expect(applied).toMatchObject({ kind: "applied", applied: 1 });
    insertProfile(database, {
      id: "quota-test-v2",
      effectiveFrom: JANUARY,
      ...V2_TERMS,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });
    const tickAt = new Date("2027-01-01T00:10:00.000Z");

    const planned = await planCatalogMaterializationForQuota(
      database,
      V2_QUOTA,
      tickAt,
      "profile-boundary",
    );

    expect(planned.versions).toEqual([
      {
        planId: "free",
        catalogVersionId: `free:${tickAt.toISOString()}`,
        effectiveFrom: tickAt.toISOString(),
      },
    ]);
    await database.batch(planned.statements);
    const rows = catalogRows(database).filter((row) => row.plan_id === "free");
    expect(rows).toEqual([
      { id: `free:${gatewayAt}`, plan_id: "free", effective_from: gatewayAt, price_cents: 0, rp_per_credit: 20 },
      {
        id: `free:${tickAt.toISOString()}`,
        plan_id: "free",
        effective_from: tickAt.toISOString(),
        price_cents: 0,
        rp_per_credit: 1_000,
      },
    ]);
  });

  test("a covering row at now fails safe and the next tick retries later", async () => {
    const database = db();
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom: LATER,
      priceCents: 0,
      includedCreditMicros: 100_000_000,
      ...V1_TERMS,
    });
    const sameInstantQuota = {
      profileId: "quota-test-same-instant",
      effectiveFrom: LATER,
      ...V2_TERMS,
      monthlyRp: { free: 2_000, pro: 20_000, unlimited: null },
    };
    const warnings: unknown[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args[0]);
    };
    let planned: CatalogMaterializationPlan;
    try {
      planned = await planCatalogMaterializationForQuota(
        database,
        sameInstantQuota,
        new Date(LATER),
        "now",
      );
    } finally {
      console.warn = originalWarn;
    }

    expect(planned).toEqual({ versions: [], statements: [] });
    expect(warnings).toContainEqual(
      expect.objectContaining({ event: "ops_catalog_materialize_same_instant", planId: "free" }),
    );

    insertProfile(database, {
      id: "quota-test-same-instant",
      effectiveFrom: LATER,
      ...V2_TERMS,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });
    const retryAt = new Date(Date.parse(LATER) + 30_000);
    const retried = await materializeCatalogForActiveQuota(database, retryAt);
    expect(retried).toEqual({
      profileId: "quota-test-same-instant",
      versions: [
        {
          planId: "free",
          catalogVersionId: `free:${retryAt.toISOString()}`,
          effectiveFrom: retryAt.toISOString(),
        },
      ],
    });
  });

  test("a same-key different-term row aborts the whole planned batch", async () => {
    const database = db();
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom: AT,
      priceCents: 0,
      includedCreditMicros: 100_000_000,
      ...V1_TERMS,
    });
    insertSnapshot(database, {
      planId: "pro",
      effectiveFrom: AT,
      priceCents: 2_000,
      includedCreditMicros: 1_000_000_000,
      ...V1_TERMS,
    });
    const planned = await planCatalogMaterializationForQuota(
      database,
      V2_QUOTA,
      new Date(Date.parse(JANUARY) + 30_000),
      "profile-boundary",
    );
    expect(planned.versions.map((version) => version.planId)).toEqual(["free", "pro"]);

    // A concurrent writer already froze the same key with different quota terms.
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom: JANUARY,
      priceCents: 0,
      includedCreditMicros: 1_000_000,
      rpPerCredit: 999,
      byokRateBps: 500,
    });

    await expect(database.batch(planned.statements)).rejects.toThrow(
      /UNIQUE constraint failed: billing_catalog_versions\.id|PRIMARY KEY/i,
    );
    expect(catalogRows(database).map((row) => row.id)).toEqual([
      `free:${AT}`,
      `free:${JANUARY}`,
      `pro:${AT}`,
    ]);
    expect(
      database.raw
        .query(
          "SELECT included_credit_micros AS micros, rp_per_credit AS rp FROM billing_catalog_versions WHERE id = ?",
        )
        .get(`free:${JANUARY}`),
    ).toEqual({ micros: 1_000_000, rp: 999 });
  });

  test("a pro snapshot with no seat cap materializes and keeps includedMembers NULL", async () => {
    const database = db();
    insertSnapshot(database, {
      planId: "pro",
      effectiveFrom: AT,
      priceCents: 2_000,
      includedMembers: null,
      includedCreditMicros: 1_000_000_000,
      ...V1_TERMS,
    });
    insertProfile(database, {
      id: "quota-test-v2",
      effectiveFrom: JANUARY,
      ...V2_TERMS,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });

    const planned = await planCatalogMaterializationForQuota(
      database,
      V2_QUOTA,
      new Date(Date.parse(JANUARY) + 30_000),
      "profile-boundary",
    );

    expect(planned.versions).toEqual([
      { planId: "pro", catalogVersionId: `pro:${JANUARY}`, effectiveFrom: JANUARY },
    ]);
    await database.batch(planned.statements);
    expect(
      database.raw
        .query("SELECT included_members FROM billing_catalog_versions WHERE id = ?")
        .get(`pro:${JANUARY}`),
    ).toEqual({ included_members: null });
    expect(
      (await quoteBillingCatalog(database, JANUARY)).find((quote) => quote.planId === "pro")
        ?.catalogVersion.includedMembers,
    ).toBeNull();
  });

  test("the wrapper returns only versions whose inserts changed state", async () => {
    const database = db();
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom: AT,
      priceCents: 0,
      includedCreditMicros: 100_000_000,
      ...V1_TERMS,
    });
    insertSnapshot(database, {
      planId: "pro",
      effectiveFrom: AT,
      priceCents: 2_000,
      includedCreditMicros: 1_000_000_000,
      ...V1_TERMS,
    });
    insertProfile(database, {
      id: "quota-test-v2",
      effectiveFrom: JANUARY,
      ...V2_TERMS,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });

    let raced = false;
    const racing: D1Like = {
      prepare: (query) => database.prepare(query),
      batch: async (statements) => {
        if (!raced) {
          raced = true;
          // A concurrent twin lands the identical Pro row after planning.
          insertSnapshot(database, {
            planId: "pro",
            effectiveFrom: JANUARY,
            priceCents: 2_000,
            includedCreditMicros: 20_000_000,
            ...V2_TERMS,
          });
        }
        return database.batch(statements);
      },
    };

    const outcome = await materializeCatalogForActiveQuota(
      racing,
      new Date(Date.parse(JANUARY) + 30_000),
    );

    expect(raced).toBe(true);
    expect(outcome).toEqual({
      profileId: "quota-test-v2",
      versions: [{ planId: "free", catalogVersionId: `free:${JANUARY}`, effectiveFrom: JANUARY }],
    });
    expect(catalogRows(database).map((row) => row.id)).toEqual([
      `free:${AT}`,
      `free:${JANUARY}`,
      `pro:${AT}`,
      `pro:${JANUARY}`,
    ]);
  });
});

describe("scheduled materialization side effects", () => {
  test("a tick before a grant lets the grant reuse the tick row while history replays untouched", async () => {
    const database = db();
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom: AT,
      priceCents: 0,
      includedCreditMicros: 100_000_000,
      ...V1_TERMS,
    });
    insertProfile(database, {
      id: "quota-test-v2",
      effectiveFrom: JANUARY,
      ...V2_TERMS,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });

    const ticked = await materializeCatalogForActiveQuota(
      database,
      new Date(Date.parse(JANUARY) + 30_000),
    );
    expect(ticked.versions).toEqual([
      { planId: "free", catalogVersionId: `free:${JANUARY}`, effectiveFrom: JANUARY },
    ]);

    const grantAt = new Date(Date.parse(JANUARY) + 40_000);
    const plannedGrant = await planFreeMonthlyGrant(database, "default", grantAt);
    expect(plannedGrant).toEqual({
      lotId: "free:default:2027-01",
      month: "2027-01",
      expiresAt: "2027-02-01T00:00:00.000Z",
      snapshotId: `free:${JANUARY}`,
      amountMicros: 2_000_000,
    });
    const lot = await ensureFreeCreditGrant(database, "default", grantAt);
    expect(lot.catalogVersionId).toBe(`free:${JANUARY}`);
    expect(lot.grantedMicros).toBe(2_000_000);

    // A delayed resolution of the old month still replays the old frozen row.
    const historical = await ensureBillingCatalogSnapshot(
      database,
      "free",
      AT,
      new Date(Date.parse(JANUARY) + 50_000),
    );
    expect(historical.id).toBe(`free:${AT}`);
    expect(historical.rpPerCredit).toBe(20);
    expect(historical.includedCreditMicros).toBe(100_000_000);
    expect(catalogRows(database)).toHaveLength(2);
  });

  test("materialization leaves billing_catalog_sync untouched", async () => {
    const database = db();
    const applied = await applyBillingCatalogSnapshot(
      database,
      syncSnapshot([
        planInput({ planId: "free", priceCents: 0 }),
        planInput({ planId: "pro", priceCents: 2_000 }),
      ]),
      SYNC_NOW,
    );
    expect(applied).toMatchObject({ kind: "applied", applied: 2 });
    const syncBefore = database.raw
      .query("SELECT id, generated_at, payload_digest, received_at FROM billing_catalog_sync")
      .all();
    expect(syncBefore).toHaveLength(1);

    insertProfile(database, {
      id: "quota-test-v2",
      effectiveFrom: JANUARY,
      ...V2_TERMS,
      ceilings: { free: 2_000, pro: 20_000, unlimited: null },
    });
    const guarded = materializerDb(database);
    const planned = await planCatalogMaterializationForQuota(
      guarded,
      V2_QUOTA,
      new Date(Date.parse(JANUARY) + 30_000),
      "profile-boundary",
    );
    expect(planned.versions.map((version) => version.planId)).toEqual(["free", "pro"]);
    const materialized = await materializeCatalogForActiveQuota(
      database,
      new Date(Date.parse(JANUARY) + 30_000),
    );
    expect(materialized.versions.map((version) => version.planId)).toEqual(["free", "pro"]);

    expect(
      database.raw
        .query("SELECT id, generated_at, payload_digest, received_at FROM billing_catalog_sync")
        .all(),
    ).toEqual(syncBefore);
  });
});

describe("listCoveringCatalogVersions", () => {
  test("maps covering catalog rows at an instant, including null-price rows", async () => {
    const database = db();
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom: AT,
      priceCents: 0,
      includedCreditMicros: 100_000_000,
      ...V1_TERMS,
    });
    insertSnapshot(database, {
      planId: "pro",
      effectiveFrom: AT,
      priceCents: null,
      includedCreditMicros: 1_000_000_000,
      ...V1_TERMS,
    });
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom: JANUARY,
      priceCents: 0,
      includedCreditMicros: 2_000_000,
      ...V2_TERMS,
    });

    expect(await listCoveringCatalogVersions(database, AT)).toEqual([
      {
        planId: "free",
        catalogVersionId: `free:${AT}`,
        effectiveFrom: AT,
        priceCents: 0,
        includedCreditMicros: 100_000_000,
        creditsUnlimited: false,
        rpPerCredit: 20,
        byokRateBps: 500,
      },
      {
        planId: "pro",
        catalogVersionId: `pro:${AT}`,
        effectiveFrom: AT,
        priceCents: null,
        includedCreditMicros: 1_000_000_000,
        creditsUnlimited: false,
        rpPerCredit: 20,
        byokRateBps: 500,
      },
    ]);
    expect(await listCoveringCatalogVersions(database, JANUARY)).toEqual([
      {
        planId: "free",
        catalogVersionId: `free:${JANUARY}`,
        effectiveFrom: JANUARY,
        priceCents: 0,
        includedCreditMicros: 2_000_000,
        creditsUnlimited: false,
        rpPerCredit: 1_000,
        byokRateBps: 300,
      },
      {
        planId: "pro",
        catalogVersionId: `pro:${AT}`,
        effectiveFrom: AT,
        priceCents: null,
        includedCreditMicros: 1_000_000_000,
        creditsUnlimited: false,
        rpPerCredit: 20,
        byokRateBps: 500,
      },
    ]);
  });

  test("refuses an instant that is not RFC3339", async () => {
    const database = db();
    await expect(listCoveringCatalogVersions(database, "2026-12-05")).rejects.toThrow(/RFC3339/);
  });
});
