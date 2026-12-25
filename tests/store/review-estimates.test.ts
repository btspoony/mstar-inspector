import { describe, expect, test } from "bun:test";
import { ensureBillingCatalogSnapshot } from "../../src/store/billing-catalog";
import { buildReviewEstimates } from "../../src/store/review-credits";
import {
  botStandardCostMicros,
  readReviewEstimateBasis,
  spendableCreditMicrosFor,
  type ReviewEstimateBasis,
} from "../../src/dashboard/quota-faces";
import { createMigratedTestD1, seedBot, type TestD1 } from "./helpers";

// Staging-shaped live terms: 1 Credit = 100 RP, BYOK 8%, base 50 / 100 / 400.
const PROFILE = { quick: 50, default: 100, deep: 400 } as const;
const TERMS = { rpPerCredit: 100, byokRateBps: 800 };

const FORBIDDEN_KEY = /rp|rp_per_credit|base_/i;

function keys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) keys(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      out.push(key);
      keys(child, out);
    }
  }
  return out;
}

function estimates(input: {
  planId?: string;
  base?: { quick: number; default: number; deep: number };
  terms?: { rpPerCredit: number; byokRateBps: number };
  multiplier?: number;
  spendableMicros?: number | null;
  includedCreditMicros?: number | null;
}) {
  return buildReviewEstimates({
    planId: input.planId ?? "free",
    profile: { base: input.base ?? { ...PROFILE } },
    terms: input.terms ?? { ...TERMS },
    multiplier: input.multiplier ?? 1,
    spendableMicros: input.spendableMicros === undefined ? 10_000_000 : input.spendableMicros,
    includedCreditMicros: input.includedCreditMicros === undefined ? 10_000_000 : input.includedCreditMicros,
  });
}

describe("buildReviewEstimates — deterministic Credit projection", () => {
  test("Free: 10 Credits price at 0.5 / 1 / 4 and 0.04 / 0.08 / 0.32 Credits per review", () => {
    expect(estimates({ planId: "free" })).toEqual({
      byokRateBps: 800,
      shared: {
        quick: { costMicros: 500_000, reviews: 20 },
        standard: { costMicros: 1_000_000, reviews: 10 },
        deep: { costMicros: 4_000_000, reviews: 2 },
      },
      byok: {
        quick: { costMicros: 40_000, reviews: 250 },
        standard: { costMicros: 80_000, reviews: 125 },
        deep: { costMicros: 320_000, reviews: 31 },
      },
    });
  });

  test("Pro: 100 Credits yield 100 shared Standard reviews and 1,250 BYOK Standard reviews", () => {
    const result = estimates({ planId: "pro", spendableMicros: 100_000_000, includedCreditMicros: 100_000_000 });
    expect(result).not.toBeNull();
    expect(result!.shared.standard).toEqual({ costMicros: 1_000_000, reviews: 100 });
    expect(result!.byok.standard).toEqual({ costMicros: 80_000, reviews: 1_250 });
    expect(result!.shared.quick.reviews).toBe(200);
    expect(result!.shared.deep.reviews).toBe(25);
  });

  test("live profile, conversion rate and multiplier changes move the numbers", () => {
    const base = estimates({})!;
    const heavierProfile = estimates({ base: { quick: 100, default: 200, deep: 800 } })!;
    expect(heavierProfile.shared.standard.costMicros).toBe(2_000_000);
    expect(heavierProfile.shared.standard.reviews).toBe(5);

    const richerByok = estimates({ terms: { rpPerCredit: 100, byokRateBps: 1_500 } })!;
    expect(richerByok.byokRateBps).toBe(1_500);
    expect(richerByok.byok.standard).toEqual({ costMicros: 150_000, reviews: 66 });

    const repricedCredit = estimates({ terms: { rpPerCredit: 200, byokRateBps: 800 } })!;
    expect(repricedCredit.shared.standard).toEqual({ costMicros: 500_000, reviews: 20 });
    expect(repricedCredit.byok.standard).toEqual({ costMicros: 40_000, reviews: 250 });

    const doubled = estimates({ multiplier: 2 })!;
    expect(doubled.shared.standard).toEqual({ costMicros: 2_000_000, reviews: 5 });
    expect(doubled.byok.standard).toEqual(base.byok.standard);
    expect(doubled.shared.deep).toEqual({ costMicros: 8_000_000, reviews: 1 });
  });

  test("Top-Up spendableMicros stacks onto the allowance; null spendable falls back to the included allowance", () => {
    expect(estimates({ spendableMicros: 15_000_000, includedCreditMicros: 10_000_000 })!.shared.standard.reviews).toBe(15);
    expect(estimates({ spendableMicros: 15_000_000, includedCreditMicros: 10_000_000 })!.byok.standard.reviews).toBe(187);
    expect(estimates({ spendableMicros: null, includedCreditMicros: 10_000_000 })!.shared.standard.reviews).toBe(10);
    expect(estimates({ spendableMicros: null, includedCreditMicros: 10_000_000 })!.byok.standard.reviews).toBe(125);
  });

  test("Unlimited and self-hosted return null; zero-rate BYOK still prices with zero reviews", () => {
    expect(estimates({ planId: "unlimited" })).toBeNull();
    const zeroRate = estimates({ terms: { rpPerCredit: 100, byokRateBps: 0 } })!;
    expect(zeroRate.byokRateBps).toBe(0);
    expect(zeroRate.byok.standard).toEqual({ costMicros: 0, reviews: 0 });
  });

  test("the projection carries no internal RP-shaped keys", () => {
    const result = estimates({ planId: "pro", spendableMicros: 100_000_000, includedCreditMicros: 100_000_000 });
    expect(result).not.toBeNull();
    for (const key of keys(result)) expect(key).not.toMatch(FORBIDDEN_KEY);
  });
});

function seedLiveProfile(db: TestD1, at: Date): void {
  const effective = new Date(at.getTime() - 60_000).toISOString();
  const row = db.raw.query("SELECT MAX(version) AS v FROM quota_profiles").get() as { v: number };
  const version = row.v + 1;
  db.raw
    .prepare(
      `INSERT INTO quota_profiles
         (id, version, effective_from, base_quick, base_standard, base_deep,
          rp_per_credit, byok_rate_bps, notes, created_at, created_by)
       VALUES ('quota-staging', ?, ?, 50, 100, 400, 100, 800, 'fixture', ?, 'fixture')`,
    )
    .run(version, effective, effective);
  db.raw
    .prepare(
      `INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp)
       VALUES ('quota-staging', 'free', 1000), ('quota-staging', 'pro', 10000), ('quota-staging', 'unlimited', NULL)`,
    )
    .run();
}

describe("readReviewEstimateBasis — live quota, covering catalog, bot multiplier and spendable Credits", () => {
  test("reads the covering snapshot terms, live profile base, shared bot multiplier and spendable position", async () => {
    const now = new Date();
    const db = createMigratedTestD1();
    db.raw.run(
      `INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-est', 'ws-est', 'Est', datetime('now'))`,
    );
    db.raw.run(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
       VALUES ('ws-est', 'pro', 'active', datetime('now'), datetime('now'), '2099-01-01T00:00:00.000Z')`,
    );
    seedLiveProfile(db, now);
    seedBot(db, "bot-shared-2x", 9701, { workspaceId: "default" });
    db.raw.run("UPDATE review_bots SET scope = 'shared', shared_at = datetime('now'), multiplier = 2 WHERE id = 'bot-shared-2x'");
    db.raw
      .prepare(
        `INSERT INTO billing_credit_lots
           (id, workspace_id, source, granted_micros, remaining_micros, expires_at, sequence, catalog_version_id, source_ref, created_at)
         VALUES ('lot-pro', 'ws-est', 'subscription', 100000000, 100000000, NULL, 1, NULL, NULL, ?)`,
      )
      .run(new Date(now.getTime() - 1000).toISOString());
    await ensureBillingCatalogSnapshot(db, "pro", now.toISOString(), now);

    const basis = await readReviewEstimateBasis(db, "ws-est", "pro", "saas", now);
    expect(basis).not.toBeNull();
    expect(basis!.profile.base).toEqual({ quick: 50, default: 100, deep: 400 });
    expect(basis!.terms).toEqual({ rpPerCredit: 100, byokRateBps: 800 });
    expect(basis!.includedCreditMicros).toBe(100_000_000);
    expect(basis!.spendableMicros).toBe(100_000_000);
    expect(basis!.multiplier).toBe(2);

    const result = buildReviewEstimates({ ...basis!, multiplier: basis!.multiplier });
    expect(result!.shared.standard).toEqual({ costMicros: 2_000_000, reviews: 50 });
    expect(result!.byok.standard).toEqual({ costMicros: 80_000, reviews: 1_250 });
  });

  test("Unlimited and self-hosted bind no estimate basis", async () => {
    const db = createMigratedTestD1();
    const now = new Date();
    expect(await readReviewEstimateBasis(db, "default", "unlimited", "saas", now)).toBeNull();
    expect(await readReviewEstimateBasis(db, "default", "pro", "self-hosted", now)).toBeNull();
  });

  test("Free with no lot or snapshot derives the planned terms and pending grant without writing", async () => {
    const db = createMigratedTestD1();
    const now = new Date();
    db.raw.run(
      `INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-free', 'ws-free', 'Free', datetime('now'))`,
    );
    db.raw.run(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
       VALUES ('ws-free', 'free', 'active', datetime('now'), datetime('now'), '2099-01-01T00:00:00.000Z')`,
    );
    seedLiveProfile(db, now);
    const planBefore = db.raw.query("SELECT * FROM plans WHERE id = 'free'").get();

    const basis = await readReviewEstimateBasis(db, "ws-free", "free", "saas", now);
    expect(basis).not.toBeNull();
    expect(basis!.terms).toEqual({ rpPerCredit: 100, byokRateBps: 800 });
    expect(basis!.includedCreditMicros).toBe(10_000_000);
    expect(basis!.spendableMicros).toBe(10_000_000);
    const result = buildReviewEstimates({ ...basis!, multiplier: basis!.multiplier })!;
    expect(result.shared.standard).toEqual({ costMicros: 1_000_000, reviews: 10 });
    expect(result.byok.standard).toEqual({ costMicros: 80_000, reviews: 125 });
    expect(botStandardCostMicros(basis, "shared", basis!.multiplier)).toBe(1_000_000);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_catalog_versions").get()).toEqual({ n: 0 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_credit_lots").get()).toEqual({ n: 0 });
    expect(db.raw.query("SELECT * FROM plans WHERE id = 'free'").get()).toEqual(planBefore);
  });

  test("Pro with no lot or snapshot returns a non-null estimate with zero reviews and writes nothing", async () => {
    const db = createMigratedTestD1();
    const now = new Date();
    db.raw.run(
      `INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-pro', 'ws-pro', 'Pro', datetime('now'))`,
    );
    db.raw.run(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
       VALUES ('ws-pro', 'pro', 'active', datetime('now'), datetime('now'), '2099-01-01T00:00:00.000Z')`,
    );
    seedLiveProfile(db, now);
    const planBefore = db.raw.query("SELECT * FROM plans WHERE id = 'pro'").get();

    const basis = await readReviewEstimateBasis(db, "ws-pro", "pro", "saas", now);
    expect(basis).not.toBeNull();
    expect(basis!.includedCreditMicros).toBe(100_000_000);
    expect(basis!.spendableMicros).toBe(0);
    const result = buildReviewEstimates({ ...basis!, multiplier: basis!.multiplier })!;
    expect(result.shared.standard.reviews).toBe(0);
    expect(result.byok.standard.reviews).toBe(0);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_catalog_versions").get()).toEqual({ n: 0 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_credit_lots").get()).toEqual({ n: 0 });
    expect(db.raw.query("SELECT * FROM plans WHERE id = 'pro'").get()).toEqual(planBefore);
  });
});

describe("spendableCreditMicrosFor", () => {
  const basisWith = (
    spendableMicros: number,
    includedCreditMicros: number | null,
  ): ReviewEstimateBasis => ({
    planId: "free",
    profile: { base: { ...PROFILE } },
    terms: { ...TERMS },
    multiplier: 0.6,
    spendableMicros,
    includedCreditMicros,
  });

  test("returns spendable micros clamped at zero, falls back to includedCreditMicros, and returns null for null basis", () => {
    expect(spendableCreditMicrosFor(null)).toBeNull();
    expect(spendableCreditMicrosFor(basisWith(10_000_000, 10_000_000))).toBe(10_000_000);
    expect(spendableCreditMicrosFor(basisWith(15_000_000, 10_000_000))).toBe(15_000_000);
    expect(spendableCreditMicrosFor(basisWith(-500_000, 10_000_000))).toBe(0);
    expect(
      spendableCreditMicrosFor({
        ...basisWith(0, 10_000_000),
        spendableMicros: null as unknown as number,
      }),
    ).toBe(10_000_000);
    expect(
      spendableCreditMicrosFor({
        ...basisWith(0, null),
        spendableMicros: null as unknown as number,
      }),
    ).toBe(0);
  });
});
