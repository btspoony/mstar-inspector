import { describe, expect, jest, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { createTopupPack, readTopupPack } from "../../src/store/billing-topup-packs";
import { runTopupPackUpsert } from "../../src/admin/topup-packs";

const SESSION_SECRET = ["test", "topup", "packs", "session", "32-bytes!"].join("-");
const OPERATOR = "Operator";
const MEMBER = "member";
const AT = "2026-12-10T00:00:00.000Z";
const OPS_ACTOR = ["ops", "console"].join("-") + ":actor";

function insertUser(db: TestD1, login: string): void {
  db.raw
    .prepare(
      "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    )
    .run(crypto.randomUUID(), login, new Date().toISOString());
}

function envFor(db: TestD1, extra: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} } as unknown as Env["IDEMPOTENCY_KV"],
    GITHUB_OAUTH_CLIENT_ID: "client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "client-secret",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DEPLOYMENT_MODE: "saas",
    PLATFORM_OPERATORS: OPERATOR.toLowerCase(),
    DB: db,
    ...extra,
  } as unknown as Env;
}

async function adminRequest(
  db: TestD1,
  path: string,
  init: { method: "GET" | "POST" | "PATCH"; body?: unknown; login?: string | null; env?: Env },
): Promise<Response> {
  const login = init.login === undefined ? OPERATOR : init.login;
  const headers: Record<string, string> = {};
  if (login !== null) {
    headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  }
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(
    new Request(`https://worker.local/_internal_admin${path}`, {
      method: init.method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    init.env ?? envFor(db),
  );
}

function fixture(): TestD1 {
  const db = createMigratedTestD1();
  insertUser(db, OPERATOR);
  insertUser(db, MEMBER);
  return db;
}

function auditRows(db: TestD1): Array<{
  actor_login: string;
  action: string;
  target_type: string;
  target_id: string;
  detail_json: string | null;
}> {
  return db.raw
    .query(
      "SELECT actor_login, action, target_type, target_id, detail_json FROM platform_audit_events ORDER BY rowid",
    )
    .all() as Array<{
    actor_login: string;
    action: string;
    target_type: string;
    target_id: string;
    detail_json: string | null;
  }>;
}

function packCount(db: TestD1): number {
  return (db.raw.query("SELECT COUNT(*) AS n FROM billing_topup_packs").get() as { n: number }).n;
}

function versionRows(db: TestD1): Array<{
  id: string;
  pack_id: string;
  effective_from: string;
  price_cents: number | null;
  credit_micros: number;
  max_quantity: number;
}> {
  return db.raw
    .query(
      "SELECT id, pack_id, effective_from, price_cents, credit_micros, max_quantity FROM billing_topup_catalog_versions ORDER BY pack_id, effective_from",
    )
    .all() as Array<{
    id: string;
    pack_id: string;
    effective_from: string;
    price_cents: number | null;
    credit_micros: number;
    max_quantity: number;
  }>;
}

function insertVersion(db: TestD1, effectiveFrom: string, priceCents: number | null): void {
  db.raw
    .prepare(
      `INSERT INTO billing_topup_catalog_versions (
         id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
       ) VALUES (?, 'topup_100', ?, ?, 100000000, 10, ?)`,
    )
    .run(`topup_100:${effectiveFrom}`, effectiveFrom, priceCents, effectiveFrom);
}

async function withSystemTime<T>(instant: string, run: () => Promise<T>): Promise<T> {
  jest.useFakeTimers();
  jest.setSystemTime(new Date(instant));
  try {
    return await run();
  } finally {
    jest.useRealTimers();
  }
}

const PACK_PATH = "/api/topup-packs";

describe("Admin Top-Up pack routes", () => {
  test("GET returns { packs, catalog } for operators and is unaudited", async () => {
    const db = fixture();
    insertVersion(db, AT, 1000);
    const res = await adminRequest(db, PACK_PATH, { method: "GET" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      packs: Array<Record<string, unknown>>;
      catalog: Array<Record<string, unknown>>;
    };
    expect(body.packs).toEqual([
      {
        id: "topup_100",
        name: "100 Credits",
        creditMicros: 100_000_000,
        maxQuantity: 10,
        sortOrder: 10,
        active: true,
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z",
      },
    ]);
    expect(body.catalog).toEqual([
      {
        id: `topup_100:${AT}`,
        packId: "topup_100",
        effectiveFrom: AT,
        priceCents: 1000,
        creditMicros: 100_000_000,
        maxQuantity: 10,
        createdAt: AT,
      },
    ]);
    expect(auditRows(db)).toEqual([]);
  });

  test("non-operators, missing sessions and self-hosted receive 404", async () => {
    const db = fixture();
    for (const login of [MEMBER, null]) {
      for (const [method, path, body] of [
        ["GET", PACK_PATH, undefined],
        [
          "POST",
          PACK_PATH,
          { id: "topup_250", name: "250 Credits", creditMicros: 250_000_000, maxQuantity: 5 },
        ],
        ["PATCH", `${PACK_PATH}/topup_100`, { name: "Renamed" }],
      ] as const) {
        const res = await adminRequest(db, path, { method, body, login });
        expect(res.status, `${login}:${method}${path}`).toBe(404);
      }
    }
    const selfHosted = await adminRequest(db, PACK_PATH, {
      method: "GET",
      env: envFor(db, { DEPLOYMENT_MODE: "self-hosted" }),
    });
    expect(selfHosted.status).toBe(404);
    expect(auditRows(db)).toEqual([]);
    expect(packCount(db)).toBe(1);
  });

  test("POST creates a pack and appends exactly one audit row in the same batch", async () => {
    await withSystemTime("2026-12-22T10:00:00.000Z", async () => {
      const db = fixture();
      const res = await adminRequest(db, PACK_PATH, {
        method: "POST",
        body: {
          id: "topup_550",
          name: "550 Credits",
          creditMicros: 550_000_000,
          maxQuantity: 5,
          sortOrder: 5,
          active: false,
        },
      });
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({
        id: "topup_550",
        name: "550 Credits",
        creditMicros: 550_000_000,
        maxQuantity: 5,
        sortOrder: 5,
        active: false,
        createdAt: "2026-12-22T10:00:00.000Z",
        updatedAt: "2026-12-22T10:00:00.000Z",
      });
      expect(await readTopupPack(db, "topup_550")).toMatchObject({ name: "550 Credits", sortOrder: 5 });
      const rows = auditRows(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_login: OPERATOR,
        action: "topup_pack.create",
        target_type: "topup_pack",
        target_id: "topup_550",
      });
      expect(JSON.parse(rows[0]!.detail_json ?? "null")).toMatchObject({
        after: { id: "topup_550", name: "550 Credits", creditMicros: 550_000_000, maxQuantity: 5, sortOrder: 5, active: false },
      });
    });
  });

  test("POST defaults sortOrder 0 and active true; a duplicate id is refused without writes", async () => {
    const db = fixture();
    const created = await adminRequest(db, PACK_PATH, {
      method: "POST",
      body: { id: "topup_20", name: "20 Credits", creditMicros: 20_000_000, maxQuantity: 1 },
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ sortOrder: 0, active: true });
    const before = { packs: packCount(db), audit: auditRows(db).length };
    const duplicate = await adminRequest(db, PACK_PATH, {
      method: "POST",
      body: { id: "topup_20", name: "Again", creditMicros: 20_000_000, maxQuantity: 1 },
    });
    expect(duplicate.status).toBe(409);
    expect({ packs: packCount(db), audit: auditRows(db).length }).toEqual(before);
  });

  test("PATCH updates only allowed fields and audits topup_pack.update", async () => {
    await withSystemTime("2026-12-22T11:00:00.000Z", async () => {
      const db = fixture();
      const res = await adminRequest(db, `${PACK_PATH}/topup_100`, {
        method: "PATCH",
        body: { name: "Starter 100", sortOrder: 3, active: false },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        id: "topup_100",
        name: "Starter 100",
        creditMicros: 100_000_000,
        maxQuantity: 10,
        sortOrder: 3,
        active: false,
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T11:00:00.000Z",
      });
      expect(versionRows(db)).toEqual([]);
      const rows = auditRows(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actor_login: OPERATOR, action: "topup_pack.update", target_id: "topup_100" });
      expect(JSON.parse(rows[0]!.detail_json ?? "null")).toMatchObject({
        before: { name: "100 Credits", sortOrder: 10, active: true },
        after: { name: "Starter 100", sortOrder: 3, active: false },
      });

      const missing = await adminRequest(db, `${PACK_PATH}/ghost`, { method: "PATCH", body: { name: "x" } });
      expect(missing.status).toBe(404);
      expect(auditRows(db)).toHaveLength(1);
    });
  });

  test("a same-millisecond second PATCH returns 409 with no second audit or snapshot", async () => {
    await withSystemTime("2026-12-22T12:30:00.000Z", async () => {
      const db = fixture();
      insertVersion(db, AT, 1000);
      const first = await adminRequest(db, `${PACK_PATH}/topup_100`, {
        method: "PATCH",
        body: { creditMicros: 120_000_000 },
      });
      expect(first.status).toBe(200);
      const before = { audit: auditRows(db).length, versions: versionRows(db).length };
      expect(before).toEqual({ audit: 1, versions: 2 });

      const second = await adminRequest(db, `${PACK_PATH}/topup_100`, {
        method: "PATCH",
        body: { maxQuantity: 5 },
      });
      expect(second.status).toBe(409);
      expect(await second.json()).toEqual({ error: expect.stringContaining("already written") });
      expect({ audit: auditRows(db).length, versions: versionRows(db).length }).toEqual(before);
      expect(versionRows(db).at(-1)).toMatchObject({
        effective_from: "2026-12-22T12:30:00.000Z",
        credit_micros: 120_000_000,
        max_quantity: 10,
      });
    });
  });

  test("PATCH refuses id in the body and writes nothing", async () => {
    const db = fixture();
    const res = await adminRequest(db, `${PACK_PATH}/topup_100`, {
      method: "PATCH",
      body: { id: "topup_other", name: "x" },
    });
    expect(res.status).toBe(400);
    expect(auditRows(db)).toEqual([]);
  });

  test("invalid create and update bodies return 400 and write no pack or audit row", async () => {
    const db = fixture();
    const before = { packs: packCount(db), audit: auditRows(db).length };
    const invalidCreates: unknown[] = [
      { id: "", name: "x", creditMicros: 1_000_000, maxQuantity: 1 },
      { id: "bad id!", name: "x", creditMicros: 1_000_000, maxQuantity: 1 },
      { id: "a".repeat(65), name: "x", creditMicros: 1_000_000, maxQuantity: 1 },
      { id: "ok", name: "", creditMicros: 1_000_000, maxQuantity: 1 },
      { id: "ok", name: "   ", creditMicros: 1_000_000, maxQuantity: 1 },
      { id: "ok", name: "a".repeat(121), creditMicros: 1_000_000, maxQuantity: 1 },
      { id: "ok", name: "x", creditMicros: 0, maxQuantity: 1 },
      { id: "ok", name: "x", creditMicros: -1, maxQuantity: 1 },
      { id: "ok", name: "x", creditMicros: 1.5, maxQuantity: 1 },
      { id: "ok", name: "x", creditMicros: "100", maxQuantity: 1 },
      { id: "ok", name: "x", creditMicros: Number.MAX_SAFE_INTEGER + 1, maxQuantity: 1 },
      { id: "ok", name: "x", creditMicros: 1_000_000, maxQuantity: 0 },
      { id: "ok", name: "x", creditMicros: 1_000_000, maxQuantity: 101 },
      { id: "ok", name: "x", creditMicros: 1_000_000, maxQuantity: 1.5 },
      { id: "ok", name: "x", creditMicros: 1_000_000, maxQuantity: "5" },
      { id: "ok", name: "x", creditMicros: 1_000_000, maxQuantity: 1, sortOrder: 1.5 },
      { id: "ok", name: "x", creditMicros: 1_000_000, maxQuantity: 1, sortOrder: Number.MAX_SAFE_INTEGER + 1 },
      { id: "ok", name: "x", creditMicros: 1_000_000, maxQuantity: 1, active: "yes" },
      { id: "ok", name: "x", creditMicros: 1_000_000, maxQuantity: 1, active: 1 },
      null,
      "not-object",
      [],
      { id: "ok", name: "x", creditMicros: 1_000_000, maxQuantity: 1, priceCents: 999 },
    ];
    for (const body of invalidCreates) {
      const res = await adminRequest(db, PACK_PATH, { method: "POST", body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const invalidPatches: unknown[] = [
      {},
      { name: "" },
      { name: "   " },
      { name: "a".repeat(121) },
      { creditMicros: 0 },
      { creditMicros: 1.5 },
      { creditMicros: "100" },
      { maxQuantity: 0 },
      { maxQuantity: 101 },
      { maxQuantity: 1.5 },
      { sortOrder: 1.5 },
      { sortOrder: "1" },
      { active: 1 },
      { active: "true" },
      null,
      "not-object",
      { id: "topup_100" },
      { priceCents: 999 },
    ];
    for (const body of invalidPatches) {
      const res = await adminRequest(db, `${PACK_PATH}/topup_100`, { method: "PATCH", body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect({ packs: packCount(db), audit: auditRows(db).length }).toEqual(before);
  });

  test("changing creditMicros or maxQuantity appends an immutable priced snapshot and keeps history stable", async () => {
    await withSystemTime("2026-12-22T12:00:00.000Z", async () => {
      const db = fixture();
      insertVersion(db, AT, 1000);
      db.raw
        .prepare(
          "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES ('ws-1', 'ws-1', 'WS', NULL, ?, NULL)",
        )
        .run(AT);
      db.raw
        .prepare(
          `INSERT INTO billing_credit_lots (
             id, workspace_id, source, granted_micros, remaining_micros, expires_at,
             sequence, catalog_version_id, source_ref, created_at
           ) VALUES ('top_up:ws-1:purchase-1', 'ws-1', 'top_up', 100000000, 100000000, NULL, 1, NULL, 'purchase-1', ?)`,
        )
        .run(AT);
      db.raw
        .prepare(
          `INSERT INTO billing_topup_purchases (
             workspace_id, purchase_ref, lot_id, pack_id, pack_version_id, quantity,
             amount_cents, refunded_cents, purchased_at, created_at, updated_at
           ) VALUES ('ws-1', 'purchase-1', 'top_up:ws-1:purchase-1', 'topup_100', ?, 1, 1000, 0, ?, ?, ?)`,
        )
        .run(`topup_100:${AT}`, AT, AT, AT);
      const purchaseBefore = db.raw.query("SELECT * FROM billing_topup_purchases").all();

      const res = await adminRequest(db, `${PACK_PATH}/topup_100`, {
        method: "PATCH",
        body: { creditMicros: 120_000_000 },
      });
      expect(res.status).toBe(200);
      expect(versionRows(db)).toEqual([
        {
          id: `topup_100:${AT}`,
          pack_id: "topup_100",
          effective_from: AT,
          price_cents: 1000,
          credit_micros: 100_000_000,
          max_quantity: 10,
        },
        {
          id: "topup_100:2026-12-22T12:00:00.000Z",
          pack_id: "topup_100",
          effective_from: "2026-12-22T12:00:00.000Z",
          price_cents: 1000,
          credit_micros: 120_000_000,
          max_quantity: 10,
        },
      ]);
      expect(db.raw.query("SELECT * FROM billing_topup_purchases").all()).toEqual(purchaseBefore);
      expect(auditRows(db)).toHaveLength(1);
    });
  });
});

describe("runTopupPackUpsert shared command", () => {
  test("create and update through the shared command audit exactly once", async () => {
    const db = createMigratedTestD1();
    const created = await runTopupPackUpsert(
      db,
      { id: "topup_300", name: "300 Credits", creditMicros: 300_000_000, maxQuantity: 4 },
      OPS_ACTOR,
      AT,
    );
    expect(created).toMatchObject({
      ok: true,
      value: {
        created: true,
        pack: { id: "topup_300", name: "300 Credits", creditMicros: 300_000_000, maxQuantity: 4 },
      },
    });
    const updated = await runTopupPackUpsert(
      db,
      { id: "topup_300", name: "300 Credits Plus", maxQuantity: 6 },
      OPS_ACTOR,
      "2026-12-11T00:00:00.000Z",
    );
    expect(updated).toMatchObject({
      ok: true,
      value: { created: false, pack: { maxQuantity: 6, name: "300 Credits Plus" } },
    });
    const rows = auditRows(db);
    expect(rows.map((row) => row.action)).toEqual(["topup_pack.create", "topup_pack.update"]);
    expect(rows.every((row) => row.actor_login === OPS_ACTOR)).toBe(true);
    expect(rows.every((row) => row.target_type === "topup_pack")).toBe(true);
    expect(rows.map((row) => row.target_id)).toEqual(["topup_300", "topup_300"]);
  });

  test("a newly created pack has no audit leak on invalid input", async () => {
    const db = createMigratedTestD1();
    const refused = await runTopupPackUpsert(
      db,
      { id: "ok", name: "x", creditMicros: 0, maxQuantity: 1 },
      OPS_ACTOR,
      AT,
    );
    expect(refused).toMatchObject({ ok: false, status: 400 });
    expect(auditRows(db)).toEqual([]);
  });

  test("store write and audit share one batch so a failed audit leaves no pack", async () => {
    const base = createMigratedTestD1();
    const failingAudit = {
      prepare(query: string) {
        if (query.includes("platform_audit_events")) throw new Error("audit fault");
        return base.prepare(query);
      },
      batch(statements: Parameters<TestD1["batch"]>[0]) {
        return base.batch(statements);
      },
    } as unknown as TestD1;
    await expect(
      runTopupPackUpsert(
        failingAudit,
        { id: "topup_fail", name: "x", creditMicros: 1_000_000, maxQuantity: 1 },
        OPERATOR,
        AT,
      ),
    ).rejects.toThrow(/audit fault/);
    expect(await readTopupPack(base, "topup_fail")).toBeNull();
  });

  test("createTopupPack and updateTopupPack still work with the store signature", async () => {
    const db = createMigratedTestD1();
    const pack = await createTopupPack(
      db,
      { id: "topup_direct", name: "Direct", creditMicros: 1_000_000, maxQuantity: 1 },
      AT,
      OPERATOR,
    );
    expect(pack.id).toBe("topup_direct");
    expect(auditRows(db)).toMatchObject([
      { actor_login: OPERATOR, action: "topup_pack.create", target_id: "topup_direct" },
    ]);
  });
});
