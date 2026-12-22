/**
 * Read-only per-workspace billing troubleshooting view for the operator
 * console. Every read is bounded and scoped to one workspace; nothing here
 * writes or repairs billing state.
 */
import type { DashboardD1 } from "../dashboard/users";

/** Default rows shown per list in the troubleshooting view. */
export const WORKSPACE_BILLING_VIEW_LIMIT = 50;

/** Largest page a caller may request. */
export const WORKSPACE_BILLING_VIEW_LIMIT_MAX = 100;

/** Inbox outcomes accepted by the troubleshooting filter. */
export const WORKSPACE_BILLING_INBOX_OUTCOMES = ["applied", "ignored_stale", "deferred"] as const;

export type WorkspaceBillingInboxOutcome = (typeof WORKSPACE_BILLING_INBOX_OUTCOMES)[number];

export type WorkspaceBillingQuery = {
  lotsPage: number;
  ledgerPage: number;
  inboxPage: number;
  limit: number;
  inboxOutcome: WorkspaceBillingInboxOutcome | null;
  inboxQuery: string;
};

export type WorkspaceBillingPage = {
  page: number;
  limit: number;
  total: number;
  pageCount: number;
};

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
  pagination: {
    lots: WorkspaceBillingPage;
    ledger: WorkspaceBillingPage;
    inbox: WorkspaceBillingPage;
  };
  totals: {
    lots: number;
    ledger: number;
    inbox: number;
    deferred: number;
  };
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

function pageOf(page: number, limit: number, total: number): WorkspaceBillingPage {
  return { page, limit, total, pageCount: Math.ceil(total / limit) };
}

function inboxWhere(workspaceId: string, query: WorkspaceBillingQuery): { sql: string; params: unknown[] } {
  const clauses = ["workspace_id = ?1"];
  const params: unknown[] = [workspaceId];
  if (query.inboxOutcome !== null) {
    params.push(query.inboxOutcome);
    clauses.push(`outcome = ?${params.length}`);
  }
  const search = query.inboxQuery.trim();
  if (search.length > 0) {
    params.push(search);
    const placeholder = `?${params.length}`;
    clauses.push(
      `(instr(lower(type), lower(${placeholder})) > 0` +
        ` OR instr(lower(source), lower(${placeholder})) > 0` +
        ` OR instr(lower(source_event_id), lower(${placeholder})) > 0` +
        ` OR instr(lower(CAST(sequence AS TEXT)), lower(${placeholder})) > 0)`,
    );
  }
  return { sql: clauses.join(" AND "), params };
}

export async function readWorkspaceBillingTroubleshooting(
  db: DashboardD1,
  workspaceId: string,
  query: WorkspaceBillingQuery,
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

  const inbox = inboxWhere(workspaceId, query);
  const inboxListParams = [...inbox.params, query.limit, (query.inboxPage - 1) * query.limit];
  const [projection, lotsCount, lotsPage, ledgerCount, ledgerPage, inboxCount, inboxPage, deferredCount, deferred] =
    await Promise.all([
      db
        .prepare(
          `SELECT balance_micros, reserved_micros, included_remaining_micros, updated_at
             FROM workspace_billing_projection
            WHERE workspace_id = ?1`,
        )
        .bind(workspaceId)
        .first<ProjectionRow>(),
      db
        .prepare("SELECT COUNT(*) AS n FROM billing_credit_lots WHERE workspace_id = ?1")
        .bind(workspaceId)
        .first<{ n: number }>(),
      db
        .prepare(
          `SELECT id, source, granted_micros, remaining_micros, expires_at, created_at
             FROM billing_credit_lots
            WHERE workspace_id = ?1
            ORDER BY sequence DESC
            LIMIT ?2 OFFSET ?3`,
        )
        .bind(workspaceId, query.limit, (query.lotsPage - 1) * query.limit)
        .all<{
          id: string;
          source: string;
          granted_micros: number;
          remaining_micros: number;
          expires_at: string | null;
          created_at: string;
        }>(),
      db
        .prepare("SELECT COUNT(*) AS n FROM billing_credit_entries WHERE workspace_id = ?1")
        .bind(workspaceId)
        .first<{ n: number }>(),
      db
        .prepare(
          `SELECT e.id, e.lot_id, l.source AS lot_source, e.kind, e.amount_micros, e.created_at
             FROM billing_credit_entries e
             LEFT JOIN billing_credit_lots l ON l.id = e.lot_id
            WHERE e.workspace_id = ?1
            ORDER BY e.created_at DESC, e.id DESC
            LIMIT ?2 OFFSET ?3`,
        )
        .bind(workspaceId, query.limit, (query.ledgerPage - 1) * query.limit)
        .all<{
          id: string;
          lot_id: string | null;
          lot_source: string | null;
          kind: string;
          amount_micros: number;
          created_at: string;
        }>(),
      db
        .prepare(`SELECT COUNT(*) AS n FROM billing_events WHERE ${inbox.sql}`)
        .bind(...inbox.params)
        .first<{ n: number }>(),
      db
        .prepare(
          `SELECT source, source_event_id, sequence, type, occurred_at, effective_at, outcome, received_at
             FROM billing_events
            WHERE ${inbox.sql}
            ORDER BY received_at DESC, source, source_event_id
            LIMIT ?${inbox.params.length + 1} OFFSET ?${inbox.params.length + 2}`,
        )
        .bind(...inboxListParams)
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
        .prepare("SELECT COUNT(*) AS n FROM billing_deferred_events WHERE workspace_id = ?1")
        .bind(workspaceId)
        .first<{ n: number }>(),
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

  const lotsTotal = Number(lotsCount?.n ?? 0);
  const ledgerTotal = Number(ledgerCount?.n ?? 0);
  const inboxTotal = Number(inboxCount?.n ?? 0);
  const deferredTotal = Number(deferredCount?.n ?? 0);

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
    lots: lotsPage.results.map((row) => ({
      id: row.id,
      source: row.source,
      grantedMicros: row.granted_micros,
      remainingMicros: row.remaining_micros,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    })),
    ledger: ledgerPage.results.map((row) => ({
      id: row.id,
      lotId: row.lot_id,
      lotSource: row.lot_source,
      kind: row.kind,
      amountMicros: row.amount_micros,
      createdAt: row.created_at,
    })),
    inbox: inboxPage.results.map((row) => ({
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
    pagination: {
      lots: pageOf(query.lotsPage, query.limit, lotsTotal),
      ledger: pageOf(query.ledgerPage, query.limit, ledgerTotal),
      inbox: pageOf(query.inboxPage, query.limit, inboxTotal),
    },
    totals: {
      lots: lotsTotal,
      ledger: ledgerTotal,
      inbox: inboxTotal,
      deferred: deferredTotal,
    },
  };
}
