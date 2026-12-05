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

function rowsOf(
  db: TestD1,
  sql: string,
  ...args: Array<string | number | null>
): Array<Record<string, unknown>> {
  return db.raw.prepare(sql).all(...args) as Array<Record<string, unknown>>;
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
  test("replaces the 513th event of an attempt with one log_budget_exhausted", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    const events = Array.from({ length: ATTEMPT_MAX_EVENTS + 1 }, (_, index) =>
      stepEvent(ATTEMPT, NOW + index, { data: { step: "review", step_attempt: index } }),
    );
    const written = await appendAttemptEvents(db, events);
    expect(written).toBe(ATTEMPT_MAX_EVENTS + 1);
    const rows = rowsOf(
      db,
      "SELECT event, data_json FROM review_attempt_events WHERE attempt_id = ? ORDER BY id",
      ATTEMPT,
    );
    expect(rows.filter((row) => row.event === "workflow_step_started")).toHaveLength(ATTEMPT_MAX_EVENTS);
    const budgets = rows.filter((row) => row.event === "log_budget_exhausted");
    expect(budgets).toHaveLength(1);
    expect(JSON.parse(budgets[0]!.data_json as string)).toEqual({
      limit: ATTEMPT_MAX_EVENTS,
      events: ATTEMPT_MAX_EVENTS,
    });
  });

  test("refuses a ninth sandbox_output for the attempt", async () => {
    const db = createMigratedTestD1();
    seedHandoff(db, ATTEMPT, DELIVERY);
    for (let index = 0; index < ATTEMPT_MAX_CHUNKS; index += 1) {
      await appendAttemptEvents(db, [
        {
          source: "sandbox",
          event: "sandbox_output",
          attempt_id: ATTEMPT,
          content: `chunk-${index}`,
          ts_ms: NOW + index,
        },
      ]);
    }
    const refused = await appendAttemptEvents(db, [
      {
        source: "sandbox",
        event: "sandbox_output",
        attempt_id: ATTEMPT,
        content: "chunk-9",
        ts_ms: NOW + 9,
      },
    ]);
    expect(refused).toBe(1);
    const chunks = rowsOf(
      db,
      "SELECT content FROM review_attempt_events WHERE attempt_id = ? AND event = 'sandbox_output'",
      ATTEMPT,
    );
    expect(chunks).toHaveLength(ATTEMPT_MAX_CHUNKS);
    expect(chunks.map((row) => row.content)).not.toContain("chunk-9");
    const budgets = rowsOf(
      db,
      "SELECT data_json FROM review_attempt_events WHERE attempt_id = ? AND event = 'log_budget_exhausted'",
      ATTEMPT,
    );
    expect(budgets).toHaveLength(1);
    expect(JSON.parse(budgets[0]!.data_json as string)).toEqual({
      limit: ATTEMPT_MAX_CHUNKS,
      events: ATTEMPT_MAX_CHUNKS,
    });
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
