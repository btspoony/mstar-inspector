import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { D1Database, ExecutionContext, ScheduledController } from "@cloudflare/workers-types";
import "../helpers/cloudflare-workers-mock";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import {
  BILLING_SIGNATURE_HEADER,
  BILLING_TIMESTAMP_HEADER,
  signBillingRequest,
} from "../../src/worker/billing-gateway";
import {
  BILLING_ALERT_TIMEOUT_MS,
  buildBillingAlertEvent,
  emitBillingAlert,
} from "../../src/worker/billing-alerts";
import { BILLING_EVENT_VERSION } from "../../src/contracts/billing";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SECRET = ["billing", "alert", "secret", "32-bytes-long", "value"].join("-");
const CONSOLE_SIGNAL_URL = "https://console.example.invalid/signals";
const CONSOLE_ALERTS_URL = "https://console.example.invalid/alerts";
const WEBHOOK_URL = "https://hooks.example.invalid/alert";
const TOKEN = "mos_test_source_token_value";
const AT = new Date().toISOString();
const PERIOD_END = new Date(Date.now() + 31 * 24 * 3_600_000).toISOString();
const NOOP_CONTROLLER = {} as ScheduledController;
const V2_FIELDS = [
  "schema_version",
  "event_id",
  "episode_id",
  "product",
  "environment",
  "source",
  "error_class",
  "state",
  "occurred_at",
  "sequence",
  "counts",
  "summary",
] as const;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Captured = { url: string; init: RequestInit; body: Record<string, unknown> };

const origFetch = globalThis.fetch;
let calls: Captured[] = [];
let respond: (url: string, init: RequestInit) => Promise<Response> | Response = () =>
  new Response(JSON.stringify({ accepted: true, event_id: crypto.randomUUID() }), {
    status: 202,
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  calls = [];
  respond = () => new Response(JSON.stringify({ accepted: true }), { status: 202 });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === CONSOLE_ALERTS_URL || url === WEBHOOK_URL) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, init: init ?? {}, body: parsed });
      return respond(url, init ?? {});
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = origFetch;
});

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: BILLING_EVENT_VERSION,
    source: "gateway",
    sourceEventId: "evt-alert-1",
    workspaceId: "default",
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

function alertEnv(db: unknown, extra: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: "saas",
    ENVIRONMENT: "staging",
    BILLING_GATEWAY_URL: "https://gw.example.invalid/pay",
    BILLING_GATEWAY_SECRET: SECRET,
    OPS_CONSOLE_SIGNAL_URL: CONSOLE_SIGNAL_URL,
    OPS_CONSOLE_SIGNAL_TOKEN: TOKEN,
    DB: db as D1Database,
    ...extra,
  } as unknown as Env;
}

function db(): TestD1 {
  return createMigratedTestD1();
}

type WaitSeam = {
  ctx: ExecutionContext;
  pending: Promise<unknown>[];
};

function waitSeam(): WaitSeam {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    ctx: {
      waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext,
  };
}

async function signedPost(
  body: string,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await signBillingRequest(SECRET, timestamp, body);
  return worker.fetch(
    new Request("https://worker.local/api/billing/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [BILLING_TIMESTAMP_HEADER]: timestamp,
        [BILLING_SIGNATURE_HEADER]: signature,
      },
      body,
    }),
    env,
    ctx,
  );
}

describe("billing AlertEventV2 contract", () => {
  test("builds an exact v2 active event with closed tokens and opaque UUIDs", () => {
    const at = new Date("2026-12-18T00:00:00.000Z");
    const built = buildBillingAlertEvent("intake_conflict", "production", at);
    expect(Object.keys(built).sort()).toEqual([...V2_FIELDS].sort());
    expect(built.schema_version).toBe("2");
    expect(built.event_id).toMatch(UUID_V4);
    expect(built.episode_id).toMatch(UUID_V4);
    expect(built.product).toBe("inspector");
    expect(built.environment).toBe("production");
    expect(built.source).toBe("review-result");
    expect(built.error_class).toBe("billing-failed");
    expect(built.state).toBe("active");
    expect(built.occurred_at).toBe(at.toISOString());
    expect(built.sequence).toBe(1);
    expect(built.counts).toEqual({ occurrences: 1, failures: 1 });
    expect(built.summary.length).toBeGreaterThan(0);
    // Ops Console v2 contract caps summaries at 300 characters.
    expect(built.summary.length).toBeLessThanOrEqual(300);
    expect(built.summary).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);

    const next = buildBillingAlertEvent("intake_conflict", "production", at);
    expect(next.event_id).not.toBe(built.event_id);
    expect(next.episode_id).not.toBe(built.episode_id);
  });

  test("the timeout is the 3000 ms fail-safe ceiling", () => {
    expect(BILLING_ALERT_TIMEOUT_MS).toBe(3_000);
  });
});

describe("POST /api/billing/events billing-failed alerts", () => {
  test("a 409 conflict emits one active AlertEventV2 to console /alerts and the webhook", async () => {
    const database = db();
    const env = alertEnv(database, { ALERT_WEBHOOK_URL: WEBHOOK_URL });
    const first = JSON.stringify(event());
    expect((await signedPost(first, env)).status).toBe(200);

    const seam = waitSeam();
    const conflict = await signedPost(
      JSON.stringify(
        event({
          payload: {
            subscriptionRef: "sub-1",
            planId: "pro",
            periodStart: AT,
            periodEnd: new Date(Date.parse(PERIOD_END) + 86_400_000).toISOString(),
          },
        }),
      ),
      env,
      seam.ctx,
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ outcome: "conflict" });
    await Promise.all(seam.pending);

    expect(calls).toHaveLength(2);
    const consoleCall = calls.find((call) => call.url === CONSOLE_ALERTS_URL)!;
    expect(consoleCall).toBeDefined();
    expect(consoleCall.init.method).toBe("POST");
    expect(consoleCall.init.redirect).toBe("manual");
    expect(consoleCall.init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(consoleCall.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("content-type")).toBe("application/json");
    expect(consoleCall.body.error_class).toBe("billing-failed");
    expect(consoleCall.body.state).toBe("active");
    expect(consoleCall.body.environment).toBe("staging");
    expect(consoleCall.body.summary).toContain("conflict");

    const webhookCall = calls.find((call) => call.url === WEBHOOK_URL)!;
    expect(webhookCall).toBeDefined();
    expect(new Headers(webhookCall.init.headers).get("authorization")).toBeNull();
    expect(webhookCall.body.event_id).toBe(consoleCall.body.event_id);
  });

  test(
    "a slow alert delivery never blocks the conflict response and is handed to waitUntil",
    async () => {
      const database = db();
      const env = alertEnv(database);
      expect((await signedPost(JSON.stringify(event()), env)).status).toBe(200);

      const gate = Promise.withResolvers<void>();
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === CONSOLE_ALERTS_URL) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          calls.push({ url, init: init ?? {}, body: parsed });
          await gate.promise;
          return new Response(JSON.stringify({ accepted: true }), { status: 202 });
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      const seam = waitSeam();
      const conflict = await signedPost(
        JSON.stringify(
          event({
            payload: {
              subscriptionRef: "sub-1",
              planId: "pro",
              periodStart: AT,
              periodEnd: new Date(Date.parse(PERIOD_END) + 86_400_000).toISOString(),
            },
          }),
        ),
        env,
        seam.ctx,
      );
      expect(conflict.status).toBe(409);
      expect(seam.pending).toHaveLength(1);
      expect(calls).toHaveLength(1);
      gate.resolve();
      await Promise.all(seam.pending);
    },
    1_000,
  );

  test("a 500 store refusal emits an alert and keeps the generic 500 response", async () => {
    const seam = waitSeam();
    const response = await signedPost(
      JSON.stringify(event({ workspaceId: "no-such-workspace" })),
      alertEnv(db()),
      seam.ctx,
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ outcome: "refused" });
    await Promise.all(seam.pending);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(CONSOLE_ALERTS_URL);
    expect(calls[0]!.body.error_class).toBe("billing-failed");
    expect(calls[0]!.body.summary).toContain("refused");
  });

  test("a 500 storage fault emits an alert and keeps the generic 500 response", async () => {
    const broken = {
      prepare: () => {
        throw new Error("D1_ERROR: tenant=ws_secret_holder no such table: billing_events");
      },
      batch: async () => {
        throw new Error("D1_ERROR: tenant=ws_secret_holder no such table: billing_events");
      },
    } as unknown as TestD1;
    const seam = waitSeam();
    const response = await signedPost(JSON.stringify(event()), alertEnv(broken), seam.ctx);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "billing_unavailable" });
    await Promise.all(seam.pending);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.summary).toContain("storage fault");
  });

  test("a failed alert push never changes the conflict response", async () => {
    respond = () => new Response("unavailable", { status: 503 });
    const database = db();
    const env = alertEnv(database);
    expect((await signedPost(JSON.stringify(event()), env)).status).toBe(200);

    const warnings: Array<Record<string, unknown>> = [];
    const originalWarn = console.warn;
    console.warn = (record: unknown) => void warnings.push(record as Record<string, unknown>);
    let conflict: Response;
    const seam = waitSeam();
    try {
      conflict = await signedPost(
        JSON.stringify(
          event({
            payload: {
              subscriptionRef: "sub-1",
              planId: "pro",
              periodStart: AT,
              periodEnd: new Date(Date.parse(PERIOD_END) + 86_400_000).toISOString(),
            },
          }),
        ),
        env,
        seam.ctx,
      );
      await Promise.all(seam.pending);
    } finally {
      console.warn = originalWarn;
    }
    expect(conflict!.status).toBe(409);
    expect(await conflict!.json()).toEqual({ outcome: "conflict" });
    const failed = warnings.filter((line) => line.event === "ops_billing_alert_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.detail).toBe("http 503");
    expect(JSON.stringify(failed)).not.toContain(TOKEN);
    expect(JSON.stringify(failed)).not.toContain(CONSOLE_ALERTS_URL);
  });

  test("a 3xx redirect is not followed, its body is released, and it logs http <status>", async () => {
    let canceled = false;
    let redirect: RequestInit["redirect"];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      redirect = init?.redirect;
      return {
        ok: false,
        status: 302,
        body: {
          cancel: async () => {
            canceled = true;
          },
        },
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const warnings: Array<Record<string, unknown>> = [];
    const originalWarn = console.warn;
    console.warn = (record: unknown) => void warnings.push(record as Record<string, unknown>);
    try {
      await emitBillingAlert(
        {
          DEPLOYMENT_MODE: "saas",
          ENVIRONMENT: "staging",
          OPS_CONSOLE_SIGNAL_URL: CONSOLE_SIGNAL_URL,
          OPS_CONSOLE_SIGNAL_TOKEN: TOKEN,
        },
        "intake_conflict",
      );
    } finally {
      console.warn = originalWarn;
    }
    expect(redirect).toBe("manual");
    expect(canceled).toBe(true);
    const failed = warnings.filter((line) => line.event === "ops_billing_alert_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.detail).toBe("http 302");
  });

  test("a timeout error is logged as timeout and emitBillingAlert still resolves", async () => {
    globalThis.fetch = (async () => {
      const error = new Error("alert request timed out");
      error.name = "TimeoutError";
      throw error;
    }) as unknown as typeof fetch;
    const warnings: Array<Record<string, unknown>> = [];
    const originalWarn = console.warn;
    console.warn = (record: unknown) => void warnings.push(record as Record<string, unknown>);
    try {
      await emitBillingAlert(
        {
          DEPLOYMENT_MODE: "saas",
          ENVIRONMENT: "staging",
          OPS_CONSOLE_SIGNAL_URL: CONSOLE_SIGNAL_URL,
          OPS_CONSOLE_SIGNAL_TOKEN: TOKEN,
        },
        "intake_conflict",
      );
    } finally {
      console.warn = originalWarn;
    }
    const failed = warnings.filter((line) => line.event === "ops_billing_alert_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.detail).toBe("timeout");
  });

  test("a network error in alert delivery is logged redacted and never throws", async () => {
    globalThis.fetch = (async () => {
      throw new Error(`connect failed to ${CONSOLE_SIGNAL_URL} token=${TOKEN}`);
    }) as unknown as typeof fetch;
    const warnings: Array<Record<string, unknown>> = [];
    const originalWarn = console.warn;
    console.warn = (record: unknown) => void warnings.push(record as Record<string, unknown>);
    try {
      await emitBillingAlert(
        {
          DEPLOYMENT_MODE: "saas",
          ENVIRONMENT: "staging",
          OPS_CONSOLE_SIGNAL_URL: CONSOLE_SIGNAL_URL,
          OPS_CONSOLE_SIGNAL_TOKEN: TOKEN,
        },
        "intake_conflict",
      );
    } finally {
      console.warn = originalWarn;
    }
    const failed = warnings.filter((line) => line.event === "ops_billing_alert_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.detail).toBe("network");
    const rendered = JSON.stringify(failed);
    expect(rendered).not.toContain(TOKEN);
    expect(rendered).not.toContain(CONSOLE_SIGNAL_URL);
    expect(rendered).not.toContain("mos_");
  });
});

describe("deferred billing reconciliation failure alert", () => {
  /** A DB whose only failing statement is the deferred-billing scan. */
  function withBillingFault(database: TestD1): TestD1 {
    return new Proxy(database, {
      get(target, prop) {
        if (prop === "prepare") {
          return (query: string) => {
            if (query.includes("billing_deferred_events")) {
              throw new Error(
                "D1_ERROR: tenant=ws_secret_holder select * from billing_deferred_events billing-owner@example.invalid",
              );
            }
            return target.prepare(query);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as TestD1;
  }

  test("a failed due-event scan emits billing-failed and the sibling cron lanes still run", async () => {
    const database = withBillingFault(db());
    const env = alertEnv(database);
    const seam = waitSeam();
    const records: Array<Record<string, unknown>> = [];
    const originalWarn = console.warn;
    console.warn = (record: unknown) => {
      if (record !== null && typeof record === "object") {
        records.push(record as Record<string, unknown>);
      }
    };
    try {
      await worker.scheduled(NOOP_CONTROLLER, env, seam.ctx);
      await Promise.all(seam.pending);
    } finally {
      console.warn = originalWarn;
    }

    const scanFailed = records.filter((line) => line.event === "ops_billing_due_reconcile_failed");
    expect(scanFailed).toHaveLength(1);
    expect(scanFailed[0]!.detail).toBe("due-event scan failed");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(CONSOLE_ALERTS_URL);
    expect(calls[0]!.body.error_class).toBe("billing-failed");
    expect(calls[0]!.body.summary).toContain("deferred billing event reconciliation failed");
    const rendered = `${JSON.stringify(records)}\n${JSON.stringify(calls)}`;
    for (const marker of [
      "D1_ERROR",
      "ws_secret_holder",
      "billing-owner@example.invalid",
      "select *",
      "billing_deferred_events",
    ]) {
      expect(rendered).not.toContain(marker);
    }
  });

  test(
    "a slow alert delivery never blocks the scheduled tick and is handed to waitUntil",
    async () => {
      const env = alertEnv(withBillingFault(db()));
      const gate = Promise.withResolvers<void>();
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === CONSOLE_ALERTS_URL) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          calls.push({ url, init: init ?? {}, body: parsed });
          await gate.promise;
          return new Response("{}", { status: 202 });
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      const seam = waitSeam();
      await worker.scheduled(NOOP_CONTROLLER, env, seam.ctx);
      expect(calls).toHaveLength(1);
      expect(seam.pending.length).toBeGreaterThan(0);
      gate.resolve();
      await Promise.all(seam.pending);
    },
    1_000,
  );
});

describe("fail-closed emission and redaction", () => {
  test("no alert is sent without an environment, for self-hosted, or without both signal credentials", async () => {
    const cases = [
      { DEPLOYMENT_MODE: "saas", OPS_CONSOLE_SIGNAL_URL: CONSOLE_SIGNAL_URL, OPS_CONSOLE_SIGNAL_TOKEN: TOKEN },
      { DEPLOYMENT_MODE: "self-hosted", ENVIRONMENT: "staging", OPS_CONSOLE_SIGNAL_URL: CONSOLE_SIGNAL_URL, OPS_CONSOLE_SIGNAL_TOKEN: TOKEN },
      { DEPLOYMENT_MODE: "saas", ENVIRONMENT: "staging", OPS_CONSOLE_SIGNAL_URL: CONSOLE_SIGNAL_URL },
      { DEPLOYMENT_MODE: "saas", ENVIRONMENT: "staging", OPS_CONSOLE_SIGNAL_TOKEN: TOKEN },
      { DEPLOYMENT_MODE: "saas", ENVIRONMENT: "local", OPS_CONSOLE_SIGNAL_URL: CONSOLE_SIGNAL_URL, OPS_CONSOLE_SIGNAL_TOKEN: TOKEN },
    ];
    for (const env of cases) {
      await emitBillingAlert(env, "intake_conflict");
    }
    expect(calls).toEqual([]);
  });

  test("the generic alert webhook works without the Console signal credential", async () => {
    await emitBillingAlert(
      { DEPLOYMENT_MODE: "saas", ENVIRONMENT: "production", ALERT_WEBHOOK_URL: WEBHOOK_URL },
      "intake_storage_fault",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(WEBHOOK_URL);
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBeNull();
    expect(calls[0]!.body.environment).toBe("production");
    expect(calls[0]!.body.error_class).toBe("billing-failed");
  });

  test("no-sensitive-data canary: tenant fields, payload values, signed headers and driver text stay out", async () => {
    const email = "billing-owner@example.invalid";
    const marker = "canary-secret-marker-9f3a";
    const database = db();
    const env = alertEnv(database);
    expect(
      (
        await signedPost(
          JSON.stringify(
            event({
              sourceEventId: `evt-${marker}`,
              payload: {
                subscriptionRef: `sub-${email}`,
                planId: "pro",
                periodStart: AT,
                periodEnd: PERIOD_END,
              },
            }),
          ),
          env,
        )
      ).status,
    ).toBe(200);

    const logs: string[] = [];
    const originalWarn = console.warn;
    console.warn = (record: unknown) => void logs.push(JSON.stringify(record));
    const seam = waitSeam();
    let conflict: Response;
    try {
      conflict = await signedPost(
        JSON.stringify(
          event({
            sourceEventId: `evt-${marker}`,
            payload: {
              subscriptionRef: `sub-${email}`,
              planId: "pro",
              periodStart: AT,
              periodEnd: new Date(Date.parse(PERIOD_END) + 86_400_000).toISOString(),
            },
          }),
        ),
        env,
        seam.ctx,
      );
      await Promise.all(seam.pending);
    } finally {
      console.warn = originalWarn;
    }
    expect(conflict!.status).toBe(409);
    expect(calls).toHaveLength(1);
    const renderedEvent = JSON.stringify(calls[0]!.body);
    const renderedLogs = logs.join("\n");
    for (const secret of [email, marker, SECRET, TOKEN, "sub-", "evt-", "workspace", "billing_events"]) {
      expect(renderedEvent).not.toContain(secret);
      expect(renderedLogs).not.toContain(secret);
    }
    expect(renderedEvent).not.toContain(BILLING_SIGNATURE_HEADER);
    expect(renderedEvent).not.toContain(BILLING_TIMESTAMP_HEADER);
  });
});
