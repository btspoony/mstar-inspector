import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { enabledSandboxImages } from "../../src/contracts/sandbox-images";
import { parseAppChainSave } from "../../src/spa/pages/data";
import type { D1StatementLike } from "../../src/store/types";
import worker from "../../src/worker/index";
import { createSecretbox } from "../../src/dashboard/secretbox";
import type { Env } from "../../src/worker/env";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createTargetsStore } from "../../src/dashboard/targets-store";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser, type DashboardD1 } from "../../src/dashboard/users";
import { applyMigrations, APPS_UI_MIGRATIONS } from "../helpers/migration-shapes";
import { createTestD1 } from "../store/helpers";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";
import { CHAIN_MULTIPLIER_MAX, isServedChainProduct } from "../../src/contracts/rp-limits";

const SESSION_SECRET = ["test", "chain", "route", "session", "32-bytes!"].join("-");
const TEST_KEY = Buffer.alloc(32, 7).toString("base64");
const GH_APP_ID = 4242;

function makeEnv(db: unknown): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} } as unknown as Env["IDEMPOTENCY_KV"],
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as Env;
}

const cookie = (login: string) => createSessionValue(login, null, SESSION_SECRET);

async function patch(path: string, login: string, env: Env, body: unknown): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local${path}`, {
      method: "PATCH",
      headers: { Cookie: `${SESSION_COOKIE}=${await cookie(login)}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  );
}

/**
 * A real App row: the URL segment is its NUMERIC GitHub App id, while
 * `app_installations.github_app_id` holds the INTERNAL row id. A route that
 * forgets to resolve one to the other answers 404 on every call — which is
 * exactly what the mocked component test could not see.
 */
async function world(): Promise<{ db: ReturnType<typeof createTestD1>; internalId: string }> {
  const db = createTestD1();
  applyMigrations(db, APPS_UI_MIGRATIONS);
  await createUser(db as DashboardD1, { login: "octocat", role: "admin" });
  db.raw
    .prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
       SELECT 'default', id, 'owner', '2026-01-01T00:00:00.000Z' FROM users`,
    )
    .run();

  const internalId = "app-internal-1";
  const box = createSecretbox(TEST_KEY);
  await createReviewBotsStore(db as DashboardD1).createApp({
    id: internalId,
    githubSlug: "chain-app",
    githubAppId: GH_APP_ID,
    name: "chain-app",
    privateKeyEnc: await box.encryptSecret("pem", `github_apps.private_key_enc:${internalId}`),
    webhookSecretEnc: await box.encryptSecret("whsec", `github_apps.webhook_secret_enc:${internalId}`),
    createdBy: "octocat",
    workspaceId: "default",
    maxApps: null,
  });
  await createTargetsStore(db as DashboardD1).create({
    workspaceId: "default",
    botId: internalId,
    repoId: 9001,
    repoOwner: "acme",
    repoName: "widgets",
    createdBy: "octocat",
    mode: "self-hosted",
  });
  return { db, internalId };
}

const confirmationDatabases: ReturnType<typeof createTestD1>[] = [];
afterEach(() => { for (const db of confirmationDatabases.splice(0)) db.raw.close(); });

async function confirmationWorld() {
  const { db, internalId } = await world();
  confirmationDatabases.push(db);
  await createUser(db as DashboardD1, { login: "member", role: "member" });
  db.raw.run(`INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
    SELECT 'default', id, 'member', datetime('now') FROM users WHERE github_login = 'member';
    INSERT INTO workspaces (id, slug, name, created_at) VALUES ('foreign', 'foreign', 'Foreign', datetime('now'));`);
  db.raw.prepare(`INSERT INTO github_app_installations
    (id, app_id, installation_id, account_login, seen_at, bound_workspace_id)
    VALUES ('physical', ?, 101, 'acme', datetime('now'), 'default')`).run(internalId);
  for (const id of ["ready-one", "ready-two"]) {
    db.raw.prepare(`INSERT INTO review_bots
      (id, workspace_id, name, sandbox_image_id, multiplier, created_at, updated_at)
      VALUES (?, 'default', ?, ?, 1, datetime('now'), datetime('now'))`)
      .run(id, id, enabledSandboxImages().find((image) => image.runtime === "omp")!.id);
    db.raw.prepare(`INSERT INTO bot_model_chains (bot_id, name, chain, is_default, created_at, updated_at)
      VALUES (?, 'default', 'openai/example', 1, datetime('now'), datetime('now'))`).run(id);
    db.raw.prepare(`INSERT INTO bot_provider_keys (bot_id, provider, key_id, key_enc, created_at)
      VALUES (?, 'openai', 'fixture', 'secret-do-not-return', datetime('now'))`).run(id);
  }
  const persisted = () => ({
    mounts: db.raw.query("SELECT position, bot_id FROM app_install_bots WHERE github_app_id = ? ORDER BY position").all(internalId),
    marker: db.raw.query("SELECT bot_selection_confirmed_at AS stamp FROM app_installations WHERE github_app_id = ?").get(internalId),
  });
  const confirm = (body: unknown = { botIds: ["ready-two", "ready-one"], confirmInstallation: true }, login = "octocat", githubId: number | string = GH_APP_ID) =>
    patch(`/dashboard/default/api/apps/${githubId}/chain`, login, makeEnv(db), body);
  return { db, internalId, persisted, confirm };
}

function atChainWrite(db: ReturnType<typeof createTestD1>, hooks: { before?: () => void; after?: () => void }) {
  const prepare = db.prepare.bind(db);
  const batch = db.batch.bind(db);
  const writes = new WeakSet<D1StatementLike>();
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (/UPDATE app_installations SET bot_selection_confirmed_at/.test(sql)) writes.add(statement);
    return statement;
  };
  db.batch = async (statements) => {
    const mutation = statements.some((statement) => writes.has(statement));
    if (mutation) hooks.before?.();
    const result = await batch(statements);
    if (mutation) hooks.after?.();
    return result;
  };
}

describe("explicit installation confirmation", () => {
  test("persists ordered ready mounts and confirmation, replays safely, and makes no outbound calls", async () => {
    const { db, internalId, persisted, confirm } = await confirmationWorld();
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("no external calls"));
    try {
      const first = await confirm();
      expect(first.status).toBe(200);
      expect(first.headers.get("Cache-Control")).toBe("private, no-store");
      const raw = await first.json();
      const body = parseAppChainSave(raw);
      expect(body).toMatchObject({ saved: true, refresh_needed: false,
        installation: { state: "installed", next_step: null, confirmed: true, ready_bot_count: 2 } });
      expect(body && !body.refresh_needed && body.chain.map((row) => row.bot_id)).toEqual(["ready-two", "ready-one"]);
      expect(JSON.stringify(raw)).not.toMatch(/key_enc|secret-do-not-return|private_key|webhook_secret/);
      const saved = persisted();
      expect(saved.mounts).toEqual([{ position: 1, bot_id: "ready-two" }, { position: 2, bot_id: "ready-one" }]);
      expect(saved.marker).toEqual({ stamp: expect.any(String) });
      expect((await confirm()).status).toBe(200);
      expect(persisted()).toEqual(saved);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(db.raw.query("SELECT COUNT(*) AS n FROM app_install_bots WHERE github_app_id = ?").get(internalId)).toEqual({ n: 2 });
    } finally { fetchSpy.mockRestore(); }
  });

  test.each([
    null, {}, { botIds: "ready-one", confirmInstallation: true },
    { botIds: ["ready-one"], confirmInstallation: "true" },
    { botIds: ["ready-one"], confirmInstallation: null },
    { botIds: [], confirmInstallation: true }, { botIds: [""], confirmInstallation: true },
    { botIds: ["  "], confirmInstallation: true }, { botIds: [1], confirmInstallation: true },
    { botIds: ["ready-one", "ready-one"], confirmInstallation: true },
  ])("invalid selection or mode is a keyed 400 and leaves state intact: %j", async (body) => {
    const { persisted, confirm } = await confirmationWorld();
    const before = persisted();
    const response = await confirm(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ key: "apps.installation.invalidSelection" });
    expect(persisted()).toEqual(before);
  });

  test.each(["missing", "foreign", "internal"])("unknown or inaccessible App %s is a keyed 404", async (kind) => {
    const { db, internalId, persisted, confirm } = await confirmationWorld();
    if (kind === "foreign") {
      db.raw.run("UPDATE app_workspaces SET workspace_id = 'foreign'; DELETE FROM app_install_bots; DELETE FROM app_installations");
    }
    const before = persisted();
    const response = await confirm({ botIds: ["ready-one"], confirmInstallation: true }, "octocat",
      kind === "missing" ? 99999 : kind === "internal" ? internalId : GH_APP_ID);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ key: "apps.installation.appUnavailable" });
    expect(persisted()).toEqual(before);
  });

  test("an owned App without install-state maps not_installer to keyed 404", async () => {
    const { db, persisted, confirm } = await confirmationWorld();
    db.raw.run("DELETE FROM app_install_bots; DELETE FROM app_installations");
    const before = persisted();
    const response = await confirm();
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ key: "apps.installation.appUnavailable" });
    expect(persisted()).toEqual(before);
  });

  test("non-managers receive keyed 403 without writes", async () => {
    const { persisted, confirm } = await confirmationWorld();
    const before = persisted();
    const response = await confirm({ botIds: ["ready-one"], confirmInstallation: true }, "member");
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ key: "apps.installation.managerRequired" });
    expect(persisted()).toEqual(before);
  });

  test.each(["removed", "foreign", "none"])("missing connection %s is a keyed 409", async (kind) => {
    const { db, persisted, confirm } = await confirmationWorld();
    db.raw.run(kind === "none" ? "DELETE FROM github_app_installations" : kind === "removed"
      ? "UPDATE github_app_installations SET removed_at = datetime('now')"
      : "UPDATE github_app_installations SET bound_workspace_id = 'foreign'");
    const before = persisted();
    const response = await confirm();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ key: "apps.installation.connectionRequired" });
    expect(persisted()).toEqual(before);
  });

  test("partial installation attachment is sufficient without a legacy binding or webhook", async () => {
    const { db, internalId, confirm } = await confirmationWorld();
    db.raw.run("DELETE FROM github_app_installations");
    db.raw
      .prepare(
        "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, 101, 'default', datetime('now'))",
      )
      .run(internalId);
    const response = await confirm();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ installation: { state: "installed" } });
  });

  test.each([false, undefined] as const)("an ordinary save refusal names the rule instead of installation copy (confirmInstallation %s)", async (confirmInstallation) => {
    const { db, persisted, confirm } = await confirmationWorld();
    db.raw.run("UPDATE review_bots SET archived_at = datetime('now') WHERE id = 'ready-one'");
    const before = persisted();
    const response = await confirm({
      botIds: ["ready-one"],
      ...(confirmInstallation === undefined ? {} : { confirmInstallation }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { key: string; message: string };
    expect(body.key).toBe("apps.installation.botUnavailable");
    expect(body.message).not.toContain("Refresh installation setup");
    expect(persisted()).toEqual(before);
  });

  test.each(["unconfigured", "keyless", "archived", "deleted", "access-lost"])("Bot %s is a safe keyed 409", async (kind) => {
    const { db, persisted, confirm } = await confirmationWorld();
    if (kind === "unconfigured") db.raw.run("DELETE FROM bot_model_chains");
    if (kind === "keyless") db.raw.run("DELETE FROM bot_provider_keys");
    if (kind === "archived") db.raw.run("UPDATE review_bots SET archived_at = datetime('now')");
    if (kind === "deleted") db.raw.run("UPDATE review_bots SET deleted_at = datetime('now')");
    if (kind === "access-lost") db.raw.run("UPDATE review_bots SET workspace_id = 'foreign', scope = 'owned'");
    const before = persisted();
    const response = await confirm();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ key: "apps.installation.botNotReady" });
    expect(persisted()).toEqual(before);
  });

  test.each([
    ["role", "UPDATE workspace_members SET role = 'member'", 403, "managerRequired"],
    ["connection", "UPDATE github_app_installations SET removed_at = datetime('now')", 409, "connectionRequired"],
    ["bot", "UPDATE review_bots SET archived_at = datetime('now')", 409, "botNotReady"],
  ] as const)("atomic %s loss maps the store refusal without a partial write", async (_kind, sql, status, key) => {
    const { db, persisted, confirm } = await confirmationWorld();
    const before = persisted();
    atChainWrite(db, { before: () => db.raw.run(sql) });
    const response = await confirm();
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ key: `apps.installation.${key}` });
    expect(persisted()).toEqual(before);
  });

  test("confirmation applies the existing product cap, even to retained mounts", async () => {
    const { db, internalId, persisted, confirm } = await confirmationWorld();
    db.raw.run("UPDATE review_bots SET multiplier = 10000 WHERE id IN ('ready-one', 'ready-two')");
    db.raw.prepare("DELETE FROM app_install_bots WHERE github_app_id = ?").run(internalId);
    for (const [index, id] of ["ready-one", "ready-two"].entries()) {
      db.raw.prepare("INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, 'default', ?, ?)")
        .run(internalId, index + 1, id);
    }
    const before = persisted();
    const response = await confirm();
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ key: "apps.installation.chainTooLarge" });
    expect(persisted()).toEqual(before);
  });

  test.each(["chain", "readiness"])("a committed save with failed %s refresh is saved-stale, never a false failure", async (kind) => {
    const { db, persisted, confirm } = await confirmationWorld();
    atChainWrite(db, { after: () => db.raw.run(kind === "chain" ? "DROP TABLE usage_events" : "DROP TABLE bot_model_chain_seats") });
    const response = await confirm();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ saved: true, refresh_needed: true, key: "apps.installation.savedRefreshNeeded",
      message: expect.any(String) });
    expect(body).toEqual(parseAppChainSave(body));
    expect(body).not.toHaveProperty("chain");
    expect(body).not.toHaveProperty("installation");
    expect(persisted()).toEqual({ mounts: [{ position: 1, bot_id: "ready-two" }, { position: 2, bot_id: "ready-one" }],
      marker: { stamp: expect.any(String) } });
  });

  test.each(["read", "write"])("precommit %s failure is a safe retry response and preserves mounts", async (kind) => {
    const { db, persisted, confirm } = await confirmationWorld();
    const before = persisted();
    if (kind === "read") db.raw.run("DROP TABLE bot_model_chain_seats");
    else atChainWrite(db, { before: () => { throw new Error("private-diagnostic"); } });
    const response = await confirm();
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ key: "apps.installation.saveFailed" });
    expect(JSON.stringify(body)).not.toMatch(/private-diagnostic|bot_model_chain_seats/);
    expect(persisted()).toEqual(before);
  });

  test("ordinary edits retain unavailable mounts, preserve unchanged confirmation, and allow clearing", async () => {
    const { db, persisted, confirm } = await confirmationWorld();
    expect((await confirm()).status).toBe(200);
    const saved = persisted();
    db.raw.run("UPDATE review_bots SET archived_at = datetime('now') WHERE id = 'ready-one'");
    const unchanged = await confirm({ botIds: ["ready-two", "ready-one"], confirmInstallation: false });
    expect(unchanged.status).toBe(200);
    expect(persisted()).toEqual(saved);
    expect(await unchanged.json()).toMatchObject({ refresh_needed: false, installation: { state: "pending", confirmed: true } });
    expect((await confirm({ botIds: ["ready-one", "ready-two"] })).status).toBe(200);
    expect(persisted().marker).toEqual({ stamp: null });
    expect((await confirm({ botIds: [] })).status).toBe(200);
    expect(persisted().mounts).toEqual([]);
    atChainWrite(db, { after: () => db.raw.run("DROP TABLE usage_events") });
    const stale = await confirm({ botIds: ["ready-two"] });
    expect(stale.status).toBe(200);
    expect(await stale.json()).toMatchObject({ saved: true, refresh_needed: true });
    expect(persisted().mounts).toEqual([{ position: 1, bot_id: "ready-two" }]);
  });
});

describe("PATCH /api/apps/:appId/chain", () => {
  test("the NUMERIC GitHub App id in the URL resolves to the row the store writes", async () => {
    const { db, internalId } = await world();
    // The owner's own chain starts with the App's bot (createApp wrote it).
    db.raw
      .prepare("INSERT OR IGNORE INTO review_bots (id, workspace_id, name, multiplier, created_at, updated_at) VALUES ('bot-extra', 'default', 'bot-extra', 1, datetime('now'), datetime('now'))")
      .run();

    const res = await patch(`/dashboard/default/api/apps/${GH_APP_ID}/chain`, "octocat", makeEnv(db), {
      botIds: ["bot-extra", internalId],
    });

    // NOT a mock: the route's own answer, from the store's write.
    expect(res.status).toBe(200);
    const body = (await res.json()) as { chain: Array<{ position: number; bot_id: string }> };
    expect(body.chain.map((row) => row.bot_id)).toEqual(["bot-extra", internalId]);
    expect(
      db.raw
        .query("SELECT position, bot_id FROM app_install_bots WHERE github_app_id = ? ORDER BY position")
        .all(internalId),
    ).toEqual([
      { position: 1, bot_id: "bot-extra" },
      { position: 2, bot_id: internalId },
    ]);
    db.raw.close();
  });

  test("an attachment-only workspace refuses a member and accepts a manager's ordinary PATCH", async () => {
    const { db, internalId } = await world();
    await createUser(db as DashboardD1, { login: "attach-member", role: "member" });
    db.raw.run(`INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
      SELECT 'default', id, 'member', datetime('now') FROM users WHERE github_login = 'attach-member'`);
    // No app_installations row: the workspace reaches the App only through its
    // live installation attachment, the state the detail read's capability missed.
    db.raw.run("DELETE FROM app_install_bots; DELETE FROM app_installations");
    db.raw
      .prepare(
        "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, 101, 'default', datetime('now'))",
      )
      .run(internalId);
    const chainOf = () =>
      db.raw.query("SELECT position, bot_id FROM app_install_bots WHERE github_app_id = ? ORDER BY position").all(internalId);
    const before = chainOf();

    const denied = await patch(`/dashboard/default/api/apps/${GH_APP_ID}/chain`, "attach-member", makeEnv(db), {
      botIds: [internalId],
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ key: "apps.installation.managerRequired" });
    expect(chainOf()).toEqual(before);

    const accepted = await patch(`/dashboard/default/api/apps/${GH_APP_ID}/chain`, "octocat", makeEnv(db), {
      botIds: [internalId],
    });
    expect(accepted.status).toBe(200);
    expect(chainOf()).toEqual([{ position: 1, bot_id: internalId }]);
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM app_installations WHERE github_app_id = ? AND workspace_id = 'default'").get(internalId),
    ).toEqual({ n: 1 });
    db.raw.close();
  });

  test("an unknown numeric id is 404 and writes nothing", async () => {
    const { db } = await world();
    const before = db.raw.query("SELECT COUNT(*) AS n FROM app_install_bots").get();
    const res = await patch(`/dashboard/default/api/apps/999999/chain`, "octocat", makeEnv(db), { botIds: [] });
    expect(res.status).toBe(404);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM app_install_bots").get()).toEqual(before);
    db.raw.close();
  });

  /**
   * The served chain product is what the Apps list parses, so a write past the
   * read bound must be refused HERE — otherwise the list it produced is a load
   * error nothing on the page can repair. The exact-bound case is the other
   * half: the writer and the reader must agree on the very last bit.
   */
  test("a chain whose product exceeds the bound is 400 and leaves the chain as it was", async () => {
    const { db, internalId } = await world();
    for (const [id, multiplier] of [["bot-1000a", 1000], ["bot-1000b", 1000], ["bot-4", 4]] as const) {
      db.raw
        .prepare("INSERT INTO review_bots (id, workspace_id, name, multiplier, created_at, updated_at) VALUES (?, 'default', ?, ?, datetime('now'), datetime('now'))")
        .run(id, id, multiplier);
    }
    const chainOf = () =>
      db.raw.query("SELECT position, bot_id FROM app_install_bots WHERE github_app_id = ? ORDER BY position").all(internalId);

    const res = await patch(`/dashboard/default/api/apps/${GH_APP_ID}/chain`, "octocat", makeEnv(db), {
      botIds: ["bot-1000a", "bot-1000b", "bot-4"],
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "the chain's combined multiplier is priced above what this workspace can be served",
      key: "apps.installation.chainTooLarge",
      message: expect.any(String),
    });
    expect(chainOf()).toEqual([{ position: 1, bot_id: internalId }]);
    db.raw.close();
  });

  test("a chain exactly at the bound is accepted and the served product parses", async () => {
    const { db } = await world();
    // 100 × 100 × 100 = 1,000,000 = CHAIN_MULTIPLIER_MAX.
    for (const [id, multiplier] of [["bot-100a", 100], ["bot-100b", 100], ["bot-100c", 100]] as const) {
      db.raw
        .prepare("INSERT INTO review_bots (id, workspace_id, name, multiplier, created_at, updated_at) VALUES (?, 'default', ?, ?, datetime('now'), datetime('now'))")
        .run(id, id, multiplier);
    }

    const res = await patch(`/dashboard/default/api/apps/${GH_APP_ID}/chain`, "octocat", makeEnv(db), {
      botIds: ["bot-100a", "bot-100b", "bot-100c"],
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { chain: Array<{ multiplier: number }> };
    const product = body.chain.reduce((acc, row) => acc * row.multiplier, 1);
    expect(product).toBe(CHAIN_MULTIPLIER_MAX);
    expect(isServedChainProduct(product)).toBe(true);
    db.raw.close();
  });

  test("rejects >100 botIds with 400 invalidSelection", async () => {
    const { db } = await world();
    const overLimit = Array.from({ length: 101 }, (_, i) => `bot-${i}`);
    const res = await patch(`/dashboard/default/api/apps/${GH_APP_ID}/chain`, "octocat", makeEnv(db), {
      botIds: overLimit,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ key: "apps.installation.invalidSelection" });
    db.raw.close();
  });
});
