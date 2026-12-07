import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { APP_ROUTES } from "../../src/dashboard/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { rebuildWorkspaceBillingProjection } from "../../src/store/billing-projection";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "billing", "routes", "session", "32-bytes!"].join("-");
const GATEWAY_SECRET = "gateway-shared-secret-value";
const GATEWAY_URL = "https://gateway.example.com/commands";
const TS = "2026-10-01T00:00:00.000Z";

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
    "INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at) VALUES ('ws-acme', 'pro', 'active', ?, ?)",
    TS,
    TS,
  );
  return db;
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

type BillingBody = {
  workspaceId: string;
  plan: { id: string; name: string };
  subscription: Record<string, unknown>;
  credits: { balanceMicros: number; reservedMicros: number; includedRemainingMicros: number };
  lots: unknown[];
  ledger: unknown[];
  updatedAt: string | null;
};

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** A gateway that echoes the command identity and answers a checkout URL. */
function stubGateway(seen: Array<{ body: Record<string, unknown>; signature: string }>): void {
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      signature: headers.get("x-billing-signature") ?? "",
    });
    const commandId = (JSON.parse(String(init?.body)) as { commandId: string }).commandId;
    return new Response(JSON.stringify({ commandId, url: "https://gateway.example.com/session/1" }), {
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

describe("route registration", () => {
  test("the billing handlers are declared with read/write access", () => {
    const access = (method: string, path: string) =>
      APP_ROUTES.find((row) => row.method === method && row.path === path)?.access;
    expect(access("get", "/api/billing")).toBe("read");
    expect(access("get", "/api/billing/catalog")).toBe("read");
    expect(access("post", "/api/billing/subscription/checkout")).toBe("write");
    expect(access("post", "/api/billing/subscription/portal")).toBe("write");
    expect(access("post", "/api/billing/subscription/cancel")).toBe("write");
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
    const body = (await res.json()) as BillingBody;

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
    seed(db, "UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'");
    seed(db, "UPDATE plans SET monthly_price_cents = 900 WHERE id = 'free'");

    const res = await call(db, "/ws-acme/api/billing/catalog", { login: "frank" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      plans: Array<{ id: string; priceCents: number | null; includedCreditMicros: number | null }>;
    };

    expect(body.plans.map((plan) => plan.id)).toEqual(["free", "pro"]);
    expect(body.plans.find((plan) => plan.id === "pro")).toMatchObject({ priceCents: 2900 });
    expect(body.plans.find((plan) => plan.id === "free")).toMatchObject({ priceCents: 900 });
    for (const plan of body.plans) {
      // 2000 RP / 20 RP-per-Credit (Free) and 20000 / 20 (Pro), in micro-Credits.
      expect(plan.includedCreditMicros).toBe(plan.id === "pro" ? 1_000_000_000 : 100_000_000);
    }
    expect(JSON.stringify(body)).not.toContain("rp");
    expect(JSON.stringify(body)).not.toContain("unlimited");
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

describe("POST /dashboard/<ref>/api/billing/subscription/*", () => {
  test("an owner and an admin may run a command; a member may not", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);
    const env = { BILLING_GATEWAY_URL: GATEWAY_URL, BILLING_GATEWAY_SECRET: GATEWAY_SECRET };

    for (const login of ["dana", "aidan"]) {
      const res = await call(db, "/ws-acme/api/billing/subscription/portal", {
        login,
        method: "POST",
        body: {},
        env,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ url: "https://gateway.example.com/session/1" });
    }

    const refused = await call(db, "/ws-acme/api/billing/subscription/portal", {
      login: "frank",
      method: "POST",
      body: {},
      env,
    });
    expect(refused.status).toBe(403);
    expect(seen).toHaveLength(2);
  });

  test("checkout pins the server's snapshot and never a client price", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);
    seed(db, "UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'");

    const res = await call(db, "/ws-acme/api/billing/subscription/checkout", {
      login: "dana",
      method: "POST",
      body: { planId: "pro", priceCents: 1, catalogVersionId: "forged" },
      env: { BILLING_GATEWAY_URL: GATEWAY_URL, BILLING_GATEWAY_SECRET: GATEWAY_SECRET },
    });
    expect(res.status).toBe(200);

    expect(seen).toHaveLength(1);
    const command = seen[0]!.body.command as Record<string, unknown>;
    expect(command).toMatchObject({ kind: "subscription.checkout", planId: "pro" });
    expect(command.catalogVersionId).toMatch(/^pro:\d{4}-\d{2}-\d{2}T/);
    expect(seen[0]!.signature).toMatch(/^[0-9a-f]{64}$/);

    const stored = db.raw
      .query("SELECT kind, request, status, response FROM billing_gateway_commands")
      .all() as Array<{ kind: string; request: string; status: string; response: string }>;
    expect(stored).toHaveLength(1);
    expect(stored[0]!.kind).toBe("subscription.checkout");
    expect(stored[0]!.status).toBe("sent");
    expect(JSON.parse(stored[0]!.request)).toEqual({ kind: "subscription.checkout", planId: "pro", catalogVersionId: command.catalogVersionId });
    expect(JSON.parse(stored[0]!.response)).toEqual({ url: "https://gateway.example.com/session/1" });
  });

  test("an unknown or non-sold plan is refused before any gateway call", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);
    const env = { BILLING_GATEWAY_URL: GATEWAY_URL, BILLING_GATEWAY_SECRET: GATEWAY_SECRET };

    for (const planId of ["nope", "unlimited"]) {
      const res = await call(db, "/ws-acme/api/billing/subscription/checkout", {
        login: "dana",
        method: "POST",
        body: { planId },
        env,
      });
      expect(res.status).toBe(404);
    }
    expect(seen).toHaveLength(0);
  });

  test("cancel requires atPeriodEnd and changes no local subscription state", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);
    const env = { BILLING_GATEWAY_URL: GATEWAY_URL, BILLING_GATEWAY_SECRET: GATEWAY_SECRET };

    const refused = await call(db, "/ws-acme/api/billing/subscription/cancel", {
      login: "dana",
      method: "POST",
      body: {},
      env,
    });
    expect(refused.status).toBe(400);
    expect(seen).toHaveLength(0);

    const res = await call(db, "/ws-acme/api/billing/subscription/cancel", {
      login: "dana",
      method: "POST",
      body: { atPeriodEnd: true },
      env,
    });
    expect(res.status).toBe(200);
    expect(seen[0]!.body.command).toEqual({ kind: "subscription.cancel", atPeriodEnd: true });

    const subscription = db.raw
      .query("SELECT status, cancel_at_period_end FROM workspace_subscriptions WHERE workspace_id = 'ws-acme'")
      .get() as { status: string; cancel_at_period_end: number };
    expect(subscription).toEqual({ status: "active", cancel_at_period_end: 0 });
  });

  test("a retried command reuses its commandId; a new intent after success does not", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);
    const env = { BILLING_GATEWAY_URL: GATEWAY_URL, BILLING_GATEWAY_SECRET: GATEWAY_SECRET };

    const first = (await (
      await call(db, "/ws-acme/api/billing/subscription/portal", {
        login: "dana",
        method: "POST",
        body: {},
        env,
      })
    ).json()) as { commandId: string; url: string };
    expect(first.url).toBe("https://gateway.example.com/session/1");

    // A failed send leaves the row pending/failed, so its identity is reusable.
    seed(db, "UPDATE billing_gateway_commands SET status = 'failed' WHERE command_id = ?", first.commandId);

    const retry = (await (
      await call(db, "/ws-acme/api/billing/subscription/portal", {
        login: "dana",
        method: "POST",
        body: {},
        env,
      })
    ).json()) as { commandId: string; url: string };
    expect(retry.commandId).toBe(first.commandId);
    expect(seen).toHaveLength(2);
    expect((seen[1]!.body as { commandId: string }).commandId).toBe(first.commandId);

    // The retry recorded success again; the next click is a fresh intent.
    const fresh = (await (
      await call(db, "/ws-acme/api/billing/subscription/portal", {
        login: "dana",
        method: "POST",
        body: {},
        env,
      })
    ).json()) as { commandId: string };
    expect(fresh.commandId).not.toBe(first.commandId);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 2 });
  });

  test("an unconfigured gateway refuses without persisting a command", async () => {
    const db = fixture();
    seed(db, "UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'");
    for (const path of ["portal", "checkout", "cancel"]) {
      const res = await call(db, `/ws-acme/api/billing/subscription/${path}`, {
        login: "dana",
        method: "POST",
        body: path === "checkout" ? { planId: "pro" } : path === "cancel" ? { atPeriodEnd: true } : {},
      });
      expect(res.status).toBe(503);
    }
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 0 });
  });

  test("self-hosted never calls the gateway, even for an owner", async () => {
    const db = fixture();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    for (const path of ["portal", "checkout", "cancel"]) {
      const res = await call(db, `/ws-acme/api/billing/subscription/${path}`, {
        login: "dana",
        method: "POST",
        body: path === "checkout" ? { planId: "pro" } : path === "cancel" ? { atPeriodEnd: true } : {},
        env: {
          DEPLOYMENT_MODE: "self-hosted",
          BILLING_GATEWAY_URL: GATEWAY_URL,
          BILLING_GATEWAY_SECRET: GATEWAY_SECRET,
        },
      });
      expect(res.status).toBe(404);
    }
    expect(calls).toBe(0);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 0 });
  });

  test("a gateway failure is reported and leaves the command failed, not sent", async () => {
    const db = fixture();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "nope" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const res = await call(db, "/ws-acme/api/billing/subscription/portal", {
      login: "dana",
      method: "POST",
      body: {},
      env: { BILLING_GATEWAY_URL: GATEWAY_URL, BILLING_GATEWAY_SECRET: GATEWAY_SECRET },
    });
    expect(res.status).toBe(502);

    const stored = db.raw
      .query("SELECT status, response FROM billing_gateway_commands")
      .all() as Array<{ status: string; response: string }>;
    expect(stored).toHaveLength(1);
    expect(stored[0]!.status).toBe("failed");
    expect(JSON.parse(stored[0]!.response)).toEqual({ code: "unavailable", status: 500 });
  });
});
