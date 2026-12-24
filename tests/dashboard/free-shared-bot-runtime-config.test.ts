import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import {
  FREE_SHARED_BOT_ALLOWED_KEY,
  FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY,
  RuntimeConfigError,
  getFreeSharedBotAllowed,
  getFreeSharedBotMinGithubAgeDays,
  parseFreeSharedBotAllowed,
  parseFreeSharedBotMinGithubAgeDays,
  setFreeSharedBotAllowed,
  setFreeSharedBotMinGithubAgeDays,
} from "../../src/dashboard/runtime-config-store";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "free-shared-bot", "runtime", "session", "32-bytes!"].join("-");
const OPERATOR = "Support-Bot";
const OPERATOR_KEY = OPERATOR.toLowerCase();

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {}, metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }) },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    PLATFORM_OPERATORS: OPERATOR_KEY,
    DB: db,
    ...overrides,
  } as unknown as Env;
}

async function runtimeApi(
  db: TestD1,
  init: { method: "GET" | "PATCH"; body?: string; login?: string | null },
): Promise<Response> {
  const login = init.login === undefined ? OPERATOR : init.login;
  const headers: Record<string, string> = {};
  if (login !== null) {
    headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  }
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(
    new Request("https://worker.local/_internal_admin/api/runtime", {
      method: init.method,
      headers,
      body: init.body,
    }),
    envFor(db),
  );
}

/** A migrated database whose operator session resolves to a real user row. */
function routeDb(): TestD1 {
  const db = createMigratedTestD1();
  db.raw
    .prepare(
      "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    )
    .run(crypto.randomUUID(), OPERATOR, new Date().toISOString());
  return db;
}

function stored(db: TestD1, key: string): string | null {
  const row = db.raw
    .prepare("SELECT value FROM review_runtime_settings WHERE key = ?")
    .get(key) as { value: string } | null;
  return row?.value ?? null;
}

function seed(db: TestD1, key: string, value: string): void {
  db.raw
    .prepare(
      "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'fixture')",
    )
    .run(key, value, new Date().toISOString());
}

type Audit = {
  action: string;
  actor_login: string;
  target_type: string;
  target_id: string;
  detail: unknown;
};

function audits(db: TestD1): Audit[] {
  const rows = db.raw
    .prepare(
      `SELECT action, actor_login, target_type, target_id, detail_json
         FROM platform_audit_events ORDER BY rowid`,
    )
    .all() as Array<{
    action: string;
    actor_login: string;
    target_type: string;
    target_id: string;
    detail_json: string;
  }>;
  return rows.map(({ detail_json, ...row }) => ({ ...row, detail: JSON.parse(detail_json) }));
}

/** The store's single-row read answer for one row shape. */
function rowShape(row: { value?: unknown } | null): Parameters<typeof getFreeSharedBotAllowed>[0] {
  const statement: { bind: () => unknown; first: () => Promise<{ value?: unknown } | null> } = {
    bind: () => statement,
    first: async () => row,
  };
  return { prepare: () => statement } as unknown as Parameters<typeof getFreeSharedBotAllowed>[0];
}

const throwingRead = {
  prepare: () => ({
    bind: () => ({ first: () => Promise.reject(new Error("D1_ERROR: settings read failed")) }),
  }),
} as unknown as Parameters<typeof getFreeSharedBotAllowed>[0];

describe("free shared bot runtime settings store", () => {
  test("absent rows read the documented defaults; a failed read degrades to them", async () => {
    expect(parseFreeSharedBotAllowed(new Map())).toEqual({ value: true, degraded: false });
    expect(parseFreeSharedBotMinGithubAgeDays(new Map())).toEqual({ value: 30, degraded: false });
    expect(parseFreeSharedBotAllowed(null)).toEqual({
      value: true,
      degraded: true,
      reason: "read-failed",
    });
    expect(parseFreeSharedBotMinGithubAgeDays(null)).toEqual({
      value: 30,
      degraded: true,
      reason: "read-failed",
    });
    expect(await getFreeSharedBotAllowed(rowShape(null))).toEqual({ value: true, degraded: false });
    expect(await getFreeSharedBotMinGithubAgeDays(rowShape(null))).toEqual({
      value: 30,
      degraded: false,
    });
    expect(await getFreeSharedBotAllowed(throwingRead)).toEqual({
      value: true,
      degraded: true,
      reason: "read-failed",
    });
    expect(await getFreeSharedBotMinGithubAgeDays(throwingRead)).toEqual({
      value: 30,
      degraded: true,
      reason: "read-failed",
    });
  });

  test("present rows that are not the stored encoding degrade to the defaults", () => {
    expect(parseFreeSharedBotAllowed(new Map([[FREE_SHARED_BOT_ALLOWED_KEY, "yes"]]))).toEqual({
      value: true,
      degraded: true,
      reason: "untrusted",
    });
    expect(parseFreeSharedBotAllowed(new Map([[FREE_SHARED_BOT_ALLOWED_KEY, undefined]]))).toEqual({
      value: true,
      degraded: true,
      reason: "malformed",
    });
    expect(
      parseFreeSharedBotMinGithubAgeDays(
        new Map([[FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY, "3651"]]),
      ),
    ).toEqual({ value: 30, degraded: true, reason: "untrusted" });
    expect(
      parseFreeSharedBotMinGithubAgeDays(
        new Map([[FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY, undefined]]),
      ),
    ).toEqual({ value: 30, degraded: true, reason: "malformed" });
  });

  test("invalid writes refuse with the documented message and append nothing", async () => {
    const db = routeDb();
    for (const value of [3651, -1, 1.5, "30", Number.NaN]) {
      let caught: unknown;
      try {
        await setFreeSharedBotMinGithubAgeDays(db, value as number, OPERATOR);
      } catch (error) {
        caught = error;
      }
      expect(caught, String(value)).toBeInstanceOf(RuntimeConfigError);
      expect((caught as RuntimeConfigError).reason).toBe("invalid_value");
      expect((caught as Error).message).toBe(
        "free_shared_bot_min_github_age_days must be an integer in 0..3650",
      );
    }
    let caught: unknown;
    try {
      await setFreeSharedBotAllowed(db, "true" as unknown as boolean, OPERATOR);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RuntimeConfigError);
    expect((caught as RuntimeConfigError).reason).toBe("invalid_value");
    expect(stored(db, FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY)).toBeNull();
    expect(stored(db, FREE_SHARED_BOT_ALLOWED_KEY)).toBeNull();
    expect(audits(db)).toEqual([]);
  });
});

describe("GET/PATCH /_internal_admin/api/runtime free shared bot settings", () => {
  test("absent rows read their defaults", async () => {
    const db = routeDb();
    const res = await runtimeApi(db, { method: "GET" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.freeSharedBotAllowed).toEqual({ value: true, degraded: false });
    expect(body.freeSharedBotMinGithubAgeDays).toEqual({
      value: 30,
      min: 0,
      max: 3650,
      degraded: false,
    });
  });

  test("the switch stores 1/0 and audits boolean before/after in order", async () => {
    const db = routeDb();
    const off = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ freeSharedBotAllowed: false }),
    });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ freeSharedBotAllowed: false });
    expect(stored(db, FREE_SHARED_BOT_ALLOWED_KEY)).toBe("0");

    const on = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ freeSharedBotAllowed: true }),
    });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ freeSharedBotAllowed: true });
    expect(stored(db, FREE_SHARED_BOT_ALLOWED_KEY)).toBe("1");

    const read = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<string, unknown>;
    expect(read.freeSharedBotAllowed).toEqual({ value: true, degraded: false });
    expect(audits(db)).toEqual([
      {
        action: "runtime.free_shared_bot_allowed.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: FREE_SHARED_BOT_ALLOWED_KEY,
        detail: { before: null, after: false },
      },
      {
        action: "runtime.free_shared_bot_allowed.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: FREE_SHARED_BOT_ALLOWED_KEY,
        detail: { before: false, after: true },
      },
    ]);
  });

  test("a non-boolean switch value is a 400 that writes nothing", async () => {
    const db = routeDb();
    for (const body of [
      JSON.stringify({ freeSharedBotAllowed: "true" }),
      JSON.stringify({ freeSharedBotAllowed: 1 }),
      JSON.stringify({ freeSharedBotAllowed: null }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(stored(db, FREE_SHARED_BOT_ALLOWED_KEY)).toBeNull();
    expect(audits(db)).toEqual([]);
  });

  test("the minimum age accepts 0, 30, 3650 and 5 and stores each", async () => {
    const db = routeDb();
    for (const value of [0, 30, 3650, 5]) {
      const res = await runtimeApi(db, {
        method: "PATCH",
        body: JSON.stringify({ freeSharedBotMinGithubAgeDays: value }),
      });
      expect(res.status, String(value)).toBe(200);
      expect(await res.json()).toEqual({ freeSharedBotMinGithubAgeDays: value });
      expect(stored(db, FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY)).toBe(String(value));
      const read = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<
        string,
        unknown
      >;
      expect(read.freeSharedBotMinGithubAgeDays).toEqual({
        value,
        min: 0,
        max: 3650,
        degraded: false,
      });
    }
    expect(audits(db)).toEqual([
      { before: null, after: 0 },
      { before: 0, after: 30 },
      { before: 30, after: 3650 },
      { before: 3650, after: 5 },
    ].map((detail) => ({
      action: "runtime.free_shared_bot_min_github_age_days.set",
      actor_login: OPERATOR,
      target_type: "runtime",
      target_id: FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY,
      detail,
    })));
  });

  test("3651, -1, 1.5 and the string 30 are 400s that write nothing", async () => {
    const db = routeDb();
    for (const value of [3651, -1, 1.5, "30"]) {
      const res = await runtimeApi(db, {
        method: "PATCH",
        body: JSON.stringify({ freeSharedBotMinGithubAgeDays: value }),
      });
      expect(res.status, String(value)).toBe(400);
      const body = (await res.json()) as { error: string };
      if (typeof value === "number" && Number.isInteger(value)) {
        expect(body.error).toBe(
          "free_shared_bot_min_github_age_days must be an integer in 0..3650",
        );
      } else {
        expect(body.error.length).toBeGreaterThan(0);
      }
    }
    expect(stored(db, FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY)).toBeNull();
    expect(audits(db)).toEqual([]);
  });

  test("a body carrying both keys is refused so neither is written", async () => {
    const db = routeDb();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ freeSharedBotAllowed: false, freeSharedBotMinGithubAgeDays: 7 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty("error");
    expect(stored(db, FREE_SHARED_BOT_ALLOWED_KEY)).toBeNull();
    expect(stored(db, FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY)).toBeNull();
    expect(audits(db)).toEqual([]);
  });

  test("untrusted stored rows read their defaults degraded while 0 and 1 stay trusted", async () => {
    const degraded = routeDb();
    seed(degraded, FREE_SHARED_BOT_ALLOWED_KEY, "yes");
    seed(degraded, FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY, "3651");
    const degradedBody = (await (await runtimeApi(degraded, { method: "GET" })).json()) as Record<
      string,
      unknown
    >;
    expect(degradedBody.freeSharedBotAllowed).toEqual({ value: true, degraded: true });
    expect(degradedBody.freeSharedBotMinGithubAgeDays).toEqual({
      value: 30,
      min: 0,
      max: 3650,
      degraded: true,
    });

    const trusted = routeDb();
    seed(trusted, FREE_SHARED_BOT_ALLOWED_KEY, "0");
    seed(trusted, FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY, "0");
    const trustedBody = (await (await runtimeApi(trusted, { method: "GET" })).json()) as Record<
      string,
      unknown
    >;
    expect(trustedBody.freeSharedBotAllowed).toEqual({ value: false, degraded: false });
    expect(trustedBody.freeSharedBotMinGithubAgeDays).toEqual({
      value: 0,
      min: 0,
      max: 3650,
      degraded: false,
    });
  });

  test("a failed settings read reports both defaults degraded", async () => {
    const db = routeDb();
    const brokenSnapshot = {
      ...db,
      prepare(query: string) {
        if (query.includes("review_runtime_settings")) {
          throw new Error("D1_ERROR: settings read failed");
        }
        return db.prepare(query);
      },
    } as unknown as TestD1;
    const body = (await (await runtimeApi(brokenSnapshot, { method: "GET" })).json()) as Record<
      string,
      unknown
    >;
    expect(body.freeSharedBotAllowed).toEqual({ value: true, degraded: true });
    expect(body.freeSharedBotMinGithubAgeDays).toEqual({
      value: 30,
      min: 0,
      max: 3650,
      degraded: true,
    });
  });
});
