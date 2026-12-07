/**
 * Review-execution Credit authorization: the pre-start reservation a SaaS
 * review must win before its sandbox is provisioned.
 *
 * The authorization is financial and fail-closed. Every term is read from
 * server-pinned state, never from a caller-supplied price: the RP→Credit
 * conversion and BYOK rate come from the FROZEN catalog snapshot in force for
 * the period (a later quota profile cannot move them), and the level weight
 * comes from the workspace-month quota profile, which `chargeUsage` then binds
 * for the RP fact. All of it is pinned on the hold.
 *
 * The reservation is ONE guarded INSERT in the same batch as the projection
 * refresh: it opens an `active` hold only while the entitlement, the reviewed
 * subscription period/catalog and the available balance (unexpired lots minus
 * active holds) still admit it, so two concurrent preflights cannot reserve the
 * same Credits twice and a refund or revocation between the reads and the write
 * refuses instead of charging the workspace's remaining lots.
 *
 * Self-hosted is decided before ANY billing read: the mode is the absence of
 * the commercial system, not a licence question. The operator-assigned
 * `unlimited` tier stays a non-commercial compatibility answer: no reservation,
 * no debit, and the RP fact is still recorded by the unchanged RP-only path.
 * Both non-commercial answers are decided BEFORE the executing bot's price
 * factor is required (the tier answers first; only a commercial plan needs a
 * price), and an existing reservation always replays its own pinned factor.
 */
import type { ReviewLevel } from "../../packages/shared/src/runtime";
import { CREDIT_MICROS_PER_CREDIT } from "../contracts/billing";
import {
  isByokRateBps,
  isStoredBotMultiplier,
  isStoredQuotaBase,
  isStoredRpPerCredit,
} from "../contracts/rp-limits";
import { FREE_PLAN_ID, resolveWorkspacePlan, UNLIMITED_PLAN_ID } from "../dashboard/entitlement";
import type { DeploymentMode } from "../worker/env";
import { ensureBillingCatalogSnapshot } from "./billing-catalog";
import { ensureFreeCreditGrant } from "./billing-credits";
import { billingProjectionStatement } from "./billing-projection";
import { quotaMonth, resolveWorkspaceQuotaProfile, rpFor, type QuotaProfile } from "./quota-store";
import type { D1Like, D1StatementLike } from "./types";
import type { AuthorizedCredit, ChargeRefusal, UsageSource } from "./usage-store";

/**
 * How long a pre-start reservation may sit unresolved before the sweep
 * surrenders it. A review that outlives it fails closed at its final charge —
 * the reservation is gone, so the debit has nothing to settle.
 */
const AUTHORIZATION_TTL_MS = 24 * 60 * 60 * 1000;

/** Why a preflight refused: the shared charge vocabulary, plus entitlement. */
export type CreditAuthorizationRefusal = ChargeRefusal | "not-entitled";

/** The preflight's answer. Only `authorized` may reach `chargeUsage`. */
export type CreditAuthorization =
  | { kind: "self-hosted" }
  /** The operator's non-commercial tier: RP only, no reservation, no debit. */
  | { kind: "unlimited" }
  | ({ kind: "authorized" } & AuthorizedCredit)
  | { kind: "refused"; refusal: CreditAuthorizationRefusal };

export type AuthorizeReviewExecutionInput = {
  mode: DeploymentMode;
  workspaceId: string;
  reviewId: string;
  /** The durable attempt identity: one reservation per execution. */
  executionToken: string;
  level: ReviewLevel;
  source: UsageSource;
  /**
   * The executing bot's price factor, or `null` when its row cannot be read.
   * Only a commercial execution needs it: the non-commercial answers are
   * decided without one, and an existing reservation replays its own pin.
   */
  multiplier: number | null;
  now?: Date;
};

type SubscriptionRow = {
  status: string;
  payment_status: string;
  grace_until: string | null;
  current_period_start: string | null;
  catalog_version_id: string | null;
  subscription_ref: string | null;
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
};

/** The frozen commercial terms a Credit price is converted with. */
type CatalogTerms = { rpPerCredit: number; byokRateBps: number };

/**
 * A past-due period keeps its access until the pinned grace deadline; anything
 * else with an `active` row is entitled. No grace deadline on a past-due row is
 * a configuration fault, and refusing is the only safe reading of it.
 */
function entitled(subscription: SubscriptionRow | null, at: string): boolean {
  if (subscription === null) return true;
  if (subscription.payment_status !== "past_due") return true;
  return subscription.grace_until !== null && subscription.grace_until > at;
}

function microsOf(value: bigint): number | null {
  return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

/** Round half up, once, at the final division. */
function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

/**
 * The pinned Credit price of one review in micro-Credits, or `null` when the
 * stored terms cannot price it (the caller refuses `price-out-of-domain`).
 *
 * Shared: `roundHalfUp(rp × 1e6 ÷ rpPerCredit)` where `rp` is the same
 * `ceil(base(level) × multiplier)` the RP ledger will record. Own-key:
 * `roundHalfUp(base(level) × 1e6 × byokRateBps ÷ (10_000 × rpPerCredit))` — the
 * owner multiplier stays 1, and a zero rate is a real free spend. The level
 * weight is the pinned quota profile's; the conversion and rate are the frozen
 * snapshot's.
 */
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

async function readActiveSubscription(db: D1Like, workspaceId: string): Promise<SubscriptionRow | null> {
  return db
    .prepare(
      `SELECT status, payment_status, grace_until, current_period_start,
              catalog_version_id, subscription_ref
         FROM workspace_subscriptions
        WHERE workspace_id = ?1 AND status = 'active'`,
    )
    .bind(workspaceId)
    .first<SubscriptionRow>();
}

/** The frozen conversion terms of one catalog snapshot, or `null` when absent. */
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
              subscription_ref, expires_at
         FROM billing_credit_holds WHERE execution_token = ?1`,
    )
    .bind(executionToken)
    .first<HoldRow>();
}

/** Everything the preflight pinned; a replay must reproduce all of it. */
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
};

/**
 * The one guarded write: open the reservation only while the same entitlement,
 * subscription period and catalog the price was read under still hold, and the
 * amount is inside the available balance.
 *
 * The balance is computed by the INSERT itself — unexpired lot remainder minus
 * the `active` holds — so two concurrent preflights are serialized by the
 * database, not by a read the other one cannot see. The period guard is what
 * keeps a refund or revocation that landed after the entitlement read from
 * being covered by the workspace's remaining (comp) lots. A replay of the same
 * execution token inserts nothing and keeps the reservation it already holds.
 */
function holdStatement(
  db: D1Like,
  pins: HoldPins & { at: string; expiresAt: string; amountMicros: number },
): D1StatementLike {
  return db
    .prepare(
      `INSERT INTO billing_credit_holds (
         execution_token, workspace_id, amount_micros, status, catalog_version_id,
         review_id, quota_profile_id, level, source, multiplier, period_start,
         subscription_ref, created_at, expires_at, resolved_at
       )
       SELECT ?1, ?2, ?3, 'active', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, NULL
        WHERE NOT EXISTS (SELECT 1 FROM billing_credit_holds h WHERE h.execution_token = ?1)
          AND ?3 <= (
            (SELECT COALESCE(SUM(l.remaining_micros), 0) FROM billing_credit_lots l
              WHERE l.workspace_id = ?2 AND l.remaining_micros > 0
                AND (l.expires_at IS NULL OR l.expires_at > ?12))
            - (SELECT COALESCE(SUM(h.amount_micros), 0) FROM billing_credit_holds h
                WHERE h.workspace_id = ?2 AND h.status = 'active'))
          AND NOT EXISTS (
            SELECT 1 FROM workspace_subscriptions s
             WHERE s.workspace_id = ?2 AND s.status = 'active'
               AND s.payment_status = 'past_due'
               AND (s.grace_until IS NULL OR s.grace_until <= ?12))
          AND (
            ?10 IS NULL
            OR EXISTS (
              SELECT 1 FROM workspace_subscriptions s
               WHERE s.workspace_id = ?2 AND s.status = 'active'
                 AND s.current_period_start = ?10
                 AND s.catalog_version_id = ?4
                 AND s.subscription_ref IS ?11))`,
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
    );
}

/**
 * Reserve this execution's Credit price, or refuse before the sandbox exists.
 *
 * Refusals: `not-entitled` (a past-due period past its grace deadline),
 * `billing-period-unconfigured` (a paid period that cannot pin its snapshot, or
 * one that was revoked before the hold landed), `price-out-of-domain` (stored
 * terms that price no representable amount), and `insufficient-credits` (the
 * guarded insert admitted nothing).
 *
 * A configuration fault that cannot even derive a snapshot throws instead of
 * being reported as a policy refusal; the caller maps it to a refused review.
 */
export async function authorizeReviewExecution(
  db: D1Like,
  input: AuthorizeReviewExecutionInput,
): Promise<CreditAuthorization> {
  // Self-hosted performs no billing read at all — not even the plan resolver.
  if (input.mode === "self-hosted") return { kind: "self-hosted" };

  const now = input.now ?? new Date();
  const at = now.toISOString();

  // An existing reservation is the answer, read BEFORE any plan, catalog or
  // profile resolution: a replay must not be re-priced with whatever the
  // commercial state resolves to now. It is checked for the identity it names
  // and for the entitlement still holding — never recomputed.
  const existing = await readHold(db, input.executionToken);
  if (existing !== null) return replayAuthorization(db, input, existing, at);

  const plan = await resolveWorkspacePlan(db, input.workspaceId, input.mode, { includeAppCaps: false });
  // The operator tier is non-commercial: it never reserves or debits Credits,
  // and it answers before any price factor is required, so an unreadable bot
  // row can never turn an operator-tier review into a refusal.
  if (plan.id === UNLIMITED_PLAN_ID) return { kind: "unlimited" };

  // A commercial execution must be priced: a missing or out-of-domain factor
  // refuses before any lot, hold or ledger row is written.
  const multiplier = input.multiplier;
  if (multiplier === null || !isStoredBotMultiplier(multiplier)) {
    return { kind: "refused", refusal: "price-out-of-domain" };
  }

  const subscription = await readActiveSubscription(db, input.workspaceId);
  if (!entitled(subscription, at)) return { kind: "refused", refusal: "not-entitled" };

  const paid = plan.id !== FREE_PLAN_ID;
  if (
    paid &&
    (subscription === null ||
      subscription.current_period_start === null ||
      subscription.catalog_version_id === null)
  ) {
    return { kind: "refused", refusal: "billing-period-unconfigured" };
  }

  // The frozen terms: the paid period's pinned snapshot, or the Free month's.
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
  };
  const expiresAt = new Date(now.getTime() + AUTHORIZATION_TTL_MS).toISOString();
  // The reservation and the read model commit together, so the displayed
  // reserved amount moves with the hold instead of waiting for another event.
  const [inserted] = await db.batch([
    holdStatement(db, { ...pins, amountMicros, at, expiresAt }),
    billingProjectionStatement(db, input.workspaceId, at),
  ]);
  const created = (inserted?.meta.changes ?? 0) > 0;

  const hold = await readHold(db, input.executionToken);
  if (hold === null) {
    // Name WHY the guarded insert admitted nothing: a revoked period is not a
    // balance problem, and the caller maps the two to different failures.
    const current = await readActiveSubscription(db, input.workspaceId);
    if (!entitled(current, at)) return { kind: "refused", refusal: "not-entitled" };
    if (
      paid &&
      (current === null ||
        current.current_period_start !== periodStart ||
        current.catalog_version_id !== catalogVersionId ||
        current.subscription_ref !== subscriptionRef)
    ) {
      return { kind: "refused", refusal: "billing-period-unconfigured" };
    }
    return { kind: "refused", refusal: "insufficient-credits" };
  }
  // A concurrent twin's row is the reservation that stands — guarded exactly
  // like a replay: the same workspace and review identity, and an entitlement
  // that still holds. A twin whose period was revoked while it inserted must
  // not be handed back as an authorization.
  const decision = await replayAuthorization(db, input, hold, at);
  // A hold THIS call opened and then refused is surrendered in the same
  // moment: a reservation may never occupy the workspace's Credits until the
  // sweep notices it. A losing twin is not ours to release.
  if (created && decision.kind === "refused") {
    await releaseCreditAuthorization(db, input.executionToken, now);
  }
  return decision;
}

/** The stored reservation's pins, checked against the identity the request names. */
function settledAuthorization(
  input: AuthorizeReviewExecutionInput,
  hold: HoldRow,
): CreditAuthorization {
  if (hold.workspace_id !== input.workspaceId) {
    throw new Error(
      `review credit authorization: execution '${input.executionToken}' already belongs to another workspace`,
    );
  }
  if (
    hold.review_id !== input.reviewId ||
    hold.level !== input.level ||
    hold.source !== input.source ||
    // A caller that could not read the current price factor names no different
    // identity: the reservation's own pin stands, exactly as for a price.
    (input.multiplier !== null && hold.multiplier !== input.multiplier)
  ) {
    throw new Error(
      `review credit authorization: execution '${input.executionToken}' replays with a different review identity`,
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
    // The reservation is authoritative: a replay returns the factor it pinned,
    // never one the caller happened to read now.
    multiplier: hold.multiplier,
    amountMicros: hold.amount_micros,
    catalogVersionId: hold.catalog_version_id,
    quotaProfileId: hold.quota_profile_id,
    periodStart: hold.period_start,
    subscriptionRef: hold.subscription_ref,
    expiresAt: hold.expires_at,
  };
}

/**
 * Whether the reservation's tier still holds, from ONE current read of the
 * workspace's active subscription: a past-due period past its grace refuses
 * (`not-entitled`), and a paid reservation whose period, catalog or
 * subscription is no longer active — a refund, an expiry, an override —
 * refuses even though the workspace's remaining lots would cover the amount.
 * A Free reservation only requires that no paid subscription took over.
 */
async function currentEntitlementRefusal(
  db: D1Like,
  workspaceId: string,
  hold: HoldRow,
  at: string,
): Promise<CreditAuthorizationRefusal | null> {
  const subscription = await readActiveSubscription(db, workspaceId);
  if (subscription !== null && !entitled(subscription, at)) return "not-entitled";
  if (hold.period_start === null) {
    return subscription === null ? null : "billing-period-unconfigured";
  }
  if (
    subscription === null ||
    subscription.current_period_start !== hold.period_start ||
    subscription.catalog_version_id !== hold.catalog_version_id ||
    subscription.subscription_ref !== hold.subscription_ref
  ) {
    return "billing-period-unconfigured";
  }
  return null;
}

/**
 * The replay path: the stored reservation is authoritative, so only its
 * immutable review identity and the CURRENT entitlement are re-checked — never
 * a freshly resolved price or a re-derived Free grant.
 */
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
