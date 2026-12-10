import { describe, expect, spyOn, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import {
  appendAttemptEvents,
  appendSettlementFinished,
  pruneAttemptEvents,
  readAttemptEvents,
  readDeliveryEvents,
} from "../../src/store/attempt-log-store";
import {
  ATTEMPT_LOG_RETENTION_DAYS,
  ATTEMPT_MAX_CHUNKS,
  ATTEMPT_MAX_EVENTS,
  EVENT_WRITE_WAIT_MS,
  PRUNE_BATCH_ROWS,
  type AttemptEventInput,
} from "../../src/contracts/log-event";
import type { D1Like } from "../../src/store/types";

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;
/** Four marker slots (events, chunks, backfill, handoff) are reserved inside the 512-row cap. */
const ORDINARY_CAP = ATTEMPT_MAX_EVENTS - 4;
const ATTEMPT = "attempt-a";
const OTHER = "attempt-b";
const DELIVERY = "delivery-a";

function seedHandoff(db: TestD1, attemptId: string, deliveryKey: string): void {
  db.raw
    .prepare(
      `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
       VALUES (?, ?, '{}', 'created', ?, ?)`,
    )
    .run(deliveryKey, attemptId, NOW, NOW);
}

function stepEvent(
  attemptId: string | null,
  tsMs: number,
  overrides: Partial<AttemptEventInput> = {},
): AttemptEventInput {
  return {
    source: "workflow",
    event: "workflow_step_started",
    attempt_id: attemptId,
    data: { step: "review", step_attempt: 1 },
    ts_ms: tsMs,
    ...overrides,
  };
}

function chunkEvent(
  attemptId: string | null,
  tsMs: number,
  content = "chunk",
  deliveryKey: string | null = null,
): AttemptEventInput {
  return {
    source: "sandbox",
    event: "sandbox_output",
    attempt_id: attemptId,
    delivery_key: deliveryKey,
    content,
    ts_ms: tsMs,
  };
}

function rowsOf(
  db: TestD1,
  sql: string,
  ...args: Array<string | number | null>
): Array<Record<string, unknown>> {
  return db.raw.prepare(sql).all(...args) as Array<Record<string, unknown>>;
}

function markersOf(
  db: TestD1,
  attemptId: string,
): Array<{ cut: string; limit: number; events: number }> {
  return rowsOf(
    db,
    `SELECT data_json FROM review_attempt_events
      WHERE attempt_id = ? AND event = 'log_budget_exhausted'
      ORDER BY json_extract(data_json, '$.cut')`,
    attemptId,
  ).map((row) => JSON.parse(row.data_json as string) as { cut: string; limit: number; events: number });
}

function seedOrdinaryRows(db: TestD1, attemptId: string, count: number): void {
  const insert = db.raw.prepare(
    `INSERT INTO review_attempt_events (attempt_id, ts_ms, source, event, data_json)
     VALUES (?, ?, 'workflow', 'workflow_step_started', '{"step":"review"}')`,
  );
  db.raw.run("BEGIN");
  for (let index = 0; index < count; index += 1) insert.run(attemptId, NOW + index);
  db.raw.run("COMMIT");
}

/** D1 has one writer; this wrapper serializes batches so overlapping callers behave as in production. */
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

const MIRROR_KEYS = [
  "attempt_id",
  "delivery_key",
  "duration_ms",
  "error_code",
  "event",
  "log_type",
  "outcome",
  "phase",
  "source",
  "stage",
  "ts",
  "workflow_instance",
];

function captureMirror(): { records: Record<string, unknown>[]; restore: () => void } {
  const records: Record<string, unknown>[] = [];
  const sink = spyOn(console, "log").mockImplementation((record: unknown) => {
    if (typeof record === "object" && record !== null) records.push(record as Record<string, unknown>);
  });
  return { records, restore: () => sink.mockRestore() };
}

describe("appendAttemptEvents Workers Logs mirror", () => {
  test("mirrors one compact object per validated event and omits data/content", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const mirror = captureMirror();
    try {
      const written = await appendAttemptEvents(db, [
        stepEvent(ATTEMPT, NOW, { data: { step: "review", step_attempt: 1, prompt: "not-mirrored" } }),
        chunkEvent(ATTEMPT, NOW + 1, "stream-content"),
      ]);
      // The D1 write result is unchanged by the mirror.
      expect(written).toBe(2);
      expect(mirror.records).toHaveLength(2);
      const [step, chunk] = mirror.records;
      expect(Object.keys(step!).sort()).toEqual(MIRROR_KEYS);
      expect(step).toEqual({
        log_type: "review_attempt_event",
        attempt_id: ATTEMPT,
        delivery_key: null,
        workflow_instance: null,
        ts: new Date(NOW).toISOString(),
        source: "workflow",
        event: "workflow_step_started",
        phase: null,
        stage: null,
        outcome: null,
        error_code: null,
        duration_ms: null,
      });
      expect("content" in (chunk as Record<string, unknown>)).toBe(false);
      expect(JSON.stringify(mirror.records)).not.toContain("not-mirrored");
      expect(JSON.stringify(mirror.records)).not.toContain("stream-content");

      // The canonical D1 rows still carry the full event.
      const rows = await readAttemptEvents(db, ATTEMPT);
      expect(rows).toHaveLength(2);
      expect(rows[0]?.data.prompt).toBe("not-mirrored");
      expect(rows[1]?.content).toBe("stream-content");
    } finally {
      mirror.restore();
    }
  });

  test("projects exactly the allowlisted teardown fields and no observation content", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const mirror = captureMirror();
    try {
      expect(
        await appendAttemptEvents(db, [
          {
            source: "sandbox",
            event: "sandbox_teardown",
            attempt_id: ATTEMPT,
            ts_ms: NOW,
            data: {
              result: "destroyed",
              retention: "retained",
              inflight_released: true,
              process_state: "exited",
              stop_reason: "exited",
              observation_complete: true,
              stdout_tail: "must-not-mirror",
            },
          },
        ]),
      ).toBe(1);
    } finally {
      mirror.restore();
    }

    expect(mirror.records).toHaveLength(1);
    expect(mirror.records[0]).toEqual({
      log_type: "review_attempt_event",
      attempt_id: ATTEMPT,
      delivery_key: null,
      workflow_instance: null,
      ts: new Date(NOW).toISOString(),
      source: "sandbox",
      event: "sandbox_teardown",
      phase: null,
      stage: null,
      outcome: null,
      error_code: null,
      duration_ms: null,
      result: "destroyed",
      retention: "retained",
      inflight_released: true,
    });
    expect(JSON.stringify(mirror.records)).not.toContain("must-not-mirror");
    expect(JSON.stringify(mirror.records)).not.toContain("exited");
    // D1 stays canonical: the whole event, observation fields included.
    const rows = await readAttemptEvents(db, ATTEMPT);
    expect(rows[0]?.data).toMatchObject({ process_state: "exited", stdout_tail: "must-not-mirror" });
  });

  test("a refused event is not mirrored", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const mirror = captureMirror();
    try {
      const written = await appendAttemptEvents(db, [
        { ...stepEvent(ATTEMPT, NOW), event: "not_a_catalog_event" as never },
      ]);
      expect(written).toBe(0);
      expect(mirror.records).toHaveLength(0);
    } finally {
      mirror.restore();
    }
  });

  test("projects identifiers redacted while D1 keeps the canonical values", async () => {
    const db = createMigratedTestD1();
    const secret = "delivery-secret-9f3a2b7c1d";
    const shaped = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
    const attemptId = `att-${secret}`;
    const deliveryKey = `key-${secret}`;
    const mirror = captureMirror();
    try {
      const written = await appendAttemptEvents(db, [
        stepEvent(attemptId, NOW, {
          delivery_key: deliveryKey,
          workflow_instance: shaped,
          secrets: [secret],
        }),
      ]);
      expect(written).toBe(1);
      expect(mirror.records).toHaveLength(1);
      const [record] = mirror.records;
      // Exact secret, then secret shape; the projection never emits either.
      expect(record!.attempt_id).toBe("att-[REDACTED]");
      expect(record!.delivery_key).toBe("key-[REDACTED]");
      expect(record!.workflow_instance).toBe("[REDACTED]");
      expect(JSON.stringify(record)).not.toContain(secret);
      expect(JSON.stringify(record)).not.toContain(shaped);
    } finally {
      mirror.restore();
    }
    // The canonical D1 identifiers are unchanged.
    expect(
      rowsOf(
        db,
        "SELECT attempt_id, delivery_key, workflow_instance FROM review_attempt_events",
      ),
    ).toEqual([{ attempt_id: attemptId, delivery_key: deliveryKey, workflow_instance: shaped }]);
  });

  test("a slow mirror sink never suppresses the dispatched write", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const order: string[] = [];
    const writing: D1Like = {
      prepare: (query) => db.prepare(query),
      batch: (statements) => {
        order.push("write");
        return db.batch(statements);
      },
    };
    let clock = NOW;
    const now = spyOn(Date, "now").mockImplementation(() => clock);
    const log = spyOn(console, "log").mockImplementation(() => {
      order.push("mirror");
      // The sink alone spends the whole write budget.
      clock += EVENT_WRITE_WAIT_MS + 1;
    });
    let written = 0;
    try {
      written = await appendAttemptEvents(writing, [stepEvent(ATTEMPT, NOW)]);
    } finally {
      log.mockRestore();
      now.mockRestore();
    }
    expect(order.slice(0, 2)).toEqual(["write", "mirror"]);
    expect(written).toBe(1);
    expect(rowsOf(db, "SELECT attempt_id FROM review_attempt_events")).toEqual([
      { attempt_id: ATTEMPT },
    ]);
  });
});

describe("appendAttemptEvents / readAttemptEvents", () => {
  test("writes a batch and reads it back in (ts_ms, id) order", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const written = await appendAttemptEvents(db, [
      stepEvent(ATTEMPT, NOW + 2),
      stepEvent(ATTEMPT, NOW),
      stepEvent(ATTEMPT, NOW + 1),
      stepEvent(ATTEMPT, NOW, { data: { step: "review", step_attempt: 2 } }),
    ]);
    expect(written).toBe(4);
    const events = await readAttemptEvents(db, ATTEMPT);
    expect(events.map((event) => event.ts)).toEqual(
      [NOW, NOW, NOW + 1, NOW + 2].map((ms) => new Date(ms).toISOString()),
    );
    // The tie on ts_ms breaks on commit order: step_attempt 1 was written first.
    expect(events.slice(0, 2).map((event) => event.data.step_attempt)).toEqual([1, 2]);
  });

  test("never returns another attempt's rows, including an unbound delivery", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    seedHandoff(db, OTHER, "delivery-b");
    await appendAttemptEvents(db, [
      stepEvent(ATTEMPT, NOW),
      stepEvent(OTHER, NOW),
      stepEvent(null, NOW, { delivery_key: "delivery-c" }),
    ]);
    const attemptA = await readAttemptEvents(db, ATTEMPT);
    const attemptB = await readAttemptEvents(db, OTHER);
    expect(attemptA).toHaveLength(1);
    expect(attemptA[0]?.attempt_id).toBe(ATTEMPT);
    expect(attemptB).toHaveLength(1);
    expect(attemptB[0]?.attempt_id).toBe(OTHER);
  });

  test("returns an event stored on the attempt's delivery key with a null attempt id", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    await appendAttemptEvents(db, [
      stepEvent(null, NOW, { delivery_key: DELIVERY, data: { step: "prepare", step_attempt: 1 } }),
      stepEvent(ATTEMPT, NOW + 1),
    ]);
    const events = await readAttemptEvents(db, ATTEMPT);
    expect(events).toHaveLength(2);
    expect(events[0]?.attempt_id).toBeNull();
    expect(events[0]?.delivery_key).toBe(DELIVERY);
    expect(events[1]?.attempt_id).toBe(ATTEMPT);
  });
});

describe("readDeliveryEvents", () => {
  test("returns one delivery key's rows in (ts_ms, id) order, bound or not, and nothing else", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    await appendAttemptEvents(db, [
      stepEvent(ATTEMPT, NOW + 1, { delivery_key: DELIVERY }),
      stepEvent(null, NOW + 2, { delivery_key: DELIVERY, data: { reason: "held" } }),
      stepEvent(null, NOW, { delivery_key: "delivery-other" }),
    ]);

    const events = await readDeliveryEvents(db, DELIVERY);
    expect(events.map((event) => event.delivery_key)).toEqual([DELIVERY, DELIVERY]);
    expect(events.map((event) => event.data.reason ?? null)).toEqual([null, "held"]);
    expect(events.map((event) => event.attempt_id)).toEqual([ATTEMPT, null]);
    expect(await readDeliveryEvents(db, "delivery-absent")).toEqual([]);
  });
});

describe("appendAttemptEvents budgets", () => {
  test("caps an attempt at ATTEMPT_MAX_EVENTS rows and keeps the cut marker in the public read", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const events = Array.from({ length: ATTEMPT_MAX_EVENTS + 1 }, (_, index) =>
      stepEvent(ATTEMPT, NOW + index, { data: { step: "review", step_attempt: index } }),
    );
    const written = await appendAttemptEvents(db, events);
    expect(written).toBe(ORDINARY_CAP + 1);
    const rows = rowsOf(db, "SELECT event, ts_ms FROM review_attempt_events WHERE attempt_id = ? ORDER BY id", ATTEMPT);
    expect(rows).toHaveLength(ORDINARY_CAP + 1);
    expect(rows.length).toBeLessThanOrEqual(ATTEMPT_MAX_EVENTS);
    expect(rows.filter((row) => row.event === "workflow_step_started")).toHaveLength(ORDINARY_CAP);
    expect(markersOf(db, ATTEMPT)).toEqual([
      { cut: "events", limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP },
    ]);
    const read = await readAttemptEvents(db, ATTEMPT);
    expect(read).toHaveLength(ORDINARY_CAP + 1);
    expect(read.at(-1)?.event).toBe("log_budget_exhausted");
    // The marker carries the rejected envelope's timestamp, so it sorts at the cut.
    expect(read.at(-1)?.ts).toBe(new Date(NOW + ORDINARY_CAP).toISOString());
  });

  test("refuses a ninth sandbox_output and states the chunk cut", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const eight = Array.from({ length: ATTEMPT_MAX_CHUNKS }, (_, index) =>
      chunkEvent(ATTEMPT, NOW + index, `chunk-${index}`),
    );
    expect(await appendAttemptEvents(db, eight)).toBe(ATTEMPT_MAX_CHUNKS);
    expect(await appendAttemptEvents(db, [chunkEvent(ATTEMPT, NOW + 9, "chunk-9")])).toBe(1);
    const chunks = rowsOf(
      db,
      "SELECT content FROM review_attempt_events WHERE attempt_id = ? AND event = 'sandbox_output'",
      ATTEMPT,
    );
    expect(chunks).toHaveLength(ATTEMPT_MAX_CHUNKS);
    expect(chunks.map((row) => row.content)).not.toContain("chunk-9");
    expect(markersOf(db, ATTEMPT)).toEqual([
      { cut: "chunks", limit: ATTEMPT_MAX_CHUNKS, events: ATTEMPT_MAX_CHUNKS },
    ]);
  });

  test("the handoff marker's cap counts bound rows only; backfill still respects the attempt total", async () => {
    const db = createMigratedTestD1();
    const PRE = "delivery-pre";
    const ordinary = Array.from({ length: ORDINARY_CAP }, (_, index) =>
      stepEvent(ATTEMPT, NOW + index),
    );
    expect(await appendAttemptEvents(db, ordinary)).toBe(ORDINARY_CAP);
    // Pre-admission rows for a delivery key with no handoff yet: truly unbound,
    // so they do not consume the marker's BOUND-row cap (scope: bound rows only).
    const unbound = Array.from({ length: 10 }, (_, index) =>
      stepEvent(null, NOW + 900 + index, { delivery_key: PRE }),
    );
    expect(await appendAttemptEvents(db, unbound)).toBe(10);

    const boundCount = () =>
      rowsOf(
        db,
        "SELECT COUNT(*) AS n FROM review_attempt_events WHERE attempt_id = ?",
        ATTEMPT,
      )[0]!.n as number;
    const tableCount = () =>
      rowsOf(db, "SELECT COUNT(*) AS n FROM review_attempt_events")[0]!.n as number;
    expect(boundCount()).toBe(ORDINARY_CAP);
    expect(tableCount()).toBe(ORDINARY_CAP + 10);

    const handoff: AttemptEventInput = {
      source: "log",
      event: "log_budget_exhausted",
      attempt_id: ATTEMPT,
      ts_ms: NOW + 1_000,
      data: { cut: "handoff", limit: 262_144, events: 4 },
    };
    // Bound rows (508) are under 512 even though the table holds 518 rows.
    expect(await appendAttemptEvents(db, [handoff])).toBe(1);
    expect(boundCount()).toBe(ORDINARY_CAP + 1);

    // Admission binds the delivery key; later backfill may take at most the
    // remaining capacity. The ordinary budget is spent, so the trigger row is
    // refused (stating the event cut), all unbound rows are dropped, and the
    // cut is stated as its own marker.
    seedHandoff(db, ATTEMPT, PRE);
    expect(
      await appendAttemptEvents(
        db,
        [stepEvent(ATTEMPT, NOW + 1_100, { delivery_key: PRE })],
        { backfillDeliveryKey: true },
      ),
    ).toBe(1);
    expect(tableCount()).toBe(ORDINARY_CAP + 3);
    expect(boundCount()).toBe(ORDINARY_CAP + 3);
    expect(markersOf(db, ATTEMPT).map((row) => row.cut)).toEqual([
      "backfill",
      "events",
      "handoff",
    ]);
    expect(boundCount()).toBeLessThanOrEqual(ATTEMPT_MAX_EVENTS);
  });

  test("an explicit handoff marker is unique per attempt and cut", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const handoff = (tsMs: number): AttemptEventInput => ({
      source: "log",
      event: "log_budget_exhausted",
      attempt_id: ATTEMPT,
      ts_ms: tsMs,
      data: { cut: "handoff", limit: 262_144, events: 3, dropped_batches: 2, dropped_bytes: 900 },
    });

    expect(await appendAttemptEvents(db, [handoff(NOW)])).toBe(1);
    expect(await appendAttemptEvents(db, [handoff(NOW + 1)])).toBe(0);
    expect(await appendAttemptEvents(db, [handoff(NOW + 2)])).toBe(0);

    const markers = markersOf(db, ATTEMPT);
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({
      cut: "handoff",
      limit: 262_144,
      events: 3,
      dropped_batches: 2,
      dropped_bytes: 900,
    });
  });

  test("four marker kinds plus the ordinary cap fill exactly 512 rows", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const ordinary = Array.from({ length: ORDINARY_CAP }, (_, index) =>
      stepEvent(ATTEMPT, NOW + index),
    );
    expect(await appendAttemptEvents(db, ordinary)).toBe(ORDINARY_CAP);
    const marker = (cut: string, tsMs: number): AttemptEventInput => ({
      source: "log",
      event: "log_budget_exhausted",
      attempt_id: ATTEMPT,
      ts_ms: tsMs,
      data: { cut, limit: 262_144, events: 1 },
    });
    expect(
      await appendAttemptEvents(db, [
        marker("events", NOW + 600),
        marker("chunks", NOW + 601),
        marker("backfill", NOW + 602),
        marker("handoff", NOW + 603),
      ]),
    ).toBe(4);

    const total = rowsOf(
      db,
      "SELECT COUNT(*) AS n FROM review_attempt_events WHERE attempt_id = ?",
      ATTEMPT,
    );
    expect(total[0]!.n).toBe(ATTEMPT_MAX_EVENTS);
    expect(markersOf(db, ATTEMPT).map((row) => row.cut)).toEqual([
      "backfill",
      "chunks",
      "events",
      "handoff",
    ]);

    // Neither the 509th ordinary row nor a repeated marker may exceed the cap,
    // and neither may hide the four existing markers.
    expect(await appendAttemptEvents(db, [stepEvent(ATTEMPT, NOW + 900)])).toBe(0);
    expect(await appendAttemptEvents(db, [marker("handoff", NOW + 901)])).toBe(0);
    expect(
      rowsOf(db, "SELECT COUNT(*) AS n FROM review_attempt_events WHERE attempt_id = ?", ATTEMPT)[0]!.n,
    ).toBe(ATTEMPT_MAX_EVENTS);
    expect(markersOf(db, ATTEMPT)).toHaveLength(4);
  });

  test("tracks the event cut and the chunk cut independently, each at its own timestamp", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const chunks = Array.from({ length: ATTEMPT_MAX_CHUNKS }, (_, index) =>
      chunkEvent(ATTEMPT, NOW + index, `chunk-${index}`),
    );
    expect(await appendAttemptEvents(db, chunks)).toBe(ATTEMPT_MAX_CHUNKS);
    const events = Array.from({ length: ORDINARY_CAP - ATTEMPT_MAX_CHUNKS - 1 }, (_, index) =>
      stepEvent(ATTEMPT, NOW + 100 + index),
    );
    expect(await appendAttemptEvents(db, events)).toBe(ORDINARY_CAP - ATTEMPT_MAX_CHUNKS - 1);

    // The chunk cut writes only its marker: ordinary capacity is untouched.
    expect(await appendAttemptEvents(db, [chunkEvent(ATTEMPT, NOW + 1_000)])).toBe(1);
    expect(await appendAttemptEvents(db, [stepEvent(ATTEMPT, NOW + 1_001)])).toBe(1);
    // The later event cut still gets its own marker and timestamp.
    expect(await appendAttemptEvents(db, [stepEvent(ATTEMPT, NOW + 1_002)])).toBe(1);

    expect(markersOf(db, ATTEMPT)).toEqual([
      { cut: "chunks", limit: ATTEMPT_MAX_CHUNKS, events: ATTEMPT_MAX_CHUNKS },
      { cut: "events", limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP },
    ]);
    const chunkMarker = rowsOf(
      db,
      `SELECT ts_ms FROM review_attempt_events
        WHERE attempt_id = ? AND json_extract(data_json, '$.cut') = 'chunks'`,
      ATTEMPT,
    );
    const eventMarker = rowsOf(
      db,
      `SELECT ts_ms FROM review_attempt_events
        WHERE attempt_id = ? AND json_extract(data_json, '$.cut') = 'events'`,
      ATTEMPT,
    );
    expect(chunkMarker[0]?.ts_ms).toBe(NOW + 1_000);
    expect(eventMarker[0]?.ts_ms).toBe(NOW + 1_002);
    expect(rowsOf(db, "SELECT id FROM review_attempt_events WHERE attempt_id = ?", ATTEMPT)).toHaveLength(
      ATTEMPT_MAX_EVENTS - 2,
    );
  });

  test("budgets delivery-key-only rows against the owning attempt after admission", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const fill = Array.from({ length: ATTEMPT_MAX_EVENTS + 1 }, (_, index) => stepEvent(ATTEMPT, NOW + index));
    await appendAttemptEvents(db, fill);
    expect(await readAttemptEvents(db, ATTEMPT)).toHaveLength(ORDINARY_CAP + 1);

    const later = await appendAttemptEvents(db, [
      stepEvent(null, NOW + 2_000, { delivery_key: DELIVERY }),
      stepEvent(null, NOW + 2_001, { delivery_key: DELIVERY }),
    ]);
    expect(later).toBe(0);
    const rows = rowsOf(
      db,
      `SELECT id FROM review_attempt_events
        WHERE attempt_id = ? OR (attempt_id IS NULL AND delivery_key = ?)`,
      ATTEMPT,
      DELIVERY,
    );
    expect(rows).toHaveLength(ORDINARY_CAP + 1);
    expect(rows.length).toBeLessThanOrEqual(ATTEMPT_MAX_EVENTS);
    expect((await readAttemptEvents(db, ATTEMPT)).some((event) => event.event === "log_budget_exhausted")).toBe(
      true,
    );
  });

  test("counts the key-only backlog for a bound chunk that carries no delivery key", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const keyOnly = Array.from({ length: ATTEMPT_MAX_CHUNKS }, (_, index) =>
      chunkEvent(null, NOW + index, `chunk-${index}`, DELIVERY),
    );
    expect(await appendAttemptEvents(db, keyOnly)).toBe(ATTEMPT_MAX_CHUNKS);

    expect(await appendAttemptEvents(db, [chunkEvent(ATTEMPT, NOW + 100, "bound-chunk")])).toBe(1);
    const chunks = rowsOf(
      db,
      `SELECT event FROM review_attempt_events
        WHERE (attempt_id = ? OR (attempt_id IS NULL AND delivery_key = ?))
          AND event = 'sandbox_output'`,
      ATTEMPT,
      DELIVERY,
    );
    expect(chunks).toHaveLength(ATTEMPT_MAX_CHUNKS);
    expect(markersOf(db, ATTEMPT)).toEqual([
      { cut: "chunks", limit: ATTEMPT_MAX_CHUNKS, events: ATTEMPT_MAX_CHUNKS },
    ]);
  });

  test("counts the visible key-only set for a bound event without its own delivery key", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const keyOnly = Array.from({ length: ORDINARY_CAP }, (_, index) =>
      stepEvent(null, NOW + index, { delivery_key: DELIVERY }),
    );
    expect(await appendAttemptEvents(db, keyOnly)).toBe(ORDINARY_CAP);

    expect(await appendAttemptEvents(db, [stepEvent(ATTEMPT, NOW + 5_000)])).toBe(1);
    const read = await readAttemptEvents(db, ATTEMPT);
    expect(read).toHaveLength(ORDINARY_CAP + 1);
    expect(read.length).toBeLessThanOrEqual(ATTEMPT_MAX_EVENTS);
    expect(read.some((event) => event.event === "log_budget_exhausted")).toBe(true);
  });

  test("an ordinary refusal at the event limit does not claim a chunk cut", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const chunks = Array.from({ length: ATTEMPT_MAX_CHUNKS }, (_, index) =>
      chunkEvent(ATTEMPT, NOW + index, `chunk-${index}`),
    );
    expect(await appendAttemptEvents(db, chunks)).toBe(ATTEMPT_MAX_CHUNKS);
    const ordinary = Array.from({ length: ORDINARY_CAP - ATTEMPT_MAX_CHUNKS }, (_, index) =>
      stepEvent(ATTEMPT, NOW + 100 + index),
    );
    expect(await appendAttemptEvents(db, ordinary)).toBe(ORDINARY_CAP - ATTEMPT_MAX_CHUNKS);

    // Event-limit refusal first: only the events cut is real.
    expect(await appendAttemptEvents(db, [stepEvent(ATTEMPT, NOW + 900)])).toBe(1);
    expect(markersOf(db, ATTEMPT)).toEqual([
      { cut: "events", limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP },
    ]);

    // The real chunk refusal later records the chunks cut at its own timestamp.
    expect(await appendAttemptEvents(db, [chunkEvent(ATTEMPT, NOW + 901)])).toBe(1);
    expect(markersOf(db, ATTEMPT)).toEqual([
      { cut: "chunks", limit: ATTEMPT_MAX_CHUNKS, events: ATTEMPT_MAX_CHUNKS },
      { cut: "events", limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP },
    ]);
    const chunkMarker = rowsOf(
      db,
      `SELECT ts_ms FROM review_attempt_events
        WHERE attempt_id = ? AND json_extract(data_json, '$.cut') = 'chunks'`,
      ATTEMPT,
    );
    expect(chunkMarker[0]?.ts_ms).toBe(NOW + 901);
  });

  test("attributes markers to their own attempt in a mixed batch", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    seedHandoff(db, OTHER, "delivery-b");
    seedOrdinaryRows(db, ATTEMPT, ORDINARY_CAP);
    seedOrdinaryRows(db, OTHER, ORDINARY_CAP);

    expect(
      await appendAttemptEvents(db, [
        stepEvent(ATTEMPT, NOW + 5_000),
        stepEvent(OTHER, NOW + 6_000),
      ]),
    ).toBe(2);
    expect(markersOf(db, ATTEMPT)).toEqual([
      { cut: "events", limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP },
    ]);
    expect(markersOf(db, OTHER)).toEqual([
      { cut: "events", limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP },
    ]);
    const markerTs = (attemptId: string) =>
      rowsOf(
        db,
        `SELECT ts_ms FROM review_attempt_events
          WHERE attempt_id = ? AND event = 'log_budget_exhausted'`,
        attemptId,
      )[0]?.ts_ms;
    expect(markerTs(ATTEMPT)).toBe(NOW + 5_000);
    expect(markerTs(OTHER)).toBe(NOW + 6_000);
  });

  test("two overlapping writers cannot spend the same remaining capacity", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const writer = singleWriter(db);
    expect(await appendAttemptEvents(writer, Array.from({ length: ORDINARY_CAP - 2 }, (_, index) =>
      stepEvent(ATTEMPT, NOW + index),
    ))).toBe(ORDINARY_CAP - 2);

    const [first, second] = await Promise.all([
      appendAttemptEvents(writer, [stepEvent(ATTEMPT, NOW + 1_000), stepEvent(ATTEMPT, NOW + 1_001)]),
      appendAttemptEvents(writer, [stepEvent(ATTEMPT, NOW + 1_002), stepEvent(ATTEMPT, NOW + 1_003)]),
    ]);
    expect(first + second).toBe(3);
    const rows = rowsOf(db, "SELECT event FROM review_attempt_events WHERE attempt_id = ?", ATTEMPT);
    expect(rows.filter((row) => row.event !== "log_budget_exhausted")).toHaveLength(ORDINARY_CAP);
    expect(rows).toHaveLength(ORDINARY_CAP + 1);
    expect(markersOf(db, ATTEMPT)).toEqual([
      { cut: "events", limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP },
    ]);
  });

  test("the exact receipt never counts a cut marker as the requested event", async () => {
    const checkpoint: AttemptEventInput = {
      source: "workflow",
      event: "workflow_pre_return_checkpoint",
      attempt_id: ATTEMPT,
      delivery_key: DELIVERY,
      workflow_instance: ATTEMPT,
      data: { step: "review", step_attempt: 1, last_operation: "review.persisted", persisted: "persisted" },
      ts_ms: NOW + 5_000,
    };
    const spend = async (db: TestD1): Promise<void> => {
      seedHandoff(db, ATTEMPT, DELIVERY);
      expect(await appendAttemptEvents(db, Array.from({ length: ORDINARY_CAP }, (_, index) =>
        stepEvent(ATTEMPT, NOW + index),
      ))).toBe(ORDINARY_CAP);
    };

    // Under the cap the row lands, and the receipt says so.
    const roomy = createMigratedTestD1();
    seedHandoff(roomy, ATTEMPT, DELIVERY);
    expect(await appendAttemptEvents(roomy, [checkpoint], { require: "workflow_pre_return_checkpoint" })).toBe(1);

    // At the cap the marker lands and the count is positive, but the event did
    // NOT: a caller that reads either as proof would claim a fact that is absent.
    const full = createMigratedTestD1();
    await spend(full);
    expect(await appendAttemptEvents(full, [checkpoint], { require: "workflow_pre_return_checkpoint" })).toBe(0);
    expect(markersOf(full, ATTEMPT)).toEqual([
      { cut: "events", limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP },
    ]);
    const checkpoints = rowsOf(
      full,
      "SELECT 1 AS present FROM review_attempt_events WHERE attempt_id = ? AND event = 'workflow_pre_return_checkpoint'",
      ATTEMPT,
    );
    expect(checkpoints).toEqual([]);
    // The plain count still reports the row the store actually wrote.
    expect(await appendAttemptEvents(full, [stepEvent(ATTEMPT, NOW + 6_000)])).toBe(0);
  });
});

describe("backfill", () => {
  test("backfillDeliveryKey sets attempt_id on the stored events of the delivery key", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    await appendAttemptEvents(db, [stepEvent(null, NOW, { delivery_key: DELIVERY })]);
    const written = await appendAttemptEvents(
      db,
      [
        {
          source: "consumer",
          event: "consumer_handoff_created",
          attempt_id: ATTEMPT,
          delivery_key: DELIVERY,
          data: { deadline_ms: NOW + 60_000, created_ms: NOW, enqueued_ms: null },
          ts_ms: NOW + 1,
        },
      ],
      { backfillDeliveryKey: true },
    );
    expect(written).toBe(1);
    const rows = rowsOf(db, "SELECT attempt_id FROM review_attempt_events ORDER BY id");
    expect(rows.map((row) => row.attempt_id)).toEqual([ATTEMPT, ATTEMPT]);
    expect(await readAttemptEvents(db, ATTEMPT)).toHaveLength(2);
  });

  test("backfill binds only the remaining capacity, states the cut durably, and drops the excess", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const insert = db.raw.prepare(
      `INSERT INTO review_attempt_events (attempt_id, ts_ms, source, event, delivery_key, data_json, content)
       VALUES (NULL, ?, 'sandbox', ?, ?, '{}', NULL)`,
    );
    db.raw.run("BEGIN");
    for (let index = 0; index < 600; index += 1) {
      insert.run(index, index % 30 === 0 ? "sandbox_output" : "workflow_step_started", DELIVERY);
    }
    db.raw.run("COMMIT");

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const written = await appendAttemptEvents(
        db,
        [
          {
            source: "consumer",
            event: "consumer_handoff_created",
            attempt_id: ATTEMPT,
            delivery_key: DELIVERY,
            data: { deadline_ms: null, created_ms: NOW, enqueued_ms: null },
            ts_ms: NOW,
          },
        ],
        { backfillDeliveryKey: true },
      );
      expect(written).toBe(1);
      const bound = rowsOf(db, "SELECT event FROM review_attempt_events WHERE attempt_id = ?", ATTEMPT);
      expect(bound.filter((row) => row.event !== "log_budget_exhausted")).toHaveLength(ORDINARY_CAP);
      expect(bound.filter((row) => row.event === "sandbox_output")).toHaveLength(ATTEMPT_MAX_CHUNKS);
      expect(
        rowsOf(
          db,
          "SELECT id FROM review_attempt_events WHERE delivery_key = ? AND attempt_id IS NULL",
          DELIVERY,
        ),
      ).toHaveLength(0);
      expect(markersOf(db, ATTEMPT)).toEqual([
        { cut: "backfill", limit: ATTEMPT_MAX_EVENTS, events: 600 - (ORDINARY_CAP - 1) },
      ]);
      expect(bound.length).toBeLessThanOrEqual(ATTEMPT_MAX_EVENTS);
      const dropped = warn.mock.calls
        .map((call) => call[0] as { event?: string; dropped?: number })
        .find((payload) => payload?.event === "attempt_log_backfill_dropped");
      expect(dropped?.dropped).toBe(600 - (ORDINARY_CAP - 1));
    } finally {
      warn.mockRestore();
    }
  });

  test("never binds a ninth chunk when the attempt already holds eight", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const chunks = Array.from({ length: ATTEMPT_MAX_CHUNKS }, (_, index) =>
      chunkEvent(ATTEMPT, NOW + index, `chunk-${index}`),
    );
    await appendAttemptEvents(db, chunks);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_events (attempt_id, ts_ms, source, event, delivery_key, data_json, content)
         VALUES (NULL, ?, 'sandbox', 'sandbox_output', ?, '{}', 'late-chunk')`,
      )
      .run(NOW + 100, DELIVERY);

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await appendAttemptEvents(
        db,
        [
          {
            source: "consumer",
            event: "consumer_handoff_created",
            attempt_id: ATTEMPT,
            delivery_key: DELIVERY,
            data: { deadline_ms: null, created_ms: NOW, enqueued_ms: null },
            ts_ms: NOW + 101,
          },
        ],
        { backfillDeliveryKey: true },
      );
    } finally {
      warn.mockRestore();
    }
    const boundChunks = rowsOf(
      db,
      "SELECT content FROM review_attempt_events WHERE attempt_id = ? AND event = 'sandbox_output'",
      ATTEMPT,
    );
    expect(boundChunks).toHaveLength(ATTEMPT_MAX_CHUNKS);
    expect(boundChunks.map((row) => row.content)).not.toContain("late-chunk");
    expect(markersOf(db, ATTEMPT)).toContainEqual({
      cut: "backfill",
      limit: ATTEMPT_MAX_EVENTS,
      events: 1,
    });
  });

  test("the backfill marker keeps the dropped row's position among equal-timestamp rows", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    await appendAttemptEvents(
      db,
      Array.from({ length: ATTEMPT_MAX_CHUNKS }, (_, index) =>
        chunkEvent(ATTEMPT, NOW + index, `chunk-${index}`),
      ),
    );
    const shared = NOW + 500;
    const insert = db.raw.prepare(
      `INSERT INTO review_attempt_events (attempt_id, ts_ms, source, event, delivery_key, data_json, content)
       VALUES (NULL, ?, 'sandbox', ?, ?, '{}', NULL)`,
    );
    db.raw.run("BEGIN");
    // The ninth chunk is the oldest excess row; the retained ordinary row shares its timestamp.
    insert.run(shared, "sandbox_output", DELIVERY);
    insert.run(shared, "workflow_step_started", DELIVERY);
    db.raw.run("COMMIT");

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let dropped: number | undefined;
    try {
      await appendAttemptEvents(
        db,
        [
          {
            source: "consumer",
            event: "consumer_handoff_created",
            attempt_id: ATTEMPT,
            delivery_key: DELIVERY,
            data: { deadline_ms: null, created_ms: NOW, enqueued_ms: null },
            ts_ms: NOW + 1_000,
          },
        ],
        { backfillDeliveryKey: true },
      );
      dropped = warn.mock.calls
        .map((call) => call[0] as { event?: string; dropped?: number })
        .find((payload) => payload?.event === "attempt_log_backfill_dropped")?.dropped;
    } finally {
      warn.mockRestore();
    }

    const atCut = rowsOf(
      db,
      "SELECT event FROM review_attempt_events WHERE ts_ms = ? ORDER BY id",
      shared,
    );
    expect(atCut.map((row) => row.event)).toEqual(["log_budget_exhausted", "workflow_step_started"]);
    expect(markersOf(db, ATTEMPT)).toEqual([
      { cut: "backfill", limit: ATTEMPT_MAX_EVENTS, events: 1 },
    ]);
    expect(dropped).toBe(1);
  });

  test("a backfill cut stays durable beside an existing event cut", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    await appendAttemptEvents(
      db,
      Array.from({ length: ATTEMPT_MAX_EVENTS + 1 }, (_, index) => stepEvent(ATTEMPT, NOW + index)),
    );
    const insert = db.raw.prepare(
      `INSERT INTO review_attempt_events (attempt_id, ts_ms, source, event, delivery_key, data_json)
       VALUES (NULL, ?, 'workflow', 'workflow_step_started', ?, '{"step":"review"}')`,
    );
    db.raw.run("BEGIN");
    for (let index = 0; index < 5; index += 1) insert.run(NOW - 100 + index, DELIVERY);
    db.raw.run("COMMIT");

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await appendAttemptEvents(
        db,
        [
          {
            source: "consumer",
            event: "consumer_handoff_created",
            attempt_id: ATTEMPT,
            delivery_key: DELIVERY,
            data: { deadline_ms: null, created_ms: NOW, enqueued_ms: null },
            ts_ms: NOW + 10_000,
          },
        ],
        { backfillDeliveryKey: true },
      );
    } finally {
      warn.mockRestore();
    }
    expect(markersOf(db, ATTEMPT)).toEqual([
      { cut: "backfill", limit: ATTEMPT_MAX_EVENTS, events: 5 },
      { cut: "events", limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP },
    ]);
    const rows = rowsOf(db, "SELECT id FROM review_attempt_events WHERE attempt_id = ?", ATTEMPT);
    expect(rows).toHaveLength(ORDINARY_CAP + 2);
    expect(rows.length).toBeLessThanOrEqual(ATTEMPT_MAX_EVENTS);
  });
});

describe("appendAttemptEvents failure and latency", () => {
  test("a thrown batch persists a side_store_fault row and does not warn", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    let calls = 0;
    const failingOnce: D1Like = {
      prepare: (query) => db.prepare(query),
      batch: (statements) => {
        calls += 1;
        if (calls === 1) throw new Error("D1 is down");
        return db.batch(statements);
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await appendAttemptEvents(failingOnce, [stepEvent(ATTEMPT, NOW)])).toBe(0);
      expect(warn).toHaveBeenCalledTimes(0);
    } finally {
      warn.mockRestore();
    }
    const faults = rowsOf(
      db,
      "SELECT data_json, attempt_id FROM review_attempt_events WHERE event = 'side_store_fault'",
    );
    expect(faults).toHaveLength(1);
    expect(faults[0]?.attempt_id).toBe(ATTEMPT);
    const data = JSON.parse(faults[0]!.data_json as string) as Record<string, unknown>;
    expect(data.store).toBe("attempt_log");
    expect(data.op).toBe("write");
    expect(typeof data.detail).toBe("string");
  });

  test("warns when the fault row cannot be persisted either", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const alwaysFails: D1Like = {
        prepare: (query) => db.prepare(query),
        batch: async () => {
          throw new Error("D1 is down");
        },
      };
      expect(await appendAttemptEvents(alwaysFails, [stepEvent(ATTEMPT, NOW)])).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatchObject({ event: "attempt_log_persist_failed" });
      expect(rowsOf(db, "SELECT id FROM review_attempt_events")).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  test("a batch that never settles returns 0 within EVENT_WRITE_WAIT_MS", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const hanging: D1Like = {
        prepare: (query) => db.prepare(query),
        batch: () => new Promise(() => {}),
      };
      const started = Date.now();
      expect(await appendAttemptEvents(hanging, [stepEvent(ATTEMPT, NOW)])).toBe(0);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(EVENT_WRITE_WAIT_MS - 20);
      expect(elapsed).toBeLessThan(5_000);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("preparation that spends the budget starts no persistence", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    let batchCalls = 0;
    const slowPrepare: D1Like = {
      prepare: (query) => {
        const until = Date.now() + 550;
        while (Date.now() < until) {
          // simulate synchronous envelope/statement preparation
        }
        return db.prepare(query);
      },
      batch: (statements) => {
        batchCalls += 1;
        return db.batch(statements);
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await appendAttemptEvents(slowPrepare, [stepEvent(ATTEMPT, NOW)])).toBe(0);
      expect(batchCalls).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatchObject({ event: "attempt_log_persist_failed" });
      expect(rowsOf(db, "SELECT id FROM review_attempt_events")).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  test("a spent budget never suppresses the fallback for an unpersisted fault", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    await appendAttemptEvents(
      db,
      Array.from({ length: ATTEMPT_MAX_EVENTS + 1 }, (_, index) => stepEvent(ATTEMPT, NOW + index)),
    );
    let calls = 0;
    const failingOnce: D1Like = {
      prepare: (query) => db.prepare(query),
      batch: (statements) => {
        calls += 1;
        if (calls === 1) throw new Error("D1 is down");
        return db.batch(statements);
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await appendAttemptEvents(failingOnce, [stepEvent(ATTEMPT, NOW + 5_000)])).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatchObject({ event: "attempt_log_persist_failed" });
    } finally {
      warn.mockRestore();
    }
    expect(rowsOf(db, "SELECT id FROM review_attempt_events WHERE event = 'side_store_fault'")).toHaveLength(
      0,
    );
  });

  test("redacts an exact secret from the durable fault detail", async () => {
    const secret = "s3cr3tSessionValue";
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    let calls = 0;
    const failingOnce: D1Like = {
      prepare: (query) => db.prepare(query),
      batch: (statements) => {
        calls += 1;
        if (calls === 1) throw new Error(`D1 failed for ${secret}`);
        return db.batch(statements);
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        await appendAttemptEvents(failingOnce, [
          { ...stepEvent(ATTEMPT, NOW), secrets: [secret] },
        ]),
      ).toBe(0);
      expect(warn).toHaveBeenCalledTimes(0);
    } finally {
      warn.mockRestore();
    }
    const faults = rowsOf(
      db,
      "SELECT data_json FROM review_attempt_events WHERE event = 'side_store_fault'",
    );
    expect(faults).toHaveLength(1);
    expect(faults[0]?.data_json as string).not.toContain(secret);
    expect(faults[0]?.data_json as string).toContain("[REDACTED]");
  });

  test("redacts an exact secret from the fallback warning", async () => {
    const secret = "s3cr3tSessionValue";
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const alwaysFails: D1Like = {
      prepare: (query) => db.prepare(query),
      batch: async () => {
        throw new Error(`D1 failed for ${secret}`);
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        await appendAttemptEvents(alwaysFails, [{ ...stepEvent(ATTEMPT, NOW), secrets: [secret] }]),
      ).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      const payload = warn.mock.calls[0]?.[0] as { event?: string; detail?: string };
      expect(payload.event).toBe("attempt_log_persist_failed");
      expect(payload.detail).not.toContain(secret);
      expect(payload.detail).toContain("[REDACTED]");
    } finally {
      warn.mockRestore();
    }
  });

  test("a refused build is disclosed once while the valid part of a mixed batch is written", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const invalid = {
        source: "consumer",
        event: "consumer_delivery_finished",
        data: { kind: "invented" },
      } as AttemptEventInput;
      expect(await appendAttemptEvents(db, [invalid, stepEvent(ATTEMPT, NOW)])).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
      const payload = warn.mock.calls[0]?.[0] as { event?: string; detail?: string };
      expect(payload.event).toBe("attempt_log_persist_failed");
      expect(payload.detail).not.toContain("invented");
      expect(rowsOf(db, "SELECT id FROM review_attempt_events")).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("pruneAttemptEvents", () => {
  test("deletes only rows older than the retention period, at most PRUNE_BATCH_ROWS", async () => {
    const db = createMigratedTestD1();
    const cutoff = NOW - ATTEMPT_LOG_RETENTION_DAYS * DAY_MS;
    const insert = db.raw.prepare(
      `INSERT INTO review_attempt_events (ts_ms, source, event, data_json)
       VALUES (?, 'workflow', 'workflow_step_started', '{}')`,
    );
    db.raw.run("BEGIN");
    for (let index = 0; index < PRUNE_BATCH_ROWS + 5; index += 1) insert.run(cutoff - 1_000);
    db.raw.run("COMMIT");
    insert.run(cutoff);
    insert.run(NOW);

    expect(await pruneAttemptEvents(db, NOW)).toBe(PRUNE_BATCH_ROWS);
    const remaining = rowsOf(db, "SELECT ts_ms FROM review_attempt_events ORDER BY ts_ms");
    expect(remaining.filter((row) => (row.ts_ms as number) < cutoff)).toHaveLength(5);
    expect(remaining.filter((row) => (row.ts_ms as number) >= cutoff)).toHaveLength(2);

    expect(await pruneAttemptEvents(db, NOW)).toBe(5);
    expect(rowsOf(db, "SELECT ts_ms FROM review_attempt_events")).toHaveLength(2);
  });
});

describe("appendSettlementFinished — atomic self-guard", () => {
  function seedSettledHandoff(
    db: TestD1,
    attemptId: string,
    deliveryKey: string,
    settledMs: number | null,
    effects: string[] | null,
  ): void {
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs
           (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms, settled_ms, settled_effects)
         VALUES (?, ?, '{}', 'created', ?, ?, ?, ?)`,
      )
      .run(deliveryKey, attemptId, NOW, NOW, settledMs, effects === null ? null : JSON.stringify(effects));
  }

  function settlementEvent(
    kind: "unknown" | "ok" | "budget-exhausted" | null,
    tsMs: number,
    deliveryKey: string | null = DELIVERY,
  ): AttemptEventInput {
    return {
      source: "workflow",
      event: "workflow_settlement_finished",
      attempt_id: ATTEMPT,
      delivery_key: deliveryKey,
      workflow_instance: ATTEMPT,
      data: kind === null ? { kind: null, detail: "recovery" } : { kind },
      ts_ms: tsMs,
    };
  }

  function settlementsOf(db: TestD1): Array<Record<string, unknown>> {
    return rowsOf(
      db,
      `SELECT data_json FROM review_attempt_events
        WHERE attempt_id = ? AND event = 'workflow_settlement_finished'
        ORDER BY ts_ms, id`,
      ATTEMPT,
    ).map((row) => JSON.parse(row.data_json as string) as Record<string, unknown>);
  }

  test("a real settlement inserts once and embeds the handoff's effects", async () => {
    const db = createMigratedTestD1();
    seedSettledHandoff(db, ATTEMPT, DELIVERY, NOW, ["failure-row", "skip"]);

    expect(await appendSettlementFinished(db, settlementEvent("ok", NOW))).toBe(true);
    expect(await appendSettlementFinished(db, settlementEvent("ok", NOW + 1))).toBe(false);

    expect(settlementsOf(db)).toEqual([{ kind: "ok", landed: ["failure-row", "skip"], detail: null }]);
  });

  test("mirrors a validated settlement after dispatching its fenced write", async () => {
    const db = createMigratedTestD1();
    seedSettledHandoff(db, ATTEMPT, DELIVERY, NOW, ["failure-row"]);
    const order: string[] = [];
    const records: Record<string, unknown>[] = [];
    const writing: D1Like = {
      prepare: (query) => db.prepare(query),
      batch: (statements) => {
        order.push("write");
        return db.batch(statements);
      },
    };
    const sink = spyOn(console, "log").mockImplementation((record: unknown) => {
      order.push("mirror");
      if (typeof record === "object" && record !== null) records.push(record as Record<string, unknown>);
    });
    try {
      expect(await appendSettlementFinished(writing, settlementEvent("ok", NOW))).toBe(true);
      // A fenced duplicate is still a validated event: it mirrors, D1 does not insert.
      expect(await appendSettlementFinished(writing, settlementEvent("ok", NOW + 1))).toBe(false);
    } finally {
      sink.mockRestore();
    }
    expect(order.slice(0, 4)).toEqual(["write", "mirror", "write", "mirror"]);
    expect(records).toHaveLength(2);
    for (const record of records) {
      expect(Object.keys(record).sort()).toEqual(MIRROR_KEYS);
      expect(record).toMatchObject({
        log_type: "review_attempt_event",
        attempt_id: ATTEMPT,
        delivery_key: DELIVERY,
        workflow_instance: ATTEMPT,
        source: "workflow",
        event: "workflow_settlement_finished",
      });
      expect("data" in record).toBe(false);
    }
    expect(JSON.stringify(records)).not.toContain("failure-row");
    // The fence still holds: exactly one canonical row.
    expect(settlementsOf(db)).toEqual([{ kind: "ok", landed: ["failure-row"], detail: null }]);
  });

  test("mirrors the recovery fact while keeping the recovery fence", async () => {
    const db = createMigratedTestD1();
    seedSettledHandoff(db, ATTEMPT, DELIVERY, NOW + 500, ["failure-row"]);
    const mirror = captureMirror();
    try {
      expect(await appendSettlementFinished(db, settlementEvent(null, NOW))).toBe(true);
      expect(await appendSettlementFinished(db, settlementEvent(null, NOW + 1))).toBe(false);
      expect(mirror.records).toHaveLength(2);
      expect(mirror.records[0]).toMatchObject({
        log_type: "review_attempt_event",
        event: "workflow_settlement_finished",
        attempt_id: ATTEMPT,
      });
      expect("data" in mirror.records[0]!).toBe(false);
    } finally {
      mirror.restore();
    }
    expect(settlementsOf(db)).toEqual([{ kind: null, landed: ["failure-row"], detail: "recovery" }]);
  });

  test("an unknown fact never suppresses the later marked outcome", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);

    expect(await appendSettlementFinished(db, settlementEvent("unknown", NOW))).toBe(true);
    expect(await appendSettlementFinished(db, settlementEvent("unknown", NOW + 1))).toBe(false);
    expect(await appendSettlementFinished(db, settlementEvent("budget-exhausted", NOW + 2))).toBe(true);
    expect(await appendSettlementFinished(db, settlementEvent("ok", NOW + 3))).toBe(false);

    expect(settlementsOf(db).map((row) => row.kind)).toEqual(["unknown", "budget-exhausted"]);
  });

  test("a lost real settlement is recovered from the handoff mark, and a real row fences recovery", async () => {
    const db = createMigratedTestD1();
    seedSettledHandoff(db, ATTEMPT, DELIVERY, NOW + 500, ["failure-row"]);

    // The interruption lost the real write; the recovery supplies it once.
    expect(await appendSettlementFinished(db, settlementEvent(null, NOW))).toBe(true);
    expect(await appendSettlementFinished(db, settlementEvent(null, NOW + 1))).toBe(false);
    expect(settlementsOf(db)).toEqual([{ kind: null, landed: ["failure-row"], detail: "recovery" }]);

    // A later real outcome still lands (no real row existed), and then the
    // recovery fence holds.
    expect(await appendSettlementFinished(db, settlementEvent("ok", NOW + 2))).toBe(true);
    expect(await appendSettlementFinished(db, settlementEvent(null, NOW + 3))).toBe(false);
    expect(settlementsOf(db).map((row) => row.kind)).toEqual([null, "ok"]);
  });

  test("recovery without a settled handoff writes nothing", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);

    expect(await appendSettlementFinished(db, settlementEvent(null, NOW))).toBe(false);
    expect(settlementsOf(db)).toHaveLength(0);
  });

  function seedOrdinary(db: TestD1, count: number, target: "bound" | "unbound"): void {
    const insert = db.raw.prepare(
      `INSERT INTO review_attempt_events (attempt_id, delivery_key, ts_ms, source, event, data_json)
       VALUES (?, ?, ?, 'sandbox', 'sandbox_command_finished', '{}')`,
    );
    db.raw.run("BEGIN");
    for (let index = 0; index < count; index += 1) {
      insert.run(target === "bound" ? ATTEMPT : null, target === "bound" ? null : DELIVERY, NOW + index);
    }
    db.raw.run("COMMIT");
  }

  test("unbound delivery rows consume the same visible budget as the public read", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    seedOrdinary(db, 400, "bound");
    seedOrdinary(db, 108, "unbound");

    expect(await appendSettlementFinished(db, settlementEvent("ok", NOW + 1_000))).toBe(false);
    expect(settlementsOf(db)).toHaveLength(0);
    const marker = markersOf(db, ATTEMPT).find((entry) => entry.cut === "events");
    expect(marker).toEqual({ cut: "events", limit: ATTEMPT_MAX_EVENTS, events: 508 });

    // 400 bound rows alone are far under the cap; it was the delivery's
    // unbound rows that spent it.
    const control = createMigratedTestD1();
    seedHandoff(control, ATTEMPT, DELIVERY);
    seedOrdinary(control, 400, "bound");
    seedOrdinary(control, 100, "unbound");
    expect(await appendSettlementFinished(control, settlementEvent("ok", NOW + 1_000))).toBe(true);
    expect(settlementsOf(control)).toHaveLength(1);
  });

  test("a spent budget writes the reserved events-cut marker once", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    seedOrdinary(db, ORDINARY_CAP, "bound");

    expect(await appendSettlementFinished(db, settlementEvent("unknown", NOW + 1_000))).toBe(false);
    expect(await appendSettlementFinished(db, settlementEvent("unknown", NOW + 2_000))).toBe(false);

    const markers = markersOf(db, ATTEMPT).filter((entry) => entry.cut === "events");
    expect(markers).toEqual([{ cut: "events", limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP }]);
  });

  test("concurrent duplicates settle to one row", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const writer = singleWriter(db);

    const results = await Promise.all([
      appendSettlementFinished(writer, settlementEvent("unknown", NOW)),
      appendSettlementFinished(writer, settlementEvent("unknown", NOW + 1)),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(settlementsOf(db)).toHaveLength(1);
  });
});
