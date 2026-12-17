/**
 * The SaaS-only canonical event intake: `POST /api/billing/events`.
 *
 * The route is a transport edge and nothing more. It refuses a self-hosted
 * deployment with a 404 BEFORE any binding, signature or DB work, refuses an
 * unconfigured SaaS deployment with a generic 503, verifies the signature over
 * the EXACT received bytes, and only then parses the canonical envelope. Every
 * consequence — duplicate, conflict, stale, applied — is `applyBillingEvent`'s
 * decision, so the route can never invent a second idempotency rule.
 */
import { Hono, type Context } from "hono";
import type { D1Database } from "@cloudflare/workers-types";
import { applyBillingEvent, type BillingEventOutcome } from "../store/billing-events";
import { writeWorkerLog } from "../observability/workers-log";
import { dispatchBillingAlert } from "./billing-alerts";
import { billingGatewayConfig, verifyBillingRequest } from "./billing-gateway";

/** Body cap for one canonical event; larger deliveries are refused unread. */
export const BILLING_EVENT_BODY_LIMIT = 256_000;

export type BillingEventRouteEnv = {
  DB?: D1Database;
  DEPLOYMENT_MODE?: string;
  BILLING_GATEWAY_URL?: string;
  BILLING_GATEWAY_SECRET?: string;
  ALERT_WEBHOOK_URL?: string;
  OPS_CONSOLE_SIGNAL_URL?: string;
  OPS_CONSOLE_SIGNAL_TOKEN?: string;
  ENVIRONMENT?: string;
};

/** The request's background task seam; absent in tests that call the app directly. */
function backgroundOf(
  c: Context<{ Bindings: BillingEventRouteEnv }>,
): ((promise: Promise<unknown>) => void) | undefined {
  try {
    const ctx = c.executionCtx;
    return (promise) => ctx.waitUntil(promise);
  } catch {
    return undefined;
  }
}

/**
 * Outcome → HTTP status. A duplicate is a 200 (the sender's retry succeeded
 * vacuously), a conflict and a rejection are the sender's problem (409/400),
 * and a stale or deferred event was accepted and recorded, so it is a 200.
 */
function statusOf(outcome: BillingEventOutcome): 200 | 400 | 409 | 500 {
  switch (outcome.kind) {
    case "applied":
    case "duplicate":
    case "deferred":
    case "ignored_stale":
      return 200;
    case "conflict":
      return 409;
    case "rejected":
      return 400;
    case "refused":
      return 500;
  }
}

/** The canonical answer: the outcome kind plus the event's own sequence. */
function bodyOf(outcome: BillingEventOutcome): Record<string, unknown> {
  switch (outcome.kind) {
    case "applied":
      return { outcome: "applied", sequence: outcome.sequence };
    case "deferred":
      return { outcome: "deferred", sequence: outcome.sequence, dueAt: outcome.dueAt };
    case "duplicate":
      // The stored receipt's frozen position, so a sender can tell an exact
      // replay from a reordering without re-reading the inbox.
      return { outcome: "duplicate", sequence: outcome.sequence };
    case "ignored_stale":
      return { outcome: "ignored_stale", sequence: outcome.sequence };
    case "conflict":
      return { outcome: "conflict" };
    case "rejected":
      return { outcome: "rejected", code: outcome.code, field: outcome.field };
    case "refused":
      return { outcome: "refused" };
  }
}

/** The sources the signed intake can prove; anything else is not logged. */
const INTAKE_SOURCES: Record<string, true> = { gateway: true, operator: true, system: true };

/** 128 bits of SHA-256 over the delivery identity: stable, non-reversible. */
async function deliveryCorrelation(source: string, sourceEventId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${source}\u0000${sourceEventId}`),
  );
  return [...new Uint8Array(digest).slice(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The sanitized diagnostic for one refused delivery. Only a closed failure
 * class, the verified source label and an opaque correlation reach the log:
 * never the request body, a payload field, a secret, exception text or the
 * sender's own event id — the canonical contract accepts any nonblank string
 * there, so it can itself carry private metadata. The HTTP answer stays generic.
 */
async function intakeFailure(
  failureClass: "storage_fault" | "store_refused",
  event: unknown,
): Promise<void> {
  const fields: Record<string, unknown> = {
    event: "ops_billing_event_intake_failed",
    failure_class: failureClass,
  };
  if (typeof event === "object" && event !== null) {
    const envelope = event as Record<string, unknown>;
    const source = envelope.source;
    const sourceEventId = envelope.sourceEventId;
    if (typeof source === "string" && INTAKE_SOURCES[source] === true) {
      fields.source = source;
      if (typeof sourceEventId === "string" && sourceEventId !== "") {
        fields.correlation = await deliveryCorrelation(source, sourceEventId);
      }
    }
  }
  writeWorkerLog("warn", fields, "billing event intake refused the delivery");
}

/** Read the body without buffering past the cap; null means "too large". */
async function readBodyWithinLimit(request: Request, limit: number): Promise<Uint8Array | null> {
  const stream = request.body;
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export const billingApp = new Hono<{ Bindings: BillingEventRouteEnv }>();

billingApp.post("/api/billing/events", async (c) => {
  // 1. Self-hosted has no billing face at all: refuse before touching anything.
  if (c.env.DEPLOYMENT_MODE !== "saas") return c.notFound();

  // 2. An unconfigured SaaS deployment names no gateway, so nothing can prove
  //    the sender's identity. The code is generic on purpose.
  const config = billingGatewayConfig(c.env);
  if (config === null) {
    return c.json({ error: "billing_gateway_unconfigured" }, 503);
  }
  const db = c.env.DB;
  if (db === undefined) return c.json({ error: "billing_gateway_unconfigured" }, 503);

  // 3. The body is read and verified as BYTES; parsing happens after "ok".
  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (contentLength > BILLING_EVENT_BODY_LIMIT) return c.text("payload too large", 413);
  const rawBody = await readBodyWithinLimit(c.req.raw, BILLING_EVENT_BODY_LIMIT);
  if (rawBody === null) return c.text("payload too large", 413);

  const check = await verifyBillingRequest({
    secret: config.secret,
    timestamp: c.req.header("x-billing-timestamp"),
    signature: c.req.header("x-billing-signature"),
    rawBody,
  });
  if (check !== "ok") return c.json({ error: "invalid_signature" }, 401);

  let event: unknown;
  try {
    event = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }

  let outcome: BillingEventOutcome;
  try {
    // Signature verification proves the gateway principal; it does not grant
    // the caller a choice of internal source. `system` and `operator` have
    // their own writers and their own authority.
    outcome = await applyBillingEvent(db, { event, allowedSource: "gateway" });
  } catch {
    // A storage fault is retryable by the sender; no internal detail escapes —
    // not even the driver's message, which is unclassified sender-visible text.
    await intakeFailure("storage_fault", event);
    dispatchBillingAlert(c.env, "intake_storage_fault", backgroundOf(c));
    return c.json({ error: "billing_unavailable" }, 500);
  }
  if (outcome.kind === "refused") {
    // The store named a configuration or tenant fault. Its reason can name the
    // workspace, so only the class and the opaque correlation are logged; the
    // HTTP answer stays the generic refusal.
    await intakeFailure("store_refused", event);
    dispatchBillingAlert(c.env, "intake_refused", backgroundOf(c));
  } else if (outcome.kind === "conflict") {
    dispatchBillingAlert(c.env, "intake_conflict", backgroundOf(c));
  }
  return c.json(bodyOf(outcome), statusOf(outcome));
});
