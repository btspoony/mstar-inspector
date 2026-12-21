import { describe, expect, test } from "bun:test";
import type { D1Database, ExecutionContext, ScheduledController } from "@cloudflare/workers-types";
import "../helpers/cloudflare-workers-mock";
import worker, { CHECK_RECOVERY_CRON } from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { defaultReconcileLog } from "../../src/worker/lifecycle-reconcile";
import { defaultCheckReconcileLog } from "../../src/worker/check-reconcile";
import { setMaintenanceMode } from "../../src/dashboard/runtime-config-store";

const NOOP_CTX = {} as ExecutionContext;
const QUARTER_HOUR_CRON = "*/15 * * * *";
const DAY_MS = 86_400_000;

function envFor(db: unknown, mode: "saas" | "self-hosted"): Env {
  return {
    REVIEW_QUEUE: { send: async () => {}, metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }) },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: mode,
    DB: db as D1Database,
  } as unknown as Env;
}

type CrossingFixture = {
  db: TestD1;
  coveringEffectiveFrom: string;
  profileEffectiveFrom: string;
};

/**
 * A migrated DB with one covering Free snapshot under the legacy quota terms
 * and a newer active quota profile whose terms differ, so the next SaaS tick
 * has exactly one due crossing.
 */
function seedCrossing(): CrossingFixture {
  const db = createMigratedTestD1();
  db.raw.prepare("DELETE FROM quota_profile_plans WHERE profile_id = 'quota-v2-large-base'").run();
  db.raw.prepare("DELETE FROM quota_profiles WHERE id = 'quota-v2-large-base'").run();

  const now = Date.now();
  const coveringEffectiveFrom = new Date(now - 2 * DAY_MS).toISOString();
  const profileEffectiveFrom = new Date(now - DAY_MS).toISOString();

  db.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members,
         apps_per_workspace, shared_bot_allowed, included_credit_micros,
         credits_unlimited, rp_per_credit, byok_rate_bps, created_at
       ) VALUES (?, 'free', ?, 0, 5, 0, 1, 100000000, 0, 20, 500, ?)`,
    )
    .run(`free:${coveringEffectiveFrom}`, coveringEffectiveFrom, coveringEffectiveFrom);

  const version = (
    db.raw.query("SELECT COALESCE(MAX(version), 0) + 1 AS n FROM quota_profiles").get() as { n: number }
  ).n;
  db.raw
    .prepare(
      `INSERT INTO quota_profiles (
         id, version, effective_from, base_quick, base_standard, base_deep,
         rp_per_credit, byok_rate_bps, notes, created_at, created_by
       ) VALUES ('quota-crossing-v2', ?, ?, 50, 100, 300, 1000, 300, NULL, ?, 'test')`,
    )
    .run(version, profileEffectiveFrom, profileEffectiveFrom);
  for (const [planId, monthlyRp] of [
    ["free", 2_000],
    ["pro", 20_000],
    ["unlimited", null],
  ] as const) {
    db.raw
      .prepare("INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES ('quota-crossing-v2', ?, ?)")
      .run(planId, monthlyRp);
  }
  return { db, coveringEffectiveFrom, profileEffectiveFrom };
}

type CatalogRow = {
  id: string;
  plan_id: string;
  effective_from: string;
  price_cents: number | null;
  included_members: number;
  apps_per_workspace: number | null;
  shared_bot_allowed: number;
  included_credit_micros: number | null;
  credits_unlimited: number;
  rp_per_credit: number;
  byok_rate_bps: number;
};

function catalogRows(db: TestD1): CatalogRow[] {
  return db.raw
    .query(
      `SELECT id, plan_id, effective_from, price_cents, included_members,
              apps_per_workspace, shared_bot_allowed, included_credit_micros,
              credits_unlimited, rp_per_credit, byok_rate_bps
         FROM billing_catalog_versions ORDER BY plan_id, effective_from`,
    )
    .all() as CatalogRow[];
}

function expectedCrossing(profileEffectiveFrom: string): CatalogRow {
  return {
    id: `free:${profileEffectiveFrom}`,
    plan_id: "free",
    effective_from: profileEffectiveFrom,
    price_cents: 0,
    included_members: 5,
    apps_per_workspace: 0,
    shared_bot_allowed: 1,
    included_credit_micros: 2_000_000,
    credits_unlimited: 0,
    rp_per_credit: 1000,
    byok_rate_bps: 300,
  };
}

/** A DB whose quota-profile read fails with a sensitive driver message. */
function withQuotaProfileFault(db: TestD1): TestD1 {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          if (/FROM\s+quota_profiles/i.test(query)) {
            throw new Error("D1_ERROR: tenant=ws_secret_holder billing-owner@example.invalid");
          }
          return target.prepare(query);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as TestD1;
}

/** A DB that records every SQL statement it prepares. */
function withQuerySpy(db: TestD1): { db: TestD1; queries: string[] } {
  const queries: string[] = [];
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          queries.push(query);
          return target.prepare(query);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as TestD1;
  return { db: wrapped, queries };
}

describe("scheduled catalog crossing", () => {
  test("a SaaS quarter-hour tick materializes a due crossing and preserves history", async () => {
    const { db, coveringEffectiveFrom, profileEffectiveFrom } = seedCrossing();
    const before = catalogRows(db);
    expect(before).toHaveLength(1);
    expect(before[0]!.id).toBe(`free:${coveringEffectiveFrom}`);

    await worker.scheduled(
      { cron: QUARTER_HOUR_CRON } as ScheduledController,
      envFor(db, "saas"),
      NOOP_CTX,
    );

    const after = catalogRows(db);
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toEqual(expectedCrossing(profileEffectiveFrom));
  });

  test("a SaaS minute Check tick materializes a due crossing before the Check lane returns", async () => {
    const { db, profileEffectiveFrom } = seedCrossing();
    const originalCheckInfo = defaultCheckReconcileLog.info;
    const checkEvents: string[] = [];
    defaultCheckReconcileLog.info = (fields) => void checkEvents.push(String(fields.event));
    try {
      await worker.scheduled(
        { cron: CHECK_RECOVERY_CRON } as ScheduledController,
        envFor(db, "saas"),
        NOOP_CTX,
      );
    } finally {
      defaultCheckReconcileLog.info = originalCheckInfo;
    }

    expect(checkEvents).toContain("ops_check_reconcile");
    expect(catalogRows(db)).toHaveLength(2);
    expect(catalogRows(db)[1]).toEqual(expectedCrossing(profileEffectiveFrom));
  });

  test("a second SaaS tick is idempotent", async () => {
    const { db, profileEffectiveFrom } = seedCrossing();
    await worker.scheduled(
      { cron: QUARTER_HOUR_CRON } as ScheduledController,
      envFor(db, "saas"),
      NOOP_CTX,
    );
    const afterFirst = catalogRows(db);
    expect(afterFirst).toHaveLength(2);
    expect(afterFirst[1]).toEqual(expectedCrossing(profileEffectiveFrom));

    await worker.scheduled(
      { cron: CHECK_RECOVERY_CRON } as ScheduledController,
      envFor(db, "saas"),
      NOOP_CTX,
    );
    expect(catalogRows(db)).toEqual(afterFirst);
  });

  test("a quarter-hour crossing failure warns with closed fields and sibling lanes still run", async () => {
    const { db } = seedCrossing();
    const originalWarn = console.warn;
    const originalLifecycleInfo = defaultReconcileLog.info;
    const warnings: Array<Record<string, unknown>> = [];
    const lifecycleEvents: string[] = [];
    console.warn = (record: unknown) => {
      if (record !== null && typeof record === "object") warnings.push(record as Record<string, unknown>);
    };
    defaultReconcileLog.info = (fields) => void lifecycleEvents.push(String(fields.event));
    try {
      await expect(
        worker.scheduled(
          { cron: QUARTER_HOUR_CRON } as ScheduledController,
          envFor(withQuotaProfileFault(db), "saas"),
          NOOP_CTX,
        ),
      ).resolves.toBeUndefined();
    } finally {
      console.warn = originalWarn;
      defaultReconcileLog.info = originalLifecycleInfo;
    }

    const failed = warnings.filter((line) => line.event === "ops_catalog_crossing_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      event: "ops_catalog_crossing_failed",
      detail: "catalog crossing failed",
    });
    expect(Object.keys(failed[0]!).sort()).toEqual(["detail", "event", "msg"]);
    const rendered = JSON.stringify(failed);
    for (const marker of ["D1_ERROR", "ws_secret_holder", "billing-owner@example.invalid"]) {
      expect(rendered).not.toContain(marker);
    }
    expect(lifecycleEvents).toContain("ops_lifecycle_reconcile");
    expect(catalogRows(db)).toHaveLength(1);
  });

  test("a minute Check crossing failure warns and the Check lane still completes", async () => {
    const { db } = seedCrossing();
    const originalWarn = console.warn;
    const originalCheckInfo = defaultCheckReconcileLog.info;
    const warnings: Array<Record<string, unknown>> = [];
    const checkEvents: string[] = [];
    console.warn = (record: unknown) => {
      if (record !== null && typeof record === "object") warnings.push(record as Record<string, unknown>);
    };
    defaultCheckReconcileLog.info = (fields) => void checkEvents.push(String(fields.event));
    try {
      await expect(
        worker.scheduled(
          { cron: CHECK_RECOVERY_CRON } as ScheduledController,
          envFor(withQuotaProfileFault(db), "saas"),
          NOOP_CTX,
        ),
      ).resolves.toBeUndefined();
    } finally {
      console.warn = originalWarn;
      defaultCheckReconcileLog.info = originalCheckInfo;
    }

    expect(warnings.filter((line) => line.event === "ops_catalog_crossing_failed")).toHaveLength(1);
    expect(checkEvents).toContain("ops_check_reconcile");
    expect(catalogRows(db)).toHaveLength(1);
  });

  test("a self-hosted tick performs no commercial catalog query or write", async () => {
    const { db } = seedCrossing();
    const { db: spiedDb, queries } = withQuerySpy(db);
    const env = envFor(spiedDb, "self-hosted");

    await worker.scheduled({ cron: QUARTER_HOUR_CRON } as ScheduledController, env, NOOP_CTX);
    await worker.scheduled({ cron: CHECK_RECOVERY_CRON } as ScheduledController, env, NOOP_CTX);

    expect(queries.length).toBeGreaterThan(0);
    const commercial = /quota_profiles|quota_profile_plans|billing_catalog_versions|billing_catalog_sync|billing_deferred_events/i;
    expect(queries.filter((query) => commercial.test(query))).toEqual([]);
    expect(catalogRows(db)).toHaveLength(1);
  });

  test("a closed maintenance window skips the crossing lane on SaaS ticks", async () => {
    const { db } = seedCrossing();
    await setMaintenanceMode(db, { enabled: true, reason: "backfill", actor: "tester" }, new Date().toISOString());

    await worker.scheduled({ cron: QUARTER_HOUR_CRON } as ScheduledController, envFor(db, "saas"), NOOP_CTX);
    await worker.scheduled({ cron: CHECK_RECOVERY_CRON } as ScheduledController, envFor(db, "saas"), NOOP_CTX);

    expect(catalogRows(db)).toHaveLength(1);
  });
});
