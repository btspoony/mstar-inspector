import { beforeEach, describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

import {
  SHA,
  TEST_APP_ID,
  TEST_PR_NUMBER,
  TEST_OWNER,
  TEST_REPO,
  createSeededTestD1,
  registerGitOpsCommands,
} from "../helpers/consumer-fixtures";
import { createConsumerHarness, makePayload } from "../helpers/consumer-harness";
import { inlineWorkflowStep } from "../helpers/workflow-route";
import { createArtifactStore } from "../../src/store/artifact-store";
import { createFailureStore } from "../../src/store/failure-store";
import { createTargetsStore } from "../../src/dashboard/targets-store";
import { claimAttempt } from "../../src/store/review-checks";
import { MovedHeadError, claimReviewAttempt } from "../../src/pipeline/review-attempt";
import {
  deliveryKeyOf,
  listOwedSuccessors,
  recordSuccessorIntent,
  successorIntentOf,
} from "../../src/store/review-route-store";
import { reconcileReviewRoute } from "../../src/pipeline/route-reconcile";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import type { Scope } from "../../packages/shared/src/recheck-wire";
import type { Lease } from "../../src/store/finding-lifecycle";
import type { AttemptRef, CheckHandle, ProcessDeps } from "../../src/pipeline/review-attempt-execution";
import type { TestD1 } from "../store/helpers";
import type { D1Like } from "../../src/store/types";
const routeKv = { get: async () => null, put: async () => {}, delete: async () => {} };

const { runReviewAttemptWorkflow } = await import("../../src/workflow/review");
const { createReviewConsumer } = await import("../../src/pipeline/consumer");

const ATTEMPT_ID = "attempt-4d-successor";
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
let pendingWrites: Promise<unknown>[] = [];
beforeEach(() => {
  h = createConsumerHarness();
  pendingWrites = [];
});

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

async function makeDeps(db: TestD1): Promise<ProcessDeps> {
  return {
    env: await h.makeEnv({ DB: singleWriter(db) as never }),
    store: createArtifactStore(db as never),
    targets: createTargetsStore(db as never),
    failureStore: createFailureStore(db as never),
    appCommenters: new Map([
      [TEST_APP_ID, { commenter: h.fakeCommenter, fingerprint: "test-fingerprint", githubAppId: 424242 }],
    ]),
    createAppCommenter: () => h.fakeCommenter,
    log: h.testLog,
    getSandbox: h.overrides.getSandbox,
    selectPrHead: async () => null,
    findIncrementBase: async () => null,
    attemptCapMs: 900_000,
    runnerConfigs: new Map([
      [
        TEST_APP_ID,
        {
          appCfg: { keys: { opencode: ["sk-test"] }, modelChain: "opencode/deepseek-v4.1-flash" },
          modelOverrides: undefined,
          customProviders: undefined,
        },
      ],
    ]),
    checkSettlements: new Map(),
    credentials: new Map(),
    background: { waitUntil: (promise: Promise<unknown>) => pendingWrites.push(promise) },
  } as ProcessDeps;
}

async function seedOwnedCheck(db: TestD1): Promise<{ handle: CheckHandle }> {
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
    .prepare("SELECT id FROM review_checks WHERE id = ?")
    .get(claimed.attempt.identity.attemptId) as { id: string };
  return { handle: { ...HANDLE, attemptId: row.id } };
}

async function runMovedHead(
  db: TestD1,
  options: { dieOn?: string; onTerminalize?: () => void; enqueueThrows?: boolean } = {},
): Promise<{ successors: ReviewJobPayload[] }> {
  const payload = makePayload();
  registerGitOpsCommands(h.sandbox, payload);
  h.sandbox.resolvedSha = SHA;
  await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), { key: "rival-head-key", generation: 1 });
  const { handle } = await seedOwnedCheck(db);
  const deps = await makeDeps(db);
  deps.checks = {
    begin: async () => handle,
    terminalize: async () => {
      options.onTerminalize?.();
    },
  };
  const successors: ReviewJobPayload[] = [];
  const inline = inlineWorkflowStep();
  const inlineDo = inline.do.bind(inline) as (...args: unknown[]) => Promise<unknown>;
  const step = {
    ...inline,
    do: async (...args: unknown[]) => {
      if (options.dieOn === String(args[0])) throw new Error(`the host died during ${String(args[0])}`);
      return inlineDo(...args);
    },
  } as unknown as typeof inline;
  await runReviewAttemptWorkflow(deps, makeRef(payload), step, async (successor) => {
    if (options.enqueueThrows === true) throw new Error("review queue unavailable");
    successors.push(successor);
  });
  await Promise.allSettled(pendingWrites);
  return { successors };
}

function outboxRows(db: TestD1): Array<{ state: string; payload_json: string }> {
  return db.raw.query("SELECT state, payload_json FROM review_successors ORDER BY created_ms").all() as Array<{
    state: string;
    payload_json: string;
  }>;
}

describe("claim 3 — the outbox row precedes the moved-head settlement", () => {
  test("the successor intent exists at the instant the old Check is terminalized", async () => {
    const db = await createSeededTestD1();
    let rowsAtTerminalize: number | undefined;
    const { successors } = await runMovedHead(db, {
      onTerminalize: () => {
        rowsAtTerminalize = outboxRows(db).length;
      },
    });

    expect(rowsAtTerminalize).toBe(1);
    expect(successors).toHaveLength(1);
    expect(successors[0]!.head_sha).toBe(SHA);
    expect(outboxRows(db)).toHaveLength(1);
    expect(outboxRows(db)[0]!.state).toBe("delivered");
  });

  test("a host killed before the successor step leaves an owed row the recovery pass delivers", async () => {
    const db = await createSeededTestD1();
    const run = runMovedHead(db, { dieOn: "settle-failure" });
    await expect(run).rejects.toThrow(/died during settle-failure/);

    const owed = outboxRows(db);
    expect(owed).toHaveLength(1);
    expect(owed[0]!.state).toBe("owed");
    expect(h.successorEnqueues).toHaveLength(0);

    const sent: ReviewJobPayload[] = [];
    await reconcileReviewRoute(
      {
        DB: db as never,
        IDEMPOTENCY_KV: routeKv as never,
        REVIEW_QUEUE: { send: async (message: ReviewJobPayload) => void sent.push(message) } as never,
      },
      Date.now(),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.head_sha).toBe(SHA);
    expect(outboxRows(db)[0]!.state).toBe("delivered");
  });
});

describe("claim 4 — the dedupe key fences sends and names its owner", () => {
  test("the workflow sends the STORED winner, never its own rebuilt payload", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const intent = successorIntentOf(payload, SHA)!;
    const storedWinner: ReviewJobPayload = {
      ...intent.payload,
      attachDeliveryId: "stored-winner",
      head_at: "2000-01-01T00:00:00.000Z",
    };
    await recordSuccessorIntent(db as never, {
      dedupeKey: intent.dedupeKey,
      payload: storedWinner,
      nowMs: 1,
    });

    const { successors } = await runMovedHead(db);

    expect(successors).toHaveLength(1);
    expect(successors[0]!.attachDeliveryId).toBe("stored-winner");
    expect(successors[0]!.head_at).toBe("2000-01-01T00:00:00.000Z");
    expect(outboxRows(db)).toHaveLength(1);
    expect(outboxRows(db)[0]!.state).toBe("delivered");
  });

  test("a replay of one intent admits once; independent origins on the head are serialized, not collided", async () => {
    const db = await createSeededTestD1();
    const base = makePayload();
    const head = "feedfacefeedfacefeedfacefeedfacefeedface";
    const intent = successorIntentOf(base, head)!;

    await recordSuccessorIntent(db as never, { dedupeKey: intent.dedupeKey, payload: intent.payload, nowMs: 1 });
    const stored = await recordSuccessorIntent(db as never, {
      dedupeKey: intent.dedupeKey,
      payload: { ...intent.payload, attachDeliveryId: "another local build" },
      nowMs: 2,
    });
    expect(stored.payload).toEqual(intent.payload);
    expect(await listOwedSuccessors(db as never, 10)).toHaveLength(1);

    const started: AttemptRef[] = [];
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      startAttempt: async (_deps, ref) => {
        started.push(ref);
      },
    });
    await consumer(h.makeBatch(stored.payload));
    await consumer(h.makeBatch(stored.payload));
    expect(started).toHaveLength(1);

    const otherOrigin = successorIntentOf({ ...base, comment_id: 4242 }, head)!;
    expect(otherOrigin.dedupeKey).not.toBe(intent.dedupeKey);
    await consumer(h.makeBatch(otherOrigin.payload));
    expect(started).toHaveLength(1);
    expect(h.messageRetryCalls).toHaveLength(1);
  });

  test("the key names the App/target and the originating delivery", () => {
    const base = makePayload();
    const head = "feedfacefeedfacefeedfacefeedfacefeedface";

    expect(successorIntentOf(base, head)!.dedupeKey).toBe(successorIntentOf({ ...base }, head)!.dedupeKey);

    const otherOrigin = successorIntentOf({ ...base, comment_id: 4242 }, head)!;
    expect(otherOrigin.dedupeKey).not.toBe(successorIntentOf(base, head)!.dedupeKey);

    const otherApp = successorIntentOf(
      { ...base, botRef: { appId: "another-app", botId: "another-app" }, targetId: "target-another-app" },
      head,
    )!;
    expect(otherApp.dedupeKey).not.toBe(successorIntentOf(base, head)!.dedupeKey);

    expect(successorIntentOf(base, head)!.payload.head_at).toBeUndefined();
    expect(successorIntentOf(base, SHA)!.payload.head_at).toBe(base.head_at);
  });
});

describe("the successor's durable outcome", () => {
  function successorEvents(db: TestD1): Array<Record<string, unknown>> {
    const rows = db.raw
      .query("SELECT data_json FROM review_attempt_events WHERE event = 'workflow_successor_recorded' ORDER BY id")
      .all() as Array<{ data_json: string }>;
    return rows.map((row) => JSON.parse(row.data_json) as Record<string, unknown>);
  }

  test("an enqueued successor records the actual outcome and head", async () => {
    const db = await createSeededTestD1();
    await runMovedHead(db);
    await Promise.allSettled(pendingWrites);

    expect(successorEvents(db)).toEqual([{ outcome: "enqueued", head_sha: SHA }]);
  });

  test("a refused enqueue records the owed outcome and leaves the outbox owed", async () => {
    const db = await createSeededTestD1();
    const { successors } = await runMovedHead(db, { enqueueThrows: true });
    await Promise.allSettled(pendingWrites);

    expect(successors).toHaveLength(0);
    expect(successorEvents(db)).toEqual([{ outcome: "owed", head_sha: SHA }]);
    expect(outboxRows(db)[0]!.state).toBe("owed");
  });

  test("a moved head that never observed a head records none", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const deps = await makeDeps(db);
    const inline = inlineWorkflowStep();
    const inlineDo = inline.do.bind(inline) as (...args: unknown[]) => Promise<unknown>;
    const step = {
      ...inline,
      do: async (...args: unknown[]) => {
        if (String(args[0]) === "prepare") {
          throw new MovedHeadError(ATTEMPT_ID, "rival-head-key", "observed-key");
        }
        return inlineDo(...args);
      },
    } as unknown as typeof inline;

    await runReviewAttemptWorkflow(deps, makeRef(payload), step, async () => {});
    await Promise.allSettled(pendingWrites);

    expect(successorEvents(db)).toEqual([{ outcome: "none", head_sha: null }]);
    expect(outboxRows(db)).toHaveLength(0);
  });
});
