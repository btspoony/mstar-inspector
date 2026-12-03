import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "workspace", "scope", "session", "32-bytes!"].join("-");

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DB: db,
  } as unknown as Env;
}

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedWorkspace(db: TestD1, id: string, login: string, role = "owner"): void {
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    id,
    id,
    id,
    "2026-10-01T00:00:00.000Z",
  );
  const userId = crypto.randomUUID();
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    userId,
    login,
    "2026-10-01T00:00:00.000Z",
  );
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    id,
    userId,
    role,
    "2026-10-01T00:00:00.000Z",
  );
}

function seedReview(db: TestD1, id: string, targetId: string, botId: string, owner: string, repo: string, number: number): void {
  seed(
    db,
    `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, summary_md, envelope, app_id, target_id)
     VALUES (?, 1, ?, ?, ?, 'sha', datetime('now'), 'approved', 's', '{}', ?, ?)`,
    id,
    owner,
    repo,
    number,
    botId,
    targetId,
  );
}

function seedPullRequest(
  db: TestD1,
  targetId: string,
  botId: string,
  owner: string,
  repo: string,
  number: number,
): void {
  seed(
    db,
    `INSERT INTO pull_requests (id, app_id, target_id, owner, repo, pr_number, title, state)
     VALUES (?, ?, ?, ?, ?, ?, 'A change', 'open')`,
    crypto.randomUUID(),
    botId,
    targetId,
    owner,
    repo,
    number,
  );
}

/** A pending unknown settlement bound to the target it was admitted under. */
function seedPendingAttempt(
  db: TestD1,
  attemptId: string,
  targetId: string,
  botId: string,
  owner: string,
  repo: string,
  number: number,
  installationId: number,
  inflightExpiresAt = "2026-01-01T00:10:00.000Z",
): void {
  seed(
    db,
    `INSERT INTO review_attempt_handoffs
       (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms, deadline_ms, settling_ms)
     VALUES (?, ?, ?, 'owed', 1000, 1500, 2000, 1500)`,
    `key-${attemptId}`,
    attemptId,
    JSON.stringify({
      installation_id: installationId,
      owner,
      repo,
      pr_number: number,
      head_sha: "sha",
      botRef: { appId: botId },
      targetId,
    }),
  );
  seed(
    db,
    `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms)
     VALUES (?, 'launched', 900, 1000)`,
    attemptId,
  );
  seed(
    db,
    `INSERT INTO review_inflight
       (installation_id, owner, repo, pr_number, workspace_id, attempt_id, acquired_at, expires_at)
     VALUES (?, ?, ?, ?, 'ws-two', ?, '2026-01-01T00:00:00.000Z', ?)`,
    installationId,
    owner,
    repo,
    number,
    attemptId,
    inflightExpiresAt,
  );
}

function targetIdOf(db: TestD1, workspaceId: string, repoName: string): string {
  // The fixture reads its own row: uniqueness is a property of the seed, not of this read.
  const row = db.raw
    .query("SELECT id FROM review_targets WHERE workspace_id = ? AND repo_name = ?")
    .get(workspaceId, repoName) as { id: string } | null;
  if (row === null) throw new Error(`no target for ${workspaceId}/${repoName}`);
  return row.id;
}

async function get(db: TestD1, path: string, login: string): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${path}`, {
      headers: {
        Accept: "application/json",
        Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
      },
    }),
    withSpaAssets(envFor(db)),
  );
}

function fixture(): TestD1 {
  const db = createMigratedTestD1();
  seedWorkspace(db, "ws-two", "dana");
  seedWorkspace(db, "ws-empty", "erin");
  seedBot(db, "bot-one", 9201);
  seedBot(db, "bot-two", 9202);
  seedBot(db, "bot-idle", 9203);
  const first = seedTarget(db, "bot-one", { workspaceId: "ws-two", repoOwner: "acme", repoName: "widgets" });
  const second = seedTarget(db, "bot-two", { workspaceId: "ws-two", repoOwner: "acme", repoName: "portal" });
  seedTarget(db, "bot-idle", { workspaceId: "ws-empty" });
  seedReview(db, "r-one", first, "bot-one", "acme", "widgets", 1);
  seedReview(db, "r-two", second, "bot-two", "acme", "portal", 2);
  seedPullRequest(db, first, "bot-one", "acme", "widgets", 1);
  seedPullRequest(db, second, "bot-two", "acme", "portal", 2);
  return db;
}

describe("GET /dashboard/<ref>/api/insights/summary (workspace scope)", () => {
  test("counts both live targets of the workspace", async () => {
    const db = fixture();
    const res = await get(db, "ws-two/api/insights/summary?include=repos", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      reviews_total: number;
      repos: string[];
      verdict_distribution: Array<{ verdict: string; count: number }>;
    };
    expect(body.reviews_total).toBe(2);
    expect(body.repos).toEqual(["acme/portal", "acme/widgets"]);
    expect(body.verdict_distribution).toEqual([{ verdict: "approved", count: 2 }]);
  });

  test("a workspace with no live target answers the empty aggregate", async () => {
    const db = fixture();
    const res = await get(db, "ws-empty/api/insights/summary?include=repos", "erin");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.reviews_total).toBe(0);
    expect(body.repos).toEqual([]);
    expect(body.findings_by_severity).toEqual([]);
    expect(body.verdict_distribution).toEqual([]);
    expect(body.weekly_trend).toEqual([]);
  });
});

describe("GET /dashboard/<ref>/api/pull-requests (workspace scope)", () => {
  test("lists both live targets of the workspace", async () => {
    const db = fixture();
    const res = await get(db, "ws-two/api/pull-requests", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pull_requests: Array<{ number: number; owner: string; repo: string }>;
      repos: string[];
    };
    expect(body.pull_requests.map((row) => `${row.owner}/${row.repo}#${row.number}`).sort()).toEqual([
      "acme/portal#2",
      "acme/widgets#1",
    ]);
    expect(body.repos).toEqual(["acme/portal", "acme/widgets"]);
  });

  test("a workspace with no live target answers empty arrays", async () => {
    const db = fixture();
    const res = await get(db, "ws-empty/api/pull-requests", "erin");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pull_requests: [], repos: [] });
  });

  test("a plain member (not owner/admin) is refused on both list faces", async () => {
    const db = fixture();
    seedWorkspace(db, "ws-member", "gina", "member");
    seedBot(db, "bot-member", 9204);
    seedTarget(db, "bot-member", { workspaceId: "ws-member", repoName: "memberrepo" });
    for (const path of ["ws-member/api/insights/summary", "ws-member/api/pull-requests"]) {
      const res = await get(db, path, "gina");
      expect(res.status, path).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
  });
});

describe("GET /dashboard/<ref>/api/pull-requests/:owner/:repo/:number (workspace scope)", () => {
  test("the detail and its three record sections read a workspace's own PR", async () => {
    const db = fixture();
    for (const path of [
      "ws-two/api/pull-requests/acme/widgets/1",
      "ws-two/api/pull-requests/acme/widgets/1/findings",
      "ws-two/api/pull-requests/acme/widgets/1/reviews",
      "ws-two/api/pull-requests/acme/widgets/1/failures",
    ]) {
      expect((await get(db, path, "dana")).status, path).toBe(200);
    }
    const detail = (await (await get(db, "ws-two/api/pull-requests/acme/widgets/1", "dana")).json()) as {
      pull_request: { number: number; owner: string; repo: string };
      counts: { reviews: number };
    };
    expect(detail.pull_request).toMatchObject({ number: 1, owner: "acme", repo: "widgets" });
    expect(detail.counts.reviews).toBe(1);
  });

  test("the failures page carries pending unknown settlements, never another scope's", async () => {
    const db = fixture();
    const widgets = targetIdOf(db, "ws-two", "widgets");
    seedPendingAttempt(db, "attempt-own", widgets, "bot-one", "acme", "widgets", 1, 1);

    // The re-add shape: ws-two's portal target is soft-deleted while its attempt
    // is still pending, then the same App and repository are added under ws-empty.
    const portal = targetIdOf(db, "ws-two", "portal");
    seedPendingAttempt(db, "attempt-readded", portal, "bot-two", "acme", "portal", 2, 2);
    seed(db, "UPDATE review_targets SET deleted_at = datetime('now') WHERE id = ?", portal);
    const readded = seedTarget(db, "bot-two", { workspaceId: "ws-empty", repoOwner: "acme", repoName: "portal" });
    seedPullRequest(db, readded, "bot-two", "acme", "portal", 2);

    const res = await get(db, "ws-two/api/pull-requests/acme/widgets/1/failures", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: unknown[];
      total: number;
      pending: Array<{
        attempt_id: string;
        settlement_eligible_at_ms: number;
        capacity_held: boolean;
        settle_degraded: boolean;
      }>;
    };
    expect(body.items).toEqual([]);
    expect(body.total).toBe(0);
    expect(body.pending.map((row) => row.attempt_id)).toEqual(["attempt-own"]);
    expect(body.pending[0]).toMatchObject({
      settlement_eligible_at_ms: 2_000 + 900_000,
      capacity_held: true,
      settle_degraded: false,
    });

    const readdedPage = await get(db, "ws-empty/api/pull-requests/acme/portal/2/failures", "erin");
    expect(readdedPage.status).toBe(200);
    expect(((await readdedPage.json()) as { pending: unknown[] }).pending).toEqual([]);

    // Its own workspace lists nothing either: the target it was admitted under is gone.
    const ownPage = await get(db, "ws-two/api/pull-requests/acme/portal/2/failures", "dana");
    expect(ownPage.status).toBe(404);
    expect(await ownPage.json()).toEqual({ error: "unknown pull request" });
  });

  test("a foreign workspace's PR is a 404, never another tenant's row", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-two", "dana");
    seedWorkspace(db, "ws-foreign", "frank");
    seedBot(db, "bot-one", 9301);
    seedBot(db, "bot-foreign", 9302);
    const widgets = seedTarget(db, "bot-one", { workspaceId: "ws-two", repoOwner: "acme", repoName: "widgets" });
    const own = seedTarget(db, "bot-foreign", { workspaceId: "ws-foreign", repoOwner: "acme", repoName: "portal" });
    seedPullRequest(db, widgets, "bot-one", "acme", "widgets", 1);
    seedPullRequest(db, own, "bot-foreign", "acme", "portal", 2);

    expect((await get(db, "ws-foreign/api/pull-requests/acme/portal/2", "frank")).status).toBe(200);
    expect((await get(db, "ws-two/api/pull-requests/acme/widgets/1", "dana")).status).toBe(200);
    for (const path of [
      "ws-foreign/api/pull-requests/acme/widgets/1",
      "ws-foreign/api/pull-requests/acme/widgets/1/findings",
      "ws-foreign/api/pull-requests/acme/widgets/1/reviews",
      "ws-foreign/api/pull-requests/acme/widgets/1/failures",
    ]) {
      const res = await get(db, path, "frank");
      expect(res.status, path).toBe(404);
      expect(await res.json()).toEqual({ error: "unknown pull request" });
    }
  });
});
