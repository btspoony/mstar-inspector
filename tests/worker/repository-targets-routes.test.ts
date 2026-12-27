import { afterEach, describe, expect, mock, spyOn, test, type Mock } from "bun:test";
import { Webhooks } from "@octokit/webhooks";
import worker from "../../src/worker/index";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import { syncSplitPair, createMigratedTestD1, seedDefaultMemberships, seedTarget, seedWorkspaceMember, type TestD1, syncReviewBotColumn } from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import type { Env } from "../../src/worker/env";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";
import { t } from "../../src/i18n";
import { logFields } from "../helpers/log-capture";

const SESSION_SECRET = ["test", "targets", "session", "secret", "32-bytes!"].join("-");
const TEST_KEY = Buffer.alloc(32, 7).toString("base64");
const APP_ID = 9401;
const OTHER_WS = "ws-foreign";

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

async function session(login: string): Promise<Record<string, string>> {
  return {
    Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
    Accept: "application/json",
  };
}


type FetchCall = { url: string; method: string; authorization: string | null };

function stubRepositories(
  answers: Record<number, Array<{ id: number; name: string; owner: string }>>,
  failingListings: readonly number[] = [],
): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get("authorization");
    calls.push({ url, method: init?.method ?? "GET", authorization });
    const mint = /\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
    if (mint) {
      const installationId = Number(mint[1]);
      if (answers[installationId] === undefined) return new Response("upstream boom", { status: 500 });
      return new Response(JSON.stringify({ token: `tok-${installationId}` }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("https://api.github.com/installation/repositories?")) {
      const installationId = Number(/^tok-(\d+)$/.exec(authorization?.replace(/^Bearer /, "") ?? "")?.[1]);
      const rows = failingListings.includes(installationId) ? undefined : answers[installationId];
      if (rows === undefined) return new Response("upstream boom", { status: 500 });
      const payload = rows.map((row) => ({ id: row.id, name: row.name, owner: { login: row.owner } }));
      return new Response(JSON.stringify({ total_count: payload.length, repositories: payload }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  return calls;
}

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});


type World = { db: TestD1; botId: string };

async function seededWorld(opts: { installations?: number[]; target?: boolean } = {}): Promise<World> {
  const db = createMigratedTestD1();
  await createUser(db, { login: "mallory", role: "member" });
  await createUser(db, { login: "trudy", role: "member" });
  seedDefaultMemberships(db, { mallory: "owner", trudy: "member" });
  const id = crypto.randomUUID();
  const box = createSecretbox(TEST_KEY);
  await createReviewBotsStore(db).createApp({
    id,
    githubSlug: "repo-bot",
    githubAppId: APP_ID,
    name: "repo-bot",
    privateKeyEnc: await box.encryptSecret(await testAppPem(), `github_apps.private_key_enc:${id}`),
    webhookSecretEnc: await box.encryptSecret("test-webhook", `github_apps.webhook_secret_enc:${id}`),
    createdBy: "mallory",
    workspaceId: "default",
    maxApps: null,
  });
  db.raw.prepare(
      `INSERT INTO github_apps (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
                                 created_by, status, scope, created_at, updated_at)
       VALUES ('bot-foreign', 'foreign-bot', 9402, 'foreign-bot', 'enc', 'enc', 'mallory',
               'active', 'owned', datetime('now'), datetime('now'))`,
    )
    .run();
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_by, created_at)
       VALUES (?, ?, ?, 'mallory', datetime('now'))`,
    )
    .run(OTHER_WS, OTHER_WS, OTHER_WS);
  await db
    .prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES ('bot-foreign', ?)")
    .bind(OTHER_WS)
    .run();
  seedTarget(db, "bot-foreign", {
    workspaceId: OTHER_WS,
    repoId: 777001,
    repoOwner: "foreign",
    repoName: "repo",
  });
  for (const installationId of opts.installations ?? []) {
    await createReviewBotsStore(db).upsertInstallation({
      appId: id,
      installationId,
      accountLogin: `org-${installationId}`,
      authoritative: true,
    });
    // The installation fact the add-repository walk reads: the workspace has
    // attached this installation, so its repositories are in scope.
    db.raw
      .prepare(
        "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, ?, 'default', datetime('now'))",
      )
      .run(id, installationId);
  }
  db.raw
    .prepare("UPDATE github_app_installations SET seen_at = '2026-01-01 00:00:00.000' WHERE app_id = ?")
    .run(id);
  if (opts.target !== false) {
    seedTarget(db, id, { workspaceId: "default", repoId: 555001, repoOwner: "acme", repoName: "api" });
  }
  return { db, botId: id };
}

const get = (db: TestD1, path: string, login: string): Promise<Response> =>
  session(login).then((headers) =>
    worker.fetch(new Request(`https://worker.local${path}`, { method: "GET", headers }), makeEnv(db)),
  );

const post = (db: TestD1, path: string, login: string, body: unknown): Promise<Response> =>
  session(login).then((headers) =>
    worker.fetch(
      new Request(`https://worker.local${path}`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      makeEnv(db),
    ),
  );


describe("GET /dashboard/:workspaceRef/api/targets", () => {
  function seedReview(
    db: TestD1,
    row: { id: string; targetId: string; botId: string; reviewedAt: string | null },
  ): void {
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, app_id, target_id)
         VALUES (?, 1, 'acme', 'api', ?, ?, ?, 'pass', ?, ?)`,
      )
      .run(
        row.id,
        Number(row.id.replace(/\D/g, "")) || 1,
        row.id,
        row.reviewedAt ?? new Date().toISOString().slice(0, 19).replace("T", " "),
        row.botId,
        row.targetId,
      );
  syncReviewBotColumn(db);
  }

  test("a live target carries its repository identity, its App name and no foreign row", async () => {
    const { db, botId } = await seededWorld({});
    db.raw
      .prepare("UPDATE github_apps SET github_name = 'Acme Inspector' WHERE id = ?")
      .run(botId);

    const res = await get(db, "/dashboard/default/api/targets", "trudy");

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      targets: Array<Record<string, unknown>>;
    };
    expect(body.targets).toHaveLength(1);
    const row = body.targets[0]!;
    expect(row.repo_id).toBe(555001);
    expect(row.repo_owner).toBe("acme");
    expect(row.repo_name).toBe("api");
    expect(row.app_name).toBe("Acme Inspector");
    expect(row.follow_workspace_defaults).toBe(0);
    expect(JSON.stringify(body)).not.toContain("foreign");
  });

  test("a target on a Bot owned by another workspace reports blocked while an owned target stays reviewable", async () => {
    const { db } = await seededWorld({});
    seedTarget(db, "bot-foreign", {
      workspaceId: "default",
      repoId: 555010,
      repoOwner: "acme",
      repoName: "revoked",
    });

    const res = await get(db, "/dashboard/default/api/targets", "trudy");

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      targets: Array<{ repo_name: string; blocked: boolean; blocked_reason: string | null }>;
    };
    const byName = new Map(body.targets.map((row) => [row.repo_name, row]));
    expect(byName.get("api")).toMatchObject({ blocked: false, blocked_reason: null });
    expect(byName.get("revoked")).toMatchObject({ blocked: true, blocked_reason: "bot_not_shared" });
  });

  test("a member of the foreign workspace sees its own target only", async () => {
    const { db } = await seededWorld({});
    db.raw
      .prepare("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) SELECT ?, id, 'owner', datetime('now') FROM users WHERE github_login = 'trudy'")
      .run(OTHER_WS);

    const res = await get(db, `/dashboard/${OTHER_WS}/api/targets`, "trudy");

    const body = (await res.json()) as { targets: Array<Record<string, unknown>> };
    expect(body.targets.map((row) => row.repo_name)).toEqual(["repo"]);
  });

  test("a 待安装 row reports repo_id null with its App name still resolved", async () => {
    const { db, botId } = await seededWorld({ target: false });
    seedTarget(db, botId, {
      workspaceId: "default",
      repoId: undefined,
      repoOwner: undefined,
      repoName: undefined,
    });
    db.raw
      .prepare("UPDATE review_targets SET repo_id = NULL, repo_owner = NULL, repo_name = NULL WHERE app_id = ?")
      .run(botId);

    const res = await get(db, "/dashboard/default/api/targets", "mallory");

    const body = (await res.json()) as { targets: Array<Record<string, unknown>> };
    expect(body.targets).toHaveLength(1);
    expect(body.targets[0]!.repo_id).toBeNull();
    expect(body.targets[0]!.app_name).toBe("repo-bot");
  });

  test("each row carries its review total and its last-7-day count", async () => {
    const { db, botId } = await seededWorld({});
    const webId = seedTarget(db, botId, {
      workspaceId: "default",
      repoId: 555002,
      repoOwner: "acme",
      repoName: "web",
    });
    const docsId = seedTarget(db, botId, {
      workspaceId: "default",
      repoId: 555003,
      repoOwner: "acme",
      repoName: "docs",
    });
    const apiId = (
      db.raw
        .query("SELECT id FROM review_targets WHERE app_id = ? AND repo_id = 555001")
        .get(botId) as { id: string }
    ).id;
    seedReview(db, { id: "r-old-1", targetId: apiId, botId, reviewedAt: "2025-01-01 00:00:00" });
    seedReview(db, { id: "r-old-2", targetId: apiId, botId, reviewedAt: "2025-02-01 00:00:00" });
    seedReview(db, { id: "r-now-1", targetId: webId, botId, reviewedAt: null });
    void docsId;

    const res = await get(db, "/dashboard/default/api/targets", "trudy");

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      targets: Array<{ repo_name: string; reviews_total: number; reviews_7d: number; last_reviewed_at: string | null }>;
    };
    const byName = new Map(body.targets.map((row) => [row.repo_name, row]));
    expect(byName.get("api")?.reviews_total).toBe(2);
    expect(byName.get("api")?.reviews_7d).toBe(0);
    expect(byName.get("api")?.last_reviewed_at).toBe("2025-02-01 00:00:00");
    expect(byName.get("web")?.reviews_total).toBe(1);
    expect(byName.get("web")?.reviews_7d).toBe(1);
    expect(byName.get("docs")?.reviews_total).toBe(0);
    expect(byName.get("docs")?.reviews_7d).toBe(0);
  });

  test("the list is review-descending, with never-reviewed rows last", async () => {
    const { db, botId } = await seededWorld({});
    const apiId = (
      db.raw
        .query("SELECT id FROM review_targets WHERE app_id = ? AND repo_id = 555001")
        .get(botId) as { id: string }
    ).id;
    db.raw
      .prepare("UPDATE review_targets SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?")
      .run(apiId);
    const webId = seedTarget(db, botId, {
      workspaceId: "default",
      repoId: 555002,
      repoOwner: "acme",
      repoName: "web",
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    seedTarget(db, botId, {
      workspaceId: "default",
      repoId: 555003,
      repoOwner: "acme",
      repoName: "docs",
      createdAt: "2026-01-03T00:00:00.000Z",
    });
    seedReview(db, { id: "r-api", targetId: apiId, botId, reviewedAt: "2025-01-01 00:00:00" });
    seedReview(db, { id: "r-web", targetId: webId, botId, reviewedAt: null });

    const res = await get(db, "/dashboard/default/api/targets", "trudy");

    const body = (await res.json()) as { targets: Array<{ repo_name: string }> };
    expect(body.targets.map((row) => row.repo_name)).toEqual(["web", "api", "docs"]);
  });
});


describe("GET /dashboard/:workspaceRef/api/apps/:appId/installation-repositories", () => {
  test("two installations are walked once each and deduped by repo id", async () => {
    const { db } = await seededWorld({ installations: [11, 12] });
    const calls = stubRepositories({
      11: [
        { id: 501, name: "api", owner: "acme" },
        { id: 502, name: "web", owner: "acme" },
      ],
      12: [
        { id: 502, name: "web", owner: "acme" },
        { id: 503, name: "docs", owner: "other" },
      ],
    });

    const res = await get(db, `/dashboard/default/api/apps/${APP_ID}/installation-repositories`, "mallory");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      repositories: [
        { repo_id: 501, owner: "acme", name: "api", claimed: false, claim_state: "claimed" },
        { repo_id: 502, owner: "acme", name: "web", claimed: false, claim_state: "claimed" },
        { repo_id: 503, owner: "other", name: "docs", claimed: false, claim_state: "claimed" },
      ],
      degraded: false,
    });
    expect(calls).toHaveLength(4);
    const mints = calls.filter((call) => call.url.endsWith("/access_tokens"));
    expect(mints.map((call) => call.url)).toEqual([
      "https://api.github.com/app/installations/11/access_tokens",
      "https://api.github.com/app/installations/12/access_tokens",
    ]);
    expect(mints.map((call) => call.method)).toEqual(["POST", "POST"]);
    expect(mints.every((call) => /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(call.authorization ?? ""))).toBe(true);
    const listings = calls.filter((call) => !call.url.endsWith("/access_tokens"));
    expect(listings.map((call) => call.url)).toEqual([
      "https://api.github.com/installation/repositories?per_page=100",
      "https://api.github.com/installation/repositories?per_page=100",
    ]);
    expect(listings.map((call) => call.authorization)).toEqual(["Bearer tok-11", "Bearer tok-12"]);
  });

  test("a former consumer's retained target never walks an unclaimed row; the owner still does", async () => {
    // After an unshare the consumer keeps its target, so it can still reach the
    // App through that relation — but it must only ever act on ITS OWN claim, not
    // on the unclaimed rows it could otherwise take.
    const db = createMigratedTestD1();
    await createUser(db, { login: "mallory", role: "member" });
    await createUser(db, { login: "trudy", role: "member" });
    await createUser(db, { login: "carl", role: "member" });
    // mallory manages `default` (the former consumer) and OTHER_WS (the owner).
    await createUser(db, { login: "carol", role: "member" });
    seedDefaultMemberships(db, { mallory: "owner", carol: "member" });
    db.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'carl', datetime('now'))")
      .run(OTHER_WS, OTHER_WS, OTHER_WS);
    seedWorkspaceMember(db, OTHER_WS, "mallory", "owner");
    seedWorkspaceMember(db, OTHER_WS, "trudy", "member");

    const id = crypto.randomUUID();
    const box = createSecretbox(TEST_KEY);
    // An OWNED App of OTHER_WS: the consumer reaches it, it is not shared.
    await createReviewBotsStore(db).createApp({
      id,
      githubSlug: "consumer-bot",
      githubAppId: 9501,
      name: "consumer-bot",
      privateKeyEnc: await box.encryptSecret(await testAppPem(), `github_apps.private_key_enc:${id}`),
      webhookSecretEnc: await box.encryptSecret("test-webhook", `github_apps.webhook_secret_enc:${id}`),
      createdBy: "mallory",
      workspaceId: OTHER_WS,
      maxApps: null,
    });
    // `default`'s retained relation: a target that predates the unshare.
    seedTarget(db, id, { workspaceId: "default", repoId: 990001, repoOwner: "acme", repoName: "kept" });
    // Three live installations: one unclaimed, one claimed by the consumer
    // itself, one claimed by the owner.
    for (const installationId of [41, 42, 43]) {
      await createReviewBotsStore(db).upsertInstallation({
        appId: id,
        installationId,
        accountLogin: `org-${installationId}`,
        authoritative: true,
      });
    }
    await db
      .prepare("UPDATE github_app_installations SET bound_workspace_id = CASE installation_id WHEN 42 THEN 'default' ELSE ? END WHERE installation_id IN (42, 43)")
      .bind(OTHER_WS)
      .run();

    const calls = stubRepositories({
      41: [{ id: 990002, name: "unclaimed", owner: "acme" }],
      42: [{ id: 990003, name: "own", owner: "acme" }],
      43: [{ id: 990004, name: "owner", owner: "acme" }],
    });

    // The former consumer: only its own claim is walked.
    const consumer = await get(db, `/dashboard/default/api/apps/9501/installation-repositories`, "mallory");
    expect(consumer.status).toBe(200);
    expect(await consumer.json()).toEqual({
      repositories: [{ repo_id: 990003, owner: "acme", name: "own", claimed: false, claim_state: "claimed" }],
      degraded: false,
    });
    const consumerMints = calls.filter((call) => call.url.endsWith("/access_tokens")).map((call) => call.url);
    expect(consumerMints).toEqual(["https://api.github.com/app/installations/42/access_tokens"]);

    // The owner of the App: its own claim plus the unclaimed row.
    calls.length = 0;
    const owner = await get(db, `/dashboard/${OTHER_WS}/api/apps/9501/installation-repositories`, "mallory");
    expect(owner.status).toBe(200);
    const ownerMints = calls.filter((call) => call.url.endsWith("/access_tokens")).map((call) => call.url);
    // The owner walks its OWN claim (43) and the unclaimed row (41) — never
    // the former consumer's claim (42).
    expect(ownerMints.sort()).toEqual([
      "https://api.github.com/app/installations/41/access_tokens",
      "https://api.github.com/app/installations/43/access_tokens",
    ]);
  });

  test("an owned App never walks an installation claimed by another live workspace", async () => {
    // DEBT-02: after an unshare, a consumer's claim survives. The owner's walker
    // must act on its own claim and the unclaimed rows only — never mint a token
    // for someone else's live claim.
    const { db } = await seededWorld({ installations: [31, 32, 33] });
    const boundElsewhere = async (id: number, workspace: string | null): Promise<void> => {
      await db
        .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE installation_id = ?")
        .bind(workspace, id)
        .run();
    };
    await boundElsewhere(31, OTHER_WS); // another LIVE workspace's claim
    await boundElsewhere(32, "default"); // this workspace's own claim
    const calls = stubRepositories({
      32: [{ id: 401, name: "own", owner: "acme" }],
      33: [{ id: 402, name: "free", owner: "acme" }],
    });

    const res = await get(db, `/dashboard/default/api/apps/${APP_ID}/installation-repositories`, "mallory");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      repositories: [
        { repo_id: 401, owner: "acme", name: "own", claimed: false, claim_state: "claimed" },
        { repo_id: 402, owner: "acme", name: "free", claimed: false, claim_state: "claimed" },
      ],
      degraded: false,
    });
    const mints = calls.filter((call) => call.url.endsWith("/access_tokens")).map((call) => call.url);
    expect(mints).toEqual([
      "https://api.github.com/app/installations/32/access_tokens",
      "https://api.github.com/app/installations/33/access_tokens",
    ]);
    expect(mints).not.toContain("https://api.github.com/app/installations/31/access_tokens");
  });

  test("a failed token mint degrades that installation only", async () => {
    const { db } = await seededWorld({ installations: [61, 62] });
    const calls = stubRepositories({ 62: [{ id: 611, name: "api", owner: "acme" }] });

    const res = await get(db, `/dashboard/default/api/apps/${APP_ID}/installation-repositories`, "mallory");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      repositories: [{ repo_id: 611, owner: "acme", name: "api", claimed: false, claim_state: "claimed" }],
      degraded: true,
    });
    expect(calls.filter((call) => call.url.includes("/installation/repositories"))).toHaveLength(1);
  });

  test("a failed listing degrades that installation only", async () => {
    const { db } = await seededWorld({ installations: [71, 72] });
    const calls = stubRepositories(
      { 71: [{ id: 801, name: "api", owner: "acme" }], 72: [{ id: 802, name: "web", owner: "acme" }] },
      [71],
    );

    const res = await get(db, `/dashboard/default/api/apps/${APP_ID}/installation-repositories`, "mallory");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      repositories: [{ repo_id: 802, owner: "acme", name: "web", claimed: false, claim_state: "claimed" }],
      degraded: true,
    });
    expect(calls.filter((call) => call.url.includes("/installation/repositories"))).toHaveLength(2);
  });

  test("every installation failing to list is a 502", async () => {
    const { db } = await seededWorld({ installations: [81, 82] });
    const calls = stubRepositories(
      { 81: [{ id: 901, name: "api", owner: "acme" }], 82: [{ id: 902, name: "web", owner: "acme" }] },
      [81, 82],
    );

    const res = await get(db, `/dashboard/default/api/apps/${APP_ID}/installation-repositories`, "mallory");

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "installation_repositories_unavailable" });
    expect(calls.filter((call) => call.url.includes("/installation/repositories"))).toHaveLength(2);
  });

  test("a repository a SIBLING workspace already holds on this bot is marked claimed", async () => {
    const { db, botId } = await seededWorld({ installations: [11] });
    stubRepositories({
      11: [
        { id: 777001, owner: "foreign", name: "repo" },
        { id: 555001, owner: "acme", name: "api" },
        { id: 556001, owner: "acme", name: "free" },
      ],
    });
    seedTarget(db, botId, {
      workspaceId: OTHER_WS,
      repoId: 777001,
      repoOwner: "foreign",
      repoName: "repo",
    });

    const res = await get(db, `/dashboard/default/api/apps/${APP_ID}/installation-repositories`, "mallory");

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      repositories: Array<{ repo_id: number; claimed: boolean; claim_state: string }>;
    };
    const byId = new Map(body.repositories.map((row) => [row.repo_id, row]));
    // The App owner sees its own rows; another workspace's target is hidden
    // (the owner-wide walk never widens repository-level ownership).
    expect(byId.has(777001)).toBe(false);
    expect(byId.get(555001)?.claimed).toBe(true);
    expect(byId.get(556001)?.claimed).toBe(false);
    // The App owner is admitted to every walked repository without a claim.
    expect([...byId.values()].every((row) => row.claim_state === "claimed")).toBe(true);
  });

  test("an unclaimed migrated row claims its repository by owner/name too", async () => {
    const { db, botId } = await seededWorld({ target: false, installations: [11] });
    seedTarget(db, botId, {
      workspaceId: "default",
      repoId: undefined,
      repoOwner: "acme",
      repoName: "migrated",
    });
    db.raw
      .prepare(
        "UPDATE review_targets SET repo_id = NULL, repo_owner = 'acme', repo_name = 'migrated' WHERE app_id = ?",
      )
      .run(botId);
    stubRepositories({
      11: [
        { id: 900001, owner: "acme", name: "migrated" },
        { id: 900002, owner: "acme", name: "fresh" },
      ],
    });

    const res = await get(db, `/dashboard/default/api/apps/${APP_ID}/installation-repositories`, "mallory");

    const body = (await res.json()) as { repositories: Array<{ repo_id: number; claimed: boolean }> };
    const byId = new Map(body.repositories.map((row) => [row.repo_id, row.claimed]));
    expect(byId.get(900001)).toBe(true);
    expect(byId.get(900002)).toBe(false);
  });

  test("an installation with zero repositories answers 200 [] rather than an error", async () => {
    const { db } = await seededWorld({ installations: [21] });
    stubRepositories({ 21: [] });

    const res = await get(db, `/dashboard/default/api/apps/${APP_ID}/installation-repositories`, "mallory");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ repositories: [], degraded: false });
  });

  test("one failed installation degrades the list instead of failing it", async () => {
    const { db } = await seededWorld({ installations: [31, 32] });
    stubRepositories({ 31: [{ id: 601, name: "api", owner: "acme" }] });

    const res = await get(db, `/dashboard/default/api/apps/${APP_ID}/installation-repositories`, "mallory");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      repositories: [{ repo_id: 601, owner: "acme", name: "api", claimed: false, claim_state: "claimed" }],
      degraded: true,
    });
  });

  test("every installation failing is a 502 — the dialog has nothing to offer", async () => {
    const { db } = await seededWorld({ installations: [41, 42] });
    stubRepositories({});

    const res = await get(db, `/dashboard/default/api/apps/${APP_ID}/installation-repositories`, "mallory");

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "installation_repositories_unavailable" });
  });

  test("a plain member reads repository names and ids", async () => {
    const { db } = await seededWorld({ installations: [51] });
    stubRepositories({ 51: [{ id: 701, name: "api", owner: "acme" }] });

    const res = await get(db, `/dashboard/default/api/apps/${APP_ID}/installation-repositories`, "trudy");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      repositories: [{ repo_id: 701, owner: "acme", name: "api", claimed: false, claim_state: "claimed" }],
      degraded: false,
    });
  });

  test("a member's refresh=1 reuses the cached listing; a manager's forces a new walk", async () => {
    const { db } = await seededWorld({ installations: [91] });
    const calls = stubRepositories({ 91: [{ id: 911, name: "api", owner: "acme" }] });
    const path = `/dashboard/default/api/apps/${APP_ID}/installation-repositories`;

    expect((await get(db, path, "trudy")).status).toBe(200);
    expect(calls).toHaveLength(2);

    // Warm listing: the member's cached read mints nothing and walks nothing.
    calls.length = 0;
    const member = await get(db, `${path}?refresh=1`, "trudy");
    expect(member.status).toBe(200);
    expect(await member.json()).toEqual({
      repositories: [{ repo_id: 911, owner: "acme", name: "api", claimed: false, claim_state: "claimed" }],
      degraded: false,
    });
    expect(calls).toEqual([]);

    const manager = await get(db, `${path}?refresh=1`, "mallory");
    expect(manager.status).toBe(200);
    expect(calls.filter((call) => call.url.endsWith("/access_tokens")).map((call) => call.url)).toEqual([
      "https://api.github.com/app/installations/91/access_tokens",
    ]);
    expect(calls.filter((call) => call.url.includes("/installation/repositories"))).toHaveLength(1);
  });
});


describe("POST /dashboard/:workspaceRef/api/targets", () => {
  const INSTALLATION = 11;
  const grant = (repositories: Array<{ id: number; owner: string; name: string }>) =>
    stubRepositories({ [INSTALLATION]: repositories });

  const postSaas = (db: TestD1, path: string, login: string, body: unknown): Promise<Response> =>
    session(login).then((headers) =>
      worker.fetch(
        new Request(`https://worker.local${path}`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        { ...makeEnv(db), DEPLOYMENT_MODE: "saas" },
      ),
    );

  function seedSubscription(db: TestD1, planId: string): void {
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
         VALUES ('default', ?, 'active', '2026-10-24T00:00:00.000Z', '2026-10-24T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`,
      )
      .run(planId);
  }

  /** Point the workspace's chain at a bot ANOTHER workspace shares, so only the plan can admit a delivery. */
  function mountSharedBotOnly(db: TestD1, appId: string): void {
    const botId = crypto.randomUUID();
    db.raw
      .prepare(
        `INSERT INTO review_bots (id, workspace_id, name, scope, shared_at, multiplier, created_at, updated_at)
         VALUES (?, ?, 'shared-only', 'shared', datetime('now'), 1, datetime('now'), datetime('now'))`,
      )
      .run(botId, OTHER_WS);
    db.raw
      .prepare("UPDATE app_install_bots SET bot_id = ? WHERE github_app_id = ? AND workspace_id = 'default'")
      .run(botId, appId);
  }

  const defaultTargets = (db: TestD1): number =>
    (db.raw
      .query("SELECT COUNT(*) AS n FROM review_targets WHERE workspace_id = 'default' AND deleted_at IS NULL")
      .get() as { n: number }).n;

  /** Pin the seeded App as the platform App, so the Free add-repository gate admits it. */
  function makePlatformApp(db: TestD1, appId: string): void {
    db.raw
      .prepare("UPDATE github_apps SET scope = 'shared', shared_at = datetime('now') WHERE id = ?")
      .run(appId);
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.official_workspace_id', 'default', datetime('now'), 'fixture')
         ON CONFLICT(key) DO UPDATE SET value = 'default'`,
      )
      .run();
    db.raw.prepare("UPDATE workspaces SET default_app_id = ? WHERE id = 'default'").run(appId);
    // A shared App's installations are read through their workspace binding, so
    // the fixture's installation must be bound for the walk to see it.
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = 'default' WHERE app_id = ?")
      .run(appId);
  }

  test("a chain that can only execute through a shared bot refuses under a plan without the capability", async () => {
    const { db, botId } = await seededWorld({ target: false, installations: [INSTALLATION] });
    // The Free add-repository gate only admits the platform App; make this one
    // it, so the refusal under test is the shared-bot entitlement itself.
    makePlatformApp(db, botId);
    // The runtime switch now defaults Free shared bots ON; turn it off so the
    // refusal under test is the absent plan capability itself.
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.free_shared_bot_allowed', '0', datetime('now'), 'fixture')
         ON CONFLICT(key) DO UPDATE SET value = '0'`,
      )
      .run();
    mountSharedBotOnly(db, botId);
    // The fixture's point: the chain really does need the plan's capability.
    expect(await createReviewBotsStore(db).chainNeedsSharedBot(botId, "default")).toBe(true);
    grant([{ id: 801, owner: "acme", name: "api" }]);

    const res = await postSaas(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [{ repo_id: 801, owner: "acme", name: "api" }],
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      key: "targets.addDialog.sharedBotNotInPlan",
      params: { plan: "free" },
      // `message` is that key rendered in `en` for logs and support; resolve it
      // from the dictionary so a copy edit does not fail this assertion.
      message: t("en", "targets.addDialog.sharedBotNotInPlan", { plan: "free" }),
    });
    expect(defaultTargets(db)).toBe(0);
  });

  test("the same creation succeeds under a plan that includes the shared bot", async () => {
    const { db, botId } = await seededWorld({ target: false, installations: [INSTALLATION] });
    mountSharedBotOnly(db, botId);
    seedSubscription(db, "pro");
    grant([{ id: 801, owner: "acme", name: "api" }]);

    const res = await postSaas(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [{ repo_id: 801, owner: "acme", name: "api" }],
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { created: Array<{ repo_id: number }>; duplicates: unknown[] };
    expect(body.created.map((row) => row.repo_id)).toEqual([801]);
    expect(defaultTargets(db)).toBe(1);
  });

  test("the free plan no longer creates through its own App: the platform requirement refuses it", async () => {
    const { db, botId } = await seededWorld({ target: false, installations: [INSTALLATION] });
    expect(await createReviewBotsStore(db).chainNeedsSharedBot(botId, "default")).toBe(false);
    grant([{ id: 801, owner: "acme", name: "api" }]);

    const res = await postSaas(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [{ repo_id: 801, owner: "acme", name: "api" }],
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "platform_app_unavailable" });
    expect(defaultTargets(db)).toBe(0);
  });

  test("a downgrade during the installation walk refuses the insert, not a duplicate", async () => {
    const { db, botId } = await seededWorld({ target: false, installations: [INSTALLATION] });
    // Paid at the route's pre-check; the walk is where the downgrade lands.
    seedSubscription(db, "pro");
    grant([{ id: 801, owner: "acme", name: "api" }]);
    const upstream = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await upstream(input, init);
      db.raw
        .prepare("UPDATE workspace_subscriptions SET plan_id = 'free' WHERE workspace_id = 'default'")
        .run();
      return response;
    }) as typeof fetch;

    const res = await postSaas(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [{ repo_id: 801, owner: "acme", name: "api" }],
    });

    expect(res.status).toBe(409);
    // The downgrade lands during the walk: the request-wide gate re-read after
    // the walk refuses the whole request before any repository is written.
    expect(await res.json()).toEqual({ error: "platform_app_unavailable", created: [], duplicates: [], refused: [] });
    expect(defaultTargets(db)).toBe(0);
  });

  test("a downgrade that also hides the platform App answers platform_app_not_installed", async () => {
    const { db, botId } = await seededWorld({ target: false, installations: [INSTALLATION] });
    seedSubscription(db, "pro");
    makePlatformApp(db, botId);
    grant([{ id: 801, owner: "acme", name: "api" }]);
    const upstream = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await upstream(input, init);
      db.raw
        .prepare("UPDATE workspace_subscriptions SET plan_id = 'free' WHERE workspace_id = 'default'")
        .run();
      db.raw.prepare("DELETE FROM app_workspaces WHERE app_id = ?").run(botId);
      // The chain row references the install state, so it goes first.
      db.raw
        .prepare("DELETE FROM app_install_bots WHERE github_app_id = ? AND workspace_id = 'default'")
        .run(botId);
      db.raw
        .prepare("DELETE FROM app_installations WHERE github_app_id = ? AND workspace_id = 'default'")
        .run(botId);
      return response;
    }) as typeof fetch;

    const res = await postSaas(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [{ repo_id: 801, owner: "acme", name: "api" }],
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "platform_app_not_installed", created: [], duplicates: [], refused: [] });
    expect(defaultTargets(db)).toBe(0);
  });

  test("a downgrade during the walk refuses the whole request before any write", async () => {
    const { db, botId } = await seededWorld({ installations: [INSTALLATION] });
    seedSubscription(db, "pro");
    grant([
      { id: 555001, owner: "acme", name: "api" },
      { id: 801, owner: "acme", name: "new" },
    ]);
    const upstream = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await upstream(input, init);
      db.raw
        .prepare("UPDATE workspace_subscriptions SET plan_id = 'free' WHERE workspace_id = 'default'")
        .run();
      return response;
    }) as typeof fetch;

    const res = await postSaas(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [
        { repo_id: 555001, owner: "acme", name: "api" },
        { repo_id: 801, owner: "acme", name: "new" },
      ],
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "platform_app_unavailable", created: [], duplicates: [], refused: [] });
    expect(defaultTargets(db)).toBe(1); // the pre-existing row, unchanged
  });

  test("one target per selected repository, each inheriting the workspace defaults", async () => {
    const { db } = await seededWorld({ target: false, installations: [INSTALLATION] });
    grant([
      { id: 801, owner: "acme", name: "api" },
      { id: 802, owner: "acme", name: "web" },
    ]);

    const res = await post(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: (await createReviewBotsStore(db).getScopedAppByGithubId(APP_ID, "default"))!.id,
      repositories: [
        { repo_id: 801, owner: "acme", name: "api" },
        { repo_id: 802, owner: "acme", name: "web" },
      ],
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      created: Array<{ target_id: string; repo_id: number }>;
      duplicates: unknown[];
    };
    expect(body.created.map((row) => row.repo_id)).toEqual([801, 802]);
    expect(body.duplicates).toEqual([]);
    const rows = db.raw
      .query(
        "SELECT workspace_id, follow_workspace_defaults FROM review_targets WHERE workspace_id = 'default' AND deleted_at IS NULL",
      )
      .all() as Array<{ workspace_id: string; follow_workspace_defaults: number }>;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.follow_workspace_defaults === 1)).toBe(true);
  });

  test("a duplicate lands in `duplicates` and never rolls back the rows created with it", async () => {
    const { db, botId } = await seededWorld({ installations: [INSTALLATION] });
    grant([
      { id: 555001, owner: "acme", name: "api" },
      { id: 901, owner: "acme", name: "new" },
    ]);

    const res = await post(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [
        { repo_id: 555001, owner: "acme", name: "api" },
        { repo_id: 901, owner: "acme", name: "new" },
      ],
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      created: Array<{ repo_id: number }>;
      duplicates: Array<{ repo_id: number; owner: string; name: string }>;
    };
    expect(body.created.map((row) => row.repo_id)).toEqual([901]);
    expect(body.duplicates).toEqual([{ repo_id: 555001, owner: "acme", name: "api" }]);
    const repoIds = (
      db.raw
        .query("SELECT repo_id FROM review_targets WHERE workspace_id = 'default' AND deleted_at IS NULL")
        .all() as Array<{ repo_id: number }>
    ).map((row) => row.repo_id);
    expect(repoIds.sort((a, b) => a - b)).toEqual([901, 555001]);
  });

  test("the same repository under ANOTHER bot is a separate claim", async () => {
    const { db } = await seededWorld({ target: false, installations: [INSTALLATION] });
    grant([{ id: 777001, owner: "foreign", name: "repo" }]);

    const res = await post(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: (await createReviewBotsStore(db).getScopedAppByGithubId(APP_ID, "default"))!.id,
      repositories: [{ repo_id: 777001, owner: "foreign", name: "repo" }],
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { created: unknown[]; duplicates: unknown[] };
    expect(body.created).toHaveLength(1);
    expect(body.duplicates).toEqual([]);
    const holders = db.raw
      .query("SELECT app_id FROM review_targets WHERE repo_id = 777001 ORDER BY workspace_id")
      .all() as Array<{ app_id: string }>;
    expect(holders).toHaveLength(2);
    expect(new Set(holders.map((row) => row.app_id)).size).toBe(2);
  });

  test("an id the App does not grant refuses the whole request and writes nothing", async () => {
    const { db, botId } = await seededWorld({ target: false, installations: [INSTALLATION] });
    grant([{ id: 801, owner: "acme", name: "api" }]);

    const res = await post(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [
        { repo_id: 801, owner: "acme", name: "api" },
        { repo_id: 802, owner: "acme", name: "stolen" },
      ],
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "repository_not_installed", repo_ids: [802] });
    expect(
      (db.raw.query("SELECT COUNT(*) AS n FROM review_targets WHERE workspace_id = 'default'").get() as { n: number })
        .n,
    ).toBe(0);
  });

  test("a failed installation walk refuses the request (fail closed) and writes nothing", async () => {
    const { db, botId } = await seededWorld({ target: false, installations: [INSTALLATION] });
    stubRepositories({});

    const res = await post(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [{ repo_id: 801, owner: "acme", name: "api" }],
    });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "installation_repositories_unavailable" });
    expect(
      (db.raw.query("SELECT COUNT(*) AS n FROM review_targets WHERE workspace_id = 'default'").get() as { n: number })
        .n,
    ).toBe(0);
  });

  test("an empty selection is a 400 with nothing written and no installation walked", async () => {
    const { db, botId } = await seededWorld({ target: false, installations: [INSTALLATION] });
    const calls = stubRepositories({});

    const res = await post(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [],
    });

    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
    expect(
      (db.raw.query("SELECT COUNT(*) AS n FROM review_targets").get() as { n: number }).n,
    ).toBe(1);
  });

  test("an unknown bot is a 404", async () => {
    const { db } = await seededWorld({ target: false });

    const res = await post(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: "not-a-bot",
      repositories: [{ repo_id: 1001, owner: "acme", name: "api" }],
    });

    expect(res.status).toBe(404);
  });

  test("a shared bot with no live target here is a 404, and becomes reachable once one exists", async () => {
    const { db } = await seededWorld({ target: false });
    const sharedId = "bot-shared-platform";
    const box = createSecretbox(TEST_KEY);
    db.raw.prepare(
      `INSERT INTO github_apps
           (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
            created_by, status, scope, shared_at, created_at, updated_at)
         VALUES (?, 'platform-bot', 9403, 'platform-bot', 'enc', 'enc', 'mallory',
                 'active', 'shared', datetime('now'), datetime('now'), datetime('now'))`,
    )
    .run(sharedId);
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
    db.raw
      .prepare("UPDATE github_apps SET private_key_enc = ? WHERE id = ?")
      .run(await box.encryptSecret(await testAppPem(), `github_apps.private_key_enc:${sharedId}`), sharedId);
    db.raw
      .prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)")
      .run(sharedId, OTHER_WS);
    // `syncSplitPair` mapped this App to `default` before it was pointed at its
    // real owner, so it left an install state here. The scoped resolve admits an
    // App on that row alone, and this case must hold no such row: it is about
    // target-based reach, which `bindInstallation` grants further down.
    db.raw.run(
      `DELETE FROM app_install_bots WHERE github_app_id = '${sharedId}' AND workspace_id = 'default';
       DELETE FROM app_installations WHERE github_app_id = '${sharedId}' AND workspace_id = 'default';`,
    );
    await createReviewBotsStore(db).upsertInstallation({
      appId: sharedId,
      installationId: INSTALLATION,
      accountLogin: "org-platform",
      authoritative: true,
    });
    grant([
      { id: 1301, owner: "acme", name: "api" },
      { id: 1302, owner: "acme", name: "web" },
    ]);

    const body = {
      bot_id: sharedId,
      repositories: [{ repo_id: 1301, owner: "acme", name: "api" }],
    };
    const refused = await post(db, "/dashboard/default/api/targets", "mallory", body);
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ error: "unknown app" });
    const written = db.raw
      .query("SELECT COUNT(*) AS n FROM review_targets WHERE app_id = ?")
      .get(sharedId) as { n: number };
    expect(written.n).toBe(0);

    seedTarget(db, sharedId, { workspaceId: "default", repoId: 1302, repoOwner: "acme", repoName: "web" });
    expect(
      await createReviewBotsStore(db).bindInstallation(
        sharedId,
        INSTALLATION,
        "default",
        seedWorkspaceMember(db, "default", "mallory", "owner"),
      ),
    ).toBe("bound");
    const accepted = await post(db, "/dashboard/default/api/targets", "mallory", body);
    expect(accepted.status).toBe(201);
    const acceptedBody = (await accepted.json()) as { created: Array<{ repo_id: number }>; duplicates: unknown[] };
    expect(acceptedBody.created.map((row) => row.repo_id)).toEqual([1301]);
    expect(acceptedBody.duplicates).toEqual([]);
  });

  test("a plain member is refused before any write", async () => {
    const { db, botId } = await seededWorld({ target: false, installations: [INSTALLATION] });
    const calls = stubRepositories({ [INSTALLATION]: [{ id: 1101, owner: "acme", name: "api" }] });

    const res = await post(db, "/dashboard/default/api/targets", "trudy", {
      bot_id: botId,
      repositories: [{ repo_id: 1101, owner: "acme", name: "api" }],
    });

    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
    const written = db.raw
      .query("SELECT COUNT(*) AS n FROM review_targets WHERE workspace_id = 'default'")
      .get() as { n: number };
    expect(written.n).toBe(0);
  });
});

test("the list route never calls GitHub", async () => {
  const { db } = await seededWorld({});
  const spy = spyOn(globalThis, "fetch");
  try {
    await get(db, "/dashboard/default/api/targets", "mallory");
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});


/** A consumer workspace that attached installation 11 and holds a retained target. */
async function consumerWorld(): Promise<World> {
  const { db, botId } = await seededWorld({ target: false, installations: [11] });
  const holder = seedWorkspaceMember(db, OTHER_WS, "trudy", "owner");
  db.raw
    .prepare(
      "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, 11, ?, datetime('now'))",
    )
    .run(botId, OTHER_WS);
  seedTarget(db, botId, { workspaceId: OTHER_WS, repoId: 777001, repoOwner: "foreign", repoName: "repo" });
  // A pre-existing legacy claim row: retained for rollback only, preserved by
  // every flow, and it grants no admission.
  db.raw
    .prepare(
      `INSERT INTO installation_repo_claims
         (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
       VALUES (?, 11, 888001, ?, 'acme', 'legacy', ?, datetime('now'))`,
    )
    .run(botId, OTHER_WS, holder);
  return { db, botId };
}

describe("POST /dashboard/:workspaceRef/api/targets — admission", () => {
  const INSTALLATION = 11;
  const grant = (repositories: Array<{ id: number; owner: string; name: string }>) =>
    stubRepositories({ [INSTALLATION]: repositories });

  test("an attached installation's repository needs the App-user authorization and writes nothing", async () => {
    const { db, botId } = await consumerWorld();
    db.raw.prepare("UPDATE github_apps SET client_id = 'consumer-client-id' WHERE id = ?").run(botId);
    grant([{ id: 801, owner: "acme", name: "api" }]);

    const res = await post(db, `/dashboard/${OTHER_WS}/api/targets`, "trudy", {
      bot_id: botId,
      repositories: [{ repo_id: 801, owner: "acme", name: "api" }],
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { authorization_required: boolean; repo_ids: number[] };
    expect(body.authorization_required).toBe(true);
    expect(body.repo_ids).toEqual([801]);
    expect(
      (db.raw
        .query("SELECT COUNT(*) AS n FROM review_targets WHERE workspace_id = ? AND app_id = ?")
        .get(OTHER_WS, botId) as { n: number }).n,
    ).toBe(1); // the retained row only
  });

  test("a pre-existing legacy claim is preserved and grants no admission", async () => {
    const { db, botId } = await consumerWorld();
    db.raw.prepare("UPDATE github_apps SET client_id = 'consumer-client-id' WHERE id = ?").run(botId);
    grant([{ id: 888001, owner: "acme", name: "legacy" }]);

    const res = await post(db, `/dashboard/${OTHER_WS}/api/targets`, "trudy", {
      bot_id: botId,
      repositories: [{ repo_id: 888001, owner: "acme", name: "legacy" }],
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { authorization_required: boolean; repo_ids: number[] };
    expect(body.authorization_required).toBe(true);
    expect(body.repo_ids).toEqual([888001]);
    expect(
      (db.raw
        .query("SELECT COUNT(*) AS n FROM review_targets WHERE workspace_id = ? AND app_id = ?")
        .get(OTHER_WS, botId) as { n: number }).n,
    ).toBe(1); // the retained row only
    expect(
      db.raw
        .query("SELECT repo_id, workspace_id FROM installation_repo_claims WHERE app_id = ?")
        .all(botId),
    ).toEqual([{ repo_id: 888001, workspace_id: OTHER_WS }]);
  });

  test("an unclaimed repository sends the whole batch through one authorization and writes nothing", async () => {
    const { db, botId } = await consumerWorld();
    db.raw.prepare("UPDATE github_apps SET client_id = 'consumer-client-id' WHERE id = ?").run(botId);
    grant([
      { id: 801, owner: "acme", name: "api" },
      { id: 802, owner: "acme", name: "web" },
    ]);

    const res = await post(db, `/dashboard/${OTHER_WS}/api/targets`, "trudy", {
      bot_id: botId,
      repositories: [
        { repo_id: 801, owner: "acme", name: "api" },
        { repo_id: 802, owner: "acme", name: "web" },
      ],
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      authorization_required: boolean;
      authorize_url: string;
      repo_ids: number[];
    };
    expect(body.authorization_required).toBe(true);
    expect(body.repo_ids).toEqual([801, 802]);
    // The signed state names both pairs, and no repository name is in it.
    const authorize = new URL(body.authorize_url);
    expect(authorize.origin).toBe("https://github.com");
    expect(authorize.searchParams.get("client_id")).toBe("consumer-client-id");
    expect(authorize.searchParams.get("state")).not.toBeNull();
    // Zero writes: only the retained row exists.
    expect(
      (db.raw
        .query("SELECT COUNT(*) AS n FROM review_targets WHERE workspace_id = ? AND app_id = ?")
        .get(OTHER_WS, botId) as { n: number }).n,
    ).toBe(1);
  });

  test("a legacy-bound installation admits every repository of the installation", async () => {
    const { db, botId } = await consumerWorld();
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE installation_id = ?")
      .run(OTHER_WS, INSTALLATION);
    grant([
      { id: 801, owner: "acme", name: "api" },
      { id: 802, owner: "acme", name: "web" },
    ]);

    const res = await post(db, `/dashboard/${OTHER_WS}/api/targets`, "trudy", {
      bot_id: botId,
      repositories: [
        { repo_id: 801, owner: "acme", name: "api" },
        { repo_id: 802, owner: "acme", name: "web" },
      ],
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { created: Array<{ repo_id: number }> };
    expect(body.created.map((row) => row.repo_id).sort()).toEqual([801, 802]);
  });

  test("a legacy binding on another installation never rescues an attachment removed during the walk", async () => {
    // Installation 11 (A) is legacy-bound to the workspace; installation 12
    // (B) is attached and lists repo 802. B's attachment fact disappears mid-walk
    // so the POST offers the selection for the App-user authorization instead
    // of writing a target for a repository the workspace no longer holds.
    const { db, botId } = await consumerWorld();
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE installation_id = 11")
      .run(OTHER_WS);
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, removed_at)
         VALUES ('inst-b', ?, 12, 'org-12', datetime('now'), NULL)`,
      )
      .run(botId);
    db.raw
      .prepare(
        "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, 12, ?, datetime('now'))",
      )
      .run(botId, OTHER_WS);
    db.raw.prepare("UPDATE github_apps SET client_id = 'consumer-client-id' WHERE id = ?").run(botId);
    const calls: FetchCall[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const authorization = new Headers(init?.headers).get("authorization");
      calls.push({ url, method: init?.method ?? "GET", authorization });
      const mint = /\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
      if (mint) {
        return new Response(JSON.stringify({ token: `tok-${mint[1]}` }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.startsWith("https://api.github.com/installation/repositories?")) {
        const installationId = Number(/^tok-(\d+)$/.exec(authorization?.replace(/^Bearer /, "") ?? "")?.[1]);
        if (installationId === 12) {
          // The attachment disappears mid-walk, after the visible set was read.
          db.raw.prepare("DELETE FROM workspace_installations WHERE installation_id = 12").run();
        }
        const rows = installationId === 11 ? [{ id: 801, owner: "acme", name: "api" }] : [{ id: 802, owner: "acme", name: "web" }];
        const payload = rows.map((row) => ({ id: row.id, name: row.name, owner: { login: row.owner } }));
        return new Response(JSON.stringify({ total_count: payload.length, repositories: payload }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await post(db, `/dashboard/${OTHER_WS}/api/targets`, "trudy", {
      bot_id: botId,
      repositories: [
        { repo_id: 801, owner: "acme", name: "api" },
        { repo_id: 802, owner: "acme", name: "web" },
      ],
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { authorization_required: boolean; repo_ids: number[] };
    expect(body.authorization_required).toBe(true);
    expect(body.repo_ids).toEqual([801, 802]);
    expect(
      (db.raw
        .query("SELECT COUNT(*) AS n FROM review_targets WHERE workspace_id = ? AND app_id = ?")
        .get(OTHER_WS, botId) as { n: number }).n,
    ).toBe(1); // the retained row only
  });

  test("a removed installation is not walked; its live sibling still creates", async () => {
    // Installation 11 is legacy-bound (admits directly); installation 12 was
    // attached and then removed. The removed row must not join the walk: its
    // token mint would fail and turn the live repository's creation into a 502.
    const { db, botId } = await consumerWorld();
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE installation_id = 11")
      .run(OTHER_WS);
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, removed_at)
         VALUES ('inst-removed', ?, 12, 'org-12', datetime('now'), NULL)`,
      )
      .run(botId);
    db.raw
      .prepare(
        "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, 12, ?, datetime('now'))",
      )
      .run(botId, OTHER_WS);
    db.raw
      .prepare("UPDATE github_app_installations SET removed_at = datetime('now') WHERE installation_id = 12")
      .run();
    const calls = stubRepositories({ 11: [{ id: 801, owner: "acme", name: "api" }] });

    const res = await post(db, `/dashboard/${OTHER_WS}/api/targets`, "trudy", {
      bot_id: botId,
      repositories: [{ repo_id: 801, owner: "acme", name: "api" }],
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { created: Array<{ repo_id: number }> };
    expect(body.created.map((row) => row.repo_id)).toEqual([801]);
    expect(calls.filter((call) => call.url.endsWith("/access_tokens")).map((call) => call.url)).toEqual([
      "https://api.github.com/app/installations/11/access_tokens",
    ]);
  });

  test("an attachment recorded before the webhook row still walks and offers the repository", async () => {
    // The browser attaches an installation before the App's webhook inserts
    // `github_app_installations` — the walk must still reach installation 12
    // (minting through the App JWT) and list its repository.
    const { db, botId } = await consumerWorld();
    db.raw
      .prepare(
        "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, 12, ?, datetime('now'))",
      )
      .run(botId, OTHER_WS);
    db.raw.prepare("UPDATE github_apps SET client_id = 'consumer-client-id' WHERE id = ?").run(botId);
    const calls = stubRepositories({
      11: [],
      12: [{ id: 802, owner: "acme", name: "web" }],
    });

    const res = await post(db, `/dashboard/${OTHER_WS}/api/targets`, "trudy", {
      bot_id: botId,
      repositories: [{ repo_id: 802, owner: "acme", name: "web" }],
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { authorization_required: boolean; repo_ids: number[] };
    expect(body.authorization_required).toBe(true);
    expect(body.repo_ids).toEqual([802]);
    expect(calls.filter((call) => call.url.endsWith("/access_tokens")).map((call) => call.url)).toEqual([
      "https://api.github.com/app/installations/11/access_tokens",
      "https://api.github.com/app/installations/12/access_tokens",
    ]);
  });

  test("a shared App's owner judges an installation's repositories by ownership once reached", async () => {
    // A shared App's owner walks the whole installation: repo 801 and 802 are
    // both listed as directly creatable through the ownership branch.
    const { db, botId } = await consumerWorld();
    db.raw.prepare("UPDATE github_apps SET scope = 'shared', shared_at = datetime('now') WHERE id = ?").run(botId);
    grant([
      { id: 801, owner: "acme", name: "api" },
      { id: 802, owner: "acme", name: "web" },
    ]);

    const dialog = await get(db, `/dashboard/default/api/apps/${APP_ID}/installation-repositories`, "mallory");
    expect(dialog.status).toBe(200);
    expect(await dialog.json()).toEqual({
      repositories: [
        { repo_id: 801, owner: "acme", name: "api", claimed: false, claim_state: "claimed" },
        { repo_id: 802, owner: "acme", name: "web", claimed: false, claim_state: "claimed" },
      ],
      degraded: false,
    });

    const res = await post(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [
        { repo_id: 801, owner: "acme", name: "api" },
        { repo_id: 802, owner: "acme", name: "web" },
      ],
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { created: Array<{ repo_id: number }> };
    expect(body.created.map((row) => row.repo_id).sort()).toEqual([801, 802]);
  });

  test("a known-removed current installation refuses creation even for the App owner", async () => {
    // The walk snapshots the installations, then GitHub removes installation
    // 11 (tombstoned during 12's listing). The write naming 11 must refuse on
    // EVERY branch — owner included — while the live sibling 12 stays
    // admitted; a re-request against 11 is already invisible to the walk.
    const { db, botId } = await seededWorld({ target: false, installations: [11, 12] });
    const calls: FetchCall[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const authorization = new Headers(init?.headers).get("authorization");
      calls.push({ url, method: init?.method ?? "GET", authorization });
      const mint = /\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
      if (mint) {
        return new Response(JSON.stringify({ token: `tok-${mint[1]}` }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.startsWith("https://api.github.com/installation/repositories?")) {
        const installationId = Number(/^tok-(\d+)$/.exec(authorization?.replace(/^Bearer /, "") ?? "")?.[1]);
        if (installationId === 12) {
          db.raw
            .prepare("UPDATE github_app_installations SET removed_at = datetime('now') WHERE installation_id = 11")
            .run();
        }
        const rows =
          installationId === 11
            ? [{ id: 801, owner: "acme", name: "api" }]
            : [{ id: 802, owner: "acme", name: "web" }];
        const payload = rows.map((row) => ({ id: row.id, name: row.name, owner: { login: row.owner } }));
        return new Response(JSON.stringify({ total_count: payload.length, repositories: payload }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await post(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [{ repo_id: 801, owner: "acme", name: "api" }],
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: "target_repo_unclaimed",
      created: [],
      duplicates: [],
      refused: [{ repo_id: 801, owner: "acme", name: "api", reason: "repo_unclaimed" }],
      repo_ids: [801],
    });

    const live = await post(db, "/dashboard/default/api/targets", "mallory", {
      bot_id: botId,
      repositories: [{ repo_id: 802, owner: "acme", name: "web" }],
    });
    expect(live.status).toBe(201);
  });
});

describe("GET /dashboard/:workspaceRef/api/apps/:appId/installation-repositories — admission visibility", () => {
  test("the dialog lists an admitted repository beside an unclaimed one, and marks each", async () => {
    const { db, botId } = await consumerWorld();
    // Installation 11 is legacy-bound (admits directly); installation 12 is
    // only attached, so its repository still needs the App-user authorization.
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE installation_id = 11")
      .run(OTHER_WS);
    await createReviewBotsStore(db).upsertInstallation({
      appId: botId,
      installationId: 12,
      accountLogin: "org-12",
      authoritative: true,
    });
    db.raw
      .prepare(
        "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, 12, ?, datetime('now'))",
      )
      .run(botId, OTHER_WS);
    stubRepositories({
      11: [{ id: 801, owner: "acme", name: "api" }],
      12: [{ id: 802, owner: "acme", name: "web" }],
    });

    const res = await get(db, `/dashboard/${OTHER_WS}/api/apps/${APP_ID}/installation-repositories`, "trudy");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      repositories: [
        { repo_id: 801, owner: "acme", name: "api", claimed: false, claim_state: "claimed" },
        { repo_id: 802, owner: "acme", name: "web", claimed: false, claim_state: "unclaimed" },
      ],
      degraded: false,
    });
  });
});

describe("POST /webhook/:workspaceId/:appId — admission enforcement", () => {
  const INSTALL = 11;
  const LEGACY_WS = "42ch-dev";

  const signedDelivery = async (db: TestD1, botId: string, body: string, queue: { send: (message: unknown) => Promise<void> }): Promise<Response> => {
    const headers = {
      "x-hub-signature-256": await new Webhooks({ secret: "test-webhook" }).sign(body),
      "x-github-event": "pull_request",
      "Content-Type": "application/json",
    };
    return worker.fetch(new Request(`https://worker.local/webhook/default/${botId}`, { method: "POST", headers, body }), {
      ...makeEnv(db),
      REVIEW_QUEUE: queue,
    } as unknown as Env);
  };

  const prPayload = (repoId: number, installationId = INSTALL) =>
    JSON.stringify({
      action: "opened",
      installation: { id: installationId },
      pull_request: { number: 42, state: "open", head: { sha: "abc123" }, user: { login: "alice" } },
      repository: { id: repoId, name: "api", owner: { login: "acme" } },
    });

  type WarnMock = Mock<(msg: unknown) => void>;

  function captureWarn(): { warn: WarnMock; stop: () => void } {
    const warn = mock((_msg: unknown) => {});
    const origWarn = console.warn;
    console.warn = warn;
    return {
      warn,
      stop: () => {
        console.warn = origWarn;
      },
    };
  }

  function makeQueue() {
    const sent: unknown[] = [];
    return { queue: { send: async (message: unknown) => void sent.push(message) }, sent };
  }

  /** One delivery for acme/api#42 resolving `targetWs`'s target row, with the admission facts `opts` names. */
  async function deliveryWorld(
    targetWs: string,
    opts: { attach?: boolean; bind?: boolean; retire?: boolean } = {},
  ): Promise<World> {
    const { db, botId } = await seededWorld({ target: false, installations: [INSTALL] });
    // The route gate defaults off (nothing enqueues); the webhook-routing
    // fixtures turn it on the same way for every delivery under test.
    db.raw
      .prepare(
        `INSERT OR REPLACE INTO review_runtime_settings (key, value, updated_at)
         VALUES ('review.route.workflow', 'on', datetime('now'))`,
      )
      .run();
    if (targetWs !== OTHER_WS && db.raw.query("SELECT 1 FROM workspaces WHERE id = ?").get(targetWs) === null) {
      db.raw
        .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'fixture', datetime('now'))")
        .run(targetWs, targetWs, targetWs);
    }
    const holder = seedWorkspaceMember(db, targetWs, "trudy", "owner");
    // A pre-existing legacy claim row: retained for rollback only, preserved by
    // every flow, and it grants no admission.
    db.raw
      .prepare(
        `INSERT INTO installation_repo_claims
           (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
         VALUES (?, ?, 801, ?, 'acme', 'api', ?, datetime('now'))`,
      )
      .run(botId, INSTALL, targetWs, holder);
    // The delivery's relay walks the TARGET workspace's chain; the mounted bot
    // must be usable BY that workspace, so mirror the external-shared-bot
    // fixture shape (self-hosted selects it without quota reads). The FK
    // requires the workspace's install-state row first — the pair install
    // state writes for any consumer of this App.
    const chainBot = crypto.randomUUID();
    db.raw
      .prepare(
        `INSERT OR IGNORE INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES (?, ?, datetime('now'))`,
      )
      .run(botId, targetWs);
    db.raw
      .prepare(
        `INSERT INTO review_bots
           (id, workspace_id, name, scope, shared_at, sandbox_image_id, multiplier, deleted_at, created_at, updated_at)
         VALUES (?, 'default', 'claim-chain-bot', 'shared', datetime('now'), 'omp', 1, NULL, datetime('now'), datetime('now'))`,
      )
      .run(chainBot);
    db.raw
      .prepare(
        "INSERT OR REPLACE INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, 1, ?)",
      )
      .run(botId, targetWs, chainBot);
    seedTarget(db, botId, { workspaceId: targetWs, repoId: 801, repoOwner: "acme", repoName: "api" });
    if (opts.attach) {
      db.raw
        .prepare(
          "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, ?, ?, datetime('now'))",
        )
        .run(botId, INSTALL, targetWs);
    }
    if (opts.bind) {
      db.raw
        .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE installation_id = ?")
        .run(targetWs, INSTALL);
    }
    if (opts.retire) {
      db.raw.prepare("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = ?").run(targetWs);
    }
    return { db, botId };
  }

  const warnEvents = (warn: WarnMock): string[] =>
    warn.mock.calls.map((call) => String(logFields(call[0]).event ?? ""));

  test("an attached installation's delivery is queued", async () => {
    const { db, botId } = await deliveryWorld(OTHER_WS, { attach: true });
    const { queue, sent } = makeQueue();

    const res = await signedDelivery(db, botId, prPayload(801), queue);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
  });

  test("the App owner's delivery is queued without any installation fact", async () => {
    const { db, botId } = await deliveryWorld("default");
    const { queue, sent } = makeQueue();

    const res = await signedDelivery(db, botId, prPayload(801), queue);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
  });

  test("42ch-dev's legacy full claim keeps its delivery queued", async () => {
    const { db, botId } = await deliveryWorld(LEGACY_WS, { bind: true });
    const { queue, sent } = makeQueue();

    const res = await signedDelivery(db, botId, prPayload(801), queue);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
  });

  test("a stale target row whose workspace holds no installation fact is dropped with one structured log line", async () => {
    const { db, botId } = await deliveryWorld(OTHER_WS);
    const { queue, sent } = makeQueue();
    const { warn, stop } = captureWarn();

    const res = await signedDelivery(db, botId, prPayload(801), queue).finally(stop);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    expect(
      (db.raw.query("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number }).n,
    ).toBe(0);
    expect(warnEvents(warn)).toEqual(["target_repo_unclaimed"]);
    // The legacy claim row on the same repository does not admit it.
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM installation_repo_claims WHERE app_id = ?").get(botId) as { n: number },
    ).toEqual({ n: 1 });
  });

  test("a retired workspace's legacy row no longer admits its delivery", async () => {
    const { db, botId } = await deliveryWorld(OTHER_WS, { bind: true, retire: true });
    const { queue, sent } = makeQueue();
    const { warn, stop } = captureWarn();

    const res = await signedDelivery(db, botId, prPayload(801), queue).finally(stop);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    expect(warnEvents(warn)).toEqual(["target_repo_unclaimed"]);
  });

  test("an unauthorized delivery binds no identity; the legal claimant still binds", async () => {
    // The bot's single all-null placeholder row belongs to another workspace.
    // A delivery installation B the target workspace has not attached resolves
    // the candidate — and must leave it BYTE-IDENTICAL: no repo_id, no names,
    // no write at all.
    const { db, botId } = await deliveryWorld(OTHER_WS, { bind: true });
    // Installation 12 with NO attachment or binding for OTHER_WS.
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, removed_at)
         VALUES ('inst-b', ?, 12, 'org-12', datetime('now'), NULL)`,
      )
      .run(botId);
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = NULL WHERE installation_id = 11")
      .run();
    // Replace the acme/api row with the bot's one all-null placeholder of the
    // LEGACY workspace (the delivery must not attribute itself onto it).
    db.raw.prepare("DELETE FROM review_targets").run();
    db.raw
      .prepare(
        `INSERT INTO review_targets
           (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
            check_min_score, created_by, created_at, updated_at)
         VALUES ('placeholder', ?, ?, 'placeholder', NULL, NULL, NULL, 80, 'fixture', datetime('now'), datetime('now'))`,
      )
      .run(OTHER_WS, botId);
    const { queue, sent } = makeQueue();

    const refused = await signedDelivery(db, botId, prPayload(801, 12), queue);

    expect(refused.status).toBe(200);
    expect(await refused.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const placeholder = db.raw.query("SELECT * FROM review_targets WHERE id = 'placeholder'").get() as Record<
      string,
      unknown
    >;
    expect(placeholder.repo_id).toBeNull();
    expect(placeholder.repo_owner).toBeNull();
    expect(placeholder.repo_name).toBeNull();

    // Attaching installation 12 is NOT enough for the all-null placeholder: an
    // attachment proves visibility, never that this repository was added, so the
    // delivery stays unauthorized and the row stays byte-identical.
    seedWorkspaceMember(db, OTHER_WS, "carl", "admin");
    db.raw
      .prepare(
        "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, 12, ?, datetime('now'))",
      )
      .run(botId, OTHER_WS);

    const attatched = await signedDelivery(db, botId, prPayload(801, 12), queue);

    expect(attatched.status).toBe(200);
    expect(await attatched.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    expect(
      (db.raw.query("SELECT repo_id, repo_owner, repo_name FROM review_targets WHERE id = 'placeholder'").get() as {
        repo_id: number | null;
        repo_owner: string | null;
        repo_name: string | null;
      }),
    ).toEqual({ repo_id: null, repo_owner: null, repo_name: null });

    // A live legacy binding of the delivery installation is standing admission:
    // the same delivery now binds the placeholder's identity and enqueues.
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = ? AND installation_id = 12")
      .run(OTHER_WS, botId);
    const admitted = await signedDelivery(db, botId, prPayload(801, 12), queue);

    expect(admitted.status).toBe(200);
    expect(await admitted.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    expect(
      (db.raw.query("SELECT repo_id, repo_owner, repo_name FROM review_targets WHERE id = 'placeholder'").get() as {
        repo_id: number;
        repo_owner: string;
        repo_name: string;
      }),
    ).toEqual({ repo_id: 801, repo_owner: "acme", repo_name: "api" });
  });

  test("a delivery naming a KNOWN-REMOVED installation is ignored even for the App owner", async () => {
    // Owner + target exist, but the delivery's installation was removed: no
    // branch may act through a tombstoned installation. A live installation
    // (or an unseen id) keeps admitting — covered by the tests above.
    const { db, botId } = await deliveryWorld("default");
    db.raw.prepare("UPDATE github_app_installations SET removed_at = datetime('now') WHERE installation_id = 11").run();
    const { queue, sent } = makeQueue();
    const { warn, stop } = captureWarn();

    const res = await signedDelivery(db, botId, prPayload(801), queue).finally(stop);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    expect(warnEvents(warn)).toEqual(["target_repo_unclaimed"]);
  });
});
