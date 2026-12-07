import { describe, expect, test } from "bun:test";
import type { D1Database, ExecutionContext, ScheduledController } from "@cloudflare/workers-types";
import "../helpers/cloudflare-workers-mock";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { defaultSweepLog } from "../../src/worker/sweep";

const NOOP_CONTROLLER = {} as ScheduledController;
const NOOP_CTX = {} as ExecutionContext;

function envFor(db: unknown, mode: "saas" | "self-hosted"): Env {
  return {
    REVIEW_QUEUE: { send: async () => {}, metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }) },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: mode,
    DB: db as D1Database,
  } as unknown as Env;
}

/**
 * A DB proxy recording every statement that names the deferred billing table —
 * the one read the reconciliation pass is.
 */
function spyingDb(db: TestD1, failDueRead = false): { db: TestD1; dueReads: () => number } {
  let dueReads = 0;
  const spy = {
    prepare(query: string) {
      if (query.includes("billing_deferred_events")) {
        dueReads += 1;
        if (failDueRead) throw new Error("d1 down on billing");
      }
      return db.prepare(query);
    },
    batch: (statements: never[]) => db.batch(statements),
  } as unknown as TestD1;
  return { db: spy, dueReads: () => dueReads };
}

describe("scheduled due-event reconciliation", () => {
  test("a SaaS deployment scans the deferred billing inbox", async () => {
    const spy = spyingDb(createMigratedTestD1());
    await worker.scheduled(NOOP_CONTROLLER, envFor(spy.db, "saas"), NOOP_CTX);
    expect(spy.dueReads()).toBeGreaterThan(0);
  });

  test("a self-hosted deployment never touches the billing inbox", async () => {
    const spy = spyingDb(createMigratedTestD1());
    await worker.scheduled(NOOP_CONTROLLER, envFor(spy.db, "self-hosted"), NOOP_CTX);
    expect(spy.dueReads()).toBe(0);
  });

  test("a failing reconciliation logs once and leaves the rest of the tick intact", async () => {
    const spy = spyingDb(createMigratedTestD1(), true);
    const warnCalls: Array<{ fields: Record<string, unknown> }> = [];
    const originalWarn = defaultSweepLog.warn;
    defaultSweepLog.warn = (fields) => void warnCalls.push({ fields: fields as Record<string, unknown> });
    try {
      await expect(
        worker.scheduled(NOOP_CONTROLLER, envFor(spy.db, "saas"), NOOP_CTX),
      ).resolves.toBeUndefined();
    } finally {
      defaultSweepLog.warn = originalWarn;
    }
    const failure = warnCalls.find((call) => call.fields.event === "ops_billing_due_reconcile_failed");
    expect(failure?.fields.detail).toContain("d1 down on billing");
  });

  test("the reconciliation stops early when nothing is due", async () => {
    const spy = spyingDb(createMigratedTestD1());
    await worker.scheduled(NOOP_CONTROLLER, envFor(spy.db, "saas"), NOOP_CTX);
    // One scan, no repeats: the pass returns as soon as the inbox is empty.
    expect(spy.dueReads()).toBe(1);
  });
});
