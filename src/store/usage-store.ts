
import type { ReviewLevel } from "../../packages/shared/src/runtime";
import { FREE_PLAN_ID } from "../dashboard/entitlement";
import { isRpPrice, isStoredBotMultiplier, isStoredQuotaBase, RP_CEILING_MAX } from "../contracts/rp-limits";
import {
  creditEntitlementRefusal,
  creditEntitlementSql,
  readActiveSubscription,
} from "./billing-entitlement";
import { creditDebitStatements } from "./billing-credits";
import { BILLING_SQL_NOW } from "./billing-projection";
import type { D1BatchResult, D1Like, D1StatementLike } from "./types";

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
  /** The paid period the price was authorized under; NULL on the Free tier. */
  periodStart: string | null;
  subscriptionRef: string | null;
  expiresAt: string;
  /** The bot whose serving segment this authorization covers, when segment-scoped. */
  botId?: string;
  /** The serving segment this authorization covers, when segment-scoped. */
  segmentId?: string;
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
  /**
   * The attempt decision this charge must still be the CURRENT one for. The
   * usage row is written only while the handoff is unsettled, carries no
   * no-charge refusal, and (when stated) still binds exactly this provider
   * configuration — so the binding, the settlement, the refusal and the charge
   * are ONE authority. A lost guard means the decision changed under the caller:
   * it reads no usage row and must re-read the durable facts.
   */
  decision?: { attemptId: string; providerConfigDigest?: string };
  /**
   * A serving-segment charge: it runs after the launch is `launched` and not
   * revoked, instead of before any launch. Requires the decision digest.
   */
  segment?: { segmentId: string };
};

/**
 * The decision predicate every usage INSERT and month-binding pin carries when
 * a decision is given: the handoff is unsettled with no refusal and (when
 * stated) the same provider config digest, and the launch state is the one the
 * path admits — pre-launch for a normal charge, a running non-revoked segment
 * for a segment charge. Binds: attemptId, [digest], attemptId.
 */
function decisionGuardExprSql(input: ChargeUsageInput): string {
  if (input.decision === undefined) return "";
  const digest =
    input.decision.providerConfigDigest === undefined
      ? ""
      : ` AND json_extract(h.payload_json, '$.knownInputAdmission.providerConfigDigest') = ?`;
  const launch =
    input.segment !== undefined
      ? `EXISTS (SELECT 1 FROM review_launches l
                  WHERE l.attempt_id = ?
                    AND l.state = 'launched'
                    AND l.revoked_ms IS NULL)`
      : `NOT EXISTS (SELECT 1 FROM review_launches l
                      WHERE l.attempt_id = ?
                        AND l.state IN ('launched', 'persisted', 'failed'))`;
  return `EXISTS (SELECT 1 FROM review_attempt_handoffs h
                   WHERE h.attempt_id = ?
                     AND h.settled_ms IS NULL
                     AND json_extract(h.payload_json, '$.knownInputRefusal') IS NULL${digest})
          AND ${launch}`;
}

/** The decision predicates every usage INSERT carries when a decision is given. */
function decisionGuardSql(input: ChargeUsageInput): string {
  const expr = decisionGuardExprSql(input);
  return expr === "" ? "" : ` AND ${expr}`;
}

/**
 * TRUE when the attempt no longer carries the decision this charge was composed
 * under. Used by the abort statement so a lost decision rolls the WHOLE batch
 * back (binding pin, hold consume, debit) instead of leaving dependent effects.
 */
function decisionLostSql(input: ChargeUsageInput): string {
  const expr = decisionGuardExprSql(input);
  return expr === "" ? "0" : `NOT (${expr})`;
}

/**
 * An explicit abort for a lost decision: the NOT NULL `review_id` violation
 * throws inside the batch, so nothing composed for this charge commits. Placed
 * AFTER the usage read-back, so `interpretCharge` still reads its own indices.
 */
function decisionAbortStatement(db: D1Like, input: ChargeUsageInput): D1StatementLike | null {
  if (input.decision === undefined) return null;
  return db
    .prepare(
      `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
       SELECT NULL, 0, ?1, ?2, ?3
        WHERE ${decisionLostSql(input)}`,
    )
    .bind(input.executionToken, input.workspaceId, input.occurredAt, ...decisionGuardBinds(input));
}

function decisionGuardBinds(input: ChargeUsageInput): unknown[] {
  if (input.decision === undefined) return [];
  return [
    input.decision.attemptId,
    ...(input.decision.providerConfigDigest === undefined ? [] : [input.decision.providerConfigDigest]),
    input.decision.attemptId,
  ];
}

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
 * `not-entitled`: the subscription is past due past its grace, or its paid
 * period already ended, even though leftover lots could cover the amount.
 */
export type ChargeRefusal =
  | "price-out-of-domain"
  | "insufficient-credits"
  | "billing-period-unconfigured"
  | "not-entitled";

/**
 * How many times a SaaS settlement may re-prepare its FEFO allocation when a
 * concurrent valid settlement moved a lot under it. Each attempt is one atomic
 * batch, so a retry never leaves a partial commit; past the bound the fault is
 * real and the caller blocks the review.
 */
const MAX_SETTLEMENT_ATTEMPTS = 3;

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
 * With a `creditAuthorization` (every SaaS call) the usage pair prices the RP
 * DIRECTLY from the authorization's pinned quota profile — this path never reads
 * or writes `workspace_quota_binding`, so a month's binding can neither override
 * an authorization nor be pinned by a stale one — and the same batch finalizes
 * the reservation and appends the FEFO ledger consumption, so the RP fact and
 * the Credit debit commit together or not at all. The ledger entry references
 * the usage row by `(review_id, seq)`, so this path pins the seq it composed
 * into the usage INSERT: a concurrent writer that took it makes the insert a
 * primary-key conflict, which aborts the batch instead of pointing the debit at
 * another attempt's row. A replay — the execution token already charged — is
 * the no-op it always was and appends no second entry. A FEFO abort from a
 * concurrent valid settlement is retried on a fresh preparation within
 * {@link MAX_SETTLEMENT_ATTEMPTS}; every attempt is one atomic batch.
 */
export async function chargeUsage(
  db: D1Like,
  input: ChargeUsageInput,
): Promise<{ charged: boolean; refused?: ChargeRefusal }> {
  const baseColumn = LEVEL_BASE_COLUMN[input.level];
  if (baseColumn === undefined) {
    throw new Error(`chargeUsage: unknown review level '${input.level}'`);
  }
  if (input.segment !== undefined && input.decision?.providerConfigDigest === undefined) {
    throw new Error("chargeUsage: a segment charge requires the provider config digest");
  }
  // See `docs/specs/architecture/entitlement-and-deployment-modes.md` § RP
  // metering and the monthly ceiling for the domain and the replay exception.
  if (!isStoredBotMultiplier(input.multiplier)) {
    if (await hasUsageEventForExecutionToken(db, input.executionToken)) return { charged: false };
    return { charged: false, refused: "price-out-of-domain" };
  }

  const credit = input.creditAuthorization;
  if (credit === undefined) {
    return interpretCharge(await db.batch(rpOnlyStatements(db, input, baseColumn)), 1);
  }
  if (
    credit.executionToken !== input.executionToken ||
    credit.workspaceId !== input.workspaceId ||
    credit.reviewId !== input.reviewId ||
    credit.level !== input.level ||
    credit.source !== input.source ||
    credit.multiplier !== input.multiplier ||
    (credit.botId !== undefined && credit.botId !== input.botId) ||
    (input.segment !== undefined &&
      (credit.botId !== input.botId || credit.segmentId !== input.segment.segmentId))
  ) {
    throw new Error("chargeUsage: the Credit authorization does not match the charge it is settling");
  }

  for (let attempt = 1; ; attempt += 1) {
    const settlement = await prepareCreditSettlement(db, input, baseColumn, credit);
    if (settlement.kind === "replay") return { charged: false };
    if (settlement.kind === "refused") return { charged: false, refused: settlement.refusal };
    try {
      // Statement 0 is the entitlement fence; the usage INSERT is next.
      return interpretCharge(await db.batch(settlement.statements), 1);
    } catch (error) {
      // The settlement fence refused at the write clock: the hold is no longer
      // an active, unexpired reservation for a live entitlement. Nothing of the
      // batch committed, so answer the refusal instead of retrying.
      if (
        error instanceof Error &&
        /NOT NULL constraint failed: billing_credit_holds\.status/.test(error.message)
      ) {
        return { charged: false, refused: await settlementEntitlementRefusal(db, input) };
      }
      // A concurrent valid settlement may have moved a lot under the prepared
      // allocation. Every attempt is one atomic batch, so re-preparing against
      // the committed state is safe; past the bound the fault is real.
      if (attempt >= MAX_SETTLEMENT_ATTEMPTS || !isFefoConflict(error)) throw error;
    }
  }
}

/**
 * The charge batch's outcome, read from the usage insert at `usageIndex` and
 * its read-back (the next statement).
 */
function interpretCharge(
  results: D1BatchResult[],
  usageIndex: number,
): { charged: boolean; refused?: ChargeRefusal } {
  if ((results[usageIndex]?.meta.changes ?? 0) > 0) return { charged: true };
  const [observed] = (results[usageIndex + 1]?.results ?? []) as Array<{ base: number; rp: number }>;
  if (observed !== undefined && (!isRpPrice(observed.rp) || !isStoredQuotaBase(observed.base))) {
    return { charged: false, refused: "price-out-of-domain" };
  }
  return { charged: false };
}

/**
 * The unchanged RP-only charge: bind the month's version, append the priced
 * usage row, and read back the factors so a refusal can be named. `seq` is
 * minted inside the usage statement, so this path never needs a prior read.
 */
function rpOnlyStatements(
  db: D1Like,
  input: ChargeUsageInput,
  baseColumn: string,
): D1StatementLike[] {
  return [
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
            AND ${priceOf("chosen.base", "?5")} <= ${RP_CEILING_MAX}${decisionGuardSql(input)}`,
      )
      .bind(
        input.workspaceId,
        input.month,
        input.occurredAt,
        input.executionToken,
        input.multiplier,
        ...decisionGuardBinds(input),
      ),
    db
      .prepare(
        `INSERT INTO usage_events
           (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
         SELECT ?5,
                (SELECT COALESCE(MAX(seq), 0) + 1 FROM usage_events WHERE review_id = ?5),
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
            AND p.${baseColumn} = CAST(p.${baseColumn} AS INTEGER)${decisionGuardSql(input)}`,
      )
      .bind(
        input.workspaceId,
        input.month,
        input.occurredAt,
        input.executionToken,
        input.reviewId,
        input.occurredAt,
        input.multiplier,
        input.source,
        input.botId,
        ...decisionGuardBinds(input),
      ),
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
    ...(decisionAbortStatement(db, input) === null ? [] : [decisionAbortStatement(db, input)!]),
  ];
}

/**
 * The Credit-authorized charge's usage pair: the seq the settlement pinned and
 * the RP priced DIRECTLY from the authorization's quota profile.
 *
 * This path deliberately never reads or writes `workspace_quota_binding`: a
 * binding that exists for the charge's month must not override the profile the
 * review was authorized under, and an old authorization must not pin a month
 * for every later review in it. The usage row is the fact either way.
 */
function creditedStatements(
  db: D1Like,
  input: ChargeUsageInput,
  baseColumn: string,
  seq: number,
  profileId: string,
): D1StatementLike[] {
  return [
    db
      .prepare(
        `INSERT INTO usage_events
           (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
         SELECT ?4, ?8, ?3, ?1, ?2,
                ${priceOf(`p.${baseColumn}`, "?5")},
                ?6, ?7
           FROM quota_profiles p
          WHERE p.id = ?9
            AND NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.execution_token = ?3)
            AND ${priceOf(`p.${baseColumn}`, "?5")} <= ${RP_CEILING_MAX}
            AND p.${baseColumn} > 0
            AND p.${baseColumn} = CAST(p.${baseColumn} AS INTEGER)${decisionGuardSql(input)}`,
      )
      .bind(
        input.workspaceId,
        input.occurredAt,
        input.executionToken,
        input.reviewId,
        input.multiplier,
        input.source,
        input.botId,
        seq,
        profileId,
        ...decisionGuardBinds(input),
      ),
    db
      .prepare(
        `SELECT p.${baseColumn} AS base, ${priceOf(`p.${baseColumn}`, "?1")} AS rp
           FROM quota_profiles p
          WHERE p.id = ?3
            AND NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.execution_token = ?2)`,
      )
      .bind(input.multiplier, input.executionToken, profileId),
  ];
}

/** The concurrency aborts a fresh FEFO preparation can resolve. */
function isFefoConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    /billing consumption skips an earlier FEFO Credit lot/.test(error.message) ||
    /CHECK constraint failed: remaining_micros/.test(error.message) ||
    /NOT NULL constraint failed: billing_credit_entries\.amount_micros/.test(error.message)
  );
}

/**
 * Name why the fence refused, from the state that survived the aborted batch.
 * The hold row — not the preflight object — is the write-time authority.
 */
async function settlementEntitlementRefusal(
  db: D1Like,
  input: ChargeUsageInput,
): Promise<ChargeRefusal> {
  const at = new Date().toISOString();
  const hold = await db
    .prepare(
      `SELECT status, expires_at, period_start, subscription_ref, catalog_version_id
         FROM billing_credit_holds WHERE execution_token = ?1`,
    )
    .bind(input.executionToken)
    .first<{
      status: string;
      expires_at: string;
      period_start: string | null;
      subscription_ref: string | null;
      catalog_version_id: string;
    }>();
  if (hold === null || hold.status !== "active" || hold.expires_at <= at) {
    return "insufficient-credits";
  }
  const refusal = creditEntitlementRefusal(
    await readActiveSubscription(db, input.workspaceId),
    {
      periodStart: hold.period_start,
      subscriptionRef: hold.subscription_ref,
      catalogVersionId: hold.catalog_version_id,
    },
    at,
  );
  return refusal ?? "billing-period-unconfigured";
}

/** What one settlement attempt composed, or why it will not be attempted. */
type Settlement =
  | { kind: "replay" }
  | { kind: "refused"; refusal: ChargeRefusal }
  | { kind: "settled"; statements: D1StatementLike[] };

/**
 * The write-time entitlement fence. It judges the STORED hold against the
 * CURRENT subscription at the database statement clock, inside the settlement
 * batch: a refund, revocation, or elapsed period/grace/hold that commits after
 * the advisory read aborts the whole batch (the guard row's `status` is NULL,
 * a NOT NULL refusal) instead of committing a partial settlement. A concurrent
 * settlement that already wrote its usage row is a no-op, never a failure.
 */
function entitlementFenceStatement(
  db: D1Like,
  input: ChargeUsageInput,
  credit: AuthorizedCredit,
): D1StatementLike {
  return db
    .prepare(
      `INSERT INTO billing_credit_holds (
         execution_token, workspace_id, amount_micros, status, catalog_version_id,
         review_id, quota_profile_id, level, source, multiplier, period_start,
         subscription_ref, created_at, expires_at
       )
       SELECT 'entitlement-guard:' || ?1, ?2, 0, NULL, ?3, ?4, ?5, ?6, ?7, ?8,
              ?9, ?10, ${BILLING_SQL_NOW}, ?11
        WHERE NOT EXISTS (SELECT 1 FROM usage_events WHERE execution_token = ?1)
          AND NOT EXISTS (
            SELECT 1 FROM billing_credit_holds h
             WHERE h.execution_token = ?1 AND h.workspace_id = ?2
               AND h.status = 'active'
               AND h.expires_at > ${BILLING_SQL_NOW}
               AND ${creditEntitlementSql({
                 workspace: "?2",
                 at: BILLING_SQL_NOW,
                 freePlan: "?12",
                 periodStart: "h.period_start",
                 subscriptionRef: "h.subscription_ref",
                 catalogVersionId: "h.catalog_version_id",
               })})`,
    )
    .bind(
      input.executionToken,
      input.workspaceId,
      credit.catalogVersionId,
      input.reviewId,
      credit.quotaProfileId,
      input.level,
      input.source,
      input.multiplier,
      credit.periodStart,
      credit.subscriptionRef,
      credit.expiresAt,
      FREE_PLAN_ID,
    );
}

/**
 * Compose one fresh attempt from committed state: the attempt's seq, its FEFO
 * allocation and the hold finalization. A shortfall refuses here, BEFORE the
 * batch, so a refused charge writes neither the RP fact nor a partial debit.
 */
async function prepareCreditSettlement(
  db: D1Like,
  input: ChargeUsageInput,
  baseColumn: string,
  credit: AuthorizedCredit,
): Promise<Settlement> {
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
  if (Number(state?.charged ?? 0) > 0) return { kind: "replay" };
  if (state?.holdStatus === "consumed") {
    throw new Error(
      `chargeUsage: execution '${input.executionToken}' has a consumed Credit hold but no usage row`,
    );
  }
  if (state?.holdStatus !== "active") {
    throw new Error(`chargeUsage: execution '${input.executionToken}' has no active Credit hold`);
  }
  // A fast, ADVISORY read: it lets an already-visible revocation refuse before
  // composing a debit. It is not the fence — `entitlementFenceStatement` judges
  // the stored hold and the live subscription inside the write batch at the
  // database clock, so a revocation that lands after this read still aborts.
  const entitlementRefusal = creditEntitlementRefusal(
    await readActiveSubscription(db, input.workspaceId),
    {
      periodStart: credit.periodStart,
      subscriptionRef: credit.subscriptionRef,
      catalogVersionId: credit.catalogVersionId,
    },
    new Date().toISOString(),
  );
  if (entitlementRefusal !== null) return { kind: "refused", refusal: entitlementRefusal };
  const seq = Number(state.nextSeq);
  if (!Number.isSafeInteger(seq) || seq <= 0) {
    throw new Error(`chargeUsage: cannot mint the ledger seq for '${input.reviewId}'`);
  }

  const debit = await creditDebitStatements(db, {
    workspaceId: input.workspaceId,
    executionToken: input.executionToken,
    reviewId: input.reviewId,
    seq,
    amountMicros: credit.amountMicros,
    now: input.occurredAt,
    catalogVersionId: credit.catalogVersionId,
  });
  if (debit.shortfallMicros > 0) return { kind: "refused", refusal: "insufficient-credits" };

  return {
    kind: "settled",
    statements: [
      // The fence runs FIRST: if it refuses, the whole batch aborts before any
      // usage, consumption or consumed-hold effect can be observed.
      entitlementFenceStatement(db, input, credit),
      ...creditedStatements(db, input, baseColumn, seq, credit.quotaProfileId),
      // A lost decision aborts the batch BEFORE any consume, hold finalization
      // or debit: the usage row is the only evidence, and its absence must not
      // let dependent effects ride another token's (review_id, seq).
      ...(decisionAbortStatement(db, input) === null ? [] : [decisionAbortStatement(db, input)!]),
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
      // The row echoes the pinned identity so the only missing value is the one
      // that must abort.
      db
        .prepare(
          `INSERT INTO billing_credit_holds (
             execution_token, workspace_id, amount_micros, status, catalog_version_id,
             review_id, quota_profile_id, level, source, multiplier, period_start,
             subscription_ref, created_at, expires_at
           )
           SELECT ?1, ?2, NULL, 'active', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
            WHERE NOT EXISTS (
              SELECT 1 FROM billing_credit_holds
               WHERE execution_token = ?13 AND status = 'consumed')`,
        )
        .bind(
          `consume-guard:${input.executionToken}`,
          input.workspaceId,
          credit.catalogVersionId,
          input.reviewId,
          credit.quotaProfileId,
          credit.level,
          credit.source,
          credit.multiplier,
          credit.periodStart,
          credit.subscriptionRef,
          input.occurredAt,
          credit.expiresAt,
          input.executionToken,
        ),
      ...debit.statements,
    ],
  };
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

/** The execution token of one bot's serving segment inside a review attempt. */
export function segmentExecutionToken(attemptId: string, botId: string): string {
  return `usage-segment:${attemptId}:${botId}`;
}

/**
 * Whether ANY usage row landed for this attempt — either the pre-launch attempt
 * token or any bot's serving-segment token.
 *
 * Uses a BINARY index range bound (`>` prefix and `<` next-code-point bound)
 * instead of `LIKE`: Cloudflare D1 enforces a 50-byte LIKE pattern ceiling
 * (`SQLITE_MAX_LIKE_PATTERN_LENGTH`), which `usage-segment:<uuid>:%` (52 bytes)
 * overflows on every UUID attempt with `LIKE or GLOB pattern too complex`.
 * ASCII `:` (0x3A) and `;` (0x3B) are adjacent, so `execution_token > ?2
 * AND execution_token < ?3` matches every non-empty bot segment token for
 * `attemptId` via covering seeks on `usage_events_execution_token`,
 * case-sensitively and without LIKE wildcard interpretation (`_`, `%`).
 */
export async function hasUsageEventForAttempt(db: D1Like, attemptId: string): Promise<boolean> {
  const attemptToken = `usage-attempt:${attemptId}`;
  const segmentPrefix = `usage-segment:${attemptId}:`;
  const segmentUpperBound = `usage-segment:${attemptId};`;
  const row = await db
    .prepare(
      `SELECT 1 AS present FROM usage_events
        WHERE execution_token = ?1
           OR (execution_token > ?2 AND execution_token < ?3)
        LIMIT 1`,
    )
    .bind(attemptToken, segmentPrefix, segmentUpperBound)
    .first<{ present: number }>();
  return row !== null;
}
