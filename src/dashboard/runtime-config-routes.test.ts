import { RECONCILE_DEFAULTS, RECONCILE_LIMITS } from "../contracts/reconcile-settings";
import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "./session";
import type { Env } from "../worker/env";
import { createMigratedTestD1, type TestD1 } from "../../tests/store/helpers";
import { withSpaAssets } from "../../tests/helpers/spa";
import { t } from "../i18n";
import { SWEEP_LIMITS, getProAppLimit, getReviewRouteWorkflowGate } from "./runtime-config-store";
import { QUEUE_MAX_ATTEMPTS } from "../store/failure-store";
import { WORKFLOW_INPUT_MAX_BYTES } from "../review-budget";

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

function storedWorkspace(db: TestD1): number | null {
  const row = db.raw
    .prepare("SELECT max_concurrent_reviews AS value FROM workspaces WHERE id = 'ws-acme'")
    .get() as { value: number | null } | null;
  return row?.value ?? null;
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

function seedSystemCap(db: TestD1, value: number): void {
  seed(
    db,
    `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
     VALUES ('review.concurrency.system', ?, ?, 'fixture')`,
    String(value),
    new Date().toISOString(),
  );
}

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

const DEFAULT_PRO_APP_LIMIT = { value: 5, min: 1, max: 100, degraded: false };
const DEFAULT_BILLING_GRACE = { hours: 72, min: 1, max: 720, degraded: false };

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

async function putConcurrency(
  db: TestD1,
  ref: string,
  login: string | null,
  body: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (login !== null) headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/concurrency`, {
      method: "PUT",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    withSpaAssets(envFor(db)),
  );
}

async function getConcurrency(db: TestD1, ref: string, login: string | null): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (login !== null) headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/concurrency`, { headers }),
    withSpaAssets(envFor(db)),
  );
}

async function putCheckMinScore(
  db: TestD1,
  ref: string,
  login: string | null,
  body: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (login !== null) headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/check-min-score`, {
      method: "PUT",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    withSpaAssets(envFor(db)),
  );
}

async function getCheckMinScore(db: TestD1, ref: string, login: string | null): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (login !== null) headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/check-min-score`, { headers }),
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

describe("PUT /dashboard/<ref>/api/settings/concurrency", () => {
  test("the owner and an admin both write the value; the row and one audit row land", async () => {
    const { db } = fixture();
    for (const [login, value] of [
      ["dana", 8],
      ["erin", 12],
    ] as const) {
      const res = await putConcurrency(db, "ws-acme", login, { concurrency: value });
      expect(res.status, login).toBe(200);
      expect(await res.json()).toEqual({ concurrency: value });
      expect(storedWorkspace(db)).toBe(value);
    }
    expect(auditRows(db)).toEqual([
      { action: "workspace.concurrency.set", actor_login: "dana", target_type: "workspace", target_id: "ws-acme" },
      { action: "workspace.concurrency.set", actor_login: "erin", target_type: "workspace", target_id: "ws-acme" },
    ]);
  });

  test("a plain member, an outsider and an unknown ref all answer the same 404", async () => {
    const { db } = fixture();
    const member = await putConcurrency(db, "ws-acme", "frank", { concurrency: 4 });
    expect(member.status).toBe(404);
    const anonymous = await putConcurrency(db, "ws-acme", null, { concurrency: 4 });
    expect(anonymous.status).toBe(302);
    expect((await putConcurrency(db, "ws-missing", "erin", { concurrency: 4 })).status).toBe(404);
    expect(storedWorkspace(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("a value above the system quota is still accepted, with no system data exposed", async () => {
    const { db } = fixture();
    seedSystemCap(db, 8);
    const res = await putConcurrency(db, "ws-acme", "dana", { concurrency: 20 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ concurrency: 20 });
    expect(storedWorkspace(db)).toBe(20);
  });

  test("a corrupt platform row degrades the admin face but not the tenant's own value", async () => {
    const { db } = fixture();
    seed(db, "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)",
      "review.concurrency.system", "not-a-number", new Date().toISOString());
    expect(await (await getConcurrency(db, "ws-acme", "dana")).json()).toEqual({
      concurrency: 32,
      min: 1,
      max: 32,
      degraded: false,
    });
    expect(await (await runtimeApi(db, { method: "GET" })).json()).toEqual({
      concurrency: 1,
      min: 1,
      max: 256,
      degraded: true,
      officialWorkspaceId: null,
      proAppLimit: DEFAULT_PRO_APP_LIMIT,
      billingPastDueGraceHours: DEFAULT_BILLING_GRACE,
      checkBudgets: DEFAULT_CHECK_BUDGETS,
      commentClaim: DEFAULT_COMMENT_CLAIM,
      sweep: DEFAULT_SWEEP,
      reconcile: { values: RECONCILE_DEFAULTS, limits: RECONCILE_LIMITS, degraded: false },
      reviewLevel: DEFAULT_REVIEW_LEVEL,
      recheckAssignment: DEFAULT_RECHECK_ASSIGNMENT,
      attemptCap: DEFAULT_ATTEMPT_CAP,
      seatSettings: DEFAULT_SEAT_SETTINGS,
      routeWorkflow: DEFAULT_ROUTE_WORKFLOW,
      reviewsRunning: DEFAULT_REVIEWS_RUNNING,
      lostReplySettle: DEFAULT_LOST_REPLY_SETTLE,
      admissionDrops24h: DEFAULT_ADMISSION_DROPS,
      githubRateLimited24h: 0,
      queue: DEFAULT_QUEUE,
      maintenance: DEFAULT_MAINTENANCE,
    });
  });

  test("a corrupt workspace column degrades the tenant read, not a normal number", async () => {
    const { db } = fixture();
    seed(db, "UPDATE workspaces SET max_concurrent_reviews = 'abc' WHERE id = ?", "ws-acme");
    expect(await (await getConcurrency(db, "ws-acme", "dana")).json()).toEqual({
      concurrency: 1,
      min: 1,
      max: 32,
      degraded: true,
    });
  });

  test("an out-of-range, non-integer or non-numeric value is a keyed 400", async () => {
    const { db } = fixture();
    for (const body of [
      { concurrency: 0 },
      { concurrency: 33 },
      { concurrency: 2.5 },
      { concurrency: "8" },
      { concurrency: null },
      {},
      "not json",
    ]) {
      const res = await putConcurrency(db, "ws-acme", "dana", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toMatchObject({ key: "settings.error.concurrencyInvalid" });
    }
    expect(storedWorkspace(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("GET reports only the workspace value and its own range to a manager", async () => {
    const { db } = fixture();
    seedSystemCap(db, 20);
    await putConcurrency(db, "ws-acme", "dana", { concurrency: 8 });
    for (const login of ["dana", "erin"]) {
      const res = await getConcurrency(db, "ws-acme", login);
      expect(res.status, login).toBe(200);
      expect(await res.json()).toEqual({
        concurrency: 8,
        min: 1,
        max: 32,
        degraded: false,
      });
    }
  });

  test("GET answers the documented default before any write, and the 404 for a member", async () => {
    const { db } = fixture();
    expect(await (await getConcurrency(db, "ws-acme", "dana")).json()).toEqual({
      concurrency: 32,
      min: 1,
      max: 32,
      degraded: false,
    });
    expect((await getConcurrency(db, "ws-acme", "frank")).status).toBe(404);
  });

});

async function reviewInputApi(
  db: TestD1,
  method: "GET" | "PUT",
  ref: string,
  login: string | null,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method === "PUT") headers["Content-Type"] = "application/json";
  if (login !== null) headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/review-input-max-bytes`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }),
    withSpaAssets(envFor(db)),
  );
}

function storedAdoptionInputBound(db: TestD1): number | null {
  const row = db.raw
    .prepare("SELECT adoption_input_max_bytes AS value FROM workspaces WHERE id = 'ws-acme'")
    .get() as { value: number | null } | null;
  return row?.value ?? null;
}

describe("GET/PUT /dashboard/<ref>/api/settings/review-input-max-bytes", () => {
  test("GET answers the platform ceiling before any write; owner and admin writes store and audit", async () => {
    const { db } = fixture();
    expect(await (await reviewInputApi(db, "GET", "ws-acme", "dana")).json()).toEqual({
      max_bytes: WORKFLOW_INPUT_MAX_BYTES,
      min: 1,
      max: WORKFLOW_INPUT_MAX_BYTES,
      degraded: false,
    });
    for (const [login, maxBytes] of [
      ["dana", 262_144],
      ["erin", WORKFLOW_INPUT_MAX_BYTES],
    ] as const) {
      const res = await reviewInputApi(db, "PUT", "ws-acme", login, { max_bytes: maxBytes });
      expect(res.status, login).toBe(200);
      expect(await res.json()).toEqual({ max_bytes: maxBytes });
      expect(storedAdoptionInputBound(db)).toBe(maxBytes);
    }
    expect(auditRows(db)).toEqual([
      { action: "workspace.adoption_input_max_bytes.set", actor_login: "dana", target_type: "workspace", target_id: "ws-acme" },
      { action: "workspace.adoption_input_max_bytes.set", actor_login: "erin", target_type: "workspace", target_id: "ws-acme" },
    ]);
  });

  test("member, foreign and deleted workspaces get the same denial shape as concurrency", async () => {
    const { db } = fixture();
    expect((await reviewInputApi(db, "GET", "ws-acme", "frank")).status).toBe(404);
    expect((await reviewInputApi(db, "PUT", "ws-acme", "frank", { max_bytes: 1024 })).status).toBe(404);
    expect((await reviewInputApi(db, "GET", "ws-missing", "erin")).status).toBe(404);
    expect((await reviewInputApi(db, "PUT", "ws-missing", "erin", { max_bytes: 1024 })).status).toBe(404);
    seed(db, "UPDATE workspaces SET deleted_at = ? WHERE id = 'ws-acme'", new Date().toISOString());
    expect((await reviewInputApi(db, "GET", "ws-acme", "dana")).status).toBe(404);
    expect((await reviewInputApi(db, "PUT", "ws-acme", "dana", { max_bytes: 1024 })).status).toBe(404);
    expect((await reviewInputApi(db, "PUT", "ws-acme", null, { max_bytes: 1024 })).status).toBe(302);
    expect(auditRows(db)).toEqual([]);
  });

  test("malformed or out-of-range bodies get a keyed 400 with min/max and leave stored state unchanged", async () => {
    const { db } = fixture();
    await reviewInputApi(db, "PUT", "ws-acme", "dana", { max_bytes: 65_536 });
    for (const body of [
      { max_bytes: 0 },
      { max_bytes: WORKFLOW_INPUT_MAX_BYTES + 1 },
      { max_bytes: 2.5 },
      { max_bytes: "65536" },
      { max_bytes: null },
      {},
      "not json",
    ]) {
      const res = await reviewInputApi(db, "PUT", "ws-acme", "dana", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({
        key: "settings.error.reviewInputMaxBytesInvalid",
        message: t("en", "settings.error.reviewInputMaxBytesInvalid", { min: 1, max: WORKFLOW_INPUT_MAX_BYTES }),
        params: { min: 1, max: WORKFLOW_INPUT_MAX_BYTES },
      });
      expect(storedAdoptionInputBound(db)).toBe(65_536);
    }
    expect(auditRows(db)).toHaveLength(1);
  });

  test("a failed workspace read degrades the route answer to the platform ceiling", async () => {
    const { db } = fixture();
    const failingDb: TestD1 = {
      ...db,
      prepare(query: string) {
        const stmt = db.prepare(query);
        if (!query.includes("SELECT adoption_input_max_bytes AS value")) return stmt;
        return {
          ...stmt,
          bind() {
            return this;
          },
          first: () => Promise.reject(new Error("D1_ERROR: read failed")),
        };
      },
    };
    expect(await (await reviewInputApi(failingDb, "GET", "ws-acme", "erin")).json()).toEqual({
      max_bytes: WORKFLOW_INPUT_MAX_BYTES,
      min: 1,
      max: WORKFLOW_INPUT_MAX_BYTES,
      degraded: true,
    });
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
      officialWorkspaceId: null,
      proAppLimit: DEFAULT_PRO_APP_LIMIT,
      billingPastDueGraceHours: DEFAULT_BILLING_GRACE,
      checkBudgets: DEFAULT_CHECK_BUDGETS,
      commentClaim: DEFAULT_COMMENT_CLAIM,
      sweep: DEFAULT_SWEEP,
      reconcile: { values: RECONCILE_DEFAULTS, limits: RECONCILE_LIMITS, degraded: false },
      reviewLevel: DEFAULT_REVIEW_LEVEL,
      recheckAssignment: DEFAULT_RECHECK_ASSIGNMENT,
      attemptCap: DEFAULT_ATTEMPT_CAP,
      seatSettings: DEFAULT_SEAT_SETTINGS,
      routeWorkflow: DEFAULT_ROUTE_WORKFLOW,
      reviewsRunning: DEFAULT_REVIEWS_RUNNING,
      lostReplySettle: DEFAULT_LOST_REPLY_SETTLE,
      admissionDrops24h: DEFAULT_ADMISSION_DROPS,
      githubRateLimited24h: 0,
      queue: DEFAULT_QUEUE,
      maintenance: DEFAULT_MAINTENANCE,
    });
    await runtimeApi(db, { method: "PATCH", body: JSON.stringify({ concurrency: 5 }) });
    expect(await (await runtimeApi(db, { method: "GET" })).json()).toEqual({
      concurrency: 5,
      min: 1,
      max: 256,
      degraded: false,
      officialWorkspaceId: null,
      proAppLimit: DEFAULT_PRO_APP_LIMIT,
      billingPastDueGraceHours: DEFAULT_BILLING_GRACE,
      checkBudgets: DEFAULT_CHECK_BUDGETS,
      commentClaim: DEFAULT_COMMENT_CLAIM,
      sweep: DEFAULT_SWEEP,
      reconcile: { values: RECONCILE_DEFAULTS, limits: RECONCILE_LIMITS, degraded: false },
      reviewLevel: DEFAULT_REVIEW_LEVEL,
      recheckAssignment: DEFAULT_RECHECK_ASSIGNMENT,
      attemptCap: DEFAULT_ATTEMPT_CAP,
      seatSettings: DEFAULT_SEAT_SETTINGS,
      routeWorkflow: DEFAULT_ROUTE_WORKFLOW,
      reviewsRunning: DEFAULT_REVIEWS_RUNNING,
      lostReplySettle: DEFAULT_LOST_REPLY_SETTLE,
      admissionDrops24h: DEFAULT_ADMISSION_DROPS,
      githubRateLimited24h: 0,
      queue: DEFAULT_QUEUE,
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
      { sweep: { ...SWEEP_OVERRIDES, windowHours: "12" } },
      { sweep: { ...SWEEP_OVERRIDES, webhookTimeoutMs: 1_200.5 } },
      { sweep: { windowHours: 6 } },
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

describe("workspace default review-gate floor", () => {
  const storedFloor = (db: TestD1): number | null =>
    (
      db.raw
        .prepare("SELECT check_min_score AS value FROM workspaces WHERE id = 'ws-acme'")
        .get() as { value: number | null } | null
    )?.value ?? null;

  test("an untouched workspace reads the platform default 60", async () => {
    const { db } = fixture();
    const res = await getCheckMinScore(db, "acme", "dana");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ min_score: 60, min: 0, max: 100, degraded: false });
  });

  test("owner and admin may set it; the accepted value is stored and audited", async () => {
    const { db } = fixture();
    const written = await putCheckMinScore(db, "acme", "dana", { min_score: 45 });
    expect(written.status).toBe(200);
    expect(await written.json()).toEqual({ min_score: 45 });
    expect(storedFloor(db)).toBe(45);
    expect(auditRows(db)).toEqual([
      {
        action: "workspace.check_min_score.set",
        actor_login: "dana",
        target_type: "workspace",
        target_id: "ws-acme",
      },
    ]);

    const viaAdmin = await putCheckMinScore(db, "acme", "erin", { min_score: 0 });
    expect(viaAdmin.status).toBe(200);
    const read = await getCheckMinScore(db, "acme", "dana");
    expect(await read.json()).toMatchObject({ min_score: 0, degraded: false });
  });

  test("a plain member, an outsider and an unknown ref get the same 404 with no write", async () => {
    const { db } = fixture();
    for (const [ref, login, expected] of [
      ["acme", "frank", 404],
      ["acme", null, 302],
      ["missing", "dana", 404],
    ] as const) {
      const res = await putCheckMinScore(db, ref, login, { min_score: 45 });
      expect(res.status, `${ref}/${login}`).toBe(expected);
    }
    expect(storedFloor(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("an out-of-range or malformed value is a keyed 400 that writes nothing", async () => {
    const { db } = fixture();
    for (const body of [
      { min_score: -1 },
      { min_score: 101 },
      { min_score: 60.5 },
      { min_score: "60" },
      { min_score: null },
      {},
    ]) {
      const res = await putCheckMinScore(db, "acme", "dana", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const refusal = (await res.json()) as { key: string; message: string };
      expect(refusal.key).toBe("settings.error.checkScoreInvalid");
      expect(refusal.message).toBe(
        t("en", "settings.error.checkScoreInvalid", { min: 0, max: 100 }),
      );
    }
    expect(storedFloor(db)).toBeNull();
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
