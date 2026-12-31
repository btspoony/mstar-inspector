/**
 * The login leg carries one restricted post-callback return path so a fresh
 * install can finish where GitHub sent it. Only this origin's setup route and
 * the MCP OAuth authorize route are accepted; every other value is treated as
 * absent, and the callback never redirects off-origin.
 */
import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import {
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_MAX_AGE_SEC,
  SESSION_COOKIE,
  createSessionValue,
  createStateValue,
  safeReturnPath,
  verifyStateValue,
} from "../../src/dashboard/session";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "return", "to", "session", "secret", "32b"].join("-");
const SETUP = "/setup/app-setup?installation_id=6101";

function makeEnv(db: TestD1): Env {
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

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** GitHub answering the sign-in leg: a token and a profile. */
function stubGithub(): void {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (url === "https://github.com/login/oauth/access_token") return json({ access_token: "user-token" });
    if (url === "https://api.github.com/user") return json({ login: "alice", name: null, avatar_url: null, id: 1 });
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
}

const stateCookieOf = (res: Response): string => {
  const cookie = res.headers.getSetCookie().find((value) => value.startsWith(`${OAUTH_STATE_COOKIE}=`)) ?? "";
  return (cookie.split(";")[0] ?? "").slice(OAUTH_STATE_COOKIE.length + 1);
};

/**
 * The world the setup link names: a workspace that owns a shared App with one
 * live installation. Signed out, the setup route can still resolve both and
 * bounces to login with the return path.
 */
function seedSetupWorld(db: TestD1): void {
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', ?)")
    .run("ws-setup-owner", "ws-setup-owner", "ws-setup-owner", "2026-01-01T00:00:00.000Z");
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, scope, shared_at, created_at, updated_at)
       VALUES ('app-setup', 'setup-app', 9601, 'setup-app', 'enc', 'enc', 'x', 'active', 'shared',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run();
  db.raw
    .prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES ('app-setup', 'ws-setup-owner')")
    .run();
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, multiplier, scope, shared_at, created_at, updated_at)
       VALUES ('app-setup', 'ws-setup-owner', 'setup-app', 1, 'shared', '2026-01-01T00:00:00.000Z',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run();
  db.raw
    .prepare(
      `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
       VALUES ('inst-setup', 'app-setup', 6101, 'acme-org', '2026-01-01T00:00:00.000Z')`,
    )
    .run();
}

const stateParamOf = (res: Response): string => {
  const location = new URL(res.headers.get("Location") ?? "");
  return location.searchParams.get("state") ?? "";
};

describe("the login state carries one restricted return path", () => {
  test("an accepted /setup/ path round-trips through createStateValue and verifyStateValue", async () => {
    const state = await createStateValue(SESSION_SECRET, SETUP);
    expect(await verifyStateValue(state, state, SESSION_SECRET)).toEqual({ returnTo: SETUP });
    // No return path asked for → the flow carries none.
    const plain = await createStateValue(SESSION_SECRET);
    expect(await verifyStateValue(plain, plain, SESSION_SECRET)).toEqual({ returnTo: null });
  });

  test("only this origin's setup route is accepted; everything else is dropped", async () => {
    const rejected = [
      "https://evil.example",
      "https://evil.example/setup/app",
      "//evil.example",
      "/setupok/app",
      "/apps/1",
      "/admin/overview",
      "/dashboardx/apps/1",
      `/setup/${"a".repeat(600)}`,
      "/setup/ws/app?x=\\evil.example",
      "",
    ];
    for (const value of rejected) {
      const state = await createStateValue(SESSION_SECRET, value);
      expect(await verifyStateValue(state, state, SESSION_SECRET), value).toEqual({ returnTo: null });
    }
  });

  test("safe /dashboard/... paths with query strings round-trip through the signed state", async () => {
    const accepted = [
      "/dashboard/acme/pull-requests?pr=o/r/1&rerun=1",
      "/dashboard/acme/repos?tab=all&q=api",
      "/dashboard/acme/settings?tab=mcp",
      "/dashboard/acme/apps",
    ];
    for (const value of accepted) {
      expect(safeReturnPath(value), value).toBe(value);
      const state = await createStateValue(SESSION_SECRET, value);
      expect(await verifyStateValue(state, state, SESSION_SECRET), value).toEqual({
        returnTo: value,
      });
    }
  });

  test("unsafe dashboard variants are rejected: protocol-relative, external origin, dot segments, backslash and non-dashboard", async () => {
    const rejected = [
      "//evil.example/dashboard/acme",
      "https://evil.example/dashboard/acme",
      "http://evil.example/dashboard/acme",
      "https://worker.local/dashboard/acme",
      "/dashboard/../setup/app",
      "/dashboard/acme/../../evil",
      "/dashboard/%2e%2e/setup/app",
      "/dashboard/%2E%2E/evil",
      "/dashboard/acme/%2e%2e/%2e%2e/evil",
      "/dashboard\\evil",
      "/dashboard/acme\\evil",
      "/dashboard/acme/apps?next=\\evil.example",
      "/dashboard/logout",
      "/dashboard/logout?x=1",
      "/dashboard-evil/apps",
      "/api/dashboard/acme",
    ];
    for (const value of rejected) {
      expect(safeReturnPath(value), value).toBeNull();
      const state = await createStateValue(SESSION_SECRET, value);
      expect(await verifyStateValue(state, state, SESSION_SECRET), value).toEqual({ returnTo: null });
    }
  });

  test("dot segments — raw and percent-encoded — never survive normalization into an accepted path", async () => {
    const rejected = [
      "/setup/../dashboard",
      "/setup/./../dashboard",
      "/setup/ws/../../dashboard",
      "/setup/%2e%2e/dashboard",
      "/setup/%2E%2E/dashboard",
      "/setup/ws/%2e%2e/%2e%2e/dashboard",
      "/setup/ws/%2E./..%2Fdashboard",
      "/setup/ws/app/..",
      "/setup/ws/./app",
    ];
    for (const value of rejected) {
      const state = await createStateValue(SESSION_SECRET, value);
      expect(await verifyStateValue(state, state, SESSION_SECRET), value).toEqual({ returnTo: null });
    }
    // The same rule at the helper itself, so a future caller cannot skip it.
    for (const value of rejected) expect(safeReturnPath(value), value).toBeNull();
    expect(safeReturnPath("/setup/ws/app?installation_id=1")).toBe("/setup/ws/app?installation_id=1");
  });

  test("the MCP OAuth authorize route is accepted with and without a query", async () => {
    expect(safeReturnPath("/mcp/oauth/authorize?req=abc")).toBe("/mcp/oauth/authorize?req=abc");
    expect(safeReturnPath("/mcp/oauth/authorize")).toBe("/mcp/oauth/authorize");
    const target = "/mcp/oauth/authorize?req=abc";
    const state = await createStateValue(SESSION_SECRET, target);
    expect(await verifyStateValue(state, state, SESSION_SECRET)).toEqual({ returnTo: target });
  });

  test("unsafe variants of the MCP OAuth authorize route are rejected", async () => {
    const rejected = [
      "/mcp/oauth/authorize/../dashboard",
      "/mcp/oauth/authorize/%2e%2e/dashboard",
      "/mcp/oauth/authorize//x",
      "/mcp/oauth/authorize\\x",
      "/mcp/oauth/authorizex",
      "/mcp/oauth/authorize/extra",
      "//evil.example/mcp/oauth/authorize",
      "https://evil.example/mcp/oauth/authorize",
      "http://evil.example/mcp/oauth/authorize",
      `/mcp/oauth/authorize?req=${"a".repeat(600)}`,
      "/mcp/oauth/authorize@evil.example",
    ];
    for (const value of rejected) {
      expect(safeReturnPath(value), value).toBeNull();
      const state = await createStateValue(SESSION_SECRET, value);
      expect(await verifyStateValue(state, state, SESSION_SECRET), value).toEqual({ returnTo: null });
    }
  });

  test("a tampered or mismatched state still fails closed", async () => {
    const state = await createStateValue(SESSION_SECRET, SETUP);
    const other = await createStateValue(SESSION_SECRET, SETUP);
    expect(await verifyStateValue(state, other, SESSION_SECRET)).toBeNull();
    expect(await verifyStateValue(state, null, SESSION_SECRET)).toBeNull();
    expect(await verifyStateValue(state, state, "another-secret-entirely-32-bytes!")).toBeNull();
  });

  test("an expired state is refused even though its signature and cookie match", async () => {
    const now = Date.parse("2026-11-29T00:00:00.000Z");
    const stale = await createStateValue(SESSION_SECRET, SETUP, now - OAUTH_STATE_MAX_AGE_SEC * 1000 - 1000);
    expect(await verifyStateValue(stale, stale, SESSION_SECRET, now)).toBeNull();
    // One second inside the window still verifies — the check is the expiry, not the clock.
    const fresh = await createStateValue(SESSION_SECRET, SETUP, now - OAUTH_STATE_MAX_AGE_SEC * 1000 + 1000);
    expect(await verifyStateValue(fresh, fresh, SESSION_SECRET, now)).toEqual({ returnTo: SETUP });
  });
});

describe("the signed-out setup visit returns to the setup path", () => {
  test("setup → login?return_to=… → OAuth callback → the setup path", async () => {
    const db = createMigratedTestD1();
    seedSetupWorld(db);
    stubGithub();
    const env = makeEnv(db);

    // 1. GitHub sends the fresh install to the setup route while signed out.
    const setup = await worker.fetch(new Request(`https://worker.local${SETUP}`), env);
    expect(setup.status).toBe(302);
    const loginLocation = new URL(setup.headers.get("Location") ?? "", "https://worker.local");
    expect(loginLocation.pathname).toBe("/dashboard/login");
    expect(loginLocation.searchParams.get("return_to")).toBe(SETUP);

    // 2. The login POST signs the return path into the state it sends to GitHub.
    const login = await worker.fetch(
      new Request(`https://worker.local${loginLocation.pathname}${loginLocation.search}`, { method: "POST" }),
      env,
    );
    expect(login.status).toBe(302);
    const state = stateParamOf(login);
    expect(state.length).toBeGreaterThan(0);
    expect(await verifyStateValue(stateCookieOf(login), state, SESSION_SECRET)).toEqual({ returnTo: SETUP });

    // 3. The callback completes sign-in and hands the browser back to the setup path.
    const callback = await worker.fetch(
      new Request(
        `https://worker.local/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: `${OAUTH_STATE_COOKIE}=${state}` } },
      ),
      env,
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe(SETUP);
    expect(
      callback.headers.getSetCookie().some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)),
    ).toBe(true);
  });

  test("a browser POST whose Referer still names the login keeps the return path", async () => {
    const db = createMigratedTestD1();
    const env = makeEnv(db);
    const referer = `https://worker.local/dashboard/login?return_to=${encodeURIComponent(SETUP)}`;
    const login = await worker.fetch(
      new Request("https://worker.local/dashboard/login", { method: "POST", headers: { Referer: referer } }),
      env,
    );
    expect(login.status).toBe(302);
    expect(await verifyStateValue(stateCookieOf(login), stateParamOf(login), SESSION_SECRET)).toEqual({
      returnTo: SETUP,
    });
  });

  test("an off-origin Referer contributes no return path", async () => {
    const db = createMigratedTestD1();
    const env = makeEnv(db);
    const login = await worker.fetch(
      new Request("https://worker.local/dashboard/login", {
        method: "POST",
        headers: { Referer: `https://evil.example/dashboard/login?return_to=${encodeURIComponent(SETUP)}` },
      }),
      env,
    );
    expect(login.status).toBe(302);
    expect(await verifyStateValue(stateCookieOf(login), stateParamOf(login), SESSION_SECRET)).toEqual({
      returnTo: null,
    });
  });

  test("a signed-in login with return_to lands on the return path instead of the landing", async () => {
    const db = createMigratedTestD1();
    const env = makeEnv(db);
    const login = await worker.fetch(
      new Request(`https://worker.local/dashboard/login?return_to=${encodeURIComponent(SETUP)}`, {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}` },
      }),
      env,
    );
    expect(login.status).toBe(302);
    expect(login.headers.get("Location")).toBe(SETUP);
  });

  test("a signed-in login preserves a safe /dashboard/... deep link with its query", async () => {
    const db = createMigratedTestD1();
    const env = makeEnv(db);
    const deepLink = "/dashboard/acme/pull-requests?pr=o/r/1&rerun=1";
    const login = await worker.fetch(
      new Request(`https://worker.local/dashboard/login?return_to=${encodeURIComponent(deepLink)}`, {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}` },
      }),
      env,
    );
    expect(login.status).toBe(302);
    expect(login.headers.get("Location")).toBe(deepLink);
  });

  test("a login POST naming a safe /dashboard/... return_to carries it into the signed state", async () => {
    const db = createMigratedTestD1();
    const env = makeEnv(db);
    const deepLink = "/dashboard/acme/pull-requests?pr=o/r/1&rerun=1";
    const login = await worker.fetch(
      new Request(`https://worker.local/dashboard/login?return_to=${encodeURIComponent(deepLink)}`, {
        method: "POST",
      }),
      env,
    );
    expect(login.status).toBe(302);
    expect(await verifyStateValue(stateCookieOf(login), stateParamOf(login), SESSION_SECRET)).toEqual({
      returnTo: deepLink,
    });
  });

  test("an unsafe return_to on the login POST is dropped from the signed state", async () => {
    const db = createMigratedTestD1();
    const env = makeEnv(db);
    for (const bad of ["//evil.example/dashboard/acme", "https://evil.example/dashboard/acme", "/dashboard/../setup/app"]) {
      const login = await worker.fetch(
        new Request(`https://worker.local/dashboard/login?return_to=${encodeURIComponent(bad)}`, {
          method: "POST",
        }),
        env,
      );
      expect(login.status, bad).toBe(302);
      expect(
        await verifyStateValue(stateCookieOf(login), stateParamOf(login), SESSION_SECRET),
        bad,
      ).toEqual({ returnTo: null });
    }
  });
});
