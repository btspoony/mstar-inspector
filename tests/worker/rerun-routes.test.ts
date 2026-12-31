import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import type { Env } from "../../src/worker/env";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import {
  NO_REVIEW_BOT_SKIP_REASON,
  QUOTA_PLAN_SKIP_REASON,
  SHARED_BOT_ACCOUNT_AGE_UNVERIFIED_SKIP_REASON,
} from "../../src/contracts/failure-stages";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";
import { setMaintenanceMode } from "../../src/dashboard/runtime-config-store";

const SESSION_SECRET = ["test", "rerun", "routes", "session", "32-bytes!"].join("-");
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

const APP_ACME = "bot-acme";
const TARGET_ACME = "target-acme";
const INSTALLATION_ID = 12345;
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const AUTHOR_LOGIN = "alice-author";

const targetRerunPath = (
  ref: string,
  targetId: string,
  owner: string,
  repo: string,
  number: number,
) => `/dashboard/${ref}/api/targets/${targetId}/pull-requests/${owner}/${repo}/${number}/rerun`;

const workspaceRerunPath = (ref: string, owner: string, repo: string, number: number) =>
  `/dashboard/${ref}/api/pull-requests/${owner}/${repo}/${number}/rerun`;

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedUser(db: TestD1, login: string): void {
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    crypto.randomUUID(),
    login,
    new Date().toISOString(),
  );
}

function seedWorkspace(db: TestD1, id: string, slug: string): void {
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    id,
    slug,
    slug,
    new Date().toISOString(),
  );
}

function seedMembership(
  db: TestD1,
  workspaceId: string,
  login: string,
  role: "owner" | "admin" | "member",
): void {
  const user = db.raw
    .prepare("SELECT id FROM users WHERE github_login = ? COLLATE NOCASE")
    .get(login) as { id: string };
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    workspaceId,
    user.id,
    role,
    new Date().toISOString(),
  );
}

function seedAcmeApp(db: TestD1): void {
  seedBot(db, APP_ACME, 9101, { workspaceId: "ws-acme" });
  seed(
    db,
    "INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, datetime('now'))",
    APP_ACME,
    "ws-acme",
  );
  seed(
    db,
    "INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, 1, ?)",
    APP_ACME,
    "ws-acme",
    APP_ACME,
  );
  seed(
    db,
    `INSERT INTO github_app_installations
       (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
     VALUES (?, ?, ?, 'acme', datetime('now'), ?, NULL)`,
    "inst-acme",
    APP_ACME,
    INSTALLATION_ID,
    "ws-acme",
  );
  seed(
    db,
    "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, ?, ?, datetime('now'))",
    APP_ACME,
    INSTALLATION_ID,
    "ws-acme",
  );
  seedTarget(db, APP_ACME, {
    id: TARGET_ACME,
    workspaceId: "ws-acme",
    repoOwner: "acme",
    repoName: "api",
  });
}

function seedPullRequest(
  db: TestD1,
  input: {
    id?: string;
    owner?: string;
    repo?: string;
    number?: number;
    headSha?: string | null;
    authorLogin?: string | null;
  } = {},
): void {
  seed(
    db,
    `INSERT INTO pull_requests
       (id, app_id, target_id, owner, repo, pr_number, title, state, head_sha, head_at, last_seen_at, author_login)
     VALUES (?, ?, ?, ?, ?, ?, 'Add thing', 'open', ?, NULL, datetime('now'), ?)`,
    input.id ?? "pr-acme-42",
    APP_ACME,
    TARGET_ACME,
    input.owner ?? "acme",
    input.repo ?? "api",
    input.number ?? 42,
    input.headSha === undefined ? HEAD_SHA : input.headSha,
    input.authorLogin === undefined ? AUTHOR_LOGIN : input.authorLogin,
  );
}

function fixture() {
  const db = createMigratedTestD1();
  for (const login of ["owner-user", "admin-user", "member-user", "Alice-Author", "ACME"]) {
    seedUser(db, login);
  }
  seedUser(db, "outsider-user");
  seedUser(db, "other-owner");
  seedWorkspace(db, "ws-acme", "acme");
  seedWorkspace(db, "ws-other", "other");
  seedMembership(db, "ws-acme", "owner-user", "owner");
  seedMembership(db, "ws-acme", "admin-user", "admin");
  seedMembership(db, "ws-acme", "member-user", "member");
  seedMembership(db, "ws-acme", "Alice-Author", "member");
  seedMembership(db, "ws-acme", "ACME", "member");
  seedMembership(db, "ws-other", "other-owner", "owner");
  seedAcmeApp(db);
  seedPullRequest(db);
  seed(
    db,
    "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.route.workflow', 'on', datetime('now'))",
  );
  return { db };
}

async function cookieFor(login: string): Promise<string> {
  return `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
}

function envFor(
  db: TestD1,
  sent: ReviewJobPayload[],
  overrides: Partial<Env> = {},
): Env {
  const kv = new Map<string, string>();
  return withSpaAssets({
    REVIEW_QUEUE: {
      send: async (message: ReviewJobPayload) => {
        sent.push(message);
      },
    },
    IDEMPOTENCY_KV: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string) => {
        kv.set(key, value);
      },
    },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    DB: db,
    ...overrides,
  } as unknown as Env);
}

async function postRerun(
  db: TestD1,
  path: string,
  login: string | null,
  overrides: Partial<Env> = {},
): Promise<{ res: Response; sent: ReviewJobPayload[] }> {
  const sent: ReviewJobPayload[] = [];
  const headers: Record<string, string> = { Accept: "application/json" };
  if (login !== null) headers.Cookie = await cookieFor(login);
  const res = await worker.fetch(
    new Request(`https://worker.local${path}`, { method: "POST", headers }),
    envFor(db, sent, overrides),
  );
  return { res, sent };
}

async function startingBody(res: Response): Promise<{ rerun_request_id: string; head_sha: string }> {
  const body: unknown = await res.json();
  if (
    typeof body !== "object" ||
    body === null ||
    !("status" in body) ||
    body.status !== "starting" ||
    !("rerun_request_id" in body) ||
    typeof body.rerun_request_id !== "string" ||
    !("head_sha" in body) ||
    typeof body.head_sha !== "string"
  ) {
    throw new Error("unexpected rerun starting body");
  }
  return { rerun_request_id: body.rerun_request_id, head_sha: body.head_sha };
}

function claims(db: TestD1): Array<Record<string, unknown>> {
  return db.raw
    .query("SELECT * FROM review_rerun_claims ORDER BY created_ms")
    .all() as Array<Record<string, unknown>>;
}

describe("dashboard rerun POST routes", () => {
  test("both paths enqueue one manual_rerun job, take the claim and answer 202", async () => {
    const paths = [
      targetRerunPath("acme", TARGET_ACME, "acme", "api", 42),
      workspaceRerunPath("acme", "acme", "api", 42),
    ];
    for (const path of paths) {
      const { db } = fixture();
      const { res, sent } = await postRerun(db, path, "owner-user");
      expect(res.status).toBe(202);
      const body = await startingBody(res);
      expect(body.rerun_request_id.length).toBeGreaterThan(0);
      expect(body.head_sha).toBe(HEAD_SHA);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        installation_id: INSTALLATION_ID,
        owner: "acme",
        repo: "api",
        pr_number: 42,
        head_sha: HEAD_SHA,
        action: "manual_rerun",
        triggered_by: "manual_rerun",
        rerun_request_id: body.rerun_request_id,
        botRef: { appId: APP_ACME, botId: APP_ACME },
        targetId: TARGET_ACME,
      });
      const rows = claims(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: body.rerun_request_id,
        app_id: APP_ACME,
        target_id: TARGET_ACME,
        workspace_id: "ws-acme",
        installation_id: INSTALLATION_ID,
        owner: "acme",
        repo: "api",
        pr_number: 42,
        head_sha: HEAD_SHA,
        state: "active",
        requested_by: "owner-user",
      });
    }
  });

  test("a second rerun for the same head answers 409 already_running and enqueues once", async () => {
    const { db } = fixture();
    const path = targetRerunPath("acme", TARGET_ACME, "acme", "api", 42);
    const first = await postRerun(db, path, "admin-user");
    expect(first.res.status).toBe(202);
    const second = await postRerun(db, path, "owner-user");
    expect(second.res.status).toBe(409);
    expect(await second.res.json()).toEqual({ status: "already_running" });
    expect(second.sent).toHaveLength(0);
    expect(claims(db)).toHaveLength(1);
  });

  test("non-managers get 403 with can_use_comment_trigger from author or repo owner", async () => {
    const { db } = fixture();
    const path = targetRerunPath("acme", TARGET_ACME, "acme", "api", 42);

    const authorMatch = await postRerun(db, path, "Alice-Author");
    expect(authorMatch.res.status).toBe(403);
    expect(await authorMatch.res.json()).toEqual({
      error: "forbidden",
      can_use_comment_trigger: true,
    });

    seed(db, "UPDATE pull_requests SET author_login = 'someone-else' WHERE id = 'pr-acme-42'");
    const ownerMatch = await postRerun(db, workspaceRerunPath("acme", "acme", "api", 42), "ACME");
    expect(ownerMatch.res.status).toBe(403);
    expect(await ownerMatch.res.json()).toEqual({
      error: "forbidden",
      can_use_comment_trigger: true,
    });

    const mismatch = await postRerun(db, path, "member-user");
    expect(mismatch.res.status).toBe(403);
    expect(await mismatch.res.json()).toEqual({
      error: "forbidden",
      can_use_comment_trigger: false,
    });

    seed(db, "UPDATE pull_requests SET author_login = NULL WHERE id = 'pr-acme-42'");
    const unknownAuthor = await postRerun(db, path, "member-user");
    expect(unknownAuthor.res.status).toBe(403);
    expect(await unknownAuthor.res.json()).toEqual({
      error: "forbidden",
      can_use_comment_trigger: false,
    });

    const ownerWithUnknownAuthor = await postRerun(db, path, "ACME");
    expect(ownerWithUnknownAuthor.res.status).toBe(403);
    expect(await ownerWithUnknownAuthor.res.json()).toEqual({
      error: "forbidden",
      can_use_comment_trigger: true,
    });

    expect(claims(db)).toHaveLength(0);
    expect(authorMatch.sent).toHaveLength(0);
    expect(ownerMatch.sent).toHaveLength(0);
  });

  test("unauthenticated redirects to login and an outsider gets 404", async () => {
    const { db } = fixture();
    const path = targetRerunPath("acme", TARGET_ACME, "acme", "api", 42);
    const anonymous = await postRerun(db, path, null);
    expect(anonymous.res.status).toBe(302);
    expect(anonymous.res.headers.get("location")).toBe("/dashboard/login");
    expect((await postRerun(db, path, "outsider-user")).res.status).toBe(404);
  });

  test("unknown target, unknown PR and missing head answer 404/409 with no claim", async () => {
    const { db } = fixture();

    const unknownTarget = await postRerun(
      db,
      targetRerunPath("acme", "target-missing", "acme", "api", 42),
      "owner-user",
    );
    expect(unknownTarget.res.status).toBe(404);
    expect(await unknownTarget.res.json()).toEqual({ error: "unknown target" });

    const unknownPr = await postRerun(
      db,
      targetRerunPath("acme", TARGET_ACME, "acme", "api", 99),
      "owner-user",
    );
    expect(unknownPr.res.status).toBe(404);
    expect(await unknownPr.res.json()).toEqual({ error: "unknown pull request" });

    const unknownWorkspacePr = await postRerun(
      db,
      workspaceRerunPath("acme", "acme", "api", 99),
      "owner-user",
    );
    expect(unknownWorkspacePr.res.status).toBe(404);
    expect(await unknownWorkspacePr.res.json()).toEqual({ error: "unknown pull request" });

    seed(db, "UPDATE pull_requests SET head_sha = '' WHERE id = 'pr-acme-42'");
    const emptyHead = await postRerun(
      db,
      targetRerunPath("acme", TARGET_ACME, "acme", "api", 42),
      "owner-user",
    );
    expect(emptyHead.res.status).toBe(409);
    expect(await emptyHead.res.json()).toEqual({ error: "no_head" });

    seed(db, "UPDATE pull_requests SET head_sha = NULL WHERE id = 'pr-acme-42'");
    const nullHead = await postRerun(
      db,
      workspaceRerunPath("acme", "acme", "api", 42),
      "owner-user",
    );
    expect(nullHead.res.status).toBe(409);
    expect(await nullHead.res.json()).toEqual({ error: "no_head" });

    expect(claims(db)).toHaveLength(0);
    expect(unknownTarget.sent).toHaveLength(0);
    expect(emptyHead.sent).toHaveLength(0);
  });

  test("business pause refuses 409 with no claim and no enqueue", async () => {
    const { db } = fixture();
    seed(db, "UPDATE review_targets SET review_enabled = 0 WHERE id = ?", TARGET_ACME);
    const { res, sent } = await postRerun(
      db,
      targetRerunPath("acme", TARGET_ACME, "acme", "api", 42),
      "owner-user",
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ status: "refused", reason: "business_paused" });
    expect(sent).toHaveLength(0);
    expect(claims(db)).toHaveLength(0);
  });

  test("operational pause refuses 409 with no claim and no enqueue", async () => {
    const { db } = fixture();
    seed(db, "UPDATE github_apps SET review_enabled = 0 WHERE id = ?", APP_ACME);
    const { res, sent } = await postRerun(
      db,
      targetRerunPath("acme", TARGET_ACME, "acme", "api", 42),
      "owner-user",
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ status: "refused", reason: "operational_paused" });
    expect(sent).toHaveLength(0);
    expect(claims(db)).toHaveLength(0);
  });

  test("review_global off refuses 409 with no claim and no enqueue", async () => {
    const { db } = fixture();
    seed(
      db,
      "INSERT INTO server_flags (key, enabled, updated_at, updated_by) VALUES ('review_global', 0, ?, 'fixture')",
      new Date().toISOString(),
    );
    const { res, sent } = await postRerun(
      db,
      targetRerunPath("acme", TARGET_ACME, "acme", "api", 42),
      "owner-user",
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ status: "refused", reason: "review_global_off" });
    expect(sent).toHaveLength(0);
    expect(claims(db)).toHaveLength(0);
  });

  test("an empty review-bot chain refuses 409 with no claim and no enqueue", async () => {
    const { db } = fixture();
    seed(db, "DELETE FROM app_install_bots WHERE github_app_id = ? AND workspace_id = 'ws-acme'", APP_ACME);
    const { res, sent } = await postRerun(
      db,
      targetRerunPath("acme", TARGET_ACME, "acme", "api", 42),
      "owner-user",
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ status: "refused", reason: NO_REVIEW_BOT_SKIP_REASON });
    expect(sent).toHaveLength(0);
    expect(claims(db)).toHaveLength(0);
  });

  test("a shared bot outside the saas plan refuses 409 with no claim and no enqueue", async () => {
    const { db } = fixture();
    seedWorkspace(db, "ws-platform", "platform");
    seedBot(db, "shared-bot", 9103, { workspaceId: "ws-platform" });
    seed(db, "UPDATE review_bots SET scope = 'shared', shared_at = datetime('now') WHERE id = 'shared-bot'");
    seed(
      db,
      "UPDATE app_install_bots SET bot_id = 'shared-bot' WHERE github_app_id = ? AND workspace_id = 'ws-acme'",
      APP_ACME,
    );
    const { res, sent } = await postRerun(
      db,
      targetRerunPath("acme", TARGET_ACME, "acme", "api", 42),
      "owner-user",
      { DEPLOYMENT_MODE: "saas" },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      status: "refused",
      reason: SHARED_BOT_ACCOUNT_AGE_UNVERIFIED_SKIP_REASON,
    });
    expect(sent).toHaveLength(0);
    expect(claims(db)).toHaveLength(0);
  });

  test("an exhausted saas quota refuses 409 with no claim and no enqueue", async () => {
    const { db } = fixture();
    const stamp = new Date().toISOString();
    seedWorkspace(db, "ws-platform", "platform");
    seedBot(db, "shared-bot", 9103, { workspaceId: "ws-platform" });
    seed(db, "UPDATE review_bots SET scope = 'shared', shared_at = datetime('now') WHERE id = 'shared-bot'");
    seed(
      db,
      "UPDATE app_install_bots SET bot_id = 'shared-bot' WHERE github_app_id = ? AND workspace_id = 'ws-acme'",
      APP_ACME,
    );
    seed(
      db,
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
       VALUES ('ws-acme', 'pro', 'active', ?, ?)`,
      stamp,
      stamp,
    );
    seed(
      db,
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES (?, 'pro', ?, 2900, 5, 10, 1, 1000000000, 0, 20, 500, ?)`,
      `pro:${stamp}`,
      stamp,
      stamp,
    );
    const { res, sent } = await postRerun(
      db,
      targetRerunPath("acme", TARGET_ACME, "acme", "api", 42),
      "owner-user",
      { DEPLOYMENT_MODE: "saas" },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ status: "refused", reason: QUOTA_PLAN_SKIP_REASON });
    expect(sent).toHaveLength(0);
    expect(claims(db)).toHaveLength(0);
  });

  test("a closed review.route.workflow gate refuses 409 with no claim and no enqueue", async () => {
    const paths = [
      targetRerunPath("acme", TARGET_ACME, "acme", "api", 42),
      workspaceRerunPath("acme", "acme", "api", 42),
    ];
    for (const [index, path] of paths.entries()) {
      const { db } = fixture();
      if (index === 0) {
        seed(db, "UPDATE review_runtime_settings SET value = 'off' WHERE key = 'review.route.workflow'");
      } else {
        seed(db, "DELETE FROM review_runtime_settings WHERE key = 'review.route.workflow'");
      }
      const { res, sent } = await postRerun(db, path, "owner-user");
      expect(res.status, path).toBe(409);
      const body: unknown = await res.json();
      if (
        body === null ||
        typeof body !== "object" ||
        !("status" in body) ||
        body.status !== "refused" ||
        !("reason" in body) ||
        typeof body.reason !== "string"
      ) {
        throw new Error(`unexpected closed-gate refusal body: ${JSON.stringify(body)}`);
      }
      expect(body.reason, path).toMatch(/gate|workflow|route/i);
      expect(sent, path).toHaveLength(0);
      expect(claims(db), path).toHaveLength(0);
    }
  });

  test("an active maintenance window refuses manual rerun 503 with no claim and no enqueue", async () => {
    for (const path of [
      targetRerunPath("acme", TARGET_ACME, "acme", "api", 42),
      workspaceRerunPath("acme", "acme", "api", 42),
    ]) {
      const { db } = fixture();
      await setMaintenanceMode(
        db,
        { enabled: true, reason: "backfill", actor: "operator" },
        new Date().toISOString(),
      );
      const { res, sent } = await postRerun(db, path, "owner-user");
      expect(res.status, path).toBe(503);
      const body: unknown = await res.json();
      if (
        body === null ||
        typeof body !== "object" ||
        !("maintenance" in body) ||
        body.maintenance !== true ||
        !("reason" in body) ||
        body.reason !== "backfill"
      ) {
        throw new Error(`unexpected maintenance refusal body: ${JSON.stringify(body)}`);
      }
      expect(sent, path).toHaveLength(0);
      expect(claims(db), path).toHaveLength(0);
    }
  });
});
