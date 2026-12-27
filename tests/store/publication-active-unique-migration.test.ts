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
  splitSqlStatements,
  type TestD1,
} from "./helpers";

const MIGRATIONS_DIR = join(import.meta.dir, "../../migrations");
const ALL_MIGRATIONS = migrationsAfter(0);
const ACTIVE_UNIQUE_MIGRATION = ALL_MIGRATIONS.find((name) => migrationNumber(name) === 179);

function migrationScript(): string {
  if (ACTIVE_UNIQUE_MIGRATION === undefined) {
    throw new Error("0179 publication active-unique migration is missing");
  }
  return readFileSync(join(MIGRATIONS_DIR, ACTIVE_UNIQUE_MIGRATION), "utf8");
}

/** The schema immediately before the partial active-key unique lands. */
function preMigrationDb(): TestD1 {
  const db = createTestD1();
  applyMigration(db.raw, ALL_MIGRATIONS.filter((name) => migrationNumber(name) > 2 && migrationNumber(name) < 179));
  seedBot(db, "app-1", 1001);
  return db;
}

function migratedDb(): TestD1 {
  const db = preMigrationDb();
  execMigrationScript(db.raw, migrationScript());
  return db;
}

type PublicationSeed = {
  id: string;
  headSha: string;
  phase: string;
  kind?: "review" | "degraded";
};

function insertPublication(db: TestD1, row: PublicationSeed): void {
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms)
       VALUES (?, 'app-1', 123, 'acme', 'widgets', 42, ?, ?, ?, '{"version":1,"round":1}', 1000, 1000)`,
    )
    .run(row.id, row.headSha, row.kind ?? "review", row.phase);
}

/** The child tables whose foreign keys point at `review_publications(id)`. */
const CHILD_TABLES = [
  "review_findings",
  "review_finding_rounds",
  "review_threads",
  "review_checks",
  "review_publication_trigger_actions",
  "check_recovery_owed",
] as const;

type ChildTable = (typeof CHILD_TABLES)[number];

function seedChildRow(db: TestD1, table: ChildTable, publicationId: string, key: string): void {
  switch (table) {
    case "review_findings":
      db.raw
        .prepare(
          `INSERT INTO review_findings
             (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
              first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
              first_seen_round, last_seen_round, state, created_ms, updated_ms)
           VALUES (?, 'app-1', 123, 'acme', 'widgets', 42, ?, '{}', ?, ?, ?, ?, 1, 1, 'open', 1000, 1000)`,
        )
        .run(`finding-${key}`, `fp-${key}`, publicationId, publicationId, "a".repeat(40), "a".repeat(40));
      break;
    case "review_finding_rounds":
      db.raw
        .prepare(
          `INSERT INTO review_finding_rounds
             (id, finding_row_id, publication_id, head_sha, round, assessment_json, created_ms)
           VALUES (?, 'finding-ok', ?, ?, 1, '{}', 1000)`,
        )
        .run(`round-${key}`, publicationId, "a".repeat(40));
      break;
    case "review_threads":
      db.raw
        .prepare(
          `INSERT INTO review_threads
             (id, finding_row_id, publication_id, app_id, installation_id, owner, repo, pr_number,
              original_sha, round, intent_json, resolution_state, created_ms, updated_ms)
           VALUES (?, 'finding-ok', ?, 'app-1', 123, 'acme', 'widgets', 42, ?, 1, '{}', 'pending', 1000, 1000)`,
        )
        .run(`thread-${key}`, publicationId, "a".repeat(40));
      break;
    case "review_checks":
      db.raw
        .prepare(
          `INSERT INTO review_checks
             (id, app_id, github_app_id, installation_id, owner, repo, pr_number, head_sha,
              triggered_by, action, attempt_key, generation, external_id, create_state,
              execution_deadline_ms, desired, observed, recovery_state, publication_id,
              created_ms, updated_ms)
           VALUES (?, 'app-1', 1001, 123, 'acme', 'widgets', 42, ?, 'pull_request', 'opened', ?, 1, ?, 'not-sent',
                  9000, 'in_progress', 'unknown', 'pending', ?, 1000, 1000)`,
        )
        .run(`check-${key}`, "a".repeat(40), `attempt-${key}`, `external-${key}`, publicationId);
      break;
    case "review_publication_trigger_actions":
      db.raw
        .prepare(
          `INSERT INTO review_publication_trigger_actions
             (id, publication_id, trigger_id, actor, prior_evidence, prior_recovery_state, prior_action,
              prior_reason, action_generation, outcome, reason, next_ms, created_ms)
           VALUES (?, ?, ?, 'operator', NULL, 'pending', 'idle', NULL, 1, 'armed', 'admitted', NULL, 1000)`,
        )
        .run(`trigger-${key}`, publicationId, `trigger-${key}`);
      break;
    case "check_recovery_owed":
      db.raw
        .prepare(
          `INSERT INTO check_recovery_owed
             (id, publication_id, trigger_id, app_id, installation_id, owner, repo, pr_number, head_sha,
              triggered_by, action, cause, create_state, check_attempt_id, alert, attempts, next_attempt_ms,
              created_ms, updated_ms)
           VALUES (?, ?, ?, 'app-1', 123, 'acme', 'widgets', 42, ?, 'pull_request', 'opened', 'create-failed',
                   'not-sent', NULL, 'alert', 0, 1000, 1000, 1000)`,
        )
        .run(`owed-${key}`, publicationId, `owed-${key}`, "a".repeat(40));
      break;
  }
}

function publicationForeignKeys(db: TestD1, table: ChildTable): string[] {
  const rows = db.raw.query(`PRAGMA foreign_key_list(${table})`).all() as Array<{
    table: string;
    from: string;
    to: string;
  }>;
  return rows
    .filter((row) => row.table === "review_publications" && row.to === "id")
    .map((row) => row.from)
    .sort();
}

/** The exact live column list through 0178, audited from the migrated schema. */
const EXPECTED_COLUMNS: Array<[string, string, number, string | null, number]> = [
  ["id", "TEXT", 0, null, 1],
  ["app_id", "TEXT", 1, null, 0],
  ["installation_id", "INTEGER", 1, null, 0],
  ["owner", "TEXT", 1, null, 0],
  ["repo", "TEXT", 1, null, 0],
  ["pr_number", "INTEGER", 1, null, 0],
  ["head_sha", "TEXT", 1, null, 0],
  ["kind", "TEXT", 1, null, 0],
  ["phase", "TEXT", 1, null, 0],
  ["payload_json", "TEXT", 1, null, 0],
  ["proof_json", "TEXT", 0, null, 0],
  ["holder", "TEXT", 0, null, 0],
  ["lease_epoch", "INTEGER", 1, "0", 0],
  ["lease_until_ms", "INTEGER", 0, null, 0],
  ["attempts", "INTEGER", 1, "0", 0],
  ["next_attempt_ms", "INTEGER", 0, null, 0],
  ["recovery_state", "TEXT", 1, "'pending'", 0],
  ["last_error", "TEXT", 0, null, 0],
  ["created_ms", "INTEGER", 1, null, 0],
  ["updated_ms", "INTEGER", 1, null, 0],
  ["confirmed_ms", "INTEGER", 0, null, 0],
  ["applied_ms", "INTEGER", 0, null, 0],
  ["line_dispatch_ms", "INTEGER", 0, null, 0],
  ["line_discovery_attempts", "INTEGER", 1, "0", 0],
  ["line_unresolvable_ms", "INTEGER", 0, null, 0],
  ["line_unresolvable_reason", "TEXT", 0, null, 0],
  ["publication_evidence", "TEXT", 0, null, 0],
  ["recovery_action", "TEXT", 1, "'idle'", 0],
  ["action_generation", "INTEGER", 1, "0", 0],
  ["action_reason", "TEXT", 0, null, 0],
  ["action_ms", "INTEGER", 0, null, 0],
  ["action_evidence_json", "TEXT", 0, null, 0],
  ["action_evidence_digest", "TEXT", 0, null, 0],
  ["action_evidence_ms", "INTEGER", 0, null, 0],
  ["action_success", "TEXT", 0, null, 0],
  ["dispatch_state", "TEXT", 1, "'unknown'", 0],
  ["dispatch_evidence_json", "TEXT", 0, null, 0],
  ["trigger_attempts", "INTEGER", 1, "0", 0],
  ["trigger_max_attempts", "INTEGER", 0, null, 0],
  ["trigger_action_armed", "INTEGER", 1, "0", 0],
  ["trigger_current_id", "TEXT", 0, null, 0],
  ["trigger_last_started_ms", "INTEGER", 0, null, 0],
  ["trigger_next_ms", "INTEGER", 0, null, 0],
  ["send_authorized_ms", "INTEGER", 0, null, 0],
  ["adoption_candidate_ms", "INTEGER", 0, null, 0],
];

function tableInfo(db: TestD1): Array<[string, string, number, string | null, number]> {
  const rows = db.raw.query("PRAGMA table_info(review_publications)").all() as Array<{
    cid: number;
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
  }>;
  expect(rows.map((row) => row.cid)).toEqual(EXPECTED_COLUMNS.map((_, index) => index));
  return rows.map((row) => [row.name, row.type, row.notnull, row.dflt_value, row.pk]);
}

function indexColumns(db: TestD1, name: string): Array<string | null> {
  return (
    db.raw.query(`PRAGMA index_info(${name})`).all() as Array<{ name: string | null }>
  ).map((column) => column.name);
}

function tableSql(db: TestD1): string {
  const row = db.raw
    .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'review_publications'")
    .get() as { sql: string };
  return row.sql;
}

function indexSql(db: TestD1, name: string): string {
  const row = db.raw
    .query("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(name) as { sql: string } | null;
  return row?.sql ?? "";
}

function assertLightweightStagingTable(db: TestD1, table: string): void {
  const columns = db.raw.query(`PRAGMA table_info(${table})`).all() as Array<{ pk: number }>;
  expect(columns.length).toBeGreaterThan(0);
  expect(columns.every((column) => column.pk === 0), `${table} pk`).toBe(true);
  expect(db.raw.query(`PRAGMA foreign_key_list(${table})`).all(), `${table} fk`).toEqual([]);
  const indexes = db.raw.query(`PRAGMA index_list(${table})`).all() as Array<{
    unique: number;
  }>;
  expect(indexes.filter((index) => index.unique === 1), `${table} unique`).toEqual([]);
  const sql =
    (
      db.raw
        .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table) as { sql: string } | null
    )?.sql ?? "";
  expect(sql).not.toMatch(/\bPRIMARY\s+KEY\b/i);
  expect(sql).not.toMatch(/\bREFERENCES\b/i);
  expect(sql).not.toMatch(/\bUNIQUE\b/i);
  expect(sql).not.toMatch(/\bCHECK\b/i);
}

describe("0179 publication active-key unique migration", () => {
  test("preserves the live schema, checks, foreign key, indexes and every existing row", () => {
    const db = preMigrationDb();
    insertPublication(db, { id: "pub-active", headSha: "a".repeat(40), phase: "prepared" });
    insertPublication(db, { id: "pub-failed", headSha: "b".repeat(40), phase: "failed" });
    insertPublication(db, { id: "pub-superseded", headSha: "c".repeat(40), phase: "superseded" });
    insertPublication(db, { id: "pub-degraded", headSha: "d".repeat(40), phase: "failed", kind: "degraded" });
    db.raw
      .prepare(
        `UPDATE review_publications
            SET proof_json = '{"commentId":7}', holder = 'holder-1', lease_epoch = 4,
                lease_until_ms = 9000, attempts = 2, next_attempt_ms = 5000,
                recovery_state = 'done', last_error = 'none', confirmed_ms = 1100,
                applied_ms = 1200, line_dispatch_ms = 1300, line_discovery_attempts = 3,
                line_unresolvable_ms = 1400, line_unresolvable_reason = 'marker-missing',
                publication_evidence = 'published', recovery_action = 'republished',
                action_generation = 5, action_reason = 'verified', action_ms = 1500,
                action_evidence_json = '{"commentId":7}', action_evidence_digest = 'digest',
                action_evidence_ms = 1600, action_success = 'republished',
                dispatch_state = 'completed', dispatch_evidence_json = '{"status":201}',
                trigger_attempts = 2, trigger_max_attempts = 4, trigger_action_armed = 1,
                trigger_current_id = 'trigger-1', trigger_last_started_ms = 1700,
                trigger_next_ms = 1800, send_authorized_ms = 1900,
                adoption_candidate_ms = 2000
          WHERE id = 'pub-active'`,
      )
      .run();
    db.raw
      .prepare(
        `UPDATE review_publications
            SET payload_json = '{"version":1,"admittedAttemptId":"attempt-1"}',
                last_error = 'create-failed', attempts = 1, next_attempt_ms = 2500,
                publication_evidence = 'unconfirmable', recovery_action = 'blocked',
                action_reason = 'legacy-exhausted'
          WHERE id = 'pub-failed'`,
      )
      .run();

    const before = db.raw.query("SELECT * FROM review_publications ORDER BY id").all();

    execMigrationScript(db.raw, migrationScript());

    const after = db.raw.query("SELECT * FROM review_publications ORDER BY id").all();
    expect(after).toEqual(before);
    expect(after).toHaveLength(4);

    expect(tableInfo(db)).toEqual(EXPECTED_COLUMNS);

    const sql = tableSql(db);
    expect(sql).not.toMatch(/UNIQUE\s*\(/i);
    expect(sql).toContain("CHECK(kind IN ('review','degraded'))");
    expect(sql).toContain(
      "CHECK(phase IN ('prepared','sending','confirmed','applied','failed','unknown','superseded'))",
    );
    expect(sql).toContain(
      "CHECK(recovery_state IN ('pending','done','local-error','suspended'))",
    );
    expect(sql).toContain(
      "CHECK (publication_evidence IS NULL OR publication_evidence IN ('published','confirmed-absent','unconfirmable'))",
    );
    expect(sql).toContain(
      "CHECK (recovery_action IN ('idle','discovering','ready-to-send','sending','applying','adopted','republished','blocked'))",
    );
    expect(sql).toContain("CHECK (action_success IS NULL OR action_success IN ('adopted','republished'))");
    expect(sql).toContain(
      "CHECK (dispatch_state IN ('unknown','zero-dispatch','completed','timeout','possibly-sent'))",
    );
    expect(sql).toContain("CHECK (trigger_action_armed IN (0,1))");

    for (const [column, value] of [
      ["kind", "'other'"],
      ["phase", "'bogus'"],
      ["recovery_state", "'bogus'"],
      ["publication_evidence", "'absent'"],
      ["recovery_action", "'recovering'"],
      ["action_success", "'failed'"],
      ["dispatch_state", "'maybe'"],
      ["trigger_action_armed", "2"],
    ] as const) {
      expect(() =>
        db.raw.prepare(`UPDATE review_publications SET ${column} = ${value} WHERE id = 'pub-active'`).run(),
      ).toThrow();
    }

    expect(db.raw.query("PRAGMA foreign_key_list(review_publications)").all()).toEqual([
      {
        id: 0,
        seq: 0,
        table: "github_apps",
        from: "app_id",
        to: "id",
        on_update: "NO ACTION",
        on_delete: "NO ACTION",
        match: "NONE",
      },
    ]);
    expect(db.raw.query("PRAGMA foreign_key_check").all()).toEqual([]);

    const indexes = db.raw.query("PRAGMA index_list(review_publications)").all() as Array<{
      name: string;
      unique: number;
      origin: string;
      partial: number;
    }>;
    const byName = new Map(indexes.map((index) => [index.name, index]));
    expect(byName.has("idx_publication_recovery")).toBe(true);
    expect(byName.has("idx_publication_scope")).toBe(true);
    expect(byName.has("idx_review_publications_attempt_identity")).toBe(true);
    expect(byName.get("idx_publication_active_key")).toMatchObject({ unique: 1, partial: 1 });
    // The old 7-column table-level UNIQUE left no autoindex behind.
    expect(indexes.filter((index) => index.origin === "u")).toEqual([]);

    expect(indexColumns(db, "idx_publication_recovery")).toEqual([
      "recovery_state",
      "next_attempt_ms",
      "lease_until_ms",
    ]);
    expect(indexColumns(db, "idx_publication_scope")).toEqual([
      "app_id",
      "installation_id",
      "owner",
      "repo",
      "pr_number",
      "kind",
      "phase",
    ]);
    expect(indexColumns(db, "idx_review_publications_attempt_identity")).toEqual([
      "app_id",
      "installation_id",
      "owner",
      "repo",
      "pr_number",
      null,
    ]);
    expect(indexColumns(db, "idx_publication_active_key")).toEqual([
      "app_id",
      "installation_id",
      "owner",
      "repo",
      "pr_number",
      "head_sha",
      "kind",
    ]);
    expect(indexSql(db, "idx_review_publications_attempt_identity")).toContain(
      "COALESCE(json_extract(payload_json, '$.admittedAttemptId'), json_extract(payload_json, '$.attemptId'))",
    );
    expect(indexSql(db, "idx_publication_active_key")).toContain("WHERE phase <> 'superseded'");
  });

  test("a seeded failed row blocks a new active row for its key until explicitly superseded", () => {
    const db = preMigrationDb();
    insertPublication(db, { id: "pub-failed", headSha: "e".repeat(40), phase: "failed" });
    execMigrationScript(db.raw, migrationScript());

    expect(() =>
      insertPublication(db, { id: "pub-republish", headSha: "e".repeat(40), phase: "prepared" }),
    ).toThrow(/UNIQUE constraint failed/);

    db.raw.prepare("UPDATE review_publications SET phase = 'superseded' WHERE id = 'pub-failed'").run();
    insertPublication(db, { id: "pub-republish", headSha: "e".repeat(40), phase: "prepared" });
    const phases = (
      db.raw
        .query("SELECT id, phase FROM review_publications WHERE head_sha = ? ORDER BY id")
        .all("e".repeat(40)) as Array<{ id: string; phase: string }>
    ).map((row) => [row.id, row.phase]);
    expect(phases).toEqual([
      ["pub-failed", "superseded"],
      ["pub-republish", "prepared"],
    ]);
  });

  test("a failed row keeps its key mutually exclusive while superseded rows can coexist", () => {
    const db = migratedDb();
    const headSha = "f".repeat(40);
    insertPublication(db, { id: "pub-failed", headSha, phase: "failed" });

    for (const phase of ["prepared", "sending", "unknown", "confirmed", "applied", "failed"]) {
      expect(() =>
        insertPublication(db, { id: `pub-${phase}`, headSha, phase }),
      ).toThrow(/UNIQUE constraint failed/);
    }

    insertPublication(db, { id: "pub-superseded-1", headSha, phase: "superseded" });
    insertPublication(db, { id: "pub-superseded-2", headSha, phase: "superseded" });

    const rows = db.raw
      .query("SELECT id, phase FROM review_publications WHERE head_sha = ? ORDER BY id")
      .all(headSha) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([
      { id: "pub-failed", phase: "failed" },
      { id: "pub-superseded-1", phase: "superseded" },
      { id: "pub-superseded-2", phase: "superseded" },
    ]);
  });

  test("superseded history admits one new active row and multiple superseded rows coexist with it", () => {
    const db = migratedDb();
    const headSha = "1".repeat(40);
    insertPublication(db, { id: "hist-1", headSha, phase: "superseded" });
    insertPublication(db, { id: "hist-2", headSha, phase: "superseded" });

    insertPublication(db, { id: "active-1", headSha, phase: "prepared" });
    expect(() =>
      insertPublication(db, { id: "active-2", headSha, phase: "prepared" }),
    ).toThrow(/UNIQUE constraint failed/);

    insertPublication(db, { id: "hist-3", headSha, phase: "superseded" });

    const rows = db.raw
      .query("SELECT id, phase FROM review_publications WHERE head_sha = ? ORDER BY id")
      .all(headSha) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([
      { id: "active-1", phase: "prepared" },
      { id: "hist-1", phase: "superseded" },
      { id: "hist-2", phase: "superseded" },
      { id: "hist-3", phase: "superseded" },
    ]);
  });

  test("a fresh key admits one non-superseded row and rejects a second", () => {
    const db = migratedDb();
    const headSha = "2".repeat(40);
    insertPublication(db, { id: "fresh-1", headSha, phase: "prepared" });
    expect(() =>
      insertPublication(db, { id: "fresh-2", headSha, phase: "confirmed" }),
    ).toThrow(/UNIQUE constraint failed/);

    // A different kind is a different key.
    insertPublication(db, { id: "fresh-degraded", headSha, phase: "prepared", kind: "degraded" });

    const rows = db.raw
      .query("SELECT id, kind, phase FROM review_publications WHERE head_sha = ? ORDER BY id")
      .all(headSha) as Array<{ id: string; kind: string; phase: string }>;
    expect(rows).toEqual([
      { id: "fresh-1", kind: "review", phase: "prepared" },
      { id: "fresh-degraded", kind: "degraded", phase: "prepared" },
    ]);
  });

  test("the D1-shaped transactional apply preserves populated child rows and their foreign keys", () => {
    const db = preMigrationDb();
    insertPublication(db, { id: "pub-parent", headSha: "3".repeat(40), phase: "prepared" });
    // review_findings first: rounds and threads reference finding-ok.
    for (const table of CHILD_TABLES) {
      seedChildRow(db, table, "pub-parent", "ok");
    }
    const before = new Map(
      CHILD_TABLES.map((table) => [table, db.raw.query(`SELECT * FROM ${table} ORDER BY id`).all()]),
    );
    for (const table of CHILD_TABLES) {
      expect(before.get(table), table).toHaveLength(1);
    }

    if (ACTIVE_UNIQUE_MIGRATION === undefined) {
      throw new Error("0179 publication active-unique migration is missing");
    }
    // FK ON inside one transaction with defer_foreign_keys, mirroring D1.
    applyMigration(db.raw, [ACTIVE_UNIQUE_MIGRATION]);

    for (const table of CHILD_TABLES) {
      const after = db.raw.query(`SELECT * FROM ${table} ORDER BY id`).all();
      expect(after, table).toEqual(before.get(table)!);
      expect(publicationForeignKeys(db, table), table).toEqual(
        table === "review_findings" ? ["first_publication_id", "last_publication_id"] : ["publication_id"],
      );
    }
    expect(db.raw.query("PRAGMA foreign_key_check").all()).toEqual([]);

    for (const table of CHILD_TABLES) {
      expect(
        () => seedChildRow(db, table, "missing-publication", `orphan-${table}`),
        table,
      ).toThrow(/FOREIGN KEY constraint failed/);
    }
  });

  test("index-covers every child FK column onto review_publications at DROP TABLE time", () => {
    const db = preMigrationDb();
    insertPublication(db, { id: "pub-parent", headSha: "4".repeat(40), phase: "prepared" });
    for (const table of CHILD_TABLES) {
      seedChildRow(db, table, "pub-parent", "ok");
    }

    const dropPattern =
      /^\s*DROP\s+TABLE\s+(?:"|`|\[)?review_publications(?:"|`|\[)?\s*$/i;
    const stagingCreatePattern =
      /^\s*CREATE\s+TABLE\s+(?:"|`|\[)?review_publications_staging(?:"|`|\[)?\s*\(/i;
    const copyBackPattern =
      /^\s*INSERT\s+INTO\s+(?:"|`|\[)?review_publications(?:"|`|\[)?\s*\([\s\S]*\bFROM\s+(?:"|`|\[)?review_publications_staging(?:"|`|\[)?\s*$/i;
    const stagingDropPattern =
      /^\s*DROP\s+TABLE\s+(?:"|`|\[)?review_publications_staging(?:"|`|\[)?\s*$/i;
    const tempIndexDropPattern =
      /^\s*DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?(?:"|`|\[)?(_mig0179_[A-Za-z0-9_]+)(?:"|`|\[)?/i;
    const expectedTempIndexes = [
      "_mig0179_review_findings_first_pub",
      "_mig0179_review_findings_last_pub",
      "_mig0179_review_finding_rounds_pub",
      "_mig0179_review_checks_pub",
      "_mig0179_check_recovery_owed_pub",
    ].sort();
    const tempIndexes = (): string[] =>
      (
        db.raw
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name GLOB '_mig0179_*' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
    const expectTempIndexes = (context: string): void => {
      expect(tempIndexes(), context).toEqual(expectedTempIndexes);
    };

    const statements = splitSqlStatements(migrationScript());
    const sqlStatements = statements.map((statement) =>
      statement.replace(/^(?:\s*--[^\n]*(?:\n|$))+/g, "").trimStart(),
    );
    expect(sqlStatements.filter((sql) => dropPattern.test(sql))).toHaveLength(1);
    expect(sqlStatements.filter((sql) => stagingCreatePattern.test(sql))).toHaveLength(1);
    expect(sqlStatements.filter((sql) => copyBackPattern.test(sql))).toHaveLength(1);
    expect(sqlStatements.filter((sql) => stagingDropPattern.test(sql))).toHaveLength(1);

    db.raw.run("PRAGMA foreign_keys = ON");
    db.raw.run("BEGIN");
    let dropsObserved = 0;
    let stagingCreateSeen = 0;
    let copyBackSeen = 0;
    let stagingDropSeen = 0;
    const droppedTempIndexes: string[] = [];
    for (let index = 0; index < statements.length; index += 1) {
      const statement = statements[index]!;
      const sql = sqlStatements[index]!;
      const isStagingCreate = stagingCreatePattern.test(sql);
      const isCopyBack = copyBackPattern.test(sql);
      const isStagingDrop = stagingDropPattern.test(sql);
      const tempDrop = tempIndexDropPattern.exec(sql);
      if (isCopyBack) {
        expectTempIndexes("immediately before review_publications copy-back");
      }
      if (isStagingDrop) {
        expectTempIndexes("immediately before DROP TABLE review_publications_staging");
      }
      if (tempDrop) {
        expect(
          stagingDropSeen,
          `DROP INDEX ${tempDrop[1]} before DROP TABLE review_publications_staging`,
        ).toBe(1);
      }
      if (dropPattern.test(sql)) {
        dropsObserved += 1;
        const tables = db.raw
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
          )
          .all() as Array<{ name: string }>;
        const checkedTables = new Set<string>();
        for (const { name } of tables) {
          const foreignKeys = db.raw
            .query(`PRAGMA foreign_key_list(${name})`)
            .all() as Array<{ table: string; from: string }>;
          for (const fk of foreignKeys) {
            if (fk.table !== "review_publications") continue;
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
            expect(covered, `${name}.${fk.from} at DROP TABLE review_publications`).toBe(true);
          }
        }
        expect([...checkedTables].sort()).toEqual([...CHILD_TABLES].sort());
      }
      db.raw.run(statement);
      if (isStagingCreate) {
        stagingCreateSeen += 1;
        assertLightweightStagingTable(db, "review_publications_staging");
      }
      if (isCopyBack) {
        copyBackSeen += 1;
        expectTempIndexes("immediately after review_publications copy-back");
      }
      if (isStagingDrop) {
        stagingDropSeen += 1;
        expectTempIndexes("immediately after DROP TABLE review_publications_staging");
      }
      if (tempDrop) {
        droppedTempIndexes.push(tempDrop[1]!);
      }
    }
    db.raw.run("COMMIT");
    expect(dropsObserved).toBe(1);
    expect(stagingCreateSeen).toBe(1);
    expect(copyBackSeen).toBe(1);
    expect(stagingDropSeen).toBe(1);
    expect(droppedTempIndexes.sort()).toEqual(expectedTempIndexes);

    const leftovers = db.raw
      .query("SELECT name FROM sqlite_master WHERE type = 'index' AND name GLOB '_mig0179_*'")
      .all();
    expect(leftovers).toEqual([]);
  });
});
