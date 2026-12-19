import { beforeEach, describe, expect, test } from "bun:test";
import type { WorkflowStep } from "cloudflare:workers";

import "../helpers/cloudflare-workers-mock";

import type { ReviewJobPayload } from "../../src/contracts/review-job";
import { createSeededTestD1,
  oversizedDiffReadStdout, TEST_APP_ID, SHA, VALID_OUTPUT } from "../helpers/consumer-fixtures";
import { createConsumerHarness, failureRows, makePayload } from "../helpers/consumer-harness";
import { inlineWorkflowStep } from "../helpers/workflow-route";
import { acquireInflight } from "../../src/store/inflight-store";
import {
  deliveryKeyOf,
  listOwedSuccessors,
  readAttemptHandoff,
  recordSuccessorIntent,
  reserveAttemptHandoff,
  successorIntentOf,
  type AttemptHandoff,
} from "../../src/store/review-route-store";
import { reconcileReviewRoute } from "../../src/pipeline/route-reconcile";
import { storedInputText } from "../helpers/review-input-bucket";
import { readWorkflowInput } from "../../src/store/review-input-store";
import type { AttemptRef } from "../../src/pipeline/review-attempt-execution";
import { PhaseTransientError } from "../../src/pipeline/review-attempt-execution";
import { QUEUE_MAX_ATTEMPTS } from "../../src/store/failure-store";
import { CHUNK_MAX_BYTES, EVENT_DATA_MAX_BYTES } from "../../src/contracts/log-event";
import type { WorkflowStepConfig } from "cloudflare:workers";
const routeKv = { get: async () => null, put: async () => {}, delete: async () => {} };

const { WorkflowCreateAmbiguousError, createReviewConsumer, createWorkflowInstance } = await import(
  "../../src/pipeline/consumer"
);
const { boundPhaseStepResult, persistFallbackDiagnostics, runReviewAttemptWorkflow, warnFallbackDiagnostics } =
  await import("../../src/workflow/review");

let h = createConsumerHarness();
beforeEach(() => {
  h = createConsumerHarness();
});

function recordingStarter() {
  const started: AttemptRef[] = [];
  return {
    started,
    startAttempt: async (_deps: unknown, ref: AttemptRef) => {
      started.push(ref);
    },
  };
}

describe("review route — the queue handler hands off only", () => {
  test("one admitted delivery creates exactly one instance and does no review work", async () => {
    const db = await createSeededTestD1();
    const route = recordingStarter();
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      { ...h.overrides, startAttempt: route.startAttempt },
    );

    await consumer(h.makeBatch(makePayload()));

    expect(route.started).toHaveLength(1);
    expect(route.started[0]!.attemptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.sandbox.calls).toHaveLength(0);
    expect(h.sandbox.destroyCalls).toBe(0);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect(h.messageRetryCalls).toHaveLength(0);
    expect(h.messageAckCalls).toHaveLength(1);
  });

  test("a duplicate delivery (live admission row) creates no instance", async () => {
    const db = await createSeededTestD1();
    const seeded = await acquireInflight(
      db as never,
      {
        installation_id: 123,
        owner: "acme",
        repo: "widgets",
        pr_number: 42,
        workspace_id: "default",
      },
      {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: "seed-attempt",
        ttlSeconds: 1320,
        headSha: makePayload().head_sha ?? null,
        now: new Date().toISOString(),
      },
    );
    expect(seeded).toEqual({ ok: true });
    const route = recordingStarter();
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      { ...h.overrides, startAttempt: route.startAttempt },
    );

    await consumer(h.makeBatch(makePayload()));

    expect(route.started).toHaveLength(0);
    expect(h.messageRetryCalls).toHaveLength(1);
    expect(h.sandbox.calls).toHaveLength(0);
  });

  test("a skipped delivery still acks and creates no instance", async () => {
    const db = await createSeededTestD1();
    db.raw.prepare("UPDATE github_apps SET review_enabled = 0 WHERE id = ?").run(TEST_APP_ID);
    const route = recordingStarter();
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      { ...h.overrides, startAttempt: route.startAttempt },
    );

    await consumer(h.makeBatch(makePayload()));

    expect(route.started).toHaveLength(0);
    expect(h.messageAckCalls).toHaveLength(1);
    expect(h.messageRetryCalls).toHaveLength(0);
    expect(h.sandbox.calls).toHaveLength(0);
  });

  test("an ambiguous create acks and is never retried", async () => {
    const db = await createSeededTestD1();
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: (_deps, ref) =>
          createWorkflowInstance(
            {
              create: async () => {
                throw new Error("Workflows API unavailable");
              },
            } as never,
            ref,
          ),
      },
    );

    await consumer(h.makeBatch(makePayload()));

    expect(h.messageAckCalls).toHaveLength(1);
    expect(h.messageRetryCalls).toHaveLength(0);
    expect(h.sandbox.calls).toHaveLength(0);
    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(makePayload()));
    expect(handoff?.state).toBe("ambiguous");
  });
});

describe("review route — the workflow is the only paid route", () => {
  test("one admitted attempt runs prepare → review → collect → publish, pinning the paid step's zero-retry override", async () => {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const db = await createSeededTestD1();
    const steps: Array<{ name: string; config: WorkflowStepConfig | undefined; result?: unknown }> = [];
    const started: AttemptRef[] = [];
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          started.push(ref);
          await runReviewAttemptWorkflow(deps, ref, recordingStep(steps), async () => {});
        },
      },
    );

    await consumer(h.makeBatch(makePayload() as ReviewJobPayload));

    expect(started).toHaveLength(1);
    expect(steps.map((step) => step.name)).toEqual([
      "prepare",
      "launch-runner",
      "settle-runner",
      "generation-fence",
      "collect",
      "publish",
      "cleanup",
      "attempt-log",
    ]);
    expect(steps.find((step) => step.name === "launch-runner")!.config?.retries?.limit).toBe(0);
    expect(steps.find((step) => step.name === "attempt-log")!.config?.retries?.limit).toBe(0);
    const logStep = steps.find((step) => step.name === "attempt-log")!.result as { persisted: number };
    expect(logStep.persisted).toBeGreaterThan(0);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
    const launch = db.raw
      .prepare("SELECT state FROM review_launches WHERE attempt_id = ?")
      .get(started[0]!.attemptId) as { state: string };
    expect(launch.state).toBe("persisted");
    // The separate diagnostic step persisted the events the paid step handed over.
    const logged = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_attempt_events WHERE attempt_id = ?")
      .get(started[0]!.attemptId) as { n: number };
    expect(logged.n).toBeGreaterThan(0);
    expect(h.sandbox.destroyCalls).toBe(1);
  });
});

describe("review route — a deterministic input refusal is never retried", () => {
  test("the oversized adoption input settles once: ack, no queue retry, one failure row", async () => {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const db = await createSeededTestD1();
    h.sandbox.diffReadStdout = oversizedDiffReadStdout();
    const steps: Array<{ name: string; config: WorkflowStepConfig | undefined; result?: unknown }> = [];
    const started: AttemptRef[] = [];
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          started.push(ref);
          await runReviewAttemptWorkflow(deps, ref, recordingStep(steps), async () => {});
        },
      },
    );

    // No throw: the step's deterministic refusal is a recorded outcome, so the
    // platform has nothing to retry and the message is acknowledged.
    await consumer(h.makeBatch(makePayload() as ReviewJobPayload));

    expect(h.messageRetryCalls).toHaveLength(0);
    expect(h.messageAckCalls).toHaveLength(1);
    expect(steps.filter((step) => step.name === "prepare")).toHaveLength(1);
    expect(steps.map((step) => step.name)).not.toContain("review");
    expect(h.sandbox.markedCalls).toHaveLength(0);
    expect(failureRows(db)).toHaveLength(1);
    expect(failureRows(db)[0]!.error_code).toBe("review.input.oversized");

    // The refusal's no-paid-work proof, on the durable records: the container
    // existed, was torn down, capacity was released, and the launch row never
    // reached a paid state.
    expect(h.sandbox.provisionCalls).toBe(1);
    expect(h.sandbox.destroyCalls).toBe(1);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_inflight").get()).toEqual({ n: 0 });
    const launch = db.raw
      .prepare(
        "SELECT state, launched_at_ms, persisted_at_ms, result_json FROM review_launches WHERE attempt_id = ?",
      )
      .get(started[0]!.attemptId) as {
        state: string;
        launched_at_ms: number | null;
        persisted_at_ms: number | null;
        result_json: string | null;
      };
    expect(launch).toEqual({ state: "abandoned", launched_at_ms: null, persisted_at_ms: null, result_json: null });
  });
});

describe("review route — every handoff is a durable record", () => {
  test("the handoff row is written before the instance is created", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const seen: { handoff: AttemptHandoff | null } = { handoff: null };
    let observedKey = "";
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (_deps) => {
          observedKey = deliveryKeyOf(payload);
          seen.handoff = await readAttemptHandoff(db as never, observedKey);
          return "created";
        },
      },
    );

    await consumer(h.makeBatch(payload));

    expect(seen.handoff?.state).toBe("owed");
    expect(seen.handoff?.attemptId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await readAttemptHandoff(db as never, observedKey))?.state).toBe("created");
  });

  test("a definite create failure is settled as a failure, and the redelivery replays the same attempt id", async () => {
    h.queueState.attempts = QUEUE_MAX_ATTEMPTS;
    const db = await createSeededTestD1();
    const payload = makePayload();
    const ids: string[] = [];
    let calls = 0;
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (_deps, ref) => {
          ids.push(ref.attemptId);
          calls += 1;
          const workflow =
            calls === 1
              ? {
                  create: async () => {
                    throw Object.assign(new Error("invalid workflow configuration"), { status: 400 });
                  },
                  get: async () => {
                    throw Object.assign(new Error("no such instance"), { status: 404 });
                  },
                }
              : { create: async () => ({}) };
          return createWorkflowInstance(workflow as never, ref);
        },
      },
    );

    await expect(consumer(h.makeBatch(payload))).rejects.toThrow(/could not be created/);

    expect(failureRows(db)).toHaveLength(1);
    const key = deliveryKeyOf(payload);
    expect((await readAttemptHandoff(db as never, key))?.state).toBe("failed");
    expect(ids).toHaveLength(1);

    await consumer(h.makeBatch(payload));

    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect((await readAttemptHandoff(db as never, key))?.state).toBe("created");
  });

  test("a redelivery after a confirmed create acks without creating a second instance", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const ids: string[] = [];
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (_deps, ref) => {
          ids.push(ref.attemptId);
          return "created";
        },
      },
    );

    await consumer(h.makeBatch(payload));
    await consumer(h.makeBatch(payload));

    expect(ids).toHaveLength(1);
    expect(h.messageAckCalls).toHaveLength(2);
  });

  test("a successor is an outbox row: one per observed head, delivered once, retried by the recovery pass", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const movedHeadSha = "feedfacefeedfacefeedfacefeedfacefeedface";
    const intent = successorIntentOf(payload, movedHeadSha)!;

    await recordSuccessorIntent(db as never, { dedupeKey: intent.dedupeKey, payload: intent.payload, nowMs: 1 });
    const stored = await recordSuccessorIntent(db as never, {
      dedupeKey: intent.dedupeKey,
      payload: { ...intent.payload, attachDeliveryId: "a different local build" },
      nowMs: 2,
    });
    expect(stored.payload.attachDeliveryId).toBe(intent.payload.attachDeliveryId);
    expect(await listOwedSuccessors(db as never, 10)).toHaveLength(1);

    const sent: ReviewJobPayload[] = [];
    const env = {
      DB: db as never,
      IDEMPOTENCY_KV: routeKv as never,
      REVIEW_QUEUE: {
        send: async (message: ReviewJobPayload) => {
          sent.push(message);
        },
      } as never,
    };
    await reconcileReviewRoute(env, 3);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.head_sha).toBe(movedHeadSha);
    expect(await listOwedSuccessors(db as never, 10)).toHaveLength(0);
    await reconcileReviewRoute(env, 4);
    expect(sent).toHaveLength(1);
  });

  test("the recovery pass re-enqueues an unconfirmed handoff for the same attempt", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const key = deliveryKeyOf(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: key,
      attemptId: "attempt-stranded",
      payload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: 1_200_000,
    });
    const sent: ReviewJobPayload[] = [];
    const env = {
      DB: db as never,
      IDEMPOTENCY_KV: routeKv as never,
      REVIEW_QUEUE: {
        send: async (message: ReviewJobPayload) => {
          sent.push(message);
        },
      } as never,
    };

    await reconcileReviewRoute(env, 2_000);
    expect(sent).toHaveLength(0);

    await reconcileReviewRoute(env, 1_000 + 5 * 60_000 + 1);
    expect(sent).toHaveLength(1);
    expect(deliveryKeyOf(sent[0]!)).toBe(key);
  });
});

function recordingStep(
  steps: Array<{ name: string; config: WorkflowStepConfig | undefined; result?: unknown }>,
): WorkflowStep {
  const base = inlineWorkflowStep();
  const doStep = base.do.bind(base) as (
    name: string,
    configOrCallback: unknown,
    maybeCallback?: unknown,
  ) => Promise<unknown>;
  return {
    ...base,
    do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
      const config = typeof configOrCallback === "function" ? undefined : (configOrCallback as WorkflowStepConfig);
      const result = await doStep(name, configOrCallback, maybeCallback);
      steps.push({ name, config, result });
      return result;
    },
  } as unknown as WorkflowStep;
}

describe("review route — a confirmed stop releases what it held", () => {
  test("the runner's exhaustion signal is recorded on the launch row, and cleanup frees the container and capacity", async () => {
    h.sandbox.runnerStdout = JSON.stringify({
      schema: "mstar.review-budget-exhausted/v1",
      seatsDispatched: 1,
      seatsStopped: 1,
    });
    const db = await createSeededTestD1();
    const steps: Array<{ name: string; config: WorkflowStepConfig | undefined; result?: unknown }> = [];
    const started: AttemptRef[] = [];
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          started.push(ref);
          await runReviewAttemptWorkflow(deps, ref, recordingStep(steps), async () => {});
        },
      },
    );

    await consumer(h.makeBatch(makePayload()));

    const attemptId = started[0]!.attemptId;
    const launch = db.raw
      .prepare("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?")
      .get(attemptId) as { state: string; result_outcome: string | null };
    expect(launch).toEqual({ state: "failed", result_outcome: "failed" });
    const logStep = steps.find((step) => step.name === "attempt-log")!.result as { persisted: number };
    expect(logStep.persisted).toBeGreaterThan(0);
    const logged = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_attempt_events WHERE attempt_id = ?")
      .get(attemptId) as { n: number };
    expect(logged.n).toBeGreaterThan(0);
    expect(h.sandbox.destroyCalls).toBe(1);
    const held = db.raw.prepare("SELECT COUNT(*) AS n FROM review_inflight").get() as { n: number };
    expect(held.n).toBe(0);
  });

  test("a settled prepare still persists the command batches it issued", async () => {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    // An empty increment against a known base settles after the prepare commands.
    h.sandbox.compareStatus = "ahead";
    h.sandbox.compareMerges = 0;
    h.sandbox.incrementDiffStdout = "";
    h.sandbox.diffReadStdout = "";
    h.sandbox.numstatStdout = "";
    const db = await createSeededTestD1();
    const steps: Array<{ name: string; config: WorkflowStepConfig | undefined; result?: unknown }> = [];
    const started: AttemptRef[] = [];
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        findIncrementBase: async () => "a".repeat(40),
        startAttempt: async (deps, ref) => {
          started.push(ref);
          await runReviewAttemptWorkflow(deps, ref, recordingStep(steps), async () => {});
        },
      },
    );

    await consumer(h.makeBatch(makePayload()));

    const attemptId = started[0]!.attemptId;
    // No review step: the prepare phase settled after issuing commands.
    expect(steps.map((step) => step.name)).toEqual(["prepare", "cleanup", "attempt-log"]);
    const logStep = steps.find((step) => step.name === "attempt-log")!.result as { persisted: number };
    expect(logStep.persisted).toBeGreaterThan(0);
    const logged = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_attempt_events WHERE attempt_id = ?")
      .get(attemptId) as { n: number };
    expect(logged.n).toBeGreaterThan(0);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
  });
});

describe("review route — workflow step results stay bound and survive throws", () => {
  test("a large prepare input hands over a small reference while D1 keeps the whole input", async () => {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const hunk = `+${"z".repeat(100)}\n`.repeat(8840);
    h.sandbox.diffStdout = `diff --git a/big.txt b/big.txt\n--- a/big.txt\n+++ b/big.txt\n@@ -1,1 +1,9000 @@\n${hunk}`;
    const db = await createSeededTestD1();
    const steps: Array<{ name: string; config: WorkflowStepConfig | undefined; result?: unknown }> = [];
    const started: AttemptRef[] = [];
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          started.push(ref);
          await runReviewAttemptWorkflow(deps, ref, recordingStep(steps), async () => {});
        },
      },
    );

    await consumer(h.makeBatch(makePayload()));

    const attemptId = started[0]!.attemptId;
    const prepare = steps.find((step) => step.name === "prepare")!.result as {
      diagnostics: { dropped_batches: number };
      outcome: { kind: string; artifact?: { attemptId: string; bytes: number }; prepared?: unknown };
    };
    // The step result is a REFERENCE: no inline input, nothing dropped, far
    // below the step-result bound however large the input was.
    expect(prepare.diagnostics.dropped_batches).toBe(0);
    expect(new TextEncoder().encode(JSON.stringify(prepare)).byteLength).toBeLessThan(64 * 1024);
    expect(prepare.outcome.kind).toBe("prepared");
    expect("prepared" in prepare.outcome).toBe(false);
    expect(prepare.outcome.artifact?.attemptId).toBe(attemptId);
    // The reference names the whole input, the paid step ran on it, and the
    // settled attempt released it: the private input does not outlive the review.
    expect(prepare.outcome.artifact!.bytes).toBeGreaterThan(64 * 1024);
    expect(h.sandbox.writtenInputJson).toBeDefined();
    expect(await storedInputText(h.reviewInputBucket, db as never, attemptId)).toBeNull();
    const marker = db.raw
      .prepare(
        `SELECT data_json FROM review_attempt_events
          WHERE attempt_id = ? AND event = 'log_budget_exhausted'
            AND json_extract(data_json, '$.cut') = 'handoff'`,
      )
      .get(attemptId) as { data_json: string } | null;
    expect(marker).toBeNull();
    expect(h.logLines.some((line) => line.msg.includes("diagnostic batches dropped"))).toBe(false);
  });

  test("the actual serialized step result is bounded and a near-limit outcome is unchanged", async () => {
    const event = {
      source: "sandbox" as const,
      event: "sandbox_command_finished" as const,
      attempt_id: "attempt-bound",
      data: { method: "provision", paid: false, result: "provisioned", evidence_status: "none" },
    };
    // The outcome alone is valid and under 1 MiB; the wrapper would push it over.
    const nearLimit = { kind: "settled", outcome: { kind: "ok" }, filler: "z".repeat(1_046_000) };
    const wrapped = boundPhaseStepResult<typeof nearLimit>(
      [[event]],
      (diagnostics) => ({ status: "ok", outcome: nearLimit, diagnostics, recorded: null }),
      nearLimit,
    );
    expect(wrapped.fallback).toBe(true);
    expect(wrapped.result).toBe(nearLimit);
    expect(new TextEncoder().encode(JSON.stringify(wrapped.result)).byteLength).toBeLessThanOrEqual(1_048_576);
    expect(wrapped.outOfBand).toHaveLength(1);
    // The fallback states the ACTUAL out-of-band volume, not zero.
    expect(wrapped.handoff.diagnostics).toHaveLength(0);
    expect(wrapped.handoff.dropped_batches).toBe(1);
    expect(wrapped.handoff.dropped_events).toBeGreaterThan(0);
    expect(wrapped.handoff.dropped_bytes).toBeGreaterThan(0);

    // An ordinary outcome keeps the recorded wrapper, measured exactly.
    const small = { kind: "settled", outcome: { kind: "ok" } };
    const fitted = boundPhaseStepResult<typeof small>(
      [[event], [event]],
      (diagnostics) => ({ status: "ok", outcome: small, diagnostics, recorded: null }),
      small,
    );
    expect(fitted.fallback).toBe(false);
    expect(new TextEncoder().encode(JSON.stringify(fitted.result)).byteLength).toBeLessThanOrEqual(1_048_576);
    expect((fitted.result as { diagnostics: { diagnostics: unknown[] } }).diagnostics.diagnostics).toHaveLength(2);
  });

  test("a near-limit fallback warns with its actual counts before the out-of-band write", async () => {
    const warnings: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const deps = {
      log: {
        warn: (fields: Record<string, unknown>, message: string) => {
          warnings.push({ fields, message });
        },
      },
    } as unknown as Parameters<typeof warnFallbackDiagnostics>[0];
    const ref = {
      attemptId: "attempt-fallback",
      payload: makePayload(),
    } as unknown as Parameters<typeof warnFallbackDiagnostics>[1];

    const reviewOutcome = { kind: "conclusive", filler: "z".repeat(1_046_000) };
    const bounded = boundPhaseStepResult<typeof reviewOutcome>(
      [
        [
          {
            source: "sandbox",
            event: "sandbox_command_finished",
            attempt_id: "attempt-fallback",
            data: { method: "provision", paid: false, result: "provisioned", evidence_status: "none" },
          },
        ],
      ],
      (diagnostics) => ({ status: "ok", outcome: reviewOutcome, diagnostics, recorded: null }),
      reviewOutcome,
    );
    expect(bounded.fallback).toBe(true);
    expect(bounded.result).toBe(reviewOutcome);

    warnFallbackDiagnostics(deps, ref, bounded.handoff);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.fields.error_cause).toBe(
      `attempt_log_fallback batches=1 events=1 bytes=${bounded.handoff.dropped_bytes}`,
    );
    expect(warnings[0]!.message).toContain("best-effort");
  });

  test("a near-limit thrown record uses the same exact bound and falls back unchanged", async () => {
    const batches = [
      [
        {
          source: "sandbox" as const,
          event: "sandbox_command_finished" as const,
          attempt_id: "attempt-thrown",
          data: { method: "provision", paid: false, result: "provisioned", evidence_status: "none" },
        },
      ],
    ];
    const hugeRecord = {
      failure: null,
      transient: undefined,
      error: { name: "Error", message: "z".repeat(1_046_000) },
    };
    const plainThrown = {
      status: "thrown" as const,
      outcome: null,
      diagnostics: { diagnostics: [], dropped_batches: 0, dropped_events: 0, dropped_bytes: 0 },
      recorded: hugeRecord,
    };
    const bounded = boundPhaseStepResult<unknown, typeof plainThrown>(
      batches,
      (diagnostics) => ({ status: "thrown" as const, outcome: null, diagnostics, recorded: hugeRecord }),
      plainThrown,
    );

    expect(bounded.fallback).toBe(true);
    expect(bounded.result).toBe(plainThrown);
    expect(new TextEncoder().encode(JSON.stringify(bounded.result)).byteLength).toBeLessThanOrEqual(1_048_576);
    expect(bounded.handoff.dropped_batches).toBe(1);
    expect(bounded.outOfBand).toHaveLength(1);

    // A small thrown record keeps its wrapper and diagnostics.
    const smallRecord = { failure: null, transient: undefined, error: { name: "Error", message: "boom" } };
    const fitted = boundPhaseStepResult<unknown>(
      batches,
      (diagnostics) => ({ status: "thrown" as const, outcome: null, diagnostics, recorded: smallRecord }),
      { status: "thrown" as const, outcome: null, diagnostics: { diagnostics: [], dropped_batches: 0, dropped_events: 0, dropped_bytes: 0 }, recorded: smallRecord },
    );
    expect(fitted.fallback).toBe(false);
    expect((fitted.result as { diagnostics: { diagnostics: unknown[] } }).diagnostics.diagnostics).toHaveLength(1);
  });

  test("a transient prepare failure rethrows the original error and persists diagnostics out of band", async () => {
    h.queueState.attempts = QUEUE_MAX_ATTEMPTS;
    h.sandbox.cloneExitCode = 1;
    const db = await createSeededTestD1();
    const started: AttemptRef[] = [];
    const thrown: unknown[] = [];
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const noRetryStep = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        try {
          return await doStep(name, configOrCallback, maybeCallback);
        } catch (err) {
          if (name === "prepare") thrown.push(err);
          throw err;
        }
      },
    } as WorkflowStep;
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          started.push(ref);
          await runReviewAttemptWorkflow(deps, ref, noRetryStep, async () => {});
        },
      },
    );

    // The step FAILS, so the platform retry policy still applies to this error.
    await expect(consumer(h.makeBatch(makePayload()))).rejects.toThrow(/clone failed/);

    expect(thrown).toHaveLength(1);
    expect(String(thrown[0])).toContain("clone failed");
    // The drained diagnostics were persisted best-effort before the rethrow.
    const attemptId = started[0]!.attemptId;
    const rows = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_attempt_events WHERE attempt_id = ?")
      .get(attemptId) as { n: number };
    expect(rows.n).toBeGreaterThan(0);
  });

  test("a transient prepare failure is retried and the next attempt succeeds", async () => {
    h.sandbox.cloneExitCode = 1;
    const db = await createSeededTestD1();
    const started: AttemptRef[] = [];
    const thrown: unknown[] = [];
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const retryingStep = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        try {
          return await doStep(name, configOrCallback, maybeCallback);
        } catch (err) {
          if (name !== "prepare") throw err;
          thrown.push(err);
          h.sandbox.cloneExitCode = 0;
          return doStep(name, configOrCallback, maybeCallback);
        }
      },
    } as WorkflowStep;
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          started.push(ref);
          await runReviewAttemptWorkflow(deps, ref, retryingStep, async () => {});
        },
      },
    );

    await consumer(h.makeBatch(makePayload()));

    expect(thrown).toHaveLength(1);
    expect(String(thrown[0])).toContain("clone failed");
    const attemptId = started[0]!.attemptId;
    const launch = db.raw
      .prepare("SELECT state FROM review_launches WHERE attempt_id = ?")
      .get(attemptId) as { state: string };
    expect(launch.state).toBe("persisted");
    const rows = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_attempt_events WHERE attempt_id = ?")
      .get(attemptId) as { n: number };
    expect(rows.n).toBeGreaterThan(0);
  });

  test("a failed review settles while the diagnostic store is delayed", async () => {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    let sandboxCalls = 0;
    const db = await createSeededTestD1();
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const { promise: logsDelayed, resolve: releaseLogs } = Promise.withResolvers<void>();
    const { promise: logsEntered, resolve: signalEntered } = Promise.withResolvers<void>();
    const gatedStep = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (name === "attempt-log") {
          signalEntered();
          await logsDelayed;
        }
        return doStep(name, configOrCallback, maybeCallback);
      },
    } as WorkflowStep;
    let run: Promise<void> | null = null;
    let attemptId = "";
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        getSandbox: async (binding: unknown, id: string) => {
          sandboxCalls += 1;
          if (sandboxCalls === 2) throw new Error("sandbox handle unavailable");
          return h.overrides.getSandbox(binding, id);
        },
        startAttempt: async (deps, ref) => {
          attemptId = ref.attemptId;
          run = runReviewAttemptWorkflow(deps, ref, gatedStep, async () => {});
          run.catch(() => undefined);
        },
      },
    );

    await consumer(h.makeBatch(makePayload()));
    await logsEntered;

    // The failure was settled and cleanup ran while the diagnostic checkpoint
    // is still held: logging cannot delay settlement.
    const handoff = db.raw
      .prepare("SELECT payload_json FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(attemptId) as { payload_json: string };
    expect(JSON.parse(handoff.payload_json).attemptObservation.message).toContain(
      "sandbox handle unavailable",
    );

    releaseLogs();
    await run!.catch(() => undefined);
    const rows = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_attempt_events WHERE attempt_id = ?")
      .get(attemptId) as { n: number };
    expect(rows.n).toBeGreaterThan(0);
  });

  test("a multi-MiB thrown message is truncated by UTF-8 bytes and the terminal wrapper still fits", async () => {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    let sandboxCalls = 0;
    // Multi-byte text: a byte-wise cut must not split a code point or emit U+FFFD.
    const hugeMessage = "あ".repeat(700_000);
    const db = await createSeededTestD1();
    const steps: Array<{ name: string; config: WorkflowStepConfig | undefined; result?: unknown }> = [];
    const started: AttemptRef[] = [];
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        getSandbox: async (binding: unknown, id: string) => {
          sandboxCalls += 1;
          if (sandboxCalls === 2) throw new Error(hugeMessage);
          return h.overrides.getSandbox(binding, id);
        },
        startAttempt: async (deps, ref) => {
          started.push(ref);
          await runReviewAttemptWorkflow(deps, ref, recordingStep(steps), async () => {});
        },
      },
    );

    await consumer(h.makeBatch(makePayload()));

    const review = steps.find((step) => step.name === "launch-runner")!.result as {
      status: string;
      recorded: {
        error: { name: string; message: string };
        failure: { class: string; code?: string; message: string } | null;
      } | null;
    };
    expect(review.status).toBe("thrown");
    // The complete terminal wrapper is under the platform limit because every
    // variable-length recorded text was truncated by UTF-8 bytes.
    const serialized = JSON.stringify(review);
    expect(new TextEncoder().encode(serialized).byteLength).toBeLessThanOrEqual(1_048_576);
    expect(serialized.length).toBeLessThan(500_000);
    expect(review.recorded!.error.message.endsWith("…[truncated]")).toBe(true);
    expect(review.recorded!.failure!.message.endsWith("…[truncated]")).toBe(true);
    expect(new TextEncoder().encode(review.recorded!.error.message).byteLength).toBeLessThanOrEqual(16 * 1024);
    expect(new TextEncoder().encode(review.recorded!.failure!.message).byteLength).toBeLessThanOrEqual(16 * 1024);
    expect(review.recorded!.error.message).not.toContain("\uFFFD");
    expect(review.recorded!.failure!.message).not.toContain("\uFFFD");
    // Classification is untouched by the truncation.
    expect(review.recorded!.failure!.class).toBe("unknown");
    expect(review.recorded!.failure!.code).toBe("review.container.unavailable");
    // Terminal: the bounded fault reached settlement as its observation.
    const handoff = db.raw
      .prepare("SELECT payload_json FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(started[0]!.attemptId) as { payload_json: string };
    const observedMessage = JSON.parse(handoff.payload_json).attemptObservation.message as string;
    expect(new TextEncoder().encode(observedMessage).byteLength).toBeLessThanOrEqual(16 * 1024);
    expect(observedMessage).not.toContain("\uFFFD");
    expect(observedMessage.endsWith("…[truncated]")).toBe(true);
  });

  test("a live transient failure settles and rethrows with its original string cause", async () => {
    h.queueState.attempts = QUEUE_MAX_ATTEMPTS;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const db = await createSeededTestD1();
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const failingCollect = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (name === "collect") {
          // The phase wrapper the live path used to pass on to settlement.
          throw new PhaseTransientError(
            {
              stage: "pipeline",
              headSha: makePayload().head_sha ?? null,
              runnerReturned: true,
              sendAttemptPublicationId: null,
              rateLimited: null,
            },
            Object.assign(new Error("collect read failed"), { cause: "network reset" }),
          );
        }
        return doStep(name, configOrCallback, maybeCallback);
      },
    } as WorkflowStep;
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          await runReviewAttemptWorkflow(deps, ref, failingCollect, async () => {});
        },
      },
    );

    let thrown: unknown;
    try {
      await consumer(h.makeBatch(makePayload()));
    } catch (err) {
      thrown = err;
    }

    // The settlement recorded a failure row…
    expect(failureRows(db)).toHaveLength(1);
    // …and the rethrow is the original error, not the phase wrapper.
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("collect read failed");
    expect((thrown as Error).cause).toBe("network reset");
  });

  test("a replayed recorded cause settles and rethrows equivalently", async () => {
    h.queueState.attempts = QUEUE_MAX_ATTEMPTS;
    const db = await createSeededTestD1();
    const base = inlineWorkflowStep();
    let attemptId = "";
    const replayingStep = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (name === "prepare") {
          return {
            status: "thrown",
            outcome: null,
            diagnostics: { diagnostics: [], dropped_batches: 0, dropped_events: 0, dropped_bytes: 0 },
            recorded: {
              failure: null,
              transient: {
                stage: "pipeline",
                headSha: makePayload().head_sha ?? null,
                runnerReturned: false,
                sendAttemptPublicationId: null,
                rateLimited: null,
              },
              error: { name: "Error", message: "connection reset", cause: "upstream closed" },
            },
          };
        }
        const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
          ctx: unknown,
        ) => Promise<unknown>;
        return callback({ step: { name, count: 1 }, attempt: 1, config: {} });
      },
    } as WorkflowStep;
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          attemptId = ref.attemptId;
          await runReviewAttemptWorkflow(deps, ref, replayingStep, async () => {});
        },
      },
    );

    let thrown: unknown;
    try {
      await consumer(h.makeBatch(makePayload()));
    } catch (err) {
      thrown = err;
    }

    expect(attemptId).not.toBe("");
    expect(failureRows(db)).toHaveLength(1);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("connection reset");
    expect((thrown as Error).cause).toBe("upstream closed");
  });

  test("a reference prepare survives a platform-rejected review step with no cuts", async () => {
    h.queueState.attempts = QUEUE_MAX_ATTEMPTS;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    // Multibyte on purpose: a character count must not stand in for the bytes.
    const hunk = `+${"z".repeat(100)}界\n`.repeat(8840);
    h.sandbox.diffStdout = `diff --git a/big.txt b/big.txt\n--- a/big.txt\n+++ b/big.txt\n@@ -1,1 +1,9000 @@\n${hunk}`;
    const db = await createSeededTestD1();
    let attemptId = "";
    // The reference must name the whole stored input at the instant the platform
    // refuses the step; settlement releases the object afterwards.
    let storedAtRejection: string | null = null;
    const steps: Array<{ name: string; result?: unknown }> = [];
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const rejectedReview = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (name === "launch-runner") {
          const stored = await readWorkflowInput(h.reviewInputBucket.bucket, db as never, attemptId);
          storedAtRejection = stored.kind === "ok" ? stored.json : null;
          throw new Error("review platform rejected");
        }
        const result = await doStep(name, configOrCallback, maybeCallback);
        steps.push({ name, result });
        return result;
      },
    } as WorkflowStep;
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          attemptId = ref.attemptId;
          await runReviewAttemptWorkflow(deps, ref, rejectedReview, async () => {});
        },
      },
    );

    let thrown: unknown;
    try {
      await consumer(h.makeBatch(makePayload()));
    } catch (err) {
      thrown = err;
    }

    const prepare = steps.find((step) => step.name === "prepare")!.result as {
      diagnostics: { dropped_batches: number; dropped_events: number; dropped_bytes: number };
      outcome: { kind: string; artifact?: { attemptId: string; bytes: number } };
    };
    // Nothing was cut: the prepare result is a reference, not the input.
    expect(prepare.diagnostics).toMatchObject({ dropped_batches: 0, dropped_events: 0, dropped_bytes: 0 });
    expect(prepare.outcome.kind).toBe("prepared");
    expect(prepare.outcome.artifact?.attemptId).toBe(attemptId);
    // The platform rejection is surfaced, and the reference still names the
    // whole admitted input the step was handed.
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("review platform rejected");
    // R2 owns the bytes; the reference named the whole stored object at the
    // instant the platform refused the step (settlement releases it afterwards).
    expect(storedAtRejection).not.toBeNull();
    expect(new TextEncoder().encode(storedAtRejection!).byteLength).toBe(prepare.outcome.artifact?.bytes ?? -1);
    const marker = db.raw
      .prepare(
        `SELECT data_json FROM review_attempt_events
          WHERE attempt_id = ? AND event = 'log_budget_exhausted'
            AND json_extract(data_json, '$.cut') = 'handoff'`,
      )
      .get(attemptId) as { data_json: string } | null;
    expect(marker).toBeNull();
  });

  test("an unknown settlement states an owed, correlated disposition instead of claiming settled", async () => {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const db = await createSeededTestD1();
    const steps: Array<{ name: string; result?: unknown }> = [];
    const started: AttemptRef[] = [];
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const platformError = Object.assign(new Error("Attempt failed due to internal workflows error"), {
      name: "WorkflowInternalError",
    });
    const terminatedReview = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (name === "prepare") {
          const result = await doStep(name, configOrCallback, maybeCallback);
          // The incident shape: the paid exec was issued and its reply never
          // arrived, so the launch row holds an unobservable paid state.
          db.raw
            .prepare("UPDATE review_launches SET state = 'launched', launched_at_ms = ?")
            .run(Date.now());
          return result;
        }
        // The platform terminates the step while the paid exec is in flight.
        if (name === "launch-runner") throw platformError;
        const result = await doStep(name, configOrCallback, maybeCallback);
        steps.push({ name, result });
        return result;
      },
    } as WorkflowStep;
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          started.push(ref);
          await runReviewAttemptWorkflow(deps, ref, terminatedReview, async () => {});
        },
      },
    );

    await consumer(h.makeBatch(makePayload()));

    const attemptId = started[0]!.attemptId;
    const payload = makePayload();
    // The handoff keeps its settlement-start marker and stays unsettled: the
    // recovery lane's entry, never a completed settlement.
    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(payload));
    expect(handoff).not.toBeNull();
    expect(handoff!.settlingMs).not.toBeNull();
    expect(handoff!.settledMs).toBeNull();
    // The step result states the disposition instead of `settled: true`.
    expect(steps.find((step) => step.name === "settle-failure")!.result).toEqual({
      settled: false,
      settlement: "owed",
      cleanupHeld: true,
    });
    // One durable, correlated disposition: attempt, Workflow, step, Check key
    // and launch fence, plus the owning recovery lane.
    const row = db.raw
      .prepare(
        "SELECT data_json, error_code FROM review_attempt_events WHERE attempt_id = ? AND event = 'workflow_settlement_unobserved'",
      )
      .get(attemptId) as { data_json: string; error_code: string | null } | null;
    expect(row).not.toBeNull();
    expect(row!.error_code).toBe("review.internal.unclassified");
    expect(JSON.parse(row!.data_json)).toMatchObject({
      step: "settle-failure",
      step_attempt: 1,
      class: "failure",
      phase: "review",
      launch: "unpayable",
      launch_detail: "review.paid.reply_lost",
      disposition: "owed",
      owner: "lost-reply-sweep",
      head_sha: SHA,
    });
    // No definitive failure row is invented for an unobserved paid result.
    expect(failureRows(db)).toHaveLength(0);
  });

  test("a near-deadline attempt publishes and cleans up while the diagnostic store is delayed", async () => {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const db = await createSeededTestD1();
    const steps: Array<{ name: string; result?: unknown }> = [];
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const { promise: logsDelayed, resolve: releaseLogs } = Promise.withResolvers<void>();
    const { promise: logsEntered, resolve: signalEntered } = Promise.withResolvers<void>();
    let attemptRef: AttemptRef | null = null;
    const gatedStep = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (name === "attempt-log") {
          signalEntered();
          await logsDelayed;
        }
        const result = await doStep(name, configOrCallback, maybeCallback);
        if (name === "review") {
          // Only a short margin remains after the paid step: an awaited
          // diagnostic checkpoint ahead of collect/publish would spend it.
          attemptRef!.deadlineMs = Date.now() + 2_000;
        }
        steps.push({ name, result });
        return result;
      },
    } as WorkflowStep;
    let run: Promise<void> | null = null;
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          attemptRef = ref;
          run = runReviewAttemptWorkflow(deps, ref, gatedStep, async () => {});
          run.catch(() => undefined);
        },
      },
    );

    await consumer(h.makeBatch(makePayload()));
    await logsEntered;

    // Publication and cleanup are complete before the diagnostic checkpoint
    // starts, and the attempt's deadline had not been spent on logging.
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
    const launch = db.raw
      .prepare("SELECT state FROM review_launches WHERE attempt_id = ?")
      .get(attemptRef!.attemptId) as { state: string };
    expect(launch.state).toBe("persisted");
    expect(h.sandbox.destroyCalls).toBe(1);
    expect(Date.now()).toBeLessThan(attemptRef!.deadlineMs);

    releaseLogs();
    await run!;
    const log = steps.find((step) => step.name === "attempt-log")!.result as { persisted: number };
    expect(log.persisted).toBeGreaterThan(0);
  });

  test("near-limit fallback batches persist through the invocation's background lifetime", async () => {
    const db = await createSeededTestD1();
    const scheduled: Promise<unknown>[] = [];
    const deps = {
      env: { DB: db as never },
      log: h.testLog,
      background: { waitUntil: (promise: Promise<unknown>) => scheduled.push(promise) },
    } as unknown as Parameters<typeof persistFallbackDiagnostics>[0];
    const batches = [
      [
        {
          source: "sandbox" as const,
          event: "sandbox_command_finished" as const,
          attempt_id: "attempt-background",
          data: { method: "provision", paid: false, result: "provisioned", evidence_status: "none" },
        },
      ],
    ];

    persistFallbackDiagnostics(deps, batches);

    // The paid path never awaits the write: it is registered with the invocation.
    expect(scheduled).toHaveLength(1);
    await Promise.all(scheduled);
    const rows = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_attempt_events WHERE attempt_id = ?")
      .get("attempt-background") as { n: number };
    expect(rows.n).toBe(1);
  });

  test("multi-byte data and content stay within their byte bounds without U+FFFD", async () => {
    const db = await createSeededTestD1();
    const base = inlineWorkflowStep();
    let attemptId = "";
    const replayingStep = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (name === "prepare") {
          return {
            status: "ok",
            outcome: { kind: "settled", outcome: { kind: "ok" } },
            diagnostics: {
              diagnostics: [
                [
                  {
                    source: "sandbox",
                    event: "sandbox_output",
                    attempt_id: attemptId,
                    data: { detail: "あ".repeat(5_000) },
                    content: "い".repeat(30_000),
                  },
                ],
              ],
              dropped_batches: 0,
              dropped_events: 0,
              dropped_bytes: 0,
            },
            recorded: null,
          };
        }
        const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
          ctx: unknown,
        ) => Promise<unknown>;
        return callback({ step: { name, count: 1 }, attempt: 1, config: {} });
      },
    } as WorkflowStep;
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          attemptId = ref.attemptId;
          await runReviewAttemptWorkflow(deps, ref, replayingStep, async () => {});
        },
      },
    );

    await consumer(h.makeBatch(makePayload()));

    const row = db.raw
      .prepare(
        `SELECT data_json, content FROM review_attempt_events
          WHERE attempt_id = ? AND event = 'sandbox_output'`,
      )
      .get(attemptId) as { data_json: string; content: string | null };
    const data = JSON.parse(row.data_json) as Record<string, unknown>;
    expect(new TextEncoder().encode(JSON.stringify(data)).byteLength).toBeLessThanOrEqual(EVENT_DATA_MAX_BYTES);
    expect(JSON.stringify(data)).not.toContain("\uFFFD");
    expect(row.content).not.toBeNull();
    expect(new TextEncoder().encode(row.content!).byteLength).toBeLessThanOrEqual(CHUNK_MAX_BYTES);
    expect(row.content).not.toContain("\uFFFD");
  });

  test("a replayed prepare result persists its recorded batches with an empty buffer", async () => {
    const db = await createSeededTestD1();
    const steps: Array<{ name: string; config: WorkflowStepConfig | undefined; result?: unknown }> = [];
    const started: AttemptRef[] = [];
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    let recordedRef: AttemptRef | null = null;
    const replayingStep: WorkflowStep = {
      ...base,
      do: async (name, configOrCallback, maybeCallback) => {
        if (name === "prepare") {
          // A replay: the callback does NOT run; its recorded result is reused.
          return {
            status: "ok",
            outcome: { kind: "settled", outcome: { kind: "ok" } },
            diagnostics: {
              diagnostics: [
                [
                  {
                    source: "sandbox",
                    event: "sandbox_command_finished",
                    attempt_id: recordedRef!.attemptId,
                    data: { method: "provision", paid: false, result: "provisioned", evidence_status: "none" },
                  },
                ],
              ],
              dropped_batches: 0,
              dropped_events: 0,
              dropped_bytes: 0,
            },
            recorded: null,
          };
        }
        const config = typeof configOrCallback === "function" ? undefined : (configOrCallback as WorkflowStepConfig);
        const result = await doStep(name, configOrCallback, maybeCallback);
        steps.push({ name, config, result });
        return result;
      },
    } as WorkflowStep;
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never }),
      h.testLog,
      {
        ...h.overrides,
        startAttempt: async (deps, ref) => {
          started.push(ref);
          recordedRef = ref;
          steps.push({ name: "prepare", config: undefined });
          await runReviewAttemptWorkflow(deps, ref, replayingStep, async () => {});
        },
      },
    );

    await consumer(h.makeBatch(makePayload()));

    expect(steps.filter((step) => step.name === "review")).toHaveLength(0);
    expect(h.sandbox.calls).toHaveLength(0);
    const log = steps.find((step) => step.name === "attempt-log")!.result as { persisted: number };
    expect(log.persisted).toBe(1);
    const attemptId = started[0]!.attemptId;
    // The replayed batch is exactly once; the step trace writes are covered by
    // their own cases in the atomic phases suite.
    const rows = db.raw
      .prepare(
        "SELECT COUNT(*) AS n FROM review_attempt_events WHERE attempt_id = ? AND event = 'sandbox_command_finished'",
      )
      .get(attemptId) as { n: number };
    expect(rows.n).toBe(1);
  });
});

describe("review route — a conflict is resolved by the exact instance", () => {
  function ref(): AttemptRef {
    return { attemptId: "attempt-create-fence", payload: makePayload() } as unknown as AttemptRef;
  }

  test("a definite 4xx whose instance exists is a confirmation, not a failure", async () => {
    const verdict = await createWorkflowInstance(
      {
        create: async () => {
          throw Object.assign(new Error("invalid params"), { status: 422 });
        },
        get: async () => ({ status: async () => ({ status: "running" }) }),
      } as never,
      ref(),
    );

    expect(verdict).toBe("exists");
  });

  test("a 409 with a confirmed absence still stays unknown — acked, never settled as failed", async () => {
    await expect(
      createWorkflowInstance(
        {
          create: async () => {
            throw Object.assign(new Error("instance already exists"), { status: 409 });
          },
          get: async () => {
            throw Object.assign(new Error("no such instance"), { status: 404 });
          },
        } as never,
        ref(),
      ),
    ).rejects.toBeInstanceOf(WorkflowCreateAmbiguousError);
  });

  test("a definite 4xx with a FAILED instance read is unknown, never a definite failure", async () => {
    await expect(
      createWorkflowInstance(
        {
          create: async () => {
            throw Object.assign(new Error("invalid params"), { status: 422 });
          },
          get: async () => {
            throw new Error("Workflows API unavailable");
          },
        } as never,
        ref(),
      ),
    ).rejects.toBeInstanceOf(WorkflowCreateAmbiguousError);
  });

  test("a failed instance read also overrides a status the classifier would call definite", async () => {
    await expect(
      createWorkflowInstance(
        {
          create: async () => {
            throw Object.assign(new Error("invalid workflow configuration"), { status: 400 });
          },
          get: async () => ({
            status: async () => {
              throw new Error("status read failed");
            },
          }),
        } as never,
        ref(),
      ),
    ).rejects.toBeInstanceOf(WorkflowCreateAmbiguousError);
  });
});
