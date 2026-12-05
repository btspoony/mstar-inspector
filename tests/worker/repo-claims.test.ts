/**
 * End-to-end repo claims (v130 Task 4): ONE GitHub installation, several
 * signed-in workspace managers, and the whole chain driven through the WORKER
 * ROUTES — `GET /setup/{appId}` → `POST /setup/{appId}` (intent cookie, state
 * cookie, authorize Location) → `GET /dashboard/oauth/app-callback` → `GET
 * /setup/{appId}/result`. No helper mints the state on the tests' behalf except
 * the one flagged foreign-App contrast case.
 *
 * The plan's Concurrency table is the second half, one named test per row:
 * two OVERLAPPING callbacks colliding on a repository, a workspace retired or a
 * manager demoted between the POST and the callback, an App secret rotated
 * mid-flow, the installation webhook landing before and after a claim, and a
 * legacy bind landing between the POST and the callback.
 *
 * GitHub is stubbed at the `fetch` boundary (no live call); every refusal
 * asserts ZERO `installation_repo_claims` rows, and every successful claim
 * asserts `bound_workspace_id` was never written — the repo-claim path is a
 * different claim surface from the legacy installation-wide bind.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Webhooks } from "@octokit/webhooks";
import worker from "../../src/worker/index";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue, signValue, verifyValue } from "../../src/dashboard/session";
import { mintAppUserState } from "../../src/dashboard/index";
import {
  createMigratedTestD1,
  seedWorkspaceMember,
  staleMaintenanceStatement,
  withSessionSpy,
  type TestD1,
} from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";
import { MAINTENANCE_MODE_SQL, setMaintenanceMode } from "../../src/dashboard/runtime-config-store";
import { t } from "../../src/i18n";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "repo", "claims", "session", "secret", "32b"].join("-");
const TEST_KEY = Buffer.alloc(32, 17).toString("base64");
const STATE_COOKIE = "__Host-mstar-app-user-state";
const BIND_COOKIE = "__Host-mstar-bind-state";
const INTENT_COOKIE = "__Host-mstar-setup-intent";
const CLAIM_RESULT_COOKIE = "__Host-mstar-claim-result";
const APP = "app-claims";
const GITHUB_APP_ID = 8801;
/** An App with NO stored secret: the legacy org-admin bind face. */
const LEGACY_APP = "app-claims-legacy";
const LEGACY_GITHUB_APP_ID = 8802;
const LEGACY_INSTALLATION = 4202;
/** An App owned by beta and never shared: alice can neither claim nor set it up. */
const FOREIGN_APP = "app-claims-foreign";
const FOREIGN_GITHUB_APP_ID = 8803;
const INSTALLATION = 4201;
const WS_A = "ws-claims-alpha";
const WS_B = "ws-claims-beta";
const APP_CLIENT_ID = "claims-app-client-id";
const APP_SECRET = "claims-app-secret";
const ROTATED_SECRET = "claims-app-secret-rotated";
const WEBHOOK_SECRET = "claims-webhook-secret";
const GLOBAL_CLIENT_ID = "oauth-client-id";
const ACCOUNT = "acme-org";

function makeEnv(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: GLOBAL_CLIENT_ID,
    GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as unknown as Env;
}

const secrets = {
  clientId: GLOBAL_CLIENT_ID,
  clientSecret: OAUTH_CLIENT_SECRET,
  sessionSecret: SESSION_SECRET,
};

const BOX = createSecretbox(TEST_KEY);

function seedWorkspace(db: TestD1, id: string, name: string): void {
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', '2026-01-01T00:00:00.000Z')",
    )
    .run(id, id, name);
}

/**
 * One App, its owner's install state and chain (exactly the rows `createApp`
 * writes, so a claim batch has a chain to copy), and one installation row.
 * `secret` is the App-with-stored-credential precondition of the repo-claim
 * face; an App without one keeps the installation-wide org-admin bind.
 */
async function seedApp(
  db: TestD1,
  options: {
    id: string;
    githubAppId: number;
    secret: boolean;
    installationId: number;
    owner?: string;
    scope?: "shared" | "owned";
  },
): Promise<void> {
  const owner = options.owner ?? WS_A;
  const scope = options.scope ?? "shared";
  const pem = await BOX.encryptSecret(await testAppPem(), `github_apps.private_key_enc:${options.id}`);
  const clientSecretEnc = options.secret
    ? await BOX.encryptSecret(APP_SECRET, `github_apps.client_secret_enc:${options.id}`)
    : null;
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc, client_id,
          client_secret_enc, created_by, status, scope, shared_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'x', 'active', ?, ?, '2026-01-01T00:00:00.000Z',
               '2026-01-01T00:00:00.000Z')`,
    )
    .run(
      options.id,
      options.id,
      options.githubAppId,
      options.id,
      pem,
      await BOX.encryptSecret(WEBHOOK_SECRET, `github_apps.webhook_secret_enc:${options.id}`),
      options.secret ? APP_CLIENT_ID : null,
      clientSecretEnc,
      scope,
      scope === "shared" ? "2026-01-01T00:00:00.000Z" : null,
    );
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(options.id, owner);
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, scope, shared_at, multiplier, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(options.id, owner, options.id, scope, scope === "shared" ? "2026-01-01T00:00:00.000Z" : null);
  db.raw
    .prepare(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
       VALUES (?, ?, '2026-01-01T00:00:00.000Z')`,
    )
    .run(options.id, owner);
  db.raw
    .prepare("INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, 1, ?)")
    .run(options.id, owner, options.id);
  db.raw
    .prepare(
      `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
       VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z')`,
    )
    .run(crypto.randomUUID(), options.id, options.installationId, ACCOUNT);
}

/** The claim world: the secret-bearing shared App, its installation, alpha and beta. */
async function world(): Promise<TestD1> {
  const db = createMigratedTestD1();
  seedWorkspace(db, WS_A, "Alpha workspace");
  seedWorkspace(db, WS_B, "Beta workspace");
  seedWorkspaceMember(db, WS_A, "alice", "owner");
  seedWorkspaceMember(db, WS_B, "bob", "owner");
  await seedApp(db, { id: APP, githubAppId: GITHUB_APP_ID, secret: true, installationId: INSTALLATION });
  return db;
}

async function sessionCookie(login: string): Promise<string> {
  return `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
}

/** One response's cookie value, by name. */
function setCookie(res: Response, name: string): string {
  const header = res.headers.getSetCookie().find((value) => value.startsWith(`${name}=`)) ?? "";
  return header.split(";")[0]!.slice(name.length + 1);
}

async function request(
  db: TestD1,
  path: string,
  init: RequestInit,
): Promise<Response> {
  return worker.fetch(new Request(`https://worker.local${path}`, { ...init, redirect: "manual" }), makeEnv(db));
}

async function getPath(db: TestD1, path: string, login: string | null): Promise<Response> {
  const headers: Record<string, string> = {};
  if (login !== null) headers.Cookie = await sessionCookie(login);
  return request(db, path, { headers });
}

/** The result page as the callback's redirect hands it to the browser. */
async function resultPage(
  db: TestD1,
  path: string,
  login: string,
  attemptCookie: string,
): Promise<Response> {
  return request(db, path, {
    headers: { Cookie: `${await sessionCookie(login)}; ${CLAIM_RESULT_COOKIE}=${attemptCookie}` },
  });
}

/** The attempt cookie a successful callback's redirect carries. */
function attemptOf(res: Response): string {
  return setCookie(res, CLAIM_RESULT_COOKIE);
}

const setupPath = (appId = APP, installationId = INSTALLATION): string =>
  `/setup/${appId}?installation_id=${installationId}`;

const resultPath = (workspaceId: string, appId = APP, installationId = INSTALLATION): string =>
  `/setup/${appId}/result?installation_id=${installationId}&workspace=${encodeURIComponent(workspaceId)}`;

type Form = { intent: string; intentCookie: string; installationId: string; workspaces: string[] };

/** The zero-JS confirmation page's hidden fields and the intent cookie it set. */
function formOf(res: Response, html: string): Form {
  const intentCookie = setCookie(res, INTENT_COOKIE);
  return {
    intent: /name="intent" value="([^"]+)"/.exec(html)?.[1] ?? "",
    intentCookie,
    installationId: /name="installation_id" value="([^"]+)"/.exec(html)?.[1] ?? "",
    workspaces: [...html.matchAll(/name="workspace" value="([^"]+)"/g)].map((match) => match[1]!),
  };
}

/** `POST /setup/{appId}` exactly as the rendered form does. */
async function confirm(
  db: TestD1,
  login: string,
  form: Form,
  workspaceId: string,
  appId = APP,
): Promise<Response> {
  return request(db, `/setup/${appId}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `${await sessionCookie(login)}; ${INTENT_COOKIE}=${form.intentCookie}`,
    },
    body: new URLSearchParams({
      installation_id: form.installationId,
      workspace: workspaceId,
      intent: form.intent,
    }).toString(),
  });
}

type Flow = {
  /** The GET page's HTML (its repository list is part of the AC-1/AC-2 evidence). */
  html: string;
  candidates: string[];
  /** The `state` query GitHub returns with the code (from the authorize URL). */
  state: string;
  /** The signed App-user state cookie the browser holds, compared to `state`. */
  stateCookie: string;
  authorize: URL;
  /** The workspace the form submitted. */
  workspaceId: string;
};

/** `GET /setup/{appId}` → `POST /setup/{appId}`: the two real claim starts. */
async function startFlow(
  db: TestD1,
  login: string,
  options: { workspaceId: string; appId?: string; installationId?: number },
): Promise<Flow> {
  const appId = options.appId ?? APP;
  const installationId = options.installationId ?? INSTALLATION;
  const page = await getPath(db, setupPath(appId, installationId), login);
  expect(page.status).toBe(200);
  const html = await page.text();
  const form = formOf(page, html);
  expect(form.intent).not.toBe("");
  const started = await confirm(db, login, form, options.workspaceId, appId);
  expect(started.status).toBe(302);
  const authorize = new URL(started.headers.get("Location") ?? "");
  const stateCookie = setCookie(started, STATE_COOKIE);
  const state = authorize.searchParams.get("state") ?? "";
  // The browser returns the `state` it was sent AND the cookie the POST set;
  // a flow whose two halves disagree could never complete, so assert it here
  // rather than letting every later callback answer the state error.
  expect(state).not.toBe("");
  expect(state).toBe(stateCookie);
  return { html, candidates: form.workspaces, state, stateCookie, authorize, workspaceId: options.workspaceId };
}

type Repo = { id: number; name: string; admin?: unknown };

const repo = (id: number, admin: unknown = true): Repo => ({ id, name: `repo-${id}`, admin });

/** One callback's GitHub answers, keyed by the authorization code it exchanges. */
type CallbackAnswer = {
  login: string;
  repos: Repo[] | null;
  /** User-listing page size; below `repos.length` it makes the walk follow `Link` pages. */
  pageSize?: number;
  /** Holds the request at the repository listing, before any batch writes. */
  hold?: Promise<void>;
  onListing?: () => void;
};

type GhState = {
  /** The installation listing the setup GET's probe walks. */
  installationRepos: Repo[];
  /** The setup GET's per-repository admin verdict. */
  adminOf: (name: string) => boolean | "unknown";
  /** The user's org role, for the legacy org-admin bind's proof. */
  orgRole: "admin" | "member";
  /** The installations `GET /user/installations` reports to this user. */
  visibleInstallations: number[];
  exchangeError: string | null;
  answers: Map<string, CallbackAnswer>;
  calls: string[];
};

let gh: GhState;

function stubGithub(init: Partial<GhState> = {}): GhState {
  gh = {
    installationRepos: [repo(11), repo(12), repo(13)],
    adminOf: () => true,
    orgRole: "admin",
    visibleInstallations: [INSTALLATION],
    exchangeError: null,
    answers: new Map(),
    calls: [],
    ...init,
  };
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    gh.calls.push(url);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const bearer = /^Bearer token-for-(.+)$/.exec(
      String((init?.headers as Record<string, string> | undefined)?.["Authorization"] ?? ""),
    )?.[1];
    if (url === "https://github.com/login/oauth/access_token") {
      const code = String((JSON.parse(String(init?.body ?? "{}")) as { code?: string }).code ?? "");
      const answer = gh.answers.get(code);
      if (gh.exchangeError !== null || answer === undefined) {
        return json({ error: gh.exchangeError ?? "bad_verification_code", error_description: "nope" });
      }
      return json({ access_token: `token-for-${code}` });
    }
    if (url === "https://api.github.com/user") {
      const answer = bearer === undefined ? undefined : gh.answers.get(bearer);
      return answer === undefined ? json({ message: "no such token" }, 401) : json({ login: answer.login, id: 1 });
    }
    if (/^https:\/\/api\.github\.com\/user\/installations\/\d+\/repositories\?/.test(url)) {
      const answer = bearer === undefined ? undefined : gh.answers.get(bearer);
      if (answer === undefined) return json({ message: "no such token" }, 401);
      answer.onListing?.();
      if (answer.hold !== undefined) await answer.hold;
      if (answer.repos === null) return json({ message: "boom" }, 500);
      // A `pageSize` below the repository count makes this a real paginated
      // listing: GitHub's own `Link: <…>; rel="next"` chain, which the walk follows.
      const listing = new URL(url);
      const pageSize = answer.pageSize ?? answer.repos.length;
      const page = Number(listing.searchParams.get("page") ?? "1");
      const pageRows = answer.repos.slice((page - 1) * pageSize, page * pageSize);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (page * pageSize < answer.repos.length) {
        headers.link = `<${listing.origin}${listing.pathname}?per_page=${pageSize}&page=${page + 1}>; rel="next"`;
      }
      return new Response(
        JSON.stringify({
          repositories: pageRows.map((row) => ({
            id: row.id,
            name: row.name,
            owner: { login: ACCOUNT },
            ...(row.admin === "absent" ? {} : { permissions: { admin: row.admin ?? false } }),
          })),
        }),
        { status: 200, headers },
      );
    }
    if (/^https:\/\/api\.github\.com\/user\/installations\?/.test(url)) {
      return json({ installations: gh.visibleInstallations.map((id) => ({ id })) });
    }
    if (/^https:\/\/api\.github\.com\/app\/installations\/\d+$/.test(url)) {
      return json({ id: INSTALLATION, account: { login: ACCOUNT, type: "Organization" } });
    }
    if (/^https:\/\/api\.github\.com\/app\/installations\/\d+\/access_tokens$/.test(url)) {
      return json({ token: "installation-token" }, 201);
    }
    if (url.startsWith("https://api.github.com/installation/repositories")) {
      return json({
        repositories: gh.installationRepos.map((row) => ({
          id: row.id,
          name: row.name,
          owner: { login: ACCOUNT },
        })),
      });
    }
    if (/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/collaborators\/[^/]+\/permission$/.test(url)) {
      const name = decodeURIComponent(url.split("/repos/")[1]!.split("/")[1]!);
      const verdict = gh.adminOf(name);
      if (verdict === "unknown") return json({ message: "boom" }, 500);
      return json({ permission: verdict ? "admin" : "read" });
    }
    if (/^https:\/\/api\.github\.com\/user\/memberships\/orgs\//.test(url)) {
      return json({ state: "active", role: gh.orgRole });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
  return gh;
}

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

/**
 * The App user callback: the `state` QUERY comes from the authorize URL GitHub
 * redirected to, the COOKIE is the one the POST set. They are the same value in
 * a real browser round trip; keeping them separate is what lets a test prove
 * the callback compares the query against the cookie.
 */
async function finish(
  db: TestD1,
  login: string,
  flow: Flow,
  answer: Omit<CallbackAnswer, "login">,
  code = "code-1",
): Promise<Response> {
  gh.answers.set(code, { login, ...answer });
  return request(db, `/dashboard/oauth/app-callback?code=${code}&state=${encodeURIComponent(flow.state)}`, {
    headers: { Cookie: `${await sessionCookie(login)}; ${STATE_COOKIE}=${flow.stateCookie}` },
  });
}

type ClaimRow = {
  repo_id: number;
  installation_id: number;
  workspace_id: string;
  repo_owner: string;
  repo_name: string;
  claimed_by: string;
  claimed_at: string;
};

const claimRows = (db: TestD1, appId = APP): ClaimRow[] =>
  db.raw
    .query(
      `SELECT repo_id, installation_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at
         FROM installation_repo_claims WHERE app_id = ? ORDER BY repo_id`,
    )
    .all(appId) as ClaimRow[];

const ownedBy = (db: TestD1, workspaceId: string): ClaimRow[] =>
  claimRows(db).filter((row) => row.workspace_id === workspaceId);

const ownedIds = (db: TestD1, workspaceId: string): number[] =>
  ownedBy(db, workspaceId).map((row) => row.repo_id);

const installStates = (db: TestD1, workspaceId: string, appId = APP): unknown[] =>
  db.raw
    .query("SELECT github_app_id, workspace_id FROM app_installations WHERE github_app_id = ? AND workspace_id = ?")
    .all(appId, workspaceId);

const chain = (db: TestD1, workspaceId: string, appId = APP): Array<{ position: number; bot_id: string }> =>
  db.raw
    .query("SELECT position, bot_id FROM app_install_bots WHERE github_app_id = ? AND workspace_id = ? ORDER BY position")
    .all(appId, workspaceId) as Array<{ position: number; bot_id: string }>;

/**
 * The three tables a refused claim must leave untouched — every claim row of
 * the App, plus the workspace's install state and chain — so "writes nothing"
 * is compared against the real prior state, not against emptiness.
 */
const claimSurfaces = (db: TestD1, workspaceId: string, appId = APP): string =>
  JSON.stringify({
    claims: claimRows(db, appId),
    states: installStates(db, workspaceId, appId),
    chain: chain(db, workspaceId, appId),
  });

type InstallationRow = {
  id: string;
  app_id: string;
  installation_id: number;
  account_login: string | null;
  seen_at: string;
  removed_at: string | null;
  bound_workspace_id: string | null;
};

const installationRow = (db: TestD1, appId = APP, installationId = INSTALLATION): InstallationRow | null =>
  db.raw
    .query<InstallationRow, [string, number]>(
      `SELECT id, app_id, installation_id, account_login, seen_at, removed_at, bound_workspace_id
         FROM github_app_installations WHERE app_id = ? AND installation_id = ?`,
    )
    .get(appId, installationId);

const boundTo = (db: TestD1, appId = APP, installationId = INSTALLATION): string | null =>
  installationRow(db, appId, installationId)?.bound_workspace_id ?? null;

describe("AC-1: a repository admin who is no org owner claims through the setup routes", () => {
  test("the setup page lists only the administered repositories and the claim lands on the result page", async () => {
    const db = await world();
    // alice administers two of the installation's three repositories, and
    // GitHub says she is NOT an org admin — the repo claim needs neither.
    const github = stubGithub({ adminOf: (name) => name !== "repo-13", orgRole: "member" });

    const page = await getPath(db, setupPath(), "alice");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(t("en", "settings.claimRepoListHeading"));
    expect(html).toContain(`${ACCOUNT}/repo-11`);
    expect(html).toContain(`${ACCOUNT}/repo-12`);
    expect(html).not.toContain(`${ACCOUNT}/repo-13`);

    const form = formOf(page, html);
    const started = await confirm(db, "alice", form, WS_A);
    expect(started.status).toBe(302);
    const authorize = new URL(started.headers.get("Location") ?? "");
    expect(authorize.origin).toBe("https://github.com");
    expect(authorize.searchParams.get("client_id")).toBe(APP_CLIENT_ID);
    const stateCookie = setCookie(started, STATE_COOKIE);
    const state = authorize.searchParams.get("state") ?? "";
    expect(stateCookie).not.toBe("");
    expect(state).toBe(stateCookie);

    const done = await finish(
      db,
      "alice",
      { html, candidates: form.workspaces, state, stateCookie, authorize, workspaceId: WS_A },
      { repos: [repo(11), repo(12), repo(13, false)] },
    );
    expect(done.status).toBe(302);
    expect(done.headers.get("Location")).toBe(resultPath(WS_A));

    expect(ownedIds(db, WS_A)).toEqual([11, 12]);
    expect(installStates(db, WS_A)).toHaveLength(1);
    expect(chain(db, WS_A)).toEqual([{ position: 1, bot_id: APP }]);
    expect(boundTo(db)).toBeNull();
    // The repo-claim path never asks for the org membership: the admin bit per
    // repository is the whole authorization.
    expect(github.calls.some((url) => url.includes("/user/memberships/orgs/"))).toBe(false);

    const result = await resultPage(db, resultPath(WS_A), "alice", attemptOf(done));
    expect(result.status).toBe(200);
    const resultHtml = await result.text();
    expect(resultHtml).toContain(t("en", "settings.claimResultHeading", { workspace: "Alpha workspace" }));
    expect(resultHtml).toContain(t("en", "settings.claimResultClaimed", { workspace: "Alpha workspace" }));
    expect(resultHtml).toContain(`${ACCOUNT}/repo-11`);
    expect(resultHtml).toContain(`${ACCOUNT}/repo-12`);
    expect(resultHtml).not.toContain(`${ACCOUNT}/repo-13`);
    expect(resultHtml).toContain(`href="/dashboard/${WS_A}/apps?install=${GITHUB_APP_ID}"`);
    expect(resultHtml).toContain(">Continue installation</a>");
    expect(resultHtml).not.toContain(`href="/dashboard/${WS_A}/apps/${GITHUB_APP_ID}`);
  });
});

describe("read-your-writes bookmark propagation", () => {
  test("a late maintenance close refuses the claim when only the raw primary sees it", async () => {
    const db = await world();
    stubGithub();
    const flow = await startFlow(db, "alice", { workspaceId: WS_A });
    await setMaintenanceMode(
      db,
      { enabled: true, reason: "window", actor: "ops" },
      new Date().toISOString(),
    );
    const before = claimSurfaces(db, WS_A);
    // The replica behind the write session still reports the window open, so
    // only a read of the raw primary binding can refuse this claim.
    const { db: spyDb } = withSessionSpy(db, "bm-claim-4", {
      sessionPrepare: (query) => (query === MAINTENANCE_MODE_SQL ? staleMaintenanceStatement() : null),
    });
    gh.answers.set("code-maint", { login: "alice", repos: [repo(11)] });
    const res = await request(
      spyDb,
      `/dashboard/oauth/app-callback?code=code-maint&state=${encodeURIComponent(flow.state)}`,
      { headers: { Cookie: `${await sessionCookie("alice")}; ${STATE_COOKIE}=${flow.stateCookie}` } },
    );
    expect(res.status).toBe(503);
    expect(claimSurfaces(db, WS_A)).toBe(before);
    expect(claimRows(db)).toEqual([]);
    expect(res.headers.getSetCookie().some((value) => value.startsWith("X-D1-Bookmark="))).toBe(false);
  });

  test("a successful claim opens a primary session and advances X-D1-Bookmark", async () => {
    const base = await world();
    stubGithub();
    const flow = await startFlow(base, "alice", { workspaceId: WS_A });
    // The callback is a GET that writes: the method middleware opens nothing
    // for it, so the route's own primary session is the only one observed.
    const { db, constraints } = withSessionSpy(base, "bm-claim-3");
    gh.answers.set("code-bm", { login: "alice", repos: [repo(11)] });
    const res = await request(
      db,
      `/dashboard/oauth/app-callback?code=code-bm&state=${encodeURIComponent(flow.state)}`,
      { headers: { Cookie: `${await sessionCookie("alice")}; ${STATE_COOKIE}=${flow.stateCookie}` } },
    );
    expect(res.status).toBe(302);
    expect(constraints).toEqual(["first-primary"]);
    expect(res.headers.getSetCookie()).toContain(
      "X-D1-Bookmark=bm-claim-3; HttpOnly; SameSite=Lax; Path=/; Max-Age=60; Secure",
    );
    expect(ownedIds(base, WS_A)).toEqual([11]);
  });
});

describe("AC-2: a user with no administered repository", () => {
  test("the setup page answers the no-admin notice, offers no form and starts no authorization", async () => {
    const db = await world();
    const github = stubGithub({ adminOf: () => false });

    const page = await getPath(db, setupPath(), "alice");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(t("en", "settings.claimNoAdminTitle"));
    expect(html).toContain(t("en", "settings.claimNoAdmin", { account: ACCOUNT }));
    // Nothing is offered, nothing is authorized, nothing is written.
    expect(html).not.toContain('name="workspace"');
    expect(setCookie(page, INTENT_COOKIE)).toBe("");
    expect(github.calls.some((url) => url.includes("github.com/login/oauth/authorize"))).toBe(false);
    expect(claimRows(db)).toEqual([]);
    expect(installStates(db, WS_B)).toEqual([]);
  });

  test("a callback that finds zero admin repositories renders the same notice and writes nothing", async () => {
    const db = await world();
    stubGithub();
    const flow = await startFlow(db, "bob", { workspaceId: WS_B });

    const done = await finish(db, "bob", flow, { repos: [repo(11, false), repo(12, "absent")] });
    expect(done.status).toBe(200);
    const html = await done.text();
    expect(html).toContain(t("en", "settings.claimNoAdminTitle"));
    expect(html).toContain(ACCOUNT);
    // The copy names the permission the claim needs, not just the account: a
    // notice that dropped the admin requirement would still contain the account.
    expect(html).toContain("Claiming needs the admin permission");
    expect(claimRows(db)).toEqual([]);
    expect(installStates(db, WS_B)).toEqual([]);
    expect(chain(db, WS_B)).toEqual([]);
  });
});

describe("AC-4: the workspace choice", () => {
  test("a user managing one workspace gets a single form and the claim lands there", async () => {
    const db = await world();
    stubGithub();
    const flow = await startFlow(db, "alice", { workspaceId: WS_A });
    expect(flow.candidates).toEqual([WS_A]);

    expect((await finish(db, "alice", flow, { repos: [repo(11)] })).status).toBe(302);
    expect(ownedIds(db, WS_A)).toEqual([11]);
    expect(ownedBy(db, WS_B)).toEqual([]);
  });

  test("several managed workspaces render one form each and only the chosen one receives the claim", async () => {
    const db = await world();
    // carol manages BOTH workspaces, so the setup page must offer a choice.
    seedWorkspaceMember(db, WS_A, "carol", "admin");
    seedWorkspaceMember(db, WS_B, "carol", "admin");
    stubGithub();

    const page = await getPath(db, setupPath(), "carol");
    expect(page.status).toBe(200);
    const html = await page.text();
    const form = formOf(page, html);
    expect(form.workspaces).toEqual([WS_A, WS_B]);
    expect(html.match(/name="workspace"/g) ?? []).toHaveLength(2);

    const started = await confirm(db, "carol", form, WS_B);
    expect(started.status).toBe(302);
    const authorize = new URL(started.headers.get("Location") ?? "");
    const flow: Flow = {
      html,
      candidates: form.workspaces,
      state: authorize.searchParams.get("state") ?? "",
      stateCookie: setCookie(started, STATE_COOKIE),
      authorize,
      workspaceId: WS_B,
    };
    expect((await finish(db, "carol", flow, { repos: [repo(11)] })).status).toBe(302);

    expect(ownedIds(db, WS_B)).toEqual([11]);
    expect(ownedBy(db, WS_A)).toEqual([]);
    expect(installStates(db, WS_B)).toHaveLength(1);
    expect(installStates(db, WS_A)).toHaveLength(1); // the owner's seeded state, unchanged
  });
});

describe("AC-5: a callback with a bad state, App or code", () => {
  test("a state cookie that differs from the state param answers the state error", async () => {
    // Mutation proof for the query/cookie split: the QUERY is the authorize
    // URL's state (what GitHub redirects back with) and the COOKIE is the one
    // the POST set. If the callback were driven with the cookie in both places,
    // a forged cookie would answer 302 and this 400 would never appear.
    const db = await world();
    stubGithub();
    const flow = await startFlow(db, "alice", { workspaceId: WS_A });
    gh.answers.set("code-1", { login: "alice", repos: [repo(11)] });
    expect(flow.state).not.toBe("forged");
    // The flow's own state really is the cookie's value: the query is the
    // authorize URL's, the cookie is the POST's, and both agree here.
    expect(flow.state).toBe(flow.stateCookie);
    const res = await request(
      db,
      `/dashboard/oauth/app-callback?code=code-1&state=${encodeURIComponent(flow.state)}`,
      { headers: { Cookie: `${await sessionCookie("alice")}; ${STATE_COOKIE}=forged` } },
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(t("en", "common.oauth.stateInvalid"));
    expect(claimRows(db)).toEqual([]);

    // Positive control on the SAME flow: only the cookie differed, so the 400
    // above is the cookie/query comparison and not a broken flow.
    gh.answers.set("code-2", { login: "alice", repos: [repo(11)] });
    const honest = await request(
      db,
      `/dashboard/oauth/app-callback?code=code-2&state=${encodeURIComponent(flow.state)}`,
      { headers: { Cookie: `${await sessionCookie("alice")}; ${STATE_COOKIE}=${flow.stateCookie}` } },
    );
    expect(honest.status).toBe(302);
    expect(ownedIds(db, WS_A)).toEqual([11]);

    // The reverse direction: a forged QUERY against the real cookie is refused
    // too, so the callback compares both halves rather than trusting either.
    const forgedQuery = await request(
      db,
      `/dashboard/oauth/app-callback?code=code-3&state=forged`,
      { headers: { Cookie: `${await sessionCookie("alice")}; ${STATE_COOKIE}=${flow.stateCookie}` } },
    );
    expect(forgedQuery.status).toBe(400);
    expect(await forgedQuery.text()).toContain(t("en", "common.oauth.stateInvalid"));
    expect(claimRows(db)).toHaveLength(1);
  });

  test("finish() sends the authorize URL's state as the query, not the cookie", async () => {
    // Mutation proof for the driver itself: a flow whose `state` was tampered
    // with (cookie untouched) must fail. If `finish()` put the cookie in the
    // `state` query — the very bug this test exists for — this would be a 302.
    const db = await world();
    stubGithub();
    const flow = await startFlow(db, "alice", { workspaceId: WS_A });
    const res = await finish(db, "alice", { ...flow, state: "forged" }, { repos: [repo(11)] });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(t("en", "common.oauth.stateInvalid"));
    expect(claimRows(db)).toEqual([]);
  });

  test("an expired state answers the state error and writes nothing", async () => {
    const db = await world();
    stubGithub();
    const expired = await signValue(
      JSON.stringify({
        kind: "app-user",
        nonce: "n",
        login: "alice",
        workspaceId: WS_A,
        appId: APP,
        githubAppId: GITHUB_APP_ID,
        installationId: INSTALLATION,
        returnTo: resultPath(WS_A),
        exp: Math.floor(Date.now() / 1000) - 1,
      }),
      SESSION_SECRET,
    );
    gh.answers.set("code-1", { login: "alice", repos: [repo(11)] });
    const res = await request(
      db,
      `/dashboard/oauth/app-callback?code=code-1&state=${encodeURIComponent(expired)}`,
      { headers: { Cookie: `${await sessionCookie("alice")}; ${STATE_COOKIE}=${expired}` } },
    );
    expect(res.status).toBe(400);
    expect(claimRows(db)).toEqual([]);
  });

  test("a state naming an App that stopped being claimable answers 404", async () => {
    const db = await world();
    stubGithub();
    const flow = await startFlow(db, "alice", { workspaceId: WS_A });
    // The App is retired between the POST and the callback.
    db.raw.prepare("UPDATE github_apps SET deleted_at = datetime('now') WHERE id = ?").run(APP);
    db.raw.prepare("UPDATE review_bots SET deleted_at = datetime('now') WHERE id = ?").run(APP);

    const res = await finish(db, "alice", flow, { repos: [repo(11)] });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain(t("en", "common.oauth.bindUnavailable"));
    expect(claimRows(db)).toEqual([]);
  });

  test("a state minted for an App this login cannot claim answers 404", async () => {
    // Contrast case (documented deviation from F-001): no setup route exists
    // for an App the caller can neither own nor reach, so the state is minted
    // directly to exercise the callback's own App admission.
    const db = await world();
    await seedApp(db, {
      id: FOREIGN_APP,
      githubAppId: FOREIGN_GITHUB_APP_ID,
      secret: true,
      installationId: 4299,
      owner: WS_B,
      scope: "owned",
    });
    stubGithub();
    const headers: string[] = [];
    const minted = await mintAppUserState(
      {
        req: { url: "https://worker.local/dashboard/oauth/app-callback" },
        header: (_name: string, value: string) => void headers.push(value),
      } as never,
      secrets,
      {
        login: "alice",
        workspaceId: WS_A,
        app: { id: FOREIGN_APP, github_app_id: FOREIGN_GITHUB_APP_ID, client_id: APP_CLIENT_ID },
        installationId: 4299,
        returnTo: resultPath(WS_A, FOREIGN_APP, 4299),
      },
    );
    expect(minted).not.toBeNull();
    const state = new URL(minted!.authorizeUrl).searchParams.get("state") ?? "";
    const pair = (headers[0] ?? "").split(";")[0] ?? "";
    const cookie = pair.slice(pair.indexOf("=") + 1);
    gh.answers.set("code-1", { login: "alice", repos: [repo(11)] });

    const res = await request(
      db,
      `/dashboard/oauth/app-callback?code=code-1&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: `${await sessionCookie("alice")}; ${STATE_COOKIE}=${cookie}` } },
    );
    expect(res.status).toBe(404);
    expect(claimRows(db, FOREIGN_APP)).toEqual([]);
  });

  test("a missing code answers missingCode", async () => {
    const db = await world();
    const github = stubGithub();
    const flow = await startFlow(db, "alice", { workspaceId: WS_A });
    const before = github.calls.length;
    const res = await request(
      db,
      `/dashboard/oauth/app-callback?state=${encodeURIComponent(flow.state)}`,
      { headers: { Cookie: `${await sessionCookie("alice")}; ${STATE_COOKIE}=${flow.stateCookie}` } },
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(t("en", "common.oauth.missingCode"));
    // No GitHub call happened for the missing code.
    expect(github.calls.length).toBe(before);
    expect(claimRows(db)).toEqual([]);
  });

  test("an unsafe code shape answers codeRejected before any GitHub call", async () => {
    const db = await world();
    const github = stubGithub();
    const flow = await startFlow(db, "alice", { workspaceId: WS_A });
    const before = github.calls.length;
    const res = await request(
      db,
      `/dashboard/oauth/app-callback?code=${encodeURIComponent("bad code!")}&state=${encodeURIComponent(flow.state)}`,
      { headers: { Cookie: `${await sessionCookie("alice")}; ${STATE_COOKIE}=${flow.stateCookie}` } },
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(t("en", "common.oauth.codeRejected"));
    expect(github.calls.length).toBe(before);
    expect(claimRows(db)).toEqual([]);
  });

  test("a success expires the state cookie, so the replay answers the state error", async () => {
    const db = await world();
    stubGithub();
    const flow = await startFlow(db, "alice", { workspaceId: WS_A });
    const first = await finish(db, "alice", flow, { repos: [repo(11)] });
    expect(first.status).toBe(302);
    const rows = claimRows(db);

    // The callback's FIRST header expires the state cookie — one-time use
    // without a nonce store. A browser therefore replays with no cookie at all,
    // which is exactly what the replay below sends.
    const expired = first.headers
      .getSetCookie()
      .find((value) => value.startsWith(`${STATE_COOKIE}=`) && value.includes("Max-Age=0"));
    expect(expired).toBeDefined();
    expect(expired).toContain("Max-Age=0");

    const replay = await request(
      db,
      `/dashboard/oauth/app-callback?code=code-1&state=${encodeURIComponent(flow.state)}`,
      { headers: { Cookie: await sessionCookie("alice") } },
    );
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain(t("en", "common.oauth.stateInvalid"));
    expect(claimRows(db)).toEqual(rows);
  });
});

describe("AC-6: an App without a stored secret keeps the org-admin path", () => {
  async function legacyWorld(orgRole: "admin" | "member"): Promise<TestD1> {
    const db = await world();
    await seedApp(db, {
      id: LEGACY_APP,
      githubAppId: LEGACY_GITHUB_APP_ID,
      secret: false,
      installationId: LEGACY_INSTALLATION,
    });
    stubGithub({ orgRole, visibleInstallations: orgRole === "admin" ? [LEGACY_INSTALLATION] : [] });
    gh.answers.set("abc123", { login: "alice", repos: [] });
    return db;
  }

  test("the setup page keeps the org-admin confirmation and its POST starts the dashboard step-up", async () => {
    const db = await world();
    await seedApp(db, {
      id: LEGACY_APP,
      githubAppId: LEGACY_GITHUB_APP_ID,
      secret: false,
      installationId: LEGACY_INSTALLATION,
    });
    stubGithub({ orgRole: "admin", visibleInstallations: [LEGACY_INSTALLATION] });
    gh.answers.set("abc123", { login: "alice", repos: [] });
    const page = await getPath(db, setupPath(LEGACY_APP, LEGACY_INSTALLATION), "alice");
    expect(page.status).toBe(200);
    const html = await page.text();
    // The repo-claim face's repository list is absent; the org-admin form is there.
    expect(html).not.toContain(t("en", "settings.claimRepoListHeading"));
    const form = formOf(page, html);
    expect(form.workspaces).toEqual([WS_A]);

    const started = await confirm(db, "alice", form, WS_A, LEGACY_APP);
    expect(started.status).toBe(302);
    const authorize = new URL(started.headers.get("Location") ?? "");
    expect(authorize.searchParams.get("client_id")).toBe(GLOBAL_CLIENT_ID);
    expect(authorize.searchParams.get("scope")).toBe("read:user read:org");
    const bindCookie = setCookie(started, BIND_COOKIE);
    expect(bindCookie).not.toBe("");
    expect(setCookie(started, STATE_COOKIE)).toBe("");

    const state = authorize.searchParams.get("state") ?? "";
    const bound = await request(
      db,
      `/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: `${await sessionCookie("alice")}; ${BIND_COOKIE}=${bindCookie}` } },
    );
    expect(bound.status).toBe(302);
    expect(bound.headers.get("Location")).toBe(
      `/dashboard/${WS_A}/apps?install=${LEGACY_GITHUB_APP_ID}`,
    );
    expect(boundTo(db, LEGACY_APP, LEGACY_INSTALLATION)).toBe(WS_A);
    expect(claimRows(db, LEGACY_APP)).toEqual([]);
  });

  test("a non-org-admin sees the creator hint and no repo claim is written", async () => {
    const db = await legacyWorld("member");
    const flow = await (async () => {
      const page = await getPath(db, setupPath(LEGACY_APP, LEGACY_INSTALLATION), "alice");
      const html = await page.text();
      const form = formOf(page, html);
      const started = await confirm(db, "alice", form, WS_A, LEGACY_APP);
      const authorize = new URL(started.headers.get("Location") ?? "");
      return { state: authorize.searchParams.get("state") ?? "", bindCookie: setCookie(started, BIND_COOKIE) };
    })();

    const res = await request(
      db,
      `/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(flow.state)}`,
      { headers: { Cookie: `${await sessionCookie("alice")}; ${BIND_COOKIE}=${flow.bindCookie}` } },
    );
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain(t("en", "common.oauth.accountAdminRequired", { account: ACCOUNT }));
    // The secret-less App's notice names WHO unblocks the repo claim — the App's
    // creator, storing the OAuth client secret — not merely that claims are
    // pending (the hint is HTML-escaped, so match its leading clauses).
    expect(html).toContain("Repository claims start once the App");
    expect(html).toContain("creator stores its OAuth client secret");
    expect(boundTo(db, LEGACY_APP, LEGACY_INSTALLATION)).toBeNull();
    expect(claimRows(db)).toEqual([]);
  });
});

describe("AC-7: an installation already bound through the legacy path", () => {
  test("the setup page answers the fully-claimed notice, offers no form and writes nothing", async () => {
    const db = await world();
    stubGithub();
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = ? AND installation_id = ?")
      .run(WS_A, APP, INSTALLATION);
    const before = installationRow(db);

    const page = await getPath(db, setupPath(), "bob");
    expect(page.status).toBe(200);
    expect(page.headers.get("Location")).toBeNull();
    const html = await page.text();
    expect(html).toContain(t("en", "settings.claimFullyClaimedTitle"));
    // bob does not manage Alpha, so the notice claims nothing about who holds it.
    expect(html).toContain(t("en", "settings.claimFullyClaimedOther"));
    for (const leak of ["Alpha workspace", "Alpha%20workspace", WS_A]) {
      expect(html, leak).not.toContain(leak);
    }
    expect(html).not.toContain('name="workspace"');
    expect(setCookie(page, INTENT_COOKIE)).toBe("");
    expect(installationRow(db)).toEqual(before);
    expect(boundTo(db)).toBe(WS_A);
    expect(claimRows(db)).toEqual([]);
  });
});

describe("the claim chain", () => {
  test("two workspaces claim disjoint sets from one installation, each getting state and chain once", async () => {
    const db = await world();
    stubGithub();

    const alpha = await startFlow(db, "alice", { workspaceId: WS_A });
    expect((await finish(db, "alice", alpha, { repos: [repo(11), repo(12), repo(13, false)] })).status).toBe(302);
    const beta = await startFlow(db, "bob", { workspaceId: WS_B });
    expect((await finish(db, "bob", beta, { repos: [repo(11), repo(13)] }, "code-2")).status).toBe(302);

    expect(ownedIds(db, WS_A)).toEqual([11, 12]);
    expect(ownedIds(db, WS_B)).toEqual([13]);
    expect(claimRows(db).map((row) => [row.repo_id, row.workspace_id])).toEqual([
      [11, WS_A],
      [12, WS_A],
      [13, WS_B],
    ]);
    expect(installStates(db, WS_B)).toHaveLength(1);
    expect(chain(db, WS_B)).toEqual([{ position: 1, bot_id: APP }]);
    expect(boundTo(db)).toBeNull();
  });

  test("a conflicting repository is skipped, reported, and the owner's row is byte-identical", async () => {
    const db = await world();
    stubGithub();
    const alpha = await startFlow(db, "alice", { workspaceId: WS_A });
    expect((await finish(db, "alice", alpha, { repos: [repo(11), repo(12)] })).status).toBe(302);
    const ownerRows = ownedBy(db, WS_A);

    const beta = await startFlow(db, "bob", { workspaceId: WS_B });
    const betaDone = await finish(db, "bob", beta, { repos: [repo(11), repo(13)] }, "code-2");
    expect(betaDone.status).toBe(302);
    expect(ownedIds(db, WS_B)).toEqual([13]);
    expect(ownedBy(db, WS_A)).toEqual(ownerRows);

    const page = await (await resultPage(db, resultPath(WS_B), "bob", attemptOf(betaDone))).text();
    expect(page).toContain(t("en", "settings.claimResultSkipped"));
    expect(page).toContain(`${ACCOUNT}/repo-13`);
    expect(page).not.toContain(`${ACCOUNT}/repo-11`);
    expect(page).toContain(`href="/dashboard/${WS_B}/apps?install=${GITHUB_APP_ID}"`);
    expect(page).toContain(">Continue installation</a>");
  });

  test("a workspace whose every candidate is taken lands on 'nothing was claimed'", async () => {
    const db = await world();
    stubGithub();
    const alpha = await startFlow(db, "alice", { workspaceId: WS_A });
    expect((await finish(db, "alice", alpha, { repos: [repo(11)] })).status).toBe(302);

    const beta = await startFlow(db, "bob", { workspaceId: WS_B });
    const betaDone = await finish(db, "bob", beta, { repos: [repo(11)] }, "code-2");
    expect(betaDone.status).toBe(302);
    expect(claimRows(db).map((row) => [row.repo_id, row.workspace_id])).toEqual([[11, WS_A]]);
    // Nothing landed, so the batch's `changes() > 0` guard created no state.
    expect(installStates(db, WS_B)).toEqual([]);
    expect(chain(db, WS_B)).toEqual([]);

    const page = await (await resultPage(db, resultPath(WS_B), "bob", attemptOf(betaDone))).text();
    expect(page).toContain(t("en", "settings.claimResultAttemptNone", { workspace: "Beta workspace" }));
    expect(page).not.toContain(t("en", "settings.claimResultNone", { workspace: "Beta workspace" }));
    expect(page).toContain(t("en", "settings.claimResultSkipped"));
    expect(page).not.toContain(`${ACCOUNT}/repo-11`);
    expect(page).toContain(`href="/dashboard/${WS_B}/apps?install=${GITHUB_APP_ID}"`);
    expect(page).toContain(">Continue installation</a>");
    const setup = await getPath(db, `/dashboard/${WS_B}/api/apps/${GITHUB_APP_ID}/installation-setup`, "bob");
    expect(setup.status).toBe(200);
    const payload = await setup.json() as { app: { installation: unknown } };
    expect(payload.app.installation).toMatchObject({ state: "pending", next_step: "claim", confirmed: false });
    expect(installStates(db, WS_B)).toEqual([]);
    expect(chain(db, WS_B)).toEqual([]);
  });

  test("a same-workspace replay writes nothing new and does not recopy the chain", async () => {
    const db = await world();
    stubGithub();
    const first = await startFlow(db, "alice", { workspaceId: WS_A });
    expect((await finish(db, "alice", first, { repos: [repo(11)] })).status).toBe(302);
    const rows = claimRows(db);

    // Move the copied chain away from the owner's shape: a recopy or replace
    // would erase this row.
    db.raw.prepare("DELETE FROM app_install_bots WHERE github_app_id = ? AND workspace_id = ?").run(APP, WS_A);
    db.raw
      .prepare("INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, 7, ?)")
      .run(APP, WS_A, APP);
    const moved = chain(db, WS_A);

    const replay = await startFlow(db, "alice", { workspaceId: WS_A });
    expect((await finish(db, "alice", replay, { repos: [repo(11)] }, "code-2")).status).toBe(302);
    expect(claimRows(db)).toEqual(rows);
    expect(installStates(db, WS_A)).toHaveLength(1);
    expect(chain(db, WS_A)).toEqual(moved);
  });

  test("a repository GitHub moved to another installation keeps its owner and reports the conflict", async () => {
    // GitHub moved repo 11 from installation 4201 to a second installation of
    // the same App. Alpha's row still names 4201 (the DDL has no FK), so beta's
    // claim on the new installation collides at the App-and-repository
    // identity and must leave alpha's row byte-identical.
    const db = await world();
    stubGithub();
    const moved = INSTALLATION + 1;
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
         VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z')`,
      )
      .run(crypto.randomUUID(), APP, moved, ACCOUNT);

    const alpha = await startFlow(db, "alice", { workspaceId: WS_A });
    expect((await finish(db, "alice", alpha, { repos: [repo(11), repo(12)] })).status).toBe(302);
    const alphaRows = ownedBy(db, WS_A);
    expect(alphaRows.map((row) => row.installation_id)).toEqual([INSTALLATION, INSTALLATION]);

    const beta = await startFlow(db, "bob", { workspaceId: WS_B, installationId: moved });
    const betaDone = await finish(db, "bob", beta, { repos: [repo(11)] }, "code-2");
    expect(betaDone.status).toBe(302);
    // The move writes nothing: alpha keeps both rows and their old installation.
    expect(ownedBy(db, WS_A)).toEqual(alphaRows);
    expect(ownedIds(db, WS_B)).toEqual([]);
    expect(installStates(db, WS_B)).toEqual([]);
    expect(chain(db, WS_B)).toEqual([]);

    // Beta's result on the NEW installation reports THIS attempt's conflict
    // anonymously — the counts the callback's signed cookie carries, never the
    // App-wide rows: no name, no id, and no repository of the winner reaches
    // the page.
    const page = await (await resultPage(db, resultPath(WS_B, APP, moved), "bob", attemptOf(betaDone))).text();
    expect(page).toContain(t("en", "settings.claimResultAttemptNone", { workspace: "Beta workspace" }));
    expect(page).not.toContain(t("en", "settings.claimResultNone", { workspace: "Beta workspace" }));
    expect(page).toContain(t("en", "settings.claimResultSkipped"));
    for (const leak of ["Alpha workspace", encodeURIComponent("Alpha workspace"), WS_A, `${ACCOUNT}/repo-11`]) {
      expect(page, leak).not.toContain(leak);
    }
  });

  test("a disjoint claim on another installation invents no skip for this one", async () => {
    // Alpha's claims live on installation 4201; beta claims DIFFERENT
    // repositories through installation 4202. Beta's result names its own
    // claimed row only: another installation's rows must not fabricate a
    // conflict this attempt never hit (the skip line is the attempt cookie's
    // counts, not an App-wide read).
    const db = await world();
    stubGithub();
    const moved = INSTALLATION + 1;
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
         VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z')`,
      )
      .run(crypto.randomUUID(), APP, moved, ACCOUNT);

    const alpha = await startFlow(db, "alice", { workspaceId: WS_A });
    expect((await finish(db, "alice", alpha, { repos: [repo(11), repo(12)] })).status).toBe(302);
    const beta = await startFlow(db, "bob", { workspaceId: WS_B, installationId: moved });
    const betaDone = await finish(db, "bob", beta, { repos: [repo(13)] }, "code-2");
    expect(betaDone.status).toBe(302);
    expect(ownedIds(db, WS_B)).toEqual([13]);

    const page = await (await resultPage(db, resultPath(WS_B, APP, moved), "bob", attemptOf(betaDone))).text();
    expect(page).toContain(`${ACCOUNT}/repo-13`);
    expect(page).not.toContain(t("en", "settings.claimResultSkipped"));
    expect(page).not.toContain(t("en", "settings.claimResultNone", { workspace: "Beta workspace" }));
    // Alpha's rows never leak either.
    expect(page).not.toContain(`${ACCOUNT}/repo-11`);
    expect(page).not.toContain(`${ACCOUNT}/repo-12`);
  });

  test("a 520-repository installation claims through paginated listing, callback and result", async () => {
    // Six pages of 100: the walk is budget-bounded, so this is an ordinary
    // answer for it — and the claim must land in full, not stop at a preview.
    const db = await world();
    stubGithub();
    const repos = Array.from({ length: 520 }, (_, index) => repo(20_000 + index));
    const flow = await startFlow(db, "alice", { workspaceId: WS_A });
    const resultDone = await finish(db, "alice", flow, { repos, pageSize: 100 });
    expect(resultDone.status).toBe(302);
    expect(resultDone.headers.get("Location")).toBe(resultPath(WS_A));

    expect(ownedIds(db, WS_A)).toHaveLength(520);
    expect(ownedIds(db, WS_A)).toContain(20_000);
    expect(ownedIds(db, WS_A)).toContain(20_519);
    expect(installStates(db, WS_A)).toHaveLength(1);
    expect(chain(db, WS_A)).toEqual([{ position: 1, bot_id: APP }]);
    // Six listing pages really were walked (the last one is the 20-row tail).
    const pages = gh.calls.filter((url) => url.includes("/user/installations/4201/repositories?"));
    expect(pages).toHaveLength(6);
    expect(pages[5]).toContain("page=6");

    const resultHtml = await (await resultPage(db, resultPath(WS_A), "alice", attemptOf(resultDone))).text();
    expect(resultHtml).toContain(`${ACCOUNT}/repo-20000`);
    expect(resultHtml).toContain(`${ACCOUNT}/repo-20519`);
  });
});

/** One request's parking spot: `release` is awaited by the stub, `open` frees it. */
function gate(): { release: Promise<void>; open: () => void; arrived: Promise<void>; arrive: () => void } {
  const opened = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  return { release: opened.promise, open: opened.resolve, arrived: arrived.promise, arrive: arrived.resolve };
}

describe("concurrency: two overlapping callbacks on one repository", () => {
  test("both callbacks pass their checks before either batch writes; one claims, the other skips", async () => {
    const db = await world();
    stubGithub();
    const alpha = await startFlow(db, "alice", { workspaceId: WS_A });
    const beta = await startFlow(db, "bob", { workspaceId: WS_B });

    // Both requests are held at their own repository listing — i.e. AFTER every
    // refusal check and BEFORE the claim batch — so neither can have written
    // when the other is admitted. D1 then runs the two batches serially on its
    // single writer, which the releases below model: alpha commits, then beta's
    // INSERT sees alpha's rows.
    const alphaGate = gate();
    const betaGate = gate();
    const alphaHeld = finish(db, "alice", alpha, {
      repos: [repo(11), repo(12)],
      hold: alphaGate.release,
      onListing: alphaGate.arrive,
    });
    const betaHeld = finish(db, "bob", beta, { repos: [repo(12), repo(13)], hold: betaGate.release, onListing: betaGate.arrive }, "code-2");
    await Promise.all([alphaGate.arrived, betaGate.arrived]);
    expect(claimRows(db)).toEqual([]);

    alphaGate.open();
    expect((await alphaHeld).status).toBe(302);
    // Alpha is released first, so D1 committed its batch before beta's was
    // admitted: the collision already belongs to alpha. Snapshot its rows here,
    // so "the first writer's row survives" is row-for-row, not just an id.
    const alphaRows = ownedBy(db, WS_A);
    expect(alphaRows.map((row) => row.repo_id)).toEqual([11, 12]);
    betaGate.open();
    const betaRes = await betaHeld;
    expect(betaRes.status).toBe(302);
    // The first writer keeps the collision: beta's DO UPDATE is qualified by
    // the claiming workspace, so it never takes alpha's row.
    const rows = claimRows(db);
    expect(rows.map((row) => row.repo_id).sort()).toEqual([11, 12, 13]);
    expect(rows.find((row) => row.repo_id === 11)!.workspace_id).toBe(WS_A);
    expect(rows.find((row) => row.repo_id === 12)!.workspace_id).toBe(WS_A);
    expect(rows.find((row) => row.repo_id === 13)!.workspace_id).toBe(WS_B);
    expect(ownedIds(db, WS_A)).toEqual([11, 12]);
    expect(ownedIds(db, WS_B)).toEqual([13]);
    expect(ownedBy(db, WS_A)).toEqual(alphaRows);
    // Beta's page reports the collision without naming the winner: not its
    // name, not the same name URL-encoded inside a link, not its workspace id.
    const loserPage = await (await resultPage(db, resultPath(WS_B), "bob", attemptOf(betaRes))).text();
    expect(loserPage).toContain(t("en", "settings.claimResultSkipped"));
    expect(loserPage).toContain("Beta workspace");
    for (const leak of ["Alpha workspace", encodeURIComponent("Alpha workspace"), WS_A]) {
      expect(loserPage, leak).not.toContain(leak);
    }
    expect(loserPage).not.toContain("/dashboard/ws-claims-alpha");
    expect(loserPage).not.toContain(`${ACCOUNT}/repo-12`);
  });
});

describe("concurrency: workspace removed or manager demoted before the callback", () => {
  test("a workspace retired during the callback is refused 403 and writes nothing", async () => {
    const db = await world();
    stubGithub();
    const flow = await startFlow(db, "bob", { workspaceId: WS_B });
    const res = await finish(db, "bob", flow, {
      repos: [repo(11)],
      // Between step 9's manager check and the batch: the exact POST → callback race.
      onListing: () => {
        db.raw.prepare("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = ?").run(WS_B);
      },
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(t("en", "common.oauth.bindDenied"));
    expect(claimRows(db)).toEqual([]);
    expect(installStates(db, WS_B)).toEqual([]);
  });

  test("a manager demoted during the callback is refused 403 and writes nothing", async () => {
    const db = await world();
    stubGithub();
    const flow = await startFlow(db, "bob", { workspaceId: WS_B });
    const res = await finish(db, "bob", flow, {
      repos: [repo(11)],
      onListing: () => {
        db.raw
          .prepare(
            `UPDATE workspace_members SET role = 'member'
              WHERE workspace_id = ? AND user_id = (SELECT id FROM users WHERE github_login = 'bob')`,
          )
          .run(WS_B);
      },
    });
    expect(res.status).toBe(403);
    expect(claimRows(db)).toEqual([]);
    expect(installStates(db, WS_B)).toEqual([]);
  });
});

describe("concurrency: the App secret rotated mid-flow", () => {
  test("the state carries no secret; a re-saved secret is the one exchanged", async () => {
    const db = await world();
    stubGithub();
    const flow = await startFlow(db, "alice", { workspaceId: WS_A });
    const decoded = (await verifyValue(flow.stateCookie, SESSION_SECRET)) ?? "";
    expect(decoded).not.toBe("");
    expect(decoded).not.toContain(APP_SECRET);
    expect(JSON.parse(decoded) as Record<string, unknown>).not.toHaveProperty("clientSecret");

    // GitHub rotated the secret and the App was re-saved before the callback.
    db.raw
      .prepare("UPDATE github_apps SET client_secret_enc = ? WHERE id = ?")
      .run(await BOX.encryptSecret(ROTATED_SECRET, `github_apps.client_secret_enc:${APP}`), APP);

    const exchanged: Array<Record<string, unknown>> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input) === "https://github.com/login/oauth/access_token") {
        exchanged.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      }
      return await (original as typeof fetch)(input as never, init);
    }) as unknown as typeof fetch;

    expect((await finish(db, "alice", flow, { repos: [repo(11)] })).status).toBe(302);
    expect(exchanged).toHaveLength(1);
    expect(exchanged[0]!.client_secret).toBe(ROTATED_SECRET);
    expect(exchanged[0]!.client_id).toBe(APP_CLIENT_ID);
    expect(ownedIds(db, WS_A)).toEqual([11]);
  });

  test("a rotation GitHub knows about but mstar does not refuse 502 with zero claims", async () => {
    const db = await world();
    const warn = console.warn;
    const logged: string[] = [];
    console.warn = (line: string) => void logged.push(line);
    try {
      stubGithub({ exchangeError: "incorrect_client_credentials" });
      const flow = await startFlow(db, "bob", { workspaceId: WS_B });
      const res = await finish(db, "bob", flow, { repos: [repo(11)] });
      expect(res.status).toBe(502);
      expect(await res.text()).toContain(t("en", "common.oauth.codeRejected"));
      expect(claimRows(db)).toEqual([]);
      expect(installStates(db, WS_B)).toEqual([]);

      const exchange = logged.find((line) => line.includes("dashboard_oauth"));
      expect(exchange).toBeDefined();
      expect(exchange).toContain("incorrect_client_credentials");
      expect(exchange).not.toContain(APP_SECRET);
      expect(exchange).not.toContain("token-for-");
    } finally {
      console.warn = warn;
    }
  });
});

describe("concurrency: the installation webhook lands around a claim", () => {
  /** The real `/webhook/{workspaceId}/{appId}` delivery, signed as GitHub signs it. */
  async function installationWebhook(db: TestD1, action: string): Promise<Response> {
    const body = JSON.stringify({
      action,
      installation: { id: INSTALLATION, account: { login: ACCOUNT } },
    });
    return request(db, `/webhook/${WS_A}/${APP}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-hub-signature-256": await new Webhooks({ secret: WEBHOOK_SECRET }).sign(body),
        "x-github-event": "installation",
        "x-github-delivery": crypto.randomUUID(),
      },
      body,
    });
  }

  test("the webhook before and after a claim leaves the claim rows untouched", async () => {
    const db = await world();
    stubGithub();
    // Before the browser: the installation row is missing, the webhook records it.
    db.raw
      .prepare("DELETE FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
      .run(APP, INSTALLATION);
    const first = await installationWebhook(db, "created");
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("accepted");
    expect(boundTo(db)).toBeNull();

    const flow = await startFlow(db, "alice", { workspaceId: WS_A });
    expect((await finish(db, "alice", flow, { repos: [repo(11)] })).status).toBe(302);
    const rows = claimRows(db);
    expect(rows.map((row) => row.repo_id)).toEqual([11]);

    // A redelivery (and a second created event) after the claim: idempotent on
    // `(app_id, installation_id)` and never touches a claim — no FK ties them.
    const again = await installationWebhook(db, "created");
    expect(again.status).toBe(200);
    expect(
      db.raw
        .query("SELECT COUNT(*) AS n FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
        .get(APP, INSTALLATION) as { n: number },
    ).toEqual({ n: 1 });
    expect(claimRows(db)).toEqual(rows);
    expect(boundTo(db)).toBeNull();
  });

  test("a claim landed before the webhook survives the row's arrival", async () => {
    const db = await world();
    stubGithub();
    db.raw
      .prepare("DELETE FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
      .run(APP, INSTALLATION);
    const flow = await startFlow(db, "alice", { workspaceId: WS_A });
    expect((await finish(db, "alice", flow, { repos: [repo(11)] })).status).toBe(302);
    const rows = claimRows(db);

    expect((await installationWebhook(db, "created")).status).toBe(200);
    expect(claimRows(db)).toEqual(rows);
    expect(installationRow(db)?.installation_id).toBe(INSTALLATION);
  });
});

describe("concurrency: a legacy bind lands between the POST and the callback", () => {
  test("step 10 re-reads the binding, answers 409, and leaves the binding row unchanged", async () => {
    const db = await world();
    stubGithub();
    const flow = await startFlow(db, "bob", { workspaceId: WS_B });
    // The bind lands after the POST and before the callback's step 10.
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = ? AND installation_id = ?")
      .run(WS_A, APP, INSTALLATION);
    const bound = installationRow(db);

    const res = await finish(db, "bob", flow, { repos: [repo(11)] });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(t("en", "common.oauth.bindConflict"));
    expect(claimRows(db)).toEqual([]);
    expect(installationRow(db)).toEqual(bound);
    expect(boundTo(db)).toBe(WS_A);
  });

  test("a shared App turning owned mid-flow writes nothing in all three tables", async () => {
    // Step 4 read the App as shared; the owner unshares before the batch. The
    // canonical claimability predicate rides the write, so the batch refuses.
    const db = await world();
    stubGithub();
    // A live claim exists first, so "unchanged" is asserted over real rows: an
    // unguarded batch would add beta's unclaimed candidate beside them.
    const seed = await startFlow(db, "alice", { workspaceId: WS_A });
    expect((await finish(db, "alice", seed, { repos: [repo(11)] })).status).toBe(302);
    const flow = await startFlow(db, "bob", { workspaceId: WS_B });
    const before = claimSurfaces(db, WS_B);
    const res = await finish(db, "bob", flow, {
      repos: [repo(11), repo(12)],
      onListing: () => {
        db.raw.prepare("UPDATE github_apps SET scope = 'owned' WHERE id = ?").run(APP);
        db.raw.prepare("UPDATE review_bots SET scope = 'owned', shared_at = NULL WHERE id = ?").run(APP);
      },
    });
    expect(res.status).toBe(403);
    expect(claimSurfaces(db, WS_B)).toBe(before);
    expect(ownedIds(db, WS_A)).toEqual([11]);
    expect(ownedIds(db, WS_B)).toEqual([]);
    expect(installStates(db, WS_B)).toEqual([]);
    expect(chain(db, WS_B)).toEqual([]);
    expect(boundTo(db)).toBeNull();
  });

  test("a removal tombstone written after step 10 refuses the claim", async () => {
    const db = await world();
    stubGithub();
    const seed = await startFlow(db, "alice", { workspaceId: WS_A });
    expect((await finish(db, "alice", seed, { repos: [repo(11)] })).status).toBe(302);
    const flow = await startFlow(db, "bob", { workspaceId: WS_B });
    const before = claimSurfaces(db, WS_B);
    const res = await finish(db, "bob", flow, {
      repos: [repo(12)],
      onListing: () => {
        db.raw
          .prepare("UPDATE github_app_installations SET removed_at = datetime('now') WHERE app_id = ? AND installation_id = ?")
          .run(APP, INSTALLATION);
      },
    });
    expect(res.status).toBe(403);
    expect(claimSurfaces(db, WS_B)).toBe(before);
    expect(ownedIds(db, WS_B)).toEqual([]);
    expect(installStates(db, WS_B)).toEqual([]);
    expect(chain(db, WS_B)).toEqual([]);
  });

  test("a repo claim landing before the legacy step-up answers 409 bindConflict, not 403", async () => {
    // The org-admin bind's step-up started on a secret-less App; the same
    // installation's repositories were claimed meanwhile. The bind is refused by
    // the mutual exclusion — a CONFLICT, so the reader is not told they lack a
    // permission they hold.
    const db = await world();
    await seedApp(db, {
      id: LEGACY_APP,
      githubAppId: LEGACY_GITHUB_APP_ID,
      secret: false,
      installationId: LEGACY_INSTALLATION,
    });
    stubGithub({ orgRole: "admin", visibleInstallations: [LEGACY_INSTALLATION] });
    gh.answers.set("abc123", { login: "alice", repos: [] });
    const page = await getPath(db, setupPath(LEGACY_APP, LEGACY_INSTALLATION), "alice");
    const form = formOf(page, await page.text());
    const started = await confirm(db, "alice", form, WS_A, LEGACY_APP);
    const authorize = new URL(started.headers.get("Location") ?? "");
    const state = authorize.searchParams.get("state") ?? "";
    const bindCookie = setCookie(started, BIND_COOKIE);

    db.raw
      .prepare(
        `INSERT INTO installation_repo_claims
           (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
         VALUES (?, ?, 11, ?, ?, 'repo-11', ?, datetime('now'))`,
      )
      .run(LEGACY_APP, LEGACY_INSTALLATION, WS_B, ACCOUNT, seedWorkspaceMember(db, WS_B, "bob", "owner"));

    const res = await request(
      db,
      `/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: `${await sessionCookie("alice")}; ${BIND_COOKIE}=${bindCookie}` } },
    );
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(t("en", "common.oauth.bindConflict"));
    expect(boundTo(db, LEGACY_APP, LEGACY_INSTALLATION)).toBeNull();
  });

  test("a legacy bind slipping past step 10 answers 409 bindConflict, never 403", async () => {
    const db = await world();
    stubGithub();
    const flow = await startFlow(db, "bob", { workspaceId: WS_B });
    const res = await finish(db, "bob", flow, {
      repos: [repo(11)],
      // Step 10 has already read "unbound"; the bind lands right before the
      // batch. The batch's D9 guard names the cause, so the caller reads a
      // CONFLICT with the binding that just landed — not a permission denial
      // for a role they hold.
      onListing: () => {
        db.raw
          .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = ? AND installation_id = ?")
          .run(WS_B, APP, INSTALLATION);
      },
    });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(t("en", "common.oauth.bindConflict"));
    // The refusal wrote nothing and left the binding alone.
    expect(claimRows(db)).toEqual([]);
    expect(installStates(db, WS_B)).toEqual([]);
    expect(boundTo(db)).toBe(WS_B);
  });

  test("the shared App's owner workspace retiring mid-flow writes nothing in all three tables", async () => {
    // The callback's step 4 read the App as claimable while its owner was
    // live; the owner retires before the batch. The literal `scope = 'shared'`
    // reading would still admit the write — the canonical claimability rule
    // (a LIVE owner association) is what refuses it.
    const db = await world();
    stubGithub();
    const seed = await startFlow(db, "alice", { workspaceId: WS_A });
    expect((await finish(db, "alice", seed, { repos: [repo(11)] })).status).toBe(302);
    const flow = await startFlow(db, "bob", { workspaceId: WS_B });
    const before = claimSurfaces(db, WS_B);
    const res = await finish(db, "bob", flow, {
      repos: [repo(12)],
      onListing: () => {
        db.raw.prepare("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = ?").run(WS_A);
      },
    });
    expect(res.status).toBe(403);
    expect(claimSurfaces(db, WS_B)).toBe(before);
    expect(ownedIds(db, WS_A)).toEqual([11]);
    expect(ownedIds(db, WS_B)).toEqual([]);
    expect(installStates(db, WS_B)).toEqual([]);
    expect(chain(db, WS_B)).toEqual([]);
    expect(boundTo(db)).toBeNull();
  });
});
