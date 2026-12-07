/**
 * The rebuildable workspace billing projection.
 *
 * Every value here is derived from rows the business already owns — the
 * workspace's one subscription row, its Credit lots, its append-only ledger and
 * its unresolved execution holds — so the projection can be deleted and rebuilt
 * at any time without losing a fact. It is a READ MODEL: no authorization and
 * no spend decision consumes it, which is why lag in this table can never
 * permit or refuse a review. RP quota enforcement is unchanged by this table;
 * financial Credit authorization independence is Task 8 evidence.
 * `rebuildWorkspaceBillingProjection` is the only writer; the ledger and the
 * lots stay the authority.
 */
import type {
  BillingPaymentStatus,
  BillingSubscriptionStatus,
  WorkspaceBillingProjection,
} from "../contracts/billing";
import { BILLING_PAYMENT_STATUSES, BILLING_SUBSCRIPTION_STATUSES } from "../contracts/billing";
import { FREE_PLAN_ID } from "../dashboard/entitlement";
import type { D1Like } from "./types";

type ProjectionRow = {
  workspace_id: string;
  plan_id: string;
  subscription_status: string;
  payment_status: string;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: number;
  grace_until: string | null;
  catalog_version_id: string | null;
  balance_micros: number;
  reserved_micros: number;
  included_remaining_micros: number;
  updated_at: string;
};

type SubscriptionRow = {
  plan_id: string;
  status: string;
  catalog_version_id: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: number;
  payment_status: string;
  grace_until: string | null;
};

const PROJECTION_COLUMNS = `workspace_id, plan_id, subscription_status, payment_status,
  current_period_start, current_period_end, cancel_at_period_end, grace_until,
  catalog_version_id, balance_micros, reserved_micros, included_remaining_micros,
  updated_at`;

/**
 * The projection's spelling of a stored subscription status. Pre-billing rows
 * were only ever written as `active` (creation) or `canceled` (retirement), and
 * every other value comes from a canonical event in the closed set — so a value
 * outside the set is not a state this read model can render and is refused
 * instead of being displayed as a made-up one.
 */
function subscriptionStatus(status: string): BillingSubscriptionStatus {
  for (const known of BILLING_SUBSCRIPTION_STATUSES) {
    if (known === status) return known;
  }
  throw new Error(
    `billing projection cannot render subscription status '${status}'; it is outside the canonical set`,
  );
}

/** The same fail-closed rule for the payment state, which is a different set. */
function paymentStatus(status: string): BillingPaymentStatus {
  for (const known of BILLING_PAYMENT_STATUSES) {
    if (known === status) return known;
  }
  throw new Error(
    `billing projection cannot render payment status '${status}'; it is outside the canonical set`,
  );
}

function projection(row: ProjectionRow): WorkspaceBillingProjection {
  return {
    workspaceId: row.workspace_id,
    planId: row.plan_id,
    subscriptionStatus: subscriptionStatus(row.subscription_status),
    paymentStatus: paymentStatus(row.payment_status),
    currentPeriodStart: row.current_period_start,
    currentPeriodEnd: row.current_period_end,
    cancelAtPeriodEnd: row.cancel_at_period_end !== 0,
    graceUntil: row.grace_until,
    catalogVersionId: row.catalog_version_id,
    balanceMicros: row.balance_micros,
    reservedMicros: row.reserved_micros,
    includedRemainingMicros: row.included_remaining_micros,
    updatedAt: row.updated_at,
  };
}

/**
 * The stored projection, or `null` for a workspace that was never rebuilt.
 * Pure read: it writes nothing, so a reader can never become a second writer.
 */
export async function readWorkspaceBillingProjection(
  db: D1Like,
  workspaceId: string,
): Promise<WorkspaceBillingProjection | null> {
  const row = await db
    .prepare(`SELECT ${PROJECTION_COLUMNS} FROM workspace_billing_projection WHERE workspace_id = ?1`)
    .bind(workspaceId)
    .first<ProjectionRow>();
  return row === null ? null : projection(row);
}

async function count(db: D1Like, sql: string, ...binds: string[]): Promise<number> {
  const row = await db
    .prepare(sql)
    .bind(...binds)
    .first<{ n: number | null }>();
  return row?.n ?? 0;
}

/**
 * Rebuild one workspace's projection from its authoritative rows and store it.
 *
 * - The subscription row is read verbatim (any status), so a cancelled or
 *   expired period is displayed as it is; a workspace with no row is the seeded
 *   Free tier, which is the same fallback `resolveWorkspacePlan` applies.
 * - `balanceMicros` is the remaining of every lot that has not expired at
 *   `at`; `includedRemainingMicros` restricts that to the granted lots — Free
 *   and subscription — and excludes `top_up` and `comp`, which are never an
 *   allowance.
 *   `reservedMicros` is the sum of the still-`active` holds, which are the only
 *   pre-start reservations and therefore the only amounts not spendable.
 *
 * `now` is the instant both the expiry comparison and `updated_at` use, so two
 * rebuilds over the same rows with the same `now` are identical. It defaults to
 * the current clock for a display refresh; a caller that needs an exact
 * reproduction supplies the instant it is reproducing.
 */
export async function rebuildWorkspaceBillingProjection(
  db: D1Like,
  workspaceId: string,
  now: Date = new Date(),
): Promise<WorkspaceBillingProjection> {
  const at = now.toISOString();
  const exists = await db
    .prepare(`SELECT id FROM workspaces WHERE id = ?1`)
    .bind(workspaceId)
    .first<{ id: string }>();
  if (exists === null) {
    throw new Error(`billing projection has no workspace '${workspaceId}'`);
  }

  const subscription = await db
    .prepare(
      `SELECT plan_id, status, catalog_version_id, current_period_start,
              current_period_end, cancel_at_period_end, payment_status, grace_until
         FROM workspace_subscriptions WHERE workspace_id = ?1`,
    )
    .bind(workspaceId)
    .first<SubscriptionRow>();

  const status = subscription === null ? "active" : subscriptionStatus(subscription.status);
  const paidState = subscription === null ? "current" : paymentStatus(subscription.payment_status);
  const graceUntil = subscription?.grace_until ?? null;
  const periodStart = subscription?.current_period_start ?? null;
  const periodEnd = subscription?.current_period_end ?? null;
  // The schema's two invariants, checked here so a defective row names itself
  // instead of reaching a CHECK and aborting with no context.
  if ((periodStart === null) !== (periodEnd === null)) {
    throw new Error(
      `billing projection cannot render workspace '${workspaceId}': its subscription period has only one end`,
    );
  }
  if (paidState === "past_due" && graceUntil === null) {
    throw new Error(
      `billing projection cannot render workspace '${workspaceId}': it is past due with no grace instant`,
    );
  }

  const balanceMicros = await count(
    db,
    `SELECT COALESCE(SUM(remaining_micros), 0) AS n FROM billing_credit_lots
      WHERE workspace_id = ?1 AND remaining_micros > 0
        AND (expires_at IS NULL OR expires_at > ?2)`,
    workspaceId,
    at,
  );
  const includedRemainingMicros = await count(
    db,
    `SELECT COALESCE(SUM(remaining_micros), 0) AS n FROM billing_credit_lots
      WHERE workspace_id = ?1 AND source IN ('free', 'subscription') AND remaining_micros > 0
        AND (expires_at IS NULL OR expires_at > ?2)`,
    workspaceId,
    at,
  );
  const reservedMicros = await count(
    db,
    `SELECT COALESCE(SUM(amount_micros), 0) AS n FROM billing_credit_holds
      WHERE workspace_id = ?1 AND status = 'active'`,
    workspaceId,
  );

  const stored: ProjectionRow = {
    workspace_id: workspaceId,
    plan_id: subscription?.plan_id ?? FREE_PLAN_ID,
    subscription_status: status,
    payment_status: paidState,
    current_period_start: periodStart,
    current_period_end: periodEnd,
    cancel_at_period_end: (subscription?.cancel_at_period_end ?? 0) !== 0 ? 1 : 0,
    grace_until: paidState === "past_due" ? graceUntil : null,
    catalog_version_id: subscription?.catalog_version_id ?? null,
    balance_micros: balanceMicros,
    reserved_micros: reservedMicros,
    included_remaining_micros: includedRemainingMicros,
    updated_at: at,
  };

  await db
    .prepare(
      `INSERT INTO workspace_billing_projection (${PROJECTION_COLUMNS})
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
       ON CONFLICT (workspace_id) DO UPDATE SET
         plan_id = excluded.plan_id,
         subscription_status = excluded.subscription_status,
         payment_status = excluded.payment_status,
         current_period_start = excluded.current_period_start,
         current_period_end = excluded.current_period_end,
         cancel_at_period_end = excluded.cancel_at_period_end,
         grace_until = excluded.grace_until,
         catalog_version_id = excluded.catalog_version_id,
         balance_micros = excluded.balance_micros,
         reserved_micros = excluded.reserved_micros,
         included_remaining_micros = excluded.included_remaining_micros,
         updated_at = excluded.updated_at`,
    )
    .bind(
      stored.workspace_id,
      stored.plan_id,
      stored.subscription_status,
      stored.payment_status,
      stored.current_period_start,
      stored.current_period_end,
      stored.cancel_at_period_end,
      stored.grace_until,
      stored.catalog_version_id,
      stored.balance_micros,
      stored.reserved_micros,
      stored.included_remaining_micros,
      stored.updated_at,
    )
    .run();

  return projection(stored);
}
