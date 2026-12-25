import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import {
  DEFAULT_LLM_PROXY_POLICY,
  LLM_PROXY_POLICY_FIELDS,
} from "../../packages/shared/src/llm-proxy-policy";
import {
  LLM_PROXY_ENABLED_KEY,
  LLM_PROXY_POLICY_KEY,
  RuntimeConfigError,
  getLlmProxyPolicy,
  parseLlmProxyPolicySetting,
  setLlmProxyPolicy,
} from "../../src/dashboard/runtime-config-store";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "llm-proxy", "policy", "session", "32-bytes!"].join("-");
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
function rowShape(row: { value?: unknown } | null): Parameters<typeof getLlmProxyPolicy>[0] {
  const statement: { bind: () => unknown; first: () => Promise<{ value?: unknown } | null> } = {
    bind: () => statement,
    first: async () => row,
  };
  return { prepare: () => statement } as unknown as Parameters<typeof getLlmProxyPolicy>[0];
}

const throwingRead = {
  prepare: () => ({
    bind: () => ({ first: () => Promise.reject(new Error("D1_ERROR: settings read failed")) }),
  }),
} as unknown as Parameters<typeof getLlmProxyPolicy>[0];

const withPolicy = (overrides: Partial<typeof DEFAULT_LLM_PROXY_POLICY>) => ({
  ...DEFAULT_LLM_PROXY_POLICY,
  ...overrides,
});

describe("llm proxy policy runtime settings store", () => {
  test("an absent row reads the documented defaults; a failed read degrades to the defaults", async () => {
    expect(parseLlmProxyPolicySetting(new Map())).toEqual({
      value: DEFAULT_LLM_PROXY_POLICY,
      degraded: false,
    });
    expect(parseLlmProxyPolicySetting(null)).toEqual({
      value: DEFAULT_LLM_PROXY_POLICY,
      degraded: true,
      reason: "read-failed",
    });
    expect(await getLlmProxyPolicy(rowShape(null))).toEqual({
      value: DEFAULT_LLM_PROXY_POLICY,
      degraded: false,
    });
    expect(await getLlmProxyPolicy(throwingRead)).toEqual({
      value: DEFAULT_LLM_PROXY_POLICY,
      degraded: true,
      reason: "read-failed",
    });
  });

  test("a stored JSON policy reads trusted; malformed or rejected rows degrade to the defaults", async () => {
    const next = withPolicy({ maxKeyAttempts: 5, cooldownRateLimitMinMs: 2_000 });
    expect(
      parseLlmProxyPolicySetting(new Map([[LLM_PROXY_POLICY_KEY, JSON.stringify(next)]])),
    ).toEqual({ value: next, degraded: false });
    expect(await getLlmProxyPolicy(rowShape({ value: JSON.stringify(next) }))).toEqual({
      value: next,
      degraded: false,
    });

    const { maxKeyAttempts: _omitted, ...missing } = DEFAULT_LLM_PROXY_POLICY;
    const untrusted = [
      "{not json",
      JSON.stringify(withPolicy({ maxKeyAttempts: 0 })),
      JSON.stringify(missing),
      JSON.stringify({ ...DEFAULT_LLM_PROXY_POLICY, extra: 1 }),
      JSON.stringify(withPolicy({ cooldownRateLimitMinMs: 2_000, cooldownRateLimitMaxMs: 1_000 })),
      "true",
    ];
    for (const raw of untrusted) {
      expect(parseLlmProxyPolicySetting(new Map([[LLM_PROXY_POLICY_KEY, raw]])), raw).toEqual({
        value: DEFAULT_LLM_PROXY_POLICY,
        degraded: true,
        reason: "untrusted",
      });
    }
    expect(parseLlmProxyPolicySetting(new Map([[LLM_PROXY_POLICY_KEY, 42]]))).toEqual({
      value: DEFAULT_LLM_PROXY_POLICY,
      degraded: true,
      reason: "untrusted",
    });
    expect(parseLlmProxyPolicySetting(new Map([[LLM_PROXY_POLICY_KEY, undefined]]))).toEqual({
      value: DEFAULT_LLM_PROXY_POLICY,
      degraded: true,
      reason: "malformed",
    });
  });

  test("an invalid write refuses with the documented message and appends nothing", async () => {
    const db = routeDb();
    const { maxKeyAttempts: _omitted, ...missing } = DEFAULT_LLM_PROXY_POLICY;
    const cases: Array<[unknown, string]> = [
      [null, "llm_proxy_policy: invalid_object"],
      [[], "llm_proxy_policy: invalid_object"],
      ["policy", "llm_proxy_policy: invalid_object"],
      [withPolicy({ maxKeyAttempts: 11 }), "llm_proxy_policy: invalid_field"],
      [missing, "llm_proxy_policy: missing_field"],
      [{ ...DEFAULT_LLM_PROXY_POLICY, extra: 1 }, "llm_proxy_policy: unknown_field"],
      [
        withPolicy({ cooldownRateLimitMinMs: 2_000, cooldownRateLimitMaxMs: 1_000 }),
        "llm_proxy_policy: invalid_range",
      ],
    ];
    for (const [value, message] of cases) {
      let caught: unknown;
      try {
        await setLlmProxyPolicy(db, value, OPERATOR);
      } catch (error) {
        caught = error;
      }
      expect(caught, message).toBeInstanceOf(RuntimeConfigError);
      expect((caught as RuntimeConfigError).reason).toBe("invalid_value");
      expect((caught as Error).message).toBe(message);
    }
    expect(stored(db, LLM_PROXY_POLICY_KEY)).toBeNull();
    expect(audits(db)).toEqual([]);
  });

  test("an accepted write stores the JSON policy and audits object before/after in order", async () => {
    const db = routeDb();
    const first = await setLlmProxyPolicy(db, DEFAULT_LLM_PROXY_POLICY, OPERATOR);
    expect(first).toEqual(DEFAULT_LLM_PROXY_POLICY);
    expect(stored(db, LLM_PROXY_POLICY_KEY)).toBe(JSON.stringify(DEFAULT_LLM_PROXY_POLICY));

    const next = withPolicy({ maxKeyAttempts: 4, cooldownServerErrorMaxMs: 600_000 });
    const second = await setLlmProxyPolicy(db, next, OPERATOR);
    expect(second).toEqual(next);
    expect(stored(db, LLM_PROXY_POLICY_KEY)).toBe(JSON.stringify(next));

    expect(audits(db)).toEqual([
      {
        action: "runtime.llm_proxy_policy.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: LLM_PROXY_POLICY_KEY,
        detail: { before: null, after: DEFAULT_LLM_PROXY_POLICY },
      },
      {
        action: "runtime.llm_proxy_policy.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: LLM_PROXY_POLICY_KEY,
        detail: { before: DEFAULT_LLM_PROXY_POLICY, after: next },
      },
    ]);
  });
});

describe("GET/PATCH /_internal_admin/api/runtime llm proxy policy", () => {
  test("an absent row reads the default policy with all 17 bounds", async () => {
    const db = routeDb();
    const res = await runtimeApi(db, { method: "GET" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.llmProxyPolicy).toEqual({
      value: DEFAULT_LLM_PROXY_POLICY,
      bounds: LLM_PROXY_POLICY_FIELDS,
      degraded: false,
    });
    expect(body.llmProxyEnabled).toEqual({ value: false, degraded: false });
  });

  test("a PATCH stores the policy, echoes it and audits before/after in order", async () => {
    const db = routeDb();
    const next = withPolicy({ maxKeyAttempts: 5, fallbackReservePct: 40 });
    const on = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ llmProxyPolicy: next }),
    });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ llmProxyPolicy: next });
    expect(stored(db, LLM_PROXY_POLICY_KEY)).toBe(JSON.stringify(next));

    const second = withPolicy({ maxKeyAttempts: 2 });
    const again = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ llmProxyPolicy: second }),
    });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ llmProxyPolicy: second });

    const read = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<string, unknown>;
    expect(read.llmProxyPolicy).toEqual({
      value: second,
      bounds: LLM_PROXY_POLICY_FIELDS,
      degraded: false,
    });
    expect(audits(db)).toEqual([
      {
        action: "runtime.llm_proxy_policy.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: LLM_PROXY_POLICY_KEY,
        detail: { before: null, after: next },
      },
      {
        action: "runtime.llm_proxy_policy.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: LLM_PROXY_POLICY_KEY,
        detail: { before: next, after: second },
      },
    ]);
  });

  test("a rejected policy value is a 400 that writes nothing", async () => {
    const db = routeDb();
    for (const body of [
      JSON.stringify({ llmProxyPolicy: withPolicy({ maxKeyAttempts: 0 }) }),
      JSON.stringify({ llmProxyPolicy: { ...DEFAULT_LLM_PROXY_POLICY, extra: 1 } }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      const answer = (await res.json()) as { error: string };
      expect(answer.error.startsWith("llm_proxy_policy: ")).toBe(true);
    }
    for (const body of [
      JSON.stringify({ llmProxyPolicy: "policy" }),
      JSON.stringify({ llmProxyPolicy: null }),
      JSON.stringify({ llmProxyPolicy: [] }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      expect(await res.json()).toEqual({ error: "body must be { llmProxyPolicy: <object> }" });
    }
    expect(stored(db, LLM_PROXY_POLICY_KEY)).toBeNull();
    expect(audits(db)).toEqual([]);
  });

  test("a body carrying both keys is refused so neither is written", async () => {
    const db = routeDb();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ llmProxyPolicy: DEFAULT_LLM_PROXY_POLICY, llmProxyEnabled: true }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("llmProxyPolicy");
    expect(stored(db, LLM_PROXY_POLICY_KEY)).toBeNull();
    expect(stored(db, LLM_PROXY_ENABLED_KEY)).toBeNull();
    expect(audits(db)).toEqual([]);
  });

  test("an untrusted stored row reads the default degraded; a failed read reports it too", async () => {
    const degraded = routeDb();
    seed(degraded, LLM_PROXY_POLICY_KEY, '{"maxKeyAttempts":0}');
    const degradedBody = (await (await runtimeApi(degraded, { method: "GET" })).json()) as Record<
      string,
      unknown
    >;
    expect(degradedBody.llmProxyPolicy).toEqual({
      value: DEFAULT_LLM_PROXY_POLICY,
      bounds: LLM_PROXY_POLICY_FIELDS,
      degraded: true,
    });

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
    expect(body.llmProxyPolicy).toEqual({
      value: DEFAULT_LLM_PROXY_POLICY,
      bounds: LLM_PROXY_POLICY_FIELDS,
      degraded: true,
    });
  });
});
