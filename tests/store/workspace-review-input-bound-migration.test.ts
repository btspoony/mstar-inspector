import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyMigration,
  createMigratedTestD1,
  createTestD1,
  execMigrationScript,
  migrationNumber,
  migrationsAfter,
  type TestD1,
} from "./helpers";
import { WORKFLOW_INPUT_MAX_BYTES } from "../../src/review-budget";

// migrations/0159_workspace_review_input_bound.sql — the workspace's
// adoption-input byte bound. NULL is the absent choice and reads the platform
// ceiling; the column never invents a tenant bound.

const MIGRATION = "0159_workspace_review_input_bound.sql";
const SCRIPT = readFileSync(join(import.meta.dir, "../../migrations", MIGRATION), "utf8");
const BEFORE = migrationsAfter(2).filter((name) => migrationNumber(name) < migrationNumber(MIGRATION));

/** The world 0159 applies over: every migration before it, on a fresh DB. */
function preMigrationDb(): TestD1 {
  const db = createTestD1();
  applyMigration(db.raw, BEFORE);
  return db;
}

function column(db: TestD1): { type: string; notnull: number; dflt_value: unknown } | undefined {
  return (
    db.raw.query("PRAGMA table_info(workspaces)").all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: unknown;
    }>
  ).find((entry) => entry.name === "adoption_input_max_bytes");
}

describe(`migrations/${MIGRATION}`, () => {
  test("a fresh database carries the column nullable and default-free, with the seeded workspace unchanged", () => {
    const db = createMigratedTestD1();

    expect(column(db)).toMatchObject({ type: "INTEGER", notnull: 0, dflt_value: null });
    // No backfill: the seeded workspace keeps the absent choice, which reads
    // the CURRENT platform ceiling rather than a number frozen at migration time.
    expect(db.raw.query("SELECT adoption_input_max_bytes FROM workspaces WHERE id = 'default'").get()).toEqual({
      adoption_input_max_bytes: null,
    });
  });

  test("the upgrade adds the column without touching existing workspace rows or their choices", () => {
    const db = preMigrationDb();
    db.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_at, max_concurrent_reviews, check_min_score)
         VALUES ('ws-live', 'ws-live', 'Live', '2026-01-01T00:00:00.000Z', 8, 75)`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_at, deleted_at)
         VALUES ('ws-retired', 'ws-retired', 'Retired', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')`,
      )
      .run();

    execMigrationScript(db.raw, SCRIPT);

    expect(column(db)).toMatchObject({ type: "INTEGER", notnull: 0, dflt_value: null });
    expect(
      db.raw
        .query(
          `SELECT id, max_concurrent_reviews, check_min_score, adoption_input_max_bytes
             FROM workspaces ORDER BY id`,
        )
        .all(),
    ).toEqual([
      { id: "default", max_concurrent_reviews: null, check_min_score: null, adoption_input_max_bytes: null },
      { id: "ws-live", max_concurrent_reviews: 8, check_min_score: 75, adoption_input_max_bytes: null },
      { id: "ws-retired", max_concurrent_reviews: null, check_min_score: null, adoption_input_max_bytes: null },
    ]);
  });

  test("the CHECK refuses a non-integer, below-minimum or above-ceiling bound and accepts both boundaries", () => {
    const db = createMigratedTestD1();
    for (const bad of [0, -1, 60.5, WORKFLOW_INPUT_MAX_BYTES + 1]) {
      expect(() =>
        db.raw.prepare("UPDATE workspaces SET adoption_input_max_bytes = ? WHERE id = 'default'").run(bad),
      ).toThrow();
    }
    for (const accepted of [1, WORKFLOW_INPUT_MAX_BYTES]) {
      db.raw
        .prepare("UPDATE workspaces SET adoption_input_max_bytes = ? WHERE id = 'default'")
        .run(accepted);
      expect(db.raw.query("SELECT adoption_input_max_bytes FROM workspaces WHERE id = 'default'").get()).toEqual({
        adoption_input_max_bytes: accepted,
      });
    }
  });
});
