import { describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

import { createConsumerHarness, makePayload, type ConsumerHarness } from "../helpers/consumer-harness";
import { registerGitOpsCommands, RUNNER_CMDS, SHA, VALID_OUTPUT } from "../helpers/consumer-fixtures";
import { inlineWorkflowStep } from "../helpers/workflow-route";
import { makeAttemptRef, makeWorkflowDeps } from "../helpers/workflow-attempt";
import type { TestD1 } from "../store/helpers";
import type { SandboxObservation, ReviewSandbox } from "../../src/pipeline/sandbox";
import type { AttemptRef, PreparedAttempt, ProcessDeps } from "../../src/pipeline/review-attempt-execution";
import type { ReviewOutput } from "../../src/review/schema";
import { FINDINGS_MAX, FINDING_BODY_MAX, parseReviewOutput } from "../../src/review/schema";

// Dynamic on purpose: the workerd shim must be registered before the workflow
// and pipeline graphs are evaluated.
const { runReviewAttemptWorkflow } = await import("../../src/workflow/review");
const { cleanupAttempt } = await import("../../src/pipeline/review-attempt-execution");
const { priorAttemptStopEvidence } = await import("../../src/pipeline/consumer");
const { acquireInflight } = await import("../../src/store/inflight-store");
const { attemptSandboxId, claimReviewAttempt, readReviewLaunch } = await import("../../src/pipeline/review-attempt");
const { prepareAttempt, reviewAttempt } = await import("../../src/pipeline/review-attempt-execution");
const { processResultReadCommand } = await import("../../src/pipeline/gitops");

const ATTEMPT_ID = "attempt-reply-lost-0001";

function inflightRows(db: TestD1): string[] {
  const rows = db.raw.prepare("SELECT attempt_id FROM review_inflight").all() as Array<{ attempt_id: string }>;
  return rows.map((row) => row.attempt_id);
}

function failureRows(db: TestD1): unknown[] {
  return db.raw.prepare("SELECT id FROM review_failures").all() as unknown[];
}

describe("a lost paid reply stops the container before releasing the guard", () => {
  test("the workflow's cleanup destroys the child, frees the slot and admits a successor", async () => {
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

    expect(await cleanupAttempt(deps, ref, { headSha: SHA })).toEqual({ retention: "unknown" });
    expect(h.sandbox.destroyCalls).toBe(0);
    // The veto leaves the admission row exactly where it was.
    expect(inflightRows(db)).toEqual([ATTEMPT_ID]);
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
});

/**
 * The evidence-read command is pure, so it is built ONCE here: the fake answers
 * exactly the command the recovery issues, and a builder change fails the cases
 * instead of silently answering a different read.
 */
const RESULT_READ = processResultReadCommand(ATTEMPT_ID);
/** Cloudflare Workflows' non-stream step-return ceiling. */
const STEP_LIMIT_BYTES = 1024 * 1024;

type RecoveryHarness = {
  h: ConsumerHarness;
  deps: ProcessDeps;
  db: TestD1;
  ref: AttemptRef;
  prepared: PreparedAttempt;
};

function exited(exitCode: number, overrides: Partial<SandboxObservation> = {}): SandboxObservation {
  return {
    state: "exited",
    pid: 4_242,
    bootId: "boot-0001",
    startedAt: 1_767_000_000_000,
    exitCode,
    stdoutTail: null,
    stderrTail: null,
    complete: true,
    ...overrides,
  };
}

const RUNNING: SandboxObservation = {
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
  h.sandbox.extra.set(RESULT_READ, () => ({ stdout: `${document}\n${flag}`, stderr: "", exitCode: 0 }));
}

function resultReads(h: ConsumerHarness): number {
  return h.sandbox.calls.filter((call) => call.cmd === RESULT_READ).length;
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
    expect(new TextEncoder().encode(raw).byteLength).toBeGreaterThan(STEP_LIMIT_BYTES);

    const run = await losePaidReply((h) => {
      h.sandbox.observations = [exited(0)];
      publishResult(h, raw);
    });
    expect(await reviewAttempt(run.deps, run.ref, run.prepared)).toMatchObject({ state: "persisted" });

    const row = await readReviewLaunch(run.db as never, ATTEMPT_ID);
    if (row?.state !== "persisted") throw new Error(`the launch row is ${row?.state}, not persisted`);
    const stdout = row.execution.run.stdout;
    expect(new TextEncoder().encode(stdout).byteLength).toBeLessThan(STEP_LIMIT_BYTES);
    const parsed = parseReviewOutput(stdout);
    if (!parsed.ok) throw new Error(`the recovered envelope lost its schema: ${parsed.error}`);
    expect(parsed.output.findings).toHaveLength(FINDINGS_MAX);
    expect(parsed.output.findings.every((finding) => finding.body.length <= FINDING_BODY_MAX)).toBe(true);
  });
});
