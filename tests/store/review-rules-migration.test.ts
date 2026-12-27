import { describe, expect, test } from "bun:test";
import {
  applyMigration,
  createMigratedTestD1,
  createTestD1,
  migrationNumber,
  migrationsAfter,
  seedBot,
  seedTarget,
  type TestD1,
} from "./helpers";

// migrations/0182_workspace_repo_review_rules.sql — workspace default review
// rules and per-target overrides. No seed rows and no ALTER on existing tables.

const MIGRATION = "0182_workspace_repo_review_rules.sql";
const BEFORE = migrationsAfter(2).filter(
  (name) => migrationNumber(name) < migrationNumber(MIGRATION),
);

type TableColumn = {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: unknown;
  pk: number;
};

type ForeignKey = {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string;
  on_update: string;
  on_delete: string;
  match: string;
};

function preMigrationDb(): TestD1 {
  const db = createTestD1();
  applyMigration(db.raw, BEFORE);
  return db;
}

function columnsOf(db: TestD1, table: string): TableColumn[] {
  return db.raw.query(`PRAGMA table_info(${table})`).all() as TableColumn[];
}

function foreignKeysOf(db: TestD1, table: string): ForeignKey[] {
  return db.raw.query(`PRAGMA foreign_key_list(${table})`).all() as ForeignKey[];
}

function tableExists(db: TestD1, table: string): boolean {
  return (
    db.raw
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) !== null
  );
}

describe(`migrations/${MIGRATION}`, () => {
  test("applies on top of 0181 with the exact column order and defaults", () => {
    const db = preMigrationDb();
    expect(tableExists(db, "workspace_review_rules")).toBe(false);
    expect(tableExists(db, "target_review_rules")).toBe(false);

    applyMigration(db.raw, [MIGRATION]);

    const workspaceColumns = columnsOf(db, "workspace_review_rules");
    expect(workspaceColumns.map((column) => column.name)).toEqual([
      "workspace_id",
      "custom_rules",
      "path_ignore_globs_json",
      "target_branches_json",
      "output_language",
      "updated_by",
      "updated_at",
    ]);
    expect(workspaceColumns.find((column) => column.name === "workspace_id")).toMatchObject({
      type: "TEXT",
      notnull: 0,
      pk: 1,
    });
    expect(workspaceColumns.find((column) => column.name === "custom_rules")).toMatchObject({
      type: "TEXT",
      notnull: 0,
      dflt_value: null,
    });
    expect(
      workspaceColumns.find((column) => column.name === "path_ignore_globs_json"),
    ).toMatchObject({ type: "TEXT", notnull: 1, dflt_value: "'[]'" });
    expect(
      workspaceColumns.find((column) => column.name === "target_branches_json"),
    ).toMatchObject({ type: "TEXT", notnull: 1, dflt_value: "'[]'" });
    expect(workspaceColumns.find((column) => column.name === "output_language")).toMatchObject({
      type: "TEXT",
      notnull: 0,
      dflt_value: null,
    });
    expect(workspaceColumns.find((column) => column.name === "updated_by")).toMatchObject({
      type: "TEXT",
      notnull: 1,
      dflt_value: null,
    });
    expect(workspaceColumns.find((column) => column.name === "updated_at")).toMatchObject({
      type: "TEXT",
      notnull: 1,
      dflt_value: null,
    });

    const targetColumns = columnsOf(db, "target_review_rules");
    expect(targetColumns.map((column) => column.name)).toEqual([
      "target_id",
      "workspace_id",
      "custom_rules",
      "path_ignore_globs_json",
      "target_branches_json",
      "output_language",
      "updated_by",
      "updated_at",
    ]);
    expect(targetColumns.find((column) => column.name === "target_id")).toMatchObject({
      type: "TEXT",
      notnull: 0,
      pk: 1,
    });
    expect(targetColumns.find((column) => column.name === "workspace_id")).toMatchObject({
      type: "TEXT",
      notnull: 1,
      dflt_value: null,
    });
    for (const nullable of [
      "custom_rules",
      "path_ignore_globs_json",
      "target_branches_json",
      "output_language",
    ]) {
      expect(targetColumns.find((column) => column.name === nullable), nullable).toMatchObject({
        type: "TEXT",
        notnull: 0,
        dflt_value: null,
      });
    }
    expect(targetColumns.find((column) => column.name === "updated_by")).toMatchObject({
      type: "TEXT",
      notnull: 1,
    });
    expect(targetColumns.find((column) => column.name === "updated_at")).toMatchObject({
      type: "TEXT",
      notnull: 1,
    });
  });

  test("declares cascading foreign keys to workspaces and review_targets", () => {
    const db = createMigratedTestD1();

    const workspaceKeys = foreignKeysOf(db, "workspace_review_rules");
    expect(workspaceKeys).toHaveLength(1);
    expect(workspaceKeys[0]).toMatchObject({
      table: "workspaces",
      from: "workspace_id",
      on_delete: "CASCADE",
    });

    const targetKeys = foreignKeysOf(db, "target_review_rules");
    expect(targetKeys).toHaveLength(2);
    expect(targetKeys.find((key) => key.from === "target_id")).toMatchObject({
      table: "review_targets",
      on_delete: "CASCADE",
    });
    expect(targetKeys.find((key) => key.from === "workspace_id")).toMatchObject({
      table: "workspaces",
      on_delete: "CASCADE",
    });
  });

  test("creates idx_target_review_rules_workspace on target_review_rules(workspace_id)", () => {
    const db = createMigratedTestD1();
    const indexes = db.raw.query("PRAGMA index_list(target_review_rules)").all() as Array<{
      name: string;
      unique: number;
      origin: string;
      partial: number;
    }>;
    expect(indexes.some((index) => index.name === "idx_target_review_rules_workspace")).toBe(true);
    const indexColumns = db.raw
      .query("PRAGMA index_info(idx_target_review_rules_workspace)")
      .all() as Array<{ seqno: number; cid: number; name: string }>;
    expect(indexColumns.map((column) => column.name)).toEqual(["workspace_id"]);
  });

  test("leaves workspaces, review_targets, and review_config_override_mask unchanged", () => {
    const db = preMigrationDb();
    const beforeWorkspaces = columnsOf(db, "workspaces");
    const beforeTargets = columnsOf(db, "review_targets");
    expect(beforeTargets.some((column) => column.name === "review_config_override_mask")).toBe(
      true,
    );

    applyMigration(db.raw, [MIGRATION]);

    expect(columnsOf(db, "workspaces")).toEqual(beforeWorkspaces);
    expect(columnsOf(db, "review_targets")).toEqual(beforeTargets);
  });

  test("existing workspace and target rows survive the upgrade with no seed rows", () => {
    const db = preMigrationDb();
    seedBot(db, "app-rules", 9101, { workspaceId: "default" });
    const targetId = seedTarget(db, "app-rules", {
      id: "target-rules",
      repoOwner: "acme",
      repoName: "widgets",
    });

    applyMigration(db.raw, [MIGRATION]);

    expect(
      db.raw.query("SELECT id, deleted_at FROM review_targets WHERE id = ?").get(targetId),
    ).toEqual({ id: targetId, deleted_at: null });
    expect(
      db.raw.query("SELECT count(*) AS n FROM workspace_review_rules").get(),
    ).toEqual({ n: 0 });
    expect(db.raw.query("SELECT count(*) AS n FROM target_review_rules").get()).toEqual({ n: 0 });
  });

  test("defaults apply on insert and foreign keys are enforced", () => {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        "INSERT INTO workspace_review_rules (workspace_id, updated_by, updated_at) VALUES ('default', 'owner', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    expect(
      db.raw
        .query(
          "SELECT custom_rules, path_ignore_globs_json, target_branches_json, output_language FROM workspace_review_rules WHERE workspace_id = 'default'",
        )
        .get(),
    ).toEqual({
      custom_rules: null,
      path_ignore_globs_json: "[]",
      target_branches_json: "[]",
      output_language: null,
    });

    seedBot(db, "app-defaults", 9102, { workspaceId: "default" });
    const targetId = seedTarget(db, "app-defaults", { id: "target-defaults" });
    db.raw
      .prepare(
        "INSERT INTO target_review_rules (target_id, workspace_id, updated_by, updated_at) VALUES (?, 'default', 'owner', '2026-01-01T00:00:00.000Z')",
      )
      .run(targetId);
    expect(
      db.raw
        .query(
          "SELECT custom_rules, path_ignore_globs_json, target_branches_json, output_language FROM target_review_rules WHERE target_id = ?",
        )
        .get(targetId),
    ).toEqual({
      custom_rules: null,
      path_ignore_globs_json: null,
      target_branches_json: null,
      output_language: null,
    });

    expect(() =>
      db.raw
        .prepare(
          "INSERT INTO workspace_review_rules (workspace_id, updated_by, updated_at) VALUES ('missing-ws', 'owner', '2026-01-01T00:00:00.000Z')",
        )
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
    expect(() =>
      db.raw
        .prepare(
          "INSERT INTO target_review_rules (target_id, workspace_id, updated_by, updated_at) VALUES ('missing-target', 'default', 'owner', '2026-01-01T00:00:00.000Z')",
        )
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
  });

  test("deleting a target or workspace cascades its review-rules rows", () => {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-cascade', 'ws-cascade', 'Cascade', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    db.raw
      .prepare(
        "INSERT INTO workspace_review_rules (workspace_id, updated_by, updated_at) VALUES ('ws-cascade', 'owner', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    seedBot(db, "app-cascade", 9103, { workspaceId: "ws-cascade" });
    const targetId = seedTarget(db, "app-cascade", {
      id: "target-cascade",
      workspaceId: "ws-cascade",
    });
    db.raw
      .prepare(
        "INSERT INTO target_review_rules (target_id, workspace_id, updated_by, updated_at) VALUES (?, 'ws-cascade', 'owner', '2026-01-01T00:00:00.000Z')",
      )
      .run(targetId);

    db.raw.prepare("DELETE FROM review_targets WHERE id = ?").run(targetId);
    expect(
      db.raw.query("SELECT count(*) AS n FROM target_review_rules WHERE target_id = ?").get(targetId),
    ).toEqual({ n: 0 });
    expect(
      db.raw
        .query("SELECT count(*) AS n FROM workspace_review_rules WHERE workspace_id = 'ws-cascade'")
        .get(),
    ).toEqual({ n: 1 });

    db.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-solo', 'ws-solo', 'Solo', '2026-01-01T00:00:00.000Z')")
      .run();
    db.raw
      .prepare(
        "INSERT INTO workspace_review_rules (workspace_id, updated_by, updated_at) VALUES ('ws-solo', 'owner', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    db.raw.prepare("DELETE FROM workspaces WHERE id = 'ws-solo'").run();
    expect(
      db.raw
        .query("SELECT count(*) AS n FROM workspace_review_rules WHERE workspace_id = 'ws-solo'")
        .get(),
    ).toEqual({ n: 0 });
  });
});
