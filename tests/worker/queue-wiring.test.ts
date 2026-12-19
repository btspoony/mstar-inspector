import { describe, expect, test } from "bun:test";
import type { ExecutionContext, MessageBatch } from "@cloudflare/workers-types";
import "../helpers/cloudflare-workers-mock";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import { QUEUE_MAX_ATTEMPTS } from "../../src/store/failure-store";

const { runReviewQueueBatch } = await import("../../src/worker/index");

const consumerRuns: Array<{
  batch: unknown;
  sink: { waitUntil(promise: Promise<unknown>): void } | undefined;
  startAttempt: ((deps: unknown, ref: unknown) => Promise<void>) | undefined;
}> = [];

const handedByConsumer = Promise.withResolvers<void>();

type QueueEnv = Parameters<typeof runReviewQueueBatch>[1];

const deferRuns: Array<{ batch: unknown; deps: unknown; halt: unknown }> = [];
const settleRuns: Array<{ batch: unknown; halt: unknown }> = [];

function envWithGate(
  extra: Record<string, unknown>,
  maintenanceRows: Array<{ key: string; value: string }> = [],
  throwAll = false,
): QueueEnv {
  const db = {
    prepare: (sql: string) => ({
      bind: () => ({
        // The route gate reads `value`; the platform switch (`server_flags`)
        // reads `enabled`. Both answer "open" so the wiring tests exercise the
        // review path, not either gate. The maintenance read asks for the
        // `key IN (…)` row SET (`all`), and answers empty = window open.
        first: async () =>
          sql.includes("server_flags")
            ? { enabled: extra.__platformEnabled === 0 ? 0 : 1 }
            : { value: "on" },
        all: async () => {
          if (throwAll) throw new Error("settings read failed");
          return {
            results: sql.includes("review_runtime_settings WHERE key IN") ? maintenanceRows : [],
          };
        },
      }),
    }),
  };
  return { DB: db, ...extra } as unknown as QueueEnv;
}

function fakeConsumerModule() {
  return {
    settleHaltedBatch: async (batch: unknown, _env: unknown, halt: unknown): Promise<void> => {
      settleRuns.push({ batch, halt });
    },
    createProcessDeps: (env: unknown) => ({ env }),
    deferMaintenanceBatch: async (batch: unknown, deps: unknown, halt?: unknown): Promise<void> => {
      deferRuns.push({ batch, deps, halt });
    },
    createReviewConsumer: (
      _env: unknown,
      _log?: unknown,
      _overrides?: unknown,
      background?: { waitUntil(promise: Promise<unknown>): void },
      startAttempt?: (deps: unknown, ref: unknown) => Promise<void>,
    ) => {
      return async (batch: unknown): Promise<{ errors: number }> => {
        consumerRuns.push({ batch, sink: background, startAttempt });
        background?.waitUntil(handedByConsumer.promise);
        return { errors: 0 };
      };
    },
    createWorkflowInstance: async (
      workflow: { create(options: { id: string; params: unknown }): Promise<unknown> },
      ref: { attemptId: string },
    ) => {
      await workflow.create({ id: ref.attemptId, params: ref });
    },
  } as never;
}

describe("worker queue wiring (spec §7.10)", () => {
  test("the handler passes the batch to the consumer and forwards its terminalize promise to ctx.waitUntil", async () => {
    const batch = { queue: "review", messages: [] } as unknown as MessageBatch<ReviewJobPayload>;
    const waited: Array<Promise<unknown>> = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        waited.push(promise);
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const env = envWithGate({ REVIEW_WORKFLOW: { create: async () => ({}) } });

    await runReviewQueueBatch(batch, env, ctx, async () => fakeConsumerModule());

    expect(consumerRuns).toHaveLength(1);
    expect(consumerRuns[0]!.batch).toBe(batch);
    expect(consumerRuns[0]!.sink).toBeDefined();
    expect(waited).toEqual([handedByConsumer.promise]);
  });

  test("the handler's starter creates one instance by the attempt id", async () => {
    const batch = { queue: "review", messages: [] } as unknown as MessageBatch<ReviewJobPayload>;
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const creates: Array<{ id: string; params: unknown }> = [];
    const env = envWithGate({
      REVIEW_WORKFLOW: {
        create: async (options: { id: string; params: unknown }) => {
          creates.push(options);
          return {};
        },
      },
    });

    await runReviewQueueBatch(batch, env, ctx, async () => fakeConsumerModule());
    const attempt = { attemptId: "attempt-route-1" };
    await consumerRuns.at(-1)!.startAttempt!({}, attempt);

    expect(creates).toEqual([{ id: "attempt-route-1", params: attempt }]);
  });

  test("a closed maintenance window defers the batch instead of running the review path", async () => {
    const batch = { queue: "review", messages: [] } as unknown as MessageBatch<ReviewJobPayload>;
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const env = envWithGate({ REVIEW_WORKFLOW: { create: async () => ({}) } }, [
      { key: "platform.maintenance.enabled", value: "1" },
    ]);
    const consumerCallsBefore = consumerRuns.length;
    const deferCallsBefore = deferRuns.length;

    await runReviewQueueBatch(batch, env, ctx, async () => fakeConsumerModule());

    expect(consumerRuns).toHaveLength(consumerCallsBefore);
    expect(deferRuns).toHaveLength(deferCallsBefore + 1);
    expect(deferRuns.at(-1)!.batch).toBe(batch);
    // The maintenance answer is no halt of its own — the defer gets no cause.
    expect(deferRuns.at(-1)!.halt).toBeUndefined();
  });

  test("a halted batch with an open window settles instead of throwing — never dead-lettered", async () => {
    // The old branch threw when the window read contradicted the derivation,
    // sending deliveries to the DLQ. With the switch OFF and the window open
    // the batch must settle as the platform pause it is.
    const batch = { queue: "review", messages: [] } as unknown as MessageBatch<ReviewJobPayload>;
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const env = envWithGate({ REVIEW_WORKFLOW: { create: async () => ({}) }, __platformEnabled: 0 });
    const consumerCallsBefore = consumerRuns.length;
    const settleCallsBefore = settleRuns.length;

    await runReviewQueueBatch(batch, env, ctx, async () => fakeConsumerModule());

    expect(consumerRuns).toHaveLength(consumerCallsBefore);
    expect(settleRuns).toHaveLength(settleCallsBefore + 1);
    expect(settleRuns.at(-1)!.batch).toBe(batch);
    expect(settleRuns.at(-1)!.halt).toBe("paused-platform");
  });

  test("an unreadable maintenance read retries below-cap messages and throws at the cap", async () => {
    const retries: Array<{ delaySeconds?: number }> = [];
    const makeBatch = (attempts: number): MessageBatch<ReviewJobPayload> =>
      ({
        queue: "review",
        messages: [
          {
            id: "m-1",
            timestamp: new Date(),
            attempts,
            body: {},
            retry: (options?: { delaySeconds?: number }) => {
              retries.push(options ?? {});
            },
            ack: () => {},
          },
        ],
      }) as unknown as MessageBatch<ReviewJobPayload>;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const env = envWithGate({ REVIEW_WORKFLOW: { create: async () => ({}) } }, [], true);
    const consumerCallsBefore = consumerRuns.length;

    await expect(
      runReviewQueueBatch(makeBatch(1), env, ctx, async () => fakeConsumerModule()),
    ).resolves.toBeUndefined();
    expect(retries).toEqual([{ delaySeconds: 15 }]);
    expect(consumerRuns).toHaveLength(consumerCallsBefore);

    await expect(
      runReviewQueueBatch(makeBatch(QUEUE_MAX_ATTEMPTS), env, ctx, async () => fakeConsumerModule()),
    ).rejects.toThrow("the maintenance window is unreadable");
    expect(retries).toHaveLength(1);
  });

  test("a failed maintenance read names maintenance in the redelivery error — not the gate", async () => {
    // Gate and platform read healthy; only the window's row-set read throws.
    // The batch fails closed for redelivery, and the error must say which
    // read fault it was — never "the review route gate is unreadable" beside
    // a gate that answered.
    const batch = { queue: "review", messages: [] } as unknown as MessageBatch<ReviewJobPayload>;
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const env = envWithGate({ REVIEW_WORKFLOW: { create: async () => ({}) } }, [], true);

    await expect(runReviewQueueBatch(batch, env, ctx, async () => fakeConsumerModule())).rejects.toThrow(
      "the maintenance window is unreadable",
    );
  });
});
