import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { enabledSandboxImages } from "../../src/contracts/sandbox-images";
import { createUser } from "../../src/dashboard/users";
import {
  resolveFreeSharedBotEligibility,
  type FreeSharedBotEligibility,
} from "../../src/dashboard/entitlement";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "free-shared-bot", "eligibility", "session", "32b"].join("-");
const TEST_KEY = Buffer.alloc(32, 5).toString("base64");
const NOW = new Date("2026-12-24T00:00:00.000Z");
const APP_ID = "app-eligibility";
const GITHUB_APP_ID = 9401;

const DAY_MS = 24 * 60 * 60 * 1000;

function daysBefore(days: number): string {
  return new Date(NOW.getTime() - days * DAY_MS).toISOString();
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

function input(overrides: Partial<Parameters<typeof resolveFreeSharedBotEligibility>[0]> = {}) {
  return {
    planId: "free",
    planSharedBotAllowed: true,
    platformAllowed: true,
    minAgeDays: 30,
    ownerGithubCreatedAt: daysBefore(5),
    now: NOW,
    mode: "saas" as const,
    ...overrides,
  };
}

describe("resolveFreeSharedBotEligibility — the pure decision table", () => {
  test("Free: owner too new reports exact age, threshold and remaining days", () => {
    expect(resolveFreeSharedBotEligibility(input())).toEqual({
      allowed: false,
      reason: "account_too_new",
      minGithubAgeDays: 30,
      currentAccountAgeDays: 5,
      remainingDays: 25,
    });
  });

  test("Free: owner younger by one day and exactly at the threshold", () => {
    expect(resolveFreeSharedBotEligibility(input({ ownerGithubCreatedAt: daysBefore(29) }))).toMatchObject({
      allowed: false,
      reason: "account_too_new",
      currentAccountAgeDays: 29,
      remainingDays: 1,
    });
    expect(resolveFreeSharedBotEligibility(input({ ownerGithubCreatedAt: daysBefore(30) }))).toEqual({
      allowed: true,
      reason: "eligible",
      minGithubAgeDays: 30,
      currentAccountAgeDays: 30,
      remainingDays: 0,
    });
  });

  test("Free: 0-day owner is too new; null or malformed age is unverified", () => {
    expect(resolveFreeSharedBotEligibility(input({ ownerGithubCreatedAt: daysBefore(0) }))).toEqual({
      allowed: false,
      reason: "account_too_new",
      minGithubAgeDays: 30,
      currentAccountAgeDays: 0,
      remainingDays: 30,
    });
    for (const malformed of [null, "", "not-a-date", "2020-01-02"]) {
      expect(resolveFreeSharedBotEligibility(input({ ownerGithubCreatedAt: malformed }))).toEqual({
        allowed: false,
        reason: "account_age_unverified",
        minGithubAgeDays: 30,
        currentAccountAgeDays: null,
        remainingDays: null,
      });
    }
  });

  test("threshold 0 disables the age check, even for unverified owners", () => {
    expect(
      resolveFreeSharedBotEligibility(input({ minAgeDays: 0, ownerGithubCreatedAt: daysBefore(5) })),
    ).toEqual({
      allowed: true,
      reason: "eligible",
      minGithubAgeDays: 0,
      currentAccountAgeDays: 5,
      remainingDays: 0,
    });
    expect(
      resolveFreeSharedBotEligibility(input({ minAgeDays: 0, ownerGithubCreatedAt: null })),
    ).toEqual({
      allowed: true,
      reason: "eligible",
      minGithubAgeDays: 0,
      currentAccountAgeDays: null,
      remainingDays: null,
    });
  });

  test("disabled_by_platform precedes the age check; missing plan capability is not_in_plan", () => {
    expect(resolveFreeSharedBotEligibility(input({ platformAllowed: false }))).toEqual({
      allowed: false,
      reason: "disabled_by_platform",
      minGithubAgeDays: 30,
      currentAccountAgeDays: 5,
      remainingDays: 25,
    });
    expect(
      resolveFreeSharedBotEligibility(input({ platformAllowed: false, ownerGithubCreatedAt: null })),
    ).toMatchObject({ allowed: false, reason: "disabled_by_platform", currentAccountAgeDays: null });
    expect(
      resolveFreeSharedBotEligibility(input({ planSharedBotAllowed: false })),
    ).toMatchObject({ allowed: false, reason: "not_in_plan" });
  });

  test("Pro and Unlimited are never age-blocked; self-hosted allows without an age check", () => {
    for (const planId of ["pro", "unlimited"]) {
      expect(
        resolveFreeSharedBotEligibility(input({ planId, ownerGithubCreatedAt: daysBefore(5) })),
      ).toEqual({
        allowed: true,
        reason: "eligible",
        minGithubAgeDays: 30,
        currentAccountAgeDays: null,
        remainingDays: null,
      });
      expect(
        resolveFreeSharedBotEligibility(
          input({ planId, planSharedBotAllowed: false, ownerGithubCreatedAt: daysBefore(5) }),
        ),
      ).toMatchObject({ allowed: false, reason: "not_in_plan" });
    }
    expect(
      resolveFreeSharedBotEligibility(
        input({
          mode: "self-hosted",
          planId: "free",
          platformAllowed: false,
          minAgeDays: 30,
          ownerGithubCreatedAt: daysBefore(5),
        }),
      ),
    ).toEqual({
      allowed: true,
      reason: "not_in_plan",
      minGithubAgeDays: 0,
      currentAccountAgeDays: null,
      remainingDays: null,
    });
  });
});

function envFor(db: TestD1, mode: "saas" | "self-hosted" = "saas"): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: mode,
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as unknown as Env;
}

function seedBot(
  db: TestD1,
  id: string,
  workspaceId: string,
  scope: "owned" | "shared",
): void {
  db.raw
    .prepare(
      `INSERT INTO review_bots
         (id, workspace_id, name, scope, sandbox_image_id, multiplier, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))`,
    )
    .run(
      id,
      workspaceId,
      id,
      scope,
      enabledSandboxImages().find((image) => image.runtime === "omp")!.id,
    );
}

function seedApp(db: TestD1): void {
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, github_name, github_slug, private_key_enc, webhook_secret_enc,
          created_by, scope, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'private-fixture', 'webhook-fixture', 'dana', 'owned', 'active',
               datetime('now'), datetime('now'))`,
    )
    .run(APP_ID, GITHUB_APP_ID, APP_ID, APP_ID, APP_ID);
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, 'default')").run(APP_ID);
  db.raw
    .prepare(
      "INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, 'default', datetime('now'))",
    )
    .run(APP_ID);
}

async function world(
  options: {
    plan?: "free" | "pro" | "unlimited";
    ownerDaysAgo?: number | null;
    mode?: "saas" | "self-hosted";
    threshold?: number;
    platformAllowed?: boolean;
  } = {},
) {
  const db = createMigratedTestD1();
  await createUser(db, { login: "dana", role: "member" });
  db.raw.run(`INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
    SELECT 'default', id, 'owner', '2026-01-01T00:00:00.000Z' FROM users WHERE github_login = 'dana'`);
  if (options.ownerDaysAgo !== undefined && options.ownerDaysAgo !== null) {
    db.raw
      .prepare("UPDATE users SET github_created_at = ? WHERE github_login = 'dana'")
      .run(daysAgo(options.ownerDaysAgo));
  }
  db.raw.run("DELETE FROM workspace_subscriptions WHERE workspace_id = 'default'");
  if (options.plan !== undefined && options.plan !== "free") {
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
         VALUES ('default', ?, 'active', datetime('now'), datetime('now'), '2099-01-01T00:00:00.000Z')`,
      )
      .run(options.plan);
  }
  if (options.threshold !== undefined) {
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.free_shared_bot_min_github_age_days', ?, datetime('now'), 'fixture')`,
      )
      .run(String(options.threshold));
  }
  if (options.platformAllowed === false) {
    db.raw.run(`INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
      VALUES ('platform.free_shared_bot_allowed', '0', datetime('now'), 'fixture')`);
  }
  db.raw.run(
    "INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-provider', 'ws-provider', 'Provider', datetime('now'))",
  );
  seedBot(db, "own-bot", "default", "owned");
  seedBot(db, "shared-bot", "ws-provider", "shared");
  return { db, env: envFor(db, options.mode ?? "saas") };
}

async function request(
  env: Env,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const cookie = await createSessionValue("dana", null, SESSION_SECRET);
  return worker.fetch(
    new Request(`https://worker.local${path}`, {
      method,
      headers: {
        Cookie: `${SESSION_COOKIE}=${cookie}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
  );
}

type EligibilityPayload = {
  shared_bot_allowed: boolean;
  shared_bot_eligibility: FreeSharedBotEligibility;
  bots?: Array<{ id: string; eligible: boolean }>;
};

function eligibilityById(bots: EligibilityPayload["bots"]): Record<string, boolean> {
  return Object.fromEntries((bots ?? []).map((bot) => [bot.id, bot.eligible]));
}

describe("dashboard boundaries return truthful shared_bot_eligibility", () => {
  test("review-bots list: Free 5-day owner sees the shared bot row marked ineligible", async () => {
    const { db, env } = await world({ ownerDaysAgo: 5 });
    const res = await request(env, "GET", "/dashboard/default/api/review-bots");
    expect(res.status).toBe(200);
    const body = (await res.json()) as EligibilityPayload;
    expect(body.shared_bot_allowed).toBe(false);
    expect(body.shared_bot_eligibility).toEqual({
      allowed: false,
      reason: "account_too_new",
      minGithubAgeDays: 30,
      currentAccountAgeDays: 5,
      remainingDays: 25,
    });
    expect(eligibilityById(body.bots)).toEqual({ "own-bot": true, "shared-bot": false });
    db.raw.close();
  });

  test("review-bots list: Free 30-day owner receives shared bots", async () => {
    const { db, env } = await world({ ownerDaysAgo: 65 });
    const res = await request(env, "GET", "/dashboard/default/api/review-bots");
    expect(res.status).toBe(200);
    const body = (await res.json()) as EligibilityPayload;
    expect(body.shared_bot_allowed).toBe(true);
    expect(body.shared_bot_eligibility).toMatchObject({
      allowed: true,
      reason: "eligible",
      minGithubAgeDays: 30,
    });
    expect(eligibilityById(body.bots)).toEqual({ "own-bot": true, "shared-bot": true });
    db.raw.close();
  });

  test("review-bots list: unverified owner, platform switch, Pro and self-hosted", async () => {
    {
      const { db, env } = await world();
      const body = (await (
        await request(env, "GET", "/dashboard/default/api/review-bots")
      ).json()) as EligibilityPayload;
      expect(body.shared_bot_allowed).toBe(false);
      expect(body.shared_bot_eligibility).toMatchObject({
        allowed: false,
        reason: "account_age_unverified",
        currentAccountAgeDays: null,
        remainingDays: null,
      });
      db.raw.close();
    }
    {
      const { db, env } = await world({ ownerDaysAgo: 65, platformAllowed: false });
      const body = (await (
        await request(env, "GET", "/dashboard/default/api/review-bots")
      ).json()) as EligibilityPayload;
      expect(body.shared_bot_allowed).toBe(false);
      expect(body.shared_bot_eligibility).toMatchObject({
        allowed: false,
        reason: "disabled_by_platform",
      });
      expect(eligibilityById(body.bots)).toEqual({ "own-bot": true, "shared-bot": false });
      db.raw.close();
    }
    {
      const { db, env } = await world({ plan: "pro", ownerDaysAgo: 5 });
      const body = (await (
        await request(env, "GET", "/dashboard/default/api/review-bots")
      ).json()) as EligibilityPayload;
      expect(body.shared_bot_allowed).toBe(true);
      expect(body.shared_bot_eligibility).toMatchObject({
        allowed: true,
        reason: "eligible",
        currentAccountAgeDays: null,
      });
      db.raw.close();
    }
    {
      const { db, env } = await world({ mode: "self-hosted", ownerDaysAgo: 5 });
      const body = (await (
        await request(env, "GET", "/dashboard/default/api/review-bots")
      ).json()) as EligibilityPayload;
      expect(body.shared_bot_allowed).toBe(true);
      expect(body.shared_bot_eligibility).toMatchObject({
        allowed: true,
        reason: "not_in_plan",
        minGithubAgeDays: 0,
        currentAccountAgeDays: null,
        remainingDays: null,
      });
      db.raw.close();
    }
  });

  test("installation-setup carries eligibility and marks gated shared bots ineligible", async () => {
    const blocked = await world({ ownerDaysAgo: 5 });
    seedApp(blocked.db);
    const blockedRes = await request(
      blocked.env,
      "GET",
      `/dashboard/default/api/apps/${GITHUB_APP_ID}/installation-setup`,
    );
    expect(blockedRes.status).toBe(200);
    const blockedBody = (await blockedRes.json()) as EligibilityPayload;
    expect(blockedBody.shared_bot_allowed).toBe(false);
    expect(blockedBody.shared_bot_eligibility).toMatchObject({
      allowed: false,
      reason: "account_too_new",
      remainingDays: 25,
    });
    expect(eligibilityById(blockedBody.bots)).toEqual({ "own-bot": true, "shared-bot": false });
    blocked.db.raw.close();

    const allowed = await world({ ownerDaysAgo: 65 });
    seedApp(allowed.db);
    const allowedRes = await request(
      allowed.env,
      "GET",
      `/dashboard/default/api/apps/${GITHUB_APP_ID}/installation-setup`,
    );
    expect(allowedRes.status).toBe(200);
    const allowedBody = (await allowedRes.json()) as EligibilityPayload;
    expect(allowedBody.shared_bot_allowed).toBe(true);
    expect(allowedBody.shared_bot_eligibility).toMatchObject({ allowed: true, reason: "eligible" });
    expect(eligibilityById(allowedBody.bots)).toEqual({ "own-bot": true, "shared-bot": true });
    allowed.db.raw.close();
  });

  test("bot detail: own bots never blocked; ineligible shared bots stay unknown", async () => {
    const { db, env } = await world({ ownerDaysAgo: 5 });
    const own = await request(env, "GET", "/dashboard/default/api/review-bots/own-bot/bot");
    expect(own.status).toBe(200);
    const ownBody = (await own.json()) as EligibilityPayload;
    expect(ownBody.shared_bot_allowed).toBe(false);
    expect(ownBody.shared_bot_eligibility).toMatchObject({
      allowed: false,
      reason: "account_too_new",
    });

    const shared = await request(env, "GET", "/dashboard/default/api/review-bots/shared-bot/bot");
    expect(shared.status).toBe(404);
    expect(await shared.json()).toEqual({ error: "unknown app" });

    const allowedWorld = await world({ ownerDaysAgo: 65 });
    const allowed = await request(
      allowedWorld.env,
      "GET",
      "/dashboard/default/api/review-bots/shared-bot/bot",
    );
    expect(allowed.status).toBe(200);
    const allowedBody = (await allowed.json()) as EligibilityPayload;
    expect(allowedBody.shared_bot_allowed).toBe(true);
    expect(allowedBody.shared_bot_eligibility).toMatchObject({ allowed: true, reason: "eligible" });
    db.raw.close();
    allowedWorld.db.raw.close();
  });

  test("chain save: Free too-new owner refuses new shared mounts but accepts own bots", async () => {
    const { db, env } = await world({ ownerDaysAgo: 5 });
    seedApp(db);
    const path = `/dashboard/default/api/apps/${GITHUB_APP_ID}/chain`;

    const refused = await request(env, "PATCH", path, { botIds: ["shared-bot"] });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: "shared_bot_not_in_plan",
      key: "apps.installation.sharedBotNotInPlan",
    });

    const own = await request(env, "PATCH", path, { botIds: ["own-bot"] });
    expect(own.status).toBe(200);
    const ownBody = (await own.json()) as {
      saved: boolean;
      shared_bot_allowed: boolean;
      shared_bot_eligibility: FreeSharedBotEligibility;
    };
    expect(ownBody.saved).toBe(true);
    expect(ownBody.shared_bot_allowed).toBe(false);
    expect(ownBody.shared_bot_eligibility).toMatchObject({
      allowed: false,
      reason: "account_too_new",
    });
    db.raw.close();
  });

  test("chain save: eligible Free, Pro and self-hosted admit shared bots", async () => {
    for (const options of [
      { ownerDaysAgo: 65 },
      { plan: "pro" as const, ownerDaysAgo: 5 },
      { mode: "self-hosted" as const, ownerDaysAgo: 5 },
    ]) {
      const { db, env } = await world(options);
      seedApp(db);
      const res = await request(env, "PATCH", `/dashboard/default/api/apps/${GITHUB_APP_ID}/chain`, {
        botIds: ["shared-bot"],
      });
      expect(res.status, JSON.stringify(options)).toBe(200);
      const body = (await res.json()) as { shared_bot_allowed: boolean };
      expect(body.shared_bot_allowed).toBe(true);
      db.raw.close();
    }
  });

  test("threshold 0 lets a too-new Free owner mount the shared bot", async () => {
    const { db, env } = await world({ ownerDaysAgo: 5, threshold: 0 });
    seedApp(db);
    const res = await request(env, "PATCH", `/dashboard/default/api/apps/${GITHUB_APP_ID}/chain`, {
      botIds: ["shared-bot"],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      shared_bot_allowed: boolean;
      shared_bot_eligibility: FreeSharedBotEligibility;
    };
    expect(body.shared_bot_allowed).toBe(true);
    expect(body.shared_bot_eligibility).toMatchObject({
      allowed: true,
      reason: "eligible",
      minGithubAgeDays: 0,
    });
    db.raw.close();
  });
});
