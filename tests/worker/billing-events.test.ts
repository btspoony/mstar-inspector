import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import {
  BILLING_SIGNATURE_HEADER,
  BILLING_TIMESTAMP_HEADER,
  BILLING_TIMESTAMP_WINDOW_SEC,
  signBillingRequest,
} from "../../src/worker/billing-gateway";
import { billingApp } from "../../src/worker/billing-events";
import { BILLING_EVENT_VERSION } from "../../src/contracts/billing";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SECRET = ["billing", "route", "secret", "32-bytes-long", "value"].join("-");
// Live clock: the FIRST catalog snapshot may only be derived within five
// minutes of the write clock, so a frozen past `periodStart` would be refused.
const AT = new Date().toISOString();
const PERIOD_END = new Date(Date.now() + 31 * 24 * 3_600_000).toISOString();
const LATER_PERIOD_END = new Date(Date.now() + 62 * 24 * 3_600_000).toISOString();
const WORKSPACE = "default";

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: BILLING_EVENT_VERSION,
    source: "gateway",
    sourceEventId: "evt-1",
    workspaceId: WORKSPACE,
    sequence: 1,
    type: "subscription.started",
    occurredAt: AT,
    effectiveAt: AT,
    payload: {
      subscriptionRef: "sub-1",
      planId: "pro",
      periodStart: AT,
      periodEnd: PERIOD_END,
    },
    ...overrides,
  };
}

function saasEnv(db: TestD1, extra: Partial<Env> = {}): Env {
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

async function signedPost(
  body: string,
  options: {
    timestamp?: number;
    signature?: string | null;
    omitSignature?: boolean;
    env?: Env;
  } = {},
): Promise<Response> {
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const signature =
    options.signature === undefined ? await signBillingRequest(SECRET, timestamp, body) : options.signature;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    [BILLING_TIMESTAMP_HEADER]: timestamp,
  };
  if (!options.omitSignature && signature !== null) headers[BILLING_SIGNATURE_HEADER] = signature;
  return worker.fetch(
    new Request("https://worker.local/api/billing/events", { method: "POST", headers, body }),
    options.env!,
  );
}

function db(): TestD1 {
  return createMigratedTestD1();
}

describe("self-hosted and unconfigured deployments", () => {
  test("self-hosted answers 404 before any DB or signature work", async () => {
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
    const env = saasEnv(spyDb, { DEPLOYMENT_MODE: "self-hosted" });

    // No signature headers at all: a 401 would prove verification ran first.
    const response = await worker.fetch(
      new Request("https://worker.local/api/billing/events", { method: "POST", body: "{}" }),
      env,
    );
    expect(response.status).toBe(404);
    expect(touched).toBe(0);
  });

  test("a missing or unparseable deployment mode is not SaaS", async () => {
    for (const mode of [undefined, "", "SaaS", "prod"]) {
      const response = await signedPost("{}", {
        env: saasEnv(db(), { DEPLOYMENT_MODE: mode }),
      });
      expect(response.status).toBe(404);
    }
  });

  test("SaaS without gateway configuration answers a generic 503", async () => {
    for (const extra of [
      { BILLING_GATEWAY_URL: undefined, BILLING_GATEWAY_SECRET: undefined },
      { BILLING_GATEWAY_SECRET: undefined },
      { BILLING_GATEWAY_URL: "http://gw.example.com/pay" },
      { BILLING_GATEWAY_SECRET: "" },
    ] as Array<Partial<Env>>) {
      const response = await signedPost(JSON.stringify(event()), { env: saasEnv(db(), extra) });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "billing_gateway_unconfigured" });
    }
  });
});

describe("the signature gate", () => {
  test("a correctly signed canonical event is applied", async () => {
    const response = await signedPost(JSON.stringify(event()), { env: saasEnv(db()) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "applied", sequence: 1 });
  });

  test("the signature covers the exact raw bytes, not a re-serialization", async () => {
    const database = db();
    const body = JSON.stringify(event(), null, 2);
    const response = await signedPost(body, { env: saasEnv(database) });
    expect(response.status).toBe(200);

    // Re-serialized bytes no longer carry the same signature.
    const reserialized = JSON.stringify(event());
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await signBillingRequest(SECRET, timestamp, body);
    const tampered = await signedPost(reserialized, { env: saasEnv(db()), timestamp: Number(timestamp), signature });
    expect(tampered.status).toBe(401);
    expect(await tampered.json()).toEqual({ error: "invalid_signature" });
  });

  test("a tampered body, wrong secret, missing header and malformed signature are all 401", async () => {
    const database = db();
    const body = JSON.stringify(event());
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await signBillingRequest(SECRET, String(timestamp), body);

    const cases: Array<Record<string, unknown>> = [
      { signature: "0".repeat(64) },
      { signature: "deadbeef" },
      { signature: "G".repeat(64) },
      { signature: null },
      { omitSignature: true },
    ];
    for (const options of cases) {
      const response = await signedPost(body, { ...options, env: saasEnv(database), timestamp });
      expect(response.status).toBe(401);
    }

    const tampered = await signedPost(body.replace("sub-1", "sub-2"), {
      env: saasEnv(database),
      timestamp,
      signature,
    });
    expect(tampered.status).toBe(401);
  });

  test("a timestamp outside the window is refused", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const skew of [BILLING_TIMESTAMP_WINDOW_SEC + 5, -BILLING_TIMESTAMP_WINDOW_SEC - 5]) {
      const response = await signedPost(JSON.stringify(event()), {
        env: saasEnv(db()),
        timestamp: nowSec + skew,
      });
      expect(response.status).toBe(401);
    }
  });

  test("an unreadable body is refused as invalid", async () => {
    const response = await signedPost("not json", { env: saasEnv(db()) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_body" });
  });
});

describe("only canonical events cross the route", () => {
  test("a signed delivery cannot select an internal source", async () => {
    const database = db();
    for (const source of ["system", "operator"]) {
      const response = await signedPost(
        JSON.stringify(event({ source, sourceEventId: `evt-${source}` })),
        { env: saasEnv(database) },
      );
      expect(response.status, source).toBe(400);
      expect(await response.json()).toEqual({ outcome: "rejected", code: "source", field: "source" });
    }
    // The refusal happened before any inbox or transition write.
    expect(database.raw.prepare("SELECT COUNT(*) AS n FROM billing_events").get()).toEqual({ n: 0 });
    expect(
      database.raw.prepare("SELECT COUNT(*) AS n FROM workspace_subscriptions WHERE subscription_ref IS NOT NULL").get(),
    ).toEqual({ n: 0 });
  });

  test("an unknown version is rejected without writing", async () => {
    const database = db();
    const response = await signedPost(JSON.stringify(event({ version: 3 })), { env: saasEnv(database) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ outcome: "rejected", code: "version", field: "version" });
    expect(database.raw.prepare("SELECT COUNT(*) AS n FROM billing_events").get()).toEqual({ n: 0 });
  });

  test("a previously unseen version-1 delivery is rejected without writing", async () => {
    const database = db();
    const response = await signedPost(JSON.stringify(event({ version: 1 })), { env: saasEnv(database) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ outcome: "rejected", code: "version", field: "version" });
    expect(database.raw.prepare("SELECT COUNT(*) AS n FROM billing_events").get()).toEqual({ n: 0 });
    expect(database.raw.prepare("SELECT COUNT(*) AS n FROM billing_credit_lots").get()).toEqual({ n: 0 });
  });

  test("an unknown type and an unexpected payload field are rejected", async () => {
    const database = db();
    for (const bad of [
      event({ type: "payment.succeeded" }),
      event({ payload: { subscriptionRef: "sub-1", planId: "pro", periodStart: AT, periodEnd: PERIOD_END, unknownPayloadKey: "x" } }),
      event({ extra: "field" }),
    ]) {
      const response = await signedPost(JSON.stringify(bad), { env: saasEnv(database) });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { outcome: string };
      expect(body.outcome).toBe("rejected");
    }
    expect(database.raw.prepare("SELECT COUNT(*) AS n FROM billing_events").get()).toEqual({ n: 0 });
  });
});

describe("replay, conflict and stale semantics match the store", () => {
  test("an identical replay is a duplicate with no second grant", async () => {
    const database = db();
    const body = JSON.stringify(event());
    expect((await signedPost(body, { env: saasEnv(database) })).status).toBe(200);

    const replay = await signedPost(body, { env: saasEnv(database) });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ outcome: "duplicate", sequence: 1 });
    expect(database.raw.prepare("SELECT COUNT(*) AS n FROM billing_credit_lots").get()).toEqual({ n: 1 });
  });

  test("a changed payload under the same source event is a 409 conflict that writes nothing", async () => {
    const database = db();
    await signedPost(JSON.stringify(event()), { env: saasEnv(database) });
    const before = database.raw.prepare("SELECT * FROM workspace_subscriptions").all();

    const conflict = await signedPost(
      JSON.stringify(event({ payload: { subscriptionRef: "sub-1", planId: "pro", periodStart: AT, periodEnd: LATER_PERIOD_END } })),
      { env: saasEnv(database) },
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ outcome: "conflict" });
    expect(database.raw.prepare("SELECT * FROM workspace_subscriptions").all()).toEqual(before);
  });

  test("a lower sequence is a 200 ignored_stale that cannot move state backwards", async () => {
    const database = db();
    await signedPost(
      JSON.stringify(event({ sourceEventId: "evt-new", sequence: 5, payload: { subscriptionRef: "sub-new", planId: "pro", periodStart: AT, periodEnd: PERIOD_END } })),
      { env: saasEnv(database) },
    );
    const stale = await signedPost(
      JSON.stringify(event({ sourceEventId: "evt-old", sequence: 3, payload: { subscriptionRef: "sub-old", planId: "pro", periodStart: AT, periodEnd: PERIOD_END } })),
      { env: saasEnv(database) },
    );
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ outcome: "ignored_stale", sequence: 3 });

    const row = database.raw
      .prepare("SELECT subscription_ref FROM workspace_subscriptions WHERE workspace_id = ?")
      .get(WORKSPACE) as { subscription_ref: string };
    expect(row.subscription_ref).toBe("sub-new");
  });

  test("an unknown workspace is a generic 500 refusal with no tenant detail", async () => {
    const response = await signedPost(JSON.stringify(event({ workspaceId: "no-such-workspace" })), {
      env: saasEnv(db()),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ outcome: "refused" });
  });

  test("a refused delivery emits one sanitized diagnostic and no payload", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const warnings: Array<Record<string, unknown>> = [];
    const original = console.error;
    const originalWarn = console.warn;
    console.error = (record: unknown) => void lines.push(record as Record<string, unknown>);
    console.warn = (record: unknown) => void warnings.push(record as Record<string, unknown>);
    // Unstructured markers that must never reach the log: one in the tenant
    // fields, one in the caller-controlled event id, one in a payload value.
    const email = "billing-owner@example.invalid";
    try {
      const response = await signedPost(
        JSON.stringify(
          event({
            workspaceId: "no-such-workspace",
            sourceEventId: `evt-1-${email}-secret-shape-marker`,
            payload: {
              subscriptionRef: `sub-1-${email}`,
              planId: "pro",
              periodStart: AT,
              periodEnd: PERIOD_END,
            },
          }),
        ),
        { env: saasEnv(db()) },
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ outcome: "refused" });
    } finally {
      console.error = original;
      console.warn = originalWarn;
    }

    const intake = lines.filter((line) => line.event === "ops_billing_event_intake_failed");
    expect(intake).toHaveLength(1);
    expect(warnings.filter((line) => line.event === "ops_billing_event_intake_failed")).toHaveLength(0);
    const [line] = intake;
    expect(line!.failure_class).toBe("store_refused");
    // Only the verified source label and an opaque correlation survive.
    expect(line!.source).toBe("gateway");
    expect(Object.keys(line!).sort()).toEqual(
      ["correlation", "event", "failure_class", "msg", "source"].sort(),
    );
    expect(line!.correlation).toMatch(/^[0-9a-f]{32}$/);
    const rendered = JSON.stringify(line);
    expect(rendered).not.toContain("no-such-workspace");
    expect(rendered).not.toContain(email);
    expect(rendered).not.toContain("secret-shape-marker");
    expect(rendered).not.toContain("sub-1");
    expect(rendered).not.toContain("evt-1");
  });

  test("a conflict emits one sanitized error diagnostic and keeps the 409 answer", async () => {
    const database = db();
    const email = "billing-owner@example.invalid";
    const marker = "secret-shape-marker";
    await signedPost(
      JSON.stringify(
        event({
          sourceEventId: `evt-conflict-${marker}`,
          payload: {
            subscriptionRef: `sub-1-${email}`,
            planId: "pro",
            periodStart: AT,
            periodEnd: PERIOD_END,
          },
        }),
      ),
      { env: saasEnv(database) },
    );

    const errors: Array<Record<string, unknown>> = [];
    const warnings: Array<Record<string, unknown>> = [];
    const originalError = console.error;
    const originalWarn = console.warn;
    console.error = (record: unknown) => void errors.push(record as Record<string, unknown>);
    console.warn = (record: unknown) => void warnings.push(record as Record<string, unknown>);
    let response: Response;
    try {
      response = await signedPost(
        JSON.stringify(
          event({
            sourceEventId: `evt-conflict-${marker}`,
            payload: {
              subscriptionRef: `sub-1-${email}`,
              planId: "pro",
              periodStart: AT,
              periodEnd: LATER_PERIOD_END,
            },
          }),
        ),
        { env: saasEnv(database) },
      );
    } finally {
      console.error = originalError;
      console.warn = originalWarn;
    }

    expect(response!.status).toBe(409);
    expect(await response!.json()).toEqual({ outcome: "conflict" });
    const intake = errors.filter((line) => line.event === "ops_billing_event_intake_failed");
    expect(intake).toHaveLength(1);
    expect(warnings.filter((line) => line.event === "ops_billing_event_intake_failed")).toHaveLength(0);
    const [line] = intake;
    expect(line!.failure_class).toBe("conflict");
    expect(line!.source).toBe("gateway");
    expect(Object.keys(line!).sort()).toEqual(
      ["correlation", "event", "failure_class", "msg", "source"].sort(),
    );
    expect(line!.correlation).toMatch(/^[0-9a-f]{32}$/);
    const rendered = JSON.stringify(line);
    expect(rendered).not.toContain(email);
    expect(rendered).not.toContain(marker);
    expect(rendered).not.toContain("sub-1");
    expect(rendered).not.toContain("evt-conflict");
  });

  test("a storage fault logs the class at error level and with no internal detail", async () => {
    const marker = "D1_ERROR: tenant=ws_secret_holder no such table: billing_events";
    const broken = {
      prepare: () => {
        throw new Error(marker);
      },
      batch: async () => {
        throw new Error(marker);
      },
    } as unknown as TestD1;
    const lines: Array<Record<string, unknown>> = [];
    const warnings: Array<Record<string, unknown>> = [];
    const original = console.error;
    const originalWarn = console.warn;
    console.error = (record: unknown) => void lines.push(record as Record<string, unknown>);
    console.warn = (record: unknown) => void warnings.push(record as Record<string, unknown>);
    let response: Response;
    try {
      response = await signedPost(JSON.stringify(event()), { env: saasEnv(broken) });
    } finally {
      console.error = original;
      console.warn = originalWarn;
    }
    expect(response!.status).toBe(500);
    expect(await response!.json()).toEqual({ error: "billing_unavailable" });
    const intake = lines.filter((entry) => entry.event === "ops_billing_event_intake_failed");
    expect(intake).toHaveLength(1);
    expect(warnings.filter((entry) => entry.event === "ops_billing_event_intake_failed")).toHaveLength(0);
    const [line] = intake;
    expect(line!.failure_class).toBe("storage_fault");
    expect(line!.correlation).toMatch(/^[0-9a-f]{32}$/);
    const rendered = JSON.stringify(line);
    expect(rendered).not.toContain("D1_ERROR");
    expect(rendered).not.toContain("ws_secret_holder");
    expect(rendered).not.toContain("billing_events");
  });
});

describe("route mounting", () => {
  test("the route is mounted on the SaaS app and not served as a page", async () => {
    const response = await worker.fetch(
      new Request("https://worker.local/api/billing/events", { method: "GET" }),
      saasEnv(db()),
    );
    // A GET has no handler: the SPA fallback must not answer it either.
    expect(response.status).toBe(404);
  });

  test("the exported app answers its own path", async () => {
    const response = await billingApp.fetch(
      new Request("https://worker.local/api/billing/events", { method: "POST", body: "{}" }),
      saasEnv(db(), { DEPLOYMENT_MODE: "self-hosted" }),
    );
    expect(response.status).toBe(404);
  });
});
