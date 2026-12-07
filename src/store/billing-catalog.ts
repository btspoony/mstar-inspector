/**
 * Immutable commercial catalog snapshots.
 *
 * One row is the frozen terms of one plan at one instant: the price, the seat,
 * App and shared-bot capabilities, the included Credits and the two conversion
 * rates. The sources are the ones already authoritative — `plans` for the
 * catalogue columns and the quota profile in force for the conversion and BYOK
 * rate — so this module adds no second mutable price source and copies no live
 * operator setting (a Pro App cap read from settings would turn a snapshot into
 * a pointer at a mutable value).
 *
 * `effective_from` is the instant a subscription period resolves its snapshot
 * at, so a snapshot is addressed by `(plan, instant)`. The two directions are
 * deliberately different:
 *
 * - A period that already started is HISTORY. The snapshot covering it is the
 *   answer and the mutable catalogue is not consulted at all, because a later
 *   price edit must not rewrite what a past period was sold under. When nothing
 *   covers it, the call fails closed instead of inventing a price from today's
 *   terms.
 * - A period starting now or later is CURRENT. Its terms are derived from the
 *   catalogue, reused when they equal the newest covering snapshot, and
 *   otherwise frozen as a new row at its start.
 *
 * Historical rows are guarded by the schema's `UPDATE`/`DELETE` triggers.
 */
import type { BillingCatalogVersion } from "../contracts/billing";
import { CREDIT_MICROS_PER_CREDIT } from "../contracts/billing";
import { normalizeRfc3339 } from "../contracts/rfc3339";
import { FREE_PLAN_ID } from "../dashboard/entitlement";
import { planMonthlyRp, resolveQuotaProfile } from "./quota-store";
import type { D1Like } from "./types";

type PlanRow = {
  id: string;
  monthly_price_cents: number | null;
  included_members: number | null;
  apps_per_workspace: number | null;
  shared_bot_allowed: number;
};

type CatalogRow = {
  id: string;
  plan_id: string;
  effective_from: string;
  price_cents: number | null;
  included_members: number;
  apps_per_workspace: number | null;
  shared_bot_allowed: number;
  included_credit_micros: number | null;
  credits_unlimited: number;
  rp_per_credit: number;
  byok_rate_bps: number;
  created_at: string;
};

const CATALOG_COLUMNS = `id, plan_id, effective_from, price_cents, included_members,
  apps_per_workspace, shared_bot_allowed, included_credit_micros, credits_unlimited,
  rp_per_credit, byok_rate_bps, created_at`;

/** The terms a snapshot freezes, in the columns' own shapes. */
type CatalogTerms = {
  priceCents: number | null;
  includedMembers: number;
  appsPerWorkspace: number | null;
  sharedBotAllowed: boolean;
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
    sharedBotAllowed: row.shared_bot_allowed !== 0,
    includedCreditMicros: row.included_credit_micros,
    creditsUnlimited: row.credits_unlimited !== 0,
    rpPerCredit: row.rp_per_credit,
    byokRateBps: row.byok_rate_bps,
    createdAt: row.created_at,
  };
}

/**
 * The App capability a snapshot freezes — the same resolution the entitlement
 * gate applies, minus the Pro live setting: `free` owns no App at any count
 * (`entitlement.ts#withAppCap`), every other plan keeps its catalogue column,
 * and NULL is genuinely uncapped. The Pro live setting is deliberately NOT
 * read: a snapshot that copied it would move whenever an operator changed the
 * setting, which is exactly what freezing forbids.
 */
function appCap(plan: PlanRow): number | null {
  if (plan.id === FREE_PLAN_ID) return 0;
  return plan.apps_per_workspace;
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
      `SELECT id, monthly_price_cents, included_members, apps_per_workspace, shared_bot_allowed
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
    appsPerWorkspace: appCap(plan),
    sharedBotAllowed: plan.shared_bot_allowed !== 0,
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
    (row.shared_bot_allowed !== 0) === terms.sharedBotAllowed &&
    row.included_credit_micros === terms.includedCreditMicros &&
    (row.credits_unlimited !== 0) === terms.creditsUnlimited &&
    row.rp_per_credit === terms.rpPerCredit &&
    row.byok_rate_bps === terms.byokRateBps
  );
}

/** The newest snapshot for `planId` at or before `instant`, or null. */
async function coveringSnapshot(
  db: D1Like,
  planId: string,
  instant: string,
): Promise<CatalogRow | null> {
  return db
    .prepare(
      `SELECT ${CATALOG_COLUMNS} FROM billing_catalog_versions
        WHERE plan_id = ?1 AND effective_from <= ?2
        ORDER BY effective_from DESC LIMIT 1`,
    )
    .bind(planId, instant)
    .first<CatalogRow>();
}

/**
 * The immutable snapshot for `planId` at `at`.
 *
 * A HISTORICAL instant (`at` before the write clock) never derives anything: the
 * covering snapshot is returned as-is, and its absence is refused — a past
 * period cannot be priced from today's mutable catalogue.
 *
 * A CURRENT or FUTURE instant derives the terms from `plans` and the quota
 * profile. Identical terms reuse the newest covering snapshot; a term change
 * appends a new row at `at`. The insert is `DO NOTHING` on
 * `(plan_id, effective_from)` because two callers can pin the same plan at the
 * same instant concurrently, and the read after it returns whichever row the
 * first writer froze.
 *
 * `now` is the write instant recorded as `created_at`, and it decides which
 * branch `at` falls in; callers pass it only to make a reproduction exact.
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
  const nowIso = now.toISOString();
  const covering = await coveringSnapshot(db, planId, instant);

  if (instant < nowIso) {
    if (covering === null) {
      throw new Error(
        `billing catalog has no snapshot covering plan '${planId}' at ${instant}; a historical period cannot be priced from current terms`,
      );
    }
    return catalogVersion(covering);
  }

  const terms = await deriveTerms(db, planId, instant);
  if (covering !== null && sameTerms(covering, terms)) return catalogVersion(covering);

  await db
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members,
         apps_per_workspace, shared_bot_allowed, included_credit_micros,
         credits_unlimited, rp_per_credit, byok_rate_bps, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
       ON CONFLICT (plan_id, effective_from) DO NOTHING`,
    )
    .bind(
      `${planId}:${instant}`,
      planId,
      instant,
      terms.priceCents,
      terms.includedMembers,
      terms.appsPerWorkspace,
      terms.sharedBotAllowed ? 1 : 0,
      terms.includedCreditMicros,
      terms.creditsUnlimited ? 1 : 0,
      terms.rpPerCredit,
      terms.byokRateBps,
      nowIso,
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
