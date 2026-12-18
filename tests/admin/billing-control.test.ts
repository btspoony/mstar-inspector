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

    const member = await adminRequest(db, "/api/workspaces/ws-1/billing", {
      method: "GET",
      login: MEMBER,
    });
    expect(member.status).toBe(404);

    const unknown = await adminRequest(db, "/api/workspaces/missing/billing", { method: "GET" });
    expect(unknown.status).toBe(404);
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
