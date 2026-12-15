import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "workspace", "scope", "routes", "32-bytes!"].join("-");
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    DB: db,
  } as unknown as Env;
}

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedUser(db: TestD1, login: string): string {
  const id = crypto.randomUUID();
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    id,
    login,
    "2026-10-01T00:00:00.000Z",
  );
  return id;
}

function seedMembership(
  db: TestD1,
  workspaceId: string,
  userId: string,
  role: "owner" | "admin" | "member",
): void {
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    workspaceId,
    userId,
    role,
    "2026-10-01T00:00:00.000Z",
  );
}

function fixture(): TestD1 {
  const db = createMigratedTestD1();
  const dana = seedUser(db, "dana");
  const erin = seedUser(db, "erin");
  const frank = seedUser(db, "frank");
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    "ws-acme",
    "acme",
    "acme",
    "2026-10-01T00:00:00.000Z",
  );
  seedMembership(db, "ws-acme", dana, "owner");
  seedMembership(db, "ws-acme", erin, "admin");
  seedMembership(db, "ws-acme", frank, "member");
  return db;
}

async function get(db: TestD1, ref: string, login: string): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/multi-push`, {
      headers: {
        Accept: "application/json",
        Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
      },
    }),
    withSpaAssets(envFor(db)),
  );
}

async function put(
  db: TestD1,
  ref: string,
  login: string,
  body: unknown,
): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/multi-push`, {
      method: "PUT",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
      },
      body: JSON.stringify(body),
    }),
    withSpaAssets(envFor(db)),
  );
}

function storedPair(db: TestD1): unknown {
  return db.raw
    .query(
      "SELECT multi_push_strategy, rapid_push_debounce_ms FROM workspaces WHERE id = 'ws-acme'",
    )
    .get();
}

describe("multi-push workspace settings routes", () => {
  test("multi-push GET answers the defaults and debounce range for an owner and an admin", async () => {
    const db = fixture();
    for (const login of ["dana", "erin"]) {
      const res = await get(db, "ws-acme", login);
      expect(res.status, login).toBe(200);
      expect(await res.json(), login).toEqual({
        multiPushStrategy: "preempt",
        rapidPushDebounceMs: 8000,
        min: 0,
        max: 60000,
        degraded: false,
      });
    }
  });

  test("multi-push PUT round-trips the stored pair and GET reflects it", async () => {
    const db = fixture();
    const res = await put(db, "ws-acme", "dana", {
      multiPushStrategy: "coalesce_wait",
      rapidPushDebounceMs: 4000,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      multiPushStrategy: "coalesce_wait",
      rapidPushDebounceMs: 4000,
      min: 0,
      max: 60000,
      degraded: false,
    });
    expect(storedPair(db)).toEqual({
      multi_push_strategy: "coalesce_wait",
      rapid_push_debounce_ms: 4000,
    });
    expect(
      db.raw
        .query(
          "SELECT action, target_type, target_id FROM platform_audit_events WHERE action = 'workspace.multi_push.set'",
        )
        .all(),
    ).toEqual([
      {
        action: "workspace.multi_push.set",
        target_type: "workspace",
        target_id: "ws-acme",
      },
    ]);

    const read = await get(db, "ws-acme", "dana");
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({
      multiPushStrategy: "coalesce_wait",
      rapidPushDebounceMs: 4000,
      min: 0,
      max: 60000,
      degraded: false,
    });
  });

  test("multi-push PUT by an admin leaves the unnamed column untouched", async () => {
    const db = fixture();
    const res = await put(db, "ws-acme", "erin", { rapidPushDebounceMs: 0 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      multiPushStrategy: "preempt",
      rapidPushDebounceMs: 0,
      min: 0,
      max: 60000,
      degraded: false,
    });
    expect(storedPair(db)).toEqual({
      multi_push_strategy: null,
      rapid_push_debounce_ms: 0,
    });
  });

  test("multi-push routes refuse a plain member with 403 and write nothing", async () => {
    const db = fixture();
    const read = await get(db, "ws-acme", "frank");
    expect(read.status).toBe(403);
    expect(await read.json()).toEqual({ error: "forbidden" });

    const write = await put(db, "ws-acme", "frank", { multiPushStrategy: "coalesce_wait" });
    expect(write.status).toBe(403);
    expect(await write.json()).toEqual({ error: "forbidden" });
    expect(storedPair(db)).toEqual({ multi_push_strategy: null, rapid_push_debounce_ms: null });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get()).toEqual({
      n: 0,
    });
  });

  test("multi-push PUT rejects off-vocabulary values with 400 and writes nothing", async () => {
    const db = fixture();
    for (const body of [
      { multiPushStrategy: "cancel" },
      { rapidPushDebounceMs: 60001 },
      { rapidPushDebounceMs: -1 },
      { rapidPushDebounceMs: 1.5 },
    ]) {
      const res = await put(db, "ws-acme", "dana", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(storedPair(db)).toEqual({ multi_push_strategy: null, rapid_push_debounce_ms: null });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get()).toEqual({
      n: 0,
    });
  });
});
