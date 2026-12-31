import { describe, expect, jest, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";
import { pruneAttemptEvents } from "../../src/store/attempt-log-store";
import { runSweep } from "../../src/worker/sweep";
import * as ciStatusModule from "../../src/pipeline/ci-status";
import { ciStatusTimeoutMs } from "../../src/pipeline/ci-status";
import { createReviewCommenter } from "../../src/pipeline/comment";
import { testAppPem } from "../helpers/rsa-key";

const SESSION_SECRET = ["test", "parity", "runtime", "session", "32-bytes!"].join("-");
const OPERATOR = "Parity-Runtime-Operator";
const TS = "2026-12-08T00:00:00.000Z";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const ATTEMPT_LOG_RETENTION_KEY = "platform.sweep.attempt_log_retention_days";
const GATE_SECRETS_RETENTION_CAP_KEY = "platform.sweep.gate_secrets_retention_cap";
const CI_STATUS_TIMEOUT_KEY = "review.ci_status.timeout_ms";

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {}, metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }) },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    PLATFORM_OPERATORS: OPERATOR.toLowerCase(),
    DB: db,
  } as unknown as Env;
}

function fixture(): TestD1 {
  const db = createMigratedTestD1();
  db.raw
    .prepare("INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)")
    .run(crypto.randomUUID(), OPERATOR, TS);
  return db;
}

async function adminRequest(
  db: TestD1,
  path: string,
  init: { method: "GET" | "PATCH"; body?: unknown },
): Promise<Response> {
  const headers: Record<string, string> = {
    Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}`,
  };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return worker.fetch(
    new Request(`https://worker.local/_internal_admin${path}`, {
      method: init.method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    envFor(db),
  );
}

function storeSetting(db: TestD1, key: string, value: string): void {
  db.raw
    .prepare(
      `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
       VALUES (?, ?, ?, 'fixture')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, value, TS);
}

function storedSetting(db: TestD1, key: string): string | null {
  const row = db.raw.query("SELECT value FROM review_runtime_settings WHERE key = ?").get(key) as
    | { value: string }
    | null;
  return row?.value ?? null;
}

function auditCount(db: TestD1, action: string): number {
  const row = db.raw
    .query("SELECT COUNT(*) AS n FROM platform_audit_events WHERE action = ?")
    .get(action) as { n: number };
  return row.n;
}

type RuntimeBody = {
  sweep: {
    values: Record<string, unknown>;
    limits: Record<string, { min: number; max: number }>;
    degraded: boolean;
    invalid: unknown[];
  };
  ciStatusTimeout?: { value: unknown; min: unknown; max: unknown; degraded: unknown };
};

async function readRuntimeBody(db: TestD1): Promise<RuntimeBody> {
  const res = await adminRequest(db, "/api/runtime", { method: "GET" });
  expect(res.status).toBe(200);
  return (await res.json()) as RuntimeBody;
}

const SWEEP_VALUES = {
  failureThreshold: 4,
  windowHours: 24,
  webhookTimeoutMs: 3_000,
  retentionDays: 30,
  retentionCap: 500,
  inviteLapseCap: 500,
  pullRequestRetentionDays: 90,
  pullRequestRetentionCap: 500,
  inflightPruneCap: 100,
  attemptLogRetentionDays: 30,
  gateSecretsRetentionCap: 500,
};

describe("M4 runtime settings — GET /_internal_admin/api/runtime", () => {
  test("exposes the new sweep fallbacks/limits and ciStatusTimeout defaults", async () => {
    const db = fixture();
    const body = await readRuntimeBody(db);

    expect(body.sweep.values.attemptLogRetentionDays).toBe(30);
    expect(body.sweep.limits.attemptLogRetentionDays).toEqual({ min: 1, max: 365 });
    expect(body.sweep.values.gateSecretsRetentionCap).toBe(500);
    expect(body.sweep.limits.gateSecretsRetentionCap).toEqual({ min: 1, max: 500 });
    expect(body.ciStatusTimeout).toEqual({
      value: 2500,
      min: 500,
      max: 15000,
      degraded: false,
    });
  });

  test("ciStatusTimeout reports a degraded fallback for an invalid stored row", async () => {
    const db = fixture();
    storeSetting(db, CI_STATUS_TIMEOUT_KEY, "not-a-number");
    const body = await readRuntimeBody(db);
    expect(body.ciStatusTimeout).toEqual({
      value: 2500,
      min: 500,
      max: 15000,
      degraded: true,
    });
  });
});

describe("M4 runtime settings — PATCH /_internal_admin/api/runtime", () => {
  test("attemptLogRetentionDays rejects out-of-range with 400 and writes no row or audit", async () => {
    const db = fixture();
    for (const bad of [0, 366]) {
      const res = await adminRequest(db, "/api/runtime", {
        method: "PATCH",
        body: { sweep: { ...SWEEP_VALUES, attemptLogRetentionDays: bad } },
      });
      expect(res.status).toBe(400);
    }
    expect(storedSetting(db, ATTEMPT_LOG_RETENTION_KEY)).toBeNull();
    expect(auditCount(db, "platform.sweep.set")).toBe(0);
  });

  test("attemptLogRetentionDays within 1..365 writes the row, an audit row and reflects in GET", async () => {
    const db = fixture();
    const res = await adminRequest(db, "/api/runtime", {
      method: "PATCH",
      body: { sweep: { ...SWEEP_VALUES, attemptLogRetentionDays: 14 } },
    });
    expect(res.status).toBe(200);
    expect(storedSetting(db, ATTEMPT_LOG_RETENTION_KEY)).toBe("14");
    expect(auditCount(db, "platform.sweep.set")).toBe(1);
    const body = await readRuntimeBody(db);
    expect(body.sweep.values.attemptLogRetentionDays).toBe(14);
    expect(body.sweep.limits.attemptLogRetentionDays).toEqual({ min: 1, max: 365 });
  });

  test("gateSecretsRetentionCap rejects out-of-range with 400 and writes no row or audit", async () => {
    const db = fixture();
    for (const bad of [0, 501]) {
      const res = await adminRequest(db, "/api/runtime", {
        method: "PATCH",
        body: { sweep: { ...SWEEP_VALUES, gateSecretsRetentionCap: bad } },
      });
      expect(res.status).toBe(400);
    }
    expect(storedSetting(db, GATE_SECRETS_RETENTION_CAP_KEY)).toBeNull();
    expect(auditCount(db, "platform.sweep.set")).toBe(0);
  });

  test("gateSecretsRetentionCap within 1..500 writes the row, an audit row and reflects in GET", async () => {
    const db = fixture();
    const res = await adminRequest(db, "/api/runtime", {
      method: "PATCH",
      body: { sweep: { ...SWEEP_VALUES, gateSecretsRetentionCap: 250 } },
    });
    expect(res.status).toBe(200);
    expect(storedSetting(db, GATE_SECRETS_RETENTION_CAP_KEY)).toBe("250");
    expect(auditCount(db, "platform.sweep.set")).toBe(1);
    const body = await readRuntimeBody(db);
    expect(body.sweep.values.gateSecretsRetentionCap).toBe(250);
    expect(body.sweep.limits.gateSecretsRetentionCap).toEqual({ min: 1, max: 500 });
  });

  test("ciStatusTimeout accepts only { value } shape and rejects out-of-range with no write/audit", async () => {
    const db = fixture();
    const invalidBodies: unknown[] = [
      { ciStatusTimeout: 3000 },
      { ciStatusTimeout: { value: 499 } },
      { ciStatusTimeout: { value: 15001 } },
      { ciStatusTimeout: { value: "3000" } },
    ];
    for (const body of invalidBodies) {
      const res = await adminRequest(db, "/api/runtime", { method: "PATCH", body });
      expect(res.status).toBe(400);
    }
    expect(storedSetting(db, CI_STATUS_TIMEOUT_KEY)).toBeNull();
    expect(auditCount(db, "runtime.ci_status_timeout_ms.set")).toBe(0);
  });

  test("a valid ciStatusTimeout PATCH writes the row + audit row and reflects in GET", async () => {
    const db = fixture();
    const res = await adminRequest(db, "/api/runtime", {
      method: "PATCH",
      body: { ciStatusTimeout: { value: 3000 } },
    });
    expect(res.status).toBe(200);
    expect(storedSetting(db, CI_STATUS_TIMEOUT_KEY)).toBe("3000");
    expect(auditCount(db, "runtime.ci_status_timeout_ms.set")).toBe(1);
    const body = await readRuntimeBody(db);
    expect(body.ciStatusTimeout).toEqual({
      value: 3000,
      min: 500,
      max: 15000,
      degraded: false,
    });
  });
});

describe("M4 readers — pruneAttemptEvents retains by the stored sweep days", () => {
  function insertEvents(db: TestD1, timestamps: number[]): void {
    const insert = db.raw.prepare(
      `INSERT INTO review_attempt_events (ts_ms, source, event, data_json)
       VALUES (?, 'workflow', 'workflow_step_started', '{}')`,
    );
    for (const ts of timestamps) insert.run(ts);
  }

  function remaining(db: TestD1): number[] {
    return (db.raw.query("SELECT ts_ms FROM review_attempt_events ORDER BY ts_ms").all() as Array<{ ts_ms: number }>).map(
      (row) => row.ts_ms,
    );
  }

  test("an absent retention row uses the 30-day fallback", async () => {
    const db = createMigratedTestD1();
    const nowMs = 1_800_000_000_000;
    insertEvents(db, [nowMs - 31 * DAY_MS, nowMs - 29 * DAY_MS]);
    expect(await pruneAttemptEvents(db, nowMs)).toBe(1);
    expect(remaining(db)).toEqual([nowMs - 29 * DAY_MS]);
  });

  test("a stored retention row moves the cutoff accordingly", async () => {
    const db = createMigratedTestD1();
    const nowMs = 1_800_000_000_000;
    storeSetting(db, ATTEMPT_LOG_RETENTION_KEY, "2");
    insertEvents(db, [nowMs - 3 * DAY_MS, nowMs - 1 * DAY_MS]);
    expect(await pruneAttemptEvents(db, nowMs)).toBe(1);
    expect(remaining(db)).toEqual([nowMs - DAY_MS]);
  });
});

describe("M4 readers — gate-secrets sweep cap honours the stored sweep cap", () => {
  function seedLaunch(db: TestD1, attemptId: string, persistedAtMs: number): void {
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, failed_at_ms,
            result_json, result_outcome, gate_secrets_enc, check_key, check_generation,
            check_owed_ms, revoked_ms)
         VALUES (?, 'persisted', 0, 10, ?, NULL, '{"summary_md":"ok"}', 'persisted', ?, NULL, NULL, NULL, NULL)`,
      )
      .run(attemptId, persistedAtMs, `env-${attemptId}`);
  }

  test("runSweep clears at most the stored gate_secrets_retention_cap rows, oldest first", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-sweep", 9301);
    seedTarget(db, "bot-sweep");
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at)
         VALUES ('review.route.workflow', 'on', '2026-11-01T00:00:00.000Z')`,
      )
      .run();
    storeSetting(db, GATE_SECRETS_RETENTION_CAP_KEY, "1");
    const base = Date.now() - 500 * HOUR_MS;
    seedLaunch(db, "att-000", base);
    seedLaunch(db, "att-001", base + 1);
    seedLaunch(db, "att-002", base + 2);

    await runSweep(db, { log: { warn: () => {} } });

    const rows = db.raw
      .query("SELECT attempt_id, gate_secrets_enc FROM review_launches ORDER BY persisted_at_ms")
      .all() as Array<{ attempt_id: string; gate_secrets_enc: string | null }>;
    expect(rows.filter((row) => row.gate_secrets_enc === null).map((row) => row.attempt_id)).toEqual([
      "att-000",
    ]);
    expect(rows.filter((row) => row.gate_secrets_enc !== null).map((row) => row.attempt_id)).toEqual([
      "att-001",
      "att-002",
    ]);
  });
});

describe("M4 readers — review.ci_status.timeout_ms", () => {
  test("readCiStatusTimeoutMs reads the stored row with the 2500 default fallback", async () => {
    const mod = ciStatusModule as unknown as Record<string, unknown>;
    expect(typeof mod.readCiStatusTimeoutMs).toBe("function");
    const read = mod.readCiStatusTimeoutMs as (db: unknown) => Promise<number>;

    const empty = createMigratedTestD1();
    expect(await read(empty)).toBe(2500);

    const stored = createMigratedTestD1();
    storeSetting(stored, CI_STATUS_TIMEOUT_KEY, "3000");
    expect(await read(stored)).toBe(3000);

    const invalid = createMigratedTestD1();
    storeSetting(invalid, CI_STATUS_TIMEOUT_KEY, "10");
    expect(await read(invalid)).toBe(2500);
  });

  test("ciStatusTimeoutMs narrows the available budget by the supplied cap", () => {
    const withCap = ciStatusTimeoutMs as unknown as (
      runnerCutoffMs: number,
      now?: number,
      capMs?: number,
    ) => number;
    // available = 20_000 - 10_000 - 2_500 (tail reserve) = 7_500
    expect(withCap(20_000, 10_000, 4_000)).toBe(4_000);
    expect(withCap(20_000, 10_000, 9_000)).toBe(7_500);
    expect(withCap(20_000, 10_000)).toBe(2_500);
  });

  test("createReviewCommenter getCiStatus uses the stored timeout when the caller omits timeoutMs", async () => {
    const db = createMigratedTestD1();
    storeSetting(db, CI_STATUS_TIMEOUT_KEY, "1200");
    const pending = Promise.withResolvers<Response>();
    const pem = await testAppPem();
    jest.useFakeTimers();
    try {
      const commenter = createReviewCommenter(
        { APP_ID: "1001", PRIVATE_KEY: pem },
        { db, fetchImpl: () => pending.promise },
      );
      const promise = commenter.getCiStatus!({
        scope: { appId: "app-1", installationId: 123, owner: "acme", repo: "widgets", prNumber: 42 },
        headSha: "a".repeat(40),
      });
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      jest.advanceTimersByTime(1_200);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      const pendingMarker = Symbol("still-pending");
      expect(await Promise.race([promise, Promise.resolve(pendingMarker)])).toBe("none");
    } finally {
      jest.useRealTimers();
      pending.resolve(new Response("late", { status: 500 }));
    }
  });
});
