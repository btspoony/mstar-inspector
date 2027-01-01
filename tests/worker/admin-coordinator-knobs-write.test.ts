import "../helpers/cloudflare-workers-mock";

import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createSeededTestD1 } from "../helpers/consumer-fixtures";
import {
  CHECK_PROGRESS_DEFAULT_MS,
  CHECK_PROGRESS_KEY,
  CHECK_PROGRESS_MAX_MS,
  CHECK_PROGRESS_MIN_MS,
  DRAIN_CUSHION_DEFAULT,
  DRAIN_CUSHION_KEY,
  DRAIN_CUSHION_MAX,
  DRAIN_CUSHION_MIN,
  LIVENESS_HEARTBEAT_TIMEOUT_DEFAULT_MS,
  LIVENESS_HEARTBEAT_TIMEOUT_KEY,
  LIVENESS_HEARTBEAT_TIMEOUT_MAX_MS,
  LIVENESS_HEARTBEAT_TIMEOUT_MIN_MS,
  LOST_REPLY_SETTLE_DEFAULT_MS,
  LOST_REPLY_SETTLE_KEY,
  LOST_REPLY_SETTLE_MAX_MS,
  LOST_REPLY_SETTLE_MIN_MS,
  PREEMPTION_GRACE_DEFAULT_MS,
  PREEMPTION_GRACE_KEY,
  PREEMPTION_GRACE_MAX_MS,
  PREEMPTION_GRACE_MIN_MS,
  getCheckProgressIntervalMs,
  getLivenessHeartbeatTimeoutMs,
  getLostReplySettleMs,
  getPreemptionDrainCushion,
  getPreemptionGraceMs,
} from "../../src/dashboard/runtime-config-store";
import type { TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "coordinator", "knobs", "session", "32b"].join("-");
const OPERATOR = "Knob-Operator";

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

async function errorOf(response: Response): Promise<string> {
  const body: unknown = await response.json();
  if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") {
    return body.error;
  }
  return "";
}

function auditRows(db: TestD1, action: string): Array<{ detail_json: string; target_id: string }> {
  return db.raw
    .query(
      "SELECT detail_json, target_id FROM platform_audit_events WHERE action = ?",
    )
    .all(action) as Array<{ detail_json: string; target_id: string }>;
}

function storedValue(db: TestD1, key: string): { value: string } | null {
  return db.raw
    .query("SELECT value FROM review_runtime_settings WHERE key = ?")
    .get(key) as { value: string } | null;
}

type Knob = {
  name: string;
  bodyKey: string;
  field: string;
  key: string;
  action: string;
  target: string;
  defaultValue: number;
  min: number;
  max: number;
  saved: number;
  read: (db: TestD1) => Promise<{ value: number; degraded: boolean; reason?: string }>;
};

const KNOBS: readonly Knob[] = [
  {
    name: "liveness heartbeat timeout",
    bodyKey: "livenessHeartbeat",
    field: "heartbeatTimeoutMs",
    key: LIVENESS_HEARTBEAT_TIMEOUT_KEY,
    action: "runtime.liveness_heartbeat.set",
    target: "review.liveness.heartbeat",
    defaultValue: LIVENESS_HEARTBEAT_TIMEOUT_DEFAULT_MS,
    min: LIVENESS_HEARTBEAT_TIMEOUT_MIN_MS,
    max: LIVENESS_HEARTBEAT_TIMEOUT_MAX_MS,
    saved: 90_000,
    read: async (db: TestD1) => {
      const read = await getLivenessHeartbeatTimeoutMs(db as never);
      return { value: read.heartbeatTimeoutMs, degraded: read.degraded, reason: read.reason };
    },
  },
  {
    name: "preemption drain cushion",
    bodyKey: "drainCushion",
    field: "cushion",
    key: DRAIN_CUSHION_KEY,
    action: "runtime.drain_cushion.set",
    target: "review.preemption.drain",
    defaultValue: DRAIN_CUSHION_DEFAULT,
    min: DRAIN_CUSHION_MIN,
    max: DRAIN_CUSHION_MAX,
    saved: 2,
    read: async (db: TestD1) => {
      const read = await getPreemptionDrainCushion(db as never);
      return { value: read.cushion, degraded: read.degraded, reason: read.reason };
    },
  },
  {
    name: "check progress interval",
    bodyKey: "checkProgress",
    field: "progressIntervalMs",
    key: CHECK_PROGRESS_KEY,
    action: "runtime.check_progress.set",
    target: "review.check.progress",
    defaultValue: CHECK_PROGRESS_DEFAULT_MS,
    min: CHECK_PROGRESS_MIN_MS,
    max: CHECK_PROGRESS_MAX_MS,
    saved: 30_000,
    read: async (db: TestD1) => {
      const read = await getCheckProgressIntervalMs(db as never);
      return { value: read.progressIntervalMs, degraded: read.degraded, reason: read.reason };
    },
  },
  {
    name: "preemption grace window",
    bodyKey: "preemptionGrace",
    field: "graceMs",
    key: PREEMPTION_GRACE_KEY,
    action: "runtime.preemption_grace.set",
    target: "review.preemption.grace",
    defaultValue: PREEMPTION_GRACE_DEFAULT_MS,
    min: PREEMPTION_GRACE_MIN_MS,
    max: PREEMPTION_GRACE_MAX_MS,
    saved: 2_500,
    read: async (db: TestD1) => {
      const read = await getPreemptionGraceMs(db as never);
      return { value: read.graceMs, degraded: read.degraded, reason: read.reason };
    },
  },
  {
    name: "lost reply window",
    bodyKey: "lostReplySettle",
    field: "settleMs",
    key: LOST_REPLY_SETTLE_KEY,
    action: "runtime.lost_reply_settle.set",
    target: LOST_REPLY_SETTLE_KEY,
    defaultValue: LOST_REPLY_SETTLE_DEFAULT_MS,
    min: LOST_REPLY_SETTLE_MIN_MS,
    max: LOST_REPLY_SETTLE_MAX_MS,
    saved: LOST_REPLY_SETTLE_MIN_MS,
    read: async (db: TestD1) => {
      const read = await getLostReplySettleMs(db as never);
      return { value: read.settleMs, degraded: read.degraded, reason: read.reason };
    },
  },
];

function patch(db: TestD1, bodyKey: string, field: string, value: unknown): Promise<Response> {
  return adminFetch(db, "/runtime", {
    method: "PATCH",
    body: JSON.stringify({ [bodyKey]: { [field]: value } }),
  });
}

describe("the coordinator knobs' operator surface", () => {
  test("an absent row reports the documented defaults, and each reader sees them", async () => {
    const db = await fixture();
    const body = (await (await adminFetch(db, "/runtime")).json()) as Record<string, unknown>;
    expect(body.livenessHeartbeat).toEqual({
      heartbeatTimeoutMs: LIVENESS_HEARTBEAT_TIMEOUT_DEFAULT_MS,
      min: LIVENESS_HEARTBEAT_TIMEOUT_MIN_MS,
      max: LIVENESS_HEARTBEAT_TIMEOUT_MAX_MS,
      degraded: false,
    });
    expect(body.drainCushion).toEqual({
      cushion: DRAIN_CUSHION_DEFAULT,
      min: DRAIN_CUSHION_MIN,
      max: DRAIN_CUSHION_MAX,
      degraded: false,
    });
    expect(body.checkProgress).toEqual({
      progressIntervalMs: CHECK_PROGRESS_DEFAULT_MS,
      min: CHECK_PROGRESS_MIN_MS,
      max: CHECK_PROGRESS_MAX_MS,
      degraded: false,
    });
    expect(body.preemptionGrace).toEqual({
      graceMs: PREEMPTION_GRACE_DEFAULT_MS,
      min: PREEMPTION_GRACE_MIN_MS,
      max: PREEMPTION_GRACE_MAX_MS,
      degraded: false,
    });
    expect(body.lostReplySettle).toEqual({
      settleMs: LOST_REPLY_SETTLE_DEFAULT_MS,
      min: LOST_REPLY_SETTLE_MIN_MS,
      max: LOST_REPLY_SETTLE_MAX_MS,
      degraded: false,
    });
    for (const knob of KNOBS) {
      expect(await knob.read(db), knob.name).toEqual({ value: knob.defaultValue, degraded: false });
    }
  });

  for (const knob of KNOBS) {
    describe(knob.name, () => {
      test("a save is audited with before/after and is what the reader sees next", async () => {
        const db = await fixture();
        expect((await patch(db, knob.bodyKey, knob.field, knob.saved)).status).toBe(200);
        expect(storedValue(db, knob.key)).toEqual({ value: String(knob.saved) });
        expect(await knob.read(db)).toEqual({ value: knob.saved, degraded: false });
        const rows = auditRows(db, knob.action);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.target_id).toBe(knob.target);
        expect(JSON.parse(rows[0]!.detail_json)).toEqual({
          before: { [knob.field]: null },
          after: { [knob.field]: knob.saved },
        });
        expect((await patch(db, knob.bodyKey, knob.field, knob.max)).status).toBe(200);
        expect(await knob.read(db)).toEqual({ value: knob.max, degraded: false });
      });

      test("an out-of-range value is refused and writes nothing", async () => {
        const db = await fixture();
        for (const invalid of [knob.min - 1, knob.max + 1, 0.5]) {
          const response = await patch(db, knob.bodyKey, knob.field, invalid);
          expect(response.status, JSON.stringify(invalid)).toBe(400);
          expect(await errorOf(response)).toContain(`${knob.min}..${knob.max}`);
        }
        for (const invalid of ["2500", null]) {
          const response = await patch(db, knob.bodyKey, knob.field, invalid);
          expect(response.status, JSON.stringify(invalid)).toBe(400);
          expect(await errorOf(response)).toBe(
            `body must be { ${knob.bodyKey}: { ${knob.field} } }`,
          );
        }
        expect(auditRows(db, knob.action)).toEqual([]);
        expect(storedValue(db, knob.key)).toBeNull();
      });

      test("two keys in one body are refused and write nothing", async () => {
        const db = await fixture();
        const response = await adminFetch(db, "/runtime", {
          method: "PATCH",
          body: JSON.stringify({
            [knob.bodyKey]: { [knob.field]: knob.saved },
            concurrency: 8,
          }),
        });
        expect(response.status).toBe(400);
        expect(await errorOf(response)).toContain(knob.bodyKey);
        expect(auditRows(db, knob.action)).toEqual([]);
        expect(storedValue(db, knob.key)).toBeNull();
      });

      test("an untrusted stored value answers the default, marked degraded", async () => {
        const db = await fixture();
        db.raw
          .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, 'not-a-number', ?)")
          .run(knob.key, new Date().toISOString());
        expect(await knob.read(db)).toEqual({
          value: knob.defaultValue,
          degraded: true,
          reason: "untrusted",
        });
      });
    });
  }
});
