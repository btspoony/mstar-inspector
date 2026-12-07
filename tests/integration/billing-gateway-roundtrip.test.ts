/**
 * The local signed round trip with the deployment-private payment gateway.
 *
 * Every surface is the real Inspector Worker fed a migrated in-memory D1: the
 * tenant command routes sign an outbound canonical command against an
 * in-process gateway double, the catalog feed answers the same signed request
 * the private adapter sends, and canonical events arrive on the signed intake.
 * The synthetic wire fixture proves the documented HMAC vector without
 * importing a private module or requiring a sibling checkout.
 *
 * Offline only: no provider, deployment, webhook or real credential is used.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import {
  BILLING_SIGNATURE_HEADER,
  BILLING_TIMESTAMP_HEADER,
  BILLING_TIMESTAMP_WINDOW_SEC,
  signBillingRequest,
} from "../../src/worker/billing-gateway";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { readWorkspaceBillingProjection } from "../../src/store/billing-projection";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";
import fixture from "../fixtures/billing-wire/request-response.json";

const SESSION_SECRET = ["integration", "billing", "session", "secret", "32b"].join("-");
/** The fixture's synthetic secret, not a credential. */
const SECRET = fixture.signature.secret;
const GATEWAY_URL = "https://gateway.example.com/commands";
const WORKSPACE = "ws-acme";
const SUBSCRIPTION_REF = "sub-1";
const PLAN_ID = "pro";
// Pro's 20 000 RP at 20 RP per Credit, the same arithmetic the catalogue freezes.
const INCLUDED_MICROS = 1_000_000_000;
const FREE_MICROS = 100_000_000;
const DAY_MS = 24 * 3_600_000;

const NOW = Date.now();
const NOW_ISO = new Date(NOW).toISOString();
const SNAPSHOT_FROM = new Date(NOW - DAY_MS).toISOString();
const PRO_SNAPSHOT_ID = `${PLAN_ID}:${SNAPSHOT_FROM}`;
const PERIOD_START = new Date(NOW - 3_600_000).toISOString();
const PERIOD_END = new Date(NOW + 30 * DAY_MS).toISOString();
// A renewal period that has already begun: the intake applies it instead of
// deferring it, so the ordered-delivery path is exercised without a clock jump.
const RENEWED_START = new Date(NOW - 1_800_000).toISOString();
const RENEWED_END = new Date(NOW + 60 * DAY_MS).toISOString();

const PLAN_KEYS = [
  "active",
  "appsPerWorkspace",
  "byokRateBps",
  "catalogVersionId",
  "createdAt",
  "creditsUnlimited",
  "currency",
  "effectiveFrom",
  "includedCreditMicros",
  "includedMembers",
  "name",
  "planId",
  "priceCents",
  "rpPerCredit",
  "sharedBotAllowed",
].sort();

const enc = new TextEncoder();

/**
 * The independent wire oracle: HMAC-SHA256 over `timestamp + "." + raw body
 * bytes`, lowercase bare hex. Written against WebCrypto directly so it shares
 * no code with the production signer.
 */
async function oracleSignature(secret: string, signedInput: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(signedInput)));
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type SnapshotSeed = {
  planId: string;
  priceCents: number;
  includedCreditMicros: number;
};

function insertSnapshot(db: TestD1, seed: SnapshotSeed): string {
  const id = `${seed.planId}:${SNAPSHOT_FROM}`;
  db.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members,
         apps_per_workspace, shared_bot_allowed, included_credit_micros,
         credits_unlimited, rp_per_credit, byok_rate_bps, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 20, 500, ?)`,
    )
    .run(
      id,
      seed.planId,
      SNAPSHOT_FROM,
      seed.priceCents,
      5,
      seed.planId === "free" ? 0 : null,
      0,
      seed.includedCreditMicros,
      SNAPSHOT_FROM,
    );
  return id;
}

function seedUser(db: TestD1, login: string): string {
  const id = crypto.randomUUID();
  db.raw
    .prepare(
      "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    )
    .run(id, login, NOW_ISO);
  return id;
}

/**
 * One owner and one sellable Pro plan. Both `free` and `pro` have a covering
 * immutable snapshot, so the feed never has to invent a plan, and the Pro
 * period is priced for the refund arithmetic.
 */
function fixtureDb(): TestD1 {
  const db = createMigratedTestD1();
  // 0121 seeds a quota profile from the database clock; with it in force the
  // first quote would append a second snapshot at the write clock. Removing it
  // leaves 0063's profile, so the seeded immutable snapshot is the one quoted.
  db.raw.prepare("DELETE FROM quota_profile_plans WHERE profile_id = 'quota-v2-large-base'").run();
  db.raw.prepare("DELETE FROM quota_profiles WHERE id = 'quota-v2-large-base'").run();
  db.raw
    .prepare("UPDATE plans SET monthly_price_cents = 2000, included_members = 5 WHERE id = 'pro'")
    .run();
  insertSnapshot(db, { planId: "free", priceCents: 0, includedCreditMicros: FREE_MICROS });
  insertSnapshot(db, { planId: "pro", priceCents: 2000, includedCreditMicros: INCLUDED_MICROS });
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)")
    .run(WORKSPACE, "acme", "Acme", NOW_ISO);
  db.raw
    .prepare("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)")
    .run(WORKSPACE, seedUser(db, "dana"), NOW_ISO);
  return db;
}

function saasEnv(db: TestD1): Env {
  return withSpaAssets({
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    BILLING_GATEWAY_URL: GATEWAY_URL,
    BILLING_GATEWAY_SECRET: SECRET,
    DB: db,
  } as unknown as Env);
}

type EventOverrides = {
  sourceEventId?: string;
  sequence?: number;
  type?: string;
  source?: string;
  periodStart?: string;
  periodEnd?: string;
  subscriptionRef?: string;
  catalogVersionId?: string;
  payload?: Record<string, unknown>;
};

function canonicalEvent(overrides: EventOverrides = {}): Record<string, unknown> {
  const type = overrides.type ?? "subscription.started";
  const periodPayload = {
    subscriptionRef: overrides.subscriptionRef ?? SUBSCRIPTION_REF,
    planId: PLAN_ID,
    periodStart: overrides.periodStart ?? PERIOD_START,
    periodEnd: overrides.periodEnd ?? PERIOD_END,
    ...(overrides.catalogVersionId === undefined ? {} : { catalogVersionId: overrides.catalogVersionId }),
  };
  return {
    version: 1,
    source: overrides.source ?? "gateway",
    sourceEventId: overrides.sourceEventId ?? `evt-${type}-1`,
    workspaceId: WORKSPACE,
    sequence: overrides.sequence ?? 1,
    type,
    occurredAt: NOW_ISO,
    effectiveAt: NOW_ISO,
    payload: overrides.payload ?? periodPayload,
  };
}

function lifecycleEvent(
  type: "subscription.canceled" | "subscription.past_due" | "subscription.recovered" | "subscription.expired",
  sequence: number,
): Record<string, unknown> {
  return canonicalEvent({
    type,
    sequence,
    sourceEventId: `evt-${type}`,
    payload: { subscriptionRef: SUBSCRIPTION_REF },
  });
}

function refundEvent(overrides: {
  sequence: number;
  sourceEventId: string;
  kind: "full" | "partial";
  amountCents: number;
  cumulativeAmountCents: number;
  periodStart?: string;
}): Record<string, unknown> {
  return canonicalEvent({
    type: "subscription.refunded",
    sequence: overrides.sequence,
    sourceEventId: overrides.sourceEventId,
    payload: {
      subscriptionRef: SUBSCRIPTION_REF,
      periodStart: overrides.periodStart ?? PERIOD_START,
      refundId: overrides.sourceEventId,
      kind: overrides.kind,
      amountCents: overrides.amountCents,
      cumulativeAmountCents: overrides.cumulativeAmountCents,
    },
  });
}

/** One signed canonical delivery; the bytes that are signed are the bytes sent. */
async function signedPost(db: TestD1, event: unknown, timestamp?: number): Promise<Response> {
  const raw = JSON.stringify(event);
  const ts = String(timestamp ?? Math.floor(Date.now() / 1000));
  return worker.fetch(
    new Request("https://worker.local/api/billing/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [BILLING_TIMESTAMP_HEADER]: ts,
        [BILLING_SIGNATURE_HEADER]: await signBillingRequest(SECRET, ts, raw),
      },
      body: raw,
    }),
    saasEnv(db),
  );
}

/** One signed empty-body feed GET, the request the private adapter sends. */
async function signedFeed(db: TestD1): Promise<Response> {
  const ts = String(Math.floor(Date.now() / 1000));
  return worker.fetch(
    new Request("https://worker.local/api/billing/gateway/catalog", {
      headers: {
        [BILLING_TIMESTAMP_HEADER]: ts,
        [BILLING_SIGNATURE_HEADER]: await oracleSignature(SECRET, `${ts}.`),
      },
    }),
    saasEnv(db),
  );
}

async function tenantCommand(
  db: TestD1,
  path: "checkout" | "portal" | "cancel",
  body: Record<string, unknown>,
): Promise<Response> {
  const cookie = await createSessionValue("dana", null, SESSION_SECRET);
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${WORKSPACE}/api/billing/subscription/${path}`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "content-type": "application/json",
        Cookie: `${SESSION_COOKIE}=${cookie}`,
      },
      body: JSON.stringify(body),
    }),
    saasEnv(db),
  );
}

type SeenCommand = {
  workspaceId: string;
  commandId: string;
  command: Record<string, unknown>;
  timestamp: string;
  body: string;
  signature: string;
};

/** An in-process gateway double: it verifies nothing itself, the test does. */
function installGatewayDouble(seen: SeenCommand[]): void {
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const body = String(init?.body);
    const parsed = JSON.parse(body) as {
      commandId: string;
      workspaceId: string;
      command: Record<string, unknown>;
    };
    seen.push({
      workspaceId: parsed.workspaceId,
      commandId: parsed.commandId,
      command: parsed.command,
      timestamp: headers.get(BILLING_TIMESTAMP_HEADER) ?? "",
      body,
      signature: headers.get(BILLING_SIGNATURE_HEADER) ?? "",
    });
    return Response.json({
      commandId: parsed.commandId,
      url: `https://gateway.example.com/session/${parsed.commandId}`,
    });
  }) as unknown as typeof fetch;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

type SubscriptionRow = {
  plan_id: string;
  status: string;
  subscription_ref: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  catalog_version_id: string | null;
  cancel_at_period_end: number;
  payment_status: string;
  grace_until: string | null;
  refunded_cents: number;
};

function subscriptionRow(db: TestD1): SubscriptionRow | null {
  return db.raw
    .prepare(
      `SELECT plan_id, status, subscription_ref, current_period_start, current_period_end,
              catalog_version_id, cancel_at_period_end, payment_status, grace_until, refunded_cents
         FROM workspace_subscriptions WHERE workspace_id = ?`,
    )
    .get(WORKSPACE) as SubscriptionRow | null;
}

type LotRow = { id: string; source: string; granted_micros: number; remaining_micros: number; expires_at: string | null; catalog_version_id: string | null };

function lotsOf(db: TestD1): LotRow[] {
  return db.raw
    .prepare(
      `SELECT id, source, granted_micros, remaining_micros, expires_at, catalog_version_id
         FROM billing_credit_lots WHERE workspace_id = ? ORDER BY sequence`,
    )
    .all(WORKSPACE) as LotRow[];
}

function inboxOutcomes(db: TestD1): string[] {
  return (
    db.raw
      .prepare("SELECT outcome FROM billing_events WHERE workspace_id = ? ORDER BY sequence")
      .all(WORKSPACE) as Array<{ outcome: string }>
  ).map((row) => row.outcome);
}

function count(db: TestD1, table: "billing_credit_lots" | "billing_credit_entries" | "billing_events"): number {
  const row = db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(WORKSPACE);
  return (row as { n: number } | null)?.n ?? 0;
}

/** Every key in a decoded JSON document, so a payload shape is checkable. */
function keysOf(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) keysOf(item, into);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      into.push(key);
      keysOf(child, into);
    }
  }
  return into;
}

describe("tenant commands cross the signed gateway boundary", () => {
  test("checkout, portal and cancel each send one signed canonical command and write no entitlement", async () => {
    const db = fixtureDb();
    const seen: SeenCommand[] = [];
    installGatewayDouble(seen);

    const checkout = await tenantCommand(db, "checkout", {
      planId: PLAN_ID,
      intentKey: "intent-checkout-0001",
      // A client-supplied price and catalog id must never reach the command.
      priceCents: 1,
      catalogVersionId: "forged",
    });
    const portal = await tenantCommand(db, "portal", { intentKey: "intent-portal-0001" });
    const cancel = await tenantCommand(db, "cancel", { atPeriodEnd: true, intentKey: "intent-cancel-0001" });

    for (const response of [checkout, portal, cancel]) expect(response.status).toBe(200);
    expect(seen).toHaveLength(3);
    expect(seen.map((entry) => entry.workspaceId)).toEqual([WORKSPACE, WORKSPACE, WORKSPACE]);
    expect(seen.map((entry) => entry.command)).toEqual([
      { kind: "subscription.checkout", planId: PLAN_ID, catalogVersionId: PRO_SNAPSHOT_ID },
      { kind: "subscription.portal" },
      { kind: "subscription.cancel", atPeriodEnd: true },
    ]);

    // The outbound bytes are the signed bytes, in the window, and only the
    // canonical command shape crosses.
    for (const entry of seen) {
      expect(entry.signature).toBe(await oracleSignature(SECRET, `${entry.timestamp}.${entry.body}`));
      expect(Math.abs(Math.floor(Date.now() / 1000) - Number(entry.timestamp))).toBeLessThanOrEqual(
        BILLING_TIMESTAMP_WINDOW_SEC,
      );
      expect(entry.signature).toMatch(/^[0-9a-f]{64}$/);
      expect(Object.keys(JSON.parse(entry.body) as object).sort()).toEqual(
        ["command", "commandId", "workspaceId"].sort(),
      );
    }

    for (const response of [checkout, portal, cancel]) {
      const body = (await response.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["commandId", "url"].sort());
      expect(body.url).toMatch(/^https:\/\/gateway\.example\.com\/session\//);
    }

    const journal = db.raw
      .prepare("SELECT command_id, kind, status FROM billing_gateway_commands ORDER BY command_id")
      .all() as Array<{ command_id: string; kind: string; status: string }>;
    expect(journal).toEqual([
      { command_id: `${WORKSPACE}:subscription.cancel:intent-cancel-0001`, kind: "subscription.cancel", status: "sent" },
      { command_id: `${WORKSPACE}:subscription.checkout:intent-checkout-0001`, kind: "subscription.checkout", status: "sent" },
      { command_id: `${WORKSPACE}:subscription.portal:intent-portal-0001`, kind: "subscription.portal", status: "sent" },
    ]);
    // A command records intent; only a canonical event changes entitlement.
    expect(subscriptionRow(db)).toBeNull();
    expect(count(db, "billing_credit_lots")).toBe(0);
  });
});

describe("the catalog feed and the canonical intake share one authority", () => {
  test("checkout pins the snapshot the feed serves and the started event pins it again", async () => {
    const db = fixtureDb();
    const seen: SeenCommand[] = [];
    installGatewayDouble(seen);

    expect((await tenantCommand(db, "checkout", { planId: PLAN_ID, intentKey: "intent-feed-0001" })).status).toBe(200);
    const pinned = seen[0]!.command.catalogVersionId;
    expect(pinned).toBe(PRO_SNAPSHOT_ID);
    if (typeof pinned !== "string") throw new Error("checkout did not pin a catalog version");

    const feed = await signedFeed(db);
    expect(feed.status).toBe(200);
    expect(feed.headers.get("cache-control")).toBe("no-store");
    const body = (await feed.json()) as {
      version: number;
      supportedCurrencies: string[];
      plans: Array<Record<string, unknown>>;
    };
    expect(body.version).toBe(1);
    expect(body.supportedCurrencies).toEqual(["USD"]);
    expect(body.plans.map((plan) => plan.planId)).toEqual(["free", "pro"]);
    for (const plan of body.plans) {
      expect(Object.keys(plan).sort()).toEqual(PLAN_KEYS);
      expect(plan.currency).toBe("USD");
    }
    expect(body.plans.find((plan) => plan.planId === PLAN_ID)?.catalogVersionId).toBe(pinned);

    const started = await signedPost(
      db,
      canonicalEvent({ catalogVersionId: pinned }),
    );
    expect(started.status).toBe(200);
    expect(await started.json()).toEqual({ outcome: "applied", sequence: 1 });
    const subscription = subscriptionRow(db)!;
    expect(subscription).toMatchObject({
      plan_id: PLAN_ID,
      status: "active",
      subscription_ref: SUBSCRIPTION_REF,
      current_period_start: PERIOD_START,
      current_period_end: PERIOD_END,
      catalog_version_id: pinned,
    });
    expect(lotsOf(db)).toEqual([
      {
        id: `subscription:${WORKSPACE}:${SUBSCRIPTION_REF}:${PERIOD_START}`,
        source: "subscription",
        granted_micros: INCLUDED_MICROS,
        remaining_micros: INCLUDED_MICROS,
        expires_at: PERIOD_END,
        catalog_version_id: pinned,
      },
    ]);
    expect((await readWorkspaceBillingProjection(db, WORKSPACE))?.balanceMicros).toBe(INCLUDED_MICROS);
  });
});

describe("the canonical lifecycle drives the subscription and its allowance", () => {
  test("started, renewed, past due and recovered move the period and payment state", async () => {
    const db = fixtureDb();
    expect((await signedPost(db, canonicalEvent())).status).toBe(200);

    const applied = await signedPost(
      db,
      canonicalEvent({
        type: "subscription.renewed",
        sequence: 2,
        periodStart: RENEWED_START,
        periodEnd: RENEWED_END,
      }),
    );
    expect(await applied.json()).toEqual({ outcome: "applied", sequence: 2 });
    expect(subscriptionRow(db)).toMatchObject({
      current_period_start: RENEWED_START,
      current_period_end: RENEWED_END,
      status: "active",
    });
    // The first period's allowance has not ended, so the renewal adds beside it.
    expect(lotsOf(db)).toHaveLength(2);
    expect((await readWorkspaceBillingProjection(db, WORKSPACE))?.includedRemainingMicros).toBe(2 * INCLUDED_MICROS);

    const pastDue = await signedPost(db, lifecycleEvent("subscription.past_due", 3));
    expect(pastDue.status).toBe(200);
    const atPastDue = subscriptionRow(db)!;
    expect(atPastDue.status).toBe("active");
    expect(atPastDue.payment_status).toBe("past_due");
    expect(Date.parse(atPastDue.grace_until!) - Date.parse(NOW_ISO)).toBe(72 * 3_600_000);

    const recovered = await signedPost(db, lifecycleEvent("subscription.recovered", 4));
    expect(recovered.status).toBe(200);
    expect(subscriptionRow(db)).toMatchObject({ status: "active", payment_status: "current", grace_until: null });
    expect(inboxOutcomes(db)).toEqual(["applied", "applied", "applied", "applied"]);
  });

  test("a provider cancellation keeps access until expiry, then expires the allowance", async () => {
    const db = fixtureDb();
    expect((await signedPost(db, canonicalEvent())).status).toBe(200);
    expect((await signedPost(db, lifecycleEvent("subscription.canceled", 2))).status).toBe(200);

    expect(subscriptionRow(db)).toMatchObject({ status: "active", cancel_at_period_end: 1 });
    expect(lotsOf(db)[0]?.remaining_micros).toBe(INCLUDED_MICROS);

    expect((await signedPost(db, lifecycleEvent("subscription.expired", 3))).status).toBe(200);
    expect(subscriptionRow(db)).toMatchObject({ status: "expired", cancel_at_period_end: 1 });
    expect(lotsOf(db).every((lot) => lot.remaining_micros === 0)).toBe(true);
    expect((await readWorkspaceBillingProjection(db, WORKSPACE))?.includedRemainingMicros).toBe(0);
    const entryKinds = db.raw
      .prepare("SELECT kind FROM billing_credit_entries WHERE workspace_id = ? ORDER BY id")
      .all(WORKSPACE) as Array<{ kind: string }>;
    expect(entryKinds.map((row) => row.kind)).toContain("expire");
  });
});

describe("refunds follow the cumulative snapshot and replay exactly once", () => {
  test("a full refund is terminal and a replay of the same delivery adds no effect", async () => {
    const db = fixtureDb();
    expect((await signedPost(db, canonicalEvent())).status).toBe(200);
    const full = refundEvent({ sequence: 2, sourceEventId: "refund-full-1", kind: "full", amountCents: 2000, cumulativeAmountCents: 2000 });

    expect(await (await signedPost(db, full)).json()).toEqual({ outcome: "applied", sequence: 2 });
    expect(subscriptionRow(db)).toMatchObject({ status: "refunded", refunded_cents: 2000 });
    expect(lotsOf(db).every((lot) => lot.remaining_micros === 0)).toBe(true);

    const entriesAfterRefund = count(db, "billing_credit_entries");
    expect(await (await signedPost(db, full)).json()).toEqual({ outcome: "duplicate" });
    expect(count(db, "billing_credit_entries")).toBe(entriesAfterRefund);
    expect(inboxOutcomes(db)).toEqual(["applied", "applied"]);
  });

  test("each accepted partial refund revokes only its own cumulative delta; a late lower delta is stale", async () => {
    const db = fixtureDb();
    expect((await signedPost(db, canonicalEvent())).status).toBe(200);

    expect(
      (
        await signedPost(
          db,
          refundEvent({ sequence: 2, sourceEventId: "refund-partial-500", kind: "partial", amountCents: 500, cumulativeAmountCents: 500 }),
        )
      ).status,
    ).toBe(200);
    // 1 000 000 000 × 500 ÷ 2000 = 250 000 000 revoked.
    expect(lotsOf(db)[0]?.remaining_micros).toBe(750_000_000);
    expect(subscriptionRow(db)?.refunded_cents).toBe(500);

    expect(
      (
        await signedPost(
          db,
          refundEvent({ sequence: 3, sourceEventId: "refund-partial-1000", kind: "partial", amountCents: 500, cumulativeAmountCents: 1000 }),
        )
      ).status,
    ).toBe(200);
    // 750 000 000 × 500 ÷ 1500 = 250 000 000 more.
    expect(lotsOf(db)[0]?.remaining_micros).toBe(500_000_000);
    expect(subscriptionRow(db)?.refunded_cents).toBe(1000);

    const stale = await signedPost(
      db,
      refundEvent({ sequence: 4, sourceEventId: "refund-partial-late", kind: "partial", amountCents: 250, cumulativeAmountCents: 750 }),
    );
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ outcome: "ignored_stale", sequence: 4 });
    expect(lotsOf(db)[0]?.remaining_micros).toBe(500_000_000);
    expect(subscriptionRow(db)?.refunded_cents).toBe(1000);
    expect(inboxOutcomes(db)).toEqual(["applied", "applied", "applied", "ignored_stale"]);
  });
});

describe("duplicate, stale and conflict are the intake's own decisions", () => {
  test("an identical replay is a duplicate with no second grant", async () => {
    const db = fixtureDb();
    const event = canonicalEvent();
    expect(await (await signedPost(db, event)).json()).toEqual({ outcome: "applied", sequence: 1 });
    expect(await (await signedPost(db, event)).json()).toEqual({ outcome: "duplicate" });

    expect(count(db, "billing_credit_lots")).toBe(1);
    expect(count(db, "billing_events")).toBe(1);
  });

  test("a lower sequence is ignored_stale and cannot rewind the live subscription", async () => {
    const db = fixtureDb();
    await signedPost(db, canonicalEvent({ sourceEventId: "evt-new", sequence: 5 }));
    const stale = await signedPost(
      db,
      canonicalEvent({ sourceEventId: "evt-old", sequence: 3, subscriptionRef: "sub-old" }),
    );

    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ outcome: "ignored_stale", sequence: 3 });
    expect(subscriptionRow(db)?.subscription_ref).toBe(SUBSCRIPTION_REF);
    expect(count(db, "billing_credit_lots")).toBe(1);
  });

  test("a different payload under the same source event is a 409 conflict that writes nothing", async () => {
    const db = fixtureDb();
    await signedPost(db, canonicalEvent());
    const before = subscriptionRow(db);
    const conflict = await signedPost(db, canonicalEvent({ periodEnd: RENEWED_END }));

    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ outcome: "conflict" });
    expect(subscriptionRow(db)).toEqual(before);
    expect(count(db, "billing_credit_lots")).toBe(1);
    expect(count(db, "billing_events")).toBe(1);
  });
});

describe("a delivery refused after verification commits nothing and replays once", () => {
  test("the retry of a failed delivery (the gateway's DLQ replay) applies exactly one effect", async () => {
    const db = fixtureDb();
    const event = canonicalEvent();
    let failOnce = true;
    // A transient store fault AFTER signature verification: the failure the
    // gateway persists and later replays from its dead-letter path.
    const flaky: TestD1 = {
      ...db,
      batch: async (statements) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("synthetic transient store fault");
        }
        return db.batch(statements);
      },
    };

    // The route's sanitized diagnostic is expected; keep the suite output clean.
    const originalWarn = console.warn;
    console.warn = () => {};
    let failed: Response;
    try {
      failed = await signedPost(flaky, event);
    } finally {
      console.warn = originalWarn;
    }
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "billing_unavailable" });
    expect(count(db, "billing_credit_lots")).toBe(0);
    expect(count(db, "billing_events")).toBe(0);

    const replay = await signedPost(db, event);
    expect(await replay.json()).toEqual({ outcome: "applied", sequence: 1 });
    expect(count(db, "billing_credit_lots")).toBe(1);
    expect(count(db, "billing_events")).toBe(1);

    expect(await (await signedPost(db, event)).json()).toEqual({ outcome: "duplicate" });
    expect(count(db, "billing_credit_lots")).toBe(1);
    expect(count(db, "billing_credit_entries")).toBe(1);
  });
});

describe("the canonical boundary refuses what is not canonical", () => {
  test("an unsupported type, an internal source and any currency field are rejected before a write", async () => {
    const db = fixtureDb();
    const cases: Array<{ event: Record<string, unknown>; code: string }> = [
      { event: canonicalEvent({ type: "payment.succeeded" }), code: "type" },
      { event: canonicalEvent({ source: "operator" }), code: "source" },
      {
        event: canonicalEvent({
          payload: {
            subscriptionRef: SUBSCRIPTION_REF,
            planId: PLAN_ID,
            periodStart: PERIOD_START,
            periodEnd: PERIOD_END,
            // Currency conversion never enters the canonical contract.
            currency: "EUR",
          },
        }),
        code: "payload",
      },
    ];
    for (const item of cases) {
      const response = await signedPost(db, item.event);
      expect(response.status, item.code).toBe(400);
      expect(await response.json()).toEqual({ outcome: "rejected", code: item.code, field: expect.any(String) });
    }
    expect(count(db, "billing_events")).toBe(0);
    expect(count(db, "billing_credit_lots")).toBe(0);
  });
});

describe("responses carry the canonical contract and no provider payload", () => {
  test("commands, feed and intake answers expose only documented keys and no secret", async () => {
    const db = fixtureDb();
    installGatewayDouble([]);

    const command = await tenantCommand(db, "checkout", { planId: PLAN_ID, intentKey: "intent-leak-0001" });
    const feed = await signedFeed(db);
    const intake = await signedPost(db, canonicalEvent());
    const responses = [command, feed, intake];

    const forbidden = /"?(provider|customer|card|api_?key|secret|webhook|raw_?payload)"?\s*[:=]/i;
    for (const response of responses) {
      const text = await response.text();
      expect(text).not.toContain(SECRET);
      expect(text).not.toMatch(forbidden);
    }
    expect(feed.headers.get("cache-control")).toBe("no-store");

    // The shared fixture documents the same provider-free shape.
    expect(JSON.stringify(fixture.response.body)).not.toContain(fixture.signature.secret);
    expect(JSON.stringify(fixture.response.body)).not.toMatch(forbidden);
    for (const key of keysOf(fixture.response.body)) expect(key).not.toMatch(/provider|customer|card|api_?key|secret|webhook|raw_?payload/i);
  });
});

describe("the shared synthetic wire fixture", () => {
  test("the documented signature reproduces independently and the public feed answers that request", async () => {
    const { secret, timestamp, rawBodyBytes, expectedSignature } = fixture.signature;
    expect(rawBodyBytes).toBe(0);
    expect(enc.encode(fixture.request.rawBody).length).toBe(0);
    expect(await oracleSignature(secret, `${timestamp}.${fixture.request.rawBody}`)).toBe(expectedSignature);
    expect(await signBillingRequest(secret, timestamp, new Uint8Array())).toBe(expectedSignature);

    // Re-sign the documented shape at the current instant (the fixture vector
    // itself is deliberately stale) and prove the feed accepts it.
    const db = fixtureDb();
    const nowSec = String(Math.floor(Date.now() / 1000));
    const live = await worker.fetch(
      new Request(`https://worker.local${fixture.request.path}`, {
        method: fixture.request.method,
        headers: {
          [BILLING_TIMESTAMP_HEADER]: nowSec,
          [BILLING_SIGNATURE_HEADER]: await oracleSignature(secret, `${nowSec}.`),
        },
      }),
      saasEnv(db),
    );
    expect(live.status).toBe(fixture.response.status);
    expect(live.headers.get("cache-control")).toBe(fixture.response.cacheControl);
    expect(live.headers.get("content-type")).toContain("application/json");
    const body = (await live.json()) as { version: number; supportedCurrencies: string[]; plans: Array<Record<string, unknown>> };
    expect(body.version).toBe(fixture.response.body.version);
    expect(body.supportedCurrencies).toEqual(fixture.response.body.supportedCurrencies);
    // Semantic parity: every served plan has exactly the fixture's documented keys.
    const documented = Object.keys(fixture.response.body.plans[0]!).sort();
    for (const plan of body.plans) expect(Object.keys(plan).sort()).toEqual(documented);
  });
});

describe("optional paired proof", () => {
  const privateRoot = process.env.PRIVATE_ROOT ?? "";
  const privateTest = "tests/integration/public-billing-roundtrip.test.ts";

  // Never part of CI: only an explicit PRIVATE_ROOT opts into the sibling run,
  // and the named private test is spawned — no production module is imported.
  test.skipIf(privateRoot === "")("runs the private checkout's named round-trip test", async () => {
    const path = join(privateRoot, privateTest);
    expect(existsSync(path), `${privateTest} exists under PRIVATE_ROOT`).toBe(true);
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "test", "--isolate", privateTest],
      cwd: privateRoot,
      env: { ...process.env, PRIVATE_ROOT: "" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 180_000,
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  });
});
