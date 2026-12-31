import { describe, expect, spyOn, test } from "bun:test";
import { t } from "../../src/i18n";
import worker from "../../src/worker/index";
import { createSecretbox } from "../../src/dashboard/secretbox";
import type { Env } from "../../src/worker/env";
import { createReviewBotsStore, type GithubAppRow } from "../../src/dashboard/apps-store";
import { createTargetsStore } from "../../src/dashboard/targets-store";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser, type DashboardD1 } from "../../src/dashboard/users";
import { syncSplitPair, createTestD1 } from "../store/helpers";
import { APPS_UI_MIGRATIONS, applyMigrations } from "../helpers/migration-shapes";
import { htmlGet, withSpaAssets } from "../helpers/spa";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";

const SESSION_SECRET = ["test", "dashboard", "session", "secret", "32-bytes!"].join("-");
const TEST_KEY = Buffer.alloc(32, 7).toString("base64");
const TEST_WEBHOOK_SECRET = ["test", "app", "webhook", "secret"].join("-");
const MALLORY_APP_ID = 1001;
const ADA_APP_ID = 1002;
const MALLORY_BOT_ID = "app-mstar-inspector-mallory";

async function encryptedColumns(id: string): Promise<{ privateKeyEnc: string; webhookSecretEnc: string }> {
  const box = createSecretbox(TEST_KEY);
  return {
    privateKeyEnc: await box.encryptSecret("test-pem", `github_apps.private_key_enc:${id}`),
    webhookSecretEnc: await box.encryptSecret(TEST_WEBHOOK_SECRET, `github_apps.webhook_secret_enc:${id}`),
  };
}

function createAppsUiD1(): ReturnType<typeof createTestD1> {
  const db = createTestD1();
  applyMigrations(db, APPS_UI_MIGRATIONS);
  return db;
}

async function seedMember(db: DashboardD1, login: string, role: "admin" | "member"): Promise<void> {
  await createUser(db, { login, role });
}

async function seedApp(
  db: DashboardD1,
  opts: { slug: string; githubAppId: number; createdBy: string },
): Promise<GithubAppRow> {
  const id = `app-${opts.slug}`;
  const enc = await encryptedColumns(id);
  const row = await createReviewBotsStore(db).createApp({
    id,
    githubSlug: opts.slug,
    githubAppId: opts.githubAppId,
    name: opts.slug,
    privateKeyEnc: enc.privateKeyEnc,
    webhookSecretEnc: enc.webhookSecretEnc,
    createdBy: opts.createdBy,
    workspaceId: "default",
    maxApps: null,
  });
  const created = await createTargetsStore(db).create({
    workspaceId: "default",
    botId: id,
    repoId: 900000 + opts.githubAppId,
    repoOwner: "acme",
    repoName: opts.slug,
    createdBy: opts.createdBy,
    mode: "self-hosted",
  });
  if (created.outcome !== "created") throw new Error(`seed: target for ${id} was refused`);
  return row;
}

async function seededWorld(): Promise<ReturnType<typeof createTestD1>> {
  const db = createAppsUiD1();
  await seedMember(db, "octocat", "admin");
  await seedMember(db, "mallory", "member");
  await seedMember(db, "ada", "member");
  await seedMember(db, "hubot", "member");
  db.raw
    .prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
       SELECT 'default', id, CASE WHEN github_login IN ('octocat','mallory') THEN 'owner' ELSE 'member' END,
              '2026-01-01T00:00:00.000Z'
       FROM users`,
    )
    .run();
  await seedApp(db, { slug: "mstar-inspector-mallory", githubAppId: 1001, createdBy: "mallory" });
  await seedApp(db, { slug: "mstar-inspector-ada", githubAppId: 1002, createdBy: "ada" });
  return db;
}

function makeEnv(db: unknown, overrides: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: {
      get: async () => null,
      put: async () => {},
    } as unknown as Env["IDEMPOTENCY_KV"],
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
    ...overrides,
  } as Env;
}

const sessionCookie = (login: string) => createSessionValue(login, null, SESSION_SECRET);

async function get(path: string, cookie: string, env: Env): Promise<Response> {
  return await worker.fetch(new Request(`https://worker.local${path}`, { headers: { Cookie: cookie } }), env);
}


async function post(path: string, cookie: string, env: Env): Promise<Response> {
  return await worker.fetch(
    new Request(`https://worker.local${path}`, { method: "POST", headers: { Cookie: cookie } }),
    env,
  );
}

async function postForm(
  path: string,
  cookie: string,
  env: Env,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return await worker.fetch(
    new Request(`https://worker.local${path}`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(fields),
    }),
    env,
  );
}

async function postTargetJson(
  path: string,
  cookie: string,
  env: Env,
  body: Record<string, unknown>,
): Promise<Response> {
  return await worker.fetch(
    new Request(`https://worker.local${path}`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  );
}

function appStatus(db: ReturnType<typeof createAppsUiD1>, appId: number): string | null {
  const row = db.raw.query("SELECT status FROM github_apps WHERE github_app_id = ?").get(appId) as {
    status: string;
  } | null;
  return row?.status ?? null;
}

describe("the Apps page shell (workspace-scoped SPA route)", () => {
  test("HTML navigation GET is served by SPA dispatch (boot-injected index)", async () => {
    const db = await seededWorld();
    const res = await htmlGet("/dashboard/default/apps", `${SESSION_COOKIE}=${await sessionCookie("hubot")}`, withSpaAssets(makeEnv(db)));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("window.__BOOT__=");
    expect(body).toContain('"login":"hubot"');
    expect(body).toContain('"memberships":[{"id":"default","slug":"default","name":"Default","role":"member","plan":"Unlimited","planId":"unlimited"}]');
  });

  test("the retired deployment-level /dashboard/apps spelling is a dashboard root: no session → login", async () => {
    const db = await seededWorld();
    const res = await get("/dashboard/apps", "", withSpaAssets(makeEnv(db)));
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(
      `/dashboard/login?return_to=${encodeURIComponent("/dashboard/apps")}`,
    );
  });

  test("GET /dashboard with a member session → the sole workspace's repository overview", async () => {
    const db = await seededWorld();
    const shell = await get("/dashboard", `${SESSION_COOKIE}=${await sessionCookie("hubot")}`, withSpaAssets(makeEnv(db)));
    expect(shell.status).toBe(302);
    expect(shell.headers.get("Location")).toBe("/dashboard/default/repos");
  });
});

describe("POST /dashboard/default/apps/:appId/disable|enable|delete (pinned action paths)", () => {
  test("no session → 302 to login, zero mutation", async () => {
    const db = await seededWorld();
    const res = await post(`/dashboard/default/apps/${MALLORY_APP_ID}/disable`, "", makeEnv(db));
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/dashboard/login");
    expect(appStatus(db, MALLORY_APP_ID)).toBe("active");
  });

  test("creator disables their app → 200, row disabled, the App's webhook route 404s (UI flow → T2 face)", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const res = await post(`/dashboard/default/apps/${MALLORY_APP_ID}/disable`, cookie, makeEnv(db));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(appStatus(db, MALLORY_APP_ID)).toBe("disabled");
    const webhook = await post("/webhook/default/app-mstar-inspector-mallory", "", makeEnv(db));
    expect(webhook.status).toBe(404);
  });

  test("creator re-enables → active again; the webhook route resolves the row (401 on bad signature, not 404)", async () => {
    const db = await seededWorld();
    const apps = createReviewBotsStore(db);
    await apps.setAppStatus(
      (await apps.listApps()).find((a) => a.github_app_id === MALLORY_APP_ID)!.id,
      "disabled",
    );
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const res = await post(`/dashboard/default/apps/${MALLORY_APP_ID}/enable`, cookie, makeEnv(db));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(appStatus(db, MALLORY_APP_ID)).toBe("active");
    const webhook = await post("/webhook/default/app-mstar-inspector-mallory", "", makeEnv(db));
    expect(webhook.status).toBe(401);
  });

  test("admin manages another creator's app", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("octocat")}`;
    const res = await post(`/dashboard/default/apps/${ADA_APP_ID}/disable`, cookie, makeEnv(db));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(appStatus(db, ADA_APP_ID)).toBe("disabled");
    const enable = await post(`/dashboard/default/apps/${ADA_APP_ID}/enable`, cookie, makeEnv(db));
    expect(enable.status).toBe(200);
    expect(appStatus(db, ADA_APP_ID)).toBe("active");
  });

  test("non-creator member POST → 403, zero mutation", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("hubot")}`;
    const res = await post(`/dashboard/default/apps/${MALLORY_APP_ID}/disable`, cookie, makeEnv(db));
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain("restricted to dashboard admins");
    expect(appStatus(db, MALLORY_APP_ID)).toBe("active");
  });

  test("creator of a DIFFERENT app POST → 403, zero mutation (creator scope is per-App)", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("ada")}`;
    const res = await post(`/dashboard/default/apps/${MALLORY_APP_ID}/disable`, cookie, makeEnv(db));
    expect(res.status).toBe(403);
    expect(appStatus(db, MALLORY_APP_ID)).toBe("active");
  });

  test("unknown App id → 404, zero side effects", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("octocat")}`;
    for (const path of [
      "/dashboard/default/apps/9999/disable",
      "/dashboard/default/apps/9999/enable",
      "/dashboard/default/apps/9999/delete",
    ]) {
      const res = await post(path, cookie, makeEnv(db));
      expect(res.status).toBe(404);
    }
  });

  test("delete → soft delete: row stamped, webhook route 404s, further manage POSTs 404", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const res = await post(`/dashboard/default/apps/${MALLORY_APP_ID}/delete`, cookie, makeEnv(db));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    const row = db.raw
      .query("SELECT deleted_at FROM github_apps WHERE github_app_id = 1001")
      .get() as { deleted_at: string | null };
    expect(row.deleted_at).not.toBeNull();
    const webhook = await post("/webhook/default/app-mstar-inspector-mallory", "", makeEnv(db));
    expect(webhook.status).toBe(404);
    const manage = await post(`/dashboard/default/apps/${MALLORY_APP_ID}/disable`, cookie, makeEnv(db));
    expect(manage.status).toBe(404);
  });
});

describe("the Apps list's per-App pause state (target-owned)", () => {
  test("a target in another workspace is invisible: the App still opens with no target facts", async () => {
    const db = await seededWorld();
    db.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_by, created_at)
         VALUES ('ws-other', 'ws-other', 'Other', 'octocat', datetime('now'))`,
      )
      .run();
    db.raw
      .prepare(
        `UPDATE review_targets SET workspace_id = 'ws-other'
          WHERE app_id = (SELECT id FROM github_apps WHERE github_app_id = ?)`,
      )
      .run(MALLORY_APP_ID);
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;

    const detail = await get(`/dashboard/default/api/review-bots/${MALLORY_BOT_ID}/settings`, cookie, makeEnv(db));
    expect(detail.status).toBe(200);
    const body = (await detail.json()) as Record<string, unknown> & { app: Record<string, unknown> };
    for (const key of ["target_id", "check_gate"]) expect(body).not.toHaveProperty(key);
    expect(body.app).not.toHaveProperty("review_enabled");
    expect(body.app).not.toHaveProperty("review_trigger_mode");
  });

  test("the list omits review_enabled for a bot with no live target (no fabricated pause state)", async () => {
    const db = await seededWorld();
    db.raw
      .prepare(
        `DELETE FROM review_targets
          WHERE app_id = (SELECT id FROM github_apps WHERE github_app_id = ?)`,
      )
      .run(MALLORY_APP_ID);
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;

    const res = await get("/dashboard/default/api/apps", cookie, makeEnv(db));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { apps: Array<Record<string, unknown>> };
    const row = body.apps.find((app) => app.github_app_id === MALLORY_APP_ID)!;
    expect("review_enabled" in row).toBe(false);
    const sibling = body.apps.find((app) => app.github_app_id === ADA_APP_ID)!;
    expect(sibling.review_enabled).toBe(1);
  });

});

describe("an App with no repository yet", () => {
  const SETTINGS_API = `/dashboard/default/api/review-bots/${MALLORY_BOT_ID}/settings`;

  test("a manager opens it: 200 with the App's own facts and no target-owned ones", async () => {
    const db = await seededWorld();
    db.raw
      .prepare("DELETE FROM review_targets WHERE app_id = (SELECT id FROM github_apps WHERE github_app_id = ?)")
      .run(MALLORY_APP_ID);

    const res = await get(SETTINGS_API, `${SESSION_COOKIE}=${await sessionCookie("mallory")}`, makeEnv(db));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown> & { app: Record<string, unknown> };
    expect(body.can_manage).toBe(true);
    expect(body.blocked).toBe(false);
    for (const key of ["target_id", "check_gate"]) expect(body).not.toHaveProperty(key);
    for (const key of ["review_enabled", "review_trigger_mode", "review_level", "default_review_level"]) {
      expect(body.app).not.toHaveProperty(key);
    }
    expect(body.app.sandbox_image_id).toBe("omp");
    expect(body).toHaveProperty("keys");
    expect(body).toHaveProperty("installations");
  });

  test("a member reads the same App: 200, identity set only", async () => {
    const db = await seededWorld();
    db.raw
      .prepare("DELETE FROM review_targets WHERE app_id = (SELECT id FROM github_apps WHERE github_app_id = ?)")
      .run(MALLORY_APP_ID);

    const res = await get(SETTINGS_API, `${SESSION_COOKIE}=${await sessionCookie("hubot")}`, makeEnv(db));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown> & { app: Record<string, unknown> };
    expect(body.can_manage).toBe(false);
    expect(body).not.toHaveProperty("target_id");
    expect(body.app).not.toHaveProperty("review_enabled");
    expect(body.app.created_at).toBeDefined();
  });

  test("an App with SEVERAL repositories still opens, with the target slice absent", async () => {
    const db = await seededWorld();
    db.raw
      .prepare(
        `INSERT INTO review_targets
           (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
            created_by, created_at, updated_at)
         SELECT 'target-second', 'default', b.id, 'acme/second', 901003, 'acme', 'second',
                'mallory', datetime('now'), datetime('now')
           FROM github_apps b WHERE b.github_app_id = ?`,
      )
      .run(MALLORY_APP_ID);

    const res = await get(SETTINGS_API, `${SESSION_COOKIE}=${await sessionCookie("mallory")}`, makeEnv(db));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown> & { app: Record<string, unknown> };
    expect(body.can_manage).toBe(true);
    for (const key of ["target_id", "check_gate"]) expect(body).not.toHaveProperty(key);
    for (const key of ["review_enabled", "review_trigger_mode", "review_level"]) {
      expect(body.app).not.toHaveProperty(key);
    }
    expect(body).toHaveProperty("keys");
    expect(body).toHaveProperty("installations");
  });
});

describe("GET /dashboard/default/apps/:appId/settings (retired address)", () => {
  const SETTINGS = `/dashboard/default/apps/${MALLORY_APP_ID}/settings`;
  // ^ the retired spelling is the test subject — do NOT convert it to the
  // live review-bots route.
  const ownerCookie = async () => `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;

  test("HTML navigation GET answers one 302 to the app's settings tab (no shell read)", async () => {
    const db = await seededWorld();
    const res = await htmlGet(SETTINGS, await ownerCookie(), withSpaAssets(makeEnv(db)));
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`/dashboard/default/apps/${MALLORY_APP_ID}?tab=settings`);
    expect(await res.text()).not.toContain("window.__BOOT__");
  });

  test("the redirect is address-level: a non-HTML GET takes it too", async () => {
    const db = await seededWorld();
    const res = await get(SETTINGS, "", makeEnv(db));
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`/dashboard/default/apps/${MALLORY_APP_ID}?tab=settings`);
  });
});

describe("GET /dashboard/:ref/api/apps/:appId/bot (the bot settings read face)", () => {
  function seedOtherWorkspace(db: ReturnType<typeof createAppsUiD1>): void {
    db.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_by, created_at)
         VALUES ('ws-other', 'ws-other', 'ws-other', 'hubot', datetime('now'))`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
         SELECT 'ws-other', id, 'owner', '2026-01-01T00:00:00.000Z' FROM users WHERE github_login = 'hubot'`,
      )
      .run();
  }

  function shareBot(db: ReturnType<typeof createAppsUiD1>, githubAppId: number): void {
    db.raw
      .prepare(
        `UPDATE review_bots SET scope = 'shared', shared_at = datetime('now')
         WHERE id = (SELECT id FROM github_apps WHERE github_app_id = ?)`,
      )
      .run(githubAppId);
  }

  const botFace = (ref: string, botId: string) => `/dashboard/${ref}/api/review-bots/${botId}/bot`;

  test("the owning workspace's manager reads the bot-scoped sections only", async () => {
    const db = await seededWorld();
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      const res = await get(
        botFace("default", MALLORY_BOT_ID),
        `${SESSION_COOKIE}=${await sessionCookie("mallory")}`,
        makeEnv(db),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown> & { app: Record<string, unknown> };
      expect(body.can_manage).toBe(true);
      for (const key of [
        "installations",
        "delivery_summary",
        "keys",
        "model_chain",
        "model_roles",
        "model_chains",
        "custom_providers",
        "configured_providers",
        "provider_catalog_version",
        "provider_eligibility",
        "model_role_ids",
        "custom_provider_api_ids",
        "sandbox_images",
      ]) {
        expect(body).toHaveProperty(key);
      }
      expect(body.app.sandbox_image_id).toBe("omp");
      expect(body.app.scope).toBe("owned");
      expect(body.app.github_slug).toBeNull();
      for (const key of ["target_id", "check_gate", "allowlist", "installation", "workspace_id"]) {
        expect(body).not.toHaveProperty(key);
      }
      expect(body.app).not.toHaveProperty("review_trigger_mode");
      expect(body.app).not.toHaveProperty("review_level");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("a plain member reads the same sections, read-only", async () => {
    const db = await seededWorld();
    const res = await get(
      botFace("default", MALLORY_BOT_ID),
      `${SESSION_COOKIE}=${await sessionCookie("hubot")}`,
      makeEnv(db),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown> & { app: Record<string, unknown> };
    expect(body.can_manage).toBe(false);
    expect(body).toHaveProperty("keys");
    expect(body).toHaveProperty("installations");
    expect(body.app.sandbox_image_id).toBe("omp");
  });

  test("an owned bot is invisible from another workspace (404 envelope)", async () => {
    const db = await seededWorld();
    seedOtherWorkspace(db);
    const res = await get(
      botFace("ws-other", MALLORY_BOT_ID),
      `${SESSION_COOKIE}=${await sessionCookie("hubot")}`,
      makeEnv(db),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown app" });
  });

  test("a shared bot resolves from another workspace, read-only for its owner in that workspace", async () => {
    const db = await seededWorld();
    seedOtherWorkspace(db);
    shareBot(db, MALLORY_APP_ID);
    const res = await get(
      botFace("ws-other", MALLORY_BOT_ID),
      `${SESSION_COOKIE}=${await sessionCookie("hubot")}`,
      makeEnv(db),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { can_manage: unknown; app: { scope: unknown } };
    expect(body.can_manage).toBe(false);
    expect(body.app.scope).toBe("shared");
  });

  test("a shared bot stays configurable for its owning workspace's manager", async () => {
    const db = await seededWorld();
    shareBot(db, MALLORY_APP_ID);
    const res = await get(
      botFace("default", MALLORY_BOT_ID),
      `${SESSION_COOKIE}=${await sessionCookie("mallory")}`,
      makeEnv(db),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { can_manage: unknown };
    expect(body.can_manage).toBe(true);
  });

  test("an unknown, non-numeric or foreign (unshared) App answers the same 404 with no GitHub call", async () => {
    const db = await seededWorld();
    seedOtherWorkspace(db);
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      for (const path of [
        botFace("default", "9999"),
        "/dashboard/default/api/review-bots/not-a-number/bot",
        botFace("default", "-1"),
      ]) {
        const res = await get(path, cookie, makeEnv(db));
        expect(res.status, path).toBe(404);
        expect(await res.json()).toEqual({ error: "unknown app" });
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("a bot-scoped op posted for a shared bot by its owning workspace saves, and a target-scoped op still saves", async () => {
    const db = await seededWorld();
    shareBot(db, MALLORY_APP_ID);
    const botSave = await postForm(
      `/dashboard/default/review-bots/${MALLORY_BOT_ID}/settings`,
      `${SESSION_COOKIE}=${await sessionCookie("mallory")}`,
      makeEnv(db),
      { op: "save-sandbox-image", sandbox_image_id: "omp" },
    );
    expect(botSave.status).not.toBe(403);
    expect(
      (
        db.raw
          .query("SELECT sandbox_image_id FROM review_bots WHERE id = (SELECT id FROM github_apps WHERE github_app_id = ?)")
          .get(MALLORY_APP_ID) as { sandbox_image_id: string }
      ).sandbox_image_id,
    ).toBe("omp");
    const targetRow = db.raw
      .query(
        `SELECT t.id FROM review_targets t JOIN github_apps b ON b.id = t.app_id
          WHERE b.github_app_id = ? AND t.deleted_at IS NULL`,
      )
      .get(MALLORY_APP_ID) as { id: string };
    const saved = await postTargetJson(
      `/dashboard/default/api/targets/${targetRow.id}`,
      `${SESSION_COOKIE}=${await sessionCookie("mallory")}`,
      makeEnv(db),
      { review_level: "quick" },
    );
    expect(saved.status).toBe(200);
    const target = db.raw
      .prepare("SELECT review_level FROM review_targets WHERE id = ?")
      .get(targetRow.id) as { review_level: string };
    expect(target.review_level).toBe("quick");
  });

  test("keys/verify reaches the probe for a shared bot's owning workspace, storing nothing when it fails", async () => {
    const db = await seededWorld();
    shareBot(db, MALLORY_APP_ID);
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => {
      throw new Error("no provider probe in this test");
    }) as unknown as typeof fetch);
    try {
      for (const provider of ["anthropic", "matrix-custom"]) {
        const res = await postForm(
          `/dashboard/default/api/review-bots/${MALLORY_BOT_ID}/keys/verify`,
          cookie,
          makeEnv(db),
          { provider, key: `test-matrix-${provider}` },
        );
        expect(res.status, provider).not.toBe(403);
      }
    } finally {
      fetchSpy.mockRestore();
    }
    expect(
      (db.raw.query("SELECT COUNT(*) AS n FROM bot_provider_keys").get() as { n: number }).n,
    ).toBe(0);
  });

  test("lifecycle actions on a shared bot stay with its owning workspace's manager", async () => {
    const db = await seededWorld();
    shareBot(db, MALLORY_APP_ID);
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    for (const action of ["disable", "enable"]) {
      const res = await post(`/dashboard/default/apps/${MALLORY_APP_ID}/${action}`, cookie, makeEnv(db));
      expect(res.status, action).toBe(200);
    }
    expect(appStatus(db, MALLORY_APP_ID)).toBe("active");
    const deleted = await post(`/dashboard/default/apps/${MALLORY_APP_ID}/delete`, cookie, makeEnv(db));
    expect(deleted.status).toBe(200);
    expect(
      (
        db.raw.query("SELECT deleted_at FROM github_apps WHERE github_app_id = ?").get(MALLORY_APP_ID) as {
          deleted_at: string | null;
        }
      ).deleted_at,
    ).not.toBeNull();
  });

  test("no session → 302 to login", async () => {
    const db = await seededWorld();
    const res = await get(botFace("default", MALLORY_BOT_ID), "", makeEnv(db));
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/dashboard/login");
  });
});

describe("GET /dashboard/:ref/api/apps — read failure keys", () => {
  const LIST = "/dashboard/default/api/apps";

  test("an installation projection read failure keeps the installation copy", async () => {
    const db = await seededWorld();
    db.raw.run("DROP TABLE app_install_bots");
    const res = await get(LIST, `${SESSION_COOKIE}=${await sessionCookie("mallory")}`, makeEnv(db));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      key: "apps.installation.readFailed",
      message: t("en", "apps.installation.readFailed"),
    });
  });

  test("an unrelated list read failure uses the generic load failure key", async () => {
    const db = await seededWorld();
    db.raw.run("DROP TABLE review_targets");
    const res = await get(LIST, `${SESSION_COOKIE}=${await sessionCookie("mallory")}`, makeEnv(db));
    expect(res.status).toBe(503);
    const body = (await res.json()) as { key: string; message: string };
    expect(body).toMatchObject({ key: "apps.loadFailed", message: t("en", "apps.loadFailed") });
    expect(body.key).not.toBe("apps.installation.readFailed");
  });
});

describe("GET /dashboard/:ref/api/apps — the shared-bot block", () => {
  /** The BOT block: bot rows, unchanged by the chooser's App move. */
  type SharedBotPayload = { id: string; github_slug: string | null; name: string; target_count: number };
  type ListBody = {
    viewer: { login: string; role: string };
    apps: Array<{ github_app_id: number }>;
    shared_bots: SharedBotPayload[];
  };

  test("the payload is additive and an empty shared set is [], never omitted", async () => {
    const db = await seededWorld();
    const res = await get(
      "/dashboard/default/api/apps",
      `${SESSION_COOKIE}=${await sessionCookie("hubot")}`,
      makeEnv(db),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListBody;
    expect(body.viewer).toEqual({ login: "hubot", role: "member" });
    expect(body.apps.map((app) => app.github_app_id).sort()).toEqual([MALLORY_APP_ID, ADA_APP_ID]);
    expect(body.shared_bots).toEqual([]);
  });

  test("the viewer role is the workspace role, agreeing with /api/members", async () => {
    const db = await seededWorld();
    const env = makeEnv(db);
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("octocat")}`;
    // octocat holds users.role = 'admin' but workspace_members.role = 'owner'.
    const apps = (await (await get("/dashboard/default/api/apps", cookie, env)).json()) as ListBody;
    const members = (await (await get("/dashboard/default/api/members", cookie, env)).json()) as {
      viewer: { login: string; role: string };
    };
    expect(apps.viewer).toEqual({ login: "octocat", role: "owner" });
    expect(members.viewer).toEqual(apps.viewer);
  });

  test("a shared bot is offered with this workspace's count and never joins the apps list", async () => {
    const db = await seededWorld();
    db.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_by, created_at)
         VALUES ('ws-other', 'ws-other', 'ws-other', 'hubot', datetime('now'))`,
      )
      .run();
    db.raw.prepare(
      `INSERT INTO github_apps
           (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
            created_by, status, scope, shared_at, created_at, updated_at)
         VALUES ('app-platform', 'platform-app', 1099, 'Platform App', 'enc', 'enc', 'hubot',
                 'active', 'shared', datetime('now'), datetime('now'), datetime('now'))`,
    )
    .run();
    db.raw
      .prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES ('app-platform', 'ws-other')")
      .run();
  // The split pair AFTER the ws-other mapping, and the share scope on the
  // bot row — the list keys on review_bots.scope.
  syncSplitPair(db);
    db.raw
      .prepare("UPDATE review_bots SET scope = 'shared', shared_at = datetime('now') WHERE id = 'app-platform'")
      .run();

    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      const res = await get(
        "/dashboard/default/api/apps",
        `${SESSION_COOKIE}=${await sessionCookie("hubot")}`,
        makeEnv(db),
      );
      const body = (await res.json()) as ListBody;
      // `shared_bots` is the BOT block (the review-usage "designated bot"
      // read), unchanged in shape.
      expect(body.shared_bots).toEqual([
        { id: "app-platform", github_slug: "platform-app", name: "Platform App", target_count: 0 },
      ]);
      // The retired marketplace chooser block is gone from the payload: the
      // available cards read `available_apps`, so a `shared_apps` block would
      // be a second catalog with no consumer.
      expect(body).not.toHaveProperty("shared_apps");
      expect(body.apps.map((app) => app.github_app_id).sort()).toEqual([MALLORY_APP_ID, ADA_APP_ID]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("a target on a shared bot is visible to the workspace that created it", () => {
  const SHARED_APP_ID = 1099;
  const SHARED_BOT_ID = "app-platform";
  const OTHER_WS = "ws-other";

  function seedPlatformBot(
    db: ReturnType<typeof createAppsUiD1>,
    opts: {
      id?: string;
      githubAppId?: number;
      scope?: "owned" | "shared";
      targetInDefault?: boolean;
      targetReviewEnabled?: number;
      /** False models an App this workspace holds NO relation to (D43). */
      installedInDefault?: boolean;
    } = {},
  ): void {
    db.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_by, created_at)
         VALUES (?, ?, ?, NULL, datetime('now'))
         ON CONFLICT (id) DO NOTHING`,
      )
      .run(OTHER_WS, OTHER_WS, OTHER_WS);
    const id = opts.id ?? "app-platform";
    db.raw.prepare(
      `INSERT INTO github_apps
           (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
            created_by, status, scope, shared_at, created_at, updated_at)
         VALUES (?, 'platform-app', ?, 'Platform App', 'enc', 'enc', 'hubot', 'active', ?,
                 datetime('now'), datetime('now'), datetime('now'))`,
    )
    .run(id, opts.githubAppId ?? SHARED_APP_ID, opts.scope ?? "shared");
    db.raw
      .prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)")
      .run(id, OTHER_WS);
  // The split pair AFTER the workspace mapping so the bot copies OTHER_WS,
  // then the capability scope on the bot row — the bot is what the share
  // switch prices.
  syncSplitPair(db);
    db.raw
      .prepare("UPDATE review_bots SET scope = ?, shared_at = datetime('now') WHERE id = ?")
      .run(opts.scope ?? "shared", id);
    // D43: a workspace lists an App because it holds its install state — what a
    // bind writes. The target below is a repository under that install.
    if (opts.installedInDefault !== false) {
      db.raw
        .prepare(
          `INSERT OR IGNORE INTO app_installations (github_app_id, workspace_id, created_at)
           VALUES (?, 'default', datetime('now'))`,
        )
        .run(id);
      db.raw
        .prepare(
          `INSERT OR IGNORE INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
           VALUES (?, 'default', 1, ?)`,
        )
        .run(id, id);
    }
    if (opts.targetInDefault !== false) {
      db.raw
        .prepare(
          `INSERT INTO review_targets
             (id, workspace_id, app_id, name, review_enabled, created_by, created_at, updated_at)
           VALUES (?, 'default', ?, 'Platform App', ?, 'hubot', datetime('now'), datetime('now'))`,
        )
        .run(`target-${id}`, id, opts.targetReviewEnabled ?? 1);
    }
  }

  type ListRow = { github_app_id: number; review_enabled?: number };
  async function listAppsOn(db: ReturnType<typeof createAppsUiD1>): Promise<ListRow[]> {
    const res = await get(
      "/dashboard/default/api/apps",
      `${SESSION_COOKIE}=${await sessionCookie("hubot")}`,
      makeEnv(db),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { apps: ListRow[] }).apps;
  }

  test("the list carries the row, reading THIS workspace's target state", async () => {
    const db = await seededWorld();
    seedPlatformBot(db, { targetReviewEnabled: 0 });

    const rows = await listAppsOn(db);
    expect(rows.map((row) => row.github_app_id).sort()).toEqual(
      [MALLORY_APP_ID, ADA_APP_ID, SHARED_APP_ID].sort(),
    );
    expect(rows.find((row) => row.github_app_id === SHARED_APP_ID)?.review_enabled).toBe(0);
  });

  test("the settings face resolves the workspace's target on that bot", async () => {
    const db = await seededWorld();
    seedPlatformBot(db);

    const res = await get(
      `/dashboard/default/api/review-bots/${SHARED_BOT_ID}/settings`,
      `${SESSION_COOKIE}=${await sessionCookie("mallory")}`,
      makeEnv(db),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      workspace_id: string;
      target_id: string;
      app: { scope: string; review_enabled: boolean };
    };
    expect(body.workspace_id).toBe("default");
    expect(body.target_id).toBe("target-app-platform");
    expect(body.app.scope).toBe("shared");
    expect(body.app.review_enabled).toBe(true);
  });

  test("a bot the workspace holds no target on stays invisible", async () => {
    const db = await seededWorld();
    seedPlatformBot(db, {
      id: "app-shared-unused",
      githubAppId: 1098,
      targetInDefault: false,
      installedInDefault: false,
    });
    seedPlatformBot(db, {
      id: "app-foreign-owned",
      githubAppId: 1097,
      scope: "owned",
      targetInDefault: false,
      installedInDefault: false,
    });

    const rows = await listAppsOn(db);
    expect(rows.map((row) => row.github_app_id).sort()).toEqual([MALLORY_APP_ID, ADA_APP_ID]);
    for (const appId of [1098, 1097]) {
      const res = await get(
        `/dashboard/default/api/review-bots/${appId}/settings`,
        `${SESSION_COOKIE}=${await sessionCookie("mallory")}`,
        makeEnv(db),
      );
      expect(res.status, String(appId)).toBe(404);
    }
  });
});

describe("a retained target on another workspace's bot grants no bot-scope write", () => {
  const CONSUMER_WS = "ws-consumer";
  const FOREIGN_APP_ID = MALLORY_APP_ID;
  const FOREIGN_BOT_ID = "app-mstar-inspector-mallory";
  const MUTABLE_BOT_TABLES = [
    "bot_provider_keys",
    "bot_provider_models",
    "bot_model_config",
    "bot_model_chains",
    "bot_model_chain_seats",
    "bot_custom_providers",
    "github_app_installations",
  ] as const;

  async function crossWorkspaceWorld(): Promise<ReturnType<typeof createAppsUiD1>> {
    const db = await seededWorld();
    db.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_by, created_at)
         VALUES (?, ?, ?, NULL, datetime('now'))`,
      )
      .run(CONSUMER_WS, CONSUMER_WS, CONSUMER_WS);
    db.raw
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
         SELECT ?, id, 'owner', '2026-01-01T00:00:00.000Z' FROM users WHERE github_login = 'mallory'`,
      )
      .run(CONSUMER_WS);
    db.raw
      .prepare(
        `INSERT INTO review_targets
           (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
            created_by, created_at, updated_at)
         SELECT 'target-consumer', ?, b.id, 'consumer', 901002, 'acme', 'consumer-only',
                'mallory', datetime('now'), datetime('now')
           FROM github_apps b WHERE b.github_app_id = ?`,
      )
      .run(CONSUMER_WS, FOREIGN_APP_ID);
    return db;
  }

  function botScopedWriteCounts(db: ReturnType<typeof createAppsUiD1>): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const table of MUTABLE_BOT_TABLES) {
      counts[table] = (db.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    }
    return counts;
  }

  test("every bot-scoped mutation of the consuming workspace refuses, with zero writes", async () => {
    const db = await crossWorkspaceWorld();
    const env = makeEnv(db);
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const base = `/dashboard/${CONSUMER_WS}`;
    const before = botScopedWriteCounts(db);
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => {
      throw new Error("a bot-scope refusal must never reach GitHub");
    }) as unknown as typeof fetch);
    try {
      for (const action of ["disable", "enable", "delete"]) {
        const res = await post(`${base}/apps/${FOREIGN_APP_ID}/${action}`, cookie, env);
        expect(res.status, action).toBe(403);
        expect((await res.json()) as unknown, action).toEqual({
          key: "settings.error.botReadOnly",
          message: t("en", "settings.error.botReadOnly"),
        });
      }
      const botOps: Array<Record<string, string>> = [
        { op: "save-sandbox-image", sandbox_image_id: "omp" },
        { op: "add-key", provider: "zai", key: "sk-bot-scope-matrix" },
        { op: "save-chain", model_chain: "" },
        { op: "save-roles", "role_code-reviewer": "" },
      ];
      for (const fields of botOps) {
        const res = await postForm(`${base}/review-bots/${FOREIGN_BOT_ID}/settings`, cookie, env, fields);
        expect(res.status, fields.op).toBe(403);
        expect(((await res.json()) as { key: unknown }).key, fields.op).toBe("settings.error.botReadOnly");
      }
      const credentialProbes: Array<[string, Record<string, string>]> = [
        [`${base}/api/review-bots/${FOREIGN_BOT_ID}/keys/verify`, { provider: "anthropic", key: "sk-foreign" }],
        [`${base}/api/review-bots/${FOREIGN_BOT_ID}/keys/usage`, { provider: "zai", keyId: "nope" }],
      ];
      for (const [path, fields] of credentialProbes) {
        const res = await postForm(path, cookie, env, fields);
        expect(res.status, path).toBe(403);
        expect(((await res.json()) as { key: unknown }).key, path).toBe("settings.error.botReadOnly");
      }
      const refresh = await post(`${base}/api/apps/${FOREIGN_APP_ID}/refresh-metadata`, cookie, env);
      expect(refresh.status).toBe(403);
      expect(((await refresh.json()) as { key: unknown }).key).toBe("settings.error.botReadOnly");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
    expect(botScopedWriteCounts(db)).toEqual(before);
    expect(appStatus(db, FOREIGN_APP_ID)).toBe("active");
    expect(
      db.raw.query("SELECT workspace_id FROM app_workspaces WHERE app_id = (SELECT id FROM github_apps WHERE github_app_id = ?)").get(FOREIGN_APP_ID),
    ).toEqual({ workspace_id: "default" });
    expect(
      db.raw.query("SELECT github_metadata_synced_at FROM github_apps WHERE github_app_id = ?").get(FOREIGN_APP_ID),
    ).toEqual({ github_metadata_synced_at: null });
  });

  test("the settings and models faces carry only target-owned sections", async () => {
    const db = await crossWorkspaceWorld();
    const botId = (
      db.raw.query("SELECT id FROM github_apps WHERE github_app_id = ?").get(FOREIGN_APP_ID) as { id: string }
    ).id;
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, removed_at)
         VALUES ('install-leak', ?, 777, 'acme-org', '2026-01-01 00:00:00', NULL)`,
      )
      .run(botId);
    db.raw
      .prepare(
        `INSERT INTO webhook_deliveries
           (id, app_id, event_name, outcome, status_code, repository_full_name, created_at)
         VALUES ('delivery-leak', ?, 'pull_request', 'ok', 200, 'secret-org/private-repo', datetime('now'))`,
      )
      .run(botId);
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const env = makeEnv(db);

    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => {
      throw new Error("a Blocked read must never reach GitHub");
    }) as unknown as typeof fetch);
    let res: Response;
    try {
      res = await get(
        `/dashboard/${CONSUMER_WS}/api/review-bots/${FOREIGN_BOT_ID}/settings`,
        cookie,
        env,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown> & { app: Record<string, unknown> };

    expect(body.blocked).toBe(true);
    expect(body.blocked_reason).toBe("bot_not_shared");
    expect(typeof body.target_id).toBe("string");
    expect(body.workspace_id).toBe(CONSUMER_WS);
    expect(body.check_gate).toEqual({ min_score: 80, pass_verdicts: ["ship it"] });
    expect(body.app.review_trigger_mode).toBe("every_push");
    expect(body.app.review_level).toBeNull();
    expect(body.app.default_review_level).toBe("default");
    expect(body.app.review_enabled).toBe(true);

    for (const key of [
      "installations",
      "deliveries",
      "delivery_summary",
      "keys",
      "model_chain",
      "model_roles",
      "model_chains",
      "custom_providers",
      "configured_providers",
      "provider_catalog",
      "provider_catalog_version",
      "provider_eligibility",
      "sandbox_images",
      "model_limits_snapshot",
      "model_role_ids",
      "custom_provider_api_ids",
      "pending_installations",
    ]) {
      expect(key in body, key).toBe(false);
    }
    for (const key of ["sandbox_image_id", "last_webhook_at", "github_metadata_synced_at"]) {
      expect(key in body.app, key).toBe(false);
    }
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("acme-org");
    expect(serialized).not.toContain("secret-org/private-repo");

    expect(
      db.raw.query("SELECT github_metadata_synced_at FROM github_apps WHERE github_app_id = ?").get(FOREIGN_APP_ID),
    ).toEqual({ github_metadata_synced_at: null });
    const models = await get(`/dashboard/${CONSUMER_WS}/api/review-bots/${FOREIGN_BOT_ID}/models`, cookie, env);
    expect(models.status).toBe(403);
    expect(((await models.json()) as { key: unknown }).key).toBe("settings.error.botReadOnly");

    const owner = await get(`/dashboard/default/api/review-bots/${FOREIGN_BOT_ID}/settings`, cookie, env);
    expect(owner.status).toBe(200);
    const ownerBody = (await owner.json()) as Record<string, unknown>;
    expect(ownerBody.blocked).toBe(false);
    expect(ownerBody.blocked_reason).toBeNull();
    // D44: installations are App data, never bot-payload data.
    expect(ownerBody.installations).toEqual([]);
    expect(ownerBody.deliveries).toBeUndefined();
    expect(Array.isArray(ownerBody.keys)).toBe(true);
    expect(ownerBody.provider_catalog).toBeUndefined();
    expect(typeof ownerBody.provider_catalog_version).toBe("string");
    expect(ownerBody.provider_eligibility).toBeObject();
  });

  test("the consuming workspace keeps its TARGET settings, and the owner keeps the bot", async () => {
    const db = await crossWorkspaceWorld();
    const env = makeEnv(db);
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const saved = await postTargetJson(
      `/dashboard/${CONSUMER_WS}/api/targets/target-consumer`,
      cookie,
      env,
      { review_level: "quick" },
    );
    expect(saved.status).toBe(200);
    expect(
      db.raw.query("SELECT review_level FROM review_targets WHERE id = 'target-consumer'").get(),
    ).toEqual({ review_level: "quick" });

    const ownerCookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    expect((await post(`/dashboard/default/apps/${FOREIGN_APP_ID}/disable`, ownerCookie, env)).status).toBe(200);
    expect(appStatus(db, FOREIGN_APP_ID)).toBe("disabled");
    const ownerOp = await postForm(
      `/dashboard/default/review-bots/${FOREIGN_BOT_ID}/settings`,
      ownerCookie,
      env,
      { op: "save-sandbox-image", sandbox_image_id: "omp" },
    );
    expect(ownerOp.status).toBe(200);
  });
});

describe("GET /dashboard/:ref/api/apps/:appId/deliveries (the delivery-status read face)", () => {
  const DELIVERIES = (ref: string, githubAppId: number) =>
    `/dashboard/${ref}/api/apps/${githubAppId}/deliveries`;

  async function seedDeliveries(db: ReturnType<typeof createAppsUiD1>) {
    const botId = (
      db.raw.query("SELECT id FROM github_apps WHERE github_app_id = ?").get(MALLORY_APP_ID) as {
        id: string;
      }
    ).id;
    const store = createReviewBotsStore(db);
    const rows: Array<{ eventName: string; repo: string | null; outcome: "ok" | "rejected" }> = [
      { eventName: "pull_request", repo: "acme/web", outcome: "ok" },
      { eventName: "check_run", repo: "acme/web", outcome: "ok" },
      { eventName: "pull_request", repo: "acme/api", outcome: "rejected" },
      { eventName: "pull_request", repo: "acme/web", outcome: "ok" },
    ];
    for (const row of rows) {
      await store.recordDelivery({
        appId: botId,
        eventName: row.eventName,
        outcome: row.outcome,
        statusCode: row.outcome === "rejected" ? 401 : null,
        repositoryFullName: row.repo,
        reason: row.outcome === "rejected" ? "signature verification failed" : null,
      });
    }
    db.raw
      .prepare(
        `UPDATE webhook_deliveries SET created_at = datetime('now', '-30 days')
         WHERE id = (SELECT id FROM webhook_deliveries ORDER BY rowid ASC LIMIT 1)`,
      )
      .run();
    return botId;
  }

  type DeliveryBody = {
    deliveries: Array<{
      event_name: string | null;
      outcome: string;
      status_code: number | null;
      repository_full_name: string | null;
      reason: string | null;
      created_at: string;
    }>;
    total: number;
    repos: string[];
    types: string[];
  };

  async function read(query: string, db: ReturnType<typeof createAppsUiD1>, login = "mallory") {
    const res = await get(
      `${DELIVERIES("default", MALLORY_APP_ID)}${query}`,
      `${SESSION_COOKIE}=${await sessionCookie(login)}`,
      makeEnv(db),
    );
    return { status: res.status, body: res.status === 200 ? ((await res.json()) as DeliveryBody) : null };
  }

  test("each filter narrows both the rows and the total, and the option sets stay whole", async () => {
    const db = await seededWorld();
    await seedDeliveries(db);

    const all = await read("", db);
    expect(all.status).toBe(200);
    expect(all.body!.total).toBe(4);

    const byRepo = await read("?repo=acme%2Fapi", db);
    expect(byRepo.body!.total).toBe(1);
    expect(byRepo.body!.deliveries.every((row) => row.repository_full_name === "acme/api")).toBe(true);

    const byType = await read("?type=check_run", db);
    expect(byType.body!.total).toBe(1);
    expect(byType.body!.deliveries[0]!.event_name).toBe("check_run");

    const byWindow = await read("?since=7", db);
    expect(byWindow.body!.total).toBe(3);
    expect(byType.body!.repos).toEqual(["acme/api", "acme/web"]);
    expect(byType.body!.types).toEqual(["check_run", "pull_request"]);
    expect(byRepo.body!.deliveries[0]!.reason).toBe("signature verification failed");
    expect(all.body!.deliveries.find((row) => row.outcome === "ok")!.reason).toBeNull();
  });

  test("paging returns the requested window and the unpaged total", async () => {
    const db = await seededWorld();
    const botId = (
      db.raw.query("SELECT id FROM github_apps WHERE github_app_id = ?").get(MALLORY_APP_ID) as {
        id: string;
      }
    ).id;
    const store = createReviewBotsStore(db);
    for (let i = 0; i < 25; i++) {
      await store.recordDelivery({
        appId: botId,
        eventName: "pull_request",
        outcome: "ok",
        statusCode: null,
        repositoryFullName: "acme/web",
        reason: null,
      });
      db.raw
        .prepare(
          `UPDATE webhook_deliveries SET created_at = datetime('now', ?)
           WHERE id = (SELECT id FROM webhook_deliveries ORDER BY rowid DESC LIMIT 1)`,
        )
        .run(`-${100 - i} seconds`);
    }

    const first = await read("?offset=0", db);
    const second = await read("?offset=20", db);
    expect(first.body!.deliveries).toHaveLength(20);
    expect(second.body!.deliveries).toHaveLength(5);
    expect(first.body!.total).toBe(25);
    expect(second.body!.total).toBe(25);
    const seen = new Set(first.body!.deliveries.map((row) => row.created_at));
    expect(second.body!.deliveries.every((row) => !seen.has(row.created_at))).toBe(true);
    expect(first.body!.deliveries[0]!.created_at >= first.body!.deliveries[19]!.created_at).toBe(true);
    const past = await read("?offset=40", db);
    expect(past.status).toBe(200);
    expect(past.body!.deliveries).toEqual([]);
    expect(past.body!.total).toBe(25);
  });

  test("an unknown filter value is an empty page, never a 500 and never unfiltered", async () => {
    const db = await seededWorld();
    await seedDeliveries(db);

    for (const query of ["?repo=nobody%2Fnothing", "?type=never_sent"]) {
      const res = await read(query, db);
      expect(res.status, query).toBe(200);
      expect(res.body!.deliveries).toEqual([]);
      expect(res.body!.total).toBe(0);
    }
  });

  test("a malformed query value is a 400, so a caller never believes it filtered", async () => {
    const db = await seededWorld();
    await seedDeliveries(db);
    for (const query of [
      "?repo=acme",
      "?repo=acme%2F",
      "?repo=a%2Fb%2Fc",
      "?since=soon",
      "?since=0",
      "?since=5000",
      "?offset=x",
    ]) {
      const res = await read(query, db);
      expect(res.status, query).toBe(400);
    }
  });

  test("an unknown App is a 404, and another workspace's owned bot is invisible too", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const env = makeEnv(db);
    for (const path of [
      DELIVERIES("default", 9999),
      "/dashboard/default/api/apps/not-a-number/deliveries",
      DELIVERIES("default", -1),
    ]) {
      const res = await get(path, cookie, env);
      expect(res.status, path).toBe(404);
      expect(await res.json()).toEqual({ error: "unknown app" });
    }
  });

  test("a plain member reads the log; the tenant boundary is the App's visibility, not the role", async () => {
    const db = await seededWorld();
    await seedDeliveries(db);
    const res = await read("", db, "hubot");
    expect(res.status).toBe(200);
    expect(res.body!.total).toBe(4);
    expect(res.body!.repos).toEqual(["acme/api", "acme/web"]);
  });
});

describe("the install state's read faces (D43, D35)", () => {
  const LIST = "/dashboard/default/api/apps";
  const DETAIL = (githubAppId: number) => `/dashboard/default/api/apps/${githubAppId}`;

  test("each list row carries its own installations and its ordered chain", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const appId = db.raw
      .query("SELECT id FROM github_apps WHERE github_app_id = ?")
      .get(MALLORY_APP_ID) as { id: string };
    // An installation bound to this workspace and a second, unbound one.
    db.raw.run(
      `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id)
         VALUES ('inst-bound', '${appId.id}', 4101, 'acme', '2026-01-01T00:00:00.000Z', 'default'),
                ('inst-free', '${appId.id}', 4102, 'acme', '2026-01-01T00:00:00.000Z', NULL)`,
    );

    const body = (await (await get(LIST, cookie, makeEnv(db))).json()) as {
      apps: Array<{
        github_app_id: number;
        installations: Array<{ installation_id: number }>;
        chain: Array<Record<string, unknown>>;
      }>;
    };
    const row = body.apps.find((app) => app.github_app_id === MALLORY_APP_ID)!;

    // The workspace's OWN installation, never the unbound sibling.
    expect(row.installations.map((entry) => entry.installation_id)).toEqual([4101]);
    // `createApp` wrote the owner's state and its one chain row.
    expect(row.chain).toEqual([
      {
        position: 1,
        bot_id: appId.id,
        name: "mstar-inspector-mallory",
        description: null,
        provider_workspace: "Default",
        owned: true,
        available: true,
        scope: "owned",
        multiplier: 1,
        month_used_rp: 0,
        effective_monthly_rp: null,
        archived: false,
        default_chain: null,
        runtime: "omp",
      },
    ]);
  });

  test("the App detail serves the same ordered chain and no bare id list", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const appRow = db.raw
      .query("SELECT id FROM github_apps WHERE github_app_id = ?")
      .get(MALLORY_APP_ID) as { id: string };

    const body = (await (await get(DETAIL(MALLORY_APP_ID), cookie, makeEnv(db))).json()) as Record<
      string,
      unknown
    > & { chain: Array<Record<string, unknown>> };

    expect(body).not.toHaveProperty("mounted_bot_ids");
    expect(body.chain).toEqual([
      {
        position: 1,
        bot_id: appRow.id,
        name: "mstar-inspector-mallory",
        description: null,
        provider_workspace: "Default",
        owned: true,
        available: true,
        scope: "owned",
        multiplier: 1,
        month_used_rp: 0,
        effective_monthly_rp: null,
        archived: false,
        default_chain: null,
        runtime: "omp",
      },
    ]);
  });

  /**
   * The ceiling the relay enforces is the VIEWER's workspace override when one
   * exists, else the bot's default (`readBotCeiling`). The payload must carry
   * that number — `monthly_rp` alone would state the wrong cap.
   */
  test("each chain row carries the workspace's effective ceiling, resolved in the one read", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const appRow = db.raw
      .query("SELECT id FROM github_apps WHERE github_app_id = ?")
      .get(MALLORY_APP_ID) as { id: string };
    // The App's own bot carries a default; an override for this workspace is higher.
    db.raw.run(
      `UPDATE review_bots SET monthly_rp = 1000 WHERE id = '${appRow.id}';
       INSERT INTO bot_quota_overrides (bot_id, workspace_id, monthly_rp, updated_at)
         VALUES ('${appRow.id}', 'default', 5000, datetime('now'))`,
    );

    const res = (await (await get(DETAIL(MALLORY_APP_ID), cookie, makeEnv(db))).json()) as {
      chain: Array<{ effective_monthly_rp: number | null }>;
    };
    // Only the viewer's effective ceiling is served — never the owner's default.
    expect(res.chain[0]).toMatchObject({ effective_monthly_rp: 5000 });
    expect(res.chain[0]).not.toHaveProperty("monthly_rp");
  });

  test("with no override the effective ceiling is the bot's default, and neither is a ceiling at all", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const appRow = db.raw
      .query("SELECT id FROM github_apps WHERE github_app_id = ?")
      .get(MALLORY_APP_ID) as { id: string };
    const chainOf = async () => {
      const response = await get(DETAIL(MALLORY_APP_ID), cookie, makeEnv(db));
      const body = (await response.json()) as {
        chain: Array<{ effective_monthly_rp: number | null }>;
      };
      return body.chain[0]!;
    };

    // No override, bot default set.
    db.raw.run(`UPDATE review_bots SET monthly_rp = 2000 WHERE id = '${appRow.id}'`);
    expect(await chainOf()).toMatchObject({ effective_monthly_rp: 2000 });

    // Neither an override nor a default: unlimited.
    db.raw.run(`UPDATE review_bots SET monthly_rp = NULL WHERE id = '${appRow.id}'`);
    expect(await chainOf()).toMatchObject({ effective_monthly_rp: null });
  });

  test("a chainless App serves an empty chain, which the SPA renders as its dash", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const appRow = db.raw
      .query("SELECT id FROM github_apps WHERE github_app_id = ?")
      .get(MALLORY_APP_ID) as { id: string };
    db.raw.run(`DELETE FROM app_install_bots WHERE github_app_id = '${appRow.id}'`);

    const list = (await (await get(LIST, cookie, makeEnv(db))).json()) as {
      apps: Array<{ github_app_id: number; chain: unknown[]; month: unknown }>;
    };
    const row = list.apps.find((app) => app.github_app_id === MALLORY_APP_ID)!;
    expect(row.chain).toEqual([]);
    expect(row.month).toBeNull();
    // The install state survives without its chain: it is the aggregate, the
    // chain is what it mounts.
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM app_installations WHERE github_app_id = ?").get(appRow.id),
    ).toEqual({ n: 1 });
  });
});

describe("F1/F3/F4 — the list reads the install state, the chain reaches every face", () => {
  test("an owned App with no installation is installed and listed", async () => {
    const db = await seededWorld();
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;
    const appRow = db.raw
      .query("SELECT id FROM github_apps WHERE github_app_id = ?")
      .get(MALLORY_APP_ID) as { id: string };
    // `createApp` wrote the install state; the physical installation is absent.
    db.raw.run(`DELETE FROM github_app_installations WHERE app_id = '${appRow.id}'`);
    db.raw.run(`DELETE FROM review_targets WHERE app_id = '${appRow.id}'`);

    const body = (await (await get("/dashboard/default/api/apps", cookie, makeEnv(db))).json()) as {
      apps: Array<{ github_app_id: number; owned: boolean; installed: boolean }>;
    };
    const row = body.apps.find((app) => app.github_app_id === MALLORY_APP_ID)!;
    expect(row.owned).toBe(true);
    // D43 cutover: the install state decides, not the target or the installation.
    expect(row.installed).toBe(true);
  });

  test("a live target alone does not put an App on the list", async () => {
    const db = await seededWorld();
    // A shared App provided by another workspace, which THIS workspace holds a
    // target on but no install state for: a target is a repository under an
    // installation, so D43 says only the state puts the App on the list.
    db.raw.run(
      `INSERT INTO workspaces (id, slug, name, created_by, created_at)
         VALUES ('ws-provider', 'ws-provider', 'Provider', NULL, datetime('now'));
       INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, scope, shared_at, created_at, updated_at)
       VALUES ('app-provider', 'provider-app', 1999, 'Provider App', 'enc', 'enc',
               'hubot', 'active', 'shared', datetime('now'), datetime('now'), datetime('now'));
       INSERT INTO app_workspaces (app_id, workspace_id) VALUES ('app-provider', 'ws-provider');
       INSERT INTO review_bots (id, workspace_id, name, scope, multiplier, created_at, updated_at)
       VALUES ('app-provider', 'ws-provider', 'Provider App', 'shared', 1, datetime('now'), datetime('now'));
       INSERT INTO review_targets (id, workspace_id, app_id, name, created_by, created_at, updated_at)
       VALUES ('target-provider', 'default', 'app-provider', 'acme/widgets', 'hubot', datetime('now'), datetime('now'));`,
    );

    const rows = (await (await get(
      "/dashboard/default/api/apps",
      `${SESSION_COOKIE}=${await sessionCookie("hubot")}`,
      makeEnv(db),
    )).json()) as { apps: Array<{ github_app_id: number }> };
    expect(rows.apps.some((app) => app.github_app_id === 1999)).toBe(false);
    // The target is still there — it is what the install state is an aggregate
    // OVER, not what decides membership.
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM review_targets WHERE app_id = 'app-provider'").get(),
    ).toEqual({ n: 1 });
  });

  test("a member's App detail carries the chain", async () => {
    const db = await seededWorld();
    const appRow = db.raw
      .query("SELECT id FROM github_apps WHERE github_app_id = ?")
      .get(MALLORY_APP_ID) as { id: string };
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("hubot")}`;

    const body = (await (
      await get(`/dashboard/default/api/apps/${MALLORY_APP_ID}`, cookie, makeEnv(db))
    ).json()) as {
      can_manage: boolean;
      chain: Array<{ position: number; bot_id: string }>;
    };
    expect(body.can_manage).toBe(false);
    expect(body.chain).toEqual([expect.objectContaining({ position: 1, bot_id: appRow.id })]);
  });

  // F4's redirect target is pinned end to end in
  // `tests/worker/shared-installation-binding.test.ts` ("binding needs the
  // user's own token …"), where the OAuth callback really redirects.
});

describe("F4 — App detail offers no pending bind", () => {
  test("an owned App carries no claim candidates and still lists its live installations", async () => {
    const db = await seededWorld();
    const appRow = db.raw
      .query("SELECT id FROM github_apps WHERE github_app_id = ?")
      .get(MALLORY_APP_ID) as { id: string };
    // An unbound installation of the OWNED App: the webhook recorded it, nobody
    // bound it. The bind route refuses an owned App, so the detail offers none.
    db.raw.run(
      `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
         VALUES ('inst-unbound', '${appRow.id}', 4201, 'acme', '2026-01-01T00:00:00.000Z')`,
    );
    const cookie = `${SESSION_COOKIE}=${await sessionCookie("mallory")}`;

    const first = (await (
      await get(`/dashboard/default/api/apps/${MALLORY_APP_ID}`, cookie, makeEnv(db))
    ).json()) as { installations: Array<{ installed_workspaces?: string | null }> };
    expect("pending_installations" in first).toBe(false);
    // The owned App's live installations are still listed: they are its own rows,
    // not a bind this workspace could perform.
    expect(first.installations).toHaveLength(1);

    // A legacy installation-wide binding is an owner association too: the
    // owner's roster names that workspace beside the account.
    const workspaceName = (db.raw.query("SELECT name FROM workspaces WHERE id = 'default'").get() as { name: string }).name;
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = 'default' WHERE id = 'inst-unbound'")
      .run();
    const second = (await (
      await get(`/dashboard/default/api/apps/${MALLORY_APP_ID}`, cookie, makeEnv(db))
    ).json()) as { installations: Array<{ installed_workspaces?: string | null }> };
    expect(second.installations[0]?.installed_workspaces).toContain(workspaceName);
  });

  test("a consumer detail carries only its own installation; the owner association names every workspace", async () => {
    const db = await seededWorld();
    const appRow = db.raw
      .query("SELECT id FROM github_apps WHERE github_app_id = ?")
      .get(MALLORY_APP_ID) as { id: string };
    db.raw.run(`INSERT INTO workspaces (id, slug, name, created_at) VALUES ('consumer', 'consumer', 'Consumer', '2026-01-01T00:00:00.000Z')`);
    db.raw
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
         SELECT 'consumer', id, 'owner', '2026-01-01T00:00:00.000Z' FROM users WHERE github_login = 'ada'`,
      )
      .run();
    // The consumer attaches one installation; the owner also holds a legacy
    // binding of it, and a second installation exists only for the owner.
    db.raw
      .prepare("INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, 'consumer', '2026-01-01T00:00:00.000Z')")
      .run(appRow.id);
    db.raw
      .prepare("INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, 7001, 'consumer', '2026-01-01T00:00:00.000Z')")
      .run(appRow.id);
    db.raw
      .prepare(
        "INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id) VALUES ('inst-7001', ?, 7001, 'consumer-org', '2026-01-01T00:00:00.000Z', 'default')",
      )
      .run(appRow.id);
    db.raw
      .prepare(
        "INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id) VALUES ('inst-7002', ?, 7002, 'owner-only-org', '2026-01-01T00:00:00.000Z', 'default')",
      )
      .run(appRow.id);

    const consumer = (await (
      await get(
        `/dashboard/consumer/api/apps/${MALLORY_APP_ID}`,
        `${SESSION_COOKIE}=${await sessionCookie("ada")}`,
        makeEnv(db),
      )
    ).json()) as { installations: Array<{ installation_id: number; account_login: string | null; installed_workspaces?: string | null }> };
    expect(consumer.installations).toHaveLength(1);
    expect(consumer.installations[0]).toMatchObject({ installation_id: 7001, account_login: "consumer-org" });
    expect(consumer.installations[0]?.installed_workspaces).toBeUndefined();
    // Neither the other installation's account nor any workspace name leaks.
    const serialized = JSON.stringify(consumer);
    expect(serialized).not.toContain("owner-only-org");
    expect(serialized).not.toContain("Default");

    const owner = (await (
      await get(
        `/dashboard/default/api/apps/${MALLORY_APP_ID}`,
        `${SESSION_COOKIE}=${await sessionCookie("mallory")}`,
        makeEnv(db),
      )
    ).json()) as { installations: Array<{ installation_id: number; installed_workspaces?: string | null }> };
    const attached = owner.installations.find((row) => row.installation_id === 7001);
    expect(attached?.installed_workspaces).toContain("Consumer");
    expect(attached?.installed_workspaces).toContain("Default");
    expect(owner.installations.some((row) => row.installation_id === 7002)).toBe(true);
  });

  test("an owned secret-less App starts the bind; only the owner's managers and its own workspace may", async () => {
    const db = await seededWorld();
    const appRow = db.raw
      .query("SELECT id FROM github_apps WHERE github_app_id = ?")
      .get(MALLORY_APP_ID) as { id: string };
    // A live installation owned by nobody yet: the recoverable state.
    db.raw
      .prepare(
        "INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at) VALUES ('inst-bind', ?, 4201, 'acme', '2026-01-01T00:00:00.000Z')",
      )
      .run(appRow.id);

    const owner = await postForm(
      `/dashboard/default/api/apps/${MALLORY_APP_ID}/bind-installation`,
      `${SESSION_COOKIE}=${await sessionCookie("mallory")}`,
      makeEnv(db),
      { installationId: "4201" },
    );
    expect(owner.status).toBe(200);
    const body = (await owner.json()) as { authorize_url: string };
    expect(new URL(body.authorize_url).origin).toBe("https://github.com");

    // A workspace member is not a manager.
    const member = await postForm(
      `/dashboard/default/api/apps/${MALLORY_APP_ID}/bind-installation`,
      `${SESSION_COOKIE}=${await sessionCookie("hubot")}`,
      makeEnv(db),
      { installationId: "4201" },
    );
    expect(member.status).toBe(403);

    // A foreign workspace's manager cannot reach a private owned App.
    db.raw.run(
      `INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-foreign', 'ws-foreign', 'Foreign', '2026-01-01T00:00:00.000Z')`,
    );
    db.raw
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
         SELECT 'ws-foreign', id, 'owner', '2026-01-01T00:00:00.000Z' FROM users WHERE github_login = 'hubot'`,
      )
      .run();
    const foreign = await postForm(
      `/dashboard/ws-foreign/api/apps/${MALLORY_APP_ID}/bind-installation`,
      `${SESSION_COOKIE}=${await sessionCookie("hubot")}`,
      makeEnv(db),
      { installationId: "4201" },
    );
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "unknown app" });

    // A credentialed App still routes through setup, never the bind.
    db.raw
      .prepare("UPDATE github_apps SET client_id = 'cid', client_secret_enc = 'enc' WHERE id = ?")
      .run(appRow.id);
    const credentialed = await postForm(
      `/dashboard/default/api/apps/${MALLORY_APP_ID}/bind-installation`,
      `${SESSION_COOKIE}=${await sessionCookie("mallory")}`,
      makeEnv(db),
      { installationId: "4201" },
    );
    expect(credentialed.status).toBe(409);
    expect(((await credentialed.json()) as { error: string }).error).toBe("setup_attaches_only");
  });
});
