import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { readBillingCatalogFeed } from "../../src/store/billing-catalog";
import { previewBillingCatalogPublish, publishBillingCatalog } from "../../src/admin/billing-catalog";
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

async function errorCode(res: Response): Promise<string> {
  const body = (await res.json()) as { error?: unknown };
  return typeof body.error === "string" ? body.error : "";
}

async function previewDigest(db: TestD1, body: Record<string, unknown> = {}): Promise<string> {
  const res = await adminRequest(db, "/api/billing/catalog/publish", {
    method: "POST",
    body: { ...body, dryRun: true },
  });
  const parsed = (await res.json()) as { previewDigest?: unknown };
  if (res.status !== 200 || typeof parsed.previewDigest !== "string") {
    throw new Error(`preview failed with ${res.status}`);
  }
  return parsed.previewDigest;
}

function snapshotCount(db: TestD1): number {
  return (
    db.raw
      .query("SELECT COUNT(*) AS count FROM billing_catalog_versions")
      .get() as { count: number }
  ).count;
}

function proPrice(db: TestD1): number | null {
  const row = db.raw
    .query("SELECT monthly_price_cents FROM plans WHERE id = 'pro'")
    .get() as { monthly_price_cents: number | null };
  return row.monthly_price_cents;
}

function audits(db: TestD1): Array<{ action: string; actor_login: string; target_id: string }> {
  return db.raw
    .query("SELECT action, actor_login, target_id FROM platform_audit_events ORDER BY rowid")
    .all() as Array<{ action: string; actor_login: string; target_id: string }>;
}

describe("PATCH /_internal_admin/api/billing/plans/:id/pricing", () => {
  test("non-operators and signed-out callers see the indistinguishable 404", async () => {
    const db = createMigratedTestD1();
    insertUser(db, MEMBER);
    for (const login of [MEMBER, null] as const) {
      const res = await adminRequest(db, "/api/billing/plans/pro/pricing", {
        method: "PATCH",
        body: { monthlyPriceCents: 1200 },
        login,
      });
      expect(res.status).toBe(404);
    }
    expect(proPrice(db)).toBeNull();
  });

  test("validates the plan and the price before writing anything", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);

    const negative = await adminRequest(db, "/api/billing/plans/pro/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: -1 },
    });
    expect(negative.status).toBe(400);

    const fractional = await adminRequest(db, "/api/billing/plans/pro/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 12.5 },
    });
    expect(fractional.status).toBe(400);

    const unknown = await adminRequest(db, "/api/billing/plans/missing/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 1200 },
    });
    expect(unknown.status).toBe(404);

    const operatorOnly = await adminRequest(db, "/api/billing/plans/unlimited/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 1200 },
    });
    expect(operatorOnly.status).toBe(409);
    expect(await errorCode(operatorOnly)).toBe("billing_plan_not_sellable");
    expect(proPrice(db)).toBeNull();
    expect(audits(db)).toEqual([]);
  });

  test("sets the current environment's price before freeze and records an audit row", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    const res = await adminRequest(db, "/api/billing/plans/pro/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 1200 },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ planId: "pro", monthlyPriceCents: 1200 });
    expect(proPrice(db)).toBe(1200);
    expect(audits(db)).toEqual([
      { action: "billing.plan_price.set", actor_login: OPERATOR, target_id: "pro" },
    ]);
  });
});

describe("POST /_internal_admin/api/billing/catalog/publish", () => {
  test("refuses unpriced sellable plans and never writes a snapshot", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);

    const dryRun = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { dryRun: true },
    });
    expect(dryRun.status).toBe(409);
    expect(await dryRun.json()).toEqual({ error: "billing_plan_unpriced", planId: "pro" });

    const single = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { planId: "pro", confirm: true, previewDigest: "0".repeat(64) },
    });
    expect(single.status).toBe(409);
    expect(await errorCode(single)).toBe("billing_plan_unpriced");
    expect(snapshotCount(db)).toBe(0);
  });

  test("a priced single plan previews without writing and needs confirmation to publish", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    const priced = await adminRequest(db, "/api/billing/plans/pro/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 1200 },
    });
    expect(priced.status).toBe(200);

    const preview = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { planId: "pro", dryRun: true },
    });
    expect(preview.status).toBe(200);
    const previewBody = (await preview.json()) as {
      dryRun: boolean;
      previewDigest: string;
      plans: Array<{ planId: string; willPublish: boolean; priceCents: number }>;
    };
    expect(previewBody.dryRun).toBe(true);
    expect(previewBody.previewDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(previewBody.plans).toMatchObject([
      { planId: "pro", willPublish: true, priceCents: 1200 },
    ]);
    expect(snapshotCount(db)).toBe(0);

    const unconfirmed = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { planId: "pro" },
    });
    expect(unconfirmed.status).toBe(400);
    expect(await errorCode(unconfirmed)).toBe("confirmation_required");
    const missingPreview = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { planId: "pro", confirm: true },
    });
    expect(missingPreview.status).toBe(400);
    expect(await errorCode(missingPreview)).toBe("preview_required");
    expect(snapshotCount(db)).toBe(0);
  });

  test("publishes idempotently, freezes the plan row and makes the feed readable", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    await adminRequest(db, "/api/billing/plans/pro/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 1200 },
    });

    const previewDigestValue = await previewDigest(db);
    const first = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { confirm: true, previewDigest: previewDigestValue },
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      dryRun: boolean;
      plans: Array<{ planId: string; catalogVersionId: string; priceCents: number }>;
    };
    expect(firstBody.dryRun).toBe(false);
    expect(firstBody.plans.map((plan) => plan.planId)).toEqual(["free", "pro"]);
    expect(firstBody.plans.find((plan) => plan.planId === "pro")?.priceCents).toBe(1200);
    expect(snapshotCount(db)).toBe(2);

    const feed = await readBillingCatalogFeed(db, new Date());
    expect(feed.map((plan) => plan.planId)).toEqual(["free", "pro"]);
    expect(feed.find((plan) => plan.planId === "pro")?.priceCents).toBe(1200);

    const secondDigest = await previewDigest(db);
    const second = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { confirm: true, previewDigest: secondDigest },
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      plans: Array<{ planId: string; catalogVersionId: string }>;
    };
    expect(secondBody.plans.map((plan) => plan.catalogVersionId)).toEqual(
      firstBody.plans.map((plan) => plan.catalogVersionId),
    );
    expect(snapshotCount(db)).toBe(2);

    const frozen = await adminRequest(db, "/api/billing/plans/pro/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 9900 },
    });
    expect(frozen.status).toBe(409);
    expect(await errorCode(frozen)).toBe("billing_plan_frozen");
    expect(proPrice(db)).toBe(1200);

    expect(audits(db).map((row) => row.action)).toEqual([
      "billing.plan_price.set",
      "billing.catalog.publish",
      "billing.catalog.publish",
    ]);
  });

  test("a single free publication still works while pro is unpriced", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    const freeDigest = await previewDigest(db, { planId: "free" });
    const free = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { planId: "free", confirm: true, previewDigest: freeDigest },
    });
    expect(free.status).toBe(200);
    expect(snapshotCount(db)).toBe(1);

    const notSellable = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { planId: "unlimited", confirm: true, previewDigest: "0".repeat(64) },
    });
    expect(notSellable.status).toBe(409);
    expect(await errorCode(notSellable)).toBe("billing_plan_not_sellable");

    const unknown = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { planId: "missing", confirm: true, previewDigest: "0".repeat(64) },
    });
    expect(unknown.status).toBe(404);
  });

  test("GET /api/workspaces/:id/billing returns the read-only troubleshooting view", async () => {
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

  test("non-operators cannot publish", async () => {
    const db = createMigratedTestD1();
    insertUser(db, MEMBER);
    const res = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { confirm: true },
      login: MEMBER,
    });
    expect(res.status).toBe(404);
    expect(snapshotCount(db)).toBe(0);
  });
});

describe("GET /_internal_admin/api/billing/plans", () => {
  test("reports plan prices, frozen state and latest snapshot", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertUser(db, MEMBER);

    const before = await adminRequest(db, "/api/billing/plans", { method: "GET" });
    expect(before.status).toBe(200);
    const beforeBody = (await before.json()) as {
      plans: Array<{
        planId: string;
        monthlyPriceCents: number | null;
        includedMembers: number | null;
        frozen: boolean;
        snapshot: unknown;
      }>;
    };
    expect(beforeBody.plans.find((plan) => plan.planId === "pro")).toMatchObject({
      monthlyPriceCents: null,
      includedMembers: 5,
      frozen: false,
      snapshot: null,
    });
    expect(beforeBody.plans.find((plan) => plan.planId === "unlimited")).toMatchObject({
      includedMembers: null,
      frozen: false,
      snapshot: null,
    });

    await adminRequest(db, "/api/billing/plans/pro/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 1200 },
    });
    const digest = await previewDigest(db);
    await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { confirm: true, previewDigest: digest },
    });

    const after = await adminRequest(db, "/api/billing/plans", { method: "GET" });
    const afterBody = (await after.json()) as {
      plans: Array<{
        planId: string;
        monthlyPriceCents: number | null;
        frozen: boolean;
        snapshot: {
          catalogVersionId: string;
          effectiveFrom: string;
          priceCents: number | null;
        } | null;
      }>;
    };
    const pro = afterBody.plans.find((plan) => plan.planId === "pro");
    expect(pro).toMatchObject({ monthlyPriceCents: 1200, frozen: true });
    expect(pro?.snapshot?.priceCents).toBe(1200);
    expect(typeof pro?.snapshot?.catalogVersionId).toBe("string");
    expect(afterBody.plans.find((plan) => plan.planId === "free")).toMatchObject({
      monthlyPriceCents: 0,
      frozen: true,
    });
    expect(afterBody.plans.find((plan) => plan.planId === "unlimited")).toMatchObject({
      frozen: false,
      snapshot: null,
    });

    const member = await adminRequest(db, "/api/billing/plans", { method: "GET", login: MEMBER });
    expect(member.status).toBe(404);
  });

  test("refuses a stale preview after a price change without writing a snapshot", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    await adminRequest(db, "/api/billing/plans/pro/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 1200 },
    });
    const stale = await previewDigest(db, { planId: "pro" });
    await adminRequest(db, "/api/billing/plans/pro/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 9900 },
    });

    const refused = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { planId: "pro", confirm: true, previewDigest: stale },
    });
    expect(refused.status).toBe(409);
    expect(await errorCode(refused)).toBe("billing_catalog_preview_stale");
    expect(snapshotCount(db)).toBe(0);

    const fresh = await previewDigest(db, { planId: "pro" });
    expect(fresh).not.toBe(stale);
    const published = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { planId: "pro", confirm: true, previewDigest: fresh },
    });
    expect(published.status).toBe(200);
    const body = (await published.json()) as { plans: Array<{ priceCents: number }> };
    expect(body.plans[0]?.priceCents).toBe(9900);
  });

  test("comp grant retries with the same intent key return the same grant and conflicting facts are refused", async () => {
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

  test("a BYOK rate change invalidates the preview and writes no snapshot", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    await adminRequest(db, "/api/billing/plans/pro/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 1200 },
    });
    const digest = await previewDigest(db, { planId: "pro" });
    db.raw.prepare("UPDATE quota_profiles SET byok_rate_bps = 900").run();

    const refused = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { planId: "pro", confirm: true, previewDigest: digest },
    });
    expect(refused.status).toBe(409);
    expect(await errorCode(refused)).toBe("billing_catalog_preview_stale");
    expect(snapshotCount(db)).toBe(0);
  });

  test("an audit failure rolls back the publish batch", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    await adminRequest(db, "/api/billing/plans/pro/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 1200 },
    });
    const digest = await previewDigest(db, { planId: "pro" });
    db.raw
      .prepare(
        "CREATE TRIGGER fail_catalog_audit BEFORE INSERT ON platform_audit_events BEGIN SELECT RAISE(ABORT, 'audit failure'); END;",
      )
      .run();

    const failed = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { planId: "pro", confirm: true, previewDigest: digest },
    });
    expect(failed.status).toBe(500);
    expect(snapshotCount(db)).toBe(0);

    db.raw.prepare("DROP TRIGGER fail_catalog_audit").run();
    const retried = await adminRequest(db, "/api/billing/catalog/publish", {
      method: "POST",
      body: { planId: "pro", confirm: true, previewDigest: digest },
    });
    expect(retried.status).toBe(200);
    expect(snapshotCount(db)).toBe(1);
  });

  test("publish guard aborts the batch when the price changes before execution", async () => {
    const db = createMigratedTestD1();
    db.raw.prepare("UPDATE plans SET monthly_price_cents = 1200 WHERE id = 'pro'").run();
    const now = new Date();
    const preview = await previewBillingCatalogPublish(db, now, "pro");
    if (preview.kind !== "ok") throw new Error("preview failed");
    const racing = {
      prepare: (query: string) => db.prepare(query),
      batch: async (statements: Parameters<TestD1["batch"]>[0]) => {
        db.raw.prepare("UPDATE plans SET monthly_price_cents = 9900 WHERE id = 'pro'").run();
        return db.batch(statements);
      },
    };

    const outcome = await publishBillingCatalog(racing, now, {
      planId: "pro",
      previewDigest: preview.previewDigest,
      actorLogin: OPERATOR,
      auditId: crypto.randomUUID(),
    });
    expect(outcome).toEqual({ kind: "preview_stale" });
    expect(snapshotCount(db)).toBe(0);
    const auditCount = db.raw
      .query("SELECT COUNT(*) AS count FROM platform_audit_events")
      .get() as { count: number };
    expect(auditCount.count).toBe(0);
    expect(proPrice(db)).toBe(9900);
    expect(
      db.raw.query("SELECT COUNT(*) AS count FROM billing_catalog_versions WHERE plan_id = 'pro'").get(),
    ).toEqual({ count: 0 });
  });

  test("publish maps a same-key terms conflict fence to preview_stale", async () => {
    const db = createMigratedTestD1();
    db.raw.prepare("UPDATE plans SET monthly_price_cents = 1200 WHERE id = 'pro'").run();
    const now = new Date();
    const preview = await previewBillingCatalogPublish(db, now, "pro");
    if (preview.kind !== "ok") throw new Error("preview failed");
    const instant = now.toISOString();
    const racing = {
      prepare: (query: string) => db.prepare(query),
      batch: async (statements: Parameters<TestD1["batch"]>[0]) => {
        db.raw
          .prepare(
            `INSERT INTO billing_catalog_versions
               (id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
                shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
                byok_rate_bps, created_at)
             VALUES (?, 'pro', ?, 777, 5, NULL, 1, 1000000000, 0, 20, 500, ?)`,
          )
          .run(`pro:${instant}`, instant, instant);
        return db.batch(statements);
      },
    };

    const outcome = await publishBillingCatalog(racing, now, {
      planId: "pro",
      previewDigest: preview.previewDigest,
      actorLogin: OPERATOR,
      auditId: crypto.randomUUID(),
    });
    expect(outcome).toEqual({ kind: "preview_stale" });
    const snapshots = db.raw
      .query("SELECT COUNT(*) AS count FROM billing_catalog_versions WHERE plan_id = 'pro'")
      .get() as { count: number };
    expect(snapshots.count).toBe(1);
    const audits = db.raw
      .query("SELECT COUNT(*) AS count FROM platform_audit_events")
      .get() as { count: number };
    expect(audits.count).toBe(0);
  });

  test("a price audit failure rolls back the price update", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    db.raw
      .prepare(
        "CREATE TRIGGER fail_price_audit BEFORE INSERT ON platform_audit_events BEGIN SELECT RAISE(ABORT, 'audit failure'); END;",
      )
      .run();
    const res = await adminRequest(db, "/api/billing/plans/pro/pricing", {
      method: "PATCH",
      body: { monthlyPriceCents: 1200 },
    });
    expect(res.status).toBe(500);
    expect(proPrice(db)).toBeNull();
  });
});
