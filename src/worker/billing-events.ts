import { Hono } from "hono";
import type { D1Database } from "@cloudflare/workers-types";
import { bodyOf, statusOf } from "../contracts/billing-wire";
import { applyBillingEvent, type BillingEventOutcome } from "../store/billing-events";
import { writeWorkerLog } from "../observability/workers-log";
import {
  billingGatewaySecret,
  billingLivemode,
  livemodeAdmitted,
  verifyBillingRequest,
} from "./billing-gateway";

/** Body cap for one canonical event; larger deliveries are refused unread. */
export const BILLING_EVENT_BODY_LIMIT = 256_000;

type BillingEventRouteEnv = {
  DB?: D1Database;
  DEPLOYMENT_MODE?: string;
  BILLING_GATEWAY_SECRET?: string;
  BILLING_LIVEMODE?: string;
};

const INTAKE_SOURCES: Record<string, true> = { gateway: true, operator: true, system: true };

async function deliveryCorrelation(source: string, sourceEventId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${source}\u0000${sourceEventId}`),
  );
  return [...new Uint8Array(digest).slice(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function intakeFailure(
  failureClass: "storage_fault" | "store_refused" | "conflict",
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
  writeWorkerLog("error", fields, "billing event intake failed");
}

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
  if (c.env.DEPLOYMENT_MODE !== "saas") return c.notFound();

  const secret = billingGatewaySecret(c.env);
  if (secret === null) {
    return c.json({ error: "billing_gateway_unconfigured" }, 503);
  }
  const db = c.env.DB;
  if (db === undefined) return c.json({ error: "billing_gateway_unconfigured" }, 503);

  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (contentLength > BILLING_EVENT_BODY_LIMIT) return c.text("payload too large", 413);
  const rawBody = await readBodyWithinLimit(c.req.raw, BILLING_EVENT_BODY_LIMIT);
  if (rawBody === null) return c.text("payload too large", 413);

  const check = await verifyBillingRequest({
    secret,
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

  const livemode =
    typeof event === "object" && event !== null && "livemode" in event
      ? event.livemode
      : undefined;
  if (
    (livemode !== undefined && typeof livemode !== "boolean") ||
    !livemodeAdmitted(billingLivemode(c.env), typeof livemode === "boolean" ? livemode : undefined)
  ) {
    return c.json({ error: "livemode_mismatch" }, 403);
  }

  let outcome: BillingEventOutcome;
  try {
    outcome = await applyBillingEvent(db, { event, allowedSource: "gateway" });
  } catch {
    await intakeFailure("storage_fault", event);
    return c.json({ error: "billing_unavailable" }, 500);
  }
  if (outcome.kind === "refused") {
    await intakeFailure("store_refused", event);
  } else if (outcome.kind === "conflict") {
    await intakeFailure("conflict", event);
  }
  return c.json(bodyOf(outcome), statusOf(outcome));
});
