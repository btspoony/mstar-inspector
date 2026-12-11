import { describe, expect, test } from "bun:test";
import { createTestD1, migrationNumber, migrationsAfter, seedBot, type TestD1 } from "./helpers";
import { applyMigrations } from "../helpers/migration-shapes";

const MIGRATION = "0159_review_config_override_mask.sql";
const PREVIOUS = "0158_workspace_installations.sql";

const BEFORE = migrationsAfter(2).filter((name) => migrationNumber(name) <= migrationNumber(PREVIOUS));

const WS = "default";

function dbAt0158(): TestD1 {
  const db = createTestD1();
  applyMigrations(db, BEFORE);
  seedBot(db, "bot-1", 7001);
  return db;
}

function insertTarget(db: TestD1, id: string, follow: 0 | 1, repoId: number): void {
  db.raw
    .prepare(
      `INSERT INTO review_targets
         (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
          follow_workspace_defaults, review_trigger_mode, review_level, check_min_score,
          check_pass_verdicts, created_by, created_at, updated_at)
       VALUES (?, ?, 'bot-1', ?, ?, 'acme', ?, ?, 'manual', 'deep', 70,
               '["ship it"]', 'acme', datetime('now'), datetime('now'))`,
    )
    .run(id, WS, id, repoId, id, follow);
}

function row(db: TestD1, id: string): { follow_workspace_defaults: number; review_config_override_mask: number } {
  return db.raw
    .query(
      "SELECT follow_workspace_defaults, review_config_override_mask FROM review_targets WHERE id = ?",
    )
    .get(id) as { follow_workspace_defaults: number; review_config_override_mask: number };
}

function migrate(db: TestD1): void {
  applyMigrations(db, [MIGRATION]);
}

describe("migration 0159: the per-setting review override mask", () => {
  test("maps a legacy following row to mask 0 and an explicit row to all six bits", () => {
    const db = dbAt0158();
    insertTarget(db, "t-follow", 1, 501);
    insertTarget(db, "t-explicit", 0, 502);

    migrate(db);

    expect(row(db, "t-follow")).toEqual({ follow_workspace_defaults: 1, review_config_override_mask: 0 });
    expect(row(db, "t-explicit")).toEqual({ follow_workspace_defaults: 0, review_config_override_mask: 63 });
    // The stored override columns are untouched: an explicit row still answers
    // every setting from exactly the values it answered before.
    expect(
      db.raw
        .query(
          `SELECT review_trigger_mode, review_level, check_min_score, check_pass_verdicts
             FROM review_targets WHERE id = 't-explicit'`,
        )
        .get(),
    ).toEqual({
      review_trigger_mode: "manual",
      review_level: "deep",
      check_min_score: 70,
      check_pass_verdicts: '["ship it"]',
    });
  });

  test("keeps the legacy switch and the mask coherent in both directions", () => {
    const db = dbAt0158();
    insertTarget(db, "t-1", 1, 503);
    migrate(db);

    db.raw.prepare("UPDATE review_targets SET follow_workspace_defaults = 0 WHERE id = 't-1'").run();
    expect(row(db, "t-1")).toEqual({ follow_workspace_defaults: 0, review_config_override_mask: 63 });

    db.raw.prepare("UPDATE review_targets SET review_config_override_mask = 16 WHERE id = 't-1'").run();
    expect(row(db, "t-1")).toEqual({ follow_workspace_defaults: 0, review_config_override_mask: 16 });

    db.raw.prepare("UPDATE review_targets SET review_config_override_mask = 0 WHERE id = 't-1'").run();
    expect(row(db, "t-1")).toEqual({ follow_workspace_defaults: 1, review_config_override_mask: 0 });

    // A legacy writer that only knows the switch still states the same thing.
    insertTarget(db, "t-2", 0, 505);
    expect(row(db, "t-2")).toEqual({ follow_workspace_defaults: 0, review_config_override_mask: 63 });
    insertTarget(db, "t-3", 1, 506);
    expect(row(db, "t-3")).toEqual({ follow_workspace_defaults: 1, review_config_override_mask: 0 });
  });

  test("refuses a mask outside the six bits", () => {
    const db = dbAt0158();
    insertTarget(db, "t-1", 0, 504);
    migrate(db);

    expect(() =>
      db.raw.prepare("UPDATE review_targets SET review_config_override_mask = 64 WHERE id = 't-1'").run(),
    ).toThrow();
    expect(() =>
      db.raw.prepare("UPDATE review_targets SET review_config_override_mask = -1 WHERE id = 't-1'").run(),
    ).toThrow();
  });
});
