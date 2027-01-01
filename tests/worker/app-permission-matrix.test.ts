import { describe, expect, spyOn, test } from "bun:test";
import worker from "../../src/worker/index";
import { t } from "../../src/i18n";
import { syncSplitPair, createMigratedTestD1, seedTarget, type TestD1 } from "../store/helpers";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createAppConfigStore } from "../../src/dashboard/app-config-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import type { Env } from "../../src/worker/env";
import { sk, OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";
import { testAppPem } from "../helpers/rsa-key";

const SESSION_SECRET = ["test", "dashboard", "session", "secret", "32-bytes!"].join("-");
const TEST_KEY = Buffer.alloc(32, 7).toString("base64");
const PLAIN_KEY = sk("ant-matrix-9988");

async function keyIdOf(plainKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(plainKey));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
const PLAIN_KEY_ID = await keyIdOf(PLAIN_KEY);

const APP_ID = 1001;
const ROW_APP_ID = "app-matrix";
const TARGET_ID = "target-matrix";
const SHARED_BOT_ID = "bot-shared-matrix";
const SHARED_BOT_APP_ID = 1099;
const SHARED_INSTALLATION_ID = 1200;
const CREATE_BOT_ID = "bot-create-matrix";
const CREATE_BOT_APP_ID = 1098;
const SETTINGS = `/dashboard/default/review-bots/${ROW_APP_ID}/settings`;
const VERIFY = `/dashboard/default/api/review-bots/${ROW_APP_ID}/keys/verify`;
const USAGE = `/dashboard/default/api/review-bots/${ROW_APP_ID}/keys/usage`;

async function seededWorld(): Promise<TestD1> {
  const db = createMigratedTestD1();
  await createUser(db, { login: "octocat", role: "admin" });
  await createUser(db, { login: "mallory", role: "member" });
  await createUser(db, { login: "ada", role: "member" });
  await createUser(db, { login: "hubot", role: "member" });
  db.raw
    .prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
       SELECT 'default', id, CASE WHEN github_login = 'octocat' THEN 'owner' ELSE 'member' END,
              '2026-01-01T00:00:00.000Z'
       FROM users`,
    )
    .run();
  const id = ROW_APP_ID;
  const box = createSecretbox(TEST_KEY);
  await createReviewBotsStore(db).createApp({
    id,
    githubSlug: "mallorys-app",
    githubAppId: APP_ID,
    name: "mallorys-app",
    privateKeyEnc: await box.encryptSecret(await testAppPem(), `github_apps.private_key_enc:${id}`),
    webhookSecretEnc: await box.encryptSecret("test-webhook-secret", `github_apps.webhook_secret_enc:${id}`),
    createdBy: "mallory",
    workspaceId: "default",
    maxApps: null,
  });
  const targetId = seedTarget(db, id, { id: TARGET_ID, name: "mallorys-app" });
  await createReviewBotsStore(db).upsertPullRequest({
    appId: id,
    targetId,
    owner: "acme",
    repo: "widgets",
    prNumber: 131,
    title: "Add a thing",
    state: "open",
    headSha: "sha-1",
  });
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_by, created_at)
       VALUES ('ws-shared', 'ws-shared', 'Shared', 'octocat', datetime('now'))`,
    )
    .run();
  for (const [botId, githubAppId] of [
    [SHARED_BOT_ID, SHARED_BOT_APP_ID],
    [CREATE_BOT_ID, CREATE_BOT_APP_ID],
  ] as const) {
    db.raw.prepare(
      `INSERT INTO github_apps
           (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
            created_by, status, scope, shared_at, created_at, updated_at)
         VALUES (?, 'platform-app', ?, 'platform-app', 'enc', 'enc', 'octocat', 'active',
                 'shared', datetime('now'), datetime('now'), datetime('now'))`,
    )
    .run(botId, githubAppId);
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
    db.raw
      .prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES (?, 'ws-shared')")
      .run(botId);
  }
  db.raw
    .prepare(
      `INSERT INTO review_targets
         (id, workspace_id, app_id, name, created_by, created_at, updated_at)
       VALUES ('target-platform', 'default', ?, 'platform-app', 'octocat',
               datetime('now'), datetime('now'))`,
    )
    .run(SHARED_BOT_ID);
  db.raw
    .prepare(
      `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, removed_at)
       VALUES ('install-matrix', ?, ?, 'acme', '2026-01-01 00:00:00', NULL)`,
    )
    .run(SHARED_BOT_ID, SHARED_INSTALLATION_ID);
  return db;
}

function makeEnv(db: unknown): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} } as unknown as Env["IDEMPOTENCY_KV"],
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as Env;
}

async function postForm(
  path: string,
  login: string,
  env: Env,
  fields: Record<string, string>,
): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local${path}`, {
      method: "POST",
      headers: {
        Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields),
    }),
    env,
  );
}

function appStatus(db: TestD1, appId: number): string | null {
  const row = db.raw.query("SELECT status FROM github_apps WHERE github_app_id = ?").get(appId) as {
    status: string;
  } | null;
  return row?.status ?? null;
}

function reviewEnabled(db: TestD1, appId: number): number | null {
  const row = db.raw.query("SELECT review_enabled FROM github_apps WHERE github_app_id = ?").get(appId) as {
    review_enabled: number;
  } | null;
  return row?.review_enabled ?? null;
}

function rawCount(db: TestD1, table: string): number {
  const row = db.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return row.n;
}

const MUTABLE_APP_TABLES = [
  "bot_provider_keys",
  "bot_provider_models",
  "bot_model_config",
  "bot_model_chains",
  "bot_model_chain_seats",
  "bot_custom_providers",
] as const;

function expectZeroAppMutations(db: TestD1): void {
  expect(appStatus(db, APP_ID)).toBe("active");
  expect(reviewEnabled(db, APP_ID)).toBe(1);
  for (const table of MUTABLE_APP_TABLES) expect(rawCount(db, table), table).toBe(0);
  expect(rawCount(db, "review_targets")).toBe(2);
}

type MatrixRoute = {
  name: string;
  path: string;
  fields?: Record<string, string>;
  verifies?: boolean;
};

const MATRIX_ROUTES: MatrixRoute[] = [
  { name: "settings add-key", path: SETTINGS, fields: { op: "add-key", provider: "opencode", key: PLAIN_KEY }, verifies: true },
  { name: "settings save-chain (clear)", path: SETTINGS, fields: { op: "save-chain", model_chain: "" } },
  {
    name: "settings save-roles (clear)",
    path: SETTINGS,
    fields: {
      op: "save-roles",
      "role_mstar-review-seat": "",
      "role_code-reviewer": "",
      "role_fullstack-dev": "",
      "role_frontend-dev": "",
    },
  },
  { name: "settings add-chain", path: SETTINGS, fields: { op: "add-chain", name: "matrix", chain: "matrix-7b/good" } },
  { name: "settings remove-chain", path: SETTINGS, fields: { op: "remove-chain", name: "matrix" } },
  {
    name: "settings add-custom-provider",
    path: SETTINGS,
    fields: {
      op: "add-custom-provider",
      provider_id: "matrix-custom",
      base_url: "https://matrix.example.com/v1",
      api: "openai-completions",
      model_ids: "matrix-7b",
      key: PLAIN_KEY,
    },
    verifies: true,
  },
  {
    name: "settings add-template-provider",
    path: SETTINGS,
    fields: { op: "add-template-provider", template_id: "workers-ai", account_id: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d", key: PLAIN_KEY },
    verifies: true,
  },
  { name: "settings remove-custom-provider", path: SETTINGS, fields: { op: "remove-custom-provider", provider_id: "nope" } },
  { name: "keys/verify", path: VERIFY, fields: { provider: "opencode", key: PLAIN_KEY }, verifies: true },
  { name: "keys/usage", path: USAGE, fields: { provider: "zai", keyId: PLAIN_KEY_ID }, verifies: true },
  { name: "settings key/delete", path: `${SETTINGS}/key/delete`, fields: { provider: "zai", key_id: PLAIN_KEY_ID } },
  { name: "refresh-metadata", path: `/dashboard/default/api/apps/${APP_ID}/refresh-metadata` },
  {
    name: "bind-installation",
    path: `/dashboard/default/api/apps/${SHARED_BOT_APP_ID}/bind-installation`,
    fields: { installationId: String(SHARED_INSTALLATION_ID) },
  },
  { name: "disable", path: `/dashboard/default/apps/${APP_ID}/disable` },
  { name: "enable", path: `/dashboard/default/apps/${APP_ID}/enable` },
  { name: "delete", path: `/dashboard/default/apps/${APP_ID}/delete` },
];

const ACTORS = [
  { name: "workspace owner", login: "octocat", expected: 200 },
  { name: "plain member", login: "hubot", expected: 403 },
  { name: "creator of the App", login: "mallory", expected: 403 },
  { name: "creator of a different app", login: "ada", expected: 403 },
] as const;

describe("App write-route permission matrix (T1b, spec §2)", () => {
  test("matrix: anonymous (no session) × every App write route → 302 login, zero mutations", async () => {
    const db = await seededWorld();
    const env = makeEnv(db);
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      (async () => {
        throw new Error("deny path (anonymous) must never call fetch");
      }) as unknown as typeof fetch,
    );
    try {
      for (const route of MATRIX_ROUTES) {
        const res = await worker.fetch(
          new Request(`https://worker.local${route.path}`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams(route.fields ?? {}),
          }),
          env,
        );
        expect(res.status, `anonymous × ${route.name}`).toBe(302);
        expect(res.headers.get("Location"), `anonymous × ${route.name}`).toBe("/dashboard/login");
      }
    } finally {
      fetchSpy.mockRestore();
    }
    expectZeroAppMutations(db);
  });

  for (const actor of ACTORS) {
    test(`matrix: ${actor.name} (${actor.login}) × every App write route → ${actor.expected}`, async () => {
      const db = await seededWorld();
      const env = makeEnv(db);
      const allowed = actor.expected === 200;
      if (allowed) {
        // The usage/delete rows probe a stored key, so seed one under a
        // provider whose usage probe exists (zai). Denied/anonymous runs keep
        // the pristine DB for the zero-mutation assertion.
        await createAppConfigStore(db, TEST_KEY).addProviderKey(
          { botId: ROW_APP_ID, workspaceId: "default", role: "owner" },
          ROW_APP_ID,
          "zai",
          PLAIN_KEY,
        );
      }
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
        (async (input: unknown) => {
          const allowedUrl = String(input);
          if (!allowed) {
            throw new Error(`deny path (${actor.login}) must never call fetch`);
          }
          return new Response(
            JSON.stringify(
              allowedUrl === "https://api.github.com/app"
                ? { name: "mallorys-app", html_url: "https://github.com/apps/mallorys-app", slug: "mallorys-app" }
                : { data: [{ id: "claude-sonnet-4-6" }] },
            ),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }) as unknown as typeof fetch,
      );
      try {
        for (const route of MATRIX_ROUTES) {
          const res = await postForm(route.path, actor.login, env, route.fields ?? {});
          expect(res.status, `${actor.name} × ${route.name}`).toBe(actor.expected);
          if (!allowed && route.name === "disable") {
            expect(await res.text(), `${actor.name} × disable copy`).toContain(
              "restricted to dashboard admins",
            );
          }
        }
      } finally {
        fetchSpy.mockRestore();
      }
      if (allowed) {
        expect(
          db.raw.query("SELECT COUNT(*) AS n FROM bot_provider_keys WHERE provider = 'zai'").get(),
        ).toEqual({ n: 0 });
        expect(rawCount(db, "bot_provider_keys")).toBe(1);
      } else {
        expectZeroAppMutations(db);
      }
    });
  }
});

describe("App detail read-face permission matrix (settings JSON)", () => {
  const FACE = `/dashboard/default/api/review-bots/${ROW_APP_ID}/settings`;

  async function getFace(login: string, env: Env): Promise<Response> {
    return worker.fetch(
      new Request(`https://worker.local${FACE}`, {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}` },
      }),
      env,
    );
  }

  test("non-manager (other member) → exactly the identity-only payload", async () => {
    const db = await seededWorld();
    const res = await getFace("hubot", makeEnv(db));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    const body = (await res.json()) as {
      can_manage: unknown;
      can_edit_chain: unknown;
      workspace_id: unknown;
      target_id: unknown;
      app: Record<string, unknown>;
    };
    expect(Object.keys(body).sort()).toEqual([
      "app",
      "blocked",
      "blocked_reason",
      "can_edit_chain",
      "can_manage",
      "client_secret_configured",
      "client_secret_github_app_id",
      "client_secret_settable",
      "target_id",
      "viewer_relation",
      "workspace_id",
    ]);
    // A bot route serves no App chain: the key must be present and false.
    expect(body.can_edit_chain).toBe(false);
    expect(body.workspace_id).toBe("default");
    const target = db.raw
      .prepare(
        "SELECT t.id FROM review_targets t JOIN github_apps b ON b.id = t.app_id WHERE b.github_app_id = ?",
      )
      .get(APP_ID) as { id: string };
    expect(body.target_id).toBe(target.id);
    expect(body.can_manage).toBe(false);
    expect(Object.keys(body.app).sort()).toEqual([
      "created_at",
      "created_by",
      "github_app_id",
      "github_avatar_url",
      "github_description",
      "github_html_url",
      "github_metadata_synced_at",
      "github_name",
      "github_slug",
      "id",
      "review_enabled",
      "status",
    ]);
    // F2: App identity is null on the bot-config payload.
    expect(body.app.github_app_id).toBeNull();
    expect(body.app.github_slug).toBeNull();
    expect(typeof body.app.id).toBe("string");
    expect(body.app.created_by).toBeNull();
    expect(typeof body.app.created_at).toBe("string");
    expect(JSON.stringify(body)).not.toContain("installations");
    expect(JSON.stringify(body)).not.toContain("deliveries");
    expect(JSON.stringify(body)).not.toContain("sandbox_image_id");
    expect(JSON.stringify(body)).not.toContain("review_trigger_mode");
    expect(JSON.stringify(body)).not.toContain("last_webhook_at");
    expect(JSON.stringify(body)).not.toContain("private_key_enc");
  });

  for (const actor of [ACTORS[0]] as const) {
    test(`manager (${actor.name}) → unchanged base+health shape`, async () => {
      const res = await getFace(actor.login, makeEnv(await seededWorld()));
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        can_manage: boolean;
        app: Record<string, unknown>;
        installations: unknown[];
        delivery_summary: { rejected24h: number };
        deliveries?: unknown;
        keys?: unknown;
      };
      expect(body.can_manage).toBe(true);
      expect(body.app.sandbox_image_id).toBe("omp");
      expect(body.app).toHaveProperty("last_webhook_at");
      expect(body.app).toHaveProperty("review_trigger_mode");
      expect(body.installations).toEqual([]);
      expect(body.deliveries).toBeUndefined();
      expect(body.delivery_summary.rejected24h).toBe(0);
      expect(body.keys).toEqual([]);
    });
  }

  test("unknown App id → 404", async () => {
    const res = await worker.fetch(
      new Request("https://worker.local/dashboard/default/api/review-bots/9999/settings", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue("hubot", null, SESSION_SECRET)}` },
      }),
      makeEnv(await seededWorld()),
    );
    expect(res.status).toBe(404);
  });

  for (const alias of ["0x1f", "1e3", "0x3e9", "1.001e3", "+1001"]) {
    test(`App-id segment spelled ${alias} → 404 (not an alias)`, async () => {
      const res = await worker.fetch(
        new Request(`https://worker.local/dashboard/default/api/review-bots/${alias}/settings`, {
          headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue("hubot", null, SESSION_SECRET)}` },
        }),
        makeEnv(await seededWorld()),
      );
      expect(res.status).toBe(404);
    });
  }
});

describe("Bot settings read-face permission matrix", () => {
  const FACE = `/dashboard/default/api/review-bots/${ROW_APP_ID}/bot`;

  async function getFace(login: string, env: Env): Promise<Response> {
    return worker.fetch(
      new Request(`https://worker.local${FACE}`, {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}` },
      }),
      env,
    );
  }

  test("workspace owner → 200, can_manage true", async () => {
    const res = await getFace("octocat", makeEnv(await seededWorld()));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { can_manage: unknown };
    expect(body.can_manage).toBe(true);
  });

  test("plain member → 200 with the same sections, can_manage false", async () => {
    const res = await getFace("hubot", makeEnv(await seededWorld()));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { can_manage: unknown; keys: unknown; installations: unknown };
    expect(body.can_manage).toBe(false);
    expect(body.keys).toEqual([]);
    expect(body.installations).toEqual([]);
  });

  test("unknown App id → 404", async () => {
    const res = await worker.fetch(
      new Request("https://worker.local/dashboard/default/api/review-bots/9999/bot", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue("hubot", null, SESSION_SECRET)}` },
      }),
      makeEnv(await seededWorld()),
    );
    expect(res.status).toBe(404);
  });
});

describe("Target pull-request ledger read-face permission matrix", () => {
  const LIST = `/dashboard/default/api/targets/${TARGET_ID}/pull-requests`;
  const DETAIL = `${LIST}/acme/widgets/131`;

  async function getFace(path: string, login: string, env: Env): Promise<Response> {
    return worker.fetch(
      new Request(`https://worker.local${path}`, {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}` },
      }),
      env,
    );
  }

  for (const path of [LIST, DETAIL]) {
    test(`${path}: anonymous → 302 login`, async () => {
      const res = await worker.fetch(new Request(`https://worker.local${path}`), makeEnv(await seededWorld()));
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("/dashboard/login");
    });

    for (const actor of ACTORS) {
      test(`${path}: ${actor.name} (${actor.login}) → ${actor.expected}`, async () => {
        const res = await getFace(path, actor.login, makeEnv(await seededWorld()));
        expect(res.status).toBe(actor.expected);
        if (actor.expected === 403) {
          expect(await res.json()).toEqual(
            path === DETAIL
              ? { error: "forbidden", can_use_comment_trigger: false }
              : { error: "forbidden" },
          );
        }
      });
    }

    test(`${path}: deny answers are not cacheable`, async () => {
      const res = await getFace(path, "hubot", makeEnv(await seededWorld()));
      expect(res.status).toBe(403);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    });
  }

  test("detail: unknown PR number → 404 for a manager, also not cacheable", async () => {
    const res = await getFace(`${LIST}/acme/widgets/999`, "octocat", makeEnv(await seededWorld()));
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });
});

describe("Target insights read-face permission matrix", () => {
  const FACE = `/dashboard/default/api/targets/${TARGET_ID}/insights/summary`;

  async function getFace(login: string, env: Env): Promise<Response> {
    return worker.fetch(
      new Request(`https://worker.local${FACE}`, {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}` },
      }),
      env,
    );
  }

  test("anonymous (no session) → 302 login", async () => {
    const res = await worker.fetch(new Request(`https://worker.local${FACE}`), makeEnv(await seededWorld()));
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/dashboard/login");
  });

  for (const actor of ACTORS) {
    test(`read face: ${actor.name} (${actor.login}) → ${actor.expected}`, async () => {
      const res = await getFace(actor.login, makeEnv(await seededWorld()));
      expect(res.status).toBe(actor.expected);
      if (actor.expected !== 200) {
        const body = (await res.json()) as { error?: string };
        expect(body.error).toBeDefined();
      } else {
        expect(res.headers.get("Content-Type")).toContain("application/json");
      }
    });
  }

  test("read face: unknown target id → 404 for a manager", async () => {
    const db = await seededWorld();
    const res = await worker.fetch(
      new Request("https://worker.local/dashboard/default/api/targets/no-such-target/insights/summary", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue("octocat", null, SESSION_SECRET)}` },
      }),
      makeEnv(db),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });

  test("read face: the manager 403 is not cacheable", async () => {
    const denied = await getFace("hubot", makeEnv(await seededWorld()));
    expect(denied.status).toBe(403);
    expect(denied.headers.get("Cache-Control")).toBe("private, no-store");
  });

  test("read face: a malformed window 400 is not cacheable", async () => {
    const res = await worker.fetch(
      new Request(`https://worker.local${FACE}?window=abc`, {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue("octocat", null, SESSION_SECRET)}` },
      }),
      makeEnv(await seededWorld()),
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });
});

describe("App delete and unshare guards (route mapping)", () => {
  async function guardWorld(
    apps: Array<{ rowId: string; githubAppId: number; scope?: "owned" | "shared" }>,
    officialDefault: string | null = null,
  ): Promise<{ db: TestD1; env: Env }> {
    const db = createMigratedTestD1();
    await createUser(db, { login: "octocat", role: "admin" });
    db.raw
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
         SELECT 'default', id, 'owner', '2026-01-01T00:00:00.000Z' FROM users`,
      )
      .run();
    for (const app of apps) {
      const scope = app.scope ?? "owned";
      db.raw
        .prepare(
          `INSERT INTO github_apps
             (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
              created_by, status, scope, shared_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'enc', 'enc', 'octocat', 'active', ?, ?, datetime('now'), datetime('now'))`,
        )
        .run(app.rowId, app.rowId, app.githubAppId, app.rowId, scope, scope === "shared" ? "2026-01-01T00:00:00.000Z" : null);
      syncSplitPair(db);
      db.raw.prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES (?, 'default')").run(app.rowId);
      db.raw.prepare("UPDATE review_bots SET scope = ? WHERE id = ?").run(scope, app.rowId);
    }
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.official_workspace_id', 'default', '2026-01-01T00:00:00.000Z', 'fixture')
         ON CONFLICT(key) DO UPDATE SET value = 'default'`,
      )
      .run();
    if (officialDefault !== null) {
      db.raw.prepare("UPDATE workspaces SET default_app_id = ? WHERE id = 'default'").run(officialDefault);
    }
    return { db, env: makeEnv(db) };
  }

  async function postJson(path: string, method: "POST" | "PATCH", body: unknown, env: Env): Promise<Response> {
    return worker.fetch(
      new Request(`https://worker.local${path}`, {
        method,
        headers: {
          Cookie: `${SESSION_COOKIE}=${await createSessionValue("octocat", null, SESSION_SECRET)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      env,
    );
  }

  test("deleting the workspace's last App is a keyed 409 and deletes nothing", async () => {
    const { db, env } = await guardWorld([{ rowId: "app-only", githubAppId: 7301 }]);

    const res = await postJson("/dashboard/default/apps/7301/delete", "POST", {}, env);
    expect(res.status).toBe(409);
    expect((await res.json()) as { key: string }).toMatchObject({ key: "settings.deleteRefusedLastApp" });
    expect(db.raw.query("SELECT deleted_at FROM github_apps WHERE id = 'app-only'").get()).toEqual({
      deleted_at: null,
    });
  });

  test("deleting the official workspace's default App is a keyed 409", async () => {
    const { db, env } = await guardWorld(
      [
        { rowId: "app-platform", githubAppId: 7302, scope: "shared" },
        { rowId: "app-second", githubAppId: 7303 },
      ],
      "app-platform",
    );

    const res = await postJson("/dashboard/default/apps/7302/delete", "POST", {}, env);
    expect(res.status).toBe(409);
    expect((await res.json()) as { key: string }).toMatchObject({
      key: "settings.deleteRefusedOfficialDefault",
    });
    expect(db.raw.query("SELECT deleted_at FROM github_apps WHERE id = 'app-platform'").get()).toEqual({
      deleted_at: null,
    });
  });

  test("disabling the official workspace's default App is a keyed 409 and leaves it active", async () => {
    const { db, env } = await guardWorld(
      [
        { rowId: "app-platform", githubAppId: 7302, scope: "shared" },
        { rowId: "app-second", githubAppId: 7303 },
      ],
      "app-platform",
    );

    const res = await postJson("/dashboard/default/apps/7302/disable", "POST", {}, env);
    expect(res.status).toBe(409);
    expect((await res.json()) as { key: string }).toMatchObject({
      key: "settings.disableRefusedOfficialDefault",
    });
    expect(db.raw.query("SELECT status FROM github_apps WHERE id = 'app-platform'").get()).toEqual({
      status: "active",
    });
  });

  test("a delete whose App disappears between the route's lookup and the store's update is the unknown-App 404", async () => {
    const { db } = await guardWorld([
      { rowId: "app-raced", githubAppId: 7306 },
      { rowId: "app-raced-keeper", githubAppId: 7307 },
    ]);
    // The scoped lookup the route makes still sees the App; another request
    // deletes it before the store's own UPDATE runs. The wrapper fires on the
    // delete UPDATE itself, so the race is deterministic.
    let raced = false;
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (query: string) => {
          if (!raced && query.startsWith("UPDATE github_apps SET deleted_at")) {
            raced = true;
            db.raw
              .prepare("UPDATE github_apps SET deleted_at = '2026-01-01 00:00:00' WHERE id = 'app-raced'")
              .run();
          }
          return target.prepare(query);
        };
      },
    }) as TestD1;

    const res = await postJson(
      "/dashboard/default/apps/7306/delete",
      "POST",
      {},
      makeEnv(racing),
    );
    expect(raced).toBe(true);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("unknown app");
  });

  test("unsharing the official default App is a keyed 409 and writes no audit row", async () => {
    const { db, env } = await guardWorld(
      [
        { rowId: "app-platform", githubAppId: 7304, scope: "shared" },
        { rowId: "app-second", githubAppId: 7305 },
      ],
      "app-platform",
    );

    const res = await postJson("/dashboard/default/api/apps/7304/scope", "PATCH", { scope: "owned", confirm: true }, env);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("default App");
    expect(db.raw.query("SELECT scope FROM github_apps WHERE id = 'app-platform'").get()).toEqual({
      scope: "shared",
    });
    expect(rawCount(db, "platform_audit_events")).toBe(0);
  });
});

describe("default App read block and PATCH write (route mapping)", () => {
  type AppSeed = { rowId: string; githubAppId: number; scope?: "owned" | "shared" };
  const APPS_FACE = "/dashboard/default/api/apps";
  const WRITE_FACE = "/dashboard/default/api/default-app";

  async function defaultAppWorld(input: {
    apps: AppSeed[];
    stored?: string | null;
    mode?: "saas" | "self-hosted";
  }): Promise<{ db: TestD1; env: Env }> {
    const db = createMigratedTestD1();
    await createUser(db, { login: "octocat", role: "admin" });
    await createUser(db, { login: "hubot", role: "member" });
    db.raw
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
         SELECT 'default', id, CASE WHEN github_login = 'octocat' THEN 'owner' ELSE 'member' END,
                '2026-01-01T00:00:00.000Z'
         FROM users`,
      )
      .run();
    for (const app of input.apps) {
      const scope = app.scope ?? "owned";
      db.raw
        .prepare(
          `INSERT INTO github_apps
             (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
              created_by, status, scope, shared_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'enc', 'enc', 'octocat', 'active', ?, ?, datetime('now'), datetime('now'))`,
        )
        .run(app.rowId, app.rowId, app.githubAppId, app.rowId, scope, scope === "shared" ? "2026-01-01T00:00:00.000Z" : null);
      syncSplitPair(db);
      db.raw.prepare("UPDATE review_bots SET scope = ? WHERE id = ?").run(scope, app.rowId);
    }
    // This workspace is the official one: its stored default is the platform App.
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.official_workspace_id', 'default', '2026-01-01T00:00:00.000Z', 'fixture')
         ON CONFLICT(key) DO UPDATE SET value = 'default'`,
      )
      .run();
    if (input.stored !== undefined) {
      db.raw.prepare("UPDATE workspaces SET default_app_id = ? WHERE id = 'default'").run(input.stored);
    }
    const env = makeEnv(db);
    return { db, env: input.mode === undefined ? env : { ...env, DEPLOYMENT_MODE: input.mode } };
  }

  async function sessionFetch(
    path: string,
    method: "GET" | "PATCH",
    login: string,
    env: Env,
    body?: unknown,
  ): Promise<Response> {
    return worker.fetch(
      new Request(`https://worker.local${path}`, {
        method,
        headers: {
          Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    );
  }

  function storedDefault(db: TestD1): string | null {
    const row = db.raw.query("SELECT default_app_id FROM workspaces WHERE id = 'default'").get() as {
      default_app_id: string | null;
    };
    return row.default_app_id;
  }

  test("GET /api/apps carries default_app: the resolved App and the platform App beside it", async () => {
    const { env } = await defaultAppWorld({
      apps: [
        { rowId: "app-first", githubAppId: 8101 },
        { rowId: "app-second", githubAppId: 8102, scope: "shared" },
      ],
      stored: "app-second",
    });

    const res = await sessionFetch(APPS_FACE, "GET", "octocat", env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      default_app: unknown;
      apps: Array<{ bot_id: string; scope: string }>;
    };
    expect(body.default_app).toEqual({
      bot_id: "app-second",
      github_app_id: 8102,
      official_workspace: true,
      platform_app: { id: "app-second", github_app_id: 8102, name: "app-second", slug: "app-second", installed: true },
    });
    expect(body.apps.map((row) => ({ bot_id: row.bot_id, scope: row.scope }))).toEqual([
      { bot_id: "app-first", scope: "owned" },
      { bot_id: "app-second", scope: "shared" },
    ]);
  });

  test("GET /api/apps reports official_workspace: false for a non-official workspace", async () => {
    const { db, env } = await defaultAppWorld({
      apps: [{ rowId: "app-first", githubAppId: 8101 }],
    });
    db.raw.prepare("DELETE FROM review_runtime_settings WHERE key = 'platform.official_workspace_id'").run();

    const res = await sessionFetch(APPS_FACE, "GET", "octocat", env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { default_app: unknown };
    expect(body.default_app).toEqual({
      bot_id: "app-first",
      github_app_id: 8101,
      official_workspace: false,
      platform_app: null,
    });
  });

  test("a stale stored default is reported as the oldest visible App", async () => {
    const { db, env } = await defaultAppWorld({
      apps: [
        { rowId: "app-first", githubAppId: 8101 },
        { rowId: "app-vanished", githubAppId: 8102 },
      ],
    });
    // The stored id still passes the column's foreign key, but the App is gone.
    db.raw
      .prepare("UPDATE github_apps SET deleted_at = '2026-02-01 00:00:00' WHERE id = 'app-vanished'")
      .run();
    db.raw
      .prepare("UPDATE workspaces SET default_app_id = 'app-vanished' WHERE id = 'default'")
      .run();

    const res = await sessionFetch(APPS_FACE, "GET", "octocat", env);
    const body = (await res.json()) as { default_app: unknown };
    expect(body.default_app).toEqual({
      bot_id: "app-first",
      github_app_id: 8101,
      official_workspace: true,
      platform_app: null,
    });
  });

  test("a member gets 403 on the write and nothing is stored", async () => {
    const { db, env } = await defaultAppWorld({ apps: [{ rowId: "app-first", githubAppId: 8101 }] });

    const res = await sessionFetch(WRITE_FACE, "PATCH", "hubot", env, { bot_id: "app-first" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
    expect(storedDefault(db)).toBeNull();
  });

  test("the Free plan answers the keyed plan refusal", async () => {
    const { db, env } = await defaultAppWorld({
      apps: [{ rowId: "app-first", githubAppId: 8101 }],
      mode: "saas",
    });

    const res = await sessionFetch(WRITE_FACE, "PATCH", "octocat", env, { bot_id: "app-first" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { key: string }).key).toBe("apps.defaultApp.planFixed");
    expect(storedDefault(db)).toBeNull();
  });

  test("a successful write answers the re-resolved block", async () => {
    const { db, env } = await defaultAppWorld({
      apps: [
        { rowId: "app-first", githubAppId: 8101 },
        { rowId: "app-second", githubAppId: 8102, scope: "shared" },
      ],
    });

    const res = await sessionFetch(WRITE_FACE, "PATCH", "octocat", env, { bot_id: "app-second" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { default_app: unknown }).default_app).toEqual({
      bot_id: "app-second",
      github_app_id: 8102,
      official_workspace: true,
      platform_app: { id: "app-second", github_app_id: 8102, name: "app-second", slug: "app-second", installed: true },
    });
    expect(storedDefault(db)).toBe("app-second");
  });

  test("an App outside the visible set answers the keyed 404", async () => {
    const { db, env } = await defaultAppWorld({ apps: [{ rowId: "app-first", githubAppId: 8101 }] });

    const res = await sessionFetch(WRITE_FACE, "PATCH", "octocat", env, { bot_id: "app-elsewhere" });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { key: string }).key).toBe("apps.defaultApp.notVisible");
    expect(storedDefault(db)).toBeNull();
  });

  test("an unshared official-workspace App answers the keyed share refusal", async () => {
    const { db, env } = await defaultAppWorld({
      apps: [{ rowId: "app-platform", githubAppId: 8103 }],
      stored: "app-platform",
    });

    const res = await sessionFetch(WRITE_FACE, "PATCH", "octocat", env, { bot_id: "app-platform" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { key: string }).key).toBe("apps.defaultApp.officialNotShared");
    expect(storedDefault(db)).toBe("app-platform");
  });

  test("a disabled official App answers the keyed enable refusal", async () => {
    const { db, env } = await defaultAppWorld({
      apps: [{ rowId: "app-platform", githubAppId: 8104, scope: "shared" }],
      stored: "app-platform",
    });
    db.raw.prepare("UPDATE github_apps SET status = 'disabled' WHERE id = 'app-platform'").run();

    const res = await sessionFetch(WRITE_FACE, "PATCH", "octocat", env, { bot_id: "app-platform" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { key: string }).key).toBe("apps.defaultApp.officialDisabled");
    expect(storedDefault(db)).toBe("app-platform");
  });

  test("a malformed body is the keyed 400", async () => {
    const { env } = await defaultAppWorld({ apps: [{ rowId: "app-first", githubAppId: 8101 }] });

    const res = await sessionFetch(WRITE_FACE, "PATCH", "octocat", env, { app: "app-first" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { key: string }).key).toBe("apps.defaultApp.invalid");
  });
});

describe("App creation plan and cap entry (route mapping)", () => {
  test.each([
    ["Free owner", "free", "owner", 2, 403],
    ["Pro member", "pro", "member", 2, 403],
    ["Pro owner below cap", "pro", "owner", 2, 200],
    ["Pro admin below cap", "pro", "admin", 2, 200],
    ["Pro owner at cap", "pro", "owner", 1, 409],
  ] as const)("%s respects creation permission without contacting GitHub", async (_name, plan, role, cap, status) => {
    const db = await seededWorld();
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("no outbound creation request"));
    try {
      db.raw.prepare("UPDATE workspace_members SET role = ? WHERE user_id = (SELECT id FROM users WHERE github_login = 'octocat')").run(role);
      if (plan === "pro") db.raw.run(`INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
        VALUES ('default', 'pro', 'active', datetime('now'), datetime('now'), '2099-01-01T00:00:00.000Z')`);
      db.raw.prepare(`INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
        VALUES ('platform.pro_app_limit', ?, datetime('now'), 'fixture')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(cap));
      const before = rawCount(db, "github_apps");
      const response = await postForm("/dashboard/default/manifest/start", "octocat", { ...makeEnv(db), DEPLOYMENT_MODE: "saas" }, {});
      expect(response.status).toBe(status);
      const html = await response.text();
      if (status === 200) {
        expect(html).toContain("https://github.com/settings/apps/new");
        expect(response.headers.getSetCookie().length).toBeGreaterThan(0);
      } else {
        expect(html).not.toContain("https://github.com/settings/apps/new");
        expect(response.headers.getSetCookie()).toEqual([]);
        if (plan === "free") expect(html).toContain(t("en", "manifest.error.appPlanRefuses").replaceAll("'", "&#39;"));
        if (status === 409) expect(html).toContain(t("en", "manifest.error.appCapReached", { limit: cap }).replaceAll("'", "&#39;"));
      }
      expect(rawCount(db, "github_apps")).toBe(before);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); db.raw.close(); }
  });
});

describe("Free add-repository gate (route mapping)", () => {
  const TARGETS_FACE = "/dashboard/default/api/targets";
  const PLATFORM_APP = "app-platform";
  const OTHER_APP = "app-other";

  type PlatformState = "installed" | "not_installed" | "unavailable";

  /**
   * `default` owns `app-other`; the platform App is a shared App the official
   * workspace stores. Only the "installed" world maps that App to `default`,
   * which is the one fact visibility is read from.
   */
  async function gateWorld(input: {
    platform: PlatformState;
    plan?: "free" | "pro";
  }): Promise<{ db: TestD1; env: Env }> {
    const db = createMigratedTestD1();
    await createUser(db, { login: "octocat", role: "admin" });
    db.raw
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
         SELECT 'default', id, 'owner', '2026-01-01T00:00:00.000Z' FROM users`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_by, created_at)
         VALUES ('ws-official', 'ws-official', 'Official', 'octocat', datetime('now'))`,
      )
      .run();
    for (const [rowId, githubAppId, scope] of [
      [PLATFORM_APP, 8103, "shared"],
      [OTHER_APP, 8104, "owned"],
    ] as const) {
      db.raw
        .prepare(
          `INSERT INTO github_apps
             (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
              created_by, status, scope, shared_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'enc', 'enc', 'octocat', 'active', ?, ?, datetime('now'), datetime('now'))`,
        )
        .run(rowId, rowId, githubAppId, rowId, scope, scope === "shared" ? "2026-01-01T00:00:00.000Z" : null);
      // The split pair maps unowned App rows to 'default'; the platform App is
      // installed here only when this workspace is the official one, so its
      // mapping is written first and the split pair leaves it alone.
      if (rowId === PLATFORM_APP && input.platform !== "installed") {
        db.raw
          .prepare("INSERT OR IGNORE INTO app_workspaces (app_id, workspace_id) VALUES (?, 'ws-official')")
          .run(rowId);
      }
      syncSplitPair(db);
    }
    if (input.platform !== "unavailable") {
      const official = input.platform === "installed" ? "default" : "ws-official";
      db.raw
        .prepare(
          `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
           VALUES ('platform.official_workspace_id', ?, '2026-01-01T00:00:00.000Z', 'fixture')
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(official);
      db.raw.prepare("UPDATE workspaces SET default_app_id = ? WHERE id = ?").run(PLATFORM_APP, official);
    }
    if (input.plan === "pro") {
      db.raw
        .prepare(
          `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
           VALUES ('default', 'pro', 'active', datetime('now'), datetime('now'), '2099-01-01T00:00:00.000Z')
           ON CONFLICT(workspace_id) DO UPDATE SET plan_id = 'pro', status = 'active', current_period_end = excluded.current_period_end`,
        )
        .run();
    }
    return { db, env: { ...makeEnv(db), DEPLOYMENT_MODE: "saas" } };
  }

  async function postTargets(login: string, env: Env, botId: string): Promise<Response> {
    return worker.fetch(
      new Request(`https://worker.local${TARGETS_FACE}`, {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          bot_id: botId,
          repositories: [{ repo_id: 501, owner: "acme", name: "api" }],
        }),
      }),
      env,
    );
  }

  test("Free naming another App is refused platform_app_required", async () => {
    const { db, env } = await gateWorld({ platform: "installed" });

    const res = await postTargets("octocat", env, OTHER_APP);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "platform_app_required" });
    expect(rawCount(db, "review_targets")).toBe(0);
  });

  test("Free without the platform App installed is refused platform_app_not_installed", async () => {
    const { env } = await gateWorld({ platform: "not_installed" });

    const res = await postTargets("octocat", env, OTHER_APP);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "platform_app_not_installed" });
  });

  test("Free naming the uninstalled platform App gets the platform verdict, not a 404", async () => {
    const { env } = await gateWorld({ platform: "not_installed" });

    const res = await postTargets("octocat", env, PLATFORM_APP);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "platform_app_not_installed" });
  });

  test("Free with no platform App at all is refused platform_app_unavailable", async () => {
    const { env } = await gateWorld({ platform: "unavailable" });

    const res = await postTargets("octocat", env, OTHER_APP);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "platform_app_unavailable" });
  });

  test("Free naming the platform App passes the gate", async () => {
    const { env } = await gateWorld({ platform: "installed" });

    // Past the gate the route answers from the App's installation facts, which
    // the fixture leaves empty: the repository is unknown to the walk. A gate
    // refusal is a `platform_app_*` 409, so this 400 proves the gate passed.
    const res = await postTargets("octocat", env, PLATFORM_APP);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "repository_not_installed", repo_ids: [501] });
  });

  test("Pro is unaffected by the platform-App conditions", async () => {
    const { env } = await gateWorld({ platform: "not_installed", plan: "pro" });

    const res = await postTargets("octocat", env, OTHER_APP);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "repository_not_installed", repo_ids: [501] });
  });
});
