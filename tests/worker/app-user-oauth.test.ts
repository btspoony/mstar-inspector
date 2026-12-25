/**
 * The App USER authorization's callback matrix (v130 Task 2).
 *
 * `GET /dashboard/oauth/app-callback` proves, in this order, the signed state,
 * the session, the code, the App and its stored credential, the user GitHub
 * attributes to that code, the caller's management of the state's workspace,
 * the installation's visibility, and — per repository — the user's admin bit
 * and the maintenance window. Only then does it write:
 *
 * - `add-repositories` creates (or revives) one live `review_targets` row per
 *   repository the caller selected and GitHub still shows with admin;
 * - `attach`/`connect` write the installation attachment alone, and never a
 *   repository row. Attachment and install state are separate tables.
 *
 * The retired `installation_repo_claims` table is never read, written or
 * deleted by this callback: the matrix pins it to zero rows (or to whatever
 * the world seeded) so a regression that resurrects it fails here. Refusals
 * write no live target and no attachment state, as their intent applies.
 * GitHub is stubbed at the `fetch` boundary; no live call is made.
 */
import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue, signValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import { setMaintenanceMode } from "../../src/dashboard/runtime-config-store";
import { fetchUserInstallationRepositories } from "../../src/dashboard/github-app-metadata";
import { installationVisibility } from "../../src/dashboard/oauth";
import { mintAppUserState, readSetupAdmitTicket } from "../../src/dashboard/index";
import { createMigratedTestD1, seedDefaultMemberships, seedTarget, type TestD1 } from "../store/helpers";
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
/** The APP's stored OAuth client id (migration 0130) — what the callback exchanges with. */
const APP_CLIENT_ID = "app-store-client-id";
/** The DASHBOARD's own OAuth app id — a different app; using it is the F-001 bug. */
const GLOBAL_OAUTH_CLIENT_ID = "oauth-client-id";
const ACCOUNT = "acme-org";

function makeEnv(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: GLOBAL_OAUTH_CLIENT_ID,
    GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as unknown as Env;
}

const secrets = {
  clientId: GLOBAL_OAUTH_CLIENT_ID,
  clientSecret: "app-client-secret",
  sessionSecret: SESSION_SECRET,
};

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
    /** The calling workspace already attached the installation. */
    attached?: boolean;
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
      options.clientId === undefined ? APP_CLIENT_ID : options.clientId,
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
  if (options.attached === true) {
    db.raw
      .prepare(
        "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, ?, ?, datetime('now'))",
      )
      .run(APP_ROW, INSTALLATION, CALLER_WS);
  }
  return db;
}

const claimCount = (db: TestD1): number =>
  (db.raw.query("SELECT COUNT(*) AS n FROM installation_repo_claims WHERE app_id = ?").get(APP_ROW) as { n: number }).n;

const claimRows = (db: TestD1): Array<{ repo_id: number; workspace_id: string }> =>
  db.raw
    .query("SELECT repo_id, workspace_id FROM installation_repo_claims WHERE app_id = ? ORDER BY repo_id")
    .all(APP_ROW) as Array<{ repo_id: number; workspace_id: string }>;

const targetRepoIds = (db: TestD1): number[] =>
  (
    db.raw
      .query("SELECT repo_id FROM review_targets WHERE app_id = ? AND deleted_at IS NULL ORDER BY repo_id")
      .all(APP_ROW) as Array<{ repo_id: number }>
  ).map((row) => row.repo_id);

const installStateRows = (db: TestD1, workspaceId: string): number =>
  (
    db.raw
      .query("SELECT COUNT(*) AS n FROM app_installations WHERE github_app_id = ? AND workspace_id = ?")
      .get(APP_ROW, workspaceId) as { n: number }
  ).n;

const boundTo = (db: TestD1): string | null =>
  (
    db.raw
      .query("SELECT bound_workspace_id FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
      .get(APP_ROW, INSTALLATION) as { bound_workspace_id: string | null }
  ).bound_workspace_id;

const workspaceInstallations = (db: TestD1, workspaceId: string): number[] =>
  (
    db.raw
      .query(
        "SELECT installation_id FROM workspace_installations WHERE app_id = ? AND workspace_id = ? ORDER BY installation_id",
      )
      .all(APP_ROW, workspaceId) as Array<{ installation_id: number }>
  ).map((row) => row.installation_id);

type Minted = { state: string; cookie: string };

type MintOverrides = Partial<{
  login: string;
  workspaceId: string;
  repos: Array<[number, number]>;
  clientId: string | null;
  intent: "attach" | "connect";
  installationId: number;
}>;

const mintContext = () => {
  const headers: string[] = [];
  return {
    headers,
    c: {
      req: { url: "https://worker.local/dashboard/oauth/app-callback" },
      header: (_name: string, value: string) => {
        headers.push(value);
      },
    },
  };
};

async function mint(overrides: MintOverrides = {}): Promise<Minted> {
  const { c, headers } = mintContext();
  const intent =
    overrides.intent === "attach"
      ? { intent: "attach" as const, installationId: overrides.installationId ?? INSTALLATION }
      : overrides.intent === "connect"
        ? { intent: "connect" as const }
        : { intent: "add-repositories" as const, repos: overrides.repos ?? [[11, INSTALLATION]] };
  const minted = await mintAppUserState(c as never, secrets, {
    login: overrides.login ?? "alice",
    workspaceId: overrides.workspaceId ?? CALLER_WS,
    app: {
      id: APP_ROW,
      github_app_id: GITHUB_APP_ID,
      client_id: overrides.clientId === undefined ? APP_CLIENT_ID : overrides.clientId,
    },
    ...intent,
  });
  if (minted === null) throw new Error("mint refused: no App client id");
  const state = new URL(minted.authorizeUrl).searchParams.get("state") ?? "";
  const pair = headers[0]?.split(";")[0] ?? "";
  return { state, cookie: pair.slice(pair.indexOf("=") + 1) };
}

const origFetch = globalThis.fetch;
const origNow = Date.now;
afterEach(() => {
  globalThis.fetch = origFetch;
  Date.now = origNow;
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
    userCreatedAt?: string | null;
    userStatus?: 200 | 500;
    exchange?: "ok" | "reject";
    repos?: RepoRow[] | null;
    page?: unknown;
    /**
     * A paginated user listing: one entry per page, each `Link`-chained to the
     * next. `burnBudget` marks a page whose answer exhausts the listing budget,
     * so the walk stops with a page still queued.
     */
    paged?: { pages: RepoRow[][]; burnBudgetOn?: number };
    onRepos?: () => void;
    onExchange?: (body: { client_id?: unknown; client_secret?: unknown; redirect_uri?: unknown }) => void;
    /** `GET /user/installations`: default lists INSTALLATION for this App; null is an upstream failure. */
    installations?: Array<{ id: number; app_id?: number }> | null;
    /** The listing's answer after the first call (the per-installation visibility check). */
    visibilityInstallations?: Array<{ id: number; app_id?: number }> | null;
    /** A malformed `GET /user/installations` payload. */
    malformedInstallations?: boolean;
    /** Installation ids whose App-JWT account read answers 404. */
    missingAccounts?: number[];
  } = {},
): { calls: string[] } {
  const calls: string[] = [];
  const realNow = Date.now;
  let clock = realNow();
  let pageIndex = 0;
  let userInstallationsCalls = 0;
  const user = options.user ?? "alice";
  const usedCodes = new Set<string>();
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const page = (body: unknown, hasNext: boolean, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: {
          "content-type": "application/json",
          ...(hasNext
            ? {
                link: `<https://api.github.com/user/installations/${INSTALLATION}/repositories?per_page=100&page=${pageIndex + 1}>; rel="next"`,
              }
            : {}),
          ...headers,
        },
      });
    if (url === "https://github.com/login/oauth/access_token") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        code?: string;
        client_id?: unknown;
        client_secret?: unknown;
        redirect_uri?: unknown;
      };
      options.onExchange?.(body);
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
      return json({
        login: user,
        name: null,
        id: 1,
        ...(options.userCreatedAt === undefined ? {} : { created_at: options.userCreatedAt }),
      });
    }
    if (new RegExp(`^https://api\\.github\\.com/user/installations/${INSTALLATION}/repositories\\?`).test(url)) {
      options.onRepos?.();
      if (options.paged !== undefined) {
        const rows = options.paged.pages[pageIndex] ?? [];
        const hasNext = pageIndex + 1 < options.paged.pages.length;
        pageIndex += 1;
        if (options.paged.burnBudgetOn === pageIndex) clock += 6_000;
        return page({ repositories: rows }, hasNext);
      }
      if (options.page !== undefined) return json(options.page);
      if (options.repos === null) return json({ message: "nope" }, 500);
      return json({ repositories: options.repos ?? [] });
    }
    if (/^https:\/\/api\.github\.com\/user\/installations(\?|$)/.test(url)) {
      userInstallationsCalls += 1;
      const selected =
        userInstallationsCalls > 1 && options.visibilityInstallations !== undefined
          ? options.visibilityInstallations
          : options.installations;
      if (selected === null) return json({ message: "nope" }, 500);
      if (options.malformedInstallations === true) return json({ installations: "nope" });
      const rows = selected ?? [{ id: INSTALLATION, app_id: GITHUB_APP_ID }];
      return json({ installations: rows.map((row) => ({ id: row.id, app_id: row.app_id ?? GITHUB_APP_ID })) });
    }
    const appInstallation = /^https:\/\/api\.github\.com\/app\/installations\/(\d+)$/.exec(url);
    if (appInstallation !== null) {
      const id = Number(appInstallation[1]);
      if (options.missingAccounts?.includes(id)) return json({ message: "Not Found" }, 404);
      return json({ id, account: { login: ACCOUNT, type: "Organization" } });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
  // The paginated fixture controls the clock so a budget exhaustion is
  // deterministic; every other stub keeps the real clock. The file-level
  // `afterEach` restores it.
  if (options.paged !== undefined) Date.now = () => clock;
  return { calls };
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
  test("mints a __Host- signed state whose authorize URL carries the App's client id, no scope and no login hint", async () => {
    const { c, headers } = mintContext();
    const minted = await mintAppUserState(c as never, secrets, {
      login: "alice",
      workspaceId: CALLER_WS,
      app: { id: APP_ROW, github_app_id: GITHUB_APP_ID, client_id: APP_CLIENT_ID },
      intent: "add-repositories",
      repos: [[11, INSTALLATION]],
    });
    expect(minted).not.toBeNull();
    const url = new URL(minted!.authorizeUrl);
    // F-001: the URL must name the APP's client id — the one the callback
    // exchanges with — never the dashboard's own OAuth app.
    expect(url.searchParams.get("client_id")).toBe(APP_CLIENT_ID);
    expect(url.searchParams.get("client_id")).not.toBe(GLOBAL_OAUTH_CLIENT_ID);
    expect(url.searchParams.get("client_id")).not.toBe(secrets.clientId);
    expect(url.searchParams.get("scope")).toBeNull();
    expect(url.searchParams.get("login")).toBeNull();
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://worker.local/dashboard/oauth/app-callback",
    );
    expect(url.searchParams.get("state")).not.toBeNull();

    const setCookie = headers.at(-1) ?? "";
    expect(setCookie).toContain(`${STATE_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=600");
  });

  test("an App with no stored client id mints nothing and sets no cookie", async () => {
    const { c, headers } = mintContext();
    const minted = await mintAppUserState(c as never, secrets, {
      login: "alice",
      workspaceId: CALLER_WS,
      app: { id: APP_ROW, github_app_id: GITHUB_APP_ID, client_id: null },
      intent: "add-repositories",
      repos: [[11, INSTALLATION]],
    });
    expect(minted).toBeNull();
    expect(headers).toEqual([]);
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
          intent: "add-repositories",
          repos: [[11, INSTALLATION]],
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

  test("a missing installation row never invents a repository: the user listing is the only proof", async () => {
    const db = await world();
    stubGithub();
    db.raw
      .prepare("DELETE FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
      .run(APP_ROW, INSTALLATION);
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    // The listing grants no repository, so the selected id is refused as
    // not-installed; no claim and no target are written off the state alone.
    expect(res.status).toBe(200);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([]);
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
    // Both selected repositories are named as refused: GitHub does not call
    // this login an admin of either, so neither is claimed.
    expect(html).toContain('<span class="repo">acme-org/repo-11</span>');
    expect(html).toContain(t("en", "apps.health.outcome.refused"));
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([]);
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

  test("a workspace retired during the callback writes nothing", async () => {
    const db = await world();
    // The listing runs after step 9's manager check and before the write
    // batch, so retiring the workspace here models the POST→callback race.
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
    // The guarded claim/target batch re-reads the workspace and App inside the
    // write: a retired workspace's membership no longer grants manager
    // authority, so the attempt is refused and no row is written.
    expect(res.status).toBe(403);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([]);
  });
});

describe("the app-callback success path", () => {
  test("creates exactly the selected admin repositories, once, and never writes a claim or bound_workspace_id", async () => {
    const db = await world({ attached: true });
    const exchanged: Array<{ client_id?: unknown; client_secret?: unknown; redirect_uri?: unknown }> = [];
    stubGithub({
      repos: [repo(11, true), repo(12, false), repo(13, true)],
      onExchange: (body) => exchanged.push(body),
    });
    const minted = await mint({ repos: [[11, INSTALLATION], [12, INSTALLATION], [13, INSTALLATION]] });
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.authorizationResultHeading", { workspace: "Default" }));
    // The result page names what landed and what GitHub refused.
    expect(html).toContain('<span class="repo">acme-org/repo-11</span>');
    expect(html).toContain('<span class="repo">acme-org/repo-13</span>');
    expect(html).toContain('<span class="repo">acme-org/repo-12</span>');
    expect(html).toContain(`href="/dashboard/${CALLER_WS}/repos"`);
    // F-001's other half: the code is exchanged with the SAME App the
    // authorize URL named — its stored client id and secret, not the
    // dashboard's OAuth app.
    expect(exchanged).toHaveLength(1);
    expect(exchanged[0]!.client_id).toBe(APP_CLIENT_ID);
    expect(exchanged[0]!.client_id).not.toBe(GLOBAL_OAUTH_CLIENT_ID);
    expect(exchanged[0]!.client_secret).toBe(secrets.clientSecret);
    expect(exchanged[0]!.redirect_uri).toBe("https://worker.local/dashboard/oauth/app-callback");
    // Only the admin repositories became live targets; repo 12 is refused, and
    // no repository claim row is written.
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([11, 13]);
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
    expect(first.status).toBe(200);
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
    expect(first.status).toBe(200);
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

describe("a large installation is listed, not capped", () => {
  /** `pages` pages of 100 admin repositories each, the first id derived from the page. */
  const pagedRepos = (pages: number): RepoRow[][] =>
    Array.from({ length: pages }, (_, page) =>
      Array.from({ length: 100 }, (_, index) => repo(page * 100 + index + 1)),
    );

  test("a 6-page installation is listed fully, and only the selected repository becomes a target", async () => {
    const db = await world({ attached: true });
    const pages = pagedRepos(6);
    const github = stubGithub({ paged: { pages } });
    // The state names one repository on the last page; the walk must read every
    // page to prove it exists and is administered.
    const minted = await mint({ repos: [[600, INSTALLATION]] });
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(200);
    // All six pages were read: the old 5-page ceiling would have refused here.
    expect(github.calls.filter((url) => url.includes("/user/installations/"))).toHaveLength(6);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([600]);
    expect(boundTo(db)).toBeNull();
  });

  test("an installation whose listing outruns the budget answers an actionable notice, not a retry loop", async () => {
    const db = await world();
    const github = stubGithub({ paged: { pages: pagedRepos(3), burnBudgetOn: 1 } });
    const minted = await mint();
    const res = await callback(
      db,
      withState(minted).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );
    expect(res.status).toBe(413);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.setupTooLargeTitle"));
    // The face is HTML-escaped; the copy itself must reach the reader intact.
    expect(html.replaceAll("&#39;", "'")).toContain(
      t("en", "settings.setupTooLarge", { id: String(INSTALLATION) }),
    );
    // Actionable: it names the remedy, and is not the sign-in-failed page.
    expect(html).toContain("smaller groups of repositories");
    expect(html).not.toContain(t("en", "common.error.signInErrorTitle"));
    expect(claimCount(db)).toBe(0);
    expect(installStateRows(db, CALLER_WS)).toBe(0);
    // One page was read; the budget refusal happens before the next fetch.
    expect(github.calls.filter((url) => url.includes("/user/installations/"))).toHaveLength(1);
  });
});

describe("credentialed attach and connect use installation visibility", () => {
  const run = async (
    db: TestD1,
    minted: Minted,
    code = "code-1",
  ): Promise<Response> =>
    await callback(
      db,
      withState(minted, code).query,
      `${await sessionCookie("alice")}; ${STATE_COOKIE}=${minted.cookie}`,
    );

  test("attach succeeds for a visible live installation with no repositories", async () => {
    const db = await world();
    const github = stubGithub({ installations: [{ id: INSTALLATION }] });
    const minted = await mint({ intent: "attach" });
    const res = await run(db, minted);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `/dashboard/${CALLER_WS}/onboarding?app=${GITHUB_APP_ID}&installation=${INSTALLATION}`,
    );
    expect(res.headers.getSetCookie().some((value) => value.startsWith("__Host-mstar-setup-admit="))).toBe(true);
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([INSTALLATION]);
    expect(installStateRows(db, CALLER_WS)).toBe(1);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([]);
    expect(boundTo(db)).toBeNull();
    expect(github.calls.some((url) => /\/user\/memberships|\/orgs\//.test(url))).toBe(false);
    expect(github.calls.some((url) => url.includes("/repositories"))).toBe(true);
  });

  test("a successful callback persists the GitHub account creation instant", async () => {
    const db = await world();
    stubGithub({ installations: [{ id: INSTALLATION }], userCreatedAt: "2020-01-02T03:04:05Z" });
    const minted = await mint({ intent: "attach" });
    const res = await run(db, minted);
    expect(res.status).toBe(302);
    expect(
      db.raw.query("SELECT github_created_at AS v FROM users WHERE github_login = 'alice'").get(),
    ).toEqual({ v: "2020-01-02T03:04:05.000Z" });
  });

  test("a callback without created_at preserves the stored account creation instant", async () => {
    const db = await world();
    db.raw
      .prepare("UPDATE users SET github_created_at = '2020-01-02T03:04:05.000Z' WHERE github_login = 'alice'")
      .run();
    stubGithub({ installations: [{ id: INSTALLATION }] });
    const minted = await mint({ intent: "attach" });
    const res = await run(db, minted);
    expect(res.status).toBe(302);
    expect(
      db.raw.query("SELECT github_created_at AS v FROM users WHERE github_login = 'alice'").get(),
    ).toEqual({ v: "2020-01-02T03:04:05.000Z" });
  });

  test("attach fails closed when the installation is not visible", async () => {
    const db = await world();
    const github = stubGithub({ installations: [{ id: INSTALLATION + 1 }] });
    const minted = await mint({ intent: "attach" });
    const res = await run(db, minted);
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain(t("en", "common.oauth.installationNotVisible"));
    expect(html).not.toContain(t("en", "common.oauth.accountAdminRequired"));
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([]);
    expect(installStateRows(db, CALLER_WS)).toBe(0);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([]);
    expect(boundTo(db)).toBeNull();
    expect(github.calls.some((url) => /\/user\/memberships|\/orgs\//.test(url))).toBe(false);
  });

  test("attach fails closed when the visibility listing is unavailable", async () => {
    const db = await world();
    stubGithub({ installations: null });
    const minted = await mint({ intent: "attach" });
    const res = await run(db, minted);
    expect(res.status).toBe(502);
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([]);
    expect(installStateRows(db, CALLER_WS)).toBe(0);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([]);
  });

  test("attach fails closed on a malformed visibility listing", async () => {
    const db = await world();
    stubGithub({ malformedInstallations: true });
    const minted = await mint({ intent: "attach" });
    const res = await run(db, minted);
    expect(res.status).toBe(502);
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([]);
    expect(installStateRows(db, CALLER_WS)).toBe(0);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([]);
  });

  test("attach fails closed when the App JWT cannot read the installation", async () => {
    const db = await world();
    stubGithub({ installations: [{ id: INSTALLATION }], missingAccounts: [INSTALLATION] });
    const minted = await mint({ intent: "attach" });
    const res = await run(db, minted);
    expect(res.status).toBe(502);
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([]);
    expect(installStateRows(db, CALLER_WS)).toBe(0);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([]);
  });

  test("attach fails closed for a removed installation before visibility proof", async () => {
    const db = await world({ removed: true });
    // GitHub no longer lists a truly removed installation; the tombstone still wins.
    stubGithub({ installations: [] });
    const minted = await mint({ intent: "attach" });
    const res = await run(db, minted);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain(t("en", "common.oauth.bindUnavailable"));
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([]);
    expect(installStateRows(db, CALLER_WS)).toBe(0);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([]);
  });

  test("attach still refuses a live legacy binding held by another workspace", async () => {
    const db = await world({ boundLegacy: true });
    stubGithub({ installations: [{ id: INSTALLATION }] });
    const minted = await mint({ intent: "attach" });
    const res = await run(db, minted);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(t("en", "common.oauth.bindConflict"));
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([]);
    expect(installStateRows(db, CALLER_WS)).toBe(0);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([]);
    expect(boundTo(db)).toBe(OWNER_WS);
  });

  test("connect attaches a single visible live installation, skips an unreadable one, and redirects to onboarding with admit cookie", async () => {
    const db = await world();
    const other = INSTALLATION + 1;
    const github = stubGithub({
      installations: [{ id: INSTALLATION }, { id: other }],
      missingAccounts: [other],
      repos: [repo(11, true), repo(12, false), repo(13, true), repo(14, true)],
    });
    // Repo 13 is already added in caller workspace; repo 14 is occupied by owner workspace.
    seedTarget(db, APP_ROW, {
      id: "t-own",
      workspaceId: CALLER_WS,
      repoId: 13,
      repoOwner: ACCOUNT,
      repoName: "repo-13",
    });
    seedTarget(db, APP_ROW, {
      id: "t-other",
      workspaceId: OWNER_WS,
      repoId: 14,
      repoOwner: ACCOUNT,
      repoName: "repo-14",
    });
    const minted = await mint({ intent: "connect" });
    const res = await run(db, minted);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `/dashboard/${CALLER_WS}/onboarding?app=${GITHUB_APP_ID}&installation=${INSTALLATION}`,
    );
    const admitHeader = res.headers
      .getSetCookie()
      .find((value) => value.startsWith("__Host-mstar-setup-admit="));
    expect(admitHeader).toBeDefined();
    const pair = admitHeader!.split(";")[0]!;
    const read = await readSetupAdmitTicket(pair.slice(pair.indexOf("=") + 1), SESSION_SECRET);
    expect(read.status).toBe("valid");
    if (read.status === "valid") {
      expect(read.ticket.installationId).toBe(INSTALLATION);
      expect(read.ticket.fallbackRequired).toBe(false);
      expect(read.ticket.adminRepoIds).toEqual([11, 13]);
      expect(read.ticket.repositories).toEqual([
        { repo_id: 11, owner: ACCOUNT, name: "repo-11", alreadyAdded: false },
        { repo_id: 13, owner: ACCOUNT, name: "repo-13", alreadyAdded: true },
      ]);
      expect(read.ticket.excludedNonAdminCount).toBe(1);
      expect(read.ticket.excludedOtherWorkspaceCount).toBe(1);
    }
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([INSTALLATION]);
    expect(installStateRows(db, CALLER_WS)).toBe(1);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([13, 14]);
    expect(boundTo(db)).toBeNull();
    expect(github.calls.some((url) => /\/user\/installations(\?|$)/.test(url))).toBe(true);
    expect(github.calls.some((url) => url.endsWith(`/app/installations/${other}`))).toBe(true);
    expect(github.calls.some((url) => /\/user\/memberships|\/orgs\//.test(url))).toBe(false);
  });

  test("connect with one attached installation degrades to fallbackRequired ticket when repo listing fails", async () => {
    const db = await world();
    stubGithub({ installations: [{ id: INSTALLATION }], repos: null });
    const minted = await mint({ intent: "connect" });
    const res = await run(db, minted);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `/dashboard/${CALLER_WS}/onboarding?app=${GITHUB_APP_ID}&installation=${INSTALLATION}`,
    );
    const admitHeader = res.headers
      .getSetCookie()
      .find((value) => value.startsWith("__Host-mstar-setup-admit="));
    expect(admitHeader).toBeDefined();
    const pair = admitHeader!.split(";")[0]!;
    const read = await readSetupAdmitTicket(pair.slice(pair.indexOf("=") + 1), SESSION_SECRET);
    expect(read.status).toBe("valid");
    if (read.status === "valid") {
      expect(read.ticket.fallbackRequired).toBe(true);
      expect(read.ticket.adminRepoIds).toEqual([]);
      expect(read.ticket.repositories).toEqual([]);
      expect(read.ticket.excludedNonAdminCount).toBe(0);
      expect(read.ticket.excludedOtherWorkspaceCount).toBe(0);
    }
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([INSTALLATION]);
  });

  test("connect with one attached installation degrades to fallbackRequired ticket when occupancy lookup throws", async () => {
    const db = await world();
    stubGithub({
      installations: [{ id: INSTALLATION }],
      repos: [repo(101, true)],
    });
    const origPrepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (sql.includes("FROM review_targets t") && sql.includes("lower(t.repo_owner)")) {
        return {
          bind: () => ({
            all: async () => {
              throw new Error("occupancy unavailable");
            },
          }),
        };
      }
      return origPrepare(sql);
    }) as typeof db.prepare;
    const minted = await mint({ intent: "connect" });
    const res = await run(db, minted);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `/dashboard/${CALLER_WS}/onboarding?app=${GITHUB_APP_ID}&installation=${INSTALLATION}`,
    );
    const admitHeader = res.headers
      .getSetCookie()
      .find((value) => value.startsWith("__Host-mstar-setup-admit="));
    expect(admitHeader).toBeDefined();
    const pair = admitHeader!.split(";")[0]!;
    const read = await readSetupAdmitTicket(pair.slice(pair.indexOf("=") + 1), SESSION_SECRET);
    expect(read.status).toBe("valid");
    if (read.status === "valid") {
      expect(read.ticket.fallbackRequired).toBe(true);
      expect(read.ticket.adminRepoIds).toEqual([]);
      expect(read.ticket.repositories).toEqual([]);
      expect(read.ticket.excludedNonAdminCount).toBe(0);
      expect(read.ticket.excludedOtherWorkspaceCount).toBe(0);
    }
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([INSTALLATION]);
  });

  test("connect with multiple attached installations redirects to apps page with no admit cookie", async () => {
    const db = await world();
    const other = INSTALLATION + 1;
    await createReviewBotsStore(db).upsertInstallation({
      appId: APP_ROW,
      installationId: other,
      accountLogin: "other-org",
      authoritative: true,
    });
    const github = stubGithub({ installations: [{ id: INSTALLATION }, { id: other }] });
    const minted = await mint({ intent: "connect" });
    const res = await run(db, minted);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/dashboard/${CALLER_WS}/apps?install=${GITHUB_APP_ID}`);
    expect(res.headers.getSetCookie().some((value) => value.startsWith("__Host-mstar-setup-admit="))).toBe(false);
    expect(github.calls.some((url) => url.includes("/repositories"))).toBe(false);
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([INSTALLATION, other]);
  });

  test("connect with zero approved installations redirects to apps page with no admit cookie", async () => {
    const db = await world();
    const github = stubGithub({ installations: [] });
    const minted = await mint({ intent: "connect" });
    const res = await run(db, minted);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/dashboard/${CALLER_WS}/apps?install=${GITHUB_APP_ID}`);
    expect(res.headers.getSetCookie().some((value) => value.startsWith("__Host-mstar-setup-admit="))).toBe(false);
    expect(github.calls.some((url) => url.includes("/repositories"))).toBe(false);
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([]);
  });

  test("connect excludes legacy bound_workspace_id installations owned by another workspace", async () => {
    const db = await world({ boundLegacy: true });
    const other = INSTALLATION + 1;
    await createReviewBotsStore(db).upsertInstallation({
      appId: APP_ROW,
      installationId: other,
      accountLogin: "second-org",
      authoritative: true,
    });
    const orig = globalThis.fetch;
    stubGithub({ installations: [{ id: INSTALLATION }, { id: other }] });
    const baseFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (new RegExp(`^https://api\\.github\\.com/user/installations/${other}/repositories\\?`).test(url)) {
        return new Response(JSON.stringify({ repositories: [repo(21, true)] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return baseFetch(input as Parameters<typeof fetch>[0], init);
    }) as typeof fetch;
    try {
      const minted = await mint({ intent: "connect" });
      const res = await run(db, minted);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(
        `/dashboard/${CALLER_WS}/onboarding?app=${GITHUB_APP_ID}&installation=${other}`,
      );
      expect(workspaceInstallations(db, CALLER_WS)).toEqual([other]);
      expect(boundTo(db)).toBe(OWNER_WS);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("connect fails closed with zero writes when no candidate passes visibility", async () => {
    const db = await world();
    stubGithub({ installations: [{ id: INSTALLATION }], missingAccounts: [INSTALLATION] });
    const minted = await mint({ intent: "connect" });
    const res = await run(db, minted);
    expect(res.status).toBe(502);
    expect(await res.text()).toContain(t("en", "common.oauth.bindUnavailable"));
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([]);
    expect(installStateRows(db, CALLER_WS)).toBe(0);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([]);
    expect(boundTo(db)).toBeNull();
  });

  test("connect preserves the first refusal reason when no candidate is visible", async () => {
    const db = await world();
    stubGithub({ installations: [{ id: INSTALLATION }], visibilityInstallations: [] });
    const minted = await mint({ intent: "connect" });
    const res = await run(db, minted);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(t("en", "common.oauth.installationNotVisible"));
    expect(workspaceInstallations(db, CALLER_WS)).toEqual([]);
    expect(installStateRows(db, CALLER_WS)).toBe(0);
    expect(claimCount(db)).toBe(0);
    expect(targetRepoIds(db)).toEqual([]);
    expect(boundTo(db)).toBeNull();
  });
});

describe("the GitHub helpers fail closed", () => {
  test("a boolean admin bit is carried; a false or absent one is never admin", async () => {
    stubGithub({ repos: [repo(21, true), repo(22, false), repo(23, "absent")] });
    const listing = await fetchUserInstallationRepositories("user-token", INSTALLATION);
    expect(listing.ok).toBe(true);
    if (!listing.ok) return;
    expect(listing.repositories.map((row) => [row.repo_id, row.admin])).toEqual([
      [21, true],
      [22, false],
      [23, false],
    ]);
  });

  test("a non-boolean admin value is an unusable answer, not a false one", async () => {
    stubGithub({ repos: [repo(21, "yes")] });
    expect(await fetchUserInstallationRepositories("user-token", INSTALLATION)).toEqual({
      ok: false,
      reason: "unusable",
    });
  });

  test("a non-integer, negative or zero repository id is an unusable answer", async () => {
    for (const id of [91.5, -91, 0, "91", null, undefined]) {
      stubGithub({ page: { repositories: [{ id, name: "repo-91", owner: { login: ACCOUNT } }] } });
      expect(await fetchUserInstallationRepositories("user-token", INSTALLATION), `id=${String(id)}`).toEqual({
        ok: false,
        reason: "unusable",
      });
    }
  });

  test("an empty or missing repository name or owner is an unusable answer", async () => {
    const malformed: unknown[] = [
      { id: 92, name: "", owner: { login: ACCOUNT } },
      { id: 92, owner: { login: ACCOUNT } },
      { id: 92, name: "repo-92" },
      { id: 92, name: "repo-92", owner: { login: "" } },
      { id: 92, name: "repo-92", owner: {} },
    ];
    for (const row of malformed) {
      stubGithub({ page: { repositories: [row] } });
      expect(await fetchUserInstallationRepositories("user-token", INSTALLATION), JSON.stringify(row)).toEqual({
        ok: false,
        reason: "unusable",
      });
    }
  });

  test("a name or owner carrying a path separator or a control character is an unusable answer", async () => {
    const malformed: unknown[] = [
      { id: 93, name: "acme/repo-93", owner: { login: ACCOUNT } },
      { id: 93, name: "repo-93", owner: { login: "acme/other" } },
      { id: 93, name: "repo\n93", owner: { login: ACCOUNT } },
      { id: 93, name: "repo-93", owner: { login: "acme\u0000" } },
    ];
    for (const row of malformed) {
      stubGithub({ page: { repositories: [row] } });
      expect(await fetchUserInstallationRepositories("user-token", INSTALLATION), JSON.stringify(row)).toEqual({
        ok: false,
        reason: "unusable",
      });
    }
  });

  test("a malformed row on a later page fails the whole answer, never a partial list", async () => {
    // Page 1 is fine, page 2 carries a bad row: the walk must not return page 1.
    const pages: unknown[] = [
      new Response(JSON.stringify({ repositories: [repo(94)] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          link: `<https://api.github.com/user/installations/${INSTALLATION}/repositories?per_page=100&page=2>; rel="next"`,
        },
      }),
      new Response(JSON.stringify({ repositories: [{ id: 95, name: "", owner: { login: ACCOUNT } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ];
    let call = 0;
    globalThis.fetch = (async () => pages[call++] ?? new Response("{}", { status: 500 })) as unknown as typeof fetch;
    expect(await fetchUserInstallationRepositories("user-token", INSTALLATION)).toEqual({
      ok: false,
      reason: "unusable",
    });
    expect(call).toBe(2);
  });

  test("a listing page that is not a repository array is an unusable answer", async () => {
    stubGithub({ page: { repositories: "nope" } });
    expect(await fetchUserInstallationRepositories("user-token", INSTALLATION)).toEqual({
      ok: false,
      reason: "unusable",
    });
  });

  test("a listing HTTP failure is an unusable answer", async () => {
    stubGithub({ repos: null });
    expect(await fetchUserInstallationRepositories("user-token", INSTALLATION)).toEqual({
      ok: false,
      reason: "unusable",
    });
  });

  test("a walk that outruns the budget with pages still queued is too_large, never a partial list", async () => {
    // The first page answers and consumes the WHOLE budget; the `next` link is
    // still queued, so page 1 alone is not this installation's answer.
    const realNow = Date.now;
    let clock = realNow();
    let calls = 0;
    Date.now = () => clock;
    try {
      globalThis.fetch = (async () => {
        calls += 1;
        clock += 6_000;
        return new Response(JSON.stringify({ repositories: [repo(96)] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            link: `<https://api.github.com/user/installations/${INSTALLATION}/repositories?per_page=100&page=2>; rel="next"`,
          },
        });
      }) as unknown as typeof fetch;
      expect(await fetchUserInstallationRepositories("user-token", INSTALLATION)).toEqual({
        ok: false,
        reason: "too_large",
      });
    } finally {
      Date.now = realNow;
    }
    // Exactly one page was read: the budget refusal happens BEFORE the next fetch.
    expect(calls).toBe(1);
  });

  test("a deadline abort while a page fetch is in flight is too_large, not unusable", async () => {
    // The request never answers; the walk's own controller aborts it and the
    // helper must read that as budget exhaustion — the same 413 notice a
    // too-queued walk gets — never as an upstream fault worth a 502 retry.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () =>
        reject(new DOMException("The operation was aborted.", "AbortError")),
      );
      return promise;
    }) as unknown as typeof fetch;
    try {
      expect(await fetchUserInstallationRepositories("user-token", INSTALLATION, 30)).toEqual({
        ok: false,
        reason: "too_large",
      });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a deadline abort while a page body streams in is too_large, not unusable", async () => {
    // The response headers arrived but the body never finishes: the abort
    // fires DURING `res.json()`, and the answer is still the budget's.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => ({
      ok: true,
      headers: { get: () => null },
      json: () => {
        const { promise, reject } = Promise.withResolvers<unknown>();
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted.", "AbortError")),
        );
        return promise;
      },
    })) as unknown as typeof fetch;
    try {
      expect(await fetchUserInstallationRepositories("user-token", INSTALLATION, 30)).toEqual({
        ok: false,
        reason: "too_large",
      });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

});

/**
 * Task 5: the installation-visibility proof. GitHub answers at `GET
 * /user/installations`; the helper must never read org membership, and an
 * installation nobody can prove visible fails closed.
 */
describe("the installation visibility proof", () => {
  /** GitHub's user listing for THIS App; `rows: null` is an upstream failure. */
  function stubListing(
    options: { rows?: Array<{ id: number; app_id: number }> | null; page?: unknown; burnBudget?: boolean } = {},
  ): { calls: string[] } {
    const calls: string[] = [];
    let clock = Date.now();
    if (options.burnBudget === true) Date.now = () => clock;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (!url.startsWith("https://api.github.com/user/installations?")) {
        throw new Error(`unexpected fetch: ${url}`);
      }
      if (options.burnBudget === true) clock += 6_000;
      if (options.page !== undefined) {
        return new Response(JSON.stringify(options.page), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (options.rows === null) {
        return new Response(JSON.stringify({ message: "Bad credentials" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (options.burnBudget === true) {
        headers.link = `<https://api.github.com/user/installations?per_page=100&page=2>; rel="next"`;
      }
      return new Response(JSON.stringify({ installations: options.rows ?? [] }), { status: 200, headers });
    }) as unknown as typeof fetch;
    // The budget fixture owns the clock; the file-level `afterEach` restores it.
    return { calls };
  }

  test("an installation in the user's listing is visible", async () => {
    const { calls } = stubListing({ rows: [{ id: INSTALLATION, app_id: GITHUB_APP_ID }] });
    expect(await installationVisibility("user-token", GITHUB_APP_ID, INSTALLATION)).toEqual({
      ok: true,
      visible: true,
    });
    expect(calls).toHaveLength(1);
  });

  test("an installation with no repositories is still a valid, visible installation", async () => {
    // The repository listing is not part of the proof: only the user listing is read.
    const { calls } = stubListing({ rows: [{ id: INSTALLATION, app_id: GITHUB_APP_ID }] });
    expect(await installationVisibility("user-token", GITHUB_APP_ID, INSTALLATION)).toEqual({
      ok: true,
      visible: true,
    });
    expect(calls.every((url) => url.startsWith("https://api.github.com/user/installations?"))).toBe(true);
  });

  test("an id the listing answers without is not visible, and org membership is never read", async () => {
    const { calls } = stubListing({ rows: [{ id: INSTALLATION + 1, app_id: GITHUB_APP_ID }] });
    expect(await installationVisibility("user-token", GITHUB_APP_ID, INSTALLATION)).toEqual({
      ok: true,
      visible: false,
    });
    expect(calls.some((url) => /\/user\/memberships|\/orgs\//.test(url))).toBe(false);
  });

  test("an installation of another App is not visible", async () => {
    stubListing({ rows: [{ id: INSTALLATION, app_id: GITHUB_APP_ID + 1 }] });
    expect(await installationVisibility("user-token", GITHUB_APP_ID, INSTALLATION)).toEqual({
      ok: true,
      visible: false,
    });
  });

  test("an empty listing is not visible", async () => {
    stubListing({ rows: [] });
    expect(await installationVisibility("user-token", GITHUB_APP_ID, INSTALLATION)).toEqual({
      ok: true,
      visible: false,
    });
  });

  test("an upstream failure is unavailable, never a not-visible answer", async () => {
    stubListing({ rows: null });
    expect(await installationVisibility("user-token", GITHUB_APP_ID, INSTALLATION)).toEqual({
      ok: false,
      reason: "unusable",
    });
  });

  test("a malformed listing is unavailable, never a not-visible answer", async () => {
    for (const page of [{ installations: "nope" }, {}, { installations: [{ id: "x", app_id: GITHUB_APP_ID }] }]) {
      stubListing({ page });
      expect(await installationVisibility("user-token", GITHUB_APP_ID, INSTALLATION), JSON.stringify(page)).toEqual({
        ok: false,
        reason: "unusable",
      });
    }
  });

  test("a walk that outruns its budget is unavailable as too_many, never a partial answer", async () => {
    stubListing({ rows: [{ id: INSTALLATION, app_id: GITHUB_APP_ID }], burnBudget: true });
    expect(await installationVisibility("user-token", GITHUB_APP_ID, INSTALLATION)).toEqual({
      ok: false,
      reason: "too_many",
    });
  });
});
