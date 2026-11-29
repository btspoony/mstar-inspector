/** Per-Bot multiplier distribution: see
 * `docs/specs/architecture/operator-admin-surface.md` § 3.3. */
import { createReviewBotsStore } from "../dashboard/apps-store";
import type { BotMultipliersReport } from "../contracts/bot-multipliers";
import type { DashboardD1 } from "../dashboard/users";
import { operatorLogin, type AdminContext } from "./gate";

/**
 * Read the distribution. Grouping happens in SQL — the count and the Bot list of
 * each value come out of the same group, so they can never disagree.
 */
export async function readBotMultiplierDistribution(db: DashboardD1): Promise<BotMultipliersReport> {
  const groups = await createReviewBotsStore(db).readMultiplierDistribution();
  return { groups: groups.map((group) => ({ ...group, count: group.bots.length })) };
}

/** `GET /api/runtime/bot-multipliers` — the read-only operator view. */
export async function readBotMultipliers(c: AdminContext): Promise<Response> {
  const login = await operatorLogin(c);
  if (!login) return c.notFound();
  const db = c.env.DB;
  if (!db) return c.notFound();
  return c.json(await readBotMultiplierDistribution(db));
}
