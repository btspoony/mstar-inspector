import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { D1_BOOKMARK_COOKIE } from "../../src/store/d1-session";
import { createMigratedTestD1, withSessionSpy, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "ops", "keys", "session", "secret", "32-bytes!"].join("-");
const MASTER_KEY = btoa("0123456789abcdef0123456789abcdef");
const OPERATOR = "Support-Bot";
const MEMBER = "regular-member";
const STAMP = "2026-10-01T00:00:00.000Z";
const SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = "private, no-store";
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

type KeyBody = {
  id: string;
  label: string;
  fingerprint: string;
  createdBy: string;
  createdAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
};

function insertUser(db: TestD1, login: string): void {
  db.raw
    .prepare("INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)")
    .run(crypto.randomUUID(), login, STAMP);
}

function fixture(): TestD1 {
  const db = createMigratedTestD1();
  insertUser(db, OPERATOR);
  insertUser(db, MEMBER);
  return db;
}

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: MASTER_KEY,
    PLATFORM_OPERATORS: OPERATOR.toLowerCase(),
    DB: db,
    ...overrides,
  } as unknown as Env;
}

async function api(
  db: TestD1,
  init: {
    method: "GET" | "POST" | "DELETE";
    path: string;
    body?: string;
    login?: string | null;
    headers?: Record<string, string>;
    env?: Partial<Env>;
  },
): Promise<Response> {
  const login = init.login === undefined ? OPERATOR : init.login;
  const headers: Record<string, string> = { ...init.headers };
  if (login !== null) {
    headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  }
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(
    new Request(`https://worker.local/_internal_admin${init.path}`, {
      method: init.method,
      headers,
      body: init.body,
    }),
    envFor(db, init.env),
  );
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

async function createKey(
  db: TestD1,
  label = "primary",
): Promise<{ id: string; secret: string; key: KeyBody }> {
  const res = await api(db, {
    method: "POST",
    path: "/api/ops-keys",
    body: JSON.stringify({ label }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; secret: string; key: KeyBody };
}

function expectNoStore(res: Response, label: string): void {
  expect(res.headers.get("cache-control"), label).toBe(NO_STORE);
}

describe("POST /_internal_admin/api/ops-keys", () => {
  test("returns plaintext once and keeps stored rows, list reads and audit metadata-only", async () => {
    const db = fixture();
    const res = await api(db, {
      method: "POST",
      path: "/api/ops-keys",
      body: JSON.stringify({ label: "  primary  " }),
    });
    expect(res.status).toBe(201);
    expectNoStore(res, "POST success");

    const text = await res.text();
    const body = JSON.parse(text) as { key: KeyBody; secret: string };
    const { key, secret } = body;
    expect(secret).toMatch(SECRET_SHAPE);
    expect(text.split(secret).length - 1).toBe(1);
    expect(key.id).toMatch(UUID_SHAPE);
    expect(key.label).toBe("primary");
    expect(key.createdBy).toBe(OPERATOR);
    expect(Number.isNaN(Date.parse(key.createdAt))).toBe(false);
    expect(key.fingerprint).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(key.revokedAt).toBeNull();
    expect(key.revokedBy).toBeNull();
    expect(Object.keys(key).sort()).toEqual(METADATA_KEYS);

    const rows = keyRows(db);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.id).toBe(key.id);
    expect(row.label).toBe("primary");
    expect(row.secret_enc.startsWith("v1.primary.")).toBe(true);
    expect(row.secret_enc).not.toContain(secret);
    expect(text).not.toContain(row.secret_enc);

    const audits = auditRows(db);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_login: OPERATOR,
      action: "ops_control_plane_key.create",
      target_type: "ops_control_plane_key",
      target_id: key.id,
    });
    expect(JSON.parse(audits[0]!.detail_json!)).toEqual({
      label: "primary",
      fingerprint: key.fingerprint,
    });
    const auditText = JSON.stringify(audits);
    expect(auditText).not.toContain(secret);
    expect(auditText).not.toContain(row.secret_enc);
    expect(auditText).not.toContain("secret_enc");

    const list = await api(db, { method: "GET", path: "/api/ops-keys" });
    expect(list.status).toBe(200);
    expectNoStore(list, "GET success");
    const listText = await list.text();
    expect(listText).not.toContain(secret);
    expect(listText).not.toContain(row.secret_enc);
    expect(listText).not.toContain("secret_enc");
    expect(listText).not.toContain("secretEnc");
    const listed = JSON.parse(listText) as { keys: KeyBody[] };
    expect(listed.keys).toEqual([key]);
    expect(Object.keys(listed.keys[0]!).sort()).toEqual(METADATA_KEYS);
    expect(auditRows(db)).toHaveLength(1);
  });

  test("rejects malformed bodies and invalid labels with 400 and no writes", async () => {
    const db = fixture();
    const bodies = [
      "{not json",
      "null",
      JSON.stringify({}),
      JSON.stringify({ label: 42 }),
      JSON.stringify({ label: "" }),
      JSON.stringify({ label: "   " }),
      JSON.stringify({ label: "x".repeat(65) }),
    ];
    for (const body of bodies) {
      const res = await api(db, { method: "POST", path: "/api/ops-keys", body });
      expect(res.status, body).toBe(400);
      expectNoStore(res, body);
      const parsed = (await res.json()) as { error?: unknown };
      expect(typeof parsed.error, body).toBe("string");
    }
    expect(keyRows(db)).toHaveLength(0);
    expect(auditRows(db)).toHaveLength(0);

    const edge = await api(db, {
      method: "POST",
      path: "/api/ops-keys",
      body: JSON.stringify({ label: "x".repeat(64) }),
    });
    expect(edge.status).toBe(201);
    const { key } = (await edge.json()) as { key: KeyBody };
    expect(key.label).toHaveLength(64);
  });

  test("refuses the sixth active key with 409 ops_key_limit_reached and writes nothing extra", async () => {
    const db = fixture();
    for (let index = 0; index < 5; index += 1) {
      await createKey(db, `key-${index}`);
    }
    const auditsBefore = auditRows(db).length;
    const res = await api(db, {
      method: "POST",
      path: "/api/ops-keys",
      body: JSON.stringify({ label: "sixth" }),
    });
    expect(res.status).toBe(409);
    expectNoStore(res, "POST limit");
    expect(await res.json()).toEqual({ error: "ops_key_limit_reached" });
    expect(keyRows(db)).toHaveLength(5);
    expect(auditRows(db)).toHaveLength(auditsBefore);
  });

  test("fails closed without writing when the master key is missing or malformed", async () => {
    for (const masterKey of [undefined, "", "not-base64!!!"]) {
      const db = fixture();
      const res = await api(db, {
        method: "POST",
        path: "/api/ops-keys",
        body: JSON.stringify({ label: "primary" }),
        env: { DASHBOARD_ENCRYPTION_KEY: masterKey },
      });
      expect(res.status, String(masterKey)).toBe(503);
      expectNoStore(res, String(masterKey));
      expect(await res.json()).toEqual({ error: "ops_control_plane_unconfigured" });
      expect(keyRows(db)).toHaveLength(0);
      expect(auditRows(db)).toHaveLength(0);
    }
  });

  test("rolls the key row back when the audit insert fails", async () => {
    const db = fixture();
    db.raw.run(
      `CREATE TRIGGER fail_ops_create_audit BEFORE INSERT ON platform_audit_events
        BEGIN SELECT RAISE(ABORT, 'ops audit unavailable'); END`,
    );
    const res = await api(db, {
      method: "POST",
      path: "/api/ops-keys",
      body: JSON.stringify({ label: "primary" }),
    });
    expect(res.status).toBe(500);
    expectNoStore(res, "POST audit failure");
    expect(await res.json()).toMatchObject({ error: "internal_error" });
    expect(keyRows(db)).toHaveLength(0);
    expect(auditRows(db)).toHaveLength(0);

    db.raw.run("DROP TRIGGER fail_ops_create_audit");
    expect((await createKey(db)).key.label).toBe("primary");
  });
});

describe("GET /_internal_admin/api/ops-keys", () => {
  test("lists active keys before revoked keys, newest first, metadata only", async () => {
    const db = fixture();
    const first = await createKey(db, "first");
    const second = await createKey(db, "second");
    const third = await createKey(db, "third");
    const revoked = await api(db, { method: "DELETE", path: `/api/ops-keys/${first.key.id}` });
    expect(revoked.status).toBe(200);

    const res = await api(db, { method: "GET", path: "/api/ops-keys" });
    expect(res.status).toBe(200);
    expectNoStore(res, "GET ordering");
    const text = await res.text();
    const { keys } = JSON.parse(text) as { keys: KeyBody[] };
    expect(keys.map((key) => key.label)).toEqual(["third", "second", "first"]);
    expect(keys[0]!.revokedAt).toBeNull();
    expect(keys[2]!.revokedAt).not.toBeNull();
    for (const key of keys) {
      expect(Object.keys(key).sort()).toEqual(METADATA_KEYS);
    }
    const stored = keyRows(db);
    for (const item of [first, second, third]) {
      expect(text).not.toContain(item.secret);
    }
    for (const row of stored) {
      expect(text).not.toContain(row.secret_enc);
    }
    expect(text).not.toContain("secret_enc");
    expect(text).not.toContain("secretEnc");
  });
});

describe("DELETE /_internal_admin/api/ops-keys/:id", () => {
  test("revokes once with metadata-only audit and a second delete changes nothing", async () => {
    const db = fixture();
    const created = await createKey(db);
    const res = await api(db, { method: "DELETE", path: `/api/ops-keys/${created.key.id}` });
    expect(res.status).toBe(200);
    expectNoStore(res, "DELETE success");
    const revoked = (await res.json()) as { ok: boolean; id: string; revokedAt: string };
    expect(revoked.ok).toBe(true);
    expect(revoked.id).toBe(created.key.id);
    expect(Number.isNaN(Date.parse(revoked.revokedAt))).toBe(false);

    const rows = keyRows(db);
    expect(rows[0]!.revoked_at).toBe(revoked.revokedAt);
    expect(rows[0]!.revoked_by).toBe(OPERATOR);

    const audits = auditRows(db);
    expect(audits.map((row) => row.action)).toEqual([
      "ops_control_plane_key.create",
      "ops_control_plane_key.revoke",
    ]);
    expect(audits[1]).toMatchObject({
      actor_login: OPERATOR,
      target_type: "ops_control_plane_key",
      target_id: created.key.id,
      created_at: revoked.revokedAt,
    });
    expect(JSON.parse(audits[1]!.detail_json!)).toEqual({
      label: created.key.label,
      fingerprint: created.key.fingerprint,
    });
    const auditText = JSON.stringify(audits);
    expect(auditText).not.toContain(created.secret);
    expect(auditText).not.toContain(rows[0]!.secret_enc);
    expect(auditText).not.toContain("secret_enc");

    const again = await api(db, { method: "DELETE", path: `/api/ops-keys/${created.key.id}` });
    expect(again.status).toBe(404);
    expectNoStore(again, "DELETE idempotent");
    expect(await again.json()).toMatchObject({ error: expect.any(String) });
    expect(keyRows(db)[0]!.revoked_at).toBe(revoked.revokedAt);
    expect(auditRows(db)).toHaveLength(2);
  });

  test("validates the id and answers 404 for an unknown key without writing", async () => {
    const db = fixture();
    const created = await createKey(db);
    for (const id of ["not-a-uuid", "123", "00000000-0000-4000-8000"]) {
      const res = await api(db, { method: "DELETE", path: `/api/ops-keys/${id}` });
      expect(res.status, id).toBe(400);
      expectNoStore(res, id);
      expect(await res.json()).toMatchObject({ error: expect.any(String) });
    }
    expect(created.key.id).toMatch(UUID_SHAPE);
    const missingId = crypto.randomUUID();
    const missing = await api(db, { method: "DELETE", path: `/api/ops-keys/${missingId}` });
    expect(missing.status).toBe(404);
    expectNoStore(missing, "DELETE unknown");
    expect(await missing.json()).toMatchObject({ error: expect.any(String) });

    expect(keyRows(db)[0]!.revoked_at).toBeNull();
    expect(auditRows(db)).toHaveLength(1);
  });

  test("rolls the audit row and revocation back when either batch statement fails", async () => {
    const db = fixture();
    const created = await createKey(db);
    db.raw.run(
      `CREATE TRIGGER fail_ops_revoke_audit BEFORE INSERT ON platform_audit_events
        BEGIN SELECT RAISE(ABORT, 'revoke audit refused'); END`,
    );
    const auditFailure = await api(db, {
      method: "DELETE",
      path: `/api/ops-keys/${created.key.id}`,
    });
    expect(auditFailure.status).toBe(500);
    expectNoStore(auditFailure, "DELETE audit failure");
    expect(await auditFailure.json()).toMatchObject({ error: "internal_error" });
    expect(keyRows(db)[0]!.revoked_at).toBeNull();
    expect(keyRows(db)[0]!.revoked_by).toBeNull();
    expect(auditRows(db)).toHaveLength(1);

    db.raw.run("DROP TRIGGER fail_ops_revoke_audit");
    db.raw.run(
      `CREATE TRIGGER fail_ops_revoke_update BEFORE UPDATE ON ops_control_plane_keys
        BEGIN SELECT RAISE(ABORT, 'revoke update refused'); END`,
    );
    const updateFailure = await api(db, {
      method: "DELETE",
      path: `/api/ops-keys/${created.key.id}`,
    });
    expect(updateFailure.status).toBe(500);
    expectNoStore(updateFailure, "DELETE update failure");
    expect(keyRows(db)[0]!.revoked_at).toBeNull();
    expect(keyRows(db)[0]!.revoked_by).toBeNull();
    expect(auditRows(db)).toHaveLength(1);
  });
});

describe("the ops-key routes stay behind the existing admin gates", () => {
  test("anonymous and non-operator callers get 404 on every verb and write nothing", async () => {
    const db = fixture();
    const created = await createKey(db);
    const unknown = await worker.fetch(new Request("https://worker.local/not-a-route"), envFor(db));
    const unknownText = await unknown.text();
    for (const login of [null, MEMBER]) {
      for (const request of [
        { method: "GET" as const, path: "/api/ops-keys" },
        { method: "POST" as const, path: "/api/ops-keys", body: JSON.stringify({ label: "intruder" }) },
        { method: "DELETE" as const, path: `/api/ops-keys/${created.key.id}` },
      ]) {
        const res = await api(db, { ...request, login });
        expect(res.status, `${String(login)} ${request.method}`).toBe(404);
        expectNoStore(res, `${String(login)} ${request.method}`);
        expect(await res.text(), `${String(login)} ${request.method}`).toBe(unknownText);
      }
    }
    expect(keyRows(db)).toHaveLength(1);
    expect(keyRows(db)[0]!.revoked_at).toBeNull();
    expect(auditRows(db)).toHaveLength(1);
  });

  test("cross-site mutations answer 403 cross_origin_request and write nothing", async () => {
    const db = fixture();
    const created = await createKey(db);
    const crossSiteHeaders: Array<Record<string, string>> = [
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
      { Origin: "https://evil.example" },
    ];
    for (const method of ["POST", "DELETE"] as const) {
      for (const headers of crossSiteHeaders) {
        const res = await api(db, {
          method,
          path: method === "POST" ? "/api/ops-keys" : `/api/ops-keys/${created.key.id}`,
          body: method === "POST" ? JSON.stringify({ label: "cross-site" }) : undefined,
          headers,
        });
        expect(res.status, `${method} ${JSON.stringify(headers)}`).toBe(403);
        expectNoStore(res, `${method} ${JSON.stringify(headers)}`);
        expect(await res.json()).toEqual({ error: "cross_origin_request" });
      }
    }
    expect(keyRows(db)).toHaveLength(1);
    expect(keyRows(db)[0]!.revoked_at).toBeNull();
    expect(auditRows(db)).toHaveLength(1);
  });

  test("same-origin POST passes the guard, while GET stays readable cross-site", async () => {
    const db = fixture();
    const res = await api(db, {
      method: "POST",
      path: "/api/ops-keys",
      body: JSON.stringify({ label: "same-origin" }),
      headers: { "Sec-Fetch-Site": "same-origin", Origin: "https://worker.local" },
    });
    expect(res.status).toBe(201);

    const read = await api(db, {
      method: "GET",
      path: "/api/ops-keys",
      headers: { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example" },
    });
    expect(read.status).toBe(200);
    expectNoStore(read, "cross-site GET");
  });

  test("mutations run on the primary D1 session and propagate its bookmark", async () => {
    const base = fixture();
    const seen: string[] = [];
    const { db, constraints } = withSessionSpy(base, "bm-ops-1", {
      sessionPrepare: (query) => {
        seen.push(query);
        return base.prepare(query);
      },
    });
    const created = await api(db, {
      method: "POST",
      path: "/api/ops-keys",
      body: JSON.stringify({ label: "primary" }),
    });
    expect(created.status).toBe(201);
    expect(constraints).toEqual(["first-primary"]);
    expect(created.headers.getSetCookie()).toContain(
      `${D1_BOOKMARK_COOKIE}=bm-ops-1; HttpOnly; SameSite=Lax; Path=/; Max-Age=60; Secure`,
    );
    expect(seen.some((sql) => sql.includes("INSERT INTO ops_control_plane_keys"))).toBe(true);
    expect(seen.some((sql) => sql.includes("INSERT INTO platform_audit_events"))).toBe(true);

    const { key } = (await created.json()) as { key: KeyBody };
    const beforeDelete = seen.length;
    const revoked = await api(db, { method: "DELETE", path: `/api/ops-keys/${key.id}` });
    expect(revoked.status).toBe(200);
    expect(constraints).toEqual(["first-primary", "first-primary"]);
    expect(revoked.headers.getSetCookie()).toContain(
      `${D1_BOOKMARK_COOKIE}=bm-ops-1; HttpOnly; SameSite=Lax; Path=/; Max-Age=60; Secure`,
    );
    const deleteSql = seen.slice(beforeDelete);
    expect(deleteSql.some((sql) => sql.includes("FROM ops_control_plane_keys"))).toBe(true);
    expect(deleteSql.some((sql) => sql.includes("INSERT INTO platform_audit_events"))).toBe(true);
    expect(deleteSql.some((sql) => sql.includes("UPDATE ops_control_plane_keys"))).toBe(true);
  });
});
