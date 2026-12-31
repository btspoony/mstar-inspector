import { beforeEach, describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

import type { WorkflowStep, WorkflowStepConfig, WorkflowStepContext } from "cloudflare:workers";
import {
  SHA,
  TEST_APP_ID,
  TEST_INSTALLATION_ID,
  TEST_KEY,
  TEST_OWNER,
  TEST_PR_NUMBER,
  TEST_REPO,
  createSeededTestD1,
} from "../helpers/consumer-fixtures";
import { createConsumerHarness, failureRows, makePayload } from "../helpers/consumer-harness";
import { createArtifactStore } from "../../src/store/artifact-store";
import { createFailureStore, type FailureStore } from "../../src/store/failure-store";
import { createTargetsStore } from "../../src/dashboard/targets-store";
import {
  beginAttemptSettlement,
  beginAttemptSettlementStatement,
  deadLetterSettlement,
  deliveryKeyOf,
  listAdoptionSettlements,
  listIncompleteSettlements,
  listLostReplyLaunchSettlements,
  listUnpublishedLaunchSettlements,
  markAttemptSettled,
  readAttemptHandoff,
  readReviewAttemptIdForPublication,
  recordAttemptObservation,
  recordReviewedHead,
  reserveAttemptHandoff,
  settlementRecordInsertStatement,
} from "../../src/store/review-route-store";
import { FAILURE_SUMMARIES } from "../../src/contracts/failure-codes";
import { APP_VERSION } from "../../src/version";
import { idemKey } from "../../src/contracts/idem";
import {
  HANDOFF_RECOVERY_AFTER_MS,
  ROUTE_RECOVERY_LIMIT,
  reconcileReviewRoute,
  type ReviewRouteLogFields,
} from "../../src/pipeline/route-reconcile";
import { LOST_REPLY_SETTLE_MIN_MS, REVIEW_ATTEMPT_CAP_MAX_MS } from "../../src/dashboard/runtime-config-store";
import { claimAttempt } from "../../src/store/review-checks";
import { acquireInflight } from "../../src/store/inflight-store";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import type { Scope } from "../../packages/shared/src/recheck-wire";
import type { AttemptRef, CheckSettlement, ProcessDeps } from "../../src/pipeline/review-attempt-execution";
import type { D1Like, D1StatementLike } from "../../src/store/types";
import type { TestD1 } from "../store/helpers";

const { runReviewAttemptWorkflow } = await import("../../src/workflow/review");
const { createReviewConsumer, priorAttemptStopEvidence } = await import("../../src/pipeline/consumer");
const { cleanupAttempt, settleAttemptFailure } = await import(
  "../../src/pipeline/review-attempt-execution"
);
const { claimReviewAttempt, claimReviewLaunch, sealGateSecrets } = await import(
  "../../src/pipeline/review-attempt"
);

const ATTEMPT_ID = "attempt-4d-settlement";
let h = createConsumerHarness();
beforeEach(() => {
  h = createConsumerHarness();
});

/** Every row of the review signal outbox (0167) this pass wrote. */
function signalRows(db: TestD1): Array<Record<string, unknown>> {
  return db.raw.query("SELECT * FROM review_signal_outbox ORDER BY event_id").all() as Array<
    Record<string, unknown>
  >;
}

/** The delivery-scoped abandonment rows one delivery holds (0 or 1). */
function abandonmentCount(db: TestD1, deliveryKey: string): number {
  const row = db.raw
    .prepare("SELECT COUNT(*) AS n FROM review_settlement_abandonments WHERE delivery_key = ?")
    .get(deliveryKey) as { n: number };
  return row.n;
}

function makeRef(payload: ReturnType<typeof makePayload>): AttemptRef {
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

async function makeDeps(db: TestD1, failureStore?: FailureStore): Promise<ProcessDeps> {
  return {
    env: await h.makeEnv({ DB: db as never }),
    store: createArtifactStore(db as never),
    targets: createTargetsStore(db as never),
    failureStore: failureStore ?? createFailureStore(db as never),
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
  } as ProcessDeps;
}

async function seedHandoff(db: TestD1, payload: ReturnType<typeof makePayload>): Promise<void> {
  await reserveAttemptHandoff(db as never, {
    deliveryKey: deliveryKeyOf(payload),
    attemptId: ATTEMPT_ID,
    payload,
    nowMs: 1_000,
    createdMs: 1_000,
    enqueuedMs: 0,
    deadlineMs: Date.now() + 900_000,
  });
}

function settledEffects(db: TestD1): string[] | null {
  const row = db.raw
    .prepare("SELECT settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
    .get(ATTEMPT_ID) as { settled_effects: string | null } | null;
  return row?.settled_effects === null || row === null ? null : (JSON.parse(row.settled_effects) as string[]);
}

function settlementOf(db: TestD1, deliveryKey: string): { settled_ms: number | null; settled_effects: string | null } {
  return db.raw
    .prepare("SELECT settled_ms, settled_effects FROM review_attempt_handoffs WHERE delivery_key = ?")
    .get(deliveryKey) as { settled_ms: number | null; settled_effects: string | null };
}

function settledMark(db: TestD1): number | null {
  const row = db.raw
    .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
    .get(ATTEMPT_ID) as { settled_ms: number | null } | null;
  return row?.settled_ms ?? null;
}

/** The launch row's capacity-revocation instant: the arm an expired admission row needs. */

/**
 * A database whose settlement-record insert refuses when a batch executes it —
 * only that statement, so the batch stays atomic and the fault is exercised from
 * inside its transaction.
 */
function insertFaults(db: TestD1): D1Like {
  const wrap = (sql: string, st: D1StatementLike): D1StatementLike => ({
    bind: (...values: unknown[]) => wrap(sql, st.bind(...values)),
    first: () => st.first(),
    all: () => st.all(),
    run: async () => {
      if (sql.includes("INSERT INTO review_failures")) throw new Error("insert unavailable");
      return st.run();
    },
  });
  return {
    prepare: (sql: string) => wrap(sql, db.prepare(sql)),
    batch: (statements: D1StatementLike[]) => db.batch(statements),
    raw: db.raw,
  } as unknown as D1Like;
}

/**
 * A database whose settle-once MARK write refuses when it executes — only that
 * statement (`SET … settled_ms = CASE`); every other statement, including the
 * release batch's, runs normally.
 */
function markWriteFaults(db: TestD1): D1Like {
  const wrap = (sql: string, st: D1StatementLike): D1StatementLike => ({
    bind: (...values: unknown[]) => wrap(sql, st.bind(...values)),
    first: () => st.first(),
    all: () => st.all(),
    run: async () => {
      if (sql.includes("settled_ms = CASE")) throw new Error("D1 mark write failed");
      return st.run();
    },
  });
  return {
    prepare: (sql: string) => wrap(sql, db.prepare(sql)),
    batch: (statements: D1StatementLike[]) => db.batch(statements),
    raw: db.raw,
  } as unknown as D1Like;
}
/**
 * A database whose delivery-abandonment write refuses when the batch executes —
 * only that statement, so the failure record, the fairness take and the mark run
 * normally and the fault is exercised from inside the settlement's own batch.
 */
function abandonmentWriteFaults(db: TestD1, attemptPrefix = ""): D1Like {
  type Tagged = D1StatementLike & { abandonedAttempt?: string };
  const wrap = (sql: string, st: D1StatementLike, attempt?: string): Tagged => ({
    abandonedAttempt: attempt,
    bind: (...values: unknown[]) => {
      const bound =
        sql.includes("INSERT INTO review_settlement_abandonments") ? String(values[0]) : attempt;
      return wrap(sql, st.bind(...values), bound);
    },
    first: () => st.first(),
    all: () => st.all(),
    run: async () => {
      if (attempt !== undefined && attempt.startsWith(attemptPrefix)) {
        throw new Error("abandonment write failed");
      }
      return st.run();
    },
  });
  return {
    prepare: (sql: string) => wrap(sql, db.prepare(sql)),
    batch: async (statements: D1StatementLike[]) => {
      if (
        statements.some(
          (statement) => (statement as Tagged).abandonedAttempt?.startsWith(attemptPrefix) === true,
        )
      ) {
        throw new Error("abandonment write failed");
      }
      return db.batch(statements);
    },
    raw: db.raw,
  } as unknown as D1Like;
}

function revokedAt(db: TestD1, attemptId: string): number | null {
  const row = db.raw
    .prepare("SELECT revoked_ms FROM review_launches WHERE attempt_id = ?")
    .get(attemptId) as { revoked_ms: number | null } | null;
  return row?.revoked_ms ?? null;
}

function stepHost(options: { failOn?: string; dieOn?: string; inFlight?: boolean } = {}): {
  step: WorkflowStep;
  runs: string[];
} {
  const runs: string[] = [];
  const step = {
    do: async (name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> => {
      const config = (typeof configOrCallback === "function" ? {} : configOrCallback) as
        | WorkflowStepConfig
        | undefined;
      const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
        ctx: WorkflowStepContext,
      ) => Promise<unknown>;
      runs.push(name);
      if (options.failOn === name) throw new Error(`${name} failed before it did any work`);
      if (options.dieOn === name) {
        if (options.inFlight === true) {
          void callback({ step: { name, count: 0 }, attempt: 0, config: {} } as WorkflowStepContext);
        }
        throw new Error(`the host died during ${name}`);
      }
      const limit = config?.retries?.limit ?? 0;
      let lastError: unknown;
      for (let attempt = 0; attempt <= limit; attempt += 1) {
        try {
          return await callback({ step: { name, count: attempt }, attempt, config: {} } as WorkflowStepContext);
        } catch (err) {
          lastError = err;
        }
      }
      throw lastError;
    },
    sleep: async () => {},
    sleepUntil: async () => {},
    waitForEvent: async () => {
      throw Object.assign(new Error("the in-place workflow step does not wait for events"), {
        name: "WorkflowTimeoutError",
      });
    },
  } as unknown as WorkflowStep;
  return { step, runs };
}

describe("claim 2 — the mark proves completion, not entry", () => {
  test("the settlement's first durable effect lands while the mark is still absent", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedHandoff(db, payload);
    const real = createFailureStore(db as never);
    let markWhenRowLanded: number | null | undefined;
    const deps = await makeDeps(db, {
      ...real,
      record: async (input) => {
        markWhenRowLanded = settledMark(db);
        await real.record(input);
      },
    });
    await runReviewAttemptWorkflow(deps, makeRef(payload), stepHost({ failOn: "prepare" }).step, async () => {});

    expect(markWhenRowLanded).toBeNull();
    expect(failureRows(db)).toHaveLength(1);
    expect(settledMark(db)).toEqual(expect.any(Number));
  });

  test("a host killed inside the settlement leaves no mark, and the resumed run settles", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedHandoff(db, payload);
    const hungWrite = Promise.withResolvers<void>();
    const hung = {
      ...createFailureStore(db as never),
      record: () => hungWrite.promise,
    };
    await expect(
      runReviewAttemptWorkflow(
        await makeDeps(db, hung),
        makeRef(payload),
        stepHost({ failOn: "prepare", dieOn: "settle-failure", inFlight: true }).step,
        async () => {},
      ),
    ).rejects.toThrow(/died during settle-failure/);

    expect(failureRows(db)).toHaveLength(0);
    expect(settledMark(db)).toBeNull();

    await runReviewAttemptWorkflow(
      await makeDeps(db),
      makeRef(payload),
      stepHost({ failOn: "prepare" }).step,
      async () => {},
    );
    expect(failureRows(db)).toHaveLength(1);
    expect(settledMark(db)).toEqual(expect.any(Number));
  });

  test("a completed settlement is not repeated when the step is re-executed", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedHandoff(db, payload);
    await runReviewAttemptWorkflow(
      await makeDeps(db),
      makeRef(payload),
      stepHost({ failOn: "prepare" }).step,
      async () => {},
    );
    const afterFirst = failureRows(db).length;
    expect(afterFirst).toBe(1);

    const host = stepHost({ failOn: "prepare" });
    await runReviewAttemptWorkflow(await makeDeps(db), makeRef(payload), host.step, async () => {});
    expect(host.runs).toContain("settle-failure");
    expect(failureRows(db)).toHaveLength(afterFirst);
  });

  test("a rejected failure-row write leaves no completion mark, and the replay writes it", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedHandoff(db, payload);
    const broken = {
      ...createFailureStore(db as never),
      record: async () => {
        throw new Error("D1 unavailable");
      },
    };
    await expect(
      runReviewAttemptWorkflow(await makeDeps(db, broken), makeRef(payload), stepHost({ failOn: "prepare" }).step, async () => {}),
    ).rejects.toThrow();

    expect(failureRows(db)).toHaveLength(0);
    expect(settledMark(db)).toBeNull();

    await runReviewAttemptWorkflow(
      await makeDeps(db),
      makeRef(payload),
      stepHost({ failOn: "prepare" }).step,
      async () => {},
    );
    expect(failureRows(db)).toHaveLength(1);
    expect(settledMark(db)).toEqual(expect.any(Number));
  });

  test("a lost claim stamp is recorded on the mark, not swallowed, and a replay finishes it", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedHandoff(db, payload);
    h.kvState.putError = new Error("KV unavailable");
    await expect(
      runReviewAttemptWorkflow(await makeDeps(db), makeRef(payload), stepHost({ failOn: "prepare" }).step, async () => {}),
    ).rejects.toThrow();

    expect(failureRows(db).length).toBeGreaterThanOrEqual(1);
    expect(settledEffects(db)).toEqual(["failure-row"]);
    expect(settledMark(db)).toBeNull();

    h.kvState.putError = undefined;
    await runReviewAttemptWorkflow(
      await makeDeps(db),
      makeRef(payload),
      stepHost({ failOn: "prepare" }).step,
      async () => {},
    );
    expect(settledEffects(db)).toEqual(["claim-stamp", "failure-row"]);
    expect(settledMark(db)).toEqual(expect.any(Number));
  });

  test("the recovery pass finishes a settlement that outlived the step and the instance", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const key = deliveryKeyOf(payload);
    await seedHandoff(db, payload);
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = ?, settled_effects = ? WHERE delivery_key = ?")
      .run(1_000, null, key);
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms, failed_at_ms, result_outcome)
         VALUES (?, 'failed', ?, ?, ?, 'failed')`,
      )
      .run(ATTEMPT_ID, 900, 950, 990);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, 1_000 + 60_000);
    expect(failureRows(db)).toHaveLength(0);
    expect(settledMark(db)).toBeNull();

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, 1_000 + 5 * 60_000 + 1);
    expect(failureRows(db)).toHaveLength(1);
    expect(String(failureRows(db)[0]!.error)).toContain("settlement replay");
    // The claim obligation is the delivery-scoped D1 fact; no replayer writes
    // the head-wide KV key.
    expect(h.kvPuts.filter((put) => put.value === "failed")).toEqual([]);
    expect(abandonmentCount(db, key)).toBe(1);
    expect(settledMark(db)).toEqual(expect.any(Number));
    expect(settledEffects(db)).toEqual(["claim-stamp", "failure-row"]);

    const rowsAfter = failureRows(db).length;
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, 1_000 + 10 * 60_000);
    expect(failureRows(db)).toHaveLength(rowsAfter);
  });

  // The bounded retry lane (I-000709): a settlement whose observation read
  // keeps faulting must not consume the pass's whole batch ahead of newer
  // work. The seeded shape is the defect itself: more permanently faulting
  // rows than the 25-row limit, plus one healthy row behind them all.
  const FAULT_READ_MARKER = "FROM review_attempt_handoffs WHERE attempt_id = ?";
  // Per-pass record of which rows the pass actually attempted: every faulting
  // observation read appends the attempt id in selection order before it
  // throws. The tests drain `attempts` between passes, so "read in pass 1" and
  // "read again in pass 2" are separately provable — a cumulative count could
  // not tell a pass reading a row twice from a retry.
  function faultingObservationReads(db: TestD1, faultAttempts: Set<string>, attempts: string[]): TestD1 {
    return {
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        if (!sql.includes(FAULT_READ_MARKER)) return stmt;
        return {
          bind(...values: unknown[]) {
            const attemptId = String(values[0]);
            if (faultAttempts.has(attemptId)) {
              attempts.push(attemptId);
              throw new Error("injected: the observation read faulted");
            }
            return stmt.bind(...values);
          },
          first: stmt.first.bind(stmt),
          all: stmt.all.bind(stmt),
          run: stmt.run.bind(stmt),
        } as D1StatementLike;
      },
      batch: (statements) => db.batch(statements),
      raw: db.raw,
    } as TestD1;
  }
  async function seedSettlementRow(db: TestD1, index: number, settlingMs: number): Promise<string> {
    // 40 distinct hex chars per index — the delivery key needs a distinct head.
    const headSha = String(index).padStart(4, "0").repeat(10);
    const payload = makePayload({ head_sha: headSha });
    const attemptId = `attempt-fair-${index}`;
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId,
      payload,
      nowMs: 900,
      createdMs: 900,
      enqueuedMs: 0,
      deadlineMs: Date.now() + 600_000,
    });
    db.raw.prepare("UPDATE review_attempt_handoffs SET settling_ms = ? WHERE attempt_id = ?").run(settlingMs, attemptId);
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms, failed_at_ms, result_outcome)
         VALUES (?, 'failed', 890, 895, 899, 'failed')`,
      )
      .run(attemptId);
    return attemptId;
  }
  // Raw bun:sqlite row of the handoffs table — the shape the tests seed themselves.
  type StampRow = { settle_attempt_ms: number | null; settled_ms: number | null };
  function stampOf(db: TestD1, attemptId: string): StampRow {
    const row = db.raw.prepare("SELECT settle_attempt_ms, settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?").get(attemptId) as StampRow | null;
    if (row === null) throw new Error(`fixture: the seeded settlement row ${attemptId} is missing`);
    return row;
  }

  test("a stalled majority cannot starve the healthy settlement (two passes, I-000709)", async () => {
    const db = await createSeededTestD1();
    const faultIdsInOrder: string[] = [];
    const attempts: string[] = [];
    for (let index = 0; index < ROUTE_RECOVERY_LIMIT + 1; index++) {
      faultIdsInOrder.push(await seedSettlementRow(db, index, 900 + index));
    }
    const healthyId = await seedSettlementRow(db, 99, 950);
    const env = await h.makeEnv({ DB: faultingObservationReads(db, new Set(faultIdsInOrder), attempts) as never });
    const queue = { send: async () => {} };
    const now = 1_000 + 5 * 60_000 + 1;

    // Pass 1: the batch is exactly the 25 oldest unattempted faulting rows,
    // in selection order — the healthy row is reached only when a later pass
    // re-orders attempted rows behind unattempted ones.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, now);
    const pass1 = attempts.splice(0);
    expect(pass1).toEqual(faultIdsInOrder.slice(0, ROUTE_RECOVERY_LIMIT));
    expect(stampOf(db, healthyId).settle_attempt_ms).toBeNull();
    expect(stampOf(db, healthyId).settled_ms).toBeNull();

    // Pass 2 — the documented bound: unattempted rows go first, so the
    // healthy row settles while every faulting row is still owed.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, now);
    expect(stampOf(db, healthyId).settled_ms).not.toBeNull();
    const settled = db.raw.prepare("SELECT settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?").get(healthyId) as {
      settled_effects: string;
    };
    const effects = JSON.parse(settled.settled_effects) as string[];
    expect(effects).toEqual(expect.arrayContaining(["failure-row", "claim-stamp"]));
    for (const faultId of faultIdsInOrder) {
      expect(stampOf(db, faultId).settle_attempt_ms).not.toBeNull();
      expect(stampOf(db, faultId).settled_ms).toBeNull();
    }
  });

  test("a persistently faulting row is retried after the others, never dropped (I-000709)", async () => {
    const db = await createSeededTestD1();
    const faultIds = new Set<string>();
    const attempts: string[] = [];
    for (let index = 0; index < ROUTE_RECOVERY_LIMIT + 1; index++) {
      faultIds.add(await seedSettlementRow(db, index, 900 + index));
    }
    const env = await h.makeEnv({ DB: faultingObservationReads(db, faultIds, attempts) as never });
    const queue = { send: async () => {} };
    const now = 1_000 + 5 * 60_000 + 1;

    // Pass 1: exactly the 25 oldest rows take their turn; the newest faulting
    // row is beyond the limit and is not attempted yet.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, now);
    const newest = `attempt-fair-${ROUTE_RECOVERY_LIMIT}`;
    const pass1 = attempts.splice(0);
    expect(pass1).toHaveLength(ROUTE_RECOVERY_LIMIT);
    expect(pass1).not.toContain(newest);

    // Pass 2: the previously unattempted row takes the first slot — every
    // stamp-less row leads — and the oldest faulting row is read AGAIN behind
    // it: retried after the others, never dropped.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, now);
    const pass2 = attempts.splice(0);
    expect(pass2.at(0)).toBe(newest);
    expect(pass2.at(1)).toBe("attempt-fair-0");
    for (const faultId of faultIds) {
      expect(stampOf(db, faultId).settled_ms).toBeNull();
    }
  });

  test("two settlement executions accumulate their effects instead of overwriting each other", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const key = deliveryKeyOf(payload);
    await seedHandoff(db, payload);

    await markAttemptSettled(db as never, key, ["failure-row"], ["failure-row", "claim-stamp"], 2_000);
    expect(settledEffects(db)).toEqual(["failure-row"]);
    expect(settledMark(db)).toBeNull();

    await markAttemptSettled(db as never, key, ["claim-stamp"], ["failure-row", "claim-stamp"], 3_000);
    expect(settledEffects(db)).toEqual(["claim-stamp", "failure-row"]);
    expect(settledMark(db)).toEqual(3_000);

    await markAttemptSettled(db as never, key, [], ["failure-row", "claim-stamp"], 4_000);
    expect(settledEffects(db)).toEqual(["claim-stamp", "failure-row"]);
    expect(settledMark(db)).toEqual(3_000);
  });

  test("the pass refuses an unknown paid state and a skipped delivery before writing anything", async () => {
    const db = await createSeededTestD1();
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const now = 1_000 + 5 * 60_000 + 1;

    /** A settlement the dead host STARTED, with the effects it already landed. */
    async function seedRefused(attemptId: string, effects: string | null): Promise<void> {
      const payload = makePayload({ head_sha: attemptId.padEnd(40, "0") });
      await reserveAttemptHandoff(db as never, {
        deliveryKey: deliveryKeyOf(payload),
        attemptId,
        payload,
        nowMs: 1_000,
        createdMs: 1_000,
        enqueuedMs: 0,
        deadlineMs: now + 600_000,
      });
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET settling_ms = 1_000, settled_effects = ? WHERE attempt_id = ?")
        .run(effects, attemptId);
    }

    // note: The four refusals the contract names: an unknown paid state (launched,
    // no outcome), a delivery that never provisioned, an abandoned launch, and a
    // landed `skip` that belongs to the successor outbox.
    await seedRefused("attempt-unknown", null);
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms)
         VALUES (?, 'launched', ?, ?)`,
      )
      .run("attempt-unknown", 900, 950);
    await seedRefused("attempt-provisioned", null);
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms)
         VALUES (?, 'provisioned', ?)`,
      )
      .run("attempt-provisioned", 900);
    await seedRefused("attempt-abandoned", null);
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, abandoned_at_ms)
         VALUES (?, 'abandoned', ?, ?)`,
      )
      .run("attempt-abandoned", 900, 950);
    await seedRefused("attempt-skip", '["skip"]');

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, now);

    expect(failureRows(db)).toHaveLength(0);
    expect(h.kvPuts).toHaveLength(0);
    const rows = db.raw
      .query(
        `SELECT settled_ms, settle_attempt_ms, settlement_dead_letter
           FROM review_attempt_handoffs ORDER BY rowid`,
      )
      .all() as Array<{
      settled_ms: number | null;
      settle_attempt_ms: number | null;
      settlement_dead_letter: string | null;
    }>;
    expect(rows).toHaveLength(4);
    // note: Refusal happens BEFORE the fairness stamp: a refused row is not this
    // pass's attempt, so it is neither reordered nor mutated by being selected.
    for (const row of rows) {
      expect(row).toEqual({ settled_ms: null, settle_attempt_ms: null, settlement_dead_letter: null });
    }

    // note: The selector excludes every refused shape, so none can take a bounded
    // batch slot; the route's pre-stamp refusals remain the race-time defence.
    expect(await listIncompleteSettlements(db, { settlingBeforeMs: now, limit: ROUTE_RECOVERY_LIMIT })).toEqual([]);
  });

  test("no mark completes over an open Check; the pass finishes it once the Check is terminal", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const key = deliveryKeyOf(payload);
    const scope: Scope = {
      appId: TEST_APP_ID,
      installationId: 123,
      owner: TEST_OWNER,
      repo: TEST_REPO,
      prNumber: TEST_PR_NUMBER,
    };
    const claimed = await claimAttempt(db as never, {
      scope,
      githubAppId: 424242,
      headSha: payload.head_sha!,
      triggeredBy: "pull_request",
      action: "opened",
      holder: "consumer:attempt-open-check",
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`the test could not create the Check: ${claimed.kind}`);
    const identity = claimed.attempt.identity;
    const checkKey = (
      db.raw.query("SELECT attempt_key FROM review_checks WHERE id = ?").get(identity.attemptId) as {
        attempt_key: string;
      }
    ).attempt_key;
    await reserveAttemptHandoff(db as never, {
      deliveryKey: key,
      attemptId: identity.attemptId,
      payload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: Date.now() + 600_000,
    });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = ? WHERE delivery_key = ?")
      .run(1_000, key);
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, attempt_key, attempt_generation, state, claimed_at_ms, launched_at_ms, failed_at_ms, result_outcome)
         VALUES (?, ?, ?, 'failed', ?, ?, ?, 'failed')`,
      )
      .run(identity.attemptId, checkKey, identity.generation, 900, 950, 990);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, 1_000 + 5 * 60_000 + 1);
    expect(failureRows(db)).toHaveLength(1);
    expect(JSON.parse(settlementOf(db, key).settled_effects!)).toEqual(["claim-stamp", "failure-row"]);
    expect(settlementOf(db, key).settled_ms).toBeNull();

    db.raw
      .prepare("UPDATE review_checks SET terminal_ms = ?, recovery_state = 'done', observed = desired WHERE id = ?")
      .run(Date.now(), claimed.attempt.identity.attemptId);
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, 1_000 + 10 * 60_000);
    expect(JSON.parse(settlementOf(db, key).settled_effects!)).toEqual(["check", "claim-stamp", "failure-row"]);
    expect(settlementOf(db, key).settled_ms).toEqual(expect.any(Number));

    const rows = failureRows(db).length;
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, 1_000 + 15 * 60_000);
    expect(failureRows(db)).toHaveLength(rows);
  });

  /** Claims a Check and returns the attempt identity the handoff/launch carry. */
  async function claimForCheck(
    db: TestD1,
    payload: ReviewJobPayload,
    holder: string,
  ): Promise<{ attemptId: string; checkKey: string; generation: number }> {
    const scope: Scope = {
      appId: TEST_APP_ID,
      installationId: 123,
      owner: TEST_OWNER,
      repo: TEST_REPO,
      prNumber: TEST_PR_NUMBER,
    };
    const claimed = await claimAttempt(db as never, {
      scope,
      githubAppId: 424242,
      headSha: payload.head_sha!,
      triggeredBy: "pull_request",
      action: "opened",
      holder,
      nowMs: Date.now(),
      executionDeadlineMs: Date.now() + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`the test could not create the Check: ${claimed.kind}`);
    // Raw bun:sqlite read of a column the fixture just wrote.
    const checkRow = db.raw
      .query("SELECT attempt_key FROM review_checks WHERE id = ?")
      .get(claimed.attempt.identity.attemptId) as { attempt_key: string } | null;
    if (checkRow === null) throw new Error("the test's Check row disappeared");
    return {
      attemptId: claimed.attempt.identity.attemptId,
      checkKey: checkRow.attempt_key,
      generation: claimed.attempt.identity.generation,
    };
  }

  /** The settlement a dead host started, over an attempt whose launch froze a Check pair. */
  async function startSettlementOverCheck(
    db: TestD1,
    payload: ReviewJobPayload,
    attempt: { attemptId: string; checkKey: string; generation: number },
  ): Promise<string> {
    const key = deliveryKeyOf(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: key,
      attemptId: attempt.attemptId,
      payload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: Date.now() + 600_000,
    });
    db.raw.prepare("UPDATE review_attempt_handoffs SET settling_ms = ? WHERE delivery_key = ?").run(1_000, key);
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, attempt_key, attempt_generation, state, claimed_at_ms, launched_at_ms, failed_at_ms, result_outcome)
         VALUES (?, ?, ?, 'failed', ?, ?, ?, 'failed')`,
      )
      .run(attempt.attemptId, attempt.checkKey, attempt.generation, 900, 950, 990);
    return key;
  }

  test("a locally abandoned Check never completes the mark and dead-letters the settlement", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attempt = await claimForCheck(db, payload, "consumer:attempt-local-abandoned");
    const key = await startSettlementOverCheck(db, payload, attempt);
    // note: `markCheckLocalError` / `parkCheckCorrection` set `terminal_ms` with
    // 'local-error': the row is parked, never concluded remotely.
    db.raw
      .prepare("UPDATE review_checks SET terminal_ms = ?, recovery_state = 'local-error' WHERE id = ?")
      .run(Date.now(), attempt.attemptId);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const now = 1_000 + 5 * 60_000 + 1;

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, now);

    expect(failureRows(db)).toHaveLength(1);
    const row = db.raw
      .prepare(
        `SELECT settled_ms, settled_effects, settling_ms, settlement_dead_letter
           FROM review_attempt_handoffs WHERE delivery_key = ?`,
      )
      .get(key) as {
      settled_ms: number | null;
      settled_effects: string;
      settling_ms: number | null;
      settlement_dead_letter: string | null;
    };
    expect(row).toEqual({
      settled_ms: null,
      settled_effects: '["claim-stamp","failure-row"]',
      settling_ms: null,
      settlement_dead_letter: "check-local-abandoned",
    });
    // note: The named row left the selection set; no later pass spends a slot on it.
    expect(await listIncompleteSettlements(db, { settlingBeforeMs: now, limit: ROUTE_RECOVERY_LIMIT })).toEqual([]);
  });

  /**
   * The Check reopens between the plan's read of the attempt's frozen pair and
   * the settlement UPDATE. Only a write that re-evaluates the proof itself
   * refuses to certify a conclusion the plan could still have believed.
   */
  function checkReopensAfterThePlanRead(db: TestD1): D1Like {
    let reopened = false;
    const reopen = (): void => {
      if (reopened) return;
      reopened = true;
      db.raw
        .prepare("UPDATE review_checks SET terminal_ms = NULL, recovery_state = 'pending' WHERE attempt_key IS NOT NULL")
        .run();
    };
    const wrap = (sql: string, statement: D1StatementLike): D1StatementLike => ({
      bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
      first: async <T = Record<string, unknown>>() => {
        const row = await statement.first<T>();
        if (sql.includes("SELECT attempt_key, attempt_generation FROM review_launches")) reopen();
        return row;
      },
      all: async <T = Record<string, unknown>>() => {
        const rows = await statement.all<T>();
        if (sql.includes("SELECT attempt_key, attempt_generation FROM review_launches")) reopen();
        return rows;
      },
      run: () => statement.run(),
    });
    return {
      prepare: (sql: string) => wrap(sql, db.prepare(sql)),
      batch: (statements: D1StatementLike[]) => db.batch(statements),
      raw: db.raw,
    } as unknown as D1Like;
  }

  test("a Check reopened between plan and write is not certified", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attempt = await claimForCheck(db, payload, "consumer:attempt-reopened-check");
    const key = await startSettlementOverCheck(db, payload, attempt);
    db.raw
      .prepare("UPDATE review_checks SET terminal_ms = ?, recovery_state = 'done', observed = desired WHERE id = ?")
      .run(Date.now(), attempt.attemptId);
    const env = await h.makeEnv({ DB: checkReopensAfterThePlanRead(db) as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, 1_000 + 5 * 60_000 + 1);

    // note: The plan read saw a remotely observed Check; the write ran after it
    // reopened. Certification comes from the write, so nothing is certified.
    expect(JSON.parse(settlementOf(db, key).settled_effects!)).not.toContain("check");
    expect(settlementOf(db, key).settled_ms).toBeNull();
  });

  /**
   * The regression the earlier case cannot reach: a settlement that already
   * STORED `check` while another effect was still owed, then lost its proof.
   * The stored value is an earlier write's claim, so the current write must
   * discard it before re-deriving the proof.
   */
  test("a Check that reopens after its earlier settlement write is not certified", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attempt = await claimForCheck(db, payload, "consumer:attempt-stored-check-reopened");
    const key = await startSettlementOverCheck(db, payload, attempt);
    // note: A prior settlement write landed `check` while the claim stamp was
    // still owed; the Check was remotely observed then and reopens now.
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settled_effects = ? WHERE delivery_key = ?")
      .run('["check"]', key);
    db.raw
      .prepare("UPDATE review_checks SET terminal_ms = ?, recovery_state = 'done', observed = desired WHERE id = ?")
      .run(Date.now(), attempt.attemptId);
    const env = await h.makeEnv({ DB: checkReopensAfterThePlanRead(db) as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, 1_000 + 5 * 60_000 + 1);

    // note: The remaining effects land, but `check` is neither carried over from
    // the earlier write nor re-observed: the settlement cannot complete.
    expect(settlementOf(db, key).settled_ms).toBeNull();
    expect(JSON.parse(settlementOf(db, key).settled_effects!)).toEqual(["claim-stamp", "failure-row"]);
    const row = db.raw
      .prepare("SELECT settling_ms, settlement_dead_letter FROM review_attempt_handoffs WHERE delivery_key = ?")
      .get(key) as { settling_ms: number | null; settlement_dead_letter: string | null };
    // note: `absent` proof has no dead-letter arm: the check reconciler still owns it.
    expect(row).toEqual({ settling_ms: 1_000, settlement_dead_letter: null });
  });

  /**
   * The dead letter is a disposition about a missing set, so it cannot trust the
   * read that chose the arm: the write itself re-evaluates the arm's condition.
   * Here the Check reopens between that read and the guarded UPDATE.
   */
  function checkReopensAfterTheProofRead(db: TestD1): D1Like {
    let reopened = false;
    const reopen = (): void => {
      if (reopened) return;
      reopened = true;
      db.raw
        .prepare("UPDATE review_checks SET terminal_ms = NULL, recovery_state = 'pending' WHERE attempt_key IS NOT NULL")
        .run();
    };
    const wrap = (sql: string, statement: D1StatementLike): D1StatementLike => ({
      bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
      first: async <T = Record<string, unknown>>() => {
        const row = await statement.first<T>();
        if (sql.includes("END AS proof")) reopen();
        return row;
      },
      all: async <T = Record<string, unknown>>() => {
        const rows = await statement.all<T>();
        if (sql.includes("END AS proof")) reopen();
        return rows;
      },
      run: () => statement.run(),
    });
    return {
      prepare: (sql: string) => wrap(sql, db.prepare(sql)),
      batch: (statements: D1StatementLike[]) => db.batch(statements),
      raw: db.raw,
    } as unknown as D1Like;
  }

  test("a Check that reopens between the proof read and the dead letter writes nothing", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attempt = await claimForCheck(db, payload, "consumer:attempt-dead-letter-race");
    const key = await startSettlementOverCheck(db, payload, attempt);
    // note: The settlement already landed `check` (the Check was observed), and
    // only the head-wide stamp it may not own is still missing.
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settled_effects = ? WHERE delivery_key = ?")
      .run('["check","failure-row"]', key);
    db.raw
      .prepare("UPDATE review_checks SET terminal_ms = ?, recovery_state = 'remote-unconfirmed' WHERE id = ?")
      .run(Date.now(), attempt.attemptId);
    const env = await h.makeEnv({ DB: checkReopensAfterTheProofRead(db) as never });
    const queue = { send: async () => {} };
    const now = 1_000 + 5 * 60_000 + 1;

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, now);

    // note: The proof read said `remote-observed`, so the stamp arm was chosen;
    // the Check reopened before the UPDATE, so the arm no longer names the whole
    // missing set. Nothing is disposed of, and the row stays selected.
    const row = db.raw
      .prepare(
        `SELECT settled_ms, settled_effects, settling_ms, settlement_dead_letter
           FROM review_attempt_handoffs WHERE delivery_key = ?`,
      )
      .get(key) as {
      settled_ms: number | null;
      settled_effects: string;
      settling_ms: number | null;
      settlement_dead_letter: string | null;
    };
    expect(row).toEqual({
      settled_ms: null,
      settled_effects: '["check","failure-row"]',
      settling_ms: 1_000,
      settlement_dead_letter: null,
    });
    expect(
      (await listIncompleteSettlements(db, { settlingBeforeMs: now, limit: ROUTE_RECOVERY_LIMIT })).map(
        (handoff) => handoff.attemptId,
      ),
    ).toEqual([attempt.attemptId]);
  });

  /**
   * The refusal marker can appear AFTER the effect plan was read; it then owes
   * the round's attribution and, when its duty shipped a failure, the recheck
   * row. The arm's guarded write must see that fuller missing set.
   */
  function refusalAppearsAfterTheProofRead(db: TestD1, attemptId: string, nowMs: number): D1Like {
    let inserted = false;
    const insertMarker = (): void => {
      if (inserted) return;
      inserted = true;
      db.raw
        .prepare("INSERT INTO review_refusal_pending (attempt_id, created_ms) VALUES (?, ?)")
        .run(attemptId, nowMs);
    };
    const wrap = (sql: string, statement: D1StatementLike): D1StatementLike => ({
      bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
      first: async <T = Record<string, unknown>>() => {
        const row = await statement.first<T>();
        if (sql.includes("END AS proof")) insertMarker();
        return row;
      },
      all: async <T = Record<string, unknown>>() => {
        const rows = await statement.all<T>();
        if (sql.includes("END AS proof")) insertMarker();
        return rows;
      },
      run: () => statement.run(),
    });
    return {
      prepare: (sql: string) => wrap(sql, db.prepare(sql)),
      batch: (statements: D1StatementLike[]) => db.batch(statements),
      raw: db.raw,
    } as unknown as D1Like;
  }

  test("a refusal that appears after the plan read keeps the dead letter out", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attempt = await claimForCheck(db, payload, "consumer:attempt-dead-letter-refusal");
    const key = await startSettlementOverCheck(db, payload, attempt);
    // note: The settlement already landed `check` and the failure row; only the
    // head-wide stamp it may not own was missing when the plan was read.
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settled_effects = ? WHERE delivery_key = ?")
      .run('["check","failure-row"]', key);
    db.raw
      .prepare("UPDATE review_checks SET terminal_ms = ?, recovery_state = 'remote-unconfirmed' WHERE id = ?")
      .run(Date.now(), attempt.attemptId);
    const now = 1_000 + 5 * 60_000 + 1;
    // note: The arm is preserved for a caller that cannot record the delivery-scoped
    // abandonment (the route itself now always can, and completes instead). The
    // marker is inserted DURING the proof read, after the plan saw none.
    expect(
      await deadLetterSettlement(
        refusalAppearsAfterTheProofRead(db, attempt.attemptId, now),
        { attemptId: attempt.attemptId, landed: [], owned: false, replayEligible: true },
        now,
      ),
    ).toBeNull();

    // note: The marker exists now, so the round also owes its attribution; the
    // stamp arm no longer names the whole missing set. Nothing is disposed of.
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_refusal_pending").get()).toEqual({ n: 1 });
    const row = db.raw
      .prepare(
        `SELECT settled_ms, settled_effects, settling_ms, settlement_dead_letter
           FROM review_attempt_handoffs WHERE delivery_key = ?`,
      )
      .get(key) as {
      settled_ms: number | null;
      settled_effects: string;
      settling_ms: number | null;
      settlement_dead_letter: string | null;
    };
    expect(row).toEqual({
      settled_ms: null,
      settled_effects: '["check","failure-row"]',
      settling_ms: 1_000,
      settlement_dead_letter: null,
    });
    expect(
      (await listIncompleteSettlements(db, { settlingBeforeMs: now, limit: ROUTE_RECOVERY_LIMIT })).map(
        (handoff) => handoff.attemptId,
      ),
    ).toEqual([attempt.attemptId]);
  });

  /**
   * The hole a pending marker's obligations leave open: attribution already
   * exists and the duty is not recorded yet, so an obligations-only guard would
   * read "nothing owed". The marker's own PRESENCE at plan read is the fact the
   * write must still see.
   */
  test("a refusal that appears while attribution already exists keeps the dead letter out", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attempt = await claimForCheck(db, payload, "consumer:attempt-dead-letter-attribution");
    const key = await startSettlementOverCheck(db, payload, attempt);
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settled_effects = ? WHERE delivery_key = ?")
      .run('["check","failure-row"]', key);
    db.raw
      .prepare("UPDATE review_checks SET terminal_ms = ?, recovery_state = 'remote-unconfirmed' WHERE id = ?")
      .run(Date.now(), attempt.attemptId);
    // note: The attribution line is already durable and NO duty exists yet — so
    // the round looks fully accounted for until its marker appears.
    db.raw
      .prepare("INSERT INTO review_recheck_attributions (attempt_id, created_ms) VALUES (?, ?)")
      .run(attempt.attemptId, 1_000);
    const now = 1_000 + 5 * 60_000 + 1;
    // note: The arm is preserved for a caller that cannot record the delivery-scoped
    // abandonment; the route itself now completes instead of naming it.
    expect(
      await deadLetterSettlement(
        refusalAppearsAfterTheProofRead(db, attempt.attemptId, now),
        { attemptId: attempt.attemptId, landed: [], owned: false, replayEligible: true },
        now,
      ),
    ).toBeNull();

    // note: The new marker's duty may still be coming, so its obligations are
    // not durable yet. Nothing is disposed of, and the row stays selected.
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_refusal_pending").get()).toEqual({ n: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_recheck_duties").get()).toEqual({ n: 0 });
    const row = db.raw
      .prepare(
        `SELECT settled_ms, settled_effects, settling_ms, settlement_dead_letter
           FROM review_attempt_handoffs WHERE delivery_key = ?`,
      )
      .get(key) as {
      settled_ms: number | null;
      settled_effects: string;
      settling_ms: number | null;
      settlement_dead_letter: string | null;
    };
    expect(row).toEqual({
      settled_ms: null,
      settled_effects: '["check","failure-row"]',
      settling_ms: 1_000,
      settlement_dead_letter: null,
    });
    expect(
      (await listIncompleteSettlements(db, { settlingBeforeMs: now, limit: ROUTE_RECOVERY_LIMIT })).map(
        (handoff) => handoff.attemptId,
      ),
    ).toEqual([attempt.attemptId]);
  });

  test("one transient error inside the settlement is retried and completes", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedHandoff(db, payload);
    const deps = await makeDeps(db);
    let terminalizeCalls = 0;
    const settlement: CheckSettlement = {
      handle: null,
      claimAttempted: true,
      promotionAbandoned: null,
      terminalized: false,
      begin: async () => null,
      beginForSettlement: async () => null,
      abandon: async () => true,
      terminalize: async () => {
        terminalizeCalls += 1;
        if (terminalizeCalls === 1) {
          throw new Error("Checks API unavailable");
        }
        settlement.terminalized = true;
      },
    };
    deps.checkSettlements.set(ATTEMPT_ID, settlement);

    await expect(
      runReviewAttemptWorkflow(deps, makeRef(payload), stepHost({ failOn: "prepare" }).step, async () => {}),
    ).rejects.toThrow();

    expect(terminalizeCalls).toBeGreaterThanOrEqual(2);
    expect(settlement.terminalized).toBe(true);
    expect(settledMark(db)).toEqual(expect.any(Number));
  });
});

/**
 * The reconciler's own read/batch seam, for the interleavings a durable row
 * cannot otherwise be raced into. `afterSelection` runs on the first statement
 * the pass issues AFTER the lost-reply selector answered — i.e. after the
 * selected handoffs were mapped, which is exactly the window between the
 * selector's snapshot and the insert. `beforeBatch` runs before a batch
 * executes (the narrower window: after the pass's own re-read). Every query
 * passes straight through.
 */
function withReconcilerRace(
  db: TestD1,
  hooks: {
    afterSelection?: () => void;
    beforeBatch?: (statements: readonly D1StatementLike[]) => void | Promise<void>;
  },
): D1Like {
  let selected = false;
  return {
    prepare: (sql: string) => {
      const statement = db.prepare(sql);
      // Bound to the lost-reply selector's own shape: the unpublished lane's
      // selector shares the table, the join and the ORDER BY, and only this one
      // carries the pre-column launch-instant arm.
      const isLostReplySelector =
        sql.includes("FROM review_attempt_handoffs h") &&
        sql.includes("l.launched_at_ms <= ?2");
      if (isLostReplySelector) {
        let bound = statement;
        const racing: D1StatementLike = {
          bind: (...values: unknown[]) => {
            bound = bound.bind(...values);
            return racing;
          },
          first: <T = Record<string, unknown>>() => bound.first<T>(),
          run: <T = Record<string, unknown>>() => bound.run<T>(),
          all: async <T = Record<string, unknown>>() => {
            const answer = await bound.all<T>();
            selected = true;
            return answer;
          },
        };
        return racing;
      }
      if (selected && hooks.afterSelection !== undefined) {
        selected = false;
        hooks.afterSelection();
      }
      return statement;
    },
    batch: async (statements: D1StatementLike[]) => {
      await hooks.beforeBatch?.(statements);
      return db.batch(statements);
    },
  };
}

function unreadableLaunchDb(db: TestD1): D1Like {
  const row = {
    state: "launched",
    claimed_at_ms: 1,
    launched_at_ms: 2,
    persisted_at_ms: null,
    failed_at_ms: null,
    abandoned_at_ms: null,
    result_json: null,
    result_outcome: "persisted",
    check_owed_ms: null,
  };
  return {
    prepare: (sql: string) => {
      const statement = db.prepare(sql);
      if (!sql.includes("FROM review_launches") || !sql.includes("WHERE attempt_id = ?")) return statement;
      const unreadable: D1StatementLike = {
        bind: () => unreadable,
        first: async <T = Record<string, unknown>>() => row as T,
        all: async () => ({ results: [] }),
        run: async () => ({ results: [], meta: { changes: 0, last_row_id: 0 } }),
      };
      return unreadable;
    },
    batch: (statements: D1StatementLike[]) => db.batch(statements),
  };
}

// note: ---------------------------------------------------------------------------
// The bounded incomplete-settlement lane (I-000665)
// ---------------------------------------------------------------------------

describe("the bounded incomplete-settlement lane", () => {
  const STALE = "attempt-stale-dead-letter";
  const FRESH = "attempt-fresh-liveness";
  const NOW = 1_000 + 5 * 60_000 + 1;

  function settlementRow(
    db: TestD1,
    attemptId: string,
  ): {
    settled_ms: number | null;
    settled_effects: string | null;
    settling_ms: number | null;
    settlement_dead_letter: string | null;
    settle_attempt_ms: number | null;
  } {
    return db.raw
      .prepare(
        `SELECT settled_ms, settled_effects, settling_ms, settlement_dead_letter, settle_attempt_ms
           FROM review_attempt_handoffs WHERE attempt_id = ?`,
      )
      .get(attemptId) as {
      settled_ms: number | null;
      settled_effects: string | null;
      settling_ms: number | null;
      settlement_dead_letter: string | null;
      settle_attempt_ms: number | null;
    };
  }

  /** A settlement the dead host STARTED (`settling_ms`) and left partial. */
  async function seedIncomplete(
    db: TestD1,
    attemptId: string,
    payload: ReviewJobPayload,
    effects: string | null,
  ): Promise<void> {
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId,
      payload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: NOW + 600_000,
    });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = 1_000, settled_effects = ? WHERE attempt_id = ?")
      .run(effects, attemptId);
  }

  test("a pre-launch partial settlement replays without a launch row", async () => {
    const db = await createSeededTestD1();
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    await seedIncomplete(db, FRESH, makePayload(), "[]");

    // note: The settlement started before any launch row existed. Its obligations are
    // the handoff's effects and its own failure record; with no frozen Check pair its
    // Check obligation is empty, so this pass can complete it.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_launches").get()).toEqual({ n: 0 });
    expect(failureRows(db)).toHaveLength(1);
    // The claim obligation is the delivery-scoped D1 fact; a replayer never
    // writes the head-wide KV key.
    expect(h.kvPuts.filter((put) => put.value === "failed")).toEqual([]);
    expect(abandonmentCount(db, deliveryKeyOf(makePayload()))).toBe(1);
    expect(settlementRow(db, FRESH).settled_ms).toEqual(expect.any(Number));
    expect(JSON.parse(settlementRow(db, FRESH).settled_effects!)).toEqual(["claim-stamp", "failure-row"]);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const replayed = routeFactsOf(db, "reconcile_settlement_replayed");
    expect(replayed).toHaveLength(1);
    expect(replayed[0]!.attempt_id).toBe(FRESH);
    expect(replayed[0]!.data).toMatchObject({ lane: "incomplete" });
    expect(replayed[0]!.data.landed).toContain("failure-row");
  });

  test("a settlement whose attempt already published is never consumed by the failure replay", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const PUBLISHED = "attempt-already-published";
    await seedIncomplete(db, PUBLISHED, payload, "[]");
    // The review reached the PR: its journal is this attempt's own and applied.
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome)
         VALUES (?, 'persisted', ?, ?, ?, '{"run":{"stdout":"","exitCode":0}}', 'persisted')`,
      )
      .run(PUBLISHED, NOW - 900_000, NOW - 800_000, NOW - 700_000);
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
         VALUES ('pub-applied', ?, ?, ?, ?, ?, ?, 'review', 'applied', ?, NULL, 1, 'pending', ?, ?)`,
      )
      .run(
        payload.botRef!.appId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        JSON.stringify({ admittedAttemptId: PUBLISHED }),
        NOW - 600_000,
        NOW - 600_000,
      );
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    // No generic failure row, no abandonment, no settlement mark: the
    // publication lane holds the outcome, and replaying it as a failure would
    // record a failed review for a PR that already has the comment.
    expect(failureRows(db)).toHaveLength(0);
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(0);
    const row = settlementRow(db, PUBLISHED);
    expect(row.settled_ms).toBeNull();
    expect(row.settle_attempt_ms).toBeNull();
    expect(row.settlement_dead_letter).toBeNull();
  });

  test("a dead-lettered row stops competing with fresh work", async () => {
    const db = await createSeededTestD1();
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    // note: A row an earlier pass named is terminal: it takes no slot on any
    // later sweep.
    await seedIncomplete(db, STALE, makePayload({ head_sha: "a".repeat(40) }), '["failure-row"]');
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs SET settling_ms = NULL, settlement_dead_letter = 'check-local-abandoned'
          WHERE attempt_id = ?`,
      )
      .run(STALE);
    await seedIncomplete(db, FRESH, makePayload({ head_sha: "b".repeat(40) }), null);

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);
    expect(settlementRow(db, FRESH).settled_ms).toEqual(expect.any(Number));
    expect(settlementRow(db, STALE)).toMatchObject({
      settled_ms: null,
      settling_ms: null,
      settlement_dead_letter: "check-local-abandoned",
    });
    expect(JSON.parse(settlementRow(db, STALE).settled_effects!)).toEqual(["failure-row"]);
    const staleStamp = settlementRow(db, STALE).settle_attempt_ms;

    // note: The dead letter cleared the settlement marker: the next pass does not
    // select the stale row (its attempt stamp never moves), so fresh work keeps the
    // whole bounded batch for itself.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW + 60_000);
    expect(settlementRow(db, STALE).settle_attempt_ms).toBe(staleStamp);
    expect(await listIncompleteSettlements(db, { settlingBeforeMs: NOW + 60_000, limit: ROUTE_RECOVERY_LIMIT })).toEqual(
      [],
    );
  });

  test("a full batch of older refused rows cannot starve a healthy settlement", async () => {
    const db = await createSeededTestD1();
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const refusedIds: string[] = [];
    // note: ROUTE_RECOVERY_LIMIT refused rows, older than the healthy one: a naive
    // oldest-first batch would take every slot before reaching it. Alternating the two
    // excluded shapes exercises both selector predicates.
    for (let index = 0; index < ROUTE_RECOVERY_LIMIT; index++) {
      const attemptId = `attempt-refused-${index}`;
      refusedIds.push(attemptId);
      await seedIncomplete(db, attemptId, makePayload({ head_sha: `r${index}`.padEnd(40, "f") }), null);
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET settling_ms = ? WHERE attempt_id = ?")
        .run(900 + index, attemptId);
      if (index % 2 === 0) {
        db.raw
          .prepare(`UPDATE review_attempt_handoffs SET settled_effects = '["skip"]' WHERE attempt_id = ?`)
          .run(attemptId);
      } else {
        db.raw
          .prepare(
            `INSERT INTO review_launches (attempt_id, state, claimed_at_ms)
             VALUES (?, 'provisioned', 890)`,
          )
          .run(attemptId);
      }
    }
    await seedIncomplete(db, FRESH, makePayload({ head_sha: "h".repeat(40) }), null);

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    // note: The healthy settlement takes the first pass; no refused row was selected,
    // stamped, dead-lettered or written.
    expect(settlementRow(db, FRESH).settled_ms).toEqual(expect.any(Number));
    expect(failureRows(db)).toHaveLength(1);
    for (const attemptId of refusedIds) {
      expect(settlementRow(db, attemptId)).toMatchObject({
        settled_ms: null,
        settle_attempt_ms: null,
        settlement_dead_letter: null,
      });
    }
  });

  /** The launch row a concurrent delivery writes between selection and the route's read. */
  function launchAppearsAfterSelection(
    db: TestD1,
    attemptId: string,
    state: "launched" | "provisioned" | "abandoned",
  ): D1Like {
    const row = {
      state,
      claimed_at_ms: 890,
      launched_at_ms: state === "provisioned" ? null : 895,
      persisted_at_ms: null,
      failed_at_ms: null,
      abandoned_at_ms: state === "abandoned" ? 895 : null,
      result_json: null,
      result_outcome: null,
      check_owed_ms: null,
    };
    return {
      prepare: (sql: string) => {
        const statement = db.prepare(sql);
        if (!sql.includes("FROM review_launches") || !sql.includes("WHERE attempt_id = ?")) return statement;
        return {
          bind: (...values: unknown[]) => {
            if (String(values[0]) !== attemptId) return statement.bind(...values);
            const racing: D1StatementLike = {
              bind: () => racing,
              first: async <T = Record<string, unknown>>() => row as T,
              all: async () => ({ results: [] }),
              run: async () => ({ results: [], meta: { changes: 0, last_row_id: 0 } }),
            };
            return racing;
          },
          first: statement.first.bind(statement),
          all: statement.all.bind(statement),
          run: statement.run.bind(statement),
        } as D1StatementLike;
      },
      batch: (statements: D1StatementLike[]) => db.batch(statements),
      raw: db.raw,
    } as D1Like;
  }

  test("a launch that changes state after selection is refused without the fairness stamp", async () => {
    const db = await createSeededTestD1();
    // note: The row is launch-less when the selector runs, so it IS selected; the
    // launch then appears (a concurrent delivery provisioned it) before the route's
    // defensive read. That refusal must not spend the stamp.
    await seedIncomplete(db, FRESH, makePayload(), null);
    const env = await h.makeEnv({ DB: launchAppearsAfterSelection(db, FRESH, "provisioned") as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    expect(failureRows(db)).toHaveLength(0);
    expect(h.kvPuts).toHaveLength(0);
    expect(settlementRow(db, FRESH)).toMatchObject({
      settled_ms: null,
      settle_attempt_ms: null,
      settlement_dead_letter: null,
    });
  });

  test("a launch that appears after the deciding read receives no fairness stamp and no effects", async () => {
    const db = await createSeededTestD1();
    // note: Launch-less when the route decides (the selector and the defensive
    // read both see no launch row). The launch then appears in the window the
    // pre-C-002 code left open: after the deciding read, before the take. The
    // take's own guard must see it, write no fairness stamp and land nothing.
    await seedIncomplete(db, FRESH, makePayload(), null);
    let fired = false;
    const racingDb: D1Like = {
      prepare: (sql: string) => {
        const statement = db.prepare(sql);
        if (!sql.includes("SET settle_attempt_ms = ?")) return statement;
        return {
          bind: (...values: unknown[]) => {
            const bound = statement.bind(...values);
            const racing: D1StatementLike = {
              bind: () => racing,
              first: bound.first.bind(bound),
              all: bound.all.bind(bound),
              run: async () => {
                if (!fired) {
                  fired = true;
                  db.raw
                    .prepare(
                      `INSERT INTO review_launches (attempt_id, state, claimed_at_ms)
                       VALUES (?, 'provisioned', 890)`,
                    )
                    .run(FRESH);
                }
                return bound.run();
              },
            } as D1StatementLike;
            return racing;
          },
          first: statement.first.bind(statement),
          all: statement.all.bind(statement),
          run: statement.run.bind(statement),
        } as D1StatementLike;
      },
      batch: (statements: D1StatementLike[]) => db.batch(statements),
      raw: db.raw,
    } as D1Like;
    const env = await h.makeEnv({ DB: racingDb as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    expect(fired).toBe(true);
    expect(failureRows(db)).toHaveLength(0);
    expect(h.kvPuts).toHaveLength(0);
    expect(settlementRow(db, FRESH)).toMatchObject({
      settled_ms: null,
      settling_ms: 1_000,
      settle_attempt_ms: null,
      settlement_dead_letter: null,
    });
  });

  test("a refused failure batch is never recorded as a landed effect", async () => {
    const db = await createSeededTestD1();
    // note: Headless, so `failure-row` is this settlement's ONLY obligation: a plan
    // that adds it without a record certifies completion outright (F-005). The
    // launch a concurrent delivery writes refuses the batch, and it terminalizes
    // before the mark — so only the invented effect could have settled the row.
    const payload = makePayload({ head_sha: null });
    await seedIncomplete(db, FRESH, payload, null);
    let armed = false;
    let fired = false;
    const racingDb: D1Like = {
      prepare: (sql: string) => {
        const statement = db.prepare(sql);
        // The settlement record's guarded insert, prepared immediately before its batch.
        if (sql.includes("INSERT INTO review_failures") && sql.includes("SELECT ?2")) armed = true;
        return statement;
      },
      batch: async (statements: D1StatementLike[]) => {
        if (armed && !fired) {
          fired = true;
          armed = false;
          db.raw
            .prepare(
              `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms)
               VALUES (?, 'launched', 890, 895)`,
            )
            .run(FRESH);
        }
        const results = await db.batch(statements);
        if (fired) {
          // The row the batch saw is refused; the attempt then fails, so eligibility
          // is BACK before the pass reaches its own settlement mark.
          db.raw
            .prepare(
              `UPDATE review_launches SET state = 'failed', failed_at_ms = 900, result_outcome = 'failed'
                WHERE attempt_id = ?`,
            )
            .run(FRESH);
        }
        return results;
      },
      raw: db.raw,
    } as D1Like;
    const env = await h.makeEnv({ DB: racingDb as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    expect(fired).toBe(true);
    expect(failureRows(db)).toHaveLength(0);
    expect(h.kvPuts).toHaveLength(0);
    expect(settlementRow(db, FRESH)).toMatchObject({
      settled_ms: null,
      settled_effects: null,
      settling_ms: 1_000,
      settlement_dead_letter: null,
    });

    // note: The row stayed selected with nothing written, so the next sweep lands the
    // real record — the refusal cost a pass, not the failure.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW + 60_000);
    expect(failureRows(db)).toHaveLength(1);
    expect(failureRows(db)[0]!.track_id).toBe(FRESH);
    expect(settlementRow(db, FRESH).settled_ms).toEqual(expect.any(Number));
    expect(JSON.parse(settlementRow(db, FRESH).settled_effects!)).toEqual(["failure-row"]);
  });

  test("accounting that loses eligibility after the take writes nothing", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedIncomplete(db, FRESH, payload, "[]");
    // note: The dead host's refusal round: the marker, a duty that SHIPPED a failure,
    // no `:recheck` row and no attribution. The launch appears at the accounting
    // write — AFTER the take — so nothing after it may land (F-002).
    db.raw
      .prepare(`INSERT INTO review_refusal_pending (attempt_id, created_ms) VALUES (?, ?)`)
      .run(FRESH, 1_000);
    db.raw
      .prepare(
        `INSERT INTO review_recheck_duties (attempt_id, head_sha, failure_error, outcome, created_ms)
         VALUES (?, ?, ?, 'failed', ?)`,
      )
      .run(FRESH, payload.head_sha, "the recheck round threw", 1_000);
    let armed = false;
    let fired = false;
    const racingDb: D1Like = {
      prepare: (sql: string) => {
        const statement = db.prepare(sql);
        // The round's `${attempt}:recheck` failure row: the accounting batch.
        if (sql.includes("INSERT INTO review_failures") && sql.includes("quota_scope")) armed = true;
        return statement;
      },
      batch: async (statements: D1StatementLike[]) => {
        if (armed && !fired) {
          fired = true;
          armed = false;
          db.raw
            .prepare(
              `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms)
               VALUES (?, 'launched', 890, 895)`,
            )
            .run(FRESH);
        }
        return db.batch(statements);
      },
      raw: db.raw,
    } as D1Like;
    const env = { ...(await h.makeEnv({ DB: racingDb as never })), log: h.testLog };
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    expect(fired).toBe(true);
    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures WHERE id = ?").get(`${FRESH}:recheck`),
    ).toEqual({ n: 0 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_recheck_attributions").get()).toEqual({ n: 0 });
    expect(failureRows(db)).toHaveLength(0);
    expect(h.kvPuts).toHaveLength(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_refusal_pending WHERE attempt_id = ?").get(FRESH)).toEqual({
      n: 1,
    });
    expect(db.raw.prepare("SELECT failure_error FROM review_recheck_duties WHERE attempt_id = ?").get(FRESH)).toEqual({
      failure_error: "the recheck round threw",
    });
    expect(settlementRow(db, FRESH)).toMatchObject({
      settled_ms: null,
      settling_ms: 1_000,
      settlement_dead_letter: null,
    });
  });

  test("a refused recheck insert whose eligibility returns cannot discharge the duty without its row", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedIncomplete(db, FRESH, payload, "[]");
    // note: The dead host's refusal round: the marker, a duty that SHIPPED a failure,
    // no `:recheck` row and no attribution.
    db.raw
      .prepare(`INSERT INTO review_refusal_pending (attempt_id, created_ms) VALUES (?, ?)`)
      .run(FRESH, 1_000);
    db.raw
      .prepare(
        `INSERT INTO review_recheck_duties (attempt_id, head_sha, failure_error, outcome, created_ms)
         VALUES (?, ?, ?, 'failed', ?)`,
      )
      .run(FRESH, payload.head_sha, "the recheck round threw", 1_000);
    let armed = false;
    let restored = false;
    const racingDb: D1Like = {
      prepare: (sql: string) => {
        const statement = db.prepare(sql);
        // The round's `${attempt}:recheck` failure row: the accounting batch.
        if (sql.includes("INSERT INTO review_failures") && sql.includes("quota_scope")) armed = true;
        return statement;
      },
      batch: async (statements: D1StatementLike[]) => {
        const refused = armed && !restored;
        if (refused) {
          armed = false;
          // A concurrent delivery's unknown paid state refuses the batch...
          db.raw
            .prepare(
              `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms)
               VALUES (?, 'launched', 890, 895)`,
            )
            .run(FRESH);
        }
        const results = await db.batch(statements);
        if (refused) {
          // ...and eligibility RETURNS before any discharge could run.
          restored = true;
          db.raw
            .prepare(
              `UPDATE review_launches SET state = 'failed', failed_at_ms = ?, result_outcome = 'failed'
                WHERE attempt_id = ?`,
            )
            .run(NOW, FRESH);
        }
        return results;
      },
      raw: db.raw,
    } as D1Like;
    const env = { ...(await h.makeEnv({ DB: racingDb as never })), log: h.testLog };
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    // note: Renewed eligibility is not proof the refused insert landed. The proof read
    // stops the round: no `${attempt}:recheck` row, no attribution fact, no accounted
    // line, and the duty + marker survive for a later sweep.
    expect(restored).toBe(true);
    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures WHERE id = ?").get(`${FRESH}:recheck`),
    ).toEqual({ n: 0 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_recheck_attributions").get()).toEqual({ n: 0 });
    expect(h.logLines.some((line) => line.msg.includes("recheck round accounted"))).toBe(false);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_refusal_pending WHERE attempt_id = ?").get(FRESH)).toEqual({
      n: 1,
    });
    expect(db.raw.prepare("SELECT failure_error FROM review_recheck_duties WHERE attempt_id = ?").get(FRESH)).toEqual({
      failure_error: "the recheck round threw",
    });
    expect(settlementRow(db, FRESH)).toMatchObject({
      settled_ms: null,
      settlement_dead_letter: null,
    });

    // note: A later clean pass lands the real row, then emits attribution and discharges.
    await reconcileReviewRoute({ ...env, DB: db as never, REVIEW_QUEUE: queue as never }, NOW + 60_000);
    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures WHERE id = ?").get(`${FRESH}:recheck`),
    ).toEqual({ n: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_recheck_attributions WHERE attempt_id = ?").get(FRESH)).toEqual({
      n: 1,
    });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_recheck_duties WHERE attempt_id = ?").get(FRESH)).toEqual({ n: 0 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_refusal_pending WHERE attempt_id = ?").get(FRESH)).toEqual({ n: 0 });
  });

  test("a crashed pass's settlement is completed by the next pass in the incomplete lane", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    // note: The settlement STARTED and the failure record landed, then the pass died
    // before it could record the delivery's abandonment. The next pass finds the row
    // in the incomplete lane and records that fact itself — it grants no ownership,
    // so no receipt has to survive the crash.
    await seedIncomplete(db, FRESH, payload, '["failure-row"]');
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, installation_id, owner, repo, pr_number, head_sha, stage, error, track_id)
         VALUES (?, ?, ?, ?, ?, ?, 'consumer', 'replay', ?)`,
      )
      .run(FRESH, payload.installation_id, payload.owner, payload.repo, payload.pr_number, payload.head_sha, FRESH);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    expect(h.kvPuts.filter((put) => put.value === "failed")).toEqual([]);
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(1);
    expect(JSON.parse(settlementRow(db, FRESH).settled_effects!)).toEqual(
      expect.arrayContaining(["failure-row", "claim-stamp"]),
    );
    expect(settlementRow(db, FRESH)).toMatchObject({ settled_ms: expect.any(Number), settlement_dead_letter: null });
  });

  test("a charged closed-set failure completed by reconciliation refunds once", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedIncomplete(db, FRESH, payload, '["failure-row"]');
    const executionToken = `usage-attempt:${FRESH}`;
    const lotId = `lot-reconcile-${FRESH}`;
    const at = new Date().toISOString();
    db.raw
      .prepare(
        `INSERT INTO review_failures (
           id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id
         ) VALUES (?, ?, ?, ?, ?, ?, 'pipeline', 'replay', 'review.output.invalid', ?)`,
      )
      .run(FRESH, payload.installation_id, payload.owner, payload.repo, payload.pr_number, payload.head_sha, FRESH);
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
         VALUES (?, 1, ?, 'default', ?, 10, 'shared', NULL)`,
      )
      .run(`review-${FRESH}`, executionToken, at);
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
         ) VALUES (?, 'default', ?, 'consume', -25000, ?, 1, ?, ?)`,
      )
      .run(`consume:${executionToken}:${lotId}`, lotId, `review-${FRESH}`, executionToken, at);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);
    const refundLotId = `refund:${executionToken}`;
    expect(
      db.raw
        .prepare(`SELECT kind, amount_micros FROM billing_credit_entries WHERE id = ?`)
        .get(refundLotId),
    ).toEqual({ kind: "grant", amount_micros: 25_000 });
    expect(
      db.raw
        .prepare(`SELECT COUNT(*) AS n FROM billing_credit_entries WHERE id = ?`)
        .get(refundLotId),
    ).toEqual({ n: 1 });

    // A second reconciliation pass is idempotent.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW + 60_000);
    expect(
      db.raw
        .prepare(`SELECT COUNT(*) AS n FROM billing_credit_entries WHERE id = ?`)
        .get(refundLotId),
    ).toEqual({ n: 1 });
    expect(
      db.raw
        .prepare(`SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`)
        .get(refundLotId),
    ).toEqual({ n: 1 });
  });

  test("a parse-only review.output.invalid record completed by reconciliation refunds", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedIncomplete(db, FRESH, payload, '["failure-row"]');
    const executionToken = `usage-attempt:${FRESH}`;
    const lotId = `lot-reconcile-parse-${FRESH}`;
    const at = new Date().toISOString();
    db.raw
      .prepare(
        `INSERT INTO review_failures (
           id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id
         ) VALUES (?, ?, ?, ?, ?, ?, 'parse', 'replay', 'review.output.invalid', ?)`,
      )
      .run(
        `${FRESH}:parse`,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        FRESH,
      );
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
         VALUES (?, 1, ?, 'default', ?, 10, 'shared', NULL)`,
      )
      .run(`review-parse-${FRESH}`, `refund-fixture-usage-${FRESH}`, at);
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
         ) VALUES (?, 'default', ?, 'consume', -25000, ?, 1, ?, ?)`,
      )
      .run(
        `consume:${executionToken}:${lotId}`,
        lotId,
        `review-parse-${FRESH}`,
        executionToken,
        at,
      );
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);
    expect(
      db.raw
        .prepare(`SELECT kind, amount_micros FROM billing_credit_entries WHERE id = ?`)
        .get(`refund:${executionToken}`),
    ).toEqual({ kind: "grant", amount_micros: 25_000 });
  });

  test("the parse row outranks a random pipeline failure row in the refund lookup", async () => {
    for (const scenario of [
      { id: "parse-wins", includeParse: true, expectRefund: true },
      { id: "non-refundable-only", includeParse: false, expectRefund: false },
    ] as const) {
      const db = await createSeededTestD1();
      const payload = makePayload();
      await seedIncomplete(db, FRESH, payload, '["failure-row"]');
      const executionToken = `usage-attempt:${FRESH}`;
      const lotId = `lot-reconcile-order-${FRESH}`;
      const at = new Date().toISOString();
      // Inserted BEFORE the parse row, so only the explicit ordering keeps it
      // from shadowing the refundable parse failure.
      db.raw
        .prepare(
          `INSERT INTO review_failures (
             id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id
           ) VALUES (?, ?, ?, ?, ?, ?, 'pipeline', 'random row', 'review.superseded.preempted', ?)`,
        )
        .run(
          `random-uuid-${scenario.id}`,
          payload.installation_id,
          payload.owner,
          payload.repo,
          payload.pr_number,
          payload.head_sha,
          FRESH,
        );
      if (scenario.includeParse) {
        db.raw
          .prepare(
            `INSERT INTO review_failures (
               id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id
             ) VALUES (?, ?, ?, ?, ?, ?, 'parse', 'replay', 'review.output.invalid', ?)`,
          )
          .run(
            `${FRESH}:parse`,
            payload.installation_id,
            payload.owner,
            payload.repo,
            payload.pr_number,
            payload.head_sha,
            FRESH,
          );
      }
      db.raw
        .prepare(
          `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
           VALUES (?, 1, ?, 'default', ?, 10, 'shared', NULL)`,
        )
        .run(`review-order-${FRESH}`, `refund-fixture-usage-${FRESH}`, at);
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
           ) VALUES (?, 'default', ?, 'consume', -25000, ?, 1, ?, ?)`,
        )
        .run(
          `consume:${executionToken}:${lotId}`,
          lotId,
          `review-order-${FRESH}`,
          executionToken,
          at,
        );
      const env = await h.makeEnv({ DB: db as never });
      const queue = { send: async () => {} };

      await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);
      expect(
        db.raw
          .prepare(`SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`)
          .get(`refund:${executionToken}`),
      ).toEqual({ n: scenario.expectRefund ? 1 : 0 });
      expect(
        db.raw
          .prepare(`SELECT COUNT(*) AS n FROM billing_credit_entries WHERE id = ?`)
          .get(`refund:${executionToken}`),
      ).toEqual({ n: scenario.expectRefund ? 1 : 0 });
    }
  });
});

describe("a rejection is not an observation", () => {
  async function launchedAttempt(db: TestD1): Promise<void> {
    const now = Date.now();
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, now, null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, now)).toEqual({ ok: true });
  }

  function launchState(db: TestD1): string {
    const row = db.raw.prepare("SELECT state FROM review_launches WHERE attempt_id = ?").get(ATTEMPT_ID) as {
      state: string;
    } | null;
    return row?.state ?? "absent";
  }

  test("a step-level rejection concludes nothing over an unknown paid state", async () => {
    const db = await createSeededTestD1();
    const ref = makeRef(makePayload());
    await launchedAttempt(db);

    const outcome = await settleAttemptFailure(
      await makeDeps(db),
      ref,
      {
        class: "failure",
        phase: "review",
        stage: "pipeline",
        headSha: null,
        runnerReturned: false,
        message: "the review step timed out waiting for the reply",
        sendAttemptPublicationId: null,
      },
      null,
    );

    // The row is `launched` and the paid state was never observed: unobservable.
    // No failure row is written — the reconciler is the ONE writer — and nothing
    // is concluded: the launch row is untouched, so the container and the
    // capacity slot stay held.
    expect(outcome).toEqual({ kind: "unknown" });
    expect(failureRows(db)).toHaveLength(0);
    expect(launchState(db)).toBe("launched");
  });

  test("an unreadable launch row is unobservable: nothing settles, whatever the phase saw", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const ref = makeRef(payload);
    await seedHandoff(db, payload);
    await launchedAttempt(db);
    const deps = await makeDeps(db);
    deps.env = { ...deps.env, DB: unreadableLaunchDb(db) as never };

    const phase = {
      class: "budget",
      phase: "review",
      stage: "runner",
      headSha: null,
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
    } as const;

    const outcome = await settleAttemptFailure(deps, ref, phase, null);

    expect(outcome).toEqual({ kind: "unknown" });
    // The reason is recorded as an observation on the handoff row; the ATTEMPT is
    // what stays un-settled: no row, no mark, no terminal move, the slot held.
    expect(failureRows(db)).toHaveLength(0);
    const observed = await readAttemptHandoff(db as never, deliveryKeyOf(payload));
    expect(observed?.observation?.message).toContain("runner signalled budget exhaustion");
    expect(settledMark(db)).toBeNull();
    expect(launchState(db)).toBe("launched");
  });

  test("a returned status IS settled: the row records its outcome after the durable failure row", async () => {
    const db = await createSeededTestD1();
    const ref = makeRef(makePayload());
    await launchedAttempt(db);
    const phase = {
      class: "budget",
      phase: "review",
      stage: "runner",
      headSha: null,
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
    } as const;

    const outcome = await settleAttemptFailure(await makeDeps(db), ref, phase, null);

    expect(outcome.kind).toBe("budget-exhausted");
    expect(failureRows(db)).toHaveLength(1);
    expect(launchState(db)).toBe("failed");
  });

  test("a settled failure frees the PR's slot, and a replay lands nothing new", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const ref = makeRef(payload);
    await launchedAttempt(db);
    await seedHandoff(db, payload);
    // The paid attempt activated, and its admission row is live but expired: an
    // activated attempt holds that row's slot until its launch row carries an
    // outcome.
    db.raw.prepare("UPDATE review_launches SET activated_ms = ? WHERE attempt_id = ?").run(Date.now(), ATTEMPT_ID);
    const holdKey = {
      installation_id: payload.installation_id,
      owner: payload.owner,
      repo: payload.repo,
      pr_number: payload.pr_number,
      workspace_id: "default",
    };
    db.raw
      .prepare(
        `INSERT INTO review_inflight
           (installation_id, owner, repo, pr_number, workspace_id, attempt_id, head_sha, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, 'default', ?, ?, ?, ?)`,
      )
      .run(
        holdKey.installation_id,
        holdKey.owner,
        holdKey.repo,
        holdKey.pr_number,
        ATTEMPT_ID,
        payload.head_sha ?? "",
        new Date(Date.now() - 1_200_000).toISOString(),
        new Date(Date.now() - 1).toISOString(),
      );
    const admission = {
      systemCap: 32,
      workspaceCap: 16,
      ttlSeconds: 600,
      headSha: payload.head_sha ?? null,
      now: new Date().toISOString(),
    };
    // note: Held: the expired lease alone is not enough while the activated
    // attempt's launch row carries no outcome.
    expect(await acquireInflight(db as never, holdKey, { ...admission, attemptId: "attempt-fresh" })).toMatchObject({
      ok: false,
      reason: "pr-held",
    });

    const deps = await makeDeps(db);
    const phase = {
      class: "failure",
      phase: "review",
      stage: "pipeline",
      headSha: null,
      runnerReturned: true,
      message: "the review step returned a failing status",
      sendAttemptPublicationId: null,
    } as const;
    expect(await settleAttemptFailure(deps, ref, phase, null)).toEqual({ kind: "ok" });

    // note: ONE attempt-keyed record, and the launch row is no longer
    // `launched` — that move is what stops `PAID_STATE_UNKNOWN` holding the
    // slot. The row is NOT revoked: a revoked attempt can never be torn down or
    // retried, so the cleanup below could never release it.
    const settled = failureRows(db);
    expect(settled).toHaveLength(1);
    expect(settled[0]!.id).toBe(ATTEMPT_ID);
    expect(launchState(db)).toBe("failed");
    expect(revokedAt(db, ATTEMPT_ID)).toBeNull();

    // note: A replay writes no second record and no second terminal outcome.
    expect(await settleAttemptFailure(deps, ref, phase, null)).toEqual({ kind: "ok" });
    expect(failureRows(db)).toEqual(settled);
    expect(launchState(db)).toBe("failed");

    // note: The cleanup that follows the settlement proves the container gone
    // and releases the admission row, so the next head's admission succeeds.
    await cleanupAttempt(deps, ref);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_inflight").get()).toEqual({ n: 0 });
    expect(await acquireInflight(db as never, holdKey, { ...admission, attemptId: "attempt-fresh" })).toEqual({
      ok: true,
    });
  });
});

// note: ---------------------------------------------------------------------------
// A persisted launch that never staged a publication (I-000684)
// ---------------------------------------------------------------------------

/**
 * note: The same database whose settle-once MARK write refuses AT EXECUTION, not at
 * preparation: the batch's INSERT has already run when the mark throws, so the only
 * way the assertions below can find neither is D1's transaction rolling the insert
 * back. Everything else (reads, the insert itself, the KV) still works.
 */
function withoutMarkWrites(db: TestD1): TestD1 {
  const wrap = (sql: string, st: D1StatementLike): D1StatementLike => ({
    bind: (...values: unknown[]) => wrap(sql, st.bind(...values)),
    first: () => st.first(),
    all: () => st.all(),
    run: async () => {
      if (/UPDATE review_attempt_handoffs/.test(sql)) throw new Error("D1 mark write failed");
      return st.run();
    },
  });
  return {
    prepare: (sql: string) => wrap(sql, db.prepare(sql)),
    batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    raw: db.raw,
  } as TestD1;
}

describe("a persisted launch that never staged a publication", () => {
  // note: Another attempt id, so this suite's `settledMark` helper stays scoped to
  // the delivery fixtures above.
  const UNPUBLISHED_ATTEMPT = "attempt-4d-unpublished";
  const WINDOW_CLOSED_AT = 10_000_000;

  /**
   * The crash window: the paid step persisted its result, the host died before
   * `collect` staged anything, and the attempt's own hard stop has passed. No
   * publication row exists for the scope/head, so the publication lane — which
   * only ever walks journal rows — cannot own the outcome. `check` carries the
   * Check identity the attempt froze, when it had one.
   */
  async function seedUnpublished(
    db: TestD1,
    payload: ReviewJobPayload,
    options: {
      attemptId?: string;
      check?: { attempt_key: string | null; generation: number };
    } = {},
  ): Promise<void> {
    const attemptId = options.attemptId ?? UNPUBLISHED_ATTEMPT;
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId,
      payload,
      nowMs: WINDOW_CLOSED_AT - 900_000,
      createdMs: WINDOW_CLOSED_AT - 900_000,
      enqueuedMs: 0,
      deadlineMs: WINDOW_CLOSED_AT - 1,
    });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET state = 'created' WHERE attempt_id = ?")
      .run(attemptId);
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome,
            attempt_key, attempt_generation)
         VALUES (?, 'persisted', ?, ?, ?, '{"run":{"stdout":"","exitCode":0}}', 'persisted', ?, ?)`,
      )
      .run(
        attemptId,
        WINDOW_CLOSED_AT - 900_000,
        WINDOW_CLOSED_AT - 800_000,
        WINDOW_CLOSED_AT - 700_000,
        options.check?.attempt_key ?? null,
        options.check?.generation ?? null,
      );
  }

  function unpublishedSettlement(
    db: TestD1,
    attemptId = UNPUBLISHED_ATTEMPT,
  ): { settled_ms: number | null; settled_effects: string | null } {
    return db.raw
      .prepare("SELECT settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(attemptId) as { settled_ms: number | null; settled_effects: string | null };
  }

  test("the pass records the terminal failure a failed review gets and settles the attempt", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedUnpublished(db, payload);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, WINDOW_CLOSED_AT);

    // note: Visible and retryable instead of a paid result hidden behind a queued
    // Check: the failure row carries the reason, the delivery's abandonment lets a
    // redelivery enqueue, and the settle-once mark records the completion.
    expect(failureRows(db)).toHaveLength(1);
    expect(String(failureRows(db)[0]!.error)).toContain("publication never started");
    expect(failureRows(db)[0]!.head_sha).toBe(payload.head_sha!);
    // The head-wide KV claim is never written by a replayer: the fact is D1-only.
    expect(h.kvPuts.filter((put) => put.value === "failed")).toEqual([]);
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(1);
    expect(unpublishedSettlement(db).settled_ms).toEqual(expect.any(Number));
    expect(JSON.parse(unpublishedSettlement(db).settled_effects!)).toEqual(["claim-stamp", "failure-row"]);
    // The settle-once statement is also the outbox's write point: one row, the
    // cause and stage snapshotted from the record this pass just made durable,
    // and the version the attempt was RESERVED under.
    expect(signalRows(db)).toHaveLength(1);
    expect(signalRows(db)[0]).toMatchObject({
      event_id: UNPUBLISHED_ATTEMPT,
      kind: "failure",
      cause: failureRows(db)[0]!.error_code,
      stage: failureRows(db)[0]!.stage,
      app_version: APP_VERSION,
      owner: TEST_OWNER,
      repo: TEST_REPO,
      pr_number: TEST_PR_NUMBER,
      head_sha: payload.head_sha,
      occurred_ms: WINDOW_CLOSED_AT - 900_000,
      settlement: "settled",
      origin: "live",
      state: "pending",
    });

    // note: Completed: a second pass writes nothing more.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, WINDOW_CLOSED_AT + 60_000);
    expect(failureRows(db)).toHaveLength(1);
    expect(signalRows(db)).toHaveLength(1);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const unpublishedReplays = routeFactsOf(db, "reconcile_settlement_replayed");
    expect(unpublishedReplays).toHaveLength(1);
    expect(unpublishedReplays[0]!.data).toMatchObject({ lane: "unpublished" });
  });

  /** The reported shape: a persisted launch whose attempt froze a Check identity. */
  async function seedWithOpenCheck(db: TestD1, payload: ReviewJobPayload): Promise<string> {
    const claimed = await claimAttempt(db as never, {
      scope: {
        appId: payload.botRef!.appId,
        installationId: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.pr_number,
      },
      githubAppId: 424242,
      headSha: payload.head_sha!,
      triggeredBy: "octocat",
      action: "opened",
      holder: "consumer-run",
      nowMs: WINDOW_CLOSED_AT - 900_000,
      executionDeadlineMs: WINDOW_CLOSED_AT - 1,
    });
    if (claimed.kind !== "claimed") throw new Error(`expected a claimed Check row, got ${claimed.kind}`);
    const attemptId = claimed.attempt.identity.attemptId;
    const check = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attemptId) as { attempt_key: string; generation: number };
    await seedUnpublished(db, payload, { check });
    return attemptId;
  }

  /** The Check lane's own transition: never written by this pass. */
  function concludeCheck(db: TestD1, attemptId: string): void {
    db.raw
      .prepare(
        `UPDATE review_checks SET terminal_ms = ?, recovery_state = 'done', desired = 'failure', observed = 'failure' WHERE id = ?`,
      )
      .run(WINDOW_CLOSED_AT - 60_000, attemptId);
  }

  test("a landed claim stamp keeps the row selected, and the settlement completes once the Check concludes", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = await seedWithOpenCheck(db, payload);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    // note: The healthy pass lands the record and the delivery-scoped abandonment;
    // the open Check is the only obligation left, so nothing is certified yet.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, WINDOW_CLOSED_AT);
    expect(failureRows(db)).toHaveLength(1);
    expect(JSON.parse(unpublishedSettlement(db).settled_effects!)).toEqual(["claim-stamp", "failure-row"]);
    expect(unpublishedSettlement(db).settled_ms).toBeNull();
    // A replayer never writes the head-wide KV key; the claim fact is D1-only.
    expect(h.kvPuts.filter((put) => put.value === "failed")).toEqual([]);
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(1);

    // note: The row has joined the FAIR incomplete lane: the unpublished batch owes
    // it no further slot, and the lane keeps it selected until the Check concludes.
    expect(
      (await listUnpublishedLaunchSettlements(db, { deadlineBeforeMs: WINDOW_CLOSED_AT, limit: 25 })).map(
        (handoff) => handoff.attemptId,
      ),
    ).toEqual([]);
    expect(
      (
        await listIncompleteSettlements(db, {
          settlingBeforeMs: WINDOW_CLOSED_AT + HANDOFF_RECOVERY_AFTER_MS,
          limit: 25,
        })
      ).map((handoff) => handoff.attemptId),
    ).toEqual([UNPUBLISHED_ATTEMPT]);

    // note: The Check concludes; the fair lane lands that fact from durable state
    // and discharges the settlement. The abandonment is already durable, so this
    // pass records no second fact.
    concludeCheck(db, attemptId);
    await reconcileReviewRoute(
      { ...env, REVIEW_QUEUE: queue as never },
      WINDOW_CLOSED_AT + HANDOFF_RECOVERY_AFTER_MS + 1,
    );

    expect(unpublishedSettlement(db).settled_ms).toEqual(expect.any(Number));
    expect(JSON.parse(unpublishedSettlement(db).settled_effects!)).toEqual(["check", "claim-stamp", "failure-row"]);
    expect(failureRows(db)).toHaveLength(1);
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(1);
  });

  test("a claim stamp that never landed is recovered through the delivery-scoped abandonment", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = await seedWithOpenCheck(db, payload);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const row = (): {
      settled_ms: number | null;
      settled_effects: string | null;
      settling_ms: number | null;
      settlement_dead_letter: string | null;
      settle_attempt_ms: number | null;
    } =>
      db.raw
        .prepare(
          `SELECT settled_ms, settled_effects, settling_ms, settlement_dead_letter, settle_attempt_ms
             FROM review_attempt_handoffs WHERE attempt_id = ?`,
        )
        .get(UNPUBLISHED_ATTEMPT) as {
        settled_ms: number | null;
        settled_effects: string | null;
        settling_ms: number | null;
        settlement_dead_letter: string | null;
        settle_attempt_ms: number | null;
      };

    // note: A LIVE settlement started (settling_ms) on this handoff before any
    // publication was staged, then the host died.
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = ? WHERE attempt_id = ?")
      .run(WINDOW_CLOSED_AT - 600_000, UNPUBLISHED_ATTEMPT);
    // note: A committed `persisted` launch carries the paid result the pass reads back.
    db.raw
      .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
      .run(JSON.stringify({ run: { stdout: "", exitCode: 0 } }), UNPUBLISHED_ATTEMPT);

    // note: The record landed but the host died before the claim fact was written.
    // The open Check is still owed, so the settlement cannot complete yet.
    db.raw
      .prepare(`UPDATE review_attempt_handoffs SET settled_effects = '["failure-row"]' WHERE attempt_id = ?`)
      .run(UNPUBLISHED_ATTEMPT);
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, installation_id, owner, repo, pr_number, head_sha, stage, error, track_id)
         VALUES (?, ?, ?, ?, ?, ?, 'consumer', 'replay', ?)`,
      )
      .run(
        UNPUBLISHED_ATTEMPT,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        UNPUBLISHED_ATTEMPT,
      );
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, WINDOW_CLOSED_AT);
    expect(failureRows(db)).toHaveLength(1);
    // The missing claim is recoverable work, not a dead letter: the pass records
    // the delivery's own abandonment and never writes the head-wide KV key.
    expect(row()).toMatchObject({
      settled_ms: null,
      settled_effects: '["claim-stamp","failure-row"]',
      settlement_dead_letter: null,
    });
    expect(h.kvPuts.filter((put) => put.value === "failed")).toEqual([]);
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(1);

    // note: The Check concludes; the settlement then completes — nothing here was
    // ever unrepairable.
    concludeCheck(db, attemptId);
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, WINDOW_CLOSED_AT + 120_000);
    expect(failureRows(db)).toHaveLength(1);
    expect(row().settled_ms).toEqual(expect.any(Number));
    expect(JSON.parse(row().settled_effects!)).toEqual(["check", "claim-stamp", "failure-row"]);
    expect(row().settlement_dead_letter).toBeNull();
  });

  test("a check-local-abandoned dead letter leaves both recovery lanes and cannot be restarted", async () => {
    const db = await createSeededTestD1();
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    interface LaneRow {
      settled_ms: number | null;
      settled_effects: string | null;
      settling_ms: number | null;
      settlement_dead_letter: string | null;
      settle_attempt_ms: number | null;
    }
    const laneRow = (attemptId: string): LaneRow =>
      db.raw
        .prepare(
          `SELECT settled_ms, settled_effects, settling_ms, settlement_dead_letter, settle_attempt_ms
             FROM review_attempt_handoffs WHERE attempt_id = ?`,
        )
        .get(attemptId) as LaneRow;
    const insertLocalAbandonedCheck = (input: {
      attemptId: string;
      attemptKey: string;
      headSha: string;
    }): void => {
      db.raw
        .prepare(
          `INSERT INTO review_checks
             (id, app_id, github_app_id, installation_id, owner, repo, pr_number, head_sha,
              triggered_by, action, attempt_key, generation, external_id, create_state,
              execution_deadline_ms, desired, observed, recovery_state, attempts, terminal_ms,
              created_ms, updated_ms)
           VALUES (?, ?, 424242, ?, ?, ?, ?, ?, 'settlement', 'review', ?, 1, ?, 'not-sent',
                   900_000, 'in_progress', 'unknown', 'local-error', 0, ?, 1_000, 1_000)`,
        )
        .run(
          `check-${input.attemptId}`,
          TEST_APP_ID,
          TEST_INSTALLATION_ID,
          TEST_OWNER,
          TEST_REPO,
          TEST_PR_NUMBER,
          input.headSha,
          input.attemptKey,
          `ext-${input.attemptId}`,
          WINDOW_CLOSED_AT - 700_000,
        );
    };

    // note: A full older batch of the reported shape: expired, persisted, headed,
    // unpublished launches whose only outstanding effect is a locally abandoned
    // Check. Their failure row and claim stamp already landed, so the incomplete
    // lane names them; the unpublished lane must never take them again.
    const namedPayloads: ReviewJobPayload[] = [];
    const namedIds: string[] = [];
    for (let index = 0; index < ROUTE_RECOVERY_LIMIT; index++) {
      const attemptId = `attempt-lane-abandoned-${index}`;
      const payload = makePayload({ head_sha: String(index).padStart(2, "0").repeat(20) });
      const attemptKey = `lane-check-key-${index}`;
      namedIds.push(attemptId);
      namedPayloads.push(payload);
      await seedUnpublished(db, payload, { attemptId, check: { attempt_key: attemptKey, generation: 1 } });
      // note: The persisted launch's paid result must be readable: the deciding
      // launch read throws on a `persisted` row whose result cannot be read back.
      db.raw
        .prepare("UPDATE review_launches SET result_json = ? WHERE attempt_id = ?")
        .run(JSON.stringify({ run: { stdout: "", exitCode: 0 } }), attemptId);
      insertLocalAbandonedCheck({ attemptId, attemptKey, headSha: payload.head_sha! });
      await settlementRecordInsertStatement(
        db as never,
        {
          target_id: payload.targetId,
          installation_id: payload.installation_id,
          owner: payload.owner,
          repo: payload.repo,
          pr_number: payload.pr_number,
          head_sha: payload.head_sha!,
          stage: "pipeline",
          code: "review.internal.unclassified",
          trackId: attemptId,
          message: "the review failed",
          error: "runner exited 1",
        },
        attemptId,
      ).run();
      db.raw
        .prepare(
          "UPDATE review_attempt_handoffs SET settling_ms = ?, settled_effects = ? WHERE attempt_id = ?",
        )
        .run(WINDOW_CLOSED_AT - 600_000, '["failure-row","claim-stamp"]', attemptId);
    }
    // note: A later, healthy unpublished row behind the whole batch: it must still
    // receive its failure once the named rows have left both lanes.
    const healthyId = "attempt-lane-abandoned-healthy";
    const healthyPayload = makePayload({ head_sha: "h".repeat(40) });
    await seedUnpublished(db, healthyPayload, { attemptId: healthyId });

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, WINDOW_CLOSED_AT);

    expect(failureRows(db)).toHaveLength(ROUTE_RECOVERY_LIMIT + 1);
    expect(String(failureRows(db).at(-1)!.error)).toContain("publication never started");
    expect(laneRow(healthyId).settled_ms).toEqual(expect.any(Number));
    // The healthy row's claim is the delivery-scoped D1 fact; no replayer writes
    // the head-wide KV key.
    expect(abandonmentCount(db, deliveryKeyOf(healthyPayload))).toBe(1);
    expect(h.kvPuts.filter((put) => put.value === "failed")).toEqual([]);
    for (const attemptId of namedIds) {
      const row = laneRow(attemptId);
      expect(row).toMatchObject({
        settled_ms: null,
        settling_ms: null,
        settlement_dead_letter: "check-local-abandoned",
      });
      expect(new Set(JSON.parse(row.settled_effects!) as string[])).toEqual(
        new Set(["failure-row", "claim-stamp"]),
      );
      expect(row.settle_attempt_ms).toEqual(expect.any(Number));
    }
    const namedStamps: Record<string, number | null> = Object.fromEntries(
      namedIds.map((attemptId) => [attemptId, laneRow(attemptId).settle_attempt_ms]),
    );
    const namedEffects: Record<string, string | null> = Object.fromEntries(
      namedIds.map((attemptId) => [attemptId, laneRow(attemptId).settled_effects]),
    );

    // note: Successive sweeps neither re-select the named rows nor rewrite them:
    // both lanes exclude the disposition, so no slot, stamp, failure row or claim
    // write is spent on them again.
    for (const at of [WINDOW_CLOSED_AT + 60_000, WINDOW_CLOSED_AT + 120_000]) {
      await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, at);
      expect(failureRows(db)).toHaveLength(ROUTE_RECOVERY_LIMIT + 1);
      expect(h.kvPuts.filter((put) => put.value === "failed")).toEqual([]);
      expect(abandonmentCount(db, deliveryKeyOf(healthyPayload))).toBe(1);
      const incomplete = (await listIncompleteSettlements(db, { settlingBeforeMs: at, limit: 25 })).map(
        (handoff) => handoff.attemptId,
      );
      const unpublished = (
        await listUnpublishedLaunchSettlements(db, { deadlineBeforeMs: at, limit: 25 })
      ).map((handoff) => handoff.attemptId);
      for (const attemptId of namedIds) {
        expect(incomplete).not.toContain(attemptId);
        expect(unpublished).not.toContain(attemptId);
        expect(laneRow(attemptId).settle_attempt_ms).toBe(namedStamps[attemptId]!);
        expect(laneRow(attemptId).settled_effects).toBe(namedEffects[attemptId]!);
      }
    }

    // note: The disposition is terminal against the shared writers too: neither
    // begin re-opens `settling_ms`, and no settlement statement rewrites it.
    const named = namedIds[0]!;
    const namedDeliveryKey = deliveryKeyOf(namedPayloads[0]!);
    const at = WINDOW_CLOSED_AT + 180_000;
    await beginAttemptSettlement(db as never, namedDeliveryKey, at);
    expect(laneRow(named).settling_ms).toBeNull();
    await db.batch([
      db
        .prepare("UPDATE review_attempt_handoffs SET updated_ms = updated_ms WHERE attempt_id = ?")
        .bind(named),
      beginAttemptSettlementStatement(db as never, namedDeliveryKey, at),
    ]);
    expect(laneRow(named).settling_ms).toBeNull();
    expect(await markAttemptSettled(db as never, namedDeliveryKey, ["failure-row"], ["failure-row"], at)).toBe(
      false,
    );
    expect(laneRow(named)).toMatchObject({
      settled_ms: null,
      settled_effects: namedEffects[named]!,
      settlement_dead_letter: "check-local-abandoned",
    });
  });

  test("a crash after the failure row but before the abandonment is finished by the next pass", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedUnpublished(db, payload);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    // note: The failure row lands, then the abandonment write faults. The pass leaves
    // the effect owed (no `settled_ms`) instead of certifying it, and the accepted row
    // has ALREADY joined the fair incomplete lane.
    await reconcileReviewRoute(
      { ...env, DB: abandonmentWriteFaults(db) as never, REVIEW_QUEUE: queue as never },
      WINDOW_CLOSED_AT,
    );
    expect(failureRows(db)).toHaveLength(1);
    expect(unpublishedSettlement(db).settled_ms).toBeNull();
    expect(JSON.parse(unpublishedSettlement(db).settled_effects!)).toEqual(["failure-row"]);
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(0);
    expect(h.kvPuts.filter((put) => put.value === "failed")).toEqual([]);
    expect(
      (
        await listUnpublishedLaunchSettlements(db, {
          deadlineBeforeMs: WINDOW_CLOSED_AT + 60_000,
          limit: ROUTE_RECOVERY_LIMIT,
        })
      ).map((handoff) => handoff.attemptId),
    ).toEqual([]);
    expect(
      (
        await listIncompleteSettlements(db, {
          settlingBeforeMs: WINDOW_CLOSED_AT + HANDOFF_RECOVERY_AFTER_MS,
          limit: ROUTE_RECOVERY_LIMIT,
        })
      ).map((handoff) => handoff.attemptId),
    ).toEqual([UNPUBLISHED_ATTEMPT]);

    // note: The next real pass records the delivery's abandonment and completes the
    // settlement; repeated passes never re-record the effect they can read back.
    await reconcileReviewRoute(
      { ...env, REVIEW_QUEUE: queue as never },
      WINDOW_CLOSED_AT + HANDOFF_RECOVERY_AFTER_MS + 1,
    );
    expect(failureRows(db)).toHaveLength(1);
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(1);
    expect(unpublishedSettlement(db).settled_ms).toEqual(expect.any(Number));
    expect(JSON.parse(unpublishedSettlement(db).settled_effects!)).toEqual(["claim-stamp", "failure-row"]);

    await reconcileReviewRoute(
      { ...env, REVIEW_QUEUE: queue as never },
      WINDOW_CLOSED_AT + 2 * HANDOFF_RECOVERY_AFTER_MS,
    );
    expect(failureRows(db)).toHaveLength(1);
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(1);
  });

  test("a full older batch of abandonment faults still lets a younger row through", async () => {
    const db = await createSeededTestD1();
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const laneRow = (
      attemptId: string,
    ): {
      settled_ms: number | null;
      settled_effects: string | null;
      settling_ms: number | null;
      settle_attempt_ms: number | null;
      settlement_dead_letter: string | null;
    } =>
      db.raw
        .prepare(
          `SELECT settled_ms, settled_effects, settling_ms, settle_attempt_ms, settlement_dead_letter
             FROM review_attempt_handoffs WHERE attempt_id = ?`,
        )
        .get(attemptId) as {
        settled_ms: number | null;
        settled_effects: string | null;
        settling_ms: number | null;
        settle_attempt_ms: number | null;
        settlement_dead_letter: string | null;
      };

    // note: A full batch of OLDER rows whose abandonment write keeps faulting, and one
    // younger healthy row behind them: the older rows must not monopolise the
    // unpublished batch on every sweep.
    const oldPayloads: ReviewJobPayload[] = [];
    const oldIds: string[] = [];
    for (let index = 0; index < ROUTE_RECOVERY_LIMIT; index++) {
      const attemptId = `attempt-abandon-old-${index}`;
      const payload = makePayload({ head_sha: `${index}`.padStart(2, "0").repeat(20) });
      oldIds.push(attemptId);
      oldPayloads.push(payload);
      await seedUnpublished(db, payload, { attemptId });
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET deadline_ms = ? WHERE attempt_id = ?")
        .run(WINDOW_CLOSED_AT - 100_000, attemptId);
    }
    const healthyId = "attempt-abandon-healthy";
    const healthyPayload = makePayload({ head_sha: "y".repeat(40) });
    await seedUnpublished(db, healthyPayload, { attemptId: healthyId });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET deadline_ms = ? WHERE attempt_id = ?")
      .run(WINDOW_CLOSED_AT - 1, healthyId);

    // Sweep 1: the older 25 take the whole batch and every abandonment write faults.
    await reconcileReviewRoute(
      { ...env, DB: abandonmentWriteFaults(db, "attempt-abandon-old-") as never, REVIEW_QUEUE: queue as never },
      WINDOW_CLOSED_AT,
    );
    expect(failureRows(db)).toHaveLength(ROUTE_RECOVERY_LIMIT);
    for (let index = 0; index < oldIds.length; index++) {
      const attemptId = oldIds[index]!;
      expect(laneRow(attemptId)).toMatchObject({
        settled_ms: null,
        settled_effects: '["failure-row"]',
        settling_ms: WINDOW_CLOSED_AT,
        settlement_dead_letter: null,
      });
      expect(abandonmentCount(db, deliveryKeyOf(oldPayloads[index]!))).toBe(0);
    }
    expect(laneRow(healthyId)).toMatchObject({ settled_ms: null, settling_ms: null });

    // Sweep 2: the faulted rows have LEFT the unpublished batch (the fair incomplete
    // lane owns them now), so the younger healthy row gets its turn.
    await reconcileReviewRoute(
      { ...env, REVIEW_QUEUE: queue as never },
      WINDOW_CLOSED_AT + 60_000,
    );
    expect(failureRows(db)).toHaveLength(ROUTE_RECOVERY_LIMIT + 1);
    expect(laneRow(healthyId).settled_ms).toEqual(expect.any(Number));
    expect(abandonmentCount(db, deliveryKeyOf(healthyPayload))).toBe(1);
    for (const attemptId of oldIds) expect(laneRow(attemptId).settled_ms).toBeNull();
    const owed = (
      await listIncompleteSettlements(db, {
        settlingBeforeMs: WINDOW_CLOSED_AT + HANDOFF_RECOVERY_AFTER_MS,
        limit: ROUTE_RECOVERY_LIMIT,
      })
    ).map((handoff) => handoff.attemptId);
    expect(owed.sort()).toEqual([...oldIds].sort());

    // Sweep 3: the fair lane retries them in bounded order and each one settles once
    // its abandonment write succeeds.
    await reconcileReviewRoute(
      { ...env, REVIEW_QUEUE: queue as never },
      WINDOW_CLOSED_AT + HANDOFF_RECOVERY_AFTER_MS + 1,
    );
    expect(failureRows(db)).toHaveLength(ROUTE_RECOVERY_LIMIT + 1);
    for (let index = 0; index < oldIds.length; index++) {
      expect(laneRow(oldIds[index]!).settled_ms).toEqual(expect.any(Number));
      expect(abandonmentCount(db, deliveryKeyOf(oldPayloads[index]!))).toBe(1);
    }
  });

  test("a mark fault between the row and its fact lands neither, and the retry lands one", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedUnpublished(db, payload);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    // note: The settle-once mark throws WHILE the batch executes — after its INSERT has
    // run. One persistence step means the transaction takes the insert down with it:
    // a row without its fact could never be recognized by a later pass.
    await reconcileReviewRoute(
      { ...env, DB: withoutMarkWrites(db) as never, REVIEW_QUEUE: queue as never },
      WINDOW_CLOSED_AT,
    );
    expect(failureRows(db)).toHaveLength(0);
    expect(unpublishedSettlement(db).settled_ms).toBeNull();
    expect(unpublishedSettlement(db).settled_effects).toBeNull();

    // note: The healthy retry lands both, once — and a repeated pass changes nothing:
    // the completed settlement and the effects it records stay exactly as written.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, WINDOW_CLOSED_AT + 60_000);
    expect(failureRows(db)).toHaveLength(1);
    const completed = unpublishedSettlement(db);
    expect(completed.settled_ms).toEqual(expect.any(Number));

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, WINDOW_CLOSED_AT + 120_000);
    expect(failureRows(db)).toHaveLength(1);
    expect(unpublishedSettlement(db)).toEqual(completed);
  });

  test("a staged publication keeps the outcome with the publication lane", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedUnpublished(db, payload);
    // note: `collect` DID stage the body — the M8 lane may still send it, so this pass
    // must not declare the review lost.
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
         VALUES ('pub-staged', ?, ?, ?, ?, ?, ?, 'review', 'prepared', '{}', NULL, 0, 'pending', ?, ?)`,
      )
      .run(
        payload.botRef!.appId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        WINDOW_CLOSED_AT - 800_000,
        WINDOW_CLOSED_AT - 800_000,
      );
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, WINDOW_CLOSED_AT);

    expect(failureRows(db)).toHaveLength(0);
    expect(unpublishedSettlement(db).settled_ms).toBeNull();
  });

  /**
   * The abandonment batch's seam: when the batch carrying the delivery's fact
   * is about to execute, another owner has ALREADY settled (or dead-lettered)
   * the row. A successful INSERT followed by a refused UPDATE must therefore
   * leave neither — a zero-change UPDATE rolls nothing back.
   */
  function beforeAbandonmentBatch(db: TestD1, hook: () => void): D1Like {
    type Tagged = D1StatementLike & { ownsAbandonment?: boolean };
    const wrap = (sql: string, st: D1StatementLike, tag = false): Tagged => ({
      ownsAbandonment: tag || sql.includes("INSERT INTO review_settlement_abandonments"),
      bind: (...values: unknown[]) =>
        wrap(sql, st.bind(...values), tag || sql.includes("INSERT INTO review_settlement_abandonments")),
      first: () => st.first(),
      all: () => st.all(),
      run: () => st.run(),
    });
    return {
      prepare: (sql: string) => wrap(sql, db.prepare(sql)),
      batch: async (statements: D1StatementLike[]) => {
        if (statements.some((statement) => (statement as Tagged).ownsAbandonment === true)) hook();
        return db.batch(statements);
      },
      raw: db.raw,
    } as unknown as D1Like;
  }

  /**
   * The unpublished selector's own seam: `afterSelection` runs on the first
   * statement the pass prepares after that selector answered — the window
   * between its snapshot and the guarded transition.
   */
  function withUnpublishedRace(db: TestD1, afterSelection: () => void): D1Like {
    let selected = false;
    return {
      prepare: (sql: string) => {
        const statement = db.prepare(sql);
        const isSelector = sql.includes("FROM review_attempt_handoffs h") && sql.includes("ORDER BY h.deadline_ms");
        if (!isSelector) {
          if (selected) {
            selected = false;
            afterSelection();
          }
          return statement;
        }
        let bound = statement;
        const racing: D1StatementLike = {
          bind: (...values: unknown[]) => {
            bound = bound.bind(...values);
            return racing;
          },
          first: <T = Record<string, unknown>>() => bound.first<T>(),
          run: <T = Record<string, unknown>>() => bound.run<T>(),
          all: async <T = Record<string, unknown>>() => {
            const answer = await bound.all<T>();
            selected = true;
            return answer;
          },
        };
        return racing;
      },
      batch: (statements: D1StatementLike[]) => db.batch(statements),
    } as unknown as D1Like;
  }

  /** This attempt's OWN journal, as `collect` would have staged it. */
  function stageOwnJournal(db: TestD1, payload: ReviewJobPayload, attemptId: string): void {
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
         VALUES ('pub-race', ?, ?, ?, ?, ?, ?, 'review', 'prepared', ?, NULL, 0, 'pending', ?, ?)`,
      )
      .run(
        payload.botRef!.appId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        JSON.stringify({ admittedAttemptId: attemptId }),
        WINDOW_CLOSED_AT - 1,
        WINDOW_CLOSED_AT - 1,
      );
  }

  function handoffRow(
    db: TestD1,
    attemptId = UNPUBLISHED_ATTEMPT,
  ): {
    settled_ms: number | null;
    settled_effects: string | null;
    settling_ms: number | null;
    settle_attempt_ms: number | null;
    settlement_dead_letter: string | null;
  } {
    return db.raw
      .prepare(
        `SELECT settled_ms, settled_effects, settling_ms, settle_attempt_ms, settlement_dead_letter
           FROM review_attempt_handoffs WHERE attempt_id = ?`,
      )
      .get(attemptId) as never;
  }

  test("a row another owner settles before the abandonment batch records no admission fact", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedUnpublished(db, payload);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const competingAt = WINDOW_CLOSED_AT + 7;

    // note: The competing owner finishes the attempt between this pass's failure
    // row and its abandonment batch. Its terminal facts must stand untouched, and
    // the refused effect must take the preceding INSERT down with it: an
    // admission-visible fact for a row the pass no longer owns would let a
    // redelivery run a settled attempt.
    const racing = beforeAbandonmentBatch(db, () => {
      db.raw
        .prepare(
          `UPDATE review_attempt_handoffs
              SET settled_ms = ?, settled_effects = '["failure-row","claim-stamp"]', settling_ms = NULL
            WHERE attempt_id = ?`,
        )
        .run(competingAt, UNPUBLISHED_ATTEMPT);
    });

    await reconcileReviewRoute({ ...env, DB: racing as never, REVIEW_QUEUE: queue as never }, WINDOW_CLOSED_AT);

    expect(handoffRow(db)).toEqual({
      settled_ms: competingAt,
      settled_effects: '["failure-row","claim-stamp"]',
      settling_ms: null,
      settle_attempt_ms: WINDOW_CLOSED_AT,
      settlement_dead_letter: null,
    });
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(0);
  });

  test("a journal staged for this attempt after selection is never diagnosed as never-started", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedUnpublished(db, payload);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    // note: The same attempt's journal lands between the selector's snapshot and
    // the guarded promotion. Whichever write wins first owns the row: the
    // publication lane does, so this pass stages nothing, writes no failure and
    // records no abandonment.
    await reconcileReviewRoute(
      {
        ...env,
        DB: withUnpublishedRace(db, () => stageOwnJournal(db, payload, UNPUBLISHED_ATTEMPT)) as never,
        REVIEW_QUEUE: queue as never,
      },
      WINDOW_CLOSED_AT,
    );

    expect(failureRows(db)).toHaveLength(0);
    expect(unpublishedSettlement(db)).toEqual({ settled_ms: null, settled_effects: null });
    expect(handoffRow(db).settling_ms).toBeNull();
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(0);
  });

  test("a skip recorded after selection is not promoted into the fair lane", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedUnpublished(db, payload);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    // note: A landed `skip` means the delivery belongs to the successor outbox.
    // The guarded transition re-evaluates it, so this pass writes no start, no
    // failure and no settlement for work another owner took.
    await reconcileReviewRoute(
      {
        ...env,
        DB: withUnpublishedRace(db, () => {
          db.raw
            .prepare(`UPDATE review_attempt_handoffs SET settled_effects = '["skip"]' WHERE attempt_id = ?`)
            .run(UNPUBLISHED_ATTEMPT);
        }) as never,
        REVIEW_QUEUE: queue as never,
      },
      WINDOW_CLOSED_AT,
    );

    expect(failureRows(db)).toHaveLength(0);
    expect(unpublishedSettlement(db)).toEqual({ settled_ms: null, settled_effects: '["skip"]' });
    expect(handoffRow(db).settling_ms).toBeNull();
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(0);
  });
});

// note: ---------------------------------------------------------------------------
// The lost-reply observation window (I-000694)
// ---------------------------------------------------------------------------

describe("a launched attempt whose paid reply was lost", () => {
  const CREATED_AT = 19_400_000;
  const LAUNCHED_AT = 20_000_000;
  const CAP_MS = 1_200_000;
  const DEADLINE_MS = CREATED_AT + CAP_MS;
  const WINDOW_MS = 900_000;
  const SETTLES_AT = DEADLINE_MS + WINDOW_MS;

  /**
   * The reported shape: the paid exec was issued, its reply never arrived, and
   * the live settlement deliberately left the row `launched` with no outcome —
   * because a paid child may still be running. `check` carries the attempt's
   * frozen Check identity when the attempt had one.
   */
  async function seedLaunched(
    db: TestD1,
    payload: ReturnType<typeof makePayload>,
    options: { attemptId: string; launchedAtMs: number; check?: { attempt_key: string; generation: number } },
  ): Promise<void> {
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: options.attemptId,
      payload,
      nowMs: CREATED_AT,
      createdMs: CREATED_AT,
      enqueuedMs: 0,
      deadlineMs: DEADLINE_MS,
    });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET state = 'created' WHERE attempt_id = ?")
      .run(options.attemptId);
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, activated_ms, attempt_key, attempt_generation)
         VALUES (?, 'launched', ?, ?, ?, ?, ?)`,
      )
      .run(
        options.attemptId,
        CREATED_AT,
        options.launchedAtMs,
        CREATED_AT,
        options.check?.attempt_key ?? null,
        options.check?.generation ?? null,
      );
  }

  /** The attempt's Check row, claimed the way the consumer claims it. */
  async function openCheck(
    db: TestD1,
    payload: ReturnType<typeof makePayload>,
    nowMs: number,
  ): Promise<{ attempt_key: string; generation: number; id: string }> {
    const claimed = await claimAttempt(db as never, {
      scope: {
        appId: payload.botRef!.appId,
        installationId: payload.installation_id,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.pr_number,
      },
      githubAppId: 424242,
      headSha: payload.head_sha!,
      triggeredBy: "octocat",
      action: "opened",
      holder: "consumer-run",
      nowMs,
      executionDeadlineMs: nowMs + 900_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`expected a claimed Check row, got ${claimed.kind}`);
    const id = claimed.attempt.identity.attemptId;
    const row = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(id) as { attempt_key: string; generation: number };
    // note: Released, as the dead host's invocation leaves it.
    db.raw.prepare("UPDATE review_checks SET holder = NULL, lease_until_ms = NULL WHERE id = ?").run(id);
    return { ...row, id };
  }

  function launchRow(db: TestD1, attemptId: string): { state: string; result_outcome: string | null } {
    return db.raw
      .prepare("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?")
      .get(attemptId) as { state: string; result_outcome: string | null };
  }

  test("a row past the window settles once as a lost reply, and the launch row stops holding capacity", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply";
    const check = await openCheck(db, payload, LAUNCHED_AT);
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT, check });
    // note: The attempt's own admission row, expired by TTL: before the settlement
    // the launch row's `launched`/no-outcome shape keeps it holding its slot.
    const holdKey = {
      installation_id: payload.installation_id,
      owner: payload.owner,
      repo: payload.repo,
      pr_number: payload.pr_number,
      workspace_id: "default",
    };
    const admission = {
      systemCap: 32,
      workspaceCap: 16,
      ttlSeconds: 600,
      headSha: payload.head_sha ?? null,
      now: new Date(SETTLES_AT).toISOString(),
    };
    db.raw
      .prepare(
        `INSERT INTO review_inflight
           (installation_id, owner, repo, pr_number, workspace_id, attempt_id, head_sha, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, 'default', ?, ?, ?, ?)`,
      )
      .run(
        holdKey.installation_id,
        holdKey.owner,
        holdKey.repo,
        holdKey.pr_number,
        attemptId,
        payload.head_sha ?? "",
        new Date(LAUNCHED_AT - 600_000).toISOString(),
        new Date(SETTLES_AT - 1).toISOString(),
      );
    // note: Held: an expired TTL is not enough while the launch row reads `launched`
    // with no outcome, so a fresh admission for the same PR is refused.
    expect(await acquireInflight(db as never, holdKey, { ...admission, attemptId: "attempt-refused" })).toMatchObject({
      ok: false,
      reason: "pr-held",
    });
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    // note: Visible and terminal: the failure row carries the approved code, its
    // record names the raw observation, and the launch row left `launched` — which
    // is what stops `PAID_STATE_UNKNOWN` holding the capacity slot.
    expect(failureRows(db)).toHaveLength(1);
    expect(failureRows(db)[0]!.error_code).toBe("review.paid.reply_lost");
    expect(failureRows(db)[0]!.track_id).toBe(attemptId);
    expect(failureRows(db)[0]!.error).toBe(
      "its attempt deadline plus the post-deadline grace elapsed, and no reply ever arrived",
    );
    expect(failureRows(db)[0]!.message).toContain("never came back");
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    // note: That move IS the capacity release. Both arms of the hold are gone: the
    // launch row no longer reads `launched` with no outcome, and it is revoked, so
    // the expired admission row stops counting even though the attempt activated.
    const settledLaunch = db.raw
      .prepare("SELECT activated_ms, revoked_ms FROM review_launches WHERE attempt_id = ?")
      .get(attemptId) as { activated_ms: number | null; revoked_ms: number | null };
    expect(settledLaunch.revoked_ms).toEqual(expect.any(Number));
    // note: The takeover a successor performs for that freed slot succeeds.
    expect(await acquireInflight(db as never, holdKey, {
      ...admission,
      attemptId: "attempt-fresh",
      priorStopped: { attemptId },
    })).toEqual({ ok: true });
    // note: The Check keeps its obligation: the lane that concludes it owns the
    // terminal update, and this pass only made the attempt terminal.
    const checkRow = db.raw
      .prepare("SELECT terminal_ms, desired FROM review_checks WHERE id = ?")
      .get(check.id) as { terminal_ms: number | null; desired: string };
    expect(checkRow.terminal_ms).toBeNull();

    // note: Completed: a second pass writes nothing new — the failure row is
    // attempt-keyed and the launch row no longer matches the selector.
    const settled = failureRows(db);
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + 60_000);
    expect(failureRows(db)).toEqual(settled);
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    // The Check still owes its remote proof: the attempt's effects landed, but
    // the settlement mark did not, so no fact may claim it settled.
    expect(
      db.raw.prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?").get(attemptId),
    ).toEqual({ settled_ms: null });
    expect(routeFactsOf(db, "reconcile_lost_reply_settled")).toHaveLength(0);
  });

  test("the crash window's handoff is released, and stops being scheduled once its Check concludes", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-crash-window";
    const check = await openCheck(db, payload, LAUNCHED_AT);
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT, check });
    // The dead live settlement's exact state: it began settling, committed its
    // attempt-keyed record, and stopped before it could move the launch row.
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = ? WHERE attempt_id = ?")
      .run(SETTLES_AT - 10 * 60_000, attemptId);
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'the phase returned', 'review.internal.unclassified', ?, 'the phase returned', datetime('now'))`,
      )
      .run(
        attemptId,
        payload.targetId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        attemptId,
      );
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const incomplete = { settlingBeforeMs: SETTLES_AT, limit: ROUTE_RECOVERY_LIMIT };
    const scheduled = async (at: number): Promise<string[]> =>
      (await listIncompleteSettlements(db as never, { ...incomplete, settlingBeforeMs: at })).map(
        (row) => row.attemptId,
      );

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    // note: The release, and only the release: one record, no revoke, no claim —
    // a non-owner writes none of the other's effects.
    expect(failureRows(db)).toHaveLength(1);
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    expect(revokedAt(db, attemptId)).toBeNull();
    expect(h.kvPuts).toHaveLength(0);
    // note: The Check is still owed, so the handoff STAYS scheduled for the lane
    // that can land it — a settlement every remaining obligation can still
    // satisfy is never dropped.
    expect(await scheduled(SETTLES_AT)).toEqual([attemptId]);
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + 60_000);
    expect(failureRows(db)).toHaveLength(1);
    expect(await scheduled(SETTLES_AT + 60_000)).toEqual([attemptId]);
    expect(h.kvPuts).toHaveLength(0);

    // note: The Check concludes. The next pass lands that fact, and the only
    // effect still owed is the head-wide stamp no non-owner may write — so the
    // row leaves the lane instead of being retried forever.
    db.raw
      .prepare(
        `UPDATE review_checks SET terminal_ms = ?, recovery_state = 'done', desired = 'failure', observed = 'failure' WHERE id = ?`,
      )
      .run(SETTLES_AT - 60_000, check.id);
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + 120_000);

    expect(await scheduled(SETTLES_AT + 120_000)).toEqual([]);
    expect(failureRows(db)).toHaveLength(1);
    expect(h.kvPuts).toHaveLength(0);
  });

  test("a record a previous build wrote under a random id is reused, never duplicated", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-legacy-record";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    // The pre-change live settlement's row: a random id, the attempt in `track_id`.
    const legacyId = "9f1c0e6a-0000-4000-8000-000000000001";
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'recorded by the old build', 'review.internal.unclassified', ?, 'recorded by the old build', datetime('now'))`,
      )
      .run(
        legacyId,
        payload.targetId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        attemptId,
      );
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    // note: The old row IS the settlement's record: reused byte-identical, with
    // the release on top and no second row for the same attempt.
    expect(failureRows(db)).toHaveLength(1);
    expect(failureRows(db)[0]!.id).toBe(legacyId);
    expect(String(failureRows(db)[0]!.error)).toBe("recorded by the old build");
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    expect(h.kvPuts).toHaveLength(0);
  });

  test("a crash window over a legacy record releases once: no second record, no revoke, no claim", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-legacy-crash";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    seedHeldAdmission(db, payload, attemptId);
    // The dead live settlement's state: it began settling, and the record it left
    // is a previous build's (random id, the attempt only in `track_id`). The
    // launch row never moved.
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = ? WHERE attempt_id = ?")
      .run(SETTLES_AT - 10 * 60_000, attemptId);
    const legacyId = "6c1f0d2e-1111-4222-8333-944455556666";
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'recorded by the old build', 'review.internal.unclassified', ?, 'recorded by the old build', datetime('now'))`,
      )
      .run(
        legacyId,
        payload.targetId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        attemptId,
      );
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const ledgerOf = (): { settled_ms: number | null; settled_effects: string | null; settling_ms: number | null } =>
      db.raw
        .prepare("SELECT settled_ms, settled_effects, settling_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(attemptId) as { settled_ms: number | null; settled_effects: string | null; settling_ms: number | null };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    // ONE record: the legacy row, untouched — the guarded insert proved it exists,
    // so this pass created nothing.
    expect(failureRows(db)).toHaveLength(1);
    expect(failureRows(db)[0]!.id).toBe(legacyId);
    expect(String(failureRows(db)[0]!.error)).toBe("recorded by the old build");
    // The release landed, and the landed fact rode in the same batch as it.
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    expect(JSON.parse(ledgerOf().settled_effects ?? "[]") as string[]).toContain("failure-row");
    // A pass that created no record revokes nothing and claims nothing.
    expect(revokedAt(db, attemptId)).toBeNull();
    expect(h.kvPuts).toHaveLength(0);
    // The PR is still held: taking the slot is the stop proof's call, not a
    // silent handover from a non-owner.
    expect(
      await acquireInflight(db as never, holdOf(payload), { ...admissionAt(SETTLES_AT, payload), attemptId: "attempt-fresh" }),
    ).toMatchObject({ ok: false, reason: "pr-held" });

    // A second pass changes nothing: one record, still no revoke, still no claim.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + 60_000);
    expect(failureRows(db)).toHaveLength(1);
    expect(revokedAt(db, attemptId)).toBeNull();
    expect(h.kvPuts).toHaveLength(0);
  });

  test("an insert fault revokes nothing and leaves the slot held", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-insert-fault";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    seedHeldAdmission(db, payload, attemptId);
    const env = await h.makeEnv({ DB: insertFaults(db) as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    // note: The insert never ran: the batch rolled back, so the row was neither
    // retired nor released, and the lane retries it on the next pass.
    expect(failureRows(db)).toHaveLength(0);
    expect(launchRow(db, attemptId)).toEqual({ state: "launched", result_outcome: null });
    expect(revokedAt(db, attemptId)).toBeNull();
    expect(
      await acquireInflight(db as never, holdOf(payload), { ...admissionAt(SETTLES_AT, payload), attemptId: "attempt-fresh" }),
    ).toMatchObject({ ok: false, reason: "pr-held" });

    // note: The clean retry is the owner: one record, and the revoke that only a
    // creating pass may write.
    await reconcileReviewRoute(
      { ...(await h.makeEnv({ DB: db as never })), REVIEW_QUEUE: queue as never },
      SETTLES_AT + 60_000,
    );
    expect(failureRows(db)).toHaveLength(1);
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    expect(revokedAt(db, attemptId)).toEqual(expect.any(Number));
  });

  test("a pre-batch read fault over an existing record revokes nothing and claims nothing", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-read-fault-recorded";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    seedHeldAdmission(db, payload, attemptId);
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'recorded elsewhere', 'review.internal.unclassified', ?, 'recorded elsewhere', datetime('now'))`,
      )
      .run(
        attemptId,
        payload.targetId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        attemptId,
      );
    // note: The composition read (the handoff) fails once. There is no record
    // content to compose — and the durable record already exists — so the release
    // must still land while nothing is revoked and nothing is claimed.
    let faults = 1;
    const racing = withReconcilerRace(db, {});
    const faulty: D1Like = {
      prepare: (sql: string) => {
        if (faults > 0 && sql.includes("FROM review_attempt_handoffs WHERE attempt_id = ?")) {
          faults -= 1;
          throw new Error("handoff read unavailable");
        }
        return racing.prepare(sql);
      },
      batch: (statements: D1StatementLike[]) => racing.batch(statements),
    } as unknown as D1Like;
    const env = await h.makeEnv({ DB: faulty as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    expect(failureRows(db)).toHaveLength(1);
    expect(String(failureRows(db)[0]!.error)).toBe("recorded elsewhere");
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    expect(revokedAt(db, attemptId)).toBeNull();
    expect(h.kvPuts).toHaveLength(0);
    // note: The landed fact still rode in the batch: the record exists and the
    // row was live, so a stop right after cannot leave the fact missing.
    const ledger = db.raw
      .prepare("SELECT settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(attemptId) as { settled_effects: string | null };
    expect(JSON.parse(ledger.settled_effects ?? "[]") as string[]).toContain("failure-row");
  });

  test("the release records its landed fact in the batch, so a mark fault still proves it", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-fact-before-mark";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = ? WHERE attempt_id = ?")
      .run(SETTLES_AT - 10 * 60_000, attemptId);
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'recorded elsewhere', 'review.internal.unclassified', ?, 'recorded elsewhere', datetime('now'))`,
      )
      .run(
        attemptId,
        payload.targetId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        attemptId,
      );
    // note: The MARK write is what fails: the release batch itself (with the
    // landed fact) is unaffected, because batch statements execute unwrapped.
    const env = await h.makeEnv({ DB: markWriteFaults(db) as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    const ledger = db.raw
      .prepare("SELECT settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(attemptId) as { settled_ms: number | null; settled_effects: string | null };
    // note: The batch's own fact is the only proof left: the mark never landed,
    // and the next pass reads this to know the record exists.
    expect(JSON.parse(ledger.settled_effects ?? "[]") as string[]).toContain("failure-row");
    expect(ledger.settled_ms).toBeNull();
    expect(failureRows(db)).toHaveLength(1);
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
  });

  test("a per-stage recheck row is not the attempt's settlement record", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-recheck-only";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    const subRecords = [
      { id: `${attemptId}:recheck`, stage: "recheck" },
      { id: `${attemptId}:usage`, stage: "usage" },
      { id: "6a2d9c41-3e58-4b06-9d77-2f5c8b0a1e34", stage: "usage" },
    ];
    for (const sub of subRecords) {
      db.raw
        .prepare(
          `INSERT INTO review_failures (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, message, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'a sub-record', 'review.internal.unclassified', ?, 'a sub-record', datetime('now'))`,
        )
        .run(
          sub.id,
          payload.targetId,
          payload.installation_id,
          payload.owner,
          payload.repo,
          payload.pr_number,
          payload.head_sha,
          sub.stage,
          attemptId,
        );
    }
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    // note: The sub-records share the attempt's `track_id` but are not the
    // settlement record — the `<attempt>:<stage>` namespace AND the attribution
    // stage vocabulary both have to be outside the settlement's — so the lane
    // still writes the attempt's own one row.
    expect(failureRows(db).map((row) => row.id).sort()).toEqual(
      [...subRecords.map((sub) => sub.id), attemptId].sort(),
    );
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
  });

  test("a row past its deadline but inside the post-deadline grace is left alone", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-young";
    const check = await openCheck(db, payload, LAUNCHED_AT);
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT, check });
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    // note: The deadline passed but the grace has not elapsed: a paid child may
    // still be finishing its post-runner reads, and the live settlement's hold
    // is exactly what protects it.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT - 1);

    expect(failureRows(db)).toHaveLength(0);
    expect(launchRow(db, attemptId)).toEqual({ state: "launched", result_outcome: null });
  });

  test("a row at the floor window with its deadline still ahead is left alone", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-live-deadline";
    const check = await openCheck(db, payload, LAUNCHED_AT);
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT, check });
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.lostReply.settle_ms', ?, ?)`,
      )
      .run(String(LOST_REPLY_SETTLE_MIN_MS), new Date().toISOString());
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    // note: Well past `launched + min` — where the launch-anchored window used to
    // settle — but one ms short of the attempt's deadline: the child is still
    // live, so nothing is declared lost.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, DEADLINE_MS - 1);

    expect(failureRows(db)).toHaveLength(0);
    expect(launchRow(db, attemptId)).toEqual({ state: "launched", result_outcome: null });
  });

  test("a settlement fault after the batch is logged, and the row stays terminal", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-fault-after-batch";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    // note: The fault lands AFTER the guarded batch committed `failed`/revoked:
    // the delivery's abandonment is the first effect that writes after it.
    const env = {
      ...(await h.makeEnv({ DB: abandonmentWriteFaults(db) as never })),
      log: h.testLog,
    };
    const queue = { send: async () => {} };
    const before = h.logLines.length;

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never, log: h.testLog }, SETTLES_AT);

    // note: The attempt is already terminal — only the incomplete-settlement lane
    // can finish it — so the fault must be visible, not swallowed.
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    const faultLine = h.logLines.slice(before).find((line) => line.fields.attempt_id === attemptId);
    expect(faultLine?.msg).toContain("incomplete-settlement lane owes the rest");
    expect(faultLine?.fields.error_cause).toBe("abandonment write failed");
    expect(faultLine?.fields.head_sha).toBe(payload.head_sha!);
  });

  test("a pre-column row with no frozen deadline settles once the cap ceiling plus the window has passed", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-unanchored";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    // note: A pre-column row: it froze no deadline, so the only bound that can
    // prove its child dead is the cap's own validation ceiling above its launch.
    db.raw.prepare("UPDATE review_attempt_handoffs SET deadline_ms = NULL WHERE attempt_id = ?").run(attemptId);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const bound = LAUNCHED_AT + REVIEW_ATTEMPT_CAP_MAX_MS + WINDOW_MS;

    // note: Older than the window but younger than the ceiling: a paid child
    // admitted under a large cap may still be live, so it is left alone.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, bound - 1);
    expect(failureRows(db)).toHaveLength(0);
    expect(launchRow(db, attemptId)).toEqual({ state: "launched", result_outcome: null });

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, bound);

    expect(failureRows(db)).toHaveLength(1);
    expect(failureRows(db)[0]!.error_code).toBe("review.paid.reply_lost");
    expect(String(failureRows(db)[0]!.error)).toContain("no frozen deadline");
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
  });

  test("a row that terminalized between the selector and the batch writes nothing", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-persisted";
    const check = await openCheck(db, payload, LAUNCHED_AT);
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT, check });
    // note: The paid exec's result lands between the SELECT and the settlement
    // batch: the launch row terminalizes to `persisted` just before the guarded
    // move runs. No failure record may be written and nothing may be revoked —
    // the persisted result stays publishable.
    let raced = false;
    const racingDb = new Proxy(db as unknown as D1Like, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop !== "batch" || raced) return value;
        raced = true;
        return async (statements: D1StatementLike[]) => {
          db.raw
            .prepare(
              `UPDATE review_launches SET state = 'persisted', result_outcome = 'persisted', persisted_at_ms = ?, result_json = '{}'
                WHERE attempt_id = ? AND state = 'launched'`,
            )
            .run(SETTLES_AT, attemptId);
          return db.batch(statements);
        };
      },
    });
    const env = await h.makeEnv({ DB: racingDb as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    expect(failureRows(db)).toHaveLength(0);
    const untouched = db.raw
      .prepare("SELECT state, result_outcome, revoked_ms FROM review_launches WHERE attempt_id = ?")
      .get(attemptId) as { state: string; result_outcome: string | null; revoked_ms: number | null };
    expect(untouched).toEqual({ state: "persisted", result_outcome: "persisted", revoked_ms: null });
    const settlement = db.raw
      .prepare("SELECT settled_ms, settling_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(attemptId) as { settled_ms: number | null; settling_ms: number | null };
    expect(settlement.settled_ms).toBeNull();
    expect(settlement.settling_ms).toBeNull();
  });

  test("the window is the operator setting, read per pass", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-configured";
    const check = await openCheck(db, payload, LAUNCHED_AT);
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT, check });
    const longer = DEADLINE_MS + 1_800_000;
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.lostReply.settle_ms', ?, ?)`,
      )
      .run(String(1_800_000), new Date().toISOString());
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    // note: Inside the DEFAULT window but short of the saved one — the stored
    // value is what the pass judges from.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);
    expect(failureRows(db)).toHaveLength(0);

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, longer);
    expect(failureRows(db)).toHaveLength(1);
    expect(failureRows(db)[0]!.error_code).toBe("review.paid.reply_lost");
  });

  test("a row whose failure record is already durable is released, and never recorded twice", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-recorded";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    // note: The crash window's shape: a settlement recorded this attempt's failure
    // and died before it could move the launch row — the slot stays held, and
    // nothing can release it (the revoke is guarded on `launched`).
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'recorded elsewhere', 'review.paid.reply_lost', ?, 'recorded elsewhere', datetime('now'))`,
      )
      .run(
        attemptId,
        payload.targetId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        attemptId,
      );
    // note: The attempt's own admission row, expired, still holding the PR.
    seedHeldAdmission(db, payload, attemptId);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const selector = { deadlineBeforeMs: SETTLES_AT, limit: ROUTE_RECOVERY_LIMIT };
    const admission = admissionAt(SETTLES_AT, payload);

    expect((await listLostReplyLaunchSettlements(db as never, selector)).map((row) => row.attemptId)).toEqual([
      attemptId,
    ]);
    expect(await acquireInflight(db as never, holdOf(payload), { ...admission, attemptId: "attempt-fresh" })).toMatchObject({
      ok: false,
      reason: "pr-held",
    });

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    // note: The record stands untouched (ONE row), and the slot is released by
    // the launch row's terminal move. The row is NOT revoked: a revoked attempt
    // can never be torn down (`reviewAttemptSandbox` refuses it), which is the
    // veto this branch must not hand the cleanup or the successor.
    expect(failureRows(db)).toHaveLength(1);
    expect(String(failureRows(db)[0]!.error)).toBe("recorded elsewhere");
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    expect(revokedAt(db, attemptId)).toBeNull();
    // note: The foreign settlement is not adopted into this lane's: no claim
    // stamp is written for a record this pass never landed.
    expect(h.kvPuts).toHaveLength(0);
    // note: The expired lease still holds the PR: the release is the launch row,
    // and who may take the slot is the stop proof's call, not a silent handover.
    expect(await acquireInflight(db as never, holdOf(payload), { ...admission, attemptId: "attempt-fresh" })).toMatchObject({
      ok: false,
      reason: "pr-held",
    });

    // note: The release is the ONE move: the selector has nothing left to reach.
    expect(await listLostReplyLaunchSettlements(db as never, selector)).toEqual([]);
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + 60_000);
    expect(failureRows(db)).toHaveLength(1);
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });

    // note: The teardown the release left possible: cleanup proves the container
    // gone, and the admission row goes with it — a revoked row could never get
    // here, which is what kept the PR held forever.
    const deps = await makeDeps(db);
    const ref = makeRef(payload);
    await cleanupAttempt(deps, { ...ref, attemptId, inflight: { ...ref.inflight!, attemptId } });
    expect(h.sandbox.destroyCalls).toBe(1);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_inflight").get()).toEqual({ n: 0 });
    expect(await acquireInflight(db as never, holdOf(payload), { ...admission, attemptId: "attempt-fresh" })).toEqual({
      ok: true,
    });
  });

  /** The container this attempt minted: what the teardown and stop proofs address. */
  function noteContainerId(db: TestD1, attemptId: string): void {
    db.raw
      .prepare("UPDATE review_launches SET sandbox_id = ? WHERE attempt_id = ?")
      .run(`review-${attemptId}`, attemptId);
  }

  /** The attempt's own admission row, still recording its holder. */
  function seedHeldAdmission(
    db: TestD1,
    payload: ReviewJobPayload,
    attemptId: string,
    expiresAtMs: number = SETTLES_AT - 1,
  ): void {
    db.raw
      .prepare(
        `INSERT INTO review_inflight
           (installation_id, owner, repo, pr_number, workspace_id, attempt_id, head_sha, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, 'default', ?, ?, ?, ?)`,
      )
      .run(
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        attemptId,
        payload.head_sha ?? "",
        new Date(LAUNCHED_AT - 600_000).toISOString(),
        new Date(expiresAtMs).toISOString(),
      );
  }

  function holdOf(payload: ReviewJobPayload) {
    return {
      installation_id: payload.installation_id,
      owner: payload.owner,
      repo: payload.repo,
      pr_number: payload.pr_number,
      workspace_id: "default",
    };
  }

  /** Another pull request in the same workspace: the unrelated review a stuck slot refuses. */
  function otherPrKey(payload: ReviewJobPayload) {
    return { ...holdOf(payload), pr_number: payload.pr_number + 1 };
  }

  function admissionAt(nowMs: number, payload: ReviewJobPayload) {
    return {
      systemCap: 32,
      workspaceCap: 16,
      ttlSeconds: 600,
      headSha: payload.head_sha ?? null,
      now: new Date(nowMs).toISOString(),
    };
  }

  test("the release returns the attempt's capacity at once, and the PR still owes a stop proof", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-capacity";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    // A LIVE lease: at the pass's instant this row still occupies the only slot.
    seedHeldAdmission(db, payload, attemptId, SETTLES_AT + 3_600_000);
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'recorded elsewhere', 'review.internal.unclassified', ?, 'recorded elsewhere', datetime('now'))`,
      )
      .run(
        attemptId,
        payload.targetId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        attemptId,
      );
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const caps = { systemCap: 1, workspaceCap: 1, ttlSeconds: 600, headSha: payload.head_sha ?? null, now: new Date(SETTLES_AT).toISOString() };

    // note: Both limits are saturated by THIS attempt: an unrelated PR is refused.
    expect(
      await acquireInflight(db as never, otherPrKey(payload), { ...caps, attemptId: "attempt-unrelated" }),
    ).toEqual({ ok: false, reason: "system-cap" });

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    // note: Same PR: the row still records its holder, so a successor needs the
    // stop proof — an expired lease alone never reassigns the PR.
    expect(
      await acquireInflight(db as never, holdOf(payload), { ...caps, attemptId: "attempt-fresh" }),
    ).toMatchObject({ ok: false, reason: "pr-held", heldExpired: true });
    // note: Unrelated PR: the slot is back the moment the release lands.
    expect(
      await acquireInflight(db as never, otherPrKey(payload), { ...caps, attemptId: "attempt-unrelated" }),
    ).toEqual({ ok: true });
  });

  test("a released row's slot is handed back by the successor's own stop proof", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-successor";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    seedHeldAdmission(db, payload, attemptId);
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'recorded elsewhere', 'review.paid.reply_lost', ?, 'recorded elsewhere', datetime('now'))`,
      )
      .run(
        attemptId,
        payload.targetId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        attemptId,
      );
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const holdKey = holdOf(payload);
    const admission = admissionAt(SETTLES_AT, payload);

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    // note: Still held: the released row was NOT revoked, so the expired lease
    // keeps counting until someone proves where the container is.
    expect(await acquireInflight(db as never, holdKey, { ...admission, attemptId: "attempt-fresh" })).toMatchObject({
      ok: false,
      reason: "pr-held",
    });

    // note: The production stop-proof path decides it: the container answers
    // stopped, the attempt is marked revoked, and only then does the takeover
    // acquire — the same sequence a successor runs for a live failure's attempt.
    const sandbox = { revoke: async () => ({ revoked: true, running: false }) };
    expect(
      await priorAttemptStopEvidence(db as never, async () => sandbox as never, undefined, attemptId),
    ).toBe("revoked");
    expect(
      await acquireInflight(db as never, holdKey, {
        ...admission,
        attemptId: "attempt-fresh",
        priorStopped: { attemptId },
      }),
    ).toEqual({ ok: true });
  });

  test("the phase's observation is what the row records, and the reconciler is its only writer", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-cause";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });

    // The LIVE settlement, on the real branch: the launch row proves the paid
    // step was sent and cannot say what happened, so nothing is concluded — and
    // the phase's own cause is recorded as an OBSERVATION, before the reconciler
    // can only see that no reply arrived.
    const cause = "Error: runner rpc failed: check the diff (after 1200ms)";
    const deps = await makeDeps(db);
    const ref = { ...makeRef(payload), attemptId };
    expect(
      await settleAttemptFailure(
        deps,
        ref,
        {
          class: "unknown",
          phase: "collect",
          stage: "runner",
          headSha: payload.head_sha!,
          runnerReturned: false,
          containerStateUnknown: true,
          code: "review.paid.reply_lost",
          message: `the attempt container could not be read at the review step (reply-lost) — ${cause} — nothing may be concluded`,
          cause,
        },
        null,
      ),
    ).toEqual({ kind: "unknown" });
    // The phase wrote NO row: one writer, and it has not run yet.
    expect(failureRows(db)).toHaveLength(0);
    // Nothing was released yet: the launch row still holds the slot.
    expect(launchRow(db, attemptId)).toEqual({ state: "launched", result_outcome: null });

    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    // ONE row, composed from the observation: the observed cause in `error` AND in
    // the author-facing `message`, with the mechanism vocabulary elided there.
    const settled = failureRows(db);
    expect(settled).toHaveLength(1);
    expect(settled[0]!.id).toBe(attemptId);
    expect(settled[0]!.error_code).toBe("review.paid.reply_lost");
    expect(String(settled[0]!.error)).toContain(cause);
    expect(String(settled[0]!.error)).not.toContain("no reply ever arrived");
    // The author's sentence carries the CAUSE, not the generic summary alone.
    expect(String(settled[0]!.message)).toContain("Runner rpc failed: check the diff");
    expect(String(settled[0]!.message)).not.toBe(FAILURE_SUMMARIES["review.paid.reply_lost"]);
    // ... and names no internal mechanism: neither the wrapper's vocabulary nor
    // the millisecond suffix survives into the author's line.
    expect(String(settled[0]!.message)).not.toContain("container");
    expect(String(settled[0]!.message)).not.toContain("reply-lost");
    expect(String(settled[0]!.message)).not.toContain("1200ms");
    expect(String(settled[0]!.message)).not.toContain("Error:");
    // ... and the release it owns did happen: the terminal move, the revoke and
    // the head's claim stamp all landed, so the settlement can discharge.
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    const released = db.raw
      .prepare("SELECT revoked_ms FROM review_launches WHERE attempt_id = ?")
      .get(attemptId) as { revoked_ms: number | null };
    expect(released.revoked_ms).toEqual(expect.any(Number));
    const mark = db.raw
      .prepare("SELECT settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(attemptId) as { settled_ms: number | null; settled_effects: string | null };
    expect(JSON.parse(mark.settled_effects ?? "[]") as string[]).toEqual(
      expect.arrayContaining(["failure-row", "claim-stamp"]),
    );
    // Replayers record the delivery-scoped D1 fact, never the head-wide KV key.
    expect(h.kvPuts.filter((put) => put.value === "failed")).toEqual([]);
    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM review_settlement_abandonments WHERE attempt_id = ?").get(attemptId),
    ).toEqual({ n: 1 });
    expect(mark.settled_ms).toEqual(expect.any(Number));

    // A second pass writes nothing new.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + 60_000);
    expect(failureRows(db)).toEqual(settled);
  });

  test("a comment-triggered lost reply lands on the head it actually reviewed, not the Check identity", async () => {
    // The reported shape: a `@bot review` comment carries NO head, so the
    // delivery cannot name one. Admission pinned the GitHub Check identity to a
    // commit the PR ledger already knew, the checkout landed on a NEWER one, and
    // the superseded Check's handoff failed — so the frozen identity keeps the
    // OLDER commit. The failure must name the commit that was reviewed, or the
    // row is filed under a commit nobody reviewed and disappears from the
    // current-head view.
    const db = await createSeededTestD1();
    const payload = makePayload({ head_sha: null, triggered_by: "issue_comment", action: "created" });
    const attemptId = "attempt-lost-reply-comment";
    const supersededSha = "b".repeat(40);
    const reviewedSha = "a".repeat(40);
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    // The identity the attempt froze: the Check's key, whose tuple head is the
    // admitted commit (index 5 of the canonical attempt key).
    const key = JSON.stringify([
      TEST_APP_ID,
      123,
      TEST_OWNER,
      TEST_REPO,
      TEST_PR_NUMBER,
      supersededSha,
      "octocat",
      "created",
    ]);
    db.raw
      .prepare("UPDATE review_launches SET attempt_key = ?, attempt_generation = 1 WHERE attempt_id = ?")
      .run(key, attemptId);
    // What prepare recorded once the checkout resolved its head.
    expect(
      await recordReviewedHead(db as never, { attemptId, headSha: reviewedSha, nowMs: LAUNCHED_AT }),
    ).toBe(true);

    const env = await h.makeEnv({ DB: db as never });
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: { send: async () => {} } as never }, SETTLES_AT);

    const settled = failureRows(db);
    expect(settled).toHaveLength(1);
    expect(settled[0]!.error_code).toBe("review.paid.reply_lost");
    // The row names the reviewed head, so the head-scoped query sees it...
    expect(settled[0]!.head_sha).toBe(reviewedSha);
    // ... and never the identity's superseded commit.
    expect(settled[0]!.head_sha).not.toBe(supersededSha);
  });

  test("a settlement whose attempt froze no identity keeps the empty-head rule", async () => {
    // The other half of the rule: an attempt that never learned a head names
    // none, so the reader must answer nothing rather than invent a commit.
    const db = await createSeededTestD1();
    const payload = makePayload({ head_sha: null, triggered_by: "issue_comment", action: "created" });
    const attemptId = "attempt-lost-reply-no-identity";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });

    const env = await h.makeEnv({ DB: db as never });
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: { send: async () => {} } as never }, SETTLES_AT);

    const settled = failureRows(db);
    expect(settled).toHaveLength(1);
    expect(settled[0]!.head_sha).toBe("");
  });

  test("an observation recorded after the fallback row exists is synced into that same row once", async () => {
    // The other order. A recovery pass can win the row before the invocation has
    // recorded anything (only reachable when that invocation never got to its
    // settlement — otherwise it observes at the deadline, strictly before this
    // window opens). The pass writes the ONE row it is allowed to write, stating
    // only what IT saw; the phase's cause then arrives and the pass's
    // late-observation sync applies it to that same row.
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-reconciler-first";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });

    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    const settled = failureRows(db);
    expect(settled).toHaveLength(1);
    expect(settled[0]!.id).toBe(attemptId);
    // No observation existed, so the pass states only what IT observed — the
    // deadline and the grace — and never invents a cause. The generic summary is
    // the honest fallback, and no mechanism word appears in it.
    expect(String(settled[0]!.error)).toContain("no reply ever arrived");
    expect(settled[0]!.message).toBe(FAILURE_SUMMARIES["review.paid.reply_lost"]);
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });

    // The phase records what it actually saw. An existing row is NOT a reason to
    // refuse it — the write lands, and the sync needs no clock: the row is
    // selected while its content is still the reconciler's own fallback, and
    // `nowMs` here even sits BEHIND the row's insert instant.
    expect(
      await recordAttemptObservation(db as never, {
        attemptId,
        observation: {
          code: "review.paid.reply_lost",
          message:
            "the attempt container could not be read at the review step (reply-lost) — Error: late cause (after 900ms) — nothing may be concluded",
          cause: "Error: late cause (after 900ms)",
        },
        nowMs: SETTLES_AT,
      }),
    ).toBe(true);

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + 60_000);
    const synced = failureRows(db);
    // ONE row, same identity: the observation was applied, never a second row.
    expect(synced).toHaveLength(1);
    expect(synced[0]!.id).toBe(attemptId);
    expect(String(synced[0]!.error)).toContain("late cause");
    expect(String(synced[0]!.message)).toContain("Late cause");
    expect(synced[0]!.message).not.toBe(FAILURE_SUMMARIES["review.paid.reply_lost"]);

    // ... and once is once: the synced row leaves the selector, so a further pass
    // issues no failure-row write at all.
    let rowWrites = 0;
    const counting: D1Like = {
      prepare: (sql: string) => {
        if (sql.startsWith("UPDATE review_failures")) rowWrites += 1;
        return db.prepare(sql);
      },
      batch: (statements: D1StatementLike[]) => db.batch(statements),
    } as unknown as D1Like;
    const again = await h.makeEnv({ DB: counting as never });
    await reconcileReviewRoute({ ...again, REVIEW_QUEUE: queue as never }, SETTLES_AT + 120_000);
    expect(rowWrites).toBe(0);
    expect(failureRows(db)).toEqual(synced);
  });

  test("a phase settling after the lane's fallback row still records its cause, and the sync repairs that row", async () => {
    // The ordering the settlement's guard must NOT block: the lost-reply lane
    // settles the attempt first with its placeholder sentence, and the invocation
    // only then records what it actually saw. The placeholder is not a story — it
    // exists until exactly this cause arrives — so the observation lands and the
    // sync rewrites that same row in place: one row, the real cause.
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-fallback-first";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });

    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);
    const fallback = failureRows(db);
    expect(fallback).toHaveLength(1);
    expect(String(fallback[0]!.error)).toContain("no reply ever arrived");

    // The phase now settles the same attempt. Recording its cause must succeed:
    // the row above is the lane's placeholder, not a lane-authored story.
    const deps = await makeDeps(db);
    const cause = "Error: runner rpc failed: read the diff (after 1200ms)";
    expect(
      await settleAttemptFailure(
        deps,
        { ...makeRef(payload), attemptId },
        {
          class: "unknown",
          phase: "collect",
          stage: "runner",
          headSha: payload.head_sha!,
          runnerReturned: false,
          containerStateUnknown: true,
          code: "review.paid.reply_lost",
          message: `the attempt container could not be read at the review step (reply-lost) — ${cause} — nothing may be concluded`,
          cause,
        },
        null,
      ),
    ).toEqual({ kind: "unknown" });
    const handoff = await readAttemptHandoff(db as never, deliveryKeyOf(payload));
    expect(handoff?.observation?.cause).toBe(cause);

    // The sync lane replaces the placeholder text in place.
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + 60_000);
    const synced = failureRows(db);
    expect(synced).toHaveLength(1);
    expect(synced[0]!.id).toBe(attemptId);
    expect(String(synced[0]!.error)).toContain("read the diff");
    expect(String(synced[0]!.error)).not.toContain("no reply ever arrived");
  });

  test("a delayed workflow settling an already-settled handoff writes no second row", async () => {
    // The gate the late-cause path actually relies on. A recovery pass can win
    // the row while the invocation is still running (or after it died); when that
    // invocation's settlement step finally runs it must find the mark and stop,
    // so ONE row exists and only the late-observation sync ever touches it. The
    // direct-write tests above pin the sync; this one pins the OTHER half — that
    // the workflow's own settle step cannot mint a rival row for the same
    // attempt once the mark is durable.
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-delayed-workflow";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });

    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);
    const settled = failureRows(db);
    expect(settled).toHaveLength(1);
    expect(String(settled[0]!.error)).toContain("no reply ever arrived");

    // The settlement writes through `deps.failureStore` (not the DB handle), so
    // that is what has to be observed: a row count alone proves nothing here,
    // because the insert is attempt-keyed with `ON CONFLICT DO NOTHING`.
    const settlementWrites = async (at: TestD1, id: string): Promise<number> => {
      const deps = await makeDeps(at);
      let writes = 0;
      deps.failureStore = {
        ...deps.failureStore,
        record: async (input) => {
          writes += 1;
          await createFailureStore(at as never).record(input);
        },
      };
      const host = stepHost({ failOn: "prepare" });
      await runReviewAttemptWorkflow(deps, { ...makeRef(payload), attemptId: id }, host.step, async () => {});
      expect(host.runs).toContain("settle-failure");
      return writes;
    };

    // The gate: with the mark durable, the settlement writes NOTHING.
    expect(await settlementWrites(db, attemptId)).toBe(0);
    expect(failureRows(db)).toEqual(settled);

    // ...and the control that proves this probe CAN see a write: an unsettled
    // handoff of the same shape takes the same step and records its row.
    const fresh = await createSeededTestD1();
    await seedHandoff(fresh, payload);
    expect(await settlementWrites(fresh, ATTEMPT_ID)).toBe(1);
    expect(failureRows(fresh)).toHaveLength(1);

    // Now the phase's cause arrives. The sync applies it to that same row —
    // still ONE row — which is what makes the gate safe rather than lossy.
    await recordAttemptObservation(db as never, {
      attemptId,
      observation: {
        code: "review.paid.reply_lost",
        message:
          "the attempt container could not be read at the review step (reply-lost) — Error: delayed cause (after 900ms) — nothing may be concluded",
        cause: "Error: delayed cause (after 900ms)",
      },
      nowMs: SETTLES_AT,
    });
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + 60_000);
    const synced = failureRows(db);
    expect(synced).toHaveLength(1);
    expect(synced[0]!.id).toBe(attemptId);
    expect(String(synced[0]!.error)).toContain("delayed cause");
  });

  test("a cause recorded AFTER the selector ran still reaches the one row the pass writes", async () => {
    // The reported race, at its widest: the selector reads the handoff (nothing
    // observed yet), and only then does the live phase record its cause. The pass
    // must not write the generic fallback over a cause that is already durable —
    // so it re-reads the handoff at insertion time instead of trusting the
    // selector's snapshot.
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-late-cause";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });

    const cause = "Error: runner rpc failed: check the diff (after 1200ms)";
    const observedMessage = `the attempt container could not be read at the review step (reply-lost) — ${cause} — nothing may be concluded`;
    let recorded = false;
    const racing = withReconcilerRace(db, {
      afterSelection: () => {
        if (recorded) return;
        recorded = true;
        db.raw
          .prepare(
            "UPDATE review_attempt_handoffs SET payload_json = json_set(payload_json, '$.attemptObservation', json(?)) WHERE attempt_id = ?",
          )
          .run(JSON.stringify({ code: "review.paid.reply_lost", message: observedMessage, cause }), attemptId);
      },
    });

    const env = await h.makeEnv({ DB: racing as never });
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: { send: async () => {} } as never }, SETTLES_AT);

    expect(recorded).toBe(true);
    const settled = failureRows(db);
    expect(settled).toHaveLength(1);
    expect(settled[0]!.error_code).toBe("review.paid.reply_lost");
    expect(String(settled[0]!.error)).toContain(cause);
    expect(String(settled[0]!.message)).toContain("Runner rpc failed: check the diff");
  });

  test("a cause recorded between the pass's read and its insert is synced onto the row it wrote", async () => {
    // The narrow window the read-gate cannot cover: the phase records after the
    // pass has read the handoff but before its insert lands. The row is then
    // written from the pass's own sentence, and the pass's late-observation sync
    // applies the cause to that same row — same id, one row, one story.
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-mid-insert";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });

    const observedCause = "Error: socket hang up (after 800ms)";
    const observedMessage = `the attempt container could not be read at the review step (reply-lost) — ${observedCause} — nothing may be concluded`;
    let injected = false;
    // The pass composes the record BEFORE its release batch, so the window this
    // test targets is "composition done, batch not yet run": the release batch is
    // the first one this pass issues.
    const racing = withReconcilerRace(db, {
      beforeBatch: async () => {
        if (injected) return;
        injected = true;
        // The phase's own writer. Its stamp deliberately sits BEHIND the row's
        // `created_at` — the sync selects on content, never on time.
        await recordAttemptObservation(db as never, {
          attemptId,
          observation: { code: "review.paid.reply_lost", message: observedMessage, cause: observedCause },
          nowMs: SETTLES_AT,
        });
      },
    });

    const env = await h.makeEnv({ DB: racing as never });
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: { send: async () => {} } as never }, SETTLES_AT);

    expect(injected).toBe(true);
    const settled = failureRows(db);
    expect(settled).toHaveLength(1);
    expect(String(settled[0]!.error)).toBe(observedMessage);
    expect(String(settled[0]!.message)).toContain("Socket hang up");
    expect(String(settled[0]!.message)).not.toContain("800ms");
    // Same row identity throughout: the sync is an UPDATE, never a second row.
    expect(settled[0]!.id).toBe(attemptId);
  });

  test("a failed handoff read skips the attempt, and the next pass settles it with the observation", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-read-fault";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });

    const cause = "Error: runner rpc failed: check the diff (after 1200ms)";
    const observedMessage = `the attempt container could not be read at the review step (reply-lost) — ${cause} — nothing may be concluded`;

    // The composition read fails. A lost read is NOT evidence that nothing was
    // observed, so the pass must skip this attempt rather than settle it from the
    // selector's older snapshot — the next pass composes from the observation.
    // One-shot on purpose: letting later reads succeed is what separates "skipped"
    // from "settled from the stale snapshot".
    let faults = 1;
    let injected = false;
    const racing = withReconcilerRace(db, {
      afterSelection: () => {
        if (injected) return;
        injected = true;
        db.raw
          .prepare(
            `UPDATE review_attempt_handoffs
                SET payload_json = json_set(payload_json, '$.attemptObservation', json(?)),
                    updated_ms = ?
              WHERE attempt_id = ?`,
          )
          .run(JSON.stringify({ code: "review.paid.reply_lost", message: observedMessage, cause }), SETTLES_AT, attemptId);
      },
    });
    const faulty: D1Like = {
      prepare: (sql: string) => {
        if (faults > 0 && sql.includes("FROM review_attempt_handoffs WHERE attempt_id = ?")) {
          faults -= 1;
          throw new Error("handoff read unavailable");
        }
        return racing.prepare(sql);
      },
      batch: (statements: D1StatementLike[]) => racing.batch(statements),
    } as unknown as D1Like;

    const env = await h.makeEnv({ DB: faulty as never });
    const queue = { send: async () => {} };
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    expect(injected).toBe(true);
    // Nothing was written from the snapshot, and the row is not marked landed.
    expect(failureRows(db)).toHaveLength(0);
    const ledger = db.raw
      .prepare("SELECT settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(attemptId) as { settled_ms: number | null; settled_effects: string | null };
    expect(JSON.parse(ledger.settled_effects ?? "[]") as string[]).not.toContain("failure-row");
    // The lane that owed it still selects it: the attempt is terminal, its
    // settlement mark is set, and a later pass finishes it.
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    expect(ledger.settled_ms).toBeNull();

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + HANDOFF_RECOVERY_AFTER_MS + 1);

    const settled = failureRows(db);
    expect(settled).toHaveLength(1);
    expect(settled[0]!.id).toBe(attemptId);
    expect(settled[0]!.error_code).toBe("review.paid.reply_lost");
    expect(String(settled[0]!.error)).toContain(cause);
    expect(String(settled[0]!.message)).toContain("Runner rpc failed: check the diff");
    const done = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(attemptId) as { settled_ms: number | null };
    expect(done.settled_ms).toEqual(expect.any(Number));
  });

  test("a cause carrying the delimiter and a negative reason keeps its distinguishing text", async () => {
    // The cause itself uses the throw sites' ` — ` convention: it is carried as
    // data, never split, so the whole reason reaches the author-facing sentence.
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-negative-cause";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    await recordAttemptObservation(db as never, {
      attemptId,
      observation: {
        code: "review.paid.reply_lost",
        message:
          "the attempt container could not be read at the review step (reply-lost) — Error: request rejected — no capacity available (after 1200ms) — nothing may be concluded",
        cause: "Error: request rejected — no capacity available (after 1200ms)",
      },
      nowMs: Date.now(),
    });

    const env = await h.makeEnv({ DB: db as never });
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: { send: async () => {} } as never }, SETTLES_AT);

    const settled = failureRows(db);
    expect(settled).toHaveLength(1);
    expect(String(settled[0]!.message).toLowerCase()).toContain("request rejected");
    expect(String(settled[0]!.message)).toContain("no capacity available");
    // The wrapper and the elapsed envelope are still gone.
    expect(String(settled[0]!.message)).not.toContain("container");
    expect(String(settled[0]!.message)).not.toContain("nothing may be concluded");
    expect(String(settled[0]!.message)).not.toContain("1200ms");
  });

  test("a failure row another producer wrote is never promoted into this lane's settlement", async () => {
    // The exact promotion shape: a foreign row PLUS a `failure-row` fact on the
    // row's own settlement ledger. The re-admission arm that used to exist here
    // (row-OR-fact) would select this attempt, find the insert a no-op, and then
    // stamp the head-wide claim as its own — adopting a failure it never wrote.
    // With one writer there is no promotion: the row is never landed or marked
    // again and no claim is written. What this pass owes is only the RELEASE —
    // the record it inherited authorises the launch row's move.
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-foreign";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settled_effects = ? WHERE attempt_id = ?")
      .run(JSON.stringify(["failure-row"]), attemptId);
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'recorded elsewhere', 'review.paid.reply_lost', ?, 'recorded elsewhere', datetime('now'))`,
      )
      .run(
        attemptId,
        payload.targetId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        attemptId,
      );

    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    expect(failureRows(db)).toHaveLength(1);
    expect(String(failureRows(db)[0]!.error)).toBe("recorded elsewhere");
    // The release the inherited record authorises: terminal, and deliberately
    // NOT revoked — the successor's stop proof is what takes the row.
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
    expect(revokedAt(db, attemptId)).toBeNull();
    expect(h.kvPuts).toHaveLength(0);

    // The sync lane must not adopt it either: the phase's observation arrives
    // after the foreign row exists, and the row is not the reconciler's own
    // fallback shape — so the pass leaves it byte-identical.
    const before = failureRows(db)[0]!;
    await recordAttemptObservation(db as never, {
      attemptId,
      observation: {
        code: "review.paid.reply_lost",
        message:
          "the attempt container could not be read (reply-lost) — Error: the real cause (after 500ms) — its result is not collected",
        cause: "Error: the real cause (after 500ms)",
      },
      nowMs: SETTLES_AT,
    });
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + 60_000);
    expect(failureRows(db)).toEqual([before]);
    expect(launchRow(db, attemptId)).toEqual({ state: "failed", result_outcome: "failed" });
  });

  test("an observation stamped behind the row's creation still syncs onto the fallback row", async () => {
    // The reported second-boundary interleaving: the pass read the handoff at
    // .100, the phase recorded its cause at .900, and the fallback row was
    // inserted a second LATER — so the observation's `updated_ms` sits behind
    // the row's `created_at`. No clock decides the lane: the row is selected
    // while its content is still the reconciler's own fallback, and it leaves
    // the lane the moment it carries the observation.
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-second-boundary";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });

    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);

    const fallback = failureRows(db);
    expect(fallback).toHaveLength(1);
    expect(String(fallback[0]!.error)).toBe(
      "its attempt deadline plus the post-deadline grace elapsed, and no reply ever arrived",
    );

    // The observation lands with a stamp BEFORE the row's own creation — the
    // ordering the old timestamp predicate could never see.
    await recordAttemptObservation(db as never, {
      attemptId,
      observation: {
        code: "review.paid.reply_lost",
        message:
          "the attempt container could not be read (reply-lost) — Error: boundary cause (after 700ms) — its result is not collected",
        cause: "Error: boundary cause (after 700ms)",
      },
      nowMs: CREATED_AT,
    });

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + 60_000);
    const synced = failureRows(db);
    expect(synced).toHaveLength(1);
    expect(synced[0]!.id).toBe(attemptId);
    expect(String(synced[0]!.error)).toContain("boundary cause");
    expect(String(synced[0]!.message)).toContain("Boundary cause");
  });

  test("a cause that reads like a disposition is kept verbatim", async () => {
    // `nothing was charged because the account is suspended` is the CAUSE the
    // throw site carried, not a wrapper disposition: it reaches the
    // author-facing sentence verbatim.
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-disposition-cause";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    await recordAttemptObservation(db as never, {
      attemptId,
      observation: {
        code: "review.paid.reply_lost",
        message:
          "the attempt container could not be read (reply-lost) — Error: request rejected — nothing was charged because the account is suspended (after 1200ms)",
        cause: "Error: request rejected — nothing was charged because the account is suspended (after 1200ms)",
      },
      nowMs: SETTLES_AT,
    });

    const env = await h.makeEnv({ DB: db as never });
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: { send: async () => {} } as never }, SETTLES_AT);

    const settled = failureRows(db);
    expect(settled).toHaveLength(1);
    expect(String(settled[0]!.message)).toContain("Request rejected — nothing was charged because the account is suspended");
    expect(String(settled[0]!.message)).not.toContain("1200ms");
  });

  test("a faulting selector and a faulting sync are logged, and the pass still completes", async () => {
    // Both catches in the repair lane used to swallow their reason: a lane that
    // failed every pass was invisible. Each fault now emits one line — the
    // selector's carries the cause (it covers every selected row), the per-row
    // sync's carries the attempt it left selected.
    //
    // A local sink typed to the pass's own port: the shared harness recorder is
    // PR-scoped, and these two lines deliberately name no PR.
    const lines: Array<{ fields: ReviewRouteLogFields; msg: string }> = [];
    const log = {
      info(fields: ReviewRouteLogFields, msg: string): void {
        lines.push({ fields, msg });
      },
    };
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-inert-lane";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });

    // A row that already settled from the fallback, so the sync lane has work.
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);
    expect(failureRows(db)).toHaveLength(1);
    await recordAttemptObservation(db as never, {
      attemptId,
      observation: {
        code: "review.paid.reply_lost",
        message: "the attempt container could not be read (reply-lost) — Error: never synced (after 10ms)",
        cause: "Error: never synced (after 10ms)",
      },
      nowMs: SETTLES_AT,
    });

    // The selector fault: every row of the lane is invisible for this pass.
    const selectorFault = new Error("late-observation selector unavailable");
    const syncFault = new Error("late-observation sync unavailable");
    const failing: D1Like = {
      prepare: (sql: string) => {
        if (sql.includes("$.attemptObservation.message') IS NOT NULL")) throw selectorFault;
        if (sql.startsWith("UPDATE review_failures SET error_code")) throw syncFault;
        return db.prepare(sql);
      },
      batch: (statements: D1StatementLike[]) => db.batch(statements),
    } as unknown as D1Like;
    const faultyEnv = await h.makeEnv({ DB: failing as never });

    await reconcileReviewRoute({ ...faultyEnv, REVIEW_QUEUE: queue as never, log }, SETTLES_AT + 60_000);

    const selectorLine = lines.find(
      (line) => line.fields.event === "review_late_observation_selector_failed",
    );
    expect(selectorLine?.fields.error_cause).toBe("late-observation selector unavailable");
    expect(selectorLine?.msg).toContain("next pass retries");
    // The pass completed: the row is untouched and still selected for the next pass.
    expect(failureRows(db)).toHaveLength(1);
    expect(String(failureRows(db)[0]!.error)).not.toContain("never synced");

    // Now let the selector work and fault only the sync: the per-row line names
    // the attempt and the cause, and the row stays selected.
    const syncOnly: D1Like = {
      prepare: (sql: string) => {
        if (sql.startsWith("UPDATE review_failures SET error_code")) throw syncFault;
        return db.prepare(sql);
      },
      batch: (statements: D1StatementLike[]) => db.batch(statements),
    } as unknown as D1Like;
    const syncEnv = await h.makeEnv({ DB: syncOnly as never });
    lines.length = 0;

    await reconcileReviewRoute({ ...syncEnv, REVIEW_QUEUE: queue as never, log }, SETTLES_AT + 120_000);

    const syncLine = lines.find((line) => line.fields.event === "review_late_observation_sync_failed");
    expect(syncLine?.fields.attempt_id).toBe(attemptId);
    expect(syncLine?.fields.error_cause).toBe("late-observation sync unavailable");
    expect(syncLine?.msg).toContain("stays selected");
    expect(failureRows(db)).toHaveLength(1);
    expect(String(failureRows(db)[0]!.error)).not.toContain("never synced");
  });

  test("a faulting repair still lets the lanes after it run in the same pass", async () => {
    // The repair lane sits in the MIDDLE of the pass: the comment-claim hand-back
    // runs after it. A fault that ended the pass early would strand every claim
    // behind it, so the assertion is not "it logged" but "the later lane ran" —
    // the queued re-delivery is the observable proof.
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-fault-mid-pass";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });

    // A row that already settled from the fallback, so the sync lane has work.
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);
    await recordAttemptObservation(db as never, {
      attemptId,
      observation: {
        code: "review.paid.reply_lost",
        message: "the attempt container could not be read (reply-lost) — Error: unsynced (after 10ms)",
        cause: "Error: unsynced (after 10ms)",
      },
      nowMs: SETTLES_AT,
    });

    // An orphaned comment claim, old enough for the hand-back lane to pick up.
    const orphan = makePayload({
      head_sha: null,
      action: "created",
      triggered_by: "issue_comment",
      comment_id: 9511,
    });
    const consumedMs = SETTLES_AT + 60_000 - HANDOFF_RECOVERY_AFTER_MS - 1;
    db.raw
      .prepare(
        `INSERT INTO comment_trigger_claims
           (installation_id, owner, repo, pr_number, comment_id, state, payload_json, attempts, created_ms, queued_ms, consumed_ms)
         VALUES (?, ?, ?, ?, ?, 'consumed', ?, 0, ?, ?, ?)`,
      )
      .run(
        orphan.installation_id,
        orphan.owner,
        orphan.repo,
        orphan.pr_number,
        9511,
        JSON.stringify(orphan),
        1,
        1,
        consumedMs,
      );

    // The repair's selector faults, exactly as it would on a D1 hiccup.
    const failing: D1Like = {
      prepare: (sql: string) => {
        if (sql.includes("$.attemptObservation.message') IS NOT NULL")) {
          throw new Error("late-observation selector unavailable");
        }
        return db.prepare(sql);
      },
      batch: (statements: D1StatementLike[]) => db.batch(statements),
    } as unknown as D1Like;
    const faultyEnv = await h.makeEnv({ DB: failing as never });
    const sent: ReviewJobPayload[] = [];
    const lines: Array<{ fields: ReviewRouteLogFields; msg: string }> = [];
    const log = {
      info(fields: ReviewRouteLogFields, msg: string): void {
        lines.push({ fields, msg });
      },
    };

    await reconcileReviewRoute(
      { ...faultyEnv, REVIEW_QUEUE: { send: async (message: ReviewJobPayload) => void sent.push(message) } as never, log },
      SETTLES_AT + 60_000,
    );

    // The fault happened...
    expect(
      lines.some((line) => line.fields.event === "review_late_observation_selector_failed"),
    ).toBe(true);
    // ...AND the lane behind it ran: the claim is back in the outbox and was sent.
    const claim = db.raw
      .query("SELECT state, consumed_ms FROM comment_trigger_claims WHERE comment_id = 9511")
      .get() as { state: string; consumed_ms: number | null };
    expect(claim).toEqual({ state: "queued", consumed_ms: null });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.comment_id).toBe(9511);
  });


  test("a refused failure row leaves no lost-reply-settled fact", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-refused";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    let armed = false;
    let fired = false;
    const racingDb: D1Like = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        if (sql.includes("INSERT INTO review_failures") && sql.includes("SELECT ?2")) armed = true;
        return statement;
      },
      async batch(statements: D1StatementLike[]) {
        if (armed && !fired) {
          fired = true;
          armed = false;
          // A concurrent lane terminalizes the launch, so the guarded record refuses.
          db.raw
            .prepare(
              `UPDATE review_launches SET state = 'failed', failed_at_ms = 900, result_outcome = 'failed'
                WHERE attempt_id = ?`,
            )
            .run(attemptId);
        }
        return db.batch(statements);
      },
      raw: db.raw,
    } as D1Like;
    const env = await h.makeEnv({ DB: racingDb as never });

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: { send: async () => {} } as never }, SETTLES_AT);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(fired).toBe(true);
    expect(failureRows(db)).toHaveLength(0);
    expect(
      (db.raw.prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?").get(attemptId) as {
        settled_ms: number | null;
      }).settled_ms,
    ).toBeNull();
    expect(routeFactsOf(db, "reconcile_lost_reply_settled")).toHaveLength(0);
  });

  test("a claim stamp another owner recorded leaves no lost-reply-settled fact", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-foreign-stamp";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    // Another owner holds this delivery's abandonment; this pass's stamp cannot land.
    db.raw
      .prepare(
        `INSERT INTO review_settlement_abandonments (delivery_key, attempt_id, created_ms)
         VALUES (?, 'another-owner', 0)`,
      )
      .run(deliveryKeyOf(payload));
    const env = await h.makeEnv({ DB: db as never });

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: { send: async () => {} } as never }, SETTLES_AT);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(failureRows(db)).toHaveLength(1);
    const handoff = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(attemptId) as { settled_ms: number | null };
    expect(handoff.settled_ms).toBeNull();
    expect(routeFactsOf(db, "reconcile_lost_reply_settled")).toHaveLength(0);
  });



  test("a lost reply with no Check obligation settles once and states it once", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-no-check";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    const env = await h.makeEnv({ DB: db as never });
    const pending: Promise<unknown>[] = [];

    await reconcileReviewRoute(
      { ...env, REVIEW_QUEUE: { send: async () => {} } as never, waitUntil: (promise) => void pending.push(promise) },
      SETTLES_AT,
    );
    // The proof is a registered background task, never a lane wait.
    expect(pending).toHaveLength(1);
    await Promise.all(pending);

    expect(
      db.raw.prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?").get(attemptId),
    ).toEqual({ settled_ms: expect.any(Number) });
    const lostReplies = routeFactsOf(db, "reconcile_lost_reply_settled");
    expect(lostReplies).toHaveLength(1);
    expect(lostReplies[0]!.data).toEqual({ code: "review.paid.reply_lost" });
  });

  test("an outstanding Check settles only on the later completion, and that settlement is the replay's", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-open-check";
    const check = await openCheck(db, payload, LAUNCHED_AT);
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT, check });
    noteContainerId(db, attemptId);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    const settledMs = (): unknown =>
      (db.raw.prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?").get(attemptId) as {
        settled_ms: number | null;
      }).settled_ms;

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    // Outstanding Check: the effects landed, the mark did not.
    expect(settledMs()).toBeNull();
    expect(
      (db.raw.prepare("SELECT terminal_ms FROM review_checks WHERE id = ?").get(check.id) as {
        terminal_ms: number | null;
      }).terminal_ms,
    ).toBeNull();
    expect(routeFactsOf(db, "reconcile_lost_reply_settled")).toHaveLength(0);

    // The Check lane concludes it; the attempt's own settlement is then owed.
    db.raw
      .prepare(
        `UPDATE review_checks
            SET terminal_ms = ?, recovery_state = 'done', desired = 'failure', observed = 'failure'
          WHERE id = ?`,
      )
      .run(SETTLES_AT, check.id);

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT + HANDOFF_RECOVERY_AFTER_MS + 1);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(settledMs()).toEqual(expect.any(Number));
    // The lost-reply lane already released the row; the completion is the
    // incomplete-settlement lane's replay fact.
    expect(routeFactsOf(db, "reconcile_lost_reply_settled")).toHaveLength(0);
    expect(routeFactsOf(db, "reconcile_settlement_replayed")).toHaveLength(1);
  });

  test("a refused mark leaves no lost-reply-settled fact even when the dead letter runs", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-refused-mark";
    const check = await openCheck(db, payload, LAUNCHED_AT);
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT, check });
    noteContainerId(db, attemptId);
    // A locally abandoned Check: the mark cannot discharge, the dead letter can.
    db.raw
      .prepare(
        `UPDATE review_checks
            SET terminal_ms = ?, recovery_state = 'local-error', desired = 'failure', observed = 'failure'
          WHERE id = ?`,
      )
      .run(SETTLES_AT - 1_000, check.id);
    const env = await h.makeEnv({ DB: db as never });

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: { send: async () => {} } as never }, SETTLES_AT);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const handoff = db.raw
      .prepare("SELECT settled_ms, settlement_dead_letter FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(attemptId) as { settled_ms: number | null; settlement_dead_letter: string | null };
    expect(handoff).toEqual({ settled_ms: null, settlement_dead_letter: "check-local-abandoned" });
    expect(routeFactsOf(db, "reconcile_lost_reply_settled")).toHaveLength(0);
  });



  /**
   * The attempt's own handoff reads, in order: the lane's observation read,
   * then the settlement proof. `onRead` sees each and may delay or throw.
   */
  function handoffReadControl(
    db: TestD1,
    attemptId: string,
    onRead?: (read: number) => Promise<void>,
  ): TestD1 {
    let reads = 0;
    const prepare = db.prepare.bind(db);
    return {
      prepare(sql: string) {
        const statement = prepare(sql);
        if (!sql.includes("FROM review_attempt_handoffs WHERE attempt_id = ?")) return statement;
        const bind = statement.bind.bind(statement);
        statement.bind = (...values: unknown[]) => {
          const bound = bind(...values);
          if (!values.includes(attemptId)) return bound;
          const first = bound.first.bind(bound);
          bound.first = async () => {
            reads += 1;
            await onRead?.(reads);
            return first();
          };
          return bound;
        };
        return statement;
      },
      batch: (statements) => db.batch(statements),
      raw: db.raw,
    } as TestD1;
  }

  test("a slow settlement proof never delays the lane or its replay facts", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-slow-proof";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    // A second, incomplete settlement proves the replay fact is not blocked.
    const replayPayload = makePayload({ head_sha: null });
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(replayPayload),
      attemptId: "attempt-replay-slow-proof",
      payload: replayPayload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: SETTLES_AT + 600_000,
    });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = 1_000 WHERE attempt_id = ?")
      .run("attempt-replay-slow-proof");

    const gate = Promise.withResolvers<void>();
    const proofStarted = Promise.withResolvers<void>();
    let postMark = 0;
    const slow = handoffReadControl(db, attemptId, async () => {
      const settled = (db.raw
        .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(attemptId) as { settled_ms: number | null }).settled_ms;
      if (settled === null) return;
      // The first read after the mark is the dead letter's plan; the next is the proof.
      postMark += 1;
      if (postMark !== 2) return;
      proofStarted.resolve();
      await gate.promise;
    });
    const env = await h.makeEnv({ DB: slow as never });
    const pending: Promise<unknown>[] = [];
    let returned = false;
    const lane = reconcileReviewRoute(
      { ...env, REVIEW_QUEUE: { send: async () => {} } as never, waitUntil: (promise) => void pending.push(promise) },
      SETTLES_AT,
    ).then(() => {
      returned = true;
    });

    await proofStarted.promise;
    // A short grace: the lane must be done while its proof read is still held.
    const grace = Promise.withResolvers<void>();
    setTimeout(() => grace.resolve(), 100);
    await grace.promise;

    expect(returned).toBe(true);
    expect(routeFactsOf(db, "reconcile_lost_reply_settled")).toHaveLength(0);
    expect(routeFactsOf(db, "reconcile_settlement_replayed")).toHaveLength(1);

    gate.resolve();
    await lane;
    await Promise.all(pending);

    expect(routeFactsOf(db, "reconcile_lost_reply_settled")).toHaveLength(1);
  });

  test("a throwing settlement proof suppresses only the lost-reply fact", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-throwing-proof";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    const replayPayload = makePayload({ head_sha: null });
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(replayPayload),
      attemptId: "attempt-replay-throwing-proof",
      payload: replayPayload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: SETTLES_AT + 600_000,
    });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settling_ms = 1_000 WHERE attempt_id = ?")
      .run("attempt-replay-throwing-proof");

    let postMark = 0;
    const throwing = handoffReadControl(db, attemptId, async () => {
      const settled = (db.raw
        .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
        .get(attemptId) as { settled_ms: number | null }).settled_ms;
      if (settled === null) return;
      postMark += 1;
      if (postMark === 2) throw new Error("handoff read down");
    });
    const env = await h.makeEnv({ DB: throwing as never });
    const pending: Promise<unknown>[] = [];

    await reconcileReviewRoute(
      { ...env, REVIEW_QUEUE: { send: async () => {} } as never, waitUntil: (promise) => void pending.push(promise) },
      SETTLES_AT,
    );
    await Promise.all(pending);

    // The settlement itself completed; only its diagnostic fact is suppressed.
    expect(
      (db.raw.prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?").get(attemptId) as {
        settled_ms: number | null;
      }).settled_ms,
    ).toEqual(expect.any(Number));
    expect(routeFactsOf(db, "reconcile_lost_reply_settled")).toHaveLength(0);
    // The incomplete lane's fact is not suppressed by the lost-reply proof.
    const replayed = routeFactsOf(db, "reconcile_settlement_replayed");
    expect(replayed).toHaveLength(1);
    expect(replayed[0]!.data).toMatchObject({ lane: "incomplete" });
  });

  test("a lost reply whose record cannot be composed is one deferred fact, never a settled one", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-deferred";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    const unreadable = handoffReadControl(db, attemptId, async (read) => {
      if (read === 1) throw new Error("handoff read down");
    });
    const env = await h.makeEnv({ DB: unreadable as never });
    const pending: Promise<unknown>[] = [];

    await reconcileReviewRoute(
      { ...env, REVIEW_QUEUE: { send: async () => {} } as never, waitUntil: (promise) => void pending.push(promise) },
      SETTLES_AT,
    );
    await Promise.all(pending);

    const deferred = routeFactsOf(db, "reconcile_lost_reply_deferred");
    expect(deferred).toHaveLength(1);
    expect(deferred[0]!.attempt_id).toBe(attemptId);
    expect(deferred[0]!.delivery_key).toBe(deliveryKeyOf(payload));
    expect(deferred[0]!.data).toEqual({ code: "review.paid.reply_lost" });
    expect(routeFactsOf(db, "reconcile_lost_reply_failed")).toHaveLength(0);
    expect(routeFactsOf(db, "reconcile_lost_reply_settled")).toHaveLength(0);
  });

  test("a settlement that faults after terminal is one failed fact, never a settled one", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-lost-reply-failed";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });
    noteContainerId(db, attemptId);
    const unreadable = handoffReadControl(db, attemptId, async (read) => {
      if (read === 2) throw new Error("settlement read down");
    });
    const env = await h.makeEnv({ DB: unreadable as never });
    const pending: Promise<unknown>[] = [];

    await reconcileReviewRoute(
      { ...env, REVIEW_QUEUE: { send: async () => {} } as never, waitUntil: (promise) => void pending.push(promise) },
      SETTLES_AT,
    );
    await Promise.all(pending);

    const failed = routeFactsOf(db, "reconcile_lost_reply_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.attempt_id).toBe(attemptId);
    expect(failed[0]!.delivery_key).toBe(deliveryKeyOf(payload));
    expect(failed[0]!.data).toEqual({ code: "review.paid.reply_lost", detail: "settlement read down" });
    expect(routeFactsOf(db, "reconcile_lost_reply_deferred")).toHaveLength(0);
    expect(routeFactsOf(db, "reconcile_lost_reply_settled")).toHaveLength(0);
  });

  test("a faulted late-observation sync is one side_store_fault for that attempt", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    const attemptId = "attempt-late-observation-fault";
    await seedLaunched(db, payload, { attemptId, launchedAtMs: LAUNCHED_AT });

    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, SETTLES_AT);
    expect(failureRows(db)).toHaveLength(1);
    await recordAttemptObservation(db as never, {
      attemptId,
      observation: {
        code: "review.paid.reply_lost",
        message: "the attempt container could not be read (reply-lost) — Error: never synced (after 10ms)",
        cause: "Error: never synced (after 10ms)",
      },
      nowMs: SETTLES_AT,
    });

    const failing: D1Like = {
      prepare: (sql: string) => {
        if (sql.startsWith("UPDATE review_failures SET error_code")) {
          throw new Error("late-observation sync unavailable");
        }
        return db.prepare(sql);
      },
      batch: (statements: D1StatementLike[]) => db.batch(statements),
    } as unknown as D1Like;
    const faultyEnv = await h.makeEnv({ DB: failing as never });
    const pending: Promise<unknown>[] = [];

    await reconcileReviewRoute(
      { ...faultyEnv, REVIEW_QUEUE: queue as never, waitUntil: (promise) => void pending.push(promise) },
      SETTLES_AT + 60_000,
    );
    await Promise.all(pending);

    const faults = routeFactsOf(db, "side_store_fault");
    expect(faults).toHaveLength(1);
    expect(faults[0]!.attempt_id).toBe(attemptId);
    expect(faults[0]!.delivery_key).toBe(deliveryKeyOf(payload));
    expect(faults[0]!.data).toEqual({
      store: "attempt_observation",
      op: "write",
      detail: "late-observation sync unavailable",
    });
    // The row stays selected for the next pass.
    expect(String(failureRows(db)[0]!.error)).not.toContain("never synced");
  });

});

// note: ---------------------------------------------------------------------------
// The recorded failure's retry entry (I-000684)
// ---------------------------------------------------------------------------

describe("the recorded publication failure leaves the head re-triggerable", () => {
  test("the reconcile → KV → consumer chain runs a fresh delivery for the same head", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    // note: The same crash window as above: persisted, window closed, nothing staged.
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: "attempt-4d-retryable",
      payload,
      nowMs: 9_100_000,
      createdMs: 9_100_000,
      enqueuedMs: 0,
      deadlineMs: 9_999_999,
    });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET state = 'created' WHERE attempt_id = ?")
      .run("attempt-4d-retryable");
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome)
         VALUES (?, 'persisted', ?, ?, ?, '{"run":{"stdout":"","exitCode":0}}', 'persisted')`,
      )
      .run("attempt-4d-retryable", 9_100_000, 9_200_000, 9_300_000);
    // note: A KV whose writes are readable, seeded with the claim the worker wrote when it
    // enqueued this head: the consumer assertion below must observe what the pass wrote,
    // not a value the test installed.
    const kvStore = new Map<string, string>();
    const claimKey = idemKey({
      installation_id: payload.installation_id,
      owner: payload.owner,
      repo: payload.repo,
      pr_number: payload.pr_number,
      head_sha: payload.head_sha!,
    });
    kvStore.set(claimKey, "1");
    const kv = {
      get: async (key: string) => kvStore.get(key) ?? null,
      put: async (key: string, value: string) => {
        kvStore.set(key, value);
      },
      delete: async (key: string) => {
        kvStore.delete(key);
      },
    };
    const env = { ...(await h.makeEnv({ DB: db as never })), IDEMPOTENCY_KV: kv as never };
    const queue = { send: async () => {} };
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, 10_000_000);

    expect(failureRows(db)).toHaveLength(1);
    // note: The pass records the delivery-scoped abandonment in D1 and leaves the
    // head-wide KV claim alone; a fresh delivery of the same head then runs.
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(1);
    expect(kvStore.get(claimKey)).toBe("1");

    const started: AttemptRef[] = [];
    const consumer = createReviewConsumer(env, h.testLog, {
      ...h.overrides,
      startAttempt: async (_deps, ref) => {
        started.push(ref);
        return "created";
      },
    });
    // note: A fresh delivery of the same head (its own attach identity) — what a
    // re-trigger is. It reads the claim the pass wrote and runs.
    await consumer(h.makeBatch(makePayload({ attachDeliveryId: "redelivery-2" })));

    expect(started).toHaveLength(1);
    expect(h.messageAckCalls).toHaveLength(1);
    expect(h.messageRetryCalls).toHaveLength(0);
  });
});

// note: ---------------------------------------------------------------------------
// QC findings on the publication-failure settlement (route pass)
// ---------------------------------------------------------------------------

describe("the publication-failure settlement under QC scrutiny", () => {
  const NOW = 10_000_000;

  /** A KV whose reads and writes share one readable map (a real claim store). */
  function claimKv(seed: Record<string, string> = {}): {
    claims: Map<string, string>;
    kv: { get: (key: string) => Promise<string | null>; put: (key: string, value: string) => Promise<void>; delete: (key: string) => Promise<void> };
    claimKey: string;
  } {
    const claims = new Map(Object.entries(seed));
    return {
      claims,
      kv: {
        get: async (key) => claims.get(key) ?? null,
        put: async (key, value) => {
          claims.set(key, value);
        },
        delete: async (key) => {
          claims.delete(key);
        },
      },
      claimKey: "",
    };
  }

  async function seed(db: TestD1, payload: ReviewJobPayload, attemptId = "attempt-qc"): Promise<void> {
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId,
      payload,
      nowMs: NOW - 900_000,
      createdMs: NOW - 900_000,
      enqueuedMs: 0,
      deadlineMs: NOW - 1,
    });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET state = 'created' WHERE attempt_id = ?")
      .run(attemptId);
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome)
         VALUES (?, 'persisted', ?, ?, ?, '{"run":{"stdout":"","exitCode":0}}', 'persisted')`,
      )
      .run(attemptId, NOW - 900_000, NOW - 800_000, NOW - 700_000);
  }

  function settlement(db: TestD1, attemptId = "attempt-qc"): { settled_ms: number | null; settled_effects: string | null } {
    return db.raw
      .prepare("SELECT settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(attemptId) as { settled_ms: number | null; settled_effects: string | null };
  }

  test("overlapping passes and a newer same-head claim leave KV untouched, and the abandonment is one row", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seed(db, payload);
    const claimKey = idemKey({
      installation_id: payload.installation_id,
      owner: payload.owner,
      repo: payload.repo,
      pr_number: payload.pr_number,
      head_sha: payload.head_sha!,
    });
    const { claims, kv } = claimKv();
    claims.set(claimKey, "1");
    const writes: string[] = [];
    const recordingKv = {
      ...kv,
      put: async (key: string, value: string) => {
        writes.push(`${key}=${value}`);
        claims.set(key, value);
      },
    };
    const env = { ...(await h.makeEnv({ DB: db as never })), IDEMPOTENCY_KV: recordingKv as never };
    const queue = { send: async () => {} };

    // note: Two overlapping passes over the same delivery, with a fresh same-head
    // delivery's `1` in KV. Neither may write the generation-independent key, so the
    // newer claim survives; the abandonment is a delivery-scoped fact, recorded once.
    await Promise.all([
      reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW),
      reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW + 1),
    ]);
    expect(writes).toEqual([]);
    expect(claims.get(claimKey)).toBe("1");
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(1);
    expect(failureRows(db)).toHaveLength(1);
    expect(settlement(db).settled_ms).toEqual(expect.any(Number));

    // note: A newer same-head delivery COMPLETED the review. `done` is not a
    // replayer's to overwrite; later sweeps write nothing at all.
    claims.set(claimKey, "done");
    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW + 120_000);
    expect(writes).toEqual([]);
    expect(claims.get(claimKey)).toBe("done");
    expect(abandonmentCount(db, deliveryKeyOf(payload))).toBe(1);
  });

  test("F-C2: a headless attempt's OWN staged journal keeps the publication ownership", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload({ head_sha: null });
    await seed(db, payload);
    // note: The attempt resolved its checkout head and staged its own body there: the
    // publication lane owns it, whatever the payload's head is (or is not).
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
         VALUES ('pub-own', ?, ?, ?, ?, ?, ?, 'review', 'prepared', ?, NULL, 0, 'pending', ?, ?)`,
      )
      .run(
        payload.botRef!.appId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        "fedcba9876543210fedcba9876543210fedcba98",
        JSON.stringify({ admittedAttemptId: "attempt-qc" }),
        NOW - 800_000,
        NOW - 800_000,
      );
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    expect(failureRows(db)).toHaveLength(0);
    expect(settlement(db).settled_ms).toBeNull();
  });

  test("F-N2: another tenant's journal never suppresses this attempt's failure", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seed(db, payload);
    // note: A FOREIGN tenant's journal — even one whose payload carries this attempt's id —
    // is outside the scope-prefixed identity arm and cannot keep this launch unrecorded.
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
         VALUES ('pub-foreign', ?, ?, ?, ?, ?, ?, 'review', 'prepared', ?, NULL, 0, 'pending', ?, ?)`,
      )
      .run(
        payload.botRef!.appId,
        999,
        "other-owner",
        "other-repo",
        99,
        payload.head_sha,
        JSON.stringify({ admittedAttemptId: "attempt-qc" }),
        NOW - 800_000,
        NOW - 800_000,
      );
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    expect(failureRows(db)).toHaveLength(1);
    expect(settlement(db).settled_ms).toEqual(expect.any(Number));
  });

  test("F-C: a prior generation's terminal journal never suppresses this attempt's failure", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seed(db, payload);
    // note: One row exists per scope/head/kind; this is the OLD attempt's closed journal.
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
         VALUES ('pub-old', ?, ?, ?, ?, ?, ?, 'review', 'failed', ?, NULL, 1, 'done', ?, ?)`,
      )
      .run(
        payload.botRef!.appId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        JSON.stringify({ admittedAttemptId: "attempt-old" }),
        NOW - 800_000,
        NOW - 800_000,
      );
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    expect(failureRows(db)).toHaveLength(1);
    expect(String(failureRows(db)[0]!.error)).toContain("publication never started");
    expect(settlement(db).settled_ms).toEqual(expect.any(Number));
  });

  test("F-C: a headless persisted launch is still recorded, with no claim write", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload({ head_sha: null });
    await seed(db, payload);
    const env = await h.makeEnv({ DB: db as never });
    const queue = { send: async () => {} };

    await reconcileReviewRoute({ ...env, REVIEW_QUEUE: queue as never }, NOW);

    expect(failureRows(db)).toHaveLength(1);
    expect(failureRows(db)[0]!.head_sha).toBe("");
    // note: A headless delivery has no claim key: the settlement completes on the failure
    // row alone (no journal, no head-wide write, no body restage).
    expect(h.kvPuts.some((put) => put.value === "failed")).toBe(false);
    expect(settlement(db).settled_ms).toEqual(expect.any(Number));
    expect(JSON.parse(settlement(db).settled_effects!)).toEqual(["failure-row"]);
  });
});

/** Every durable route-reconcile fact this database holds, oldest first. */
function routeFactsOf(
  db: TestD1,
  event: string,
): Array<{ attempt_id: string | null; delivery_key: string | null; data: Record<string, unknown> }> {
  const rows = db.raw
    .query("SELECT attempt_id, delivery_key, data_json FROM review_attempt_events WHERE event = ? ORDER BY id")
    .all(event) as Array<{ attempt_id: string | null; delivery_key: string | null; data_json: string }>;
  return rows.map((row) => ({
    attempt_id: row.attempt_id,
    delivery_key: row.delivery_key,
    data: JSON.parse(row.data_json) as Record<string, unknown>,
  }));
}

describe("route reconciliation facts are durable events", () => {
  test("a restored comment claim is one reconcile_claim_restored fact, registered with the invocation", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload({ comment_id: 777 });
    const at = 2_000_000;
    db.raw
      .prepare(
        `INSERT INTO comment_trigger_claims
           (installation_id, owner, repo, pr_number, comment_id, state, payload_json, attempts, created_ms, queued_ms, consumed_ms)
         VALUES (?, ?, ?, ?, 777, 'consumed', ?, 1, 0, 0, 0)`,
      )
      .run(TEST_INSTALLATION_ID, TEST_OWNER, TEST_REPO, TEST_PR_NUMBER, JSON.stringify(payload));
    const env = await h.makeEnv({ DB: db as never });
    const pending: Promise<unknown>[] = [];

    await reconcileReviewRoute(
      { ...env, REVIEW_QUEUE: { send: async () => {} } as never, waitUntil: (promise) => void pending.push(promise) },
      at,
    );
    // The write is registered with the scheduled invocation, not awaited by the lane.
    expect(pending).toHaveLength(1);
    await Promise.all(pending);

    const restored = routeFactsOf(db, "reconcile_claim_restored");
    expect(restored).toHaveLength(1);
    expect(restored[0]!.attempt_id).toBeNull();
    expect(restored[0]!.delivery_key).toBe(deliveryKeyOf(payload));
    expect(restored[0]!.data).toEqual({ queued_ms: at });
  });
});

describe("the publication attempt reader", () => {
  function seedPayload(db: TestD1, id: string, payload: string): void {
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, attempts, recovery_state, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'review', 'prepared', ?, 0, 'pending', 0, 0)`,
      )
      .run(
        id,
        TEST_APP_ID,
        TEST_INSTALLATION_ID,
        TEST_OWNER,
        TEST_REPO,
        TEST_PR_NUMBER,
        id.padEnd(40, "0").slice(0, 40),
        payload,
      );
  }

  test("a real admitted id is the scalar, never the quoted JSON text", async () => {
    const db = await createSeededTestD1();
    seedPayload(db, "pub-scalar", JSON.stringify({ admittedAttemptId: "attempt-real" }));
    expect(await readReviewAttemptIdForPublication(db as never, "pub-scalar")).toBe("attempt-real");
  });

  test("absent, null, empty and non-string values are not an attempt id", async () => {
    const db = await createSeededTestD1();
    seedPayload(db, "pub-absent", JSON.stringify({}));
    seedPayload(db, "pub-null", JSON.stringify({ admittedAttemptId: null }));
    seedPayload(db, "pub-empty", JSON.stringify({ admittedAttemptId: "" }));
    seedPayload(db, "pub-number", JSON.stringify({ admittedAttemptId: 42 }));
    seedPayload(db, "pub-object", JSON.stringify({ admittedAttemptId: { id: "attempt-object" } }));
    seedPayload(db, "pub-array", JSON.stringify({ admittedAttemptId: ["attempt-array"] }));
    for (const id of ["pub-absent", "pub-null", "pub-empty", "pub-number", "pub-object", "pub-array"]) {
      expect(await readReviewAttemptIdForPublication(db as never, id)).toBeNull();
    }
    expect(await readReviewAttemptIdForPublication(db as never, "pub-missing")).toBeNull();
  });
});

describe("the settled cleanup lane", () => {
  const NOW = 10_000;

  function settleCleanup(db: TestD1, dueMs: number): void {
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settled_ms = 1_000, cleanup_due_ms = ? WHERE attempt_id = ?")
      .run(dueMs, ATTEMPT_ID);
  }

  function cleanupDue(db: TestD1): number | null {
    const row = db.raw
      .prepare("SELECT cleanup_due_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { cleanup_due_ms: number | null };
    return row.cleanup_due_ms;
  }

  function launchState(db: TestD1): string {
    const row = db.raw.prepare("SELECT state FROM review_launches WHERE attempt_id = ?").get(ATTEMPT_ID) as {
      state: string;
    };
    return row.state;
  }

  function insertTerminalLaunch(db: TestD1, state: "persisted" | "failed", gateSecretsEnc: string): void {
    const sandboxId = `review-${ATTEMPT_ID.toLowerCase()}`;
    if (state === "persisted") {
      db.raw
        .prepare(
          `INSERT INTO review_launches
             (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome, sandbox_id, activated_ms, gate_secrets_enc)
           VALUES (?, 'persisted', 900, 950, 990, '{"run":{"stdout":"","exitCode":0}}', 'persisted', ?, 900, ?)`,
        )
        .run(ATTEMPT_ID, sandboxId, gateSecretsEnc);
      return;
    }
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, failed_at_ms, result_outcome, sandbox_id, activated_ms, gate_secrets_enc)
         VALUES (?, 'failed', 900, 950, 990, 'failed', ?, 900, ?)`,
      )
      .run(ATTEMPT_ID, sandboxId, gateSecretsEnc);
  }

  function launchRetirement(db: TestD1): { revoked_ms: number | null; gate_secrets_enc: string | null } {
    return db.raw
      .prepare("SELECT revoked_ms, gate_secrets_enc FROM review_launches WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { revoked_ms: number | null; gate_secrets_enc: string | null };
  }

  function teardownEventCount(db: TestD1): number {
    const row = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_attempt_events WHERE attempt_id = ? AND event = 'sandbox_teardown'")
      .get(ATTEMPT_ID) as { n: number };
    return row.n;
  }

  function holdAdmission(db: TestD1, payload: ReviewJobPayload): void {
    db.raw
      .prepare(
        `INSERT INTO review_inflight
           (installation_id, owner, repo, pr_number, workspace_id, attempt_id, head_sha, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, 'default', ?, ?, ?, ?)`,
      )
      .run(
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        ATTEMPT_ID,
        payload.head_sha ?? "",
        new Date(1).toISOString(),
        new Date(NOW + 900_000).toISOString(),
      );
  }

  async function routeEnv(db: TestD1): Promise<never> {
    const pipeline = await h.makeEnv({ DB: db as never });
    return {
      ...pipeline,
      REVIEW_QUEUE: { send: async () => {} } as never,
      pipeline,
      log: h.testLog,
      overrides: h.overrides,
    } as never;
  }

  test("a settled row without an adoption snapshot is torn down once", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedHandoff(db, payload);
    holdAdmission(db, payload);
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, failed_at_ms, result_outcome, sandbox_id, activated_ms)
         VALUES (?, 'failed', 900, 950, 990, 'failed', ?, 900)`,
      )
      .run(ATTEMPT_ID, `review-${ATTEMPT_ID.toLowerCase()}`);
    settleCleanup(db, NOW);

    const env = await routeEnv(db);
    await reconcileReviewRoute(env, NOW);

    // The handoff payload was enough identity: the launch is torn down, the
    // admission row released and the lease cleared.
    expect(h.sandbox.destroyCalls).toBe(1);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_inflight WHERE attempt_id = ?").get(ATTEMPT_ID)).toEqual({
      n: 0,
    });
    expect(cleanupDue(db)).toBeNull();

    // A second pass has nothing left to claim: no churn, no second teardown.
    await reconcileReviewRoute(env, NOW + HANDOFF_RECOVERY_AFTER_MS);
    expect(h.sandbox.destroyCalls).toBe(1);
    expect(cleanupDue(db)).toBeNull();
  });

  test("an unproven teardown keeps the lease for the next pass", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedHandoff(db, payload);
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, ["sk-live-secret"]);
    const runs = h.sandbox.destroyCalls;
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms, gate_secrets_enc)
         VALUES (?, 'launched', 900, 950, ?)`,
      )
      .run(ATTEMPT_ID, sealed);
    settleCleanup(db, NOW);

    const env = await routeEnv(db);
    await reconcileReviewRoute(env, NOW);

    // A launch with no readable paid outcome is never torn down: the row keeps
    // its next due instant so a later pass retries, and the launch state stays
    // exactly as the owed disposition names it.
    expect(h.sandbox.destroyCalls).toBe(runs);
    expect(launchState(db)).toBe("launched");
    expect(launchRetirement(db)).toEqual({ revoked_ms: null, gate_secrets_enc: sealed });
    expect(cleanupDue(db)).toBe(NOW + HANDOFF_RECOVERY_AFTER_MS);

    // Before that instant the row is not selected: no re-claim, no extra write.
    await reconcileReviewRoute(env, NOW + 1);
    expect(cleanupDue(db)).toBe(NOW + HANDOFF_RECOVERY_AFTER_MS);
  });

  test("pending refusal and recheck duties are cleared before the settled lane retires the launch", async () => {
    const blockers: Array<{ name: string; apply: (db: TestD1) => void }> = [
      {
        name: "review_refusal_pending",
        apply: (db) => {
          db.raw
            .prepare("INSERT INTO review_refusal_pending (attempt_id, created_ms) VALUES (?, ?)")
            .run(ATTEMPT_ID, 1_000);
        },
      },
      {
        name: "review_recheck_duties",
        apply: (db) => {
          db.raw
            .prepare(
              "INSERT INTO review_recheck_duties (attempt_id, head_sha, failure_error, outcome, created_ms) VALUES (?, ?, NULL, 'ok', ?)",
            )
            .run(ATTEMPT_ID, SHA, 1_000);
        },
      },
    ];
    for (const blocker of blockers) {
      h = createConsumerHarness();
      const db = await createSeededTestD1();
      const payload = makePayload();
      await seedHandoff(db, payload);
      const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, ["sk-live-secret"]);
      insertTerminalLaunch(db, "failed", sealed);
      settleCleanup(db, NOW);
      blocker.apply(db);

      await reconcileReviewRoute(await routeEnv(db), NOW);

      expect(cleanupDue(db), blocker.name).toBeNull();
      expect(
        db.raw.prepare("SELECT COUNT(*) AS n FROM review_refusal_pending WHERE attempt_id = ?").get(ATTEMPT_ID),
        blocker.name,
      ).toEqual({ n: 0 });
      expect(
        db.raw.prepare("SELECT COUNT(*) AS n FROM review_recheck_duties WHERE attempt_id = ?").get(ATTEMPT_ID),
        blocker.name,
      ).toEqual({ n: 0 });
      const retired = launchRetirement(db);
      expect(retired.revoked_ms, blocker.name).toEqual(expect.any(Number));
      expect(retired.gate_secrets_enc, blocker.name).toBeNull();
      expect(teardownEventCount(db), blocker.name).toBe(1);
    }
  });

  test("a persisted launch with a pending recheck duty retires after the settled cleanup", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedHandoff(db, payload);
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, ["sk-live-secret"]);
    insertTerminalLaunch(db, "persisted", sealed);
    settleCleanup(db, NOW);
    db.raw
      .prepare(
        "INSERT INTO review_recheck_duties (attempt_id, head_sha, failure_error, outcome, created_ms) VALUES (?, ?, NULL, 'ok', ?)",
      )
      .run(ATTEMPT_ID, SHA, 1_000);

    await reconcileReviewRoute(await routeEnv(db), NOW);

    expect(cleanupDue(db)).toBeNull();
    const retired = launchRetirement(db);
    expect(retired.revoked_ms).toEqual(expect.any(Number));
    expect(retired.gate_secrets_enc).toBeNull();
    expect(teardownEventCount(db)).toBe(1);
  });

  test("an owed Check keeps the terminal launch unrevoked and sealed after settled cleanup", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedHandoff(db, payload);
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, ["sk-live-secret"]);
    insertTerminalLaunch(db, "failed", sealed);
    db.raw
      .prepare("UPDATE review_launches SET check_key = ?, check_generation = 1, check_owed_ms = ? WHERE attempt_id = ?")
      .run(`check:${ATTEMPT_ID}`, NOW, ATTEMPT_ID);
    settleCleanup(db, NOW);

    await reconcileReviewRoute(await routeEnv(db), NOW);

    expect(cleanupDue(db)).toBeNull();
    expect(launchRetirement(db)).toEqual({ revoked_ms: null, gate_secrets_enc: sealed });
    expect(teardownEventCount(db)).toBe(1);
  });

  test("an open settlement handoff keeps the launch unrevoked and sealed", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedHandoff(db, payload);
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, ["sk-live-secret"]);
    insertTerminalLaunch(db, "failed", sealed);
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET cleanup_due_ms = ? WHERE attempt_id = ?")
      .run(NOW, ATTEMPT_ID);

    await reconcileReviewRoute(await routeEnv(db), NOW);

    expect(h.sandbox.destroyCalls).toBe(0);
    expect(cleanupDue(db)).toBe(NOW);
    expect(launchRetirement(db)).toEqual({ revoked_ms: null, gate_secrets_enc: sealed });
    expect(teardownEventCount(db)).toBe(0);
  });

  test("an unproven teardown of a persisted launch leaves it unrevoked and sealed for the next pass", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await seedHandoff(db, payload);
    const sealed = await sealGateSecrets(TEST_KEY, ATTEMPT_ID, ["sk-live-secret"]);
    insertTerminalLaunch(db, "persisted", sealed);
    h.sandbox.destroyMarked = "unknown";
    settleCleanup(db, NOW);

    await reconcileReviewRoute(await routeEnv(db), NOW);

    expect(cleanupDue(db)).toBe(NOW + HANDOFF_RECOVERY_AFTER_MS);
    expect(launchRetirement(db)).toEqual({ revoked_ms: null, gate_secrets_enc: sealed });
    expect(teardownEventCount(db)).toBe(1);
  });
});

describe("stored-input maintenance under a degraded policy", () => {
  const DAY = 86_400_000;
  const ORPHAN = "review-input/aaa/11111111-1111-4111-8111-111111111111";
  const CLAIM = "review-input/bbb/22222222-2222-4222-8222-222222222222";

  function insertSetting(db: TestD1, key: string, value: string): void {
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)")
      .run(key, value, new Date().toISOString());
  }

  /** A two-day-old orphan and a two-day-old claim: inside a configured week. */
  function seedRetentionSubject(db: TestD1, now: number): void {
    h.reviewInputBucket.seed(ORPHAN, "{}", new Date(now - 2 * DAY));
    db.raw
      .prepare("INSERT INTO review_input_claims (object_key, attempt_id, created_ms) VALUES (?, ?, ?)")
      .run(CLAIM, "attempt-claim", now - 2 * DAY);
  }

  async function routeEnv(db: unknown): Promise<never> {
    const pipeline = await h.makeEnv({ DB: db as never });
    return { ...pipeline, REVIEW_QUEUE: { send: async () => {} } as never, pipeline } as never;
  }

  test("a successful read with no configured retention applies the documented default", async () => {
    const db = await createSeededTestD1();
    const now = Date.now();
    seedRetentionSubject(db, now);

    await reconcileReviewRoute(await routeEnv(db), now);

    // The 24-hour default is the CONFIGURED absence: both lanes act on it.
    expect(h.reviewInputBucket.objects.has(ORPHAN)).toBe(false);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_input_claims WHERE object_key = ?").get(CLAIM)).toEqual({
      n: 0,
    });
  });

  test("an invalid unrelated budget cannot shorten the configured retention", async () => {
    const db = await createSeededTestD1();
    const now = Date.now();
    seedRetentionSubject(db, now);
    insertSetting(db, "platform.reconcile.artifacts.orphan_retention_ms", String(7 * DAY));
    // Off-vocabulary value in another field: the whole policy read is degraded.
    insertSetting(db, "platform.reconcile.check.select_limit", "0");

    await reconcileReviewRoute(await routeEnv(db), now);

    expect(h.reviewInputBucket.objects.has(ORPHAN)).toBe(true);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_input_claims WHERE object_key = ?").get(CLAIM)).toEqual({
      n: 1,
    });
  });

  test("a failed settings read cannot authorize deletion at the default window", async () => {
    const db = await createSeededTestD1();
    const now = Date.now();
    seedRetentionSubject(db, now);
    insertSetting(db, "platform.reconcile.artifacts.orphan_retention_ms", String(7 * DAY));
    const base = db as unknown as { prepare: (sql: string) => unknown; batch: (list: never) => unknown };
    const faulting = {
      prepare(sql: string) {
        if (sql.includes("FROM review_runtime_settings WHERE key IN")) throw new Error("injected settings fault");
        return base.prepare(sql);
      },
      batch: (list: never) => base.batch(list),
    };

    await reconcileReviewRoute(await routeEnv(faulting), now);

    expect(h.reviewInputBucket.objects.has(ORPHAN)).toBe(true);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_input_claims WHERE object_key = ?").get(CLAIM)).toEqual({
      n: 1,
    });
  });
});

describe("the persisted-adoption lane and preempted attempts", () => {
  test("the persisted-adoption lane never adopts an attempt that carries review.superseded.preempted", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: Date.now() + 900_000,
    });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET workflow_input_key = ?, adoption_next_attempt_ms = ? WHERE attempt_id = ?")
      .run("snapshot/adoption-input", Date.now() - 1, ATTEMPT_ID);
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome)
         VALUES (?, 'persisted', ?, ?, ?, '{"run":{"stdout":"","exitCode":0}}', 'persisted')`,
      )
      .run(ATTEMPT_ID, 900, 950, 990);
    const selected = async (): Promise<string[]> =>
      (await listAdoptionSettlements(db as never, { dueBeforeMs: Date.now() + 1_000, limit: 10 })).map(
        (row) => row.attemptId,
      );
    // Control: a persisted attempt with no failure row is adoptable.
    expect(await selected()).toEqual([ATTEMPT_ID]);

    db.raw
      .prepare(
        `INSERT INTO review_failures (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'preempted', 'review.superseded.preempted', ?, ?, datetime('now'))`,
      )
      .run(
        ATTEMPT_ID,
        payload.targetId,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        ATTEMPT_ID,
        FAILURE_SUMMARIES["review.superseded.preempted"],
      );
    expect(await selected()).toEqual([]);
  });
});

describe("platform-fault settlement auto-refund", () => {
  async function launchedAttempt(db: TestD1): Promise<void> {
    const now = Date.now();
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, now, null)).toBe("claimed");
    expect(await claimReviewLaunch(db as never, ATTEMPT_ID, now)).toEqual({ ok: true });
  }

  function seedChargedExecution(db: TestD1, amountMicros: number): string {
    const executionToken = `usage-attempt:${ATTEMPT_ID}`;
    const reviewId = `review-${ATTEMPT_ID}`;
    const lotId = `lot-charged-${ATTEMPT_ID}`;
    const at = new Date().toISOString();
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
         VALUES (?, 1, ?, 'default', ?, 10, 'shared', NULL)`,
      )
      .run(reviewId, executionToken, at);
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
      .run(`consume:${executionToken}:${lotId}`, lotId, -amountMicros, reviewId, executionToken, at);
    return executionToken;
  }

  function countOf(db: TestD1, sql: string, ...binds: string[]): number {
    const row = db.raw.prepare(sql).get(...binds) as { n: number } | null;
    return row?.n ?? 0;
  }

  test("a charged runner budget stop refunds once across settlement replay", async () => {
    const db = await createSeededTestD1();
    const ref = makeRef(makePayload());
    await launchedAttempt(db);
    const executionToken = seedChargedExecution(db, 25_000);
    const deps = await makeDeps(db);
    const phase = {
      class: "budget",
      phase: "review",
      stage: "runner",
      headSha: null,
      runnerReturned: true,
      message: "runner budget exhausted",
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
    } as const;

    expect((await settleAttemptFailure(deps, ref, phase, null)).kind).toBe("budget-exhausted");
    const lotId = `refund:${executionToken}`;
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
        .prepare(`SELECT kind, amount_micros, lot_id FROM billing_credit_entries WHERE id = ?`)
        .get(lotId),
    ).toEqual({ kind: "grant", amount_micros: 25_000, lot_id: lotId });

    // A settlement replay and a reconciliation pass append no second refund.
    expect((await settleAttemptFailure(deps, ref, phase, null)).kind).toBe("budget-exhausted");
    expect(countOf(db, `SELECT COUNT(*) AS n FROM billing_credit_entries WHERE id = ?`, lotId)).toBe(1);
    expect(countOf(db, `SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`, lotId)).toBe(1);
  });

  test("a charged classified failure refunds when it published nothing", async () => {
    const db = await createSeededTestD1();
    const ref = makeRef(makePayload());
    await launchedAttempt(db);
    const executionToken = seedChargedExecution(db, 25_000);
    const deps = await makeDeps(db);
    const phase = {
      class: "failure",
      phase: "review",
      stage: "pipeline",
      headSha: null,
      runnerReturned: true,
      message: "the review output could not be read",
      code: "review.output.invalid",
      sendAttemptPublicationId: null,
    } as const;

    expect(await settleAttemptFailure(deps, ref, phase, null)).toEqual({ kind: "ok" });
    const lotId = `refund:${executionToken}`;
    expect(
      db.raw
        .prepare(`SELECT kind, amount_micros FROM billing_credit_entries WHERE id = ?`)
        .get(lotId),
    ).toEqual({ kind: "grant", amount_micros: 25_000 });
  });

  test("a settlement replay decides the refund from the stored failure code", async () => {
    const runnerBudgetPhase = {
      class: "budget",
      phase: "review",
      stage: "runner",
      headSha: null,
      runnerReturned: true,
      message: "runner budget exhausted",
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
    } as const;

    for (const scenario of [
      { stored: "review.superseded.preempted", expectRefund: false },
      { stored: "review.output.invalid", expectRefund: true },
    ] as const) {
      const db = await createSeededTestD1();
      const payload = makePayload();
      const ref = makeRef(payload);
      await launchedAttempt(db);
      const executionToken = seedChargedExecution(db, 25_000);
      db.raw
        .prepare(
          `INSERT INTO review_failures (
             id, target_id, installation_id, owner, repo, pr_number, head_sha,
             stage, error, error_code, track_id, message
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'existing', ?, ?, 'existing')`,
        )
        .run(
          ATTEMPT_ID,
          payload.targetId,
          payload.installation_id,
          payload.owner,
          payload.repo,
          payload.pr_number,
          payload.head_sha,
          scenario.stored,
          ATTEMPT_ID,
        );
      const deps = await makeDeps(db);
      const phase =
        scenario.expectRefund
          ? ({
              class: "failure",
              phase: "review",
              stage: "pipeline",
              headSha: null,
              runnerReturned: true,
              message: "replayed failure with a non-refundable code",
              code: "review.superseded.preempted",
              sendAttemptPublicationId: null,
            } as const)
          : runnerBudgetPhase;
      await settleAttemptFailure(deps, ref, phase, null);
      expect(countOf(db, `SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`, `refund:${executionToken}`)).toBe(
        scenario.expectRefund ? 1 : 0,
      );
      expect(
        countOf(db, `SELECT COUNT(*) AS n FROM billing_credit_entries WHERE id = ?`, `refund:${executionToken}`),
      ).toBe(scenario.expectRefund ? 1 : 0);
    }
  });

  test("a charged failure with a durable publication is not refunded", async () => {
    const db = await createSeededTestD1();
    const ref = makeRef(makePayload());
    await launchedAttempt(db);
    const executionToken = seedChargedExecution(db, 25_000);
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, created_ms, updated_ms)
         VALUES ('pub-attempt-refund', ?, 123, ?, ?, ?, ?, 'review', 'prepared', ?, 1000, 1000)`,
      )
      .run(
        TEST_APP_ID,
        TEST_OWNER,
        TEST_REPO,
        TEST_PR_NUMBER,
        SHA,
        JSON.stringify({ admittedAttemptId: ATTEMPT_ID }),
      );
    const deps = await makeDeps(db);
    const phase = {
      class: "failure",
      phase: "review",
      stage: "pipeline",
      headSha: null,
      runnerReturned: true,
      message: "the review output could not be read",
      code: "review.output.invalid",
      sendAttemptPublicationId: null,
    } as const;

    expect(await settleAttemptFailure(deps, ref, phase, null)).toEqual({ kind: "ok" });
    const lotId = `refund:${executionToken}`;
    expect(countOf(db, `SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`, lotId)).toBe(0);
    expect(countOf(db, `SELECT COUNT(*) AS n FROM billing_credit_entries WHERE id = ?`, lotId)).toBe(0);
  });
});
