import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createReviewBotsStore, type ReplaceInstallChainOutcome } from "../../src/dashboard/apps-store";
import { enabledSandboxImages } from "../../src/contracts/sandbox-images";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import { parseAppInstallationSetup, parseUsableBots } from "../../src/spa/pages/data";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";

const SESSION_SECRET = ["test", "shared", "bot", "visibility", "session", "32b"].join("-");
const TEST_KEY = Buffer.alloc(32, 7).toString("base64");
const OWN_APP = "app-owned";
const OWN_APP_GH = 9601;
const PLATFORM_APP = "platform-app";
const PLATFORM_APP_GH = 9602;
const databases: TestD1[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.raw.close(); });

async function world(mode: "saas" | "self-hosted" = "saas") {
  const db = createMigratedTestD1();
  databases.push(db);
  await createUser(db, { login: "manager", role: "member" });
  db.raw.run(`INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
    SELECT 'default', id, 'owner', datetime('now') FROM users WHERE github_login = 'manager';
    INSERT INTO workspaces (id, slug, name, created_at) VALUES ('official', 'official', 'Official', datetime('now'));
    INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-provider', 'ws-provider', 'Provider', datetime('now'));
    DELETE FROM workspace_subscriptions WHERE workspace_id = 'default';`);
  db.raw.run(`INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
    VALUES ('platform.free_shared_bot_allowed', '0', datetime('now'), 'fixture')`);
  const env = {
    DB: db,
    DEPLOYMENT_MODE: mode,
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    GITHUB_OAUTH_CLIENT_ID: "fixture-client",
    GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
  } as unknown as Env;
  return { db, env };
}

async function request(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  const cookie = await createSessionValue("manager", null, SESSION_SECRET);
  return worker.fetch(
    new Request(`https://worker.local${path}`, {
      ...init,
      headers: {
        Cookie: `${SESSION_COOKIE}=${cookie}`,
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
        ...init.headers,
      },
    }),
    env,
  );
}

const get = (env: Env, path: string): Promise<Response> => request(env, path, { method: "GET" });
const patchChain = (env: Env, githubAppId: number, body: unknown): Promise<Response> =>
  request(env, `/dashboard/default/api/apps/${githubAppId}/chain`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
const botsPath = "/dashboard/default/api/review-bots";
const setupPath = (githubAppId: number) => `/dashboard/default/api/apps/${githubAppId}/installation-setup`;
const botDetailPath = (botId: string) => `/dashboard/default/api/review-bots/${botId}/bot`;

function setPlan(db: TestD1, plan: "pro" | "unlimited"): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
       VALUES ('default', ?, 'active', datetime('now'), datetime('now'), '2099-01-01T00:00:00.000Z')
       ON CONFLICT(workspace_id) DO UPDATE SET plan_id = excluded.plan_id, status = 'active',
         updated_at = excluded.updated_at, current_period_end = excluded.current_period_end`,
    )
    .run(plan);
}

function downgrade(db: TestD1): void {
  db.raw.prepare("DELETE FROM workspace_subscriptions WHERE workspace_id = 'default'").run();
}

function seedBot(
  db: TestD1,
  id: string,
  workspaceId: string,
  scope: "owned" | "shared",
  ready = true,
): void {
  db.raw
    .prepare(
      `INSERT INTO review_bots
         (id, workspace_id, name, scope, sandbox_image_id, multiplier, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))`,
    )
    .run(id, workspaceId, id, scope, enabledSandboxImages().find((image) => image.runtime === "omp")!.id);
  if (!ready) return;
  db.raw
    .prepare(
      `INSERT INTO bot_model_chains (bot_id, name, chain, is_default, created_at, updated_at)
       VALUES (?, 'default', 'openai/example', 1, datetime('now'), datetime('now'))`,
    )
    .run(id);
  db.raw
    .prepare(
      `INSERT INTO bot_provider_keys (bot_id, provider, key_id, key_enc, created_at)
       VALUES (?, 'openai', 'fixture', 'nondecryptable-fixture-key', datetime('now'))`,
    )
    .run(id);
}

function seedApp(
  db: TestD1,
  id: string,
  githubAppId: number,
  ownerWorkspaceId: string,
  shared = false,
): void {
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, github_name, github_slug, private_key_enc, webhook_secret_enc,
          created_by, scope, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'private-fixture', 'webhook-fixture', 'manager', ?, 'active',
               datetime('now'), datetime('now'))`,
    )
    .run(id, githubAppId, id, id, id, shared ? "shared" : "owned");
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(id, ownerWorkspaceId);
  if (ownerWorkspaceId === "default") {
    db.raw
      .prepare("INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, datetime('now'))")
      .run(id, ownerWorkspaceId);
  }
}

function seedPlatform(db: TestD1, id: string, githubAppId: number): void {
  seedApp(db, id, githubAppId, "official", true);
  db.raw.prepare("UPDATE workspaces SET default_app_id = ? WHERE id = 'official'").run(id);
  db.raw.run(
    `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
     VALUES ('platform.official_workspace_id', 'official', datetime('now'), 'fixture')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
}

function seedConnection(db: TestD1, appId: string, installationId: number): void {
  db.raw
    .prepare(
      `INSERT INTO github_app_installations
         (id, app_id, installation_id, account_login, seen_at, bound_workspace_id)
       VALUES (?, ?, ?, 'acme', datetime('now'), 'default')`,
    )
    .run(`${appId}-${installationId}`, appId, installationId);
}

function seedWorkspaceInstallation(db: TestD1, appId: string, installationId: number): void {
  db.raw
    .prepare(
      `INSERT INTO github_app_installations
         (id, app_id, installation_id, account_login, seen_at)
       VALUES (?, ?, ?, 'acme', datetime('now'))`,
    )
    .run(`${appId}-${installationId}`, appId, installationId);
  db.raw
    .prepare(
      `INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
       VALUES (?, ?, 'default', datetime('now'))`,
    )
    .run(appId, installationId);
}

function botIds(db: TestD1, appId: string): string[] {
  return (
    db.raw
      .query("SELECT bot_id FROM app_install_bots WHERE github_app_id = ? AND workspace_id = 'default' ORDER BY position")
      .all(appId) as Array<{ bot_id: string }>
  ).map((row) => row.bot_id);
}

describe("visible-bot list and payload", () => {
  test.each([
    ["free", undefined, false, ["own-bot", "shared-bot"]],
    ["pro", "pro", true, ["own-bot", "shared-bot"]],
    ["unlimited", "unlimited", true, ["own-bot", "shared-bot"]],
  ] as const)("%s applies shared_bot_allowed to the payload and bots", async (_name, plan, allowed, ids) => {
    const { db, env } = await world();
    seedBot(db, "own-bot", "default", "owned");
    seedBot(db, "shared-bot", "ws-provider", "shared");
    if (plan !== undefined) setPlan(db, plan);

    const res = await get(env, botsPath);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      shared_bot_allowed: boolean;
      bots: Array<{ id: string; eligible: boolean }>;
    };
    expect(body.shared_bot_allowed).toBe(allowed);
    expect(body.bots.map((bot) => bot.id)).toEqual([...ids]);
    expect(body.bots.find((bot) => bot.id === "own-bot")?.eligible).toBe(true);
    expect(body.bots.find((bot) => bot.id === "shared-bot")?.eligible).toBe(allowed);
    const parsed = parseUsableBots(body);
    expect(parsed?.shared_bot_allowed).toBe(allowed);
    expect(parsed?.bots.map((bot) => bot.id)).toEqual([...ids]);
  });

  test("self-hosted resolves shared bots without a subscription", async () => {
    const { db, env } = await world("self-hosted");
    seedBot(db, "own-bot", "default", "owned");
    seedBot(db, "shared-bot", "ws-provider", "shared");

    const res = await get(env, botsPath);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      shared_bot_allowed: boolean;
      bots: Array<{ id: string; eligible: boolean }>;
    };
    expect(body.shared_bot_allowed).toBe(true);
    expect(body.bots.map((bot) => bot.id)).toEqual(["own-bot", "shared-bot"]);
    expect(body.bots.every((bot) => bot.eligible)).toBe(true);
  });
});

describe("installation setup bot choices", () => {
  test.each([
    ["free", "saas", undefined, false, ["own-bot", "shared-bot"]],
    ["pro", "saas", "pro", true, ["own-bot", "shared-bot"]],
    ["self-hosted", "self-hosted", undefined, true, ["own-bot", "shared-bot"]],
  ] as const)(
    "%s exposes shared_bot_allowed and marks shared bot eligibility",
    async (_name, mode, plan, allowed, ids) => {
      const { db, env } = await world(mode);
      seedApp(db, OWN_APP, OWN_APP_GH, "default");
      seedBot(db, "own-bot", "default", "owned");
      seedBot(db, "shared-bot", "ws-provider", "shared");
      if (plan !== undefined) setPlan(db, plan);

      const res = await get(env, setupPath(OWN_APP_GH));
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        shared_bot_allowed: boolean;
        bots: Array<{ id: string; owned: boolean; eligible: boolean }>;
      };
      expect(body.shared_bot_allowed).toBe(allowed);
      expect(body.bots.map((bot) => bot.id)).toEqual([...ids]);
      expect(body.bots.find((bot) => bot.id === "own-bot")).toMatchObject({ owned: true, eligible: true });
      expect(body.bots.find((bot) => bot.id === "shared-bot")).toMatchObject({ owned: false, eligible: allowed });
      expect(parseAppInstallationSetup(body)?.shared_bot_allowed).toBe(allowed);
    },
  );

  test("a downgraded workspace parses retained shared bots and keeps or removes them", async () => {
    const { db, env } = await world();
    seedApp(db, OWN_APP, OWN_APP_GH, "default");
    seedBot(db, "own-bot", "default", "owned");
    seedBot(db, "shared-bot", "ws-provider", "shared");
    seedConnection(db, OWN_APP, 501);
    setPlan(db, "pro");
    expect((await patchChain(env, OWN_APP_GH, { botIds: ["own-bot", "shared-bot"] })).status).toBe(200);
    downgrade(db);

    const res = await get(env, setupPath(OWN_APP_GH));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      bots: Array<{ id: string; eligible: boolean }>;
      retained_bots: Array<{ id: string; owned: boolean; can_manage: boolean; readiness: { ready: boolean } }>;
      selected_bot_ids: string[];
      app: { installation: { ready_bot_count: number } };
    };
    expect(body.bots.map((bot) => bot.id)).toEqual(["own-bot", "shared-bot"]);
    expect(body.bots.find((bot) => bot.id === "own-bot")?.eligible).toBe(true);
    expect(body.bots.find((bot) => bot.id === "shared-bot")?.eligible).toBe(false);
    expect(body.retained_bots).toEqual([]);
    expect(body.selected_bot_ids).toEqual(["own-bot", "shared-bot"]);
    expect(body.app.installation.ready_bot_count).toBe(2);
    const parsed = parseAppInstallationSetup(body);
    expect(parsed).not.toBeNull();
    expect(parsed?.shared_bot_allowed).toBe(false);
    expect(parsed?.bots.map((bot) => bot.id)).toEqual(["own-bot", "shared-bot"]);
    expect(parsed?.retained_bots).toEqual([]);

    const kept = await patchChain(env, OWN_APP_GH, {
      botIds: ["own-bot", "shared-bot"],
      confirmInstallation: true,
    });
    expect(kept.status).toBe(200);
    expect(botIds(db, OWN_APP)).toEqual(["own-bot", "shared-bot"]);

    const removed = await patchChain(env, OWN_APP_GH, {
      botIds: ["own-bot"],
      confirmInstallation: true,
    });
    expect(removed.status).toBe(200);
    expect(botIds(db, OWN_APP)).toEqual(["own-bot"]);
  });
});

describe("bot detail entitlement", () => {
  test.each([
    ["free", "saas", undefined, false],
    ["pro", "saas", "pro", true],
    ["unlimited", "saas", "unlimited", true],
    ["self-hosted", "self-hosted", undefined, true],
  ] as const)("%s serves owned bots and gates non-owned shared bots", async (_name, mode, plan, sharedAllowed) => {
    const { db, env } = await world(mode);
    seedBot(db, "own-bot", "default", "owned", false);
    seedBot(db, "shared-bot", "ws-provider", "shared", false);
    if (plan !== undefined) setPlan(db, plan);

    const owned = await get(env, botDetailPath("own-bot"));
    expect(owned.status).toBe(200);

    const shared = await get(env, botDetailPath("shared-bot"));
    if (sharedAllowed) {
      expect(shared.status).toBe(200);
    } else {
      expect(shared.status).toBe(404);
      expect(await shared.json()).toEqual({ error: "unknown app" });
    }
  });
});

describe("chain write entitlement", () => {
  test("Free refuses a new non-owned shared mount with the keyed 400 and still allows owned bots", async () => {
    const { db, env } = await world();
    seedApp(db, OWN_APP, OWN_APP_GH, "default");
    seedBot(db, "own-bot", "default", "owned");
    seedBot(db, "shared-bot", "ws-provider", "shared");

    const refused = await patchChain(env, OWN_APP_GH, { botIds: ["own-bot", "shared-bot"] });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: "shared_bot_not_in_plan",
      key: "apps.installation.sharedBotNotInPlan",
    });
    expect(botIds(db, OWN_APP)).toEqual([]);

    const owned = await patchChain(env, OWN_APP_GH, { botIds: ["own-bot"] });
    expect(owned.status).toBe(200);
    expect(botIds(db, OWN_APP)).toEqual(["own-bot"]);
  });

  test("a downgraded workspace keeps and removes an already-mounted shared bot", async () => {
    const { db, env } = await world();
    seedApp(db, OWN_APP, OWN_APP_GH, "default");
    seedBot(db, "own-bot", "default", "owned");
    seedBot(db, "shared-bot", "ws-provider", "shared");
    setPlan(db, "pro");

    const mounted = await patchChain(env, OWN_APP_GH, { botIds: ["own-bot", "shared-bot"] });
    expect(mounted.status).toBe(200);
    expect(botIds(db, OWN_APP)).toEqual(["own-bot", "shared-bot"]);

    downgrade(db);
    const kept = await patchChain(env, OWN_APP_GH, { botIds: ["own-bot", "shared-bot"] });
    expect(kept.status).toBe(200);
    expect(botIds(db, OWN_APP)).toEqual(["own-bot", "shared-bot"]);

    const removed = await patchChain(env, OWN_APP_GH, { botIds: ["own-bot"] });
    expect(removed.status).toBe(200);
    expect(botIds(db, OWN_APP)).toEqual(["own-bot"]);
  });

  test("a downgraded workspace can confirm and then remove an already-mounted shared bot", async () => {
    const { db, env } = await world();
    seedApp(db, OWN_APP, OWN_APP_GH, "default");
    seedBot(db, "own-bot", "default", "owned");
    seedBot(db, "shared-bot", "ws-provider", "shared");
    seedConnection(db, OWN_APP, 501);
    setPlan(db, "pro");

    expect((await patchChain(env, OWN_APP_GH, { botIds: ["own-bot", "shared-bot"] })).status).toBe(200);
    downgrade(db);

    const confirmed = await patchChain(env, OWN_APP_GH, {
      botIds: ["own-bot", "shared-bot"],
      confirmInstallation: true,
    });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({ saved: true, refresh_needed: false });
    expect(botIds(db, OWN_APP)).toEqual(["own-bot", "shared-bot"]);
    expect(
      db.raw
        .query("SELECT bot_selection_confirmed_at AS stamp FROM app_installations WHERE github_app_id = ? AND workspace_id = 'default'")
        .get(OWN_APP),
    ).toEqual({ stamp: expect.any(String) });

    const removed = await patchChain(env, OWN_APP_GH, {
      botIds: ["own-bot"],
      confirmInstallation: true,
    });
    expect(removed.status).toBe(200);
    expect(botIds(db, OWN_APP)).toEqual(["own-bot"]);
  });

  test("the store refuses new shared mounts and its in-batch guard closes a concurrent unmount", async () => {
    const { db } = await world();
    seedApp(db, OWN_APP, OWN_APP_GH, "default");
    seedBot(db, "shared-bot", "ws-provider", "shared");
    seedBot(db, "other-shared", "ws-provider", "shared");
    const store = createReviewBotsStore(db);

    expect(
      await store.replaceInstallChain({
        appId: OWN_APP,
        workspaceId: "default",
        botIds: ["shared-bot"],
        sharedBotEligibility: { allowed: false },
      }),
    ).toBe("shared_bot_not_in_plan");

    expect(
      await store.replaceInstallChain({
        appId: OWN_APP,
        workspaceId: "default",
        botIds: ["shared-bot"],
        sharedBotEligibility: { allowed: true },
      }),
    ).toBe("ok");
    expect(botIds(db, OWN_APP)).toEqual(["shared-bot"]);

    const racing = {
      ...db,
      async batch(statements: Parameters<TestD1["batch"]>[0]) {
        db.raw
          .prepare("DELETE FROM app_install_bots WHERE github_app_id = ? AND workspace_id = 'default'")
          .run(OWN_APP);
        return db.batch(statements);
      },
    } as TestD1;
    const outcome = await createReviewBotsStore(racing).replaceInstallChain({
      appId: OWN_APP,
      workspaceId: "default",
      botIds: ["shared-bot"],
      sharedBotEligibility: { allowed: false },
    });
    expect(outcome as ReplaceInstallChainOutcome).toBe("bot_unavailable");
    expect(botIds(db, OWN_APP)).toEqual([]);
  });

  test("a shared platform GitHub App stays visible and installable on Free", async () => {
    const { db, env } = await world();
    seedBot(db, "own-bot", "default", "owned");
    seedBot(db, "shared-bot", "ws-provider", "shared");
    seedPlatform(db, PLATFORM_APP, PLATFORM_APP_GH);
    seedWorkspaceInstallation(db, PLATFORM_APP, 601);

    const listRes = await get(env, "/dashboard/default/api/apps");
    expect(listRes.status).toBe(200);
    const catalog = (await listRes.json()) as {
      default_app: { bot_id: string | null };
      available_apps: Array<{ id: string; is_platform: boolean }>;
    };
    expect(catalog.default_app.bot_id).toBe(PLATFORM_APP);
    expect(catalog.available_apps.find((app) => app.id === PLATFORM_APP)).toMatchObject({
      id: PLATFORM_APP,
      is_platform: true,
    });

    const setupRes = await get(env, setupPath(PLATFORM_APP_GH));
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as {
      app: { id: string; is_platform: boolean };
      shared_bot_allowed: boolean;
      bots: Array<{ id: string; eligible: boolean }>;
    };
    expect(setup.app).toMatchObject({ id: PLATFORM_APP, is_platform: true });
    expect(setup.shared_bot_allowed).toBe(false);
    expect(setup.bots.map((bot) => bot.id)).toEqual(["own-bot", "shared-bot"]);
    expect(setup.bots.find((bot) => bot.id === "shared-bot")?.eligible).toBe(false);

    const installed = await patchChain(env, PLATFORM_APP_GH, { botIds: ["own-bot"] });
    expect(installed.status).toBe(200);
    expect(botIds(db, PLATFORM_APP)).toEqual(["own-bot"]);
  });
});
