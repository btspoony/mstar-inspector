/**
 * Credit grants, the append-only ledger and FEFO allocation.
 *
 * The ledger and the lots are the authority; the projection is a read model.
 * Every amount is integer micro-Credits (1 Credit = 1_000_000) and every
 * mutation either appends entries or moves `billing_credit_lots.remaining_micros`
 * inside a statement whose guard is the balance it explains — never a
 * read-then-write with the decision taken outside SQL.
 *
 * Spend order is FEFO: earliest non-NULL `expires_at` first, non-expiring lots
 * last, and the stable lot `sequence` breaks ties. A lot is spendable only when
 * it has not expired at `now` and still has a positive remainder, so an expired
 * lot can never be allocated even if its row still carries a balance.
 */
import type { CreditLot } from "../contracts/billing";
import { normalizeRfc3339 } from "../contracts/rfc3339";
import { FREE_PLAN_ID } from "../dashboard/entitlement";
import { ensureBillingCatalogSnapshot } from "./billing-catalog";
import { quotaMonth } from "./quota-store";
import type { D1Like, D1StatementLike } from "./types";

const LOT_COLUMNS = `id, workspace_id, source, granted_micros, remaining_micros,
  expires_at, sequence, catalog_version_id, source_ref, created_at`;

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

/**
 * The Free monthly lot for the UTC calendar month `now` falls in.
 *
 * Identity is `free:<workspaceId>:<YYYY-MM>` and the lot expires at the month's
 * half-open end bound, so a replay returns the stored lot and appends no second
 * grant. Minting is refused for a workspace holding an active paid
 * subscription: paid allowance is the subscription period's grant, never also
 * a calendar-month Free lot.
 */
export async function ensureFreeCreditGrant(
  db: D1Like,
  workspaceId: string,
  now: Date = new Date(),
): Promise<CreditLot> {
  const month = quotaMonth(now);
  const lotId = `free:${workspaceId}:${month.month}`;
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
       SELECT ?1, ?2, 'free', ?3, ?3, ?4,
              (SELECT COALESCE(MAX(sequence), 0) + 1 FROM billing_credit_lots WHERE workspace_id = ?2),
              ?5, ?6, ?7
        WHERE NOT EXISTS (SELECT 1 FROM billing_credit_lots WHERE id = ?1)
          AND NOT EXISTS (
            SELECT 1 FROM workspace_subscriptions s
             WHERE s.workspace_id = ?2 AND s.status = 'active' AND s.plan_id <> ?8)`,
      lotId,
      workspaceId,
      granted,
      month.endIso,
      snapshot.id,
      month.month,
      at,
      FREE_PLAN_ID,
    ),
    grantEntryStatement(db, lotId, workspaceId, at),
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
 * price against. One statement, so both halves answer from the same snapshot.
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
         (SELECT COALESCE(SUM(remaining_micros), 0) FROM billing_credit_lots
           WHERE workspace_id = ?1 AND remaining_micros > 0
             AND (expires_at IS NULL OR expires_at > ?2)) AS spendable,
         (SELECT COALESCE(SUM(amount_micros), 0) FROM billing_credit_holds
           WHERE workspace_id = ?1 AND status = 'active') AS reserved`,
    )
    .bind(workspaceId, at)
    .first<{ spendable: number; reserved: number }>();
  const spendable = Number(row?.spendable ?? 0);
  const reserved = Number(row?.reserved ?? 0);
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
  /** RFC3339 instant the expiry comparison uses. */
  now: string;
  catalogVersionId?: string | null;
};

/**
 * The statements one consumption needs, composed but not executed, so a caller
 * can place them in the same `db.batch()` as its `usage_events` insert.
 *
 * `shortfallMicros` is what FEFO could not cover from the current read; the
 * final statement aborts the whole batch when the entries actually written do
 * not add up to the requested amount, which is the guard against a concurrent
 * spend moving a lot between the read and the batch.
 */
export type PreparedCreditDebit = {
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
 * Per lot the pair is entry-then-balance: the entry is written only while the
 * lot still holds the remainder the FEFO read saw, and the balance moves only
 * while that same entry exists with the same amount. A concurrent spend moves
 * the remainder and both writes go inert; the trailing guard then aborts the
 * batch instead of charging a partial amount. A token that already has its
 * consumption entries composes nothing — that is the replay.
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

  // A replay must not re-derive an allocation: the lots have already moved, so
  // a second FEFO read would plan a second debit. The ledger is the evidence.
  const charged = await db
    .prepare(
      `SELECT COALESCE(-SUM(amount_micros), 0) AS allocated FROM billing_credit_entries
        WHERE workspace_id = ?1 AND execution_token = ?2 AND kind = 'consume'`,
    )
    .bind(input.workspaceId, input.executionToken)
    .first<{ allocated: number }>();
  const already = Number(charged?.allocated ?? 0);
  if (already > 0) {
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
         SELECT ?1, ?2, NULL, 'consume', 0, ?3, ?4, ?5, ?6, ?7
          WHERE NOT EXISTS (
            SELECT 1 FROM billing_credit_entries
             WHERE workspace_id = ?2 AND execution_token = ?5 AND lot_id IS NULL)`,
        `consume:${input.executionToken}`,
        input.workspaceId,
        input.reviewId,
        input.seq,
        input.executionToken,
        input.catalogVersionId ?? null,
        at,
      ),
    );
  } else {
    let remaining = amount;
    for (const lot of await fefoLots(db, input.workspaceId, at)) {
      if (remaining === 0) break;
      const take = Math.min(lot.remaining_micros, remaining);
      const entryId = `consume:${input.executionToken}:${lot.id}`;
      statements.push(
        stmt(
          db,
          `INSERT INTO billing_credit_entries (
             id, workspace_id, lot_id, kind, amount_micros, review_id, seq,
             execution_token, catalog_version_id, created_at
           )
           SELECT ?1, ?2, ?3, 'consume', ?4, ?5, ?6, ?7, ?8, ?9
            WHERE EXISTS (
              SELECT 1 FROM billing_credit_lots
               WHERE id = ?3 AND workspace_id = ?2 AND remaining_micros = ?10
                 AND (expires_at IS NULL OR expires_at > ?9))
              AND NOT EXISTS (SELECT 1 FROM billing_credit_entries WHERE id = ?1)`,
          entryId,
          input.workspaceId,
          lot.id,
          -take,
          input.reviewId,
          input.seq,
          input.executionToken,
          input.catalogVersionId ?? null,
          at,
          lot.remaining_micros,
        ),
        stmt(
          db,
          `UPDATE billing_credit_lots SET remaining_micros = ?2
            WHERE id = ?1 AND workspace_id = ?3 AND remaining_micros = ?4
              AND (expires_at IS NULL OR expires_at > ?5)
              AND EXISTS (
                SELECT 1 FROM billing_credit_entries
                 WHERE id = ?6 AND amount_micros = ?7 AND kind = 'consume')`,
          lot.id,
          lot.remaining_micros - take,
          input.workspaceId,
          lot.remaining_micros,
          at,
          entryId,
          -take,
        ),
      );
      allocated += take;
      remaining -= take;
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
       SELECT ?1, ?2, NULL, 'consume', NULL, ?3, ?4, ?5, ?6
        WHERE ?7 <> (
          SELECT COALESCE(-SUM(amount_micros), 0) FROM billing_credit_entries
           WHERE workspace_id = ?2 AND execution_token = ?5 AND kind = 'consume')`,
      `consume-guard:${input.executionToken}`,
      input.workspaceId,
      input.reviewId,
      input.seq,
      input.executionToken,
      at,
      amount,
    ),
  );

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
           WHERE id = ?3 AND workspace_id = ?2 AND remaining_micros = ?6)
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
 * time; a lot expires at the month or period it was granted for.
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
  for (const lot of rows.results) {
    statements.push(...expireLotStatements(db, lot.workspace_id, lot, at));
  }
  const results = await db.batch(statements);
  let expired = 0;
  for (let index = 1; index < results.length; index += 2) {
    expired += results[index]!.meta.changes;
  }
  return expired;
}

/**
 * Release up to `limit` stale `active` holds whose `expires_at` has passed and
 * return how many were released. Releasing is a status flip (no ledger row), so
 * the reservation simply stops subtracting and a replay changes nothing.
 */
export async function releaseExpiredCreditHolds(
  db: D1Like,
  now: Date = new Date(),
  limit = 100,
): Promise<number> {
  const at = now.toISOString();
  const result = await db
    .prepare(
      `UPDATE billing_credit_holds SET status = 'released', resolved_at = ?1
        WHERE execution_token IN (
          SELECT execution_token FROM billing_credit_holds
           WHERE status = 'active' AND expires_at <= ?1
           ORDER BY expires_at, execution_token
           LIMIT ?2)`,
    )
    .bind(at, limit)
    .run();
  return result.meta.changes;
}
