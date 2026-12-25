/**
 * Task 6 — `POST /api/setup/complete` (AC-B1-8).
 *
 * A signed admit ticket is the only authorization for the repository list:
 * the route re-verifies signature, login, workspace, App/installation and
 * expiry, refuses any repo id outside the ticket's proven `adminRepoIds` with
 * zero writes, creates the admitted targets with `repositoryProven: true`,
 * confirms the Bot chain with readiness + shared-bot eligibility, and expires the
 * ticket only on success (a retryable 5xx keeps it). Targets are created
 * first; the chain is confirmed only after every target succeeds.
 */
import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import {
  SETUP_ADMIT_COOKIE,
  encodeSetupAdmitCookie,
} from "../../src/dashboard/index";
import { createMigratedTestD1, seedDefaultMemberships, type TestD1 } from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "setup", "complete", "session", "32-bytes"].join("-");
const TEST_KEY = Buffer.alloc(32, 31).toString("base64");
const APP = "app-complete";
const GITHUB_APP_ID = 9701;
const INSTALLATION = 6101;
const ACCOUNT = "acme-org";
const COMPLETE_PATH = "/dashboard/default/api/setup/complete";

function makeEnv(db: unknown): Env {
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
  await createUser(db, { login: "dana", role: "member" });
  await createUser(db, { login: "ada", role: "member" });
  await createUser(db, { login: "morgan", role: "member" });
  await createUser(db, { login: "eve", role: "member" });
  seedDefaultMemberships(db, { dana: "owner", ada: "admin", morgan: "member" });
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', datetime('now'))",
    )
    .run("other", "other", "Other");
  const box = createSecretbox(TEST_KEY);
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc, client_id, client_secret_enc,
          created_by, status, scope, shared_at, created_at, updated_at)
       VALUES (?, 'complete-app', ?, 'complete-app', ?, 'enc', 'complete-client', ?, 'x', 'active', 'shared',
               datetime('now'), datetime('now'), datetime('now'))`,
    )
    .run(
      APP,
      GITHUB_APP_ID,
      await box.encryptSecret(await testAppPem(), `github_apps.private_key_enc:${APP}`),
      await box.encryptSecret("complete-secret", `github_apps.client_secret_enc:${APP}`),
    );
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, 'default')").run(APP);
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, scope, shared_at, multiplier, created_at, updated_at)
       VALUES (?, 'default', 'complete-app', 'shared', datetime('now'), 1, datetime('now'), datetime('now'))`,
    )
    .run(APP);
  db.raw
    .prepare("INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, 'default', datetime('now'))")
    .run(APP);
  // Attached installation only: the App is SHARED and this workspace holds no
  // legacy binding, so target creation only succeeds with `repositoryProven`.
  db.raw
    .prepare(
      `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
       VALUES ('physical-complete', ?, ?, ?, datetime('now'))`,
    )
    .run(APP, INSTALLATION, ACCOUNT);
  db.raw
    .prepare(
      "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, ?, 'default', datetime('now'))",
    )
    .run(APP, INSTALLATION);
  for (const id of ["ready-one", "ready-two"]) {
    db.raw
      .prepare(
        `INSERT INTO review_bots
           (id, workspace_id, name, sandbox_image_id, multiplier, created_at, updated_at)
         VALUES (?, 'default', ?, 'omp', 1, datetime('now'), datetime('now'))`,
      )
      .run(id, id);
    db.raw
      .prepare(
        `INSERT INTO bot_model_chains (bot_id, name, chain, is_default, created_at, updated_at)
         VALUES (?, 'default', 'openai/example', 1, datetime('now'), datetime('now'))`,
      )
      .run(id);
    db.raw
      .prepare(
        `INSERT INTO bot_provider_keys (bot_id, provider, key_id, key_enc, created_at)
         VALUES (?, 'openai', 'fixture', 'secret-do-not-return', datetime('now'))`,
      )
      .run(id);
  }
  return db;
}

async function sessionCookie(login: string): Promise<string> {
  return await createSessionValue(login, null, SESSION_SECRET);
}

type TicketInput = {
  login?: string;
  workspaceId?: string;
  appId?: string;
  githubAppId?: number;
  installationId?: number;
  exp?: number;
  adminRepoIds?: number[];
  repositories?: Array<{ repo_id: number; owner: string; name: string; alreadyAdded: boolean }>;
  fallbackRequired?: boolean;
};

const defaultRepos = [
  { repo_id: 8001, owner: ACCOUNT, name: "repo-8001", alreadyAdded: false },
  { repo_id: 8002, owner: ACCOUNT, name: "repo-8002", alreadyAdded: false },
];

async function ticketCookie(overrides: TicketInput = {}): Promise<{ header: string; value: string }> {
  const repositories = overrides.repositories ?? defaultRepos;
  const header = await encodeSetupAdmitCookie(
    {
      login: overrides.login ?? "dana",
      workspaceId: overrides.workspaceId ?? "default",
      appId: overrides.appId ?? APP,
      githubAppId: overrides.githubAppId ?? GITHUB_APP_ID,
      installationId: overrides.installationId ?? INSTALLATION,
      exp: overrides.exp ?? Math.floor(Date.now() / 1000) + 300,
      adminRepoIds: overrides.adminRepoIds ?? repositories.map((row) => row.repo_id),
      repositories,
      excludedNonAdminCount: 0,
      excludedOtherWorkspaceCount: 0,
    },
    SESSION_SECRET,
  );
  return { header, value: header.split(";", 1)[0] ?? "" };
}

async function postComplete(
  db: unknown,
  login: string | null,
  cookieHeader: string,
  body: unknown,
): Promise<Response> {
  const session = login === null ? "" : `${SESSION_COOKIE}=${await sessionCookie(login)}`;
  const cookies = [session, cookieHeader].filter((value) => value !== "").join("; ");
  return worker.fetch(
    new Request(`https://worker.local${COMPLETE_PATH}`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(cookies === "" ? {} : { Cookie: cookies }),
      },
      body: JSON.stringify(body),
    }),
    makeEnv(db),
  );
}

function stateOf(db: TestD1) {
  return {
    targets: db.raw
      .query("SELECT repo_id, workspace_id FROM review_targets WHERE app_id = ? ORDER BY repo_id")
      .all(APP) as Array<{ repo_id: number; workspace_id: string }>,
    chain: db.raw
      .query("SELECT position, bot_id FROM app_install_bots WHERE github_app_id = ? AND workspace_id = 'default' ORDER BY position")
      .all(APP) as Array<{ position: number; bot_id: string }>,
    confirmed: (
      db.raw
        .query("SELECT bot_selection_confirmed_at AS stamp FROM app_installations WHERE github_app_id = ? AND workspace_id = 'default'")
        .get(APP) as { stamp: string | null } | null
    )?.stamp ?? null,
  };
}

function expiredCookie(res: Response): boolean {
  return res.headers
    .getSetCookie()
    .some((value) => value.startsWith(`${SETUP_ADMIT_COOKIE}=`) && value.includes("Max-Age=0"));
}


const validBody = {
  githubAppId: GITHUB_APP_ID,
  installationId: INSTALLATION,
  botIds: ["ready-two", "ready-one"],
  repoIds: [8001, 8002],
};

describe("POST /api/setup/complete refusals write nothing", () => {
  test("manager-only: a workspace member is refused 403 with no writes and no expiry", async () => {
    const db = await world();
    const ticket = await ticketCookie();
    const before = stateOf(db);
    const res = await postComplete(db, "morgan", ticket.value, validBody);
    expect(res.status).toBe(403);
    expect(expiredCookie(res)).toBe(false);
    expect(stateOf(db)).toEqual(before);
  });

  test("missing, tampered, expired, cross-user and foreign-workspace tickets are refused", async () => {
    const db = await world();
    const before = stateOf(db);
    const ticket = await ticketCookie();
    const missing = await postComplete(db, "dana", "", validBody);
    expect(missing.status).toBe(401);

    const eq = ticket.value.indexOf("=");
    const signedFirst = ticket.value[eq + 1] === "A" ? "B" : "A";
    const tamperedValue = `${ticket.value.slice(0, eq + 1)}${signedFirst}${ticket.value.slice(eq + 2)}`;
    const tampered = await postComplete(db, "dana", tamperedValue, validBody);
    expect(tampered.status).toBe(401);

    const expiredTicket = await ticketCookie({ exp: Math.floor(Date.now() / 1000) - 1 });
    const expired = await postComplete(db, "dana", expiredTicket.value, validBody);
    expect(expired.status).toBe(400);

    const crossUser = await ticketCookie({ login: "eve" });
    const wrongUser = await postComplete(db, "dana", crossUser.value, validBody);
    expect(wrongUser.status).toBe(403);

    const foreign = await ticketCookie({ workspaceId: "other" });
    const wrongWorkspace = await postComplete(db, "dana", foreign.value, validBody);
    expect(wrongWorkspace.status).toBe(403);

    const wrongApp = await ticketCookie({ githubAppId: GITHUB_APP_ID + 1 });
    expect((await postComplete(db, "dana", wrongApp.value, validBody)).status).toBe(400);
    const wrongInstallation = await ticketCookie({ installationId: INSTALLATION + 1 });
    expect((await postComplete(db, "dana", wrongInstallation.value, validBody)).status).toBe(400);

    expect(stateOf(db)).toEqual(before);
  });

  test("a repoId outside the signed adminRepoIds is refused 403 with zero writes", async () => {
    const db = await world();
    const ticket = await ticketCookie({ adminRepoIds: [8001], repositories: [defaultRepos[0]!] });
    const before = stateOf(db);
    const res = await postComplete(db, "dana", ticket.value, { ...validBody, repoIds: [8001, 8003] });
    expect(res.status).toBe(403);
    expect(expiredCookie(res)).toBe(false);
    expect(stateOf(db)).toEqual(before);
  });

  test("an empty repoIds list is refused 400 with the ticket retained and zero writes", async () => {
    const db = await world();
    const ticket = await ticketCookie();
    const before = stateOf(db);
    const res = await postComplete(db, "dana", ticket.value, { ...validBody, repoIds: [] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_request" });
    expect(expiredCookie(res)).toBe(false);
    expect(stateOf(db)).toEqual(before);
  });

  test("a fallback_required marker ticket cannot complete", async () => {
    const db = await world();
    // Re-encode a large payload so the codec emits the compact fallback marker.
    const large = Array.from({ length: 120 }, (_, index) => ({
      repo_id: 9000 + index,
      owner: ACCOUNT,
      name: `repo-${index}-${"y".repeat(70)}`,
      alreadyAdded: false,
    }));
    const fallback = await ticketCookie({
      repositories: large,
      adminRepoIds: large.map((row) => row.repo_id),
    });
    const before = stateOf(db);
    const res = await postComplete(db, "dana", fallback.value, validBody);
    expect(res.status).toBe(409);
    expect(expiredCookie(res)).toBe(false);
    expect(stateOf(db)).toEqual(before);
  });
});

describe("POST /api/setup/complete success", () => {
  test("confirms the ready chain, creates admitted targets and expires the ticket", async () => {
    const db = await world();
    const ticket = await ticketCookie();
    const res = await postComplete(db, "dana", ticket.value, validBody);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      completed: boolean;
      installation: { state: string; next_step: string | null; confirmed: boolean; ready_bot_count: number };
      created: Array<{ target_id: string; repo_id: number; repo_owner: string; repo_name: string }>;
      duplicates: unknown[];
      refused: unknown[];
    };
    expect(body.completed).toBe(true);
    expect(body.created.map((row) => row.repo_id)).toEqual([8001, 8002]);
    expect(body.created[0]).toEqual(
      expect.objectContaining({ repo_id: 8001, repo_owner: ACCOUNT, repo_name: "repo-8001" }),
    );
    expect(typeof body.created[0]?.target_id).toBe("string");
    expect(body.duplicates).toEqual([]);
    expect(body.refused).toEqual([]);
    expect(body.installation).toEqual({
      state: "installed",
      next_step: null,
      confirmed: true,
      ready_bot_count: 2,
    });
    expect(expiredCookie(res)).toBe(true);

    const after = stateOf(db);
    expect(after.targets).toEqual([
      { repo_id: 8001, workspace_id: "default" },
      { repo_id: 8002, workspace_id: "default" },
    ]);
    expect(after.chain).toEqual([
      { position: 1, bot_id: "ready-two" },
      { position: 2, bot_id: "ready-one" },
    ]);
    expect(after.confirmed).not.toBeNull();
  });

  test("an existing target is reported as duplicate, not re-created, and the ticket still completes", async () => {
    const db = await world();
    db.raw
      .prepare(
        `INSERT INTO review_targets
           (id, workspace_id, app_id, name, created_by, created_at, updated_at, repo_id, repo_owner, repo_name)
         VALUES ('existing-8002', 'default', ?, 'repo-8002', 'dana', datetime('now'), datetime('now'), 8002, ?, 'repo-8002')`,
      )
      .run(APP, ACCOUNT);
    const ticket = await ticketCookie();
    const res = await postComplete(db, "dana", ticket.value, validBody);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      completed: boolean;
      created: Array<{ repo_id: number }>;
      duplicates: Array<{ repo_id: number }>;
      refused: unknown[];
    };
    expect(body.completed).toBe(true);
    expect(body.created.map((row) => row.repo_id)).toEqual([8001]);
    expect(body.duplicates.map((row) => row.repo_id)).toEqual([8002]);
    expect(body.refused).toEqual([]);
    expect(expiredCookie(res)).toBe(true);
  });

  test("a chain-phase 5xx keeps the ticket and targets, and a retry confirms the chain", async () => {
    const db = await world();
    const ticket = await ticketCookie();
    const queryOf = new WeakMap<object, string>();
    let failed = false;
    const failingDb = {
      prepare(query: string) {
        const statement = db.prepare(query);
        queryOf.set(statement as object, query);
        return statement;
      },
      async batch(statements: unknown[]) {
        if (
          !failed &&
          statements.some((statement) => /INSERT INTO app_install_bots/.test(queryOf.get(statement as object) ?? ""))
        ) {
          failed = true;
          throw new Error("injected complete batch failure");
        }
        return db.batch(statements as never);
      },
    };
    const failedRes = await postComplete(failingDb, "dana", ticket.value, validBody);
    expect(failedRes.status).toBe(500);
    expect(expiredCookie(failedRes)).toBe(false);
    expect(stateOf(db)).toEqual({
      targets: [
        { repo_id: 8001, workspace_id: "default" },
        { repo_id: 8002, workspace_id: "default" },
      ],
      chain: [],
      confirmed: null,
    });

    const retry = await postComplete(db, "dana", ticket.value, validBody);
    expect(retry.status).toBe(200);
    expect(expiredCookie(retry)).toBe(true);
    const afterRetry = stateOf(db);
    expect(afterRetry.targets.map((row) => row.repo_id)).toEqual([8001, 8002]);
    expect(afterRetry.chain).toEqual([
      { position: 1, bot_id: "ready-two" },
      { position: 2, bot_id: "ready-one" },
    ]);
    expect(afterRetry.confirmed).not.toBeNull();
  });

  test("a replay with the still-valid old ticket reports duplicates and writes nothing", async () => {
    const db = await world();
    const ticket = await ticketCookie();
    const first = await postComplete(db, "dana", ticket.value, validBody);
    expect(first.status).toBe(200);
    const before = stateOf(db);
    const replay = await postComplete(db, "dana", ticket.value, validBody);
    expect(replay.status).toBe(200);
    const body = (await replay.json()) as {
      completed: boolean;
      created: unknown[];
      duplicates: Array<{ repo_id: number }>;
    };
    expect(body.completed).toBe(true);
    expect(body.created).toEqual([]);
    expect(body.duplicates.map((row) => row.repo_id)).toEqual([8001, 8002]);
    expect(expiredCookie(replay)).toBe(true);
    expect(stateOf(db)).toEqual(before);
  });

  test("a target-phase failure keeps the ticket and a retry reports created and duplicates without re-creating", async () => {
    const db = await world();
    const ticket = await ticketCookie();
    const queryOf = new WeakMap<object, string>();
    let targetBatches = 0;
    const failingDb = {
      prepare(query: string) {
        const statement = db.prepare(query);
        queryOf.set(statement as object, query);
        return statement;
      },
      async batch(statements: unknown[]) {
        if (
          statements.some((statement) => /INSERT INTO review_targets/.test(queryOf.get(statement as object) ?? ""))
        ) {
          targetBatches += 1;
          if (targetBatches === 2) throw new Error("injected target batch failure");
        }
        return db.batch(statements as never);
      },
    };
    const failedRes = await postComplete(failingDb, "dana", ticket.value, validBody);
    expect(failedRes.status).toBe(500);
    expect(expiredCookie(failedRes)).toBe(false);
    const afterFailure = stateOf(db);
    expect(afterFailure.targets.map((row) => row.repo_id)).toEqual([8001]);
    expect(afterFailure.chain).toEqual([]);
    expect(afterFailure.confirmed).toBeNull();

    const retry = await postComplete(db, "dana", ticket.value, validBody);
    expect(retry.status).toBe(200);
    expect(expiredCookie(retry)).toBe(true);
    const body = (await retry.json()) as {
      completed: boolean;
      created: Array<{ repo_id: number }>;
      duplicates: Array<{ repo_id: number }>;
    };
    expect(body.completed).toBe(true);
    expect(body.created.map((row) => row.repo_id)).toEqual([8002]);
    expect(body.duplicates.map((row) => row.repo_id)).toEqual([8001]);
    const afterRetry = stateOf(db);
    expect(afterRetry.targets.map((row) => row.repo_id)).toEqual([8001, 8002]);
    expect(afterRetry.chain).toEqual([
      { position: 1, bot_id: "ready-two" },
      { position: 2, bot_id: "ready-one" },
    ]);
    expect(afterRetry.confirmed).not.toBeNull();
  });

  test("an unready Bot refuses chain confirmation and keeps the ticket with targets retained", async () => {
    const db = await world();
    const ticket = await ticketCookie();
    const res = await postComplete(db, "dana", ticket.value, { ...validBody, botIds: ["missing-bot"] });
    expect(res.status).toBe(409);
    expect(expiredCookie(res)).toBe(false);
    expect(stateOf(db)).toEqual({
      targets: [
        { repo_id: 8001, workspace_id: "default" },
        { repo_id: 8002, workspace_id: "default" },
      ],
      chain: [],
      confirmed: null,
    });
  });

  test("rejects >100 botIds with 400 invalid_request", async () => {
    const db = await world();
    const ticket = await ticketCookie();
    const res = await postComplete(db, "dana", ticket.value, {
      ...validBody,
      botIds: Array.from({ length: 101 }, (_, i) => `bot-${i}`),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_request" });
  });
});
