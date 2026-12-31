import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { BillingHandoffPayloadSchema } from "../../src/contracts/billing-wire";
import { APP_ROUTES } from "../../src/dashboard/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { ensureBillingCatalogSnapshot, quoteBillingPlan } from "../../src/store/billing-catalog";
import { rebuildWorkspaceBillingProjection } from "../../src/store/billing-projection";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "billing", "routes", "session", "32-bytes!"].join("-");
const GATEWAY_SECRET = "gateway-shared-secret-value";
const HANDOFF_URL = "https://gateway.example.com/api/billing/handoff";
const TS = "2026-10-01T00:00:00.000Z";
const PAID_PERIOD_END = "2099-01-01T00:00:00.000Z";

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    PLATFORM_OPERATORS: "support-bot",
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

function seedPack(
  db: TestD1,
  id: string,
  name: string,
  creditMicros: number,
  maxQuantity: number,
  sortOrder: number,
  active: 0 | 1,
  effectiveFrom: string,
  priceCents: number | null,
): void {
  seed(
    db,
    "INSERT OR IGNORE INTO billing_topup_packs (id, name, credit_micros, max_quantity, sort_order, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    name,
    creditMicros,
    maxQuantity,
    sortOrder,
    active,
    TS,
    TS,
  );
  seed(
    db,
    `INSERT INTO billing_topup_catalog_versions (
       id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    `${id}:${effectiveFrom}`,
    id,
    effectiveFrom,
    priceCents,
    creditMicros,
    maxQuantity,
    effectiveFrom,
  );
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

function seedMembership(
  db: TestD1,
  workspaceId: string,
  userId: string,
  role: "owner" | "admin" | "member",
): void {
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    workspaceId,
    userId,
    role,
    TS,
  );
}

/** One workspace per role, plus a second tenant the callers do not belong to. */
function fixture(): TestD1 {
  const db = createMigratedTestD1();
  seedWorkspace(db, "ws-acme", "acme");
  seedWorkspace(db, "ws-other", "other");
  seedMembership(db, "ws-acme", seedUser(db, "dana"), "owner");
  seedMembership(db, "ws-acme", seedUser(db, "aidan"), "admin");
  seedMembership(db, "ws-acme", seedUser(db, "frank"), "member");
  seedMembership(db, "ws-other", seedUser(db, "olga"), "owner");
  seed(
    db,
    "INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_start, current_period_end) VALUES ('ws-acme', 'pro', 'active', ?, ?, ?, ?)",
    TS,
    TS,
    TS,
    PAID_PERIOD_END,
  );
  return db;
}

function seedStagingTerms(db: TestD1, now: Date): void {
  const effective = new Date(now.getTime() - 60_000).toISOString();
  const row = db.raw.query("SELECT MAX(version) AS v FROM quota_profiles").get() as { v: number };
  seed(
    db,
    `INSERT INTO quota_profiles
       (id, version, effective_from, base_quick, base_standard, base_deep,
        rp_per_credit, byok_rate_bps, notes, created_at, created_by)
     VALUES ('quota-staging', ?, ?, 50, 100, 400, 100, 800, 'fixture', ?, 'fixture')`,
    row.v + 1,
    effective,
    effective,
  );
  seed(
    db,
    `INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES
       ('quota-staging', 'free', 1000), ('quota-staging', 'pro', 10000), ('quota-staging', 'unlimited', NULL)`,
  );
}

/** Publish one plan's snapshot at the current clock; optional price update first. */
async function publishPlan(db: TestD1, planId: string, priceCents?: number): Promise<void> {
  if (priceCents !== undefined) {
    seed(db, "UPDATE plans SET monthly_price_cents = ? WHERE id = ?", priceCents, planId);
  }
  const now = new Date();
  await ensureBillingCatalogSnapshot(db, planId, now.toISOString(), now);
}

async function call(
  db: TestD1,
  path: string,
  options: { login?: string | null; method?: string; body?: unknown; env?: Partial<Env> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.login !== null) {
    const login = options.login ?? "frank";
    headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  }
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return worker.fetch(
    new Request(`https://worker.local/dashboard${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
    withSpaAssets(envFor(db, options.env)),
  );
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return Array.from(new Uint8Array(sig), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type HandoffBody = {
  commandId: string;
  handoffUrl: string;
  payload: string;
  signature: string;
};

function decodeHandoff(body: HandoffBody): Record<string, unknown> {
  return JSON.parse(Buffer.from(body.payload, "base64url").toString("utf8")) as Record<string, unknown>;
}

function commandEnv(): Partial<Env> {
  return { BILLING_HANDOFF_URL: HANDOFF_URL, BILLING_GATEWAY_SECRET: GATEWAY_SECRET };
}

const INTENT = "intent-portal-0001";

async function post(
  db: TestD1,
  path: string,
  body: Record<string, unknown>,
  options: { login?: string; env?: Partial<Env> } = {},
): Promise<Response> {
  return call(db, `/ws-acme/api/billing/subscription/${path}`, {
    login: options.login ?? "dana",
    method: "POST",
    body,
    env: options.env ?? commandEnv(),
  });
}

describe("route registration", () => {
  test("the billing handlers are declared with read/write access", () => {
    const access = (method: string, path: string) =>
      APP_ROUTES.find((row) => row.method === method && row.path === path)?.access;
    expect(access("get", "/api/billing")).toBe("read");
    expect(access("get", "/api/billing/lots")).toBe("read");
    expect(access("get", "/api/billing/catalog")).toBe("read");
    expect(access("post", "/api/billing/subscription/checkout")).toBe("write");
    expect(access("post", "/api/billing/subscription/portal")).toBe("write");
    expect(access("post", "/api/billing/subscription/cancel")).toBe("write");
    expect(access("post", "/api/billing/top-up/checkout")).toBe("write");
  });
});

describe("GET /dashboard/<ref>/api/billing", () => {
  test("a member reads this workspace's Credits and no RP field or foreign tenant", async () => {
    const db = fixture();
    seed(
      db,
      "INSERT INTO billing_credit_lots (id, workspace_id, source, granted_micros, remaining_micros, expires_at, sequence, catalog_version_id, source_ref, created_at) VALUES ('lot-1', 'ws-acme', 'comp', 2500000, 1500000, NULL, 1, NULL, NULL, ?)",
      TS,
    );
    seed(
      db,
      "INSERT INTO billing_credit_entries (id, workspace_id, lot_id, kind, amount_micros, created_at) VALUES ('grant:lot-1', 'ws-acme', 'lot-1', 'grant', 2500000, ?)",
      TS,
    );
    await rebuildWorkspaceBillingProjection(db, "ws-acme");

    const res = await call(db, "/ws-acme/api/billing", { login: "frank" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      workspaceId: string;
      plan: { id: string; name: string };
      credits: Record<string, number>;
      lots: unknown[];
      ledger: unknown[];
    };
    expect(body.workspaceId).toBe("ws-acme");
    expect(body.plan).toEqual({ id: "pro", name: "Pro" });
    expect(body.credits).toEqual({
      balanceMicros: 1500000,
      reservedMicros: 0,
      includedRemainingMicros: 0,
    });
    expect(body.lots).toHaveLength(1);
    expect(body.ledger).toHaveLength(1);
    const text = JSON.stringify(body);
    expect(text).not.toContain("ws-other");
    expect(text).not.toContain("rp");
    expect(text).not.toContain("RP");
  });

  test("the billing read carries pure-Credits review_estimates from live terms and spendable Credits", async () => {
    const db = fixture();
    const now = new Date();
    seedStagingTerms(db, now);
    await ensureBillingCatalogSnapshot(db, "pro", now.toISOString(), now);
    seed(
      db,
      `INSERT INTO billing_credit_lots (id, workspace_id, source, granted_micros, remaining_micros, expires_at, sequence, catalog_version_id, source_ref, created_at)
       VALUES ('lot-est', 'ws-acme', 'subscription', 100000000, 100000000, NULL, 1, NULL, NULL, ?)`,
      TS,
    );

    const res = await call(db, "/ws-acme/api/billing", { login: "frank" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { review_estimates: unknown };
    expect(body.review_estimates).toEqual({
      byokRateBps: 800,
      shared: {
        quick: { costMicros: 500_000, reviews: 200 },
        standard: { costMicros: 1_000_000, reviews: 100 },
        deep: { costMicros: 4_000_000, reviews: 25 },
      },
      byok: {
        quick: { costMicros: 40_000, reviews: 2_500 },
        standard: { costMicros: 80_000, reviews: 1_250 },
        deep: { costMicros: 320_000, reviews: 312 },
      },
    });
    expect(JSON.stringify(body.review_estimates)).not.toMatch(/rp|rp_per_credit|base_/i);
  });

  test("billing read reports an unconfigured handoff gateway", async () => {
    const db = fixture();
    const res = await call(db, "/ws-acme/api/billing", { login: "frank" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ billingConfigured: false });
  });

  test("billing read reports a configured handoff gateway", async () => {
    const db = fixture();
    const res = await call(db, "/ws-acme/api/billing", { login: "frank", env: commandEnv() });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ billingConfigured: true });
  });

  test("an outsider of the addressed workspace gets the tenant 404", async () => {
    const db = fixture();
    expect((await call(db, "/ws-acme/api/billing", { login: "olga" })).status).toBe(404);
    expect((await call(db, "/ws-other/api/billing", { login: "frank" })).status).toBe(404);
    expect((await call(db, "/ws-acme/api/billing", { login: null })).status).toBe(302);
  });

  test("self-hosted has no billing read at all, even for a member", async () => {
    const db = fixture();
    const res = await call(db, "/ws-acme/api/billing", {
      login: "dana",
      env: { DEPLOYMENT_MODE: "self-hosted" },
    });
    expect(res.status).toBe(404);
  });
});

describe("GET /dashboard/<ref>/api/billing/catalog", () => {
  test("prices every sold plan from its snapshot and hides no field behind RP", async () => {
    const db = fixture();
    await publishPlan(db, "free", 900);
    await publishPlan(db, "pro", 2900);

    const res = await call(db, "/ws-acme/api/billing/catalog", {
      login: "frank",
      env: commandEnv(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      checkoutOpen: boolean;
      plans: Array<{
        id: string;
        priceCents: number | null;
        includedMembers: number | null;
        includedCreditMicros: number | null;
      }>;
    };

    expect(body.checkoutOpen).toBe(true);
    expect(body.plans.map((plan) => plan.id)).toEqual(["free", "pro"]);
    expect(body.plans.find((plan) => plan.id === "pro")).toMatchObject({
      priceCents: 2900,
      includedMembers: null,
    });
    expect(body.plans.find((plan) => plan.id === "free")).toMatchObject({
      priceCents: 900,
      includedMembers: 5,
    });
    expect(
      db.raw.query("SELECT included_members FROM billing_catalog_versions WHERE plan_id = 'pro'").get(),
    ).toEqual({ included_members: null });
    for (const plan of body.plans) {
      expect(plan.includedCreditMicros).toBe(plan.id === "pro" ? 1_000_000_000 : 100_000_000);
    }
    expect(JSON.stringify(body)).not.toContain("rp");
    expect(JSON.stringify(body)).not.toContain("unlimited");
  });

  test("the catalog returns active priced packs in sort order with no RP keys", async () => {
    const db = fixture();
    await publishPlan(db, "pro", 2900);
    seedPack(db, "topup_550", "550 Credits", 550_000_000, 10, 20, 1, "2026-01-01T00:00:00.000Z", 4900);
    seedPack(db, "topup_100", "100 Credits", 100_000_000, 10, 10, 1, "2026-01-01T00:00:00.000Z", 1000);
    seedPack(db, "topup_hidden", "Hidden", 100_000_000, 10, 5, 0, "2026-01-01T00:00:00.000Z", 1000);
    seedPack(db, "topup_free", "Unpriced", 100_000_000, 10, 15, 1, "2026-01-01T00:00:00.000Z", null);

    const res = await call(db, "/ws-acme/api/billing/catalog", {
      login: "frank",
      env: commandEnv(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      checkoutOpen: boolean;
      plans: unknown[];
      packs: Array<Record<string, unknown>>;
    };
    expect(body.checkoutOpen).toBe(true);
    expect(body.plans).toHaveLength(1);
    expect(body.packs).toEqual([
      {
        id: "topup_100",
        name: "100 Credits",
        priceCents: 1000,
        creditMicros: 100_000_000,
        maxQuantity: 10,
        sortOrder: 10,
        packVersionId: "topup_100:2026-01-01T00:00:00.000Z",
      },
      {
        id: "topup_550",
        name: "550 Credits",
        priceCents: 4900,
        creditMicros: 550_000_000,
        maxQuantity: 10,
        sortOrder: 20,
        packVersionId: "topup_550:2026-01-01T00:00:00.000Z",
      },
    ]);
    for (const pack of body.packs) {
      for (const key of Object.keys(pack)) expect(key.toLowerCase()).not.toContain("rp");
    }
    expect(JSON.stringify(body.packs)).not.toMatch(/rp_per|rpPer|monthlyRp/i);
  });

  test("the catalog reports checkout closed when the kill-switch is off", async () => {
    const db = fixture();
    await publishPlan(db, "pro", 2900);
    seed(
      db,
      "INSERT INTO server_flags (key, enabled, updated_at, updated_by) VALUES ('billing_checkout_open', 0, ?, 'fixture')",
      TS,
    );
    const res = await call(db, "/ws-acme/api/billing/catalog", {
      login: "frank",
      env: commandEnv(),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      checkoutOpen: false,
      plans: [{ id: "pro", priceCents: 2900 }],
    });
  });

  test("Pro's App capability is the live operator limit, not the frozen catalogue column", async () => {
    const db = fixture();
    await publishPlan(db, "free");
    await publishPlan(db, "pro", 2900);
    const readCap = async (): Promise<{ free?: number | null; pro?: number | null }> => {
      const body = (await (
        await call(db, "/ws-acme/api/billing/catalog", { login: "frank", env: commandEnv() })
      ).json()) as {
        plans: Array<{ id: string; appsPerWorkspace: number | null }>;
      };
      return Object.fromEntries(body.plans.map((plan) => [plan.id, plan.appsPerWorkspace]));
    };

    expect(await readCap()).toEqual({ free: 0, pro: 5 });
    expect(
      db.raw.query("SELECT apps_per_workspace AS apps FROM billing_catalog_versions WHERE plan_id = 'pro'").get(),
    ).toEqual({ apps: 10 });
    seed(
      db,
      "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES ('platform.pro_app_limit', '7', ?, NULL)",
      TS,
    );
    expect(await readCap()).toEqual({ free: 0, pro: 7 });
  });

  test("an unpublished or unpriced plan is omitted, never frozen by a read, and appears once published", async () => {
    const db = fixture();
    const read = async () =>
      (await (
        await call(db, "/ws-acme/api/billing/catalog", { login: "frank", env: commandEnv() })
      ).json()) as { plans: Array<{ id: string; priceCents: number | null }> };

    expect((await read()).plans.map((plan) => plan.id)).toEqual([]);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_catalog_versions").get()).toEqual({ n: 0 });

    await publishPlan(db, "free");
    expect((await read()).plans.map((plan) => plan.id)).toEqual(["free"]);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_catalog_versions WHERE plan_id = 'pro'").get()).toEqual({ n: 0 });

    seed(db, "UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'");
    expect((await read()).plans.map((plan) => plan.id)).toEqual(["free"]);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_catalog_versions WHERE plan_id = 'pro'").get()).toEqual({ n: 0 });

    await publishPlan(db, "pro");
    const after = await read();
    expect(after.plans.map((plan) => plan.id)).toEqual(["free", "pro"]);
    expect(after.plans.find((plan) => plan.id === "pro")?.priceCents).toBe(2900);
  });

  test("free's shared-bot capability follows the runtime switch and appends immutable versions", async () => {
    const db = fixture();
    await publishPlan(db, "free");
    await publishPlan(db, "pro", 2900);
    const readCatalog = async (): Promise<Record<string, boolean>> => {
      const res = await call(db, "/ws-acme/api/billing/catalog", {
        login: "frank",
        env: commandEnv(),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        plans: Array<{ id: string; sharedBotAllowed: boolean }>;
      };
      return Object.fromEntries(body.plans.map((plan) => [plan.id, plan.sharedBotAllowed]));
    };
    const freeRows = () =>
      db.raw
        .query(
          `SELECT id, effective_from, price_cents, included_members, apps_per_workspace,
                  shared_bot_allowed, included_credit_micros, credits_unlimited,
                  rp_per_credit, byok_rate_bps
             FROM billing_catalog_versions WHERE plan_id = 'free' ORDER BY effective_from`,
        )
        .all() as Array<Record<string, unknown>>;
    const setSwitch = (value: "0" | "1") =>
      seed(
        db,
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.free_shared_bot_allowed', ?, ?, NULL)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        value,
        TS,
      );

    const initial = freeRows();
    expect(initial).toHaveLength(1);
    expect(initial[0]).toMatchObject({ shared_bot_allowed: 0 });

    expect(await readCatalog()).toEqual({ free: true, pro: true });
    const afterDefault = freeRows();
    expect(afterDefault).toHaveLength(2);
    expect(afterDefault[0]).toEqual(initial[0]!);
    expect(afterDefault[1]).toMatchObject({
      effective_from: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      price_cents: 0,
      included_members: 5,
      apps_per_workspace: 0,
      shared_bot_allowed: 1,
      included_credit_micros: initial[0]!.included_credit_micros,
      credits_unlimited: 0,
      rp_per_credit: initial[0]!.rp_per_credit,
      byok_rate_bps: initial[0]!.byok_rate_bps,
    });

    expect(await readCatalog()).toEqual({ free: true, pro: true });
    expect(freeRows()).toHaveLength(2);

    setSwitch("0");
    expect(await readCatalog()).toEqual({ free: false, pro: true });
    const afterOff = freeRows();
    expect(afterOff).toHaveLength(3);
    expect(afterOff[1]).toEqual(afterDefault[1]!);
    expect(afterOff[2]).toMatchObject({ shared_bot_allowed: 0 });
    expect(await readCatalog()).toEqual({ free: false, pro: true });
    expect(freeRows()).toHaveLength(3);

    setSwitch("1");
    expect(await readCatalog()).toEqual({ free: true, pro: true });
    expect(freeRows()).toHaveLength(4);
    expect(db.raw.query("SELECT shared_bot_allowed AS v FROM plans WHERE id = 'free'").get()).toEqual({
      v: 0,
    });
  });

  test("a degraded Free shared-bot read appends no immutable catalog version", async () => {
    const db = fixture();
    await publishPlan(db, "free");
    await publishPlan(db, "pro", 2900);
    // An untrusted stored switch value degrades the read to its default (true).
    seed(
      db,
      `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
       VALUES ('platform.free_shared_bot_allowed', 'yes', ?, NULL)`,
      TS,
    );

    const res = await call(db, "/ws-acme/api/billing/catalog", {
      login: "frank",
      env: commandEnv(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      plans: Array<{ id: string; sharedBotAllowed: boolean }>;
    };
    expect(Object.fromEntries(body.plans.map((plan) => [plan.id, plan.sharedBotAllowed]))).toEqual({
      free: true,
      pro: true,
    });
    const rows = db.raw
      .query("SELECT shared_bot_allowed FROM billing_catalog_versions WHERE plan_id = 'free' ORDER BY effective_from")
      .all();
    expect(rows).toEqual([{ shared_bot_allowed: 0 }]);
  });

  test("an unconfigured handoff gateway answers 503 for the catalog", async () => {
    const db = fixture();
    await publishPlan(db, "free");
    const res = await call(db, "/ws-acme/api/billing/catalog", { login: "frank" });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "billing_gateway_unconfigured" });
  });

  test("self-hosted answers the tenant 404", async () => {
    const db = fixture();
    const res = await call(db, "/ws-acme/api/billing/catalog", {
      login: "dana",
      env: { DEPLOYMENT_MODE: "self-hosted" },
    });
    expect(res.status).toBe(404);
  });
});

describe("POST /dashboard/<ref>/api/billing/subscription/* handoff", () => {
  test("checkout, portal and cancel each answer a signed browser handoff and call no outbound fetch", async () => {
    const db = fixture();
    await publishPlan(db, "pro", 2900);
    let outbound = 0;
    globalThis.fetch = (async () => {
      outbound += 1;
      throw new Error("no outbound call expected");
    }) as unknown as typeof fetch;

    const responses = [
      await post(db, "checkout", { planId: "pro", intentKey: "intent-checkout-0001", priceCents: 1, catalogVersionId: "forged" }),
      await post(db, "portal", { intentKey: "intent-portal-0001" }),
      await post(db, "cancel", { atPeriodEnd: true, intentKey: "intent-cancel-0001" }),
    ];
    expect(outbound).toBe(0);

    const nowSec = Math.floor(Date.now() / 1000);
    const bodies: HandoffBody[] = [];
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = (await response.json()) as HandoffBody;
      expect(Object.keys(body).sort()).toEqual(["commandId", "handoffUrl", "payload", "signature"]);
      expect(body.handoffUrl).toBe(HANDOFF_URL);
      expect(body.signature).toMatch(/^[0-9a-f]{64}$/);
      expect(body.signature).toBe(await hmacHex(GATEWAY_SECRET, body.payload));
      bodies.push(body);
      const decoded = BillingHandoffPayloadSchema.parse(decodeHandoff(body));
      expect(decoded.returnUrl).toBe("https://worker.local/dashboard/ws-acme/settings");
      expect(Math.abs(Number(decoded.iat) - nowSec)).toBeLessThanOrEqual(5);
      expect(Number(decoded.exp) - Number(decoded.iat)).toBe(300);
      expect(decoded.version).toBe(1);
      expect(decoded.workspaceId).toBe("ws-acme");
      expect(decoded.livemode).toBe(false);
      expect(JSON.stringify(decoded)).not.toContain("@");
    }

    const [checkout, portal, cancel] = bodies;
    expect(checkout!.commandId).toBe("ws-acme:subscription.checkout:intent-checkout-0001");
    expect(decodeHandoff(checkout!)).toMatchObject({
      commandId: checkout!.commandId,
      kind: "subscription.checkout",
      planId: "pro",
      catalogVersionId: expect.stringMatching(/^pro:\d{4}-\d{2}-\d{2}T/),
    });
    expect(Object.keys(decodeHandoff(checkout!)).sort()).toEqual(
      [
        "version",
        "commandId",
        "workspaceId",
        "kind",
        "planId",
        "catalogVersionId",
        "returnUrl",
        "iat",
        "exp",
        "livemode",
      ].sort(),
    );
    expect(decodeHandoff(portal!)).toMatchObject({
      commandId: portal!.commandId,
      kind: "subscription.portal",
    });
    expect(Object.keys(decodeHandoff(portal!)).sort()).toEqual(
      ["version", "commandId", "workspaceId", "kind", "returnUrl", "iat", "exp", "livemode"].sort(),
    );
    expect(decodeHandoff(cancel!)).toMatchObject({
      commandId: cancel!.commandId,
      kind: "subscription.cancel",
      atPeriodEnd: true,
    });
    for (const [body, kind] of [
      [checkout!, "subscription.checkout"],
      [portal!, "subscription.portal"],
      [cancel!, "subscription.cancel"],
    ] as const) {
      expect(BillingHandoffPayloadSchema.parse(decodeHandoff(body)).kind).toBe(kind);
    }
    expect(Object.keys(decodeHandoff(cancel!)).sort()).toEqual(
      [
        "version",
        "commandId",
        "workspaceId",
        "kind",
        "atPeriodEnd",
        "returnUrl",
        "iat",
        "exp",
        "livemode",
      ].sort(),
    );

    const journal = db.raw
      .query("SELECT command_id, kind, status, request, response, created_at, updated_at FROM billing_gateway_commands ORDER BY command_id")
      .all() as Array<Record<string, unknown>>;
    expect(journal).toHaveLength(3);
    for (const row of journal) {
      expect(row.status).toBe("sent");
      expect(row.response).toBeNull();
      expect(typeof row.created_at).toBe("string");
      expect(typeof row.updated_at).toBe("string");
    }
    expect(journal.find((row) => row.kind === "subscription.checkout")).toMatchObject({
      command_id: "ws-acme:subscription.checkout:intent-checkout-0001",
      request: JSON.stringify({
        kind: "subscription.checkout",
        planId: "pro",
        catalogVersionId: JSON.parse(String(journal.find((row) => row.kind === "subscription.checkout")!.request)).catalogVersionId,
      }),
    });
    expect(
      db.raw.query("SELECT plan_id, cancel_at_period_end FROM workspace_subscriptions WHERE workspace_id = 'ws-acme'").get(),
    ).toEqual({ plan_id: "pro", cancel_at_period_end: 0 });
  });

  test("every command handoff stamps livemode from BILLING_LIVEMODE", async () => {
    const db = fixture();
    await publishPlan(db, "pro", 2900);
    for (const [flag, expected] of [
      ["true", true],
      ["false", false],
      [undefined, false],
    ] as const) {
      for (const [path, body] of [
        ["checkout", { planId: "pro" }],
        ["portal", {}],
        ["cancel", { atPeriodEnd: true }],
      ] as const) {
        const res = await post(db, path, { ...body, intentKey: `intent-live-${flag ?? "none"}-${path}` }, {
          env: flag === undefined ? commandEnv() : { ...commandEnv(), BILLING_LIVEMODE: flag },
        });
        expect(res.status).toBe(200);
        expect(decodeHandoff((await res.json()) as HandoffBody).livemode).toBe(expected);
      }
    }
  });

  test("a closed checkout flag refuses checkout 403 but keeps portal and cancel writable", async () => {
    const db = fixture();
    await publishPlan(db, "pro", 2900);
    seed(
      db,
      "INSERT INTO server_flags (key, enabled, updated_at, updated_by) VALUES ('billing_checkout_open', 0, ?, 'fixture')",
      TS,
    );

    const member = await post(
      db,
      "checkout",
      { planId: "pro", intentKey: "intent-closed-member" },
      { login: "frank" },
    );
    expect(member.status).toBe(403);
    expect(await member.json()).toMatchObject({ error: "forbidden" });

    const closed = await post(db, "checkout", { planId: "pro", intentKey: "intent-closed-owner" });
    expect(closed.status).toBe(403);
    expect(await closed.json()).toMatchObject({ error: "billing_checkout_closed" });

    expect((await post(db, "portal", { intentKey: "intent-closed-portal" })).status).toBe(200);
    expect(
      (await post(db, "cancel", { atPeriodEnd: true, intentKey: "intent-closed-cancel" })).status,
    ).toBe(200);
    const kinds = db.raw
      .query("SELECT kind FROM billing_gateway_commands ORDER BY kind")
      .all() as Array<{ kind: string }>;
    expect(kinds.map((row) => row.kind)).toEqual(["subscription.cancel", "subscription.portal"]);
  });

  test("an owner and an admin may run a command; a member may not", async () => {
    const db = fixture();
    await publishPlan(db, "pro", 2900);
    for (const login of ["dana", "aidan"]) {
      const res = await post(db, "portal", { intentKey: `${INTENT}-${login}` }, { login });
      expect(res.status).toBe(200);
    }
    const refused = await post(db, "portal", { intentKey: `${INTENT}-frank` }, { login: "frank" });
    expect(refused.status).toBe(403);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 2 });
  });

  test("a command without a valid intent key is refused before any journal row", async () => {
    const db = fixture();
    for (const body of [{}, { intentKey: "short" }, { intentKey: 42 }, { intentKey: "has spaces here" }]) {
      expect((await post(db, "portal", body)).status).toBe(400);
    }
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 0 });
  });

  test("an unknown or non-sold plan is refused before any command claim", async () => {
    const db = fixture();
    for (const planId of ["nope", "unlimited"]) {
      const res = await post(db, "checkout", { planId, intentKey: `${INTENT}-${planId}` });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "billing_plan_not_sellable" });
    }
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 0 });
  });

  test("free stays in the catalog but cannot start a paid checkout", async () => {
    const db = fixture();
    await publishPlan(db, "free", 0);
    const catalog = await call(db, "/ws-acme/api/billing/catalog", {
      login: "frank",
      env: commandEnv(),
    });
    expect(catalog.status).toBe(200);
    const plans = ((await catalog.json()) as { plans: Array<{ id: string }> }).plans;
    expect(plans.map((plan) => plan.id)).toEqual(["free"]);

    const checkout = await post(db, "checkout", { planId: "free", intentKey: `${INTENT}-free` });
    expect(checkout.status).toBe(409);
    expect(await checkout.json()).toMatchObject({ error: "billing_plan_not_sellable" });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 0 });
  });

  test("checkout of an unpublished or unpriced plan writes no snapshot and succeeds once published", async () => {
    const db = fixture();
    const refused = await post(db, "checkout", { planId: "pro", intentKey: INTENT });
    expect(refused.status).toBe(409);
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM billing_catalog_versions WHERE plan_id = 'pro'").get(),
    ).toEqual({ n: 0 });

    seed(db, "UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'");
    const unpublished = await post(db, "checkout", { planId: "pro", intentKey: INTENT });
    expect(unpublished.status).toBe(409);
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM billing_catalog_versions WHERE plan_id = 'pro'").get(),
    ).toEqual({ n: 0 });

    await publishPlan(db, "pro");
    expect((await post(db, "checkout", { planId: "pro", intentKey: INTENT })).status).toBe(200);
  });

  test("cancel requires atPeriodEnd and returns a cancel handoff without changing local state", async () => {
    const db = fixture();
    expect((await post(db, "cancel", { intentKey: INTENT })).status).toBe(400);
    const res = await post(db, "cancel", { atPeriodEnd: true, intentKey: INTENT });
    expect(res.status).toBe(200);
    const decoded = decodeHandoff((await res.json()) as HandoffBody);
    expect(decoded).toMatchObject({ kind: "subscription.cancel", atPeriodEnd: true });
    expect(
      db.raw.query("SELECT status, cancel_at_period_end FROM workspace_subscriptions WHERE workspace_id = 'ws-acme'").get(),
    ).toEqual({ status: "active", cancel_at_period_end: 0 });
  });

  test("a different payload under the same intent key is a conflict, not a second command", async () => {
    const db = fixture();
    await publishPlan(db, "free", 900);
    await publishPlan(db, "pro", 2900);
    expect((await post(db, "checkout", { planId: "pro", intentKey: INTENT })).status).toBe(200);
    const conflict = await post(db, "checkout", { planId: "free", intentKey: INTENT });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "billing_intent_conflict" });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 1 });
    expect((await post(db, "cancel", { atPeriodEnd: true, intentKey: INTENT })).status).toBe(200);
  });

  test("the intent key is scoped to the authenticated workspace", async () => {
    const db = fixture();
    await publishPlan(db, "pro", 2900);
    expect((await post(db, "portal", { intentKey: INTENT })).status).toBe(200);
    const other = await call(db, "/ws-other/api/billing/subscription/portal", {
      login: "olga",
      method: "POST",
      body: { intentKey: INTENT },
      env: commandEnv(),
    });
    expect(other.status).toBe(200);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 2 });
  });

  test("a retry reuses the pinned command even after the catalog moves", async () => {
    const db = fixture();
    await publishPlan(db, "pro", 2900);
    const firstRes = await post(db, "checkout", { planId: "pro", intentKey: INTENT });
    expect(firstRes.status).toBe(200);
    const first = decodeHandoff((await firstRes.json()) as HandoffBody);
    const pinned = db.raw
      .query("SELECT request FROM billing_gateway_commands WHERE command_id = ?")
      .get(`ws-acme:subscription.checkout:${INTENT}`) as { request: string };

    const previous = db.raw
      .query(
        "SELECT id, effective_from FROM billing_catalog_versions WHERE plan_id = 'pro' ORDER BY effective_from DESC LIMIT 1",
      )
      .get() as { id: string; effective_from: string };
    expect(first.catalogVersionId).toBe(previous.id);
    const newerFrom = new Date(
      Math.max(Date.parse(previous.effective_from) + 1, Date.now()),
    ).toISOString();
    const newerVersionId = `pro:${newerFrom}`;
    seed(
      db,
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members,
         apps_per_workspace, shared_bot_allowed, included_credit_micros,
         credits_unlimited, rp_per_credit, byok_rate_bps, created_at
       ) VALUES (?, 'pro', ?, 3900, NULL, 10, 1, 1000000000, 0, 20, 500, ?)`,
      newerVersionId,
      newerFrom,
      newerFrom,
    );
    const freshQuote = await quoteBillingPlan(db, "pro", newerFrom);
    expect(freshQuote).toMatchObject({ id: newerVersionId, priceCents: 3900, includedMembers: null });
    expect(freshQuote?.id).not.toBe(first.catalogVersionId);

    const retryRes = await post(db, "checkout", { planId: "pro", intentKey: INTENT });
    expect(retryRes.status).toBe(200);
    const retry = decodeHandoff((await retryRes.json()) as HandoffBody);
    expect(retry.catalogVersionId).toBe(first.catalogVersionId);
    expect(retry.catalogVersionId).not.toBe(newerVersionId);
    expect(JSON.parse(pinned.request)).toEqual({
      kind: "subscription.checkout",
      planId: "pro",
      catalogVersionId: first.catalogVersionId,
    });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 1 });
  });

  test("an existing pinned claim is reused even if its catalog version is no longer current", async () => {
    const db = fixture();
    await publishPlan(db, "pro", 2900);
    const intentPayload = JSON.stringify({ planId: "pro" });
    const hash = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(intentPayload))),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    seed(
      db,
      `INSERT INTO billing_gateway_commands
         (command_id, workspace_id, kind, request_hash, request, status, response, created_at, updated_at)
       VALUES (?, 'ws-acme', 'subscription.checkout', ?, ?, 'sent', NULL, ?, ?)`,
      `ws-acme:subscription.checkout:${INTENT}`,
      hash,
      JSON.stringify({
        kind: "subscription.checkout",
        planId: "pro",
        catalogVersionId: "pro:pinned-version",
      }),
      TS,
      TS,
    );
    const res = await post(db, "checkout", { planId: "pro", intentKey: INTENT });
    expect(res.status).toBe(200);
    expect(decodeHandoff((await res.json()) as HandoffBody)).toMatchObject({
      catalogVersionId: "pro:pinned-version",
    });
  });

  test("an unconfigured handoff gateway refuses without persisting a command", async () => {
    const db = fixture();
    seed(db, "UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'");
    for (const path of ["portal", "checkout", "cancel"]) {
      const body =
        path === "checkout"
          ? { planId: "pro", intentKey: INTENT }
          : path === "cancel"
            ? { atPeriodEnd: true, intentKey: INTENT }
            : { intentKey: INTENT };
      const res = await call(db, `/ws-acme/api/billing/subscription/${path}`, {
        login: "dana",
        method: "POST",
        body,
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "billing_gateway_unconfigured" });
    }
    for (const env of [
      { BILLING_HANDOFF_URL: "http://gateway.example.com/handoff", BILLING_GATEWAY_SECRET: GATEWAY_SECRET },
      { BILLING_HANDOFF_URL: "/handoff", BILLING_GATEWAY_SECRET: GATEWAY_SECRET },
      { BILLING_HANDOFF_URL: HANDOFF_URL, BILLING_GATEWAY_SECRET: "" },
    ]) {
      const res = await call(db, "/ws-acme/api/billing/subscription/portal", {
        login: "dana",
        method: "POST",
        body: { intentKey: INTENT },
        env,
      });
      expect(res.status).toBe(503);
    }
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 0 });
  });

  test("self-hosted never claims a command, even for an owner", async () => {
    const db = fixture();
    let outbound = 0;
    globalThis.fetch = (async () => {
      outbound += 1;
      return new Response("{}");
    }) as unknown as typeof fetch;
    for (const path of ["portal", "checkout", "cancel"]) {
      const body =
        path === "checkout"
          ? { planId: "pro", intentKey: INTENT }
          : path === "cancel"
            ? { atPeriodEnd: true, intentKey: INTENT }
            : { intentKey: INTENT };
      const res = await call(db, `/ws-acme/api/billing/subscription/${path}`, {
        login: "dana",
        method: "POST",
        body,
        env: {
          DEPLOYMENT_MODE: "self-hosted",
          BILLING_HANDOFF_URL: HANDOFF_URL,
          BILLING_GATEWAY_SECRET: GATEWAY_SECRET,
        },
      });
      expect(res.status).toBe(404);
    }
    expect(outbound).toBe(0);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 0 });
  });
});
