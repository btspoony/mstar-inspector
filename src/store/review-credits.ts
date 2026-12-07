/**
 * Review-execution Credit authorization: the pre-start reservation a SaaS
 * review must win before its sandbox is provisioned.
 *
 * The authorization is financial and fail-closed. Pricing is derived here from
 * pinned server state — the workspace-month quota profile (level weights, RP
 * per Credit, BYOK rate) and the subscription's frozen catalog snapshot — never
 * from a caller-supplied price or rate. The reservation is ONE guarded INSERT:
 * it pins the amount and opens an `active` hold only while the entitlement and
 * the available balance (unexpired lots minus active holds) admit it, so two
 * concurrent preflights cannot reserve the same Credits twice.
 *
 * Self-hosted is decided before ANY billing read: the mode is the absence of
 * the commercial system, not a licence question.
 *
 * The hold is settled by `chargeUsage` in the same D1 batch as the RP fact
 * (see `./usage-store`), and surrendered by {@link releaseCreditAuthorization}
 * when the execution never reaches its charge.
 */
import type { ReviewLevel } from "../../packages/shared/src/runtime";
import { CREDIT_MICROS_PER_CREDIT } from "../contracts/billing";
import {
  isByokRateBps,
  isStoredBotMultiplier,
  isStoredQuotaBase,
  isStoredRpPerCredit,
} from "../contracts/rp-limits";
import { FREE_PLAN_ID, resolveWorkspacePlan } from "../dashboard/entitlement";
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
  multiplier: number;
  now?: Date;
};

type SubscriptionRow = {
  status: string;
  payment_status: string;
  grace_until: string | null;
  current_period_start: string | null;
  catalog_version_id: string | null;
};

type HoldRow = {
  execution_token: string;
  workspace_id: string;
  amount_micros: number;
  status: string;
  catalog_version_id: string;
  expires_at: string;
};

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
 * owner multiplier stays 1, and a zero rate is a real free spend.
 */
function creditPriceMicros(
  input: Pick<AuthorizeReviewExecutionInput, "level" | "source" | "multiplier">,
  profile: Pick<QuotaProfile, "base" | "rpPerCredit" | "byokRateBps">,
): number | null {
  if (!isStoredRpPerCredit(profile.rpPerCredit)) return null;
  const micros = BigInt(CREDIT_MICROS_PER_CREDIT);
  if (input.source === "shared") {
    const rp = rpFor(input.level, input.multiplier, profile);
    if (rp === null) return null;
    return microsOf(roundHalfUp(BigInt(rp) * micros, BigInt(profile.rpPerCredit)));
  }
  const base = profile.base[input.level];
  if (!isStoredQuotaBase(base) || !isByokRateBps(profile.byokRateBps)) return null;
  const numerator = BigInt(base) * micros * BigInt(profile.byokRateBps);
  return microsOf(roundHalfUp(numerator, 10_000n * BigInt(profile.rpPerCredit)));
}

async function readActiveSubscription(db: D1Like, workspaceId: string): Promise<SubscriptionRow | null> {
  return db
    .prepare(
      `SELECT status, payment_status, grace_until, current_period_start, catalog_version_id
         FROM workspace_subscriptions
        WHERE workspace_id = ?1 AND status = 'active'`,
    )
    .bind(workspaceId)
    .first<SubscriptionRow>();
}

async function readHold(db: D1Like, executionToken: string): Promise<HoldRow | null> {
  return db
    .prepare(
      `SELECT execution_token, workspace_id, amount_micros, status, catalog_version_id, expires_at
         FROM billing_credit_holds WHERE execution_token = ?1`,
    )
    .bind(executionToken)
    .first<HoldRow>();
}

/**
 * The one guarded write: open the reservation only while the entitlement holds
 * and the amount is inside the available balance.
 *
 * The balance is computed by the INSERT itself — unexpired lot remainder minus
 * the `active` holds — so two concurrent preflights are serialized by the
 * database, not by a read the other one cannot see. A replay of the same
 * execution token inserts nothing and keeps the reservation it already holds.
 */
function holdStatement(db: D1Like, input: AuthorizeReviewExecutionInput, pins: {
  amountMicros: number;
  catalogVersionId: string;
  at: string;
  expiresAt: string;
}): D1StatementLike {
  return db
    .prepare(
      `INSERT INTO billing_credit_holds (
         execution_token, workspace_id, amount_micros, status, catalog_version_id,
         review_id, created_at, expires_at, resolved_at
       )
       SELECT ?1, ?2, ?3, 'active', ?4, ?5, ?6, ?7, NULL
        WHERE NOT EXISTS (SELECT 1 FROM billing_credit_holds h WHERE h.execution_token = ?1)
          AND ?3 <= (
            (SELECT COALESCE(SUM(l.remaining_micros), 0) FROM billing_credit_lots l
              WHERE l.workspace_id = ?2 AND l.remaining_micros > 0
                AND (l.expires_at IS NULL OR l.expires_at > ?6))
            - (SELECT COALESCE(SUM(h.amount_micros), 0) FROM billing_credit_holds h
                WHERE h.workspace_id = ?2 AND h.status = 'active'))
          AND NOT EXISTS (
            SELECT 1 FROM workspace_subscriptions s
             WHERE s.workspace_id = ?2 AND s.status = 'active'
               AND s.payment_status = 'past_due'
               AND (s.grace_until IS NULL OR s.grace_until <= ?6))`,
    )
    .bind(
      input.executionToken,
      input.workspaceId,
      pins.amountMicros,
      pins.catalogVersionId,
      input.reviewId,
      pins.at,
      pins.expiresAt,
    );
}

/**
 * Reserve this execution's Credit price, or refuse before the sandbox exists.
 *
 * Refusals: `not-entitled` (a past-due period past its grace deadline),
 * `billing-period-unconfigured` (a paid period that cannot pin its snapshot),
 * `price-out-of-domain` (stored terms that price no representable amount), and
 * `insufficient-credits` (the guarded insert admitted nothing).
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

  if (!isStoredBotMultiplier(input.multiplier)) return { kind: "refused", refusal: "price-out-of-domain" };

  const now = input.now ?? new Date();
  const at = now.toISOString();
  const plan = await resolveWorkspacePlan(db, input.workspaceId, input.mode, { includeAppCaps: false });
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

  const profile = await resolveWorkspaceQuotaProfile(db, input.workspaceId, quotaMonth(now).month, at);
  const amountMicros = creditPriceMicros(input, profile);
  if (amountMicros === null) return { kind: "refused", refusal: "price-out-of-domain" };

  // The Free tier's monthly lot is minted by the grant writer, so a new
  // workspace has Credits before its first review; a paid period already holds
  // its frozen snapshot.
  let catalogVersionId: string;
  if (paid) {
    catalogVersionId = subscription!.catalog_version_id!;
  } else {
    const lot = await ensureFreeCreditGrant(db, input.workspaceId, now);
    catalogVersionId =
      lot.catalogVersionId ?? (await ensureBillingCatalogSnapshot(db, FREE_PLAN_ID, at, now)).id;
  }

  const expiresAt = new Date(now.getTime() + AUTHORIZATION_TTL_MS).toISOString();
  await holdStatement(db, input, { amountMicros, catalogVersionId, at, expiresAt }).run();

  const hold = await readHold(db, input.executionToken);
  if (hold === null) return { kind: "refused", refusal: "insufficient-credits" };
  if (hold.workspace_id !== input.workspaceId) {
    throw new Error(
      `review credit authorization: execution '${input.executionToken}' already belongs to another workspace`,
    );
  }
  // The reservation that stands is the answer — a replay keeps its first pin.
  if (hold.status === "released") return { kind: "refused", refusal: "insufficient-credits" };

  return {
    kind: "authorized",
    executionToken: input.executionToken,
    workspaceId: input.workspaceId,
    reviewId: input.reviewId,
    level: input.level,
    source: input.source,
    multiplier: input.multiplier,
    amountMicros: hold.amount_micros,
    catalogVersionId: hold.catalog_version_id,
    quotaProfileId: profile.id,
    expiresAt: hold.expires_at,
  };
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
