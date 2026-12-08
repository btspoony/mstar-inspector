/**
 * The SaaS-only public catalog feed: `GET /api/billing/gateway/catalog`.
 *
 * Additive to the canonical event intake: the private gateway reads the
 * sellable plans and their current immutable snapshots so it can synchronize
 * its own provider mapping. The request is a bodyless GET signed over the same
 * `timestamp + "." + raw bytes` input as every canonical delivery, and the
 * answer is never cached; no code here writes catalog state.
 */
import { Hono } from "hono";
import type { D1Database } from "@cloudflare/workers-types";
import { readBillingCatalogFeed } from "../store/billing-catalog";
import { billingGatewayConfig, verifyBillingRequest } from "./billing-gateway";

export type BillingCatalogFeedEnv = {
  DB?: D1Database;
  DEPLOYMENT_MODE?: string;
  BILLING_GATEWAY_URL?: string;
  BILLING_GATEWAY_SECRET?: string;
};

/** Every feed answer, success or refusal, is a no-store response. */
const NO_STORE = { "cache-control": "no-store" };

/**
 * How many body reads can prove a body empty. A stream may emit empty chunks
 * before (or instead of) real bytes, so an empty chunk is not EOF; a body that
 * neither ends nor shows bytes within this bound fails closed instead of being
 * read without limit.
 */
const BODY_PROBE_LIMIT = 16;

/**
 * Whether the request carries body bytes. The feed defines a zero-byte body,
 * and the HMAC input covers neither method nor path, so a captured canonical
 * event body must not be replayable as a GET body: the contract is checked
 * before verification. Only the content length or a bounded number of body
 * chunks is inspected, so an oversized body is never buffered.
 */
async function hasRequestBody(request: Request): Promise<boolean> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > 0) return true;
  if (request.body === null) return false;
  const reader = request.body.getReader();
  try {
    for (let probe = 0; probe < BODY_PROBE_LIMIT; probe++) {
      const chunk = await reader.read();
      if (chunk.done === true) return false;
      if ((chunk.value?.byteLength ?? 0) > 0) return true;
    }
    // Neither ended nor showed bytes: an unprovable body fails closed.
    return true;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export const billingCatalogFeedApp = new Hono<{ Bindings: BillingCatalogFeedEnv }>();

billingCatalogFeedApp.get("/api/billing/gateway/catalog", async (c) => {
  // Self-hosted has no billing face; refuse before any config, signature or DB work.
  if (c.env.DEPLOYMENT_MODE !== "saas") return c.body(null, 404, NO_STORE);

  const config = billingGatewayConfig(c.env);
  if (config === null) return c.json({ error: "billing_gateway_unconfigured" }, 503, NO_STORE);
  const db = c.env.DB;
  if (db === undefined) return c.json({ error: "billing_gateway_unconfigured" }, 503, NO_STORE);

  if (await hasRequestBody(c.req.raw)) {
    return c.json({ error: "invalid_contract" }, 400, NO_STORE);
  }

  const check = await verifyBillingRequest({
    secret: config.secret,
    timestamp: c.req.header("x-billing-timestamp"),
    signature: c.req.header("x-billing-signature"),
    rawBody: new Uint8Array(0),
  });
  if (check !== "ok") return c.json({ error: "invalid_signature" }, 401, NO_STORE);

  const now = new Date();
  let plans;
  try {
    plans = await readBillingCatalogFeed(db, now);
  } catch {
    // A configuration or store fault is the operator's to fix; the sender gets
    // no internal detail, and the whole feed fails closed rather than partial.
    return c.json({ error: "billing_catalog_unavailable" }, 503, NO_STORE);
  }

  return c.json(
    {
      // Version 2 is the source-partitioned sequence contract; `sequenceVersion`
      // lets the gateway prove this deployment orders per (workspace, source)
      // before it admits a snapshot or enables public delivery.
      version: 2,
      sequenceVersion: 2,
      generatedAt: now.toISOString(),
      supportedCurrencies: ["USD"],
      plans,
    },
    200,
    NO_STORE,
  );
});
