// see docs/specs/architecture/billing-and-credits.md § Pricing, Credit authorization and settlement, Self-hosted and non-commercial operation
import type { ReviewLevel } from "../../packages/shared/src/runtime";
import { CREDIT_MICROS_PER_CREDIT } from "../contracts/billing";
import {
  isByokRateBps,
  isStoredBotMultiplier,
  isStoredQuotaBase,
  isStoredRpPerCredit,
} from "../contracts/rp-limits";
import { FREE_PLAN_ID, isFreeTierPlan, resolveWorkspacePlan, UNLIMITED_PLAN_ID } from "../dashboard/entitlement";
import type { DeploymentMode } from "../worker/env";
import { ensureBillingCatalogSnapshot } from "./billing-catalog";
import { creditEntitlementRefusal, creditEntitlementSql, readActiveSubscription } from "./billing-entitlement";
import { ensureFreeCreditGrant } from "./billing-credits";
import { billingProjectionStatement } from "./billing-projection";
import { quotaMonth, resolveWorkspaceQuotaProfile, rpFor, type QuotaProfile } from "./quota-store";
import type { D1Like, D1StatementLike } from "./types";
import type { AuthorizedCredit, ChargeRefusal, UsageSource } from "./usage-store";

const AUTHORIZATION_TTL_MS = 24 * 60 * 60 * 1000;

type CreditAuthorizationRefusal = ChargeRefusal | "not-entitled";

/** The preflight's answer. Only `authorized` may reach `chargeUsage`. */
export type CreditAuthorization =
  | { kind: "self-hosted" }
  | { kind: "unlimited" }
  | ({ kind: "authorized" } & AuthorizedCredit)
  | { kind: "refused"; refusal: CreditAuthorizationRefusal };

export type AuthorizeReviewExecutionInput = {
  mode: DeploymentMode;
  workspaceId: string;
  reviewId: string;
  executionToken: string;
  level: ReviewLevel;
  source: UsageSource;
  multiplier: number | null;
  botId?: string;
  segmentId?: string;
  now?: Date;
};

type HoldRow = {
  execution_token: string;
  workspace_id: string;
  amount_micros: number;
  status: string;
  catalog_version_id: string;
  review_id: string | null;
  quota_profile_id: string;
  level: string;
  source: string;
  multiplier: number;
  period_start: string | null;
  subscription_ref: string | null;
  expires_at: string;
  bot_id: string | null;
  segment_id: string | null;
};

export type CatalogTerms = { rpPerCredit: number; byokRateBps: number };

/** One depth's deterministic Credit price and how many fit the workspace's spendable balance. */
export type ReviewEstimateTier = { costMicros: number; reviews: number };

/** The tenant-facing Credit-only estimate, with no internal RP-shaped keys. */
export type ReviewEstimates = {
  byokRateBps: number;
  shared: Record<"quick" | "standard" | "deep", ReviewEstimateTier>;
  byok: Record<"quick" | "standard" | "deep", ReviewEstimateTier>;
};

export type BuildReviewEstimatesInput = {
  planId: string;
  profile: Pick<QuotaProfile, "base">;
  terms: CatalogTerms;
  multiplier: number;
  spendableMicros: number | null;
  includedCreditMicros: number | null;
};

function microsOf(value: bigint): number | null {
  return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

function creditPriceMicros(
  source: UsageSource,
  level: ReviewLevel,
  multiplier: number,
  profile: Pick<QuotaProfile, "base">,
  terms: CatalogTerms,
): number | null {
  if (!isStoredRpPerCredit(terms.rpPerCredit) || !isByokRateBps(terms.byokRateBps)) return null;
  const micros = BigInt(CREDIT_MICROS_PER_CREDIT);
  if (source === "shared") {
    const rp = rpFor(level, multiplier, profile);
    if (rp === null) return null;
    return microsOf(roundHalfUp(BigInt(rp) * micros, BigInt(terms.rpPerCredit)));
  }
  const base = profile.base[level];
  if (!isStoredQuotaBase(base)) return null;
  const numerator = BigInt(base) * micros * BigInt(terms.byokRateBps);
  return microsOf(roundHalfUp(numerator, 10_000n * BigInt(terms.rpPerCredit)));
}

const ESTIMATE_TIERS: readonly (readonly [ReviewLevel, "quick" | "standard" | "deep"])[] = [
  ["quick", "quick"],
  ["default", "standard"],
  ["deep", "deep"],
];

/**
 * The pure Credit estimate for one commercial plan: every price reuses the
 * pinned creditPriceMicros arithmetic, and the spendable budget is the live
 * balance less active holds (falling back to the plan allowance when no
 * position is supplied). Unlimited / self-hosted has no Credit estimate.
 */
export function buildReviewEstimates(input: BuildReviewEstimatesInput): ReviewEstimates | null {
  if (input.planId === UNLIMITED_PLAN_ID) return null;
  if (!isStoredBotMultiplier(input.multiplier)) return null;
  const budget = input.spendableMicros ?? input.includedCreditMicros ?? 0;
  if (!Number.isSafeInteger(budget)) return null;
  const spendable = Math.max(0, budget);
  const shared = {} as ReviewEstimates["shared"];
  const byok = {} as ReviewEstimates["byok"];
  for (const [level, key] of ESTIMATE_TIERS) {
    const sharedCost = creditPriceMicros("shared", level, input.multiplier, input.profile, input.terms);
    const byokCost = creditPriceMicros("byok", level, input.multiplier, input.profile, input.terms);
    if (sharedCost === null || byokCost === null) return null;
    shared[key] = {
      costMicros: sharedCost,
      reviews: sharedCost > 0 ? Math.floor(spendable / sharedCost) : 0,
    };
    byok[key] = {
      costMicros: byokCost,
      reviews: byokCost > 0 ? Math.floor(spendable / byokCost) : 0,
    };
  }
  return { byokRateBps: input.terms.byokRateBps, shared, byok };
}

async function readCatalogTerms(db: D1Like, catalogVersionId: string): Promise<CatalogTerms | null> {
  return db
    .prepare(`SELECT rp_per_credit AS rpPerCredit, byok_rate_bps AS byokRateBps
                FROM billing_catalog_versions WHERE id = ?1`)
    .bind(catalogVersionId)
    .first<CatalogTerms>();
}

async function readHold(db: D1Like, executionToken: string): Promise<HoldRow | null> {
  return db
    .prepare(
      `SELECT execution_token, workspace_id, amount_micros, status, catalog_version_id,
              review_id, quota_profile_id, level, source, multiplier, period_start,
              subscription_ref, expires_at, bot_id, segment_id
         FROM billing_credit_holds WHERE execution_token = ?1`,
    )
    .bind(executionToken)
    .first<HoldRow>();
}

type HoldPins = {
  executionToken: string;
  workspaceId: string;
  reviewId: string;
  level: ReviewLevel;
  source: UsageSource;
  multiplier: number;
  catalogVersionId: string;
  quotaProfileId: string;
  periodStart: string | null;
  subscriptionRef: string | null;
  botId?: string;
  segmentId?: string;
};

function holdStatement(
  db: D1Like,
  pins: HoldPins & { at: string; expiresAt: string; amountMicros: number },
): D1StatementLike {
  return db
    .prepare(
      `INSERT INTO billing_credit_holds (
         execution_token, workspace_id, amount_micros, status, catalog_version_id,
         review_id, quota_profile_id, level, source, multiplier, period_start,
         subscription_ref, created_at, expires_at, resolved_at, bot_id, segment_id
       )
       SELECT ?1, ?2, ?3, 'active', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, NULL, ?15, ?16
        WHERE NOT EXISTS (SELECT 1 FROM billing_credit_holds h WHERE h.execution_token = ?1)
          AND ?3 <= (
            (SELECT COALESCE(SUM(l.remaining_micros), 0) FROM billing_credit_lots l
              WHERE l.workspace_id = ?2 AND l.remaining_micros > 0
                AND (l.expires_at IS NULL OR l.expires_at > ?12))
            - (SELECT COALESCE(SUM(h.amount_micros), 0) FROM billing_credit_holds h
                WHERE h.workspace_id = ?2 AND h.status = 'active'))
          AND ${creditEntitlementSql({
            workspace: "?2",
            at: "?12",
            freePlan: "?14",
            periodStart: "?10",
            subscriptionRef: "?11",
            catalogVersionId: "?4",
          })}`,
    )
    .bind(
      pins.executionToken,
      pins.workspaceId,
      pins.amountMicros,
      pins.catalogVersionId,
      pins.reviewId,
      pins.quotaProfileId,
      pins.level,
      pins.source,
      pins.multiplier,
      pins.periodStart,
      pins.subscriptionRef,
      pins.at,
      pins.expiresAt,
      FREE_PLAN_ID,
      pins.botId ?? null,
      pins.segmentId ?? null,
    );
}

/**
 * Reserve this execution's Credit price, or refuse before the sandbox exists.
 *
 * Refusals: `not-entitled` (a past-due period past its grace deadline, or a
 * paid period whose recorded end has passed), `billing-period-unconfigured` (a
 * paid period that cannot pin its snapshot, or one that was revoked before the
 * hold landed), `price-out-of-domain` (stored terms that price no representable
 * amount), and `insufficient-credits` (the guarded insert admitted nothing).
 *
 * A configuration fault that cannot even derive a snapshot throws instead of
 * being reported as a policy refusal; the caller maps it to a refused review.
 */
export async function authorizeReviewExecution(
  db: D1Like,
  input: AuthorizeReviewExecutionInput,
): Promise<CreditAuthorization> {
  if (input.mode === "self-hosted") return { kind: "self-hosted" };

  const now = input.now ?? new Date();
  const at = now.toISOString();

  const existing = await readHold(db, input.executionToken);
  if (existing !== null) return replayAuthorization(db, input, existing, at);

  const plan = await resolveWorkspacePlan(db, input.workspaceId, input.mode, {
    includeAppCaps: false,
    now,
  });
  if (plan.id === UNLIMITED_PLAN_ID) return { kind: "unlimited" };

  const multiplier = input.multiplier;
  if (multiplier === null || !isStoredBotMultiplier(multiplier)) {
    return { kind: "refused", refusal: "price-out-of-domain" };
  }

  const subscription = await readActiveSubscription(db, input.workspaceId);
  const paid = subscription !== null && !isFreeTierPlan(subscription.plan_id);
  if (
    paid &&
    (subscription === null ||
      subscription.current_period_start === null ||
      subscription.catalog_version_id === null)
  ) {
    return { kind: "refused", refusal: "billing-period-unconfigured" };
  }

  let catalogVersionId: string;
  let periodStart: string | null = null;
  let subscriptionRef: string | null = null;
  if (paid) {
    catalogVersionId = subscription!.catalog_version_id!;
    periodStart = subscription!.current_period_start;
    subscriptionRef = subscription!.subscription_ref;
  } else {
    const lot = await ensureFreeCreditGrant(db, input.workspaceId, now);
    catalogVersionId =
      lot.catalogVersionId ?? (await ensureBillingCatalogSnapshot(db, FREE_PLAN_ID, at, now)).id;
  }
  const entitlementRefusal = creditEntitlementRefusal(
    subscription,
    { periodStart, subscriptionRef, catalogVersionId },
    at,
  );
  if (entitlementRefusal !== null) return { kind: "refused", refusal: entitlementRefusal };

  const terms = await readCatalogTerms(db, catalogVersionId);
  if (terms === null) return { kind: "refused", refusal: "billing-period-unconfigured" };

  const profile = await resolveWorkspaceQuotaProfile(db, input.workspaceId, quotaMonth(now).month, at);
  const amountMicros = creditPriceMicros(input.source, input.level, multiplier, profile, terms);
  if (amountMicros === null) return { kind: "refused", refusal: "price-out-of-domain" };

  const pins: HoldPins = {
    executionToken: input.executionToken,
    workspaceId: input.workspaceId,
    reviewId: input.reviewId,
    level: input.level,
    source: input.source,
    multiplier,
    catalogVersionId,
    quotaProfileId: profile.id,
    periodStart,
    subscriptionRef,
    ...(input.botId === undefined ? {} : { botId: input.botId }),
    ...(input.segmentId === undefined ? {} : { segmentId: input.segmentId }),
  };
  const expiresAt = new Date(now.getTime() + AUTHORIZATION_TTL_MS).toISOString();
  const [inserted] = await db.batch([
    holdStatement(db, { ...pins, amountMicros, at, expiresAt }),
    billingProjectionStatement(db, input.workspaceId, at),
  ]);
  const created = (inserted?.meta.changes ?? 0) > 0;

  const hold = await readHold(db, input.executionToken);
  if (hold === null) {
    const current = await readActiveSubscription(db, input.workspaceId);
    const refusal = creditEntitlementRefusal(
      current,
      { periodStart, subscriptionRef, catalogVersionId },
      at,
    );
    if (refusal !== null) return { kind: "refused", refusal };
    return { kind: "refused", refusal: "insufficient-credits" };
  }
  const decision = await replayAuthorization(db, input, hold, at);
  if (created && decision.kind === "refused") {
    await releaseCreditAuthorization(db, input.executionToken, now);
  }
  return decision;
}

function settledAuthorization(
  input: AuthorizeReviewExecutionInput,
  hold: HoldRow,
): CreditAuthorization {
  if (hold.workspace_id !== input.workspaceId) {
    throw new Error(
      `review credit authorization: execution '${input.executionToken}' already belongs to another workspace`,
    );
  }
  if (hold.review_id !== input.reviewId || hold.level !== input.level || hold.source !== input.source) {
    throw new Error(
      `review credit authorization: execution '${input.executionToken}' replays with a different review identity`,
    );
  }
  if (
    input.botId !== undefined &&
    input.botId !== "" &&
    hold.bot_id !== null &&
    hold.bot_id !== input.botId
  ) {
    throw new Error(
      `review credit authorization: execution '${input.executionToken}' replays with a different bot`,
    );
  }
  if (
    input.segmentId !== undefined &&
    input.segmentId !== "" &&
    hold.segment_id !== null &&
    hold.segment_id !== input.segmentId
  ) {
    throw new Error(
      `review credit authorization: execution '${input.executionToken}' replays with a different segment`,
    );
  }
  if (hold.status === "released") return { kind: "refused", refusal: "insufficient-credits" };
  return {
    kind: "authorized",
    executionToken: input.executionToken,
    workspaceId: input.workspaceId,
    reviewId: input.reviewId,
    level: input.level,
    source: input.source,
    multiplier: hold.multiplier,
    amountMicros: hold.amount_micros,
    catalogVersionId: hold.catalog_version_id,
    quotaProfileId: hold.quota_profile_id,
    periodStart: hold.period_start,
    subscriptionRef: hold.subscription_ref,
    expiresAt: hold.expires_at,
    botId: hold.bot_id ?? undefined,
    segmentId: hold.segment_id ?? undefined,
  };
}

async function currentEntitlementRefusal(
  db: D1Like,
  workspaceId: string,
  hold: HoldRow,
  at: string,
): Promise<CreditAuthorizationRefusal | null> {
  const subscription = await readActiveSubscription(db, workspaceId);
  return creditEntitlementRefusal(
    subscription,
    {
      periodStart: hold.period_start,
      subscriptionRef: hold.subscription_ref,
      catalogVersionId: hold.catalog_version_id,
    },
    at,
  );
}

async function replayAuthorization(
  db: D1Like,
  input: AuthorizeReviewExecutionInput,
  hold: HoldRow,
  at: string,
): Promise<CreditAuthorization> {
  const decision = settledAuthorization(input, hold);
  if (decision.kind !== "authorized") return decision;
  const refusal = await currentEntitlementRefusal(db, input.workspaceId, hold, at);
  if (refusal !== null) return { kind: "refused", refusal };
  return decision;
}

/**
 * Surrender a reservation that never reached its charge. Releasing is a status
 * flip (the reservation simply stops subtracting), so a second release is a
 * no-op and a consumed reservation is never touched. The projection is
 * refreshed in the same batch, so the displayed reserved amount follows.
 */
export async function releaseCreditAuthorization(
  db: D1Like,
  executionToken: string,
  now: Date = new Date(),
): Promise<void> {
  const at = now.toISOString();
  const hold = await db
    .prepare(
      `SELECT workspace_id AS workspaceId FROM billing_credit_holds
        WHERE execution_token = ?1 AND status = 'active'`,
    )
    .bind(executionToken)
    .first<{ workspaceId: string }>();
  if (hold === null) return;

  await db.batch([
    db
      .prepare(
        `UPDATE billing_credit_holds SET status = 'released', resolved_at = ?1
          WHERE execution_token = ?2 AND status = 'active'`,
      )
      .bind(at, executionToken),
    billingProjectionStatement(db, hold.workspaceId, at),
  ]);
}
