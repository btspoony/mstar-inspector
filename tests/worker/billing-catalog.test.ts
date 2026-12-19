import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import {
  BILLING_SIGNATURE_HEADER,
  BILLING_TIMESTAMP_HEADER,
  BILLING_TIMESTAMP_WINDOW_SEC,
  signBillingRequest,
} from "../../src/worker/billing-gateway";
import { BillingCatalogResponseSchema } from "../../src/contracts/billing-wire";
import { billingCatalogApp } from "../../src/worker/billing-catalog";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SECRET = ["billing", "catalog", "webhook", "secret", "32-bytes"].join("-");
const PATH = "/api/billing/catalog";
const AT = "2026-12-05T00:00:00.000Z";
const LATER = "2026-12-06T00:00:00.000Z";

type SnapshotPlan = {
  planId: string;
  sku: string;
  priceCents: number | null;
  currency: string;
  billingPeriod: string;
  active: boolean;
};

function snapshot(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    version: 1,
    generatedAt: AT,
    plans: [
      { planId: "free", sku: "free_monthly", priceCents: 0, currency: "USD", billingPeriod: "month", active: true },
      { planId: "pro", sku: "pro_monthly", priceCents: 2000, currency: "USD", billingPeriod: "month", active: true },
      { planId: "unlimited", sku: "operator", priceCents: 5000, currency: "USD", billingPeriod: "month", active: true },
    ],
    ...overrides,
  };
}

function saasEnv(
  db: TestD1 | undefined,
  extra: Partial<Env> & { BILLING_LIVEMODE?: string } = {},
): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: "saas",
    BILLING_GATEWAY_SECRET: SECRET,
    DB: db,
    ...extra,
  } as unknown as Env;
}

async function signedPost(
  body: string,
  options: {
    timestamp?: number;
    signature?: string | null;
    omitSignature?: boolean;
    env?: Env;
    headers?: Record<string, string>;
    rawBody?: string | ReadableStream<Uint8Array>;
  } = {},
): Promise<Response> {
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const signature =
    options.signature === undefined
      ? await signBillingRequest(SECRET, timestamp, body)
      : options.signature;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    [BILLING_TIMESTAMP_HEADER]: timestamp,
    ...options.headers,
  };
  if (!options.omitSignature && signature !== null) headers[BILLING_SIGNATURE_HEADER] = signature;
  return worker.fetch(
    new Request(`https://worker.local${PATH}`, {
      method: "POST",
      headers,
      body: options.rawBody ?? body,
    }),
    options.env!,
  );
}

function countRows(db: TestD1, table: string): number {
  const row = db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return row.n;
}

describe("self-hosted and unconfigured catalog webhook deployments", () => {
  test("self-hosted answers 404 empty before any signature or DB work", async () => {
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
      new Request(`https://worker.local${PATH}`, { method: "POST", body: JSON.stringify(snapshot()) }),
      saasEnv(spyDb, { DEPLOYMENT_MODE: "self-hosted" }),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("");
    expect(touched).toBe(0);
  });

  test("a missing or unparseable deployment mode is not SaaS", async () => {
    for (const mode of [undefined, "", "SaaS", "prod"]) {
      const response = await signedPost(JSON.stringify(snapshot()), {
        env: saasEnv(createMigratedTestD1(), { DEPLOYMENT_MODE: mode }),
      });
      expect(response.status, String(mode)).toBe(404);
    }
  });

  test("SaaS without a secret or DB answers the generic 503", async () => {
    for (const extra of [
      { BILLING_GATEWAY_SECRET: undefined },
      { BILLING_GATEWAY_SECRET: "" },
      { DB: undefined },
    ] as Array<Partial<Env>>) {
      const response = await signedPost(JSON.stringify(snapshot()), {
        env: saasEnv(createMigratedTestD1(), extra),
      });
      expect(response.status, JSON.stringify(extra)).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "billing_gateway_unconfigured" });
    }
  });

  test("the exported app answers self-hosted with 404 and no-store", async () => {
    const response = await billingCatalogApp.fetch(
      new Request(`https://worker.local${PATH}`, { method: "POST", body: "{}" }),
      saasEnv(createMigratedTestD1(), { DEPLOYMENT_MODE: "self-hosted" }),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

describe("the catalog webhook signature gate and limits", () => {
  test("missing, malformed, stale and mismatched signatures are 401", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const cases: Array<Parameters<typeof signedPost>[1]> = [
      { omitSignature: true },
      { signature: null },
      { signature: "deadbeef" },
      { signature: "A".repeat(64) },
      { signature: "G".repeat(64) },
      { signature: "0".repeat(64) },
      { timestamp: nowSec + BILLING_TIMESTAMP_WINDOW_SEC + 5 },
      { timestamp: nowSec - BILLING_TIMESTAMP_WINDOW_SEC - 5 },
    ];
    for (const options of cases) {
      const response = await signedPost(JSON.stringify(snapshot()), {
        ...options,
        env: saasEnv(createMigratedTestD1()),
      });
      expect(response.status, JSON.stringify(options)).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "invalid_signature" });
    }
  });

  test("the signature covers the exact raw bytes", async () => {
    const db = createMigratedTestD1();
    const raw = JSON.stringify(snapshot(), null, 2);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await signBillingRequest(SECRET, timestamp, raw);
    const tampered = raw.replace('"priceCents": 2000', '"priceCents": 2001');
    const response = await signedPost(tampered, {
      timestamp: Number(timestamp),
      signature,
      env: saasEnv(db),
    });
    expect(response.status).toBe(401);
  });

  test("an over-limit declared or streamed body answers 413 payload_too_large", async () => {
    const declared = await signedPost("{}", {
      env: saasEnv(createMigratedTestD1()),
      headers: { "content-length": "300000" },
    });
    expect(declared.status).toBe(413);
    expect(await declared.json()).toEqual({ error: "payload_too_large" });

    const big = new Uint8Array(256_001).fill(0x20);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(big);
        controller.close();
      },
    });
    const streamed = await worker.fetch(
      new Request(`https://worker.local${PATH}`, { method: "POST", body: stream }),
      saasEnv(createMigratedTestD1()),
    );
    expect(streamed.status).toBe(413);
    expect(streamed.headers.get("cache-control")).toBe("no-store");
    expect(await streamed.json()).toEqual({ error: "payload_too_large" });
  });
});

describe("the catalog payload contract", () => {
  const valid = snapshot();
  const cases: Array<[string, unknown]> = [
    ["not an object", []],
    ["extra root key", snapshot({ extra: true })],
    ["missing root key", { version: 1, generatedAt: AT }],
    ["wrong version", snapshot({ version: 2 })],
    ["invalid generatedAt", snapshot({ generatedAt: "2026-12-05" })],
    ["offset generatedAt", snapshot({ generatedAt: "2026-12-05T00:00:00+08:00" })],
    ["zero-offset generatedAt", snapshot({ generatedAt: "2026-12-05T00:00:00+00:00" })],
    ["invalid calendar generatedAt", snapshot({ generatedAt: "2026-02-30T00:00:00Z" })],
    ["non-leap generatedAt", snapshot({ generatedAt: "2025-02-29T00:00:00Z" })],
    ["invalid time generatedAt", snapshot({ generatedAt: "2026-12-05T24:00:00Z" })],
    ["lowercase generatedAt Z", snapshot({ generatedAt: "2026-12-05T00:00:00z" })],
    ["empty plans", snapshot({ plans: [] })],
    ["plan not object", snapshot({ plans: ["pro"] })],
    ["extra plan key", snapshot({ plans: [{ ...(valid.plans as SnapshotPlan[])[1]!, extra: 1 }] })],
    [
      "missing plan key",
      snapshot({ plans: [{ planId: "pro", sku: "pro_monthly", priceCents: 2000, currency: "USD", active: true }] }),
    ],
    [
      "duplicate planId",
      snapshot({
        plans: [
          { planId: "pro", sku: "a", priceCents: 2000, currency: "USD", billingPeriod: "month", active: true },
          { planId: "pro", sku: "b", priceCents: 2000, currency: "USD", billingPeriod: "month", active: true },
        ],
      }),
    ],
    [
      "empty planId",
      snapshot({ plans: [{ planId: "", sku: "a", priceCents: 0, currency: "USD", billingPeriod: "month", active: true }] }),
    ],
    [
      "overlong sku",
      snapshot({
        plans: [
          { planId: "pro", sku: "x".repeat(257), priceCents: 0, currency: "USD", billingPeriod: "month", active: true },
        ],
      }),
    ],
    [
      "non-USD currency",
      snapshot({
        plans: [
          { planId: "pro", sku: "a", priceCents: 0, currency: "EUR", billingPeriod: "month", active: true },
        ],
      }),
    ],
    [
      "invalid billing period",
      snapshot({
        plans: [
          { planId: "pro", sku: "a", priceCents: 0, currency: "USD", billingPeriod: "week", active: true },
        ],
      }),
    ],
    [
      "non-boolean active",
      snapshot({
        plans: [
          { planId: "pro", sku: "a", priceCents: 0, currency: "USD", billingPeriod: "month", active: "yes" },
        ],
      }),
    ],
    [
      "negative active price",
      snapshot({
        plans: [
          { planId: "pro", sku: "a", priceCents: -1, currency: "USD", billingPeriod: "month", active: true },
        ],
      }),
    ],
    [
      "null active price",
      snapshot({
        plans: [
          { planId: "pro", sku: "a", priceCents: null, currency: "USD", billingPeriod: "month", active: true },
        ],
      }),
    ],
    [
      "fractional active price",
      snapshot({
        plans: [
          { planId: "pro", sku: "a", priceCents: 12.5, currency: "USD", billingPeriod: "month", active: true },
        ],
      }),
    ],
    [
      "free must be active at zero",
      snapshot({
        plans: [
          { planId: "free", sku: "free", priceCents: 0, currency: "USD", billingPeriod: "month", active: false },
        ],
      }),
    ],
    [
      "free must be priced zero",
      snapshot({
        plans: [
          { planId: "free", sku: "free", priceCents: 100, currency: "USD", billingPeriod: "month", active: true },
        ],
      }),
    ],
  ];

  test("rejects malformed snapshots as 400 invalid_catalog", async () => {
    // Validation refuses every case before touching the database.
    const db = createMigratedTestD1();
    for (const [label, payload] of cases) {
      const body = JSON.stringify(payload);
      const response = await signedPost(body, { env: saasEnv(db) });
      expect(response.status, label).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "invalid_catalog" });
    }
  });

  test("rejects malformed JSON as 400 invalid_catalog", async () => {
    const response = await signedPost("{not json", { env: saasEnv(createMigratedTestD1()) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_catalog" });
  });

  test("accepts inactive null-priced plans and non-free plans", async () => {
    const db = createMigratedTestD1();
    const payload = snapshot({
      plans: [
        { planId: "pro", sku: "pro_monthly", priceCents: null, currency: "USD", billingPeriod: "month", active: false },
        { planId: "unknown", sku: "x", priceCents: 10, currency: "USD", billingPeriod: "one_time", active: false },
      ],
      generatedAt: AT,
    });
    const response = await signedPost(JSON.stringify(payload), { env: saasEnv(db) });
    expect(response.status).toBe(200);
    const body = BillingCatalogResponseSchema.parse(await response.json());
    expect(body).toEqual({
      ok: true,
      generatedAt: AT,
      applied: 1,
      unchanged: 0,
      ignored: ["unknown"],
      catalogVersions: { pro: `pro:${AT}` },
    });
    const row = db.raw
      .query("SELECT price_cents FROM billing_catalog_versions WHERE id = ?")
      .get(`pro:${AT}`) as { price_cents: number | null };
    expect(row.price_cents).toBeNull();
  });

  test("accepts a whitespace-only sku and ignores an unknown whitespace-only planId", async () => {
    const db = createMigratedTestD1();
    const payload = snapshot({
      plans: [
        { planId: "pro", sku: " ", priceCents: 2000, currency: "USD", billingPeriod: "month", active: true },
        { planId: " ", sku: "x", priceCents: 2000, currency: "USD", billingPeriod: "month", active: true },
      ],
    });
    const response = await signedPost(JSON.stringify(payload), { env: saasEnv(db) });
    expect(response.status).toBe(200);
    const body = BillingCatalogResponseSchema.parse(await response.json());
    expect(body).toEqual({
      ok: true,
      generatedAt: AT,
      applied: 1,
      unchanged: 0,
      ignored: [" "],
      catalogVersions: { pro: `pro:${AT}` },
    });
  });
});

describe("the catalog webhook applies, replays, rejects stale and conflicts", () => {
  test("applies a snapshot, ignores operator-only tiers and freezes plan rows", async () => {
    const db = createMigratedTestD1();
    const response = await signedPost(JSON.stringify(snapshot()), { env: saasEnv(db) });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = BillingCatalogResponseSchema.parse(await response.json());
    expect(body).toEqual({
      ok: true,
      generatedAt: AT,
      applied: 2,
      unchanged: 0,
      ignored: ["unlimited"],
      catalogVersions: { free: `free:${AT}`, pro: `pro:${AT}` },
    });
    expect(countRows(db, "billing_catalog_versions")).toBe(2);
    expect(
      db.raw
        .query("SELECT id FROM billing_catalog_versions ORDER BY id")
        .all(),
    ).toEqual([{ id: `free:${AT}` }, { id: `pro:${AT}` }]);
    expect(
      db.raw.query("SELECT id, generated_at FROM billing_catalog_sync").get(),
    ).toEqual({ id: "catalog", generated_at: AT });
    expect(
      db.raw.query("SELECT monthly_price_cents AS price FROM plans WHERE id = 'pro'").get(),
    ).toEqual({ price: 2000 });
  });

  test("an identical replay is a no-op with the known sellable count unchanged", async () => {
    const db = createMigratedTestD1();
    const body = JSON.stringify(snapshot());
    expect((await signedPost(body, { env: saasEnv(db) })).status).toBe(200);
    const replay = await signedPost(body, { env: saasEnv(db) });
    expect(replay.status).toBe(200);
    const replayBody = BillingCatalogResponseSchema.parse(await replay.json());
    expect(replayBody).toEqual({
      ok: true,
      generatedAt: AT,
      applied: 0,
      unchanged: 2,
      ignored: ["unlimited"],
      catalogVersions: { free: `free:${AT}`, pro: `pro:${AT}` },
    });
    expect(countRows(db, "billing_catalog_versions")).toBe(2);
  });

  test("an unchanged plan answers the covering snapshot id rather than a new version", async () => {
    const db = createMigratedTestD1();
    const proPlan = {
      planId: "pro",
      sku: "pro_monthly",
      priceCents: 2000,
      currency: "USD",
      billingPeriod: "month",
      active: true,
    };
    expect(
      (await signedPost(JSON.stringify(snapshot({ plans: [proPlan] })), { env: saasEnv(db) })).status,
    ).toBe(200);

    const unchanged = await signedPost(
      JSON.stringify(snapshot({ generatedAt: LATER, plans: [proPlan] })),
      { env: saasEnv(db) },
    );
    expect(unchanged.status).toBe(200);
    const unchangedBody = BillingCatalogResponseSchema.parse(await unchanged.json());
    expect(unchangedBody).toEqual({
      ok: true,
      generatedAt: LATER,
      applied: 0,
      unchanged: 1,
      ignored: [],
      catalogVersions: { pro: `pro:${AT}` },
    });
    expect(countRows(db, "billing_catalog_versions")).toBe(1);
  });

  test("a strictly older snapshot is 409 stale_catalog", async () => {
    const db = createMigratedTestD1();
    expect((await signedPost(JSON.stringify(snapshot({ generatedAt: LATER })), { env: saasEnv(db) })).status).toBe(200);
    const stale = await signedPost(JSON.stringify(snapshot({ generatedAt: AT })), { env: saasEnv(db) });
    expect(stale.status).toBe(409);
    expect(stale.headers.get("cache-control")).toBe("no-store");
    expect(await stale.json()).toEqual({ error: "stale_catalog" });
  });

  test("the same generatedAt with a different digest is 409 catalog_conflict", async () => {
    const db = createMigratedTestD1();
    expect((await signedPost(JSON.stringify(snapshot()), { env: saasEnv(db) })).status).toBe(200);
    const changed = snapshot({
      plans: [
        { planId: "pro", sku: "pro_monthly", priceCents: 2100, currency: "USD", billingPeriod: "month", active: true },
      ],
    });
    const conflict = await signedPost(JSON.stringify(changed), { env: saasEnv(db) });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "catalog_conflict" });
    expect(countRows(db, "billing_catalog_versions")).toBe(2);
  });

  test("a store failure answers a generic 503 without internal detail", async () => {
    const marker = "D1_ERROR: no such table: billing_catalog_sync tenant=ws_secret";
    const broken = {
      prepare: () => {
        throw new Error(marker);
      },
      batch: async () => {
        throw new Error(marker);
      },
    } as unknown as TestD1;
    const response = await signedPost(JSON.stringify(snapshot()), { env: saasEnv(broken) });
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: "billing_catalog_unavailable" });
    expect(text).not.toContain("D1_ERROR");
    expect(text).not.toContain("ws_secret");
  });
});

describe("the livemode admission gate and future clock bound", () => {
  const MATRIX: Array<[string, boolean | undefined, boolean]> = [
    ["true", true, true],
    ["true", false, false],
    ["true", undefined, false],
    ["false", true, false],
    ["false", false, true],
    ["false", undefined, true],
  ];

  test("the six env × payload livemode cases admit only the matching deployment shape", async () => {
    for (const [envMode, payload, admitted] of MATRIX) {
      const db = createMigratedTestD1();
      const body = JSON.stringify(snapshot(payload === undefined ? {} : { livemode: payload }));
      const response = await signedPost(body, {
        env: saasEnv(db, { BILLING_LIVEMODE: envMode }),
      });
      const label = `env=${envMode} livemode=${String(payload)}`;
      expect(response.headers.get("cache-control"), label).toBe("no-store");
      if (admitted) {
        expect(response.status, label).toBe(200);
        expect(countRows(db, "billing_catalog_sync"), label).toBe(1);
      } else {
        expect(response.status, label).toBe(403);
        expect(await response.json(), label).toEqual({ error: "livemode_mismatch" });
        expect(countRows(db, "billing_catalog_versions"), label).toBe(0);
        expect(countRows(db, "billing_catalog_sync"), label).toBe(0);
      }
    }
  });

  test("a mismatch answers after signature verification and before any store call", async () => {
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
    const body = JSON.stringify(snapshot({ livemode: true }));

    const unsigned = await signedPost(body, {
      env: saasEnv(spyDb, { BILLING_LIVEMODE: "false" }),
      signature: "0".repeat(64),
    });
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toEqual({ error: "invalid_signature" });

    const mismatch = await signedPost(body, {
      env: saasEnv(spyDb, { BILLING_LIVEMODE: "false" }),
    });
    expect(mismatch.status).toBe(403);
    expect(mismatch.headers.get("cache-control")).toBe("no-store");
    expect(await mismatch.json()).toEqual({ error: "livemode_mismatch" });
    expect(touched).toBe(0);
  });

  test("a non-boolean livemode is an invalid catalog payload", async () => {
    for (const livemode of ["true", 1, null]) {
      const response = await signedPost(JSON.stringify(snapshot({ livemode })), {
        env: saasEnv(createMigratedTestD1(), { BILLING_LIVEMODE: "false" }),
      });
      expect(response.status, JSON.stringify(livemode)).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_catalog" });
    }
  });

  test("a snapshot more than five minutes in the future is 409 catalog_clock_skew without moving the watermark", async () => {
    const db = createMigratedTestD1();
    const generatedAt = new Date(Date.now() + 5 * 60_000 + 60_000).toISOString();
    const response = await signedPost(JSON.stringify(snapshot({ generatedAt })), {
      env: saasEnv(db),
    });
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "catalog_clock_skew" });
    expect(countRows(db, "billing_catalog_versions")).toBe(0);
    expect(countRows(db, "billing_catalog_sync")).toBe(0);
  });

  test("a snapshot four minutes fifty-nine seconds in the future is applied", async () => {
    const db = createMigratedTestD1();
    const generatedAt = new Date(Date.now() + 5 * 60_000 - 1_000).toISOString();
    const response = await signedPost(JSON.stringify(snapshot({ generatedAt })), {
      env: saasEnv(db),
    });
    expect(response.status).toBe(200);
    const body = BillingCatalogResponseSchema.parse(await response.json());
    expect(body).toEqual({
      ok: true,
      generatedAt,
      applied: 2,
      unchanged: 0,
      ignored: ["unlimited"],
      catalogVersions: { free: `free:${generatedAt}`, pro: `pro:${generatedAt}` },
    });
    expect(
      db.raw.query("SELECT generated_at FROM billing_catalog_sync WHERE id = 'catalog'").get(),
    ).toEqual({ generated_at: generatedAt });
  });
});
