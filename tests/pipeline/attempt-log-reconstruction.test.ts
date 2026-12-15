import { describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

import type { CheckTransport } from "../../src/worker/check-reconcile";
import type { AdapterScript } from "../worker/helpers/check-reconcile";
import { OFFLINE_FETCH, agreeingScript, remoteFor, scriptedAdapter, scriptedCredentials } from "../worker/helpers/check-reconcile";
import { getLostReplySettleMs } from "../../src/dashboard/runtime-config-store";
import { RUNNER_PATH } from "../../src/pipeline/gitops";
import { readAttemptEvents, readDeliveryEvents } from "../../src/store/attempt-log-store";
import { deliveryKeyOf, readAttemptHandoff } from "../../src/store/review-route-store";
import { reconcileReviewRoute } from "../../src/pipeline/route-reconcile";
import { reconcileReviewChecks } from "../../src/worker/check-reconcile";
import { handleReviewJob } from "../../src/worker/handlers";
import { createConsumerHarness, makePayload, loadConsumer } from "../helpers/consumer-harness";
import { SHA, createSeededTestD1, OBSERVE_UNAVAILABLE } from "../helpers/consumer-fixtures";
import type { ReviewCommenter } from "../../src/pipeline/comment";
import type { D1Like } from "../../src/store/types";
import type { TestD1 } from "../store/helpers";

const { createReviewConsumer } = await loadConsumer();

/** The one paid command's remote run id. */
const CHECK_RUN_ID = 4242;
/** A secret-shape value the paid command's lost reply carries. */
const SYNTHETIC_SECRET = `sk-ant-api03-${"Z".repeat(40)}`;

const SILENT_LOG = { info: () => {}, warn: () => {} };

/** D1 has one writer; serialize batches so the held first delivery and the second never nest a transaction. */
function singleWriter(db: TestD1): D1Like {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    prepare: (query: string) => db.prepare(query),
    batch: (statements) => {
      const run = tail.then(() => db.batch(statements));
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

/** Await every registered write, including ones registered while awaiting. */
async function drain(waits: Promise<unknown>[]): Promise<void> {
  for (let seen = 0; seen < waits.length; ) {
    const batch = waits.slice(seen);
    seen = waits.length;
    await Promise.all(batch);
  }
}

describe("the PR #984 reply-lost sequence reconstructs from durable events alone", () => {
  test("webhook, handoff, paid reply-lost, settlement and the held second delivery", async () => {
    const db = await createSeededTestD1();
    const h = createConsumerHarness();
    const waits: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => void waits.push(promise);
    const queue = { send: async () => {} };
    const appDb = singleWriter(db);
    const env = await h.makeEnv({ DB: appDb as never });

    // ── Webhook face: one admitted delivery, its enqueue fact stamped before
    // anything the consumer writes.
    const payload = makePayload();
    const admission = await handleReviewJob(payload, {
      env: { IDEMPOTENCY_KV: env.IDEMPOTENCY_KV, REVIEW_QUEUE: queue as never, DB: appDb as never },
      log: SILENT_LOG,
      waitUntil,
    });
    if (admission.kind !== "enqueued") throw new Error(`expected an enqueue, got ${admission.kind}`);
    const admitted = admission.payload;
    await drain(waits);

    // ── The consumer route: real handoff, real inline Workflow, real Check
    // lifecycle. The paid command holds until the second delivery has been
    // refused, then loses its reply.
    const paidReached = Promise.withResolvers<void>();
    const paidRelease = Promise.withResolvers<void>();
    const invoked: Array<{ method: "provision" | "run_command" | "run_marked"; command: string }> = [];
    const lifecycleScript: AdapterScript = {
      begin: async (identity) => ({
        kind: "ready",
        remote: remoteFor(identity, { id: CHECK_RUN_ID, status: "in_progress", conclusion: null }),
      }),
      // The terminal update loses its reply: recovery belongs to the reconciler.
      complete: async () => ({ kind: "unavailable", reason: "terminal update reply lost" }),
    };
    const lifecycleAdapter = scriptedAdapter(db, lifecycleScript, {
      boundMs: () => 5_000,
      fetchImpl: OFFLINE_FETCH,
    } as CheckTransport);
    const commenter: ReviewCommenter = { ...h.fakeCommenter, checks: lifecycleAdapter };
    const overrides = {
      createAppCommenter: () => commenter,
      startAttempt: h.overrides.startAttempt,
      getSandbox: async () => ({
        provision: (marker: string, opts?: unknown) => {
          invoked.push({ method: "provision", command: marker });
          return h.fakeSandbox.provision(marker, opts);
        },
        runCommand: (command: string, opts?: unknown) => {
          invoked.push({ method: "run_command", command });
          return h.fakeSandbox.runCommand(command, opts);
        },
        destroy: () => h.fakeSandbox.destroy(),
        writeFile: h.fakeSandbox.writeFile,
        destroyMarked: (marker: string) => h.fakeSandbox.destroyMarked(marker),
        observeProcess: OBSERVE_UNAVAILABLE,
        runMarked: async (marker: string, command: string, opts?: unknown) => {
          invoked.push({ method: "run_marked", command });
          if (!command.includes(RUNNER_PATH)) return h.fakeSandbox.runMarked(marker, command, opts);
          paidReached.resolve();
          await paidRelease.promise;
          return { kind: "reply-lost" as const, cause: `container exec reply lost ${SYNTHETIC_SECRET}` };
        },
      }),
    };
    const consumer = createReviewConsumer(env, h.testLog, overrides, { waitUntil });

    const firstRun = consumer(h.makeBatch(admitted));
    await paidReached.promise;

    // ── The second delivery, a different key, while the PR's guard is held.
    const secondPayload = { ...admitted, attachDeliveryId: "reconstruction-second" };
    expect(deliveryKeyOf(secondPayload)).not.toBe(deliveryKeyOf(admitted));
    await consumer(h.makeBatch(secondPayload));

    paidRelease.resolve();
    await firstRun;
    await drain(waits);

    // ── Identity: the handoff's attempt and the Check's frozen launch pair.
    const firstKey = deliveryKeyOf(admitted);
    const handoff = await readAttemptHandoff(db, firstKey);
    expect(handoff).not.toBeNull();
    const attemptId = handoff!.attemptId;
    const check = db.raw
      .query("SELECT id, attempt_key, generation FROM review_checks WHERE head_sha = ?")
      .get(SHA) as { id: string; attempt_key: string; generation: number };
    const launch = db.raw
      .query("SELECT attempt_id, attempt_key, attempt_generation FROM review_launches WHERE attempt_id = ?")
      .get(attemptId) as { attempt_id: string; attempt_key: string; attempt_generation: number };
    expect(launch.attempt_key).toBe(check.attempt_key);
    expect(launch.attempt_generation).toBe(check.generation);

    // ── Events only: the sequence this attempt actually lived.
    let events = await readAttemptEvents(db, attemptId);
    const at = (predicate: (event: (typeof events)[number]) => boolean): number => {
      const index = events.findIndex(predicate);
      expect(index).toBeGreaterThanOrEqual(0);
      return index;
    };
    const enqueued = at((event) => event.event === "webhook_enqueued");
    const handoffCreated = at((event) => event.event === "consumer_handoff_created");
    const reviewStarted = at(
      (event) => event.event === "workflow_step_started" && event.data.step === "launch-runner",
    );
    const paidLost = at(
      (event) =>
        event.event === "sandbox_command_finished" &&
        event.data.paid === true &&
        event.data.result === "reply_lost",
    );
    const settlementPath = at((event) => event.event === "workflow_settlement_path");
    const settlementFinished = at((event) => event.event === "workflow_settlement_finished");
    expect(enqueued).toBeLessThan(handoffCreated);
    expect(handoffCreated).toBeLessThan(reviewStarted);
    expect(reviewStarted).toBeLessThan(paidLost);
    expect(paidLost).toBeLessThan(settlementPath);
    expect(settlementPath).toBeLessThan(settlementFinished);

    // I9: every command the fixture invoked has exactly one durable fact, in
    // invocation order, including the pre-run commands and the paid reply-lost.
    const commandEvents = events.filter((event) => event.event === "sandbox_command_finished");
    expect(commandEvents.map((event) => event.data.method)).toEqual(invoked.map((call) => call.method));
    expect(commandEvents.map((event) => event.data.command)).toEqual(invoked.map((call) => call.command));
    expect(commandEvents.filter((event) => event.data.paid === true)).toHaveLength(1);
    // Every envelope carries this attempt's identity, and no synthetic secret.
    for (const event of events) {
      expect(event.attempt_id === attemptId || event.delivery_key === firstKey).toBe(true);
    }
    expect(JSON.stringify(events)).not.toContain(SYNTHETIC_SECRET);

    // ── The guard-held second delivery has no attempt id: only the delivery
    // key read can see its admission.
    const secondEvents = await readDeliveryEvents(db, deliveryKeyOf(secondPayload));
    const decided = secondEvents.find((event) => event.event === "consumer_admission_decided");
    expect(decided).toBeDefined();
    expect(decided!.attempt_id).toBeNull();
    expect(decided!.data.reason).toBe("pr-held");
    for (const event of secondEvents) expect(event.delivery_key).toBe(deliveryKeyOf(secondPayload));
    expect(JSON.stringify(secondEvents)).not.toContain(SYNTHETIC_SECRET);

    // ── The lost-reply route lane, past the handoff deadline plus the guard
    // window, on the same database.
    const settle = await getLostReplySettleMs(db);
    const reconcileAt = (handoff!.deadlineMs ?? Date.now()) + settle.settleMs + 1;
    await reconcileReviewRoute(
      {
        DB: appDb as never,
        REVIEW_QUEUE: queue as never,
        IDEMPOTENCY_KV: env.IDEMPOTENCY_KV,
        log: h.testLog,
        waitUntil,
      },
      reconcileAt,
    );
    await drain(waits);

    // ── The Check reconciler with the real lifecycle/frozen launch pair. Its
    // scripted transport is offline; the adapter is store-backed.
    const checkRow = db.raw
      .query("SELECT id, execution_deadline_ms, next_attempt_ms FROM review_checks WHERE id = ?")
      .get(check.id) as { id: string; execution_deadline_ms: number; next_attempt_ms: number | null };
    const checkNow = Math.max(reconcileAt, checkRow.execution_deadline_ms, checkRow.next_attempt_ms ?? 0) + 1;
    await reconcileReviewChecks({ DB: appDb as never } as never, {
      now: () => checkNow,
      credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      fetchImpl: OFFLINE_FETCH,
      log: SILENT_LOG,
      waitUntil,
    });
    await drain(waits);

    // ── The final fact still comes from the public read, bound to this attempt,
    // and the concluded Check sorts AFTER the settlement in the SAME ordered read.
    events = await readAttemptEvents(db, attemptId);
    const settledAt = events.findIndex((event) => event.event === "workflow_settlement_finished");
    const concludedAt = events.findIndex(
      (event) => event.event === "check_recovery_finished" && event.data.outcome === "concluded",
    );
    expect(settledAt).toBeGreaterThanOrEqual(0);
    expect(concludedAt).toBeGreaterThan(settledAt);
    const concluded = events[concludedAt]!;
    expect(concluded.attempt_id).toBe(attemptId);
    expect(concluded.data.check_id).toBe(check.id);
    expect(concluded.data.desired).toBe("failure");
    for (const event of events) {
      expect(event.attempt_id === attemptId || event.delivery_key === firstKey).toBe(true);
    }
    expect(JSON.stringify(events)).not.toContain(SYNTHETIC_SECRET);
  }, 30_000);
});
