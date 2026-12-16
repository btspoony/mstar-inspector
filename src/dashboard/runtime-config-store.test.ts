import { RECONCILE_DEFAULTS, RECONCILE_LIMITS, RECONCILE_RULES } from "../contracts/reconcile-settings";
import { describe, expect, test } from "bun:test";
import {
  CHECK_PROGRESS_DEFAULT_MS,
  CHECK_PROGRESS_KEY,
  CHECK_PROGRESS_MAX_MS,
  CHECK_PROGRESS_MIN_MS,
  CHECK_TERMINALIZE_DEFAULT,
  CHECK_TERMINALIZE_KEY,
  CHECK_UPDATE_DEFAULT,
  CHECK_UPDATE_KEY,
  COMMENT_CLAIM_ATTEMPTS_DEFAULT,
  COMMENT_CLAIM_ATTEMPTS_KEY,
  COMMENT_CLAIM_OUTBOX_DEFAULT,
  COMMENT_CLAIM_OUTBOX_KEY,
  COMMENT_CLAIM_RETRY_DEFAULT,
  COMMENT_CLAIM_RETRY_KEY,
  CONCURRENCY_MIN,
  DRAIN_CUSHION_DEFAULT,
  DRAIN_CUSHION_KEY,
  DRAIN_CUSHION_MAX,
  DRAIN_CUSHION_MIN,
  LIVENESS_HEARTBEAT_TIMEOUT_DEFAULT_MS,
  LIVENESS_HEARTBEAT_TIMEOUT_KEY,
  LIVENESS_HEARTBEAT_TIMEOUT_MAX_MS,
  LIVENESS_HEARTBEAT_TIMEOUT_MIN_MS,
  MULTI_PUSH_STRATEGY_KEY,
  MULTI_PUSH_STRATEGIES,
  PREEMPTION_GRACE_DEFAULT_MS,
  PREEMPTION_GRACE_KEY,
  PREEMPTION_GRACE_MAX_MS,
  PREEMPTION_GRACE_MIN_MS,
  RAPID_PUSH_DEBOUNCE_DEFAULT_MS,
  RAPID_PUSH_DEBOUNCE_KEY,
  RAPID_PUSH_DEBOUNCE_MAX_MS,
  RECHECK_ASSIGNMENT_DEFAULT,
  RECHECK_ASSIGNMENT_KEY,
  RECHECK_ASSIGNMENT_MAX,
  RECHECK_ASSIGNMENT_MIN,
  REVIEW_LEVEL_DEFAULT,
  REVIEW_LEVEL_KEY,
  RuntimeConfigError,
  SYSTEM_CONCURRENCY_DEFAULT,
  SYSTEM_CONCURRENCY_KEY,
  SYSTEM_CONCURRENCY_MAX,
  WORKSPACE_CONCURRENCY_DEFAULT,
  WORKSPACE_CONCURRENCY_KEY,
  WORKSPACE_CONCURRENCY_MAX,
  type EffectiveConcurrency,
  type RuntimeSettings,
  getCheckBudgets,
  getReconcileSettings,
  setReconcileSettings,
  getCommentClaimSettings,
  getEffectiveConcurrency,
  getRecheckAssignmentMaxBytes,
  getSystemConcurrency,
  getWorkspaceCheckMinScore,
  parseCheckProgress,
  parseDrainCushion,
  parseLivenessHeartbeatTimeout,
  parseMultiPushSettings,
  parsePreemptionGrace,
  parseWorkspaceConcurrency,
  readDefaultReviewLevel,
  readWorkspaceMultiPush,
  runtimeSettingsMap,
  setCheckBudgets,
  setCommentClaimSettings,
  setDefaultReviewLevel,
  setMultiPushSettings,
  setRecheckAssignmentMaxBytes,
  setSystemConcurrency,
  setWorkspaceDefaultConcurrency,
} from "./runtime-config-store";
import type { ReviewLevel } from "../../packages/shared/src/runtime";
import type { DashboardD1, DashboardD1Statement } from "./users";
import { createMigratedTestD1, type TestD1 } from "../../tests/store/helpers";

const WS = "ws_1";
const ACTOR = "operator";

function fixture() {
  const db = createMigratedTestD1();
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_at) VALUES (?1, ?1, 'ws one', '2026-11-03T00:00:00.000Z')`,
    )
    .run(WS);
  return db;
}

function storedWorkspace(db: TestD1): number | null {
  const row = db.raw
    .prepare("SELECT max_concurrent_reviews AS value FROM workspaces WHERE id = ?")
    .get(WS) as { value: number | null } | null;
  return row?.value ?? null;
}

function seedRuntimeSetting(db: TestD1, key: string, value: string): void {
  db.raw
    .prepare(
      `INSERT INTO review_runtime_settings (key, value, updated_at)
       VALUES (?1, ?2, '2026-11-03T00:00:00.000Z')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value);
}

function settingsFromDb(db: TestD1): RuntimeSettings {
  const rows = db.raw
    .prepare("SELECT key, value FROM review_runtime_settings")
    .all() as Array<{ key: string; value: unknown }>;
  return runtimeSettingsMap(rows);
}

function storedSystemRows(db: TestD1): Array<{ value: string }> {
  return db.raw.prepare("SELECT value FROM review_runtime_settings").all() as Array<{
    value: string;
  }>;
}

function auditRows(db: TestD1): Array<{ action: string; target_id: string }> {
  return db.raw
    .prepare("SELECT action, target_id FROM platform_audit_events ORDER BY action")
    .all() as Array<{ action: string; target_id: string }>;
}

function auditDetails(db: TestD1, action: string): Array<{ before: unknown; after: unknown }> {
  const rows = db.raw
    .prepare(
      `SELECT detail_json FROM platform_audit_events
        WHERE action = ?1 ORDER BY rowid`,
    )
    .all(action) as Array<{ detail_json: string }>;
  return rows.map((row) => JSON.parse(row.detail_json) as { before: unknown; after: unknown });
}

function failingDbWith(error: unknown): DashboardD1 {
  return {
    prepare() {
      throw error;
    },
    batch() {
      throw error;
    },
  };
}

const failingDb: DashboardD1 = failingDbWith(new Error("D1 unavailable"));

function dbWithRow(row: Record<string, unknown>): DashboardD1 {
  return {
    prepare() {
      const statement: DashboardD1Statement = {
        bind: () => statement,
        first: async () => row as never,
        all: async () => ({ results: [] }),
        run: async () => ({ results: [], meta: { changes: 0, last_row_id: 0 } }),
      };
      return statement;
    },
    batch: async () => [],
  };
}

function dbWithValues(setting: { system: unknown; workspace: unknown }): DashboardD1 {
  return dbWithRow({
    value: setting.system,
    system_value: setting.system,
    workspace_value: setting.workspace,
  });
}

describe("runtime-config-store", () => {
  test("absent rows fall back to 256/32 and effective 32, with no degraded reason", async () => {
    const db = fixture();
    expect(await getSystemConcurrency(db)).toEqual({
      concurrency: SYSTEM_CONCURRENCY_DEFAULT,
      degraded: false,
    });
    const effective = await getEffectiveConcurrency(db, WS);
    expect(effective).toEqual({
      system: SYSTEM_CONCURRENCY_DEFAULT,
      workspace: WORKSPACE_CONCURRENCY_DEFAULT,
      effective: WORKSPACE_CONCURRENCY_DEFAULT,
      degraded: false,
    });
    expect(Object.hasOwn(effective, "reason")).toBe(false);
  });

  test("effective is min(system, workspace_default) across both directions", async () => {
    const db = fixture();
    await setSystemConcurrency(db, 8, ACTOR);
    expect(await getEffectiveConcurrency(db, WS)).toEqual({
      system: 8,
      workspace: WORKSPACE_CONCURRENCY_DEFAULT,
      effective: 8,
      degraded: false,
    });
    await setSystemConcurrency(db, 20, ACTOR);
    expect(await setWorkspaceDefaultConcurrency(db, 12, ACTOR)).toBe(12);
    expect(await getEffectiveConcurrency(db, WS)).toEqual({
      system: 20,
      workspace: 12,
      effective: 12,
      degraded: false,
    });
  });

  test("workspace columns are read/write-dead; the platform rows resolve every workspace", async () => {
    const db = fixture();
    db.raw.prepare("UPDATE workspaces SET max_concurrent_reviews = 2 WHERE id = ?").run(WS);
    expect(await getEffectiveConcurrency(db, WS)).toEqual({
      system: SYSTEM_CONCURRENCY_DEFAULT,
      workspace: WORKSPACE_CONCURRENCY_DEFAULT,
      effective: WORKSPACE_CONCURRENCY_DEFAULT,
      degraded: false,
    });
    await setWorkspaceDefaultConcurrency(db, 12, ACTOR);
    expect(await getEffectiveConcurrency(db, "ws_another")).toEqual({
      system: SYSTEM_CONCURRENCY_DEFAULT,
      workspace: 12,
      effective: 12,
      degraded: false,
    });
    expect(storedWorkspace(db)).toBe(2);
  });

  test("an untrusted system value degrades both caps to the conservative 1", async () => {
    const db = fixture();
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at)
         VALUES (?1, 'not-a-number', '2026-11-03T00:00:00.000Z')`,
      )
      .run(SYSTEM_CONCURRENCY_KEY);
    expect(await getEffectiveConcurrency(db, WS)).toEqual({
      system: CONCURRENCY_MIN,
      workspace: CONCURRENCY_MIN,
      effective: CONCURRENCY_MIN,
      degraded: true,
      reason: "untrusted",
    });
    expect(await getSystemConcurrency(db)).toEqual({
      concurrency: CONCURRENCY_MIN,
      degraded: true,
      reason: "untrusted",
    });
  });

  test("an out-of-range stored system value is untrusted, not a default", async () => {
    const db = fixture();
    await setSystemConcurrency(db, SYSTEM_CONCURRENCY_MAX, ACTOR);
    db.raw
      .prepare("UPDATE review_runtime_settings SET value = ?2 WHERE key = ?1")
      .run(SYSTEM_CONCURRENCY_KEY, String(SYSTEM_CONCURRENCY_MAX + 1));
    expect(await getEffectiveConcurrency(db, WS)).toMatchObject({
      effective: CONCURRENCY_MIN,
      degraded: true,
      reason: "untrusted",
    });
  });

  test("an invalid workspace_default fails closed to 1 while keeping the readable system cap", async () => {
    for (const invalid of ["abc", "0", "33", "2.5", "-1"]) {
      const db = fixture();
      seedRuntimeSetting(db, WORKSPACE_CONCURRENCY_KEY, invalid);
      expect(parseWorkspaceConcurrency(settingsFromDb(db))).toEqual({
        value: CONCURRENCY_MIN,
        degraded: true,
        reason: "untrusted",
      });
      expect(await getEffectiveConcurrency(db, WS)).toEqual({
        system: SYSTEM_CONCURRENCY_DEFAULT,
        workspace: CONCURRENCY_MIN,
        effective: CONCURRENCY_MIN,
        degraded: true,
        reason: "untrusted",
      });
    }
  });

  test("parseWorkspaceConcurrency handles absent, null, undefined and valid rows", () => {
    expect(parseWorkspaceConcurrency(null)).toEqual({
      value: CONCURRENCY_MIN,
      degraded: true,
      reason: "read-failed",
    });
    expect(parseWorkspaceConcurrency(new Map())).toEqual({
      value: WORKSPACE_CONCURRENCY_DEFAULT,
      degraded: false,
    });
    expect(parseWorkspaceConcurrency(new Map([[WORKSPACE_CONCURRENCY_KEY, undefined]]))).toEqual({
      value: CONCURRENCY_MIN,
      degraded: true,
      reason: "malformed",
    });
    expect(parseWorkspaceConcurrency(new Map([[WORKSPACE_CONCURRENCY_KEY, null]]))).toEqual({
      value: CONCURRENCY_MIN,
      degraded: true,
      reason: "untrusted",
    });
    expect(parseWorkspaceConcurrency(new Map([[WORKSPACE_CONCURRENCY_KEY, "12"]]))).toEqual({
      value: 12,
      degraded: false,
    });
  });

  test("an unreadable result row or missing field degrades as malformed", async () => {
    const rowlessDb: DashboardD1 = {
      prepare() {
        const statement: DashboardD1Statement = {
          bind: () => statement,
          first: async () => null,
          all: async () => ({ results: [] }),
          run: async () => ({ results: [], meta: { changes: 0, last_row_id: 0 } }),
        };
        return statement;
      },
      batch: async () => [],
    };
    expect(await getEffectiveConcurrency(rowlessDb, WS)).toEqual({
      system: CONCURRENCY_MIN,
      workspace: CONCURRENCY_MIN,
      effective: CONCURRENCY_MIN,
      degraded: true,
      reason: "malformed",
    });
    const degraded: EffectiveConcurrency = {
      system: CONCURRENCY_MIN,
      workspace: CONCURRENCY_MIN,
      effective: CONCURRENCY_MIN,
      degraded: true,
      reason: "malformed",
    };
    for (const row of [{}, { workspace_value: 16 }, { system_value: "8" }]) {
      const db = dbWithRow(row);
      expect(await getSystemConcurrency(db)).toEqual({
        concurrency: CONCURRENCY_MIN,
        degraded: true,
        reason: "malformed",
      });
      expect(await getEffectiveConcurrency(db, WS)).toEqual(degraded);
    }
  });

  test("non-scalar stored values are untrusted instead of coerced", async () => {
    for (const bad of [["16"], true, { nested: "16" }, new Uint8Array([8])]) {
      const db = dbWithValues({ system: bad, workspace: bad });
      expect(await getEffectiveConcurrency(db, WS)).toEqual({
        system: CONCURRENCY_MIN,
        workspace: CONCURRENCY_MIN,
        effective: CONCURRENCY_MIN,
        degraded: true,
        reason: "untrusted",
      });
    }
    expect(
      await getEffectiveConcurrency(
        dbWithValues({ system: SYSTEM_CONCURRENCY_DEFAULT, workspace: ["8"] }),
        WS,
      ),
    ).toEqual({
      system: SYSTEM_CONCURRENCY_DEFAULT,
      workspace: CONCURRENCY_MIN,
      effective: CONCURRENCY_MIN,
      degraded: true,
      reason: "untrusted",
    });
  });

  test("stored numeric strings in range read as their values", async () => {
    const db = fixture();
    seedRuntimeSetting(db, SYSTEM_CONCURRENCY_KEY, "8");
    seedRuntimeSetting(db, WORKSPACE_CONCURRENCY_KEY, "12");
    expect(await getSystemConcurrency(db)).toEqual({ concurrency: 8, degraded: false });
    expect(await getEffectiveConcurrency(db, WS)).toEqual({
      system: 8,
      workspace: 12,
      effective: 8,
      degraded: false,
    });
  });

  test("a D1 read failure returns the conservative cap and degraded:true", async () => {
    expect(await getEffectiveConcurrency(failingDb, WS)).toEqual({
      system: CONCURRENCY_MIN,
      workspace: CONCURRENCY_MIN,
      effective: CONCURRENCY_MIN,
      degraded: true,
      reason: "read-failed",
    });
    expect(parseWorkspaceConcurrency(null)).toEqual({
      value: CONCURRENCY_MIN,
      degraded: true,
      reason: "read-failed",
    });
  });

  test("refused workspace-default values write nothing", async () => {
    const db = fixture();
    for (const invalid of [0, WORKSPACE_CONCURRENCY_MAX + 1, 2.5, "8"]) {
      await expect(
        setWorkspaceDefaultConcurrency(db, invalid as number, ACTOR),
      ).rejects.toThrow(RuntimeConfigError);
    }
    expect(storedSystemRows(db)).toEqual([]);
    expect(storedWorkspace(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("an accepted workspace-default write stores one row, audits before/after and leaves workspace columns dead", async () => {
    const db = fixture();
    expect(await setWorkspaceDefaultConcurrency(db, 16, ACTOR)).toBe(16);
    expect(storedSystemRows(db)).toEqual([{ value: "16" }]);
    expect(storedWorkspace(db)).toBeNull();
    expect(auditRows(db)).toEqual([
      { action: "runtime.concurrency.workspace_default.set", target_id: WORKSPACE_CONCURRENCY_KEY },
    ]);
    expect(auditDetails(db, "runtime.concurrency.workspace_default.set")).toEqual([
      { before: null, after: 16 },
    ]);
    await setWorkspaceDefaultConcurrency(db, 12, ACTOR);
    expect(auditDetails(db, "runtime.concurrency.workspace_default.set").at(-1)).toEqual({
      before: 16,
      after: 12,
    });
  });

  test("a corrupt workspace-default row audits before: null and the write repairs it", async () => {
    const db = fixture();
    for (const corrupt of ["abc", " 8", String(WORKSPACE_CONCURRENCY_MAX + 1)]) {
      seedRuntimeSetting(db, WORKSPACE_CONCURRENCY_KEY, corrupt);
      expect(await setWorkspaceDefaultConcurrency(db, 20, ACTOR)).toBe(20);
      expect(auditDetails(db, "runtime.concurrency.workspace_default.set").at(-1)).toEqual({
        before: null,
        after: 20,
      });
    }
  });

  test("non-integer and out-of-range system values are refused and write nothing", async () => {
    const db = fixture();
    await expect(setSystemConcurrency(db, 0, ACTOR)).rejects.toThrow();
    await expect(setSystemConcurrency(db, 2.5, ACTOR)).rejects.toThrow();
    await expect(setSystemConcurrency(db, SYSTEM_CONCURRENCY_MAX + 1, ACTOR)).rejects.toThrow();
    expect(storedSystemRows(db)).toEqual([]);
    expect(auditRows(db)).toEqual([]);
  });

  test("a corrupt system row audits before: null and the write repairs it", async () => {
    const db = fixture();
    const seed = db.raw.prepare(
      `INSERT OR REPLACE INTO review_runtime_settings (key, value, updated_at)
       VALUES (?1, ?2, '2026-11-03T00:00:00.000Z')`,
    );
    for (const corrupt of ["abc", " 8", String(SYSTEM_CONCURRENCY_MAX + 1)]) {
      seed.run(SYSTEM_CONCURRENCY_KEY, corrupt);
      expect(await setSystemConcurrency(db, 20, ACTOR)).toBe(20);
      expect(storedSystemRows(db)).toEqual([{ value: "20" }]);
      expect(auditDetails(db, "runtime.concurrency.system.set").at(-1)).toEqual({
        before: null,
        after: 20,
      });
    }
  });

  test("system writes keep the existing action, target and actor", async () => {
    const db = fixture();
    await setSystemConcurrency(db, 20, ACTOR);
    expect(await setSystemConcurrency(db, 24, ACTOR)).toBe(24);
    expect(auditDetails(db, "runtime.concurrency.system.set")).toEqual([
      { before: null, after: 20 },
      { before: 20, after: 24 },
    ]);
    const rows = db.raw
      .prepare(`SELECT actor_login, action, target_id FROM platform_audit_events ORDER BY action`)
      .all() as Array<{ actor_login: string; action: string; target_id: string }>;
    expect(rows).toEqual([
      {
        actor_login: ACTOR,
        action: "runtime.concurrency.system.set",
        target_id: SYSTEM_CONCURRENCY_KEY,
      },
      {
        actor_login: ACTOR,
        action: "runtime.concurrency.system.set",
        target_id: SYSTEM_CONCURRENCY_KEY,
      },
    ]);
  });

  test("multi-push absent rows use defaults and ignore the dead workspace columns", async () => {
    const db = fixture();
    db.raw
      .prepare(
        "UPDATE workspaces SET multi_push_strategy = 'coalesce_wait', rapid_push_debounce_ms = 0 WHERE id = ?",
      )
      .run(WS);
    expect(await readWorkspaceMultiPush(db, WS)).toEqual({
      strategy: "preempt",
      debounceMs: RAPID_PUSH_DEBOUNCE_DEFAULT_MS,
      degraded: false,
    });
    expect(await parseMultiPushSettings(new Map())).toEqual({
      strategy: "preempt",
      debounceMs: RAPID_PUSH_DEBOUNCE_DEFAULT_MS,
      degraded: false,
    });
  });

  test("multi-push stored rows round-trip", async () => {
    const db = fixture();
    seedRuntimeSetting(db, MULTI_PUSH_STRATEGY_KEY, "coalesce_wait");
    seedRuntimeSetting(db, RAPID_PUSH_DEBOUNCE_KEY, "0");
    expect(await readWorkspaceMultiPush(db, WS)).toEqual({
      strategy: "coalesce_wait",
      debounceMs: 0,
      degraded: false,
    });
  });

  test("invalid multi-push rows answer the defaults with degraded:true", async () => {
    for (const [key, value] of [
      [MULTI_PUSH_STRATEGY_KEY, "immediate"],
      [RAPID_PUSH_DEBOUNCE_KEY, "-1"],
      [RAPID_PUSH_DEBOUNCE_KEY, "60001"],
      [RAPID_PUSH_DEBOUNCE_KEY, "2.5"],
    ] as const) {
      const db = fixture();
      seedRuntimeSetting(db, key, value);
      expect(parseMultiPushSettings(settingsFromDb(db))).toEqual({
        strategy: "preempt",
        debounceMs: RAPID_PUSH_DEBOUNCE_DEFAULT_MS,
        degraded: true,
        reason: "untrusted",
      });
    }
    expect(parseMultiPushSettings(new Map([[MULTI_PUSH_STRATEGY_KEY, undefined]]))).toEqual({
      strategy: "preempt",
      debounceMs: RAPID_PUSH_DEBOUNCE_DEFAULT_MS,
      degraded: true,
      reason: "malformed",
    });
    expect(parseMultiPushSettings(null)).toEqual({
      strategy: "preempt",
      debounceMs: RAPID_PUSH_DEBOUNCE_DEFAULT_MS,
      degraded: true,
      reason: "read-failed",
    });
  });

  test("a D1 failure on the multi-push read answers defaults degraded", async () =>
    expect(await readWorkspaceMultiPush(failingDb, WS)).toEqual({
      strategy: "preempt",
      debounceMs: RAPID_PUSH_DEBOUNCE_DEFAULT_MS,
      degraded: true,
      reason: "read-failed",
    }));

  test("multi-push writes validate both keys before writing and audit one before/after row", async () => {
    const db = fixture();
    for (const invalid of [
      { strategy: "immediate" as never, debounceMs: 4000 },
      { strategy: "preempt" as const, debounceMs: -1 },
      { strategy: "preempt" as const, debounceMs: RAPID_PUSH_DEBOUNCE_MAX_MS + 1 },
      { strategy: "preempt" as const, debounceMs: 2.5 },
    ]) {
      await expect(setMultiPushSettings(db, invalid, ACTOR)).rejects.toThrow(RuntimeConfigError);
    }
    expect(storedSystemRows(db)).toEqual([]);
    expect(auditRows(db)).toEqual([]);

    expect(
      await setMultiPushSettings(
        db,
        { strategy: "coalesce_wait", debounceMs: 4000 },
        ACTOR,
      ),
    ).toEqual({ strategy: "coalesce_wait", debounceMs: 4000 });
    expect(
      Object.fromEntries(
        (db.raw.prepare("SELECT key, value FROM review_runtime_settings ORDER BY key").all() as Array<{
          key: string;
          value: string;
        }>).map((row) => [row.key, row.value]),
      ),
    ).toEqual({
      [MULTI_PUSH_STRATEGY_KEY]: "coalesce_wait",
      [RAPID_PUSH_DEBOUNCE_KEY]: "4000",
    });
    expect(await readWorkspaceMultiPush(db, WS)).toEqual({
      strategy: "coalesce_wait",
      debounceMs: 4000,
      degraded: false,
    });
    expect(auditRows(db)).toEqual([
      { action: "runtime.multi_push.set", target_id: "review.multi_push" },
    ]);
    expect(auditDetails(db, "runtime.multi_push.set")).toEqual([
      {
        before: { strategy: null, debounceMs: null },
        after: { strategy: "coalesce_wait", debounceMs: 4000 },
      },
    ]);
    await setMultiPushSettings(db, { strategy: "preempt", debounceMs: 8000 }, ACTOR);
    expect(auditDetails(db, "runtime.multi_push.set").at(-1)).toEqual({
      before: { strategy: "coalesce_wait", debounceMs: 4000 },
      after: { strategy: "preempt", debounceMs: 8000 },
    });
    expect(MULTI_PUSH_STRATEGIES).toEqual(["preempt", "coalesce_wait"]);
  });

  test("a corrupt multi-push row audits null before fields and the write repairs both rows", async () => {
    const db = fixture();
    seedRuntimeSetting(db, MULTI_PUSH_STRATEGY_KEY, "immediate");
    seedRuntimeSetting(db, RAPID_PUSH_DEBOUNCE_KEY, "60001");
    await setMultiPushSettings(db, { strategy: "preempt", debounceMs: 8000 }, ACTOR);
    expect(auditDetails(db, "runtime.multi_push.set").at(-1)).toEqual({
      before: { strategy: null, debounceMs: null },
      after: { strategy: "preempt", debounceMs: 8000 },
    });
  });
});

describe("check budgets", () => {
  function storedBudgetsRaw(db: TestD1): Record<string, string> {
    const rows = db.raw
      .prepare("SELECT key, value FROM review_runtime_settings ORDER BY key")
      .all() as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }

  test("absent rows fall back to the documented defaults, with no degraded reason", async () => {
    const budgets = await getCheckBudgets(fixture());
    expect(budgets).toEqual({
      terminalizeMs: CHECK_TERMINALIZE_DEFAULT,
      updateMs: CHECK_UPDATE_DEFAULT,
      degraded: false,
    });
    expect(Object.hasOwn(budgets, "reason")).toBe(false);
  });

  test("an untrusted or out-of-range stored value answers the defaults with degraded: true", async () => {
    for (const value of ["not-a-number", "999999", "0"]) {
      const db = fixture();
      db.raw
        .prepare(
          `INSERT INTO review_runtime_settings (key, value, updated_at)
           VALUES (?1, ?2, '2026-11-03T00:00:00.000Z')`,
        )
        .run(CHECK_UPDATE_KEY, value);
      expect(await getCheckBudgets(db), value).toEqual({
        terminalizeMs: CHECK_TERMINALIZE_DEFAULT,
        updateMs: CHECK_UPDATE_DEFAULT,
        degraded: true,
        reason: "untrusted",
      });
    }
  });

  test("a read failure answers the defaults with degraded: true and never throws", async () =>
    expect(await getCheckBudgets(failingDb)).toEqual({
      terminalizeMs: CHECK_TERMINALIZE_DEFAULT,
      updateMs: CHECK_UPDATE_DEFAULT,
      degraded: true,
      reason: "read-failed",
    }));

  test("an out-of-range pair is refused and writes nothing", async () => {
    const db = fixture();
    for (const pair of [
      { terminalizeMs: 999, updateMs: 5_000 },
      { terminalizeMs: 30_001, updateMs: 5_000 },
      { terminalizeMs: 10_000, updateMs: 499 },
      { terminalizeMs: 10_000, updateMs: 15_001 },
      { terminalizeMs: 10_000.5, updateMs: 5_000 },
    ]) {
      await expect(setCheckBudgets(db, pair, ACTOR)).rejects.toBeInstanceOf(RuntimeConfigError);
    }
    expect(storedBudgetsRaw(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });

  test("a pair whose wait does not exceed the send budget is refused with the relation only", async () => {
    const db = fixture();
    for (const pair of [
      { terminalizeMs: 5_000, updateMs: 5_000 },
      { terminalizeMs: 4_000, updateMs: 5_000 },
    ]) {
      const error = await setCheckBudgets(db, pair, ACTOR).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(RuntimeConfigError);
      expect((error as Error).message).toBe(
        "the terminalize timeout must be greater than the check update budget",
      );
    }
    expect(storedBudgetsRaw(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });

  test("an accepted pair lands both rows with one audit row, and reads back", async () => {
    const db = fixture();
    expect(await setCheckBudgets(db, { terminalizeMs: 12_000, updateMs: 7_000 }, ACTOR)).toEqual({
      terminalizeMs: 12_000,
      updateMs: 7_000,
    });
    expect(storedBudgetsRaw(db)).toEqual({
      [CHECK_TERMINALIZE_KEY]: "12000",
      [CHECK_UPDATE_KEY]: "7000",
    });
    expect(await getCheckBudgets(db)).toEqual({
      terminalizeMs: 12_000,
      updateMs: 7_000,
      degraded: false,
    });
    expect(auditRows(db)).toEqual([
      { action: "runtime.check_budgets.set", target_id: "review.check.budgets" },
    ]);
    expect(auditDetails(db, "runtime.check_budgets.set")).toEqual([
      {
        before: { terminalizeMs: null, updateMs: null },
        after: { terminalizeMs: 12_000, updateMs: 7_000 },
      },
    ]);

    await setCheckBudgets(db, { terminalizeMs: 9_000, updateMs: 6_000 }, ACTOR);
    expect(auditDetails(db, "runtime.check_budgets.set")[1]).toEqual({
      before: { terminalizeMs: 12_000, updateMs: 7_000 },
      after: { terminalizeMs: 9_000, updateMs: 6_000 },
    });
  });
});

describe("comment-claim settings", () => {
  function storedRows(db: TestD1): Record<string, string> {
    const rows = db.raw
      .prepare("SELECT key, value FROM review_runtime_settings ORDER BY key")
      .all() as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }

  test("absent rows fall back to the documented defaults without degrading", async () =>
    expect(await getCommentClaimSettings(fixture())).toEqual({
      retryMs: COMMENT_CLAIM_RETRY_DEFAULT,
      maxAttempts: COMMENT_CLAIM_ATTEMPTS_DEFAULT,
      outboxCap: COMMENT_CLAIM_OUTBOX_DEFAULT,
      degraded: false,
    }));

  test("an untrusted or out-of-range stored value answers the defaults with degraded: true", async () => {
    for (const [key, value] of [
      [COMMENT_CLAIM_RETRY_KEY, "fast"],
      [COMMENT_CLAIM_RETRY_KEY, "1000"],
      [COMMENT_CLAIM_ATTEMPTS_KEY, "0"],
      [COMMENT_CLAIM_ATTEMPTS_KEY, "11"],
      [COMMENT_CLAIM_OUTBOX_KEY, "0"],
      [COMMENT_CLAIM_OUTBOX_KEY, "101"],
    ] as const) {
      const db = fixture();
      db.raw
        .prepare(
          `INSERT INTO review_runtime_settings (key, value, updated_at)
           VALUES (?1, ?2, '2026-11-05T00:00:00.000Z')`,
        )
        .run(key, value);
      expect(await getCommentClaimSettings(db), `${key}=${value}`).toEqual({
        retryMs: COMMENT_CLAIM_RETRY_DEFAULT,
        maxAttempts: COMMENT_CLAIM_ATTEMPTS_DEFAULT,
        outboxCap: COMMENT_CLAIM_OUTBOX_DEFAULT,
        degraded: true,
      });
    }
  });

  test("a read failure answers the defaults with degraded: true and never throws", async () =>
    expect(await getCommentClaimSettings(failingDb)).toEqual({
      retryMs: COMMENT_CLAIM_RETRY_DEFAULT,
      maxAttempts: COMMENT_CLAIM_ATTEMPTS_DEFAULT,
      outboxCap: COMMENT_CLAIM_OUTBOX_DEFAULT,
      degraded: true,
    }));

  test("an out-of-range value is refused and writes nothing", async () => {
    const db = fixture();
    for (const value of [
      { retryMs: 29_999, maxAttempts: 3, outboxCap: 20 },
      { retryMs: 3_600_001, maxAttempts: 3, outboxCap: 20 },
      { retryMs: 300_000.5, maxAttempts: 3, outboxCap: 20 },
      { retryMs: 300_000, maxAttempts: 0, outboxCap: 20 },
      { retryMs: 300_000, maxAttempts: 11, outboxCap: 20 },
      { retryMs: 300_000, maxAttempts: 3, outboxCap: 0 },
      { retryMs: 300_000, maxAttempts: 3, outboxCap: 101 },
    ]) {
      await expect(setCommentClaimSettings(db, value, ACTOR)).rejects.toBeInstanceOf(
        RuntimeConfigError,
      );
    }
    expect(storedRows(db)).toEqual({});
    expect(auditRows(db)).toEqual([]);
  });

  test("an accepted trio lands three rows with one audit row, and reads back", async () => {
    const db = fixture();
    expect(
      await setCommentClaimSettings(db, { retryMs: 60_000, maxAttempts: 5, outboxCap: 10 }, ACTOR),
    ).toEqual({ retryMs: 60_000, maxAttempts: 5, outboxCap: 10 });
    expect(storedRows(db)).toEqual({
      [COMMENT_CLAIM_RETRY_KEY]: "60000",
      [COMMENT_CLAIM_ATTEMPTS_KEY]: "5",
      [COMMENT_CLAIM_OUTBOX_KEY]: "10",
    });
    expect(await getCommentClaimSettings(db)).toEqual({
      retryMs: 60_000,
      maxAttempts: 5,
      outboxCap: 10,
      degraded: false,
    });
    expect(auditRows(db)).toEqual([
      { action: "runtime.comment_claim.set", target_id: "review.comment_claim.budgets" },
    ]);
    expect(auditDetails(db, "runtime.comment_claim.set")).toEqual([
      {
        before: { retryMs: null, maxAttempts: null, outboxCap: null },
        after: { retryMs: 60_000, maxAttempts: 5, outboxCap: 10 },
      },
    ]);

    await setCommentClaimSettings(db, { retryMs: 45_000, maxAttempts: 2, outboxCap: 4 }, ACTOR);
    expect(auditDetails(db, "runtime.comment_claim.set")[1]).toEqual({
      before: { retryMs: 60_000, maxAttempts: 5, outboxCap: 10 },
      after: { retryMs: 45_000, maxAttempts: 2, outboxCap: 4 },
    });
  });
});

describe("default review level", () => {
  function storedLevel(db: TestD1): string | null {
    const row = db.raw
      .prepare("SELECT value FROM review_runtime_settings WHERE key = ?")
      .get(REVIEW_LEVEL_KEY) as { value: string } | null;
    return row?.value ?? null;
  }

  function seedLevel(db: TestD1, value: string): void {
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at)
         VALUES (?1, ?2, '2026-11-03T00:00:00.000Z')`,
      )
      .run(REVIEW_LEVEL_KEY, value);
  }

  test("an absent row reads the documented default without degrading", async () =>
    expect(await readDefaultReviewLevel(fixture())).toEqual({
      value: REVIEW_LEVEL_DEFAULT,
      degraded: false,
    }));

  test("a stored level reads back as itself", async () => {
    const db = fixture();
    seedLevel(db, "deep");
    expect(await readDefaultReviewLevel(db)).toEqual({ value: "deep", degraded: false });
  });

  test("an off-vocabulary stored value answers the default with degraded: true", async () => {
    for (const value of ["turbo", "QUICK", " deep", ""]) {
      const db = fixture();
      seedLevel(db, value);
      expect(await readDefaultReviewLevel(db), value).toEqual({
        value: REVIEW_LEVEL_DEFAULT,
        degraded: true,
      });
    }
  });

  test("a read failure answers the default with degraded: true and never throws", async () =>
    expect(await readDefaultReviewLevel(failingDb)).toEqual({
      value: REVIEW_LEVEL_DEFAULT,
      degraded: true,
    }));

  test("an off-vocabulary write is refused and writes nothing", async () => {
    const db = fixture();
    for (const value of ["turbo", "QUICK", ""]) {
      await expect(setDefaultReviewLevel(db, value as ReviewLevel, ACTOR)).rejects.toBeInstanceOf(
        RuntimeConfigError,
      );
    }
    expect(storedLevel(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("an accepted write lands the row with one audit row, and reads back", async () => {
    const db = fixture();
    expect(await setDefaultReviewLevel(db, "deep", ACTOR)).toBe("deep");
    expect(storedLevel(db)).toBe("deep");
    expect(await readDefaultReviewLevel(db)).toEqual({ value: "deep", degraded: false });
    expect(auditRows(db)).toEqual([
      { action: "runtime.review_level.set", target_id: REVIEW_LEVEL_KEY },
    ]);
    expect(auditDetails(db, "runtime.review_level.set")).toEqual([
      { before: null, after: "deep" },
    ]);

    await setDefaultReviewLevel(db, "quick", ACTOR);
    expect(auditDetails(db, "runtime.review_level.set")[1]).toEqual({
      before: "deep",
      after: "quick",
    });
  });

  test("a corrupt stored level is audited as null, not as the raw text", async () => {
    const db = fixture();
    seedLevel(db, "turbo");
    await setDefaultReviewLevel(db, "deep", ACTOR);
    expect(auditDetails(db, "runtime.review_level.set")).toEqual([{ before: null, after: "deep" }]);
  });
});

describe("recheck assignment budget", () => {
  function storedBudget(db: TestD1): string | null {
    const row = db.raw
      .prepare("SELECT value FROM review_runtime_settings WHERE key = ?")
      .get(RECHECK_ASSIGNMENT_KEY) as { value: string } | null;
    return row?.value ?? null;
  }

  function seedBudget(db: TestD1, value: string): void {
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at)
         VALUES (?1, ?2, '2026-11-03T00:00:00.000Z')`,
      )
      .run(RECHECK_ASSIGNMENT_KEY, value);
  }

  test("an absent row reads the runner's documented default without degrading", async () =>
    expect(await getRecheckAssignmentMaxBytes(fixture())).toEqual({
      maxBytes: RECHECK_ASSIGNMENT_DEFAULT,
      degraded: false,
    }));

  test("a stored value reads back as itself", async () => {
    const db = fixture();
    seedBudget(db, "131072");
    expect(await getRecheckAssignmentMaxBytes(db)).toEqual({ maxBytes: 131_072, degraded: false });
  });

  test("an untrusted or out-of-range stored value answers the default with degraded: true", async () => {
    for (const value of ["not-a-number", String(RECHECK_ASSIGNMENT_MIN - 1), String(RECHECK_ASSIGNMENT_MAX + 1), "0"]) {
      const db = fixture();
      seedBudget(db, value);
      expect(await getRecheckAssignmentMaxBytes(db), value).toEqual({
        maxBytes: RECHECK_ASSIGNMENT_DEFAULT,
        degraded: true,
      });
    }
  });

  test("a read failure answers the default with degraded: true and never throws", async () =>
    expect(await getRecheckAssignmentMaxBytes(failingDb)).toEqual({
      maxBytes: RECHECK_ASSIGNMENT_DEFAULT,
      degraded: true,
    }));

  test("an out-of-range or non-integer write is refused and writes nothing", async () => {
    const db = fixture();
    for (const value of [
      RECHECK_ASSIGNMENT_MIN - 1,
      RECHECK_ASSIGNMENT_MAX + 1,
      131_072.5,
      0,
    ]) {
      await expect(setRecheckAssignmentMaxBytes(db, value, ACTOR)).rejects.toBeInstanceOf(
        RuntimeConfigError,
      );
    }
    expect(storedBudget(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("an accepted write lands the row with one audit row, and reads back", async () => {
    const db = fixture();
    expect(await setRecheckAssignmentMaxBytes(db, 131_072, ACTOR)).toBe(131_072);
    expect(storedBudget(db)).toBe("131072");
    expect(await getRecheckAssignmentMaxBytes(db)).toEqual({ maxBytes: 131_072, degraded: false });
    expect(auditRows(db)).toEqual([
      { action: "runtime.recheck_assignment.set", target_id: RECHECK_ASSIGNMENT_KEY },
    ]);
    expect(auditDetails(db, "runtime.recheck_assignment.set")).toEqual([
      { before: { maxBytes: null }, after: { maxBytes: 131_072 } },
    ]);

    await setRecheckAssignmentMaxBytes(db, 200_000, ACTOR);
    expect(auditDetails(db, "runtime.recheck_assignment.set")[1]).toEqual({
      before: { maxBytes: 131_072 },
      after: { maxBytes: 200_000 },
    });
  });

  test("a corrupt stored value is audited as null, not as the raw text", async () => {
    const db = fixture();
    seedBudget(db, "not-a-number");
    await setRecheckAssignmentMaxBytes(db, 65_536, ACTOR);
    expect(auditDetails(db, "runtime.recheck_assignment.set")).toEqual([
      { before: { maxBytes: null }, after: { maxBytes: 65_536 } },
    ]);
  });
});

describe("workspace check_min_score default", () => {
  test("NULL reads the platform default; a stored value round-trips", async () => {
    const db = fixture();
    expect(await getWorkspaceCheckMinScore(db, WS)).toEqual({ minScore: 60, degraded: false });

    for (const value of [45, 0, 100]) {
      db.raw.prepare("UPDATE workspaces SET check_min_score = ? WHERE id = ?").run(value, WS);
      expect(await getWorkspaceCheckMinScore(db, WS)).toEqual({ minScore: value, degraded: false });
    }
  });

  test("an untrusted stored value reads the platform default, flagged", async () => {
    const db = fixture();
    db.raw.run("PRAGMA ignore_check_constraints = ON");
    db.raw.prepare("UPDATE workspaces SET check_min_score = 'maybe' WHERE id = ?").run(WS);
    db.raw.run("PRAGMA ignore_check_constraints = OFF");
    expect(await getWorkspaceCheckMinScore(db, WS)).toEqual({
      minScore: 60,
      degraded: true,
      reason: "untrusted",
    });
  });

  test("a present row without the selected field degrades as malformed, not as absent", async () => {
    expect(await getWorkspaceCheckMinScore(dbWithRow({}), WS)).toEqual({
      minScore: 60,
      degraded: true,
      reason: "malformed",
    });
  });

  test("a read failing on the floor column degrades as malformed, not read-failed", async () => {
    const db = failingDbWith(new Error("D1_ERROR: no such column: check_min_score"));
    expect(await getWorkspaceCheckMinScore(db, WS)).toEqual({
      minScore: 60,
      degraded: true,
      reason: "malformed",
    });
  });

  test("a read failing on any other missing column or table stays read-failed", async () => {
    for (const message of ["D1_ERROR: no such column: deleted_at", "no such table: workspaces"]) {
      expect(await getWorkspaceCheckMinScore(failingDbWith(new Error(message)), WS)).toEqual({
        minScore: 60,
        degraded: true,
        reason: "read-failed",
      });
    }
  });

  test("a generic read failure stays read-failed", async () =>
    expect(await getWorkspaceCheckMinScore(failingDbWith(new Error("network unreachable")), WS)).toEqual({
      minScore: 60,
      degraded: true,
      reason: "read-failed",
    }));

  test("a retired workspace is absent, and a read failure answers the default, flagged", async () => {
    const db = fixture();
    db.raw
      .prepare("UPDATE workspaces SET check_min_score = 70, deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?")
      .run(WS);
    expect(await getWorkspaceCheckMinScore(db, WS)).toEqual({ minScore: 60, degraded: false });
    expect(await getWorkspaceCheckMinScore(failingDb, WS)).toEqual({
      minScore: 60,
      degraded: true,
      reason: "read-failed",
    });
  });
});

describe("reconciler settings snapshot", () => {
  test("timeout minima round-trip, smaller writes fail, and stored smaller values degrade", async () => {
    const db = createMigratedTestD1();
    const fields = ["lifecycleRunBudgetMs", "lifecyclePerRequestMs", "checkRunBudgetMs", "checkPerRequestMs"] as const;
    const values = { ...RECONCILE_DEFAULTS };
    for (const field of fields) values[field] = RECONCILE_LIMITS[field].min;
    await setReconcileSettings(db, values, "operator");
    expect(await getReconcileSettings(db)).toEqual({ values, issue: null });
    for (const field of fields) {
      const lower = values[field] - 1;
      await expect(setReconcileSettings(db, { ...values, [field]: lower }, "operator")).rejects.toMatchObject({ reason: "invalid_value" });
      expect(await getReconcileSettings(db)).toEqual({ values, issue: null });
      const key = RECONCILE_RULES[field].key;
      db.raw.prepare("UPDATE review_runtime_settings SET value=? WHERE key=?").run(String(lower), key);
      expect(await getReconcileSettings(db)).toEqual({ values: RECONCILE_DEFAULTS, issue: { kind: "invalid_rows", keys: expect.arrayContaining([key]) } });
      db.raw.prepare("UPDATE review_runtime_settings SET value=? WHERE key=?").run(String(values[field]), key);
    }
    db.raw.close();
  });

  test("publication allowance leaves thread admission headroom on writes and reads", async () => {
    const db = createMigratedTestD1();
    const invalid = { ...RECONCILE_DEFAULTS, lifecycleMaxRequests: 80, lifecyclePublicationLaneMaxRequests: 70, lifecycleThreadOperationRequests: 15 };
    await expect(setReconcileSettings(db, invalid, "operator")).rejects.toMatchObject({ reason: "invalid_value" });
    expect(await getReconcileSettings(db)).toEqual({ values: RECONCILE_DEFAULTS, issue: null });
    const valid = { ...invalid, lifecyclePublicationLaneMaxRequests: 65 };
    await setReconcileSettings(db, valid, "operator");
    expect(await getReconcileSettings(db)).toEqual({ values: valid, issue: null });
    db.raw.prepare("UPDATE review_runtime_settings SET value='70' WHERE key='platform.reconcile.lifecycle.publication_lane_max_requests'").run();
    expect(await getReconcileSettings(db)).toEqual({
      values: RECONCILE_DEFAULTS,
      issue: { kind: "invalid_rows", keys: ["platform.reconcile.lifecycle.publication_lane_max_requests", "platform.reconcile.lifecycle.thread_operation_requests"] },
    });
    db.raw.close();
  });

  test("previously accepted one-request budgets now fall back with key-only diagnostics", async () => {
    const db = createMigratedTestD1();
    for (const key of [
      "platform.reconcile.check.max_requests",
      "platform.reconcile.check.row_max_requests",
      "platform.reconcile.lifecycle.max_requests",
      "platform.reconcile.lifecycle.thread_operation_requests",
      "platform.reconcile.lifecycle.publication_lane_max_requests",
    ]) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key,value,updated_at) VALUES (?,'1','now')").run(key);
      expect(await getReconcileSettings(db)).toEqual({
        values: RECONCILE_DEFAULTS, issue: { kind: "invalid_rows", keys: [key] },
      });
      db.raw.prepare("DELETE FROM review_runtime_settings WHERE key=?").run(key);
    }
    db.raw.close();
  });

  test("explicit-retry bounds round-trip, degrade on stored out-of-range rows, and default when absent", async () => {
    const db = createMigratedTestD1();
    expect(await getReconcileSettings(db)).toMatchObject({
      values: { lifecycleTriggerMaxAttempts: 2, lifecycleTriggerCooldownMs: 300_000 },
      issue: null,
    });
    const values = { ...RECONCILE_DEFAULTS, lifecycleTriggerMaxAttempts: 1, lifecycleTriggerCooldownMs: 60_000 };
    await setReconcileSettings(db, values, "operator");
    expect(await getReconcileSettings(db)).toEqual({ values, issue: null });
    for (const [field, invalid] of [
      ["lifecycleTriggerMaxAttempts", 0],
      ["lifecycleTriggerCooldownMs", 59_999],
    ] as const) {
      await expect(setReconcileSettings(db, { ...values, [field]: invalid }, "operator"))
        .rejects.toMatchObject({ reason: "invalid_value" });
    }
    for (const [field, stored] of [["lifecycleTriggerMaxAttempts", "11"], ["lifecycleTriggerCooldownMs", "1"]] as const) {
      const key = RECONCILE_RULES[field].key;
      db.raw.prepare("UPDATE review_runtime_settings SET value=? WHERE key=?").run(stored, key);
      expect(await getReconcileSettings(db)).toMatchObject({ values: RECONCILE_DEFAULTS, issue: { kind: "invalid_rows", keys: [key] } });
      db.raw.prepare("UPDATE review_runtime_settings SET value=? WHERE key=?").run(String(values[field]), key);
    }
    db.raw.close();
  });

  test("absent rows use unchanged defaults and valid overrides round-trip", async () => {
    const db = createMigratedTestD1();
    expect(await getReconcileSettings(db)).toEqual({ values: RECONCILE_DEFAULTS, issue: null });
    const values = { ...RECONCILE_DEFAULTS, checkSelectLimit: 1, lifecycleMaxAttempts: 2 };
    await setReconcileSettings(db, values, "operator");
    expect(await getReconcileSettings(db)).toEqual({ values, issue: null });
    db.raw.close();
  });

  test("invalid rows and relations revert the entire snapshot with key-only diagnostics", async () => {
    const db = createMigratedTestD1();
    const set = (key: string, value: string) => db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value, "now");
    await setReconcileSettings(db, { ...RECONCILE_DEFAULTS, checkSelectLimit: 1 }, "operator");
    set("platform.reconcile.lifecycle.max_attempts", "sensitive-invalid-value");
    expect(await getReconcileSettings(db)).toEqual({
      values: RECONCILE_DEFAULTS, issue: { kind: "invalid_rows", keys: ["platform.reconcile.lifecycle.max_attempts"] },
    });
    set("platform.reconcile.lifecycle.max_attempts", "2");
    set("platform.reconcile.lifecycle.max_requests", "1");
    const read = await getReconcileSettings(db);
    expect(read.values).toEqual(RECONCILE_DEFAULTS);
    expect(read.issue?.kind).toBe("invalid_rows");
    db.raw.close();
  });

  test("read failure is distinguished without exposing the error or stored values", async () => {
    const db = { prepare: () => { throw new Error("sensitive database error"); } } as unknown as DashboardD1;
    expect(await getReconcileSettings(db)).toEqual({ values: RECONCILE_DEFAULTS, issue: { kind: "read_failed" } });
  });
});

describe("preemption grace parsing", () => {
  const settings = (value: unknown) => new Map([[PREEMPTION_GRACE_KEY, value]]);

  test("null answers the default, marked read-failed", () => {
    expect(parsePreemptionGrace(null)).toEqual({
      graceMs: PREEMPTION_GRACE_DEFAULT_MS,
      degraded: true,
      reason: "read-failed",
    });
  });

  test("absent key answers the default, not degraded", () => {
    expect(parsePreemptionGrace(new Map())).toEqual({
      graceMs: PREEMPTION_GRACE_DEFAULT_MS,
      degraded: false,
    });
  });

  test("in-range stored values parse, including the boundaries", () => {
    expect(parsePreemptionGrace(settings("7000"))).toEqual({ graceMs: 7000, degraded: false });
    expect(parsePreemptionGrace(settings(PREEMPTION_GRACE_MIN_MS))).toEqual({
      graceMs: PREEMPTION_GRACE_MIN_MS,
      degraded: false,
    });
    expect(parsePreemptionGrace(settings(PREEMPTION_GRACE_MAX_MS))).toEqual({
      graceMs: PREEMPTION_GRACE_MAX_MS,
      degraded: false,
    });
  });

  test("untrusted stored values answer the default, marked untrusted", () => {
    for (const raw of ["abc", String(PREEMPTION_GRACE_MIN_MS - 1), String(PREEMPTION_GRACE_MAX_MS + 1), 1.5]) {
      expect(parsePreemptionGrace(settings(raw)), JSON.stringify(raw)).toEqual({
        graceMs: PREEMPTION_GRACE_DEFAULT_MS,
        degraded: true,
        reason: "untrusted",
      });
    }
  });

  test("a malformed undefined value answers the default, marked malformed", () => {
    expect(parsePreemptionGrace(settings(undefined))).toEqual({
      graceMs: PREEMPTION_GRACE_DEFAULT_MS,
      degraded: true,
      reason: "malformed",
    });
  });
});

describe("coordinator settings parsing", () => {
  type Parsed = { value: number; degraded: boolean; reason?: string };
  const cases: Array<{
    name: string;
    key: string;
    defaultValue: number;
    min: number;
    max: number;
    parse: (settings: RuntimeSettings | null) => Parsed;
  }> = [
    {
      name: "liveness heartbeat timeout",
      key: LIVENESS_HEARTBEAT_TIMEOUT_KEY,
      defaultValue: LIVENESS_HEARTBEAT_TIMEOUT_DEFAULT_MS,
      min: LIVENESS_HEARTBEAT_TIMEOUT_MIN_MS,
      max: LIVENESS_HEARTBEAT_TIMEOUT_MAX_MS,
      parse: (settings: RuntimeSettings | null) => {
        const read = parseLivenessHeartbeatTimeout(settings);
        return { value: read.heartbeatTimeoutMs, degraded: read.degraded, reason: read.reason };
      },
    },
    {
      name: "preemption drain cushion",
      key: DRAIN_CUSHION_KEY,
      defaultValue: DRAIN_CUSHION_DEFAULT,
      min: DRAIN_CUSHION_MIN,
      max: DRAIN_CUSHION_MAX,
      parse: (settings: RuntimeSettings | null) => {
        const read = parseDrainCushion(settings);
        return { value: read.cushion, degraded: read.degraded, reason: read.reason };
      },
    },
    {
      name: "check progress interval",
      key: CHECK_PROGRESS_KEY,
      defaultValue: CHECK_PROGRESS_DEFAULT_MS,
      min: CHECK_PROGRESS_MIN_MS,
      max: CHECK_PROGRESS_MAX_MS,
      parse: (settings: RuntimeSettings | null) => {
        const read = parseCheckProgress(settings);
        return { value: read.progressIntervalMs, degraded: read.degraded, reason: read.reason };
      },
    },
  ];

  for (const c of cases) {
    test(`${c.name}: null settings answer the default, marked read-failed`, () => {
      expect(c.parse(null)).toEqual({
        value: c.defaultValue,
        degraded: true,
        reason: "read-failed",
      });
    });

    test(`${c.name}: absent key answers the default, not degraded`, () => {
      expect(c.parse(new Map())).toEqual({ value: c.defaultValue, degraded: false });
    });

    test(`${c.name}: both range ends are accepted`, () => {
      for (const value of [c.min, c.max]) {
        expect(c.parse(new Map([[c.key, String(value)]]))).toEqual({
          value,
          degraded: false,
        });
      }
    });

    test(`${c.name}: untrusted stored values answer the default, marked untrusted`, () => {
      for (const raw of ["abc", c.min - 1, c.max + 1, String(c.min - 1), String(c.max + 1), 1.5]) {
        expect(c.parse(new Map([[c.key, raw]])), JSON.stringify(raw)).toEqual({
          value: c.defaultValue,
          degraded: true,
          reason: "untrusted",
        });
      }
    });
  }
});
