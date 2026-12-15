import "../helpers/cloudflare-workers-mock";

import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createSeededTestD1 } from "../helpers/consumer-fixtures";
import {
  PREEMPTION_GRACE_DEFAULT_MS,
  PREEMPTION_GRACE_KEY,
  PREEMPTION_GRACE_MAX_MS,
  PREEMPTION_GRACE_MIN_MS,
  getPreemptionGraceMs,
} from "../../src/dashboard/runtime-config-store";
import type { TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "preemption", "grace", "session", "32b"].join("-");
const OPERATOR = "Grace-Operator";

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

async function fixture(): Promise<TestD1> {
  const db = await createSeededTestD1();
  db.raw
    .prepare("INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)")
    .run(crypto.randomUUID(), OPERATOR, new Date().toISOString());
  return db;
}

async function adminFetch(db: TestD1, path: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {
    Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}`,
  };
  if (init?.body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(
    new Request(`https://worker.local/_internal_admin/api${path}`, { ...init, headers }),
    envFor(db),
  );
}

function patch(db: TestD1, graceMs: unknown): Promise<Response> {
  return adminFetch(db, "/runtime", {
    method: "PATCH",
    body: JSON.stringify({ preemptionGrace: { graceMs } }),
  });
}

async function errorOf(response: Response): Promise<string> {
  const body: unknown = await response.json();
  if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") {
    return body.error;
  }
  return "";
}

function auditRows(db: TestD1): Array<{ detail_json: string; action: string; target_id: string }> {
  return db.raw
    .query(
      "SELECT detail_json, action, target_id FROM platform_audit_events WHERE action = 'runtime.preemption_grace.set'",
    )
    .all() as Array<{ detail_json: string; action: string; target_id: string }>;
}

describe("the preemption grace window's operator surface", () => {
  test("an absent row reports the documented default, and the window reads it", async () => {
    const db = await fixture();
    const body = (await (await adminFetch(db, "/runtime")).json()) as { preemptionGrace: unknown };
    expect(body.preemptionGrace).toEqual({
      graceMs: PREEMPTION_GRACE_DEFAULT_MS,
      min: PREEMPTION_GRACE_MIN_MS,
      max: PREEMPTION_GRACE_MAX_MS,
      degraded: false,
    });
    expect(await getPreemptionGraceMs(db as never)).toEqual({
      graceMs: PREEMPTION_GRACE_DEFAULT_MS,
      degraded: false,
    });
  });

  test("a save is audited with before/after and is what the reader sees next", async () => {
    const db = await fixture();
    const saved = 2_500;
    expect((await patch(db, saved)).status).toBe(200);
    expect(
      db.raw.query("SELECT value FROM review_runtime_settings WHERE key = ?").get(PREEMPTION_GRACE_KEY),
    ).toEqual({ value: "2500" });
    expect(await getPreemptionGraceMs(db as never)).toEqual({ graceMs: saved, degraded: false });
    const rows = auditRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.target_id).toBe("review.preemption.grace");
    expect(JSON.parse(rows[0]!.detail_json)).toEqual({ before: { graceMs: null }, after: { graceMs: saved } });
    expect((await patch(db, PREEMPTION_GRACE_MAX_MS)).status).toBe(200);
    expect(await getPreemptionGraceMs(db as never)).toEqual({
      graceMs: PREEMPTION_GRACE_MAX_MS,
      degraded: false,
    });
  });

  test("an out-of-range value is refused and writes nothing", async () => {
    const db = await fixture();
    for (const invalid of [PREEMPTION_GRACE_MIN_MS - 1, PREEMPTION_GRACE_MAX_MS + 1, 1.5]) {
      const response = await patch(db, invalid);
      expect(response.status, JSON.stringify(invalid)).toBe(400);
      expect(await errorOf(response)).toContain(`${PREEMPTION_GRACE_MIN_MS}..${PREEMPTION_GRACE_MAX_MS}`);
    }
    for (const invalid of ["2500", null]) {
      expect((await patch(db, invalid)).status, JSON.stringify(invalid)).toBe(400);
    }
    expect(auditRows(db)).toEqual([]);
    expect(
      db.raw.query("SELECT value FROM review_runtime_settings WHERE key = ?").get(PREEMPTION_GRACE_KEY),
    ).toBeNull();
  });

  test("two keys in one body are refused and write nothing", async () => {
    const db = await fixture();
    const response = await adminFetch(db, "/runtime", {
      method: "PATCH",
      body: JSON.stringify({ preemptionGrace: { graceMs: 2_500 }, concurrency: 8 }),
    });
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toContain("preemptionGrace");
    expect(auditRows(db)).toEqual([]);
    expect(
      db.raw.query("SELECT value FROM review_runtime_settings WHERE key = ?").get(PREEMPTION_GRACE_KEY),
    ).toBeNull();
  });

  test("an untrusted stored value answers the default, marked degraded", async () => {
    const db = await fixture();
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, 'not-a-number', ?)")
      .run(PREEMPTION_GRACE_KEY, new Date().toISOString());
    expect(await getPreemptionGraceMs(db as never)).toEqual({
      graceMs: PREEMPTION_GRACE_DEFAULT_MS,
      degraded: true,
      reason: "untrusted",
    });
  });
});
