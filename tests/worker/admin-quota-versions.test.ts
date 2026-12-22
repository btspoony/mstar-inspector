import { describe, expect, jest, mock, test } from "bun:test";
import { Webhooks } from "@octokit/webhooks";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { quotaMonth, quotaStartsOn } from "../../src/store/quota-store";
import { listQuotaVersions } from "../../src/admin/quota-versions";
import {
  QuotaTermsUnrepresentableError,
  quoteBillingCatalog,
  quoteBillingPlan,
  quotaTermsForCeiling,
} from "../../src/store/billing-catalog";
import type { DashboardD1, DashboardD1Statement } from "../../src/dashboard/users";
import { QUOTA_PLAN_SKIP_REASON, QUOTA_STAGE } from "../../src/contracts/failure-stages";
import { BYOK_RATE_MAX_BPS } from "../../src/contracts/billing";
import { RP_PER_CREDIT_MAX } from "../../src/contracts/rp-limits";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import { syncSplitPair, createMigratedTestD1, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "quota", "faces", "session", "32-bytes!"].join("-");
const TEST_KEY = Buffer.alloc(32, 7).toString("base64");
const OPERATOR = "Support-Bot";

function envFor(db: TestD1, sent: ReviewJobPayload[] = []): Env {
  return {
    REVIEW_QUEUE: { send: mock(async (message: ReviewJobPayload) => void sent.push(message)) },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DEPLOYMENT_MODE: "saas",
    PLATFORM_OPERATORS: OPERATOR.toLowerCase(),
    DB: db,
  } as unknown as Env;
}

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

/** The profiles every migrated database ships before a test seeds anything. */
const SEEDED_PROFILES = 2;

function fixture(): TestD1 {
  const db = createMigratedTestD1();
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    crypto.randomUUID(),
    OPERATOR,
    "2026-10-01T00:00:00.000Z",
  );
  seed(
    db,
    `INSERT OR REPLACE INTO review_runtime_settings (key, value, updated_at)
     VALUES ('review.route.workflow', 'on', datetime('now'))`,
  );
  return db;
}

function seedWorkspace(db: TestD1, id: string): void {
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    id,
    id,
    id,
    "2026-10-01T00:00:00.000Z",
  );
}

function seedSubscription(db: TestD1, workspaceId: string, planId: string): void {
  seed(
    db,
    "INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
    workspaceId,
    planId,
    "2026-10-01T00:00:00.000Z",
    "2026-10-01T00:00:00.000Z",
  );
}

function seedUsage(db: TestD1, workspaceId: string, rp: number, source: "byok" | "shared" = "byok"): void {
  const reviewId = `prior-${workspaceId}-${rp}-${source}`;
  seed(
    db,
    `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source)
     VALUES (?, 1, ?, ?, ?, ?, ?)`,
    reviewId,
    `token-${reviewId}`,
    workspaceId,
    new Date().toISOString(),
    rp,
    source,
  );
}

function seedJudgingProfile(db: TestD1, ceilings: Record<string, number | null>): void {
  // Rewrite the judged version in place: the profile that judges THIS month is
  // v1, so the candidate numbers must land on its instant, and the shipped
  // large-base row must not outrank it.
  seed(db, "DELETE FROM quota_profile_plans");
  seed(db, "DELETE FROM quota_profiles WHERE id <> 'quota-v1'");
  seed(db, "UPDATE quota_profiles SET id = 'quota-candidate' WHERE id = 'quota-v1'");
  for (const [planId, monthlyRp] of Object.entries(ceilings)) {
    seed(
      db,
      "INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES ('quota-candidate', ?, ?)",
      planId,
      monthlyRp,
    );
  }
}

async function adminFetch(
  db: TestD1,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}`,
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(
    new Request(`https://worker.local/_internal_admin${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    envFor(db),
  );
}

/** The first 1st after the shipped large-base profile, which already holds the next one. */
function nextFirst(): string {
  const end = new Date(quotaMonth(new Date()).endIso);
  return new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

function candidate(effectiveFrom = nextFirst()): Record<string, unknown> {
  return {
    effectiveFrom,
    base: { quick: 1, default: 2, deep: 6 },
    source: { byok: 1, shared: 10 },
    rpPerCredit: 20,
    byokRateBps: 500,
    monthlyRp: { free: 2000, pro: 20000, unlimited: null },
    notes: "fixture",
  };
}

const BASELINE_AT = "2026-10-24T00:00:00.000Z";

function seedCatalogVersion(
  db: TestD1,
  input: {
    planId: string;
    effectiveFrom: string;
    includedCreditMicros: number;
    rpPerCredit: number;
    byokRateBps: number;
  },
): void {
  seed(
    db,
    `INSERT INTO billing_catalog_versions (
       id, plan_id, effective_from, price_cents, included_members,
       apps_per_workspace, shared_bot_allowed, included_credit_micros,
       credits_unlimited, rp_per_credit, byok_rate_bps, created_at
     ) VALUES (?, ?, ?, 0, 5, ?, 1, ?, 0, ?, ?, ?)`,
    `${input.planId}:${input.effectiveFrom}`,
    input.planId,
    input.effectiveFrom,
    input.planId === "free" ? 0 : 10,
    input.includedCreditMicros,
    input.rpPerCredit,
    input.byokRateBps,
    input.effectiveFrom,
  );
}

function seedPricedCatalog(db: TestD1): void {
  seedCatalogVersion(db, {
    planId: "free",
    effectiveFrom: BASELINE_AT,
    includedCreditMicros: 100_000_000,
    rpPerCredit: 20,
    byokRateBps: 500,
  });
  seedCatalogVersion(db, {
    planId: "pro",
    effectiveFrom: BASELINE_AT,
    includedCreditMicros: 1_000_000_000,
    rpPerCredit: 20,
    byokRateBps: 500,
  });
}

function quotaWriteState(db: TestD1) {
  return {
    profiles: db.raw.query("SELECT * FROM quota_profiles ORDER BY id").all(),
    ceilings: db.raw.query("SELECT * FROM quota_profile_plans ORDER BY profile_id, plan_id").all(),
    audit: db.raw.query("SELECT * FROM platform_audit_events ORDER BY id").all(),
    catalog: db.raw.query("SELECT * FROM billing_catalog_versions ORDER BY plan_id, effective_from").all(),
  };
}

async function withSystemTime<T>(instant: string, run: () => Promise<T>): Promise<T> {
  jest.useFakeTimers();
  jest.setSystemTime(new Date(instant));
  try {
    return await run();
  } finally {
    jest.useRealTimers();
  }
}

function writeBeforePublishBatch(db: TestD1, write: () => void): TestD1 {
  return {
    raw: db.raw,
    prepare: db.prepare.bind(db),
    async batch(statements: Parameters<TestD1["batch"]>[0]) {
      write();
      return db.batch(statements);
    },
  };
}

describe("GET /_internal_admin/api/quota-versions", () => {
  test("lists every version with its derived interval and marks the judging one", async () => {
    const db = fixture();
    const month = quotaMonth(new Date());
    const res = await adminFetch(db, "GET", "/api/quota-versions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      judgingVersion: number;
      nextVersion: number;
      plans: Array<{ id: string; name: string }>;
      versions: Array<Record<string, unknown>>;
      uncoveredPlanIds: string[];
    };
    expect(body).not.toHaveProperty("month");
    expect(body.judgingVersion).toBe(1);
    expect(body.nextVersion).toBe(3);
    expect(body.plans.map((plan) => plan.id)).toEqual(["free", "pro", "unlimited"]);
    expect(body.uncoveredPlanIds).toEqual([]);
    // The two shipped versions: v1 judges this month, v2 (large base) is
    // scheduled for the next 1st, and each interval ends where the next begins.
    expect(body.versions).toEqual([
      {
        id: "quota-v1",
        version: 1,
        effectiveFrom: "2026-10-24T00:00:00.000Z",
        effectiveTo: month.endIso,
        state: "current",
        base: { quick: 1, default: 2, deep: 6 },
        rpPerCredit: 20,
        byokRateBps: 500,
        notes: "v1 baseline: free 2000 RP, pro 20000 RP, unlimited uncapped.",
        monthlyRp: { free: 2000, pro: 20000, unlimited: null },
      },
      {
        id: "quota-v2-large-base",
        version: 2,
        effectiveFrom: month.endIso,
        effectiveTo: null,
        state: "scheduled",
        base: { quick: 50, default: 100, deep: 300 },
        rpPerCredit: 1000,
        byokRateBps: 500,
        notes:
          "v2: large base 50/100/300, 1 credit = 1000 RP; ceilings scaled by the superseded profile's own base total.",
        monthlyRp: { free: 100_000, pro: 1_000_000, unlimited: null },
      },
    ]);
  });

  test("a version already in force this month shows as current, not scheduled", async () => {
    const db = fixture();
    // An instant already in force, not a fixed 15th: on the 1st a future 15th
    // reads as scheduled, which says nothing about the read under test.
    const midMonth = new Date().toISOString();
    seed(
      db,
      `INSERT INTO quota_profiles
         (id, version, effective_from, base_quick, base_standard, base_deep,
          rp_per_credit, notes, created_at, created_by)
       VALUES ('quota-mid', (SELECT COALESCE(MAX(version), 0) + 1 FROM quota_profiles),
               ?, 50, 100, 300, 1000, NULL, ?, 'fixture')`,
      midMonth,
      midMonth,
    );
    const res = await adminFetch(db, "GET", "/api/quota-versions");
    const body = (await res.json()) as {
      judgingVersion: number;
      versions: Array<{ id: string; version: number; state: string }>;
    };
    // D13: the marker names the profile in force NOW, so a mid-month instant
    // that has already passed is the current one — and next month's shipped
    // row stays scheduled behind it.
    const mid = body.versions.find((row) => row.id === "quota-mid");
    expect(mid?.state).toBe("current");
    expect(mid?.version).toBe(body.judgingVersion);
    expect(body.versions.find((row) => row.id === "quota-v2-large-base")?.state).toBe("scheduled");
  });
});

describe("POST /_internal_admin/api/quota-versions/preview", () => {
  test("counts the workspaces already at or over the candidate ceiling at today's usage", async () => {
    const db = fixture();
    seedWorkspace(db, "ws-over");
    seedSubscription(db, "ws-over", "free");
    seedUsage(db, "ws-over", 2001);
    seedWorkspace(db, "ws-exactly");
    seedSubscription(db, "ws-exactly", "free");
    seedUsage(db, "ws-exactly", 2000);
    seedWorkspace(db, "ws-under");
    seedSubscription(db, "ws-under", "free");
    seedUsage(db, "ws-under", 1999);

    const res = await adminFetch(db, "POST", "/api/quota-versions/preview", candidate());
    expect(res.status).toBe(200);
    const impact = (await res.json()) as { count: number; total: number; startsOn: string; byokRateBps: number };
    const live = db.raw.query("SELECT COUNT(*) AS n FROM workspaces WHERE deleted_at IS NULL").get() as {
      n: number;
    };
    expect(impact).toEqual({ count: 2, total: live.n, startsOn: nextFirst(), byokRateBps: 500 });
  });

  test("a NULL candidate ceiling is unlimited: that plan is never counted", async () => {
    const db = fixture();
    seedWorkspace(db, "ws-unlimited");
    seedSubscription(db, "ws-unlimited", "unlimited");
    seedUsage(db, "ws-unlimited", 1_000_000);

    const res = await adminFetch(db, "POST", "/api/quota-versions/preview", candidate());
    const impact = (await res.json()) as { count: number };
    expect(impact.count).toBe(0);
  });

  test("a mid-month instant states the next 1st it judges; a 1st judges itself", async () => {
    const db = fixture();
    const first = nextFirst();
    const midMonth = `${first.slice(0, 8)}15`;
    const afterThat = new Date(Date.UTC(new Date(first).getUTCFullYear(), new Date(first).getUTCMonth() + 1, 1));

    const asFirst = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", candidate(first))).json()) as {
      startsOn: string;
    };
    expect(asFirst.startsOn).toBe(first);
    expect(quotaStartsOn(`${midMonth}T00:00:00.000Z`)).toBe(afterThat.toISOString().slice(0, 10));
    const asMid = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", candidate(midMonth))).json()) as {
      startsOn: string;
    };
    expect(asMid.startsOn).toBe(afterThat.toISOString().slice(0, 10));
  });

  test("every plan of the catalogue must be covered — a partial map is a 400", async () => {
    const db = fixture();
    const body = candidate();
    body.monthlyRp = { free: 2000, pro: 20000 };
    const res = await adminFetch(db, "POST", "/api/quota-versions/preview", body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("unlimited");
  });

  test("previews a blank-ceiling form and a pre-filled one alike, and writes nothing", async () => {
    const db = fixture();
    seedWorkspace(db, "ws-over");
    seedSubscription(db, "ws-over", "free");
    seedUsage(db, "ws-over", 5000);
    const before = db.raw.query("SELECT COUNT(*) AS n FROM quota_profiles").get();
    const live = (db.raw.query("SELECT COUNT(*) AS n FROM workspaces WHERE deleted_at IS NULL").get() as { n: number }).n;

    const blank = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", {
      ...candidate(),
      monthlyRp: { free: null, pro: null, unlimited: null },
    })).json()) as { count: number; total: number; startsOn: string; byokRateBps: number };
    expect(blank).toEqual({ count: 0, total: live, startsOn: nextFirst(), byokRateBps: 500 });

    const filled = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", candidate())).json()) as {
      count: number;
      total: number;
      startsOn: string;
      byokRateBps: number;
    };
    expect(filled).toEqual({ count: 1, total: live, startsOn: nextFirst(), byokRateBps: 500 });

    expect(db.raw.query("SELECT COUNT(*) AS n FROM quota_profiles").get()).toEqual(before);
  });

  test("a regression: the ISO-instant effectiveFrom the console used to send is a named 400", async () => {
    const db = fixture();
    const res = await adminFetch(db, "POST", "/api/quota-versions/preview", {
      ...candidate(),
      effectiveFrom: `${nextFirst()}T00:00:00.000Z`,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("is not a calendar date (YYYY-MM-DD)");
    expect(db.raw.query("SELECT COUNT(*) AS n FROM quota_profiles").get()).toEqual({ n: SEEDED_PROFILES });
  });
});

describe("POST /_internal_admin/api/quota-versions", () => {
  test("refuses without a preview", async () => {
    const db = fixture();
    const res = await adminFetch(db, "POST", "/api/quota-versions", candidate());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("run the preview endpoint first") });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM quota_profiles").get()).toEqual({ n: SEEDED_PROFILES });
  });

  test("refuses a preview whose count no longer matches", async () => {
    const db = fixture();
    seedWorkspace(db, "ws-over");
    seedSubscription(db, "ws-over", "free");
    seedUsage(db, "ws-over", 5000);
    const stale = { ...candidate(), impact: { count: 0, total: 1, startsOn: nextFirst(), byokRateBps: 500 } };
    const res = await adminFetch(db, "POST", "/api/quota-versions", stale);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("preview");
    expect(db.raw.query("SELECT COUNT(*) AS n FROM quota_profiles").get()).toEqual({ n: SEEDED_PROFILES });
  });

  test("publishes one profile with its plan rows and one audit row, mutating nothing else", async () => {
    const db = fixture();
    const before = db.raw.query("SELECT * FROM quota_profiles WHERE id = 'quota-v1'").get();
    const body = { ...candidate(), byokRateBps: BYOK_RATE_MAX_BPS };
    const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", body)).json()) as {
      count: number;
      total: number;
      startsOn: string;
    };

    const res = await adminFetch(db, "POST", "/api/quota-versions", { ...body, impact });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ version: 3, startsOn: nextFirst(), materializedPlans: [] });

    const versions = db.raw.query("SELECT id, version FROM quota_profiles ORDER BY version").all();
    expect(versions).toEqual([
      { id: "quota-v1", version: 1 },
      { id: "quota-v2-large-base", version: 2 },
      { id: expect.any(String), version: 3 },
    ]);
    const created = db.raw.query("SELECT id FROM quota_profiles WHERE version = 3").get() as { id: string };
    expect(
      db.raw
        .query("SELECT plan_id, monthly_rp FROM quota_profile_plans WHERE profile_id = ? ORDER BY plan_id")
        .all(created.id),
    ).toEqual([
      { plan_id: "free", monthly_rp: 2000 },
      { plan_id: "pro", monthly_rp: 20000 },
      { plan_id: "unlimited", monthly_rp: null },
    ]);
    const audit = db.raw
      .query("SELECT actor_login, action, target_type, target_id FROM platform_audit_events")
      .all();
    expect(audit).toEqual([
      {
        actor_login: OPERATOR,
        action: "quota.profile.create",
        target_type: "quota_profile",
        target_id: created.id,
      },
    ]);
    expect(db.raw.query("SELECT * FROM quota_profiles WHERE id = 'quota-v1'").get()).toEqual(before);
    expect(
      db.raw.query("SELECT byok_rate_bps FROM quota_profiles WHERE version = 3").get(),
    ).toEqual({ byok_rate_bps: BYOK_RATE_MAX_BPS });
    const detail = JSON.parse(
      (db.raw.query("SELECT detail_json FROM platform_audit_events").get() as { detail_json: string })
        .detail_json,
    ) as Record<string, unknown>;
    expect(detail.byokRateBps).toBe(BYOK_RATE_MAX_BPS);
    const listed = (await (await adminFetch(db, "GET", "/api/quota-versions")).json()) as {
      versions: Array<{ version: number; byokRateBps: number }>;
    };
    expect(listed.versions.find((row) => row.version === 3)?.byokRateBps).toBe(BYOK_RATE_MAX_BPS);
  });

  // QC F4-2: ONE rate contract. The reader refuses 0, a fraction and a
  // non-number; the writer must refuse everything the reader refuses, plus the
  // rate that would scale every real spend to 0.00. The boundary is shared, so
  // `2**53` is refused HERE rather than becoming an unopenable page later.
  test("the rate boundary: the writer refuses what the read domain cannot render", async () => {
    const db = fixture();
    const impact = { count: 0, total: 1, startsOn: nextFirst(), byokRateBps: 500 };
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1000", 2 ** 53, RP_PER_CREDIT_MAX + 1]) {
      const res = await adminFetch(db, "POST", "/api/quota-versions", {
        ...candidate(),
        rpPerCredit: bad,
        impact,
      });
      expect(res.status, `publish ${String(bad)}`).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("rpPerCredit");
    }
    expect(db.raw.query("SELECT COUNT(*) AS n FROM quota_profiles").get()).toEqual({ n: SEEDED_PROFILES });

    // The top of the domain still publishes: the bound is inclusive.
    const ok = await adminFetch(db, "POST", "/api/quota-versions", {
      ...candidate(),
      rpPerCredit: RP_PER_CREDIT_MAX,
      impact,
    });
    expect(ok.status).toBe(201);
    expect(
      db.raw.query("SELECT rp_per_credit FROM quota_profiles WHERE version = 3").get(),
    ).toEqual({ rp_per_credit: RP_PER_CREDIT_MAX });
  });

  test("the BYOK rate boundary: 0 and 1500 publish, anything else is refused with no row", async () => {
    for (const bad of [-1, BYOK_RATE_MAX_BPS + 1, 1.5, Number.NaN, "500", undefined]) {
      const db = fixture();
      const body: Record<string, unknown> = {
        ...candidate(),
        impact: { count: 0, total: 1, startsOn: nextFirst(), byokRateBps: 500 },
      };
      if (bad === undefined) delete body.byokRateBps;
      else body.byokRateBps = bad;
      const res = await adminFetch(db, "POST", "/api/quota-versions", body);
      expect(res.status, `publish ${String(bad)}`).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("byokRateBps");
      expect(db.raw.query("SELECT COUNT(*) AS n FROM quota_profiles").get()).toEqual({
        n: SEEDED_PROFILES,
      });
      // A refused publish appends no audit entry either: the batch never ran.
      expect(db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get()).toEqual({ n: 0 });
    }

    for (const bps of [0, BYOK_RATE_MAX_BPS]) {
      const db = fixture();
      const body = { ...candidate(), byokRateBps: bps };
      const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", body)).json()) as Record<
        string,
        unknown
      >;
      // The preview echoes the rate it was computed with, so the publish can pin it.
      expect(impact.byokRateBps).toBe(bps);
      const res = await adminFetch(db, "POST", "/api/quota-versions", { ...body, impact });
      expect(res.status, `publish ${bps}`).toBe(201);
      expect(
        db.raw.query("SELECT byok_rate_bps FROM quota_profiles WHERE version = 3").get(),
      ).toEqual({ byok_rate_bps: bps });
    }
  });

  test("a publish refuses an impact previewed at another rate", async () => {
    const db = fixture();
    const body = candidate();
    const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", body)).json()) as Record<
      string,
      unknown
    >;
    const res = await adminFetch(db, "POST", "/api/quota-versions", {
      ...body,
      impact: { ...impact, byokRateBps: BYOK_RATE_MAX_BPS },
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("byokRateBps");
    expect(db.raw.query("SELECT COUNT(*) AS n FROM quota_profiles").get()).toEqual({
      n: SEEDED_PROFILES,
    });
  });

  test("refuses an effective date before the month in progress", async () => {
    const db = fixture();
    const month = quotaMonth(new Date());
    const earlier = new Date(Date.parse(month.startIso) - 86_400_000).toISOString().slice(0, 10);
    const body = candidate(earlier);
    const impact = { count: 0, total: 1, startsOn: nextFirst() };
    const res = await adminFetch(db, "POST", "/api/quota-versions", { ...body, impact });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining(`effectiveFrom must be on or after ${month.startIso.slice(0, 10)}`),
    });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM quota_profiles").get()).toEqual({ n: SEEDED_PROFILES });
  });

  test("accepts a mid-month instant and says which 1st it judges", async () => {
    const db = fixture();
    const first = nextFirst();
    const midMonth = `${first.slice(0, 8)}15`;
    const body = candidate(midMonth);
    const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", body)).json()) as {
      count: number;
      total: number;
      startsOn: string;
    };
    const res = await adminFetch(db, "POST", "/api/quota-versions", { ...body, impact });
    expect(res.status).toBe(201);
    const following = new Date(
      Date.UTC(new Date(first).getUTCFullYear(), new Date(first).getUTCMonth() + 1, 1),
    );
    expect(await res.json()).toEqual({
      version: 3,
      startsOn: following.toISOString().slice(0, 10),
      materializedPlans: [],
    });
  });

  test("refuses a second version at an instant another already holds", async () => {
    const db = fixture();
    const body = candidate();
    const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", body)).json()) as {
      count: number;
      total: number;
      startsOn: string;
    };
    expect((await adminFetch(db, "POST", "/api/quota-versions", { ...body, impact })).status).toBe(201);
    const again = await adminFetch(db, "POST", "/api/quota-versions", { ...body, impact });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toContain("already starts at");
    expect(db.raw.query("SELECT COUNT(*) AS n FROM quota_profiles").get()).toEqual({ n: SEEDED_PROFILES + 1 });
  });

  test("publishes version 1 end to end when no profile exists yet", async () => {
    const db = fixture();
    seed(db, "DELETE FROM quota_profile_plans");
    seed(db, "DELETE FROM quota_profiles");

    const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", candidate())).json()) as {
      count: number;
      total: number;
      startsOn: string;
    };
    const res = await adminFetch(db, "POST", "/api/quota-versions", { ...candidate(), impact });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ version: 1, startsOn: nextFirst(), materializedPlans: [] });

    const listed = (await (await adminFetch(db, "GET", "/api/quota-versions")).json()) as {
      judgingVersion: number | null;
      uncoveredPlanIds: string[];
      versions: Array<{ version: number; effectiveFrom: string; monthlyRp: Record<string, number | null> }>;
    };
    expect(listed.judgingVersion).toBe(1);
    expect(listed.uncoveredPlanIds).toEqual([]);
    expect(
      listed.versions.map((row) => ({ version: row.version, effectiveFrom: row.effectiveFrom, monthlyRp: row.monthlyRp })),
    ).toEqual([
      {
        version: 1,
        effectiveFrom: `${nextFirst()}T00:00:00.000Z`,
        monthlyRp: { free: 2000, pro: 20000, unlimited: null },
      },
    ]);
  });
});

describe("quota publish catalog materialization", () => {
  test("month-start equality publishes atomically and immediately quotes the materialized terms", async () => {
    const db = fixture();
    seedPricedCatalog(db);
    const syncBefore = db.raw.query("SELECT * FROM billing_catalog_sync").all();
    const monthStart = quotaMonth(new Date()).startIso;
    const body = {
      ...candidate(monthStart.slice(0, 10)),
      rpPerCredit: 1_000,
      byokRateBps: 300,
    };

    await withSystemTime(monthStart, async () => {
      const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", body)).json()) as {
        count: number;
      };
      expect(impact.count).toBe(0);
      const res = await adminFetch(db, "POST", "/api/quota-versions", { ...body, impact });
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({
        version: 3,
        startsOn: monthStart.slice(0, 10),
        materializedPlans: [
          { planId: "free", catalogVersionId: `free:${monthStart}`, effectiveFrom: monthStart },
          { planId: "pro", catalogVersionId: `pro:${monthStart}`, effectiveFrom: monthStart },
        ],
      });
    });

    expect(await quoteBillingCatalog(db, monthStart)).toMatchObject([
      {
        planId: "free",
        catalogVersion: {
          id: `free:${monthStart}`,
          includedCreditMicros: 2_000_000,
          rpPerCredit: 1_000,
          byokRateBps: 300,
        },
      },
      {
        planId: "pro",
        catalogVersion: {
          id: `pro:${monthStart}`,
          includedCreditMicros: 20_000_000,
          rpPerCredit: 1_000,
          byokRateBps: 300,
        },
      },
    ]);
    expect(await quoteBillingPlan(db, "pro", monthStart)).toMatchObject({
      id: `pro:${monthStart}`,
      includedCreditMicros: 20_000_000,
      rpPerCredit: 1_000,
      byokRateBps: 300,
    });
    expect(db.raw.query("SELECT actor_login FROM platform_audit_events").all()).toEqual([
      { actor_login: OPERATOR },
    ]);
    expect(db.raw.query("SELECT * FROM billing_catalog_sync").all()).toEqual(syncBefore);
  });

  test("a future version stages without materializing the active catalog", async () => {
    const db = fixture();
    seedPricedCatalog(db);
    const before = quotaWriteState(db);
    const body = candidate();
    const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", body)).json()) as {
      count: number;
      total: number;
      startsOn: string;
      byokRateBps: number;
    };

    const res = await adminFetch(db, "POST", "/api/quota-versions", { ...body, impact });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ version: 3, startsOn: nextFirst(), materializedPlans: [] });
    expect(quotaWriteState(db).catalog).toEqual(before.catalog);
  });

  test("a staged instant before the active profile is not materialized", async () => {
    const db = fixture();
    seedPricedCatalog(db);
    const monthStart = quotaMonth(new Date()).startIso;
    const activeAt = new Date(Date.parse(monthStart) + 10 * 86_400_000).toISOString();
    const stagedAt = new Date(Date.parse(monthStart) + 5 * 86_400_000).toISOString();
    const nowAt = new Date(Date.parse(monthStart) + 20 * 86_400_000).toISOString();
    seed(
      db,
      `INSERT INTO quota_profiles (
         id, version, effective_from, base_quick, base_standard, base_deep,
         rp_per_credit, byok_rate_bps, notes, created_at, created_by
       ) VALUES ('quota-active-mid', 3, ?, 1, 2, 6, 20, 500, NULL, ?, 'test')`,
      activeAt,
      activeAt,
    );
    for (const [planId, monthlyRp] of Object.entries({ free: 2000, pro: 20000, unlimited: null })) {
      seed(
        db,
        "INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES ('quota-active-mid', ?, ?)",
        planId,
        monthlyRp,
      );
    }
    const before = quotaWriteState(db);
    const body = candidate(stagedAt.slice(0, 10));

    await withSystemTime(nowAt, async () => {
      const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", body)).json()) as {
        count: number;
        total: number;
        startsOn: string;
        byokRateBps: number;
      };
      const res = await adminFetch(db, "POST", "/api/quota-versions", { ...body, impact });
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ version: 4, materializedPlans: [] });
    });
    expect(quotaWriteState(db).catalog).toEqual(before.catalog);
  });

  test("the quota calculator exposes a typed unrepresentable-terms error", () => {
    let failure: unknown;
    try {
      quotaTermsForCeiling("free", 1, { rpPerCredit: RP_PER_CREDIT_MAX, byokRateBps: 500 });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(QuotaTermsUnrepresentableError);
    expect(failure).toMatchObject({
      message: `billing catalog cannot express plan 'free': 1 RP at ${RP_PER_CREDIT_MAX} RP per Credit is not a positive whole number of micro-Credits`,
    });
  });

  test("unrepresentable staged terms are a deterministic 400 with no writes", async () => {
    const db = fixture();
    seedPricedCatalog(db);
    const before = quotaWriteState(db);
    const monthStart = quotaMonth(new Date()).startIso;
    const body = {
      ...candidate(monthStart.slice(0, 10)),
      rpPerCredit: RP_PER_CREDIT_MAX,
      monthlyRp: { free: 1, pro: 20000, unlimited: null },
    };

    await withSystemTime(monthStart, async () => {
      const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", body)).json()) as {
        count: number;
        total: number;
        startsOn: string;
        byokRateBps: number;
      };
      const res = await adminFetch(db, "POST", "/api/quota-versions", { ...body, impact });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining("cannot express plan 'free'") });
    });
    expect(quotaWriteState(db)).toEqual(before);
  });

  test("unrepresentable future terms are a deterministic 400 with no writes", async () => {
    const db = fixture();
    seedPricedCatalog(db);
    const before = quotaWriteState(db);
    const body = {
      ...candidate(),
      rpPerCredit: RP_PER_CREDIT_MAX,
      monthlyRp: { free: 1, pro: 20000, unlimited: null },
    };
    const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", body)).json()) as {
      count: number;
      total: number;
      startsOn: string;
      byokRateBps: number;
    };

    const res = await adminFetch(db, "POST", "/api/quota-versions", { ...body, impact });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("cannot express plan 'free'") });
    expect(quotaWriteState(db)).toEqual(before);
  });

  test("a catalog fence conflict rolls back profile, ceilings and audit together", async () => {
    const db = fixture();
    seedPricedCatalog(db);
    const before = quotaWriteState(db);
    const monthStart = quotaMonth(new Date()).startIso;
    const body = {
      ...candidate(monthStart.slice(0, 10)),
      rpPerCredit: 1_000,
      byokRateBps: 300,
    };
    const conflicted = writeBeforePublishBatch(db, () => {
      seedCatalogVersion(db, {
        planId: "free",
        effectiveFrom: monthStart,
        includedCreditMicros: 1,
        rpPerCredit: 1,
        byokRateBps: 0,
      });
    });

    await withSystemTime(monthStart, async () => {
      const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", body)).json()) as {
        count: number;
        total: number;
        startsOn: string;
        byokRateBps: number;
      };
      const res = await adminFetch(conflicted, "POST", "/api/quota-versions", { ...body, impact });
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ error: "internal_error" });
    });

    const after = quotaWriteState(db);
    expect(after.profiles).toEqual(before.profiles);
    expect(after.ceilings).toEqual(before.ceilings);
    expect(after.audit).toEqual(before.audit);
    expect(after.catalog).toHaveLength(before.catalog.length + 1);
  });

  test("reports only catalog versions whose insert changed state", async () => {
    const db = fixture();
    seedPricedCatalog(db);
    const monthStart = quotaMonth(new Date()).startIso;
    const body = {
      ...candidate(monthStart.slice(0, 10)),
      rpPerCredit: 1_000,
      byokRateBps: 300,
    };
    const raced = writeBeforePublishBatch(db, () => {
      seedCatalogVersion(db, {
        planId: "free",
        effectiveFrom: monthStart,
        includedCreditMicros: 2_000_000,
        rpPerCredit: 1_000,
        byokRateBps: 300,
      });
    });

    await withSystemTime(monthStart, async () => {
      const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", body)).json()) as {
        count: number;
        total: number;
        startsOn: string;
        byokRateBps: number;
      };
      const res = await adminFetch(raced, "POST", "/api/quota-versions", { ...body, impact });
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({
        version: 3,
        startsOn: monthStart.slice(0, 10),
        materializedPlans: [
          { planId: "pro", catalogVersionId: `pro:${monthStart}`, effectiveFrom: monthStart },
        ],
      });
    });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM quota_profiles").get()).toEqual({ n: SEEDED_PROFILES + 1 });
  });
});

describe("the console gate", () => {
  test("a login outside the allowlist reads no quota versions", async () => {
    const db = fixture();
    const res = await worker.fetch(
      new Request("https://worker.local/_internal_admin/api/quota-versions", {
        headers: {
          Accept: "application/json",
          Cookie: `${SESSION_COOKIE}=${await createSessionValue("not-an-operator", null, SESSION_SECRET)}`,
        },
      }),
      envFor(db),
    );
    expect(res.status).toBe(404);
  });

  test("a stored version has no edit path at all", async () => {
    const db = fixture();
    const before = db.raw.query("SELECT * FROM quota_profiles WHERE id = 'quota-v1'").get();
    for (const path of ["/api/quota-versions/quota-v1", "/api/quota-versions"]) {
      const res = await adminFetch(db, "PATCH", path, { notes: "rewritten" });
      expect(res.status).toBe(404);
    }
    expect(db.raw.query("SELECT * FROM quota_profiles WHERE id = 'quota-v1'").get()).toEqual(before);
  });
});

describe("the impact preview agrees with the enqueue", () => {
  test("preview count === refusals for the same seed data and the same numbers", async () => {
    const db = fixture();
    seedJudgingProfile(db, { free: 2000, pro: 20, unlimited: null });
    seedWorkspace(db, "ws-over");
    seedSubscription(db, "ws-over", "pro");
    seedUsage(db, "ws-over", 21, "shared");
    // Credit-native admission: the over-ceiling workspace has a covering
    // catalog and no Credits, so the enqueue refuses quota-plan.
    seed(
      db,
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES ('cat-pro', 'pro', ?, 2900, 5, 10, 1, 1000000000, 0, 20, 500, ?)`,
      "2026-10-24T00:00:00.000Z",
      "2026-10-24T00:00:00.000Z",
    );
    seedWorkspace(db, "ws-under");
    seedSubscription(db, "ws-under", "pro");
    seedUsage(db, "ws-under", 18, "byok");
    seed(
      db,
      `INSERT INTO billing_credit_lots (
         id, workspace_id, source, granted_micros, remaining_micros, expires_at,
         sequence, catalog_version_id, source_ref, created_at
       ) VALUES ('lot-under', 'ws-under', 'top_up', 3000000, 3000000, NULL, 1, NULL, NULL, ?)`,
      "2026-10-24T00:00:00.000Z",
    );
    const over = await seedDelivery(db, "ws-over", "app-over", "secret-over", 7001);
    const under = await seedDelivery(db, "ws-under", "app-under", "secret-under", 7002);

    const numbers = {
      effectiveFrom: nextFirst(),
      base: { quick: 1, default: 2, deep: 6 },
      source: { byok: 1, shared: 10 },
      rpPerCredit: 20,
      byokRateBps: 500,
      monthlyRp: { free: 2000, pro: 20, unlimited: null },
    };
    const impact = (await (await adminFetch(db, "POST", "/api/quota-versions/preview", numbers)).json()) as {
      count: number;
      total: number;
    };
    expect(impact.count).toBe(1);
    expect(impact.total).toBe(
      (db.raw.query("SELECT COUNT(*) AS n FROM workspaces WHERE deleted_at IS NULL").get() as { n: number }).n,
    );

    const sent: ReviewJobPayload[] = [];
    const env = envFor(db, sent);
    const body = JSON.stringify(PR_PAYLOAD);
    const refused = await postWebhook("/webhook/ws-over/app-over", body, "secret-over", env);
    expect(refused.status).toBe(200);
    expect(sent).toHaveLength(0);
    expect(db.raw.query("SELECT stage FROM review_failures ORDER BY rowid").all()).toEqual([
      { stage: QUOTA_STAGE },
    ]);
    const failure = db.raw.query("SELECT error FROM review_failures").get() as { error: string };
    expect(failure.error).toContain(QUOTA_PLAN_SKIP_REASON);

    const admitted = await postWebhook("/webhook/ws-under/app-under", body, "secret-under", env);
    expect(admitted.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.targetId).toBe(under.targetId);
    expect(sent.some((message) => message.targetId === over.targetId)).toBe(false);
  });
});

const PR_PAYLOAD = {
  action: "opened",
  number: 42,
  installation: { id: 123 },
  pull_request: { number: 42, state: "open", head: { sha: "abc123" }, user: { login: "alice" } },
  repository: { id: 7001, name: "test-repo", owner: { login: "test-owner" } },
};

async function seedDelivery(
  db: TestD1,
  workspaceId: string,
  appId: string,
  secret: string,
  githubAppId: number,
): Promise<{ targetId: string }> {
  const box = createSecretbox(TEST_KEY);
  const webhookSecretEnc = await box.encryptSecret(secret, `github_apps.webhook_secret_enc:${appId}`);
  const privateKeyEnc = await box.encryptSecret("test-pem", `github_apps.private_key_enc:${appId}`);
  seed(
    db,
    `INSERT INTO github_apps
       (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
        created_by, status, scope, deleted_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'tester', 'active', 'owned', NULL, datetime('now'), datetime('now'))`,
    appId,
    appId,
    githubAppId,
    appId,
    privateKeyEnc,
    webhookSecretEnc,
  );
  seed(db, "INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)", appId, workspaceId);
  // The executing bot: pricing reads its own multiplier, so the delivery needs
  // the row the entity split would have created.
  // The executing bot is a SHARED bot owned by another workspace: the plan
  // allowance and the preview both concern shared bots, and an own bot is
  // admitted with no quota read at all (D15).
  seed(db, "INSERT OR IGNORE INTO workspaces (id, slug, name, created_at) VALUES ('provider', 'provider', 'Provider', datetime('now'))");
  seed(
    db,
    `INSERT OR IGNORE INTO review_bots
       (id, workspace_id, name, scope, shared_at, multiplier, created_at, updated_at)
     VALUES (?, 'provider', ?, 'shared', datetime('now'), 10, datetime('now'), datetime('now'))`,
    appId,
    appId,
  );
  // The install state and the chain the relay walks; one shared bot at position 1.
  seed(db, "INSERT OR REPLACE INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, datetime('now'))", appId, workspaceId);
  seed(db, "INSERT OR REPLACE INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, 1, ?)", appId, workspaceId, appId);
  const targetId = `target-${appId}`;
  seed(
    db,
    `INSERT INTO review_targets
       (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
        review_enabled, review_trigger_mode, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'every_push', 'tester', datetime('now'), datetime('now'))`,
    targetId,
    workspaceId,
    appId,
    appId,
    PR_PAYLOAD.repository.id,
    PR_PAYLOAD.repository.owner.login,
    PR_PAYLOAD.repository.name,
  );
  return { targetId };
}

async function postWebhook(path: string, body: string, secret: string, env: Env): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local${path}`, {
      method: "POST",
      headers: {
        "x-hub-signature-256": await new Webhooks({ secret }).sign(body),
        "x-github-event": "pull_request",
      },
      body,
    }),
    env,
  );
}

describe("GET /_internal_admin/api/quota-versions — plan coverage", () => {
  function fixtureMissing(missing: string[]): TestD1 {
    const db = fixture();
    // The gap must be in the profile JUDGING this month, so it replaces v1 at
    // v1's own instant. The shipped large-base v2 lands on the next 1st and is
    // irrelevant here.
    seed(db, "DELETE FROM quota_profile_plans WHERE profile_id = 'quota-v1'");
    seed(db, "UPDATE quota_profiles SET id = 'quota-gap' WHERE id = 'quota-v1'");
    for (const planId of ["free", "pro", "unlimited"].filter((id) => !missing.includes(id))) {
      seed(
        db,
        "INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES ('quota-gap', ?, 1000)",
        planId,
      );
    }
    return db;
  }

  test("the JUDGING version's gap is reported, ordered, and nothing else is", async () => {
    const db = fixtureMissing(["pro"]);
    const res = await adminFetch(db, "GET", "/api/quota-versions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { judgingVersion: number; uncoveredPlanIds: string[] };
    expect(body.judgingVersion).toBe(1);
    expect(body.uncoveredPlanIds).toEqual(["pro"]);
  });

  test("a gap in a version that does NOT judge this month refuses nothing and is not reported", async () => {
    const db = fixture();
    const month = quotaMonth(new Date());
    seed(
      db,
      `INSERT INTO quota_profiles (
         id, version, effective_from, base_quick, base_standard, base_deep,
         rp_per_credit, notes, created_at, created_by)
       VALUES ('quota-later', 50, ?, 50, 100, 300, 1000, NULL, ?, 'test')`,
      new Date(Date.UTC(new Date(month.endIso).getUTCFullYear(), new Date(month.endIso).getUTCMonth() + 1, 1)).toISOString(),
      month.startIso,
    );
    seed(db, "INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES ('quota-later', 'free', 1000)");
    const res = await adminFetch(db, "GET", "/api/quota-versions");
    const body = (await res.json()) as { judgingVersion: number; uncoveredPlanIds: string[] };
    expect(body.judgingVersion).toBe(1);
    expect(body.uncoveredPlanIds).toEqual([]);
  });

  test("the judging profile and the plan list come from one batch, with no independent read", async () => {
    const db = fixtureMissing(["pro"]);
    const reads = { batches: [] as number[], readsOutsideBatch: 0 };
    const wrapped = new Map<DashboardD1Statement, ReturnType<TestD1["prepare"]>>();
    const probe: DashboardD1 = {
      prepare(sql) {
        const inner = db.prepare(sql);
        const face: DashboardD1Statement = {
          bind(...values) {
            inner.bind(...values);
            return face;
          },
          async first() {
            reads.readsOutsideBatch += 1;
            return inner.first();
          },
          async all() {
            reads.readsOutsideBatch += 1;
            return inner.all();
          },
          async run() {
            reads.readsOutsideBatch += 1;
            return inner.run();
  syncSplitPair(db);
          },
        };
        wrapped.set(face, inner);
        return face;
      },
      async batch(statements) {
        reads.batches.push(statements.length);
        return db.batch(statements.map((statement) => wrapped.get(statement)!));
      },
    };

    const payload = await listQuotaVersions(probe, new Date());

    expect(reads.batches).toEqual([2]);
    expect(reads.readsOutsideBatch).toBe(0);
    expect(payload.judgingVersion).toBe(1);
    expect(payload.uncoveredPlanIds).toEqual(["pro"]);
  });

  test("a covered plan with a null ceiling is covered, not missing", async () => {
    const db = fixtureMissing([]);
    seed(db, "UPDATE quota_profile_plans SET monthly_rp = NULL WHERE profile_id = 'quota-gap' AND plan_id = 'unlimited'");
    const res = await adminFetch(db, "GET", "/api/quota-versions");
    const body = (await res.json()) as { judgingVersion: number; uncoveredPlanIds: string[] };
    expect(body.judgingVersion).toBe(1);
    expect(body.uncoveredPlanIds).toEqual([]);
  });

  test("a month preceding every version is judged by the earliest profile, and its gap is reported", async () => {
    const db = fixture();
    const month = quotaMonth(new Date());
    const start = new Date(month.startIso);
    const nearIso = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)).toISOString();
    const farIso = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 2, 1)).toISOString();
    seed(db, "DELETE FROM quota_profile_plans");
    seed(db, "DELETE FROM quota_profiles");
    seed(
      db,
      `INSERT INTO quota_profiles (
         id, version, effective_from, base_quick, base_standard, base_deep,
         rp_per_credit, notes, created_at, created_by)
       VALUES ('quota-near', 9, ?, 1, 2, 6, 20, NULL, ?, 'test')`,
      nearIso,
      nearIso,
    );
    seed(
      db,
      `INSERT INTO quota_profiles (
         id, version, effective_from, base_quick, base_standard, base_deep,
         rp_per_credit, notes, created_at, created_by)
       VALUES ('quota-far', 10, ?, 1, 2, 6, 20, NULL, ?, 'test')`,
      farIso,
      farIso,
    );
    seed(
      db,
      "INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES ('quota-near', 'free', 1000)",
    );
    seed(
      db,
      "INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES ('quota-near', 'pro', 2000)",
    );
    seed(db, "INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES ('quota-far', 'free', 3000)");
    const res = await adminFetch(db, "GET", "/api/quota-versions");
    const body = (await res.json()) as { judgingVersion: number; uncoveredPlanIds: string[] };
    expect(body.judgingVersion).toBe(9);
    expect(body.uncoveredPlanIds).toEqual(["unlimited"]);
  });

  test("an empty profile table renders the form instead of throwing, so version 1 can be published", async () => {
    const db = fixture();
    seed(db, "DELETE FROM quota_profile_plans");
    seed(db, "DELETE FROM quota_profiles");
    const res = await adminFetch(db, "GET", "/api/quota-versions");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      judgingVersion: null,
      nextVersion: 1,
      plans: [
        { id: "free", name: "Free" },
        { id: "pro", name: "Pro" },
        { id: "unlimited", name: "Unlimited" },
      ],
      versions: [],
      uncoveredPlanIds: ["free", "pro", "unlimited"],
    });
  });
});
