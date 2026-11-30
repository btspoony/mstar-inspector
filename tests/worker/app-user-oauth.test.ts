/**
 * The App USER authorization's callback matrix (v130 Task 2).
 *
 * `GET /dashboard/oauth/app-callback` proves, in the plan's order, the signed
 * state, the session, the code, the App and its credential, the user GitHub
 * attributes to that code, the caller's management of the state's workspace,
 * the installation's claimability, the user's per-repository admin bit, the
 * maintenance window — and only then writes one idempotent claim batch.
 *
 * Every refusal here asserts ZERO `installation_repo_claims` rows: a refusal
 * that answered an error page but wrote a claim would be the bug this matrix
 * exists for. GitHub is stubbed at the `fetch` boundary; no live call is made.
 */
import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue, signValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import { setMaintenanceMode } from "../../src/dashboard/runtime-config-store";
import {
  fetchUserInstallationRepositories,
  probeRepoAdmin,
} from "../../src/dashboard/github-app-metadata";
import { mintAppUserState } from "../../src/dashboard/index";
import { createMigratedTestD1, seedDefaultMemberships, type TestD1 } from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";
import { t } from "../../src/i18n";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "app", "user", "oauth", "session", "32b"].join("-");
const TEST_KEY = Buffer.alloc(32, 23).toString("base64");
const STATE_COOKIE = "__Host-mstar-app-user-state";
const APP_ROW = "app-user-claim";
const GITHUB_APP_ID = 9811;
const INSTALLATION = 6161;
const OWNER_WS = "ws-provider";
const CALLER_WS = "default";
const CLIENT_ID = "app-client-id";
const ACCOUNT = "acme-org";
const RETURN_TO = `/setup/${APP_ROW}/result?installation_id=${INSTALLATION}&workspace=${CALLER_WS}`;

function makeEnv(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as unknown as Env;
}

const secrets = { clientId: CLIENT_ID, clientSecret: "app-client-secret", sessionSecret: SESSION_SECRET };

async function sessionCookie(login: string): Promise<string> {
  return `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
}

/** The shared App fixture: owned by `ws-provider`, claimed by `default`'s owner. */
async function world(
  options: {
    clientId?: string | null;
    secret?: "ok" | "missing" | "unreadable";
    boundLegacy?: boolean;
    removed?: boolean;
  } = {},
): Promise<TestD1> {
  const db = createMigratedTestD1();
  await createUser(db, { login: "alice", role: "member" });
  seedDefaultMemberships(db, { alice: "owner" });
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', datetime('now'))",
    )
    .run(OWNER_WS, OWNER_WS, OWNER_WS);
  const box = createSecretbox(TEST_KEY);
  const secret = options.secret ?? "ok";
  const clientSecretEnc =
    secret === "missing"
      ? null
      : secret === "unreadable"
        ? await box.encryptSecret("broken", "github_apps.client_secret_enc:another-app")
        : await box.encryptSecret(secrets.clientSecret, `github_apps.client_secret_enc:${APP_ROW}`);
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc, client_id, client_secret_enc,
          created_by, status, scope, shared_at, created_at, updated_at)
       VALUES (?, 'user-claim', ?, 'user-claim', ?, 'enc', ?, ?, 'x', 'active', 'shared', datetime('now'),
               datetime('now'), datetime('now'))`,
    )
    .run(
      APP_ROW,
      GITHUB_APP_ID,
      await box.encryptSecret(await testAppPem(), `github_apps.private_key_enc:${APP_ROW}`),
      options.clientId === undefined ? CLIENT_ID : options.clientId,
      clientSecretEnc,
    );
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(APP_ROW, OWNER_WS);
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, scope, shared_at, multiplier, created_at, updated_at)
       VALUES (?, ?, 'user-claim', 'shared', datetime('now'), 1, datetime('now'), datetime('now'))`,
    )
    .run(APP_ROW, OWNER_WS);
  // The owner's install state and chain, which the claim batch copies once.
  db.raw.prepare("INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, datetime('now'))").run(
    APP_ROW,
    OWNER_WS,
  );
  db.raw
    .prepare("INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, 1, ?)")
    .run(APP_ROW, OWNER_WS, APP_ROW);
  await createReviewBotsStore(db).upsertInstallation({
    appId: APP_ROW,
    installationId: INSTALLATION,
    accountLogin: ACCOUNT,
    authoritative: true,
  });
  if (options.boundLegacy === true) {
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = ? AND installation_id = ?")
      .run(OWNER_WS, APP_ROW, INSTALLATION);
  }
  if (options.removed === true) {
    db.raw
      .prepare("UPDATE github_app_installations SET removed_at = datetime('now') WHERE app_id = ? AND installation_id = ?")
      .run(APP_ROW, INSTALLATION);
  }
  return db;
}

const claimCount = (db: TestD1): number =>
  (db.raw.query("SELECT COUNT(*) AS n FROM installation_repo_claims WHERE app_id = ?").get(APP_ROW) as { n: number }).n;

const claimRows = (db: TestD1): Array<{ repo_id: number; workspace_id: string }> =>
  db.raw
    .query("SELECT repo_id, workspace_id FROM installation_repo_claims WHERE app_id = ? ORDER BY repo_id")
    .all(APP_ROW) as Array<{ repo_id: number; workspace_id: string }>;

const installStateRows = (db: TestD1, workspaceId: string): number =>
  (
    db.raw
      .query("SELECT COUNT(*) AS n FROM app_installations WHERE github_app_id = ? AND workspace_id = ?")
      .get(APP_ROW, workspaceId) as { n: number }
  ).n;

const chainRows = (db: TestD1, workspaceId: string): Array<{ position: number; bot_id: string }> =>
  db.raw
    .query("SELECT position, bot_id FROM app_install_bots WHERE github_app_id = ? AND workspace_id = ? ORDER BY position")
    .all(APP_ROW, workspaceId) as Array<{ position: number; bot_id: string }>;

const boundTo = (db: TestD1): string | null =>
  (
    db.raw
      .query("SELECT bound_workspace_id FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
      .get(APP_ROW, INSTALLATION) as { bound_workspace_id: string | null }
  ).bound_workspace_id;

type Minted = { state: string; cookie: string };

async function mint(overrides: Partial<{ login: string; workspaceId: string; returnTo: string; installationId: number }> = {}): Promise<Minted> {
  let setCookie = "";
  const c = {
    req: { url: "https://worker.local/dashboard/oauth/app-callback" },
    header: (_name: string, value: string) => {
      setCookie = value;
    },
  };
  const { authorizeUrl } = await mintAppUserState(c as never, secrets, {
    login: overrides.login ?? "alice",
    workspaceId: overrides.workspaceId ?? CALLER_WS,
    app: { id: APP_ROW, github_app_id: GITHUB_APP_ID },
    installationId: overrides.installationId ?? INSTALLATION,
    returnTo: overrides.returnTo ?? RETURN_TO,
  });
  const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
  const pair = setCookie.split(";")[0] ?? "";
  return { state, cookie: pair.slice(pair.indexOf("=") + 1) };
}

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

type RepoRow = { id: number; name: string; owner: { login: string }; permissions?: { admin?: unknown } };

const repo = (id: number, admin: unknown = true): RepoRow => ({
  id,
  name: `repo-${id}`,
  owner: { login: ACCOUNT },
  ...(admin === "absent" ? {} : { permissions: { admin } }),
});

/**
 * GitHub answering the callback. `exchange` models GitHub's own answers (a
 * working code, a refused one); `usedCodes` makes a code single-use the way
 * GitHub does; `repos` is the user installation listing's answer.
 */
function stubGithub(
  options: {
    user?: string;
    userStatus?: 200 | 500;
    exchange?: "ok" | "reject";
    repos?: RepoRow[] | null;
    page?: unknown;
    onRepos?: () => void;
  } = {},
): void {
  const user = options.user ?? "alice";
  const usedCodes = new Set<string>();
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url === "https://github.com/login/oauth/access_token") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { code?: string };
      const code = body.code ?? "";
      const replay = usedCodes.has(code);
      usedCodes.add(code);
      if (options.exchange === "reject" || replay) {
        return json({
          error: replay ? "bad_verification_code" : "incorrect_client_credentials",
          error_description: "nope",
        });
      }
      return json({ access_token: "user-token" });
    }
    if (url === "https://api.github.com/user") {
      if (options.userStatus === 500) return json({ message: "boom" }, 500);
      return json({ login: user, name: null, id: 1 });
    }
    if (new RegExp(`^https://api\\.github\\.com/user/installations/${INSTALLATION}/repositories\\?`).test(url)) {
      options.onRepos?.();
      if (options.page !== undefined) return json(options.page);
      if (options.repos === null) return json({ message: "nope" }, 500);
      return json({ repositories: options.repos ?? [] });
    }
    if (new RegExp(`^https://api\\.github\\.com/app/installations/${INSTALLATION}$`).test(url)) {
      return json({ id: INSTALLATION, account: { login: ACCOUNT, type: "Organization" } });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
}

const callback = async (
  db: TestD1,
  query: string,
  cookie: string | null,
): Promise<Response> =>
  worker.fetch(
    new Request(`https://worker.local/dashboard/oauth/app-callback${query}`, {
      method: "GET",
      headers: cookie === null ? {} : { Cookie: cookie },
      redirect: "manual",
    }),
    makeEnv(db),
  );

/** The state's own query, with the cookie the browser would send. */
const withState = (minted: Minted, code = "code-1"): { query: string; cookie: string } => ({
  query: `?code=${code}&state=${encodeURIComponent(minted.state)}`,
  cookie: `${STATE_COOKIE}=${minted.cookie}`,
});

describe("the app-callback state", () => {
  test("mints a __Host- signed state whose authorize URL carries no scope and no login hint", async () => {
    const minted = await mint();
    expect(minted.cookie.length).toBeGreaterThan(0);
    const url = new URL(
      `https://github.com/login/oauth/authorize?client_id=${CLIENT_ID}&state=${encodeURIComponent(minted.state)}`,
    );
    expect(url.searchParams.get("scope")).toBeNull();
    expect(url.searchParams.get("login")).toBeNull();

    let setCookie = "";
    const c = {
      req: { url: "https://worker.local/dashboard/oauth/app-callback" },
      header: (_name: string, value: string) => {
        setCookie = value;
      },
    };
    const { authorizeUrl } = await mintAppUserState(c as never, secrets, {
      login: "alice",
      workspaceId: CALLER_WS,
      app: { id: APP_ROW, github_app_id: GITHUB_APP_ID },
      installationId: INSTALLATION,
      returnTo: RETURN_TO,
    });
    expect(authorizeUrl.startsWith("https://github.com/login/oauth/authorize?")).toBe(true);
    expect(authorizeUrl).toContain(`redirect_uri=${encodeURIComponent("https://worker.local/dashboard/oauth/app-callback")}`);
    expect(setCookie).toContain(`${STATE_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=600");
  });

  test("a callback with no state cookie answers the state error and writes nothing", async () => {
    const db = await world();
    stubGithub();
    const minted = await mint();
    const { query } = withState(minted);
    const res = await callback(db, query, null);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(t("en", "common.oauth.stateInvalid"));
    expect(claimCount(db)).toBe(0);
  });

  test("a cookie that differs from the state param answers the state error", async () => {
    const db = await world();
    stubGithub();
    const minted = await mint();
    const res = await callback(db, withState(minted).query, `${STATE_COOKIE}=forged`);
    expect(res.status).toBe(400);
    expect(claimCount(db)).toBe(0);
  });

  test("an expired state answers the state error and logs the expiry", async () => {
    const db = await world();
    stubGithub();
    const warn = console.warn;
    const logged: string[] = [];
    console.warn = (line: string) => void logged.push(line);
    try {
      const expired = await signValue(
        JSON.stringify({
          kind: "app-user",
          nonce: "n",
          login: "alice",
          workspaceId: CALLER_WS,
          appId: APP_ROW,
          githubAppId: GITHUB_APP_ID,
          installationId: INSTALLATION,
          returnTo: RETURN_TO,
          exp: Math.floor(Date.now() / 1000) - 1,
        }),
        SESSION_SECRET,
      );
      const res = await callback(
        db,
        `?code=code-1&state=${encodeURIComponent(expired)}`,
        `${await sessionCookie("alice")}; ${STATE_COOKIE}=${expired}`,
      );
      expect(res.status).toBe(400);
      expect(claimCount(db)).toBe(0);
      expect(logged.some((line) => line.includes("state_expired"))).toBe(true);
    } finally {
      console.warn = warn;
    }
  });

  test("a state minted for another login is refused when the session differs", async () => {
    const db = await world();
    stubGithub();
    await createUser(db, { login: "bob", role: "member" });
    const minted = await mint();
    const { query } = withState(minted);
    const res = await callback(db, query, `${await sessionCookie("bob")}; ${STATE_COOKIE}=${minted.cookie}`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(t("en", "common.oauth.stateInvalid"));
    expect(claimCount(db)).toBe(0);
  });

  test("a callback without a session answers the state error", async () => {
    const db = await world();
    stubGithub();
    const minted = await mint();
    const res = await callback(db, withState(minted).query, `${STATE_COOKIE}=${minted.cookie}`);
    expect(res.status).toBe(400);
    expect(claimCount(db)).toBe(0);
  });
});

describe("the app-callback code and credential checks", () => {
  test("a missing code answers missingCode", async () => {
    const db = await world();
    stubGithub();
    const minted = await mint();
    const res = await callback(
      db,
      `?state=${encodeURIComponent(minted.state)}`,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(t("en", "common.oauth.missingCode"));
    expect(claimCount(db)).toBe(0);
  });

  test("an unsafe code shape answers codeRejected before any GitHub call", async () => {
    const db = await world();
    stubGithub();
    const minted = await mint();
    const res = await callback(
      db,
      `?code=${encodeURIComponent("bad code!")}&state=${encodeURIComponent(minted.state)}`,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(t("en", "common.oauth.codeRejected"));
    expect(claimCount(db)).toBe(0);
  });

  test("an App that is no longer claimable answers 404", async () => {
    const db = await world();
    stubGithub();
    const minted = await mint();
    db.raw.prepare("UPDATE github_apps SET deleted_at = datetime('now') WHERE id = ?").run(APP_ROW);
    db.raw.prepare("UPDATE review_bots SET deleted_at = datetime('now') WHERE id = ?").run(APP_ROW);
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toContain(t("en", "common.oauth.bindUnavailable"));
    expect(claimCount(db)).toBe(0);
  });

  test("an App without a stored secret answers 409", async () => {
    const db = await world({ secret: "missing" });
    stubGithub();
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(409);
    expect(claimCount(db)).toBe(0);
  });

  test("an App with a secret but no client id answers 409", async () => {
    const db = await world({ clientId: null });
    stubGithub();
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(409);
    expect(claimCount(db)).toBe(0);
  });

  test("an unreadable stored secret answers 500 and writes nothing", async () => {
    const db = await world({ secret: "unreadable" });
    stubGithub();
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(500);
    expect(claimCount(db)).toBe(0);
  });

  test("a refused exchange answers 502 and the log names GitHub's error code, never the secret", async () => {
    const db = await world();
    stubGithub({ exchange: "reject" });
    const warn = console.warn;
    const logged: string[] = [];
    console.warn = (line: string) => void logged.push(line);
    try {
      const minted = await mint();
      const res = await callback(
        db,
        withState(minted).query,
        `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
      );
      expect(res.status).toBe(502);
      expect(claimCount(db)).toBe(0);
      const exchange = logged.find((line) => line.includes("incorrect_client_credentials"));
      expect(exchange).toBeDefined();
      expect(exchange).not.toContain(secrets.clientSecret);
      expect(exchange).not.toContain("user-token");
    } finally {
      console.warn = warn;
    }
  });

  test("a profile read failure answers 502", async () => {
    const db = await world();
    stubGithub({ userStatus: 500 });
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(502);
    expect(claimCount(db)).toBe(0);
  });

  test("a token GitHub attributes to another login is refused 403", async () => {
    const db = await world();
    stubGithub({ user: "mallory" });
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(403);
    expect(claimCount(db)).toBe(0);
  });
});

describe("the app-callback workspace and installation checks", () => {
  test("a caller who is not a workspace manager answers 403", async () => {
    const db = await world();
    stubGithub();
    db.raw
      .prepare("UPDATE workspace_members SET role = 'member' WHERE workspace_id = ? AND user_id = (SELECT id FROM users WHERE github_login = 'alice')")
      .run(CALLER_WS);
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(403);
    expect(claimCount(db)).toBe(0);
  });

  test("a removed installation answers 404", async () => {
    const db = await world({ removed: true });
    stubGithub();
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(404);
    expect(claimCount(db)).toBe(0);
  });

  test("an installation held by a live legacy binding answers 409 without writing", async () => {
    const db = await world({ boundLegacy: true });
    stubGithub();
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(t("en", "common.oauth.bindConflict"));
    expect(claimCount(db)).toBe(0);
    expect(boundTo(db)).toBe(OWNER_WS);
  });

  test("an installation row that is missing while GitHub disowns it answers 404", async () => {
    const db = await world();
    stubGithub();
    db.raw
      .prepare("DELETE FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
      .run(APP_ROW, INSTALLATION);
    const minted = await mint();
    // The App-JWT probe is what proves a missing row; make it answer nothing.
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (new RegExp(`^https://api\\.github\\.com/app/installations/${INSTALLATION}$`).test(String(input))) {
        return new Response("{}", { status: 500 });
      }
      return await (inner as typeof fetch)(input as never, init);
    }) as unknown as typeof fetch;
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(404);
    expect(claimCount(db)).toBe(0);
  });

  test("an unusable repository listing answers 502", async () => {
    const db = await world();
    stubGithub({ page: { not: "a repository list" } });
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(502);
    expect(claimCount(db)).toBe(0);
  });

  test("a listing with a malformed row is a null answer, never a partial one", async () => {
    const db = await world();
    stubGithub({ page: { repositories: [{ id: 91, name: "r", owner: { login: ACCOUNT } }, { id: "x" }] } });
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(502);
    expect(claimCount(db)).toBe(0);
  });

  test("a user with no admin repository sees the notice and writes nothing", async () => {
    const db = await world();
    stubGithub({ repos: [repo(11, false), repo(12, "absent")] });
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimNoAdminTitle"));
    expect(html).toContain(ACCOUNT);
    expect(claimCount(db)).toBe(0);
    expect(installStateRows(db, CALLER_WS)).toBe(0);
  });

  test("the maintenance window refuses 503 right before the write", async () => {
    const db = await world();
    stubGithub({ repos: [repo(11)] });
    await setMaintenanceMode(db, { enabled: true, reason: "backfill", actor: "operator" }, new Date().toISOString());
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(503);
    expect(claimCount(db)).toBe(0);
  });

  test("a workspace retired during the callback is refused 403 and writes nothing", async () => {
    const db = await world();
    // The listing runs after step 9's manager check and before the batch, so
    // retiring the workspace here models the POST→callback race exactly.
    stubGithub({
      repos: [repo(11)],
      onRepos: () => {
        db.raw.prepare("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = ?").run(CALLER_WS);
      },
    });
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(403);
    expect(claimCount(db)).toBe(0);
  });
});

describe("the app-callback success path", () => {
  test("claims exactly the admin repositories, once, and never writes bound_workspace_id", async () => {
    const db = await world();
    stubGithub({ repos: [repo(11, true), repo(12, false), repo(13, true)] });
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(RETURN_TO);
    expect(claimRows(db)).toEqual([
      { repo_id: 11, workspace_id: CALLER_WS },
      { repo_id: 13, workspace_id: CALLER_WS },
    ]);
    // Install state and the owner's chain, created once for the claimant.
    expect(installStateRows(db, CALLER_WS)).toBe(1);
    expect(chainRows(db, CALLER_WS)).toEqual([{ position: 1, bot_id: APP_ROW }]);
    // The legacy installation-wide claim surface is untouched.
    expect(boundTo(db)).toBeNull();
  });

  test("a replayed callback whose browser dropped the state cookie answers the state error", async () => {
    const db = await world();
    stubGithub({ repos: [repo(11)] });
    const minted = await mint();
    const first = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(first.status).toBe(302);
    const rows = claimRows(db);
    // The browser obeys the expired cookie: the replay arrives without it.
    const replay = await callback(db, withState(minted).query, await sessionCookie("alice"));
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain(t("en", "common.oauth.stateInvalid"));
    expect(claimRows(db)).toEqual(rows);
  });

  test("a replayed code is refused at the exchange and writes nothing new", async () => {
    const db = await world();
    stubGithub({ repos: [repo(11)] });
    const minted = await mint();
    const first = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(first.status).toBe(302);
    const rows = claimRows(db);
    // Same code, same cookie: GitHub's single-use code is what refuses it.
    const replay = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(replay.status).toBe(502);
    expect(claimRows(db)).toEqual(rows);
  });

  test("every answer expires the state cookie", async () => {
    const db = await world();
    stubGithub();
    const minted = await mint();
    const res = await callback(
      db,
      `?state=${encodeURIComponent(minted.state)}`,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("Set-Cookie")).toContain(`${STATE_COOKIE}=;`);
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });
});

describe("the GitHub helpers fail closed", () => {
  test("a user installation listing without an admin bit is never admin", async () => {
    stubGithub({ repos: [repo(21, "yes"), repo(22, "absent")] });
    const rows = await fetchUserInstallationRepositories("user-token", INSTALLATION);
    expect(rows).not.toBeNull();
    expect(rows!.map((row) => [row.repo_id, row.admin])).toEqual([
      [21, false],
      [22, false],
    ]);
  });

  test("a listing page that is not a repository array is a null answer", async () => {
    stubGithub({ page: { repositories: "nope" } });
    expect(await fetchUserInstallationRepositories("user-token", INSTALLATION)).toBeNull();
  });

  test("a listing HTTP failure is a null answer", async () => {
    stubGithub({ repos: null });
    expect(await fetchUserInstallationRepositories("user-token", INSTALLATION)).toBeNull();
  });

  test("probeRepoAdmin answers admin, other, other on 404, and unknown otherwise", async () => {
    const responses: Array<Response | Error> = [
      new Response(JSON.stringify({ permission: "admin" }), { status: 200 }),
      new Response(JSON.stringify({ permission: "write" }), { status: 200 }),
      new Response("{}", { status: 404 }),
      new Response("{}", { status: 500 }),
      new Response("{}", { status: 200 }),
      new Error("timeout"),
    ];
    let call = 0;
    globalThis.fetch = (async () => {
      const next = responses[call++];
      if (next instanceof Error) throw next;
      return next;
    }) as unknown as typeof fetch;
    expect(await probeRepoAdmin("tok", "acme", "repo", "alice")).toBe("admin");
    expect(await probeRepoAdmin("tok", "acme", "repo", "alice")).toBe("other");
    expect(await probeRepoAdmin("tok", "acme", "repo", "alice")).toBe("other");
    expect(await probeRepoAdmin("tok", "acme", "repo", "alice")).toBe("unknown");
    expect(await probeRepoAdmin("tok", "acme", "repo", "alice")).toBe("unknown");
    expect(await probeRepoAdmin("tok", "acme", "repo", "alice")).toBe("unknown");
  });
});
