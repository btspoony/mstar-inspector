import { afterEach, describe, expect, spyOn, test } from "bun:test";
import worker from "../../src/worker/index";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { enabledSandboxImages } from "../../src/contracts/sandbox-images";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import {
  parseApps,
  parseAppInstallationSetup,
  type AppInstallationSetupPayload,
  type AppsPayload,
  type InstallationBotChoice,
} from "../../src/spa/pages/data";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";

const SESSION_SECRET = ["test", "installation", "catalog", "session", "32-bytes"].join("-");
const databases: TestD1[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.raw.close(); });

async function world() {
  const db = createMigratedTestD1();
  databases.push(db);
  for (const login of ["manager", "member"]) await createUser(db, { login, role: "member" });
  db.raw.run(`INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
    SELECT 'default', id, CASE WHEN github_login = 'manager' THEN 'owner' ELSE 'member' END, datetime('now') FROM users;
    INSERT INTO workspaces (id, slug, name, created_at) VALUES ('official', 'official', 'Official', datetime('now'));
    INSERT INTO workspaces (id, slug, name, created_at) VALUES ('foreign', 'foreign', 'Foreign', datetime('now'));
    INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
    VALUES ('default', 'pro', 'active', datetime('now'), datetime('now'), '2099-01-01T00:00:00.000Z');`);
  const env = { DB: db, DEPLOYMENT_MODE: "saas", DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    GITHUB_OAUTH_CLIENT_ID: "fixture-client", GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    REVIEW_QUEUE: { send: async () => {} }, IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
  } as unknown as Env;
  return { db, env };
}

function app(db: TestD1, id: string, githubId: number, owner: string, shared = false, name = id) {
  db.raw.prepare(`INSERT INTO github_apps
    (id, github_app_id, name, github_name, github_slug, private_key_enc, webhook_secret_enc, created_by,
     scope, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'private-fixture', 'webhook-fixture', 'manager', ?, 'active', datetime('now'), datetime('now'))`)
    .run(id, githubId, name, name, id, shared ? "shared" : "owned");
  db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(id, owner);
}

function platform(db: TestD1, id: string) {
  db.raw.prepare("UPDATE workspaces SET default_app_id = ? WHERE id = 'official'").run(id);
  db.raw.run(`INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
    VALUES ('platform.official_workspace_id', 'official', datetime('now'), 'fixture')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
}

function mounted(db: TestD1, appId: string, ids: string[], confirmed = false) {
  db.raw.prepare(`INSERT INTO app_installations (github_app_id, workspace_id, created_at, bot_selection_confirmed_at)
    VALUES (?, 'default', datetime('now'), ?)`)
    .run(appId, confirmed ? "2026-01-01T00:00:00Z" : null);
  ids.forEach((id, index) => db.raw.prepare(`INSERT INTO app_install_bots
    (github_app_id, workspace_id, position, bot_id) VALUES (?, 'default', ?, ?)`)
    .run(appId, index + 1, id));
}

function bot(db: TestD1, id: string, ready = true, owner = "default", shared = false) {
  db.raw.prepare(`INSERT INTO review_bots
    (id, workspace_id, name, scope, sandbox_image_id, multiplier, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))`)
    .run(id, owner, id, shared ? "shared" : "owned", enabledSandboxImages().find((image) => image.runtime === "omp")!.id);
  if (!ready) return;
  db.raw.prepare(`INSERT INTO bot_model_chains (bot_id, name, chain, is_default, created_at, updated_at)
    VALUES (?, 'default', 'openai/example', 1, datetime('now'), datetime('now'))`).run(id);
  db.raw.prepare(`INSERT INTO bot_provider_keys (bot_id, provider, key_id, key_enc, created_at)
    VALUES (?, 'openai', 'fixture', 'nondecryptable-fixture-key', datetime('now'))`).run(id);
}

function installation(db: TestD1, appId: string, installationId: number, bound: string | null = null, removed = false) {
  db.raw.prepare(`INSERT INTO github_app_installations
    (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
    VALUES (?, ?, ?, 'fixture-org', datetime('now'), ?, ?)`)
    .run(`${appId}-${installationId}`, appId, installationId, bound, removed ? "2026-01-01" : null);
}

async function list(env: Env, login = "manager") {
  return worker.fetch(new Request("https://worker.local/dashboard/default/api/apps", {
    headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}` },
  }), env);
}

async function catalog(env: Env, login = "manager"): Promise<AppsPayload> {
  const response = await list(env, login);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).not.toHaveProperty("shared_apps");
  const parsed = parseApps(body);
  expect(parsed).not.toBeNull();
  return parsed!;
}

async function setup(env: Env, githubId: number | string, login = "manager") {
  return worker.fetch(new Request(`https://worker.local/dashboard/default/api/apps/${githubId}/installation-setup`, {
    headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}` },
  }), env);
}

type SetupBotRow = InstallationBotChoice & { eligible: boolean };

async function setupPayload(env: Env, githubId: number, login = "manager") {
  const response = await setup(env, githubId, login);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  const body = parseAppInstallationSetup(await response.json());
  expect(body).not.toBeNull();
  return body! as Omit<AppInstallationSetupPayload, "bots"> & { bots: SetupBotRow[] };
}

function capturing(db: TestD1, captured: string[]): TestD1 {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          captured.push(query);
          return target.prepare(query);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as TestD1;
}

describe("GET App installation setup", () => {
  test("shared Apps are member-readable before install-state; GET is pure and never contacts providers", async () => {
    const { db, env } = await world();
    app(db, "platform", 9101, "official", true); platform(db, "platform");
    bot(db, "draft", false); bot(db, "shared-ready", true, "foreign", true);
    bot(db, "private-bot", true, "foreign");
    bot(db, "shared-unready", false, "foreign", true);
    bot(db, "archived"); db.raw.run("UPDATE review_bots SET archived_at = datetime('now') WHERE id = 'archived'");
    const before = db.raw.query("SELECT total_changes() AS n").get();
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("no outbound requests"));
    try {
      for (const login of ["manager", "member"]) {
        const body = await setupPayload(env, 9101, login);
        expect(body.app).toMatchObject({ id: "platform", github_app_id: 9101, is_platform: true,
          installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 } });
        expect(body.can_manage).toBe(login === "manager");
        expect(body.shared_bot_allowed).toBe(true);
        expect(body.selected_bot_ids).toEqual([]);
        expect(body.bots.map((row) => row.id).sort()).toEqual(["archived", "draft", "shared-ready", "shared-unready"]);
        expect(body.bots.find((row) => row.id === "draft")).toEqual({ id: "draft", name: "draft", description: null,
          owned: true, eligible: true, can_manage: login === "manager", readiness: { ready: false, reason: "model_chain_missing" }, multiplier: 1 });
        expect(body.bots.find((row) => row.id === "shared-unready")).toEqual({ id: "shared-unready", name: "shared-unready",
          description: null, owned: false, eligible: true, can_manage: false, readiness: { ready: false, reason: "shared_unconfigured" }, multiplier: 1 });
        expect(body.bots.find((row) => row.id === "archived")?.can_manage).toBe(false);
        expect(JSON.stringify(body)).not.toMatch(/key_enc|private-fixture|webhook-fixture|nondecryptable|"model_chain":|"providers":/);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(db.raw.query("SELECT total_changes() AS n").get()).toEqual(before);
    } finally { fetchSpy.mockRestore(); }
  });

  test.each(["private", "unknown", "internal-row"])("opaque 404 for inaccessible App %s", async (id) => {
    const { db, env } = await world();
    app(db, "internal-row", 9102, "foreign"); bot(db, "internal-row", true, "foreign", true);
    const response = await setup(env, id === "private" ? 9102 : id === "unknown" ? 99999 : id);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ key: "apps.installation.appUnavailable" });
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  test("setup reports shared_bot_allowed from the resolved plan with no extra plan read", async () => {
    const { db, env } = await world();
    app(db, "own-flag", 9301, "default");
    bot(db, "ready-flag");
    const captured: string[] = [];
    const capturedEnv = { ...env, DB: capturing(db, captured) } as unknown as Env;
    const body = await setupPayload(capturedEnv, 9301);
    expect(body.shared_bot_allowed).toBe(true);
    // resolveDefaultApp and the route's own plan resolution read the plan; the
    // review_estimates derivation reads it once more when no covering catalog snapshot exists.
    const planReads = captured.filter((sql) => /FROM\s+(?:workspace_subscriptions|plans)\b/.test(sql));
    expect(planReads).toHaveLength(3);
  });

  test("setup reports spendable_credit_micros for Free SaaS with shared multiplier and null for unlimited/self-hosted", async () => {
    const { db, env } = await world();
    app(db, "platform", 9401, "official", true);
    platform(db, "platform");
    bot(db, "shared-06x", true, "official", true);
    db.raw.run("UPDATE review_bots SET shared_at = datetime('now'), multiplier = 0.6 WHERE id = 'shared-06x'");
    db.raw.run(
      `UPDATE workspace_subscriptions SET plan_id = 'free' WHERE workspace_id = 'default'`,
    );
    const effective = new Date(Date.now() - 60_000).toISOString();
    const maxVersion = (db.raw.query("SELECT MAX(version) AS v FROM quota_profiles").get() as { v: number }).v;
    db.raw
      .prepare(
        `INSERT INTO quota_profiles
           (id, version, effective_from, base_quick, base_standard, base_deep,
            rp_per_credit, byok_rate_bps, notes, created_at, created_by)
         VALUES ('quota-setup-10', ?, ?, 50, 100, 400, 100, 800, 'fixture', ?, 'fixture')`,
      )
      .run(maxVersion + 1, effective, effective);
    db.raw.run(
      `INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp)
       VALUES ('quota-setup-10', 'free', 1000), ('quota-setup-10', 'pro', 10000), ('quota-setup-10', 'unlimited', NULL)`,
    );
    const freeRes = await setup(env, 9401);
    expect(freeRes.status).toBe(200);
    const freeBody = (await freeRes.json()) as {
      spendable_credit_micros: number | null;
      review_estimates: { shared: { standard: { costMicros: number; reviews: number } } } | null;
    };
    expect(freeBody.spendable_credit_micros).toBe(10_000_000);
    expect(freeBody.review_estimates).not.toBeNull();
    expect(freeBody.review_estimates!.shared.standard.costMicros).toBe(600_000);
    expect(freeBody.review_estimates!.shared.standard.reviews).toBe(16);

    // Unlimited returns null spendable_credit_micros and null review_estimates.
    db.raw.run("UPDATE workspace_subscriptions SET plan_id = 'unlimited' WHERE workspace_id = 'default'");
    const unlimRes = await setup(env, 9401);
    expect(unlimRes.status).toBe(200);
    const unlimBody = (await unlimRes.json()) as {
      spendable_credit_micros: number | null;
      review_estimates: unknown;
    };
    expect(unlimBody.spendable_credit_micros).toBeNull();
    expect(unlimBody.review_estimates).toBeNull();

    // Self-hosted returns null spendable_credit_micros and null review_estimates.
    const selfHostedEnv = { ...env, DEPLOYMENT_MODE: "self-hosted" } as unknown as Env;
    const shRes = await setup(selfHostedEnv, 9401);
    expect(shRes.status).toBe(200);
    const shBody = (await shRes.json()) as {
      spendable_credit_micros: number | null;
      review_estimates: unknown;
    };
    expect(shBody.spendable_credit_micros).toBeNull();
    expect(shBody.review_estimates).toBeNull();
  });

  test("the legacy bind recovery is offered for every secret-less App the route admits", async () => {
    const { db, env } = await world();
    // The owner keeps the installation-wide bind for its own secret-less App
    // (its setup URL may be unavailable); a consumer keeps it for a shared one.
    app(db, "owned-legacy", 9201, "default");
    app(db, "shared-legacy", 9202, "foreign", true);

    const owned = await setupPayload(env, 9201);
    expect(owned.legacy_bind_available).toBe(true);
    expect(owned.connect_available).toBe(false);
    const shared = await setupPayload(env, 9202);
    expect(shared.legacy_bind_available).toBe(true);
    expect(shared.connect_available).toBe(false);

    // A credentialed App never offers the installation-wide bind: it attaches
    // through the App-user handoff.
    db.raw
      .prepare("UPDATE github_apps SET client_id = 'cid', client_secret_enc = 'enc' WHERE github_app_id = 9202")
      .run();
    const credentialed = await setupPayload(env, 9202);
    expect(credentialed.legacy_bind_available).toBe(false);
    expect(credentialed.connect_available).toBe(true);
  });

  test("a zero-padded id parses to the same App id and cannot escape its scope", async () => {
    const { db, env } = await world();
    app(db, "internal-row", 9102, "foreign"); bot(db, "internal-row", true, "foreign", true);
    // `09102` is a valid positive integer: it addresses App 9102 and answers
    // with the same opaque 404 a foreign App gets, so padding buys nothing.
    const response = await setup(env, "09102");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ key: "apps.installation.appUnavailable" });
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  test("raw missing mounts stay ordered and unconfigured owned Bots remain repairable after reload", async () => {
    const { db, env } = await world();
    app(db, "own", 9103, "default"); bot(db, "ready"); bot(db, "draft", false); bot(db, "missing");
    db.raw.run("UPDATE review_bots SET deleted_at = datetime('now') WHERE id = 'missing'");
    mounted(db, "own", ["missing", "ready", "draft"], true); installation(db, "own", 101, "default");
    for (let read = 0; read < 2; read++) {
      const body = await setupPayload(env, 9103);
      expect(body.selected_bot_ids).toEqual(["missing", "ready", "draft"]);
      expect(body.bots.some((row) => row.id === "missing")).toBe(false);
      expect(body.bots.find((row) => row.id === "draft")?.can_manage).toBe(true);
      expect(body.app.installation).toEqual({ state: "pending", next_step: "bots", confirmed: true, ready_bot_count: 1 });
    }
    expect(db.raw.query("SELECT bot_selection_confirmed_at AS stamp FROM app_installations").get())
      .toEqual({ stamp: "2026-01-01T00:00:00Z" });
  });

  test.each([false, true])("unconnected Apps ask for GitHub only and expose no pending installation candidates (repo mode %s)", async (repoMode) => {
    const { db, env } = await world();
    app(db, "shared", 9104, "official", true);
    if (repoMode) db.raw.run("UPDATE github_apps SET client_secret_enc = 'hidden-client-secret'");
    installation(db, "shared", 101); installation(db, "shared", 102, "foreign");
    installation(db, "shared", 103, null, true);
    const body = await setupPayload(env, 9104, "member");
    expect(body.app.installation).toMatchObject({ state: "not_installed", next_step: "github" });
    expect("pending_installations" in body).toBe(false);
    expect("pending_installations" in body.app).toBe(false);
    expect(JSON.stringify(body)).not.toMatch(/hidden-client-secret|bound_workspace|foreign/);
  });

  test("partial own installation attachment connects without a webhook; foreign attachments reveal neither owner nor readiness", async () => {
    const { db, env } = await world();
    app(db, "shared", 9105, "official", true); bot(db, "ready"); mounted(db, "shared", ["ready"], true);
    db.raw.run(`INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
      VALUES ('shared', 101, 'default', datetime('now'))`);
    expect((await setupPayload(env, 9105)).app.installation.state).toBe("installed");
    db.raw.run("UPDATE workspace_installations SET workspace_id = 'foreign'");
    const body = await setupPayload(env, 9105);
    expect(body.app.installation.state).toBe("not_installed");
    expect(JSON.stringify(body)).not.toMatch(/foreign/);
  });

  test("setup read failures are keyed retries rather than partial successful DTOs", async () => {
    const { db, env } = await world();
    app(db, "app", 9106, "default"); bot(db, "draft", false);
    db.raw.run("DROP TABLE bot_model_chain_seats");
    const response = await setup(env, 9106);
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ key: "apps.installation.readFailed" });
    expect(body).not.toHaveProperty("app");
    expect(JSON.stringify(body)).not.toContain("bot_model_chain_seats");
  });
});

describe("available App installation catalog", () => {
  test("platform comes first uninstalled; real shared Apps need no Bot and shared Bots cannot expose private Apps", async () => {
    const { db, env } = await world();
    app(db, "platform-row", 9001, "official", true, "Zulu");
    app(db, "own-shared", 9002, "default", true, "Alpha");
    app(db, "shared-no-bot", 9003, "foreign", true, "Alpha");
    app(db, "retained-private", 9004, "foreign");
    mounted(db, "retained-private", []);
    app(db, "private-same-id", 9005, "foreign");
    bot(db, "private-same-id", true, "foreign", true);
    platform(db, "platform-row");
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("no outbound requests"));
    try {
      const body = await catalog(env);
      expect(body.available_apps.map((row) => row.id)).toEqual([
        "platform-row", "own-shared", "shared-no-bot", "retained-private",
      ]);
      expect(body.available_apps.filter((row) => row.is_platform).map((row) => row.id)).toEqual(["platform-row"]);
      expect(body.available_apps[0]).toMatchObject({ github_app_id: 9001, owned: false,
        installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 } });
      expect(body.default_app?.platform_app).toEqual({ id: "platform-row", github_app_id: 9001,
        name: "Zulu", slug: "platform-row", installed: false });
      expect(body.apps.map((row) => row.bot_id).sort()).toEqual(["own-shared", "retained-private"]);
      expect(db.raw.query("SELECT COUNT(*) AS n FROM app_installations").get()).toEqual({ n: 1 });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); }
  });

  test("platform identity stays official when visible but unconfirmed, without redefining default membership", async () => {
    const { db, env } = await world();
    app(db, "official-row", 9011, "official", true, "Official identity");
    app(db, "lookalike", 9012, "default", true, "Official identity");
    platform(db, "official-row");
    mounted(db, "official-row", []);
    installation(db, "official-row", 101, "default");
    const body = await catalog(env);
    expect(body.available_apps[0]).toMatchObject({ id: "official-row", is_platform: true,
      installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 } });
    expect(body.available_apps[1]?.is_platform).toBe(false);
    expect(body.default_app?.platform_app?.installed).toBe(true);
  });

  test("an unresolved platform is null and does not designate a lookalike; retired catalog owners are absent", async () => {
    const { db, env } = await world();
    app(db, "lookalike", 9021, "default", true, "Platform");
    app(db, "retired", 9022, "foreign", true);
    db.raw.run("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = 'foreign'");
    const body = await catalog(env);
    expect(body.default_app?.platform_app).toBeNull();
    expect(body.available_apps.map((row) => row.id)).toEqual(["lookalike"]);
    expect(body.available_apps.every((row) => !row.is_platform)).toBe(true);
  });

  test("owner install-state alone does not finish installation", async () => {
    const { db, env } = await world();
    await createReviewBotsStore(db).createApp({ id: "new-app", githubAppId: 9031,
      githubSlug: "new-app", name: "New", workspaceId: "default", createdBy: "manager",
      privateKeyEnc: "private-fixture", webhookSecretEnc: "webhook-fixture", maxApps: null });
    const body = await catalog(env);
    expect(body.apps[0]?.installed).toBe(true);
    expect(body.available_apps[0]?.installation).toEqual({ state: "not_installed", next_step: "github",
      confirmed: false, ready_bot_count: 0 });
  });

  test.each([false, true])("safe owned and shared candidates require claim, repo mode %s", async (repoMode) => {
    const { db, env } = await world();
    for (const [id, numeric, owner, shared] of [["own", 9041, "default", false], ["shared", 9042, "official", true]] as const) {
      app(db, id, numeric, owner, shared);
      if (repoMode) db.raw.prepare("UPDATE github_apps SET client_secret_enc = 'secret-fixture' WHERE id = ?").run(id);
      installation(db, id, 101);
      installation(db, id, 102, "foreign");
      installation(db, id, 103, null, true);
    }
    for (const login of ["manager", "member"]) {
      const body = await catalog(env, login);
      for (const card of body.available_apps) {
        expect(card.installation).toMatchObject({ next_step: "github", confirmed: false });
        expect("pending_installations" in card).toBe(false);
      }
      expect(body.available_apps).not.toContainEqual(expect.objectContaining({ client_secret_enc: expect.anything() }));
    }
    expect(db.raw.query("SELECT COUNT(*) AS n FROM app_installations").get()).toEqual({ n: 0 });
  });

  test("confirmation needs connection and every raw mount ready, including unavailable mounted IDs", async () => {
    const { db, env } = await world();
    app(db, "app", 9051, "default");
    bot(db, "ready"); bot(db, "second");
    mounted(db, "app", ["ready", "second"], true);
    installation(db, "app", 101, "default");
    expect((await catalog(env)).available_apps[0]?.installation).toEqual({ state: "installed", next_step: null,
      confirmed: true, ready_bot_count: 2 });
    for (const sql of [
      "UPDATE review_bots SET archived_at = datetime('now') WHERE id = 'second'",
      "UPDATE review_bots SET archived_at = NULL, deleted_at = datetime('now') WHERE id = 'second'",
      "UPDATE review_bots SET deleted_at = NULL, workspace_id = 'foreign' WHERE id = 'second'",
      "UPDATE review_bots SET workspace_id = 'default' WHERE id = 'second'; DELETE FROM bot_provider_keys WHERE bot_id = 'second'",
    ]) {
      db.raw.run(sql);
      expect((await catalog(env)).available_apps[0]?.installation).toEqual({ state: "pending", next_step: "bots",
        confirmed: true, ready_bot_count: 1 });
      expect(db.raw.query("SELECT COUNT(*) AS n FROM app_install_bots WHERE github_app_id = 'app'").get()).toEqual({ n: 2 });
    }
    db.raw.run("UPDATE github_app_installations SET removed_at = datetime('now')");
    expect((await catalog(env)).available_apps[0]?.installation.state).toBe("not_installed");
  });

  test("copied ready mounts and confirmed empty mounts both remain pending", async () => {
    const { db, env } = await world();
    bot(db, "ready");
    app(db, "copied", 9061, "default"); mounted(db, "copied", ["ready"]); installation(db, "copied", 101, "default");
    app(db, "empty", 9062, "default"); mounted(db, "empty", [], true); installation(db, "empty", 102, "default");
    const body = await catalog(env);
    expect(body.available_apps.map((row) => row.installation)).toEqual([
      { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 1 },
      { state: "pending", next_step: "bots", confirmed: true, ready_bot_count: 0 },
    ]);
  });

  test("own partial installation attachments count before webhook, foreign and known-removed ones do not", async () => {
    const { db, env } = await world();
    app(db, "app", 9071, "official", true); bot(db, "ready"); mounted(db, "app", ["ready"], true);
    db.raw.run(`INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
      VALUES ('app', 101, 'default', datetime('now'))`);
    expect((await catalog(env)).available_apps[0]?.installation.state).toBe("installed");
    db.raw.run("UPDATE workspace_installations SET workspace_id = 'foreign'");
    expect((await catalog(env)).available_apps[0]?.installation.state).toBe("not_installed");
    db.raw.run("UPDATE workspace_installations SET workspace_id = 'default'");
    installation(db, "app", 101, null, true);
    expect((await catalog(env)).available_apps[0]?.installation.state).toBe("not_installed");
  });

  test("available_apps carries connect_available matching client_id and client_secret_enc across owned, platform, and unlinked shared Apps", async () => {
    const { db, env } = await world();
    app(db, "platform-cred", 9501, "official", true);
    app(db, "shared-cred", 9502, "foreign", true);
    app(db, "shared-no-secret", 9503, "foreign", true);
    app(db, "shared-no-client-id", 9504, "foreign", true);
    app(db, "own-cred", 9505, "default", false);
    app(db, "own-secretless", 9506, "default", false);
    platform(db, "platform-cred");

    db.raw.run("UPDATE github_apps SET client_id = 'cid-p', client_secret_enc = 'enc-p' WHERE id = 'platform-cred'");
    db.raw.run("UPDATE github_apps SET client_id = 'cid-s', client_secret_enc = 'enc-s' WHERE id = 'shared-cred'");
    db.raw.run("UPDATE github_apps SET client_id = 'cid-ns', client_secret_enc = NULL WHERE id = 'shared-no-secret'");
    db.raw.run("UPDATE github_apps SET client_id = NULL, client_secret_enc = 'enc-nc' WHERE id = 'shared-no-client-id'");
    db.raw.run("UPDATE github_apps SET client_id = 'cid-o', client_secret_enc = 'enc-o' WHERE id = 'own-cred'");

    const response = await list(env);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      available_apps: Array<{ id: string; connect_available: boolean }>;
    };
    const byId = Object.fromEntries(body.available_apps.map((row) => [row.id, row.connect_available]));
    expect(byId).toEqual({
      "platform-cred": true,
      "shared-cred": true,
      "shared-no-secret": false,
      "shared-no-client-id": false,
      "own-cred": true,
      "own-secretless": false,
    });
    expect(JSON.stringify(body.available_apps)).not.toMatch(/enc-p|enc-s|enc-o|enc-nc|cid-p|cid-s/);
  });

  test("readiness storage failure is a safe retry response, not an empty or unavailable catalog", async () => {
    const { db, env } = await world();
    app(db, "app", 9081, "default"); bot(db, "ready"); mounted(db, "app", ["ready"], true);
    installation(db, "app", 101, "default");
    db.raw.run("DROP TABLE bot_model_chain_seats");
    const response = await list(env);
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await response.json() as { key: string; message: string };
    expect(body.key).toBe("apps.installation.readFailed");
    expect(body.message).toMatch(/retry/i);
    expect(body).not.toHaveProperty("available_apps");
    expect(body.message).not.toContain("bot_model_chain_seats");
  });
});
