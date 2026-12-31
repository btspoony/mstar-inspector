import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { deleteWorkspace } from "../../src/dashboard/workspace-store";
import type { D1Like, D1StatementLike } from "../../src/store/types";
import * as workspaceTokenStore from "../../src/store/workspace-mcp-tokens";
import {
  MAX_ACTIVE_MCP_TOKENS_PER_WORKSPACE,
  WORKSPACE_MCP_TOKEN_LIST_LIMIT,
  authenticateWorkspaceMcpToken,
  listWorkspaceMcpTokens,
  mintWorkspaceMcpToken,
  revokeWorkspaceMcpToken,
  touchWorkspaceMcpTokenLastUsed,
} from "../../src/store/workspace-mcp-tokens";
import {
  applyMigration,
  createMigratedTestD1,
  migrationNumber,
  wrapDb,
  type TestD1,
} from "./helpers";

const MIGRATIONS_DIR = join(import.meta.dir, "../../migrations");
const MASTER_KEY = btoa("0123456789abcdef0123456789abcdef");
const OTHER_MASTER_KEY = btoa("fedcba9876543210fedcba9876543210");
const NOW = "2026-12-22T10:00:00.000Z";
const LATER = "2026-12-22T10:01:00.000Z";
const AAD_PREFIX = "workspace_mcp_tokens.secret_enc:";
const TOKEN_SHAPE = /^msm_[A-Za-z0-9_-]{43}$/;
const METADATA_KEYS = [
  "createdAt",
  "createdBy",
  "fingerprint",
  "id",
  "label",
  "lastUsedAt",
  "revokedAt",
  "revokedBy",
  "scopesJson",
];

type TokenRow = {
  id: string;
  workspace_id: string;
  label: string;
  secret_enc: string;
  token_hash: string;
  fingerprint: string;
  scopes_json: string;
  created_by: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
};

function createDbThrough0180(): TestD1 {
  const raw = new Database(":memory:");
  const through0180 = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql") && migrationNumber(name) <= 180)
    .sort((a, b) => migrationNumber(a) - migrationNumber(b) || (a < b ? -1 : a > b ? 1 : 0));
  applyMigration(raw, through0180);
  return wrapDb(raw);
}

function seedWorkspace(db: TestD1, id: string, slug = id): void {
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at)
       VALUES (?1, ?2, ?3, NULL, ?4, NULL)`,
    )
    .run(id, slug, `Workspace ${id}`, NOW);
}


function decodeBase64url(value: string): Uint8Array {
  const b64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function mint(
  db: TestD1,
  workspaceId: string,
  label: string,
  now: string,
  options: { createdBy?: string; masterKey?: string; scopes?: readonly string[] } = {},
) {
  return mintWorkspaceMcpToken(db, {
    workspaceId,
    label,
    createdBy: options.createdBy ?? "alice",
    now,
    masterKey: options.masterKey ?? MASTER_KEY,
    ...(options.scopes === undefined ? {} : { scopes: options.scopes }),
  });
}

function tokenRows(db: TestD1): TokenRow[] {
  return db.raw
    .query(
      `SELECT id, workspace_id, label, secret_enc, token_hash, fingerprint, scopes_json,
              created_by, created_at, last_used_at, revoked_at, revoked_by
         FROM workspace_mcp_tokens ORDER BY rowid`,
    )
    .all() as TokenRow[];
}

function tamperEnvelope(envelope: string): string {
  const parts = envelope.split(".");
  const binary = atob(parts[3]!);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  bytes[0] = bytes[0]! ^ 0x01;
  let flipped = "";
  for (const byte of bytes) flipped += String.fromCharCode(byte);
  parts[3] = btoa(flipped);
  return parts.join(".");
}

describe("migrations/0181_workspace_mcp_tokens.sql", () => {
  test("creates the 12-column table, foreign key, unique token_hash and active index", () => {
    const db = createMigratedTestD1();
    const columns = db.raw
      .query("PRAGMA table_info(workspace_mcp_tokens)")
      .all() as Array<{ name: string; notnull: number }>;
    expect(columns.map((column) => column.name)).toEqual([
      "id",
      "workspace_id",
      "label",
      "secret_enc",
      "token_hash",
      "fingerprint",
      "scopes_json",
      "created_by",
      "created_at",
      "last_used_at",
      "revoked_at",
      "revoked_by",
    ]);

    const foreignKeys = db.raw
      .query("PRAGMA foreign_key_list(workspace_mcp_tokens)")
      .all() as Array<{ table: string; from: string; to: string }>;
    expect(foreignKeys).toHaveLength(1);
    expect(foreignKeys[0]).toMatchObject({
      table: "workspaces",
      from: "workspace_id",
      to: "id",
    });

    const indexes = db.raw
      .query("PRAGMA index_list(workspace_mcp_tokens)")
      .all() as Array<{ name: string; unique: number }>;
    const uniqueColumns = indexes
      .filter((index) => index.unique === 1)
      .map((index) =>
        (
          db.raw.query(`PRAGMA index_info(${index.name})`).all() as Array<{ name: string | null }>
        ).map((column) => column.name),
      );
    expect(uniqueColumns).toContainEqual(["token_hash"]);

    const activeIndex = db.raw
      .query(
        `SELECT name FROM sqlite_master
          WHERE type = 'index' AND tbl_name = 'workspace_mcp_tokens'
            AND name = 'workspace_mcp_tokens_active'`,
      )
      .get();
    expect(activeIndex).not.toBeNull();
    const activeIndexColumns = (
      db.raw.query("PRAGMA index_info(workspace_mcp_tokens_active)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    expect(activeIndexColumns).toEqual(["workspace_id", "revoked_at", "created_at"]);
  });

  test("enforces the workspaces foreign key and unique token_hash", () => {
    const db = createMigratedTestD1();
    const insert = db.raw.prepare(
      `INSERT INTO workspace_mcp_tokens
         (id, workspace_id, label, secret_enc, token_hash, fingerprint, scopes_json,
          created_by, created_at, last_used_at, revoked_at, revoked_by)
       VALUES (?1, ?2, 'label', 'v1.primary.ciphertext', ?3, 'sha256:000000000000', '["read"]',
               'alice', ?4, NULL, NULL, NULL)`,
    );
    expect(() => insert.run("tok-1", "missing-workspace", "hash-1", NOW)).toThrow(
      /FOREIGN KEY constraint failed/,
    );
    insert.run("tok-1", "default", "hash-1", NOW);
    expect(() => insert.run("tok-2", "default", "hash-1", LATER)).toThrow(
      /UNIQUE constraint failed/,
    );
  });

  test("applies incrementally on top of 0180 with pre-existing workspace rows intact", () => {
    const db = createDbThrough0180();
    seedWorkspace(db, "ws-existing");
    applyMigration(db.raw, ["0181_workspace_mcp_tokens.sql"]);

    expect(db.raw.query("SELECT id, slug FROM workspaces WHERE id = 'ws-existing'").get()).toEqual({
      id: "ws-existing",
      slug: "ws-existing",
    });
    expect(
      db.raw
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_mcp_tokens'")
        .get(),
    ).toEqual({ name: "workspace_mcp_tokens" });

    const columns = db.raw
      .query("PRAGMA table_info(workspace_mcp_tokens)")
      .all() as Array<{ name: string }>;
    expect(columns).toHaveLength(12);
    expect(() =>
      db.raw
        .prepare(
          `INSERT INTO workspace_mcp_tokens
             (id, workspace_id, label, secret_enc, token_hash, fingerprint, scopes_json,
              created_by, created_at)
           VALUES ('tok-1', 'missing-workspace', 'label', 'enc', 'hash', 'fp', '["read"]', 'alice', ?1)`,
        )
        .run(NOW),
    ).toThrow(/FOREIGN KEY constraint failed/);
  });
});

describe("workspace MCP token mint", () => {
  test("trims labels and accepts 1..64 characters", async () => {
    const db = createMigratedTestD1();
    const trimmed = await mint(db, "default", "  primary token  ", NOW);
    expect(trimmed.kind).toBe("ok");
    if (trimmed.kind !== "ok") throw new Error("expected ok");
    expect(trimmed.token.label).toBe("primary token");
    expect(trimmed.token.createdBy).toBe("alice");
    expect(trimmed.token.createdAt).toBe(NOW);
    expect(trimmed.token.lastUsedAt).toBeNull();
    expect(trimmed.token.revokedAt).toBeNull();
    expect(trimmed.token.revokedBy).toBeNull();
    expect(trimmed.token.scopesJson).toBe('["mcp:read"]');

    const edge = await mint(db, "default", "x".repeat(64), LATER);
    expect(edge.kind).toBe("ok");
  });

  test("rejects empty, whitespace-only and overlong labels without writing", async () => {
    const db = createMigratedTestD1();
    for (const label of ["", "   ", "x".repeat(65)]) {
      await expect(mint(db, "default", label, NOW)).rejects.toThrow(/label/);
    }
    expect(tokenRows(db)).toHaveLength(0);
  });

  test("mints a one-time msm_ token with SHA-256 hash, fingerprint and row-bound ciphertext at rest", async () => {
    const db = createMigratedTestD1();
    const outcome = await mint(db, "default", "primary", NOW);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("expected ok");
    const { token, secret } = outcome;
    expect(secret).toMatch(TOKEN_SHAPE);
    expect(decodeBase64url(secret.slice("msm_".length))).toHaveLength(32);
    const secretHash = createHash("sha256").update(secret).digest("hex");
    expect(token.fingerprint).toBe(`sha256:${secretHash.slice(0, 12)}`);
    expect(token.fingerprint).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(Object.keys(token).sort()).toEqual(METADATA_KEYS);
    expect("secretEnc" in token).toBe(false);
    expect("tokenHash" in token).toBe(false);

    const rows = tokenRows(db);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.workspace_id).toBe("default");
    expect(row.label).toBe("primary");
    expect(row.token_hash).toBe(secretHash);
    expect(row.token_hash).toHaveLength(64);
    expect(row.fingerprint).toBe(token.fingerprint);
    expect(row.scopes_json).toBe('["mcp:read"]');
    expect(row.secret_enc.startsWith("v1.primary.")).toBe(true);
    expect(row.secret_enc).not.toContain(secret);
    expect(row.secret_enc).not.toContain(secret.slice("msm_".length));
    expect(JSON.stringify(row)).not.toContain(secret);

    const box = createSecretbox(MASTER_KEY);
    const aad = `${AAD_PREFIX}${token.id}`;
    expect(await box.decryptSecret(row.secret_enc, aad)).toBe(secret);
    await expect(box.decryptSecret(row.secret_enc, `${AAD_PREFIX}${crypto.randomUUID()}`)).rejects.toThrow(
      /AAD mismatch|decrypt failed/,
    );
  });

  test("uses fresh randomness so repeated mints never collide on token_hash", async () => {
    const db = createMigratedTestD1();
    const first = await mint(db, "default", "first", NOW);
    const second = await mint(db, "default", "second", LATER);
    if (first.kind !== "ok" || second.kind !== "ok") throw new Error("expected ok");
    expect(first.secret).not.toBe(second.secret);
    const rows = tokenRows(db);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.token_hash).not.toBe(rows[1]!.token_hash);
  });

  test("returns unconfigured without writing when the master key is unavailable", async () => {
    const db = createMigratedTestD1();
    expect(
      await mintWorkspaceMcpToken(db, {
        workspaceId: "default",
        label: "primary",
        createdBy: "alice",
        now: NOW,
      }),
    ).toEqual({ kind: "unconfigured" });
    expect(await mint(db, "default", "primary", NOW, { masterKey: "" })).toEqual({
      kind: "unconfigured",
    });
    expect(await mint(db, "default", "primary", NOW, { masterKey: "not-base64!!!" })).toEqual({
      kind: "unconfigured",
    });
    expect(await mint(db, "default", "primary", NOW, { masterKey: btoa("short") })).toEqual({
      kind: "unconfigured",
    });
    expect(tokenRows(db)).toHaveLength(0);
  });

  test("caps active tokens atomically at ten per workspace and allows minting after revocation", async () => {
    expect(MAX_ACTIVE_MCP_TOKENS_PER_WORKSPACE).toBe(10);
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-other");
    for (let index = 0; index < MAX_ACTIVE_MCP_TOKENS_PER_WORKSPACE; index += 1) {
      const result = await mint(db, "default", `token-${index}`, `2026-12-22T10:0${index}:00.000Z`);
      expect(result.kind).toBe("ok");
    }
    const refused = await mint(db, "default", "eleventh", "2026-12-22T10:10:00.000Z");
    expect(refused).toEqual({ kind: "limit_reached" });
    expect(tokenRows(db)).toHaveLength(MAX_ACTIVE_MCP_TOKENS_PER_WORKSPACE);

    // The cap is per workspace: another workspace can still mint.
    expect((await mint(db, "ws-other", "other-first", LATER)).kind).toBe("ok");

    const active = await listWorkspaceMcpTokens(db, "default");
    await revokeWorkspaceMcpToken(db, { workspaceId: "default", id: active[0]!.id, revokedBy: "bob", now: LATER });
    expect((await mint(db, "default", "eleventh", "2026-12-22T10:10:00.000Z")).kind).toBe("ok");
    expect(tokenRows(db).filter((row) => row.workspace_id === "default")).toHaveLength(11);
  });

  test("mint persists explicit mcp:read / mcp:write scopes on the token and row", async () => {
    const db = createMigratedTestD1();
    const readOnly = await mint(db, "default", "read-only", NOW, { scopes: ["mcp:read"] });
    const writable = await mint(db, "default", "writable", LATER, {
      scopes: ["mcp:read", "mcp:write"],
    });
    if (readOnly.kind !== "ok" || writable.kind !== "ok") throw new Error("expected ok");
    expect(readOnly.token.scopesJson).toBe('["mcp:read"]');
    expect(writable.token.scopesJson).toBe('["mcp:read","mcp:write"]');

    const rows = tokenRows(db);
    expect(rows.map((row) => row.scopes_json)).toEqual([
      '["mcp:read"]',
      '["mcp:read","mcp:write"]',
    ]);

    const readAuth = await authenticateWorkspaceMcpToken(db, {
      token: readOnly.secret,
      masterKey: MASTER_KEY,
      now: LATER,
    });
    expect(readAuth.kind).toBe("ok");
    if (readAuth.kind !== "ok") throw new Error("expected ok");
    expect([...readAuth.scopes].sort()).toEqual(["mcp:read"]);

    const writeAuth = await authenticateWorkspaceMcpToken(db, {
      token: writable.secret,
      masterKey: MASTER_KEY,
      now: LATER,
    });
    expect(writeAuth.kind).toBe("ok");
    if (writeAuth.kind !== "ok") throw new Error("expected ok");
    expect([...writeAuth.scopes].sort()).toEqual(["mcp:read", "mcp:write"]);
  });

  test("legacy stored ['read'] scopes authenticate as read-only mcp:read", async () => {
    const db = createMigratedTestD1();
    const minted = await mint(db, "default", "legacy", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");
    db.raw
      .prepare("UPDATE workspace_mcp_tokens SET scopes_json = ? WHERE id = ?")
      .run('["read"]', minted.token.id);

    const auth = await authenticateWorkspaceMcpToken(db, {
      token: minted.secret,
      masterKey: MASTER_KEY,
      now: LATER,
    });
    expect(auth.kind).toBe("ok");
    if (auth.kind !== "ok") throw new Error("expected ok");
    expect(auth.scopes).toEqual(["mcp:read"]);
    expect(auth.scopes).not.toContain("mcp:write");
  });

  test("concurrent mint attempts never exceed the active cap", async () => {
    const db = createMigratedTestD1();
    const results = await Promise.all(
      Array.from({ length: MAX_ACTIVE_MCP_TOKENS_PER_WORKSPACE + 1 }, (_, index) =>
        mint(db, "default", `token-${index}`, `2026-12-22T10:0${index}:00.000Z`),
      ),
    );
    expect(results.filter((result) => result.kind === "ok")).toHaveLength(
      MAX_ACTIVE_MCP_TOKENS_PER_WORKSPACE,
    );
    expect(results.filter((result) => result.kind === "limit_reached")).toHaveLength(1);
    expect(tokenRows(db)).toHaveLength(MAX_ACTIVE_MCP_TOKENS_PER_WORKSPACE);
  });
});

describe("workspace MCP token listing", () => {
  test("lists metadata only, active first then newest, scoped to the workspace", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-other");
    const first = await mint(db, "default", "first", "2026-12-22T10:00:00.000Z");
    const second = await mint(db, "default", "second", "2026-12-22T10:01:00.000Z");
    const third = await mint(db, "default", "third", "2026-12-22T10:02:00.000Z");
    const foreign = await mint(db, "ws-other", "foreign", "2026-12-22T10:03:00.000Z");
    if (first.kind !== "ok" || second.kind !== "ok" || third.kind !== "ok" || foreign.kind !== "ok") {
      throw new Error("expected ok");
    }
    await revokeWorkspaceMcpToken(db, {
      workspaceId: "default",
      id: first.token.id,
      revokedBy: "bob",
      now: "2026-12-22T10:04:00.000Z",
    });
    await revokeWorkspaceMcpToken(db, {
      workspaceId: "default",
      id: second.token.id,
      revokedBy: "bob",
      now: "2026-12-22T10:05:00.000Z",
    });

    const list = await listWorkspaceMcpTokens(db, "default");
    expect(list.map((item) => item.label)).toEqual(["third", "second", "first"]);
    for (const item of list) {
      expect(Object.keys(item).sort()).toEqual(METADATA_KEYS);
      expect("secretEnc" in item).toBe(false);
      expect("secret_enc" in item).toBe(false);
      expect("tokenHash" in item).toBe(false);
      expect("token_hash" in item).toBe(false);
    }
    const serialized = JSON.stringify(list);
    for (const outcome of [first, second, third, foreign]) {
      expect(serialized).not.toContain(outcome.secret);
    }
    expect(serialized).not.toContain("v1.primary.");
    expect(serialized).not.toContain(foreign.token.id);

    const otherList = await listWorkspaceMcpTokens(db, "ws-other");
    expect(otherList.map((item) => item.label)).toEqual(["foreign"]);
  });

  test("caps listings at 100 rows, active first then newest", async () => {
    expect(WORKSPACE_MCP_TOKEN_LIST_LIMIT).toBe(100);
    const db = createMigratedTestD1();
    const insert = db.raw.prepare(
      `INSERT INTO workspace_mcp_tokens
         (id, workspace_id, label, secret_enc, token_hash, fingerprint, scopes_json,
          created_by, created_at, last_used_at, revoked_at, revoked_by)
       VALUES (?1, 'default', ?2, 'v1.primary.ciphertext', ?3, ?4, '["read"]',
               'alice', ?5, NULL, ?6, ?7)`,
    );
    const inserted = Array.from({ length: 101 }, (_, index) => ({
      label: `token-${index}`,
      createdAt: new Date(Date.UTC(2026, 11, 22, 10, index)).toISOString(),
      revoked: index % 3 !== 0,
    }));
    for (const row of inserted) {
      insert.run(
        crypto.randomUUID(),
        row.label,
        `hash-${row.label}`,
        `sha256:${row.label.slice(6).padStart(12, "0")}`,
        row.createdAt,
        row.revoked ? "2026-12-22T12:00:00.000Z" : null,
        row.revoked ? "bob" : null,
      );
    }

    const list = await listWorkspaceMcpTokens(db, "default");
    expect(list).toHaveLength(100);
    const activeNewestFirst = inserted
      .filter((row) => !row.revoked)
      .reverse()
      .map((row) => row.label);
    const revokedNewestFirst = inserted
      .filter((row) => row.revoked)
      .reverse()
      .map((row) => row.label);
    expect(list.map((item) => item.label)).toEqual(
      [...activeNewestFirst, ...revokedNewestFirst].slice(0, 100),
    );
    expect(list.some((item) => item.label === "token-1")).toBe(false);
  });
});

describe("workspace MCP token revocation", () => {
  test("revokes once scoped to the workspace and returns not_found for foreign, revoked or missing ids", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-other");
    const minted = await mint(db, "default", "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");

    expect(
      await revokeWorkspaceMcpToken(db, {
        workspaceId: "ws-other",
        id: minted.token.id,
        revokedBy: "bob",
        now: LATER,
      }),
    ).toEqual({ kind: "not_found" });
    expect(tokenRows(db)[0]!.revoked_at).toBeNull();

    const revoked = await revokeWorkspaceMcpToken(db, {
      workspaceId: "default",
      id: minted.token.id,
      revokedBy: "bob",
      now: LATER,
    });
    expect(revoked.kind).toBe("ok");
    if (revoked.kind !== "ok") throw new Error("expected ok");
    expect(revoked.token).toMatchObject({
      id: minted.token.id,
      label: "primary",
      fingerprint: minted.token.fingerprint,
      scopesJson: '["mcp:read"]',
      createdBy: "alice",
      createdAt: NOW,
      revokedAt: LATER,
      revokedBy: "bob",
    });
    expect(Object.keys(revoked.token).sort()).toEqual(METADATA_KEYS);

    const again = await revokeWorkspaceMcpToken(db, {
      workspaceId: "default",
      id: minted.token.id,
      revokedBy: "carol",
      now: "2026-12-22T10:05:00.000Z",
    });
    expect(again).toEqual({ kind: "not_found" });
    expect(
      await revokeWorkspaceMcpToken(db, {
        workspaceId: "default",
        id: "missing",
        revokedBy: "carol",
        now: LATER,
      }),
    ).toEqual({ kind: "not_found" });

    const row = tokenRows(db)[0]!;
    expect(row.revoked_at).toBe(LATER);
    expect(row.revoked_by).toBe("bob");
  });

  test("retiring the workspace revokes active tokens, while the official workspace is refused", async () => {
    const db = createMigratedTestD1();
    const minted = await mint(db, "default", "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");

    db.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('platform.official_workspace_id', 'default', ?)",
      )
      .run(NOW);
    expect(await deleteWorkspace(db, "default", LATER, "self-hosted")).toBe("official_workspace");
    expect(tokenRows(db)[0]!.revoked_at).toBeNull();

    db.raw.prepare("DELETE FROM review_runtime_settings WHERE key = 'platform.official_workspace_id'").run();
    expect(await deleteWorkspace(db, "default", LATER, "self-hosted")).toBe("deleted");
    const row = tokenRows(db)[0]!;
    expect(row.revoked_at).toBe(LATER);
    expect(row.revoked_by).toBe("system:workspace-retired");
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM workspace_mcp_tokens WHERE workspace_id = 'default' AND revoked_at IS NULL").get(),
    ).toEqual({ n: 0 });
  });
});

describe("workspace MCP token authentication", () => {
  test("authenticates by hash, active state, row-bound decrypt and returns token metadata", async () => {
    const db = createMigratedTestD1();
    const minted = await mint(db, "default", "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");

    const auth = await authenticateWorkspaceMcpToken(db, {
      token: minted.secret,
      masterKey: MASTER_KEY,
      now: NOW,
    });
    expect(auth.kind).toBe("ok");
    if (auth.kind !== "ok") throw new Error("expected ok");
    expect(auth.tokenId).toBe(minted.token.id);
    expect(auth.workspaceId).toBe("default");
    expect(auth.scopes).toEqual(["mcp:read"]);
    expect(auth.lastUsedAt).toBe(NOW);
    expect(Object.keys(auth).sort()).toEqual(["kind", "lastUsedAt", "scopes", "tokenId", "workspaceId"]);
  });

  test("rejects unknown tokens, wrong master key, tampered ciphertext, copied ciphertext and bad scopes", async () => {
    const db = createMigratedTestD1();
    const first = await mint(db, "default", "first", NOW);
    const second = await mint(db, "default", "second", LATER);
    if (first.kind !== "ok" || second.kind !== "ok") throw new Error("expected ok");

    expect(
      await authenticateWorkspaceMcpToken(db, {
        token: `msm_${"A".repeat(43)}`,
        masterKey: MASTER_KEY,
        now: NOW,
      }),
    ).toEqual({ kind: "invalid" });
    expect(
      await authenticateWorkspaceMcpToken(db, {
        token: "not-even-prefixed",
        masterKey: MASTER_KEY,
        now: NOW,
      }),
    ).toEqual({ kind: "invalid" });
    expect(
      await authenticateWorkspaceMcpToken(db, {
        token: first.secret,
        masterKey: OTHER_MASTER_KEY,
        now: NOW,
      }),
    ).toEqual({ kind: "invalid" });

    // Row-bound AAD: copying first's ciphertext onto second's row fails decrypt.
    const secondRow = tokenRows(db).find((row) => row.id === second.token.id)!;
    db.raw
      .prepare("UPDATE workspace_mcp_tokens SET secret_enc = ? WHERE id = ?")
      .run(tamperEnvelope(secondRow.secret_enc), second.token.id);
    expect(
      await authenticateWorkspaceMcpToken(db, {
        token: second.secret,
        masterKey: MASTER_KEY,
        now: NOW,
      }),
    ).toEqual({ kind: "invalid" });

    const copied = createMigratedTestD1();
    const a = await mint(copied, "default", "a", NOW);
    const b = await mint(copied, "default", "b", LATER);
    if (a.kind !== "ok" || b.kind !== "ok") throw new Error("expected ok");
    const aRow = tokenRows(copied).find((row) => row.id === a.token.id)!;
    copied.raw
      .prepare("UPDATE workspace_mcp_tokens SET secret_enc = ? WHERE id = ?")
      .run(aRow.secret_enc, b.token.id);
    expect(
      await authenticateWorkspaceMcpToken(copied, {
        token: b.secret,
        masterKey: MASTER_KEY,
        now: NOW,
      }),
    ).toEqual({ kind: "invalid" });
    expect(
      await authenticateWorkspaceMcpToken(copied, {
        token: a.secret,
        masterKey: MASTER_KEY,
        now: NOW,
      }).then((outcome) => outcome.kind),
    ).toBe("ok");

    const badScopes = createMigratedTestD1();
    const scoped = await mint(badScopes, "default", "scoped", NOW);
    if (scoped.kind !== "ok") throw new Error("expected ok");
    badScopes.raw
      .prepare("UPDATE workspace_mcp_tokens SET scopes_json = ? WHERE id = ?")
      .run('["write"]', scoped.token.id);
    expect(
      await authenticateWorkspaceMcpToken(badScopes, {
        token: scoped.secret,
        masterKey: MASTER_KEY,
        now: NOW,
      }),
    ).toEqual({ kind: "invalid" });
    badScopes.raw
      .prepare("UPDATE workspace_mcp_tokens SET scopes_json = ? WHERE id = ?")
      .run("not json", scoped.token.id);
    expect(
      await authenticateWorkspaceMcpToken(badScopes, {
        token: scoped.secret,
        masterKey: MASTER_KEY,
        now: NOW,
      }),
    ).toEqual({ kind: "invalid" });
  });

  test("fails closed as unconfigured when the master key is missing or malformed", async () => {
    const db = createMigratedTestD1();
    const minted = await mint(db, "default", "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");

    expect(
      await authenticateWorkspaceMcpToken(db, { token: minted.secret, now: NOW }),
    ).toEqual({ kind: "unconfigured" });
    expect(
      await authenticateWorkspaceMcpToken(db, { token: minted.secret, masterKey: "", now: NOW }),
    ).toEqual({ kind: "unconfigured" });
    expect(
      await authenticateWorkspaceMcpToken(db, {
        token: minted.secret,
        masterKey: "not-base64!!!",
        now: NOW,
      }),
    ).toEqual({ kind: "unconfigured" });
  });

  test("revocation immediately invalidates authentication", async () => {
    const db = createMigratedTestD1();
    const minted = await mint(db, "default", "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");
    await revokeWorkspaceMcpToken(db, {
      workspaceId: "default",
      id: minted.token.id,
      revokedBy: "bob",
      now: LATER,
    });
    expect(
      await authenticateWorkspaceMcpToken(db, {
        token: minted.secret,
        masterKey: MASTER_KEY,
        now: LATER,
      }),
    ).toEqual({ kind: "invalid" });
  });

  test("rejects tokens whose workspace is soft-deleted", async () => {
    const db = createMigratedTestD1();
    const minted = await mint(db, "default", "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");
    db.raw.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = ?").run(LATER, "default");
    expect(
      await authenticateWorkspaceMcpToken(db, {
        token: minted.secret,
        masterKey: MASTER_KEY,
        now: LATER,
      }),
    ).toEqual({ kind: "invalid" });
  });

  test("updates last_used_at on first auth and throttles rewrites within 60 seconds", async () => {
    const db = createMigratedTestD1();
    const minted = await mint(db, "default", "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");

    const firstAt = "2026-12-22T10:00:10.000Z";
    const firstAuth = await authenticateWorkspaceMcpToken(db, {
      token: minted.secret,
      masterKey: MASTER_KEY,
      now: firstAt,
    });
    expect(firstAuth.kind).toBe("ok");
    if (firstAuth.kind !== "ok") throw new Error("expected ok");
    expect(firstAuth.lastUsedAt).toBe(firstAt);
    expect(tokenRows(db)[0]!.last_used_at).toBe(firstAt);

    const withinWindow = "2026-12-22T10:00:40.000Z";
    const throttled = await authenticateWorkspaceMcpToken(db, {
      token: minted.secret,
      masterKey: MASTER_KEY,
      now: withinWindow,
    });
    expect(throttled.kind).toBe("ok");
    if (throttled.kind !== "ok") throw new Error("expected ok");
    expect(throttled.lastUsedAt).toBe(firstAt);
    expect(tokenRows(db)[0]!.last_used_at).toBe(firstAt);

    const afterWindow = "2026-12-22T10:01:10.000Z";
    const refreshed = await authenticateWorkspaceMcpToken(db, {
      token: minted.secret,
      masterKey: MASTER_KEY,
      now: afterWindow,
    });
    expect(refreshed.kind).toBe("ok");
    if (refreshed.kind !== "ok") throw new Error("expected ok");
    expect(refreshed.lastUsedAt).toBe(afterWindow);
    expect(tokenRows(db)[0]!.last_used_at).toBe(afterWindow);
  });

  test("still authenticates when the best-effort last_used_at write fails", async () => {
    const db = createMigratedTestD1();
    const minted = await mint(db, "default", "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");

    const failingDb: D1Like = {
      prepare(query: string): D1StatementLike {
        const statement = db.prepare(query);
        if (!/^\s*UPDATE\b/i.test(query)) return statement;
        const failing: D1StatementLike = {
          bind: () => failing,
          first: () => statement.first(),
          all: () => statement.all(),
          run: () => Promise.reject(new Error("write unavailable")),
        };
        return failing;
      },
      batch: (statements) => db.batch(statements),
    };

    const auth = await authenticateWorkspaceMcpToken(failingDb, {
      token: minted.secret,
      masterKey: MASTER_KEY,
      now: LATER,
    });
    expect(auth.kind).toBe("ok");
    if (auth.kind !== "ok") throw new Error("expected ok");
    expect(auth.tokenId).toBe(minted.token.id);
    expect(auth.lastUsedAt).toBe(LATER);
    expect(tokenRows(db)[0]!.last_used_at).toBeNull();
  });
});

describe("workspace MCP token last_used_at touching", () => {
  test("touchLastUsed: false returns the stored lastUsedAt and leaves the row untouched", async () => {
    const db = createMigratedTestD1();
    const minted = await mint(db, "default", "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");

    const first = await authenticateWorkspaceMcpToken(db, {
      token: minted.secret,
      masterKey: MASTER_KEY,
      now: LATER,
      touchLastUsed: false,
    });
    expect(first.kind).toBe("ok");
    if (first.kind !== "ok") throw new Error("expected ok");
    expect(first.lastUsedAt).toBeNull();
    expect(tokenRows(db)[0]!.last_used_at).toBeNull();

    db.raw
      .prepare("UPDATE workspace_mcp_tokens SET last_used_at = ? WHERE id = ?")
      .run(NOW, minted.token.id);
    const staleAt = "2026-12-22T11:00:00.000Z";
    const second = await authenticateWorkspaceMcpToken(db, {
      token: minted.secret,
      masterKey: MASTER_KEY,
      now: staleAt,
      touchLastUsed: false,
    });
    expect(second.kind).toBe("ok");
    if (second.kind !== "ok") throw new Error("expected ok");
    expect(second.lastUsedAt).toBe(NOW);
    expect(tokenRows(db)[0]!.last_used_at).toBe(NOW);
  });

  test("touchWorkspaceMcpTokenLastUsed updates when unset or stale and throttles within 60 seconds", async () => {
    const db = createMigratedTestD1();
    const minted = await mint(db, "default", "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");

    const firstAt = "2026-12-22T10:00:10.000Z";
    await touchWorkspaceMcpTokenLastUsed(db, {
      tokenId: minted.token.id,
      now: firstAt,
      lastUsedAt: null,
    });
    expect(tokenRows(db)[0]!.last_used_at).toBe(firstAt);

    const withinWindow = "2026-12-22T10:00:40.000Z";
    await touchWorkspaceMcpTokenLastUsed(db, {
      tokenId: minted.token.id,
      now: withinWindow,
      lastUsedAt: firstAt,
    });
    expect(tokenRows(db)[0]!.last_used_at).toBe(firstAt);

    const afterWindow = "2026-12-22T10:01:10.000Z";
    await touchWorkspaceMcpTokenLastUsed(db, {
      tokenId: minted.token.id,
      now: afterWindow,
      lastUsedAt: firstAt,
    });
    expect(tokenRows(db)[0]!.last_used_at).toBe(afterWindow);
  });

  test("touchWorkspaceMcpTokenLastUsed swallows a failing DB write", async () => {
    const db = createMigratedTestD1();
    const minted = await mint(db, "default", "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");

    const failingDb: D1Like = {
      prepare(): D1StatementLike {
        const failing: D1StatementLike = {
          bind: () => failing,
          first: () => Promise.reject(new Error("read unavailable")),
          all: () => Promise.reject(new Error("read unavailable")),
          run: () => Promise.reject(new Error("write unavailable")),
        };
        return failing;
      },
      batch: () => Promise.reject(new Error("batch unavailable")),
    };

    await expect(
      touchWorkspaceMcpTokenLastUsed(failingDb, {
        tokenId: minted.token.id,
        now: LATER,
        lastUsedAt: null,
      }),
    ).resolves.toBeUndefined();
    expect(tokenRows(db)[0]!.last_used_at).toBeNull();
  });
});

test("store exports the workspace token caps", () => {
  expect(workspaceTokenStore.MAX_ACTIVE_MCP_TOKENS_PER_WORKSPACE).toBe(10);
  expect(workspaceTokenStore.WORKSPACE_MCP_TOKEN_LIST_LIMIT).toBe(100);
});
