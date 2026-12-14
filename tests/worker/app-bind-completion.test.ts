/**
 * QC F2-6 / F2-8: the bind completes, and the installation-only manager can
 * open the App it still mounts.
 *
 * F2-6 — the start route admits a pending shared App precisely when the
 * requesting workspace holds no install state and no target; that is what a
 * FIRST bind is. The callback must therefore resolve by the SIGNED identity
 * (App + installation), never through the relation-scoped lookup that answers
 * "may you see it" — the bind is what creates that relation.
 *
 * F2-8 — once the owner stops sharing, an installation-only manager reads a
 * blocked App with ZERO targets. The worker states it as `target_id: null` +
 * `targets_many: false`; the parser must accept that as its own face rather
 * than folding it into the several-targets one.
 */
import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue, signValue, verifyValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import { parseSettings, type SettingsPayload } from "../../src/spa/pages/data";
import { createMigratedTestD1, seedDefaultMemberships, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";
import { t } from "../../src/i18n";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "f2", "bind", "session", "secret", "32b"].join("-");
const TEST_KEY = Buffer.alloc(32, 11).toString("base64");
const BIND_COOKIE = "__Host-mstar-bind-state";
const OWNER_WS = "ws-provider";
const CALLER_WS = "default";
const APP_ROW = "app-f2-shared";
const GITHUB_APP_ID = 9701;
const INSTALLATION = 5151;

function makeEnv(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} } as unknown as Env["IDEMPOTENCY_KV"],
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as unknown as Env;
}

async function headers(login: string, extraCookie = ""): Promise<Record<string, string>> {
  const cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  return { Cookie: extraCookie ? `${cookie}; ${extraCookie}` : cookie, Accept: "application/json" };
}

const call = async (db: TestD1, path: string, init: RequestInit): Promise<Response> =>
  await worker.fetch(new Request(`https://worker.local${path}`, init), makeEnv(db));

/**
 * A SHARED App of another workspace, installed on the caller's account but
 * never bound: no `app_installations` row, no target, no chain. Exactly the
 * state the start route admits and the old callback could not finish.
 */
async function orphanWorld(): Promise<TestD1> {
  const db = createMigratedTestD1();
  await createUser(db, { login: "alice", role: "member" });
  seedDefaultMemberships(db, { alice: "owner" });
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', datetime('now'))")
    .run(OWNER_WS, OWNER_WS, OWNER_WS);
  const box = createSecretbox(TEST_KEY);
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, scope, shared_at, created_at, updated_at)
       VALUES (?, 'f2-app', ?, 'f2-app', ?, 'enc', 'x', 'active', 'shared', datetime('now'), datetime('now'), datetime('now'))`,
    )
    .run(
      APP_ROW,
      GITHUB_APP_ID,
      await box.encryptSecret(await testAppPem(), `github_apps.private_key_enc:${APP_ROW}`),
    );
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(APP_ROW, OWNER_WS);
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, scope, shared_at, multiplier, created_at, updated_at)
       VALUES (?, ?, 'f2-app', 'shared', datetime('now'), 1, datetime('now'), datetime('now'))`,
    )
    .run(APP_ROW, OWNER_WS);
  await createReviewBotsStore(db).upsertInstallation({
    appId: APP_ROW,
    installationId: INSTALLATION,
    accountLogin: "acme-org",
    authoritative: true,
  });
  return db;
}

/** The `users.id` the bind write re-checks; alice owns `default` in every world here. */
const ALICE_ID = (db: TestD1): string => seedWorkspaceMember(db, CALLER_WS, "alice", "owner");

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

/**
 * GitHub answering the callback. `adminOf` drives the org-membership read;
 * `membershipStatus` lets a case model a token WITHOUT `read:org` (403) or an
 * org that hides the membership (404); `userInstallationIds` is the answer to
 * `GET /user/installations`, GitHub's own "associated with this user" proof.
 */
function stubGithub(
  options: {
    org?: string;
    adminOf?: string[];
    user?: string;
    membershipStatus?: 200 | 403 | 404;
    /** A PROVEN role answer: `member` must never be treated as unknown. */
    membershipRole?: "admin" | "member";
    userInstallationIds?: number[];
    accountType?: "Organization" | "User";
  } = {},
): void {
  const org = options.org ?? "acme-org";
  const adminOf = options.adminOf ?? [org];
  const user = options.user ?? "alice";
  const membershipStatus = options.membershipStatus ?? 200;
  const accountType = options.accountType ?? "Organization";
  const userInstallationIds = options.userInstallationIds ?? [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url === "https://github.com/login/oauth/access_token") return json({ access_token: "user-token" });
    if (url === "https://api.github.com/user") return json({ login: user, name: null, avatar_url: null, id: 1 });
    if (/\/app\/installations\/\d+\/access_tokens$/.test(url)) return json({ token: "tok" }, 201);
    if (/\/app\/installations\/\d+$/.test(url)) {
      return json({ id: INSTALLATION, account: { login: org, type: accountType } });
    }
    if (/^https:\/\/api\.github\.com\/user\/installations(\?|$)/.test(url)) {
      return json({ installations: userInstallationIds.map((id) => ({ id })) });
    }
    const membership = /^https:\/\/api\.github\.com\/user\/memberships\/orgs\/([^/]+)$/.exec(url);
    if (membership) {
      if (membershipStatus !== 200) return json({ message: "nope" }, membershipStatus);
      const target = decodeURIComponent(membership[1]!);
      return json({
        state: "active",
        role: options.membershipRole ?? (adminOf.includes(target) ? "admin" : "member"),
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
}

/** Run the bind start and its OAuth callback as the signed-in user. */
async function bindThroughOAuth(
  db: TestD1,
  workspace: string,
  installationId: number,
): Promise<{ started: Response; callback: Response }> {
  const started = await call(db, `/dashboard/${workspace}/api/apps/${GITHUB_APP_ID}/bind-installation`, {
    method: "POST",
    headers: { ...(await headers("alice")), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ installationId: String(installationId) }).toString(),
  });
  const body = (await started.clone().json()) as { authorize_url?: string };
  const state = body.authorize_url === undefined ? "" : new URL(body.authorize_url).searchParams.get("state")!;
  const callback = await call(
    db,
    `/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
    {
      method: "GET",
      headers: await headers("alice", `${BIND_COOKIE}=${state}`),
      redirect: "manual",
    },
  );
  return { started, callback };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const boundTo = (db: TestD1): string | null =>
  (
    db.raw
      .query("SELECT bound_workspace_id FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
      .get(APP_ROW, INSTALLATION) as { bound_workspace_id: string | null }
  ).bound_workspace_id;

/** The GitHub answers `GET /setup` needs on the repo-claim face: the installation's listing and the per-repository probe. */
function stubSetupListings(repositories: Array<{ id: number; name: string }>): void {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (/\/app\/installations\/\d+\/access_tokens$/.test(url)) return json({ token: "tok" }, 201);
    if (/^https:\/\/api\.github\.com\/installation\/repositories\?/.test(url)) {
      return json({
        repositories: repositories.map((repo) => ({ id: repo.id, name: repo.name, owner: { login: "acme-org" } })),
      });
    }
    if (/\/collaborators\/[^/]+\/permission$/.test(url)) return json({ permission: "admin" });
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
}

/**
 * The state the START route signs. Every field is validated by the callback's
 * reader, so an absent installation identity would make the whole flow
 * impossible — the signed state is where the identity lives.
 */
async function signedStateOf(started: Response): Promise<Record<string, unknown>> {
  const body: unknown = await started.json();
  const authorizeUrl = isRecord(body) && typeof body.authorize_url === "string" ? body.authorize_url : null;
  expect(authorizeUrl).not.toBeNull();
  const raw = new URL(authorizeUrl!).searchParams.get("state")!;
  const decoded = await verifyValue(raw, SESSION_SECRET);
  expect(decoded).not.toBeNull();
  return JSON.parse(decoded!) as Record<string, unknown>;
}

describe("F2-6 — the signed state carries the App AND the installation", () => {
  test("both identities ride the signed state", async () => {
    const db = await orphanWorld();
    stubGithub();
    const started = await call(db, `/dashboard/${CALLER_WS}/api/apps/${GITHUB_APP_ID}/bind-installation`, {
      method: "POST",
      headers: { ...(await headers("alice")), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ installationId: String(INSTALLATION) }).toString(),
    });
    const state = await signedStateOf(started);
    expect(state.botId).toBe(APP_ROW);
    expect(state.githubAppId).toBe(GITHUB_APP_ID);
    expect(state.installationId).toBe(INSTALLATION);
    expect(state.workspaceId).toBe(CALLER_WS);
  });
});

describe("F2-6 — a first bind FINISHES", () => {
  test("pending shared App + matching state installs and binds", async () => {
    const db = await orphanWorld();
    stubGithub();
    const { started, callback } = await bindThroughOAuth(db, CALLER_WS, INSTALLATION);

    expect(started.status).toBe(200);
    expect(callback.status).toBe(302);
    expect(boundTo(db)).toBe(CALLER_WS);

    // …and the install state the bind is *for* now exists, so the App is in the
    // caller's installed list and its detail opens.
    const state = db.raw
      .query("SELECT 1 AS present FROM app_installations WHERE github_app_id = ? AND workspace_id = ?")
      .get(APP_ROW, CALLER_WS);
    expect(state).not.toBeNull();
  });

  test("a completed bind lands on the Apps installation continuation for the caller's workspace", async () => {
    const db = await orphanWorld();
    stubGithub();
    const { callback } = await bindThroughOAuth(db, CALLER_WS, INSTALLATION);
    expect(callback.status).toBe(302);
    const landing = callback.headers.get("Location");
    // The bind resolves the installation it just created, so the landing is the
    // workspace's Apps continuation carrying the numeric GitHub App id — the
    // App detail is not where a finished claim sends the caller.
    expect(landing).toBe(`/dashboard/${CALLER_WS}/apps?install=${GITHUB_APP_ID}`);
    // The App the bind just installed really opens for that caller, with the
    // roster and chain the continuation reads.
    const detail = await call(db, `/dashboard/${CALLER_WS}/api/apps/${GITHUB_APP_ID}`, {
      method: "GET",
      headers: await headers("alice"),
    });
    expect(detail.status).toBe(200);
    const body = (await detail.json()) as Record<string, unknown>;
    expect(body.viewer_relation).toBe("installed");
  });

  test("a consumer's claim started while shared is refused when the owner unshares first", async () => {
    // Devin's stale-bind question: the step-up started against a SHARED App, and
    // the owner unshares between the start and the callback. `completeInstallationBind`
    // re-reads claimability with `getClaimableAppById`, so the consumer's bind is
    // refused — a manual claim cannot finish after an unshare.
    const db = await orphanWorld();
    stubGithub();
    const started = await call(db, `/dashboard/${CALLER_WS}/api/apps/${GITHUB_APP_ID}/bind-installation`, {
      method: "POST",
      headers: { ...(await headers("alice")), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ installationId: String(INSTALLATION) }).toString(),
    });
    expect(started.status).toBe(200);
    const state = new URL(((await started.json()) as { authorize_url: string }).authorize_url).searchParams.get(
      "state",
    )!;

    // The owner unshares during the OAuth round trip.
    db.raw.prepare("UPDATE review_bots SET scope = 'owned' WHERE id = ?").run(APP_ROW);
    db.raw.prepare("UPDATE github_apps SET scope = 'owned' WHERE id = ?").run(APP_ROW);

    const callback = await call(
      db,
      `/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
      { method: "GET", headers: await headers("alice", `${BIND_COOKIE}=${state}`), redirect: "manual" },
    );
    expect(callback.status).toBe(404);
    expect(boundTo(db)).toBeNull();
    expect(
      db.raw
        .query("SELECT 1 AS present FROM app_installations WHERE github_app_id = ? AND workspace_id = ?")
        .get(APP_ROW, CALLER_WS),
    ).toBeNull();
  });

  test("the OWNER's claim still lands when the App is not shared (ownership, not the switch)", async () => {
    // The counterpart: an owner claims its own App regardless of the shared
    // switch, so the same re-check must NOT block it.
    const db = await orphanWorld();
    stubGithub();
    // The caller's workspace OWNS the App from the start (not shared, association
    // in CALLER_WS), so the post route's `getBindableAppByGithubId` would refuse —
    // this test drives the step-up the setup route mints instead.
    db.raw.prepare("UPDATE app_workspaces SET workspace_id = ? WHERE app_id = ?").run(CALLER_WS, APP_ROW);
    db.raw.prepare("UPDATE review_bots SET workspace_id = ? WHERE id = ?").run(CALLER_WS, APP_ROW);
    db.raw.prepare("UPDATE review_bots SET scope = 'owned' WHERE id = ?").run(APP_ROW);
    db.raw.prepare("UPDATE github_apps SET scope = 'owned' WHERE id = ?").run(APP_ROW);
    db.raw.prepare("UPDATE github_app_installations SET bound_workspace_id = NULL WHERE app_id = ?").run(APP_ROW);

    // Mint the step-up directly: the POST bind route only admits a SHARED App,
    // and this App is owned — the setup route is the owner's path.
    const apps = createReviewBotsStore(db);
    const state = await signValue(
      JSON.stringify({
        kind: "installation-bind",
        nonce: "owner-claim",
        login: "alice",
        workspaceId: CALLER_WS,
        botId: APP_ROW,
        githubAppId: GITHUB_APP_ID,
        installationId: INSTALLATION,
        returnTo: `/dashboard/${CALLER_WS}/apps?install=${GITHUB_APP_ID}`,
        exp: Math.floor(Date.now() / 1000) + 600,
      }),
      SESSION_SECRET,
    );
    expect(await apps.getClaimableAppById(APP_ROW, GITHUB_APP_ID, CALLER_WS)).not.toBeNull();

    const callback = await call(db, `/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`, {
      method: "GET",
      headers: await headers("alice", `${BIND_COOKIE}=${state}`),
      redirect: "manual",
    });
    expect(callback.status).toBe(302);
    expect(boundTo(db)).toBe(CALLER_WS);
  });

  test("a mismatched GitHub account is refused and binds nothing", async () => {
    const db = await orphanWorld();
    // The installation belongs to `acme-org`, but alice administers only another org.
    stubGithub({ adminOf: ["other-org"] });
    const { callback } = await bindThroughOAuth(db, CALLER_WS, INSTALLATION);
    expect(callback.status).toBe(403);
    expect(boundTo(db)).toBeNull();
  });

  test("an org installation whose membership read is forbidden still binds when /user/installations lists it", async () => {
    // The production shape: the token cannot prove org admin (no `read:org`, or
    // the org restricts OAuth apps), but GitHub itself says the caller sees the
    // installation.
    const db = await orphanWorld();
    stubGithub({ membershipStatus: 403, userInstallationIds: [INSTALLATION] });
    const { callback } = await bindThroughOAuth(db, CALLER_WS, INSTALLATION);
    expect(callback.status).toBe(302);
    expect(boundTo(db)).toBe(CALLER_WS);
  });

  test("a PROVEN non-admin answer is still refused even when /user/installations lists the id", async () => {
    // The fallback compensates for an UNREADABLE read only. A real "member"
    // answer from GitHub is not something the association check may override.
    const db = await orphanWorld();
    stubGithub({ membershipStatus: 200, membershipRole: "member", userInstallationIds: [INSTALLATION] });
    const { callback } = await bindThroughOAuth(db, CALLER_WS, INSTALLATION);
    expect(callback.status).toBe(403);
    expect(boundTo(db)).toBeNull();
    const html = await callback.text();
    expect(html).toContain("acme-org");
    expect(html).not.toContain(t("en", "common.error.signInErrorTitle"));
  });

  test("a proven admin still binds without consulting /user/installations", async () => {
    const db = await orphanWorld();
    stubGithub({ membershipStatus: 200, membershipRole: "admin", userInstallationIds: [] });
    const { callback } = await bindThroughOAuth(db, CALLER_WS, INSTALLATION);
    expect(callback.status).toBe(302);
    expect(boundTo(db)).toBe(CALLER_WS);
  });

  test("the same fallback works when the membership read 404s", async () => {
    const db = await orphanWorld();
    stubGithub({ membershipStatus: 404, userInstallationIds: [INSTALLATION] });
    const { callback } = await bindThroughOAuth(db, CALLER_WS, INSTALLATION);
    expect(callback.status).toBe(302);
    expect(boundTo(db)).toBe(CALLER_WS);
  });

  test("an installation /user/installations does NOT list is refused with the account-admin copy", async () => {
    const db = await orphanWorld();
    stubGithub({ membershipStatus: 403, userInstallationIds: [999] });
    const { callback } = await bindThroughOAuth(db, CALLER_WS, INSTALLATION);
    expect(callback.status).toBe(403);
    expect(boundTo(db)).toBeNull();
    const html = await callback.text();
    // It names the installation's account, and is NOT the sign-in-failed page.
    expect(html).toContain("acme-org");
    expect(html).not.toContain(t("en", "common.error.signInErrorTitle"));
  });

  test("a User installation still proves by login match alone, with no org read", async () => {
    const db = await orphanWorld();
    // Account is the user's own account: `alice` administers it by definition.
    stubGithub({ accountType: "User", org: "alice" });
    const { callback } = await bindThroughOAuth(db, CALLER_WS, INSTALLATION);
    expect(callback.status).toBe(302);
    expect(boundTo(db)).toBe(CALLER_WS);
  });

  test("a state whose installation left the caller's pending list is refused", async () => {
    const db = await orphanWorld();
    stubGithub();
    // The start route admits it, then the installation disappears before the
    // callback: the re-check must refuse, never bind a row that is gone.
    const started = await call(db, `/dashboard/${CALLER_WS}/api/apps/${GITHUB_APP_ID}/bind-installation`, {
      method: "POST",
      headers: { ...(await headers("alice")), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ installationId: String(INSTALLATION) }).toString(),
    });
    const state = new URL(((await started.json()) as { authorize_url: string }).authorize_url).searchParams.get(
      "state",
    )!;
    db.raw.prepare("UPDATE github_app_installations SET removed_at = datetime('now') WHERE app_id = ?").run(APP_ROW);
    const callback = await call(
      db,
      `/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
      { method: "GET", headers: await headers("alice", `${BIND_COOKIE}=${state}`), redirect: "manual" },
    );
    expect(callback.status).toBe(404);
    expect(boundTo(db)).toBeNull();
  });

  test("a foreign workspace's manager cannot finish another workspace's bind", async () => {
    const db = await orphanWorld();
    stubGithub();
    const started = await call(db, `/dashboard/${CALLER_WS}/api/apps/${GITHUB_APP_ID}/bind-installation`, {
      method: "POST",
      headers: { ...(await headers("alice")), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ installationId: String(INSTALLATION) }).toString(),
    });
    const state = new URL(((await started.json()) as { authorize_url: string }).authorize_url).searchParams.get(
      "state",
    )!;
    const callback = await call(
      db,
      `/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
      { method: "GET", headers: await headers("alice", `${BIND_COOKIE}=${state}`), redirect: "manual" },
    );
    expect(callback.status).toBe(302);
    expect(boundTo(db)).toBe(CALLER_WS);

    // Now the SAME signed state replayed from a workspace alice does not manage.
    await createUser(db, { login: "bob", role: "member" });
    db.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES ('ws-stranger', 'ws-stranger', 'Stranger', 'x', datetime('now'))")
      .run();
    const replay = await call(
      db,
      `/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
      { method: "GET", headers: await headers("bob", `${BIND_COOKIE}=${state}`), redirect: "manual" },
    );
    // The bind cookie is bound to alice's session, so bob's replay never starts.
    expect(replay.status).not.toBe(302);
  });
});

/**
 * The manual bind route and the repo-claim path must not overlap on one
 * installation (compass D9). `orphanWorld` seeds a SHARED, credential-less App
 * with a pending installation — the shape this route has always served.
 */
describe("mutual exclusion — the manual bind is not a repo claim's sibling", () => {
  const postBind = async (db: TestD1, githubAppId: number = GITHUB_APP_ID): Promise<Response> =>
    await call(db, `/dashboard/${CALLER_WS}/api/apps/${githubAppId}/bind-installation`, {
      method: "POST",
      headers: { ...(await headers("alice")), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ installationId: String(INSTALLATION) }).toString(),
    });

  const claimRow = (db: TestD1, workspaceId: string): void => {
    db.raw
      .prepare(
        `INSERT INTO installation_repo_claims
           (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
         VALUES (?, ?, 11, ?, 'acme-org', 'repo-11', ?, datetime('now'))`,
      )
      .run(APP_ROW, INSTALLATION, workspaceId, ALICE_ID(db));
  };

  test("a legacy claim row is ignored by the manual bind start and writes no binding", async () => {
    const db = await orphanWorld();
    claimRow(db, CALLER_WS);
    const before = boundTo(db);

    const res = await postBind(db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { authorize_url?: string };
    expect(body.authorize_url?.startsWith("https://github.com/login/oauth/authorize")).toBe(true);
    expect(boundTo(db)).toEqual(before);
    // The consumer's install state was NOT created by the start route.
    expect(
      db.raw
        .query("SELECT 1 AS present FROM app_installations WHERE github_app_id = ? AND workspace_id = ?")
        .get(APP_ROW, CALLER_WS),
    ).toBeNull();
    // The retired claim table is preserved, never rewritten.
    expect(
      (
        db.raw
          .query("SELECT COUNT(*) AS n FROM installation_repo_claims WHERE app_id = ?")
          .get(APP_ROW) as { n: number }
      ).n,
    ).toBe(1);
  });

  test("a credentialed App refuses the manual bind and points at the setup path", async () => {
    const db = await orphanWorld();
    db.raw
      .prepare("UPDATE github_apps SET client_id = 'Iv1.app', client_secret_enc = 'sealed' WHERE id = ?")
      .run(APP_ROW);

    const res = await postBind(db);
    expect(res.status).toBe(409);
    // The refusal names the recovery (QC wave E): the scoped setup page —
    // WITH the installation and the caller's workspace, because the setup GET
    // refuses a bare path (installation_id required) and pre-selects the
    // workspace it names.
    const body = (await res.json()) as { setup_path?: string };
    expect(body.setup_path).toBe(`/setup/${APP_ROW}?installation_id=${INSTALLATION}&workspace=${CALLER_WS}`);
    expect(boundTo(db)).toBeNull();

    // The handoff must be USABLE: GET the returned path as the same caller and
    // the setup workspace form renders.
    stubSetupListings([{ id: 7001, name: "alpha" }]);
    const page = await call(db, body.setup_path ?? "", { headers: await headers("alice"), redirect: "manual" });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`name="installation_id" value="${INSTALLATION}"`);
    expect(html).toContain(`name="workspace" value="${CALLER_WS}"`);
    expect(html).toMatch(/name="intent" value="[^"]+"/);
    expect(html).toContain(t("en", "settings.setupAttachAction"));
  });

  test("a secret with a NULL client id answers credentials_incomplete, not the install handoff", async () => {
    // The App-user authorization cannot start without the client id, so the
    // refusal must not point at the setup flow: the direction is the App
    // creator's settings (QC2 F-008).
    const db = await orphanWorld();
    db.raw.prepare("UPDATE github_apps SET client_secret_enc = 'sealed' WHERE id = ?").run(APP_ROW);

    const res = await postBind(db);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "credentials_incomplete" });
    expect(boundTo(db)).toBeNull();
  });

  test("a secret-less App keeps the manual bind unchanged", async () => {
    const db = await orphanWorld();
    stubGithub();
    const res = await postBind(db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.bound).toBe(false);
    expect(typeof body.authorize_url).toBe("string");
  });
});

describe("F2-8 — an installation-only manager reads the blocked zero-target face", () => {
  /** A bound installation, no target of its own, and the owner now unshared. */
  async function installerOnlyWorld(): Promise<TestD1> {
    const db = await orphanWorld();
    const apps = createReviewBotsStore(db);
    expect(await apps.bindInstallation(APP_ROW, INSTALLATION, CALLER_WS, ALICE_ID(db))).toBe("bound");
    // The owner stops sharing — the mount stays, the configuration does not.
    db.raw
      .prepare("UPDATE review_bots SET scope = 'owned' WHERE id = ?")
      .run(APP_ROW);
    db.raw.prepare("UPDATE github_apps SET scope = 'owned' WHERE id = ?").run(APP_ROW);
    return db;
  }

  test("the worker states zero targets as target_id: null + targets_many: false", async () => {
    const db = await installerOnlyWorld();
    const res = await call(db, `/dashboard/${CALLER_WS}/api/apps/${GITHUB_APP_ID}`, {
      method: "GET",
      headers: await headers("alice"),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.can_manage).toBe(true);
    expect(body.blocked).toBe(true);
    expect(body.blocked_reason).toBe("bot_not_shared");
    expect(body.target_id).toBeNull();
    expect(body.targets_many).toBe(false);
    expect(body.viewer_relation).toBe("installed");
    // The roster and the chain the workspace still mounts are what the face
    // renders beside the warning — they are the reason the page must open.
    expect(body.installations).toEqual([
      expect.objectContaining({ installation_id: INSTALLATION, account_login: "acme-org" }),
    ]);
    expect(Array.isArray(body.chain)).toBe(true);
  });

  test("that real response round-trips through the SPA parser as its own face", async () => {
    const db = await installerOnlyWorld();
    const body = (await (
      await call(db, `/dashboard/${CALLER_WS}/api/apps/${GITHUB_APP_ID}`, {
        method: "GET",
        headers: await headers("alice"),
      })
    ).json()) as unknown;

    const parsed = parseSettings(body);
    expect(parsed).not.toBeNull();
    const face = parsed as SettingsPayload;
    expect(face.blocked).toBe(true);
    expect(face.target_id).toBeNull();
    expect(face.targets_many).toBe(false);
    // The installed face's roster and chain survive — that is what it renders.
    expect(face.installations).toEqual([
      expect.objectContaining({ installation_id: INSTALLATION, account_login: "acme-org" }),
    ]);
    expect(Array.isArray(face.chain)).toBe(true);
  });

  test("several targets and zero targets are told apart, and neither is invented", async () => {
    const db = await installerOnlyWorld();
    const body = (await (
      await call(db, `/dashboard/${CALLER_WS}/api/apps/${GITHUB_APP_ID}`, {
        method: "GET",
        headers: await headers("alice"),
      })
    ).json()) as Record<string, unknown>;

    // Zero targets: accepted, and the flag says ZERO.
    expect(parseSettings(body)).not.toBeNull();
    // Several targets: accepted when the flag says so.
    expect(parseSettings({ ...body, targets_many: true })).not.toBeNull();
    // Neither stated: refused — a blocked null target must say which it is.
    expect(parseSettings({ ...body, targets_many: undefined })).toBeNull();
  });
});

describe("C2 — an owned secret-less App keeps the recovery", () => {
  test("the owner completes the installation-wide bind through the POST route", async () => {
    const db = await orphanWorld();
    stubGithub();
    // The App belongs to the caller's workspace and has no OAuth credentials:
    // its GitHub setup URL may be unavailable for an existing installation, so
    // the installation-wide bind is its recovery.
    db.raw.prepare("UPDATE app_workspaces SET workspace_id = ? WHERE app_id = ?").run(CALLER_WS, APP_ROW);
    db.raw
      .prepare("UPDATE review_bots SET workspace_id = ?, scope = 'owned' WHERE id = ?")
      .run(CALLER_WS, APP_ROW);
    db.raw.prepare("UPDATE github_apps SET scope = 'owned', shared_at = NULL WHERE id = ?").run(APP_ROW);

    const { started, callback } = await bindThroughOAuth(db, CALLER_WS, INSTALLATION);

    expect(started.status).toBe(200);
    expect(callback.status).toBe(302);
    expect(boundTo(db)).toBe(CALLER_WS);
  });
});
