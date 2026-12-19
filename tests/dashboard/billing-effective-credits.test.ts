import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { BILLING_LOW_BALANCE_WARN_PERCENT_DEFAULT } from "../../src/dashboard/runtime-config-store";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { D1_BOOKMARK_COOKIE } from "../../src/store/d1-session";
import { quotaMonth } from "../../src/store/quota-store";
import { authorizeReviewExecution } from "../../src/store/review-credits";
import type { D1BatchResult, D1StatementLike } from "../../src/store/types";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "billing", "effective", "credits", "32-bytes"].join("-");
const TS = "2026-10-01T00:00:00.000Z";
const LOGIN = "frank";
const FREE_MICROS = 100_000_000;
// quota-v1: quick shared = ceil(1 RP) at 20 RP per Credit.
const REVIEW_PRICE_MICROS = 50_000;

type BillingBody = {
  workspaceId: string;
  plan: { id: string; name: string };
  subscription: Record<string, unknown>;
  credits: { balanceMicros: number; reservedMicros: number; includedRemainingMicros: number };
  pendingFreeGrant: { amountMicros: number; expiresAt: string } | null;
  lowBalanceWarningPercent: number;
  lots: unknown[];
  ledger: unknown[];
  updatedAt: string | null;
};

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    PLATFORM_OPERATORS: "support-bot",
    DB: db,
    ...overrides,
  } as unknown as Env;
}

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedWorkspaceMember(db: TestD1, slug: string): void {
  const userId = crypto.randomUUID();
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    userId,
    LOGIN,
    TS,
  );
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    slug,
    slug,
    slug,
    TS,
  );
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)",
    slug,
    userId,
    TS,
  );
}

function count(db: TestD1, table: string): number {
  const row = db.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return Number(row.n);
}

function billingCounts(db: TestD1): Record<string, number> {
  return {
    billing_catalog_versions: count(db, "billing_catalog_versions"),
    billing_credit_lots: count(db, "billing_credit_lots"),
    billing_credit_entries: count(db, "billing_credit_entries"),
    billing_credit_holds: count(db, "billing_credit_holds"),
    workspace_billing_projection: count(db, "workspace_billing_projection"),
  };
}

async function call(
  db: TestD1,
  slug: string,
  options: { bookmark?: string; env?: Partial<Env> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const cookie = `${SESSION_COOKIE}=${await createSessionValue(LOGIN, null, SESSION_SECRET)}`;
  headers.Cookie =
    options.bookmark === undefined ? cookie : `${cookie}; ${D1_BOOKMARK_COOKIE}=${options.bookmark}`;
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${slug}/api/billing`, { headers }),
    withSpaAssets(envFor(db, options.env)),
  );
}

type DbTrace = {
  direct: string[];
  sessions: Array<{ arg: string; statements: string[] }>;
};

/** Wrap TestD1 so every executed statement and session open is observable. */
function tracingDb(base: TestD1): { db: TestD1; trace: DbTrace } {
  const trace: DbTrace = { direct: [], sessions: [] };
  const sqlOf = new WeakMap<D1StatementLike, string>();
  const track = (stmt: D1StatementLike, sql: string, log: string[]): D1StatementLike => {
    const tracked: D1StatementLike = {
      bind(...values: unknown[]) {
        return track(stmt.bind(...values), sql, log);
      },
      async first<T = Record<string, unknown>>() {
        log.push(sql);
        return stmt.first<T>();
      },
      async all<T = Record<string, unknown>>() {
        log.push(sql);
        return stmt.all<T>();
      },
      async run<T = Record<string, unknown>>() {
        log.push(sql);
        return stmt.run<T>();
      },
    };
    sqlOf.set(tracked, sql);
    return tracked;
  };
  const db = {
    raw: base.raw,
    boundValueCounts: base.boundValueCounts,
    prepare(query: string): D1StatementLike {
      return track(base.prepare(query), query, trace.direct);
    },
    async batch(statements: D1StatementLike[]): Promise<D1BatchResult[]> {
      trace.direct.push(...statements.map((statement) => sqlOf.get(statement) ?? "[batch-statement]"));
      return base.batch(statements);
    },
    withSession(constraintOrBookmark = "first-unconstrained") {
      const entry = { arg: constraintOrBookmark, statements: [] as string[] };
      trace.sessions.push(entry);
      return {
        prepare(query: string): D1StatementLike {
          return track(base.prepare(query), query, entry.statements);
        },
        async batch(statements: D1StatementLike[]): Promise<D1BatchResult[]> {
          entry.statements.push(`[batch:${statements.length}]`);
          return base.batch(statements);
        },
        getBookmark(): string | null {
          return null;
        },
      };
    },
  };
  return { db: db as unknown as TestD1, trace };
}

describe("GET /dashboard/<ref>/api/billing effective Credit position", () => {
  test("a Free workspace with no current-month lot returns the pending grant and writes nothing", async () => {
    const base = createMigratedTestD1();
    const slug = "free-unminted";
    seedWorkspaceMember(base, slug);
    const { db, trace } = tracingDb(base);
    const now = new Date();
    const month = quotaMonth(now);
    const before = billingCounts(base);

    const res = await call(db, slug, { bookmark: "bm-effective-1" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BillingBody;

    expect(body.workspaceId).toBe(slug);
    expect(body.plan).toEqual({ id: "free", name: "Free" });
    expect(body.credits).toEqual({
      balanceMicros: FREE_MICROS,
      reservedMicros: 0,
      includedRemainingMicros: FREE_MICROS,
    });
    expect(body.pendingFreeGrant).toEqual({
      amountMicros: FREE_MICROS,
      expiresAt: month.endIso,
    });
    expect(body.lowBalanceWarningPercent).toBe(BILLING_LOW_BALANCE_WARN_PERCENT_DEFAULT);

    // The read session is the bookmark-carrying replica session, and it serves
    // the Credits aggregate.
    expect(trace.sessions).toHaveLength(1);
    expect(trace.sessions[0]!.arg).toBe("bm-effective-1");
    const sessionSql = trace.sessions[0]!.statements;
    expect(sessionSql.some((sql) => /FROM billing_credit_lots/i.test(sql))).toBe(true);

    // Zero-write proof: every executed statement is a SELECT, no batch runs,
    // and no billing row count moved.
    const allSql = [...trace.direct, ...sessionSql];
    expect(allSql.length).toBeGreaterThan(0);
    expect(allSql.filter((sql) => !sql.trim().toUpperCase().startsWith("SELECT"))).toEqual([]);
    expect(billingCounts(base)).toEqual(before);
    expect(before).toEqual({
      billing_catalog_versions: 0,
      billing_credit_lots: 0,
      billing_credit_entries: 0,
      billing_credit_holds: 0,
      workspace_billing_projection: 0,
    });

    const text = JSON.stringify(body);
    expect(text).not.toContain("rp");
    expect(text).not.toContain("RP");
  });

  test("the route returns the configured low-balance warning threshold", async () => {
    const db = createMigratedTestD1();
    const slug = "free-threshold";
    seedWorkspaceMember(db, slug);
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES ('billing.low_balance_warn_percent', '65', ?, NULL)",
      TS,
    );

    const res = await call(db, slug);
    expect(res.status).toBe(200);
    const body = (await res.json()) as BillingBody;
    expect(body.lowBalanceWarningPercent).toBe(65);
  });

  test("an unpriceable pending Free grant fails closed without writes", async () => {
    const base = createMigratedTestD1();
    const slug = "free-unpriceable";
    seedWorkspaceMember(base, slug);
    seed(
      base,
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES ('cat-free-future', 'free', '2999-01-01T00:00:00.000Z', 0, 1, 0, 0, 100000000, 0, 20, 500, ?)`,
      TS,
    );
    const { db, trace } = tracingDb(base);
    const before = billingCounts(base);

    const res = await call(db, slug);
    expect(res.status).toBe(500);

    const allSql = [...trace.direct, ...trace.sessions.flatMap((entry) => entry.statements)];
    expect(allSql.length).toBeGreaterThan(0);
    expect(allSql.filter((sql) => !sql.trim().toUpperCase().startsWith("SELECT"))).toEqual([]);
    expect(billingCounts(base)).toEqual(before);
  });
});

type UtcMonth = { month: string; startIso: string; endIso: string };

type ParityState = {
  name: string;
  planId: string;
  pending: boolean;
  expectedReservedMicros: number;
  expectedBalanceMicros: number;
  expectedIncludedMicros: number;
  expectedAvailableMicros: number;
  expectedKind: "authorized" | "refused" | "unlimited";
  prepare: (db: TestD1, workspaceId: string, now: Date, month: UtcMonth) => void;
};

function seedLotRow(
  db: TestD1,
  workspaceId: string,
  input: {
    id: string;
    source: string;
    grantedMicros: number;
    remainingMicros: number;
    expiresAt: string | null;
    sequence?: number;
  },
): void {
  seed(
    db,
    `INSERT INTO billing_credit_lots (
       id, workspace_id, source, granted_micros, remaining_micros, expires_at,
       sequence, catalog_version_id, source_ref, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    input.id,
    workspaceId,
    input.source,
    input.grantedMicros,
    input.remainingMicros,
    input.expiresAt,
    input.sequence ?? 1,
    TS,
  );
}

const FREE_LOT_ID = (workspaceId: string, month: UtcMonth): string =>
  `free:${workspaceId}:${month.month}`;

const PARITY_STATES: ParityState[] = [
  {
    name: "Free unminted",
    planId: "free",
    pending: true,
    expectedBalanceMicros: FREE_MICROS,
    expectedReservedMicros: 0,
    expectedIncludedMicros: FREE_MICROS,
    expectedAvailableMicros: FREE_MICROS,
    expectedKind: "authorized",
    prepare: () => {},
  },
  {
    name: "Free minted",
    planId: "free",
    pending: false,
    expectedBalanceMicros: FREE_MICROS,
    expectedReservedMicros: 0,
    expectedIncludedMicros: FREE_MICROS,
    expectedAvailableMicros: FREE_MICROS,
    expectedKind: "authorized",
    prepare: (db, workspaceId, _now, month) => {
      seedLotRow(db, workspaceId, {
        id: FREE_LOT_ID(workspaceId, month),
        source: "free",
        grantedMicros: FREE_MICROS,
        remainingMicros: FREE_MICROS,
        expiresAt: month.endIso,
      });
    },
  },
  {
    name: "Free exhausted",
    planId: "free",
    pending: false,
    expectedBalanceMicros: 0,
    expectedReservedMicros: 0,
    expectedIncludedMicros: 0,
    expectedAvailableMicros: 0,
    expectedKind: "refused",
    prepare: (db, workspaceId, _now, month) => {
      seedLotRow(db, workspaceId, {
        id: FREE_LOT_ID(workspaceId, month),
        source: "free",
        grantedMicros: FREE_MICROS,
        remainingMicros: 0,
        expiresAt: month.endIso,
      });
    },
  },
  {
    name: "Free plus comp",
    planId: "free",
    pending: true,
    expectedBalanceMicros: FREE_MICROS + 300_000,
    expectedReservedMicros: 0,
    expectedIncludedMicros: FREE_MICROS,
    expectedAvailableMicros: FREE_MICROS + 300_000,
    expectedKind: "authorized",
    prepare: (db, workspaceId) => {
      seedLotRow(db, workspaceId, {
        id: "comp-lot",
        source: "comp",
        grantedMicros: 300_000,
        remainingMicros: 300_000,
        expiresAt: null,
      });
    },
  },
  {
    name: "Free cross-month",
    planId: "free",
    pending: true,
    expectedBalanceMicros: FREE_MICROS,
    expectedReservedMicros: 0,
    expectedIncludedMicros: FREE_MICROS,
    expectedAvailableMicros: FREE_MICROS,
    expectedKind: "authorized",
    prepare: (db, workspaceId, _now, month) => {
      const previousMonth = new Date(Date.parse(month.startIso) - 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 7);
      seedLotRow(db, workspaceId, {
        id: `free:${workspaceId}:${previousMonth}`,
        source: "free",
        grantedMicros: 5_000_000,
        remainingMicros: 5_000_000,
        expiresAt: month.startIso,
      });
    },
  },
  {
    name: "Pro",
    planId: "pro",
    pending: false,
    expectedBalanceMicros: 1_000_000,
    expectedReservedMicros: 500_000,
    expectedIncludedMicros: 1_000_000,
    expectedAvailableMicros: 500_000,
    expectedKind: "authorized",
    prepare: (db, workspaceId, _now, month) => {
      seed(
        db,
        `INSERT INTO billing_catalog_versions (
           id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
           shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
           byok_rate_bps, created_at
         ) VALUES ('cat-pro-parity', 'pro', ?, 2900, 5, 10, 1, 1000000000, 0, 20, 500, ?)`,
        month.startIso,
        TS,
      );
      seed(
        db,
        `INSERT INTO workspace_subscriptions (
           workspace_id, plan_id, status, created_at, updated_at,
           catalog_version_id, current_period_start, current_period_end
         ) VALUES (?, 'pro', 'active', ?, ?, 'cat-pro-parity', ?, ?)`,
        workspaceId,
        TS,
        TS,
        month.startIso,
        month.endIso,
      );
      seedLotRow(db, workspaceId, {
        id: "sub-lot",
        source: "subscription",
        grantedMicros: 1_000_000,
        remainingMicros: 1_000_000,
        expiresAt: null,
      });
      seed(
        db,
        `INSERT INTO billing_credit_holds (
           execution_token, workspace_id, amount_micros, status, catalog_version_id,
           review_id, quota_profile_id, level, source, multiplier,
           created_at, expires_at, resolved_at
         ) VALUES ('hold-existing', ?, 500000, 'active', 'cat-pro-parity', NULL,
                   'quota-v1', 'quick', 'shared', 1, ?, ?, NULL)`,
        workspaceId,
        TS,
        "2999-01-01T00:00:00.000Z",
      );
    },
  },
  {
    name: "Unlimited",
    planId: "unlimited",
    pending: false,
    expectedBalanceMicros: 0,
    expectedReservedMicros: 0,
    expectedIncludedMicros: 0,
    expectedAvailableMicros: 0,
    expectedKind: "unlimited",
    prepare: (db, workspaceId) => {
      seed(
        db,
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
         VALUES (?, 'unlimited', 'active', ?, ?, '2099-01-01T00:00:00.000Z')`,
        workspaceId,
        TS,
        TS,
      );
    },
  },
];

describe("GET effective available parity with authorizeReviewExecution", () => {
  for (const state of PARITY_STATES) {
    test(state.name, async () => {
      const db = createMigratedTestD1();
      const slug = `parity-${state.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
      const now = new Date();
      const month = quotaMonth(now);
      seedWorkspaceMember(db, slug);
      state.prepare(db, slug, now, month);

      const res = await call(db, slug);
      expect(res.status).toBe(200);
      const body = (await res.json()) as BillingBody;
      expect(body.plan.id).toBe(state.planId);
      expect(body.credits).toEqual({
        balanceMicros: state.expectedBalanceMicros,
        reservedMicros: state.expectedReservedMicros,
        includedRemainingMicros: state.expectedIncludedMicros,
      });
      if (state.pending) {
        expect(body.pendingFreeGrant).toEqual({
          amountMicros: FREE_MICROS,
          expiresAt: month.endIso,
        });
      } else {
        expect(body.pendingFreeGrant).toBeNull();
      }

      const displayedAvailable = body.credits.balanceMicros - body.credits.reservedMicros;
      expect(displayedAvailable).toBe(state.expectedAvailableMicros);

      const holdsBefore = count(db, "billing_credit_holds");
      const decision = await authorizeReviewExecution(db, {
        mode: "saas",
        workspaceId: slug,
        reviewId: `review-${slug}`,
        executionToken: `exec-${slug}`,
        level: "quick",
        source: "shared",
        multiplier: 1,
        now: new Date(),
      });

      if (state.expectedKind === "unlimited") {
        expect(decision).toEqual({ kind: "unlimited" });
        expect(count(db, "billing_credit_holds")).toBe(holdsBefore);
      } else {
        // The displayed position predicts the preflight decision exactly.
        expect(displayedAvailable >= REVIEW_PRICE_MICROS).toBe(state.expectedKind === "authorized");
        expect(decision.kind).toBe(state.expectedKind);
        if (state.expectedKind === "authorized") {
          expect(count(db, "billing_credit_holds")).toBe(holdsBefore + 1);
        } else {
          expect(decision).toEqual({ kind: "refused", refusal: "insufficient-credits" });
          expect(count(db, "billing_credit_holds")).toBe(holdsBefore);
        }
      }

      if (state.name === "Free unminted") {
        const afterRes = await call(db, slug);
        expect(afterRes.status).toBe(200);
        const after = (await afterRes.json()) as BillingBody;
        expect(after.pendingFreeGrant).toBeNull();
        expect(after.credits).toEqual({
          balanceMicros: FREE_MICROS,
          reservedMicros: REVIEW_PRICE_MICROS,
          includedRemainingMicros: FREE_MICROS,
        });
      }
    });
  }
});
