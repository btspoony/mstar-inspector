import { RECONCILE_DEFAULTS } from "../../src/contracts/reconcile-settings";
import {
  LLM_PROXY_ENABLED_KEY,
  LLM_PROXY_POLICY_KEY,
} from "../../src/dashboard/runtime-config-store";
import { DEFAULT_LLM_PROXY_POLICY } from "../../packages/shared/src/llm-proxy-policy";
import { beforeEach, describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

import {
  SHA,
  PRIOR_SHA,
  TEST_APP_ID,
  TEST_KEY,
  TEST_OWNER,
  TEST_PR_NUMBER,
  TEST_REPO,
  VALID_DIFF,
  VALID_OUTPUT,
  createSeededTestD1,
  oversizedDiffReadStdout,
  RUNNER_CMDS,
  registerGitOpsCommands,
  seedOpenTarget,
  seedPriorPublication,
} from "../helpers/consumer-fixtures";
import { testAppPem } from "../helpers/rsa-key";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { createConsumerHarness, failureRows, makePayload } from "../helpers/consumer-harness";
import { FINDING_BODY_MAX } from "../../src/review/schema";
import { REDACTED } from "../../src/pipeline/redact";
import { FAILURE_SUMMARIES } from "../../src/contracts/failure-codes";
import { refundPlatformFaultExecution } from "../../src/store/billing-refund";
import { decideConclusion } from "../../src/pipeline/checks";
import {
  assertCustomProviderModelIds,
  assertCustomProviderModelsMeta,
} from "../../src/dashboard/app-config-store";
import { runnerProviderConfigDocumentBytes } from "../../src/pipeline/review-attempt";
import {
  attemptPostRunnerReserveMs,
  CUSTOM_PROVIDER_MAX_BYTES,
  EXEC_TIMEOUT_GIT_MS,
  PROVIDER_CONFIG_RESERVE_BYTES,
  RUNNER_DOCUMENT_MAX_BYTES,
  STEP_RESULT_MAX_BYTES,
  WORKFLOW_INPUT_MAX_BYTES,
} from "../../src/review-budget";
import { inlineWorkflowStep } from "../helpers/workflow-route";
import { appendAttemptEvents } from "../../src/store/attempt-log-store";
import {
  acquireAttemptEventClock,
  nextAttemptEventMs,
  releaseAttemptEventClock,
} from "../../src/pipeline/sandbox-observer";
import { withFrozenClock } from "../helpers/clock";
import {
  prBodyCommand,
  pullRequestBaseShaCommand,
  repoBaseRulesContentCommand,
  repoBaseRulesSizeCommand,
} from "../../src/pipeline/gitops";
import { createArtifactStore } from "../../src/store/artifact-store";
import { createFailureStore } from "../../src/store/failure-store";
import { createTargetsStore } from "../../src/dashboard/targets-store";
import {
  abandonReviewLaunch,
  claimReviewAttempt,
  claimReviewLaunch,
  freezeAttemptIdentity,
  parseBoundedRead,
  readReviewLaunch,
  recordReviewFailureStatement,
} from "../../src/pipeline/review-attempt";
import * as reviewAttemptModule from "../../src/pipeline/review-attempt";
import { IDEM_SUPERSEDED, kvClaimKey } from "../../src/contracts/idem";
import { PUBLICATION_LEASE_MS, applyPublishedLifecycle, claimDegradedTarget, claimPublication, claimPublicationLease, listLineBatchRecovery, readLineBatchState, recordLineDispatchIntent, recordPublicationProof, readPublication } from "../../src/store/finding-lifecycle";
import {
  claimAdoption,
  advanceAdoption,
  acquireAdoptionFence,
  landAdoptionExpiryFailure,
  releaseAdoptionFence,
  deliveryKeyOf,
  listIncompleteSettlements,
  recordSettlementAttempt,
  listAdoptionSettlements,
  recordInputAdmission,
  readInputAdmission,
  rebindInputAdmission,
  readAttemptHandoff,
  readKnownStopForCheck,
  readRecheckDuty,
  recordRecheckDuty,
  reserveAttemptHandoff,
} from "../../src/store/review-route-store";
import { storeWorkflowInput } from "../../src/store/review-input-store";
import { parseReviewInputManifest } from "../../src/store/review-input-manifest";
import { CHECK_NAME, attachCheckRunId, attemptKey, claimAttempt, claimCheckRecovery, releaseCheckClaim, setCheckCreateState } from "../../src/store/review-checks";
import { acquireInflight } from "../../src/store/inflight-store";
import type { WorkflowStep } from "cloudflare:workers";
import type { ReviewSandbox } from "../../src/pipeline/sandbox";
import { seedTarget, type TestD1 } from "../store/helpers";
import type { D1Like, D1StatementLike } from "../../src/store/types";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import type { Scope } from "../../packages/shared/src/recheck-wire";
import type { Lease } from "../../src/store/finding-lifecycle";
import type { PostOctokit, PostPreparedReviewInput } from "../../src/pipeline/comment";
import type {
  AttemptRef,
  CheckHandle,
  PreparedAttempt,
  ProcessDeps,
} from "../../src/pipeline/review-attempt-execution";

const { phaseFailureRecord } = await import("../../src/pipeline/review-attempt-execution");
const { AttemptUnknownError, attemptMarker, launchReviewRunner, settleReviewRunner } = await import(
  "../../src/pipeline/review-attempt"
);
const {
  adoptStoredResult,
  cleanupAttempt,
  collectAttempt,
  createCheckSettlement,
  errorClassOf,
  internalFailureDetail,
  PhaseTransientError,
  prepareAttempt,
  publishAttempt,
  rearmPublicationForTrigger,
  reviewAttempt,
  settleAttemptFailure,
  settleAttemptFailureResult,
  decodeWorkflowInput,
  admitAttemptInput,
  WORKFLOW_INPUT_VERSION,
  inspectWorkflowInput,
  failureCodeOf,
  WorkflowInputOverflowError,
  settleSkippedRow,
  transientFactsOf,
} = await import("../../src/pipeline/review-attempt-execution");
const { ordinaryFailure, runReviewAttemptWorkflow } = await import("../../src/workflow/review");
const { hydrateAttemptHost, ensureRunnerConfig } = await import("../../src/pipeline/consumer");
const { PublicationAuthorityUnavailable, PublicationDeadlineSpent, postLineCommentsWithOctokit, postPreparedReviewWithOctokit, publicationSendGuard, PreparedSendRejected } = await import(
  "../../src/pipeline/comment"
);
const { openGateSecrets, sealGateSecrets, lastRunnerStage } = await import(
  "../../src/pipeline/review-attempt"
);
const { reconcileReviewLifecycle } = await import("../../src/worker/lifecycle-reconcile");
const { reconcileReviewRoute } = await import("../../src/pipeline/route-reconcile");
const { TERMINAL_FAILURE_TEXT, createCheckLifecycle, createChecksAdapter } = await import("../../src/pipeline/checks");
import type { ChecksOctokit } from "../../src/pipeline/checks";

const TEST_RUNNER_KEY = `${TEST_APP_ID}:${TEST_APP_ID}`; // composite appId:botId — consumer.ts writes it so; both equal this release
const ATTEMPT_ID = "attempt-4b-0001";

/** The adoption snapshot as the stored JSON string, at the platform ceiling. */
function snapshotJson(ref: AttemptRef, prepared: PreparedAttempt): string {
  const inspected = inspectWorkflowInput(ref, prepared, WORKFLOW_INPUT_MAX_BYTES);
  if (inspected.kind !== "ok") {
    throw new Error(`the test prepared attempt has no encodable snapshot (${inspected.kind})`);
  }
  return inspected.json;
}

/** The admission a stored artifact must have: the route verifies it exactly. */
async function recordAdmission(db: TestD1, attemptId: string, headSha: string, json: string): Promise<void> {
  const { sha256Hex } = await import("../../src/pipeline/review-threads");
  await recordInputAdmission(db as never, {
    attemptId,
    admission: {
      code: "review.input.admitted",
      headSha,
      bytes: new TextEncoder().encode(json).byteLength,
      limit: WORKFLOW_INPUT_MAX_BYTES,
      digest: await sha256Hex(json),
    },
    nowMs: Date.now(),
  });
}

const SCOPE: Scope = {
  appId: TEST_APP_ID,
  installationId: 123,
  owner: TEST_OWNER,
  repo: TEST_REPO,
  prNumber: TEST_PR_NUMBER,
};
const LEASE: Lease = { holder: `consumer:${ATTEMPT_ID}`, epoch: 1, untilMs: Date.now() + 60_000 };
const HANDLE: CheckHandle = { attemptId: ATTEMPT_ID, scope: SCOPE, githubAppId: 424242, headSha: SHA, lease: LEASE };

let h = createConsumerHarness();
beforeEach(() => {
  h = createConsumerHarness();
});

/**
 * note: The seeded D1 + this case's doubles, assembled by hand. `share` carries the
 * pieces a RESTART keeps: the same database and the same container, but fresh
 * maps — the host resolves the App again, and nothing in-memory survives.
 *
 * One `deps` is reused across prepare → review → collect ON PURPOSE: it models ONE
 * invocation (the inline route), which is exactly the production shape of the
 * three consecutive phases — the host channel (`runnerConfigs`, the minted token
 * in `credentials`) is that invocation's own memory, and consuming it in a later
 * phase of the SAME invocation is what the module's phase rule allows. Every
 * restart case builds a SECOND deps over the same database instead
 * (`makeDeps({ db })`), so nothing in-memory crosses the boundary there.
 */
/** D1 has one writer; serialize batches so overlapping callers behave as in production. */
function singleWriter(db: TestD1): D1Like {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    prepare: (query) => db.prepare(query),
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

async function makeDeps(
  share?: { db: Awaited<ReturnType<typeof createSeededTestD1>> },
): Promise<{ deps: ProcessDeps; db: Awaited<ReturnType<typeof createSeededTestD1>> }> {
  const db = share?.db ?? (await createSeededTestD1());
  const deps: ProcessDeps = {
    env: await h.makeEnv({ DB: singleWriter(db) as never }),
    store: createArtifactStore(db as never),
    targets: createTargetsStore(db as never),
    failureStore: createFailureStore(db as never),
    appCommenters: new Map(),
    createAppCommenter: () => h.fakeCommenter,
    log: h.testLog,
    getSandbox: h.overrides.getSandbox,
    selectPrHead: async () => null,
    findIncrementBase: async () => null,
    attemptCapMs: 900_000,
    runnerConfigs: new Map(),
    checkSettlements: new Map(),
    credentials: new Map(),
  };
  deps.appCommenters.set(TEST_APP_ID, {
    commenter: h.fakeCommenter,
    fingerprint: "test-fingerprint",
    githubAppId: 424242,
  });
  deps.runnerConfigs.set(TEST_RUNNER_KEY, {
    appCfg: { keys: { opencode: ["sk-test"] }, modelChain: "opencode/deepseek-v4.1-flash" },
    modelOverrides: undefined,
    customProviders: undefined,
  });
  return { deps, db };
}

/**
 * The stored input's exact text: the object the attempt's own pointer names.
 * A row that stores nothing answers `null`.
 */
function storedInputOrNull(db: TestD1, attemptId = ATTEMPT_ID): string | null {
  const row = db.raw
    .prepare("SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE attempt_id = ?")
    .get(attemptId) as { pointer: string | null } | null;
  const held = row?.pointer == null ? undefined : h.reviewInputBucket.objects.get(row.pointer);
  if (held === undefined) return null;
  const text = new TextDecoder().decode(held.bytes);
  // A manifest names chunks; the tests assert on the exact FULL snapshot, so
  // reassemble it from the same fake bucket the store wrote.
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const manifest = parseReviewInputManifest(parsed);
  if (manifest === null) return text;
  const parts = manifest.chunks.map((chunk) => {
    const object = h.reviewInputBucket.objects.get(chunk.key);
    if (object === undefined) throw new Error(`the manifest chunk ${chunk.key} is missing`);
    return object.bytes;
  });
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const assembled = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    assembled.set(part, offset);
    offset += part.byteLength;
  }
  return new TextDecoder().decode(assembled);
}

/** The stored input's exact text, refusing when the attempt stores none. */
function storedInput(db: TestD1, attemptId = ATTEMPT_ID): string {
  const json = storedInputOrNull(db, attemptId);
  if (json === null) throw new Error("the attempt's input is not stored as an object");
  return json;
}

/**
 * Rewrite the stored OBJECT's bytes at its own pointer. That is a store fault —
 * the bytes no longer hash to the address the row names — which is the only way
 * a different body can sit behind an admitted attempt.
 */
function replaceStoredInput(db: TestD1, text: string, attemptId = ATTEMPT_ID): void {
  const row = db.raw
    .prepare("SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE attempt_id = ?")
    .get(attemptId) as { pointer: string | null } | null;
  if (row?.pointer == null) throw new Error("the attempt's input is not stored as an object");
  h.reviewInputBucket.seed(row.pointer, text);
}

function seedChargedConsume(db: TestD1, attemptId: string, amountMicros: number): void {
  const at = new Date().toISOString();
  const reviewId = `refund-review-${attemptId}`;
  const lotId = `lot-charged-${attemptId}`;
  db.raw
    .prepare(
      `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
       VALUES (?, 1, ?, 'default', ?, 10, 'shared', NULL)`,
    )
    .run(reviewId, `refund-fixture-usage-${attemptId}`, at);
  db.raw
    .prepare(
      `INSERT INTO billing_credit_lots (
         id, workspace_id, source, granted_micros, remaining_micros, expires_at,
         sequence, catalog_version_id, source_ref, created_at
       ) VALUES (?, 'default', 'comp', 1000000, 1000000, NULL, 1, NULL, NULL, ?)`,
    )
    .run(lotId, at);
  db.raw
    .prepare(
      `INSERT INTO billing_credit_entries (
         id, workspace_id, lot_id, kind, amount_micros, review_id, seq,
         execution_token, created_at
       ) VALUES (?, 'default', ?, 'consume', ?, ?, 1, ?, ?)`,
    )
    .run(`consume:usage-attempt:${attemptId}:${lotId}`, lotId, -amountMicros, reviewId, `usage-attempt:${attemptId}`, at);
}

function makeRef(payload: ReviewJobPayload): AttemptRef {
  return {
    attemptId: ATTEMPT_ID,
    payload,
    level: "default",
    roundStartedAt: Date.now(),
    budgetStartMs: Date.now(),
    deadlineMs: Date.now() + 900_000,
    githubAppId: 424242,
    usageWorkspaceId: "default",
    usageSource: "byok",
    checkBudgets: null,
    checkClaimSha: null,
    inflight: {
      key: {
        installation_id: 123,
        owner: TEST_OWNER,
        repo: TEST_REPO,
        pr_number: TEST_PR_NUMBER,
        workspace_id: "default",
      },
      attemptId: ATTEMPT_ID,
      ttlSeconds: 900,
    },
    attempts: 1,
  };
}

/** A DB face whose batch containing the review_failures insert rejects. */
function failingFailureRowBatch(base: D1Like): D1Like {
  const failureStatements = new WeakSet<object>();
  const wrap = (sql: string, statement: D1StatementLike): D1StatementLike => {
    const wrapped: D1StatementLike = {
      bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
      first: () => statement.first(),
      all: () => statement.all(),
      run: () => statement.run(),
    };
    if (sql.includes("INSERT INTO review_failures")) failureStatements.add(wrapped as object);
    return wrapped;
  };
  return {
    prepare: (sql: string) => wrap(sql, base.prepare(sql)),
    batch: (statements: D1StatementLike[]) =>
      statements.some((statement) => failureStatements.has(statement as object))
        ? Promise.reject(new Error("injected: no durable failure row"))
        : base.batch(statements),
  };
}

const INSTANCE_DIED = "review workflow instance died mid-step";

/**
 * note: A durable step store — everything a resumed instance owns. A recorded step
 * replays its output instead of re-running, and once the instance reaches
 * `dieAt` it is gone: that step and everything after it never return.
 */
function stepStore(store: Map<string, unknown>, dieAt?: string): WorkflowStep {
  let died = false;
  return {
    do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
      if (store.has(name)) return store.get(name);
      if (died || name === dieAt) {
        died = true;
        throw new Error(INSTANCE_DIED);
      }
      const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
        ctx: unknown,
      ) => Promise<unknown>;
      const output = await callback({ step: { name, count: 1 }, attempt: 1, config: {} });
      store.set(name, output);
      return output;
    },
    sleep: async () => {},
    sleepUntil: async () => {},
    waitForEvent: async (): Promise<never> => {
      throw Object.assign(new Error("the test step store does not wait for events"), { name: "WorkflowTimeoutError" });
    },
  } as unknown as WorkflowStep;
}

describe("createCheckSettlement", () => {
  test("a begin hands back the handle and the terminalize settles the run exactly once", async () => {
    const { deps } = await makeDeps();
    const calls: string[] = [];
    deps.checks = {
      begin: async () => {
        calls.push("begin");
        return HANDLE;
      },
      markInProgress: async () => {
        calls.push("markInProgress");
        return { kind: "settled", promoted: true };
      },
      terminalize: async () => {
        calls.push("terminalize");
      },
      abandonTerminalize: async () => {
        calls.push("abandon");
        return true;
      },
    };
    const settlement = createCheckSettlement({
      deps,
      payload: makePayload(),
      attemptId: ATTEMPT_ID,
      checkBudgets: null,
      deadlineMs: Date.now() + 900_000,
    });

    expect(await settlement.begin(SCOPE, 424242, SHA)).toEqual({ ...HANDLE, reviewAttemptId: ATTEMPT_ID });
    expect(settlement.claimAttempted).toBe(false);
    await settlement.terminalize(null, "skipped", SHA);
    await settlement.terminalize(null, "pre-publication-failure");
    expect(calls).toEqual(["begin", "markInProgress", "terminalize"]);
    expect(settlement.terminalized).toBe(true);
  });

  test("the give-up handoff reaches the abandon seam and reports its answer", async () => {
    const { deps } = await makeDeps();
    let abandoned: { reason: string; outcome: string | undefined } | undefined;
    deps.checks = {
      begin: async () => HANDLE,
      terminalize: async () => {},
      abandonTerminalize: async (input) => {
        abandoned = { reason: input.reason, outcome: input.outcome };
        return true;
      },
    };
    const settlement = createCheckSettlement({
      deps,
      payload: makePayload(),
      attemptId: ATTEMPT_ID,
      checkBudgets: null,
      deadlineMs: Date.now() + 900_000,
    });
    settlement.handle = HANDLE;

    expect(await settlement.abandon(HANDLE, "proof is not durable", { outcome: "publication-unknown" })).toBe(true);
    expect(abandoned).toEqual({ reason: "proof is not durable", outcome: "publication-unknown" });
  });

  /** The give-up lane freezes its category from the outcome the send carried. */
  async function giveUp(
    terminalize: () => Promise<void>,
    checkBudgets: { terminalizeMs: number; updateMs: number; degraded: boolean } | null,
    call: (settlement: ReturnType<typeof createCheckSettlement>) => Promise<unknown> = (settlement) =>
      settlement.terminalize(null, "input-refused"),
  ): Promise<{ outcome?: string; inheritedHeadSha?: string; budgetExhaustion?: unknown } | undefined> {
    const { deps } = await makeDeps();
    let abandoned: { outcome?: string; inheritedHeadSha?: string; budgetExhaustion?: unknown } | undefined;
    deps.checks = {
      begin: async () => HANDLE,
      terminalize,
      abandonTerminalize: async (input) => {
        abandoned = {
          outcome: input.outcome,
          inheritedHeadSha: input.inheritedHeadSha,
          budgetExhaustion: input.budgetExhaustion,
        };
        return true;
      },
    };
    const settlement = createCheckSettlement({
      deps,
      payload: makePayload(),
      attemptId: ATTEMPT_ID,
      checkBudgets,
      deadlineMs: Date.now() + 900_000,
    });
    settlement.handle = HANDLE;
    await call(settlement);
    return abandoned;
  }

  test("a terminalize hook fault hands the refusal outcome to the give-up freeze", async () => {
    expect((await giveUp(async () => { throw new Error("hook exploded"); }, null))?.outcome).toBe("input-refused");
  });

  test("a terminalize budget timeout hands the refusal outcome to the give-up freeze", async () => {
    expect(
      (await giveUp(() => new Promise<void>(() => {}), { terminalizeMs: 5, updateMs: 5, degraded: false }))?.outcome,
    ).toBe("input-refused");
  });

  test("a give-up keeps the inherited head, so an inherited verdict is not downgraded", async () => {
    const inheritedHeadSha = "fedcba9876543210fedcba9876543210fedcba98";
    for (const terminalize of [
      async () => {
        throw new Error("hook exploded");
      },
      () => new Promise<void>(() => {}),
    ]) {
      const abandoned = await giveUp(
        terminalize,
        { terminalizeMs: 5, updateMs: 5, degraded: false },
        (settlement) => settlement.terminalize(null, "skipped", inheritedHeadSha),
      );
      expect(abandoned).toMatchObject({ outcome: "skipped", inheritedHeadSha });
    }
  });
});

describe("prepareAttempt", () => {
  test("an already-reviewed head settles at the dedupe gate, with the checkout's own sha", async () => {
    const { deps } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.kvState.getValue = "done";

    const step = await prepareAttempt(deps, makeRef(payload));

    expect(step).toEqual({ kind: "settled", outcome: { kind: "ok" } });
    expect(h.sandbox.calls.filter((call) => h.sandbox.gitOps.get(call.cmd) === "clone")).toHaveLength(1);
  });

  test("prepare caps getCiStatus at the remaining runner cutoff minus the tail reserve", async () => {
    const { deps } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ciCalls: Array<{ timeoutMs?: number }> = [];
    h.fakeCommenter.getCiStatus = async (input) => {
      ciCalls.push({ timeoutMs: input.timeoutMs });
      return "green";
    };
    const prBody = prBodyCommand(TEST_OWNER, TEST_REPO, TEST_PR_NUMBER);
    const originalRun = h.fakeSandbox.runCommand;

    await withFrozenClock(async (clock) => {
      const ref = makeRef(payload);
      const runnerCutoff = ref.deadlineMs - attemptPostRunnerReserveMs(null);
      h.fakeSandbox.runCommand = async (cmd, opts) => {
        if (cmd === prBody) {
          clock.now = runnerCutoff - 4_000;
          return { stdout: JSON.stringify({ body: "" }), stderr: "", exitCode: 0 };
        }
        return originalRun(cmd, opts);
      };
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      expect(ciCalls).toEqual([{ timeoutMs: 1_500 }]);
      expect(step.prepared.ciStatus).toBe("green");
    });
  });

  test("a CI fetch that burns its timeout still leaves prepare able to anchor the runner budget", async () => {
    const { deps } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const prBody = prBodyCommand(TEST_OWNER, TEST_REPO, TEST_PR_NUMBER);
    const originalRun = h.fakeSandbox.runCommand;
    let ciTimeoutMs = 0;

    await withFrozenClock(async (clock) => {
      h.fakeCommenter.getCiStatus = async (input) => {
        ciTimeoutMs = input.timeoutMs ?? 0;
        clock.now += ciTimeoutMs;
        return "none";
      };
      const ref = makeRef(payload);
      const runnerCutoff = ref.deadlineMs - attemptPostRunnerReserveMs(null);
      h.fakeSandbox.runCommand = async (cmd, opts) => {
        if (cmd === prBody) {
          clock.now = runnerCutoff - 4_000;
          return { stdout: JSON.stringify({ body: "" }), stderr: "", exitCode: 0 };
        }
        return originalRun(cmd, opts);
      };
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      expect(ciTimeoutMs).toBe(1_500);
      expect(step.prepared.ciStatus).toBe("none");
    });
  });

  test("prepare skips getCiStatus once the runner cutoff is spent", async () => {
    const { deps } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    let ciCalled = false;
    h.fakeCommenter.getCiStatus = async () => {
      ciCalled = true;
      return "green";
    };
    const prBody = prBodyCommand(TEST_OWNER, TEST_REPO, TEST_PR_NUMBER);
    const originalRun = h.fakeSandbox.runCommand;

    await withFrozenClock(async (clock) => {
      const ref = makeRef(payload);
      const runnerCutoff = ref.deadlineMs - attemptPostRunnerReserveMs(null);
      h.fakeSandbox.runCommand = async (cmd, opts) => {
        if (cmd === prBody) {
          clock.now = runnerCutoff;
          return { stdout: JSON.stringify({ body: "" }), stderr: "", exitCode: 0 };
        }
        return originalRun(cmd, opts);
      };
      const step = await prepareAttempt(deps, ref);
      expect(step.kind).toBe("failed");
      if (step.kind === "failed") {
        expect(step.failure).toMatchObject({ class: "budget", phase: "prepare", window: "preparation" });
      }
      expect(ciCalled).toBe(false);
    });
  });

  test("the handoff is data: no sandbox, no token, no Set survives a JSON round-trip", async () => {
    const { deps } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const step = await prepareAttempt(deps, makeRef(payload));
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);

    const handoff = step.prepared;
    expect(handoff.headSha).toBe(SHA);
    expect(JSON.parse(JSON.stringify(handoff))).toEqual(handoff);
    expect(handoff).not.toHaveProperty("sandbox");
    expect(handoff).not.toHaveProperty("token");
    expect(Array.isArray(handoff.catalogExcluded)).toBe(true);
  });

  test("reviewPolicy resolves from the reviewed target's workspace, not usageWorkspaceId", async () => {
    const { deps, db } = await makeDeps();
    const now = "2026-01-01T00:00:00.000Z";
    db.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-other', 'ws-other', 'Other', ?)")
      .run(now);
    const insertRules = db.raw.prepare(
      `INSERT INTO workspace_review_rules
         (workspace_id, custom_rules, path_ignore_globs_json, target_branches_json, output_language, updated_by, updated_at)
       VALUES (?, ?, ?, '[]', ?, 'tester', ?)`,
    );
    insertRules.run("default", "default workspace rule", '["default/**"]', "en", now);
    insertRules.run("ws-other", "target workspace rule", '["ignored/**"]', "ja", now);
    seedTarget(db, TEST_APP_ID, {
      id: "target-other-workspace",
      workspaceId: "ws-other",
      repoOwner: TEST_OWNER,
      repoName: TEST_REPO,
    });
    const payload = makePayload({ targetId: "target-other-workspace" });
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    expect(ref.usageWorkspaceId).toBe("default");

    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    expect(step.prepared.reviewPolicy).toEqual({
      customRules: "target workspace rule",
      pathIgnoreGlobs: ["ignored/**"],
      outputLanguage: "ja",
    });
  });

  test("reviewPolicy is omitted when the target row is absent, without falling back to another tenant", async () => {
    const { deps, db } = await makeDeps();
    db.raw
      .prepare(
        `INSERT INTO workspace_review_rules
           (workspace_id, custom_rules, path_ignore_globs_json, target_branches_json, output_language, updated_by, updated_at)
         VALUES ('default', 'default workspace rule', '["default/**"]', '[]', 'en', 'tester', ?)`,
      )
      .run("2026-01-01T00:00:00.000Z");
    const payload = makePayload({ targetId: "missing-target" });
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;

    const step = await prepareAttempt(deps, makeRef(payload));
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    expect(step.prepared.reviewPolicy).toBeUndefined();
    expect(step.prepared.gateFloor).toBeUndefined();
  });

  test("gateFloor resolves from a target override or the inherited workspace default without another query", async () => {
    const { deps, db } = await makeDeps();
    db.raw.prepare("UPDATE workspaces SET check_min_score = 70 WHERE id = 'default'").run();
    db.raw
      .prepare(
        `UPDATE review_targets
            SET follow_workspace_defaults = 1, review_config_override_mask = 0
          WHERE app_id = ?`,
      )
      .run(TEST_APP_ID);
    const inheritedPayload = makePayload();
    registerGitOpsCommands(h.sandbox, inheritedPayload);
    h.sandbox.resolvedSha = SHA;
    const inherited = await prepareAttempt(deps, makeRef(inheritedPayload));
    if (inherited.kind !== "prepared") throw new Error(`prepare did not hand off: ${inherited.kind}`);
    expect(inherited.prepared.gateFloor).toBe(70);

    db.raw
      .prepare(
        `UPDATE review_targets
            SET follow_workspace_defaults = 0, review_config_override_mask = 63, check_min_score = 65
          WHERE app_id = ?`,
      )
      .run(TEST_APP_ID);
    const overridePayload = makePayload();
    registerGitOpsCommands(h.sandbox, overridePayload);
    const overridden = await prepareAttempt(deps, makeRef(overridePayload));
    if (overridden.kind !== "prepared") throw new Error(`prepare did not hand off: ${overridden.kind}`);
    expect(overridden.prepared.gateFloor).toBe(65);
  });

  test("repo-base rules fetched from the PR base SHA merge with the workspace review policy", async () => {
    const { deps, db } = await makeDeps();
    const now = "2026-01-01T00:00:00.000Z";
    db.raw
      .prepare(
        `INSERT INTO workspace_review_rules
           (workspace_id, custom_rules, path_ignore_globs_json, target_branches_json, output_language, updated_by, updated_at)
         VALUES ('default', ?, ?, '[]', ?, 'tester', ?)`,
      )
      .run("workspace rule", '["dist/**"]', "ja", now);
    seedTarget(db, TEST_APP_ID, {
      id: "target-base-rules",
      workspaceId: "default",
      repoOwner: TEST_OWNER,
      repoName: TEST_REPO,
    });
    const payload = makePayload({ targetId: "target-base-rules" });
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const baseSha = "b".repeat(40);
    const baseShaCmd = pullRequestBaseShaCommand(TEST_OWNER, TEST_REPO, TEST_PR_NUMBER);
    const sizeFirst = repoBaseRulesSizeCommand(TEST_OWNER, TEST_REPO, ".mstar-inspector.md", baseSha);
    const sizeSecond = repoBaseRulesSizeCommand(TEST_OWNER, TEST_REPO, ".github/mstar-inspector.md", baseSha);
    const contentSecond = repoBaseRulesContentCommand(TEST_OWNER, TEST_REPO, ".github/mstar-inspector.md", baseSha);
    const originalRun = h.fakeSandbox.runCommand;
    const issued: string[] = [];
    h.fakeSandbox.runCommand = async (cmd, opts) => {
      issued.push(cmd);
      if (cmd === baseShaCmd) return { stdout: `${baseSha}\n`, stderr: "", exitCode: 0 };
      if (cmd === sizeFirst) return { stdout: "\n", stderr: "", exitCode: 0 };
      if (cmd === sizeSecond) return { stdout: "16\n", stderr: "", exitCode: 0 };
      if (cmd === contentSecond) {
        return { stdout: Buffer.from("base rules text\n").toString("base64"), stderr: "", exitCode: 0 };
      }
      return originalRun(cmd, opts);
    };

    const step = await prepareAttempt(deps, makeRef(payload));
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    expect(step.prepared.reviewPolicy).toEqual({
      customRules: "workspace rule",
      pathIgnoreGlobs: ["dist/**"],
      outputLanguage: "ja",
      repoBaseRules: "base rules text",
      repoBaseRulesPath: ".github/mstar-inspector.md",
    });
    expect(issued).toContain(baseShaCmd);
    expect(issued.some((cmd) => cmd.includes(`ref=${baseSha}`))).toBe(true);
    expect(issued.some((cmd) => cmd.includes(`ref=${SHA}`))).toBe(false);
  });

  test("an unknown, non-zero, or timed-out base-SHA stub fails open without altering the review policy", async () => {
    for (const mode of ["unknown", "nonzero", "timeout"] as const) {
      h = createConsumerHarness();
      const { deps, db } = await makeDeps();
      const now = "2026-01-01T00:00:00.000Z";
      db.raw
        .prepare(
          `INSERT INTO workspace_review_rules
             (workspace_id, custom_rules, path_ignore_globs_json, target_branches_json, output_language, updated_by, updated_at)
           VALUES ('default', ?, ?, '[]', ?, 'tester', ?)`,
        )
        .run("workspace rule", '["dist/**"]', "en", now);
      seedTarget(db, TEST_APP_ID, {
        id: "target-base-rules-stub",
        workspaceId: "default",
        repoOwner: TEST_OWNER,
        repoName: TEST_REPO,
      });
      const payload = makePayload({ targetId: "target-base-rules-stub" });
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      const baseShaCmd = pullRequestBaseShaCommand(TEST_OWNER, TEST_REPO, TEST_PR_NUMBER);
      const originalRun = h.fakeSandbox.runCommand;
      const issued: string[] = [];
      if (mode === "nonzero") {
        h.fakeSandbox.runCommand = async (cmd, opts) => {
          issued.push(cmd);
          return cmd === baseShaCmd
            ? { stdout: "", stderr: "gh: Not Found (HTTP 404)", exitCode: 1 }
            : originalRun(cmd, opts);
        };
      } else if (mode === "timeout") {
        h.fakeSandbox.runCommand = async (cmd, opts) => {
          issued.push(cmd);
          if (cmd === baseShaCmd) throw new Error("command timed out");
          return originalRun(cmd, opts);
        };
      } else {
        h.fakeSandbox.runCommand = async (cmd, opts) => {
          issued.push(cmd);
          return originalRun(cmd, opts);
        };
      }

      const step = await prepareAttempt(deps, makeRef(payload));
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      expect(step.prepared.reviewPolicy).toEqual({
        customRules: "workspace rule",
        pathIgnoreGlobs: ["dist/**"],
        outputLanguage: "en",
      });
      expect(step.prepared.reviewPolicy).not.toHaveProperty("repoBaseRules");
      expect(step.prepared.reviewPolicy).not.toHaveProperty("repoBaseRulesPath");
      expect(issued).toContain(baseShaCmd);
    }
  });

  test("repo-base rules fetch runs before the runner anchor and shares one aggregate timeout window", async () => {
    const { deps, db } = await makeDeps();
    seedTarget(db, TEST_APP_ID, {
      id: "target-base-rules-clock",
      workspaceId: "default",
      repoOwner: TEST_OWNER,
      repoName: TEST_REPO,
    });
    const payload = makePayload({ targetId: "target-base-rules-clock" });
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const baseSha = "b".repeat(40);
    const baseShaCmd = pullRequestBaseShaCommand(TEST_OWNER, TEST_REPO, TEST_PR_NUMBER);
    const sizeFirst = repoBaseRulesSizeCommand(TEST_OWNER, TEST_REPO, ".mstar-inspector.md", baseSha);
    const contentFirst = repoBaseRulesContentCommand(TEST_OWNER, TEST_REPO, ".mstar-inspector.md", baseSha);
    const originalRun = h.fakeSandbox.runCommand;
    const issued: Array<{
      cmd: string;
      timeout: number | undefined;
      deadlineEpochMs: number | undefined;
      at: number;
    }> = [];
    await withFrozenClock(async (clock) => {
      const roundStart = clock.now;
      h.fakeSandbox.runCommand = async (cmd, opts) => {
        if (cmd === baseShaCmd || cmd === sizeFirst || cmd === contentFirst) {
          const options = opts as
            | { timeout?: number; deadlineEpochMs?: number }
            | undefined;
          issued.push({
            cmd,
            timeout: options?.timeout,
            deadlineEpochMs: options?.deadlineEpochMs,
            at: clock.now,
          });
        }
        if (cmd === baseShaCmd) {
          clock.now += 30_000;
          return { stdout: `${baseSha}\n`, stderr: "", exitCode: 0 };
        }
        if (cmd === sizeFirst) {
          clock.now += 10_000;
          return { stdout: "12\n", stderr: "", exitCode: 0 };
        }
        if (cmd === contentFirst) {
          return { stdout: Buffer.from("base rules\n").toString("base64"), stderr: "", exitCode: 0 };
        }
        return originalRun(cmd, opts);
      };

      const step = await prepareAttempt(deps, makeRef(payload));
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      expect(issued.map((call) => call.cmd)).toEqual([baseShaCmd, sizeFirst, contentFirst]);
      expect(issued.map((call) => call.timeout)).toEqual([
        EXEC_TIMEOUT_GIT_MS,
        EXEC_TIMEOUT_GIT_MS - 30_000,
        EXEC_TIMEOUT_GIT_MS - 40_000,
      ]);
      const aggregateDeadline = roundStart + EXEC_TIMEOUT_GIT_MS;
      for (const call of issued) {
        expect(call.at + (call.timeout ?? Number.NaN)).toBe(aggregateDeadline);
        expect(call.deadlineEpochMs).toBe(aggregateDeadline);
      }
      expect(step.prepared.reviewPolicy).toMatchObject({
        repoBaseRules: "base rules",
        repoBaseRulesPath: ".mstar-inspector.md",
      });
      expect(step.prepared.runnerDeadlineMs - step.prepared.runnerEffectiveMs).toBe(roundStart + 40_000);
      expect(step.prepared.budget.deadline_ms - step.prepared.budget.effective_ms).toBe(roundStart + 40_000);
    });
  });

  test("repo-base rules fetch stops at the aggregate deadline after one EXEC_TIMEOUT_GIT_MS window", async () => {
    const { deps, db } = await makeDeps();
    seedTarget(db, TEST_APP_ID, {
      id: "target-base-rules-window",
      workspaceId: "default",
      repoOwner: TEST_OWNER,
      repoName: TEST_REPO,
    });
    const payload = makePayload({ targetId: "target-base-rules-window" });
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const baseSha = "b".repeat(40);
    const baseShaCmd = pullRequestBaseShaCommand(TEST_OWNER, TEST_REPO, TEST_PR_NUMBER);
    const sizeFirst = repoBaseRulesSizeCommand(TEST_OWNER, TEST_REPO, ".mstar-inspector.md", baseSha);
    const originalRun = h.fakeSandbox.runCommand;
    const issued: string[] = [];
    await withFrozenClock(async (clock) => {
      const roundStart = clock.now;
      h.fakeSandbox.runCommand = async (cmd, opts) => {
        if (cmd === baseShaCmd) {
          issued.push(cmd);
          clock.now += EXEC_TIMEOUT_GIT_MS + 1;
          return { stdout: `${baseSha}\n`, stderr: "", exitCode: 0 };
        }
        if (cmd === sizeFirst) {
          issued.push(cmd);
          return { stdout: "12\n", stderr: "", exitCode: 0 };
        }
        return originalRun(cmd, opts);
      };

      const step = await prepareAttempt(deps, makeRef(payload));
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      expect(issued).toEqual([baseShaCmd]);
      expect(step.prepared.reviewPolicy).toBeUndefined();
      expect(step.prepared.runnerDeadlineMs - step.prepared.runnerEffectiveMs).toBe(
        roundStart + EXEC_TIMEOUT_GIT_MS + 1,
      );
    });
  });
});

describe("reviewGate derivation and workspace gate defaults", () => {
  async function preparedAttempt(): Promise<{ ref: AttemptRef; prepared: PreparedAttempt }> {
    const { deps } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    return { ref, prepared: step.prepared };
  }

  test("prepareAttempt inherits workspace gate defaults into reviewGate", async () => {
    const { deps, db } = await makeDeps();
    db.raw
      .prepare(
        `UPDATE workspaces SET check_min_score = 70, default_check_pass_verdicts = '["ship it"]' WHERE id = 'default'`,
      )
      .run();
    db.raw
      .prepare(
        `UPDATE review_targets
            SET follow_workspace_defaults = 1, review_config_override_mask = 0
          WHERE app_id = ?`,
      )
      .run(TEST_APP_ID);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const step = await prepareAttempt(deps, makeRef(payload));
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    expect(step.prepared.reviewGate).toEqual({ minScore: 70, passVerdicts: ["ship it"] });
  });

  test("a target gate override wins over the workspace defaults", async () => {
    const { deps, db } = await makeDeps();
    db.raw
      .prepare(
        `UPDATE workspaces SET check_min_score = 70, default_check_pass_verdicts = '["ship it"]' WHERE id = 'default'`,
      )
      .run();
    db.raw
      .prepare(
        `UPDATE review_targets
            SET follow_workspace_defaults = 0, review_config_override_mask = 12,
                check_min_score = 65, check_pass_verdicts = '["ship it","needs fixes"]'
          WHERE app_id = ?`,
      )
      .run(TEST_APP_ID);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const step = await prepareAttempt(deps, makeRef(payload));
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    expect(step.prepared.reviewGate).toEqual({ minScore: 65, passVerdicts: ["ship it", "needs fixes"] });
  });

  test("an unreadable target gate override fails closed to reviewGate null", async () => {
    const { deps, db } = await makeDeps();
    db.raw
      .prepare(
        `UPDATE workspaces SET check_min_score = 70, default_check_pass_verdicts = '["ship it"]' WHERE id = 'default'`,
      )
      .run();
    db.raw
      .prepare(
        `UPDATE review_targets
            SET follow_workspace_defaults = 0, review_config_override_mask = 12,
                check_min_score = 65, check_pass_verdicts = '["not-a-verdict"]'
          WHERE app_id = ?`,
      )
      .run(TEST_APP_ID);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const step = await prepareAttempt(deps, makeRef(payload));
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    expect(step.prepared.reviewGate).toBeNull();
  });

  test("decodeWorkflowInput keeps legacy snapshots without reviewGate, preserves a valid gate, and refuses an invalid one", async () => {
    const { ref, prepared } = await preparedAttempt();
    const expectSnapshot = {
      attemptId: ref.attemptId,
      payload: ref.payload,
      deadlineMs: ref.deadlineMs,
      reviewedHeadSha: prepared.headSha,
    };
    const base = JSON.parse(snapshotJson(ref, prepared)) as { prepared: Record<string, unknown> };

    const legacy = structuredClone(base);
    delete legacy.prepared.reviewGate;
    const legacyDecoded = decodeWorkflowInput(JSON.stringify(legacy), expectSnapshot);
    if (legacyDecoded === null) throw new Error("the legacy snapshot did not decode");
    expect(legacyDecoded.prepared.reviewGate).toBeUndefined();

    const gate = { minScore: 70, passVerdicts: ["ship it"] };
    const valid = structuredClone(base);
    valid.prepared.reviewGate = gate;
    const validDecoded = decodeWorkflowInput(JSON.stringify(valid), expectSnapshot);
    if (validDecoded === null) throw new Error("the gate-bearing snapshot was refused");
    expect(validDecoded.prepared.reviewGate).toEqual(gate);

    const invalid = structuredClone(base);
    invalid.prepared.reviewGate = { minScore: "x", passVerdicts: [] };
    expect(decodeWorkflowInput(JSON.stringify(invalid), expectSnapshot)).toBeNull();
  });

  test("getForExecution reads the workspace gate defaults in one statement", async () => {
    const db = await createSeededTestD1();
    const statements: string[] = [];
    const spy: D1Like = {
      prepare: (query) => {
        statements.push(query);
        return db.prepare(query);
      },
      batch: (batch) => db.batch(batch),
    };
    const row = await createTargetsStore(spy as never).getForExecution(`target-${TEST_APP_ID}`);
    expect(row).not.toBeNull();
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain("default_check_pass_verdicts");
  });
});

describe("the restart round trip", () => {
  test("prepare → review → collect → publish → cleanup runs from persisted records alone", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);

    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));

    const { deps: resumed } = await makeDeps({ db });
    const reviewed = await reviewAttempt(resumed, ref, prepared);
    if (!("state" in reviewed)) throw new Error(`review did not persist: ${reviewed.failure.message}`);
    expect(reviewed.state).toBe("persisted");
    expect((await readReviewLaunch(db as never, ATTEMPT_ID))?.state).toBe("persisted");

    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    const staged = await readPublication(db as never, collected.collected.publicationId);
    expect(staged?.phase).toBe("prepared");
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);

    const { deps: publishing } = await makeDeps({ db });
    const outcome = await publishAttempt(publishing, ref, collected.collected.publicationId);
    expect(outcome).toMatchObject({ outcome: { kind: "ok" } });
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);

    const { deps: cleaning } = await makeDeps({ db });
    expect(await cleanupAttempt(cleaning, ref)).toEqual({ retention: "retained", released: true });
    expect(h.sandbox.destroyCalls).toBe(1);
  });

  test("a restarted publication re-adopts the Check it did not create", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:${ATTEMPT_ID}`,
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
    const handle: CheckHandle = { ...HANDLE, attemptId: claimed.attempt.identity.attemptId };
    const checks = {
      begun: 0,
      terminalized: [] as Array<{ publicationId: string | null; outcome: string }>,
      begin: async () => {
        checks.begun += 1;
        return handle;
      },
      markInProgress: async () => ({ kind: "settled" as const, promoted: true }),
      terminalize: async (input: { publicationId: string | null; outcome: string }) => {
        checks.terminalized.push({ publicationId: input.publicationId, outcome: input.outcome });
      },
    };
    deps.checks = checks;

    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: resumed } = await makeDeps({ db });
    resumed.checks = checks;
    await reviewAttempt(resumed, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    collecting.checks = checks;
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    const begunBeforePublish = checks.begun;

    const { deps: publishing } = await makeDeps({ db });
    publishing.checks = checks;
    expect(await publishAttempt(publishing, ref, collected.collected.publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    expect(checks.begun).toBe(begunBeforePublish + 1);
    expect(checks.terminalized).toEqual([
      { publicationId: collected.collected.publicationId, outcome: "publication-unknown" },
    ]);
  });
});

describe("same-attempt Check resumption after an isolate recycle (spec §7.9a)", () => {
  const OTHER_ATTEMPT_ID = "attempt-4b-other";

  function realLifecycle(db: TestD1, onTerminalUpdate?: (params: { conclusion?: unknown }) => Promise<void>) {
    const octokit = {
      rest: {
        checks: {
          create: async (params: { name: string; head_sha: string; external_id: string }) => {
            return {
              data: {
                id: 4242,
                name: params.name,
                head_sha: params.head_sha,
                external_id: params.external_id,
                status: "queued",
                conclusion: null,
                app: { id: 424242 },
              },
            };
          },
          update: async (params: { conclusion?: unknown; output?: unknown }) => {
            if (params.conclusion !== undefined) await onTerminalUpdate?.(params);
            const row = db.raw
              .prepare("SELECT external_id, head_sha FROM review_checks WHERE check_run_id = ? ORDER BY created_ms DESC LIMIT 1")
              .get(4242) as { external_id: string; head_sha: string } | null;
            return {
              data: {
                id: 4242,
                name: CHECK_NAME,
                head_sha: row?.head_sha ?? SHA,
                external_id: row?.external_id ?? "",
                status: params.conclusion === undefined ? "in_progress" : "completed",
                conclusion: params.conclusion ?? null,
                output: params.output,
                app: { id: 424242 },
              },
            };
          },
          get: async () => {
            throw new Error("no get expected");
          },
          listForRef: async () => {
            throw new Error("no list expected");
          },
        },
      },
    } as ChecksOctokit;
    const adapter = createChecksAdapter({
      db: db as never,
      nowMs: () => Date.now(),
      getOctokit: async () => octokit,
    });
    return createCheckLifecycle({
      db: db as never,
      nowMs: () => Date.now(),
      getAdapter: () => adapter,
      getCheckGate: async () => ({ minScore: 0, passVerdicts: ["ship it"] }),
    });
  }

  async function prepareLiveConsumerCheck() {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify({
      ...VALID_OUTPUT,
      verdict: "ship it",
      tally: {
        verdict: "ship it",
        scorePct: 90,
        tally: { mustFix: 0, shouldFix: 0, nit: 0 },
        chatHeader: "h",
      },
    });
    const ref = { ...makeRef(payload), checkClaimSha: SHA };
    deps.checks = realLifecycle(db);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const handle = deps.checkSettlements.get(ATTEMPT_ID)?.handle ?? null;
    if (handle === null) throw new Error("prepare did not claim its Check");
    return { db, payload, ref, prepared, checkId: handle.attemptId, lease: handle.lease };
  }

  test("a fresh isolate resumes settlement of the SAME attempt inline without check_owed_ms", async () => {
    const { db, ref, prepared, checkId, lease } = await prepareLiveConsumerCheck();
    const claimed = db.raw
      .prepare(
        `SELECT holder, lease_epoch, lease_until_ms, execution_deadline_ms, create_state, check_run_id, desired
           FROM review_checks WHERE id = ?`,
      )
      .get(checkId) as {
      holder: string | null;
      lease_epoch: number;
      lease_until_ms: number | null;
      execution_deadline_ms: number;
      create_state: string;
      check_run_id: number | null;
      desired: string;
    };
    expect(claimed.holder).toBe(`consumer:attempt:${ATTEMPT_ID}`);
    expect(claimed.lease_epoch).toBe(1);
    expect(claimed.lease_until_ms).toBe(ref.deadlineMs);
    expect(claimed.execution_deadline_ms).toBe(ref.deadlineMs);
    expect(claimed.create_state).toBe("known");
    expect(claimed.check_run_id).toBe(4242);
    expect(claimed.desired).toBe("in_progress");

    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);

    const staleWrites: boolean[] = [];
    const publishing = await makeDeps({ db });
    expect(publishing.deps.checkSettlements.size).toBe(0);
    publishing.deps.checks = realLifecycle(db, async () => {
      staleWrites.push(await releaseCheckClaim(db as never, checkId, lease, Date.now()));
    });

    const published = await publishAttempt(publishing.deps, ref, collected.collected.publicationId);
    expect(published).toMatchObject({ outcome: { kind: "ok" } });

    const settled = db.raw
      .prepare(
        `SELECT holder, lease_epoch, lease_until_ms, execution_deadline_ms, desired, observed, terminal_ms
           FROM review_checks WHERE id = ?`,
      )
      .get(checkId) as {
      holder: string | null;
      lease_epoch: number;
      lease_until_ms: number | null;
      execution_deadline_ms: number;
      desired: string;
      observed: string;
      terminal_ms: number | null;
    };
    expect(settled.holder).toBeNull();
    expect(settled.lease_until_ms).toBeNull();
    expect(settled.lease_epoch).toBe(lease.epoch + 1);
    expect(settled.execution_deadline_ms).toBe(ref.deadlineMs);
    expect(settled.desired).toBe("success");
    expect(settled.observed).toBe("success");
    expect(settled.terminal_ms).not.toBeNull();
    expect(staleWrites).toEqual([false]);

    const launch = db.raw
      .prepare("SELECT check_owed_ms FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { check_owed_ms: number | null };
    expect(launch.check_owed_ms).toBeNull();
  });

  test("a DIFFERENT attempt resuming against the active consumer:attempt lease is refused untouched", async () => {
    const { db, payload, ref, checkId, lease } = await prepareLiveConsumerCheck();
    const frozen = db.raw
      .prepare("SELECT attempt_key, attempt_generation FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { attempt_key: string; attempt_generation: number };

    const other = await makeDeps({ db });
    expect(other.deps.checkSettlements.size).toBe(0);
    other.deps.checks = realLifecycle(db);
    const otherSettlement = createCheckSettlement({
      deps: other.deps,
      payload,
      attemptId: OTHER_ATTEMPT_ID,
      checkBudgets: null,
      deadlineMs: ref.deadlineMs,
    });
    expect(
      await otherSettlement.begin(SCOPE, 424242, SHA, {
        key: frozen.attempt_key,
        generation: frozen.attempt_generation,
      }),
    ).toBeNull();

    const row = db.raw
      .prepare("SELECT holder, lease_epoch, lease_until_ms, terminal_ms, desired FROM review_checks WHERE id = ?")
      .get(checkId) as {
      holder: string | null;
      lease_epoch: number;
      lease_until_ms: number | null;
      terminal_ms: number | null;
      desired: string;
    };
    expect(row.holder).toBe(`consumer:attempt:${ATTEMPT_ID}`);
    expect(row.lease_epoch).toBe(lease.epoch);
    expect(row.lease_until_ms).toBe(lease.untilMs);
    expect(row.terminal_ms).toBeNull();
    expect(row.desired).toBe("in_progress");
  });

  test("a resumed step with no frozen attempt identity claims nothing and leaves the lease untouched", async () => {
    const { db, ref, prepared, checkId, lease } = await prepareLiveConsumerCheck();
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);

    db.raw
      .prepare("UPDATE review_launches SET attempt_key = NULL, attempt_generation = NULL WHERE attempt_id = ?")
      .run(ATTEMPT_ID);

    let terminalUpdates = 0;
    const publishing = await makeDeps({ db });
    publishing.deps.checks = realLifecycle(db, async () => {
      terminalUpdates += 1;
    });
    const published = await publishAttempt(publishing.deps, ref, collected.collected.publicationId);
    expect(published).toMatchObject({ outcome: { kind: "ok" } });

    expect(terminalUpdates).toBe(0);
    const row = db.raw
      .prepare("SELECT holder, lease_epoch, lease_until_ms, terminal_ms, desired FROM review_checks WHERE id = ?")
      .get(checkId) as {
      holder: string | null;
      lease_epoch: number;
      lease_until_ms: number | null;
      terminal_ms: number | null;
      desired: string;
    };
    expect(row.holder).toBe(`consumer:attempt:${ATTEMPT_ID}`);
    expect(row.lease_epoch).toBe(lease.epoch);
    expect(row.lease_until_ms).toBe(lease.untilMs);
    expect(row.terminal_ms).toBeNull();
    expect(row.desired).toBe("in_progress");
    const launch = db.raw
      .prepare("SELECT check_owed_ms FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { check_owed_ms: number | null };
    expect(launch.check_owed_ms).toBeNull();
  });
});

describe("§7.9a condition 2 — the no-Check lane's post-apply line batch", () => {
  test("foreground and recovery share one dispatch intent; the batch lands once even after its claim lapses", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);

    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    const publicationId = collected.collected.publicationId;
    const staged = await readPublication(db as never, publicationId);
    expect(staged?.payload.lineIntents).toHaveLength(1);

    const pem = await testAppPem();
    db.raw
      .prepare(`UPDATE github_apps SET private_key_enc = ? WHERE id = ?`)
      .run(
        await createSecretbox(TEST_KEY).encryptSecret(pem, `github_apps.private_key_enc:${TEST_APP_ID}`),
        TEST_APP_ID,
      );
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
         VALUES (?, ?, 123, 'acme', datetime('now'))`,
      )
      .run(`inst-${TEST_APP_ID}-123`, TEST_APP_ID);
    const env = { DB: db as never, DASHBOARD_ENCRYPTION_KEY: TEST_KEY, REVIEW_QUEUE: { send: async () => {} } as never };

    const clock = { now: Date.now(), recoveryCreate: 0, recoveryReads: 0 };
    const batches: unknown[] = [];
    const lineOctokit: PostOctokit = {
      paginate: async () => [],
      rest: {
        issues: {
          listComments: async () => ({ data: [] }),
          updateComment: async () => ({}),
          createComment: async () => ({}),
        },
        pulls: {
          createReview: async (params) => {
            batches.push(params);
            clock.now = Date.now() + PUBLICATION_LEASE_MS + 1;
            const realFetch = globalThis.fetch;
            globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
              const url = String(input);
              const json = (status: number, body: unknown) =>
                new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
              if (url.endsWith("/app")) return json(200, { id: 424242, slug: "acme-inspector" });
              if (url.endsWith("/access_tokens")) {
                return json(200, {
                  token: "ghs_recovery",
                  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
                  repositories: [{ id: 1, name: TEST_REPO }],
                  permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write" },
                  repository_selection: "selected",
                });
              }
              if (url.includes("/pulls/") && url.includes("/reviews")) {
                if (init?.method === "POST") {
                  clock.recoveryCreate += 1;
                  return json(201, { id: 9100 });
                }
                clock.recoveryReads += 1;
                return json(200, []);
              }
              if (url.includes("/issues/") && init?.method === "POST") {
                clock.recoveryCreate += 1;
                return json(201, { id: 9100 });
              }
              return json(200, {});
            }) as unknown as typeof fetch;
            try {
              await reconcileReviewLifecycle(env as never, { log: { warn: () => {}, info: () => {} }, now: () => clock.now });
            } finally {
              globalThis.fetch = realFetch;
            }
            const comments = (params.comments as Array<Record<string, unknown>>).map((comment, index) => ({
              ...comment,
              id: 2001 + index,
            }));
            return { data: { id: 77, comments } };
          },
        },
      },
    };
    h.fakeCommenter.postLineComments = async (input) =>
      postLineCommentsWithOctokit(lineOctokit, input, publicationSendGuard(db as never, () => clock.now, input));

    const { deps: publishing } = await makeDeps({ db });
    expect(await publishAttempt(publishing, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    expect(batches).toHaveLength(1);
    expect(clock.recoveryCreate).toBe(0);
    expect(clock.recoveryReads).toBeGreaterThanOrEqual(1);
    const after = await readLineBatchState(db as never, publicationId);
    expect(after).toEqual({ pending: false, dispatched: true, captures: 1 });
    const captured = db.raw
      .prepare(`SELECT COUNT(*) AS n FROM review_threads WHERE publication_id = ? AND review_id IS NOT NULL`)
      .get(publicationId) as { n: number };
    expect(captured.n).toBe(1);

    expect(
      await recordLineDispatchIntent(db as never, publicationId, "recovery-again", clock.now + PUBLICATION_LEASE_MS * 4),
    ).toBeNull();
  });
});

describe("line-comment send failure classification — deterministic 422 retires, ambiguous stays discovery-only", () => {
  type BatchRow = {
    phase: string;
    holder: string | null;
    lease_until_ms: number | null;
    line_dispatch_ms: number | null;
    line_discovery_attempts: number;
    line_unresolvable_ms: number | null;
    line_unresolvable_reason: string | null;
  };

  function batchRow(db: TestD1, id: string): BatchRow {
    return db.raw
      .prepare(
        `SELECT phase, holder, lease_until_ms, line_dispatch_ms, line_discovery_attempts,
                line_unresolvable_ms, line_unresolvable_reason
           FROM review_publications WHERE id = ?`,
      )
      .get(id) as BatchRow;
  }

  async function collectedLinePublication(): Promise<{ db: TestD1; ref: AttemptRef; publicationId: string }> {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    return { db, ref, publicationId: collected.collected.publicationId };
  }

  function countingReviewer() {
    const seen = { factory: 0, discovered: 0, sent: 0 };
    const reviewer = async () => {
      seen.factory += 1;
      return {
        kind: "ok" as const,
        paused: false,
        botLogin: "acme-inspector[bot]",
        githubAppId: 424242,
        reviewer: {
          planReviewUpsert: async () => {
            throw new Error("planReviewUpsert not expected");
          },
          postPreparedReview: async () => {
            throw new Error("postPreparedReview not expected");
          },
          postPreparedDegraded: async () => {
            throw new Error("postPreparedDegraded not expected");
          },
          postLineComments: async () => {
            seen.sent += 1;
            throw new Error("postLineComments must not be sent a second time");
          },
          recoverLineComments: async () => {
            seen.discovered += 1;
            return { posted: [], ambiguous: [], captured: false, reviewId: null };
          },
          listDiscussion: async () => {
            throw new Error("listDiscussion not expected");
          },
          observePublication: async () => {
            throw new Error("observePublication not expected");
          },
          resolveFindingThread: async () => {
            throw new Error("resolveFindingThread not expected");
          },
        },
      };
    };
    return { seen, reviewer };
  }

  function reconcileEnv(db: TestD1) {
    return { DB: db as never, DASHBOARD_ENCRYPTION_KEY: TEST_KEY, REVIEW_QUEUE: { send: async () => {} } as never };
  }

  test("live HTTP 422: refused, intent released, batch terminally retired, later reconcile does nothing", async () => {
    const { db, ref, publicationId } = await collectedLinePublication();
    h.commenterState.lineCommentsError = Object.assign(new Error("Validation Failed: line could not be resolved"), {
      status: 422,
    });
    const { deps: publishing } = await makeDeps({ db });
    const pending: Promise<unknown>[] = [];
    publishing.background = { waitUntil: (promise) => void pending.push(promise) };
    expect(await publishAttempt(publishing, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });
    await Promise.allSettled(pending);

    const recorded = db.raw
      .prepare(
        "SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'workflow_publication_recorded' ORDER BY id",
      )
      .all(ATTEMPT_ID) as Array<{ data_json: string }>;
    const lineEvents = recorded
      .map((eventRow) => JSON.parse(eventRow.data_json) as Record<string, unknown>)
      .filter((data) => data.surface === "line_comments");
    expect(lineEvents).toContainEqual(
      expect.objectContaining({
        surface: "line_comments",
        outcome: "rejected",
        detail: "refused (HTTP 422 validation rejection); batch terminally retired",
      }),
    );

    const row = batchRow(db, publicationId);
    expect(row.phase).toBe("applied");
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.line_dispatch_ms).toBeNull();
    expect(row.line_unresolvable_ms).not.toBeNull();
    expect(row.line_unresolvable_reason).toBe("refused");
    expect(row.line_discovery_attempts).toBe(1);
    expect(await listLineBatchRecovery(db as never, Date.now() + 1_000_000, 10)).toEqual([]);

    const { seen, reviewer } = countingReviewer();
    await reconcileReviewLifecycle(reconcileEnv(db), {
      log: { warn: () => {}, info: () => {} },
      now: () => Date.now() + PUBLICATION_LEASE_MS + 1_000,
      reviewer,
    });
    expect(seen).toEqual({ factory: 0, discovered: 0, sent: 0 });
    expect(h.commenterCalls.filter((call) => call.op === "line-comments")).toHaveLength(1);
  });

  test("live typed pre-send refusal: refused and intent released without terminal retirement", async () => {
    const { db, ref, publicationId } = await collectedLinePublication();
    h.commenterState.lineCommentsError = new PreparedSendRejected(
      "line-comment batch: the publication lease is no longer held — nothing was sent",
    );
    const { deps: publishing } = await makeDeps({ db });
    expect(await publishAttempt(publishing, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    const row = batchRow(db, publicationId);
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.line_dispatch_ms).toBeNull();
    expect(row.line_unresolvable_ms).toBeNull();
    expect(row.line_unresolvable_reason).toBeNull();
  });

  for (const [label, error] of [
    ["HTTP 500", Object.assign(new Error("Server Error"), { status: 500 })],
    ["network error", new Error("socket hang up")],
    ["timeout", Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })],
    ["HTTP 429", Object.assign(new Error("secondary rate limit"), { status: 429 })],
  ] as const) {
    test(`live ${label}: stays unknown, intent retained, reconcile only discovers and never re-sends`, async () => {
      const { db, ref, publicationId } = await collectedLinePublication();
      h.commenterState.lineCommentsError = error;
      const { deps: publishing } = await makeDeps({ db });
      expect(await publishAttempt(publishing, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });

      const afterPublish = batchRow(db, publicationId);
      expect(afterPublish.line_dispatch_ms).not.toBeNull();
      expect(afterPublish.line_unresolvable_ms).toBeNull();
      expect(afterPublish.line_unresolvable_reason).toBeNull();
      expect(h.commenterCalls.filter((call) => call.op === "line-comments")).toHaveLength(1);

      h.commenterState.lineCommentsError = undefined;
      h.commenterState.lineCommentsResult = { posted: [], ambiguous: [], captured: false, reviewId: null };
      const { seen, reviewer } = countingReviewer();
      await reconcileReviewLifecycle(reconcileEnv(db), {
        log: { warn: () => {}, info: () => {} },
        now: () => Date.now() + PUBLICATION_LEASE_MS + 1_000,
        reviewer,
      });
      expect(seen.discovered).toBe(1);
      expect(seen.sent).toBe(0);
      expect(h.commenterCalls.filter((call) => call.op === "line-comments")).toHaveLength(1);
      const afterReconcile = batchRow(db, publicationId);
      expect(afterReconcile.line_dispatch_ms).toBe(afterPublish.line_dispatch_ms);
      expect(afterReconcile.line_unresolvable_ms).toBeNull();
    });
  }
});

describe("§7.9a condition 1 — only a `prepared` row may be dispatched", () => {
  test("a publication another lane already moved to `sending` is not sent by the foreground", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    const publicationId = collected.collected.publicationId;

    const earlier = await claimPublication(
      db as never,
      publicationId,
      "consumer:earlier",
      Date.now() - PUBLICATION_LEASE_MS - 1,
      "prepared",
    );
    expect(earlier).not.toBeNull();

    const { deps: publishing } = await makeDeps({ db });
    expect(await publishAttempt(publishing, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    const row = db.raw
      .prepare(`SELECT phase, holder FROM review_publications WHERE id = ?`)
      .get(publicationId) as { phase: string; holder: string | null };
    expect(row.phase).toBe("sending");
    expect(row.holder).toBe("consumer:earlier");
  });
});

describe("§7.9a condition 1 — a refused dispatch keeps the publication link", () => {
  test("the refusal links the Check, and a later confirmation concludes from the proof", async () => {
    const { deps, db } = await makeDeps();
    const claimedCheck = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:${ATTEMPT_ID}`,
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimedCheck.kind !== "claimed") throw new Error(`fixture: expected claimed, got ${claimedCheck.kind}`);
    const checkAttemptId = claimedCheck.attempt.identity.attemptId;
    const identity = claimedCheck.attempt.identity;
    expect(await setCheckCreateState(db as never, checkAttemptId, claimedCheck.lease, "sending", undefined, Date.now())).toBe(true);
    expect(await attachCheckRunId(db as never, checkAttemptId, claimedCheck.lease, 4242, Date.now())).toBe(true);
    expect(await releaseCheckClaim(db as never, checkAttemptId, claimedCheck.lease, Date.now())).toBe(true);

    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify({
      ...VALID_OUTPUT,
      verdict: "ship it",
      tally: {
        verdict: "ship it",
        scorePct: 92,
        tally: { mustFix: 0, shouldFix: 0, nit: 0 },
        chatHeader: "h",
      },
    });
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    const publicationId = collected.collected.publicationId;
    const frozen = db.raw
      .prepare(`SELECT attempt_key, generation FROM review_checks WHERE id = ?`)
      .get(checkAttemptId) as { attempt_key: string; generation: number };
    expect(await freezeAttemptIdentity(db as never, ref.attemptId, { key: frozen.attempt_key, generation: frozen.generation })).toBe(true);

    expect(
      await claimPublication(
        db as never,
        publicationId,
        "consumer:earlier",
        Date.now() - PUBLICATION_LEASE_MS - 1,
        "prepared",
      ),
    ).not.toBeNull();

    let now = Date.now();
    let updates = 0;
    let failedTerminal = false;
    const octokit: ChecksOctokit = {
      rest: {
        checks: {
          update: async (params) => {
            updates += 1;
            const terminal = "conclusion" in params ? params.conclusion : undefined;
            if (terminal !== undefined && !failedTerminal) {
              failedTerminal = true;
              throw new Error("checks update unavailable");
            }
            return {
              data: {
                id: 4242,
                name: CHECK_NAME,
                head_sha: identity.headSha,
                external_id: identity.externalId,
                status: "completed",
                conclusion: terminal,
                output: "output" in params ? (params.output as { title?: string; summary?: string }) : undefined,
                app: { id: identity.githubAppId },
              },
            };
          },
          create: async () => {
            throw new Error("no create expected");
          },
          get: async () => {
            throw new Error("no get expected");
          },
          listForRef: async () => {
            throw new Error("no list expected");
          },
        },
      },
    } as ChecksOctokit;
    const adapter = createChecksAdapter({ db, nowMs: () => now, getOctokit: async () => octokit });
    const gate = { minScore: 0, passVerdicts: ["ship it"] };
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => now,
      getAdapter: () => adapter,
      getCheckGate: async () => gate,
    });

    const { deps: publishing } = await makeDeps({ db });
    publishing.checks = lifecycle;
    expect(await publishAttempt(publishing, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    let row = db.raw
      .prepare(`SELECT publication_id, desired, desired_summary, observed, recovery_state, terminal_ms FROM review_checks WHERE id = ?`)
      .get(checkAttemptId) as {
      publication_id: string | null;
      desired: string;
      desired_summary: string | null;
      observed: string;
      recovery_state: string;
      terminal_ms: number | null;
    };
    expect(row.publication_id).toBe(publicationId);
    expect(row.desired).toBe("failure");
    expect(row.desired_summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.terminal_ms).toBeNull();

    const confirmedAt = Date.now();
    const proofLease = await claimPublication(db as never, publicationId, "proof-lane", confirmedAt, "sending");
    if (proofLease === null) throw new Error("fixture: the proof claim was refused");
    const staged = await readPublication(db as never, publicationId);
    if (staged === null) throw new Error("fixture: the staged publication is gone");
    if (staged.payload.artifact !== null) {
      db.raw
        .prepare(`UPDATE review_publications SET payload_json = ? WHERE id = ?`)
        .run(
          JSON.stringify({
            ...staged.payload,
            artifact: {
              ...staged.payload.artifact,
              payload: {
                ...(staged.payload.artifact.payload as Record<string, unknown>),
                tally: {
                  verdict: "ship it",
                  scorePct: 92,
                  tally: { mustFix: 0, shouldFix: 0, nit: 0 },
                  chatHeader: "h",
                },
              },
            },
          }),
          publicationId,
        );
    }
    expect(
      await recordPublicationProof(
        db as never,
        publicationId,
        proofLease,
        {
          publicationId,
          scope: SCOPE,
          headSha: SHA,
          kind: "review",
          round: staged.payload.round,
          commentId: 9001,
          bodySha256: staged.payload.bodySha256,
          confirmedMs: confirmedAt,
        },
        { atMs: confirmedAt },
      ),
    ).toBe(true);
    expect(await applyPublishedLifecycle(db as never, publicationId, proofLease, confirmedAt)).toBe(true);

    now = confirmedAt + 120_000;
    const recoveryLease = await claimCheckRecovery(db as never, checkAttemptId, "recovery-test", now, RECONCILE_DEFAULTS.checkMaxAttempts);
    if (recoveryLease === null) throw new Error("fixture: the recovery claim was refused");
    await lifecycle.terminalize({
      handle: { attemptId: checkAttemptId, scope: SCOPE, githubAppId: 424242, headSha: SHA, lease: recoveryLease },
      publicationId,
      outcome: "publication-unknown",
    });

    row = db.raw
      .prepare(`SELECT publication_id, desired, desired_summary, observed, terminal_ms FROM review_checks WHERE id = ?`)
      .get(checkAttemptId) as {
      publication_id: string | null;
      desired: string;
      desired_summary: string | null;
      observed: string;
      recovery_state: string;
      terminal_ms: number | null;
    };
    expect(row.publication_id).toBe(publicationId);
    expect(row.desired).toBe("success");
    expect(row.desired_summary).not.toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    expect(row.desired_summary).toContain(`Review gate met for ${SHA.slice(0, 7)}`);
    expect(row.observed).toBe(row.desired);
    expect(row.terminal_ms).not.toBeNull();
  });
});

describe("cleanupAttempt", () => {
  test("a settled attempt's input is released even when no teardown can happen", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    await storeWorkflowInput(deps.env.REVIEW_INPUT_BUCKET, db as never, {
      attemptId: ATTEMPT_ID,
      deliveryKey: deliveryKeyOf(payload),
      json: '{"v":1}',
      dueMs: 1,
      nowMs: 1,
      retentionMs: RECONCILE_DEFAULTS.artifactsOrphanRetentionMs,
    });
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 1 WHERE attempt_id = ?").run(ATTEMPT_ID);
    expect(storedInputOrNull(db)).not.toBeNull();
    // A launched row with no persisted result: the teardown concludes nothing.
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null);
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });

    // The input is gone even though the teardown released nothing: its deletion
    // rides the settlement, never the teardown, so a faulted teardown cannot
    // retain private bytes.
    expect(await cleanupAttempt(deps, ref)).toEqual({ retention: "unknown", released: false });
    expect(storedInputOrNull(db)).toBeNull();
  });

  test("a launched row with no persisted result destroys nothing and releases nothing", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null);
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });

    expect(await cleanupAttempt(deps, ref)).toEqual({ retention: "unknown", released: false });
    expect(h.sandbox.destroyCalls).toBe(0);
  });

  test("a concurrent launch wins the race: the CAS loses and the container survives", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null);
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });

    let resolved = 0;
    const guarded = {
      ...deps,
      getSandbox: async (binding: unknown, id: string) => {
        resolved += 1;
        return h.overrides.getSandbox(binding, id);
      },
    };

    expect(await cleanupAttempt(guarded, ref)).toEqual({ retention: "unknown", released: false });
    expect(resolved).toBe(0);
    expect(h.sandbox.destroyCalls).toBe(0);
    expect((await readReviewLaunch(db as never, ATTEMPT_ID))?.state).toBe("launched");
  });

  test("a row another cleanup abandoned is unknown for the second cleanup", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null);
    expect(await abandonReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toBe(true);

    expect((await readReviewLaunch(db as never, ATTEMPT_ID))?.state).toBe("abandoned");
    expect(await cleanupAttempt(deps, ref)).toEqual({ retention: "unknown", released: false });
    expect(h.sandbox.destroyCalls).toBe(0);
  });

  test("no launch row still CLAIMS: absent is no exception", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());

    expect(await cleanupAttempt(deps, ref)).toEqual({ retention: "no-paid-work", released: true });
    expect((await readReviewLaunch(db as never, ATTEMPT_ID))?.state).toBe("abandoned");
    expect(h.sandbox.destroyCalls).toBe(0);
  });

  test("a persisted launch row authorises the teardown with the retained proof", async () => {
    const { deps } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    await reviewAttempt(deps, ref, JSON.parse(JSON.stringify(step.prepared)));

    expect(await cleanupAttempt(deps, ref)).toEqual({ retention: "retained", released: true });
    expect(h.sandbox.destroyCalls).toBe(1);
  });
});

describe("the detached paid runner split", () => {
  function runnerInput(sandbox: ReviewSandbox, db: TestD1) {
    const now = Date.now();
    return {
      deps: { log: h.testLog, env: { DB: db, DASHBOARD_ENCRYPTION_KEY: TEST_KEY } },
      sandbox,
      token: "ghs_sandbox_read",
      level: "default" as const,
      appCfg: { keys: { opencode: ["sk-test"] }, modelChain: "opencode/deepseek-v4.1-flash" },
      fields: {},
      modelOverrides: undefined,
      customProviders: undefined,
      runnerAnchor: {
        kind: "allocated" as const,
        requestedBudgetMs: 600_000,
        effectiveBudgetMs: 600_000,
        execDeadlineMs: now + 600_000,
        limitedBy: "tier-ceiling" as const,
      },
      progress: {
        failureStage: "pipeline" as const,
        secretValues: [] as string[],
        runnerStartedAt: undefined,
        runnerReturned: false,
      },
      attemptId: ATTEMPT_ID,
      deadlineMs: now + 600_000,
      headSha: SHA,
      reconFacts: [] as string[],
      recheckInput: undefined,
      recheckAssignmentMaxBytes: undefined,
      prContext: undefined,
      observedChangedLines: null,
    };
  }

  test("launchReviewRunner opens the paid exec detached and settleReviewRunner completes it from the drained run", async () => {
    const db = await createSeededTestD1();
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null);
    registerGitOpsCommands(h.sandbox, makePayload());
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const sandbox = h.fakeSandbox as unknown as ReviewSandbox;
    const input = runnerInput(sandbox, db);

    const launch = await launchReviewRunner(input);

    expect(launch).toMatchObject({ kind: "launched" });
    expect(h.sandbox.observeCalls).toBe(0);
    const read = await sandbox.takeRun!(attemptMarker(ATTEMPT_ID), ATTEMPT_ID);
    expect(read.kind).toBe("ran");
    if (!("kind" in launch)) throw new Error("the paid exec did not launch");
    const execution = await settleReviewRunner({
      ...input,
      launch,
      read: read.kind === "absent" ? "absent" : read,
    });
    expect(execution.run.exitCode).toBe(0);
    expect(execution.run.stdout).toBe(JSON.stringify(VALID_OUTPUT));
    expect((await readReviewLaunch(db as never, ATTEMPT_ID))?.state).toBe("persisted");
  });

  test("a lost drained run settles through the evidence lane", async () => {
    registerGitOpsCommands(h.sandbox, makePayload());
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const liveDb = await createSeededTestD1();
    await claimReviewAttempt(liveDb as never, ATTEMPT_ID, Date.now(), null);
    const liveSandbox = h.fakeSandbox as unknown as ReviewSandbox;
    const liveInput = runnerInput(liveSandbox, liveDb);
    const liveLaunch = await launchReviewRunner(liveInput);
    if (!("kind" in liveLaunch)) throw new Error("the live paid exec did not launch");
    const liveRead = await liveSandbox.takeRun!(attemptMarker(ATTEMPT_ID), ATTEMPT_ID);
    const live = await settleReviewRunner({
      ...liveInput,
      launch: liveLaunch,
      read: liveRead.kind === "absent" ? "absent" : liveRead,
    });

    const db = await createSeededTestD1();
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null);
    const sandbox = h.fakeSandbox as unknown as ReviewSandbox;
    const input = runnerInput(sandbox, db);
    const launch = await launchReviewRunner(input);
    if (!("kind" in launch)) throw new Error("the recovered paid exec did not launch");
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
    const read = await sandbox.takeRun!(attemptMarker(ATTEMPT_ID), ATTEMPT_ID);
    expect(read).toEqual({ kind: "absent" });

    const recovered = await settleReviewRunner({ ...input, launch, read: "absent" });

    expect(recovered.run.exitCode).toBe(live.run.exitCode);
    expect(recovered.run.stdout).toBe(live.run.stdout);
    expect(recovered.recheck).toEqual(live.recheck);
    expect(recovered.report).toEqual(live.report);
    expect(recovered.appliedProvider).toEqual(live.appliedProvider);
    expect(recovered.observation).toMatchObject({ state: "exited", exitCode: 0 });
    expect((await readReviewLaunch(db as never, ATTEMPT_ID))?.state).toBe("persisted");
  });

  test("an open-time reply-lost defers recovery to settle", async () => {
    const db = await createSeededTestD1();
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null);
    registerGitOpsCommands(h.sandbox, makePayload());
    h.sandbox.runnerError = new Error("the exec's reply was lost");
    const sandbox = h.fakeSandbox as unknown as ReviewSandbox;
    const input = runnerInput(sandbox, db);

    const launch = await launchReviewRunner(input);

    expect(launch).toMatchObject({ kind: "launched" });
    expect(h.sandbox.observeCalls).toBe(0);
    expect(await sandbox.takeRun!(attemptMarker(ATTEMPT_ID), ATTEMPT_ID)).toEqual({ kind: "absent" });
  });
});

describe("runReviewAttemptWorkflow", () => {
  test("the workflow route composes the same five phases end to end", async () => {
    const { deps } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);

    await runReviewAttemptWorkflow(deps, makeRef(payload), inlineWorkflowStep(), async () => {});

    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
    expect(h.sandbox.destroyCalls).toBe(1);
  });
});

describe("the owed Check mark", () => {
  async function seedOwnedCheck(db: Awaited<ReturnType<typeof createSeededTestD1>>) {
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:${ATTEMPT_ID}`,
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
    const row = db.raw
      .prepare("SELECT id, generation, attempt_key FROM review_checks WHERE id = ?")
      .get(claimed.attempt.identity.attemptId) as { id: string; generation: number; attempt_key: string };
    return { row, handle: { ...HANDLE, attemptId: row.id } };
  }

  async function preparedWithIdentity(db: Awaited<ReturnType<typeof createSeededTestD1>>, ref: AttemptRef) {
    const { row, handle } = await seedOwnedCheck(db);
    const { deps } = await makeDeps({ db });
    deps.checks = { begin: async () => handle, terminalize: async () => {} };
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    return { prepared: JSON.parse(JSON.stringify(step.prepared)) as PreparedAttempt, row, handle };
  }

  test("a rival freeze of a different head wins: this attempt settles as skipped", async () => {
    const { db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), { key: "rival-head-key", generation: 1 });
    const { deps } = await makeDeps({ db });
    const { handle } = await seedOwnedCheck(db);
    deps.checks = { begin: async () => handle, terminalize: async () => {} };

    const movedStep = await prepareAttempt(deps, ref);
    expect(movedStep).toMatchObject({ kind: "failed", failure: { class: "moved-head" } });

    const row = db.raw
      .prepare("SELECT attempt_key FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { attempt_key: string };
    expect(row.attempt_key).toBe("rival-head-key");
  });

  test("a moved head records NO failure row and settles as skipped", async () => {
    const { db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), { key: "rival-head-key", generation: 1 });
    const { deps } = await makeDeps({ db });
    const { handle } = await seedOwnedCheck(db);
    deps.checks = { begin: async () => handle, terminalize: async () => {} };

    const successors: ReviewJobPayload[] = [];
    await runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async (successor) => {
      successors.push(successor);
    });
    const failures = db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures").get() as { n: number };
    expect(failures.n).toBe(0);
    const row = db.raw
      .prepare("SELECT attempt_key, state FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { attempt_key: string; state: string };
    expect(row.attempt_key).toBe("rival-head-key");
    expect(row.state).not.toBe("launched");
    expect(successors).toHaveLength(1);
    expect(successors[0]!.head_sha).toBe(SHA);
    expect(successors[0]!.head_at).toBeUndefined();
    expect(successors[0]!.successor_of).toBeString();
    expect(successors[0]!.attachDeliveryId).toMatch(/^successor:/);
    const outbox = db.raw.prepare("SELECT state FROM review_successors").all() as Array<{ state: string }>;
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.state).toBe("delivered");
  });

  test("a same-identity freeze proceeds rather than skipping", async () => {
    const { db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    const { row, handle } = await seedOwnedCheck(db);
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), {
      key: row.attempt_key,
      generation: row.generation,
    });
    const { deps } = await makeDeps({ db });
    deps.checks = { begin: async () => handle, terminalize: async () => {} };

    const step = await prepareAttempt(deps, ref);
    expect(step.kind).toBe("prepared");
    const frozen = db.raw
      .prepare("SELECT attempt_key, attempt_generation FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { attempt_key: string; attempt_generation: number };
    expect(frozen).toEqual({ attempt_key: row.attempt_key, attempt_generation: row.generation });
  });

  test("a refused initial claim still freezes the identity the publication owes against", async () => {
    const { db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = { ...makeRef(payload), checkClaimSha: SHA };
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: "consumer:original",
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error("seed failed");
    const held = db.raw
      .prepare("SELECT id, generation, attempt_key FROM review_checks WHERE id = ?")
      .get(claimed.attempt.identity.attemptId) as { id: string; generation: number; attempt_key: string };

    const preparing = await makeDeps({ db });
    preparing.deps.checks = { begin: async () => null, terminalize: async () => {} };
    const step = await prepareAttempt(preparing.deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const frozen = db.raw
      .prepare("SELECT attempt_key, attempt_generation FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { attempt_key: string; attempt_generation: number };
    expect(frozen).toEqual({ attempt_key: held.attempt_key, attempt_generation: held.generation });

    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    const publishing = await makeDeps({ db });
    publishing.deps.checks = { begin: async () => null, terminalize: async () => {} };
    expect(await publishAttempt(publishing.deps, ref, collected.collected.publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    const launch = db.raw
      .prepare("SELECT check_owed_ms, check_key, check_generation FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as {
      check_owed_ms: number | null;
      check_key: string | null;
      check_generation: number | null;
    };
    expect(launch.check_key).toBe(held.attempt_key);
    expect(launch.check_generation).toBe(held.generation);
    expect(launch.check_owed_ms).not.toBeNull();
  });

  test("a handle-less publisher still records the obligation, from the frozen identity", async () => {
    const { db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const { prepared, row } = await preparedWithIdentity(db, ref);
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);

    const publishing = await makeDeps({ db });
    publishing.deps.checks = { begin: async () => null, terminalize: async () => {} };
    expect(await publishAttempt(publishing.deps, ref, collected.collected.publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    const launch = db.raw
      .prepare("SELECT check_owed_ms, check_key, check_generation FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as {
      check_owed_ms: number | null;
      check_key: string | null;
      check_generation: number | null;
    };
    expect(launch.check_key).toBe(row.attempt_key);
    expect(launch.check_generation).toBe(row.generation);
    expect(launch.check_owed_ms).toBeGreaterThan(Date.now());
    expect((await readPublication(db as never, collected.collected.publicationId))?.proof).not.toBeNull();
  });

  test("a no-settlement publisher releases its own live consumer lease once the create is known", async () => {
    const { db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const { prepared, row } = await preparedWithIdentity(db, ref);
    db.raw
      .prepare(
        "UPDATE review_checks SET holder = ?, create_state = 'known', check_run_id = 4242, desired = 'in_progress', lease_until_ms = ? WHERE id = ?",
      )
      .run(`consumer:attempt:${ATTEMPT_ID}`, Date.now() + 600_000, row.id);
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);

    const publishing = await makeDeps({ db });
    publishing.deps.checks = { begin: async () => null, terminalize: async () => {} };
    expect(await publishAttempt(publishing.deps, ref, collected.collected.publicationId)).toMatchObject({
      outcome: { kind: "ok" },
    });

    const check = db.raw
      .prepare(
        "SELECT holder, lease_until_ms, desired, check_run_id, create_state, terminal_ms FROM review_checks WHERE id = ?",
      )
      .get(row.id) as {
      holder: string | null;
      lease_until_ms: number | null;
      desired: string;
      check_run_id: number | null;
      create_state: string;
      terminal_ms: number | null;
    };
    expect(check.holder).toBeNull();
    expect(check.lease_until_ms).toBeNull();
    expect(check.desired).toBe("in_progress");
    expect(check.check_run_id).toBe(4242);
    expect(check.create_state).toBe("known");
    expect(check.terminal_ms).toBeNull();
    const launch = db.raw
      .prepare("SELECT check_owed_ms FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { check_owed_ms: number | null };
    expect(launch.check_owed_ms).not.toBeNull();
  });

  test("the mark uses the ROW's frozen identity, never a recomputation", async () => {
    const { db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const { prepared, row } = await preparedWithIdentity(db, ref);
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);

    db.raw.prepare("UPDATE review_checks SET attempt_key = 'frozen-by-hand' WHERE id = ?").run(row.id);
    db.raw.prepare("UPDATE review_launches SET attempt_key = 'frozen-by-hand' WHERE attempt_id = ?").run(ATTEMPT_ID);

    const publishing = await makeDeps({ db });
    publishing.deps.checks = { begin: async () => null, terminalize: async () => {} };
    expect(await publishAttempt(publishing.deps, ref, collected.collected.publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    const launch = db.raw
      .prepare("SELECT check_owed_ms, check_key FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { check_owed_ms: number | null; check_key: string | null };
    expect(launch.check_key).toBe("frozen-by-hand");
    expect(launch.check_owed_ms).not.toBeNull();
  });

  test("an adopted Check that stays open records the frozen identity", async () => {
    const { db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const { prepared, row, handle } = await preparedWithIdentity(db, ref);
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);

    const publishing = await makeDeps({ db });
    publishing.deps.checks = { begin: async () => handle, terminalize: async () => {} };
    expect(await publishAttempt(publishing.deps, ref, collected.collected.publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    const launch = db.raw
      .prepare("SELECT check_owed_ms, check_generation FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { check_owed_ms: number | null; check_generation: number | null };
    expect(launch.check_generation).toBe(row.generation);
    expect(launch.check_owed_ms).toBeGreaterThan(Date.now());
    expect(h.logLines.some((line) => line.fields.event === "check_settlement_owed")).toBe(true);
  });
});

describe("a first publication past the frozen instant", () => {
  test("publish refuses at/after the deadline, before the journal is claimed or anything is sent", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);

    const { deps: publishing } = await makeDeps({ db });
    const late = { ...ref, deadlineMs: Date.now() - 1 };
    // A budget stop is TERMINAL, so it crosses the step boundary as a record.
    expect(await publishAttempt(publishing, late, collected.collected.publicationId)).toMatchObject({
      kind: "failed",
      failure: { class: "budget", window: "runner", phase: "publish" },
    });

    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect((await readPublication(db as never, collected.collected.publicationId))?.phase).toBe("prepared");
  });

  test("a first send carries the frozen instant into the adapter, which enforces it at the mutation", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);

    const { deps: publishing } = await makeDeps({ db });
    expect(await publishAttempt(publishing, ref, collected.collected.publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    const send = h.commenterCalls.find((call) => call.op === "post-prepared");
    expect((send?.args as { notAfterMs?: number } | undefined)?.notAfterMs).toBe(ref.deadlineMs);
  });

  test("the degraded notice carries the same instant", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = "not a verdict";
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    expect(await collectAttempt(collecting, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "degraded" } });

    const send = h.commenterCalls.find((call) => call.op === "post-prepared-degraded");
    expect((send?.args as { notAfterMs?: number } | undefined)?.notAfterMs).toBe(ref.deadlineMs);
  });

  test("a degraded UPDATE is not staged while its target is held by a cleanup", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = "not a verdict";
    h.fakeCommenter.planDegradedUpsert = async () => ({ action: "update", commentId: 7001, round: 2 });
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);

    const held = await claimDegradedTarget(db as never, {
      scope: SCOPE,
      commentId: 7001,
      holder: "cleanup:123:7001",
      nowMs: Date.now(),
    });
    expect(held).not.toBeNull();

    const { deps: collecting } = await makeDeps({ db });
    expect(await collectAttempt(collecting, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "degraded" } });
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared-degraded")).toHaveLength(0);
    const staged = db.raw.prepare(`SELECT COUNT(*) AS n FROM review_publications WHERE kind = 'degraded'`).get() as { n: number };
    expect(staged.n).toBe(0);
  });

  test("a recovery-owned attempt yields on target contention without Check, publication or KV writes", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = "not a verdict";
    h.fakeCommenter.planDegradedUpsert = async () => ({ action: "update", commentId: 7001, round: 2 });
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);

    // A recovery pass owns this attempt's settlement.
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(ref.payload),
      attemptId: ref.attemptId,
      payload: ref.payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const ownedAt = Date.now();
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = ?, settle_attempt_ms = ? WHERE attempt_id = ?")
      .run(ownedAt, ownedAt, ref.attemptId);

    const held = await claimDegradedTarget(db as never, {
      scope: SCOPE,
      commentId: 7001,
      holder: "cleanup:123:7001",
      nowMs: Date.now(),
    });
    expect(held).not.toBeNull();

    let terminalized = 0;
    const kvPutsBefore = h.kvPuts.length;
    const { deps: collecting } = await makeDeps({ db });
    collecting.checks = {
      begin: async () => ({
        attemptId: "check-row-recovery-owned",
        reviewAttemptId: ref.attemptId,
        scope: SCOPE,
        githubAppId: 424242,
        headSha: SHA,
        lease: { holder: "consumer:recovery-owned", epoch: 1, untilMs: Date.now() + 60_000 },
      }),
      terminalize: async () => {
        terminalized += 1;
      },
    };

    expect(await collectAttempt(collecting, ref, prepared)).toEqual({
      kind: "settled",
      outcome: { kind: "degraded" },
      discharge: { discharged: false, owner: "incomplete-settlement", reason: "recovery-held" },
    });

    // The recovery-owned attempt wins on contention: no Check conclusion, no
    // staged publication, no degraded claim, and its handoff stays untouched.
    expect(terminalized).toBe(0);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared-degraded")).toHaveLength(0);
    const staged = db.raw.prepare(`SELECT COUNT(*) AS n FROM review_publications WHERE kind = 'degraded'`).get() as { n: number };
    expect(staged.n).toBe(0);
    expect(h.kvPuts.length).toBe(kvPutsBefore);
    expect(
      h.logLines.some((line) => line.msg.includes("the attempt's settlement already started")),
    ).toBe(true);
    const handoff = db.raw
      .prepare("SELECT settle_attempt_ms, settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ref.attemptId) as { settle_attempt_ms: number | null; settled_ms: number | null; settled_effects: string | null };
    expect(handoff).toEqual({ settle_attempt_ms: ownedAt, settled_ms: null, settled_effects: null });
  });

  test("a settlement that starts after the deadline precheck owns the degraded outcome", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = "not a verdict";
    // A real Check handle, so a conclusion would be observable.
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:${ATTEMPT_ID}`,
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
    const handle: CheckHandle = { ...HANDLE, attemptId: claimed.attempt.identity.attemptId };
    const ref = makeRef(payload);
    const { deps } = await makeDeps({ db });
    deps.checks = { begin: async () => handle, terminalize: async () => {} };
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });

    // The degraded target is an UPDATE, so the staging attempt also holds a lease.
    // Recovery wins AFTER the collect deadline precheck, while this caller builds
    // the payload — before `stagePublication`.
    h.fakeCommenter.planDegradedUpsert = async () => {
      const now = Date.now();
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET settling_ms = ?, settle_attempt_ms = ? WHERE attempt_id = ?")
        .run(now, now, ATTEMPT_ID);
      return { action: "update", commentId: 7001, round: 2 };
    };

    let terminalized = 0;
    const kvPutsBefore = h.kvPuts.length;
    const { deps: collecting } = await makeDeps({ db });
    collecting.checks = {
      begin: async () => handle,
      terminalize: async () => {
        terminalized += 1;
      },
    };
    expect(await collectAttempt(collecting, ref, prepared)).toEqual({
      kind: "settled",
      outcome: { kind: "degraded" },
      discharge: { discharged: false, owner: "incomplete-settlement", reason: "recovery-held" },
    });

    // No Check conclusion, no publication effect, no `degraded` claim.
    expect(terminalized).toBe(0);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared-degraded")).toHaveLength(0);
    expect(h.kvPuts.length).toBe(kvPutsBefore);
    expect(h.kvPuts.some((put) => put.value === "degraded")).toBe(false);
    const staged = db.raw.prepare(`SELECT COUNT(*) AS n FROM review_publications WHERE kind = 'degraded'`).get() as { n: number };
    expect(staged.n).toBe(0);

    // Recovery remains the owner: the settlement is started and unfinished, with
    // no publication effect certified.
    const handoff = db.raw
      .prepare("SELECT settling_ms, settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settling_ms: number | null; settled_ms: number | null; settled_effects: string | null };
    expect(handoff.settling_ms).not.toBeNull();
    expect(handoff.settled_ms).toBeNull();
    expect(handoff.settled_effects).toBeNull();

    // The staging target's lease was released in `finally`.
    expect(
      await claimDegradedTarget(db as never, {
        scope: SCOPE,
        commentId: 7001,
        holder: "next-writer",
        nowMs: Date.now(),
      }),
    ).not.toBeNull();
  });

  test("a degraded send refused at the mutation settles as a wall-clock stop, never as a swallowed failure", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = "not a verdict";
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);

    h.commenterState.preparedDegradedError = new PublicationDeadlineSpent(
      "create comment: the attempt's frozen deadline passed 5ms ago — nothing was sent",
    );
    const { deps: collecting } = await makeDeps({ db });
    expect(await collectAttempt(collecting, ref, prepared)).toMatchObject({
      kind: "failed",
      failure: { class: "budget", window: "runner", phase: "collect" },
    });
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared-degraded")).toHaveLength(1);
  });

  test("the degraded notice takes the same refusal", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = "not a verdict";
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);

    const { deps: collecting } = await makeDeps({ db });
    expect(await collectAttempt(collecting, { ...ref, deadlineMs: Date.now() - 1 }, prepared)).toMatchObject({
      kind: "failed",
      failure: { class: "budget", window: "runner", message: expect.stringContaining("no first publication") },
    });
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared-degraded")).toHaveLength(0);
  });
});

describe("an unreadable activation fact is unknown, never a review failure", () => {
  function rejectOnce<Db extends object>(db: Db, sqlMarker: string, method: "first" | "run"): Db {
    let failed = false;
    return new Proxy(db, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== "prepare" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const stmt = value.call(target, sql) as object;
          if (!sql.includes(sqlMarker)) return stmt;
          return new Proxy(stmt, {
            get(s, sp) {
              const member = Reflect.get(s, sp);
              if (sp !== "bind" || typeof member !== "function") {
                return typeof member === "function" ? member.bind(s) : member;
              }
              return (...bound: unknown[]) => {
                const b = member.apply(s, bound) as object;
                return new Proxy(b, {
                  get(bb, bp) {
                    const fn = Reflect.get(bb, bp);
                    if (bp !== method || typeof fn !== "function") {
                      return typeof fn === "function" ? fn.bind(bb) : fn;
                    }
                    return (...args: unknown[]) => {
                      if (!failed) {
                        failed = true;
                        return Promise.reject(new Error("the statement's reply was lost"));
                      }
                      return fn.apply(bb, args);
                    };
                  },
                });
              };
            },
          });
        };
      },
    });
  }

  test("a rejected activation read concludes nothing, destroys nothing and releases nothing", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    const inflightKey = {
      installation_id: 123,
      owner: TEST_OWNER,
      repo: TEST_REPO,
      pr_number: TEST_PR_NUMBER,
      workspace_id: "default",
    };
    expect(
      await acquireInflight(db as never, inflightKey, {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: ATTEMPT_ID,
        ttlSeconds: 900,
        headSha: SHA,
        now: new Date().toISOString(),
      }),
    ).toEqual({ ok: true });

    const concluded: string[] = [];
    deps.checks = {
      begin: async () => HANDLE,
      markInProgress: async () => ({ kind: "settled" as const, promoted: false }),
      terminalize: async (input: { outcome: string }) => {
        concluded.push(input.outcome);
      },
      abandonTerminalize: async () => true,
    };
    deps.env = {
      ...deps.env,
      DB: rejectOnce(db, "SELECT sandbox_id, activated_ms, revoked_ms, state FROM review_launches", "first"),
    } as unknown as typeof deps.env;
    const ref = { ...makeRef(payload), checkClaimSha: SHA };

    await runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {});

    expect(concluded).toEqual([]);
    const failures = db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures").get() as { n: number };
    expect(failures.n).toBe(0);
    // An unobserved outcome is owed: cleanup is HELD whatever the fence owner,
    // so the launch keeps the state the owed disposition names and the
    // admission row stays until an operator settles it.
    expect(h.sandbox.destroyCalls).toBe(0);
    const inflight = db.raw.prepare("SELECT attempt_id FROM review_inflight").all() as Array<{ attempt_id: string }>;
    expect(inflight).toHaveLength(1);
    expect((await readReviewLaunch(db as never, ATTEMPT_ID))?.state).toBe("provisioned");
  });
});

describe("the workflow host entry", () => {
  test("resolves the GitHub adapter without resolving the App's paid configuration", async () => {
    const { deps } = await makeDeps();
    deps.appCommenters.clear();
    deps.runnerConfigs.clear();
    const payload = makePayload();

    expect(await hydrateAttemptHost(payload, deps)).toBe("ready");
    expect(deps.appCommenters.has(TEST_APP_ID)).toBe(true);
    expect(deps.runnerConfigs.size).toBe(0);

    const config = await ensureRunnerConfig(payload, deps);
    expect(config.appCfg.modelChain).toBe("opencode/deepseek-v4.1-flash");
    expect(deps.runnerConfigs.get(TEST_RUNNER_KEY)).toBe(config);
  });
});

describe("a resumed settlement claims only the frozen pair", () => {
  test("an attempt whose row froze no Check identity claims nothing at all", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:${ATTEMPT_ID}`,
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
    const handle: CheckHandle = { ...HANDLE, attemptId: claimed.attempt.identity.attemptId };
    deps.checks = { begin: async () => handle, terminalize: async () => {} };
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);

    db.raw
      .prepare("UPDATE review_launches SET attempt_key = NULL, attempt_generation = NULL WHERE attempt_id = ?")
      .run(ATTEMPT_ID);

    let begun = 0;
    const publishing = await makeDeps({ db });
    publishing.deps.checks = {
      begin: async () => {
        begun += 1;
        return handle;
      },
      terminalize: async () => {},
    };
    expect(await publishAttempt(publishing.deps, ref, collected.collected.publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    expect(begun).toBe(0);
    const launch = db.raw
      .prepare("SELECT check_owed_ms FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { check_owed_ms: number | null };
    expect(launch.check_owed_ms).toBeNull();
  });
});

describe("the publication settlement mark", () => {
  async function stagedPublication(): Promise<{
    db: Awaited<ReturnType<typeof createSeededTestD1>>;
    ref: AttemptRef;
    payload: ReviewJobPayload;
    publicationId: string;
  }> {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 500,
      deadlineMs: ref.deadlineMs,
    });
    return { db, ref, payload, publicationId: collected.collected.publicationId };
  }

  test("a send whose proof is not durable is NOT settled — discovery still owns it", async () => {
    const { db, ref, payload, publicationId } = await stagedPublication();
    const publishing = await makeDeps({ db });
    publishing.deps.checks = { begin: async () => null, terminalize: async () => {} };
    const failingDb = new Proxy(db as unknown as object, {
      get(target, prop) {
        if (prop === "prepare") {
          const underlying = target as { prepare(query: string): unknown };
          return (sql: string) => {
            if (sql.includes("proof_json = ?")) throw new Error("injected: the proof write is not durable");
            return underlying.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    publishing.deps.env.DB = failingDb as never;

    expect(await publishAttempt(publishing.deps, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
    expect((await readPublication(db as never, publicationId))?.phase).toBe("sending");
    expect((await readAttemptHandoff(db as never, deliveryKeyOf(payload)))?.settledMs).toBeNull();
  });

  test("a closed publication records the settlement the report's third bucket ends at", async () => {
    const { db, ref, payload, publicationId } = await stagedPublication();
    const publishing = await makeDeps({ db });
    publishing.deps.checks = { begin: async () => null, terminalize: async () => {} };

    expect(await publishAttempt(publishing.deps, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(payload));
    expect(handoff?.settledMs).toEqual(expect.any(Number));
    expect(handoff?.settledEffects).toContain("publication");
  });

  test("a foreground settlement failure leaves nothing applied-but-unmeasured", async () => {
    const { db, ref, payload, publicationId } = await stagedPublication();
    const publishing = await makeDeps({ db });
    publishing.deps.checks = { begin: async () => null, terminalize: async () => {} };
    const underlying = db as unknown as { prepare(query: string): unknown };
    publishing.deps.env.DB = new Proxy(db as unknown as object, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("UPDATE review_attempt_handoffs")) {
              throw new Error("injected: the settlement write never landed");
            }
            return underlying.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as never;

    expect(await publishAttempt(publishing.deps, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    expect((await readPublication(db as never, publicationId))?.phase).toBe("confirmed");
    expect((await readAttemptHandoff(db as never, deliveryKeyOf(payload)))?.settledMs).toBeNull();
  });

  test("a resumed publication whose Check is open and held elsewhere is not settled", async () => {
    const { db, ref, payload, publicationId } = await stagedPublication();
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: "someone-else",
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`test setup: claim failed: ${claimed.kind}`);
    const check = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(claimed.attempt.identity.attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare("UPDATE review_launches SET attempt_key = ?, attempt_generation = ? WHERE attempt_id = ?")
      .run(check.attempt_key, check.generation, ATTEMPT_ID);

    const publishing = await makeDeps({ db });
    publishing.deps.checks = undefined;
    expect(await publishAttempt(publishing.deps, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    expect((await readPublication(db as never, publicationId))?.phase).toBe("applied");
    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(payload));
    expect(handoff?.settledMs).toBeNull();
    expect(handoff?.settledEffects).toContain("publication");
  });

  test("a journal that refuses to close leaves the attempt unmeasured", async () => {
    const { db, ref, payload, publicationId } = await stagedPublication();
    const publishing = await makeDeps({ db });
    publishing.deps.checks = { begin: async () => null, terminalize: async () => {} };
    h.commenterState.preparedReviewReject = true;
    const underlying = db as unknown as { prepare(query: string): unknown };
    publishing.deps.env.DB = new Proxy(db as unknown as object, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("phase = 'failed'")) {
              throw new Error("injected: the journal refused to close");
            }
            return underlying.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as never;

    expect(await publishAttempt(publishing.deps, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    expect((await readPublication(db as never, publicationId))?.phase).not.toBe("failed");
    expect((await readAttemptHandoff(db as never, deliveryKeyOf(payload)))?.settledMs).toBeNull();
  });

  test("a degraded notice settles the attempt it completed", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = "not a verdict";
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 500,
      deadlineMs: ref.deadlineMs,
    });

    const { deps: collecting } = await makeDeps({ db });
    expect(await collectAttempt(collecting, ref, prepared)).toEqual({
      kind: "settled",
      outcome: { kind: "degraded" },
    });

    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(payload));
    expect(handoff?.settledMs).toEqual(expect.any(Number));
    expect(handoff?.settledEffects).toContain("publication");
  });
});

async function seedCheckRow(db: TestD1) {
  const claimed = await claimAttempt(db as never, {
    scope: SCOPE,
    githubAppId: 424242,
    headSha: SHA,
    triggeredBy: "pull_request",
    action: "opened",
    holder: `consumer:${ATTEMPT_ID}`,
    nowMs: Date.now(),
    executionDeadlineMs: Date.now() + 600_000,
  });
  if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
  const handle: CheckHandle = { ...HANDLE, attemptId: claimed.attempt.identity.attemptId };
  expect(await setCheckCreateState(db as never, handle.attemptId, claimed.lease, "sending", undefined, Date.now())).toBe(true);
  expect(await attachCheckRunId(db as never, handle.attemptId, claimed.lease, 4242, Date.now())).toBe(true);
  expect(await releaseCheckClaim(db as never, handle.attemptId, claimed.lease, Date.now())).toBe(true);
  return { checkId: handle.attemptId, handle };
}

async function preparedPublication(
  db: TestD1,
  ref: AttemptRef,
  checks: ProcessDeps["checks"],
): Promise<{ publicationId: string; prepared: PreparedAttempt }> {
  const { deps } = await makeDeps({ db });
  deps.checks = checks;
  const step = await prepareAttempt(deps, ref);
  if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
  const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
  await reviewAttempt(deps, ref, prepared);
  const collected = await collectAttempt(deps, ref, prepared);
  if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
  return { publicationId: collected.collected.publicationId, prepared };
}

describe("§7.9a condition 1 — a refused action lease keeps the publication link", () => {
  test("the Check's action lease held elsewhere leaves the link a confirmation can correct", async () => {
    const { db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const { checkId, handle } = await seedCheckRow(db);
    const { publicationId } = await preparedPublication(db, ref, {
      begin: async () => handle,
      terminalize: async () => {},
    });

    expect(
      await claimPublicationLease(db as never, {
        attemptId: checkId,
        actionKey: `comment:${publicationId}`,
        holder: "recovery:held",
        mode: "send",
        nowMs: Date.now(),
      }),
    ).not.toBeNull();
    const attempted: unknown[] = [];
    const transport: PostOctokit = {
      paginate: async () => {
        attempted.push("scan");
        return [];
      },
      rest: {
        issues: {
          listComments: async () => {
            attempted.push("list");
            return { data: [] };
          },
          createComment: async (params) => {
            attempted.push(params);
            return { data: { id: 9001 } };
          },
          updateComment: async (params) => {
            attempted.push(params);
            return { data: {} };
          },
        },
      },
    };

    const publishing = await makeDeps({ db });
    let now = Date.now();
    let terminalRefused = false;
    const octokit: ChecksOctokit = {
      rest: {
        checks: {
          update: async (params) => {
            const terminal = "conclusion" in params ? params.conclusion : undefined;
            if (terminal !== undefined && !terminalRefused) {
              terminalRefused = true;
              throw new Error("checks update unavailable");
            }
            return {
              data: {
                id: 4242,
                name: CHECK_NAME,
                head_sha: SHA,
                external_id: `mstar.review-check/v1:${SHA}:pull_request:opened`,
                status: "completed",
                conclusion: terminal,
                app: { id: 424242 },
              },
            };
          },
          create: async () => {
            throw new Error("no create expected");
          },
          get: async () => {
            throw new Error("no get expected");
          },
          listForRef: async () => {
            throw new Error("no list expected");
          },
        },
      },
    } as ChecksOctokit;
    const adapter = createChecksAdapter({ db, nowMs: () => now, getOctokit: async () => octokit });
    publishing.deps.checks = createCheckLifecycle({
      db,
      nowMs: () => now,
      getAdapter: () => adapter,
      getCheckGate: async () => ({ minScore: 0, passVerdicts: ["needs fixes"] }),
    });
    publishing.deps.appCommenters.set(TEST_APP_ID, {
      commenter: {
        ...h.fakeCommenter,
        postPreparedReview: async (input: PostPreparedReviewInput) =>
          postPreparedReviewWithOctokit(
            transport,
            input,
            publicationSendGuard(db as never, () => Date.now(), input),
          ),
      },
      fingerprint: "test-fingerprint",
      githubAppId: 424242,
    });

    expect(await publishAttempt(publishing.deps, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    expect(attempted).toEqual([]);
    const row = db.raw
      .prepare(
        `SELECT publication_id, desired, desired_summary, recovery_state, terminal_ms
           FROM review_checks WHERE id = ?`,
      )
      .get(checkId) as {
      publication_id: string | null;
      desired: string;
      desired_summary: string | null;
      recovery_state: string;
      terminal_ms: number | null;
    };
    expect(row.publication_id).toBe(publicationId);
    expect(row.desired).toBe("failure");
    expect(row.desired_summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.terminal_ms).toBeNull();
  });

  test("a re-proof refusal keeps the link and leaves the publication unconfirmed", async () => {
    const { db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const { checkId, handle } = await seedCheckRow(db);
    const { publicationId } = await preparedPublication(db, ref, {
      begin: async () => handle,
      terminalize: async () => {},
    });

    const attempted: unknown[] = [];
    const transport: PostOctokit = {
      paginate: async () => {
        db.raw
          .prepare(
            `UPDATE publication_leases SET holder = NULL, lease_until_ms = NULL
              WHERE attempt_id = ? AND action_key = ?`,
          )
          .run(checkId, `comment:${publicationId}`);
        return [];
      },
      rest: {
        issues: {
          listComments: async () => ({ data: [] }),
          createComment: async (params) => {
            attempted.push(params);
            return { data: { id: 9001 } };
          },
          updateComment: async (params) => {
            attempted.push(params);
            return { data: {} };
          },
        },
      },
    };
    const publishing = await makeDeps({ db });
    const checksOctokit: ChecksOctokit = {
      rest: {
        checks: {
          update: async () => {
            throw new Error("checks update unavailable");
          },
          create: async () => {
            throw new Error("no create expected");
          },
          get: async () => {
            throw new Error("no get expected");
          },
          listForRef: async () => {
            throw new Error("no list expected");
          },
        },
      },
    } as ChecksOctokit;
    const adapter = createChecksAdapter({ db, nowMs: () => Date.now(), getOctokit: async () => checksOctokit });
    publishing.deps.checks = createCheckLifecycle({
      db,
      nowMs: () => Date.now(),
      getAdapter: () => adapter,
      getCheckGate: async () => ({ minScore: 0, passVerdicts: ["needs fixes"] }),
    });
    publishing.deps.appCommenters.set(TEST_APP_ID, {
      commenter: {
        ...h.fakeCommenter,
        postPreparedReview: async (input: PostPreparedReviewInput) =>
          postPreparedReviewWithOctokit(
            transport,
            input,
            publicationSendGuard(db as never, () => Date.now(), input),
          ),
      },
      fingerprint: "test-fingerprint",
      githubAppId: 424242,
    });

    expect(await publishAttempt(publishing.deps, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    expect(attempted).toEqual([]);
    const publication = db.raw
      .prepare(`SELECT phase, holder FROM review_publications WHERE id = ?`)
      .get(publicationId) as { phase: string; holder: string | null };
    expect(publication.phase).toBe("prepared");
    expect(publication.holder).toBeNull();
    const row = db.raw
      .prepare(`SELECT publication_id, desired, recovery_state, terminal_ms FROM review_checks WHERE id = ?`)
      .get(checkId) as {
      publication_id: string | null;
      desired: string;
      recovery_state: string;
      terminal_ms: number | null;
    };
    expect(row.publication_id).toBe(publicationId);
    expect(row.desired).toBe("failure");
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.terminal_ms).toBeNull();
  });
});

describe("§7.9a condition 1 — no execution handle still contends for the Check lease", () => {
  test("the marker send is refused while the Check's own action lease is held", async () => {
    const { db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const { checkId, handle } = await seedCheckRow(db);
    const { publicationId } = await preparedPublication(db, ref, {
      begin: async () => handle,
      terminalize: async () => {},
    });
    expect(
      await claimPublicationLease(db as never, {
        attemptId: checkId,
        actionKey: `comment:${publicationId}`,
        holder: "recovery:held",
        mode: "send",
        nowMs: Date.now(),
      }),
    ).not.toBeNull();

    const attempted: unknown[] = [];
    const transport: PostOctokit = {
      paginate: async () => {
        attempted.push("scan");
        return [];
      },
      rest: {
        issues: {
          listComments: async () => {
            attempted.push("list");
            return { data: [] };
          },
          createComment: async (params) => {
            attempted.push(params);
            return { data: { id: 9001 } };
          },
          updateComment: async (params) => {
            attempted.push(params);
            return { data: {} };
          },
        },
      },
    };
    const publishing = await makeDeps({ db });
    publishing.deps.checks = {
      begin: async () => null,
      terminalize: async () => {},
    };
    publishing.deps.appCommenters.set(TEST_APP_ID, {
      commenter: {
        ...h.fakeCommenter,
        postPreparedReview: async (input: PostPreparedReviewInput) =>
          postPreparedReviewWithOctokit(
            transport,
            input,
            publicationSendGuard(db as never, () => Date.now(), input),
          ),
      },
      fingerprint: "test-fingerprint",
      githubAppId: 424242,
    });

    expect(await publishAttempt(publishing.deps, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    expect(attempted).toEqual([]);
    expect((await readPublication(db as never, publicationId))?.phase).toBe("prepared");
  });
});

describe("a line-batch bookkeeping fault never vetoes the close-out", () => {
  test("a rejected dispatch intent leaves the batch to discovery and the Check still concludes", async () => {
    const { db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const { handle } = await seedCheckRow(db);
    const concluded: Array<{ publicationId: string | null; outcome: string }> = [];
    const checks = {
      begin: async () => handle,
      markInProgress: async () => ({ kind: "settled" as const, promoted: true }),
      terminalize: async (input: { publicationId: string | null; outcome: string }) => {
        concluded.push({ publicationId: input.publicationId, outcome: input.outcome });
      },
    };
    const { publicationId } = await preparedPublication(db, ref, checks);
    expect((await readPublication(db as never, publicationId))?.payload.lineIntents).toHaveLength(1);

    const publishing = await makeDeps({ db });
    publishing.deps.checks = checks;
    let failed = false;
    const flaky = new Proxy(db as object, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== "prepare" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const stmt = value.call(target, sql) as object;
          if (!sql.includes("line_dispatch_ms")) return stmt;
          return new Proxy(stmt, {
            get(s, sp) {
              const member = Reflect.get(s, sp);
              if (sp !== "bind" || typeof member !== "function") {
                return typeof member === "function" ? member.bind(s) : member;
              }
              return (...bound: unknown[]) => {
                const b = member.apply(s, bound) as object;
                return new Proxy(b, {
                  get(bb, bp) {
                    const fn = Reflect.get(bb, bp);
                    if (bp !== "run" || typeof fn !== "function") {
                      return typeof fn === "function" ? fn.bind(bb) : fn;
                    }
                    return (...args: unknown[]) => {
                      if (!failed) {
                        failed = true;
                        return Promise.reject(new Error("the dispatch intent's reply was lost"));
                      }
                      return fn.apply(bb, args);
                    };
                  },
                });
              };
            },
          });
        };
      },
    });
    publishing.deps.env = { ...publishing.deps.env, DB: flaky } as unknown as typeof publishing.deps.env;

    expect(await publishAttempt(publishing.deps, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });

    expect(concluded).toEqual([{ publicationId, outcome: "publication-unknown" }]);
    expect(h.commenterCalls.filter((call) => call.op === "line-comments")).toHaveLength(0);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
    const row = db.raw
      .prepare("SELECT line_dispatch_ms FROM review_publications WHERE id = ?")
      .get(publicationId) as { line_dispatch_ms: number | null };
    expect(row.line_dispatch_ms).toBeNull();
  });
});

describe("the SEC-01 publish gate", () => {
  const KEY = "p/a b";
  const ECHOES = {
    base64: Buffer.from(KEY).toString("base64"),
    "url-encoded": encodeURIComponent(KEY),
  } as const;

  async function reviewedEcho(
    echo: string,
    writeTimeKey: boolean,
    beforePrepare?: (db: TestD1) => Promise<void>,
  ): Promise<{
    deps: ProcessDeps;
    db: TestD1;
    ref: AttemptRef;
    prepared: PreparedAttempt;
  }> {
    const { deps, db } = await makeDeps();
    if (writeTimeKey) {
      deps.runnerConfigs.set(TEST_RUNNER_KEY, {
        appCfg: { keys: { opencode: [KEY] }, modelChain: "opencode/deepseek-v4.1-flash" },
        modelOverrides: undefined,
        customProviders: undefined,
      });
    }
    if (beforePrepare !== undefined) await beforePrepare(db);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify({
      ...VALID_OUTPUT,
      findings: [{ ...VALID_OUTPUT.findings[0]!, body: `echo ${echo}` }],
    });
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared = JSON.parse(JSON.stringify(step.prepared)) as PreparedAttempt;
    await reviewAttempt(deps, ref, prepared);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 500,
      deadlineMs: ref.deadlineMs,
    });
    return { deps, db, ref, prepared };
  }

  for (const [name, echo] of Object.entries(ECHOES)) {
    test(`a short key echoed only as ${name} never reaches the stored result or the published body`, async () => {
      const { deps, db, ref, prepared } = await reviewedEcho(echo, true);

      const launch = db.raw
        .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { result_json: string };
      const stored = JSON.parse(launch.result_json) as { run: { stdout: string } };
      expect(stored.run.stdout).not.toContain(echo);
      expect(stored.run.stdout).toContain("[REDACTED]");

      const collected = await collectAttempt(deps, ref, prepared);
      if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
      const { deps: publishing } = await makeDeps({ db });
      expect(await publishAttempt(publishing, ref, collected.collected.publicationId)).toMatchObject({ outcome: { kind: "ok" } });

      const send = h.commenterCalls.find((call) => call.op === "post-prepared");
      const body = (send?.args as { body: string } | undefined)?.body ?? "";
      expect(body).toContain("[REDACTED]");
      expect(body).not.toContain(echo);
    });

    test(`the publish gate refuses an outgoing body carrying a ${name} echo`, async () => {
      // RESUME-SHAPED: the paying step seals the session's OWN set onto the attempt
      // row, and the collector keeps nothing but the database — no in-process cache,
      // no re-sealed fixture. The credential must come back from that row.
      const { db, resumed, ref, prepared } = await paidThenResumed(echo, KEY);
      expect(resumed.credentials.size).toBe(0);
      expect(await openStoredGateSecrets(db)).toContain(KEY);
      // The settlement mark the gate writes lives on the attempt's handoff row.
      await reserveAttemptHandoff(db as never, {
        deliveryKey: deliveryKeyOf(ref.payload),
        attemptId: ATTEMPT_ID,
        payload: ref.payload,
        nowMs: Date.now(),
        createdMs: ref.roundStartedAt,
        enqueuedMs: 500,
        deadlineMs: ref.deadlineMs,
      });

      expect(await collectAttempt(resumed, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

      const staged = db.raw
        .prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?")
        .get(SHA) as { n: number };
      expect(staged.n).toBe(0);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(
        h.logLines.some((line) => line.msg.includes("publish gate refused")),
      ).toBe(true);
      const failure = db.raw
        .prepare("SELECT error FROM review_failures WHERE head_sha = ?")
        .all(SHA) as { error: string }[];
      // The refusal names the ECHO — never the unrecoverable-set path — so this
      // case proves the gate actually scanned the recovered session credential.
      expect(failure.some((row) => row.error.includes("the outgoing body carries a credential echo"))).toBe(true);
      expect(failure.some((row) => row.error.includes("predates the sealed credential set"))).toBe(false);
      const handoff = db.raw
        .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null };
      expect(handoff.settled_ms).not.toBeNull();
    });
  }

  type EchoField = "fix" | "coverage_notes" | "truncated_scopes";

  async function paidThenResumedWithStoredEcho(
    field: EchoField,
    echo: string,
  ): Promise<{
    db: TestD1;
    resumed: ProcessDeps;
    ref: AttemptRef;
    prepared: PreparedAttempt;
  }> {
    const { db, resumed, ref, prepared } = await paidThenResumed("plain text", KEY);
    const launch = db.raw
      .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { result_json: string };
    const execution = JSON.parse(launch.result_json) as { run: { stdout: string; exitCode: number } };
    const output = JSON.parse(execution.run.stdout) as {
      findings: Array<Record<string, unknown>>;
      coverage_notes?: string[];
      truncated_scopes?: string[];
    };
    output.findings[0]!.body = "The handler assumes a payload.";
    if (field === "fix") output.findings[0]!.fix = `echo ${echo}`;
    else output[field] = [`echo ${echo}`];
    execution.run.stdout = JSON.stringify(output);
    db.raw
      .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
      .run(JSON.stringify(execution), ATTEMPT_ID);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(ref.payload),
      attemptId: ATTEMPT_ID,
      payload: ref.payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 500,
      deadlineMs: ref.deadlineMs,
    });
    return { db, resumed, ref, prepared };
  }

  for (const [name, echo] of Object.entries(ECHOES)) {
    for (const field of ["fix", "coverage_notes", "truncated_scopes"] as const) {
      test(`the publish gate refuses a ${name} echo carried by ${field}`, async () => {
        const { db, resumed, ref, prepared } = await paidThenResumedWithStoredEcho(field, echo);

        expect(await collectAttempt(resumed, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

        const staged = db.raw
          .prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?")
          .get(SHA) as { n: number };
        expect(staged.n).toBe(0);
        expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
        expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(true);
        for (const line of h.logLines) expect(line.msg).not.toContain(echo);
        const failure = db.raw
          .prepare("SELECT error FROM review_failures WHERE head_sha = ?")
          .all(SHA) as { error: string }[];
        expect(failure.some((row) => row.error.includes("the outgoing body carries a credential echo"))).toBe(true);
        expect(failure.some((row) => row.error.includes("predates the sealed credential set"))).toBe(false);
        for (const row of failure) expect(row.error).not.toContain(echo);
      });
    }
  }

  /**
   * note: A resume-shaped pair. The paying host resolves the config it holds and
   * the paid step seals the session's OWN set onto the attempt row; the resumed
   * host keeps nothing but the database — no credential cache, no resolved
   * config — so the row is its only carrier.
   */
  async function paidThenResumed(
    echo: string,
    paidKey = "sk-paid-session-1",
  ): Promise<{
    db: TestD1;
    resumed: ProcessDeps;
    ref: AttemptRef;
    prepared: PreparedAttempt;
    session: string[];
  }> {
    const { deps: paying, db } = await makeDeps();
    paying.runnerConfigs.set(TEST_RUNNER_KEY, {
      appCfg: { keys: { opencode: [paidKey] }, modelChain: "opencode/deepseek-v4.1-flash" },
      modelOverrides: undefined,
      customProviders: undefined,
    });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const step = await prepareAttempt(paying, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared = JSON.parse(JSON.stringify(step.prepared)) as PreparedAttempt;
    await reviewAttempt(paying, ref, prepared);
    const session = await openStoredGateSecrets(db);
    // The echo is in the PAID RESULT. Write-time redaction removes every form of
    // the values the paying host held, so a form it did not is written here —
    // which is exactly the body the gate exists to catch.
    stubStoredEcho(db, echo);
    const { deps: resumed } = await makeDeps({ db });
    resumed.runnerConfigs.clear();
    return { db, resumed, ref, prepared, session };
  }

  /**
   * note: Plant the gate set on the attempt row through the paid step's own seal —
   * the envelope is the ONLY source the gate reads.
   */
  async function sealStoredGateSecrets(db: TestD1, values: string[]): Promise<void> {
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, values);
    db.raw
      .prepare("UPDATE review_launches SET gate_secrets_enc = ? WHERE attempt_id = ?")
      .run(sealed, ATTEMPT_ID);
  }

  /** The sealed set on the row, opened for assertions. */
  async function openStoredGateSecrets(db: TestD1): Promise<string[]> {
    const row = db.raw
      .prepare("SELECT gate_secrets_enc FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { gate_secrets_enc: string };
    return openGateSecrets(TEST_KEY, ATTEMPT_ID, row.gate_secrets_enc);
  }

  /** Rewrite the persisted paid result's first finding to carry `echo`. */
  function stubStoredEcho(db: TestD1, echo: string): void {
    const launch = db.raw
      .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { result_json: string };
    const execution = JSON.parse(launch.result_json) as { run: { stdout: string; exitCode: number } };
    const output = JSON.parse(execution.run.stdout) as typeof VALID_OUTPUT;
    output.findings[0]!.body = `echo ${echo}`;
    execution.run.stdout = JSON.stringify(output);
    db.raw
      .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
      .run(JSON.stringify(execution), ATTEMPT_ID);
  }

  /** Rewrite the persisted paid result's stdout wholesale (an unparseable body). */
  function stubStoredStdout(db: TestD1, stdout: string): void {
    const launch = db.raw
      .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { result_json: string };
    const execution = JSON.parse(launch.result_json) as { run: { stdout: string; exitCode: number } };
    execution.run.stdout = stdout;
    db.raw
      .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
      .run(JSON.stringify(execution), ATTEMPT_ID);
  }

  /**
   * A failure store whose `record` for ONE stage faults: `commitThenFail` models
   * D1 committing the write and losing the reply; `times` bounds how many calls
   * fault (Infinity = the row can never be written on this host).
   */
  type FailureStageName = ProcessDeps["failureStore"] extends { record: (input: infer T) => unknown }
    ? T extends { stage: infer S }
      ? S
      : never
    : never;

  function failureInsertFault(
    store: { record: (input: never) => Promise<void> } | ProcessDeps["failureStore"],
    stage: FailureStageName,
    mode: "fail" | "commitThenFail",
    times = 1,
  ): { store: ProcessDeps["failureStore"]; faults: () => number } {
    let faults = 0;
    const base = store as ProcessDeps["failureStore"];
    return {
      store: {
        ...base,
        record: async (input) => {
          if (input.stage !== stage || faults >= times) return base.record(input);
          if (mode === "commitThenFail") await base.record(input);
          faults += 1;
          throw new Error(`${stage} failure row insert lost`);
        },
      },
      faults: () => faults,
    };
  }

  /** The attempt's `recheck` shipped-failure rows. */
  function recheckRows(db: TestD1): Array<{ id: string; error: string }> {
    return db.raw.prepare("SELECT id, error FROM review_failures WHERE head_sha = ? AND stage = 'recheck'").all(SHA) as Array<{
      id: string;
      error: string;
    }>;
  }

  test("a resumed collect refuses the paid session's key echo after the config rotated", async () => {
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { db, resumed, ref, prepared, session } = await paidThenResumed(echo, paidKey);
    // note: The set the session actually handed the model is the paid key; the App
    // config a resumed host would re-resolve holds a DIFFERENT key (`ark-key`).
    expect(session).toContain(paidKey);
    expect(session).not.toContain("opencode-key");
    // The encoded echo survived the paying host's own write-time redaction.
    const launch = db.raw
      .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { result_json: string };
    expect(launch.result_json).toContain(echo);

    expect(await collectAttempt(resumed, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(true);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
    const failure = db.raw.prepare("SELECT error FROM review_failures WHERE head_sha = ?").all(SHA) as {
      error: string;
    }[];
    expect(failure.some((row) => row.error.includes("publish gate refused"))).toBe(true);
  });

  test("a resumed collect refuses an encoded echo of the paid session's installation token", async () => {
    // note: The token is shape-redacted in its raw form only; its encoded form is
    // exactly what the gate must catch from the sealed set.
    const token = "ghs_installation_token";
    const echo = Buffer.from(token, "utf8").toString("base64");
    const { db, resumed, ref, prepared, session } = await paidThenResumed(echo);
    expect(session).toContain(token);

    expect(await collectAttempt(resumed, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(true);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
  });

  test("a replayed paid step mints and caches nothing, and the gate scans the sealed set", async () => {
    // note: The review step RE-RUNS after the paid result is durable, on a host whose
    // current config resolves a different key and whose commenter would mint a new
    // token. It owns nothing: no token mint, no cache write — and collect still scans
    // the credentials the paid session actually handed the model.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { db, resumed, ref, prepared } = await paidThenResumed(echo, paidKey);
    h.commenterState.token = "ghs_rotated_installation_token";
    // The step that would spend resolves the config first, exactly as the workflow
    // does; only the CREDENTIALS must stay untouched.
    await ensureRunnerConfig(ref.payload, resumed);
    const mintsBefore = h.commenterCalls.filter((call) => call.op === "token").length;

    await reviewAttempt(resumed, ref, prepared);

    expect(h.commenterCalls.filter((call) => call.op === "token")).toHaveLength(mintsBefore);
    expect(resumed.credentials.size).toBe(0);

    expect(await collectAttempt(resumed, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });
    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(true);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
  });

  test("a resumed collect whose envelope read faults does not publish", async () => {
    const { db, resumed, ref, prepared } = await paidThenResumed("plain text");
    // note: the envelope is on the row; the store read of it faults.
    const flaky = new Proxy(db as object, {
      get(target, prop) {
        if (prop !== "prepare") return Reflect.get(target, prop);
        return (sql: string) => {
          if (sql.includes("gate_secrets_enc")) throw new Error("gate-secrets read lost");
          return (target as { prepare: (statement: string) => unknown }).prepare(sql);
        };
      },
    });
    resumed.env = { ...resumed.env, DB: flaky as never };

    // note: A transient fault surfaces (the Workflow retries the step); it is never
    // absorbed into an empty set that would publish unscanned.
    await expect(collectAttempt(resumed, ref, prepared)).rejects.toThrow("gate-secrets read lost");
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
  });

  test("a pre-envelope attempt is refused at collect, not certified by provider keys", async () => {
    // note: An attempt paid before the sealed set existed carries no envelope, and
    // the App config a resumed host can read holds the CURRENT provider key — never
    // the session's. Nothing rebuilds a provider-keys-only set, so the attempt is
    // refused rather than certified by a list that cannot match the echo.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { db, resumed, ref, steps } = await paidWorkflowThenResumed(echo, paidKey);
    db.raw.prepare("UPDATE review_launches SET gate_secrets_enc = NULL WHERE attempt_id = ?").run(ATTEMPT_ID);

    await runReviewAttemptWorkflow(resumed, ref, stepStore(steps), async () => {});

    expect(h.logLines.some((line) => line.msg.includes("predates the sealed credential set"))).toBe(true);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
    const failure = db.raw.prepare("SELECT error FROM review_failures WHERE head_sha = ?").all(SHA) as {
      error: string;
    }[];
    expect(failure.some((row) => row.error.includes("predates the sealed credential set"))).toBe(true);
    // note: No provider-keys-only set was rebuilt to stand in for the session's.
    expect(resumed.credentials.size).toBe(0);
  });

  test("an unreadable launch fence on a persisted replay is unknown, not a failure", async () => {
    // note: The leading paid-result probe carries the paid-entry ladder's semantics:
    // a store fault means the fence is UNOBSERVABLE, so the attempt is left
    // unresolved — a failure row plus a claim stamp on an already-paid review is
    // unrecoverable, and the next read may well succeed.
    const { db, resumed, ref, steps } = await paidWorkflowThenResumed("plain text");
    const replay = new Map([...steps].filter(([name]) => name === "prepare"));
    let faults = 0;
    const faulting = new Proxy(db as object, {
      get(target, prop) {
        if (prop !== "prepare") return Reflect.get(target, prop);
        return (sql: string) => {
          if (faults === 0 && sql.includes("SELECT state, claimed_at_ms")) {
            faults += 1;
            throw new Error("launch fence read lost");
          }
          return (target as { prepare: (statement: string) => unknown }).prepare(sql);
        };
      },
    });
    resumed.env = { ...resumed.env, DB: faulting as never };

    await runReviewAttemptWorkflow(resumed, ref, stepStore(replay), async () => {});

    expect(faults).toBe(1);
    // Unresolved: nothing concluded, nothing stamped, nothing published.
    expect(h.logLines.some((line) => line.msg.includes("review unresolved"))).toBe(true);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    // The claim is NOT stamped: an unobserved fence does not condemn the commit.
    expect(h.kvPuts.filter((put) => put.key.startsWith("idem:"))).toHaveLength(0);
  });

  test("a refused degraded review still accounts its shipped recheck round", async () => {
    // note: The paid run captured the recheck round independently of the main
    // stdout's validity: a DEGRADED refusal owes the same two ledger artifacts.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await seedPriorPublication(seedDb);
      await seedOpenTarget(seedDb);
      h.sandbox.recheckFileContent = "";
      h.sandbox.recheckStatusContent = JSON.stringify({
        schema: "mstar.recheck-status/v1",
        headSha: SHA,
        outcome: "failed",
        reason: "seat-failed",
        rejected: 0,
        rejected_row_ids: [],
        error: "session aborted",
      });
    });
    await sealStoredGateSecrets(db, [paidKey]);
    stubStoredStdout(db, `not a review ${echo}`);
    expect(prepared.recheckInput).toBeDefined();

    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(true);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared-degraded")).toHaveLength(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
    // Both artifacts, from the retained round facts.
    expect(h.logLines.filter((line) => line.fields.recheck_outcome !== undefined)).toHaveLength(1);
    expect(recheckRows(db)).toHaveLength(1);
  });

  test("a recovered snapshot keeps the shipped recheck round's attribution and duty", async () => {
    // The snapshot exists for a host that lost its instance: the recovered
    // collect must account the SAME shipped round the live invocation did. The
    // durable artifact keeps the FULL paid input; the collect/publish boundary
    // works from its compact projection.
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await seedPriorPublication(seedDb);
      await seedOpenTarget(seedDb);
      h.sandbox.recheckFileContent = "";
      h.sandbox.recheckStatusContent = JSON.stringify({
        schema: "mstar.recheck-status/v1",
        headSha: SHA,
        outcome: "failed",
        reason: "seat-failed",
        rejected: 0,
        rejected_row_ids: [],
        error: "session aborted",
      });
    });
    expect(prepared.recheckInput).toBeDefined();
    const json = snapshotJson(ref, prepared);
    const decoded = decodeWorkflowInput(json, {
      attemptId: ref.attemptId,
      payload: ref.payload,
      deadlineMs: ref.deadlineMs,
      reviewedHeadSha: prepared.headSha,
    });
    if (decoded === null) throw new Error("the snapshot did not round-trip");

    // The artifact carries the shipped round's full input, bodies included — this
    // is what a Workflow's paid replay receives.
    expect(decoded.prepared.recheckInput).toEqual(prepared.recheckInput);
    expect(decoded.prepared.recheckInput?.evidence.length).toBeGreaterThan(0);
    // Collect receives the SAME full input the paid path did: no projection.
    await collectAttempt(deps, decoded.ref, decoded.prepared);

    // The recovered round still emits its attribution and records the shipped
    // seat detail the refusal/duty paths read.
    expect(h.logLines.filter((line) => line.fields.recheck_outcome !== undefined)).toHaveLength(1);
    const duty = await readRecheckDuty(db as never, ATTEMPT_ID);
    expect(duty?.failureError).toContain("seat-failed");
  });

  test("a recheck row fault keeps the refusal unsettled until a retry writes it", async () => {
    // note: The shipped row is REQUIRED by the refusal: an insert fault must not
    // leave a settled attempt with an incomplete ledger.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await seedPriorPublication(seedDb);
      await seedOpenTarget(seedDb);
      h.sandbox.recheckFileContent = "";
      h.sandbox.recheckStatusContent = JSON.stringify({
        schema: "mstar.recheck-status/v1",
        headSha: SHA,
        outcome: "failed",
        reason: "seat-failed",
        rejected: 0,
        rejected_row_ids: [],
        error: "session aborted",
      });
    });
    await sealStoredGateSecrets(db, [paidKey]);
    stubStoredEcho(db, echo);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(ref.payload),
      attemptId: ATTEMPT_ID,
      payload: ref.payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 500,
      deadlineMs: ref.deadlineMs,
    });

    const healthy = deps.failureStore;
    const faulty = failureInsertFault(healthy, "recheck", "fail");
    deps.failureStore = faulty.store;

    await expect(collectAttempt(deps, ref, prepared)).rejects.toThrow("recheck failure row insert lost");
    expect(faulty.faults()).toBe(1);
    // Nothing settled, nothing recorded: the collect retries.
    expect(recheckRows(db)).toHaveLength(0);
    const unsettled = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(unsettled.settled_ms).toBeNull();

    // The retry writes the missing row, then the settlement completes.
    deps.failureStore = healthy;
    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });
    expect(recheckRows(db)).toHaveLength(1);
    const settled = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(settled.settled_ms).not.toBeNull();
  });

  test("a collect retry accounts the shipped recheck round once", async () => {
    // note: Attempt-keyed identity: a replay of the same refused round contributes
    // ONE durable record and ONE attribution line.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await seedPriorPublication(seedDb);
      await seedOpenTarget(seedDb);
      h.sandbox.recheckFileContent = "";
      h.sandbox.recheckStatusContent = JSON.stringify({
        schema: "mstar.recheck-status/v1",
        headSha: SHA,
        outcome: "failed",
        reason: "seat-failed",
        rejected: 0,
        rejected_row_ids: [],
        error: "session aborted",
      });
    });
    await sealStoredGateSecrets(db, [paidKey]);
    stubStoredEcho(db, echo);

    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });
    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    expect(h.logLines.filter((line) => line.fields.recheck_outcome !== undefined)).toHaveLength(1);
    expect(recheckRows(db)).toHaveLength(1);
  });

  test("a degraded parse diagnostic follows the ledger policy", async () => {
    // note: The stored/logged diagnostic is model-controlled text (unknown keys ride
    // the engine error), so it is redacted with the sealed set — not merely
    // shape+raw — before it reaches the row or the log.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false);
    await sealStoredGateSecrets(db, [paidKey]);
    stubStoredStdout(db, JSON.stringify({ ...VALID_OUTPUT, [echo]: true }));

    // The degraded body itself carries the form, so the gate refuses it — the parse
    // row was already written, which is exactly why it must be clean.
    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    const rows = db.raw.prepare("SELECT stage, error FROM review_failures WHERE head_sha = ?").all(SHA) as {
      stage: string;
      error: string;
    }[];
    const parseRow = rows.find((row) => row.stage === "parse");
    expect(parseRow).toBeDefined();
    expect(String(parseRow!.error)).not.toContain(echo);
    expect(String(parseRow!.error)).toContain("[REDACTED]");
    // Nothing this collect logged carries it either (the diagnostic rides the
    // degraded publication line on a body the gate clears).
    for (const line of h.logLines) expect(line.msg).not.toContain(echo);
  });

  test("a persisted launch is collected even when the App config no longer resolves", async () => {
    // note: The review step's output was never recorded (it died after the paid
    // result became durable), so the platform re-runs that step against an
    // already-persisted launch — on a host whose App config can no longer
    // complete. The replay owns no credentials and needs no config: collect
    // finishes on the sealed set, and nothing is settled as a failure.
    const paidKey = "sk-paid-session-1";
    const { db, resumed, ref, steps } = await paidWorkflowThenResumed("plain text", paidKey);
    db.raw.prepare("DELETE FROM bot_provider_keys").run();
    const replay = new Map([...steps].filter(([name]) => name === "prepare"));

    await runReviewAttemptWorkflow(resumed, ref, stepStore(replay), async () => {});

    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
    expect(resumed.runnerConfigs.size).toBe(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
  });

  test("a sealing fault fails the paid step and records no unsealed attempt", async () => {
    // note: A deployment whose envelope key is unusable cannot protect an outgoing
    // body. The paid step fails BEFORE it spends, through the existing failure
    // settlement — never by recording an attempt the gate could not protect.
    const { deps, db } = await makeDeps();
    deps.env = { ...deps.env, DASHBOARD_ENCRYPTION_KEY: "not-a-32-byte-key" };
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);

    // note: The settlement runs first and rethrows its cause once every effect is
    // durable — the delivery fails for real and a fresh delivery may retry.
    await expect(runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {})).rejects.toThrow(
      /DASHBOARD_ENCRYPTION_KEY is not valid base64/,
    );

    // The runner was never paid: the seal precedes the exec, so a sealing fault
    // costs nothing and cannot leave a paid result behind (the boundary the
    // paid-launch fence cases count).
    expect(h.sandbox.calls.filter((call) => RUNNER_CMDS.has(call.cmd))).toHaveLength(0);
    const failures = db.raw.prepare("SELECT error FROM review_failures WHERE head_sha = ?").all(SHA) as {
      error: string;
    }[];
    expect(failures.length).toBeGreaterThan(0);
    const row = db.raw
      .prepare("SELECT state, gate_secrets_enc, result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { state: string; gate_secrets_enc: string | null; result_json: string | null };
    expect(row.state).not.toBe("persisted");
    expect(row.result_json).toBeNull();
    expect(row.gate_secrets_enc).toBeNull();
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
  });

  test("a tampered envelope fails the collect instead of publishing", async () => {
    // note: An undecryptable set is a fault of the step (the Workflow retries it),
    // never an empty set that would certify an unscanned body.
    const { db, resumed, ref, prepared } = await paidThenResumed("plain text");
    const row = db.raw
      .prepare("SELECT gate_secrets_enc FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { gate_secrets_enc: string };
    const parts = row.gate_secrets_enc.split(".");
    const bytes = Buffer.from(parts[3]!, "base64");
    bytes[0] = bytes[0]! ^ 0xff;
    parts[3] = bytes.toString("base64");
    db.raw
      .prepare("UPDATE review_launches SET gate_secrets_enc = ? WHERE attempt_id = ?")
      .run(parts.join("."), ATTEMPT_ID);

    await expect(collectAttempt(resumed, ref, prepared)).rejects.toThrow(/secretbox: decrypt failed/);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
  });

  /**
   * note: The workflow-shaped resume: host A pays and the instance dies inside
   * `collect`, so only the database and the recorded step outputs survive; host B
   * keeps no credential cache and no resolved runner config.
   */
  async function paidWorkflowThenResumed(
    echo: string,
    paidKey = "sk-paid-session-1",
    seed?: (seedDb: TestD1) => Promise<void>,
  ): Promise<{ db: TestD1; resumed: ProcessDeps; ref: AttemptRef; steps: Map<string, unknown> }> {
    const { deps: paying, db } = await makeDeps();
    if (seed !== undefined) await seed(db);
    paying.runnerConfigs.set(TEST_RUNNER_KEY, {
      appCfg: { keys: { opencode: [paidKey] }, modelChain: "opencode/deepseek-v4.1-flash" },
      modelOverrides: undefined,
      customProviders: undefined,
    });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const steps = new Map<string, unknown>();
    const ref = makeRef(payload);
    await expect(
      runReviewAttemptWorkflow(paying, ref, stepStore(steps, "collect"), async () => {}),
    ).rejects.toThrow(INSTANCE_DIED);
    // The echo is written into the paid result: write-time redaction covers every
    // form of the values this host held, so a form it did not is the gate's case.
    stubStoredEcho(db, echo);
    const { deps: resumed } = await makeDeps({ db });
    resumed.runnerConfigs.clear();
    return { db, resumed, ref, steps };
  }

  /** A shipped, failed recheck round for the workflow-shaped fixtures. */
  const shippedFailedRound = async (seedDb: TestD1): Promise<void> => {
    await seedPriorPublication(seedDb);
    await seedOpenTarget(seedDb);
    h.sandbox.recheckFileContent = "";
    h.sandbox.recheckStatusContent = JSON.stringify({
      schema: "mstar.recheck-status/v1",
      headSha: SHA,
      outcome: "failed",
      reason: "seat-failed",
      rejected: 0,
      rejected_row_ids: [],
      error: "session aborted",
    });
  };

  test("the outer settlement cannot discharge a refusal whose recheck row is missing", async () => {
    // note: F-006 — the Workflow's terminal catch settles the attempt after the
    // collect rejects. The refused round's row is an OBLIGATION, so the settlement
    // lands the rest and leaves the attempt UNSETTLED until the row exists.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { db, resumed, ref, steps } = await paidWorkflowThenResumed(echo, paidKey, shippedFailedRound);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(ref.payload),
      attemptId: ATTEMPT_ID,
      payload: ref.payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 500,
      deadlineMs: ref.deadlineMs,
    });
    // The row can never be written on this host.
    const healthyStore = resumed.failureStore;
    const faulty = failureInsertFault(healthyStore, "recheck", "fail", Number.POSITIVE_INFINITY);
    resumed.failureStore = faulty.store;

    // The settlement runs (its effects land) and rethrows its cause, as documented.
    await expect(runReviewAttemptWorkflow(resumed, ref, stepStore(steps), async () => {})).rejects.toThrow(
      "recheck failure row insert lost",
    );

    expect(faulty.faults()).toBeGreaterThan(0);
    // The ordinary settlement landed; the round's row is still owed...
    const rows = db.raw.prepare("SELECT stage FROM review_failures WHERE head_sha = ?").all(SHA) as {
      stage: string;
    }[];
    expect(rows.some((row) => row.stage === "pipeline")).toBe(true);
    expect(recheckRows(db)).toHaveLength(0);
    // ...so the attempt is NOT settled.
    const unsettled = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(unsettled.settled_ms).toBeNull();
    // Recovery sees the same obligation: the attempt stays on the incomplete list.
    const incomplete = await listIncompleteSettlements(db as never, {
      settlingBeforeMs: Date.now() + 1,
      limit: 10,
    });
    expect(incomplete.map((row) => row.attemptId)).toContain(ATTEMPT_ID);

    // The collect retries on a healthy host: the row lands and the mark completes.
    resumed.failureStore = healthyStore;
    await runReviewAttemptWorkflow(resumed, ref, stepStore(steps), async () => {});
    expect(recheckRows(db)).toHaveLength(1);
    const settled = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(settled.settled_ms).not.toBeNull();
  });

  test("a committed recheck row whose reply was lost still emits its attribution line once", async () => {
    // note: F-007 — D1 commits and the reply is lost. The next collect sees the row
    // already there; the line's own fact (not the insert's change count) decides
    // delivery.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, shippedFailedRound);
    await sealStoredGateSecrets(db, [paidKey]);
    stubStoredEcho(db, echo);

    const lossy = failureInsertFault(deps.failureStore, "recheck", "commitThenFail");
    const healthy = deps.failureStore;
    deps.failureStore = lossy.store;
    await expect(collectAttempt(deps, ref, prepared)).rejects.toThrow("recheck failure row insert lost");
    expect(lossy.faults()).toBe(1);
    // The row committed, but its line was never emitted.
    expect(recheckRows(db)).toHaveLength(1);
    expect(h.logLines.filter((line) => line.fields.recheck_outcome !== undefined)).toHaveLength(0);

    deps.failureStore = healthy;
    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    expect(h.logLines.filter((line) => line.fields.recheck_outcome !== undefined)).toHaveLength(1);
    expect(recheckRows(db)).toHaveLength(1);
  });

  test("a degraded refusal retried after a recheck fault keeps one parse row", async () => {
    // note: F-008 — the parse diagnostic is attempt+stage keyed too: the immutable
    // stdout must not append a second row on the retry.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await shippedFailedRound(seedDb);
    });
    await sealStoredGateSecrets(db, [paidKey]);
    stubStoredStdout(db, `not a review ${echo}`);
    expect(prepared.recheckInput).toBeDefined();

    const healthy = deps.failureStore;
    const faulty = failureInsertFault(healthy, "recheck", "fail");
    deps.failureStore = faulty.store;
    await expect(collectAttempt(deps, ref, prepared)).rejects.toThrow("recheck failure row insert lost");
    expect(faulty.faults()).toBe(1);

    deps.failureStore = healthy;
    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    const stageRows = db.raw.prepare("SELECT stage FROM review_failures WHERE head_sha = ?").all(SHA) as {
      stage: string;
    }[];
    expect(stageRows.filter((row) => row.stage === "parse")).toHaveLength(1);
    expect(recheckRows(db)).toHaveLength(1);
  });

  test("a duty that cannot be recorded fails the refusal closed", async () => {
    // note: F-006 edge 1 — a refusal whose obligation cannot even be written must
    // not reach settlement: collect throws and the attempt stays unresolved.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, shippedFailedRound);
    await sealStoredGateSecrets(db, [paidKey]);
    stubStoredEcho(db, echo);
    const healthy = db as object;
    const faulting = new Proxy(healthy, {
      get(target, prop) {
        if (prop !== "prepare") return Reflect.get(target, prop);
        return (sql: string) => {
          if (sql.includes("INSERT INTO review_recheck_duties")) throw new Error("duty write lost");
          return (target as { prepare: (value: string) => unknown }).prepare(sql);
        };
      },
    });
    deps.env = { ...deps.env, DB: faulting as never };

    await expect(collectAttempt(deps, ref, prepared)).rejects.toThrow("duty write lost");
    // Nothing settled, no row, no line.
    expect(recheckRows(db)).toHaveLength(0);
    expect(h.logLines.filter((line) => line.fields.recheck_outcome !== undefined)).toHaveLength(0);
  });

  test("the route recovery pass finishes a stranded round and discharges the settlement", async () => {
    // note: F-006 edge 2 + F-009(a): the host wrote the duty and died before the row
    // and the line. The scheduled pass is the named owner: it writes the row, emits
    // the attribution once, and only then can the settlement discharge.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { db, resumed, ref, steps } = await paidWorkflowThenResumed(echo, paidKey, shippedFailedRound);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(ref.payload),
      attemptId: ATTEMPT_ID,
      payload: ref.payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 500,
      deadlineMs: ref.deadlineMs,
    });
    const healthyStore = resumed.failureStore;
    const faulty = failureInsertFault(healthyStore, "recheck", "fail", Number.POSITIVE_INFINITY);
    resumed.failureStore = faulty.store;
    await expect(runReviewAttemptWorkflow(resumed, ref, stepStore(steps), async () => {})).rejects.toThrow(
      "recheck failure row insert lost",
    );
    expect(recheckRows(db)).toHaveLength(0);

    // The dead host's settlement is now old enough for the recovery pass.
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = ? WHERE attempt_id = ?")
      .run(Date.now() - 60 * 60_000, ATTEMPT_ID);

    await reconcileReviewRoute(
      {
        DB: db as never,
        REVIEW_QUEUE: { send: async () => {} } as never,
        IDEMPOTENCY_KV: { get: async () => null, put: async () => {}, delete: async () => {} } as never,
        log: { info: (fields: Record<string, unknown>, msg: string) => h.testLog.info(fields as never, msg) },
      },
      Date.now(),
    );

    // The row, the attribution fact and the completion all land.
    expect(recheckRows(db)).toHaveLength(1);
    expect(h.logLines.filter((line) => line.msg.includes("replayed by the route recovery pass"))).toHaveLength(1);
    const settled = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(settled.settled_ms).not.toBeNull();
    // The duty is discharged.
    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM review_recheck_duties WHERE attempt_id = ?").get(ATTEMPT_ID),
    ).toMatchObject({ n: 0 });
  });

  test("a replay with the attribution fact present neither re-emits nor blocks discharge", async () => {
    // note: F-009(b): the fact — not the log call — is the correctness evidence. A
    // second collect must not duplicate the line, and a fault on the fact's write
    // path is never reached.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, shippedFailedRound);
    await sealStoredGateSecrets(db, [paidKey]);
    stubStoredEcho(db, echo);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(ref.payload),
      attemptId: ATTEMPT_ID,
      payload: ref.payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 500,
      deadlineMs: ref.deadlineMs,
    });

    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });
    expect(h.logLines.filter((line) => line.fields.recheck_outcome !== undefined)).toHaveLength(1);

    // Any further write to the attribution fact would fault, and must not be needed.
    const healthy = db as object;
    const faulting = new Proxy(healthy, {
      get(target, prop) {
        if (prop !== "prepare") return Reflect.get(target, prop);
        return (sql: string) => {
          if (sql.includes("INSERT INTO review_recheck_attributions")) throw new Error("fact write lost");
          return (target as { prepare: (value: string) => unknown }).prepare(sql);
        };
      },
    });
    deps.env = { ...deps.env, DB: faulting as never };

    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });
    expect(h.logLines.filter((line) => line.fields.recheck_outcome !== undefined)).toHaveLength(1);
    const settled = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(settled.settled_ms).not.toBeNull();
  });

  test("a clean review still publishes when the round accounting cannot be stored", async () => {
    // note: F-010 — on the publish lane the WHOLE accounting is best-effort: a
    // cleared review stages and publishes regardless.
    const paidKey = "sk-paid-session-1";
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await seedPriorPublication(seedDb);
      await seedOpenTarget(seedDb);
      h.sandbox.recheckFileContent = "";
      h.sandbox.recheckStatusContent = JSON.stringify({
        schema: "mstar.recheck-status/v1",
        headSha: SHA,
        outcome: "failed",
        reason: "seat-failed",
        rejected: 0,
        rejected_row_ids: [],
        error: "session aborted",
      });
    });
    await sealStoredGateSecrets(db, [paidKey]);
    const healthy = db as object;
    const faulting = new Proxy(healthy, {
      get(target, prop) {
        if (prop !== "prepare") return Reflect.get(target, prop);
        return (sql: string) => {
          if (sql.includes("review_recheck")) throw new Error("accounting store lost");
          return (target as { prepare: (value: string) => unknown }).prepare(sql);
        };
      },
    });
    deps.env = { ...deps.env, DB: faulting as never };

    const collected = await collectAttempt(deps, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    expect(h.logLines.some((line) => line.msg.includes("continuing to publish"))).toBe(true);
    const staged = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?")
      .get(SHA) as { n: number };
    expect(staged.n).toBe(1);
    // And it PUBLISHES: the accounting store never gates the publication lane.
    const { deps: publishing } = await makeDeps({ db });
    expect(await publishAttempt(publishing, ref, collected.collected.publicationId)).toMatchObject({ outcome: { kind: "ok" } });
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
    expect(h.logLines.some((line) => line.msg.includes("publication-unknown"))).toBe(false);
  });

  test("a degraded warning carries the redacted diagnostic, not the short encoded form", async () => {
    // note: F-008 — the gate-CLEARED degraded path logs its diagnostic; a short
    // encoding the publication gate cannot match (below its substring floor) must
    // still be redacted in that warning.
    const shortKey = "xy";
    const shortEncoded = Buffer.from(shortKey, "utf8").toString("base64");
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false);
    await sealStoredGateSecrets(db, [shortKey]);
    stubStoredStdout(db, JSON.stringify({ ...VALID_OUTPUT, [shortEncoded]: true }));

    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "degraded" } });

    const warning = h.logLines.find((line) => line.msg.includes("review degraded"));
    expect(warning).toBeDefined();
    expect(warning!.msg).not.toContain(shortEncoded);
    expect(warning!.msg).toContain("[REDACTED]");
  });

  test("a duty-registration fault leaves the refusal pending until recovery finishes it", async () => {
    // note: Rulings 1+2 — the refusal MARKER is written first, so a duty that never
    // commits cannot make the refusal look like an ordinary failure: the settlement
    // stays open and the recovery pass discharges it.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { db, resumed, ref, steps } = await paidWorkflowThenResumed(echo, paidKey, shippedFailedRound);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(ref.payload),
      attemptId: ATTEMPT_ID,
      payload: ref.payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 500,
      deadlineMs: ref.deadlineMs,
    });
    const faulting = new Proxy(db as object, {
      get(target, prop) {
        if (prop !== "prepare") return Reflect.get(target, prop);
        return (sql: string) => {
          if (sql.includes("INSERT INTO review_recheck_duties")) throw new Error("duty registration lost");
          return (target as { prepare: (value: string) => unknown }).prepare(sql);
        };
      },
    });
    resumed.env = { ...resumed.env, DB: faulting as never };
    await expect(runReviewAttemptWorkflow(resumed, ref, stepStore(steps), async () => {})).rejects.toThrow(
      "duty registration lost",
    );

    // Marker present, duty absent, nothing settled and no row.
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_refusal_pending WHERE attempt_id = ?").get(ATTEMPT_ID)).toMatchObject({ n: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_recheck_duties WHERE attempt_id = ?").get(ATTEMPT_ID)).toMatchObject({ n: 0 });
    expect(recheckRows(db)).toHaveLength(0);
    const unsettled = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(unsettled.settled_ms).toBeNull();

    // Recovery registers the duty, emits the attribution and discharges.
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = ? WHERE attempt_id = ?")
      .run(Date.now() - 60 * 60_000, ATTEMPT_ID);
    await reconcileReviewRoute(
      {
        DB: db as never,
        REVIEW_QUEUE: { send: async () => {} } as never,
        IDEMPOTENCY_KV: { get: async () => null, put: async () => {}, delete: async () => {} } as never,
        log: { info: (fields: Record<string, unknown>, msg: string) => h.testLog.info(fields as never, msg) },
      },
      Date.now(),
    );
    expect(h.logLines.filter((line) => line.msg.includes("replayed by the route recovery pass"))).toHaveLength(1);
    const settled = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(settled.settled_ms).not.toBeNull();
    // Both markers are discharged.
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_refusal_pending WHERE attempt_id = ?").get(ATTEMPT_ID)).toMatchObject({ n: 0 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_recheck_duties WHERE attempt_id = ?").get(ATTEMPT_ID)).toMatchObject({ n: 0 });
  });

  test("a recovery pass with no log sink leaves the claim unstamped", async () => {
    // note: Ruling 6 — the round's writes come BEFORE any claim, so a fault there
    // never orphans a stamped claim.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { db, resumed, ref, steps } = await paidWorkflowThenResumed(echo, paidKey, shippedFailedRound);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(ref.payload),
      attemptId: ATTEMPT_ID,
      payload: ref.payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 500,
      deadlineMs: ref.deadlineMs,
    });
    const healthyStore = resumed.failureStore;
    const faulty = failureInsertFault(healthyStore, "recheck", "fail", Number.POSITIVE_INFINITY);
    resumed.failureStore = faulty.store;
    await expect(runReviewAttemptWorkflow(resumed, ref, stepStore(steps), async () => {})).rejects.toThrow();
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = ? WHERE attempt_id = ?")
      .run(Date.now() - 60 * 60_000, ATTEMPT_ID);
    const stampsBefore = h.kvPuts.filter((put) => put.key.startsWith("idem:")).length;

    await reconcileReviewRoute(
      {
        DB: db as never,
        REVIEW_QUEUE: { send: async () => {} } as never,
        IDEMPOTENCY_KV: { get: async () => null, put: async () => {}, delete: async () => {} } as never,
      },
      Date.now(),
    );

    // The round could not be finished, so the pass claimed and settled nothing.
    expect(h.kvPuts.filter((put) => put.key.startsWith("idem:"))).toHaveLength(stampsBefore);
    const handoff = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(handoff.settled_ms).toBeNull();
  });

  test("a never-claimed replay does no config or mint work", async () => {
    // note: Ruling 7 — with no launch row at all the attempt cannot pay, so the
    // phase reports it without resolving a config or minting a token.
    const { deps } = await makeDeps();
    deps.runnerConfigs.clear();
    const ref = makeRef(makePayload());
    const mintsBefore = h.commenterCalls.filter((call) => call.op === "token").length;

    await expect(reviewAttempt(deps, ref, {} as PreparedAttempt)).rejects.toThrow(/non-payable/);
    expect(h.commenterCalls.filter((call) => call.op === "token")).toHaveLength(mintsBefore);
    expect(deps.runnerConfigs.size).toBe(0);
  });

  test("a resumed collect opens the paid session's sealed set and refuses the encoded echo", async () => {
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { db, resumed, ref, steps } = await paidWorkflowThenResumed(echo, paidKey);
    const launch = db.raw
      .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { result_json: string };
    expect(launch.result_json).toContain(echo);
    expect(resumed.credentials.size).toBe(0);

    await runReviewAttemptWorkflow(resumed, ref, stepStore(steps), async () => {});

    // note: Refused WITH credentials — the resumed host opens the paid session's own
    // set from the attempt row, so the encoded echo is a credential form again.
    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(true);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    const failure = db.raw.prepare("SELECT error FROM review_failures WHERE head_sha = ?").all(SHA) as {
      error: string;
    }[];
    expect(failure.some((row) => row.error.includes("publish gate refused"))).toBe(true);
  });

  test("a gate-refused review still accounts its recheck round", async () => {
    // note: The round SENT rows and lost its document, so it owes an attribution line
    // and a shipped-failure row — and it owes them even when the gate refuses the
    // body. The refusal settlement is a real failure; the accounting rides with it.
    const echo = ECHOES.base64;
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await seedPriorPublication(seedDb);
      await seedOpenTarget(seedDb);
    });
    await sealStoredGateSecrets(db, [KEY]);
    stubStoredEcho(db, echo);
    expect(prepared.targets.length).toBeGreaterThan(0);
    expect(prepared.recheckInput).toBeDefined();

    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    // The gate refused, and nothing was staged or posted.
    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(true);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?").get(SHA)).toMatchObject({ n: 0 });
    // The round's own attribution line is in the ledger all the same (its message
    // depends on the round's outcome; the field is the stable marker).
    expect(h.logLines.filter((line) => line.fields.recheck_outcome !== undefined)).toHaveLength(1);
    const rows = db.raw.prepare("SELECT stage FROM review_failures WHERE head_sha = ?").all(SHA) as {
      stage: string;
    }[];
    expect(rows.filter((row) => row.stage === "recheck")).toHaveLength(1);
  });

  test("a gate-refused review redacts the recheck status text with the sealed set", async () => {
    // note: The seat's own `reason`/`error` are MODEL text: an encoded echo of a
    // sealed credential must not reach the attribution line or the failure row.
    const paidKey = "sk-paid-session-1";
    const echo = Buffer.from(paidKey, "utf8").toString("base64");
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await seedPriorPublication(seedDb);
      await seedOpenTarget(seedDb);
      // The seat wrote no document and said why — before the paid step reads it.
      h.sandbox.recheckFileContent = "";
      h.sandbox.recheckStatusContent = JSON.stringify({
        schema: "mstar.recheck-status/v1",
        headSha: SHA,
        outcome: "failed",
        reason: "seat-failed",
        rejected: 0,
        rejected_row_ids: [],
        error: `dump ${echo}`,
      });
    });
    await sealStoredGateSecrets(db, [paidKey]);
    stubStoredEcho(db, echo);
    expect(prepared.recheckInput).toBeDefined();

    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    // Refused, and the round is still accounted.
    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(true);
    const attributed = h.logLines.find((line) => line.fields.recheck_outcome !== undefined)!;
    expect(attributed).toBeDefined();
    const rows = db.raw.prepare("SELECT stage, error FROM review_failures WHERE head_sha = ?").all(SHA) as {
      stage: string;
      error: string;
    }[];
    const recheckRow = rows.find((row) => row.stage === "recheck");
    expect(recheckRow).toBeDefined();

    // Neither artifact carries a recognizable credential form. `reason` is a
    // validated vocabulary value (no free text), the free-text `error` is redacted.
    expect(attributed.fields.recheck_reason).toBe("seat-failed");
    for (const text of [String(attributed.fields.recheck_error), String(recheckRow!.error)]) {
      expect(text).not.toContain(echo);
      expect(text).toContain("[REDACTED]");
    }
  });

  test("a short sealed key embedded in the seat's text is redacted in both artifacts", async () => {
    // note: A short raw credential is exact-leaf only for the GATE (its anti-false-
    // positive rule). The ledger we write has the opposite cost: over-redaction is
    // cheap, a durable leak is not.
    const shortKey = "k5-ab";
    const encoded = Buffer.from(shortKey, "utf8").toString("base64");
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await seedPriorPublication(seedDb);
      await seedOpenTarget(seedDb);
      h.sandbox.recheckFileContent = "";
      h.sandbox.recheckStatusContent = JSON.stringify({
        schema: "mstar.recheck-status/v1",
        headSha: SHA,
        outcome: "failed",
        reason: "seat-failed",
        rejected: 0,
        rejected_row_ids: [],
        error: `seat dump ${shortKey} and ${encoded} end`,
      });
    });
    await sealStoredGateSecrets(db, [shortKey]);
    stubStoredEcho(db, encoded);
    expect(prepared.recheckInput).toBeDefined();

    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    // Refused, and the round is still accounted.
    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(true);
    const attributed = h.logLines.find((line) => line.fields.recheck_outcome !== undefined)!;
    const rows = db.raw.prepare("SELECT stage, error FROM review_failures WHERE head_sha = ?").all(SHA) as {
      stage: string;
      error: string;
    }[];
    const recheckRow = rows.find((row) => row.stage === "recheck");
    expect(recheckRow).toBeDefined();

    // No occurrence of the short key — raw mid-text or encoded — survives.
    for (const text of [String(attributed.fields.recheck_error), String(recheckRow!.error)]) {
      expect(text).not.toContain(shortKey);
      expect(text).not.toContain(encoded);
      expect(text).toContain("[REDACTED]");
    }
  });

  test("a short encoded credential form embedded in the seat's text is redacted", async () => {
    // note: An encoding under the gate's six-character substring floor is whole-leaf
    // for the GATE; the ledger removes it wherever it appears.
    const shortKey = "xy";
    const shortEncoded = Buffer.from(shortKey, "utf8").toString("base64");
    const longKey = "sk-paid-session-1";
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await seedPriorPublication(seedDb);
      await seedOpenTarget(seedDb);
      h.sandbox.recheckFileContent = "";
      h.sandbox.recheckStatusContent = JSON.stringify({
        schema: "mstar.recheck-status/v1",
        headSha: SHA,
        outcome: "failed",
        reason: "seat-failed",
        rejected: 0,
        rejected_row_ids: [],
        error: `seat dump ${shortEncoded} end`,
      });
    });
    await sealStoredGateSecrets(db, [shortKey, longKey]);
    stubStoredEcho(db, Buffer.from(longKey, "utf8").toString("base64"));
    expect(prepared.recheckInput).toBeDefined();

    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    // Refused, and the round is still accounted.
    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(true);
    const attributed = h.logLines.find((line) => line.fields.recheck_outcome !== undefined)!;
    const rows = db.raw.prepare("SELECT stage, error FROM review_failures WHERE head_sha = ?").all(SHA) as {
      stage: string;
      error: string;
    }[];
    const recheckRow = rows.find((row) => row.stage === "recheck");
    expect(recheckRow).toBeDefined();

    // Neither the short raw key nor its encoding survives in either artifact.
    for (const text of [String(attributed.fields.recheck_error), String(recheckRow!.error)]) {
      expect(text).not.toContain(shortEncoded);
      expect(text).not.toContain(shortKey);
      expect(text).toContain("[REDACTED]");
    }
  });

  test("a refused review with no sealed set withholds the recheck status text", async () => {
    // note: Without the exact set nothing can be certified, so the seat's text is not
    // emitted at all — the round is still accounted by its counts.
    const unrecognized = "unrecognized-seat-token-9f2c";
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await seedPriorPublication(seedDb);
      await seedOpenTarget(seedDb);
      h.sandbox.recheckFileContent = "";
      h.sandbox.recheckStatusContent = JSON.stringify({
        schema: "mstar.recheck-status/v1",
        headSha: SHA,
        outcome: "failed",
        reason: "seat-failed",
        rejected: 0,
        rejected_row_ids: [],
        error: `dump ${unrecognized}`,
      });
    });
    // A pre-envelope attempt: the gate refuses it, and no set can be applied.
    db.raw.prepare("UPDATE review_launches SET gate_secrets_enc = NULL WHERE attempt_id = ?").run(ATTEMPT_ID);

    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(true);
    const attributed = h.logLines.find((line) => line.fields.recheck_outcome !== undefined)!;
    expect(attributed.fields.recheck_reason).toBeNull();
    expect(attributed.fields.recheck_error).toBeNull();
    const rows = db.raw.prepare("SELECT stage, error FROM review_failures WHERE head_sha = ?").all(SHA) as {
      stage: string;
      error: string;
    }[];
    const recheckRow = rows.find((row) => row.stage === "recheck");
    expect(recheckRow).toBeDefined();
    expect(recheckRow!.error).not.toContain(unrecognized);
    expect(recheckRow!.error).toContain("withheld");
  });

  test("a clean collect accounts its recheck round exactly once", async () => {
    // note: Moving the accounting ahead of the gate must not double-fire it.
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await seedPriorPublication(seedDb);
      await seedOpenTarget(seedDb);
    });
    expect(prepared.recheckInput).toBeDefined();

    const collected = await collectAttempt(deps, ref, prepared);
    expect(collected.kind).toBe("collected");
    expect(h.logLines.filter((line) => line.fields.recheck_outcome !== undefined)).toHaveLength(1);
    const rows = db.raw.prepare("SELECT stage FROM review_failures WHERE head_sha = ?").all(SHA) as {
      stage: string;
    }[];
    expect(rows.filter((row) => row.stage === "recheck")).toHaveLength(1);
  });

  test("a short key equal to trusted marker text is not refused", async () => {
    // The body always carries `mstar-inspector` markers; the raw spelling of a
    // short key is exact-leaf redaction's job, never the publish gate's.
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false);
    await sealStoredGateSecrets(db, ["mstar"]);
    const collected = await collectAttempt(deps, ref, prepared);
    expect(collected.kind).toBe("collected");
    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(false);
  });

  test("a key whose hex collides with the commit SHA does not refuse a clean review", async () => {
    const key = String.fromCharCode(0x01, 0x23, 0x45);
    expect(Buffer.from(key, "utf8").toString("hex")).toBe(SHA.slice(0, 6));
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false);
    await sealStoredGateSecrets(db, [key]);

    const collected = await collectAttempt(deps, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(false);
    const { deps: publishing } = await makeDeps({ db });
    expect(await publishAttempt(publishing, ref, collected.collected.publicationId)).toMatchObject({ outcome: { kind: "ok" } });
    const send = h.commenterCalls.find((call) => call.op === "post-prepared");
    const body = (send?.args as { body: string } | undefined)?.body ?? "";
    expect(body).toContain(`Round 1 · \`${SHA.slice(0, 7)}\``);
    expect(body).not.toContain(`commit ${SHA.slice(0, 7)}`);
    expect(body).toContain(`sha=${SHA}`);
  });

  test("a prior finding's title carrying an encoded echo is caught by the gate", async () => {
    const echo = ECHOES.base64;
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false, async (seedDb) => {
      await seedPriorPublication(seedDb);
      await seedOpenTarget(seedDb, { original: { title: `prior echo ${echo}` } });
    });
    await sealStoredGateSecrets(db, [KEY]);

    expect(prepared.targets.some((target) => target.original.title.includes(echo))).toBe(true);
    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });
    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(true);
    const staged = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?")
      .get(SHA) as { n: number };
    expect(staged.n).toBe(0);
  });

  test("a redacted suggestion is removed before publish", async () => {
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false);
    const launch = db.raw
      .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { result_json: string };
    const execution = JSON.parse(launch.result_json) as { run: { stdout: string; exitCode: number } };
    const output = JSON.parse(execution.run.stdout) as typeof VALID_OUTPUT;
    output.findings[0]!.body = 'before\n```suggestion\nconst key = "sk-test";\n```\nafter';
    execution.run.stdout = JSON.stringify(output);
    db.raw
      .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
      .run(JSON.stringify(execution), ATTEMPT_ID);

    const collected = await collectAttempt(deps, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    const publication = db.raw
      .prepare("SELECT payload_json FROM review_publications WHERE id = ?")
      .get(collected.collected.publicationId) as { payload_json: string };
    const payload = JSON.parse(publication.payload_json) as {
      artifact: { payload: { findings: Array<{ body: string }> } };
    };
    const body = payload.artifact.payload.findings[0]!.body;
    expect(body).not.toContain("```suggestion");
    expect(body).toContain("before");
    expect(body).toContain("after");
  });

  async function storedOriginalAfterPublish(
    mutate: (finding: Record<string, unknown>) => void,
  ): Promise<string> {
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false);
    const launch = db.raw
      .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { result_json: string };
    const execution = JSON.parse(launch.result_json) as { run: { stdout: string; exitCode: number } };
    const output = JSON.parse(execution.run.stdout) as { findings: Array<Record<string, unknown>> };
    mutate(output.findings[0]!);
    execution.run.stdout = JSON.stringify(output);
    db.raw
      .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
      .run(JSON.stringify(execution), ATTEMPT_ID);

    const collected = await collectAttempt(deps, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    const { deps: publishing } = await makeDeps({ db });
    expect(await publishAttempt(publishing, ref, collected.collected.publicationId)).toMatchObject({ outcome: { kind: "ok" } });
    const row = db.raw.prepare("SELECT original_json FROM review_findings").get() as { original_json: string };
    return row.original_json;
  }

  test("projectOriginalFinding persists a non-blank finding fix into original_json", async () => {
    const raw = await storedOriginalAfterPublish((finding) => {
      finding.fix = "Check the payload before dereferencing.";
    });
    expect(JSON.parse(raw).fix).toBe("Check the payload before dereferencing.");
  });

  test("original_json keeps the exact 8-key JSON when fix is absent or blank", async () => {
    const expected = {
      title: "Fractional expiry comparison",
      body: "echo plain text",
      filePath: "src/auth.ts",
      lineStart: 21,
      lineEnd: 21,
      mergeClass: "should-fix",
      category: "bug",
      fingerprintHint: null,
    };
    const expectExactKeys = (raw: string): void => {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      expect(parsed).toEqual(expected);
      expect(Object.keys(parsed).sort()).toEqual(Object.keys(expected).sort());
      expect(Object.hasOwn(parsed, "fix")).toBe(false);
    };
    expectExactKeys(await storedOriginalAfterPublish(() => {}));
    expectExactKeys(
      await storedOriginalAfterPublish((finding) => {
        finding.fix = "  \n\t ";
      }),
    );
  });

  test("an all-redacted fenced suggestion fix persists no fix key", async () => {
    const raw = await storedOriginalAfterPublish((finding) => {
      finding.fix = '```suggestion\nconst token = "sk-live-secret-1234567890";\n```';
    });
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.hasOwn(parsed, "fix")).toBe(false);
    expect(Object.keys(parsed).sort()).toEqual(
      ["body", "category", "filePath", "fingerprintHint", "lineEnd", "lineStart", "mergeClass", "title"].sort(),
    );
  });

  test("a partially redacted fix retaining non-blank text still persists", async () => {
    const raw = await storedOriginalAfterPublish((finding) => {
      finding.fix = "Replace sk-live-secret-1234567890 with an env lookup, then\n```suggestion\nconst token = \"sk-live-secret-1234567890\";\n```";
    });
    const fix = JSON.parse(raw).fix as string;
    expect(typeof fix).toBe("string");
    expect(fix).toContain(REDACTED);
    expect(fix).not.toContain("sk-live-secret-1234567890");
    expect(fix).not.toContain("```suggestion");
    expect(fix).toContain("with an env lookup");
  });

  test("projectOriginalFinding secret-redacts, drops redacted suggestions, and clamps fix", async () => {
    const secretFixed = await storedOriginalAfterPublish((finding) => {
      finding.fix = "Replace sk-live-secret-1234567890 with an env lookup.";
    });
    expect(secretFixed).not.toContain("sk-live-secret-1234567890");
    expect(JSON.parse(secretFixed).fix).toContain(REDACTED);

    const suggestionFixed = await storedOriginalAfterPublish((finding) => {
      finding.fix = 'Use this:\n```suggestion\nconst token = "sk-live-secret-1234567890";\n```\nafter';
    });
    const dropped = JSON.parse(suggestionFixed).fix as string;
    expect(dropped).not.toContain("```suggestion");
    expect(dropped).not.toContain(REDACTED);
    expect(dropped).toContain("after");

    const clampedRaw = await storedOriginalAfterPublish((finding) => {
      finding.fix = "Z".repeat(FINDING_BODY_MAX + 20);
    });
    const clamped = JSON.parse(clampedRaw).fix as string;
    expect(clamped.length).toBeLessThanOrEqual(FINDING_BODY_MAX);
    expect(clamped.endsWith("…")).toBe(true);
  });

  test("a fix reduced to the omission sentinel by clamping persists no fix key", async () => {
    const raw = await storedOriginalAfterPublish((finding) => {
      finding.fix = `\`\`\`js\n${"Z".repeat(FINDING_BODY_MAX + 20)}`;
    });
    expect(Object.hasOwn(JSON.parse(raw) as Record<string, unknown>, "fix")).toBe(false);
  });

  test("an inline line comment carries no suggestion fence after a redaction", async () => {
    h.sandbox.diffStdout = VALID_DIFF;
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false);
    const launch = db.raw
      .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { result_json: string };
    const execution = JSON.parse(launch.result_json) as { run: { stdout: string; exitCode: number } };
    const output = JSON.parse(execution.run.stdout) as typeof VALID_OUTPUT;
    output.findings[0]!.body = 'before\n```suggestion\nconst key = "sk-test";\n```\nafter';
    execution.run.stdout = JSON.stringify(output);
    db.raw
      .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
      .run(JSON.stringify(execution), ATTEMPT_ID);

    const collected = await collectAttempt(deps, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    const publication = db.raw
      .prepare("SELECT payload_json FROM review_publications WHERE id = ?")
      .get(collected.collected.publicationId) as { payload_json: string };
    const payload = JSON.parse(publication.payload_json) as {
      lineIntents: Array<{ body: string }>;
    };
    const inline = payload.lineIntents.map((intent) => intent.body).join("\n");
    expect(payload.lineIntents.length).toBeGreaterThan(0);
    // The PATCH ITSELF is gone from both carriers — not merely its fence marker: a
    // path that stripped the fence and kept the code would still leak the change.
    const artifact = (
      JSON.parse(publication.payload_json) as {
        artifact: { payload: { findings: Array<{ body: string }> } };
      }
    ).artifact.payload.findings[0]!.body;
    for (const text of [artifact, inline]) {
      expect(text).not.toContain("const key =");
      expect(text).not.toContain("```");
    }
    expect(inline).toContain("after");
  });

  test("the inline render counts its generated heading against the same body budget", async () => {
    // note: The artifact body carries the explanation alone, so it may use the whole
    // budget; the inline comment prefixes a generated heading (title + merge-class
    // tag), and that heading is spent from the SAME budget — the retained explanation
    // is shorter, and the text never exceeds the limit.
    h.sandbox.diffStdout = VALID_DIFF;
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false);
    const explanation = "Z".repeat(FINDING_BODY_MAX - 10);
    const suggestion = '```suggestion\nconst key = "sk-test";\n```';
    const launch = db.raw
      .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { result_json: string };
    const execution = JSON.parse(launch.result_json) as { run: { stdout: string; exitCode: number } };
    const output = JSON.parse(execution.run.stdout) as typeof VALID_OUTPUT;
    output.findings[0]!.body = `${suggestion}\n${explanation}`;
    execution.run.stdout = JSON.stringify(output);
    db.raw
      .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
      .run(JSON.stringify(execution), ATTEMPT_ID);

    const collected = await collectAttempt(deps, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    const publication = db.raw
      .prepare("SELECT payload_json FROM review_publications WHERE id = ?")
      .get(collected.collected.publicationId) as { payload_json: string };
    const payload = JSON.parse(publication.payload_json) as {
      artifact: { payload: { findings: Array<{ body: string }> } };
      lineIntents: Array<{ body: string }>;
    };

    const artifactBody = payload.artifact.payload.findings[0]!.body;
    expect(artifactBody).toBe(explanation);
    expect(artifactBody.length).toBeLessThanOrEqual(FINDING_BODY_MAX);

    expect(payload.lineIntents.length).toBeGreaterThan(0);
    const inline = payload.lineIntents.map((intent) => intent.body).join("\n");
    // The heading is inside the budget, so the inline text fills it and clamps the
    // explanation the artifact kept whole.
    expect(inline.length).toBeLessThanOrEqual(FINDING_BODY_MAX);
    expect(inline).toContain(explanation.slice(0, 200));
    expect(inline.includes(explanation)).toBe(false);
    expect(inline.endsWith("…")).toBe(true);
  });

  test("the suggestion is dropped before the clamp, so the explanation stays intact", async () => {
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false);
    const explanation = "Z".repeat(FINDING_BODY_MAX - 10);
    const suggestion = '```suggestion\nconst key = "sk-test";\n```';
    const launch = db.raw
      .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { result_json: string };
    const execution = JSON.parse(launch.result_json) as { run: { stdout: string; exitCode: number } };
    const output = JSON.parse(execution.run.stdout) as typeof VALID_OUTPUT;
    output.findings[0]!.body = `${suggestion}\n${explanation}`;
    execution.run.stdout = JSON.stringify(output);
    db.raw
      .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
      .run(JSON.stringify(execution), ATTEMPT_ID);

    const collected = await collectAttempt(deps, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    const publication = db.raw
      .prepare("SELECT payload_json FROM review_publications WHERE id = ?")
      .get(collected.collected.publicationId) as { payload_json: string };
    const payload = JSON.parse(publication.payload_json) as {
      artifact: { payload: { findings: Array<{ body: string }> } };
    };
    const body = payload.artifact.payload.findings[0]!.body;
    expect(body).toBe(explanation);
    expect(body.length).toBeLessThanOrEqual(FINDING_BODY_MAX);
  });

  async function brokenStdout(echo: string, whole = false) {
    const { deps, db, ref, prepared } = await reviewedEcho("plain text", false);
    const launch = db.raw
      .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { result_json: string };
    const execution = JSON.parse(launch.result_json) as { run: { stdout: string; exitCode: number } };
    execution.run.stdout = whole ? echo : `not a review ${echo}`;
    db.raw
      .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
      .run(JSON.stringify(execution), ATTEMPT_ID);
    return { deps, db, ref, prepared };
  }

  test("the degraded publish path refuses a body carrying an encoded echo", async () => {
    const { deps, db, ref, prepared } = await brokenStdout(ECHOES.base64);
    await sealStoredGateSecrets(db, [KEY]);
    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });

    expect(h.commenterCalls.filter((call) => call.op === "post-prepared-degraded")).toHaveLength(0);
    const staged = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?")
      .get(SHA) as { n: number };
    expect(staged.n).toBe(0);
    const handoff = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(handoff.settled_ms).not.toBeNull();
  });

  test("a resumed degraded publish runs the gate from the paid session's sealed set", async () => {
    const { deps, ref, prepared } = await brokenStdout(ECHOES.base64);
    // note: The attempt row carries the paid session's own set, whose keys the
    // echo does not encode — so it publishes.
    const collected = await collectAttempt(deps, ref, prepared);
    expect(collected.kind).toBe("settled");
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared-degraded")).toHaveLength(1);
    expect(h.logLines.some((line) => line.msg.includes("publish gate refused"))).toBe(false);
  });

  test("the degraded gate exact-matches an encoding that is the whole stdout", async () => {
    const key = "{";
    const echo = Buffer.from(key).toString("base64url");
    expect(echo).toBe("ew");
    const { deps, db, ref, prepared } = await brokenStdout(echo, true);
    await sealStoredGateSecrets(db, [key]);

    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "ok" } });
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared-degraded")).toHaveLength(0);
    const staged = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?")
      .get(SHA) as { n: number };
    expect(staged.n).toBe(0);
  });

  test("an unproven failure settlement is not reported as a settled collect", async () => {
    const { deps, db, ref, prepared } = await reviewedEcho(ECHOES.base64, false);
    const launch = db.raw
      .prepare("SELECT result_json FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { result_json: string };
    const execution = JSON.parse(launch.result_json) as { run: { stdout: string; exitCode: number } };
    const output = JSON.parse(execution.run.stdout) as typeof VALID_OUTPUT;
    output.findings[0]!.body = `echo ${ECHOES.base64}`;
    execution.run.stdout = JSON.stringify(output);
    db.raw
      .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
      .run(JSON.stringify(execution), ATTEMPT_ID);

    await sealStoredGateSecrets(db, [KEY]);
    // A live launch row plus an unwritable failure row: the failure settlement
    // returns `unknown` instead of certifying an outcome it cannot prove.
    deps.env = { ...deps.env, DB: failingFailureRowBatch(deps.env.DB) as never };

    expect(await collectAttempt(deps, ref, prepared)).toEqual({ kind: "settled", outcome: { kind: "unknown" } });
    const handoff = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(handoff.settled_ms).toBeNull();
    const staged = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?")
      .get(SHA) as { n: number };
    expect(staged.n).toBe(0);
    const pending = await listIncompleteSettlements(db as never, {
      settlingBeforeMs: Date.now() + 1,
      limit: 10,
    });
    expect(pending.some((row) => row.attemptId === ATTEMPT_ID)).toBe(true);
  });
});

/**
 * A database whose publication PROOF write refuses, and only that statement:
 * the send itself completed, so the fault is exactly the "comment exists, proof
 * does not" window the publication lane has to own.
 */
function proofWriteFaults(base: D1Like): D1Like {
  const wrap = (sql: string, statement: D1StatementLike): D1StatementLike => ({
    bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
    first: () => statement.first(),
    all: () => statement.all(),
    run: async () => {
      if (sql.includes("SET phase = 'confirmed', proof_json = ?")) throw new Error("proof store unavailable");
      return statement.run();
    },
  });
  return {
    prepare: (sql: string) => wrap(sql, base.prepare(sql)),
    batch: (statements) => base.batch(statements),
  };
}

describe("design D6 — a terminal outcome crosses the step boundary as data", () => {
  /**
   * note: The step double replays a cached `failed` record: the callback never
   * runs again, so a replay sees the SAME record and no phase work.
   */
  function replayStep(store: Map<string, unknown>, onRun: (name: string) => void): WorkflowStep {
    return {
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
        if (store.has(name)) return store.get(name);
        onRun(name);
        const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
          ctx: unknown,
        ) => Promise<unknown>;
        const output = await callback({ step: { name, count: 1 }, attempt: 1, config: {} });
        store.set(name, output);
        return output;
      },
      sleep: async () => {},
      sleepUntil: async () => {},
      waitForEvent: async (): Promise<never> => {
        throw Object.assign(new Error("the replay step store does not wait for events"), { name: "WorkflowTimeoutError" });
      },
    } as unknown as WorkflowStep;
  }

  test("a cached `failed` record replays without re-invoking the phase, and cleanup decides from the row", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = "not a verdict";
    h.commenterState.preparedDegradedError = new PublicationDeadlineSpent(
      "create comment: the attempt's frozen deadline passed 5ms ago — nothing was sent",
    );
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const prepared = await prepareAttempt(deps, ref);
    if (prepared.kind !== "prepared") throw new Error(`prepare did not hand off: ${prepared.kind}`);
    const reviewed = await reviewAttempt(deps, ref, prepared.prepared);
    if ("failure" in reviewed) throw new Error("the paid step failed unexpectedly");
    // The collect's budget stop is the record that will be replayed.
    const failed = await collectAttempt(deps, ref, prepared.prepared);
    if (!("failure" in failed)) throw new Error(`collect did not fail: ${failed.kind}`);
    expect(failed.failure.class).toBe("budget");

    // The prepare step's recorded result is the artifact REFERENCE, not the input:
    // build it from the admission the prepare phase recorded.
    const admissionLeaf = db.raw
      .prepare("SELECT payload_json -> '$.knownInputAdmission' AS leaf FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { leaf: string | null };
    if (admissionLeaf.leaf === null) throw new Error("prepare did not record its admission");
    const admission = JSON.parse(admissionLeaf.leaf) as { headSha: string; bytes: number; digest: string };
    const store = new Map<string, unknown>([
      [
        "prepare",
        {
          kind: "prepared",
          artifact: {
            attemptId: ATTEMPT_ID,
            headSha: admission.headSha,
            bytes: admission.bytes,
            digest: admission.digest,
          },
        },
      ],
      ["launch-runner", { kind: "launched", launchNonce: "nonce", gateSecretsEnc: "sealed" }],
      ["settle-runner", reviewed],
      ["generation-fence", { current: true }],
      ["collect", failed],
    ]);
    const ran: string[] = [];
    const { deps: first } = await makeDeps({ db });
    await runReviewAttemptWorkflow(first, ref, replayStep(store, (name) => ran.push(name)), async () => {});
    // The diagnostic flush is the one step after cleanup; no phase is re-run.
    expect(ran).toEqual(["settle-failure", "cleanup", "attempt-log"]);
    const budgetRows = failureRows(db).filter((row) => String(row.error).includes("budget-exhausted:"));
    expect(budgetRows).toHaveLength(1);

    // The engine died before the settlement's checkpoint: the SAME step store
    // replays, and no phase is re-invoked. (The mark itself is owed a claim
    // stamp this branch does not write, so `settle-failure` re-runs — what the
    // record owns is that the phases below it never do.)
    const reran: string[] = [];
    const { deps: resumed } = await makeDeps({ db });
    const uncheckpointed = new Map([...store].filter(([name]) => name !== "cleanup"));
    await runReviewAttemptWorkflow(resumed, ref, replayStep(uncheckpointed, (name) => reran.push(name)), async () => {});
    expect(reran).toEqual(["cleanup"]);
    // The cleanup decision is the ROW's, identical to the uninterrupted run.
    expect((await readReviewLaunch(db as never, ATTEMPT_ID))?.state).toBe("persisted");
  });

  test("a failure whose row proves no paid work releases capacity; a launched row holds it", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    // No launch row at all: nothing paid could be lost, so cleanup releases.
    expect(await cleanupAttempt(deps, ref)).toEqual({ retention: "no-paid-work", released: true });
    expect(h.sandbox.destroyCalls).toBe(0);

    // A `launched` row proves the paid step was SENT: capacity is held.
    const launched = { ...ref, attemptId: "attempt-d6-launched" };
    expect(await claimReviewAttempt(db as never, launched.attemptId, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, launched.attemptId, Date.now())).toEqual({ ok: true });
    expect(await cleanupAttempt(deps, launched)).toEqual({ retention: "unknown", released: false });
  });

  test("a cause with a throwing enumerable getter cannot break the record", () => {
    // The record is built from KNOWN fields, never `Object.entries(cause)`.
    const hostile = new AttemptUnknownError("the container could not be read", "review.paid.reply_lost");
    Object.defineProperty(hostile, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter must never run");
      },
    });
    const record = phaseFailureRecord(
      {
        phase: "collect",
        stage: "pipeline",
        headSha: SHA,
        runnerReturned: true,
        tier: "default",
        budgetMs: 0,
        changedLines: null,
        sendAttemptPublicationId: null,
      },
      hostile,
    );
    expect(record).toMatchObject({ class: "unknown", message: "the container could not be read" });
    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
  });

  test("an unobserved outcome says whether a paid step could still be live", () => {
    // Two meanings share `class: "unknown"`. Only the post-paid one may hold
    // capacity, so the record must carry the distinction and the classifier must
    // derive it from the phase, never from the error's text.
    const ctx = {
      stage: "pipeline" as const,
      headSha: SHA,
      runnerReturned: false,
      tier: "default" as const,
      budgetMs: 0,
      changedLines: null,
      sendAttemptPublicationId: null,
    };
    const prePaid = phaseFailureRecord(
      { ...ctx, phase: "prepare" },
      new AttemptUnknownError("unavailable", "review.container.unavailable"),
    );
    const postPaid = phaseFailureRecord(
      { ...ctx, phase: "collect" },
      new AttemptUnknownError("unreadable", "review.paid.reply_lost"),
    );
    expect(prePaid).toMatchObject({
      class: "unknown",
      containerStateUnknown: false,
      code: "review.container.unavailable",
    });
    expect(postPaid).toMatchObject({
      class: "unknown",
      containerStateUnknown: true,
      code: "review.paid.reply_lost",
    });
  });

  describe("paid-step failure classes", () => {
    const transientFacts = {
      stage: "pipeline" as const,
      headSha: SHA,
      runnerReturned: false,
      sendAttemptPublicationId: null,
      rateLimited: null,
    };
    test("an unclassified throw over a launched row is terminal-unknown: observation, no row, no release", async () => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      const ref = makeRef(payload);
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
      await reserveAttemptHandoff(db as never, {
        deliveryKey: deliveryKeyOf(payload),
        attemptId: ATTEMPT_ID,
        payload,
        nowMs: Date.now(),
        createdMs: ref.roundStartedAt,
        enqueuedMs: 0,
        deadlineMs: ref.deadlineMs,
      });
      expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
      expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });

      const outcome = await settleAttemptFailure(
        deps,
        ref,
        ordinaryFailure(
          new Error("Attempt failed due to internal workflows error"),
          "review",
          null,
          transientFacts,
        ),
        null,
      );

      expect(outcome).toEqual({ kind: "unknown" });
      expect(failureRows(db)).toHaveLength(0);
      const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(payload));
      expect(handoff?.observation?.code).toBe("review.internal.unclassified");
      const launch = db.raw
        .prepare("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { state: string; result_outcome: string | null };
      expect(launch).toEqual({ state: "launched", result_outcome: null });
      const unresolved = h.logLines.filter((line) => line.fields?.event === "review_unresolved");
      expect(unresolved).toHaveLength(1);
      expect(unresolved[0]!.level).toBe("warn");

      expect(await cleanupAttempt(deps, ref, { unproven: true })).toEqual({ retention: "unknown", released: false });
      expect(h.sandbox.destroyCalls).toBe(0);
      const inflight = db.raw.prepare("SELECT attempt_id FROM review_inflight").all();
      expect(inflight).toHaveLength(1);
    });

    test("an unclassified throw over a never-paid row is terminal-known and releases capacity", async () => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      const ref = makeRef(payload);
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
      expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");

      const outcome = await settleAttemptFailure(
        deps,
        ref,
        ordinaryFailure(
          new Error("Attempt failed due to internal workflows error"),
          "review",
          null,
          transientFacts,
        ),
        null,
      );

      expect(outcome).toEqual({ kind: "ok" });
      const rows = failureRows(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.error_code).toBe("review.internal.unclassified");
      expect(String(rows[0]!.error)).toContain("phase review");

      expect(await cleanupAttempt(deps, ref)).toEqual({ retention: "no-paid-work", released: true });
      const inflight = db.raw.prepare("SELECT attempt_id FROM review_inflight").all();
      expect(inflight).toEqual([]);
    });
  });

  describe("settlement adopts a persisted paid result", () => {
    type Conclusion = { publicationId: string | null; outcome: string };
    type AdoptionRecorder = {
      /** The one conclusion the terminal Check accepted. */
      terminalized: Conclusion[];
      /** Later conclusions a terminal Check refused. */
      refused: Conclusion[];
      adopt(next: CheckHandle): void;
      checks: NonNullable<ProcessDeps["checks"]>;
    };

    function checkRecorder(db?: TestD1): AdoptionRecorder {
      const terminalized: Conclusion[] = [];
      const refused: Conclusion[] = [];
      let handle: CheckHandle = HANDLE;
      return {
        terminalized,
        refused,
        adopt(next) {
          handle = next;
        },
        checks: {
          begin: async () => handle,
          markInProgress: async () => ({ kind: "settled" as const, promoted: true }),
          // A real Check row is terminal after its first conclusion: a repeat is refused there.
          terminalize: async (input: Conclusion) => {
            const accepted = terminalized.length === 0;
            (accepted ? terminalized : refused).push({
              publicationId: input.publicationId,
              outcome: input.outcome,
            });
            if (accepted && db !== undefined) {
              db.raw
                .prepare(
                  `UPDATE review_checks
                      SET terminal_ms = COALESCE(terminal_ms, ?), recovery_state = 'done'
                    WHERE attempt_key = ? AND generation = ? AND terminal_ms IS NULL`,
                )
                .run(Date.now(), handle.attemptId === "" ? null : handle.attemptId, 1);
            }
          },
        },
      };
    }

    /** A persisted launch from a real paid step, as the failing step leaves it. */
    async function persistedAttempt(recorder: AdoptionRecorder) {
      const { deps, db } = await makeDeps();
      // A real Check row: prepare freezes the identity the settlement adopts.
      const claimed = await claimAttempt(db as never, {
        scope: SCOPE,
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "pull_request",
        action: "opened",
        holder: `consumer:${ATTEMPT_ID}`,
        nowMs: Date.now(),
        executionDeadlineMs: Date.now() + 600_000,
      });
      if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
      recorder.adopt({ ...HANDLE, attemptId: claimed.attempt.identity.attemptId });
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
      const ref = makeRef(payload);
      deps.checks = recorder.checks;
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
      const reviewed = await reviewAttempt(deps, ref, prepared);
      if (!("state" in reviewed)) throw new Error(`review did not persist: ${reviewed.failure.message}`);
      return { db, ref, prepared, env: deps.env };
    }

    function platformFailure(prepared: PreparedAttempt) {
      return ordinaryFailure(new Error("Attempt failed due to internal workflows error"), "review", prepared, {
        stage: "pipeline" as const,
        headSha: SHA,
        runnerReturned: false,
        sendAttemptPublicationId: null,
        rateLimited: null,
      });
    }

    const paidRuns = (): number => h.sandbox.calls.filter((call) => RUNNER_CMDS.has(call.cmd)).length;

    test("an unrecognised review-step failure collects and publishes the persisted result", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared } = await persistedAttempt(recorder);
      const runs = paidRuns();
      expect(runs).toBeGreaterThan(0);

      const { deps: settling } = await makeDeps({ db });
      settling.checks = recorder.checks;

      expect(await settleAttemptFailure(settling, ref, platformFailure(prepared), prepared)).toEqual({ kind: "ok" });

      // The review is published from the persisted result, not replayed or failed.
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      expect(failureRows(db)).toHaveLength(0);
      // The Check converges from the published review, never from the failure.
      expect(recorder.terminalized).toHaveLength(1);
      expect(recorder.terminalized[0]).toMatchObject({ outcome: "publication-unknown" });
      expect(recorder.terminalized[0]!.publicationId).not.toBeNull();
      // No second paid command: adoption never re-enters the paid step.
      expect(paidRuns()).toBe(runs);
    });

    test("a replay settles again without a second publication or Check conclusion", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared } = await persistedAttempt(recorder);
      const { deps: first } = await makeDeps({ db });
      first.checks = recorder.checks;
      expect(await settleAttemptFailure(first, ref, platformFailure(prepared), prepared)).toEqual({ kind: "ok" });

      const { deps: replay } = await makeDeps({ db });
      replay.checks = recorder.checks;
      // The journal is `applied`: the publication is done, but nothing here can
      // prove the Check discharged, so the replay reports owed instead of ok.
      expect(await settleAttemptFailure(replay, ref, platformFailure(prepared), prepared)).toEqual({
        kind: "unknown",
      });

      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      // The first conclusion stands, and the replay does not even reach a Check:
      // its journal is already applied, so no proof-less intent is issued.
      expect(recorder.terminalized).toHaveLength(1);
      expect(recorder.refused).toHaveLength(0);
      expect(failureRows(db)).toHaveLength(0);
    });

    test("an unreadable persisted result settles owed and publishes nothing", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared } = await persistedAttempt(recorder);
      db.raw.prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?").run("not json", ATTEMPT_ID);
      const { deps: settling } = await makeDeps({ db });
      settling.checks = recorder.checks;

      // A definite decode refusal is a bounded, stable answer: the settlement
      // states the fence as unreadable and concludes nothing.
      const conclusion = await settleAttemptFailureResult(settling, ref, platformFailure(prepared), prepared);
      expect(conclusion.outcome).toEqual({ kind: "unknown" });
      expect(conclusion.fence).toMatchObject({ launch: "unreadable", owner: "operator" });
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(recorder.terminalized).toHaveLength(0);
      expect(failureRows(db)).toHaveLength(0);
      // Nothing was released or concluded on evidence nobody observed: the row
      // still records the persisted outcome it always had.
      const launch = db.raw
        .prepare("SELECT state FROM review_launches WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { state: string } | null;
      expect(launch?.state).toBe("persisted");
    });

    test("the settlement retry resumes the journal a previous invocation staged", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared } = await persistedAttempt(recorder);
      // The previous invocation collected (staged the journal) and died before publish.
      const { deps: collecting } = await makeDeps({ db });
      collecting.checks = recorder.checks;
      const staged = await collectAttempt(collecting, ref, prepared);
      if (staged.kind !== "collected") throw new Error(`collect did not hand off: ${staged.kind}`);
      const publicationId = staged.collected.publicationId;
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);

      const { deps: retrying } = await makeDeps({ db });
      retrying.checks = recorder.checks;
      expect(await settleAttemptFailure(retrying, ref, platformFailure(prepared), prepared)).toEqual({ kind: "ok" });

      // The STAGED journal is sent once, and the Check converges from it.
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      expect(recorder.terminalized).toEqual([{ publicationId, outcome: "publication-unknown" }]);
      expect(failureRows(db)).toHaveLength(0);
      const journals = db.raw
        .prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ? AND kind = 'review'")
        .get(SHA) as { n: number };
      expect(journals.n).toBe(1);
    });

    test("a retry selects the same-attempt journal deterministically by id on a created_ms tie", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared } = await persistedAttempt(recorder);
      const { deps: collecting } = await makeDeps({ db });
      collecting.checks = recorder.checks;
      const staged = await collectAttempt(collecting, ref, prepared);
      if (staged.kind !== "collected") throw new Error(`collect did not hand off: ${staged.kind}`);
      const publicationId = staged.collected.publicationId;
      // Same-ms superseded history with a larger id sorts ahead of the prepared journal.
      db.raw
        .prepare(
          `INSERT INTO review_publications
             (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase, payload_json, created_ms, updated_ms)
           SELECT ?, app_id, installation_id, owner, repo, pr_number, head_sha, kind, 'superseded', payload_json, created_ms, updated_ms
             FROM review_publications WHERE id = ?`,
        )
        .run(`${publicationId}-z`, publicationId);

      const { deps: retrying } = await makeDeps({ db });
      retrying.checks = recorder.checks;
      expect(await settleAttemptFailure(retrying, ref, platformFailure(prepared), prepared)).toEqual({ kind: "ok" });

      // The superseded row won the tie-break: nothing is sent and no Check is concluded.
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(recorder.terminalized).toHaveLength(0);
    });

    test("a retry whose journal is already `sending` sends nothing and mints no failure", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared } = await persistedAttempt(recorder);
      // The first settlement staged AND claimed the journal (`prepared` → `sending`),
      // then died before its proof or its step checkpoint.
      const { deps: collecting } = await makeDeps({ db });
      collecting.checks = recorder.checks;
      const staged = await collectAttempt(collecting, ref, prepared);
      if (staged.kind !== "collected") throw new Error(`collect did not hand off: ${staged.kind}`);
      const publicationId = staged.collected.publicationId;
      const claimed = await claimPublication(db as never, publicationId, "consumer:dead-host", Date.now(), "prepared");
      expect(claimed).not.toBeNull();

      const { deps: retrying } = await makeDeps({ db });
      retrying.checks = recorder.checks;
      const conclusion = await settleAttemptFailureResult(retrying, ref, platformFailure(prepared), prepared);

      // The journal is the attempt's authority across the phase: no second
      // candidate, no second send, and no proofless Check conclusion.
      expect(conclusion.outcome).toEqual({ kind: "unknown" });
      expect(conclusion.discharge).toEqual({ discharged: false, owner: "publication-recovery", reason: "recovery-held" });
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(recorder.terminalized).toHaveLength(0);
      expect(failureRows(db)).toHaveLength(0);
      const journals = db.raw
        .prepare("SELECT id, phase FROM review_publications WHERE head_sha = ? AND kind = 'review'")
        .all(SHA) as Array<{ id: string; phase: string }>;
      expect(journals).toEqual([{ id: publicationId, phase: "sending" }]);
      // The handoff is not marked settled: the publication lane still owes it.
      const handoff = db.raw
        .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null } | null;
      expect(handoff?.settled_ms ?? null).toBeNull();
    });

    test("a sent publication whose proof never lands is owed, not concluded", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared } = await persistedAttempt(recorder);
      const { deps: settling } = await makeDeps({ db });
      settling.checks = recorder.checks;
      const faulting: ProcessDeps = {
        ...settling,
        env: { ...settling.env, DB: proofWriteFaults(settling.env.DB as unknown as D1Like) as never },
      };

      const conclusion = await settleAttemptFailureResult(faulting, ref, platformFailure(prepared), prepared);

      // The GitHub call returned, so the step acks — but its proof is owed.
      expect(conclusion.outcome).toEqual({ kind: "ok" });
      expect(conclusion.discharge).toEqual({
        discharged: false,
        owner: "publication-recovery",
        reason: "proof-owed",
      });
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      expect(failureRows(db)).toHaveLength(0);
      // One journal, still unproven: read-only discovery owns it.
      const journals = db.raw
        .prepare("SELECT phase, proof_json FROM review_publications WHERE head_sha = ? AND kind = 'review'")
        .all(SHA) as Array<{ phase: string; proof_json: string | null }>;
      expect(journals).toHaveLength(1);
      expect(journals[0]!.proof_json).toBeNull();
      // The claim moved it, and the proof write never did: discovery owns it.
      expect(journals[0]!.phase).toBe("sending");
    });

    test("an applied publication whose Check obligation remains is owed to the reconciler", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared } = await persistedAttempt(recorder);
      const { deps: settling } = await makeDeps({ db });
      settling.checks = recorder.checks;

      const conclusion = await settleAttemptFailureResult(settling, ref, platformFailure(prepared), prepared);

      expect(conclusion.outcome).toEqual({ kind: "ok" });
      expect(conclusion.discharge).toEqual({
        discharged: false,
        owner: "check-reconciler",
        reason: "check-owed",
      });
      // The obligation is a durable mark on the attempt row, which is what the
      // Check reconciler selects — the review itself is published and applied.
      const launch = db.raw
        .prepare("SELECT check_owed_ms FROM review_launches WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { check_owed_ms: number | null } | null;
      expect(launch?.check_owed_ms).toEqual(expect.any(Number));
      expect(recorder.terminalized).toEqual([{ publicationId: expect.any(String), outcome: "publication-unknown" }]);
    });

    test("a transient pre-journal adoption fault keeps a no-paid-replay route to publication", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared } = await persistedAttempt(recorder);
      const runs = paidRuns();
      const { deps: first } = await makeDeps({ db });
      first.checks = recorder.checks;
      // The collect's own GitHub read fails before any journal exists.
      first.appCommenters.clear();

      const faulted = await settleAttemptFailureResult(first, ref, platformFailure(prepared), prepared);
      expect(faulted.outcome).toEqual({ kind: "unknown" });
      expect(faulted.adoptionRetryable).toBe(true);
      expect(faulted.fence).toMatchObject({ launch: "persisted" });
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);

      // The step's one bounded retry runs with the store healthy again: the
      // persisted result is published WITHOUT a second paid call.
      const { deps: retry } = await makeDeps({ db });
      retry.checks = recorder.checks;
      const recovered = await settleAttemptFailureResult(retry, ref, platformFailure(prepared), prepared);
      expect(recovered.outcome).toEqual({ kind: "ok" });
      expect(recovered.adoptionRetryable).toBe(false);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      expect(paidRuns()).toBe(runs);
      expect(failureRows(db)).toHaveLength(0);
    });

    /**
     * A step host in the platform's own shape: each step's result is cached (a
     * replay returns it), the configured retries are honored, and the platform
     * can reject a step AFTER its callback returned its result.
     */
    function platformStep(options: { rejectStep?: string; afterResult?: (name: string) => void } = {}): {
      step: WorkflowStep;
      settleResults: unknown[];
      events: string[];
    } {
      const deliveries = new Map<string, unknown>();
      const settleResults: unknown[] = [];
      const events: string[] = [];
      const step = {
        do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
          events.push(name);
          if (deliveries.has(name)) return deliveries.get(name);
          const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
            ctx: unknown,
          ) => Promise<unknown>;
          const config = (configOrCallback as { retries?: { limit: number } } | undefined) ?? {};
          let lastError: unknown;
          for (let attempt = 0; attempt <= (config.retries?.limit ?? 0); attempt += 1) {
            try {
              const output = await callback({ step: { name, count: 1 }, attempt, config: {} });
              options.afterResult?.(name);
              if (name === options.rejectStep) {
                throw Object.assign(new Error("Attempt failed due to internal workflows error"), {
                  name: "WorkflowInternalError",
                });
              }
              if (name === "settle-failure") settleResults.push(output);
              deliveries.set(name, output);
              return output;
            } catch (err) {
              lastError = err;
            }
          }
          throw lastError;
        },
        sleep: async () => {},
        sleepUntil: async () => {},
        waitForEvent: async (): Promise<never> => {
          throw Object.assign(new Error("the test step store does not wait for events"), { name: "WorkflowTimeoutError" });
        },
      } as unknown as WorkflowStep;
      return { step, settleResults, events };
    }

    /** The owed-settlement row the Workflow wrote, if any. */
    function unobservedEvent(db: TestD1): Record<string, unknown> | null {
      const row = db.raw
        .prepare(
          "SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'workflow_settlement_unobserved'",
        )
        .get(ATTEMPT_ID) as { data_json: string } | null;
      return row === null ? null : (JSON.parse(row.data_json) as Record<string, unknown>);
    }

    test("a sent-but-unproven publication is reported owed with its real owner, never concluded", async () => {
      const recorder = checkRecorder();
      const { deps, db } = await makeDeps();
      const claimed = await claimAttempt(db as never, {
        scope: SCOPE,
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "pull_request",
        action: "opened",
        holder: `consumer:${ATTEMPT_ID}`,
        nowMs: Date.now(),
        executionDeadlineMs: Date.now() + 900_000,
      });
      if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
      recorder.adopt({ ...HANDLE, attemptId: claimed.attempt.identity.attemptId });
      deps.checks = recorder.checks;
      deps.background = { waitUntil: () => {} };
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
      const ref = makeRef(payload);
      const faulting: ProcessDeps = {
        ...deps,
        env: { ...deps.env, DB: proofWriteFaults(deps.env.DB as unknown as D1Like) as never },
      };
      const { step, settleResults } = platformStep({ rejectStep: "settle-runner" });

      await runReviewAttemptWorkflow(faulting, ref, step, async () => {});

      expect(settleResults).toEqual([{ settled: false, settlement: "owed", cleanupHeld: true }]);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      expect(failureRows(db)).toHaveLength(0);
      expect(unobservedEvent(db)).toMatchObject({
        step: "settle-failure",
        phase: "review",
        launch: "persisted",
        disposition: "owed",
        owner: "publication-recovery",
        discharge: "proof-owed",
      });
      // The step reports owed, so the workflow never claims a concluded
      // settlement: the durable disposition above IS the record.
      expect(settleResults).toEqual([{ settled: false, settlement: "owed", cleanupHeld: true }]);
    });

    test("an unreadable persisted result reaches the owed diagnostic without a publication", async () => {
      const recorder = checkRecorder();
      const { deps, db } = await makeDeps();
      const claimed = await claimAttempt(db as never, {
        scope: SCOPE,
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "pull_request",
        action: "opened",
        holder: `consumer:${ATTEMPT_ID}`,
        nowMs: Date.now(),
        executionDeadlineMs: Date.now() + 900_000,
      });
      if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
      recorder.adopt({ ...HANDLE, attemptId: claimed.attempt.identity.attemptId });
      deps.checks = recorder.checks;
      deps.background = { waitUntil: () => {} };
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
      const ref = makeRef(payload);
      const { step, settleResults } = platformStep({
        rejectStep: "settle-runner",
        // The paid result is durable but cannot be decoded back: a definite
        // refusal, not a transient read.
        afterResult: (name) => {
          if (name !== "settle-runner") return;
          db.raw
            .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
            .run("not json", ATTEMPT_ID);
        },
      });

      // The owed disposition is written, and cleanup is HELD: the unreadable
      // fence is never re-read to tear anything down.
      await runReviewAttemptWorkflow(deps, ref, step, async () => {});

      expect(settleResults).toEqual([{ settled: false, settlement: "owed", cleanupHeld: true }]);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(failureRows(db)).toHaveLength(0);
      expect(recorder.terminalized).toHaveLength(0);
      expect(unobservedEvent(db)).toMatchObject({
        step: "settle-failure",
        launch: "unreadable",
        disposition: "owed",
        owner: "operator",
      });
    });

    /** A persisted attempt whose immutable adoption input is on its handoff row. */
    async function adoptableAttempt(recorder: AdoptionRecorder, dueMs: number) {
      const base = await persistedAttempt(recorder);
      // ONE payload: the handoff row and the snapshot must name the same
      // identity, or the authoritative-row validation refuses the snapshot.
      const payload = base.ref.payload;
      await reserveAttemptHandoff(base.db as never, {
        deliveryKey: deliveryKeyOf(payload),
        attemptId: ATTEMPT_ID,
        payload,
        nowMs: Date.now() - 120_000,
        createdMs: Date.now() - 120_000,
        enqueuedMs: 0,
        // The frozen deadline is part of the attempt's identity: the handoff row
        // must carry the same instant the snapshot names.
        deadlineMs: base.ref.deadlineMs,
      });
      const json = snapshotJson(base.ref, base.prepared);
      await storeWorkflowInput(base.env.REVIEW_INPUT_BUCKET, base.db as never, {
        attemptId: ATTEMPT_ID,
        deliveryKey: deliveryKeyOf(payload),
        json,
        dueMs,
        nowMs: Date.now(),
        retentionMs: RECONCILE_DEFAULTS.artifactsOrphanRetentionMs,
      });
      await recordAdmission(base.db as never, ATTEMPT_ID, base.prepared.headSha, json);
      return { ...base, payload, json };
    }

    function routeEnv(db: TestD1) {
      return { DB: db as never, REVIEW_QUEUE: { send: async () => {} } as never };
    }

    test("a stored artifact replaced after admission is never collected", async () => {
      const recorder = checkRecorder();
      const { db } = await adoptableAttempt(recorder, Date.now() - 1_000);
      // Same attempt, same head, VALID JSON — different content behind the
      // pointer, so the object no longer hashes to its own address.
      const parsed = JSON.parse(storedInput(db)) as { prepared: { diffText: string } };
      parsed.prepared.diffText = `${parsed.prepared.diffText}\n+replaced`;
      replaceStoredInput(db, JSON.stringify(parsed));
      const runs = paidRuns();
      const { deps } = await makeDeps({ db });
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;

      await reconcileReviewRoute(env, Date.now());

      // Nothing was collected or published, the lane re-armed, and the mismatch
      // is stated as an operator fact.
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(paidRuns()).toBe(runs);
      expect(
        (db.raw
          .prepare("SELECT adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
          .get(ATTEMPT_ID) as { adoption_next_attempt_ms: number | null }).adoption_next_attempt_ms,
      ).not.toBeNull();
      const events = db.raw
        .prepare(
          "SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'reconcile_settlement_replayed'",
        )
        .all(ATTEMPT_ID) as Array<{ data_json: string }>;
      expect(events.some((event) => (JSON.parse(event.data_json) as { reason?: string }).reason === "artifact-mismatch")).toBe(
        true,
      );
    });

    test("a legacy handoff without a recorded admission keeps the pre-change adoption path", async () => {
      const recorder = checkRecorder();
      const { db } = await adoptableAttempt(recorder, Date.now() - 1_000);
      // A handoff written before the admission contract: no decision to verify.
      db.raw
        .prepare(
          "UPDATE review_attempt_handoffs SET payload_json = json_remove(payload_json, '$.knownInputAdmission') WHERE attempt_id = ?",
        )
        .run(ATTEMPT_ID);
      expect(await readInputAdmission(db as never, ATTEMPT_ID)).toBeNull();
      const runs = paidRuns();
      const { deps } = await makeDeps({ db });
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;

      await reconcileReviewRoute(env, Date.now());

      // Collected and published from the stored snapshot, never re-paid.
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      expect(failureRows(db)).toHaveLength(0);
      expect(paidRuns()).toBe(runs);
    });

    /** Replace the stored artifact with VALID JSON the admission never approved. */
    function replaceStoredArtifact(db: TestD1): void {
      const parsed = JSON.parse(storedInput(db)) as { prepared: { diffText: string } };
      parsed.prepared.diffText = `${parsed.prepared.diffText}\n+replaced`;
      replaceStoredInput(db, JSON.stringify(parsed));
    }

    test("an expired mismatched artifact settles its failure without trusting the bytes", async () => {
      const recorder = checkRecorder();
      const { db, env } = await expiredAdoptableAttempt(recorder, Date.now() - 1_000);
      replaceStoredArtifact(db);
      const runs = paidRuns();

      await reconcileReviewRoute(env as never, Date.now());

      // The frozen clock ran out: the failure is written on the admission's
      // identity, and none of the replaced bytes are collected or published.
      const rows = failureRows(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.error_code).toBe("review.publish.deadline_spent");
      expect(rows[0]!.error).toContain("admitted artifact");
      const handoff = db.raw
        .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null };
      expect(handoff.settled_ms).toEqual(expect.any(Number));
      const events = db.raw
        .prepare("SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'reconcile_settlement_replayed'")
        .all(ATTEMPT_ID) as Array<{ data_json: string }>;
      expect(
        events.some((row) => (JSON.parse(row.data_json) as { reason?: string }).reason === "artifact-mismatch-expired"),
      ).toBe(true);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(paidRuns()).toBe(runs);
    });

    /** Seed a FAILED publication journal owned by this attempt. */
    function seedFailedJournal(db: TestD1, payload: ReviewJobPayload): void {
      db.raw
        .prepare(
          `INSERT INTO review_publications
             (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
              payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'review', 'failed', ?, NULL, 1, 'pending', 1, 1)`,
        )
        .run(
          "pub-failed-mismatch",
          payload.botRef!.appId,
          payload.installation_id,
          payload.owner,
          payload.repo,
          payload.pr_number,
          SHA,
          JSON.stringify({ admittedAttemptId: ATTEMPT_ID }),
        );
    }

    test("an uncharged rebind is a CAS on the prior binding and loses to a charge", async () => {
      const recorder = checkRecorder();
      const { db } = await adoptableAttempt(recorder, Date.now() - 1_000);
      // The fixture settles its handoff and owns a persisted launch; the rebind's
      // own guards are what this test proves, so start from an unsettled,
      // not-yet-launched attempt.
      db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = NULL WHERE attempt_id = ?").run(ATTEMPT_ID);
      db.raw
        .prepare(
          `UPDATE review_launches
              SET state = 'provisioned', launched_at_ms = NULL, persisted_at_ms = NULL,
                  result_json = NULL, result_outcome = NULL, abandoned_at_ms = NULL
            WHERE attempt_id = ?`,
        )
        .run(ATTEMPT_ID);
      // The fixture's own charge must not mask the CAS under test; a charge is
      // added back deliberately below.
      db.raw.prepare("DELETE FROM usage_events WHERE execution_token = ?").run(`usage-attempt:${ATTEMPT_ID}`);
      const admission = await readInputAdmission(db as never, ATTEMPT_ID);
      expect(admission).not.toBeNull();
      const prior = admission!.providerConfigDigest ?? null;
      const rebind = (digest: string, priorDigest: string | null) =>
        rebindInputAdmission(db as never, {
          attemptId: ATTEMPT_ID,
          priorProviderConfigDigest: priorDigest,
          admission: { ...admission!, providerConfigBytes: 1, providerConfigDigest: digest },
          nowMs: Date.now(),
        });

      // The first writer wins against the binding it read...
      expect(await rebind("c".repeat(64), prior)).toBe(true);
      // ...a second writer that read the OLD binding loses the CAS...
      expect(await rebind("d".repeat(64), prior)).toBe(false);
      // ...and reading the CURRENT binding wins again.
      expect(await rebind("e".repeat(64), "c".repeat(64))).toBe(true);
      expect((await readInputAdmission(db as never, ATTEMPT_ID))?.providerConfigDigest).toBe("e".repeat(64));

      // A durable charge blocks every rebind.
      db.raw
        .prepare(
          `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
           VALUES ('review-rebind', 1, ?, 'default', ?)`,
        )
        .run(`usage-attempt:${ATTEMPT_ID}`, new Date().toISOString());
      expect(await rebind("f".repeat(64), "e".repeat(64))).toBe(false);
      // A settled attempt blocks it too.
      db.raw.prepare("DELETE FROM usage_events WHERE execution_token = ?").run(`usage-attempt:${ATTEMPT_ID}`);
      db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = ? WHERE attempt_id = ?").run(1, ATTEMPT_ID);
      expect(await rebind("f".repeat(64), "e".repeat(64))).toBe(false);
      expect((await readInputAdmission(db as never, ATTEMPT_ID))?.providerConfigDigest).toBe("e".repeat(64));

      // The CLAIMED launch is equally final; an abandoned (never paid) row is not.
      db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = NULL WHERE attempt_id = ?").run(ATTEMPT_ID);
      const setLaunch = (sql: string): void => {
        db.raw.prepare(sql).run(ATTEMPT_ID);
      };
      setLaunch(
        "UPDATE review_launches SET state='launched', launched_at_ms=1, persisted_at_ms=NULL, failed_at_ms=NULL, abandoned_at_ms=NULL, result_json=NULL, result_outcome=NULL WHERE attempt_id=?",
      );
      expect(await rebind("f".repeat(64), "e".repeat(64))).toBe(false);
      setLaunch(
        `UPDATE review_launches SET state='persisted', launched_at_ms=1, persisted_at_ms=1,
                result_json='{"run":{"stdout":"","exitCode":0},"recheck":null,"report":null,"appliedProvider":null}',
                result_outcome='persisted', failed_at_ms=NULL, abandoned_at_ms=NULL WHERE attempt_id=?`,
      );
      expect(await rebind("f".repeat(64), "e".repeat(64))).toBe(false);
      setLaunch(
        "UPDATE review_launches SET state='failed', launched_at_ms=1, failed_at_ms=1, result_outcome='failed', persisted_at_ms=NULL, result_json=NULL, abandoned_at_ms=NULL WHERE attempt_id=?",
      );
      expect(await rebind("f".repeat(64), "e".repeat(64))).toBe(false);
      setLaunch(
        "UPDATE review_launches SET state='abandoned', abandoned_at_ms=1, launched_at_ms=NULL, persisted_at_ms=NULL, failed_at_ms=NULL, result_json=NULL, result_outcome=NULL WHERE attempt_id=?",
      );
      expect(await rebind("f".repeat(64), "e".repeat(64))).toBe(true);
    });

    /** The durable facts of a terminal mismatch settlement on a failed journal. */
    function expectTerminalMismatch(db: TestD1, runs: number): void {
      const rows = failureRows(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.error_code).toBe("review.publish.deadline_spent");
      expect(rows[0]!.error).toContain("admitted artifact");
      const handoff = db.raw
        .prepare("SELECT settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null; settled_effects: string | null };
      // The durable effects ARE the ownership: the row landed and the attempt
      // recorded it. (A frozen Check may still own its own conclusion.)
      expect(handoff.settled_effects).toContain("failure-row");
      expect(handoff.settled_effects).toContain("claim-stamp");
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(paidRuns()).toBe(runs);
    }

    test("a failed journal with a mismatched artifact settles terminally inside the window", async () => {
      const recorder = checkRecorder();
      const { db, payload } = await adoptableAttempt(recorder, Date.now() - 1_000);
      const { deps } = await makeDeps({ db });
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;
      seedFailedJournal(db, payload);
      replaceStoredArtifact(db);
      const runs = paidRuns();
      await acquireInflight(
        db as never,
        {
          installation_id: 123,
          owner: TEST_OWNER,
          repo: TEST_REPO,
          pr_number: TEST_PR_NUMBER,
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
      );

      await reconcileReviewRoute(env as never, Date.now());

      // A failed journal published no body: this attempt owns its terminal
      // failure, written on the admission's identity with no prepared bytes.
      // Its frozen Check still owns the final settlement, so `settled_ms` —
      // and therefore cleanup — stays open: the durable row and effects ARE
      // the ownership here.
      expectTerminalMismatch(db, runs);
      // The deadline has NOT run out: the reason names the rejected journal,
      // not the expiry.
      const events = db.raw
        .prepare(
          "SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'reconcile_settlement_replayed'",
        )
        .all(ATTEMPT_ID) as Array<{ data_json: string }>;
      expect(
        events.some((row) => (JSON.parse(row.data_json) as { reason?: string }).reason === "artifact-mismatch-failed-journal"),
      ).toBe(true);
      expect(db.raw.prepare("SELECT attempt_id FROM review_inflight WHERE attempt_id = ?").all(ATTEMPT_ID)).toHaveLength(1);
    });

    test("a failed journal already present at expiry settles terminally and cleans up", async () => {
      const recorder = checkRecorder();
      const { db, env, payload } = await expiredAdoptableAttempt(recorder, Date.now() - 1_000);
      seedFailedJournal(db, payload);
      replaceStoredArtifact(db);
      const runs = paidRuns();
      await acquireInflight(
        db as never,
        {
          installation_id: 123,
          owner: TEST_OWNER,
          repo: TEST_REPO,
          pr_number: TEST_PR_NUMBER,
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
      );

      await reconcileReviewRoute(env as never, Date.now());

      expectTerminalMismatch(db, runs);
      // No frozen Check in this fixture: terminal ownership permits the
      // settlement AND its cleanup (the admission slot is released).
      const handoff = db.raw
        .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null };
      expect(handoff.settled_ms).toEqual(expect.any(Number));
      expect(db.raw.prepare("SELECT attempt_id FROM review_inflight WHERE attempt_id = ?").all(ATTEMPT_ID)).toEqual([]);
    });

    test("the route adopts the stored result exactly once and never pays again", async () => {
      const recorder = checkRecorder();
      const { db, ref } = await adoptableAttempt(recorder, Date.now() - 1_000);
      const runs = paidRuns();
      const payload = makePayload();
      await reserveAttemptHandoff(db as never, { deliveryKey: deliveryKeyOf(payload), attemptId: ATTEMPT_ID, payload, nowMs: Date.now() - 1_000, createdMs: Date.now() - 1_000, enqueuedMs: 0, deadlineMs: Date.now() + 600_000 }).catch(() => undefined);
      const { deps } = await makeDeps({ db });
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;
      const now = Date.now();

      // Pass 1: the staging write faults, so adoption stops BEFORE any journal.
      const failing = {
        prepare: (sql: string): D1StatementLike => {
          const statement = db.prepare(sql);
          const wrap = (inner: D1StatementLike): D1StatementLike => ({
            bind: (...values: unknown[]): D1StatementLike => wrap(inner.bind(...values)),
            first: () => inner.first(),
            all: () => inner.all(),
            run: async () => {
              if (sql.includes("INSERT INTO review_publications")) throw new Error("staging store unavailable");
              return inner.run();
            },
          });
          return wrap(statement);
        },
        batch: (statements: D1StatementLike[]) => db.batch(statements),
      };
      await reconcileReviewRoute(
        { ...(env as object), DB: failing as never, pipeline: { ...deps.env, DB: failing as never } } as never,
        now,
      );
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(failureRows(db)).toHaveLength(0);
      // The fault re-armed the lane; the next pass adopts.
      db.raw
        .prepare(
          "UPDATE review_attempt_handoffs SET adoption_next_attempt_ms = ?, adoption_fence = NULL WHERE attempt_id = ?",
        )
        .run(now - 1, ATTEMPT_ID);
      await reconcileReviewRoute({ ...(env as object), DB: db as never } as never, now + 1_000);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      expect(failureRows(db)).toHaveLength(0);
      expect(paidRuns()).toBe(runs);
      const journals = db.raw
        .prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ? AND kind = 'review'")
        .get(SHA) as { n: number };
      expect(journals.n).toBe(1);
      // A third pass has nothing to do: the publication effect closed the lane.
      await reconcileReviewRoute(env as never, now + 20 * 60_000);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      void ref;
    });

    test("the adoption CAS admits one host per due instant", async () => {
      const recorder = checkRecorder();
      const { db } = await adoptableAttempt(recorder, 1_000);
      expect(await claimAdoption(db as never, { headSha: SHA, attemptId: ATTEMPT_ID, dueMs: 1_000, nextAttemptMs: 2_000, nowMs: 1_000 })).toBe(true);
      expect(await claimAdoption(db as never, { headSha: SHA, attemptId: ATTEMPT_ID, dueMs: 1_000, nextAttemptMs: 3_000, nowMs: 1_000 })).toBe(false);
    });

    test("a journal past the adoption lane takes the row out of it, and the CAS refuses a late one", async () => {
      const recorder = checkRecorder();
      const { db, payload } = await adoptableAttempt(recorder, Date.now() - 1_000);
      // No Check identity: this fixture proves the FAILURE-side recovery, and a
      // frozen Check pair would (correctly) keep the mark waiting for it.
      db.raw.prepare("UPDATE review_launches SET attempt_key = NULL, attempt_generation = NULL WHERE attempt_id = ?").run(ATTEMPT_ID);
      db.raw.prepare("DELETE FROM review_checks").run();
      const due = (db.raw
        .prepare("SELECT adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { adoption_next_attempt_ms: number }).adoption_next_attempt_ms;
      // ONE journal exists per scope/head/kind: the phase is what moves.
      db.raw
        .prepare(
          `INSERT INTO review_publications
             (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
              payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
           VALUES ('pub-adoption', ?, ?, ?, ?, ?, ?, 'review', 'prepared', ?, NULL, 1, 'pending', ?, ?)`,
        )
        .run(
          payload.botRef!.appId,
          payload.installation_id,
          payload.owner,
          payload.repo,
          payload.pr_number,
          payload.head_sha,
          JSON.stringify({ admittedAttemptId: ATTEMPT_ID }),
          1,
          1,
        );
      const selected = async (): Promise<string[]> =>
        (await listAdoptionSettlements(db as never, { dueBeforeMs: Date.now() + 1_000, limit: 10 })).map(
          (row) => row.attemptId,
        );
      // `prepared` stays adoptable: the lane sends that exact journal.
      expect(await selected()).toEqual([ATTEMPT_ID]);
      // Every phase PAST `prepared` belongs to publication/Check recovery.
      for (const phase of ["sending", "unknown", "confirmed", "applied"]) {
        db.raw.prepare("UPDATE review_publications SET phase = ? WHERE id = 'pub-adoption'").run(phase);
        expect(await selected()).toEqual([]);
      }
      // (b) a journal that MOVES after selection refuses the CAS at write time.
      expect(
        await claimAdoption(db as never, { headSha: SHA,
          attemptId: ATTEMPT_ID,
          dueMs: due,
          nextAttemptMs: due + 60_000,
          nowMs: due,
        }),
      ).toBe(false);
      // A settled effect that lands after selection refuses the CAS too, and the
      // advance never resurrects that row.
      db.raw.prepare("UPDATE review_publications SET phase = 'prepared' WHERE id = 'pub-adoption'").run();
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET settled_effects = '[\"publication\"]' WHERE attempt_id = ?")
        .run(ATTEMPT_ID);
      expect(
        await claimAdoption(db as never, { headSha: SHA, attemptId: ATTEMPT_ID, dueMs: due, nextAttemptMs: due + 60_000, nowMs: due }),
      ).toBe(false);
      expect(
        await advanceAdoption(db as never, {
          attemptId: ATTEMPT_ID,
          dueMs: due + 60_000,
          expectedNextAttemptMs: due + 60_000,
          nowMs: due,
        }),
      ).toBe(false);
      db.raw.prepare("UPDATE review_attempt_handoffs SET settled_effects = '[]' WHERE attempt_id = ?").run(ATTEMPT_ID);
      // With the journal back under the lane, the same CAS succeeds.
      db.raw.prepare("UPDATE review_publications SET phase = 'prepared' WHERE id = 'pub-adoption'").run();
      expect(
        await claimAdoption(db as never, { headSha: SHA,
          attemptId: ATTEMPT_ID,
          dueMs: due,
          nextAttemptMs: due + 60_000,
          nowMs: due,
        }),
      ).toBe(true);
    });

    test("the adoption fence admits one host: live blocks the selector and the CAS, a stale one expires", async () => {
      const recorder = checkRecorder();
      const { db, payload } = await adoptableAttempt(recorder, Date.now() - 1_000);
      const liveUntil = Date.now() + 60_000;
      expect(
        await acquireAdoptionFence(db as never, {
          attemptId: ATTEMPT_ID,
          owner: ATTEMPT_ID,
          untilMs: liveUntil,
          nowMs: Date.now(),
        }),
      ).toBe(true);
      // A live Workflow's unexpired fence blocks the scheduled lane entirely.
      expect(await listAdoptionSettlements(db as never, { dueBeforeMs: Date.now() + 1_000, limit: 10 })).toEqual([]);
      const due = (db.raw
        .prepare("SELECT adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { adoption_next_attempt_ms: number }).adoption_next_attempt_ms;
      expect(
        await claimAdoption(db as never, { headSha: SHA, attemptId: ATTEMPT_ID, dueMs: due, nextAttemptMs: due + 60_000, nowMs: due }),
      ).toBe(false);
      // A release from ANOTHER owner never clears it.
      expect(await releaseAdoptionFence(db as never, { attemptId: ATTEMPT_ID, owner: "adoption", nowMs: Date.now() })).toBe(false);
      expect(
        (db.raw.prepare("SELECT adoption_fence FROM review_attempt_handoffs WHERE attempt_id = ?").get(ATTEMPT_ID) as {
          adoption_fence: string | null;
        }).adoption_fence,
      ).not.toBeNull();
      // Expiry is what makes it replaceable.
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET adoption_fence = ? WHERE attempt_id = ?")
        .run(JSON.stringify({ owner: ATTEMPT_ID, until: Date.now() - 1 }), ATTEMPT_ID);
      expect(await listAdoptionSettlements(db as never, { dueBeforeMs: Date.now() + 60_000, limit: 10 })).toHaveLength(1);
      expect(
        await claimAdoption(db as never, { headSha: SHA, attemptId: ATTEMPT_ID, dueMs: due, nextAttemptMs: due + 60_000, nowMs: Date.now() }),
      ).toBe(true);
      // The claim took the fence for the scheduled owner.
      expect(
        (db.raw.prepare("SELECT adoption_fence FROM review_attempt_handoffs WHERE attempt_id = ?").get(ATTEMPT_ID) as {
          adoption_fence: string;
        }).adoption_fence,
      ).toContain('"adoption"');
      void payload;
    });

    test("a stale token outranks a foreign journal: staging refuses and the collect is owed", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared, payload } = await adoptableAttempt(recorder, Date.now() - 1_000);
      // Another host took the fence AND a foreign journal exists for this scope.
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET adoption_fence = ? WHERE attempt_id = ?")
        .run(JSON.stringify({ owner: "adoption", until: Date.now() + 60_000 }), ATTEMPT_ID);
      db.raw
        .prepare(
          `INSERT INTO review_publications
             (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
              payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
           VALUES ('pub-foreign', ?, ?, ?, ?, ?, ?, 'review', 'prepared', ?, NULL, 1, 'pending', ?, ?)`,
        )
        .run(
          payload.botRef!.appId,
          payload.installation_id,
          payload.owner,
          payload.repo,
          payload.pr_number,
          payload.head_sha ?? SHA,
          JSON.stringify({ admittedAttemptId: "attempt-somebody-else" }),
          1,
          1,
        );
      // Store level: the ownership refusal comes BEFORE the foreign row is returned.
      const { stagePublication } = await import("../../src/store/finding-lifecycle");
      expect(
        await stagePublication(db as never, {
          id: "pub-new",
          payload: {
            version: 1,
            scope: {
              appId: payload.botRef!.appId,
              installationId: payload.installation_id,
              owner: payload.owner,
              repo: payload.repo,
              prNumber: payload.pr_number,
            },
            headSha: ref.payload.head_sha ?? SHA,
            kind: "review",
            round: 1,
            targetCommentId: null,
            body: "body",
            bodySha256: "sha",
            artifact: null,
            lifecycle: null,
            lineIntents: [],
            admittedAttemptId: ATTEMPT_ID,
          } as never,
          nowMs: Date.now(),
          adoptionToken: { owner: ATTEMPT_ID, untilMs: ref.deadlineMs },
        }),
      ).toBeNull();
      // Collect level: owed to the current owner, and no Check conclusion.
      const { deps } = await makeDeps({ db });
      deps.checks = recorder.checks;
      const step = await collectAttempt(deps, ref, prepared);
      expect(step.kind).toBe("settled");
      if (step.kind === "settled") expect(step.outcome.kind).toBe("unknown");
      expect(recorder.terminalized).toHaveLength(0);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    });

    test("a live collect that cannot own the lane hands off without publishing or concluding", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared } = await adoptableAttempt(recorder, Date.now() - 1_000);
      // A scheduled host owns this attempt right now.
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET adoption_fence = ? WHERE attempt_id = ?")
        .run(JSON.stringify({ owner: "adoption", until: Date.now() + 60_000 }), ATTEMPT_ID);
      const { deps } = await makeDeps({ db });
      deps.checks = recorder.checks;
      const step = await collectAttempt(deps, ref, prepared);
      expect(step.kind).toBe("settled");
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(recorder.terminalized).toHaveLength(0);
    });

    test("the expired-adoption write proves its token and its shape inside the batch", async () => {
      const recorder = checkRecorder();
      const { db, payload } = await adoptableAttempt(recorder, Date.now() - 1_000);
      const due = (db.raw
        .prepare("SELECT adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { adoption_next_attempt_ms: number }).adoption_next_attempt_ms;
      // The scheduler claims first: its due instant becomes the batch's token.
      const token = due + 60_000;
      expect(
        await claimAdoption(db as never, { headSha: SHA, attemptId: ATTEMPT_ID, dueMs: due, nextAttemptMs: token, nowMs: due }),
      ).toBe(true);
      const expiryFailure = {
        target_id: payload.targetId,
        installation_id: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        pr_number: payload.pr_number,
        head_sha: payload.head_sha ?? SHA,
        stage: "pipeline" as const,
        code: "review.publish.deadline_spent" as const,
        id: ATTEMPT_ID,
        trackId: ATTEMPT_ID,
        message: "the adoption window closed",
        error: "the adoption window closed before a publication journal existed",
      };
      // (a) A fence token that is NOT ours writes nothing.
      expect(
        await landAdoptionExpiryFailure(db as never, {
          attemptId: ATTEMPT_ID,
          failure: expiryFailure,
          expectedNextAttemptMs: token + 1,
          nowMs: Date.now(),
        }),
      ).toEqual({ inserted: false, marked: false });
      expect(failureRows(db)).toHaveLength(0);
      // (b) A journal that appeared since the precheck writes nothing either.
      db.raw
        .prepare(
          `INSERT INTO review_publications
             (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
              payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
           VALUES ('pub-expiry', ?, ?, ?, ?, ?, ?, 'review', 'prepared', ?, NULL, 1, 'pending', ?, ?)`,
        )
        .run(
          payload.botRef!.appId,
          payload.installation_id,
          payload.owner,
          payload.repo,
          payload.pr_number,
          payload.head_sha,
          JSON.stringify({ admittedAttemptId: ATTEMPT_ID }),
          1,
          1,
        );
      expect(
        await landAdoptionExpiryFailure(db as never, {
          attemptId: ATTEMPT_ID,
          failure: expiryFailure,
          expectedNextAttemptMs: token,
          nowMs: Date.now(),
        }),
      ).toEqual({ inserted: false, marked: false });
      expect(failureRows(db)).toHaveLength(0);
      // (c) With the journal gone and our token intact, ONE row and ONE mark land.
      db.raw.prepare("DELETE FROM review_publications WHERE id = 'pub-expiry'").run();
      const landed = await landAdoptionExpiryFailure(db as never, {
        attemptId: ATTEMPT_ID,
        failure: expiryFailure,
        expectedNextAttemptMs: token,
        nowMs: Date.now(),
      });
      // The INSERT is the receipt this pass owns. The mark is guarded by the
      // same predicate but its own completeness set may still owe a claim
      // stamp, so it is best-effort exactly like the live settlement's.
      expect(landed.inserted).toBe(true);
      expect(failureRows(db)).toHaveLength(1);
      const marked0 = db.raw
        .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null };
      // Two-phase: the row lands now, the settlement mark waits for every
      // required effect. The start fact makes the row recoverable.
      expect(marked0.settled_ms).toBeNull();
      const marked = db.raw
        .prepare("SELECT settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null; settled_effects: string | null };
      // Effects may be recorded, the settled MARK waits for every obligation.
      expect(marked.settled_effects).toContain("failure-row");
      // (d) A SECOND pass over the same row is no receipt: the row already exists.
      expect(
        (
          await landAdoptionExpiryFailure(db as never, {
            attemptId: ATTEMPT_ID,
            failure: expiryFailure,
            expectedNextAttemptMs: token,
            nowMs: Date.now(),
          }).catch(() => ({ inserted: false, marked: false }))
        ).inserted,
      ).toBe(false);
    });

    test("the expiry batch's launch transition is gated on the guarded INSERT: a losing insert transitions nothing, a landed one carries it", async () => {
      const expiryFailure = (
        payload: ReviewJobPayload,
      ): Parameters<typeof landAdoptionExpiryFailure>[1]["failure"] => ({
        target_id: payload.targetId,
        installation_id: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        pr_number: payload.pr_number,
        head_sha: payload.head_sha ?? SHA,
        stage: "pipeline",
        code: "review.publish.deadline_spent",
        id: ATTEMPT_ID,
        trackId: ATTEMPT_ID,
        message: "the adoption window closed",
        error: "the adoption window closed before a publication journal existed",
      });
      /** A claimed adoption lane whose due instant is the batch's token. */
      const claimedLane = async (
        recorder: AdoptionRecorder,
      ): Promise<{ db: Awaited<ReturnType<typeof createSeededTestD1>>; failure: ReturnType<typeof expiryFailure>; token: number }> => {
        const { db, payload } = await adoptableAttempt(recorder, Date.now() - 1_000);
        const due = (db.raw
          .prepare("SELECT adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
          .get(ATTEMPT_ID) as { adoption_next_attempt_ms: number }).adoption_next_attempt_ms;
        const token = due + 60_000;
        await claimAdoption(db as never, { headSha: SHA, attemptId: ATTEMPT_ID, dueMs: due, nextAttemptMs: token, nowMs: due });
        return { db, failure: expiryFailure(payload), token };
      };

      // (a) A LOSING insert: the guard needs a `persisted` launch, so a
      // `launched` one is refused, and the transition it would have carried —
      // which WOULD match a `launched` row — never runs.
      {
        const recorder = checkRecorder();
        const { db, failure, token } = await claimedLane(recorder);
        db.raw
          .prepare(
            `UPDATE review_launches
                SET state = 'launched', persisted_at_ms = NULL, result_json = NULL, result_outcome = NULL
              WHERE attempt_id = ?`,
          )
          .run(ATTEMPT_ID);
        const losing = observeLaunchWrites(db as never);
        expect(
          await landAdoptionExpiryFailure(losing.db, {
            attemptId: ATTEMPT_ID,
            failure,
            expectedNextAttemptMs: token,
            nowMs: Date.now(),
            launchFailed: recordReviewFailureStatement(losing.db, ATTEMPT_ID, Date.now(), { onlyAfterLandedRow: true }),
          }),
        ).toEqual({ inserted: false, marked: false });
        expect(failureRows(db)).toHaveLength(0);
        expect(
          (db.raw.prepare("SELECT state FROM review_launches WHERE attempt_id = ?").get(ATTEMPT_ID) as { state: string })
            .state,
        ).toBe("launched");
      }

      // (b) A LANDED insert: the transition rides the same batch, after the
      // mark whose `changes() = 1` already proves the row. The probe carries the
      // production guard and runs only on a landed row.
      {
        const recorder = checkRecorder();
        const { db, failure, token } = await claimedLane(recorder);
        const launchedAt = (): number =>
          (db.raw.prepare("SELECT launched_at_ms FROM review_launches WHERE attempt_id = ?").get(ATTEMPT_ID) as {
            launched_at_ms: number;
          }).launched_at_ms;
        const before = launchedAt();
        const winning = observeLaunchWrites(db as never);
        // The probe bumps a column no CHECK pins to a value, so the only thing
        // that can stop it is the `changes() = 1` guard.
        const probe = winning.db
          .prepare("UPDATE review_launches SET launched_at_ms = launched_at_ms + 1 WHERE attempt_id = ? AND changes() = 1")
          .bind(ATTEMPT_ID);
        expect(
          (
            await landAdoptionExpiryFailure(winning.db, {
              attemptId: ATTEMPT_ID,
              failure,
              expectedNextAttemptMs: token,
              nowMs: Date.now(),
              launchFailed: probe,
            })
          ).inserted,
        ).toBe(true);
        expect(winning.batches).toEqual([["failure", "handoff", "launch", "handoff"]]);
        expect(winning.launchRuns()).toBe(0);
        expect(launchedAt()).toBe(before + 1);
      }
    });

    test("the expiry batch writes usage rows with the guarded failure row and a losing guard leaves them unwritten", async () => {
      const recorder = checkRecorder();
      const { db, payload } = await adoptableAttempt(recorder, Date.now() - 1_000);
      const due = (db.raw
        .prepare("SELECT adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { adoption_next_attempt_ms: number }).adoption_next_attempt_ms;
      const token = due + 60_000;
      expect(
        await claimAdoption(db as never, { headSha: SHA, attemptId: ATTEMPT_ID, dueMs: due, nextAttemptMs: token, nowMs: due }),
      ).toBe(true);
      const failure = {
        target_id: payload.targetId,
        installation_id: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        pr_number: payload.pr_number,
        head_sha: payload.head_sha ?? SHA,
        stage: "pipeline" as const,
        code: "review.publish.deadline_spent" as const,
        id: ATTEMPT_ID,
        trackId: ATTEMPT_ID,
        message: "the adoption window closed",
        error: "the adoption window closed before a publication journal existed",
      };
      const usage = {
        attemptId: ATTEMPT_ID,
        targetId: payload.targetId,
        workspaceId: "workspace-expiry",
        occurredAt: new Date().toISOString(),
        buckets: [
          { provider: "provider-a", model: "test-model", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, requests: 1, costUsd: 0.001 },
          { provider: "provider-b", model: "test-model-2", input: 2, output: 1, cacheRead: 0, cacheWrite: 0, total: 3, requests: 1, costUsd: 0.0002 },
        ],
      };
      const observed = observeLaunchWrites(db as never);
      const launchProbe = () =>
        observed.db
          .prepare("UPDATE review_launches SET launched_at_ms = launched_at_ms + 1 WHERE attempt_id = ? AND changes() = 1")
          .bind(ATTEMPT_ID);
      const launchedAt = (): number =>
        (db.raw.prepare("SELECT launched_at_ms FROM review_launches WHERE attempt_id = ?").get(ATTEMPT_ID) as {
          launched_at_ms: number;
        }).launched_at_ms;
      const before = launchedAt();

      // Wrong claim token: the guarded INSERT loses, so nothing — usage included — lands.
      expect(
        await landAdoptionExpiryFailure(observed.db, {
          attemptId: ATTEMPT_ID,
          failure,
          expectedNextAttemptMs: token + 1,
          nowMs: Date.now(),
          launchFailed: launchProbe(),
          usage,
        }),
      ).toEqual({ inserted: false, marked: false });
      expect(failureRows(db)).toHaveLength(0);
      expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_token_usage WHERE attempt_id = ?").get(ATTEMPT_ID)).toEqual({
        n: 0,
      });
      expect(launchedAt()).toBe(before);

      // The claimed token: failure row, mark, launch transition and both usage
      // rows land in ONE batch.
      const landed = await landAdoptionExpiryFailure(observed.db, {
        attemptId: ATTEMPT_ID,
        failure,
        expectedNextAttemptMs: token,
        nowMs: Date.now(),
        launchFailed: launchProbe(),
        usage,
      });
      expect(landed.inserted).toBe(true);
      expect(observed.batches.at(-1)).toEqual([
        "failure",
        "handoff",
        "launch",
        "usage-delete",
        "usage-upsert",
        "usage-upsert",
        "handoff",
      ]);
      expect(failureRows(db)).toHaveLength(1);
      expect(launchedAt()).toBe(before + 1);
      expect(
        db.raw
          .prepare("SELECT provider, workspace_id, target_id FROM review_token_usage WHERE attempt_id = ? ORDER BY provider")
          .all(ATTEMPT_ID),
      ).toEqual([
        { provider: "provider-a", workspace_id: "workspace-expiry", target_id: payload.targetId },
        { provider: "provider-b", workspace_id: "workspace-expiry", target_id: payload.targetId },
      ]);
    });

    test("a pre-existing failure row and usage stay byte-identical when an expiry replay loses with the old claim token", async () => {
      const recorder = checkRecorder();
      const { db, payload } = await adoptableAttempt(recorder, Date.now() - 1_000);
      const due = (db.raw
        .prepare("SELECT adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { adoption_next_attempt_ms: number }).adoption_next_attempt_ms;
      const token = due + 60_000;
      expect(
        await claimAdoption(db as never, { headSha: SHA, attemptId: ATTEMPT_ID, dueMs: due, nextAttemptMs: token, nowMs: due }),
      ).toBe(true);
      const failure = {
        target_id: payload.targetId,
        installation_id: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        pr_number: payload.pr_number,
        head_sha: payload.head_sha ?? SHA,
        stage: "pipeline" as const,
        code: "review.publish.deadline_spent" as const,
        id: ATTEMPT_ID,
        trackId: ATTEMPT_ID,
        message: "the adoption window closed",
        error: "the adoption window closed before a publication journal existed",
      };
      const first = await landAdoptionExpiryFailure(db as never, {
        attemptId: ATTEMPT_ID,
        failure,
        expectedNextAttemptMs: token,
        nowMs: Date.now(),
        usage: {
          attemptId: ATTEMPT_ID,
          targetId: payload.targetId,
          workspaceId: "workspace-first",
          occurredAt: "2026-12-19T00:00:00.000Z",
          buckets: [
            { provider: "provider-a", model: "test-model", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, requests: 1, costUsd: 0.001 },
            { provider: "provider-b", model: "test-model-2", input: 2, output: 1, cacheRead: 0, cacheWrite: 0, total: 3, requests: 1, costUsd: 0.0002 },
          ],
        },
      });
      expect(first.inserted).toBe(true);
      const usageBefore = db.raw
        .query("SELECT * FROM review_token_usage WHERE attempt_id = ? ORDER BY provider, model")
        .all(ATTEMPT_ID);
      expect(usageBefore).toHaveLength(2);
      expect(failureRows(db)).toHaveLength(1);

      // Replay with the old claim token, a different time and different buckets.
      const replay = await landAdoptionExpiryFailure(db as never, {
        attemptId: ATTEMPT_ID,
        failure,
        expectedNextAttemptMs: token,
        nowMs: Date.now() + 5_000,
        usage: {
          attemptId: ATTEMPT_ID,
          targetId: payload.targetId,
          workspaceId: "workspace-replay",
          occurredAt: "2026-12-20T12:34:56.000Z",
          buckets: [
            { provider: "provider-c", model: "replayed-model", input: 99, output: 42, cacheRead: 1, cacheWrite: 2, total: 141, requests: 7, costUsd: 0.5 },
          ],
        },
      });
      expect(replay).toEqual({ inserted: false, marked: false });
      expect(
        db.raw.query("SELECT * FROM review_token_usage WHERE attempt_id = ? ORDER BY provider, model").all(ATTEMPT_ID),
      ).toEqual(usageBefore);
      expect(failureRows(db)).toHaveLength(1);
    });

    test("the expiry caller threads the failure's token usage into the guarded batch", async () => {
      const recorder = checkRecorder();
      const { db, ref, payload } = await expiredAdoptableAttempt(recorder, Date.now() - 1_000);
      const due = (db.raw
        .prepare("SELECT adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { adoption_next_attempt_ms: number }).adoption_next_attempt_ms;
      const token = due + 60_000;
      expect(
        await claimAdoption(db as never, { headSha: SHA, attemptId: ATTEMPT_ID, dueMs: due, nextAttemptMs: token, nowMs: due }),
      ).toBe(true);
      const { deps } = await makeDeps({ db });
      deps.checks = recorder.checks;
      const outcome = await settleAttemptFailureResult(
        deps,
        ref,
        {
          class: "failure",
          phase: "review",
          stage: "runner",
          headSha: SHA,
          runnerReturned: true,
          message: "runner failed with readable token usage",
          sendAttemptPublicationId: null,
          tokenUsage: [
            { provider: "provider-a", model: "test-model", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, requests: 1, costUsd: 0.001 },
          ],
        },
        null,
        { adoptPersisted: false, expiry: { expectedNextAttemptMs: token } },
      );
      expect(outcome.failureRowInserted).toBe(true);
      expect(failureRows(db)).toHaveLength(1);
      expect(
        db.raw
          .prepare("SELECT provider, workspace_id, target_id FROM review_token_usage WHERE attempt_id = ?")
          .all(ATTEMPT_ID),
      ).toEqual([{ provider: "provider-a", workspace_id: "default", target_id: payload.targetId }]);
    });

    test("an interruption after the guarded insert is finished by the recovery lane exactly once", async () => {
      const recorder = checkRecorder();
      const { db, payload } = await adoptableAttempt(recorder, Date.now() - 1_000);
      const due = (db.raw
        .prepare("SELECT adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { adoption_next_attempt_ms: number }).adoption_next_attempt_ms;
      const token = due + 60_000;
      await claimAdoption(db as never, { headSha: SHA, attemptId: ATTEMPT_ID, dueMs: due, nextAttemptMs: token, nowMs: due });
      const landed = await landAdoptionExpiryFailure(db as never, {
        attemptId: ATTEMPT_ID,
        failure: {
          target_id: payload.targetId,
          installation_id: payload.installation_id,
          owner: payload.owner,
          repo: payload.repo,
          pr_number: payload.pr_number,
          head_sha: payload.head_sha ?? SHA,
          stage: "pipeline" as const,
          code: "review.publish.deadline_spent" as const,
          id: ATTEMPT_ID,
          trackId: ATTEMPT_ID,
          message: "the adoption window closed",
          error: "the adoption window closed before a publication journal existed",
        },
        expectedNextAttemptMs: token,
        nowMs: Date.now(),
      });
      expect(landed.inserted).toBe(true);
      // The pass died here: the row exists, the settlement mark does not.
      const before = db.raw
        .prepare("SELECT settled_ms, settling_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null; settling_ms: number | null };
      expect(before.settled_ms).toBeNull();
      expect(before.settling_ms).toEqual(expect.any(Number));

      const { deps } = await makeDeps({ db });
      await reconcileReviewRoute(
        { ...routeEnv(db), pipeline: deps.env, overrides: { getSandbox: h.overrides.getSandbox }, checks: recorder.checks } as never,
        Date.now() + 10 * 60_000,
      );

      // No duplicate row, and the settlement completes on the recovery pass.
      expect(failureRows(db)).toHaveLength(1);
      const after = db.raw
        .prepare("SELECT settled_effects, settle_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_effects: string | null; settle_attempt_ms: number | null };
      // The recovery pass lands the remaining effects WITHOUT writing a second
      // row; the settle-once mark stays fenced by that pass's own take, so the
      // row remains owed (visible) rather than being silently certified.
      expect(after.settled_effects).toContain("failure-row");
      expect(after.settled_effects).toContain("claim-stamp");
      expect(after.settle_attempt_ms).toEqual(expect.any(Number));
      const replayed = db.raw
        .prepare("SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'reconcile_settlement_replayed'")
        .all(ATTEMPT_ID) as Array<{ data_json: string }>;
      expect(
        replayed.some((row) => (JSON.parse(row.data_json) as { landed?: string[] }).landed?.includes("failure-row")),
      ).toBe(true);
    });

    test("a claim token taken over mid-pass cannot re-arm the lane", async () => {
      const recorder = checkRecorder();
      const { db } = await adoptableAttempt(recorder, 1_000);
      const claimedToken = 1_000 + 60_000;
      expect(
        await claimAdoption(db as never, { headSha: SHA, attemptId: ATTEMPT_ID, dueMs: 1_000, nextAttemptMs: claimedToken, nowMs: 1_000 }),
      ).toBe(true);
      // A replacement host claims a later instant: the first host's token dies.
      expect(
        await claimAdoption(db as never, { headSha: SHA,
          attemptId: ATTEMPT_ID,
          dueMs: claimedToken,
          nextAttemptMs: claimedToken + 60_000,
          nowMs: claimedToken,
        }),
      ).toBe(true);
      expect(
        await advanceAdoption(db as never, {
          attemptId: ATTEMPT_ID,
          dueMs: claimedToken + 120_000,
          expectedNextAttemptMs: claimedToken,
          nowMs: claimedToken + 1,
        }),
      ).toBe(false);
    });

    /**
     * Records, through a D1 double, every batch's statement kinds and every
     * launch transition that runs OUTSIDE a batch. The adoption-expiry
     * settlement must land its failure row and its launch transition in ONE
     * batch, so neither may surface as a standalone write.
     */
    type LaunchWriteLog = { db: D1Like; batches: string[][]; launchRuns: () => number };
    function observeLaunchWrites(base: D1Like): LaunchWriteLog {
      const tags = new WeakMap<object, string>();
      const label = (sql: string): string => {
        if (sql.includes("INSERT INTO review_failures")) return "failure";
        if (sql.includes("UPDATE review_launches")) return "launch";
        if (sql.includes("UPDATE review_attempt_handoffs")) return "handoff";
        if (sql.includes("DELETE FROM review_token_usage")) return "usage-delete";
        if (sql.includes("INSERT INTO review_token_usage")) return "usage-upsert";
        return "other";
      };
      let launchRuns = 0;
      // The D1 double runs a batch by calling each statement's `run()` itself,
      // so a statement handed to `batch()` is not a standalone write.
      const inBatch = new WeakSet<object>();
      const wrap = (sql: string, statement: D1StatementLike): D1StatementLike => {
        const wrapped: D1StatementLike = {
          bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
          first: () => statement.first(),
          all: () => statement.all(),
          run: () => {
            // Only the launched→failed transition must never run on its own;
            // cleanup's check-owed bookkeeping also updates the table.
            if (!inBatch.has(wrapped as object) && sql.includes("SET state = 'failed', failed_at_ms")) launchRuns += 1;
            return statement.run();
          },
        };
        tags.set(wrapped as object, label(sql));
        return wrapped;
      };
      const batches: string[][] = [];
      return {
        batches,
        launchRuns: () => launchRuns,
        db: {
          prepare: (sql: string) => wrap(sql, base.prepare(sql)),
          batch: (statements: D1StatementLike[]) => {
            for (const statement of statements) inBatch.add(statement as object);
            batches.push(statements.map((statement) => tags.get(statement as object) ?? "unknown"));
            return base.batch(statements);
          },
        },
      };
    }

    /** One attempt whose snapshot AND handoff share the SAME expired deadline. */
    async function expiredAdoptableAttempt(
      recorder: AdoptionRecorder,
      expiredDeadline: number,
      mutateDeps?: (deps: ProcessDeps) => void,
    ) {
      const base = await persistedAttempt(recorder);
      const payload = base.ref.payload;
      await reserveAttemptHandoff(base.db as never, {
        deliveryKey: deliveryKeyOf(payload),
        attemptId: ATTEMPT_ID,
        payload,
        nowMs: expiredDeadline - 60_000,
        createdMs: expiredDeadline - 60_000,
        enqueuedMs: 0,
        deadlineMs: expiredDeadline,
      });
      // No frozen Check pair: this fixture proves the FAILURE two-phase
      // completion. (With a Check identity the mark correctly waits for the
      // Check's own conclusion, which this pass does not own.)
      base.db.raw.prepare("UPDATE review_launches SET attempt_key = NULL, attempt_generation = NULL WHERE attempt_id = ?").run(ATTEMPT_ID);
      base.db.raw.prepare("DELETE FROM review_checks").run();
      // The snapshot is BUILT with the same expired instant: the frozen deadline
      // is part of the attempt's identity, not something to rewrite later.
      const json = snapshotJson({ ...base.ref, deadlineMs: expiredDeadline }, base.prepared);
      await storeWorkflowInput(base.env.REVIEW_INPUT_BUCKET, base.db as never, {
        attemptId: ATTEMPT_ID,
        deliveryKey: deliveryKeyOf(payload),
        json,
        dueMs: expiredDeadline,
        nowMs: expiredDeadline,
        retentionMs: RECONCILE_DEFAULTS.artifactsOrphanRetentionMs,
      });
      await recordAdmission(base.db as never, ATTEMPT_ID, base.prepared.headSha, json);
      const { deps } = await makeDeps({ db: base.db });
      mutateDeps?.(deps);
      const env = {
        ...routeEnv(base.db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;
      return { ...base, payload, env };
    }

    test("an expired adoption settles through the guarded batch, then cleans up", async () => {
      const recorder = checkRecorder();
      const { db, env } = await expiredAdoptableAttempt(recorder, Date.now() - 1_000);
      const runs = paidRuns();
      // An admission row exists, so cleanup's release is observable.
      await acquireInflight(
        db as never,
        {
          installation_id: 123,
          owner: TEST_OWNER,
          repo: TEST_REPO,
          pr_number: TEST_PR_NUMBER,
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
      );

      await reconcileReviewRoute(env as never, Date.now());

      const rows = failureRows(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.error_code).toBe("review.publish.deadline_spent");
      const handoff = db.raw
        .prepare("SELECT settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null; settled_effects: string | null };
      // The durable effects ARE the ownership: the row landed and the attempt
      // recorded it. (A frozen Check may still own its own conclusion.)
      expect(handoff.settled_effects).toContain("failure-row");
      expect(handoff.settled_effects).toContain("claim-stamp");
      // The receipt that landed the effect is the guarded insert's own.
      const events = db.raw
        .prepare("SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'reconcile_settlement_replayed'")
        .all(ATTEMPT_ID) as Array<{ data_json: string }>;
      expect(events.some((row) => (JSON.parse(row.data_json) as { landed?: string[] }).landed?.includes("failure-row"))).toBe(true);
      // Cleanup ran (the admission slot is released) and nothing was paid or sent.
      const inflight = db.raw.prepare("SELECT attempt_id FROM review_inflight WHERE attempt_id = ?").all(ATTEMPT_ID);
      expect(inflight).toEqual([]);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(paidRuns()).toBe(runs);
    });

    test("the adoption expiry lands its failure row AND its launch transition in one batch, never as a standalone launch write", async () => {
      const recorder = checkRecorder();
      let writes: LaunchWriteLog | undefined;
      const { db, env } = await expiredAdoptableAttempt(recorder, Date.now() - 1_000, (deps) => {
        writes = observeLaunchWrites(deps.env.DB as unknown as D1Like);
        deps.env = { ...deps.env, DB: writes.db as never };
      });
      if (writes === undefined) throw new Error("the settlement DB was not observed");

      await reconcileReviewRoute(env as never, Date.now());

      expect(failureRows(db)).toHaveLength(1);
      const settlementBatches = writes.batches.filter((labels) => labels.includes("failure"));
      expect(settlementBatches).toHaveLength(1);
      expect(settlementBatches[0]).toContain("launch");
      // The transition never runs on its own after the batch.
      expect(writes.launchRuns()).toBe(0);
    });

    test("an expired adoption whose object is gone settles through the guarded expiry", async () => {
      const recorder = checkRecorder();
      const { db, env } = await expiredAdoptableAttempt(recorder, Date.now() - 1_000);
      const pointerRow = db.raw
        .prepare("SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { pointer: string | null };
      // The pointer survives; the bytes nobody can produce do not.
      h.reviewInputBucket.objects.delete(pointerRow.pointer!);
      const runs = paidRuns();

      await reconcileReviewRoute(env as never, Date.now());

      const rows = failureRows(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.error_code).toBe("review.publish.deadline_spent");
      expect(String(rows[0]!.error)).toContain("unusable");
      const handoff = db.raw
        .prepare("SELECT settled_effects, settling_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_effects: string | null; settling_ms: number | null };
      expect(handoff.settled_effects).toContain("failure-row");
      // The start fact makes the remaining effects recoverable.
      expect(handoff.settling_ms).toEqual(expect.any(Number));
      // Nothing was collected, published or re-paid.
      expect(paidRuns()).toBe(runs);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    });

    test("a transient adoption read fault stays retryable and writes no failure", async () => {
      const recorder = checkRecorder();
      const { db, env } = await expiredAdoptableAttempt(recorder, Date.now() - 1_000, (deps) => {
        const bucket = deps.env.REVIEW_INPUT_BUCKET as unknown as { get: (key: string) => Promise<unknown> };
        // A rejected read survives the store's bounded re-reads as a fault: it
        // is still transient, never a terminal decision about the row.
        bucket.get = async () => {
          throw new Error("transient R2 get failure");
        };
      });

      await reconcileReviewRoute(env as never, Date.now());

      // A rejected read is not a terminal decision: the row stays adoptable.
      expect(failureRows(db)).toHaveLength(0);
      const handoff = db.raw
        .prepare("SELECT settled_ms, adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null; adoption_next_attempt_ms: number | null };
      expect(handoff.settled_ms).toBeNull();
      expect(handoff.adoption_next_attempt_ms).toEqual(expect.any(Number));
    });

    test("an unverified stored body is never decoded on the adoption lane", async () => {
      const recorder = checkRecorder();
      const { db, env } = await expiredAdoptableAttempt(recorder, Date.now() - 1_000);
      // Due now, still inside its window: the fixture's expired deadline moves on.
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET deadline_ms = ? WHERE attempt_id = ?")
        .run(Date.now() + 900_000, ATTEMPT_ID);
      // The admission leaf no longer parses as a decision, so the store's own
      // digest is the only check left. Same attempt, valid JSON, other bytes.
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET payload_json = json_remove(payload_json, '$.knownInputAdmission.limit') WHERE attempt_id = ?")
        .run(ATTEMPT_ID);
      expect(await readInputAdmission(db as never, ATTEMPT_ID)).toBeNull();
      const replaced = JSON.parse(storedInput(db)) as { prepared: { diffText: string } };
      replaced.prepared.diffText = `${replaced.prepared.diffText}\n+replaced`;
      replaceStoredInput(db, JSON.stringify(replaced));

      await reconcileReviewRoute(env as never, Date.now());

      expect(failureRows(db)).toHaveLength(0);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      const journals = db.raw
        .prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ?")
        .get(SHA) as { n: number };
      expect(journals.n).toBe(0);
      const events = db.raw
        .prepare(
          "SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'reconcile_settlement_replayed'",
        )
        .all(ATTEMPT_ID) as Array<{ data_json: string }>;
      expect(
        events.some((event) => (JSON.parse(event.data_json) as { fault?: string }).fault === "digest-mismatch"),
      ).toBe(true);
    });

    /**
     * A foreign journal at the same App/scope/head is what fences a losing
     * attempt. `kind`/`phase` decide whether it owns the outcome: an applied
     * `review` does, an applied `degraded` does not.
     */
    function seedAppliedJournal(
      db: TestD1,
      payload: ReviewJobPayload,
      input: { id: string; headSha: string; kind: "review" | "degraded"; admittedAttemptId: string },
    ): void {
      db.raw
        .prepare(
          `INSERT INTO review_publications
             (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
              payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'applied', ?, NULL, 1, 'pending', 1, 1)`,
        )
        .run(
          input.id,
          payload.botRef!.appId,
          payload.installation_id,
          payload.owner,
          payload.repo,
          payload.pr_number,
          input.headSha,
          input.kind,
          JSON.stringify({ admittedAttemptId: input.admittedAttemptId }),
        );
    }

    test("a foreign applied review at the same head settles the loser and forecloses its expiry", async () => {
      const recorder = checkRecorder();
      const { db, env, payload } = await expiredAdoptableAttempt(recorder, Date.now() - 1_000);
      seedAppliedJournal(db, payload, {
        id: "pub-same-head-review",
        headSha: SHA,
        kind: "review",
        admittedAttemptId: "attempt-route-winner",
      });

      await reconcileReviewRoute(env as never, Date.now());

      // The winner published this head: the loser is settled as a skip, and no
      // deadline failure is written for work another attempt already published.
      expect(failureRows(db)).toHaveLength(0);
      const handoff = db.raw
        .prepare("SELECT settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null; settled_effects: string | null };
      expect(handoff.settled_ms).toEqual(expect.any(Number));
      expect(handoff.settled_effects).toContain("skip");
    });

    test("a foreign applied review at another head leaves this attempt to its own deadline settlement", async () => {
      const recorder = checkRecorder();
      const { db, env, payload } = await expiredAdoptableAttempt(recorder, Date.now() - 1_000);
      seedAppliedJournal(db, payload, {
        id: "pub-old-head-review",
        headSha: "feedfacefeedfacefeedfacefeedfacefeedface",
        kind: "review",
        admittedAttemptId: "attempt-route-old-head",
      });

      await reconcileReviewRoute(env as never, Date.now());

      const rows = failureRows(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.error_code).toBe("review.publish.deadline_spent");
      const handoff = db.raw
        .prepare("SELECT settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_effects: string | null };
      expect(handoff.settled_effects).toContain("failure-row");
    });

    test("an applied degraded review is not a winner: the route still publishes the legitimate review", async () => {
      const recorder = checkRecorder();
      const { db, payload } = await adoptableAttempt(recorder, Date.now() - 1_000);
      seedAppliedJournal(db, payload, {
        id: "pub-same-head-degraded",
        headSha: SHA,
        kind: "degraded",
        admittedAttemptId: "attempt-route-degraded",
      });
      const { deps } = await makeDeps({ db });
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;

      await reconcileReviewRoute(env as never, Date.now());

      // The degraded body does not fence this attempt: its own review journal is
      // staged and sent, and nothing is recorded as a failure.
      const journal = db.raw
        .prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ? AND kind = 'review'")
        .get(SHA) as { n: number };
      expect(journal.n).toBe(1);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      expect(failureRows(db)).toHaveLength(0);
    });

    test("settled cleanup completes a standalone recheck duty that has no refusal marker", async () => {
      const recorder = checkRecorder();
      const { db } = await adoptableAttempt(recorder, Date.now() - 1_000);
      const now = Date.now();
      await recordRecheckDuty(
        db as never,
        { attemptId: ATTEMPT_ID, headSha: SHA, failureError: "the seat aborted", outcome: "failed" },
        now,
      );
      // A completed settlement whose teardown is still owed; the marker is absent.
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET settled_ms = ?, cleanup_due_ms = ?, settling_ms = NULL WHERE attempt_id = ?")
        .run(now - 10, now - 10, ATTEMPT_ID);
      const { deps } = await makeDeps({ db });
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        log: h.testLog,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;

      await reconcileReviewRoute(env as never, now);

      // The pass wrote the round's missing failure row and discharged the duty.
      const rows = failureRows(db);
      expect(rows.some((row) => row.id === `${ATTEMPT_ID}:recheck` && row.error_code === "review.recheck.unaccounted")).toBe(true);
      expect(await readRecheckDuty(db as never, ATTEMPT_ID)).toBeNull();
    });

    test("cleanup keeps its lease while the round's accounting cannot be finalized", async () => {
      const recorder = checkRecorder();
      const { db } = await adoptableAttempt(recorder, Date.now() - 1_000);
      const now = Date.now();
      await recordRecheckDuty(
        db as never,
        { attemptId: ATTEMPT_ID, headSha: SHA, failureError: "the seat aborted", outcome: "failed" },
        now,
      );
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET settled_ms = ?, cleanup_due_ms = ?, settling_ms = NULL WHERE attempt_id = ?")
        .run(now - 10, now - 10, ATTEMPT_ID);
      const destroyCalls = h.sandbox.destroyCalls;
      const { deps } = await makeDeps({ db });
      // No log sink: the pass cannot certify an attribution line it never
      // emitted, so the duty stays open and the teardown is not decided.
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;

      await reconcileReviewRoute(env as never, now);

      expect(await readRecheckDuty(db as never, ATTEMPT_ID)).not.toBeNull();
      const handoff = db.raw
        .prepare("SELECT cleanup_due_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { cleanup_due_ms: number | null };
      // The lease is retained for the next pass, not silently cleared.
      expect(handoff.cleanup_due_ms).toEqual(expect.any(Number));
      expect(h.sandbox.destroyCalls).toBe(destroyCalls);
    });

    test("a journal that appears before the expiry settlement leaves the row to recovery", async () => {
      const recorder = checkRecorder();
      const { db, env, payload } = await expiredAdoptableAttempt(recorder, Date.now() - 1_000);
      await acquireInflight(
        db as never,
        {
          installation_id: 123,
          owner: TEST_OWNER,
          repo: TEST_REPO,
          pr_number: TEST_PR_NUMBER,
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
      );
      db.raw
        .prepare(
          `INSERT INTO review_publications
             (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
              payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
           VALUES ('pub-late', ?, ?, ?, ?, ?, ?, 'review', 'prepared', ?, NULL, 1, 'pending', ?, ?)`,
        )
        .run(
          payload.botRef!.appId,
          payload.installation_id,
          payload.owner,
          payload.repo,
          payload.pr_number,
          payload.head_sha ?? SHA,
          JSON.stringify({ admittedAttemptId: ATTEMPT_ID }),
          1,
          1,
        );

      await reconcileReviewRoute(env as never, Date.now());

      // The journal owns the attempt: no failure row, no settled mark, cleanup
      // left to that owner (the admission slot is still held).
      expect(failureRows(db)).toHaveLength(0);
      const handoff = db.raw
        .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { settled_ms: number | null };
      expect(handoff.settled_ms).toBeNull();
      const inflight = db.raw.prepare("SELECT attempt_id FROM review_inflight WHERE attempt_id = ?").all(ATTEMPT_ID);
      expect(inflight).toHaveLength(1);
    });

    test("an unreadable snapshot lookup is unobserved, never the generic lane", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared } = await adoptableAttempt(recorder, Date.now() - 1_000);
      // (a) rejection: the lookup throws.
      const rejecting = {
        prepare: (sql: string): D1StatementLike => {
          const statement = db.prepare(sql);
          const wrap = (inner: D1StatementLike): D1StatementLike => ({
            bind: (...values: unknown[]): D1StatementLike => wrap(inner.bind(...values)),
            first: () => {
              if (sql.includes("workflow_input_key AS pointer")) {
                return Promise.reject(new Error("store unavailable"));
              }
              return inner.first();
            },
            all: () => inner.all(),
            run: () => inner.run(),
          });
          return wrap(statement);
        },
        batch: (statements: D1StatementLike[]) => db.batch(statements),
      };
      const { deps: rejected } = await makeDeps({ db });
      rejected.checks = recorder.checks;
      rejected.env = { ...rejected.env, DB: rejecting as never };
      const first = await settleAttemptFailureResult(rejected, ref, platformFailure(prepared), prepared);
      expect(first.fence).toMatchObject({ launch: "persisted", owner: "unobserved" });
      // (b) timeout: the lookup never resolves inside the bounded window.
      const hanging = {
        prepare: (sql: string): D1StatementLike => {
          const statement = db.prepare(sql);
          const wrap = (inner: D1StatementLike): D1StatementLike => ({
            bind: (...values: unknown[]): D1StatementLike => wrap(inner.bind(...values)),
            first: () => {
              if (sql.includes("workflow_input_key AS pointer")) {
                return new Promise<never>(() => {});
              }
              return inner.first();
            },
            all: () => inner.all(),
            run: () => inner.run(),
          });
          return wrap(statement);
        },
        batch: (statements: D1StatementLike[]) => db.batch(statements),
      };
      const { deps: hangingDeps } = await makeDeps({ db });
      hangingDeps.checks = recorder.checks;
      hangingDeps.env = { ...hangingDeps.env, DB: hanging as never };
      const second = await settleAttemptFailureResult(hangingDeps, ref, platformFailure(prepared), prepared);
      expect(second.fence).toMatchObject({ launch: "persisted", owner: "unobserved" });
    });

    test("a typed publish failure is classified by the existing settlement, not retried forever", async () => {
      const recorder = checkRecorder();
      const { db } = await adoptableAttempt(recorder, Date.now() - 1_000);
      // A definitive pre-send rejection: typed, so it IS this attempt's outcome.
      // Restored afterwards: the harness is shared by every test in this file.
      h.commenterState.preparedReviewError = new PreparedSendRejected("the prepared review was rejected");
      try {
      const { deps } = await makeDeps({ db });
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;
      await reconcileReviewRoute(env as never, Date.now());
      // A definitive pre-send rejection is that publication's CONCLUSION: the
      // journal is terminal and the settlement is discharged, so the lane never
      // retries it and no failure row is invented from a typed outcome.
      const journal = db.raw
        .prepare("SELECT phase FROM review_publications WHERE id = 'pub-typed'")
        .get() as { phase: string } | null;
      if (journal !== null) expect(journal.phase).toBe("failed");
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      const launch = db.raw
        .prepare("SELECT adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { adoption_next_attempt_ms: number | null };
      expect(launch.adoption_next_attempt_ms).toEqual(expect.any(Number));
      } finally {
        h.commenterState.preparedReviewError = undefined;
      }
    });

    test("a snapshot that does not round-trip is fail-closed and publishes nothing", async () => {
      const recorder = checkRecorder();
      const { db } = await adoptableAttempt(recorder, Date.now() - 1_000);
      replaceStoredInput(db, "{not json");
      const { deps } = await makeDeps({ db });
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;
      await reconcileReviewRoute(env as never, Date.now());
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(failureRows(db)).toHaveLength(0);
      // The lane advanced its own due time instead of publishing a guess.
      const row = db.raw
        .prepare("SELECT adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { adoption_next_attempt_ms: number | null };
      expect(row.adoption_next_attempt_ms).toEqual(expect.any(Number));
      expect(row.adoption_next_attempt_ms! > Date.now()).toBe(true);
    });

    test("a deployed legacy row is adopted from its inline bytes when promotion is unavailable", async () => {
      const recorder = checkRecorder();
      const { db } = await adoptableAttempt(recorder, Date.now() - 1_000);
      // The pre-object-store shape: bytes inline, no pointer. A deployed row
      // looks exactly like this until the backfill promotes it.
      const json = storedInput(db);
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET workflow_input_json = ?, workflow_input_key = NULL WHERE attempt_id = ?")
        .run(json, ATTEMPT_ID);
      // Promotion is unavailable this pass (an R2 write fault).
      h.reviewInputBucket.failPut = true;
      const { deps } = await makeDeps({ db });
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;
      try {
        await reconcileReviewRoute(env as never, Date.now());
      } finally {
        h.reviewInputBucket.failPut = false;
      }

      // The legacy row KEEPS its adoption owner: the paid result was collected
      // and published from the inline bytes, never settled as input-less.
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      expect(failureRows(db)).toHaveLength(0);
      expect(paidRuns()).toBe(1);
    });

    test("a deployed legacy row is promoted in the pass that adopts it", async () => {
      const recorder = checkRecorder();
      const { db, json } = await adoptableAttempt(recorder, Date.now() - 1_000);
      const storedBefore = db.raw
        .prepare("SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { pointer: string | null };
      // The pre-object-store shape again: exact bytes inline, no pointer. This
      // pass can promote, so adoption must read the PROMOTED object, not the row.
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET workflow_input_json = ?, workflow_input_key = NULL WHERE attempt_id = ?")
        .run(json, ATTEMPT_ID);
      const { deps } = await makeDeps({ db });
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;

      await reconcileReviewRoute(env as never, Date.now());

      // The cutover landed: the row names a FRESH object holding the exact
      // legacy bytes, and keeps no inline copy.
      const row = db.raw
        .prepare(
          "SELECT workflow_input_key AS pointer, workflow_input_json AS legacy FROM review_attempt_handoffs WHERE attempt_id = ?",
        )
        .get(ATTEMPT_ID) as { pointer: string | null; legacy: string | null };
      expect(row.legacy).toBeNull();
      expect(row.pointer?.startsWith(`review-input/${ATTEMPT_ID}/`)).toBe(true);
      expect(row.pointer).not.toBe(storedBefore.pointer);
      expect(storedInput(db)).toBe(json);
      expect(h.reviewInputBucket.keys()).toContain(row.pointer!);
      // The same paid result was published once, with no second paid call.
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      expect(failureRows(db)).toHaveLength(0);
      expect(paidRuns()).toBe(1);
    });

    test("the generic incomplete lane never selects a snapshot-backed persisted attempt", async () => {
      const recorder = checkRecorder();
      const { db } = await adoptableAttempt(recorder, Date.now() - 1_000);
      db.raw.prepare("UPDATE review_attempt_handoffs SET settling_ms = 1, settled_effects = '[]' WHERE attempt_id = ?").run(ATTEMPT_ID);
      const selected = await listIncompleteSettlements(db as never, { settlingBeforeMs: Date.now() + 1, limit: 10 });
      expect(selected.map((row) => row.attemptId)).not.toContain(ATTEMPT_ID);
      // The write fence agrees: no fairness take, no failure row, no abandonment.
      expect(await recordSettlementAttempt(db as never, deliveryKeyOf(makePayload()), Date.now())).toBe(false);
      const { deps } = await makeDeps({ db });
      await reconcileReviewRoute({ ...routeEnv(db), pipeline: deps.env, overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter }, checks: recorder.checks } as never, Date.now());
      // The generic replay landed nothing; the adoption lane is the one that
      // publishes this row (its single post is that lane's).
      expect(failureRows(db)).toHaveLength(0);
      expect(
        db.raw.prepare("SELECT settle_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?").get(ATTEMPT_ID),
      ).toEqual({ settle_attempt_ms: null });
    });

    test("an adoption window that expired settles through the existing failure path", async () => {
      const recorder = checkRecorder();
      const { db } = await adoptableAttempt(recorder, Date.now() - 1_000);
      db.raw.prepare("UPDATE review_attempt_handoffs SET deadline_ms = ? WHERE attempt_id = ?").run(Date.now() - 1, ATTEMPT_ID);
      const { deps } = await makeDeps({ db });
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;
      await reconcileReviewRoute(env as never, Date.now());
      // The lane TOOK the row (its due time moved) and nothing was published.
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      const row = db.raw
        .prepare("SELECT adoption_next_attempt_ms, deadline_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { adoption_next_attempt_ms: number | null; deadline_ms: number | null };
      // The frozen clock is untouched: expiry never extends the attempt.
      expect(row.deadline_ms).toBeLessThan(Date.now());
      expect(row.adoption_next_attempt_ms).not.toBeNull();
    });

    test("an issue_comment delivery pays once and stores the snapshot against the reviewed head", async () => {
      const recorder = checkRecorder();
      const { deps, db } = await makeDeps();
      const claimed = await claimAttempt(db as never, {
        scope: SCOPE,
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "issue_comment",
        action: "created",
        holder: `consumer:${ATTEMPT_ID}`,
        nowMs: Date.now(),
        executionDeadlineMs: Date.now() + 900_000,
      });
      if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
      recorder.adopt({ ...HANDLE, attemptId: claimed.attempt.identity.attemptId });
      deps.checks = recorder.checks;
      // The delivery carries NO head: the checkout resolves it.
      const payload = makePayload({ head_sha: null, triggered_by: "issue_comment", action: "created" });
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
      const ref = makeRef(payload);
      const runs = paidRuns();
      const store = new Map<string, unknown>();
      const step = {
        do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
          if (store.has(name)) return store.get(name);
          const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
            ctx: unknown,
          ) => Promise<unknown>;
          const output = await callback({ step: { name, count: 1 }, attempt: 1, config: {} });
          store.set(name, output);
          return output;
        },
        sleep: async () => {},
        sleepUntil: async () => {},
        waitForEvent: async (): Promise<never> => {
          throw Object.assign(new Error("the test step store does not wait for events"), { name: "WorkflowTimeoutError" });
        },
      } as unknown as WorkflowStep;

      await runReviewAttemptWorkflow(deps, ref, step, async () => {});

      // Paid exactly once, and the snapshot was accepted against the head the
      // attempt actually reviewed.
      expect(paidRuns()).toBe(runs + 1);
      const row = db.raw
        .prepare("SELECT json_extract(payload_json, '$.reviewedHeadSha') AS reviewedHeadSha FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { reviewedHeadSha: string | null };
      expect(row.reviewedHeadSha).toBe(SHA);
      expect(storedInputOrNull(db)).not.toBeNull();
    });

    test("a snapshot whose head disagrees with the reviewed head is refused", async () => {
      const recorder = checkRecorder();
      const { ref, prepared } = await persistedAttempt(recorder);
      // The headless delivery's snapshot must itself carry a null payload head:
      // the reviewed head is the authority, never an inferred one.
      const payload = { ...ref.payload, head_sha: null };
      const json = snapshotJson({ ...ref, payload }, prepared);
      // The reviewed head is the only authority a headless delivery has.
      expect(
        decodeWorkflowInput(json, {
          attemptId: ref.attemptId,
          payload,
          deadlineMs: ref.deadlineMs,
          reviewedHeadSha: prepared.headSha,
        }),
      ).not.toBeNull();
      expect(
        decodeWorkflowInput(json, {
          attemptId: ref.attemptId,
          payload,
          deadlineMs: ref.deadlineMs,
          reviewedHeadSha: "ffffffffffffffffffffffffffffffffffffffff",
        }),
      ).toBeNull();
      // A headless delivery with NO recorded reviewed head is unverifiable.
      expect(
        decodeWorkflowInput(json, {
          attemptId: ref.attemptId,
          payload,
          deadlineMs: ref.deadlineMs,
          reviewedHeadSha: null,
        }),
      ).toBeNull();
    });

    test("the paid step writes the adoption input BEFORE it pays", async () => {
      const recorder = checkRecorder();
      const { deps, db } = await makeDeps();
      const claimed = await claimAttempt(db as never, {
        scope: SCOPE,
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "pull_request",
        action: "opened",
        holder: `consumer:${ATTEMPT_ID}`,
        nowMs: Date.now(),
        executionDeadlineMs: Date.now() + 900_000,
      });
      if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
      recorder.adopt({ ...HANDLE, attemptId: claimed.attempt.identity.attemptId });
      deps.checks = recorder.checks;
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
      const ref = makeRef(payload);
      // The snapshot must exist by the time the paid command runs.
      let snapshotAtPaid = 0;
      const store = new Map<string, unknown>();
      const step = {
        do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
          if (store.has(name)) return store.get(name);
          const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
            ctx: unknown,
          ) => Promise<unknown>;
          const before = db.raw
            .prepare("SELECT workflow_input_key FROM review_attempt_handoffs WHERE attempt_id = ?")
            .get(ATTEMPT_ID) as { workflow_input_key: string | null } | null;
          const output = await callback({ step: { name, count: 1 }, attempt: 1, config: {} });
          if (name === "launch-runner" && before?.workflow_input_key != null) snapshotAtPaid += 1;
          store.set(name, output);
          return output;
        },
        sleep: async () => {},
        sleepUntil: async () => {},
        waitForEvent: async (): Promise<never> => {
          throw Object.assign(new Error("the test step store does not wait for events"), { name: "WorkflowTimeoutError" });
        },
      } as unknown as WorkflowStep;

      await runReviewAttemptWorkflow(deps, ref, step, async () => {});

      const row = db.raw
        .prepare("SELECT workflow_input_key, adoption_next_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { workflow_input_key: string | null; adoption_next_attempt_ms: number | null };
      expect(row.workflow_input_key).not.toBeNull();
      expect(row.adoption_next_attempt_ms).toEqual(expect.any(Number));
      // The snapshot was already durable when the paid step started.
      expect(snapshotAtPaid).toBe(1);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
    });

    test("a delivery whose payload head went stale pays once and snapshots the reviewed head", async () => {
      const recorder = checkRecorder();
      const { deps, db } = await makeDeps();
      const claimed = await claimAttempt(db as never, {
        scope: SCOPE,
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "pull_request",
        action: "opened",
        holder: `consumer:${ATTEMPT_ID}`,
        nowMs: Date.now(),
        executionDeadlineMs: Date.now() + 900_000,
      });
      if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
      recorder.adopt({ ...HANDLE, attemptId: claimed.attempt.identity.attemptId });
      deps.checks = recorder.checks;
      // The webhook's head is stale; the checkout lands on the live head.
      const payload = makePayload({ head_sha: "f".repeat(40) });
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
      const ref = makeRef(payload);
      const runs = paidRuns();

      await runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {});

      // The reviewed head is the round-trip authority: the stale payload head
      // does not refuse the paid step, and the attempt pays exactly once.
      expect(paidRuns()).toBe(runs + 1);
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      const row = db.raw
        .prepare(
          `SELECT workflow_input_key, json_extract(payload_json, '$.reviewedHeadSha') AS reviewed
             FROM review_attempt_handoffs WHERE attempt_id = ?`,
        )
        .get(ATTEMPT_ID) as { workflow_input_key: string | null; reviewed: string | null };
      expect(row.reviewed).toBe(SHA);
      expect(row.workflow_input_key).not.toBeNull();
    });

    test("a snapshot naming another attempt is fail-closed", async () => {
      const recorder = checkRecorder();
      const { db, payload, json } = await adoptableAttempt(recorder, Date.now() - 1_000);
      const foreign = JSON.parse(json) as { ref: { attemptId: string } };
      foreign.ref.attemptId = "attempt-somebody-else";
      replaceStoredInput(db, JSON.stringify(foreign));
      const { deps } = await makeDeps({ db });
      const env = {
        ...routeEnv(db),
        pipeline: deps.env,
        overrides: { getSandbox: h.overrides.getSandbox, createAppCommenter: () => h.fakeCommenter },
        checks: recorder.checks,
      } as never;
      await reconcileReviewRoute(env as never, Date.now());
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(failureRows(db)).toHaveLength(0);
      void payload;
    });

    test("the workflow adopts a persisted paid result instead of rethrowing the step error", async () => {
      const recorder = checkRecorder();
      const { deps, db } = await makeDeps();
      const claimed = await claimAttempt(db as never, {
        scope: SCOPE,
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "pull_request",
        action: "opened",
        holder: `consumer:${ATTEMPT_ID}`,
        nowMs: Date.now(),
        executionDeadlineMs: Date.now() + 900_000,
      });
      if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
      recorder.adopt({ ...HANDLE, attemptId: claimed.attempt.identity.attemptId });
      deps.checks = recorder.checks;
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
      const ref = makeRef(payload);
      const runs = paidRuns();
      // The callback commits the paid result, THEN the platform fails the step.
      const store = new Map<string, unknown>();
      const step = {
        do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
          if (store.has(name)) return store.get(name);
          const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
            ctx: unknown,
          ) => Promise<unknown>;
          const output = await callback({ step: { name, count: 1 }, attempt: 1, config: {} });
          if (name === "settle-runner") throw new Error("WorkflowInternalError: unknown internal workflows error");
          store.set(name, output);
          return output;
        },
        sleep: async () => {},
        sleepUntil: async () => {},
        waitForEvent: async (): Promise<never> => {
          throw Object.assign(new Error("the test step store does not wait for events"), { name: "WorkflowTimeoutError" });
        },
      } as unknown as WorkflowStep;

      // The settlement adopts the durable result: the step returns normally.
      await runReviewAttemptWorkflow(deps, ref, step, async () => {});

      expect((await readReviewLaunch(db as never, ATTEMPT_ID))?.state).toBe("persisted");
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
      expect(failureRows(db)).toHaveLength(0);
      expect(recorder.terminalized).toHaveLength(1);
      expect(recorder.terminalized[0]!.publicationId).not.toBeNull();
      // The workflow's own paid step ran once; adoption issued no second one.
      expect(paidRuns()).toBe(runs + 1);
    });

    test("an adopted-but-unknown settlement stays owed instead of claiming completion", async () => {
      const recorder = checkRecorder();
      const { deps, db } = await makeDeps();
      const claimed = await claimAttempt(db as never, {
        scope: SCOPE,
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "pull_request",
        action: "opened",
        holder: `consumer:${ATTEMPT_ID}`,
        nowMs: Date.now(),
        executionDeadlineMs: Date.now() + 900_000,
      });
      if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
      recorder.adopt({ ...HANDLE, attemptId: claimed.attempt.identity.attemptId });
      deps.checks = recorder.checks;
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
      const ref = makeRef(payload);
      const settleResults: unknown[] = [];
      const store = new Map<string, unknown>();
      const step = {
        do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
          if (store.has(name)) return store.get(name);
          const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
            ctx: unknown,
          ) => Promise<unknown>;
          const config = (configOrCallback as { retries?: { limit: number } } | undefined) ?? {};
          let lastError: unknown;
          for (let attempt = 0; attempt <= (config.retries?.limit ?? 0); attempt += 1) {
            try {
              const output = await callback({ step: { name, count: 1 }, attempt, config: {} });
              if (name === "settle-runner") {
                // Adoption will run, but its collect cannot reach the commenter: a
                // persisted result must not be reported as a concluded settlement.
                deps.appCommenters.clear();
                throw new Error("WorkflowInternalError: unknown internal workflows error");
              }
              if (name === "settle-failure") settleResults.push(output);
              store.set(name, output);
              return output;
            } catch (err) {
              lastError = err;
            }
          }
          throw lastError;
        },
        sleep: async () => {},
        sleepUntil: async () => {},
        waitForEvent: async (): Promise<never> => {
          throw Object.assign(new Error("the test step store does not wait for events"), { name: "WorkflowTimeoutError" });
        },
      } as unknown as WorkflowStep;

      await runReviewAttemptWorkflow(deps, ref, step, async () => {});

      // The adoption branch ran, concluded nothing, and is reported as owed.
      expect(settleResults).toEqual([{ settled: false, settlement: "owed", cleanupHeld: true }]);
      expect((await readReviewLaunch(db as never, ATTEMPT_ID))?.state).toBe("persisted");
      expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
      expect(failureRows(db)).toHaveLength(0);
      // The durable disposition names the persisted fence and its real lane.
      const row = db.raw
        .prepare(
          "SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'workflow_settlement_unobserved'",
        )
        .get(ATTEMPT_ID) as { data_json: string } | null;
      expect(row).not.toBeNull();
      const launchRow = db.raw
        .prepare("SELECT persisted_at_ms FROM review_launches WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { persisted_at_ms: number | null };
      expect(launchRow.persisted_at_ms).toEqual(expect.any(Number));
      expect(JSON.parse(row!.data_json)).toMatchObject({
        step: "settle-failure",
        step_attempt: 1,
        phase: "review",
        launch: "persisted",
        disposition: "owed",
        // A snapshot-backed result is the SCHEDULED adoption lane's, not the
        // generic incomplete lane's (QC3-05 ownership).
        owner: "adoption-lane",
        head_sha: SHA,
        // The owed row joins the launch row's own persisted instant.
        persisted_at_ms: launchRow.persisted_at_ms,
      });
      // No workflow_settlement_finished claiming a completed settlement.
      const finished = db.raw
        .prepare(
          "SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'workflow_settlement_finished'",
        )
        .all(ATTEMPT_ID) as Array<{ data_json: string }>;
      expect(finished.some((event) => JSON.parse(event.data_json).kind === "unknown")).toBe(true);
    });

    test("the scheduled adoption conclusion states the launch's own persisted instant", async () => {
      const recorder = checkRecorder();
      const { db, ref, prepared } = await adoptableAttempt(recorder, Date.now() - 1_000);
      const { deps } = await makeDeps({ db });
      deps.checks = recorder.checks;
      const launch = db.raw
        .prepare("SELECT persisted_at_ms FROM review_launches WHERE attempt_id = ?")
        .get(ATTEMPT_ID) as { persisted_at_ms: number | null };
      expect(launch.persisted_at_ms).toEqual(expect.any(Number));

      const conclusion = await adoptStoredResult(deps, ref, prepared);

      // The fence and the reported instant both come from the launch row this
      // adoption read — never a synthetic epoch 0.
      expect(conclusion.fence).toMatchObject({ launch: "persisted", persistedAtMs: launch.persisted_at_ms });
      expect(conclusion.persistedAtMs).toBe(launch.persisted_at_ms);
    });

    test("an operator-owned unknown settlement holds cleanup in every fence state", async () => {
      // Each shape is an operator-owned fence no automatic lane selects; the
      // settlement declares the attempt owed, so its own finally-cleanup must not
      // abandon the launch or tear the container down.
      const shapes = [
        { name: "payable", state: "provisioned", sql: "UPDATE review_launches SET state = 'provisioned' WHERE attempt_id = ?", binds: [] as number[] },
        {
        name: "unreadable",
        state: "persisted",
        sql: "UPDATE review_launches SET state = 'persisted', launched_at_ms = ?, persisted_at_ms = ?, result_outcome = 'persisted', result_json = 'not json' WHERE attempt_id = ?",
        binds: [Date.now(), Date.now()],
      },
        {
          name: "paid-unknown",
          state: "launched",
          sql: "UPDATE review_launches SET state = 'launched', launched_at_ms = ? WHERE attempt_id = ?",
          binds: [Date.now()],
        },
      ];
      for (const shape of shapes) {
        const { deps, db } = await makeDeps();
        const payload = makePayload();
        registerGitOpsCommands(h.sandbox, payload);
        h.sandbox.resolvedSha = SHA;
        const cleanupResults: unknown[] = [];
        const base = inlineWorkflowStep();
        const baseDo = base.do.bind(base) as (
          name: string,
          configOrCallback: unknown,
          maybeCallback?: unknown,
        ) => Promise<unknown>;
        const step = {
          ...base,
          do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
            if (name === "launch-runner") {
              // The paid result is not readable: the settlement must stay owed.
              throw new AttemptUnknownError("the launch row is not payable", "review.internal.unclassified");
            }
            const output = await baseDo(name, configOrCallback, maybeCallback);
            if (name === "prepare") db.raw.prepare(shape.sql).run(...shape.binds, ATTEMPT_ID);
            if (name === "cleanup") cleanupResults.push(output);
            return output;
          },
        } as unknown as WorkflowStep;

        await runReviewAttemptWorkflow(deps, makeRef(payload), step, async () => {});

        expect(cleanupResults).toEqual([{ cleaned: false, skipped: true }]);
        const launch = db.raw.prepare("SELECT state FROM review_launches WHERE attempt_id = ?").get(ATTEMPT_ID) as {
          state: string;
        };
        expect(launch.state).toBe(shape.state);
        expect(h.sandbox.destroyCalls).toBe(0);
      }
    });
  });

  test("a retired slot is never rendered as retryable-unavailable", () => {
    // The cause the throw site observed drives the record: a slot that can never
    // run again must not reach `review.container.unavailable` just because the
    // failure happened in `prepare`.
    const record = phaseFailureRecord(
      {
        phase: "prepare",
        stage: "pipeline",
        headSha: SHA,
        runnerReturned: false,
        tier: "default",
        budgetMs: 0,
        changedLines: null,
        sendAttemptPublicationId: null,
      },
      new AttemptUnknownError("the attempt's slot is retired", "review.container.retired"),
    );
    expect(record).toMatchObject({ class: "unknown", containerStateUnknown: false, code: "review.container.retired" });
  });

  test("a budget stop in prepare settles with the record's own window", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const concluded: string[] = [];
    deps.checks = {
      begin: async () => HANDLE,
      terminalize: async (input: { outcome: string }) => {
        concluded.push(input.outcome);
      },
    };
    // The Check this attempt's prepare entry would have opened: settlement
    // concludes THAT run rather than claiming a new one.
    const check = createCheckSettlement({
      deps,
      payload,
      attemptId: ATTEMPT_ID,
      checkBudgets: null,
      deadlineMs: Date.now() + 900_000,
    });
    check.handle = HANDLE;
    deps.checkSettlements.set(ATTEMPT_ID, check);
    // The frozen window is already spent by the post-runner reserve.
    const createdMs = Date.now() - 100_000;
    const ref = { ...makeRef(payload), budgetStartMs: createdMs, deadlineMs: createdMs + 233_000 };

    const step = await prepareAttempt(deps, ref);
    if (!("failure" in step)) throw new Error(`prepare did not refuse: ${step.kind}`);
    expect(step.failure).toMatchObject({ class: "budget", phase: "prepare", window: "preparation" });

    expect(await settleAttemptFailure(deps, ref, step.failure, null)).toMatchObject({
      kind: "budget-exhausted",
      outcome: { budgetWindow: "preparation" },
    });
    expect(concluded).toEqual(["budget-exhausted"]);
    const row = failureRows(db)[0]!;
    expect(String(row.error)).toContain("budget-exhausted:");
    // The operator face: the code and track id are columns, the first line is the
    // plain summary, and the mechanism text follows it in the same cell.
    expect(row.error_code).toBe("review.budget.preparation_spent");
    expect(row.track_id).toBe(ATTEMPT_ID);
    expect(row.message).toBe(FAILURE_SUMMARIES["review.budget.preparation_spent"]);
    const failed = h.logLines.find((line) => line.level === "error" && line.msg.startsWith("review failed:"));
    expect(failed?.fields.error_code).toBe("review.budget.preparation_spent");
    expect(failed?.fields.attempt_id).toBe(ATTEMPT_ID);
    // The refusal is the FIRST entry's: nothing was provisioned.
    expect(h.sandbox.calls).toHaveLength(0);
  });

  test("a failed stop-fact write stops the settlement before any Check write", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    const began: string[] = [];
    const concluded: string[] = [];
    // An exact association must exist for the write to be attempted at all: the
    // owned Check's own row supplies it once the launch row is claimed unfrozen.
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:${ATTEMPT_ID}`,
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`seed failed: ${claimed.kind}`);
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    deps.checks = {
      begin: async () => {
        began.push("begin");
        return HANDLE;
      },
      terminalize: async (input: { outcome: string }) => {
        concluded.push(input.outcome);
      },
    };
    deps.checkSettlements.set(ATTEMPT_ID, {
      handle: { ...HANDLE, attemptId: claimed.attempt.identity.attemptId },
      claimAttempted: true,
      promotionAbandoned: null,
      terminalized: false,
      begin: async () => {
        began.push("begin");
        return HANDLE;
      },
      abandon: async () => false,
      beginForSettlement: async () => null,
      terminalize: async () => {
        concluded.push("terminalize");
      },
    } as never);

    const real = deps.env.DB as {
      prepare(query: string): { bind(...values: unknown[]): { run(): Promise<unknown> } };
    };
    deps.env = {
      ...deps.env,
      DB: {
        prepare(query: string) {
          const statement = real.prepare(query);
          if (!query.includes("$.knownStop")) return statement;
          return {
            bind: () => ({
              run: async () => {
                throw new Error("known-stop store fault");
              },
            }),
          };
        },
      } as never,
    };

    await expect(
      settleAttemptFailure(
        deps,
        ref,
        {
          class: "budget",
          phase: "review",
          stage: "runner",
          headSha: SHA,
          runnerReturned: true,
          message: "runner signalled budget exhaustion",
          window: "runner",
          outcome: {
            kind: "budget-exhausted",
            cause: "runner-deadline",
            budgetWindow: "runner",
            limitedBy: "tier-ceiling",
            tier: "default",
            budgetMs: 600_000,
            seatsDispatched: 1,
            seatsStopped: 1,
            changedLines: null,
          },
          sendAttemptPublicationId: null,
        },
        null,
      ),
    ).rejects.toThrow(/known-stop store fault/);

    // The settlement stopped AT the fact write: no Check write, no failure row.
    expect(began).toHaveLength(0);
    expect(concluded).toHaveLength(0);
    expect(failureRows(db)).toHaveLength(0);
  });

  test("an early attached-Check preparation stop freezes the exact pair and becomes readable", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    const ref = makeRef(payload);
    // The webhook-time claim: this attempt owns the Check BEFORE its checkout
    // proved a head, so the launch row carries no frozen pair yet.
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:${ATTEMPT_ID}`,
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`seed failed: ${claimed.kind}`);
    const row = db.raw
      .prepare("SELECT id, attempt_key, generation FROM review_checks WHERE id = ?")
      .get(claimed.attempt.identity.attemptId) as { id: string; attempt_key: string; generation: number };
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: Date.now() + 900_000,
    });
    deps.checks = { begin: async () => null, terminalize: async () => {} };
    deps.checkSettlements.set(ATTEMPT_ID, {
      handle: { ...HANDLE, attemptId: row.id },
      claimAttempted: true,
      promotionAbandoned: null,
      terminalized: false,
      begin: async () => null,
      abandon: async () => false,
      terminalize: async () => {},
    } as never);

    const settlement = await settleAttemptFailure(
      deps,
      ref,
      {
        class: "budget",
        phase: "prepare",
        stage: "sandbox",
        headSha: null,
        runnerReturned: false,
        message: "round budget spent during preparation",
        window: "preparation",
        outcome: {
          kind: "budget-exhausted",
          cause: "consumer-deadline",
          budgetWindow: "preparation",
          limitedBy: "derived-cap",
          tier: "default",
          budgetMs: 233_000,
          seatsDispatched: 0,
          seatsStopped: 0,
          changedLines: null,
        },
        sendAttemptPublicationId: null,
      },
      null,
    );
    expect(settlement).toMatchObject({ kind: "budget-exhausted" });

    // The pair is the OWNED CHECK's own identity — never the head or a latest row.
    const frozen = db.raw
      .prepare("SELECT attempt_key, attempt_generation FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { attempt_key: string; attempt_generation: number };
    expect(frozen).toEqual({ attempt_key: row.attempt_key, attempt_generation: row.generation });

    // Recovery's own read (the frozen pair join) now sees the one typed fact.
    const stop = await readKnownStopForCheck(db as never, row.id);
    expect(stop?.code).toBe("review.budget.preparation_spent");
    expect(stop?.limitedBy).toBe("derived-cap");
    expect(stop?.budgetOutcome.budgetWindow).toBe("preparation");
  });

  test("a late-claimed Check at a preparation stop freezes its exact pair and records the fact", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    const ref = makeRef(payload); // no attach claim: nothing is claimed before the budget is spent
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:${ATTEMPT_ID}`,
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`seed failed: ${claimed.kind}`);
    const row = db.raw
      .prepare("SELECT id, attempt_key, generation FROM review_checks WHERE id = ?")
      .get(claimed.attempt.identity.attemptId) as { id: string; attempt_key: string; generation: number };
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: Date.now() + 900_000,
    });
    let begins = 0;
    const handle = { ...HANDLE, attemptId: row.id };
    deps.checks = {
      begin: async () => {
        begins += 1;
        return handle;
      },
      terminalize: async () => {},
    };
    deps.checkSettlements.set(
      ATTEMPT_ID,
      createCheckSettlement({ deps, payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: ref.deadlineMs }),
    );

    const settlement = await settleAttemptFailure(
      deps,
      ref,
      {
        class: "budget",
        phase: "prepare",
        stage: "pipeline",
        headSha: SHA,
        runnerReturned: false,
        message: "round budget spent during preparation",
        window: "preparation",
        outcome: {
          kind: "budget-exhausted",
          cause: "consumer-deadline",
          budgetWindow: "preparation",
          limitedBy: "derived-cap",
          tier: "default",
          budgetMs: 233_000,
          seatsDispatched: 0,
          seatsStopped: 0,
          changedLines: null,
        },
        sendAttemptPublicationId: null,
      },
      null,
    );
    expect(settlement).toMatchObject({ kind: "budget-exhausted" });
    // The late claim happened, and the pair is the claimed row's own identity.
    expect(begins).toBe(1);
    const frozen = db.raw
      .prepare("SELECT attempt_key, attempt_generation FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { attempt_key: string; attempt_generation: number };
    expect(frozen).toEqual({ attempt_key: row.attempt_key, attempt_generation: row.generation });

    const stop = await readKnownStopForCheck(db as never, row.id);
    expect(stop?.code).toBe("review.budget.preparation_spent");
    expect(stop?.limitedBy).toBe("derived-cap");
  });

  test("an unclassified ordinary failure reports its phase, class and bounded message, never the bare sentence", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    const concluded: Array<{ outcome: string; failureDetail?: string }> = [];
    deps.checks = {
      begin: async () => HANDLE,
      terminalize: async (input: { outcome: string; failureDetail?: string }) => {
        concluded.push(input);
      },
    };
    const check = createCheckSettlement({ deps, payload: ref.payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: Date.now() + 900_000 });
    check.handle = HANDLE;
    deps.checkSettlements.set(ATTEMPT_ID, check);
    const settlement = await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "pipeline",
        headSha: SHA,
        runnerReturned: false,
        message: "the runner input write failed: exit 3",
        errorClass: "TypeError",
        sendAttemptPublicationId: null,
      },
      null,
    );
    expect(settlement.kind).not.toBe("unknown");
    const row = failureRows(db)[0]!;
    expect(row.error_code).toBe("review.internal.unclassified");
    expect(row.track_id).toBe(ATTEMPT_ID);
    expect(String(row.error)).toBe(
      `internal error in phase review (stage pipeline): TypeError: the runner input write failed: exit 3 (attempt ${ATTEMPT_ID})`,
    );
    // The platform's bare sentence would fail this assertion: it names neither
    // the phase nor the class, so removing the plumbing turns the test red.
    expect(String(row.error)).not.toBe("the runner input write failed: exit 3");
    expect(row.message).toBe(FAILURE_SUMMARIES["review.internal.unclassified"]);
    // The Check carries the PUBLISHABLE half — phase, stage, class, attempt —
    // never the runner-controlled message the row keeps for the operator.
    expect(concluded).toHaveLength(1);
    expect(concluded[0]!.failureDetail).toBe(
      `internal error in phase review (stage pipeline): TypeError — the detail is recorded with the failure, not published here (attempt ${ATTEMPT_ID})`,
    );
    expect(concluded[0]!.failureDetail).not.toContain("the runner input write failed");
    const failed = h.logLines.find((line) => line.level === "error" && line.msg.startsWith("review failed:"));
    expect(failed?.fields).toMatchObject({
      error_code: "review.internal.unclassified",
      attempt_id: ATTEMPT_ID,
    });
  });
  test("a non-budget failure past the attempt deadline still concludes its own Check", async () => {
    // The claim made inside the deadline carries a lease capped AT it, so after
    // that instant every fenced write is refused and the row would wait for a
    // generic close. The settlement exchange is what lets the Check carry THIS
    // attempt's category, whatever the failure class.
    await withFrozenClock(async (clock) => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      const scope = {
        appId: TEST_APP_ID,
        installationId: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.pr_number,
      };
      const deadline = clock.now + 60_000;
      const claimed = await claimAttempt(db as never, {
        scope,
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "pull_request",
        action: "opened",
        holder: "consumer:late-non-budget",
        nowMs: clock.now,
        executionDeadlineMs: deadline,
      });
      if (claimed.kind !== "claimed") throw new Error(`fixture: the check claim was refused (${claimed.kind})`);
      const checkAttemptId = claimed.attempt.identity.attemptId;
      expect(await setCheckCreateState(db as never, checkAttemptId, claimed.lease, "sending", undefined, clock.now)).toBe(true);
      expect(await attachCheckRunId(db as never, checkAttemptId, claimed.lease, 4242, clock.now)).toBe(true);
      const externalId = (
        db.raw.prepare("SELECT external_id FROM review_checks WHERE id = ?").get(checkAttemptId) as { external_id: string }
      ).external_id;
      // The attempt's own lease IS this instant.
      clock.now = deadline + 60_000;

      const sent: Array<{ conclusion?: string; summary?: string }> = [];
      const octokit: ChecksOctokit = {
        rest: {
          checks: {
            update: async (params) => {
              const terminal = "conclusion" in params ? params.conclusion : undefined;
              sent.push({
                conclusion: terminal,
                summary: "output" in params ? (params.output as { summary?: string }).summary : undefined,
              });
              return {
                data: {
                  id: 4242,
                  name: CHECK_NAME,
                  head_sha: SHA,
                  external_id: externalId,
                  status: "completed",
                  conclusion: terminal,
                  output: "output" in params ? params.output : undefined,
                  app: { id: 424242 },
                },
              };
            },
            create: async () => {
              throw new Error("no create expected");
            },
            get: async () => {
              throw new Error("no get expected");
            },
            listForRef: async () => {
              throw new Error("no list expected");
            },
          },
        },
      } as ChecksOctokit;
      const adapter = createChecksAdapter({ db: db as never, nowMs: () => clock.now, getOctokit: async () => octokit });
      deps.checks = createCheckLifecycle({
        db: db as never,
        nowMs: () => clock.now,
        getAdapter: () => adapter,
        getCheckGate: async () => ({ minScore: 0, passVerdicts: ["needs fixes"] }),
      });
      const check = createCheckSettlement({
        deps,
        payload,
        attemptId: ATTEMPT_ID,
        checkBudgets: null,
        deadlineMs: deadline,
      });
      // The claim prepare made: its row is real, its lease is dead.
      check.handle = {
        attemptId: checkAttemptId,
        scope,
        githubAppId: 424242,
        headSha: SHA,
        lease: claimed.lease,
        executorBotId: null,
      };
      deps.checkSettlements.set(ATTEMPT_ID, check);
      const ref = { ...makeRef(payload), budgetStartMs: clock.now - 300_000, deadlineMs: deadline };

      const settlement = await settleAttemptFailure(
        deps,
        ref,
        {
          class: "failure",
          phase: "prepare",
          stage: "pipeline",
          headSha: SHA,
          runnerReturned: false,
          message: "the runner input write failed: exit 3",
          errorClass: "TypeError",
          sendAttemptPublicationId: null,
        },
        null,
      );
      expect(settlement.kind).not.toBe("unknown");

      const row = db.raw
        .prepare(
          `SELECT desired, desired_summary, terminal_failure_status, observed, terminal_ms, holder,
                  lease_until_ms, execution_deadline_ms
             FROM review_checks WHERE id = ?`,
        )
        .get(checkAttemptId) as {
        desired: string;
        desired_summary: string | null;
        terminal_failure_status: string | null;
        observed: string;
        terminal_ms: number | null;
        holder: string | null;
        lease_until_ms: number | null;
        execution_deadline_ms: number;
      };
      expect(row.desired).toBe("failure");
      expect(row.terminal_failure_status).toBe("unknown-failure");
      expect(row.desired_summary).toStartWith(TERMINAL_FAILURE_TEXT["unknown-failure"]);
      expect(row.desired_summary).toContain("Recorded: internal error in phase prepare");
      expect(row.observed).toBe("failure");
      expect(row.terminal_ms).not.toBeNull();
      expect(row.holder).toBeNull();
      expect(row.lease_until_ms).toBeNull();
      expect(row.execution_deadline_ms).toBe(deadline);
      expect(sent.at(-1)).toEqual({ conclusion: "failure", summary: row.desired_summary ?? undefined });
    });
  });

  test("a settlement never mints a second generation over a terminal Check", async () => {
    // `claimAttempt` blocks only a NONTERMINAL row, so a settlement that never
    // claimed would otherwise open generation N+1 over a row the reconciler (or
    // an earlier attempt) already concluded — a second, user-visible Check.
    await withFrozenClock(async (clock) => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      const scope = {
        appId: TEST_APP_ID,
        installationId: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.pr_number,
      };
      const first = await claimAttempt(db as never, {
        scope,
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "pull_request",
        action: "opened",
        holder: "consumer:earlier",
        nowMs: clock.now,
        executionDeadlineMs: clock.now + 60_000,
      });
      if (first.kind !== "claimed") throw new Error(`fixture: the check claim was refused (${first.kind})`);
      // Generation 1 already answers for this attempt key; no publication exists
      // for it, so only the terminal mark separates this from a nullable key.
      db.raw
        .prepare(
          `UPDATE review_checks
              SET desired = 'failure', desired_title = ?, desired_summary = ?,
                  observed = 'failure', recovery_state = 'done', terminal_ms = ?
            WHERE id = ?`,
        )
        .run(CHECK_NAME, TERMINAL_FAILURE_TEXT["unknown-failure"], clock.now, first.attempt.identity.attemptId);

      let checkRequests = 0;
      const octokit: ChecksOctokit = {
        rest: {
          checks: {
            create: async () => {
              checkRequests += 1;
              throw new Error("a second Check must never be created");
            },
            update: async () => {
              checkRequests += 1;
              throw new Error("a second Check must never be sent");
            },
            get: async () => {
              throw new Error("no get expected");
            },
            listForRef: async () => {
              throw new Error("no list expected");
            },
          },
        },
      } as ChecksOctokit;
      const adapter = createChecksAdapter({ db: db as never, nowMs: () => clock.now, getOctokit: async () => octokit });
      deps.checks = createCheckLifecycle({
        db: db as never,
        nowMs: () => clock.now,
        getAdapter: () => adapter,
        getCheckGate: async () => ({ minScore: 0, passVerdicts: ["needs fixes"] }),
      });
      // Prepare stopped before its claim, so this settlement holds no handle and
      // the window below is still open: only the guard can stop the mint.
      deps.checkSettlements.set(
        ATTEMPT_ID,
        createCheckSettlement({ deps, payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: clock.now + 60_000 }),
      );
      const ref = { ...makeRef(payload), budgetStartMs: clock.now - 300_000, deadlineMs: clock.now + 60_000 };
      const outcome = await settleAttemptFailure(
        deps,
        ref,
        {
          class: "failure",
          phase: "prepare",
          stage: "pipeline",
          headSha: SHA,
          runnerReturned: false,
          message: "the runner input write failed: exit 3",
          errorClass: "TypeError",
          sendAttemptPublicationId: null,
        },
        null,
      );
      expect(outcome.kind).not.toBe("unknown");
      const rows = db.raw.query("SELECT id, generation, desired, terminal_ms FROM review_checks ORDER BY generation").all() as Array<{
        id: string;
        generation: number;
        desired: string;
        terminal_ms: number | null;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.id).toBe(first.attempt.identity.attemptId);
      expect(rows[0]!.generation).toBe(1);
      expect(rows[0]!.desired).toBe("failure");
      expect(rows[0]!.terminal_ms).not.toBeNull();
      expect(checkRequests).toBe(0);
    });
  });

  test("a terminalization between the caller's read and the mint admits no second generation", async () => {
    // The guard's read is only an early exit: the terminal refusal must ride the
    // INSERT, or a conclusion landing in between is overwritten by generation N+1.
    await withFrozenClock(async (clock) => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      const scope = {
        appId: TEST_APP_ID,
        installationId: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.pr_number,
      };
      const first = await claimAttempt(db as never, {
        scope,
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "pull_request",
        action: "opened",
        holder: "consumer:earlier",
        nowMs: clock.now,
        executionDeadlineMs: clock.now + 60_000,
      });
      if (first.kind !== "claimed") throw new Error(`fixture: the check claim was refused (${first.kind})`);
      const checkAttemptId = first.attempt.identity.attemptId;

      // Generation 1 is OPEN when the settlement reads it, so the early exit lets
      // the mint through; the INSERT below is where the race is decided. The
      // wrapper terminalizes the row at the INSERT's execution, after the read.
      let armed = true;
      const wrap = (sql: string, st: D1StatementLike): D1StatementLike => ({
        bind: (...values: unknown[]) => wrap(sql, st.bind(...values)),
        first: () => st.first(),
        all: () => st.all(),
        run: async () => {
          if (armed && /INSERT INTO review_checks/.test(sql)) {
            armed = false;
            db.raw
              .prepare(
                `UPDATE review_checks
                    SET desired = 'failure', desired_title = ?, desired_summary = ?,
                        observed = 'failure', recovery_state = 'done', terminal_ms = ?
                  WHERE id = ?`,
              )
              .run(CHECK_NAME, TERMINAL_FAILURE_TEXT["unknown-failure"], clock.now, checkAttemptId);
          }
          return st.run();
        },
      });
      const racing = {
        prepare: (sql: string) => wrap(sql, db.prepare(sql)),
        batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
        raw: db.raw,
      } as TestD1;
      deps.env = { ...deps.env, DB: racing as never } as typeof deps.env;

      let checkRequests = 0;
      const octokit: ChecksOctokit = {
        rest: {
          checks: {
            create: async () => {
              checkRequests += 1;
              throw new Error("a second Check must never be created");
            },
            update: async () => {
              checkRequests += 1;
              throw new Error("a second Check must never be sent");
            },
            get: async () => {
              throw new Error("no get expected");
            },
            listForRef: async () => {
              throw new Error("no list expected");
            },
          },
        },
      } as ChecksOctokit;
      const adapter = createChecksAdapter({ db: racing as never, nowMs: () => clock.now, getOctokit: async () => octokit });
      deps.checks = createCheckLifecycle({
        db: racing as never,
        nowMs: () => clock.now,
        getAdapter: () => adapter,
        getCheckGate: async () => ({ minScore: 0, passVerdicts: ["needs fixes"] }),
      });
      deps.checkSettlements.set(
        ATTEMPT_ID,
        createCheckSettlement({ deps, payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: clock.now + 60_000 }),
      );
      const ref = { ...makeRef(payload), budgetStartMs: clock.now - 300_000, deadlineMs: clock.now + 60_000 };
      const outcome = await settleAttemptFailure(
        deps,
        ref,
        {
          class: "failure",
          phase: "prepare",
          stage: "pipeline",
          headSha: SHA,
          runnerReturned: false,
          message: "the runner input write failed: exit 3",
          errorClass: "TypeError",
          sendAttemptPublicationId: null,
        },
        null,
      );
      expect(outcome.kind).not.toBe("unknown");
      const rows = db.raw.query("SELECT id, generation, terminal_ms FROM review_checks ORDER BY generation").all() as Array<{
        id: string;
        generation: number;
        terminal_ms: number | null;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.id).toBe(checkAttemptId);
      expect(rows[0]!.generation).toBe(1);
      expect(rows[0]!.terminal_ms).not.toBeNull();
      expect(checkRequests).toBe(0);
    });
  });

  test("a settlement still claims a missing Check exactly once", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    let begins = 0;
    let settlementClaims = 0;
    let terminalizes = 0;
    deps.checks = {
      begin: async () => {
        begins += 1;
        return HANDLE;
      },
      beginForSettlement: async () => {
        settlementClaims += 1;
        return null;
      },
      terminalize: async () => {
        terminalizes += 1;
      },
    };
    deps.checkSettlements.set(
      ATTEMPT_ID,
      createCheckSettlement({ deps, payload: ref.payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: Date.now() + 900_000 }),
    );
    const outcome = await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "prepare",
        stage: "pipeline",
        headSha: SHA,
        runnerReturned: false,
        message: "the runner input write failed: exit 3",
        errorClass: "TypeError",
        sendAttemptPublicationId: null,
      },
      null,
    );
    expect(outcome.kind).not.toBe("unknown");
    expect(begins).toBe(1);
    expect(terminalizes).toBe(1);
    expect(settlementClaims).toBe(0);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM review_checks").get()).toEqual({ n: 0 });
  });

  test("a container lost after the claim is named apart from one lost before it", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    const settlement = await settleAttemptFailure(
      deps,
      ref,
      {
        class: "container-lost",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: false,
        message: "the attempt container was lost after its launch was claimed (not-running)",
      },
      null,
    );
    expect(settlement.kind).not.toBe("unknown");
    expect(failureRows(db)[0]!.error_code).toBe("review.container.lost_after_claim");
  });

  test("an unobservable outcome records the phase's own cause, and the container is still not destroyed", async () => {
    // The reported shape: the paid exec was issued, its reply never arrived, and
    // the launch row is the only authority — it cannot say what happened. The
    // phase's own cause must survive to the reconciler, which can only see "no
    // reply"; it carries it as an OBSERVATION on the attempt's handoff row and
    // writes NO failure row of its own.
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });

    const cause = "Error: runner rpc failed: check the diff (after 1200ms)";
    const detail = `the attempt container could not be read at the review step (reply-lost) — ${cause} — nothing may be concluded`;
    const settlement = await settleAttemptFailure(
      deps,
      ref,
      {
        class: "unknown",
        phase: "collect",
        stage: "runner",
        headSha: SHA,
        runnerReturned: false,
        containerStateUnknown: true,
        code: "review.paid.reply_lost",
        message: detail,
        cause,
      },
      null,
    );

    expect(settlement).toEqual({ kind: "unknown" });
    // No failure row: the reconciler is the ONE writer, and no reconciler has run.
    expect(failureRows(db)).toHaveLength(0);
    // What the phase leaves is the OBSERVATION — the cause it actually saw.
    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(payload));
    expect(handoff?.observation?.code).toBe("review.paid.reply_lost");
    expect(handoff?.observation?.message).toContain(detail);
    expect(handoff?.observation?.cause).toBe(cause);
    // The observation is row state, never queue payload: a recovery re-enqueue
    // must not hand the next delivery a polluted body.
    expect(handoff?.payload).not.toHaveProperty("attemptObservation");
    // ... and nothing is concluded: the launch row still holds the container and
    // the capacity slot, which is the retention veto the reconciler later lifts.
    expect((await readReviewLaunch(db as never, ATTEMPT_ID))?.state).toBe("launched");
    expect(await cleanupAttempt(deps, ref, { headSha: SHA })).toEqual({ retention: "unknown", released: false });
    expect(h.sandbox.destroyCalls).toBe(0);
  });

  test("a read that loses its reply AFTER the runner returns still carries its cause", async () => {
    // The reported shape: the paid exec returned, then a post-runner document
    // read lost its reply. The launch row is still `launched` with no outcome,
    // so this settles as unknown and the reconciler writes the row later — from
    // the observation this settlement records. Without it the reconciler can
    // only say "no reply ever arrived", which names neither the read that
    // failed nor its cause.
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });

    const cause = "Error: report read: transport closed (after 1200ms)";
    const detail = `the attempt container could not be read (reply-lost) — ${cause} — its result is not collected`;
    const settlement = await settleAttemptFailure(
      deps,
      ref,
      {
        class: "unknown",
        phase: "review",
        stage: "pipeline",
        headSha: SHA,
        runnerReturned: true,
        containerStateUnknown: false,
        code: "review.paid.reply_lost",
        message: detail,
        cause,
        lastStage: "synthesize",
      },
      null,
    );

    // A returned runner proves the paid child gone, so nothing is HELD — but the
    // cause is still recorded, because it is the only evidence of the read.
    expect(settlement).toEqual({ kind: "unknown" });
    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(payload));
    expect(handoff?.observation?.code).toBe("review.paid.reply_lost");
    expect(handoff?.observation?.cause).toBe(cause);
    expect(handoff?.observation?.message).toContain("report read: transport closed");
    expect(handoff?.observation?.message).toContain("(last stage: synthesize)");
    // The unresolved LINE carries the same field: an operator filtering the log
    // stream by `last_stage` must see where an unobservable outcome stopped.
    const unresolved = h.logLines.find((entry) => entry.msg.startsWith("review unresolved:"));
    expect(unresolved?.fields.last_stage).toBe("synthesize");
  });

  test("a failure row that already tells the attempt's story is not replaced by the phase's observation", async () => {
    // The ordering the recovery lanes depend on. A row written first (the
    // persisted-but-unpublished lane, which saw the durable result) is the
    // authoritative account; the phase's later "reply lost" observation must not
    // be recorded, or that lane's next pass would compose its row from the stale
    // text instead of its own sentence.
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const laneStory = "publication never started: the attempt persisted its paid result but nothing was staged";
    await createFailureStore(db as never).record({
      id: ATTEMPT_ID,
      target_id: payload.targetId,
      installation_id: payload.installation_id,
      owner: payload.owner,
      repo: payload.repo,
      pr_number: payload.pr_number,
      head_sha: payload.head_sha!,
      stage: "pipeline",
      code: "review.internal.unclassified",
      trackId: ATTEMPT_ID,
      message: "the review's result never reached the PR",
      error: laneStory,
    });

    const settlement = await settleAttemptFailure(
      deps,
      ref,
      {
        class: "unknown",
        phase: "collect",
        stage: "runner",
        headSha: SHA,
        runnerReturned: false,
        containerStateUnknown: true,
        code: "review.paid.reply_lost",
        message: "the attempt container could not be read (reply-lost) — nothing may be concluded",
        cause: "Error: read failed (after 900ms)",
      },
      null,
    );

    expect(settlement).toEqual({ kind: "unknown" });
    // Nothing was recorded over the lane's row...
    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(payload));
    expect(handoff?.observation).toBeNull();
    // ... and the durable row still carries the lane's own sentence.
    const rows = failureRows(db);
    expect(rows).toHaveLength(1);
    expect(String(rows[0]!.error)).toBe(laneStory);
    expect(rows[0]!.error_code).toBe("review.internal.unclassified");
  });

  test("a CLASSIFIED post-runner throw records the stage the attempt already holds", async () => {
    // The lost-doc-read path throws `AttemptUnknownError`, which carries a code
    // and a cause but no `lastStage` own property — and the runner has already
    // returned. Without the wrapper's progress the record could not say where it
    // stopped, which is exactly what the reconciler's row would then lack.
    const { db } = await makeDeps();
    const payload = makePayload();
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });

    const record = phaseFailureRecord(
      {
        phase: "review",
        stage: "pipeline",
        headSha: SHA,
        runnerReturned: true,
        tier: "default",
        budgetMs: 600_000,
        changedLines: 17,
        sendAttemptPublicationId: null,
        lastStage: "synthesize",
      },
      new AttemptUnknownError(
        "the attempt container could not be read (reply-lost) — its result is not collected",
        "review.paid.reply_lost",
      ),
    );
    expect(record).not.toBeNull();
    expect(record!.lastStage).toBe("synthesize");
  });

  test("no secret value appears in any step return value", async () => {
    const paidKey = "sk-step-boundary-secret-1";
    const { deps, db } = await makeDeps();
    deps.runnerConfigs.set(TEST_RUNNER_KEY, {
      appCfg: { keys: { opencode: [paidKey] }, modelChain: "opencode/deepseek-v4.1-flash" },
      modelOverrides: undefined,
      customProviders: undefined,
    });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = "";
    h.sandbox.runnerStderr = `authentication failed for ${paidKey}`;
    h.sandbox.runnerExitCode = 3;
    const ref = makeRef(payload);

    const store = new Map<string, unknown>();
    const returns: unknown[] = [];
    const recording: WorkflowStep = {
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
        const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
          ctx: unknown,
        ) => Promise<unknown>;
        const output = await callback({ step: { name, count: 1 }, attempt: 1, config: {} });
        store.set(name, output);
        returns.push(output);
        return output;
      },
      sleep: async () => {},
      sleepUntil: async () => {},
      waitForEvent: async (): Promise<never> => {
        throw Object.assign(new Error("the recording step store does not wait for events"), { name: "WorkflowTimeoutError" });
      },
    } as unknown as WorkflowStep;
    // An unclassified error (a plain runner failure) is rethrown once its
    // effects are durable, exactly as before — a fresh delivery may retry it.
    await expect(runReviewAttemptWorkflow(deps, ref, recording, async () => {})).rejects.toThrow(/runner failed/);

    const serialized = JSON.stringify(returns);
    expect(serialized).not.toContain(paidKey);
    // The row that settlement did write is redacted where the text is produced.
    const rows = failureRows(db);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(String(row.error)).not.toContain(paidKey);
  });
});

describe("the runner's last traced stage", () => {
  const stageLine = (name: string): string => JSON.stringify({ event: "review_stage", stage: name });

  test("lastRunnerStage keeps the LAST stage line, skips non-events, and bounds the name", () => {
    expect(
      lastRunnerStage(
        `${stageLine("clone")}\n${stageLine("seats")}\nnot json at all\n${JSON.stringify({ event: "other", stage: "x" })}\n${stageLine("synthesize")}\n`,
      ),
    ).toBe("synthesize");
    expect(lastRunnerStage("no traces here\n")).toBeUndefined();
    // A name that carries a credential SHAPE is redacted by the same helper the
    // stderr tail uses — the stage field cannot become a leak.
    expect(lastRunnerStage(stageLine("leak ghp_abcdefghijklmnop"))).toBe(`leak ${REDACTED}`);
    expect(lastRunnerStage(stageLine("z".repeat(200)))!.length).toBeLessThanOrEqual(60);
  });

  test("a stage that IS an exact session secret is redacted by the exact-value pass", () => {
    // Shape redaction cannot see a UUID-shaped or plain-word credential; only the
    // session's own sealed values can. The stage is runner-controlled text, so it
    // gets the same two layers the stderr tail gets.
    const sealed = "9d1f4c0a-77b3-4a1e-9a55-c0ffee123456";
    expect(lastRunnerStage(stageLine(sealed), [sealed])).toBe(REDACTED);
    expect(lastRunnerStage(stageLine(`seats ${sealed} done`), [sealed])).toBe(`seats ${REDACTED} done`);
    // ...and with no secret set it is only shape-redacted, as before.
    expect(lastRunnerStage(stageLine(sealed))).toBe(sealed);
  });

  test("a real runner failure carries the stage into `error` and the log field", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerExitCode = 1;
    h.sandbox.runnerStderr = `${stageLine("clone")}\n${stageLine("synthesize")}\nboom\n`;
    const ref = makeRef(payload);

    // A non-zero exit is a TRANSIENT error: it becomes a record only once the
    // workflow's retries run out, so the whole route is what has to run.
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    await expect(runReviewAttemptWorkflow(deps, ref, stepStore(new Map()), async () => {})).rejects.toThrow(
      /last stage: synthesize/,
    );
    const row = failureRows(db)[0]!;
    expect(String(row.error)).toContain("(last stage: synthesize)");
    // The author-facing sentence keeps no internal mechanism wording.
    expect(row.message).not.toContain("synthesize");
    const line = h.logLines.find((entry) => entry.msg.startsWith("review failed:"));
    expect(line?.fields.last_stage).toBe("synthesize");
    // Prepare recorded the head the checkout resolved on the attempt's OWN row,
    // before any paid step: a failure recovered later is attributed to it rather
    // than to the Check identity admission pinned.
    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(payload));
    expect(handoff?.reviewedHeadSha).toBe(SHA);
    expect(handoff?.payload).not.toHaveProperty("reviewedHeadSha");
  });

  test("an exact session secret in a stage never reaches the row or the log field", async () => {
    // The end-to-end half of the exact-value rule: the stage is read from the
    // runner's own stderr, so a run that pasted its key into a stage name must
    // still be redacted everywhere the value can surface.
    const paidKey = "9d1f4c0a-77b3-4a1e-9a55-c0ffee123456";
    const { deps, db } = await makeDeps();
    deps.runnerConfigs.set(TEST_RUNNER_KEY, {
      appCfg: { keys: { opencode: [paidKey] }, modelChain: "opencode/deepseek-v4.1-flash" },
      modelOverrides: undefined,
      customProviders: undefined,
    });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerExitCode = 1;
    h.sandbox.runnerStderr = `${stageLine(`seats ${paidKey}`)}\nboom\n`;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });

    await expect(runReviewAttemptWorkflow(deps, ref, stepStore(new Map()), async () => {})).rejects.toThrow(
      /runner failed/,
    );

    const row = failureRows(db)[0]!;
    expect(String(row.error)).toContain(`(last stage: seats ${REDACTED})`);
    expect(String(row.error)).not.toContain(paidKey);
    const line = h.logLines.find((entry) => entry.msg.startsWith("review failed:"));
    expect(line?.fields.last_stage).toBe(`seats ${REDACTED}`);
    // Nothing on the boundary leaked it either.
    expect(JSON.stringify(h.logLines)).not.toContain(paidKey);
  });

  test("a budget stop carries the stage of the seat that ran out of time", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerExitCode = 0;
    h.sandbox.runnerStdout = JSON.stringify({
      schema: "mstar.review-budget-exhausted/v1",
      seatsDispatched: 5,
      seatsStopped: 3,
    });
    h.sandbox.runnerStderr = `${stageLine("seats")}\n${stageLine("seat 3/5")}\n`;
    const ref = makeRef(payload);

    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const reviewed = await reviewAttempt(deps, ref, step.prepared);
    if (!("failure" in reviewed) || reviewed.failure.class !== "budget") {
      throw new Error("the budget stop was not classified");
    }
    expect(reviewed.failure.lastStage).toBe("seat 3/5");
    expect(reviewed.failure.message).toContain("(last stage: seat 3/5)");

    const settled = await settleAttemptFailure(deps, ref, reviewed.failure, step.prepared);
    expect(settled.kind).toBe("budget-exhausted");
    const row = failureRows(db)[0]!;
    expect(String(row.error)).toContain("(last stage: seat 3/5)");
    // The Check's author-facing summary is budget wording only: the stage is an
    // operator fact and must not leak into the sentence an author reads.
    expect(row.message).not.toContain("seat 3/5");
    const line = h.logLines.find(
      (entry) => entry.msg.startsWith("review failed:") && entry.fields.error_code !== undefined,
    );
    expect(line?.fields.last_stage).toBe("seat 3/5");
  });
});

describe("the runner's last traced stage — settlement text", () => {
  test("the LAST of two stage lines lands in `error` and in the log field", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    const failed = await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "runner failed: exit 1, stdout 0B, stderr tail: boom (last stage: synthesize)",
        lastStage: "synthesize",
        sendAttemptPublicationId: null,
      },
      null,
    );
    expect(failed.kind).not.toBe("unknown");
    const row = failureRows(db)[0]!;
    expect(String(row.error)).toContain("(last stage: synthesize)");
    // The author-facing sentence keeps no internal mechanism wording.
    expect(row.message).not.toContain("synthesize");
    const line = h.logLines.find((entry) => entry.msg.startsWith("review failed:"));
    expect(line?.fields.last_stage).toBe("synthesize");
  });

  test("a runner that traced no stage leaves the text and the field untouched", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "runner failed: exit 1, stdout 0B, stderr tail: boom",
        sendAttemptPublicationId: null,
      },
      null,
    );
    expect(String(failureRows(db)[0]!.error)).toBe(
      `internal error in phase review (stage runner): runner failed: exit 1, stdout 0B, stderr tail: boom (attempt ${ATTEMPT_ID})`,
    );
    const line = h.logLines.find((entry) => entry.msg.startsWith("review failed:"));
    expect(line?.fields.last_stage).toBeUndefined();
  });

  test("a stage name carrying a credential shape never reaches the row or its log field", async () => {
    // The stage is runner-controlled text. A throw site that did NOT obtain it
    // from `lastRunnerStage` (which already redacts shape and exact values) must
    // still not be able to leak it: the raw value goes in here, and the settled
    // row and its log field must carry the marker instead.
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    const rawStage = "leak ghp_abcdefghijklmnop";
    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: `runner failed: exit 1, stdout 0B, stderr tail: boom (last stage: ${rawStage})`,
        lastStage: rawStage,
        sendAttemptPublicationId: null,
      },
      null,
    );
    const row = failureRows(db)[0]!;
    expect(String(row.error)).toContain(`(last stage: leak ${REDACTED})`);
    expect(String(row.error)).not.toContain("ghp_");
    const line = h.logLines.find((entry) => entry.msg.startsWith("review failed:"));
    expect(line?.fields.last_stage).toBe(`leak ${REDACTED}`);
  });
});

describe("an unclassified internal error reports its stage and cause", () => {
  test("the whole route records the phase, the error class and a bounded message — never the platform sentence", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    // A non-zero exit is the incident's own shape: an UNCLASSIFIED error thrown
    // inside the paid phase, settled once the workflow's retries run out.
    h.sandbox.runnerExitCode = 1;
    h.sandbox.runnerStderr = "boom\n";
    const ref = makeRef(payload);
    const concluded: Array<{ outcome: string; failureDetail?: string }> = [];
    deps.checks = {
      begin: async () => HANDLE,
      terminalize: async (input: { outcome: string; failureDetail?: string }) => {
        concluded.push(input);
      },
    };
    const check = createCheckSettlement({ deps, payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: Date.now() + 900_000 });
    check.handle = HANDLE;
    deps.checkSettlements.set(ATTEMPT_ID, check);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });

    await expect(runReviewAttemptWorkflow(deps, ref, stepStore(new Map()), async () => {})).rejects.toThrow(
      /runner failed/,
    );

    const row = failureRows(db)[0]!;
    expect(row.error_code).toBe("review.internal.unclassified");
    // The row names where it stopped and what threw — the phase, the error
    // class and the bounded message — plus the attempt it belongs to.
    expect(String(row.error)).toBe(
      `internal error in phase review (stage runner): Error: runner failed: exit 1, stdout 0B, stderr tail: boom (attempt ${ATTEMPT_ID})`,
    );
    // The observed stage is the step's own report, not the pipeline fallthrough.
    expect(row.stage).toBe("runner");
    // The platform's bare sentence alone no longer satisfies the row.
    expect(String(row.error)).not.toBe("runner failed: exit 1, stdout 0B, stderr tail: boom");
    expect(String(row.error)).not.toBe("Attempt failed due to internal workflows error");
    // The row keeps the operator-facing detail — the runner's stderr excerpt
    // included — but the Check carries only the publishable half.
    expect(String(row.error)).toContain("stderr tail: boom");
    expect(concluded).toHaveLength(1);
    expect(concluded[0]!.failureDetail).toBe(
      `internal error in phase review (stage runner): Error — the detail is recorded with the failure, not published here (attempt ${ATTEMPT_ID})`,
    );
    expect(concluded[0]!.failureDetail).not.toContain("stderr tail");
    expect(concluded[0]!.failureDetail).not.toContain("boom");
    // The operator-facing first line no longer promises the cause is unknown.
    expect(row.message).not.toContain("has not been classified");
  });

  test("a flood of stderr cannot push the runner's traced stage out of the row", async () => {
    // The P7 regression: the free-text message is bounded, and without a
    // reservation for it, the `(last stage: …)` clause is always the part the
    // bound cuts first — the operator regresses from `synthesize` to `runner`.
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const concluded: Array<{ outcome: string; failureDetail?: string }> = [];
    deps.checks = {
      begin: async () => HANDLE,
      terminalize: async (input: { outcome: string; failureDetail?: string }) => {
        concluded.push(input);
      },
    };
    const check = createCheckSettlement({ deps, payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: Date.now() + 900_000 });
    check.handle = HANDLE;
    deps.checkSettlements.set(ATTEMPT_ID, check);
    const flood = "runner diagnostics flood ".repeat(30); // ~750 characters
    h.sandbox.runnerExitCode = 1;
    h.sandbox.runnerStderr = `${flood}\n${JSON.stringify({ event: "review_stage", stage: "synthesize" })}\n${flood}`;

    await expect(runReviewAttemptWorkflow(deps, ref, stepStore(new Map()), async () => {})).rejects.toThrow(
      /runner failed/,
    );

    const row = failureRows(db)[0]!;
    // Structural facts survive the flood: the traced stage is in the row…
    expect(String(row.error)).toContain("(last stage: synthesize)");
    expect(String(row.error)).toContain("internal error in phase review (stage runner)");
    expect(String(row.error)).toContain("Error:");
    expect(String(row.error)).toContain(`(attempt ${ATTEMPT_ID})`);
    // …the flood itself is cut, and the Check never publishes any of it.
    expect(String(row.error).length).toBeLessThan(600);
    expect(concluded).toHaveLength(1);
    expect(concluded[0]!.failureDetail).not.toContain("last stage");
    expect(concluded[0]!.failureDetail).not.toContain("diagnostics flood");
    expect(concluded[0]!.failureDetail).toContain("(stage runner)");
  });

  test("a short runner message with a traced stage reads the stage exactly once", () => {
    // R1: the runner's detail text appends its own in-text suffix; the composed
    // clause is structural. Both in one row is a duplication, not two facts.
    const detail = internalFailureDetail({
      phase: "review",
      stage: "runner",
      errorClass: "Error",
      message: "runner failed: exit 1, stdout 0B, stderr tail: boom (last stage: synthesize)",
      lastStage: "synthesize",
      attemptId: ATTEMPT_ID,
    });
    const occurrences = detail.split("last stage: synthesize").length - 1;
    expect(occurrences).toBe(1);
    expect(detail).toContain("stderr tail: boom");
    expect(detail).toContain(`(attempt ${ATTEMPT_ID})`);
  });

  test("the Check never claims a record the failure-store insert failed to write", async () => {
    // R2: the insert throws and no launch row exists — settlement cannot prove
    // anything durable, so it must not publish a sentence that says otherwise.
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    const concluded: Array<{ outcome: string; failureDetail?: string }> = [];
    deps.checks = {
      begin: async () => HANDLE,
      terminalize: async (input: { outcome: string; failureDetail?: string }) => {
        concluded.push(input);
      },
    };
    const check = createCheckSettlement({ deps, payload: ref.payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: Date.now() + 900_000 });
    check.handle = HANDLE;
    deps.checkSettlements.set(ATTEMPT_ID, check);
    deps.failureStore = {
      record: async () => {
        throw new Error("d1 write fault");
      },
    } as unknown as ProcessDeps["failureStore"];

    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "prepare",
        stage: "pipeline",
        headSha: SHA,
        runnerReturned: false,
        message: "checkout refused the ref",
        errorClass: "Error",
        sendAttemptPublicationId: null,
      },
      null,
    );

    expect(failureRows(db)).toHaveLength(0);
    expect(concluded).toHaveLength(1);
    expect(concluded[0]!.failureDetail).not.toContain("the detail is recorded with the failure");
    expect(concluded[0]!.failureDetail).not.toContain("nothing durable");
    expect(concluded[0]!.failureDetail).toContain("the failure row could not be written");
    expect(concluded[0]!.failureDetail).toContain("log");
    expect(concluded[0]!.failureDetail).toContain(`attempt ${ATTEMPT_ID}`);
  });

  test("the thrown error's class crosses a prototype-less rebuild as data", async () => {
    // The platform rebuilds a thrown error across a step retry WITHOUT its
    // prototype: own serializable properties survive, `instanceof` and the
    // constructor do not. The class the throw site captured in `facts` is the
    // only nameable identity left, so it must read back unchanged.
    const cause = new RangeError("sandbox id outside the lease window");
    const thrown = new PhaseTransientError(
      {
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        sendAttemptPublicationId: null,
        rateLimited: null,
      },
      cause,
    );
    expect(thrown.facts.errorClass).toBe("RangeError");

    const rebuilt = new Error(thrown.message);
    for (const key of Object.keys(thrown)) {
      (rebuilt as unknown as Record<string, unknown>)[key] = (thrown as unknown as Record<string, unknown>)[key];
    }
    // The rebuild cannot be asked for its prototype...
    expect(rebuilt).not.toBeInstanceOf(PhaseTransientError);
    // ...its own surviving `name` is the wrapper's, which a specific-name read
    // reports instead of collapsing to the rebuilt constructor...
    expect(errorClassOf(rebuilt)).toBe("PhaseTransientError");
    // ...and a rebuilt plain error carrying a platform name reads THAT.
    const platformRebuilt = Object.assign(new Error("denied"), { name: "RangeError" });
    expect(errorClassOf(platformRebuilt)).toBe("RangeError");
    // ...but the facts carry the real class verbatim either way.
    expect(transientFactsOf(rebuilt)?.errorClass).toBe("RangeError");
    expect(transientFactsOf(rebuilt)?.stage).toBe("runner");
  });

  test("a credential shape in the thrown message reaches neither the row nor the Check detail", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    const concluded: Array<{ outcome: string; failureDetail?: string }> = [];
    deps.checks = {
      begin: async () => HANDLE,
      terminalize: async (input: { outcome: string; failureDetail?: string }) => {
        concluded.push(input);
      },
    };
    const check = createCheckSettlement({ deps, payload: ref.payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: Date.now() + 900_000 });
    check.handle = HANDLE;
    deps.checkSettlements.set(ATTEMPT_ID, check);
    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "pipeline",
        headSha: SHA,
        runnerReturned: false,
        message: "the token ghp_abcdefghijklmnop was refused by the upstream",
        errorClass: "Error",
        sendAttemptPublicationId: null,
      },
      null,
    );
    const row = failureRows(db)[0]!;
    expect(String(row.error)).not.toContain("ghp_abcdefghijklmnop");
    expect(String(row.error)).toContain(REDACTED);
    expect(concluded[0]!.failureDetail).not.toContain("ghp_abcdefghijklmnop");
  });

  test("a runaway message is bounded in the row and the Check detail", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    const longMessage = `the write failed: ${"x".repeat(2000)}`;
    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "collect",
        stage: "pipeline",
        headSha: SHA,
        runnerReturned: false,
        message: longMessage,
        errorClass: "Error",
        sendAttemptPublicationId: null,
      },
      null,
    );
    const row = failureRows(db)[0]!;
    expect(String(row.error).length).toBeLessThan(600);
    expect(String(row.error)).toContain("internal error in phase collect (stage pipeline): Error:");
    expect(String(row.error)).toContain(`(attempt ${ATTEMPT_ID})`);
  });
});

describe("sanitization precedes the bound (C1/W4/W6 hardening)", () => {
  /** Seed the launch row and seal a credential set on it, as the paid step would. */
  async function sealLaunchSecrets(db: TestD1, values: string[]): Promise<void> {
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, values);
    db.raw
      .prepare("UPDATE review_launches SET gate_secrets_enc = ? WHERE attempt_id = ?")
      .run(sealed, ATTEMPT_ID);
  }

  test("a sealed credential straddling the message bound reaches no durable sink", async () => {
    // The regression the short shaped token cannot catch: the credential has no
    // recognizable shape (only exact redaction sees it), and it straddles the
    // 400-character cut, so a cut-first composition would leave its plaintext
    // prefix in the row.
    const secret = `k${"s".repeat(460)}`;
    const { deps, db } = await makeDeps();
    await sealLaunchSecrets(db, [secret]);
    const ref = makeRef(makePayload());
    const concluded: Array<{ outcome: string; failureDetail?: string }> = [];
    deps.checks = {
      begin: async () => HANDLE,
      terminalize: async (input: { outcome: string; failureDetail?: string }) => {
        concluded.push(input);
      },
    };
    const check = createCheckSettlement({ deps, payload: ref.payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: Date.now() + 900_000 });
    check.handle = HANDLE;
    deps.checkSettlements.set(ATTEMPT_ID, check);
    // The secret sits across the bound: padding before it, padding after it.
    // The message half is cut where the stage clause's reservation ends — the
    // exact length is not the test's concern, only that the credential straddles
    // it — so the padding is sized to the bounded cap (380) in effect here.
    const message = `${"p".repeat(340)}${secret}${"q".repeat(80)}`;
    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message,
        errorClass: "Error",
        sendAttemptPublicationId: null,
      },
      null,
    );
    const row = failureRows(db)[0]!;
    expect(String(row.error)).not.toContain(secret);
    // The biting assertion: ANY run of the credential's own character after
    // the padding is a leak — with a cut-first composition the fragment before
    // the cut (the credential's opening characters) survives redaction verbatim.
    expect(String(row.error)).not.toMatch(/ks{5,}/);
    expect(String(row.error)).toContain(REDACTED);
    expect(concluded[0]!.failureDetail).not.toContain(secret);
    expect(concluded[0]!.failureDetail).not.toMatch(/ks{5,}/);
  });

  test("an unopenable seal settles as unknown with fixed-text diagnostics: no row, a fixed observation, no raw byte anywhere", async () => {
    // The envelope exists but decryption cannot complete — a wrong key, a
    // tampered row. The paid-state question must stay OPEN: nothing derived
    // from the raw message can be proven clean, and a conclusive "it failed"
    // would be a worse answer than the original defect. What IS written is
    // fixed text: an operator-visible warn and an observation that let the
    // reconciler explain the unknown without naming a byte of the failure.
    const { deps, db } = await makeDeps();
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });
    db.raw
      .prepare("UPDATE review_launches SET gate_secrets_enc = ? WHERE attempt_id = ?")
      .run("not-a-valid-envelope", ATTEMPT_ID);
    const ref = makeRef(makePayload());
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(ref.payload),
      attemptId: ATTEMPT_ID,
      payload: ref.payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const settlement = await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "the raw detail that must never be persisted",
        errorClass: "Error",
        sendAttemptPublicationId: null,
      },
      null,
    );
    // The outcome is unknown — the reconciler, not a fabricated failure row,
    // owns what happens next.
    expect(settlement).toEqual({ kind: "unknown" });
    expect(failureRows(db)).toHaveLength(0);
    const warns = h.logLines.filter((line) => line.fields?.event === "review_unresolved");
    expect(warns).toHaveLength(1);
    expect(warns[0]!.level).toBe("warn");
    expect(warns[0]!.fields).toMatchObject({
      event: "review_unresolved",
      reason: "sealed-secrets-unopenable",
      attempt_id: ATTEMPT_ID,
      error_code: "review.internal.unclassified",
    });
    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(ref.payload));
    expect(handoff?.observation).toEqual({
      code: "review.internal.unclassified",
      message:
        "the sealed credential set could not be opened — the failure detail is withheld; the attempt stays unknown",
    });
    // The whole diagnostic surface — fields, message text, the stored
    // observation — carries no raw byte and none of the raw-shaped keys.
    const captured = JSON.stringify({ handoff, warns });
    expect(captured).not.toContain("the raw detail that must never be persisted");
    expect(captured).not.toContain("errorClass");
    expect(captured).not.toContain("lastStage");
  });

  test("an empty message says so instead of rendering a bare colon", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "",
        errorClass: "Error",
        sendAttemptPublicationId: null,
      },
      null,
    );
    const row = failureRows(db)[0]!;
    expect(String(row.error)).toContain("(no message recorded)");
    expect(String(row.error)).not.toMatch(/Error:  \(attempt/);
  });

  test("a runaway class token is normalized and bounded", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    const hugeClass = `Weird Error ${"C".repeat(500)}`;
    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "boom",
        errorClass: hugeClass,
        sendAttemptPublicationId: null,
      },
      null,
    );
    const row = failureRows(db)[0]!;
    expect(String(row.error)).not.toContain("WeirdError" + "C".repeat(100));
    expect(String(row.error).length).toBeLessThan(600);
    expect(String(row.error)).toContain("WeirdError");
  });

  test("errorClassOf never throws on hostile objects and prefers specific names", () => {
    const hostile = {};
    Object.defineProperty(hostile, "constructor", {
      get() {
        throw new Error("hostile getter");
      },
    });
    expect(errorClassOf(hostile)).toBeUndefined();
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error("revoked");
        },
      },
    );
    expect(errorClassOf(proxy)).toBeUndefined();
    // A constructor whose OWN `name` getter throws: the second read must be as
    // guarded as the first.
    const hostileCtor = {};
    Object.defineProperty(hostileCtor, "name", {
      get() {
        throw new Error("hostile constructor name");
      },
    });
    // Degrades to the surviving generic name — never throws.
    expect(errorClassOf(Object.assign(new Error("x"), { constructor: hostileCtor }))).toBe("Error");
    // A node-style code outranks a generic name.
    expect(errorClassOf(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe("ECONNRESET");
    // A specific constructor still wins over everything.
    expect(errorClassOf(new TypeError("x"))).toBe("TypeError");
  });

  test("a nested transient error keeps the class the inner throw captured", () => {
    const inner = new PhaseTransientError(
      { stage: "runner", headSha: SHA, runnerReturned: true, sendAttemptPublicationId: null, rateLimited: null },
      new RangeError("inner detail"),
    );
    const outer = new PhaseTransientError(
      { stage: "pipeline", headSha: SHA, runnerReturned: false, sendAttemptPublicationId: null, rateLimited: null },
      inner,
    );
    expect(outer.facts.errorClass).toBe("RangeError");
  });

  test("a nested transient error with no captured class records none — never the wrapper's name", () => {
    // The inner cause is a plain Error: no class was captured, and the wrapper's
    // own name is not a class that threw anything.
    const inner = new PhaseTransientError(
      { stage: "runner", headSha: SHA, runnerReturned: true, sendAttemptPublicationId: null, rateLimited: null },
      "a bare string throw",
    );
    const outer = new PhaseTransientError(
      { stage: "pipeline", headSha: SHA, runnerReturned: false, sendAttemptPublicationId: null, rateLimited: null },
      inner,
    );
    expect(outer.facts.errorClass).toBeUndefined();
  });

  test("a class instance without its own name reads its constructor's class", () => {
    class LeaseLostError extends Error {}
    // The instance's `name` is the generic Error one; the constructor carries
    // the real class. Reading it requires the constructor path to accept
    // function-valued constructors.
    expect(errorClassOf(new LeaseLostError("expired"))).toBe("LeaseLostError");
  });

  test("a D1 read fault on the launch fence settles owed as unreadable, never as a failure", async () => {
    // A store fault is evidence about nothing: after ONE bounded re-read the
    // fence is unreadable, so nothing is published, concluded or released — and
    // the Workflow states that owed disposition instead of failing the step
    // before its owed diagnostic.
    const { deps, db } = await makeDeps();
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });
    db.raw.prepare("DROP TABLE IF EXISTS review_launches").run();
    const ref = makeRef(makePayload());
    const conclusion = await settleAttemptFailureResult(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "the runner input write failed: exit 3",
        errorClass: "Error",
        sendAttemptPublicationId: null,
      },
      null,
    );
    expect(conclusion.outcome).toEqual({ kind: "unknown" });
    expect(conclusion.fence).toEqual({
      launch: "unreadable",
      owner: "operator",
      code: null,
      persistedAtMs: null,
    });
    // Not the unopenable-seal branch: no observation row is invented from a
    // fault nobody could classify.
    expect(
      db.raw
        .prepare("SELECT json_extract(payload_json, '$.' || 'settlement_observation') AS observation FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(ATTEMPT_ID),
    ).toBeNull();
  });
});

describe("the review step's phase attribution", () => {
  test("a platform failure of the review step is attributed to review, never to prepare", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });

    // The step boundary itself fails BEFORE invoking the review callback: the
    // platform's own fault, with no facts any wrapper could have captured. The
    // attribution must come from the workflow's own phase tracking.
    const failingReview: WorkflowStep = {
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
        if (name === "launch-runner") {
          throw Object.assign(new Error("the workflow engine lost the step"), { name: "WorkflowStepError" });
        }
        const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
          ctx: unknown,
        ) => Promise<unknown>;
        return callback({ step: { name, count: 1 }, attempt: 1, config: {} });
      },
      sleep: async () => {},
      sleepUntil: async () => {},
      waitForEvent: async (): Promise<never> => {
        throw Object.assign(new Error("the test step store does not wait for events"), { name: "WorkflowTimeoutError" });
      },
    } as unknown as WorkflowStep;

    await expect(runReviewAttemptWorkflow(deps, ref, failingReview, async () => {})).rejects.toThrow(
      /workflow engine lost the step/,
    );
    const row = failureRows(db)[0]!;
    expect(String(row.error)).toContain("internal error in phase review");
    expect(String(row.error)).not.toContain("internal error in phase prepare");
    // The platform error's own name is the class the row reports.
    expect(String(row.error)).toContain("WorkflowStepError");
  });
});

describe("the delivered Check summary of an unclassified failure", () => {
  test("the real lifecycle's completed Check carries the stage, phase and class", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    // The Check row the settlement terminalizes, claimed the way the §7.10 lane
    // claims it — through the real store, and the handle carries the lease the
    // claim actually minted: the lifecycle's fences compare it against the row.
    const claimedCheck = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:${ATTEMPT_ID}`,
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimedCheck.kind !== "claimed") throw new Error(`fixture: expected claimed, got ${claimedCheck.kind}`);
    const checkRowId = claimedCheck.attempt.identity.attemptId;
    expect(await setCheckCreateState(db as never, checkRowId, claimedCheck.lease, "sending", undefined, Date.now())).toBe(true);
    expect(await attachCheckRunId(db as never, checkRowId, claimedCheck.lease, 4242, Date.now())).toBe(true);
    // The claim is NOT released: the settlement terminalizes the run it still
    // owns, and the lifecycle's ownership fence reads the holder off the row.
    const handle: CheckHandle = { attemptId: checkRowId, scope: SCOPE, githubAppId: 424242, headSha: SHA, lease: claimedCheck.lease };

    // The REAL lifecycle: the same begin/terminalize production wires, with only
    // the GitHub transport doubled. The completed Check's summary is what the PR
    // page shows.
    let delivered: { conclusion?: string; output?: { title?: string; summary?: string } } | null = null;
    const octokit: ChecksOctokit = {
      rest: {
        checks: {
          update: async (params: Record<string, unknown>) => {
            delivered = {
              conclusion: "conclusion" in params ? (params.conclusion as string) : undefined,
              output: "output" in params ? (params.output as { title?: string; summary?: string }) : undefined,
            };
            return {
              data: {
                id: 4242,
                name: CHECK_NAME,
                head_sha: handle.headSha,
                external_id: "",
                status: "completed",
                conclusion: "conclusion" in params ? params.conclusion : undefined,
                output: "output" in params ? params.output : undefined,
                app: { id: handle.githubAppId },
              },
            };
          },
          create: async () => {
            throw new Error("no create expected");
          },
          get: async () => {
            throw new Error("no get expected");
          },
          listForRef: async () => {
            throw new Error("no list expected");
          },
        },
      },
    } as ChecksOctokit;
    const adapter = createChecksAdapter({ db: db as never, nowMs: () => Date.now(), getOctokit: async () => octokit });
    const lifecycle = createCheckLifecycle({
      db: db as never,
      nowMs: () => Date.now(),
      getAdapter: () => adapter,
      getCheckGate: async () => ({ minScore: 0, passVerdicts: ["ship it"] }),
    });
    deps.checks = lifecycle;
    const check = createCheckSettlement({ deps, payload: ref.payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: Date.now() + 900_000 });
    check.handle = handle;
    deps.checkSettlements.set(ATTEMPT_ID, check);

    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "the runner input write failed: exit 3",
        errorClass: "TypeError",
        sendAttemptPublicationId: null,
      },
      null,
    );

    expect(delivered).not.toBeNull();
    expect(delivered!.conclusion).toBe("failure");
    const summary = delivered!.output?.summary ?? "";
    // The approved sentence stands first; the recorded facts follow it — the
    // phase AND the observed stage AND the class, so a red Check already says
    // where and what.
    expect(summary.startsWith(TERMINAL_FAILURE_TEXT["unknown-failure"])).toBe(true);
    expect(summary).toContain("internal error in phase review");
    expect(summary).toContain("stage runner");
    expect(summary).toContain("TypeError");
    expect(summary).toContain(`attempt ${ATTEMPT_ID}`);
  });
});

describe("the observation carries sanitized, then bounded text", () => {
  test("a sealed credential straddling the cause bound never reaches the handoff observation", async () => {
    const secret = `k${"s".repeat(460)}`;
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    const ref = makeRef(payload);
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, [secret]);
    db.raw
      .prepare("UPDATE review_launches SET gate_secrets_enc = ? WHERE attempt_id = ?")
      .run(sealed, ATTEMPT_ID);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });

    // The cause straddles the 500-character observation bound: exact redaction
    // must see it whole, or the fragment before the cut persists as plaintext.
    const cause = `Error: read failed ${"p".repeat(400)}${secret}${"q".repeat(120)}`;
    const settlement = await settleAttemptFailure(
      deps,
      ref,
      {
        class: "unknown",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        containerStateUnknown: false,
        code: "review.paid.reply_lost",
        message: "the attempt container could not be read (reply-lost) — its result is not collected",
        cause,
      },
      null,
    );
    expect(settlement).toEqual({ kind: "unknown" });
    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(payload));
    expect(handoff?.observation?.cause).not.toContain(secret);
    expect(handoff?.observation?.cause).not.toMatch(/ks{5,}/);
    expect(handoff?.observation?.cause).toContain(REDACTED);
    expect(handoff?.observation?.message).not.toContain(secret);
  });

  test("an abandoned terminalize hands the detail to the fallback freeze", async () => {
    // The promotion-abandoned lane: the terminalize that never starts must not
    // freeze the bare sentence when the settlement already knows where and what.
    const { deps } = await makeDeps();
    const ref = makeRef(makePayload());
    const abandonedInputs: Array<{ outcome?: string; failureDetail?: string }> = [];
    deps.checks = {
      begin: async () => HANDLE,
      terminalize: async () => {},
      abandonTerminalize: async (input: { outcome?: string; failureDetail?: string }) => {
        abandonedInputs.push(input);
        return true;
      },
    };
    const check = createCheckSettlement({ deps, payload: ref.payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: Date.now() + 900_000 });
    check.handle = HANDLE;
    // The promotion was abandoned: the terminalize hands off instead of sending.
    check.promotionAbandoned = HANDLE.attemptId;
    deps.checkSettlements.set(ATTEMPT_ID, check);
    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "the runner input write failed: exit 3",
        errorClass: "TypeError",
        sendAttemptPublicationId: null,
      },
      null,
    );
    expect(abandonedInputs).toHaveLength(1);
    expect(abandonedInputs[0]!.failureDetail).toContain("internal error in phase review");
    expect(abandonedInputs[0]!.failureDetail).toContain("stage runner");
    expect(abandonedInputs[0]!.failureDetail).toContain("TypeError");
  });
});

describe("exact redaction precedes the shape pass (R1/R4 hardening)", () => {
  test("a sealed credential the shape pass would clip leaves no suffix fragment anywhere", async () => {
    // QC's repro: the shape pass matches only the `ghp_…` PREFIX, so exact-first
    // ordering is the only way `-and-more` — still part of the credential — can
    // be removed.
    const secret = `ghp_${"a".repeat(32)}-and-more`;
    const { deps, db } = await makeDeps();
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, [secret]);
    db.raw
      .prepare("UPDATE review_launches SET gate_secrets_enc = ? WHERE attempt_id = ?")
      .run(sealed, ATTEMPT_ID);
    const ref = makeRef(makePayload());
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(ref.payload),
      attemptId: ATTEMPT_ID,
      payload: ref.payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "unknown",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        containerStateUnknown: false,
        code: "review.paid.reply_lost",
        message: `boom ${secret} end`,
        cause: `Error: read failed ${secret} trailing`,
      },
      null,
    );
    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(ref.payload));
    expect(handoff?.observation?.cause).not.toContain(secret);
    expect(handoff?.observation?.cause).not.toContain("-and-more");
    expect(handoff?.observation?.message).not.toContain(secret);
    expect(handoff?.observation?.message).not.toContain("-and-more");
  });

  test("a hostile error object cannot abort settlement — a row is still written", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });

    // The review step's boundary hands back an object whose every interesting
    // property throws when read: settlement must degrade, never die.
    const hostile: Record<string, unknown> = {};
    for (const key of ["message", "cause", "facts", "lastStage", "name", "constructor"]) {
      Object.defineProperty(hostile, key, {
        get() {
          throw new Error(`hostile ${key}`);
        },
        enumerable: true,
      });
    }
    const hostileSteps: WorkflowStep = {
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
        if (name === "launch-runner") throw hostile;
        const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
          ctx: unknown,
        ) => Promise<unknown>;
        return callback({ step: { name, count: 1 }, attempt: 1, config: {} });
      },
      sleep: async () => {},
      sleepUntil: async () => {},
      waitForEvent: async (): Promise<never> => {
        throw Object.assign(new Error("the test step store does not wait for events"), { name: "WorkflowTimeoutError" });
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, ref, hostileSteps, async () => {}).catch(() => {});
    const rows = failureRows(db);
    expect(rows.length).toBe(1);
    expect(rows[0]!.error_code).toBe("review.internal.unclassified");
    expect(String(rows[0]!.error)).toContain("internal error in phase review");
  });
});

describe("the observation cause resists a pre-cut regression (R7)", () => {
  test("a credential straddling the 240 boundary in an ordinaryFailure cause leaves no fragment", async () => {
    const secret = `k${"s".repeat(59)}`;
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    // The launched row the unobservable verdict needs, plus the envelope the
    // exact pass reads — the same rows the paid step would have left.
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, [secret]);
    db.raw
      .prepare("UPDATE review_launches SET gate_secrets_enc = ? WHERE attempt_id = ?")
      .run(sealed, ATTEMPT_ID);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(ref.payload),
      attemptId: ATTEMPT_ID,
      payload: ref.payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });

    // The record is built by ordinaryFailure itself — the same composer the
    // workflow's catch uses — so a pre-cut inside it is exactly what this test
    // inverts against. The padding places the secret so it straddles offset
    // 240 of the composed `TypeError: <message>` cause: a `slice(0, 240)` there
    // would leave the credential's opening fragment beyond redaction's reach.
    const padding = "p".repeat(218);
    const longMessage = `${padding}${secret}${"q".repeat(60)}`;
    const failure = ordinaryFailure(new TypeError(longMessage), "review", null, undefined);
    expect(failure.cause?.length).toBeGreaterThan(240);

    const settlement = await settleAttemptFailure(deps, ref, failure, null);
    expect(settlement).toEqual({ kind: "unknown" });
    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(ref.payload));
    expect(handoff?.observation?.cause).not.toContain(secret);
    expect(handoff?.observation?.cause ?? "").not.toMatch(/ks{5,}/);
    expect(handoff?.observation?.cause).toContain(REDACTED);
  });
});

describe("the log sink carries only sanitized free text (T1/T2)", () => {
  test("a shapeless sealed value in lastStage never reaches the structured log fields", async () => {
    const secret = `k${"s".repeat(59)}`;
    const { deps, db } = await makeDeps();
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, [secret]);
    db.raw
      .prepare("UPDATE review_launches SET gate_secrets_enc = ? WHERE attempt_id = ?")
      .run(sealed, ATTEMPT_ID);
    const ref = makeRef(makePayload());
    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "the runner input write failed: exit 3",
        errorClass: "Error",
        lastStage: `synthesize ${secret}`,
        sendAttemptPublicationId: null,
      },
      null,
    );
    for (const line of h.logLines) {
      // The WHOLE captured line — fields AND the message text: a credential
      // that leaked into either half of the sink must fail this test.
      const captured = `${JSON.stringify(line.fields)} ${line.msg}`;
      expect(captured).not.toContain(secret);
      expect(captured).not.toMatch(/ks{5,}/);
    }
    const errorLine = h.logLines.find((line) => line.level === "error");
    expect(errorLine?.fields?.last_stage).toContain(REDACTED);
  });

  test("a has-trap that throws only on errorClass cannot abort settlement", async () => {
    // QC3's trap: the optional-key `in` probe itself throws. The classification
    // degrades to undefined — and settlement still writes the row.
    // The target carries the REQUIRED keys so validation reaches the optional
    // probe — a bare target would exit at the first missing required key and
    // the trap would never fire.
    const trapped = new Proxy(
      {
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        sendAttemptPublicationId: null,
        rateLimited: null,
      },
      {
        has(target, key) {
          if (key === "errorClass") throw new Error("hostile has-trap");
          return key in target;
        },
      },
    );
    expect(transientFactsOf(Object.assign(new Error("x"), { facts: trapped }))).toBeUndefined();

    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const trapSteps: WorkflowStep = {
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
        if (name === "launch-runner") {
          throw Object.assign(new Error("the step failed"), { facts: trapped });
        }
        const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
          ctx: unknown,
        ) => Promise<unknown>;
        return callback({ step: { name, count: 1 }, attempt: 1, config: {} });
      },
      sleep: async () => {},
      sleepUntil: async () => {},
      waitForEvent: async (): Promise<never> => {
        throw Object.assign(new Error("the test step store does not wait for events"), { name: "WorkflowTimeoutError" });
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, ref, trapSteps, async () => {}).catch(() => {});
    expect(failureRows(db).length).toBe(1);
    expect(failureRows(db)[0]!.error_code).toBe("review.internal.unclassified");
  });
});

describe("the delivered Check summary never carries free text (P3 bite)", () => {
  test("a sealed credential inside the error class reaches neither the delivered Check summary nor the row", async () => {
    // The publishable detail's only free-text interpolation left is the error
    // class. This is the bite the removed vacuous loop pretended to have: the
    // REAL lifecycle's delivered update is asserted, not a hook input shape.
    const secret = `ghp_${"a".repeat(32)}-and-more`;
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, [secret]);
    db.raw
      .prepare("UPDATE review_launches SET gate_secrets_enc = ? WHERE attempt_id = ?")
      .run(sealed, ATTEMPT_ID);
    const claimedCheck = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:${ATTEMPT_ID}`,
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimedCheck.kind !== "claimed") throw new Error(`fixture: expected claimed, got ${claimedCheck.kind}`);
    const checkRowId = claimedCheck.attempt.identity.attemptId;
    expect(await setCheckCreateState(db as never, checkRowId, claimedCheck.lease, "sending", undefined, Date.now())).toBe(true);
    expect(await attachCheckRunId(db as never, checkRowId, claimedCheck.lease, 4242, Date.now())).toBe(true);
    const handle: CheckHandle = { attemptId: checkRowId, scope: SCOPE, githubAppId: 424242, headSha: SHA, lease: claimedCheck.lease };

    let delivered: { conclusion?: string; output?: { title?: string; summary?: string } } | null = null;
    const octokit: ChecksOctokit = {
      rest: {
        checks: {
          update: async (params: Record<string, unknown>) => {
            delivered = {
              conclusion: "conclusion" in params ? (params.conclusion as string) : undefined,
              output: "output" in params ? (params.output as { title?: string; summary?: string }) : undefined,
            };
            return {
              data: {
                id: 4242,
                name: CHECK_NAME,
                head_sha: handle.headSha,
                external_id: "",
                status: "completed",
                conclusion: "conclusion" in params ? params.conclusion : undefined,
                output: "output" in params ? params.output : undefined,
                app: { id: handle.githubAppId },
              },
            };
          },
          create: async () => {
            throw new Error("no create expected");
          },
          get: async () => {
            throw new Error("no get expected");
          },
          listForRef: async () => {
            throw new Error("no list expected");
          },
        },
      },
    } as ChecksOctokit;
    const adapter = createChecksAdapter({ db: db as never, nowMs: () => Date.now(), getOctokit: async () => octokit });
    const lifecycle = createCheckLifecycle({
      db: db as never,
      nowMs: () => Date.now(),
      getAdapter: () => adapter,
      getCheckGate: async () => ({ minScore: 0, passVerdicts: ["ship it"] }),
    });
    deps.checks = lifecycle;
    const check = createCheckSettlement({ deps, payload: ref.payload, attemptId: ATTEMPT_ID, checkBudgets: null, deadlineMs: Date.now() + 900_000 });
    check.handle = handle;
    deps.checkSettlements.set(ATTEMPT_ID, check);

    await settleAttemptFailure(
      deps,
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: `boom ${secret} end`,
        errorClass: `Evil${secret}Error`,
        sendAttemptPublicationId: null,
      },
      null,
    );

    expect(delivered).not.toBeNull();
    const summary = delivered!.output?.summary ?? "";
    expect(summary).not.toContain(secret);
    expect(summary).not.toContain("-and-more");
    // The runner-controlled message body never reaches the public surface at all.
    expect(summary).not.toContain("boom");
    // What the Check DOES say: the structural facts.
    expect(summary).toContain("internal error in phase review");
    expect(summary).toContain("stage runner");
    expect(summary).toContain(`attempt ${ATTEMPT_ID}`);
    // The row, operator-facing, still carries the full composed detail — with
    // the credential exact-redacted out of it.
    const row = failureRows(db)[0]!;
    expect(String(row.error)).not.toContain(secret);
    expect(String(row.error)).not.toContain("-and-more");
    expect(String(row.error)).toContain("boom");
  });
});

describe("the Workflow's durable step trace", () => {
  type TraceRow = { event: string; ts_ms: number; data_json: string };

  function traceRows(db: TestD1): Array<TraceRow & { data: Record<string, unknown> }> {
    const rows = db.raw
      .prepare(
        "SELECT event, ts_ms, data_json FROM review_attempt_events WHERE attempt_id = ? ORDER BY ts_ms, id",
      )
      .all(ATTEMPT_ID) as TraceRow[];
    return rows.map((row) => ({ ...row, data: JSON.parse(row.data_json) as Record<string, unknown> }));
  }

  function stepTrace(db: TestD1): Array<{ event: string; step: unknown; step_attempt: unknown }> {
    return traceRows(db)
      .filter((row) => row.event.startsWith("workflow_step_"))
      .map((row) => ({ event: row.event, step: row.data.step, step_attempt: row.data.step_attempt }));
  }

  /** The recorded error of a returned `status: "thrown"` phase wrapper, or null. */
  function recordedThrowOf(value: unknown): { name: string; message: string } | null {
    if (typeof value !== "object" || value === null || !("status" in value) || value.status !== "thrown") {
      return null;
    }
    if (!("recorded" in value)) return null;
    const recorded = value.recorded;
    if (typeof recorded !== "object" || recorded === null || !("error" in recorded)) return null;
    const error = recorded.error;
    if (typeof error !== "object" || error === null || !("name" in error) || !("message" in error)) return null;
    return typeof error.name === "string" && typeof error.message === "string"
      ? { name: error.name, message: error.message }
      : null;
  }

  async function traceDeps(): Promise<{
    deps: ProcessDeps;
    db: TestD1;
    pending: Promise<unknown>[];
  }> {
    const { deps, db } = await makeDeps();
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    return { deps, db, pending };
  }

  test("a completed attempt stores started/completed for every domain step in order", async () => {
    const { deps, db, pending } = await traceDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);

    await runReviewAttemptWorkflow(deps, makeRef(payload), inlineWorkflowStep(), async () => {});
    await Promise.allSettled(pending);

    expect(stepTrace(db)).toEqual([
      { event: "workflow_step_started", step: "prepare", step_attempt: 1 },
      { event: "workflow_step_completed", step: "prepare", step_attempt: 1 },
      { event: "workflow_step_started", step: "launch-runner", step_attempt: 1 },
      { event: "workflow_step_completed", step: "launch-runner", step_attempt: 1 },
      { event: "workflow_step_started", step: "wait-runner", step_attempt: null },
      { event: "workflow_step_completed", step: "wait-runner", step_attempt: null },
      { event: "workflow_step_started", step: "settle-runner", step_attempt: 1 },
      { event: "workflow_step_completed", step: "settle-runner", step_attempt: 1 },
      { event: "workflow_step_started", step: "generation-fence", step_attempt: 1 },
      { event: "workflow_step_completed", step: "generation-fence", step_attempt: 1 },
      { event: "workflow_step_started", step: "collect", step_attempt: 1 },
      { event: "workflow_step_completed", step: "collect", step_attempt: 1 },
      { event: "workflow_step_started", step: "publish", step_attempt: 1 },
      { event: "workflow_step_completed", step: "publish", step_attempt: 1 },
      { event: "workflow_step_started", step: "cleanup", step_attempt: 1 },
      { event: "workflow_step_completed", step: "cleanup", step_attempt: 1 },
    ]);
  });

  test("a returned recorded-thrown wrapper is a failed review step, settled with the ACTUAL unknown kind", async () => {
    const { deps, db, pending } = await traceDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;

    // Between prepare and review the launch row stops being payable, so the
    // paid step is not taken and the review callback hands over a class
    // `unknown` record — the settlement's honest kind.
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const launchOutputs: unknown[] = [];
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        const output = await doStep(name, configOrCallback, maybeCallback);
        if (name === "launch-runner") launchOutputs.push(output);
        if (name === "prepare") {
          db.raw
            .prepare("UPDATE review_launches SET state = 'abandoned', abandoned_at_ms = ? WHERE attempt_id = ?")
            .run(Date.now(), ATTEMPT_ID);
        }
        return output;
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, makeRef(payload), step, async () => {});
    await Promise.allSettled(pending);

    // The step ran ONCE: the wrapper returned its recorded-thrown result, so
    // the platform was never handed a throw to retry.
    expect(launchOutputs).toHaveLength(1);
    const recorded = recordedThrowOf(launchOutputs[0]);
    expect(recorded).not.toBeNull();
    expect(recorded!.name).toBe("AttemptUnknownError");

    // Failed, never completed; the recorded error is what the event carries.
    expect(stepTrace(db).filter((row) => row.step === "launch-runner")).toEqual([
      { event: "workflow_step_started", step: "launch-runner", step_attempt: 1 },
      { event: "workflow_step_failed", step: "launch-runner", step_attempt: 1 },
    ]);
    const [failed] = traceRows(db).filter((row) => row.event === "workflow_step_failed");
    expect(failed!.data.error_class).toBe(recorded!.name);
    expect(failed!.data.detail).toBe(recorded!.message);

    const settlement = traceRows(db).filter((row) => row.event === "workflow_settlement_finished");
    expect(settlement).toHaveLength(1);
    expect(settlement[0]!.data.kind).toBe("unknown");
    expect(stepTrace(db).filter((row) => row.step === "settle-failure")).toHaveLength(2);
    expect(stepTrace(db).filter((row) => row.step === "cleanup")).toHaveLength(2);

    // No automatic lane selects an `abandoned` launch: the disposition is
    // explicitly operator-owned, stated durably, and alerted loudly — and the
    // fence names the abandoned state itself, not the pay/no-pay bucket.
    const [unobserved] = traceRows(db).filter((row) => row.event === "workflow_settlement_unobserved");
    expect(unobserved).toBeDefined();
    expect(unobserved!.data).toMatchObject({
      step: "settle-failure",
      step_attempt: 1,
      launch: "abandoned",
      launch_detail: "review.container.lost_before_paid",
      disposition: "owed",
      owner: "operator",
    });
    expect(
      h.logLines.some((line) => line.fields.error_cause?.includes("workflow_settlement_operator_owned")),
    ).toBe(true);
  });

  test("a retried step stores both attempts and rethrows the same error", async () => {
    const { deps, db, pending } = await traceDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.cloneExitCode = 1;

    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const thrown: unknown[] = [];
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (name !== "prepare") return doStep(name, configOrCallback, maybeCallback);
        const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
          ctx: unknown,
        ) => Promise<unknown>;
        try {
          return await callback({ step: { name, count: 1 }, attempt: 1, config: {} });
        } catch (err) {
          // The wrapper's own throw, not a rebuilt error: its class and cause
          // survive. The platform's retry then calls it again.
          thrown.push(err);
          h.sandbox.cloneExitCode = 0;
          return callback({ step: { name, count: 2 }, attempt: 2, config: {} });
        }
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, makeRef(payload), step, async () => {});
    await Promise.allSettled(pending);

    expect(thrown).toHaveLength(1);
    const [retried] = thrown;
    expect(retried).toBeInstanceOf(PhaseTransientError);
    if (!(retried instanceof PhaseTransientError)) throw new Error("expected the transient prepare error");
    expect(String(retried.cause)).toContain("clone failed");
    expect(stepTrace(db).filter((row) => row.step === "prepare")).toEqual([
      { event: "workflow_step_started", step: "prepare", step_attempt: 1 },
      { event: "workflow_step_failed", step: "prepare", step_attempt: 1 },
      { event: "workflow_step_started", step: "prepare", step_attempt: 2 },
      { event: "workflow_step_completed", step: "prepare", step_attempt: 2 },
    ]);
    const failed = traceRows(db).find((row) => row.event === "workflow_step_failed")!;
    expect(failed.data.error_class).toBe("PhaseTransientError");
    expect(String(failed.data.detail)).toContain("clone failed");
  });

  test("a replayed completed step writes no duplicate trace", async () => {
    const { deps, db, pending } = await traceDeps();
    const payload = makePayload();
    // The recorded prepare result is replayed by the platform: the callback
    // never runs, so no prepare trace may be written.
    const store = new Map<string, unknown>([
      [
        "prepare",
        {
          status: "ok",
          outcome: { kind: "settled", outcome: { kind: "ok" } },
          diagnostics: { diagnostics: [], dropped_batches: 0, dropped_events: 0, dropped_bytes: 0 },
          recorded: null,
        },
      ],
    ]);

    await runReviewAttemptWorkflow(deps, makeRef(payload), stepStore(store), async () => {});
    await Promise.allSettled(pending);

    expect(stepTrace(db).filter((row) => row.step === "prepare")).toEqual([]);
    expect(stepTrace(db).filter((row) => row.step === "cleanup")).toHaveLength(2);
  });

  test("a post-settlement retry submits exactly one settlement-finished event", async () => {
    const { deps, db, pending } = await traceDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const recorded = new Map<string, unknown>();
    const inner = stepStore(recorded);
    const innerDo = inner.do.bind(inner) as (...args: unknown[]) => Promise<unknown>;
    const step = {
      ...inner,
      do: async (...args: unknown[]) => {
        const output = await innerDo(...args);
        if (String(args[0]) === "prepare") {
          db.raw
            .prepare("UPDATE review_launches SET state = 'abandoned', abandoned_at_ms = ? WHERE attempt_id = ?")
            .run(Date.now(), ATTEMPT_ID);
        }
        return output;
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, ref, step, async () => {});
    await Promise.allSettled(pending);

    // The `unknown` settlement leaves no settled mark, so the step's own
    // early-return guard cannot fence the retry by itself.
    expect((await readAttemptHandoff(db as never, deliveryKeyOf(payload)))?.settledMs).toBeNull();
    expect(traceRows(db).filter((row) => row.event === "workflow_settlement_finished")).toHaveLength(1);

    // The platform dies after the settlement returned but before the step is
    // checkpointed: the retry replays the phases and re-runs settle-failure.
    recorded.delete("settle-failure");
    const resumed = await makeDeps({ db });
    const resumedPending: Promise<unknown>[] = [];
    resumed.deps.background = { waitUntil: (promise) => resumedPending.push(promise) };
    await runReviewAttemptWorkflow(resumed.deps, ref, stepStore(recorded), async () => {});
    await Promise.allSettled(resumedPending);

    const settlements = traceRows(db).filter((row) => row.event === "workflow_settlement_finished");
    expect(settlements).toHaveLength(1);
    expect(settlements[0]!.data.kind).toBe("unknown");
  });

  test("a blocked trace write never blocks a step and keeps its submission timestamp", async () => {
    await withFrozenClock(async (clock) => {
      const clockAttempt = "attempt-4b-clock-blocked";
      const { deps, db, pending } = await traceDeps();
      const submittedAt = clock.now;
      const eventStatements = new WeakSet<object>();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const blocking: D1Like = {
        prepare(query) {
          const statement = db.prepare(query);
          if (query.includes("review_attempt_events")) eventStatements.add(statement as object);
          return statement;
        },
        async batch(statements) {
          if (statements.some((statement) => eventStatements.has(statement as object))) await held;
          return db.batch(statements);
        },
      };
      deps.env = { ...deps.env, DB: blocking as never };
      const store = new Map<string, unknown>([
        [
          "prepare",
          {
            status: "ok",
            outcome: { kind: "settled", outcome: { kind: "ok" } },
            diagnostics: { diagnostics: [], dropped_batches: 0, dropped_events: 0, dropped_bytes: 0 },
            recorded: null,
          },
        ],
      ]);

      const ref = { ...makeRef(makePayload()), attemptId: clockAttempt };
      await runReviewAttemptWorkflow(deps, ref, stepStore(store), async () => {});

      // The invocation returned while its trace write is still pending, and
      // `waitUntil` owns that lifetime.
      expect(pending.length).toBeGreaterThan(0);
      const before = db.raw.prepare("SELECT COUNT(*) AS n FROM review_attempt_events").get() as { n: number };
      expect(before.n).toBe(0);

      // Releasing much later proves the stamps were fixed at submission, one
      // strictly-increasing logical millisecond apart.
      clock.now += 60_000;
      release();
      await Promise.allSettled(pending);

      const rows = db.raw
        .prepare("SELECT event, ts_ms FROM review_attempt_events WHERE attempt_id = ? ORDER BY id")
        .all(clockAttempt) as Array<{ event: string; ts_ms: number }>;
      // The cleanup step's own trace is the pair under test. An execution fact
      // (here the teardown) shares the same attempt clock and may take the
      // millisecond between them; what must not change is that every stamp was
      // fixed at submission, before the clock advanced 60 s.
      const trace = rows.filter((row) => row.event.startsWith("workflow_step_"));
      expect(trace.map((row) => row.event)).toEqual([
        "workflow_step_started",
        "workflow_step_completed",
      ]);
      expect(trace[0]!.ts_ms).toBe(submittedAt);
      expect(trace[1]!.ts_ms).toBeGreaterThan(submittedAt);
      expect(rows.every((row) => row.ts_ms < submittedAt + 60_000)).toBe(true);
    });
  });

  test("a permanently blocked settlement store is abandoned within its deadline and cleanup lands", async () => {
    const { deps, db, pending } = await traceDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const settlementStatements = new WeakSet<object>();
    const blocking: D1Like = {
      prepare(query) {
        const statement = db.prepare(query);
        if (query.includes("workflow_settlement_finished")) settlementStatements.add(statement as object);
        return statement;
      },
      batch(statements) {
        // Only the settlement fact's batch never answers; every other write
        // (including the fault fallback) is served normally.
        if (statements.some((statement) => settlementStatements.has(statement as object))) {
          return new Promise(() => {});
        }
        return db.batch(statements);
      },
    };
    deps.env = { ...deps.env, DB: blocking as never };
    const executed: string[] = [];
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        executed.push(name);
        const output = await doStep(name, configOrCallback, maybeCallback);
        if (name === "prepare") {
          db.raw
            .prepare("UPDATE review_launches SET state = 'abandoned', abandoned_at_ms = ? WHERE attempt_id = ?")
            .run(Date.now(), ATTEMPT_ID);
        }
        return output;
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, makeRef(payload), step, async () => {});
    const started = Date.now();
    await Promise.allSettled(pending);
    expect(settlementStatements).toBeDefined();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(executed).toContain("settle-failure");
    expect(executed).toContain("cleanup");
  });

  test("an already-settled step records a recovery fact for the lost real settlement", async () => {
    const { deps, db, pending } = await traceDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    // The settlement completed before a pre-checkpoint interruption, and its
    // event was never written.
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settled_ms = ?, settled_effects = ? WHERE attempt_id = ?")
      .run(Date.now(), JSON.stringify(["failure-row"]), ATTEMPT_ID);

    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        const output = await doStep(name, configOrCallback, maybeCallback);
        if (name === "prepare") {
          db.raw
            .prepare("UPDATE review_launches SET state = 'abandoned', abandoned_at_ms = ? WHERE attempt_id = ?")
            .run(Date.now(), ATTEMPT_ID);
        }
        return output;
      },
    } as unknown as WorkflowStep;

    await runReviewAttemptWorkflow(deps, ref, step, async () => {});
    await Promise.allSettled(pending);

    const settlements = traceRows(db).filter((row) => row.event === "workflow_settlement_finished");
    expect(settlements).toHaveLength(1);
    expect(settlements[0]!.data.kind).toBeNull();
    expect(settlements[0]!.data.landed).toEqual(["failure-row"]);
    expect(String(settlements[0]!.data.detail)).toContain("already marked");

    // Replaying the same instance writes nothing more: a recovery row never
    // suppresses a later REAL outcome, but here the real outcome is the one
    // the handoff already recorded.
    const resumed = await makeDeps({ db });
    const resumedPending: Promise<unknown>[] = [];
    resumed.deps.background = { waitUntil: (promise) => resumedPending.push(promise) };
    await runReviewAttemptWorkflow(resumed.deps, ref, stepStore(new Map()), async () => {}).catch(() => undefined);
    await Promise.allSettled(resumedPending);
    expect(traceRows(db).filter((row) => row.event === "workflow_settlement_finished")).toHaveLength(1);
  });

  test("a platform-failed step records one failure and a late callback adds no terminal event", async () => {
    const { deps, db, pending } = await traceDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const platform = new Error("the platform timed out the review step");
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const lateCallbacks: Array<Promise<unknown>> = [];
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (name !== "launch-runner") return doStep(name, configOrCallback, maybeCallback);
        const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
          ctx: unknown,
        ) => Promise<unknown>;
        lateCallbacks.push(callback({ step: { name, count: 1 }, attempt: 1, config: {} }));
        throw platform;
      },
    } as unknown as WorkflowStep;

    await expect(
      runReviewAttemptWorkflow(deps, makeRef(payload), step, async () => {}),
    ).rejects.toThrow(/timed out the review/);
    await Promise.allSettled(lateCallbacks);
    await Promise.allSettled(pending);

    const review = traceRows(db).filter((row) => row.data.step === "launch-runner");
    const failed = review.filter((row) => row.event === "workflow_step_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.data.step_attempt).toBe(1);
    // The platform failed the step BEFORE its callback, so no usable sealed set
    // exists yet: the fixed withheld fields stand in for the raw message.
    expect(failed[0]!.data.error_class).toBeNull();
    expect(String(failed[0]!.data.detail)).toContain("withheld");
    expect(review.filter((row) => row.event === "workflow_step_completed")).toHaveLength(0);
  });

  test("two exhausted callback attempts record exactly two failures and the platform rejection adds none", async () => {
    const { deps, db, pending } = await traceDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.cloneExitCode = 1;
    const platform = new Error("the platform exhausted the prepare attempts");
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (name !== "prepare") return doStep(name, configOrCallback, maybeCallback);
        const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
          ctx: unknown,
        ) => Promise<unknown>;
        for (const attempt of [1, 2]) {
          await callback({ step: { name, count: attempt }, attempt, config: {} }).catch(() => undefined);
        }
        throw platform;
      },
    } as unknown as WorkflowStep;

    await expect(
      runReviewAttemptWorkflow(deps, makeRef(payload), step, async () => {}),
    ).rejects.toThrow(/exhausted the prepare attempts/);
    await Promise.allSettled(pending);

    const failed = traceRows(db).filter(
      (row) => row.event === "workflow_step_failed" && row.data.step === "prepare",
    );
    expect(failed.map((row) => row.data.step_attempt)).toEqual([1, 2]);
  });

  test("a platform failure before the callback records one failure with a null attempt", async () => {
    const { deps, db, pending } = await traceDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const platform = new Error("the platform failed before the collect callback");
    const base = inlineWorkflowStep();
    const doStep = base.do.bind(base) as (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => Promise<unknown>;
    const step = {
      ...base,
      do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown) => {
        if (name === "collect") throw platform;
        return doStep(name, configOrCallback, maybeCallback);
      },
    } as unknown as WorkflowStep;

    await expect(
      runReviewAttemptWorkflow(deps, makeRef(payload), step, async () => {}),
    ).rejects.toThrow(/before the collect callback/);
    await Promise.allSettled(pending);

    const collect = traceRows(db).filter((row) => row.data.step === "collect");
    expect(collect.filter((row) => row.event === "workflow_step_started")).toHaveLength(0);
    const failed = collect.filter((row) => row.event === "workflow_step_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.data.step_attempt).toBeNull();
    // Same rule: a pre-callback failure writes fixed facts, never raw text.
    expect(String(failed[0]!.data.detail)).toContain("withheld");
  });

  test("a frozen-clock attempt issues increasing logical stamps and completes after its facts", async () => {
    await withFrozenClock(async () => {
      releaseAttemptEventClock(ATTEMPT_ID);
      const { deps, db, pending } = await traceDeps();
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);

      await runReviewAttemptWorkflow(deps, makeRef(payload), inlineWorkflowStep(), async () => {});
      await Promise.allSettled(pending);

      const rows = traceRows(db);
      expect(rows.length).toBeGreaterThan(5);
      for (let index = 1; index < rows.length; index += 1) {
        expect(rows[index]!.ts_ms).toBeGreaterThanOrEqual(rows[index - 1]!.ts_ms);
      }
      const stepStamps = rows
        .filter((row) => row.event.startsWith("workflow_step_"))
        .map((row) => row.ts_ms);
      for (let index = 1; index < stepStamps.length; index += 1) {
        expect(stepStamps[index]!).toBeGreaterThan(stepStamps[index - 1]!);
      }
      const paidIndex = rows.findIndex(
        (row) => row.event === "sandbox_command_finished" && row.data.method === "run_marked",
      );
      const reviewDone = rows.findIndex(
        (row) => row.event === "workflow_step_completed" && row.data.step === "settle-runner",
      );
      expect(paidIndex).toBeGreaterThan(-1);
      expect(reviewDone).toBeGreaterThan(paidIndex);
    });
  });

  test("a resumed invocation issues its facts after the persisted logical floor", async () => {
    await withFrozenClock(async (clock) => {
      releaseAttemptEventClock(ATTEMPT_ID);
      const { deps, db, pending } = await traceDeps();
      // The previous invocation advanced the logical clock well past the frozen
      // wall time; the in-memory clock is then gone (a fresh isolate).
      const floor = clock.now + 5_000;
      await appendAttemptEvents(db as never, [
        {
          source: "workflow",
          event: "workflow_step_started",
          attempt_id: ATTEMPT_ID,
          workflow_instance: ATTEMPT_ID,
          data: { step: "prepare", step_attempt: 1 },
          ts_ms: floor,
        },
      ]);
      releaseAttemptEventClock(ATTEMPT_ID);

      const store = new Map<string, unknown>([
        [
          "prepare",
          {
            status: "ok",
            outcome: { kind: "settled", outcome: { kind: "ok" } },
            diagnostics: { diagnostics: [], dropped_batches: 0, dropped_events: 0, dropped_bytes: 0 },
            recorded: null,
          },
        ],
      ]);
      await runReviewAttemptWorkflow(deps, makeRef(makePayload()), stepStore(store), async () => {});
      await Promise.allSettled(pending);

      const rows = traceRows(db);
      const cleanup = rows.filter(
        (row) => row.event.startsWith("workflow_step_") && row.data.step === "cleanup",
      );
      expect(cleanup).toHaveLength(2);
      for (const row of cleanup) expect(row.ts_ms).toBeGreaterThan(floor);
      expect(rows[rows.length - 1]!.ts_ms).toBeGreaterThan(floor);
    });
  });

  test("the logical clock is released only after the trace tail drains", async () => {
    await withFrozenClock(async (clock) => {
      const clockAttempt = "attempt-4b-clock-tail";
      const { deps, db, pending } = await traceDeps();
      const eventStatements = new WeakSet<object>();
      const gate = Promise.withResolvers<void>();
      const blocking: D1Like = {
        prepare(query) {
          const statement = db.prepare(query);
          if (query.includes("review_attempt_events")) eventStatements.add(statement as object);
          return statement;
        },
        async batch(statements) {
          if (statements.some((statement) => eventStatements.has(statement as object))) await gate.promise;
          return db.batch(statements);
        },
      };
      deps.env = { ...deps.env, DB: blocking as never };
      const store = new Map<string, unknown>([
        [
          "prepare",
          {
            status: "ok",
            outcome: { kind: "settled", outcome: { kind: "ok" } },
            diagnostics: { diagnostics: [], dropped_batches: 0, dropped_events: 0, dropped_bytes: 0 },
            recorded: null,
          },
        ],
      ]);

      const ref = { ...makeRef(makePayload()), attemptId: clockAttempt };
      await runReviewAttemptWorkflow(deps, ref, stepStore(store), async () => {});

      // The trace tail is still pending: the clock has NOT been released, so a
      // fact submitted now still lands after the workflow's facts.
      expect(nextAttemptEventMs(clockAttempt)).toBeGreaterThan(clock.now);

      gate.resolve();
      await Promise.allSettled(pending);

      // The release was chained on the drained tail and owned by the sink.
      expect(nextAttemptEventMs(clockAttempt)).toBe(clock.now);
    });
  });

  test("an older invocation's tail release cannot erase a newer overlapping clock", async () => {
    await withFrozenClock(async (clock) => {
      const clockAttempt = "attempt-4b-clock-overlap";

      acquireAttemptEventClock(clockAttempt, null); // invocation A starts
      const aFirst = nextAttemptEventMs(clockAttempt);
      const aLast = nextAttemptEventMs(clockAttempt);
      expect(aLast).toBe(aFirst + 1);

      acquireAttemptEventClock(clockAttempt, null); // invocation B overlaps
      const bFirst = nextAttemptEventMs(clockAttempt);
      expect(bFirst).toBeGreaterThan(aLast);

      // A's trace tail drains while B is still live.
      releaseAttemptEventClock(clockAttempt);
      const bNext = nextAttemptEventMs(clockAttempt);
      expect(bNext).toBe(bFirst + 1);
      expect(bNext).toBeGreaterThan(aLast);
      expect(bNext).toBeGreaterThan(clock.now);

      // B's tail drains: the last owner release deletes the clock.
      releaseAttemptEventClock(clockAttempt);
      expect(nextAttemptEventMs(clockAttempt)).toBe(clock.now);
    });
  });
});

describe("the review-attempt execution log", () => {
  type DurableEvent = { event: string; data: Record<string, unknown> };

  function eventRows(db: TestD1, attemptId = ATTEMPT_ID): DurableEvent[] {
    const rows = db.raw
      .prepare("SELECT event, data_json FROM review_attempt_events WHERE attempt_id = ? ORDER BY id")
      .all(attemptId) as Array<{ event: string; data_json: string }>;
    return rows.map((row) => ({
      event: row.event,
      data: JSON.parse(row.data_json) as Record<string, unknown>,
    }));
  }

  async function loggedDeps(
    share?: { db: Awaited<ReturnType<typeof createSeededTestD1>> },
  ): Promise<{
    deps: ProcessDeps;
    db: Awaited<ReturnType<typeof createSeededTestD1>>;
    pending: Promise<unknown>[];
  }> {
    const { deps, db } = await makeDeps(share);
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    return { deps, db, pending };
  }

  function ofFamily(rows: DurableEvent[], event: string): Array<Record<string, unknown>> {
    return rows.filter((row) => row.event === event).map((row) => row.data);
  }

  test("a prepared attempt stores every Check write it made", async () => {
    const { deps, db, pending } = await loggedDeps();
    deps.checks = {
      begin: async () => HANDLE,
      markInProgress: async () => ({ kind: "settled" as const, promoted: true }),
      terminalize: async () => {},
      abandonTerminalize: async () => true,
    };
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const settlement = deps.checkSettlements.get(ATTEMPT_ID);
    if (settlement === undefined) throw new Error("prepare did not register its Check settlement");
    await settlement.terminalize(null, "skipped", SHA);
    await Promise.allSettled(pending);

    const checks = ofFamily(eventRows(db), "check_update_finished");
    expect(checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "begin", outcome: "ok" }),
        expect.objectContaining({ action: "in_progress", outcome: "ok" }),
        expect.objectContaining({ action: "terminalize", outcome: "ok" }),
      ]),
    );
  });

  test("an already-reviewed head stores why the paid review does not run", async () => {
    const { deps, db, pending } = await loggedDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.kvState.getValue = "done";

    expect(await prepareAttempt(deps, makeRef(payload))).toEqual({ kind: "settled", outcome: { kind: "ok" } });
    await Promise.allSettled(pending);

    const classified = ofFamily(eventRows(db), "workflow_review_classified");
    expect(classified).toHaveLength(1);
    expect(classified[0]).toMatchObject({ class: "already_reviewed", checked_out_head_sha: SHA });
  });

  test("a prepare whose usage is already charged and increment base fails stores both facts", async () => {
    const { deps, db, pending } = await loggedDeps();
    deps.findIncrementBase = async () => {
      throw new Error("increment lookup down");
    };
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    // A prior execution with this attempt's token: the charge is a no-op.
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
         VALUES ('prior-execution', 1, ?, 'default', '2026-01-01T00:00:00.000Z')`,
      )
      .run(`usage-attempt:${ATTEMPT_ID}`);

    const step = await prepareAttempt(deps, makeRef(payload));
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    await Promise.allSettled(pending);

    const rows = eventRows(db);
    expect(ofFamily(rows, "workflow_usage_applied")).toEqual([
      expect.objectContaining({ applied: false, reason: "already_charged" }),
    ]);
    expect(ofFamily(rows, "workflow_input_capture")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ input: "increment_base", fallback: "full_diff", step: null, reason: null }),
      ]),
    );
  });

  test("a failed settlement stores its path and the faulted failure row", async () => {
    const { deps, db, pending } = await loggedDeps();
    deps.env = { ...deps.env, DB: failingFailureRowBatch(deps.env.DB) as never };

    const outcome = await settleAttemptFailure(
      deps,
      makeRef(makePayload()),
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "boom",
        sendAttemptPublicationId: null,
      },
      null,
    );
    await Promise.allSettled(pending);

    const rows = eventRows(db);
    expect(ofFamily(rows, "workflow_settlement_path")).toEqual([
      expect.objectContaining({ class: "failed", error_code: "review.internal.unclassified" }),
    ]);
    expect(ofFamily(rows, "side_store_fault")).toEqual([
      expect.objectContaining({ store: "review_failures", op: "write" }),
    ]);
    expect(outcome.kind).toBe("ok");
  });

  test("a publication another lane holds stores not_dispatchable", async () => {
    const { deps, db, pending } = await loggedDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const reviewed = await reviewAttempt(deps, ref, prepared);
    if (!("state" in reviewed)) throw new Error(`review did not persist: ${reviewed.failure.message}`);
    const collected = await collectAttempt(deps, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    const publicationId = collected.collected.publicationId;
    expect(
      await claimPublication(db as never, publicationId, "consumer:earlier", Date.now(), "prepared"),
    ).not.toBeNull();

    expect(await publishAttempt(deps, ref, publicationId)).toMatchObject({ outcome: { kind: "ok" } });
    await Promise.allSettled(pending);

    expect(ofFamily(eventRows(db), "workflow_publication_recorded")).toEqual([
      expect.objectContaining({ surface: "overall", outcome: "not_dispatchable" }),
    ]);
  });

  test("cleanup stores one teardown event with the branch's own result", async () => {
    const { deps, db, pending } = await loggedDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    await reviewAttempt(deps, ref, prepared);

    expect(await cleanupAttempt(deps, ref)).toEqual({ retention: "retained", released: true });
    await Promise.allSettled(pending);

    expect(ofFamily(eventRows(db), "sandbox_teardown")).toEqual([
      {
        result: "destroyed",
        retention: "retained",
        inflight_released: true,
        process_state: "unavailable",
        stop_reason: "none",
        observation_complete: false,
      },
    ]);
  });

  function countProxySettingReads(base: D1Like): { db: D1Like; reads: string[] } {
    const reads: string[] = [];
    const wrap = (sql: string, statement: D1StatementLike): D1StatementLike => ({
      bind: (...values: unknown[]) => {
        if (sql.includes("FROM review_runtime_settings WHERE key = ?1")) {
          reads.push(String(values[0]));
        }
        return wrap(sql, statement.bind(...values));
      },
      first: () => statement.first(),
      all: () => statement.all(),
      run: () => statement.run(),
    });
    return {
      reads,
      db: {
        prepare: (sql: string) => wrap(sql, base.prepare(sql)),
        batch: (statements: D1StatementLike[]) => base.batch(statements),
      },
    };
  }

  function enableProxy(db: Awaited<ReturnType<typeof createSeededTestD1>>): void {
    db.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, '1', ?, 'fixture')",
      )
      .run(LLM_PROXY_ENABLED_KEY, new Date().toISOString());
  }

  test("prepare reads the proxy flag and policy once for a direct attempt", async () => {
    const { deps } = await loggedDeps();
    const counted = countProxySettingReads(deps.env.DB as unknown as D1Like);
    deps.env = { ...deps.env, DB: counted.db as never };
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;

    const step = await prepareAttempt(deps, makeRef(payload));

    expect(step.kind).toBe("prepared");
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    expect(counted.reads.filter((key) => key === LLM_PROXY_ENABLED_KEY)).toHaveLength(1);
    expect(counted.reads.filter((key) => key === LLM_PROXY_POLICY_KEY)).toHaveLength(1);
    expect(step.llmProxy).toEqual({ enabled: false, policy: DEFAULT_LLM_PROXY_POLICY });
  });

  test("proxy-mode prepare returns the frozen plan and skips the upfront charge and usage event", async () => {
    const { deps, db, pending } = await loggedDeps();
    enableProxy(db);
    const counted = countProxySettingReads(deps.env.DB as unknown as D1Like);
    deps.env = { ...deps.env, DB: counted.db as never };
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;

    const step = await prepareAttempt(deps, makeRef(payload));
    await Promise.allSettled(pending);

    expect(step.kind).toBe("prepared");
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    expect(counted.reads.filter((key) => key === LLM_PROXY_ENABLED_KEY)).toHaveLength(1);
    expect(counted.reads.filter((key) => key === LLM_PROXY_POLICY_KEY)).toHaveLength(1);
    expect(step.llmProxy?.enabled).toBe(true);
    const plan = step.llmProxy?.plan;
    expect(plan?.attemptId).toBe(ATTEMPT_ID);
    expect(plan?.workspaceId).toBe("default");
    expect(plan?.appId).toBe(TEST_APP_ID);
    expect(plan?.bots.map((bot) => bot.botId)).toEqual([TEST_APP_ID]);
    expect(plan?.configDigest).toMatch(/^[0-9a-f]{64}$/);

    const usage = db.raw
      .query("SELECT COUNT(*) AS n FROM usage_events WHERE execution_token = ?")
      .get(`usage-attempt:${ATTEMPT_ID}`) as { n: number };
    expect(usage.n).toBe(0);
    expect(ofFamily(eventRows(db), "workflow_usage_applied")).toEqual([]);
  });
});

describe("the review-attempt log · branch matrix", () => {
  type LogDeps = Awaited<ReturnType<typeof createSeededTestD1>>;

  function rowsOf(db: LogDeps, attemptId: string | null = ATTEMPT_ID): Array<Record<string, unknown>> {
    const rows = db.raw
      .prepare("SELECT event, data_json FROM review_attempt_events WHERE attempt_id IS ? ORDER BY id")
      .all(attemptId) as Array<{ event: string; data_json: string }>;
    return rows.map((row) => ({ event: row.event, data: JSON.parse(row.data_json) as Record<string, unknown> }));
  }

  function family(rows: Array<Record<string, unknown>>, event: string): Array<Record<string, unknown>> {
    return rows.filter((row) => row.event === event).map((row) => row.data as Record<string, unknown>);
  }

  async function sinkDeps(share?: { db: LogDeps }): Promise<{
    deps: ProcessDeps;
    db: LogDeps;
    pending: Promise<unknown>[];
  }> {
    const { deps, db } = await makeDeps(share);
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    return { deps, db, pending };
  }

  describe("skip settlement outcomes", () => {
    async function settleOnce(
      settleSkipped: (warn: (detail: string) => void) => Promise<boolean>,
      opts: { announceNoOp?: boolean; attemptId?: string } = {},
    ): Promise<Array<Record<string, unknown>>> {
      const { deps, db, pending } = await sinkDeps();
      deps.checks = {
        begin: async () => HANDLE,
        terminalize: async () => {},
        settleSkipped: async (input: { warn?: (detail: string) => void }) =>
          settleSkipped(input.warn ?? (() => {})),
      };
      const payload = makePayload({ attachDeliveryId: "attach-skip" });
      await settleSkippedRow(deps, payload, SHA, "already reviewed", { attemptId: ATTEMPT_ID, ...opts });
      await Promise.allSettled(pending);
      return family(rowsOf(db), "check_update_finished");
    }

    test("a confirmed settlement emits exactly one ok", async () => {
      expect(await settleOnce(async () => true)).toEqual([
        expect.objectContaining({ action: "settle", outcome: "ok" }),
      ]);
    });

    test("a false answer without a warning emits skipped, never ok", async () => {
      const events = await settleOnce(async () => false);
      expect(events).toEqual([expect.objectContaining({ action: "settle", outcome: "skipped", detail: "settlement not applied" })]);
    });

    test("a warning followed by false emits one failed and no second event", async () => {
      const events = await settleOnce(async (warn) => {
        warn("the gate is unreadable");
        return false;
      });
      expect(events).toEqual([expect.objectContaining({ action: "settle", outcome: "failed", detail: "the gate is unreadable" })]);
    });

    test("a warning followed by true still emits only the failed fact", async () => {
      const events = await settleOnce(async (warn) => {
        warn("the proof is unreadable");
        return true;
      });
      expect(events).toEqual([expect.objectContaining({ action: "settle", outcome: "failed" })]);
    });

    test("a throw emits one failed", async () => {
      const events = await settleOnce(async () => {
        throw new Error("check writer down");
      });
      expect(events).toEqual([expect.objectContaining({ action: "settle", outcome: "failed" })]);
    });

    test("a pre-admission settlement is readable by delivery key with a null attempt", async () => {
      const { deps, db, pending } = await sinkDeps();
      deps.checks = { begin: async () => HANDLE, terminalize: async () => {}, settleSkipped: async () => true };
      const payload = makePayload({ attachDeliveryId: "attach-pre" });
      await settleSkippedRow(deps, payload, SHA, "paused");
      await Promise.allSettled(pending);
      const rows = db.raw
        .prepare(
          "SELECT attempt_id, delivery_key, workflow_instance, event, data_json FROM review_attempt_events WHERE delivery_key = ?",
        )
        .all(deliveryKeyOf(payload)) as Array<{
        attempt_id: string | null;
        delivery_key: string;
        workflow_instance: string | null;
        event: string;
        data_json: string;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.attempt_id).toBeNull();
      expect(rows[0]!.workflow_instance).toBeNull();
      expect(rows[0]!.event).toBe("check_update_finished");
      expect(JSON.parse(rows[0]!.data_json)).toMatchObject({ action: "settle", outcome: "ok" });
    });
  });

  describe("in-progress promotion outcomes", () => {
    async function promoted(
      markInProgress: (input: { warn: (detail: string) => void }) => Promise<{ kind: "settled"; promoted: boolean } | { kind: "abandoned" }>,
      budgets: { terminalizeMs: number; updateMs: number; degraded: boolean } | null = null,
    ): Promise<Array<Record<string, unknown>>> {
      const { deps, db, pending } = await sinkDeps();
      deps.checks = {
        begin: async () => HANDLE,
        markInProgress: async (input: { warn: (detail: string) => void }) => markInProgress(input),
        terminalize: async () => {},
      };
      const settlement = createCheckSettlement({
        deps,
        payload: makePayload(),
        attemptId: ATTEMPT_ID,
        checkBudgets: budgets,
        deadlineMs: Date.now() + 900_000,
      });
      await settlement.begin(SCOPE, 424242, SHA);
      await Promise.allSettled(pending);
      return family(rowsOf(db), "check_update_finished").filter((data) => data.action === "in_progress");
    }

    test("a confirmed promotion emits one ok", async () => {
      expect(await promoted(async () => ({ kind: "settled" as const, promoted: true }))).toEqual([
        expect.objectContaining({ outcome: "ok" }),
      ]);
    });

    test("a not-promoted result emits one skipped", async () => {
      expect(await promoted(async () => ({ kind: "settled" as const, promoted: false }))).toEqual([
        expect.objectContaining({ outcome: "skipped" }),
      ]);
    });

    test("an abandoned promotion emits one failed", async () => {
      expect(await promoted(async () => ({ kind: "abandoned" as const }))).toEqual([
        expect.objectContaining({ outcome: "failed" }),
      ]);
    });

    test("a warning suppresses the trailing result event", async () => {
      const events = await promoted(async (input) => {
        input.warn("the promotion fence refused");
        return { kind: "settled" as const, promoted: true };
      });
      expect(events).toEqual([expect.objectContaining({ outcome: "failed", detail: "the promotion fence refused" })]);
    });

    test("a throwing seam emits one failed", async () => {
      const events = await promoted(async () => {
        throw new Error("seam down");
      });
      expect(events).toEqual([expect.objectContaining({ outcome: "failed" })]);
    });

    test("a spent promotion budget emits one failed", async () => {
      const events = await promoted(
        () => new Promise(() => {}),
        { terminalizeMs: 100, updateMs: 1, degraded: false },
      );
      expect(events).toEqual([expect.objectContaining({ outcome: "failed" })]);
      expect(events[0]!.detail).toContain("promotion budget spent");
    });
  });

  describe("sandbox teardown combinations", () => {
    async function teardown(
      prepare?: (deps: ProcessDeps, db: LogDeps, ref: ReturnType<typeof makeRef>) => Promise<void>,
      decorate?: (deps: ProcessDeps) => void,
    ): Promise<Array<Record<string, unknown>>> {
      const { deps, db, pending } = await sinkDeps();
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
      const ref = makeRef(payload);
      if (prepare !== undefined) await prepare(deps, db, ref);
      decorate?.(deps);
      await cleanupAttempt(deps, ref);
      await Promise.allSettled(pending);
      return family(rowsOf(db), "sandbox_teardown");
    }

    test("an absent launch row claims no-paid-work and releases the slot", async () => {
      expect(await teardown()).toEqual([
        {
          result: "unknown",
          retention: "no-paid-work",
          inflight_released: true,
          process_state: "unavailable",
          stop_reason: "none",
          observation_complete: false,
        },
      ]);
    });

    test("a launched row with no durable outcome is unproven and holds the slot", async () => {
      expect(
        await teardown(async (_deps, db) => {
          await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null);
          await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now());
        }),
      ).toEqual([
        {
          result: "unproven",
          retention: "unknown",
          inflight_released: false,
          process_state: "unavailable",
          stop_reason: "none",
          observation_complete: false,
        },
      ]);
    });

    test("a persisted result destroys the container and releases the slot", async () => {
      expect(
        await teardown(async (deps, _db, ref) => {
          const step = await prepareAttempt(deps, ref);
          if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
          await reviewAttempt(deps, ref, JSON.parse(JSON.stringify(step.prepared)));
        }),
      ).toEqual([
        {
          result: "destroyed",
          retention: "retained",
          inflight_released: true,
          process_state: "unavailable",
          stop_reason: "none",
          observation_complete: false,
        },
      ]);
    });

    test("a stopped destroy is recorded as stopped", async () => {
      const events = await teardown(
        async (deps, _db, ref) => {
          const step = await prepareAttempt(deps, ref);
          if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
          await reviewAttempt(deps, ref, JSON.parse(JSON.stringify(step.prepared)));
        },
        (deps) => {
          const base = deps.getSandbox;
          deps.getSandbox = async (binding, id) => ({ ...(await base(binding, id)), destroyMarked: async () => "stopped" }) as never;
        },
      );
      expect(events).toEqual([
        {
          result: "stopped",
          retention: "retained",
          inflight_released: true,
          process_state: "unavailable",
          stop_reason: "none",
          observation_complete: false,
        },
      ]);
    });

    test("an unproven destroy holds the slot", async () => {
      const events = await teardown(
        async (deps, _db, ref) => {
          const step = await prepareAttempt(deps, ref);
          if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
          await reviewAttempt(deps, ref, JSON.parse(JSON.stringify(step.prepared)));
        },
        (deps) => {
          const base = deps.getSandbox;
          deps.getSandbox = async (binding, id) => ({ ...(await base(binding, id)), destroyMarked: async () => "unknown" }) as never;
        },
      );
      expect(events).toEqual([
        {
          result: "unproven",
          retention: "retained",
          inflight_released: false,
          process_state: "unavailable",
          stop_reason: "none",
          observation_complete: false,
        },
      ]);
    });

    test("a failed slot release is a store fault and reports no release", async () => {
      const events = await teardown(undefined, (deps) => {
        const base = deps.env.DB;
        deps.env = {
          ...deps.env,
          DB: {
            prepare(query: string) {
              if (query.includes("DELETE FROM review_inflight")) {
                return {
                  bind: () => ({ run: async () => { throw new Error("inflight release down"); } }),
                };
              }
              return base.prepare(query);
            },
            batch: (statements: unknown[]) => base.batch(statements as never),
          } as never,
        };
      });
      expect(events).toEqual([
        {
          result: "unknown",
          retention: "no-paid-work",
          inflight_released: false,
          process_state: "unavailable",
          stop_reason: "none",
          observation_complete: false,
        },
      ]);
    });
  });

  test("degraded runtime settings store both fallbacks", async () => {
    const { deps, db, pending } = await sinkDeps();
    await seedPriorPublication(db);
    await seedOpenTarget(db);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const base = deps.env.DB;
    deps.env = {
      ...deps.env,
      DB: {
        prepare(query: string) {
          if (query.includes("review_runtime_settings")) {
            const down = async () => {
              throw new Error("settings down");
            };
            return { bind: () => ({ all: down, first: down }), all: down, first: down } as never;
          }
          return base.prepare(query);
        },
        batch: (statements: unknown[]) => base.batch(statements as never),
      } as never,
    };

    const step = await prepareAttempt(deps, makeRef(payload));
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    await Promise.allSettled(pending);

    expect(family(rowsOf(db), "consumer_settings_degraded")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ setting: "seat" }),
        expect.objectContaining({ setting: "recheck_assignment" }),
      ]),
    );
  });

  describe("degraded publication phases", () => {
    async function degradedPhase(): Promise<Array<Record<string, unknown>>> {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = "not a verdict";
      const ref = makeRef(payload);
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
      const { deps: reviewing } = await makeDeps({ db });
      await reviewAttempt(reviewing, ref, prepared);
      const { deps: collecting } = await makeDeps({ db });
      const events: Promise<unknown>[] = [];
      collecting.background = { waitUntil: (promise) => events.push(promise) };
      await collectAttempt(collecting, ref, prepared);
      await Promise.allSettled(events);
      return family(rowsOf(db), "workflow_review_degraded");
    }

    test("a confirmed degraded publication stores its own phase", async () => {
      expect(await degradedPhase()).toEqual([
        expect.objectContaining({ reason: "schema_invalid", phase: "confirmed" }),
      ]);
    });

    test("a refused degraded publication stores failed", async () => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = "not a verdict";
      h.fakeCommenter.planDegradedUpsert = async () => ({ action: "update", commentId: 7001, round: 2 });
      const ref = makeRef(payload);
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
      const { deps: reviewing } = await makeDeps({ db });
      await reviewAttempt(reviewing, ref, prepared);
      expect(
        await claimDegradedTarget(db as never, {
          scope: SCOPE,
          commentId: 7001,
          holder: "cleanup:123:7001",
          nowMs: Date.now(),
        }),
      ).not.toBeNull();
      const { deps: collecting } = await makeDeps({ db });
      const events: Promise<unknown>[] = [];
      collecting.background = { waitUntil: (promise) => events.push(promise) };
      await collectAttempt(collecting, ref, prepared);
      await Promise.allSettled(events);
      expect(family(rowsOf(db), "workflow_review_degraded")).toEqual([
        expect.objectContaining({ reason: "schema_invalid", phase: "failed" }),
      ]);
    });

    test("a failed degraded publication with a failed journal row refunds a charged attempt once", async () => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = "not a verdict";
      h.commenterState.preparedDegradedError = new PreparedSendRejected(
        "degraded target no longer shows its expected version",
      );
      const ref = makeRef(payload);
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
      const { deps: reviewing } = await makeDeps({ db });
      await reviewAttempt(reviewing, ref, prepared);
      seedChargedConsume(db, ATTEMPT_ID, 25_000);

      const { deps: collecting } = await makeDeps({ db });
      const events: Promise<unknown>[] = [];
      collecting.background = { waitUntil: (promise) => events.push(promise) };
      await collectAttempt(collecting, ref, prepared);
      await Promise.allSettled(events);

      expect(
        db.raw.prepare("SELECT phase, dispatch_state, proof_json FROM review_publications WHERE kind = 'degraded'").get(),
      ).toEqual({ phase: "failed", dispatch_state: "zero-dispatch", proof_json: null });
      expect(failureRows(db)).toEqual([
        expect.objectContaining({
          id: `${ATTEMPT_ID}:parse`,
          track_id: ATTEMPT_ID,
          stage: "parse",
          error_code: "review.output.invalid",
        }),
      ]);
      const lotId = `refund:usage-attempt:${ATTEMPT_ID}`;
      expect(
        db.raw
          .prepare(
            `SELECT workspace_id, source, granted_micros, remaining_micros, expires_at
               FROM billing_credit_lots WHERE id = ?`,
          )
          .get(lotId),
      ).toEqual({
        workspace_id: "default",
        source: "comp",
        granted_micros: 25_000,
        remaining_micros: 25_000,
        expires_at: null,
      });
      expect(
        db.raw
          .prepare(`SELECT workspace_id, lot_id, kind, amount_micros FROM billing_credit_entries WHERE id = ?`)
          .get(lotId),
      ).toEqual({
        workspace_id: "default",
        lot_id: lotId,
        kind: "grant",
        amount_micros: 25_000,
      });

      // A replay or reconciliation retry appends no second refund.
      expect(
        await refundPlatformFaultExecution(db as never, {
          attemptId: ATTEMPT_ID,
          failureCode: "review.output.invalid",
        }),
      ).toEqual({ kind: "noop", reason: "already-refunded" });
      expect(
        db.raw.prepare(`SELECT COUNT(*) AS n FROM billing_credit_entries WHERE id = ?`).get(lotId),
      ).toEqual({ n: 1 });
    });

    test("a confirmed degraded publication does not refund the charged attempt", async () => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = "not a verdict";
      const ref = makeRef(payload);
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
      const { deps: reviewing } = await makeDeps({ db });
      await reviewAttempt(reviewing, ref, prepared);
      seedChargedConsume(db, ATTEMPT_ID, 25_000);

      const { deps: collecting } = await makeDeps({ db });
      const events: Promise<unknown>[] = [];
      collecting.background = { waitUntil: (promise) => events.push(promise) };
      expect(await collectAttempt(collecting, ref, prepared)).toEqual({
        kind: "settled",
        outcome: { kind: "degraded" },
      });
      await Promise.allSettled(events);

      expect(
        db.raw.prepare("SELECT phase, proof_json IS NOT NULL AS proved FROM review_publications WHERE kind = 'degraded'").get(),
      ).toEqual({ phase: "applied", proved: 1 });
      expect(failureRows(db)).toEqual([
        expect.objectContaining({
          id: `${ATTEMPT_ID}:parse`,
          error_code: "review.output.degraded_published",
        }),
      ]);
      expect(
        db.raw
          .prepare(`SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`)
          .get(`refund:usage-attempt:${ATTEMPT_ID}`),
      ).toEqual({ n: 0 });
      expect(
        db.raw
          .prepare(
            `SELECT COUNT(*) AS n FROM billing_credit_entries
              WHERE execution_token = ? AND kind = 'grant'`,
          )
          .get(`usage-attempt:${ATTEMPT_ID}`),
      ).toEqual({ n: 0 });
    });

    test("a failed degraded path with no durable failure row does not refund", async () => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = "not a verdict";
      h.commenterState.preparedDegradedError = new PreparedSendRejected(
        "degraded target no longer shows its expected version",
      );
      const ref = makeRef(payload);
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
      const { deps: reviewing } = await makeDeps({ db });
      await reviewAttempt(reviewing, ref, prepared);
      seedChargedConsume(db, ATTEMPT_ID, 25_000);

      const { deps: collecting } = await makeDeps({ db });
      const baseStore = collecting.failureStore;
      collecting.failureStore = {
        ...baseStore,
        record: async (input: { stage?: string }) => {
          if (input.stage === "parse") throw new Error("injected: parse failure row lost");
          return baseStore.record(input as never);
        },
      } as ProcessDeps["failureStore"];
      const events: Promise<unknown>[] = [];
      collecting.background = { waitUntil: (promise) => events.push(promise) };
      expect(await collectAttempt(collecting, ref, prepared)).toEqual({
        kind: "settled",
        outcome: { kind: "degraded" },
      });
      await Promise.allSettled(events);

      expect(failureRows(db)).toHaveLength(0);
      expect(
        db.raw
          .prepare(`SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`)
          .get(`refund:usage-attempt:${ATTEMPT_ID}`),
      ).toEqual({ n: 0 });
      expect(
        db.raw
          .prepare(`SELECT COUNT(*) AS n FROM billing_credit_entries WHERE execution_token = ? AND kind = 'grant'`)
          .get(`usage-attempt:${ATTEMPT_ID}`),
      ).toEqual({ n: 0 });
    });

    test("a degraded publication with an unknown outcome does not refund", async () => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = "not a verdict";
      h.commenterState.preparedDegradedError = new PublicationAuthorityUnavailable(
        "another lane owns the degraded send",
      );
      const ref = makeRef(payload);
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
      const { deps: reviewing } = await makeDeps({ db });
      await reviewAttempt(reviewing, ref, prepared);
      seedChargedConsume(db, ATTEMPT_ID, 25_000);

      const { deps: collecting } = await makeDeps({ db });
      const events: Promise<unknown>[] = [];
      collecting.background = { waitUntil: (promise) => events.push(promise) };
      expect(await collectAttempt(collecting, ref, prepared)).toEqual({
        kind: "settled",
        outcome: { kind: "degraded" },
      });
      await Promise.allSettled(events);

      expect(
        db.raw
          .prepare(`SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`)
          .get(`refund:usage-attempt:${ATTEMPT_ID}`),
      ).toEqual({ n: 0 });
      expect(
        db.raw
          .prepare(`SELECT COUNT(*) AS n FROM billing_credit_entries WHERE execution_token = ? AND kind = 'grant'`)
          .get(`usage-attempt:${ATTEMPT_ID}`),
      ).toEqual({ n: 0 });
    });

    test("a confirmed degraded publication whose reclassify fails still clears the refund promise", async () => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = "not a verdict";
      const ref = makeRef(payload);
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
      const { deps: reviewing } = await makeDeps({ db });
      await reviewAttempt(reviewing, ref, prepared);
      seedChargedConsume(db, ATTEMPT_ID, 25_000);

      const { deps: collecting } = await makeDeps({ db });
      const baseStore = collecting.failureStore;
      collecting.failureStore = {
        ...baseStore,
        reclassify: async () => {
          throw new Error("injected: reclassify lost");
        },
      } as ProcessDeps["failureStore"];
      const events: Promise<unknown>[] = [];
      collecting.background = { waitUntil: (promise) => events.push(promise) };
      expect(await collectAttempt(collecting, ref, prepared)).toEqual({
        kind: "settled",
        outcome: { kind: "degraded" },
      });
      await Promise.allSettled(events);

      expect(failureRows(db)).toEqual([
        expect.objectContaining({
          id: `${ATTEMPT_ID}:parse`,
          error_code: "review.output.degraded_published",
          message: FAILURE_SUMMARIES["review.output.degraded_published"],
        }),
      ]);
      expect(
        db.raw
          .prepare(`SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`)
          .get(`refund:usage-attempt:${ATTEMPT_ID}`),
      ).toEqual({ n: 0 });
    });

    test("a confirmed degraded publication with both reclassify and fallback failing keeps the old wording and no refund", async () => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = "not a verdict";
      const ref = makeRef(payload);
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
      const { deps: reviewing } = await makeDeps({ db });
      await reviewAttempt(reviewing, ref, prepared);
      seedChargedConsume(db, ATTEMPT_ID, 25_000);

      const { deps: collecting } = await makeDeps({ db });
      const baseStore = collecting.failureStore;
      collecting.failureStore = {
        ...baseStore,
        reclassify: async () => {
          throw new Error("injected: reclassify lost");
        },
      } as ProcessDeps["failureStore"];
      const baseDb = collecting.env.DB as unknown as { prepare: (sql: string) => unknown };
      collecting.env.DB = new Proxy(baseDb as object, {
        get(target, prop) {
          if (prop === "prepare") {
            return (sql: string) => {
              if (sql.includes("UPDATE review_failures SET error_code")) {
                throw new Error("injected: fallback update lost");
              }
              return (target as { prepare: (sql: string) => unknown }).prepare(sql);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as never;
      const events: Promise<unknown>[] = [];
      collecting.background = { waitUntil: (promise) => events.push(promise) };
      expect(await collectAttempt(collecting, ref, prepared)).toEqual({
        kind: "settled",
        outcome: { kind: "degraded" },
      });
      await Promise.allSettled(events);

      expect(failureRows(db)).toEqual([
        expect.objectContaining({
          id: `${ATTEMPT_ID}:parse`,
          error_code: "review.output.invalid",
          message: FAILURE_SUMMARIES["review.output.invalid"],
        }),
      ]);
      expect(
        db.raw
          .prepare(`SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`)
          .get(`refund:usage-attempt:${ATTEMPT_ID}`),
      ).toEqual({ n: 0 });
    });

    test("a foreign terminal failed degraded journal settles the attempt as failed without superseding it", async () => {
      const { deps, db } = await makeDeps();
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = "not a verdict";
      const ref = makeRef(payload);
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
      const { deps: reviewing } = await makeDeps({ db });
      await reviewAttempt(reviewing, ref, prepared);
      seedChargedConsume(db, ATTEMPT_ID, 25_000);

      // The foreign degraded journal is terminal and its owner's handoff is
      // still open: staging must leave it failed instead of superseding it.
      await reserveAttemptHandoff(db as never, {
        deliveryKey: "delivery-foreign-degraded",
        attemptId: "attempt-foreign-degraded",
        payload,
        nowMs: 1_000,
        createdMs: 1_000,
        enqueuedMs: 0,
        deadlineMs: 900_000,
      });
      db.raw
        .prepare(
          `INSERT INTO review_publications
             (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
              payload_json, proof_json, attempts, recovery_state, last_error, created_ms, updated_ms)
           VALUES ('pub-foreign-degraded', ?, ?, ?, ?, ?, ?, 'degraded', 'failed', ?, NULL, 1, 'pending', 'definitive rejection before send', 1, 1)`,
        )
        .run(
          SCOPE.appId,
          SCOPE.installationId,
          SCOPE.owner,
          SCOPE.repo,
          SCOPE.prNumber,
          SHA,
          JSON.stringify({
            version: 1,
            scope: SCOPE,
            headSha: SHA,
            kind: "degraded",
            round: 1,
            targetCommentId: null,
            body: "historical degraded body",
            bodySha256: "a".repeat(64),
            artifact: null,
            lifecycle: null,
            lineIntents: [],
            admittedAttemptId: "attempt-foreign-degraded",
          }),
        );

      const { deps: collecting } = await makeDeps({ db });
      const events: Promise<unknown>[] = [];
      collecting.background = { waitUntil: (promise) => events.push(promise) };
      const collected = await collectAttempt(collecting, ref, prepared);
      await Promise.allSettled(events);

      expect(collected).toMatchObject({
        kind: "failed",
        failure: { class: "failure", phase: "collect", code: "review.internal.unclassified" },
      });
      if (collected.kind !== "failed") throw new Error("unreachable");
      expect(collected.failure.message).toContain("publication journal conflict");
      const row = db.raw
        .prepare("SELECT phase, payload_json FROM review_publications WHERE id = 'pub-foreign-degraded'")
        .get() as { phase: string; payload_json: string };
      expect(row.phase).toBe("failed");
      expect(JSON.parse(row.payload_json).body).toBe("historical degraded body");
      const refundLotId = `refund:usage-attempt:${ATTEMPT_ID}`;
      expect(
        db.raw.prepare(`SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`).get(refundLotId),
      ).toEqual({ n: 0 });

      // A failed / unknown terminal settlement writes no durable failure row, so
      // no refund may land.
      const { deps: faulting } = await makeDeps({ db });
      faulting.env = {
        ...faulting.env,
        DB: failingFailureRowBatch(faulting.env.DB as unknown as D1Like) as never,
      };
      const unsettled = await settleAttemptFailureResult(faulting, ref, collected.failure, prepared);
      expect(unsettled.outcome).toEqual({ kind: "unknown" });
      expect(
        db.raw.prepare(`SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`).get(refundLotId),
      ).toEqual({ n: 0 });

      // Once the durable terminal failure row lands, exactly one refund lands.
      const { deps: settling } = await makeDeps({ db });
      const settled = await settleAttemptFailureResult(settling, ref, collected.failure, prepared);
      expect(settled.outcome).toEqual({ kind: "ok" });
      expect(
        db.raw.prepare(`SELECT kind, amount_micros FROM billing_credit_entries WHERE id = ?`).get(refundLotId),
      ).toEqual({ kind: "grant", amount_micros: 25_000 });
      expect(
        db.raw.prepare(`SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`).get(refundLotId),
      ).toEqual({ n: 1 });
    });

    test("a settlement-owned degradation stores settlement-owned", async () => {
      const db = await createSeededTestD1();
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      h.sandbox.runnerStdout = "not a verdict";
      const claimed = await claimAttempt(db as never, {
        scope: SCOPE,
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "pull_request",
        action: "opened",
        holder: `consumer:${ATTEMPT_ID}`,
        nowMs: Date.now(),
        executionDeadlineMs: Date.now() + 600_000,
      });
      if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
      const handle: CheckHandle = { ...HANDLE, attemptId: claimed.attempt.identity.attemptId };
      const ref = makeRef(payload);
      const { deps } = await makeDeps({ db });
      deps.checks = { begin: async () => handle, terminalize: async () => {} };
      const step = await prepareAttempt(deps, ref);
      if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
      const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
      const { deps: reviewing } = await makeDeps({ db });
      await reviewAttempt(reviewing, ref, prepared);
      await reserveAttemptHandoff(db as never, {
        deliveryKey: deliveryKeyOf(payload),
        attemptId: ATTEMPT_ID,
        payload,
        nowMs: 1_000,
        createdMs: 1_000,
        enqueuedMs: 0,
        deadlineMs: ref.deadlineMs,
      });
      h.fakeCommenter.planDegradedUpsert = async () => {
        const now = Date.now();
        db.raw
          .prepare("UPDATE review_attempt_handoffs SET settling_ms = ?, settle_attempt_ms = ? WHERE attempt_id = ?")
          .run(now, now, ATTEMPT_ID);
        return { action: "update", commentId: 7001, round: 2 };
      };
      const { deps: collecting } = await makeDeps({ db });
      collecting.checks = { begin: async () => handle, terminalize: async () => {} };
      const events: Promise<unknown>[] = [];
      collecting.background = { waitUntil: (promise) => events.push(promise) };
      await collectAttempt(collecting, ref, prepared);
      await Promise.allSettled(events);
      expect(family(rowsOf(db), "workflow_review_degraded")).toEqual([
        expect.objectContaining({ reason: "settlement_started", phase: "settlement-owned" }),
      ]);
    });
  });

  test("a budget settlement stores its budget and stop-unrecorded paths", async () => {
    const { deps, db, pending } = await sinkDeps();
    const outcome = await settleAttemptFailure(
      deps,
      makeRef(makePayload()),
      {
        class: "budget",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "window spent",
        window: "runner",
        outcome: {
          kind: "budget-exhausted",
          cause: "runner-deadline",
          budgetWindow: "runner",
          limitedBy: "tier-ceiling",
          tier: "default",
          budgetMs: 233_000,
          seatsDispatched: 3,
          seatsStopped: 3,
          changedLines: 12,
        },
        sendAttemptPublicationId: null,
      },
      null,
    );
    await Promise.allSettled(pending);
    expect(outcome).toMatchObject({ kind: "budget-exhausted" });
    const paths = family(rowsOf(db), "workflow_settlement_path");
    expect(paths).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ class: "stop_unrecorded", reason: "no_check_pair" }),
        expect.objectContaining({ class: "budget_exhausted", error_code: "review.budget.runner_spent" }),
      ]),
    );
  });

  test("a launched attempt with no observed result stores the unobservable path", async () => {
    const { deps, db, pending } = await sinkDeps();
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null);
    await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now());
    const outcome = await settleAttemptFailure(
      deps,
      makeRef(makePayload()),
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: false,
        message: "no result",
        sendAttemptPublicationId: null,
      },
      null,
    );
    await Promise.allSettled(pending);
    expect(outcome).toEqual({ kind: "unknown" });
    expect(family(rowsOf(db), "workflow_settlement_path")).toEqual([
      expect.objectContaining({ class: "unobservable" }),
    ]);
  });

  test("an execution fact sorts after the observer fact that preceded it", async () => {
    await withFrozenClock(async (_clock) => {
      const attempt = "attempt-cross-sink";
      const { deps, db, pending } = await sinkDeps();
      deps.checks = { begin: async () => HANDLE, terminalize: async () => {}, settleSkipped: async () => true };
      const payload = makePayload({ attachDeliveryId: "attach-cross" });
      acquireAttemptEventClock(attempt, null);
      const observerTs = nextAttemptEventMs(attempt);
      await settleSkippedRow(deps, payload, SHA, "cross-sink", { attemptId: attempt });
      await Promise.allSettled(pending);
      const row = db.raw
        .prepare("SELECT ts_ms FROM review_attempt_events WHERE attempt_id = ?")
        .get(attempt) as { ts_ms: number };
      expect(row.ts_ms).toBeGreaterThan(observerTs);
      releaseAttemptEventClock(attempt);
    });
  });
});

describe("the review-attempt log · classifications and publish paths", () => {
  function family(rows: Array<Record<string, unknown>>, event: string): Array<Record<string, unknown>> {
    return rows.filter((row) => row.event === event).map((row) => row.data as Record<string, unknown>);
  }

  function rowsOf(db: Awaited<ReturnType<typeof createSeededTestD1>>): Array<Record<string, unknown>> {
    const rows = db.raw
      .prepare("SELECT event, data_json FROM review_attempt_events WHERE attempt_id = ? ORDER BY id")
      .all(ATTEMPT_ID) as Array<{ event: string; data_json: string }>;
    return rows.map((row) => ({ event: row.event, data: JSON.parse(row.data_json) as Record<string, unknown> }));
  }

  async function prepareWith(
    setup: (deps: ProcessDeps, db: Awaited<ReturnType<typeof createSeededTestD1>>) => Promise<void> | void,
    mutateSandbox: () => void = () => {},
    refPatch: { checkClaimSha?: string | null } = {},
  ): Promise<Array<Record<string, unknown>>> {
    const { deps, db } = await makeDeps();
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    mutateSandbox();
    await setup(deps, db);
    await prepareAttempt(deps, { ...makeRef(payload), ...refPatch });
    await Promise.allSettled(pending);
    return rowsOf(db);
  }

  test("a claimed Check on another head stores check_superseded", async () => {
    const claimedHead = "b".repeat(40);
    const rows = await prepareWith(
      (deps) => {
        deps.checks = {
          begin: async () => ({ ...HANDLE, headSha: claimedHead }),
          terminalize: async () => {},
          abandonTerminalize: async () => true,
        };
      },
      () => {},
      { checkClaimSha: SHA },
    );
    expect(family(rows, "workflow_review_classified")).toEqual([
      expect.objectContaining({
        class: "check_superseded",
        claimed_head_sha: claimedHead,
        checked_out_head_sha: SHA,
      }),
    ]);
  });

  test("an empty diff stores no_diff", async () => {
    const rows = await prepareWith(() => {}, () => {
      h.sandbox.diffReadStdout = "\n0\n";
      h.sandbox.numstatStdout = "";
      h.sandbox.numstatExitCode = 1;
    });
    expect(family(rows, "workflow_review_classified")).toEqual([
      expect.objectContaining({ class: "no_diff", checked_out_head_sha: SHA }),
    ]);
  });

  test("an empty increment stores no_increment", async () => {
    const rows = await prepareWith(
      (deps) => {
        deps.findIncrementBase = async () => "d".repeat(40);
      },
      () => {
        h.sandbox.compareStatus = "ahead";
        h.sandbox.compareMerges = 0;
        h.sandbox.incrementDiffStdout = "";
        h.sandbox.numstatStdout = "";
      },
    );
    expect(family(rows, "workflow_review_classified")).toEqual([
      expect.objectContaining({ class: "no_increment", checked_out_head_sha: SHA }),
    ]);
  });

  test("a staged journal for the checked-out head stores publication_exists", async () => {
    const { PRIOR_SHA } = await import("../helpers/consumer-fixtures");
    const rows = await prepareWith(
      async (_deps, db) => {
        // A handoff-phase journal row for the head the checkout proves.
        db.raw
          .prepare(
            `INSERT INTO review_publications
               (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
                payload_json, created_ms, updated_ms, recovery_state)
             VALUES ('publication-exists', ?, 123, 'acme', 'widgets', 42, ?, 'review', 'confirmed', '{}', 1000, 1000, 'pending')`,
          )
          .run(TEST_APP_ID, PRIOR_SHA);
      },
      () => {
        h.sandbox.resolvedSha = PRIOR_SHA;
      },
    );
    expect(family(rows, "workflow_review_classified")).toEqual([
      expect.objectContaining({ class: "publication_exists" }),
    ]);
  });

  describe("explicit publication retrigger (§7.1)", () => {
    type Seeded = TestD1;
    /** A parked publication (the retrigger's only admitted shape) for this scope/head. */
    function seedPublication(
      db: Seeded,
      fields: {
        phase?: string;
        recoveryState?: string;
        action?: string;
        reason?: string | null;
        actionGeneration?: number;
        triggerNextMs?: number | null;
        attempts?: number;
      } = {},
    ): void {
      db.raw
        .prepare(
          `INSERT INTO review_publications
             (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
              payload_json, created_ms, updated_ms, recovery_state, recovery_action,
              action_reason, action_generation, trigger_next_ms, attempts, last_error)
           VALUES ('pub-trigger', ?, 123, 'acme', 'widgets', 42, ?, 'review', ?,
                   '{}', 1000, 1000, ?, ?, ?, ?, ?, 2, 'boom')`,
        )
        .run(
          TEST_APP_ID,
          SHA,
          fields.phase ?? "confirmed",
          fields.recoveryState ?? "local-error",
          fields.action ?? "blocked",
          fields.reason === undefined ? "legacy-exhausted" : fields.reason,
          fields.actionGeneration ?? 1,
          fields.triggerNextMs ?? null,
        );
    }

    function wireRealChecks(deps: ProcessDeps, target: Seeded): void {
      const octokit = {
        rest: {
          checks: {
            create: async (params: { name: string; head_sha: string; external_id: string }) => ({
              data: {
                id: 7200,
                name: params.name,
                head_sha: params.head_sha,
                external_id: params.external_id,
                status: "queued",
                conclusion: null,
                app: { id: 424242 },
              },
            }),
            update: async () => ({ data: { id: 7200 } }),
            get: async () => ({ data: { id: 7200 } }),
            listForRef: async () => ({ data: { total_count: 0, check_runs: [] } }),
          },
        },
      };
      const adapter = createChecksAdapter({
        db: target as never,
        nowMs: () => Date.now(),
        getOctokit: async () => octokit as never,
      });
      deps.checks = createCheckLifecycle({
        db: target as never,
        nowMs: () => Date.now(),
        getAdapter: () => adapter,
        getCheckGate: async () => null,
      });
    }

    function publicationState(db: Seeded): {
      recovery_state: string;
      recovery_action: string;
      trigger_action_armed: number;
      trigger_max_attempts: number | null;
      trigger_attempts: number;
      action_reason: string | null;
      attempts: number;
      trigger_next_ms: number | null;
    } {
      return db.raw
        .prepare(
          `SELECT recovery_state, recovery_action, trigger_action_armed, trigger_max_attempts,
                  trigger_attempts, action_reason, attempts, trigger_next_ms
             FROM review_publications WHERE id = 'pub-trigger'`,
        )
        .get() as never;
    }

    function auditRow(
      db: Seeded,
      triggerId = "comment:9001",
    ):
      | {
          outcome: string;
          reason: string | null;
          prior_action: string | null;
          prior_reason: string | null;
          action_generation: number;
          next_ms: number | null;
        }
      | undefined {
      return db.raw
        .prepare(
          `SELECT outcome, reason, prior_action, prior_reason, action_generation, next_ms
             FROM review_publication_trigger_actions
            WHERE publication_id = 'pub-trigger' AND trigger_id = ?`,
        )
        .get(triggerId) as never;
    }

    async function runTrigger(
      payloadPatch: Partial<ReviewJobPayload>,
      seed: (db: Seeded) => void,
      wire: (deps: ProcessDeps, db: Seeded) => void = () => {},
    ): Promise<{ db: Seeded; rows: Array<Record<string, unknown>> }> {
      const { deps, db } = await makeDeps();
      const pending: Promise<unknown>[] = [];
      deps.background = { waitUntil: (promise) => pending.push(promise) };
      const payload = makePayload({
        triggered_by: "issue_comment",
        comment_id: 9001,
        head_sha: null,
        ...payloadPatch,
      });
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      seed(db);
      wire(deps, db);
      await prepareAttempt(deps, makeRef(payload));
      await Promise.allSettled(pending);
      return { db, rows: rowsOf(db) };
    }

    test("re-arms the parked publication with the operator budget and no paid review", async () => {
      const { db, rows } = await runTrigger({}, seedPublication);
      expect(auditRow(db)).toMatchObject({
        outcome: "armed",
        prior_action: "blocked",
        prior_reason: "legacy-exhausted",
      });
      const state = publicationState(db);
      expect(state).toMatchObject({
        recovery_state: "pending",
        recovery_action: "discovering",
        trigger_action_armed: 1,
        trigger_max_attempts: 2,
        trigger_attempts: 0,
        action_reason: "legacy-exhausted",
        attempts: 2,
      });
      expect(state.trigger_next_ms).toBeGreaterThan(0);
      expect(db.raw.prepare("SELECT COUNT(*) AS c FROM reviews").get()).toEqual({ c: 0 });
      expect(family(rows, "workflow_usage_applied")).toEqual([]);
      expect(family(rows, "workflow_review_classified")).toContainEqual(
        expect.objectContaining({ class: "trigger_rearmed" }),
      );
    });

    test("coalesces with an action that already owns the row", async () => {
      const { db, rows } = await runTrigger({}, (target) =>
        seedPublication(target, { phase: "sending", recoveryState: "pending", action: "discovering" }),
      );
      expect(auditRow(db)).toMatchObject({ outcome: "coalesced", prior_action: "discovering" });
      expect(publicationState(db)).toMatchObject({
        recovery_state: "pending",
        recovery_action: "discovering",
        trigger_action_armed: 0,
      });
      expect(family(rows, "workflow_review_classified")).toContainEqual(
        expect.objectContaining({ class: "trigger_coalesced" }),
      );
    });

    test("defers visibly inside the publication cooldown window", async () => {
      const until = Date.now() + 600_000;
      const { db, rows } = await runTrigger({}, (target) =>
        seedPublication(target, { triggerNextMs: until }),
      );
      expect(auditRow(db)).toMatchObject({ outcome: "deferred", reason: "cooldown", next_ms: until });
      expect(publicationState(db).recovery_state).toBe("local-error");
      expect(family(rows, "workflow_review_classified")).toContainEqual(
        expect.objectContaining({ class: "trigger_deferred" }),
      );
    });

    test("refuses a suspended publication instead of silently accepting", async () => {
      const { db, rows } = await runTrigger({}, (target) =>
        seedPublication(target, { recoveryState: "suspended" }),
      );
      expect(auditRow(db)).toMatchObject({ outcome: "refused", reason: "suspended" });
      expect(publicationState(db).recovery_state).toBe("suspended");
      expect(family(rows, "workflow_review_classified")).toContainEqual(
        expect.objectContaining({ class: "trigger_refused" }),
      );
    });

    test("an automatic delivery never spends the trigger budget", async () => {
      const { db, rows } = await runTrigger(
        { triggered_by: "pull_request", comment_id: undefined, head_sha: SHA },
        seedPublication,
      );
      expect(auditRow(db)).toBeNull();
      expect(publicationState(db)).toMatchObject({
        recovery_state: "local-error",
        recovery_action: "blocked",
        trigger_action_armed: 0,
      });
      expect(
        db.raw.prepare("SELECT COUNT(*) AS c FROM review_publication_trigger_actions").get(),
      ).toEqual({ c: 0 });
      expect(family(rows, "workflow_review_classified")).toEqual([
        expect.objectContaining({ class: "publication_exists" }),
      ]);
    });

    test("an active action outranks the cooldown: the second mention coalesces", async () => {
      const until = Date.now() + 600_000;
      const { db, rows } = await runTrigger({}, (target) =>
        seedPublication(target, {
          phase: "sending",
          recoveryState: "pending",
          action: "discovering",
          triggerNextMs: until,
        }),
      );
      expect(auditRow(db)).toMatchObject({ outcome: "coalesced", prior_action: "discovering" });
      expect(publicationState(db)).toMatchObject({
        recovery_state: "pending",
        recovery_action: "discovering",
        trigger_next_ms: until,
      });
      expect(family(rows, "workflow_review_classified")).toContainEqual(
        expect.objectContaining({ class: "trigger_coalesced" }),
      );
    });

    test("a null-head mention begins a real Check at the checked-out head and links the publication", async () => {
      const { createCheckLifecycle, createChecksAdapter } = await import("../../src/pipeline/checks");
      const created: Array<{ head_sha: string; external_id: string }> = [];
      const { db } = await runTrigger({}, seedPublication, (deps, target) => {
        // The REAL adapter, end to end: claim -> create -> attach -> fence.
        const octokit = {
          rest: {
            checks: {
              create: async (params: { name: string; head_sha: string; external_id: string }) => {
                created.push({ head_sha: params.head_sha, external_id: params.external_id });
                return {
                  data: {
                    id: 7001,
                    name: params.name,
                    head_sha: params.head_sha,
                    external_id: params.external_id,
                    status: "queued",
                    conclusion: null,
                    app: { id: 424242 },
                  },
                };
              },
              update: async () => ({ data: { id: 7001 } }),
              get: async () => ({ data: { id: 7001 } }),
              listForRef: async () => ({ data: { total_count: 0, check_runs: [] } }),
            },
          },
        };
        const adapter = createChecksAdapter({
          db: target as never,
          nowMs: () => Date.now(),
          getOctokit: async () => octokit as never,
        });
        deps.checks = createCheckLifecycle({
          db: target as never,
          nowMs: () => Date.now(),
          getAdapter: () => adapter,
          getCheckGate: async () => null,
        });
      });
      expect(created).toHaveLength(1);
      expect(created[0]!.head_sha).toBe(SHA);
      const check = db.raw
        .prepare(
          `SELECT head_sha, publication_id, holder, lease_until_ms, create_state, check_run_id
             FROM review_checks ORDER BY created_ms DESC, id DESC LIMIT 1`,
        )
        .get() as {
        head_sha: string;
        publication_id: string | null;
        holder: string | null;
        lease_until_ms: number | null;
        create_state: string;
        check_run_id: number | null;
      };
      expect(check.head_sha).toBe(SHA);
      expect(check.create_state).toBe("known");
      expect(check.check_run_id).toBe(7001);
      expect(check.publication_id).toBe("pub-trigger");
      expect(check.holder).toBeNull();
      expect(check.lease_until_ms).toBeNull();
      expect(db.raw.prepare("SELECT COUNT(*) AS c FROM check_recovery_owed").get()).toEqual({ c: 0 });
    });

    test("a Check rerequest re-arms the same publication under its stable run identity", async () => {
      const { createCheckLifecycle, createChecksAdapter } = await import("../../src/pipeline/checks");
      const created: Array<{ head_sha: string; external_id: string }> = [];
      const { db, rows } = await runTrigger(
        {
          triggered_by: "check_run",
          action: "rerequested",
          comment_id: undefined,
          rerun_check_run_id: 7001,
          head_sha: null,
        },
        seedPublication,
        (deps, target) => {
          const octokit = {
            rest: {
              checks: {
                create: async (params: { name: string; head_sha: string; external_id: string }) => {
                  created.push({ head_sha: params.head_sha, external_id: params.external_id });
                  return {
                    data: {
                      id: 7002,
                      name: params.name,
                      head_sha: params.head_sha,
                      external_id: params.external_id,
                      status: "queued",
                      conclusion: null,
                      app: { id: 424242 },
                    },
                  };
                },
                update: async () => ({ data: { id: 7002 } }),
                get: async () => ({ data: { id: 7002 } }),
                listForRef: async () => ({ data: { total_count: 0, check_runs: [] } }),
              },
            },
          };
          const adapter = createChecksAdapter({
            db: target as never,
            nowMs: () => Date.now(),
            getOctokit: async () => octokit as never,
          });
          deps.checks = createCheckLifecycle({
            db: target as never,
            nowMs: () => Date.now(),
            getAdapter: () => adapter,
            getCheckGate: async () => null,
          });
        },
      );
      // The rerequested run is the trigger identity: redelivery arms once.
      expect(auditRow(db, "rerun:7001")).toMatchObject({ outcome: "armed", prior_action: "blocked" });
      expect(publicationState(db)).toMatchObject({
        recovery_state: "pending",
        recovery_action: "discovering",
        trigger_action_armed: 1,
      });
      expect(db.raw.prepare("SELECT COUNT(*) AS c FROM reviews").get()).toEqual({ c: 0 });
      expect(family(rows, "workflow_usage_applied")).toEqual([]);
      expect(family(rows, "workflow_review_classified")).toContainEqual(
        expect.objectContaining({ class: "trigger_rearmed" }),
      );
      // The rerequest keeps its own Check generation rule: one NEW run, keyed
      // by the rerequested run id, linked to the exact publication.
      expect(created).toHaveLength(1);
      const check = db.raw
        .prepare(
          `SELECT action, attempt_key, publication_id FROM review_checks
            ORDER BY created_ms DESC, id DESC LIMIT 1`,
        )
        .get() as { action: string; attempt_key: string; publication_id: string | null };
      expect(check.action).toBe("rerequested");
      expect(check.attempt_key).toContain("#rerun:7001");
      expect(check.publication_id).toBe("pub-trigger");
      expect(db.raw.prepare("SELECT COUNT(*) AS c FROM check_recovery_owed").get()).toEqual({ c: 0 });
    });

    test("a throwing Check link leaves the exact trigger debt instead of a log line", async () => {
      const { db } = await runTrigger({}, seedPublication, (deps) => {
        const base = deps.env.DB;
        deps.env.DB = {
          prepare(sql: string) {
            if (sql.includes("UPDATE review_checks") && sql.includes("publication_id = COALESCE")) {
              throw new Error("link store down");
            }
            return base.prepare(sql);
          },
          batch: (statements: never) => base.batch(statements),
        } as never;
        deps.checks = {
          begin: async () => HANDLE,
          terminalize: async () => {},
          abandonTerminalize: async () => true,
        };
      });
      const debt = db.raw
        .prepare(
          `SELECT cause, create_state, check_attempt_id, publication_id, head_sha, alert
             FROM check_recovery_owed WHERE trigger_id = 'comment:9001'`,
        )
        .get() as {
        cause: string;
        create_state: string;
        check_attempt_id: string | null;
        publication_id: string | null;
        head_sha: string | null;
        alert: string;
      };
      expect(debt).toMatchObject({
        cause: "link-failed",
        create_state: "known",
        check_attempt_id: ATTEMPT_ID,
        publication_id: "pub-trigger",
        head_sha: SHA,
      });
      expect(debt.alert).toContain("handoff write faulted");
      // The re-arm still committed; only the Check link needs replay.
      expect(publicationState(db)).toMatchObject({
        recovery_state: "pending",
        recovery_action: "discovering",
        trigger_action_armed: 1,
      });
    });

    test("a re-arm and a link fault are persisted as separate debts, action first", async () => {
      const { db } = await runTrigger({}, seedPublication, (deps) => {
        const base = deps.env.DB;
        deps.env.DB = {
          prepare(sql: string) {
            if (sql.includes("review_publication_trigger_actions")) throw new Error("audit store down");
            if (sql.includes("UPDATE review_checks") && sql.includes("publication_id = COALESCE")) {
              throw new Error("link store down");
            }
            return base.prepare(sql);
          },
          batch: (statements: never) => base.batch(statements),
        } as never;
        deps.checks = {
          begin: async () => HANDLE,
          terminalize: async () => {},
          abandonTerminalize: async () => true,
        };
      });
      const debts = db.raw
        .prepare(
          `SELECT trigger_id, cause, create_state, check_attempt_id, publication_id, head_sha
             FROM check_recovery_owed ORDER BY trigger_id`,
        )
        .all() as Array<Record<string, unknown>>;
      expect(debts).toEqual([
        {
          trigger_id: "comment:9001",
          cause: "store-fault",
          create_state: "known",
          check_attempt_id: ATTEMPT_ID,
          publication_id: "pub-trigger",
          head_sha: SHA,
        },
        {
          trigger_id: "comment:9001:link",
          cause: "link-failed",
          create_state: "known",
          check_attempt_id: ATTEMPT_ID,
          publication_id: "pub-trigger",
          head_sha: SHA,
        },
      ]);
    });

    test("a re-arm store fault leaves durable debt instead of a silent ACK (no handle)", async () => {
      const { db, rows } = await runTrigger({}, seedPublication, (deps) => {
        const base = deps.env.DB;
        deps.env.DB = {
          prepare(sql: string) {
            if (sql.includes("review_publication_trigger_actions")) throw new Error("audit read failed");
            return base.prepare(sql);
          },
          batch: (statements: never) => base.batch(statements),
        } as never;
      });
      const debt = db.raw
        .prepare(
          `SELECT cause, create_state, check_attempt_id, alert FROM check_recovery_owed
            WHERE publication_id = 'pub-trigger' AND trigger_id = 'comment:9001'`,
        )
        .get() as { cause: string; create_state: string; check_attempt_id: string | null; alert: string };
      expect(debt.cause).toBe("store-fault");
      expect(debt.create_state).toBe("not-sent");
      expect(debt.check_attempt_id).toBeNull();
      expect(debt.alert).toContain("did not commit");
      expect(family(rows, "workflow_review_classified")).toContainEqual(
        expect.objectContaining({ class: "trigger_refused" }),
      );
      expect(publicationState(db).recovery_state).toBe("local-error");
    });

    test("a re-arm store fault with a live handle fails the Check and records the exact id", async () => {
      const abandoned: string[] = [];
      const { db, rows } = await runTrigger(
        {},
        seedPublication,
        (deps) => {
          const base = deps.env.DB;
          deps.env.DB = {
            prepare(sql: string) {
              if (sql.includes("review_publication_trigger_actions")) throw new Error("audit read failed");
              return base.prepare(sql);
            },
            batch: (statements: never) => base.batch(statements),
          } as never;
          deps.checks = {
            begin: async () => HANDLE,
            terminalize: async () => {},
            abandonTerminalize: async (input: { reason: string }) => {
              abandoned.push(input.reason);
              return true;
            },
          };
        },
      );
      const debt = db.raw
        .prepare(
          `SELECT cause, create_state, check_attempt_id FROM check_recovery_owed
            WHERE publication_id = 'pub-trigger' AND trigger_id = 'comment:9001'`,
        )
        .get() as { cause: string; create_state: string; check_attempt_id: string | null };
      expect(debt).toEqual({ cause: "store-fault", create_state: "known", check_attempt_id: ATTEMPT_ID });
      expect(abandoned).toHaveLength(1);
      expect(abandoned[0]).toContain("could not be armed");
      expect(family(rows, "workflow_review_classified")).toContainEqual(
        expect.objectContaining({ class: "trigger_refused" }),
      );
    });

    test("an applied publication with proof links the Check and never re-arms", async () => {
      const { db, rows } = await runTrigger(
        {},
        (target) => {
          seedPublication(target, { phase: "applied" });
          target.raw
            .prepare(
              "UPDATE review_publications SET proof_json = ?, recovery_state = 'done' WHERE id = 'pub-trigger'",
            )
            .run(JSON.stringify({ publicationId: "pub-trigger" }));
        },
      );
      expect(auditRow(db)).toBeNull();
      expect(publicationState(db).recovery_state).toBe("done");
      // Applied is an answer for the publication, not for this trigger: with no
      // Check of its own the request still owes one, durably.
      expect(
        db.raw
          .prepare(
            `SELECT cause, resolved_ms FROM check_recovery_owed
              WHERE publication_id = 'pub-trigger' AND trigger_id = 'comment:9001'`,
          )
          .get(),
      ).toEqual({ cause: "create-failed", resolved_ms: null });
      expect(family(rows, "workflow_review_classified")).toEqual([
        expect.objectContaining({ class: "publication_exists" }),
      ]);
    });

    test("an explicit trigger that never resolves a head settles with open operator-visible debt", async () => {
      const { deps, db } = await makeDeps();
      // A watermark exists at settlement time; it is NOT the trigger's identity.
      db.raw
        .prepare(
          `INSERT INTO pull_requests (id, app_id, owner, repo, pr_number, state, head_sha)
           VALUES ('pr-9100', ?, ?, ?, ?, 'open', ?)`,
        )
        .run(TEST_APP_ID, TEST_OWNER, TEST_REPO, TEST_PR_NUMBER, SHA);
      const payload = makePayload({
        triggered_by: "issue_comment",
        comment_id: 9100,
        head_sha: null,
      });
      const outcome = await settleAttemptFailure(
        deps,
        makeRef(payload),
        {
          class: "config-unresolved",
          phase: "prepare",
          stage: "pipeline",
          headSha: null,
          runnerReturned: false,
          message: "per-App config incomplete: sent with sk-live-credential-123",
        },
        null,
      );
      expect(outcome.kind).toBe("ok");
      const debt = db.raw
        .prepare(
          `SELECT publication_id, head_sha, app_id, owner, repo, pr_number, trigger_id, cause, alert
             FROM check_recovery_owed`,
        )
        .get() as {
        publication_id: string | null;
        head_sha: string | null;
        app_id: string;
        owner: string;
        repo: string;
        pr_number: number;
        trigger_id: string;
        cause: string;
        alert: string;
      };
      expect(debt.head_sha).toBeNull();
      expect(debt).toMatchObject({
        publication_id: null,
        app_id: TEST_APP_ID,
        owner: TEST_OWNER,
        repo: TEST_REPO,
        pr_number: TEST_PR_NUMBER,
        trigger_id: "comment:9100",
        cause: "head-unresolved",
      });
      expect(debt.alert).toContain("resolved no head");
      // Credential regression: the alert carries fixed wording, never the raw
      // failure message (which may embed a secret).
      expect(debt.alert).not.toContain("sk-live-credential-123");
      expect(db.raw.prepare("SELECT COUNT(*) AS c FROM review_checks").get()).toEqual({ c: 0 });
    });

    test("a failed unresolved-head debt write is not marked settled", async () => {
      const { deps, db } = await makeDeps();
      const base = deps.env.DB;
      deps.env.DB = {
        prepare(sql: string) {
          if (sql.includes("INSERT INTO check_recovery_owed")) throw new Error("owed store down");
          return base.prepare(sql);
        },
        batch: (statements: never) => base.batch(statements),
      } as never;
      const payload = makePayload({
        triggered_by: "issue_comment",
        comment_id: 9101,
        head_sha: null,
      });
      await expect(
        settleAttemptFailure(
          deps,
          makeRef(payload),
          {
            class: "config-unresolved",
            phase: "prepare",
            stage: "pipeline",
            headSha: null,
            runnerReturned: false,
            message: "per-App config incomplete",
          },
          null,
        ),
      ).rejects.toThrow("owed store down");
      expect(db.raw.prepare("SELECT COUNT(*) AS c FROM check_recovery_owed").get()).toEqual({ c: 0 });
    });

    test("a debt read fault before re-arm is retried, never a silent handoff", async () => {
      const { deps, db } = await makeDeps();
      const payload = makePayload({
        triggered_by: "issue_comment",
        comment_id: 9400,
        head_sha: null,
      });
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      db.raw
        .prepare(
          `INSERT INTO review_publications
             (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
              payload_json, created_ms, updated_ms, recovery_state, recovery_action)
           VALUES ('pub-readfault', ?, 123, 'acme', 'widgets', 42, ?, 'review', 'confirmed',
                   '{}', 1000, 1000, 'local-error', 'blocked')`,
        )
        .run(TEST_APP_ID, SHA);
      const base = deps.env.DB;
      deps.env.DB = {
        prepare(sql: string) {
          if (sql.includes("FROM check_recovery_owed")) throw new Error("owed read down");
          return base.prepare(sql);
        },
        batch: (statements: never) => base.batch(statements),
      } as never;
      await expect(prepareAttempt(deps, makeRef(payload))).rejects.toThrow("owed read down");
      expect(
        db.raw.prepare("SELECT COUNT(*) AS c FROM review_publication_trigger_actions").get(),
      ).toEqual({ c: 0 });
      expect(db.raw.prepare("SELECT COUNT(*) AS c FROM check_recovery_owed").get()).toEqual({ c: 0 });
    });

    test("an unknown-head debt is upgraded only by a reliable re-delivery at its exact publication", async () => {
      const { db } = await runTrigger(
        { head_sha: SHA },
        (target) => {
          seedPublication(target);
          target.raw
            .prepare(
              `INSERT INTO check_recovery_owed
                 (id, publication_id, trigger_id, app_id, installation_id, owner, repo, pr_number,
                  head_sha, triggered_by, action, cause, create_state, check_attempt_id, alert,
                  attempts, next_attempt_ms, created_ms, updated_ms)
               VALUES (?, NULL, 'comment:9001', ?, 123, 'acme', 'widgets', 42, NULL,
                       'issue_comment', 'opened', 'head-unresolved', 'not-sent', NULL, 'no head', 0, 1, 1, 1)`,
            )
            .run(`${TEST_APP_ID}:comment:9001`, TEST_APP_ID);
          // A watermark moved after the trigger is never used as the target.
          target.raw
            .prepare(
              `INSERT INTO pull_requests (id, app_id, owner, repo, pr_number, state, head_sha)
               VALUES ('pr-moved', ?, 'acme', 'widgets', 42, 'open', ?)`,
            )
            .run(TEST_APP_ID, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
        },
        (deps, target) => wireRealChecks(deps, target),
      );
      expect(
        db.raw
          .prepare(
            `SELECT publication_id, head_sha, resolved_ms FROM check_recovery_owed
              WHERE trigger_id = 'comment:9001'`,
          )
          .get(),
      ).toEqual({ publication_id: "pub-trigger", head_sha: SHA, resolved_ms: expect.any(Number) });
    });

    test("an unknown-head debt is not re-armed or settled from the checkout alone", async () => {
      const { db } = await runTrigger({}, (target) => {
        seedPublication(target);
        target.raw
          .prepare(
            `INSERT INTO check_recovery_owed
               (id, publication_id, trigger_id, app_id, installation_id, owner, repo, pr_number,
                head_sha, triggered_by, action, cause, create_state, check_attempt_id, alert,
                attempts, next_attempt_ms, created_ms, updated_ms)
             VALUES (?, NULL, 'comment:9001', ?, 123, 'acme', 'widgets', 42, NULL,
                     'issue_comment', 'opened', 'head-unresolved', 'not-sent', NULL, 'no head', 0, 1, 1, 1)`,
          )
          .run(`${TEST_APP_ID}:comment:9001`, TEST_APP_ID);
        // A later watermark is explicitly NOT a reliable trigger identity.
        target.raw
          .prepare(
            `INSERT INTO pull_requests (id, app_id, owner, repo, pr_number, state, head_sha)
             VALUES ('pr-moved', ?, 'acme', 'widgets', 42, 'open', ?)`,
          )
          .run(TEST_APP_ID, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
      });
      expect(
        db.raw
          .prepare("SELECT COUNT(*) AS c FROM review_publication_trigger_actions")
          .get(),
      ).toEqual({ c: 0 });
      expect(
        db.raw
          .prepare(
            `SELECT publication_id, head_sha, resolved_ms FROM check_recovery_owed
              WHERE trigger_id = 'comment:9001'`,
          )
          .get(),
      ).toEqual({ publication_id: null, head_sha: null, resolved_ms: null });
    });

    test("a re-delivery whose head disagrees with the recorded debt never resolves it", async () => {
      const otherHead = "cccccccccccccccccccccccccccccccccccccccc";
      const { db } = await runTrigger(
        {},
        (target) => {
          seedPublication(target);
          target.raw
            .prepare(
              `INSERT INTO check_recovery_owed
                 (id, publication_id, trigger_id, app_id, installation_id, owner, repo, pr_number,
                  head_sha, triggered_by, action, cause, create_state, check_attempt_id, alert,
                  attempts, next_attempt_ms, created_ms, updated_ms)
               VALUES (?, NULL, 'comment:9001', ?, 123, 'acme', 'widgets', 42, ?,
                       'issue_comment', 'opened', 'head-unresolved', 'not-sent', NULL, 'no head', 0, 1, 1, 1)`,
            )
            .run(`${TEST_APP_ID}:comment:9001`, TEST_APP_ID, otherHead);
        },
        (deps, target) => wireRealChecks(deps, target),
      );
      expect(
        db.raw
          .prepare(
            `SELECT publication_id, head_sha, resolved_ms FROM check_recovery_owed
              WHERE trigger_id = 'comment:9001'`,
          )
          .get(),
      ).toEqual({ publication_id: null, head_sha: otherHead, resolved_ms: null });
      expect(
        db.raw.prepare("SELECT COUNT(*) AS c FROM review_publication_trigger_actions").get(),
      ).toEqual({ c: 0 });
    });

    test("a redelivered trigger replays its stored armed outcome once", async () => {
      const { deps, db } = await makeDeps();
      seedPublication(db);
      const payload = makePayload({ triggered_by: "issue_comment", comment_id: 9001, head_sha: null });
      const first = await rearmPublicationForTrigger(deps, payload, SCOPE, "pub-trigger");
      const second = await rearmPublicationForTrigger(deps, payload, SCOPE, "pub-trigger");
      expect(first).toEqual({ kind: "armed", generation: 2 });
      expect(second).toEqual(first);
      expect(
        db.raw.prepare("SELECT COUNT(*) AS c FROM review_publication_trigger_actions").get(),
      ).toEqual({ c: 1 });
    });
  });

  test("an unknown-class settlement stores the unresolved path", async () => {
    const { deps, db } = await makeDeps();
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const outcome = await settleAttemptFailure(
      deps,
      makeRef(makePayload()),
      {
        class: "unknown",
        phase: "review",
        stage: "sandbox",
        headSha: SHA,
        runnerReturned: false,
        message: "the container never answered",
        containerStateUnknown: false,
        code: "review.container.lost_before_paid",
      },
      null,
    );
    await Promise.allSettled(pending);
    expect(outcome).toEqual({ kind: "unknown" });
    expect(family(rowsOf(db), "workflow_settlement_path")).toEqual([
      expect.objectContaining({ class: "unresolved" }),
    ]);
  });

  async function publishPrepared(
    mutate: () => void,
  ): Promise<{ rows: Array<Record<string, unknown>>; outcome: unknown }> {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const { deps: reviewing } = await makeDeps({ db });
    await reviewAttempt(reviewing, ref, prepared);
    const { deps: collecting } = await makeDeps({ db });
    const collected = await collectAttempt(collecting, ref, prepared);
    if (collected.kind !== "collected") throw new Error(`collect did not hand off: ${collected.kind}`);
    mutate();
    const { deps: publishing } = await makeDeps({ db });
    const pending: Promise<unknown>[] = [];
    publishing.background = { waitUntil: (promise) => pending.push(promise) };
    const outcome = await publishAttempt(publishing, ref, collected.collected.publicationId);
    await Promise.allSettled(pending);
    return { rows: rowsOf(db), outcome };
  }

  test("a publication the authority lane holds stores handed_to_recovery", async () => {
    const { rows, outcome } = await publishPrepared(() => {
      h.commenterState.preparedReviewError = new PublicationAuthorityUnavailable("another lane owns the action");
    });
    expect(outcome).toMatchObject({ outcome: { kind: "ok" } });
    expect(family(rows, "workflow_publication_recorded")).toEqual(
      expect.arrayContaining([expect.objectContaining({ surface: "overall", outcome: "handed_to_recovery" })]),
    );
  });

  test("a failed degraded cleanup stores cleanup_failed", async () => {
    const { rows, outcome } = await publishPrepared(() => {
      h.commenterState.deleteDegradedError = new Error("cleanup store down");
    });
    expect(outcome).toMatchObject({ outcome: { kind: "ok" } });
    expect(family(rows, "workflow_publication_recorded")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ surface: "degraded_cleanup", outcome: "cleanup_failed" }),
      ]),
    );
  });
});

describe("the review-attempt log · declined capture metadata", () => {
  test("a base-ref decline stores the capture's own step and reason", async () => {
    const { deps, db } = await makeDeps();
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.diffExitCode = 1;
    h.sandbox.diffStderr = "gh: HTTP 406 too_large";
    h.sandbox.baseRefExitCode = 1;

    await prepareAttempt(deps, makeRef(payload)).catch(() => undefined);
    await Promise.allSettled(pending);

    const events = (
      db.raw.prepare("SELECT data_json FROM review_attempt_events WHERE event = 'workflow_input_capture'").all() as Array<{
        data_json: string;
      }>
    ).map((row) => JSON.parse(row.data_json) as Record<string, unknown>);
    expect(events).toEqual([
      expect.objectContaining({ input: "diff", fallback: "declined", step: "base ref", reason: "base-ref-empty" }),
    ]);
  });

  test("a fetch decline stores its own step and reason", async () => {
    const { deps, db } = await makeDeps();
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.diffExitCode = 1;
    h.sandbox.diffStderr = "gh: HTTP 406 too_large";
    h.sandbox.fetchExitCode = 1;

    await prepareAttempt(deps, makeRef(payload)).catch(() => undefined);
    await Promise.allSettled(pending);

    const events = (
      db.raw.prepare("SELECT data_json FROM review_attempt_events WHERE event = 'workflow_input_capture'").all() as Array<{
        data_json: string;
      }>
    ).map((row) => JSON.parse(row.data_json) as Record<string, unknown>);
    expect(events).toEqual([
      expect.objectContaining({ input: "diff", fallback: "declined", step: "fetch", reason: "fetch-exit" }),
    ]);
  });
});

describe("the review-attempt log · fix 2 regressions", () => {
  type MatrixRow = { event: string; data: Record<string, unknown> };

  function rowsOf(db: Awaited<ReturnType<typeof createSeededTestD1>>, attemptId: string | null = ATTEMPT_ID): MatrixRow[] {
    const rows = db.raw
      .prepare("SELECT event, data_json FROM review_attempt_events WHERE attempt_id IS ? ORDER BY id")
      .all(attemptId) as Array<{ event: string; data_json: string }>;
    return rows.map((row) => ({ event: row.event, data: JSON.parse(row.data_json) as Record<string, unknown> }));
  }

  function family(rows: MatrixRow[], event: string): Array<Record<string, unknown>> {
    return rows.filter((row) => row.event === event).map((row) => row.data);
  }

  test("an attempt-owned Check event keeps the Workflow instance; a pre-attempt one does not", async () => {
    const { deps, db } = await makeDeps();
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    deps.checks = { begin: async () => HANDLE, terminalize: async () => {}, settleSkipped: async () => true };
    const payload = makePayload({ attachDeliveryId: "attach-envelope" });

    await settleSkippedRow(deps, payload, SHA, "owned", { attemptId: ATTEMPT_ID });
    await settleSkippedRow(deps, payload, SHA, "pre-admission");
    await Promise.allSettled(pending);

    const rows = db.raw
      .prepare("SELECT attempt_id, delivery_key, workflow_instance, outcome FROM review_attempt_events ORDER BY id")
      .all() as Array<{
      attempt_id: string | null;
      delivery_key: string | null;
      workflow_instance: string | null;
      outcome: string;
    }>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      attempt_id: ATTEMPT_ID,
      workflow_instance: ATTEMPT_ID,
      delivery_key: null,
      outcome: "ok",
    });
    expect(rows[1]).toMatchObject({
      attempt_id: null,
      workflow_instance: null,
      delivery_key: deliveryKeyOf(payload),
      outcome: "ok",
    });
  });

  test("a late promotion warning after the budget wins emits no second event", async () => {
    const { deps, db } = await makeDeps();
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    deps.checks = {
      begin: async () => HANDLE,
      markInProgress: async (input: { warn: (detail: string) => void }) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        input.warn("late promotion warning");
        throw new Error("late promotion rejection");
      },
      terminalize: async () => {},
    };
    const settlement = createCheckSettlement({
      deps,
      payload: makePayload(),
      attemptId: ATTEMPT_ID,
      checkBudgets: { terminalizeMs: 100, updateMs: 1, degraded: false },
      deadlineMs: Date.now() + 900_000,
    });
    await settlement.begin(SCOPE, 424242, SHA);
    await new Promise((resolve) => setTimeout(resolve, 40));
    await Promise.allSettled(pending);

    const events = family(rowsOf(db), "check_update_finished").filter((data) => data.action === "in_progress");
    expect(events).toHaveLength(1);
    expect(events[0]!.outcome).toBe("failed");
    expect(events[0]!.detail).toContain("promotion budget spent");
  });

  test("a moved head records the claimed and checked-out SHAs from a real attempt key", async () => {
    const { deps, db } = await makeDeps();
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = PRIOR_SHA;
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null);
    // A real 40-hex-bearing attempt key: the detail still redacts it, so only
    // the SHA-named fields can name the head the checkout observed.
    const frozenKey = attemptKey({
      appId: SCOPE.appId,
      installationId: SCOPE.installationId,
      owner: SCOPE.owner,
      repo: SCOPE.repo,
      prNumber: SCOPE.prNumber,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
    });
    expect(await freezeAttemptIdentity(db as never, ATTEMPT_ID, { key: frozenKey, generation: 7 })).toBe(true);
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: PRIOR_SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:${ATTEMPT_ID}`,
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`the test could not create the row: ${claimed.kind}`);
    deps.checks = {
      begin: async () => ({ ...HANDLE, attemptId: claimed.attempt.identity.attemptId, headSha: PRIOR_SHA }),
      markInProgress: async () => ({ kind: "settled" as const, promoted: true }),
      terminalize: async () => {},
      abandonTerminalize: async () => true,
    };

    await prepareAttempt(deps, { ...makeRef(payload), checkClaimSha: PRIOR_SHA }).catch(() => undefined);
    await Promise.allSettled(pending);

    expect(family(rowsOf(db), "workflow_review_classified")).toEqual([
      expect.objectContaining({
        class: "moved_head",
        assignment_max_bytes: null,
        required_bytes: null,
        claimed_head_sha: SHA,
        checked_out_head_sha: PRIOR_SHA,
        detail: expect.stringContaining("[REDACTED]"),
      }),
    ]);
  });

  test("a recheck ask that cannot fit stores byte fields", async () => {
    const { deps, db } = await makeDeps();
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    await seedPriorPublication(db);
    await seedOpenTarget(db);
    db.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.recheck.assignment_max_bytes', '8192', ?)",
      )
      .run(Date.now());
    h.commenterState.discussion = {
      items: Array.from({ length: 10 }, (_, index) => ({
        source: "issue" as const,
        associationId: null,
        id: `issue-${index}`,
        author: "reviewer",
        createdAt: `2026-01-01T00:00:0${index}.000Z`,
        updatedAt: `2026-01-01T00:00:0${index}.000Z`,
        body: "z".repeat(1200),
        ownAuthor: false,
      })),
      issueCoverage: "complete",
      issueModelCoverage: "complete",
      issueDigest: "digest",
      capturedMs: 0,
      threads: [],
    };

    const step = await prepareAttempt(deps, makeRef(payload));
    expect(step.kind).toBe("prepared");
    await Promise.allSettled(pending);

    const classified = family(rowsOf(db), "workflow_review_classified");
    expect(classified).toEqual([
      expect.objectContaining({
        class: "recheck_no_fit",
        assignment_max_bytes: 8_192,
        claimed_head_sha: null,
        checked_out_head_sha: SHA,
      }),
    ]);
    expect(classified[0]!.required_bytes as number).toBeGreaterThan(8_192);
  });
});

describe("bounded read prefix retention", () => {
  const content = [
    "diff --git a/src/auth.ts b/src/auth.ts",
    "--- a/src/auth.ts",
    "+++ b/src/auth.ts",
    "@@ -1,1 +1,2 @@",
    " const a = 1;",
    "+const b = 2;",
  ].join("\n");

  test("fit output returns the captured content before the bounded-read flag", () => {
    const stdout = `${content}\n0\n`;
    expect(parseBoundedRead(stdout)).toEqual({ text: content, failure: null });
    expect(reviewAttemptModule.boundedReadPrefix(stdout)).toBe(content);
  });

  test("overflow output retains the captured prefix while parseBoundedRead still reports overflow", () => {
    const stdout = `${content}\n1\n`;
    expect(parseBoundedRead(stdout)).toEqual({ text: null, failure: "overflow" });
    expect(reviewAttemptModule.boundedReadPrefix(stdout)).toBe(content);
  });

  test("malformed bounded-read output has no prefix", () => {
    expect(reviewAttemptModule.boundedReadPrefix(content)).toBe("");
    expect(reviewAttemptModule.boundedReadPrefix("")).toBe("");
  });
});

describe("the adoption-input inspection and its typed refusal", () => {
  type Prepared = Awaited<ReturnType<typeof prepareAttempt>>;

  async function preparedAttempt(): Promise<{ ref: AttemptRef; prepared: PreparedAttempt }> {
    const { deps } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    const step: Prepared = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    return { ref, prepared: step.prepared };
  }

  test("the exact byte boundary is accepted and one byte over is refused with the measurement", async () => {
    const { ref, prepared } = await preparedAttempt();
    // Measure the full input: the hard boundary is the refusal, and no
    // projection is ever applied to fit the bound.
    const plain = prepared;
    const at = inspectWorkflowInput(ref, plain, WORKFLOW_INPUT_MAX_BYTES);
    if (at.kind !== "ok") throw new Error(`the fixture snapshot does not fit the ceiling: ${at.kind}`);
    const bytes = new TextEncoder().encode(at.json).byteLength;
    expect(bytes).toBe(at.bytes);
    expect(inspectWorkflowInput(ref, plain, bytes)).toEqual({ ...at, limit: bytes });
    expect(inspectWorkflowInput(ref, plain, bytes - 1)).toMatchObject({ kind: "overflow", bytes, limit: bytes - 1 });
  });

  test("the bound is measured in UTF-8 bytes, never in code units", async () => {
    const { ref, prepared } = await preparedAttempt();
    const ascii = { ...prepared, diffText: "a".repeat(20_000) };
    const wide = { ...prepared, diffText: "é".repeat(20_000) };
    const fitted = inspectWorkflowInput(ref, ascii, WORKFLOW_INPUT_MAX_BYTES);
    if (fitted.kind !== "ok") throw new Error(`the ascii snapshot does not fit: ${fitted.kind}`);
    const limit = new TextEncoder().encode(fitted.json).byteLength;
    expect(inspectWorkflowInput(ref, ascii, limit).kind).toBe("ok");
    const overflow = inspectWorkflowInput(ref, wide, limit);
    if (overflow.kind !== "overflow") throw new Error(`the multibyte snapshot was not refused: ${overflow.kind}`);
    expect(overflow.limit).toBe(limit);
    // Same character count, two bytes per character: exactly 20,000 more bytes.
    expect(overflow.bytes).toBe(limit + 20_000);
  });

  test("a caller's bound can never raise the platform ceiling", async () => {
    const { ref, prepared } = await preparedAttempt();
    const overflow = inspectWorkflowInput(
      ref,
      { ...prepared, diffText: "x".repeat(WORKFLOW_INPUT_MAX_BYTES) },
      WORKFLOW_INPUT_MAX_BYTES * 10,
    );
    if (overflow.kind !== "overflow") throw new Error(`the oversized snapshot was not refused: ${overflow.kind}`);
    expect(overflow.limit).toBe(WORKFLOW_INPUT_MAX_BYTES);
  });

  test("overflow attributes the heaviest retained fields by name, never by value", async () => {
    const { ref, prepared } = await preparedAttempt();
    const marker = "LEAK-MARKER-VALUE";
    const diffHeavy = inspectWorkflowInput(ref, { ...prepared, diffText: marker.repeat(1_000) }, 1_024);
    if (diffHeavy.kind !== "overflow") throw new Error("a diff-heavy snapshot was not refused");
    expect(diffHeavy.sections[0]).toBe("diffText");
    expect(JSON.stringify(diffHeavy)).not.toContain(marker);

    const targets = Array.from({ length: 40 }, (_, index) => ({
      rowId: `row-${index}`,
      findingId: `finding-${index}`,
      original: {
        title: "t",
        body: "",
        filePath: "src/a.ts",
        lineStart: 1,
        lineEnd: 1,
        mergeClass: "must-fix" as const,
        category: null,
        fingerprintHint: null,
      },
      firstSeenSha: SHA,
      lastAssessment: null,
      associationIds: Array.from({ length: 20 }, (_, id) => `association-${index}-${id}-${"y".repeat(40)}`),
    }));
    const targetHeavy = inspectWorkflowInput(ref, { ...prepared, diffText: "", targets }, 1_024);
    if (targetHeavy.kind !== "overflow") throw new Error("a target-heavy snapshot was not refused");
    expect(targetHeavy.sections[0]).toBe("targets");
  });

  test("absent optional fields are never named, and the result carries integers only", async () => {
    const { ref, prepared } = await preparedAttempt();
    expect(prepared.recheckInput).toBeUndefined();
    expect(prepared.prContext).toBeUndefined();
    const overflow = inspectWorkflowInput(ref, prepared, 1);
    if (overflow.kind !== "overflow") throw new Error("a 1-byte bound did not refuse the snapshot");
    expect(overflow.sections).not.toContain("recheckInput");
    expect(overflow.sections).not.toContain("prContext");
    expect(Number.isInteger(overflow.bytes)).toBe(true);
    expect(Number.isInteger(overflow.limit)).toBe(true);
    expect(overflow.sections.length).toBeLessThanOrEqual(3);
  });

  test("a value that cannot be serialized stays a distinct outcome, never an overflow", async () => {
    const { ref, prepared } = await preparedAttempt();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(inspectWorkflowInput(ref, { ...prepared, modelChain: circular as unknown as string }, 1)).toEqual({
      kind: "unserializable",
    });
  });

  test("the typed refusal classifies as a terminal review.input.oversized failure", () => {
    const failure = phaseFailureRecord(
      {
        phase: "prepare",
        stage: "pipeline",
        headSha: SHA,
        runnerReturned: false,
        tier: "default",
        budgetMs: 0,
        changedLines: null,
        sendAttemptPublicationId: null,
      },
      new WorkflowInputOverflowError(2_048, 1_024, ["diffText"], SHA),
    );
    expect(failure).toMatchObject({
      class: "failure",
      code: "review.input.oversized",
      phase: "prepare",
      // The resolved head rides the refusal: a replay has no prepared checkpoint.
      headSha: SHA,
    });
    if (failure === null) throw new Error("the typed refusal produced no record");
    expect(FAILURE_SUMMARIES[failureCodeOf(failure)]).toContain("Nothing was charged");
  });

  test("the snapshot accepts an optional line-comment diff prefix and old snapshots without it", async () => {
    const { ref, prepared } = await preparedAttempt();
    const expectSnapshot = {
      attemptId: ref.attemptId,
      payload: ref.payload,
      deadlineMs: ref.deadlineMs,
      reviewedHeadSha: prepared.headSha,
    };
    const legacy = JSON.parse(snapshotJson(ref, prepared)) as { prepared: Record<string, unknown> };
    delete legacy.prepared.lineCommentDiffPrefix;
    const legacyDecoded = decodeWorkflowInput(JSON.stringify(legacy), expectSnapshot);
    if (legacyDecoded === null) throw new Error("the legacy snapshot did not decode");
    expect(legacyDecoded.prepared.lineCommentDiffPrefix).toBeUndefined();

    const prefix = "@@ -18,4 +18,6 @@\n const header = req.headers;";
    const withPrefix: PreparedAttempt = { ...prepared, lineCommentDiffPrefix: prefix };
    const decoded = decodeWorkflowInput(snapshotJson(ref, withPrefix), expectSnapshot);
    if (decoded === null) throw new Error("the prefix-bearing snapshot was refused");
    expect(decoded.prepared.lineCommentDiffPrefix).toBe(prefix);
  });

  test("the snapshot refuses a non-string line-comment diff prefix", async () => {
    const { ref, prepared } = await preparedAttempt();
    const expectSnapshot = {
      attemptId: ref.attemptId,
      payload: ref.payload,
      deadlineMs: ref.deadlineMs,
      reviewedHeadSha: prepared.headSha,
    };
    const base = snapshotJson(ref, prepared);
    for (const invalid of [42, null, true, ["@@"], { prefix: "@@" }]) {
      const mutated = JSON.parse(base) as { prepared: Record<string, unknown> };
      mutated.prepared.lineCommentDiffPrefix = invalid;
      expect(decodeWorkflowInput(JSON.stringify(mutated), expectSnapshot)).toBeNull();
    }
  });

  /** A prepared attempt on a db that owns its handoff and its admitted artifact. */
  async function admittedFixture() {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const stored = { json: storedInputOrNull(db) };
    if (stored.json === null) throw new Error("the admitted artifact was not stored");
    return { deps, db, ref, prepared: step.prepared, artifact: stored.json };
  }

  /** The same snapshot with a heavy target set a rebuild could produce. */
  function largerSnapshot(prepared: PreparedAttempt): PreparedAttempt {
    const targets = Array.from({ length: 60 }, (_, index) => ({
      rowId: `row-${index}`,
      findingId: `finding-${index}`,
      original: {
        title: "t",
        body: "",
        filePath: "src/a.ts",
        lineStart: 1,
        lineEnd: 1,
        mergeClass: "must-fix" as const,
        category: null,
        fingerprintHint: null,
      },
      firstSeenSha: SHA,
      lastAssessment: null,
      associationIds: Array.from({ length: 30 }, (_, id) => `association-${index}-${id}-${"y".repeat(60)}`),
    }));
    return { ...prepared, targets };
  }

  test("the admitted artifact keeps the FULL paid input and the replay returns it", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const { prepared } = await preparedAttempt();
    const target = {
      rowId: "row-1",
      findingId: "finding-1",
      original: {
        title: "A finding",
        body: "the original finding body",
        filePath: "src/a.ts",
        lineStart: 3,
        lineEnd: 4,
        mergeClass: "must-fix" as const,
        category: null,
        fingerprintHint: null,
      },
      firstSeenSha: SHA,
      lastAssessment: { verdict: "still present", explanation: "the line is unchanged" },
      associationIds: ["a-1"],
    };
    const full = {
      ...prepared,
      prContext: { prBody: "The PR body the report needs", issues: [{ number: 7, title: "An issue", body: "issue body" }] },
      discussion: {
        ...prepared.discussion,
        items: [
          {
            source: "issue" as const,
            associationId: null,
            id: "comment-1",
            author: "octocat",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            body: "a comment body",
            ownAuthor: false,
          },
        ],
      },
      targets: [target],
      recheckInput: {
        schema: "mstar-recheck/1",
        headSha: SHA,
        targets: [target],
        evidence: [{ kind: "comment", id: "c-1", body: "an evidence body" }],
        discussion: { ...prepared.discussion, items: [] },
      },
    } as unknown as PreparedAttempt;

    const admitted = await admitAttemptInput(deps, ref, full);
    expect(admitted.kind).toBe("admitted");
    if (admitted.kind !== "admitted") throw new Error("the full input was not admitted");

    // A differing rebuild must not replace the artifact; the replay decodes the
    // FULL stored paid input, not a compact projection.
    const rebuilt: PreparedAttempt = { ...full, diffText: "a different rebuild" };
    const replay = await admitAttemptInput(deps, ref, rebuilt);
    expect(replay.kind).toBe("admitted");
    if (replay.kind !== "admitted") throw new Error("the replay was not admitted");

    const paid = replay.prepared;
    expect(paid).toEqual(admitted.prepared);
    expect(paid.prContext?.prBody).toBe("The PR body the report needs");
    expect(paid.targets[0]?.original.body).toBe("the original finding body");
    expect(paid.targets[0]?.lastAssessment).toMatchObject({ verdict: "still present" });
    expect(paid.discussion.items[0]?.body).toBe("a comment body");
    expect(paid.recheckInput?.evidence).toHaveLength(1);
    expect(paid.recheckInput?.targets[0]?.original.body).toBe("the original finding body");
    expect(paid.diffText).toBe(prepared.diffText);
    // The durable artifact itself keeps those bytes.
    const stored = { json: storedInputOrNull(db) };
    expect(stored.json).toContain("The PR body the report needs");
    expect(stored.json).toContain("the original finding body");
  });

  test("a near-ceiling input is REFUSED before the charge when its provider config cannot fit", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const { prepared } = await preparedAttempt();
    // Just under the artifact ceiling, so the ARTIFACT alone is admissible.
    const probe = inspectWorkflowInput(ref, { ...prepared, diffText: "" }, WORKFLOW_INPUT_MAX_BYTES);
    if (probe.kind !== "ok") throw new Error(`the probe artifact did not measure: ${probe.kind}`);
    const nearCeiling = {
      ...prepared,
      diffText: "x".repeat(WORKFLOW_INPUT_MAX_BYTES - probe.bytes - 1_024),
    };
    const artifactOnly = inspectWorkflowInput(ref, nearCeiling, WORKFLOW_INPUT_MAX_BYTES);
    if (artifactOnly.kind !== "ok") throw new Error(`the near-ceiling artifact did not measure: ${artifactOnly.kind}`);
    expect(artifactOnly.bytes).toBeGreaterThan(1_000_000);
    expect(artifactOnly.bytes).toBeLessThanOrEqual(WORKFLOW_INPUT_MAX_BYTES);

    // The assembled document would not fit its transport: refused, as data.
    const admitted = await admitAttemptInput(deps, ref, nearCeiling, {
      bytes: RUNNER_DOCUMENT_MAX_BYTES,
      digest: "0".repeat(64),
    });
    expect(admitted.kind).toBe("refused");
    if (admitted.kind !== "refused") throw new Error("the oversized document was admitted");
    expect(failureCodeOf(admitted.failure)).toBe("review.input.oversized");
    // Nothing was stored for a paid run and the refusal is the recorded fact.
    const stored = { json: storedInputOrNull(db) };
    expect(stored.json).toBeNull();
  });

  test("an ACCEPTED metadata-heavy configuration may exceed the nominal reserve and is refused per provider_config", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const { prepared } = await preparedAttempt();
    const probe = inspectWorkflowInput(ref, { ...prepared, diffText: "" }, WORKFLOW_INPUT_MAX_BYTES);
    if (probe.kind !== "ok") throw new Error(`the probe artifact did not measure: ${probe.kind}`);
    const nearCeiling = {
      ...prepared,
      diffText: "x".repeat(WORKFLOW_INPUT_MAX_BYTES - probe.bytes - 1_024),
    };

    // A VALID declaration whose per-model metadata makes the assembled
    // configuration larger than the nominal reserve the ceiling subtracts.
    const providers = Array.from({ length: 8 }, (_unused, index) => {
      const modelIds = Array.from({ length: 128 }, (_id, model) =>
        `model-${index}-${model}`.padEnd(128, "m"),
      );
      const modelsMeta = Object.fromEntries(
        modelIds.map((id) => [id, { name: "n".repeat(96), contextWindow: 200_000 }]),
      );
      return {
        provider_id: `provider-${index}`,
        base_url: `https://${"h".repeat(2_048 - "https://".length - ".io/v1".length)}.io/v1`,
        api: "openai-completions" as const,
        model_ids: modelIds,
        models_meta: modelsMeta,
        api_keys: [],
      };
    });
    for (const provider of providers) {
      expect(() => assertCustomProviderModelIds(provider.model_ids)).not.toThrow();
      expect(() => assertCustomProviderModelsMeta(provider.models_meta, provider.model_ids)).not.toThrow();
    }
    const providerConfigBytes = runnerProviderConfigDocumentBytes(undefined, providers as never);
    expect(providerConfigBytes).toBeGreaterThan(PROVIDER_CONFIG_RESERVE_BYTES);

    const admitted = await admitAttemptInput(deps, ref, nearCeiling, {
      bytes: providerConfigBytes,
      digest: "2".repeat(64),
    });

    // Refused pre-charge, attributed to the provider configuration — not to the
    // artifact's heaviest fields, which fit on their own.
    expect(admitted.kind).toBe("refused");
    if (admitted.kind !== "refused") throw new Error("the oversized document was admitted");
    expect(failureCodeOf(admitted.failure)).toBe("review.input.oversized");
    const carrier = db.raw
      .prepare(
        "SELECT json_extract(payload_json, '$.knownInputRefusal') AS refusal FROM review_attempt_handoffs WHERE attempt_id = ?",
      )
      .get(ATTEMPT_ID) as { refusal: string | null };
    expect(JSON.parse(carrier.refusal!)).toMatchObject({ sections: ["provider_config"] });
    const classified = db.raw
      .prepare(
        "SELECT data_json FROM review_attempt_events WHERE event = 'workflow_review_classified' AND error_code = 'review.input.oversized'",
      )
      .all() as Array<{ data_json: string }>;
    expect(classified.length).toBeGreaterThan(0);
    const eventData = JSON.parse(classified.at(-1)!.data_json) as {
      class: string;
      overflow_sections: string[];
      max_bytes: number;
      required_bytes: number;
    };
    expect(eventData).toMatchObject({
      class: "adoption_input_overflow",
      overflow_sections: ["provider_config"],
    });
    expect(eventData.max_bytes).toBeGreaterThan(0);
    expect(eventData.required_bytes).toBeGreaterThan(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM usage_events").get()).toEqual({ n: 0 });
    expect(h.sandbox.markedCalls).toHaveLength(0);

    // Settle the ACTUAL refusal through the production settlement, then route
    // EVERY captured value through the production decision under lifecycle
    // semantics: the captured outcome; a captured inherited head as
    // `inherited.reviewedHeadSha` (never as the attempt head); a captured detail
    // as `failureDetail`; and the lifecycle's own null proof/gate/review,
    // attempt head and null executor.
    const concluded: Array<{
      outcome: string;
      head: string | undefined;
      detail: string | undefined;
    }> = [];
    deps.checkSettlements.set(ATTEMPT_ID, {
      terminalize: async (
        _publicationId: string | null,
        outcome: string,
        head?: string,
        _budget?: unknown,
        detail?: string,
      ) => {
        concluded.push({ outcome, head, detail });
      },
    } as never);
    await settleAttemptFailureResult(deps, ref, admitted.failure, null);

    expect(concluded).toHaveLength(1);
    expect(concluded[0]!.outcome).toBe("input-refused");
    expect(concluded[0]!.head).toBeUndefined();
    expect(concluded[0]!.detail).toBeUndefined();
    const conclusion = decideConclusion({
      proof: null,
      outcome: concluded[0]!.outcome as never,
      gate: null,
      review: null,
      headSha: SHA,
      executor: null,
      ...(concluded[0]!.head === undefined
        ? {}
        : { inherited: { headSha: SHA, reviewedHeadSha: concluded[0]!.head } }),
      ...(concluded[0]!.detail === undefined ? {} : { failureDetail: concluded[0]!.detail }),
    });
    expect(conclusion).toEqual({
      desired: "failure",
      title: CHECK_NAME,
      summary: TERMINAL_FAILURE_TEXT["input-refused"],
      failureStatus: "input-refused",
    });
    const publicSummary = conclusion.summary;
    expect(publicSummary).toContain("exceeded its input bound");
    expect(publicSummary).toContain("together with its provider configuration");
    expect(publicSummary).toContain("review input transport limit");
    expect(publicSummary).not.toMatch(/\d/);
    expect(publicSummary).not.toMatch(/max_bytes|required_bytes|provider_config|diff|models_meta/i);
  });

  test("the SAME near-ceiling input is admitted when its provider configuration fits", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const { prepared } = await preparedAttempt();
    const probe = inspectWorkflowInput(ref, { ...prepared, diffText: "" }, WORKFLOW_INPUT_MAX_BYTES);
    if (probe.kind !== "ok") throw new Error(`the probe artifact did not measure: ${probe.kind}`);
    const nearCeiling = {
      ...prepared,
      diffText: "x".repeat(WORKFLOW_INPUT_MAX_BYTES - probe.bytes - 1_024),
    };

    // A maximal SUPPORTED provider configuration stays inside the reserve.
    const admitted = await admitAttemptInput(deps, ref, nearCeiling, {
      bytes: CUSTOM_PROVIDER_MAX_BYTES,
      digest: "1".repeat(64),
    });
    expect(admitted.kind).toBe("admitted");
    if (admitted.kind !== "admitted") throw new Error("the near-ceiling document was refused");
    const stored = { json: storedInputOrNull(db) };
    expect(stored.json).not.toBeNull();
  });

  test("a large recheck input is admitted WHOLE under the artifact ceiling", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const { prepared } = await preparedAttempt();
    const body = "a".repeat(520 * 1024);
    const target = (rowId: string, title: string, text: string, filePath: string) => ({
      rowId,
      findingId: `finding-${rowId}`,
      original: {
        title,
        body: text,
        filePath,
        lineStart: 1,
        lineEnd: 1,
        mergeClass: "must-fix" as const,
        category: null,
        fingerprintHint: null,
      },
      firstSeenSha: SHA,
      lastAssessment: null,
      associationIds: [],
    });
    const full = {
      ...prepared,
      targets: [
        target("row-big", "Oversized neighbour", body, "src/b01.ts"),
        target("row-affordable", "Affordable row", "b".repeat(515_000), "src/other.ts"),
      ],
    } as unknown as PreparedAttempt;
    const fullBytes = new TextEncoder().encode(
      JSON.stringify({ version: WORKFLOW_INPUT_VERSION, ref, prepared: full }),
    ).byteLength;
    // The exact CI fixture size, above the OLD step-result-derived ceiling and
    // under the artifact transport ceiling.
    expect(fullBytes).toBeGreaterThan(STEP_RESULT_MAX_BYTES);
    expect(fullBytes).toBeLessThan(WORKFLOW_INPUT_MAX_BYTES);

    const admitted = await admitAttemptInput(deps, ref, full);
    expect(admitted.kind).toBe("admitted");
    if (admitted.kind !== "admitted") throw new Error("the large recheck was refused");
    expect(admitted.prepared.targets[0]?.original.body).toBe(body);

    // The durable artifact is the whole input: no truncation, no projection.
    const stored = { json: storedInputOrNull(db) };
    expect(new TextEncoder().encode(stored.json!).byteLength).toBe(fullBytes);
    expect(stored.json).toContain(body);
  });

  test("a LARGER rebuild never replaces the admitted artifact", async () => {
    const { deps, db, ref, prepared, artifact } = await admittedFixture();
    const larger = largerSnapshot(prepared);
    const measured = inspectWorkflowInput(ref, larger, WORKFLOW_INPUT_MAX_BYTES);
    if (measured.kind !== "ok") throw new Error("the larger fixture must stay below the platform cap");
    expect(measured.bytes).toBeGreaterThan(new TextEncoder().encode(artifact).byteLength);

    const admission = await admitAttemptInput(deps, ref, larger);
    expect(admission.kind).toBe("admitted");
    if (admission.kind !== "admitted") throw new Error("the larger rebuild was refused");
    // The paid step runs on the ADMITTED artifact, never on the larger rebuild.
    expect(admission.prepared).toEqual(JSON.parse(artifact).prepared);
    const after = { json: storedInputOrNull(db) };
    expect(after.json).toBe(artifact);
  });

  test("a row that points at bytes nobody can produce is a store fault, never a conflict to adopt", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const { prepared } = await preparedAttempt();
    // A racing writer lands a pointer whose object is already gone: the bytes
    // the row names cannot be produced, so neither side may be adopted.
    h.reviewInputBucket.onPut = () => {
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET workflow_input_key = ? WHERE attempt_id = ?")
        .run(`review-input/${ATTEMPT_ID}/${crypto.randomUUID()}`, ATTEMPT_ID);
    };

    await expect(admitAttemptInput(deps, ref, prepared)).rejects.toThrow(/object-missing/);
    // A fault is never a paid decision.
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM usage_events").get()).toEqual({ n: 0 });
  });

  test("legacy inline bytes that contradict their recorded digest are refused, never decoded", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const { prepared } = await preparedAttempt();
    // A pre-object-store row whose inline bytes no longer hash to the digest its
    // decision recorded: the adoption must refuse, not decode what is there.
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs
            SET workflow_input_json = '{"version":1,"prepared":{"headSha":"tampered"}}',
                payload_json = json_set(payload_json, '$.knownInputAdmission', json(?))
          WHERE attempt_id = ?`,
      )
      .run(
        JSON.stringify({
          headSha: SHA,
          bytes: 1,
          digest: "f".repeat(64),
          providerConfigDigest: "0".repeat(64),
        }),
        ATTEMPT_ID,
      );

    await expect(admitAttemptInput(deps, ref, prepared)).rejects.toThrow(/stored address/);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM usage_events").get()).toEqual({ n: 0 });
  });

  test("a changed but SMALLER rebuild never inherits the admission", async () => {
    const { deps, db, ref, prepared, artifact } = await admittedFixture();
    const smaller: PreparedAttempt = { ...prepared, diffText: "tiny", targets: [] };
    const measured = inspectWorkflowInput(ref, smaller, WORKFLOW_INPUT_MAX_BYTES);
    if (measured.kind !== "ok") throw new Error("the smaller fixture does not fit");
    expect(measured.bytes).toBeLessThan(new TextEncoder().encode(artifact).byteLength);

    const admission = await admitAttemptInput(deps, ref, smaller);
    expect(admission.kind).toBe("admitted");
    if (admission.kind !== "admitted") throw new Error("the smaller rebuild was refused");
    // The stored artifact still wins; the smaller rebuild is discarded.
    expect(admission.prepared).toEqual(JSON.parse(artifact).prepared);
    const after = { json: storedInputOrNull(db) };
    expect(after.json).toBe(artifact);
    // And no refusal was recorded for the changed rebuild.
    const refusal = db.raw
      .prepare("SELECT payload_json -> '$.knownInputRefusal' AS leaf FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { leaf: string | null };
    expect(refusal.leaf).toBeNull();
  });

  test("a replayed refusal is consumed without re-measuring the platform ceiling", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    h.sandbox.diffReadStdout = oversizedDiffReadStdout();
    const ref = makeRef(payload);
    // Production always owns the attempt's handoff before prepare; the carrier
    // is written onto it.
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });

    const first = await prepareAttempt(deps, ref);
    expect(first.kind).toBe("failed");
    const frozen = db.raw
      .prepare("SELECT payload_json -> '$.knownInputRefusal' AS leaf FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { leaf: string | null };
    expect(frozen.leaf).not.toBeNull();
    const frozenMeasures = JSON.parse(frozen.leaf!) as { bytes: number; limit: number };

    // The SAME attempt must not re-measure: it consumes the frozen refusal.
    const replay = await prepareAttempt(deps, ref);
    expect(replay.kind).toBe("failed");
    if (replay.kind !== "failed") throw new Error(`the replay did not refuse: ${replay.kind}`);
    expect(failureCodeOf(replay.failure)).toBe("review.input.oversized");
    expect(replay.failure.message).toContain(`${frozenMeasures.bytes} bytes`);
    expect(replay.failure.message).toContain(`${frozenMeasures.limit}-byte`);

    // The carrier still names the FIRST decision.
    const after = db.raw
      .prepare("SELECT payload_json -> '$.knownInputRefusal' AS leaf FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { leaf: string | null };
    expect(JSON.parse(after.leaf!)).toMatchObject(frozenMeasures);
  });

  test("an unrelated head-bearing failure never adopts a Check", async () => {
    const { deps, db } = await makeDeps();
    const begins: string[] = [];
    const terminalized: string[] = [];
    deps.checks = {
      begin: async () => {
        begins.push("begin");
        return HANDLE;
      },
      markInProgress: async () => ({ kind: "settled" as const, promoted: true }),
      terminalize: async (input: { outcome: string }) => {
        terminalized.push(input.outcome);
      },
    } as never;
    const ref = makeRef(makePayload());

    expect(
      await settleAttemptFailure(
        deps,
        ref,
        {
          class: "failure",
          phase: "prepare",
          stage: "pipeline",
          headSha: SHA,
          runnerReturned: false,
          message: "an ordinary prepare fault after the head was known",
          sendAttemptPublicationId: null,
        },
        null,
      ),
    ).toEqual({ kind: "ok" });

    // Only the deterministic refusal may re-adopt a frozen Check identity.
    expect(begins).toHaveLength(0);
    expect(terminalized).toHaveLength(0);
    expect(failureRows(db)).toHaveLength(1);
  });

  test("a preempted Check: the failure re-adopts the frozen identity, concludes neutral naming the newer head, and stamps the keyed head superseded", async () => {
    const { deps, db } = await makeDeps();
    // A launched attempt that froze its Check identity before the host settled it.
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });
    expect(
      await freezeAttemptIdentity(db as never, ATTEMPT_ID, {
        key: attemptKey({
          appId: SCOPE.appId,
          installationId: SCOPE.installationId,
          owner: SCOPE.owner,
          repo: SCOPE.repo,
          prNumber: SCOPE.prNumber,
          headSha: SHA,
          triggeredBy: "pull_request",
          action: "opened",
        }),
        generation: 1,
      }),
    ).toBe(true);
    const terminalized: Array<{ publicationId: string | null; outcome: string; supersededByHeadSha: string | null | undefined }> = [];
    deps.checks = {
      begin: async () => HANDLE,
      markInProgress: async () => ({ kind: "settled" as const, promoted: true }),
      terminalize: async (input: { publicationId: string | null; outcome: string; supersededByHeadSha?: string | null }) => {
        terminalized.push({ publicationId: input.publicationId, outcome: input.outcome, supersededByHeadSha: input.supersededByHeadSha });
      },
    } as never;
    const payload = makePayload();
    const ref = makeRef(payload);
    const latest = "fedcba9876543210fedcba9876543210fedcba98";

    expect(
      await settleAttemptFailure(
        deps,
        ref,
        {
          class: "failure",
          phase: "review",
          stage: "pipeline",
          headSha: SHA,
          runnerReturned: true,
          message: FAILURE_SUMMARIES["review.superseded.preempted"],
          cause: "review.superseded.preempted",
          sendAttemptPublicationId: null,
          code: "review.superseded.preempted",
          supersededByHeadSha: latest,
        },
        null,
      ),
    ).toEqual({ kind: "ok" });

    // The resumed settlement re-adopts the frozen Check identity and concludes
    // it as a neutral supersession that names the commit being reviewed.
    expect(terminalized).toEqual([{ publicationId: null, outcome: "preempted", supersededByHeadSha: latest }]);
    expect(failureRows(db)).toMatchObject([{ error_code: "review.superseded.preempted" }]);
    // The keyed head is stamped as superseded, never as a failed delivery.
    const key = kvClaimKey(payload, SHA);
    expect(h.kvPuts.filter((put) => put.key === key).map((put) => put.value)).toEqual([IDEM_SUPERSEDED]);
    // A deliberate supersession is a halt, not an error-level log: the
    // Observability error-log collector opens an alert for every error line.
    const preemptLog = h.logLines.find(
      (line) => line.msg.startsWith("review failed:") && line.fields.error_code === "review.superseded.preempted",
    );
    expect(preemptLog?.level).toBe("warn");
    expect(
      h.logLines.some((line) => line.level === "error" && line.fields.error_code === "review.superseded.preempted"),
    ).toBe(false);
  });

  test("a preempted failure with no resolved head writes no owed-head row: the newer commit's review already carries the obligation", async () => {
    const { deps, db } = await makeDeps();
    const payload = makePayload({ triggered_by: "issue_comment", comment_id: 9100, head_sha: null });

    expect(
      await settleAttemptFailure(
        deps,
        makeRef(payload),
        {
          class: "failure",
          phase: "prepare",
          stage: "pipeline",
          headSha: null,
          runnerReturned: false,
          message: FAILURE_SUMMARIES["review.superseded.preempted"],
          sendAttemptPublicationId: null,
          code: "review.superseded.preempted",
        },
        null,
      ),
    ).toEqual({ kind: "ok" });

    expect(db.raw.prepare("SELECT COUNT(*) AS c FROM check_recovery_owed").get()).toEqual({ c: 0 });
  });

  test("settlement writes one failure row and one distinct Check conclusion for the refusal", async () => {
    const { deps, db } = await makeDeps();
    const terminalized: Array<{ publicationId: string | null; outcome: string }> = [];
    deps.checks = {
      begin: async () => HANDLE,
      markInProgress: async () => ({ kind: "settled" as const, promoted: true }),
      terminalize: async (input: { publicationId: string | null; outcome: string }) => {
        terminalized.push({ publicationId: input.publicationId, outcome: input.outcome });
      },
    } as never;
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    // The settlement object only exists once this attempt's prepare began its
    // Check: the refusal's conclusion rides that same settlement.
    const prepared = await prepareAttempt(deps, ref);
    if (prepared.kind !== "prepared") throw new Error(`prepare did not hand off: ${prepared.kind}`);
    const failure = phaseFailureRecord(
      {
        phase: "prepare",
        stage: "pipeline",
        headSha: SHA,
        runnerReturned: false,
        tier: "default",
        budgetMs: 0,
        changedLines: null,
        sendAttemptPublicationId: null,
      },
      new WorkflowInputOverflowError(2_048, 1_024, ["diffText"], SHA),
    );
    if (failure === null) throw new Error("the typed refusal produced no record");

    expect(await settleAttemptFailure(deps, ref, failure, null)).toEqual({ kind: "ok" });

    const rows = failureRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ error_code: "review.input.oversized" });
    expect(String(rows[0]!.error)).toContain("2048 bytes");
    expect(terminalized).toEqual([{ publicationId: null, outcome: "input-refused" }]);
  });
});

describe("settlement token usage", () => {
  const EXECUTION_TOKEN = `usage-attempt:${ATTEMPT_ID}`;
  const BUCKETS = [
    { provider: "ark", model: "deepseek-v4-flash", input: 100, output: 40, cacheRead: 10, cacheWrite: 5, total: 155, requests: 3, costUsd: 0.0123 },
    { provider: "openai", model: "gpt-5.2", input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10, requests: 1, costUsd: 0.0004 },
  ];

  function observeSettlementBatches(base: D1Like): { db: D1Like; batches: string[][] } {
    const tags = new WeakMap<object, string>();
    const label = (sql: string): string => {
      if (sql.includes("INSERT INTO review_failures")) return "failure";
      if (sql.includes("UPDATE review_launches")) return "launch";
      if (sql.includes("DELETE FROM review_token_usage")) return "usage-delete";
      if (sql.includes("INSERT INTO review_token_usage")) return "usage-upsert";
      return "other";
    };
    const wrap = (sql: string, statement: D1StatementLike): D1StatementLike => {
      const wrapped: D1StatementLike = {
        bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
        first: () => statement.first(),
        all: () => statement.all(),
        run: () => statement.run(),
      };
      tags.set(wrapped as object, label(sql));
      return wrapped;
    };
    const batches: string[][] = [];
    return {
      batches,
      db: {
        prepare: (sql: string) => wrap(sql, base.prepare(sql)),
        batch: (statements: D1StatementLike[]) => {
          batches.push(statements.map((statement) => tags.get(statement as object) ?? "unknown"));
          return base.batch(statements);
        },
      },
    };
  }

  async function launchedAttemptDeps(): Promise<{
    deps: ProcessDeps;
    db: TestD1;
    batches: string[][];
  }> {
    const { deps, db } = await makeDeps();
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
         VALUES ('review-settlement-usage', 1, ?, 'default', '2026-01-01T00:00:00.000Z')`,
      )
      .run(EXECUTION_TOKEN);
    const observed = observeSettlementBatches(deps.env.DB);
    deps.env = { ...deps.env, DB: observed.db as never };
    return { deps, db, batches: observed.batches };
  }

  function usageEventCount(db: TestD1): number {
    const row = db.raw
      .prepare("SELECT COUNT(*) AS n FROM usage_events WHERE execution_token = ?")
      .get(EXECUTION_TOKEN) as { n: number } | null;
    return row?.n ?? 0;
  }

  test("budget-exhausted settlement writes token usage rows in the same batch as the failure row", async () => {
    const { deps, db, batches } = await launchedAttemptDeps();
    const outcome = await settleAttemptFailure(
      deps,
      makeRef(makePayload()),
      {
        class: "budget",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "runner signalled budget exhaustion",
        window: "runner",
        outcome: {
          kind: "budget-exhausted",
          cause: "runner-deadline",
          tier: "default",
          budgetWindow: "runner",
          limitedBy: "tier-ceiling",
          budgetMs: 600_000,
          seatsDispatched: 1,
          seatsStopped: 1,
          changedLines: null,
        },
        sendAttemptPublicationId: null,
        tokenUsage: BUCKETS,
      },
      null,
    );

    expect(outcome).toMatchObject({ kind: "budget-exhausted" });
    expect(batches).toContainEqual(["failure", "launch", "usage-delete", "usage-upsert", "usage-upsert"]);
    const usage = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_token_usage WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { n: number } | null;
    expect(usage?.n).toBe(BUCKETS.length);
    expect(usageEventCount(db)).toBe(1);
    expect(db.raw.prepare("SELECT state FROM review_launches WHERE attempt_id = ?").get(ATTEMPT_ID)).toEqual({
      state: "failed",
    });
  });

  test("ordinary failure settlement writes token usage rows in the same batch as the failure row", async () => {
    const { deps, db, batches } = await launchedAttemptDeps();
    const outcome = await settleAttemptFailure(
      deps,
      makeRef(makePayload()),
      {
        class: "failure",
        phase: "review",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        message: "runner failed: exit 1, stdout 0B, stderr tail: boom",
        sendAttemptPublicationId: null,
        tokenUsage: BUCKETS,
      },
      null,
    );

    expect(outcome).toEqual({ kind: "ok" });
    expect(batches).toContainEqual(["failure", "launch", "usage-delete", "usage-upsert", "usage-upsert"]);
    const usage = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_token_usage WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { n: number } | null;
    expect(usage?.n).toBe(BUCKETS.length);
    expect(usageEventCount(db)).toBe(1);
    expect(db.raw.prepare("SELECT state FROM review_launches WHERE attempt_id = ?").get(ATTEMPT_ID)).toEqual({
      state: "failed",
    });
  });
});

describe("stale failed journal settlement (AC-1, AC-2)", () => {
  const STALE_PUBLICATION_ID = "pub-stale-failed";

  function stalePublicationPayload(body: string, admittedAttemptId: string) {
    return {
      version: 1,
      scope: SCOPE,
      headSha: SHA,
      kind: "review",
      round: 1,
      targetCommentId: null,
      body,
      bodySha256: "a".repeat(64),
      artifact: null,
      lifecycle: null,
      lineIntents: [],
      admittedAttemptId,
    };
  }

  function seedPublication(
    db: TestD1,
    input: { id: string; phase: string; body: string; admittedAttemptId: string; lastError: string | null },
  ): void {
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, last_error, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'review', ?, ?, NULL, 1, 'pending', ?, 1, 1)`,
      )
      .run(
        input.id,
        SCOPE.appId,
        SCOPE.installationId,
        SCOPE.owner,
        SCOPE.repo,
        SCOPE.prNumber,
        SHA,
        input.phase,
        JSON.stringify(stalePublicationPayload(input.body, input.admittedAttemptId)),
        input.lastError,
      );
  }

  function publicationRows(db: TestD1): Array<{
    id: string;
    phase: string;
    payload_json: string;
    proof_json: string | null;
    attempts: number;
    recovery_state: string;
    holder: string | null;
    lease_until_ms: number | null;
    last_error: string | null;
  }> {
    return db.raw
      .prepare(
        `SELECT id, phase, payload_json, proof_json, attempts, recovery_state, holder, lease_until_ms, last_error
           FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id`,
      )
      .all(SHA) as Array<{
      id: string;
      phase: string;
      payload_json: string;
      proof_json: string | null;
      attempts: number;
      recovery_state: string;
      holder: string | null;
      lease_until_ms: number | null;
      last_error: string | null;
    }>;
  }

  async function persistedReview() {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: ref.roundStartedAt,
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const prepared: PreparedAttempt = JSON.parse(JSON.stringify(step.prepared));
    const reviewed = await reviewAttempt(deps, ref, prepared);
    if (!("state" in reviewed)) throw new Error(`review did not persist: ${reviewed.failure.message}`);
    return { deps, db, ref, payload, prepared };
  }

  function launchRow(db: TestD1): {
    state: string;
    revoked_ms: number | null;
    gate_secrets_enc: string | null;
  } {
    return db.raw
      .prepare("SELECT state, revoked_ms, gate_secrets_enc FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { state: string; revoked_ms: number | null; gate_secrets_enc: string | null };
  }

  function teardownEvents(db: TestD1): Array<{ event: string }> {
    return db.raw
      .prepare("SELECT event FROM review_attempt_events WHERE attempt_id = ? AND event = 'sandbox_teardown'")
      .all(ATTEMPT_ID) as Array<{ event: string }>;
  }

  test("a stale failed publication collision is superseded and the attempt publishes a fresh row", async () => {
    const { deps, db } = await makeDeps();
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    seedPublication(db, {
      id: STALE_PUBLICATION_ID,
      phase: "failed",
      body: "historical failed body",
      admittedAttemptId: "attempt-historical",
      lastError: "definitive rejection before send",
    });

    await runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {});
    await Promise.allSettled(pending);

    const rows = publicationRows(db);
    expect(rows).toHaveLength(2);
    const historical = rows.find((row) => row.id === STALE_PUBLICATION_ID)!;
    expect(historical).toMatchObject({
      id: STALE_PUBLICATION_ID,
      phase: "superseded",
      proof_json: null,
      attempts: 1,
      recovery_state: "done",
      holder: null,
      lease_until_ms: null,
    });
    expect(JSON.parse(historical.payload_json).body).toBe("historical failed body");
    expect(historical.last_error).toContain("definitive rejection before send");
    const fresh = rows.find((row) => row.id !== STALE_PUBLICATION_ID)!;
    expect(fresh).toMatchObject({ phase: "applied", recovery_state: "done", holder: null, lease_until_ms: null });
    expect(fresh.proof_json).not.toBeNull();
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);

    expect(failureRows(db)).toHaveLength(0);

    const handoff = db.raw
      .prepare("SELECT settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null; settled_effects: string | null };
    expect(handoff.settled_ms).toEqual(expect.any(Number));
    expect(handoff.settled_effects).toContain("publication");

    const outbox = db.raw
      .prepare("SELECT event_id, kind, cause, state FROM review_signal_outbox WHERE event_id = ?")
      .get(ATTEMPT_ID) as { event_id: string; kind: string; cause: string | null; state: string } | null;
    expect(outbox).toEqual({ event_id: ATTEMPT_ID, kind: "success", cause: null, state: "pending" });

    expect(teardownEvents(db)).toHaveLength(1);
    const launch = launchRow(db);
    expect(launch.state).toBe("persisted");
    expect(launch.revoked_ms).toEqual(expect.any(Number));
    expect(launch.gate_secrets_enc).toBeNull();
  });

  test("a foreign non-terminal journal keeps the attempt recovery-held with immutable fencing", async () => {
    const { deps, db, ref, prepared } = await persistedReview();
    const launchBefore = launchRow(db);
    expect(launchBefore.state).toBe("persisted");
    expect(launchBefore.gate_secrets_enc).not.toBeNull();
    seedPublication(db, {
      id: "pub-foreign-sending",
      phase: "sending",
      body: "foreign active body",
      admittedAttemptId: "attempt-other",
      lastError: null,
    });
    const before = db.raw
      .prepare("SELECT phase, payload_json, proof_json, last_error FROM review_publications WHERE id = 'pub-foreign-sending'")
      .get() as { phase: string; payload_json: string; proof_json: string | null; last_error: string | null };

    const collected = await collectAttempt(deps, ref, prepared);
    expect(collected).toMatchObject({
      kind: "settled",
      outcome: { kind: "unknown" },
      discharge: { discharged: false, owner: "publication-recovery", reason: "recovery-held" },
    });

    const rows = publicationRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "pub-foreign-sending",
      phase: "sending",
      proof_json: null,
      last_error: null,
    });
    expect(JSON.parse(rows[0]!.payload_json).body).toBe("foreign active body");
    expect(
      db.raw
        .prepare("SELECT phase, payload_json, proof_json, last_error FROM review_publications WHERE id = 'pub-foreign-sending'")
        .get(),
    ).toEqual(before);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect(failureRows(db)).toHaveLength(0);

    const handoff = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null };
    expect(handoff.settled_ms).toBeNull();
    const launchAfter = launchRow(db);
    expect(launchAfter).toEqual(launchBefore);
    expect(launchAfter.revoked_ms).toBeNull();
  });
});

describe("cleanupAttempt terminal launch revocation and gate-secret purge (AC-2)", () => {
  test("a persisted launch is revoked and its sealed gate secrets purged at teardown once its handoff is settled", async () => {
    const { deps, db, ref } = await persistedReviewFixture();
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = ? WHERE attempt_id = ?").run(Date.now(), ATTEMPT_ID);
    const before = launchRowOf(db);
    expect(before.state).toBe("persisted");
    expect(before.revoked_ms).toBeNull();
    expect(before.gate_secrets_enc).not.toBeNull();
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };

    expect(await cleanupAttempt(deps, ref)).toEqual({ retention: "retained", released: true });
    await Promise.allSettled(pending);

    const after = launchRowOf(db);
    expect(after.state).toBe("persisted");
    expect(after.revoked_ms).toEqual(expect.any(Number));
    expect(after.gate_secrets_enc).toBeNull();
    expect(teardownEventsOf(db)).toHaveLength(1);
  });

  test("a failed launch is revoked and purged at teardown once its handoff is settled", async () => {
    const { deps, db, ref } = await persistedReviewFixture();
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = ? WHERE attempt_id = ?").run(Date.now(), ATTEMPT_ID);
    db.raw
      .prepare(
        `UPDATE review_launches
            SET state = 'failed', failed_at_ms = ?, result_outcome = 'failed', persisted_at_ms = NULL, result_json = NULL
          WHERE attempt_id = ?`,
      )
      .run(Date.now(), ATTEMPT_ID);
    const before = launchRowOf(db);
    expect(before.state).toBe("failed");
    expect(before.revoked_ms).toBeNull();
    expect(before.gate_secrets_enc).not.toBeNull();
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };

    expect(await cleanupAttempt(deps, ref)).toEqual({ retention: "retained", released: true });
    await Promise.allSettled(pending);

    const after = launchRowOf(db);
    expect(after.state).toBe("failed");
    expect(after.revoked_ms).toEqual(expect.any(Number));
    expect(after.gate_secrets_enc).toBeNull();
    expect(teardownEventsOf(db)).toHaveLength(1);
  });

  test("an open settlement handoff keeps the launch unrevoked and its sealed gate secrets retained", async () => {
    const { deps, db, ref } = await persistedReviewFixture();
    const before = launchRowOf(db);
    expect(before.state).toBe("persisted");
    expect(before.revoked_ms).toBeNull();
    expect(before.gate_secrets_enc).not.toBeNull();
    const handoff = db.raw
      .prepare("SELECT settled_ms, settlement_dead_letter FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { settled_ms: number | null; settlement_dead_letter: string | null };
    expect(handoff).toEqual({ settled_ms: null, settlement_dead_letter: null });
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };

    expect(await cleanupAttempt(deps, ref)).toEqual({ retention: "retained", released: true });
    await Promise.allSettled(pending);

    const after = launchRowOf(db);
    expect(after.state).toBe("persisted");
    expect(after.revoked_ms).toBeNull();
    expect(after.gate_secrets_enc).toBe(before.gate_secrets_enc);
    expect(teardownEventsOf(db)).toHaveLength(1);
  });

  test("an owed Check, pending refusal or recheck duty keeps the launch unrevoked and sealed", async () => {
    const blockers: Array<{ name: string; apply: (db: TestD1) => void }> = [
      {
        name: "check_owed_ms",
        apply: (db) => {
          db.raw
            .prepare(
              "UPDATE review_launches SET check_key = ?, check_generation = 1, check_owed_ms = ? WHERE attempt_id = ?",
            )
            .run(`check:${ATTEMPT_ID}`, Date.now(), ATTEMPT_ID);
        },
      },
      {
        name: "review_refusal_pending",
        apply: (db) => {
          db.raw
            .prepare("INSERT INTO review_refusal_pending (attempt_id, created_ms) VALUES (?, ?)")
            .run(ATTEMPT_ID, Date.now());
        },
      },
      {
        name: "review_recheck_duties",
        apply: (db) => {
          db.raw
            .prepare(
              "INSERT INTO review_recheck_duties (attempt_id, head_sha, failure_error, outcome, created_ms) VALUES (?, ?, NULL, 'ok', ?)",
            )
            .run(ATTEMPT_ID, SHA, Date.now());
        },
      },
    ];
    for (const blocker of blockers) {
      const { deps, db, ref } = await persistedReviewFixture();
      db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = ? WHERE attempt_id = ?").run(Date.now(), ATTEMPT_ID);
      blocker.apply(db);
      const before = launchRowOf(db);
      const pending: Promise<unknown>[] = [];
      deps.background = { waitUntil: (promise) => pending.push(promise) };

      expect(await cleanupAttempt(deps, ref), blocker.name).toEqual({ retention: "retained", released: true });
      await Promise.allSettled(pending);

      const after = launchRowOf(db);
      expect(after.revoked_ms, blocker.name).toBeNull();
      expect(after.gate_secrets_enc, blocker.name).toBe(before.gate_secrets_enc);
      expect(teardownEventsOf(db), blocker.name).toHaveLength(1);
    }
  });

  test("an unproven teardown never writes revoked_ms even with a settled handoff", async () => {
    const { deps, db, ref } = await persistedReviewFixture();
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = ? WHERE attempt_id = ?").run(Date.now(), ATTEMPT_ID);
    const before = launchRowOf(db);
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };

    expect(await cleanupAttempt(deps, ref, { unproven: true })).toEqual({ retention: "retained", released: false });
    await Promise.allSettled(pending);

    const after = launchRowOf(db);
    expect(after.state).toBe("persisted");
    expect(after.revoked_ms).toBeNull();
    expect(after.gate_secrets_enc).toBe(before.gate_secrets_enc);
    expect(teardownEventsOf(db)).toHaveLength(1);
  });

  test("an unsettled launched row keeps its authority and sealed secrets at teardown", async () => {
    const { deps, db } = await makeDeps();
    const ref = makeRef(makePayload());
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null);
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, Date.now())).toEqual({ ok: true });
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, ["sk-live-secret"]);
    db.raw.prepare("UPDATE review_launches SET gate_secrets_enc = ? WHERE attempt_id = ?").run(sealed, ATTEMPT_ID);
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };

    expect(await cleanupAttempt(deps, ref)).toEqual({ retention: "unknown", released: false });
    await Promise.allSettled(pending);

    const after = launchRowOf(db);
    expect(after.state).toBe("launched");
    expect(after.revoked_ms).toBeNull();
    expect(after.gate_secrets_enc).toBe(sealed);
    expect(teardownEventsOf(db)).toHaveLength(1);
  });

  async function persistedReviewFixture() {
    const { deps, db } = await makeDeps();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    const step = await prepareAttempt(deps, ref);
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    const reviewed = await reviewAttempt(deps, ref, JSON.parse(JSON.stringify(step.prepared)));
    if (!("state" in reviewed)) throw new Error(`review did not persist: ${reviewed.failure.message}`);
    return { deps, db, ref };
  }

  function launchRowOf(db: TestD1): {
    state: string;
    revoked_ms: number | null;
    gate_secrets_enc: string | null;
  } {
    return db.raw
      .prepare("SELECT state, revoked_ms, gate_secrets_enc FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { state: string; revoked_ms: number | null; gate_secrets_enc: string | null };
  }

  function teardownEventsOf(db: TestD1): Array<{ event: string }> {
    return db.raw
      .prepare("SELECT event FROM review_attempt_events WHERE attempt_id = ? AND event = 'sandbox_teardown'")
      .all(ATTEMPT_ID) as Array<{ event: string }>;
  }
});

describe("deadline-boundary Check settlement begin (AC-3)", () => {
  async function expiredCheckFixture() {
    const { deps, db } = await makeDeps();
    const now = Date.now();
    const past = now - 60_000;
    const expiredDeadline = now - 1_000;
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:attempt:${ATTEMPT_ID}`,
      nowMs: past,
      executionDeadlineMs: expiredDeadline,
    });
    if (claimed.kind !== "claimed") throw new Error(`seed failed: ${claimed.kind}`);
    const checkId = claimed.attempt.identity.attemptId;
    expect(await setCheckCreateState(db as never, checkId, claimed.lease, "sending", undefined, past)).toBe(true);
    expect(await attachCheckRunId(db as never, checkId, claimed.lease, 4242, past)).toBe(true);
    const row = db.raw
      .prepare(
        `SELECT attempt_key, generation, lease_epoch, execution_deadline_ms
           FROM review_checks WHERE id = ?`,
      )
      .get(checkId) as {
      attempt_key: string;
      generation: number;
      lease_epoch: number;
      execution_deadline_ms: number;
    };
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, past, null)).toBe("claimed");
    expect(await freezeAttemptIdentity(db as never, ATTEMPT_ID, { key: row.attempt_key, generation: row.generation })).toBe(
      true,
    );
    return { deps, db, checkId, row, expiredDeadline };
  }

  test("begin at the deadline boundary reclaims the attempt's own expired Check row without minting a generation", async () => {
    const { deps, db, checkId, row, expiredDeadline } = await expiredCheckFixture();
    let beginCalls = 0;
    deps.checks = {
      begin: async () => {
        beginCalls += 1;
        throw new Error("the deadline-boundary begin must not mint a new Check claim");
      },
      terminalize: async () => {},
    };
    const settlement = createCheckSettlement({
      deps,
      payload: makePayload(),
      attemptId: ATTEMPT_ID,
      checkBudgets: null,
      deadlineMs: Date.now() - 1,
    });

    const handle = await settlement.begin(SCOPE, 424242, SHA, { key: row.attempt_key, generation: row.generation });

    expect(beginCalls).toBe(0);
    expect(handle).not.toBeNull();
    expect(handle).toMatchObject({
      attemptId: checkId,
      reviewAttemptId: ATTEMPT_ID,
      scope: SCOPE,
      githubAppId: 424242,
      headSha: SHA,
    });
    expect(handle!.lease.holder.startsWith("settlement:")).toBe(true);
    expect(handle!.lease.epoch).toBe(row.lease_epoch + 1);
    expect(handle!.lease.untilMs).toBeGreaterThan(Date.now());

    const after = db.raw
      .prepare(
        `SELECT holder, lease_epoch, lease_until_ms, generation, terminal_ms, execution_deadline_ms, desired
           FROM review_checks WHERE id = ?`,
      )
      .get(checkId) as {
      holder: string | null;
      lease_epoch: number;
      lease_until_ms: number | null;
      generation: number;
      terminal_ms: number | null;
      execution_deadline_ms: number;
      desired: string;
    };
    expect(after.holder?.startsWith("settlement:")).toBe(true);
    expect(after.lease_epoch).toBe(row.lease_epoch + 1);
    expect(after.generation).toBe(row.generation);
    expect(after.terminal_ms).toBeNull();
    expect(after.execution_deadline_ms).toBe(expiredDeadline);
    expect(after.desired).toBe("in_progress");
    const count = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_checks WHERE attempt_key = ?")
      .get(row.attempt_key) as { n: number };
    expect(count.n).toBe(1);
  });

  test("a plain begin with a spent deadline returns null without touching the Check", async () => {
    const { deps, db, checkId, row } = await expiredCheckFixture();
    let beginCalls = 0;
    deps.checks = {
      begin: async () => {
        beginCalls += 1;
        return HANDLE;
      },
      terminalize: async () => {},
    };
    const settlement = createCheckSettlement({
      deps,
      payload: makePayload(),
      attemptId: ATTEMPT_ID,
      checkBudgets: null,
      deadlineMs: Date.now() - 1,
    });

    expect(await settlement.begin(SCOPE, 424242, SHA)).toBeNull();
    expect(beginCalls).toBe(0);
    const after = db.raw
      .prepare("SELECT holder, lease_epoch FROM review_checks WHERE id = ?")
      .get(checkId) as { holder: string | null; lease_epoch: number };
    expect(after).toEqual({ holder: `consumer:attempt:${ATTEMPT_ID}`, lease_epoch: row.lease_epoch });
  });

  test("an unreclaimable or missing frozen Check row returns null deterministically", async () => {
    const { deps, db, checkId, row } = await expiredCheckFixture();
    let beginCalls = 0;
    deps.checks = {
      begin: async () => {
        beginCalls += 1;
        return HANDLE;
      },
      terminalize: async () => {},
    };
    const settlement = createCheckSettlement({
      deps,
      payload: makePayload(),
      attemptId: ATTEMPT_ID,
      checkBudgets: null,
      deadlineMs: Date.now() - 1,
    });

    expect(
      await settlement.begin(SCOPE, 424242, SHA, { key: row.attempt_key, generation: row.generation + 1 }),
    ).toBeNull();
    expect(
      await settlement.begin(SCOPE, 424242, SHA, { key: `${row.attempt_key}-other`, generation: row.generation }),
    ).toBeNull();
    db.raw.prepare("UPDATE review_checks SET desired = 'failure' WHERE id = ?").run(checkId);
    expect(
      await settlement.begin(SCOPE, 424242, SHA, { key: row.attempt_key, generation: row.generation }),
    ).toBeNull();
    expect(beginCalls).toBe(0);

    const after = db.raw
      .prepare("SELECT holder, desired, terminal_ms FROM review_checks WHERE id = ?")
      .get(checkId) as { holder: string | null; desired: string; terminal_ms: number | null };
    expect(after.holder).toBe(`consumer:attempt:${ATTEMPT_ID}`);
    expect(after.desired).toBe("failure");
    expect(after.terminal_ms).toBeNull();
    const count = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_checks WHERE attempt_key = ?")
      .get(row.attempt_key) as { n: number };
    expect(count.n).toBe(1);
  });
});
