import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { APP_ROUTES } from "../../src/dashboard/index";
import {
  BILLING_LEDGER_PAGE_CURSOR_SQL,
  BILLING_LEDGER_PAGE_SQL,
  listBillingLedgerPage,
  type BillingLedgerPage,
} from "../../src/dashboard/billing-routes";
import {
  SESSION_COOKIE,
  base64urlEncode,
  createSessionValue,
} from "../../src/dashboard/session";
import { parseBillingLedgerPage, parseBillingRead } from "../../src/spa/pages/data";
import type { D1Like } from "../../src/store/types";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "billing", "ledger", "session", "32-bytes!"].join("-");
const TS = "2026-10-01T00:00:00.000Z";
const T1 = "2026-12-01T00:00:00.000Z";
const T2 = "2026-12-02T00:00:00.000Z";
const T3 = "2026-12-03T00:00:00.000Z";
const T4 = "2026-12-04T00:00:00.000Z";

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DB: db,
    ...overrides,
  } as unknown as Env;
}

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedUser(db: TestD1, login: string): string {
  const id = crypto.randomUUID();
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    id,
    login,
    TS,
  );
  return id;
}

function seedWorkspace(db: TestD1, id: string, slug: string): void {
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    id,
    slug,
    slug,
    TS,
  );
}

function seedLot(db: TestD1, id: string, workspaceId: string, source: string): void {
  seed(
    db,
    "INSERT INTO billing_credit_lots (id, workspace_id, source, granted_micros, remaining_micros, expires_at, sequence, catalog_version_id, source_ref, created_at) VALUES (?, ?, ?, 1000000, 1000000, NULL, 1, NULL, NULL, ?)",
    id,
    workspaceId,
    source,
    TS,
  );
}

function seedEntry(
  db: TestD1,
  workspaceId: string,
  entry: {
    id: string;
    createdAt: string;
    lotId?: string | null;
    kind?: string;
    amountMicros?: number;
  },
): void {
  seed(
    db,
    "INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, review_id, seq, execution_token, catalog_version_id, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?)",
    entry.id,
    workspaceId,
    entry.lotId ?? null,
    entry.kind ?? "adjust",
    entry.amountMicros ?? 1000,
    entry.createdAt,
  );
}

/** Two tenants, one lot plus one lot-less entry, and a ts/id tie. */
function ledgerFixture(): TestD1 {
  const db = createMigratedTestD1();
  seedWorkspace(db, "ws-acme", "acme");
  seedWorkspace(db, "ws-other", "other");
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)",
    "ws-acme",
    seedUser(db, "dana"),
    TS,
  );
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)",
    "ws-acme",
    seedUser(db, "frank"),
    TS,
  );
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)",
    "ws-other",
    seedUser(db, "olga"),
    TS,
  );
  seed(
    db,
    "INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at) VALUES ('ws-acme', 'pro', 'active', ?, ?)",
    TS,
    TS,
  );
  seedLot(db, "lot-1", "ws-acme", "subscription");
  seedLot(db, "lot-other", "ws-other", "comp");
  seedEntry(db, "ws-acme", { id: "entry-a", createdAt: T1, lotId: "lot-1" });
  seedEntry(db, "ws-acme", { id: "entry-c", createdAt: T2, kind: "consume", amountMicros: 0 });
  seedEntry(db, "ws-acme", { id: "entry-b", createdAt: T2, lotId: "lot-1", amountMicros: -500 });
  seedEntry(db, "ws-acme", { id: "entry-d", createdAt: T3, lotId: "lot-1", amountMicros: 5000 });
  seedEntry(db, "ws-other", { id: "entry-other", createdAt: T4, lotId: "lot-other" });
  return db;
}

async function call(
  db: TestD1,
  path: string,
  options: { login?: string | null; env?: Partial<Env> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.login !== null) {
    const login = options.login ?? "frank";
    headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  }
  return worker.fetch(
    new Request(`https://worker.local/dashboard${path}`, { headers }),
    withSpaAssets(envFor(db, options.env)),
  );
}

function cursorOf(payload: unknown): string {
  const text = JSON.stringify(payload);
  return `v1.${base64urlEncode(new TextEncoder().encode(text))}`;
}

function explaining(db: TestD1, sql: string, params: Array<string | number>): string {
  return (db.raw.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
    .map((row) => row.detail)
    .join("\n");
}

function capturing(db: D1Like, records: Array<{ sql: string; params: unknown[] }>): D1Like {
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      let bound = statement;
      return {
        bind(...values) {
          records.push({ sql, params: values });
          bound = statement.bind(...values);
          return this;
        },
        first: <T = Record<string, unknown>>() => bound.first<T>(),
        all: <T = Record<string, unknown>>() => bound.all<T>(),
        run: <T = Record<string, unknown>>() => bound.run<T>(),
      };
    },
    batch: (statements) => db.batch(statements),
  };
}

describe("route registration", () => {
  test("GET /api/billing/ledger is declared with read access", () => {
    const route = APP_ROUTES.find(
      (row) => row.method === "get" && row.path === "/api/billing/ledger",
    );
    expect(route?.access).toBe("read");
  });
});

describe("GET /dashboard/<ref>/api/billing/ledger", () => {
  test("pages newest first with stable ties, cursor round-trip, a bounded extra row and no total", async () => {
    const db = ledgerFixture();

    const first = await call(db, "/ws-acme/api/billing/ledger?limit=2");
    expect(first.status).toBe(200);
    const page1 = (await first.json()) as BillingLedgerPage;
    expect(Object.keys(page1).sort()).toEqual(["items", "nextCursor"]);
    expect(page1.items).toEqual([
      {
        id: "entry-d",
        lotId: "lot-1",
        lotSource: "subscription",
        kind: "adjust",
        amountMicros: 5000,
        createdAt: T3,
      },
      {
        id: "entry-c",
        lotId: null,
        lotSource: null,
        kind: "consume",
        amountMicros: 0,
        createdAt: T2,
      },
    ]);
    expect(page1.nextCursor).toMatch(/^v1\./);

    const next = await call(
      db,
      `/ws-acme/api/billing/ledger?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`,
    );
    expect(next.status).toBe(200);
    const page2 = (await next.json()) as BillingLedgerPage;
    expect(page2.items.map((row) => row.id)).toEqual(["entry-b", "entry-a"]);
    expect(page2.nextCursor).toBeNull();
    expect(JSON.stringify([page1, page2])).not.toContain("entry-other");

    // Exactly `limit` rows left: no next cursor is emitted.
    const exact = await call(db, "/ws-acme/api/billing/ledger?limit=4");
    expect(exact.status).toBe(200);
    const exactBody = (await exact.json()) as BillingLedgerPage;
    expect(exactBody.items).toHaveLength(4);
    expect(exactBody.nextCursor).toBeNull();
  });

  test("the default limit is 50 and the legacy /api/billing read keeps its shape", async () => {
    const db = ledgerFixture();
    seedLot(db, "lot-bulk", "ws-acme", "free");
    for (let i = 0; i < 51; i += 1) {
      seedEntry(db, "ws-acme", { id: `bulk-${String(i).padStart(2, "0")}`, createdAt: T1, lotId: "lot-bulk" });
    }

    const res = await call(db, "/ws-acme/api/billing/ledger");
    expect(res.status).toBe(200);
    const body = (await res.json()) as BillingLedgerPage;
    expect(body.items).toHaveLength(50);
    expect(body.nextCursor).not.toBeNull();
    expect(body.items[0]!.id).toBe("entry-d");
    expect(body.items.at(-1)!.id).toBe("bulk-05");

    const rest = await call(
      db,
      `/ws-acme/api/billing/ledger?cursor=${encodeURIComponent(body.nextCursor!)}`,
    );
    expect(rest.status).toBe(200);
    const restBody = (await rest.json()) as BillingLedgerPage;
    expect(restBody.items).toHaveLength(5);
    expect(restBody.items.map((row) => row.id)).toEqual([
      "bulk-04",
      "bulk-03",
      "bulk-02",
      "bulk-01",
      "bulk-00",
    ]);
    expect(restBody.nextCursor).toBeNull();

    const legacy = await call(db, "/ws-acme/api/billing");
    expect(legacy.status).toBe(200);
    const legacyBody = (await legacy.json()) as {
      ledger: Array<Record<string, unknown>>;
    };
    expect(legacyBody.ledger).toHaveLength(50);
    expect(Object.keys(legacyBody.ledger[0]!).sort()).toEqual([
      "amountMicros",
      "createdAt",
      "id",
      "kind",
      "lotId",
    ]);
    expect(parseBillingRead(legacyBody)).not.toBeNull();
  });

  test("limit bounds accept 1..100 and reject every non-integer or out-of-range value", async () => {
    const db = ledgerFixture();
    for (const limit of ["1", "100"]) {
      const res = await call(db, `/ws-acme/api/billing/ledger?limit=${limit}`);
      expect(res.status, limit).toBe(200);
      const body = (await res.json()) as BillingLedgerPage;
      expect(body.items.length, limit).toBeLessThanOrEqual(Number(limit));
    }
    for (const limit of ["0", "101", "-1", "1.5", "abc", "", " 5", "+5", "1e1", "99999999999999999999"]) {
      const res = await call(
        db,
        `/ws-acme/api/billing/ledger?limit=${encodeURIComponent(limit)}`,
      );
      expect(res.status, JSON.stringify(limit)).toBe(400);
    }
  });

  test("unknown or repeated query keys are refused", async () => {
    const db = ledgerFixture();
    for (const query of [
      "?foo=bar",
      "?limit=2&extra=1",
      "?limit=2&limit=3",
      `?cursor=${encodeURIComponent(cursorOf({ createdAt: T2, id: "entry-c" }))}&cursor=x`,
    ]) {
      const res = await call(db, `/ws-acme/api/billing/ledger${query}`);
      expect(res.status, query).toBe(400);
    }
  });

  test("malformed cursors are refused and RFC3339 offsets are normalized", async () => {
    const db = ledgerFixture();
    const bad = [
      "nope",
      "v1.",
      "v1.@@@",
      `v1.${base64urlEncode(new Uint8Array([0xff, 0xfe]))}`,
      `v1.${base64urlEncode(new TextEncoder().encode("not json"))}`,
      cursorOf([]),
      cursorOf(null),
      cursorOf({ createdAt: T2 }),
      cursorOf({ createdAt: T2, id: "" }),
      cursorOf({ createdAt: "not-a-date", id: "entry-c" }),
      cursorOf({ createdAt: "2026-13-99T00:00:00.000Z", id: "entry-c" }),
      cursorOf({ createdAt: T2, id: 7 }),
      cursorOf({ createdAt: T2, id: "entry-c", extra: true }),
    ];
    for (const cursor of bad) {
      const res = await call(
        db,
        `/ws-acme/api/billing/ledger?cursor=${encodeURIComponent(cursor)}`,
      );
      expect(res.status, cursor).toBe(400);
    }

    const offset = cursorOf({ createdAt: "2026-12-02T08:00:00+08:00", id: "entry-c" });
    const res = await call(
      db,
      `/ws-acme/api/billing/ledger?limit=2&cursor=${encodeURIComponent(offset)}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as BillingLedgerPage;
    expect(body.items.map((row) => row.id)).toEqual(["entry-b", "entry-a"]);
    expect(body.nextCursor).toBeNull();
  });

  test("tenant isolation and self-hosted guards match /api/billing", async () => {
    const db = ledgerFixture();
    expect((await call(db, "/ws-other/api/billing/ledger", { login: "frank" })).status).toBe(404);
    expect((await call(db, "/ws-acme/api/billing/ledger", { login: "olga" })).status).toBe(404);
    expect((await call(db, "/ws-acme/api/billing/ledger", { login: null })).status).toBe(302);
    expect(
      (
        await call(db, "/ws-acme/api/billing/ledger", {
          login: "dana",
          env: { DEPLOYMENT_MODE: "self-hosted" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(db, "/ws-acme/api/billing/ledger?foo=bar", {
          login: "dana",
          env: { DEPLOYMENT_MODE: "self-hosted" },
        })
      ).status,
    ).toBe(404);
  });
});

describe("listBillingLedgerPage", () => {
  test("fetches limit + 1 rows in one keyset statement and never counts", async () => {
    const db = ledgerFixture();
    const records: Array<{ sql: string; params: unknown[] }> = [];
    const capturer = capturing(db, records);

    const page = await listBillingLedgerPage(capturer, "ws-acme", { limit: 2, cursor: null });
    expect(page.items.map((row) => row.id)).toEqual(["entry-d", "entry-c"]);
    expect(records).toHaveLength(1);
    expect(records[0]!.sql).toContain("LIMIT ?2");
    expect(records[0]!.params).toEqual(["ws-acme", 3]);
    expect(records[0]!.sql).not.toMatch(/\bCOUNT\s*\(/i);

    records.length = 0;
    const next = await listBillingLedgerPage(capturer, "ws-acme", {
      limit: 2,
      cursor: { createdAt: T2, id: "entry-c" },
    });
    expect(next.items.map((row) => row.id)).toEqual(["entry-b", "entry-a"]);
    expect(records[0]!.sql).toContain("created_at < ?2 OR");
    expect(records[0]!.sql).not.toContain("OFFSET");
    expect(records[0]!.params).toEqual(["ws-acme", T2, "entry-c", 3]);
  });

  test("both keyset statements seek the existing recent-ledger index without a sort", () => {
    const db = ledgerFixture();
    db.raw.run("ANALYZE");

    const first = explaining(db, BILLING_LEDGER_PAGE_SQL, ["ws-acme", 51]);
    expect(first).toContain("billing_credit_entries_workspace_recent");
    expect(first).not.toContain("TEMP B-TREE");

    const next = explaining(db, BILLING_LEDGER_PAGE_CURSOR_SQL, ["ws-acme", T2, "entry-c", 51]);
    expect(next).toContain("billing_credit_entries_workspace_recent");
    expect(next).not.toContain("TEMP B-TREE");
  });
});

describe("parseBillingLedgerPage", () => {
  test("accepts the served page shape, including nullable lot fields and signed amounts", async () => {
    const db = ledgerFixture();
    const res = await call(db, "/ws-acme/api/billing/ledger");
    const body = (await res.json()) as unknown;
    const parsed = parseBillingLedgerPage(body);
    expect(parsed).not.toBeNull();
    expect(parsed!.items.map((row) => row.id)).toEqual([
      "entry-d",
      "entry-c",
      "entry-b",
      "entry-a",
    ]);
    expect(parsed!.nextCursor).toBeNull();
  });

  test("refuses malformed payloads, rows, RP fields and bad cursor types", () => {
    const row = {
      id: "entry-1",
      lotId: "lot-1",
      lotSource: "comp" as const,
      kind: "consume" as const,
      amountMicros: -1250,
      createdAt: T2,
    };
    const page = { items: [row], nextCursor: "v1.abc" };
    expect(parseBillingLedgerPage(page)).toEqual(page);
    expect(
      parseBillingLedgerPage({
        items: [{ ...row, lotId: null, lotSource: null, amountMicros: 0 }],
        nextCursor: null,
      }),
    ).not.toBeNull();

    const invalid: unknown[] = [
      null,
      { items: "nope", nextCursor: null },
      { items: [row] },
      { items: [row], nextCursor: "" },
      { items: [row], nextCursor: 5 },
      { items: [row], nextCursor: null, total: 1 },
      { items: [{ ...row, id: "" }], nextCursor: null },
      { items: [{ ...row, lotId: undefined }], nextCursor: null },
      { items: [{ ...row, lotId: 5 }], nextCursor: null },
      { items: [{ ...row, lotSource: "invented" }], nextCursor: null },
      { items: [{ ...row, lotSource: undefined }], nextCursor: null },
      { items: [{ ...row, kind: "mystery" }], nextCursor: null },
      { items: [{ ...row, amountMicros: 1.5 }], nextCursor: null },
      { items: [{ ...row, amountMicros: 2 ** 53 }], nextCursor: null },
      { items: [{ ...row, createdAt: 5 }], nextCursor: null },
      { items: [{ ...row, rpPerCredit: 1000 }], nextCursor: null },
      { items: [row], nextCursor: null, credits: { balanceMicros: 1, balanceRP: 2 } },
    ];
    for (const payload of invalid) {
      expect(parseBillingLedgerPage(payload), JSON.stringify(payload)).toBeNull();
    }
  });
});
