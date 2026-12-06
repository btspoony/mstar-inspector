import { describe, expect, test } from "bun:test";
import { appendAttemptEvents, readDeliveryEvents } from "../../src/store/attempt-log-store";
import { createMigratedTestD1, type TestD1 } from "./helpers";

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

function capturing(db: TestD1, captured: string[]): TestD1 {
  return {
    ...db,
    prepare(sql) {
      captured.push(sql);
      return db.prepare(sql);
    },
  };
}

function plan(db: TestD1, sql: string): string {
  const params = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => "");
  return (db.raw.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
    .map(({ detail }) => detail)
    .join("\n");
}

describe("delivery-key event reads (EXPLAIN QUERY PLAN)", () => {
  test("0141 replaces the partial delivery index with a full (delivery_key, ts_ms, id) index", () => {
    const db = createMigratedTestD1();
    const indexes = db.raw.query("PRAGMA index_list(review_attempt_events)").all() as Array<{
      name: string;
      partial: number;
    }>;
    const delivery = indexes.find((index) => index.name === "idx_review_attempt_events_delivery");
    expect(delivery).toBeDefined();
    expect(delivery!.partial).toBe(0);
    const columns = db.raw.query("PRAGMA index_info(idx_review_attempt_events_delivery)").all() as Array<{
      name: string;
    }>;
    expect(columns.map((column) => column.name)).toEqual(["delivery_key", "ts_ms", "id"]);
  });

  test("readDeliveryEvents searches that index without scanning or sorting the retained table", async () => {
    const db = createMigratedTestD1();
    await appendAttemptEvents(db, [
      { source: "webhook", event: "webhook_enqueued", delivery_key: "delivery-a", data: {}, ts_ms: NOW },
      { source: "webhook", event: "webhook_enqueued", delivery_key: "delivery-b", data: {}, ts_ms: NOW + 1 },
    ]);
    const captured: string[] = [];
    const events = await readDeliveryEvents(capturing(db, captured), "delivery-a");
    expect(events).toHaveLength(1);

    const sql = captured.find((query) => query.includes("FROM review_attempt_events") && query.includes("delivery_key = ?"));
    expect(sql).toBeDefined();
    const detail = plan(db, sql!);
    expect(detail).toMatch(/SEARCH review_attempt_events USING (COVERING )?INDEX idx_review_attempt_events_delivery/);
    expect(detail).not.toMatch(/SCAN review_attempt_events/);
    expect(detail).not.toMatch(/USE TEMP B-TREE/);
  });
});
