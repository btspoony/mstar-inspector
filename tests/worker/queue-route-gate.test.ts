import { afterAll, describe, expect, mock, test } from "bun:test";
import type { ExecutionContext, MessageBatch } from "@cloudflare/workers-types";
import "../helpers/cloudflare-workers-mock";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { appendAttemptEvents } from "../../src/store/attempt-log-store";
import { QUEUE_MAX_ATTEMPTS } from "../../src/store/failure-store";

const { default: worker, runReviewQueueBatch } = await import("../../src/worker/index");

const logLines: string[] = [];
const warnLines: string[] = [];
const realLog = console.log;
const realWarn = console.warn;
console.log = (...args: unknown[]) => {
  logLines.push(args.map(String).join(" "));
};
console.warn = (...args: unknown[]) => {
  warnLines.push(args.map(String).join(" "));
};

afterAll(() => {
  console.log = realLog;
  console.warn = realWarn;
  mock.restore();
});

const KEY = "review.route.workflow";

let consumerLoads = 0;
const settlements: string[] = [];

async function fakeConsumer(): Promise<never> {
  consumerLoads += 1;
  return {
    createReviewConsumer: () => async (): Promise<{ errors: number }> => ({ errors: 0 }),
    createWorkflowInstance: async () => {},
    settleHaltedBatch: async (_batch: unknown, _env: unknown, state: string) => {
      settlements.push(state);
    },
  } as never;
}

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const BATCH = { queue: "review", messages: [] } as unknown as MessageBatch<never>;

function batchWithMessages(
  messages: Array<{ attempts: number; retry?: ((options?: { delaySeconds?: number }) => void) | null }>,
): { batch: MessageBatch<never>; retries: Array<{ delaySeconds?: number }> } {
  const retries: Array<{ delaySeconds?: number }> = [];
  const batch = {
    queue: "review",
    messages: messages.map((message, index) => ({
      id: `m-${index}`,
      timestamp: new Date(),
      attempts: message.attempts,
      body: {},
      ...(message.retry === null
        ? {}
        : {
            retry:
              message.retry ??
              ((options?: { delaySeconds?: number }) => {
                retries.push(options ?? {});
              }),
          }),
      ack: () => {},
    })),
  } as unknown as MessageBatch<never>;
  return { batch, retries };
}

function store(db: TestD1, value: string): void {
  db.raw
    .prepare(`INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run(KEY, value, new Date().toISOString());
}

function reset(): void {
  consumerLoads = 0;
  settlements.length = 0;
  logLines.length = 0;
  warnLines.length = 0;
}

describe("the review route's deployment gate", () => {
  test("an absent row refuses the batch and names the gate", async () => {
    reset();
    const db = createMigratedTestD1();

    await runReviewQueueBatch(BATCH, { DB: db } as never, CTX, fakeConsumer);

    expect(settlements).toEqual(["blocked-deployment-gate"]);
    expect(logLines).toHaveLength(1);
    const line = JSON.parse(logLines[0]!) as Record<string, unknown>;
    expect(line.event).toBe("review_route_gate_closed");
    expect(line.answer).toBe("blocked-deployment-gate");
    expect(line.review_route_workflow).toBe("off");
    expect(line.gate_saved).toBe(false);
    expect(line.gate_degraded).toBe(false);
    expect(line.gate_reason).toBeNull();
    expect(String(line.msg)).toContain(KEY);
  });

  test("a stored `on` admits the batch", async () => {
    reset();
    const db = createMigratedTestD1();
    store(db, "on");

    await runReviewQueueBatch(
      BATCH,
      { DB: db, REVIEW_WORKFLOW: { create: async () => ({}) } } as never,
      CTX,
      fakeConsumer,
    );

    expect(consumerLoads).toBe(1);
    expect(settlements).toHaveLength(0);
    expect(logLines).toHaveLength(0);
    expect(warnLines).toHaveLength(0);
  });

  test("a readable but untrusted row is closed — it settles as blocked, not as a fault", async () => {
    // The row WAS read; the value is simply not on/off. The gate's documented
    // answer is the safe default `off`, which the batch settles visibly. Only a
    // read that could not happen is unknowable.
    for (const raw of ["on ", " on", "on\t", "\non", "ON", "1", "true", "maybe"]) {
      reset();
      const db = createMigratedTestD1();
      store(db, raw);

      await runReviewQueueBatch(BATCH, { DB: db } as never, CTX, fakeConsumer);

      expect(settlements, raw).toEqual(["blocked-deployment-gate"]);
      expect(logLines, raw).toHaveLength(1);
      expect(warnLines, raw).toHaveLength(0);
      const line = JSON.parse(logLines[0]!) as Record<string, unknown>;
      expect(line.event, raw).toBe("review_route_gate_closed");
      expect(line.answer, raw).toBe("blocked-deployment-gate");
      expect(line.gate_degraded, raw).toBe(true);
      expect(line.gate_reason, raw).toBe("untrusted");
      expect(line.gate_rejected, raw).toBe(JSON.stringify(raw));
    }
  });

  test("a failing read refuses too — never permission, and nothing is settled", async () => {
    reset();
    const failing = {
      prepare() {
        throw new Error("settings unavailable");
      },
    };

    await expect(runReviewQueueBatch(BATCH, { DB: failing } as never, CTX, fakeConsumer)).rejects.toThrow(
      "unreadable",
    );

    expect(settlements).toHaveLength(0);
    expect(logLines).toHaveLength(0);
    const line = JSON.parse(warnLines[0]!) as Record<string, unknown>;
    expect(line.answer).toBe("unreadable-state");
    expect(line.gate_reason).toBe("read-failed");
  });

  test("an unreadable read below the cap retries each message with a 15s delay and returns", async () => {
    reset();
    const failing = {
      prepare() {
        throw new Error("settings unavailable");
      },
    };
    const { batch, retries } = batchWithMessages([{ attempts: 1 }, { attempts: QUEUE_MAX_ATTEMPTS - 1 }]);

    await expect(
      runReviewQueueBatch(batch, { DB: failing } as never, CTX, fakeConsumer),
    ).resolves.toBeUndefined();

    expect(retries).toEqual([{ delaySeconds: 15 }, { delaySeconds: 15 }]);
    expect(settlements).toHaveLength(0);
    expect(logLines).toHaveLength(1);
    const line = JSON.parse(logLines[0]!) as Record<string, unknown>;
    expect(line.event).toBe("review_queue_state_retry");
    expect(line.answer).toBe("unreadable-state");
    expect(line.batch_messages).toBe(2);
    expect(line.retry_delay_s).toBe(15);
    const warn = JSON.parse(warnLines[0]!) as Record<string, unknown>;
    expect(warn.answer).toBe("unreadable-state");
    expect(warn.gate_reason).toBe("read-failed");
  });

  test("an unreadable read at the cap or without retry still throws", async () => {
    const failing = {
      prepare() {
        throw new Error("settings unavailable");
      },
    };
    for (const message of [{ attempts: QUEUE_MAX_ATTEMPTS }, { attempts: 1, retry: null }] as const) {
      reset();
      const { batch, retries } = batchWithMessages([message]);
      await expect(
        runReviewQueueBatch(batch, { DB: failing } as never, CTX, fakeConsumer),
      ).rejects.toThrow("unreadable");
      expect(retries).toHaveLength(0);
      expect(settlements).toHaveLength(0);
    }
  });
});

describe("the fifteen-minute cron's attempt-log prune", () => {
  const CRON = "*/15 * * * *";
  const DAY_MS = 24 * 60 * 60 * 1000;

  function scheduledCtx(): ExecutionContext {
    return { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
  }

  /** Count every prune statement the invocation prepares; optionally make it throw. */
  function pruneCounting(db: TestD1, onPrune?: () => never): { db: TestD1; calls: { count: number } } {
    const calls = { count: 0 };
    return {
      calls,
      db: {
        raw: db.raw,
        batch: db.batch.bind(db),
        prepare(sql: string) {
          if (sql.includes("DELETE FROM review_attempt_events")) {
            calls.count += 1;
            onPrune?.();
          }
          return db.prepare(sql);
        },
      } as unknown as TestD1,
    };
  }

  async function seedEvent(db: TestD1, deliveryKey: string, tsMs: number): Promise<void> {
    await appendAttemptEvents(db, [
      { source: "webhook", event: "webhook_enqueued", delivery_key: deliveryKey, data: {}, ts_ms: tsMs },
    ]);
  }

  test("runs the prune once and keeps rows inside the retention period", async () => {
    reset();
    const db = createMigratedTestD1();
    const now = Date.now();
    await seedEvent(db, "expired", now - 31 * DAY_MS);
    await seedEvent(db, "fresh", now - 1 * DAY_MS);

    const counted = pruneCounting(db);
    await worker.scheduled({ cron: CRON } as never, { DB: counted.db } as never, scheduledCtx());
    expect(counted.calls.count).toBe(1);

    // The every-minute Check lane is not a retention pass.
    await worker.scheduled({ cron: "* * * * *" } as never, { DB: counted.db } as never, scheduledCtx());
    expect(counted.calls.count).toBe(1);

    const rows = db.raw
      .query("SELECT delivery_key FROM review_attempt_events ORDER BY delivery_key")
      .all() as Array<{ delivery_key: string }>;
    expect(rows.map((row) => row.delivery_key)).toEqual(["fresh"]);
    expect(warnLines.filter((line) => line.includes("ops_attempt_log_prune_failed"))).toHaveLength(0);
  });

  test("a throwing prune warns and leaves the invocation alive", async () => {
    reset();
    const db = createMigratedTestD1();
    const counted = pruneCounting(db, () => {
      throw new Error("prune unavailable");
    });

    await expect(
      worker.scheduled({ cron: CRON } as never, { DB: counted.db } as never, scheduledCtx()),
    ).resolves.toBeUndefined();
    expect(counted.calls.count).toBe(1);
    expect(warnLines.some((line) => line.includes("ops_attempt_log_prune_failed"))).toBe(true);
  });
});
