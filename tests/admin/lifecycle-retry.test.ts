import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { stagePublication, type PublicationPayload } from "../../src/store/finding-lifecycle";
import { createMigratedTestD1, seedTarget, syncSplitPair, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "lifecycle", "retry", "session", "32-bytes!"].join("-");
const OPERATOR = "Lifecycle-Operator";
const APP_ID = "11111111-2222-3333-4444-555555555555";
const TARGET_ID = "11111111-2222-3333-4444-777777777777";
const TS = "2026-12-08T00:00:00.000Z";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const SCOPE = { appId: APP_ID, installationId: 123, owner: "acme", repo: "widgets", prNumber: 42 };
const RETRY_PATH = "https://worker.local/_internal_admin/api/lifecycle/retry";

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {}, metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }) },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    PLATFORM_OPERATORS: OPERATOR.toLowerCase(),
    DB: db,
  } as unknown as Env;
}

function payload(): PublicationPayload {
  return {
    version: 1,
    scope: SCOPE,
    headSha: SHA,
    kind: "review",
    round: 1,
    targetCommentId: null,
    body: "review body",
    bodySha256: "b".repeat(64),
    artifact: null,
    lifecycle: null,
    lineIntents: [],
  };
}

async function fixture(options: { blocked?: boolean } = {}): Promise<TestD1> {
  const db = createMigratedTestD1();
  db.raw
    .prepare("INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)")
    .run(crypto.randomUUID(), OPERATOR, TS);
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by, status, deleted_at, created_at, updated_at)
       VALUES (?, 1001, 'lifecycle-admin', 'enc', 'enc', 'tester', 'active', NULL, ?, ?)`,
    )
    .run(APP_ID, TS, TS);
  syncSplitPair(db);
  seedTarget(db, APP_ID, { id: TARGET_ID });
  await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
  if (options.blocked !== false) {
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'local-error', recovery_action = 'blocked',
                action_reason = 'legacy-exhausted', attempts = 5,
                trigger_action_armed = 1, trigger_max_attempts = 2, trigger_attempts = 2
          WHERE id = 'pub-1'`,
      )
      .run();
  }
  return db;
}

async function post(db: TestD1, body: unknown, cookie = true): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie) headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}`;
  return worker.fetch(
    new Request(RETRY_PATH, { method: "POST", headers, body: JSON.stringify(body) }),
    envFor(db),
  );
}

const validBody = { scope: SCOPE, publicationId: "pub-1", reason: "replay the parked publication" };

describe("POST /_internal_admin/api/lifecycle/retry", () => {
  test("an operator retry reopens a blocked publication into discovery and audits actor + reason", async () => {
    const db = await fixture();
    const res = await post(db, validBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ retried: true });

    const row = db.raw
      .prepare(
        `SELECT recovery_state, recovery_action, attempts, trigger_action_armed, action_reason
           FROM review_publications WHERE id = 'pub-1'`,
      )
      .get() as {
        recovery_state: string;
        recovery_action: string;
        attempts: number;
        trigger_action_armed: number;
        action_reason: string | null;
      };
    expect(row).toMatchObject({
      recovery_state: "pending",
      recovery_action: "discovering",
      attempts: 0,
      trigger_action_armed: 0,
      action_reason: "replay the parked publication",
    });
    const audit = db.raw
      .prepare(
        `SELECT actor, prior_action, outcome, reason
           FROM review_publication_trigger_actions WHERE publication_id = 'pub-1'`,
      )
      .all() as Array<{ actor: string; prior_action: string; outcome: string; reason: string }>;
    expect(audit).toEqual([
      {
        actor: OPERATOR,
        prior_action: "blocked",
        outcome: "armed",
        reason: "replay the parked publication",
      },
    ]);
  });

  test("a terminal row is refused with 409 and stays untouched", async () => {
    const db = await fixture({ blocked: false });
    db.raw.prepare(`UPDATE review_publications SET phase = 'failed', attempts = 5 WHERE id = 'pub-1'`).run();
    const res = await post(db, validBody);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "retry_refused" });
    const row = db.raw.prepare(`SELECT phase, recovery_action FROM review_publications WHERE id = 'pub-1'`).get() as {
      phase: string;
      recovery_action: string;
    };
    expect(row).toEqual({ phase: "failed", recovery_action: "idle" });
    expect(
      db.raw.prepare(`SELECT COUNT(*) AS n FROM review_publication_trigger_actions`).get() as { n: number },
    ).toEqual({ n: 0 });
  });

  test("a missing reason is rejected before any store call", async () => {
    const db = await fixture();
    const res = await post(db, { scope: SCOPE, publicationId: "pub-1" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_retry_request" });
    expect(
      (db.raw.prepare(`SELECT recovery_action FROM review_publications WHERE id = 'pub-1'`).get() as {
        recovery_action: string;
      }).recovery_action,
    ).toBe("blocked");
  });

  test("an association retry without a publication is rejected as unsupported input with 400", async () => {
    const db = await fixture();
    const res = await post(db, {
      scope: SCOPE,
      associationId: "a-1",
      reason: "replay the resolution",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: unknown };
    expect(typeof body.error).toBe("string");
    expect(body.error).not.toBe("");
    expect(body.error).not.toBe("retry_audit_unavailable");
    const row = db.raw
      .prepare(`SELECT recovery_action FROM review_publications WHERE id = 'pub-1'`)
      .get() as { recovery_action: string };
    expect(row.recovery_action).toBe("blocked");
    expect(
      db.raw.prepare(`SELECT COUNT(*) AS n FROM review_publication_trigger_actions`).get() as { n: number },
    ).toEqual({ n: 0 });
  });

  test("an unauthenticated operator sees the indistinguishable 404", async () => {
    const db = await fixture();
    const res = await post(db, validBody, false);
    expect(res.status).toBe(404);
  });
});
