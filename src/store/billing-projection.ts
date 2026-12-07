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
 * `billingProjectionStatement` is the only writer, and an event application
 * places it in its own batch so the refresh commits or rolls back with the facts
 * it explains. The ledger and the lots stay the authority.
 */
import type {
  BillingPaymentStatus,
  BillingSubscriptionStatus,
  WorkspaceBillingProjection,
} from "../contracts/billing";
import { BILLING_PAYMENT_STATUSES, BILLING_SUBSCRIPTION_STATUSES } from "../contracts/billing";
import { FREE_PLAN_ID } from "../dashboard/entitlement";
import type { D1Like, D1StatementLike } from "./types";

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

const PROJECTION_COLUMNS = `workspace_id, plan_id, subscription_status, payment_status,
  current_period_start, current_period_end, cancel_at_period_end, grace_until,
  catalog_version_id, balance_micros, reserved_micros, included_remaining_micros,
  updated_at`;

/**
 * The ledger's commit clock, in SQL: the one instant a spend, its ledger row and
 * this read model share. A caller that already wrote the authoritative row must
 * read the instant back from it instead of taking a second clock reading.
 */
export const BILLING_SQL_NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

/**
 * The refresh as ONE statement over the authoritative rows. `instant` is the
 * SQL expression both the expiry comparison and `updated_at` use — a bound value
 * for a caller that owns the instant, or a subquery over the ledger row that
 * explains a spend. The schema's CHECKs are the fail-closed boundary: a
 * subscription state this read model cannot render aborts the caller's
 * transaction instead of storing it.
 */
function projectionUpsertSql(instant: string): string {
  return `
  WITH at_instant AS (SELECT ${instant} AS at)
  INSERT INTO workspace_billing_projection (
    workspace_id, plan_id, subscription_status, payment_status,
    current_period_start, current_period_end, cancel_at_period_end, grace_until,
    catalog_version_id, balance_micros, reserved_micros, included_remaining_micros,
    updated_at
  )
  SELECT
    ?1,
    COALESCE(s.plan_id, '${FREE_PLAN_ID}'),
    COALESCE(s.status, 'active'),
    COALESCE(s.payment_status, 'current'),
    s.current_period_start,
    s.current_period_end,
    COALESCE(s.cancel_at_period_end, 0),
    CASE WHEN COALESCE(s.payment_status, 'current') = 'past_due' THEN s.grace_until END,
    s.catalog_version_id,
    (SELECT COALESCE(SUM(l.remaining_micros), 0) FROM billing_credit_lots l
      WHERE l.workspace_id = ?1 AND l.remaining_micros > 0
        AND (l.expires_at IS NULL OR l.expires_at > (SELECT at FROM at_instant))),
    (SELECT COALESCE(SUM(h.amount_micros), 0) FROM billing_credit_holds h
      WHERE h.workspace_id = ?1 AND h.status = 'active'),
    (SELECT COALESCE(SUM(l.remaining_micros), 0) FROM billing_credit_lots l
      WHERE l.workspace_id = ?1 AND l.source IN ('free', 'subscription')
        AND l.remaining_micros > 0
        AND (l.expires_at IS NULL OR l.expires_at > (SELECT at FROM at_instant))),
    (SELECT at FROM at_instant)
  FROM (SELECT 1) AS one
  LEFT JOIN workspace_subscriptions s ON s.workspace_id = ?1
  WHERE EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ?1)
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
    updated_at = excluded.updated_at`;
}

const PROJECTION_UPSERT_SQL = projectionUpsertSql("?2");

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

/**
 * The projection refresh as ONE statement, so an event application can place it
 * inside its own `db.batch()` and a failed refresh rolls the whole event back.
 *
 * Everything is derived in SQL from the authoritative rows — subscription,
 * unexpired lot remainder, active holds — which is what makes the stored row a
 * reproduction rather than a second opinion:
 *
 * - The subscription row is read verbatim, so a cancelled or expired period is
 *   displayed as it is; a workspace with no row is the seeded Free tier, the
 *   same fallback `resolveWorkspacePlan` applies.
 * - `balance_micros` is the remaining of every lot that has not expired at
 *   `at`; `included_remaining_micros` restricts that to Free and subscription
 *   grants and excludes `top_up` and `comp`, which are never an allowance.
 * - `reserved_micros` is the sum of the still-`active` holds, the only pre-start
 *   reservations and therefore the only amounts not spendable.
 *
 * `at` is both the expiry comparison and `updated_at`, so replaying the same
 * refresh is idempotent. The schema's CHECKs refuse a row this read model cannot
 * render (an out-of-set status, half a period, past due without grace), which
 * aborts the caller's transaction instead of storing a shape no reader accepts.
 */
export function billingProjectionStatement(
  db: Pick<D1Like, "prepare">,
  workspaceId: string,
  at: string,
): D1StatementLike {
  return db.prepare(PROJECTION_UPSERT_SQL).bind(workspaceId, at);
}

/**
 * The same refresh stamped with the instant the ledger row it explains was
 * written at. A spend has exactly one time boundary — the statement clock of
 * its consumption INSERT — so the read model reads `created_at` back from that
 * entry (primary-key lookup) instead of being handed a second, earlier instant.
 * The fallback is the same statement clock, never a caller-supplied time.
 */
export function billingProjectionStatementForEntry(
  db: Pick<D1Like, "prepare">,
  workspaceId: string,
  entryId: string,
): D1StatementLike {
  const instant = `COALESCE((SELECT created_at FROM billing_credit_entries WHERE id = ?2), ${BILLING_SQL_NOW})`;
  return db.prepare(projectionUpsertSql(instant)).bind(workspaceId, entryId);
}

/**
 * Rebuild one workspace's projection and return it.
 *
 * The unknown-workspace check stays here so a caller reproducing a tenant that
 * does not exist gets a named error instead of a foreign-key abort; every other
 * refusal belongs to the statement above and reaches this caller the same way.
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

  await billingProjectionStatement(db, workspaceId, at).run();
  const stored = await readWorkspaceBillingProjection(db, workspaceId);
  if (stored === null) {
    throw new Error(`billing projection for '${workspaceId}' was not stored`);
  }
  return stored;
}
