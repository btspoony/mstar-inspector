/**
 * End-to-end repo claims (v130 Task 4): ONE GitHub installation, two signed-in
 * workspace managers, and the whole `POST /setup/{app}` → GitHub → `GET
 * /dashboard/oauth/app-callback` → result-page chain driven through the worker.
 *
 * The plan's Concurrency table is the second half, one named test per row:
 * two callbacks colliding on a repository, a workspace retired or a manager
 * demoted between the POST and the callback, an App secret rotated mid-flow,
 * the installation row arriving after the browser, and a legacy bind landing
 * between the POST and the callback.
 *
 * GitHub is stubbed at the `fetch` boundary (no live call). Every refusal
 * asserts ZERO `installation_repo_claims` rows, and every successful claim
 * asserts `bound_workspace_id` was never written — the repo-claim path is a
 * different claim surface from the legacy installation-wide bind.
 */
import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue, verifyValue } from "../../src/dashboard/session";
import { mintAppUserState } from "../../src/dashboard/index";
import { createMigratedTestD1, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";
import { t } from "../../src/i18n";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "repo", "claims", "session", "secret", "32b"].join("-");
const TEST_KEY = Buffer.alloc(32, 17).toString("base64");
const STATE_COOKIE = "__Host-mstar-app-user-state";
const BIND_COOKIE = "__Host-mstar-bind-state";
const INTENT_COOKIE = "__Host-mstar-setup-intent";
const APP = "app-claims";
const GITHUB_APP_ID = 8801;
/** An App with NO stored secret: the legacy org-admin bind face. */
const LEGACY_APP = "app-claims-legacy";
const LEGACY_GITHUB_APP_ID = 8802;
const INSTALLATION = 4201;
const LEGACY_INSTALLATION = 4202;
const WS_A = "ws-claims-alpha";
const WS_B = "ws-claims-beta";
const APP_CLIENT_ID = "claims-app-client-id";
const APP_SECRET = "claims-app-secret";
const ROTATED_SECRET = "claims-app-secret-rotated";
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
 * One App owned by `${WS_A}` and shared: `alice` (alpha's owner) and `bob`
 * (beta's owner) are both candidates for it, which is what lets ONE
 * installation serve two workspaces. The owner's install state and chain are
 * exactly the rows `createApp` writes, so the claim batch's copy has a source.
 */
async function seedApp(
  db: TestD1,
  options: { id: string; githubAppId: number; secret: boolean; installationId: number },
): Promise<void> {
  const pem = await BOX.encryptSecret(
    await testAppPem(),
    `github_apps.private_key_enc:${options.id}`,
  );
  const clientSecretEnc = options.secret
    ? await BOX.encryptSecret(APP_SECRET, `github_apps.client_secret_enc:${options.id}`)
    : null;
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc, client_id,
          client_secret_enc, created_by, status, scope, shared_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'enc', ?, ?, 'x', 'active', 'shared',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(
      options.id,
      options.id,
      options.githubAppId,
      options.id,
      pem,
      options.secret ? APP_CLIENT_ID : null,
      clientSecretEnc,
    );
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(options.id, WS_A);
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, scope, shared_at, multiplier, created_at, updated_at)
       VALUES (?, ?, ?, 'shared', '2026-01-01T00:00:00.000Z', 1,
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(options.id, WS_A, options.id);
  db.raw
    .prepare(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
       VALUES (?, ?, '2026-01-01T00:00:00.000Z')`,
    )
    .run(options.id, WS_A);
  db.raw
    .prepare("INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, 1, ?)")
    .run(options.id, WS_A, options.id);
  db.raw
    .prepare(
      `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
       VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z')`,
    )
    .run(crypto.randomUUID(), options.id, options.installationId, ACCOUNT);
}

/** The claim world: the secret-bearing App, its installation, alpha and beta. */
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

async function get(db: TestD1, path: string, login: string, extraCookie = ""): Promise<Response> {
  const cookie = [await sessionCookie(login), extraCookie].filter((value) => value !== "").join("; ");
  return worker.fetch(
    new Request(`https://worker.local${path}`, { headers: { Cookie: cookie }, redirect: "manual" }),
    makeEnv(db),
  );
}

const resultPath = (workspaceId: string, appId = APP, installationId = INSTALLATION): string =>
  `/setup/${appId}/result?installation_id=${installationId}&workspace=${encodeURIComponent(workspaceId)}`;

type Minted = { state: string; cookie: string };

/** Mint the App user state exactly as `POST /setup/{app}` does. */
async function mint(
  login: string,
  workspaceId: string,
  options: { appId?: string; githubAppId?: number; installationId?: number; clientId?: string | null } = {},
): Promise<Minted> {
  const headers: string[] = [];
  const c = {
    req: { url: "https://worker.local/dashboard/oauth/app-callback" },
    header: (_name: string, value: string) => void headers.push(value),
  };
  const appId = options.appId ?? APP;
  const minted = await mintAppUserState(c as never, secrets, {
    login,
    workspaceId,
    app: {
      id: appId,
      github_app_id: options.githubAppId ?? GITHUB_APP_ID,
      client_id: options.clientId === undefined ? APP_CLIENT_ID : options.clientId,
    },
    installationId: options.installationId ?? INSTALLATION,
    returnTo: resultPath(workspaceId, appId, options.installationId ?? INSTALLATION),
  });
  if (minted === null) throw new Error("mint refused: no App client id");
  const state = new URL(minted.authorizeUrl).searchParams.get("state") ?? "";
  const pair = headers[0]?.split(";")[0] ?? "";
  return { state, cookie: pair.slice(pair.indexOf("=") + 1) };
}

/** Run the callback as the signed-in user, carrying the state cookie. */
async function callback(db: TestD1, login: string, minted: Minted, code = "code-1"): Promise<Response> {
  // The user token belongs to whoever signed in: GitHub's profile answer is
  // that login, which is what step 8 compares the session against.
  gh.user = login;
  return worker.fetch(
    new Request(
      `https://worker.local/dashboard/oauth/app-callback?code=${code}&state=${encodeURIComponent(minted.state)}`,
      {
        headers: { Cookie: `${await sessionCookie(login)}; ${STATE_COOKIE}=${minted.cookie}` },
        redirect: "manual",
      },
    ),
    makeEnv(db),
  );
}

type RepoRow = { id: number; name: string; owner: string; admin?: unknown };

const repo = (id: number, admin: unknown = true): RepoRow => ({ id, name: `repo-${id}`, owner: ACCOUNT, admin });

type GhState = {
  repos: RepoRow[] | null;
  exchange: "ok" | "reject";
  exchangeError: string;
  user: string;
  account: string;
  onRepos?: () => void;
  onExchange?: (body: Record<string, unknown>) => void;
};

let gh: GhState;

/**
 * GitHub answering the whole flow: the code exchange, the profile read, the
 * USER installation listing (where `permissions.admin` lives), the App-JWT
 * installation read, the installation token, and the org membership the legacy
 * bind proves with. Anything else throws, so an unexpected call is a failure
 * rather than a silent pass.
 */
function stubGithub(init: Partial<GhState> = {}): GhState {
  gh = {
    repos: [],
    exchange: "ok",
    exchangeError: "incorrect_client_credentials",
    user: "alice",
    account: ACCOUNT,
    ...init,
  };
  globalThis.fetch = (async (input: unknown, requestInit?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url === "https://github.com/login/oauth/access_token") {
      const body = JSON.parse(String(requestInit?.body ?? "{}")) as Record<string, unknown>;
      gh.onExchange?.(body);
      if (gh.exchange === "reject") return json({ error: gh.exchangeError, error_description: "nope" });
      return json({ access_token: "user-token" });
    }
    if (url === "https://api.github.com/user") return json({ login: gh.user, name: null, id: 1 });
    if (/^https:\/\/api\.github\.com\/user\/installations\/\d+\/repositories\?/.test(url)) {
      gh.onRepos?.();
      if (gh.repos === null) return json({ message: "boom" }, 500);
      return json({
        repositories: gh.repos.map((row) => ({
          id: row.id,
          name: row.name,
          owner: { login: row.owner },
          ...(row.admin === "absent" ? {} : { permissions: { admin: row.admin ?? false } }),
        })),
      });
    }
    if (/^https:\/\/api\.github\.com\/app\/installations\/\d+$/.test(url)) {
      return json({ id: INSTALLATION, account: { login: gh.account, type: "Organization" } });
    }
    if (/^https:\/\/api\.github\.com\/app\/installations\/\d+\/access_tokens$/.test(url)) {
      return json({ token: "installation-token" }, 201);
    }
    if (/^https:\/\/api\.github\.com\/user\/memberships\/orgs\//.test(url)) {
      return json({ state: "active", role: "admin" });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
  return gh;
}

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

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

const installStates = (db: TestD1, workspaceId: string, appId = APP): unknown[] =>
  db.raw
    .query("SELECT github_app_id, workspace_id FROM app_installations WHERE github_app_id = ? AND workspace_id = ?")
    .all(appId, workspaceId);

const chain = (db: TestD1, workspaceId: string, appId = APP): Array<{ position: number; bot_id: string }> =>
  db.raw
    .query("SELECT position, bot_id FROM app_install_bots WHERE github_app_id = ? AND workspace_id = ? ORDER BY position")
    .all(appId, workspaceId) as Array<{ position: number; bot_id: string }>;

const boundTo = (db: TestD1, appId = APP, installationId = INSTALLATION): string | null =>
  (
    db.raw
      .query("SELECT bound_workspace_id FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
      .get(appId, installationId) as { bound_workspace_id: string | null } | null
  )?.bound_workspace_id ?? null;

describe("one installation, two workspaces", () => {
  test("two workspaces claim disjoint sets; each gets install state and the chain once", async () => {
    const db = await world();
    stubGithub({ repos: [repo(11), repo(12), repo(13, false)] });
    const alpha = await mint("alice", WS_A);
    const first = await callback(db, "alice", alpha);
    expect(first.status).toBe(302);
    expect(first.headers.get("Location")).toBe(resultPath(WS_A));

    // Alpha claims exactly the two repositories alice administers.
    expect(ownedBy(db, WS_A).map((row) => row.repo_id)).toEqual([11, 12]);
    expect(installStates(db, WS_A)).toHaveLength(1);
    expect(chain(db, WS_A, APP)).toEqual([{ position: 1, bot_id: APP }]);

    // Beta's manager sees the SAME installation listing (11 shared here, 13 its own).
    gh.repos = [repo(11), repo(13)];
    const beta = await mint("bob", WS_B);
    const second = await callback(db, "bob", beta);
    expect(second.status).toBe(302);
    expect(second.headers.get("Location")).toBe(resultPath(WS_B));

    expect(ownedBy(db, WS_B).map((row) => row.repo_id)).toEqual([13]);
    expect(installStates(db, WS_B)).toHaveLength(1);
    expect(chain(db, WS_B, APP)).toEqual([{ position: 1, bot_id: APP }]);
    // One repository, one owner.
    expect(claimRows(db).map((row) => [row.repo_id, row.workspace_id])).toEqual([
      [11, WS_A],
      [12, WS_A],
      [13, WS_B],
    ]);

    // Both result pages read the installation's claims back for their OWNER.
    const alphaPage = await (await get(db, resultPath(WS_A), "alice")).text();
    expect(alphaPage).toContain(`${ACCOUNT}/repo-11`);
    expect(alphaPage).toContain(`${ACCOUNT}/repo-12`);
    expect(alphaPage).toContain(t("en", "settings.claimResultSkipped"));
    const betaPage = await (await get(db, resultPath(WS_B), "bob")).text();
    expect(betaPage).toContain(`${ACCOUNT}/repo-13`);
    expect(betaPage).not.toContain(`${ACCOUNT}/repo-11`);
  });

  test("a conflicting repository is skipped, reported, and the owner's row is byte-identical", async () => {
    const db = await world();
    stubGithub({ repos: [repo(11), repo(12)] });
    expect((await callback(db, "alice", await mint("alice", WS_A))).status).toBe(302);
    const ownerRows = ownedBy(db, WS_A);
    expect(ownerRows).toHaveLength(2);

    // Beta administers 11 AND 13; 11 already belongs to alpha.
    gh.repos = [repo(11), repo(13)];
    const res = await callback(db, "bob", await mint("bob", WS_B), "code-2");
    expect(res.status).toBe(302);

    expect(ownedBy(db, WS_B).map((row) => row.repo_id)).toEqual([13]);
    // The owner's rows are byte-for-byte what they were: actor, instant, names.
    expect(ownedBy(db, WS_A)).toEqual(ownerRows);

    // The result page reports the skip without naming the other owner's repo.
    const page = await (await get(db, resultPath(WS_B), "bob")).text();
    expect(page).toContain(t("en", "settings.claimResultSkipped"));
    expect(page).toContain(`${ACCOUNT}/repo-13`);
    expect(page).not.toContain(`${ACCOUNT}/repo-11`);
  });

  test("a workspace whose every candidate is taken lands on 'nothing was claimed'", async () => {
    const db = await world();
    stubGithub({ repos: [repo(11)] });
    expect((await callback(db, "alice", await mint("alice", WS_A))).status).toBe(302);

    gh.repos = [repo(11)];
    expect((await callback(db, "bob", await mint("bob", WS_B), "code-2")).status).toBe(302);
    expect(claimRows(db).map((row) => row.workspace_id)).toEqual([WS_A]);
    // Nothing landed and no install state was created for beta — the batch's
    // `changes() > 0` guard keys the state off the insert.
    expect(installStates(db, WS_B)).toEqual([]);
    expect(chain(db, WS_B, APP)).toEqual([]);

    const page = await (await get(db, resultPath(WS_B), "bob")).text();
    expect(page).toContain(t("en", "settings.claimResultNone", { workspace: "Beta workspace" }));
    expect(page).toContain(t("en", "settings.claimResultSkipped"));
    expect(page).not.toContain(`${ACCOUNT}/repo-11`);
  });

  test("a same-workspace replay is idempotent: same rows, one state, one chain", async () => {
    const db = await world();
    stubGithub({ repos: [repo(11)] });
    expect((await callback(db, "alice", await mint("alice", WS_A))).status).toBe(302);
    const rows = claimRows(db);

    expect((await callback(db, "alice", await mint("alice", WS_A), "code-2")).status).toBe(302);
    expect(claimRows(db)).toEqual(rows);
    expect(installStates(db, WS_A)).toHaveLength(1);
    expect(chain(db, WS_A, APP)).toEqual([{ position: 1, bot_id: APP }]);
  });

  test("no claim path writes bound_workspace_id", async () => {
    const db = await world();
    stubGithub({ repos: [repo(11)] });
    expect((await callback(db, "alice", await mint("alice", WS_A))).status).toBe(302);
    gh.repos = [repo(12)];
    expect((await callback(db, "bob", await mint("bob", WS_B), "code-2")).status).toBe(302);

    expect(claimRows(db)).toHaveLength(2);
    expect(boundTo(db)).toBeNull();
  });
});

describe("the legacy org-admin bind still works", () => {
  test("an App without a stored secret binds the installation and writes no repo claim", async () => {
    const db = await world();
    await seedApp(db, {
      id: LEGACY_APP,
      githubAppId: LEGACY_GITHUB_APP_ID,
      secret: false,
      installationId: LEGACY_INSTALLATION,
    });
    stubGithub();

    const page = await get(db, `/setup/${LEGACY_APP}?installation_id=${LEGACY_INSTALLATION}`, "alice");
    expect(page.status).toBe(200);
    const html = await page.text();
    const intent = /name="intent" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const intentSetCookie = page.headers.getSetCookie().find((value) => value.startsWith(`${INTENT_COOKIE}=`)) ?? "";
    expect(intent).not.toBe("");

    const started = await worker.fetch(
      new Request(`https://worker.local/setup/${LEGACY_APP}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `${await sessionCookie("alice")}; ${INTENT_COOKIE}=${(intentSetCookie.split(";")[0] ?? "").slice(INTENT_COOKIE.length + 1)}`,
        },
        body: new URLSearchParams({
          installation_id: String(LEGACY_INSTALLATION),
          workspace: WS_A,
          intent,
        }).toString(),
      }),
      makeEnv(db),
    );
    expect(started.status).toBe(302);
    const authorize = new URL(started.headers.get("Location") ?? "");
    expect(authorize.origin).toBe("https://github.com");
    const state = authorize.searchParams.get("state") ?? "";
    expect(state).not.toBe("");

    const bound = await worker.fetch(
      new Request(`https://worker.local/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: `${await sessionCookie("alice")}; ${BIND_COOKIE}=${state}` },
        redirect: "manual",
      }),
      makeEnv(db),
    );
    expect(bound.status).toBe(302);
    expect(bound.headers.get("Location")).toBe(
      `/dashboard/${WS_A}/apps/${LEGACY_GITHUB_APP_ID}?from=installed`,
    );
    expect(boundTo(db, LEGACY_APP, LEGACY_INSTALLATION)).toBe(WS_A);
    expect(claimRows(db, LEGACY_APP)).toEqual([]);
  });
});

describe("concurrency: two callbacks, one repository", () => {
  test("D1's serial batches make the second claim skip what the first owns", async () => {
    // The two callbacks are driven back to back: the first batch is committed
    // before the second's INSERT runs, so `ON CONFLICT DO NOTHING` + the
    // read-back decide the split. The second callback's result lists the rest
    // as skipped, and no row moves.
    const db = await world();
    stubGithub({ repos: [repo(11)] });
    expect((await callback(db, "alice", await mint("alice", WS_A))).status).toBe(302);
    const alphaRow = ownedBy(db, WS_A);

    gh.repos = [repo(11)];
    expect((await callback(db, "bob", await mint("bob", WS_B), "code-2")).status).toBe(302);
    expect(ownedBy(db, WS_A)).toEqual(alphaRow);
    expect(ownedBy(db, WS_B)).toEqual([]);
    const page = await (await get(db, resultPath(WS_B), "bob")).text();
    expect(page).toContain(t("en", "settings.claimResultSkipped"));
  });
});

describe("concurrency: workspace removed or manager demoted before the callback", () => {
  test("a workspace retired after the POST is refused 403 and writes nothing", async () => {
    const db = await world();
    // The listing runs after step 9's manager check and before the batch, so
    // retiring the workspace here models the POST → callback race exactly.
    stubGithub({
      repos: [repo(11)],
      onRepos: () => {
        db.raw.prepare("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = ?").run(WS_B);
      },
    });
    const res = await callback(db, "bob", await mint("bob", WS_B));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(t("en", "common.oauth.bindDenied"));
    expect(claimRows(db)).toEqual([]);
    expect(installStates(db, WS_B)).toEqual([]);
  });

  test("a manager demoted after the POST is refused 403 and writes nothing", async () => {
    const db = await world();
    stubGithub({
      repos: [repo(11)],
      onRepos: () => {
        db.raw
          .prepare(
            `UPDATE workspace_members SET role = 'member'
              WHERE workspace_id = ? AND user_id = (SELECT id FROM users WHERE github_login = 'bob')`,
          )
          .run(WS_B);
      },
    });
    const res = await callback(db, "bob", await mint("bob", WS_B));
    expect(res.status).toBe(403);
    expect(claimRows(db)).toEqual([]);
    expect(installStates(db, WS_B)).toEqual([]);
  });
});

describe("concurrency: the App secret rotated mid-flow", () => {
  test("the state carries no secret; a re-saved secret is the one exchanged", async () => {
    const db = await world();
    // The signed state proves it names no credential.
    const minted = await mint("alice", WS_A);
    const decoded = (await verifyValue(minted.state, SESSION_SECRET)) ?? "";
    expect(decoded).not.toBe("");
    expect(decoded).not.toContain(APP_SECRET);
    expect(JSON.parse(decoded) as Record<string, unknown>).not.toHaveProperty("clientSecret");

    // GitHub rotated the secret and the App was re-saved in mstar before the
    // callback ran: the callback decrypts and exchanges the CURRENT value.
    db.raw
      .prepare("UPDATE github_apps SET client_secret_enc = ? WHERE id = ?")
      .run(await BOX.encryptSecret(ROTATED_SECRET, `github_apps.client_secret_enc:${APP}`), APP);

    const exchanged: Array<Record<string, unknown>> = [];
    stubGithub({ repos: [repo(11)], onExchange: (body) => exchanged.push(body) });
    expect((await callback(db, "alice", minted)).status).toBe(302);
    expect(exchanged).toHaveLength(1);
    expect(exchanged[0]!.client_secret).toBe(ROTATED_SECRET);
    expect(exchanged[0]!.client_id).toBe(APP_CLIENT_ID);
    expect(ownedBy(db, WS_A).map((row) => row.repo_id)).toEqual([11]);
  });

  test("a rotation GitHub knows about but mstar does not refuse 502 with zero claims", async () => {
    const db = await world();
    const warn = console.warn;
    const logged: string[] = [];
    console.warn = (line: string) => void logged.push(line);
    try {
      stubGithub({ repos: [repo(11)], exchange: "reject" });
      const res = await callback(db, "alice", await mint("alice", WS_A));
      expect(res.status).toBe(502);
      expect(await res.text()).toContain(t("en", "common.oauth.codeRejected"));
      expect(claimRows(db)).toEqual([]);
      expect(installStates(db, WS_A)).toHaveLength(1); // the owner's seeded state, not a claim's

      const exchange = logged.find((line) => line.includes("dashboard_oauth"));
      expect(exchange).toBeDefined();
      expect(exchange).toContain("incorrect_client_credentials");
      expect(exchange).not.toContain(APP_SECRET);
      expect(exchange).not.toContain("user-token");
    } finally {
      console.warn = warn;
    }
  });
});

describe("concurrency: the installation row arrives after the browser", () => {
  test("a claim lands without the row, and the webhook's later upsert leaves it alone", async () => {
    const db = await world();
    db.raw
      .prepare("DELETE FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
      .run(APP, INSTALLATION);
    stubGithub({ repos: [repo(11)] });

    const res = await callback(db, "alice", await mint("alice", WS_A));
    expect(res.status).toBe(302);
    expect(ownedBy(db, WS_A).map((row) => row.repo_id)).toEqual([11]);
    expect(
      db.raw.prepare("SELECT 1 AS present FROM github_app_installations WHERE app_id = ? AND installation_id = ?").get(APP, INSTALLATION),
    ).toBeNull();

    // GitHub's `installation` webhook lands afterwards; its upsert is idempotent
    // and touches no claim (no foreign key ties a claim to that row).
    const store = createReviewBotsStore(db);
    await store.upsertInstallation({ appId: APP, installationId: INSTALLATION, accountLogin: ACCOUNT, authoritative: true });
    await store.upsertInstallation({ appId: APP, installationId: INSTALLATION, accountLogin: ACCOUNT, authoritative: true });
    expect(
      db.raw
        .query("SELECT COUNT(*) AS n FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
        .get(APP, INSTALLATION) as { n: number },
    ).toEqual({ n: 1 });
    expect(ownedBy(db, WS_A).map((row) => row.repo_id)).toEqual([11]);
  });
});

describe("concurrency: a legacy bind lands between the POST and the callback", () => {
  test("step 10 re-reads the binding and answers 409 with the owner's row unchanged", async () => {
    const db = await world();
    stubGithub({ repos: [repo(11)] });
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = ? AND installation_id = ?")
      .run(WS_A, APP, INSTALLATION);

    const res = await callback(db, "bob", await mint("bob", WS_B));
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(t("en", "common.oauth.bindConflict"));
    expect(claimRows(db)).toEqual([]);
    expect(boundTo(db)).toBe(WS_A);
  });

  test("the insert's live-binding guard writes nothing when the bind slips past step 10", async () => {
    const db = await world();
    // Step 10 has already read "unbound"; the bind lands right after it, before
    // the batch — the SQL guard is the second line of defence.
    stubGithub({
      repos: [repo(11)],
      onRepos: () => {
        db.raw
          .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = ? AND installation_id = ?")
          .run(WS_B, APP, INSTALLATION);
      },
    });
    const res = await callback(db, "bob", await mint("bob", WS_B));
    expect(res.status).toBe(403);
    expect(claimRows(db)).toEqual([]);
    expect(installStates(db, WS_B)).toEqual([]);
    expect(boundTo(db)).toBe(WS_B);
  });
});
