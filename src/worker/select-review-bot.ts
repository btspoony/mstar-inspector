import type { BotScope } from "../dashboard/apps-store";
import type { DashboardD1 } from "../dashboard/users";
import {
  decodeWorkspacePlanRows,
  FREE_PLAN_ID,
  resolveSharedBotEligibilityForPlan,
  UNLIMITED_PLAN_ID,
  workspacePlanStatement,
  type FreeSharedBotEligibility,
  type PlanLimits,
} from "../dashboard/entitlement";
import type { ReviewTargetRow } from "../dashboard/targets-store";
import { CREDIT_MICROS_PER_CREDIT } from "../contracts/billing";
import { resolveEffectiveCreditPosition } from "../store/billing-credits";
import { listCoveringCatalogVersions } from "../store/billing-catalog";
import {
  decodeWorkspaceQuotaProfileWithPlans,
  planMonthlyRp,
  QUOTA_PROFILES_EMPTY_ERROR,
  quotaMonth,
  rpFor,
  workspaceQuotaProfileWithPlansStatement,
  type QuotaProfile,
} from "../store/quota-store";

/** One row of the install's chain, as the relay walks it. */
export type ChainBot = {
  botId: string;
  position: number;
  workspaceId: string;
  scope: BotScope;
  monthlyRp: number | null;
  multiplier: number;
};

/** Why a Free workspace is not eligible for the shared bot. */
export type SharedBotIneligibleReason =
  | "account_too_new"
  | "account_age_unverified"
  | "disabled_by_platform";

/** Why a delivery was refused. One value per delivery (D30). */
export type RelayRefusal =
  | { kind: "quota-plan" }
  | { kind: "quota-bot"; botId: string }
  | { kind: "shared-bot-not-included" }
  | { kind: "shared-bot-ineligible"; reason: SharedBotIneligibleReason }
  | { kind: "no-review-bot" }
  | { kind: "entitlement-unreadable" };

function ineligibleReasonOf(
  reason: FreeSharedBotEligibility["reason"],
): SharedBotIneligibleReason | null {
  switch (reason) {
    case "account_too_new":
    case "account_age_unverified":
    case "disabled_by_platform":
      return reason;
    default:
      return null;
  }
}

/** What the relay decided: the bot to execute as, or the one reason it refused. */
export type RelayOutcome =
  | { kind: "selected"; botId: string }
  | { kind: "refused"; refusal: RelayRefusal };

/**
 * Everything the walk needs that is not a chain row. `now` is one instant for
 * the whole walk, and `level` arrives already resolved by the caller.
 */
export type RelayInput = {
  db: DashboardD1;
  mode: "saas" | "self-hosted";
  target: ReviewTargetRow;
  now: Date;
  level: "quick" | "default" | "deep";
};

/** Window into the chain for multi-bot evaluation (after a bot, or excluding some). */
type ChainEvalOptions = {
  afterBotId?: string;
  excludeBotIds?: ReadonlySet<string>;
  /** Single-bot callers stop at the first eligible candidate without reading later ones. */
  stopAfterFirst?: boolean;
};

/** The install's ordered chain. One statement; no per-row read. */
export async function readChain(
  db: DashboardD1,
  appId: string,
  workspaceId: string,
): Promise<ChainBot[]> {
  const res = await db
    // Tenant-scoped: the chain scopes by the install's own (app, workspace)
    // key, and the projection carries no tenant-visible name. Inline so the
    // review_bots read face audit sees this statement.
    .prepare(
      `SELECT ib.bot_id AS bot_id, ib.position AS position, r.workspace_id AS workspace_id,
              r.scope AS scope, r.monthly_rp AS monthly_rp, r.multiplier AS multiplier
         FROM app_install_bots ib
         JOIN review_bots r ON r.id = ib.bot_id AND r.deleted_at IS NULL AND r.archived_at IS NULL
        WHERE ib.github_app_id = ?1 AND ib.workspace_id = ?2
        ORDER BY ib.position ASC`,
    )
    .bind(appId, workspaceId)
    .all<{
      bot_id: string;
      position: number;
      workspace_id: string;
      scope: BotScope;
      monthly_rp: number | null;
      multiplier: number;
    }>();
  return res.results.map((row) => ({
    botId: row.bot_id,
    position: row.position,
    workspaceId: row.workspace_id,
    scope: row.scope,
    monthlyRp: row.monthly_rp,
    multiplier: row.multiplier,
  }));
}

/** Everything a shared-bot candidate is judged against, read once per delivery. */
type SharedBotReads = {
  profile: QuotaProfile;
  /** Present (possibly with a NULL ceiling) only for bots that carry an override. */
  overrides: ReadonlyMap<string, number | null>;
  botUsage: ReadonlyMap<string, number>;
  /** The commercial covering snapshot's rp_per_credit; null when unreadable or non-commercial. */
  rpPerCredit: number | null;
  /** balanceMicros - reservedMicros from the zero-write Credit position read. */
  spendableMicros: number;
};

function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

/** Candidate shared-bot Credit price; null when the price is invalid or unrepresentable. */
function sharedCreditPriceMicros(rp: number, rpPerCredit: number): number | null {
  if (!Number.isSafeInteger(rpPerCredit) || rpPerCredit <= 0) return null;
  const micros = roundHalfUp(
    BigInt(rp) * BigInt(CREDIT_MICROS_PER_CREDIT),
    BigInt(rpPerCredit),
  );
  const value = Number(micros);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * The workspace's plan, read once when the walk first meets a shared candidate
 * and BEFORE any quota read. A plan that lacks the shared-bot capability is
 * refused without consulting quota at all, even when those tables are
 * unreadable, and an own bot further down the chain stays reachable.
 */
async function readSharedBotPlan(db: DashboardD1, workspaceId: string, now: Date): Promise<PlanLimits> {
  const rows = await workspacePlanStatement(db, workspaceId, now).all();
  return decodeWorkspacePlanRows(rows.results, "saas");
}

/**
 * The workspace-level facts every shared-bot candidate is judged against:
 * its pinned profile, each chain bot's override and month usage, and (for
 * commercial plans) the covering catalog snapshot's rp_per_credit plus the
 * zero-write spendable Credit position. Read lazily on the first ELIGIBLE
 * shared candidate — the Own-bot (D15) and `self-hosted` paths return before
 * this is ever called, and a plan without the shared-bot capability never
 * reaches it.
 */
async function readSharedBotReads(
  db: DashboardD1,
  workspaceId: string,
  month: { month: string; startIso: string; endIso: string },
  botIds: readonly string[],
  at: string,
  now: Date,
  plan: PlanLimits,
): Promise<SharedBotReads> {
  // One JSON parameter carries the chain, so these statements bind at most four
  // parameters regardless of chain length (D1 caps a statement at 100).
  const botIdsJson = JSON.stringify(botIds);
  const [profileRows, overrideRows, usageRows] = await db.batch([
    workspaceQuotaProfileWithPlansStatement(db, workspaceId, month.month, at),
    db
      .prepare(
        `SELECT bot_id AS bot_id, monthly_rp AS monthly_rp FROM bot_quota_overrides
          WHERE workspace_id = ?1 AND bot_id IN (SELECT value FROM json_each(?2))`,
      )
      .bind(workspaceId, botIdsJson),
    db
      .prepare(
        `SELECT bot_id AS bot_id, COALESCE(SUM(rp), 0) AS total FROM usage_events
          WHERE workspace_id = ?1 AND occurred_at >= ?2 AND occurred_at < ?3
            AND bot_id IN (SELECT value FROM json_each(?4))
          GROUP BY bot_id`,
      )
      .bind(workspaceId, month.startIso, month.endIso, botIdsJson),
  ]);

  const decoded = decodeWorkspaceQuotaProfileWithPlans(
    profileRows!.results as Parameters<typeof decodeWorkspaceQuotaProfileWithPlans>[0],
  );
  if (decoded === null) throw new Error(QUOTA_PROFILES_EMPTY_ERROR);

  const overrides = new Map<string, number | null>();
  for (const row of overrideRows!.results as Array<{ bot_id: string; monthly_rp: number | null }>) {
    overrides.set(row.bot_id, row.monthly_rp);
  }
  const botUsage = new Map<string, number>();
  for (const row of usageRows!.results as Array<{ bot_id: string; total: number }>) {
    botUsage.set(row.bot_id, Number(row.total));
  }

  let rpPerCredit: number | null = null;
  let spendableMicros = 0;
  if (plan.id !== UNLIMITED_PLAN_ID) {
    const [catalogVersions, position] = await Promise.all([
      listCoveringCatalogVersions(db, now.toISOString()),
      resolveEffectiveCreditPosition(db, workspaceId, plan.id, now),
    ]);
    rpPerCredit = catalogVersions.find((version) => version.planId === plan.id)?.rpPerCredit ?? null;
    spendableMicros = position.balanceMicros - position.reservedMicros;
  }

  // Kept as a configuration check: a profile that omits the plan's ceiling is a defect.
  planMonthlyRp(decoded.profile.id, decoded.monthlyRpByPlan, plan.id);

  return {
    profile: decoded.profile,
    overrides,
    botUsage,
    rpPerCredit,
    spendableMicros,
  };
}

/**
 * The relay (Task 5): walk the install's chain in position order and take the
 * first bot that passes. One refusal per delivery, and `scope` says which
 * ceiling produced it.
 *
 * THE OWN-BOT SHORTCUT (D15) is a ZERO-READ path, not a passing branch: an own
 * bot returns before the profile read, the Credit/catalog read, the ceiling
 * read and the entitlement call. A test asserts that by statement counting —
 * "it happened to pass because the workspace had room" is not the shortcut.
 *
 * A shared bot runs plan capability → Credit admission (commercial covering
 * snapshot price vs spendable Credits) → this bot's month. Unlimited is
 * non-commercial and skips Credit admission. A bot whose owner stopped sharing
 * is SKIPPED, not refused: it stays in
 * the chain as an unavailable row (D29), and skip-on-unavailable is what makes
 * an own bot further down reachable.
 *
 * A chain's shared candidates are judged against ONE snapshot
 * ({@link readSharedBotReads}): the profile, ceilings, covering catalog rate
 * and spendable Credit position do not vary by candidate, so re-reading them
 * per bot was pure round-trip cost. The plan capability is checked first,
 * once, so a plan without it refuses (or falls through to an own bot) without
 * issuing any quota read.
 */
export async function selectReviewBotChain(
  input: RelayInput,
  opts?: ChainEvalOptions,
): Promise<{ kind: "selected"; bots: ChainBot[] } | { kind: "refused"; refusal: RelayRefusal }> {
  const { db, mode, target, now, level } = input;
  const chain = await readChain(db, target.app_id, target.workspace_id);
  if (chain.length === 0) return { kind: "refused", refusal: { kind: "no-review-bot" } };

  let candidates = chain;
  if (opts?.afterBotId !== undefined) {
    const after = chain.find((bot) => bot.botId === opts.afterBotId);
    if (after === undefined) return { kind: "refused", refusal: { kind: "no-review-bot" } };
    candidates = candidates.filter((bot) => bot.position > after.position);
  }
  if (opts?.excludeBotIds !== undefined) {
    const excluded = opts.excludeBotIds;
    candidates = candidates.filter((bot) => !excluded.has(bot.botId));
  }
  if (candidates.length === 0) return { kind: "refused", refusal: { kind: "no-review-bot" } };

  const month = quotaMonth(now);
  // Every bot a shared-bot read can be about: shared, and not the caller's own.
  const sharedBotIds = candidates
    .filter((bot) => bot.scope === "shared" && bot.workspaceId !== target.workspace_id)
    .map((bot) => bot.botId);

  let reads: SharedBotReads | null = null;
  let plan: PlanLimits | null = null;
  let eligibility: FreeSharedBotEligibility | null = null;
  let planBlocked = false;
  let capabilityBlocked = false;
  let ineligibleReason: SharedBotIneligibleReason | null = null;
  let botBlocked: string | null = null;
  const eligible: ChainBot[] = [];
  const stopAfterFirst = opts?.stopAfterFirst === true;
  const collectedOr = (
    refusal: RelayRefusal,
  ): { kind: "selected"; bots: ChainBot[] } | { kind: "refused"; refusal: RelayRefusal } =>
    eligible.length > 0
      ? { kind: "selected", bots: eligible }
      : { kind: "refused", refusal };
  const collect = (bot: ChainBot): boolean => {
    eligible.push(bot);
    return stopAfterFirst;
  };

  for (const bot of candidates) {
    if (bot.scope !== "shared" && bot.workspaceId !== target.workspace_id) {
      continue;
    }
    if (bot.workspaceId === target.workspace_id) {
      if (collect(bot)) return { kind: "selected", bots: eligible };
      continue;
    }
    if (mode === "self-hosted") {
      if (collect(bot)) return { kind: "selected", bots: eligible };
      continue;
    }

    try {
      plan ??= await readSharedBotPlan(db, target.workspace_id, now);
      if (!plan.sharedBotAllowed) {
        // For a SaaS Free workspace the live platform switch IS this plan
        // capability, so the refusal names the switch instead of the plan.
        if (mode === "saas" && plan.id === FREE_PLAN_ID) {
          ineligibleReason ??= "disabled_by_platform";
        } else {
          capabilityBlocked = true;
        }
        continue;
      }

      eligibility ??= await resolveSharedBotEligibilityForPlan(
        db,
        target.workspace_id,
        plan,
        mode,
        now,
      );
      if (!eligibility.allowed) {
        const reason = ineligibleReasonOf(eligibility.reason);
        if (reason !== null) ineligibleReason ??= reason;
        else capabilityBlocked = true;
        continue;
      }

      reads ??= await readSharedBotReads(
        db,
        target.workspace_id,
        month,
        sharedBotIds,
        now.toISOString(),
        now,
        plan,
      );

      const cost = rpFor(level, bot.multiplier, reads.profile);
      if (cost === null) return collectedOr({ kind: "entitlement-unreadable" });
      // Unlimited is the non-commercial tier: no Credit admission read or price.
      if (plan.id !== UNLIMITED_PLAN_ID) {
        if (reads.rpPerCredit === null) {
          return collectedOr({ kind: "entitlement-unreadable" });
        }
        const priceMicros = sharedCreditPriceMicros(cost, reads.rpPerCredit);
        if (priceMicros === null) {
          return collectedOr({ kind: "entitlement-unreadable" });
        }
        if (reads.spendableMicros < priceMicros) {
          planBlocked = true;
          continue;
        }
      }

      const ceiling = reads.overrides.has(bot.botId) ? reads.overrides.get(bot.botId)! : bot.monthlyRp;
      const botUsed = reads.botUsage.get(bot.botId) ?? 0;
      if (ceiling !== null && botUsed + cost > ceiling) {
        botBlocked = botBlocked ?? bot.botId;
        continue;
      }
    } catch (error) {
      if (eligible.length > 0) return { kind: "selected", bots: eligible };
      throw error;
    }

    if (collect(bot)) return { kind: "selected", bots: eligible };
  }

  if (eligible.length > 0) return { kind: "selected", bots: eligible };
  if (planBlocked) return { kind: "refused", refusal: { kind: "quota-plan" } };
  if (botBlocked !== null) return { kind: "refused", refusal: { kind: "quota-bot", botId: botBlocked } };
  if (ineligibleReason !== null) {
    return { kind: "refused", refusal: { kind: "shared-bot-ineligible", reason: ineligibleReason } };
  }
  if (capabilityBlocked) return { kind: "refused", refusal: { kind: "shared-bot-not-included" } };
  return { kind: "refused", refusal: { kind: "no-review-bot" } };
}

/**
 * The relay's single-bot selection: the first eligible bot of the chain. The
 * chain evaluator owns all eligibility logic; this keeps the original outcome
 * shape unchanged.
 */
export async function selectReviewBot(input: RelayInput): Promise<RelayOutcome> {
  const outcome = await selectReviewBotChain(input, { stopAfterFirst: true });
  if (outcome.kind === "refused") return outcome;
  return { kind: "selected", botId: outcome.bots[0]!.botId };
}
