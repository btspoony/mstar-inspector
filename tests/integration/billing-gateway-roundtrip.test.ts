/**
 * The local signed round trip with the deployment-private payment gateway.
 *
 * Every surface is the real Inspector Worker fed a real local Miniflare D1:
 * the tenant command routes sign an outbound canonical command against an
 * in-process gateway double, the catalog feed answers the same signed request
 * the private adapter sends, and canonical events arrive on the signed intake.
 * The shared synthetic wire fixture is pinned by a semantic SHA-256 digest and
 * the intake is exercised once with an independent byte signer, so a defect
 * shared by both sides cannot pass.
 *
 * Offline only: no provider, deployment, webhook or real credential is used.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { D1Database } from "@cloudflare/workers-types";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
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
import { applyOperatorCreditGrant, applyDueBillingEvents } from "../../src/store/billing-events";
import { creditEntitlementRefusal, readActiveSubscription } from "../../src/store/billing-entitlement";
import { BILLING_EVENT_VERSION, parseBillingEvent } from "../../src/contracts/billing";
import {
  SEMANTIC_PIN_SCOPE,
  semanticDigest,
  semanticView,
  type WireFixture,
} from "../../scripts/billing-wire-fixture";
import {
  billingEnv,
  openBillingDb,
  seedBillingAuthority,
  startBillingPeer,
  type BillingPeer,
} from "./peer-server";
import fixture from "../fixtures/billing-wire/request-response.json";
import pin from "../fixtures/billing-wire/semantic-vector.json";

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

const PRIVATE_TEST = "tests/integration/public-billing-roundtrip.test.ts";
const PRIVATE_FIXTURE = "tests/fixtures/billing-wire/request-response.json";
const PRIVATE_SCRIPT = "scripts/billing-wire-fixture.ts";
const INVALID_STATEMENT = "INSERT INTO billing_events (source, source_event_id) VALUES ('gateway', NULL)";

const enc = new TextEncoder();

let disposeBillingDb: (() => Promise<void>) | null = null;

afterEach(async () => {
  await disposeBillingDb?.();
  disposeBillingDb = null;
});

/**
 * A fresh commercial authority: a real local Miniflare D1 migrated by the real
 * chain. A new instance per test keeps every scenario on an empty authority.
 */
async function freshDb(): Promise<D1Database> {
  const opened = await openBillingDb();
  await disposeBillingDb?.();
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
    gatewayUrl: GATEWAY_URL,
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

/** One signed empty-body feed GET, the request the private adapter sends. */
async function signedFeed(db: D1Database): Promise<Response> {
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

async function tenantRequest(
  path: "checkout" | "portal" | "cancel",
  body: Record<string, unknown>,
): Promise<Request> {
  const cookie = await createSessionValue("dana", null, SESSION_SECRET);
  return new Request(`https://worker.local/dashboard/${WORKSPACE}/api/billing/subscription/${path}`, {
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
): Promise<Response> {
  return worker.fetch(await tenantRequest(path, body), saasEnv(db));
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
  if (typeof candidate.request !== "object" || candidate.request === null) {
    throw new Error(`${path} is not a wire fixture`);
  }
  return candidate as WireFixture;
}

function readPin(path: string): { algorithm: string; scope: readonly string[]; semanticDigest: string } {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null) throw new Error(`${path} is not a digest pin`);
  const candidate = parsed as { algorithm?: unknown; scope?: unknown; semanticDigest?: unknown };
  if (
    typeof candidate.algorithm !== "string" ||
    !Array.isArray(candidate.scope) ||
    typeof candidate.semanticDigest !== "string"
  ) {
    throw new Error(`${path} is not a digest pin`);
  }
  return {
    algorithm: candidate.algorithm,
    scope: candidate.scope as string[],
    semanticDigest: candidate.semanticDigest,
  };
}

const LOCAL_PIN = join(import.meta.dir, "../fixtures/billing-wire/semantic-vector.json");

describe("tenant commands cross the signed gateway boundary", () => {
  test("checkout, portal and cancel each send one signed canonical command and write no entitlement", async () => {
    const db = await fixtureDb();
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

    const journal = await db
      .prepare("SELECT command_id, kind, status FROM billing_gateway_commands ORDER BY command_id")
      .all<{ command_id: string; kind: string; status: string }>();
    expect(journal.results).toEqual([
      { command_id: `${WORKSPACE}:subscription.cancel:intent-cancel-0001`, kind: "subscription.cancel", status: "sent" },
      { command_id: `${WORKSPACE}:subscription.checkout:intent-checkout-0001`, kind: "subscription.checkout", status: "sent" },
      { command_id: `${WORKSPACE}:subscription.portal:intent-portal-0001`, kind: "subscription.portal", status: "sent" },
    ]);
    // A command records intent; only a canonical event changes entitlement.
    expect(await subscriptionRow(db)).toBeNull();
    expect(await count(db, "billing_credit_lots")).toBe(0);
  });
});

describe("the catalog feed and the canonical intake share one authority", () => {
  test("checkout pins the snapshot the feed serves and the started event pins it again", async () => {
    const db = await fixtureDb();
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
    expect(body.version).toBe(fixture.response.body.version);
    expect(body.supportedCurrencies).toEqual(["USD"]);
    expect(body.plans.map((plan) => plan.planId)).toEqual(["free", "pro", "scale"]);
    for (const plan of body.plans) {
      expect(Object.keys(plan).sort()).toEqual(PLAN_KEYS);
      expect(plan.currency).toBe("USD");
    }
    expect(body.plans.find((plan) => plan.planId === PLAN_ID)?.catalogVersionId).toBe(pinned);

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

  test("commands, feed and intake answers expose only documented keys and no secret", async () => {
    const db = await fixtureDb();
    installGatewayDouble([]);

    const command = await tenantCommand(db, "checkout", { planId: PLAN_ID, intentKey: "intent-leak-0001" });
    const feed = await signedFeed(db);
    const intake = await signedPost(db, canonicalEvent());
    const responses = [command, feed, intake];

    for (const response of responses) {
      const text = await response.text();
      expect(text).not.toContain(SECRET);
      // Recursive key names, so a compound name like providerCustomerId cannot
      // slip past a flat text pattern.
      for (const key of keysOf(JSON.parse(text))) expect(key).not.toMatch(FORBIDDEN_KEY);
    }
    expect(feed.headers.get("cache-control")).toBe("no-store");

    // The shared fixture documents the same provider-free shape.
    expect(JSON.stringify(fixture.response.body)).not.toContain(fixture.signature.secret);
    for (const key of keysOf(fixture.response.body)) expect(key).not.toMatch(FORBIDDEN_KEY);
  });
});

describe("the shared synthetic wire fixture", () => {
  test("the tracked semantic digest pins the local copy's request, signature and response", () => {
    expect(pin.algorithm).toBe("sha256");
    expect(pin.scope).toEqual([...SEMANTIC_PIN_SCOPE]);
    expect(pin.semanticDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(semanticDigest(fixture as WireFixture)).toBe(pin.semanticDigest);
  });

  test("nested key order is formatting; a changed value or array order moves the digest", () => {
    // Format-only: every object level (request, headers, signature, response,
    // each plan) gets its keys reversed. The semantic projection and the
    // canonical digest must not move.
    const reordered = reorderKeysDeep(fixture) as WireFixture;
    expect(semanticView(reordered)).toEqual(semanticView(fixture as WireFixture));
    expect(semanticDigest(reordered)).toBe(semanticDigest(fixture as WireFixture));

    const changedValue = structuredClone(fixture) as WireFixture;
    changedValue.response.body.plans[0]!.priceCents = 2001;
    expect(semanticDigest(changedValue)).not.toBe(semanticDigest(fixture as WireFixture));

    // Arrays are ordered facts: the same members in another order differ.
    const usdEur = structuredClone(fixture) as WireFixture;
    usdEur.response.body.supportedCurrencies = ["USD", "EUR"];
    const eurUsd = structuredClone(fixture) as WireFixture;
    eurUsd.response.body.supportedCurrencies = ["EUR", "USD"];
    expect(semanticDigest(usdEur)).not.toBe(semanticDigest(eurUsd));
  });

  test("the documented signature reproduces independently and the public feed answers that request", async () => {
    const { secret, timestamp, rawBodyBytes, expectedSignature } = fixture.signature;
    expect(rawBodyBytes).toBe(0);
    expect(await oracleSignature(secret, `${timestamp}.${fixture.request.rawBody}`)).toBe(expectedSignature);
    expect(await signBillingRequest(secret, timestamp, new Uint8Array())).toBe(expectedSignature);

    // Re-sign the documented shape at the current instant (the fixture vector
    // itself is deliberately stale) and prove the feed accepts it.
    const db = await fixtureDb();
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
    const body = (await live.json()) as {
      version: number;
      sequenceVersion: number;
      supportedCurrencies: string[];
      plans: Array<Record<string, unknown>>;
    };
    expect(body.version).toBe(2);
    expect(body.sequenceVersion).toBe(2);
    expect(body.supportedCurrencies).toEqual(fixture.response.body.supportedCurrencies);
    // Semantic parity: every served plan has exactly the fixture's documented
    // keys, and the unlimited tier publishes no allowance while it says so.
    const documented = Object.keys(fixture.response.body.plans[0]!).sort();
    for (const plan of body.plans) expect(Object.keys(plan).sort()).toEqual(documented);
    const unlimited = body.plans.find((plan) => plan.planId === "scale");
    expect(unlimited).toMatchObject({
      creditsUnlimited: true,
      includedCreditMicros: null,
      appsPerWorkspace: null,
    });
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
    // Both copies project to the same vector under this repository's canonical
    // projection, and this pin is the digest both copies now carry.
    expect(semanticView(sibling)).toEqual(semanticView(fixture as WireFixture));
    expect(semanticDigest(sibling)).toBe(semanticDigest(fixture as WireFixture));
    expect(semanticDigest(sibling)).toBe(readPin(LOCAL_PIN).semanticDigest);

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
    expect(receiptKeys((await started.json()) as Record<string, unknown>)).toEqual([
      "outcome",
      "sequence",
    ]);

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
    expect(await deferred.json()).toEqual({
      outcome: "deferred",
      sequence: 3,
      dueAt: futureStart,
    });

    const duplicate = await signedPost(db, canonicalEvent());
    expect(await duplicate.json()).toEqual({ outcome: "duplicate", sequence: 1 });

    // Slot 2 is free and below the source maximum: an acknowledged no-op that
    // keeps its own position.
    const stale = await signedPost(db, lifecycleEvent("subscription.past_due", 2));
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ outcome: "ignored_stale", sequence: 2 });

    // The same identity with different bytes is the sender's problem only.
    const changed = canonicalEvent({ sequence: 1 });
    (changed.payload as Record<string, unknown>).periodEnd = futureEnd;
    const conflict = await signedPost(db, changed);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ outcome: "conflict" });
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

/**
 * Point the Worker's outbound command client at the local gateway. The signed
 * bytes, headers, method and path are unchanged; only the deployed origin is
 * substituted for the peer's.
 */
function installGatewayForwarder(origin: string): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
    );
    return original(`${origin}${target.pathname}`, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

const PAIRED_TOKEN = crypto.randomUUID();

describe("optional paired gateway proof", () => {
  const privateRoot = process.env.PRIVATE_ROOT ?? "";

  test.skipIf(privateRoot === "")(
    "the real gateway accepts every canonical command and writes no entitlement",
    async () => {
      const peer = await startBillingPeer({
        workspaceId: WORKSPACE,
        token: PAIRED_TOKEN,
        gatewayUrl: "https://gateway.example.com/api/billing/commands",
        sessionSecret: SESSION_SECRET,
      });
      const gateway = await spawnGatewayPeer(privateRoot, WORKSPACE);
      const restore = installGatewayForwarder(gateway.url);
      try {
        const synced = await peerHarness(gateway, "sync-catalog", { origin: peer.url });
        expect(synced).toMatchObject({ applied: 3, failed: 0 });

        const checkout = await peer.fetch(
          await tenantRequest("checkout", { planId: PLAN_ID, intentKey: "intent-wire-checkout" }),
        );
        expect(checkout.status).toBe(200);
        expect(await checkout.json()).toEqual({
          commandId: `${WORKSPACE}:subscription.checkout:intent-wire-checkout`,
          url: "https://checkout.test/public-1",
        });

        const portal = await peer.fetch(await tenantRequest("portal", { intentKey: "intent-wire-portal" }));
        expect(portal.status).toBe(200);
        expect(await portal.json()).toEqual({
          commandId: `${WORKSPACE}:subscription.portal:intent-wire-portal`,
          url: "https://portal.test/1",
        });

        const cancel = await peer.fetch(
          await tenantRequest("cancel", { atPeriodEnd: true, intentKey: "intent-wire-cancel" }),
        );
        expect(cancel.status).toBe(200);
        expect(await cancel.json()).toEqual({
          commandId: `${WORKSPACE}:subscription.cancel:intent-wire-cancel`,
          url: "https://billing.example.test/portal",
        });

        // The gateway's own journal is the evidence that the canonical ids, not
        // a provider vocabulary, crossed the boundary.
        const state = await peerHarness(gateway, "state");
        const journal = (state.commands as Array<{ commandId: string; status: string; response: string }>).map(
          (row) => ({
            commandId: row.commandId,
            status: row.status,
            url: (JSON.parse(row.response) as { url: string }).url,
          }),
        );
        expect(journal).toEqual([
          {
            commandId: `${WORKSPACE}:subscription.cancel:intent-wire-cancel`,
            status: "completed",
            url: "https://billing.example.test/portal",
          },
          {
            commandId: `${WORKSPACE}:subscription.checkout:intent-wire-checkout`,
            status: "completed",
            url: "https://checkout.test/public-1",
          },
          {
            commandId: `${WORKSPACE}:subscription.portal:intent-wire-portal`,
            status: "completed",
            url: "https://portal.test/1",
          },
        ]);

        // A command records intent; only a canonical event changes entitlement.
        const facts = await peer.state();
        expect(facts.events).toEqual([]);
        expect(facts.subscription).toBeNull();
        expect(facts.lots).toEqual([]);
      } finally {
        restore();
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
      try {
        expect(await peerHarness(gateway, "sync-catalog", { origin: peer.url })).toMatchObject({
          applied: 3,
          failed: 0,
        });

        // Gateway sequence 1: the first paid period, reported by the provider.
        expect(
          await peerHarness(gateway, "provider-event", {
            kind: "paid",
            start: nowSec - 40 * 86_400,
            end: nowSec - 10 * 86_400,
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
        expect((await peer.state()).counters).toEqual([{ source: "operator", nextSequence: 2 }]);

        // Gateway sequence 2: a period that has already begun, so it applies.
        expect(
          await peerHarness(gateway, "provider-event", {
            kind: "renewal",
            start: nowSec - 10 * 86_400,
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
        const mappingVersion = (
          gatewayState.mappings as Array<{ planId: string; catalogVersionId: string }>
        ).find((mapping) => mapping.planId === PLAN_ID)!.catalogVersionId;
        // Both fiscal effects persisted exactly once. The first period's lot is
        // spent and expired at the boundary, the new period's lot is whole, and
        // the comp grant is untouched by both.
        expect(final.lots).toEqual([
          {
            source: "subscription",
            grantedMicros: INCLUDED_MICROS,
            remainingMicros: 0,
            expiresAt: final.subscription!.periodStart,
            catalogVersionId: mappingVersion,
          },
          { source: "comp", grantedMicros: 5_000_000, remainingMicros: 5_000_000, expiresAt: null, catalogVersionId: null },
          {
            source: "subscription",
            grantedMicros: INCLUDED_MICROS,
            remainingMicros: INCLUDED_MICROS,
            expiresAt: final.subscription!.periodEnd,
            catalogVersionId: mappingVersion,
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
