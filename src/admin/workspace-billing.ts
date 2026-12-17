/**
 * Read-only per-workspace billing troubleshooting view for the operator
 * console. Every read is bounded and scoped to one workspace; nothing here
 * writes or repairs billing state.
 */
import type { DashboardD1 } from "../dashboard/users";

/** Rows shown per list in the troubleshooting view. */
export const WORKSPACE_BILLING_VIEW_LIMIT = 50;

export type WorkspaceBillingTroubleshooting = {
  workspace: { id: string; name: string; slug: string };
  plan: { id: string; name: string };
  subscription: {
    status: string;
    paymentStatus: string;
    currentPeriodStart: string | null;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
    graceUntil: string | null;
    catalogVersionId: string | null;
  };
  projection: {
    balanceMicros: number;
    reservedMicros: number;
    includedRemainingMicros: number;
    updatedAt: string;
  } | null;
  lots: Array<{
    id: string;
    source: string;
    grantedMicros: number;
    remainingMicros: number;
    expiresAt: string | null;
    createdAt: string;
  }>;
  ledger: Array<{
    id: string;
    lotId: string | null;
    lotSource: string | null;
    kind: string;
    amountMicros: number;
    createdAt: string;
  }>;
  inbox: Array<{
    source: string;
    sourceEventId: string;
    sequence: number;
    type: string;
    occurredAt: string;
    effectiveAt: string;
    outcome: string;
    receivedAt: string;
  }>;
  deferred: Array<{
    source: string;
    sourceEventId: string;
    dueAt: string;
    appliedAt: string | null;
    supersededAt: string | null;
  }>;
};

type WorkspaceRow = { id: string; name: string; slug: string };
type SubscriptionRow = {
  plan_id: string;
  plan_name: string;
  status: string;
  payment_status: string;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: number;
  grace_until: string | null;
  catalog_version_id: string | null;
};
type ProjectionRow = {
  balance_micros: number;
  reserved_micros: number;
  included_remaining_micros: number;
  updated_at: string;
};

export async function readWorkspaceBillingTroubleshooting(
  db: DashboardD1,
  workspaceId: string,
): Promise<WorkspaceBillingTroubleshooting | null> {
  const workspace = await db
    .prepare("SELECT id, name, slug FROM workspaces WHERE id = ?1 AND deleted_at IS NULL")
    .bind(workspaceId)
    .first<WorkspaceRow>();
  if (workspace === null) return null;

  const subscription = await db
    .prepare(
      `SELECT s.plan_id, p.name AS plan_name, s.status, s.payment_status,
              s.current_period_start, s.current_period_end, s.cancel_at_period_end,
              s.grace_until, s.catalog_version_id
         FROM workspace_subscriptions s
         JOIN plans p ON p.id = s.plan_id
        WHERE s.workspace_id = ?1
        ORDER BY s.updated_at DESC
        LIMIT 1`,
    )
    .bind(workspaceId)
    .first<SubscriptionRow>();
  const freePlan = subscription === null
    ? await db.prepare("SELECT id, name FROM plans WHERE id = 'free'").first<{ id: string; name: string }>()
    : null;

  const [projection, lots, ledger, inbox, deferred] = await Promise.all([
    db
      .prepare(
        `SELECT balance_micros, reserved_micros, included_remaining_micros, updated_at
           FROM workspace_billing_projection
          WHERE workspace_id = ?1`,
      )
      .bind(workspaceId)
      .first<ProjectionRow>(),
    db
      .prepare(
        `SELECT id, source, granted_micros, remaining_micros, expires_at, created_at
           FROM billing_credit_lots
          WHERE workspace_id = ?1
          ORDER BY sequence DESC
          LIMIT ?2`,
      )
      .bind(workspaceId, WORKSPACE_BILLING_VIEW_LIMIT)
      .all<{
        id: string;
        source: string;
        granted_micros: number;
        remaining_micros: number;
        expires_at: string | null;
        created_at: string;
      }>(),
    db
      .prepare(
        `SELECT e.id, e.lot_id, l.source AS lot_source, e.kind, e.amount_micros, e.created_at
           FROM billing_credit_entries e
           LEFT JOIN billing_credit_lots l ON l.id = e.lot_id
          WHERE e.workspace_id = ?1
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT ?2`,
      )
      .bind(workspaceId, WORKSPACE_BILLING_VIEW_LIMIT)
      .all<{
        id: string;
        lot_id: string | null;
        lot_source: string | null;
        kind: string;
        amount_micros: number;
        created_at: string;
      }>(),
    db
      .prepare(
        `SELECT source, source_event_id, sequence, type, occurred_at, effective_at, outcome, received_at
           FROM billing_events
          WHERE workspace_id = ?1
          ORDER BY received_at DESC, source, source_event_id
          LIMIT ?2`,
      )
      .bind(workspaceId, WORKSPACE_BILLING_VIEW_LIMIT)
      .all<{
        source: string;
        source_event_id: string;
        sequence: number;
        type: string;
        occurred_at: string;
        effective_at: string;
        outcome: string;
        received_at: string;
      }>(),
    db
      .prepare(
        `SELECT source, source_event_id, due_at, applied_at, superseded_at
           FROM billing_deferred_events
          WHERE workspace_id = ?1
          ORDER BY due_at ASC, source, source_event_id
          LIMIT ?2`,
      )
      .bind(workspaceId, WORKSPACE_BILLING_VIEW_LIMIT)
      .all<{
        source: string;
        source_event_id: string;
        due_at: string;
        applied_at: string | null;
        superseded_at: string | null;
      }>(),
  ]);

  return {
    workspace,
    plan: {
      id: subscription?.plan_id ?? freePlan?.id ?? "free",
      name: subscription?.plan_name ?? freePlan?.name ?? "Free",
    },
    subscription: {
      status: subscription?.status ?? "active",
      paymentStatus: subscription?.payment_status ?? "current",
      currentPeriodStart: subscription?.current_period_start ?? null,
      currentPeriodEnd: subscription?.current_period_end ?? null,
      cancelAtPeriodEnd: (subscription?.cancel_at_period_end ?? 0) !== 0,
      graceUntil: subscription?.grace_until ?? null,
      catalogVersionId: subscription?.catalog_version_id ?? null,
    },
    projection: projection === null
      ? null
      : {
          balanceMicros: projection.balance_micros,
          reservedMicros: projection.reserved_micros,
          includedRemainingMicros: projection.included_remaining_micros,
          updatedAt: projection.updated_at,
        },
    lots: lots.results.map((row) => ({
      id: row.id,
      source: row.source,
      grantedMicros: row.granted_micros,
      remainingMicros: row.remaining_micros,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    })),
    ledger: ledger.results.map((row) => ({
      id: row.id,
      lotId: row.lot_id,
      lotSource: row.lot_source,
      kind: row.kind,
      amountMicros: row.amount_micros,
      createdAt: row.created_at,
    })),
    inbox: inbox.results.map((row) => ({
      source: row.source,
      sourceEventId: row.source_event_id,
      sequence: row.sequence,
      type: row.type,
      occurredAt: row.occurred_at,
      effectiveAt: row.effective_at,
      outcome: row.outcome,
      receivedAt: row.received_at,
    })),
    deferred: deferred.results.map((row) => ({
      source: row.source,
      sourceEventId: row.source_event_id,
      dueAt: row.due_at,
      appliedAt: row.applied_at,
      supersededAt: row.superseded_at,
    })),
  };
}
