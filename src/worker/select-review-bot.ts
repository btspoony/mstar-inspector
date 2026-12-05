import type { BotScope } from "../dashboard/apps-store";
import type { DashboardD1 } from "../dashboard/users";
import { decodeWorkspacePlanRows, workspacePlanStatement, type PlanLimits } from "../dashboard/entitlement";
import type { ReviewTargetRow } from "../dashboard/targets-store";
import {
  decodeWorkspaceQuotaProfileWithPlans,
  planMonthlyRp,
  QUOTA_PROFILES_EMPTY_ERROR,
  quotaMonth,
  quotaSpent,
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

/** Why a delivery was refused. One value per delivery (D30). */
export type RelayRefusal =
  | { kind: "quota-plan" }
  | { kind: "quota-bot"; botId: string }
  | { kind: "shared-bot-not-included" }
  | { kind: "no-review-bot" }
  | { kind: "entitlement-unreadable" };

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

const CHAIN_SQL = `
  SELECT ib.bot_id AS bot_id, ib.position AS position, r.workspace_id AS workspace_id,
         r.scope AS scope, r.monthly_rp AS monthly_rp, r.multiplier AS multiplier
    FROM app_install_bots ib
    JOIN review_bots r ON r.id = ib.bot_id AND r.deleted_at IS NULL AND r.archived_at IS NULL
   WHERE ib.github_app_id = ?1 AND ib.workspace_id = ?2
   ORDER BY ib.position ASC`;

/** The install's ordered chain. One statement; no per-row read. */
export async function readChain(
  db: DashboardD1,
  appId: string,
  workspaceId: string,
): Promise<ChainBot[]> {
  const res = await db
    // shortcut: tenant-bypass — the chain statement scopes by the install's own
    // (app, workspace) key; the projection carries no tenant-visible name.
    // upgrade: tenant-filter it once a caller reads the chain without naming its workspace.
    .prepare(CHAIN_SQL)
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
  monthlyRp: number | null;
  /** Present (possibly with a NULL ceiling) only for bots that carry an override. */
  overrides: ReadonlyMap<string, number | null>;
  botUsage: ReadonlyMap<string, number>;
  sharedUsed: number;
};

/**
 * The workspace's plan, read once when the walk first meets a shared candidate
 * and BEFORE any quota read. A plan that lacks the shared-bot capability is
 * refused without consulting quota at all, even when those tables are
 * unreadable, and an own bot further down the chain stays reachable.
 */
async function readSharedBotPlan(db: DashboardD1, workspaceId: string): Promise<PlanLimits> {
  const rows = await workspacePlanStatement(db, workspaceId).all();
  return decodeWorkspacePlanRows(rows.results, "saas");
}

/**
 * The workspace-level quota facts every shared-bot candidate is judged against:
 * its pinned profile and that plan's ceiling, each chain bot's override and
 * month usage, and the month's shared RP. ONE batch plus one statement, read
 * lazily on the first ELIGIBLE shared candidate — the Own-bot (D15) and
 * `self-hosted` paths return before this is ever called, and a plan without the
 * shared-bot capability never reaches it.
 */
async function readSharedBotReads(
  db: DashboardD1,
  workspaceId: string,
  month: { month: string; startIso: string; endIso: string },
  botIds: readonly string[],
  at: string,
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

  return {
    profile: decoded.profile,
    monthlyRp: planMonthlyRp(decoded.profile.id, decoded.monthlyRpByPlan, plan.id),
    overrides,
    botUsage,
    // The whole workspace's month, not the chain's: its own statement.
    sharedUsed: await sharedMonthlyRp(db, workspaceId, month),
  };
}

/**
 * The relay (Task 5): walk the install's chain in position order and take the
 * first bot that passes. One refusal per delivery, and `scope` says which
 * ceiling produced it.
 *
 * THE OWN-BOT SHORTCUT (D15) is a ZERO-READ path, not a passing branch: an own
 * bot returns before the profile read, the month sum, the ceiling read and the
 * entitlement call. A test asserts that by statement counting — "it happened to
 * pass because the workspace had room" is not the shortcut.
 *
 * A shared bot runs plan capability → plan month (shared RP only) → this bot's
 * month. A bot whose owner stopped sharing is SKIPPED, not refused: it stays in
 * the chain as an unavailable row (D29), and skip-on-unavailable is what makes
 * an own bot further down reachable.
 *
 * A chain's shared candidates are judged against ONE snapshot
 * ({@link readSharedBotReads}): the profile, ceilings and month sums do not
 * vary by candidate, so re-reading them per bot was pure round-trip cost. The
 * plan capability is checked first, once, so a plan without it refuses (or
 * falls through to an own bot) without issuing any quota read.
 */
export async function selectReviewBot(input: RelayInput): Promise<RelayOutcome> {
  const { db, mode, target, now, level } = input;
  const chain = await readChain(db, target.app_id, target.workspace_id);
  if (chain.length === 0) return { kind: "refused", refusal: { kind: "no-review-bot" } };

  const month = quotaMonth(now);
  // Every bot a shared-bot read can be about: shared, and not the caller's own.
  const sharedBotIds = chain
    .filter((bot) => bot.scope === "shared" && bot.workspaceId !== target.workspace_id)
    .map((bot) => bot.botId);

  let reads: SharedBotReads | null = null;
  let plan: PlanLimits | null = null;
  let planBlocked = false;
  let capabilityBlocked = false;
  let botBlocked: string | null = null;

  for (const bot of chain) {
    if (bot.scope !== "shared" && bot.workspaceId !== target.workspace_id) {
      continue;
    }
    if (bot.workspaceId === target.workspace_id) {
      return { kind: "selected", botId: bot.botId };
    }
    if (mode === "self-hosted") {
      return { kind: "selected", botId: bot.botId };
    }

    plan ??= await readSharedBotPlan(db, target.workspace_id);
    if (!plan.sharedBotAllowed) {
      capabilityBlocked = true;
      continue;
    }

    reads ??= await readSharedBotReads(
      db,
      target.workspace_id,
      month,
      sharedBotIds,
      now.toISOString(),
      plan,
    );

    const cost = rpFor(level, bot.multiplier, reads.profile);
    if (cost === null) return { kind: "refused", refusal: { kind: "entitlement-unreadable" } };
    if (quotaSpent(reads.sharedUsed, reads.monthlyRp, cost)) {
      planBlocked = true;
      continue;
    }

    const ceiling = reads.overrides.has(bot.botId) ? reads.overrides.get(bot.botId)! : bot.monthlyRp;
    const botUsed = reads.botUsage.get(bot.botId) ?? 0;
    if (ceiling !== null && botUsed + cost > ceiling) {
      botBlocked = botBlocked ?? bot.botId;
      continue;
    }

    return { kind: "selected", botId: bot.botId };
  }

  if (planBlocked) return { kind: "refused", refusal: { kind: "quota-plan" } };
  if (botBlocked !== null) return { kind: "refused", refusal: { kind: "quota-bot", botId: botBlocked } };
  if (capabilityBlocked) return { kind: "refused", refusal: { kind: "shared-bot-not-included" } };
  return { kind: "refused", refusal: { kind: "no-review-bot" } };
}

async function sharedMonthlyRp(
  db: DashboardD1,
  workspaceId: string,
  month: { startIso: string; endIso: string },
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(rp), 0) AS total FROM usage_events
        WHERE workspace_id = ?1 AND occurred_at >= ?2 AND occurred_at < ?3 AND source = 'shared'`,
    )
    .bind(workspaceId, month.startIso, month.endIso)
    .first<{ total: number }>();
  return Number(row?.total ?? 0);
}
