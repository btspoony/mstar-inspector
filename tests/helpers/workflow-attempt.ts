import type { ReviewJobPayload } from "../../src/contracts/review-job";
import type { AttemptRef, ProcessDeps } from "../../src/pipeline/review-attempt-execution";
import { createArtifactStore } from "../../src/store/artifact-store";
import { createFailureStore } from "../../src/store/failure-store";
import { createTargetsStore } from "../../src/dashboard/targets-store";
import type { D1Like } from "../../src/store/types";
import type { TestD1 } from "../store/helpers";
import type { ConsumerHarness } from "./consumer-harness";
import { createSeededTestD1, TEST_APP_ID, TEST_OWNER, TEST_PR_NUMBER, TEST_REPO } from "./consumer-fixtures";

const TEST_RUNNER_KEY = `${TEST_APP_ID}:${TEST_APP_ID}`;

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

/**
 * One workflow invocation's deps over the harness doubles. `share` reuses a
 * database, which models a second host addressing the same attempt.
 */
export async function makeWorkflowDeps(
  h: ConsumerHarness,
  share?: { db: TestD1 },
): Promise<{ deps: ProcessDeps; db: TestD1 }> {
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
    reviewInputUrls: {
      sign: async (key: string, expiresSeconds: number) => `https://r2.test/${key}?expires=${expiresSeconds}`,
    },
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

/** The admitted attempt's frozen reference, as the consumer hands it over. */
export function makeAttemptRef(payload: ReviewJobPayload, attemptId: string): AttemptRef {
  return {
    attemptId,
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
      attemptId,
      ttlSeconds: 900,
    },
    attempts: 1,
  };
}
