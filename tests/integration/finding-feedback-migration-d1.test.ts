/**
 * Migration 0183 -> 0184 on a REAL local D1 (Miniflare/workerd), not
 * bun:sqlite: the proof of record for the `finding_feedback` table, its
 * constraints, indexes, cascading deletion, and pre-existing row survival.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { D1Database } from "@cloudflare/workers-types";
import { migrationFileStatements, openBillingDbBefore } from "./peer-server";

const MIGRATION = "0184_finding_feedback.sql";
const HEAD_SHA = "a".repeat(40);

type ColumnInfo = {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
};
type ForeignKey = { table: string; from: string; to: string; on_delete: string };
type IndexInfo = { name: string; unique: number; origin: string; partial: number };

let disposeDb: (() => Promise<void>) | null = null;

// Each test opens a fresh Miniflare D1 and replays the chain through 0183.
setDefaultTimeout(30_000);

afterEach(async () => {
  const dispose = disposeDb;
  disposeDb = null;
  await dispose?.();
});

async function dbThrough0183(): Promise<D1Database> {
  const previous = disposeDb;
  disposeDb = null;
  await previous?.();
  const opened = await openBillingDbBefore(MIGRATION);
  disposeDb = opened.dispose;
  return opened.db;
}

async function apply0184(db: D1Database): Promise<void> {
  // One D1 batch = one transaction, the way D1 applies a migration file.
  await db.batch(migrationFileStatements(MIGRATION).map((sql) => db.prepare(sql)));
}

async function rows<T>(db: D1Database, sql: string, ...binds: unknown[]): Promise<T[]> {
  const statement = binds.length === 0 ? db.prepare(sql) : db.prepare(sql).bind(...binds);
  return (await statement.all<T>()).results;
}

async function columnShape(
  db: D1Database,
  table: string,
): Promise<Array<[string, string, number, string | null, number]>> {
  const columns = await rows<ColumnInfo>(db, `PRAGMA table_info(${table})`);
  return columns.map((column) => [
    column.name,
    column.type,
    column.notnull,
    column.dflt_value,
    column.pk,
  ]);
}

async function foreignKeysOf(
  db: D1Database,
  table: string,
): Promise<Array<[string, string, string, string]>> {
  const fks = await rows<ForeignKey>(db, `PRAGMA foreign_key_list(${table})`);
  return fks
    .map((fk) => [fk.from, fk.table, fk.to, fk.on_delete] as [string, string, string, string])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

async function explicitIndexes(db: D1Database, table: string): Promise<string[]> {
  const list = await rows<IndexInfo>(db, `PRAGMA index_list(${table})`);
  const explicit: string[] = [];
  for (const index of list) {
    if (index.origin !== "c") continue;
    const found = await rows<{ sql: string | null }>(
      db,
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
      index.name,
    );
    if (found[0]?.sql != null) explicit.push(index.name);
  }
  return explicit.sort();
}

async function indexColumns(db: D1Database, name: string): Promise<Array<string | null>> {
  return (await rows<{ name: string | null }>(db, `PRAGMA index_info(${name})`)).map(
    (column) => column.name,
  );
}

async function tableSql(db: D1Database, name: string): Promise<string> {
  const found = await rows<{ sql: string | null }>(
    db,
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    name,
  );
  return found[0]?.sql ?? "";
}

async function seedRepresentativeRows(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, deleted_at, created_at, updated_at)
       VALUES ('app-1', 424242, 'migration-app', 'enc-key', 'enc-secret',
               'tester', 'active', NULL, datetime('now'), datetime('now'))`,
    ),
    db.prepare(
      `INSERT INTO review_bots (id, workspace_id, name, multiplier, created_at, updated_at)
       VALUES ('app-1', 'default', 'migration-app', 1, datetime('now'), datetime('now'))`,
    ),
    db.prepare(
      `INSERT INTO review_targets
         (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
          check_min_score, created_by, created_at, updated_at)
       VALUES ('target-1', 'default', 'app-1', 'migration-target', 1, 'acme', 'widgets',
               80, 'tester', datetime('now'), datetime('now'))`,
    ),
    db.prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms)
       VALUES ('pub-1', 'app-1', 123, 'acme', 'widgets', 42, ?, 'review', 'confirmed',
               '{"version":1,"round":1}', 1000, 1000)`,
    ).bind(HEAD_SHA),
    db.prepare(
      `INSERT INTO reviews
         (id, installation_id, owner, repo, pr_number, head_sha, base_sha, verdict,
          summary_md, model, provider, skill_version, raw_output, envelope, app_id,
          context_incomplete, duration_ms, round, target_id, bot_id)
       VALUES ('rev-1', 123, 'acme', 'widgets', 42, ?, ?, 'ship it', 'summary', 'model-1',
               'provider-1', 'skill-1', 'raw', NULL, 'app-1', 1, 250, 1, 'target-1', 'app-1')`,
    ).bind(HEAD_SHA, "b".repeat(40)),
    db.prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
       VALUES ('rf-1', 'app-1', 123, 'acme', 'widgets', 42, 'finding-1',
               '{"title":"Title","body":"Body","filePath":"src/a.ts","lineStart":1,"lineEnd":2,"mergeClass":"should-fix","category":"Logic","fingerprintHint":null}',
               'pub-1', 'pub-1', ?, ?, 1, 1, 'open', 1000, 1000, 'target-1')`,
    ).bind(HEAD_SHA, HEAD_SHA),
  ]);
}

function insertFeedback(
  db: D1Database,
  input: {
    id: string;
    reviewFindingId?: string;
    signal?: string;
    promotedKind?: string | null;
    promotedScope?: string | null;
  },
) {
  return db
    .prepare(
      `INSERT INTO finding_feedback
         (id, workspace_id, target_id, review_finding_id, owner, repo, pr_number, finding_id,
          signal, note, category, file_path, merge_class,
          created_by, created_at, updated_by, updated_at,
          promoted_at, promoted_kind, promoted_value, promoted_scope)
       VALUES (?, 'default', 'target-1', ?, 'acme', 'widgets', 42, 'finding-1',
               ?, NULL, NULL, NULL, NULL,
               'owner', '2026-01-01T00:00:00.000Z', 'owner', '2026-01-01T00:00:00.000Z',
               NULL, ?, NULL, ?)`,
    )
    .bind(
      input.id,
      input.reviewFindingId ?? "rf-1",
      input.signal ?? "helpful",
      input.promotedKind ?? null,
      input.promotedScope ?? null,
    )
    .run();
}

describe("0183 -> 0184 on real D1", () => {
  test("creates finding_feedback with exact shape, constraints, and indexes while preserving existing rows", async () => {
    const db = await dbThrough0183();
    expect(
      await rows<{ name: string }>(
        db,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'finding_feedback'",
      ),
    ).toEqual([]);
    await seedRepresentativeRows(db);
    const reviewsBefore = await rows<Record<string, unknown>>(
      db,
      "SELECT * FROM reviews WHERE id = 'rev-1'",
    );
    const findingsBefore = await rows<Record<string, unknown>>(
      db,
      "SELECT * FROM review_findings WHERE id = 'rf-1'",
    );
    expect(reviewsBefore).toHaveLength(1);
    expect(findingsBefore).toHaveLength(1);

    await apply0184(db);

    expect(await columnShape(db, "finding_feedback")).toEqual([
      ["id", "TEXT", 0, null, 1],
      ["workspace_id", "TEXT", 1, null, 0],
      ["target_id", "TEXT", 1, null, 0],
      ["review_finding_id", "TEXT", 1, null, 0],
      ["owner", "TEXT", 1, null, 0],
      ["repo", "TEXT", 1, null, 0],
      ["pr_number", "INTEGER", 1, null, 0],
      ["finding_id", "TEXT", 1, null, 0],
      ["signal", "TEXT", 1, null, 0],
      ["note", "TEXT", 0, null, 0],
      ["category", "TEXT", 0, null, 0],
      ["file_path", "TEXT", 0, null, 0],
      ["merge_class", "TEXT", 0, null, 0],
      ["created_by", "TEXT", 1, null, 0],
      ["created_at", "TEXT", 1, null, 0],
      ["updated_by", "TEXT", 1, null, 0],
      ["updated_at", "TEXT", 1, null, 0],
      ["promoted_at", "TEXT", 0, null, 0],
      ["promoted_kind", "TEXT", 0, null, 0],
      ["promoted_value", "TEXT", 0, null, 0],
      ["promoted_scope", "TEXT", 0, null, 0],
    ]);

    expect(await foreignKeysOf(db, "finding_feedback")).toEqual([
      ["review_finding_id", "review_findings", "id", "CASCADE"],
      ["target_id", "review_targets", "id", "CASCADE"],
      ["workspace_id", "workspaces", "id", "CASCADE"],
    ]);

    const sql = await tableSql(db, "finding_feedback");
    expect(sql).toContain(
      "CHECK (signal IN ('helpful','false_positive','intentional','noisy_style'))",
    );
    expect(sql).toContain(
      "CHECK (promoted_kind IS NULL OR promoted_kind IN ('custom_rule','path_ignore'))",
    );
    expect(sql).toContain(
      "CHECK (promoted_scope IS NULL OR promoted_scope IN ('workspace','target'))",
    );
    expect(sql).toContain("UNIQUE (workspace_id, review_finding_id)");

    expect(await explicitIndexes(db, "finding_feedback")).toEqual([
      "idx_finding_feedback_pr",
      "idx_finding_feedback_target",
      "idx_finding_feedback_ws_signal",
    ]);
    const indexByName = new Map(
      (await rows<IndexInfo>(db, "PRAGMA index_list(finding_feedback)")).map((index) => [
        index.name,
        index,
      ]),
    );
    expect(indexByName.get("idx_finding_feedback_pr")).toMatchObject({
      unique: 0,
      partial: 0,
    });
    expect(indexByName.get("idx_finding_feedback_target")).toMatchObject({
      unique: 0,
      partial: 0,
    });
    expect(indexByName.get("idx_finding_feedback_ws_signal")).toMatchObject({
      unique: 0,
      partial: 0,
    });
    expect(await indexColumns(db, "idx_finding_feedback_pr")).toEqual([
      "workspace_id",
      "target_id",
      "owner",
      "repo",
      "pr_number",
    ]);
    expect(await indexColumns(db, "idx_finding_feedback_ws_signal")).toEqual([
      "workspace_id",
      "signal",
      "created_at",
    ]);
    expect(await indexColumns(db, "idx_finding_feedback_target")).toEqual([
      "target_id",
      "promoted_at",
    ]);
    const uniquePair = [...indexByName.values()].find((index) => index.origin === "u");
    expect(uniquePair).toBeDefined();
    expect(await indexColumns(db, uniquePair!.name)).toEqual([
      "workspace_id",
      "review_finding_id",
    ]);

    await expect(
      insertFeedback(db, { id: "fb-bad-signal", signal: "bogus" }),
    ).rejects.toThrow(/CHECK constraint failed/);
    await expect(
      insertFeedback(db, { id: "fb-bad-kind", promotedKind: "bogus" }),
    ).rejects.toThrow(/CHECK constraint failed/);
    await expect(
      insertFeedback(db, { id: "fb-bad-scope", promotedScope: "bogus" }),
    ).rejects.toThrow(/CHECK constraint failed/);
    await insertFeedback(db, { id: "fb-1" });
    await expect(insertFeedback(db, { id: "fb-2" })).rejects.toThrow(/UNIQUE constraint failed/);

    expect(
      await rows<Record<string, unknown>>(db, "SELECT * FROM reviews WHERE id = 'rev-1'"),
    ).toEqual(reviewsBefore);
    expect(
      await rows<Record<string, unknown>>(db, "SELECT * FROM review_findings WHERE id = 'rf-1'"),
    ).toEqual(findingsBefore);
    expect(await rows(db, "PRAGMA foreign_key_check")).toEqual([]);
  });

  test("deleting a review finding cascades its feedback rows", async () => {
    const db = await dbThrough0183();
    await seedRepresentativeRows(db);
    await apply0184(db);
    await insertFeedback(db, { id: "fb-1" });
    expect(await rows<{ id: string }>(db, "SELECT id FROM finding_feedback")).toEqual([
      { id: "fb-1" },
    ]);

    await db.prepare("DELETE FROM review_findings WHERE id = 'rf-1'").run();
    expect(await rows<{ id: string }>(db, "SELECT id FROM finding_feedback")).toEqual([]);
  });
});
