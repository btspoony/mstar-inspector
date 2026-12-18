/**
 * The review-result signal lane and its wire contract.
 *
 * Every acknowledgement class the receiver can answer is pinned here: only the
 * exact `{"accepted":true,"event_id":"…"}` body is a delivery, a rolled-back
 * receiver's SPA `200` is a retry, a permanent 4xx fails the row, and every
 * transient answer takes one bounded backoff step until the cap. The lane must
 * never throw, and neither the source token nor the endpoint may reach a log.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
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

const URL = "https://console.example.com/signals";
const TOKEN = "signal_test_source_token_000000000000";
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

const SETTINGS: ReviewSignalSettings = { ...REVIEW_SIGNAL_DEFAULT_SETTINGS, webhookTimeoutMs: 250 };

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

type FetchCall = { url: string; init: RequestInit };

/** A recording fetch double: the handler answers, every call is captured. */
function stubFetch(handler: (call: FetchCall) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function accepted(status = 202): Response {
  return new Response(JSON.stringify({ accepted: true, event_id: "d3a0d3f4-0000-4000-8000-000000000000" }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type LogCall = { fields: ReviewSignalLogFields; msg?: string };

function captureLog(): { log: { warn: (fields: ReviewSignalLogFields, msg?: string) => void }; calls: LogCall[] } {
  const calls: LogCall[] = [];
  return { log: { warn: (fields, msg) => void calls.push({ fields, msg }) }, calls };
}

async function flush(
  db: TestD1,
  fetchImpl: typeof fetch,
  settings: ReviewSignalSettings = SETTINGS,
): Promise<{ sent: number; failed: number; exhausted: number }> {
  return flushReviewSignalOutbox(
    db,
    { url: URL, token: TOKEN, fetchImpl },
    settings,
    captureLog().log,
  );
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
  test("the exact accepted body marks the row sent and posts the envelope with the source token", async () => {
    const db = createMigratedTestD1();
    insertRow(db);
    const { fetchImpl, calls } = stubFetch(() => accepted());
    const log = captureLog();

    const counts = await flushReviewSignalOutbox(db, { url: URL, token: TOKEN, fetchImpl }, SETTINGS, log.log);

    expect(counts).toEqual({ sent: 1, failed: 0, exhausted: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(URL);
    expect(calls[0]!.init.method).toBe("POST");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    expect((calls[0]!.init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    const built = buildReviewSignalBody(ROW);
    if (!("body" in built)) throw new Error("the fixture row must build");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(built.body);
    expect(outboxRow(db, "attempt-1")).toMatchObject({ state: "sent", attempts: 0, last_error: null });
    expect(outboxRow(db, "attempt-1").sent_ms).toEqual(expect.any(Number));
    expect(log.calls.map((call) => call.fields)).toEqual([
      { event: "review_signal_outbox", sent: 1, failed: 0, exhausted: 0 },
    ]);
  });

  test("a 2xx that is the SPA index.html is a retry, never a delivery", async () => {
    const db = createMigratedTestD1();
    insertRow(db);
    const { fetchImpl } = stubFetch(
      () => new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    const before = Date.now();

    const counts = await flush(db, fetchImpl);
    const after = Date.now();

    expect(counts).toEqual({ sent: 0, failed: 0, exhausted: 0 });
    const row = outboxRow(db, "attempt-1");
    expect(row).toMatchObject({ state: "pending", attempts: 1, sent_ms: null, last_error: null });
    expect(row.next_attempt_ms).toBeGreaterThanOrEqual(before + SETTINGS.retryMs);
    expect(row.next_attempt_ms).toBeLessThanOrEqual(after + SETTINGS.retryMs);
  });

  test("a 2xx with a different JSON body is a retry too", async () => {
    const db = createMigratedTestD1();
    insertRow(db);
    const { fetchImpl } = stubFetch(() => Response.json({ accepted: true }, { status: 202 }));
    await flush(db, fetchImpl);
    expect(outboxRow(db, "attempt-1")).toMatchObject({ state: "pending", attempts: 1 });
  });

  test("a permanent rejection files the row failed with the Console's category token", async () => {
    const db = createMigratedTestD1();
    insertRow(db);
    insertRow(db, { event_id: "attempt-2" });
    insertRow(db, { event_id: "attempt-3" });
    const categories = new Map([
      [400, Response.json({ category: "invalid-cause" }, { status: 400 })],
      [413, Response.json({}, { status: 413 })],
      [422, new Response("not json", { status: 422 })],
    ]);
    let index = 0;
    const { fetchImpl } = stubFetch(() => {
      const response = [...categories.values()][index++]!;
      return response;
    });

    await flush(db, fetchImpl);

    expect(outboxRow(db, "attempt-1")).toMatchObject({
      state: "failed",
      last_error: "http 400 invalid-cause",
      attempts: 0,
    });
    // A missing or unreadable category degrades to the fixed `unknown` token,
    // never to server text.
    expect(outboxRow(db, "attempt-2").last_error).toBe("http 413 unknown");
    expect(outboxRow(db, "attempt-3").last_error).toBe("http 422 unknown");
  });

  test("401, 429 and 5xx are transient: one backoff step, doubling with the attempt count", async () => {
    const db = createMigratedTestD1();
    insertRow(db, { event_id: "attempt-first", attempts: 0 });
    insertRow(db, { event_id: "attempt-second", attempts: 1 });
    for (const status of [401]) {
      const { fetchImpl } = stubFetch(() => new Response(null, { status }));
      const before = Date.now();
      await flush(db, fetchImpl);
      const after = Date.now();
      expect(outboxRow(db, "attempt-first").next_attempt_ms).toBeGreaterThanOrEqual(before + SETTINGS.retryMs);
      expect(outboxRow(db, "attempt-first").next_attempt_ms).toBeLessThanOrEqual(after + SETTINGS.retryMs);
      expect(outboxRow(db, "attempt-second").next_attempt_ms).toBeGreaterThanOrEqual(before + 2 * SETTINGS.retryMs);
      expect(outboxRow(db, "attempt-second").next_attempt_ms).toBeLessThanOrEqual(after + 2 * SETTINGS.retryMs);
    }
    for (const status of [429, 500, 503]) {
      const retryDb = createMigratedTestD1();
      insertRow(retryDb);
      const { fetchImpl } = stubFetch(() => new Response(null, { status }));
      await flush(retryDb, fetchImpl);
      expect(outboxRow(retryDb, "attempt-1")).toMatchObject({ state: "pending", attempts: 1 });
    }
  });

  test("a network throw is a retry for every row it hits, and a quiet pass logs nothing", async () => {
    const db = createMigratedTestD1();
    insertRow(db);
    insertRow(db, { event_id: "attempt-2" });
    const { fetchImpl, calls } = stubFetch(() => {
      throw new Error(`connect failed for ${URL} using ${TOKEN}`);
    });
    const log = captureLog();

    const counts = await flushReviewSignalOutbox(db, { url: URL, token: TOKEN, fetchImpl }, SETTINGS, log.log);

    expect(counts).toEqual({ sent: 0, failed: 0, exhausted: 0 });
    expect(calls).toHaveLength(2);
    expect(outboxRow(db, "attempt-1")).toMatchObject({ state: "pending", attempts: 1, last_error: null });
    expect(outboxRow(db, "attempt-2")).toMatchObject({ state: "pending", attempts: 1 });
    expect(log.calls).toEqual([]);
  });

  test("a thrown fetch is a retry and a D1 row fault degrades to one redacted warn", async () => {
    const db = createMigratedTestD1();
    insertRow(db);
    const { fetchImpl } = stubFetch(() => {
      throw new Error(`network down: ${URL} rejected ${TOKEN}`);
    });
    const log = captureLog();

    await flushReviewSignalOutbox(db, { url: URL, token: TOKEN, fetchImpl }, SETTINGS, log.log);
    expect(outboxRow(db, "attempt-1")).toMatchObject({ state: "pending", attempts: 1 });

    // A store that throws mid-row: the lane answers a warn, never an exception.
    const brokenDb = {
      prepare: () => {
        throw new Error(`D1 unavailable for ${URL} token ${TOKEN}`);
      },
      batch: async () => [],
    };
    await flushReviewSignalOutbox(
      brokenDb as never,
      { url: URL, token: TOKEN, fetchImpl },
      SETTINGS,
      log.log,
    );
    const failure = log.calls.at(-1)!;
    expect(failure.fields).toMatchObject({ event: "review_signal_outbox_failed" });
    const detail = (failure.fields as { detail: string }).detail;
    expect(detail).toContain(REDACTED);
    expect(detail).not.toContain(TOKEN);
    expect(detail).not.toContain(URL);
  });

  test("the attempt cap files the row failed / exhausted", async () => {
    const db = createMigratedTestD1();
    insertRow(db, { attempts: 7 });
    const { fetchImpl } = stubFetch(() => new Response(null, { status: 503 }));
    const counts = await flush(db, fetchImpl);
    expect(counts).toEqual({ sent: 0, failed: 0, exhausted: 1 });
    expect(outboxRow(db, "attempt-1")).toMatchObject({
      state: "failed",
      attempts: 8,
      last_error: "exhausted",
    });
  });

  test("one backoff step never exceeds the six-hour ceiling", async () => {
    const db = createMigratedTestD1();
    insertRow(db, { attempts: 10 });
    const { fetchImpl } = stubFetch(() => new Response(null, { status: 503 }));
    const before = Date.now();
    await flush(db, fetchImpl, { ...SETTINGS, maxAttempts: 20 });
    const row = outboxRow(db, "attempt-1");
    expect(row.next_attempt_ms - before).toBeLessThanOrEqual(REVIEW_SIGNAL_RETRY_CEILING_MS + 1_000);
    expect(row.next_attempt_ms - before).toBeGreaterThan(REVIEW_SIGNAL_RETRY_CEILING_MS - 1_000);
  });

  test("a halt row whose id is a JSON delivery key is posted under its derived id", async () => {
    const db = createMigratedTestD1();
    const haltId = 'rf:paused:["123","acme","widgets",7,null,null,null,null,null,"app"]';
    insertRow(db, { event_id: haltId });
    const { fetchImpl, calls } = stubFetch(() => accepted());

    expect(await flush(db, fetchImpl)).toEqual({ sent: 1, failed: 0, exhausted: 0 });
    const posted = JSON.parse(String(calls[0]!.init.body)) as { event_id: string };
    // The derived id is computed here independently of the module under test.
    expect(posted.event_id).toBe(
      `${DERIVED_EVENT_ID_PREFIX}${createHash("sha256").update(haltId).digest("hex")}`,
    );
    expect(outboxRow(db, haltId)).toMatchObject({ state: "sent", last_error: null });
  });

  test("a malformed row is failed as invalid-row without a POST", async () => {
    const db = createMigratedTestD1();
    insertRow(db, { owner: "" });
    const { fetchImpl, calls } = stubFetch(() => accepted());

    const counts = await flush(db, fetchImpl);

    expect(counts).toEqual({ sent: 0, failed: 1, exhausted: 0 });
    expect(calls).toHaveLength(0);
    expect(outboxRow(db, "attempt-1")).toMatchObject({ state: "failed", last_error: "invalid-row" });
  });

  test("the cap bounds one pass, oldest due first, and leaves the rest pending", async () => {
    const db = createMigratedTestD1();
    insertRow(db, { event_id: "attempt-c", nextAttemptMs: 3 });
    insertRow(db, { event_id: "attempt-a", nextAttemptMs: 1 });
    insertRow(db, { event_id: "attempt-b", nextAttemptMs: 2 });
    const { fetchImpl, calls } = stubFetch(() => accepted());

    await flush(db, fetchImpl, { ...SETTINGS, outboxCap: 2 });

    expect(calls).toHaveLength(2);
    expect(outboxRow(db, "attempt-a").state).toBe("sent");
    expect(outboxRow(db, "attempt-b").state).toBe("sent");
    expect(outboxRow(db, "attempt-c")).toMatchObject({ state: "pending", attempts: 0 });
  });

  test("rows that are not due, or already at the cap, are not selected", async () => {
    const db = createMigratedTestD1();
    insertRow(db, { event_id: "attempt-later", nextAttemptMs: Date.now() + 60_000 });
    insertRow(db, { event_id: "attempt-capped", attempts: 8 });
    insertRow(db, { event_id: "attempt-sent", state: "sent" });
    const { fetchImpl, calls } = stubFetch(() => accepted());

    expect(await flush(db, fetchImpl)).toEqual({ sent: 0, failed: 0, exhausted: 0 });
    expect(calls).toHaveLength(0);
  });

  test("a quiet sweep logs nothing", async () => {
    const db = createMigratedTestD1();
    const { fetchImpl, calls } = stubFetch(() => accepted());
    const log = captureLog();
    await flushReviewSignalOutbox(db, { url: URL, token: TOKEN, fetchImpl }, SETTINGS, log.log);
    expect(calls).toHaveLength(0);
    expect(log.calls).toEqual([]);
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
    return backfillReviewSignals(db, { url: URL, token: TOKEN }, { fromMs: FROM_MS, toMs: TO_MS, cap }, log.log);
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

  test("a D1 fault degrades to one redacted warn and writes nothing", async () => {
    const log = captureLog();
    const broken = {
      prepare() {
        throw new Error(`D1 unavailable at ${URL} with ${TOKEN}`);
      },
      batch: async () => [],
    };
    expect(
      await backfillReviewSignals(broken as never, { url: URL, token: TOKEN }, { fromMs: FROM_MS, toMs: TO_MS, cap: 50 }, log.log),
    ).toEqual({ settled_failures: 0, successes: 0, unowned_failures: 0 });
    const failure = log.calls.at(-1)!;
    expect(failure.fields).toMatchObject({ event: "review_signal_outbox_failed" });
    const detail = (failure.fields as { detail: string }).detail;
    expect(detail).toContain(REDACTED);
    expect(detail).not.toContain(TOKEN);
    expect(detail).not.toContain(URL);
  });
});
