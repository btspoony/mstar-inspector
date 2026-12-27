/**
 * Migration 0182 -> 0183 on a REAL local D1 (Miniflare/workerd), not
 * bun:sqlite: the proof of record for the `reviews` rebuild, the new tables,
 * and child-row preservation when D1 runs the migration file inside its
 * implicit transaction.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { D1Database } from "@cloudflare/workers-types";
import { migrationFileStatements, openBillingDbBefore } from "./peer-server";

const MIGRATION = "0183_rerun_entrypoints.sql";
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

// Each test opens a fresh Miniflare D1 and replays the chain through 0182.
setDefaultTimeout(30_000);

afterEach(async () => {
  const dispose = disposeDb;
  disposeDb = null;
  await dispose?.();
});

async function dbThrough0182(): Promise<D1Database> {
  const previous = disposeDb;
  disposeDb = null;
  await previous?.();
  const opened = await openBillingDbBefore(MIGRATION);
  disposeDb = opened.dispose;
  return opened.db;
}

async function apply0183(db: D1Database): Promise<void> {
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

async function indexSql(db: D1Database, name: string): Promise<string> {
  const found = await rows<{ sql: string | null }>(
    db,
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
    name,
  );
  return found[0]?.sql ?? "";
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
      `INSERT INTO reviews
         (id, installation_id, owner, repo, pr_number, head_sha, base_sha, verdict,
          summary_md, model, provider, skill_version, raw_output, envelope, app_id,
          context_incomplete, duration_ms, round, target_id, bot_id)
       VALUES ('rev-1', 123, 'acme', 'widgets', 42, ?, ?, 'ship it', 'summary', 'model-1',
               'provider-1', 'skill-1', 'raw', NULL, 'app-1', 1, 250, 1, 'target-1', 'app-1')`,
    ).bind(HEAD_SHA, "b".repeat(40)),
    db.prepare(
      `INSERT INTO findings
         (id, review_id, severity, category, file_path, line_start, line_end, title, body, fingerprint, status)
       VALUES ('finding-1', 'rev-1', 'must-fix', 'bug', 'src/a.ts', 1, 2, 'title', 'body', 'fp-1', 'open')`,
    ),
    db.prepare(
      `INSERT INTO pull_requests (id, app_id, owner, repo, pr_number, state)
       VALUES ('pr-1', 'app-1', 'acme', 'widgets', 42, 'open')`,
    ),
  ]);
}

describe("0182 -> 0183 on real D1", () => {
  test("rebuilds reviews and preserves existing review and finding rows", async () => {
    const db = await dbThrough0182();
    await seedRepresentativeRows(db);
    expect(await explicitIndexes(db, "reviews")).toEqual([
      "idx_reviews_app_id",
      "idx_reviews_insights_v1",
      "idx_reviews_repo",
      "idx_reviews_reviewed_at",
      "idx_reviews_target_pr_reviewed",
      "idx_reviews_target_reviewed_at",
    ]);

    await apply0183(db);

    expect(await explicitIndexes(db, "reviews")).toEqual([
      "idx_reviews_app_id",
      "idx_reviews_auto_head_unique",
      "idx_reviews_head_lookup",
      "idx_reviews_insights_v1",
      "idx_reviews_repo",
      "idx_reviews_rerun_request_unique",
      "idx_reviews_reviewed_at",
      "idx_reviews_target_pr_reviewed",
      "idx_reviews_target_reviewed_at",
    ]);
    expect(await explicitIndexes(db, "findings")).toEqual([
      "idx_findings_fingerprint",
      "idx_findings_review_id",
      "idx_findings_severity",
    ]);
    const byName = new Map(
      (await rows<IndexInfo>(db, "PRAGMA index_list(reviews)")).map((index) => [index.name, index]),
    );
    expect(byName.get("idx_reviews_auto_head_unique")).toMatchObject({ unique: 1, partial: 1 });
    expect(byName.get("idx_reviews_rerun_request_unique")).toMatchObject({ unique: 1, partial: 1 });
    expect(byName.get("idx_reviews_head_lookup")).toMatchObject({ unique: 0, partial: 0 });
    expect(byName.get("idx_reviews_insights_v1")).toMatchObject({ unique: 0, partial: 1 });
    // The table-level head UNIQUE left no autoindex behind; only the PK remains.
    const indexRows = await rows<IndexInfo>(db, "PRAGMA index_list(reviews)");
    expect(indexRows.filter((index) => index.origin === "u")).toEqual([]);
    expect(indexRows.filter((index) => index.origin === "pk")).toHaveLength(1);

    expect(await indexColumns(db, "idx_reviews_auto_head_unique")).toEqual([
      "installation_id",
      "owner",
      "repo",
      "pr_number",
      "head_sha",
    ]);
    expect(await indexSql(db, "idx_reviews_auto_head_unique")).toContain(
      "WHERE rerun_request_id IS NULL",
    );
    expect(await indexColumns(db, "idx_reviews_rerun_request_unique")).toEqual([
      "rerun_request_id",
    ]);
    expect(await indexSql(db, "idx_reviews_rerun_request_unique")).toContain(
      "WHERE rerun_request_id IS NOT NULL",
    );
    expect(await indexColumns(db, "idx_reviews_head_lookup")).toEqual([
      "installation_id",
      "owner",
      "repo",
      "pr_number",
      "head_sha",
    ]);

    expect(await columnShape(db, "reviews")).toEqual([
      ["id", "TEXT", 0, null, 1],
      ["installation_id", "INTEGER", 1, null, 0],
      ["owner", "TEXT", 1, null, 0],
      ["repo", "TEXT", 1, null, 0],
      ["pr_number", "INTEGER", 1, null, 0],
      ["head_sha", "TEXT", 1, null, 0],
      ["base_sha", "TEXT", 0, null, 0],
      ["reviewed_at", "TEXT", 1, "datetime('now')", 0],
      ["verdict", "TEXT", 1, null, 0],
      ["summary_md", "TEXT", 0, null, 0],
      ["model", "TEXT", 0, null, 0],
      ["provider", "TEXT", 0, null, 0],
      ["skill_version", "TEXT", 0, null, 0],
      ["raw_output", "TEXT", 0, null, 0],
      ["envelope", "TEXT", 0, null, 0],
      ["app_id", "TEXT", 0, null, 0],
      ["context_incomplete", "INTEGER", 1, "0", 0],
      ["duration_ms", "INTEGER", 0, null, 0],
      ["round", "INTEGER", 0, null, 0],
      ["target_id", "TEXT", 0, null, 0],
      ["bot_id", "TEXT", 0, null, 0],
      ["rerun_request_id", "TEXT", 0, null, 0],
    ]);
    const sql = await tableSql(db, "reviews");
    expect(sql).not.toMatch(/UNIQUE\s*\(/i);
    expect(sql).toContain("CHECK (head_sha <> '')");
    expect(sql).toContain("CHECK (envelope IS NULL OR json_valid(envelope))");
    expect(await foreignKeysOf(db, "reviews")).toEqual([
      ["app_id", "github_apps", "id", "NO ACTION"],
      ["bot_id", "review_bots", "id", "NO ACTION"],
      ["target_id", "review_targets", "id", "NO ACTION"],
    ]);

    const reviews = await rows<Record<string, unknown>>(
      db,
      "SELECT * FROM reviews WHERE id = 'rev-1'",
    );
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      id: "rev-1",
      installation_id: 123,
      owner: "acme",
      repo: "widgets",
      pr_number: 42,
      head_sha: HEAD_SHA,
      verdict: "ship it",
      summary_md: "summary",
      app_id: "app-1",
      context_incomplete: 1,
      duration_ms: 250,
      round: 1,
      target_id: "target-1",
      bot_id: "app-1",
      rerun_request_id: null,
    });
    const findings = await rows<Record<string, unknown>>(
      db,
      "SELECT * FROM findings WHERE id = 'finding-1'",
    );
    expect(findings).toEqual([
      {
        id: "finding-1",
        review_id: "rev-1",
        severity: "must-fix",
        category: "bug",
        file_path: "src/a.ts",
        line_start: 1,
        line_end: 2,
        title: "title",
        body: "body",
        fingerprint: "fp-1",
        status: "open",
      },
    ]);

    expect(await rows(db, "PRAGMA foreign_key_check")).toEqual([]);
    expect(
      await rows<{ name: string }>(
        db,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('reviews_staging', 'findings_staging')",
      ),
    ).toEqual([]);

    // CHECK and FK constraints still hold on the rebuilt table.
    await expect(
      db
        .prepare(
          `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict)
           VALUES ('rev-empty-sha', 123, 'acme', 'widgets', 44, '', 'ship it')`,
        )
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    await expect(
      db.prepare("UPDATE reviews SET envelope = 'not json' WHERE id = 'rev-1'").run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    await expect(
      db
        .prepare(
          `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict, app_id)
           VALUES ('rev-bad-fk', 123, 'acme', 'widgets', 45, ?, 'ship it', 'missing-app')`,
        )
        .bind(HEAD_SHA)
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);

    // Partial unique semantics: one automatic row per head, many manual rounds.
    await expect(
      db
        .prepare(
          `INSERT INTO reviews
             (id, installation_id, owner, repo, pr_number, head_sha, verdict, app_id, target_id, bot_id)
           VALUES ('auto-2', 123, 'acme', 'widgets', 42, ?, 'ship it', 'app-1', 'target-1', 'app-1')`,
        )
        .bind(HEAD_SHA)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/);
    const insertManual = (id: string, rerunRequestId: string) =>
      db
        .prepare(
          `INSERT INTO reviews
             (id, installation_id, owner, repo, pr_number, head_sha, verdict, app_id, target_id, bot_id, rerun_request_id)
           VALUES (?, 123, 'acme', 'widgets', 42, ?, 'ship it', 'app-1', 'target-1', 'app-1', ?)`,
        )
        .bind(id, HEAD_SHA, rerunRequestId)
        .run();
    await insertManual("manual-1", "req-1");
    await insertManual("manual-2", "req-2");
    await expect(insertManual("manual-dup", "req-1")).rejects.toThrow(/UNIQUE constraint failed/);
  });

  test("creates review_rerun_claims with its CHECKs, FKs and partial active-head index", async () => {
    const db = await dbThrough0182();
    await seedRepresentativeRows(db);
    await apply0183(db);

    expect(await columnShape(db, "review_rerun_claims")).toEqual([
      ["id", "TEXT", 0, null, 1],
      ["app_id", "TEXT", 1, null, 0],
      ["target_id", "TEXT", 1, null, 0],
      ["workspace_id", "TEXT", 1, null, 0],
      ["installation_id", "INTEGER", 1, null, 0],
      ["owner", "TEXT", 1, null, 0],
      ["repo", "TEXT", 1, null, 0],
      ["pr_number", "INTEGER", 1, null, 0],
      ["head_sha", "TEXT", 1, null, 0],
      ["state", "TEXT", 1, null, 0],
      ["requested_by", "TEXT", 1, null, 0],
      ["created_ms", "INTEGER", 1, null, 0],
      ["updated_ms", "INTEGER", 1, null, 0],
      ["expires_ms", "INTEGER", 1, null, 0],
    ]);
    expect(
      (await foreignKeysOf(db, "review_rerun_claims")).map((fk) => [fk[0], fk[1], fk[2]]),
    ).toEqual([
      ["app_id", "github_apps", "id"],
      ["target_id", "review_targets", "id"],
      ["workspace_id", "workspaces", "id"],
    ]);
    const sql = await tableSql(db, "review_rerun_claims");
    expect(sql).toContain("CHECK (head_sha <> '')");
    expect(sql).toContain("CHECK (state IN ('active', 'completed', 'failed', 'superseded'))");
    expect(await explicitIndexes(db, "review_rerun_claims")).toEqual([
      "idx_review_rerun_claims_active_head",
      "idx_review_rerun_claims_workspace",
    ]);
    const byName = new Map(
      (await rows<IndexInfo>(db, "PRAGMA index_list(review_rerun_claims)")).map((index) => [
        index.name,
        index,
      ]),
    );
    expect(byName.get("idx_review_rerun_claims_active_head")).toMatchObject({
      unique: 1,
      partial: 1,
    });
    expect(byName.get("idx_review_rerun_claims_workspace")).toMatchObject({
      unique: 0,
      partial: 0,
    });
    expect(await indexColumns(db, "idx_review_rerun_claims_active_head")).toEqual([
      "installation_id",
      "owner",
      "repo",
      "pr_number",
      "head_sha",
    ]);
    expect(await indexSql(db, "idx_review_rerun_claims_active_head")).toContain(
      "WHERE state = 'active'",
    );
    expect(await indexColumns(db, "idx_review_rerun_claims_workspace")).toEqual([
      "workspace_id",
      "state",
    ]);

    const insertClaim = (id: string, state: string, headSha: string = HEAD_SHA) =>
      db
        .prepare(
          `INSERT INTO review_rerun_claims
             (id, app_id, target_id, workspace_id, installation_id, owner, repo, pr_number,
              head_sha, state, requested_by, created_ms, updated_ms, expires_ms)
           VALUES (?, 'app-1', 'target-1', 'default', 123, 'acme', 'widgets', 42, ?, ?, 'user-1', 1000, 1000, 9000)`,
        )
        .bind(id, headSha, state)
        .run();
    await insertClaim("claim-1", "active");
    await expect(insertClaim("claim-2", "active")).rejects.toThrow(/UNIQUE constraint failed/);
    await insertClaim("claim-done", "completed");
    await insertClaim("claim-failed", "failed");
    await insertClaim("claim-superseded", "superseded");
    await insertClaim("claim-other-head", "active", "c".repeat(40));
    await expect(insertClaim("claim-bad-state", "bogus")).rejects.toThrow(/CHECK constraint failed/);
    await expect(insertClaim("claim-empty-sha", "active", "")).rejects.toThrow(
      /CHECK constraint failed/,
    );
    await db.prepare("UPDATE review_rerun_claims SET state = 'superseded' WHERE id = 'claim-1'").run();
    await insertClaim("claim-3", "active");
  });

  test("creates workspace_rerun_badge_settings defaulting to 0 and adds pull_requests columns", async () => {
    const db = await dbThrough0182();
    await seedRepresentativeRows(db);
    await apply0183(db);

    expect(await columnShape(db, "workspace_rerun_badge_settings")).toEqual([
      ["workspace_id", "TEXT", 0, null, 1],
      ["suppress_public_repo_badge", "INTEGER", 1, "0", 0],
      ["updated_by", "TEXT", 1, null, 0],
      ["updated_at", "TEXT", 1, null, 0],
    ]);
    expect(
      (await foreignKeysOf(db, "workspace_rerun_badge_settings")).map((fk) => [
        fk[0],
        fk[1],
        fk[3],
      ]),
    ).toEqual([["workspace_id", "workspaces", "CASCADE"]]);
    expect(await tableSql(db, "workspace_rerun_badge_settings")).toContain(
      "CHECK (suppress_public_repo_badge IN (0, 1))",
    );

    await db
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-badge', 'ws-badge', 'Badge', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO workspace_rerun_badge_settings (workspace_id, updated_by, updated_at) VALUES ('ws-badge', 'user-1', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    expect(
      await rows<{ value: number }>(
        db,
        "SELECT suppress_public_repo_badge AS value FROM workspace_rerun_badge_settings WHERE workspace_id = 'ws-badge'",
      ),
    ).toEqual([{ value: 0 }]);
    await expect(
      db
        .prepare(
          "UPDATE workspace_rerun_badge_settings SET suppress_public_repo_badge = 2 WHERE workspace_id = 'ws-badge'",
        )
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    await expect(
      db
        .prepare(
          "INSERT INTO workspace_rerun_badge_settings (workspace_id, updated_by, updated_at) VALUES ('missing-ws', 'user-1', '2026-01-01T00:00:00.000Z')",
        )
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);
    await db.prepare("DELETE FROM workspaces WHERE id = 'ws-badge'").run();
    expect(await rows(db, "SELECT workspace_id FROM workspace_rerun_badge_settings")).toEqual([]);

    const prColumns = await rows<ColumnInfo>(db, "PRAGMA table_info(pull_requests)");
    expect(prColumns.at(-2)).toMatchObject({
      name: "author_login",
      type: "TEXT",
      notnull: 0,
      dflt_value: null,
    });
    expect(prColumns.at(-1)).toMatchObject({
      name: "repo_private",
      type: "INTEGER",
      notnull: 0,
      dflt_value: null,
    });
    expect(
      await rows(db, "SELECT author_login, repo_private FROM pull_requests WHERE id = 'pr-1'"),
    ).toEqual([{ author_login: null, repo_private: null }]);
    await db
      .prepare("UPDATE pull_requests SET author_login = 'octocat', repo_private = 1 WHERE id = 'pr-1'")
      .run();
    expect(
      await rows(db, "SELECT author_login, repo_private FROM pull_requests WHERE id = 'pr-1'"),
    ).toEqual([{ author_login: "octocat", repo_private: 1 }]);

    expect(await rows(db, "PRAGMA foreign_key_check")).toEqual([]);
  });
});
