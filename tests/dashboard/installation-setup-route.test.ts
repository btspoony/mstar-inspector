/**
 * The GitHub setup URL is App-level: one GitHub App has ONE setup URL, and
 * every consumer that installs a shared App is sent to it. The route therefore
 * cannot name a workspace in its path — it resolves the receiving workspace
 * from the signed-in manager, offering a chooser when several qualify. GitHub
 * supplies an untrusted `installation_id`; the route decides and hands the
 * INSTALL to the existing step-up, so nothing is written here and
 * `completeInstallationBind` / `attachInstallations` stay the only writers.
 *
 * Install-only contract: the page confirms the App, the GitHub account and the
 * workspace, then attaches. There is no repository preview, no claim table and
 * no result page.
 */
import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createSecretbox } from "../../src/dashboard/secretbox";
import {
  SESSION_COOKIE,
  createSessionValue,
  verifyValue,
} from "../../src/dashboard/session";
import { t } from "../../src/i18n";
import { ensureBillingCatalogSnapshot } from "../../src/store/billing-catalog";
import { createMigratedTestD1, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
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
/** The APP's stored OAuth client id — what the App-user authorization starts with. */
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

function makeEnv(db: TestD1, mode: "saas" | "self-hosted" = "self-hosted"): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: mode,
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
    /** A stored OAuth credential: the App-user authorization's precondition. */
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
    /** The App stores an OAuth credential (the App-user authorization's precondition). */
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

function seedStagingTerms(db: TestD1, now: Date): void {
  const effective = new Date(now.getTime() - 60_000).toISOString();
  const row = db.raw.query("SELECT MAX(version) AS v FROM quota_profiles").get() as { v: number };
  db.raw
    .prepare(
      `INSERT INTO quota_profiles
         (id, version, effective_from, base_quick, base_standard, base_deep,
          rp_per_credit, byok_rate_bps, notes, created_at, created_by)
       VALUES ('quota-staging', ?, ?, 50, 100, 400, 100, 800, 'fixture', ?, 'fixture')`,
    )
    .run(row.v + 1, effective, effective);
  db.raw.run(
    `INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES
       ('quota-staging', 'free', 1000), ('quota-staging', 'pro', 10000), ('quota-staging', 'unlimited', NULL)`,
  );
}

async function call(
  db: TestD1,
  path: string,
  login: string | null,
  extraCookie = "",
  env: Env = makeEnv(db),
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (login !== null || extraCookie !== "") {
    const cookies = [login === null ? "" : `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`, extraCookie]
      .filter((value) => value !== "")
      .join("; ");
    headers.Cookie = cookies;
  }
  return worker.fetch(new Request(`https://worker.local${path}`, { headers }), env);
}

const setupPath = (installationId: number | string = INSTALLATION, workspace?: string): string =>
  `/setup/${APP}?installation_id=${installationId}${workspace === undefined ? "" : `&workspace=${workspace}`}`;

/**
 * Every table a refused setup visit must leave untouched. The route only
 * reads; the bind is `completeInstallationBind`'s write, so a refusal that
 * changed any of these is a regression the count alone would hide. The
 * retired claim table is snapshotted with the rest: setup neither reads it nor
 * deletes it.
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
    workspaceInstallations: db.raw
      .query(
        "SELECT app_id, installation_id, workspace_id FROM workspace_installations ORDER BY app_id, installation_id, workspace_id",
      )
      .all(),
    targets: db.raw
      .query("SELECT workspace_id, app_id, repo_id, deleted_at FROM review_targets ORDER BY workspace_id, app_id, repo_id")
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

describe("GET /api/apps/:appId/installation-setup carries review_estimates", () => {
  test("a commercial plan reads live terms and Credits into the setup payload", async () => {
    const db = await world();
    const now = new Date();
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
         VALUES (?, 'pro', 'active', datetime('now'), datetime('now'), '2099-01-01T00:00:00.000Z')`,
      )
      .run(OWNER);
    seedStagingTerms(db, now);
    await ensureBillingCatalogSnapshot(db, "pro", now.toISOString(), now);
    db.raw
      .prepare(
        `INSERT INTO billing_credit_lots
           (id, workspace_id, source, granted_micros, remaining_micros, expires_at, sequence, catalog_version_id, source_ref, created_at)
         VALUES ('lot-setup', ?, 'subscription', 100000000, 100000000, NULL, 1, NULL, NULL, ?)`,
      )
      .run(OWNER, new Date(now.getTime() - 1000).toISOString());

    const res = await call(
      db,
      `/dashboard/${OWNER}/api/apps/${GITHUB_APP_ID}/installation-setup`,
      "alice",
      "",
      makeEnv(db, "saas"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { review_estimates: unknown };
    expect(body.review_estimates).toMatchObject({
      byokRateBps: 800,
      shared: { standard: { costMicros: 1_000_000, reviews: 100 } },
      byok: { standard: { costMicros: 80_000, reviews: 1_250 } },
    });
  });

  test("a gated Free owner still sees the shared bot row, marked ineligible", async () => {
    const db = await world();
    db.raw
      .prepare("UPDATE users SET github_created_at = ? WHERE github_login = 'alice'")
      .run(new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString());
    db.raw
      .prepare(
        `INSERT INTO review_bots (id, workspace_id, name, multiplier, scope, shared_at, deleted_at,
                                  created_at, updated_at)
         VALUES ('shared-setup-bot', ?, 'shared-setup-bot', 2, 'shared', ?, NULL, ?, ?)`,
      )
      .run(
        SECOND,
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
      );

    const res = await call(
      db,
      `/dashboard/${OWNER}/api/apps/${GITHUB_APP_ID}/installation-setup`,
      "alice",
      "",
      makeEnv(db, "saas"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      shared_bot_allowed: boolean;
      bots: Array<{ id: string; eligible: boolean }>;
    };
    expect(body.shared_bot_allowed).toBe(false);
    expect(Object.fromEntries(body.bots.map((bot) => [bot.id, bot.eligible]))).toEqual({
      [APP]: true,
      "shared-setup-bot": false,
    });
  });
});

describe("GET /setup/{appId}", () => {
  test("bounces to sign-in with the whole setup query and writes nothing", async () => {
    const db = await world();
    const before = written(db);
    const res = await call(db, setupPath(INSTALLATION, OWNER), null);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `/dashboard/login?return_to=${encodeURIComponent(setupPath(INSTALLATION, OWNER))}`,
    );
    expect(written(db)).toBe(before);
  });

  test("404s an unknown or retired App", async () => {
    const db = await world({ deleted: true });
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(404);
  });

  test("400s a malformed installation id", async () => {
    const db = await world();
    const res = await call(db, setupPath("not-a-number"), "alice");
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(t("en", "common.oauth.bindUnavailable"));
  });

  test("403s a caller who manages no candidate workspace", async () => {
    const db = await world();
    const before = written(db);
    const res = await call(db, setupPath(), "bob");
    expect(res.status).toBe(403);
    expect(written(db)).toBe(before);
  });

  test("403s a preselected workspace the caller does not manage", async () => {
    const db = await world();
    const res = await call(db, setupPath(INSTALLATION, FOREIGN), "alice");
    expect(res.status).toBe(403);
  });

  test("renders the install confirmation alone: account, id, workspace forms, no claim surface", async () => {
    const db = await world();
    const before = written(db);
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expectTaskShell(html, t("en", "settings.setupConfirmHeading"));
    expect(html).toContain(t("en", "settings.setupConfirmLede"));
    expect(html).toContain("acme-org");
    expect(html).toContain(String(INSTALLATION));
    expect(html).toContain(`name="workspace" value="${OWNER}"`);
    expect(html).toContain(`name="intent" value="`);
    expect(html).toContain(t("en", "settings.setupAttachAction"));
    // A secret-less App binds installation-wide: the page says so.
    expect(html).toContain("binds as a whole to the account");
    // No repository preview, claim table, claim CTA or result copy.
    expect(html).not.toContain('class="repo"');
    expect(html).not.toContain("data-slot=\"claim");
    expect(html).not.toContain("Claim");
    expect(written(db)).toBe(before);
  });

  test("a pre-existing legacy claim row neither shapes the page nor is removed", async () => {
    const db = await world();
    const alice = db.raw.query("SELECT id FROM users WHERE github_login = 'alice'").get() as { id: string };
    db.raw
      .prepare(
        `INSERT INTO installation_repo_claims
           (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
         VALUES (?, ?, 7001, ?, 'acme', 'legacy', ?, '2026-01-01T00:00:00.000Z')`,
      )
      .run(APP, INSTALLATION, OWNER, alice.id);
    const before = written(db);
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expectTaskShell(html, t("en", "settings.setupConfirmHeading"));
    expect(html).toContain(`name="workspace" value="${OWNER}"`);
    expect(written(db)).toBe(before);
  });

  test("a secret App's confirmation carries no installation-wide notice", async () => {
    const db = await world({ clientSecret: true });
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("binds as a whole to the account");
    expect(html).toContain(t("en", "settings.setupConfirmHeading"));
  });

  test("answers the owner of a live legacy binding with the continuation, no form", async () => {
    const db = await world({ boundTo: OWNER });
    const before = written(db);
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expectTaskShell(html, t("en", "settings.setupBoundTitle"));
    expect(html).toContain(t("en", "settings.setupBound", { workspace: "Owner workspace" }));
    expect(html).toContain(`/dashboard/${OWNER}/apps?install=${GITHUB_APP_ID}`);
    expect(html).toContain(t("en", "settings.installContinue"));
    expect(html).not.toContain('name="intent"');
    expect(written(db)).toBe(before);
  });

  test("never names another workspace that owns a live legacy binding", async () => {
    const db = await world({ boundTo: FOREIGN });
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t("en", "settings.setupBoundOther"));
    expect(html).not.toContain("Foreign workspace");
    expect(html).not.toContain('name="intent"');
  });

  test("409s a stored secret without a client id, before any GitHub call", async () => {
    const db = await world({ clientSecret: true, clientId: null });
    const github = stubInstallationAccount("reports");
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(t("en", "settings.setupCredentialsTitle"));
    expect(github.calls).toEqual([]);
  });

  test("404s a removed installation", async () => {
    const db = await world({ removed: true });
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(404);
  });

  test("asks GitHub for the account when the webhook row is missing, and writes nothing", async () => {
    const db = await world({ missingRow: true });
    const before = written(db);
    const github = stubInstallationAccount("reports");
    const res = await call(db, setupPath(), "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("acme-org");
    expect(github.calls.some((url) => url.endsWith(`/app/installations/${INSTALLATION}`))).toBe(true);
    expect(written(db)).toBe(before);
  });
});

describe("POST /setup/{appId}", () => {
  test("refuses without the intent cookie, writing nothing", async () => {
    const db = await world({ clientSecret: true });
    const form = await formOf(db, "alice");
    const before = written(db);
    const res = await worker.fetch(
      new Request(`https://worker.local/setup/${APP}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}`,
        },
        body: new URLSearchParams({
          installation_id: form.installationId,
          workspace: OWNER,
          intent: form.intent,
        }).toString(),
        redirect: "manual",
      }),
      makeEnv(db),
    );
    expect(res.status).toBe(403);
    expect(written(db)).toBe(before);
  });

  test("refuses a workspace the caller no longer manages, with the unavailable notice", async () => {
    const db = await world({ clientSecret: true });
    const form = await formOf(db, "alice");
    const before = written(db);
    const res = await confirm(db, "alice", { ...form, workspace: FOREIGN });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(t("en", "settings.setupCandidateGoneTitle"));
    expect(written(db)).toBe(before);
  });

  test("a secret-less App starts the org-admin bind and writes no installation, claim or target", async () => {
    const db = await world();
    const form = await formOf(db, "alice");
    const before = written(db);
    const res = await confirm(db, "alice", { ...form, workspace: OWNER });
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location.startsWith("https://github.com/login/oauth/authorize")).toBe(true);
    expect(location).toContain("client_id=oauth-client-id");
    expect(res.headers.getSetCookie().some((value) => value.startsWith(`${BIND_COOKIE}=`))).toBe(true);
    expect(written(db)).toBe(before);
  });

  test("a secret App starts the App-user attach authorization and writes nothing", async () => {
    const db = await world({ clientSecret: true });
    const form = await formOf(db, "alice");
    const before = written(db);
    const res = await confirm(db, "alice", { ...form, workspace: OWNER });
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location.startsWith("https://github.com/login/oauth/authorize")).toBe(true);
    expect(location).toContain(`client_id=${APP_CLIENT_ID}`);
    const stateCookie = res.headers.getSetCookie().find((value) => value.startsWith(`${APP_STATE_COOKIE}=`)) ?? "";
    const raw = await verifyValue(stateCookie.split(";")[0]!.slice(APP_STATE_COOKIE.length + 1), SESSION_SECRET);
    expect(raw).not.toBeNull();
    const payload = JSON.parse(raw!) as Record<string, unknown>;
    expect(payload).toMatchObject({
      kind: "app-user",
      login: "alice",
      workspaceId: OWNER,
      appId: APP,
      intent: "attach",
      installationId: INSTALLATION,
    });
    expect(written(db)).toBe(before);
  });

  test("refuses a stored secret without a client id", async () => {
    const db = await world({ clientSecret: true, clientId: null });
    const before = written(db);
    const res = await worker.fetch(
      new Request(`https://worker.local/setup/${APP}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}`,
        },
        body: new URLSearchParams({ installation_id: String(INSTALLATION), workspace: OWNER, intent: "x" }).toString(),
        redirect: "manual",
      }),
      makeEnv(db),
    );
    expect(res.status).toBe(403);
    expect(written(db)).toBe(before);
  });
});
