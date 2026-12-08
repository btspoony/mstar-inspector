import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import {
  BILLING_SIGNATURE_HEADER,
  BILLING_TIMESTAMP_HEADER,
  BILLING_TIMESTAMP_WINDOW_SEC,
  signBillingRequest,
} from "../../src/worker/billing-gateway";
import { billingCatalogFeedApp } from "../../src/worker/billing-catalog-feed";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SECRET = ["billing", "catalog", "feed", "secret", "32-bytes", "value"].join("-");
const PATH = "/api/billing/gateway/catalog";
const DAY_MS = 24 * 3_600_000;

const ENTRY_KEYS = [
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

function past(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

function future(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString();
}

type SnapshotSeed = {
  planId: string;
  effectiveFrom: string;
  priceCents: number | null;
  includedMembers?: number;
  appsPerWorkspace?: number | null;
  sharedBotAllowed?: boolean;
  includedCreditMicros?: number | null;
  creditsUnlimited?: boolean;
  rpPerCredit?: number;
  byokRateBps?: number;
  createdAt?: string;
};

function insertSnapshot(db: TestD1, seed: SnapshotSeed): string {
  const id = `${seed.planId}:${seed.effectiveFrom}`;
  db.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members,
         apps_per_workspace, shared_bot_allowed, included_credit_micros,
         credits_unlimited, rp_per_credit, byok_rate_bps, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      seed.planId,
      seed.effectiveFrom,
      seed.priceCents,
      seed.includedMembers ?? 5,
      seed.appsPerWorkspace ?? null,
      seed.sharedBotAllowed ? 1 : 0,
      seed.includedCreditMicros === undefined ? 100_000_000 : seed.includedCreditMicros,
      seed.creditsUnlimited ? 1 : 0,
      seed.rpPerCredit ?? 20,
      seed.byokRateBps ?? 500,
      seed.createdAt ?? seed.effectiveFrom,
    );
  return id;
}

/** The migrated database; `proPriced` makes Pro a sellable plan. */
function feedDb(options: { proPriced?: boolean } = {}): TestD1 {
  const database = createMigratedTestD1();
  if (options.proPriced) {
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
  }
  return database;
}

function saasEnv(db: TestD1 | undefined, extra: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: "saas",
    BILLING_GATEWAY_URL: "https://gw.example.com/pay",
    BILLING_GATEWAY_SECRET: SECRET,
    DB: db,
    ...extra,
  } as unknown as Env;
}

type GetOptions = {
  timestamp?: number;
  signature?: string | null;
  omitSignature?: boolean;
  env?: Env;
  body?: string | ReadableStream<Uint8Array>;
  headers?: Record<string, string>;
};

async function signedGet(options: GetOptions = {}): Promise<Response> {
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const signature =
    options.signature === undefined
      ? await signBillingRequest(SECRET, timestamp, new Uint8Array())
      : options.signature;
  const headers: Record<string, string> = { ...options.headers, [BILLING_TIMESTAMP_HEADER]: timestamp };
  if (!options.omitSignature && signature !== null) headers[BILLING_SIGNATURE_HEADER] = signature;
  const init: RequestInit = { headers };
  if (options.body !== undefined) init.body = options.body;
  return worker.fetch(new Request(`https://worker.local${PATH}`, init), options.env!);
}

function countCatalog(db: TestD1): number {
  const row = db.raw.prepare("SELECT COUNT(*) AS n FROM billing_catalog_versions").get() as { n: number };
  return row.n;
}

/** One request body stream, used to split an empty body into empty chunks. */
function bodyStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe("self-hosted and unconfigured deployments", () => {
  test("self-hosted answers 404 before any signature or DB work", async () => {
    let touched = 0;
    const spyDb = {
      prepare: () => {
        touched += 1;
        throw new Error("the billing store must not be read");
      },
      batch: async () => {
        touched += 1;
        throw new Error("the billing store must not be written");
      },
    } as unknown as TestD1;
    const response = await worker.fetch(
      new Request(`https://worker.local${PATH}`),
      saasEnv(spyDb, { DEPLOYMENT_MODE: "self-hosted" }),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(touched).toBe(0);
  });

  test("a missing or unparseable deployment mode is not SaaS", async () => {
    for (const mode of [undefined, "", "SaaS", "prod"]) {
      const response = await signedGet({ env: saasEnv(feedDb(), { DEPLOYMENT_MODE: mode }) });
      expect(response.status, String(mode)).toBe(404);
    }
  });

  test("SaaS without gateway configuration or DB answers the unconfigured 503", async () => {
    const variants: Array<Partial<Env>> = [
      { BILLING_GATEWAY_URL: undefined, BILLING_GATEWAY_SECRET: undefined },
      { BILLING_GATEWAY_SECRET: undefined },
      { BILLING_GATEWAY_URL: "http://gw.example.com/pay" },
      { BILLING_GATEWAY_SECRET: "" },
      { DB: undefined },
    ];
    for (const extra of variants) {
      const response = await signedGet({ env: saasEnv(feedDb(), extra) });
      expect(response.status, JSON.stringify(extra)).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "billing_gateway_unconfigured" });
    }
  });
});

describe("the signature gate", () => {
  test("a correctly signed empty-body GET serves the feed", async () => {
    const database = feedDb();
    insertSnapshot(database, { planId: "free", effectiveFrom: past(1), priceCents: 0 });

    const response = await signedGet({ env: saasEnv(database) });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { plans: Array<{ planId: string }> };
    expect(body.plans.map((plan) => plan.planId)).toEqual(["free"]);
  });

  test("missing, malformed, stale and mismatched signatures are all 401", async () => {
    const database = feedDb();
    insertSnapshot(database, { planId: "free", effectiveFrom: past(1), priceCents: 0 });
    const nowSec = Math.floor(Date.now() / 1000);

    const cases: GetOptions[] = [
      { omitSignature: true },
      { signature: null },
      { signature: "deadbeef" },
      { signature: "A".repeat(64) },
      { signature: "G".repeat(64) },
      { signature: "0".repeat(64) },
      { signature: " ".repeat(1) + "0".repeat(64).slice(1, -1) + " " },
      { timestamp: nowSec + BILLING_TIMESTAMP_WINDOW_SEC + 5 },
      { timestamp: nowSec - BILLING_TIMESTAMP_WINDOW_SEC - 5 },
      { timestamp: 0 },
    ];
    for (const options of cases) {
      const response = await signedGet({ ...options, env: saasEnv(database) });
      expect(response.status, JSON.stringify(options)).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "invalid_signature" });
    }
  });

  test("a timestamp header that is not an integer is malformed", async () => {
    const response = await signedGet({
      env: saasEnv(feedDb()),
      timestamp: 1.5,
    });
    expect(response.status).toBe(401);
  });

  test("the signature covers the empty body, not a body-shaped re-serialization", async () => {
    const database = feedDb();
    insertSnapshot(database, { planId: "free", effectiveFrom: past(1), priceCents: 0 });
    const timestamp = Math.floor(Date.now() / 1000);
    const bodySignature = await signBillingRequest(SECRET, String(timestamp), "{}");
    const response = await signedGet({
      env: saasEnv(database),
      timestamp,
      signature: bodySignature,
    });
    expect(response.status).toBe(401);
  });

  test("surrounding header whitespace is normalized by HTTP, internal whitespace is malformed", async () => {
    const database = feedDb();
    insertSnapshot(database, { planId: "free", effectiveFrom: past(1), priceCents: 0 });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await signBillingRequest(SECRET, String(timestamp), new Uint8Array());

    const padded = await signedGet({
      env: saasEnv(database),
      timestamp,
      signature: `  ${signature}\t`,
    });
    expect(padded.status).toBe(200);

    const spaced = await signedGet({
      env: saasEnv(database),
      timestamp,
      signature: `${signature.slice(0, 63)} ${signature.slice(63)}`,
    });
    expect(spaced.status).toBe(401);
  });
});

describe("the zero-byte body contract", () => {
  test("a GET body is refused as invalid_contract before verification", async () => {
    const database = feedDb();
    insertSnapshot(database, { planId: "free", effectiveFrom: past(1), priceCents: 0 });
    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      version: 1,
      source: "gateway",
      sourceEventId: "evt-replayed",
      sequence: 1,
      type: "subscription.started",
    });
    // HMAC covers neither method nor path, so a signature valid for the
    // canonical event intake must not authenticate this body on a GET.
    const bodySignature = await signBillingRequest(SECRET, String(timestamp), body);

    for (const options of [
      { signature: bodySignature },
      { omitSignature: true },
      { signature: "0".repeat(64) },
    ]) {
      const response = await signedGet({ ...options, env: saasEnv(database), timestamp, body });
      expect(response.status, JSON.stringify(options)).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "invalid_contract" });
    }
  });

  test("a declared non-zero content length is refused without reading the body", async () => {
    const response = await signedGet({
      env: saasEnv(feedDb()),
      headers: { "content-length": "16" },
    });
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "invalid_contract" });
  });

  test("an empty chunk is not EOF: a later body chunk is still refused", async () => {
    const database = feedDb();
    insertSnapshot(database, { planId: "free", effectiveFrom: past(1), priceCents: 0 });
    const timestamp = Math.floor(Date.now() / 1000);
    const body = bodyStream([new Uint8Array(0), new TextEncoder().encode('{"captured":true}')]);

    const response = await signedGet({ env: saasEnv(database), timestamp, body });
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "invalid_contract" });
  });

  test("an empty body split into empty chunks still serves the feed", async () => {
    const database = feedDb();
    insertSnapshot(database, { planId: "free", effectiveFrom: past(1), priceCents: 0 });
    const timestamp = Math.floor(Date.now() / 1000);
    const body = bodyStream([new Uint8Array(0), new Uint8Array(0)]);

    const response = await signedGet({ env: saasEnv(database), timestamp, body });
    expect(response.status).toBe(200);
  });

  test("a body that is not provably empty within the probe bound fails closed", async () => {
    const database = feedDb();
    insertSnapshot(database, { planId: "free", effectiveFrom: past(1), priceCents: 0 });
    const timestamp = Math.floor(Date.now() / 1000);
    const empties = Array.from({ length: 17 }, () => new Uint8Array(0));
    const body = bodyStream([...empties, new TextEncoder().encode("{}")]);

    const response = await signedGet({ env: saasEnv(database), timestamp, body });
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "invalid_contract" });
  });
});

describe("the catalog feed", () => {
  test("serves the additive envelope with a stable USD-only shape", async () => {
    const database = feedDb();
    const effectiveFrom = past(1);
    insertSnapshot(database, {
      planId: "free",
      effectiveFrom,
      priceCents: 0,
      appsPerWorkspace: 0,
      includedMembers: 5,
      includedCreditMicros: 100_000_000,
    });

    const response = await signedGet({ env: saasEnv(database) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      version: number;
      sequenceVersion: number;
      generatedAt: string;
      supportedCurrencies: string[];
      plans: Array<Record<string, unknown>>;
    };

    expect(Object.keys(body).sort()).toEqual([
      "generatedAt",
      "plans",
      "sequenceVersion",
      "supportedCurrencies",
      "version",
    ]);
    expect(body.version).toBe(2);
    // The gateway may only admit this feed once Inspector orders sequences per
    // (workspace, source) stream.
    expect(body.sequenceVersion).toBe(2);
    expect(Number.isNaN(Date.parse(body.generatedAt))).toBe(false);
    expect(Math.abs(Date.parse(body.generatedAt) - Date.now())).toBeLessThan(60_000);
    expect(body.supportedCurrencies).toEqual(["USD"]);

    expect(body.plans).toHaveLength(1);
    const [plan] = body.plans;
    expect(Object.keys(plan!).sort()).toEqual(ENTRY_KEYS);
    expect(plan).toEqual({
      planId: "free",
      name: "Free",
      active: true,
      catalogVersionId: `free:${effectiveFrom}`,
      priceCents: 0,
      currency: "USD",
      effectiveFrom,
      createdAt: effectiveFrom,
      includedMembers: 5,
      appsPerWorkspace: 0,
      sharedBotAllowed: false,
      includedCreditMicros: 100_000_000,
      creditsUnlimited: false,
      rpPerCredit: 20,
      byokRateBps: 500,
    });
  });

  test("omits unpriced and operator-only plans without failing the feed", async () => {
    const database = feedDb();
    // Free is sellable and has a snapshot. Pro is unpriced but carries a
    // historical snapshot; the operator `unlimited` tier has no seat cap.
    insertSnapshot(database, { planId: "free", effectiveFrom: past(1), priceCents: 0 });
    insertSnapshot(database, { planId: "pro", effectiveFrom: past(2), priceCents: 2000 });
    database.raw
      .prepare(
        `INSERT INTO plans (id, name, monthly_price_cents, included_members, created_at)
         VALUES ('enterprise', 'Enterprise', 5000, NULL, ?)`,
      )
      .run(past(1));

    const response = await signedGet({ env: saasEnv(database) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { plans: Array<{ planId: string }> };
    expect(body.plans.map((plan) => plan.planId)).toEqual(["free"]);
  });

  test("selects the newest covering snapshot and ignores future ones", async () => {
    const database = feedDb();
    insertSnapshot(database, { planId: "free", effectiveFrom: past(3), priceCents: 0 });
    const newest = insertSnapshot(database, {
      planId: "free",
      effectiveFrom: past(1),
      priceCents: 1500,
      includedMembers: 8,
    });
    insertSnapshot(database, { planId: "free", effectiveFrom: future(1), priceCents: 9999 });

    const response = await signedGet({ env: saasEnv(database) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      plans: Array<{ catalogVersionId: string; priceCents: number; includedMembers: number }>;
    };
    expect(body.plans).toHaveLength(1);
    expect(body.plans[0]!.catalogVersionId).toBe(newest);
    expect(body.plans[0]!.priceCents).toBe(1500);
    expect(body.plans[0]!.includedMembers).toBe(8);
  });

  test("repeated reads create no catalog version", async () => {
    const database = feedDb();
    insertSnapshot(database, { planId: "free", effectiveFrom: past(1), priceCents: 0 });
    const before = countCatalog(database);

    for (let i = 0; i < 3; i++) {
      expect((await signedGet({ env: saasEnv(database) })).status).toBe(200);
    }

    expect(countCatalog(database)).toBe(before);
    expect(before).toBe(1);
  });

  test("a sellable plan without a covering snapshot refuses the whole feed", async () => {
    const database = feedDb({ proPriced: true });
    insertSnapshot(database, { planId: "free", effectiveFrom: past(1), priceCents: 0 });

    const response = await signedGet({ env: saasEnv(database) });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "billing_catalog_unavailable" });
  });

  test("a sellable plan whose covering snapshot is unpriced refuses the whole feed", async () => {
    const database = feedDb({ proPriced: true });
    insertSnapshot(database, { planId: "free", effectiveFrom: past(1), priceCents: 0 });
    insertSnapshot(database, { planId: "pro", effectiveFrom: past(1), priceCents: null });

    const response = await signedGet({ env: saasEnv(database) });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "billing_catalog_unavailable" });
  });

  test("a store failure answers the generic 503 without internal detail", async () => {
    const marker = "D1_ERROR: no such table: billing_catalog_versions tenant=ws_secret";
    const broken = {
      prepare: () => {
        throw new Error(marker);
      },
      batch: async () => {
        throw new Error(marker);
      },
    } as unknown as TestD1;

    const response = await signedGet({ env: saasEnv(broken) });
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: "billing_catalog_unavailable" });
    expect(text).not.toContain("D1_ERROR");
    expect(text).not.toContain("ws_secret");
  });
});

describe("route mounting", () => {
  test("the feed is mounted on the SaaS app and is not served as a page", async () => {
    const response = await worker.fetch(
      new Request(`https://worker.local${PATH}`),
      saasEnv(feedDb()),
    );
    expect(response.status).toBe(401);
  });

  test("the exported feed app answers its own path and nothing else", async () => {
    const selfHosted = saasEnv(feedDb(), { DEPLOYMENT_MODE: "self-hosted" });
    const mounted = await billingCatalogFeedApp.fetch(
      new Request(`https://worker.local${PATH}`),
      selfHosted,
    );
    expect(mounted.status).toBe(404);
    expect(mounted.headers.get("cache-control")).toBe("no-store");
  });
});
