/**
 * Migration 0179 on a REAL local D1 (Miniflare/workerd), not bun:sqlite:
 * proves the `review_publications` rebuild, temporary child FK indexes, and
 * child-row preservation when D1 runs the migration file inside one batch
 * transaction.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { D1Database } from "@cloudflare/workers-types";
import { migrationFileStatements, openBillingDbBefore } from "./peer-server";

const MIGRATION = "0179_review_publications_active_unique.sql";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const HEAD_C = "c".repeat(40);
const HEAD_D = "d".repeat(40);
const HEAD_E = "e".repeat(40);

const CHILD_TABLES = [
  "review_findings",
  "review_finding_rounds",
  "review_threads",
  "review_checks",
  "review_publication_trigger_actions",
  "check_recovery_owed",
] as const;

type IndexInfo = { name: string; unique: number; origin: string; partial: number };

let disposeDb: (() => Promise<void>) | null = null;

setDefaultTimeout(30_000);

afterEach(async () => {
  const dispose = disposeDb;
  disposeDb = null;
  await dispose?.();
});

async function dbThrough0178(): Promise<D1Database> {
  const previous = disposeDb;
  disposeDb = null;
  await previous?.();
  const opened = await openBillingDbBefore(MIGRATION);
  disposeDb = opened.dispose;
  return opened.db;
}

async function apply0179(db: D1Database): Promise<void> {
  // One D1 batch = one transaction, the way D1 applies a migration file.
  await db.batch(migrationFileStatements(MIGRATION).map((sql) => db.prepare(sql)));
}

async function rows<T>(db: D1Database, sql: string, ...binds: unknown[]): Promise<T[]> {
  const statement = binds.length === 0 ? db.prepare(sql) : db.prepare(sql).bind(...binds);
  return (await statement.all<T>()).results;
}

async function tableRows(db: D1Database, table: string): Promise<Array<Record<string, unknown>>> {
  return rows<Record<string, unknown>>(db, `SELECT * FROM ${table} ORDER BY id`);
}

async function indexSql(db: D1Database, name: string): Promise<string> {
  const found = await rows<{ sql: string | null }>(
    db,
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
    name,
  );
  return found[0]?.sql ?? "";
}

async function indexColumns(db: D1Database, name: string): Promise<Array<string | null>> {
  return (await rows<{ name: string | null }>(db, `PRAGMA index_info(${name})`)).map(
    (column) => column.name,
  );
}

function insertPublication(
  db: D1Database,
  id: string,
  headSha: string,
  phase: string,
  kind: "review" | "degraded" = "review",
) {
  return db
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms)
       VALUES (?, 'app-1', 123, 'acme', 'widgets', 42, ?, ?, ?, '{"version":1,"round":1}', 1000, 1000)`,
    )
    .bind(id, headSha, kind, phase);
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
    insertPublication(db, "pub-prepared", HEAD_A, "prepared"),
    insertPublication(db, "pub-applied", HEAD_B, "applied"),
    insertPublication(db, "pub-failed", HEAD_C, "failed"),
    insertPublication(db, "pub-superseded", HEAD_D, "superseded"),
    insertPublication(db, "pub-degraded", HEAD_E, "applied", "degraded"),
    // Finding row referenced by rounds/threads; first and last span two publications.
    db.prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms)
       VALUES ('finding-1', 'app-1', 123, 'acme', 'widgets', 42, 'fp-1', '{}',
               'pub-prepared', 'pub-applied', ?, ?, 1, 1, 'open', 1000, 1000)`,
    ).bind(HEAD_A, HEAD_B),
    db.prepare(
      `INSERT INTO review_finding_rounds
         (id, finding_row_id, publication_id, head_sha, round, assessment_json, created_ms)
       VALUES ('round-1', 'finding-1', 'pub-applied', ?, 1, '{}', 1000)`,
    ).bind(HEAD_B),
    db.prepare(
      `INSERT INTO review_threads
         (id, finding_row_id, publication_id, app_id, installation_id, owner, repo, pr_number,
          original_sha, round, intent_json, resolution_state, created_ms, updated_ms)
       VALUES ('thread-1', 'finding-1', 'pub-applied', 'app-1', 123, 'acme', 'widgets', 42, ?, 1, '{}', 'pending', 1000, 1000)`,
    ).bind(HEAD_B),
    db.prepare(
      `INSERT INTO review_checks
         (id, app_id, github_app_id, installation_id, owner, repo, pr_number, head_sha,
          triggered_by, action, attempt_key, generation, external_id, create_state,
          execution_deadline_ms, desired, observed, recovery_state, publication_id,
          created_ms, updated_ms)
       VALUES ('check-1', 'app-1', 1001, 123, 'acme', 'widgets', 42, ?, 'pull_request', 'opened',
               'attempt-1', 1, 'external-1', 'not-sent', 9000, 'in_progress', 'unknown', 'pending',
               'pub-applied', 1000, 1000)`,
    ).bind(HEAD_B),
    db.prepare(
      `INSERT INTO review_publication_trigger_actions
         (id, publication_id, trigger_id, actor, prior_evidence, prior_recovery_state, prior_action,
          prior_reason, action_generation, outcome, reason, next_ms, created_ms)
       VALUES ('trigger-action-1', 'pub-applied', 'trigger-1', 'operator', NULL, 'pending', 'idle',
               NULL, 1, 'armed', 'admitted', NULL, 1000)`,
    ),
    db.prepare(
      `INSERT INTO check_recovery_owed
         (id, publication_id, trigger_id, app_id, installation_id, owner, repo, pr_number, head_sha,
          triggered_by, action, cause, create_state, check_attempt_id, alert, attempts, next_attempt_ms,
          created_ms, updated_ms)
       VALUES ('owed-1', 'pub-applied', 'owed-trigger-1', 'app-1', 123, 'acme', 'widgets', 42, ?,
               'pull_request', 'opened', 'create-failed', 'not-sent', NULL, 'alert', 0, 1000, 1000, 1000)`,
    ).bind(HEAD_B),
  ]);
}

describe("0179 review_publications active unique on real D1", () => {
  test("rebuilds review_publications and preserves all parent and child rows", async () => {
    const db = await dbThrough0178();
    await seedRepresentativeRows(db);

    const parentsBefore = await tableRows(db, "review_publications");
    expect(parentsBefore).toHaveLength(5);
    const childrenBefore: Array<[string, Array<Record<string, unknown>>]> = [];
    for (const table of CHILD_TABLES) {
      const snapshot = await tableRows(db, table);
      expect(snapshot).toHaveLength(1);
      childrenBefore.push([table, snapshot]);
    }

    await apply0179(db);

    expect(await tableRows(db, "review_publications")).toEqual(parentsBefore);
    for (const [table, snapshot] of childrenBefore) {
      expect(await tableRows(db, table)).toEqual(snapshot);
    }

    const indexRows = await rows<IndexInfo>(
      db,
      "PRAGMA index_list(review_publications)",
    );
    const byName = new Map(indexRows.map((index) => [index.name, index]));
    expect(
      indexRows
        .filter((index) => index.origin === "c")
        .map((index) => index.name)
        .sort(),
    ).toEqual([
      "idx_publication_active_key",
      "idx_publication_recovery",
      "idx_publication_scope",
      "idx_review_publications_attempt_identity",
    ]);
    expect(byName.get("idx_publication_active_key")).toMatchObject({ unique: 1, partial: 1 });
    expect(byName.get("idx_publication_recovery")).toMatchObject({ unique: 0, partial: 0 });
    expect(byName.get("idx_publication_scope")).toMatchObject({ unique: 0, partial: 0 });
    expect(
      byName.get("idx_review_publications_attempt_identity"),
    ).toMatchObject({ unique: 0, partial: 0 });
    // The old table-level UNIQUE left no autoindex behind; only the PK remains.
    expect(indexRows.filter((index) => index.origin === "u")).toEqual([]);
    expect(indexRows.filter((index) => index.origin === "pk")).toHaveLength(1);

    expect(await indexColumns(db, "idx_publication_recovery")).toEqual([
      "recovery_state",
      "next_attempt_ms",
      "lease_until_ms",
    ]);
    expect(await indexColumns(db, "idx_publication_scope")).toEqual([
      "app_id",
      "installation_id",
      "owner",
      "repo",
      "pr_number",
      "kind",
      "phase",
    ]);
    expect(await indexColumns(db, "idx_publication_active_key")).toEqual([
      "app_id",
      "installation_id",
      "owner",
      "repo",
      "pr_number",
      "head_sha",
      "kind",
    ]);
    expect(await indexSql(db, "idx_publication_recovery")).toContain(
      "ON review_publications(recovery_state,next_attempt_ms,lease_until_ms)",
    );
    expect(await indexSql(db, "idx_publication_scope")).toContain(
      "ON review_publications(app_id,installation_id,owner,repo,pr_number,kind,phase)",
    );
    const attemptSql = await indexSql(db, "idx_review_publications_attempt_identity");
    expect(attemptSql).toContain("json_extract(payload_json, '$.admittedAttemptId')");
    expect(attemptSql).toContain("json_extract(payload_json, '$.attemptId')");
    expect(await indexSql(db, "idx_publication_active_key")).toMatch(
      /WHERE\s+phase\s*<>\s*'superseded'/,
    );

    expect(
      await rows<{ name: string }>(
        db,
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '_mig0179_%'",
      ),
    ).toEqual([]);

    expect(await rows(db, "PRAGMA foreign_key_check")).toEqual([]);
  });

  test("enforces partial active-key uniqueness and still refuses duplicate failed keys", async () => {
    const db = await dbThrough0178();
    await seedRepresentativeRows(db);
    await apply0179(db);

    const insert = (id: string, headSha: string, phase: string, kind: "review" | "degraded" = "review") =>
      insertPublication(db, id, headSha, phase, kind).run();

    // A second active row for the prepared and applied keys is refused.
    await expect(insert("pub-prepared-dup", HEAD_A, "prepared")).rejects.toThrow(
      /UNIQUE constraint failed/,
    );
    await expect(insert("pub-applied-dup", HEAD_B, "confirmed")).rejects.toThrow(
      /UNIQUE constraint failed/,
    );
    // A failed row still owns its key.
    await expect(insert("pub-failed-dup", HEAD_C, "prepared")).rejects.toThrow(
      /UNIQUE constraint failed/,
    );
    // Multiple superseded rows for one key are allowed.
    await insert("pub-superseded-2", HEAD_D, "superseded");
    await insert("pub-superseded-3", HEAD_D, "superseded");
    // Superseded history does not block a new active row for the same key.
    await insert("pub-reactivated", HEAD_D, "prepared");
    await expect(insert("pub-reactivated-dup", HEAD_D, "prepared")).rejects.toThrow(
      /UNIQUE constraint failed/,
    );
  });
});
