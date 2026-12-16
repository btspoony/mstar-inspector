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

async function call(
  db: TestD1,
  method: "GET" | "PUT",
  path: string,
  login: string,
  body?: unknown,
): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    withSpaAssets(envFor(db)),
  );
}

const REMOVED_ROUTES = [
  { method: "GET", path: "/dashboard/ws-acme/api/settings/concurrency" },
  { method: "PUT", path: "/dashboard/ws-acme/api/settings/concurrency", body: { concurrency: 4 } },
  { method: "GET", path: "/dashboard/ws-acme/api/settings/multi-push" },
  {
    method: "PUT",
    path: "/dashboard/ws-acme/api/settings/multi-push",
    body: { multiPushStrategy: "coalesce_wait", rapidPushDebounceMs: 4000 },
  },
  { method: "GET", path: "/dashboard/ws-acme/api/settings/check-min-score" },
  {
    method: "PUT",
    path: "/dashboard/ws-acme/api/settings/check-min-score",
    body: { min_score: 70 },
  },
] as const;

function workspaceRow(db: TestD1): unknown {
  return db.raw
    .query(
      "SELECT max_concurrent_reviews, multi_push_strategy, rapid_push_debounce_ms, check_min_score FROM workspaces WHERE id = 'ws-acme'",
    )
    .get();
}

describe("removed tenant settings routes", () => {
  test("concurrency, multi-push and check-min-score GET/PUT answer 404 and write nothing", async () => {
    const db = fixture();
    const before = workspaceRow(db);
    for (const route of REMOVED_ROUTES) {
      for (const login of ["dana", "erin", "frank"]) {
        const res = await call(db, route.method, route.path, login, "body" in route ? route.body : undefined);
        expect(res.status, `${route.method} ${route.path} as ${login}`).toBe(404);
      }
    }
    expect(workspaceRow(db)).toEqual(before);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get()).toEqual({ n: 0 });
  });

  test("the workspace name route and review-usage read remain", async () => {
    const db = fixture();
    const rename = await call(db, "PUT", "/dashboard/ws-acme/api/settings/name", "dana", {
      name: "Acme Labs",
    });
    expect(rename.status).toBe(200);
    expect(await rename.json()).toEqual({ name: "Acme Labs" });

    const usage = await call(db, "GET", "/dashboard/ws-acme/api/settings/review-usage", "dana");
    expect(usage.status).toBe(200);
    const payload = (await usage.json()) as { ownReviews: number; sharedReviews: number };
    expect(typeof payload.ownReviews).toBe("number");
    expect(typeof payload.sharedReviews).toBe("number");
  });
});
