import { describe, expect, test } from "bun:test";
import type { WorkflowStep } from "cloudflare:workers";

import "../helpers/cloudflare-workers-mock";

import { createConsumerHarness, makePayload } from "../helpers/consumer-harness";
import { registerGitOpsCommands, SHA, VALID_OUTPUT } from "../helpers/consumer-fixtures";
import type { TestD1 } from "../store/helpers";
import { makeAttemptRef, makeWorkflowDeps } from "../helpers/workflow-attempt";

// Dynamic on purpose: the workerd shim must be registered before the workflow
// module (and its pipeline graph) is evaluated.
const { runReviewAttemptWorkflow } = await import("../../src/workflow/review");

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
});
