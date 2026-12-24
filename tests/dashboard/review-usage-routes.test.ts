import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { reviewUsageMonth } from "../../src/dashboard/review-usage-store";
import { quotaMonth } from "../../src/store/quota-store";
import { ensureBillingCatalogSnapshot } from "../../src/store/billing-catalog";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "review", "usage", "session", "32-bytes!"].join("-");
const OPERATOR = "Support-Bot";

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    PLATFORM_OPERATORS: OPERATOR.toLowerCase(),
    DB: db,
    ...overrides,
  } as unknown as Env;
}

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedUser(db: TestD1, login: string): string {
  const id = crypto.randomUUID();
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    id,
    login,
    "2026-10-01T00:00:00.000Z",
  );
  return id;
}

function seedMembership(
  db: TestD1,
  workspaceId: string,
  userId: string,
  role: "owner" | "admin" | "member",
): void {
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    workspaceId,
    userId,
    role,
    "2026-10-01T00:00:00.000Z",
  );
}

function seedWorkspace(db: TestD1, id: string, slug: string): void {
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    id,
    slug,
    slug,
    "2026-10-01T00:00:00.000Z",
  );
}

function seedReviewNow(db: TestD1, id: string, prNumber: number, targetId: string, botId: string): void {
  seed(
    db,
    `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, app_id, target_id)
     VALUES (?, 1, 'acme', 'widgets', ?, ?, ?, 'pass', ?, ?)`,
    id,
    prNumber,
    id,
    new Date().toISOString().slice(0, 19).replace("T", " "),
    botId,
    targetId,
  );
}

async function getUsage(db: TestD1, ref: string, login: string | null): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (login !== null) headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/review-usage`, { headers }),
    withSpaAssets(envFor(db)),
  );
}

function seedStagingTerms(db: TestD1, now: Date): void {
  const effective = new Date(now.getTime() - 60_000).toISOString();
  const row = db.raw.query("SELECT MAX(version) AS v FROM quota_profiles").get() as { v: number };
  seed(
    db,
    `INSERT INTO quota_profiles
       (id, version, effective_from, base_quick, base_standard, base_deep,
        rp_per_credit, byok_rate_bps, notes, created_at, created_by)
     VALUES ('quota-staging', ?, ?, 50, 100, 400, 100, 800, 'fixture', ?, 'fixture')`,
    row.v + 1,
    effective,
    effective,
  );
  seed(
    db,
    `INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES
       ('quota-staging', 'free', 1000), ('quota-staging', 'pro', 10000), ('quota-staging', 'unlimited', NULL)`,
  );
}

function fixture(): TestD1 {
  const db = createMigratedTestD1();
  const dana = seedUser(db, "dana");
  const frank = seedUser(db, "frank");
  const olga = seedUser(db, "olga");
  seedUser(db, OPERATOR);
  seedWorkspace(db, "ws-acme", "acme");
  seedWorkspace(db, "ws-other", "other");
  seedMembership(db, "ws-acme", dana, "owner");
  seedMembership(db, "ws-acme", frank, "member");
  seedMembership(db, "ws-other", olga, "member");
  seed(
    db,
    "INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_start, current_period_end) VALUES ('ws-acme', 'pro', 'active', ?, ?, '2026-10-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')",
    "2026-10-01T00:00:00.000Z",
    "2026-10-01T00:00:00.000Z",
  );

  seedBot(db, "bot-shared", 9101);
  seed(db, "UPDATE review_bots SET scope = 'shared', shared_at = '2026-10-01 00:00:00' WHERE id = 'bot-shared'");
  seedBot(db, "bot-own", 9102);
  seedBot(db, "bot-other", 9103);
  const sharedTarget = seedTarget(db, "bot-shared", { workspaceId: "ws-acme" });
  const ownTarget = seedTarget(db, "bot-own", { workspaceId: "ws-acme" });
  const otherTarget = seedTarget(db, "bot-other", { workspaceId: "ws-other" });

  seed(
    db,
    `INSERT INTO billing_credit_lots (id, workspace_id, source, granted_micros, remaining_micros, expires_at, sequence, catalog_version_id, source_ref, created_at)
     VALUES ('lot-acme', 'ws-acme', 'free', 50000000, 50000000, NULL, 1, NULL, NULL, '2026-10-01 00:00:00')`,
  );
  seedReviewNow(db, "r-acme-shared-1", 1, sharedTarget, "bot-shared");
  seedReviewNow(db, "r-acme-shared-2", 2, sharedTarget, "bot-shared");
  seedReviewNow(db, "r-acme-own", 3, ownTarget, "bot-own");
  for (const [index, id] of ["r-other-1", "r-other-2", "r-other-3", "r-other-4"].entries()) {
    seedReviewNow(db, id!, index + 10, otherTarget, "bot-other");
  }
  return db;
}

describe("GET /dashboard/<ref>/api/settings/review-usage", () => {
  test("a member reads this workspace's two counts and nothing about another workspace", async () => {
    const db = fixture();
    const res = await getUsage(db, "ws-acme", "frank");
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    const month = quotaMonth(new Date());
    expect(body).toEqual({
      month: reviewUsageMonth(new Date()).month,
      sharedReviews: 2,
      ownReviews: 1,
      sharedBot: "available",
      shared_bot_eligibility: {
        allowed: true,
        reason: "eligible",
        minGithubAgeDays: 30,
        currentAccountAgeDays: null,
        remainingDays: null,
      },
      plan: { id: "pro", name: "Pro" },
      usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 0 },
      review_estimates: {
        byokRateBps: 500,
        shared: {
          quick: { costMicros: 50_000, reviews: 1_000 },
          standard: { costMicros: 100_000, reviews: 500 },
          deep: { costMicros: 300_000, reviews: 166 },
        },
        byok: {
          quick: { costMicros: 2_500, reviews: 20_000 },
          standard: { costMicros: 5_000, reviews: 10_000 },
          deep: { costMicros: 15_000, reviews: 3_333 },
        },
      },
      quota: {
        usedRp: 0,
        limitRp: 20000,
        sharedRp: 0,
        byokRp: 0,
        rpPerCredit: 20,
        profileVersion: 1,
        profileFrom: "2026-10-24",
        resetOn: month.endIso.slice(0, 10),
      },
    });
    expect(JSON.stringify(body)).not.toContain("ws-other");
  });

  test("usageBreakdown sums this workspace's actual consume debits by target bot scope", async () => {
    const db = fixture();
    for (const [reviewId, seq, amount, token] of [
      ["r-acme-shared-1", 1, -250000, "token-shared-1"],
      ["r-acme-shared-2", 1, -750000, "token-shared-2"],
      ["r-acme-own", 1, -50000, "token-own"],
    ] as const) {
      seed(
        db,
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
         VALUES (?, ?, ?, 'ws-acme', ?)`,
        reviewId,
        seq,
        token,
        new Date().toISOString(),
      );
      seed(
        db,
        `INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, review_id, seq, execution_token, catalog_version_id, created_at)
         VALUES (?, 'ws-acme', 'lot-acme', 'consume', ?, ?, ?, ?, NULL, ?)`,
        `consume-${token}`,
        amount,
        reviewId,
        seq,
        token,
        new Date().toISOString(),
      );
    }
    const res = await getUsage(db, "ws-acme", "frank");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { usageBreakdown: unknown; plan: unknown };
    expect(body.usageBreakdown).toEqual({ sharedCreditsMicros: 1_000_000, ownCreditsMicros: 50_000 });
    expect(body.plan).toEqual({ id: "pro", name: "Pro" });
  });

  test("the credit block reads the month's RP, its source split and the judging profile", async () => {
    const db = fixture();
    for (const [reviewId, rp, source] of [
      ["usage-shared", 60, "shared"],
      ["usage-byok", 2, "byok"],
    ] as const) {
      seed(
        db,
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source)
         VALUES (?, 1, ?, 'ws-acme', ?, ?, ?)`,
        reviewId,
        `token-${reviewId}`,
        new Date().toISOString(),
        rp,
        source,
      );
    }
    const res = await getUsage(db, "ws-acme", "frank");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { quota: Record<string, unknown> };
    expect(body.quota).toMatchObject({
      usedRp: 62,
      limitRp: 20000,
      sharedRp: 60,
      byokRp: 2,
      rpPerCredit: 20,
    });
  });

  test("an unlimited plan reports a NULL ceiling, never 0", async () => {
    const db = fixture();
    seed(
      db,
      "INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end) VALUES ('ws-other', 'unlimited', 'active', ?, ?, '2099-01-01T00:00:00.000Z')",
      "2026-10-01T00:00:00.000Z",
      "2026-10-01T00:00:00.000Z",
    );
    const res = await getUsage(db, "ws-other", "olga");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { quota: Record<string, unknown>; review_estimates: unknown };
    expect(body.quota).toMatchObject({ limitRp: null });
    expect(body.review_estimates).toBeNull();
  });

  test("self-hosted reports no quota block at all — and reads no profile", async () => {
    const db = fixture();
    seed(db, "DELETE FROM quota_profile_plans");
    seed(db, "DELETE FROM quota_profiles");
    const res = await worker.fetch(
      new Request(`https://worker.local/dashboard/ws-acme/api/settings/review-usage`, {
        headers: {
          Accept: "application/json",
          Cookie: `${SESSION_COOKIE}=${await createSessionValue("frank", null, SESSION_SECRET)}`,
        },
      }),
      withSpaAssets(envFor(db, { DEPLOYMENT_MODE: "self-hosted" })),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      quota: null,
      sharedReviews: 2,
      ownReviews: 1,
      sharedBot: "available",
      shared_bot_eligibility: {
        allowed: true,
        reason: "not_in_plan",
        minGithubAgeDays: 0,
        currentAccountAgeDays: null,
        remainingDays: null,
      },
      plan: { id: "unlimited", name: "Unlimited" },
      usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 0 },
      review_estimates: null,
    });
  });

  test("a caller who is not a member of the addressed workspace gets the tenant 404", async () => {
    const db = fixture();
    expect((await getUsage(db, "ws-acme", "olga")).status).toBe(404);
    expect((await getUsage(db, "ws-other", "frank")).status).toBe(404);
    expect((await getUsage(db, "ws-acme", null)).status).toBe(302);
  });

  test("the shared-bot state follows the plan and the designated bot", async () => {
    const db = fixture();
    const stateOf = async (ref: string): Promise<unknown> => {
      const res = await getUsage(db, ref, "dana");
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      if (typeof body !== "object" || body === null || !("sharedBot" in body)) {
        throw new Error("usage payload carries no sharedBot");
      }
      return body.sharedBot;
    };

    expect(await stateOf("ws-acme")).toBe("available");

    seed(db, "UPDATE review_bots SET scope = 'owned', shared_at = NULL WHERE id = 'bot-shared'");
    expect(await stateOf("ws-acme")).toBe("not-designated");

    seed(db, "DELETE FROM workspace_subscriptions WHERE workspace_id = 'ws-acme'");
    seed(
      db,
      `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
       VALUES ('platform.free_shared_bot_allowed', '0', datetime('now'), 'fixture')`,
    );
    expect(await stateOf("ws-acme")).toBe("not-in-plan");
  });

  test("Free shared-bot eligibility gates the usage card state for new or unverified owners", async () => {
    const db = fixture();
    seed(db, "DELETE FROM workspace_subscriptions WHERE workspace_id = 'ws-acme'");
    const usage = async (): Promise<{
      sharedBot: unknown;
      shared_bot_eligibility: {
        allowed: boolean;
        reason: string;
        minGithubAgeDays: number;
        currentAccountAgeDays: number | null;
        remainingDays: number | null;
      };
    }> => {
      const res = await getUsage(db, "ws-acme", "frank");
      expect(res.status).toBe(200);
      return (await res.json()) as never;
    };

    seed(
      db,
      "UPDATE users SET github_created_at = ? WHERE github_login = 'dana'",
      new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
    );
    const tooNew = await usage();
    expect(tooNew.sharedBot).toBe("not-in-plan");
    expect(tooNew.shared_bot_eligibility).toMatchObject({
      allowed: false,
      reason: "account_too_new",
      minGithubAgeDays: 30,
      currentAccountAgeDays: 5,
    });

    seed(db, "UPDATE users SET github_created_at = NULL WHERE github_login = 'dana'");
    const unverified = await usage();
    expect(unverified.sharedBot).toBe("not-in-plan");
    expect(unverified.shared_bot_eligibility).toMatchObject({
      allowed: false,
      reason: "account_age_unverified",
      currentAccountAgeDays: null,
      remainingDays: null,
    });

    seed(
      db,
      "UPDATE users SET github_created_at = ? WHERE github_login = 'dana'",
      new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString(),
    );
    const eligible = await usage();
    expect(eligible.sharedBot).toBe("available");
    expect(eligible.shared_bot_eligibility).toMatchObject({ allowed: true, reason: "eligible" });
  });

  test("Pro stays available and eligible regardless of owner account age", async () => {
    const db = fixture();
    seed(
      db,
      "UPDATE users SET github_created_at = ? WHERE github_login = 'dana'",
      new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
    );
    const res = await getUsage(db, "ws-acme", "frank");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      sharedBot: "available",
      shared_bot_eligibility: { allowed: true, reason: "eligible" },
      plan: { id: "pro", name: "Pro" },
    });
  });

  test("review_estimates follow live terms and Top-Up spendable Credits; multiplier moves the shared side", async () => {
    const db = fixture();
    const now = new Date();
    seedStagingTerms(db, now);
    await ensureBillingCatalogSnapshot(db, "pro", now.toISOString(), now);
    seed(db, "UPDATE billing_credit_lots SET remaining_micros = 100000000, granted_micros = 100000000 WHERE id = 'lot-acme'");

    const res = await getUsage(db, "ws-acme", "frank");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      review_estimates: {
        byokRateBps: number;
        shared: Record<string, { costMicros: number; reviews: number }>;
        byok: Record<string, { costMicros: number; reviews: number }>;
      };
    };
    expect(body.review_estimates.byokRateBps).toBe(800);
    expect(body.review_estimates.shared.standard).toEqual({ costMicros: 1_000_000, reviews: 100 });
    expect(body.review_estimates.byok.standard).toEqual({ costMicros: 80_000, reviews: 1_250 });

    seed(db, "UPDATE review_bots SET multiplier = 2 WHERE id = 'bot-shared'");
    const res2 = await getUsage(db, "ws-acme", "frank");
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as typeof body;
    expect(body2.review_estimates.shared.standard).toEqual({ costMicros: 2_000_000, reviews: 50 });
    expect(body2.review_estimates.byok.standard).toEqual({ costMicros: 80_000, reviews: 1_250 });
  });
});
