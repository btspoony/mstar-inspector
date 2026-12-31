/**
 * Deterministic, at-most-once automatic Credit refunds for charged reviews that
 * end on a closed-set platform fault without a durable or still-sendable
 * publication.
 *
 * The original `consume` entries stay in the append-only ledger. A refund is
 * one deterministic, non-expiring `comp` lot `refund:<executionToken>` plus its
 * `grant` entry, so the balance is restored even when the consumed lot has
 * since expired (for example across a UTC month boundary). Both the lot id and
 * the entry id are primary keys and the inserts are guarded, so a replay,
 * retry or concurrent reconciliation writes at most one refund.
 */
import { isAutoRefundFailureCode } from "../contracts/failure-codes";
import { billingProjectionStatement } from "./billing-projection";
import type { D1Like } from "./types";

const MAX_SAFE_MICROS = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * A publication row that is or may still become a deliverable: persisted proof,
 * a confirmed/applied phase, or a still-sendable phase without a proven
 * zero-dispatch. Terminal `failed`/`superseded` rows without proof and proven
 * zero-dispatch rows do not block the refund.
 */
const DURABLE_PUBLICATION_SQL = `(
  p.proof_json IS NOT NULL
  OR p.phase IN ('confirmed', 'applied')
  OR (p.phase NOT IN ('failed', 'superseded') AND p.dispatch_state <> 'zero-dispatch')
)`;

export type PlatformFaultRefundNoopReason =
  | "code-not-refundable"
  | "publication-exists"
  | "not-charged"
  | "nothing-to-refund"
  | "already-refunded";

export type PlatformFaultRefundResult =
  | { kind: "refunded"; workspaceId: string; amountMicros: number; lotId: string; entryId: string }
  | { kind: "noop"; reason: PlatformFaultRefundNoopReason };

export type PlatformFaultRefundInput = {
  /** The attempt whose settlement record carries the terminal failure code. */
  attemptId: string;
  /** The terminal failure code the caller recorded for that attempt. */
  failureCode: string | null | undefined;
  /** The charged execution identity; defaults to the attempt's own token. */
  executionToken?: string;
  now?: Date;
};

export function autoRefundLotId(executionToken: string): string {
  return `refund:${executionToken}`;
}

export function autoRefundEntryId(executionToken: string): string {
  return `refund:${executionToken}`;
}

/** The durable failure code for an attempt, preferring the main row then its parse diagnostic. */
export async function readRecordedFailureCode(db: D1Like, attemptId: string): Promise<string | null> {
  if (attemptId.length === 0) return null;
  const row = await db
    .prepare(
      `SELECT error_code FROM review_failures
        WHERE id = ?1
           OR (track_id = ?1 AND stage NOT IN ('recheck', 'usage', 'rate-limit'))
        ORDER BY CASE
                   WHEN id = ?1 THEN 0
                   WHEN id = (?1 || ':parse') THEN 1
                   ELSE 2
                 END, rowid
        LIMIT 1`,
    )
    .bind(attemptId)
    .first<{ error_code: string | null }>();
  return row?.error_code ?? null;
}

async function hasDurablePublication(db: D1Like, attemptId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS present FROM review_publications p
        WHERE COALESCE(json_extract(p.payload_json, '$.admittedAttemptId'),
                       json_extract(p.payload_json, '$.attemptId')) = ?1
          AND ${DURABLE_PUBLICATION_SQL}
        LIMIT 1`,
    )
    .bind(attemptId)
    .first<{ present: number }>();
  return row !== null;
}

/**
 * Refund the Credits consumed by one charged execution when its failure is in
 * the closed platform-fault set and the attempt has no durable or still-sendable
 * publication. The publication guard is re-evaluated INSIDE the refund batch,
 * so a concurrent publication commit and the refund cannot coexist. Idempotent:
 * a replay returns `already-refunded` and appends nothing.
 */
export async function refundPlatformFaultExecution(
  db: D1Like,
  input: PlatformFaultRefundInput,
): Promise<PlatformFaultRefundResult> {
  if (!isAutoRefundFailureCode(input.failureCode)) {
    return { kind: "noop", reason: "code-not-refundable" };
  }
  if (input.attemptId.length === 0) {
    throw new Error("platform fault refund needs an attempt id");
  }
  const executionToken = input.executionToken ?? `usage-attempt:${input.attemptId}`;
  if (executionToken.length === 0) {
    throw new Error("platform fault refund needs an execution token");
  }

  // A settled proof (`proof_json`) or a durable/already-published phase blocks
  // the refund. A terminal `failed`/`superseded` journal concluded nothing to
  // publish, and a proven `zero-dispatch` row never left the Worker — neither
  // is a deliverable. A row still in `prepared`/`sending`/`unknown` without a
  // zero-dispatch proof stays conservative: it might yet reach the PR.
  if (await hasDurablePublication(db, input.attemptId)) {
    return { kind: "noop", reason: "publication-exists" };
  }

  const consumed = await db
    .prepare(
      `SELECT workspace_id, CAST(COALESCE(SUM(-amount_micros), 0) AS TEXT) AS consumed
         FROM billing_credit_entries
        WHERE execution_token = ?1 AND kind = 'consume'
        GROUP BY workspace_id
        ORDER BY workspace_id`,
    )
    .bind(executionToken)
    .all<{ workspace_id: string; consumed: string }>();
  if (consumed.results.length === 0) return { kind: "noop", reason: "not-charged" };
  if (consumed.results.length > 1) {
    throw new Error(`platform fault refund: execution '${executionToken}' spans multiple workspaces`);
  }
  const charged = consumed.results[0]!;
  let amount: bigint;
  try {
    amount = BigInt(charged.consumed);
  } catch {
    throw new Error(
      `platform fault refund: execution '${executionToken}' has a non-integer consumed amount '${charged.consumed}'`,
    );
  }
  if (amount <= 0n) return { kind: "noop", reason: "nothing-to-refund" };
  if (amount > MAX_SAFE_MICROS) {
    throw new Error(`platform fault refund: execution '${executionToken}' is outside the safe integer micro-Credit domain`);
  }

  const lotId = autoRefundLotId(executionToken);
  const entryId = autoRefundEntryId(executionToken);
  const existing = await db
    .prepare(`SELECT 1 AS present FROM billing_credit_entries WHERE id = ?1`)
    .bind(entryId)
    .first<{ present: number }>();
  if (existing !== null) return { kind: "noop", reason: "already-refunded" };

  const at = (input.now ?? new Date()).toISOString();
  const amountMicros = Number(amount);
  // The guard is evaluated inside the write and the primary keys are the final
  // at-most-once fence: concurrent recoveries cannot mint a second lot or entry,
  // and a publication committed after the pre-read blocks both inserts inside
  // the same atomic batch.
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         )
         SELECT ?1, ?2, 'comp', ?3, ?3, NULL,
                (SELECT COALESCE(MAX(sequence), 0) + 1 FROM billing_credit_lots WHERE workspace_id = ?2),
                NULL, ?4, ?5
          WHERE NOT EXISTS (SELECT 1 FROM billing_credit_lots WHERE id = ?1)
            AND NOT EXISTS (
              SELECT 1 FROM review_publications p
               WHERE COALESCE(json_extract(p.payload_json, '$.admittedAttemptId'),
                              json_extract(p.payload_json, '$.attemptId')) = ?6
                 AND ${DURABLE_PUBLICATION_SQL}
            )`,
      )
      .bind(lotId, charged.workspace_id, amountMicros, executionToken, at, input.attemptId),
    db
      .prepare(
        `INSERT INTO billing_credit_entries (
           id, workspace_id, lot_id, kind, amount_micros, execution_token, created_at
         )
         SELECT ?1, ?2, ?3, 'grant', granted_micros, ?4, ?5
           FROM billing_credit_lots
          WHERE id = ?3 AND workspace_id = ?2
            AND NOT EXISTS (SELECT 1 FROM billing_credit_entries WHERE id = ?1)
            AND NOT EXISTS (
              SELECT 1 FROM review_publications p
               WHERE COALESCE(json_extract(p.payload_json, '$.admittedAttemptId'),
                              json_extract(p.payload_json, '$.attemptId')) = ?6
                 AND ${DURABLE_PUBLICATION_SQL}
            )`,
      )
      .bind(entryId, charged.workspace_id, lotId, executionToken, at, input.attemptId),
    billingProjectionStatement(db, charged.workspace_id, at),
  ]);
  if ((results[1]?.meta.changes ?? 0) !== 1) {
    return (await hasDurablePublication(db, input.attemptId))
      ? { kind: "noop", reason: "publication-exists" }
      : { kind: "noop", reason: "already-refunded" };
  }
  return {
    kind: "refunded",
    workspaceId: charged.workspace_id,
    amountMicros,
    lotId,
    entryId,
  };
}
