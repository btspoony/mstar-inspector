import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import {
  PUBLIC_ORIGIN_KEY,
  PUBLIC_ORIGIN_SAAS_DEFAULT,
  RuntimeConfigError,
  isValidPublicOrigin,
  parsePublicOrigin,
  readPublicOrigin,
  setPublicOrigin,
} from "../../src/dashboard/runtime-config-store";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "public", "origin", "session", "32-bytes!"].join("-");
const OPERATOR = "Support-Bot";
const NOW = "2026-12-27T00:00:00.000Z";

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {}, metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }) },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    PLATFORM_OPERATORS: OPERATOR.toLowerCase(),
    DB: db,
    ...overrides,
  } as unknown as Env;
}

function operatorDb(): TestD1 {
  const db = createMigratedTestD1();
  db.raw
    .prepare(
      "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    )
    .run(crypto.randomUUID(), OPERATOR, NOW);
  return db;
}

async function runtimeApi(
  db: TestD1,
  init: { method: "GET" | "PATCH"; body?: string; login?: string | null; mode?: "saas" | "self-hosted" },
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
    envFor(db, init.mode === undefined ? {} : { DEPLOYMENT_MODE: init.mode }),
  );
}

async function jsonField(res: Response, field: string): Promise<unknown> {
  const body: unknown = await res.json();
  if (typeof body !== "object" || body === null || Array.isArray(body) || !(field in body)) {
    throw new Error(`response has no ${field}`);
  }
  const record = body as Record<string, unknown>;
  return record[field];
}

function stored(db: TestD1): string | null {
  const row = db.raw
    .prepare("SELECT value FROM review_runtime_settings WHERE key = ?")
    .get(PUBLIC_ORIGIN_KEY) as { value: string } | null;
  return row?.value ?? null;
}

describe("dashboard.public_origin runtime setting", () => {
  test("absent row defaults to the saas origin and null in self-hosted", () => {
    expect(parsePublicOrigin(undefined, "saas")).toBe(PUBLIC_ORIGIN_SAAS_DEFAULT);
    expect(parsePublicOrigin(undefined, "self-hosted")).toBeNull();
    expect(parsePublicOrigin("", "saas")).toBeNull();
    expect(parsePublicOrigin("", "self-hosted")).toBeNull();
    expect(parsePublicOrigin("https://reviews.example.com", "saas")).toBe(
      "https://reviews.example.com",
    );
  });

  test("only canonical https origins without path, query, fragment or trailing slash pass", () => {
    for (const value of [
      "https://inspector.mstar.page",
      "https://reviews.example.com",
      "https://sub.example.com:8443",
    ]) {
      expect(isValidPublicOrigin(value), value).toBe(true);
    }
    for (const value of [
      "http://inspector.mstar.page",
      "https://inspector.mstar.page/",
      "https://inspector.mstar.page/dashboard",
      "https://inspector.mstar.page?x=1",
      "https://inspector.mstar.page#frag",
      "https://user:pass@inspector.mstar.page",
      "https://",
      "inspector.mstar.page",
      "",
      42,
      null,
    ]) {
      expect(isValidPublicOrigin(value), String(value)).toBe(false);
      expect(parsePublicOrigin(value, "saas"), String(value)).toBeNull();
    }
    expect(isValidPublicOrigin(undefined)).toBe(false);
  });

  test("set/read round-trips a valid origin and explicit null disables it", async () => {
    const db = createMigratedTestD1();
    expect(await readPublicOrigin(db, "saas")).toBe(PUBLIC_ORIGIN_SAAS_DEFAULT);
    expect(await readPublicOrigin(db, "self-hosted")).toBeNull();

    expect(await setPublicOrigin(db, "https://reviews.example.com", OPERATOR, NOW)).toBe(
      "https://reviews.example.com",
    );
    expect(stored(db)).toBe("https://reviews.example.com");
    expect(await readPublicOrigin(db, "saas")).toBe("https://reviews.example.com");
    expect(await readPublicOrigin(db, "self-hosted")).toBe("https://reviews.example.com");

    const audits = db.raw
      .query(
        "SELECT action, actor_login, target_id, detail_json FROM platform_audit_events WHERE action = 'runtime.public_origin.set' ORDER BY rowid",
      )
      .all() as Array<{ action: string; actor_login: string; target_id: string; detail_json: string }>;
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actor_login).toBe(OPERATOR);
    expect(audits[0]!.target_id).toBe(PUBLIC_ORIGIN_KEY);
    expect(JSON.parse(audits[0]!.detail_json)).toEqual({
      before: null,
      after: "https://reviews.example.com",
    });

    expect(await setPublicOrigin(db, null, OPERATOR, NOW)).toBeNull();
    expect(stored(db)).toBe("");
    expect(await readPublicOrigin(db, "saas")).toBeNull();
    expect(await readPublicOrigin(db, "self-hosted")).toBeNull();
    const afterNull = db.raw
      .query(
        "SELECT detail_json FROM platform_audit_events WHERE action = 'runtime.public_origin.set' ORDER BY rowid DESC LIMIT 1",
      )
      .get() as { detail_json: string };
    expect(JSON.parse(afterNull.detail_json)).toEqual({
      before: "https://reviews.example.com",
      after: null,
    });
  });

  test("set rejects invalid origins with invalid_value and writes nothing", async () => {
    const db = createMigratedTestD1();
    for (const value of [
      "http://inspector.mstar.page",
      "https://inspector.mstar.page/",
      "https://inspector.mstar.page/path",
      "https://inspector.mstar.page?x=1",
      "https://inspector.mstar.page#frag",
      "",
    ]) {
      await expect(setPublicOrigin(db, value, OPERATOR, NOW)).rejects.toBeInstanceOf(
        RuntimeConfigError,
      );
    }
    expect(stored(db)).toBeNull();
    const auditCount = db.raw
      .query("SELECT COUNT(*) AS n FROM platform_audit_events")
      .get() as { n: number };
    expect(auditCount.n).toBe(0);
  });

  test("an invalid stored value reads null (fail-safe)", async () => {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, 'http://bad.example', ?, 'fixture')",
      )
      .run(PUBLIC_ORIGIN_KEY, NOW);
    expect(await readPublicOrigin(db, "saas")).toBeNull();
    expect(await readPublicOrigin(db, "self-hosted")).toBeNull();
  });
});

describe("PATCH /_internal_admin/api/runtime publicOrigin", () => {
  test("GET reports the saas default and PATCH round-trips valid origins and null", async () => {
    const db = operatorDb();
    const initial = await runtimeApi(db, { method: "GET" });
    expect(initial.status).toBe(200);
    expect(await jsonField(initial, "publicOrigin")).toEqual({
      value: PUBLIC_ORIGIN_SAAS_DEFAULT,
      default: PUBLIC_ORIGIN_SAAS_DEFAULT,
    });

    const saved = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ publicOrigin: "https://reviews.example.com" }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      publicOrigin: {
        value: "https://reviews.example.com",
        default: PUBLIC_ORIGIN_SAAS_DEFAULT,
      },
    });

    const readBack = await runtimeApi(db, { method: "GET" });
    expect(await jsonField(readBack, "publicOrigin")).toEqual({
      value: "https://reviews.example.com",
      default: PUBLIC_ORIGIN_SAAS_DEFAULT,
    });

    const cleared = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ publicOrigin: null }),
    });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({
      publicOrigin: { value: null, default: PUBLIC_ORIGIN_SAAS_DEFAULT },
    });
    expect(stored(db)).toBe("");
    expect(await jsonField(await runtimeApi(db, { method: "GET" }), "publicOrigin")).toEqual({
      value: null,
      default: PUBLIC_ORIGIN_SAAS_DEFAULT,
    });
  });

  test("invalid values and mixed bodies answer 400 without writing", async () => {
    const db = operatorDb();
    for (const body of [
      JSON.stringify({ publicOrigin: "http://reviews.example.com" }),
      JSON.stringify({ publicOrigin: "https://reviews.example.com/" }),
      JSON.stringify({ publicOrigin: "https://reviews.example.com/path" }),
      JSON.stringify({ publicOrigin: "https://reviews.example.com?q=1" }),
      JSON.stringify({ publicOrigin: "https://reviews.example.com#frag" }),
      JSON.stringify({ publicOrigin: 42 }),
      JSON.stringify({ publicOrigin: ["https://reviews.example.com"] }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
    }
    expect(stored(db)).toBeNull();

    const combined = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({
        publicOrigin: "https://reviews.example.com",
        concurrency: 10,
      }),
    });
    expect(combined.status).toBe(400);
    expect(stored(db)).toBeNull();
  });

  test("a non-operator cannot read or patch the setting", async () => {
    const db = operatorDb();
    const read = await runtimeApi(db, { method: "GET", login: null });
    expect(read.status).toBe(404);
    const patch = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ publicOrigin: "https://reviews.example.com" }),
      login: "someone-else",
    });
    expect(patch.status).toBe(404);
    expect(stored(db)).toBeNull();
  });
});
