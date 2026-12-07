
import type { ReviewLevel } from "../../packages/shared/src/runtime";
import { isRpPrice, isStoredBotMultiplier, isStoredQuotaBase, RP_CEILING_MAX } from "../contracts/rp-limits";
import { creditDebitStatements } from "./billing-credits";
import { BILLING_SQL_NOW } from "./billing-projection";
import type { D1Like, D1StatementLike } from "./types";

/**
 * note: Which key source paid for a started execution. The same vocabulary as
 * `QuotaSource` in `./quota-store` (this leaf declares its own copy so the
 * ledger keeps its "type imports from ./types only" boundary).
 */
export type UsageSource = "byok" | "shared";

/**
 * The reservation `authorizeReviewExecution` won before the sandbox existed
 * (`./review-credits`). Every field is server-pinned preflight state, never a
 * caller's price: the charge settles THIS amount and checks the identity it was
 * pinned for.
 */
export type AuthorizedCredit = {
  executionToken: string;
  workspaceId: string;
  reviewId: string;
  level: ReviewLevel;
  source: UsageSource;
  multiplier: number;
  amountMicros: number;
  catalogVersionId: string;
  quotaProfileId: string;
  expiresAt: string;
};

/**
 * The inputs of one metering call. `occurredAt` is an ISO-8601 instant and
 * `month` the UTC `YYYY-MM` label `quotaMonth` produces — the binding's key.
 * `multiplier` is the executing bot's own price factor and `botId` that bot's
 * id from `botRef.botId`: required on every write, because the column stays
 * nullable for pre-split history but no production row may be written
 * unattributed — an unwired caller is a compile error, never a NULL.
 */
export type ChargeUsageInput = {
  reviewId: string;
  executionToken: string;
  workspaceId: string;
  occurredAt: string;
  month: string;
  level: ReviewLevel;
  multiplier: number;
  source: UsageSource;
  botId: string;
  /**
   * The reservation this charge settles. Present on every SaaS call — the RP
   * fact and the Credit debit commit in ONE batch — and absent in self-hosted,
   * where the existing three-statement RP-only path is unchanged.
   */
  creditAuthorization?: AuthorizedCredit;
};

/**
 * This workspace's started executions at or after `sinceIso` — the
 * month-to-date read behind the settings surface. `occurred_at` is an
 * ISO-8601 UTC string, so the string comparison is the time comparison.
 */
export function countUsageEventsSinceStatement(
  db: Pick<D1Like, "prepare">,
  workspaceId: string,
  sinceIso: string,
) {
  return db
    .prepare(`SELECT COUNT(*) AS n FROM usage_events WHERE workspace_id = ? AND occurred_at >= ?`)
    .bind(workspaceId, sinceIso);
}

/** One workspace's month in RP, with the source split the card shows. */
export type MonthlyRpUsage = {
  workspaceId: string;
  total: number;
  sharedRp: number;
  byokRp: number;
};

const MONTH_RP_AGGREGATE = `SELECT workspace_id AS workspaceId,
              COALESCE(SUM(rp), 0) AS total,
              COALESCE(SUM(CASE WHEN source = 'shared' THEN rp ELSE 0 END), 0) AS sharedRp,
              COALESCE(SUM(CASE WHEN source = 'byok' THEN rp ELSE 0 END), 0) AS byokRp
         FROM usage_events`;

function monthlyRpRow(row: MonthlyRpUsage): MonthlyRpUsage {
  return {
    workspaceId: row.workspaceId,
    total: Number(row.total),
    sharedRp: Number(row.sharedRp),
    byokRp: Number(row.byokRp),
  };
}

/** One workspace's month — the tenant card's read and the ceiling's own read. */
export async function readMonthlyRp(
  db: D1Like,
  workspaceId: string,
  startIso: string,
  endIso: string,
): Promise<MonthlyRpUsage[]> {
  const res = await db
    .prepare(
      `${MONTH_RP_AGGREGATE}
        WHERE workspace_id = ?1 AND occurred_at >= ?2 AND occurred_at < ?3
        GROUP BY workspace_id`,
    )
    .bind(workspaceId, startIso, endIso)
    .all<MonthlyRpUsage>();
  return res.results.map(monthlyRpRow);
}

/** Every workspace's month in one statement — the operator's impact preview. */
export async function readMonthlyRpByWorkspace(
  db: D1Like,
  startIso: string,
  endIso: string,
): Promise<MonthlyRpUsage[]> {
  const res = await db
    .prepare(
      `${MONTH_RP_AGGREGATE}
        WHERE occurred_at >= ?1 AND occurred_at < ?2
        GROUP BY workspace_id`,
    )
    .bind(startIso, endIso)
    .all<MonthlyRpUsage>();
  return res.results.map(monthlyRpRow);
}

/**
 * The RP this workspace spent in the half-open window — the ceiling's own read
 * and the number the tenant card shows. It answers from
 * {@link readMonthlyRp} rather than a second `SUM`, so it cannot disagree with
 * the split beside it. A workspace with no row in the window spent nothing.
 */
export async function sumMonthlyRp(
  db: D1Like,
  workspaceId: string,
  startIso: string,
  endIso: string,
  botId?: string,
): Promise<number> {
  if (botId !== undefined) {
    const row = await db
      .prepare(
        `SELECT COALESCE(SUM(rp), 0) AS total FROM usage_events
          WHERE workspace_id = ?1 AND occurred_at >= ?2 AND occurred_at < ?3 AND bot_id = ?4`,
      )
      .bind(workspaceId, startIso, endIso, botId)
      .first<{ total: number }>();
    return Number(row?.total ?? 0);
  }
  const rows = await readMonthlyRp(db, workspaceId, startIso, endIso);
  return rows[0]?.total ?? 0;
}

/** See `docs/specs/architecture/entitlement-and-deployment-modes.md` § RP metering and the monthly ceiling. */
const LEVEL_BASE_COLUMN: Record<ReviewLevel, string> = {
  quick: "base_quick",
  default: "base_standard",
  deep: "base_deep",
};

/** See `docs/specs/architecture/entitlement-and-deployment-modes.md` § RP metering and the monthly ceiling. */
function priceOf(baseExpr: string, multiplierParam: string): string {
  const product = `${baseExpr} * ${multiplierParam}`;
  return `max(1, CAST(${product} AS INTEGER) + CASE WHEN ${product} > CAST(${product} AS INTEGER) THEN 1 ELSE 0 END)`;
}

/**
 * Why a charge was refused. `price-out-of-domain`: the stored factors price
 * outside the RP domain. `insufficient-credits`: the reserved amount no longer
 * fits the spendable lots. `billing-period-unconfigured`: a paid period that
 * cannot pin its commercial terms — the preflight's own refusal.
 */
export type ChargeRefusal = "price-out-of-domain" | "insufficient-credits" | "billing-period-unconfigured";

/**
 * One metering call: bind the month's version, price the review and append the
 * usage row — ALL in one batch, so the three can never disagree.
 *
 * Statement 1 binds `(workspace, month)` to the profile in force at
 * `occurredAt` (`INSERT OR IGNORE`, so a concurrent first metering keeps one row
 * and a replayed token binds NOTHING — including a replay in a new month);
 * statement 2 appends the row priced by JOINing the binding the table actually
 * holds, never a resolve the caller did beforehand; statement 3 reports the
 * factors statement 2 would have priced with, so a refusal can be NAMED. Being
 * one batch is what keeps a failed bot lookup or insert error from leaving a
 * binding without its matching row.
 *
 * The RP domain is enforced here for every path — see
 * `docs/specs/architecture/entitlement-and-deployment-modes.md` § RP metering and
 * the monthly ceiling. `seq` is minted inside the same statement, so the attempt
 * ordinal is a property of the write, not of a prior read.
 *
 * With a `creditAuthorization` (every SaaS call) the same batch also finalizes
 * the reservation and appends the FEFO ledger consumption, so the RP fact and
 * the Credit debit commit together or not at all. The ledger entry references
 * the usage row by `(review_id, seq)`, so this path pins the seq it composed
 * into the usage INSERT: a concurrent writer that took it makes the insert a
 * primary-key conflict, which aborts the batch instead of pointing the debit at
 * another attempt's row. A replay — the execution token already charged — is
 * the no-op it always was and appends no second entry.
 */
export async function chargeUsage(
  db: D1Like,
  input: ChargeUsageInput,
): Promise<{ charged: boolean; refused?: ChargeRefusal }> {
  const baseColumn = LEVEL_BASE_COLUMN[input.level];
  if (baseColumn === undefined) {
    throw new Error(`chargeUsage: unknown review level '${input.level}'`);
  }
  // See `docs/specs/architecture/entitlement-and-deployment-modes.md` § RP
  // metering and the monthly ceiling for the domain and the replay exception.
  if (!isStoredBotMultiplier(input.multiplier)) {
    if (await hasUsageEventForExecutionToken(db, input.executionToken)) return { charged: false };
    return { charged: false, refused: "price-out-of-domain" };
  }

  const credit = input.creditAuthorization;
  if (
    credit !== undefined &&
    (credit.executionToken !== input.executionToken ||
      credit.workspaceId !== input.workspaceId ||
      credit.reviewId !== input.reviewId ||
      credit.level !== input.level ||
      credit.source !== input.source ||
      credit.multiplier !== input.multiplier)
  ) {
    throw new Error("chargeUsage: the Credit authorization does not match the charge it is settling");
  }

  const statements: D1StatementLike[] = [
    db
      .prepare(
        `INSERT OR IGNORE INTO workspace_quota_binding (workspace_id, month, profile_id)
         SELECT ?1, ?2, chosen.id
           FROM (SELECT p.id AS id, p.${baseColumn} AS base
                   FROM quota_profiles p
                  WHERE NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.execution_token = ?4)
                  ORDER BY CASE WHEN p.effective_from <= ?3 THEN 0 ELSE 1 END,
                           CASE WHEN p.effective_from <= ?3 THEN p.effective_from END DESC,
                           p.effective_from ASC
                  LIMIT 1) chosen
          -- A whole, positive RP weight (the column is DECLARED INTEGER but the
          -- engine's affinity does not reject a REAL, so 1.5 would otherwise
          -- bind) whose price this review's multiplier can represent.
          WHERE chosen.base > 0
            AND chosen.base = CAST(chosen.base AS INTEGER)
            AND ${priceOf("chosen.base", "?5")} <= ${RP_CEILING_MAX}`,
      )
      .bind(input.workspaceId, input.month, input.occurredAt, input.executionToken, input.multiplier),
  ];

  // The seq the ledger entry will reference: minted here only when a Credit
  // debit shares the batch, so the RP-only path keeps its own in-statement one.
  let creditSeq: number | null = null;
  if (credit !== undefined) {
    const state = await db
      .prepare(
        `SELECT
           (SELECT status FROM billing_credit_holds WHERE execution_token = ?1) AS holdStatus,
           (SELECT COUNT(*) FROM usage_events WHERE execution_token = ?1) AS charged,
           (SELECT COALESCE(MAX(seq), 0) + 1 FROM usage_events WHERE review_id = ?2) AS nextSeq`,
      )
      .bind(input.executionToken, input.reviewId)
      .first<{ holdStatus: string | null; charged: number; nextSeq: number }>();
    // The usage fact already holds its (and therefore its ledger's) identity.
    if (Number(state?.charged ?? 0) > 0) return { charged: false };
    if (state?.holdStatus === "consumed") {
      throw new Error(
        `chargeUsage: execution '${input.executionToken}' has a consumed Credit hold but no usage row`,
      );
    }
    if (state?.holdStatus !== "active") {
      throw new Error(`chargeUsage: execution '${input.executionToken}' has no active Credit hold`);
    }
    creditSeq = Number(state.nextSeq);
    if (!Number.isSafeInteger(creditSeq) || creditSeq <= 0) {
      throw new Error(`chargeUsage: cannot mint the ledger seq for '${input.reviewId}'`);
    }
  }

  const usageBinds: unknown[] = [
    input.workspaceId,
    input.month,
    input.occurredAt,
    input.executionToken,
    input.reviewId,
    input.occurredAt,
    input.multiplier,
    input.source,
    input.botId,
  ];
  if (creditSeq !== null) usageBinds.push(creditSeq);
  statements.push(
    db
      .prepare(
        `INSERT INTO usage_events
           (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
         SELECT ?5,
                ${creditSeq === null ? `(SELECT COALESCE(MAX(seq), 0) + 1 FROM usage_events WHERE review_id = ?5)` : "?10"},
                ?4, ?1, ?6,
                ${priceOf(`p.${baseColumn}`, "?7")},
                ?8, ?9
           FROM workspace_quota_binding b
           JOIN quota_profiles p ON p.id = b.profile_id
          WHERE b.workspace_id = ?1
            AND b.month = ?2
            AND NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.execution_token = ?4)
            AND ${priceOf(`p.${baseColumn}`, "?7")} <= ${RP_CEILING_MAX}
            AND p.${baseColumn} > 0
            AND p.${baseColumn} = CAST(p.${baseColumn} AS INTEGER)`,
      )
      .bind(...usageBinds),
    db
      .prepare(
        `SELECT p.${baseColumn} AS base, ${priceOf(`p.${baseColumn}`, "?3")} AS rp
           FROM quota_profiles p
          WHERE p.id = COALESCE(
                  (SELECT b.profile_id FROM workspace_quota_binding b
                    WHERE b.workspace_id = ?1 AND b.month = ?2),
                  (SELECT q.id FROM quota_profiles q
                    ORDER BY CASE WHEN q.effective_from <= ?5 THEN 0 ELSE 1 END,
                             CASE WHEN q.effective_from <= ?5 THEN q.effective_from END DESC,
                             q.effective_from ASC
                    LIMIT 1))
            AND NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.execution_token = ?4)`,
      )
      .bind(input.workspaceId, input.month, input.multiplier, input.executionToken, input.occurredAt),
  );

  if (credit !== undefined && creditSeq !== null) {
    // The FEFO composition reads the lots first; a shortfall refuses BEFORE the
    // batch, so a refused charge writes neither the RP fact nor a partial debit.
    const debit = await creditDebitStatements(db, {
      workspaceId: input.workspaceId,
      executionToken: input.executionToken,
      reviewId: input.reviewId,
      seq: creditSeq,
      amountMicros: credit.amountMicros,
      now: input.occurredAt,
      catalogVersionId: credit.catalogVersionId,
    });
    if (debit.shortfallMicros > 0) return { charged: false, refused: "insufficient-credits" };

    statements.push(
      // Finalize the reservation in this batch: the projection the ledger
      // trigger refreshes then counts the Credits as spent, not reserved.
      db
        .prepare(
          `UPDATE billing_credit_holds SET status = 'consumed', resolved_at = ${BILLING_SQL_NOW}
            WHERE execution_token = ?1 AND status = 'active'`,
        )
        .bind(input.executionToken),
      // A NULL amount is a NOT NULL refusal, so a hold that was surrendered (or
      // never existed) aborts the batch instead of debit-charging unreserved.
      db
        .prepare(
          `INSERT INTO billing_credit_holds (
             execution_token, workspace_id, amount_micros, status, catalog_version_id,
             created_at, expires_at
           )
           SELECT ?1, ?2, NULL, 'active', ?3, ?4, ?5
            WHERE NOT EXISTS (
              SELECT 1 FROM billing_credit_holds
               WHERE execution_token = ?6 AND status = 'consumed')`,
        )
        .bind(
          `consume-guard:${input.executionToken}`,
          input.workspaceId,
          credit.catalogVersionId,
          input.occurredAt,
          credit.expiresAt,
          input.executionToken,
        ),
      ...debit.statements,
    );
  }

  const results = await db.batch(statements);
  if ((results[1]?.meta.changes ?? 0) > 0) return { charged: true };
  const [observed] = (results[2]?.results ?? []) as Array<{ base: number; rp: number }>;
  if (observed !== undefined && (!isRpPrice(observed.rp) || !isStoredQuotaBase(observed.base))) {
    return { charged: false, refused: "price-out-of-domain" };
  }
  return { charged: false };
}

/**
 * Whether THIS execution attempt's row landed — the read-back that tells a
 * PRE-commit insert failure apart from an ambiguous one (the write landed, the
 * driver threw). It asks by `execution_token`, never by a row count: a review
 * may already hold earlier attempts, and a count would mislabel a failed second
 * attempt as applied. Only `false` is backfillable.
 */
export async function hasUsageEventForExecutionToken(
  db: D1Like,
  executionToken: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS present FROM usage_events WHERE execution_token = ?`)
    .bind(executionToken)
    .first<{ present: number }>();
  return row !== null;
}
