import {
  listCoveringCatalogVersions,
  planBillingCatalogSnapshot,
} from "../store/billing-catalog";
import { resolveEffectiveCreditPosition } from "../store/billing-credits";
import { quotaMonth, resolveWorkspaceMonthlyQuota, type QuotaProfile } from "../store/quota-store";
import {
  buildReviewEstimates,
  type CatalogTerms,
  type ReviewEstimates,
} from "../store/review-credits";
import { readMonthlyRp } from "../store/usage-store";
import type { DeploymentMode } from "../worker/env";
import { UNLIMITED_PLAN_ID } from "./entitlement";
import { SecretboxKeyError } from "./secretbox";
import type { DashboardD1 } from "./users";

function logSettingsFailure(stage: string, appId: string, err: unknown): void {
  console.warn(
    JSON.stringify({
      event: "dashboard_settings",
      stage,
      app_id: appId,
      error_type: err instanceof Error ? err.name : String(err),
      key_error: err instanceof SecretboxKeyError,
    }),
  );
}

/** What the workspace card's credit block renders, all of it integer RP. */
export type WorkspaceQuota = {
  usedRp: number;
  limitRp: number | null;
  sharedRp: number;
  byokRp: number;
  rpPerCredit: number;
  profileVersion: number;
  profileFrom: string;
  resetOn: string;
};

export async function readWorkspaceQuota(
  db: DashboardD1,
  workspaceId: string,
  planId: string,
  now: Date,
): Promise<WorkspaceQuota> {
  const month = quotaMonth(now);
  const [{ profile, monthlyRp }, rows] = await Promise.all([
    resolveWorkspaceMonthlyQuota(db, workspaceId, planId, now),
    readMonthlyRp(db, workspaceId, month.startIso, month.endIso),
  ]);
  const usage = rows[0];
  return {
    usedRp: usage?.total ?? 0,
    limitRp: monthlyRp,
    sharedRp: usage?.sharedRp ?? 0,
    byokRp: usage?.byokRp ?? 0,
    rpPerCredit: profile.rpPerCredit,
    profileVersion: profile.version,
    profileFrom: profile.effectiveFrom.slice(0, 10),
    resetOn: month.endIso.slice(0, 10),
  };
}

const SHARED_BOT_MULTIPLIER_SQL = `
  SELECT CASE WHEN r.workspace_id = ?1 THEN 1 ELSE r.multiplier END AS multiplier
    FROM review_bots r
    JOIN workspaces w ON w.id = r.workspace_id AND w.deleted_at IS NULL
   WHERE r.scope = 'shared' AND r.deleted_at IS NULL AND r.archived_at IS NULL
   ORDER BY (r.workspace_id = ?1) ASC, r.shared_at ASC, r.id ASC
   LIMIT 1`;

/** The designated shared bot's consumer multiplier; 1 when none is designated. */
async function readSharedBotMultiplier(db: DashboardD1, workspaceId: string): Promise<number> {
  const row = await db
    .prepare(SHARED_BOT_MULTIPLIER_SQL)
    .bind(workspaceId)
    .first<{ multiplier: number }>();
  return row?.multiplier ?? 1;
}

/** Every live input `buildReviewEstimates` needs for one workspace. */
export type ReviewEstimateBasis = {
  planId: string;
  profile: Pick<QuotaProfile, "base">;
  terms: CatalogTerms;
  multiplier: number;
  spendableMicros: number | null;
  includedCreditMicros: number | null;
};

/**
 * Read the live basis for a SaaS commercial plan: the judging quota profile's
 * level weights, the covering catalog snapshot's conversion/BYOK terms, the
 * designated shared bot's multiplier, and the zero-write spendable Credit
 * position. Unlimited and self-hosted have no estimate; a SaaS plan with no
 * covering snapshot uses its read-only planned version. The read is fail-soft:
 * when quota/catalog derivation cannot price the plan, the projection is omitted.
 */
export async function readReviewEstimateBasis(
  db: DashboardD1,
  workspaceId: string,
  planId: string,
  mode: DeploymentMode,
  now: Date,
): Promise<ReviewEstimateBasis | null> {
  if (mode !== "saas" || planId === UNLIMITED_PLAN_ID) return null;
  try {
    const at = now.toISOString();
    const covering =
      (await listCoveringCatalogVersions(db, at)).find((version) => version.planId === planId) ??
      (await planBillingCatalogSnapshot(db, planId, at, now)).version;
    const [quota, position, multiplier] = await Promise.all([
      resolveWorkspaceMonthlyQuota(db, workspaceId, planId, now),
      resolveEffectiveCreditPosition(db, workspaceId, planId, now),
      readSharedBotMultiplier(db, workspaceId),
    ]);
    return {
      planId,
      profile: quota.profile,
      terms: { rpPerCredit: covering.rpPerCredit, byokRateBps: covering.byokRateBps },
      multiplier,
      spendableMicros: position.balanceMicros - position.reservedMicros,
      includedCreditMicros: covering.includedCreditMicros,
    };
  } catch (err) {
    logSettingsFailure("api_review_estimates", workspaceId, err);
    return null;
  }
}

/** The tenant-facing projection for a basis; null when the plan has none. */
export function reviewEstimatesFor(basis: ReviewEstimateBasis | null): ReviewEstimates | null {
  return basis === null ? null : buildReviewEstimates(basis);
}

/** The spendable Credit budget in micros behind a basis; null when the plan has none or the budget is unsafe. */
export function spendableCreditMicrosFor(basis: ReviewEstimateBasis | null): number | null {
  if (basis === null) return null;
  const budget = basis.spendableMicros ?? basis.includedCreditMicros ?? 0;
  return Number.isSafeInteger(budget) ? Math.max(0, budget) : null;
}

/** One bot row's Standard review price under its own source and effective multiplier. */
export function botStandardCostMicros(
  basis: ReviewEstimateBasis | null,
  source: "shared" | "byok",
  multiplier: number,
): number | null {
  if (basis === null) return null;
  const estimates = buildReviewEstimates({ ...basis, multiplier });
  return estimates === null ? null : estimates[source].standard.costMicros;
}
