/**
 * The review-result signal lane and its wire contract.
 *
 * Every acknowledgement class the Console can answer is pinned here: only the
 * exact `{"accepted":true,"event_id":"…"}` body is a delivery, a rolled-back
 * Console's SPA `200` is a retry, a permanent 4xx fails the row, and every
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
  flushReviewSignalOutbox,
  type ReviewSignalLogFields,
  type ReviewSignalSettings,
} from "../../src/worker/review-signals";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const URL = "https://console.example.com/signals";
const TOKEN = "mos_signal_source_token_000000000000";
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
