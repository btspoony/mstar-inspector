/**
 * The canonical billing inbox and the subscription/refund state machine.
 *
 * Every paid entitlement change enters through one validated canonical event
 * and leaves through ONE `db.batch()`: the inbox row, the subscription
 * transition, the derived grant/revocation ledger entries and the operator
 * audit row commit together or not at all. The rebuildable projection is
 * refreshed afterwards — it is a read model, never a writer's authority.
 *
 * The inbox is the idempotency boundary: `(source, source_event_id)` is the
 * transport identity and `(workspace_id, source, sequence)` orders one tenant's
 * events per source stream. A replayed identity with the same payload hash is a
 * no-op, a changed payload is a conflict, and a lower sequence inside its own
 * stream is recorded as `ignored_stale` without touching entitlement or ledger
 * state. Nothing here reprices historical usage.
 */
import {
  BILLING_EVENT_VERSION,
  type BillingCatalogVersion,
  type BillingEventEnvelope,
  type BillingEventRejection,
  type BillingEventSource,
  type BillingEventType,
} from "../contracts/billing";
import { parseBillingEvent } from "../contracts/billing-wire";
import { normalizeRfc3339 } from "../contracts/rfc3339";
import { resolveWorkspacePlan } from "../dashboard/entitlement";
import { planBillingCatalogSnapshot } from "./billing-catalog";
import { billingProjectionStatement } from "./billing-projection";
import {
  computeTopupGrantMicros,
  computeTopupRevokeMicros,
  readTopupCatalogVersion,
} from "./billing-topup-packs";
import type { D1Like, D1StatementLike } from "./types";



/** The past-due grace default, in hours; the setting overrides it per event. */
const PAST_DUE_GRACE_DEFAULT_HOURS = 72;
const PAST_DUE_GRACE_MIN_HOURS = 1;
const PAST_DUE_GRACE_MAX_HOURS = 720;
/**
 * Task 6 moves this key, its bounds and its parser into the runtime settings
 * store; the canonical past-due event reads the same key from the start so no
 * second grace key can appear in between.
 */
const PAST_DUE_GRACE_KEY = "billing.past_due_grace_hours";

/** Mirrors `retirableConditionSql` in `src/dashboard/workspace-store.ts`. */
const RETIREABLE_SQL = (ref: string) => `EXISTS (
           SELECT 1 FROM workspaces w WHERE w.id = ${ref} AND w.deleted_at IS NULL)
       AND NOT EXISTS (
           SELECT 1 FROM review_runtime_settings s
            WHERE s.key = 'platform.official_workspace_id' AND s.value = ${ref})`;

/**
 * What one application did. `refused` is a configuration fault the batch could
 * not express (an unpriceable period, a missing snapshot); `rejected` is a
 * malformed event that never reached a write.
 */
export type BillingEventOutcome =
  | { kind: "applied"; sequence: number; type: BillingEventType }
  | { kind: "deferred"; sequence: number; dueAt: string }
  | { kind: "duplicate"; sequence: number }
  | { kind: "ignored_stale"; sequence: number }
  | { kind: "conflict" }
  | { kind: "rejected"; code: BillingEventRejection; field: string }
  | { kind: "refused"; reason: string };

export type ApplyBillingEventInput = {
  /** The raw canonical envelope; validation happens before any write. */
  event: unknown;
  /** The operator behind an operator-source event, for audit attribution. */
  actorLogin?: string;
  /**
   * Gateways may only deliver gateway-source events: the internal `system` and
   * `operator` identities are assigned by their own writers, never selected by
   * a remote caller. Absent for those internal writers.
   */
  allowedSource?: BillingEventSource;
  /**
   * The internal writers' path: this source's next sequence is allocated from
   * its counter inside the applying batch, so the envelope's own `sequence` is
   * never used or stored.
   */
  localSource?: LocalBillingSource;
  /**
   * The platform audit row this local write owns. A retried write passes the
   * same id again: the failed batch rolled back, so the row cannot already
   * exist and the retry cannot append a second one.
   */
  auditId?: string;
};

/** Outcome of an operator plan override; the admin route maps it 1:1. */
export type SetWorkspacePlanOutcome =
  | { kind: "ok"; planId: string }
  | { kind: "unknown_plan" }
  | { kind: "unknown_workspace" };

type SubscriptionRow = {
  plan_id: string;
  status: string;
  subscription_ref: string | null;
  catalog_version_id: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: number;
  payment_status: string;
  grace_until: string | null;
  refunded_cents: number;
};

function stmt(db: D1Like, sql: string, ...binds: unknown[]): D1StatementLike {
  return db.prepare(sql).bind(...binds);
}

/** The sources whose sequence Inspector allocates itself; the gateway is remote. */
export type LocalBillingSource = "operator" | "system";

/**
 * Allocate one position of a local source stream by changing its counter row
 * exactly once. It runs FIRST in the applying batch, so the receipt and every
 * derived effect are written under the position it allocated, and a batch that
 * fails rolls the allocation back instead of leaving a gap. The gateway stream
 * has no counter here: the gateway is its own allocator.
 *
 * The update only lands while the counter still holds the value this attempt
 * read. A competing allocation therefore changes zero rows, and the sentinel
 * below turns that into the one retryable contention — never a silent second
 * position and never a business error mistaken for one.
 */
function allocateSequenceStatement(
  db: D1Like,
  workspaceId: string,
  source: LocalBillingSource,
  expectedNext: number,
): D1StatementLike {
  return stmt(
    db,
    `INSERT INTO billing_event_sequence_counters (workspace_id, source, next_sequence)
     VALUES (?1, ?2, 2)
     ON CONFLICT (workspace_id, source) DO UPDATE SET next_sequence = next_sequence + 1
      WHERE next_sequence = ?3`,
    workspaceId,
    source,
    expectedNext,
  );
}

/**
 * The body of an event Inspector authors itself. The applying batch allocates
 * its sequence, so the envelope carries only what validation reads: the inbox
 * insert stores `next_sequence - 1` from the counter, never this placeholder.
 */
type LocalEventBody = {
  [T in BillingEventType]: Omit<Extract<BillingEventEnvelope, { type: T }>, "version" | "sequence">;
}[BillingEventType];

function localEvent(body: LocalEventBody): BillingEventEnvelope {
  return { ...body, version: BILLING_EVENT_VERSION, sequence: 1 } as BillingEventEnvelope;
}

/** The stored position of an applied event, for the receipt its writer returns. */
async function storedSequence(
  db: D1Like,
  source: BillingEventSource,
  sourceEventId: string,
): Promise<number> {
  const row = await db
    .prepare(`SELECT sequence FROM billing_events WHERE source = ?1 AND source_event_id = ?2`)
    .bind(source, sourceEventId)
    .first<{ sequence: number }>();
  if (row === null) throw new Error(`event '${source}/${sourceEventId}' committed without a stored sequence`);
  return row.sequence;
}

/**
 * The grant identity of one subscription period. The workspace is part of it:
 * a provider reference is tenant-scoped here, so a reference accepted for one
 * workspace can neither mint nor (by colliding on the primary key) suppress
 * another workspace's included allowance.
 */
function subscriptionLotId(workspaceId: string, subscriptionRef: string, periodStart: string): string {
  return `subscription:${workspaceId}:${subscriptionRef}:${periodStart}`;
}

/** The live workspace's subscription row, or null for the seeded Free tier. */
async function readSubscription(db: D1Like, workspaceId: string): Promise<SubscriptionRow | null> {
  return db
    .prepare(
      `SELECT plan_id, status, subscription_ref, catalog_version_id, current_period_start,
              current_period_end, cancel_at_period_end, payment_status, grace_until, refunded_cents
         FROM workspace_subscriptions WHERE workspace_id = ?1`,
    )
    .bind(workspaceId)
    .first<SubscriptionRow>();
}

/**
 * Whether the workspace is still live. A retired tenant keeps its rows for
 * history, so plain existence is not admission: a delayed provider delivery
 * must not reactivate a workspace its owner closed.
 */
async function workspaceExists(db: D1Like, workspaceId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS found FROM workspaces WHERE id = ?1 AND deleted_at IS NULL`)
    .bind(workspaceId)
    .first<{ found: number }>();
  return row !== null;
}

/** The pinned included allowance: NULL/`creditsUnlimited` is not a grant. */
function includedGrantMicros(snapshot: BillingCatalogVersion): number | null {
  if (snapshot.creditsUnlimited) return null;
  return snapshot.includedCreditMicros;
}

/**
 * The snapshot a period is sold under. A pinned id (the one admission recorded
 * with a deferral) or the event's own explicit id must belong to the plan and
 * cover the period start, and is returned verbatim; otherwise the server
 * resolves the immutable snapshot at that instant, which never reads mutable
 * plan terms. A resolution that needs a new snapshot appends its inserts to
 * `catalogStatements` and its same-key term guard to `catalogFences`; the
 * caller runs both inside its own fenced batch, so a delivery that loses its
 * receipt leaves no global catalog version behind, and a same-key winner with
 * different terms aborts instead of granting under mismatched terms.
 */
async function resolveCatalogVersion(
  db: D1Like,
  event: BillingEventEnvelope & { type: "subscription.started" | "subscription.renewed" },
  now: Date,
  catalogStatements: D1StatementLike[],
  catalogFences: D1StatementLike[],
  pinnedCatalogVersionId?: string | null,
): Promise<BillingCatalogVersion> {
  const { planId, periodStart } = event.payload;
  const catalogVersionId = pinnedCatalogVersionId ?? event.payload.catalogVersionId;
  if (typeof catalogVersionId === "string") {
    const row = await db
      .prepare(
        `SELECT id, plan_id, effective_from, price_cents, included_members,
                apps_per_workspace, shared_bot_allowed, included_credit_micros,
                credits_unlimited, rp_per_credit, byok_rate_bps, created_at
           FROM billing_catalog_versions
          WHERE id = ?1 AND plan_id = ?2 AND effective_from <= ?3`,
      )
      .bind(catalogVersionId, planId, periodStart)
      .first<{
        id: string;
        plan_id: string;
        effective_from: string;
        price_cents: number | null;
        included_members: number | null;
        apps_per_workspace: number | null;
        shared_bot_allowed: number;
        included_credit_micros: number | null;
        credits_unlimited: number;
        rp_per_credit: number;
        byok_rate_bps: number;
        created_at: string;
      }>();
    if (row === null) {
      throw new Error(
        `catalogVersionId '${catalogVersionId}' does not belong to plan '${planId}' and cover ${periodStart}`,
      );
    }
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
  const planned = await planBillingCatalogSnapshot(db, planId, periodStart, now);
  catalogStatements.push(...planned.statements);
  if (planned.conflictFence !== null) catalogFences.push(planned.conflictFence);
  return planned.version;
}

/** The pinned period price, or null when the snapshot never configured one. */
async function periodPriceCents(db: D1Like, catalogVersionId: string | null): Promise<number | null> {
  if (catalogVersionId === null) return null;
  const row = await db
    .prepare(`SELECT price_cents FROM billing_catalog_versions WHERE id = ?1`)
    .bind(catalogVersionId)
    .first<{ price_cents: number | null }>();
  return row?.price_cents ?? null;
}

/** How many hours a `past_due` event pins its grace deadline for. */
async function pastDueGraceHours(db: D1Like): Promise<number> {
  const row = await db
    .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
    .bind(PAST_DUE_GRACE_KEY)
    .first<{ value: string }>();
  // A malformed or out-of-range stored value falls back to the default rather
  // than pinning a deadline no reader can justify.
  const parsed = row === null ? Number.NaN : Number(row.value);
  if (!Number.isSafeInteger(parsed) || parsed < PAST_DUE_GRACE_MIN_HOURS || parsed > PAST_DUE_GRACE_MAX_HOURS) {
    return PAST_DUE_GRACE_DEFAULT_HOURS;
  }
  return parsed;
}

/**
 * The length-framed prefix every revocation of one delivery shares.
 *
 * A canonical `sourceEventId` may contain any characters, `:` included, so a
 * raw `revoke:<source>:<id>:` prefix is NOT a delivery boundary: a delivery
 * named `evt-r:1` also starts with the prefix of `evt-r`. Framing both
 * components with their lengths makes the prefix self-delimiting, so no valid
 * delivery id can be a prefix of another's. The ledger id and the recount
 * condition are built from this ONE function, so they cannot disagree.
 */
function refundRevocationPrefix(event: BillingEventEnvelope): string {
  return `revoke:${event.source.length}:${event.source}:${event.sourceEventId.length}:${event.sourceEventId}:`;
}

/** The ledger id of one revocation this delivery writes. */
function refundRevocationEntryId(event: BillingEventEnvelope, lotId: string): string {
  return `${refundRevocationPrefix(event)}${lotId}`;
}

/** The self-delimiting identity of one delivery, used for ledger fence ids. */
function deliveryFrame(event: BillingEventEnvelope): string {
  return `${event.source.length}:${event.source}:${event.sourceEventId.length}:${event.sourceEventId}`;
}

/** `ceil(unused × amount ÷ remainingValue)`, capped at the unused balance. */
function proportionalRevoke(
  unusedMicros: number,
  amountCents: number,
  remainingValueCents: number,
): number {
  const numerator = BigInt(unusedMicros) * BigInt(amountCents);
  const denominator = BigInt(remainingValueCents);
  const rounded = (numerator + denominator - 1n) / denominator;
  return Number(rounded > BigInt(unusedMicros) ? BigInt(unusedMicros) : rounded);
}

type RefundLots = { id: string; remaining_micros: number };

/**
 * The spendable subscription lots in FEFO order (earliest expiry, non-expiring
 * lot last), pinned to one subscription when `sourceRef` is given.
 *
 * `source = 'subscription'` is what keeps a refund away from `top_up` and
 * `comp`; `source_ref` is what keeps a replaced subscription's refund away from
 * its successor's lots.
 */
async function unusedSubscriptionLots(
  db: D1Like,
  workspaceId: string,
  sourceRef: string,
): Promise<RefundLots[]> {
  const rows = await db
    .prepare(
      `SELECT id, remaining_micros FROM billing_credit_lots
        WHERE workspace_id = ?1 AND source = 'subscription' AND source_ref = ?2
          AND remaining_micros > 0
        ORDER BY (expires_at IS NULL), expires_at, sequence`,
    )
    .bind(workspaceId, sourceRef)
    .all<RefundLots>();
  return rows.results;
}

/**
 * Expire only the unused subscription lots whose period already CLOSED at or
 * before `cutoff` — the normal-renewal case. A lot that has not expired yet is
 * the live paid allowance and is left alone; it keeps running to its own
 * `expires_at`.
 */
function expireClosedSubscriptionStatements(
  db: D1Like,
  workspaceId: string,
  cutoff: string,
  nowIso: string,
): D1StatementLike[] {
  return [
    stmt(
      db,
      `INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, created_at)
       SELECT 'expire:' || id, workspace_id, id, 'expire', -remaining_micros, ?3
         FROM billing_credit_lots
        WHERE workspace_id = ?1 AND source = 'subscription' AND remaining_micros > 0
          AND expires_at IS NOT NULL AND expires_at <= ?2
          AND NOT EXISTS (
            SELECT 1 FROM billing_credit_entries e
             WHERE e.lot_id = billing_credit_lots.id AND e.kind = 'expire')`,
      workspaceId,
      cutoff,
      nowIso,
    ),
    stmt(
      db,
      `UPDATE billing_credit_lots SET remaining_micros = 0
        WHERE workspace_id = ?1 AND source = 'subscription' AND remaining_micros > 0
          AND expires_at IS NOT NULL AND expires_at <= ?2`,
      workspaceId,
      cutoff,
    ),
  ];
}

/**
 * Expire every unused subscription lot, regardless of its expiry instant, with
 * the same optional single-subscription pin and statement-local guard.
 */
function expireAllSubscriptionStatements(
  db: D1Like,
  workspaceId: string,
  nowIso: string,
  options: { onlyRef?: string; guard?: string } = {},
): D1StatementLike[] {
  const { onlyRef, guard } = options;
  const insertRef = onlyRef === undefined ? "" : ` AND source_ref = ?3`;
  const updateRef = onlyRef === undefined ? "" : ` AND source_ref = ?2`;
  const refBinds = onlyRef === undefined ? [] : [onlyRef];
  const guarded = guard === undefined ? "" : ` AND ${guard}`;
  return [
    stmt(
      db,
      `INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, created_at)
       SELECT 'expire:' || id, workspace_id, id, 'expire', -remaining_micros, ?2
         FROM billing_credit_lots
        WHERE workspace_id = ?1 AND source = 'subscription' AND remaining_micros > 0
          ${insertRef}${guarded}
          AND NOT EXISTS (
            SELECT 1 FROM billing_credit_entries e
             WHERE e.lot_id = billing_credit_lots.id AND e.kind = 'expire')`,
      workspaceId,
      nowIso,
      ...refBinds,
    ),
    stmt(
      db,
      `UPDATE billing_credit_lots SET remaining_micros = 0
        WHERE workspace_id = ?1 AND source = 'subscription' AND remaining_micros > 0${updateRef}${guarded}`,
      workspaceId,
      ...refBinds,
    ),
  ];
}

/**
 * The inbox row: append-only evidence of what this application decided.
 *
 * `ordered` is the write-time ordering fence: the row lands only while the
 * workspace has no event at or past this sequence AND is still live. A
 * concurrent writer that committed a later sequence first, or a retirement that
 * committed before this batch, therefore makes this row a no-op instead of
 * letting a delivery reactivate a retired tenant; {@link inboxGuardStatement}
 * then aborts the batch. `ignoreConflict` is for the `ignored_stale` receipt,
 * which carries no effects and may lose its slot to another stale record.
 */
function inboxStatement(
  db: D1Like,
  event: BillingEventEnvelope,
  payloadHash: string,
  outcome: "applied" | "ignored_stale" | "deferred",
  nowIso: string,
  options: {
    ordered?: boolean;
    live?: boolean;
    ignoreConflict?: boolean;
    allocatedSequence?: boolean;
  } = {},
): D1StatementLike {
  const live = `EXISTS (
          SELECT 1 FROM workspaces w
           WHERE w.id = ?3 AND w.deleted_at IS NULL)`;
  const where = options.ordered
    ? ` WHERE NOT EXISTS (
          SELECT 1 FROM billing_events
           WHERE workspace_id = ?3 AND source = ?1 AND sequence >= ?4)
       AND ${live}`
    : options.live === true
      ? ` WHERE ${live}`
      : "";
  const conflict = options.ignoreConflict ? " ON CONFLICT DO NOTHING" : "";
  // A locally authored event has no position until this batch allocates one:
  // `?4` is NULL and the row takes what the allocation statement just wrote.
  const sequence =
    options.allocatedSequence === true
      ? `COALESCE(?4, (SELECT next_sequence - 1 FROM billing_event_sequence_counters
                          WHERE workspace_id = ?3 AND source = ?1))`
      : "?4";
  return stmt(
    db,
    `INSERT INTO billing_events (
       source, source_event_id, workspace_id, sequence, type, occurred_at,
       effective_at, payload, payload_hash, outcome, received_at, version
     )
     SELECT ?1, ?2, ?3, ${sequence}, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12${where}${conflict}`,
    event.source,
    event.sourceEventId,
    event.workspaceId,
    options.allocatedSequence === true ? null : event.sequence,
    event.type,
    event.occurredAt,
    event.effectiveAt,
    JSON.stringify(event.payload),
    payloadHash,
    outcome,
    nowIso,
    event.version,
  );
}

/**
 * The batch guard for the ordered inbox insert: a sentinel row whose NULL
 * sequence cannot commit, selected only when the preceding insert wrote no row
 * (`changes()` is the insertion count of the immediately preceding statement).
 * It proves THIS application owns the receipt — a receipt another delivery
 * already stored is not evidence that this batch may apply effects. The whole
 * batch rolls back, so no effect can commit without its own receipt.
 */
function inboxGuardStatement(db: D1Like, event: BillingEventEnvelope): D1StatementLike {
  return stmt(
    db,
    `INSERT INTO billing_events (
       source, source_event_id, workspace_id, sequence, type, occurred_at,
       effective_at, payload, payload_hash, outcome, received_at, version
     )
     SELECT ?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7, ?8, 'applied', ?9, ?10
      WHERE changes() = 0`,
    event.source,
    event.sourceEventId,
    event.workspaceId,
    event.type,
    event.occurredAt,
    event.effectiveAt,
    JSON.stringify(event.payload),
    "",
    "",
    event.version,
  );
}

/**
 * The only acknowledged duplicate is the exact persisted replay: the identity
 * is stored and its payload hash matches. A lost slot — a concurrent writer
 * owning this sequence, or the same identity with a different payload — is a
 * recoverable `conflict`, never a vacuous success. Returns null when the batch
 * failure was not an inbox race, so the caller rethrows it.
 */
async function classifyInboxRace(
  db: D1Like,
  event: BillingEventEnvelope,
  payloadHash: string,
  local = false,
): Promise<BillingEventOutcome | null> {
  const existing = await db
    .prepare(
      `SELECT payload_hash, sequence FROM billing_events WHERE source = ?1 AND source_event_id = ?2`,
    )
    .bind(event.source, event.sourceEventId)
    .first<{ payload_hash: string; sequence: number }>();
  if (existing !== null) {
    return existing.payload_hash === payloadHash
      ? { kind: "duplicate", sequence: existing.sequence }
      : { kind: "conflict" };
  }
  // A local position comes from the counter, which is never behind the stored
  // maximum; an absent identity is therefore a lost allocation, not ordering.
  if (local) return null;
  const order = await db
    .prepare(
      `SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM billing_events
        WHERE workspace_id = ?1 AND source = ?2`,
    )
    .bind(event.workspaceId, event.source)
    .first<{ max_seq: number }>();
  if (event.sequence <= (order?.max_seq ?? 0)) return { kind: "conflict" };
  return null;
}

/**
 * The position the next allocation of this stream will take. It is a retry
 * DIAGNOSTIC only: the stored sequence still comes from the counter inside the
 * applying batch. Comparing this watermark before an attempt with its value
 * after a refused batch is allocation-specific evidence — only a competing
 * allocation can advance it, so a workspace that merely has older local events
 * is never mistaken for a lost race.
 */
async function nextAllocationPosition(
  db: D1Like,
  workspaceId: string,
  source: LocalBillingSource,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT next_sequence FROM billing_event_sequence_counters
        WHERE workspace_id = ?1 AND source = ?2`,
    )
    .bind(workspaceId, source)
    .first<{ next_sequence: number }>();
  return row?.next_sequence ?? 1;
}

/** The abort text 0154's counter trigger raises for a zero-row allocation. */
const ALLOCATION_RACE_SENTINEL = "billing allocation race";

/**
 * Whether an error is that trigger's abort. The single owner of the sentinel's
 * meaning: the intake conflict path and the retirement retry both ask here, so
 * a change to the trigger's text reaches one classification, not two.
 */
export function isBillingAllocationRace(error: unknown): error is Error {
  return error instanceof Error && error.message.includes(ALLOCATION_RACE_SENTINEL);
}

/**
 * The one-row change sentinel for the allocation above: a zero-change
 * allocation aborts the batch before any receipt can claim a position the
 * counter did not hand out. `0` is illegal and the 0154 trigger names it
 * `billing allocation race`, which is the only store failure that retries.
 */
function allocationGuardStatement(
  db: D1Like,
  workspaceId: string,
  source: LocalBillingSource,
): D1StatementLike {
  return stmt(
    db,
    `INSERT INTO billing_event_sequence_counters (workspace_id, source, next_sequence)
     SELECT ?1, ?2, 0 WHERE changes() = 0`,
    workspaceId,
    source,
  );
}

/**
 * The admission-order row this applying batch records. The database assigns the
 * ordinal inside the batch, so it is the commit order accepted events actually
 * took — the only cross-source order the supersession rule trusts.
 */
function admissionStatement(db: D1Like, event: BillingEventEnvelope): D1StatementLike {
  return stmt(
    db,
    `INSERT INTO billing_event_admission_order (source, source_event_id, workspace_id)
     VALUES (?1, ?2, ?3)`,
    event.source,
    event.sourceEventId,
    event.workspaceId,
  );
}

/**
 * The receipt for a delivery the ordering read judged stale. The insert can
 * still lose its free slot to a concurrent delivery, so a zero-change insert is
 * re-classified from stored evidence instead of being acknowledged as stale: a
 * sender is never told that an event it did not record was accepted.
 */
async function recordStaleReceipt(
  db: D1Like,
  event: BillingEventEnvelope,
  payloadHash: string,
  nowIso: string,
): Promise<BillingEventOutcome> {
  const recorded = await inboxStatement(db, event, payloadHash, "ignored_stale", nowIso, {
    ignoreConflict: true,
  }).run();
  if ((recorded.meta.changes ?? 0) > 0) return { kind: "ignored_stale", sequence: event.sequence };
  // The slot belongs to another delivery now: the stored identity decides
  // between an exact replay and a conflict.
  return (await classifyInboxRace(db, event, payloadHash)) ?? { kind: "conflict" };
}

/**
 * A batch guard for a derived-fact decision: the sentinel row's NULL amount
 * cannot commit, and it is selected exactly when `conditionSql` holds at the
 * write clock. An empty result inserts nothing. `binds` fill `?1..?n` of the
 * condition; the sentinel's own values follow.
 */
function ledgerFence(
  db: D1Like,
  input: {
    id: string;
    workspaceId: string;
    nowIso: string;
    conditionSql: string;
    binds: readonly unknown[];
  },
): D1StatementLike {
  const idIndex = input.binds.length + 1;
  const nowIndex = input.binds.length + 3;
  return stmt(
    db,
    `INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, created_at)
     SELECT ?${idIndex}, ?${idIndex + 1}, NULL, 'revoke', NULL, ?${nowIndex}
      WHERE ${input.conditionSql}`,
    ...input.binds,
    input.id,
    input.workspaceId,
    input.nowIso,
  );
}

/**
 * The one grant insert: a deterministic id makes a replay mint no second lot.
 *
 * `remaining_micros` is NULL when the grant would push the workspace's summed
 * lot remainder past the safe-integer domain, so the column's NOT NULL aborts
 * the whole batch instead of committing a balance no public reader can
 * represent exactly. The sum is evaluated inside the write transaction, so two
 * individually valid grants cannot race past the bound.
 */
function grantLotStatement(
  db: D1Like,
  input: {
    lotId: string;
    workspaceId: string;
    source: "subscription" | "comp" | "top_up";
    grantedMicros: number;
    expiresAt: string | null;
    catalogVersionId: string | null;
    sourceRef: string | null;
    nowIso: string;
  },
): D1StatementLike {
  return stmt(
    db,
    `INSERT INTO billing_credit_lots (
       id, workspace_id, source, granted_micros, remaining_micros, expires_at,
       sequence, catalog_version_id, source_ref, created_at
     )
     SELECT ?1, ?2, ?3, ?4,
            CASE WHEN (SELECT COALESCE(SUM(remaining_micros), 0) FROM billing_credit_lots
                        WHERE workspace_id = ?2) <= ?9 - ?4
                 THEN ?4 ELSE NULL END,
            ?5,
            (SELECT COALESCE(MAX(sequence), 0) + 1 FROM billing_credit_lots WHERE workspace_id = ?2),
            ?6, ?7, ?8
      WHERE NOT EXISTS (SELECT 1 FROM billing_credit_lots WHERE id = ?1)`,
    input.lotId,
    input.workspaceId,
    input.source,
    input.grantedMicros,
    input.expiresAt,
    input.catalogVersionId,
    input.sourceRef,
    input.nowIso,
    Number.MAX_SAFE_INTEGER,
  );
}

/** The matching `grant` entry, only for a lot that exists and is not yet granted. */
function grantEntryStatement(
  db: D1Like,
  input: { lotId: string; workspaceId: string; nowIso: string },
): D1StatementLike {
  return stmt(
    db,
    `INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, created_at)
     SELECT 'grant:' || ?1, ?2, ?1, 'grant', granted_micros, ?3
       FROM billing_credit_lots
      WHERE id = ?1
        AND NOT EXISTS (
          SELECT 1 FROM billing_credit_entries e WHERE e.lot_id = ?1 AND e.kind = 'grant')`,
    input.lotId,
    input.workspaceId,
    input.nowIso,
  );
}

/**
 * A re-announcement of the period already in force: same subscription
 * reference AND same period start. Nothing about the sale changed, so only the
 * period end (identical in practice) and the write clock move. A terminal
 * status survives — a full refund is not undone by a duplicate delivery — and so
 * do the refund, cancellation, payment and grace facts.
 */
const SUBSCRIPTION_REANNOUNCE_SQL = `
  UPDATE workspace_subscriptions
     SET current_period_end = ?2, updated_at = ?3
   WHERE workspace_id = ?1 AND subscription_ref = ?4 AND current_period_start = ?5`;

/**
 * A new sale: no stored period, a later period, or a DIFFERENT subscription
 * reference. Any of those replaces the provider state, because identity,
 * snapshot, period bounds and refund/cancellation/payment/grace all belong to
 * the subscription being replaced.
 *
 * `current_period_start <= excluded.current_period_start` keeps a late delivery
 * for an older period from moving the tenant backwards; an equal-start
 * different-reference replacement is still allowed, which is exactly how a
 * subscription swapped at the same instant is recorded.
 *
 * The payment state the new period starts with is derived from the row that is
 * live AT THE WRITE, in this same batch: an unrecovered `past_due` of the same
 * subscription keeps its status and its EXACT pinned grace deadline, because a
 * period boundary does not settle a payment problem and no later delivery must
 * be needed to restore the admission state. Any other live state — none, a
 * replacement naming another `subscriptionRef`, an inactive row, `current`, or
 * a `past_due` without a grace deadline — starts `current`/NULL.
 *
 * The live row is the whole authority: an unrecovered payment problem is
 * exactly that row's state, so the inbox is not consulted (an earlier event
 * lookup can both race the row and misread the surviving state).
 */
const SUBSCRIPTION_PERIOD_UPSERT_SQL = `
  INSERT INTO workspace_subscriptions (
    workspace_id, plan_id, status, created_at, updated_at, subscription_ref,
    catalog_version_id, current_period_start, current_period_end,
    cancel_at_period_end, payment_status, grace_until, refunded_cents
  )
  SELECT ?1, ?2, 'active', ?3, ?3, ?4, ?5, ?6, ?7, 0,
         CASE WHEN carry.carry = 1 THEN 'past_due' ELSE 'current' END,
         CASE WHEN carry.carry = 1 THEN carry.grace_until END,
         0
    FROM (
      SELECT CASE
               WHEN s.status <> 'active' THEN 0
               WHEN s.subscription_ref IS NULL OR s.subscription_ref <> ?4 THEN 0
               WHEN s.payment_status <> 'past_due' OR s.grace_until IS NULL THEN 0
               ELSE 1
             END AS carry,
             s.grace_until
        FROM (SELECT 1) AS one
        LEFT JOIN workspace_subscriptions s ON s.workspace_id = ?1
    ) AS carry
   -- The WHERE disambiguates this upsert from a join constraint after a
   -- SELECT with a FROM clause (SQLite parser requirement).
   WHERE 1
  ON CONFLICT (workspace_id) DO UPDATE SET
    updated_at = excluded.updated_at,
    plan_id = excluded.plan_id,
    status = 'active',
    subscription_ref = excluded.subscription_ref,
    catalog_version_id = excluded.catalog_version_id,
    current_period_start = excluded.current_period_start,
    current_period_end = excluded.current_period_end,
    cancel_at_period_end = 0,
    payment_status = excluded.payment_status,
    grace_until = excluded.grace_until,
    refunded_cents = 0
  WHERE workspace_subscriptions.current_period_start IS NULL
     OR workspace_subscriptions.current_period_start <= excluded.current_period_start`;

const OPERATOR_PLAN_UPSERT_SQL = `
  INSERT INTO workspace_subscriptions (
    workspace_id, plan_id, status, created_at, updated_at, subscription_ref,
    catalog_version_id, current_period_start, current_period_end,
    cancel_at_period_end, payment_status, grace_until, refunded_cents
  ) VALUES (?1, ?2, 'active', ?3, ?3, NULL, NULL, NULL, NULL, 0, 'current', NULL, 0)
  ON CONFLICT (workspace_id) DO UPDATE SET
    plan_id = excluded.plan_id,
    status = 'active',
    updated_at = excluded.updated_at,
    subscription_ref = NULL,
    catalog_version_id = NULL,
    current_period_start = NULL,
    current_period_end = NULL,
    cancel_at_period_end = 0,
    payment_status = 'current',
    grace_until = NULL,
    refunded_cents = 0`;

const AUDIT_INSERT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, ?3, 'workspace', ?4, ?5, ?6)`;

/**
 * A future period admission accepted. `catalogVersionId` is the snapshot
 * admission resolved; the deferral stores it and activation uses it verbatim,
 * so later quota publication cannot change an accepted delivery's terms.
 */
type DeferredPeriod = { kind: "deferred"; catalogVersionId: string };

/**
 * A transition builder refused on configuration — an unpriceable period, a
 * missing snapshot. It is an outcome, not a fault: the caller reports it as
 * `refused` and writes nothing. `prepare` can run more than once, and this
 * keeps the refusal distinguishable from a storage fault on every attempt.
 */
class TransitionRefused extends Error {}

/**
 * A full refund of a period that has not started yet. The statements record
 * the refund and close the matching deferral; the live period and its
 * allowance are untouched, because they belong to a different sale.
 */
type DeferredPeriodRefund = { kind: "deferredRefund"; statements: D1StatementLike[] };

/**
 * Whether a full refund already records this exact period as given back.
 * `workspace`, `subscriptionRef` and `periodStart` are SQL placeholders, so one
 * predicate serves both the refund branch and the activation fences.
 */
const periodRefundedSql = (workspace: string, reference: string, periodStart: string) => `EXISTS (
  SELECT 1 FROM billing_period_refunds r
   WHERE r.workspace_id = ${workspace} AND r.subscription_ref = ${reference}
     AND r.period_start = ${periodStart})`;

/**
 * Whether an open deferral still advertises this exact future period. The
 * deferral row stores no reference — it is read from the inbox payload — so the
 * join is the only identity both sides share.
 *
 * `?1` workspace, `?2` period start (the deferral's `due_at`), `?3` reference.
 */
const OPEN_DEFERRAL_SQL = `EXISTS (
  SELECT 1 FROM billing_deferred_events d
    JOIN billing_events e ON e.source = d.source AND e.source_event_id = d.source_event_id
   WHERE d.workspace_id = ?1 AND d.due_at = ?2
     AND d.applied_at IS NULL AND d.superseded_at IS NULL
     AND json_extract(e.payload, '$.subscriptionRef') = ?3)`;

/** Whether this exact period is the tenant's live period right now. */
async function periodIsLive(
  db: D1Like,
  workspaceId: string,
  subscriptionRef: string,
  periodStart: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT CASE WHEN ${LIVE_PERIOD_SQL} THEN 1 ELSE 0 END AS live`)
    .bind(workspaceId, periodStart, subscriptionRef)
    .first<{ live: number }>();
  return (row?.live ?? 0) === 1;
}

/** Whether this exact future period still has an open deferral. */
async function openDeferralExists(
  db: D1Like,
  workspaceId: string,
  subscriptionRef: string,
  periodStart: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT CASE WHEN ${OPEN_DEFERRAL_SQL} THEN 1 ELSE 0 END AS open`)
    .bind(workspaceId, periodStart, subscriptionRef)
    .first<{ open: number }>();
  return (row?.open ?? 0) === 1;
}

/**
 * Whether this period is the tenant's live period right now. A full refund of a
 * period that has come live is the ordinary refund of what the tenant holds,
 * never a recorded future fact.
 */
const LIVE_PERIOD_SQL = `EXISTS (
  SELECT 1 FROM workspace_subscriptions s
   WHERE s.workspace_id = ?1 AND s.subscription_ref = ?3 AND s.current_period_start = ?2)`;

/** The cumulative a full refund already recorded for this exact period, if any. */
async function recordedPeriodRefundCents(
  db: D1Like,
  workspaceId: string,
  subscriptionRef: string,
  periodStart: string,
): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT MAX(cumulative_amount_cents) AS cents FROM billing_period_refunds
        WHERE workspace_id = ?1 AND subscription_ref = ?2 AND period_start = ?3`,
    )
    .bind(workspaceId, subscriptionRef, periodStart)
    .first<{ cents: number | null }>();
  return row?.cents ?? null;
}

/**
 * The statements that record a full refund of a period that has not started.
 *
 * The fence runs first and proves the matching deferral is STILL open inside
 * the write transaction: if activation won the race, the batch aborts whole and
 * the caller's retry sees the now-live period. Nothing here names
 * `workspace_subscriptions`, so the current period, its cumulative refunded
 * cents and its lots cannot move.
 */
function deferredPeriodRefundStatements(
  db: D1Like,
  event: BillingEventEnvelope & { type: "subscription.refunded" },
  nowIso: string,
): D1StatementLike[] {
  const { subscriptionRef, periodStart, refundId, cumulativeAmountCents } = event.payload;
  return [
    ledgerFence(db, {
      id: `period-refund-fence:${refundId}`,
      workspaceId: event.workspaceId,
      nowIso,
      // Two facts must still hold at the write clock: a deferral of this period
      // is open, so the sale is still a promise, and the period is NOT the live
      // one. A sibling deferral may keep this open after activation applied
      // another, so the live check is what routes that case to the live refund.
      conditionSql: `NOT (${OPEN_DEFERRAL_SQL}) OR ${LIVE_PERIOD_SQL}`,
      binds: [event.workspaceId, periodStart, subscriptionRef],
    }),
    stmt(
      db,
      `INSERT INTO billing_period_refunds (
         source, source_event_id, workspace_id, subscription_ref, period_start,
         refund_id, kind, cumulative_amount_cents, received_at
       )
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'full', ?7, ?8)
       ON CONFLICT (workspace_id, subscription_ref, period_start, refund_id) DO NOTHING`,
      event.source,
      event.sourceEventId,
      event.workspaceId,
      subscriptionRef,
      periodStart,
      refundId,
      cumulativeAmountCents,
      nowIso,
    ),
    // Every open deferral of this period is closed at once: a period given back
    // cannot activate under any of the deliveries that announced it.
    stmt(
      db,
      `UPDATE billing_deferred_events
          SET superseded_at = ?3
        WHERE workspace_id = ?1 AND due_at = ?2
          AND applied_at IS NULL AND superseded_at IS NULL
          AND EXISTS (
            SELECT 1 FROM billing_events e
             WHERE e.source = billing_deferred_events.source
               AND e.source_event_id = billing_deferred_events.source_event_id
               AND json_extract(e.payload, '$.subscriptionRef') = ?4)`,
      event.workspaceId,
      periodStart,
      nowIso,
      subscriptionRef,
    ),
  ];
}

/**
 * The statements an ACCEPTED event contributes beyond its inbox row: the
 * validated subscription transition, its derived grant/revocation entries and
 * the operator audit row. Returns the pinned snapshot when the event names a
 * period that has not started yet, and `"ignored_stale"` when it names a
 * subscription or period that is no longer live — neither contributes a
 * statement.
 *
 * Split out of {@link applyBillingEvent} so an intake event and a deferred
 * event applied by {@link applyDueBillingEvents} run exactly the same rules.
 * Configuration faults throw, because a batch that cannot be built must not be
 * written at all.
 */
async function subscriptionTransitionStatements(
  db: D1Like,
  event: BillingEventEnvelope,
  input: {
    actorLogin?: string;
    catalogVersionId?: string | null;
    auditId?: string;
  },
  now: Date,
  nowIso: string,
  catalogStatements: D1StatementLike[],
  catalogFences: D1StatementLike[],
): Promise<D1StatementLike[] | DeferredPeriod | DeferredPeriodRefund | "ignored_stale"> {
  const statements: D1StatementLike[] = [];
  const subscription = await readSubscription(db, event.workspaceId);
  // The canonical period currently in force. A lifecycle event that names any
  // other `subscriptionRef` belongs to a subscription this tenant has already
  // replaced, so it may not touch this one or this one's lots.
  const activeRef = subscription?.subscription_ref ?? null;

  switch (event.type) {
    case "subscription.started":
    case "subscription.renewed": {
      const { subscriptionRef, planId, periodStart, periodEnd } = event.payload;
      const startMs = Date.parse(periodStart);
      const storedStartMs =
        subscription?.current_period_start === null || subscription?.current_period_start === undefined
          ? null
          : Date.parse(subscription.current_period_start);

      // A period that was fully refunded before it started is given back: a
      // re-announcement of it may not create the allowance the refund removed.
      const refundedPeriod = await db
        .prepare(`SELECT CASE WHEN ${periodRefundedSql("?1", "?2", "?3")} THEN 1 ELSE 0 END AS refunded`)
        .bind(event.workspaceId, subscriptionRef, periodStart)
        .first<{ refunded: number }>();
      if ((refundedPeriod?.refunded ?? 0) === 1) return "ignored_stale";
      // An event for a period the tenant has already moved past changes no
      // subscription state and has no financial effect, even at a higher
      // sequence: a late delivery must not rewind the live period.
      const olderPeriod = storedStartMs !== null && startMs < storedStartMs;
      if (olderPeriod) return "ignored_stale";
      // A period that has not started yet is DEFERRED, not dropped: acting now
      // would revoke the paid allowance the tenant is still using. The caller
      // schedules it and applies it once the period actually begins.
      if (startMs > now.getTime()) {
        // The scan that applies this row runs later and may be outside the
        // five-minute first-snapshot window, where a period can no longer be
        // priced from `plans`. Prove the terms NOW, while the event is still
        // repairable by the sender: a future quota profile is pinned into its
        // own snapshot here, and a period whose terms cannot be resolved is
        // refused instead of being acknowledged as an unpriceable deferral.
        // The resolved id travels with the deferral so activation uses exactly
        // these terms, whatever later quota publication or scan timing brings.
        const snapshot = await resolveCatalogVersion(
          db,
          event,
          now,
          catalogStatements,
          catalogFences,
        );
        // The read above is a preparation read. A full refund of this exact
        // period that commits since is its terminal fact, so the deferral must
        // not be scheduled either: the fence aborts the batch whole and the
        // retry records the announcement as stale.
        catalogFences.push(
          ledgerFence(db, {
            id: `period-refund-announce:${event.source}:${event.sourceEventId}`,
            workspaceId: event.workspaceId,
            nowIso,
            conditionSql: periodRefundedSql("?1", "?2", "?3"),
            binds: [event.workspaceId, subscriptionRef, periodStart],
          }),
        );
        return { kind: "deferred", catalogVersionId: snapshot.id };
      }

      const lotId = subscriptionLotId(event.workspaceId, subscriptionRef, periodStart);
      const grantApplied =
        (await db
          .prepare(`SELECT 1 AS present FROM billing_credit_lots WHERE id = ?1 AND workspace_id = ?2`)
          .bind(lotId, event.workspaceId)
          .first<{ present: number }>()) !== null;

      // Same subscription, same period, and its grant already exists: nothing
      // about the sale changed, so the one supported correction — the period
      // end — moves both the period fact and its included lot's expiry in this
      // same batch. A terminal status and the refund/cancellation/payment/grace
      // facts survive.
      if (
        subscription !== null &&
        subscription.subscription_ref === subscriptionRef &&
        storedStartMs === startMs &&
        grantApplied
      ) {
        statements.push(
          stmt(db, SUBSCRIPTION_REANNOUNCE_SQL, event.workspaceId, periodEnd, nowIso, subscriptionRef, periodStart),
          // The paid period and its allowance have ONE canonical end: a later
          // end keeps unspent included Credits usable, an earlier one stops
          // them at the displayed end. Only the lot's own deadline moves.
          stmt(
            db,
            `UPDATE billing_credit_lots SET expires_at = ?2
              WHERE id = ?1 AND workspace_id = ?3 AND source = 'subscription'`,
            lotId,
            periodEnd,
            event.workspaceId,
          ),
        );
        break;
      }

      let snapshot: BillingCatalogVersion;
      try {
        snapshot = await resolveCatalogVersion(
          db,
          event,
          now,
          catalogStatements,
          catalogFences,
          input.catalogVersionId,
        );
      } catch (err) {
        throw new Error(err instanceof Error ? err.message : "billing catalog refused the period");
      }

      const replacement =
        subscription !== null &&
        subscription.subscription_ref !== null &&
        subscription.subscription_ref !== subscriptionRef;

      statements.push(
        // The read above is a preparation read. A full refund of this exact
        // period that committed since is its terminal fact, so this batch must
        // not create the allowance that refund removed: the sentinel aborts it
        // whole, and the retry records the delivery as stale.
        ledgerFence(db, {
          id: `period-refund-announce:${event.source}:${event.sourceEventId}`,
          workspaceId: event.workspaceId,
          nowIso,
          conditionSql: periodRefundedSql("?1", "?2", "?3"),
          binds: [event.workspaceId, subscriptionRef, periodStart],
        }),
        stmt(
          db,
          SUBSCRIPTION_PERIOD_UPSERT_SQL,
          event.workspaceId,
          planId,
          nowIso,
          subscriptionRef,
          snapshot.id,
          periodStart,
          periodEnd,
        ),
      );
      if (replacement) {
        // A different subscription replaces the old one: its remaining
        // allowance was never sold for this sale, so it closes with it.
        statements.push(...expireAllSubscriptionStatements(db, event.workspaceId, nowIso));
      } else {
        // A normal renewal only closes the lots whose period already ended;
        // the live paid allowance keeps running to its own `expires_at`.
        statements.push(...expireClosedSubscriptionStatements(db, event.workspaceId, periodStart, nowIso));
      }

      const granted = includedGrantMicros(snapshot);
      if (granted !== null) {
        statements.push(
          grantLotStatement(db, {
            lotId,
            workspaceId: event.workspaceId,
            source: "subscription",
            grantedMicros: granted,
            expiresAt: periodEnd,
            catalogVersionId: snapshot.id,
            sourceRef: subscriptionRef,
            nowIso,
          }),
          grantEntryStatement(db, { lotId, workspaceId: event.workspaceId, nowIso }),
        );
      }
      break;
    }

    case "subscription.canceled": {
      if (event.payload.subscriptionRef !== activeRef) return "ignored_stale";
      statements.push(
        stmt(
          db,
          `UPDATE workspace_subscriptions SET cancel_at_period_end = 1, updated_at = ?2
            WHERE workspace_id = ?1 AND status = 'active' AND subscription_ref = ?3`,
          event.workspaceId,
          nowIso,
          activeRef,
        ),
      );
      break;
    }

    case "subscription.past_due": {
      if (event.payload.subscriptionRef !== activeRef) return "ignored_stale";
      const graceMs = (await pastDueGraceHours(db)) * 3_600_000;
      const graceUntil = new Date(Date.parse(event.effectiveAt) + graceMs).toISOString();
      statements.push(
        stmt(
          db,
          `UPDATE workspace_subscriptions
              SET payment_status = 'past_due', grace_until = ?2, updated_at = ?3
            WHERE workspace_id = ?1 AND status = 'active' AND subscription_ref = ?4`,
          event.workspaceId,
          graceUntil,
          nowIso,
          activeRef,
        ),
      );
      break;
    }

    case "subscription.recovered": {
      if (event.payload.subscriptionRef !== activeRef) return "ignored_stale";
      statements.push(
        stmt(
          db,
          `UPDATE workspace_subscriptions
              SET payment_status = 'current', grace_until = NULL, updated_at = ?2
            WHERE workspace_id = ?1 AND subscription_ref = ?3`,
          event.workspaceId,
          nowIso,
          activeRef,
        ),
      );
      break;
    }

    case "subscription.expired": {
      if (event.payload.subscriptionRef !== activeRef) return "ignored_stale";
      statements.push(
        stmt(
          db,
          `UPDATE workspace_subscriptions
              SET status = 'expired', cancel_at_period_end = 1, updated_at = ?2
            WHERE workspace_id = ?1 AND status IN ('active', 'canceled') AND subscription_ref = ?3`,
          event.workspaceId,
          nowIso,
          activeRef,
        ),
      );
      statements.push(...expireAllSubscriptionStatements(db, event.workspaceId, nowIso, { onlyRef: activeRef }));
      break;
    }

    case "subscription.refunded": {
      const { subscriptionRef, periodStart, refundId, kind, cumulativeAmountCents } = event.payload;
      // A full refund of a future period already recorded is a replay of a
      // decided fact: the ledger row is the state, so no second effect exists.
      const recordedCents = await recordedPeriodRefundCents(
        db,
        event.workspaceId,
        subscriptionRef,
        periodStart,
      );
      if (recordedCents !== null && cumulativeAmountCents <= recordedCents) {
        return "ignored_stale";
      }
      // A refund must name the period in force on the subscription in force.
      // Anything else — a replaced subscription, or the previous period of the
      // same subscription after a renewal — describes money that no longer
      // belongs to the live period. Except for one case: a period accepted but
      // not yet started is a real sale this refund gives back, and it must not
      // be lost — nor may the given-back period ever activate.
      if (subscriptionRef !== activeRef || periodStart !== subscription?.current_period_start) {
        if (
          kind === "full" &&
          (await openDeferralExists(db, event.workspaceId, subscriptionRef, periodStart))
        ) {
          return { kind: "deferredRefund", statements: deferredPeriodRefundStatements(db, event, nowIso) };
        }
        return "ignored_stale";
      }
      if (activeRef === null) {
        return "ignored_stale";
      }
      const refundedBefore = subscription?.refunded_cents ?? 0;
      // The cumulative amount is the state, so an earlier cumulative that
      // arrives after a later one is already accounted for: no second
      // revocation, and no refusal of a legitimate out-of-order delivery.
      const deltaCents = cumulativeAmountCents - refundedBefore;
      if (kind === "partial" && deltaCents <= 0) return "ignored_stale";
      // A full refund that claims less than what is already recorded describes
      // a superseded cumulative, not a state this event can reach.
      if (kind === "full" && cumulativeAmountCents < refundedBefore) return "ignored_stale";

      // The period check above is a preparation read. A renewal — including
      // one a deferred activation lands without a new inbox sequence — or a
      // smaller refund can commit between that read and this batch, and the
      // arithmetic below was derived from exactly these three facts. This
      // statement runs FIRST in the batch, so a changed period, subscription
      // or cumulative predecessor aborts everything instead of applying the
      // refund to a successor period or from a stale delta.
      statements.push(
        ledgerFence(db, {
          id: `refund-precedent:${refundId}`,
          workspaceId: event.workspaceId,
          nowIso,
          conditionSql: `NOT EXISTS (
              SELECT 1 FROM workspace_subscriptions
               WHERE workspace_id = ?1 AND subscription_ref = ?2
                 AND current_period_start = ?3 AND refunded_cents = ?4)`,
          binds: [event.workspaceId, activeRef, periodStart, refundedBefore],
        }),
      );

      if (kind === "full") {
        statements.push(
          stmt(
            db,
            `UPDATE workspace_subscriptions
                SET status = 'refunded', refunded_cents = ?2, updated_at = ?3
              WHERE workspace_id = ?1 AND refunded_cents <= ?2 AND subscription_ref = ?4`,
            event.workspaceId,
            cumulativeAmountCents,
            nowIso,
            activeRef,
          ),
        );
        statements.push(
          ...expireAllSubscriptionStatements(db, event.workspaceId, nowIso, { onlyRef: activeRef }),
          // The receipt is evidence of a terminal state: if the guarded status
          // update matched nothing (a newer cumulative already won), the whole
          // batch stays unapplied instead of recording a refund that did not
          // close the subscription.
          ledgerFence(db, {
            id: `refund-fence:${refundId}`,
            workspaceId: event.workspaceId,
            nowIso,
            conditionSql: `NOT EXISTS (
                SELECT 1 FROM workspace_subscriptions
                 WHERE workspace_id = ?1 AND status = 'refunded'
                   AND refunded_cents >= ?2 AND subscription_ref = ?3)`,
            binds: [event.workspaceId, cumulativeAmountCents, activeRef],
          }),
        );
        break;
      }

      const priceCents = await periodPriceCents(db, subscription?.catalog_version_id ?? null);
      if (priceCents === null) {
        throw new Error("partial refund needs the pinned period price and the catalog has none");
      }
      const remainingValueCents = priceCents - refundedBefore;
      if (remainingValueCents <= 0) {
        throw new Error("partial refund has no remaining subscription value");
      }
      const lots = await unusedSubscriptionLots(db, event.workspaceId, activeRef);
      const unusedMicros = lots.reduce((total, lot) => total + lot.remaining_micros, 0);
      const expectedRevoke = proportionalRevoke(unusedMicros, deltaCents, remainingValueCents);
      let toRevoke = expectedRevoke;
      for (const lot of lots) {
        if (toRevoke <= 0) break;
        const take = Math.min(lot.remaining_micros, toRevoke);
        toRevoke -= take;
        const after = lot.remaining_micros - take;
        // Entry first, guarded on the balance it explains, so a concurrent
        // consumption that already moved the lot leaves both writes inert.
        // The entry is keyed by THIS delivery, not by the business refund id:
        // a later delivery of the same refund must journal its own revocation
        // rather than silently reuse (and be excused by) an earlier one.
        statements.push(
          stmt(
            db,
            `INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, created_at)
             SELECT ?1, ?2, ?3, 'revoke', ?4, ?5
              WHERE EXISTS (
                SELECT 1 FROM billing_credit_lots
                 WHERE id = ?3 AND workspace_id = ?2 AND remaining_micros = ?6)
                AND NOT EXISTS (
                  SELECT 1 FROM billing_credit_entries WHERE id = ?1)`,
            refundRevocationEntryId(event, lot.id),
            event.workspaceId,
            lot.id,
            -take,
            nowIso,
            lot.remaining_micros,
          ),
          stmt(
            db,
            `UPDATE billing_credit_lots SET remaining_micros = ?3
              WHERE id = ?1 AND workspace_id = ?2 AND remaining_micros = ?4`,
            lot.id,
            event.workspaceId,
            after,
            lot.remaining_micros,
          ),
        );
      }
      statements.push(
        stmt(
          db,
          `UPDATE workspace_subscriptions SET refunded_cents = ?2, updated_at = ?3
            WHERE workspace_id = ?1 AND refunded_cents <= ?2 AND subscription_ref = ?4`,
          event.workspaceId,
          cumulativeAmountCents,
          nowIso,
          activeRef,
        ),
        // The cumulative and its revocation are ONE write-time fact, and the
        // proof is this delivery's OWN ledger rows: their ids carry the
        // transport identity, so no historical revocation and no coincidental
        // balance change can stand in for the revocation this batch had to
        // write. A debit that moved a chosen lot after the read (even by
        // exactly the prepared amount) leaves those inserts inert, the total
        // short of the expectation, and the whole refund retryable. The prefix
        // is length-framed, so another delivery's rows can never be counted.
        ledgerFence(db, {
          id: `refund-fence:${refundId}`,
          workspaceId: event.workspaceId,
          nowIso,
          conditionSql: `(SELECT refunded_cents FROM workspace_subscriptions WHERE workspace_id = ?1) <> ?2
            OR ?3 <> (SELECT COALESCE(-SUM(amount_micros), 0) FROM billing_credit_entries
                       WHERE workspace_id = ?1 AND kind = 'revoke' AND instr(id, ?4) = 1)`,
          binds: [
            event.workspaceId,
            cumulativeAmountCents,
            expectedRevoke,
            refundRevocationPrefix(event),
          ],
        }),
      );
      break;
    }

    case "credit.comp_granted": {
      if (input.actorLogin === undefined) {
        throw new Error("an operator comp grant needs its operator for audit");
      }
      const { grantId, amountMicros, expiresAt, reason } = event.payload;
      const lotId = `comp:${grantId}`;
      statements.push(
        grantLotStatement(db, {
          lotId,
          workspaceId: event.workspaceId,
          source: "comp",
          grantedMicros: amountMicros,
          expiresAt,
          catalogVersionId: null,
          sourceRef: reason,
          nowIso,
        }),
        grantEntryStatement(db, { lotId, workspaceId: event.workspaceId, nowIso }),
        stmt(
          db,
          AUDIT_INSERT_SQL,
          input.auditId ?? crypto.randomUUID(),
          input.actorLogin,
          "workspace.credit.grant",
          event.workspaceId,
          JSON.stringify({ grantId, amountMicros, expiresAt, reason }),
          nowIso,
        ),
      );
      break;
    }

    case "credit.top_up_purchased": {
      const { purchaseRef, packId, packVersionId, quantity, amountCents } = event.payload;
      // A distinct delivery reusing a purchaseRef is a conflicting sale, not a
      // second grant. The fence aborts the batch when a concurrent writer
      // recorded this purchase between the pre-read and the write.
      statements.push(
        ledgerFence(db, {
          id: `topup-purchase-precedent:${deliveryFrame(event)}`,
          workspaceId: event.workspaceId,
          nowIso,
          conditionSql: `EXISTS (
              SELECT 1 FROM billing_topup_purchases
               WHERE workspace_id = ?1 AND purchase_ref = ?2)`,
          binds: [event.workspaceId, purchaseRef],
        }),
      );
      const version = await readTopupCatalogVersion(db, packVersionId);
      if (version === null) {
        throw new Error(`unknown Top-Up pack version '${packVersionId}'`);
      }
      if (version.packId !== packId) {
        throw new Error(`pack version '${packVersionId}' does not belong to pack '${packId}'`);
      }
      if (version.effectiveFrom > event.effectiveAt) {
        throw new Error(
          `pack version '${packVersionId}' is not yet effective at ${event.effectiveAt}`,
        );
      }
      if (version.priceCents === null) {
        throw new Error(`Top-Up pack version '${packVersionId}' is unpriced`);
      }
      if (quantity > version.maxQuantity) {
        throw new Error(
          `quantity ${quantity} exceeds pack max quantity ${version.maxQuantity}`,
        );
      }
      const grantedMicros = computeTopupGrantMicros(version.creditMicros, quantity);
      if (BigInt(version.priceCents) * BigInt(quantity) !== BigInt(amountCents)) {
        throw new Error(
          `amountCents ${amountCents} must equal pack price ${version.priceCents} × quantity ${quantity}`,
        );
      }
      const lotId = `top_up:${event.workspaceId}:${purchaseRef}`;
      statements.push(
        grantLotStatement(db, {
          lotId,
          workspaceId: event.workspaceId,
          source: "top_up",
          grantedMicros,
          expiresAt: null,
          catalogVersionId: null,
          sourceRef: purchaseRef,
          nowIso,
        }),
        grantEntryStatement(db, { lotId, workspaceId: event.workspaceId, nowIso }),
        stmt(
          db,
          `INSERT INTO billing_topup_purchases (
             workspace_id, purchase_ref, lot_id, pack_id, pack_version_id, quantity,
             amount_cents, refunded_cents, purchased_at, created_at, updated_at
           )
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?9
            WHERE EXISTS (
              SELECT 1 FROM billing_credit_lots
               WHERE id = ?3 AND workspace_id = ?1 AND source = 'top_up' AND source_ref = ?2)
              AND NOT EXISTS (
                SELECT 1 FROM billing_topup_purchases
                 WHERE workspace_id = ?1 AND purchase_ref = ?2)`,
          event.workspaceId,
          purchaseRef,
          lotId,
          packId,
          packVersionId,
          quantity,
          amountCents,
          event.effectiveAt,
          nowIso,
        ),
      );
      break;
    }

    case "credit.top_up_refunded": {
      const { purchaseRef, refundId, kind, amountCents, cumulativeAmountCents } = event.payload;
      const purchase = await db
        .prepare(
          `SELECT lot_id, amount_cents, refunded_cents
             FROM billing_topup_purchases WHERE workspace_id = ?1 AND purchase_ref = ?2`,
        )
        .bind(event.workspaceId, purchaseRef)
        .first<{ lot_id: string; amount_cents: number; refunded_cents: number }>();
      if (purchase === null) {
        throw new Error(`unknown Top-Up purchase '${purchaseRef}'`);
      }
      const expectedLotId = `top_up:${event.workspaceId}:${purchaseRef}`;
      const lot = await db
        .prepare(
          `SELECT id, source, remaining_micros FROM billing_credit_lots
            WHERE id = ?1 AND workspace_id = ?2`,
        )
        .bind(purchase.lot_id, event.workspaceId)
        .first<{ id: string; source: string; remaining_micros: number }>();
      if (
        lot === null ||
        lot.source !== "top_up" ||
        lot.id !== expectedLotId ||
        purchase.lot_id !== expectedLotId
      ) {
        throw new Error(`Top-Up purchase '${purchaseRef}' does not own its Top-Up lot`);
      }
      if (amountCents !== purchase.amount_cents) {
        throw new Error(
          `refund amountCents ${amountCents} does not match purchase total ${purchase.amount_cents}`,
        );
      }
      if (cumulativeAmountCents > amountCents) {
        throw new Error(
          `cumulativeAmountCents ${cumulativeAmountCents} exceeds purchase total ${amountCents}`,
        );
      }
      if (kind === "full" && cumulativeAmountCents !== amountCents) {
        throw new Error(
          `a full refund must record the full purchase total ${amountCents}, got ${cumulativeAmountCents}`,
        );
      }
      const refundedBefore = purchase.refunded_cents;
      const deltaCents = cumulativeAmountCents - refundedBefore;
      if (deltaCents <= 0) return "ignored_stale";
      const remainingValueCents = amountCents - refundedBefore;
      const toRevoke =
        kind === "full"
          ? lot.remaining_micros
          : computeTopupRevokeMicros(lot.remaining_micros, deltaCents, remainingValueCents);
      const frame = deliveryFrame(event);
      statements.push(
        ledgerFence(db, {
          id: `topup-refund-precedent:${frame}`,
          workspaceId: event.workspaceId,
          nowIso,
          conditionSql: `NOT EXISTS (
              SELECT 1 FROM billing_topup_purchases
               WHERE workspace_id = ?1 AND purchase_ref = ?2
                 AND refunded_cents = ?3 AND amount_cents = ?4 AND lot_id = ?5)`,
          binds: [
            event.workspaceId,
            purchaseRef,
            refundedBefore,
            purchase.amount_cents,
            expectedLotId,
          ],
        }),
      );
      if (toRevoke > 0) {
        const after = lot.remaining_micros - toRevoke;
        statements.push(
          stmt(
            db,
            `INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, created_at)
             SELECT ?1, ?2, ?3, 'revoke', ?4, ?5
              WHERE EXISTS (
                SELECT 1 FROM billing_credit_lots
                 WHERE id = ?3 AND workspace_id = ?2 AND source = 'top_up' AND remaining_micros = ?6)
                AND NOT EXISTS (
                  SELECT 1 FROM billing_credit_entries WHERE id = ?1)`,
            refundRevocationEntryId(event, lot.id),
            event.workspaceId,
            lot.id,
            -toRevoke,
            nowIso,
            lot.remaining_micros,
          ),
          stmt(
            db,
            `UPDATE billing_credit_lots SET remaining_micros = ?3
              WHERE id = ?1 AND workspace_id = ?2 AND source = 'top_up' AND remaining_micros = ?4`,
            lot.id,
            event.workspaceId,
            after,
            lot.remaining_micros,
          ),
        );
      }
      statements.push(
        stmt(
          db,
          `UPDATE billing_topup_purchases SET refunded_cents = ?2, updated_at = ?3
            WHERE workspace_id = ?1 AND purchase_ref = ?4 AND refunded_cents <= ?2`,
          event.workspaceId,
          cumulativeAmountCents,
          nowIso,
          purchaseRef,
        ),
        ledgerFence(db, {
          id: `topup-refund-fence:${frame}`,
          workspaceId: event.workspaceId,
          nowIso,
          conditionSql: `(SELECT refunded_cents FROM billing_topup_purchases
                            WHERE workspace_id = ?1 AND purchase_ref = ?2) <> ?3
            OR ?4 <> (SELECT COALESCE(-SUM(amount_micros), 0) FROM billing_credit_entries
                       WHERE workspace_id = ?1 AND kind = 'revoke' AND instr(id, ?5) = 1)`,
          binds: [
            event.workspaceId,
            purchaseRef,
            cumulativeAmountCents,
            toRevoke,
            refundRevocationPrefix(event),
          ],
        }),
      );
      break;
    }

    case "operator.plan_override": {
      if (input.actorLogin === undefined) {
        throw new Error("an operator plan override needs its operator for audit");
      }
      const exists = await db
        .prepare(`SELECT 1 AS found FROM plans WHERE id = ?1`)
        .bind(event.payload.planId)
        .first<{ found: number }>();
      if (exists === null) {
        throw new Error(`unknown plan '${event.payload.planId}'`);
      }
      const before = (await resolveWorkspacePlan(db, event.workspaceId, "saas")).id;
      // The override opens a fresh operator period: provider state, refund and
      // grace belong to the period it replaced. Lots are untouched.
      statements.push(
        stmt(db, OPERATOR_PLAN_UPSERT_SQL, event.workspaceId, event.payload.planId, nowIso),
        // The replaced provider period's allowance is closed with it, or the
        // workspace would keep spendable Credits no subscription can account
        // for. `source = 'subscription'` is what keeps top-up and comp lots —
        // and every ledger row — intact.
        ...expireAllSubscriptionStatements(db, event.workspaceId, nowIso),
        stmt(
          db,
          AUDIT_INSERT_SQL,
          input.auditId ?? crypto.randomUUID(),
          input.actorLogin,
          "workspace.plan.set",
          event.workspaceId,
          JSON.stringify({ before, after: event.payload.planId }),
          nowIso,
        ),
      );
      break;
    }
  }

  return statements;
}

/**
 * Apply one canonical event.
 *
 * Validation, duplicate/conflict detection and stale ordering are pure reads
 * before the write; the accepted event then commits its inbox row, the
 * subscription transition, its derived ledger statements, its audit row and the
 * projection refresh in ONE batch — so a refresh that the schema refuses takes
 * the whole event with it instead of leaving facts unexplained by the read
 * model. A duplicate replay runs the same refresh (a stale projection is
 * repaired) without repeating any financial effect.
 */
export async function applyBillingEvent(
  db: D1Like,
  input: ApplyBillingEventInput,
  now: Date = new Date(),
): Promise<BillingEventOutcome> {
  const parsed = await parseBillingEvent(input.event);
  if (!parsed.ok) return { kind: "rejected", code: parsed.code, field: parsed.field };
  const event = parsed.event;
  const local = input.localSource !== undefined;
  if (local && event.source !== input.localSource) {
    // A local writer may only mint the source it owns.
    return { kind: "rejected", code: "source", field: "source" };
  }
  if (input.allowedSource !== undefined && event.source !== input.allowedSource) {
    // The transport authenticated a principal that may not claim this source.
    return { kind: "rejected", code: "source", field: "source" };
  }
  const nowIso = now.toISOString();

  // Stored identity first, so an exact replay keeps its frozen position: this
  // is the only path on which a stored version-1 delivery is still answered,
  // and a receipt carries the position that was actually stored.
  const existing = await db
    .prepare(
      `SELECT payload_hash, sequence FROM billing_events WHERE source = ?1 AND source_event_id = ?2`,
    )
    .bind(event.source, event.sourceEventId)
    .first<{ payload_hash: string; sequence: number }>();
  if (existing !== null) {
    if (existing.payload_hash !== parsed.payloadHash) return { kind: "conflict" };
    // A recorded period refund changed no subscription fact and wrote no
    // projection, so its replay has nothing to repair: it is a receipt read,
    // not a write.
    const periodRefundReplay =
      event.type === "subscription.refunded" &&
      (await db
        .prepare(
          `SELECT 1 AS present FROM billing_period_refunds
            WHERE source = ?1 AND source_event_id = ?2`,
        )
        .bind(event.source, event.sourceEventId)
        .first<{ present: number }>()) !== null;
    if (!periodRefundReplay) {
      await billingProjectionStatement(db, event.workspaceId, nowIso).run();
    }
    return { kind: "duplicate", sequence: existing.sequence };
  }

  // Version 1 ordered one tenant's events as one stream. Only its stored
  // replays may still speak it; a new delivery under it would be renumbered by
  // the source partition, so it is refused before any row exists.
  if (event.version === 1) return { kind: "rejected", code: "version", field: "version" };

  if (!(await workspaceExists(db, event.workspaceId))) {
    return { kind: "refused", reason: `unknown workspace '${event.workspaceId}'` };
  }

  if (!local) {
    // The ordering decision is scoped to this delivery's own source stream: a
    // position in another stream neither blocks nor stales it.
    const order = await db
      .prepare(
        `SELECT COALESCE(MAX(sequence), 0) AS max_seq,
                (SELECT 1 FROM billing_events
                  WHERE workspace_id = ?1 AND source = ?2 AND sequence = ?3) AS occupied
           FROM billing_events WHERE workspace_id = ?1 AND source = ?2`,
      )
      .bind(event.workspaceId, event.source, event.sequence)
      .first<{ max_seq: number; occupied: number | null }>();
    if (event.sequence <= (order?.max_seq ?? 0)) {
      // A free lower slot is recorded once as stale and changes nothing; an
      // occupied one already belongs to another delivery, so it is a retryable
      // conflict rather than a second receipt for the same position.
      if (order?.occupied) return { kind: "conflict" };
      return recordStaleReceipt(db, event, parsed.payloadHash, nowIso);
    }
  }

  if (event.type === "credit.top_up_purchased") {
    // A distinct delivery for an already-recorded purchaseRef conflicts before
    // any preparation; the exact same-sourceEventId replay above is a duplicate.
    const recorded = await db
      .prepare(
        `SELECT 1 AS found FROM billing_topup_purchases WHERE workspace_id = ?1 AND purchase_ref = ?2`,
      )
      .bind(event.workspaceId, event.payload.purchaseRef)
      .first<{ found: number }>();
    if (recorded !== null) return { kind: "conflict" };
  }

  type Prepared =
    | { kind: "stale" }
    | {
        kind: "batch";
        statements: D1StatementLike[];
        deferred: boolean;
        dueAt: string;
        periodRefund: boolean;
      };

  // The batch is prepared from reads and then written; a period-refund fence
  // losing to a concurrent activation makes that preparation wrong, so the
  // preparation is what a retry repeats.
  const prepare = async (): Promise<Prepared> => {
    let transition: D1StatementLike[] | DeferredPeriod | DeferredPeriodRefund | "ignored_stale";
    const catalogStatements: D1StatementLike[] = [];
    const catalogFences: D1StatementLike[] = [];
    try {
      transition = await subscriptionTransitionStatements(
        db,
        event,
        input,
        now,
        nowIso,
        catalogStatements,
        catalogFences,
      );
    } catch (err) {
      throw new TransitionRefused(
        err instanceof Error ? err.message : "the event could not be applied",
      );
    }
    // Only a gateway period transition can be deferred, refunded or stale. A
    // local writer whose event stopped applying is a writer bug, and must not
    // acknowledge a receipt for an effect it did not write.
    if (local && !Array.isArray(transition)) {
      throw new Error(
        `local ${event.type} did not apply (${transition === "ignored_stale" ? "ignored_stale" : "deferred"})`,
      );
    }
    if (transition === "ignored_stale") return { kind: "stale" };

    const dueAt =
      event.type === "subscription.started" || event.type === "subscription.renewed"
        ? event.payload.periodStart
        : nowIso;
    let deferred = false;
    let effect: D1StatementLike[];
    if (Array.isArray(transition)) {
      effect = [...transition, billingProjectionStatement(db, event.workspaceId, nowIso)];
    } else if (transition.kind === "deferred") {
      deferred = true;
      effect = [deferStatement(db, event, dueAt, transition.catalogVersionId)];
    } else {
      // An accepted fiscal fact: the refund and the deferral it closes commit
      // with the receipt. The live period is absent from this batch by design.
      effect = transition.statements;
    }

    // The ordering decision is fenced at the write: the receipt lands only
    // while no event at or past this sequence exists in this source stream, and
    // the guard aborts the batch when a concurrent writer took that ordering. A
    // local event's position comes from the allocation statement in this same
    // batch, so the guard rolls the allocation back too. Nothing below can
    // commit an effect without its receipt.
    const openingPosition =
      input.localSource === undefined
        ? null
        : await nextAllocationPosition(db, event.workspaceId, input.localSource);
    const statements: D1StatementLike[] = [];
    if (input.localSource !== undefined && openingPosition !== null) {
      statements.push(
        allocateSequenceStatement(db, event.workspaceId, input.localSource, openingPosition),
        allocationGuardStatement(db, event.workspaceId, input.localSource),
      );
    }
    statements.push(
      admissionStatement(db, event),
      inboxStatement(db, event, parsed.payloadHash, deferred ? "deferred" : "applied", nowIso, local
        ? { live: true, allocatedSequence: true }
        : { ordered: true }),
      inboxGuardStatement(db, event),
      ...catalogStatements,
      ...catalogFences,
    );
    statements.push(...effect);
    return {
      kind: "batch",
      statements,
      deferred,
      dueAt,
      periodRefund: !Array.isArray(transition) && transition.kind === "deferredRefund",
    };
  };

  let prepared: Prepared;
  try {
    prepared = await prepare();
  } catch (err) {
    if (err instanceof TransitionRefused) return { kind: "refused", reason: err.message };
    throw err;
  }
  if (prepared.kind === "stale") return recordStaleReceipt(db, event, parsed.payloadHash, nowIso);

  for (let attempt = 0; ; attempt += 1) {
    try {
      await db.batch(prepared.statements);
      break;
    } catch (err) {
      // The period-refund fence proves the deferral was still open, so a refusal
      // means activation committed first. Re-preparing reads the now-live period
      // and takes the ordinary live-refund branch; the aborted batch left
      // nothing behind, so the second attempt cannot duplicate an effect.
      const refundPayload =
        prepared.periodRefund && event.type === "subscription.refunded" ? event.payload : null;
      if (
        attempt === 0 &&
        refundPayload !== null &&
        (!(await openDeferralExists(
          db,
          event.workspaceId,
          refundPayload.subscriptionRef,
          refundPayload.periodStart,
        )) ||
          (await periodIsLive(
            db,
            event.workspaceId,
            refundPayload.subscriptionRef,
            refundPayload.periodStart,
          )))
      ) {
        prepared = await prepare();
        if (prepared.kind === "stale") return recordStaleReceipt(db, event, parsed.payloadHash, nowIso);
        continue;
      }
      // The same-period announcement fence above fires when a full refund of
      // this exact period committed after the preparation read: the period is
      // given back, so the delivery is recorded as stale and grants nothing.
      if (
        attempt === 0 &&
        (event.type === "subscription.started" || event.type === "subscription.renewed")
      ) {
        const refunded = await db
          .prepare(
            `SELECT CASE WHEN ${periodRefundedSql("?1", "?2", "?3")} THEN 1 ELSE 0 END AS refunded`,
          )
          .bind(event.workspaceId, event.payload.subscriptionRef, event.payload.periodStart)
          .first<{ refunded: number }>();
        if ((refunded?.refunded ?? 0) === 1) {
          return recordStaleReceipt(db, event, parsed.payloadHash, nowIso);
        }
      }
      // Only the exact persisted identity with the same payload hash is a
      // duplicate. A lost ordering or slot is a recoverable conflict, so the
      // sender retries instead of being told a dropped event succeeded.
      const raced = await classifyInboxRace(db, event, parsed.payloadHash, local);
      if (raced !== null) return raced;
      if (event.type === "credit.top_up_purchased") {
        // The purchase fence aborted this batch because a concurrent delivery
        // recorded the same purchaseRef first: the loser is a conflict, not a
        // retryable storage fault, and writes no receipt.
        const recorded = await db
          .prepare(
            `SELECT 1 AS found FROM billing_topup_purchases WHERE workspace_id = ?1 AND purchase_ref = ?2`,
          )
          .bind(event.workspaceId, event.payload.purchaseRef)
          .first<{ found: number }>();
        if (recorded !== null) return { kind: "conflict" };
      }
      if (!(await workspaceExists(db, event.workspaceId))) {
        return { kind: "refused", reason: `workspace '${event.workspaceId}' is retired` };
      }
      // The allocation statement is a compare-and-set and its zero-row sentinel
      // names `billing allocation race`: that contention is the ONLY retryable
      // failure. A business refusal, a fence or a storage fault is the caller's
      // answer even when another writer advanced a counter meanwhile.
      if (input.localSource !== undefined && isBillingAllocationRace(err)) {
        return { kind: "conflict" };
      }
      throw err;
    }
  }

  // A local receipt reads back exactly what its own row committed, so a
  // concurrent allocation can never misreport the position.
  const sequence = local
    ? await storedSequence(db, event.source, event.sourceEventId)
    : event.sequence;
  return prepared.deferred
    ? { kind: "deferred", sequence, dueAt: prepared.dueAt }
    : { kind: "applied", sequence, type: event.type };
}

/**
 * Schedule an accepted-but-not-yet-due event. The primary key is the inbox
 * identity, so a repeated early delivery (which is itself a duplicate before it
 * reaches here) can never schedule a second row, and the row cannot exist
 * without its inbox evidence. `catalogVersionId` is the snapshot admission
 * resolved: it prices the period at activation, whatever later publication or
 * scan timing brings.
 */
function deferStatement(
  db: D1Like,
  event: BillingEventEnvelope,
  dueAt: string,
  catalogVersionId: string,
): D1StatementLike {
  return stmt(
    db,
    `INSERT INTO billing_deferred_events (
       source, source_event_id, workspace_id, due_at, catalog_version_id, applied_at
     )
     SELECT ?1, ?2, ?3, ?4, ?5, NULL
      WHERE EXISTS (
        SELECT 1 FROM billing_events WHERE source = ?1 AND source_event_id = ?2)
     ON CONFLICT (source, source_event_id) DO NOTHING`,
    event.source,
    event.sourceEventId,
    event.workspaceId,
    dueAt,
    catalogVersionId,
  );
}

/**
 * How many deferred rows one scan may take. A tick applies at most this many
 * and leaves the rest pending, so a large backlog drains across ticks instead
 * of holding one invocation past its budget — and a row whose application
 * keeps failing is retried on a later tick, not in the same call.
 */
export const BILLING_DUE_ROW_CAP = 100;

/**
 * One bucket's rows. The scan reads TWO bounded sets and merges them, because
 * a single order cannot serve both needs: newest work must not starve retries,
 * and retries must not starve newer work.
 *
 * - `attempted` = retries: rows already tried, least recently attempted first.
 * - `!attempted` = fresh work: rows never tried, oldest due first.
 *
 * Each bucket carries its own `LIMIT ?2`, so one bucket can fill the whole batch
 * when the other is empty (a quiet tick that just has a big backlog).
 */
const dueBucketSql = (condition: string) => `
      SELECT d.source, d.source_event_id, d.workspace_id, d.due_at,
              d.catalog_version_id, e.payload, e.sequence,
              json_extract(e.payload, '$.subscriptionRef') AS subscription_ref
         FROM billing_deferred_events d
         JOIN billing_events e ON e.source = d.source AND e.source_event_id = d.source_event_id
        WHERE d.applied_at IS NULL AND d.superseded_at IS NULL AND d.due_at <= ?1
          AND d.last_attempt_at ${condition}`;

/**
 * Retries take at most half the batch: the other half stays reserved for work
 * that has never been tried, so a steady drip of new due events still gets
 * served every tick. When a bucket cannot fill its share the other one takes
 * the remainder, so a tick is only ever under-filled when there is nothing
 * left to take.
 */
const retryRowCap = (limit: number): number => Math.ceil(limit / 2);

export type ApplyDueBillingEventsResult = {
  /** Deferred events the scan examined. */
  examined: number;
  /** Events applied by this call, in due order. */
  applied: number;
  /** Events marked superseded instead of applied, because the tenant moved on. */
  superseded: number;
  /** Events examined whose deferred application was itself deferred again. */
  stillDeferred: number;
};

/**
 * Whether the tenant's entitlement has moved past a deferral's period.
 *
 * A deferral promises a period that has not begun yet, so only a later event
 * that actually changed the tenant's entitlement can cancel it: a cancellation,
 * expiry or refund of the SAME subscription, a period transition that replaces
 * it or moves it forward, an operator override, or retirement. A later comp
 * grant and a later `past_due`/`recovered` are payment bookkeeping, not a
 * different entitlement, so they do NOT supersede a paid renewal.
 *
 * "Actually changed" includes a later event that was itself deferred and has
 * since been applied: its inbox outcome stays `deferred` by design, so the
 * deferral row's `applied_at` is the evidence that this decision took effect.
 * Otherwise an older deferral could overwrite the newer one it lands behind.
 *
 * `?3` is the deferred event's `subscriptionRef`, `?4` its `periodStart`, and
 * `?5`/`?6` its source and source event id. Positions are compared only inside
 * that source (`later.source = ?5 AND later.sequence > ?2`); an operator
 * override or system retirement is compared by its ADMISSION ORDINAL instead,
 * because its authority is not a number shared with this stream.
 */
const SUPERSEDED_SQL = `
  EXISTS (
    SELECT 1 FROM billing_events later
     WHERE later.workspace_id = ?1
       AND (
         later.outcome = 'applied'
         OR EXISTS (
           SELECT 1 FROM billing_deferred_events later_d
            WHERE later_d.source = later.source
              AND later_d.source_event_id = later.source_event_id
              AND later_d.applied_at IS NOT NULL)
       )
       AND (
         -- A terminal operator or system decision crosses the stream boundary
         -- only when it was ADMITTED after this deferral: a decision the
         -- operator took before the tenant bought the period did not displace
         -- it, and an arbitrary older override must not cancel a later sale.
         -- The admission ordinal is assigned inside the applying batch, so it
         -- is commit order rather than a caller clock.
         (
           (
             later.type = 'operator.plan_override'
             OR (later.type = 'subscription.expired' AND later.source = 'system')
           )
           AND (
             SELECT later_admission.ordinal
               FROM billing_event_admission_order later_admission
              WHERE later_admission.source = later.source
                AND later_admission.source_event_id = later.source_event_id
           ) > COALESCE(
             (
               SELECT deferred_admission.ordinal
                 FROM billing_event_admission_order deferred_admission
                WHERE deferred_admission.source = ?5
                  AND deferred_admission.source_event_id = ?6
             ),
             0
           )
         )
         OR (
           -- Everything else compares positions only inside one source stream.
           later.source = ?5
           AND later.sequence > ?2
           AND (
             (
               later.type IN ('subscription.canceled', 'subscription.expired')
               AND json_extract(later.payload, '$.subscriptionRef') = ?3
             )
             OR (
               -- A partial refund leaves the subscription in force (it only
               -- revokes some unused value), so the deferred renewal must still
               -- be granted. A full refund is one of two different facts: one a
               -- future period recorded as given back — that is that period's
               -- own fact and may not cancel a different future period — and
               -- one that closed the live subscription, after which every
               -- future period of that reference is moot.
               later.type = 'subscription.refunded'
               AND json_extract(later.payload, '$.subscriptionRef') = ?3
               AND json_extract(later.payload, '$.kind') = 'full'
               AND (
                 NOT EXISTS (
                   SELECT 1 FROM billing_period_refunds r
                    WHERE r.source = later.source
                      AND r.source_event_id = later.source_event_id)
                 OR json_extract(later.payload, '$.periodStart') = ?4
               )
             )
             OR (
               later.type IN ('subscription.started', 'subscription.renewed')
               AND (
                 json_extract(later.payload, '$.subscriptionRef') <> ?3
                 OR json_extract(later.payload, '$.periodStart') >= ?4
               )
             )
           )
         )
       ))
  OR NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ?1 AND w.deleted_at IS NULL)
  -- A full refund of this exact period is that period's terminal fact, whatever
  -- stream it arrived on: nothing about it may activate.
  OR ${periodRefundedSql("?1", "?3", "?4")}`;

/** Whether this deferral is still open (neither applied nor superseded). */
const ACTIONABLE_DEFERRAL_SQL = `NOT EXISTS (
    SELECT 1 FROM billing_deferred_events d
     WHERE d.source = ?5 AND d.source_event_id = ?6
       AND d.applied_at IS NULL AND d.superseded_at IS NULL)`;

/**
 * The activation batch's own fence: `SUPERSEDED_SQL`, the live-deferral check
 * and the retirement check evaluated INSIDE the write transaction. A decision
 * committed between the scan's read and this batch therefore aborts it whole,
 * instead of being overwritten by an activation prepared from stale reads.
 */
function deferredFenceStatement(
  db: D1Like,
  row: {
    source: string;
    source_event_id: string;
    workspace_id: string;
    sequence: number;
    due_at: string;
    subscription_ref: string | null;
  },
  nowIso: string,
): D1StatementLike {
  return ledgerFence(db, {
    id: `deferred-fence:${row.source}:${row.source_event_id}`,
    workspaceId: row.workspace_id,
    nowIso,
    conditionSql: `(${SUPERSEDED_SQL}) OR ${ACTIONABLE_DEFERRAL_SQL}`,
    binds: [
      row.workspace_id,
      row.sequence,
      row.subscription_ref ?? "",
      row.due_at,
      row.source,
      row.source_event_id,
    ],
  });
}

/**
 * Apply the deferred events whose period has started.
 *
 * Each event is re-validated and re-applied through the SAME transition builder
 * as an intake event, so a deferred renewal produces exactly the grant and
 * expiry effects a live delivery would. The inbox row is the evidence and is
 * never rewritten; only `applied_at` moves, and only after the application
 * batch commits — so a crash between them leaves the event due, and a repeated
 * scan re-runs the same transition, whose deterministic lot id makes the second
 * application a no-op. `now` is the clock the scan and every application use.
 */
export async function applyDueBillingEvents(
  db: D1Like,
  now: Date = new Date(),
  limit: number = BILLING_DUE_ROW_CAP,
): Promise<ApplyDueBillingEventsResult> {
  const nowIso = now.toISOString();
  type DueRow = {
    source: string;
    source_event_id: string;
    workspace_id: string;
    due_at: string;
    catalog_version_id: string | null;
    payload: string;
    sequence: number;
    subscription_ref: string | null;
  };
  /** What one row's application decided, so the scan can count it. */
  type DeferredRowOutcome = "applied" | "superseded" | "stillDeferred" | "none";
  const bucket = async (condition: string, order: string): Promise<DueRow[]> =>
    (
      await db
        .prepare(`${dueBucketSql(condition)} ORDER BY ${order} LIMIT ?2`)
        .bind(nowIso, limit)
        .all<DueRow>()
    ).results;
  const retries = await bucket(
    "IS NOT NULL",
    "d.last_attempt_at, d.due_at, d.source, d.source_event_id",
  );
  const fresh = await bucket("IS NULL", "d.due_at, d.source, d.source_event_id");
  const retryShare = retries.slice(0, retryRowCap(limit));
  const rows = retryShare.concat(fresh.slice(0, limit - retryShare.length));
  if (rows.length < limit) {
    // One bucket was short: the other one fills the batch.
    rows.push(...retries.slice(retryShare.length, retryShare.length + (limit - rows.length)));
  }

  // One row is applied by one function so a row-local failure can be caught by
  // the scan that owns the batch: a single repeatedly failing row must keep its
  // retry position without aborting the rows behind it.
  const settleRow = async (row: DueRow): Promise<DeferredRowOutcome> => {
    // Stamp the attempt BEFORE any effect is written. A row that throws below
    // keeps this stamp (its own write already committed), so the next scan
    // orders it behind rows that have not been tried yet.
    await stmt(
      db,
      `UPDATE billing_deferred_events SET last_attempt_at = ?3
        WHERE source = ?1 AND source_event_id = ?2 AND applied_at IS NULL AND superseded_at IS NULL`,
      row.source,
      row.source_event_id,
      nowIso,
    ).run();

    // Only a period transition is deferred, so its identity is available; a row
    // that somehow lacks one is compared by its empty identity, which no later
    // event can match.
    const stillRelevant = await db
      .prepare(`SELECT CASE WHEN ${SUPERSEDED_SQL} THEN 0 ELSE 1 END AS relevant`)
      .bind(
        row.workspace_id,
        row.sequence,
        row.subscription_ref ?? "",
        row.due_at,
        row.source,
        row.source_event_id,
      )
      .first<{ relevant: number }>();
    if ((stillRelevant?.relevant ?? 0) === 0) {
      await stmt(
        db,
        `UPDATE billing_deferred_events SET superseded_at = ?3
          WHERE source = ?1 AND source_event_id = ?2 AND applied_at IS NULL AND superseded_at IS NULL`,
        row.source,
        row.source_event_id,
        nowIso,
      ).run();
      return "superseded";
    }

    let raw: unknown;
    try {
      raw = JSON.parse(row.payload);
    } catch {
      throw new Error(`deferred event '${row.source}/${row.source_event_id}' has an unreadable payload`);
    }
    const stored = await db
      .prepare(
        `SELECT workspace_id, sequence, occurred_at, effective_at, type
           FROM billing_events WHERE source = ?1 AND source_event_id = ?2`,
      )
      .bind(row.source, row.source_event_id)
      .first<{
        workspace_id: string;
        sequence: number;
        occurred_at: string;
        effective_at: string;
        type: string;
      }>();
    if (stored === null) return "none";

    const parsed = await parseBillingEvent({
      version: BILLING_EVENT_VERSION,
      source: row.source,
      sourceEventId: row.source_event_id,
      workspaceId: stored.workspace_id,
      sequence: stored.sequence,
      type: stored.type,
      occurredAt: stored.occurred_at,
      effectiveAt: stored.effective_at,
      payload: raw,
    });
    if (!parsed.ok) {
      throw new Error(
        `deferred event '${row.source}/${row.source_event_id}' is no longer canonical: ${parsed.code}/${parsed.field}`,
      );
    }

    const event = parsed.event;
    // The payment state this activation carries is derived INSIDE its write
    // batch from the live row, exactly like immediate intake, so a `past_due` or
    // `recovered` committed after this scan's reads can neither be reverted nor
    // reinstated by a renewal prepared from stale evidence.
    // A deferral is only ever a period transition; a refund cannot reach this
    // scan. Should one appear, the row is evidence this path cannot decide, so
    // it closes as superseded rather than being written from a wrong branch.
    let transition: D1StatementLike[] | DeferredPeriod | "ignored_stale";
    const catalogStatements: D1StatementLike[] = [];
    const catalogFences: D1StatementLike[] = [];
    try {
      const prepared = await subscriptionTransitionStatements(
        db,
        event,
        { catalogVersionId: row.catalog_version_id },
        now,
        nowIso,
        catalogStatements,
        catalogFences,
      );
      transition =
        !Array.isArray(prepared) && prepared !== "ignored_stale" && prepared.kind === "deferredRefund"
          ? "ignored_stale"
          : prepared;
    } catch (err) {
      // The event is due but its configuration is broken: leave it due so a
      // fixed configuration can apply it, instead of dropping it.
      console.error(
        JSON.stringify({
          event: "billing_deferred_apply_failed",
          source_event_id: row.source_event_id,
          detail: err instanceof Error ? err.message : String(err),
        }),
      );
      return "stillDeferred";
    }
    if (!Array.isArray(transition) && transition !== "ignored_stale") {
      return "stillDeferred";
    }

    // A transition that no longer belongs to the live period wrote nothing;
    // the deferral is moot, so it is closed as superseded — never as applied,
    // because `applied_at` is the evidence a later deferral is judged by.
    if (transition === "ignored_stale") {
      const marked = await stmt(
        db,
        `UPDATE billing_deferred_events SET superseded_at = ?3
          WHERE source = ?1 AND source_event_id = ?2 AND applied_at IS NULL AND superseded_at IS NULL`,
        row.source,
        row.source_event_id,
        nowIso,
      ).run();
      return (marked.meta.changes ?? 0) > 0 ? "superseded" : "none";
    }

    // The fence is the FIRST statement, so a decision, a retirement or another
    // scan that landed after the relevance read aborts this batch before any
    // effect is written.
    const statements: D1StatementLike[] = [
      deferredFenceStatement(db, row, nowIso),
      ...catalogStatements,
      ...catalogFences,
      ...transition,
      billingProjectionStatement(db, event.workspaceId, nowIso),
      stmt(
        db,
        `UPDATE billing_deferred_events SET applied_at = ?3
          WHERE source = ?1 AND source_event_id = ?2
            AND applied_at IS NULL AND superseded_at IS NULL`,
        event.source,
        event.sourceEventId,
        nowIso,
      ),
    ];

    try {
      await db.batch(statements);
    } catch (err) {
      // A concurrent scan that already resolved this row owns the outcome.
      const state = await db
        .prepare(
          `SELECT applied_at, superseded_at FROM billing_deferred_events
            WHERE source = ?1 AND source_event_id = ?2`,
        )
        .bind(row.source, row.source_event_id)
        .first<{ applied_at: string | null; superseded_at: string | null }>();
      if (state?.applied_at != null || state?.superseded_at != null) return "none";
      // The fence fired because the tenant moved on inside this batch's window:
      // close the deferral as superseded instead of retrying a moot decision.
      const moved = await db
        .prepare(`SELECT CASE WHEN ${SUPERSEDED_SQL} THEN 1 ELSE 0 END AS moved`)
        .bind(
          row.workspace_id,
          row.sequence,
          row.subscription_ref ?? "",
          row.due_at,
          row.source,
          row.source_event_id,
        )
        .first<{ moved: number }>();
      if ((moved?.moved ?? 0) === 1) {
        const marked = await stmt(
          db,
          `UPDATE billing_deferred_events SET superseded_at = ?3
            WHERE source = ?1 AND source_event_id = ?2 AND applied_at IS NULL AND superseded_at IS NULL`,
          row.source,
          row.source_event_id,
          nowIso,
        ).run();
        return (marked.meta.changes ?? 0) > 0 ? "superseded" : "none";
      }
      if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
        // A concurrent scan applied it first; that run owns the effect.
        return "none";
      }
      throw err;
    }
    return "applied";
  };

  let applied = 0;
  let superseded = 0;
  let stillDeferred = 0;
  for (const row of rows) {
    let outcome: DeferredRowOutcome;
    try {
      outcome = await settleRow(row);
    } catch (err) {
      // A row-local failure — an unreadable payload, a broken configuration or
      // a write the database refused — keeps the row pending at its retry
      // position and lets the rest of this batch proceed.
      console.error(
        JSON.stringify({
          event: "billing_deferred_apply_failed",
          source_event_id: row.source_event_id,
          detail: err instanceof Error ? err.message : String(err),
        }),
      );
      outcome = "stillDeferred";
    }
    if (outcome === "applied") applied += 1;
    else if (outcome === "superseded") superseded += 1;
    else if (outcome === "stillDeferred") stillDeferred += 1;
  }

  return { examined: rows.length, applied, superseded, stillDeferred };
}

/**
 * The single operator plan writer. It validates the catalogue and the live
 * tenant first, then applies one audited `operator.plan_override` event, so no
 * direct `workspace_subscriptions` update exists outside event application.
 *
 * Success means the override actually applied (or is the exact replay of an
 * applied one). The position is allocated from the operator counter inside the
 * applying batch; if a competing writer consumed that position first, the whole
 * write is rebuilt on the next one — a fresh event identity, never reported as
 * an applied override.
 */
export async function applyOperatorPlanOverride(
  db: D1Like,
  input: {
    workspaceId: string;
    planId: string;
    actorLogin: string;
    now: string;
    reason?: string;
  },
): Promise<SetWorkspacePlanOutcome> {
  const plan = await db
    .prepare(`SELECT 1 AS found FROM plans WHERE id = ?1`)
    .bind(input.planId)
    .first<{ found: number }>();
  if (plan === null) return { kind: "unknown_plan" };

  const workspace = await db
    .prepare(`SELECT 1 AS found FROM workspaces WHERE id = ?1 AND deleted_at IS NULL`)
    .bind(input.workspaceId)
    .first<{ found: number }>();
  if (workspace === null) return { kind: "unknown_workspace" };

  const at = normalizeRfc3339(input.now);
  if (at === undefined) throw new Error(`operator override needs an RFC3339 instant, got '${input.now}'`);

  // One event, one audit row: a lost counter race rebuilds the write around
  // the SAME identities, because the refused batch committed nothing.
  const event = localEvent({
    source: "operator",
    sourceEventId: `operator:${crypto.randomUUID()}`,
    workspaceId: input.workspaceId,
    type: "operator.plan_override",
    occurredAt: at,
    effectiveAt: at,
    payload: {
      planId: input.planId,
      reason: input.reason ?? `operator plan assignment by ${input.actorLogin}`,
      expiresAt: null,
    },
  });
  const auditId = crypto.randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = await applyBillingEvent(
      db,
      { event, actorLogin: input.actorLogin, localSource: "operator", auditId },
      new Date(at),
    );
    if (outcome.kind === "applied" || outcome.kind === "duplicate") {
      return { kind: "ok", planId: input.planId };
    }
    if (outcome.kind === "conflict") {
      // The position this attempt allocated was taken by a competing writer.
      continue;
    }
    if (outcome.kind === "refused") throw new Error(outcome.reason);
    if (outcome.kind === "rejected") {
      throw new Error(`operator plan override is not canonical: ${outcome.code}/${outcome.field}`);
    }
    throw new Error(`operator plan override was ${outcome.kind}`);
  }
  throw new Error("operator plan override could not allocate a position after two attempts");
}

/**
 * What an operator comp-grant attempt did. `rejected` is a payload the canonical
 * contract refused (the route's 400); `refused` is a state the store could not
 * apply (the route's 409). Only `applied` means a lot exists.
 */
export type CreditGrantOutcome =
  | { status: "applied"; grantId: string }
  | { status: "rejected"; reason: string }
  | { status: "refused"; reason: string };

/**
 * The single operator comp-grant writer: one audited `credit.comp_granted`
 * event. It mints a `comp` lot and can never create a top-up purchase.
 *
 * Every refusal is a returned status rather than an exception, so the route can
 * answer a client error instead of a 500 — a 501-character reason is a bad
 * request, not a server fault.
 */
export async function applyOperatorCreditGrant(
  db: D1Like,
  input: {
    workspaceId: string;
    amountMicros: number;
    expiresAt: string | null;
    reason: string;
    actorLogin: string;
    now: string;
    /** Client-minted intent key; a replay of the same facts returns the same grant. */
    intentKey?: string;
  },
): Promise<CreditGrantOutcome> {
  if (!Number.isSafeInteger(input.amountMicros) || input.amountMicros <= 0) {
    return { status: "rejected", reason: "a comp grant needs a positive safe-integer micro-Credit amount" };
  }
  if (!(await workspaceExists(db, input.workspaceId))) {
    return { status: "refused", reason: `unknown workspace '${input.workspaceId}'` };
  }
  const at = normalizeRfc3339(input.now);
  if (at === undefined) {
    return { status: "rejected", reason: `a comp grant needs an RFC3339 instant, got '${input.now}'` };
  }

  // One grant, one event, one audit row: a lost counter race rebuilds the same
  // write, because the refused batch committed nothing and cannot duplicate it.
  const grantId =
    input.intentKey === undefined
      ? crypto.randomUUID()
      : `intent:${input.workspaceId}:${input.intentKey}`;
  const sourceEventId =
    input.intentKey === undefined
      ? `operator:${crypto.randomUUID()}`
      : `operator:intent:${input.workspaceId}:${input.intentKey}`;
  const event = localEvent({
    source: "operator",
    sourceEventId,
    workspaceId: input.workspaceId,
    type: "credit.comp_granted",
    occurredAt: at,
    effectiveAt: at,
    payload: {
      grantId,
      amountMicros: input.amountMicros,
      expiresAt: input.expiresAt,
      reason: input.reason,
    },
  });
  const auditId = crypto.randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let outcome: BillingEventOutcome;
    try {
      outcome = await applyBillingEvent(
        db,
        { event, actorLogin: input.actorLogin, localSource: "operator", auditId },
        new Date(at),
      );
    } catch (err) {
      // The grant insert's aggregate guard aborts the batch through this NOT
      // NULL when the workspace total would leave the safe-integer domain. No
      // retry: the balance it refuses is the same on the next attempt.
      if (
        err instanceof Error &&
        /NOT NULL constraint failed: billing_credit_lots\.remaining_micros/.test(err.message)
      ) {
        return {
          status: "refused",
          reason: "the grant would push the workspace Credit balance outside the safe-integer domain",
        };
      }
      throw err;
    }
    if (outcome.kind === "applied") return { status: "applied", grantId };
    if (outcome.kind === "duplicate" && input.intentKey !== undefined) {
      const stored = await db
        .prepare(
          `SELECT payload FROM billing_events WHERE source = 'operator' AND source_event_id = ?1`,
        )
        .bind(sourceEventId)
        .first<{ payload: string }>();
      if (stored !== null) {
        try {
          const payload = JSON.parse(stored.payload) as { grantId?: unknown };
          if (typeof payload.grantId === "string") {
            return { status: "applied", grantId: payload.grantId };
          }
        } catch {
        }
      }
      return { status: "refused", reason: "the stored grant intent could not be read" };
    }
    if (outcome.kind === "conflict") {
      if (input.intentKey !== undefined) {
        const existing = await db
          .prepare(
            `SELECT 1 AS present FROM billing_events WHERE source = 'operator' AND source_event_id = ?1`,
          )
          .bind(sourceEventId)
          .first<{ present: number }>();
        if (existing !== null) {
          return { status: "refused", reason: "intent key reused with different grant facts" };
        }
      }
      continue;
    }
    if (outcome.kind === "rejected") return { status: "rejected", reason: `${outcome.code}/${outcome.field}` };
    if (outcome.kind === "refused") return { status: "refused", reason: outcome.reason };
    return { status: "refused", reason: outcome.kind };
  }
  throw new Error("operator comp grant could not allocate a position after two attempts");
}

/**
 * The retirement's billing half, for `deleteWorkspace`'s existing batch.
 *
 * A retired tenant's subscription is closed by one `system`
 * `subscription.expired` event carrying the same retirable guard the deletion
 * batch already uses, so a refused retirement (official workspace, already
 * gone) writes no event either. Returned statements are appended AFTER the
 * existing stamp/facts pair, which keeps that batch's result indexes stable.
 */
export async function workspaceRetirementBillingStatements(
  db: D1Like,
  workspaceId: string,
  now: string,
): Promise<D1StatementLike[]> {
  const subscription = await readSubscription(db, workspaceId);
  const subscriptionRef = subscription?.subscription_ref ?? workspaceId;
  const event = localEvent({
    source: "system",
    sourceEventId: `system:retire:${workspaceId}`,
    workspaceId,
    type: "subscription.expired",
    occurredAt: normalizeRfc3339(now) ?? now,
    effectiveAt: normalizeRfc3339(now) ?? now,
    payload: { subscriptionRef },
  });
  // The contract owns the payload hash; asking it here keeps the retirement
  // row's idempotency identity byte-identical to an intake event's.
  const parsed = await parseBillingEvent(event);
  if (!parsed.ok) throw new Error(`retirement event is not canonical: ${parsed.code}/${parsed.field}`);
  const expectedNext = await nextAllocationPosition(db, workspaceId, "system");
  // A retirement that will not be written (refused, already retired, the same
  // event already stored, or no subscription left to expire) must not consume a
  // system position either: the counter advances exactly when the receipt does.
  const writesEvent = `${RETIREABLE_SQL("?1")}
          AND NOT EXISTS (
            SELECT 1 FROM billing_events
             WHERE source = 'system' AND source_event_id = ?2)
          AND EXISTS (
            SELECT 1 FROM workspace_subscriptions
             WHERE workspace_id = ?1 AND status IN ('active', 'canceled'))`;

  return [
    // The position comes from the system counter inside this batch, so the
    // receipt below reads `next_sequence - 1` and a failed deletion batch rolls
    // the allocation back with it — no sequence is consumed and no gap appears.
    stmt(
      db,
      `INSERT INTO billing_event_sequence_counters (workspace_id, source, next_sequence)
       SELECT ?1, 'system', 2
        WHERE ${writesEvent}
       ON CONFLICT (workspace_id, source) DO UPDATE SET next_sequence = next_sequence + 1
        WHERE ${writesEvent} AND next_sequence = ?3`,
      workspaceId,
      event.sourceEventId,
      expectedNext,
    ),
    // One-row sentinel for the allocation: a zero-change allocation aborts the
    // batch instead of letting the receipt claim a position the counter did not
    // hand out. While the retirement intentionally writes no event, both this
    // and the receipt sentinel stay inert.
    stmt(
      db,
      `INSERT INTO billing_event_sequence_counters (workspace_id, source, next_sequence)
       SELECT ?1, 'system', 0 WHERE changes() = 0 AND ${writesEvent}`,
      workspaceId,
      event.sourceEventId,
    ),
    // The admission ordinal goes in only for a retirement that is writing its
    // event: `writesEvent` still sees an absent receipt here, and a receipt
    // that lands nowhere aborts the batch and takes this row with it.
    stmt(
      db,
      `INSERT INTO billing_event_admission_order (source, source_event_id, workspace_id)
       SELECT 'system', ?2, ?1 WHERE ${writesEvent}`,
      workspaceId,
      event.sourceEventId,
    ),
    stmt(
      db,
      `INSERT INTO billing_events (
         source, source_event_id, workspace_id, sequence, type, occurred_at,
         effective_at, payload, payload_hash, outcome, received_at, version
       )
       SELECT 'system', ?2, ?1,
              (SELECT next_sequence - 1 FROM billing_event_sequence_counters
                WHERE workspace_id = ?1 AND source = 'system'),
              'subscription.expired', ?3, ?3, ?4, ?5, 'applied', ?3, ?6
        WHERE ${writesEvent}
       ON CONFLICT DO NOTHING`,
      workspaceId,
      event.sourceEventId,
      event.occurredAt,
      JSON.stringify(event.payload),
      parsed.payloadHash,
      event.version,
    ),
    // Receipt ownership sentinel: while this retirement is still supposed to
    // write its event, a receipt that landed nowhere aborts the whole deletion
    // batch, rolling the allocation back rather than advancing the counter.
    stmt(
      db,
      `INSERT INTO billing_events (
         source, source_event_id, workspace_id, sequence, type, occurred_at,
         effective_at, payload, payload_hash, outcome, received_at, version
       )
       SELECT 'system', ?2, ?1, NULL, 'subscription.expired', ?3, ?3, ?4, '', 'applied', ?3, ?5
        WHERE changes() = 0 AND ${writesEvent}`,
      workspaceId,
      event.sourceEventId,
      event.occurredAt,
      JSON.stringify(event.payload),
      event.version,
    ),
    stmt(
      db,
      `UPDATE workspace_subscriptions
          SET status = 'expired', cancel_at_period_end = 1, updated_at = ?2
        WHERE workspace_id = ?1 AND status IN ('active', 'canceled') AND ${RETIREABLE_SQL("?1")}`,
      workspaceId,
      now,
    ),
    // The terminal expiry pair carries the same guard, so a refused retirement
    // leaves the tenant's lots untouched.
    ...expireAllSubscriptionStatements(db, workspaceId, now, { guard: RETIREABLE_SQL("?1") }),
    // A retired tenant must not have a future period activated later: its
    // deferrals are resolved here, in the same batch, and the scanner's own
    // live-workspace check is the second line of defence.
    stmt(
      db,
      `UPDATE billing_deferred_events SET superseded_at = ?2
        WHERE workspace_id = ?1 AND applied_at IS NULL AND superseded_at IS NULL
          AND ${RETIREABLE_SQL("?1")}`,
      workspaceId,
      now,
    ),
  ];
}
