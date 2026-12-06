import { describe, expect, mock, test, type Mock } from "bun:test";
import type { D1Database, KVNamespace, Queue } from "@cloudflare/workers-types";
import { idemKey, IDEMPOTENCY_SECONDS } from "../../src/contracts/idem";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import { claimIdempotency, handleReviewJob, idempotencyHit, type HandlerDeps, type HandlerLog } from "../../src/worker/handlers";
import { deliveryKeyOf } from "../../src/store/review-route-store";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const COMMENT_ID = 987654321;

function prPayload(overrides: Partial<ReviewJobPayload> = {}): ReviewJobPayload {
  return {
    installation_id: 12345,
    owner: "acme",
    repo: "inspector",
    pr_number: 42,
    head_sha: HEAD_SHA,
    action: "opened",
    triggered_by: "pull_request",
    botRef: { appId: "11111111-2222-3333-4444-555555555555", botId: "11111111-2222-3333-4444-555555555555" },
    targetId: "66666666-7777-8888-9999-aaaaaaaaaaaa",
    ...overrides,
  };
}

function mentionPayload(overrides: Partial<ReviewJobPayload> = {}): ReviewJobPayload {
  return {
    installation_id: 12345,
    owner: "acme",
    repo: "inspector",
    pr_number: 42,
    head_sha: null,
    comment_id: COMMENT_ID,
    action: "created",
    triggered_by: "issue_comment",
    botRef: { appId: "11111111-2222-3333-4444-555555555555", botId: "11111111-2222-3333-4444-555555555555" },
    targetId: "66666666-7777-8888-9999-aaaaaaaaaaaa",
    ...overrides,
  };
}

function makeKvStub() {
  const store = new Map<string, { value: string; expirationTtl?: number }>();
  const get = mock(async (key: string) => store.get(key)?.value ?? null);
  const put = mock(async (key: string, value: string, options?: { expirationTtl?: number }) => {
    store.set(key, { value, expirationTtl: options?.expirationTtl });
  });
  const kv = {
    get,
    put,
    list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
    getWithMetadata: async () => ({ value: null, metadata: null, cacheStatus: null }),
    delete: async () => {},
  } as unknown as KVNamespace & { get: Mock<(key: string) => Promise<string | null>>; put: Mock<(key: string, value: string, options?: { expirationTtl?: number }) => Promise<void>> };
  return { kv, store };
}

function makeQueueStub() {
  const sent: ReviewJobPayload[] = [];
  const send = mock(async (message: ReviewJobPayload) => {
    sent.push(message);
  });
  const queue = {
    send,
    metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }),
    sendBatch: async () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }),
  } as unknown as Queue<ReviewJobPayload> & { send: Mock<(message: ReviewJobPayload) => Promise<void>> };
  return { queue, sent };
}

function makeLog(): { info: Mock<(fields: unknown, msg?: string) => void>; warn: Mock<(fields: unknown, msg?: string) => void> } & HandlerLog {
  return {
    info: mock((_fields: unknown, _msg?: string) => {}),
    warn: mock((_fields: unknown, _msg?: string) => {}),
  } as { info: Mock<(fields: unknown, msg?: string) => void>; warn: Mock<(fields: unknown, msg?: string) => void> } & HandlerLog;
}

function handlerEnv(
  kv: KVNamespace,
  queue: Queue<ReviewJobPayload>,
  db: D1Database = createMigratedTestD1() as unknown as D1Database,
): HandlerDeps["env"] {
  return { IDEMPOTENCY_KV: kv, REVIEW_QUEUE: queue, DB: db };
}

/** A DB whose abandonment SELECT faults — the admission read must not pass. */
function abandonmentFaultDb(db: D1Database): D1Database {
  return {
    prepare(query: string) {
      if (query.includes("FROM review_settlement_abandonments")) {
        throw new Error("d1 unavailable (test injection)");
      }
      return db.prepare(query);
    },
    batch: db.batch.bind(db),
  } as unknown as D1Database;
}

/**
 * A DB whose replacement-claim UPDATE COMMITS and then loses its reply: the
 * replacement id is durable, the Worker never learns it (F-019).
 */
function replacementReplyLostDb(db: D1Database): D1Database {
  return {
    prepare(query: string) {
      const statement = db.prepare(query);
      if (!query.includes("UPDATE review_settlement_abandonments SET replacement_attach_delivery_id")) {
        return statement;
      }
      return {
        bind: (...values: unknown[]) => {
          const bound = statement.bind(...values);
          return {
            run: async () => {
              await bound.run();
              throw new Error("D1 reply lost after the replacement committed (test injection)");
            },
          };
        },
      };
    },
    batch: db.batch.bind(db),
  } as unknown as D1Database;
}

type ClaimRow = { state: string; attempts: number; payload_json: string; queued_ms: number; consumed_ms: number | null };

function claimRows(db: D1Database): ClaimRow[] {
  return (db as unknown as TestD1).raw
    .query("SELECT state, attempts, payload_json, queued_ms, consumed_ms FROM comment_trigger_claims ORDER BY comment_id")
    .all() as ClaimRow[];
}

function insertClaim(db: D1Database, state: "queued" | "consumed" | "expired", commentId = COMMENT_ID): void {
  (db as unknown as TestD1).raw
    .prepare(
      `INSERT INTO comment_trigger_claims
         (installation_id, owner, repo, pr_number, comment_id, state, payload_json, attempts, created_ms, queued_ms)
       VALUES (12345, 'acme', 'inspector', 42, ?, ?, ?, 0, 1, 1)`,
    )
    .run(commentId, state, JSON.stringify(mentionPayload({ comment_id: commentId })));
}

describe("handleReviewJob — enqueue once", () => {
  test("first delivery with a non-null head_sha enqueues exactly once and writes the KV key", async () => {
    const { kv, store } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();

    const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue), log });

    expect(outcome.kind).toBe("enqueued");
    expect(queue.send).toHaveBeenCalledTimes(1);
    expect(sent[0]).toEqual(prPayload());
    const key = idemKey({ installation_id: 12345, owner: "acme", repo: "inspector", pr_number: 42, head_sha: HEAD_SHA });
    expect(store.get(key)?.value).toBe("1");
    expect(store.get(key)?.expirationTtl).toBe(IDEMPOTENCY_SECONDS);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0]?.[0]).toMatchObject({
      event: "pull_request",
      action: "opened",
      installation_id: 12345,
      owner: "acme",
      repo: "inspector",
      pr_number: 42,
      head_sha: HEAD_SHA,
    });
  });

  test("a pre-enqueue step may patch the payload — the attach identity rides the message", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();

    const outcome = await handleReviewJob(prPayload(), {
      env: handlerEnv(kv, queue),
      log,
      beforeEnqueue: async (payload) => ({ ...payload, attachDeliveryId: "delivery-uuid" }),
    });

    expect(outcome.kind).toBe("enqueued");
    expect(queue.send).toHaveBeenCalledTimes(1);
    expect(sent[0]!.attachDeliveryId).toBe("delivery-uuid");
  });
  test("second delivery with the same non-null head_sha is skipped (put-if-absent) and not enqueued", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();

    await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue), log });
    log.info.mockClear();
    const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue), log });

    expect(outcome).toEqual({ kind: "skipped", reason: "idempotency hit" });
    expect(queue.send).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(log.info.mock.calls[0]?.[1]).toContain("idempotency hit");
  });

  test("a different head_sha on the same PR is a different key and enqueues", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();

    await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue), log });
    const outcome = await handleReviewJob(
      prPayload({ head_sha: "ffffffffffffffffffffffffffffffffffffffff" }),
      { env: handlerEnv(kv, queue), log },
    );

    expect(outcome.kind).toBe("enqueued");
    expect(queue.send).toHaveBeenCalledTimes(2);
    expect(sent[1]?.head_sha).toBe("ffffffffffffffffffffffffffffffffffffffff");
  });
});

describe("handleReviewJob — a key that proves no review happened", () => {
  test("dropped / failed / paused / degraded / superseded values re-enqueue the commit and refresh the claim", async () => {
    const key = idemKey({ installation_id: 12345, owner: "acme", repo: "inspector", pr_number: 42, head_sha: HEAD_SHA });
    for (const value of ["dropped", "failed", "paused", "degraded", "superseded"] as const) {
      const { kv, store } = makeKvStub();
      store.set(key, { value });
      const { queue, sent } = makeQueueStub();
      const log = makeLog();

      const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue), log });

      expect(outcome.kind).toBe("enqueued");
      expect(sent).toHaveLength(1);
      expect(store.get(key)?.value).toBe("1");
    }
  });
});

describe("handleReviewJob — a key that still covers the commit", () => {
  test("a done value skips the redelivery", async () => {
    const key = idemKey({ installation_id: 12345, owner: "acme", repo: "inspector", pr_number: 42, head_sha: HEAD_SHA });
    const value = "done";
    const { kv, store } = makeKvStub();
    store.set(key, { value });
    const { queue, sent } = makeQueueStub();
    const log = makeLog();

    const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue), log });

    expect(outcome).toEqual({ kind: "skipped", reason: "idempotency hit" });
    expect(sent).toHaveLength(0);
    expect(store.get(key)?.value).toBe(value);
  });
});

describe("handleReviewJob — durable comment-trigger claim (no head_sha)", () => {
  test("a job without a comment id enqueues, touches no KV key and writes no claim row", async () => {
    const { kv, store } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;

    const outcome = await handleReviewJob(mentionPayload({ comment_id: undefined }), {
      env: handlerEnv(kv, queue, db),
      log,
    });

    expect(outcome.kind).toBe("enqueued");
    expect(queue.send).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(kv.get).not.toHaveBeenCalled();
    expect(kv.put).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
    expect(claimRows(db)).toHaveLength(0);
    expect(log.info.mock.calls[0]?.[0]).toMatchObject({
      event: "issue_comment",
      action: "created",
      head_sha: null,
    });
  });

  test("the same comment id enqueues once — KV fast path, then the D1 claim alone", async () => {
    const { kv, store } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    const env = handlerEnv(kv, queue, db);

    await handleReviewJob(mentionPayload(), { env, log });
    expect(claimRows(db)).toHaveLength(1);
    log.info.mockClear();

    const fastPath = await handleReviewJob(mentionPayload(), { env, log });
    expect(fastPath).toEqual({ kind: "skipped", reason: "idempotency hit" });
    expect(log.info.mock.calls[0]?.[1]).toContain("idempotency hit");

    store.clear();
    log.info.mockClear();
    const outcome = await handleReviewJob(mentionPayload(), { env, log });

    expect(outcome).toEqual({ kind: "skipped", reason: "duplicate comment trigger" });
    expect(log.info.mock.calls[0]?.[1]).toContain("duplicate comment trigger");
    expect(queue.send).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);

    const [row] = claimRows(db);
    expect(row).toMatchObject({ state: "queued", attempts: 0, consumed_ms: null });
    expect(JSON.parse(row!.payload_json)).toMatchObject({
      comment_id: COMMENT_ID,
      triggered_by: "issue_comment",
      botRef: { appId: "11111111-2222-3333-4444-555555555555", botId: "11111111-2222-3333-4444-555555555555" },
      targetId: "66666666-7777-8888-9999-aaaaaaaaaaaa",
    });
  });

  test("a claim row that another delivery already owns refuses the enqueue with no send", async () => {
    for (const state of ["queued", "consumed", "expired"] as const) {
      const { kv } = makeKvStub();
      const { queue, sent } = makeQueueStub();
      const log = makeLog();
      const db = createMigratedTestD1() as unknown as D1Database;
      insertClaim(db, state);

      const outcome = await handleReviewJob(mentionPayload(), { env: handlerEnv(kv, queue, db), log });

      expect(outcome, state).toEqual({ kind: "skipped", reason: "duplicate comment trigger" });
      expect(queue.send, state).not.toHaveBeenCalled();
      expect(sent, state).toHaveLength(0);
      expect(claimRows(db), state).toHaveLength(1);
    }
  });

  test("a non-conflict claim refusal propagates instead of being logged as a duplicate", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    (db as unknown as TestD1).raw.run(`
      CREATE TABLE comment_trigger_claims_v2 (
        installation_id INTEGER NOT NULL, owner TEXT NOT NULL, repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL, comment_id INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'consumed', 'expired')),
        payload_json TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        created_ms INTEGER NOT NULL, queued_ms INTEGER NOT NULL, consumed_ms INTEGER,
        origin TEXT NOT NULL,
        PRIMARY KEY (installation_id, owner, repo, pr_number, comment_id)
      );
      DROP TABLE comment_trigger_claims;
      ALTER TABLE comment_trigger_claims_v2 RENAME TO comment_trigger_claims;
    `);

    await expect(handleReviewJob(mentionPayload(), { env: handlerEnv(kv, queue, db), log })).rejects.toThrow(
      /NOT NULL/,
    );

    expect(queue.send).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(log.info).not.toHaveBeenCalled();
  });

  test("a failed send releases the claim so GitHub's retry enqueues again", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    const env = handlerEnv(kv, queue, db);
    queue.send.mockRejectedValueOnce(new Error("queue down"));

    await expect(handleReviewJob(mentionPayload(), { env, log })).rejects.toThrow("queue down");

    expect(claimRows(db)).toHaveLength(0);
    expect(sent).toHaveLength(0);

    const outcome = await handleReviewJob(mentionPayload(), { env, log });

    expect(outcome.kind).toBe("enqueued");
    expect(queue.send).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
    expect(claimRows(db)).toHaveLength(1);
  });

  test("a different comment id on the same PR enqueues again", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    const env = handlerEnv(kv, queue, db);

    await handleReviewJob(mentionPayload(), { env, log });
    const outcome = await handleReviewJob(mentionPayload({ comment_id: COMMENT_ID + 1 }), { env, log });

    expect(outcome.kind).toBe("enqueued");
    expect(queue.send).toHaveBeenCalledTimes(2);
    expect(sent[1]?.comment_id).toBe(COMMENT_ID + 1);
    expect(claimRows(db)).toHaveLength(2);
  });
});

describe("handleReviewJob — send failure must not claim the KV key (C1)", () => {
  test("a failed send leaves no KV key and the retry enqueues again", async () => {
    const { kv, store } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    queue.send.mockRejectedValueOnce(new Error("queue down"));

    await expect(
      handleReviewJob(prPayload(), { env: handlerEnv(kv, queue), log }),
    ).rejects.toThrow("queue down");

    expect(store.size).toBe(0);
    expect(kv.put).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);

    expect(log.warn).toHaveBeenCalledTimes(1);
    const [warnFields, warnMsg] = log.warn.mock.calls[0] ?? [];
    expect(warnFields).toMatchObject({
      event: "pull_request",
      action: "opened",
      installation_id: 12345,
      owner: "acme",
      repo: "inspector",
      pr_number: 42,
      head_sha: HEAD_SHA,
    });
    expect(warnMsg).toContain("queue send failed");
    expect(warnMsg).toContain("queue down");

    const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue), log });

    expect(outcome.kind).toBe("enqueued");
    expect(queue.send).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
    expect(store.size).toBe(1);
  });
});

describe("handleReviewJob — empty head_sha (product lock, I1)", () => {
  test('head_sha "" enqueues, never touches KV, and does not throw', async () => {
    const { kv, store } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();

    const outcome = await handleReviewJob(prPayload({ head_sha: "" }), {
      env: handlerEnv(kv, queue),
      log,
    });

    expect(outcome.kind).toBe("enqueued");
    expect(queue.send).toHaveBeenCalledTimes(1);
    expect(sent[0]?.head_sha).toBe("");
    expect(kv.get).not.toHaveBeenCalled();
    expect(kv.put).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  test('repeated head_sha "" deliveries always enqueue (never KV-skipped)', async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();

    await handleReviewJob(prPayload({ head_sha: "" }), { env: handlerEnv(kv, queue), log });
    const outcome = await handleReviewJob(prPayload({ head_sha: "" }), {
      env: handlerEnv(kv, queue),
      log,
    });

    expect(outcome.kind).toBe("enqueued");
    expect(queue.send).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(2);
  });
});

describe("payload hygiene — no secrets", () => {
  test("every enqueued payload key is in the ReviewJobPayload contract (no token/secret fields)", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();

    await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue), log });
    await handleReviewJob(mentionPayload(), { env: handlerEnv(kv, queue), log });

    const allowed: Record<string, true> = {
      installation_id: true,
      owner: true,
      repo: true,
      pr_number: true,
      head_sha: true,
      comment_id: true,
      action: true,
      triggered_by: true,
      botRef: true,
      targetId: true,
    };
    for (const payload of sent) {
      for (const key of Object.keys(payload)) {
        expect(allowed[key], `unexpected payload key: ${key}`).toBe(true);
      }
    }
  });
});

describe("handleReviewJob — a delivery-scoped abandonment governs admission", () => {
  const key = idemKey({ installation_id: 12345, owner: "acme", repo: "inspector", pr_number: 42, head_sha: HEAD_SHA });

  function seedAbandonment(db: D1Database, payload: ReviewJobPayload): void {
    (db as unknown as TestD1).raw
      .prepare(
        `INSERT INTO review_settlement_abandonments (delivery_key, attempt_id, created_ms)
         VALUES (?, ?, ?)`,
      )
      .run(deliveryKeyOf(payload), "attempt-abandoned", 1_000);
  }

  test("a stale queued claim plus an abandonment enqueues the replacement generation", async () => {
    const { kv, store } = makeKvStub();
    store.set(key, { value: "1" });
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    seedAbandonment(db, prPayload());

    const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log });

    expect(outcome.kind).toBe("enqueued");
    expect(sent).toHaveLength(1);
    // The abandoned delivery's OWN key would land on its `created` handoff and be
    // acked without a start; the replacement id names a different delivery.
    expect(sent[0]!.attachDeliveryId).toStartWith("replacement:");
    expect(deliveryKeyOf(sent[0]!)).not.toBe(deliveryKeyOf(prPayload()));
    expect(store.get(key)?.value).toBe("1");
  });

  test("every redelivery reuses the ONE replacement generation", async () => {
    const { kv, store } = makeKvStub();
    store.set(key, { value: "1" });
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    seedAbandonment(db, prPayload());

    await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log });
    await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log });

    expect(sent).toHaveLength(2);
    expect(sent[1]!.attachDeliveryId).toBe(sent[0]!.attachDeliveryId);
    expect(deliveryKeyOf(sent[1]!)).toBe(deliveryKeyOf(sent[0]!));
  });

  // The comment claim's unique key ignores state, so the abandoned branch must
  // requeue it: a `DO NOTHING` conflict would leave the replacement with no
  // consumable claim and the consumer would ack it forever as already claimed.
  for (const state of ["queued", "consumed"] as const) {
    test(`an abandoned comment delivery requeues a pre-existing ${state} claim and enqueues one replacement`, async () => {
      const { kv } = makeKvStub();
      const { queue, sent } = makeQueueStub();
      const log = makeLog();
      const db = createMigratedTestD1() as unknown as D1Database;
      insertClaim(db, state);
      seedAbandonment(db, mentionPayload());

      const outcome = await handleReviewJob(mentionPayload(), { env: handlerEnv(kv, queue, db), log });

      expect(outcome.kind).toBe("enqueued");
      expect(queue.send).toHaveBeenCalledTimes(1);
      expect(sent[0]!.attachDeliveryId).toStartWith("replacement:");
      expect(deliveryKeyOf(sent[0]!)).not.toBe(deliveryKeyOf(mentionPayload()));
      const [row] = claimRows(db);
      expect(row).toMatchObject({ state: "queued", attempts: 0, consumed_ms: null });
      expect(JSON.parse(row!.payload_json)).toEqual(sent[0]!);
    });
  }

  test("a duplicate abandoned comment delivery reuses the replacement id and leaves the claim consumable", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    insertClaim(db, "consumed");
    seedAbandonment(db, mentionPayload());
    const env = handlerEnv(kv, queue, db);

    await handleReviewJob(mentionPayload(), { env, log });
    await handleReviewJob(mentionPayload(), { env, log });

    expect(queue.send).toHaveBeenCalledTimes(2);
    expect(sent[0]!.attachDeliveryId).toStartWith("replacement:");
    expect(sent[1]!.attachDeliveryId).toBe(sent[0]!.attachDeliveryId);
    expect(claimRows(db)).toEqual([
      expect.objectContaining({
        state: "queued",
        attempts: 0,
        consumed_ms: null,
        payload_json: JSON.stringify(sent[0]!),
      }),
    ]);
  });

  test("a replacement send fault keeps the requeued claim and the next redelivery reuses its id", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    insertClaim(db, "consumed");
    seedAbandonment(db, mentionPayload());
    const env = handlerEnv(kv, queue, db);
    queue.send.mockRejectedValueOnce(new Error("queue down"));

    await expect(handleReviewJob(mentionPayload(), { env, log })).rejects.toThrow("queue down");

    // The tombstone is also the replacement's only payload copy, so the failed
    // send leaves it `queued` for the outbox/orphan recovery lane.
    const [row] = claimRows(db);
    expect(row).toMatchObject({ state: "queued", attempts: 0, consumed_ms: null });
    const persisted = JSON.parse(row!.payload_json) as ReviewJobPayload;
    expect(persisted.attachDeliveryId).toStartWith("replacement:");
    expect(sent).toHaveLength(0);

    const outcome = await handleReviewJob(mentionPayload(), { env, log });

    expect(outcome.kind).toBe("enqueued");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.attachDeliveryId).toBe(persisted.attachDeliveryId);
    expect(claimRows(db)).toEqual([expect.objectContaining({ state: "queued", consumed_ms: null })]);
  });

  test("a completed claim is never overridden by an abandonment", async () => {
    const { kv, store } = makeKvStub();
    store.set(key, { value: "done" });
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    seedAbandonment(db, prPayload());

    const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log });

    expect(outcome).toEqual({ kind: "skipped", reason: "idempotency hit" });
    expect(sent).toHaveLength(0);
    expect(store.get(key)?.value).toBe("done");
    expect(kv.get).toHaveBeenCalledTimes(1);
  });

  test("an abandonment for another delivery of the same head leaves this claim skipped", async () => {
    const { kv, store } = makeKvStub();
    store.set(key, { value: "1" });
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    seedAbandonment(db, prPayload({ action: "synchronize" }));

    const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log });

    expect(outcome).toEqual({ kind: "skipped", reason: "idempotency hit" });
    expect(sent).toHaveLength(0);
  });

  // F-018/F-020: a stale `1` is not the only claim that can front an abandoned
  // delivery — a missing/expired key, a landed failure/degraded claim and any
  // other value must read the same delivery's abandonment.
  const NON_DONE_CLAIMS: Array<{ label: string; value: string | null }> = [
    { label: "a missing/expired key", value: null },
    { label: "a failed claim", value: "failed" },
    { label: "a degraded claim", value: "degraded" },
    { label: "any other claim", value: "superseded" },
  ];
  for (const { label, value } of NON_DONE_CLAIMS) {
    test(`${label} plus an abandonment enqueues one replacement generation`, async () => {
      const { kv, store } = makeKvStub();
      if (value !== null) store.set(key, { value });
      const { queue, sent } = makeQueueStub();
      const log = makeLog();
      const db = createMigratedTestD1() as unknown as D1Database;
      seedAbandonment(db, prPayload());

      const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log });

      expect(outcome.kind).toBe("enqueued");
      expect(sent).toHaveLength(1);
      expect(sent[0]!.attachDeliveryId).toStartWith("replacement:");
      expect(deliveryKeyOf(sent[0]!)).not.toBe(deliveryKeyOf(prPayload()));
    });
  }

  test("a KV read fault still selects the abandonment's replacement", async () => {
    const { kv, store } = makeKvStub();
    kv.get.mockRejectedValueOnce(new Error("kv down"));
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    seedAbandonment(db, prPayload());

    const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log });

    expect(outcome.kind).toBe("enqueued");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.attachDeliveryId).toStartWith("replacement:");
    // The miss still claims AFTER the successful enqueue.
    expect(store.get(key)?.value).toBe("1");
  });

  test("an abandonment read fault sends nothing and answers a retry", async () => {
    const { kv, store } = makeKvStub();
    store.set(key, { value: "1" });
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const base = createMigratedTestD1();
    const db = abandonmentFaultDb(base as unknown as D1Database);

    const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log });

    expect(outcome).toEqual({ kind: "retry", reason: "abandonment read fault" });
    expect(queue.send).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(log.warn.mock.calls[0]?.[1]).toContain("manual GitHub redelivery");
    const refused = await webhookEventRows(base as unknown as D1Database, "webhook_delivery_refused");
    expect(refused).toHaveLength(1);
    expect(JSON.parse(refused[0]!.data_json)).toEqual({
      outcome: "retry",
      reason: "abandonment read fault",
      gate_degraded: null,
    });
  });

  test("a replacement id committed before a lost reply is reused by the explicit redelivery", async () => {
    const { kv, store } = makeKvStub();
    store.set(key, { value: "1" });
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    seedAbandonment(db, prPayload());
    // The claim UPDATE commits, then the send is lost: nothing is queued and
    // the head-wide claim is never rewritten.
    queue.send.mockRejectedValueOnce(new Error("queue unavailable (reply lost)"));

    await expect(handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log })).rejects.toThrow(
      "reply lost",
    );
    expect(store.get(key)?.value).toBe("1");
    const persistedRow = (db as unknown as TestD1).raw
      .prepare("SELECT replacement_attach_delivery_id FROM review_settlement_abandonments WHERE delivery_key = ?")
      .get(deliveryKeyOf(prPayload()));
    // bun:sqlite answers the SELECT's own shape; the query names the column.
    const persisted = (persistedRow as { replacement_attach_delivery_id: string | null } | null)
      ?.replacement_attach_delivery_id;
    if (persisted === null || persisted === undefined) throw new Error("the replacement id was not persisted");
    expect(persisted).toStartWith("replacement:");

    // GitHub's explicit redelivery reuses the ONE persisted replacement.
    const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log });
    expect(outcome).toEqual({ kind: "enqueued", payload: sent[0]! });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.attachDeliveryId).toBe(persisted);
  });

  // F-019: the LOST REPLY is D1's, not the queue's — the replacement UPDATE
  // commits and the Worker never sees its answer.
  test("a replacement UPDATE that commits before its reply is lost answers retry, and the explicit redelivery reuses the persisted id", async () => {
    const { kv, store } = makeKvStub();
    store.set(key, { value: "1" });
    const { queue, sent } = makeQueueStub();
    const log = makeLog();
    const db = createMigratedTestD1() as unknown as D1Database;
    seedAbandonment(db, prPayload());

    const outcome = await handleReviewJob(prPayload(), {
      env: handlerEnv(kv, queue, replacementReplyLostDb(db)),
      log,
    });

    expect(outcome).toEqual({ kind: "retry", reason: "replacement claim fault" });
    expect(queue.send).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(log.warn.mock.calls[0]?.[1]).toContain("manual GitHub redelivery");
    const refused = await webhookEventRows(db, "webhook_delivery_refused");
    expect(refused).toHaveLength(1);
    expect(JSON.parse(refused[0]!.data_json)).toMatchObject({
      outcome: "retry",
      reason: "replacement claim fault",
    });
    const persistedRow = (db as unknown as TestD1).raw
      .prepare("SELECT replacement_attach_delivery_id FROM review_settlement_abandonments WHERE delivery_key = ?")
      .get(deliveryKeyOf(prPayload()));
    const persisted = (persistedRow as { replacement_attach_delivery_id: string | null } | null)
      ?.replacement_attach_delivery_id;
    if (persisted === null || persisted === undefined) throw new Error("the replacement id was not persisted");

    const redelivered = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log });
    expect(redelivered).toEqual({ kind: "enqueued", payload: sent[0]! });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.attachDeliveryId).toBe(persisted);
    expect(deliveryKeyOf(sent[0]!)).not.toBe(deliveryKeyOf(prPayload()));
  });
});

describe("idempotencyHit", () => {
  test("returns a hit when the key already exists and never writes", async () => {
    const { kv, store } = makeKvStub();
    store.set("idem:1:a/b:2:sha", { value: "1" });
    const log = makeLog();

    const result = await idempotencyHit(kv, "idem:1:a/b:2:sha", {} as never, log);

    expect(result).toEqual({ hit: true, abandonedDelivery: false });
    expect(kv.put).not.toHaveBeenCalled();
  });

  test("returns a miss when the key is absent", async () => {
    const { kv } = makeKvStub();
    const log = makeLog();

    const result = await idempotencyHit(kv, "idem:1:a/b:2:sha", {} as never, log);

    expect(result).toEqual({ hit: false, abandonedDelivery: false });
    expect(kv.put).not.toHaveBeenCalled();
  });

  test("KV get failure returns a miss (conservative pass) and logs a warning", async () => {
    const { kv } = makeKvStub();
    kv.get.mockRejectedValueOnce(new Error("kv down"));
    const log = makeLog();

    const result = await idempotencyHit(kv, "idem:1:a/b:2:sha", {} as never, log);

    expect(result).toEqual({ hit: false, abandonedDelivery: false });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[1]).toContain("D1 fallback");
  });
});

describe("idempotencyHit — the abandonment read runs beside the KV read", () => {
  test("the durable abandonment read is already in flight when the KV answer arrives", async () => {
    const db = createMigratedTestD1() as unknown as D1Database;
    const payload = prPayload();
    let abandonmentStarted = false;
    const observedDb = {
      prepare(query: string) {
        if (query.includes("FROM review_settlement_abandonments")) abandonmentStarted = true;
        return db.prepare(query);
      },
      batch: db.batch.bind(db),
    } as unknown as D1Database;
    const { kv } = makeKvStub();
    kv.get.mockImplementationOnce(async () => {
      // A sequential read would not have issued the D1 statement yet.
      expect(abandonmentStarted).toBe(true);
      return "1";
    });

    const result = await idempotencyHit(kv, "idem:1:a/b:2:sha", {} as never, makeLog(), {
      db: observedDb,
      deliveryKey: deliveryKeyOf(payload),
    });

    expect(abandonmentStarted).toBe(true);
    expect(result).toEqual({ hit: true, abandonedDelivery: false });
  });
});

describe("claimIdempotency", () => {
  test("writes the key with TTL", async () => {
    const { kv, store } = makeKvStub();
    const log = makeLog();

    await claimIdempotency(kv, "idem:1:a/b:2:sha", {} as never, log);

    expect(store.get("idem:1:a/b:2:sha")?.value).toBe("1");
    expect(store.get("idem:1:a/b:2:sha")?.expirationTtl).toBe(IDEMPOTENCY_SECONDS);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test("KV put failure logs a warning and does not throw", async () => {
    const { kv } = makeKvStub();
    kv.put.mockRejectedValueOnce(new Error("kv write failed"));
    const log = makeLog();

    await claimIdempotency(kv, "idem:1:a/b:2:sha", {} as never, log);

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[1]).toContain("D1 fallback");
  });
});

/** A DB whose attempt-event batch write fails: a log write must change no outcome. */
function eventWriteFaultDb(db: D1Database): D1Database {
  const doomed = new WeakSet<object>();
  return {
    prepare(query: string) {
      const statement = db.prepare(query);
      if (query.includes("review_attempt_events")) doomed.add(statement as unknown as object);
      return statement;
    },
    batch(statements: Parameters<D1Database["batch"]>[0]) {
      if (statements.some((statement) => doomed.has(statement as unknown as object))) {
        return Promise.reject(new Error("attempt event store down (test injection)"));
      }
      return db.batch(statements);
    },
  } as unknown as D1Database;
}

describe("handleReviewJob — the enqueued delivery is a durable fact", () => {
  test("webhook_enqueued stores the delivery key and a null attempt id", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const db = createMigratedTestD1();

    const outcome = await handleReviewJob(prPayload(), {
      env: handlerEnv(kv, queue, db as unknown as D1Database),
      log: makeLog(),
      githubDeliveryId: "delivery-0123456789",
    });

    expect(outcome.kind).toBe("enqueued");
    const rows = db.raw
      .query("SELECT attempt_id, delivery_key, outcome, data_json FROM review_attempt_events WHERE event = 'webhook_enqueued'")
      .all() as Array<{ attempt_id: string | null; delivery_key: string; outcome: string; data_json: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.attempt_id).toBeNull();
    expect(rows[0]!.delivery_key).toBe(deliveryKeyOf(sent[0]!));
    expect(rows[0]!.outcome).toBe("ok");
    expect(JSON.parse(rows[0]!.data_json)).toEqual({
      github_delivery_id: "delivery-0123456789",
      event: "pull_request",
      action: "opened",
      attach_delivery_id: null,
    });
  });

  test("a failed event write never changes the enqueue", async () => {
    const { kv, store } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const db = createMigratedTestD1() as unknown as D1Database;

    const outcome = await handleReviewJob(prPayload(), {
      env: handlerEnv(kv, queue, eventWriteFaultDb(db)),
      log: makeLog(),
    });

    expect(outcome.kind).toBe("enqueued");
    expect(sent).toHaveLength(1);
    expect(store.size).toBe(1);
  });

  test("an independent webhook request's events do not wait on another request's blocked write", async () => {
    const { kv: kvA } = makeKvStub();
    const { queue: queueA } = makeQueueStub();
    const { kv: kvB } = makeKvStub();
    const { queue: queueB } = makeQueueStub();
    const dbA = createMigratedTestD1();
    const dbB = createMigratedTestD1();
    const gate = Promise.withResolvers<void>();
    const firstWrite = Promise.withResolvers<void>();
    let writes = 0;
    const blockedA = {
      prepare: (query: string) => dbA.prepare(query),
      async batch(statements: Parameters<D1Database["batch"]>[0]) {
        writes += 1;
        if (writes === 1) {
          firstWrite.resolve();
          await gate.promise;
        }
        return dbA.batch(statements);
      },
    } as unknown as D1Database;

    const pendingA: Promise<unknown>[] = [];
    const outcomeA = await handleReviewJob(prPayload(), {
      env: handlerEnv(kvA, queueA, blockedA),
      log: makeLog(),
      waitUntil: (promise) => void pendingA.push(promise),
    });
    expect(outcomeA.kind).toBe("enqueued");
    await firstWrite.promise;

    const pendingB: Promise<unknown>[] = [];
    const outcomeB = await handleReviewJob(prPayload(), {
      env: handlerEnv(kvB, queueB, dbB as unknown as D1Database),
      log: makeLog(),
      waitUntil: (promise) => void pendingB.push(promise),
    });
    expect(outcomeB.kind).toBe("enqueued");
    await Promise.all(pendingB);

    // B's fact lands before A's first write is released.
    expect(webhookEnqueuedRows(dbB)).toHaveLength(1);
    expect(webhookEnqueuedRows(dbA)).toHaveLength(0);

    gate.resolve();
    await Promise.all(pendingA);
    expect(webhookEnqueuedRows(dbA)).toHaveLength(1);
  });
});

function webhookEnqueuedRows(db: TestD1): unknown[] {
  return db.raw
    .query("SELECT attempt_id, delivery_key FROM review_attempt_events WHERE event = 'webhook_enqueued'")
    .all();
}

/** A DB whose statements matching `fragment` fail; everything else delegates. */
function faultedDb(db: D1Database, fragment: RegExp, message = "D1 fault (test injection)"): D1Database {
  const prepare = (query: string) => {
    const statement = db.prepare(query);
    if (!fragment.test(query)) return statement;
    const failing = {
      bind: () => failing,
      first: async () => {
        throw new Error(message);
      },
      all: async () => {
        throw new Error(message);
      },
      run: async () => {
        throw new Error(message);
      },
    };
    return failing;
  };
  return { prepare, batch: db.batch.bind(db) } as unknown as D1Database;
}

async function webhookEventRows(
  db: D1Database,
  event: string,
): Promise<Array<{ attempt_id: string | null; delivery_key: string; data_json: string }>> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  return (db as unknown as TestD1).raw
    .query("SELECT attempt_id, delivery_key, data_json FROM review_attempt_events WHERE event = ? ORDER BY id")
    .all(event) as Array<{ attempt_id: string | null; delivery_key: string; data_json: string }>;
}

describe("handleReviewJob — the webhook face's durable events", () => {
  test("a before-enqueue failure stores webhook_prepare_failed and the delivery goes on", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const db = createMigratedTestD1() as unknown as D1Database;

    const outcome = await handleReviewJob(prPayload(), {
      env: handlerEnv(kv, queue, db),
      log: makeLog(),
      beforeEnqueue: async () => {
        throw new Error("hook down");
      },
    });

    expect(outcome.kind).toBe("enqueued");
    expect(sent).toHaveLength(1);
    const [prepared] = await webhookEventRows(db, "webhook_prepare_failed");
    expect(prepared!.attempt_id).toBeNull();
    expect(prepared!.delivery_key).toBe(deliveryKeyOf(sent[0]!));
    expect(JSON.parse(prepared!.data_json)).toEqual({
      step: "pre-enqueue hook failed — enqueueing anyway",
      detail: "hook down",
    });
  });

  test("a refused delivery stores webhook_delivery_refused with its reason", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const db = createMigratedTestD1() as unknown as D1Database;

    const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log: makeLog() }, { kind: "quota-plan" });

    expect(outcome.kind).toBe("skipped");
    expect(sent).toHaveLength(0);
    const [refused] = await webhookEventRows(db, "webhook_delivery_refused");
    expect(JSON.parse(refused!.data_json)).toMatchObject({ outcome: "skipped", gate_degraded: null });
  });

  test("an idempotency hit stores webhook_delivery_refused skipped", async () => {
    const { kv, store } = makeKvStub();
    store.set(idemKey({ installation_id: 12345, owner: "acme", repo: "inspector", pr_number: 42, head_sha: HEAD_SHA }), { value: "1" });
    const { queue, sent } = makeQueueStub();
    const db = createMigratedTestD1() as unknown as D1Database;

    const outcome = await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log: makeLog() });

    expect(outcome).toEqual({ kind: "skipped", reason: "idempotency hit" });
    expect(sent).toHaveLength(0);
    const [refused] = await webhookEventRows(db, "webhook_delivery_refused");
    expect(JSON.parse(refused!.data_json)).toEqual({
      outcome: "skipped",
      reason: "idempotency hit",
      gate_degraded: null,
    });
  });

  test("a duplicate comment trigger stores webhook_delivery_refused skipped", async () => {
    const { kv } = makeKvStub();
    const { queue } = makeQueueStub();
    const db = createMigratedTestD1() as unknown as D1Database;
    insertClaim(db, "queued");
    const outcome = await handleReviewJob(mentionPayload(), { env: handlerEnv(kv, queue, db), log: makeLog() });

    expect(outcome).toEqual({ kind: "skipped", reason: "duplicate comment trigger" });
    const refused = await webhookEventRows(db, "webhook_delivery_refused");
    expect(refused).toHaveLength(1);
    expect(JSON.parse(refused[0]!.data_json)).toMatchObject({
      outcome: "skipped",
      reason: "duplicate comment trigger",
    });
  });

  test("a failed queue send stores webhook_delivery_refused failed and still throws", async () => {
    const { kv } = makeKvStub();
    const { queue } = makeQueueStub();
    queue.send.mockRejectedValueOnce(new Error("queue down"));
    const db = createMigratedTestD1() as unknown as D1Database;

    await expect(handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log: makeLog() })).rejects.toThrow(
      "queue down",
    );
    const [refused] = await webhookEventRows(db, "webhook_delivery_refused");
    expect(JSON.parse(refused!.data_json)).toEqual({
      outcome: "failed",
      reason: "queue send failed",
      gate_degraded: null,
    });
  });

  test("an idempotency KV read fault stores side_store_fault idempotency_kv read", async () => {
    const { kv } = makeKvStub();
    kv.get.mockRejectedValueOnce(new Error("kv read down"));
    const { queue, sent } = makeQueueStub();
    const db = createMigratedTestD1() as unknown as D1Database;

    await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log: makeLog() });

    expect(sent).toHaveLength(1);
    const [fault] = await webhookEventRows(db, "side_store_fault");
    expect(JSON.parse(fault!.data_json)).toEqual({
      store: "idempotency_kv",
      op: "read",
      detail: "kv read down",
    });
  });

  test("a claim KV write fault stores side_store_fault idempotency_kv write", async () => {
    const { kv } = makeKvStub();
    kv.put.mockRejectedValueOnce(new Error("kv write down"));
    const { queue, sent } = makeQueueStub();
    const db = createMigratedTestD1() as unknown as D1Database;

    await handleReviewJob(prPayload(), { env: handlerEnv(kv, queue, db), log: makeLog() });

    expect(sent).toHaveLength(1);
    const [fault] = await webhookEventRows(db, "side_store_fault");
    expect(JSON.parse(fault!.data_json)).toMatchObject({ store: "idempotency_kv", op: "write" });
  });

  test("a comment-claim release fault after a send failure stores side_store_fault comment_claim", async () => {
    const { kv } = makeKvStub();
    const { queue } = makeQueueStub();
    queue.send.mockRejectedValueOnce(new Error("queue down"));
    const db = createMigratedTestD1() as unknown as D1Database;
    const failing = faultedDb(db, /DELETE FROM comment_trigger_claims/, "claim release down");

    await expect(handleReviewJob(mentionPayload(), { env: handlerEnv(kv, queue, failing), log: makeLog() })).rejects.toThrow(
      "queue down",
    );
    const [fault] = await webhookEventRows(db, "side_store_fault");
    expect(JSON.parse(fault!.data_json)).toEqual({
      store: "comment_claim",
      op: "write",
      detail: "claim release down",
    });
  });

  test("a refused delivery whose failure row cannot be written stores side_store_fault review_failures", async () => {
    const { kv } = makeKvStub();
    const { queue, sent } = makeQueueStub();
    const db = createMigratedTestD1() as unknown as D1Database;
    const failing = faultedDb(db, /INSERT INTO\s+review_failures/, "failure row down");

    const outcome = await handleReviewJob(
      prPayload(),
      { env: handlerEnv(kv, queue, failing), log: makeLog() },
      { kind: "quota-plan" },
    );

    expect(outcome.kind).toBe("skipped");
    expect(sent).toHaveLength(0);
    const [fault] = await webhookEventRows(db, "side_store_fault");
    expect(JSON.parse(fault!.data_json)).toEqual({
      store: "review_failures",
      op: "write",
      detail: "failure row down",
    });
    expect(await webhookEventRows(db, "webhook_delivery_refused")).toHaveLength(1);
  });
});
