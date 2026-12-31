import "../helpers/cloudflare-workers-mock";

import { describe, expect, test } from "bun:test";

import {
  SHA,
  TEST_APP_ID,
  TEST_OWNER,
  TEST_PR_NUMBER,
  TEST_REPO,
  createSeededTestD1,
  registerGitOpsCommands,
} from "../helpers/consumer-fixtures";
import { createConsumerHarness, makePayload, type ConsumerHarness } from "../helpers/consumer-harness";
import { createArtifactStore } from "../../src/store/artifact-store";
import { createFailureStore } from "../../src/store/failure-store";
import { createTargetsStore } from "../../src/dashboard/targets-store";
import { prBodyCommand } from "../../src/pipeline/gitops";
import { attemptPostRunnerReserveMs } from "../../src/review-budget";
import { withFrozenClock } from "../helpers/clock";
import type { TestD1 } from "../store/helpers";
import type { D1Like, D1StatementLike } from "../../src/store/types";
import { prepareAttempt, type AttemptRef, type ProcessDeps } from "../../src/pipeline/review-attempt-execution";

const ATTEMPT_ID = "attempt-m4i-0001";
const TEST_RUNNER_KEY = `${TEST_APP_ID}:${TEST_APP_ID}`;
const CI_STATUS_TIMEOUT_KEY = "review.ci_status.timeout_ms";

function seedCiStatusTimeout(db: TestD1, value: string): void {
  db.raw
    .prepare(
      `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
       VALUES (?, ?, '2027-01-01T00:00:00.000Z', 'fixture')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(CI_STATUS_TIMEOUT_KEY, value);
}

/** D1 has one writer; serialize batches so overlapping callers behave as in production. */
function singleWriter(db: TestD1): D1Like {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    prepare: (query) => db.prepare(query),
    batch: (statements: D1StatementLike[]) => {
      const run = tail.then(() => db.batch(statements));
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

function makeRef(payload: AttemptRef["payload"]): AttemptRef {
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

async function makeDeps(h: ConsumerHarness): Promise<{
  deps: ProcessDeps;
  db: TestD1;
}> {
  const db = await createSeededTestD1();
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
 * Drive prepareAttempt to the CI-status fetch with the frozen clock placed
 * `leadMs` before the runner cutoff, and return the timeoutMs it passed.
 */
async function ciTimeoutFromPrepare(storedTimeoutMs?: string, leadMs = 60_000): Promise<number | undefined> {
  const h = createConsumerHarness();
  const { deps, db } = await makeDeps(h);
  if (storedTimeoutMs !== undefined) seedCiStatusTimeout(db, storedTimeoutMs);

  const payload = makePayload();
  registerGitOpsCommands(h.sandbox, payload);
  h.sandbox.resolvedSha = SHA;

  const ciCalls: Array<number | undefined> = [];
  h.fakeCommenter.getCiStatus = async (input) => {
    ciCalls.push(input.timeoutMs);
    return "green";
  };

  const prBody = prBodyCommand(TEST_OWNER, TEST_REPO, TEST_PR_NUMBER);
  const originalRun = h.fakeSandbox.runCommand;
  const ref = makeRef(payload);
  const runnerCutoff = ref.deadlineMs - attemptPostRunnerReserveMs(null);

  const step = await withFrozenClock(async (clock) => {
    h.fakeSandbox.runCommand = async (cmd, opts) => {
      if (cmd === prBody) {
        clock.now = runnerCutoff - leadMs;
        return { stdout: JSON.stringify({ body: "" }), stderr: "", exitCode: 0 };
      }
      return originalRun(cmd, opts);
    };
    return prepareAttempt(deps, ref);
  });

  if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
  expect(step.prepared.ciStatus).toBe("green");
  expect(ciCalls).toHaveLength(1);
  return ciCalls[0];
}

describe("prepare CI-status timeout from review.ci_status.timeout_ms", () => {
  test("passes the stored 800ms cap to getCiStatus when the runner cutoff has room", async () => {
    const timeoutMs = await ciTimeoutFromPrepare("800", 60_000);
    expect(timeoutMs).toBeLessThanOrEqual(800);
    expect(timeoutMs).toBe(800);
  });

  test("negative control: absent stored row falls back to the 2500ms default", async () => {
    const timeoutMs = await ciTimeoutFromPrepare(undefined, 60_000);
    expect(timeoutMs).toBe(2500);
  });
});
