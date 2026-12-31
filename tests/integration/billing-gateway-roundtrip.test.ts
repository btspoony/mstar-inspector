/**
 * The local signed round trip with the deployment-private payment gateway.
 *
 * Every surface is the real Inspector Worker fed a real local Miniflare D1:
 * the tenant command routes answer signed browser handoffs, the inbound
 * catalog webhook accepts the signed request the private adapter sends, and
 * canonical events arrive on the signed intake. The shared synthetic wire
 * fixture is pinned by a semantic SHA-256 digest and the intake is exercised
 * once with an independent byte signer, so a defect shared by both sides
 * cannot pass.
 *
 * Offline only: no provider, deployment, webhook or real credential is used.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { D1Database } from "@cloudflare/workers-types";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import type { DashboardD1 } from "../../src/dashboard/users";
import type { D1Like } from "../../src/store/types";
import { creditDebitStatements } from "../../src/store/billing-credits";
import { selectReviewBot, type RelayInput } from "../../src/worker/select-review-bot";
import {
  BILLING_SIGNATURE_HEADER,
  BILLING_TIMESTAMP_HEADER,
  BILLING_TIMESTAMP_WINDOW_SEC,
  signBillingHandoffPayload,
  signBillingRequest,
} from "../../src/worker/billing-gateway";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { readWorkspaceBillingProjection } from "../../src/store/billing-projection";
import { applyOperatorCreditGrant, applyDueBillingEvents } from "../../src/store/billing-events";
import { creditEntitlementRefusal, readActiveSubscription } from "../../src/store/billing-entitlement";
import { BILLING_EVENT_VERSION } from "../../src/contracts/billing";
import {
  BillingEventReceiptSchema,
  BillingHandoffPayloadSchema,
  parseBillingEvent,
} from "../../src/contracts/billing-wire";
import { semanticView, type WireFixture } from "../../scripts/billing-wire-fixture";
import {
  SALE_CATALOG_FROM as PEER_SALE_CATALOG_FROM,
  SNAPSHOT_FROM as PEER_SNAPSHOT_FROM,
  billingEnv,
  openBillingDb,
  seedBillingAuthority,
  startBillingPeer,
} from "./peer-server";
import fixture from "../fixtures/billing-wire/request-response.json";

const SESSION_SECRET = ["integration", "billing", "session", "secret", "32b"].join("-");
/** The fixture's synthetic secret, not a credential. */
const SECRET = fixture.signature.secret;
const HANDOFF_URL = "https://gateway.example.com/api/billing/handoff";
const WORKSPACE = "ws-acme";
const SUBSCRIPTION_REF = "sub-1";
const PLAN_ID = "pro";
// Pro's 20 000 RP at 20 RP per Credit, the same arithmetic the catalogue freezes.
const INCLUDED_MICROS = 1_000_000_000;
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

const PRIVATE_TEST = "tests/integration/public-billing-roundtrip.test.ts";
const PRIVATE_FIXTURE = "tests/fixtures/billing-wire/request-response.json";
const PRIVATE_SCRIPT = "scripts/billing-wire-fixture.ts";
const INVALID_STATEMENT = "INSERT INTO billing_events (source, source_event_id) VALUES ('gateway', NULL)";

const enc = new TextEncoder();

let disposeBillingDb: (() => Promise<void>) | null = null;

// Each test boots a fresh Miniflare D1 and replays all migrations; the 5s bun
// default is too tight when CI shards start several Miniflare instances at once.
setDefaultTimeout(30_000);

afterEach(async () => {
  const dispose = disposeBillingDb;
  disposeBillingDb = null;
  await dispose?.();
});

/**
 * A fresh commercial authority: a real local Miniflare D1 migrated by the real
 * chain. A new instance per test keeps every scenario on an empty authority.
 */
async function freshDb(): Promise<D1Database> {
  // Release the previous Miniflare before booting the next one so a test never
  // keeps two workers alive at once.
  const previous = disposeBillingDb;
  disposeBillingDb = null;
  await previous?.();
  const opened = await openBillingDb();
  disposeBillingDb = opened.dispose;
  return opened.db;
}

/**
 * The seeded authority: one owner, one workspace and the sellable tiers the
 * public feed quotes, including the unlimited-allowance tier.
 */
async function fixtureDb(): Promise<D1Database> {
  const db = await freshDb();
  await seedBillingAuthority(db, { workspaceId: WORKSPACE, snapshotFrom: SNAPSHOT_FROM });
  return db;
}

function saasEnv(db: D1Database): Env {
  return billingEnv(db, {
    handoffUrl: HANDOFF_URL,
    secret: SECRET,
    sessionSecret: SESSION_SECRET,
  });
}

type EventOverrides = {
  sourceEventId?: string;
  sequence?: number;
  version?: number;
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
    version: overrides.version ?? BILLING_EVENT_VERSION,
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
  refundId?: string;
}): Record<string, unknown> {
  return canonicalEvent({
    type: "subscription.refunded",
    sequence: overrides.sequence,
    sourceEventId: overrides.sourceEventId,
    payload: {
      subscriptionRef: SUBSCRIPTION_REF,
      periodStart: overrides.periodStart ?? PERIOD_START,
      refundId: overrides.refundId ?? overrides.sourceEventId,
      kind: overrides.kind,
      amountCents: overrides.amountCents,
      cumulativeAmountCents: overrides.cumulativeAmountCents,
    },
  });
}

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

/** One signed canonical delivery; the bytes that are signed are the bytes sent. */
async function signedPost(db: D1Database, event: unknown, timestamp?: number): Promise<Response> {
  const raw = JSON.stringify(event);
  const ts = String(timestamp ?? Math.floor(Date.now() / 1000));
  return sendRawEvent(db, raw, ts, await signBillingRequest(SECRET, ts, raw));
}

async function sendRawEvent(db: D1Database, raw: string, timestamp: string, signature: string): Promise<Response> {
  return worker.fetch(
    new Request("https://worker.local/api/billing/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [BILLING_TIMESTAMP_HEADER]: timestamp,
        [BILLING_SIGNATURE_HEADER]: signature,
      },
      body: raw,
    }),
    saasEnv(db),
  );
}

/** One signed catalog snapshot POST, the request the private adapter sends. */
async function signedCatalogPost(
  db: D1Database,
  rawBody: string,
  sign: (timestamp: string, body: string) => Promise<string> = (timestamp, body) =>
    signBillingRequest(SECRET, timestamp, body),
): Promise<Response> {
  const ts = String(Math.floor(Date.now() / 1000));
  return worker.fetch(
    new Request("https://worker.local/api/billing/catalog", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [BILLING_TIMESTAMP_HEADER]: ts,
        [BILLING_SIGNATURE_HEADER]: await sign(ts, rawBody),
      },
      body: rawBody,
    }),
    saasEnv(db),
  );
}

async function tenantRequest(
  path: "checkout" | "portal" | "cancel",
  body: Record<string, unknown>,
  origin = "https://worker.local",
): Promise<Request> {
  const cookie = await createSessionValue("dana", null, SESSION_SECRET);
  return new Request(`${origin}/dashboard/${WORKSPACE}/api/billing/subscription/${path}`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "content-type": "application/json",
      Cookie: `${SESSION_COOKIE}=${cookie}`,
    },
    body: JSON.stringify(body),
  });
}

async function tenantCommand(
  db: D1Database,
  path: "checkout" | "portal" | "cancel",
  body: Record<string, unknown>,
  origin = "https://worker.local",
): Promise<Response> {
  return worker.fetch(await tenantRequest(path, body, origin), saasEnv(db));
}

async function topupCheckout(
  db: D1Database,
  body: Record<string, unknown>,
  origin = "https://worker.local",
): Promise<Response> {
  const cookie = await createSessionValue("dana", null, SESSION_SECRET);
  return worker.fetch(
    new Request(`${origin}/dashboard/${WORKSPACE}/api/billing/top-up/checkout`, {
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

type HandoffBody = {
  commandId: string;
  handoffUrl: string;
  payload: string;
  signature: string;
};

function decodeHandoff(body: HandoffBody): Record<string, unknown> {
  return JSON.parse(Buffer.from(body.payload, "base64url").toString("utf8")) as Record<string, unknown>;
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

async function subscriptionRow(db: D1Database): Promise<SubscriptionRow | null> {
  return await db
    .prepare(
      `SELECT plan_id, status, subscription_ref, current_period_start, current_period_end,
              catalog_version_id, cancel_at_period_end, payment_status, grace_until, refunded_cents
         FROM workspace_subscriptions WHERE workspace_id = ?1`,
    )
    .bind(WORKSPACE)
    .first<SubscriptionRow>();
}

type LotRow = {
  id: string;
  source: string;
  granted_micros: number;
  remaining_micros: number;
  expires_at: string | null;
  catalog_version_id: string | null;
};

async function lotsOf(db: D1Database): Promise<LotRow[]> {
  const page = await db
    .prepare(
      `SELECT id, source, granted_micros, remaining_micros, expires_at, catalog_version_id
         FROM billing_credit_lots WHERE workspace_id = ?1 ORDER BY sequence`,
    )
    .bind(WORKSPACE)
    .all<LotRow>();
  return page.results;
}

async function inboxOutcomes(db: D1Database): Promise<string[]> {
  const page = await db
    .prepare("SELECT outcome FROM billing_events WHERE workspace_id = ?1 ORDER BY sequence")
    .bind(WORKSPACE)
    .all<{ outcome: string }>();
  return page.results.map((row) => row.outcome);
}

async function count(
  db: D1Database,
  table: "billing_credit_lots" | "billing_credit_entries" | "billing_events",
): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?1`)
    .bind(WORKSPACE)
    .first<{ n: number }>();
  return row?.n ?? 0;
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

/** Reverse every object's key insertion order; values and array order stay. */
function reorderKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => reorderKeysDeep(item));
  if (typeof value === "object" && value !== null) {
    const source = value as Record<string, unknown>;
    const reversed: Record<string, unknown> = {};
    for (const key of Object.keys(source).reverse()) reversed[key] = reorderKeysDeep(source[key]);
    return reversed;
  }
  return value;
}

/** Narrow a parsed JSON file to the fixture shape; a malformed copy fails loudly. */
function readWireFixture(path: string): WireFixture {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null) throw new Error(`${path} is not a wire fixture`);
  const candidate = parsed as Partial<WireFixture>;
  if (
    typeof candidate.catalogRequest !== "object" ||
    candidate.catalogRequest === null ||
    typeof candidate.catalogResponse !== "object" ||
    candidate.catalogResponse === null ||
    typeof candidate.handoffRequest !== "object" ||
    candidate.handoffRequest === null
  ) {
    throw new Error(`${path} is not a wire fixture`);
  }
  return candidate as WireFixture;
}


describe("tenant commands answer signed browser handoffs and write no entitlement", () => {
  test("checkout, portal and cancel each answer a signed handoff and never call fetch", async () => {
    const db = await fixtureDb();
    let outbound = 0;
    globalThis.fetch = (async () => {
      outbound += 1;
      throw new Error("no outbound fetch expected");
    }) as unknown as typeof fetch;

    const checkout = await tenantCommand(db, "checkout", {
      planId: PLAN_ID,
      intentKey: "intent-checkout-0001",
      // A client-supplied price and catalog id must never reach the handoff.
      priceCents: 1,
      catalogVersionId: "forged",
    });
    const portal = await tenantCommand(db, "portal", { intentKey: "intent-portal-0001" });
    const cancel = await tenantCommand(db, "cancel", { atPeriodEnd: true, intentKey: "intent-cancel-0001" });
    expect(outbound).toBe(0);

    const bodies: HandoffBody[] = [];
    for (const response of [checkout, portal, cancel]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = (await response.json()) as HandoffBody;
      expect(Object.keys(body).sort()).toEqual(["commandId", "handoffUrl", "payload", "signature"]);
      expect(body.handoffUrl).toBe(HANDOFF_URL);
      expect(body.signature).toMatch(/^[0-9a-f]{64}$/);
      expect(body.signature).toBe(await oracleSignature(SECRET, body.payload));
      const decoded = decodeHandoff(body);
      expect(JSON.stringify(BillingHandoffPayloadSchema.parse(decoded))).toBe(
        JSON.stringify(decoded),
      );
      expect(decoded.returnUrl).toBe(`https://worker.local/dashboard/${WORKSPACE}/settings`);
      expect(Number(decoded.exp) - Number(decoded.iat)).toBe(300);
      expect(Math.abs(Number(decoded.iat) - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(5);
      expect(JSON.stringify(decoded)).not.toContain("@");
      bodies.push(body);
    }

    expect(decodeHandoff(bodies[0]!)).toMatchObject({
      version: 1,
      commandId: `${WORKSPACE}:subscription.checkout:intent-checkout-0001`,
      workspaceId: WORKSPACE,
      kind: "subscription.checkout",
      planId: PLAN_ID,
      catalogVersionId: PRO_SNAPSHOT_ID,
    });
    expect(decodeHandoff(bodies[1]!)).toMatchObject({
      commandId: `${WORKSPACE}:subscription.portal:intent-portal-0001`,
      kind: "subscription.portal",
    });
    expect(decodeHandoff(bodies[2]!)).toMatchObject({
      commandId: `${WORKSPACE}:subscription.cancel:intent-cancel-0001`,
      kind: "subscription.cancel",
      atPeriodEnd: true,
    });

    const journal = await db
      .prepare("SELECT command_id, kind, status, response FROM billing_gateway_commands ORDER BY command_id")
      .all<{ command_id: string; kind: string; status: string; response: string | null }>();
    expect(journal.results).toEqual([
      {
        command_id: `${WORKSPACE}:subscription.cancel:intent-cancel-0001`,
        kind: "subscription.cancel",
        status: "sent",
        response: null,
      },
      {
        command_id: `${WORKSPACE}:subscription.checkout:intent-checkout-0001`,
        kind: "subscription.checkout",
        status: "sent",
        response: null,
      },
      {
        command_id: `${WORKSPACE}:subscription.portal:intent-portal-0001`,
        kind: "subscription.portal",
        status: "sent",
        response: null,
      },
    ]);
    // A command records intent; only a canonical event changes entitlement.
    expect(await subscriptionRow(db)).toBeNull();
    expect(await count(db, "billing_credit_lots")).toBe(0);
  });
});

describe("tenant Top-Up checkout pins the pack version across the real Worker", () => {
  const PACK_VERSION_ID = "topup_100:2025-12-01T00:00:00.000Z";

  test("catalog lists the active pack, checkout signs a pinned handoff, retry reuses it and a change conflicts", async () => {
    const db = await fixtureDb();
    await db
      .prepare(
        `INSERT INTO billing_topup_catalog_versions (
           id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
         ) VALUES (?1, 'topup_100', ?2, 1000, 100000000, 10, ?2)`,
      )
      .bind(PACK_VERSION_ID, SNAPSHOT_FROM)
      .run();

    const cookie = await createSessionValue("dana", null, SESSION_SECRET);
    const catalogRes = await worker.fetch(
      new Request(`https://worker.local/dashboard/${WORKSPACE}/api/billing/catalog`, {
        headers: { Accept: "application/json", Cookie: `${SESSION_COOKIE}=${cookie}` },
      }),
      saasEnv(db),
    );
    expect(catalogRes.status).toBe(200);
    const catalog = (await catalogRes.json()) as { packs: Array<Record<string, unknown>> };
    expect(catalog.packs).toEqual([
      {
        id: "topup_100",
        name: "100 Credits",
        priceCents: 1000,
        creditMicros: 100_000_000,
        maxQuantity: 10,
        sortOrder: 10,
        packVersionId: PACK_VERSION_ID,
      },
    ]);

    const body = {
      packId: "topup_100",
      quantity: 2,
      intentKey: "intent-roundtrip-topup-1",
      priceCents: 1,
      creditMicros: 999_999_999,
    };
    const first = await topupCheckout(db, body);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const firstBody = (await first.json()) as HandoffBody;
    expect(firstBody.commandId).toBe(`${WORKSPACE}:credit.top_up_checkout:intent-roundtrip-topup-1`);
    expect(firstBody.signature).toBe(await oracleSignature(SECRET, firstBody.payload));
    const decoded = decodeHandoff(firstBody);
    expect(BillingHandoffPayloadSchema.parse(decoded as unknown) as unknown).toEqual(decoded);
    expect(decoded).toMatchObject({
      version: 1,
      kind: "credit.top_up_checkout",
      workspaceId: WORKSPACE,
      packId: "topup_100",
      packVersionId: PACK_VERSION_ID,
      quantity: 2,
      returnUrl: `https://worker.local/dashboard/${WORKSPACE}/settings`,
      livemode: false,
    });
    expect(JSON.stringify(decoded)).not.toContain("priceCents");
    expect(JSON.stringify(decoded)).not.toContain("creditMicros");

    const later = new Date(NOW + 60_000).toISOString();
    await db
      .prepare(
        `INSERT INTO billing_topup_catalog_versions (
           id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
         ) VALUES (?1, 'topup_100', ?2, 1200, 100000000, 10, ?2)`,
      )
      .bind(`topup_100:${later}`, later)
      .run();

    const retry = await topupCheckout(db, body);
    expect(retry.status).toBe(200);
    const retryBody = (await retry.json()) as HandoffBody;
    expect(retryBody.commandId).toBe(firstBody.commandId);
    expect(decodeHandoff(retryBody)).toMatchObject({ packVersionId: PACK_VERSION_ID, quantity: 2 });

    const conflict = await topupCheckout(db, { ...body, quantity: 3 });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: "billing_intent_conflict",
      commandId: firstBody.commandId,
    });
  });
});

describe("the inbound catalog webhook and the canonical intake share one authority", () => {
  test("checkout pins the snapshot the webhook publishes and the started event pins it again", async () => {
    const db = await fixtureDb();
    const checkout = await tenantCommand(db, "checkout", {
      planId: PLAN_ID,
      intentKey: "intent-feed-0001",
    });
    expect(checkout.status).toBe(200);
    const pinned = decodeHandoff((await checkout.json()) as HandoffBody).catalogVersionId;
    expect(pinned).toBe(PRO_SNAPSHOT_ID);
    if (typeof pinned !== "string") throw new Error("checkout did not pin a catalog version");

    const generatedAt = new Date(NOW + 60_000).toISOString();
    const raw = JSON.stringify({
      version: 1,
      generatedAt,
      plans: [
        { planId: "free", sku: "free_monthly", priceCents: 0, currency: "USD", billingPeriod: "month", active: true },
        { planId: PLAN_ID, sku: "pro_monthly", priceCents: 2500, currency: "USD", billingPeriod: "month", active: true },
        { planId: "scale", sku: "scale_monthly", priceCents: null, currency: "USD", billingPeriod: "year", active: false },
        { planId: "ghost", sku: "ghost", priceCents: 100, currency: "USD", billingPeriod: "one_time", active: true },
      ],
    });
    const applied = await signedCatalogPost(db, raw);
    expect(applied.status).toBe(200);
    expect(applied.headers.get("cache-control")).toBe("no-store");
    expect(await applied.json()).toEqual({
      ok: true,
      generatedAt,
      applied: 2,
      unchanged: 1,
      ignored: ["ghost"],
      catalogVersions: {
        free: `free:${SNAPSHOT_FROM}`,
        pro: `pro:${generatedAt}`,
        scale: `scale:${generatedAt}`,
      },
    });
    const versions = await db
      .prepare("SELECT id, price_cents FROM billing_catalog_versions WHERE effective_from = ?1 ORDER BY id")
      .bind(generatedAt)
      .all<{ id: string; price_cents: number | null }>();
    expect(versions.results).toEqual([
      { id: `pro:${generatedAt}`, price_cents: 2500 },
      { id: `scale:${generatedAt}`, price_cents: null },
    ]);

    const replay = await signedCatalogPost(db, raw);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({
      ok: true,
      generatedAt,
      applied: 0,
      unchanged: 3,
      ignored: ["ghost"],
      catalogVersions: {
        free: `free:${SNAPSHOT_FROM}`,
        pro: `pro:${generatedAt}`,
        scale: `scale:${generatedAt}`,
      },
    });

    const staleRaw = JSON.stringify({
      ...(JSON.parse(raw) as Record<string, unknown>),
      generatedAt: new Date(NOW).toISOString(),
    });
    const stale = await signedCatalogPost(db, staleRaw);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "stale_catalog" });

    const conflictRaw = raw.replace('"priceCents":2500', '"priceCents":2600');
    const conflict = await signedCatalogPost(db, conflictRaw);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "catalog_conflict" });
    expect(
      await db.prepare("SELECT generated_at FROM billing_catalog_sync").first(),
    ).toEqual({ generated_at: generatedAt });

    const started = await signedPost(db, canonicalEvent({ catalogVersionId: pinned }));
    expect(started.status).toBe(200);
    expect(await started.json()).toEqual({ outcome: "applied", sequence: 1 });
    const subscription = await subscriptionRow(db);
    expect(subscription).toMatchObject({
      plan_id: PLAN_ID,
      status: "active",
      subscription_ref: SUBSCRIPTION_REF,
      current_period_start: PERIOD_START,
      current_period_end: PERIOD_END,
      catalog_version_id: pinned,
    });
    expect(await lotsOf(db)).toEqual([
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
    const db = await fixtureDb();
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
    expect(await subscriptionRow(db)).toMatchObject({
      current_period_start: RENEWED_START,
      current_period_end: RENEWED_END,
      status: "active",
    });
    // The first period's allowance has not ended, so the renewal adds beside it.
    expect(await lotsOf(db)).toHaveLength(2);
    expect((await readWorkspaceBillingProjection(db, WORKSPACE))?.includedRemainingMicros).toBe(
      2 * INCLUDED_MICROS,
    );

    const pastDue = await signedPost(db, lifecycleEvent("subscription.past_due", 3));
    expect(pastDue.status).toBe(200);
    const atPastDue = await subscriptionRow(db);
    expect(atPastDue?.status).toBe("active");
    expect(atPastDue?.payment_status).toBe("past_due");
    expect(Date.parse(atPastDue!.grace_until!) - Date.parse(NOW_ISO)).toBe(72 * 3_600_000);

    const recovered = await signedPost(db, lifecycleEvent("subscription.recovered", 4));
    expect(recovered.status).toBe(200);
    expect(await subscriptionRow(db)).toMatchObject({ status: "active", payment_status: "current", grace_until: null });
    expect(await inboxOutcomes(db)).toEqual(["applied", "applied", "applied", "applied"]);
  });

  test("a provider cancellation keeps access until expiry, then expires the allowance", async () => {
    const db = await fixtureDb();
    expect((await signedPost(db, canonicalEvent())).status).toBe(200);
    expect((await signedPost(db, lifecycleEvent("subscription.canceled", 2))).status).toBe(200);

    expect(await subscriptionRow(db)).toMatchObject({ status: "active", cancel_at_period_end: 1 });
    expect((await lotsOf(db))[0]?.remaining_micros).toBe(INCLUDED_MICROS);

    expect((await signedPost(db, lifecycleEvent("subscription.expired", 3))).status).toBe(200);
    expect(await subscriptionRow(db)).toMatchObject({ status: "expired", cancel_at_period_end: 1 });
    expect((await lotsOf(db)).every((lot) => lot.remaining_micros === 0)).toBe(true);
    expect((await readWorkspaceBillingProjection(db, WORKSPACE))?.includedRemainingMicros).toBe(0);
    const kinds = await db
      .prepare("SELECT kind FROM billing_credit_entries WHERE workspace_id = ?1 ORDER BY id")
      .bind(WORKSPACE)
      .all<{ kind: string }>();
    expect(kinds.results.map((row) => row.kind)).toContain("expire");
  });
});

describe("refunds follow the cumulative snapshot and replay exactly once", () => {
  test("a full refund is terminal and a replay of the same delivery adds no effect", async () => {
    const db = await fixtureDb();
    expect((await signedPost(db, canonicalEvent())).status).toBe(200);
    const full = refundEvent({
      sequence: 2,
      sourceEventId: "refund-full-1",
      kind: "full",
      amountCents: 2000,
      cumulativeAmountCents: 2000,
    });

    expect(await (await signedPost(db, full)).json()).toEqual({ outcome: "applied", sequence: 2 });
    expect(await subscriptionRow(db)).toMatchObject({ status: "refunded", refunded_cents: 2000 });
    expect((await lotsOf(db)).every((lot) => lot.remaining_micros === 0)).toBe(true);

    const entriesAfterRefund = await count(db, "billing_credit_entries");
    expect(await (await signedPost(db, full)).json()).toEqual({ outcome: "duplicate", sequence: 2 });
    expect(await count(db, "billing_credit_entries")).toBe(entriesAfterRefund);
    expect(await inboxOutcomes(db)).toEqual(["applied", "applied"]);
  });

  test("each accepted partial refund revokes only its own cumulative delta; a late lower delta is stale", async () => {
    const db = await fixtureDb();
    expect((await signedPost(db, canonicalEvent())).status).toBe(200);

    expect(
      (
        await signedPost(
          db,
          refundEvent({
            sequence: 2,
            sourceEventId: "refund-partial-500",
            kind: "partial",
            amountCents: 500,
            cumulativeAmountCents: 500,
          }),
        )
      ).status,
    ).toBe(200);
    // 1 000 000 000 × 500 ÷ 2000 = 250 000 000 revoked.
    expect((await lotsOf(db))[0]?.remaining_micros).toBe(750_000_000);
    expect((await subscriptionRow(db))?.refunded_cents).toBe(500);

    expect(
      (
        await signedPost(
          db,
          refundEvent({
            sequence: 3,
            sourceEventId: "refund-partial-1000",
            kind: "partial",
            amountCents: 500,
            cumulativeAmountCents: 1000,
          }),
        )
      ).status,
    ).toBe(200);
    // 750 000 000 × 500 ÷ 1500 = 250 000 000 more.
    expect((await lotsOf(db))[0]?.remaining_micros).toBe(500_000_000);
    expect((await subscriptionRow(db))?.refunded_cents).toBe(1000);

    const stale = await signedPost(
      db,
      refundEvent({
        sequence: 4,
        sourceEventId: "refund-partial-late",
        kind: "partial",
        amountCents: 250,
        cumulativeAmountCents: 750,
      }),
    );
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ outcome: "ignored_stale", sequence: 4 });
    expect((await lotsOf(db))[0]?.remaining_micros).toBe(500_000_000);
    expect((await subscriptionRow(db))?.refunded_cents).toBe(1000);
    expect(await inboxOutcomes(db)).toEqual(["applied", "applied", "applied", "ignored_stale"]);
  });
});

describe("duplicate, stale and conflict are the intake's own decisions", () => {
  test("an identical replay is a duplicate with no second grant", async () => {
    const db = await fixtureDb();
    const event = canonicalEvent();
    expect(await (await signedPost(db, event)).json()).toEqual({ outcome: "applied", sequence: 1 });
    expect(await (await signedPost(db, event)).json()).toEqual({ outcome: "duplicate", sequence: 1 });

    expect(await count(db, "billing_credit_lots")).toBe(1);
    expect(await count(db, "billing_events")).toBe(1);
  });

  test("a lower sequence is ignored_stale and cannot rewind the live subscription", async () => {
    const db = await fixtureDb();
    await signedPost(db, canonicalEvent({ sourceEventId: "evt-new", sequence: 5 }));
    const stale = await signedPost(
      db,
      canonicalEvent({ sourceEventId: "evt-old", sequence: 3, subscriptionRef: "sub-old" }),
    );

    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ outcome: "ignored_stale", sequence: 3 });
    expect((await subscriptionRow(db))?.subscription_ref).toBe(SUBSCRIPTION_REF);
    expect(await count(db, "billing_credit_lots")).toBe(1);
  });

  test("a different payload under the same source event is a 409 conflict that writes nothing", async () => {
    const db = await fixtureDb();
    await signedPost(db, canonicalEvent());
    const before = await subscriptionRow(db);
    const conflict = await signedPost(db, canonicalEvent({ periodEnd: RENEWED_END }));

    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ outcome: "conflict" });
    expect(await subscriptionRow(db)).toEqual(before);
    expect(await count(db, "billing_credit_lots")).toBe(1);
    expect(await count(db, "billing_events")).toBe(1);
  });
});

describe("the real D1 transaction boundary", () => {
  test("a batch with a later invalid statement rolls back its earlier valid write", async () => {
    const db = await freshDb();
    const failure = await db
      .batch([
        db
          .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES ('tx-ws', 'tx', 'tx', ?1)")
          .bind(NOW_ISO),
        db.prepare(INVALID_STATEMENT),
      ])
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(Error);
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM workspaces WHERE id = 'tx-ws'")
      .first<{ n: number }>();
    expect(row?.n).toBe(0);
  });

  test("the retry of a delivery that fails inside its D1 batch (the gateway's DLQ replay) applies exactly one effect", async () => {
    const db = await fixtureDb();
    const event = canonicalEvent();
    let batches = 0;
    // The production store's batch executes, then a later invalid statement in
    // the SAME D1 transaction fails. D1 rolls the whole batch back.
    const failing = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "batch") {
          return async (statements: Parameters<D1Database["batch"]>[0]) => {
            batches += 1;
            return await target.batch([...statements, target.prepare(INVALID_STATEMENT)]);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    // The route's sanitized diagnostic is expected; keep the suite output clean.
    const originalWarn = console.warn;
    console.warn = () => {};
    let failed: Response;
    try {
      failed = await signedPost(failing, event);
    } finally {
      console.warn = originalWarn;
    }
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "billing_unavailable" });
    expect(batches).toBe(1);
    expect(await count(db, "billing_credit_lots")).toBe(0);
    expect(await count(db, "billing_events")).toBe(0);

    const replay = await signedPost(db, event);
    expect(await replay.json()).toEqual({ outcome: "applied", sequence: 1 });
    expect(await count(db, "billing_credit_lots")).toBe(1);
    expect(await count(db, "billing_events")).toBe(1);

    expect(await (await signedPost(db, event)).json()).toEqual({ outcome: "duplicate", sequence: 1 });
    expect(await count(db, "billing_credit_lots")).toBe(1);
    expect(await count(db, "billing_credit_entries")).toBe(1);
  });
});

describe("the intake verifies the original request bytes", () => {
  test("an independent signer's non-canonical JSON is accepted and altered bytes are refused", async () => {
    const db = await fixtureDb();
    // Deliberately not the canonical serializer: reordered keys, whitespace and
    // newlines. Only the HMAC over these exact bytes may authenticate it.
    const raw = `{
  "sequence": 1,
  "type": "subscription.started",
  "payload": { "periodEnd": "${PERIOD_END}", "planId": "pro", "subscriptionRef": "${SUBSCRIPTION_REF}", "periodStart": "${PERIOD_START}" },
  "effectiveAt": "${NOW_ISO}",
  "occurredAt": "${NOW_ISO}",
  "workspaceId": "${WORKSPACE}",
  "sourceEventId": "evt-byte-oracle",
  "source": "gateway",
  "version": 2
}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = await oracleSignature(SECRET, `${ts}.${raw}`);

    const accepted = await sendRawEvent(db, raw, ts, signature);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ outcome: "applied", sequence: 1 });
    expect((await subscriptionRow(db))?.status).toBe("active");
    expect(await count(db, "billing_credit_lots")).toBe(1);

    // A single changed byte under the original signature is a mismatch.
    const tampered = raw.replace('"planId": "pro"', '"planId": "pro "');
    expect(tampered).not.toBe(raw);
    expect((await sendRawEvent(db, tampered, ts, signature)).status).toBe(401);
    // Re-serializing the same parsed object is different bytes: also refused.
    expect((await sendRawEvent(db, JSON.stringify(JSON.parse(raw)), ts, signature)).status).toBe(401);
    // A wrong secret over the original bytes is refused.
    const wrongSecret = await oracleSignature(`${SECRET}-wrong`, `${ts}.${raw}`);
    expect((await sendRawEvent(db, raw, ts, wrongSecret)).status).toBe(401);

    // No refused delivery wrote anything.
    expect(await count(db, "billing_credit_lots")).toBe(1);
    expect(await count(db, "billing_events")).toBe(1);
  });
});

describe("the canonical boundary refuses what is not canonical", () => {
  test("an unsupported type, an internal source and any currency field are rejected before a write", async () => {
    const db = await fixtureDb();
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
    expect(await count(db, "billing_events")).toBe(0);
    expect(await count(db, "billing_credit_lots")).toBe(0);
  });
});

describe("responses carry the canonical contract and no provider payload", () => {
  const FORBIDDEN_KEY = /provider|customer|card|api_?key|secret|webhook|raw_?payload/i;

  test("commands, catalog and intake answers expose only documented keys and no secret", async () => {
    const db = await fixtureDb();

    const command = await tenantCommand(db, "checkout", { planId: PLAN_ID, intentKey: "intent-leak-0001" });
    const catalog = await signedCatalogPost(db, fixture.catalogRequest.rawBody);
    const intake = await signedPost(db, canonicalEvent());
    const responses = [command, catalog, intake];

    for (const response of responses) {
      const text = await response.text();
      expect(text).not.toContain(SECRET);
      // Recursive key names, so a compound name like providerCustomerId cannot
      // slip past a flat text pattern.
      for (const key of keysOf(JSON.parse(text))) expect(key).not.toMatch(FORBIDDEN_KEY);
    }
    expect(catalog.status).toBe(200);
    expect(catalog.headers.get("cache-control")).toBe("no-store");

    // The shared fixture documents the same provider-free shape.
    expect(JSON.stringify(fixture.catalogResponse.body)).not.toContain(fixture.signature.secret);
    for (const key of keysOf(fixture.catalogResponse.body)) expect(key).not.toMatch(FORBIDDEN_KEY);
  });
});

describe("the shared synthetic wire fixture", () => {
  test("key order is formatting; a changed value or array order changes the projection", () => {
    // Format-only: every object level gets its keys reversed. The semantic
    // projection must not move.
    const reordered = reorderKeysDeep(fixture) as WireFixture;
    expect(semanticView(reordered)).toEqual(semanticView(fixture as WireFixture));

    // A changed value is a different vector, stated field by field.
    const changedValue = structuredClone(fixture) as WireFixture;
    changedValue.catalogResponse.body.applied = fixture.catalogResponse.body.applied + 1;
    expect(semanticView(changedValue)).not.toEqual(semanticView(fixture as WireFixture));

    // Arrays are ordered facts: the same members in another order differ.
    const firstOrder = structuredClone(fixture) as WireFixture;
    firstOrder.catalogResponse.body.ignored = ["a", "b"];
    const secondOrder = structuredClone(fixture) as WireFixture;
    secondOrder.catalogResponse.body.ignored = ["b", "a"];
    expect(semanticView(firstOrder)).not.toEqual(semanticView(secondOrder));
  });

  test("the handoff fixture decodes to payloadJson, signs independently and matches the form body", async () => {
    const { secret } = fixture.signature;
    const { payload, signature, formBody, payloadJson } = fixture.handoffRequest;
    expect(payload).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    expect(await oracleSignature(secret, payload)).toBe(signature);
    expect(await signBillingHandoffPayload(secret, payload)).toBe(signature);
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    expect(decoded).toEqual(payloadJson);
    expect(formBody).toBe(`payload=${payload}&signature=${signature}`);
    expect(fixture.handoffResponse).toEqual({
      status: 303,
      location: "https://checkout.test/public-1",
    });
  });

  test("the documented signature reproduces independently and the inbound catalog webhook answers that request", async () => {
    const { secret, timestamp, rawBodyBytes, expectedSignature } = fixture.signature;
    expect(rawBodyBytes).toBe(new TextEncoder().encode(fixture.catalogRequest.rawBody).length);
    expect(fixture.catalogRequest.headers[BILLING_TIMESTAMP_HEADER]).toBe(timestamp);
    expect(fixture.catalogRequest.headers[BILLING_SIGNATURE_HEADER]).toBe(expectedSignature);
    expect(fixture.catalogRequest.headers["content-type"]).toBe("application/json");
    expect(await oracleSignature(secret, `${timestamp}.${fixture.catalogRequest.rawBody}`)).toBe(
      expectedSignature,
    );
    expect(await signBillingRequest(secret, timestamp, fixture.catalogRequest.rawBody)).toBe(
      expectedSignature,
    );

    const db = await fixtureDb();

    // An explicitly expired timestamp (current time minus the window) is
    // refused regardless of when the fixture vector is run.
    const expiredTimestamp = String(
      Math.floor(Date.now() / 1000) - BILLING_TIMESTAMP_WINDOW_SEC - 60,
    );
    const expiredSignature = await oracleSignature(
      secret,
      `${expiredTimestamp}.${fixture.catalogRequest.rawBody}`,
    );
    const stale = await worker.fetch(
      new Request(`https://worker.local${fixture.catalogRequest.path}`, {
        method: fixture.catalogRequest.method,
        headers: {
          ...fixture.catalogRequest.headers,
          [BILLING_TIMESTAMP_HEADER]: expiredTimestamp,
          [BILLING_SIGNATURE_HEADER]: expiredSignature,
        },
        body: fixture.catalogRequest.rawBody,
      }),
      saasEnv(db),
    );
    expect(stale.status).toBe(401);

    // Re-sign the documented raw body at the current instant with the
    // independent oracle and prove the webhook accepts and replays it.
    const live = await signedCatalogPost(db, fixture.catalogRequest.rawBody, (current, body) =>
      oracleSignature(secret, `${current}.${body}`),
    );
    expect(live.status).toBe(fixture.catalogResponse.status);
    expect(live.headers.get("cache-control")).toBe(fixture.catalogResponse.cacheControl);
    expect(live.headers.get("content-type")).toContain(fixture.catalogResponse.contentType);
    const body = (await live.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(Object.keys(fixture.catalogResponse.body).sort());
    expect(body).toEqual(fixture.catalogResponse.body);

    const replay = await signedCatalogPost(db, fixture.catalogRequest.rawBody);
    expect(replay.status).toBe(200);
    const fixtureCatalog = fixture.catalogResponse.body;
    expect(await replay.json()).toEqual({
      ok: true,
      generatedAt: fixtureCatalog.generatedAt,
      applied: 0,
      unchanged: fixtureCatalog.applied + fixtureCatalog.unchanged,
      ignored: [],
      catalogVersions: {
        pro: `pro:${fixtureCatalog.generatedAt}`,
        scale: `scale:${fixtureCatalog.generatedAt}`,
      },
      ...(fixtureCatalog.packVersions === undefined
        ? {}
        : { packVersions: fixtureCatalog.packVersions }),
    });
  });
});

describe("Top-Up purchase and refund cross the signed intake once", () => {
  const PACK_VERSION_ID = "topup_100:2025-12-01T00:00:00.000Z";

  async function seedTopupPackVersion(db: D1Database): Promise<void> {
    await db
      .prepare(
        `INSERT INTO billing_topup_catalog_versions (
           id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
         ) VALUES (?1, 'topup_100', ?2, 1000, 100000000, 10, ?2)`,
      )
      .bind(PACK_VERSION_ID, SNAPSHOT_FROM)
      .run();
  }

  function topupPurchaseEvent(overrides: EventOverrides = {}): Record<string, unknown> {
    return canonicalEvent({
      type: "credit.top_up_purchased",
      sequence: overrides.sequence ?? 1,
      sourceEventId: overrides.sourceEventId ?? "evt-topup-buy-1",
      payload: overrides.payload ?? {
        purchaseRef: "buy-1",
        packId: "topup_100",
        packVersionId: PACK_VERSION_ID,
        quantity: 2,
        amountCents: 2000,
      },
    });
  }

  function topupRefundEvent(
    overrides: EventOverrides & { kind?: "full" | "partial"; cumulative?: number } = {},
  ): Record<string, unknown> {
    return canonicalEvent({
      type: "credit.top_up_refunded",
      sequence: overrides.sequence ?? 2,
      sourceEventId: overrides.sourceEventId ?? "evt-topup-refund-1",
      payload: overrides.payload ?? {
        purchaseRef: "buy-1",
        refundId: overrides.sourceEventId ?? "evt-topup-refund-1",
        kind: overrides.kind ?? "partial",
        amountCents: 2000,
        cumulativeAmountCents: overrides.cumulative ?? 500,
      },
    });
  }

  test("purchase, partial refund, full refund, replay and conflict stay lot-scoped", async () => {
    const db = await fixtureDb();
    await seedTopupPackVersion(db);

    const purchase = topupPurchaseEvent();
    const applied = await signedPost(db, purchase);
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({ outcome: "applied", sequence: 1 });
    expect(await lotsOf(db)).toEqual([
      {
        id: `top_up:${WORKSPACE}:buy-1`,
        source: "top_up",
        granted_micros: 200_000_000,
        remaining_micros: 200_000_000,
        expires_at: null,
        catalog_version_id: null,
      },
    ]);
    expect((await readWorkspaceBillingProjection(db, WORKSPACE))?.balanceMicros).toBe(200_000_000);

    const replay = await signedPost(db, purchase);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ outcome: "duplicate", sequence: 1 });
    const conflict = await signedPost(db, topupPurchaseEvent({
      payload: {
        purchaseRef: "buy-1",
        packId: "topup_100",
        packVersionId: PACK_VERSION_ID,
        quantity: 1,
        amountCents: 1000,
      },
    }));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ outcome: "conflict" });

    const partial = await signedPost(db, topupRefundEvent({ kind: "partial", cumulative: 500 }));
    expect(partial.status).toBe(200);
    expect(await partial.json()).toEqual({ outcome: "applied", sequence: 2 });
    expect((await lotsOf(db))[0]?.remaining_micros).toBe(150_000_000);

    const stale = await signedPost(
      db,
      topupRefundEvent({
        sourceEventId: "evt-topup-refund-stale",
        sequence: 3,
        kind: "partial",
        cumulative: 300,
      }),
    );
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ outcome: "ignored_stale", sequence: 3 });

    const full = await signedPost(
      db,
      topupRefundEvent({
        sourceEventId: "evt-topup-refund-full",
        sequence: 4,
        kind: "full",
        cumulative: 2000,
      }),
    );
    expect(full.status).toBe(200);
    expect(await full.json()).toEqual({ outcome: "applied", sequence: 4 });
    expect((await lotsOf(db))[0]?.remaining_micros).toBe(0);
    expect((await readWorkspaceBillingProjection(db, WORKSPACE))?.balanceMicros).toBe(0);
    expect(await count(db, "billing_credit_entries")).toBe(3);
  });

  test("a signed refund for an unknown purchase is a 500 refusal that writes no receipt", async () => {
    const db = await fixtureDb();
    await seedTopupPackVersion(db);
    const refused = await signedPost(
      db,
      topupRefundEvent({
        sourceEventId: "evt-topup-refund-unknown",
        payload: {
          purchaseRef: "missing",
          refundId: "refund-missing",
          kind: "full",
          amountCents: 1000,
          cumulativeAmountCents: 1000,
        },
      }),
    );
    expect(refused.status).toBe(500);
    expect(await refused.json()).toEqual({ outcome: "refused" });
    expect(await count(db, "billing_events")).toBe(0);
    expect(await lotsOf(db)).toEqual([]);
  });
});

describe("the peer server serves the Top-Up pack catalog, checkout handoff and credit events", () => {
  test("a pack-bearing catalog sync pins the pack, checkout signs the handoff and purchase/refund reach one lot", async () => {
    const token = crypto.randomUUID();
    const peer = await startBillingPeer({
      workspaceId: WORKSPACE,
      token,
      handoffUrl: HANDOFF_URL,
      secret: SECRET,
      sessionSecret: SESSION_SECRET,
    });
    try {
      const signedPeerPost = async (path: string, raw: string): Promise<Response> => {
        const timestamp = String(Math.floor(Date.now() / 1000));
        return fetch(`${peer.url}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [BILLING_TIMESTAMP_HEADER]: timestamp,
            [BILLING_SIGNATURE_HEADER]: await oracleSignature(SECRET, `${timestamp}.${raw}`),
          },
          body: raw,
        });
      };

      const catalogAt = new Date(NOW - 60_000).toISOString();
      const catalogRaw = JSON.stringify({
        version: 1,
        generatedAt: catalogAt,
        plans: [
          { planId: "free", sku: "free_monthly", priceCents: 0, currency: "USD", billingPeriod: "month", active: true },
          { planId: PLAN_ID, sku: "pro_monthly", priceCents: 2000, currency: "USD", billingPeriod: "month", active: true },
          { planId: "scale", sku: "scale_monthly", priceCents: 9000, currency: "USD", billingPeriod: "month", active: true },
        ],
        packs: [
          { packId: "topup_100", sku: "topup_100", priceCents: 1000, currency: "USD", billingPeriod: "one_time", active: true },
        ],
      });
      const synced = await signedPeerPost("/api/billing/catalog", catalogRaw);
      expect(synced.status).toBe(200);
      const syncBody = (await synced.json()) as { packVersions?: Record<string, string> };
      const packVersionId = `topup_100:${catalogAt}`;
      expect(syncBody.packVersions).toEqual({ topup_100: packVersionId });

      const session = await fetch(`${peer.url}/_harness/session`, {
        method: "POST",
        headers: { "x-peer-token": token },
      });
      expect(session.status).toBe(200);
      const { cookie } = (await session.json()) as { cookie: string };
      const checkoutRequest = {
        packId: "topup_100",
        quantity: 2,
        intentKey: "intent-peer-topup-1",
      };
      const checkout = await fetch(`${peer.url}/dashboard/${WORKSPACE}/api/billing/top-up/checkout`, {
        method: "POST",
        headers: { Accept: "application/json", "content-type": "application/json", Cookie: cookie },
        body: JSON.stringify(checkoutRequest),
      });
      expect(checkout.status).toBe(200);
      const checkoutBody = (await checkout.json()) as HandoffBody;
      expect(checkoutBody.commandId).toBe(`${WORKSPACE}:credit.top_up_checkout:intent-peer-topup-1`);
      expect(checkoutBody.signature).toBe(await oracleSignature(SECRET, checkoutBody.payload));
      expect(decodeHandoff(checkoutBody)).toMatchObject({
        kind: "credit.top_up_checkout",
        packId: "topup_100",
        packVersionId,
        quantity: 2,
        returnUrl: `${peer.url}/dashboard/${WORKSPACE}/settings`,
      });

      const purchase = canonicalEvent({
        type: "credit.top_up_purchased",
        sourceEventId: "evt-peer-topup-buy-1",
        sequence: 1,
        payload: {
          purchaseRef: "buy-peer-1",
          packId: "topup_100",
          packVersionId,
          quantity: 2,
          amountCents: 2000,
        },
      });
      const purchaseRaw = JSON.stringify(purchase);
      const bought = await signedPeerPost("/api/billing/events", purchaseRaw);
      expect(bought.status).toBe(200);
      expect(await bought.json()).toEqual({ outcome: "applied", sequence: 1 });
      const replay = await signedPeerPost("/api/billing/events", purchaseRaw);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ outcome: "duplicate", sequence: 1 });

      const refunded = await signedPeerPost(
        "/api/billing/events",
        JSON.stringify(
          canonicalEvent({
            type: "credit.top_up_refunded",
            sourceEventId: "evt-peer-topup-refund-1",
            sequence: 2,
            payload: {
              purchaseRef: "buy-peer-1",
              refundId: "rf-peer-1",
              kind: "partial",
              amountCents: 2000,
              cumulativeAmountCents: 500,
            },
          }),
        ),
      );
      expect(refunded.status).toBe(200);
      expect(await refunded.json()).toEqual({ outcome: "applied", sequence: 2 });

      const facts = await peer.state();
      expect(facts.catalog).toEqual({
        generatedAt: catalogAt,
        packVersions: [
          {
            id: packVersionId,
            packId: "topup_100",
            effectiveFrom: catalogAt,
            priceCents: 1000,
            creditMicros: 100_000_000,
            maxQuantity: 10,
          },
        ],
      });
      expect(facts.commands).toEqual([
        {
          commandId: `${WORKSPACE}:credit.top_up_checkout:intent-peer-topup-1`,
          kind: "credit.top_up_checkout",
          status: "sent",
        },
      ]);
      expect(facts.events.map((event) => [event.source, event.sequence, event.type, event.outcome])).toEqual([
        ["gateway", 1, "credit.top_up_purchased", "applied"],
        ["gateway", 2, "credit.top_up_refunded", "applied"],
      ]);
      expect(facts.lots).toEqual([
        {
          source: "top_up",
          grantedMicros: 200_000_000,
          remainingMicros: 150_000_000,
          expiresAt: null,
          catalogVersionId: null,
        },
      ]);
      expect(facts.topUpPurchases).toEqual([
        {
          purchaseRef: "buy-peer-1",
          packId: "topup_100",
          packVersionId,
          quantity: 2,
          amountCents: 2000,
          refundedCents: 500,
        },
      ]);
    } finally {
      await peer.dispose();
    }
  });
});

describe("shared-bot admission spends Top-Up and comp Credits past the monthly RP ceiling", () => {
  const PACK_VERSION_ID = "topup_100:2025-12-01T00:00:00.000Z";
  const BOT_WORKSPACE = "ws-provider";
  const SHARED_APP = "app-shared";
  const SHARED_BOT = "bot-shared";
  // deep: base 6 × multiplier 10 = 60 RP; at 20 RP per Credit = 3 Credits.
  const REVIEW_MICROS = 3_000_000;

  async function seedSharedBot(db: D1Database): Promise<void> {
    const at = new Date().toISOString();
    await db
      .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES (?1, ?1, ?1, ?2)")
      .bind(BOT_WORKSPACE, at)
      .run();
    await db
      .prepare(
        `INSERT INTO github_apps
           (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by,
            status, created_at, updated_at)
         VALUES (?1, 9101, ?1, 'enc', 'enc', 'fixture', 'active', ?2, ?2)`,
      )
      .bind(SHARED_APP, at)
      .run();
    await db
      .prepare(
        `INSERT INTO review_bots (id, workspace_id, name, scope, multiplier, created_at, updated_at)
         VALUES (?1, ?2, ?1, 'shared', 10, ?3, ?3)`,
      )
      .bind(SHARED_BOT, BOT_WORKSPACE, at)
      .run();
    await db
      .prepare(
        "INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?1, ?2, ?3)",
      )
      .bind(SHARED_APP, WORKSPACE, at)
      .run();
    await db
      .prepare(
        "INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?1, ?2, 1, ?3)",
      )
      .bind(SHARED_APP, WORKSPACE, SHARED_BOT)
      .run();
    // Active Pro with a month already past Pro's 20 000 RP ceiling.
    await db
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
         VALUES (?1, 'pro', 'active', ?2, ?2)`,
      )
      .bind(WORKSPACE, at)
      .run();
    await db
      .prepare(
        `INSERT INTO usage_events
           (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
         VALUES ('review-prior', 1, 'exec-prior', ?1, ?2, 1000000, 'shared', ?3)`,
      )
      .bind(WORKSPACE, NOW_ISO, SHARED_BOT)
      .run();
  }

  function admission(db: D1Database) {
    return selectReviewBot({
      db: db as unknown as DashboardD1,
      mode: "saas",
      target: {
        id: "target-shared",
        workspace_id: WORKSPACE,
        app_id: SHARED_APP,
      } as unknown as RelayInput["target"],
      now: new Date(),
      level: "deep",
    });
  }

  test("a purchased Top-Up lot admits the shared bot past monthly RP until a full refund refuses quota-plan", async () => {
    const db = await fixtureDb();
    await db
      .prepare(
        `INSERT INTO billing_topup_catalog_versions (
           id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
         ) VALUES (?1, 'topup_100', ?2, 1000, 100000000, 10, ?2)`,
      )
      .bind(PACK_VERSION_ID, SNAPSHOT_FROM)
      .run();
    await seedSharedBot(db);

    const purchase = canonicalEvent({
      type: "credit.top_up_purchased",
      sourceEventId: "evt-shared-buy-1",
      sequence: 1,
      payload: {
        purchaseRef: "buy-shared-1",
        packId: "topup_100",
        packVersionId: PACK_VERSION_ID,
        quantity: 2,
        amountCents: 2000,
      },
    });
    const bought = await signedPost(db, purchase);
    expect(bought.status).toBe(200);
    expect(await bought.json()).toEqual({ outcome: "applied", sequence: 1 });
    expect((await readWorkspaceBillingProjection(db, WORKSPACE))?.balanceMicros).toBe(200_000_000);
    expect(await admission(db)).toEqual({ kind: "selected", botId: SHARED_BOT });

    const replay = await signedPost(db, purchase);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ outcome: "duplicate", sequence: 1 });

    // The deep review spends 3 Credits from the top-up lot, past the monthly RP ceiling.
    await db
      .prepare(
        `INSERT INTO usage_events
           (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
         VALUES ('review-topup-spend', 1, 'exec-topup-spend', ?1, ?2, 60, 'shared', ?3)`,
      )
      .bind(WORKSPACE, NOW_ISO, SHARED_BOT)
      .run();
    const debit = await creditDebitStatements(db as unknown as D1Like, {
      workspaceId: WORKSPACE,
      executionToken: "exec-topup-spend",
      reviewId: "review-topup-spend",
      seq: 1,
      amountMicros: REVIEW_MICROS,
      now: NOW_ISO,
    });
    await (db as unknown as D1Like).batch(debit.statements);
    expect((await lotsOf(db)).find((lot) => lot.source === "top_up")?.remaining_micros).toBe(197_000_000);

    const partial = await signedPost(
      db,
      canonicalEvent({
        type: "credit.top_up_refunded",
        sourceEventId: "evt-shared-refund-1",
        sequence: 2,
        payload: {
          purchaseRef: "buy-shared-1",
          refundId: "refund-shared-1",
          kind: "partial",
          amountCents: 2000,
          cumulativeAmountCents: 500,
        },
      }),
    );
    expect(partial.status).toBe(200);
    expect(await partial.json()).toEqual({ outcome: "applied", sequence: 2 });
    // ceil(197 000 000 × 500 / 2000) = 49 250 000 revoked.
    expect((await lotsOf(db)).find((lot) => lot.source === "top_up")?.remaining_micros).toBe(147_750_000);
    expect(await admission(db)).toEqual({ kind: "selected", botId: SHARED_BOT });

    const full = await signedPost(
      db,
      canonicalEvent({
        type: "credit.top_up_refunded",
        sourceEventId: "evt-shared-refund-2",
        sequence: 3,
        payload: {
          purchaseRef: "buy-shared-1",
          refundId: "refund-shared-2",
          kind: "full",
          amountCents: 2000,
          cumulativeAmountCents: 2000,
        },
      }),
    );
    expect(full.status).toBe(200);
    expect(await full.json()).toEqual({ outcome: "applied", sequence: 3 });
    expect((await readWorkspaceBillingProjection(db, WORKSPACE))?.balanceMicros).toBe(0);
    expect(await admission(db)).toEqual({ kind: "refused", refusal: { kind: "quota-plan" } });
  });

  test("a comp lot admits the shared bot past monthly RP", async () => {
    const db = await fixtureDb();
    await seedSharedBot(db);
    const granted = await applyOperatorCreditGrant(db as unknown as D1Like, {
      workspaceId: WORKSPACE,
      amountMicros: 5_000_000,
      expiresAt: null,
      reason: "courtesy",
      actorLogin: "support",
      now: NOW_ISO,
      intentKey: "comp-shared-bot",
    });
    expect(granted.status).toBe("applied");
    expect(await admission(db)).toEqual({ kind: "selected", botId: SHARED_BOT });
  });
});

describe("optional paired proof", () => {
  const privateRoot = process.env.PRIVATE_ROOT ?? "";

  // Never part of CI: only an explicit PRIVATE_ROOT opts into the sibling
  // checks, and no private production module is imported.
  test.skipIf(privateRoot === "")("both copies agree semantically and the sibling suite passes", () => {
    const siblingFixturePath = join(privateRoot, PRIVATE_FIXTURE);
    expect(existsSync(siblingFixturePath), `${PRIVATE_FIXTURE} exists under PRIVATE_ROOT`).toBe(true);
    const sibling = readWireFixture(siblingFixturePath);
    // Both copies must project to the same semantic vector under this
    // repository's canonical projection. The pin itself is the checker's
    // concern, not an assertion here.
    expect(semanticView(sibling)).toEqual(semanticView(fixture as WireFixture));

    // The sibling's own generator/checker must agree, so parity does not depend
    // on this repository's projection being the right one.
    const checkerPath = join(privateRoot, PRIVATE_SCRIPT);
    expect(existsSync(checkerPath), `${PRIVATE_SCRIPT} exists under PRIVATE_ROOT`).toBe(true);
    const check = Bun.spawnSync({
      cmd: [process.execPath, PRIVATE_SCRIPT, "--check", join(import.meta.dir, "../fixtures/billing-wire/request-response.json")],
      cwd: privateRoot,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    expect(check.exitCode, check.stdout.toString() + check.stderr.toString()).toBe(0);

    const privateTestPath = join(privateRoot, PRIVATE_TEST);
    expect(existsSync(privateTestPath), `${PRIVATE_TEST} exists under PRIVATE_ROOT`).toBe(true);
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "test", "--isolate", PRIVATE_TEST],
      cwd: privateRoot,
      env: { ...process.env, PRIVATE_ROOT: "" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 240_000,
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  }, 300_000);
});

// ---------------------------------------------------------------------------
// Canonical receipts
// ---------------------------------------------------------------------------

/** The exact key set every receipt is allowed to carry for one outcome. */
function receiptKeys(body: Record<string, unknown>): string[] {
  return Object.keys(body).sort();
}

describe("the intake answers with exactly the canonical receipts", () => {
  test("applied, deferred, duplicate and stale each carry their stored position", async () => {
    const db = await fixtureDb();
    const started = await signedPost(db, canonicalEvent());
    expect(started.status).toBe(200);
    const startedBody = (await started.json()) as Record<string, unknown>;
    expect(BillingEventReceiptSchema.safeParse(startedBody).success).toBe(true);
    expect(receiptKeys(startedBody)).toEqual(["outcome", "sequence"]);

    const futureStart = new Date(Date.now() + 10 * DAY_MS).toISOString();
    const futureEnd = new Date(Date.now() + 40 * DAY_MS).toISOString();
    const deferred = await signedPost(
      db,
      canonicalEvent({
        type: "subscription.renewed",
        sequence: 3,
        sourceEventId: "evt-renewed-future",
        periodStart: futureStart,
        periodEnd: futureEnd,
      }),
    );
    expect(deferred.status).toBe(200);
    const deferredBody = (await deferred.json()) as Record<string, unknown>;
    expect(BillingEventReceiptSchema.safeParse(deferredBody).success).toBe(true);
    expect(deferredBody).toEqual({
      outcome: "deferred",
      sequence: 3,
      dueAt: futureStart,
    });

    const duplicate = await signedPost(db, canonicalEvent());
    const duplicateBody = (await duplicate.json()) as Record<string, unknown>;
    expect(BillingEventReceiptSchema.safeParse(duplicateBody).success).toBe(true);
    expect(duplicateBody).toEqual({ outcome: "duplicate", sequence: 1 });

    // Slot 2 is free and below the source maximum: an acknowledged no-op that
    // keeps its own position.
    const stale = await signedPost(db, lifecycleEvent("subscription.past_due", 2));
    expect(stale.status).toBe(200);
    const staleBody = (await stale.json()) as Record<string, unknown>;
    expect(BillingEventReceiptSchema.safeParse(staleBody).success).toBe(true);
    expect(staleBody).toEqual({ outcome: "ignored_stale", sequence: 2 });

    // The same identity with different bytes is the sender's problem only.
    const changed = canonicalEvent({ sequence: 1 });
    (changed.payload as Record<string, unknown>).periodEnd = futureEnd;
    const conflict = await signedPost(db, changed);
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as Record<string, unknown>;
    expect(BillingEventReceiptSchema.safeParse(conflictBody).success).toBe(true);
    expect(conflictBody).toEqual({ outcome: "conflict" });
  });

  test("a rejected body with an unknown empty key answers a schema-readable empty field", async () => {
    const db = await fixtureDb();
    const envelope = { ...canonicalEvent(), "": true };
    const envelopeResponse = await signedPost(db, envelope);
    expect(envelopeResponse.status).toBe(400);
    const envelopeBody = (await envelopeResponse.json()) as Record<string, unknown>;
    expect(BillingEventReceiptSchema.safeParse(envelopeBody).success).toBe(true);
    expect(envelopeBody).toEqual({ outcome: "rejected", code: "envelope", field: "" });

    const payloadEvent = canonicalEvent();
    (payloadEvent.payload as Record<string, unknown>)[""] = true;
    const payloadResponse = await signedPost(db, payloadEvent);
    expect(payloadResponse.status).toBe(400);
    const payloadBody = (await payloadResponse.json()) as Record<string, unknown>;
    expect(BillingEventReceiptSchema.safeParse(payloadBody).success).toBe(true);
    expect(payloadBody).toEqual({ outcome: "rejected", code: "payload", field: "" });
    expect(await count(db, "billing_events")).toBe(0);
  });
});

describe("version-1 history keeps its frozen position", () => {
  test("an exact v1 replay answers duplicate; an unseen v1 delivery is rejected without a row", async () => {
    const db = await fixtureDb();
    await signedPost(db, canonicalEvent());
    const historical = { ...canonicalEvent({ sourceEventId: "evt-v1", sequence: 7 }), version: 1 };
    const parsed = await parseBillingEvent(historical);
    if (!parsed.ok) throw new Error(`fixture is not canonical: ${parsed.code}/${parsed.field}`);
    // A row exactly as a release that wrote version 1 left it.
    await db
      .prepare(
        `INSERT INTO billing_events (
           source, source_event_id, workspace_id, sequence, version, type, occurred_at,
           effective_at, payload, payload_hash, outcome, received_at
         ) VALUES ('gateway', 'evt-v1', ?1, 7, 1, 'subscription.started', ?2, ?2, ?3, ?4, 'applied', ?2)`,
      )
      .bind(WORKSPACE, NOW_ISO, JSON.stringify(parsed.event.payload), parsed.payloadHash)
      .run();

    const replay = await signedPost(db, historical);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ outcome: "duplicate", sequence: 7 });

    const unseen = await signedPost(db, {
      ...canonicalEvent({ sourceEventId: "evt-v1-unseen", sequence: 8 }),
      version: 1,
    });
    expect(unseen.status).toBe(400);
    expect(await unseen.json()).toEqual({
      outcome: "rejected",
      code: "version",
      field: "version",
    });
    expect(await count(db, "billing_events")).toBe(2);
    expect(await inboxOutcomes(db)).toEqual(["applied", "applied"]);
  });
});

// ---------------------------------------------------------------------------
// Cross-repository durable boundaries
// ---------------------------------------------------------------------------

/** Admission for one pinned period, read from the durable subscription row. */
async function admissionAt(db: D1Database, at: string): Promise<string | null> {
  return creditEntitlementRefusal(
    await readActiveSubscription(db, WORKSPACE),
    {
      periodStart: RENEWED_START,
      subscriptionRef: SUBSCRIPTION_REF,
      catalogVersionId: PRO_SNAPSHOT_ID,
    },
    at,
  );
}

describe("dunning grace survives every paid boundary", () => {
  test("a paid period immediately after dunning keeps its exact grace and stays refused", async () => {
    const db = await fixtureDb();
    await signedPost(db, canonicalEvent());
    await signedPost(db, lifecycleEvent("subscription.past_due", 2));
    const dunned = await subscriptionRow(db);
    const grace = dunned!.grace_until!;
    expect(dunned?.payment_status).toBe("past_due");

    const renewed = await signedPost(
      db,
      canonicalEvent({
        type: "subscription.renewed",
        sequence: 3,
        sourceEventId: "evt-renewed-after-dunning",
        periodStart: RENEWED_START,
        periodEnd: RENEWED_END,
        catalogVersionId: PRO_SNAPSHOT_ID,
      }),
    );
    expect(await renewed.json()).toEqual({ outcome: "applied", sequence: 3 });

    // The durable boundary: the paid period landed, and the dunning state is
    // untouched — no second delivery repair is required for safety.
    const after = await subscriptionRow(db);
    expect(after).toMatchObject({
      payment_status: "past_due",
      grace_until: grace,
      current_period_start: RENEWED_START,
      current_period_end: RENEWED_END,
    });
    expect(await lotsOf(db)).toHaveLength(2);

    // Beyond the preserved deadline, admission is refused at the new period.
    expect(await admissionAt(db, new Date(Date.now() + 73 * 3_600_000).toISOString())).toBe(
      "not-entitled",
    );
  });

  test("deferred activation carries the dunning instead of starting the period current", async () => {
    const db = await fixtureDb();
    await signedPost(db, canonicalEvent());
    await signedPost(db, lifecycleEvent("subscription.past_due", 2));
    const grace = (await subscriptionRow(db))?.grace_until;

    const futureStart = new Date(Date.now() + 10 * DAY_MS).toISOString();
    const futureEnd = new Date(Date.now() + 40 * DAY_MS).toISOString();
    const deferred = await signedPost(
      db,
      canonicalEvent({
        type: "subscription.renewed",
        sequence: 3,
        sourceEventId: "evt-renewed-deferred-dunning",
        periodStart: futureStart,
        periodEnd: futureEnd,
        catalogVersionId: PRO_SNAPSHOT_ID,
      }),
    );
    expect(await deferred.json()).toEqual({
      outcome: "deferred",
      sequence: 3,
      dueAt: futureStart,
    });

    expect(await applyDueBillingEvents(db, new Date(futureStart))).toMatchObject({ applied: 1 });
    const activated = await subscriptionRow(db);
    expect(activated).toMatchObject({
      payment_status: "past_due",
      grace_until: grace,
      current_period_start: futureStart,
    });
    // The expired grace is preserved as expired, never refreshed by renewal.
    expect(await admissionAt(db, new Date(futureStart).toISOString())).toBe("not-entitled");
  });
});

describe("a full refund of a deferred period fences its activation", () => {
  test("the refund applies, the deferral closes and no sweep or replay grants the period", async () => {
    const db = await fixtureDb();
    await signedPost(db, canonicalEvent());

    const futureStart = new Date(Date.now() + 10 * DAY_MS).toISOString();
    const futureEnd = new Date(Date.now() + 40 * DAY_MS).toISOString();
    const deferred = await signedPost(
      db,
      canonicalEvent({
        type: "subscription.renewed",
        sequence: 2,
        sourceEventId: "evt-renewed-refunded",
        periodStart: futureStart,
        periodEnd: futureEnd,
        catalogVersionId: PRO_SNAPSHOT_ID,
      }),
    );
    expect(await deferred.json()).toMatchObject({ outcome: "deferred", sequence: 2 });

    const refund = refundEvent({
      sequence: 3,
      sourceEventId: "evt-refund-deferred",
      kind: "full",
      amountCents: 2000,
      cumulativeAmountCents: 2000,
      periodStart: futureStart,
    });
    const applied = await signedPost(db, refund);
    expect(await applied.json()).toEqual({ outcome: "applied", sequence: 3 });

    // The refund is an accepted fact with its own ledger row; the live period
    // and its allowance are untouched.
    const refunds = await db
      .prepare("SELECT period_start, refund_id FROM billing_period_refunds WHERE workspace_id = ?1")
      .bind(WORKSPACE)
      .all<{ period_start: string; refund_id: string }>();
    expect(refunds.results).toEqual([{ period_start: futureStart, refund_id: "evt-refund-deferred" }]);
    expect((await subscriptionRow(db))?.current_period_start).toBe(PERIOD_START);
    expect(await lotsOf(db)).toHaveLength(1);

    // Both sweeps see a closed deferral and grant nothing.
    expect(await applyDueBillingEvents(db, new Date(futureStart))).toMatchObject({ applied: 0 });
    expect(await applyDueBillingEvents(db, new Date(futureStart))).toMatchObject({ applied: 0 });
    expect((await subscriptionRow(db))?.current_period_start).toBe(PERIOD_START);
    expect(await lotsOf(db)).toHaveLength(1);

    expect(await signedPost(db, refund)).toMatchObject({ status: 200 });
    expect(await (await signedPost(db, refund)).json()).toEqual({ outcome: "duplicate", sequence: 3 });

    // The same business refund delivered as a distinct event is stale, and it
    // writes no second ledger row.
    const distinct = refundEvent({
      sequence: 4,
      sourceEventId: "evt-refund-deferred-retry",
      refundId: "evt-refund-deferred",
      kind: "full",
      amountCents: 2000,
      cumulativeAmountCents: 2000,
      periodStart: futureStart,
    });
    expect(await (await signedPost(db, distinct)).json()).toEqual({
      outcome: "ignored_stale",
      sequence: 4,
    });
    expect(await count(db, "billing_credit_lots")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The real gateway
// ---------------------------------------------------------------------------

/**
 * One live gateway process from the sibling checkout. It imports only its own
 * modules and serves its own D1; this test reaches it over HTTP and reads its
 * durable state through the run-token-guarded harness endpoint.
 */
async function spawnGatewayPeer(
  privateRoot: string,
  workspaceId: string,
): Promise<{ url: string; token: string; stop: () => Promise<void> }> {
  const token = crypto.randomUUID();
  const child = Bun.spawn({
    cmd: [process.execPath, "tests/integration/peer-server.ts"],
    cwd: privateRoot,
    env: { ...process.env, PEER_TOKEN: token, PEER_WORKSPACE: workspaceId },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done === true) throw new Error(`gateway peer exited before it was ready: ${buffer}`);
    buffer += decoder.decode(value);
    const ready = /PEER_READY (\{[^}]*\})/.exec(buffer);
    if (ready !== null) {
      reader.releaseLock();
      const { url } = JSON.parse(ready[1]!) as { url: string };
      return {
        url,
        token,
        stop: async () => {
          child.kill();
          await child.exited;
        },
      };
    }
  }
  child.kill();
  throw new Error(`gateway peer did not become ready within the deadline: ${buffer}`);
}

/** One harness call: setup or a durable-state read, never business logic. */
async function peerHarness(
  peer: { url: string; token: string },
  op: string,
  body: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const response = await fetch(`${peer.url}/_harness/${op}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-peer-token": peer.token },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`gateway peer ${op} answered ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

const PAIRED_TOKEN = crypto.randomUUID();

describe("optional paired gateway proof", () => {
  const privateRoot = process.env.PRIVATE_ROOT ?? "";

  test.skipIf(privateRoot === "")(
    "the real gateway exchanges signed catalog and browser handoffs and writes no entitlement",
    async () => {
      const origin = "https://inspector.test";
      const peer = await startBillingPeer({
        workspaceId: WORKSPACE,
        token: PAIRED_TOKEN,
        handoffUrl: "https://gateway.example.com/api/billing/handoff",
        sessionSecret: SESSION_SECRET,
      });
      const gateway = await spawnGatewayPeer(privateRoot, WORKSPACE);
      const submitHandoff = (body: HandoffBody): Promise<Response> =>
        fetch(`${gateway.url}/api/billing/handoff`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: `payload=${body.payload}&signature=${body.signature}`,
          redirect: "manual",
        });
      try {
        expect(await peerHarness(gateway, "sync-catalog", { origin: peer.url })).toMatchObject({
          applied: 2,
          failed: 0,
        });

        const checkout = await peer.fetch(
          await tenantRequest("checkout", { planId: PLAN_ID, intentKey: "intent-wire-checkout" }, origin),
        );
        expect(checkout.status).toBe(200);
        const checkoutBody = (await checkout.json()) as HandoffBody;
        expect(checkoutBody.commandId).toBe(`${WORKSPACE}:subscription.checkout:intent-wire-checkout`);
        expect(checkoutBody.handoffUrl).toBe("https://gateway.example.com/api/billing/handoff");
        expect(checkoutBody.signature).toBe(await oracleSignature(SECRET, checkoutBody.payload));
        expect(decodeHandoff(checkoutBody)).toMatchObject({
          kind: "subscription.checkout",
          planId: PLAN_ID,
          returnUrl: `${origin}/dashboard/${WORKSPACE}/settings`,
        });

        const checkoutHandoff = await submitHandoff(checkoutBody);
        expect(checkoutHandoff.status).toBe(303);
        expect(checkoutHandoff.headers.get("location")).toBe("https://checkout.test/public-1");
        const checkoutReplay = await submitHandoff(checkoutBody);
        expect(checkoutReplay.status).toBe(303);
        expect(checkoutReplay.headers.get("location")).toBe("https://checkout.test/public-1");

        const portal = await peer.fetch(
          await tenantRequest("portal", { intentKey: "intent-wire-portal" }, origin),
        );
        expect(portal.status).toBe(200);
        const portalBody = (await portal.json()) as HandoffBody;
        expect(portalBody.commandId).toBe(`${WORKSPACE}:subscription.portal:intent-wire-portal`);
        expect(portalBody.signature).toBe(await oracleSignature(SECRET, portalBody.payload));
        expect(decodeHandoff(portalBody)).toMatchObject({ kind: "subscription.portal" });
        const portalHandoff = await submitHandoff(portalBody);
        expect(portalHandoff.status).toBe(303);
        expect(portalHandoff.headers.get("location")).toBe("https://portal.test/1");

        const cancel = await peer.fetch(
          await tenantRequest("cancel", { atPeriodEnd: true, intentKey: "intent-wire-cancel" }, origin),
        );
        expect(cancel.status).toBe(200);
        const cancelBody = (await cancel.json()) as HandoffBody;
        expect(cancelBody.commandId).toBe(`${WORKSPACE}:subscription.cancel:intent-wire-cancel`);
        expect(cancelBody.signature).toBe(await oracleSignature(SECRET, cancelBody.payload));
        expect(decodeHandoff(cancelBody)).toMatchObject({
          kind: "subscription.cancel",
          atPeriodEnd: true,
        });
        const cancelHandoff = await submitHandoff(cancelBody);
        expect(cancelHandoff.status).toBe(303);
        expect(cancelHandoff.headers.get("location")).toBe(
          `${origin}/dashboard/${WORKSPACE}/settings?billing=cancel_scheduled`,
        );

        // A command records intent; only a canonical event changes entitlement.
        const facts = await peer.state();
        expect(facts.events).toEqual([]);
        expect(facts.subscription).toBeNull();
        expect(facts.lots).toEqual([]);
      } finally {
        await gateway.stop();
        await peer.dispose();
      }
    },
    180_000,
  );

  test.skipIf(privateRoot === "")(
    "an operator comp grant between two real gateway sequences leaves every effect applied once",
    async () => {
      const peer = await startBillingPeer({ workspaceId: WORKSPACE, token: PAIRED_TOKEN });
      const gateway = await spawnGatewayPeer(privateRoot, WORKSPACE);
      const nowSec = Math.floor(Date.now() / 1000);
      const firstStartSec = nowSec - 40 * 86_400;
      const renewalStartSec = nowSec - 10 * 86_400;
      const expectedCatalogVersion = (periodStartSec: number): string =>
        new Date(periodStartSec * 1000).toISOString() >= PEER_SALE_CATALOG_FROM
          ? `${PLAN_ID}:${PEER_SALE_CATALOG_FROM}`
          : `${PLAN_ID}:${PEER_SNAPSHOT_FROM}`;
      const firstCatalogVersion = expectedCatalogVersion(firstStartSec);
      const renewalCatalogVersion = expectedCatalogVersion(renewalStartSec);
      try {
        expect(await peerHarness(gateway, "sync-catalog", { origin: peer.url })).toMatchObject({
          applied: 2,
          failed: 0,
        });

        // Gateway sequence 1: the first paid period, reported by the provider.
        expect(
          await peerHarness(gateway, "provider-event", {
            kind: "paid",
            start: firstStartSec,
            end: renewalStartSec,
            eventId: "evt_wire_paid_1",
            transactionId: "tran_wire_1",
          }),
        ).toMatchObject({ status: 200, body: { kind: "applied" } });
        expect(await peerHarness(gateway, "deliver", { origin: peer.url })).toMatchObject({
          delivered: 1,
          deadLettered: 0,
        });

        // The consumer state right after the first durable boundary.
        const first = await peer.state();
        expect(first.events.map((event) => [event.source, event.sequence, event.type, event.outcome])).toEqual([
          ["gateway", 1, "subscription.started", "applied"],
        ]);
        expect(first.subscription).toMatchObject({ subscriptionRef: "gsub_1", paymentStatus: "current" });
        expect(first.lots).toHaveLength(1);

        // Operator sequence 1 between the two gateway positions.
        expect(
          await applyOperatorCreditGrant(peer.db, {
            workspaceId: WORKSPACE,
            amountMicros: 5_000_000,
            expiresAt: null,
            reason: "wire interleave",
            actorLogin: "dana",
            now: new Date().toISOString(),
          }),
        ).toMatchObject({ status: "applied" });

        // The grant is its own durable effect — its event and its lot, not just
        // a moved counter — and the gateway stream is untouched by it.
        const granted = await peer.state();
        expect(granted.events.filter((event) => event.source === "operator")).toEqual([
          {
            version: 2,
            source: "operator",
            sourceEventId: expect.stringMatching(/^operator:/),
            sequence: 1,
            type: "credit.comp_granted",
            outcome: "applied",
          },
        ]);
        expect(granted.counters).toEqual([{ source: "operator", nextSequence: 2 }]);
        expect(granted.lots.filter((lot) => lot.source === "comp")).toEqual([
          {
            source: "comp",
            grantedMicros: 5_000_000,
            remainingMicros: 5_000_000,
            expiresAt: null,
            catalogVersionId: null,
          },
        ]);

        // Gateway sequence 2: a period that has already begun, so it applies.
        expect(
          await peerHarness(gateway, "provider-event", {
            kind: "renewal",
            start: renewalStartSec,
            end: nowSec + 20 * 86_400,
            eventId: "evt_wire_paid_2",
            transactionId: "tran_wire_2",
          }),
        ).toMatchObject({ status: 200, body: { kind: "applied" } });
        expect(await peerHarness(gateway, "deliver", { origin: peer.url })).toMatchObject({
          delivered: 1,
          deadLettered: 0,
        });

        const final = await peer.state();
        expect(final.events.map((event) => [event.source, event.sequence, event.type, event.outcome])).toEqual([
          ["gateway", 1, "subscription.started", "applied"],
          ["operator", 1, "credit.comp_granted", "applied"],
          ["gateway", 2, "subscription.renewed", "applied"],
        ]);
        const gatewayState = await peerHarness(gateway, "state");
        // Each period resolves the seeded covering snapshot at or before its
        // start: the earlier historical snapshot (`SNAPSHOT_FROM`) before the
        // gateway's pinned sale catalog instant, or the shared sale snapshot
        // (`SALE_CATALOG_FROM`) once the period starts on/after it. Both
        // fiscal effects persisted exactly once: the first period's lot is
        // spent and expired at the boundary, the new period's lot is whole,
        // and the comp grant is untouched.
        expect(final.lots).toEqual([
          {
            source: "subscription",
            grantedMicros: INCLUDED_MICROS,
            remainingMicros: 0,
            expiresAt: final.subscription!.periodStart,
            catalogVersionId: firstCatalogVersion,
          },
          { source: "comp", grantedMicros: 5_000_000, remainingMicros: 5_000_000, expiresAt: null, catalogVersionId: null },
          {
            source: "subscription",
            grantedMicros: INCLUDED_MICROS,
            remainingMicros: INCLUDED_MICROS,
            expiresAt: final.subscription!.periodEnd,
            catalogVersionId: renewalCatalogVersion,
          },
        ]);
        expect(final.subscription?.periodEnd).toBe(new Date((nowSec + 20 * 86_400) * 1000).toISOString());

        // An exact replay of the frozen gateway body is the canonical duplicate.
        const frozen = (gatewayState.events as Array<{ sequence: number; body: string }>)[1]!;
        const timestamp = String(Math.floor(Date.now() / 1000));
        const replay = await fetch(`${peer.url}/api/billing/events`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [BILLING_TIMESTAMP_HEADER]: timestamp,
            [BILLING_SIGNATURE_HEADER]: await oracleSignature(SECRET, `${timestamp}.${frozen.body}`),
          },
          body: frozen.body,
        });
        expect(replay.status).toBe(200);
        expect(await replay.json()).toEqual({ outcome: "duplicate", sequence: 2 });

        expect(gatewayState.head).toBe(2);
        expect((gatewayState.events as Array<{ status: string }>).map((event) => event.status)).toEqual([
          "delivered",
          "delivered",
        ]);
      } finally {
        await gateway.stop();
        await peer.dispose();
      }
    },
    180_000,
  );
});
