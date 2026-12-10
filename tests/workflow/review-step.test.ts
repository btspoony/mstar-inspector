import { describe, expect, test } from "bun:test";
import type { WorkflowStep } from "cloudflare:workers";

import "../helpers/cloudflare-workers-mock";

import { createConsumerHarness, makePayload } from "../helpers/consumer-harness";
import { registerGitOpsCommands, SHA, VALID_OUTPUT } from "../helpers/consumer-fixtures";
import { attemptPostRunnerReserveMs, runnerTimeoutMs } from "../../src/review-budget";
import type { TestD1 } from "../store/helpers";
import { makeAttemptRef, makeWorkflowDeps } from "../helpers/workflow-attempt";

// Dynamic on purpose: the workerd shim must be registered before the workflow
// module (and its pipeline graph) is evaluated.
const { runReviewAttemptWorkflow } = await import("../../src/workflow/review");
const { settlementFenceOf } = await import("../../src/pipeline/review-attempt-execution");
const { sealGateSecrets } = await import("../../src/pipeline/review-attempt");

const ATTEMPT_ID = "attempt-step-proxy-0001";

type StepCall = { name: string; config: unknown };

/**
 * `step.do` exactly as the platform hands it over: a callable RPC proxy whose
 * `apply` runs the callback and whose every other property — `bind` included —
 * is the platform's own TypeError. A wrapper that reads `bind` fails on the
 * first step, which is the reported staging shape (I-000914).
 */
function rpcStepDouble(calls: StepCall[], platformFailure?: Error): WorkflowStep {
  const target = function stepDo(): void {};
  const doProxy = new Proxy(target, {
    get(_target, property) {
      if (property === "apply") return Reflect.get(_target, property);
      throw new TypeError(`The RPC receiver does not implement the method "${String(property)}"`);
    },
    apply(_target, _thisArg, args) {
      if (platformFailure !== undefined) return Promise.reject(platformFailure);
      const [name, configOrCallback, maybeCallback] = args as [string, unknown, unknown?];
      const callback = typeof configOrCallback === "function" ? configOrCallback : maybeCallback;
      if (typeof callback !== "function") throw new Error(`step "${name}" received no callback`);
      calls.push({ name, config: typeof configOrCallback === "function" ? undefined : configOrCallback });
      return (callback as (ctx: unknown) => Promise<unknown>)({
        step: { name, count: 1 },
        attempt: 1,
        config: {},
      });
    },
  });
  return { do: doProxy } as unknown as WorkflowStep;
}

/** The platform rejects the step AFTER its callback returned its result. */
function rejectAfterCallback(calls: StepCall[], rejectWith: Error, rejectStep: string): WorkflowStep {
  const inner = rpcStepDouble(calls);
  const call = inner.do as unknown as (
    name: string,
    configOrCallback: unknown,
    maybeCallback?: unknown,
  ) => Promise<unknown>;
  return {
    do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
      const result = await call(name, configOrCallback, maybeCallback);
      if (name === rejectStep) throw rejectWith;
      return result;
    },
  } as unknown as WorkflowStep;
}

/** The wrapper's own diagnostic facts, in write order. */
function stepTrace(db: TestD1): Array<{ event: string; step: string }> {
  const rows = db.raw
    .prepare("SELECT event, data_json FROM review_attempt_events WHERE attempt_id = ? ORDER BY ts_ms, id")
    .all(ATTEMPT_ID) as Array<{ event: string; data_json: string }>;
  return rows
    .filter((row) => row.event.startsWith("workflow_step_"))
    .map((row) => ({ event: row.event, step: String((JSON.parse(row.data_json) as { step: unknown }).step) }));
}

describe("tracedStep calls the step.do RPC proxy without binding it", () => {
  test("every phase runs through the proxy, with its original config, and its events land", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const calls: StepCall[] = [];

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), rpcStepDouble(calls), async () => {});
    await Promise.allSettled(pending);

    const phases = calls.map((call) => call.name).filter((name) => name !== "attempt-log");
    expect(phases).toEqual(["prepare", "review", "collect", "publish", "cleanup"]);
    // The wrapper changes neither the config nor the call shape: two-argument
    // calls stay two-argument, and the retry/timeout object passes through.
    expect(calls.find((call) => call.name === "prepare")?.config).toBeUndefined();
    expect(calls.find((call) => call.name === "collect")?.config).toBeUndefined();
    expect(calls.find((call) => call.name === "review")?.config).toEqual({
      retries: { limit: 0, delay: 0 },
      timeout: expect.any(Number),
    });
    expect(calls.find((call) => call.name === "cleanup")?.config).toEqual({
      retries: { limit: 0, delay: 0 },
      timeout: "5 minutes",
    });
    // One started/completed pair per phase: the wrapper's own facts still land.
    expect(stepTrace(db)).toEqual([
      { event: "workflow_step_started", step: "prepare" },
      { event: "workflow_step_completed", step: "prepare" },
      { event: "workflow_step_started", step: "review" },
      { event: "workflow_step_completed", step: "review" },
      { event: "workflow_step_started", step: "collect" },
      { event: "workflow_step_completed", step: "collect" },
      { event: "workflow_step_started", step: "publish" },
      { event: "workflow_step_completed", step: "publish" },
      { event: "workflow_step_started", step: "cleanup" },
      { event: "workflow_step_completed", step: "cleanup" },
    ]);
  });

  test("a step that fails before its callback reports the platform fault, never a bind TypeError", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const platformFailure = new Error("the workflow step timed out before its callback ran");
    // The proxy itself is intact; the step REJECTS the way the platform does.
    const failing = rpcStepDouble([], platformFailure);
    const payload = makePayload();

    await expect(
      runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), failing, async () => {}),
    ).rejects.toThrow("the workflow step timed out before its callback ran");
    await Promise.allSettled(pending);

    const prepare = stepTrace(db).filter((row) => row.step === "prepare");
    // The callback never ran, so only the platform fault is recorded — and it
    // names the platform's error, never a bind TypeError.
    expect(prepare).toEqual([{ event: "workflow_step_failed", step: "prepare" }]);
  });

  test("the review step's timeout covers the full post-runner reserve", async () => {
    const h = createConsumerHarness();
    const { deps } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    deps.background = { waitUntil: () => {} };
    const calls: StepCall[] = [];

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), rpcStepDouble(calls), async () => {});

    const review = calls.find((call) => call.name === "review")?.config as { timeout: number };
    // The runner's own ceiling plus the COMPLETE post-runner reserve (reads,
    // inline resolution, Check hook, guard slack and Check terminalize) — the
    // 90 s read window alone is not the reserve.
    const fullBudget = runnerTimeoutMs("default") + attemptPostRunnerReserveMs(null);
    expect(review.timeout).toBeGreaterThanOrEqual(fullBudget - 5_000);
    expect(review.timeout).toBeLessThanOrEqual(fullBudget);
  });

  test("a platform failure AFTER the review callback returned leaves a durable boundary diagnostic", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const calls: StepCall[] = [];
    const platformError = Object.assign(new Error("Attempt failed due to internal workflows error"), {
      name: "WorkflowInternalError",
    });

    // The callback completes and persists, then the platform rejects the step.
    await runReviewAttemptWorkflow(
      deps,
      makeAttemptRef(payload, ATTEMPT_ID),
      rejectAfterCallback(calls, platformError, "review"),
      async () => {},
    );
    await Promise.allSettled(pending);

    const rows = db.raw
      .prepare("SELECT event, data_json FROM review_attempt_events WHERE attempt_id = ? ORDER BY ts_ms, id")
      .all(ATTEMPT_ID) as Array<{ event: string; data_json: string }>;
    const checkpoint = rows.find((row) => row.event === "workflow_pre_return_checkpoint");
    expect(checkpoint).toBeDefined();
    expect(JSON.parse(checkpoint!.data_json)).toMatchObject({
      step: "review",
      step_attempt: 1,
      last_operation: "review.persisted",
      persisted: "persisted",
    });

    const boundary = rows.find((row) => row.event === "workflow_platform_boundary_failed");
    expect(boundary).toBeDefined();
    expect(JSON.parse(boundary!.data_json)).toMatchObject({
      step: "review",
      step_attempt: 1,
      last_operation: "review.persisted",
      persisted: "persisted",
      checkpoint: "recorded",
      platform_error_class: "WorkflowInternalError",
    });
    // The platform message is deliberately not persisted: fixed facts only.
    expect(JSON.parse(boundary!.data_json)).not.toHaveProperty("platform_error");
  });

  test("a synthetic opaque credential never reaches the boundary row or the gap log", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const calls: StepCall[] = [];
    const opaque = "opaque-cred-A7f3Q9z2";
    const platformError = Object.assign(new Error(`Attempt failed: ${opaque}`), {
      name: `WorkflowInternalError ${opaque}`,
    });
    const inner = rejectAfterCallback(calls, platformError, "review");
    const call = inner.do as unknown as (name: string, configOrCallback: unknown, maybeCallback?: unknown) => Promise<unknown>;
    // The paid session seals the set on its own launch row before the platform
    // rejects the completed step.
    const step = {
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        const result = await call(name, configOrCallback, maybeCallback);
        if (name === "prepare") {
          const envelope = await sealGateSecrets(deps.env.DASHBOARD_ENCRYPTION_KEY, ATTEMPT_ID, [opaque]);
          db.raw.prepare("UPDATE review_launches SET gate_secrets_enc = ? WHERE attempt_id = ?").run(envelope, ATTEMPT_ID);
        }
        return result;
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), step, async () => {});
    await Promise.allSettled(pending);

    const rows = db.raw
      .prepare("SELECT data_json FROM review_attempt_events WHERE attempt_id = ?")
      .all(ATTEMPT_ID) as Array<{ data_json: string }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.data_json).not.toContain(opaque);
    for (const line of h.logLines) {
      expect(JSON.stringify(line.fields ?? {})).not.toContain(opaque);
      expect(String(line.msg ?? "")).not.toContain(opaque);
    }
    // Only a bare class name is ever persisted: the free-text platform class
    // collapses to the fixed `other`, so no nested text can ride along.
    const boundary = rows.find((row) => (JSON.parse(row.data_json) as { platform_error_class?: string }).platform_error_class !== undefined);
    expect(JSON.parse(boundary!.data_json).platform_error_class).toBe("other");
  });

  test("a platform failure BEFORE the callback writes no raw text while the seal is unread", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    const opaque = "opaque-precallback-B4x9Q1";
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const platformError = Object.assign(new Error(`the step timed out ${opaque}`), {
      name: `WorkflowInternalError ${opaque}`,
    });
    const failing = rpcStepDouble([], platformError);

    await expect(
      runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), failing, async () => {}),
    ).rejects.toThrow();
    await Promise.allSettled(pending);

    const rows = db.raw
      .prepare("SELECT data_json FROM review_attempt_events WHERE attempt_id = ?")
      .all(ATTEMPT_ID) as Array<{ data_json: string }>;
    for (const row of rows) expect(row.data_json).not.toContain(opaque);
    for (const line of h.logLines) {
      expect(JSON.stringify(line.fields ?? {})).not.toContain(opaque);
      expect(String(line.msg ?? "")).not.toContain(opaque);
    }
    const failed = rows.find(
      (row) => (JSON.parse(row.data_json) as { step?: string }).step === "prepare" && row.data_json.includes("withheld"),
    );
    expect(failed).toBeDefined();
  });

  test("a settlement fence names only a selector that reaches the launch state", () => {
    // The selectors: incomplete-settlement takes absent/failed/persisted;
    // lost-reply-sweep takes launched-without-result. Everything else has no
    // automatic owner and must say so.
    expect(settlementFenceOf({ state: "persisted", claimedAtMs: 1, launchedAtMs: 2, persistedAtMs: 3, execution: { run: { stdout: "", stderr: "", exitCode: 0 }, recheck: null, report: null, appliedProvider: null }, checkOwedMs: null })).toMatchObject({
      launch: "persisted",
      owner: "incomplete-settlement",
      persistedAtMs: 3,
    });
    // A handoff that never got a launch row IS selected by the incomplete lane —
    // cleanup turns it into an abandoned row, which no automatic lane selects.
    expect(settlementFenceOf(null)).toEqual({
      launch: "absent",
      owner: "incomplete-settlement",
      code: null,
      persistedAtMs: null,
    });
    expect(settlementFenceOf({ state: "abandoned", claimedAtMs: 1, abandonedAtMs: 2, checkOwedMs: null })).toEqual({
      launch: "abandoned",
      owner: "operator",
      code: "review.container.lost_before_paid",
      persistedAtMs: null,
    });
    expect(settlementFenceOf({ state: "failed", claimedAtMs: 1, launchedAtMs: 2, failedAtMs: 3, checkOwedMs: null })).toMatchObject({
      launch: "unpayable",
      owner: "incomplete-settlement",
      code: "review.container.lost_after_claim",
    });
    expect(settlementFenceOf({ state: "launched", claimedAtMs: 1, launchedAtMs: 2, checkOwedMs: null })).toMatchObject({
      launch: "unpayable",
      owner: "lost-reply-sweep",
      code: "review.paid.reply_lost",
    });
    // A provisioned/pre-payment launch and a row this build cannot decode.
    expect(settlementFenceOf({ state: "provisioned", claimedAtMs: 1, checkOwedMs: null })).toMatchObject({
      launch: "payable",
      owner: "operator",
    });
    expect(settlementFenceOf({ state: "unknown", claimedAtMs: 1 })).toMatchObject({
      launch: "unreadable",
      owner: "operator",
    });
    expect(settlementFenceOf("unreadable")).toMatchObject({ launch: "unreadable", owner: "operator" });
  });

  test("a refused boundary diagnostic escalates as a high-severity gap with the same IDs", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const platformError = Object.assign(new Error("Attempt failed due to internal workflows error"), {
      name: "WorkflowInternalError",
    });
    // Only the boundary event's write is refused; every other statement lands.
    const failingDb = {
      prepare: (query: string) => {
        const statement = deps.env.DB.prepare(query);
        return {
          bind: (...args: unknown[]) => {
            if (args.includes("workflow_platform_boundary_failed")) throw new Error("D1 unavailable");
            return statement.bind(...(args as [never]));
          },
        };
      },
      batch: (statements: unknown[]) => deps.env.DB.batch(statements as never),
    };
    const errors: Array<{ attempt_id?: string; error_cause?: string }> = [];
    const gapDeps: typeof deps = {
      ...deps,
      env: { ...deps.env, DB: failingDb as never },
      log: { ...deps.log, error: (fields) => errors.push(fields) },
    };

    await runReviewAttemptWorkflow(
      gapDeps,
      makeAttemptRef(payload, ATTEMPT_ID),
      rejectAfterCallback([], platformError, "review"),
      async () => {},
    );
    await Promise.allSettled(pending);

    const gap = errors.find((fields) => fields.error_cause?.includes("workflow_diagnostic_gap"));
    expect(gap).toBeDefined();
    expect(gap!.attempt_id).toBe(ATTEMPT_ID);
    expect(gap!.error_cause).toContain("platform_error_class=WorkflowInternalError");
    expect(gap!.error_cause).toContain("last_operation=review.persisted");
    const boundary = db.raw
      .prepare("SELECT 1 AS present FROM review_attempt_events WHERE attempt_id = ? AND event = 'workflow_platform_boundary_failed'")
      .get(ATTEMPT_ID);
    expect(boundary).toBeNull();
  });
});

describe("the adoption input's effective bound is a workspace choice", () => {
  test("an oversized input refuses the prepare ONCE: no review step, no paid command, one classified fact", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    // The workspace's own choice, below the platform ceiling, proves the bound
    // is resolved from the workspace AT PREPARE TIME rather than hard-coded.
    db.raw.prepare("UPDATE workspaces SET adoption_input_max_bytes = 1 WHERE id = 'default'").run();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const calls: StepCall[] = [];

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), rpcStepDouble(calls), async () => {});
    await Promise.allSettled(pending);

    const names = calls.map((call) => call.name).filter((name) => name !== "attempt-log");
    expect(names.filter((name) => name === "prepare")).toHaveLength(1);
    expect(names).not.toContain("review");
    expect(names).not.toContain("collect");
    expect(names).not.toContain("publish");
    // No paid work: the runner's marked command was never issued.
    expect(h.sandbox.markedCalls).toHaveLength(0);

    const failures = db.raw.prepare("SELECT error_code FROM review_failures").all() as Array<{ error_code: string }>;
    expect(failures).toEqual([{ error_code: "review.input.oversized" }]);

    const classified = db.raw
      .prepare(
        "SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'workflow_review_classified'",
      )
      .all(ATTEMPT_ID) as Array<{ data_json: string }>;
    expect(classified).toHaveLength(1);
    const data = JSON.parse(classified[0]!.data_json) as Record<string, unknown>;
    expect(data.class).toBe("adoption_input_overflow");
    expect(data.max_bytes).toBe(1);
    expect(Number.isInteger(data.required_bytes)).toBe(true);
    expect(data.required_bytes as number).toBeGreaterThan(1);
    expect(Array.isArray(data.overflow_sections)).toBe(true);
    expect(data.overflow_sections as string[]).toContain("diffText");
    // Names and counts only: every string is a short name, never input content.
    for (const value of Object.values(data)) {
      if (typeof value === "string") expect(value.length).toBeLessThan(64);
    }
  });
});
