import { describe, expect, test } from "bun:test";
import type { DashboardD1 } from "../dashboard/users";
import { createMigratedTestD1 } from "../../tests/store/helpers";
import {
  readMultiPushSettings,
  type MultiPushSettingsLogFields,
} from "./multi-push-settings-reader";

const WS = "ws_multi_push";

function fixture() {
  const db = createMigratedTestD1();
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_at) VALUES (?1, ?1, 'ws one', '2026-11-03T00:00:00.000Z')`,
    )
    .run(WS);
  return db;
}

function capture() {
  const warns: Array<{ fields: MultiPushSettingsLogFields; msg?: string }> = [];
  const log = {
    warn: (fields: MultiPushSettingsLogFields, msg?: string) => void warns.push({ fields, msg }),
  };
  return { warns, log };
}

const failingDb: DashboardD1 = {
  prepare() {
    throw new Error("D1 unavailable");
  },
  batch() {
    throw new Error("D1 unavailable");
  },
};

describe("readMultiPushSettings", () => {
  test("absent platform rows answer the defaults without degrading or warning", async () => {
    const { warns, log } = capture();
    expect(await readMultiPushSettings(fixture(), WS, log)).toEqual({
      strategy: "preempt",
      debounceMs: 8000,
      degraded: false,
    });
    expect(warns).toEqual([]);
  });

  test("stored platform rows round-trip without degrading", async () => {
    const db = fixture();
    const seed = db.raw.prepare(
      `INSERT INTO review_runtime_settings (key, value, updated_at)
       VALUES (?, ?, '2026-11-03T00:00:00.000Z')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    seed.run("review.multi_push.strategy", "coalesce_wait");
    seed.run("review.multi_push.rapid_push_debounce_ms", "0");
    const { warns, log } = capture();
    expect(await readMultiPushSettings(db, WS, log)).toEqual({
      strategy: "coalesce_wait",
      debounceMs: 0,
      degraded: false,
    });
    expect(warns).toEqual([]);
  });

  test("workspace columns are ignored by the platform reader", async () => {
    const db = fixture();
    db.raw
      .prepare(
        "UPDATE workspaces SET multi_push_strategy = 'coalesce_wait', rapid_push_debounce_ms = 0 WHERE id = ?",
      )
      .run(WS);
    const { warns, log } = capture();
    expect(await readMultiPushSettings(db, WS, log)).toEqual({
      strategy: "preempt",
      debounceMs: 8000,
      degraded: false,
    });
    expect(warns).toEqual([]);
  });

  test("invalid stored platform rows answer the defaults, mark degraded and log one warn", async () => {
    const db = fixture();
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at)
         VALUES ('review.multi_push.strategy', 'immediate', '2026-11-03T00:00:00.000Z')`,
      )
      .run();
    const { warns, log } = capture();
    expect(await readMultiPushSettings(db, WS, log)).toEqual({
      strategy: "preempt",
      debounceMs: 8000,
      degraded: true,
      reason: "untrusted",
    });
    expect(warns).toHaveLength(1);
    expect(warns[0]?.fields).toEqual({
      event: "review_multi_push_degraded",
      workspace_id: WS,
      strategy: "preempt",
      debounce_ms: 8000,
      degraded_reason: "untrusted",
    });
  });

  test("a failed read answers the defaults, marks degraded, and logs exactly one warn", async () => {
    const { warns, log } = capture();
    expect(await readMultiPushSettings(failingDb, WS, log)).toEqual({
      strategy: "preempt",
      debounceMs: 8000,
      degraded: true,
      reason: "read-failed",
    });
    expect(warns).toHaveLength(1);
    expect(warns[0]?.fields).toEqual({
      event: "review_multi_push_degraded",
      workspace_id: WS,
      strategy: "preempt",
      debounce_ms: 8000,
      degraded_reason: "read-failed",
    });
  });

});
