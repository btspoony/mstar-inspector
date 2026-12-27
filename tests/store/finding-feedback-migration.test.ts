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

// migrations/0184_finding_feedback.sql — per-finding feedback and promotion
// metadata. No seed rows and no ALTER on existing tables.

const MIGRATION = "0184_finding_feedback.sql";
const BEFORE = migrationsAfter(2).filter(
  (name) => migrationNumber(name) < migrationNumber(MIGRATION),
);
const NOW = "2026-01-01T00:00:00.000Z";
const SHA = "a".repeat(40);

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

type CascadeFixture = {
  db: TestD1;
  targetId: string;
  secondTargetId: string;
  findingId: string;
};

function seedCascadeFixture(): CascadeFixture {
  const db = createMigratedTestD1();
  seedBot(db, "app-fb", 9501, { workspaceId: "default" });
  const targetId = seedTarget(db, "app-fb", {
    id: "target-fb",
    workspaceId: "default",
    repoOwner: "acme",
    repoName: "widgets",
  });
  const secondTargetId = seedTarget(db, "app-fb", {
    id: "target-fb-2",
    workspaceId: "default",
    repoOwner: "acme",
    repoName: "gadgets",
  });
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms)
       VALUES ('pub-fb', 'app-fb', 123, 'acme', 'widgets', 42, ?, 'review', 'confirmed',
               '{"version":1,"round":1}', 1000, 1000)`,
    )
    .run(SHA);
  insertReviewFinding(db, { id: "rf-fb", findingId: "f-1", targetId });
  return { db, targetId, secondTargetId, findingId: "rf-fb" };
}

function insertReviewFinding(
  db: TestD1,
  input: { id: string; findingId: string; targetId: string | null },
): void {
  db.raw
    .prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
       VALUES (?, 'app-fb', 123, 'acme', 'widgets', 42, ?, '{}',
               'pub-fb', 'pub-fb', ?, ?, 1, 1, 'open', 1000, 1000, ?)`,
    )
    .run(input.id, input.findingId, SHA, SHA, input.targetId);
}

function insertFeedbackRow(
  db: TestD1,
  input: {
    id: string;
    workspaceId?: string;
    targetId: string;
    reviewFindingId: string;
    signal?: string;
    promotedKind?: string | null;
    promotedScope?: string | null;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO finding_feedback
         (id, workspace_id, target_id, review_finding_id, owner, repo, pr_number, finding_id,
          signal, note, category, file_path, merge_class,
          created_by, created_at, updated_by, updated_at,
          promoted_at, promoted_kind, promoted_value, promoted_scope)
       VALUES (?, ?, ?, ?, 'acme', 'widgets', 42, 'f-1', ?, NULL, NULL, NULL, NULL,
               'owner', ?, 'owner', ?, NULL, ?, NULL, ?)`,
    )
    .run(
      input.id,
      input.workspaceId ?? "default",
      input.targetId,
      input.reviewFindingId,
      input.signal ?? "helpful",
      NOW,
      NOW,
      input.promotedKind ?? null,
      input.promotedScope ?? null,
    );
}

describe(`migrations/${MIGRATION}`, () => {
  test("applies on top of 0183 with the exact column order and types", () => {
    const db = preMigrationDb();
    expect(tableExists(db, "finding_feedback")).toBe(false);
    const beforeReviewFindings = columnsOf(db, "review_findings");
    const beforeReviewTargets = columnsOf(db, "review_targets");
    const beforeWorkspaces = columnsOf(db, "workspaces");

    applyMigration(db.raw, [MIGRATION]);

    expect(tableExists(db, "finding_feedback")).toBe(true);
    expect(columnsOf(db, "finding_feedback")).toEqual([
      { cid: 0, name: "id", type: "TEXT", notnull: 0, dflt_value: null, pk: 1 },
      { cid: 1, name: "workspace_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 2, name: "target_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 3, name: "review_finding_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 4, name: "owner", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 5, name: "repo", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 6, name: "pr_number", type: "INTEGER", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 7, name: "finding_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 8, name: "signal", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 9, name: "note", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
      { cid: 10, name: "category", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
      { cid: 11, name: "file_path", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
      { cid: 12, name: "merge_class", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
      { cid: 13, name: "created_by", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 14, name: "created_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 15, name: "updated_by", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 16, name: "updated_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 17, name: "promoted_at", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
      { cid: 18, name: "promoted_kind", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
      { cid: 19, name: "promoted_value", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
      { cid: 20, name: "promoted_scope", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
    ]);

    expect(columnsOf(db, "review_findings")).toEqual(beforeReviewFindings);
    expect(columnsOf(db, "review_targets")).toEqual(beforeReviewTargets);
    expect(columnsOf(db, "workspaces")).toEqual(beforeWorkspaces);
  });

  test("declares three cascading foreign keys to workspaces, review_targets, and review_findings", () => {
    const db = createMigratedTestD1();
    const keys = foreignKeysOf(db, "finding_feedback");
    expect(keys).toHaveLength(3);
    expect(keys.find((key) => key.from === "workspace_id")).toMatchObject({
      table: "workspaces",
      to: "id",
      on_delete: "CASCADE",
    });
    expect(keys.find((key) => key.from === "target_id")).toMatchObject({
      table: "review_targets",
      to: "id",
      on_delete: "CASCADE",
    });
    expect(keys.find((key) => key.from === "review_finding_id")).toMatchObject({
      table: "review_findings",
      to: "id",
      on_delete: "CASCADE",
    });
  });

  test("enforces UNIQUE (workspace_id, review_finding_id)", () => {
    const { db, targetId, findingId } = seedCascadeFixture();
    insertFeedbackRow(db, {
      id: "fb-1",
      targetId,
      reviewFindingId: findingId,
    });
    expect(() =>
      insertFeedbackRow(db, {
        id: "fb-2",
        targetId,
        reviewFindingId: findingId,
      }),
    ).toThrow(/UNIQUE constraint failed/);

    db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-other', 'ws-other', 'Other', ?)",
      )
      .run(NOW);
    insertFeedbackRow(db, {
      id: "fb-3",
      workspaceId: "ws-other",
      targetId,
      reviewFindingId: findingId,
    });

    insertReviewFinding(db, { id: "rf-fb-2", findingId: "f-2", targetId });
    insertFeedbackRow(db, {
      id: "fb-4",
      targetId,
      reviewFindingId: "rf-fb-2",
    });
    expect(db.raw.query("SELECT count(*) AS n FROM finding_feedback").get()).toEqual({ n: 3 });
  });

  test("rejects invalid signal, promoted_kind, and promoted_scope values", () => {
    const { db, targetId, findingId } = seedCascadeFixture();
    expect(() =>
      insertFeedbackRow(db, {
        id: "fb-invalid",
        targetId,
        reviewFindingId: findingId,
        signal: "bogus",
      }),
    ).toThrow(/CHECK constraint failed/);

    insertFeedbackRow(db, { id: "fb-1", targetId, reviewFindingId: findingId });
    expect(() =>
      db.raw.prepare("UPDATE finding_feedback SET signal = 'bogus' WHERE id = 'fb-1'").run(),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      db.raw.prepare("UPDATE finding_feedback SET promoted_kind = 'bogus' WHERE id = 'fb-1'").run(),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      db.raw
        .prepare("UPDATE finding_feedback SET promoted_scope = 'bogus' WHERE id = 'fb-1'")
        .run(),
    ).toThrow(/CHECK constraint failed/);

    db.raw
      .prepare(
        `UPDATE finding_feedback
            SET promoted_at = ?, promoted_kind = 'custom_rule', promoted_value = 'rule',
                promoted_scope = 'workspace'
          WHERE id = 'fb-1'`,
      )
      .run(NOW);
    db.raw
      .prepare(
        `UPDATE finding_feedback
            SET promoted_kind = 'path_ignore', promoted_scope = 'target'
          WHERE id = 'fb-1'`,
      )
      .run();
    expect(
      db.raw
        .query("SELECT promoted_kind, promoted_scope FROM finding_feedback WHERE id = 'fb-1'")
        .get(),
    ).toEqual({ promoted_kind: "path_ignore", promoted_scope: "target" });
  });

  test("creates declared indexes with exact columns and the unique pair index", () => {
    const db = createMigratedTestD1();
    const indexes = db.raw.query("PRAGMA index_list(finding_feedback)").all() as Array<{
      name: string;
      unique: number;
      origin: string;
      partial: number;
    }>;
    const expected: Array<{ name: string; columns: string[] }> = [
      {
        name: "idx_finding_feedback_pr",
        columns: ["workspace_id", "target_id", "owner", "repo", "pr_number"],
      },
      {
        name: "idx_finding_feedback_ws_signal",
        columns: ["workspace_id", "signal", "created_at"],
      },
      {
        name: "idx_finding_feedback_target",
        columns: ["target_id", "promoted_at"],
      },
    ];
    for (const { name, columns } of expected) {
      const index = indexes.find((entry) => entry.name === name);
      expect(index, name).toMatchObject({ origin: "c", unique: 0, partial: 0 });
      const indexColumns = db.raw.query(`PRAGMA index_info(${name})`).all() as Array<{
        seqno: number;
        name: string;
      }>;
      expect(
        indexColumns.sort((a, b) => a.seqno - b.seqno).map((column) => column.name),
        name,
      ).toEqual(columns);
    }

    const uniquePair = indexes.find((entry) => entry.origin === "u");
    expect(uniquePair).toBeDefined();
    const uniqueColumns = db.raw
      .query(`PRAGMA index_info(${uniquePair!.name})`)
      .all() as Array<{ seqno: number; name: string }>;
    expect(
      uniqueColumns.sort((a, b) => a.seqno - b.seqno).map((column) => column.name),
    ).toEqual(["workspace_id", "review_finding_id"]);
  });

  test("deleting a review finding, target, or workspace cascades feedback deletion", () => {
    const findingCase = seedCascadeFixture();
    insertFeedbackRow(findingCase.db, {
      id: "fb-finding",
      targetId: findingCase.targetId,
      reviewFindingId: findingCase.findingId,
    });
    findingCase.db.raw
      .prepare("DELETE FROM review_findings WHERE id = ?")
      .run(findingCase.findingId);
    expect(
      findingCase.db.raw.query("SELECT count(*) AS n FROM finding_feedback").get(),
    ).toEqual({ n: 0 });

    const targetCase = seedCascadeFixture();
    insertReviewFinding(targetCase.db, {
      id: "rf-legacy",
      findingId: "f-legacy",
      targetId: null,
    });
    insertFeedbackRow(targetCase.db, {
      id: "fb-target",
      targetId: targetCase.secondTargetId,
      reviewFindingId: "rf-legacy",
    });
    targetCase.db.raw
      .prepare("DELETE FROM review_targets WHERE id = ?")
      .run(targetCase.secondTargetId);
    expect(
      targetCase.db.raw.query("SELECT count(*) AS n FROM finding_feedback").get(),
    ).toEqual({ n: 0 });
    expect(
      targetCase.db.raw.query("SELECT id FROM review_findings WHERE id = 'rf-legacy'").get(),
    ).toEqual({ id: "rf-legacy" });

    const workspaceCase = seedCascadeFixture();
    workspaceCase.db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-cascade', 'ws-cascade', 'Cascade', ?)",
      )
      .run(NOW);
    insertFeedbackRow(workspaceCase.db, {
      id: "fb-workspace",
      workspaceId: "ws-cascade",
      targetId: workspaceCase.targetId,
      reviewFindingId: workspaceCase.findingId,
    });
    workspaceCase.db.raw.prepare("DELETE FROM workspaces WHERE id = 'ws-cascade'").run();
    expect(
      workspaceCase.db.raw.query("SELECT count(*) AS n FROM finding_feedback").get(),
    ).toEqual({ n: 0 });
  });
});
