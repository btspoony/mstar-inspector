import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import {
  BILLING_LOTS_PAGE_CURSOR_SQL,
  BILLING_LOTS_PAGE_SQL,
  listBillingLotsPage,
  type BillingLotPage,
} from "../../src/dashboard/billing-routes";
import {
  SESSION_COOKIE,
  base64urlEncode,
  createSessionValue,
} from "../../src/dashboard/session";
import { parseBillingLotsPage, parseBillingRead } from "../../src/spa/pages/data";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "billing", "lots", "session", "32-bytes!"].join("-");
const TS = "2026-10-01T00:00:00.000Z";
const PAST = "2000-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";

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

function seedLot(
  db: TestD1,
  lot: {
    id: string;
    workspaceId?: string;
    sequence: number;
    source?: "free" | "subscription" | "comp" | "top_up";
    grantedMicros?: number;
    remainingMicros?: number;
    expiresAt?: string | null;
    createdAt?: string;
  },
): void {
  seed(
    db,
    `INSERT INTO billing_credit_lots (
       id, workspace_id, source, granted_micros, remaining_micros, expires_at, sequence,
       catalog_version_id, source_ref, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    lot.id,
    lot.workspaceId ?? "ws-acme",
    lot.source ?? "comp",
    lot.grantedMicros ?? 1_000_000,
    lot.remainingMicros ?? 1_000_000,
    lot.expiresAt === undefined ? null : lot.expiresAt,
    lot.sequence,
    lot.createdAt ?? TS,
  );
}

/** Two tenants and the three roles the billing read is exercised with. */
function fixture(): TestD1 {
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
  return db;
}

function lotsFixture(): TestD1 {
  const db = fixture();
  seedLot(db, { id: "lot-1", sequence: 1, remainingMicros: 1_000_000, expiresAt: null });
  seedLot(db, { id: "lot-2", sequence: 2, remainingMicros: 0, expiresAt: FUTURE });
  seedLot(db, { id: "lot-3", sequence: 3, remainingMicros: 0, expiresAt: PAST });
  seedLot(db, { id: "lot-4", sequence: 4, remainingMicros: 500, expiresAt: PAST });
  seedLot(db, { id: "lot-5", sequence: 5, remainingMicros: 500, expiresAt: FUTURE });
  seedLot(db, { id: "lot-other", workspaceId: "ws-other", sequence: 6, expiresAt: FUTURE });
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

function cursorSequence(cursor: string): number {
  expect(cursor.startsWith("v1.")).toBe(true);
  const parsed: unknown = JSON.parse(Buffer.from(cursor.slice(3), "base64url").toString("utf8"));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("sequence" in parsed) ||
    typeof parsed.sequence !== "number"
  ) {
    throw new Error("cursor does not carry a numeric sequence");
  }
  return parsed.sequence;
}

function capturing(db: TestD1, captured: string[]): TestD1 {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          captured.push(query);
          return target.prepare(query);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as TestD1;
}

function explaining(db: TestD1, sql: string, params: Array<string | number>): string {
  return (db.raw.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
    .map((row) => row.detail)
    .join("\n");
}

describe("GET /dashboard/<ref>/api/billing/lots", () => {
  test("default limit is 25 in sequence DESC order and keyset pagination reaches beyond 25 rows", async () => {
    const db = fixture();
    for (let sequence = 1; sequence <= 30; sequence += 1) {
      seedLot(db, { id: `lot-${sequence}`, sequence, expiresAt: FUTURE });
    }
    seedLot(db, { id: "lot-other", workspaceId: "ws-other", sequence: 999, expiresAt: FUTURE });

    const first = await call(db, "/ws-acme/api/billing/lots");
    expect(first.status).toBe(200);
    const page1 = (await first.json()) as BillingLotPage;
    expect(Object.keys(page1).sort()).toEqual(["items", "nextCursor"]);
    expect(page1.items).toHaveLength(25);
    expect(page1.items.map((row) => row.id)).toEqual(
      Array.from({ length: 25 }, (_, index) => `lot-${30 - index}`),
    );
    expect(page1.items[0]).toEqual({
      id: "lot-30",
      source: "comp",
      grantedMicros: 1_000_000,
      remainingMicros: 1_000_000,
      expiresAt: FUTURE,
      createdAt: TS,
      status: "active",
    });
    expect(page1.nextCursor).toMatch(/^v1\./);
    expect(cursorSequence(page1.nextCursor!)).toBe(6);

    const second = await call(
      db,
      `/ws-acme/api/billing/lots?cursor=${encodeURIComponent(page1.nextCursor!)}`,
    );
    expect(second.status).toBe(200);
    const page2 = (await second.json()) as BillingLotPage;
    expect(page2.items.map((row) => row.id)).toEqual([
      "lot-5",
      "lot-4",
      "lot-3",
      "lot-2",
      "lot-1",
    ]);
    expect(page2.nextCursor).toBeNull();
    const all = [...page1.items, ...page2.items];
    expect(all).toHaveLength(30);
    expect(new Set(all.map((row) => row.id)).size).toBe(30);
    expect(JSON.stringify([page1, page2])).not.toContain("lot-other");
  });

  test("an exact-limit final page emits no nextCursor", async () => {
    const db = fixture();
    for (let sequence = 1; sequence <= 4; sequence += 1) {
      seedLot(db, { id: `lot-${sequence}`, sequence });
    }

    const first = await call(db, "/ws-acme/api/billing/lots?limit=2");
    expect(first.status).toBe(200);
    const page1 = (await first.json()) as BillingLotPage;
    expect(page1.items.map((row) => row.id)).toEqual(["lot-4", "lot-3"]);
    expect(page1.nextCursor).not.toBeNull();

    const second = await call(
      db,
      `/ws-acme/api/billing/lots?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`,
    );
    expect(second.status).toBe(200);
    const page2 = (await second.json()) as BillingLotPage;
    expect(page2.items.map((row) => row.id)).toEqual(["lot-2", "lot-1"]);
    expect(page2.nextCursor).toBeNull();
  });

  test("limit bounds accept 1..100 and reject every non-decimal or out-of-range value", async () => {
    const db = lotsFixture();
    for (const limit of ["1", "100"]) {
      const res = await call(db, `/ws-acme/api/billing/lots?limit=${limit}`);
      expect(res.status, limit).toBe(200);
    }
    for (const limit of [
      "0",
      "101",
      "-1",
      "1.5",
      "abc",
      "",
      " 5",
      "+5",
      "1e1",
      "99999999999999999999",
    ]) {
      const res = await call(
        db,
        `/ws-acme/api/billing/lots?limit=${encodeURIComponent(limit)}`,
      );
      expect(res.status, JSON.stringify(limit)).toBe(400);
    }
  });

  test("unknown, repeated or invalid status query keys are refused", async () => {
    const db = lotsFixture();
    for (const query of [
      "?foo=bar",
      "?limit=2&extra=1",
      "?limit=2&limit=3",
      "?status=active&status=all",
      "?cursor=x&cursor=y",
      "?status=",
      "?status=depleted",
      "?status=expired",
      "?status=ACTIVE",
      "?status=activex",
    ]) {
      const res = await call(db, `/ws-acme/api/billing/lots${query}`);
      expect(res.status, query).toBe(400);
    }
    for (const status of ["all", "active", "inactive"]) {
      const res = await call(db, `/ws-acme/api/billing/lots?status=${status}`);
      expect(res.status, status).toBe(200);
    }
  });

  test("malformed cursors are refused and valid sequence cursors page strictly below the cursor", async () => {
    const db = lotsFixture();
    const bad = [
      "nope",
      "v1.",
      "v1.@@@",
      `v1.${base64urlEncode(new Uint8Array([0xff, 0xfe]))}`,
      `v1.${base64urlEncode(new TextEncoder().encode("not json"))}`,
      cursorOf([]),
      cursorOf(null),
      cursorOf("x"),
      cursorOf({}),
      cursorOf({ sequence: 0 }),
      cursorOf({ sequence: -1 }),
      cursorOf({ sequence: 1.5 }),
      cursorOf({ sequence: "1" }),
      cursorOf({ sequence: 2 ** 53 }),
      cursorOf({ sequence: 1, extra: true }),
      `v2.${cursorOf({ sequence: 1 }).slice(3)}`,
      `${cursorOf({ sequence: 1 })}=`,
    ];
    for (const cursor of bad) {
      const res = await call(
        db,
        `/ws-acme/api/billing/lots?cursor=${encodeURIComponent(cursor)}`,
      );
      expect(res.status, cursor).toBe(400);
    }

    const res = await call(
      db,
      `/ws-acme/api/billing/lots?limit=2&cursor=${encodeURIComponent(cursorOf({ sequence: 4 }))}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as BillingLotPage;
    expect(body.items.map((row) => row.id)).toEqual(["lot-3", "lot-2"]);
    expect(body.nextCursor).not.toBeNull();
    expect(cursorSequence(body.nextCursor!)).toBe(2);
  });

  test("status classification gives expired precedence and filters before applying the limit", async () => {
    const db = fixture();
    seedLot(db, { id: "active-future", sequence: 1, remainingMicros: 500, expiresAt: FUTURE });
    seedLot(db, { id: "active-none", sequence: 2, remainingMicros: 500, expiresAt: null });
    seedLot(db, { id: "depleted", sequence: 3, remainingMicros: 0, expiresAt: FUTURE });
    seedLot(db, { id: "expired-zero", sequence: 4, remainingMicros: 0, expiresAt: PAST });
    seedLot(db, { id: "expired-positive", sequence: 5, remainingMicros: 500, expiresAt: PAST });
    for (let sequence = 6; sequence <= 9; sequence += 1) {
      seedLot(db, {
        id: `inactive-${sequence}`,
        sequence,
        remainingMicros: 0,
        expiresAt: FUTURE,
      });
    }

    const allRes = await call(db, "/ws-acme/api/billing/lots?limit=20");
    expect(allRes.status).toBe(200);
    const all = (await allRes.json()) as BillingLotPage;
    expect(all.items.map((row) => [row.id, row.status])).toEqual([
      ["inactive-9", "depleted"],
      ["inactive-8", "depleted"],
      ["inactive-7", "depleted"],
      ["inactive-6", "depleted"],
      ["expired-positive", "expired"],
      ["expired-zero", "expired"],
      ["depleted", "depleted"],
      ["active-none", "active"],
      ["active-future", "active"],
    ]);

    const activeRes = await call(db, "/ws-acme/api/billing/lots?limit=1&status=active");
    expect(activeRes.status).toBe(200);
    const activePage1 = (await activeRes.json()) as BillingLotPage;
    expect(activePage1.items.map((row) => [row.id, row.status])).toEqual([
      ["active-none", "active"],
    ]);
    expect(activePage1.nextCursor).not.toBeNull();

    const activeNext = await call(
      db,
      `/ws-acme/api/billing/lots?limit=1&status=active&cursor=${encodeURIComponent(activePage1.nextCursor!)}`,
    );
    expect(activeNext.status).toBe(200);
    const activePage2 = (await activeNext.json()) as BillingLotPage;
    expect(activePage2.items.map((row) => [row.id, row.status])).toEqual([
      ["active-future", "active"],
    ]);
    expect(activePage2.nextCursor).toBeNull();

    const inactiveRes = await call(db, "/ws-acme/api/billing/lots?limit=20&status=inactive");
    expect(inactiveRes.status).toBe(200);
    const inactive = (await inactiveRes.json()) as BillingLotPage;
    expect(inactive.items.map((row) => row.id)).toEqual([
      "inactive-9",
      "inactive-8",
      "inactive-7",
      "inactive-6",
      "expired-positive",
      "expired-zero",
      "depleted",
    ]);
    expect(inactive.nextCursor).toBeNull();
  });

  test("tenant isolation and auth match /api/billing while self-hosted 404 precedes query parsing and reads", async () => {
    const db = lotsFixture();
    expect((await call(db, "/ws-other/api/billing/lots", { login: "frank" })).status).toBe(404);
    expect((await call(db, "/ws-acme/api/billing/lots", { login: "olga" })).status).toBe(404);
    expect((await call(db, "/ws-acme/api/billing/lots", { login: null })).status).toBe(302);

    const captured: string[] = [];
    const selfHosted = await call(
      capturing(db, captured),
      "/ws-acme/api/billing/lots?foo=bar&status=bad",
      { login: "dana", env: { DEPLOYMENT_MODE: "self-hosted" } },
    );
    expect(selfHosted.status).toBe(404);
    expect(captured.some((sql) => /billing_credit_lots/i.test(sql))).toBe(false);
  });

  test("legacy /api/billing keeps its 25-lot cap and six-field lot shape", async () => {
    const db = fixture();
    for (let sequence = 1; sequence <= 30; sequence += 1) {
      seedLot(db, { id: `lot-${sequence}`, sequence, expiresAt: FUTURE });
    }

    const res = await call(db, "/ws-acme/api/billing");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      lots: Array<Record<string, unknown>>;
    };
    expect(body.lots).toHaveLength(25);
    expect(body.lots[0]!.id).toBe("lot-30");
    expect(Object.keys(body.lots[0]!).sort()).toEqual([
      "createdAt",
      "expiresAt",
      "grantedMicros",
      "id",
      "remainingMicros",
      "source",
    ]);
    expect(parseBillingRead(body)).not.toBeNull();
  });
});

describe("listBillingLotsPage and the 0174 index", () => {
  test("both keyset statements seek the workspace sequence index without a temp B-tree", () => {
    const db = lotsFixture();
    db.raw.run("ANALYZE");

    const first = explaining(db, BILLING_LOTS_PAGE_SQL, ["ws-acme", 26]);
    expect(first).toContain("billing_credit_lots_workspace_sequence");
    expect(first).not.toContain("TEMP B-TREE");

    const next = explaining(db, BILLING_LOTS_PAGE_CURSOR_SQL, ["ws-acme", 4, 26]);
    expect(next).toContain("billing_credit_lots_workspace_sequence");
    expect(next).not.toContain("TEMP B-TREE");
  });

  test("returns a bounded page and a next cursor only when more rows exist", async () => {
    const db = lotsFixture();
    const page = await listBillingLotsPage(db, "ws-acme", {
      limit: 2,
      cursor: null,
      status: "all",
    });
    expect(page.items.map((row) => row.id)).toEqual(["lot-5", "lot-4"]);
    expect(page.nextCursor).not.toBeNull();

    const next = await listBillingLotsPage(db, "ws-acme", {
      limit: 2,
      cursor: { sequence: 4 },
      status: "all",
    });
    expect(next.items.map((row) => row.id)).toEqual(["lot-3", "lot-2"]);
    expect(next.nextCursor).not.toBeNull();
  });

  test("parseBillingLotsPage accepts the served page shape", async () => {
    const db = lotsFixture();
    const res = await call(db, "/ws-acme/api/billing/lots");
    expect(res.status).toBe(200);
    const parsed = parseBillingLotsPage(await res.json());
    expect(parsed).not.toBeNull();
    expect(parsed!.items.map((row) => row.id)).toEqual([
      "lot-5",
      "lot-4",
      "lot-3",
      "lot-2",
      "lot-1",
    ]);
    expect(parsed!.nextCursor).toBeNull();
  });
});
