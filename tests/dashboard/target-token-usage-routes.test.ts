import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import type { Env } from "../../src/worker/env";
import { tokenUsageStatements, type TokenUsageRow } from "../../src/store/token-usage-store";
import { readTokenUsage, type TokenUsageD1 } from "../../src/dashboard/token-usage-store";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

/**
 * Seed ages land on `occurred_at` in the exact `new Date().toISOString()`
 * format the pipeline writes — matching the production write face is what
 * makes the window predicate's string comparison exercised at all.
 */
const DAY_MS = 86_400_000;

const SESSION_SECRET = ["test", "token", "usage", "session", "32-bytes!"].join("-");

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DB: db,
  } as unknown as Env;
}

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedWorkspace(db: TestD1, id: string, login: string, role = "owner"): void {
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    id,
    id,
    id,
    "2026-10-01T00:00:00.000Z",
  );
  const userId = crypto.randomUUID();
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    userId,
    login,
    "2026-10-01T00:00:00.000Z",
  );
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    id,
    userId,
    role,
    "2026-10-01T00:00:00.000Z",
  );
}

let attemptCounter = 0;

/**
 * One usage row for `targetId`, written through the same statements the
 * pipeline batches — `occurredAt` is the write-time instant, so a seeded
 * age lands inside/outside the window the same way a live row would.
 * Date assertions pass one captured `nowMs`, so the seeded rows and the
 * expected bucket keys share a single clock read and never straddle midnight.
 */
async function seedUsage(
  db: TestD1,
  targetId: string,
  workspaceId: string,
  bucket: TokenUsageRow | TokenUsageRow[],
  daysAgo: number,
  nowMs = Date.now(),
): Promise<void> {
  await db.batch(
    tokenUsageStatements(db, {
      attemptId: `attempt-${(attemptCounter += 1)}`,
      targetId,
      workspaceId,
      // -1ms keeps `daysAgo = 0` deterministically inside the half-open
      // [lower, now) window: a seed at the exact query instant would be
      // excluded whenever the seed and the read share the millisecond.
      occurredAt: new Date(nowMs - daysAgo * DAY_MS - 1).toISOString(),
      buckets: Array.isArray(bucket) ? bucket : [bucket],
    }),
  );
}

/** Monday-anchored UTC week start of a UTC date — the test's concrete-date pin. */
function mondayOf(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  return new Date(Date.UTC(y!, m! - 1, d! - ((dow + 6) % 7))).toISOString().slice(0, 10);
}

async function get(db: TestD1, path: string, login: string): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${path}`, {
      headers: {
        Accept: "application/json",
        Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
      },
    }),
    withSpaAssets(envFor(db)),
  );
}

const ARK = { provider: "ark", model: "deepseek-v4-flash" };
const OPENAI = { provider: "openai", model: "gpt-5.2" };

function fixture(): { db: TestD1; widgets: string; portal: string } {
  const db = createMigratedTestD1();
  seedWorkspace(db, "ws-two", "dana");
  seedWorkspace(db, "ws-foreign", "frank");
  seedBot(db, "bot-one", 9301);
  seedBot(db, "bot-two", 9302);
  seedBot(db, "bot-foreign", 9303);
  const widgets = seedTarget(db, "bot-one", { id: "t-widgets", workspaceId: "ws-two", repoName: "widgets" });
  const portal = seedTarget(db, "bot-two", { id: "t-portal", workspaceId: "ws-two", repoName: "portal" });
  seedTarget(db, "bot-foreign", { id: "t-foreign", workspaceId: "ws-foreign" });
  return { db, widgets, portal };
}

describe("GET /dashboard/<ref>/api/targets/:targetId/token-usage", () => {
  test("two providers aggregate separately, with a total, scoped to the target", async () => {
    const { db, widgets, portal } = fixture();
    // Exact binary fractions so SUM and JS addition agree to the bit.
    await seedUsage(db, widgets, "ws-two", { ...ARK, input: 100, output: 40, cacheRead: 10, cacheWrite: 5, total: 155, requests: 3, costUsd: 0.5 }, 1);
    await seedUsage(db, widgets, "ws-two", { ...ARK, input: 50, output: 20, cacheRead: 0, cacheWrite: 0, total: 70, requests: 2, costUsd: 0.25 }, 2);
    await seedUsage(db, widgets, "ws-two", { ...OPENAI, input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10, requests: 1, costUsd: 0.125 }, 1);
    // Same workspace, other target — must never leak into this read.
    await seedUsage(db, portal, "ws-two", { ...OPENAI, input: 900, output: 90, cacheRead: 9, cacheWrite: 9, total: 1008, requests: 9, costUsd: 9.9 }, 1);

    const res = await get(db, "ws-two/api/targets/t-widgets/token-usage?window=30", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      window_days: number;
      buckets: Array<Record<string, number | string>>;
      total: Record<string, number>;
    };
    expect(body.window_days).toBe(30);
    expect(body.buckets).toEqual([
      { provider: "ark", model: "deepseek-v4-flash", requests: 5, input: 150, cache_read: 10, cache_write: 5, output: 60, total: 225, cost_usd: 0.75 },
      { provider: "openai", model: "gpt-5.2", requests: 1, input: 7, cache_read: 0, cache_write: 0, output: 3, total: 10, cost_usd: 0.125 },
    ]);
    expect(body.total).toEqual({
      requests: 6,
      input: 157,
      cache_read: 10,
      cache_write: 5,
      output: 63,
      total: 235,
      cost_usd: 0.875,
    });
  });

  test("the window predicate is UTC and half-open: old rows fall out, a just-written row stays in", async () => {
    const { db, widgets } = fixture();
    await seedUsage(db, widgets, "ws-two", { ...ARK, input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, requests: 1, costUsd: 0.001 }, 2);
    // Written at the current instant — the case a space-formatted upper bound hid.
    await seedUsage(db, widgets, "ws-two", { ...ARK, input: 2, output: 1, cacheRead: 0, cacheWrite: 0, total: 7, requests: 1, costUsd: 0.001 }, 0);
    await seedUsage(db, widgets, "ws-two", { ...ARK, input: 40, output: 8, cacheRead: 0, cacheWrite: 0, total: 48, requests: 1, costUsd: 0.004 }, 40);
    const res = await get(db, "ws-two/api/targets/t-widgets/token-usage", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      window_days: number;
      buckets: Array<{ input: number; total: number }>;
      total: { total: number };
    };
    expect(body.window_days).toBe(30);
    expect(body.buckets).toHaveLength(1);
    expect(body.buckets[0]).toMatchObject({ input: 12, total: 22 });
    expect(body.total.total).toBe(22);
  });

  test("a target with no rows answers the empty shape, not an error", async () => {
    const { db } = fixture();
    const res = await get(db, "ws-two/api/targets/t-portal/token-usage?window=7", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { window_days: number; buckets: unknown[]; total: { total: number } };
    expect(body.window_days).toBe(7);
    expect(body.buckets).toEqual([]);
    expect(body.total.total).toBe(0);
  });

  test("a foreign or unknown target is refused exactly like the sibling target routes", async () => {
    const { db } = fixture();
    for (const [path, login] of [
      ["ws-two/api/targets/t-foreign/token-usage", "dana"],
      ["ws-foreign/api/targets/t-widgets/token-usage", "frank"],
      ["ws-two/api/targets/no-such-target/token-usage", "dana"],
    ] as const) {
      const res = await get(db, path, login);
      expect(res.status, path).toBe(404);
      expect(await res.json(), path).toEqual({ error: "unknown target" });
    }
  });

  test("a non-numeric window answers the insights parser's 400", async () => {
    const { db } = fixture();
    const res = await get(db, "ws-two/api/targets/t-widgets/token-usage?window=soon", "dana");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "window must be a non-negative integer number of days" });
  });
});

describe("token-usage trend (additive fields)", () => {
  test("attempts count distinct attempts, and the day trend zero-fills the shared grid", async () => {
    const { db, widgets } = fixture();
    const now = Date.now();
    // One attempt with two provider rows, then a retry — attempts must be 2,
    // not 3 (the row count).
    await seedUsage(
      db,
      widgets,
      "ws-two",
      [
        { ...ARK, input: 100, output: 40, cacheRead: 10, cacheWrite: 5, total: 155, requests: 3, costUsd: 0.5 },
        { ...OPENAI, input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10, requests: 1, costUsd: 0.125 },
      ],
      1,
      now,
    );
    await seedUsage(db, widgets, "ws-two", { ...ARK, input: 50, output: 20, cacheRead: 0, cacheWrite: 0, total: 70, requests: 2, costUsd: 0.25 }, 2, now);

    const res = await get(db, "ws-two/api/targets/t-widgets/token-usage?window=30", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      attempts: number;
      total: Record<string, number>;
      trend: { granularity: string; buckets: Array<Record<string, number | string>> };
    };
    expect(body.attempts).toBe(2);
    expect(body.trend.granularity).toBe("day");
    expect(body.trend.buckets).toHaveLength(31);

    const yesterday = new Date(now - DAY_MS - 1).toISOString().slice(0, 10);
    const today = new Date(now).toISOString().slice(0, 10);
    expect(body.trend.buckets.find((bucket) => bucket.bucket_start === yesterday)).toEqual({
      bucket_start: yesterday,
      requests: 4,
      input: 107,
      cache_read: 10,
      cache_write: 5,
      output: 43,
      total: 165,
      cost_usd: 0.625,
      attempts: 1,
    });
    expect(body.trend.buckets.find((bucket) => bucket.bucket_start === today)).toEqual({
      bucket_start: today,
      requests: 0,
      input: 0,
      cache_read: 0,
      cache_write: 0,
      output: 0,
      total: 0,
      cost_usd: 0,
      attempts: 0,
    });

    // The window aggregate and the trend describe the same rows.
    expect(body.trend.buckets.reduce((sum, bucket) => sum + (bucket.total as number), 0)).toBe(body.total.total!);
    expect(body.trend.buckets.reduce((sum, bucket) => sum + (bucket.attempts as number), 0)).toBe(2);
  });

  test("90 days buckets by the shared Monday-anchored week grid", async () => {
    const { db, widgets } = fixture();
    const now = Date.now();
    await seedUsage(db, widgets, "ws-two", { ...ARK, input: 100, output: 55, cacheRead: 0, cacheWrite: 0, total: 155, requests: 3, costUsd: 0.5 }, 1, now);

    const res = await get(db, "ws-two/api/targets/t-widgets/token-usage?window=90", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      trend: { granularity: string; buckets: Array<Record<string, number | string>> };
    };
    expect(body.trend.granularity).toBe("week");
    const buckets = body.trend.buckets;
    // Every bucket start is a Monday, ascending; the injected-clock test pins
    // the grid boundaries. Observed keys derive from the fixture instant only.
    for (const bucket of buckets) {
      expect(new Date(`${bucket.bucket_start}T00:00:00Z`).getUTCDay()).toBe(1);
    }
    // The observed week carries the rows; early weeks are zero-filled.
    const observedWeek = mondayOf(new Date(now - DAY_MS - 1).toISOString().slice(0, 10));
    expect(buckets.find((bucket) => bucket.bucket_start === observedWeek)).toMatchObject({
      total: 155,
      requests: 3,
      attempts: 1,
    });
    expect(buckets.some((bucket) => bucket.total === 0)).toBe(true);
    expect(buckets.reduce((sum, bucket) => sum + (bucket.total as number), 0)).toBe(155);
    expect(buckets.reduce((sum, bucket) => sum + (bucket.attempts as number), 0)).toBe(1);
  });

  test("the attempt headline derives from the trend rows, with no separate count statement (QC3-03)", async () => {
    const { db, widgets } = fixture();
    const now = Date.now();
    // One attempt across two provider/model rows, then a retry.
    await seedUsage(
      db,
      widgets,
      "ws-two",
      [
        { ...ARK, input: 100, output: 40, cacheRead: 10, cacheWrite: 5, total: 155, requests: 3, costUsd: 0.5 },
        { ...OPENAI, input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10, requests: 1, costUsd: 0.125 },
      ],
      1,
      now,
    );
    await seedUsage(db, widgets, "ws-two", { ...ARK, input: 50, output: 20, cacheRead: 0, cacheWrite: 0, total: 70, requests: 2, costUsd: 0.25 }, 2, now);

    const statements: string[] = [];
    const counting = {
      prepare(query: string) {
        statements.push(query);
        return db.prepare(query);
      },
    };
    const payload = await readTokenUsage(
      counting,
      { kind: "target", targetId: widgets, workspaceId: "ws-two" },
      { windowDays: 30, nowMs: now },
    );

    expect(payload.attempts).toBe(2);
    expect(payload.attempts).toBe(payload.trend.buckets.reduce((sum, bucket) => sum + bucket.attempts, 0));
    expect(payload.total).toEqual({
      requests: 6,
      input: 157,
      cache_read: 10,
      cache_write: 5,
      output: 63,
      total: 235,
      cost_usd: 0.875,
    });
    expect(statements.filter((query) => query.includes("attempt_id"))).toHaveLength(1);
  });

  test("total and attempts follow the trend rows, not the provider/model aggregate (QC3-03)", async () => {
    const aggregateRow = {
      provider: "ark",
      model: "deepseek-v4-flash",
      requests: 900,
      input: 900,
      cache_read: 90,
      cache_write: 90,
      output: 90,
      total: 900,
      cost_usd: 90,
    };
    const trendRow = {
      bucket_start: "2026-01-01",
      requests: 2,
      input: 10,
      cache_read: 1,
      cache_write: 2,
      output: 3,
      total: 16,
      cost_usd: 0.5,
      attempts: 2,
    };
    const fakeDb = {
      prepare(query: string) {
        const results = query.includes("COUNT(DISTINCT u.attempt_id)") ? [trendRow] : [aggregateRow];
        return { bind: () => ({ all: async () => ({ results }) }) };
      },
    } as unknown as TokenUsageD1;

    const payload = await readTokenUsage(
      fakeDb,
      { kind: "target", targetId: "t-fake", workspaceId: "ws-fake" },
      { windowDays: 30, nowMs: Date.UTC(2026, 0, 2) },
    );

    // The aggregate still owns `buckets`; the headline follows the trend rows.
    expect(payload.buckets).toEqual([aggregateRow]);
    expect(payload.total).toEqual({
      requests: 2,
      input: 10,
      cache_read: 1,
      cache_write: 2,
      output: 3,
      total: 16,
      cost_usd: 0.5,
    });
    expect(payload.attempts).toBe(2);
  });
});

describe("GET /dashboard/<ref>/api/insights/token-usage (workspace scope)", () => {
  test("reads only the caller's live targets, excluding another workspace and deleted targets", async () => {
    const { db, widgets, portal } = fixture();
    seedBot(db, "bot-gone", 9304);
    seedTarget(db, "bot-gone", { id: "t-gone", workspaceId: "ws-two", repoName: "gone" });
    seed(db, "UPDATE review_targets SET deleted_at = '2026-12-01T00:00:00.000Z' WHERE id = 't-gone'");

    await seedUsage(db, widgets, "ws-two", { ...ARK, input: 100, output: 40, cacheRead: 0, cacheWrite: 0, total: 140, requests: 2, costUsd: 0.5 }, 1);
    await seedUsage(db, portal, "ws-two", { ...OPENAI, input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, requests: 1, costUsd: 0.25 }, 2);
    await seedUsage(db, "t-foreign", "ws-foreign", { ...ARK, input: 900, output: 90, cacheRead: 0, cacheWrite: 0, total: 990, requests: 9, costUsd: 9 }, 1);
    await seedUsage(db, "t-gone", "ws-two", { ...ARK, input: 500, output: 50, cacheRead: 0, cacheWrite: 0, total: 550, requests: 5, costUsd: 5 }, 1);

    const res = await get(db, "ws-two/api/insights/token-usage?window=30", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      attempts: number;
      buckets: unknown[];
      total: Record<string, number>;
      trend: { granularity: string; buckets: Array<Record<string, number | string>> };
    };
    expect(body.attempts).toBe(2);
    expect(body.buckets).toEqual([
      { provider: "ark", model: "deepseek-v4-flash", requests: 2, input: 100, cache_read: 0, cache_write: 0, output: 40, total: 140, cost_usd: 0.5 },
      { provider: "openai", model: "gpt-5.2", requests: 1, input: 10, cache_read: 0, cache_write: 0, output: 5, total: 15, cost_usd: 0.25 },
    ]);
    expect(body.total).toEqual({
      requests: 3,
      input: 110,
      cache_read: 0,
      cache_write: 0,
      output: 45,
      total: 155,
      cost_usd: 0.75,
    });
    expect(body.trend.granularity).toBe("day");
    expect(body.trend.buckets).toHaveLength(31);
    expect(body.trend.buckets.reduce((sum, bucket) => sum + (bucket.total as number), 0)).toBe(155);
    expect(body.trend.buckets.reduce((sum, bucket) => sum + (bucket.attempts as number), 0)).toBe(2);
  });

  test("the repo filter narrows both the aggregate and the trend", async () => {
    const { db, widgets, portal } = fixture();
    await seedUsage(db, widgets, "ws-two", { ...ARK, input: 100, output: 55, cacheRead: 0, cacheWrite: 0, total: 155, requests: 3, costUsd: 0.5 }, 1);
    await seedUsage(db, portal, "ws-two", { ...OPENAI, input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, requests: 1, costUsd: 0.25 }, 1);

    const res = await get(db, "ws-two/api/insights/token-usage?window=30&repo=acme%2Fwidgets", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      attempts: number;
      buckets: unknown[];
      total: Record<string, number>;
      trend: { buckets: Array<Record<string, number | string>> };
    };
    expect(body.attempts).toBe(1);
    expect(body.buckets).toEqual([
      { provider: "ark", model: "deepseek-v4-flash", requests: 3, input: 100, cache_read: 0, cache_write: 0, output: 55, total: 155, cost_usd: 0.5 },
    ]);
    expect(body.total.total).toBe(155);
    expect(body.trend.buckets.reduce((sum, bucket) => sum + (bucket.total as number), 0)).toBe(155);
    expect(body.trend.buckets.reduce((sum, bucket) => sum + (bucket.attempts as number), 0)).toBe(1);
  });

  test("a workspace with no usage answers zero totals, zero attempts and a zero-filled trend", async () => {
    const { db } = fixture();
    const res = await get(db, "ws-two/api/insights/token-usage?window=7", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      window_days: number;
      attempts: number;
      buckets: unknown[];
      total: Record<string, number>;
      trend: { granularity: string; buckets: Array<Record<string, number | string>> };
    };
    expect(body.window_days).toBe(7);
    expect(body.buckets).toEqual([]);
    expect(body.attempts).toBe(0);
    expect(body.total).toEqual({ requests: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, total: 0, cost_usd: 0 });
    expect(body.trend.granularity).toBe("day");
    expect(body.trend.buckets).toHaveLength(8);
    expect(body.trend.buckets.every((bucket) => bucket.total === 0 && bucket.attempts === 0)).toBe(true);
  });

  test("a non-manager is refused", async () => {
    const { db } = fixture();
    seedWorkspace(db, "ws-member", "gina", "member");
    const res = await get(db, "ws-member/api/insights/token-usage", "gina");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });
});

describe("readTokenUsage clock propagation", () => {
  const EMPTY_TOTALS = { requests: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, total: 0, cost_usd: 0 };

  test("both trend grids come from the injected instant, not wall time", async () => {
    const db = createMigratedTestD1();
    // 2024-03-15T10:00Z is years away from wall time: a grid built from
    // Date.now() cannot produce these keys.
    const nowMs = Date.UTC(2024, 2, 15, 10);
    const scope = { kind: "target" as const, targetId: "t-none", workspaceId: "ws-none" };

    const week = await readTokenUsage(db, scope, { windowDays: 7, nowMs });
    expect(week.trend.granularity).toBe("day");
    expect(week.trend.buckets.map((bucket) => bucket.bucket_start)).toEqual([
      "2024-03-08",
      "2024-03-09",
      "2024-03-10",
      "2024-03-11",
      "2024-03-12",
      "2024-03-13",
      "2024-03-14",
      "2024-03-15",
    ]);
    expect(week.trend.buckets.every((bucket) => bucket.total === 0 && bucket.attempts === 0)).toBe(true);
    expect(week.buckets).toEqual([]);
    expect(week.total).toEqual(EMPTY_TOTALS);
    expect(week.attempts).toBe(0);

    const quarter = await readTokenUsage(db, scope, { windowDays: 90, nowMs });
    expect(quarter.trend.granularity).toBe("week");
    expect(quarter.trend.buckets.map((bucket) => bucket.bucket_start)).toEqual([
      "2023-12-11",
      "2023-12-18",
      "2023-12-25",
      "2024-01-01",
      "2024-01-08",
      "2024-01-15",
      "2024-01-22",
      "2024-01-29",
      "2024-02-05",
      "2024-02-12",
      "2024-02-19",
      "2024-02-26",
      "2024-03-04",
      "2024-03-11",
    ]);
    expect(quarter.trend.buckets.every((bucket) => bucket.total === 0 && bucket.attempts === 0)).toBe(true);
    expect(quarter.buckets).toEqual([]);
    expect(quarter.total).toEqual(EMPTY_TOTALS);
    expect(quarter.attempts).toBe(0);
  });
});
