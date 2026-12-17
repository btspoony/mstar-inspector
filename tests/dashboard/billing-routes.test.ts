import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { APP_ROUTES } from "../../src/dashboard/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { rebuildWorkspaceBillingProjection } from "../../src/store/billing-projection";
import { ensureBillingCatalogSnapshot } from "../../src/store/billing-catalog";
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
    await publishPlan(db, "free", 900);
    await publishPlan(db, "pro", 2900);

    const res = await call(db, "/ws-acme/api/billing/catalog", {
      login: "frank",
      env: commandEnv(),
    });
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

    // No operator setting: the same default App admission enforces.
    expect(await readCap()).toEqual({ free: 0, pro: 5 });
    // The frozen snapshot keeps its catalogue column…
    expect(
      db.raw.query("SELECT apps_per_workspace AS apps FROM billing_catalog_versions WHERE plan_id = 'pro'").get(),
    ).toEqual({ apps: 10 });
    // …while the sold capability follows the live guard.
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

    // Nothing published yet: the read returns no plan and writes no snapshot.
    expect((await read()).plans.map((plan) => plan.id)).toEqual([]);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_catalog_versions").get()).toEqual({ n: 0 });

    await publishPlan(db, "free");
    expect((await read()).plans.map((plan) => plan.id)).toEqual(["free"]);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_catalog_versions WHERE plan_id = 'pro'").get()).toEqual({ n: 0 });

    // Pricing Pro without publishing still does not show it and never freezes it.
    seed(db, "UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'");
    expect((await read()).plans.map((plan) => plan.id)).toEqual(["free"]);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_catalog_versions WHERE plan_id = 'pro'").get()).toEqual({ n: 0 });

    await publishPlan(db, "pro");
    const after = await read();
    expect(after.plans.map((plan) => plan.id)).toEqual(["free", "pro"]);
    expect(after.plans.find((plan) => plan.id === "pro")?.priceCents).toBe(2900);
  });

  test("an unconfigured gateway answers 503 for the catalog", async () => {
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

const INTENT = "intent-portal-0001";

/** The claim's payload digest, so a fixture row carries the real hash. */
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function commandEnv(): Partial<Env> {
  return { BILLING_GATEWAY_URL: GATEWAY_URL, BILLING_GATEWAY_SECRET: GATEWAY_SECRET };
}

/** One command POST; the intent key defaults to a stable per-test value. */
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

describe("POST /dashboard/<ref>/api/billing/subscription/*", () => {
  test("an owner and an admin may run a command; a member may not", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);

    for (const login of ["dana", "aidan"]) {
      const res = await post(db, "portal", { intentKey: `${INTENT}-${login}` }, { login });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ url: "https://gateway.example.com/session/1" });
    }

    const refused = await post(db, "portal", { intentKey: `${INTENT}-frank` }, { login: "frank" });
    expect(refused.status).toBe(403);
    // The refused member never reached the gateway or the journal.
    expect(seen).toHaveLength(2);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 2 });
  });

  test("checkout pins the server's snapshot and never a client price", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);
    await publishPlan(db, "pro", 2900);

    const res = await post(db, "checkout", { planId: "pro", intentKey: INTENT, priceCents: 1, catalogVersionId: "forged" });
    expect(res.status).toBe(200);

    expect(seen).toHaveLength(1);
    const command = seen[0]!.body.command as Record<string, unknown>;
    expect(command).toMatchObject({ kind: "subscription.checkout", planId: "pro" });
    expect(command.catalogVersionId).toMatch(/^pro:\d{4}-\d{2}-\d{2}T/);
    expect(seen[0]!.signature).toMatch(/^[0-9a-f]{64}$/);

    const stored = db.raw
      .query("SELECT command_id, kind, request, status, response FROM billing_gateway_commands")
      .all() as Array<{
      command_id: string;
      kind: string;
      request: string;
      status: string;
      response: string;
    }>;
    expect(stored).toHaveLength(1);
    expect(stored[0]!.command_id).toBe(`ws-acme:subscription.checkout:${INTENT}`);
    expect(stored[0]!.kind).toBe("subscription.checkout");
    expect(stored[0]!.status).toBe("sent");
    expect(JSON.parse(stored[0]!.request)).toEqual({
      kind: "subscription.checkout",
      planId: "pro",
      catalogVersionId: command.catalogVersionId,
    });
    expect(JSON.parse(stored[0]!.response)).toEqual({ url: "https://gateway.example.com/session/1" });
  });

  test("a command without a valid intent key is refused before any work", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);

    for (const body of [{}, { intentKey: "short" }, { intentKey: 42 }, { intentKey: "has spaces here" }]) {
      expect((await post(db, "portal", body)).status).toBe(400);
    }
    expect(seen).toHaveLength(0);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 0 });
  });

  test("an unknown or non-sold plan is refused before any gateway call", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);

    for (const planId of ["nope", "unlimited"]) {
      const res = await post(db, "checkout", { planId, intentKey: `${INTENT}-${planId}` });
      expect(res.status).toBe(409);
    }
    expect(seen).toHaveLength(0);
  });

  test("checkout of an unpublished or unpriced plan writes no snapshot and succeeds once published", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);

    const refused = await post(db, "checkout", { planId: "pro", intentKey: INTENT });
    expect(refused.status).toBe(409);
    expect(seen).toHaveLength(0);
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
    const res = await post(db, "checkout", { planId: "pro", intentKey: INTENT });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  test("cancel requires atPeriodEnd and changes no local subscription state", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);

    expect((await post(db, "cancel", { intentKey: INTENT })).status).toBe(400);
    expect(seen).toHaveLength(0);

    const res = await post(db, "cancel", { atPeriodEnd: true, intentKey: INTENT });
    expect(res.status).toBe(200);
    expect(seen[0]!.body.command).toEqual({ kind: "subscription.cancel", atPeriodEnd: true });

    const subscription = db.raw
      .query("SELECT status, cancel_at_period_end FROM workspace_subscriptions WHERE workspace_id = 'ws-acme'")
      .get() as { status: string; cancel_at_period_end: number };
    expect(subscription).toEqual({ status: "active", cancel_at_period_end: 0 });
  });

  test("a retry after a lost successful response returns the recorded url and sends once", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);

    const first = (await (await post(db, "portal", { intentKey: INTENT })).json()) as {
      commandId: string;
      url: string;
    };
    expect(first.url).toBe("https://gateway.example.com/session/1");

    // The browser never received that answer; the same intent arrives again.
    const retry = await post(db, "portal", { intentKey: INTENT });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(first);

    // Exactly one send, one journal row, still `sent`.
    expect(seen).toHaveLength(1);
    const stored = db.raw
      .query("SELECT command_id, status FROM billing_gateway_commands")
      .all() as Array<{ command_id: string; status: string }>;
    expect(stored).toEqual([{ command_id: `ws-acme:subscription.portal:${INTENT}`, status: "sent" }]);
  });

  test("a different payload under the same intent key is a conflict, not a second command", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);

    await publishPlan(db, "free", 900);
    await publishPlan(db, "pro", 2900);
    expect((await post(db, "checkout", { planId: "pro", intentKey: INTENT })).status).toBe(200);

    // Same action and key, different plan: a second financial command, refused.
    const conflict = await post(db, "checkout", { planId: "free", intentKey: INTENT });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "billing_intent_conflict" });
    expect(seen).toHaveLength(1);
    expect((await post(db, "cancel", { atPeriodEnd: true, intentKey: INTENT })).status).toBe(200);
  });

  test("the intent key is scoped to the authenticated workspace", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);
    seed(db, "UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'");

    // The same key names a different intent in another tenant.
    expect((await post(db, "portal", { intentKey: INTENT })).status).toBe(200);
    const other = await call(db, "/ws-other/api/billing/subscription/portal", {
      login: "olga",
      method: "POST",
      body: { intentKey: INTENT },
      env: commandEnv(),
    });
    expect(other.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 2 });
  });

  test("a new action after a successful one uses a new key and sends again", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);

    expect((await post(db, "portal", { intentKey: `${INTENT}-a` })).status).toBe(200);
    expect((await post(db, "portal", { intentKey: `${INTENT}-b` })).status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 2 });
  });

  test("a failed command is reclaimed by the same key and sends once more", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    globalThis.fetch = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;

    const failed = await post(db, "portal", { intentKey: INTENT });
    expect(failed.status).toBe(502);
    expect(db.raw.query("SELECT status FROM billing_gateway_commands").get()).toEqual({ status: "failed" });

    stubGateway(seen);
    const retry = await post(db, "portal", { intentKey: INTENT });
    expect(retry.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(db.raw.query("SELECT status FROM billing_gateway_commands").get()).toEqual({ status: "sent" });
  });

  test("an in-flight claim answers in-progress instead of sending a second command", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);

    // Another request holds the claim and has not recorded an answer yet.
    seed(
      db,
      `INSERT INTO billing_gateway_commands
         (command_id, workspace_id, kind, request_hash, request, status, response, created_at, updated_at)
       VALUES (?, 'ws-acme', 'subscription.portal', ?, '{"kind":"subscription.portal"}', 'pending', NULL, ?, ?)`,
      `ws-acme:subscription.portal:${INTENT}`,
      await sha256Hex(JSON.stringify({})),
      TS,
      TS,
    );

    const res = await post(db, "portal", { intentKey: INTENT });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "billing_command_in_progress" });
    expect(seen).toHaveLength(0);
  });

  test("an unconfigured gateway refuses without persisting a command", async () => {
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
          BILLING_GATEWAY_URL: GATEWAY_URL,
          BILLING_GATEWAY_SECRET: GATEWAY_SECRET,
        },
      });
      expect(res.status).toBe(404);
    }
    expect(calls).toBe(0);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 0 });
  });

  test("two simultaneous identical submissions send once and answer the same url", async () => {
    const db = fixture();
    let sends = 0;
    let enteredSend: () => void = () => {};
    const sendEntered = new Promise<void>((resolve) => {
      enteredSend = resolve;
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sends += 1;
      const commandId = (JSON.parse(String(init?.body)) as { commandId: string }).commandId;
      enteredSend();
      await gate;
      return new Response(
        JSON.stringify({ commandId, url: "https://gateway.example.com/session/1" }),
        { headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    // The first request must reach the gateway BEFORE the second is fired, so
    // the claim is provably committed and the barrier is the test's own.
    const first = post(db, "portal", { intentKey: INTENT });
    await sendEntered;
    expect(sends).toBe(1);

    const second = post(db, "portal", { intentKey: INTENT });
    // The second has observed the live claim: it is answered without a send,
    // and its answer is available while the first send is still held open.
    const secondResponse = await second;
    expect(secondResponse.status).toBe(409);
    expect(await secondResponse.json()).toMatchObject({ error: "billing_command_in_progress" });
    expect(sends).toBe(1);

    release();
    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);
    expect(await firstResponse.json()).toMatchObject({ url: "https://gateway.example.com/session/1" });

    // One claim and one send for the whole episode.
    expect(sends).toBe(1);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_gateway_commands").get()).toEqual({ n: 1 });

    // A retry after the winner landed converges on the recorded answer.
    const after = await post(db, "portal", { intentKey: INTENT });
    expect(after.status).toBe(200);
    expect(await after.json()).toMatchObject({ url: "https://gateway.example.com/session/1" });
    expect(sends).toBe(1);
  });

  test("an abandoned claim is recovered after its lease expires, under the same id", async () => {
    const db = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);

    // A sender was killed between committing the claim and sending.
    seed(
      db,
      `INSERT INTO billing_gateway_commands
         (command_id, workspace_id, kind, request_hash, request, status, response,
          lease_token, lease_until, created_at, updated_at)
       VALUES (?, 'ws-acme', 'subscription.portal', ?, '{"kind":"subscription.portal"}', 'pending', NULL,
               'dead-sender', ?, ?, ?)`,
      `ws-acme:subscription.portal:${INTENT}`,
      await sha256Hex(JSON.stringify({})),
      new Date(Date.now() - 1000).toISOString(),
      TS,
      TS,
    );

    // A LIVE lease still blocks a second sender.
    seed(
      db,
      `UPDATE billing_gateway_commands SET lease_until = ?2 WHERE command_id = ?1`,
      `ws-acme:subscription.portal:${INTENT}`,
      new Date(Date.now() + 60_000).toISOString(),
    );
    expect((await post(db, "portal", { intentKey: INTENT })).status).toBe(409);
    expect(seen).toHaveLength(0);

    // Once it expires the same key takes over and sends under the SAME id.
    seed(
      db,
      `UPDATE billing_gateway_commands SET lease_until = ?2 WHERE command_id = ?1`,
      `ws-acme:subscription.portal:${INTENT}`,
      new Date(Date.now() - 1000).toISOString(),
    );
    const res = await post(db, "portal", { intentKey: INTENT });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect((seen[0]!.body as { commandId: string }).commandId).toBe(`ws-acme:subscription.portal:${INTENT}`);
    expect(db.raw.query("SELECT status FROM billing_gateway_commands").get()).toEqual({ status: "sent" });
  });

  test("a takeover replays the original command while a late first attempt is fenced out", async () => {
    const db = fixture();
    const commandId = `ws-acme:subscription.portal:${INTENT}`;
    // Every actual outbound body, so both sends can be compared field for field.
    const bodies: Array<{ commandId: string; workspaceId: string; command: unknown }> = [];
    // Whether each call REUSED an already-recorded outcome or created it.
    const outcomeSource: Array<"created" | "replayed"> = [];
    let calls = 0;
    let entered: () => void = () => {};
    const firstEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    // An IDEMPOTENT gateway: the outcome is recorded by command id BEFORE the
    // answer is delivered, so a second delivery finds it and returns it. The
    // first call's record is created while its response is still lost.
    const recorded = new Map<string, string>();
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      const body = JSON.parse(String(init?.body)) as {
        commandId: string;
        workspaceId: string;
        command: unknown;
      };
      bodies.push(body);

      // PROCESS the request first: record its outcome before anyone waits.
      const existing = recorded.get(body.commandId);
      const url = existing ?? "https://gateway.example.com/checkout";
      recorded.set(body.commandId, url);
      outcomeSource.push(existing === undefined ? "created" : "replayed");

      if (calls === 1) {
        // Processed and recorded, but the answer never reaches the route.
        entered();
        await firstHeld;
      }
      return new Response(JSON.stringify({ commandId: body.commandId, url }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const firstAttempt = post(db, "portal", { intentKey: INTENT });
    // The stub, not a sleep, says the first attempt is inside the gateway.
    await firstEntered;
    expect(calls).toBe(1);
    // Attempt 1 already recorded the outcome, even though its answer is lost.
    expect(recorded.get(commandId)).toBe("https://gateway.example.com/checkout");
    expect(outcomeSource).toEqual(["created"]);
    expect(db.raw.query("SELECT status FROM billing_gateway_commands").get()).toEqual({ status: "pending" });

    // The lease expires while attempt 1 is still hanging.
    seed(
      db,
      `UPDATE billing_gateway_commands SET lease_until = ?2 WHERE command_id = ?1`,
      commandId,
      new Date(Date.now() - 1000).toISOString(),
    );

    // Attempt 2 is the REAL route: it takes the claim over and replays.
    const takeover = await post(db, "portal", { intentKey: INTENT });
    expect(takeover.status).toBe(200);
    expect(await takeover.json()).toMatchObject({ url: "https://gateway.example.com/checkout" });
    expect(calls).toBe(2);
    // The takeover FOUND the outcome the first call recorded; it did not create it.
    expect(outcomeSource).toEqual(["created", "replayed"]);

    // Both actual sends carry the SAME command id and the SAME payload.
    expect(bodies).toHaveLength(2);
    expect(bodies[1]!.commandId).toBe(bodies[0]!.commandId);
    expect(bodies[1]!.commandId).toBe(commandId);
    expect(bodies[1]!.workspaceId).toBe(bodies[0]!.workspaceId);
    expect(bodies[1]!.command).toEqual(bodies[0]!.command);
    expect(bodies[1]!.command).toEqual({ kind: "subscription.portal" });

    // Attempt 1's late answer arrives now; its fenced write must lose.
    releaseFirst();
    const late = await firstAttempt;
    expect(late.status).toBe(200);
    // It replays the recorded outcome too: it never rewrote it.
    expect(await late.json()).toMatchObject({ url: "https://gateway.example.com/checkout" });

    const settled = db.raw
      .query("SELECT status, response, lease_token FROM billing_gateway_commands WHERE command_id = ?")
      .get(commandId) as { status: string; response: string; lease_token: string | null };
    expect(settled.status).toBe("sent");
    expect(JSON.parse(settled.response)).toEqual({ url: "https://gateway.example.com/checkout" });
    expect(settled.lease_token).toMatch(/^[0-9a-f-]{36}$/);

    // And the intent keeps answering the recorded result without a third send.
    const after = await post(db, "portal", { intentKey: INTENT });
    expect(await after.json()).toMatchObject({ url: "https://gateway.example.com/checkout" });
    expect(calls).toBe(2);
    expect(outcomeSource).toEqual(["created", "replayed"]);
  });

  test("a late first attempt cannot overwrite a DIFFERENT recorded answer", async () => {
    const db = fixture();
    const commandId = `ws-acme:subscription.portal:${INTENT}`;
    let calls = 0;
    let entered: () => void = () => {};
    const firstEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    // A NON-idempotent stub on purpose: the two attempts answer differently, so
    // a late write that slipped past the fence would be visible in the journal.
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      const asked = (JSON.parse(String(init?.body)) as { commandId: string }).commandId;
      if (calls === 1) {
        entered();
        await firstHeld;
        return new Response(JSON.stringify({ commandId: asked, url: "https://gateway.example.com/late" }), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ commandId: asked, url: "https://gateway.example.com/winner" }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const firstAttempt = post(db, "portal", { intentKey: INTENT });
    await firstEntered;
    seed(
      db,
      `UPDATE billing_gateway_commands SET lease_until = ?2 WHERE command_id = ?1`,
      commandId,
      new Date(Date.now() - 1000).toISOString(),
    );

    const takeover = await post(db, "portal", { intentKey: INTENT });
    expect(await takeover.json()).toMatchObject({ url: "https://gateway.example.com/winner" });

    releaseFirst();
    await firstAttempt;

    const settled = db.raw
      .query("SELECT status, response FROM billing_gateway_commands WHERE command_id = ?")
      .get(commandId) as { status: string; response: string };
    // The winner's answer stands; the late sender's token no longer owns the row.
    expect(settled.status).toBe("sent");
    expect(JSON.parse(settled.response)).toEqual({ url: "https://gateway.example.com/winner" });
  });

  test("a sender whose lease expires during the renewal await does not send", async () => {
    const base = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);
    const commandId = `ws-acme:subscription.portal:${INTENT}`;

    // A renewal that is slow enough to outlive the lease: while its own await is
    // outstanding, the row's deadline passes and another owner takes the claim.
    let expired = false;
    const racing: TestD1 = {
      ...base,
      prepare(query: string) {
        const statement = base.prepare(query);
        // The pre-send renewal statement, identified by its own SQL clock.
        const watched = query.includes("SET lease_until = strftime") && query.includes("lease_until >= strftime");
        return new Proxy(statement, {
          get(target, property, receiver) {
            if (property === "bind" && watched) {
              return (...values: unknown[]) => {
                const bound = target.bind(...values);
                return new Proxy(bound, {
                  get(boundTarget, boundProperty, boundReceiver) {
                    if (boundProperty === "run") {
                      return async () => {
                        // Awaited BEFORE the statement lands, so the lease the
                        // renewal would extend has already lapsed.
                        await Bun.sleep(5);
                        const result = await boundTarget.run();
                        expired = true;
                        // The lease lapses while the renewal waits; the token is
                        // deliberately UNCHANGED, so only the time check can
                        // refuse this attempt.
                        seed(
                          base,
                          `UPDATE billing_gateway_commands SET lease_until = ?2 WHERE command_id = ?1`,
                          commandId,
                          new Date(Date.now() - 1000).toISOString(),
                        );
                        return result;
                      };
                    }
                    const value = Reflect.get(boundTarget, boundProperty, boundReceiver);
                    return typeof value === "function" ? value.bind(boundTarget) : value;
                  },
                });
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    };

    const res = await call(racing, "/ws-acme/api/billing/subscription/portal", {
      login: "dana",
      method: "POST",
      body: { intentKey: INTENT },
      env: { BILLING_GATEWAY_URL: GATEWAY_URL, BILLING_GATEWAY_SECRET: GATEWAY_SECRET },
    });

    // The renewal round-trip completed, but the read-back found the lease already
    // lapsed (same token), so the request never reached the gateway.
    expect(expired).toBe(true);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "billing_command_in_progress" });
    expect(seen).toHaveLength(0);
  });

  test("a sender that lost its lease before the send does not send at all", async () => {
    const base = fixture();
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);
    const commandId = `ws-acme:subscription.portal:${INTENT}`;

    // A claim that expired: the takeover below will legitimately win it.
    seed(
      base,
      `INSERT INTO billing_gateway_commands
         (command_id, workspace_id, kind, request_hash, request, status, response,
          lease_token, lease_until, created_at, updated_at)
       VALUES (?, 'ws-acme', 'subscription.portal', ?, '{"kind":"subscription.portal"}', 'pending', NULL,
               'first-owner', ?, ?, ?)`,
      commandId,
      await sha256Hex(JSON.stringify({})),
      new Date(Date.now() - 1000).toISOString(),
      TS,
      TS,
    );

    // A second actor takes the claim over EXACTLY when this attempt reclaims it,
    // which is the window the pre-send fence exists for.
    let stolen = false;
    const racing: TestD1 = {
      ...base,
      prepare(query: string) {
        const statement = base.prepare(query);
        // The reclaim statement, matched by its own SQL-clock deadline.
        const watched = query.includes("SET lease_token = ?2, lease_until = strftime");
        return new Proxy(statement, {
          get(target, property, receiver) {
            if (property === "bind" && watched) {
              return (...values: unknown[]) => {
                const bound = target.bind(...values);
                return new Proxy(bound, {
                  get(boundTarget, boundProperty, boundReceiver) {
                    if (boundProperty === "run") {
                      return async () => {
                        const result = await boundTarget.run();
                        if (!stolen) {
                          stolen = true;
                          seed(
                            base,
                            `UPDATE billing_gateway_commands
                                SET lease_token = 'the-winner', lease_until = ?2
                              WHERE command_id = ?1`,
                            commandId,
                            new Date(Date.now() + 60_000).toISOString(),
                          );
                        }
                        return result;
                      };
                    }
                    const value = Reflect.get(boundTarget, boundProperty, boundReceiver);
                    return typeof value === "function" ? value.bind(boundTarget) : value;
                  },
                });
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    };

    const res = await call(racing, "/ws-acme/api/billing/subscription/portal", {
      login: "dana",
      method: "POST",
      body: { intentKey: INTENT },
      env: { BILLING_GATEWAY_URL: GATEWAY_URL, BILLING_GATEWAY_SECRET: GATEWAY_SECRET },
    });

    // It reclaimed, then lost the claim: the fence refused, so it never sent.
    expect(stolen).toBe(true);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "billing_command_in_progress" });
    expect(seen).toHaveLength(0);
  });

  test("a failed checkout retry resends the original pinned command, never new terms", async () => {
    const db = fixture();
    await publishPlan(db, "pro", 2900);
    const seen: Array<{ body: Record<string, unknown>; signature: string }> = [];
    stubGateway(seen);
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;

    const timedOut = await post(db, "checkout", { planId: "pro", intentKey: INTENT });
    expect(timedOut.status).toBe(502);
    const original = db.raw
      .query("SELECT request FROM billing_gateway_commands WHERE command_id = ?")
      .get(`ws-acme:subscription.checkout:${INTENT}`) as { request: string };
    const pinned = JSON.parse(original.request) as { catalogVersionId: string };

    // The commercial terms move between the timeout and the retry: a new quota
    // profile would resolve a different snapshot for a fresh quote.
    seed(
      db,
      `INSERT INTO quota_profiles (id, version, effective_from, base_quick, base_standard, base_deep,
         rp_per_credit, byok_rate_bps, notes, created_at, created_by)
       VALUES ('quota-moved', 99, '2026-12-06T00:00:00.000Z', 50, 100, 300, 40, 900, NULL, ?, 'test')`,
      TS,
    );

    stubGateway(seen);
    const retried = await post(db, "checkout", { planId: "pro", intentKey: INTENT });
    expect(retried.status).toBe(200);

    // The outbound command is the ORIGINAL pinned one, not a new quote.
    expect((seen[0]!.body as { command: unknown }).command).toEqual(pinned);
    expect(JSON.parse(original.request)).toEqual(pinned);
    const stored = db.raw
      .query("SELECT request, status FROM billing_gateway_commands WHERE command_id = ?")
      .get(`ws-acme:subscription.checkout:${INTENT}`) as { request: string; status: string };
    expect(JSON.parse(stored.request)).toEqual(pinned);
    expect(stored.status).toBe("sent");
  });

  test("a gateway failure is reported and leaves the command failed, not sent", async () => {
    const db = fixture();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "nope" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const res = await post(db, "portal", { intentKey: INTENT });
    expect(res.status).toBe(502);

    const stored = db.raw
      .query("SELECT command_id, status, response FROM billing_gateway_commands")
      .all() as Array<{ command_id: string; status: string; response: string }>;
    expect(stored).toHaveLength(1);
    expect(stored[0]!.command_id).toBe(`ws-acme:subscription.portal:${INTENT}`);
    expect(stored[0]!.status).toBe("failed");
    expect(JSON.parse(stored[0]!.response)).toEqual({ code: "unavailable", status: 500 });
  });
});
