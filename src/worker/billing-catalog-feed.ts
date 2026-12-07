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

export const billingCatalogFeedApp = new Hono<{ Bindings: BillingCatalogFeedEnv }>();

billingCatalogFeedApp.get("/api/billing/gateway/catalog", async (c) => {
  // Self-hosted has no billing face; refuse before any config, signature or DB work.
  if (c.env.DEPLOYMENT_MODE !== "saas") return c.notFound();

  const config = billingGatewayConfig(c.env);
  if (config === null) return c.json({ error: "billing_gateway_unconfigured" }, 503);
  const db = c.env.DB;
  if (db === undefined) return c.json({ error: "billing_gateway_unconfigured" }, 503);

  // A defined feed request has no body, so this is empty; taking the received
  // bytes keeps the gate honest if a caller ever sends one.
  const rawBody = new Uint8Array(await c.req.arrayBuffer());
  const check = await verifyBillingRequest({
    secret: config.secret,
    timestamp: c.req.header("x-billing-timestamp"),
    signature: c.req.header("x-billing-signature"),
    rawBody,
  });
  if (check !== "ok") return c.json({ error: "invalid_signature" }, 401);

  const now = new Date();
  let plans;
  try {
    plans = await readBillingCatalogFeed(db, now);
  } catch {
    // A configuration or store fault is the operator's to fix; the sender gets
    // no internal detail, and the whole feed fails closed rather than partial.
    return c.json({ error: "billing_catalog_unavailable" }, 503);
  }

  return c.json(
    {
      version: 1,
      generatedAt: now.toISOString(),
      supportedCurrencies: ["USD"],
      plans,
    },
    200,
    { "cache-control": "no-store" },
  );
});
