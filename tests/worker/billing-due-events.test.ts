import { describe, expect, test } from "bun:test";
import type { D1Database, ExecutionContext, ScheduledController } from "@cloudflare/workers-types";
import "../helpers/cloudflare-workers-mock";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { BILLING_EVENT_VERSION } from "../../src/contracts/billing";
import { applyBillingEvent, applyDueBillingEvents } from "../../src/store/billing-events";
import { defaultSweepLog } from "../../src/worker/sweep";
import { defaultReconcileLog } from "../../src/worker/lifecycle-reconcile";

const NOOP_CONTROLLER = {} as ScheduledController;
const NOOP_CTX = {} as ExecutionContext;
const WORKSPACE = "default";
const DAY_MS = 86_400_000;

function envFor(db: unknown, mode: "saas" | "self-hosted"): Env {
  return {
    REVIEW_QUEUE: { send: async () => {}, metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }) },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: mode,
    DB: db as D1Database,
  } as unknown as Env;
}

/** One canonical event delivered at `now`, exactly as the inbox receives it. */
async function deliver(
  db: TestD1,
  event: {
    sourceEventId: string;
    sequence: number;
    type: string;
    effectiveAt: string;
    payload: Record<string, unknown>;
    source?: "gateway" | "system";
  },
  now: Date,
): Promise<void> {
  const outcome = await applyBillingEvent(
    db,
    {
      event: {
        version: BILLING_EVENT_VERSION,
        source: event.source ?? "gateway",
        sourceEventId: event.sourceEventId,
        workspaceId: WORKSPACE,
        sequence: event.sequence,
        type: event.type,
        occurredAt: event.effectiveAt,
        effectiveAt: event.effectiveAt,
        payload: event.payload,
      },
    },
    now,
  );
  if (!("kind" in outcome) || (outcome.kind !== "applied" && outcome.kind !== "deferred")) {
    throw new Error(`fixture event ${event.sourceEventId} did not land: ${JSON.stringify(outcome)}`);
  }
}

function subscription(db: TestD1): { status: string; current_period_start: string | null } | null {
  return (
    db.raw
      .query("SELECT status, current_period_start FROM workspace_subscriptions WHERE workspace_id = ?")
      .get(WORKSPACE) as { status: string; current_period_start: string | null } | null
  );
}

function pendingDeferred(db: TestD1): number {
  return (
    db.raw
      .query(
        "SELECT COUNT(*) AS n FROM billing_deferred_events WHERE applied_at IS NULL AND superseded_at IS NULL",
      )
      .get() as { n: number }
  ).n;
}

function processedDeferred(db: TestD1): number {
  return (
    db.raw
      .query("SELECT COUNT(*) AS n FROM billing_deferred_events WHERE superseded_at IS NOT NULL")
      .get() as { n: number }
  ).n;
}

/** Deliver one renewal for a period that begins at `periodStart`. */
async function deliverRenewal(
  db: TestD1,
  index: number,
  periodStart: string,
  now: Date,
  planId = "pro",
): Promise<void> {
  await deliver(
    db,
    {
      sourceEventId: `evt-renew-${index}`,
      sequence: index + 2,
      type: "subscription.renewed",
      effectiveAt: periodStart,
      payload: {
        subscriptionRef: "sub-1",
        planId,
        periodStart,
        periodEnd: new Date(Date.parse(periodStart) + 30 * DAY_MS).toISOString(),
      },
    },
    now,
  );
}

/** A tenant on Pro at `startedAt`, before any deferral. */
async function tenantOnPro(startedAt: string): Promise<TestD1> {
  const db = createMigratedTestD1();
  await deliver(
    db,
    {
      sourceEventId: "evt-start",
      sequence: 1,
      type: "subscription.started",
      effectiveAt: startedAt,
      payload: {
        subscriptionRef: "sub-1",
        planId: "pro",
        periodStart: startedAt,
        periodEnd: new Date(Date.parse(startedAt) + 30 * DAY_MS).toISOString(),
      },
    },
    new Date(startedAt),
  );
  return db;
}


/**
 * One tenant with a `subscription.started` whose period began at `periodStart`.
 * Delivered at `deliveredAt` (before that instant), so the inbox defers it: the
 * row is real due work that has not been attempted yet.
 *
 * The row is written directly because the current intake validates a future
 * period's terms before acknowledging it: this fixture reconstructs the
 * deferrals an earlier deployment already accepted, which the scan must still
 * serve.
 */
async function seedDeferredStarted(
  db: TestD1,
  workspaceId: string,
  planId: string,
  periodStart: string,
  deliveredAt: Date,
): Promise<void> {
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)")
    .run(workspaceId, workspaceId, workspaceId, deliveredAt.toISOString());
  seedLegacyDeferredEvent(db, {
    workspaceId,
    sourceEventId: `evt-${workspaceId}`,
    sequence: 1,
    type: "subscription.started",
    planId,
    periodStart,
    deliveredAt,
  });
}

/** A deferred event as an earlier deployment recorded it, before intake pricing. */
function seedLegacyDeferredEvent(
  db: TestD1,
  input: {
    workspaceId: string;
    sourceEventId: string;
    sequence: number;
    type: "subscription.started" | "subscription.renewed";
    planId: string;
    periodStart: string;
    deliveredAt: Date;
  },
): void {
  const periodEnd = new Date(Date.parse(input.periodStart) + 30 * DAY_MS).toISOString();
  const receivedAt = input.deliveredAt.toISOString();
  db.raw
    .prepare(
      `INSERT INTO billing_events (
         source, source_event_id, workspace_id, sequence, type, occurred_at,
         effective_at, payload, payload_hash, outcome, received_at
       ) VALUES ('gateway', ?, ?, ?, ?, ?, ?, ?, 'legacy-seed', 'deferred', ?)`,
    )
    .run(
      input.sourceEventId,
      input.workspaceId,
      input.sequence,
      input.type,
      input.periodStart,
      input.periodStart,
      JSON.stringify({
        subscriptionRef: "sub-1",
        planId: input.planId,
        periodStart: input.periodStart,
        periodEnd,
      }),
      receivedAt,
    );
  db.raw
    .prepare(
      `INSERT INTO billing_deferred_events (source, source_event_id, workspace_id, due_at)
       VALUES ('gateway', ?, ?, ?)`,
    )
    .run(input.sourceEventId, input.workspaceId, input.periodStart);
}

/** The workspaces whose subscription period starts at exactly `periodStart`. */
function appliedAt(db: TestD1, periodStart: string): number {
  return (
    db.raw
      .query("SELECT COUNT(*) AS n FROM workspace_subscriptions WHERE current_period_start = ?")
      .get(periodStart) as { n: number }
  ).n;
}

/**
 * Make plan `late-pro` priceable: the plan row the catalog derives terms from,
 * plus its quota ceiling in every profile. Before this the catalog throws, so a
 * deferred row on that plan is a failed attempt that a later tick can repair.
 */
function enableLatePro(db: TestD1): void {
  db.raw
    .prepare(
      "INSERT INTO plans (id, name, monthly_price_cents, included_members, created_at, sellable) VALUES ('late-pro', 'Late Pro', NULL, 5, ?, 1)",
    )
    .run(new Date().toISOString());
  for (const profileId of ["quota-v1", "quota-v2-large-base"]) {
    db.raw
      .prepare("INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES (?, 'late-pro', 20000)")
      .run(profileId);
  }
}

/** A DB whose only failing statement is the deferred-billing scan. */
function withBillingFault(db: TestD1): TestD1 {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          if (query.includes("billing_deferred_events")) {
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

/** A tenant on Pro, with one future renewal already recorded as deferred. */
async function tenantWithDeferredRenewal(): Promise<{ db: TestD1; periodStart: string }> {
  const db = createMigratedTestD1();
  const now = new Date();
  const startedAt = new Date(now.getTime() - 600_000).toISOString();
  await deliver(
    db,
    {
      sourceEventId: "evt-start",
      sequence: 1,
      type: "subscription.started",
      effectiveAt: startedAt,
      payload: {
        subscriptionRef: "sub-1",
        planId: "pro",
        periodStart: startedAt,
        periodEnd: new Date(Date.parse(startedAt) + 30 * DAY_MS).toISOString(),
      },
    },
    new Date(now.getTime() - 600_000),
  );
  const periodStart = new Date(now.getTime() - 200_000).toISOString();
  // Delivered before its period begins, so the inbox defers it.
  await deliverRenewal(db, 0, periodStart, new Date(now.getTime() - 400_000));
  expect(subscription(db)?.current_period_start).toBe(startedAt);
  expect(pendingDeferred(db)).toBe(1);
  return { db, periodStart };
}

describe("scheduled due-event reconciliation", () => {
  test("a SaaS tick applies a deferred renewal whose period has begun", async () => {
    const { db, periodStart } = await tenantWithDeferredRenewal();

    await worker.scheduled(NOOP_CONTROLLER, envFor(db, "saas"), NOOP_CTX);

    expect(subscription(db)).toMatchObject({ status: "active", current_period_start: periodStart });
    expect(pendingDeferred(db)).toBe(0);
    expect(
      db.raw
        .query("SELECT remaining_micros FROM billing_credit_lots WHERE id = ?")
        .get(`subscription:${WORKSPACE}:sub-1:${periodStart}`),
    ).not.toBeNull();
  });

  test("a self-hosted tick leaves the deferred renewal pending and the period unchanged", async () => {
    const { db } = await tenantWithDeferredRenewal();
    const before = subscription(db);

    await worker.scheduled(NOOP_CONTROLLER, envFor(db, "self-hosted"), NOOP_CTX);

    expect(subscription(db)).toEqual(before);
    expect(pendingDeferred(db)).toBe(1);
  });

  test("a backlog above the row cap leaves the remainder pending for the next tick", async () => {
    const db = createMigratedTestD1();
    const now = new Date();
    const startedAt = new Date(now.getTime() - 10 * DAY_MS).toISOString();
    await deliver(
      db,
      {
        sourceEventId: "evt-start",
        sequence: 1,
        type: "subscription.started",
        effectiveAt: startedAt,
        payload: {
          subscriptionRef: "sub-1",
          planId: "pro",
          periodStart: startedAt,
          periodEnd: new Date(Date.parse(startedAt) + 30 * DAY_MS).toISOString(),
        },
      },
      new Date(now.getTime() - 10 * DAY_MS),
    );
    const deliveries = new Date(now.getTime() - 5 * DAY_MS);
    for (let index = 0; index < 105; index++) {
      const periodStart = new Date(now.getTime() - 4 * DAY_MS + index * 60_000).toISOString();
      await deliverRenewal(db, index, periodStart, deliveries);
    }
    expect(pendingDeferred(db)).toBe(105);
    // A later applied expiry supersedes every pending renewal: cheap, real work
    // that still exercises the scan and the cap.
    await deliver(
      db,
      {
        sourceEventId: "evt-expired",
        sequence: 200,
        type: "subscription.expired",
        effectiveAt: new Date(now.getTime() - 1 * DAY_MS).toISOString(),
        payload: { subscriptionRef: "sub-1" },
        source: "system",
      },
      new Date(now.getTime() - 1 * DAY_MS),
    );

    const warnEvents: string[] = [];
    const originalWarn = defaultSweepLog.warn;
    defaultSweepLog.warn = (fields) =>
      void warnEvents.push(typeof fields.event === "string" ? fields.event : "");
    try {
      await worker.scheduled(NOOP_CONTROLLER, envFor(db, "saas"), NOOP_CTX);
    } finally {
      defaultSweepLog.warn = originalWarn;
    }
    expect(processedDeferred(db)).toBe(100);
    expect(pendingDeferred(db)).toBe(5);
    expect(warnEvents).toContain("ops_billing_due_reconcile_capped");

    await worker.scheduled(NOOP_CONTROLLER, envFor(db, "saas"), NOOP_CTX);
    expect(processedDeferred(db)).toBe(105);
    expect(pendingDeferred(db)).toBe(0);
  });

  test("rows that keep failing yield the next tick to a valid renewal behind them", async () => {
    const now = new Date();
    const startedAt = new Date(now.getTime() - 10 * DAY_MS).toISOString();
    const db = await tenantOnPro(startedAt);
    const deliveredAt = new Date(now.getTime() - 5 * DAY_MS);

    // One hundred renewals whose plan the catalog cannot price. Each is a
    // deferral an earlier deployment already accepted; the current intake would
    // refuse it, but the scan must still isolate the row instead of aborting.
    for (let index = 0; index < 100; index++) {
      const periodStart = new Date(now.getTime() - 4 * DAY_MS + index * 60_000).toISOString();
      seedLegacyDeferredEvent(db, {
        workspaceId: WORKSPACE,
        sourceEventId: `evt-renew-${index}`,
        sequence: index + 2,
        type: "subscription.renewed",
        planId: "ghost-plan",
        periodStart,
        deliveredAt,
      });
    }
    // The valid renewal is due LAST: its period started a day ago, well after
    // every failing row. Under a due-time-only order it would never be reached.
    const validStart = new Date(now.getTime() - DAY_MS).toISOString();
    await deliverRenewal(db, 100, validStart, new Date(now.getTime() - 2 * DAY_MS));
    expect(pendingDeferred(db)).toBe(101);

    // Tick 1 fills the cap with the failing rows; the valid renewal is untouched.
    await worker.scheduled(NOOP_CONTROLLER, envFor(db, "saas"), NOOP_CTX);
    expect(subscription(db)?.current_period_start).toBe(startedAt);
    expect(
      db.raw
        .query("SELECT COUNT(*) AS n FROM billing_deferred_events WHERE last_attempt_at IS NOT NULL")
        .get(),
    ).toEqual({ n: 100 });

    // Tick 2 must reach the valid renewal: the attempted rows sort behind it.
    await worker.scheduled(NOOP_CONTROLLER, envFor(db, "saas"), NOOP_CTX);
    expect(subscription(db)?.current_period_start).toBe(validStart);
    expect(
      db.raw
        .query("SELECT remaining_micros FROM billing_credit_lots WHERE id = ?")
        .get(`subscription:${WORKSPACE}:sub-1:${validStart}`),
    ).not.toBeNull();
  });

  test("a row-local write failure keeps the row pending without starving the rest of the batch", async () => {
    const now = new Date();
    const db = createMigratedTestD1();
    // Give the plan a covering snapshot first: this test is about row-local
    // write isolation, not the catalog cold start.
    await deliver(
      db,
      {
        sourceEventId: "evt-cover",
        sequence: 1,
        type: "subscription.started",
        effectiveAt: now.toISOString(),
        payload: {
          subscriptionRef: "sub-cover",
          planId: "pro",
          periodStart: now.toISOString(),
          periodEnd: new Date(now.getTime() + 30 * DAY_MS).toISOString(),
        },
      },
      now,
    );
    // Two tenants, each with a deferral that is due when the scan runs. Their
    // periods are distinct, so neither row can supersede the other.
    const deliveredAt = new Date(now.getTime() - 3_600_000);
    for (const [workspaceId, offsetMs] of [
      ["ws-fault", 60_000],
      ["ws-behind", 120_000],
    ] as const) {
      seedDeferredStarted(
        db,
        workspaceId,
        "pro",
        new Date(now.getTime() + offsetMs).toISOString(),
        deliveredAt,
      );
    }
    expect(pendingDeferred(db)).toBe(2);

    // The first row's batch (the earlier one) fails once; the second must
    // still be applied by the same tick.
    let failed = false;
    const flaky = new Proxy(db, {
      get(target, prop) {
        if (prop === "batch") {
          return (statements: unknown[]) => {
            if (!failed) {
              failed = true;
              throw new Error("D1_ERROR: internal error");
            }
            return target.batch(statements as never);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as TestD1;

    const first = await applyDueBillingEvents(flaky, new Date(now.getTime() + 180_000));
    expect(first).toEqual({ examined: 2, applied: 1, superseded: 0, stillDeferred: 1 });

    const rows = db.raw
      .query(
        "SELECT workspace_id, applied_at, last_attempt_at FROM billing_deferred_events ORDER BY due_at",
      )
      .all() as Array<{ workspace_id: string; applied_at: string | null; last_attempt_at: string | null }>;
    expect(rows[0]?.workspace_id).toBe("ws-fault");
    expect(rows[0]?.applied_at).toBeNull();
    expect(rows[0]?.last_attempt_at).not.toBeNull();
    expect(rows[1]?.applied_at).not.toBeNull();

    // The failed row keeps its retry position and applies on a later tick.
    const second = await applyDueBillingEvents(db, new Date(now.getTime() + 240_000));
    expect(second).toEqual({ examined: 1, applied: 1, superseded: 0, stillDeferred: 0 });
    expect(pendingDeferred(db)).toBe(0);
  });

  test("a billing failure is logged at error level, redacted, and the sibling cron lanes still run", async () => {
    const { db } = await tenantWithDeferredRenewal();
    const errors: Array<Record<string, unknown>> = [];
    const warnings: Array<Record<string, unknown>> = [];
    const infoEvents: string[] = [];
    const eventOf = (fields: Record<string, unknown>): string =>
      typeof fields.event === "string" ? fields.event : "";
    const originalError = console.error;
    const originalWarn = console.warn;
    const originalLifecycleInfo = defaultReconcileLog.info;
    console.error = (record: unknown) => {
      if (record !== null && typeof record === "object") errors.push(record as Record<string, unknown>);
    };
    console.warn = (record: unknown) => {
      if (record !== null && typeof record === "object") warnings.push(record as Record<string, unknown>);
    };
    defaultReconcileLog.info = (fields) => void infoEvents.push(eventOf({ ...fields }));
    try {
      await worker.scheduled(NOOP_CONTROLLER, envFor(withBillingFault(db), "saas"), NOOP_CTX);
    } finally {
      console.error = originalError;
      console.warn = originalWarn;
      defaultReconcileLog.info = originalLifecycleInfo;
    }

    const failed = errors.filter((line) => line.event === "ops_billing_due_reconcile_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.detail).toBe("due-event scan failed");
    expect(Object.keys(failed[0]!).sort()).toEqual(["detail", "event", "msg"].sort());
    const rendered = JSON.stringify(failed);
    for (const marker of ["D1_ERROR", "ws_secret_holder", "billing-owner@example.invalid"]) {
      expect(rendered).not.toContain(marker);
    }
    expect(warnings.some((line) => line.event === "ops_billing_due_reconcile_failed")).toBe(false);
    // The lifecycle lane is the tick's next step: its completion proves the
    // billing fault did not abort the invocation.
    expect(infoEvents).toContain("ops_lifecycle_reconcile");
    expect(pendingDeferred(db)).toBe(1);
  });
});

describe("due selection keeps retries and fresh work in the same batch", () => {
  test("50 repairable retries and 100 new due rows are both served in one tick", async () => {
    const now = new Date();
    const deliveredAt = new Date(now.getTime() - 3_600_000);
    const db = createMigratedTestD1();

    // The retry rows fail on the first tick: their plan is not priceable yet.
    const retryStart = new Date(now.getTime() - 240_000).toISOString();
    for (let index = 0; index < 50; index++) {
      await seedDeferredStarted(db, `ws-retry-${index}`, "late-pro", retryStart, deliveredAt);
    }
    // A full batch of brand-new due work arrives at the same time. Its period
    // starts close to the write clock, so the catalog can price it.
    const freshStart = new Date(now.getTime() - 60_000).toISOString();
    for (let index = 0; index < 100; index++) {
      await seedDeferredStarted(db, `ws-fresh-${index}`, "pro", freshStart, deliveredAt);
    }

    await worker.scheduled(NOOP_CONTROLLER, envFor(db, "saas"), NOOP_CTX);
    // One batch contained BOTH kinds: 50 retries were attempted (and failed)
    // while the fresh half was applied.
    expect(
      db.raw
        .query("SELECT COUNT(*) AS n FROM billing_deferred_events WHERE last_attempt_at IS NOT NULL")
        .get(),
    ).toEqual({ n: 100 });
    expect(appliedAt(db, freshStart)).toBe(50);
    expect(appliedAt(db, retryStart)).toBe(0);

    // The configuration fault is fixed; the next tick must retry them.
    enableLatePro(db);
    await worker.scheduled(NOOP_CONTROLLER, envFor(db, "saas"), NOOP_CTX);
    expect(appliedAt(db, retryStart)).toBe(50);
    expect(appliedAt(db, freshStart)).toBe(100);
  });

  test("a repaired retry is served within a bounded number of ticks while 100 new rows arrive each tick", async () => {
    const now = new Date();
    const deliveredAt = new Date(now.getTime() - 3_600_000);
    const db = createMigratedTestD1();
    const retryStart = new Date(now.getTime() - 240_000).toISOString();
    for (let index = 0; index < 50; index++) {
      await seedDeferredStarted(db, `ws-retry-${index}`, "late-pro", retryStart, deliveredAt);
    }

    const tick = async (index: number): Promise<void> => {
      const freshStart = new Date(now.getTime() - 60_000 + index * 1000).toISOString();
      for (let row = 0; row < 100; row++) {
        await seedDeferredStarted(db, `ws-fresh-${index}-${row}`, "pro", freshStart, deliveredAt);
      }
      await worker.scheduled(NOOP_CONTROLLER, envFor(db, "saas"), NOOP_CTX);
    };

    await tick(0);
    expect(appliedAt(db, retryStart)).toBe(0);
    enableLatePro(db);
    // Exactly one further tick, even though 100 more rows arrived for it.
    await tick(1);
    expect(appliedAt(db, retryStart)).toBe(50);
  });
});
