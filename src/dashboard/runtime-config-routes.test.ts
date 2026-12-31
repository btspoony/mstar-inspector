import { RECONCILE_DEFAULTS, RECONCILE_LIMITS } from "../contracts/reconcile-settings";
import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "./session";
import type { Env } from "../worker/env";
import { createMigratedTestD1, type TestD1 } from "../../tests/store/helpers";
import { withSpaAssets } from "../../tests/helpers/spa";
import { SWEEP_LIMITS, getProAppLimit, getReviewRouteWorkflowGate } from "./runtime-config-store";
import { QUEUE_MAX_ATTEMPTS } from "../store/failure-store";
import {
  DEFAULT_LLM_PROXY_POLICY,
  LLM_PROXY_POLICY_FIELDS,
} from "../../packages/shared/src/llm-proxy-policy";

const SESSION_SECRET = ["test", "runtime", "routes", "session", "32-bytes!"].join("-");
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

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedUser(db: TestD1, login: string): string {
  const id = crypto.randomUUID();
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    id,
    login,
    new Date().toISOString(),
  );
  return id;
}

function seedWorkspace(db: TestD1, id: string, slug: string): void {
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    id,
    slug,
    slug,
    new Date().toISOString(),
  );
}

function seedMembership(
  db: TestD1,
  workspaceId: string,
  userId: string,
  role: "owner" | "admin" | "member",
): void {
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    workspaceId,
    userId,
    role,
    new Date().toISOString(),
  );
}

function fixture() {
  const db = createMigratedTestD1();
  const dana = seedUser(db, "dana");
  const erin = seedUser(db, "erin");
  const frank = seedUser(db, "frank");
  seedUser(db, OPERATOR);
  seedWorkspace(db, "ws-acme", "acme");
  seedMembership(db, "ws-acme", dana, "owner");
  seedMembership(db, "ws-acme", erin, "admin");
  seedMembership(db, "ws-acme", frank, "member");
  return { db };
}

function storedSystem(db: TestD1): string | null {
  const row = db.raw
    .prepare("SELECT value FROM review_runtime_settings WHERE key = 'review.concurrency.system'")
    .get() as { value: string } | null;
  return row?.value ?? null;
}

type AuditRow = { action: string; actor_login: string; target_type: string; target_id: string };

function auditRows(db: TestD1): AuditRow[] {
  return db.raw
    .prepare(
      `SELECT action, actor_login, target_type, target_id
         FROM platform_audit_events ORDER BY rowid`,
    )
    .all() as AuditRow[];
}

function auditDetails(db: TestD1): Array<Record<string, unknown>> {
  return (
    db.raw
      .prepare("SELECT detail_json FROM platform_audit_events ORDER BY rowid")
      .all() as Array<{ detail_json: string }>
  ).map((row) => JSON.parse(row.detail_json) as Record<string, unknown>);
}


const DEFAULT_WORKSPACE_CONCURRENCY = { value: 32, min: 1, max: 32, degraded: false };
const DEFAULT_MULTI_PUSH = {
  strategy: "preempt",
  debounceMs: 8_000,
  strategies: ["preempt", "coalesce_wait"],
  debounceMin: 0,
  debounceMax: 60_000,
  degraded: false,
};

const DEFAULT_CHECK_BUDGETS = {
  terminalizeMs: 10_000,
  updateMs: 5_000,
  terminalizeMin: 1_000,
  terminalizeMax: 30_000,
  updateMin: 500,
  updateMax: 15_000,
  degraded: false,
};

const DEFAULT_COMMENT_CLAIM = {
  retryMs: 300_000,
  maxAttempts: 3,
  outboxCap: 20,
  retryMin: 30_000,
  retryMax: 3_600_000,
  attemptsMin: 1,
  attemptsMax: 10,
  outboxMin: 1,
  outboxMax: 100,
  degraded: false,
};

const DEFAULT_REVIEW_SIGNAL = {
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
};

const DEFAULT_SWEEP = {
  values: {
    failureThreshold: QUEUE_MAX_ATTEMPTS + 1,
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
  },
  limits: SWEEP_LIMITS,
  degraded: false,
  invalid: [],
};

const SWEEP_OVERRIDES = {
  failureThreshold: 4,
  windowHours: 12,
  webhookTimeoutMs: 1_200,
  retentionDays: 60,
  retentionCap: 200,
  inviteLapseCap: 250,
  pullRequestRetentionDays: 45,
  pullRequestRetentionCap: 150,
  inflightPruneCap: 25,
  attemptLogRetentionDays: 14,
  gateSecretsRetentionCap: 250,
};

function storedBudgets(db: TestD1): Record<string, string> {
  const rows = db.raw
    .prepare("SELECT key, value FROM review_runtime_settings ORDER BY key")
    .all() as Array<{ key: string; value: string }>;
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

const DEFAULT_REVIEW_LEVEL = {
  value: "default",
  levels: ["quick", "default", "deep"],
  degraded: false,
};

const DEFAULT_RECHECK_ASSIGNMENT = {
  maxBytes: 65_536,
  min: 8_192,
  max: 262_144,
  degraded: false,
};

const DEFAULT_ATTEMPT_CAP = {
  capMs: 1_200_000,
  saved: false,
  min: 900_000,
  max: 3_600_000,
  degraded: false,
};

const DEFAULT_SEAT_SETTINGS = {
  smallDiffMaxLines: 120,
  smallDiffSeats: 1,
  linesMin: 1,
  linesMax: 20_000,
  seatsMin: 1,
  seatsMax: 2,
  degraded: false,
};

const DEFAULT_ROUTE_WORKFLOW = { mode: "off", saved: false, degraded: false };

const DEFAULT_REVIEWS_RUNNING = {
  answer: "blocked-deployment-gate",
  platform: { enabled: true, unreadable: false },
  unreadableSource: null,
  pausedApps: 0,
  appsHref: null,
};

const DEFAULT_LOST_REPLY_SETTLE = {
  settleMs: 900_000,
  min: 180_000,
  max: 3_600_000,
  degraded: false,
};

const DEFAULT_PREEMPTION_GRACE = {
  graceMs: 5_000,
  min: 1_000,
  max: 15_000,
  degraded: false,
};

const DEFAULT_LIVENESS_HEARTBEAT = {
  heartbeatTimeoutMs: 120_000,
  min: 60_000,
  max: 300_000,
  degraded: false,
};

const DEFAULT_DRAIN_CUSHION = { cushion: 1, min: 0, max: 4, degraded: false };

const DEFAULT_CHECK_PROGRESS = {
  progressIntervalMs: 45_000,
  min: 15_000,
  max: 120_000,
  degraded: false,
};

const DEFAULT_PRO_APP_LIMIT = { value: 5, min: 1, max: 100, degraded: false };
const DEFAULT_BILLING_GRACE = { hours: 72, min: 1, max: 720, degraded: false };
const DEFAULT_GATE_SECRETS_RETENTION = { value: 168, min: 1, max: 720, degraded: false };
const DEFAULT_BILLING_LOW_BALANCE = { percent: 80, min: 1, max: 99, degraded: false };

const DEFAULT_ADMISSION_DROPS = {
  "pr-held": 0,
  "system-cap": 0,
  "workspace-cap": 0,
  error: 0,
};

const DEFAULT_QUEUE = { backlogCount: 0, backlogBytes: 0, oldestMessageTimestamp: null };

const DEFAULT_MAINTENANCE = { enabled: false, reason: null, since: null, unreadable: false };

function storedRecheckBudget(db: TestD1): string | null {
  const row = db.raw
    .prepare("SELECT value FROM review_runtime_settings WHERE key = 'review.recheck.assignment_max_bytes'")
    .get() as { value: string } | null;
  return row?.value ?? null;
}

function storedLevel(db: TestD1): string | null {
  const row = db.raw
    .prepare("SELECT value FROM review_runtime_settings WHERE key = 'review.level.default'")
    .get() as { value: string } | null;
  return row?.value ?? null;
}

function storedRouteWorkflow(db: TestD1): string | null {
  const row = db.raw
    .prepare("SELECT value FROM review_runtime_settings WHERE key = 'review.route.workflow'")
    .get() as { value: string } | null;
  return row?.value ?? null;
}

function storedProLimit(db: TestD1): string | null {
  const row = db.raw
    .prepare("SELECT value FROM review_runtime_settings WHERE key = 'platform.pro_app_limit'")
    .get() as { value: string } | null;
  return row?.value ?? null;
}

/**
 * The store's read answer for one row shape. `review_runtime_settings.value` is
 * NOT NULL, so a NULL value reaches the read only through a row shape the
 * schema cannot produce today.
 */
function rowShape(row: { value?: unknown } | null): Parameters<typeof getProAppLimit>[0] {
  const statement: { bind: () => unknown; first: () => Promise<{ value?: unknown } | null> } = {
    bind: () => statement,
    first: async () => row,
  };
  return { prepare: () => statement } as unknown as Parameters<typeof getProAppLimit>[0];
}

/**
 * The settings DB with the Pro-cap row read throwing: every other statement
 * passes through, so a degraded answer is attributable to that one read. The
 * single-key `?1` lookup is the shape the cap reader binds its key into.
 */
function throwingProLimitRead(db: TestD1): TestD1 {
  return {
    ...db,
    prepare(query: string) {
      const stmt = db.prepare(query);
      if (!query.includes("FROM review_runtime_settings WHERE key = ?1")) return stmt;
      let bound: readonly unknown[] = [];
      // Only the cap reader's own `bind(key).first()` fails; every other query
      // (the combined budget read shares the same SQL prefix) keeps its binds
      // and answers normally.
      const wrapped: typeof stmt = {
        ...stmt,
        bind(...values: unknown[]) {
          bound = values;
          return wrapped;
        },
        first<T = Record<string, unknown>>() {
          return bound[0] === "platform.pro_app_limit"
            ? Promise.reject(new Error("D1_ERROR: settings read failed"))
            : stmt.bind(...bound).first<T>();
        },
        all<T = Record<string, unknown>>() {
          return stmt.bind(...bound).all<T>();
        },
        run<T = Record<string, unknown>>() {
          return stmt.bind(...bound).run<T>();
        },
      };
      return wrapped;
    },
  };
}

async function tenantSettingsCall(
  db: TestD1,
  method: "GET" | "PUT",
  path: string,
  login: string,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(
    new Request(`https://worker.local${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    withSpaAssets(envFor(db)),
  );
}

async function runtimeApi(
  db: TestD1,
  init: {
    method: "GET" | "PATCH";
    body?: string;
    login?: string | null;
    mode?: "saas" | "self-hosted";
    queue?: unknown;
  },
): Promise<Response> {
  const login = init.login === undefined ? OPERATOR : init.login;
  const headers: Record<string, string> = {};
  if (login !== null) headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(
    new Request("https://worker.local/_internal_admin/api/runtime", {
      method: init.method,
      headers,
      body: init.body,
    }),
    envFor(db, {
      DEPLOYMENT_MODE: init.mode ?? "saas",
      ...(init.queue === undefined ? {} : { REVIEW_QUEUE: init.queue as Env["REVIEW_QUEUE"] }),
    }),
  );
}

describe("removed tenant scheduling settings routes", () => {
  test("concurrency, multi-push and check-min-score GET/PUT answer 404 and write nothing", async () => {
    const { db } = fixture();
    for (const [method, path, body] of [
      ["GET", "/dashboard/ws-acme/api/settings/concurrency", undefined],
      ["PUT", "/dashboard/ws-acme/api/settings/concurrency", { concurrency: 4 }],
      ["GET", "/dashboard/ws-acme/api/settings/multi-push", undefined],
      [
        "PUT",
        "/dashboard/ws-acme/api/settings/multi-push",
        { multiPushStrategy: "coalesce_wait", rapidPushDebounceMs: 4000 },
      ],
      ["GET", "/dashboard/ws-acme/api/settings/check-min-score", undefined],
      ["PUT", "/dashboard/ws-acme/api/settings/check-min-score", { min_score: 70 }],
    ] as const) {
      const res = await tenantSettingsCall(db, method, path, "dana", body);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(
      db.raw
        .query(
          "SELECT max_concurrent_reviews, multi_push_strategy, rapid_push_debounce_ms FROM workspaces WHERE id = 'ws-acme'",
        )
        .get(),
    ).toEqual({
      max_concurrent_reviews: null,
      multi_push_strategy: null,
      rapid_push_debounce_ms: null,
    });
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM review_runtime_settings").get(),
    ).toEqual({ n: 0 });
    expect(auditRows(db)).toEqual([]);
  });
});

describe("GET/PATCH /_internal_admin/api/runtime", () => {
  test("PATCH writes the system cap and exactly one audit row", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, { method: "PATCH", body: JSON.stringify({ concurrency: 24 }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ concurrency: 24 });
    expect(storedSystem(db)).toBe("24");
    expect(auditRows(db)).toEqual([
      {
        action: "runtime.concurrency.system.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: "review.concurrency.system",
      },
    ]);
  });

  test("GET reports the stored cap, and the documented default before any write", async () => {
    const { db } = fixture();
    expect(await (await runtimeApi(db, { method: "GET" })).json()).toEqual({
      concurrency: 256,
      min: 1,
      max: 256,
      degraded: false,
      workspaceConcurrency: DEFAULT_WORKSPACE_CONCURRENCY,
      multiPush: DEFAULT_MULTI_PUSH,
      officialWorkspaceId: null,
      proAppLimit: DEFAULT_PRO_APP_LIMIT,
      freeSharedBotAllowed: { value: true, degraded: false },
      llmProxyEnabled: { value: false, degraded: false },
      llmProxyPolicy: { value: DEFAULT_LLM_PROXY_POLICY, bounds: LLM_PROXY_POLICY_FIELDS, degraded: false },
      freeSharedBotMinGithubAgeDays: { value: 30, min: 0, max: 3650, degraded: false },
      billingPastDueGraceHours: DEFAULT_BILLING_GRACE,
      gateSecretsRetentionHours: DEFAULT_GATE_SECRETS_RETENTION,
      billingLowBalanceWarnPercent: DEFAULT_BILLING_LOW_BALANCE,
      checkBudgets: DEFAULT_CHECK_BUDGETS,
      commentClaim: DEFAULT_COMMENT_CLAIM,
      reviewSignal: DEFAULT_REVIEW_SIGNAL,
      sweep: DEFAULT_SWEEP,
      ciStatusTimeout: { value: 2_500, min: 500, max: 15_000, degraded: false },
      reconcile: { values: RECONCILE_DEFAULTS, limits: RECONCILE_LIMITS, degraded: false },
      reviewLevel: DEFAULT_REVIEW_LEVEL,
      recheckAssignment: DEFAULT_RECHECK_ASSIGNMENT,
      attemptCap: DEFAULT_ATTEMPT_CAP,
      seatSettings: DEFAULT_SEAT_SETTINGS,
      routeWorkflow: DEFAULT_ROUTE_WORKFLOW,
      reviewsRunning: DEFAULT_REVIEWS_RUNNING,
      lostReplySettle: DEFAULT_LOST_REPLY_SETTLE,
      preemptionGrace: DEFAULT_PREEMPTION_GRACE,
      livenessHeartbeat: DEFAULT_LIVENESS_HEARTBEAT,
      drainCushion: DEFAULT_DRAIN_CUSHION,
      checkProgress: DEFAULT_CHECK_PROGRESS,
      admissionDrops24h: DEFAULT_ADMISSION_DROPS,
      githubRateLimited24h: 0,
      queue: DEFAULT_QUEUE,
      publicOrigin: {
        value: "https://inspector.mstar.page",
        default: "https://inspector.mstar.page",
      },
      maintenance: DEFAULT_MAINTENANCE,
    });
    await runtimeApi(db, { method: "PATCH", body: JSON.stringify({ concurrency: 5 }) });
    expect(await (await runtimeApi(db, { method: "GET" })).json()).toEqual({
      concurrency: 5,
      min: 1,
      max: 256,
      degraded: false,
      workspaceConcurrency: DEFAULT_WORKSPACE_CONCURRENCY,
      multiPush: DEFAULT_MULTI_PUSH,
      officialWorkspaceId: null,
      proAppLimit: DEFAULT_PRO_APP_LIMIT,
      freeSharedBotAllowed: { value: true, degraded: false },
      llmProxyEnabled: { value: false, degraded: false },
      llmProxyPolicy: { value: DEFAULT_LLM_PROXY_POLICY, bounds: LLM_PROXY_POLICY_FIELDS, degraded: false },
      freeSharedBotMinGithubAgeDays: { value: 30, min: 0, max: 3650, degraded: false },
      billingPastDueGraceHours: DEFAULT_BILLING_GRACE,
      gateSecretsRetentionHours: DEFAULT_GATE_SECRETS_RETENTION,
      billingLowBalanceWarnPercent: DEFAULT_BILLING_LOW_BALANCE,
      checkBudgets: DEFAULT_CHECK_BUDGETS,
      commentClaim: DEFAULT_COMMENT_CLAIM,
      reviewSignal: DEFAULT_REVIEW_SIGNAL,
      sweep: DEFAULT_SWEEP,
      ciStatusTimeout: { value: 2_500, min: 500, max: 15_000, degraded: false },
      reconcile: { values: RECONCILE_DEFAULTS, limits: RECONCILE_LIMITS, degraded: false },
      reviewLevel: DEFAULT_REVIEW_LEVEL,
      recheckAssignment: DEFAULT_RECHECK_ASSIGNMENT,
      attemptCap: DEFAULT_ATTEMPT_CAP,
      seatSettings: DEFAULT_SEAT_SETTINGS,
      routeWorkflow: DEFAULT_ROUTE_WORKFLOW,
      reviewsRunning: DEFAULT_REVIEWS_RUNNING,
      lostReplySettle: DEFAULT_LOST_REPLY_SETTLE,
      preemptionGrace: DEFAULT_PREEMPTION_GRACE,
      livenessHeartbeat: DEFAULT_LIVENESS_HEARTBEAT,
      drainCushion: DEFAULT_DRAIN_CUSHION,
      checkProgress: DEFAULT_CHECK_PROGRESS,
      admissionDrops24h: DEFAULT_ADMISSION_DROPS,
      githubRateLimited24h: 0,
      queue: DEFAULT_QUEUE,
      publicOrigin: {
        value: "https://inspector.mstar.page",
        default: "https://inspector.mstar.page",
      },
      maintenance: DEFAULT_MAINTENANCE,
    });
  });

  test("GET reports the last 24h admission drops by reason", async () => {
    const { db } = fixture();
    for (const reason of ["pr-held", "workspace-cap"] as const) {
      seed(
        db,
        `INSERT INTO review_failures (id, installation_id, owner, repo, pr_number, head_sha, stage, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        1,
        "acme",
        "widgets",
        42,
        "a".repeat(40),
        "pipeline",
        `review dropped after 3 refused retries: ${reason} (system_cap 2, workspace_cap 4) — PR acme/widgets#42, head_sha ${"a".repeat(40)}`,
      );
    }
    const body = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<string, unknown>;
    expect(body.admissionDrops24h).toEqual({
      "pr-held": 1,
      "system-cap": 0,
      "workspace-cap": 1,
      error: 0,
    });
  });

  test("GET reports the live queue backlog when metrics() resolves", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, {
      method: "GET",
      queue: {
        send: async () => {},
        metrics: async () => ({
          backlogCount: 12,
          backlogBytes: 4096,
          oldestMessageTimestamp: new Date("2026-11-07T09:30:00.000Z"),
        }),
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.queue).toEqual({
      backlogCount: 12,
      backlogBytes: 4096,
      oldestMessageTimestamp: "2026-11-07T09:30:00.000Z",
    });
  });

  test("GET reports queue: null — never a 500 — when metrics() rejects", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, {
      method: "GET",
      queue: {
        send: async () => {},
        metrics: async () => {
          throw new Error("queue unavailable");
        },
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.queue).toBeNull();
  });

  test("GET reports queue: null when the binding has no metrics()", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, { method: "GET", queue: { send: async () => {} } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.queue).toBeNull();
  });

  test("a non-operator login, an anonymous caller and a self-hosted deployment all 404", async () => {
    const { db } = fixture();
    const member = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ concurrency: 24 }),
      login: "dana",
    });
    expect(member.status).toBe(404);
    expect((await runtimeApi(db, { method: "PATCH", body: JSON.stringify({ concurrency: 24 }), login: null })).status).toBe(404);
    expect(
      (await runtimeApi(db, { method: "GET", mode: "self-hosted" })).status,
    ).toBe(404);
    expect(storedSystem(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("an out-of-range or missing value is a 400 and writes nothing", async () => {
    const { db } = fixture();
    for (const body of [
      JSON.stringify({ concurrency: 0 }),
      JSON.stringify({ concurrency: 257 }),
      JSON.stringify({ concurrency: 2.5 }),
      JSON.stringify({ concurrency: "24" }),
      JSON.stringify({}),
      "not json",
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(storedSystem(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("GET degrades invalid stored scheduling rows instead of presenting them as values", async () => {
    const { db } = fixture();
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)",
      "review.concurrency.system",
      "not-a-number",
      new Date().toISOString(),
    );
    let body = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<string, unknown>;
    expect(body.concurrency).toBe(1);
    expect(body.degraded).toBe(true);
    expect(body.workspaceConcurrency).toEqual(DEFAULT_WORKSPACE_CONCURRENCY);
    expect(body.multiPush).toEqual(DEFAULT_MULTI_PUSH);

    const second = fixture().db;
    for (const [key, value] of [
      ["review.concurrency.workspace_default", "abc"],
      ["review.multi_push.strategy", "immediate"],
      ["review.multi_push.rapid_push_debounce_ms", "60001"],
    ] as const) {
      seed(
        second,
        "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)",
        key,
        value,
        new Date().toISOString(),
      );
    }
    body = (await (await runtimeApi(second, { method: "GET" })).json()) as Record<string, unknown>;
    expect(body.workspaceConcurrency).toEqual({
      value: 1,
      min: 1,
      max: 32,
      degraded: true,
    });
    expect(body.multiPush).toEqual({ ...DEFAULT_MULTI_PUSH, degraded: true });
  });
});

describe("PATCH /_internal_admin/api/runtime workspaceConcurrency and multiPush", () => {
  test("workspaceConcurrency writes one platform row and one audit row, never workspace columns", async () => {
    const { db } = fixture();
    const before = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<
      string,
      unknown
    >;
    expect(before.workspaceConcurrency).toEqual(DEFAULT_WORKSPACE_CONCURRENCY);
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ workspaceConcurrency: { value: 16 } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      workspaceConcurrency: { value: 16, min: 1, max: 32, degraded: false },
    });
    expect(storedBudgets(db)).toEqual({ "review.concurrency.workspace_default": "16" });
    expect(
      db.raw
        .query("SELECT max_concurrent_reviews FROM workspaces WHERE id = 'ws-acme'")
        .get(),
    ).toEqual({ max_concurrent_reviews: null });
    expect(auditRows(db)).toEqual([
      {
        action: "runtime.concurrency.workspace_default.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: "review.concurrency.workspace_default",
      },
    ]);
    expect(auditDetails(db)).toEqual([{ before: null, after: 16 }]);
    const body = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<string, unknown>;
    expect(body.workspaceConcurrency).toEqual({
      value: 16,
      min: 1,
      max: 32,
      degraded: false,
    });

    for (const body of [
      JSON.stringify({ workspaceConcurrency: { value: 0 } }),
      JSON.stringify({ workspaceConcurrency: { value: 33 } }),
      JSON.stringify({ workspaceConcurrency: { value: 2.5 } }),
      JSON.stringify({ workspaceConcurrency: { value: "16" } }),
      JSON.stringify({ workspaceConcurrency: { value: null } }),
      JSON.stringify({ workspaceConcurrency: {} }),
      JSON.stringify({ workspaceConcurrency: null }),
      JSON.stringify({ concurrency: 8, workspaceConcurrency: { value: 16 } }),
      JSON.stringify({
        workspaceConcurrency: { value: 16 },
        multiPush: { strategy: "preempt", debounceMs: 8000 },
      }),
    ]) {
      const refused = await runtimeApi(db, { method: "PATCH", body });
      expect(refused.status, body).toBe(400);
      expect(await refused.json()).toHaveProperty("error");
    }
    expect(storedBudgets(db)).toEqual({ "review.concurrency.workspace_default": "16" });
    expect(auditRows(db)).toHaveLength(1);
  });

  test("multiPush writes both platform rows and one before/after audit row, never workspace columns", async () => {
    const { db } = fixture();
    const before = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<
      string,
      unknown
    >;
    expect(before.multiPush).toEqual(DEFAULT_MULTI_PUSH);
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ multiPush: { strategy: "coalesce_wait", debounceMs: 0 } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      multiPush: {
        strategy: "coalesce_wait",
        debounceMs: 0,
        strategies: ["preempt", "coalesce_wait"],
        debounceMin: 0,
        debounceMax: 60_000,
        degraded: false,
      },
    });
    expect(storedBudgets(db)).toEqual({
      "review.multi_push.strategy": "coalesce_wait",
      "review.multi_push.rapid_push_debounce_ms": "0",
    });
    expect(
      db.raw
        .query(
          "SELECT multi_push_strategy, rapid_push_debounce_ms FROM workspaces WHERE id = 'ws-acme'",
        )
        .get(),
    ).toEqual({ multi_push_strategy: null, rapid_push_debounce_ms: null });
    expect(auditRows(db)).toEqual([
      {
        action: "runtime.multi_push.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: "review.multi_push",
      },
    ]);
    expect(auditDetails(db)).toEqual([
      {
        before: { strategy: null, debounceMs: null },
        after: { strategy: "coalesce_wait", debounceMs: 0 },
      },
    ]);
    const body = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<string, unknown>;
    expect(body.multiPush).toEqual({
      strategy: "coalesce_wait",
      debounceMs: 0,
      strategies: ["preempt", "coalesce_wait"],
      debounceMin: 0,
      debounceMax: 60_000,
      degraded: false,
    });

    for (const body of [
      JSON.stringify({ multiPush: { strategy: "immediate", debounceMs: 8000 } }),
      JSON.stringify({ multiPush: { strategy: "preempt", debounceMs: -1 } }),
      JSON.stringify({ multiPush: { strategy: "preempt", debounceMs: 60_001 } }),
      JSON.stringify({ multiPush: { strategy: "preempt", debounceMs: 2.5 } }),
      JSON.stringify({ multiPush: { strategy: "preempt", debounceMs: "8000" } }),
      JSON.stringify({ multiPush: { strategy: "preempt" } }),
      JSON.stringify({ multiPush: { debounceMs: 8000 } }),
      JSON.stringify({ multiPush: null }),
      JSON.stringify({ multiPush: "preempt" }),
      JSON.stringify({ concurrency: 8, multiPush: { strategy: "preempt", debounceMs: 8000 } }),
    ]) {
      const refused = await runtimeApi(db, { method: "PATCH", body });
      expect(refused.status, body).toBe(400);
      expect(await refused.json()).toHaveProperty("error");
    }
    expect(storedBudgets(db)).toEqual({
      "review.multi_push.strategy": "coalesce_wait",
      "review.multi_push.rapid_push_debounce_ms": "0",
    });
    expect(auditRows(db)).toHaveLength(1);
  });

  test("new groups keep operator auth, self-hosted 404 and write nothing for rejected callers", async () => {
    const { db } = fixture();
    for (const login of ["dana", null]) {
      expect(
        (
          await runtimeApi(db, {
            method: "PATCH",
            body: JSON.stringify({ workspaceConcurrency: { value: 16 } }),
            login,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await runtimeApi(db, {
            method: "PATCH",
            body: JSON.stringify({ multiPush: { strategy: "preempt", debounceMs: 8000 } }),
            login,
          })
        ).status,
      ).toBe(404);
    }
    expect((await runtimeApi(db, { method: "GET", mode: "self-hosted" })).status).toBe(404);
    expect(storedBudgets(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });
});

describe("PATCH /_internal_admin/api/runtime proAppLimit", () => {
  test("an absent row reads 5; a saved 8 reads back 8 with one audit row", async () => {
    const { db } = fixture();
    const before = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<string, unknown>;
    expect(before.proAppLimit).toEqual({ value: 5, min: 1, max: 100, degraded: false });

    const res = await runtimeApi(db, { method: "PATCH", body: JSON.stringify({ proAppLimit: 8 }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ proAppLimit: 8 });
    expect(storedProLimit(db)).toBe("8");

    const after = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<string, unknown>;
    expect(after.proAppLimit).toEqual({ value: 8, min: 1, max: 100, degraded: false });
    expect(auditRows(db)).toEqual([
      {
        action: "runtime.pro_app_limit.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: "platform.pro_app_limit",
      },
    ]);
    expect(auditDetails(db)).toEqual([{ before: null, after: 8 }]);
  });

  test("0, 101, 7.5 and a string are the same keyed 400 and write nothing", async () => {
    const { db } = fixture();
    for (const body of [
      JSON.stringify({ proAppLimit: 0 }),
      JSON.stringify({ proAppLimit: 101 }),
      JSON.stringify({ proAppLimit: 7.5 }),
      JSON.stringify({ proAppLimit: "8" }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(storedProLimit(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("a stored row that is not an integer reads the default 5 with degraded true", async () => {
    for (const stored of ["101", "", "abc"]) {
      const { db } = fixture();
      seed(
        db,
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.pro_app_limit', ?, ?, 'fixture')`,
        stored,
        new Date().toISOString(),
      );
      const body = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<string, unknown>;
      expect(body.proAppLimit, JSON.stringify(stored)).toEqual({
        value: 5,
        min: 1,
        max: 100,
        degraded: true,
      });
    }
  });

  test("a NULL value in a present row is degraded, an absent row is not", async () => {
    expect(await getProAppLimit(rowShape({ value: null }))).toEqual({
      value: 5,
      degraded: true,
      reason: "untrusted",
    });
    expect(await getProAppLimit(rowShape({ value: undefined }))).toEqual({
      value: 5,
      degraded: true,
      reason: "malformed",
    });
    expect(await getProAppLimit(rowShape(null))).toEqual({ value: 5, degraded: false });
  });

  test("a throwing settings read degrades the Pro cap and the operator read reports it", async () => {
    const { db } = fixture();
    expect(await getProAppLimit(throwingProLimitRead(db))).toEqual({
      value: 5,
      degraded: true,
      reason: "read-failed",
    });

    // The endpoint reads every setting in ONE statement: a fault there makes
    // every settings block unreadable, not the Pro cap alone.
    const brokenSnapshot = {
      ...db,
      prepare(query: string) {
        if (query.includes("review_runtime_settings")) {
          throw new Error("D1_ERROR: settings read failed");
        }
        return db.prepare(query);
      },
    } as unknown as TestD1;
    const body = (await (await runtimeApi(brokenSnapshot, { method: "GET" })).json()) as {
      proAppLimit: Record<string, unknown>;
      checkBudgets: Record<string, unknown>;
    };
    expect(body.proAppLimit).toEqual({ value: 5, min: 1, max: 100, degraded: true });
    expect(body.checkBudgets).toEqual({ ...DEFAULT_CHECK_BUDGETS, degraded: true });
  });
});

describe("PATCH /_internal_admin/api/runtime checkBudgets", () => {
  test("writes both rows with one audit row and reports the stored pair", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ checkBudgets: { terminalizeMs: 12_000, updateMs: 7_000 } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ checkBudgets: { terminalizeMs: 12_000, updateMs: 7_000 } });
    expect(storedBudgets(db)).toEqual({
      "review.check.terminalize_timeout_ms": "12000",
      "review.check.update_timeout_ms": "7000",
    });
    expect(auditRows(db)).toEqual([
      {
        action: "runtime.check_budgets.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: "review.check.budgets",
      },
    ]);
    const read = (await (await runtimeApi(db, { method: "GET" })).json()) as {
      checkBudgets: Record<string, unknown>;
    };
    expect(read.checkBudgets).toEqual({
      ...DEFAULT_CHECK_BUDGETS,
      terminalizeMs: 12_000,
      updateMs: 7_000,
    });
  });

  test("an out-of-range or malformed pair is a 400 that writes nothing", async () => {
    const { db } = fixture();
    for (const body of [
      JSON.stringify({ checkBudgets: { terminalizeMs: 999, updateMs: 5_000 } }),
      JSON.stringify({ checkBudgets: { terminalizeMs: 10_000, updateMs: 15_001 } }),
      JSON.stringify({ checkBudgets: { terminalizeMs: "10000", updateMs: 5_000 } }),
      JSON.stringify({ checkBudgets: { terminalizeMs: 10_000 } }),
      JSON.stringify({ checkBudgets: { terminalizeMs: 1_000, updateMs: 1_000 } }),
      JSON.stringify({ checkBudgets: null }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(storedBudgets(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });

  test("a body carrying both parameters is refused so neither half is written", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ concurrency: 8, checkBudgets: { terminalizeMs: 10_000, updateMs: 5_000 } }),
    });
    expect(res.status).toBe(400);
    expect(storedSystem(db)).toBeNull();
    expect(storedBudgets(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });
});

describe("PATCH /_internal_admin/api/runtime commentClaim", () => {
  test("writes all three rows with one audit row and reports the stored trio", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ commentClaim: { retryMs: 60_000, maxAttempts: 5, outboxCap: 10 } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      commentClaim: { retryMs: 60_000, maxAttempts: 5, outboxCap: 10 },
    });
    expect(storedBudgets(db)).toEqual({
      "review.comment_claim.retry_ms": "60000",
      "review.comment_claim.max_attempts": "5",
      "review.comment_claim.outbox_cap": "10",
    });
    expect(auditRows(db)).toEqual([
      {
        action: "runtime.comment_claim.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: "review.comment_claim.budgets",
      },
    ]);
    const read = (await (await runtimeApi(db, { method: "GET" })).json()) as {
      commentClaim: Record<string, unknown>;
    };
    expect(read.commentClaim).toEqual({
      ...DEFAULT_COMMENT_CLAIM,
      retryMs: 60_000,
      maxAttempts: 5,
      outboxCap: 10,
    });
  });

  test("an out-of-range or malformed trio is a 400 that writes nothing", async () => {
    const { db } = fixture();
    for (const body of [
      JSON.stringify({ commentClaim: { retryMs: 29_999, maxAttempts: 3, outboxCap: 20 } }),
      JSON.stringify({ commentClaim: { retryMs: 300_000, maxAttempts: 0, outboxCap: 20 } }),
      JSON.stringify({ commentClaim: { retryMs: 300_000, maxAttempts: 3, outboxCap: 101 } }),
      JSON.stringify({ commentClaim: { retryMs: "300000", maxAttempts: 3, outboxCap: 20 } }),
      JSON.stringify({ commentClaim: { retryMs: 300_000, maxAttempts: 3 } }),
      JSON.stringify({ commentClaim: null }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(storedBudgets(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });

  test("a body carrying the claim group plus any sibling parameter is refused whole", async () => {
    const { db } = fixture();
    for (const body of [
      JSON.stringify({
        concurrency: 8,
        commentClaim: { retryMs: 300_000, maxAttempts: 3, outboxCap: 20 },
      }),
      JSON.stringify({
        checkBudgets: { terminalizeMs: 10_000, updateMs: 5_000 },
        commentClaim: { retryMs: 300_000, maxAttempts: 3, outboxCap: 20 },
      }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
    }
    expect(storedSystem(db)).toBeNull();
    expect(storedBudgets(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });
});

describe("PATCH /_internal_admin/api/runtime seatSettings", () => {
  test("writes both rows with one audit row and reports the stored pair", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ seatSettings: { smallDiffMaxLines: 60, smallDiffSeats: 2 } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ seatSettings: { smallDiffMaxLines: 60, smallDiffSeats: 2 } });
    expect(storedBudgets(db)).toEqual({
      "review.seats.smallDiffMaxLines": "60",
      "review.seats.smallDiffSeats": "2",
    });
    expect(auditRows(db)).toEqual([
      {
        action: "runtime.seat_settings.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: "review.seats",
      },
    ]);
    const read = (await (await runtimeApi(db, { method: "GET" })).json()) as {
      seatSettings: Record<string, unknown>;
    };
    expect(read.seatSettings).toEqual({
      ...DEFAULT_SEAT_SETTINGS,
      smallDiffMaxLines: 60,
      smallDiffSeats: 2,
    });
  });

  test("an out-of-range or malformed pair is a 400 that writes nothing", async () => {
    const { db } = fixture();
    for (const body of [
      JSON.stringify({ seatSettings: { smallDiffMaxLines: 0, smallDiffSeats: 1 } }),
      JSON.stringify({ seatSettings: { smallDiffMaxLines: 20_001, smallDiffSeats: 1 } }),
      JSON.stringify({ seatSettings: { smallDiffMaxLines: 120, smallDiffSeats: 0 } }),
      JSON.stringify({ seatSettings: { smallDiffMaxLines: 120, smallDiffSeats: 3 } }),
      JSON.stringify({ seatSettings: { smallDiffMaxLines: "60", smallDiffSeats: 2 } }),
      JSON.stringify({ seatSettings: { smallDiffMaxLines: 60 } }),
      JSON.stringify({ seatSettings: null }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(storedBudgets(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });

  test("a body carrying seatSettings plus any sibling parameter is refused whole", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({
        concurrency: 8,
        seatSettings: { smallDiffMaxLines: 60, smallDiffSeats: 1 },
      }),
    });
    expect(res.status).toBe(400);
    expect(storedSystem(db)).toBeNull();
    expect(storedBudgets(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });
});

describe("PATCH /_internal_admin/api/runtime sweep", () => {
  test("one operator save persists all overrides and records the before/after audit", async () => {
    const { db } = fixture();
    for (const values of [DEFAULT_SWEEP.values, SWEEP_OVERRIDES]) {
      const response = await runtimeApi(db, { method: "PATCH", body: JSON.stringify({ sweep: values }) });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ sweep: values });
    }
    const response = await runtimeApi(db, { method: "GET" });
    expect(await response.json()).toHaveProperty("sweep", { ...DEFAULT_SWEEP, values: SWEEP_OVERRIDES });
    expect(storedBudgets(db)).toEqual({
      "platform.sweep.failure_threshold": "4",
      "platform.sweep.window_hours": "12",
      "platform.sweep.webhook_timeout_ms": "1200",
      "platform.sweep.retention_days": "60",
      "platform.sweep.retention_cap": "200",
      "platform.sweep.invite_lapse_cap": "250",
      "platform.sweep.pull_request_retention_days": "45",
      "platform.sweep.pull_request_retention_cap": "150",
      "platform.sweep.inflight_prune_cap": "25",
      "platform.sweep.attempt_log_retention_days": "14",
      "platform.sweep.gate_secrets_retention_cap": "250",
    });
    const rows = db.raw.query(
      "SELECT actor_login, detail_json FROM platform_audit_events WHERE action = 'platform.sweep.set' ORDER BY rowid",
    ).all() as Array<{ actor_login: string; detail_json: string }>;
    expect(rows).toHaveLength(2);
    expect(rows[1]?.actor_login).toBe(OPERATOR);
    expect(JSON.parse(rows[1]!.detail_json)).toEqual({ before: DEFAULT_SWEEP.values, after: SWEEP_OVERRIDES });
  });

  test("GET marks invalid sweep settings degraded and names the invalid fields without internal diagnostics", async () => {
    const { db } = fixture();
    const now = new Date().toISOString();
    for (const [key, value] of [
      ["platform.sweep.window_hours", "48"],
      ["platform.sweep.retention_days", "invalid"],
      ["platform.sweep.retention_cap", "200"],
    ] as const) {
      seed(db, "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)", key, value, now);
    }
    const response = await runtimeApi(db, { method: "GET" });
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty("sweep", {
      ...DEFAULT_SWEEP,
      values: { ...DEFAULT_SWEEP.values, windowHours: 48, retentionCap: 200 },
      degraded: true,
      invalid: ["retentionDays"],
    });
  });

  test("non-operators, invalid values and mixed writes cannot change any row", async () => {
    const { db } = fixture();
    const body = JSON.stringify({ sweep: SWEEP_OVERRIDES });
    expect((await runtimeApi(db, { method: "PATCH", body, login: "dana" })).status).toBe(404);
    for (const input of [
      { sweep: { ...SWEEP_OVERRIDES, retentionCap: 501 } },
      { sweep: { ...SWEEP_OVERRIDES, inviteLapseCap: 501 } },
      { sweep: { ...SWEEP_OVERRIDES, pullRequestRetentionDays: 0 } },
      { sweep: { ...SWEEP_OVERRIDES, pullRequestRetentionDays: 366 } },
      { sweep: { ...SWEEP_OVERRIDES, pullRequestRetentionCap: 0 } },
      { sweep: { ...SWEEP_OVERRIDES, pullRequestRetentionCap: 501 } },
      { sweep: { ...SWEEP_OVERRIDES, inflightPruneCap: 0 } },
      { sweep: { ...SWEEP_OVERRIDES, inflightPruneCap: 501 } },
      { sweep: { ...SWEEP_OVERRIDES, attemptLogRetentionDays: 0 } },
      { sweep: { ...SWEEP_OVERRIDES, attemptLogRetentionDays: 366 } },
      { sweep: { ...SWEEP_OVERRIDES, gateSecretsRetentionCap: 0 } },
      { sweep: { ...SWEEP_OVERRIDES, gateSecretsRetentionCap: 501 } },
      { sweep: { ...SWEEP_OVERRIDES, windowHours: "12" } },
      { sweep: { ...SWEEP_OVERRIDES, webhookTimeoutMs: 1_200.5 } },
      { sweep: { windowHours: 6 } },
      { ciStatusTimeout: 3_000 },
      { ciStatusTimeout: { value: 499 } },
      { ciStatusTimeout: { value: 15_001 } },
      { ciStatusTimeout: { value: "3000" } },
      { ciStatusTimeout: { value: 3_000 }, sweep: SWEEP_OVERRIDES },
      { sweep: SWEEP_OVERRIDES, concurrency: 8 },
    ]) {
      expect((await runtimeApi(db, { method: "PATCH", body: JSON.stringify(input) })).status).toBe(400);
    }
    expect(storedBudgets(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });
});

describe("PATCH /_internal_admin/api/runtime reviewLevel", () => {
  test("writes the row with one audit row and reports the stored level", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ reviewLevel: { value: "deep" } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reviewLevel: { value: "deep" } });
    expect(storedLevel(db)).toBe("deep");
    expect(auditRows(db)).toEqual([
      {
        action: "runtime.review_level.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: "review.level.default",
      },
    ]);
    const read = (await (await runtimeApi(db, { method: "GET" })).json()) as {
      reviewLevel: Record<string, unknown>;
    };
    expect(read.reviewLevel).toEqual({ ...DEFAULT_REVIEW_LEVEL, value: "deep" });
  });

  test("the group the GET reports is a valid save body", async () => {
    const { db } = fixture();
    const read = (await (await runtimeApi(db, { method: "GET" })).json()) as {
      reviewLevel: Record<string, unknown>;
    };
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ reviewLevel: { ...read.reviewLevel, value: "quick" } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reviewLevel: { value: "quick" } });
    expect(storedLevel(db)).toBe("quick");
    const again = (await (await runtimeApi(db, { method: "GET" })).json()) as {
      reviewLevel: Record<string, unknown>;
    };
    expect(again.reviewLevel).toEqual({ ...DEFAULT_REVIEW_LEVEL, value: "quick" });
  });

  test("an off-vocabulary or malformed value is a 400 that writes nothing", async () => {
    const { db } = fixture();
    for (const body of [
      JSON.stringify({ reviewLevel: { value: "turbo" } }),
      JSON.stringify({ reviewLevel: { value: "QUICK" } }),
      JSON.stringify({ reviewLevel: { value: 5 } }),
      JSON.stringify({ reviewLevel: { value: "" } }),
      JSON.stringify({ reviewLevel: "deep" }),
      JSON.stringify({ reviewLevel: {} }),
      JSON.stringify({ reviewLevel: null }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(storedLevel(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("a body carrying both parameters is refused so neither half is written", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ concurrency: 8, reviewLevel: { value: "quick" } }),
    });
    expect(res.status).toBe(400);
    expect(storedSystem(db)).toBeNull();
    expect(storedLevel(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });
});

describe("PATCH /_internal_admin/api/runtime routeWorkflow", () => {
  test("the write path is removed: every shape refuses, GET still reports the gate", async () => {
    const { db } = fixture();
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)",
      "review.route.workflow",
      "on",
      new Date().toISOString(),
    );
    for (const body of [
      JSON.stringify({ routeWorkflow: { value: "on" } }),
      JSON.stringify({ routeWorkflow: { value: "off" } }),
      JSON.stringify({ routeWorkflow: { value: "ON" } }),
      JSON.stringify({ routeWorkflow: "on" }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      const error = ((await res.json()) as { error?: string }).error ?? "";
      expect(error, body).toContain("routeWorkflow");
      expect(error, body).toContain("deploy pipeline");
    }
    const mixed = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ routeWorkflow: "on", concurrency: 5 }),
    });
    expect(mixed.status).toBe(400);
    expect(storedSystem(db)).toBeNull();
    expect(storedRouteWorkflow(db)).toBe("on");
    expect(auditRows(db)).toEqual([]);
    expect(await getReviewRouteWorkflowGate(db)).toEqual({
      mode: "on",
      saved: true,
      degraded: false,
    });
    const read = (await (await runtimeApi(db, { method: "GET" })).json()) as {
      routeWorkflow: Record<string, unknown>;
    };
    expect(read.routeWorkflow).toEqual({ mode: "on", saved: true, degraded: false });
  });

  test("a hand-edited row is reported untrusted with its raw value", async () => {
    const { db } = fixture();
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)",
      "review.route.workflow",
      "ON",
      new Date().toISOString(),
    );
    const read = (await (await runtimeApi(db, { method: "GET" })).json()) as {
      routeWorkflow: Record<string, unknown>;
    };
    expect(read.routeWorkflow).toEqual({
      mode: "off",
      saved: false,
      degraded: true,
      reason: "untrusted",
      rejected: '"ON"',
    });
  });
});

describe("PATCH /_internal_admin/api/runtime recheckAssignment", () => {
  test("writes the row with one audit row and reports the stored value", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ recheckAssignment: { maxBytes: 131_072 } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ recheckAssignment: { maxBytes: 131_072 } });
    expect(storedRecheckBudget(db)).toBe("131072");
    expect(auditRows(db)).toEqual([
      {
        action: "runtime.recheck_assignment.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: "review.recheck.assignment_max_bytes",
      },
    ]);
    const read = (await (await runtimeApi(db, { method: "GET" })).json()) as {
      recheckAssignment: Record<string, unknown>;
    };
    expect(read.recheckAssignment).toEqual({
      ...DEFAULT_RECHECK_ASSIGNMENT,
      maxBytes: 131_072,
    });
  });

  test("an out-of-range or malformed value is a 400 that writes nothing", async () => {
    const { db } = fixture();
    for (const body of [
      JSON.stringify({ recheckAssignment: { maxBytes: 8_191 } }),
      JSON.stringify({ recheckAssignment: { maxBytes: 262_145 } }),
      JSON.stringify({ recheckAssignment: { maxBytes: 65_536.5 } }),
      JSON.stringify({ recheckAssignment: { maxBytes: "65536" } }),
      JSON.stringify({ recheckAssignment: {} }),
      JSON.stringify({ recheckAssignment: null }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(storedRecheckBudget(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });
});

describe("PATCH /_internal_admin/api/runtime maintenance", () => {
  test("enabling writes the three rows, reports the new state and audits once", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ maintenance: { enabled: true, reason: "repository backfill" } }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      maintenance: { enabled: boolean; reason: string | null; since: string };
    };
    expect(body.maintenance.enabled).toBe(true);
    expect(body.maintenance.reason).toBe("repository backfill");
    expect(body.maintenance.since).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);

    expect(storedBudgets(db)).toEqual({
      "platform.maintenance.enabled": "1",
      "platform.maintenance.reason": "repository backfill",
      "platform.maintenance.since": body.maintenance.since,
    });
    expect(auditRows(db)).toEqual([
      {
        action: "platform.maintenance.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: "platform.maintenance",
      },
    ]);
    const audit = db.raw
      .prepare("SELECT detail_json FROM platform_audit_events")
      .get() as { detail_json: string };
    expect(JSON.parse(audit.detail_json)).toEqual({
      before: { enabled: false, reason: null, since: null },
      after: { enabled: true, reason: "repository backfill", since: body.maintenance.since },
    });
  });

  test("disabling clears the reason and the start time", async () => {
    const { db } = fixture();
    await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ maintenance: { enabled: true, reason: "backfill" } }),
    });
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ maintenance: { enabled: false } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      maintenance: { enabled: false, reason: null, since: null, unreadable: false },
    });
    expect(storedBudgets(db)).toEqual({ "platform.maintenance.enabled": "0" });
    expect(auditRows(db)).toHaveLength(2);
  });

  test("GET reports the window it stored, so the console states what the gate does", async () => {
    const { db } = fixture();
    const patch = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ maintenance: { enabled: true, reason: "backfill" } }),
    });
    const saved = (await patch.json()) as { maintenance: { since: string } };
    const body = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<string, unknown>;
    expect(body.maintenance).toEqual({
      enabled: true,
      reason: "backfill",
      since: saved.maintenance.since,
      unreadable: false,
    });
  });

  test("a malformed body is a 400 that writes nothing", async () => {
    const { db } = fixture();
    for (const body of [
      JSON.stringify({ maintenance: {} }),
      JSON.stringify({ maintenance: null }),
      JSON.stringify({ maintenance: "on" }),
      JSON.stringify({ maintenance: { enabled: "true" } }),
      JSON.stringify({ maintenance: { enabled: 1 } }),
      JSON.stringify({ maintenance: { enabled: true, reason: 5 } }),
      JSON.stringify({ concurrency: 8, maintenance: { enabled: true } }),
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body });
      expect(res.status, body).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(storedBudgets(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });
});

describe("PATCH /_internal_admin/api/runtime reconcile", () => {
  test("accepts exact timeout minima and refuses lower values without changing saved settings", async () => {
    const { db } = fixture();
    const fields = ["lifecycleRunBudgetMs", "lifecyclePerRequestMs", "checkRunBudgetMs", "checkPerRequestMs"] as const;
    const values = { ...RECONCILE_DEFAULTS };
    for (const field of fields) values[field] = RECONCILE_LIMITS[field].min;
    const save = (reconcile: typeof values) => runtimeApi(db, { method: "PATCH", body: JSON.stringify({ reconcile }) });
    expect((await save(values)).status).toBe(200);
    for (const field of fields) {
      const response = await save({ ...values, [field]: values[field] - 1 });
      expect(response.status).toBe(400);
      expect((await response.json() as { error: string }).error).toContain(`reconcile.${field} must be an integer in ${RECONCILE_LIMITS[field].min}..`);
    }
    expect(auditRows(db)).toHaveLength(1);
    expect(await (await runtimeApi(db, { method: "GET" })).json()).toHaveProperty("reconcile", {
      values, limits: RECONCILE_LIMITS, degraded: false,
    });
  });

  test("rejects request budgets that cannot admit a cold recovery row", async () => {
    const { db } = fixture();
    for (const budgets of [
      { checkMaxRequests: 1, checkRowMaxRequests: 1 },
      { lifecycleMaxRequests: 1, lifecyclePublicationLaneMaxRequests: 1, lifecycleThreadOperationRequests: 1 },
    ]) {
      const response = await runtimeApi(db, {
        method: "PATCH",
        body: JSON.stringify({ reconcile: { ...RECONCILE_DEFAULTS, ...budgets } }),
      });
      expect(response.status).toBe(400);
    }
    expect(auditRows(db)).toEqual([]);
  });

  test("accepts request minima and refuses each smaller allowance without another audit", async () => {
    const { db } = fixture();
    const fields = ["checkMaxRequests", "checkRowMaxRequests", "lifecycleMaxRequests", "lifecyclePublicationLaneMaxRequests", "lifecycleThreadOperationRequests"] as const;
    const values = { ...RECONCILE_DEFAULTS };
    for (const field of fields) values[field] = RECONCILE_LIMITS[field].min;
    const save = (reconcile: typeof values) => runtimeApi(db, { method: "PATCH", body: JSON.stringify({ reconcile }) });
    expect((await save(values)).status).toBe(200);
    for (const field of fields) {
      const response = await save({ ...values, [field]: values[field] - 1 });
      expect(response.status).toBe(400);
      expect((await response.json() as { error: string }).error).toContain(`reconcile.${field}`);
    }
    expect(auditRows(db)).toHaveLength(1);
    expect(await (await runtimeApi(db, { method: "GET" })).json()).toHaveProperty("reconcile", {
      values, limits: RECONCILE_LIMITS, degraded: false,
    });
  });

  test("saves overrides with an atomic before/after audit and reads them back", async () => {
    const { db } = fixture();
    const values = { ...RECONCILE_DEFAULTS, checkSelectLimit: 1, lifecycleMaxAttempts: 2 };
    for (const input of [RECONCILE_DEFAULTS, values]) {
      const response = await runtimeApi(db, { method: "PATCH", body: JSON.stringify({ reconcile: input }) });
      expect(response.status).toBe(200);
    }
    expect(await (await runtimeApi(db, { method: "GET" })).json()).toHaveProperty("reconcile", {
      values, limits: RECONCILE_LIMITS, degraded: false,
    });
    const rows = db.raw.query("SELECT actor_login, detail_json FROM platform_audit_events WHERE action = 'platform.reconcile.set' ORDER BY rowid").all() as Array<{ actor_login: string; detail_json: string }>;
    expect(rows).toHaveLength(2);
    expect(rows[1]!.actor_login).toBe(OPERATOR);
    expect(JSON.parse(rows[1]!.detail_json)).toEqual({ before: RECONCILE_DEFAULTS, after: values });
  });

  test("refuses non-operators, every hard ceiling, non-integers and cross-field violations without writes", async () => {
    const { db } = fixture();
    const save = (values: unknown, login?: string) => runtimeApi(db, { method: "PATCH", body: JSON.stringify({ reconcile: values }), login });
    expect((await save(RECONCILE_DEFAULTS, "dana")).status).toBe(404);
    for (const [field, limit] of Object.entries(RECONCILE_LIMITS)) {
      for (const invalid of [limit.max + 1, limit.min - 1, 1.5, "2"]) {
        expect((await save({ ...RECONCILE_DEFAULTS, [field]: invalid })).status).toBe(400);
      }
    }
    for (const fields of [
      { lifecycleRunBudgetMs: 1 }, { checkRunBudgetMs: 1 },
      { lifecycleMaxRequests: 1 }, { checkMaxRequests: 1 },
      { lifecyclePublicationLaneMaxRequests: 81 }, { lifecycleThreadOperationRequests: 81 },
      { lifecycleMaxRequests: 80, lifecyclePublicationLaneMaxRequests: 70, lifecycleThreadOperationRequests: 15 },
    ]) expect((await save({ ...RECONCILE_DEFAULTS, ...fields })).status).toBe(400);
    expect((await save({})).status).toBe(400);
    expect(storedBudgets(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });
});

describe("PATCH /_internal_admin/api/runtime billingLowBalanceWarnPercent", () => {
  test("the absent row reports the 80 percent default and the 1..99 bounds", async () => {
    const { db } = fixture();
    const body = (await (await runtimeApi(db, { method: "GET" })).json()) as Record<string, unknown>;
    expect(body.billingLowBalanceWarnPercent).toEqual(DEFAULT_BILLING_LOW_BALANCE);
  });

  test("a stored in-range row reads back; malformed and out-of-range rows degrade to the default", async () => {
    const stored = fixture().db;
    seed(
      stored,
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)",
      "billing.low_balance_warn_percent",
      "65",
      new Date().toISOString(),
    );
    const storedBody = (await (await runtimeApi(stored, { method: "GET" })).json()) as Record<
      string,
      unknown
    >;
    expect(storedBody.billingLowBalanceWarnPercent).toEqual({
      percent: 65,
      min: 1,
      max: 99,
      degraded: false,
    });

    for (const bad of ["abc", "0", "100", "7.5"]) {
      const degraded = fixture().db;
      seed(
        degraded,
        "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)",
        "billing.low_balance_warn_percent",
        bad,
        new Date().toISOString(),
      );
      const body = (await (await runtimeApi(degraded, { method: "GET" })).json()) as Record<
        string,
        unknown
      >;
      expect(body.billingLowBalanceWarnPercent, bad).toEqual({
        ...DEFAULT_BILLING_LOW_BALANCE,
        degraded: true,
      });
    }
  });

  test("one accepted value stores, echoes and audits exactly one setting", async () => {
    const { db } = fixture();
    const res = await runtimeApi(db, {
      method: "PATCH",
      body: JSON.stringify({ billingLowBalanceWarnPercent: 60 }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ billingLowBalanceWarnPercent: 60 });
    expect(
      db.raw
        .query("SELECT value FROM review_runtime_settings WHERE key = 'billing.low_balance_warn_percent'")
        .get(),
    ).toEqual({ value: "60" });
    expect(auditRows(db)).toEqual([
      {
        action: "runtime.billing_low_balance_warn_percent.set",
        actor_login: OPERATOR,
        target_type: "runtime",
        target_id: "billing.low_balance_warn_percent",
      },
    ]);
    expect(auditDetails(db)).toEqual([{ before: null, after: 60 }]);
  });

  test("out-of-range or non-integer values are 400 and write nothing", async () => {
    const { db } = fixture();
    for (const value of [0, 100, 1.5, "80", null]) {
      const res = await runtimeApi(db, {
        method: "PATCH",
        body: JSON.stringify({ billingLowBalanceWarnPercent: value }),
      });
      expect(res.status, JSON.stringify(value)).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(
      db.raw
        .query("SELECT COUNT(*) AS n FROM review_runtime_settings WHERE key = 'billing.low_balance_warn_percent'")
        .get(),
    ).toEqual({ n: 0 });
    expect(auditRows(db)).toEqual([]);
  });

  test("the route refuses a body carrying a second setting beside the threshold", async () => {
    const { db } = fixture();
    for (const body of [
      { billingLowBalanceWarnPercent: 70, concurrency: 40 },
      { billingLowBalanceWarnPercent: 70, billingPastDueGraceHours: 24 },
    ]) {
      const res = await runtimeApi(db, { method: "PATCH", body: JSON.stringify(body) });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("exactly one");
    }
    expect(auditRows(db)).toEqual([]);
  });
});
