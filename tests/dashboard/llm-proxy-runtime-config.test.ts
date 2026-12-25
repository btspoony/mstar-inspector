import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import {
  LLM_PROXY_ENABLED_KEY,
  RuntimeConfigError,
  getLlmProxyEnabled,
  parseLlmProxyEnabled,
  setLlmProxyEnabled,
} from "../../src/dashboard/runtime-config-store";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "llm-proxy", "runtime", "session", "32-bytes!"].join("-");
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
function rowShape(row: { value?: unknown } | null): Parameters<typeof getLlmProxyEnabled>[0] {
  const statement: { bind: () => unknown; first: () => Promise<{ value?: unknown } | null> } = {
    bind: () => statement,
    first: async () => row,
  };
  return { prepare: () => statement } as unknown as Parameters<typeof getLlmProxyEnabled>[0];
}

const throwingRead = {
  prepare: () => ({
    bind: () => ({ first: () => Promise.reject(new Error("D1_ERROR: settings read failed")) }),
  }),
} as unknown as Parameters<typeof getLlmProxyEnabled>[0];

describe("llm proxy runtime settings store", () => {
  test("an absent row reads false; a failed read degrades to false", async () => {
    expect(parseLlmProxyEnabled(new Map())).toEqual({ value: false, degraded: false });
    expect(parseLlmProxyEnabled(null)).toEqual({
      value: false,
      degraded: true,
      reason: "read-failed",
    });
    expect(await getLlmProxyEnabled(rowShape(null))).toEqual({ value: false, degraded: false });
    expect(await getLlmProxyEnabled(throwingRead)).toEqual({
      value: false,
      degraded: true,
      reason: "read-failed",
    });
  });

  test('stored rows "1" and "0" read true and false; other rows degrade to false', () => {
    expect(parseLlmProxyEnabled(new Map([[LLM_PROXY_ENABLED_KEY, "1"]]))).toEqual({
      value: true,
      degraded: false,
    });
    expect(parseLlmProxyEnabled(new Map([[LLM_PROXY_ENABLED_KEY, "0"]]))).toEqual({
      value: false,
      degraded: false,
    });
    expect(parseLlmProxyEnabled(new Map([[LLM_PROXY_ENABLED_KEY, "yes"]]))).toEqual({
      value: false,
      degraded: true,
      reason: "untrusted",
    });
    expect(parseLlmProxyEnabled(new Map([[LLM_PROXY_ENABLED_KEY, undefined]]))).toEqual({
      value: false,
      degraded: true,
      reason: "malformed",
    });
  });

  test("a non-boolean write refuses with the documented message and appends nothing", async () => {
    const db = routeDb();
    for (const value of ["true", 1, null, undefined]) {
      let caught: unknown;
      try {
        await setLlmProxyEnabled(db, value as unknown as boolean, OPERATOR);
      } catch (error) {
        caught = error;
      }
      expect(caught, String(value)).toBeInstanceOf(RuntimeConfigError);
      expect((caught as RuntimeConfigError).reason).toBe("invalid_value");
      expect((caught as Error).message).toBe("llm_proxy_enabled must be a boolean");
    }
    expect(stored(db, LLM_PROXY_ENABLED_KEY)).toBeNull();
    expect(audits(db)).toEqual([]);
  });
});

describe("GET/PATCH /_internal_admin/api/runtime llm proxy settings", () => {
  test("an absent row reads false", async () => {
    const db = routeDb();
    const res = await runtimeApi(db, { method: "GET" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.llmProxyEnabled).toEqual({ value: false, degraded: false });
  });

  test("the switch stores 1/0 and audits boolean before/after in order", async () => {
    const db = routeDb();
    const on = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ llmProxyEnabled: true }),
    });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ llmProxyEnabled: true });
    expect(stored(db, LLM_PROXY_ENABLED_KEY)).toBe("1");

    const off = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ llmProxyEnabled: false }),
    });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ llmProxyEnabled: false });
    expect(stored(db, LLM_PROXY_ENABLED_KEY)).toBe("0");

    const read = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<string, unknown>;
    expect(read.llmProxyEnabled).toEqual({ value: false, degraded: false });
    expect(audits(db)).toEqual([
      {
        action: "runtime.llm_proxy_enabled.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: LLM_PROXY_ENABLED_KEY,
        detail: { before: null, after: true },
      },
      {
        action: "runtime.llm_proxy_enabled.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: LLM_PROXY_ENABLED_KEY,
        detail: { before: true, after: false },
      },
    ]);
  });

  test("a non-boolean switch value is a 400 that writes nothing", async () => {
    const db = routeDb();
    for (const body of [
      JSON.stringify({ llmProxyEnabled: "true" }),
      JSON.stringify({ llmProxyEnabled: 1 }),
      JSON.stringify({ llmProxyEnabled: null }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(stored(db, LLM_PROXY_ENABLED_KEY)).toBeNull();
    expect(audits(db)).toEqual([]);
  });

  test("a body carrying both keys is refused so neither is written", async () => {
    const db = routeDb();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ llmProxyEnabled: true, freeSharedBotAllowed: false }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("llmProxyEnabled");
    expect(stored(db, LLM_PROXY_ENABLED_KEY)).toBeNull();
    expect(stored(db, "platform.free_shared_bot_allowed")).toBeNull();
    expect(audits(db)).toEqual([]);
  });

  test("an untrusted stored row reads false degraded while 0 and 1 stay trusted", async () => {
    const degraded = routeDb();
    seed(degraded, LLM_PROXY_ENABLED_KEY, "yes");
    const degradedBody = (await (await runtimeApi(degraded, { method: "GET" })).json()) as Record<
      string,
      unknown
    >;
    expect(degradedBody.llmProxyEnabled).toEqual({ value: false, degraded: true });

    const trusted = routeDb();
    seed(trusted, LLM_PROXY_ENABLED_KEY, "1");
    const trustedBody = (await (await runtimeApi(trusted, { method: "GET" })).json()) as Record<
      string,
      unknown
    >;
    expect(trustedBody.llmProxyEnabled).toEqual({ value: true, degraded: false });
  });

  test("a failed settings read reports the default degraded", async () => {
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
    expect(body.llmProxyEnabled).toEqual({ value: false, degraded: true });
  });
});
