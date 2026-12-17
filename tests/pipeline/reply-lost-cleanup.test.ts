import { describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

import { createConsumerHarness, makePayload, type ConsumerHarness } from "../helpers/consumer-harness";
import {
  registerGitOpsCommands,
  RUNNER_CMDS,
  SHA,
  VALID_OUTPUT,
  type ScriptedObservation,
} from "../helpers/consumer-fixtures";
import { PROCESS_DIR_ROOT, processResultReadDiagnosticCommand } from "../../src/pipeline/gitops";
import { inlineWorkflowStep } from "../helpers/workflow-route";
import { withFrozenClock } from "../helpers/clock";
import { makeAttemptRef, makeWorkflowDeps } from "../helpers/workflow-attempt";
import type { TestD1 } from "../store/helpers";
import type { ReviewSandbox } from "../../src/pipeline/sandbox";
import type { AttemptRef, PreparedAttempt, ProcessDeps } from "../../src/pipeline/review-attempt-execution";
import type { ReviewOutput } from "../../src/review/schema";
import type { AttemptEventInput } from "../../src/contracts/log-event";
import { FINDINGS_MAX, FINDING_BODY_MAX, parseReviewOutput } from "../../src/review/schema";

// Dynamic on purpose: the workerd shim must be registered before the workflow
// and pipeline graphs are evaluated.
const { runReviewAttemptWorkflow, boundPhaseStepResult } = await import("../../src/workflow/review");
const { cleanupAttempt } = await import("../../src/pipeline/review-attempt-execution");
const { priorAttemptStopEvidence } = await import("../../src/pipeline/consumer");
const { acquireInflight } = await import("../../src/store/inflight-store");
const { attemptSandboxId, claimReviewAttempt, readReviewLaunch } = await import("../../src/pipeline/review-attempt");
const { prepareAttempt, reviewAttempt, collectAttempt } = await import("../../src/pipeline/review-attempt-execution");
const { readPublication } = await import("../../src/store/finding-lifecycle");
const { appendAttemptEvents, readAttemptEvents } = await import("../../src/store/attempt-log-store");
const { drainSandboxDiagnostics } = await import("../../src/pipeline/sandbox-observer");

const ATTEMPT_ID = "attempt-reply-lost-0001";

function inflightRows(db: TestD1): string[] {
  const rows = db.raw.prepare("SELECT attempt_id FROM review_inflight").all() as Array<{ attempt_id: string }>;
  return rows.map((row) => row.attempt_id);
}

function failureRows(db: TestD1): unknown[] {
  return db.raw.prepare("SELECT id FROM review_failures").all() as unknown[];
}

async function teardownOf(db: TestD1, attemptId = ATTEMPT_ID): Promise<Array<Record<string, unknown>>> {
  const events = await readAttemptEvents(db as never, attemptId);
  return events
    .filter((event) => event.event === "sandbox_teardown")
    .map((event) => event.data as Record<string, unknown>);
}

/** The teardown an exited-but-unusable recovered run records while holding capacity. */
const EXITED_UNPROVEN = {
  result: "unproven",
  retention: "unknown",
  inflight_released: false,
  process_state: "exited",
  stop_reason: "exited",
  observation_complete: true,
};

/** The same exit after the failure row let cleanup destroy the proven container. */
const EXITED_DESTROYED = {
  result: "destroyed",
  retention: "retained",
  inflight_released: true,
  process_state: "exited",
  stop_reason: "exited",
  observation_complete: true,
};

/**
 * Run the whole workflow on a lost paid reply whose observation lane answers
 * the script: one invocation, one admission row, the workflow's own cleanup.
 */
async function lostReplyWorkflow(
  script: (h: ConsumerHarness) => void,
  decorate?: (deps: ProcessDeps) => void,
): Promise<{ h: ConsumerHarness; db: TestD1; failure: unknown }> {
  const h = createConsumerHarness();
  const { deps, db } = await makeWorkflowDeps(h);
  const payload = makePayload();
  registerGitOpsCommands(h.sandbox, payload);
  h.sandbox.resolvedSha = SHA;
  h.sandbox.runnerError = new Error("the exec's reply was lost");
  const ref = makeAttemptRef(payload, ATTEMPT_ID);
  expect(
    await acquireInflight(db as never, ref.inflight.key, {
      systemCap: 32,
      workspaceCap: 16,
      attemptId: ATTEMPT_ID,
      ttlSeconds: 900,
      headSha: SHA,
      now: new Date().toISOString(),
    }),
  ).toEqual({ ok: true });
  const pending: Promise<unknown>[] = [];
  deps.background = { waitUntil: (promise) => pending.push(promise) };
  script(h);
  decorate?.(deps);
  let failure: unknown;
  try {
    await runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {});
  } catch (err) {
    // A classified `failure` class rethrows after teardown; the test asserts the
    // teardown, not the invocation's exit.
    failure = err;
  } finally {
    await Promise.allSettled(pending);
  }
  return { h, db, failure };
}

describe("a lost paid reply stops the container before releasing the guard", () => {
  test("the workflow's cleanup destroys the child, frees the slot and admits a successor", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerError = new Error("the exec's reply was lost");
    // The observation lane answers `lost`: the child is gone with no exit code,
    // so THIS invocation's stop intent authorizes the destroy, recorded as lost.
    h.sandbox.observations = [{ ...RUNNING, state: "lost" }];
    const ref = makeAttemptRef(payload, ATTEMPT_ID);
    expect(
      await acquireInflight(db as never, ref.inflight.key, {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: ATTEMPT_ID,
        ttlSeconds: 900,
        headSha: SHA,
        now: new Date().toISOString(),
      }),
    ).toEqual({ ok: true });

    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    // Pause the destroy itself: the guard must keep holding while the stop
    // proof is unresolved, and move only once it resolves.
    const destroyReached = Promise.withResolvers<void>();
    const destroyResolved = Promise.withResolvers<void>();
    const destroy = h.fakeSandbox.destroy;
    h.fakeSandbox.destroy = async () => {
      destroyReached.resolve();
      await destroyResolved.promise;
      await destroy();
    };

    const run = runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {});
    await destroyReached.promise;

    // Mid-teardown: the container is not proven stopped, so the real successor
    // admission still refuses and names this attempt as the holder.
    expect(h.sandbox.destroyCalls).toBe(0);
    expect(
      await acquireInflight(db as never, ref.inflight.key, {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: "successor-attempt-0001",
        ttlSeconds: 900,
        headSha: SHA,
        now: new Date().toISOString(),
      }),
    ).toMatchObject({ ok: false, reason: "pr-held", heldAttemptId: ATTEMPT_ID });

    destroyResolved.resolve();
    await run;
    await Promise.allSettled(pending);

    // One paid exec, and the destroy is the stop proof — never a second attempt.
    expect(h.sandbox.calls.filter((call) => call.cmd.includes("bun run"))).toHaveLength(1);
    expect(h.sandbox.destroyCalls).toBe(1);
    // The paid outcome stays unobservable: the recovery lane still owns its row,
    // but the slot is free only because the container is gone.
    expect(await readReviewLaunch(db as never, ATTEMPT_ID)).toMatchObject({ state: "launched" });
    expect(failureRows(db)).toHaveLength(0);
    expect(inflightRows(db)).toEqual([]);
    expect(
      h.logLines.filter((line) => line.fields.event === "sandbox_teardown_unproven"),
    ).toHaveLength(0);
    // The teardown records the observation it acted on: lost, not a clean exit.
    expect(await teardownOf(db)).toEqual([
      {
        result: "destroyed",
        retention: "unknown",
        inflight_released: true,
        process_state: "lost",
        stop_reason: "lost",
        observation_complete: false,
      },
    ]);
    // With the stop proven, the same successor admission now lands.
    expect(
      await acquireInflight(db as never, ref.inflight.key, {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: "successor-attempt-0001",
        ttlSeconds: 900,
        headSha: SHA,
        now: new Date().toISOString(),
      }),
    ).toEqual({ ok: true });
  });

  test("a destroy that cannot be proven holds the slot for the same attempt", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerError = new Error("the exec's reply was lost");
    h.sandbox.observations = [{ ...RUNNING, state: "lost" }];
    h.sandbox.destroyError = new Error("destroy rpc lost");
    const ref = makeAttemptRef(payload, ATTEMPT_ID);
    expect(
      await acquireInflight(db as never, ref.inflight.key, {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: ATTEMPT_ID,
        ttlSeconds: 900,
        headSha: SHA,
        now: new Date().toISOString(),
      }),
    ).toEqual({ ok: true });

    await runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {});

    expect(h.sandbox.destroyCalls).toBe(1);
    expect(inflightRows(db)).toEqual([ATTEMPT_ID]);
    expect(
      h.logLines.filter((line) => line.fields.event === "sandbox_teardown_unproven"),
    ).toHaveLength(1);
    // A successor is still guard-held: nothing proved the child stopped.
    const successor = await acquireInflight(db as never, ref.inflight.key, {
      systemCap: 32,
      workspaceCap: 16,
      attemptId: "successor-attempt-0002",
      ttlSeconds: 900,
      headSha: SHA,
      now: new Date().toISOString(),
    });
    expect(successor.ok).toBe(false);
    if (!successor.ok) expect(successor.reason).toBe("pr-held");
  });

  test("cleanup without the stop proof keeps the veto", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    const ref = makeAttemptRef(payload, ATTEMPT_ID);
    expect(
      await acquireInflight(db as never, ref.inflight.key, {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: ATTEMPT_ID,
        ttlSeconds: 900,
        headSha: SHA,
        now: new Date().toISOString(),
      }),
    ).toEqual({ ok: true });
    // A `launched` row proves the paid step was SENT: only the stop input may
    // destroy it, so the plain cleanup still holds capacity.
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms, sandbox_id, activated_ms)
         VALUES (?, 'launched', ?, ?, ?, ?)`,
      )
      .run(ATTEMPT_ID, Date.now(), Date.now(), attemptSandboxId(ATTEMPT_ID), Date.now());

    expect(await cleanupAttempt(deps, ref, { headSha: SHA })).toEqual({ retention: "unknown", released: false });
    expect(h.sandbox.destroyCalls).toBe(0);
    // The veto leaves the admission row exactly where it was.
    expect(inflightRows(db)).toEqual([ATTEMPT_ID]);
  });
});

describe("teardown records the final observation", () => {
  test("a recovered success carries its exited observation into teardown without a second probe", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(h, JSON.stringify(VALID_OUTPUT));
    });
    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({ state: "persisted" });

    const pending: Promise<unknown>[] = [];
    run.deps.background = { waitUntil: (promise) => pending.push(promise) };
    expect(await cleanupAttempt(run.deps, run.ref)).toEqual({ retention: "retained", released: true });
    await Promise.allSettled(pending);

    expect(await teardownOf(run.db)).toEqual([
      {
        result: "destroyed",
        retention: "retained",
        inflight_released: true,
        process_state: "exited",
        stop_reason: "exited",
        observation_complete: true,
      },
    ]);
    // Cleanup read the persisted observation: it never probed the container again.
    expect(run.h.sandbox.observeCalls).toBe(1);
  });

  test("an unavailable observation never destroys the child: capacity stays held", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerError = new Error("the exec's reply was lost");
    h.sandbox.observations = [{ ...RUNNING, state: "unavailable" }];
    const ref = makeAttemptRef(payload, ATTEMPT_ID);
    expect(
      await acquireInflight(db as never, ref.inflight.key, {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: ATTEMPT_ID,
        ttlSeconds: 900,
        headSha: SHA,
        now: new Date().toISOString(),
      }),
    ).toEqual({ ok: true });
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };

    await runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {});
    await Promise.allSettled(pending);

    expect(h.sandbox.destroyCalls).toBe(0);
    expect(inflightRows(db)).toEqual([ATTEMPT_ID]);
    expect(h.logLines.filter((line) => line.fields.event === "sandbox_teardown_unproven")).toHaveLength(1);
    expect(await teardownOf(db)).toEqual([
      {
        result: "unproven",
        retention: "unknown",
        inflight_released: false,
        process_state: "unavailable",
        stop_reason: "unavailable",
        observation_complete: false,
      },
    ]);
  });

  test("a spent observation window records deadline_exhausted and stops the running child", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [RUNNING];
    });
    // The paid call had already spent the attempt's window: the lane may take
    // one probe, then the same frozen deadline ends it.
    run.prepared.runnerDeadlineMs = Date.now() + 300;

    const outcome = await reviewAttempt(run.deps, run.ref, run.prepared);
    if (!("failure" in outcome) || outcome.failure.class !== "unknown") {
      throw new Error("expected the classified unknown");
    }
    expect(outcome.failure).toMatchObject({
      paidChildMayRun: true,
      stopReason: "deadline_exhausted",
      observation: { state: "running" },
    });

    const pending: Promise<unknown>[] = [];
    run.deps.background = { waitUntil: (promise) => pending.push(promise) };
    await cleanupAttempt(run.deps, run.ref, {
      stopPaidChild: true,
      observation: outcome.failure.observation ?? null,
      stopReason: outcome.failure.stopReason,
    });
    await Promise.allSettled(pending);

    expect(await teardownOf(run.db)).toEqual([
      {
        result: "destroyed",
        retention: "unknown",
        inflight_released: true,
        process_state: "running",
        stop_reason: "deadline_exhausted",
        observation_complete: false,
      },
    ]);
    expect(run.h.sandbox.observeCalls).toBe(1);
  });
  test("a recovered exit 124 carries its exited observation into teardown", async () => {
    const { h, db } = await lostReplyWorkflow((scripted) => {
      scripted.sandbox.observations = [exited(124, { stderrTail: "killed at the exec deadline" })];
    });

    expect(await teardownOf(db)).toEqual([EXITED_DESTROYED]);
    // The observation was carried through the budget classification, never re-probed.
    expect(h.sandbox.observeCalls).toBe(1);
  });

  test("a recovered budget-exhaustion document carries its exited observation into teardown", async () => {
    const { h, db } = await lostReplyWorkflow((scripted) => {
      scripted.sandbox.observations = [exited(0)];
      publishResult(
        scripted,
        JSON.stringify({ schema: "mstar.review-budget-exhausted/v1", seatsDispatched: 3, seatsStopped: 2 }),
      );
    });

    expect(await teardownOf(db)).toEqual([EXITED_DESTROYED]);
    expect(h.sandbox.observeCalls).toBe(1);
  });

  test("a recovered ordinary runner failure still carries its exited observation", async () => {
    const { h, db, failure } = await lostReplyWorkflow((scripted) => {
      scripted.sandbox.observations = [exited(1, { stderrTail: "the runner crashed" })];
    });

    expect(String(failure)).toMatch(/runner failed: exit 1/);
    expect(await teardownOf(db)).toEqual([
      expect.objectContaining({
        process_state: "exited",
        stop_reason: "exited",
        observation_complete: true,
      }),
    ]);
    expect(h.sandbox.observeCalls).toBe(1);
  });

  test("a recovered success whose completion write fails still tears down as exited", async () => {
    const { h, db } = await lostReplyWorkflow(
      (scripted) => {
        scripted.sandbox.observations = [exited(0)];
        publishResult(scripted, JSON.stringify(VALID_OUTPUT));
      },
      (deps) => {
        const base = deps.env.DB;
        deps.env = {
          ...deps.env,
          DB: {
            prepare(query: string) {
              if (query.includes("SET state = 'persisted'")) {
                return {
                  bind: () => ({
                    run: async () => {
                      throw new Error("completion write lost");
                    },
                  }),
                } as never;
              }
              return base.prepare(query);
            },
            batch: (statements: never[]) => base.batch(statements),
          } as never,
        };
      },
    );

    expect(await teardownOf(db)).toEqual([EXITED_UNPROVEN]);
    expect(h.sandbox.observeCalls).toBe(1);
  });
});

describe("the guard still refuses unproven stops", () => {
  test("a running container and an unobservable one are never a release", async () => {
    const h = createConsumerHarness();
    const { db } = await makeWorkflowDeps(h);
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");

    const running: (binding: unknown, id: string) => Promise<ReviewSandbox> = async () =>
      ({ revoke: async () => ({ revoked: false, running: true }) }) as unknown as ReviewSandbox;
    expect(await priorAttemptStopEvidence(db as never, running, undefined, ATTEMPT_ID)).toBe("running");

    const unavailable: (binding: unknown, id: string) => Promise<ReviewSandbox> = async () => {
      throw new Error("the container handle could not be resolved");
    };
    expect(await priorAttemptStopEvidence(db as never, unavailable, undefined, ATTEMPT_ID)).toBe("unavailable");
  });

  test("a persisted result is a stop proof and its container is torn down", async () => {
    // The container double deliberately has no `revoke`: the canonical teardown is `destroyMarked`.
    const h = createConsumerHarness();
    const { db } = await makeWorkflowDeps(h);
    const at = Date.now();
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, at, null)).toBe("claimed");
    db.raw
      .prepare(
        `UPDATE review_launches
            SET state = 'persisted', launched_at_ms = ?, persisted_at_ms = ?, activated_ms = ?,
                result_outcome = 'persisted', result_json = '{}'
          WHERE attempt_id = ?`,
      )
      .run(at, at, at, ATTEMPT_ID);

    let destroyed = 0;
    const sandboxDouble: (binding: unknown, id: string) => Promise<ReviewSandbox> = async () =>
      ({
        destroyMarked: async () => {
          destroyed += 1;
          return "destroyed" as const;
        },
      }) as unknown as ReviewSandbox;
    expect(await priorAttemptStopEvidence(db as never, sandboxDouble, undefined, ATTEMPT_ID)).toBe("revoked");
    expect(destroyed).toBe(1);
    const row = db.raw
      .prepare("SELECT revoked_ms FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { revoked_ms: number | null } | null;
    expect(row?.revoked_ms).not.toBeNull();
  });
});

/** Cloudflare Workflows' non-stream step-return ceiling and its reserved headroom. */
const STEP_RESULT_MAX_BYTES = 1_048_576;
const STEP_RESULT_SAFETY_BYTES = 128 * 1024;

type RecoveryHarness = {
  h: ConsumerHarness;
  deps: ProcessDeps;
  db: TestD1;
  ref: AttemptRef;
  prepared: PreparedAttempt;
};

function exited(exitCode: number, overrides: Partial<ScriptedObservation> = {}): ScriptedObservation {
  const base: ScriptedObservation = {
    state: "exited",
    pid: 4_242,
    bootId: "boot-0001",
    startedAt: 1_767_000_000_000,
    exitCode,
    stdoutTail: null,
    stderrTail: null,
    complete: true,
  };
  return Object.assign(base, overrides);
}

/** A still-running process: the paid child has not published an exit code yet. */
const RUNNING: ScriptedObservation = {
  state: "running",
  pid: 4_242,
  bootId: "boot-0001",
  startedAt: 1_767_000_000_000,
  exitCode: null,
  stdoutTail: null,
  stderrTail: null,
  complete: false,
};

/** What the launcher's bounded read reports for the attempt's `result` document. */
function publishResult(h: ConsumerHarness, document: string, flag: "0" | "1" = "0"): void {
  h.sandbox.processResult = { content: document, flag, exitCode: 0 };
}

function resultReads(h: ConsumerHarness): number {
  return h.sandbox.calls.filter((call) => call.cmd.includes(`${PROCESS_DIR_ROOT}/`) && call.cmd.includes("/result"))
    .length;
}

function paidCalls(h: ConsumerHarness): number {
  return h.sandbox.calls.filter((call) => RUNNER_CMDS.has(call.cmd)).length;
}

/** Prepare succeeds, then the paid exec's reply is lost: the recovery lane's entry. */
async function losePaidReply(script: (h: ConsumerHarness) => void): Promise<RecoveryHarness> {
  const h = createConsumerHarness();
  const { deps, db } = await makeWorkflowDeps(h);
  const payload = makePayload();
  registerGitOpsCommands(h.sandbox, payload);
  h.sandbox.resolvedSha = SHA;
  h.sandbox.runnerError = new Error("the exec's reply was lost");
  script(h);
  const ref = makeAttemptRef(payload, ATTEMPT_ID);
  const step = await prepareAttempt(deps, ref);
  if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
  // The phase boundary is data: the review step reads only the handoff.
  return { h, deps, db, ref, prepared: JSON.parse(JSON.stringify(step.prepared)) as PreparedAttempt };
}

/** Collect the paid result and return the body the publication is staged with. */
async function publishedBody(run: RecoveryHarness): Promise<string> {
  const collected = await collectAttempt(run.deps, run.ref, run.prepared);
  if (collected.kind !== "collected") throw new Error(`collect did not stage a publication: ${collected.kind}`);
  const staged = await readPublication(run.db as never, collected.collected.publicationId);
  if (staged === null) throw new Error("the staged publication row is missing");
  return staged.payload.body;
}

describe("a lost paid reply is recovered from the same attempt's process evidence", () => {
  test("a process that exits after the lost reply yields its result, with no second paid command", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(h, JSON.stringify(VALID_OUTPUT));
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({ state: "persisted" });
    expect(run.h.sandbox.observeCalls).toBe(1);
    expect(paidCalls(run.h)).toBe(1);
    expect(resultReads(run.h)).toBe(1);
    const row = await readReviewLaunch(run.db as never, ATTEMPT_ID);
    expect(row?.state).toBe("persisted");
    if (row?.state !== "persisted") throw new Error(`the launch row is ${row?.state}, not persisted`);
    expect(JSON.parse(row.execution.run.stdout)).toEqual(VALID_OUTPUT);
  });

  test("a still-running process is polled until it exits, then collected once", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [RUNNING, exited(0)];
      publishResult(h, JSON.stringify(VALID_OUTPUT));
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({ state: "persisted" });
    expect(run.h.sandbox.observeCalls).toBe(2);
    expect(paidCalls(run.h)).toBe(1);
    expect(resultReads(run.h)).toBe(1);
  });

  test("a process that disappears without an exit code stays an explicit unknown", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [{ ...RUNNING, state: "lost" }];
      // A leftover document can never answer for a process nobody observed exiting.
      publishResult(h, JSON.stringify(VALID_OUTPUT));
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({
      kind: "failed",
      failure: { class: "unknown", code: "review.paid.reply_lost" },
    });
    expect(resultReads(run.h)).toBe(0);
    expect(paidCalls(run.h)).toBe(1);
  });

  test("a replaced boot identity never consumes a leftover result document", async () => {
    const run = await losePaidReply((h) => {
      // `unavailable` is the probe's answer for a boot that is not the one the
      // evidence was recorded on, so a reused PID can never inherit this attempt.
      h.sandbox.observations = [{ ...RUNNING, state: "unavailable", bootId: "boot-replaced" }];
      publishResult(h, JSON.stringify(VALID_OUTPUT));
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({
      kind: "failed",
      failure: { class: "unknown", code: "review.paid.reply_lost" },
    });
    expect(resultReads(run.h)).toBe(0);
    expect(paidCalls(run.h)).toBe(1);
  });

  test("a deadline spent before the process exits is not extended", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [RUNNING];
      publishResult(h, JSON.stringify(VALID_OUTPUT));
    });
    // The clock the reply was lost under: the observation lane gets no fresh budget.
    run.prepared.runnerDeadlineMs = Date.now() + 300;

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({
      kind: "failed",
      failure: { class: "unknown", code: "review.paid.reply_lost" },
    });
    expect(run.h.sandbox.observeCalls).toBe(1);
    expect(resultReads(run.h)).toBe(0);
    expect(paidCalls(run.h)).toBe(1);
  });

  test("the launcher's over-cap marker is uncollectible, never a shorter success", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(h, "", "1");
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({
      kind: "failed",
      failure: { class: "unknown", code: "review.paid.reply_lost" },
    });
    expect(paidCalls(run.h)).toBe(1);
  });

  test("a truncated document is never parsed as a success", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(h, '{"schema":"mstar.review/v1","verdict":"needs fixes","findings":[');
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({
      kind: "failed",
      failure: { class: "unknown", code: "review.paid.reply_lost" },
    });
    expect(paidCalls(run.h)).toBe(1);
  });

  test("a recovered exit 124 keeps the sandbox-kill classification", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(124, { stderrTail: "killed at the exec deadline" })];
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({
      kind: "failed",
      failure: { class: "budget", window: "runner", outcome: { cause: "sandbox-kill" } },
    });
    expect(paidCalls(run.h)).toBe(1);
  });

  test("a recovered ordinary failure stays a runner failure, not a lost reply", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(1, { stderrTail: "the runner crashed" })];
    });

    await expect(reviewAttempt(run.deps, run.ref, run.prepared)).rejects.toThrow(/runner failed: exit 1/);
    expect(paidCalls(run.h)).toBe(1);
  });

  test("a recovered budget-exhausted signal keeps its own classification", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(
        h,
        JSON.stringify({ schema: "mstar.review-budget-exhausted/v1", seatsDispatched: 3, seatsStopped: 2 }),
      );
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({
      kind: "failed",
      failure: { class: "budget", window: "runner", outcome: { cause: "runner-deadline" } },
    });
    expect(paidCalls(run.h)).toBe(1);
  });

  test("same-boot evidence from an earlier launch never answers for this paid call", async () => {
    const run = await losePaidReply((h) => {
      // A stale directory can hold a same-boot PID, start and an exit code that
      // look internally consistent; only the nonce says whose launch it is.
      h.sandbox.observations = [exited(0, { launchNonce: "nonce-from-an-earlier-launch" })];
      publishResult(h, JSON.stringify(VALID_OUTPUT));
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({
      kind: "failed",
      failure: { class: "unknown", code: "review.paid.reply_lost" },
    });
    // The old document is never even read.
    expect(resultReads(run.h)).toBe(0);
    expect(paidCalls(run.h)).toBe(1);
  });

  test("evidence that records no launch nonce cannot answer for this paid call", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0, { launchNonce: null })];
      publishResult(h, JSON.stringify(VALID_OUTPUT));
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({
      kind: "failed",
      failure: { class: "unknown", code: "review.paid.reply_lost" },
    });
    expect(resultReads(run.h)).toBe(0);
    expect(paidCalls(run.h)).toBe(1);
  });

  test("a valid envelope whose own fields exceed the step budget stays unknown", async () => {
    // Valid under the 8 MiB raw cap and unchanged by cap/clamp (no findings), so
    // only the measured step-result bound can refuse it.
    const raw = JSON.stringify({ ...VALID_OUTPUT, summary_md: "s".repeat(1_100_000) });
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(h, raw);
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({
      kind: "failed",
      failure: { class: "unknown", code: "review.paid.reply_lost" },
    });
    expect(paidCalls(run.h)).toBe(1);
    expect(resultReads(run.h)).toBe(1);
  });

  test("a recovered publication states the findings the recovery cap dropped", async () => {
    const findings: ReviewOutput["findings"] = Array.from({ length: 60 }, (_, index) => ({
      mergeClass: "should-fix",
      file_path: "src/auth.ts",
      line_start: 21,
      line_end: 21,
      title: `finding ${index}`,
      body: `body ${index}`,
    }));
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(h, JSON.stringify({ ...VALID_OUTPUT, findings }));
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({ state: "persisted" });
    const body = await publishedBody(run);
    // 60 raw findings, the recovery cap keeps FINDINGS_MAX and reports the rest.
    expect(body).toContain(`(+${60 - FINDINGS_MAX} more findings omitted)`);
  });

  test("a recovered result is sanitized in the collect path's order, so no credential prefix survives", async () => {
    // "sk-test" is the harness runner key, i.e. one of the attempt's sealed
    // exact secret values. The first finding's suggestion fence crosses the body
    // clamp boundary with the credential INSIDE it; the second puts the
    // credential itself across that boundary, so truncating before redaction
    // would publish a prefix of it.
    const straddling = `${"x".repeat(1_990)}sk-test${"y".repeat(500)}`;
    // Non-hex sentinel: the published body appends a random hex UUID marker,
    // so hex runs like "bbb" could collide with it.
    const inSuggestion = `${"a".repeat(1_900)}\n\`\`\`suggestion\n${"z".repeat(300)} sk-test\n\`\`\``;
    const findings: ReviewOutput["findings"] = [
      { mergeClass: "should-fix", file_path: "src/auth.ts", title: "suggestion", body: inSuggestion },
      { mergeClass: "should-fix", file_path: "src/auth.ts", title: "straddling", body: straddling },
    ];
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(h, JSON.stringify({ ...VALID_OUTPUT, findings }));
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({ state: "persisted" });
    const body = await publishedBody(run);
    expect(body).not.toContain("sk-test");
    expect(body).not.toContain("sk-t");
    expect(body).not.toContain("```suggestion");
    expect(body).not.toContain("zzzzzz");
  });

  test("a recovered document that only fits WITH its side documents stays unknown", async () => {
    // The report seat's near-bound document: every field at its character budget.
    const report = {
      schema: "mstar.report/v1",
      headSha: SHA,
      overview: "o".repeat(1_500),
      linkedIssueAc: "a".repeat(3_000),
      verified: "v".repeat(3_000),
      rejected: "r".repeat(3_000),
      planToFix: "p".repeat(6_000),
    };
    const stdout = JSON.stringify({ ...VALID_OUTPUT, summary_md: "s".repeat(910_000) });
    const limit = STEP_RESULT_MAX_BYTES - STEP_RESULT_SAFETY_BYTES;
    const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    // Fixture sensitivity: the document alone passes the EARLY guard, while the
    // ACTUAL execution (same shape `encodeExecution` persists) does not.
    expect(bytesOf({ run: { stdout, exitCode: 0 }, recheck: null, report: null, appliedProvider: null })).toBeLessThan(
      limit,
    );
    expect(
      bytesOf({ run: { stdout, exitCode: 0 }, recheck: null, report, appliedProvider: null }),
    ).toBeGreaterThan(limit);

    const run = await losePaidReply((h) => {
      h.sandbox.prBodyExitCode = 0; // the report seat's context exists, so the report is read
      h.sandbox.reportFileContent = JSON.stringify(report);
      h.sandbox.observations = [exited(0)];
      publishResult(h, stdout);
    });
    const outcome = await reviewAttempt(run.deps, run.ref, run.prepared);
    expect(outcome).toMatchObject({
      kind: "failed",
      failure: { class: "unknown", code: "review.paid.reply_lost" },
    });
    if (!("failure" in outcome)) throw new Error("expected the classified unknown");
    // The FINAL guard names the execution, so the early document guard is not
    // what refused it.
    expect(outcome.failure.message).toMatch(/paid execution is \d+ bytes, above the review step budget/);
    // Nothing was persisted as a successful result.
    expect((await readReviewLaunch(run.db as never, ATTEMPT_ID))?.state).toBe("launched");
  });

  test("an observation that answers after the deadline is unknown, even as a clean exit", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(h, JSON.stringify(VALID_OUTPUT));
    });
    let message = "";
    await withFrozenClock(async (clock) => {
      // 200 ms of budget; the probe's answer itself consumes 400 ms of it.
      run.prepared.runnerDeadlineMs = clock.now + 200;
      run.h.sandbox.onObserve = () => {
        clock.now += 400;
      };
      const outcome = await reviewAttempt(run.deps, run.ref, run.prepared);
      expect(outcome).toMatchObject({
        kind: "failed",
        failure: { class: "unknown", code: "review.paid.reply_lost" },
      });
      if (!("failure" in outcome)) throw new Error("expected the classified unknown");
      message = outcome.failure.message;
    });

    expect(message).toContain("answered after the exec deadline");
    expect(run.h.sandbox.observeCalls).toBe(1);
    // The exit was never interpreted, so the document was not even read.
    expect(resultReads(run.h)).toBe(0);
    expect(paidCalls(run.h)).toBe(1);
    expect((await readReviewLaunch(run.db as never, ATTEMPT_ID))?.state).toBe("launched");
  });

  test("a result read that finishes after the deadline is unknown and never accepted", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(h, JSON.stringify(VALID_OUTPUT));
    });
    let message = "";
    await withFrozenClock(async (clock) => {
      // Admitted with 200 ms left, answered 400 ms later: the drain grace bounds
      // the read, it does not licence accepting the answer.
      run.prepared.runnerDeadlineMs = clock.now + 200;
      run.h.sandbox.onResultRead = () => {
        clock.now += 400;
      };
      const outcome = await reviewAttempt(run.deps, run.ref, run.prepared);
      expect(outcome).toMatchObject({
        kind: "failed",
        failure: { class: "unknown", code: "review.paid.reply_lost" },
      });
      if (!("failure" in outcome)) throw new Error("expected the classified unknown");
      message = outcome.failure.message;
    });

    expect(message).toContain("result read answered after the exec deadline");
    expect(resultReads(run.h)).toBe(1);
    expect(paidCalls(run.h)).toBe(1);
    // The valid document was never parsed or persisted.
    expect((await readReviewLaunch(run.db as never, ATTEMPT_ID))?.state).toBe("launched");
  });

  test("a valid envelope past the step limit is normalized before it leaves the step", async () => {
    const findings: ReviewOutput["findings"] = Array.from({ length: 60 }, (_, index) => ({
      mergeClass: "should-fix",
      file_path: "src/auth.ts",
      line_start: index + 1,
      line_end: index + 1,
      title: `oversized finding ${index}`,
      body: "x".repeat(20_000),
    }));
    const raw = JSON.stringify({ ...VALID_OUTPUT, findings });
    expect(new TextEncoder().encode(raw).byteLength).toBeGreaterThan(STEP_RESULT_MAX_BYTES);

    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(h, raw);
    });
    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({ state: "persisted" });

    const row = await readReviewLaunch(run.db as never, ATTEMPT_ID);
    if (row?.state !== "persisted") throw new Error(`the launch row is ${row?.state}, not persisted`);
    const stdout = row.execution.run.stdout;
    expect(new TextEncoder().encode(stdout).byteLength).toBeLessThan(
      STEP_RESULT_MAX_BYTES - STEP_RESULT_SAFETY_BYTES,
    );
    const parsed = parseReviewOutput(stdout);
    if (!parsed.ok) throw new Error(`the recovered envelope lost its schema: ${parsed.error}`);
    expect(parsed.output.findings).toHaveLength(FINDINGS_MAX);
    expect(parsed.output.findings.every((finding) => finding.body.length <= FINDING_BODY_MAX)).toBe(true);
  });
});

/** One probe's durable event, shaped as the observer records it. */
function probeEvent(state: string, exitCode: number | null, tail: string | null = null): AttemptEventInput[] {
  return [
    {
      source: "sandbox",
      event: "sandbox_process_observed",
      attempt_id: ATTEMPT_ID,
      workflow_instance: ATTEMPT_ID,
      data: { state, pid: 4_242, exit_code: exitCode, stdout_tail: tail, stderr_tail: tail },
    },
  ];
}

describe("recovery never leaks the launch nonce", () => {
  test("the nonce is absent from every persisted event and from the durable launch", async () => {
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [RUNNING, exited(0)];
      publishResult(h, JSON.stringify(VALID_OUTPUT));
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({ state: "persisted" });
    const nonce = run.h.sandbox.launchNonce;
    expect(nonce).toBeDefined();
    expect(nonce).not.toBe("");

    // Every event the recovered attempt persisted, not just the probe rows.
    for (const batch of drainSandboxDiagnostics(ATTEMPT_ID)) {
      await appendAttemptEvents(run.db as never, batch);
    }
    const events = await readAttemptEvents(run.db as never, ATTEMPT_ID);
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain(nonce);
    // The result read is still recorded — with its fixed placeholder.
    expect(JSON.stringify(events)).toContain("<launch-nonce>");

    // The durable launch result carries teardown facts only, never the nonce.
    const row = await readReviewLaunch(run.db as never, ATTEMPT_ID);
    expect(JSON.stringify(row)).not.toContain(nonce);
    if (row?.state !== "persisted") throw new Error(`the launch row is ${row?.state}, not persisted`);
    expect(row.execution.observation).toMatchObject({ state: "exited", exitCode: 0, complete: true });
    expect(row.execution.observation).not.toHaveProperty("launchNonce");
  });
});

describe("a recovered result is scrubbed before its clamp", () => {
  test("a base64 credential straddling the body boundary leaves no prefix behind", async () => {
    // `sk-test` is the harness runner key, so its base64 form is one of the
    // retained-document transform's encoded targets. The value starts just
    // before the 2,000-character body clamp and continues past it.
    const encoded = Buffer.from("sk-test", "utf8").toString("base64");
    const body = `${"x".repeat(FINDING_BODY_MAX - 5)}${encoded}${"y".repeat(400)}`;
    const findings: ReviewOutput["findings"] = [
      { mergeClass: "should-fix", file_path: "src/auth.ts", title: "encoded credential", body },
    ];
    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(h, JSON.stringify({ ...VALID_OUTPUT, findings }));
    });

    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({ state: "persisted" });
    const published = await publishedBody(run);
    const row = await readReviewLaunch(run.db as never, ATTEMPT_ID);
    if (row?.state !== "persisted") throw new Error(`the launch row is ${row?.state}, not persisted`);
    for (const text of [row.execution.run.stdout, published]) {
      // The whole encoded form is gone, and no prefix of it survived the cut.
      expect(text).not.toContain(encoded);
      expect(text).not.toContain(encoded.slice(0, 6));
      expect(text).not.toContain("c2st");
    }
  });
});

describe("the diagnostic handoff keeps the terminal observation", () => {
  test("sustained running probes are cut before the exit that explains the attempt", () => {
    // Each probe carries two 4 KiB tails: 70 of them exceed the 256 KiB cap.
    const tail = "t".repeat(4 * 1024);
    const batches = [
      ...Array.from({ length: 70 }, () => probeEvent("running", null, tail)),
      probeEvent("exited", 0, tail),
      [
        {
          source: "sandbox",
          event: "sandbox_command_finished",
          attempt_id: ATTEMPT_ID,
          workflow_instance: ATTEMPT_ID,
          data: {
            method: "run_marked",
            command: processResultReadDiagnosticCommand(ATTEMPT_ID),
            result: "ran",
            exit_code: 0,
          },
        },
      ] as AttemptEventInput[],
    ];
    const bounded = boundPhaseStepResult(
      batches,
      (diagnostics) => ({ status: "ok" as const, outcome: { kind: "ok" }, diagnostics, recorded: null }),
      { status: "ok" as const, outcome: { kind: "ok" }, diagnostics: null, recorded: null },
    );

    expect(bounded.fallback).toBe(false);
    const kept = bounded.handoff.diagnostics.flat();
    const states = kept.filter((event) => event.event === "sandbox_process_observed").map((event) => event.data!.state);
    // The terminal observation and the result-read evidence survive the cut.
    expect(states).toContain("exited");
    expect(kept.some((event) => event.event === "sandbox_command_finished")).toBe(true);
    // Only interchangeable running probes were given up, oldest first, and the
    // cut is stated with real counts.
    expect(bounded.handoff.dropped_batches).toBeGreaterThan(0);
    expect(bounded.handoff.dropped_events).toBe(bounded.handoff.dropped_batches);
    expect(bounded.handoff.dropped_bytes).toBeGreaterThan(0);
    expect(new TextEncoder().encode(JSON.stringify(kept)).byteLength).toBeLessThanOrEqual(256 * 1024);
    // Causal order of what remains is unchanged: the exit is still the last probe.
    expect(states.at(-1)).toBe("exited");
  });

  test("nothing protected is dropped when the cap is exceeded by running probes alone", () => {
    const tail = "t".repeat(8 * 1024);
    const batches = [
      ...Array.from({ length: 60 }, () => probeEvent("running", null, tail)),
      probeEvent("exited", 1, tail),
      probeEvent("lost", null),
    ];
    const bounded = boundPhaseStepResult(
      batches,
      (diagnostics) => ({ status: "ok" as const, outcome: { kind: "ok" }, diagnostics, recorded: null }),
      { status: "ok" as const, outcome: { kind: "ok" }, diagnostics: null, recorded: null },
    );

    const states = bounded.handoff.diagnostics
      .flat()
      .filter((event) => event.event === "sandbox_process_observed")
      .map((event) => event.data!.state);
    // The cut takes interchangeable running probes; the terminal evidence that
    // explains the settled attempt stays, in causal order.
    expect(states.slice(-2)).toEqual(["exited", "lost"]);
    expect(states.slice(0, -2).every((state) => state === "running")).toBe(true);
    expect(bounded.handoff.dropped_batches).toBe(batches.length - bounded.handoff.diagnostics.length);
    expect(bounded.handoff.dropped_batches).toBeGreaterThan(0);
  });

  test("ordinary diagnostics are cut, oldest first, before the terminal evidence", () => {
    // Mixed batches: interchangeable running probes, ordinary output, then the
    // two facts that explain the attempt: the terminal observation and the
    // nonce-bound result read.
    const tail = "o".repeat(8 * 1024);
    const ordinary = (index: number): AttemptEventInput[] => [
      {
        source: "sandbox",
        event: "sandbox_output",
        attempt_id: ATTEMPT_ID,
        workflow_instance: ATTEMPT_ID,
        content: tail,
        data: { stream: "stdout", bytes_total: tail.length, bytes_kept: tail.length, truncated: false, index },
      },
    ];
    const batches = [
      ...Array.from({ length: 40 }, (_, index) => ordinary(index)),
      ...Array.from({ length: 40 }, () => probeEvent("running", null, tail)),
      probeEvent("exited", 0, tail),
      [
        {
          source: "sandbox",
          event: "sandbox_command_finished",
          attempt_id: ATTEMPT_ID,
          workflow_instance: ATTEMPT_ID,
          data: {
            method: "run_marked",
            command: processResultReadDiagnosticCommand(ATTEMPT_ID),
            result: "ran",
            exit_code: 0,
          },
        },
      ] as AttemptEventInput[],
    ];
    const bounded = boundPhaseStepResult(
      batches,
      (diagnostics) => ({ status: "ok" as const, outcome: { kind: "ok" }, diagnostics, recorded: null }),
      { status: "ok" as const, outcome: { kind: "ok" }, diagnostics: null, recorded: null },
    );

    expect(bounded.fallback).toBe(false);
    const kept = bounded.handoff.diagnostics.flat();
    // Every running probe went first; the terminal observation and the result
    // read are retained.
    expect(kept.filter((event) => event.event === "sandbox_process_observed").map((event) => event.data!.state)).toEqual([
      "exited",
    ]);
    expect(kept.some((event) => event.event === "sandbox_command_finished")).toBe(true);
    // Ordinary diagnostics were cut from the OLDEST end: the survivors are one
    // contiguous newest run of indices, and the cut is stated.
    const keptOrdinary = kept
      .filter((event) => event.event === "sandbox_output")
      .map((event) => Number(event.data!.index));
    expect(keptOrdinary.length).toBeLessThan(40);
    expect(keptOrdinary).toEqual(
      Array.from({ length: keptOrdinary.length }, (_, offset) => 40 - keptOrdinary.length + offset),
    );
    expect(bounded.handoff.dropped_batches).toBe(batches.length - bounded.handoff.diagnostics.length);
    expect(bounded.handoff.dropped_batches).toBeGreaterThan(0);
    // Causal order is unchanged: the terminal evidence stays last.
    expect(kept.at(-1)?.event).toBe("sandbox_command_finished");
    expect(kept.at(-2)?.event).toBe("sandbox_process_observed");
  });

  test("terminal evidence goes to the out-of-band fallback when the step result cannot fit", () => {
    // A terminal observation alone can exceed the aggregate cap; the handoff
    // must not silently drop it — it returns the existing bounded fallback and
    // hands every batch to the best-effort out-of-band write instead.
    const terminal = probeEvent("exited", 0, "z".repeat(300 * 1024));
    const bounded = boundPhaseStepResult(
      [terminal],
      (diagnostics) => ({ status: "ok" as const, outcome: { kind: "ok" }, diagnostics, recorded: null }),
      { status: "ok" as const, outcome: { kind: "ok" }, diagnostics: null, recorded: null },
    );

    expect(bounded.fallback).toBe(true);
    expect(bounded.outOfBand).toEqual([terminal]);
    expect(bounded.handoff.diagnostics).toEqual([]);
    expect(bounded.handoff.dropped_batches).toBe(1);
  });
});
