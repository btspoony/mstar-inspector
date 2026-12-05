import { describe, expect, spyOn, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import {
  appendAttemptEvents,
  pruneAttemptEvents,
  readAttemptEvents,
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
const ORDINARY_CAP = ATTEMPT_MAX_EVENTS - 2;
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

function chunkEvent(attemptId: string, tsMs: number, content = "chunk"): AttemptEventInput {
  return {
    source: "sandbox",
    event: "sandbox_output",
    attempt_id: attemptId,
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

function markersOf(db: TestD1, attemptId: string): Array<{ limit: number; events: number }> {
  return rowsOf(
    db,
    `SELECT data_json FROM review_attempt_events
      WHERE attempt_id = ? AND event = 'log_budget_exhausted'
      ORDER BY json_extract(data_json, '$.limit')`,
    attemptId,
  ).map((row) => JSON.parse(row.data_json as string) as { limit: number; events: number });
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
    expect(markersOf(db, ATTEMPT)).toEqual([{ limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP }]);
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
      { limit: ATTEMPT_MAX_CHUNKS, events: ATTEMPT_MAX_CHUNKS },
    ]);
  });

  test("tracks the event cut and the chunk cut independently within the 512-row cap", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const chunks = Array.from({ length: ATTEMPT_MAX_CHUNKS }, (_, index) =>
      chunkEvent(ATTEMPT, NOW + index, `chunk-${index}`),
    );
    expect(await appendAttemptEvents(db, chunks)).toBe(ATTEMPT_MAX_CHUNKS);

    // 501 ordinary events leave one ordinary slot and BOTH marker slots free.
    const events = Array.from({ length: 501 }, (_, index) =>
      stepEvent(ATTEMPT, NOW + 100 + index, { data: { step: "review", step_attempt: index } }),
    );
    expect(await appendAttemptEvents(db, events)).toBe(501);

    // The chunk cut writes its own marker without spending the ordinary budget.
    expect(await appendAttemptEvents(db, [chunkEvent(ATTEMPT, NOW + 1_000)])).toBe(1);
    expect(await appendAttemptEvents(db, [stepEvent(ATTEMPT, NOW + 1_001)])).toBe(1);

    // The event cut still gets its marker: the chunk marker cannot mask it.
    expect(await appendAttemptEvents(db, [stepEvent(ATTEMPT, NOW + 1_002)])).toBe(1);
    expect(markersOf(db, ATTEMPT)).toEqual([
      { limit: ATTEMPT_MAX_CHUNKS, events: ATTEMPT_MAX_CHUNKS },
      { limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP },
    ]);
    const rows = rowsOf(db, "SELECT id FROM review_attempt_events WHERE attempt_id = ?", ATTEMPT);
    expect(rows).toHaveLength(ATTEMPT_MAX_EVENTS);
  });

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

  test("backfill binds only the remaining capacity and permanently drops the excess", async () => {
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
      expect(bound).toHaveLength(ORDINARY_CAP);
      expect(bound.filter((row) => row.event === "sandbox_output")).toHaveLength(ATTEMPT_MAX_CHUNKS);
      expect(
        rowsOf(
          db,
          "SELECT id FROM review_attempt_events WHERE delivery_key = ? AND attempt_id IS NULL",
          DELIVERY,
        ),
      ).toHaveLength(0);
      const dropped = warn.mock.calls
        .map((call) => call[0] as { event?: string; dropped?: number })
        .find((payload) => payload?.event === "attempt_log_backfill_dropped");
      expect(dropped?.dropped).toBe(600 - (ORDINARY_CAP - 1));
    } finally {
      warn.mockRestore();
    }
  });

  test("two overlapping writers cannot spend the same remaining capacity", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const writer = singleWriter(db);
    const seed = Array.from({ length: ORDINARY_CAP - 2 }, (_, index) =>
      stepEvent(ATTEMPT, NOW + index),
    );
    expect(await appendAttemptEvents(writer, seed)).toBe(ORDINARY_CAP - 2);

    const [first, second] = await Promise.all([
      appendAttemptEvents(writer, [stepEvent(ATTEMPT, NOW + 1_000), stepEvent(ATTEMPT, NOW + 1_001)]),
      appendAttemptEvents(writer, [stepEvent(ATTEMPT, NOW + 1_002), stepEvent(ATTEMPT, NOW + 1_003)]),
    ]);
    expect(first + second).toBe(3);
    const rows = rowsOf(db, "SELECT event FROM review_attempt_events WHERE attempt_id = ?", ATTEMPT);
    expect(rows.filter((row) => row.event !== "log_budget_exhausted")).toHaveLength(ORDINARY_CAP);
    expect(rows).toHaveLength(ORDINARY_CAP + 1);
    expect(markersOf(db, ATTEMPT)).toEqual([{ limit: ATTEMPT_MAX_EVENTS, events: ORDINARY_CAP }]);
  });
});

describe("appendAttemptEvents failure and latency", () => {
  test("a throwing batch returns 0, does not throw, and warns once", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failing: D1Like = {
        prepare: (query) => db.prepare(query),
        batch: async () => {
          throw new Error("D1 is down");
        },
      };
      expect(await appendAttemptEvents(failing, [stepEvent(ATTEMPT, NOW)])).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatchObject({ event: "attempt_log_persist_failed" });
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

  test("the deadline covers the cut-marker phase too", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const insert = db.raw.prepare(
      `INSERT INTO review_attempt_events (attempt_id, ts_ms, source, event, data_json)
       VALUES (?, ?, 'workflow', 'workflow_step_started', '{"step":"review"}')`,
    );
    db.raw.run("BEGIN");
    for (let index = 0; index < ORDINARY_CAP; index += 1) insert.run(ATTEMPT, NOW + index);
    db.raw.run("COMMIT");

    let calls = 0;
    const stalledMarkerPhase: D1Like = {
      prepare: (query) => db.prepare(query),
      batch: (statements) => {
        calls += 1;
        return calls === 1 ? db.batch(statements) : new Promise(() => {});
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const started = Date.now();
      expect(await appendAttemptEvents(stalledMarkerPhase, [stepEvent(ATTEMPT, NOW + 1_000)])).toBe(0);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(EVENT_WRITE_WAIT_MS - 20);
      expect(elapsed).toBeLessThan(5_000);
      expect(calls).toBe(2);
      expect(warn).toHaveBeenCalledTimes(1);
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
