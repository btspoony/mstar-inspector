/**
 * The GitHub setup URL is App-level: one GitHub App has ONE setup URL, and
 * every consumer that installs a shared App is sent to it. The route therefore
 * cannot name a workspace in its path — it resolves the claiming workspace from
 * the signed-in manager, offering a chooser when several qualify. GitHub
 * supplies an untrusted `installation_id`; the route decides and hands the
 * claim to the existing bind step-up, so nothing is written here and
 * `completeInstallationBind` stays the only writer.
 */
import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import {
  OAUTH_STATE_COOKIE,
  SESSION_COOKIE,
  createSessionValue,
  readSessionValue,
  signValue,
  verifyStateValue,
  verifyValue,
} from "../../src/dashboard/session";
import { MAINTENANCE_MODE_SQL, setMaintenanceMode } from "../../src/dashboard/runtime-config-store";
import { t } from "../../src/i18n";
import {
  createMigratedTestD1,
  seedWorkspaceMember,
  staleMaintenanceStatement,
  withSessionSpy,
  type TestD1,
} from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import { adminRepoProbe } from "../../src/dashboard/index";
import { probeRepoAdmin } from "../../src/dashboard/github-app-metadata";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "setup", "route", "session", "secret", "32"].join("-");
const OWNER = "ws-setup-owner";
const SECOND = "ws-setup-second";
const FOREIGN = "ws-setup-foreign";
const APP = "app-setup";
const GITHUB_APP_ID = 9601;
const INSTALLATION = 6101;
const BIND_COOKIE = "__Host-mstar-bind-state";
const APP_STATE_COOKIE = "__Host-mstar-app-user-state";
/** The APP's stored OAuth client id — what the repo-claim start authorizes with. */
const APP_CLIENT_ID = "app-setup-client-id";
const TEST_KEY = Buffer.alloc(32, 13).toString("base64");

/**
 * The task-page shell's contract, asserted per state: the response carries the
 * design-system sheet (the token block both themes paint from), the brand and
 * the heading land inside one card, and the primary action is present.
 */
function expectTaskShell(html: string, heading: string): void {
  expect(html).toContain("<style>");
  expect(html).toContain('--card-bg:');
  expect(html).toContain('class="masthead"');
  expect(html).toContain(`>${t("en", "nav.brand")}</span>`);
  expect(html).toContain(`<h1>${heading}</h1>`);
  expect(html).toContain('class="task-card');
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

function seedWorkspace(db: TestD1, id: string, name = id): void {
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', ?)")
    .run(id, id, name, "2026-01-01T00:00:00.000Z");
}

async function seedApp(
  db: TestD1,
  workspaceId: string,
  options: {
    scope?: "owned" | "shared";
    deleted?: boolean;
    /** A stored OAuth credential: the repo-claim face's precondition. */
    clientSecret?: boolean;
    /** `null` with a secret means an incomplete credential (409 on the POST). */
    clientId?: string | null;
  } = {},
): Promise<void> {
  const scope = options.scope ?? "owned";
  const pem = await createSecretbox(TEST_KEY).encryptSecret(
    await testAppPem(),
    `github_apps.private_key_enc:${APP}`,
  );
  const clientSecretEnc =
    options.clientSecret === true
      ? await createSecretbox(TEST_KEY).encryptSecret(
          "app-client-secret",
          `github_apps.client_secret_enc:${APP}`,
        )
      : null;
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          client_id, client_secret_enc, created_by, status, scope, shared_at, deleted_at,
          created_at, updated_at)
       VALUES (?, 'setup-app', ?, 'setup-app', ?, 'enc', ?, ?, 'x', 'active', ?, ?, ?, ?, ?)`,
    )
    .run(
      APP,
      GITHUB_APP_ID,
      pem,
      clientSecretEnc === null ? null : (options.clientId === undefined ? APP_CLIENT_ID : options.clientId),
      clientSecretEnc,
      scope,
      scope === "shared" ? "2026-01-01T00:00:00.000Z" : null,
      options.deleted === true ? "2026-01-02T00:00:00.000Z" : null,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(APP, workspaceId);
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, multiplier, scope, shared_at, deleted_at,
                               created_at, updated_at)
       VALUES (?, ?, 'setup-app', 1, ?, ?, ?, ?, ?)`,
    )
    .run(
      APP,
      workspaceId,
      scope,
      scope === "shared" ? "2026-01-01T00:00:00.000Z" : null,
      options.deleted === true ? "2026-01-02T00:00:00.000Z" : null,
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

/**
 * One claim row, as the callback's batch wrote it: `(app_id, repo_id)` is the
 * identity, `installation_id` an attribute.
 */
function seedClaim(
  db: TestD1,
  repoId: number,
  name: string,
  workspaceId: string,
  installationId = INSTALLATION,
): void {
  db.raw
    .prepare(
      `INSERT INTO installation_repo_claims
         (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
       VALUES (?, ?, ?, ?, 'acme', ?, (SELECT id FROM users WHERE github_login = 'alice'),
               '2026-01-01T00:00:00.000Z')`,
    )
    .run(APP, installationId, repoId, workspaceId, name);
}

/**
 * `alice` manages OWNER and, when asked, SECOND. The App is OWNER's, shared or
 * owned: a shared App makes every managed workspace of the installer a
 * candidate, an owned App names only its own workspace.
 */
async function world(
  options: {
    scope?: "owned" | "shared";
    boundTo?: string | null;
    removed?: boolean;
    deleted?: boolean;
    second?: boolean;
    /** The App stores an OAuth credential (the repo-claim face). */
    clientSecret?: boolean;
    /** `null` with `clientSecret: true` is an incomplete credential. */
    clientId?: string | null;
    /** No `github_app_installations` row yet — the webhook has not landed. */
    missingRow?: boolean;
  } = {},
): Promise<TestD1> {
  const db = createMigratedTestD1();
  seedWorkspace(db, OWNER, "Owner workspace");
  seedWorkspace(db, SECOND, "Second workspace");
  seedWorkspace(db, FOREIGN, "Foreign workspace");
  seedWorkspaceMember(db, OWNER, "alice", "owner");
  seedWorkspaceMember(db, FOREIGN, "bob", "owner");
  if (options.second === true) seedWorkspaceMember(db, SECOND, "alice", "admin");
  await seedApp(db, OWNER, {
    scope: options.scope ?? "owned",
    deleted: options.deleted,
    clientSecret: options.clientSecret,
    clientId: options.clientId,
  });
  if (options.missingRow !== true) seedInstallation(db, options);
  return db;
}

async function call(db: TestD1, path: string, login: string | null, extraCookie = ""): Promise<Response> {
  const headers: Record<string, string> = {};
  if (login !== null || extraCookie !== "") {
    const cookies = [login === null ? "" : `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`, extraCookie]
      .filter((value) => value !== "")
      .join("; ");
    headers.Cookie = cookies;
  }
  return worker.fetch(new Request(`https://worker.local${path}`, { headers }), makeEnv(db));
}

const CLAIM_RESULT_COOKIE = "__Host-mstar-claim-result";

/**
 * One signed attempt cookie, exactly as the callback's redirect sets it:
 * counts only, bound to the login, App, installation and workspace the URL
 * names. `claimed`/`skipped` are the batch's outcome; anything else — names,
 * ids — has no way onto this cookie.
 */
async function attemptCookie(input: {
  claimed: number;
  skipped: number;
  login?: string;
  appId?: string;
  installationId?: number;
  workspaceId?: string;
}): Promise<string> {
  const payload = {
    kind: "claim-result",
    login: input.login ?? "alice",
    appId: input.appId ?? APP,
    installationId: input.installationId ?? INSTALLATION,
    workspaceId: input.workspaceId ?? OWNER,
    claimed: input.claimed,
    skipped: input.skipped,
    exp: Math.floor(Date.now() / 1000) + 60,
  };
  const raw = await signValue(JSON.stringify(payload), SESSION_SECRET);
  return `${CLAIM_RESULT_COOKIE}=${raw}`;
}

const setupPath = (installationId: number | string = INSTALLATION, workspace?: string): string =>
  `/setup/${APP}?installation_id=${installationId}${workspace === undefined ? "" : `&workspace=${workspace}`}`;

/**
 * Every table a refused setup visit must leave untouched. The route only
 * reads; the claim is `completeInstallationBind`'s write, so a refusal that
 * changed any of these is a regression the count alone would hide.
 */
const written = (db: TestD1): string =>
  JSON.stringify({
    installations: db.raw
      .query(
        `SELECT app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at
           FROM github_app_installations ORDER BY app_id, installation_id`,
      )
      .all(),
    repoClaims: db.raw
      .query(
        `SELECT app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_at
           FROM installation_repo_claims ORDER BY app_id, installation_id, repo_id`,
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

const INTENT_COOKIE = "__Host-mstar-setup-intent";

/** The hidden `intent` token the confirmation page rendered, plus its cookie. */
async function formOf(
  db: TestD1,
  login: string,
  workspace?: string,
): Promise<{ intent: string; cookie: string; installationId: string; workspaces: string[] }> {
  const res = await call(db, setupPath(INSTALLATION, workspace), login);
  expect(res.status).toBe(200);
  const html = await res.text();
  const intent = /name="intent" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const cookieHeader = res.headers.getSetCookie().find((value) => value.startsWith(`${INTENT_COOKIE}=`)) ?? "";
  const installationId = /name="installation_id" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const workspaces = [...html.matchAll(/name="workspace" value="([^"]+)"/g)].map((match) => match[1]!);
  return {
    intent,
    cookie: `${INTENT_COOKIE}=${(cookieHeader.split(";")[0] ?? "").slice(INTENT_COOKIE.length + 1)}`,
    installationId,
    workspaces,
  };
}

/** Submit the confirmation form exactly as the zero-JS page does. */
async function confirm(
  db: TestD1,
  login: string | null,
  form: { intent: string; cookie: string; installationId: string; workspace: string },
  extraCookie = "",
): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  const cookies = [login === null ? "" : `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`, form.cookie, extraCookie]
    .filter((value) => value !== "")
    .join("; ");
  if (cookies !== "") headers.Cookie = cookies;
  return worker.fetch(
    new Request(`https://worker.local/setup/${APP}`, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        installation_id: form.installationId,
        workspace: form.workspace,
        intent: form.intent,
      }).toString(),
    }),
    makeEnv(db),
  );
}

/** GitHub's own answer for one installation, reached with the App JWT. */
function stubInstallationAccount(answer: "reports" | "missing"): { calls: string[] } {
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url === "https://github.com/login/oauth/access_token") return json({ access_token: "user-token" });
    if (url === "https://api.github.com/user") return json({ login: "alice", name: null, avatar_url: null, id: 1 });
    if (/\/app\/installations\/\d+\/access_tokens$/.test(url)) return json({ token: "tok" }, 201);
    if (/\/app\/installations\/\d+$/.test(url)) {
      return answer === "reports"
        ? json({ id: INSTALLATION, account: { login: "acme-org", type: "Organization" } })
        : json({ message: "Not Found" }, 404);
    }
    if (/\/user\/memberships\/orgs\//.test(url)) return json({ state: "active", role: "admin" });
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
  return { calls };
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("GET /setup/{appId}", () => {
  test("a malformed installation_id answers 400 and writes nothing", async () => {
    const db = await world();
    const before = written(db);
    for (const bad of ["", "abc", "0", "-1", "1.5", "99999999999999999999"]) {
      const res = await call(db, setupPath(bad), "alice");
      expect(res.status, bad).toBe(400);
      expect(res.headers.get("content-type")).toContain("text/html");
      // A plain refusal is not a sign-in failure: its page title names the
      // operation, and the sign-in story stays off the page.
      const html = await res.text();
      expect(html, bad).toContain(t("en", "common.error.operationErrorTitle"));
      expect(html, bad).not.toContain(t("en", "common.error.signInErrorTitle"));
    }
    expect(written(db)).toBe(before);
  });

  test("an unknown or deleted App answers 404 and writes nothing", async () => {
    const unknown = await world();
    const before = written(unknown);
    const missing = await call(unknown, `/setup/app-missing?installation_id=${INSTALLATION}`, "alice");
    expect(missing.status).toBe(404);
    expect(written(unknown)).toBe(before);

    const retired = await world({ deleted: true });
    const retiredBefore = written(retired);
    const gone = await call(retired, setupPath(), "alice");
    expect(gone.status).toBe(404);
    expect(written(retired)).toBe(retiredBefore);
  });

  test("a signed-out visit answers 302 to login carrying the whole setup path", async () => {
    const db = await world();
    const before = written(db);
    const path = setupPath();
    const res = await call(db, path, null);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location") ?? "", "https://worker.local");
    expect(location.pathname).toBe("/dashboard/login");
    expect(location.searchParams.get("return_to")).toBe(path);
    expect(written(db)).toBe(before);
  });

  test("a login with no managed candidate answers 403 before any probe or write", async () => {
    // The App is OWNER's and unshared, so FOREIGN's manager can reach nothing.
    // The row is also absent, so a probe WOULD confirm it and write — the refusal
    // must happen first, which is what the byte-identical tables prove.
    const db = await world({ missingRow: true });
    const before = written(db);
    const github = stubInstallationAccount("reports");
    const res = await call(db, setupPath(), "bob");
    expect(res.status).toBe(403);
    expect(github.calls).not.toContain(`https://api.github.com/app/installations/${INSTALLATION}`);
    expect(written(db)).toBe(before);
  });

  test("a non-manager in the owning workspace answers 403", async () => {
    const db = await world();
    seedWorkspaceMember(db, OWNER, "carol", "member");
    const before = written(db);
    const res = await call(db, setupPath(), "carol");
    expect(res.status).toBe(403);
    expect(written(db)).toBe(before);
  });

  test("an installation already claimed by one of my workspaces answers the fully-claimed notice, no write", async () => {
    // Compass D9: a live legacy binding owns the WHOLE installation, so no repo
    // claim is offered — not even to the workspace that holds it. Its
    // installation continuation stays one click away inside the notice.
    const db = await world({ scope: "shared", boundTo: OWNER });
    const before = written(db);
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    const html = await res.text();
    expectTaskShell(html, t("en", "settings.claimFullyClaimedTitle"));
    expect(html).toContain(t("en", "settings.claimFullyClaimedTitle"));
    expect(html).toContain(t("en", "settings.claimFullyClaimed", { workspace: "Owner workspace" }));
    expect(html).toContain(`href="/dashboard/${OWNER}/apps?install=${GITHUB_APP_ID}"`);
    // No form, no intent cookie: nothing can be claimed from here.
    expect(html).not.toContain('name="workspace"');
    expect(res.headers.getSetCookie().some((v) => v.startsWith(`${INTENT_COOKIE}=`))).toBe(false);
    expect(written(db)).toBe(before);
  });

  test.each([
    ["en", "Continue installation"],
    ["zh_CN", "继续安装"],
  ])("%s claim actions preserve an encoded workspace and resume installation", async (locale, label) => {
    const db = await world({ scope: "shared" });
    const workspace = "ws-安装 & review";
    seedWorkspace(db, workspace);
    seedWorkspaceMember(db, workspace, "alice", "admin");
    const destination = `/dashboard/${encodeURIComponent(workspace)}/apps?install=${GITHUB_APP_ID}`;
    const form = await formOf(db, "alice");
    const started = await confirm(db, "alice", { ...form, workspace });
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get("Location")!).searchParams.get("state")!;
    const signed = await verifyValue(state, SESSION_SECRET);
    expect(signed).not.toBeNull();
    expect(JSON.parse(signed!)).toMatchObject({ workspaceId: workspace, returnTo: destination });

    db.raw.prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = ?")
      .run(workspace, APP);
    const before = written(db);
    const localeCookie = `mstar_locale=${locale}`;
    const notices = [
      await call(db, setupPath(), "alice", localeCookie),
      await confirm(db, "alice", { ...form, workspace }, localeCookie),
    ];
    for (const notice of notices) {
      expect(notice.status).toBe(200);
      expect(notice.headers.get("Location")).toBeNull();
      const html = await notice.text();
      expect(html).toContain(`<a class="btn btn-secondary" href="${destination}">${label}</a>`);
      expect(html).not.toContain('name="workspace"');
      expect(notice.headers.getSetCookie().some((value) => value.startsWith(`${BIND_COOKIE}=`))).toBe(false);
    }
    const result = await call(db,
      `/setup/${APP}/result?installation_id=${INSTALLATION}&workspace=${encodeURIComponent(workspace)}`,
      "alice", localeCookie);
    expect(result.status).toBe(200);
    const action = /<a class="btn btn-primary" href="([^"]+)">([^<]+)<\/a>/.exec(await result.text());
    expect(action?.[1]).toBe(destination);
    expect(action?.[2]).toBe(label);
    expect(written(db)).toBe(before);
  });

  test("an installation claimed by a live workspace I do not manage never names it", async () => {
    // A caller who does not manage the owning workspace is told the installation
    // is claimed, and nothing more: no other tenant's name, id or detail link.
    const db = await world({ scope: "shared", boundTo: FOREIGN });
    const before = written(db);
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimFullyClaimedTitle"));
    expect(html).toContain(t("en", "settings.claimFullyClaimedOther"));
    // The owner's name, its URL-encoded form and its id are absent, as is any link.
    for (const leak of ["Foreign workspace", "Foreign%20workspace", FOREIGN]) {
      expect(html, leak).not.toContain(leak);
    }
    expect(html).not.toContain("/apps/");
    // No console path of any kind: the notice cannot point at the holder's data.
    expect(html).not.toContain("/dashboard/");
    expect(html).not.toContain('name="workspace"');
    expect(written(db)).toBe(before);
  });

  test("the fully-claimed notice is answered on the POST too, naming no other workspace", async () => {
    const db = await world({ scope: "shared", second: true });
    const before = written(db);
    // A form minted before the binding landed: the POST must re-check and refuse
    // instead of starting an authorization for an owned installation.
    const form = await formOf(db, "alice", SECOND);
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = ? AND installation_id = ?")
      .run(FOREIGN, APP, INSTALLATION);
    const bound = written(db);
    const res = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimFullyClaimedTitle"));
    expect(html).toContain(t("en", "settings.claimFullyClaimedOther"));
    for (const leak of ["Foreign workspace", "Foreign%20workspace", FOREIGN]) {
      expect(html, leak).not.toContain(leak);
    }
    expect(html).not.toContain("/apps/");
    expect(html).not.toContain("/dashboard/");
    // No state cookie, no write: this start went nowhere.
    expect(res.headers.getSetCookie().some((v) => v.startsWith(`${APP_STATE_COOKIE}=`))).toBe(false);
    expect(written(db)).toBe(bound);
    expect(before).not.toBe(bound);
  });

  test("a removal webhook for an unknown installation leaves a tombstone the setup route refuses", async () => {
    // The `installation.removed` webhook arrives first, before any created row.
    const db = await world({ scope: "shared", second: true, missingRow: true });
    await createReviewBotsStore(db).markInstallationRemoved(APP, INSTALLATION);
    const tombstone = written(db);
    stubInstallationAccount("reports");

    // The setup GET confirms with GitHub, finds the retired row, and refuses.
    const res = await call(db, setupPath(INSTALLATION, SECOND), "alice");
    expect(res.status).toBe(404);
    expect(written(db)).toBe(tombstone);
  });

  test("an installation GitHub no longer reports answers 404, no write", async () => {
    const db = await world({ removed: true });
    const before = written(db);
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(404);
    expect(written(db)).toBe(before);
  });

  test("one managed candidate: GET renders a confirmation form and writes nothing", async () => {
    const db = await world();
    const before = written(db);
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    // The task shell: design-system sheet, brand, heading, one primary action.
    expectTaskShell(html, t("en", "settings.claimPendingHeading"));
    expect(html).toContain('class="masthead"');
    expect(html).toContain(
      `<span class="who">${t("en", "nav.signedInAs", { name: "alice" })}</span>`,
    );
    expect(html).toContain('class="btn btn-sm btn-primary"');
    // One form, one candidate, the token the POST will have to echo back.
    expect([...html.matchAll(/name="workspace" value="([^"]+)"/g)].map((m) => m[1])).toEqual([OWNER]);
    expect(html).toMatch(/name="intent" value="[^"]+"/);
    expect(html).toContain('method="post"');
    // The secret-less App keeps the installation-wide copy: exclusive ownership,
    // and a refusal when another workspace got there first.
    expect(html).toContain(t("en", "settings.claimExclusive"));
    expect(html).toContain(t("en", "settings.claimConflict"));
    expect(html).not.toContain(t("en", "settings.claimRepoEligibility"));
    expect(
      res.headers.getSetCookie().some((value) => value.startsWith(`${INTENT_COOKIE}=`)),
    ).toBe(true);
    // A GET is not a claim and starts no OAuth.
    expect(written(db)).toBe(before);
  });

  test("several managed candidates render one confirmation form per candidate", async () => {
    // The row is missing and GitHub would confirm it: a confirmation page is not a
    // claim, so leaving it must leave no installation row behind.
    const db = await world({ scope: "shared", second: true, missingRow: true });
    const before = written(db);
    stubInstallationAccount("reports");
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    const body = await res.text();
    // Every candidate is offered, each carrying the same installation and its id.
    for (const workspace of [OWNER, SECOND]) {
      expect(body).toContain(`name="workspace" value="${workspace}"`);
    }
    expect(body.match(/name="workspace"/g) ?? []).toHaveLength(2);
    expect(body).toContain(`name="installation_id" value="${INSTALLATION}"`);
    expect(body).toContain("Owner workspace");
    expect(body).toContain("Second workspace");
    // The foreign workspace is not a candidate, so it is not offered.
    expect(body).not.toContain(`value="${FOREIGN}"`);
    // A confirmation page writes nothing and starts no step-up.
    expect(written(db)).toBe(before);
  });

  test("?workspace= pre-selects a candidate; only the POST starts its step-up", async () => {
    const db = await world({ scope: "shared", second: true });
    const page = await call(db, setupPath(INSTALLATION, SECOND), "alice");
    expect(page.status).toBe(200);
    expect(page.headers.get("Location")).toBeNull();
    // Pre-selection is presentation only: the page marks the candidate, it does
    // not act on it.
    expect(await page.text()).toContain('class="selected"');

    const form = await formOf(db, "alice", SECOND);
    const started = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(started.status).toBe(302);
    const location = new URL(started.headers.get("Location") ?? "");
    expect(location.origin).toBe("https://github.com");
    const state = location.searchParams.get("state") ?? "";
    const decoded = JSON.parse((await verifyValue(state, SESSION_SECRET)) ?? "{}") as Record<string, unknown>;
    expect(decoded.workspaceId).toBe(SECOND);
    expect(decoded.returnTo).toBe(`/dashboard/${SECOND}/apps?install=${GITHUB_APP_ID}`);
  });

  test("a POST without a matching intent answers 403, starts no OAuth and writes nothing", async () => {
    const db = await world({ scope: "shared", second: true });
    const before = written(db);
    const form = await formOf(db, "alice", SECOND);
    const submitted = { ...form, workspace: SECOND };
    const post = async (intent: string, cookie: string): Promise<Response> =>
      worker.fetch(
        new Request(`https://worker.local/setup/${APP}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: [
              `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}`,
              cookie,
            ]
              .filter((value) => value !== "")
              .join("; "),
          },
          body: new URLSearchParams({
            installation_id: submitted.installationId,
            workspace: submitted.workspace,
            intent,
          }).toString(),
        }),
        makeEnv(db),
      );

    // A token the page never issued.
    const tampered = await post(`${submitted.intent}x`, submitted.cookie);
    expect(tampered.status, "tampered token").toBe(403);
    expect(tampered.headers.get("Location"), "tampered token").toBeNull();

    // A genuine token but no intent cookie at all.
    const noCookie = await post(submitted.intent, "");
    expect(noCookie.status, "missing cookie").toBe(403);
    expect(noCookie.headers.get("Location"), "missing cookie").toBeNull();

    // A cookie that is not the token the form carries.
    const wrongCookie = await post(submitted.intent, `${INTENT_COOKIE}=not-this-token`);
    expect(wrongCookie.status, "wrong cookie").toBe(403);
    expect(wrongCookie.headers.get("Location"), "wrong cookie").toBeNull();

    expect(written(db)).toBe(before);
  });

  test("the POST success carries BOTH cookies: the bind state and the intent's expiry", async () => {
    const db = await world({ scope: "shared", second: true });
    const form = await formOf(db, "alice", SECOND);
    const started = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(started.status).toBe(302);

    const cookies = started.headers.getSetCookie();
    // Two headers: minting the bind state must not swallow the expiry...
    expect(cookies.filter((value) => value.startsWith(`${BIND_COOKIE}=`))).toHaveLength(1);
    const expire = cookies.filter((value) => value.startsWith(`${INTENT_COOKIE}=`));
    expect(expire).toHaveLength(1);
    // ...and the intent one really expires, so the form is not replayable.
    expect(expire[0]).toContain("Max-Age=0");
    expect(cookies).toHaveLength(2);

    // Replaying the same form after the intent is gone is refused: the browser
    // dropped the cookie, so only the hidden token remains.
    const replay = await worker.fetch(
      new Request(`https://worker.local/setup/${APP}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}`,
        },
        body: new URLSearchParams({
          installation_id: form.installationId,
          workspace: SECOND,
          intent: form.intent,
        }).toString(),
      }),
      makeEnv(db),
    );
    expect(replay.status).toBe(403);
    expect(replay.headers.get("Location")).toBeNull();
  });

  test("a multi-candidate POST is refused for a workspace that is not an eligible candidate", async () => {
    const db = await world({ scope: "shared", second: true });
    const before = written(db);
    const form = await formOf(db, "alice");
    for (const workspace of [FOREIGN, "ws-does-not-exist"]) {
      const res = await confirm(db, "alice", { ...form, workspace });
      expect(res.status, workspace).toBe(403);
      expect(res.headers.get("Location"), workspace).toBeNull();
    }
    expect(written(db)).toBe(before);
  });

  test("?workspace= naming a workspace I do not manage answers 403 before any probe or write", async () => {
    const db = await world({ scope: "shared", second: true, missingRow: true });
    const before = written(db);
    const github = stubInstallationAccount("reports");
    for (const workspace of [FOREIGN, "ws-does-not-exist"]) {
      const res = await call(db, setupPath(INSTALLATION, workspace), "alice");
      expect(res.status, workspace).toBe(403);
      expect(res.headers.get("Location"), workspace).toBeNull();
    }
    // Neither refusal reached GitHub, and neither wrote the inferred row.
    expect(github.calls).not.toContain(`https://api.github.com/app/installations/${INSTALLATION}`);
    expect(written(db)).toBe(before);
  });

  test("the confirmation page names the installation's GitHub account (probe and stored row)", async () => {
    // A MISSING row: the App-JWT probe is the only source of the account.
    const probed = await world({ scope: "shared", missingRow: true });
    const probeGithub = stubInstallationAccount("reports");
    const probedPage = await call(probed, setupPath(), "alice");
    expect(probedPage.status).toBe(200);
    const probedHtml = await probedPage.text();
    expect(probeGithub.calls).toContain(`https://api.github.com/app/installations/${INSTALLATION}`);
    // The facts row names the account (label + value) and the installation id.
    expect(probedHtml).toContain(`<dt>${t("en", "settings.installationsAccount")}</dt><dd>acme-org</dd>`);
    expect(probedHtml).toContain(`<dd class="mono">${INSTALLATION}</dd>`);

    // An existing row: the stored `account_login` is the source, no probe needed.
    const stored = await world({ scope: "shared" });
    const storedGithub = stubInstallationAccount("missing");
    const storedPage = await call(stored, setupPath(), "alice");
    expect(storedPage.status).toBe(200);
    const storedHtml = await storedPage.text();
    expect(storedGithub.calls).not.toContain(`https://api.github.com/app/installations/${INSTALLATION}`);
    expect(storedHtml).toContain(`<dt>${t("en", "settings.installationsAccount")}</dt><dd>acme-org</dd>`);
    // The positive assertions above are the whole contract: the page names the
    // account and the installation id. No negative scan is kept here — the
    // rendered surface cannot emit a retired timestamped line at all, so such an
    // assertion would pass for any implementation.
  });

  test("a second GET reuses the intent, so the first page's form still starts OAuth", async () => {
    const db = await world({ scope: "shared", second: true });

    // First page: mints an intent and sets the cookie.
    const first = await call(db, setupPath(), "alice");
    expect(first.status).toBe(200);
    const firstHtml = await first.text();
    const firstIntent = /name="intent" value="([^"]+)"/.exec(firstHtml)?.[1] ?? "";
    const firstCookie = (first.headers.getSetCookie().find((v) => v.startsWith(`${INTENT_COOKIE}=`)) ?? "")
      .split(";")[0]!;
    expect(firstIntent.length).toBeGreaterThan(0);
    expect(firstCookie).not.toBe("");

    // Second GET, same browser: same token, NO new Set-Cookie (a reload must not
    // invalidate the first tab's forms).
    const second = await worker.fetch(
      new Request(`https://worker.local${setupPath()}`, {
        headers: {
          Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}; ${firstCookie}`,
        },
      }),
      makeEnv(db),
    );
    expect(second.status).toBe(200);
    const secondHtml = await second.text();
    expect(/name="intent" value="([^"]+)"/.exec(secondHtml)?.[1]).toBe(firstIntent);
    expect(second.headers.getSetCookie().some((v) => v.startsWith(`${INTENT_COOKIE}=`))).toBe(false);

    // The second page's form still completes the step-up.
    const started = await confirm(db, "alice", {
      intent: firstIntent,
      cookie: firstCookie,
      installationId: String(INSTALLATION),
      workspace: SECOND,
    });
    expect(started.status).toBe(302);
    expect(new URL(started.headers.get("Location") ?? "").origin).toBe("https://github.com");

    // A different installation id is a different intent: the cookie's value is
    // bound to both login and installation id.
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
         VALUES (?, ?, 6202, 'acme-org', '2026-01-01T00:00:00.000Z')`,
      )
      .run(crypto.randomUUID(), APP);
    const other = await worker.fetch(
      new Request(`https://worker.local${setupPath(6202)}`, {
        headers: {
          Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}; ${firstCookie}`,
        },
      }),
      makeEnv(db),
    );
    expect(other.status).toBe(200);
    const otherIntent = /name="intent" value="([^"]+)"/.exec(await other.text())?.[1] ?? "";
    expect(otherIntent.length).toBeGreaterThan(0);
    expect(otherIntent).not.toBe(firstIntent);
  });

  test("a POST left with NO candidate answers the plain guard refusal, not the chooser notice", async () => {
    const db = await world({ scope: "shared", second: true });
    const before = written(db);
    const form = await formOf(db, "alice", SECOND);
    // Both candidates lose the caller: nothing is left to choose.
    db.raw.run("DELETE FROM workspace_members WHERE workspace_id IN (?, ?)", [OWNER, SECOND]);
    const res = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(res.status).toBe(403);
    const html = await res.text();
    // The GET guard's face: this is not "pick another workspace".
    expect(html).toContain(t("en", "common.error.forbiddenTitle"));
    expect(html).not.toContain(t("en", "settings.claimCandidateGone"));
    expect(res.headers.get("Location")).toBeNull();
    expect(written(db)).toBe(before);
  });

  test("a nearly-dead intent is not reused: the GET mints a fresh one and sets its cookie", async () => {
    const db = await world({ scope: "shared", second: true });
    const session = `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}`;

    // A correctly signed intent with only 60s left: too little for a form.
    const nearlyDead = await signValue(
      JSON.stringify({
        kind: "installation-setup-intent",
        nonce: "nearly-dead",
        login: "alice",
        installationId: INSTALLATION,
        exp: Math.floor(Date.now() / 1000) + 60,
      }),
      SESSION_SECRET,
    );
    const res = await worker.fetch(
      new Request(`https://worker.local${setupPath()}`, {
        headers: { Cookie: `${session}; ${INTENT_COOKIE}=${nearlyDead}` },
      }),
      makeEnv(db),
    );
    expect(res.status).toBe(200);
    const rendered = /name="intent" value="([^"]+)"/.exec(await res.text())?.[1] ?? "";
    // A NEW token, and the browser is told to replace the cookie.
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered).not.toBe(nearlyDead);
    expect(res.headers.getSetCookie().some((v) => v.startsWith(`${INTENT_COOKIE}=`))).toBe(true);

    // A comfortably fresh intent IS reused (the companion half of the rule).
    const fresh = await signValue(
      JSON.stringify({
        kind: "installation-setup-intent",
        nonce: "fresh",
        login: "alice",
        installationId: INSTALLATION,
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
      SESSION_SECRET,
    );
    const reused = await worker.fetch(
      new Request(`https://worker.local${setupPath()}`, {
        headers: { Cookie: `${session}; ${INTENT_COOKIE}=${fresh}` },
      }),
      makeEnv(db),
    );
    expect(reused.status).toBe(200);
    expect(/name="intent" value="([^"]+)"/.exec(await reused.text())?.[1]).toBe(fresh);
    expect(reused.headers.getSetCookie().some((v) => v.startsWith(`${INTENT_COOKIE}=`))).toBe(false);
  });

  test("a stale workspace on the POST answers the bind-denied face", async () => {
    const db = await world({ scope: "shared", second: true });
    const before = written(db);
    const form = await formOf(db, "alice", SECOND);
    // The page offered SECOND; by the time it is submitted that role is gone.
    db.raw.run("DELETE FROM workspace_members WHERE workspace_id = ?", [SECOND]);
    const res = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(res.status).toBe(403);
    const html = await res.text();
    // A claim-specific face: the session is valid, so the sign-in-failed story
    // would be wrong here.
    expect(html).toContain(t("en", "settings.claimCandidateGoneTitle"));
    expect(html).toContain(t("en", "settings.claimCandidateGone"));
    expect(html).not.toContain(t("en", "common.error.signInErrorTitle"));
    // `errorPage` links back to /dashboard/login; this notice must not, because
    // the session is fine and re-signing-in is not the fix.
    expect(html).not.toContain('href="/dashboard/login"');
    expect(res.headers.get("Location")).toBeNull();
    expect(written(db)).toBe(before);
  });

  test("the confirmation page is never cached", async () => {
    const db = await world();
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });

  test("a setup-intent token is not a session", async () => {
    // Both cookies share the session secret; only the `kind` marker separates them.
    const db = await world();
    const form = await formOf(db, "alice");
    expect(await readSessionValue(form.intent, SESSION_SECRET)).toBeNull();
    expect(await readSessionValue(await createSessionValue("alice", null, SESSION_SECRET), SESSION_SECRET)).not.toBeNull();
  });

  test("an expired intent answers 403 even with a matching cookie and token", async () => {
    const db = await world();
    const before = written(db);
    // A correctly signed intent whose exp has already passed.
    const stale = await signValue(
      JSON.stringify({
        kind: "installation-setup-intent",
        nonce: "stale",
        login: "alice",
        installationId: INSTALLATION,
        exp: Math.floor(Date.now() / 1000) - 60,
      }),
      SESSION_SECRET,
    );
    const res = await confirm(
      db,
      "alice",
      { intent: stale, cookie: `${INTENT_COOKIE}=${stale}`, installationId: String(INSTALLATION), workspace: OWNER },
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("Location")).toBeNull();
    expect(written(db)).toBe(before);
  });

  test("maintenance mode answers 503 and writes nothing", async () => {
    const db = await world();
    await setMaintenanceMode(db, { enabled: true, reason: "backfill", actor: "operator" }, "2026-11-17T09:00:00.000Z");
    const before = written(db);
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("Under maintenance");
    expect(written(db)).toBe(before);
  });
});

describe("the setup step-up completes the claim", () => {
  test("setup → authorize → callback binds the installation and lands on its Apps continuation", async () => {
    const db = await world({ scope: "shared", second: true });
    const before = written(db);
    const form = await formOf(db, "alice", SECOND);
    const started = await confirm(db, "alice", { ...form, workspace: SECOND });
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
      if (url === "https://api.github.com/user") return json({ login: "alice", name: null, avatar_url: null, id: 1 });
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
            Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}; ${BIND_COOKIE}=${state}`,
          },
        },
      ),
      makeEnv(db),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe(`/dashboard/${SECOND}/apps?install=${GITHUB_APP_ID}`);

    const bound = db.raw
      .query("SELECT bound_workspace_id FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
      .get(APP, INSTALLATION) as { bound_workspace_id: string | null };
    expect(bound.bound_workspace_id).toBe(SECOND);
    expect(
      db.raw
        .query("SELECT 1 AS present FROM app_installations WHERE github_app_id = ? AND workspace_id = ?")
        .get(APP, SECOND),
    ).not.toBeNull();
    expect(
      db.raw.query("SELECT bot_id FROM app_install_bots WHERE github_app_id = ? AND workspace_id = ?").all(APP, SECOND),
    ).toEqual([{ bot_id: APP }]);
  });

  test("a successful bind opens a primary session and advances X-D1-Bookmark", async () => {
    const base = await world({ scope: "shared", second: true });
    const form = await formOf(base, "alice", SECOND);
    const started = await confirm(base, "alice", { ...form, workspace: SECOND });
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    stubInstallationAccount("reports");
    // The callback is a GET that writes: no method middleware opened a session,
    // so the only one observed is the route's own primary session.
    const { db, constraints } = withSessionSpy(base, "bm-bind-7");
    const callbackPath = `/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`;
    const callback = await worker.fetch(
      new Request(`https://worker.local${callbackPath}`, {
        headers: {
          Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}; ${BIND_COOKIE}=${state}`,
        },
      }),
      makeEnv(db),
    );
    expect(callback.status).toBe(302);
    expect(constraints).toEqual(["first-primary"]);
    expect(callback.headers.getSetCookie()).toContain(
      "X-D1-Bookmark=bm-bind-7; HttpOnly; SameSite=Lax; Path=/; Max-Age=60; Secure",
    );

    // A refused callback writes nothing, so it advances no bookmark either.
    const refused = await worker.fetch(
      new Request(
        `https://worker.local/dashboard/oauth/callback?state=${encodeURIComponent(state)}`,
        {
          headers: {
            Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}; ${BIND_COOKIE}=${state}`,
          },
        },
      ),
      makeEnv(db),
    );
    expect(refused.status).toBe(400);
    expect(refused.headers.getSetCookie().some((value) => value.startsWith("X-D1-Bookmark="))).toBe(false);
  });

  test("a late maintenance close refuses the bind when only the raw primary sees it", async () => {
    const base = await world({ scope: "shared", second: true });
    const form = await formOf(base, "alice", SECOND);
    const started = await confirm(base, "alice", { ...form, workspace: SECOND });
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    stubInstallationAccount("reports");
    await setMaintenanceMode(
      base,
      { enabled: true, reason: "window", actor: "ops" },
      new Date().toISOString(),
    );
    const before = written(base);
    // The replica behind the write session still reports the window open, so
    // only a read of the raw primary binding can refuse this bind.
    const { db, constraints } = withSessionSpy(base, "bm-bind-8", {
      sessionPrepare: (query) => (query === MAINTENANCE_MODE_SQL ? staleMaintenanceStatement() : null),
    });
    const callback = await worker.fetch(
      new Request(
        `https://worker.local/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
        {
          headers: {
            Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}; ${BIND_COOKIE}=${state}`,
          },
        },
      ),
      makeEnv(db),
    );
    expect(callback.status).toBe(503);
    // The primary session is still the write session's identity...
    expect(constraints).toEqual(["first-primary"]);
    // ...but nothing was written and no bookmark was advanced.
    expect(written(base)).toBe(before);
    expect(callback.headers.getSetCookie().some((value) => value.startsWith("X-D1-Bookmark="))).toBe(false);
  });

  test("a repeat setup visit after the claim answers the fully-claimed notice, no new write", async () => {
    const db = await world({ scope: "shared", second: true, boundTo: SECOND });
    const before = written(db);
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimFullyClaimed", { workspace: "Second workspace" }));
    expect(html).toContain(`href="/dashboard/${SECOND}/apps?install=${GITHUB_APP_ID}"`);
    expect(written(db)).toBe(before);
  });
});

describe("the install race: the browser may arrive before the webhook", () => {
  test("the route PROBES a not-yet-recorded installation, writes nothing, and the callback records then binds it", async () => {
    const db = await world({ scope: "shared", second: true, missingRow: true });
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM github_app_installations").get(),
    ).toEqual({ n: 0 });
    const github = stubInstallationAccount("reports");
    const before = written(db);

    // The browser lands here before `installation.created` has been delivered.
    // The GET confirms and renders the form; the POST is the claim's start.
    const form = await formOf(db, "alice", SECOND);
    // The App JWT probe ran; no user token was asked for at this stage.
    expect(github.calls).toContain(`https://api.github.com/app/installations/${INSTALLATION}`);
    expect(github.calls).not.toContain("https://github.com/login/oauth/access_token");
    // A plain GET is not a claim: the probe confirms and writes NOTHING, so an
    // abandoned chooser or a rejected step-up cannot leave an installation row.
    expect(written(db)).toBe(before);
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM github_app_installations").get(),
    ).toEqual({ n: 0 });

    const started = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    const callback = await worker.fetch(
      new Request(
        `https://worker.local/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
        {
          headers: {
            Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}; ${BIND_COOKIE}=${state}`,
          },
        },
      ),
      makeEnv(db),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe(`/dashboard/${SECOND}/apps?install=${GITHUB_APP_ID}`);
    expect(
      (db.raw
        .query("SELECT bound_workspace_id FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
        .get(APP, INSTALLATION) as { bound_workspace_id: string | null }).bound_workspace_id,
    ).toBe(SECOND);
  });

  test("a rejected OAuth step-up leaves the probed installation unrecorded", async () => {
    const db = await world({ scope: "shared", second: true, missingRow: true });
    const github = stubInstallationAccount("reports");
    const form = await formOf(db, "alice", SECOND);
    const started = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    // GitHub answers the token exchange with an error, so the callback never
    // reaches the account proof and never records the installation.
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      github.calls.push(url);
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ error: "bad_verification_code" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;
    const callback = await worker.fetch(
      new Request(
        `https://worker.local/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
        {
          headers: {
            Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}; ${BIND_COOKIE}=${state}`,
          },
        },
      ),
      makeEnv(db),
    );
    expect(callback.status).toBeGreaterThanOrEqual(400);
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM github_app_installations").get(),
    ).toEqual({ n: 0 });
  });

  test("a signed-out chooser link returns to the same setup URL, workspace choice intact", async () => {
    const db = await world({ scope: "shared", second: true, missingRow: true });
    stubInstallationAccount("reports");
    const chooserLink = setupPath(INSTALLATION, SECOND);

    // 1. Signed out, the chosen workspace bounces to login with the WHOLE path.
    const bounced = await call(db, chooserLink, null);
    expect(bounced.status).toBe(302);
    const login = new URL(bounced.headers.get("Location") ?? "", "https://worker.local");
    expect(login.pathname).toBe("/dashboard/login");
    expect(login.searchParams.get("return_to")).toBe(chooserLink);

    // 2. The login carries it through the OAuth state...
    const started = await worker.fetch(
      new Request(`https://worker.local${login.pathname}${login.search}`, { method: "POST" }),
      makeEnv(db),
    );
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    const stateCookie = (started.headers.getSetCookie().find((v) => v.startsWith(OAUTH_STATE_COOKIE)) ?? "")
      .split(";")[0]!
      .slice(OAUTH_STATE_COOKIE.length + 1);
    expect(await verifyStateValue(stateCookie, state, SESSION_SECRET)).toEqual({ returnTo: chooserLink });

    // 3. ...and the callback hands the browser back to that exact URL.
    const callback = await worker.fetch(
      new Request(
        `https://worker.local/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: `${OAUTH_STATE_COOKIE}=${state}` } },
      ),
      makeEnv(db),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe(chooserLink);
    const returned = new URL(callback.headers.get("Location") ?? "", "https://worker.local");
    expect(returned.searchParams.get("workspace")).toBe(SECOND);
    expect(returned.searchParams.get("installation_id")).toBe(String(INSTALLATION));
  });

  test("an installation removed during the callback's round trip is left untouched and the bind fails closed", async () => {
    // No row at all: the setup GET can only probe, and the callback is the only
    // chance to record it. The webhook lands DURING the callback's GitHub call —
    // the narrow window between its pre-check and its write.
    const db = await world({ scope: "shared", second: true, missingRow: true });
    let insertOnProbe = false;
    let afterWebhook = "";
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url === "https://github.com/login/oauth/access_token") return json({ access_token: "user-token" });
      if (url === "https://api.github.com/user") return json({ login: "alice", name: null, avatar_url: null, id: 1 });
      if (/\/app\/installations\/\d+$/.test(url)) {
        if (insertOnProbe) {
          // The `installation` webhook lands here, already retired: the row now
          // exists, is removed, and has never been bound.
          db.raw
            .prepare(
              `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, removed_at)
               VALUES (?, ?, ?, 'acme-org', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
            )
            .run(crypto.randomUUID(), APP, INSTALLATION);
          afterWebhook = written(db);
        }
        return json({ id: INSTALLATION, account: { login: "acme-org", type: "Organization" } });
      }
      if (/\/user\/memberships\/orgs\//.test(url)) return json({ state: "active", role: "admin" });
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    // The setup GET probes and writes nothing; the POST starts the step-up.
    const form = await formOf(db, "alice", SECOND);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM github_app_installations").get()).toEqual({ n: 0 });
    const started = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get("Location") ?? "").searchParams.get("state") ?? "";

    insertOnProbe = true;
    const callback = await worker.fetch(
      new Request(
        `https://worker.local/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
        {
          headers: {
            Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}; ${BIND_COOKIE}=${state}`,
          },
        },
      ),
      makeEnv(db),
    );
    expect(callback.status).toBe(404);
    // The refused claim wrote NOTHING: the webhook's removed row keeps its exact
    // seen_at, account_login, removed_at and null binding.
    expect(afterWebhook).not.toBe("");
    expect(written(db)).toBe(afterWebhook);
    expect(
      (db.raw
        .query("SELECT bound_workspace_id FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
        .get(APP, INSTALLATION) as { bound_workspace_id: string | null }).bound_workspace_id,
    ).toBeNull();
  });

  test("a bind refusal after the record compensates the inserted row, leaving all three tables identical", async () => {
    // No row at all, so the callback MUST insert before binding. The account is
    // proved, then the bind is refused because the App stops being claimable in
    // that window: the inserted row must not survive the refusal.
    const db = await world({ scope: "shared", second: true, missingRow: true });
    const emptyBefore = written(db);
    let unshareOnProbe = false;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url === "https://github.com/login/oauth/access_token") return json({ access_token: "user-token" });
      if (url === "https://api.github.com/user") return json({ login: "alice", name: null, avatar_url: null, id: 1 });
      if (/\/app\/installations\/\d+$/.test(url)) {
        // The owner unshares the App in this window: the bind's own guard refuses.
        if (unshareOnProbe) db.raw.run("UPDATE github_apps SET scope = 'owned', shared_at = NULL WHERE id = ?", [APP]);
        return json({ id: INSTALLATION, account: { login: "acme-org", type: "Organization" } });
      }
      if (/\/user\/memberships\/orgs\//.test(url)) return json({ state: "active", role: "admin" });
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const form = await formOf(db, "alice", SECOND);
    const started = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get("Location") ?? "").searchParams.get("state") ?? "";

    unshareOnProbe = true;
    const callback = await worker.fetch(
      new Request(
        `https://worker.local/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
        {
          headers: {
            Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}; ${BIND_COOKIE}=${state}`,
          },
        },
      ),
      makeEnv(db),
    );
    expect(callback.status).toBe(404);
    // The insert is compensated in the same batch: no installation row, no
    // install state, no chain row survives the refused claim.
    expect(written(db)).toBe(emptyBefore);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM github_app_installations").get()).toEqual({ n: 0 });
  });

  test("an installation already claimed elsewhere is never touched, even with a missing row elsewhere", async () => {
    // OWNER's App is shared; a DIFFERENT workspace already claimed this install.
    // alice manages OWNER and SECOND, so her claim must hit the 409 and leave the
    // existing row's binding and seen_at exactly as they were.
    const db = await world({ scope: "shared", second: true, boundTo: FOREIGN });
    const before = written(db);
    const res = await call(db, setupPath(INSTALLATION, SECOND), "alice");
    // The binding owns the installation in full, so the page reports it (200)
    // and offers nothing; the owner's row keeps its exact binding and seen_at.
    expect(res.status).toBe(200);
    expect(written(db)).toBe(before);
  });

  test("the route refuses and writes nothing when GitHub does not know the installation", async () => {
    const db = await world({ scope: "shared", second: true, missingRow: true });
    const before = written(db);
    const github = stubInstallationAccount("missing");
    const res = await call(db, setupPath(INSTALLATION, SECOND), "alice");
    expect(res.status).toBe(404);
    expect(github.calls).toContain(`https://api.github.com/app/installations/${INSTALLATION}`);
    // An unconfirmed installation is never written, so the three tables stay as
    // they were — the inferred upsert happens only after GitHub confirms it.
    expect(written(db)).toBe(before);
  });
});

/**
 * The repo-claim face. An App with a stored OAuth credential lists the
 * installation's repositories and asks GitHub, per repository, whether the
 * signed-in login administers it — the only pre-authorization source of that
 * fact. GitHub is stubbed at `fetch`; no live call is made.
 *
 * `admin` decides the permission answer for a repository (`true` = admin,
 * `false` = 200 with another permission, `"unknown"` = 500), `listing` what the
 * installation token's listing returns, and a `null` listing simulates an
 * unusable read.
 */
function stubRepos(
  options: {
    admin?: (repo: string) => boolean | "unknown";
    listing?: Array<{ id: number; name: string; owner: string }> | null;
    accessToken?: string | null;
  } = {},
): { calls: string[] } {
  const calls: string[] = [];
  const listing =
    options.listing === undefined
      ? [
          { id: 7001, name: "alpha", owner: "acme" },
          { id: 7002, name: "beta", owner: "acme" },
        ]
      : options.listing;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (/\/app\/installations\/\d+\/access_tokens$/.test(url)) {
      return options.accessToken === null
        ? json({ message: "Not Found" }, 404)
        : json({ token: "installation-token" }, 201);
    }
    if (url.startsWith("https://api.github.com/installation/repositories")) {
      // GitHub's own row shape: the repository's `id`, and the owner as an
      // object. A `null` listing stands for an unusable read.
      return listing === null
        ? json({ message: "boom" }, 502)
        : json({
            repositories: listing.map((repo) => ({
              id: repo.id,
              name: repo.name,
              owner: { login: repo.owner },
            })),
          });
    }
    if (/\/collaborators\/[^/]+\/permission$/.test(url)) {
      const repo = decodeURIComponent(url.split("/repos/")[1]!.split("/")[1]!);
      const answer = (options.admin ?? (() => true))(repo);
      if (answer === "unknown") return json({ message: "boom" }, 500);
      return json({ permission: answer ? "admin" : "read" });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
  return { calls };
}

describe("GET /setup/{appId}, App with a stored secret: the repo-claim face", () => {
  test("lists exactly the repositories the caller administers", async () => {
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    const before = written(db);
    const github = stubRepos({ admin: (repo) => repo === "alpha" });
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    // The repo face rides the same task shell, and the previewed rows carry the
    // state the page knows: every listed repository is claimable.
    expectTaskShell(html, t("en", "settings.claimPendingHeading"));
    expect(html).toContain(`<dt>${t("en", "settings.installationsAccount")}</dt><dd>acme-org</dd>`);
    expect(html).toContain(`class="pill accent">${t("en", "settings.installPending")}</span>`);
    expect(html).toContain(t("en", "settings.claimRepoListHeading"));
    expect(html).toContain(t("en", "settings.claimRepoWillClaim"));
    // The preview is an ELIGIBILITY statement, never a guarantee (F-005): the
    // callback decides what GitHub still grants, so the copy may not promise.
    expect(html).toContain("eligible to be claimed");
    expect(html).not.toContain("will be claimed");
    // Only the administered repository is offered as a claim.
    expect(html).toContain("acme/alpha");
    expect(html).not.toContain("acme/beta");
    // The page says what happens to a repository another workspace already holds.
    expect(html).toContain(t("en", "settings.claimRepoNote"));
    // The repo face describes eligibility on a SHARED installation — never the
    // legacy installation-wide exclusivity or the complete-refusal promise.
    expect(html).toContain(t("en", "settings.claimRepoEligibility"));
    expect(html).not.toContain(t("en", "settings.claimExclusive"));
    expect(html).not.toContain(t("en", "settings.claimConflict"));
    // Both candidates still get their own form.
    expect(html.match(/name="workspace"/g) ?? []).toHaveLength(2);
    // The listing and one probe per repository ran; the probe names the login.
    expect(github.calls).toContain(
      "https://api.github.com/repos/acme/alpha/collaborators/alice/permission",
    );
    expect(github.calls).toContain(
      "https://api.github.com/repos/acme/beta/collaborators/alice/permission",
    );
    // A GET is still not a claim.
    expect(written(db)).toBe(before);
  });

  test("a user who administers nothing answers the no-admin notice, no form and no write", async () => {
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    const before = written(db);
    const github = stubRepos({ admin: () => false });
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimNoAdminTitle"));
    expect(html).toContain(t("en", "settings.claimNoAdmin", { account: "acme-org" }));
    // Nothing is offered and nothing is authorized.
    expect(html).not.toContain('name="workspace"');
    expect(res.headers.getSetCookie().some((v) => v.startsWith(`${INTENT_COOKIE}=`))).toBe(false);
    expect(github.calls.some((url) => url.includes("github.com/login/oauth"))).toBe(false);
    expect(written(db)).toBe(before);
  });

  test("an unknown probe answer keeps the workspace form and says no preview was possible", async () => {
    // The callback re-checks every admin bit, so an unconfirmed preview is not a
    // refusal: the form stays, nothing is listed, and the page says so.
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    const before = written(db);
    stubRepos({ admin: () => "unknown" });
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    // Never "you administer nothing", and never a list the callback cannot honour.
    expect(html).not.toContain(t("en", "settings.claimNoAdminTitle"));
    expect(html).toContain(t("en", "settings.claimProbeNoPreview"));
    // The no-preview story rides the shell's warn notice; the retry is the
    // secondary action beside the workspace forms.
    expect(html).toContain('class="task-notice warn"');
    expect(html).toContain(
      `class="btn btn-secondary" href="/setup/${APP}?installation_id=${INSTALLATION}">${t("en", "settings.claimProbeRetry")}</a>`,
    );
    expect(html).not.toContain("acme/alpha");
    // The workspace form survives, so the claim can still be started.
    expect(html.match(/name="workspace"/g) ?? []).toHaveLength(2);
    expect(res.headers.getSetCookie().some((v) => v.startsWith(`${INTENT_COOKIE}=`))).toBe(true);
    // And the POST from this page really starts the App-user authorization.
    const form = await formOf(db, "alice", SECOND);
    const started = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(started.status).toBe(302);
    expect(new URL(started.headers.get("Location") ?? "").searchParams.get("client_id")).toBe(APP_CLIENT_ID);
    expect(written(db)).toBe(before);
  });

  test("above the repository cap the page explains, lists nothing, and still starts the claim", async () => {
    // 201 repositories: beyond ADMIN_PROBE_MAX_REPOS, so nothing is probed — yet
    // the installation stays claimable, because the callback re-checks each
    // repository's admin bit with the user token.
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    const many = Array.from({ length: 201 }, (_, index) => ({
      id: 8000 + index,
      owner: "acme",
      name: `repo-${index}`,
    }));
    const github = stubRepos({ listing: many });
    const before = written(db);
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    // The explanation, and no repository name at all.
    expect(html).toContain(t("en", "settings.claimProbeNoPreview"));
    expect(html).not.toContain("acme/repo-0");
    expect(html).not.toContain("acme/repo-200");
    expect(html).not.toContain(t("en", "settings.claimNoAdminTitle"));
    // The workspace form is still there: one per candidate.
    expect(html.match(/name="workspace"/g) ?? []).toHaveLength(2);
    // Skipped entirely: not one permission read was made.
    expect(github.calls.some((url) => url.includes("/permission"))).toBe(false);
    // And a GET is still not a claim.
    expect(written(db)).toBe(before);

    // Submitting the offered form starts the App-user authorization.
    const form = await formOf(db, "alice", SECOND);
    expect(form.workspaces).toEqual([OWNER, SECOND]);
    const started = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(started.status).toBe(302);
    const location = new URL(started.headers.get("Location") ?? "");
    expect(location.searchParams.get("client_id")).toBe(APP_CLIENT_ID);
    expect(location.searchParams.get("redirect_uri")).toBe(
      "https://worker.local/dashboard/oauth/app-callback",
    );
    expect(started.headers.getSetCookie().some((v) => v.startsWith(`${APP_STATE_COOKIE}=`))).toBe(true);
  });

  test("a probe that outlives the budget keeps the form instead of a retry-only page", async () => {
    // The installation has more repositories than ADMIN_PROBE_CONCURRENCY, and
    // every permission read hangs until its own signal aborts. The probe must
    // stop at the budget: no list, but the workspace form and the intent stay.
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    const calls: string[] = [];
    const signals: AbortSignal[] = [];
    // Record what each request was told to wait for: the budget must reach
    // `AbortSignal.timeout` as a real, bounded number.
    const requested: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = (ms: number) => {
      // Each entry lines up with the fetch that follows it; the setup phase's own
      // two fetches (token mint, listing) come first and are skipped below.
      requested.push(ms);
      return realTimeout(ms);
    };
    const repositories = Array.from({ length: 12 }, (_, index) => ({
      id: 7000 + index,
      name: `repo-${index}`,
      owner: "acme",
    }));
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (/\/app\/installations\/\d+\/access_tokens$/.test(url)) return json({ token: "installation-token" }, 201);
      if (url.startsWith("https://api.github.com/installation/repositories")) {
        // GitHub's own row shape: the owner is an object, the identity is `id`.
        return json({
          repositories: repositories.map((repo) => ({
            id: repo.id,
            name: repo.name,
            owner: { login: repo.owner },
          })),
        });
      }
      if (url.includes("/permission")) {
        // Hang until the caller's own AbortSignal fires: a probe that ignored the
        // budget would hang here forever.
        const signal = init?.signal ?? null;
        if (signal !== null) signals.push(signal);
        await new Promise<void>((resolve) => {
          if (signal === null) return resolve();
          signal.addEventListener("abort", () => resolve());
        });
        return json({ message: "timeout" }, 500);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const startedAt = Date.now();
    const res = await call(db, setupPath(), "alice");
    const elapsed = Date.now() - startedAt;
    (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = realTimeout;
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimProbeNoPreview"));
    expect(html).not.toContain("acme/repo-0");
    expect(html.match(/name="workspace"/g) ?? []).toHaveLength(2);
    // Every request carried a real timeout, none above the per-fetch ceiling.
    const probeTimeouts = requested.slice(-8);
    expect(probeTimeouts).toHaveLength(8);
    for (const ms of probeTimeouts) {
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(5_000);
    }
    // 8 in flight, never a 9th: the budget closed before the first batch finished.
    const probes = calls.filter((url) => url.includes("/permission"));
    expect(probes).toHaveLength(8);
    expect(probes.length).toBeLessThan(9);
    // The signals the probe handed to fetch really aborted (the budget cancelled
    // them), not merely that the page gave up waiting.
    expect(signals.length).toBe(8);
    expect(signals.filter((signal) => signal.aborted).length).toBeGreaterThan(0);
    // A 5s budget, measured against a hang: well inside 7s.
    expect(elapsed).toBeGreaterThanOrEqual(4_500);
    expect(elapsed).toBeLessThan(7_000);
  }, 20_000);

  test("later probes are handed the budget's remainder, not the per-fetch ceiling", async () => {
    // Twelve slow-but-resolving reads at concurrency 8: the second wave starts
    // with ~2s of the 5s budget spent, so what it is handed is visibly smaller
    // than the 5s ceiling — which only a passed-through remainder produces.
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    const requested: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = (ms: number) => {
      requested.push(ms);
      return realTimeout(ms);
    };
    const repositories = Array.from({ length: 12 }, (_, index) => ({
      id: 7000 + index,
      name: `repo-${index}`,
      owner: "acme",
    }));
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (/\/app\/installations\/\d+\/access_tokens$/.test(url)) return json({ token: "installation-token" }, 201);
      if (url.startsWith("https://api.github.com/installation/repositories")) {
        return json({
          repositories: repositories.map((repo) => ({
            id: repo.id,
            name: repo.name,
            owner: { login: repo.owner },
          })),
        });
      }
      if (url.includes("/permission")) {
        await new Promise((resolve) => setTimeout(resolve, 900));
        return json({ permission: "read" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const res = await call(db, setupPath(), "alice");
    (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = realTimeout;
    expect(res.status).toBe(200);
    // Twelve reads, none admin: the no-admin notice, not a retry.
    expect(await res.text()).toContain(t("en", "settings.claimNoAdminTitle"));

    // Two fetches precede the probes (token mint, listing): the probes follow.
    const probeTimeouts = requested.slice(2);
    expect(probeTimeouts).toHaveLength(12);
    expect(probeTimeouts[0]).toBeGreaterThan(4_900);
    // A later wave sees the budget already spent down.
    expect(Math.min(...probeTimeouts)).toBeLessThan(4_400);
    expect(Math.max(...probeTimeouts)).toBeLessThanOrEqual(5_000);
  }, 20_000);

  test("an unusable installation listing keeps the form and says no preview was possible", async () => {
    // An unreadable listing is not "you administer nothing": the callback can
    // still prove the admin bits, so the claim stays startable.
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    const before = written(db);
    stubRepos({ listing: null });
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimProbeNoPreview"));
    expect(html).not.toContain(t("en", "settings.claimNoAdminTitle"));
    expect(html.match(/name="workspace"/g) ?? []).toHaveLength(2);
    expect(written(db)).toBe(before);
  });

  test("repositories this workspace already claims answer the no-claimable notice, no form", async () => {
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    seedClaim(db, 7001, "alpha", OWNER);
    seedClaim(db, 7002, "beta", OWNER);
    const before = written(db);
    const github = stubRepos();
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimNoClaimableTitle"));
    expect(html).toContain(t("en", "settings.claimNoClaimable"));
    // No repository row, no claimable pill, no form and no intent: nothing is
    // offered that the claim would only re-report as already owned.
    expect(html).not.toContain("acme/alpha");
    expect(html).not.toContain("acme/beta");
    expect(html).not.toContain(`class="pill accent">${t("en", "settings.installPending")}`);
    expect(html).not.toContain('name="workspace"');
    expect(res.headers.getSetCookie().some((v) => v.startsWith(`${INTENT_COOKIE}=`))).toBe(false);
    expect(github.calls.some((url) => url.includes("github.com/login/oauth"))).toBe(false);
    expect(written(db)).toBe(before);
  });

  test("a mixed admin set previews only the repository no workspace claims", async () => {
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    seedClaim(db, 7001, "alpha", OWNER);
    stubRepos();
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("acme/beta");
    expect(html).not.toContain("acme/alpha");
    expect(html).not.toContain(t("en", "settings.claimNoClaimableTitle"));
    expect(html.match(/name="workspace"/g) ?? []).toHaveLength(2);
  });

  test("a repository another workspace claims is excluded too", async () => {
    // A claim is globally exclusive per repository, so another holder's row is
    // just as unavailable as this caller's own. FOREIGN is not one of alice's
    // candidates, so a read wrongly limited to candidate workspaces misses it.
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    seedClaim(db, 7001, "alpha", FOREIGN);
    const before = written(db);
    stubRepos();
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("acme/beta");
    expect(html).not.toContain("acme/alpha");
    expect(html).not.toContain(t("en", "settings.claimNoClaimableTitle"));
    expect(written(db)).toBe(before);
  });

  test("an unprobed face is not filtered against claims", async () => {
    // Without a complete probe there is no admin set to subtract from: the
    // form stays, and the callback decides.
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    seedClaim(db, 7001, "alpha", OWNER);
    seedClaim(db, 7002, "beta", OWNER);
    stubRepos({ admin: () => "unknown" });
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimProbeNoPreview"));
    expect(html).not.toContain(t("en", "settings.claimNoClaimableTitle"));
    expect(html.match(/name="workspace"/g) ?? []).toHaveLength(2);
  });
});

describe("GET /setup/{appId}, App without a stored secret: the org-admin start unchanged", () => {
  test("the legacy face keeps the installation-wide copy the repo face dropped", () => {
    // F-005: the repo face is an eligibility preview in BOTH locales — the
    // exclusive/refusal statements belong to the legacy face alone.
    const en = t("en", "settings.claimRepoWillClaim");
    const zh = t("zh_CN", "settings.claimRepoWillClaim");
    expect(en).toContain("eligible");
    expect(en).not.toContain("will be claimed");
    expect(zh).toContain("具备认领资格");
    expect(zh).not.toContain("将认领到");
  });

  test("an existing repository claim changes nothing on the installation-wide start", async () => {
    // No per-repository probe or claim read runs on this face: it claims the
    // installation as a whole, so a claim row cannot filter it.
    const db = await world({ scope: "shared", second: true });
    seedClaim(db, 7001, "alpha", OWNER);
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimExclusive"));
    expect(html).not.toContain(t("en", "settings.claimNoClaimableTitle"));
    expect(html).not.toContain(t("en", "settings.claimRepoListHeading"));
    expect(html.match(/name="workspace"/g) ?? []).toHaveLength(2);
  });

  test("the POST mints the dashboard bind state and redirects to the dashboard's authorize URL", async () => {
    const db = await world({ scope: "shared", second: true });
    const form = await formOf(db, "alice", SECOND);
    const res = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location") ?? "");
    expect(location.origin).toBe("https://github.com");
    expect(location.pathname).toBe("/login/oauth/authorize");
    expect(location.searchParams.get("client_id")).toBe("oauth-client-id");
    expect(location.searchParams.get("scope")).toBe("read:user read:org");
    // The bind cookie, not the App user cookie.
    expect(res.headers.getSetCookie().some((v) => v.startsWith(`${BIND_COOKIE}=`))).toBe(true);
    expect(res.headers.getSetCookie().some((v) => v.startsWith(`${APP_STATE_COOKIE}=`))).toBe(false);
  });
});

describe("POST /setup/{appId}, App with a stored secret: the App user start", () => {
  test("mints the App user state against the APP's client id and redirects to its authorize URL", async () => {
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    // The GET's page needs a confirmed probe before it can hand out a form.
    stubRepos();
    const form = await formOf(db, "alice", SECOND);
    const res = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location") ?? "");
    expect(location.origin).toBe("https://github.com");
    expect(location.searchParams.get("client_id")).toBe(APP_CLIENT_ID);
    // An App user token's permissions come from the App, so no scope is asked.
    expect(location.searchParams.get("scope")).toBeNull();
    expect(location.searchParams.get("redirect_uri")).toBe(
      "https://worker.local/dashboard/oauth/app-callback",
    );

    // Both cookies: the App user state, then the intent's expiry (one-time use).
    const cookies = res.headers.getSetCookie();
    const stateCookie = cookies.filter((v) => v.startsWith(`${APP_STATE_COOKIE}=`));
    expect(stateCookie).toHaveLength(1);
    expect(cookies.filter((v) => v.startsWith(`${INTENT_COOKIE}=`))[0]).toContain("Max-Age=0");
    expect(cookies.some((v) => v.startsWith(`${BIND_COOKIE}=`))).toBe(false);

    // The signed state carries the result page as its landing.
    const state = location.searchParams.get("state") ?? "";
    const decoded = JSON.parse((await verifyValue(state, SESSION_SECRET)) ?? "{}") as Record<string, unknown>;
    expect(decoded.kind).toBe("app-user");
    expect(decoded.appId).toBe(APP);
    expect(decoded.githubAppId).toBe(GITHUB_APP_ID);
    expect(decoded.installationId).toBe(INSTALLATION);
    expect(decoded.workspaceId).toBe(SECOND);
    expect(decoded.login).toBe("alice");
    expect(decoded.returnTo).toBe(
      `/setup/${APP}/result?installation_id=${INSTALLATION}&workspace=${SECOND}`,
    );
  });

  test("a secret with a NULL client id answers the incomplete notice on the GET, with no GitHub call", async () => {
    const db = await world({ scope: "shared", second: true, clientSecret: true, clientId: null });
    const before = written(db);
    const github = stubRepos();
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimCredentialIncompleteTitle"));
    // The notice face HTML-escapes its copy; it must reach the reader intact.
    expect(html.replaceAll("&#39;", "'")).toContain(t("en", "settings.claimCredentialIncomplete"));
    // Nothing to submit: no form and no intent cookie, so no claim can start.
    expect(html).not.toContain('name="workspace"');
    expect(res.headers.getSetCookie().some((v) => v.startsWith(`${INTENT_COOKIE}=`))).toBe(false);
    // The preflight answers before any GitHub call — not even the App JWT probe.
    expect(github.calls).toEqual([]);
    expect(written(db)).toBe(before);
  });

  test("a secret with a NULL client id answers 409 on the POST and starts no authorization", async () => {
    // The form is minted while the credential is still complete; the client id
    // is cleared afterwards, which is the App's own degraded state.
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    const github = stubRepos();
    const form = await formOf(db, "alice", SECOND);
    expect(form.intent).not.toBe("");
    db.raw.prepare("UPDATE github_apps SET client_id = NULL WHERE id = ?").run(APP);
    const before = written(db);
    // Only the calls the POST itself makes are asserted: the GET that minted
    // the form legitimately probed the installation.
    const callsBeforePost = github.calls.length;
    const res = await confirm(db, "alice", { ...form, workspace: SECOND });
    expect(res.status).toBe(409);
    expect(res.headers.get("Location")).toBeNull();
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimCredentialIncompleteTitle"));
    // No authorization was started, no GitHub call was made and nothing was written.
    expect(res.headers.getSetCookie().some((v) => v.startsWith(`${APP_STATE_COOKIE}=`))).toBe(false);
    expect(github.calls.slice(callsBeforePost)).toEqual([]);
    expect(written(db)).toBe(before);
  });
});

describe("GET /setup/{appId}/result", () => {
  const resultPath = (workspace = OWNER): string =>
    `/setup/${APP}/result?installation_id=${INSTALLATION}&workspace=${workspace}`;

  test("shows only the workspace's claims, plus one line that others exist", async () => {
    const db = await world({ scope: "shared", second: true, boundTo: null, clientSecret: true });
    seedClaim(db, 7001, "alpha", OWNER);
    seedClaim(db, 7002, "beta", SECOND);
    const before = written(db);
    // The skip line rides THIS attempt's counts: the callback that just
    // landed skipped one of beta's candidates.
    const res = await call(db, resultPath(OWNER), "alice", await attemptCookie({ claimed: 1, skipped: 1, workspaceId: OWNER }));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const html = await res.text();
    // The result face rides the same task shell, and the rows it lists are the
    // workspace's own claims: the owned pill marks each of them.
    expectTaskShell(html, t("en", "settings.claimResultHeading", { workspace: "Owner workspace" }));
    expect(html).toContain(`class="pill ok">${t("en", "settings.claimResultOwned")}</span>`);
    expect(html).toContain('class="btn btn-primary"');
    expect(html).toContain(
      t("en", "settings.claimResultHeading", { workspace: "Owner workspace" }),
    );
    expect(html).toContain(t("en", "settings.claimResultClaimed", { workspace: "Owner workspace" }));
    expect(html).toContain("acme/alpha");
    expect(html).toContain(t("en", "settings.claimResultSkipped"));
    // Another workspace's repository is never named, and the sentence carries no
    // count: it is the bare fact that this attempt skipped a conflict.
    expect(html).not.toContain("acme/beta");
    expect(html).not.toContain("Second workspace");
    const skippedNotice = t("en", "settings.claimResultSkipped");
    expect(skippedNotice).not.toMatch(/\d/);
    expect(html).toContain(skippedNotice);
    // Continue installation without dropping the claim result above.
    expect(html).toContain(`href="/dashboard/${OWNER}/apps?install=${GITHUB_APP_ID}"`);
    // The attempt cookie dies with the page that rendered it.
    expect(res.headers.getSetCookie().some((value) => value.startsWith(`${CLAIM_RESULT_COOKIE}=;`))).toBe(true);
    // Reads only.
    expect(written(db)).toBe(before);
  });

  test("without the attempt cookie the page renders the claim table alone", async () => {
    // The counts are the ONLY source of the skip line: a stale, expired or
    // foreign cookie — or none at all — must not invent a conflict. And a
    // receipt for ANOTHER installation or workspace is that visit's valid
    // receipt: a mismatching page renders the table but must NOT expire it.
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    seedClaim(db, 7001, "alpha", OWNER);
    seedClaim(db, 7002, "beta", SECOND);
    const res = await call(db, resultPath(OWNER), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("acme/alpha");
    expect(html).not.toContain(t("en", "settings.claimResultSkipped"));
    expect(res.headers.getSetCookie().some((value) => value.startsWith(`${CLAIM_RESULT_COOKIE}=;`))).toBe(false);
    // A cookie bound to ANOTHER workspace or installation is equally dead here.
    for (const foreign of [
      await attemptCookie({ claimed: 0, skipped: 3, workspaceId: SECOND }),
      await attemptCookie({ claimed: 0, skipped: 3, installationId: INSTALLATION + 1 }),
      await attemptCookie({ claimed: 0, skipped: 3, login: "bob" }),
    ]) {
      const mismatched = await call(db, resultPath(OWNER), "alice", foreign);
      expect(mismatched.status).toBe(200);
      expect(await mismatched.text()).not.toContain(t("en", "settings.claimResultSkipped"));
      expect(
        mismatched.headers.getSetCookie().some((value) => value.startsWith(`${CLAIM_RESULT_COOKIE}=;`)),
      ).toBe(false);
    }
  });

  test("a pre-existing claim is described as currently claimed, not as a per-visit result", async () => {
    // The page state is the claim table's, not this request's delta: a claim the
    // workspace already held before any visit reads exactly as one just written.
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    seedClaim(db, 7001, "alpha", OWNER);
    const res = await call(db, resultPath(OWNER), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimResultClaimed", { workspace: "Owner workspace" }));
    expect(html).toContain("acme/alpha");
    // No per-visit vocabulary anywhere on the page.
    for (const word of ["this time", "just claimed", "newly", "this visit"]) {
      expect(html.toLowerCase()).not.toContain(word);
    }
  });

  test("nothing claimed: says so without naming the repositories or the owner", async () => {
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    seedClaim(db, 7001, "alpha", SECOND);
    // THIS attempt claimed nothing and skipped the conflict: the ATTEMPT's own
    // empty verdict renders, not the installation's current emptiness.
    const res = await call(db, resultPath(OWNER), "alice", await attemptCookie({ claimed: 0, skipped: 1, workspaceId: OWNER }));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimResultAttemptNone", { workspace: "Owner workspace" }));
    expect(html).not.toContain(t("en", "settings.claimResultNone", { workspace: "Owner workspace" }));
    // The other workspace's repository and name stay out of the page.
    expect(html).not.toContain("acme/alpha");
    expect(html).not.toContain("Second workspace");
    expect(html).toContain(t("en", "settings.claimResultSkipped"));
    expect(html).not.toContain(t("en", "settings.claimResultClaimed", { workspace: "Owner workspace" }));
  });

  test("an older claim elsewhere plus an all-conflict attempt never contradict the page", async () => {
    // The workspace's earlier claim lives on ANOTHER installation; this page
    // is for the installation the all-conflict attempt ran against. The claim
    // table is empty here, so the attempt's own empty verdict renders — never
    // the current-emptiness line that would deny the page's own table.
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    seedClaim(db, 7001, "mine-earlier", OWNER, INSTALLATION + 1);
    const res = await call(db, resultPath(OWNER), "alice", await attemptCookie({ claimed: 0, skipped: 1, workspaceId: OWNER }));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimResultAttemptNone", { workspace: "Owner workspace" }));
    expect(html).not.toContain(t("en", "settings.claimResultNone", { workspace: "Owner workspace" }));
    expect(html).not.toContain(t("en", "settings.claimResultClaimed", { workspace: "Owner workspace" }));
    expect(html).toContain(t("en", "settings.claimResultSkipped"));
    // The earlier row is the other installation page's, not this one's.
    expect(html).not.toContain("acme/mine-earlier");
  });

  test("an installation with no claim at all says nothing is claimed", async () => {
    const db = await world({ scope: "shared", clientSecret: true });
    const res = await call(db, resultPath(OWNER), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(
      t("en", "settings.claimResultHeading", { workspace: "Owner workspace" }),
    );
    expect(html).toContain(t("en", "settings.claimResultNone", { workspace: "Owner workspace" }));
    // Nothing to skip, so the skipped label is absent.
    expect(html).not.toContain(t("en", "settings.claimResultSkipped"));
    expect(html).toContain(`href="/dashboard/${OWNER}/apps?install=${GITHUB_APP_ID}"`);
  });

  test("a foreign or unknown workspace answers 403, no read and no write", async () => {
    const db = await world({ scope: "shared", second: true, clientSecret: true });
    seedClaim(db, 7001, "alpha", FOREIGN);
    const before = written(db);
    for (const workspace of [FOREIGN, "ws-does-not-exist", ""]) {
      const res = await call(db, resultPath(workspace), "alice");
      expect(res.status, workspace).toBe(403);
      expect(await res.text()).toContain(t("en", "common.error.forbiddenTitle"));
    }
    expect(written(db)).toBe(before);
  });

  test("a signed-out visit bounces to login carrying the whole result path", async () => {
    const db = await world({ scope: "shared", clientSecret: true });
    const path = resultPath(OWNER);
    const res = await call(db, path, null);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location") ?? "", "https://worker.local");
    expect(location.pathname).toBe("/dashboard/login");
    expect(location.searchParams.get("return_to")).toBe(path);
  });

  test("a malformed installation_id answers 400 before any claim read", async () => {
    const db = await world({ scope: "shared", clientSecret: true });
    for (const bad of ["", "abc", "0", "-1"]) {
      const res = await call(db, `/setup/${APP}/result?installation_id=${bad}&workspace=${OWNER}`, "alice");
      expect(res.status, bad).toBe(400);
    }
  });

  test("a claim on another installation of this App still reports the skipped conflict", async () => {
    // GitHub moved the repository to another installation of the same App: the
    // owner's row keeps the old installation id, so no installation-scoped
    // read could see the conflict — but the attempt that just skipped it
    // carries the fact itself, in the cookie's counts. The page reports it
    // without naming the winner.
    const db = await world({ scope: "shared", clientSecret: true });
    seedClaim(db, 7009, "moved", SECOND, INSTALLATION + 1);
    const res = await call(db, resultPath(OWNER), "alice", await attemptCookie({ claimed: 0, skipped: 1, workspaceId: OWNER }));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.claimResultAttemptNone", { workspace: "Owner workspace" }));
    expect(html).not.toContain(t("en", "settings.claimResultNone", { workspace: "Owner workspace" }));
    expect(html).toContain(t("en", "settings.claimResultSkipped"));
    expect(html).not.toContain("acme/moved");
    expect(html).not.toContain("Second workspace");
  });

  test("the page lists only the requested installation's claims for the caller", async () => {
    // The claim table is THIS installation's: a repository the workspace
    // claimed through another installation is that page's row, not this one's.
    const db = await world({ scope: "shared", clientSecret: true });
    seedClaim(db, 7001, "alpha", OWNER);
    seedClaim(db, 7009, "elsewhere", OWNER, INSTALLATION + 1);
    const res = await call(db, resultPath(OWNER), "alice", await attemptCookie({ claimed: 1, skipped: 0, workspaceId: OWNER }));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("acme/alpha");
    expect(html).not.toContain("acme/elsewhere");
    // Nothing belongs to another workspace here, and this attempt skipped
    // nothing, so no skipped line.
    expect(html).not.toContain(t("en", "settings.claimResultSkipped"));
  });
});

/**
 * The probe's own request bound. `adminRepoProbe` hands each fetch what the
 * budget leaves; this checks that the remaining budget really reaches
 * `AbortSignal.timeout` and is clamped to the module's per-fetch ceiling, so
 * deleting the clamp (or dropping the argument) fails here rather than only
 * showing up as a slow page.
 */
describe("adminRepoProbe", () => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  afterEach(() => {
    (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = realTimeout;
    globalThis.fetch = originalFetch;
  });

  test("an exhausted budget answers no admin list at all, never a partial one", async () => {
    const repositories = Array.from({ length: 12 }, (_, index) => ({
      repo_id: 9000 + index,
      name: `repo-${index}`,
      owner: "acme",
    }));
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (!url.includes("/permission")) throw new Error(`unexpected fetch: ${url}`);
      // `repo-0` answers admin at once; every other read hangs until its signal
      // aborts. The verdict cannot vouch for the rest, so nothing may be listed.
      if (url.includes("/repo-0/")) return json({ permission: "admin" });
      const signal = init?.signal ?? null;
      await new Promise<void>((resolve) => {
        if (signal === null) return resolve();
        signal.addEventListener("abort", () => resolve());
      });
      return json({ message: "timeout" }, 500);
    }) as unknown as typeof fetch;

    const startedAt = Date.now();
    expect(await adminRepoProbe("tok", "alice", repositories)).toEqual({
      admin: [],
      complete: false,
    });
    // The walk stopped at the budget rather than the 12th repository.
    expect(Date.now() - startedAt).toBeLessThan(7_000);
  }, 20_000);

  test("above the cap answers an incomplete verdict without probing anything", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      calls.push(String(input));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const repositories = Array.from({ length: 201 }, (_, index) => ({
      repo_id: 9500 + index,
      name: `repo-${index}`,
      owner: "acme",
    }));
    expect(await adminRepoProbe("tok", "alice", repositories)).toEqual({
      admin: [],
      complete: false,
    });
    expect(calls).toEqual([]);
  });
});

describe("probeRepoAdmin's timeout", () => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  afterEach(() => {
    (AbortSignal as { timeout: typeof realTimeout }).timeout = realTimeout;
    globalThis.fetch = originalFetch;
  });

  test("the caller's remaining budget reaches AbortSignal.timeout, clamped to the ceiling", async () => {
    const requested: number[] = [];
    // A 1ms timeout: the fetch below hangs, so every call returns "unknown" at
    // once instead of waiting out the real budget.
    (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = (ms: number) => {
      requested.push(ms);
      return realTimeout(1);
    };
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const signal = init?.signal ?? null;
      await new Promise<void>((resolve) => {
        if (signal === null) return resolve();
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve());
      });
      return new Response(JSON.stringify({ message: "timeout" }), { status: 500 });
    }) as unknown as typeof fetch;

    // Under the ceiling: passed through untouched.
    expect(await probeRepoAdmin("tok", "acme", "alpha", "alice", 1_500)).toBe("unknown");
    // Above it: clamped to the 5s per-fetch ceiling.
    expect(await probeRepoAdmin("tok", "acme", "beta", "alice", 60_000)).toBe("unknown");
    // No argument: the ceiling itself.
    expect(await probeRepoAdmin("tok", "acme", "gamma", "alice")).toBe("unknown");

    expect(requested).toEqual([1_500, 5_000, 5_000]);
  });

  test("a spent budget aborts immediately instead of waiting the default", async () => {
    const requested: number[] = [];
    (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = (ms: number) => {
      requested.push(ms);
      return realTimeout(ms);
    };
    const startedAt = Date.now();
    // Zero and negative budgets clamp to the smallest timeout rather than 0
    // (which would throw) or the 5s default.
    expect(await probeRepoAdmin("tok", "acme", "alpha", "alice", 0)).toBe("unknown");
    expect(await probeRepoAdmin("tok", "acme", "beta", "alice", -10)).toBe("unknown");
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(requested).toEqual([1, 1]);
  });
});
