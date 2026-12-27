import { beforeEach, describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

import type { WorkflowStep } from "cloudflare:workers";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import {
  SHA,
  createSeededTestD1,
  registerGitOpsCommands,
} from "../helpers/consumer-fixtures";
import { createConsumerHarness, failureRows, makePayload } from "../helpers/consumer-harness";
import { makeAttemptRef, makeWorkflowDeps } from "../helpers/workflow-attempt";
import { inlineWorkflowStep } from "../helpers/workflow-route";
import type { ConsumerHarness } from "../helpers/consumer-harness";
import type { ProcessDeps } from "../../src/pipeline/review-attempt-execution";
import type { TestD1 } from "../store/helpers";
import {
  containerLossRetryIntentOf,
  deliveryKeyOf,
  listOwedSuccessors,
} from "../../src/store/review-route-store";
import { reconcileReviewRoute } from "../../src/pipeline/route-reconcile";

// Dynamic on purpose: the workerd shim must be registered before these modules are evaluated.
const { runReviewAttemptWorkflow } = await import("../../src/workflow/review");
const { createReviewConsumer } = await import("../../src/pipeline/consumer");

const ATTEMPT_ID = "attempt-container-loss";
const routeKv = { get: async () => null, put: async () => {}, delete: async () => {} };

let h = createConsumerHarness();
beforeEach(() => {
  h = createConsumerHarness();
});

type RunOptions = {
  payload?: ReviewJobPayload;
  enqueueThrows?: boolean;
  onEnqueue?: (payload: ReviewJobPayload) => void;
  sandbox?: (sandbox: ConsumerHarness["sandbox"]) => void;
};

async function runContainerLoss(
  db: TestD1,
  options: RunOptions = {},
): Promise<{
  payload: ReviewJobPayload;
  successors: ReviewJobPayload[];
  steps: string[];
  deps: ProcessDeps;
}> {
  const payload = options.payload ?? makePayload();
  registerGitOpsCommands(h.sandbox, payload);
  h.sandbox.resolvedSha = SHA;
  options.sandbox?.(h.sandbox);
  const { deps } = await makeWorkflowDeps(h, { db });
  const pending: Promise<unknown>[] = [];
  deps.background = { waitUntil: (promise) => pending.push(promise) };
  const inline = inlineWorkflowStep();
  const inlineDo = inline.do.bind(inline) as (...args: unknown[]) => Promise<unknown>;
  const steps: string[] = [];
  const step = {
    ...inline,
    do: async (...args: unknown[]) => {
      steps.push(String(args[0]));
      return inlineDo(...args);
    },
  } as unknown as typeof inline & WorkflowStep;
  const successors: ReviewJobPayload[] = [];
  await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), step, async (successor) => {
    options.onEnqueue?.(successor);
    if (options.enqueueThrows === true) throw new Error("review queue unavailable");
    successors.push(successor);
  });
  await Promise.allSettled(pending);
  return { payload, successors, steps, deps };
}

function outboxRows(db: TestD1): Array<{ state: string; payload_json: string }> {
  return db.raw.query("SELECT state, payload_json FROM review_successors ORDER BY created_ms").all() as Array<{
    state: string;
    payload_json: string;
  }>;
}

function retryTraceEvents(db: TestD1): Array<Record<string, unknown>> {
  const rows = db.raw
    .query("SELECT data_json FROM review_attempt_events WHERE event = 'workflow_successor_recorded' ORDER BY id")
    .all() as Array<{ data_json: string }>;
  return rows
    .map((row) => JSON.parse(row.data_json) as Record<string, unknown>)
    .filter((data) => data.container_loss_retry_of !== undefined);
}

describe("pre-paid container loss bounded auto re-admission", () => {
  test("settles, cleans up first, then enqueues one fresh replacement delivery", async () => {
    const db = await createSeededTestD1();
    const enqueuedAfterCleanup: boolean[] = [];
    const { payload, successors, steps } = await runContainerLoss(db, {
      sandbox: (sandbox) => {
        sandbox.writeInputOutcome = "not-running";
      },
      onEnqueue: () => {
        // Cleanup has already destroyed the lost container before the queue send.
        enqueuedAfterCleanup.push(h.sandbox.destroyCalls > 0);
      },
    });

    expect(failureRows(db)[0]).toMatchObject({ error_code: "review.container.lost_before_paid" });
    expect(steps.indexOf("cleanup")).toBeGreaterThan(-1);
    expect(steps.indexOf("container-loss-retry")).toBeGreaterThan(steps.indexOf("cleanup"));
    expect(enqueuedAfterCleanup).toEqual([true]);

    expect(successors).toHaveLength(1);
    const replacement = successors[0]!;
    const expected = containerLossRetryIntentOf(payload, ATTEMPT_ID, SHA)!;
    expect(replacement.container_loss_retry_of).toBe(ATTEMPT_ID);
    expect(replacement.attachDeliveryId).toBe(expected.payload.attachDeliveryId);
    expect(replacement.attachDeliveryId).not.toBe(payload.attachDeliveryId);
    expect(deliveryKeyOf(replacement)).toBe(deliveryKeyOf(expected.payload));
    expect(deliveryKeyOf(replacement)).not.toBe(deliveryKeyOf(payload));

    expect(outboxRows(db)).toHaveLength(1);
    expect(outboxRows(db)[0]!.state).toBe("delivered");
    expect(h.logLines.some((line) => line.fields.event === "review_container_loss_retry_enqueued")).toBe(true);
    expect(retryTraceEvents(db)).toEqual([
      { outcome: "enqueued", head_sha: SHA, container_loss_retry_of: ATTEMPT_ID },
    ]);

    // Re-admission through the consumer mints a fresh attempt / Workflow id.
    const started: Array<{ attemptId: string; payload: ReviewJobPayload }> = [];
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      startAttempt: async (_deps, ref) => {
        started.push({ attemptId: ref.attemptId, payload: ref.payload });
      },
    });
    await consumer(h.makeBatch(replacement));
    expect(started).toHaveLength(1);
    expect(started[0]!.attemptId).not.toBe(ATTEMPT_ID);
    expect(started[0]!.payload.container_loss_retry_of).toBe(ATTEMPT_ID);
  });

  test("a second confirmed loss on a replacement payload never enqueues another retry", async () => {
    const db = await createSeededTestD1();
    const { successors, steps } = await runContainerLoss(db, {
      payload: makePayload({ container_loss_retry_of: "prior-attempt" }),
      sandbox: (sandbox) => {
        sandbox.writeInputOutcome = "not-running";
      },
    });

    expect(failureRows(db)[0]).toMatchObject({ error_code: "review.container.lost_before_paid" });
    expect(h.sandbox.destroyCalls).toBeGreaterThan(0);
    expect(steps).toContain("cleanup");
    expect(steps).not.toContain("container-loss-retry");
    expect(successors).toHaveLength(0);
    expect(outboxRows(db)).toHaveLength(0);
  });

  test("a post-claim container loss never retries", async () => {
    const db = await createSeededTestD1();
    const { successors, steps } = await runContainerLoss(db, {
      sandbox: (sandbox) => {
        sandbox.marked = "not-running";
      },
    });

    expect(failureRows(db)[0]).toMatchObject({ error_code: "review.container.lost_after_claim" });
    expect(steps).not.toContain("container-loss-retry");
    expect(successors).toHaveLength(0);
    expect(outboxRows(db)).toHaveLength(0);
  });

  test("an unknown paid outcome (settlement owed) never retries", async () => {
    const db = await createSeededTestD1();
    const { successors, steps } = await runContainerLoss(db, {
      sandbox: (sandbox) => {
        sandbox.writeInputOutcome = "marker-unreadable";
      },
    });

    expect(steps).not.toContain("container-loss-retry");
    expect(successors).toHaveLength(0);
    expect(outboxRows(db)).toHaveLength(0);
    const unobserved = db.raw
      .query("SELECT error_code, data_json FROM review_attempt_events WHERE event = 'workflow_settlement_unobserved'")
      .all() as Array<{ error_code: string | null; data_json: string }>;
    expect(unobserved).toHaveLength(1);
    expect(unobserved[0]!.error_code).toBe("review.paid.reply_lost");
    expect(JSON.parse(unobserved[0]!.data_json).disposition).toBe("owed");
  });

  test("a transient enqueue failure leaves the durable outbox row owed for recovery", async () => {
    const db = await createSeededTestD1();
    const { payload, successors } = await runContainerLoss(db, {
      enqueueThrows: true,
      sandbox: (sandbox) => {
        sandbox.writeInputOutcome = "not-running";
      },
    });

    expect(successors).toHaveLength(0);
    const owed = outboxRows(db);
    expect(owed).toHaveLength(1);
    expect(owed[0]!.state).toBe("owed");
    expect((JSON.parse(owed[0]!.payload_json) as ReviewJobPayload).container_loss_retry_of).toBe(ATTEMPT_ID);
    expect(await listOwedSuccessors(db as never, 10)).toHaveLength(1);
    expect(h.logLines.some((line) => line.fields.event === "review_container_loss_retry_owed")).toBe(true);
    expect(retryTraceEvents(db)).toEqual([
      { outcome: "owed", head_sha: SHA, container_loss_retry_of: ATTEMPT_ID },
    ]);

    const sent: ReviewJobPayload[] = [];
    await reconcileReviewRoute(
      {
        DB: db as never,
        IDEMPOTENCY_KV: routeKv as never,
        REVIEW_QUEUE: { send: async (message: ReviewJobPayload) => void sent.push(message) } as never,
      },
      Date.now(),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.container_loss_retry_of).toBe(ATTEMPT_ID);
    expect(deliveryKeyOf(sent[0]!)).toBe(
      deliveryKeyOf(containerLossRetryIntentOf(payload, ATTEMPT_ID, SHA)!.payload),
    );
    expect(outboxRows(db)[0]!.state).toBe("delivered");
  });

  test("a manual_rerun payload preserves its request identity and re-admits cleanly", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload({
      triggered_by: "manual_rerun",
      rerun_request_id: "manual-req-1",
      action: "manual_rerun",
      head_sha: SHA,
      head_at: "2000-01-01T00:00:00.000Z",
    });
    const { successors } = await runContainerLoss(db, {
      payload,
      sandbox: (sandbox) => {
        sandbox.writeInputOutcome = "not-running";
      },
    });

    expect(successors).toHaveLength(1);
    const replacement = successors[0]!;
    expect(replacement.container_loss_retry_of).toBe(ATTEMPT_ID);
    expect(replacement.rerun_request_id).toBe("manual-req-1");
    expect(replacement.triggered_by).toBe("manual_rerun");
    expect(replacement.head_at).toBe("2000-01-01T00:00:00.000Z");

    const started: Array<{ attemptId: string; payload: ReviewJobPayload }> = [];
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      startAttempt: async (_deps, ref) => {
        started.push({ attemptId: ref.attemptId, payload: ref.payload });
      },
    });
    await consumer(h.makeBatch(replacement));
    expect(started).toHaveLength(1);
    expect(started[0]!.attemptId).not.toBe(ATTEMPT_ID);
    expect(started[0]!.payload.rerun_request_id).toBe("manual-req-1");
    expect(started[0]!.payload.container_loss_retry_of).toBe(ATTEMPT_ID);
  });
});
