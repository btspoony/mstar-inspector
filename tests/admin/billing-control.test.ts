import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "billing", "control", "secret", "32-bytes!"].join("-");
const OPERATOR = "Operator";
const OPERATOR_KEY = OPERATOR.toLowerCase();
const MEMBER = "member";

function insertUser(db: TestD1, login: string): void {
  db.raw
    .prepare(
      "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    )
    .run(crypto.randomUUID(), login, new Date().toISOString());
}

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} } as unknown as Env["IDEMPOTENCY_KV"],
    GITHUB_OAUTH_CLIENT_ID: "client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "client-secret",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DEPLOYMENT_MODE: "saas",
    PLATFORM_OPERATORS: OPERATOR_KEY,
    DB: db,
  } as unknown as Env;
}

async function adminRequest(
  db: TestD1,
  path: string,
  init: { method: "GET" | "POST" | "PATCH"; body?: unknown; login?: string | null },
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
    envFor(db),
  );
}

describe("retired admin catalog pricing and publish routes", () => {
  test("the removed plan pricing and catalog publish routes answer 404", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    for (const request of [
      { path: "/api/billing/plans", method: "GET" as const },
      { path: "/api/billing/catalog/publish", method: "POST" as const, body: { confirm: true } },
      { path: "/api/billing/plans/pro/pricing", method: "PATCH" as const, body: { monthlyPriceCents: 1200 } },
    ]) {
      const res = await adminRequest(db, request.path, request);
      expect(res.status, request.path).toBe(404);
    }
    const snapshots = db.raw
      .query("SELECT COUNT(*) AS count FROM billing_catalog_versions")
      .get() as { count: number };
    expect(snapshots.count).toBe(0);
  });
});

describe("GET /_internal_admin/api/workspaces/:id/billing", () => {
  test("returns the read-only troubleshooting view for operators only", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertUser(db, MEMBER);
    const ts = "2026-11-15T00:00:00.000Z";
    db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES ('ws-1', 'acme', 'Acme', NULL, ?, NULL)",
      )
      .run(ts);
    db.raw
      .prepare(
        "INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at) VALUES ('ws-1', 'pro', 'active', ?, ?)",
      )
      .run(ts, ts);
    db.raw
      .prepare(
        `INSERT INTO billing_credit_lots
           (id, workspace_id, source, granted_micros, remaining_micros, expires_at, sequence, catalog_version_id, source_ref, created_at)
         VALUES ('lot-1', 'ws-1', 'comp', 1000000, 750000, NULL, 1, NULL, NULL, ?)`,
      )
      .run(ts);
    db.raw
      .prepare(
        `INSERT INTO billing_credit_entries
           (id, workspace_id, lot_id, kind, amount_micros, review_id, seq, execution_token, catalog_version_id, created_at)
         VALUES ('entry-1', 'ws-1', 'lot-1', 'grant', 1000000, NULL, NULL, NULL, NULL, ?)`,
      )
      .run(ts);
    db.raw
      .prepare(
        `INSERT INTO billing_events
           (source, source_event_id, workspace_id, sequence, type, occurred_at, effective_at, payload, payload_hash, outcome, received_at)
         VALUES ('operator', 'evt-1', 'ws-1', 1, 'credit.comp_granted', ?, ?, '{}', 'hash-1', 'applied', ?)`,
      )
      .run(ts, ts, ts);

    const res = await adminRequest(db, "/api/workspaces/ws-1/billing", { method: "GET" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      workspace: { id: string; name: string; slug: string };
      plan: { id: string; name: string };
      subscription: { status: string; paymentStatus: string };
      projection: unknown;
      lots: Array<{
        id: string;
        source: string;
        grantedMicros: number;
        remainingMicros: number;
        expiresAt: string | null;
        createdAt: string;
      }>;
      ledger: Array<{
        id: string;
        lotId: string | null;
        lotSource: string | null;
        kind: string;
        amountMicros: number;
      }>;
      inbox: Array<{ source: string; sourceEventId: string; type: string; outcome: string }>;
      deferred: unknown[];
      pagination: {
        lots: { page: number; limit: number; total: number; pageCount: number };
        ledger: { page: number; limit: number; total: number; pageCount: number };
        inbox: { page: number; limit: number; total: number; pageCount: number };
      };
      totals: { lots: number; ledger: number; inbox: number; deferred: number };
    };
    expect(body.workspace).toEqual({ id: "ws-1", name: "Acme", slug: "acme" });
    expect(body.plan).toEqual({ id: "pro", name: "Pro" });
    expect(body.subscription).toMatchObject({ status: "active", paymentStatus: "current" });
    expect(body.projection).toBeNull();
    expect(body.lots).toEqual([
      {
        id: "lot-1",
        source: "comp",
        grantedMicros: 1_000_000,
        remainingMicros: 750_000,
        expiresAt: null,
        createdAt: ts,
      },
    ]);
    expect(body.ledger).toMatchObject([
      { id: "entry-1", lotId: "lot-1", lotSource: "comp", kind: "grant", amountMicros: 1_000_000 },
    ]);
    expect(body.inbox).toMatchObject([
      { source: "operator", sourceEventId: "evt-1", type: "credit.comp_granted", outcome: "applied" },
    ]);
    expect(body.deferred).toEqual([]);
    expect(body.pagination).toEqual({
      lots: { page: 1, limit: 50, total: 1, pageCount: 1 },
      ledger: { page: 1, limit: 50, total: 1, pageCount: 1 },
      inbox: { page: 1, limit: 50, total: 1, pageCount: 1 },
    });
    expect(body.totals).toEqual({ lots: 1, ledger: 1, inbox: 1, deferred: 0 });

    const member = await adminRequest(db, "/api/workspaces/ws-1/billing", {
      method: "GET",
      login: MEMBER,
    });
    expect(member.status).toBe(404);

    const unknown = await adminRequest(db, "/api/workspaces/missing/billing", { method: "GET" });
    expect(unknown.status).toBe(404);
  });
});

type PagedBillingBody = {
  lots: Array<{ id: string }>;
  ledger: Array<{ id: string }>;
  inbox: Array<{ source: string; sourceEventId: string; sequence: number; type: string; outcome: string }>;
  deferred: Array<{ source: string; sourceEventId: string; dueAt: string }>;
  pagination: {
    lots: { page: number; limit: number; total: number; pageCount: number };
    ledger: { page: number; limit: number; total: number; pageCount: number };
    inbox: { page: number; limit: number; total: number; pageCount: number };
  };
  totals: { lots: number; ledger: number; inbox: number; deferred: number };
};

const PAGED_ROWS = 125;

function capturingDb(db: TestD1): { db: TestD1; sqls: string[] } {
  const sqls: string[] = [];
  return {
    db: {
      ...db,
      prepare(query: string) {
        sqls.push(query);
        return db.prepare(query);
      },
    },
    sqls,
  };
}

function seedPagedBilling(): TestD1 {
  const db = createMigratedTestD1();
  insertUser(db, OPERATOR);
  insertUser(db, MEMBER);
  const ts = "2026-11-15T00:00:00.000Z";
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES ('ws-paged', 'paged', 'Paged', NULL, ?, NULL)",
    )
    .run(ts);
  db.raw
    .prepare(
      "INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at) VALUES ('ws-paged', 'pro', 'active', ?, ?)",
    )
    .run(ts, ts);

  const stamp = (index: number) => new Date(Date.UTC(2026, 10, 15, 0, 0, index)).toISOString();
  const insertLot = db.raw.prepare(
    `INSERT INTO billing_credit_lots
       (id, workspace_id, source, granted_micros, remaining_micros, expires_at, sequence, catalog_version_id, source_ref, created_at)
     VALUES (?, 'ws-paged', 'comp', 1000000, 1000000, NULL, ?, NULL, NULL, ?)`,
  );
  const insertEntry = db.raw.prepare(
    `INSERT INTO billing_credit_entries
       (id, workspace_id, lot_id, kind, amount_micros, review_id, seq, execution_token, catalog_version_id, created_at)
     VALUES (?, 'ws-paged', ?, 'adjust', 1000, NULL, NULL, NULL, NULL, ?)`,
  );
  const insertEvent = db.raw.prepare(
    `INSERT INTO billing_events
       (source, source_event_id, workspace_id, sequence, type, occurred_at, effective_at, payload, payload_hash, outcome, received_at)
     VALUES (?, ?, 'ws-paged', ?, ?, ?, ?, '{}', ?, ?, ?)`,
  );
  const insertDeferred = db.raw.prepare(
    `INSERT INTO billing_deferred_events
       (source, source_event_id, workspace_id, due_at, applied_at, superseded_at)
     VALUES (?, ?, 'ws-paged', ?, NULL, NULL)`,
  );

  for (let index = 1; index <= PAGED_ROWS; index += 1) {
    const at = stamp(index);
    const padded = String(index).padStart(3, "0");
    insertLot.run(`lot-${padded}`, index, at);
    insertEntry.run(`entry-${padded}`, `lot-${padded}`, at);
    const source = index % 3 === 0 ? "gateway" : index % 3 === 1 ? "operator" : "system";
    const type = index % 5 === 0 ? "credit.comp_granted" : index % 7 === 0 ? "subscription.paid" : "review.consumed";
    const deferred = index === 20 || index === 40 || index === 80;
    const outcome = deferred ? "deferred" : index % 3 === 0 ? "ignored_stale" : "applied";
    const eventId = `evt-${padded}`;
    insertEvent.run(source, eventId, index, type, at, at, `hash-${padded}`, outcome, at);
    if (deferred) insertDeferred.run(source, eventId, at);
  }
  return db;
}

describe("GET /_internal_admin/api/workspaces/:id/billing paging", () => {
  test("pages 125 lots, ledger entries and inbox events to the last page with accurate totals", async () => {
    const db = seedPagedBilling();
    const seen = { lots: [] as string[], ledger: [] as string[], inbox: [] as string[] };

    for (let page = 1; page <= 5; page += 1) {
      const res = await adminRequest(
        db,
        `/api/workspaces/ws-paged/billing?lotsPage=${page}&ledgerPage=${page}&inboxPage=${page}&limit=25`,
        { method: "GET" },
      );
      expect(res.status, `page ${page}`).toBe(200);
      const body = (await res.json()) as PagedBillingBody;
      expect(body.lots).toHaveLength(25);
      expect(body.ledger).toHaveLength(25);
      expect(body.inbox).toHaveLength(25);
      expect(body.pagination).toEqual({
        lots: { page, limit: 25, total: 125, pageCount: 5 },
        ledger: { page, limit: 25, total: 125, pageCount: 5 },
        inbox: { page, limit: 25, total: 125, pageCount: 5 },
      });
      expect(body.totals).toEqual({ lots: 125, ledger: 125, inbox: 125, deferred: 3 });
      expect(body.deferred.map((row) => row.sourceEventId)).toEqual(["evt-020", "evt-040", "evt-080"]);
      seen.lots.push(...body.lots.map((row) => row.id));
      seen.ledger.push(...body.ledger.map((row) => row.id));
      seen.inbox.push(...body.inbox.map((row) => row.sourceEventId));
    }

    expect(seen.lots).toHaveLength(125);
    expect(new Set(seen.lots).size).toBe(125);
    expect(seen.lots[0]).toBe("lot-125");
    expect(seen.lots.at(-1)).toBe("lot-001");
    expect(seen.ledger).toHaveLength(125);
    expect(new Set(seen.ledger).size).toBe(125);
    expect(seen.ledger[0]).toBe("entry-125");
    expect(seen.ledger.at(-1)).toBe("entry-001");
    expect(seen.inbox).toHaveLength(125);
    expect(new Set(seen.inbox).size).toBe(125);
    expect(seen.inbox[0]).toBe("evt-125");
    expect(seen.inbox.at(-1)).toBe("evt-001");

    const past = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?lotsPage=6&ledgerPage=6&inboxPage=6&limit=25",
      { method: "GET" },
    );
    expect(past.status).toBe(200);
    const pastBody = (await past.json()) as PagedBillingBody;
    expect(pastBody.lots).toEqual([]);
    expect(pastBody.ledger).toEqual([]);
    expect(pastBody.inbox).toEqual([]);
    expect(pastBody.pagination).toEqual({
      lots: { page: 6, limit: 25, total: 125, pageCount: 5 },
      ledger: { page: 6, limit: 25, total: 125, pageCount: 5 },
      inbox: { page: 6, limit: 25, total: 125, pageCount: 5 },
    });
    expect(pastBody.deferred).toHaveLength(3);
    expect(pastBody.totals).toEqual({ lots: 125, ledger: 125, inbox: 125, deferred: 3 });
  });

  test("section pages are independent and deferred events stay pinned above inbox paging", async () => {
    const db = seedPagedBilling();
    const res = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?lotsPage=1&ledgerPage=2&inboxPage=3&limit=10",
      { method: "GET" },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as PagedBillingBody;
    expect(body.lots.map((row) => row.id)[0]).toBe("lot-125");
    expect(body.lots.map((row) => row.id).at(-1)).toBe("lot-116");
    expect(body.ledger.map((row) => row.id)[0]).toBe("entry-115");
    expect(body.ledger.map((row) => row.id).at(-1)).toBe("entry-106");
    expect(body.inbox.map((row) => row.sourceEventId)[0]).toBe("evt-105");
    expect(body.inbox.map((row) => row.sourceEventId).at(-1)).toBe("evt-096");
    expect(body.pagination).toEqual({
      lots: { page: 1, limit: 10, total: 125, pageCount: 13 },
      ledger: { page: 2, limit: 10, total: 125, pageCount: 13 },
      inbox: { page: 3, limit: 10, total: 125, pageCount: 13 },
    });
    expect(body.deferred.map((row) => row.sourceEventId)).toEqual(["evt-020", "evt-040", "evt-080"]);
    expect(body.totals).toEqual({ lots: 125, ledger: 125, inbox: 125, deferred: 3 });
  });

  test("filters inbox by outcome and case-insensitive trimmed search", async () => {
    const db = seedPagedBilling();

    const deferred = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?inboxOutcome=deferred&limit=10&inboxPage=1",
      { method: "GET" },
    );
    expect(deferred.status).toBe(200);
    const deferredBody = (await deferred.json()) as PagedBillingBody;
    expect(deferredBody.inbox.map((row) => row.sourceEventId)).toEqual(["evt-080", "evt-040", "evt-020"]);
    expect(deferredBody.pagination.inbox).toEqual({ page: 1, limit: 10, total: 3, pageCount: 1 });
    expect(deferredBody.totals).toEqual({ lots: 125, ledger: 125, inbox: 3, deferred: 3 });
    expect(deferredBody.deferred).toHaveLength(3);

    const stale = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?inboxOutcome=ignored_stale&limit=50",
      { method: "GET" },
    );
    expect(stale.status).toBe(200);
    const staleBody = (await stale.json()) as PagedBillingBody;
    expect(staleBody.inbox).toHaveLength(41);
    expect(staleBody.inbox.every((row) => row.outcome === "ignored_stale")).toBe(true);
    expect(staleBody.pagination.inbox).toEqual({ page: 1, limit: 50, total: 41, pageCount: 1 });

    const byType = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?inboxQuery=%20comp_granted%20&limit=50",
      { method: "GET" },
    );
    expect(byType.status).toBe(200);
    const byTypeBody = (await byType.json()) as PagedBillingBody;
    expect(byTypeBody.inbox).toHaveLength(25);
    expect(byTypeBody.inbox.every((row) => row.type === "credit.comp_granted")).toBe(true);
    expect(byTypeBody.pagination.inbox).toEqual({ page: 1, limit: 50, total: 25, pageCount: 1 });

    const bySource = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?inboxQuery=GATEWAY",
      { method: "GET" },
    );
    expect(bySource.status).toBe(200);
    const bySourceBody = (await bySource.json()) as PagedBillingBody;
    expect(bySourceBody.inbox).toHaveLength(41);
    expect(bySourceBody.inbox.every((row) => row.source === "gateway")).toBe(true);
    expect(bySourceBody.pagination.inbox.total).toBe(41);

    const byEventId = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?inboxQuery=EVT-120",
      { method: "GET" },
    );
    expect(byEventId.status).toBe(200);
    const byEventIdBody = (await byEventId.json()) as PagedBillingBody;
    expect(byEventIdBody.inbox.map((row) => row.sourceEventId)).toEqual(["evt-120"]);
    expect(byEventIdBody.pagination.inbox.total).toBe(1);

    const combined = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?inboxOutcome=deferred&inboxQuery=%20CREDIT%20",
      { method: "GET" },
    );
    expect(combined.status).toBe(200);
    const combinedBody = (await combined.json()) as PagedBillingBody;
    expect(combinedBody.inbox.map((row) => row.sourceEventId)).toEqual(["evt-080", "evt-040", "evt-020"]);
    expect(combinedBody.inbox.every((row) => row.outcome === "deferred" && row.type === "credit.comp_granted")).toBe(true);
    expect(combinedBody.pagination.inbox.total).toBe(3);

    const blank = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?inboxQuery=%20%20",
      { method: "GET" },
    );
    expect(blank.status).toBe(200);
    expect(((await blank.json()) as PagedBillingBody).pagination.inbox.total).toBe(125);

    const literalPercent = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?inboxQuery=%25&limit=50",
      { method: "GET" },
    );
    expect(literalPercent.status).toBe(200);
    const literalPercentBody = (await literalPercent.json()) as PagedBillingBody;
    expect(literalPercentBody.inbox).toEqual([]);
    expect(literalPercentBody.pagination.inbox).toEqual({ page: 1, limit: 50, total: 0, pageCount: 0 });
    expect(literalPercentBody.totals.inbox).toBe(0);

    const literalUnderscore = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?inboxQuery=_&limit=50",
      { method: "GET" },
    );
    expect(literalUnderscore.status).toBe(200);
    const literalUnderscoreBody = (await literalUnderscore.json()) as PagedBillingBody;
    expect(literalUnderscoreBody.inbox).toHaveLength(25);
    expect(
      literalUnderscoreBody.inbox.every((row) => row.type === "credit.comp_granted"),
    ).toBe(true);
    expect(literalUnderscoreBody.pagination.inbox).toEqual({
      page: 1,
      limit: 50,
      total: 25,
      pageCount: 1,
    });
  });

  test("treats percent and underscore in inbox search as literal characters", async () => {
    const db = seedPagedBilling();
    const ts = "2026-11-15T00:00:00.000Z";
    db.raw
      .prepare(
        `INSERT INTO billing_events
           (source, source_event_id, workspace_id, sequence, type, occurred_at, effective_at, payload, payload_hash, outcome, received_at)
         VALUES ('gateway', 'evt-%-literal', 'ws-paged', 126, 'review.consumed', ?, ?, '{}', 'hash-literal', 'applied', ?)`,
      )
      .run(ts, ts, ts);

    const byPercent = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?inboxQuery=%25&limit=50",
      { method: "GET" },
    );
    expect(byPercent.status).toBe(200);
    const byPercentBody = (await byPercent.json()) as PagedBillingBody;
    expect(byPercentBody.inbox.map((row) => row.sourceEventId)).toEqual(["evt-%-literal"]);
    expect(byPercentBody.pagination.inbox.total).toBe(1);

    const byUnderscore = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?inboxQuery=_&limit=50",
      { method: "GET" },
    );
    expect(byUnderscore.status).toBe(200);
    const byUnderscoreBody = (await byUnderscore.json()) as PagedBillingBody;
    expect(byUnderscoreBody.inbox).toHaveLength(25);
    expect(byUnderscoreBody.inbox.every((row) => row.type === "credit.comp_granted")).toBe(true);
    expect(byUnderscoreBody.pagination.inbox.total).toBe(25);

    const byExactWildcardMix = await adminRequest(
      db,
      "/api/workspaces/ws-paged/billing?inboxQuery=evt-%25-literal&limit=50",
      { method: "GET" },
    );
    expect(byExactWildcardMix.status).toBe(200);
    expect(((await byExactWildcardMix.json()) as PagedBillingBody).inbox.map((row) => row.sourceEventId)).toEqual([
      "evt-%-literal",
    ]);
  });

  test("searches inbox by sequence substring while preserving opaque event ID lookup", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    const ts = "2026-11-15T00:00:00.000Z";
    db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES ('ws-opaque', 'opaque', 'Opaque', NULL, ?, NULL)",
      )
      .run(ts);
    db.raw
      .prepare(
        "INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at) VALUES ('ws-opaque', 'pro', 'active', ?, ?)",
      )
      .run(ts, ts);
    db.raw
      .prepare(
        `INSERT INTO billing_events
           (source, source_event_id, workspace_id, sequence, type, occurred_at, effective_at, payload, payload_hash, outcome, received_at)
         VALUES ('gateway', 'evt-9f3a1c', 'ws-opaque', 121, 'subscription.paid', ?, ?, '{}', 'hash-opaque', 'applied', ?)`,
      )
      .run(ts, ts, ts);

    const bySequence = await adminRequest(
      db,
      "/api/workspaces/ws-opaque/billing?inboxQuery=121&limit=100",
      { method: "GET" },
    );
    expect(bySequence.status).toBe(200);
    const bySequenceBody = (await bySequence.json()) as PagedBillingBody;
    expect(bySequenceBody.inbox.map((row) => row.sourceEventId)).toEqual(["evt-9f3a1c"]);
    expect(bySequenceBody.inbox[0]!.sequence).toBe(121);
    expect(bySequenceBody.pagination.inbox.total).toBe(1);

    const byEventId = await adminRequest(
      db,
      "/api/workspaces/ws-opaque/billing?inboxQuery=evt-9f3a1c&limit=100",
      { method: "GET" },
    );
    expect(byEventId.status).toBe(200);
    const byEventIdBody = (await byEventId.json()) as PagedBillingBody;
    expect(byEventIdBody.inbox.map((row) => row.sourceEventId)).toEqual(["evt-9f3a1c"]);
    expect(byEventIdBody.pagination.inbox.total).toBe(1);

    const bySubstring = await adminRequest(
      db,
      "/api/workspaces/ws-opaque/billing?inboxQuery=21&limit=100",
      { method: "GET" },
    );
    expect(bySubstring.status).toBe(200);
    const bySubstringBody = (await bySubstring.json()) as PagedBillingBody;
    expect(bySubstringBody.inbox.map((row) => row.sourceEventId)).toEqual(["evt-9f3a1c"]);
    expect(bySubstringBody.pagination.inbox.total).toBe(1);
  });

  test("invalid paging and filters answer 400 before any billing list read", async () => {
    const db = seedPagedBilling();
    const invalid: Array<[string, string]> = [
      ["limit=0", "limit must be an integer in 1..100"],
      ["limit=101", "limit must be an integer in 1..100"],
      ["limit=1.5", "limit must be an integer in 1..100"],
      ["limit=abc", "limit must be an integer in 1..100"],
      ["limit=", "limit must be an integer in 1..100"],
      ["lotsPage=0", "lotsPage must be a positive integer"],
      ["lotsPage=-1", "lotsPage must be a positive integer"],
      ["lotsPage=abc", "lotsPage must be a positive integer"],
      ["lotsPage=1.5", "lotsPage must be a positive integer"],
      ["lotsPage=9007199254740992", "lotsPage must be a positive integer"],
      ["lotsPage=9007199254740991&limit=100", "lotsPage is out of range for limit 100"],
      ["ledgerPage=0", "ledgerPage must be a positive integer"],
      ["ledgerPage=9007199254740991&limit=100", "ledgerPage is out of range for limit 100"],
      ["inboxPage=0", "inboxPage must be a positive integer"],
      ["inboxPage=9007199254740991&limit=100", "inboxPage is out of range for limit 100"],
      ["inboxOutcome=unknown", "inboxOutcome must be one of applied, ignored_stale, deferred"],
      ["inboxOutcome=", "inboxOutcome must be one of applied, ignored_stale, deferred"],
      [`inboxQuery=${"a".repeat(201)}`, "inboxQuery must be 200 characters or fewer"],
    ];
    for (const [query, error] of invalid) {
      const captured = capturingDb(db);
      const res = await adminRequest(captured.db, `/api/workspaces/ws-paged/billing?${query}`, {
        method: "GET",
      });
      expect(res.status, query).toBe(400);
      expect(await res.json()).toEqual({ error });
      expect(
        captured.sqls.some((sql) =>
          /billing_credit_lots|billing_credit_entries|billing_events|billing_deferred_events/.test(sql),
        ),
        query,
      ).toBe(false);
    }
  });

  test("keeps operator-only 404 and never mutates billing state", async () => {
    const db = seedPagedBilling();
    const tables = [
      "billing_credit_lots",
      "billing_credit_entries",
      "billing_events",
      "billing_deferred_events",
      "workspace_billing_projection",
      "workspaces",
      "workspace_subscriptions",
    ];
    const snapshot = () => ({
      changes: (db.raw.query("SELECT total_changes() AS n").get() as { n: number }).n,
      counts: Object.fromEntries(
        tables.map((table) => [
          table,
          (db.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
        ]),
      ),
    });
    const before = snapshot();

    expect(
      (await adminRequest(db, "/api/workspaces/ws-paged/billing?lotsPage=2&limit=25", { method: "GET" })).status,
    ).toBe(200);
    expect(
      (await adminRequest(db, "/api/workspaces/ws-paged/billing?limit=10", { method: "GET", login: MEMBER })).status,
    ).toBe(404);
    expect(
      (await adminRequest(db, "/api/workspaces/ws-paged/billing?limit=10", { method: "GET", login: null })).status,
    ).toBe(404);
    expect(
      (await adminRequest(db, "/api/workspaces/ws-paged/billing?limit=0", { method: "GET", login: MEMBER })).status,
    ).toBe(404);
    expect(
      (await adminRequest(db, "/api/workspaces/ws-missing/billing?limit=10", { method: "GET" })).status,
    ).toBe(404);
    expect(
      (await adminRequest(db, "/api/workspaces/ws-paged/billing?limit=101", { method: "GET" })).status,
    ).toBe(400);

    expect(snapshot()).toEqual(before);
  });
});

describe("POST /_internal_admin/api/workspaces/:id/credit-grants", () => {
  test("an identical retry with the same intent key returns the same grant and conflicting facts are refused", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES ('ws-1', 'acme', 'Acme', NULL, ?, NULL)",
      )
      .run("2026-10-01T00:00:00.000Z");

    const first = await adminRequest(db, "/api/workspaces/ws-1/credit-grants", {
      method: "POST",
      body: { amountMicros: 1_000_000, reason: "manual adjustment", intentKey: "grant-intent-0001" },
    });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { grantId: string };

    const retry = await adminRequest(db, "/api/workspaces/ws-1/credit-grants", {
      method: "POST",
      body: { amountMicros: 1_000_000, reason: "manual adjustment", intentKey: "grant-intent-0001" },
    });
    expect(retry.status).toBe(201);
    expect(await retry.json()).toMatchObject({ grantId: firstBody.grantId });

    const lots = db.raw
      .query("SELECT COUNT(*) AS count FROM billing_credit_lots WHERE workspace_id = 'ws-1' AND source = 'comp'")
      .get() as { count: number };
    expect(lots.count).toBe(1);

    const conflict = await adminRequest(db, "/api/workspaces/ws-1/credit-grants", {
      method: "POST",
      body: { amountMicros: 2_000_000, reason: "manual adjustment", intentKey: "grant-intent-0001" },
    });
    expect(conflict.status).toBe(409);
  });
});
