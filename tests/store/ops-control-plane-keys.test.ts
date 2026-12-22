import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createSecretbox, SecretboxKeyError } from "../../src/dashboard/secretbox";
import * as opsKeyStore from "../../src/store/ops-control-plane-keys";
import {
  MAX_ACTIVE_OPS_KEYS,
  listOpsControlPlaneKeys,
  loadActiveOpsControlPlaneSecrets,
  mintOpsControlPlaneKey,
  revokeOpsControlPlaneKey,
} from "../../src/store/ops-control-plane-keys";
import type { D1Like } from "../../src/store/types";
import { createMigratedTestD1, type TestD1 } from "./helpers";

const MASTER_KEY = btoa("0123456789abcdef0123456789abcdef");
const OTHER_MASTER_KEY = btoa("fedcba9876543210fedcba9876543210");
const NOW = "2026-12-22T10:00:00.000Z";
const LATER = "2026-12-22T10:01:00.000Z";
const AAD_PREFIX = "ops_control_plane_keys.secret_enc:";
const SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const METADATA_KEYS = [
  "createdAt",
  "createdBy",
  "fingerprint",
  "id",
  "label",
  "revokedAt",
  "revokedBy",
];

type KeyRow = {
  id: string;
  label: string;
  secret_enc: string;
  fingerprint: string;
  created_by: string;
  created_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
};

type AuditRow = {
  actor_login: string;
  action: string;
  target_type: string;
  target_id: string;
  detail_json: string | null;
  created_at: string;
};

function expectedFingerprint(secret: string): string {
  return `sha256:${createHash("sha256").update(secret).digest("hex").slice(0, 12)}`;
}

function decodeBase64url(value: string): Uint8Array {
  const b64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function mint(
  db: TestD1,
  label: string,
  now: string,
  createdBy = "alice",
  masterKey: string | undefined = MASTER_KEY,
) {
  return mintOpsControlPlaneKey(db, { label, createdBy, now, masterKey });
}

function keyRows(db: TestD1): KeyRow[] {
  return db.raw
    .query(
      `SELECT id, label, secret_enc, fingerprint, created_by, created_at, revoked_at, revoked_by
         FROM ops_control_plane_keys ORDER BY rowid`,
    )
    .all() as KeyRow[];
}

function auditRows(db: TestD1): AuditRow[] {
  return db.raw
    .query(
      `SELECT actor_login, action, target_type, target_id, detail_json, created_at
         FROM platform_audit_events ORDER BY rowid`,
    )
    .all() as AuditRow[];
}

describe("migrations/0173_ops_control_plane_keys.sql", () => {
  test("creates the metadata table and active-created index", () => {
    const db = createMigratedTestD1();
    const columns = db.raw
      .query("PRAGMA table_info(ops_control_plane_keys)")
      .all() as Array<{ name: string; notnull: number }>;
    expect(columns.map((column) => column.name)).toEqual([
      "id",
      "label",
      "secret_enc",
      "fingerprint",
      "created_by",
      "created_at",
      "revoked_at",
      "revoked_by",
    ]);
    const index = db.raw
      .query(
        `SELECT name FROM sqlite_master
          WHERE type = 'index' AND tbl_name = 'ops_control_plane_keys'
            AND name = 'ops_control_plane_keys_active'`,
      )
      .get();
    expect(index).not.toBeNull();
    const indexColumns = (
      db.raw.query("PRAGMA index_info(ops_control_plane_keys_active)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    expect(indexColumns).toEqual(["revoked_at", "created_at"]);
  });
});

describe("ops control plane key mint", () => {
  test("trims labels and accepts 1..64 characters", async () => {
    const db = createMigratedTestD1();
    const trimmed = await mint(db, "  primary key  ", NOW);
    expect(trimmed.kind).toBe("ok");
    if (trimmed.kind !== "ok") throw new Error("expected ok");
    expect(trimmed.key.label).toBe("primary key");
    expect(trimmed.key.createdBy).toBe("alice");
    expect(trimmed.key.createdAt).toBe(NOW);
    expect(trimmed.key.revokedAt).toBeNull();
    expect(trimmed.key.revokedBy).toBeNull();

    const edge = await mint(db, "x".repeat(64), LATER);
    expect(edge.kind).toBe("ok");
  });

  test("rejects empty, whitespace-only and overlong labels without writing", async () => {
    const db = createMigratedTestD1();
    for (const label of ["", "   ", "x".repeat(65)]) {
      await expect(mint(db, label, NOW)).rejects.toThrow(/label/);
    }
    expect(keyRows(db)).toHaveLength(0);
    expect(auditRows(db)).toHaveLength(0);
  });

  test("mints a 43-character base64url secret, fingerprint and row-bound ciphertext at rest", async () => {
    const db = createMigratedTestD1();
    const outcome = await mint(db, "primary", NOW);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("expected ok");
    const { key, secret } = outcome;
    expect(secret).toMatch(SECRET_SHAPE);
    expect(decodeBase64url(secret)).toHaveLength(32);
    expect(key.fingerprint).toBe(expectedFingerprint(secret));
    expect(key.fingerprint).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(Object.keys(key).sort()).toEqual(METADATA_KEYS);
    expect("secretEnc" in key).toBe(false);

    const rows = keyRows(db);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.label).toBe("primary");
    expect(row.fingerprint).toBe(key.fingerprint);
    expect(row.secret_enc.startsWith("v1.primary.")).toBe(true);
    expect(row.secret_enc).not.toContain(secret);
    expect(JSON.stringify(row)).not.toContain(secret);

    const box = createSecretbox(MASTER_KEY);
    const aad = `${AAD_PREFIX}${key.id}`;
    expect(await box.decryptSecret(row.secret_enc, aad)).toBe(secret);
    await expect(box.decryptSecret(row.secret_enc, `${AAD_PREFIX}${crypto.randomUUID()}`)).rejects.toThrow(
      /AAD mismatch/,
    );
  });

  test("fails closed without writing when the master key is unavailable", async () => {
    const db = createMigratedTestD1();
    await expect(mint(db, "primary", NOW, "alice", "")).rejects.toBeInstanceOf(SecretboxKeyError);
    await expect(mint(db, "primary", NOW, "alice", "not-base64!!!")).rejects.toBeInstanceOf(SecretboxKeyError);
    expect(keyRows(db)).toHaveLength(0);
    expect(auditRows(db)).toHaveLength(0);
  });

  test("caps active keys atomically at five and refuses the sixth without an audit row", async () => {
    expect(MAX_ACTIVE_OPS_KEYS).toBe(5);
    const db = createMigratedTestD1();
    for (let index = 0; index < MAX_ACTIVE_OPS_KEYS; index += 1) {
      const result = await mint(db, `key-${index}`, `2026-12-22T10:0${index}:00.000Z`);
      expect(result.kind).toBe("ok");
    }
    const refused = await mint(db, "sixth", "2026-12-22T10:10:00.000Z");
    expect(refused).toEqual({ kind: "limit_reached" });
    expect(keyRows(db)).toHaveLength(MAX_ACTIVE_OPS_KEYS);
    expect(auditRows(db)).toHaveLength(MAX_ACTIVE_OPS_KEYS);

    const active = await listOpsControlPlaneKeys(db);
    await revokeOpsControlPlaneKey(db, { id: active[0]!.id, revokedBy: "bob", now: LATER });
    expect((await mint(db, "sixth", "2026-12-22T10:10:00.000Z")).kind).toBe("ok");
  });

  test("sequential mint attempts never exceed the active cap", async () => {
    const db = createMigratedTestD1();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        mint(db, `key-${index}`, `2026-12-22T10:0${index}:00.000Z`),
      ),
    );
    expect(results.filter((result) => result.kind === "ok")).toHaveLength(MAX_ACTIVE_OPS_KEYS);
    expect(results.filter((result) => result.kind === "limit_reached")).toHaveLength(1);
    expect(keyRows(db)).toHaveLength(MAX_ACTIVE_OPS_KEYS);
    expect(auditRows(db)).toHaveLength(MAX_ACTIVE_OPS_KEYS);
  });
});

describe("ops control plane key listing", () => {
  test("lists metadata only, active first then newest, without ciphertext or plaintext", async () => {
    const db = createMigratedTestD1();
    const first = await mint(db, "first", "2026-12-22T10:00:00.000Z");
    const second = await mint(db, "second", "2026-12-22T10:01:00.000Z");
    const third = await mint(db, "third", "2026-12-22T10:02:00.000Z");
    if (first.kind !== "ok" || second.kind !== "ok" || third.kind !== "ok") {
      throw new Error("expected ok");
    }
    await revokeOpsControlPlaneKey(db, {
      id: first.key.id,
      revokedBy: "bob",
      now: "2026-12-22T10:03:00.000Z",
    });
    await revokeOpsControlPlaneKey(db, {
      id: second.key.id,
      revokedBy: "bob",
      now: "2026-12-22T10:04:00.000Z",
    });

    const list = await listOpsControlPlaneKeys(db);
    expect(list.map((item) => item.label)).toEqual(["third", "second", "first"]);
    for (const item of list) {
      expect(Object.keys(item).sort()).toEqual(METADATA_KEYS);
      expect("secretEnc" in item).toBe(false);
      expect("secret_enc" in item).toBe(false);
    }
    const serialized = JSON.stringify(list);
    for (const outcome of [first, second, third]) {
      expect(serialized).not.toContain(outcome.secret);
    }
    expect(serialized).not.toContain("v1.primary.");
  });

  test("caps listings at 100 rows, active first then newest", async () => {
    expect(opsKeyStore.OPS_KEY_LIST_LIMIT).toBe(100);
    const db = createMigratedTestD1();
    const insert = db.raw.prepare(
      `INSERT INTO ops_control_plane_keys
         (id, label, secret_enc, fingerprint, created_by, created_at, revoked_at, revoked_by)
       VALUES (?1, ?2, 'v1.primary.ciphertext', ?3, 'alice', ?4, ?5, ?6)`,
    );
    const inserted = Array.from({ length: 101 }, (_, index) => ({
      label: `key-${index}`,
      createdAt: new Date(Date.UTC(2026, 11, 22, 10, index)).toISOString(),
      revoked: index % 3 !== 0,
    }));
    for (const row of inserted) {
      insert.run(
        row.label,
        row.label,
        `sha256:${row.label.slice(4).padStart(12, "0")}`,
        row.createdAt,
        row.revoked ? "2026-12-22T12:00:00.000Z" : null,
        row.revoked ? "bob" : null,
      );
    }

    const list = await listOpsControlPlaneKeys(db);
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
    expect(list.some((item) => item.label === "key-1")).toBe(false);
  });
});

describe("ops control plane key revocation", () => {
  test("revokes once atomically, audits metadata only and is idempotent", async () => {
    const db = createMigratedTestD1();
    const minted = await mint(db, "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");

    const revoked = await revokeOpsControlPlaneKey(db, {
      id: minted.key.id,
      revokedBy: "bob",
      now: LATER,
    });
    expect(revoked.kind).toBe("ok");
    if (revoked.kind !== "ok") throw new Error("expected ok");
    expect(revoked.key).toMatchObject({
      id: minted.key.id,
      label: "primary",
      fingerprint: minted.key.fingerprint,
      createdBy: "alice",
      createdAt: NOW,
      revokedAt: LATER,
      revokedBy: "bob",
    });
    expect(Object.keys(revoked.key).sort()).toEqual(METADATA_KEYS);

    const again = await revokeOpsControlPlaneKey(db, {
      id: minted.key.id,
      revokedBy: "carol",
      now: "2026-12-22T10:05:00.000Z",
    });
    expect(again).toEqual({ kind: "not_found" });
    const missing = await revokeOpsControlPlaneKey(db, {
      id: "missing",
      revokedBy: "carol",
      now: LATER,
    });
    expect(missing).toEqual({ kind: "not_found" });

    const rows = keyRows(db);
    expect(rows[0]!.revoked_at).toBe(LATER);
    expect(rows[0]!.revoked_by).toBe("bob");

    const audits = auditRows(db);
    expect(audits).toHaveLength(2);
    expect(audits.map((audit) => audit.action)).toEqual([
      "ops_control_plane_key.create",
      "ops_control_plane_key.revoke",
    ]);
    expect(audits[0]).toMatchObject({
      actor_login: "alice",
      target_type: "ops_control_plane_key",
      target_id: minted.key.id,
      created_at: NOW,
    });
    expect(audits[1]).toMatchObject({
      actor_login: "bob",
      target_type: "ops_control_plane_key",
      target_id: minted.key.id,
      created_at: LATER,
    });
    for (const audit of audits) {
      expect(JSON.parse(audit.detail_json!)).toEqual({
        label: "primary",
        fingerprint: minted.key.fingerprint,
      });
      expect(audit.detail_json).not.toContain(minted.secret);
      expect(audit.detail_json).not.toContain("v1.primary.");
    }
    expect(JSON.stringify(audits)).not.toContain(minted.secret);
  });

  test("rolls back the key row when the audit insert fails, for mint and revoke", async () => {
    const db = createMigratedTestD1();
    db.raw.run(
      `CREATE TRIGGER fail_audit_insert BEFORE INSERT ON platform_audit_events
        BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`,
    );
    await expect(mint(db, "primary", NOW)).rejects.toThrow(/audit unavailable/);
    expect(keyRows(db)).toHaveLength(0);
    expect(auditRows(db)).toHaveLength(0);
    db.raw.run("DROP TRIGGER fail_audit_insert");

    const minted = await mint(db, "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");
    db.raw.run(
      `CREATE TRIGGER fail_revoke_audit BEFORE INSERT ON platform_audit_events
        WHEN NEW.action = 'ops_control_plane_key.revoke'
        BEGIN SELECT RAISE(ABORT, 'revoke audit failed'); END`,
    );
    await expect(
      revokeOpsControlPlaneKey(db, { id: minted.key.id, revokedBy: "bob", now: LATER }),
    ).rejects.toThrow(/revoke audit failed/);
    const row = keyRows(db)[0]!;
    expect(row.revoked_at).toBeNull();
    expect(row.revoked_by).toBeNull();
    expect(auditRows(db)).toHaveLength(1);
  });
});

describe("ops control plane active secret loading", () => {
  test("loads every active secret bound to its row id", async () => {
    const db = createMigratedTestD1();
    const first = await mint(db, "first", NOW);
    const second = await mint(db, "second", LATER);
    if (first.kind !== "ok" || second.kind !== "ok") throw new Error("expected ok");
    const loaded = await loadActiveOpsControlPlaneSecrets(db, MASTER_KEY);
    expect(loaded.kind).toBe("ok");
    if (loaded.kind !== "ok") throw new Error("expected ok");
    expect([...loaded.secrets].sort()).toEqual([first.secret, second.secret].sort());
  });

  test("maps zero active rows, revoked-only rows, missing and malformed master keys to unconfigured", async () => {
    const db = createMigratedTestD1();
    expect(await loadActiveOpsControlPlaneSecrets(db, MASTER_KEY)).toEqual({ kind: "unconfigured" });

    const minted = await mint(db, "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");
    await revokeOpsControlPlaneKey(db, { id: minted.key.id, revokedBy: "bob", now: LATER });
    expect(await loadActiveOpsControlPlaneSecrets(db, MASTER_KEY)).toEqual({ kind: "unconfigured" });

    await mint(db, "active", "2026-12-22T10:02:00.000Z");
    expect(await loadActiveOpsControlPlaneSecrets(db, undefined)).toEqual({ kind: "unconfigured" });
    expect(await loadActiveOpsControlPlaneSecrets(db, "")).toEqual({ kind: "unconfigured" });
    expect(await loadActiveOpsControlPlaneSecrets(db, "not-base64!!!")).toEqual({ kind: "unconfigured" });
    expect(await loadActiveOpsControlPlaneSecrets(db, btoa("short"))).toEqual({ kind: "unconfigured" });
  });

  test("maps copied ciphertext, tampered ciphertext, wrong key, unknown keyId, malformed envelopes and DB faults to unavailable", async () => {
    const shared = createMigratedTestD1();
    const first = await mint(shared, "first", NOW);
    const second = await mint(shared, "second", LATER);
    if (first.kind !== "ok" || second.kind !== "ok") throw new Error("expected ok");
    expect(await loadActiveOpsControlPlaneSecrets(shared, OTHER_MASTER_KEY)).toEqual({
      kind: "unavailable",
    });
    const firstRow = keyRows(shared)[0]!;
    shared.raw
      .prepare("UPDATE ops_control_plane_keys SET secret_enc = ? WHERE id = ?")
      .run(firstRow.secret_enc, second.key.id);
    expect(await loadActiveOpsControlPlaneSecrets(shared, MASTER_KEY)).toEqual({
      kind: "unavailable",
    });

    const tampered = createMigratedTestD1();
    const minted = await mint(tampered, "primary", NOW);
    if (minted.kind !== "ok") throw new Error("expected ok");
    const row = keyRows(tampered)[0]!;
    const parts = row.secret_enc.split(".");
    const binary = atob(parts[3]!);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    bytes[0] = bytes[0]! ^ 0x01;
    let flipped = "";
    for (const byte of bytes) flipped += String.fromCharCode(byte);
    parts[3] = btoa(flipped);
    tampered.raw
      .prepare("UPDATE ops_control_plane_keys SET secret_enc = ? WHERE id = ?")
      .run(parts.join("."), minted.key.id);
    expect(await loadActiveOpsControlPlaneSecrets(tampered, MASTER_KEY)).toEqual({
      kind: "unavailable",
    });

    const malformed = createMigratedTestD1();
    const corrupt = await mint(malformed, "primary", NOW);
    if (corrupt.kind !== "ok") throw new Error("expected ok");
    malformed.raw
      .prepare("UPDATE ops_control_plane_keys SET secret_enc = 'garbage' WHERE id = ?")
      .run(corrupt.key.id);
    expect(await loadActiveOpsControlPlaneSecrets(malformed, MASTER_KEY)).toEqual({
      kind: "unavailable",
    });

    const unknownKey = createMigratedTestD1();
    const active = await mint(unknownKey, "primary", NOW);
    if (active.kind !== "ok") throw new Error("expected ok");
    const activeRow = keyRows(unknownKey)[0]!;
    const segments = activeRow.secret_enc.split(".");
    segments[1] = "secondary";
    unknownKey.raw
      .prepare("UPDATE ops_control_plane_keys SET secret_enc = ? WHERE id = ?")
      .run(segments.join("."), active.key.id);
    expect(await loadActiveOpsControlPlaneSecrets(unknownKey, MASTER_KEY)).toEqual({
      kind: "unavailable",
    });

    const faulty = {
      prepare() {
        throw new Error("db down");
      },
      batch() {
        throw new Error("db down");
      },
    } as unknown as D1Like;
    expect(await loadActiveOpsControlPlaneSecrets(faulty, MASTER_KEY)).toEqual({
      kind: "unavailable",
    });
  });
});
