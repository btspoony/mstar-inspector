import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyMigration,
  createTestD1,
  execMigrationScript,
  migrationNumber,
  migrationsAfter,
  seedBot,
  seedTarget,
  type TestD1,
} from "./helpers";

const MIGRATIONS_DIR = join(import.meta.dir, "../../migrations");
const MIGRATION = "0183_rerun_entrypoints.sql";
const BEFORE = migrationsAfter(2).filter(
  (name) => migrationNumber(name) < migrationNumber(MIGRATION),
);

type ColumnInfo = {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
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

type IndexInfo = {
  seq: number;
  name: string;
  unique: number;
  origin: string;
  partial: number;
};

function migrationScript(): string {
  return readFileSync(join(MIGRATIONS_DIR, MIGRATION), "utf8");
}

function preMigrationDb(): TestD1 {
  const db = createTestD1();
  applyMigration(db.raw, BEFORE);
  seedBot(db, "app-1", 1001);
  return db;
}

function migratedDb(): TestD1 {
  const db = preMigrationDb();
  execMigrationScript(db.raw, migrationScript());
  return db;
}

function columnsOf(db: TestD1, table: string): ColumnInfo[] {
  return db.raw.query(`PRAGMA table_info(${table})`).all() as ColumnInfo[];
}

function columnShape(db: TestD1, table: string): Array<[string, string, number, string | null, number]> {
  return columnsOf(db, table).map((column) => [
    column.name,
    column.type,
    column.notnull,
    column.dflt_value,
    column.pk,
  ]);
}

function foreignKeysOf(db: TestD1, table: string): ForeignKey[] {
  return (db.raw.query(`PRAGMA foreign_key_list(${table})`).all() as ForeignKey[]).sort((a, b) =>
    a.from < b.from ? -1 : a.from > b.from ? 1 : 0,
  );
}

function indexList(db: TestD1, table: string): IndexInfo[] {
  return db.raw.query(`PRAGMA index_list(${table})`).all() as IndexInfo[];
}

function explicitIndexes(db: TestD1, table: string): string[] {
  const rows = db.raw
    .query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL")
    .all(table) as Array<{ name: string }>;
  return rows.map((row) => row.name).sort();
}

function indexColumns(db: TestD1, name: string): Array<string | null> {
  return (
    db.raw.query(`PRAGMA index_info(${name})`).all() as Array<{ name: string | null }>
  ).map((column) => column.name);
}

function indexSql(db: TestD1, name: string): string {
  const row = db.raw
    .query("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(name) as { sql: string } | null;
  return row?.sql ?? "";
}

function tableSql(db: TestD1, name: string): string {
  const row = db.raw
    .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { sql: string } | null;
  return row?.sql ?? "";
}

function tableExists(db: TestD1, table: string): boolean {
  return (
    db.raw.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null
  );
}

function assertLightweightRerunStagingTable(db: TestD1, table: string): void {
  const info = columnsOf(db, table);
  expect(info.length).toBeGreaterThan(0);
  expect(info.every((column) => column.pk === 0), `${table} pk`).toBe(true);
  expect(foreignKeysOf(db, table), `${table} fk`).toEqual([]);
  expect(indexList(db, table).filter((index) => index.unique === 1), `${table} unique`).toEqual([]);
  const sql = tableSql(db, table);
  expect(sql).not.toMatch(/\bPRIMARY\s+KEY\b/i);
  expect(sql).not.toMatch(/\bREFERENCES\b/i);
  expect(sql).not.toMatch(/\bUNIQUE\b/i);
  expect(sql).not.toMatch(/\bCHECK\b/i);
}

/** Split a migration into statements, skipping comments and quoted semicolons. */
function splitStatements(script: string): string[] {
  const statements: string[] = [];
  let current = "";
  let hasCode = false;
  let quote: string | null = null;
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index]!;
    const next = script[index + 1];
    if (quote !== null) {
      current += char;
      if (char === quote) {
        if (next === quote) {
          current += quote;
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "-" && next === "-") {
      const end = script.indexOf("\n", index);
      index = (end === -1 ? script.length : end) - 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      hasCode = true;
      current += char;
      continue;
    }
    if (char === ";") {
      if (hasCode) statements.push(current.trim());
      current = "";
      hasCode = false;
      continue;
    }
    if (!/\s/.test(char)) hasCode = true;
    current += char;
  }
  if (hasCode) statements.push(current.trim());
  return statements;
}

const HEAD_SHA = "a".repeat(40);

function seedReviewRow(db: TestD1, targetId: string): void {
  db.raw
    .prepare(
      `INSERT INTO reviews
         (id, installation_id, owner, repo, pr_number, head_sha, base_sha, verdict,
          summary_md, model, provider, skill_version, raw_output, envelope, app_id,
          context_incomplete, duration_ms, round, target_id, bot_id)
       VALUES ('rev-1', 123, 'acme', 'widgets', 42, ?, ?, 'ship it', 'summary', 'model-1',
               'provider-1', 'skill-1', 'raw', NULL, 'app-1', 1, 250, 1, ?, 'app-1')`,
    )
    .run(HEAD_SHA, "b".repeat(40), targetId);
}

function insertClaim(
  db: TestD1,
  opts: {
    id: string;
    headSha?: string;
    state?: "active" | "completed" | "failed" | "superseded";
    targetId: string;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO review_rerun_claims
         (id, app_id, target_id, workspace_id, installation_id, owner, repo, pr_number,
          head_sha, state, requested_by, created_ms, updated_ms, expires_ms)
       VALUES (?, 'app-1', ?, 'default', 123, 'acme', 'widgets', 42, ?, ?, 'user-1', 1000, 1000, 9000)`,
    )
    .run(opts.id, opts.targetId, opts.headSha ?? HEAD_SHA, opts.state ?? "active");
}

describe(`migrations/${MIGRATION}`, () => {
  test("audits the live reviews index set before 0183 and preserves it exactly", () => {
    const db = preMigrationDb();
    expect(explicitIndexes(db, "reviews")).toEqual([
      "idx_reviews_app_id",
      "idx_reviews_insights_v1",
      "idx_reviews_repo",
      "idx_reviews_reviewed_at",
      "idx_reviews_target_pr_reviewed",
      "idx_reviews_target_reviewed_at",
    ]);

    execMigrationScript(db.raw, migrationScript());

    expect(explicitIndexes(db, "reviews")).toEqual([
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
    // Dropped by 0125 / 0135 and must not come back.
    expect(explicitIndexes(db, "reviews")).not.toContain("idx_reviews_bot_id");
    expect(explicitIndexes(db, "reviews")).not.toContain("idx_reviews_target_id");

    const byName = new Map(indexList(db, "reviews").map((index) => [index.name, index]));
    expect(byName.get("idx_reviews_auto_head_unique")).toMatchObject({ unique: 1, partial: 1 });
    expect(byName.get("idx_reviews_rerun_request_unique")).toMatchObject({ unique: 1, partial: 1 });
    expect(byName.get("idx_reviews_head_lookup")).toMatchObject({ unique: 0, partial: 0 });
    expect(byName.get("idx_reviews_insights_v1")).toMatchObject({ unique: 0, partial: 1 });
    // The table-level head UNIQUE left no autoindex behind; only the PK remains.
    expect(indexList(db, "reviews").filter((index) => index.origin === "u")).toEqual([]);
    expect(indexList(db, "reviews").filter((index) => index.origin === "pk")).toHaveLength(1);

    expect(indexColumns(db, "idx_reviews_auto_head_unique")).toEqual([
      "installation_id",
      "owner",
      "repo",
      "pr_number",
      "head_sha",
    ]);
    expect(indexSql(db, "idx_reviews_auto_head_unique")).toContain("WHERE rerun_request_id IS NULL");
    expect(indexColumns(db, "idx_reviews_rerun_request_unique")).toEqual(["rerun_request_id"]);
    expect(indexSql(db, "idx_reviews_rerun_request_unique")).toContain(
      "WHERE rerun_request_id IS NOT NULL",
    );
    expect(indexColumns(db, "idx_reviews_head_lookup")).toEqual([
      "installation_id",
      "owner",
      "repo",
      "pr_number",
      "head_sha",
    ]);
    expect(indexColumns(db, "idx_reviews_repo")).toEqual(["owner", "repo"]);
    expect(indexColumns(db, "idx_reviews_app_id")).toEqual(["app_id"]);
    expect(indexColumns(db, "idx_reviews_reviewed_at")).toEqual(["reviewed_at"]);
    expect(indexColumns(db, "idx_reviews_target_reviewed_at")).toEqual(["target_id", "reviewed_at"]);
    expect(indexColumns(db, "idx_reviews_target_pr_reviewed")).toEqual([
      "target_id",
      "owner",
      "repo",
      "pr_number",
      "reviewed_at",
    ]);
    expect(indexColumns(db, "idx_reviews_insights_v1")).toEqual([
      "target_id",
      "reviewed_at",
      "verdict",
      "id",
    ]);
  });

  test("rebuilds reviews preserving every live column, CHECK, FK and existing row", () => {
    const db = preMigrationDb();
    const targetId = seedTarget(db, "app-1", { id: "target-1" });
    seedReviewRow(db, targetId);
    db.raw
      .prepare(
        `INSERT INTO findings
           (id, review_id, severity, category, file_path, line_start, line_end, title, body, fingerprint, status)
         VALUES ('finding-1', 'rev-1', 'must-fix', 'bug', 'src/a.ts', 1, 2, 'title', 'body', 'fp-1', 'open')`,
      )
      .run();
    const reviewsBefore = db.raw.query("SELECT * FROM reviews ORDER BY id").all();
    const findingsBefore = db.raw.query("SELECT * FROM findings ORDER BY id").all();

    execMigrationScript(db.raw, migrationScript());

    expect(columnShape(db, "reviews")).toEqual([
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

    const sql = tableSql(db, "reviews");
    expect(sql).not.toMatch(/UNIQUE\s*\(/i);
    expect(sql).toContain("CHECK (head_sha <> '')");
    expect(sql).toContain("CHECK (envelope IS NULL OR json_valid(envelope))");

    expect(foreignKeysOf(db, "reviews").map((fk) => [fk.from, fk.table, fk.to, fk.on_delete])).toEqual([
      ["app_id", "github_apps", "id", "NO ACTION"],
      ["bot_id", "review_bots", "id", "NO ACTION"],
      ["target_id", "review_targets", "id", "NO ACTION"],
    ]);

    const reviewsAfter = db.raw.query("SELECT * FROM reviews ORDER BY id").all() as Array<
      Record<string, unknown>
    >;
    expect(reviewsAfter).toHaveLength(1);
    expect({ ...reviewsAfter[0], rerun_request_id: undefined }).toEqual({
      ...(reviewsBefore[0] as Record<string, unknown>),
      rerun_request_id: undefined,
    });
    expect(reviewsAfter[0]!.rerun_request_id).toBeNull();
    expect(db.raw.query("SELECT * FROM findings ORDER BY id").all()).toEqual(findingsBefore);
    expect(db.raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      db.raw
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('reviews_staging', 'findings_staging')",
        )
        .all(),
    ).toEqual([]);

    expect(() =>
      db.raw
        .prepare(
          `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict)
           VALUES ('rev-bad-envelope', 123, 'acme', 'widgets', 43, ?, 'ship it')`,
        )
        .run(HEAD_SHA),
    ).not.toThrow();
    expect(() =>
      db.raw.prepare("UPDATE reviews SET envelope = 'not json' WHERE id = 'rev-bad-envelope'").run(),
    ).toThrow();
    expect(() =>
      db.raw
        .prepare(
          `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict)
           VALUES ('rev-empty-sha', 123, 'acme', 'widgets', 44, '', 'ship it')`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      db.raw
        .prepare(
          `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict, app_id)
           VALUES ('rev-bad-fk', 123, 'acme', 'widgets', 45, ?, 'ship it', 'missing-app')`,
        )
        .run(HEAD_SHA),
    ).toThrow(/FOREIGN KEY constraint failed/);
  });

  test("preserves findings under D1's implicit transaction and leaves no staging tables", () => {
    const db = preMigrationDb();
    const targetId = seedTarget(db, "app-1", { id: "target-1" });
    seedReviewRow(db, targetId);
    db.raw
      .prepare(
        `INSERT INTO findings
           (id, review_id, severity, category, file_path, line_start, line_end, title, body, fingerprint, status)
         VALUES ('finding-1', 'rev-1', 'must-fix', 'bug', 'src/a.ts', 1, 2, 'title', 'body', 'fp-1', 'open')`,
      )
      .run();
    const findingsBefore = db.raw.query("SELECT * FROM findings ORDER BY id").all();

    // D1 runs a migration file inside one transaction, where PRAGMA
    // foreign_keys = OFF is inert: DROP TABLE reviews fires findings' cascade.
    db.raw.run("PRAGMA foreign_keys = ON;");
    db.raw.transaction(() => {
      db.raw.run(migrationScript());
    })();

    expect(db.raw.query("SELECT * FROM findings ORDER BY id").all()).toEqual(findingsBefore);
    expect(db.raw.query("SELECT * FROM reviews ORDER BY id").all()).toHaveLength(1);
    expect(db.raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      db.raw
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('reviews_staging', 'findings_staging')",
        )
        .all(),
    ).toEqual([]);
  });

  test("auto rows stay unique per head while manual rerun rounds coexist on the same head", () => {
    const db = migratedDb();
    const targetId = seedTarget(db, "app-1", { id: "target-1" });

    const insert = (id: string, rerunRequestId: string | null) =>
      db.raw
        .prepare(
          `INSERT INTO reviews
             (id, installation_id, owner, repo, pr_number, head_sha, verdict, app_id, target_id, bot_id, rerun_request_id)
           VALUES (?, 123, 'acme', 'widgets', 42, ?, 'ship it', 'app-1', ?, 'app-1', ?)`,
        )
        .run(id, HEAD_SHA, targetId, rerunRequestId);

    insert("auto-1", null);
    expect(() => insert("auto-2", null)).toThrow(/UNIQUE constraint failed/);

    insert("manual-1", "req-1");
    insert("manual-2", "req-2");
    expect(() => insert("manual-dup", "req-1")).toThrow(/UNIQUE constraint failed/);
    insert("manual-3", "req-3");

    const rows = db.raw
      .query("SELECT id, rerun_request_id FROM reviews ORDER BY id")
      .all() as Array<{ id: string; rerun_request_id: string | null }>;
    expect(rows).toEqual([
      { id: "auto-1", rerun_request_id: null },
      { id: "manual-1", rerun_request_id: "req-1" },
      { id: "manual-2", rerun_request_id: "req-2" },
      { id: "manual-3", rerun_request_id: "req-3" },
    ]);

    // A manual rerun on a head with no automatic row is allowed too.
    insert("manual-4", "req-4");
    expect(() => insert("manual-5", "req-5")).not.toThrow();
  });

  test("creates review_rerun_claims with its CHECKs, FKs and partial active-head unique index", () => {
    const db = preMigrationDb();
    const targetId = seedTarget(db, "app-1", { id: "target-1" });
    expect(tableExists(db, "review_rerun_claims")).toBe(false);

    execMigrationScript(db.raw, migrationScript());

    expect(columnShape(db, "review_rerun_claims")).toEqual([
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

    expect(foreignKeysOf(db, "review_rerun_claims").map((fk) => [fk.from, fk.table, fk.to])).toEqual([
      ["app_id", "github_apps", "id"],
      ["target_id", "review_targets", "id"],
      ["workspace_id", "workspaces", "id"],
    ]);

    const sql = tableSql(db, "review_rerun_claims");
    expect(sql).toContain("CHECK (head_sha <> '')");
    expect(sql).toContain("CHECK (state IN ('active', 'completed', 'failed', 'superseded'))");

    expect(explicitIndexes(db, "review_rerun_claims")).toEqual([
      "idx_review_rerun_claims_active_head",
      "idx_review_rerun_claims_workspace",
    ]);
    const byName = new Map(indexList(db, "review_rerun_claims").map((index) => [index.name, index]));
    expect(byName.get("idx_review_rerun_claims_active_head")).toMatchObject({
      unique: 1,
      partial: 1,
    });
    expect(byName.get("idx_review_rerun_claims_workspace")).toMatchObject({
      unique: 0,
      partial: 0,
    });
    expect(indexColumns(db, "idx_review_rerun_claims_active_head")).toEqual([
      "installation_id",
      "owner",
      "repo",
      "pr_number",
      "head_sha",
    ]);
    expect(indexSql(db, "idx_review_rerun_claims_active_head")).toContain("WHERE state = 'active'");
    expect(indexColumns(db, "idx_review_rerun_claims_workspace")).toEqual(["workspace_id", "state"]);

    insertClaim(db, { id: "claim-1", targetId });
    expect(() => insertClaim(db, { id: "claim-2", targetId })).toThrow(/UNIQUE constraint failed/);

    insertClaim(db, { id: "claim-done", targetId, state: "completed" });
    insertClaim(db, { id: "claim-failed", targetId, state: "failed" });
    insertClaim(db, { id: "claim-superseded", targetId, state: "superseded" });
    insertClaim(db, { id: "claim-other-head", targetId, headSha: "c".repeat(40) });

    expect(() => insertClaim(db, { id: "claim-bad-state", targetId, state: "bogus" as "active" })).toThrow();
    expect(() => insertClaim(db, { id: "claim-empty-sha", targetId, headSha: "" })).toThrow();

    // A terminal row frees the active head.
    db.raw.prepare("UPDATE review_rerun_claims SET state = 'superseded' WHERE id = 'claim-1'").run();
    expect(() => insertClaim(db, { id: "claim-3", targetId })).not.toThrow();
  });

  test("creates workspace_rerun_badge_settings defaulting to 0 and cascading on workspace delete", () => {
    const db = preMigrationDb();
    expect(tableExists(db, "workspace_rerun_badge_settings")).toBe(false);

    execMigrationScript(db.raw, migrationScript());

    expect(columnShape(db, "workspace_rerun_badge_settings")).toEqual([
      ["workspace_id", "TEXT", 0, null, 1],
      ["suppress_public_repo_badge", "INTEGER", 1, "0", 0],
      ["updated_by", "TEXT", 1, null, 0],
      ["updated_at", "TEXT", 1, null, 0],
    ]);
    expect(foreignKeysOf(db, "workspace_rerun_badge_settings").map((fk) => [fk.from, fk.table, fk.on_delete])).toEqual([
      ["workspace_id", "workspaces", "CASCADE"],
    ]);
    expect(tableSql(db, "workspace_rerun_badge_settings")).toContain(
      "CHECK (suppress_public_repo_badge IN (0, 1))",
    );

    db.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-badge', 'ws-badge', 'Badge', '2026-01-01T00:00:00.000Z')")
      .run();
    db.raw
      .prepare(
        "INSERT INTO workspace_rerun_badge_settings (workspace_id, updated_by, updated_at) VALUES ('ws-badge', 'user-1', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    const row = db.raw
      .query("SELECT suppress_public_repo_badge AS value FROM workspace_rerun_badge_settings WHERE workspace_id = 'ws-badge'")
      .get() as { value: number };
    expect(row.value).toBe(0);

    expect(() =>
      db.raw
        .prepare("UPDATE workspace_rerun_badge_settings SET suppress_public_repo_badge = 2 WHERE workspace_id = 'ws-badge'")
        .run(),
    ).toThrow();
    expect(() =>
      db.raw
        .prepare(
          "INSERT INTO workspace_rerun_badge_settings (workspace_id, updated_by, updated_at) VALUES ('missing-ws', 'user-1', '2026-01-01T00:00:00.000Z')",
        )
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);

    db.raw.prepare("DELETE FROM workspaces WHERE id = 'ws-badge'").run();
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM workspace_rerun_badge_settings").get(),
    ).toEqual({ n: 0 });
  });

  test("adds nullable pull_requests.author_login and repo_private without touching existing rows", () => {
    const db = preMigrationDb();
    db.raw
      .prepare(
        `INSERT INTO pull_requests (id, app_id, owner, repo, pr_number, state)
         VALUES ('pr-1', 'app-1', 'acme', 'widgets', 42, 'open')`,
      )
      .run();

    execMigrationScript(db.raw, migrationScript());

    const columns = columnsOf(db, "pull_requests");
    expect(columns.at(-2)).toMatchObject({ name: "author_login", type: "TEXT", notnull: 0, dflt_value: null });
    expect(columns.at(-1)).toMatchObject({ name: "repo_private", type: "INTEGER", notnull: 0, dflt_value: null });
    const row = db.raw.query("SELECT author_login, repo_private FROM pull_requests WHERE id = 'pr-1'").get() as {
      author_login: string | null;
      repo_private: number | null;
    };
    expect(row.author_login).toBeNull();
    expect(row.repo_private).toBeNull();
    db.raw
      .prepare("UPDATE pull_requests SET author_login = 'octocat', repo_private = 1 WHERE id = 'pr-1'")
      .run();
    const updated = db.raw.query("SELECT author_login, repo_private FROM pull_requests WHERE id = 'pr-1'").get() as {
      author_login: string;
      repo_private: number;
    };
    expect(updated.author_login).toBe("octocat");
    expect(updated.repo_private).toBe(1);
  });

  test("keeps reviews child FKs indexed at DROP TABLE time and restores findings indexes", () => {
    const db = preMigrationDb();
    const targetId = seedTarget(db, "app-1", { id: "target-1" });
    seedReviewRow(db, targetId);
    db.raw
      .prepare(
        `INSERT INTO findings
           (id, review_id, severity, category, file_path, line_start, line_end, title, body, fingerprint, status)
         VALUES ('finding-1', 'rev-1', 'must-fix', 'bug', 'src/a.ts', 1, 2, 'title', 'body', 'fp-1', 'open')`,
      )
      .run();

    const statements = splitStatements(migrationScript());
    const dropReviews = /^\s*DROP\s+TABLE\s+(?:"|`|\[)?reviews(?:"|`|\[)?\s*$/i;
    const stagingCreate =
      /^\s*CREATE\s+TABLE\s+(?:"|`|\[)?(findings_staging|reviews_staging)(?:"|`|\[)?\s*\(/i;
    const reviewsCopyBack =
      /^\s*INSERT\s+INTO\s+(?:"|`|\[)?reviews(?:"|`|\[)?\s*\([\s\S]*\bFROM\s+(?:"|`|\[)?reviews_staging(?:"|`|\[)?\s*$/i;
    const findingsCopyBack =
      /^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+(?:"|`|\[)?findings(?:"|`|\[)?\s*\([\s\S]*\bFROM\s+(?:"|`|\[)?findings_staging(?:"|`|\[)?\s*$/i;
    const findingsStagingDrop =
      /^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"|`|\[)?findings_staging(?:"|`|\[)?\s*$/i;
    const reviewsStagingDrop =
      /^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"|`|\[)?reviews_staging(?:"|`|\[)?\s*$/i;
    const findingsSecondaryCreate =
      /^\s*CREATE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"|`|\[)?(idx_findings_fingerprint|idx_findings_severity)(?:"|`|\[)?\s+ON\b/i;
    const reviewIdIndexDrop =
      /^\s*DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?(?:"|`|\[)?idx_findings_review_id(?:"|`|\[)?/i;
    expect(statements.filter((statement) => dropReviews.test(statement))).toHaveLength(1);
    expect(statements.filter((statement) => stagingCreate.test(statement))).toHaveLength(2);
    expect(statements.filter((statement) => reviewsCopyBack.test(statement))).toHaveLength(1);
    expect(statements.filter((statement) => findingsCopyBack.test(statement))).toHaveLength(1);
    expect(statements.filter((statement) => reviewsStagingDrop.test(statement))).toHaveLength(2);
    expect(statements.filter((statement) => findingsStagingDrop.test(statement))).toHaveLength(2);
    expect(statements.some((statement) => reviewIdIndexDrop.test(statement))).toBe(false);

    const reviewIdIndex = () =>
      db.raw
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_findings_review_id'",
        )
        .get();
    const secondaryFindingsIndexes = () =>
      (
        db.raw
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_findings_fingerprint', 'idx_findings_severity') ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
    expect(reviewIdIndex()).toEqual({ name: "idx_findings_review_id" });

    db.raw.run("PRAGMA foreign_keys = ON");
    db.raw.run("BEGIN");
    const dropsObserved: string[] = [];
    const stagingCreatesObserved: string[] = [];
    const secondaryCreatedAfterStagingDrop: string[] = [];
    let reviewsCopyBackSeen = 0;
    let findingsCopyBackSeen = 0;
    let reviewsStagingDropSeen = 0;
    let findingsStagingDropSeen = 0;
    let finalFindingsStagingDropped = false;
    for (const statement of statements) {
      const stagingTable = stagingCreate.exec(statement)?.[1];
      const isReviewsCopyBack = reviewsCopyBack.test(statement);
      const isFindingsCopyBack = findingsCopyBack.test(statement);
      const isReviewsStagingDrop = reviewsStagingDrop.test(statement);
      const isFindingsStagingDrop = findingsStagingDrop.test(statement);
      const secondaryCreate = findingsSecondaryCreate.exec(statement)?.[1];

      expect(
        reviewIdIndex(),
        "idx_findings_review_id exists immediately before each statement",
      ).toEqual({ name: "idx_findings_review_id" });
      if (isReviewsCopyBack) {
        expect(
          secondaryFindingsIndexes(),
          "secondary findings indexes absent before reviews copy-back",
        ).toEqual([]);
      }
      if (isFindingsCopyBack) {
        expect(
          secondaryFindingsIndexes(),
          "secondary findings indexes absent before findings copy-back",
        ).toEqual([]);
      }
      if (secondaryCreate) {
        expect(
          finalFindingsStagingDropped,
          `${secondaryCreate} recreated before DROP TABLE findings_staging`,
        ).toBe(true);
      }
      if (dropReviews.test(statement)) {
        dropsObserved.push("reviews");
        expect(reviewIdIndex()).toEqual({ name: "idx_findings_review_id" });
        expect(explicitIndexes(db, "findings")).toEqual(["idx_findings_review_id"]);

        const tables = db.raw
          .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
          .all() as Array<{ name: string }>;
        const checkedTables = new Set<string>();
        for (const { name } of tables) {
          const foreignKeys = db.raw
            .query(`PRAGMA foreign_key_list(${name})`)
            .all() as Array<{ table: string; from: string }>;
          for (const fk of foreignKeys) {
            if (fk.table !== "reviews") continue;
            checkedTables.add(name);
            const indexes = db.raw
              .query(`PRAGMA index_list(${name})`)
              .all() as Array<{ name: string; partial: number }>;
            const covered = indexes.some((index) => {
              if (index.partial !== 0) return false;
              const columns = db.raw
                .query(`PRAGMA index_info(${index.name})`)
                .all() as Array<{ seqno: number; name: string | null }>;
              return columns.some((column) => column.seqno === 0 && column.name === fk.from);
            });
            expect(covered, `${name}.${fk.from} at DROP TABLE reviews`).toBe(true);
          }
        }
        expect([...checkedTables]).toEqual(["findings"]);
      }
      db.raw.run(statement);
      expect(
        reviewIdIndex(),
        "idx_findings_review_id exists immediately after each statement",
      ).toEqual({ name: "idx_findings_review_id" });
      if (stagingTable) {
        stagingCreatesObserved.push(stagingTable);
        assertLightweightRerunStagingTable(db, stagingTable);
      }
      if (isReviewsCopyBack) {
        reviewsCopyBackSeen += 1;
        expect(
          secondaryFindingsIndexes(),
          "secondary findings indexes absent after reviews copy-back",
        ).toEqual([]);
      }
      if (isReviewsStagingDrop) {
        reviewsStagingDropSeen += 1;
      }
      if (isFindingsCopyBack) {
        findingsCopyBackSeen += 1;
        expect(
          secondaryFindingsIndexes(),
          "secondary findings indexes absent after findings copy-back",
        ).toEqual([]);
      }
      if (isFindingsStagingDrop) {
        findingsStagingDropSeen += 1;
        if (findingsCopyBackSeen > 0) {
          finalFindingsStagingDropped = true;
          expect(
            secondaryFindingsIndexes(),
            "secondary findings indexes absent after DROP TABLE findings_staging",
          ).toEqual([]);
        }
      }
      if (secondaryCreate) {
        expect(secondaryFindingsIndexes()).toContain(secondaryCreate);
        secondaryCreatedAfterStagingDrop.push(secondaryCreate);
      }
    }
    db.raw.run("COMMIT");
    expect(dropsObserved).toEqual(["reviews"]);
    expect(stagingCreatesObserved).toEqual(["findings_staging", "reviews_staging"]);
    expect(reviewsCopyBackSeen).toBe(1);
    expect(findingsCopyBackSeen).toBe(1);
    expect(reviewsStagingDropSeen).toBe(2);
    expect(findingsStagingDropSeen).toBe(2);
    expect(finalFindingsStagingDropped).toBe(true);
    expect(secondaryCreatedAfterStagingDrop).toEqual([
      "idx_findings_fingerprint",
      "idx_findings_severity",
    ]);

    expect(
      db.raw.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name GLOB '_mig*'").all(),
    ).toEqual([]);
    expect(explicitIndexes(db, "findings")).toEqual([
      "idx_findings_fingerprint",
      "idx_findings_review_id",
      "idx_findings_severity",
    ]);
    expect(db.raw.query("SELECT id FROM findings").all()).toEqual([{ id: "finding-1" }]);
  });
});
