import { describe, expect, mock, test, type Mock } from "bun:test";
import type { D1Database, KVNamespace, Queue } from "@cloudflare/workers-types";
import { idemKey, manualRerunIdemKey } from "../../src/contracts/idem";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import {
  claimManualRerun,
  findReviewRerunClaim,
} from "../../src/store/review-rerun-claims";
import {
  handleReviewJob,
  type DeliveryRefusal,
  type HandlerDeps,
  type HandlerLog,
} from "../../src/worker/handlers";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";

const APP_ID = "11111111-2222-3333-4444-555555555555";
const TARGET_ID = "66666666-7777-8888-9999-aaaaaaaaaaaa";
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const RERUN_ID = "req-1";

function seedDb(): TestD1 {
  const db = createMigratedTestD1();
  seedBot(db, APP_ID, 1001);
  seedTarget(db, APP_ID, { id: TARGET_ID });
  return db;
}

function manualPayload(overrides: Partial<ReviewJobPayload> = {}): ReviewJobPayload {
  return {
    installation_id: 12345,
    owner: "acme",
    repo: "widgets",
    pr_number: 42,
    head_sha: HEAD_SHA,
    action: "created",
    triggered_by: "manual_rerun",
    rerun_request_id: RERUN_ID,
    botRef: { appId: APP_ID, botId: APP_ID },
    targetId: TARGET_ID,
    ...overrides,
  };
}

function makeKvStub() {
  const store = new Map<string, string>();
  const get = mock(async (key: string) => store.get(key) ?? null);
  const put = mock(async (key: string, value: string) => {
    store.set(key, value);
  });
  const kv = {
    get,
    put,
    list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
    getWithMetadata: async () => ({ value: null, metadata: null, cacheStatus: null }),
    delete: async () => {},
  } as unknown as KVNamespace & {
    get: Mock<(key: string) => Promise<string | null>>;
    put: Mock<(key: string, value: string) => Promise<void>>;
  };
  return { kv, store };
}

function makeQueueStub(onSend?: () => void) {
  const sent: ReviewJobPayload[] = [];
  const send = mock(async (message: ReviewJobPayload) => {
    onSend?.();
    sent.push(message);
  });
  const queue = {
    send,
    metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }),
    sendBatch: async () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }),
  } as unknown as Queue<ReviewJobPayload> & { send: Mock<(message: ReviewJobPayload) => Promise<void>> };
  return { queue, sent };
}

function makeLog(): HandlerLog & {
  info: Mock<(fields: unknown, msg?: string) => void>;
  warn: Mock<(fields: unknown, msg?: string) => void>;
} {
  return {
    info: mock((_fields: unknown, _msg?: string) => {}),
    warn: mock((_fields: unknown, _msg?: string) => {}),
  } as HandlerLog & {
    info: Mock<(fields: unknown, msg?: string) => void>;
    warn: Mock<(fields: unknown, msg?: string) => void>;
  };
}

function handlerEnv(
  db: TestD1,
  kv: KVNamespace,
  queue: Queue<ReviewJobPayload>,
): HandlerDeps["env"] {
  return {
    IDEMPOTENCY_KV: kv,
    REVIEW_QUEUE: queue,
    DB: db as unknown as D1Database,
  };
}

function claimCount(db: TestD1): number {
  return (db.raw.query("SELECT COUNT(*) AS n FROM review_rerun_claims").get() as { n: number }).n;
}

function manualKey(): string {
  return manualRerunIdemKey(
    { installation_id: 12345, owner: "acme", repo: "widgets", pr_number: 42, head_sha: HEAD_SHA },
    RERUN_ID,
  );
}

describe("handleReviewJob — manual rerun pre-enqueue claim", () => {
  test("takes the atomic claim BEFORE the queue send and writes the manual KV key", async () => {
    const db = seedDb();
    const { kv, store } = makeKvStub();
    let rowsDuringSend: Array<Record<string, unknown>> = [];
    const { queue } = makeQueueStub(() => {
      rowsDuringSend = db.raw
        .query("SELECT id, state, requested_by, head_sha, workspace_id FROM review_rerun_claims")
        .all() as Array<Record<string, unknown>>;
    });
    const log = makeLog();

    const outcome = await handleReviewJob(manualPayload(), {
      env: handlerEnv(db, kv, queue),
      log,
    });

    expect(outcome.kind).toBe("enqueued");
    expect(rowsDuringSend).toEqual([
      {
        id: RERUN_ID,
        state: "active",
        requested_by: "manual_rerun",
        head_sha: HEAD_SHA,
        workspace_id: "default",
      },
    ]);
    expect(queue.send).toHaveBeenCalledTimes(1);
    expect(store.get(manualKey())).toBe("1");
  });

  test("manualRerunRequestedBy overrides the default requester", async () => {
    const db = seedDb();
    const { kv } = makeKvStub();
    const { queue } = makeQueueStub();
    const log = makeLog();

    await handleReviewJob(manualPayload(), {
      env: handlerEnv(db, kv, queue),
      log,
      manualRerunRequestedBy: "user-42",
    });

    expect((await findReviewRerunClaim(db, RERUN_ID))?.requestedBy).toBe("user-42");
  });

  test("a held head returns already_running with zero send and zero KV claim", async () => {
    const db = seedDb();
    const { kv, store } = makeKvStub();
    const { queue } = makeQueueStub();
    const log = makeLog();
    expect(
      await claimManualRerun(db, {
        id: "other-claim",
        appId: APP_ID,
        targetId: TARGET_ID,
        workspaceId: "default",
        installationId: 12345,
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: HEAD_SHA,
        requestedBy: "other",
        nowMs: Date.now(),
        claimTtlMs: 60_000,
      }),
    ).toEqual({ kind: "claimed", id: "other-claim" });

    const outcome = await handleReviewJob(manualPayload(), {
      env: handlerEnv(db, kv, queue),
      log,
    });

    expect(outcome).toEqual({ kind: "already_running" });
    expect(queue.send).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
    expect(claimCount(db)).toBe(1);
    expect(await findReviewRerunClaim(db, RERUN_ID)).toBeNull();
  });

  test("send failure deletes the unenqueued claim and still rethrows", async () => {
    const db = seedDb();
    const { kv, store } = makeKvStub();
    const queue = {
      send: mock(async () => {
        throw new Error("queue down");
      }),
    } as unknown as Queue<ReviewJobPayload>;
    const log = makeLog();

    await expect(
      handleReviewJob(manualPayload(), { env: handlerEnv(db, kv, queue), log }),
    ).rejects.toThrow("queue down");

    expect(claimCount(db)).toBe(0);
    expect(store.size).toBe(0);
  });

  test("a claim-delete fault on send failure logs a warn and still rethrows the send error", async () => {
    const db = seedDb();
    const { kv } = makeKvStub();
    const queue = {
      send: mock(async () => {
        throw new Error("queue down");
      }),
    } as unknown as Queue<ReviewJobPayload>;
    const failingDelete = {
      prepare: (query: string) => {
        if (query.includes("DELETE FROM review_rerun_claims")) {
          throw new Error("delete fault");
        }
        return db.prepare(query);
      },
      batch: db.batch.bind(db),
    } as unknown as D1Database;
    const log = makeLog();

    await expect(
      handleReviewJob(manualPayload(), {
        env: { IDEMPOTENCY_KV: kv, REVIEW_QUEUE: queue, DB: failingDelete },
        log,
      }),
    ).rejects.toThrow("queue down");

    expect(
      log.warn.mock.calls.some(([, msg]) => String(msg).includes("manual rerun claim release failed")),
    ).toBe(true);
  });

  test("redelivery of the same rerun_request_id hits KV idempotency and skips without re-claiming", async () => {
    const db = seedDb();
    const { kv, store } = makeKvStub();
    const { queue } = makeQueueStub();
    const log = makeLog();
    const deps: HandlerDeps = { env: handlerEnv(db, kv, queue), log };

    const first = await handleReviewJob(manualPayload(), deps);
    const second = await handleReviewJob(manualPayload(), deps);

    expect(first.kind).toBe("enqueued");
    expect(second).toEqual({ kind: "skipped", reason: "idempotency hit" });
    expect(queue.send).toHaveBeenCalledTimes(1);
    expect(claimCount(db)).toBe(1);
    expect(store.get(manualKey())).toBe("1");
    expect(store.has(idemKey({
      installation_id: 12345,
      owner: "acme",
      repo: "widgets",
      pr_number: 42,
      head_sha: HEAD_SHA,
    }))).toBe(false);
  });

  test("policy, quota and entitlement refusals cannot be bypassed and take no claim", async () => {
    const refusals: DeliveryRefusal[] = [
      { kind: "quota-plan" },
      { kind: "quota-exhausted", limit: 100, used: 100, cost: 10 },
      { kind: "quota-bot", botId: APP_ID },
      { kind: "no-review-bot" },
      { kind: "entitlement-unreadable" },
      { kind: "shared-bot-not-included", planId: "free" },
    ];
    for (const refusal of refusals) {
      const db = seedDb();
      const { kv, store } = makeKvStub();
      const { queue } = makeQueueStub();
      const log = makeLog();

      const outcome = await handleReviewJob(
        manualPayload(),
        { env: handlerEnv(db, kv, queue), log },
        refusal,
      );

      expect(outcome.kind).toBe("skipped");
      expect(queue.send).not.toHaveBeenCalled();
      expect(store.size).toBe(0);
      expect(claimCount(db)).toBe(0);
    }
  });

  test("an unreadable target returns retry with no claim, no send and no KV write", async () => {
    const db = seedDb();
    const { kv, store } = makeKvStub();
    const { queue } = makeQueueStub();
    const log = makeLog();

    const outcome = await handleReviewJob(
      manualPayload({ targetId: "missing-target" }),
      { env: handlerEnv(db, kv, queue), log },
    );

    expect(outcome).toEqual({ kind: "retry", reason: "manual rerun target unreadable" });
    expect(queue.send).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
    expect(claimCount(db)).toBe(0);
  });

  test("a target read fault returns retry with no claim and no send", async () => {
    const db = seedDb();
    const { kv } = makeKvStub();
    const { queue } = makeQueueStub();
    const failingRead = {
      prepare: (query: string) => {
        if (query.includes("FROM review_targets")) {
          throw new Error("target read fault");
        }
        return db.prepare(query);
      },
      batch: db.batch.bind(db),
    } as unknown as D1Database;
    const log = makeLog();

    const outcome = await handleReviewJob(manualPayload(), {
      env: { IDEMPOTENCY_KV: kv, REVIEW_QUEUE: queue, DB: failingRead },
      log,
    });

    expect(outcome).toEqual({ kind: "retry", reason: "manual rerun target unreadable" });
    expect(queue.send).not.toHaveBeenCalled();
    expect(claimCount(db)).toBe(0);
  });

  test("a non-manual trigger never touches review_rerun_claims", async () => {
    const db = seedDb();
    const { kv } = makeKvStub();
    const { queue } = makeQueueStub();
    const log = makeLog();

    const outcome = await handleReviewJob(
      manualPayload({
        triggered_by: "pull_request",
        action: "opened",
        rerun_request_id: undefined,
      }),
      { env: handlerEnv(db, kv, queue), log },
    );

    expect(outcome.kind).toBe("enqueued");
    expect(claimCount(db)).toBe(0);
  });
});
