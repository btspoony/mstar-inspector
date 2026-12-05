import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { LAST_WORKSPACE_COOKIE, SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { setMaintenanceMode } from "../../src/dashboard/runtime-config-store";
import { createUser } from "../../src/dashboard/users";
import type { Env } from "../../src/worker/env";
import type { D1BatchResult, D1StatementLike } from "../../src/store/types";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "middleware", "batch", "secret", "32-bytes!"].join("-");
const MEMBER = "dana";
const OPERATOR = "Support-Bot";

type RoundtripEvent = {
  kind: "batch" | "standalone";
  sqls: string[];
};

function observeD1(db: TestD1): { observed: TestD1; events: RoundtripEvent[] } {
  const events: RoundtripEvent[] = [];
  const preparedSql = new WeakMap<object, string>();
  const wrapStatement = (inner: D1StatementLike, sql: string): D1StatementLike => {
    const wrapped: D1StatementLike = {
      bind(...values: unknown[]) {
        const bound = inner.bind(...values);
        return wrapStatement(bound, sql);
      },
      async first<T = Record<string, unknown>>() {
        events.push({ kind: "standalone", sqls: [sql] });
        return inner.first<T>();
      },
      async all<T = Record<string, unknown>>() {
        events.push({ kind: "standalone", sqls: [sql] });
        return inner.all<T>();
      },
      async run<T = Record<string, unknown>>() {
        events.push({ kind: "standalone", sqls: [sql] });
        return inner.run<T>();
      },
    };
    preparedSql.set(wrapped, sql);
    return wrapped;
  };
  const observed = {
    raw: db.raw,
    boundValueCounts: db.boundValueCounts,
    prepare(query: string) {
      const inner = db.prepare(query);
      return wrapStatement(inner, query);
    },
    async batch(statements: D1StatementLike[]): Promise<D1BatchResult[]> {
      events.push({
        kind: "batch",
        sqls: statements.map((stmt) => preparedSql.get(stmt) ?? "<unknown>"),
      });
      // Run via db.raw transaction using inner statements by executing db.batch on unwrapped statements?
      // Wait: wrapStatement.run() pushes standalone if called by db.batch, so unwrap or track via direct delegate:
      return db.batch(
        statements.map((stmt) => {
          // Call inner directly by re-wrapping isn't needed if we avoid double-recording:
          return {
            bind: stmt.bind.bind(stmt),
            first: stmt.first.bind(stmt),
            all: stmt.all.bind(stmt),
            run: async <T = Record<string, unknown>>() => {
              const before = events.length;
              const result = await stmt.run<T>();
              if (events.length > before) events.pop();
              return result;
            },
          };
        }),
      );
    },
  } as TestD1;
  return { observed, events };
}

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    PLATFORM_OPERATORS: OPERATOR.toLowerCase(),
    DB: db,
  } as unknown as Env;
}

async function seedFixture(): Promise<{ db: TestD1 }> {
  const db = createMigratedTestD1();
  const dana = await createUser(db, { login: MEMBER, role: "member" });
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    )
    .run("ws-acme", "acme", "Acme", "2026-10-01T00:00:00.000Z");
  db.raw
    .prepare("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)")
    .run("ws-acme", dana.id, "2026-10-01T00:00:00.000Z");
  return { db };
}

describe("dashboard middleware D1 batching", () => {
  test("authenticated member API request batches maintenance + workspace access into 1 D1 roundtrip", async () => {
    const { db } = await seedFixture();
    const { observed, events } = observeD1(db);
    const session = await createSessionValue(MEMBER, null, SESSION_SECRET);
    const res = await worker.fetch(
      new Request("https://worker.local/dashboard/acme/api/settings/concurrency", {
        headers: {
          Cookie: `${SESSION_COOKIE}=${session}`,
          Accept: "application/json",
        },
      }),
      envFor(observed),
    );
    expect(res.status).toBe(200);
    // Route handler runs after middleware and queries max_concurrent_reviews.
    const routeIndex = events.findIndex((e) =>
      e.sqls.some((sql) => sql.includes("max_concurrent_reviews")),
    );
    expect(routeIndex).toBeGreaterThan(0);
    const middlewareEvents = events.slice(0, routeIndex);
    expect(middlewareEvents).toHaveLength(1);
    expect(middlewareEvents[0]!.kind).toBe("batch");
    expect(middlewareEvents[0]!.sqls.some((sql) => sql.includes("review_runtime_settings WHERE key IN"))).toBe(true);
    expect(middlewareEvents[0]!.sqls.some((sql) => sql.includes("FROM users u"))).toBe(true);
  });

  test("authenticated member API request under closed maintenance returns 503 in 1 batch roundtrip", async () => {
    const { db } = await seedFixture();
    await setMaintenanceMode(db, { enabled: true, reason: "backfill", actor: OPERATOR }, "2026-11-17T09:00:00.000Z");
    const { observed, events } = observeD1(db);
    const session = await createSessionValue(MEMBER, null, SESSION_SECRET);
    const res = await worker.fetch(
      new Request("https://worker.local/dashboard/acme/api/settings/concurrency", {
        headers: {
          Cookie: `${SESSION_COOKIE}=${session}`,
          Accept: "application/json",
        },
      }),
      envFor(observed),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      maintenance: true,
      reason: "backfill",
      since: "2026-11-17T09:00:00.000Z",
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe("batch");
  });

  test("removed member API request gets 403 + expired cookies when open, and 503 when maintenance is closed", async () => {
    const { db } = await seedFixture();
    const session = await createSessionValue("mallory", null, SESSION_SECRET);

    const { observed: openDb, events: openEvents } = observeD1(db);
    const openRes = await worker.fetch(
      new Request("https://worker.local/dashboard/acme/api/settings/concurrency", {
        headers: {
          Cookie: `${SESSION_COOKIE}=${session}`,
          Accept: "application/json",
        },
      }),
      envFor(openDb),
    );
    expect(openRes.status).toBe(403);
    expect(openEvents).toHaveLength(1);
    expect(openEvents[0]!.kind).toBe("batch");
    const setCookies = openRes.headers.getSetCookie();
    expect(setCookies.some((c) => c.startsWith(`${SESSION_COOKIE}=;`) && c.includes("Max-Age=0"))).toBe(true);
    expect(setCookies.some((c) => c.startsWith(`${LAST_WORKSPACE_COOKIE}=;`) && c.includes("Max-Age=0"))).toBe(true);

    await setMaintenanceMode(db, { enabled: true, reason: "backfill", actor: OPERATOR }, "2026-11-17T09:00:00.000Z");
    const { observed: closedDb, events: closedEvents } = observeD1(db);
    const closedRes = await worker.fetch(
      new Request("https://worker.local/dashboard/acme/api/settings/concurrency", {
        headers: {
          Cookie: `${SESSION_COOKIE}=${session}`,
          Accept: "application/json",
        },
      }),
      envFor(closedDb),
    );
    expect(closedRes.status).toBe(503);
    expect(closedEvents).toHaveLength(1);
  });

  test("unauthenticated API request skips access query and enforces maintenance gate", async () => {
    const { db } = await seedFixture();
    const { observed: openDb, events: openEvents } = observeD1(db);
    const openRes = await worker.fetch(
      new Request("https://worker.local/dashboard/acme/api/settings/concurrency", {
        headers: { Accept: "application/json" },
      }),
      envFor(openDb),
    );
    expect(openRes.status).toBe(302);
    expect(openRes.headers.get("Location")).toBe("/dashboard/login");
    expect(openEvents).toHaveLength(1);
    expect(openEvents[0]!.sqls).toHaveLength(1);
    expect(openEvents[0]!.sqls[0]).toContain("review_runtime_settings WHERE key IN");

    await setMaintenanceMode(db, { enabled: true, reason: "backfill", actor: OPERATOR }, "2026-11-17T09:00:00.000Z");
    const closedRes = await worker.fetch(
      new Request("https://worker.local/dashboard/acme/api/settings/concurrency", {
        headers: { Accept: "application/json" },
      }),
      envFor(db),
    );
    expect(closedRes.status).toBe(503);
  });
});
