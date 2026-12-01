/**
 * QC F2-3 / F2-4: the Apps LIST route binds only the parameters its statement
 * uses, and offers a bind only where the bind route would accept one.
 *
 * F2-3 — the pending-installations statement binds exactly what it uses.
 * Once it gained the requesting workspace (a repo claim hides an installation
 * from its claimer even though `bound_workspace_id` stays NULL), a surplus or
 * missing bind makes D1 reject the whole list with "wrong number of parameter
 * bindings" and the Apps page 500s. The regression case drives the REAL route
 * against a migrated fixture and asserts both the 200 and the parameter count;
 * the test D1 double enforces the count the way D1 does, so a drifting shape
 * fails loudly here.
 *
 * F2-4 — `can_bind` is the route's predicate, not a narrower one. The route
 * needs a live SHARED App with at least one live associated workspace; a list
 * row that offered the action for an App whose associations are all deleted
 * sent the user into a 404. Both surfaces now read one predicate
 * (`APP_BINDABLE_SQL`).
 */
import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import { parseApps, type AppsPayload } from "../../src/spa/pages/data";
import { createMigratedTestD1, seedDefaultMemberships, type TestD1 } from "../store/helpers";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "f2", "list", "params", "session", "32d"].join("-");
const TEST_KEY = Buffer.alloc(32, 14).toString("base64");
const CALLER_WS = "default";
const OWNER_WS = "ws-provider";
const SHARED_APP = "app-list-shared";
const GITHUB_APP_ID = 9911;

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

async function list(db: TestD1, login = "alice"): Promise<Response> {
  const cookie = await createSessionValue(login, null, SESSION_SECRET);
  return await worker.fetch(
    new Request(`https://worker.local/dashboard/${CALLER_WS}/api/apps`, {
      headers: { Cookie: `${SESSION_COOKIE}=${cookie}`, Accept: "application/json" },
    }),
    makeEnv(db),
  );
}

/**
 * A SHARED App of another workspace, with one live association, plus a pending
 * installation of it — the state the list must show as bindable to a manager.
 */
async function world(): Promise<TestD1> {
  const db = createMigratedTestD1();
  await createUser(db, { login: "alice", role: "member" });
  await createUser(db, { login: "mallory", role: "member" });
  seedDefaultMemberships(db, { alice: "owner", mallory: "member" });
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', datetime('now'))")
    .run(OWNER_WS, OWNER_WS, OWNER_WS);
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, scope, shared_at, created_at, updated_at)
       VALUES (?, 'list-shared', ?, 'list-shared', 'enc', 'enc', 'x', 'active', 'shared',
               datetime('now'), datetime('now'), datetime('now'))`,
    )
    .run(SHARED_APP, GITHUB_APP_ID);
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(SHARED_APP, OWNER_WS);
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, scope, shared_at, multiplier, created_at, updated_at)
       VALUES (?, ?, 'list-shared', 'shared', datetime('now'), 1, datetime('now'), datetime('now'))`,
    )
    .run(SHARED_APP, OWNER_WS);
  await createReviewBotsStore(db).upsertInstallation({
    appId: SHARED_APP,
    installationId: 9901,
    accountLogin: "acme-org",
    authoritative: true,
  });
  return db;
}

describe("F2-3 — the Apps list answers 200 and binds only what its SQL uses", () => {
  test("the manager's list is a real 200 and its pending statement binds no surplus values", async () => {
    const db = await world();
    const before = db.boundValueCounts!.length;
    const res = await list(db, "alice");
    expect(res.status).toBe(200);
    const parsed = parseApps(await res.json());
    expect(parsed).not.toBeNull();
    expect((parsed as AppsPayload).pending_installations?.map((row) => row.installation_id)).toEqual([9901]);
    // The fixture App stores no client secret, so the row takes the legacy
    // whole-installation bind — and says so.
    expect((parsed as AppsPayload).pending_installations?.map((row) => row.claim_mode)).toEqual(["installation"]);
    // The fixture throws on any bind whose value count differs from the
    // statement's parameter count, so reaching this line at all proves every
    // statement's bind matches — including the named pending statement, which
    // has NO placeholder. D1 rejects a surplus parameter; bun:sqlite does not.
    expect(db.boundValueCounts!.length).toBeGreaterThan(before);
  });

  test("a stored client secret states the repo claim mode instead", async () => {
    const db = await world();
    db.raw.prepare("UPDATE github_apps SET client_secret_enc = 'enc' WHERE id = ?").run(SHARED_APP);
    const parsed = parseApps(await (await list(db, "alice")).json()) as AppsPayload;
    expect(parsed.pending_installations?.map((row) => row.claim_mode)).toEqual(["repo"]);
  });

  test("a repo claim by this workspace removes the installation from its pending rows", async () => {
    const db = await world();
    db.raw
      .prepare(
        `INSERT INTO installation_repo_claims
           (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
         SELECT ?, 9901, 91, ?, 'acme-org', 'repo-91', id, datetime('now') FROM users WHERE github_login = 'alice'`,
      )
      .run(SHARED_APP, CALLER_WS);

    // The setup flow's claim wrote only the claims table: the App still offers
    // the installation to another workspace, and this one no longer sees it.
    const parsed = parseApps(await (await list(db, "alice")).json()) as AppsPayload;
    expect(parsed.pending_installations ?? []).toEqual([]);
    expect(
      (await createReviewBotsStore(db).listPendingInstallations(SHARED_APP, true, OWNER_WS)).map(
        (row) => row.installation_id,
      ),
    ).toEqual([9901]);
  });

  test("an empty workspace still answers 200 with no pending rows", async () => {
    const db = createMigratedTestD1();
    await createUser(db, { login: "alice", role: "member" });
    seedDefaultMemberships(db, { alice: "owner" });
    const res = await list(db, "alice");
    expect(res.status).toBe(200);
    expect(((await res.json()) as AppsPayload).pending_installations ?? []).toEqual([]);
  });
});

describe("F2-4 — a row offers the action exactly when the route would accept it", () => {
  test("a manager reads the row as bindable while the App has a live association", async () => {
    const db = await world();
    const parsed = parseApps(await (await list(db, "alice")).json()) as AppsPayload;
    expect(parsed.pending_installations?.map((row) => row.can_bind)).toEqual([true]);
  });

  test("when the App's every associated workspace is deleted the row is gone, not offered", async () => {
    const db = await world();
    // The bind route resolves the App through its live associations, so it now
    // answers 404 for it. The list must not keep offering the action.
    db.raw.prepare("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = ?").run(OWNER_WS);
    expect(await createReviewBotsStore(db).getLiveSharedAppById(SHARED_APP)).toBeNull();

    const parsed = parseApps(await (await list(db, "alice")).json()) as AppsPayload;
    expect(parsed.pending_installations ?? []).toEqual([]);
  });

  test("a member reads the same row with the action withheld", async () => {
    const db = await world();
    const parsed = parseApps(await (await list(db, "mallory")).json()) as AppsPayload;
    expect(parsed.pending_installations?.map((row) => row.can_bind)).toEqual([false]);
  });
});
