/**
 * The SaaS-only inbound catalog webhook: `POST /api/billing/catalog`.
 *
 * The deployment-private gateway signs one complete catalog snapshot and
 * delivers it here; Inspector validates the exact signed bytes, then merges
 * the plan terms with its own Inspector-owned entitlements and quota profile
 * as immutable catalog versions. Every answer is no-store, and self-hosted
 * refuses before any configuration, signature or database work.
 */
import { Hono } from "hono";
import type { D1Database } from "@cloudflare/workers-types";
import {
  BillingCatalogRequestSchema,
  billingCatalogResponseBody,
} from "../contracts/billing-wire";
import {
  applyBillingCatalogSnapshot,
  type BillingCatalogApplyOutcome,
  type BillingCatalogSnapshotInput,
} from "../store/billing-catalog";
import {
  BILLING_SIGNATURE_HEADER,
  BILLING_TIMESTAMP_HEADER,
  billingGatewaySecret,
  billingLivemode,
  livemodeAdmitted,
  verifyBillingRequest,
} from "./billing-gateway";

/** Body cap for one catalog snapshot; larger deliveries are refused unread. */
export const BILLING_CATALOG_BODY_LIMIT = 256_000;

export type BillingCatalogRouteEnv = {
  DB?: D1Database;
  DEPLOYMENT_MODE?: string;
  BILLING_GATEWAY_SECRET?: string;
  BILLING_LIVEMODE?: string;
};

const NO_STORE = { "cache-control": "no-store" };

/** Parse and strictly validate one catalog snapshot; null refuses the payload. */
export function parseCatalogRequest(rawBody: Uint8Array): BillingCatalogSnapshotInput | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    return null;
  }
  const result = BillingCatalogRequestSchema.safeParse(parsed);
  return result.success ? result.data : null;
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

export const billingCatalogApp = new Hono<{ Bindings: BillingCatalogRouteEnv }>();

billingCatalogApp.post("/api/billing/catalog", async (c) => {
  // Self-hosted has no billing face; refuse before any config, signature or DB work.
  if (c.env.DEPLOYMENT_MODE !== "saas") return c.body(null, 404, NO_STORE);

  const secret = billingGatewaySecret(c.env);
  if (secret === null) return c.json({ error: "billing_gateway_unconfigured" }, 503, NO_STORE);
  const db = c.env.DB;
  if (db === undefined) return c.json({ error: "billing_gateway_unconfigured" }, 503, NO_STORE);

  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > BILLING_CATALOG_BODY_LIMIT) {
    return c.json({ error: "payload_too_large" }, 413, NO_STORE);
  }
  const rawBody = await readBodyWithinLimit(c.req.raw, BILLING_CATALOG_BODY_LIMIT);
  if (rawBody === null) return c.json({ error: "payload_too_large" }, 413, NO_STORE);

  const check = await verifyBillingRequest({
    secret,
    timestamp: c.req.header(BILLING_TIMESTAMP_HEADER),
    signature: c.req.header(BILLING_SIGNATURE_HEADER),
    rawBody,
  });
  if (check !== "ok") return c.json({ error: "invalid_signature" }, 401, NO_STORE);

  const snapshot = parseCatalogRequest(rawBody);
  if (snapshot === null) return c.json({ error: "invalid_catalog" }, 400, NO_STORE);
  if (!livemodeAdmitted(billingLivemode(c.env), snapshot.livemode)) {
    return c.json({ error: "livemode_mismatch" }, 403, NO_STORE);
  }

  let outcome: BillingCatalogApplyOutcome;
  try {
    outcome = await applyBillingCatalogSnapshot(db, snapshot, new Date());
  } catch {
    return c.json({ error: "billing_catalog_unavailable" }, 503, NO_STORE);
  }
  switch (outcome.kind) {
    case "applied":
    case "replay":
      return c.json(billingCatalogResponseBody(outcome), 200, NO_STORE);
    case "stale":
      return c.json({ error: "stale_catalog" }, 409, NO_STORE);
    case "conflict":
      return c.json({ error: "catalog_conflict" }, 409, NO_STORE);
    case "future_clock":
      return c.json({ error: "catalog_clock_skew" }, 409, NO_STORE);
  }
});
