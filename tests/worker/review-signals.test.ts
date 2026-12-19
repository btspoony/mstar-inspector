/**
 * The review-result signal lane and its wire contract.
 *
 * The lane enqueues the raw `review-result/v1` envelope onto the optional queue
 * producer: a resolved `sendBatch` is the enqueue acknowledgement, a rejected
 * chunk takes one bounded backoff step until the cap, and a malformed row is
 * filed `invalid-row` without touching the queue. The lane must never throw,
 * and driver text in a warn detail is redacted.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Queue } from "@cloudflare/workers-types";
import { REVIEW_HALT_CODES } from "../../src/contracts/failure-codes";
import { REDACTED } from "../../src/pipeline/redact";
import {
  DERIVED_EVENT_ID_PREFIX,
  buildReviewSignalBody,
  postableEventId,
  type ReviewSignalBody,
  type ReviewSignalRefusal,
  type ReviewSignalRow,
} from "../../src/contracts/review-signal";
import {
  REVIEW_SIGNAL_DEFAULT_SETTINGS,
  REVIEW_SIGNAL_RETRY_CEILING_MS,
  backfillReviewSignals,
  flushReviewSignalOutbox,
  type ReviewSignalLogFields,
  type ReviewSignalSettings,
} from "../../src/worker/review-signals";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const CREATED_MS = 1_760_000_000_000;
const RECORDED_MS = CREATED_MS + 43_000;

const ROW: ReviewSignalRow = {
  event_id: "attempt-1",
  kind: "failure",
  cause: "review.output.invalid",
  stage: "pipeline",
  app_version: "1.5.1",
  owner: "acme",
  repo: "widgets",
  pr_number: 7,
  head_sha: HEAD,
  occurred_ms: CREATED_MS,
  recorded_ms: RECORDED_MS,
  settlement: "settled",
  origin: "live",
  attempts: 0,
};

const SETTINGS: ReviewSignalSettings = { ...REVIEW_SIGNAL_DEFAULT_SETTINGS };

function insertRow(db: TestD1, overrides: Partial<ReviewSignalRow> & { nextAttemptMs?: number; state?: string } = {}): void {
  const row = { ...ROW, ...overrides };
  db.raw
    .prepare(
      `INSERT INTO review_signal_outbox
         (event_id, kind, cause, stage, app_version, owner, repo, pr_number, head_sha,
          occurred_ms, recorded_ms, settlement, origin, attempts, state, next_attempt_ms, created_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.event_id,
      row.kind,
      row.cause,
      row.stage,
      row.app_version,
      row.owner,
      row.repo,
      row.pr_number,
      row.head_sha,
      row.occurred_ms,
      row.recorded_ms,
      row.settlement,
      row.origin,
      row.attempts,
      overrides.state ?? "pending",
      overrides.nextAttemptMs ?? 0,
      CREATED_MS,
    );
}

function outboxRow(db: TestD1, eventId: string): {
  state: string;
  attempts: number;
  next_attempt_ms: number;
  sent_ms: number | null;
  last_error: string | null;
} {
  return db.raw
    .prepare("SELECT state, attempts, next_attempt_ms, sent_ms, last_error FROM review_signal_outbox WHERE event_id = ?")
    .get(eventId) as {
    state: string;
    attempts: number;
    next_attempt_ms: number;
    sent_ms: number | null;
    last_error: string | null;
  };
}

type QueueCall = { messages: Array<{ body: ReviewSignalBody; contentType?: string }> };

/** A recording queue double: the handler answers, every sendBatch call is captured. */
function stubQueue(handler: (call: QueueCall) => void | Promise<void> = () => {}): {
  queue: Queue<ReviewSignalBody>;
  calls: QueueCall[];
} {
  const calls: QueueCall[] = [];
  const queue = {
    send: async () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }),
    sendBatch: async (messages: Iterable<{ body: ReviewSignalBody; contentType?: string }>) => {
      const call: QueueCall = { messages: [...messages] };
      calls.push(call);
      await handler(call);
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    },
    metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }),
  } as unknown as Queue<ReviewSignalBody>;
  return { queue, calls };
}

type LogCall = { fields: ReviewSignalLogFields; msg?: string };

function captureLog(): { log: { warn: (fields: ReviewSignalLogFields, msg?: string) => void }; calls: LogCall[] } {
  const calls: LogCall[] = [];
  return { log: { warn: (fields, msg) => void calls.push({ fields, msg }) }, calls };
}

async function flush(
  db: TestD1,
  queue: Queue<ReviewSignalBody>,
  settings: ReviewSignalSettings = SETTINGS,
): Promise<{ sent: number; failed: number; exhausted: number }> {
  return flushReviewSignalOutbox(db, { queue }, settings, captureLog().log);
}

describe("buildReviewSignalBody", () => {
  test("a failure row becomes the exact review-result/v1 envelope", () => {
    expect(buildReviewSignalBody(ROW)).toEqual({
      body: {
        contract: "review-result/v1",
        event_id: "attempt-1",
        kind: "failure",
        cause: "review.output.invalid",
        stage: "pipeline",
        app_version: "1.5.1",
        pr: { repository: "acme/widgets", number: 7 },
        head_sha: HEAD,
        occurred_at: "2025-10-09T08:53:20.000Z",
        recorded_at: "2025-10-09T08:54:03.000Z",
        settlement: "settled",
        origin: "live",
      } satisfies ReviewSignalBody,
    });
  });

  test("a success carries no cause or stage, and an unresolved head becomes null", () => {
    const built = buildReviewSignalBody({
      ...ROW,
      kind: "success",
      cause: null,
      stage: null,
      head_sha: "",
      app_version: "unknown",
    });
    expect(built).toMatchObject({
      body: { kind: "success", cause: null, stage: null, head_sha: null, app_version: "unknown" },
    });
  });

  test("dead-lettered and unowned failures are valid shapes", () => {
    for (const settlement of ["dead-lettered", "unowned"] as const) {
      expect(buildReviewSignalBody({ ...ROW, settlement })).toMatchObject({ body: { settlement } });
    }
  });

  test("an event id the wire charset forbids is derived, never dropped", () => {
    // The real halt shape: no comment id, so `haltRowIdentity` is the JSON
    // delivery key and the id carries quotes, brackets and commas.
    const haltId = 'rf:paused:["123","acme","widgets",7,null,null,null,null,null,"app"]';
    const derived = `${DERIVED_EVENT_ID_PREFIX}${createHash("sha256").update(haltId).digest("hex")}`;
    expect(derived).toMatch(/^rf-sha256:[0-9a-f]{64}$/);
    expect(postableEventId(haltId)).toBe(derived);
    // Stable across passes: the producer idempotency key is the row's identity.
    expect(postableEventId(haltId)).toBe(derived);
    // Distinct delivery keys derive distinct ids.
    expect(postableEventId(haltId.replace('"123"', '"124"'))).not.toBe(derived);
    // A postable id is untouched.
    expect(postableEventId("attempt-1")).toBe("attempt-1");
    expect(postableEventId("rf:halt:comment:target:41")).toBe("rf:halt:comment:target:41");
    // The builder carries the derived id; every other field is unchanged.
    expect(buildReviewSignalBody({ ...ROW, event_id: haltId })).toMatchObject({
      body: { event_id: derived, pr: { repository: "acme/widgets", number: 7 }, head_sha: HEAD },
    });
  });

  test("every malformed row is refused with its closed token, never posted", () => {
    const cases: Array<[Partial<ReviewSignalRow>, ReviewSignalRefusal]> = [
      [{ kind: "other" }, "kind"],
      [{ cause: null }, "cause"],
      [{ cause: "review.invalid" }, "cause"],
      [{ kind: "success" }, "cause"],
      [{ stage: "Runner" }, "stage"],
      [{ stage: "a".repeat(33) }, "stage"],
      [{ app_version: "v1.5.1" }, "app-version"],
      [{ owner: "" }, "repository"],
      [{ owner: "Acme" }, "repository"],
      [{ repo: "" }, "repository"],
      [{ pr_number: 0 }, "pr-number"],
      [{ pr_number: 1_000_000_001 }, "pr-number"],
      [{ pr_number: 7.5 }, "pr-number"],
      [{ head_sha: "abc" }, "head-sha"],
      [{ head_sha: "A".repeat(40) }, "head-sha"],
      [{ occurred_ms: -1 }, "instant"],
      [{ occurred_ms: RECORDED_MS + 1 }, "instant"],
      [{ settlement: "other" }, "settlement"],
      [{ kind: "success", cause: null, settlement: "unowned" }, "settlement"],
      [{ origin: "later" }, "origin"],
    ];
    for (const [overrides, refusal] of cases) {
      expect(buildReviewSignalBody({ ...ROW, ...overrides })).toEqual({ refusal });
    }
  });
});

describe("flushReviewSignalOutbox", () => {
  test("a resolved sendBatch marks the row sent and enqueues the exact raw envelope", async () => {
    const db = createMigratedTestD1();
    insertRow(db);
    const { queue, calls } = stubQueue();
    const log = captureLog();

    const counts = await flushReviewSignalOutbox(db, { queue }, SETTINGS, log.log);

    expect(counts).toEqual({ sent: 1, failed: 0, exhausted: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.messages).toHaveLength(1);
    const built = buildReviewSignalBody(ROW);
    if (!("body" in built)) throw new Error("the fixture row must build");
    // Raw `ReviewSignalBody` as the message body — no wrapper envelope.
    expect(calls[0]!.messages[0]).toEqual({ body: built.body, contentType: "json" });
    expect(Object.keys(calls[0]!.messages[0]!.body).sort()).toEqual(Object.keys(built.body).sort());
    expect(outboxRow(db, "attempt-1")).toMatchObject({ state: "sent", attempts: 0, last_error: null });
    expect(outboxRow(db, "attempt-1").sent_ms).toEqual(expect.any(Number));
    expect(log.calls.map((call) => call.fields)).toEqual([
      { event: "review_signal_outbox", sent: 1, failed: 0, exhausted: 0 },
    ]);
  });

  test("a rejected sendBatch is a retry for every row in the chunk, and a quiet pass logs nothing", async () => {
    const db = createMigratedTestD1();
    insertRow(db);
    insertRow(db, { event_id: "attempt-2" });
    const { queue, calls } = stubQueue(() => {
      throw new Error("queue producer unavailable");
    });
    const log = captureLog();
    const before = Date.now();

    const counts = await flushReviewSignalOutbox(db, { queue }, SETTINGS, log.log);
    const after = Date.now();

    expect(counts).toEqual({ sent: 0, failed: 0, exhausted: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.messages).toHaveLength(2);
    expect(outboxRow(db, "attempt-1")).toMatchObject({ state: "pending", attempts: 1, last_error: null });
    expect(outboxRow(db, "attempt-2")).toMatchObject({ state: "pending", attempts: 1 });
    expect(outboxRow(db, "attempt-1").next_attempt_ms).toBeGreaterThanOrEqual(before + SETTINGS.retryMs);
    expect(outboxRow(db, "attempt-1").next_attempt_ms).toBeLessThanOrEqual(after + SETTINGS.retryMs);
    expect(log.calls).toEqual([]);
  });

  test("one backoff step doubles with the attempt count and never exceeds the six-hour ceiling", async () => {
    const db = createMigratedTestD1();
    insertRow(db, { event_id: "attempt-first", attempts: 0 });
    insertRow(db, { event_id: "attempt-second", attempts: 1 });
    const { queue } = stubQueue(() => {
      throw new Error("queue down");
    });
    const before = Date.now();
    await flush(db, queue);
    const after = Date.now();
    expect(outboxRow(db, "attempt-first").next_attempt_ms).toBeGreaterThanOrEqual(before + SETTINGS.retryMs);
    expect(outboxRow(db, "attempt-first").next_attempt_ms).toBeLessThanOrEqual(after + SETTINGS.retryMs);
    expect(outboxRow(db, "attempt-second").next_attempt_ms).toBeGreaterThanOrEqual(before + 2 * SETTINGS.retryMs);
    expect(outboxRow(db, "attempt-second").next_attempt_ms).toBeLessThanOrEqual(after + 2 * SETTINGS.retryMs);

    const ceilingDb = createMigratedTestD1();
    insertRow(ceilingDb, { attempts: 10 });
    const ceilingBefore = Date.now();
    await flush(ceilingDb, queue, { ...SETTINGS, maxAttempts: 20 });
    const row = outboxRow(ceilingDb, "attempt-1");
    expect(row.next_attempt_ms - ceilingBefore).toBeLessThanOrEqual(REVIEW_SIGNAL_RETRY_CEILING_MS + 1_000);
    expect(row.next_attempt_ms - ceilingBefore).toBeGreaterThan(REVIEW_SIGNAL_RETRY_CEILING_MS - 1_000);
  });

  test("the attempt cap files the row failed / exhausted", async () => {
    const db = createMigratedTestD1();
    insertRow(db, { attempts: 7 });
    const { queue } = stubQueue(() => {
      throw new Error("queue down");
    });
    const counts = await flush(db, queue);
    expect(counts).toEqual({ sent: 0, failed: 0, exhausted: 1 });
    expect(outboxRow(db, "attempt-1")).toMatchObject({
      state: "failed",
      attempts: 8,
      last_error: "exhausted",
    });
  });

  test("a malformed row is failed as invalid-row and never sent, while valid rows still enqueue", async () => {
    const db = createMigratedTestD1();
    insertRow(db, { event_id: "attempt-valid" });
    insertRow(db, { event_id: "attempt-bad", owner: "" });
    const { queue, calls } = stubQueue();

    const counts = await flush(db, queue);

    expect(counts).toEqual({ sent: 1, failed: 1, exhausted: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.messages.map((message) => message.body.event_id)).toEqual(["attempt-valid"]);
    expect(outboxRow(db, "attempt-bad")).toMatchObject({ state: "failed", last_error: "invalid-row" });
    expect(outboxRow(db, "attempt-valid").state).toBe("sent");
  });

  test("a halt row whose id is a JSON delivery key is enqueued under its derived id", async () => {
    const db = createMigratedTestD1();
    const haltId = 'rf:paused:["123","acme","widgets",7,null,null,null,null,null,"app"]';
    insertRow(db, { event_id: haltId });
    const { queue, calls } = stubQueue();

    expect(await flush(db, queue)).toEqual({ sent: 1, failed: 0, exhausted: 0 });
    const queued = calls[0]!.messages[0]!.body;
    // The derived id is computed here independently of the module under test.
    expect(queued.event_id).toBe(
      `${DERIVED_EVENT_ID_PREFIX}${createHash("sha256").update(haltId).digest("hex")}`,
    );
    expect(outboxRow(db, haltId)).toMatchObject({ state: "sent", last_error: null });
  });

  test("the cap bounds one pass, oldest due first, and leaves the rest pending", async () => {
    const db = createMigratedTestD1();
    insertRow(db, { event_id: "attempt-c", nextAttemptMs: 3 });
    insertRow(db, { event_id: "attempt-a", nextAttemptMs: 1 });
    insertRow(db, { event_id: "attempt-b", nextAttemptMs: 2 });
    const { queue, calls } = stubQueue();

    await flush(db, queue, { ...SETTINGS, outboxCap: 2 });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.messages.map((message) => message.body.event_id)).toEqual(["attempt-a", "attempt-b"]);
    expect(outboxRow(db, "attempt-a").state).toBe("sent");
    expect(outboxRow(db, "attempt-b").state).toBe("sent");
    expect(outboxRow(db, "attempt-c")).toMatchObject({ state: "pending", attempts: 0 });
  });

  test("sendBatch chunks at the 100-message queue limit and partial chunk failure retries only that chunk", async () => {
    const db = createMigratedTestD1();
    for (let index = 0; index < 105; index++) {
      insertRow(db, { event_id: `attempt-${String(index).padStart(3, "0")}` });
    }
    let call = 0;
    const { queue, calls } = stubQueue(() => {
      call += 1;
      if (call === 2) throw new Error("second chunk rejected");
    });

    const counts = await flush(db, queue, { ...SETTINGS, outboxCap: 105 });

    expect(calls.map((entry) => entry.messages.length)).toEqual([100, 5]);
    expect(counts).toEqual({ sent: 100, failed: 0, exhausted: 0 });
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM review_signal_outbox WHERE state = 'sent'").get(),
    ).toEqual({ n: 100 });
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM review_signal_outbox WHERE state = 'pending' AND attempts = 1").get(),
    ).toEqual({ n: 5 });
  });

  test("rows that are not due, or already at the cap, are not selected", async () => {
    const db = createMigratedTestD1();
    insertRow(db, { event_id: "attempt-later", nextAttemptMs: Date.now() + 60_000 });
    insertRow(db, { event_id: "attempt-capped", attempts: 8 });
    insertRow(db, { event_id: "attempt-sent", state: "sent" });
    const { queue, calls } = stubQueue();

    expect(await flush(db, queue)).toEqual({ sent: 0, failed: 0, exhausted: 0 });
    expect(calls).toHaveLength(0);
  });

  test("a quiet sweep logs nothing and never calls the queue", async () => {
    const db = createMigratedTestD1();
    const { queue, calls } = stubQueue();
    const log = captureLog();
    await flushReviewSignalOutbox(db, { queue }, SETTINGS, log.log);
    expect(calls).toHaveLength(0);
    expect(log.calls).toEqual([]);
  });

  test("a D1 fault degrades to one redacted warn and never throws", async () => {
    const log = captureLog();
    const { queue, calls } = stubQueue();
    const secret = "secret-value-1234567890";
    const brokenDb = {
      prepare: () => {
        throw new Error(`D1 unavailable: Authorization: Bearer ${secret}`);
      },
      batch: async () => [],
    };
    await flushReviewSignalOutbox(brokenDb as never, { queue }, SETTINGS, log.log);
    const failure = log.calls.at(-1)!;
    expect(failure.fields).toMatchObject({ event: "review_signal_outbox_failed" });
    if (!("detail" in failure.fields) || typeof failure.fields.detail !== "string") {
      throw new Error("expected a review_signal_outbox_failed detail field");
    }
    expect(failure.fields.detail).toContain(REDACTED);
    expect(failure.fields.detail).not.toContain(secret);
    expect(calls).toHaveLength(0);
  });
});

/**
 * The seven-day backfill (architecture §4.6): the three bounded statements, the
 * `unknown` version, the success restriction, the exclusions, and the
 * idempotency/box-resume properties that keep a repeated pass safe.
 */
describe("backfillReviewSignals", () => {
  const FROM_MS = Date.parse("2026-12-01T00:00:00.000Z");
  const TO_MS = Date.parse("2026-12-08T00:00:00.000Z");

  /** `review_failures.created_at` is the `YYYY-MM-DD HH:MM:SS` UTC contract. */
  function sqlInstant(ms: number): string {
    return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
  }

  function payloadJson(input: { owner?: string; repo?: string; prNumber?: number } = {}): string {
    return JSON.stringify({
      installation_id: 123,
      owner: input.owner ?? "Acme",
      repo: input.repo ?? "Widgets",
      pr_number: input.prNumber ?? 7,
      head_sha: null,
      action: "created",
      triggered_by: "pull_request",
      botRef: { appId: "app", botId: "bot" },
      targetId: "target",
    });
  }

  /** A handoff as a pre-0167 binary left it: settled at INSERT time, no trigger. */
  function seedSettledHandoff(
    db: TestD1,
    input: {
      attemptId: string;
      settledMs: number;
      effects: string[];
      createdMs?: number;
      owner?: string;
      repo?: string;
      prNumber?: number;
    },
  ): void {
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs
           (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms, settled_ms, settled_effects)
         VALUES (?, ?, ?, 'created', ?, ?, ?, ?)`,
      )
      .run(
        `delivery-${input.attemptId}`,
        input.attemptId,
        payloadJson({ owner: input.owner, repo: input.repo, prNumber: input.prNumber }),
        input.createdMs ?? input.settledMs - 60_000,
        input.settledMs,
        input.settledMs,
        JSON.stringify(input.effects),
      );
  }

  function seedFailureRecord(
    db: TestD1,
    input: { id: string; code?: string | null; stage?: string; headSha?: string; trackId?: string },
  ): void {
    db.raw
      .prepare(
        `INSERT INTO review_failures
           (id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id)
         VALUES (?, 123, 'Acme', 'Widgets', 7, ?, ?, 'detail', ?, ?)`,
      )
      .run(
        input.id,
        input.headSha ?? HEAD,
        input.stage ?? "pipeline",
        input.code === undefined ? "review.output.invalid" : input.code,
        input.trackId ?? input.id,
      );
  }

  function seedUnownedFailure(
    db: TestD1,
    input: {
      id: string;
      createdMs: number;
      stage?: string;
      code?: string | null;
      owner?: string;
      repo?: string;
      prNumber?: number;
      headSha?: string;
      trackId?: string;
    },
  ): void {
    db.raw
      .prepare(
        `INSERT INTO review_failures
           (id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, created_at)
         VALUES (?, 123, ?, ?, ?, ?, ?, 'detail', ?, ?, ?)`,
      )
      .run(
        input.id,
        input.owner ?? "Acme",
        input.repo ?? "Widgets",
        input.prNumber ?? 9,
        input.headSha ?? HEAD,
        input.stage ?? "pipeline",
        input.code === undefined ? "review.quota.exhausted" : input.code,
        input.trackId ?? input.id,
        sqlInstant(input.createdMs),
      );
  }

  function outbox(db: TestD1): Array<Record<string, unknown>> {
    return db.raw
      .query("SELECT * FROM review_signal_outbox ORDER BY event_id")
      .all() as Array<Record<string, unknown>>;
  }

  function backfill(db: TestD1, cap = 50, log = captureLog()): Promise<{
    settled_failures: number;
    successes: number;
    unowned_failures: number;
  }> {
    return backfillReviewSignals(db, { fromMs: FROM_MS, toMs: TO_MS, cap }, log.log);
  }

  test("backfills the settled failures inside the window with the unknown version", async () => {
    const db = createMigratedTestD1();
    seedSettledHandoff(db, { attemptId: "a-1", settledMs: FROM_MS + 1_000, effects: ["failure-row"] });
    seedFailureRecord(db, { id: "a-1" });
    seedSettledHandoff(db, { attemptId: "a-before", settledMs: FROM_MS - 1, effects: ["failure-row"] });
    seedFailureRecord(db, { id: "a-before" });
    seedSettledHandoff(db, { attemptId: "a-after", settledMs: TO_MS + 1, effects: ["failure-row"] });
    seedFailureRecord(db, { id: "a-after" });
    const before = Date.now();
    const log = captureLog();

    expect(await backfill(db, 50, log)).toEqual({ settled_failures: 1, successes: 0, unowned_failures: 0 });
    const after = Date.now();

    const rows = outbox(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event_id: "a-1",
      kind: "failure",
      cause: "review.output.invalid",
      stage: "pipeline",
      app_version: "unknown",
      owner: "acme",
      repo: "widgets",
      pr_number: 7,
      head_sha: HEAD,
      occurred_ms: FROM_MS + 1_000 - 60_000,
      recorded_ms: FROM_MS + 1_000,
      settlement: "settled",
      origin: "backfill",
      state: "pending",
      attempts: 0,
    });
    expect(rows[0]!.created_ms).toBeGreaterThanOrEqual(before);
    expect(rows[0]!.created_ms).toBeLessThanOrEqual(after);
    expect(rows[0]!.next_attempt_ms).toBe(rows[0]!.created_ms);
    expect(log.calls.at(-1)!.fields).toEqual({
      event: "review_signal_backfill",
      settled_failures: 1,
      successes: 0,
      unowned_failures: 0,
    });
  });

  test("records a success only for a pull request that carries a backfilled failure", async () => {
    const db = createMigratedTestD1();
    seedSettledHandoff(db, { attemptId: "f-1", settledMs: FROM_MS + 1_000, effects: ["failure-row"] });
    seedFailureRecord(db, { id: "f-1" });
    seedSettledHandoff(db, { attemptId: "s-1", settledMs: FROM_MS + 9_000, effects: ["publication"] });
    // A successful review of another pull request must not become a signal.
    seedSettledHandoff(db, {
      attemptId: "s-other",
      settledMs: FROM_MS + 9_000,
      effects: ["publication"],
      prNumber: 8,
    });

    expect(await backfill(db)).toEqual({ settled_failures: 1, successes: 1, unowned_failures: 0 });

    const rows = outbox(db);
    expect(rows.map((row) => [row.event_id, row.kind])).toEqual([
      ["f-1", "failure"],
      ["s-1", "success"],
    ]);
    expect(rows[1]).toMatchObject({
      cause: null,
      stage: null,
      head_sha: "",
      app_version: "unknown",
      origin: "backfill",
      occurred_ms: FROM_MS + 9_000 - 60_000,
      recorded_ms: FROM_MS + 9_000,
    });
  });

  test("pre-attempt failures are unowned; maintenance and attempt-owned rows are excluded", async () => {
    const db = createMigratedTestD1();
    seedUnownedFailure(db, { id: "u-1", createdMs: FROM_MS + 1_000 });
    seedUnownedFailure(db, { id: "u-late", createdMs: TO_MS + 1_000 });
    seedUnownedFailure(db, { id: "u-maint", createdMs: FROM_MS + 2_000, stage: "maintenance_deferred" });
    // Attempt-owned shapes: the settlement record and a `track_id` match.
    seedSettledHandoff(db, { attemptId: "owned-1", settledMs: FROM_MS + 3_000, effects: ["publication"] });
    seedFailureRecord(db, { id: "owned-1" });
    seedUnownedFailure(db, { id: "guard:42", createdMs: FROM_MS + 4_000, trackId: "owned-1" });
    // This fixture is fully migrated, so trigger (3) captured the unowned row as a
    // LIVE signal at insert time. The backfill models the pre-0167 history it
    // exists for: the same facts with no outbox row yet.
    db.raw.prepare("DELETE FROM review_signal_outbox").run();

    expect(await backfill(db)).toEqual({ settled_failures: 0, successes: 0, unowned_failures: 1 });

    const rows = outbox(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event_id: "rf:u-1",
      kind: "failure",
      cause: "review.quota.exhausted",
      stage: "pipeline",
      app_version: "unknown",
      owner: "acme",
      repo: "widgets",
      pr_number: 9,
      head_sha: HEAD,
      settlement: "unowned",
      origin: "backfill",
    });
  });

  test("a parse-failure degraded publication is backfilled as a failure with its snapshotted cause", async () => {
    const db = createMigratedTestD1();
    seedSettledHandoff(db, { attemptId: "pub-parse", settledMs: FROM_MS + 1_000, effects: ["publication"] });
    seedFailureRecord(db, {
      id: "pub-parse:parse",
      stage: "parse",
      code: "review.output.invalid",
      trackId: "pub-parse",
    });

    expect(await backfill(db)).toEqual({ settled_failures: 1, successes: 0, unowned_failures: 0 });

    const rows = outbox(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event_id: "pub-parse",
      kind: "failure",
      cause: "review.output.invalid",
      stage: "parse",
      head_sha: HEAD,
      settlement: "settled",
      origin: "backfill",
      app_version: "unknown",
    });
  });

  test("a later failed attempt on an already-backfilled PR is not stolen by the success pass", async () => {
    const db = createMigratedTestD1();
    // An earlier terminally failed attempt on PR 7.
    seedSettledHandoff(db, { attemptId: "old-failure", settledMs: FROM_MS + 1_000, effects: ["failure-row"] });
    seedFailureRecord(db, { id: "old-failure" });
    // A LATER attempt on the same PR: publication-only settlement, parse evidence.
    seedSettledHandoff(db, { attemptId: "later-parse", settledMs: FROM_MS + 5_000, effects: ["publication"] });
    seedFailureRecord(db, {
      id: "later-parse:parse",
      stage: "parse",
      code: "review.output.invalid",
      trackId: "later-parse",
    });

    // cap 1: pass 1 lands the older failure; the success statement must not take
    // the later attempt (it carries parse evidence) even though the PR now has a
    // backfilled failure.
    expect(await backfill(db, 1)).toEqual({ settled_failures: 1, successes: 0, unowned_failures: 0 });
    expect(outbox(db).map((row) => row.event_id)).toEqual(["old-failure"]);

    // pass 2 resumes the backlog with that attempt as a FAILURE, not a success.
    expect(await backfill(db, 1)).toEqual({ settled_failures: 1, successes: 0, unowned_failures: 0 });
    expect(outbox(db).map((row) => [row.event_id, row.kind, row.cause])).toEqual([
      ["later-parse", "failure", "review.output.invalid"],
      ["old-failure", "failure", "review.output.invalid"],
    ]);

    expect(await backfill(db, 1)).toEqual({ settled_failures: 0, successes: 0, unowned_failures: 0 });
  });

  test("a repeated pass writes nothing, and a live row blocks its backfill twin", async () => {
    const db = createMigratedTestD1();
    seedSettledHandoff(db, { attemptId: "a-1", settledMs: FROM_MS + 1_000, effects: ["failure-row"] });
    seedFailureRecord(db, { id: "a-1" });
    seedSettledHandoff(db, { attemptId: "a-2", settledMs: FROM_MS + 2_000, effects: ["failure-row"] });
    seedFailureRecord(db, { id: "a-2" });
    // The trigger already captured `a-2` as a live signal.
    db.raw
      .prepare(
        `INSERT INTO review_signal_outbox
           (event_id, kind, cause, stage, app_version, owner, repo, pr_number, head_sha,
            occurred_ms, recorded_ms, settlement, origin, next_attempt_ms, created_ms)
         VALUES ('a-2', 'failure', 'review.output.invalid', 'pipeline', '1.5.1', 'acme', 'widgets', 7, ?,
                 1, 2, 'settled', 'live', 1, 2)`,
      )
      .run(HEAD);

    expect(await backfill(db)).toEqual({ settled_failures: 1, successes: 0, unowned_failures: 0 });
    expect(await backfill(db)).toEqual({ settled_failures: 0, successes: 0, unowned_failures: 0 });

    const rows = outbox(db);
    expect(rows.map((row) => [row.event_id, row.origin, row.app_version])).toEqual([
      ["a-1", "backfill", "unknown"],
      ["a-2", "live", "1.5.1"],
    ]);
  });

  test("the cap bounds one pass and the next pass resumes the remaining backlog", async () => {
    const db = createMigratedTestD1();
    for (const [attemptId, offset] of [
      ["a-1", 1_000],
      ["a-2", 2_000],
      ["a-3", 3_000],
    ] as const) {
      seedSettledHandoff(db, { attemptId, settledMs: FROM_MS + offset, effects: ["failure-row"] });
      seedFailureRecord(db, { id: attemptId });
    }

    expect(await backfill(db, 2)).toEqual({ settled_failures: 2, successes: 0, unowned_failures: 0 });
    expect(outbox(db).map((row) => row.event_id)).toEqual(["a-1", "a-2"]);
    expect(await backfill(db, 2)).toEqual({ settled_failures: 1, successes: 0, unowned_failures: 0 });
    expect(outbox(db).map((row) => row.event_id)).toEqual(["a-1", "a-2", "a-3"]);
    expect(await backfill(db, 2)).toEqual({ settled_failures: 0, successes: 0, unowned_failures: 0 });
  });

  test("the backfill excludes every REVIEW_HALT_CODES member from settled and unowned failures", async () => {
    const db = createMigratedTestD1();
    for (const [index, code] of REVIEW_HALT_CODES.entries()) {
      seedSettledHandoff(db, {
        attemptId: `halt-a-${index}`,
        settledMs: FROM_MS + 1_000 + index,
        effects: ["failure-row"],
      });
      seedFailureRecord(db, { id: `halt-a-${index}`, code });
      seedUnownedFailure(db, { id: `halt-u-${index}`, createdMs: FROM_MS + 2_000 + index, code });
    }
    seedUnownedFailure(db, {
      id: "control-u",
      createdMs: FROM_MS + 9_000,
      code: "review.delivery.quota_exhausted",
    });
    // Model the pre-0171 history the backfill exists for: facts with no outbox row.
    db.raw.prepare("DELETE FROM review_signal_outbox").run();

    expect(await backfill(db)).toEqual({ settled_failures: 0, successes: 0, unowned_failures: 1 });
    const rows = outbox(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event_id: "rf:control-u",
      cause: "review.delivery.quota_exhausted",
      origin: "backfill",
    });
  });

  test("the live triggers suppress every REVIEW_HALT_CODES member across settled, dead-lettered and unowned failures", () => {
    const db = createMigratedTestD1();
    const insertOpen = db.raw.prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
       VALUES (?, ?, ?, 'created', ?, ?)`,
    );
    const settle = db.raw.prepare(
      "UPDATE review_attempt_handoffs SET settled_ms = ?, settled_effects = ? WHERE attempt_id = ?",
    );
    const deadLetter = db.raw.prepare(
      "UPDATE review_attempt_handoffs SET settlement_dead_letter = ? WHERE attempt_id = ?",
    );
    for (const [index, code] of REVIEW_HALT_CODES.entries()) {
      const settledId = `halt-trigger-settled-${index}`;
      insertOpen.run(`delivery-${settledId}`, settledId, payloadJson(), FROM_MS + index, FROM_MS + index);
      seedFailureRecord(db, { id: settledId, code });
      settle.run(FROM_MS + 10 + index, JSON.stringify(["failure-row"]), settledId);

      const deadId = `halt-trigger-dead-${index}`;
      insertOpen.run(`delivery-${deadId}`, deadId, payloadJson(), FROM_MS + index, FROM_MS + index);
      seedFailureRecord(db, { id: deadId, code });
      deadLetter.run("claim-stamp-unowned", deadId);

      seedUnownedFailure(db, {
        id: `halt-trigger-unowned-${index}`,
        createdMs: FROM_MS + 100 + index,
        code,
      });
    }
    // Control rows prove each live trigger path still writes a signal.
    for (const [attemptId, effects] of [
      ["control-trigger-settled", ["failure-row"]],
      ["control-trigger-dead", null],
    ] as const) {
      insertOpen.run(
        `delivery-${attemptId}`,
        attemptId,
        payloadJson(),
        FROM_MS,
        FROM_MS,
      );
      seedFailureRecord(db, { id: attemptId, code: "review.output.invalid" });
      if (effects === null) deadLetter.run("claim-stamp-unowned", attemptId);
      else settle.run(FROM_MS + 1, JSON.stringify(effects), attemptId);
    }
    seedUnownedFailure(db, {
      id: "control-trigger-unowned",
      createdMs: FROM_MS + 2,
      code: "review.delivery.quota_exhausted",
    });

    expect(outbox(db).map((row) => row.event_id)).toEqual([
      "control-trigger-dead",
      "control-trigger-settled",
      "rf:control-trigger-unowned",
    ]);
  });

  test("a D1 fault degrades to one redacted warn and writes nothing", async () => {
    const log = captureLog();
    const secret = "secret-value-1234567890";
    const broken = {
      prepare() {
        throw new Error(`D1 unavailable: Authorization: Bearer ${secret}`);
      },
      batch: async () => [],
    };
    expect(
      await backfillReviewSignals(broken as never, { fromMs: FROM_MS, toMs: TO_MS, cap: 50 }, log.log),
    ).toEqual({ settled_failures: 0, successes: 0, unowned_failures: 0 });
    const failure = log.calls.at(-1)!;
    expect(failure.fields).toMatchObject({ event: "review_signal_outbox_failed" });
    if (!("detail" in failure.fields) || typeof failure.fields.detail !== "string") {
      throw new Error("expected a review_signal_outbox_failed detail field");
    }
    expect(failure.fields.detail).toContain(REDACTED);
    expect(failure.fields.detail).not.toContain(secret);
  });
});
