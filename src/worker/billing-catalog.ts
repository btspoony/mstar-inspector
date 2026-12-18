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
import { normalizeRfc3339 } from "../contracts/rfc3339";
import {
  applyBillingCatalogSnapshot,
  type BillingCatalogApplyOutcome,
  type BillingCatalogPlanInput,
  type BillingCatalogSnapshotInput,
} from "../store/billing-catalog";
import {
  BILLING_SIGNATURE_HEADER,
  BILLING_TIMESTAMP_HEADER,
  billingGatewaySecret,
  verifyBillingRequest,
} from "./billing-gateway";

/** Body cap for one catalog snapshot; larger deliveries are refused unread. */
export const BILLING_CATALOG_BODY_LIMIT = 256_000;

export type BillingCatalogRouteEnv = {
  DB?: D1Database;
  DEPLOYMENT_MODE?: string;
  BILLING_GATEWAY_SECRET?: string;
};

const NO_STORE = { "cache-control": "no-store" };

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return (
    own.length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const UTC_GENERATED_AT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

/**
 * Accept only a valid UTC ISO-8601 timestamp ending in `Z`. Offsets and
 * calendar roll-overs such as `2026-02-30T00:00:00Z` are refused before the
 * value reaches `normalizeRfc3339`.
 */
function utcGeneratedAt(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = UTC_GENERATED_AT.exec(value);
  if (match === null) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  parsed.setUTCHours(hour, minute, second, 0);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day ||
    parsed.getUTCHours() !== hour ||
    parsed.getUTCMinutes() !== minute ||
    parsed.getUTCSeconds() !== second
  ) {
    return null;
  }
  return normalizeRfc3339(value) ?? null;
}

/** Parse and strictly validate one catalog snapshot; null refuses the payload. */
function parseCatalogSnapshot(rawBody: Uint8Array): BillingCatalogSnapshotInput | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  if (!hasExactKeys(root, ["version", "generatedAt", "plans"])) return null;
  if (root.version !== 1) return null;
  const generatedAt = utcGeneratedAt(root.generatedAt);
  if (generatedAt === null) return null;
  if (!Array.isArray(root.plans) || root.plans.length === 0) return null;

  const seen = new Set<string>();
  const plans: BillingCatalogPlanInput[] = [];
  for (const entry of root.plans) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const plan = entry as Record<string, unknown>;
    if (
      !hasExactKeys(plan, ["planId", "sku", "priceCents", "currency", "billingPeriod", "active"])
    ) {
      return null;
    }
    const { planId, sku, priceCents, currency, billingPeriod, active } = plan;
    if (typeof planId !== "string" || planId.length === 0 || planId.length > 256) return null;
    if (seen.has(planId)) return null;
    seen.add(planId);
    if (typeof sku !== "string" || sku.length === 0 || sku.length > 256) return null;
    if (currency !== "USD") return null;
    if (billingPeriod !== "month" && billingPeriod !== "year" && billingPeriod !== "one_time") {
      return null;
    }
    if (typeof active !== "boolean") return null;
    if (active) {
      if (!isNonNegativeSafeInteger(priceCents)) return null;
    } else if (priceCents !== null && !isNonNegativeSafeInteger(priceCents)) {
      return null;
    }
    if (planId === "free" && (active !== true || priceCents !== 0)) return null;
    plans.push({
      planId,
      sku,
      priceCents: priceCents as number | null,
      currency: "USD",
      billingPeriod,
      active,
    });
  }
  return { version: 1, generatedAt, plans };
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

  const snapshot = parseCatalogSnapshot(rawBody);
  if (snapshot === null) return c.json({ error: "invalid_catalog" }, 400, NO_STORE);

  let outcome: BillingCatalogApplyOutcome;
  try {
    outcome = await applyBillingCatalogSnapshot(db, snapshot, new Date());
  } catch {
    return c.json({ error: "billing_catalog_unavailable" }, 503, NO_STORE);
  }
  switch (outcome.kind) {
    case "applied":
    case "replay":
      return c.json(
        {
          ok: true,
          generatedAt: outcome.generatedAt,
          applied: outcome.applied,
          unchanged: outcome.unchanged,
          ignored: outcome.ignored,
          catalogVersions: outcome.catalogVersions,
        },
        200,
        NO_STORE,
      );
    case "stale":
      return c.json({ error: "stale_catalog" }, 409, NO_STORE);
    case "conflict":
      return c.json({ error: "catalog_conflict" }, 409, NO_STORE);
  }
});
