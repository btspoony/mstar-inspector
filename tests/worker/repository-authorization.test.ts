/**
 * Add-repository authorization, end to end: the listing a manager sees, the
 * `authorization_required` handoff from `POST /api/targets`, and the App-user
 * callback that re-proves every selected repository with GitHub before it
 * creates each target.
 *
 * Pinned here:
 *   - every accessible repository is listed; another workspace's live target
 *     (by id or by owner/name) is hidden and answers 404;
 *   - an unadmitted batch answers 200 `{authorization_required, authorize_url,
 *     repo_ids}` and writes NOTHING; an App-owning workspace, a live legacy
 *     binding or this workspace's existing live target creates directly,
 *     without any OAuth;
 *   - the callback re-lists with the USER token, keeps only admin-selected
 *     repositories, creates each in one guarded batch, and reports partial
 *     per-repository outcomes without rolling back successes;
 *   - a non-admin / not-granted / concurrently-held repository writes nothing
 *     for that repository;
 *   - malformed, foreign, expired and replayed state are refused;
 *   - attach only attaches; connect attaches every accessible installation of
 *     the App and skips another live workspace's legacy binding.
 *
 * Network is stubbed wholesale; no test touches GitHub.
 */
import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import {
  APP_USER_STATE_MAX_REPOS,
  mintAppUserState,
  readAppUserState,
} from "../../src/dashboard/index";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue, signValue, verifyValue } from "../../src/dashboard/session";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { deleteWorkspace } from "../../src/dashboard/workspace-store";
import { createUser } from "../../src/dashboard/users";
import {
  createMigratedTestD1,
  seedDefaultMemberships,
  seedTarget,
  seedWorkspaceMember,
  type TestD1,
} from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";
import { t } from "../../src/i18n";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "repository", "authorization", "32b"].join("-");
const TEST_KEY = Buffer.alloc(32, 31).toString("base64");
const STATE_COOKIE = "__Host-mstar-app-user-state";
const APP = "app-auth";
const GITHUB_APP_ID = 9601;
const CLIENT_ID = "app-auth-client-id";
const CLIENT_SECRET = "app-auth-client-secret";
const OWNER_WS = "ws-owner";
const OTHER_WS = "ws-other";
const INSTALLATION = 7001;
const OTHER_INSTALLATION = 7003;
const FRESH_INSTALLATION = 7005;
const BOUND_ELSEWHERE = 7002;
const ACCOUNT = "acme-org";
const LOGIN = "alice";

type RepoWire = { id: number; name: string; owner: string; admin?: boolean };
const repo = (id: number, admin = true): RepoWire => ({
  id,
  name: `repo-${id}`,
  owner: ACCOUNT,
  admin,
});

function makeEnv(db: TestD1, mode: "saas" | "self-hosted" = "self-hosted"): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    DEPLOYMENT_MODE: mode,
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as unknown as Env;
}

async function sessionCookie(login: string): Promise<string> {
  return `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
}

/** The App is shared and owned by `ws-owner`; `default` installed and attached it. */
async function world(): Promise<TestD1> {
  const db = createMigratedTestD1();
  await createUser(db, { login: LOGIN, role: "member" });
  await createUser(db, { login: "carol", role: "member" });
  seedDefaultMemberships(db, { alice: "owner" });
  for (const id of [OWNER_WS, OTHER_WS]) {
    db.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', datetime('now'))")
      .run(id, id, id);
  }
  seedWorkspaceMember(db, OTHER_WS, "carol", "owner");
  const box = createSecretbox(TEST_KEY);
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc, client_id, client_secret_enc,
          created_by, status, scope, shared_at, created_at, updated_at)
       VALUES (?, 'auth-bot', ?, 'auth-bot', ?, 'enc', ?, ?, 'x', 'active', 'shared', datetime('now'),
               datetime('now'), datetime('now'))`,
    )
    .run(
      APP,
      GITHUB_APP_ID,
      await box.encryptSecret(await testAppPem(), `github_apps.private_key_enc:${APP}`),
      CLIENT_ID,
      await box.encryptSecret(CLIENT_SECRET, `github_apps.client_secret_enc:${APP}`),
    );
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(APP, OWNER_WS);
  // The install-state relation `resolveScopedApp` needs for a consumer.
  db.raw
    .prepare("INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, 'default', datetime('now'))")
    .run(APP);
  const apps = createReviewBotsStore(db);
  for (const installationId of [INSTALLATION, BOUND_ELSEWHERE, OTHER_INSTALLATION, FRESH_INSTALLATION]) {
    await apps.upsertInstallation({
      appId: APP,
      installationId,
      accountLogin: `org-${installationId}`,
      authoritative: true,
    });
  }
  // The workspace attached two installations; one fresh installation is NOT
  // attached yet (the attach/connect tests), and one is owned by another live
  // workspace through a legacy binding (never walked here).
  for (const installationId of [INSTALLATION, OTHER_INSTALLATION]) {
    db.raw
      .prepare(
        "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, ?, 'default', datetime('now'))",
      )
      .run(APP, installationId);
  }
  db.raw
    .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = ? AND installation_id = ?")
    .run(OTHER_WS, APP, BOUND_ELSEWHERE);
  // A pre-existing legacy claim row: retained for rollback only, preserved by
  // every flow, and it grants no admission.
  const alice = db.raw.query("SELECT id FROM users WHERE github_login = ?").get(LOGIN) as { id: string };
  db.raw
    .prepare(
      `INSERT INTO installation_repo_claims
         (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
       VALUES (?, ?, 9010, 'default', 'acme', 'repo-9010', ?, datetime('now'))`,
    )
    .run(APP, INSTALLATION, alice.id);
  return db;
}

/** The legacy claim table: no flow may add to or delete from it. */
const legacyClaimRows = (db: TestD1): Array<{ repo_id: number; workspace_id: string; installation_id: number }> =>
  db.raw
    .query("SELECT repo_id, workspace_id, installation_id FROM installation_repo_claims WHERE app_id = ? ORDER BY repo_id")
    .all(APP) as Array<{ repo_id: number; workspace_id: string; installation_id: number }>;

/** The live legacy installation-wide binding: admission without an App-user round trip. */
const legacyBind = (db: TestD1, workspaceId: string, installationId = INSTALLATION): void => {
  db.raw
    .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = ? AND installation_id = ?")
    .run(workspaceId, APP, installationId);
};

/** One live target of `workspaceId` for `repoId`, by its delivery identity. */
const liveTarget = (db: TestD1, workspaceId: string, repoId: number): string =>
  seedTarget(db, APP, { workspaceId, repoId, repoOwner: ACCOUNT, repoName: `repo-${repoId}` });

const targetRows = (db: TestD1): Array<{ id: string; repo_id: number | null; workspace_id: string; deleted_at: string | null }> =>
  db.raw
    .query("SELECT id, repo_id, workspace_id, deleted_at FROM review_targets WHERE app_id = ? ORDER BY repo_id")
    .all(APP) as Array<{ id: string; repo_id: number; workspace_id: string; deleted_at: string | null }>;

const attached = (db: TestD1, workspaceId: string): number[] =>
  (
    db.raw
      .query<{ installation_id: number }, [string, string]>(
        "SELECT installation_id FROM workspace_installations WHERE app_id = ? AND workspace_id = ? ORDER BY installation_id",
      )
      .all(APP, workspaceId)
  ).map((row) => row.installation_id);

type GhOptions = {
  walk?: Record<number, RepoWire[]>;
  failWalk?: readonly number[];
  userRepos?: Record<number, RepoWire[] | "unusable">;
  userInstallations?: Array<{ id: number; app_id: number }>;
  /** A paginated user-installation listing whose first page burns the budget. */
  burnInstallationBudget?: boolean;
  /** A paginated user-repository listing whose first page burns the budget. */
  burnRepoBudget?: boolean;
  user?: string;
  /** Which login each exchanged code's token belongs to. */
  usersByCode?: Record<string, string>;
  /** Runs before a user repository listing answers (mid-callback mutations). */
  onUserRepos?: (installationId: number) => void;
  /** The installation account GitHub reports, and the login's org role. */
  installationAccount?: { login: string; type: "Organization" | "User" };
  membership?: "admin" | "member" | "unknown";
};

const origFetch = globalThis.fetch;
const origNow = Date.now;
afterEach(() => {
  globalThis.fetch = origFetch;
  Date.now = origNow;
});

/** GitHub's answers for one walk + one authorization callback. */
function stubGithub(options: GhOptions = {}): string[] {
  const calls: string[] = [];
  const usedCodes = new Set<string>();
  let clock = origNow();
  let budgetBurned = false;
  let lastLogin = options.user ?? LOGIN;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const mint = /\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
    if (mint) return json({ token: `tok-${mint[1]}` }, 201);
    const account = /\/app\/installations\/(\d+)$/.exec(url);
    if (account) {
      const login = options.installationAccount?.login ?? `org-${account[1]}`;
      return json({ id: Number(account[1]), account: { login, type: options.installationAccount?.type ?? "Organization" } });
    }
    const membership = /\/user\/memberships\/orgs\/([^/]+)$/.exec(url);
    if (membership) {
      const role = options.membership ?? "admin";
      if (role === "unknown") return json({ message: "nope" }, 404);
      return json({ state: "active", role });
    }
    if (url.startsWith("https://api.github.com/installation/repositories?")) {
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      const installationId = Number(/tok-(\d+)$/.exec(authorization.replace(/^Bearer /, ""))?.[1]);
      if (options.failWalk?.includes(installationId)) return json({ message: "boom" }, 500);
      const rows = options.walk?.[installationId] ?? [];
      return json({ repositories: rows.map((row) => ({ id: row.id, name: row.name, owner: { login: row.owner } })) });
    }
    if (url === "https://github.com/login/oauth/access_token") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { code?: string };
      const code = body.code ?? "";
      if (usedCodes.has(code)) return json({ error: "bad_verification_code" });
      usedCodes.add(code);
      lastLogin = options.usersByCode?.[code] ?? options.user ?? LOGIN;
      return json({ access_token: "user-token" });
    }
    if (url === "https://api.github.com/user") return json({ login: lastLogin, name: null, id: 1 });
    const repoPage = /^https:\/\/api\.github\.com\/user\/installations\/(\d+)\/repositories\?/.exec(url);
    if (repoPage) {
      const installationId = Number(repoPage[1]);
      options.onUserRepos?.(installationId);
      const answer = options.userRepos?.[installationId];
      if (answer === "unusable" || answer === undefined) return json({ message: "nope" }, 500);
      // The burn fixture answers page 1 with a next link and spends the budget,
      // so the walk stops before page 2.
      if (options.burnRepoBudget === true && !budgetBurned) {
        budgetBurned = true;
        clock += 60_000;
        Date.now = () => clock;
        return new Response(JSON.stringify({ repositories: [] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            link: `<${url.split("?")[0]}?per_page=100&page=2>; rel="next"`,
          },
        });
      }
      return json({
        repositories: answer.map((row) => ({
          id: row.id,
          name: row.name,
          owner: { login: row.owner },
          permissions: { admin: row.admin ?? true },
        })),
      });
    }
    if (url.startsWith("https://api.github.com/user/installations?")) {
      if (options.burnInstallationBudget === true) {
        Date.now = () => {
          clock += 60_000;
          return clock;
        };
        return new Response(JSON.stringify({ installations: [] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            link: `<${url.split("?")[0]}?per_page=100&page=2>; rel="next"`,
          },
        });
      }
      return json({ installations: options.userInstallations ?? [] });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
  return calls;
}

const get = (db: TestD1, path: string, login = LOGIN, mode: "saas" | "self-hosted" = "self-hosted") =>
  sessionCookie(login).then((cookie) =>
    worker.fetch(new Request(`https://worker.local${path}`, { headers: { Cookie: cookie } }), makeEnv(db, mode)),
  );

const post = (db: TestD1, path: string, body: unknown, login = LOGIN, mode: "saas" | "self-hosted" = "self-hosted") =>
  sessionCookie(login).then((cookie) =>
    worker.fetch(
      new Request(`https://worker.local${path}`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      makeEnv(db, mode),
    ),
  );

const targetsPath = (workspace = "default"): string => `/dashboard/${workspace}/api/targets`;
const listingPath = (workspace = "default"): string =>
  `/dashboard/${workspace}/api/apps/${GITHUB_APP_ID}/installation-repositories`;

function setCookieValue(res: Response, name: string): string {
  return (res.headers.getSetCookie().find((value) => value.startsWith(`${name}=`)) ?? "")
    .split(";")[0]!
    .slice(name.length + 1);
}

/** `POST /api/targets` → the signed handoff (`state` param + its cookie). */
async function startAuthorization(
  db: TestD1,
  repositories: Array<{ repo_id: number; owner: string; name: string }>,
  login = LOGIN,
): Promise<{ res: Response; body: { authorization_required: boolean; authorize_url: string; repo_ids: number[] }; state: string; cookie: string }> {
  const res = await post(db, targetsPath(login === "carol" ? OTHER_WS : "default"), {
    bot_id: APP,
    repositories,
  }, login);
  const body = (await res.json()) as {
    authorization_required: boolean;
    authorize_url: string;
    repo_ids: number[];
  };
  const state = new URL(body.authorize_url).searchParams.get("state") ?? "";
  return { res, body, state, cookie: setCookieValue(res, STATE_COOKIE) };
}

async function finish(
  db: TestD1,
  state: string,
  cookie: string,
  login = LOGIN,
  code = "code-1",
): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local/dashboard/oauth/app-callback?code=${code}&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: `${await sessionCookie(login)}; ${STATE_COOKIE}=${cookie}` },
      redirect: "manual",
    }),
    makeEnv(db),
  );
}

type Minted = { state: string; cookie: string };

async function mint(
  input:
    | { intent: "attach"; installationId: number }
    | { intent: "connect" }
    | { intent: "add-repositories"; repos: Array<[number, number]> },
  login = LOGIN,
): Promise<Minted> {
  const headers: string[] = [];
  const minted = await mintAppUserState(
    {
      req: { url: "https://worker.local/dashboard/oauth/app-callback" },
      header: (_name: string, value: string) => void headers.push(value),
    } as never,
    { clientId: "oauth-client-id", clientSecret: OAUTH_CLIENT_SECRET, sessionSecret: SESSION_SECRET },
    {
      login,
      workspaceId: login === "carol" ? OTHER_WS : "default",
      app: { id: APP, github_app_id: GITHUB_APP_ID, client_id: CLIENT_ID },
      ...input,
    },
  );
  if (minted === null) throw new Error("mint refused");
  const state = new URL(minted.authorizeUrl).searchParams.get("state") ?? "";
  const pair = (headers[0] ?? "").split(";")[0] ?? "";
  return { state, cookie: pair.slice(pair.indexOf("=") + 1) };
}

describe("the add-repository listing and handoff", () => {
  test("an accessible unclaimed repository is listed; a taken one is hidden; submit answers authorization_required with zero writes", async () => {
    const db = await world();
    liveTarget(db, "default", 9003);
    liveTarget(db, OTHER_WS, 9002);
    stubGithub({ walk: { [INSTALLATION]: [repo(9001), repo(9002), repo(9003)] } });

    const listing = await get(db, listingPath());
    expect(listing.status).toBe(200);
    expect(await listing.json()).toEqual({
      repositories: [
        { repo_id: 9001, owner: ACCOUNT, name: "repo-9001", claimed: false, claim_state: "unclaimed" },
        { repo_id: 9003, owner: ACCOUNT, name: "repo-9003", claimed: true, claim_state: "claimed" },
      ],
      degraded: false,
    });

    const res = await post(db, targetsPath(), {
      bot_id: APP,
      repositories: [{ repo_id: 9001, owner: ACCOUNT, name: "repo-9001" }],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      authorization_required: boolean;
      authorize_url: string;
      repo_ids: number[];
    };
    expect(body.authorization_required).toBe(true);
    expect(body.repo_ids).toEqual([9001]);
    const authorize = new URL(body.authorize_url);
    expect(authorize.origin).toBe("https://github.com");
    expect(authorize.pathname).toBe("/login/oauth/authorize");
    expect(authorize.searchParams.get("client_id")).toBe(CLIENT_ID);
    // The signed state names the pair and no repository name/account.
    const state = authorize.searchParams.get("state") ?? "";
    const decoded = (await verifyValue(state, SESSION_SECRET)) ?? "";
    expect(decoded).not.toContain("repo-9001");
    expect(decoded).not.toContain(ACCOUNT);
    expect(JSON.parse(decoded)).toMatchObject({
      kind: "app-user",
      intent: "add-repositories",
      repos: [[9001, INSTALLATION]],
      workspaceId: "default",
    });
    // Zero writes: the two pre-existing rows only.
    expect(targetRows(db).map((row) => [row.repo_id, row.workspace_id])).toEqual([
      [9002, OTHER_WS],
      [9003, "default"],
    ]);
    // The response's state cookie is the browser's one-time proof.
    expect(setCookieValue(res, STATE_COOKIE)).toBe(state);
  });

  test("a taken repository is a 404 target_repo_unclaimed with zero writes", async () => {
    const db = await world();
    liveTarget(db, OTHER_WS, 9002);
    stubGithub({ walk: { [INSTALLATION]: [repo(9001), repo(9002)] } });

    const res = await post(db, targetsPath(), {
      bot_id: APP,
      repositories: [{ repo_id: 9002, owner: ACCOUNT, name: "repo-9002" }],
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "target_repo_unclaimed", repo_ids: [9002] });
    expect(targetRows(db).map((row) => row.workspace_id)).toEqual([OTHER_WS]);
  });

  test("a legacy-bound installation creates directly, with no OAuth and no state cookie", async () => {
    const db = await world();
    legacyBind(db, "default");
    stubGithub({ walk: { [INSTALLATION]: [repo(9003)] } });

    const res = await post(db, targetsPath(), {
      bot_id: APP,
      repositories: [{ repo_id: 9003, owner: ACCOUNT, name: "repo-9003" }],
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { created: Array<{ repo_id: number }> };
    expect(body.created.map((row) => row.repo_id)).toEqual([9003]);
    expect(res.headers.getSetCookie().some((value) => value.startsWith(`${STATE_COOKIE}=`))).toBe(false);
    expect(targetRows(db)).toHaveLength(1);
  });

  test("a pre-existing legacy claim is preserved and grants no admission", async () => {
    const db = await world();
    stubGithub({ walk: { [INSTALLATION]: [repo(9010)] } });

    const listing = await get(db, listingPath());
    expect(listing.status).toBe(200);
    expect(await listing.json()).toEqual({
      repositories: [{ repo_id: 9010, owner: ACCOUNT, name: "repo-9010", claimed: false, claim_state: "unclaimed" }],
      degraded: false,
    });

    const res = await post(db, targetsPath(), {
      bot_id: APP,
      repositories: [{ repo_id: 9010, owner: ACCOUNT, name: "repo-9010" }],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { authorization_required: boolean; repo_ids: number[] };
    expect(body.authorization_required).toBe(true);
    expect(body.repo_ids).toEqual([9010]);
    expect(targetRows(db)).toEqual([]);
    expect(legacyClaimRows(db)).toEqual([{ repo_id: 9010, workspace_id: "default", installation_id: INSTALLATION }]);
  });

  test("more than the state's repository cap is refused before any GitHub call", async () => {
    const db = await world();
    const calls = stubGithub({ walk: { [INSTALLATION]: [] } });
    const repositories = Array.from({ length: APP_USER_STATE_MAX_REPOS + 1 }, (_, index) => ({
      repo_id: index + 1,
      owner: ACCOUNT,
      name: `repo-${index + 1}`,
    }));

    const res = await post(db, targetsPath(), { bot_id: APP, repositories });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "too_many_repositories" });
    expect(calls).toEqual([]);
    expect(targetRows(db)).toEqual([]);
  });

  test("a Free workspace refuses before any authorization or write", async () => {
    const db = await world();
    const calls = stubGithub({ walk: { [INSTALLATION]: [repo(9003)] } });

    const res = await post(db, targetsPath(), {
      bot_id: APP,
      repositories: [{ repo_id: 9003, owner: ACCOUNT, name: "repo-9003" }],
    }, LOGIN, "saas");

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "platform_app_unavailable" });
    expect(calls).toEqual([]);
    expect(targetRows(db)).toEqual([]);
  });

  test("re-adding a removed target revives the same target id", async () => {
    const db = await world();
    legacyBind(db, "default");
    stubGithub({ walk: { [INSTALLATION]: [repo(9003)] } });
    const first = await post(db, targetsPath(), {
      bot_id: APP,
      repositories: [{ repo_id: 9003, owner: ACCOUNT, name: "repo-9003" }],
    });
    expect(first.status).toBe(201);
    const created = (await first.json()) as { created: Array<{ target_id: string }> };
    const targetId = created.created[0]!.target_id;
    db.raw.prepare("UPDATE review_targets SET deleted_at = datetime('now') WHERE id = ?").run(targetId);

    const again = await post(db, targetsPath(), {
      bot_id: APP,
      repositories: [{ repo_id: 9003, owner: ACCOUNT, name: "repo-9003" }],
    });

    expect(again.status).toBe(201);
    const body = (await again.json()) as { created: Array<{ target_id: string }> };
    expect(body.created[0]!.target_id).toBe(targetId);
    expect(targetRows(db)).toEqual([
      { id: targetId, repo_id: 9003, workspace_id: "default", deleted_at: null },
    ]);
  });
});

describe("the add-repository callback", () => {
  test("creates only the admin-selected repositories and reports the refused ones", async () => {
    const db = await world();
    stubGithub({
      walk: { [INSTALLATION]: [repo(9001), repo(9005)] },
      userRepos: { [INSTALLATION]: [repo(9001, true), repo(9005, false)] },
    });
    const started = await startAuthorization(db, [
      { repo_id: 9001, owner: ACCOUNT, name: "repo-9001" },
      { repo_id: 9005, owner: ACCOUNT, name: "repo-9005" },
    ]);

    const res = await finish(db, started.state, started.cookie);

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.authorizationResultHeading", { workspace: "Default" }));
    expect(html).toContain('<span class="repo">acme-org/repo-9001</span>');
    expect(html).toContain('<span class="repo">acme-org/repo-9005</span>');
    expect(html).toContain(`href="/dashboard/default/repos"`);
    expect(targetRows(db).map((row) => row.repo_id)).toEqual([9001]);
  });

  test("a not-granted or non-admin selection writes nothing for that repository", async () => {
    const db = await world();
    stubGithub({
      walk: { [INSTALLATION]: [repo(9001), repo(9006)] },
      userRepos: { [INSTALLATION]: [repo(9001, false)] },
    });
    const started = await startAuthorization(db, [
      { repo_id: 9001, owner: ACCOUNT, name: "repo-9001" },
      { repo_id: 9006, owner: ACCOUNT, name: "repo-9006" },
    ]);

    const res = await finish(db, started.state, started.cookie);

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<span class="repo">acme-org/repo-9001</span>');
    expect(html).toContain('<span class="repo">#9006</span>');
    expect(targetRows(db)).toEqual([]);
  });

  test("an unusable user listing fails the whole attempt closed", async () => {
    const db = await world();
    stubGithub({ walk: { [INSTALLATION]: [repo(9001)] }, userRepos: { [INSTALLATION]: "unusable" } });
    const started = await startAuthorization(db, [
      { repo_id: 9001, owner: ACCOUNT, name: "repo-9001" },
    ]);

    const res = await finish(db, started.state, started.cookie);

    expect(res.status).toBe(502);
    expect(targetRows(db)).toEqual([]);
  });

  test("a listing that outruns the budget answers 413 and writes nothing", async () => {
    const db = await world();
    stubGithub({
      walk: { [INSTALLATION]: [repo(9001)] },
      userRepos: { [INSTALLATION]: [] },
      burnRepoBudget: true,
    });
    const started = await startAuthorization(db, [
      { repo_id: 9001, owner: ACCOUNT, name: "repo-9001" },
    ]);

    const res = await finish(db, started.state, started.cookie);

    expect(res.status).toBe(413);
    expect(targetRows(db)).toEqual([]);
  });

  test("wrong, expired and replayed state are each refused", async () => {
    const db = await world();
    db.raw
      .prepare("UPDATE workspaces SET slug = 'Default' WHERE id = 'default'")
      .run();
    stubGithub({ walk: { [INSTALLATION]: [repo(9001)] }, userRepos: { [INSTALLATION]: [repo(9001, true)] } });
    const started = await startAuthorization(db, [
      { repo_id: 9001, owner: ACCOUNT, name: "repo-9001" },
    ]);

    const forged = await finish(db, started.state, "forged", LOGIN, "code-wrong");
    expect(forged.status).toBe(400);
    expect(targetRows(db)).toEqual([]);

    const expired = await signValue(
      JSON.stringify({
        kind: "app-user",
        nonce: "n",
        login: LOGIN,
        workspaceId: "default",
        appId: APP,
        githubAppId: GITHUB_APP_ID,
        intent: "add-repositories",
        repos: [[9001, INSTALLATION]],
        exp: Math.floor(Date.now() / 1000) - 1,
      }),
      SESSION_SECRET,
    );
    const stale = await finish(db, expired, expired, LOGIN, "code-expired");
    expect(stale.status).toBe(400);
    expect(targetRows(db)).toEqual([]);

    const ok = await finish(db, started.state, started.cookie, LOGIN, "code-ok");
    expect(ok.status).toBe(200);
    const replay = await finish(db, started.state, started.cookie, LOGIN, "code-ok");
    expect(replay.status).toBe(502);
    expect(targetRows(db).map((row) => row.repo_id)).toEqual([9001]);
  });

  test("two workspaces claiming the same repository have exactly one winner", async () => {
    const db = await world();
    db.raw
      .prepare(
        "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, ?, ?, datetime('now'))",
      )
      .run(APP, INSTALLATION, OTHER_WS);
    db.raw
      .prepare("INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, datetime('now'))")
      .run(APP, OTHER_WS);
    stubGithub({
      walk: { [INSTALLATION]: [repo(9001)] },
      userRepos: { [INSTALLATION]: [repo(9001, true)] },
      usersByCode: { "code-2": "carol" },
    });

    // Both authorizations were started while this workspace held no target —
    // the shapes two overlapping add flows carry into their callbacks.
    const first = await startAuthorization(db, [{ repo_id: 9001, owner: ACCOUNT, name: "repo-9001" }], LOGIN);
    const second = await mint({ intent: "add-repositories", repos: [[9001, INSTALLATION]] }, "carol");
    const firstDone = await finish(db, first.state, first.cookie, LOGIN, "code-1");
    expect(firstDone.status).toBe(200);
    const secondRes = await finish(db, second.state, second.cookie, "carol", "code-2");
    expect(secondRes.status).toBe(200);
    // The losing batch wrote nothing: the repository is reported as already
    // added (the bot-wide duplicate rule), never as a second target.
    expect(await secondRes.text()).toContain(t("en", "targets.addDialog.alreadyAdded"));

    expect(targetRows(db).map((row) => row.workspace_id)).toEqual(["default"]);
  });
});

describe("attach and connect", () => {
  test("attach only attaches: no target", async () => {
    const db = await world();
    stubGithub({
      userInstallations: [{ id: FRESH_INSTALLATION, app_id: GITHUB_APP_ID }],
      userRepos: { [FRESH_INSTALLATION]: [repo(9101)] },
    });
    const minted = await mint({ intent: "attach", installationId: FRESH_INSTALLATION });

    const res = await finish(db, minted.state, minted.cookie, LOGIN, "code-attach");

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(
      `/dashboard/default/onboarding?app=${GITHUB_APP_ID}&installation=${FRESH_INSTALLATION}`,
    );
    expect(
      res.headers.getSetCookie().some((value) => value.startsWith("__Host-mstar-setup-admit=")),
    ).toBe(true);
    expect(attached(db, "default")).toEqual([INSTALLATION, OTHER_INSTALLATION, FRESH_INSTALLATION]);
    expect(targetRows(db)).toEqual([]);
    expect(legacyClaimRows(db)).toEqual([{ repo_id: 9010, workspace_id: "default", installation_id: INSTALLATION }]);
  });

  test("connect attaches every accessible installation of this App and skips another workspace's legacy binding", async () => {
    const db = await world();
    stubGithub({
      userInstallations: [
        { id: INSTALLATION, app_id: GITHUB_APP_ID },
        { id: BOUND_ELSEWHERE, app_id: GITHUB_APP_ID },
        { id: FRESH_INSTALLATION, app_id: GITHUB_APP_ID },
        { id: 9999, app_id: 1234 },
      ],
    });
    const minted = await mint({ intent: "connect" });

    const res = await finish(db, minted.state, minted.cookie, LOGIN, "code-connect");

    expect(res.status).toBe(302);
    expect(attached(db, "default")).toEqual([INSTALLATION, OTHER_INSTALLATION, FRESH_INSTALLATION]);
    expect(targetRows(db)).toEqual([]);
  });

  test("connect over the user-installation listing budget answers 413 and attaches nothing", async () => {
    const db = await world();
    stubGithub({ burnInstallationBudget: true });
    const minted = await mint({ intent: "connect" });

    const res = await finish(db, minted.state, minted.cookie, LOGIN, "code-connect");

    expect(res.status).toBe(413);
    expect(attached(db, "default")).toEqual([INSTALLATION, OTHER_INSTALLATION]);
  });

  test("unknown and malformed intents are rejected by the state reader", async () => {
    const base = {
      kind: "app-user",
      nonce: "n",
      login: LOGIN,
      workspaceId: "default",
      appId: APP,
      githubAppId: GITHUB_APP_ID,
      exp: Math.floor(Date.now() / 1000) + 60,
    };
    const cases: unknown[] = [
      { ...base, intent: "claim-all" },
      { ...base },
      { ...base, intent: "attach", installationId: 0 },
      { ...base, intent: "add-repositories", repos: [] },
      {
        ...base,
        intent: "add-repositories",
        repos: Array.from({ length: APP_USER_STATE_MAX_REPOS + 1 }, (_, index) => [index + 1, INSTALLATION]),
      },
      { ...base, intent: "add-repositories", repos: [[9001, INSTALLATION], [9001, INSTALLATION]] },
      { ...base, intent: "add-repositories", repos: [[9001]] },
      { ...base, intent: "add-repositories", repos: [["9001", INSTALLATION]] },
    ];
    for (const payload of cases) {
      const signed = await signValue(JSON.stringify(payload), SESSION_SECRET);
      expect(await readAppUserState(signed, signed, SESSION_SECRET), JSON.stringify(payload)).toEqual({
        ok: false,
        reason: "state_mismatch",
      });
    }
  });
});

/** A live target that predates `repo_id` (legacy name-only identity). */
function legacyTarget(db: TestD1, workspaceId: string, owner: string, name: string): string {
  const id = crypto.randomUUID();
  db.raw
    .prepare(
      `INSERT INTO review_targets
         (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
          check_min_score, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, 70, 'fixture', datetime('now'), datetime('now'))`,
    )
    .run(id, workspaceId, APP, name, owner, name);
  return id;
}

/** A second isolate's cache host: same storage, its OWN in-memory WeakMap. */
function separateCacheHost(db: TestD1): TestD1 {
  return { prepare: db.prepare.bind(db), batch: db.batch.bind(db) } as unknown as TestD1;
}

describe("review round regressions", () => {
  test("a refused target write leaves no new live target and preserves an existing one", async () => {
    const db = await world();
    liveTarget(db, "default", 9003);
    // Another workspace's live legacy target already owns 9011 by name. The
    // listing hides it, so the refusal happens at the guarded write itself.
    legacyTarget(db, OTHER_WS, ACCOUNT, "repo-9011");

    const outcome = await createReviewBotsStore(db).createAdmittedTarget({
      appId: APP,
      installationId: INSTALLATION,
      workspaceId: "default",
      actorUserId: (db.raw.query("SELECT id FROM users WHERE github_login = ?").get(LOGIN) as { id: string }).id,
      actorLogin: LOGIN,
      repo: { repoId: 9011, owner: ACCOUNT, name: "repo-9011" },
      mode: "self-hosted",
      repositoryProven: true,
    });

    expect(outcome.outcome).toBe("duplicate");
    // No NEW target for the refused repository; the pre-existing ones survive.
    expect(targetRows(db).filter((row) => row.workspace_id === "default").map((row) => row.repo_id)).toEqual([9003]);
    expect(targetRows(db).some((row) => row.repo_id === 9011)).toBe(false);
  });

  test("an admitted repository cannot be created after the acting manager is demoted mid-callback", async () => {
    const db = await world();
    liveTarget(db, "default", 9003);
    stubGithub({
      walk: { [INSTALLATION]: [repo(9003), repo(9001)] },
      userRepos: { [INSTALLATION]: [repo(9003), repo(9001)] },
      onUserRepos: () => {
        db.raw
          .prepare(
            "UPDATE workspace_members SET role = 'member' WHERE workspace_id = 'default' AND user_id = (SELECT id FROM users WHERE github_login = ?)",
          )
          .run(LOGIN);
      },
    });
    // The admitted repository is FIRST, so the guarded direct write is the one
    // that meets the demotion.
    const minted = await mint({
      intent: "add-repositories",
      repos: [[9003, INSTALLATION], [9001, INSTALLATION]],
    });

    const res = await finish(db, minted.state, minted.cookie, LOGIN, "code-demoted");

    expect(res.status).toBe(403);
    // The pre-existing target is untouched; no new row was written.
    expect(targetRows(db).map((row) => row.repo_id)).toEqual([9003]);
  });

  test("the App owner still hides repositories another workspace holds", async () => {
    const db = await world();
    // Move ownership to `default`: the walk keeps owner-wide INSTALLATION
    // discovery, but repository-level ownership still filters.
    db.raw.prepare("UPDATE app_workspaces SET workspace_id = 'default' WHERE app_id = ?").run(APP);
    liveTarget(db, OTHER_WS, 9002);
    seedTarget(db, APP, { workspaceId: OTHER_WS, repoId: 9008, repoOwner: ACCOUNT, repoName: "repo-9008" });
    stubGithub({ walk: { [INSTALLATION]: [repo(9001), repo(9002), repo(9008)] } });

    const listing = await get(db, listingPath());
    expect(listing.status).toBe(200);
    const body = (await listing.json()) as { repositories: Array<{ repo_id: number }> };
    expect(body.repositories.map((row) => row.repo_id)).toEqual([9001]);

    const taken = await post(db, targetsPath(), {
      bot_id: APP,
      repositories: [{ repo_id: 9002, owner: ACCOUNT, name: "repo-9002" }],
    });
    expect(taken.status).toBe(404);
    expect(await taken.json()).toEqual({ error: "target_repo_unclaimed", repo_ids: [9002] });
    expect(targetRows(db).map((row) => row.workspace_id).sort()).toEqual([OTHER_WS, OTHER_WS]);
  });

  test("another isolate's claim invalidates this isolate's cached availability on the next response", async () => {
    const db = await world();
    const calls = stubGithub({ walk: { [INSTALLATION]: [repo(9001)] } });
    const envB = { ...makeEnv(db), DB: separateCacheHost(db) } as unknown as Env;
    const list = async (): Promise<Response> =>
      worker.fetch(
        new Request(`https://worker.local${listingPath()}`, {
          headers: { Cookie: await sessionCookie(LOGIN) },
        }),
        envB,
      );

    const first = await list();
    expect(((await first.json()) as { repositories: Array<{ repo_id: number }> }).repositories.map((row) => row.repo_id)).toEqual([9001]);
    const walkCalls = calls.filter((url) => url.includes("/installation/repositories")).length;

    // Isolate A admits the repository; isolate B still has its cached GitHub
    // listing but must re-read the workspace facts and drop the row.
    liveTarget(db, OTHER_WS, 9001);
    const second = await list();
    expect(second.status).toBe(200);
    expect(((await second.json()) as { repositories: Array<{ repo_id: number }> }).repositories).toEqual([]);
    // The GitHub listing itself was reused — only the authorization facts refreshed.
    expect(calls.filter((url) => url.includes("/installation/repositories")).length).toBe(walkCalls);
  });

  test("direct creation uses the walked owner/name, so a crafted pair cannot evade the legacy duplicate guard", async () => {
    const db = await world();
    legacyBind(db, "default");
    // The legacy row is THIS workspace's own: it is not "taken", so the write
    // itself must compare the walked canonical identity, not the request pair.
    const legacy = legacyTarget(db, "default", ACCOUNT, "repo-9003");
    stubGithub({ walk: { [INSTALLATION]: [repo(9003)] } });

    const res = await post(db, targetsPath(), {
      bot_id: APP,
      repositories: [{ repo_id: 9003, owner: "evil", name: "wrong" }],
    });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      created: [],
      duplicates: [{ repo_id: 9003, owner: ACCOUNT, name: "repo-9003" }],
    });
    // Only the pre-existing legacy row exists; the crafted identity never landed.
    expect(targetRows(db)).toEqual([{ id: legacy, repo_id: null, workspace_id: "default", deleted_at: null }]);
  });
});

describe("legacy name-only identity", () => {
  test("a FOREIGN name-only target hides the repository and answers 404", async () => {
    const db = await world();
    legacyTarget(db, OTHER_WS, "Acme-Org", "Repo-9007");
    stubGithub({ walk: { [INSTALLATION]: [repo(9007)] } });

    const listing = await get(db, listingPath());
    expect(listing.status).toBe(200);
    expect(await listing.json()).toEqual({ repositories: [], degraded: false });

    const res = await post(db, targetsPath(), {
      bot_id: APP,
      repositories: [{ repo_id: 9007, owner: ACCOUNT, name: "repo-9007" }],
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "target_repo_unclaimed", repo_ids: [9007] });
    expect(targetRows(db)).toHaveLength(1); // the foreign legacy row only
  });

  test("a detached legacy row revives with its id, history and policy; ambiguity refuses", async () => {
    const db = await world();
    legacyBind(db, "default");
    const legacy = legacyTarget(db, "default", ACCOUNT, "Repo-9008");
    db.raw
      .prepare("UPDATE review_targets SET check_min_score = 42, deleted_at = datetime('now') WHERE id = ?")
      .run(legacy);
    // Two removed rows for 9009: the re-add may not guess which one to revive.
    const firstDup = legacyTarget(db, "default", ACCOUNT, "repo-9009");
    const secondDup = legacyTarget(db, "default", ACCOUNT, "repo-9009");
    db.raw
      .prepare("UPDATE review_targets SET deleted_at = datetime('now') WHERE id IN (?, ?)")
      .run(firstDup, secondDup);
    stubGithub({
      walk: { [INSTALLATION]: [repo(9008), repo(9009)] },
      userRepos: { [INSTALLATION]: [repo(9009, true)] },
    });

    const revived = await post(db, targetsPath(), {
      bot_id: APP,
      repositories: [{ repo_id: 9008, owner: ACCOUNT, name: "repo-9008" }],
    });
    expect(revived.status).toBe(201);
    const revivedBody = (await revived.json()) as { created: Array<{ target_id: string }> };
    expect(revivedBody.created[0]!.target_id).toBe(legacy);
    const row = targetRows(db).find((target) => target.id === legacy)!;
    expect(row).toMatchObject({ repo_id: 9008, workspace_id: "default", deleted_at: null });

    // The callback's create batch must refuse when the target's own ambiguity
    // gate refuses the target.
    const minted = await mint({ intent: "add-repositories", repos: [[9009, INSTALLATION]] });
    const ambiguous = await finish(db, minted.state, minted.cookie, LOGIN, "code-ambiguous");
    expect(ambiguous.status).toBe(200);
    expect(await ambiguous.text()).toContain(t("en", "apps.health.outcome.refused"));
    // Neither candidate was guessed into service and no new live row exists.
    expect(targetRows(db).filter((target) => target.repo_id === 9009)).toHaveLength(0);
    expect(
      targetRows(db).filter((target) => target.id === firstDup || target.id === secondDup).every((target) => target.deleted_at !== null),
    ).toBe(true);
  });
});

describe("user visibility gates credentialed installation writes", () => {
  test("a user who can see a live installation attaches it without an organization-admin role", async () => {
    const db = await world();
    stubGithub({
      userInstallations: [{ id: FRESH_INSTALLATION, app_id: GITHUB_APP_ID }],
      userRepos: { [FRESH_INSTALLATION]: [repo(9101)] },
      membership: "member",
    });
    const minted = await mint({ intent: "attach", installationId: FRESH_INSTALLATION });

    const res = await finish(db, minted.state, minted.cookie, LOGIN, "code-visible");

    expect(res.status).toBe(302);
    expect(attached(db, "default")).toContain(FRESH_INSTALLATION);
    expect(targetRows(db)).toEqual([]);
  });

  test("an installation the user cannot see fails closed and writes nothing", async () => {
    const db = await world();
    stubGithub({
      userInstallations: [{ id: OTHER_INSTALLATION, app_id: GITHUB_APP_ID }],
      userRepos: { [FRESH_INSTALLATION]: [repo(9101)] },
    });
    const minted = await mint({ intent: "attach", installationId: FRESH_INSTALLATION });

    const res = await finish(db, minted.state, minted.cookie, LOGIN, "code-invisible");

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(attached(db, "default")).not.toContain(FRESH_INSTALLATION);
    expect(targetRows(db)).toEqual([]);
  });

  test("connect attaches every installation GitHub lists for the caller", async () => {
    const db = await world();
    stubGithub({
      userInstallations: [
        { id: FRESH_INSTALLATION, app_id: GITHUB_APP_ID },
        { id: 7010, app_id: GITHUB_APP_ID },
      ],
    });
    const minted = await mint({ intent: "connect" });

    const res = await finish(db, minted.state, minted.cookie, LOGIN, "code-connect-proof");

    expect(res.status).toBe(302);
    expect(attached(db, "default")).toContain(FRESH_INSTALLATION);
    expect(attached(db, "default")).toContain(7010);
  });
});

describe("workspace retirement releases its repositories", () => {
  test("a deleted workspace's live targets leave the taken set for every other workspace", async () => {
    const db = await world();
    liveTarget(db, OTHER_WS, 9001);
    const before = await createReviewBotsStore(db).listTakenRepoIds(APP, "default");
    expect(before.has(9001)).toBe(true);

    expect(await deleteWorkspace(db, OTHER_WS, "2026-01-01T00:00:00.000Z", "self-hosted")).toBe("deleted");

    expect((await createReviewBotsStore(db).listTakenRepoIds(APP, "default")).has(9001)).toBe(false);
  });
});

describe("a mid-loop authority failure reports what was written", () => {
  test("the route answers the guard refusal with the rows already created", async () => {
    const db = await world();
    legacyBind(db, "default");
    stubGithub({ walk: { [INSTALLATION]: [repo(9003), repo(9004)] } });
    let batches = 0;
    let demoted = false;
    const host = {
      prepare: db.prepare.bind(db),
      raw: db.raw,
      batch: async (statements: unknown) => {
        batches += 1;
        const result = await db.batch(statements as never);
        // The first TARGET batch ran with the manager in place; demote before
        // the second repository's write. (Earlier batches belong to the
        // entitlement/platform reads.)
        if (!demoted && Array.isArray(statements) && statements.length >= 4) {
          demoted = true;
          db.raw
            .prepare(
              "UPDATE workspace_members SET role = 'member' WHERE workspace_id = 'default' AND user_id = (SELECT id FROM users WHERE github_login = ?)",
            )
            .run(LOGIN);
        }
        return result;
      },
    } as unknown as TestD1;
    const env = { ...makeEnv(db), DB: host } as unknown as Env;

    const res = await worker.fetch(
      new Request(`https://worker.local${targetsPath()}`, {
        method: "POST",
        headers: { Cookie: await sessionCookie(LOGIN), "Content-Type": "application/json" },
        body: JSON.stringify({
          bot_id: APP,
          repositories: [
            { repo_id: 9003, owner: ACCOUNT, name: "repo-9003" },
            { repo_id: 9004, owner: ACCOUNT, name: "repo-9004" },
          ],
        }),
      }),
      env,
    );

    expect(res.status).toBe(403);
    const body = (await res.json()) as {
      error: string;
      created: Array<{ repo_id: number }>;
      refused: Array<{ repo_id: number; reason: string }>;
    };
    expect(body.error).toBe("forbidden");
    expect(body.created.map((row) => row.repo_id)).toEqual([9003]);
    expect(body.refused[0]).toMatchObject({ repo_id: 9004, reason: "not_manager" });
    expect(targetRows(db).map((row) => row.repo_id)).toEqual([9003]);
  });
});
