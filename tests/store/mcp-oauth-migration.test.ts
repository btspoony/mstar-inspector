import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyMigration,
  createMigratedTestD1,
  createTestD1,
  migrationNumber,
  migrationsAfter,
  type TestD1,
} from "./helpers";

// migrations/0185_mcp_oauth.sql — OAuth 2.1 PKCE tables for remote MCP clients.
// Three new tables and their indexes; no seed rows and no ALTER on existing tables.

const MIGRATION = "0185_mcp_oauth.sql";
const BEFORE = migrationsAfter(2).filter(
  (name) => migrationNumber(name) < migrationNumber(MIGRATION),
);
const NOW = "2026-01-01T00:00:00.000Z";
const EXPIRES = "2026-01-01T00:10:00.000Z";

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

type IndexInfo = {
  seqno: number;
  name: string;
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

function existingTableColumns(db: TestD1): Record<string, TableColumn[]> {
  const tables = db.raw
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return Object.fromEntries(tables.map(({ name }) => [name, columnsOf(db, name)]));
}

function insertClient(db: TestD1, clientId = "mco_test"): void {
  db.raw
    .prepare(
      `INSERT INTO mcp_oauth_clients
         (client_id, client_name, redirect_uris_json, created_at, last_used_at)
       VALUES (?, 'Test Client', '["https://client.example/cb"]', ?, NULL)`,
    )
    .run(clientId, NOW);
}

function insertAuthRequest(
  db: TestD1,
  input: { id?: string; clientId?: string; method?: string } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO mcp_oauth_auth_requests
         (id, client_id, redirect_uri, code_challenge, code_challenge_method, state,
          scope, csrf_token_hash, created_at, expires_at, consumed_at)
       VALUES (?, ?, 'https://client.example/cb', ?, ?, NULL, 'mcp:read', NULL, ?, ?, NULL)`,
    )
    .run(
      input.id ?? "mor_test",
      input.clientId ?? "mco_test",
      "c".repeat(43),
      input.method ?? "S256",
      NOW,
      EXPIRES,
    );
}

function insertCode(
  db: TestD1,
  input: { codeHash?: string; clientId?: string; workspaceId?: string } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO mcp_oauth_codes
         (code_hash, client_id, workspace_id, actor, redirect_uri, code_challenge,
          scope, created_at, expires_at, used_at)
       VALUES (?, ?, ?, 'owner', 'https://client.example/cb', ?, 'mcp:read', ?, ?, NULL)`,
    )
    .run(
      input.codeHash ?? "h".repeat(64),
      input.clientId ?? "mco_test",
      input.workspaceId ?? "default",
      "c".repeat(43),
      NOW,
      EXPIRES,
    );
}

function seedWorkspace(db: TestD1, id: string): void {
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)")
    .run(id, id, id, NOW);
}

describe(`migrations/${MIGRATION}`, () => {
  test("applies on top of 0184 with the exact column order, types, and nullability", () => {
    const db = preMigrationDb();
    for (const table of ["mcp_oauth_clients", "mcp_oauth_auth_requests", "mcp_oauth_codes"]) {
      expect(tableExists(db, table)).toBe(false);
    }
    const beforeExisting = existingTableColumns(db);

    applyMigration(db.raw, [MIGRATION]);

    expect(columnsOf(db, "mcp_oauth_clients")).toEqual([
      { cid: 0, name: "client_id", type: "TEXT", notnull: 0, dflt_value: null, pk: 1 },
      { cid: 1, name: "client_name", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 2, name: "redirect_uris_json", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 3, name: "created_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 4, name: "last_used_at", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
    ]);
    expect(columnsOf(db, "mcp_oauth_auth_requests")).toEqual([
      { cid: 0, name: "id", type: "TEXT", notnull: 0, dflt_value: null, pk: 1 },
      { cid: 1, name: "client_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 2, name: "redirect_uri", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 3, name: "code_challenge", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 4, name: "code_challenge_method", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 5, name: "state", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
      { cid: 6, name: "scope", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 7, name: "csrf_token_hash", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
      { cid: 8, name: "created_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 9, name: "expires_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 10, name: "consumed_at", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
    ]);
    expect(columnsOf(db, "mcp_oauth_codes")).toEqual([
      { cid: 0, name: "code_hash", type: "TEXT", notnull: 0, dflt_value: null, pk: 1 },
      { cid: 1, name: "client_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 2, name: "workspace_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 3, name: "actor", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 4, name: "redirect_uri", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 5, name: "code_challenge", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 6, name: "scope", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 7, name: "created_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 8, name: "expires_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 9, name: "used_at", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
    ]);

    const afterExisting = existingTableColumns(db);
    for (const table of Object.keys(afterExisting)) {
      if (table.startsWith("mcp_oauth_")) {
        expect(table in beforeExisting, `${table} must be new`).toBe(false);
        continue;
      }
      expect(afterExisting[table], table).toEqual(beforeExisting[table]);
    }
    expect(Object.keys(beforeExisting).every((table) => table in afterExisting)).toBe(true);
  });

  test("declares cascading foreign keys to clients and workspaces", () => {
    const db = createMigratedTestD1();

    expect(foreignKeysOf(db, "mcp_oauth_clients")).toEqual([]);

    const authRequestKeys = foreignKeysOf(db, "mcp_oauth_auth_requests");
    expect(authRequestKeys).toHaveLength(1);
    expect(authRequestKeys[0]).toMatchObject({
      table: "mcp_oauth_clients",
      from: "client_id",
      to: "client_id",
      on_delete: "CASCADE",
    });

    const codeKeys = foreignKeysOf(db, "mcp_oauth_codes");
    expect(codeKeys).toHaveLength(2);
    expect(codeKeys.find((key) => key.from === "client_id")).toMatchObject({
      table: "mcp_oauth_clients",
      to: "client_id",
      on_delete: "CASCADE",
    });
    expect(codeKeys.find((key) => key.from === "workspace_id")).toMatchObject({
      table: "workspaces",
      to: "id",
      on_delete: "CASCADE",
    });
  });

  test("enforces code_challenge_method = 'S256'", () => {
    const db = createMigratedTestD1();
    insertClient(db);
    expect(() => insertAuthRequest(db, { id: "mor-plain", method: "plain" })).toThrow(
      /CHECK constraint failed/,
    );

    insertAuthRequest(db, { id: "mor-s256", method: "S256" });
    expect(() =>
      db.raw
        .prepare("UPDATE mcp_oauth_auth_requests SET code_challenge_method = 'plain' WHERE id = 'mor-s256'")
        .run(),
    ).toThrow(/CHECK constraint failed/);
    expect(
      db.raw
        .query("SELECT code_challenge_method FROM mcp_oauth_auth_requests WHERE id = 'mor-s256'")
        .get(),
    ).toEqual({ code_challenge_method: "S256" });
  });

  test("creates the declared expires_at and workspace_id indexes", () => {
    const db = createMigratedTestD1();
    const expected: Array<{ table: string; name: string; columns: string[] }> = [
      {
        table: "mcp_oauth_auth_requests",
        name: "idx_mcp_oauth_auth_requests_expires_at",
        columns: ["expires_at"],
      },
      {
        table: "mcp_oauth_codes",
        name: "idx_mcp_oauth_codes_workspace_id",
        columns: ["workspace_id"],
      },
      {
        table: "mcp_oauth_codes",
        name: "idx_mcp_oauth_codes_expires_at",
        columns: ["expires_at"],
      },
    ];
    for (const { table, name, columns } of expected) {
      const indexes = db.raw.query(`PRAGMA index_list(${table})`).all() as Array<{
        name: string;
        unique: number;
        origin: string;
        partial: number;
      }>;
      const index = indexes.find((entry) => entry.name === name);
      expect(index, name).toMatchObject({ origin: "c", unique: 0, partial: 0 });
      const indexColumns = db.raw.query(`PRAGMA index_info(${name})`).all() as IndexInfo[];
      expect(
        indexColumns.sort((a, b) => a.seqno - b.seqno).map((column) => column.name),
        name,
      ).toEqual(columns);
    }
  });

  test("deleting a client cascades its auth requests and codes", () => {
    const db = createMigratedTestD1();
    insertClient(db, "mco_cascade");
    insertAuthRequest(db, { id: "mor-cascade", clientId: "mco_cascade" });
    insertCode(db, { codeHash: "a".repeat(64), clientId: "mco_cascade" });

    db.raw.prepare("DELETE FROM mcp_oauth_clients WHERE client_id = 'mco_cascade'").run();

    expect(
      db.raw.query("SELECT count(*) AS n FROM mcp_oauth_auth_requests").get(),
    ).toEqual({ n: 0 });
    expect(db.raw.query("SELECT count(*) AS n FROM mcp_oauth_codes").get()).toEqual({ n: 0 });
  });

  test("deleting a workspace cascades its codes but not auth requests", () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-cascade");
    insertClient(db);
    insertAuthRequest(db, { id: "mor-keep" });
    insertCode(db, { codeHash: "b".repeat(64), workspaceId: "ws-cascade" });

    db.raw.prepare("DELETE FROM workspaces WHERE id = 'ws-cascade'").run();

    expect(db.raw.query("SELECT count(*) AS n FROM mcp_oauth_codes").get()).toEqual({ n: 0 });
    expect(
      db.raw.query("SELECT count(*) AS n FROM mcp_oauth_auth_requests").get(),
    ).toEqual({ n: 1 });
  });

  test("migration SQL contains no ALTER TABLE", () => {
    const sql = readFileSync(join(import.meta.dir, "../../migrations", MIGRATION), "utf8");
    expect(sql).not.toMatch(/\bALTER\s+TABLE\b/i);
  });
});
