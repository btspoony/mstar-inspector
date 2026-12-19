/**
 * The ONE Free-vs-paid entitlement rule, shared by the pre-start reservation,
 * its replay and final settlement.
 *
 * Entitlement is read from the workspace's one `active` subscription row:
 *
 * - No active row is the Free tier (the seeded fallback).
 * - An active Free row is ALSO the Free tier. Every SaaS workspace is created
 *   with that row, so "a row exists" is not a paid takeover; only an active
 *   row whose plan is not Free is.
 * - A Free reservation authorizes on the Free tier while no paid row has taken
 *   the workspace over.
 * - A paid reservation must name the same paid period it was pinned for. Its
 *   effective deadline is the period end for a `current`/canceled-through-period
 *   row, and the PINNED grace deadline for a still-active `past_due` row — the
 *   period end it already passed does not cut that grace short.
 * - A terminal status (refunded, expired, canceled row) leaves no active row,
 *   so a paid reservation refuses instead of being covered by leftover comp
 *   Credits or a zero debit.
 *
 * `creditEntitlementRefusal` judges a row read by a caller; `creditEntitlementSql`
 * spells the SAME rule for a write batch, where the database statement clock is
 * the only trustworthy instant.
 */
import { isFreeTierPlan } from "../dashboard/entitlement";
import type { D1Like } from "./types";

/** The columns the entitlement decision needs from the active subscription. */
export type SubscriptionEntitlement = {
  plan_id: string;
  payment_status: string;
  grace_until: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  catalog_version_id: string | null;
  subscription_ref: string | null;
};

/** The paid period a reservation pinned; `periodStart` is NULL on the Free tier. */
export type CreditPeriod = {
  periodStart: string | null;
  subscriptionRef: string | null;
  catalogVersionId: string;
};

/** Why the current subscription state does not admit the reservation. */
export type EntitlementRefusal = "not-entitled" | "billing-period-unconfigured";

/** The workspace's one live subscription row, or null for the Free fallback. */
export async function readActiveSubscription(
  db: D1Like,
  workspaceId: string,
): Promise<SubscriptionEntitlement | null> {
  return db
    .prepare(
      `SELECT plan_id, payment_status, grace_until, current_period_start,
              current_period_end, catalog_version_id, subscription_ref
         FROM workspace_subscriptions
        WHERE workspace_id = ?1 AND status = 'active'`,
    )
    .bind(workspaceId)
    .first<SubscriptionEntitlement>();
}

/**
 * Whether one paid subscription row still entitles its workspace at `atIso`.
 * A `past_due` row is covered only inside its pinned grace window; a
 * period-less operator override (all four provider-billing fields explicitly
 * null) is covered until replaced; every other status is covered only inside
 * its current billing period. THE rule shared by `creditEntitlementRefusal`
 * and `resolveWorkspacePlans`.
 */
export function isPaidRowEntitledAt(
  row: {
    payment_status: string;
    grace_until: string | null;
    current_period_end: string | null;
    subscription_ref?: string | null;
    catalog_version_id?: string | null;
    current_period_start?: string | null;
  },
  atIso: string,
): boolean {
  if (row.payment_status === "past_due") {
    return row.grace_until !== null && row.grace_until > atIso;
  }
  if (
    row.subscription_ref === null &&
    row.catalog_version_id === null &&
    row.current_period_start === null &&
    row.current_period_end === null
  ) {
    return true;
  }
  return row.current_period_end !== null && row.current_period_end > atIso;
}

/**
 * Whether the read subscription state still admits the reservation's tier at
 * `at`, or why it does not. Pure: callers own the read, so preflight, replay
 * and settlement all judge the same row by the same rule.
 */
export function creditEntitlementRefusal(
  subscription: SubscriptionEntitlement | null,
  period: CreditPeriod,
  at: string,
): EntitlementRefusal | null {
  const pastDue = subscription !== null && subscription.payment_status === "past_due";
  // A still-active past-due row is bounded by its pinned grace deadline; the
  // period end it already crossed must not shorten that advertised grace.
  if (pastDue && !isPaidRowEntitledAt(subscription, at)) {
    return "not-entitled";
  }

  if (period.periodStart === null) {
    // A Free reservation is only taken over by an active paid row.
    return subscription === null || isFreeTierPlan(subscription.plan_id)
      ? null
      : "billing-period-unconfigured";
  }

  if (subscription === null || isFreeTierPlan(subscription.plan_id)) {
    return "billing-period-unconfigured";
  }
  if (!pastDue && !isPaidRowEntitledAt(subscription, at)) {
    return "not-entitled";
  }
  if (
    subscription.current_period_start !== period.periodStart ||
    subscription.catalog_version_id !== period.catalogVersionId ||
    subscription.subscription_ref !== period.subscriptionRef
  ) {
    return "billing-period-unconfigured";
  }
  return null;
}

/**
 * The same rule as a SQL boolean, for a guarded write that must judge the
 * state at the database statement clock.
 *
 * Every argument is a SQL expression (a bound parameter like `?2`, a column
 * reference, or `BILLING_SQL_NOW`), so one rule serves both the reservation
 * INSERT (its candidate pins) and the settlement fence (the stored hold row).
 */
export type EntitlementSqlParams = {
  /** The workspace id expression. */
  workspace: string;
  /** The instant expression the row is judged at. */
  at: string;
  /** The bound Free plan id. */
  freePlan: string;
  /** The reservation's pinned period start (NULL for Free). */
  periodStart: string;
  subscriptionRef: string;
  catalogVersionId: string;
};

export function creditEntitlementSql(params: EntitlementSqlParams): string {
  const { workspace, at, freePlan, periodStart, subscriptionRef, catalogVersionId } = params;
  return `(
    NOT EXISTS (
      SELECT 1 FROM workspace_subscriptions p
       WHERE p.workspace_id = ${workspace} AND p.status = 'active'
         AND p.payment_status = 'past_due'
         AND (p.grace_until IS NULL OR p.grace_until <= ${at}))
    AND (
      (${periodStart} IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM workspace_subscriptions t
          WHERE t.workspace_id = ${workspace} AND t.status = 'active'
            AND t.plan_id <> ${freePlan}))
      OR (${periodStart} IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM workspace_subscriptions m
             WHERE m.workspace_id = ${workspace} AND m.status = 'active'
               AND m.plan_id <> ${freePlan}
               AND m.current_period_start = ${periodStart}
               AND m.catalog_version_id = ${catalogVersionId}
               AND m.subscription_ref IS ${subscriptionRef}
               AND (
                 (m.payment_status = 'past_due' AND m.grace_until > ${at})
                 OR (m.payment_status <> 'past_due'
                     AND m.current_period_end IS NOT NULL
                     AND m.current_period_end > ${at}))))
    )
  )`;
}
