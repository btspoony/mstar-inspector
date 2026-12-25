import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";
import { reviewRunState } from "../../src/dashboard/runtime-config-store";

const SESSION_SECRET = ["test", "reviews", "answer", "session", "32-bytes!"].join("-");
const OPERATOR = "Support-Bot";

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

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedOperator(db: TestD1): void {
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    crypto.randomUUID(),
    OPERATOR,
    new Date().toISOString(),
  );
}

function setPlatformSwitch(db: TestD1, enabled: 0 | 1): void {
  seed(
    db,
    "INSERT INTO server_flags (key, enabled, updated_at, updated_by) VALUES ('review_global', ?, ?, 'fixture')",
    enabled,
    new Date().toISOString(),
  );
}

function setRouteGate(db: TestD1, value: string): void {
  seed(
    db,
    "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.route.workflow', ?, ?)",
    value,
    new Date().toISOString(),
  );
}

async function readAnswer(db: TestD1): Promise<{
  answer: string;
  platform: { enabled: boolean; unreadable: boolean };
  unreadableSource: "gate" | "platform" | "maintenance" | null;
  pausedApps: number | null;
  appsHref: string | null;
}> {
  const res = await worker.fetch(
    new Request("https://worker.local/_internal_admin/api/runtime", {
      headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}` },
    }),
    envFor(db),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { reviewsRunning: never };
  return body.reviewsRunning;
}

function fixture(): TestD1 {
  const db = createMigratedTestD1();
  seedOperator(db);
  return db;
}

describe("GET /_internal_admin/api/runtime reviewsRunning", () => {
  test("platform on and the routing gate on answer running", async () => {
    const db = fixture();
    setRouteGate(db, "on");
    expect(await readAnswer(db)).toEqual({
      answer: "running",
      platform: { enabled: true, unreadable: false },
      unreadableSource: null,
      pausedApps: 0,
      appsHref: null,
    });
  });

  test("running with a closed maintenance window answers paused-maintenance, and the platform block stays truthful", async () => {
    const db = fixture();
    setRouteGate(db, "on");
    setPlatformSwitch(db, 1);
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES ('platform.maintenance.enabled', '1', ?, 'fixture')",
      new Date().toISOString(),
    );
    // The answer names the window, but the platform switch is still ON —
    // folding maintenance into `paused-platform` would contradict this block.
    expect(await readAnswer(db)).toMatchObject({
      answer: "paused-maintenance",
      platform: { enabled: true, unreadable: false },
    });
    seed(
      db,
      "UPDATE review_runtime_settings SET value = '0' WHERE key = 'platform.maintenance.enabled'",
    );
    expect(await readAnswer(db)).toMatchObject({
      answer: "running",
      platform: { enabled: true, unreadable: false },
    });
  });

  test("a real platform pause keeps answering paused-platform under maintenance — the switch's own cause wins", async () => {
    const db = fixture();
    setRouteGate(db, "on");
    setPlatformSwitch(db, 0);
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES ('platform.maintenance.enabled', '1', ?, 'fixture')",
      new Date().toISOString(),
    );
    expect(await readAnswer(db)).toMatchObject({
      answer: "paused-platform",
      platform: { enabled: false, unreadable: false },
    });
  });

  test("an unreadable maintenance read is an unknowable fact — unreadable-state, never a pause claim", async () => {
    const db = fixture();
    setRouteGate(db, "on");
    setPlatformSwitch(db, 1);
    // The window cannot be READ. A closed-looking guess would mint
    // `paused-maintenance` (a proven cause it is not) or `running` (unlocking
    // traffic on a settings outage) — the derivation refuses both.
    const unreadable = { enabled: false, reason: null, since: null, unreadable: true };
    const run = await reviewRunState(db, unreadable);
    expect(run.state).toBe("unreadable-state");
    expect(run.unreadableSource).toBe("maintenance");
  });

  test("both closed answers blocked-deployment-gate — the gate the queue acts on", async () => {
    const db = fixture();
    setPlatformSwitch(db, 0);
    expect(await readAnswer(db)).toEqual({
      answer: "blocked-deployment-gate",
      platform: { enabled: false, unreadable: false },
      unreadableSource: null,
      pausedApps: 0,
      appsHref: null,
    });
  });

  test("a platform-switch fault degrades the whole snapshot — unreadable-state, never blocked and never running", async () => {
    const db = fixture();
    setRouteGate(db, "on");
    const res = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}` },
      }),
      {
        ...envFor(db),
        DB: {
          prepare: (sql: string) => {
            if (sql.includes("server_flags")) throw new Error("flags unavailable");
            return db.prepare(sql);
          },
          batch: (statements: never[]) => db.batch(statements),
        },
      } as unknown as Env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      reviewsRunning: { answer: string; platform: unknown; unreadableSource: unknown };
    };
    // The flag rides the one snapshot batch: a fault in it leaves every
    // reading unread, so the gate — the first fact in the precedence — is
    // what the answer names. A readable-but-closed guess is never substituted.
    expect(body.reviewsRunning.answer).toBe("unreadable-state");
    expect(body.reviewsRunning.unreadableSource).toBe("gate");
    expect(body.reviewsRunning.platform).toEqual({ enabled: false, unreadable: true });
  });

  test("the platform switch off answers paused-platform even with the gate on", async () => {
    const db = fixture();
    setRouteGate(db, "on");
    setPlatformSwitch(db, 0);
    expect(await readAnswer(db)).toEqual({
      answer: "paused-platform",
      platform: { enabled: false, unreadable: false },
      unreadableSource: null,
      pausedApps: 0,
      appsHref: null,
    });
  });

  test("a routing gate that was never set answers blocked-deployment-gate", async () => {
    const db = fixture();
    expect(await readAnswer(db)).toEqual({
      answer: "blocked-deployment-gate",
      platform: { enabled: true, unreadable: false },
      unreadableSource: null,
      pausedApps: 0,
      appsHref: null,
    });
  });

  test("a readable but untrusted gate answers blocked-deployment-gate — closed is settled, not unknown", async () => {
    const db = fixture();
    // A readable row the gate refuses to read as on/off: the documented answer is
    // the safe default `off`, which the queue settles. This is NOT a read fault.
    setRouteGate(db, "ON");
    const res = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}` },
      }),
      envFor(db),
    );
    const body = (await res.json()) as {
      reviewsRunning: { answer: string };
      routeWorkflow: { mode: string; degraded: boolean; reason: string };
    };
    expect(body.reviewsRunning.answer).toBe("blocked-deployment-gate");
    expect(body.routeWorkflow).toMatchObject({ mode: "off", degraded: true, reason: "untrusted" });
  });

  test("a settings READ FAULT answers unreadable-state — the rows could not be asked", async () => {
    const db = fixture();
    const res = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}` },
      }),
      {
        ...envFor(db),
        // The snapshot's ONE settings statement cannot be asked. The whole
        // batch is unreadable, so the gate — the first fact in the precedence —
        // is what the answer names; a readable-but-closed guess would promise
        // a settlement the fault path never performs.
        DB: {
          prepare: (sql: string) => {
            if (sql.includes("review_runtime_settings")) throw new Error("settings unavailable");
            return db.prepare(sql);
          },
          batch: (statements: never[]) => db.batch(statements),
        },
      } as unknown as Env,
    );
    const body = (await res.json()) as {
      reviewsRunning: { answer: string; unreadableSource: string | null };
      routeWorkflow: { degraded: boolean; reason: string };
    };
    expect(body.reviewsRunning.answer).toBe("unreadable-state");
    expect(body.reviewsRunning.unreadableSource).toBe("gate");
    expect(body.routeWorkflow).toMatchObject({ degraded: true, reason: "read-failed" });
  });

  test("the runtime snapshot is ONE batch — the flag and membership reads ride it, and auth is the only standalone read", async () => {
    const db = fixture();
    const sqlOf = new WeakMap<object, string>();
    const batched: string[][] = [];
    const standalone: string[] = [];
    let batches = 0;
    let inBatch = false;
    const originalPrepare = db.prepare.bind(db);
    const originalBatch = db.batch.bind(db);
    const spy = {
      ...db,
      prepare(sql: string) {
        const statement = originalPrepare(sql) as unknown as Record<string, unknown> & object;
        sqlOf.set(statement, sql);
        for (const method of ["first", "all", "run"] as const) {
          const original = (statement[method] as (...args: never[]) => Promise<unknown>).bind(statement);
          statement[method] = async (...args: never[]) => {
            if (!inBatch) standalone.push(sql);
            return original(...args);
          };
        }
        return statement;
      },
      batch(statements: never[]) {
        batches += 1;
        batched.push(statements.map((statement) => sqlOf.get(statement as object) ?? "<unknown>"));
        inBatch = true;
        return originalBatch(statements).finally(() => {
          inBatch = false;
        });
      },
    } as unknown as TestD1;
    const res = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}` },
      }),
      envFor(spy),
    );
    expect(res.status).toBe(200);
    expect(batches).toBe(1);
    const group = batched[0]!;
    expect(group.filter((sql) => sql.includes("FROM review_runtime_settings"))).toHaveLength(1);
    // The uncached flag and the Apps-link source data are IN the batch, not
    // extra endpoint reads after it.
    expect(group.some((sql) => sql.includes("FROM server_flags"))).toBe(true);
    expect(group.some((sql) => sql.includes("FROM workspace_members"))).toBe(true);
    // The operator session's own user row is the one read outside the batch.
    expect(standalone).toHaveLength(1);
    expect(standalone[0]).toContain("FROM users");
  });

  test("a failed snapshot batch answers an unavailable rate-limit count, never a measured zero", async () => {
    const db = fixture();
    // A NON-ZERO counter exists: a failed read must not present it as zero.
    seed(
      db,
      "INSERT INTO review_failures (id, installation_id, owner, repo, pr_number, head_sha, stage, error, created_at) VALUES ('f-rate', 1, 'o', 'r', 1, 'sha', 'runner', 'github-secondary-rate-limit: secondary limit', ?)",
      new Date().toISOString(),
    );
    const failing = {
      ...db,
      prepare(sql: string) {
        const statement = db.prepare(sql);
        if (sql.includes("substr(error, 1, length(?1))")) {
          statement.run = () => Promise.reject(new Error("counts unavailable"));
        }
        return statement;
      },
      batch: (statements: never[]) => db.batch(statements),
    } as unknown as TestD1;
    const res = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}` },
      }),
      envFor(failing),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { githubRateLimited24h: number | null; admissionDrops24h: unknown };
    expect(body.githubRateLimited24h).toBeNull();
    expect(body.admissionDrops24h).toBeNull();
  });

  test("the Apps link is workspace-scoped when the operator has a workspace", async () => {
    const db = fixture();
    setRouteGate(db, "on");
    seed(
      db,
      "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES ('ws-admin', 'admin-ws', 'Admin', NULL, ?, NULL)",
      new Date().toISOString(),
    );
    const operatorId = db.raw
      .prepare("SELECT id FROM users WHERE github_login = ?")
      .get(OPERATOR) as { id: string };
    seed(
      db,
      "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ('ws-admin', ?, 'owner', ?)",
      operatorId.id,
      new Date().toISOString(),
    );
    expect((await readAnswer(db)).appsHref).toBe("/dashboard/ws-admin/apps");
  });

  test("the Apps link prefers a workspace the operator manages over a member-only one", async () => {
    const db = fixture();
    setRouteGate(db, "on");
    seed(
      db,
      "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES ('ws-viewer', 'viewer-ws', 'A viewer', NULL, ?, NULL), ('ws-managed', 'managed-ws', 'Z managed', NULL, ?, NULL)",
      new Date().toISOString(),
      new Date().toISOString(),
    );
    const operatorId = db.raw
      .prepare("SELECT id FROM users WHERE github_login = ?")
      .get(OPERATOR) as { id: string };
    seed(
      db,
      "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ('ws-viewer', ?, 'member', ?), ('ws-managed', ?, 'admin', ?)",
      operatorId.id,
      new Date().toISOString(),
      operatorId.id,
      new Date().toISOString(),
    );
    // 'A viewer' sorts first by name, so it is what memberships[0] would pick —
    // but a member cannot change review state there, so the link names the
    // managed workspace.
    expect((await readAnswer(db)).appsHref).toBe("/dashboard/ws-managed/apps");
  });

  test("the card and the queue read ONE state machine", async () => {
    // The payload answer is the shared derivation verbatim — the queue settles
    // by the same value, so the card can never name a cause the batch did not act on.
    const cases: Array<{ gate: string | null; flag: 0 | 1 | null; maintenance?: boolean }> = [
      { gate: "on", flag: 1 },
      { gate: "on", flag: 0 },
      { gate: null, flag: 1 },
      { gate: null, flag: 0 },
      { gate: "ON", flag: 1 },
      // The maintenance overlay lives INSIDE the derivation — a running state
      // under a closed window answers paused-maintenance on both surfaces.
      { gate: "on", flag: 1, maintenance: true },
      { gate: "on", flag: 0, maintenance: true },
    ];
    for (const entry of cases) {
      const db = fixture();
      if (entry.gate !== null) setRouteGate(db, entry.gate);
      if (entry.flag !== null) setPlatformSwitch(db, entry.flag);
      if (entry.maintenance === true) {
        seed(
          db,
          "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES ('platform.maintenance.enabled', '1', ?, 'fixture')",
          new Date().toISOString(),
        );
      }
      const label = JSON.stringify(entry);
      expect((await readAnswer(db)).answer, label).toBe((await reviewRunState(db)).state);
    }
  });

  test("a read fault is never folded into blocked-deployment-gate", async () => {
    // Same gate row, same flag: only the READ fault differs, and the answers
    // must differ too — the card's blocked copy promises a settlement the fault
    // path never performs.
    const closed = fixture();
    expect((await readAnswer(closed)).answer).toBe("blocked-deployment-gate");
    // An untrusted readable row shares the blocked answer, because it IS closed.
    const untrusted = fixture();
    setRouteGate(untrusted, "ON");
    expect((await readAnswer(untrusted)).answer).toBe("blocked-deployment-gate");

    const degraded = fixture();
    setRouteGate(degraded, "on");
    const faulting = {
      prepare: (sql: string) => {
        if (sql.includes("server_flags")) throw new Error("flags unavailable");
        return degraded.prepare(sql);
      },
      batch: (statements: never[]) => degraded.batch(statements),
    };
    const res = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}` },
      }),
      { ...envFor(degraded), DB: faulting } as unknown as Env,
    );
    const body = (await res.json()) as { reviewsRunning: { answer: string } };
    expect(body.reviewsRunning.answer).toBe("unreadable-state");
    expect(body.reviewsRunning.answer).not.toBe("blocked-deployment-gate");
  });

  test("the paused-App count reads the App pause of live Apps only", async () => {
    const db = fixture();
    setRouteGate(db, "on");
    seedBot(db, "bot-live-paused", 1);
    seedBot(db, "bot-live-running", 2);
    seedBot(db, "bot-deleted-paused", 3);
    // App-level pause lives on github_apps post-split; the pair's soft-delete
    // stamps both rows (the invariant the migration backfills).
    seed(
      db,
      "UPDATE github_apps SET review_enabled = 0 WHERE id IN ('bot-live-paused', 'bot-deleted-paused')",
    );
    seed(db, "UPDATE github_apps SET deleted_at = datetime('now') WHERE id = 'bot-deleted-paused'");
    seed(db, "UPDATE review_bots SET deleted_at = datetime('now') WHERE id = 'bot-deleted-paused'");
    // A per-repository pause answers a different question and is not this count.
    const target = seedTarget(db, "bot-live-running");
    seed(db, "UPDATE review_targets SET review_enabled = 0 WHERE id = ?", target);

    expect(await readAnswer(db)).toEqual({
      answer: "running",
      platform: { enabled: true, unreadable: false },
      unreadableSource: null,
      pausedApps: 1,
      appsHref: null,
    });
  });
});

describe("GET /_internal_admin/api/runtime seatSettings", () => {
  async function readPayload(db: TestD1): Promise<Record<string, unknown>> {
    const res = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}` },
      }),
      envFor(db),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  test("absent rows report the documented defaults and their bounds", async () => {
    const db = fixture();
    const body = await readPayload(db);
    expect(body.seatSettings).toEqual({
      smallDiffMaxLines: 120,
      smallDiffSeats: 1,
      linesMin: 1,
      linesMax: 20_000,
      seatsMin: 1,
      seatsMax: 2,
      degraded: false,
    });
  });

  test("stored rows report the effective values", async () => {
    const db = fixture();
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.seats.smallDiffMaxLines', '60', ?)",
      new Date().toISOString(),
    );
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.seats.smallDiffSeats', '2', ?)",
      new Date().toISOString(),
    );
    const body = await readPayload(db);
    expect(body.seatSettings).toMatchObject({ smallDiffMaxLines: 60, smallDiffSeats: 2 });
  });
});

describe("runtime past-due grace setting", () => {
  async function readPayload(db: TestD1): Promise<Record<string, unknown>> {
    const res = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}` },
      }),
      envFor(db),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  async function patch(db: TestD1, body: unknown): Promise<Response> {
    return worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        method: "PATCH",
        headers: {
          Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      envFor(db),
    );
  }

  test("the absent row reports the 72-hour default and the 1..720 bounds", async () => {
    const body = await readPayload(fixture());
    expect(body.billingPastDueGraceHours).toEqual({
      hours: 72,
      min: 1,
      max: 720,
      degraded: false,
    });
  });

  test("one accepted value stores, echoes and audits exactly one setting", async () => {
    const db = fixture();
    const res = await patch(db, { billingPastDueGraceHours: 24 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ billingPastDueGraceHours: 24 });
    expect((await readPayload(db)).billingPastDueGraceHours).toMatchObject({ hours: 24 });

    const audit = db.raw
      .query("SELECT action, target_id, detail_json FROM platform_audit_events ORDER BY rowid DESC LIMIT 1")
      .get() as { action: string; target_id: string; detail_json: string };
    expect(audit.action).toBe("runtime.billing_past_due_grace.set");
    expect(audit.target_id).toBe("billing.past_due_grace_hours");
    expect(JSON.parse(audit.detail_json)).toEqual({ before: null, after: 24 });
  });

  test("an out-of-range or non-integer value writes nothing", async () => {
    const db = fixture();
    for (const body of [
      { billingPastDueGraceHours: 0 },
      { billingPastDueGraceHours: 721 },
      { billingPastDueGraceHours: 7.5 },
      { billingPastDueGraceHours: "24" },
    ]) {
      const res = await patch(db, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(
      db.raw
        .query("SELECT COUNT(*) AS n FROM review_runtime_settings WHERE key = 'billing.past_due_grace_hours'")
        .get(),
    ).toEqual({ n: 0 });
  });

  test("the route refuses a body carrying a second setting beside the grace", async () => {
    const db = fixture();
    const res = await patch(db, { billingPastDueGraceHours: 24, concurrency: 40 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("exactly one");
  });
});

describe("runtime gate secrets retention setting", () => {
  async function readPayload(db: TestD1): Promise<Record<string, unknown>> {
    const res = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}` },
      }),
      envFor(db),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  async function patch(db: TestD1, body: unknown): Promise<Response> {
    return worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        method: "PATCH",
        headers: {
          Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      envFor(db),
    );
  }

  test("the absent row reports the 168-hour default and the 1..720 bounds", async () => {
    const body = await readPayload(fixture());
    expect(body.gateSecretsRetentionHours).toEqual({
      value: 168,
      min: 1,
      max: 720,
      degraded: false,
    });
  });

  test("one accepted value stores, echoes and audits exactly one setting", async () => {
    const db = fixture();
    const res = await patch(db, { gateSecretsRetentionHours: 24 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ gateSecretsRetentionHours: 24 });
    expect((await readPayload(db)).gateSecretsRetentionHours).toMatchObject({
      value: 24,
      min: 1,
      max: 720,
      degraded: false,
    });

    const audit = db.raw
      .query("SELECT action, target_id, detail_json FROM platform_audit_events ORDER BY rowid DESC LIMIT 1")
      .get() as { action: string; target_id: string; detail_json: string };
    expect(audit.action).toBe("runtime.gate_secrets_retention_hours.set");
    expect(audit.target_id).toBe("platform.gate_secrets_retention_hours");
    expect(JSON.parse(audit.detail_json)).toEqual({ before: null, after: 24 });
  });

  test("the bounds 1 and 720 are accepted", async () => {
    const db = fixture();
    expect((await patch(db, { gateSecretsRetentionHours: 1 })).status).toBe(200);
    expect((await readPayload(db)).gateSecretsRetentionHours).toMatchObject({ value: 1 });
    expect((await patch(db, { gateSecretsRetentionHours: 720 })).status).toBe(200);
    expect((await readPayload(db)).gateSecretsRetentionHours).toMatchObject({ value: 720 });
  });

  test("an out-of-range or non-integer value writes nothing", async () => {
    const db = fixture();
    for (const body of [
      { gateSecretsRetentionHours: 0 },
      { gateSecretsRetentionHours: 721 },
      { gateSecretsRetentionHours: 1.5 },
      { gateSecretsRetentionHours: "24" },
      { gateSecretsRetentionHours: null },
    ]) {
      const res = await patch(db, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(
      db.raw
        .query(
          "SELECT COUNT(*) AS n FROM review_runtime_settings WHERE key = 'platform.gate_secrets_retention_hours'",
        )
        .get(),
    ).toEqual({ n: 0 });
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get(),
    ).toEqual({ n: 0 });
  });

  test("the route refuses a body carrying a second setting beside the retention", async () => {
    const db = fixture();
    const res = await patch(db, { gateSecretsRetentionHours: 24, concurrency: 40 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("exactly one");
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get(),
    ).toEqual({ n: 0 });
  });
});

describe("GET/PATCH /_internal_admin/api/runtime reviewSignal", () => {
  async function readPayload(db: TestD1): Promise<Record<string, unknown>> {
    const res = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}` },
      }),
      envFor(db),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  async function patch(db: TestD1, body: unknown): Promise<Response> {
    return worker.fetch(
      new Request("https://worker.local/_internal_admin/api/runtime", {
        method: "PATCH",
        headers: {
          Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      envFor(db),
    );
  }

  function storedKeys(db: TestD1): string[] {
    return (
      db.raw
        .query("SELECT key FROM review_runtime_settings WHERE key LIKE 'review.signal.%' ORDER BY key")
        .all() as Array<{ key: string }>
    ).map((row) => row.key);
  }

  const GROUP = {
    retryMs: 120_000,
    maxAttempts: 5,
    outboxCap: 25,
    backfillFrom: "2026-12-01T00:00:00.000Z",
    backfillTo: "2026-12-08T00:00:00.000Z",
  };

  test("absent rows report the documented defaults and their bounds", async () => {
    const db = fixture();
    const body = await readPayload(db);
    expect(body.reviewSignal).toEqual({
      retryMs: 60_000,
      maxAttempts: 8,
      outboxCap: 50,
      backfillFrom: null,
      backfillTo: null,
      retryMin: 30_000,
      retryMax: 3_600_000,
      attemptsMin: 1,
      attemptsMax: 20,
      outboxMin: 1,
      outboxMax: 500,
      degraded: false,
    });
  });

  test("stored rows report the effective values, with the window normalized to UTC", async () => {
    const db = fixture();
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.signal.retry_ms', '90000', ?)",
      new Date().toISOString(),
    );
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.signal.backfill_from', '2026-12-01T10:00:00+02:00', ?)",
      new Date().toISOString(),
    );
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.signal.backfill_to', '2026-12-08T00:00:00Z', ?)",
      new Date().toISOString(),
    );
    const body = await readPayload(db);
    expect(body.reviewSignal).toMatchObject({
      retryMs: 90_000,
      backfillFrom: "2026-12-01T08:00:00.000Z",
      backfillTo: "2026-12-08T00:00:00.000Z",
      degraded: false,
    });
  });

  test("an untrusted stored row degrades the whole group and turns the backfill off", async () => {
    const db = fixture();
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.signal.max_attempts', 'never', ?)",
      new Date().toISOString(),
    );
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.signal.backfill_from', '2026-12-01T00:00:00.000Z', ?)",
      new Date().toISOString(),
    );
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.signal.backfill_to', '2026-12-08T00:00:00.000Z', ?)",
      new Date().toISOString(),
    );
    expect((await readPayload(db)).reviewSignal).toMatchObject({
      retryMs: 60_000,
      maxAttempts: 8,
      outboxCap: 50,
      backfillFrom: null,
      backfillTo: null,
      degraded: true,
    });
  });

  test("one accepted save stores the five rows, echoes the group and audits before/after", async () => {
    const db = fixture();
    const res = await patch(db, { reviewSignal: GROUP });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reviewSignal: GROUP });
    expect(storedKeys(db)).toEqual([
      "review.signal.backfill_from",
      "review.signal.backfill_to",
      "review.signal.max_attempts",
      "review.signal.outbox_cap",
      "review.signal.retry_ms",
    ]);

    const audit = db.raw
      .query("SELECT action, target_id, detail_json FROM platform_audit_events ORDER BY rowid DESC LIMIT 1")
      .get() as { action: string; target_id: string; detail_json: string };
    expect(audit.action).toBe("runtime.review_signal.set");
    expect(audit.target_id).toBe("review.signal.outbox");
    // The audit records the STORED rows, not the effective defaults: absent
    // rows are `null` here, the same shape the comment-claim audit uses.
    expect(JSON.parse(audit.detail_json)).toEqual({
      before: { retryMs: null, maxAttempts: null, outboxCap: null, backfillFrom: null, backfillTo: null },
      after: GROUP,
    });
  });

  test("clearing both instants deletes the window rows", async () => {
    const db = fixture();
    const res = await patch(db, {
      reviewSignal: { ...GROUP, backfillFrom: null, backfillTo: null },
    });
    expect(res.status).toBe(200);
    expect(storedKeys(db)).toEqual([
      "review.signal.max_attempts",
      "review.signal.outbox_cap",
      "review.signal.retry_ms",
    ]);
  });

  test("an out-of-range value, a junk instant or an unsafe window writes nothing", async () => {
    const db = fixture();
    for (const body of [
      { reviewSignal: { ...GROUP, retryMs: 29_999 } },
      { reviewSignal: { ...GROUP, maxAttempts: 21 } },
      { reviewSignal: { ...GROUP, outboxCap: 0 } },
      { reviewSignal: { ...GROUP, outboxCap: 2.5 } },
      { reviewSignal: { ...GROUP, backfillFrom: "tomorrow" } },
      { reviewSignal: { ...GROUP, backfillTo: "2026-13-01T00:00:00Z" } },
      { reviewSignal: { ...GROUP, backfillFrom: null } },
      { reviewSignal: { ...GROUP, backfillTo: null } },
      {
        reviewSignal: {
          ...GROUP,
          backfillFrom: "2026-12-09T00:00:00.000Z",
          backfillTo: "2026-12-08T00:00:00.000Z",
        },
      },
      { reviewSignal: { retryMs: 120_000, maxAttempts: 5, outboxCap: 25, backfillFrom: null } },
    ]) {
      const res = await patch(db, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(storedKeys(db)).toEqual([]);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get()).toEqual({ n: 0 });
  });

  test("the route refuses a body carrying a second setting beside the signal group", async () => {
    const db = fixture();
    const res = await patch(db, { reviewSignal: GROUP, commentClaim: { retryMs: 30_000, maxAttempts: 1, outboxCap: 1 } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("exactly one");
  });
});
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** The SPA admin client surface this test exercises. */
type RuntimeClient = {
  readRuntime: () => Promise<{
    billingLowBalanceWarnPercent: {
      percent: number;
      min: number;
      max: number;
      degraded: boolean;
    } | null;
  }>;
  setBillingLowBalanceWarnPercent: (percent: number) => Promise<number>;
};

describe("runtime low-balance warning admin client round-trip", () => {
  test("readRuntime parses the field and the setter sends the PATCH and echoes the saved number", async () => {
    const db = fixture();
    const seen: Array<{ method: string; body?: unknown }> = [];
    const cookie = `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}`;
    // Load by runtime path: a static import would pull the DOM-only SPA
    // sources into the root typecheck program.
    const adminApiPath = "../../src/spa/admin/api";
    const client: RuntimeClient = await import(adminApiPath);
    const { readRuntime, setBillingLowBalanceWarnPercent } = client;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      seen.push({ method, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      const headers = new Headers(init?.headers);
      headers.set("Cookie", cookie);
      return worker.fetch(
        new Request(`https://worker.local${String(input)}`, {
          method,
          headers,
          body: init?.body ?? undefined,
        }),
        envFor(db),
      );
    }) as typeof fetch;

    const initial = await readRuntime();
    expect(initial.billingLowBalanceWarnPercent).toEqual({
      percent: 80,
      min: 1,
      max: 99,
      degraded: false,
    });

    const saved = await setBillingLowBalanceWarnPercent(65);
    expect(saved).toBe(65);
    expect(seen).toContainEqual({
      method: "PATCH",
      body: { billingLowBalanceWarnPercent: 65 },
    });

    const after = await readRuntime();
    expect(after.billingLowBalanceWarnPercent).toEqual({
      percent: 65,
      min: 1,
      max: 99,
      degraded: false,
    });
  });
});
