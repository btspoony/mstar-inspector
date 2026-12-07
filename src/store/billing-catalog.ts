/**
 * Immutable commercial catalog snapshots.
 *
 * One row is the frozen terms of one plan at one instant: the price, the seat
 * and App capabilities, the included Credits and the two conversion rates. The
 * sources are the ones already authoritative — `plans` for the catalogue
 * columns and the quota profile in force for the conversion and BYOK rate — so
 * this module adds no second mutable price source and copies no live operator
 * setting (a Pro App cap read from settings would turn a snapshot into a
 * pointer at a mutable value).
 *
 * `effective_from` is the instant a subscription period resolves its snapshot
 * at, so a snapshot is addressed by `(plan, instant)` and reused while the
 * terms are unchanged. A term change freezes a new row; the historical rows are
 * guarded by the schema's `UPDATE`/`DELETE` triggers and are never rewritten.
 */
import type { BillingCatalogVersion } from "../contracts/billing";
import { CREDIT_MICROS_PER_CREDIT } from "../contracts/billing";
import { normalizeRfc3339 } from "../contracts/rfc3339";
import { planMonthlyRp, resolveQuotaProfile } from "./quota-store";
import type { D1Like } from "./types";

type PlanRow = {
  id: string;
  monthly_price_cents: number | null;
  included_members: number | null;
  apps_per_workspace: number | null;
};

type CatalogRow = {
  id: string;
  plan_id: string;
  effective_from: string;
  price_cents: number | null;
  included_members: number;
  apps_per_workspace: number | null;
  included_credit_micros: number | null;
  credits_unlimited: number;
  rp_per_credit: number;
  byok_rate_bps: number;
  created_at: string;
};

const CATALOG_COLUMNS = `id, plan_id, effective_from, price_cents, included_members,
  apps_per_workspace, included_credit_micros, credits_unlimited, rp_per_credit,
  byok_rate_bps, created_at`;

/** The terms a snapshot freezes, in the columns' own shapes. */
type CatalogTerms = {
  priceCents: number | null;
  includedMembers: number;
  appsPerWorkspace: number | null;
  includedCreditMicros: number | null;
  creditsUnlimited: boolean;
  rpPerCredit: number;
  byokRateBps: number;
};

function catalogVersion(row: CatalogRow): BillingCatalogVersion {
  return {
    id: row.id,
    planId: row.plan_id,
    effectiveFrom: row.effective_from,
    priceCents: row.price_cents,
    includedMembers: row.included_members,
    appsPerWorkspace: row.apps_per_workspace,
    includedCreditMicros: row.included_credit_micros,
    creditsUnlimited: row.credits_unlimited !== 0,
    rpPerCredit: row.rp_per_credit,
    byokRateBps: row.byok_rate_bps,
    createdAt: row.created_at,
  };
}

/**
 * The included allowance in micro-Credits: `monthlyRp × 1_000_000 ÷
 * rp_per_credit`, rounded half up like every other Credit amount. BigInt keeps
 * the product exact, and a result the column cannot hold (`> 0`) is refused
 * instead of being written as a zero allowance.
 */
function includedCreditMicros(
  planId: string,
  monthlyRp: number | null,
  rpPerCredit: number,
): number | null {
  if (monthlyRp === null) return null;
  const scaled = BigInt(monthlyRp) * BigInt(CREDIT_MICROS_PER_CREDIT);
  const micros = (scaled * 2n + BigInt(rpPerCredit)) / (2n * BigInt(rpPerCredit));
  const value = Number(micros);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      `billing catalog cannot express plan '${planId}': ${monthlyRp} RP at ${rpPerCredit} RP per Credit is not a positive whole number of micro-Credits`,
    );
  }
  return value;
}

/**
 * The terms in force for `planId` at `instant`. A NULL ceiling is the explicit
 * legacy non-commercial state (`credits_unlimited`), never a zero allowance; an
 * absent ceiling row and a plan with no seat cap are configuration defects, so
 * both refuse here rather than freeze a row nothing can interpret.
 */
async function deriveTerms(db: D1Like, planId: string, instant: string): Promise<CatalogTerms> {
  const plan = await db
    .prepare(
      `SELECT id, monthly_price_cents, included_members, apps_per_workspace
         FROM plans WHERE id = ?1`,
    )
    .bind(planId)
    .first<PlanRow>();
  if (plan === null) {
    throw new Error(`billing catalog has no plan '${planId}'`);
  }
  if (plan.included_members === null) {
    throw new Error(
      `billing catalog cannot snapshot plan '${planId}': plans.included_members is NULL, and a non-commercial tier publishes no sold seat cap`,
    );
  }

  const profile = await resolveQuotaProfile(db, instant);
  const ceilingRows = await db
    .prepare(`SELECT plan_id, monthly_rp FROM quota_profile_plans WHERE profile_id = ?1`)
    .bind(profile.id)
    .all<{ plan_id: string; monthly_rp: number | null }>();
  const ceilings: Record<string, number | null> = {};
  for (const row of ceilingRows.results) ceilings[row.plan_id] = row.monthly_rp;
  const monthlyRp = planMonthlyRp(profile.id, ceilings, planId);

  return {
    priceCents: plan.monthly_price_cents,
    includedMembers: plan.included_members,
    appsPerWorkspace: plan.apps_per_workspace,
    includedCreditMicros: includedCreditMicros(planId, monthlyRp, profile.rpPerCredit),
    creditsUnlimited: monthlyRp === null,
    rpPerCredit: profile.rpPerCredit,
    byokRateBps: profile.byokRateBps,
  };
}

function sameTerms(row: CatalogRow, terms: CatalogTerms): boolean {
  return (
    row.price_cents === terms.priceCents &&
    row.included_members === terms.includedMembers &&
    row.apps_per_workspace === terms.appsPerWorkspace &&
    row.included_credit_micros === terms.includedCreditMicros &&
    (row.credits_unlimited !== 0) === terms.creditsUnlimited &&
    row.rp_per_credit === terms.rpPerCredit &&
    row.byok_rate_bps === terms.byokRateBps
  );
}

/**
 * The immutable snapshot for `planId` at `at`, creating it when no covering row
 * carries these terms. Identical terms reuse the newest snapshot at or before
 * `at` — a snapshot pinned in the future does not cover an earlier period — and
 * a term change appends a new row at `at`. `now` is the write instant recorded
 * as `created_at`; callers pass it only to make a rebuild reproducible.
 *
 * The insert is `DO NOTHING` on `(plan_id, effective_from)` because two
 * workspaces can pin the same plan at the same instant concurrently; the read
 * after it returns whichever row the first writer froze.
 */
export async function ensureBillingCatalogSnapshot(
  db: D1Like,
  planId: string,
  at: string,
  now: Date = new Date(),
): Promise<BillingCatalogVersion> {
  const instant = normalizeRfc3339(at);
  if (instant === undefined) {
    throw new Error(`billing catalog needs an RFC3339 instant, got '${at}'`);
  }
  const terms = await deriveTerms(db, planId, instant);

  const covering = await db
    .prepare(
      `SELECT ${CATALOG_COLUMNS} FROM billing_catalog_versions
        WHERE plan_id = ?1 AND effective_from <= ?2
        ORDER BY effective_from DESC LIMIT 1`,
    )
    .bind(planId, instant)
    .first<CatalogRow>();
  if (covering !== null && sameTerms(covering, terms)) return catalogVersion(covering);

  await db
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members,
         apps_per_workspace, included_credit_micros, credits_unlimited,
         rp_per_credit, byok_rate_bps, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT (plan_id, effective_from) DO NOTHING`,
    )
    .bind(
      `${planId}:${instant}`,
      planId,
      instant,
      terms.priceCents,
      terms.includedMembers,
      terms.appsPerWorkspace,
      terms.includedCreditMicros,
      terms.creditsUnlimited ? 1 : 0,
      terms.rpPerCredit,
      terms.byokRateBps,
      now.toISOString(),
    )
    .run();

  const frozen = await db
    .prepare(
      `SELECT ${CATALOG_COLUMNS} FROM billing_catalog_versions
        WHERE plan_id = ?1 AND effective_from = ?2`,
    )
    .bind(planId, instant)
    .first<CatalogRow>();
  if (frozen === null) {
    throw new Error(`billing catalog snapshot for '${planId}' at ${instant} was not stored`);
  }
  return catalogVersion(frozen);
}
