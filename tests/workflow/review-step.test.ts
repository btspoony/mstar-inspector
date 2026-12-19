import { describe, expect, test } from "bun:test";
import type { WorkflowStep } from "cloudflare:workers";

import "../helpers/cloudflare-workers-mock";

import { createConsumerHarness, failureRows, makePayload, type ConsumerHarness } from "../helpers/consumer-harness";
import { deleteStoredInput } from "../helpers/review-input-bucket";
import { withFrozenClock } from "../helpers/clock";
import { readWorkflowInput } from "../../src/store/review-input-store";
import {
  createSeededTestD1,
  oversizedDiffReadStdout,
  registerGitOpsCommands,
  seedOpenTarget,
  seedPriorPublication,
  SHA,
  TEST_APP_ID,
  TEST_OWNER,
  TEST_PR_NUMBER,
  TEST_REPO,
  VALID_OUTPUT,
} from "../helpers/consumer-fixtures";
import { attemptPostRunnerReserveMs, runnerTimeoutMs } from "../../src/review-budget";
import type { TestD1 } from "../store/helpers";
import { makeAttemptRef, makeWorkflowDeps } from "../helpers/workflow-attempt";
import { claimAttempt } from "../../src/store/review-checks";
import { RUNNER_PATH } from "../../src/pipeline/gitops";
import { FAILURE_SUMMARIES } from "../../src/contracts/failure-codes";
import { IDEM_SUPERSEDED } from "../../src/contracts/idem";
import {
  readInputAdmission,
  readInputRefusal,
  rebindInputAdmission,
} from "../../src/store/review-route-store";
import { acquireInflight } from "../../src/store/inflight-store";
import { chargeUsage } from "../../src/store/usage-store";
import { inlineWorkflowStep } from "../helpers/workflow-route";
import {
  deliveryKeyOf,
  inputRefusalStatement,
  reserveAttemptHandoff,
} from "../../src/store/review-route-store";
import {
  readAttemptEvents,
  readDeliveryEvents,
  requiredClassifiedEventStatement,
} from "../../src/store/attempt-log-store";
import { ATTEMPT_MAX_EVENTS } from "../../src/contracts/log-event";
import {
  MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH,
  MAX_CUSTOM_PROVIDER_COUNT,
  MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH,
  assertCustomProviderModelIds,
  isValidCustomProviderBaseUrl,
} from "../../src/dashboard/app-config-store";
import { MAX_CUSTOM_PROVIDER_MODEL_IDS } from "../../src/contracts/provider-models";
import {
  STEP_RESULT_MAX_BYTES,
  RUNNER_DOCUMENT_MAX_BYTES,
  WORKFLOW_INPUT_MAX_BYTES,
  documentFitsTransport,
} from "../../src/review-budget";

// Dynamic on purpose: the workerd shim must be registered before the workflow
// module (and its pipeline graph) is evaluated.
const { runReviewAttemptWorkflow } = await import("../../src/workflow/review");
const {
  settlementFenceOf,
  settleAttemptFailureResult,
  measureProviderConfig,
  configBindingState,
  resolveUnchargedDecision,
  phaseFailureRecord,
  failureCodeOf,
} = await import("../../src/pipeline/review-attempt-execution");
const { ConfigDecisionMovedError } = await import("../../src/pipeline/review-attempt");
const { sealGateSecrets } = await import("../../src/pipeline/review-attempt");
const { settlePreemptedAttempt } = await import("../../src/pipeline/preempted-settlement");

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
  return {
    do: doProxy,
    waitForEvent: async () => ({
      type: "runner-settled",
      payload: { outcome: "settled", source: "sandbox" },
    }),
  } as unknown as WorkflowStep;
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
    waitForEvent: async () => ({
      type: "runner-settled",
      payload: { outcome: "settled", source: "sandbox" },
    }),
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
    expect(phases).toEqual([
      "prepare",
      "launch-runner",
      "settle-runner",
      "generation-fence",
      "collect",
      "publish",
      "cleanup",
    ]);
    // The wrapper changes neither the config nor the call shape: two-argument
    // calls stay two-argument, and the retry/timeout object passes through.
    expect(calls.find((call) => call.name === "prepare")?.config).toBeUndefined();
    expect(calls.find((call) => call.name === "collect")?.config).toBeUndefined();
    expect(calls.find((call) => call.name === "launch-runner")?.config).toEqual({
      retries: { limit: 0, delay: 0 },
      timeout: expect.any(Number),
    });
    expect(calls.find((call) => call.name === "settle-runner")?.config).toEqual({
      retries: { limit: 0, delay: 0 },
      timeout: expect.any(Number),
    });
    expect(calls.find((call) => call.name === "generation-fence")?.config).toEqual({
      retries: { limit: 2, delay: 1 },
      timeout: "1 minute",
    });
    expect(calls.find((call) => call.name === "cleanup")?.config).toEqual({
      retries: { limit: 0, delay: 0 },
      timeout: "5 minutes",
    });
    // One started/completed pair per phase, including the event wait.
    expect(stepTrace(db)).toEqual([
      { event: "workflow_step_started", step: "prepare" },
      { event: "workflow_step_completed", step: "prepare" },
      { event: "workflow_step_started", step: "launch-runner" },
      { event: "workflow_step_completed", step: "launch-runner" },
      { event: "workflow_step_started", step: "wait-runner" },
      { event: "workflow_step_completed", step: "wait-runner" },
      { event: "workflow_step_started", step: "settle-runner" },
      { event: "workflow_step_completed", step: "settle-runner" },
      { event: "workflow_step_started", step: "generation-fence" },
      { event: "workflow_step_completed", step: "generation-fence" },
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

    const review = calls.find((call) => call.name === "settle-runner")?.config as { timeout: number };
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
      rejectAfterCallback(calls, platformError, "settle-runner"),
      async () => {},
    );
    await Promise.allSettled(pending);

    const rows = db.raw
      .prepare("SELECT event, data_json FROM review_attempt_events WHERE attempt_id = ? ORDER BY ts_ms, id")
      .all(ATTEMPT_ID) as Array<{ event: string; data_json: string }>;
    const checkpoint = rows
      .filter((row) => row.event === "workflow_pre_return_checkpoint")
      .find((row) => {
        const data: unknown = JSON.parse(row.data_json);
        return typeof data === "object" && data !== null && "step" in data && data.step === "settle-runner";
      });
    expect(checkpoint).toBeDefined();
    expect(JSON.parse(checkpoint!.data_json)).toMatchObject({
      step: "settle-runner",
      step_attempt: 1,
      last_operation: "review.persisted",
      persisted: "persisted",
    });

    const boundary = rows.find((row) => row.event === "workflow_platform_boundary_failed");
    expect(boundary).toBeDefined();
    expect(JSON.parse(boundary!.data_json)).toMatchObject({
      step: "settle-runner",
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
    const inner = rejectAfterCallback(calls, platformError, "settle-runner");
    const call = inner.do as unknown as (name: string, configOrCallback: unknown, maybeCallback?: unknown) => Promise<unknown>;
    // The paid session seals the set on its own launch row before the platform
    // rejects the completed step.
    const step = {
      ...inner,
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
      rejectAfterCallback([], platformError, "settle-runner"),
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

describe("a platform step failure never reclassifies a persisted result (I-000821)", () => {
  /**
   * The 2026-12-02 and 2026-12-09 production shape: the paid runner completed and
   * persisted, then the platform rejected the completed `review` step with
   * `WorkflowInternalError`. A persisted launch means the result is durable, so
   * settlement must COLLECT it — never record a failure row and never conclude an
   * `unknown-failure` check from the platform's own sentence.
   */
  test("a rejected completed review step adopts the persisted result instead of failing", async () => {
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

    await runReviewAttemptWorkflow(
      deps,
      makeAttemptRef(payload, ATTEMPT_ID),
      rejectAfterCallback([], platformError, "settle-runner"),
      async () => {},
    );
    await Promise.allSettled(pending);

    const launch = db.raw
      .prepare("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID);
    expect(launch).toEqual({ state: "persisted", result_outcome: "persisted" });
    // The durable result is adopted, so no failure row names this attempt.
    expect(db.raw.prepare("SELECT id FROM review_failures WHERE track_id = ?").all(ATTEMPT_ID)).toEqual([]);
    // The settlement concluded from the publication the adoption produced.
    const handoff = db.raw
      .prepare("SELECT settled_effects, settlement_dead_letter FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_effects: string; settlement_dead_letter: string | null };
    expect(JSON.parse(handoff.settled_effects)).toEqual(["publication"]);
    expect(handoff.settlement_dead_letter).toBeNull();
    // The boundary diagnostic still names the platform fault and the durable side.
    const boundary = db.raw
      .prepare("SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'workflow_platform_boundary_failed'")
      .get(ATTEMPT_ID) as { data_json: string } | null;
    expect(JSON.parse(boundary!.data_json)).toMatchObject({
      last_operation: "review.persisted",
      persisted: "persisted",
      platform_error_class: "WorkflowInternalError",
    });
  });
});

describe("the adoption input is bounded by the platform ceiling", () => {
  test("an oversized input refuses the prepare ONCE: no review step, no paid command, one classified fact", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    h.sandbox.diffReadStdout = oversizedDiffReadStdout();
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
    expect(names).not.toContain("launch-runner");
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
    expect(data.max_bytes).toBe(WORKFLOW_INPUT_MAX_BYTES);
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

describe("a committed refusal is consumed before config and preflight", () => {
  test("a broken runner config cannot defeat the durable refusal", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    // The attempt already owns its handoff and a COMPLETE refusal pair from an
    // earlier host.
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: Date.now() + 900_000,
    });
    await db.batch([
      inputRefusalStatement(db as never, {
        attemptId: ATTEMPT_ID,
        refusal: {
          code: "review.input.oversized",
          headSha: SHA,
          bytes: 2_048,
          limit: 1_024,
          sections: ["diffText"],
        },
        nowMs: Date.now(),
      }),
      requiredClassifiedEventStatement(db as never, {
        source: "workflow",
        event: "workflow_review_classified",
        attempt_id: ATTEMPT_ID,
        workflow_instance: ATTEMPT_ID,
        phase: "prepare",
        outcome: "refused",
        error_code: "review.input.oversized",
        data: { class: "adoption_input_overflow", max_bytes: 1_024, required_bytes: 2_048, overflow_sections: ["diffText"] },
      }),
    ] as never);
    // The runner config is gone: resolving it now would fail.
    deps.runnerConfigs.clear();
    deps.background = { waitUntil: () => {} };

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), rpcStepDouble([]), async () => {});

    // The typed refusal won: no config classification, no sandbox.
    const rows = db.raw.prepare("SELECT error_code FROM review_failures").all() as Array<{ error_code: string }>;
    expect(rows).toEqual([{ error_code: "review.input.oversized" }]);
    expect(h.sandbox.provisionCalls).toBe(0);
    expect(h.sandbox.markedCalls).toHaveLength(0);
    expect(h.logLines.some((line) => line.fields.error_code === "review.config.unresolved")).toBe(false);
  });
});

describe("a fresh Workflow instance replays the refusal and keeps its Check authority", () => {
  /** A step double with a durable store: a completed step answers from the store. */
  function checkpointedStep(store: Map<string, unknown>, failOn?: string): WorkflowStep {
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (name: string, a: unknown, b?: unknown) => Promise<unknown>;
    return {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (store.has(name)) return store.get(name);
        if (name === failOn) throw new Error(`the instance died before the ${name} step`);
        const output = await inner(name, configOrCallback, maybeCallback);
        store.set(name, output);
        return output;
      },
    } as unknown as WorkflowStep;
  }

  test("the resumed settlement re-adopts the frozen Check and delivers input-refused", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    h.sandbox.diffReadStdout = oversizedDiffReadStdout();
    // A real Check row is what prepare freezes its attempt identity against; the
    // lifecycle double below only answers the seam, so no second row is minted.
    const claimed = await claimAttempt(db as never, {
      scope: { appId: TEST_APP_ID, installationId: 123, owner: TEST_OWNER, repo: TEST_REPO, prNumber: TEST_PR_NUMBER },
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: "consumer:x",
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 900_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`the test could not create a Check row: ${claimed.kind}`);
    const handle = {
      attemptId: claimed.attempt.identity.attemptId,
      scope: claimed.attempt.identity.scope,
      githubAppId: 424242,
      headSha: SHA,
      lease: claimed.lease,
    };
    const recorder = (terminalized: Array<{ publicationId: string | null; outcome: string }>) => ({
      begin: async () => handle,
      markInProgress: async () => ({ kind: "settled" as const, promoted: true }),
      terminalize: async (input: { publicationId: string | null; outcome: string }) => {
        terminalized.push({ publicationId: input.publicationId, outcome: input.outcome });
      },
    });

    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    deps.background = { waitUntil: () => {} };
    const before: Array<{ publicationId: string | null; outcome: string }> = [];
    deps.checks = recorder(before) as never;

    // Run 1: prepare checkpoints its result, then the instance dies before the
    // settlement step can start.
    const first = new Map<string, unknown>();
    await expect(
      runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), checkpointedStep(first, "settle-failure"), async () => {}),
    ).rejects.toThrow(/died before the settle-failure step/);
    expect(before).toHaveLength(0);
    expect(first.has("prepare")).toBe(true);

    // Run 2: a FRESH instance and fresh deps — no cached settlement object — with
    // only the completed prepare result replayed.
    const { deps: replayDeps } = await makeWorkflowDeps(h, { db });
    replayDeps.background = { waitUntil: () => {} };
    const after: Array<{ publicationId: string | null; outcome: string }> = [];
    replayDeps.checks = recorder(after) as never;
    const second = new Map<string, unknown>([["prepare", first.get("prepare")]]);

    await runReviewAttemptWorkflow(replayDeps, makeAttemptRef(payload, ATTEMPT_ID), checkpointedStep(second), async () => {});

    expect(after).toEqual([{ publicationId: null, outcome: "input-refused" }]);
    const failures = db.raw.prepare("SELECT error_code, head_sha FROM review_failures").all() as Array<{
      error_code: string;
      head_sha: string;
    }>;
    expect(failures).toEqual([{ error_code: "review.input.oversized", head_sha: SHA }]);
  });
});

describe("the refusal's measurement is durable before anything settles", () => {
  const RECORDER_HANDLE = {
    attemptId: "check-recorder-1",
    scope: { appId: TEST_APP_ID, installationId: 123, owner: TEST_OWNER, repo: TEST_REPO, prNumber: TEST_PR_NUMBER },
    githubAppId: 424242,
    headSha: SHA,
    lease: { holder: "recorder", epoch: 1, untilMs: Date.now() + 900_000 },
  };

  const recorder = (terminalized: string[]) => ({
    begin: async () => RECORDER_HANDLE,
    markInProgress: async () => ({ kind: "settled" as const, promoted: true }),
    terminalize: async (input: { outcome: string }) => {
      terminalized.push(input.outcome);
    },
  });

  /**
   * A DB seam that faults the FIRST batch carrying the refusal pair (tagged by
   * the carrier statement's SQL). `reject` leaves the transaction untouched;
   * `land-then-lose` commits the pair and then loses the reply — the window the
   * atomic write and the replay consumption exist for.
   */
  function refusalBatchFault(
    db: TestD1,
    mode: "reject" | "land-then-lose",
  ): { DB: unknown; faults: () => number } {
    const base = db as never as {
      prepare: (query: string) => Record<string, unknown>;
      batch: (statements: unknown[]) => Promise<unknown>;
    };
    let faults = 0;
    return {
      DB: {
        prepare: (query: string) => {
          const statement = base.prepare(query);
          statement.__refusalPair = query.includes("knownInputRefusal");
          return statement;
        },
        batch: async (statements: unknown[]) => {
          const carriesPair = statements.some(
            (statement) => (statement as { __refusalPair?: unknown }).__refusalPair === true,
          );
          if (!carriesPair || faults > 0) return base.batch(statements);
          faults += 1;
          if (mode === "reject") throw new Error("the store refused the refusal pair");
          // Commit, then lose the reply.
          await base.batch(statements);
          throw new Error("the store lost its reply for the refusal pair");
        },
      },
      faults: () => faults,
    };
  }

  function carrier(db: TestD1): Record<string, unknown> | null {
    const row = db.raw
      .prepare("SELECT payload_json -> '$.knownInputRefusal' AS leaf FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { leaf: string | null } | null;
    return row?.leaf == null ? null : (JSON.parse(row.leaf) as Record<string, unknown>);
  }

  function classifiedRows(db: TestD1): number {
    return (db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_attempt_events WHERE event = 'workflow_review_classified'")
      .get() as { n: number }).n;
  }

  async function refusalDeps(terminalized: string[]) {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    h.sandbox.diffReadStdout = oversizedDiffReadStdout();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    deps.background = { waitUntil: () => {} };
    deps.checks = recorder(terminalized) as never;
    return { h, deps, db, payload };
  }

  test("a refused carrier write propagates instead of settling the refusal", async () => {
    const terminalized: string[] = [];
    const { deps, db, payload } = await refusalDeps(terminalized);
    const fault = refusalBatchFault(db, "reject");
    deps.env = { ...deps.env, DB: fault.DB as never };

    // The step-level fault reaches the platform, which is what retries it: the
    // refusal itself must never settle on a lost measurement.
    await expect(
      runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), rpcStepDouble([]), async () => {}),
    ).rejects.toThrow(/refused the refusal pair/);
    expect(fault.faults()).toBe(1);
    expect(carrier(db)).toBeNull();
    expect(terminalized).not.toContain("input-refused");
    const classifiedFailures = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_failures WHERE error_code = 'review.input.oversized'")
      .get() as { n: number };
    expect(classifiedFailures.n).toBe(0);
  });

  test("a lost batch reply is retried and the committed pair is consumed once", async () => {
    const terminalized: string[] = [];
    const { deps, db, payload } = await refusalDeps(terminalized);
    const fault = refusalBatchFault(db, "land-then-lose");
    deps.env = { ...deps.env, DB: fault.DB as never };

    let prepares = 0;
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (name: string, a: unknown, b?: unknown) => Promise<unknown>;
    // Count CALLBACK invocations: the retry re-enters the same callback.
    const counted = (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
      const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as
        | ((ctx: unknown) => Promise<unknown>)
        | undefined;
      if (typeof callback !== "function") return [configOrCallback, maybeCallback] as const;
      const wrapped = async (ctx: unknown) => {
        if (name === "prepare") prepares += 1;
        return callback(ctx);
      };
      return typeof configOrCallback === "function"
        ? ([wrapped, maybeCallback] as const)
        : ([configOrCallback, wrapped] as const);
    };
    const retrying = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        const [first, second] = counted(name, configOrCallback, maybeCallback);
        try {
          return await inner(name, first, second);
        } catch (err) {
          if (name !== "prepare") throw err;
          return inner(name, first, second);
        }
      },
    } as unknown as typeof base;

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), retrying, async () => {});

    // The batch committed and only its reply was lost: the retry consumes the
    // recorded refusal instead of writing a second one.
    expect(prepares).toBe(2);
    expect(fault.faults()).toBe(1);
    // One carrier, one classified row, one terminal record.
    expect(carrier(db)).toMatchObject({ code: "review.input.oversized", headSha: SHA, limit: WORKFLOW_INPUT_MAX_BYTES });
    expect(classifiedRows(db)).toBe(1);
    expect(terminalized).toEqual(["input-refused"]);
    const failures = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_failures WHERE error_code = 'review.input.oversized'")
      .get() as { n: number };
    expect(failures.n).toBe(1);
  });

  test("a spent ordinary event budget cannot drop the required measurement", async () => {
    const terminalized: string[] = [];
    const { deps, db, payload } = await refusalDeps(terminalized);
    // Spend the ordinary budget before the refusal exists.
    const insert = db.raw.prepare(
      `INSERT INTO review_attempt_events
         (attempt_id, ts_ms, source, event, delivery_key, workflow_instance, phase, stage, outcome,
          error_code, duration_ms, data_json, content)
       VALUES (?, ?, 'workflow', 'runner_fact', NULL, ?, NULL, NULL, NULL, NULL, NULL, '{}', NULL)`,
    );
    for (let index = 0; index < ATTEMPT_MAX_EVENTS; index += 1) {
      insert.run(ATTEMPT_ID, index, ATTEMPT_ID);
    }

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), rpcStepDouble([]), async () => {});

    // The carrier is authoritative and the dedicated insert bypasses the cap.
    expect(carrier(db)).toMatchObject({ code: "review.input.oversized", headSha: SHA });
    expect(classifiedRows(db)).toBe(1);
    expect(terminalized).toContain("input-refused");
    // The SUPPORTED reader must show it even though the ordinary budget is spent
    // and the row is the newest: the required fact displaces an ordinary row.
    const events = await readAttemptEvents(db as never, ATTEMPT_ID);
    expect(
      events.filter(
        (event) => event.event === "workflow_review_classified" && event.data.class === "adoption_input_overflow",
      ),
    ).toHaveLength(1);
    expect(events.length).toBeLessThanOrEqual(ATTEMPT_MAX_EVENTS);
  });

  /** Seed ordinary delivery-only rows (no attempt yet), one per ts. */
  function seedDeliveryRows(db: TestD1, deliveryKey: string, count: number): void {
    const insert = db.raw.prepare(
      `INSERT INTO review_attempt_events
         (attempt_id, ts_ms, source, event, delivery_key, workflow_instance, phase, stage, outcome,
          error_code, duration_ms, data_json, content)
       VALUES (NULL, ?, 'webhook', 'webhook_enqueued', ?, NULL, NULL, NULL, NULL, NULL, NULL, '{}', NULL)`,
    );
    for (let index = 0; index < count; index += 1) insert.run(index, deliveryKey);
  }

  test("an over-cap delivery with no required fact still reads its oldest rows", async () => {
    const terminalized: string[] = [];
    const { db } = await refusalDeps(terminalized);
    seedDeliveryRows(db, "delivery-no-required", ATTEMPT_MAX_EVENTS + 8);

    const events = await readDeliveryEvents(db as never, "delivery-no-required");

    // The original reader shape: the FIRST 512 by time, oldest first.
    expect(events).toHaveLength(ATTEMPT_MAX_EVENTS);
    expect(Date.parse(events[0]!.ts)).toBe(0);
    expect(Date.parse(events[events.length - 1]!.ts)).toBe(ATTEMPT_MAX_EVENTS - 1);
  });

  test("a delivery read always includes the required fact and keeps the cap", async () => {
    const terminalized: string[] = [];
    const { db } = await refusalDeps(terminalized);
    const deliveryKey = "delivery-required";
    seedDeliveryRows(db, deliveryKey, ATTEMPT_MAX_EVENTS);
    // The required fact is newest: without the reservation it would be dropped.
    db.raw
      .prepare(
        `INSERT INTO review_attempt_events
           (attempt_id, ts_ms, source, event, delivery_key, workflow_instance, phase, stage, outcome,
            error_code, duration_ms, data_json, content)
         VALUES (?, ?, 'workflow', 'workflow_review_classified', ?, NULL, 'prepare', NULL, 'refused',
                 'review.input.oversized', NULL, ?, NULL)`,
      )
      .run(
        ATTEMPT_ID,
        ATTEMPT_MAX_EVENTS + 100,
        deliveryKey,
        JSON.stringify({ class: "adoption_input_overflow", max_bytes: 1 }),
      );

    const events = await readDeliveryEvents(db as never, deliveryKey);

    expect(events.length).toBeLessThanOrEqual(ATTEMPT_MAX_EVENTS);
    expect(
      events.filter(
        (event) => event.event === "workflow_review_classified" && event.data.class === "adoption_input_overflow",
      ),
    ).toHaveLength(1);
    // Time order is preserved: the newest required row is last.
    expect(Date.parse(events[events.length - 1]!.ts)).toBe(ATTEMPT_MAX_EVENTS + 100);
  });

  test("a transient classified-insert failure does not conclude the refusal", async () => {
    const terminalized: string[] = [];
    const { deps, db, payload } = await refusalDeps(terminalized);
    const fault = refusalBatchFault(db, "reject");
    deps.env = { ...deps.env, DB: fault.DB as never };

    // No platform retry in this double: the invocation surfaces the fault. What
    // matters is that the refusal itself was NOT concluded on the lost diagnostic.
    await runReviewAttemptWorkflow(
      deps,
      makeAttemptRef(payload, ATTEMPT_ID),
      rpcStepDouble([]),
      async () => {},
    ).catch(() => {});
    expect(fault.faults()).toBe(1);
    // The pair commits atomically: the failed batch left NEITHER fact.
    expect(carrier(db)).toBeNull();
    expect(classifiedRows(db)).toBe(0);
    expect(terminalized).not.toContain("input-refused");
    const classifiedFailures = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_failures WHERE error_code = 'review.input.oversized'")
      .get() as { n: number };
    expect(classifiedFailures.n).toBe(0);
  });

  test("the retry writes exactly one classified event and one refusal", async () => {
    const terminalized: string[] = [];
    const { deps, db, payload } = await refusalDeps(terminalized);
    const fault = refusalBatchFault(db, "reject");
    deps.env = { ...deps.env, DB: fault.DB as never };

    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (name: string, a: unknown, b?: unknown) => Promise<unknown>;
    let prepares = 0;
    const counted = (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
      const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as
        | ((ctx: unknown) => Promise<unknown>)
        | undefined;
      if (typeof callback !== "function") return [configOrCallback, maybeCallback] as const;
      const wrapped = async (ctx: unknown) => {
        if (name === "prepare") prepares += 1;
        return callback(ctx);
      };
      return typeof configOrCallback === "function"
        ? ([wrapped, maybeCallback] as const)
        : ([configOrCallback, wrapped] as const);
    };
    const retrying = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        const [first, second] = counted(name, configOrCallback, maybeCallback);
        try {
          return await inner(name, first, second);
        } catch (err) {
          if (name !== "prepare") throw err;
          return inner(name, first, second);
        }
      },
    } as unknown as typeof base;

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), retrying, async () => {});

    expect(prepares).toBe(2);
    expect(fault.faults()).toBe(1);
    expect(classifiedRows(db)).toBe(1);
    const events = await readAttemptEvents(db as never, ATTEMPT_ID);
    expect(
      events.filter(
        (event) => event.event === "workflow_review_classified" && event.data.class === "adoption_input_overflow",
      ),
    ).toHaveLength(1);
    expect(carrier(db)).toMatchObject({ code: "review.input.oversized", headSha: SHA });
    expect(terminalized).toEqual(["input-refused"]);
    const failures = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_failures WHERE error_code = 'review.input.oversized'")
      .get() as { n: number };
    expect(failures.n).toBe(1);
  });

  test("overlapping required inserts cannot double the classified fact", async () => {
    const terminalized: string[] = [];
    const { db } = await refusalDeps(terminalized);
    const event = {
      source: "workflow" as const,
      event: "workflow_review_classified" as const,
      attempt_id: ATTEMPT_ID,
      workflow_instance: ATTEMPT_ID,
      phase: "prepare" as const,
      outcome: "refused" as const,
      error_code: "review.input.oversized" as const,
      data: { class: "adoption_input_overflow", max_bytes: 1, required_bytes: 2_048, overflow_sections: ["diffText"] },
    };
    // The second call starts while the first statement is still pending: only
    // the partial UNIQUE index can decide this, not a read-then-insert.
    const delayedDb = {
      prepare: (query: string) => {
        const statement = db.prepare(query) as never as Record<string, unknown> & {
          run: (...args: unknown[]) => Promise<unknown>;
        };
        if (!query.includes("INSERT INTO review_attempt_events")) return statement;
        const run = statement.run.bind(statement);
        statement.run = async (...args: unknown[]) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return run(...args);
        };
        return statement;
      },
      batch: (statements: unknown[]) => db.batch(statements as never),
    };
    const results = await Promise.all([
      requiredClassifiedEventStatement(delayedDb as never, event).run<{ id: number }>(),
      requiredClassifiedEventStatement(delayedDb as never, event).run<{ id: number }>(),
    ]);
    expect(results.filter((result) => result.results.length === 1)).toHaveLength(1);
    expect(results.filter((result) => result.results.length === 0)).toHaveLength(1);
    expect(classifiedRows(db)).toBe(1);
  });
});

describe("the artifact-reference handoff", () => {
  /** A step double with a durable store; `failOn` models an instance death. */
  function checkpointedStep(store: Map<string, unknown>, failOn?: string): WorkflowStep {
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (name: string, a: unknown, b?: unknown) => Promise<unknown>;
    return {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (store.has(name)) return store.get(name);
        if (name === failOn) throw new Error(`the instance died before the ${name} step`);
        const output = await inner(name, configOrCallback, maybeCallback);
        store.set(name, output);
        return output;
      },
    } as unknown as WorkflowStep;
  }

  function bigDiff(): string {
    return [
      "diff --git a/src/other.ts b/src/other.ts",
      "index 3333333..4444444 100644",
      "--- a/src/other.ts",
      "+++ b/src/other.ts",
      "@@ -1,2 +1,3 @@",
      " export const a = 1;",
      "+export const b = 2;",
      " export const c = 3;",
      "",
    ].join("\n");
  }

  async function largeRecheckH() {
    const h = createConsumerHarness();
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    h.sandbox.recheckFileContent = "";
    h.sandbox.diffStdout = bigDiff();
    const db = await createSeededTestD1();
    await seedPriorPublication(db);
    await seedOpenTarget(db, {
      rowId: "eeeeeeee-0000-4000-8000-00000000000a",
      findingId: "finding-oversized-neighbour",
      original: {
        title: "Oversized neighbour",
        filePath: "src/b01.ts",
        lineStart: 1,
        lineEnd: 1,
        body: "a".repeat(520 * 1024),
      },
      nowMs: 2_000,
    });
    await seedOpenTarget(db, {
      rowId: "eeeeeeee-0000-4000-8000-00000000000b",
      findingId: "finding-affordable",
      original: {
        title: "Affordable row",
        filePath: "src/other.ts",
        lineStart: 1,
        lineEnd: 1,
        body: "b".repeat(515_000),
      },
      nowMs: 2_100,
    });
    return { h, db };
  }


/**
 * A step double that PINS the input the run stored. A settled attempt deletes
 * its input, so a fixture that must assert on the exact bytes a step was handed
 * reads them through this pin; a fixture that models a process death also calls
 * `restoreInput`, because a dead instance never ran the cleanup that released it.
 */
function pinningStep(
  h: ConsumerHarness,
  db: TestD1,
  base: WorkflowStep,
): { step: WorkflowStep; input: () => string | null; restoreInput: () => void } {
  const inner = base.do.bind(base) as (name: string, a: unknown, b?: unknown) => Promise<unknown>;
  let pinned: { pointer: string; text: string } | null = null;
  let pinnedObjects: Map<string, { bytes: Uint8Array; uploaded: Date }> | null = null;
  const pin = () => {
    if (pinned !== null) return;
    const row = db.raw
      .prepare("SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { pointer: string | null } | null;
    const held = row?.pointer == null ? undefined : h.reviewInputBucket.objects.get(row.pointer);
    if (row?.pointer != null && held !== undefined) {
      pinned = { pointer: row.pointer, text: new TextDecoder().decode(held.bytes) };
      // A manifest's chunks are part of the stored artifact too: settlement
      // deletes them, and the restart must restore the WHOLE stored shape.
      pinnedObjects = new Map(h.reviewInputBucket.objects);
    }
  };
  const step = {
    ...base,
    do: async (name: string, a: unknown, b?: unknown) => {
      pin();
      const output = await inner(name, a, b);
      pin();
      return output;
    },
  } as unknown as WorkflowStep;
  return {
    step,
    input: () => pinned?.text ?? null,
    restoreInput: () => {
      if (pinned === null) return;
      for (const [key, value] of pinnedObjects ?? []) {
        if (!h.reviewInputBucket.objects.has(key)) h.reviewInputBucket.objects.set(key, value);
      }
      h.reviewInputBucket.objects.set(pinned.pointer, {
        bytes: new TextEncoder().encode(pinned.text),
        uploaded: new Date(),
      });
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET workflow_input_key = ? WHERE attempt_id = ?")
        .run(pinned.pointer, ATTEMPT_ID);
    },
  };
}

/** The step double for a fixture whose instance DIES mid-run. */
function deathStep(
  h: ConsumerHarness,
  db: TestD1,
  store: Map<string, unknown>,
  failOn: string,
): ReturnType<typeof pinningStep> {
  return pinningStep(h, db, checkpointedStep(store, failOn));
}

  /** Run until the prepare REFERENCE is recorded, then model the instance dying. */
  async function interruptedAtReview() {
    const { h, db } = await largeRecheckH();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const store = new Map<string, unknown>();
    const { deps } = await makeWorkflowDeps(h, { db });
    deps.background = { waitUntil: () => {} };
    // The in-process run cannot crash between steps: it stops before the review
    // and its catch settles, so the death is modeled by losing the settlement
    // mark and the in-process failure record — the state a real restart leaves.
    const ref = makeAttemptRef(payload, ATTEMPT_ID);
    const dying = deathStep(h, db, store, "launch-runner");
    await runReviewAttemptWorkflow(deps, ref, dying.step, async () => {}).catch(() => undefined);
    dying.restoreInput();
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = NULL WHERE attempt_id = ?").run(ATTEMPT_ID);
    db.raw.prepare("DELETE FROM review_failures WHERE head_sha = ?").run(SHA);
    // The in-process catch also abandons the launch; a dead instance would not
    // have run it, so the row returns to what prepare left: provisioned, unpaid.
    db.raw
      .prepare(
        "UPDATE review_launches SET state = 'provisioned', abandoned_at_ms = NULL, launched_at_ms = NULL, result_outcome = NULL WHERE attempt_id = ?",
      )
      .run(ATTEMPT_ID);
    expect(
      (db.raw
        .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null }).settled_ms,
    ).toBeNull();
    const cached = store.get("prepare") as {
      outcome: { kind: string; artifact?: { attemptId: string; headSha: string; bytes: number; digest: string } };
    };
    // The SAME ref object: its frozen deadline is part of the attempt identity.
    return { h, db, payload, cached, ref };
  }

  async function replayWith(
    h: ReturnType<typeof createConsumerHarness>,
    db: TestD1,
    ref: ReturnType<typeof makeAttemptRef>,
    prepareResult: unknown,
    mutateDeps?: (deps: Awaited<ReturnType<typeof makeWorkflowDeps>>["deps"]) => void,
  ): Promise<{ ran: string[]; error: string | null; input: string | null }> {
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (name: string, a: unknown, b?: unknown) => Promise<unknown>;
    const cache = new Map<string, unknown>([["prepare", prepareResult]]);
    const ran: string[] = [];
    const replaying = {
      ...base,
      do: async (name: string, a: unknown, b?: unknown) => {
        ran.push(name);
        if (cache.has(name)) return cache.get(name);
        return inner(name, a, b);
      },
    } as unknown as WorkflowStep;
    const { deps } = await makeWorkflowDeps(h, { db });
    deps.background = { waitUntil: () => {} };
    mutateDeps?.(deps);
    const pinning = pinningStep(h, db, replaying);
    let error: string | null = null;
    await runReviewAttemptWorkflow(deps, ref, pinning.step, async () => {}).catch((err: unknown) => {
      error = err instanceof Error ? err.message : String(err);
    });
    return { ran, error, input: pinning.input() };
  }

  type Artifact = { attemptId: string; headSha: string; bytes: number; digest: string };

  test("the cached prepare result is a reference, and every artifact mismatch refuses before paid work", async () => {
    // Each mismatch gets its OWN fixture: one case's refusal must not depend on
    // (or disturb) another case's handoff row.
    const cases: Array<{ name: string; artifact: (artifact: Artifact) => Artifact }> = [
      { name: "wrong attempt", artifact: (artifact) => ({ ...artifact, attemptId: "another-attempt" }) },
      { name: "wrong head", artifact: (artifact) => ({ ...artifact, headSha: "f".repeat(40) }) },
      { name: "wrong size", artifact: (artifact) => ({ ...artifact, bytes: artifact.bytes + 1 }) },
      { name: "wrong digest", artifact: (artifact) => ({ ...artifact, digest: "0".repeat(64) }) },
    ];
    for (const mismatch of cases) {
      const { h, db, cached, ref } = await interruptedAtReview();
      expect(cached.outcome.kind).toBe("prepared");
      expect("prepared" in cached.outcome).toBe(false);
      const markedBefore = h.sandbox.markedCalls.length;
      const { ran, error, input } = await replayWith(h, db, ref, {
        kind: "prepared",
        artifact: mismatch.artifact(cached.outcome.artifact as Artifact),
      });
      expect(ran, mismatch.name).not.toContain("launch-runner");
      expect(h.sandbox.markedCalls.length, mismatch.name).toBe(markedBefore);
      // The refusal is a real, surfaced outcome — not a swallowed throw.
      expect(error, mismatch.name).not.toBeNull();
      // The refusal decided against a present artifact: it never read a missing one.
      expect(input, mismatch.name).not.toBeNull();
    }

    // The artifact itself missing (the object is gone, the row still points at
    // it): same refusal, still nothing paid.
    const { h, db, payload, cached, ref } = await interruptedAtReview();
    void payload;
    await deleteStoredInput(h.reviewInputBucket, db as never, ATTEMPT_ID);
    const markedBefore = h.sandbox.markedCalls.length;
    const { ran, error } = await replayWith(h, db, ref, cached);
    expect(ran).not.toContain("launch-runner");
    expect(h.sandbox.markedCalls.length).toBe(markedBefore);
    expect(error).not.toBeNull();
  });

  test("a cached reference with its artifact replays into the review on the full input", async () => {
    const { h, db, cached, ref } = await interruptedAtReview();
    const paidBefore = h.sandbox.markedCalls.filter((cmd) => cmd.includes(RUNNER_PATH)).length;
    // The settlement releases the artifact after the replay; the approved bytes
    // are captured here, still referenced by the row.
    const beforeReplay = await readWorkflowInput(h.reviewInputBucket.bucket, db as never, ATTEMPT_ID);
    if (beforeReplay.kind !== "ok") throw new Error(`the stored artifact is not readable: ${beforeReplay.kind}`);
    const artifactJson = beforeReplay.json;

    const { ran, error } = await replayWith(h, db, ref, cached);

    // The replay loads the referenced artifact and runs the PAID runner command
    // (the marked calls also carry the pre-paid input write, so the command
    // itself is what proves payment), and no failure settlement ran.
    expect(error).toBeNull();
    expect(ran).toContain("settle-runner");
    expect(ran).not.toContain("settle-failure");
    const paidCommands = h.sandbox.markedCalls.filter((cmd) => cmd.includes(RUNNER_PATH));
    expect(paidCommands.length).toBe(paidBefore + 1);
    // The paid outcome is durable: the launch row persisted a successful result.
    const launch = db.raw
      .prepare("SELECT state, result_outcome, persisted_at_ms FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { state: string; result_outcome: string | null; persisted_at_ms: number | null };
    expect(launch).toMatchObject({ state: "persisted", result_outcome: "persisted" });
    expect(launch.persisted_at_ms).toEqual(expect.any(Number));
    // No settlement of THIS attempt (a separate recheck-unaccounted row is the
    // fixture's own lane, not the review settlement).
    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures WHERE id = ?").get(ATTEMPT_ID),
    ).toEqual({ n: 0 });
    // The ADMITTED ARTIFACT (the input the replay runs) holds both open targets
    // with their complete bodies, as the prepare step recorded them. The
    // descriptor the runner receives only names it.
    const prepared = (JSON.parse(artifactJson) as {
      prepared: {
        targets: Array<{ findingId: string; original: { body: string } }>;
        recheckInput: unknown;
      };
    }).prepared;
    const bodies = new Map(prepared.targets.map((target) => [target.findingId, target.original.body]));
    expect(bodies.get("finding-oversized-neighbour")).toBe("a".repeat(520 * 1024));
    expect(bodies.get("finding-affordable")).toBe("b".repeat(515_000));
    // The descriptor carries the artifact's identity and no side-document body:
    // the runner fetches the bound recheck from the exact stored snapshot.
    const written = JSON.parse(h.sandbox.writtenInputJson ?? "{}") as {
      recheck?: unknown;
      artifact?: { kind?: string; bytes?: number; digest?: string };
    };
    expect(written.recheck).toBeUndefined();
    expect(written.artifact).toMatchObject({
      kind: "manifest",
      bytes: new TextEncoder().encode(artifactJson).byteLength,
    });
  });

  test("an old summary without recheck identity falls back and still asks for the recheck output", async () => {
    const { h, db, cached, ref } = await interruptedAtReview();
    // The shape 54b8d209 could write: presence without the identity fields.
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs
            SET payload_json = json_remove(payload_json,
                  '$.knownInputAdmission.runnerSummary.recheckHeadSha',
                  '$.knownInputAdmission.runnerSummary.recheckRowIds')
          WHERE attempt_id = ?`,
      )
      .run(ATTEMPT_ID);

    const { ran, error } = await replayWith(h, db, ref, cached);

    expect(error).toBeNull();
    expect(ran).toContain("settle-runner");
    const runner = h.sandbox.markedCalls.find((command) => command.includes(RUNNER_PATH)) ?? "";
    expect(runner).toContain("--recheck-out");
  });

  test("a signing error carrying a URL is sanitized in the failure output", async () => {
    const { h, db, cached, ref } = await interruptedAtReview();
    const { error } = await replayWith(h, db, ref, cached, (deps) => {
      deps.reviewInputUrls = {
        sign: async () => {
          throw new Error("signing failed at https://r2.example/private/key?X-Amz-Signature=abc");
        },
      };
    });

    expect(error).not.toBeNull();
    expect(error).not.toContain("r2.example");
    const failures = db.raw
      .prepare("SELECT error FROM review_failures WHERE head_sha = ?")
      .all(SHA) as Array<{ error: string | null }>;
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.map((row) => row.error ?? "").join(" ")).not.toContain("r2.example");
    expect(JSON.stringify(h.logLines)).not.toContain("r2.example");
  });

  test("signed URLs survive the post-run secret replacement and are redacted from failures", async () => {
    const { h, db, cached, ref } = await interruptedAtReview();
    const signed = "https://signed.example/exact-bearer-url";
    h.sandbox.runnerExitCode = 1;
    h.sandbox.runnerStderr = `runner failed while fetching ${signed}`;
    let signedCalls = 0;
    const { error } = await replayWith(h, db, ref, cached, (deps) => {
      deps.reviewInputUrls = {
        sign: async () => {
          signedCalls += 1;
          return signed;
        },
      };
    });

    expect(signedCalls).toBeGreaterThan(0);
    expect(error).not.toBeNull();
    expect(error).not.toContain(signed);
    const failures = db.raw
      .prepare("SELECT error FROM review_failures WHERE head_sha = ?")
      .all(SHA) as Array<{ error: string | null }>;
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.map((row) => row.error ?? "").join(" ")).not.toContain(signed);
    expect(JSON.stringify(h.logLines)).not.toContain(signed);
  });

  test("a transient read of the admitted artifact is retried: one charge, one paid launch", async () => {
    const { h, db, cached, ref } = await interruptedAtReview();
    const paidBefore = paidCommandCount(h);
    const usageBefore = usageCount(db);
    expect(usageBefore).toBeGreaterThan(0);
    const pointerRow = db.raw
      .prepare("SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { pointer: string | null };
    const pointer = pointerRow.pointer!;
    const bucket = h.reviewInputBucket.bucket;
    let failed = false;
    const flaky = {
      ...bucket,
      get: async (key: string) => {
        if (key === pointer && !failed) {
          failed = true;
          throw new Error("transient R2 body read failure");
        }
        return bucket.get(key);
      },
    };

    const { ran, error } = await replayWith(h, db, ref, cached, (deps) => {
      deps.env = { ...deps.env, REVIEW_INPUT_BUCKET: flaky as never };
    });

    // The same admitted bytes, re-read, buy the launch the charge already paid for.
    expect(failed).toBe(true);
    expect(error).toBeNull();
    expect(ran).toContain("settle-runner");
    expect(ran).not.toContain("settle-failure");
    expect(paidCommandCount(h)).toBe(paidBefore + 1);
    // No second charge: prepare replayed from its checkpoint.
    expect(usageCount(db)).toBe(usageBefore);
  });

  /** One supported custom provider declaration at its maximal stored bounds. */
  function maximalProviders(count: number) {
    return Array.from({ length: count }, (_unused, index) => ({
      provider_id: `provider-${index}`,
      base_url: `${"https://"}${"h".repeat(MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH - "https://".length - ".io/v1".length)}.io/v1`,
      api: "openai-completions" as const,
      model_ids: Array.from({ length: MAX_CUSTOM_PROVIDER_MODEL_IDS }, (_id, model) =>
        `${model}`.padStart(MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH, "m"),
      ),
      api_keys: [],
    }));
  }

  function paidCommandCount(h: ReturnType<typeof createConsumerHarness>): number {
    return h.sandbox.markedCalls.filter((cmd) => cmd.includes(RUNNER_PATH)).length;
  }

  function usageCount(db: TestD1): number {
    return (db.raw.prepare("SELECT COUNT(*) AS n FROM usage_events").get() as { n: number }).n;
  }

  test("a replay whose provider configuration changed is refused before any paid step", async () => {
    const { h, db, cached, ref } = await interruptedAtReview();
    const paidBefore = paidCommandCount(h);
    const usageBefore = usageCount(db);

    const { ran, error } = await replayWith(h, db, ref, cached, (deps) => {
      const [key, config] = [...deps.runnerConfigs][0]!;
      deps.runnerConfigs.set(key, { ...config, customProviders: maximalProviders(1) });
    });

    // The changed configuration is refused BEFORE any paid step: no runner
    // command and no NEW usage. The ORIGINAL charge stands, so the classification
    // and its public text say exactly that.
    expect(error).toBeNull();
    expect(ran).not.toContain("settle-runner");
    expect(ran).toContain("settle-failure");
    expect(paidCommandCount(h)).toBe(paidBefore);
    const usageAfter = usageCount(db);
    expect(usageAfter).toEqual(usageBefore);
    expect(usageAfter).toBeGreaterThan(0);
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.config_changed");
    const persisted = db.raw
      .prepare("SELECT error FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error: string } | null;
    expect(persisted?.error).toContain("could not be verified as the one this input was admitted with");
    const publicText = FAILURE_SUMMARIES["review.input.config_changed"];
    expect(publicText).toContain("already charged");
    expect(publicText).not.toContain("Nothing was charged");
    // The refusal never launched the paid command; the settlement then abandons
    // the provisioning claim.
    const launch = db.raw
      .prepare("SELECT state FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { state: string };
    expect(["provisioned", "abandoned"]).toContain(launch.state);
  });

  test("the crash window measures the ACTUAL configuration before recording a decision", async () => {
    const { h, db } = await largeRecheckH();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeAttemptRef(payload, ATTEMPT_ID);
    const { deps } = await makeWorkflowDeps(h, { db });
    deps.background = { waitUntil: () => {} };
    // Model the crash BETWEEN the artifact write and the decision: the admission
    // write fails, so no decision and no charge exist, while the artifact does.
    deps.env = {
      ...deps.env,
      DB: {
        prepare: (sql: string) => {
          if (sql.includes("json_set") && sql.includes("knownInputAdmission")) {
            throw new Error("the instance died before the decision");
          }
          return db.prepare(sql);
        },
        batch: (statements: unknown[]) => db.batch(statements as never),
      } as never,
    };
    const dying = pinningStep(h, db, inlineWorkflowStep());
    await runReviewAttemptWorkflow(deps, ref, dying.step, async () => {}).catch(() => undefined);
    dying.restoreInput();
    const crashed = db.raw
      .prepare(
        "SELECT workflow_input_key AS pointer, json_extract(payload_json, '$.knownInputAdmission') AS admission FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { pointer: string | null; admission: string | null };
    expect(crashed.pointer).not.toBeNull();
    expect(crashed.admission).toBeNull();
    // The in-process crash wrote a failure row; a real death before the catch
    // would not have, so the retry starts with none.
    db.raw.prepare("DELETE FROM review_failures WHERE id = ?").run(ATTEMPT_ID);
    expect(usageCount(db)).toBe(0);
    db.raw
      .prepare(
        `UPDATE review_launches
            SET state = 'provisioned', launched_at_ms = NULL, persisted_at_ms = NULL,
                result_json = NULL, result_outcome = NULL, abandoned_at_ms = NULL
          WHERE attempt_id = ?`,
      )
      .run(ATTEMPT_ID);

    // The retry resolves a configuration far beyond the stored artifact's
    // headroom, through the real conversion path.
    const { deps: replayDeps } = await makeWorkflowDeps(h, { db });
    replayDeps.background = { waitUntil: () => {} };
    const [key, config] = [...replayDeps.runnerConfigs][0]!;
    replayDeps.runnerConfigs.set(key, { ...config, modelOverrides: { primary: "p".repeat(RUNNER_DOCUMENT_MAX_BYTES) } });
    const paidBefore = paidCommandCount(h);
    const steps: Array<{ name: string; result: unknown }> = [];
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (name: string, a: unknown, b?: unknown) => Promise<unknown>;
    const recording = { ...base, do: async (name: string, a: unknown, b?: unknown) => { const out = await inner(name, a, b); steps.push({ name, result: out }); return out; } } as unknown as WorkflowStep;
    await runReviewAttemptWorkflow(replayDeps, ref, recording, async () => {});

    // Refused BEFORE the decision is recorded, so it is also before any charge
    // or paid command. The prepare step's typed outcome and its classified event
    // are the durable refusal.
    const prepare = steps.find((step) => step.name === "prepare")!.result as {
      outcome: { kind: string; failure?: { code?: string } };
    };
    expect(prepare.outcome.kind).toBe("failed");
    expect(prepare.outcome.failure?.code).toBe("review.input.oversized");
    const classified = db.raw
      .prepare(
        "SELECT data_json FROM review_attempt_events WHERE event = 'workflow_review_classified' AND error_code = 'review.input.oversized'",
      )
      .all() as Array<{ data_json: string }>;
    expect(classified.length).toBeGreaterThan(0);
    expect(JSON.parse(classified.at(-1)!.data_json)).toMatchObject({
      class: "adoption_input_overflow",
    });
    expect(usageCount(db)).toBe(0);
    expect(paidCommandCount(h)).toBe(paidBefore);
    expect(
      db.raw
        .prepare(
          "SELECT json_extract(payload_json, '$.knownInputAdmission') AS admission FROM review_attempt_handoffs WHERE attempt_id = ?",
        )
        .get(ATTEMPT_ID),
    ).toEqual({ admission: null });
  });

  /** A DB double whose usage-event INSERT fails: the admission lands, the charge does not. */
  function chargeFailingDb(db: TestD1) {
    return {
      prepare: (sql: string) => {
        if (sql.includes("INSERT INTO usage_events")) throw new Error("the charge write failed");
        return db.prepare(sql);
      },
      batch: (statements: unknown[]) => db.batch(statements as never),
    } as never;
  }

  /** Reset the in-process failure of a crashed run to what a real death leaves. */
  function resetAfterCrash(db: TestD1): void {
    db.raw.prepare("DELETE FROM review_failures WHERE id = ? OR head_sha = ?").run(ATTEMPT_ID, SHA);
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs
            SET settled_ms = NULL, settle_attempt_ms = NULL, settling_ms = NULL,
                settled_effects = NULL, adoption_fence = NULL
          WHERE attempt_id = ?`,
      )
      .run(ATTEMPT_ID);
    db.raw
      .prepare(
        `UPDATE review_launches
            SET state = 'provisioned', launched_at_ms = NULL, persisted_at_ms = NULL,
                result_json = NULL, result_outcome = NULL, abandoned_at_ms = NULL
          WHERE attempt_id = ?`,
      )
      .run(ATTEMPT_ID);
  }

  /** An admission recorded while the charge write failed, then the instance died. */
  async function unchargedAdmission() {
    const { h, db } = await largeRecheckH();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeAttemptRef(payload, ATTEMPT_ID);
    const { deps } = await makeWorkflowDeps(h, { db });
    deps.background = { waitUntil: () => {} };
    deps.env = { ...deps.env, DB: chargeFailingDb(db) };
    const store = new Map<string, unknown>();
    const dying = deathStep(h, db, store, "launch-runner");
    await runReviewAttemptWorkflow(deps, ref, dying.step, async () => {}).catch(() => undefined);
    dying.restoreInput();
    // The window is real: the admission exists, no usage row does, and the paid
    // step never started.
    expect(
      db.raw
        .prepare(
          "SELECT json_extract(payload_json, '$.knownInputAdmission') AS admission FROM review_attempt_handoffs WHERE attempt_id = ?",
        )
        .get(ATTEMPT_ID),
    ).not.toEqual({ admission: null });
    expect(usageCount(db)).toBe(0);
    expect(paidCommandCount(h)).toBe(0);
    resetAfterCrash(db);
    return { h, db, ref };
  }

  /** Prepare COMPLETED (its result is cached) while the RP usage write failed. */
  async function cachedPrepareAfterUsageFailure(overrides: Record<string, unknown> = {}) {
    const { h, db } = await largeRecheckH();
    const payload = makePayload(overrides as never);
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeAttemptRef(payload, ATTEMPT_ID);
    const { deps } = await makeWorkflowDeps(h, { db });
    deps.background = { waitUntil: () => {} };
    deps.env = { ...deps.env, DB: chargeFailingDb(db) };
    const store = new Map<string, unknown>();
    const dying = deathStep(h, db, store, "launch-runner");
    await runReviewAttemptWorkflow(deps, ref, dying.step, async () => {}).catch(() => undefined);
    dying.restoreInput();
    // The prepare result IS a durable checkpoint that a replay reuses.
    const cached = store.get("prepare") as { outcome: { kind: string; artifact?: unknown } };
    expect(cached.outcome.kind).toBe("prepared");
    expect(cached.outcome.artifact).toBeDefined();
    expect(usageCount(db)).toBe(0);
    expect(paidCommandCount(h)).toBe(0);
    const original = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputAdmission.providerConfigDigest') AS digest FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { digest: string | null };
    resetAfterCrash(db);
    return { h, db, ref, cached, originalDigest: original.digest, payload };
  }

  /** The elected state: the metering-fault row SURVIVES (the prepare's election). */
  function resetKeepingMetering(db: TestD1): void {
    db.raw
      .prepare("DELETE FROM review_failures WHERE id = ? OR (head_sha = ? AND error_code <> 'review.metering.unrecorded')")
      .run(ATTEMPT_ID, SHA);
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs
            SET settled_ms = NULL, settle_attempt_ms = NULL, settling_ms = NULL,
                settled_effects = NULL, adoption_fence = NULL
          WHERE attempt_id = ?`,
      )
      .run(ATTEMPT_ID);
    db.raw
      .prepare(
        `UPDATE review_launches
            SET state = 'provisioned', launched_at_ms = NULL, persisted_at_ms = NULL,
                result_json = NULL, result_outcome = NULL, abandoned_at_ms = NULL
          WHERE attempt_id = ?`,
      )
      .run(ATTEMPT_ID);
  }

  /** Apply a competing decision change at the launch-claim statement. */
  function beforeLaunchClaim(_db: TestD1, apply: () => void) {
    return (deps: { env: { DB: unknown } }): void => {
      let fired = false;
      const real = deps.env.DB as { prepare: (sql: string) => unknown; batch: (s: unknown[]) => unknown };
      deps.env = {
        ...deps.env,
        DB: {
          prepare: (sql: string) => {
            if (!fired && sql.includes("SET state = 'launched'")) {
              fired = true;
              apply();
            }
            return real.prepare(sql);
          },
          batch: (statements: unknown[]) => real.batch(statements),
        },
      };
    };
  }

  async function electedAfterMeteringFault() {
    const { h, db } = await largeRecheckH();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeAttemptRef(payload, ATTEMPT_ID);
    const { deps } = await makeWorkflowDeps(h, { db });
    deps.background = { waitUntil: () => {} };
    deps.env = { ...deps.env, DB: chargeFailingDb(db) };
    const store = new Map<string, unknown>();
    const dying = deathStep(h, db, store, "launch-runner");
    await runReviewAttemptWorkflow(deps, ref, dying.step, async () => {}).catch(() => undefined);
    dying.restoreInput();
    const cached = store.get("prepare") as { outcome: { kind: string; artifact?: unknown } };
    expect(cached.outcome.kind).toBe("prepared");
    expect(usageCount(db)).toBe(0);
    expect(
      db.raw
        .prepare("SELECT COUNT(*) AS n FROM review_failures WHERE error_code = 'review.metering.unrecorded'")
        .get(),
    ).toEqual({ n: 1 });
    resetKeepingMetering(db);
    return { h, db, ref, cached };
  }

  test("the elected continuation launches once when its configuration still holds", async () => {
    const { h, db, ref, cached } = await electedAfterMeteringFault();

    const { error } = await replayWith(h, db, ref, cached);

    // Intentional RP-only election: the review runs once, uncharged.
    expect(error).toBeNull();
    expect(paidCommandCount(h)).toBe(1);
    expect(usageCount(db)).toBe(0);
    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures WHERE id = ?").get(ATTEMPT_ID),
    ).toEqual({ n: 0 });
  });

  /** Run a competing write AFTER the real launch claim succeeded. */
  function afterLaunchClaim(
    deps: { env: { DB: unknown } },
    apply: () => Promise<void> | void,
  ): void {
    let fired = false;
    const real = deps.env.DB as { prepare: (sql: string) => unknown; batch: (s: unknown[]) => unknown };
    deps.env = {
      ...deps.env,
      DB: {
        prepare: (sql: string) => {
          const statement = real.prepare(sql) as {
            bind: (...values: unknown[]) => {
              run: () => Promise<unknown>;
              first: () => Promise<unknown>;
              all: () => Promise<unknown>;
            };
          };
          if (sql.includes("SET state = 'launched'")) {
            return {
              bind: (...values: unknown[]) => {
                const bound = statement.bind(...values);
                return {
                  run: async () => {
                    const result = await bound.run();
                    if (!fired) {
                      fired = true;
                      await apply();
                    }
                    return result;
                  },
                  first: () => bound.first(),
                  all: () => bound.all(),
                };
              },
            };
          }
          return statement;
        },
        batch: (statements: unknown[]) => real.batch(statements),
      },
    };
  }

  test("a competing rebind AFTER the claim cannot move the launched decision", async () => {
    const { h, db, ref, cached } = await electedAfterMeteringFault();
    const admission = await readInputAdmission(db as never, ATTEMPT_ID);
    const outcome: { rebound?: boolean; chargedAfterClaim?: boolean; error?: string } = {};

    await replayWith(h, db, ref, cached, (deps) => {
      afterLaunchClaim(deps as never, async () => {
        outcome.rebound = await rebindInputAdmission(db as never, {
          attemptId: ATTEMPT_ID,
          priorProviderConfigDigest: admission?.providerConfigDigest ?? null,
          admission: { ...admission!, providerConfigBytes: 1, providerConfigDigest: "b".repeat(64) },
          nowMs: Date.now(),
        });
        // A charge attempt under the ALREADY LAUNCHED decision must refuse too.
        try {
          await chargeUsage(db as never, {
            reviewId: "review-post-claim",
            executionToken: `usage-attempt:${ATTEMPT_ID}`,
            workspaceId: "default",
            occurredAt: new Date().toISOString(),
            month: new Date().toISOString().slice(0, 7),
            level: "default",
            multiplier: 1,
            source: "byok",
            botId: TEST_APP_ID,
            decision: {
              attemptId: ATTEMPT_ID,
              providerConfigDigest: admission?.providerConfigDigest ?? "",
            },
          });
          outcome.chargedAfterClaim = true;
          outcome.error = "none";
        } catch (err) {
          // The decision guard aborts the whole charge batch.
          outcome.chargedAfterClaim = false;
          outcome.error = err instanceof Error ? err.message : String(err);
        }
      });
    });

    // Both stale writes were refused; the elected A ran once, uncharged, on A.
    expect(outcome.rebound).toBe(false);
    expect(outcome.chargedAfterClaim).toBe(false);
    // The ACTUAL decision abort, not an arbitrary exception.
    expect(outcome.error).toMatch(/NOT NULL constraint failed: usage_events\.review_id/);
    expect(paidCommandCount(h)).toBe(1);
    expect(usageCount(db)).toBe(0);
    const binding = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputAdmission.providerConfigDigest') AS digest FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { digest: string | null };
    expect(binding.digest ?? null).toBe(admission?.providerConfigDigest ?? null);
    expect(
      db.raw.prepare("SELECT id FROM review_failures WHERE id = ?").all(ATTEMPT_ID),
    ).toHaveLength(0);
  });

  test("a competing rebind+charge AFTER the claim cannot move the launched decision", async () => {
    const { h, db, ref, cached } = await electedAfterMeteringFault();
    const admission = await readInputAdmission(db as never, ATTEMPT_ID);
    const outcome: { rebound?: boolean; charged?: boolean; error?: string } = {};

    await replayWith(h, db, ref, cached, (deps) => {
      afterLaunchClaim(deps as never, async () => {
        const competitor = { ...admission!, providerConfigBytes: 1, providerConfigDigest: "b".repeat(64) };
        outcome.rebound = await rebindInputAdmission(db as never, {
          attemptId: ATTEMPT_ID,
          priorProviderConfigDigest: admission?.providerConfigDigest ?? null,
          admission: competitor,
          nowMs: Date.now(),
        });
        try {
          await chargeUsage(db as never, {
            reviewId: "review-post-claim-competitor",
            executionToken: `usage-attempt:${ATTEMPT_ID}`,
            workspaceId: "default",
            occurredAt: new Date().toISOString(),
            month: new Date().toISOString().slice(0, 7),
            level: "default",
            multiplier: 1,
            source: "byok",
            botId: TEST_APP_ID,
            decision: { attemptId: ATTEMPT_ID, providerConfigDigest: "b".repeat(64) },
          });
          outcome.charged = true;
          outcome.error = "none";
        } catch (err) {
          outcome.charged = false;
          outcome.error = err instanceof Error ? err.message : String(err);
        }
      });
    });

    expect(outcome.rebound).toBe(false);
    expect(outcome.charged).toBe(false);
    expect(outcome.error).toMatch(/NOT NULL constraint failed: usage_events\.review_id/);
    expect(paidCommandCount(h)).toBe(1);
    expect(usageCount(db)).toBe(0);
    const binding = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputAdmission.providerConfigDigest') AS digest FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { digest: string | null };
    expect(binding.digest ?? null).toBe(admission?.providerConfigDigest ?? null);
  });

  test("a real overflowing competitor never releases the winner's live launch", async () => {
    const { h, db, ref, cached } = await electedAfterMeteringFault();
    const admission = await readInputAdmission(db as never, ATTEMPT_ID);
    const outcome: { settlement?: string; runnerReturned?: boolean; code?: string } = {};

    await replayWith(h, db, ref, cached, (deps) => {
      afterLaunchClaim(deps as never, async () => {
        // A slot the winner's cleanup WOULD release if the competitor settled.
        expect(
          await acquireInflight(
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
              attemptId: ATTEMPT_ID,
              ttlSeconds: 900,
              headSha: SHA,
              now: new Date().toISOString(),
            },
          ),
        ).toEqual({ ok: true });

        // The competitor's REAL overflow classification path.
        const current = (await readInputAdmission(db as never, ATTEMPT_ID)) ?? admission!;
        const providerConfig = await measureProviderConfig(
          { primary: "p".repeat(RUNNER_DOCUMENT_MAX_BYTES) },
          undefined,
        );
        expect(documentFitsTransport(current.bytes, providerConfig.bytes)).toBe(false);
        const binding = configBindingState(current, providerConfig);
        expect(binding).toBe("overflow");
        const err = await resolveUnchargedDecision(
          deps as never,
          ref,
          current,
          providerConfig,
          binding,
          "default",
          SHA,
          "default",
        ).then(
          () => null,
          (thrown: unknown) => thrown,
        );
        expect(err).toBeInstanceOf(ConfigDecisionMovedError);

        // The WORKFLOW's own context (prepared non-null ⇒ runnerReturned true)
        // is overridden by production: this error can only precede the runner.
        const record = phaseFailureRecord(
          {
            phase: "review",
            stage: "pipeline",
            headSha: SHA,
            runnerReturned: true,
            tier: "default",
            budgetMs: 0,
            changedLines: null,
            sendAttemptPublicationId: null,
          },
          err,
        );
        expect(record).not.toBeNull();
        outcome.runnerReturned = record!.runnerReturned;
        outcome.code = failureCodeOf(record!);
        expect(record!.runnerReturned).toBe(false);
        expect(failureCodeOf(record!)).toBe("review.input.decision_moved");

        // Production settlement on the SAME attempt while A is still in flight.
        const settlement = await settleAttemptFailureResult(deps as never, ref, record!, null);
        outcome.settlement = settlement.outcome.kind;
        expect(settlement.outcome.kind).toBe("unknown");

        // The winner's live launch is NOT released, terminalized or cleaned: the
        // paid-unknown guard holds it for the still-running child.
        const held = db.raw
          .prepare(
            "SELECT settled_ms, json_extract(payload_json, '$.attemptObservation') AS observation FROM review_attempt_handoffs WHERE attempt_id = ?",
          )
          .get(ATTEMPT_ID) as { settled_ms: number | null; observation: string | null };
        expect(held.settled_ms).toBeNull();
        expect(held.observation).not.toBeNull();
        expect(JSON.parse(held.observation!)).toMatchObject({ code: "review.input.decision_moved" });
        expect(
          (db.raw.prepare("SELECT state FROM review_launches WHERE attempt_id = ?").get(ATTEMPT_ID) as {
            state: string;
          }).state,
        ).toBe("launched");
        expect(
          db.raw.prepare("SELECT attempt_id FROM review_inflight WHERE attempt_id = ?").all(ATTEMPT_ID),
        ).toHaveLength(1);
        // The competitor's diagnostic never masquerades as the winner's failure row.
        expect(db.raw.prepare("SELECT id FROM review_failures WHERE id = ?").all(ATTEMPT_ID)).toHaveLength(0);
      });
    });

    expect(outcome).toMatchObject({
      settlement: "unknown",
      runnerReturned: false,
      code: "review.input.decision_moved",
    });
    // A completed its one paid run and persisted; the competitor's diagnostic
    // stayed durable beside it.
    expect(
      JSON.parse(
        (db.raw
          .prepare(
            "SELECT json_extract(payload_json, '$.attemptObservation') AS observation FROM review_attempt_handoffs WHERE attempt_id = ?",
          )
          .get(ATTEMPT_ID) as { observation: string }).observation,
      ),
    ).toMatchObject({ code: "review.input.decision_moved" });
    expect(db.raw.prepare("SELECT id FROM review_failures WHERE id = ?").all(ATTEMPT_ID)).toHaveLength(0);
    expect(paidCommandCount(h)).toBe(1);
    expect(usageCount(db)).toBe(0);
    const launch = db.raw
      .prepare("SELECT state FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { state: string };
    expect(launch.state).toBe("persisted");
    // And nothing was published from a refusal pair.
    expect(await readInputRefusal(db as never, ATTEMPT_ID)).toBeNull();
  });

  test("a post-claim overflow refusal cannot land beside the launched runner", async () => {
    const { h, db, ref, cached } = await electedAfterMeteringFault();
    const landed = { carrier: false, event: false };

    await replayWith(h, db, ref, cached, (deps) => {
      afterLaunchClaim(deps as never, async () => {
        const nowMs = Date.now();
        const deliveryKey = deliveryKeyOf(ref.payload);
        // The EXACT composition `recordInputRefusalAtomic` uses.
        await db.batch([
          inputRefusalStatement(db as never, {
            attemptId: ATTEMPT_ID,
            refusal: {
              code: "review.input.oversized",
              headSha: SHA,
              bytes: 2_000_000,
              limit: 1_302_528,
              sections: ["provider_config"],
            },
            nowMs,
            onlyIfUncharged: true,
          }),
          requiredClassifiedEventStatement(
            db as never,
            {
              source: "workflow",
              event: "workflow_review_classified",
              attempt_id: ATTEMPT_ID,
              delivery_key: deliveryKey,
              workflow_instance: ATTEMPT_ID,
              phase: "prepare",
              outcome: "refused",
              error_code: "review.input.oversized",
              data: {
                class: "adoption_input_overflow",
                max_bytes: 1_302_528,
                required_bytes: 2_000_000,
                overflow_sections: ["provider_config"],
              },
            },
            { onlyIfUnchargedToken: `usage-attempt:${ATTEMPT_ID}` },
          ),
        ]);
        landed.carrier = (await readInputRefusal(db as never, ATTEMPT_ID)) !== null;
        landed.event =
          (
            db.raw
              .prepare(
                "SELECT id FROM review_attempt_events WHERE event = 'workflow_review_classified' AND error_code = 'review.input.oversized'",
              )
              .all() as unknown[]
          ).length > 0;
      });
    });

    // The launched decision owns the attempt: neither half of the false
    // no-charge refusal may land, and A's paid run stays valid.
    expect(landed).toEqual({ carrier: false, event: false });
    expect(paidCommandCount(h)).toBe(1);
    expect(usageCount(db)).toBe(0);
    const launch = db.raw
      .prepare("SELECT state FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { state: string };
    expect(launch.state).toBe("persisted");
  });

  test("an elected continuation loses the launch when a competing rebind lands first", async () => {
    const { h, db, ref, cached } = await electedAfterMeteringFault();

    await replayWith(h, db, ref, cached, (deps) => {
      beforeLaunchClaim(db, () => {
        db.raw
          .prepare(
            "UPDATE review_attempt_handoffs SET payload_json = json_set(payload_json, '$.knownInputAdmission.providerConfigDigest', ?) WHERE attempt_id = ?",
          )
          .run("c".repeat(64), ATTEMPT_ID);
      })(deps as never);
    });

    // The stale runner never launches; the durable decision is the competitor's.
    expect(paidCommandCount(h)).toBe(0);
    expect(usageCount(db)).toBe(0);
    const binding = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputAdmission.providerConfigDigest') AS digest FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { digest: string | null };
    expect(binding.digest).toBe("c".repeat(64));
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    // NO durable charge exists, so the neutral wording is used — never
    // "already charged".
    expect(failure?.error_code).toBe("review.input.decision_moved");
    const publicText = FAILURE_SUMMARIES["review.input.decision_moved"];
    // Neutral: a missing OR unverifiable charge, never a zero-charge claim and
    // never the already-charged wording.
    expect(publicText).toContain("No charge for it was recorded");
    expect(publicText).toContain("could not be verified");
    expect(publicText).not.toContain("already charged");
  });

  test("an unreadable charge lookup is classified neutrally, never as a zero charge", async () => {
    const { h, db, ref, cached } = await electedAfterMeteringFault();

    await replayWith(h, db, ref, cached, (deps) => {
      // The ledger cannot be read: payment is UNVERIFIED, not absent.
      const real = deps.env.DB as { prepare: (sql: string) => unknown; batch: (s: unknown[]) => unknown };
      deps.env = {
        ...deps.env,
        DB: {
          prepare: (sql: string) => {
            if (sql.includes("SELECT 1 AS present FROM usage_events WHERE execution_token")) {
              throw new Error("ledger unreadable");
            }
            return real.prepare(sql);
          },
          batch: (statements: unknown[]) => real.batch(statements),
        },
      } as never;
      beforeLaunchClaim(db, () => {
        db.raw
          .prepare(
            "UPDATE review_attempt_handoffs SET payload_json = json_set(payload_json, '$.knownInputAdmission.providerConfigDigest', ?) WHERE attempt_id = ?",
          )
          .run("c".repeat(64), ATTEMPT_ID);
      })(deps as never);
    });

    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.decision_moved");
    // The wording covers "could not be verified"; it never asserts zero charge.
    expect(FAILURE_SUMMARIES["review.input.decision_moved"]).toContain("could not be verified");
    expect(paidCommandCount(h)).toBe(0);
    expect(usageCount(db)).toBe(0);
  });

  test("a CHARGED decision that moves before the claim keeps the charged wording", async () => {
    const { h, db, ref, cached } = await electedAfterMeteringFault();

    await replayWith(h, db, ref, cached, (deps) => {
      beforeLaunchClaim(db, () => {
        db.raw
          .prepare(
            "UPDATE review_attempt_handoffs SET payload_json = json_set(payload_json, '$.knownInputAdmission.providerConfigDigest', ?) WHERE attempt_id = ?",
          )
          .run("c".repeat(64), ATTEMPT_ID);
        db.raw
          .prepare(
            `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
             VALUES ('review-competitor', 1, ?, 'default', ?)`,
          )
          .run(`usage-attempt:${ATTEMPT_ID}`, new Date().toISOString());
      })(deps as never);
    });

    expect(paidCommandCount(h)).toBe(0);
    expect(usageCount(db)).toBe(1);
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.config_changed");
    expect(FAILURE_SUMMARIES["review.input.config_changed"]).toContain("already charged");
  });

  test("an elected continuation loses the launch when a competing charge lands first", async () => {
    const { h, db, ref, cached } = await electedAfterMeteringFault();

    await replayWith(h, db, ref, cached, (deps) => {
      beforeLaunchClaim(db, () => {
        db.raw
          .prepare(
            "UPDATE review_attempt_handoffs SET payload_json = json_set(payload_json, '$.knownInputAdmission.providerConfigDigest', ?) WHERE attempt_id = ?",
          )
          .run("c".repeat(64), ATTEMPT_ID);
        db.raw
          .prepare(
            `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
             VALUES ('review-competitor', 1, ?, 'default', ?)`,
          )
          .run(`usage-attempt:${ATTEMPT_ID}`, new Date().toISOString());
      })(deps as never);
    });

    // The competitor's binding + charge win; the stale runner never executes.
    expect(paidCommandCount(h)).toBe(0);
    expect(usageCount(db)).toBe(1);
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.config_changed");
  });

  test("a cached prepare replay with the ORIGINAL fitting configuration bills once", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();

    const { ran, error } = await replayWith(h, db, ref, cached);

    // Binding `ok` is not proof of payment: the cached replay must still bill.
    expect(error).toBeNull();
    expect(ran).toContain("settle-runner");
    expect(usageCount(db)).toBe(1);
    expect(paidCommandCount(h)).toBe(1);
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure).toBeNull();
  });

  test("a settled handoff blocks the cached replay's charge even with the same binding", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = ? WHERE attempt_id = ?").run(Date.now(), ATTEMPT_ID);

    await replayWith(h, db, ref, cached);

    expect(usageCount(db)).toBe(0);
    expect(paidCommandCount(h)).toBe(0);
  });

  test("the cached overflow refusal carries the RESOLVED head when the event has none", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure({
      head_sha: null,
      triggered_by: "issue_comment",
      comment_id: 99,
    });

    await replayWith(h, db, ref, cached, (deps) => {
      const [key, config] = [...deps.runnerConfigs][0]!;
      deps.runnerConfigs.set(key, { ...config, modelOverrides: { primary: "p".repeat(RUNNER_DOCUMENT_MAX_BYTES) } });
    });

    // The refusal is durable and READABLE (a non-empty resolved head), so a
    // later prepare consumes exactly it instead of re-measuring.
    const refusal = await readInputRefusal(db as never, ATTEMPT_ID);
    expect(refusal).not.toBeNull();
    expect(refusal?.headSha).toBe(SHA);
    expect(usageCount(db)).toBe(0);
    expect(paidCommandCount(h)).toBe(0);
  });

  test("a cached prepare replay bills an uncharged fitting configuration once and rebinds", async () => {
    const { h, db, ref, cached, originalDigest } = await cachedPrepareAfterUsageFailure();

    const { ran, error } = await replayWith(h, db, ref, cached, (deps) => {
      const [key, config] = [...deps.runnerConfigs][0]!;
      deps.runnerConfigs.set(key, { ...config, customProviders: maximalProviders(1) });
    });

    // The cached prepare never re-charged; the review resolves the uncharged
    // decision itself: rebind, bill once through the production path, then run.
    expect(error).toBeNull();
    expect(ran).toContain("settle-runner");
    expect(ran).not.toContain("settle-failure");
    expect(usageCount(db)).toBe(1);
    expect(paidCommandCount(h)).toBe(1);
    const binding = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputAdmission.providerConfigDigest') AS digest FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { digest: string | null };
    expect(binding.digest).not.toBeNull();
    expect(binding.digest).not.toBe(originalDigest);
    const launch = db.raw
      .prepare("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { state: string; result_outcome: string | null };
    expect(launch).toMatchObject({ state: "persisted", result_outcome: "persisted" });
  });

  test("a cached prepare replay records the atomic refusal for an uncharged overflow", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();

    const { ran } = await replayWith(h, db, ref, cached, (deps) => {
      const [key, config] = [...deps.runnerConfigs][0]!;
      deps.runnerConfigs.set(key, { ...config, modelOverrides: { primary: "p".repeat(RUNNER_DOCUMENT_MAX_BYTES) } });
    });

    expect(ran).not.toContain("settle-runner");
    // The existing atomic refusal (carrier + classified event) is written, and
    // nothing is charged or paid.
    const carrier = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputRefusal') AS refusal FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { refusal: string | null };
    expect(carrier.refusal).not.toBeNull();
    const classified = db.raw
      .prepare(
        "SELECT data_json FROM review_attempt_events WHERE event = 'workflow_review_classified' AND error_code = 'review.input.oversized'",
      )
      .all() as Array<{ data_json: string }>;
    expect(classified.length).toBeGreaterThan(0);
    expect(usageCount(db)).toBe(0);
    expect(paidCommandCount(h)).toBe(0);
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.oversized");
    expect(FAILURE_SUMMARIES["review.input.oversized"]).toContain("Nothing was charged");
  });

  test("a settled uncharged decision is never reported as already charged", async () => {
    const { h, db, ref, cached, originalDigest } = await cachedPrepareAfterUsageFailure();
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = ? WHERE attempt_id = ?").run(Date.now(), ATTEMPT_ID);

    const { ran } = await replayWith(h, db, ref, cached, (deps) => {
      const [key, config] = [...deps.runnerConfigs][0]!;
      deps.runnerConfigs.set(key, { ...config, customProviders: maximalProviders(1) });
    });

    // The rebind lost to the SETTLEMENT, not to a charge: the review step
    // refuses without running, and the attempt's own (already durable)
    // settlement owns the public record — no "already charged" claim is made
    // for a decision that was never billed.
    expect(ran).not.toContain("settle-runner");
    expect(ran).toContain("settle-failure");
    const failures = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .all() as Array<{ error_code: string }>;
    expect(failures.some((row) => row.error_code === "review.input.config_changed")).toBe(false);
    expect(failures.some((row) => row.error_code === "review.input.oversized")).toBe(false);
    const binding = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputAdmission.providerConfigDigest') AS digest FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { digest: string | null };
    expect(binding.digest).toBe(originalDigest);
    expect(usageCount(db)).toBe(0);
    expect(paidCommandCount(h)).toBe(0);
  });

  test("a charge that races the refusal lookup wins over the no-charge record", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();
    // The concurrent writer's charge is already durable; the double lies ONCE to
    // the lookup, so the refusal's guarded write is what loses.
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
         VALUES (?, 1, ?, 'default', ?)`,
      )
      .run("review-race", `usage-attempt:${ATTEMPT_ID}`, new Date().toISOString());

    await replayWith(h, db, ref, cached, (deps) => {
      const [key, config] = [...deps.runnerConfigs][0]!;
      deps.runnerConfigs.set(key, { ...config, modelOverrides: { primary: "p".repeat(RUNNER_DOCUMENT_MAX_BYTES) } });
      let lied = false;
      const real = deps.env.DB;
      deps.env = {
        ...deps.env,
        DB: {
          prepare: (sql: string) => {
            const statement = real.prepare(sql);
            if (sql.includes("SELECT 1 AS present FROM usage_events WHERE execution_token")) {
              return {
                bind: (...values: unknown[]) => {
                  const bound = statement.bind(...values);
                  return {
                    first: async () => {
                      if (!lied) {
                        lied = true;
                        return null;
                      }
                      return bound.first();
                    },
                    all: () => bound.all(),
                    run: () => bound.run(),
                  };
                },
              };
            }
            return statement;
          },
          batch: (statements: unknown[]) => real.batch(statements as never),
        } as never,
      };
    });

    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.config_changed");
    const carrier = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputRefusal') AS refusal FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { refusal: string | null };
    expect(carrier.refusal).toBeNull();
    expect(usageCount(db)).toBe(1);
    expect(paidCommandCount(h)).toBe(0);
  });

  test("an admission without a charge is never reported as already charged", async () => {
    const { h, db, ref } = await unchargedAdmission();

    // A DIFFERENT configuration that still fits may now run and be charged: the
    // admission is not evidence of payment, so nothing claims it was.
    const { deps: replayDeps } = await makeWorkflowDeps(h, { db });
    replayDeps.background = { waitUntil: () => {} };
    const [key, config] = [...replayDeps.runnerConfigs][0]!;
    replayDeps.runnerConfigs.set(key, { ...config, customProviders: maximalProviders(1) });
    await runReviewAttemptWorkflow(replayDeps, ref, inlineWorkflowStep(), async () => {});

    expect(paidCommandCount(h)).toBe(1);
    expect(usageCount(db)).toBe(1);
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure).toBeNull();
  });

  test("an uncharged admission whose new configuration cannot fit keeps the no-charge refusal", async () => {
    const { h, db, ref } = await unchargedAdmission();

    const { deps: replayDeps } = await makeWorkflowDeps(h, { db });
    replayDeps.background = { waitUntil: () => {} };
    const [key, config] = [...replayDeps.runnerConfigs][0]!;
    replayDeps.runnerConfigs.set(key, { ...config, modelOverrides: { primary: "p".repeat(RUNNER_DOCUMENT_MAX_BYTES) } });
    await runReviewAttemptWorkflow(replayDeps, ref, inlineWorkflowStep(), async () => {});

    // Never charged, so the classification and text are the pre-charge ones.
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.oversized");
    expect(FAILURE_SUMMARIES["review.input.oversized"]).toContain("Nothing was charged");
    expect(usageCount(db)).toBe(0);
    expect(paidCommandCount(h)).toBe(0);
  });

  /** Apply a competing durable write right AFTER our rebind lands. */
  function afterOurRebind(_db: TestD1, apply: () => void) {
    return (deps: { env: { DB: unknown } }): void => {
      let fired = false;
      const real = deps.env.DB as { prepare: (sql: string) => unknown; batch: (s: unknown[]) => unknown };
      deps.env = {
        ...deps.env,
        DB: {
          prepare: (sql: string) => {
            const statement = real.prepare(sql) as {
              bind: (...values: unknown[]) => {
                run: () => Promise<unknown>;
                first: () => Promise<unknown>;
                all: () => Promise<unknown>;
              };
            };
            if (sql.includes("json_set(payload_json, '$.knownInputAdmission'")) {
              return {
                bind: (...values: unknown[]) => {
                  const bound = statement.bind(...values);
                  return {
                    run: async () => {
                      const result = await bound.run();
                      if (!fired) {
                        fired = true;
                        apply();
                      }
                      return result;
                    },
                    first: () => bound.first(),
                    all: () => bound.all(),
                  };
                },
              };
            }
            return statement;
          },
          batch: (statements: unknown[]) => real.batch(statements),
        },
      };
    };
  }

  function changedConfigDeps(deps: { runnerConfigs: Map<string, unknown> }): void {
    const entries = [...deps.runnerConfigs.entries()] as Array<[string, { customProviders?: unknown }]>;
    const [key, config] = entries[0]!;
    deps.runnerConfigs.set(key, { ...config, customProviders: maximalProviders(1) });
  }

  /** Apply a competing write before OUR usage INSERT is composed into the batch. */
  function beforeOurCharge(_db: TestD1, apply: () => void) {
    return (deps: { env: { DB: unknown } }): void => {
      let fired = false;
      const real = deps.env.DB as { prepare: (sql: string) => unknown; batch: (s: unknown[]) => unknown };
      deps.env = {
        ...deps.env,
        DB: {
          prepare: (sql: string) => {
            if (!fired && sql.includes("INSERT INTO usage_events")) {
              fired = true;
              apply();
            }
            return real.prepare(sql);
          },
          batch: (statements: unknown[]) => real.batch(statements),
        },
      };
    };
  }

  function competitorWins(db: TestD1): void {
    db.raw
      .prepare(
        "UPDATE review_attempt_handoffs SET payload_json = json_set(payload_json, '$.knownInputAdmission.providerConfigDigest', ?) WHERE attempt_id = ?",
      )
      .run("c".repeat(64), ATTEMPT_ID);
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
         VALUES ('review-competitor', 1, ?, 'default', ?)`,
      )
      .run(`usage-attempt:${ATTEMPT_ID}`, new Date().toISOString());
  }

  /** Strip the provider-config binding, as an admission written before it existed. */
  function stripBinding(db: TestD1): void {
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs
            SET payload_json = json_remove(payload_json,
                  '$.knownInputAdmission.providerConfigDigest',
                  '$.knownInputAdmission.providerConfigBytes')
          WHERE attempt_id = ?`,
      )
      .run(ATTEMPT_ID);
  }

  test("an uncharged legacy admission is rebound to the MEASURED configuration before it bills", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();
    stripBinding(db);

    const { error } = await replayWith(h, db, ref, cached);

    expect(error).toBeNull();
    expect(usageCount(db)).toBe(1);
    expect(paidCommandCount(h)).toBe(1);
    const binding = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputAdmission.providerConfigDigest') AS digest, json_extract(payload_json, '$.knownInputAdmission.providerConfigBytes') AS bytes FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { digest: string | null; bytes: number | null };
    expect(binding.digest).not.toBeNull();
    expect(binding.bytes).toEqual(expect.any(Number));
  });

  test("a CHARGED legacy admission cannot prove its configuration and refuses", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();
    stripBinding(db);
    // The attempt WAS charged, but the decision carries no digest to prove the
    // configuration that was billed.
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
         VALUES ('review-charged-legacy', 1, ?, 'default', ?)`,
      )
      .run(`usage-attempt:${ATTEMPT_ID}`, new Date().toISOString());

    await replayWith(h, db, ref, cached, (deps) => {
      changedConfigDeps(deps as never);
    });

    // Never execute a paid step on an unprovable binding, and never rebind after
    // payment.
    expect(paidCommandCount(h)).toBe(0);
    expect(usageCount(db)).toBe(1);
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.config_changed");
    const binding = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputAdmission.providerConfigDigest') AS digest FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { digest: string | null };
    expect(binding.digest).toBeNull();
  });

  test("a charged legacy admission refuses unchanged settings with unverifiability wording", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();
    stripBinding(db);
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
         VALUES ('review-charged-unchanged', 1, ?, 'default', ?)`,
      )
      .run(`usage-attempt:${ATTEMPT_ID}`, new Date().toISOString());

    // UNCHANGED settings: the failure is unverifiability, not a change.
    await replayWith(h, db, ref, cached);

    expect(paidCommandCount(h)).toBe(0);
    expect(usageCount(db)).toBe(1);
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.config_changed");
    // The persisted operator detail is proof-neutral too: it must not assert a
    // change when the only fact is that the binding cannot be verified.
    const persisted = db.raw
      .prepare("SELECT error, message FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error: string; message: string } | null;
    expect(persisted?.error).toContain("could not be verified as the one this input was admitted with");
    expect(persisted?.error).not.toContain("changed since this input was admitted");
    expect(persisted?.message).toBe(FAILURE_SUMMARIES["review.input.config_changed"]);
    const publicText = FAILURE_SUMMARIES["review.input.config_changed"];
    expect(publicText).toContain("could not be verified as the ones it was charged with");
    expect(publicText).toContain("Nothing further was charged");
    expect(publicText).not.toContain("Nothing was charged");
    // No rebind after payment: the binding stays exactly as it was.
    const binding = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputAdmission.providerConfigDigest') AS digest FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { digest: string | null };
    expect(binding.digest).toBeNull();
  });

  test("a stored UNCHARGED legacy admission checks the transport fit before any rebind", async () => {
    const { h, db, ref } = await cachedPrepareAfterUsageFailure();
    stripBinding(db);

    const { deps } = await makeWorkflowDeps(h, { db });
    deps.background = { waitUntil: () => {} };
    const [key, config] = [...deps.runnerConfigs][0]!;
    deps.runnerConfigs.set(key, { ...config, modelOverrides: { primary: "p".repeat(RUNNER_DOCUMENT_MAX_BYTES) } });
    await runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {});

    // The huge configuration is refused PRE-charge with the existing atomic
    // record: no usage row, no paid command, durable carrier.
    const carrier = await readInputRefusal(db as never, ATTEMPT_ID);
    expect(carrier).not.toBeNull();
    expect(usageCount(db)).toBe(0);
    expect(paidCommandCount(h)).toBe(0);
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.oversized");
  });

  test("a legacy admission loses to a competitor that binds and charges first", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();
    stripBinding(db);

    await replayWith(h, db, ref, cached, (deps) => {
      changedConfigDeps(deps as never);
      beforeOurCharge(db, () => competitorWins(db))(deps as never);
    });

    // The competitor's binding and charge win: our runner never executes.
    expect(paidCommandCount(h)).toBe(0);
    expect(usageCount(db)).toBe(1);
    const binding = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputAdmission.providerConfigDigest') AS digest FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { digest: string | null };
    expect(binding.digest).toBe("c".repeat(64));
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.config_changed");
  });

  test("a competitor rebind before the guarded charge is neutral and runs nothing", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();

    await replayWith(h, db, ref, cached, (deps) => {
      changedConfigDeps(deps as never);
      beforeOurCharge(db, () => {
        db.raw
          .prepare(
            "UPDATE review_attempt_handoffs SET payload_json = json_set(payload_json, '$.knownInputAdmission.providerConfigDigest', ?) WHERE attempt_id = ?",
          )
          .run("c".repeat(64), ATTEMPT_ID);
      })(deps as never);
    });

    // The guarded charge lost to a rebind and NO usage row exists: the neutral
    // wording is persisted and nothing runs.
    expect(paidCommandCount(h)).toBe(0);
    expect(usageCount(db)).toBe(0);
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.decision_moved");
    expect(FAILURE_SUMMARIES["review.input.decision_moved"]).toContain("No charge for it was recorded");
  });

  test("a competitor that rebinds AND charges before our guarded insert prevents OUR run", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();
    await replayWith(h, db, ref, cached, (deps) => {
      changedConfigDeps(deps as never);
      beforeOurCharge(db, () => competitorWins(db))(deps as never);
    });

    // The durable decision is C and the charge belongs to it: our B never runs.
    expect(paidCommandCount(h)).toBe(0);
    expect(usageCount(db)).toBe(1);
    const binding = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputAdmission.providerConfigDigest') AS digest FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { digest: string | null };
    expect(binding.digest).toBe("c".repeat(64));
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.config_changed");
  });

  test("the original binding is equally refused when a competitor charges first", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();
    await replayWith(h, db, ref, cached, (deps) => {
      beforeOurCharge(db, () => competitorWins(db))(deps as never);
    });

    expect(paidCommandCount(h)).toBe(0);
    expect(usageCount(db)).toBe(1);
    const failure = db.raw
      .prepare("SELECT error_code FROM review_failures WHERE id = ?")
      .get(ATTEMPT_ID) as { error_code: string } | null;
    expect(failure?.error_code).toBe("review.input.config_changed");
  });

  test("a competing rebind after ours blocks the charge", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();
    await replayWith(h, db, ref, cached, (deps) => {
      changedConfigDeps(deps as never);
      afterOurRebind(db, () => {
        db.raw
          .prepare(
            "UPDATE review_attempt_handoffs SET payload_json = json_set(payload_json, '$.knownInputAdmission.providerConfigDigest', ?) WHERE attempt_id = ?",
          )
          .run("c".repeat(64), ATTEMPT_ID);
      })(deps as never);
    });

    // The competing binding wins: the guarded charge writes no usage row and
    // NOTHING executes against a decision that is no longer ours.
    expect(usageCount(db)).toBe(0);
    expect(paidCommandCount(h)).toBe(0);
    const binding = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputAdmission.providerConfigDigest') AS digest FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { digest: string | null };
    expect(binding.digest).toBe("c".repeat(64));
  });

  test("a settlement after our rebind blocks the charge", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();
    await replayWith(h, db, ref, cached, (deps) => {
      changedConfigDeps(deps as never);
      afterOurRebind(db, () => {
        db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = ? WHERE attempt_id = ?").run(Date.now(), ATTEMPT_ID);
      })(deps as never);
    });

    expect(usageCount(db)).toBe(0);
    expect(paidCommandCount(h)).toBe(0);
    const handoff = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(handoff.settled_ms).toEqual(expect.any(Number));
  });

  test("a no-charge refusal that lands after our rebind blocks the charge", async () => {
    const { h, db, ref, cached } = await cachedPrepareAfterUsageFailure();
    await replayWith(h, db, ref, cached, (deps) => {
      changedConfigDeps(deps as never);
      afterOurRebind(db, () => {
        db.raw
          .prepare(
            `UPDATE review_attempt_handoffs
                SET payload_json = json_set(payload_json, '$.knownInputRefusal', json(?))
              WHERE attempt_id = ?`,
          )
          .run(
            JSON.stringify({
              code: "review.input.oversized",
              headSha: SHA,
              bytes: 2_000_000,
              limit: 1_302_528,
              sections: ["provider_config"],
            }),
            ATTEMPT_ID,
          );
      })(deps as never);
    });

    expect(usageCount(db)).toBe(0);
    expect(paidCommandCount(h)).toBe(0);
    const carrier = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputRefusal') AS refusal FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { refusal: string | null };
    expect(carrier.refusal).not.toBeNull();
  });

  test("a maximal supported configuration is admitted and the paid step runs", async () => {
    const { h, db } = await largeRecheckH();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const { deps } = await makeWorkflowDeps(h, { db });
    deps.background = { waitUntil: () => {} };
    const [key, config] = [...deps.runnerConfigs][0]!;
    const providers = maximalProviders(MAX_CUSTOM_PROVIDER_COUNT);
    // The fixture is a VALID maximal declaration: exactly the supported URL
    // length (no overflow that production validation would have refused) and
    // model ids at their documented bound.
    for (const provider of providers) {
      expect(provider.base_url.length).toBe(MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH);
      expect(isValidCustomProviderBaseUrl(provider.base_url)).toBe(true);
      expect(() => assertCustomProviderModelIds(provider.model_ids)).not.toThrow();
    }
    deps.runnerConfigs.set(key, { ...config, customProviders: providers });

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), inlineWorkflowStep(), async () => {});

    // A configuration at every SUPPORTED bound fits its reserve, is admitted and
    // paid once, and reaches the runner through the actual conversion.
    expect(paidCommandCount(h)).toBe(1);
    const failure = db.raw.prepare("SELECT error_code FROM review_failures WHERE id = ?").get(ATTEMPT_ID);
    expect(failure).toBeNull();
    const document = JSON.parse(h.sandbox.writtenInputJson ?? "{}") as {
      customProviders?: Array<{ provider_id: string; model_ids: string[] }>;
    };
    expect(document.customProviders).toHaveLength(MAX_CUSTOM_PROVIDER_COUNT);
    for (const provider of document.customProviders ?? []) {
      expect(provider.model_ids).toHaveLength(MAX_CUSTOM_PROVIDER_MODEL_IDS);
    }
    // The document is a sandbox FILE, not base64 on the stdin pipe.
    expect(new TextEncoder().encode(h.sandbox.writtenInputJson ?? "").byteLength).toBeLessThanOrEqual(
      RUNNER_DOCUMENT_MAX_BYTES,
    );
    const launch = db.raw
      .prepare("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { state: string; result_outcome: string | null };
    expect(launch).toMatchObject({ state: "persisted", result_outcome: "persisted" });
  });

  test("the 1,050,634-byte recheck runs from D1 with full bodies and a small step result", async () => {
    const { h, db } = await largeRecheckH();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const steps: Array<{ name: string; result: unknown }> = [];
    let storedSnapshot: string | null = null;
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (name: string, a: unknown, b?: unknown) => Promise<unknown>;
    const recording = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        const output = await inner(name, configOrCallback, maybeCallback);
        steps.push({ name, result: output });
        if (name === "prepare") {
          const stored = await readWorkflowInput(h.reviewInputBucket.bucket, db as never, ATTEMPT_ID);
          if (stored.kind === "ok") storedSnapshot = stored.json;
        }
        return output;
      },
    } as unknown as WorkflowStep;
    const { deps } = await makeWorkflowDeps(h, { db });
    deps.background = { waitUntil: () => {} };

    const pinned = pinningStep(h, db, recording);
    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), pinned.step, async () => {});

    const prepare = steps.find((step) => step.name === "prepare")!.result as {
      outcome: { kind: string; artifact?: { attemptId: string; bytes: number; digest: string } };
    };
    expect(prepare.outcome.kind).toBe("prepared");
    const artifact = prepare.outcome.artifact!;
    // The step result is the REFERENCE, far below the step-result bound, while
    // the artifact it names is a full input larger than that bound.
    expect(new TextEncoder().encode(JSON.stringify(prepare)).byteLength).toBeLessThan(64 * 1024);
    expect(new TextEncoder().encode(JSON.stringify(prepare)).byteLength).toBeLessThan(STEP_RESULT_MAX_BYTES);
    expect(artifact.bytes).toBeGreaterThan(STEP_RESULT_MAX_BYTES);
    expect(artifact.bytes).toBeLessThanOrEqual(WORKFLOW_INPUT_MAX_BYTES);
    expect((await readAttemptEvents(db as never, ATTEMPT_ID)).length).toBeLessThanOrEqual(ATTEMPT_MAX_EVENTS);

    const stored = storedSnapshot as string | null;
    if (stored === null) throw new Error("the prepare step stored no artifact");
    expect(new TextEncoder().encode(stored).byteLength).toBe(artifact.bytes);
    // FULL bodies stay in the private R2 snapshot; the descriptor the sandbox
    // receives stays proportional to the chunk count, never the artifact.
    expect(stored).toContain("a".repeat(1024));
    expect(h.sandbox.writtenInputJson).toBeDefined();
    const document = h.sandbox.writtenInputJson!;
    expect(new TextEncoder().encode(document).byteLength).toBeLessThanOrEqual(256 * 1024);
    const descriptor = JSON.parse(document) as { recheck?: unknown; artifact?: { kind?: string } };
    expect(descriptor.recheck).toBeUndefined();
    expect(descriptor.artifact?.kind).toBe("manifest");
    // The summary's presence flags — not a body — decide the runner's side
    // documents, so the new manifest path still produces recheck and report.
    const runnerCommand = h.sandbox.calls.find((call) => call.cmd.includes(RUNNER_PATH))?.cmd ?? "";
    expect(runnerCommand).toContain("--recheck-out");
  });

});

describe("the detached paid step", () => {
  test("a successful attempt runs prepare, launch-runner, wait-runner, settle-runner, generation-fence, collect, publish, cleanup", async () => {
    const h = createConsumerHarness();
    const { deps } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    deps.background = { waitUntil: () => {} };
    const order: string[] = [];
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        order.push(`step:${name}`);
        return inner(name, configOrCallback, maybeCallback);
      },
      waitForEvent: async (name: string) => {
        order.push(`wait:${name}`);
        return { type: "runner-settled", payload: { outcome: "settled", source: "sandbox" } };
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), step, async () => {});

    expect(order.filter((entry) => entry !== "step:attempt-log")).toEqual([
      "step:prepare",
      "step:launch-runner",
      "wait:wait-runner",
      "step:settle-runner",
      "step:generation-fence",
      "step:collect",
      "step:publish",
      "step:cleanup",
    ]);
  });

  test("a waitForEvent timeout still settles through the evidence lane", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        const output = await inner(name, configOrCallback, maybeCallback);
        if (name === "launch-runner") {
          h.sandbox.detachedRuns.clear();
          h.sandbox.observations = [
            {
              state: "exited",
              pid: 4242,
              bootId: "boot-0001",
              startedAt: 1_767_000_000_000,
              exitCode: 0,
              stdoutTail: null,
              stderrTail: null,
              complete: true,
            },
          ];
          h.sandbox.processResult = { content: JSON.stringify(VALID_OUTPUT), flag: "0", exitCode: 0 };
        }
        return output;
      },
      waitForEvent: async () => {
        throw Object.assign(new Error("the runner-settled event timed out"), {
          name: "WorkflowTimeoutError",
        });
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), step, async () => {});
    await Promise.allSettled(pending);

    expect(h.sandbox.observeCalls).toBeGreaterThan(0);
    const launch = db.raw
      .prepare("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { state: string; result_outcome: string | null };
    expect(launch).toEqual({ state: "persisted", result_outcome: "persisted" });
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
  });

  test("a timed-out wait still gives settle-runner the full post-runner reserve", async () => {
    await withFrozenClock(async (clock) => {
      const h = createConsumerHarness();
      const { deps, db } = await makeWorkflowDeps(h);
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
      const pending: Promise<unknown>[] = [];
      deps.background = { waitUntil: (promise) => pending.push(promise) };
      const base = inlineWorkflowStep();
      const inner = base.do.bind(base) as (
        name: string,
        configOrCallback: unknown,
        maybeCallback?: unknown,
      ) => Promise<unknown>;
      const calls: StepCall[] = [];
      const step = {
        ...base,
        do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
          calls.push({ name, config: typeof configOrCallback === "function" ? undefined : configOrCallback });
          return inner(name, configOrCallback, maybeCallback);
        },
        waitForEvent: async () => {
          clock.now += runnerTimeoutMs("default") + attemptPostRunnerReserveMs(null) + 60_000;
          throw Object.assign(new Error("the runner-settled event timed out"), {
            name: "WorkflowTimeoutError",
          });
        },
      } as unknown as WorkflowStep;

      await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), step, async () => {});
      await Promise.allSettled(pending);

      const settle = calls.find((call) => call.name === "settle-runner")?.config as { timeout: number };
      expect(settle.timeout).toBeGreaterThanOrEqual(attemptPostRunnerReserveMs(null));
      const launch = db.raw
        .prepare("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { state: string; result_outcome: string | null };
      expect(launch).toEqual({ state: "persisted", result_outcome: "persisted" });
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
    });
  });

  test("a non-timeout waitForEvent failure propagates without settling or cleanup", async () => {
    const h = createConsumerHarness();
    const { deps } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    deps.background = { waitUntil: () => {} };
    const steps: string[] = [];
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        steps.push(name);
        return inner(name, configOrCallback, maybeCallback);
      },
      waitForEvent: async () => {
        throw Object.assign(new Error("workflow engine connection lost"), {
          name: "WorkflowInternalError",
        });
      },
    } as unknown as WorkflowStep;

    await expect(
      runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), step, async () => {}),
    ).rejects.toThrow("workflow engine connection lost");
    expect(steps).not.toContain("settle-runner");
    expect(steps).not.toContain("settle-failure");
    expect(steps).not.toContain("cleanup");
    const fault = h.logLines.find((line) => line.fields.event === "review_wait_platform_fault");
    expect(fault).toBeDefined();
    expect(fault!.level).toBe("warn");
    expect(fault!.fields.attempt_id).toBe(ATTEMPT_ID);
    expect(String(fault!.fields.error_cause)).toBe(
      "WorkflowInternalError: workflow engine connection lost",
    );
  });

  test("the Coordinator is told runnerLaunched after launch and attemptFinished in finally", async () => {
    const h = createConsumerHarness();
    const { deps } = await makeWorkflowDeps(h);
    const payload = makePayload({ generation: 7 });
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    deps.background = { waitUntil: () => {} };
    const order: string[] = [];
    const launched: unknown[] = [];
    const checked: unknown[] = [];
    const finished: unknown[] = [];
    const coordinator = {
      runnerLaunched: async (args: unknown) => {
        order.push("runnerLaunched");
        launched.push(args);
      },
      isCurrent: async (args: unknown) => {
        order.push("isCurrent");
        checked.push(args);
        return true;
      },
      attemptFinished: async (args: unknown) => {
        order.push("attemptFinished");
        finished.push(args);
      },
    };
    deps.env = {
      ...deps.env,
      PR_COORDINATOR: { idFromName: () => "coordinator-id", get: () => coordinator } as never,
    };
    const ref = makeAttemptRef(payload, ATTEMPT_ID);

    await runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {});

    expect(launched).toEqual([
      {
        attemptId: ATTEMPT_ID,
        generation: 7,
        headSha: SHA,
        startedAtMs: expect.any(Number),
        payload,
        usageWorkspaceId: "default",
      },
    ]);
    expect(checked).toEqual([
      { attemptId: ATTEMPT_ID, generation: 7 },
      { attemptId: ATTEMPT_ID, generation: 7 },
    ]);
    expect(finished).toEqual([{ attemptId: ATTEMPT_ID, generation: 7 }]);
    expect(order).toEqual(["isCurrent", "runnerLaunched", "isCurrent", "attemptFinished"]);
  });
});

describe("the preempted wake path", () => {
  async function preemptFixture(payload = makePayload()) {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    deps.background = { waitUntil: () => {} };
    const claimed = await claimAttempt(db as never, {
      scope: { appId: TEST_APP_ID, installationId: 123, owner: TEST_OWNER, repo: TEST_REPO, prNumber: TEST_PR_NUMBER },
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: "consumer:x",
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 900_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`the test could not create a Check row: ${claimed.kind}`);
    const handle = {
      attemptId: claimed.attempt.identity.attemptId,
      scope: claimed.attempt.identity.scope,
      githubAppId: 424242,
      headSha: SHA,
      lease: claimed.lease,
    };
    const terminalized: Array<{
      publicationId: string | null;
      outcome: string;
      failureDetail?: string;
      supersededByHeadSha?: string | null;
    }> = [];
    deps.checks = {
      begin: async () => handle,
      markInProgress: async () => ({ kind: "settled" as const, promoted: true }),
      terminalize: async (input: {
        publicationId: string | null;
        outcome: string;
        failureDetail?: string;
        supersededByHeadSha?: string | null;
      }) => {
        terminalized.push({
          publicationId: input.publicationId,
          outcome: input.outcome,
          ...(input.failureDetail === undefined ? {} : { failureDetail: input.failureDetail }),
          supersededByHeadSha: input.supersededByHeadSha,
        });
      },
    } as never;
    return { h, deps, db, payload, terminalized };
  }

  test("a preempted runner-settled wake settles as review.superseded.preempted and names the newer head", async () => {
    const { h, deps, db, payload, terminalized } = await preemptFixture();
    const newerSha = "fedcba9876543210fedcba9876543210fedcba98";
    const steps: string[] = [];
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        steps.push(name);
        return inner(name, configOrCallback, maybeCallback);
      },
      waitForEvent: async () => ({
        type: "runner-settled",
        payload: {
          outcome: "preempted",
          reason: "generation",
          supersededBy: { generation: 8, headSha: newerSha },
        },
      }),
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), step, async () => {});

    expect(steps.filter((name) => name !== "attempt-log")).toEqual([
      "prepare",
      "launch-runner",
      "settle-failure",
      "cleanup",
    ]);
    expect(steps).not.toContain("settle-runner");
    expect(steps).not.toContain("collect");
    expect(steps).not.toContain("publish");
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect(failureRows(db)).toMatchObject([
      { id: ATTEMPT_ID, error_code: "review.superseded.preempted", head_sha: SHA },
    ]);
    expect(terminalized).toEqual([
      { publicationId: null, outcome: "preempted", supersededByHeadSha: newerSha },
    ]);
    expect(h.kvPuts.some((put) => put.value === IDEM_SUPERSEDED)).toBe(true);
  });

  test("an exit-143 drain wake that beats the preempted event still settles as preempted with the newer head", async () => {
    const { h, deps, db, payload, terminalized } = await preemptFixture(makePayload({ generation: 7 }));
    h.sandbox.runnerExitCode = 143;
    h.sandbox.runnerStderr = "terminated";
    const newerSha = "fedcba9876543210fedcba9876543210fedcba98";
    const steps: string[] = [];
    const coordinator = {
      runnerLaunched: async () => {},
      isCurrent: async () => true,
      preemptionState: async () => ({
        reason: "generation" as const,
        supersededBy: { generation: 8, headSha: newerSha },
      }),
      attemptFinished: async () => {},
    };
    deps.env = {
      ...deps.env,
      PR_COORDINATOR: { idFromName: () => "coordinator-id", get: () => coordinator } as never,
    };
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        steps.push(name);
        return inner(name, configOrCallback, maybeCallback);
      },
      waitForEvent: async () => {
        expect(
          await settlePreemptedAttempt(
            db as never,
            {
              attemptId: ATTEMPT_ID,
              payload,
              workspaceId: "default",
              tokenUsage: null,
              launchNonce: null,
              mode: "exec-kill",
              code: "review.superseded.preempted",
            },
            Date.now(),
          ),
        ).toEqual({ kind: "settled", usageRows: 0 });
        return {
          type: "runner-settled",
          payload: { outcome: "settled", source: "sandbox", kind: "ran", exitCode: 143 },
        };
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), step, async () => {});

    expect(steps).toContain("settle-runner");
    expect(steps).not.toContain("collect");
    expect(steps).not.toContain("publish");
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect(failureRows(db)).toMatchObject([
      { id: ATTEMPT_ID, error_code: "review.superseded.preempted", head_sha: SHA },
    ]);
    expect(terminalized).toEqual([
      { publicationId: null, outcome: "preempted", supersededByHeadSha: newerSha },
    ]);
    expect(h.kvPuts.some((put) => put.value === IDEM_SUPERSEDED)).toBe(true);
  });

  test("the generation-fence refuses a persisted result once isCurrent answers false", async () => {
    const { h, deps, db, payload, terminalized } = await preemptFixture(makePayload({ generation: 7 }));
    const steps: string[] = [];
    const checked: unknown[] = [];
    let finished = 0;
    let currentCalls = 0;
    const coordinator = {
      runnerLaunched: async () => {},
      isCurrent: async (args: unknown) => {
        checked.push(args);
        currentCalls += 1;
        return currentCalls === 1;
      },
      attemptFinished: async () => {
        finished += 1;
      },
    };
    deps.env = {
      ...deps.env,
      PR_COORDINATOR: { idFromName: () => "coordinator-id", get: () => coordinator } as never,
    };
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        steps.push(name);
        return inner(name, configOrCallback, maybeCallback);
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), step, async () => {});

    expect(steps).toContain("settle-runner");
    expect(steps).toContain("generation-fence");
    expect(steps).not.toContain("collect");
    expect(steps).not.toContain("publish");
    expect(checked).toEqual([
      { attemptId: ATTEMPT_ID, generation: 7 },
      { attemptId: ATTEMPT_ID, generation: 7 },
    ]);
    expect(finished).toBe(1);
    expect(failureRows(db)).toMatchObject([
      { id: ATTEMPT_ID, error_code: "review.superseded.preempted", head_sha: SHA },
    ]);
    expect(terminalized).toEqual([
      { publicationId: null, outcome: "preempted", supersededByHeadSha: null },
    ]);
    const launch = db.raw
      .prepare("SELECT state FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { state: string };
    expect(launch.state).toBe("persisted");
  });

  test("an old generation attempt is refused before the paid runner is launched", async () => {
    const { h, deps, db, payload, terminalized } = await preemptFixture(makePayload({ generation: 7 }));
    const steps: string[] = [];
    const checked: unknown[] = [];
    let launched = 0;
    let finished = 0;
    const coordinator = {
      runnerLaunched: async () => {
        launched += 1;
      },
      isCurrent: async (args: unknown) => {
        checked.push(args);
        return false;
      },
      attemptFinished: async () => {
        finished += 1;
      },
    };
    deps.env = {
      ...deps.env,
      PR_COORDINATOR: { idFromName: () => "coordinator-id", get: () => coordinator } as never,
    };
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        steps.push(name);
        return inner(name, configOrCallback, maybeCallback);
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), step, async () => {});

    expect(steps.filter((name) => name !== "attempt-log")).toEqual([
      "prepare",
      "launch-runner",
      "settle-failure",
      "cleanup",
    ]);
    expect(checked).toEqual([{ attemptId: ATTEMPT_ID, generation: 7 }]);
    expect(launched).toBe(0);
    expect(finished).toBe(1);
    expect(h.sandbox.markedCalls.filter((cmd) => cmd.includes(RUNNER_PATH))).toHaveLength(0);
    expect(h.sandbox.detachedRuns.size).toBe(0);
    expect(failureRows(db)).toMatchObject([
      { id: ATTEMPT_ID, error_code: "review.superseded.preempted", head_sha: SHA },
    ]);
    expect(terminalized).toEqual([
      { publicationId: null, outcome: "preempted", supersededByHeadSha: null },
    ]);
    const launch = db.raw
      .prepare("SELECT state FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { state: string } | undefined;
    expect(launch?.state ?? "none").not.toBe("launched");
    expect(launch?.state ?? "none").not.toBe("persisted");
  });

  test("a current generation passes the pre-launch fence and launches the runner", async () => {
    const { h, deps, payload } = await preemptFixture(makePayload({ generation: 8 }));
    const checked: unknown[] = [];
    const launched: unknown[] = [];
    let finished = 0;
    const coordinator = {
      runnerLaunched: async (args: unknown) => {
        launched.push(args);
      },
      isCurrent: async (args: unknown) => {
        checked.push(args);
        return true;
      },
      attemptFinished: async () => {
        finished += 1;
      },
    };
    deps.env = {
      ...deps.env,
      PR_COORDINATOR: { idFromName: () => "coordinator-id", get: () => coordinator } as never,
    };

    await runReviewAttemptWorkflow(
      deps,
      makeAttemptRef(payload, ATTEMPT_ID),
      inlineWorkflowStep(),
      async () => {},
    );

    expect(checked).toEqual([
      { attemptId: ATTEMPT_ID, generation: 8 },
      { attemptId: ATTEMPT_ID, generation: 8 },
    ]);
    expect(launched).toHaveLength(1);
    expect(launched[0]).toMatchObject({ attemptId: ATTEMPT_ID, generation: 8 });
    expect(finished).toBe(1);
    expect(h.sandbox.markedCalls.filter((cmd) => cmd.includes(RUNNER_PATH))).toHaveLength(1);
  });

  test("a watchdog-stopped attempt re-adopts its Check and terminalizes it as unresponsive", async () => {
    const { deps, db, payload, terminalized } = await preemptFixture();
    const steps: string[] = [];
    const base = inlineWorkflowStep();
    const inner = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        steps.push(name);
        if (name === "settle-failure") deps.checkSettlements.clear();
        return inner(name, configOrCallback, maybeCallback);
      },
      waitForEvent: async () => ({
        type: "runner-settled",
        payload: { outcome: "preempted", reason: "watchdog", supersededBy: null },
      }),
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, makeAttemptRef(payload, ATTEMPT_ID), step, async () => {});

    expect(steps).not.toContain("collect");
    expect(steps).not.toContain("publish");
    expect(failureRows(db)).toMatchObject([
      { id: ATTEMPT_ID, error_code: "review.runner.unresponsive", head_sha: SHA },
    ]);
    expect(terminalized).toEqual([
      {
        publicationId: null,
        outcome: "pre-publication-failure",
        failureDetail: FAILURE_SUMMARIES["review.runner.unresponsive"],
        supersededByHeadSha: undefined,
      },
    ]);
  });
});
