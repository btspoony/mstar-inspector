import { describe, expect, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";
import { withFrozenClock } from "../helpers/clock";
import { makePayload } from "../helpers/consumer-harness";
import {
  createSeededTestD1,
  SHA,
  TEST_APP_ID,
  TEST_INSTALLATION_ID,
  TEST_KEY,
  TEST_OWNER,
  TEST_PR_NUMBER,
  TEST_REPO,
} from "../helpers/consumer-fixtures";
import type { TestD1 } from "../store/helpers";
import type {
  CoordinatorEnv,
  CoordinatorOverrides,
  PrCoordKey,
  RunnerSettledEvent,
} from "../../src/pipeline/pr-coordinator";
import type { PreemptOutcome, ReviewSandbox } from "../../src/pipeline/sandbox";
import type { SandboxObservation } from "../../src/pipeline/sandbox-observation";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import { attemptMarker, claimReviewAttempt, claimReviewLaunch } from "../../src/pipeline/review-attempt";
import { attachCheckRunId, claimAttempt, setCheckCreateState } from "../../src/store/review-checks";
import {
  MULTI_PUSH_STRATEGY_KEY,
  RAPID_PUSH_DEBOUNCE_KEY,
} from "../../src/dashboard/runtime-config-store";

// The workerd shim must be installed before modules linking cloudflare:workers load.
const { PrReviewCoordinator, coordinatorName, coordinatorOf } = await import("../../src/pipeline/pr-coordinator");

const BASE = 1_700_000_000_000;
const OLD_SHA = "1111111111111111111111111111111111111111";
const NEW_SHA = "2222222222222222222222222222222222222222";
const OLD_ATTEMPT = "attempt-old";
const WATCH_ATTEMPT = "attempt-watch";
const NONCE = "coordinator-nonce";
const TOKEN_DOC = JSON.stringify({
  version: 1,
  nonce: NONCE,
  buckets: [
    { provider: "ark", model: "test-model", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, requests: 1, costUsd: 0.001 },
  ],
});

type StoredTask = { due_ms: number; payload?: unknown };

type TestStorage = {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list(options?: { prefix?: string }): Promise<Map<string, unknown>>;
  deleteAll(): Promise<void>;
  setAlarm(when: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
};

type TestCtx = {
  ctx: {
    storage: TestStorage;
    waitUntil: (promise: Promise<unknown>) => void;
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => unknown;
  };
  store: Map<string, unknown>;
  counters: { alarms: number[]; alarm: number | null; deleteAlarm: number; deleteAll: number };
  waitUntil: Array<Promise<unknown>>;
};

function makeCtx(): TestCtx {
  const store = new Map<string, unknown>();
  const counters = { alarms: [] as number[], alarm: null as number | null, deleteAlarm: 0, deleteAll: 0 };
  const waitUntil: Array<Promise<unknown>> = [];
  const storage = {
    async get(key: string) {
      return store.get(key);
    },
    async put(key: string, value: unknown) {
      store.set(key, structuredClone(value));
    },
    async delete(key: string) {
      return store.delete(key);
    },
    async list(options?: { prefix?: string }) {
      const out = new Map<string, unknown>();
      for (const [key, value] of store) {
        if (options?.prefix === undefined || key.startsWith(options.prefix)) out.set(key, structuredClone(value));
      }
      return out;
    },
    async deleteAll() {
      counters.deleteAll += 1;
      store.clear();
    },
    async setAlarm(when: number | Date) {
      const ms = when instanceof Date ? when.getTime() : when;
      counters.alarm = ms;
      counters.alarms.push(ms);
    },
    async deleteAlarm() {
      counters.deleteAlarm += 1;
      counters.alarm = null;
    },
  };
  const ctx = {
    storage,
    waitUntil: (promise: Promise<unknown>) => {
      waitUntil.push(promise);
    },
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
  };
  return { ctx, store, counters, waitUntil };
}

type MakeCoordinatorOptions = {
  db?: TestD1;
  dbDouble?: unknown;
  overrides?: CoordinatorOverrides;
  workflowSendError?: Error;
  queueSendError?: Error;
  queueSend?: (message: ReviewJobPayload) => Promise<void> | void;
};

async function makeCoordinator(options: MakeCoordinatorOptions = {}) {
  const db = options.db ?? (await createSeededTestD1());
  const testCtx = makeCtx();
  const queueSends: ReviewJobPayload[] = [];
  const workflowEvents: Array<{ id: string; type: string; payload: unknown }> = [];
  const env = {
    DB: options.dbDouble ?? db,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    SANDBOX: {},
    REVIEW_QUEUE: {
      send: async (message: ReviewJobPayload) => {
        if (options.queueSendError !== undefined) throw options.queueSendError;
        if (options.queueSend !== undefined) await options.queueSend(message);
        queueSends.push(message);
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      },
    },
    REVIEW_WORKFLOW: {
      get: async (id: string) => ({
        sendEvent: async (event: { type: string; payload: unknown }) => {
          if (options.workflowSendError !== undefined) throw options.workflowSendError;
          workflowEvents.push({ id, ...event });
        },
      }),
    },
  } as unknown as CoordinatorEnv;
  const coordinator = new PrReviewCoordinator(testCtx.ctx as never, env, options.overrides);
  return { coordinator, ctx: testCtx, db, env, queueSends, workflowEvents };
}

function setRuntimeSetting(db: TestD1, key: string, value: string | number): void {
  db.raw
    .prepare(
      `INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, String(value), new Date().toISOString());
}

async function activateAttempt(db: TestD1, attemptId: string, now: number): Promise<void> {
  expect(await claimReviewAttempt(db as never, attemptId, now, null)).toBe("claimed");
  expect(await claimReviewLaunch(db as never, attemptId, now + 1)).toEqual({ ok: true });
}

function observation(state: SandboxObservation["state"], lastOutputAtMs: number | null = null): SandboxObservation {
  return {
    state,
    pid: state === "running" ? 4242 : null,
    bootId: state === "running" ? "boot-1" : null,
    startedAt: state === "running" ? BASE : null,
    exitCode: state === "exited" ? 0 : null,
    lastOutputAtMs,
    launchNonce: null,
    stdoutTail: null,
    stderrTail: null,
    complete: state === "exited",
  };
}

type ObserveCall = { marker: string; attemptId: string; deadlineEpochMs: number };

function makeSandboxDouble(handlers: {
  preempt?: (marker: string, attemptId: string, opts: { graceMs: number }) => PreemptOutcome | Promise<PreemptOutcome>;
  observe?: (marker: string, attemptId: string, opts: { deadlineEpochMs: number }) => SandboxObservation | Promise<SandboxObservation>;
} = {}) {
  const preemptCalls: Array<{ marker: string; attemptId: string; graceMs: number }> = [];
  const observeCalls: ObserveCall[] = [];
  const sandbox = {
    preempt: async (marker: string, attemptId: string, opts: { graceMs: number }): Promise<PreemptOutcome> => {
      preemptCalls.push({ marker, attemptId, graceMs: opts.graceMs });
      return handlers.preempt === undefined ? { kind: "not-running" } : await handlers.preempt(marker, attemptId, opts);
    },
    observeProcess: async (marker: string, attemptId: string, opts: { deadlineEpochMs: number }): Promise<SandboxObservation> => {
      observeCalls.push({ marker, attemptId, deadlineEpochMs: opts.deadlineEpochMs });
      return handlers.observe === undefined ? observation("unavailable") : await handlers.observe(marker, attemptId, opts);
    },
  } as unknown as ReviewSandbox;
  return { sandbox, preemptCalls, observeCalls };
}

const noProgress: CoordinatorOverrides = { checks: { markProgress: async () => false } };

function taskOf(ctx: TestCtx, name: string): StoredTask | undefined {
  return ctx.store.get(`task:${name}`) as StoredTask | undefined;
}

function deferredSignal() {
  return Promise.withResolvers<void>();
}

describe("PrReviewCoordinator", () => {
  test("coordinatorName folds owner/repo and coordinatorOf is null without the binding", () => {
    const upper: PrCoordKey = { installation_id: 7, owner: "Acme", repo: "Widgets", pr_number: 42 };
    const lower: PrCoordKey = { installation_id: 7, owner: "acme", repo: "widgets", pr_number: 42 };
    expect(coordinatorName(upper)).toBe(coordinatorName(lower));
    expect(coordinatorName(upper)).toContain("acme");
    expect(coordinatorName(upper)).toContain("widgets");
    expect(coordinatorOf({}, upper)).toBeNull();

    const stub = { ingestPush: async () => ({ generation: 1, preempting: false }) } as never;
    const calls: string[] = [];
    const namespace = {
      idFromName: (name: string) => {
        calls.push(`id:${name}`);
        return name;
      },
      get: (id: string) => {
        calls.push(`get:${id}`);
        return stub;
      },
    };
    expect(coordinatorOf({ PR_COORDINATOR: namespace as never }, upper)).toBe(stub);
    expect(calls).toEqual([`id:${coordinatorName(upper)}`, `get:${coordinatorName(upper)}`]);
  });

  test("ingestPush is storage-only: no D1, no GitHub, no queue, and replies { generation, preempting }", async () => {
    let prepares = 0;
    const dbDouble = {
      prepare: () => {
        prepares += 1;
        throw new Error("the coordinator must not read D1 during ingestPush");
      },
      batch: async () => [],
    };
    const { coordinator, ctx, queueSends } = await makeCoordinator({ dbDouble });
    const payload = makePayload({ head_sha: OLD_SHA });

    expect(await coordinator.ingestPush({ payload, kind: "push", receivedAtMs: BASE })).toEqual({
      generation: 1,
      preempting: false,
    });
    expect(taskOf(ctx, "debounce")).toEqual({ due_ms: BASE });
    expect(prepares).toBe(0);
    expect(queueSends).toHaveLength(0);

    await ctx.ctx.storage.put("state", {
      generation: 1,
      lastPushMs: BASE,
      pendingSinceMs: null,
      latest: { payload, kind: "push", generation: 1, enqueued: true },
      active: {
        attemptId: OLD_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        launchedMs: BASE,
        payload,
        usageWorkspaceId: "default",
        preemptedAtMs: null,
        lastOutputAtMs: null,
      },
      lastCheckPatchMs: 0,
      closed: false,
    });

    expect(await coordinator.ingestPush({ payload, kind: "push", receivedAtMs: BASE + 5 })).toEqual({
      generation: 2,
      preempting: true,
    });
    expect(prepares).toBe(0);
    expect(queueSends).toHaveLength(0);
  });

  test("debounce sends the first push immediately as generation 1", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const { coordinator, ctx, queueSends } = await makeCoordinator();
      const payload = makePayload({ head_sha: OLD_SHA });

      await coordinator.ingestPush({ payload, kind: "push", receivedAtMs: BASE });
      expect(taskOf(ctx, "debounce")).toEqual({ due_ms: BASE });
      expect(queueSends).toHaveLength(0);

      await coordinator.alarm();
      expect(queueSends).toEqual([{ ...payload, generation: 1 }]);
      expect(taskOf(ctx, "debounce")).toBeUndefined();
    });
  });

  test("a failed queue send leaves the generation pending and the next alarm sends it", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const options: MakeCoordinatorOptions = { queueSendError: new Error("queue unavailable") };
      const { coordinator, ctx, queueSends } = await makeCoordinator(options);
      const payload = makePayload({ head_sha: OLD_SHA });

      await coordinator.ingestPush({ payload, kind: "push", receivedAtMs: BASE });
      await coordinator.alarm();
      expect(queueSends).toHaveLength(0);
      const state = ctx.store.get("state") as {
        latest: { enqueued: boolean; generation: number };
        pendingSinceMs: number | null;
      };
      expect(state.latest).toMatchObject({ enqueued: false, generation: 1 });
      const retry = taskOf(ctx, "debounce");
      expect(retry).toBeDefined();
      expect(retry!.due_ms).toBeGreaterThan(BASE);

      options.queueSendError = undefined;
      clock.now = retry!.due_ms;
      await coordinator.alarm();
      expect(queueSends).toEqual([{ ...payload, generation: 1 }]);
      expect(taskOf(ctx, "debounce")).toBeUndefined();
      const after = ctx.store.get("state") as { latest: { enqueued: boolean } };
      expect(after.latest.enqueued).toBe(true);
    });
  });

  test("runnerLaunched refuses a lower generation and registers the current one", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const { coordinator, ctx } = await makeCoordinator();
      const payload = makePayload({ head_sha: OLD_SHA });
      await coordinator.ingestPush({ payload, kind: "push", receivedAtMs: BASE });
      await coordinator.ingestPush({ payload, kind: "push", receivedAtMs: BASE + 1 });
      const afterIngest = ctx.store.get("state") as { generation: number; active: unknown };
      expect(afterIngest).toMatchObject({ generation: 2, active: null });

      await coordinator.runnerLaunched({
        attemptId: "attempt-stale",
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload,
        usageWorkspaceId: "default",
      });
      const afterStale = ctx.store.get("state") as { active: unknown };
      expect(afterStale.active).toBeNull();
      expect(taskOf(ctx, "watchdog:attempt-stale")).toBeUndefined();
      expect(taskOf(ctx, "progress:attempt-stale")).toBeUndefined();
      expect(taskOf(ctx, "preempt:attempt-stale")).toEqual({
        due_ms: BASE,
        payload: {
          attemptId: "attempt-stale",
          generation: 1,
          payload,
          usageWorkspaceId: "default",
          reason: "generation",
        },
      });

      await coordinator.runnerLaunched({
        attemptId: "attempt-current",
        generation: 2,
        headSha: NEW_SHA,
        startedAtMs: BASE,
        payload,
        usageWorkspaceId: "default",
      });
      // The same attempt id is already tracked: a rejected launch never duplicates preemption.
      await coordinator.runnerLaunched({
        attemptId: "attempt-current",
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload,
        usageWorkspaceId: "default",
      });
      expect(taskOf(ctx, "preempt:attempt-stale")?.payload).toMatchObject({ attemptId: "attempt-stale" });
      await coordinator.runnerLaunched({
        attemptId: "attempt-late",
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload,
        usageWorkspaceId: "default",
      });
      const afterLate = ctx.store.get("state") as {
        active: { attemptId: string; generation: number } | null;
      };
      expect(afterLate.active).toMatchObject({
        attemptId: "attempt-current",
        generation: 2,
      });
      expect(taskOf(ctx, "watchdog:attempt-current")?.due_ms).toBe(BASE + 120_000);
      expect(taskOf(ctx, "watchdog:attempt-late")).toBeUndefined();
      expect(taskOf(ctx, "preempt:attempt-late")).toEqual({
        due_ms: BASE,
        payload: {
          attemptId: "attempt-late",
          generation: 1,
          payload,
          usageWorkspaceId: "default",
          reason: "generation",
        },
      });
      // Each rejected attempt keeps its own preempt task: neither overwrites the other.
      expect(taskOf(ctx, "preempt:attempt-stale")?.payload).toMatchObject({ attemptId: "attempt-stale" });
      expect(taskOf(ctx, "preempt")).toBeUndefined();
    });
  });

  test("dispatchPreempt stops a rejected stale runner without touching the newer active attempt", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      await activateAttempt(db, "attempt-stale", BASE);
      const sandbox = makeSandboxDouble({ preempt: async () => ({ kind: "not-running" }) });
      const { coordinator, ctx, workflowEvents } = await makeCoordinator({
        db,
        overrides: { ...noProgress, getSandbox: async () => sandbox.sandbox },
      });
      const oldPayload = makePayload({ head_sha: OLD_SHA });
      const newPayload = makePayload({ head_sha: NEW_SHA });
      await coordinator.ingestPush({ payload: oldPayload, kind: "push", receivedAtMs: BASE });
      await coordinator.ingestPush({ payload: newPayload, kind: "push", receivedAtMs: BASE + 1_000 });
      await coordinator.runnerLaunched({
        attemptId: "attempt-current",
        generation: 2,
        headSha: NEW_SHA,
        startedAtMs: BASE,
        payload: newPayload,
        usageWorkspaceId: "workspace-current",
      });
      await coordinator.runnerLaunched({
        attemptId: "attempt-stale",
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: oldPayload,
        usageWorkspaceId: "workspace-old",
      });
      await ctx.ctx.storage.delete("task:debounce");

      await coordinator.alarm();
      expect(sandbox.preemptCalls.map((call) => call.attemptId)).toEqual(["attempt-stale"]);
      const state = ctx.store.get("state") as {
        generation: number;
        active: { attemptId: string; generation: number; preemptedAtMs: number | null } | null;
      };
      expect(state.active).toMatchObject({
        attemptId: "attempt-current",
        generation: 2,
        preemptedAtMs: null,
      });
      expect(taskOf(ctx, `watchdog:attempt-current`)?.due_ms).toBe(BASE + 120_000);
      expect(taskOf(ctx, "drain:attempt-stale")).toBeDefined();
      expect(workflowEvents).toContainEqual({
        id: "attempt-stale",
        type: "runner-settled",
        payload: {
          outcome: "preempted",
          reason: "generation",
          supersededBy: { generation: 2, headSha: NEW_SHA },
        } satisfies RunnerSettledEvent,
      });

      // A legacy `preempt` task whose generation was not superseded dispatches
      // and never claims the preempt.
      await ctx.ctx.storage.put("task:preempt", {
        due_ms: BASE,
        payload: {
          attemptId: "attempt-other",
          generation: 2,
          payload: newPayload,
          usageWorkspaceId: "workspace-current",
          reason: "generation",
        },
      });
      await coordinator.alarm();
      expect(sandbox.preemptCalls.map((call) => call.attemptId)).toEqual(["attempt-stale"]);
      const afterGuard = ctx.store.get("state") as {
        active: { attemptId: string; generation: number; preemptedAtMs: number | null } | null;
      };
      expect(afterGuard.active).toMatchObject({
        attemptId: "attempt-current",
        generation: 2,
        preemptedAtMs: null,
      });
    });
  });

  test("two rejected stale launches before one alarm are both preempted while the active attempt is untouched", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      await activateAttempt(db, "attempt-stale-a", BASE);
      await activateAttempt(db, "attempt-stale-b", BASE);
      await activateAttempt(db, "attempt-legacy", BASE);
      const sandbox = makeSandboxDouble({ preempt: async () => ({ kind: "not-running" }) });
      const { coordinator, ctx, workflowEvents } = await makeCoordinator({
        db,
        overrides: { ...noProgress, getSandbox: async () => sandbox.sandbox },
      });
      const oldPayload = makePayload({ head_sha: OLD_SHA });
      const newPayload = makePayload({ head_sha: NEW_SHA });
      await coordinator.ingestPush({ payload: oldPayload, kind: "push", receivedAtMs: BASE });
      await coordinator.ingestPush({ payload: newPayload, kind: "push", receivedAtMs: BASE + 1_000 });
      await coordinator.runnerLaunched({
        attemptId: "attempt-current",
        generation: 2,
        headSha: NEW_SHA,
        startedAtMs: BASE,
        payload: newPayload,
        usageWorkspaceId: "workspace-current",
      });
      for (const attemptId of ["attempt-stale-a", "attempt-stale-b"]) {
        await coordinator.runnerLaunched({
          attemptId,
          generation: 1,
          headSha: OLD_SHA,
          startedAtMs: BASE,
          payload: oldPayload,
          usageWorkspaceId: `workspace-${attemptId}`,
        });
      }
      expect(taskOf(ctx, "preempt:attempt-stale-a")?.payload).toMatchObject({
        attemptId: "attempt-stale-a",
        generation: 1,
        reason: "generation",
      });
      expect(taskOf(ctx, "preempt:attempt-stale-b")?.payload).toMatchObject({
        attemptId: "attempt-stale-b",
        generation: 1,
        reason: "generation",
      });
      // A legacy shared-key task is still dispatched.
      await ctx.ctx.storage.put("task:preempt", {
        due_ms: BASE,
        payload: {
          attemptId: "attempt-legacy",
          generation: 1,
          payload: oldPayload,
          usageWorkspaceId: "workspace-legacy",
          reason: "generation",
        },
      });
      await ctx.ctx.storage.delete("task:debounce");

      await coordinator.alarm();
      expect(sandbox.preemptCalls.map((call) => call.attemptId).sort()).toEqual([
        "attempt-legacy",
        "attempt-stale-a",
        "attempt-stale-b",
      ]);
      const state = ctx.store.get("state") as {
        generation: number;
        active: { attemptId: string; generation: number; preemptedAtMs: number | null } | null;
      };
      expect(state.active).toMatchObject({
        attemptId: "attempt-current",
        generation: 2,
        preemptedAtMs: null,
      });
      expect(taskOf(ctx, "watchdog:attempt-current")?.due_ms).toBe(BASE + 120_000);
      for (const attemptId of ["attempt-stale-a", "attempt-stale-b", "attempt-legacy"]) {
        expect(taskOf(ctx, `drain:${attemptId}`)).toBeDefined();
        expect(taskOf(ctx, `preempt:${attemptId}`)).toBeUndefined();
      }
      expect(taskOf(ctx, "preempt")).toBeUndefined();
      expect(workflowEvents.map((event) => event.id).sort()).toEqual([
        "attempt-legacy",
        "attempt-stale-a",
        "attempt-stale-b",
      ]);
    });
  });

  test("debounce coalesces ten rapid pushes with an active attempt into one send of the last payload at generation 10 after the window", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const { coordinator, ctx, queueSends } = await makeCoordinator();
      const activePayload = makePayload({ head_sha: OLD_SHA });
      await coordinator.runnerLaunched({
        attemptId: OLD_ATTEMPT,
        generation: 0,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: activePayload,
        usageWorkspaceId: "default",
      });

      let last: ReviewJobPayload | null = null;
      for (let i = 1; i <= 10; i += 1) {
        clock.now = BASE + i * 1_000;
        last = makePayload({ head_sha: `${String(i).padStart(40, "0")}`, attachDeliveryId: `delivery-${i}` });
        const reply = await coordinator.ingestPush({ payload: last, kind: "push", receivedAtMs: clock.now });
        expect(reply).toEqual({ generation: i, preempting: true });
      }
      expect(queueSends).toHaveLength(0);

      // The last push arrived at BASE + 10s; the window is 8s (due BASE + 18s).
      clock.now = BASE + 10_000;
      await coordinator.alarm();
      expect(queueSends).toHaveLength(0);
      expect(taskOf(ctx, "debounce")).toEqual({ due_ms: BASE + 18_000 });

      clock.now = BASE + 17_000;
      await coordinator.alarm();
      expect(queueSends).toHaveLength(0);
      expect(taskOf(ctx, "debounce")).toEqual({ due_ms: BASE + 18_000 });

      clock.now = BASE + 18_000;
      await coordinator.alarm();
      expect(queueSends).toEqual([{ ...last!, generation: 10 }]);
      expect(taskOf(ctx, "debounce")).toBeUndefined();
    });
  });

  test("debounce coalesce_wait sends nothing until attemptFinished", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      setRuntimeSetting(db, MULTI_PUSH_STRATEGY_KEY, "coalesce_wait");
      setRuntimeSetting(db, RAPID_PUSH_DEBOUNCE_KEY, 8_000);
      const { coordinator, ctx, queueSends } = await makeCoordinator({ db });
      const first = makePayload({ head_sha: OLD_SHA });

      await coordinator.ingestPush({ payload: first, kind: "push", receivedAtMs: BASE });
      await coordinator.alarm();
      expect(queueSends).toEqual([{ ...first, generation: 1 }]);

      await coordinator.runnerLaunched({
        attemptId: OLD_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: first,
        usageWorkspaceId: "default",
      });

      const second = makePayload({ head_sha: NEW_SHA });
      clock.now = BASE + 1_000;
      expect(await coordinator.ingestPush({ payload: second, kind: "push", receivedAtMs: clock.now })).toEqual({
        generation: 2,
        preempting: true,
      });
      await coordinator.alarm();
      expect(queueSends).toHaveLength(1);
      expect(taskOf(ctx, "debounce")).toBeUndefined();

      clock.now = BASE + 2_000;
      await coordinator.attemptFinished({ attemptId: OLD_ATTEMPT, generation: 1 });
      expect(taskOf(ctx, "debounce")).toEqual({ due_ms: clock.now });
      expect(queueSends).toHaveLength(1);

      await coordinator.alarm();
      expect(queueSends).toEqual([{ ...first, generation: 1 }, { ...second, generation: 2 }]);
    });
  });

  test("alarm arms MIN(due_ms) after each mutation batch and dispatches only due tasks", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const { coordinator, ctx, queueSends } = await makeCoordinator();
      const payload = makePayload({ head_sha: OLD_SHA });

      await coordinator.ingestPush({ payload, kind: "push", receivedAtMs: BASE + 200_000 });
      expect(ctx.counters.alarms).toEqual([BASE + 200_000]);

      await coordinator.runnerLaunched({
        attemptId: "a",
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload,
        usageWorkspaceId: "default",
      });
      // debounce 200s, watchdog 120s, progress 45s -> MIN is the progress task.
      expect(ctx.counters.alarms).toHaveLength(2);
      expect(ctx.counters.alarms[1]).toBe(BASE + 45_000);
      expect(taskOf(ctx, "debounce")).toEqual({ due_ms: BASE + 200_000 });
      expect(taskOf(ctx, "watchdog:a")).toEqual({ due_ms: BASE + 120_000 });
      expect(taskOf(ctx, "progress:a")).toEqual({ due_ms: BASE + 45_000 });

      // Fresh storage with three scheduled tasks at different due times and no active state.
      const dispatch = await makeCoordinator({ overrides: noProgress });
      await dispatch.ctx.ctx.storage.put("task:debounce", { due_ms: 300 });
      await dispatch.ctx.ctx.storage.put("task:watchdog:a", { due_ms: 100 });
      await dispatch.ctx.ctx.storage.put("task:progress:a", { due_ms: 200 });

      clock.now = 150;
      await dispatch.coordinator.alarm();
      expect(dispatch.ctx.counters.alarms).toEqual([200]);
      expect(taskOf(dispatch.ctx, "watchdog:a")).toBeUndefined();
      expect(taskOf(dispatch.ctx, "progress:a")).toEqual({ due_ms: 200 });
      expect(taskOf(dispatch.ctx, "debounce")).toEqual({ due_ms: 300 });
      expect(dispatch.queueSends).toHaveLength(0);

      clock.now = 250;
      await dispatch.coordinator.alarm();
      expect(dispatch.ctx.counters.alarms).toEqual([200, 300]);
      expect(taskOf(dispatch.ctx, "progress:a")).toBeUndefined();
      expect(taskOf(dispatch.ctx, "debounce")).toEqual({ due_ms: 300 });

      clock.now = 300;
      await dispatch.coordinator.alarm();
      expect(taskOf(dispatch.ctx, "debounce")).toBeUndefined();
      expect(dispatch.ctx.store.size).toBe(0);
      expect(dispatch.ctx.counters.deleteAlarm).toBe(1);
      expect(queueSends).toHaveLength(0);
      expect(dispatch.queueSends).toHaveLength(0);
    });
  });

  test("alarm prClosed deletes all storage when idle and defers until attemptFinished when an active attempt exists", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const idle = await makeCoordinator();
      await idle.coordinator.ingestPush({ payload: makePayload(), kind: "push", receivedAtMs: BASE });
      await idle.coordinator.prClosed();
      expect(idle.ctx.counters.deleteAll).toBe(1);
      expect(idle.ctx.counters.deleteAlarm).toBe(1);
      expect(idle.ctx.store.size).toBe(0);

      const busy = await makeCoordinator({ overrides: noProgress });
      const payload = makePayload({ head_sha: OLD_SHA });
      await busy.coordinator.runnerLaunched({
        attemptId: OLD_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload,
        usageWorkspaceId: "default",
      });
      await busy.coordinator.prClosed();
      expect(busy.ctx.counters.deleteAll).toBe(0);
      const state = busy.ctx.store.get("state") as { closed: boolean };
      expect(state.closed).toBe(true);
      expect(busy.ctx.store.has("task:debounce")).toBe(false);

      await busy.coordinator.attemptFinished({ attemptId: OLD_ATTEMPT, generation: 1 });
      expect(busy.ctx.counters.deleteAll).toBe(1);
      expect(busy.ctx.counters.deleteAlarm).toBe(1);
      expect(busy.ctx.store.size).toBe(0);
    });
  });

  test("preempt sends the newer generation before stopping the old attempt, settles it, and wakes the old workflow with supersededBy", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      await activateAttempt(db, OLD_ATTEMPT, BASE);
      let queueSendsAtPreempt = -1;
      const sandbox = makeSandboxDouble({
        preempt: async () => {
          queueSendsAtPreempt = queueSends.length;
          return {
            kind: "preempted",
            mode: "exec-kill",
            exitCode: 143,
            launchNonce: NONCE,
            tokenUsage: TOKEN_DOC,
          };
        },
      });
      const { coordinator, ctx, queueSends, workflowEvents } = await makeCoordinator({
        db,
        overrides: { ...noProgress, getSandbox: async () => sandbox.sandbox },
      });
      const oldPayload = makePayload({ head_sha: OLD_SHA, attachDeliveryId: "delivery-old" });
      const newPayload = makePayload({ head_sha: NEW_SHA, attachDeliveryId: "delivery-new" });

      await coordinator.ingestPush({ payload: oldPayload, kind: "push", receivedAtMs: BASE });
      await coordinator.alarm();
      expect(queueSends).toHaveLength(1);
      await coordinator.runnerLaunched({
        attemptId: OLD_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: oldPayload,
        usageWorkspaceId: "workspace-old",
      });

      await coordinator.ingestPush({ payload: newPayload, kind: "push", receivedAtMs: BASE + 1_000 });
      clock.now = BASE + 9_000;
      await coordinator.alarm();
      expect(queueSends.map((message) => message.generation)).toEqual([1, 2]);
      expect(queueSends[1]).toEqual({ ...newPayload, generation: 2 });
      expect(taskOf(ctx, `preempt:${OLD_ATTEMPT}`)).toEqual({
        due_ms: BASE + 9_000,
        payload: {
          attemptId: OLD_ATTEMPT,
          generation: 1,
          payload: oldPayload,
          usageWorkspaceId: "workspace-old",
          reason: "generation",
        },
      });
      expect(sandbox.preemptCalls).toHaveLength(0);

      await coordinator.alarm();
      expect(sandbox.preemptCalls).toHaveLength(1);
      expect(sandbox.preemptCalls[0]).toMatchObject({
        marker: attemptMarker(OLD_ATTEMPT),
        attemptId: OLD_ATTEMPT,
      });
      expect(queueSendsAtPreempt).toBe(2);
      expect(taskOf(ctx, `drain:${OLD_ATTEMPT}`)).toBeUndefined();
      expect(taskOf(ctx, `watchdog:${OLD_ATTEMPT}`)).toBeUndefined();
      expect(taskOf(ctx, `progress:${OLD_ATTEMPT}`)).toBeUndefined();
      expect(workflowEvents).toEqual([
        {
          id: OLD_ATTEMPT,
          type: "runner-settled",
          payload: {
            outcome: "preempted",
            reason: "generation",
            supersededBy: { generation: 2, headSha: NEW_SHA },
          } satisfies RunnerSettledEvent,
        },
      ]);
      expect(await coordinator.preemptionState({ attemptId: OLD_ATTEMPT, generation: 1 })).toEqual({
        reason: "generation",
        supersededBy: { generation: 2, headSha: NEW_SHA },
      });

      const failure = db.raw
        .query("SELECT target_id, installation_id, owner, repo, pr_number, head_sha, error_code, error FROM review_failures WHERE id = ?")
        .get(OLD_ATTEMPT);
      expect(failure).toEqual({
        target_id: oldPayload.targetId,
        installation_id: oldPayload.installation_id,
        owner: oldPayload.owner,
        repo: oldPayload.repo,
        pr_number: oldPayload.pr_number,
        head_sha: OLD_SHA,
        error_code: "review.superseded.preempted",
        error: "preempted: exec-kill",
      });
      expect(
        db.raw.query("SELECT target_id, workspace_id FROM review_token_usage WHERE attempt_id = ?").all(OLD_ATTEMPT),
      ).toEqual([{ target_id: oldPayload.targetId, workspace_id: "workspace-old" }]);
    });
  });

  test("preempt arms a drain task at +15s when the old attempt is not preempted", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      await activateAttempt(db, OLD_ATTEMPT, BASE);
      const sandbox = makeSandboxDouble({ preempt: async () => ({ kind: "not-running" }) });
      const { coordinator, ctx, queueSends } = await makeCoordinator({
        db,
        overrides: { ...noProgress, getSandbox: async () => sandbox.sandbox },
      });
      const oldPayload = makePayload({ head_sha: OLD_SHA });
      const newPayload = makePayload({ head_sha: NEW_SHA });

      await coordinator.ingestPush({ payload: oldPayload, kind: "push", receivedAtMs: BASE });
      await coordinator.alarm();
      await coordinator.runnerLaunched({
        attemptId: OLD_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: oldPayload,
        usageWorkspaceId: "workspace-old",
      });
      await coordinator.ingestPush({ payload: newPayload, kind: "push", receivedAtMs: BASE + 1_000 });
      clock.now = BASE + 9_000;
      await coordinator.alarm();
      await coordinator.alarm();

      expect(sandbox.preemptCalls).toHaveLength(1);
      const drain = taskOf(ctx, `drain:${OLD_ATTEMPT}`);
      expect(drain?.due_ms).toBe(BASE + 9_000 + 15_000);
      expect(drain?.payload).toEqual({
        attemptId: OLD_ATTEMPT,
        generation: 1,
        payload: oldPayload,
        usageWorkspaceId: "workspace-old",
        tries: 1,
        reason: "generation",
      });
      expect(db.raw.query("SELECT COUNT(*) AS n FROM review_failures WHERE id = ?").get(OLD_ATTEMPT)).toEqual({ n: 0 });
      expect(queueSends.map((message) => message.generation)).toEqual([1, 2]);
    });
  });

  test("watchdog arms a watchdog preempt when a running runner's last output is older than the heartbeat timeout", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      await activateAttempt(db, WATCH_ATTEMPT, BASE);
      const sandbox = makeSandboxDouble({ observe: async () => observation("running", BASE - 1_000) });
      const { coordinator, ctx } = await makeCoordinator({
        db,
        overrides: { ...noProgress, getSandbox: async () => sandbox.sandbox },
      });
      const payload = makePayload({ head_sha: OLD_SHA });
      await coordinator.runnerLaunched({
        attemptId: WATCH_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload,
        usageWorkspaceId: "default",
      });

      clock.now = BASE + 120_000;
      await coordinator.alarm();
      expect(sandbox.observeCalls[0]).toEqual({
        marker: attemptMarker(WATCH_ATTEMPT),
        attemptId: WATCH_ATTEMPT,
        deadlineEpochMs: BASE + 130_000,
      });
      expect(taskOf(ctx, `preempt:${WATCH_ATTEMPT}`)).toEqual({
        due_ms: BASE + 120_000,
        payload: {
          attemptId: WATCH_ATTEMPT,
          generation: 1,
          payload,
          usageWorkspaceId: "default",
          reason: "watchdog",
        },
      });
      expect(taskOf(ctx, `watchdog:${WATCH_ATTEMPT}`)).toBeUndefined();
      const state = ctx.store.get("state") as { active: { preemptedAtMs: number | null } };
      expect(state.active.preemptedAtMs).toBeNull();
    });
  });

  test("watchdog re-arms one period later when the runner has fresh output", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      await activateAttempt(db, WATCH_ATTEMPT, BASE);
      const sandbox = makeSandboxDouble({ observe: async () => observation("running", BASE + 110_000) });
      const { coordinator, ctx } = await makeCoordinator({
        db,
        overrides: { ...noProgress, getSandbox: async () => sandbox.sandbox },
      });
      await coordinator.runnerLaunched({
        attemptId: WATCH_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: makePayload({ head_sha: OLD_SHA }),
        usageWorkspaceId: "default",
      });

      clock.now = BASE + 120_000;
      await coordinator.alarm();
      expect(taskOf(ctx, `preempt:${WATCH_ATTEMPT}`)).toBeUndefined();
      expect(taskOf(ctx, `watchdog:${WATCH_ATTEMPT}`)?.due_ms).toBe(BASE + 240_000);
      const state = ctx.store.get("state") as { active: { lastOutputAtMs: number | null } };
      expect(state.active.lastOutputAtMs).toBe(BASE + 110_000);
    });
  });

  test("watchdog re-sends runner-settled when the observed process exited, and swallows a send failure", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      await activateAttempt(db, WATCH_ATTEMPT, BASE);
      const sandbox = makeSandboxDouble({ observe: async () => observation("exited") });
      const { coordinator, ctx, workflowEvents } = await makeCoordinator({
        db,
        overrides: { ...noProgress, getSandbox: async () => sandbox.sandbox },
      });
      await coordinator.runnerLaunched({
        attemptId: WATCH_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: makePayload({ head_sha: OLD_SHA }),
        usageWorkspaceId: "default",
      });

      clock.now = BASE + 120_000;
      await coordinator.alarm();
      expect(workflowEvents).toEqual([
        {
          id: WATCH_ATTEMPT,
          type: "runner-settled",
          payload: { outcome: "settled", source: "watchdog" } satisfies RunnerSettledEvent,
        },
      ]);
      expect(taskOf(ctx, `watchdog:${WATCH_ATTEMPT}`)?.due_ms).toBe(BASE + 240_000);

      const failing = await makeCoordinator({
        db,
        overrides: { ...noProgress, getSandbox: async () => sandbox.sandbox },
        workflowSendError: new Error("instance finished"),
      });
      await failing.coordinator.runnerLaunched({
        attemptId: WATCH_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: makePayload({ head_sha: OLD_SHA }),
        usageWorkspaceId: "default",
      });
      await failing.coordinator.alarm();
      expect(taskOf(failing.ctx, `watchdog:${WATCH_ATTEMPT}`)?.due_ms).toBe(BASE + 240_000);
    });
  });

  test("watchdog re-arms on unavailable and never preempts when lastOutputAtMs is null", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      await activateAttempt(db, WATCH_ATTEMPT, BASE);
      const unavailableSandbox = makeSandboxDouble({ observe: async () => observation("unavailable") });
      const unavailable = await makeCoordinator({
        db,
        overrides: { ...noProgress, getSandbox: async () => unavailableSandbox.sandbox },
      });
      await unavailable.coordinator.runnerLaunched({
        attemptId: WATCH_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: makePayload({ head_sha: OLD_SHA }),
        usageWorkspaceId: "default",
      });
      clock.now = BASE + 120_000;
      await unavailable.coordinator.alarm();
      expect(unavailable.workflowEvents).toHaveLength(0);
      expect(taskOf(unavailable.ctx, `preempt:${WATCH_ATTEMPT}`)).toBeUndefined();
      expect(taskOf(unavailable.ctx, `watchdog:${WATCH_ATTEMPT}`)?.due_ms).toBe(BASE + 240_000);

      const nullSandbox = makeSandboxDouble({ observe: async () => observation("running", null) });
      const nullOutput = await makeCoordinator({
        db,
        overrides: { ...noProgress, getSandbox: async () => nullSandbox.sandbox },
      });
      await nullOutput.coordinator.runnerLaunched({
        attemptId: WATCH_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: makePayload({ head_sha: OLD_SHA }),
        usageWorkspaceId: "default",
      });
      await nullOutput.coordinator.alarm();
      expect(taskOf(nullOutput.ctx, `preempt:${WATCH_ATTEMPT}`)).toBeUndefined();
      expect(taskOf(nullOutput.ctx, `watchdog:${WATCH_ATTEMPT}`)?.due_ms).toBe(BASE + 240_000);
      const state = nullOutput.ctx.store.get("state") as { active: { lastOutputAtMs: number | null } };
      expect(state.active.lastOutputAtMs).toBeNull();
    });
  });

  test("progress patches at most once per review.check.progress_interval_ms with sha7 and elapsed time", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      const calls: Array<Parameters<NonNullable<NonNullable<CoordinatorOverrides["checks"]>["markProgress"]>>[0]> = [];
      const { coordinator, ctx } = await makeCoordinator({
        db,
        overrides: {
          checks: {
            markProgress: async (input) => {
              calls.push(input);
              return true;
            },
          },
        },
      });
      const payload = makePayload({ head_sha: SHA, attachDeliveryId: "delivery-progress" });
      await coordinator.runnerLaunched({
        attemptId: WATCH_ATTEMPT,
        generation: 1,
        headSha: SHA,
        startedAtMs: BASE,
        payload,
        usageWorkspaceId: "default",
      });
      expect(taskOf(ctx, `progress:${WATCH_ATTEMPT}`)?.due_ms).toBe(BASE + 45_000);

      clock.now = BASE + 45_000;
      await coordinator.alarm();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        scope: {
          appId: TEST_APP_ID,
          installationId: TEST_INSTALLATION_ID,
          owner: TEST_OWNER,
          repo: TEST_REPO,
          prNumber: TEST_PR_NUMBER,
        },
        headSha: SHA,
        attachDeliveryId: "delivery-progress",
      });
      expect(calls[0]!.summary).toContain("0123456");
      expect(calls[0]!.summary).toContain("0m 45s elapsed");
      expect(calls[0]!.updateBudgetMs).toBeGreaterThan(0);
      expect(taskOf(ctx, `progress:${WATCH_ATTEMPT}`)?.due_ms).toBe(BASE + 90_000);

      // A second progress alarm inside the interval must not call markProgress again.
      await ctx.ctx.storage.put(`task:progress:${WATCH_ATTEMPT}`, { due_ms: BASE + 50_000 });
      clock.now = BASE + 50_000;
      await coordinator.alarm();
      expect(calls).toHaveLength(1);
      expect(taskOf(ctx, `progress:${WATCH_ATTEMPT}`)?.due_ms).toBe(BASE + 95_000);
    });
  });

  test("progress resolves the App commenter in a Coordinator isolate and reaches the Checks adapter", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      const deliveryId = "delivery-progress-wired";
      const payload = makePayload({ head_sha: SHA, attachDeliveryId: deliveryId });
      const claimed = await claimAttempt(db, {
        scope: {
          appId: TEST_APP_ID,
          installationId: TEST_INSTALLATION_ID,
          owner: TEST_OWNER,
          repo: TEST_REPO,
          prNumber: TEST_PR_NUMBER,
        },
        githubAppId: 424242,
        headSha: SHA,
        triggeredBy: "pull_request",
        action: "opened",
        holder: "consumer:x",
        nowMs: BASE,
        executionDeadlineMs: BASE + 900_000,
        attachDeliveryId: deliveryId,
      });
      if (claimed.kind !== "claimed") throw new Error(`fixture: expected claimed, got ${claimed.kind}`);
      expect(
        await setCheckCreateState(db as never, claimed.attempt.identity.attemptId, claimed.lease, "sending", undefined, BASE),
      ).toBe(true);
      expect(
        await attachCheckRunId(db as never, claimed.attempt.identity.attemptId, claimed.lease, 4242, BASE),
      ).toBe(true);
      const progress: Array<{ summary?: string }> = [];
      const { coordinator } = await makeCoordinator({
        db,
        overrides: {
          createAppCommenter: () =>
            ({
              checks: {
                markInProgress: async (input: { summary?: string }) => {
                  progress.push(input);
                  return { kind: "settled" as const, promoted: true };
                },
              },
            }) as never,
        },
      });
      await coordinator.runnerLaunched({
        attemptId: WATCH_ATTEMPT,
        generation: 1,
        headSha: SHA,
        startedAtMs: BASE,
        payload,
        usageWorkspaceId: "default",
      });

      clock.now = BASE + 45_000;
      await coordinator.alarm();

      expect(progress).toHaveLength(1);
      expect(progress[0]!.summary).toContain("0m 45s elapsed");
    });
  });

  test("explicit intent resolves the live head inside the alarm, fires with zero debounce, and preempts even when the head is unchanged", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      setRuntimeSetting(db, MULTI_PUSH_STRATEGY_KEY, "coalesce_wait");
      setRuntimeSetting(db, RAPID_PUSH_DEBOUNCE_KEY, 8_000);
      await activateAttempt(db, OLD_ATTEMPT, BASE);
      const selectCalls: Array<{ targetId: string; owner: string; repo: string; prNumber: number }> = [];
      const liveHead = { headSha: OLD_SHA, headAt: "2026-12-15T00:00:00.000Z" };
      const sandbox = makeSandboxDouble({ preempt: async () => ({ kind: "not-running" }) });
      const { coordinator, ctx, queueSends } = await makeCoordinator({
        db,
        overrides: {
          ...noProgress,
          getSandbox: async () => sandbox.sandbox,
          selectPrHead: async (input) => {
            selectCalls.push(input);
            return liveHead;
          },
        },
      });
      const oldPayload = makePayload({ head_sha: OLD_SHA });

      // First push (gen 1) has no active attempt, so it fires immediately.
      await coordinator.ingestPush({ payload: oldPayload, kind: "push", receivedAtMs: BASE });
      await coordinator.alarm();
      expect(queueSends).toEqual([{ ...oldPayload, generation: 1 }]);
      await coordinator.runnerLaunched({
        attemptId: OLD_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: oldPayload,
        usageWorkspaceId: "default",
      });

      const explicitPayload = makePayload({
        head_sha: NEW_SHA,
        triggered_by: "issue_comment",
        action: "created",
        comment_id: 77,
      });
      const receivedAtMs = BASE + 2_000;
      clock.now = receivedAtMs;
      const reply = await coordinator.ingestPush({ payload: explicitPayload, kind: "explicit", receivedAtMs });
      expect(reply).toEqual({ generation: 2, preempting: true });
      expect(selectCalls).toHaveLength(0);
      expect(queueSends).toHaveLength(1);

      await coordinator.alarm();
      expect(selectCalls).toEqual([
        { targetId: explicitPayload.targetId, owner: explicitPayload.owner, repo: explicitPayload.repo, prNumber: explicitPayload.pr_number },
      ]);
      expect(queueSends).toHaveLength(2);
      expect(queueSends[1]).toEqual({
        ...explicitPayload,
        head_sha: OLD_SHA,
        head_at: liveHead.headAt,
        generation: 2,
      });
      expect(taskOf(ctx, `preempt:${OLD_ATTEMPT}`)).toEqual({
        due_ms: receivedAtMs,
        payload: {
          attemptId: OLD_ATTEMPT,
          generation: 1,
          payload: oldPayload,
          usageWorkspaceId: "default",
          reason: "generation",
        },
      });

      await coordinator.alarm();
      expect(sandbox.preemptCalls).toHaveLength(1);
      expect(sandbox.preemptCalls[0]?.attemptId).toBe(OLD_ATTEMPT);
    });
  });

  test("explicit intent fires with zero debounce and sends the live head when idle", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      const liveHead = { headSha: NEW_SHA, headAt: "2026-12-15T01:02:03.000Z" };
      let selectCalls = 0;
      const { coordinator, queueSends } = await makeCoordinator({
        db,
        overrides: {
          ...noProgress,
          selectPrHead: async () => {
            selectCalls += 1;
            return liveHead;
          },
        },
      });
      const payload = makePayload({ head_sha: OLD_SHA, triggered_by: "check_run", action: "rerequested" });
      expect(await coordinator.ingestPush({ payload, kind: "explicit", receivedAtMs: BASE })).toEqual({
        generation: 1,
        preempting: false,
      });
      expect(selectCalls).toBe(0);
      expect(queueSends).toHaveLength(0);

      await coordinator.alarm();
      expect(selectCalls).toBe(1);
      expect(queueSends).toEqual([
        { ...payload, head_sha: NEW_SHA, head_at: liveHead.headAt, generation: 1 },
      ]);
    });
  });

  test("progress GitHub PATCH paused does not overwrite a concurrent ingestPush generation", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      const started = deferredSignal();
      const release = deferredSignal();
      const { coordinator, ctx, queueSends } = await makeCoordinator({
        db,
        overrides: {
          checks: {
            markProgress: async () => {
              started.resolve();
              await release.promise;
              return true;
            },
          },
        },
      });
      const oldPayload = makePayload({ head_sha: OLD_SHA, attachDeliveryId: "delivery-progress-old" });
      const newPayload = makePayload({ head_sha: NEW_SHA, attachDeliveryId: "delivery-progress-new" });
      await coordinator.ingestPush({ payload: oldPayload, kind: "push", receivedAtMs: BASE });
      await coordinator.alarm();
      await coordinator.runnerLaunched({
        attemptId: WATCH_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: oldPayload,
        usageWorkspaceId: "default",
      });

      clock.now = BASE + 45_000;
      const alarm = coordinator.alarm();
      await started.promise;
      expect(await coordinator.ingestPush({ payload: newPayload, kind: "push", receivedAtMs: clock.now })).toEqual({
        generation: 2,
        preempting: true,
      });
      release.resolve();
      await alarm;

      const state = ctx.store.get("state") as {
        generation: number;
        latest: { generation: number; enqueued: boolean; payload: ReviewJobPayload };
        active: { attemptId: string } | null;
        lastCheckPatchMs: number;
      };
      expect(state.generation).toBe(2);
      expect(state.latest).toMatchObject({ generation: 2, enqueued: false });
      expect(state.latest.payload.head_sha).toBe(NEW_SHA);
      expect(state.active?.attemptId).toBe(WATCH_ATTEMPT);
      expect(state.lastCheckPatchMs).toBe(BASE + 45_000);
      expect(taskOf(ctx, `progress:${WATCH_ATTEMPT}`)?.due_ms).toBe(BASE + 90_000);
      expect(taskOf(ctx, "debounce")?.due_ms).toBe(BASE + 45_000);

      clock.now = BASE + 53_000;
      await coordinator.alarm();
      expect(queueSends.map((message) => message.generation)).toEqual([1, 2]);
      expect(queueSends[1]).toEqual({ ...newPayload, generation: 2 });
      const after = ctx.store.get("state") as { latest: { generation: number; enqueued: boolean } };
      expect(after.latest).toMatchObject({ generation: 2, enqueued: true });
    });
  });

  test("watchdog observeProcess paused does not overwrite a concurrent ingestPush generation", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      await activateAttempt(db, WATCH_ATTEMPT, BASE);
      const started = deferredSignal();
      const release = deferredSignal();
      const sandbox = makeSandboxDouble({
        observe: async () => {
          started.resolve();
          await release.promise;
          return observation("running", BASE + 110_000);
        },
      });
      const { coordinator, ctx, queueSends } = await makeCoordinator({
        db,
        overrides: { ...noProgress, getSandbox: async () => sandbox.sandbox },
      });
      const oldPayload = makePayload({ head_sha: OLD_SHA });
      const newPayload = makePayload({ head_sha: NEW_SHA });
      await coordinator.ingestPush({ payload: oldPayload, kind: "push", receivedAtMs: BASE });
      await coordinator.alarm();
      await coordinator.runnerLaunched({
        attemptId: WATCH_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: oldPayload,
        usageWorkspaceId: "default",
      });

      clock.now = BASE + 120_000;
      const alarm = coordinator.alarm();
      await started.promise;
      expect(await coordinator.ingestPush({ payload: newPayload, kind: "push", receivedAtMs: clock.now })).toEqual({
        generation: 2,
        preempting: true,
      });
      release.resolve();
      await alarm;

      const state = ctx.store.get("state") as {
        generation: number;
        latest: { generation: number; enqueued: boolean; payload: ReviewJobPayload };
        active: { attemptId: string; lastOutputAtMs: number | null } | null;
      };
      expect(state.generation).toBe(2);
      expect(state.latest).toMatchObject({ generation: 2, enqueued: false });
      expect(state.latest.payload.head_sha).toBe(NEW_SHA);
      expect(state.active).toMatchObject({ attemptId: WATCH_ATTEMPT, lastOutputAtMs: BASE + 110_000 });
      expect(taskOf(ctx, `watchdog:${WATCH_ATTEMPT}`)?.due_ms).toBe(BASE + 240_000);
      expect(taskOf(ctx, "debounce")?.due_ms).toBe(BASE + 120_000);

      clock.now = BASE + 128_000;
      await coordinator.alarm();
      expect(queueSends.map((message) => message.generation)).toEqual([1, 2]);
      expect(queueSends[1]).toEqual({ ...newPayload, generation: 2 });
      const after = ctx.store.get("state") as { latest: { generation: number; enqueued: boolean } };
      expect(after.latest).toMatchObject({ generation: 2, enqueued: true });
    });
  });

  test("fire REVIEW_QUEUE.send paused does not mark a newer generation enqueued or clear its debounce", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      const started = deferredSignal();
      const release = deferredSignal();
      let sends = 0;
      const { coordinator, ctx, queueSends } = await makeCoordinator({
        db,
        queueSend: async () => {
          sends += 1;
          if (sends === 1) {
            started.resolve();
            await release.promise;
          }
        },
      });
      const oldPayload = makePayload({ head_sha: OLD_SHA });
      const newPayload = makePayload({ head_sha: NEW_SHA });
      await coordinator.ingestPush({ payload: oldPayload, kind: "push", receivedAtMs: BASE });

      const alarm = coordinator.alarm();
      await started.promise;
      expect(await coordinator.ingestPush({ payload: newPayload, kind: "push", receivedAtMs: BASE + 1_000 })).toEqual({
        generation: 2,
        preempting: false,
      });
      release.resolve();
      await alarm;

      expect(queueSends).toEqual([{ ...oldPayload, generation: 1 }]);
      const state = ctx.store.get("state") as {
        generation: number;
        latest: { generation: number; enqueued: boolean; payload: ReviewJobPayload };
      };
      expect(state.generation).toBe(2);
      expect(state.latest).toMatchObject({ generation: 2, enqueued: false });
      expect(state.latest.payload.head_sha).toBe(NEW_SHA);
      expect(taskOf(ctx, "debounce")?.due_ms).toBe(BASE + 1_000);

      clock.now = BASE + 1_000;
      await coordinator.alarm();
      expect(queueSends.map((message) => message.generation)).toEqual([1, 2]);
      expect(queueSends[1]).toEqual({ ...newPayload, generation: 2 });
      const after = ctx.store.get("state") as { latest: { generation: number; enqueued: boolean } };
      expect(after.latest).toMatchObject({ generation: 2, enqueued: true });
    });
  });

  test("runnerLaunched D1 reads paused refuses to install a stale generation and keeps the newer push", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      const entered = deferredSignal();
      const release = deferredSignal();
      let gated = false;
      const pausedDb = {
        prepare(sql: string) {
          const stmt = db.prepare(sql);
          return {
            bind(...args: unknown[]) {
              const bound = stmt.bind(...args) as Record<PropertyKey, unknown>;
              return new Proxy(bound, {
                get(target, prop) {
                  const value = (target as Record<PropertyKey, unknown>)[prop];
                  if (typeof value !== "function") return value;
                  if (prop === "first") {
                    return async (...firstArgs: unknown[]) => {
                      if (!gated) {
                        gated = true;
                        entered.resolve();
                      }
                      await release.promise;
                      return value.apply(target, firstArgs);
                    };
                  }
                  return value.bind(target);
                },
              });
            },
          };
        },
        batch: (...args: unknown[]) =>
          (db as unknown as { batch: (...a: unknown[]) => Promise<unknown> }).batch(...args),
      };
      const { coordinator, ctx, queueSends } = await makeCoordinator({ db, dbDouble: pausedDb });
      const oldPayload = makePayload({ head_sha: OLD_SHA });
      const newPayload = makePayload({ head_sha: NEW_SHA });
      await coordinator.ingestPush({ payload: oldPayload, kind: "push", receivedAtMs: BASE });

      const launched = coordinator.runnerLaunched({
        attemptId: WATCH_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: oldPayload,
        usageWorkspaceId: "default",
      });
      await entered.promise;
      expect(await coordinator.ingestPush({ payload: newPayload, kind: "push", receivedAtMs: BASE + 1_000 })).toEqual({
        generation: 2,
        preempting: false,
      });
      release.resolve();
      await launched;

      const state = ctx.store.get("state") as {
        generation: number;
        latest: { generation: number; enqueued: boolean; payload: ReviewJobPayload };
        active: unknown;
      };
      expect(state.generation).toBe(2);
      expect(state.latest).toMatchObject({ generation: 2, enqueued: false });
      expect(state.latest.payload.head_sha).toBe(NEW_SHA);
      expect(state.active).toBeNull();
      expect(taskOf(ctx, `watchdog:${WATCH_ATTEMPT}`)).toBeUndefined();
      expect(taskOf(ctx, `progress:${WATCH_ATTEMPT}`)).toBeUndefined();
      expect(taskOf(ctx, "debounce")?.due_ms).toBe(BASE + 1_000);

      clock.now = BASE + 1_000;
      await coordinator.alarm();
      expect(queueSends).toEqual([{ ...newPayload, generation: 2 }]);
      const after = ctx.store.get("state") as { latest: { generation: number; enqueued: boolean } };
      expect(after.latest).toMatchObject({ generation: 2, enqueued: true });
    });
  });

  test("preempt computes supersededBy from fresh state after the preempt call returns", async () => {
    await withFrozenClock(async (clock) => {
      clock.now = BASE;
      const db = await createSeededTestD1();
      await activateAttempt(db, OLD_ATTEMPT, BASE);
      const started = deferredSignal();
      const release = deferredSignal();
      const sandbox = makeSandboxDouble({
        preempt: async () => {
          started.resolve();
          await release.promise;
          return { kind: "not-running" };
        },
      });
      const { coordinator, ctx, queueSends, workflowEvents } = await makeCoordinator({
        db,
        overrides: { ...noProgress, getSandbox: async () => sandbox.sandbox },
      });
      const oldPayload = makePayload({ head_sha: OLD_SHA });
      const newPayload = makePayload({ head_sha: NEW_SHA });
      const thirdSha = "3333333333333333333333333333333333333333";
      const thirdPayload = makePayload({ head_sha: thirdSha });
      await coordinator.ingestPush({ payload: oldPayload, kind: "push", receivedAtMs: BASE });
      await coordinator.alarm();
      await coordinator.runnerLaunched({
        attemptId: OLD_ATTEMPT,
        generation: 1,
        headSha: OLD_SHA,
        startedAtMs: BASE,
        payload: oldPayload,
        usageWorkspaceId: "workspace-old",
      });
      await coordinator.ingestPush({ payload: newPayload, kind: "push", receivedAtMs: BASE + 1_000 });
      clock.now = BASE + 9_000;
      await coordinator.alarm();
      expect(queueSends.map((message) => message.generation)).toEqual([1, 2]);

      const alarm = coordinator.alarm();
      await started.promise;
      clock.now = BASE + 9_500;
      expect(await coordinator.ingestPush({ payload: thirdPayload, kind: "push", receivedAtMs: clock.now })).toEqual({
        generation: 3,
        preempting: true,
      });
      release.resolve();
      await alarm;

      expect(workflowEvents.at(-1)).toEqual({
        id: OLD_ATTEMPT,
        type: "runner-settled",
        payload: {
          outcome: "preempted",
          reason: "generation",
          supersededBy: { generation: 3, headSha: thirdSha },
        } satisfies RunnerSettledEvent,
      });
      const state = ctx.store.get("state") as {
        generation: number;
        latest: { generation: number; enqueued: boolean; payload: ReviewJobPayload };
      };
      expect(state.generation).toBe(3);
      expect(state.latest).toMatchObject({ generation: 3, enqueued: false });
      expect(state.latest.payload.head_sha).toBe(thirdSha);
      expect(taskOf(ctx, "debounce")?.due_ms).toBe(BASE + 9_500);
    });
  });
});
