import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createInvite } from "../../src/dashboard/invite-store";
import { createUser } from "../../src/dashboard/users";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import type { D1BatchResult, D1StatementLike } from "../../src/store/types";
import {
  D1_BOOKMARK_COOKIE,
  appendD1BookmarkCookie,
  readD1Bookmark,
  sessionBookmark,
  sessionForPrimary,
  sessionForRead,
} from "../../src/store/d1-session";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "./helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "d1", "session", "secret", "32-bytes!"].join("-");
const ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");
const OWNER = "alice";
const OPERATOR = "ops-admin";

type SessionTrace = {
  arg: string;
  queries: string[];
  batchCount: number;
};

function instrumentD1WithSessions(base: TestD1, bookmarkSeq = ["bm-1", "bm-2", "bm-3"]) {
  let seqIndex = 0;
  const directQueries: string[] = [];
  const sessions: SessionTrace[] = [];

  const trackStatement = (stmt: D1StatementLike, sql: string, log: string[]): D1StatementLike => ({
    bind(...values: unknown[]) {
      return trackStatement(stmt.bind(...values), sql, log);
    },
    async first<T = Record<string, unknown>>() {
      log.push(sql);
      return stmt.first<T>();
    },
    async all<T = Record<string, unknown>>() {
      log.push(sql);
      return stmt.all<T>();
    },
    async run<T = Record<string, unknown>>() {
      log.push(sql);
      return stmt.run<T>();
    },
  });

  const db = {
    raw: base.raw,
    boundValueCounts: base.boundValueCounts,
    prepare(query: string) {
      return trackStatement(base.prepare(query), query, directQueries);
    },
    async batch(statements: D1StatementLike[]): Promise<D1BatchResult[]> {
      directQueries.push(`[batch:${statements.length}]`);
      return base.batch(statements);
    },
    withSession(constraintOrBookmark = "first-unconstrained") {
      const trace: SessionTrace = {
        arg: constraintOrBookmark,
        queries: [],
        batchCount: 0,
      };
      sessions.push(trace);
      let currentBookmark: string | null = null;
      const advanceBookmark = () => {
        if (currentBookmark === null) {
          currentBookmark = bookmarkSeq[seqIndex] ?? `bm-${seqIndex + 1}`;
          seqIndex += 1;
        }
      };
      const wrapSessionStmt = (stmt: D1StatementLike, sql: string): D1StatementLike => ({
        bind(...values: unknown[]) {
          return wrapSessionStmt(stmt.bind(...values), sql);
        },
        async first<T = Record<string, unknown>>() {
          trace.queries.push(sql);
          advanceBookmark();
          return stmt.first<T>();
        },
        async all<T = Record<string, unknown>>() {
          trace.queries.push(sql);
          advanceBookmark();
          return stmt.all<T>();
        },
        async run<T = Record<string, unknown>>() {
          trace.queries.push(sql);
          advanceBookmark();
          return stmt.run<T>();
        },
      });
      return {
        prepare(query: string) {
          return wrapSessionStmt(base.prepare(query), query);
        },
        async batch(statements: D1StatementLike[]): Promise<D1BatchResult[]> {
          trace.batchCount += 1;
          trace.queries.push(`[batch:${statements.length}]`);
          advanceBookmark();
          return base.batch(statements);
        },
        getBookmark() {
          return currentBookmark;
        },
      };
    },
  };

  return { db: db as unknown as TestD1, directQueries, sessions };
}

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} } as unknown as Env["IDEMPOTENCY_KV"],
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: ENCRYPTION_KEY,
    PLATFORM_OPERATORS: OPERATOR,
    DB: db,
  } as unknown as Env;
}

async function seedWorld() {
  const base = createMigratedTestD1();
  const alice = await createUser(base, { login: OWNER, role: "member" });
  await createUser(base, { login: OPERATOR, role: "member" });
  const now = new Date().toISOString();
  base.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)")
    .run("ws-acme", "acme", "Acme", now);
  base.raw
    .prepare("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)")
    .run("ws-acme", alice.id, now);
  base.raw
    .prepare("INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at) VALUES ('ws-acme', 'pro', 'active', ?, ?)")
    .run(now, now);

  seedBot(base, "app-acme", 4101);
  base.raw.prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES ('app-acme', 'ws-acme')").run();
  const targetId = seedTarget(base, "app-acme", { id: "target-acme", workspaceId: "ws-acme" });
  await createReviewBotsStore(base).upsertPullRequest({
    appId: "app-acme",
    targetId,
    owner: "acme",
    repo: "widgets",
    prNumber: 7,
    title: "Test PR",
    state: "open",
    headSha: "a".repeat(40),
  });
  return { base, targetId, ownerId: alice.id };
}

describe("d1-session helper", () => {
  test("sessionForRead uses first-unconstrained when bookmark is absent or empty, and passes explicit bookmark", () => {
    const calls: string[] = [];
    const fakeSession = { prepare: () => {}, batch: async () => [], getBookmark: () => "bm-x" };
    const db = {
      prepare: () => {},
      batch: async () => [],
      withSession(arg = "first-unconstrained") {
        calls.push(arg);
        return fakeSession;
      },
    };

    expect(sessionForRead(db)).toBe(fakeSession);
    expect(sessionForRead(db, null)).toBe(fakeSession);
    expect(sessionForRead(db, "")).toBe(fakeSession);
    expect(sessionForRead(db, "bm-42")).toBe(fakeSession);
    expect(calls).toEqual(["first-unconstrained", "first-unconstrained", "first-unconstrained", "bm-42"]);
  });

  test("sessionForPrimary uses first-primary when withSession exists", () => {
    const calls: string[] = [];
    const fakeSession = { prepare: () => {}, batch: async () => [], getBookmark: () => "bm-p" };
    const db = {
      prepare: () => {},
      batch: async () => [],
      withSession(arg = "first-unconstrained") {
        calls.push(arg);
        return fakeSession;
      },
    };

    expect(sessionForPrimary(db)).toBe(fakeSession);
    expect(calls).toEqual(["first-primary"]);
  });

  test("sessionForRead and sessionForPrimary fall back to returning db unchanged when withSession is absent", () => {
    const plainDb = {
      prepare: () => {
        throw new Error("unused");
      },
      batch: async () => [],
    };
    expect(sessionForRead(plainDb)).toBe(plainDb);
    expect(sessionForRead(plainDb, "bm-99")).toBe(plainDb);
    expect(sessionForPrimary(plainDb)).toBe(plainDb);
    expect(sessionBookmark(plainDb)).toBeNull();
  });

  test("sessionBookmark returns null when getBookmark is missing or returns null", () => {
    expect(sessionBookmark(null)).toBeNull();
    expect(sessionBookmark(undefined)).toBeNull();
    expect(sessionBookmark({})).toBeNull();
    expect(sessionBookmark({ getBookmark: () => null })).toBeNull();
    expect(sessionBookmark({ getBookmark: () => "bm-7" })).toBe("bm-7");
  });

  test("readD1Bookmark reads cookie first and falls back to X-D1-Bookmark header", async () => {
    const app = new Hono();
    app.get("/check", (c) => c.json({ bookmark: readD1Bookmark(c) ?? null }));

    const fromCookie = await app.request("https://worker.local/check", {
      headers: {
        Cookie: "other=1; X-D1-Bookmark=bm-cookie",
        "X-D1-Bookmark": "bm-header",
      },
    });
    expect(await fromCookie.json()).toEqual({ bookmark: "bm-cookie" });

    const fromHeader = await app.request("https://worker.local/check", {
      headers: { "X-D1-Bookmark": "bm-header" },
    });
    expect(await fromHeader.json()).toEqual({ bookmark: "bm-header" });

    const absent = await app.request("https://worker.local/check");
    expect(await absent.json()).toEqual({ bookmark: null });
  });

  test("appendD1BookmarkCookie formats attributes for HTTP and HTTPS and skips empty bookmarks", async () => {
    const app = new Hono();
    app.post("/write", (c) => {
      const bm = c.req.query("bm");
      c.header("Set-Cookie", "existing=1; Path=/");
      appendD1BookmarkCookie(c, { getBookmark: () => bm ?? null });
      return c.json({ ok: true });
    });

    const httpRes = await app.request("http://worker.local/write?bm=bm-100", { method: "POST" });
    expect(httpRes.headers.getSetCookie()).toEqual([
      "existing=1; Path=/",
      "X-D1-Bookmark=bm-100; HttpOnly; SameSite=Lax; Path=/; Max-Age=60",
    ]);

    const httpsRes = await app.request("https://worker.local/write?bm=bm-200", { method: "POST" });
    expect(httpsRes.headers.getSetCookie()).toEqual([
      "existing=1; Path=/",
      "X-D1-Bookmark=bm-200; HttpOnly; SameSite=Lax; Path=/; Max-Age=60; Secure",
    ]);

    const emptyRes = await app.request("https://worker.local/write", { method: "POST" });
    expect(emptyRes.headers.getSetCookie()).toEqual(["existing=1; Path=/"]);
  });
});

describe("route-level primary-vs-replica and bookmark propagation", () => {
  test("allowlisted dashboard read routes run auth/membership on primary and read queries via sessionForRead", async () => {
    const { base, targetId } = await seedWorld();
    const sessionCookie = `${SESSION_COOKIE}=${await createSessionValue(OWNER, null, SESSION_SECRET)}`;
    const allowlistedPaths = [
      "/dashboard/acme/api/insights/summary",
      `/dashboard/acme/api/targets/${targetId}/insights/summary`,
      "/dashboard/acme/api/insights/token-usage",
      `/dashboard/acme/api/targets/${targetId}/token-usage`,
      "/dashboard/acme/api/pull-requests",
      `/dashboard/acme/api/targets/${targetId}/pull-requests`,
      "/dashboard/acme/api/pull-requests/acme/widgets/7",
      "/dashboard/acme/api/pull-requests/acme/widgets/7/findings",
      "/dashboard/acme/api/pull-requests/acme/widgets/7/reviews",
      "/dashboard/acme/api/pull-requests/acme/widgets/7/failures",
      "/dashboard/acme/api/apps/4101/deliveries",
      "/dashboard/acme/api/audit",
      "/dashboard/acme/api/settings/review-usage",
    ];

    for (const path of allowlistedPaths) {
      const { db, directQueries, sessions } = instrumentD1WithSessions(base);
      const res = await worker.fetch(
        new Request(`https://worker.local${path}`, {
          headers: {
            Cookie: `${sessionCookie}; ${D1_BOOKMARK_COOKIE}=bm-client-9`,
            Accept: "application/json",
          },
        }),
        withSpaAssets(envFor(db)),
      );
      expect(res.status).toBe(200);
      expect(directQueries.length).toBeGreaterThan(0);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.arg).toBe("bm-client-9");
      expect(sessions[0]!.queries.length).toBeGreaterThan(0);
    }
  });

  test("review usage keeps plan, shared-bot and quota configuration on primary and only aggregates on the replica", async () => {
    const { base } = await seedWorld();
    const { db, directQueries, sessions } = instrumentD1WithSessions(base);
    const cookie = `${SESSION_COOKIE}=${await createSessionValue(OWNER, null, SESSION_SECRET)}`;
    const res = await worker.fetch(
      new Request("https://worker.local/dashboard/acme/api/settings/review-usage", {
        headers: { Cookie: `${cookie}; ${D1_BOOKMARK_COOKIE}=bm-usage-1`, Accept: "application/json" },
      }),
      withSpaAssets(envFor(db)),
    );
    expect(res.status).toBe(200);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.arg).toBe("bm-usage-1");
    const replica = sessions[0]!.queries.join("\n");
    // The usage aggregate is the read session's only work.
    expect(replica).toMatch(/LEFT JOIN review_targets/i);
    expect(replica).not.toMatch(/workspace_subscriptions/i);
    expect(replica).not.toMatch(/quota_profiles/i);
    expect(replica).not.toMatch(/FROM review_bots\s+r/i);
    // Live configuration reads stayed on the primary handle.
    const primary = directQueries.join("\n");
    expect(primary).toMatch(/workspace_subscriptions/i);
    expect(primary).toMatch(/quota_profiles/i);
    expect(primary).toMatch(/FROM review_bots\s+r/i);
  });

  test("allowlisted admin readDurationReport runs operatorLogin on primary and report query via sessionForRead", async () => {
    const { base } = await seedWorld();
    const { db, directQueries, sessions } = instrumentD1WithSessions(base);
    const cookie = `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}`;
    const res = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime/duration-report", {
        headers: { Cookie: cookie },
      }),
      envFor(db),
    );
    expect(res.status).toBe(200);
    expect(directQueries.some((q) => q.includes("FROM users"))).toBe(true);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.arg).toBe("first-unconstrained");
    expect(sessions[0]!.queries.length).toBeGreaterThan(0);
  });

  test("non-allowlisted routes and serveSpaIndex stay on primary and do not open replica sessions", async () => {
    const { base } = await seedWorld();
    const { db, sessions } = instrumentD1WithSessions(base);
    const cookie = `${SESSION_COOKIE}=${await createSessionValue(OWNER, null, SESSION_SECRET)}`;
    for (const [path, accept] of [
      ["/dashboard/acme/api/targets", "application/json"],
      ["/dashboard/acme/api/members", "application/json"],
      ["/dashboard/acme/repos", "text/html"],
    ] as const) {
      const res = await worker.fetch(
        new Request(`https://worker.local${path}`, {
          headers: { Cookie: cookie, Accept: accept },
        }),
        withSpaAssets(envFor(db)),
      );
      expect(res.status).toBe(200);
    }
    expect(sessions).toHaveLength(0);
  });

  test("dashboard and admin mutations use first-primary and propagate X-D1-Bookmark cookie to subsequent reads", async () => {
    const { base } = await seedWorld();
    const { db, sessions } = instrumentD1WithSessions(base, ["bm-write-1", "bm-read-1", "bm-admin-1"]);
    const ownerCookie = `${SESSION_COOKIE}=${await createSessionValue(OWNER, null, SESSION_SECRET)}`;

    const writeRes = await worker.fetch(
      new Request("https://worker.local/dashboard/acme/api/settings/name", {
        method: "PUT",
        headers: {
          Cookie: ownerCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Acme Renamed" }),
      }),
      withSpaAssets(envFor(db)),
    );
    expect(writeRes.status).toBe(200);
    expect(sessions[0]?.arg).toBe("first-primary");
    const setCookie = writeRes.headers.getSetCookie().find((c) => c.startsWith(`${D1_BOOKMARK_COOKIE}=`));
    expect(setCookie).toBe(
      "X-D1-Bookmark=bm-write-1; HttpOnly; SameSite=Lax; Path=/; Max-Age=60; Secure",
    );

    const readRes = await worker.fetch(
      new Request("https://worker.local/dashboard/acme/api/audit", {
        headers: {
          Cookie: `${ownerCookie}; ${D1_BOOKMARK_COOKIE}=bm-write-1`,
          Accept: "application/json",
        },
      }),
      withSpaAssets(envFor(db)),
    );
    expect(readRes.status).toBe(200);
    expect(sessions[1]?.arg).toBe("bm-write-1");

    const operatorCookie = `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}`;
    const adminWriteRes = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/flags", {
        method: "PATCH",
        headers: {
          Cookie: operatorCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ key: "signup_open", enabled: false }),
      }),
      envFor(db),
    );
    expect(adminWriteRes.status).toBe(200);
    expect(sessions[2]?.arg).toBe("first-primary");
    const adminCookie = adminWriteRes.headers.getSetCookie().find((c) => c.startsWith(`${D1_BOOKMARK_COOKIE}=`));
    expect(adminCookie).toBe(
      "X-D1-Bookmark=bm-admin-1; HttpOnly; SameSite=Lax; Path=/; Max-Age=60; Secure",
    );
  });

  test("invite acceptance mutation uses first-primary and sets X-D1-Bookmark", async () => {
    const { base, ownerId } = await seedWorld();
    await createUser(base, { login: "bob", role: "member" });
    const invite = await createInvite(
      base,
      {
        workspaceId: "ws-acme",
        login: "bob",
        role: "member",
        invitedBy: ownerId,
        now: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      "saas",
    );
    const { db, sessions } = instrumentD1WithSessions(base, ["bm-invite-1"]);
    const bobCookie = `${SESSION_COOKIE}=${await createSessionValue("bob", null, SESSION_SECRET)}`;

    const res = await worker.fetch(
      new Request(`https://worker.local/dashboard/acme/api/members/invites/${invite.id}/accept`, {
        method: "POST",
        headers: {
          Cookie: bobCookie,
          Accept: "application/json",
        },
      }),
      withSpaAssets(envFor(db)),
    );
    expect(res.status).toBe(200);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.arg).toBe("first-primary");
    expect(sessions[0]!.queries.length).toBeGreaterThan(0);
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith(`${D1_BOOKMARK_COOKIE}=`));
    expect(setCookie).toBe(
      "X-D1-Bookmark=bm-invite-1; HttpOnly; SameSite=Lax; Path=/; Max-Age=60; Secure",
    );
  });
});
