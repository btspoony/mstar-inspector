import { describe, expect, mock, test } from "bun:test";
import { Webhooks } from "@octokit/webhooks";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { syncSplitPair, createMigratedTestD1, type TestD1 } from "../store/helpers";
import {
  TARGET_BRANCH_IGNORED_REASON,
  classifyEvent,
  classifyWebhook,
  type ReviewTriggerContext,
} from "../../src/worker/webhooks";

const TEST_KEY = Buffer.alloc(32, 7).toString("base64");
const SECRET = "test-webhook-secret";
const TS = "2026-01-01T00:00:00.000Z";
const FILTER: ReviewTriggerContext = {
  mode: "every_push",
  appSlug: "app-x",
  targetBranches: ["main", "release/*"],
};

function prPayload(overrides: { action?: string; base?: { ref?: string | null } | null } = {}): string {
  const pullRequest: Record<string, unknown> = {
    number: 7,
    title: "Change",
    state: "open",
    merged: false,
    head: { sha: "abc123" },
    user: { login: "alice" },
  };
  if (overrides.base !== undefined && overrides.base !== null) pullRequest.base = overrides.base;
  return JSON.stringify({
    action: overrides.action ?? "opened",
    number: 7,
    installation: { id: 123 },
    pull_request: pullRequest,
    repository: { id: 5000, name: "widgets", owner: { login: "alice" } },
  });
}

function mentionPayload(appSlug = "app-x"): string {
  return JSON.stringify({
    action: "created",
    installation: { id: 123 },
    comment: { body: `@${appSlug} please take another look`, id: 900000001 },
    issue: { number: 7, pull_request: {}, user: { login: "alice" } },
    repository: { id: 5000, name: "widgets", owner: { login: "alice" } },
    sender: { type: "User", login: "alice" },
  });
}

describe("classifyEvent — pull_request target-branch filter", () => {
  test("empty targetBranches leaves admission unchanged", () => {
    const outcome = classifyEvent(
      "pull_request",
      prPayload({ base: { ref: "develop" } }),
      undefined,
      { mode: "every_push", appSlug: "app-x", targetBranches: [] },
    );
    expect(outcome.kind).toBe("job");
  });

  test("configured filter allows matching branches and ignores unmatched ones", () => {
    for (const ref of ["main", "release/1.0"]) {
      const outcome = classifyEvent("pull_request", prPayload({ base: { ref } }), undefined, FILTER);
      expect(outcome.kind).toBe("job");
    }
    const ignored = classifyEvent("pull_request", prPayload({ base: { ref: "develop" } }), undefined, FILTER);
    expect(ignored).toEqual({ kind: "ignore", reason: TARGET_BRANCH_IGNORED_REASON });
  });

  test("missing or blank base.ref is ignored when a filter is configured", () => {
    for (const payload of [
      prPayload(),
      prPayload({ base: null }),
      prPayload({ base: {} }),
      prPayload({ base: { ref: null } }),
      prPayload({ base: { ref: "   " } }),
    ]) {
      const outcome = classifyEvent("pull_request", payload, undefined, FILTER);
      expect(outcome).toEqual({ kind: "ignore", reason: TARGET_BRANCH_IGNORED_REASON });
    }
  });

  test("closed still returns pr-closed when the base branch is unmatched", () => {
    const outcome = classifyEvent(
      "pull_request",
      prPayload({ action: "closed", base: { ref: "develop" } }),
      undefined,
      FILTER,
    );
    expect(outcome.kind).toBe("pr-closed");
  });

  test("issue_comment mention still returns job with the same filter configured", () => {
    const outcome = classifyEvent("issue_comment", mentionPayload(), undefined, FILTER);
    expect(outcome.kind).toBe("job");
  });

  test("classifyWebhook resolver threads targetBranches through", async () => {
    const body = prPayload({ base: { ref: "develop" } });
    const signature = await new Webhooks({ secret: SECRET }).sign(body);
    const outcome = await classifyWebhook(SECRET, body, signature, "pull_request", undefined, undefined, async () => FILTER);
    expect(outcome).toEqual({ kind: "ignore", reason: TARGET_BRANCH_IGNORED_REASON });
  });
});

async function seedApp(db: TestD1, targetBranches?: readonly string[]): Promise<string> {
  const id = "app-x";
  const box = createSecretbox(TEST_KEY);
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'tester', 'active', NULL, datetime('now'), datetime('now'))`,
    )
    .run(
      id,
      id,
      5001,
      id,
      await box.encryptSecret("test-pem", `github_apps.private_key_enc:${id}`),
      await box.encryptSecret(SECRET, `github_apps.webhook_secret_enc:${id}`),
    );
  syncSplitPair(db);
  db.raw.prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES (?, 'default')").run(id);
  db.raw
    .prepare(
      `INSERT INTO review_targets
         (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
          review_trigger_mode, created_by, created_at, updated_at)
       VALUES (?, 'default', ?, ?, ?, ?, ?, ?, 'tester', datetime('now'), datetime('now'))`,
    )
    .run(`target-${id}`, id, id, 5000, "alice", "widgets", "every_push");
  if (targetBranches !== undefined) {
    db.raw
      .prepare(
        `INSERT INTO target_review_rules
           (target_id, workspace_id, target_branches_json, updated_by, updated_at)
         VALUES (?, 'default', ?, 'tester', ?)`,
      )
      .run(`target-${id}`, JSON.stringify(targetBranches), TS);
  }
  db.raw
    .prepare(
      `INSERT OR REPLACE INTO review_runtime_settings (key, value, updated_at)
       VALUES ('review.route.workflow', 'on', datetime('now'))`,
    )
    .run();
  return id;
}

function makeEnv(db: unknown): { env: Env; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  const env: Env = {
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} } as never,
    REVIEW_QUEUE: { send: mock(async (body: Record<string, unknown>) => { sent.push(body); }) } as never,
    DB: db as never,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DEPLOYMENT_MODE: "self-hosted",
  };
  return { env, sent };
}

async function deliver(appId: string, payload: string, env: Env, event = "pull_request"): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local/webhook/default/${appId}`, {
      method: "POST",
      headers: { "x-hub-signature-256": await new Webhooks({ secret: SECRET }).sign(payload), "x-github-event": event },
      body: payload,
    }),
    env,
  );
}

describe("per-App webhook route — target-branch filter", () => {
  test("unmatched base branch returns 200 ignored with zero enqueue and zero failure rows", async () => {
    const db = createMigratedTestD1();
    const appId = await seedApp(db, ["main", "release/*"]);
    const { env, sent } = makeEnv(db);
    const res = await deliver(appId, prPayload({ base: { ref: "develop" } }), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const failures = db.raw.query("SELECT * FROM review_failures").all();
    expect(failures).toHaveLength(0);
  });

  test("missing base.ref is ignored when the target filter is configured", async () => {
    const db = createMigratedTestD1();
    const appId = await seedApp(db, ["main"]);
    const { env, sent } = makeEnv(db);
    const res = await deliver(appId, prPayload(), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    expect(db.raw.query("SELECT * FROM review_failures").all()).toHaveLength(0);
  });

  test("matching base branch still enqueues", async () => {
    const db = createMigratedTestD1();
    const appId = await seedApp(db, ["main", "release/*"]);
    const { env, sent } = makeEnv(db);
    const res = await deliver(appId, prPayload({ base: { ref: "release/1.0" } }), env);
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  test("@bot mention still enqueues with the same filter configured", async () => {
    const db = createMigratedTestD1();
    const appId = await seedApp(db, ["main"]);
    const { env, sent } = makeEnv(db);
    const res = await deliver(appId, mentionPayload(), env, "issue_comment");
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ triggered_by: "issue_comment", pr_number: 7 });
  });
});
