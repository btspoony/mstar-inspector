/**
 * Credit grants, the append-only ledger and FEFO allocation.
 *
 * The ledger and the lots are the authority; the projection is a read model.
 * Every amount is integer micro-Credits (1 Credit = 1_000_000). Ledger rows are
 * append-only: a consumption moves its lot balance through the schema's AFTER
 * INSERT trigger, never through a writer-side UPDATE, so a duplicate insert
 * cannot debit twice and no balance changes without its entry.
 *
 * Spend order is FEFO: earliest non-NULL `expires_at` first, non-expiring lots
 * last, and the stable lot `sequence` breaks ties. A lot is spendable only when
 * it has not expired at the instant the entry commits and still has a positive
 * remainder, so an expired lot can never be allocated even if its row still
 * carries a balance.
 */
import type { CreditLot } from "../contracts/billing";
import { normalizeRfc3339 } from "../contracts/rfc3339";
import { FREE_PLAN_ID, isFreeTierPlan } from "../dashboard/entitlement";
import { ensureBillingCatalogSnapshot, planBillingCatalogSnapshot } from "./billing-catalog";
import { BILLING_SQL_NOW, billingProjectionStatement } from "./billing-projection";
import { quotaMonth } from "./quota-store";
import type { D1Like, D1StatementLike } from "./types";

const LOT_COLUMNS = `id, workspace_id, source, granted_micros, remaining_micros,
  expires_at, sequence, catalog_version_id, source_ref, created_at`;

const MAX_SAFE_MICROS = BigInt(Number.MAX_SAFE_INTEGER);

type LotRow = {
  id: string;
  workspace_id: string;
  source: string;
  granted_micros: number;
  remaining_micros: number;
  expires_at: string | null;
  sequence: number;
  catalog_version_id: string | null;
  source_ref: string | null;
  created_at: string;
};

function creditLot(row: LotRow): CreditLot {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    source: row.source as CreditLot["source"],
    grantedMicros: row.granted_micros,
    remainingMicros: row.remaining_micros,
    expiresAt: row.expires_at,
    sequence: row.sequence,
    catalogVersionId: row.catalog_version_id,
    sourceRef: row.source_ref,
    createdAt: row.created_at,
  };
}

/**
 * A stored aggregate as an exact integer. The SQL side casts SUM to TEXT, so a
 * sum past 2^53 never arrives as a rounded `number` — it either parses exactly
 * in BigInt or is refused by name.
 */
function exactMicros(value: string, label: string): number {
  let micros: bigint;
  try {
    micros = BigInt(value);
  } catch {
    throw new Error(`credit balance ${label} '${value}' is not an exact integer`);
  }
  if (micros < 0n || micros > MAX_SAFE_MICROS) {
    throw new Error(`credit balance ${label} ${value} is outside the safe integer micro-Credit domain`);
  }
  return Number(micros);
}

function stmt(db: Pick<D1Like, "prepare">, sql: string, ...binds: unknown[]): D1StatementLike {
  return db.prepare(sql).bind(...binds);
}

async function readLot(db: D1Like, lotId: string): Promise<CreditLot | null> {
  const row = await db
    .prepare(`SELECT ${LOT_COLUMNS} FROM billing_credit_lots WHERE id = ?1`)
    .bind(lotId)
    .first<LotRow>();
  return row === null ? null : creditLot(row);
}

/** The matching `grant` entry: one per lot, so a replay appends nothing. */
function grantEntryStatement(
  db: Pick<D1Like, "prepare">,
  lotId: string,
  workspaceId: string,
  nowIso: string,
): D1StatementLike {
  return stmt(
    db,
    `INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, created_at)
     SELECT 'grant:' || ?1, ?2, ?1, 'grant', granted_micros, ?3
       FROM billing_credit_lots
      WHERE id = ?1
        AND NOT EXISTS (
          SELECT 1 FROM billing_credit_entries e WHERE e.lot_id = ?1 AND e.kind = 'grant')`,
    lotId,
    workspaceId,
    nowIso,
  );
}

/** The read-only pending monthly Free allowance surfaced before its lot exists. */
export type PendingFreeGrant = { amountMicros: number; expiresAt: string };

/** The deterministic identity and allowance of one month's Free lot. */
type PlannedFreeMonthlyGrant = {
  lotId: string;
  month: string;
  expiresAt: string;
  snapshotId: string;
  amountMicros: number;
};

/** The effective Credit position a SaaS workspace can spend or reserve at `now`. */
export type EffectiveCreditPosition = {
  balanceMicros: number;
  reservedMicros: number;
  includedRemainingMicros: number;
  pendingFreeGrant: PendingFreeGrant | null;
};

function currentFreeLot(
  workspaceId: string,
  now: Date,
): { lotId: string; month: string; expiresAt: string } {
  const month = quotaMonth(now);
  return { lotId: `free:${workspaceId}:${month.month}`, month: month.month, expiresAt: month.endIso };
}

/**
 * The Free monthly grant this workspace would receive at `now`, computed
 * through the catalog planner WITHOUT executing its statements. The mint uses
 * this same identity, so display and grant cannot diverge, and a read-only
 * caller never creates a catalog version, lot, entry or projection row.
 */
export async function planFreeMonthlyGrant(
  db: D1Like,
  workspaceId: string,
  now: Date = new Date(),
): Promise<PlannedFreeMonthlyGrant> {
  const { lotId, month, expiresAt } = currentFreeLot(workspaceId, now);
  const planned = await planBillingCatalogSnapshot(db, FREE_PLAN_ID, now.toISOString(), now);
  const amountMicros = planned.version.includedCreditMicros;
  if (amountMicros === null) {
    throw new Error(
      `free credit grant cannot price '${workspaceId}': plan '${FREE_PLAN_ID}' publishes no included allowance`,
    );
  }
  return { lotId, month, expiresAt, snapshotId: planned.version.id, amountMicros };
}

/**
 * The workspace's effective Credit position at `now`, read-only: the live
 * unexpired lot remainder and active holds, plus the planned current-month
 * Free grant for a Free plan whose month lot row does not exist yet.
 *
 * The pending grant is what preflight would mint before reserving, so the
 * displayed balance minus reserved equals authorizable Credits; no statement
 * here writes a catalog version, lot, ledger entry or projection row.
 */
export async function resolveEffectiveCreditPosition(
  db: D1Like,
  workspaceId: string,
  planId: string | null | undefined,
  now: Date = new Date(),
): Promise<EffectiveCreditPosition> {
  const at = now.toISOString();
  const { lotId } = currentFreeLot(workspaceId, now);
  const row = await db
    .prepare(
      `SELECT
         (SELECT CAST(COALESCE(SUM(remaining_micros), 0) AS TEXT) FROM billing_credit_lots
           WHERE workspace_id = ?1 AND remaining_micros > 0
             AND (expires_at IS NULL OR expires_at > ?2)) AS balance,
         (SELECT CAST(COALESCE(SUM(amount_micros), 0) AS TEXT) FROM billing_credit_holds
           WHERE workspace_id = ?1 AND status = 'active') AS reserved,
         (SELECT CAST(COALESCE(SUM(remaining_micros), 0) AS TEXT) FROM billing_credit_lots
           WHERE workspace_id = ?1 AND source IN ('free', 'subscription')
             AND remaining_micros > 0
             AND (expires_at IS NULL OR expires_at > ?2)) AS included,
         (SELECT COUNT(*) FROM billing_credit_lots WHERE id = ?3) AS free_lot`,
    )
    .bind(workspaceId, at, lotId)
    .first<{ balance: string; reserved: string; included: string; free_lot: number }>();
  const reservedMicros = exactMicros(row?.reserved ?? "0", "reserved");
  let balanceMicros = exactMicros(row?.balance ?? "0", "balance");
  let includedRemainingMicros = exactMicros(row?.included ?? "0", "included");
  let pendingFreeGrant: PendingFreeGrant | null = null;

  if (isFreeTierPlan(planId) && Number(row?.free_lot ?? 0) === 0) {
    const grant = await planFreeMonthlyGrant(db, workspaceId, now);
    const nextBalance = BigInt(balanceMicros) + BigInt(grant.amountMicros);
    const nextIncluded = BigInt(includedRemainingMicros) + BigInt(grant.amountMicros);
    if (nextBalance > MAX_SAFE_MICROS || nextIncluded > MAX_SAFE_MICROS) {
      throw new Error("effective credit position is outside the safe integer micro-Credit domain");
    }
    balanceMicros = Number(nextBalance);
    includedRemainingMicros = Number(nextIncluded);
    pendingFreeGrant = { amountMicros: grant.amountMicros, expiresAt: grant.expiresAt };
  }
  return { balanceMicros, reservedMicros, includedRemainingMicros, pendingFreeGrant };
}

/**
 * The Free monthly lot for the UTC calendar month `now` falls in.
 *
 * Identity is `free:<workspaceId>:<YYYY-MM>` and the lot expires at the month's
 * half-open end bound, so a replay returns the stored lot and appends no second
 * grant. Minting is refused for a workspace holding an active paid
 * subscription: paid allowance is the subscription period's grant, never also
 * a calendar-month Free lot. The batch refreshes the projection, so the new
 * balance is displayed without waiting for an unrelated event.
 */
export async function ensureFreeCreditGrant(
  db: D1Like,
  workspaceId: string,
  now: Date = new Date(),
): Promise<CreditLot> {
  const { lotId, month, expiresAt } = currentFreeLot(workspaceId, now);
  const existing = await readLot(db, lotId);
  if (existing !== null) return existing;

  const at = now.toISOString();
  const snapshot = await ensureBillingCatalogSnapshot(db, FREE_PLAN_ID, at, now);
  const granted = snapshot.includedCreditMicros;
  if (granted === null) {
    throw new Error(
      `free credit grant cannot price '${workspaceId}': plan '${FREE_PLAN_ID}' publishes no included allowance`,
    );
  }

  await db.batch([
    stmt(
      db,
      `INSERT INTO billing_credit_lots (
         id, workspace_id, source, granted_micros, remaining_micros, expires_at,
         sequence, catalog_version_id, source_ref, created_at
       )
       SELECT ?1, ?2, 'free', ?3,
              CASE WHEN (SELECT COALESCE(SUM(remaining_micros), 0) FROM billing_credit_lots
                          WHERE workspace_id = ?2) <= ?9 - ?3
                   THEN ?3 ELSE NULL END,
              ?4,
              (SELECT COALESCE(MAX(sequence), 0) + 1 FROM billing_credit_lots WHERE workspace_id = ?2),
              ?5, ?6, ?7
        WHERE NOT EXISTS (SELECT 1 FROM billing_credit_lots WHERE id = ?1)
          AND NOT EXISTS (
            SELECT 1 FROM workspace_subscriptions s
             WHERE s.workspace_id = ?2 AND s.status = 'active' AND s.plan_id <> ?8)`,
      lotId,
      workspaceId,
      granted,
      expiresAt,
      snapshot.id,
      month,
      at,
      FREE_PLAN_ID,
      Number.MAX_SAFE_INTEGER,
    ),
    grantEntryStatement(db, lotId, workspaceId, at),
    billingProjectionStatement(db, workspaceId, at),
  ]);

  const stored = await readLot(db, lotId);
  if (stored === null) {
    throw new Error(
      `free credit grant refused for '${workspaceId}': the workspace holds an active paid subscription`,
    );
  }
  return stored;
}

/**
 * The workspace's spendable and reserved micro-Credits at `now`.
 *
 * Spendable is the remainder of every lot not expired at `now`; reserved is the
 * sum of `active` holds — the only pre-start reservations. `availableMicros` is
 * the difference (never negative), which is what an authorization compares a
 * price against. One statement, so both halves answer from the same snapshot;
 * both are read as text and parsed exactly, so a sum past the safe-integer
 * domain is refused instead of being returned rounded.
 */
export async function readCreditBalance(
  db: D1Like,
  workspaceId: string,
  now: Date,
): Promise<{ availableMicros: number; reservedMicros: number }> {
  const at = now.toISOString();
  const row = await db
    .prepare(
      `SELECT
         (SELECT CAST(COALESCE(SUM(remaining_micros), 0) AS TEXT) FROM billing_credit_lots
           WHERE workspace_id = ?1 AND remaining_micros > 0
             AND (expires_at IS NULL OR expires_at > ?2)) AS spendable,
         (SELECT CAST(COALESCE(SUM(amount_micros), 0) AS TEXT) FROM billing_credit_holds
           WHERE workspace_id = ?1 AND status = 'active') AS reserved`,
    )
    .bind(workspaceId, at)
    .first<{ spendable: string; reserved: string }>();
  const spendable = exactMicros(row?.spendable ?? "0", "spendable");
  const reserved = exactMicros(row?.reserved ?? "0", "reserved");
  return { availableMicros: Math.max(0, spendable - reserved), reservedMicros: reserved };
}

/** The debit a caller asks for; `amountMicros` 0 is a zero-rate BYOK spend. */
export type CreditDebitInput = {
  workspaceId: string;
  /** The durable execution identity; replay of the same token is a no-op. */
  executionToken: string;
  reviewId: string;
  seq: number;
  amountMicros: number;
  /** RFC3339 instant the FEFO candidate read uses; commit time is the SQL clock. */
  now: string;
  catalogVersionId?: string | null;
};

/**
 * The statements one consumption needs, composed but not executed, so a caller
 * can place them in the same `db.batch()` as its `usage_events` insert.
 *
 * `allocatedMicros`/`shortfallMicros` come from the preparation read and are
 * advisory (Task 8's refusal decision); the committed truth is the single
 * multi-row INSERT plus the trailing total-allocation guard, which aborts the
 * batch when the rows it actually inserted do not add up to the request.
 */
type PreparedCreditDebit = {
  statements: D1StatementLike[];
  allocatedMicros: number;
  shortfallMicros: number;
};

type FefoLot = { id: string; remaining_micros: number };

/** The spendable lots in FEFO order at `at`; expired lots are excluded here. */
async function fefoLots(db: D1Like, workspaceId: string, at: string): Promise<FefoLot[]> {
  const rows = await db
    .prepare(
      `SELECT id, remaining_micros FROM billing_credit_lots
        WHERE workspace_id = ?1 AND remaining_micros > 0
          AND (expires_at IS NULL OR expires_at > ?2)
        ORDER BY (expires_at IS NULL), expires_at, sequence, id`,
    )
    .bind(workspaceId, at)
    .all<FefoLot>();
  return rows.results;
}

/**
 * Compose the FEFO consumption for one execution.
 *
 * One append-only `INSERT OR IGNORE` per lot, guarded on the remainder the FEFO
 * read saw: the balance move and both authoritative checks (commit-time expiry,
 * FEFO position among the live lots) belong to the schema trigger, which only
 * runs when a row was actually inserted. A duplicate entry is ignored and
 * therefore never debits, and a lot that changed after the read matches no row
 * so the trailing guard aborts the batch instead of charging a partial amount.
 * A token that already has its consumption entries composes nothing — replay.
 *
 * A zero amount allocates nothing and records one lot-less `consume` entry, so
 * a zero-rate BYOK review still has its ledger identity.
 */
export async function creditDebitStatements(
  db: D1Like,
  input: CreditDebitInput,
): Promise<PreparedCreditDebit> {
  const at = normalizeRfc3339(input.now);
  if (at === undefined) {
    throw new Error(`credit debit needs an RFC3339 instant, got '${input.now}'`);
  }
  const amount = input.amountMicros;
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new Error(`credit debit needs a non-negative safe-integer micro-Credit amount, got '${amount}'`);
  }
  if (input.executionToken.length === 0 || input.reviewId.length === 0) {
    throw new Error("credit debit needs its execution token and review id");
  }
  if (!Number.isSafeInteger(input.seq) || input.seq <= 0) {
    throw new Error(`credit debit needs a positive usage seq, got '${input.seq}'`);
  }

  // The ledger is the replay evidence. The row COUNT — not the summed amount —
  // is what makes the decision, because a zero-rate consumption sums to zero and
  // would otherwise look like a first charge. A replay composes NOTHING at all:
  // in particular no projection refresh, since a refresh would be stamped with
  // the original entry's instant and could re-stamp a later month's balances.
  const charged = await db
    .prepare(
      `SELECT COUNT(*) AS entries, COALESCE(-SUM(amount_micros), 0) AS allocated
         FROM billing_credit_entries
        WHERE workspace_id = ?1 AND execution_token = ?2 AND kind = 'consume'`,
    )
    .bind(input.workspaceId, input.executionToken)
    .first<{ entries: number; allocated: number }>();
  if (Number(charged?.entries ?? 0) > 0) {
    const already = Number(charged?.allocated ?? 0);
    return { statements: [], allocatedMicros: already, shortfallMicros: amount - already };
  }

  const statements: D1StatementLike[] = [];
  let allocated = 0;

  if (amount === 0) {
    statements.push(
      stmt(
        db,
        `INSERT INTO billing_credit_entries (
           id, workspace_id, lot_id, kind, amount_micros, review_id, seq,
           execution_token, catalog_version_id, created_at
         )
         SELECT ?1, ?2, NULL, 'consume', 0, ?3, ?4, ?5, ?6, ${BILLING_SQL_NOW}
          WHERE NOT EXISTS (
            SELECT 1 FROM billing_credit_entries e WHERE e.id = ?1)`,
        `consume:${input.executionToken}`,
        input.workspaceId,
        input.reviewId,
        input.seq,
        input.executionToken,
        input.catalogVersionId ?? null,
      ),
    );
  } else {
    const allocations: Array<{ lotId: string; take: number }> = [];
    let remaining = amount;
    for (const lot of await fefoLots(db, input.workspaceId, at)) {
      if (remaining === 0) break;
      const take = Math.min(lot.remaining_micros, remaining);
      allocations.push({ lotId: lot.id, take });
      allocated += take;
      remaining -= take;
    }

    if (allocations.length > 0) {
      // ONE statement for the whole debit, so every row shares the statement's
      // single `now`: the trigger compares expiry per row and a split would let
      // two halves disagree about the instant they were written at. The plan
      // travels as ONE JSON parameter and is expanded by `json_each`, so the
      // statement's parameter count does not grow with the lots it spans. The
      // deterministic id is derived in SQL and each row inserts only while its
      // entry is absent — never `OR IGNORE`, which would also swallow a
      // trigger's CHECK refusal and leave a ledger row with no balance move.
      //
      // The triggers fire in the order rows are emitted, and the FEFO check
      // refuses a lot while any earlier lot still has a remainder — so the
      // emitted order must BE the FEFO order. That order is stated here from
      // the lots' own keys rather than left to the JSON array's position,
      // which SQLite does not promise to preserve.
      const plan = JSON.stringify(
        allocations.map((allocation) => ({ lot: allocation.lotId, amount: -allocation.take })),
      );
      statements.push(
        stmt(
          db,
          `WITH src AS (
             SELECT ?1 AS workspace_id, ?2 AS review_id, ?3 AS seq,
                    ?4 AS execution_token, ?5 AS catalog_version_id, ${BILLING_SQL_NOW} AS at
           ),
           alloc AS (
             SELECT json_extract(j.value, '$.lot') AS lot_id,
                    json_extract(j.value, '$.amount') AS amount_micros,
                    l.expires_at AS lot_expires_at,
                    l.sequence AS lot_sequence
               FROM json_each(?6) AS j
               LEFT JOIN billing_credit_lots l ON l.id = json_extract(j.value, '$.lot')
           )
           INSERT INTO billing_credit_entries (
             id, workspace_id, lot_id, kind, amount_micros, review_id, seq,
             execution_token, catalog_version_id, created_at
           )
           SELECT 'consume:' || s.execution_token || ':' || a.lot_id, s.workspace_id,
                  a.lot_id, 'consume', a.amount_micros, s.review_id, s.seq,
                  s.execution_token, s.catalog_version_id, s.at
             FROM alloc a, src s
            WHERE NOT EXISTS (
              SELECT 1 FROM billing_credit_entries e
               WHERE e.id = 'consume:' || s.execution_token || ':' || a.lot_id)
            ORDER BY (a.lot_expires_at IS NULL), a.lot_expires_at, a.lot_sequence, a.lot_id`,
          input.workspaceId,
          input.reviewId,
          input.seq,
          input.executionToken,
          input.catalogVersionId ?? null,
          plan,
        ),
      );
    }
  }

  // The total-allocation guard. Its WHERE picks the row only when the batch's
  // own entries fell short of the request; the row then carries a NULL amount,
  // so the schema's NOT NULL aborts the whole batch. A complete allocation (or
  // a replayed one) inserts nothing.
  statements.push(
    stmt(
      db,
      `INSERT INTO billing_credit_entries (
         id, workspace_id, lot_id, kind, amount_micros, review_id, seq,
         execution_token, created_at
       )
       SELECT ?1, ?2, NULL, 'consume', NULL, ?3, ?4, ?5, ${BILLING_SQL_NOW}
        WHERE ?6 <> (
          SELECT COALESCE(-SUM(amount_micros), 0) FROM billing_credit_entries
           WHERE workspace_id = ?2 AND execution_token = ?5 AND kind = 'consume')`,
      `consume-guard:${input.executionToken}`,
      input.workspaceId,
      input.reviewId,
      input.seq,
      input.executionToken,
      amount,
    ),
  );
  // The projection refresh is deliberately NOT composed here: the 0142 AFTER
  // INSERT trigger owns it, so only a row that was actually inserted refreshes
  // the read model. A duplicate or a prepared replay inserts nothing and
  // therefore cannot re-stamp a later month with this entry's instant.

  return { statements, allocatedMicros: allocated, shortfallMicros: amount - allocated };
}

/** One expired lot's pair: the `expire` entry, then the guarded zeroing. */
function expireLotStatements(
  db: Pick<D1Like, "prepare">,
  workspaceId: string,
  lot: FefoLot,
  at: string,
): D1StatementLike[] {
  const entryId = `expire:${lot.id}`;
  return [
    stmt(
      db,
      `INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, created_at)
       SELECT ?1, ?2, ?3, 'expire', ?4, ?5
        WHERE EXISTS (
          SELECT 1 FROM billing_credit_lots
           WHERE id = ?3 AND workspace_id = ?2 AND remaining_micros = ?6
             -- The SAME current-deadline fact the zeroing below requires: a
             -- period-end correction that extended this lot between selection
             -- and this batch leaves both writes inert, so the ledger can never
             -- claim Credits expired while the balance stays spendable.
             AND expires_at IS NOT NULL AND expires_at <= ?5)
          AND NOT EXISTS (SELECT 1 FROM billing_credit_entries WHERE id = ?1)`,
      entryId,
      workspaceId,
      lot.id,
      -lot.remaining_micros,
      at,
      lot.remaining_micros,
    ),
    stmt(
      db,
      `UPDATE billing_credit_lots SET remaining_micros = 0
        WHERE id = ?1 AND workspace_id = ?2 AND remaining_micros = ?3
          AND expires_at IS NOT NULL AND expires_at <= ?4
          AND EXISTS (SELECT 1 FROM billing_credit_entries WHERE id = ?5)`,
      lot.id,
      workspaceId,
      lot.remaining_micros,
      at,
      entryId,
    ),
  ];
}

/**
 * Expire up to `limit` unused lots whose `expires_at` has passed at `now` and
 * return how many actually expired.
 *
 * Each lot gets an `expire` entry for exactly the remainder it held and a
 * balance write guarded on that same remainder, so a second run appends
 * nothing. `now` is the caller's instant (`toISOString`, UTC) — never local
 * time. Every affected workspace's projection is refreshed in the same batch,
 * so the shrunk balance is displayed without waiting for an event.
 */
export async function expireCreditLots(
  db: D1Like,
  now: Date = new Date(),
  limit = 100,
): Promise<number> {
  const at = now.toISOString();
  const rows = await db
    .prepare(
      `SELECT id, workspace_id, remaining_micros FROM billing_credit_lots
        WHERE remaining_micros > 0 AND expires_at IS NOT NULL AND expires_at <= ?1
          AND NOT EXISTS (
            SELECT 1 FROM billing_credit_entries e
             WHERE e.lot_id = billing_credit_lots.id AND e.kind = 'expire')
        ORDER BY expires_at, sequence, id
        LIMIT ?2`,
    )
    .bind(at, limit)
    .all<FefoLot & { workspace_id: string }>();
  if (rows.results.length === 0) return 0;

  const statements: D1StatementLike[] = [];
  const workspaces = new Set<string>();
  for (const lot of rows.results) {
    statements.push(...expireLotStatements(db, lot.workspace_id, lot, at));
    workspaces.add(lot.workspace_id);
  }
  for (const workspaceId of workspaces) {
    statements.push(billingProjectionStatement(db, workspaceId, at));
  }
  const results = await db.batch(statements);
  let expired = 0;
  for (let index = 1; index < rows.results.length * 2; index += 2) {
    expired += results[index]?.meta.changes ?? 0;
  }
  return expired;
}

/**
 * Release up to `limit` stale `active` holds whose `expires_at` has passed and
 * return how many were released. Releasing is a status flip (no ledger row), so
 * the reservation simply stops subtracting and a replay changes nothing. The
 * affected projections are refreshed in the same batch.
 */
export async function releaseExpiredCreditHolds(
  db: D1Like,
  now: Date = new Date(),
  limit = 50,
): Promise<number> {
  const at = now.toISOString();
  // Clamp below D1's 100-bind ceiling (the follow-up UPDATE binds `at` + tokens).
  // Preserve 0 so callers probing the query plan without mutating rows still work.
  const effectiveLimit = Math.min(limit, 90);
  const rows = await db
    .prepare(
      `SELECT execution_token, workspace_id FROM billing_credit_holds
        WHERE status = 'active' AND expires_at <= ?1
        ORDER BY expires_at, execution_token
        LIMIT ?2`,
    )
    .bind(at, effectiveLimit)
    .all<{ execution_token: string; workspace_id: string }>();
  if (rows.results.length === 0) return 0;

  // The selected tokens are pinned by value: re-running the selection inside
  // the UPDATE could release a hold that became stale in between — one the
  // caller never chose, in a workspace whose projection this batch does not
  // refresh. `limit` stays small because one parameter per token plus `now`
  // must fit D1's per-statement ceiling.
  const tokens = rows.results.map((row) => row.execution_token);
  const placeholders = tokens.map(() => "?").join(", ");
  const statements: D1StatementLike[] = [
    db
      .prepare(
        `UPDATE billing_credit_holds SET status = 'released', resolved_at = ?1
          WHERE status = 'active' AND expires_at <= ?1
            AND execution_token IN (${placeholders})`,
      )
      .bind(at, ...tokens),
  ];
  for (const workspaceId of new Set(rows.results.map((row) => row.workspace_id))) {
    statements.push(billingProjectionStatement(db, workspaceId, at));
  }
  const results = await db.batch(statements);
  return results[0]?.meta.changes ?? 0;
}
