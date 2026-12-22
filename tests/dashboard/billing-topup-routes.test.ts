import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { BillingHandoffPayloadSchema } from "../../src/contracts/billing-wire";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "billing", "topup", "routes", "session", "32b"].join("-");
const GATEWAY_SECRET = "gateway-shared-secret-value";
const HANDOFF_URL = "https://gateway.example.com/api/billing/handoff";
const TS = "2026-10-01T00:00:00.000Z";
const PAID_PERIOD_END = "2099-01-01T00:00:00.000Z";
const PACK_VERSION_1 = "topup_100:2026-01-01T00:00:00.000Z";
const PACK_VERSION_2 = "topup_100:2026-02-01T00:00:00.000Z";
const DEFAULT_RETURN_PATH = "/dashboard/ws-acme/settings";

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

/** One active Pro tenant plus a second tenant the caller does not belong to. */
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
  seedPackVersion(db);
  return db;
}

function seedPackVersion(
  db: TestD1,
  options: {
    packId?: string;
    effectiveFrom?: string;
    priceCents?: number | null;
    creditMicros?: number;
    maxQuantity?: number;
  } = {},
): void {
  const packId = options.packId ?? "topup_100";
  const effectiveFrom = options.effectiveFrom ?? "2026-01-01T00:00:00.000Z";
  seed(
    db,
    `INSERT INTO billing_topup_catalog_versions (
       id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    `${packId}:${effectiveFrom}`,
    packId,
    effectiveFrom,
    options.priceCents === undefined ? 1000 : options.priceCents,
    options.creditMicros ?? 100_000_000,
    options.maxQuantity ?? 10,
    effectiveFrom,
  );
}

function commandEnv(): Partial<Env> {
  return { BILLING_HANDOFF_URL: HANDOFF_URL, BILLING_GATEWAY_SECRET: GATEWAY_SECRET };
}

async function call(
  db: TestD1,
  path: string,
  options: { login?: string | null; body?: unknown; env?: Partial<Env> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.login !== null) {
    const login = options.login ?? "dana";
    headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  }
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return worker.fetch(
    new Request(`https://worker.local/dashboard${path}`, {
      method: "POST",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
    withSpaAssets(envFor(db, options.env ?? commandEnv())),
  );
}

function post(
  db: TestD1,
  body: Record<string, unknown>,
  options: { login?: string; env?: Partial<Env>; path?: string } = {},
): Promise<Response> {
  return call(db, options.path ?? "/ws-acme/api/billing/top-up/checkout", {
    login: options.login ?? "dana",
    body,
    env: options.env ?? commandEnv(),
  });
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

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type JournalRow = {
  command_id: string;
  kind: string;
  request_hash: string | null;
  request: string;
};

function journal(db: TestD1): JournalRow[] {
  return db.raw
    .query("SELECT command_id, kind, request_hash, request FROM billing_gateway_commands ORDER BY command_id")
    .all() as JournalRow[];
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("POST /dashboard/<ref>/api/billing/top-up/checkout", () => {
  test("an owner opens a signed handoff with default quantity and return path, ignoring client money fields", async () => {
    const db = fixture();
    let outbound = 0;
    globalThis.fetch = (async () => {
      outbound += 1;
      throw new Error("no outbound call expected");
    }) as unknown as typeof fetch;

    const res = await post(db, {
      packId: "topup_100",
      intentKey: "intent-topup-default",
      priceCents: 1,
      creditMicros: 999_999_999,
      amountCents: 1,
    });
    expect(outbound).toBe(0);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as HandoffBody;
    expect(Object.keys(body).sort()).toEqual(["commandId", "handoffUrl", "payload", "signature"]);
    expect(body.commandId).toBe("ws-acme:credit.top_up_checkout:intent-topup-default");
    expect(body.handoffUrl).toBe(HANDOFF_URL);
    expect(body.signature).toBe(await hmacHex(GATEWAY_SECRET, body.payload));

    const decoded = BillingHandoffPayloadSchema.parse(decodeHandoff(body));
    expect(decoded).toMatchObject({
      version: 1,
      commandId: "ws-acme:credit.top_up_checkout:intent-topup-default",
      workspaceId: "ws-acme",
      kind: "credit.top_up_checkout",
      packId: "topup_100",
      packVersionId: PACK_VERSION_1,
      quantity: 1,
      returnUrl: `https://worker.local${DEFAULT_RETURN_PATH}`,
      livemode: false,
    });
    expect("priceCents" in decoded).toBe(false);
    expect("creditMicros" in decoded).toBe(false);
    expect("amountCents" in decoded).toBe(false);
    expect(JSON.stringify(decoded)).not.toContain("priceCents");
    expect(JSON.stringify(decoded)).not.toContain("creditMicros");

    const rows = journal(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      command_id: "ws-acme:credit.top_up_checkout:intent-topup-default",
      kind: "credit.top_up_checkout",
    });
    expect(rows[0]!.request_hash).toBe(
      await sha256Hex(
        JSON.stringify({ packId: "topup_100", quantity: 1, returnPath: DEFAULT_RETURN_PATH }),
      ),
    );
    expect(JSON.parse(rows[0]!.request)).toEqual({
      kind: "credit.top_up_checkout",
      packId: "topup_100",
      packVersionId: PACK_VERSION_1,
      quantity: 1,
    });
  });

  test("explicit quantity and a valid same-workspace return path reach the signed handoff", async () => {
    const db = fixture();
    const returnPath = "/dashboard/ws-acme/settings?tab=credits";
    const res = await post(db, {
      packId: "topup_100",
      quantity: 3,
      returnPath,
      intentKey: "intent-topup-quantity",
    });
    expect(res.status).toBe(200);
    const decoded = decodeHandoff((await res.json()) as HandoffBody);
    expect(decoded).toMatchObject({
      quantity: 3,
      returnUrl: `https://worker.local${returnPath}`,
    });

    const maxQuantity = await post(db, {
      packId: "topup_100",
      quantity: 10,
      intentKey: "intent-topup-max",
    });
    expect(maxQuantity.status).toBe(200);
    expect(decodeHandoff((await maxQuantity.json()) as HandoffBody).quantity).toBe(10);
  });

  test("Free and active Pro are eligible", async () => {
    const pro = fixture();
    const proRes = await post(pro, { packId: "topup_100", intentKey: "intent-topup-pro" });
    expect(proRes.status).toBe(200);

    const free = fixture();
    seed(free, "DELETE FROM workspace_subscriptions WHERE workspace_id = 'ws-acme'");
    const freeRes = await post(free, { packId: "topup_100", intentKey: "intent-topup-free" });
    expect(freeRes.status).toBe(200);
    expect(decodeHandoff((await freeRes.json()) as HandoffBody)).toMatchObject({
      kind: "credit.top_up_checkout",
      workspaceId: "ws-acme",
    });
  });

  test("Unlimited is refused 409 without claiming a command", async () => {
    const db = fixture();
    seed(db, "UPDATE workspace_subscriptions SET plan_id = 'unlimited' WHERE workspace_id = 'ws-acme'");
    const res = await post(db, { packId: "topup_100", intentKey: "intent-topup-unlimited" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "billing_topup_not_applicable" });
    expect(journal(db)).toHaveLength(0);
  });

  test("active paid past_due past grace is refused 409, while within grace remains eligible", async () => {
    const pastDue = fixture();
    seed(
      pastDue,
      "UPDATE workspace_subscriptions SET payment_status = 'past_due', grace_until = '2020-01-01T00:00:00.000Z' WHERE workspace_id = 'ws-acme'",
    );
    const refused = await post(pastDue, {
      packId: "topup_100",
      intentKey: "intent-topup-past-due",
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "billing_subscription_past_due" });
    expect(journal(pastDue)).toHaveLength(0);

    const grace = fixture();
    seed(
      grace,
      "UPDATE workspace_subscriptions SET payment_status = 'past_due', grace_until = '2099-01-01T00:00:00.000Z' WHERE workspace_id = 'ws-acme'",
    );
    const allowed = await post(grace, { packId: "topup_100", intentKey: "intent-topup-grace" });
    expect(allowed.status).toBe(200);
  });

  test("non-member, non-manager, closed checkout and unconfigured gateway are refused without a claim", async () => {
    const outsider = await post(fixture(), {
      packId: "topup_100",
      intentKey: "intent-topup-outsider",
    }, { login: "olga" });
    expect(outsider.status).toBe(404);

    const memberDb = fixture();
    const member = await post(memberDb, {
      packId: "topup_100",
      intentKey: "intent-topup-member",
    }, { login: "frank" });
    expect(member.status).toBe(403);
    expect(await member.json()).toEqual({ error: "forbidden" });
    expect(journal(memberDb)).toHaveLength(0);

    const closedDb = fixture();
    seed(
      closedDb,
      "INSERT INTO server_flags (key, enabled, updated_at, updated_by) VALUES ('billing_checkout_open', 0, ?, 'fixture')",
      TS,
    );
    const closed = await post(closedDb, {
      packId: "topup_100",
      intentKey: "intent-topup-closed",
    });
    expect(closed.status).toBe(403);
    expect(await closed.json()).toEqual({ error: "billing_checkout_closed" });
    expect(journal(closedDb)).toHaveLength(0);

    const unconfiguredDb = fixture();
    const unconfigured = await post(unconfiguredDb, {
      packId: "topup_100",
      intentKey: "intent-topup-unconfigured",
    }, { env: {} });
    expect(unconfigured.status).toBe(503);
    expect(await unconfigured.json()).toEqual({ error: "billing_gateway_unconfigured" });
    expect(journal(unconfiguredDb)).toHaveLength(0);
  });

  test("self-hosted answers 404 before any billing read", async () => {
    const db = fixture();
    const guarded = {
      ...db,
      prepare(query: string) {
        if (/billing_|topup/i.test(query)) throw new Error(`unexpected billing read: ${query}`);
        return db.prepare(query);
      },
    } as TestD1;
    const res = await post(
      db,
      { packId: "topup_100", intentKey: "intent-topup-self-hosted" },
      { env: { DEPLOYMENT_MODE: "self-hosted", DB: guarded } as unknown as Partial<Env> },
    );
    expect(res.status).toBe(404);
    expect(journal(db)).toHaveLength(0);
  });

  test("quantity must be a safe integer in 1..maxQuantity", async () => {
    const db = fixture();
    const cases: unknown[] = [0, -1, 1.5, 11, "2", null, Number.MAX_SAFE_INTEGER + 1];
    for (const [index, quantity] of cases.entries()) {
      const res = await post(db, {
        packId: "topup_100",
        quantity,
        intentKey: `intent-topup-bad-qty-${index}`,
      });
      expect(res.status, String(quantity)).toBe(400);
      expect(await res.json(), String(quantity)).toEqual({ error: "invalid_quantity" });
    }
    expect(journal(db)).toHaveLength(0);
  });

  test("returnPath rejects escape, cross-workspace, scheme, backslash and CRLF inputs", async () => {
    const db = fixture();
    const cases: unknown[] = [
      "https://evil.example/dashboard/ws-acme/settings",
      "//evil.example/dashboard/ws-acme/settings",
      "/dashboard/ws-other/settings",
      "/dashboard/ws-acme/../ws-other/settings",
      "/dashboard/ws-acme/%2e%2e/ws-other",
      "/dashboard/ws-acme/settings\\evil",
      "/dashboard/ws-acme/settings\r\nx: y",
      "/dashboard/ws-acme/%0d%0ax: y",
      "dashboard/ws-acme/settings",
      "/dashboard/ws-acme",
      42,
    ];
    for (const [index, returnPath] of cases.entries()) {
      const res = await post(db, {
        packId: "topup_100",
        returnPath,
        intentKey: `intent-topup-bad-path-${index}`,
      });
      expect(res.status, String(returnPath)).toBe(400);
      expect(await res.json(), String(returnPath)).toEqual({ error: "invalid_return_path" });
    }
    expect(journal(db)).toHaveLength(0);
  });

  test("identical retry reuses the pinned pack version; changed payload conflicts; a new intent re-quotes", async () => {
    const db = fixture();
    const body = {
      packId: "topup_100",
      quantity: 2,
      returnPath: "/dashboard/ws-acme/settings?x=1",
      intentKey: "intent-topup-idem-1",
    };
    const first = await post(db, body);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as HandoffBody;
    expect(decodeHandoff(firstBody)).toMatchObject({
      packVersionId: PACK_VERSION_1,
      quantity: 2,
      returnUrl: "https://worker.local/dashboard/ws-acme/settings?x=1",
    });

    seedPackVersion(db, {
      effectiveFrom: "2026-02-01T00:00:00.000Z",
      priceCents: 1200,
    });

    const retry = await post(db, body);
    expect(retry.status).toBe(200);
    const retryBody = (await retry.json()) as HandoffBody;
    expect(retryBody.commandId).toBe(firstBody.commandId);
    expect(decodeHandoff(retryBody)).toMatchObject({
      packVersionId: PACK_VERSION_1,
      quantity: 2,
    });
    expect(journal(db)).toHaveLength(1);
    expect(JSON.parse(journal(db)[0]!.request).packVersionId).toBe(PACK_VERSION_1);

    const conflict = await post(db, { ...body, quantity: 3 });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: "billing_intent_conflict",
      commandId: firstBody.commandId,
    });
    expect(journal(db)).toHaveLength(1);

    const changedPath = await post(db, {
      ...body,
      returnPath: "/dashboard/ws-acme/settings?x=2",
    });
    expect(changedPath.status).toBe(409);
    expect(await changedPath.json()).toEqual({
      error: "billing_intent_conflict",
      commandId: firstBody.commandId,
    });

    const fresh = await post(db, { ...body, intentKey: "intent-topup-idem-2" });
    expect(fresh.status).toBe(200);
    expect(decodeHandoff((await fresh.json()) as HandoffBody)).toMatchObject({
      packVersionId: PACK_VERSION_2,
      quantity: 2,
    });
  });
});
