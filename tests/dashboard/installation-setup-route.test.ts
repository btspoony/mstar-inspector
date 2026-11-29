/**
 * The GitHub setup URL (`{origin}/setup/{workspaceId}/{appId}`) is where a
 * fresh install lands. GitHub supplies an untrusted `installation_id`; the
 * route decides and hands the claim to the existing OAuth step-up, so nothing
 * is written here — every refusal must leave `github_app_installations`
 * byte-identical.
 */
import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue, verifyValue } from "../../src/dashboard/session";
import { setMaintenanceMode } from "../../src/dashboard/runtime-config-store";
import { createMigratedTestD1, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "setup", "route", "session", "secret", "32"].join("-");
const OWNER = "ws-setup-owner";
const OTHER = "ws-setup-other";
const APP = "app-setup";
const GITHUB_APP_ID = 9601;
const INSTALLATION = 6101;
const BIND_COOKIE = "__Host-mstar-bind-state";
const TEST_KEY = Buffer.alloc(32, 13).toString("base64");

function makeEnv(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as unknown as Env;
}

function seedWorkspace(db: TestD1, id: string): void {
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', ?)")
    .run(id, id, id, "2026-01-01T00:00:00.000Z");
}

async function seedApp(db: TestD1, workspaceId: string, scope: "owned" | "shared" = "owned"): Promise<void> {
  const pem = await createSecretbox(TEST_KEY).encryptSecret(
    await testAppPem(),
    `github_apps.private_key_enc:${APP}`,
  );
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, scope, shared_at, created_at, updated_at)
       VALUES (?, 'setup-app', ?, 'setup-app', ?, 'enc', 'x', 'active', ?, ?, ?, ?)`,
    )
    .run(
      APP,
      GITHUB_APP_ID,
      pem,
      scope,
      scope === "shared" ? "2026-01-01T00:00:00.000Z" : null,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(APP, workspaceId);
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, multiplier, scope, shared_at, created_at, updated_at)
       VALUES (?, ?, 'setup-app', 1, ?, ?, ?, ?)`,
    )
    .run(
      APP,
      workspaceId,
      scope,
      scope === "shared" ? "2026-01-01T00:00:00.000Z" : null,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );
  db.raw
    .prepare(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
       VALUES (?, ?, '2026-01-01T00:00:00.000Z')`,
    )
    .run(APP, workspaceId);
  db.raw
    .prepare(
      `INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
       VALUES (?, ?, 1, ?)`,
    )
    .run(APP, workspaceId, APP);
}

function seedInstallation(
  db: TestD1,
  options: { boundTo?: string | null; removed?: boolean } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO github_app_installations
         (id, app_id, installation_id, account_login, seen_at, removed_at, bound_workspace_id)
       VALUES (?, ?, ?, 'acme-org', ?, ?, ?)`,
    )
    .run(
      crypto.randomUUID(),
      APP,
      INSTALLATION,
      "2026-01-01T00:00:00.000Z",
      options.removed === true ? "2026-01-02T00:00:00.000Z" : null,
      options.boundTo ?? null,
    );
}

async function world(
  options: { scope?: "owned" | "shared"; boundTo?: string | null; removed?: boolean } = {},
): Promise<TestD1> {
  const db = createMigratedTestD1();
  seedWorkspace(db, OWNER);
  seedWorkspace(db, OTHER);
  seedWorkspaceMember(db, OWNER, "alice", "owner");
  seedWorkspaceMember(db, OTHER, "bob", "owner");
  await seedApp(db, OWNER, options.scope ?? "owned");
  seedInstallation(db, options);
  return db;
}

async function call(db: TestD1, path: string, login: string | null): Promise<Response> {
  const headers: Record<string, string> = {};
  if (login !== null) {
    headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  }
  return worker.fetch(new Request(`https://worker.local${path}`, { headers }), makeEnv(db));
}

const setupPath = (workspace: string, installationId: number | string = INSTALLATION): string =>
  `/setup/${workspace}/${APP}?installation_id=${installationId}`;

/**
 * Every table a refused setup visit must leave untouched. The route only
 * reads; the claim is `completeInstallationBind`'s write, so a refusal that
 * changed any of these three is a regression the count alone would hide.
 */
const written = (db: TestD1): string =>
  JSON.stringify({
    installations: db.raw
      .query(
        `SELECT app_id, installation_id, bound_workspace_id, removed_at
           FROM github_app_installations ORDER BY app_id, installation_id`,
      )
      .all(),
    installStates: db.raw
      .query("SELECT github_app_id, workspace_id FROM app_installations ORDER BY github_app_id, workspace_id")
      .all(),
    installChain: db.raw
      .query(
        "SELECT github_app_id, workspace_id, position, bot_id FROM app_install_bots ORDER BY github_app_id, workspace_id, position",
      )
      .all(),
  });

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("GET /setup/{workspaceId}/{appId}", () => {
  test("a malformed installation_id answers 400 and writes nothing", async () => {
    const db = await world();
    const before = written(db);
    for (const bad of ["", "abc", "0", "-1", "1.5", "99999999999999999999"]) {
      const res = await call(db, setupPath(OWNER, bad), "alice");
      expect(res.status, bad).toBe(400);
      expect(res.headers.get("content-type")).toContain("text/html");
    }
    expect(written(db)).toBe(before);
  });

  test("an unknown App, an unknown workspace and a workspace mismatch all answer 404", async () => {
    const db = await world();
    const before = written(db);
    const unknownApp = `/setup/${OWNER}/app-missing?installation_id=${INSTALLATION}`;
    const unknownWorkspace = `/setup/ws-missing/${APP}?installation_id=${INSTALLATION}`;
    // The owned App is not claimable by another workspace.
    const mismatch = setupPath(OTHER);
    for (const path of [unknownApp, unknownWorkspace, mismatch]) {
      const res = await call(db, path, "alice");
      expect(res.status, path).toBe(404);
    }
    expect(written(db)).toBe(before);
  });

  test("a signed-out visit answers 302 to login carrying the setup path as return_to", async () => {
    const db = await world();
    const before = written(db);
    const path = setupPath(OWNER);
    const res = await call(db, path, null);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location") ?? "", "https://worker.local");
    expect(location.pathname).toBe("/dashboard/login");
    expect(location.searchParams.get("return_to")).toBe(path);
    expect(written(db)).toBe(before);
  });

  test("a non-manager answers 403 and writes nothing", async () => {
    const db = await world();
    seedWorkspaceMember(db, OWNER, "carol", "member");
    const before = written(db);
    const res = await call(db, setupPath(OWNER), "carol");
    expect(res.status).toBe(403);
    expect(written(db)).toBe(before);
  });

  test("an installation already claimed here answers 302 to the App detail, no write", async () => {
    const db = await world({ boundTo: OWNER });
    const before = written(db);
    const res = await call(db, setupPath(OWNER), "alice");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`/dashboard/${OWNER}/apps/${GITHUB_APP_ID}?from=installed`);
    expect(written(db)).toBe(before);
  });

  test("an installation claimed by another live workspace answers 409 naming the conflict", async () => {
    const db = await world({ scope: "shared", boundTo: OTHER });
    const before = written(db);
    const res = await call(db, setupPath(OWNER), "alice");
    expect(res.status).toBe(409);
    const body = await res.text();
    expect(body).toContain("already bound to another workspace");
    expect(written(db)).toBe(before);
  });

  test("an installation GitHub no longer reports (removed) answers 404, no write", async () => {
    const db = await world({ removed: true });
    const before = written(db);
    const res = await call(db, setupPath(OWNER), "alice");
    expect(res.status).toBe(404);
    expect(written(db)).toBe(before);
  });

  test("a claimable pending installation answers 302 to GitHub authorize with the bind state", async () => {
    const db = await world();
    const before = written(db);
    const res = await call(db, setupPath(OWNER), "alice");
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location") ?? "");
    expect(location.origin).toBe("https://github.com");
    expect(location.pathname).toBe("/login/oauth/authorize");
    const state = location.searchParams.get("state") ?? "";
    expect(state.length).toBeGreaterThan(0);
    expect(res.headers.getSetCookie().some((cookie) => cookie.startsWith(`${BIND_COOKIE}=${state}`))).toBe(true);

    // The signed state is the POST route's payload: same identities, same
    // landing, so the callback has one shape to verify.
    const decoded = JSON.parse((await verifyValue(state, SESSION_SECRET)) ?? "{}") as Record<string, unknown>;
    expect(decoded).toMatchObject({
      kind: "installation-bind",
      login: "alice",
      workspaceId: OWNER,
      botId: APP,
      githubAppId: GITHUB_APP_ID,
      installationId: INSTALLATION,
      returnTo: `/dashboard/${OWNER}/apps/${GITHUB_APP_ID}?from=installed`,
    });
    // Starting the step-up is not a claim: nothing is written until the callback.
    expect(written(db)).toBe(before);
  });

  test("a shared App reached through a nonexistent workspace answers 404 without a login redirect", async () => {
    const db = await world({ scope: "shared" });
    const before = written(db);
    const ghost = setupPath("ws-does-not-exist");
    // Signed out AND signed in: the workspace is the App's admission, so the
    // answer never becomes "sign in first" for a workspace that is not there.
    for (const login of [null, "bob"]) {
      const res = await call(db, ghost, login);
      expect(res.status, String(login)).toBe(404);
      expect(res.headers.get("Location"), String(login)).toBeNull();
    }
    expect(written(db)).toBe(before);
  });

  test("a shared App of another workspace is claimable here", async () => {
    const db = await world({ scope: "shared" });
    const res = await call(db, setupPath(OTHER), "bob");
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("Location") ?? "").origin).toBe("https://github.com");
  });

  test("maintenance mode answers 503 and writes nothing", async () => {
    const db = await world();
    await setMaintenanceMode(db, { enabled: true, reason: "backfill", actor: "operator" }, "2026-11-17T09:00:00.000Z");
    const before = written(db);
    const res = await call(db, setupPath(OWNER), "alice");
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("Under maintenance");
    expect(written(db)).toBe(before);
  });
});

describe("the setup step-up completes the claim", () => {
  test("setup → authorize → callback binds the installation and lands on the App detail", async () => {
    const db = await world({ scope: "shared" });
    const before = written(db);
    const started = await call(db, setupPath(OTHER), "bob");
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    expect(state.length).toBeGreaterThan(0);
    // Starting the step-up writes nothing; the claim is the callback's write.
    expect(written(db)).toBe(before);

    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url === "https://github.com/login/oauth/access_token") return json({ access_token: "user-token" });
      if (url === "https://api.github.com/user") return json({ login: "bob", name: null, avatar_url: null, id: 1 });
      if (/\/app\/installations\/\d+\/access_tokens$/.test(url)) return json({ token: "tok" }, 201);
      if (/\/app\/installations\/\d+$/.test(url)) {
        return json({ id: INSTALLATION, account: { login: "acme-org", type: "Organization" } });
      }
      if (/\/user\/memberships\/orgs\//.test(url)) return json({ state: "active", role: "admin" });
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const callback = await worker.fetch(
      new Request(
        `https://worker.local/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
        {
          headers: {
            Cookie: `${SESSION_COOKIE}=${await createSessionValue("bob", null, SESSION_SECRET)}; ${BIND_COOKIE}=${state}`,
          },
        },
      ),
      makeEnv(db),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe(`/dashboard/${OTHER}/apps/${GITHUB_APP_ID}?from=installed`);

    const bound = db.raw
      .query("SELECT bound_workspace_id FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
      .get(APP, INSTALLATION) as { bound_workspace_id: string | null };
    expect(bound.bound_workspace_id).toBe(OTHER);
    expect(
      db.raw
        .query("SELECT 1 AS present FROM app_installations WHERE github_app_id = ? AND workspace_id = ?")
        .get(APP, OTHER),
    ).not.toBeNull();
    expect(
      db.raw.query("SELECT bot_id FROM app_install_bots WHERE github_app_id = ? AND workspace_id = ?").all(APP, OTHER),
    ).toEqual([{ bot_id: APP }]);
  });

  test("a repeat setup visit after the claim is a redirect to the App detail, no new write", async () => {
    const db = await world({ scope: "shared", boundTo: OTHER });
    const before = written(db);
    const res = await call(db, setupPath(OTHER), "bob");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`/dashboard/${OTHER}/apps/${GITHUB_APP_ID}?from=installed`);
    expect(written(db)).toBe(before);
  });
});
