/**
 * Task 6 — single-OAuth admit ticket, admit-state read and SSR onboarding
 * admission.
 *
 * The App-user attach callback holds GitHub's `userToken` in memory only: it
 * proves visibility, attaches the installation, reads the user installation
 * repository listing once, and then signs a compact `__Host-mstar-setup-admit`
 * ticket. The ticket carries the admin-only, unoccupied repositories and the
 * excluded counts; `GET /api/setup/admit-state` is readable from that signed
 * cookie alone, manager-only, with no second GitHub/OAuth call.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import worker from "../../src/worker/index";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import {
  SETUP_ADMIT_COOKIE,
  SETUP_ADMIT_MAX_AGE_SEC,
  SETUP_ADMIT_MAX_COOKIE_BYTES,
  encodeSetupAdmitCookie,
  mintAppUserState,
  readSetupAdmitTicket,
} from "../../src/dashboard/index";
import { createMigratedTestD1, seedDefaultMemberships, type TestD1 } from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import { withSpaAssets } from "../helpers/spa";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "admit", "ticket", "session", "32-bytes"].join("-");
const TEST_KEY = Buffer.alloc(32, 29).toString("base64");
const STATE_COOKIE = "__Host-mstar-app-user-state";
const APP_ROW = "app-admit-ticket";
const GITHUB_APP_ID = 9811;
const INSTALLATION = 6161;
const OWNER_WS = "ws-provider";
const OTHER_WS = "ws-other";
const GONE_WS = "ws-gone";
const CALLER_WS = "default";
const APP_CLIENT_ID = "app-admit-client-id";
const ACCOUNT = "acme-org";
const USER_TOKEN = "user-token-secret-do-not-leak";
const ADMIT_PATH = "/dashboard/default/api/setup/admit-state";

type RepoRow = {
  id: number;
  name: string;
  owner: { login: string };
  permissions?: { admin?: unknown };
};

const repo = (id: number, admin: unknown = true, name = `repo-${id}`): RepoRow => ({
  id,
  name,
  owner: { login: ACCOUNT },
  ...(admin === "absent" ? {} : { permissions: { admin } }),
});

/** Deterministic tamper: flip the first character of the signed token payload. */
function tamperSignedValue(signed: string): string {
  const first = signed[0] === "A" ? "B" : "A";
  return `${first}${signed.slice(1)}`;
}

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

async function world(): Promise<TestD1> {
  const db = createMigratedTestD1();
  await createUser(db, { login: "alice", role: "member" });
  await createUser(db, { login: "bob", role: "member" });
  await createUser(db, { login: "morgan", role: "member" });
  seedDefaultMemberships(db, { alice: "owner", bob: "owner", morgan: "member" });
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', datetime('now'))",
    )
    .run(OWNER_WS, OWNER_WS, OWNER_WS);
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', datetime('now'))",
    )
    .run(OTHER_WS, OTHER_WS, OTHER_WS);
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, 'x', datetime('now'), datetime('now'))",
    )
    .run(GONE_WS, GONE_WS, GONE_WS);
  const box = createSecretbox(TEST_KEY);
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc, client_id, client_secret_enc,
          created_by, status, scope, shared_at, created_at, updated_at)
       VALUES (?, 'admit-ticket', ?, 'admit-ticket', ?, 'enc', ?, ?, 'x', 'active', 'shared', datetime('now'),
               datetime('now'), datetime('now'))`,
    )
    .run(
      APP_ROW,
      GITHUB_APP_ID,
      await box.encryptSecret(await testAppPem(), `github_apps.private_key_enc:${APP_ROW}`),
      APP_CLIENT_ID,
      await box.encryptSecret("app-client-secret", `github_apps.client_secret_enc:${APP_ROW}`),
    );
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(APP_ROW, OWNER_WS);
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, scope, shared_at, multiplier, created_at, updated_at)
       VALUES (?, ?, 'admit-ticket', 'shared', datetime('now'), 1, datetime('now'), datetime('now'))`,
    )
    .run(APP_ROW, OWNER_WS);
  db.raw
    .prepare("INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, datetime('now'))")
    .run(APP_ROW, OWNER_WS);
  db.raw
    .prepare("INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, 1, ?)")
    .run(APP_ROW, OWNER_WS, APP_ROW);
  await createReviewBotsStore(db).upsertInstallation({
    appId: APP_ROW,
    installationId: INSTALLATION,
    accountLogin: ACCOUNT,
    authoritative: true,
  });
  return db;
}

function seedTarget(
  db: TestD1,
  id: string,
  workspaceId: string,
  repoId: number | null,
  options: { owner?: string | null; name?: string | null; deleted?: boolean } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO review_targets
         (id, workspace_id, app_id, name, created_by, created_at, updated_at, repo_id, repo_owner, repo_name, deleted_at)
       VALUES (?, ?, ?, ?, 'alice', datetime('now'), datetime('now'), ?, ?, ?, ?)`,
    )
    .run(
      id,
      workspaceId,
      APP_ROW,
      `target-${id}`,
      repoId,
      options.owner === undefined ? (repoId === null ? ACCOUNT : ACCOUNT) : options.owner,
      options.name === undefined ? `repo-${repoId}` : options.name,
      options.deleted === true ? "2026-01-01T00:00:00.000Z" : null,
    );
}

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

function stubGithub(options: {
  repos?: RepoRow[] | null;
  user?: string;
  repoPage?: unknown;
} = {}): { calls: string[]; exchanges: () => number; repoCalls: () => number } {
  const calls: string[] = [];
  const user = options.user ?? "alice";
  let exchanges = 0;
  let repoCalls = 0;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url === "https://github.com/login/oauth/access_token") {
      exchanges += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { code?: string };
      if (body.code === "code-used") return json({ error: "bad_verification_code" });
      return json({ access_token: USER_TOKEN });
    }
    if (url === "https://api.github.com/user") {
      return json({ login: user, name: null, id: 1, created_at: "2020-01-02T03:04:05Z" });
    }
    if (/^https:\/\/api\.github\.com\/user\/installations(\?|$)/.test(url)) {
      return json({ installations: [{ id: INSTALLATION, app_id: GITHUB_APP_ID }] });
    }
    if (new RegExp(`^https://api\\.github\\.com/user/installations/${INSTALLATION}/repositories\\?`).test(url)) {
      repoCalls += 1;
      if (options.repoPage !== undefined) return json(options.repoPage);
      if (options.repos === null) return json({ message: "nope" }, 500);
      return json({ repositories: options.repos ?? [] });
    }
    if (url === `https://api.github.com/app/installations/${INSTALLATION}`) {
      return json({ id: INSTALLATION, account: { login: ACCOUNT, type: "Organization" } });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
  return { calls, exchanges: () => exchanges, repoCalls: () => repoCalls };
}

const secrets = {
  clientId: "oauth-client-id",
  clientSecret: "oauth-client-secret",
  sessionSecret: SESSION_SECRET,
};

async function mintAttach(login = "alice"): Promise<{ state: string; cookie: string }> {
  const headers: string[] = [];
  const c = {
    req: { url: "https://worker.local/dashboard/oauth/app-callback" },
    header: (_name: string, value: string) => {
      headers.push(value);
    },
  };
  const minted = await mintAppUserState(c as never, secrets, {
    login,
    workspaceId: CALLER_WS,
    app: { id: APP_ROW, github_app_id: GITHUB_APP_ID, client_id: APP_CLIENT_ID },
    intent: "attach",
    installationId: INSTALLATION,
  });
  if (minted === null) throw new Error("attach state was not minted");
  const state = new URL(minted.authorizeUrl).searchParams.get("state") ?? "";
  const pair = headers[0]?.split(";")[0] ?? "";
  return { state, cookie: pair.slice(pair.indexOf("=") + 1) };
}

async function sessionCookie(login: string): Promise<string> {
  return await createSessionValue(login, null, SESSION_SECRET);
}

async function runAttach(
  db: TestD1,
  options: { code?: string; login?: string; stateLogin?: string } = {},
): Promise<Response> {
  const minted = await mintAttach(options.stateLogin ?? "alice");
  const cookieHeader =
    `${STATE_COOKIE}=${minted.cookie}; ${SESSION_COOKIE}=${await sessionCookie(options.login ?? "alice")}`;
  return worker.fetch(
    new Request(
      `https://worker.local/dashboard/oauth/app-callback?code=${options.code ?? "code-1"}&state=${encodeURIComponent(minted.state)}`,
      { method: "GET", headers: { Cookie: cookieHeader }, redirect: "manual" },
    ),
    makeEnv(db),
  );
}

function admitCookieOf(res: Response): string {
  return res.headers.getSetCookie().find((value) => value.startsWith(`${SETUP_ADMIT_COOKIE}=`)) ?? "";
}

function cookieValueOf(setCookie: string): string {
  const pair = setCookie.split(";", 1)[0] ?? "";
  return pair.slice(pair.indexOf("=") + 1);
}

async function getAdmitState(
  db: TestD1,
  login: string | null,
  ticketCookie: string,
  query = `app=${GITHUB_APP_ID}&installation=${INSTALLATION}`,
): Promise<Response> {
  const cookies = [login === null ? null : `${SESSION_COOKIE}=${await sessionCookie(login)}`, ticketCookie]
    .filter((value): value is string => value !== null && value !== "")
    .join("; ");
  return worker.fetch(
    new Request(`https://worker.local${ADMIT_PATH}?${query}`, {
      headers: { Accept: "application/json", ...(cookies === "" ? {} : { Cookie: cookies }) },
    }),
    makeEnv(db),
  );
}

describe("single-OAuth attach admits one signed ticket", () => {
  test("attach redirects to onboarding with an HMAC ticket filtering non-admin and occupied repos", async () => {
    const db = await world();
    seedTarget(db, "own-1002", CALLER_WS, 1002);
    seedTarget(db, "other-1003", OTHER_WS, 1003);
    seedTarget(db, "gone-1004", GONE_WS, 1004);
    const github = stubGithub({
      repos: [repo(1001), repo(1002), repo(1003), repo(1004), repo(1005, false), repo(1006, "absent")],
    });

    const res = await runAttach(db, { code: "code-single" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `/dashboard/${CALLER_WS}/onboarding?app=${GITHUB_APP_ID}&installation=${INSTALLATION}`,
    );
    // One authorization exchange, no second OAuth start.
    expect(github.exchanges()).toBe(1);
    expect(github.repoCalls()).toBe(1);

    const setCookie = admitCookieOf(res);
    expect(setCookie).toContain(`${SETUP_ADMIT_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain(`Max-Age=${SETUP_ADMIT_MAX_AGE_SEC}`);

    const read = await readSetupAdmitTicket(cookieValueOf(setCookie), SESSION_SECRET);
    expect(read.status).toBe("valid");
    if (read.status !== "invalid") {
      const ticket = read.ticket;
      expect(ticket.login).toBe("alice");
      expect(ticket.workspaceId).toBe(CALLER_WS);
      expect(ticket.appId).toBe(APP_ROW);
      expect(ticket.githubAppId).toBe(GITHUB_APP_ID);
      expect(ticket.installationId).toBe(INSTALLATION);
      const nowSec = Math.floor(Date.now() / 1000);
      expect(ticket.exp).toBeGreaterThanOrEqual(nowSec + 295);
      expect(ticket.exp).toBeLessThanOrEqual(nowSec + 305);
      expect(ticket.adminRepoIds).toEqual([1001, 1002, 1004]);
      expect(ticket.repositories).toEqual([
        { repo_id: 1001, owner: ACCOUNT, name: "repo-1001", alreadyAdded: false },
        { repo_id: 1002, owner: ACCOUNT, name: "repo-1002", alreadyAdded: true },
        { repo_id: 1004, owner: ACCOUNT, name: "repo-1004", alreadyAdded: false },
      ]);
      expect(ticket.excludedNonAdminCount).toBe(2);
      expect(ticket.excludedOtherWorkspaceCount).toBe(1);
      expect(ticket.fallbackRequired).toBe(false);
    }
    // Attachment itself landed, and no target row was written by the callback.
    const attached = db.raw
      .query("SELECT installation_id FROM workspace_installations WHERE app_id = ? AND workspace_id = ?")
      .all(APP_ROW, CALLER_WS) as Array<{ installation_id: number }>;
    expect(attached.map((row) => row.installation_id)).toEqual([INSTALLATION]);
    const targets = db.raw
      .query("SELECT id FROM review_targets WHERE app_id = ? ORDER BY id")
      .all(APP_ROW) as Array<{ id: string }>;
    expect(targets.map((row) => row.id)).toEqual(["gone-1004", "other-1003", "own-1002"]);
  });

  test("attach listing failures land the attachment with a compact fallback ticket", async () => {
    const db = await world();
    const github = stubGithub({ repos: null });
    const res = await runAttach(db, { code: "code-listing-fail" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `/dashboard/${CALLER_WS}/onboarding?app=${GITHUB_APP_ID}&installation=${INSTALLATION}`,
    );
    expect(github.exchanges()).toBe(1);
    expect(github.repoCalls()).toBe(1);

    const setCookie = admitCookieOf(res);
    expect(setCookie).not.toBe("");
    expect(setCookie).toContain("HttpOnly");
    const read = await readSetupAdmitTicket(cookieValueOf(setCookie), SESSION_SECRET);
    expect(read.status).toBe("valid");
    if (read.status !== "invalid") {
      expect(read.ticket.fallbackRequired).toBe(true);
      expect(read.ticket.adminRepoIds).toEqual([]);
      expect(read.ticket.repositories).toEqual([]);
      expect(read.ticket.installationId).toBe(INSTALLATION);
    }
    const attached = db.raw
      .query("SELECT installation_id FROM workspace_installations WHERE app_id = ? AND workspace_id = ?")
      .all(APP_ROW, CALLER_WS) as Array<{ installation_id: number }>;
    expect(attached.map((row) => row.installation_id)).toEqual([INSTALLATION]);
    const targets = db.raw
      .query("SELECT id FROM review_targets WHERE app_id = ? ORDER BY id")
      .all(APP_ROW) as Array<{ id: string }>;
    expect(targets).toEqual([]);

    const admit = await getAdmitState(db, "alice", setCookie.split(";", 1)[0] ?? "");
    expect(admit.status).toBe(200);
    expect(await admit.json()).toEqual({
      status: "fallback_required",
      repositories: [],
      excludedNonAdminCount: 0,
      excludedOtherWorkspaceCount: 0,
      precheckDefault: true,
    });
  });

  test("the in-memory user token is neither logged, persisted nor echoed", async () => {
    const db = await world();
    stubGithub({ repos: [repo(1001)] });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    const infoSpy = spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await runAttach(db, { code: "code-secret" });
      expect(res.status).toBe(302);
      const recorded = [
        ...logSpy.mock.calls,
        ...infoSpy.mock.calls,
        ...warnSpy.mock.calls,
        ...errorSpy.mock.calls,
      ].map((args) => JSON.stringify(args));
      expect(recorded.some((line) => line.includes(USER_TOKEN))).toBe(false);
      const headers = JSON.stringify([...res.headers.entries()]);
      expect(headers).not.toContain(USER_TOKEN);
      const body = await res.clone().text();
      expect(body).not.toContain(USER_TOKEN);
    } finally {
      logSpy.mockRestore();
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
    const tables = db.raw
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    for (const { name } of tables) {
      const rows = db.raw.query(`SELECT * FROM "${name}"`).all() as unknown[];
      expect(JSON.stringify(rows), `table ${name}`).not.toContain(USER_TOKEN);
    }
  });
});

describe("setup admit ticket codec", () => {
  const baseTicket = {
    login: "alice",
    workspaceId: CALLER_WS,
    appId: APP_ROW,
    githubAppId: GITHUB_APP_ID,
    installationId: INSTALLATION,
    exp: Math.floor(Date.now() / 1000) + 300,
    adminRepoIds: [1001],
    repositories: [{ repo_id: 1001, owner: ACCOUNT, name: "repo-1001", alreadyAdded: false }],
    excludedNonAdminCount: 0,
    excludedOtherWorkspaceCount: 0,
  };

  test("valid tickets verify, expired tickets are distinguished, tampered tickets are invalid", async () => {
    const cookie = await encodeSetupAdmitCookie(baseTicket, SESSION_SECRET);
    const value = cookieValueOf(cookie);
    expect(cookie).toContain(`${SETUP_ADMIT_COOKIE}=`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");

    const valid = await readSetupAdmitTicket(value, SESSION_SECRET);
    expect(valid.status).toBe("valid");

    const afterExp = await readSetupAdmitTicket(value, SESSION_SECRET, (baseTicket.exp + 1) * 1000);
    expect(afterExp.status).toBe("expired");

    const tampered = tamperSignedValue(value);
    expect((await readSetupAdmitTicket(tampered, SESSION_SECRET)).status).toBe("invalid");
    expect((await readSetupAdmitTicket(value, `${SESSION_SECRET}-other`)).status).toBe("invalid");
    expect((await readSetupAdmitTicket(undefined, SESSION_SECRET)).status).toBe("invalid");
  });

  test("a serialized ticket beyond 4096 bytes becomes a compact fallback marker, never a truncated list", async () => {
    const repositories = Array.from({ length: 160 }, (_, index) => ({
      repo_id: 5000 + index,
      owner: ACCOUNT,
      name: `repo-${index}-${"x".repeat(80)}`,
      alreadyAdded: false,
    }));
    const cookie = await encodeSetupAdmitCookie(
      {
        ...baseTicket,
        adminRepoIds: repositories.map((row) => row.repo_id),
        repositories,
        excludedNonAdminCount: 3,
        excludedOtherWorkspaceCount: 2,
      },
      SESSION_SECRET,
    );
    expect(cookie.length).toBeLessThanOrEqual(SETUP_ADMIT_MAX_COOKIE_BYTES);
    const read = await readSetupAdmitTicket(cookieValueOf(cookie), SESSION_SECRET);
    expect(read.status).toBe("valid");
    if (read.status !== "invalid") {
      expect(read.ticket.fallbackRequired).toBe(true);
      expect(read.ticket.repositories).toEqual([]);
      expect(read.ticket.adminRepoIds).toEqual([]);
      expect(read.ticket.excludedNonAdminCount).toBe(3);
      expect(read.ticket.excludedOtherWorkspaceCount).toBe(2);
      expect(read.ticket.login).toBe("alice");
      expect(read.ticket.workspaceId).toBe(CALLER_WS);
      expect(read.ticket.appId).toBe(APP_ROW);
      expect(read.ticket.installationId).toBe(INSTALLATION);
    }
  });
});

describe("GET /api/setup/admit-state", () => {
  test("a manager reads ready status and precheckDefault from the signed cookie alone", async () => {
    const db = await world();
    stubGithub({ repos: [repo(1001), repo(1002), repo(1003)] });
    const callback = await runAttach(db, { code: "code-ready" });
    const ticketCookie = admitCookieOf(callback).split(";", 1)[0] ?? "";
    const res = await getAdmitState(db, "alice", ticketCookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({
      status: "ready",
      repositories: [
        { repo_id: 1001, owner: ACCOUNT, name: "repo-1001", alreadyAdded: false },
        { repo_id: 1002, owner: ACCOUNT, name: "repo-1002", alreadyAdded: false },
        { repo_id: 1003, owner: ACCOUNT, name: "repo-1003", alreadyAdded: false },
      ],
      excludedNonAdminCount: 0,
      excludedOtherWorkspaceCount: 0,
      precheckDefault: true,
    });
  });

  test("precheckDefault turns off beyond five repositories", async () => {
    const db = await world();
    stubGithub({ repos: [repo(2001), repo(2002), repo(2003), repo(2004), repo(2005), repo(2006)] });
    const callback = await runAttach(db, { code: "code-six" });
    const ticketCookie = admitCookieOf(callback).split(";", 1)[0] ?? "";
    const res = await getAdmitState(db, "alice", ticketCookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; precheckDefault: boolean; repositories: unknown[] };
    expect(body.status).toBe("ready");
    expect(body.repositories).toHaveLength(6);
    expect(body.precheckDefault).toBe(false);
  });

  test("large listings answer fallback_required without truncation", async () => {
    const db = await world();
    const huge = Array.from({ length: 90 }, (_, index) =>
      repo(7000 + index, true, `repo-${index}-${"z".repeat(60)}`),
    );
    stubGithub({ repos: huge });
    const callback = await runAttach(db, { code: "code-huge" });
    expect(callback.status).toBe(302);
    const setCookie = admitCookieOf(callback);
    expect(setCookie.length).toBeLessThanOrEqual(SETUP_ADMIT_MAX_COOKIE_BYTES);
    const ticketCookie = setCookie.split(";", 1)[0] ?? "";
    const res = await getAdmitState(db, "alice", ticketCookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      repositories: unknown[];
      excludedNonAdminCount: number;
      excludedOtherWorkspaceCount: number;
      precheckDefault: boolean;
    };
    expect(body.status).toBe("fallback_required");
    expect(body.repositories).toEqual([]);
    expect(body.excludedNonAdminCount).toBe(0);
    expect(body.excludedOtherWorkspaceCount).toBe(0);
    expect(body.precheckDefault).toBe(true);
  });

  test("expired tickets answer an expired status from the verified cookie", async () => {
    const db = await world();
    const expired = await encodeSetupAdmitCookie(
      {
        login: "alice",
        workspaceId: CALLER_WS,
        appId: APP_ROW,
        githubAppId: GITHUB_APP_ID,
        installationId: INSTALLATION,
        exp: Math.floor(Date.now() / 1000) - 1,
        adminRepoIds: [1001],
        repositories: [{ repo_id: 1001, owner: ACCOUNT, name: "repo-1001", alreadyAdded: false }],
        excludedNonAdminCount: 0,
        excludedOtherWorkspaceCount: 0,
      },
      SESSION_SECRET,
    );
    const res = await getAdmitState(db, "alice", expired.split(";", 1)[0] ?? "");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; repositories: unknown[]; precheckDefault: boolean };
    expect(body.status).toBe("expired");
    expect(body.repositories).toEqual([
      { repo_id: 1001, owner: ACCOUNT, name: "repo-1001", alreadyAdded: false },
    ]);
    expect(body.precheckDefault).toBe(true);
  });

  test("tampered, cross-user, foreign-workspace, member and mismatched requests are refused", async () => {
    const db = await world();
    stubGithub({ repos: [repo(1001)] });
    const callback = await runAttach(db, { code: "code-refuse" });
    const setCookie = admitCookieOf(callback);
    const ticketCookie = setCookie.split(";", 1)[0] ?? "";

    const eq = ticketCookie.indexOf("=");
    const tampered = `${ticketCookie.slice(0, eq + 1)}${tamperSignedValue(ticketCookie.slice(eq + 1))}`;
    expect((await getAdmitState(db, "alice", tampered)).status).toBe(401);

    expect((await getAdmitState(db, "bob", ticketCookie)).status).toBe(403);
    expect((await getAdmitState(db, "morgan", ticketCookie)).status).toBe(403);
    expect((await getAdmitState(db, "alice", ticketCookie, `app=${GITHUB_APP_ID + 1}&installation=${INSTALLATION}`)).status).toBe(400);
    expect((await getAdmitState(db, "alice", ticketCookie, `app=${GITHUB_APP_ID}&installation=${INSTALLATION + 1}`)).status).toBe(400);

    // A ticket minted for another workspace is not this workspace's admit state.
    const foreign = await encodeSetupAdmitCookie(
      {
        login: "alice",
        workspaceId: OWNER_WS,
        appId: APP_ROW,
        githubAppId: GITHUB_APP_ID,
        installationId: INSTALLATION,
        exp: Math.floor(Date.now() / 1000) + 300,
        adminRepoIds: [],
        repositories: [],
        excludedNonAdminCount: 0,
        excludedOtherWorkspaceCount: 0,
      },
      SESSION_SECRET,
    );
    expect((await getAdmitState(db, "alice", foreign.split(";", 1)[0] ?? "")).status).toBe(403);
  });
});

describe("SSR admission of the onboarding path", () => {
  test("GET /dashboard/<ref>/onboarding serves the SPA shell to a signed-in manager", async () => {
    const db = await world();
    const env = withSpaAssets(makeEnv(db));
    const res = await worker.fetch(
      new Request(`https://worker.local/dashboard/${CALLER_WS}/onboarding?app=${GITHUB_APP_ID}&installation=${INSTALLATION}`, {
        headers: {
          Accept: "text/html",
          Cookie: `${SESSION_COOKIE}=${await sessionCookie("alice")}`,
        },
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("<html");
  });
});
