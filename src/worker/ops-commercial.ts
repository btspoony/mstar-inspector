/**
 * The SaaS-only signed Ops commercial control plane.
 *
 * This is a separate trust boundary from the billing Gateway: every active
 * D1-stored key signs the method, pathname, actor and exact body bytes of
 * each state, preview and publish request. Self-hosted deployments refuse
 * before reading the database or any key.
 */
import { Hono, type Context } from "hono";
import type { D1Database } from "@cloudflare/workers-types";
import {
  listQuotaVersions,
  runQuotaPreview,
  runQuotaPublish,
} from "../admin/quota-versions";
import { runTopupPackUpsert } from "../admin/topup-packs";
import { listTopupCatalogVersions, listTopupPacks } from "../store/billing-topup-packs";
import { BYOK_RATE_MAX_BPS } from "../contracts/billing";
import { QUOTA_BASE_MAX, RP_CEILING_MAX, RP_PER_CREDIT_MAX } from "../contracts/rp-limits";
import { timingSafeEqual } from "../dashboard/session";
import { listCoveringCatalogVersions, readBillingCatalogSync } from "../store/billing-catalog";
import { loadActiveOpsControlPlaneSecrets } from "../store/ops-control-plane-keys";
import type { Env } from "./env";

const NO_STORE = { "cache-control": "no-store" };
const OPS_PATH = "/api/ops/commercial/*";
const BODY_LIMIT = 65_536;
const TIMESTAMP_WINDOW_SEC = 300;
const TIMESTAMP_PATTERN = /^\d{1,12}$/;
const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;
const ACTOR_PATTERN = /^[A-Za-z0-9._:@/-]{1,96}$/;
/** Cross-service audit wire value; the boundary guard allowlists this exact contract. */
const OPS_ACTOR_PREFIX = "ops-console";
const enc = new TextEncoder();

const OPS_LIMITS = {
  quotaBaseMax: QUOTA_BASE_MAX,
  rpCeilingMax: RP_CEILING_MAX,
  rpPerCreditMax: RP_PER_CREDIT_MAX,
  byokRateMaxBps: BYOK_RATE_MAX_BPS,
};

type AuthorizedOpsRequest = {
  ok: true;
  db: D1Database;
  actor: string;
  rawBody: Uint8Array<ArrayBuffer>;
};

type OpsAuthorization =
  | AuthorizedOpsRequest
  | { ok: false; response: Response };

async function hmacSha256(secret: string, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

function bytesOfHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

async function signatureMatches(input: {
  secret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  method: string;
  path: string;
  actor: string;
  rawBody: Uint8Array<ArrayBuffer>;
}): Promise<boolean> {
  if (input.timestamp === undefined || input.signature === undefined) return false;
  if (!TIMESTAMP_PATTERN.test(input.timestamp) || !SIGNATURE_PATTERN.test(input.signature)) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - Number(input.timestamp)) > TIMESTAMP_WINDOW_SEC) return false;

  const prefix = enc.encode(
    `${input.timestamp}\n${input.method.toUpperCase()}\n${input.path}\n${input.actor}\n`,
  );
  const payload = new Uint8Array(prefix.length + input.rawBody.length);
  payload.set(prefix, 0);
  payload.set(input.rawBody, prefix.length);
  const expected = await hmacSha256(input.secret, payload);
  return timingSafeEqual(bytesOfHex(input.signature), expected);
}

/** Read the body without buffering past the cap; null means "too large". */
async function readBodyWithinLimit(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  const stream = request.body;
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > BODY_LIMIT) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function signatureMatchesAny(
  secrets: string[],
  input: Omit<Parameters<typeof signatureMatches>[0], "secret">,
): Promise<boolean> {
  let matched = false;
  for (const secret of secrets) {
    if (await signatureMatches({ ...input, secret })) matched = true;
  }
  return matched;
}

async function authorize(c: Context<{ Bindings: Env }>, readBody: boolean): Promise<OpsAuthorization> {
  const db = c.env.DB;
  if (!db) {
    return {
      ok: false,
      response: c.json({ error: "ops_control_plane_unconfigured" }, 503, NO_STORE),
    };
  }
  const keys = await loadActiveOpsControlPlaneSecrets(db, c.env.DASHBOARD_ENCRYPTION_KEY);
  if (keys.kind !== "ok") {
    const error = keys.kind === "unconfigured" ? "ops_control_plane_unconfigured" : "ops_control_plane_unavailable";
    return { ok: false, response: c.json({ error }, 503, NO_STORE) };
  }

  const url = new URL(c.req.url);
  if (url.search !== "") {
    return { ok: false, response: c.json({ error: "ops_query_refused" }, 400, NO_STORE) };
  }

  let rawBody = new Uint8Array(0);
  if (readBody) {
    const contentLength = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > BODY_LIMIT) {
      return { ok: false, response: c.json({ error: "payload_too_large" }, 413, NO_STORE) };
    }
    const body = await readBodyWithinLimit(c.req.raw);
    if (body === null) {
      return { ok: false, response: c.json({ error: "payload_too_large" }, 413, NO_STORE) };
    }
    rawBody = body;
  }

  const actor = c.req.header("x-ops-actor") ?? "";
  const validSignature = await signatureMatchesAny(keys.secrets, {
    timestamp: c.req.header("x-ops-timestamp"),
    signature: c.req.header("x-ops-signature"),
    method: c.req.method,
    path: url.pathname,
    actor,
    rawBody,
  });
  if (!validSignature) {
    return { ok: false, response: c.json({ error: "invalid_signature" }, 401, NO_STORE) };
  }
  if (!ACTOR_PATTERN.test(actor)) {
    return { ok: false, response: c.json({ error: "invalid_actor" }, 400, NO_STORE) };
  }
  return { ok: true, db, actor, rawBody };
}

function parseBody(rawBody: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    return {};
  }
}

export const opsCommercialApp = new Hono<{ Bindings: Env }>();

opsCommercialApp.use(OPS_PATH, async (c, next) => {
  c.header("cache-control", "no-store");
  // Self-hosted has no commercial face; refuse before configuration or store work.
  if (c.env.DEPLOYMENT_MODE !== "saas") return c.body(null, 404, NO_STORE);
  await next();
});

opsCommercialApp.get("/api/ops/commercial/state", async (c) => {
  const auth = await authorize(c, false);
  if (!auth.ok) return auth.response;
  const now = new Date();
  try {
    const [quota, catalog, billingCatalogSync, topupPacks, topupCatalog] = await Promise.all([
      listQuotaVersions(auth.db, now),
      listCoveringCatalogVersions(auth.db, now.toISOString()),
      readBillingCatalogSync(auth.db),
      listTopupPacks(auth.db),
      listTopupCatalogVersions(auth.db),
    ]);
    return c.json(
      { version: 1, ...quota, catalog, billingCatalogSync, topupPacks, topupCatalog, limits: OPS_LIMITS },
      200,
      NO_STORE,
    );
  } catch {
    return c.json({ error: "ops_control_plane_unavailable" }, 503, NO_STORE);
  }
});

opsCommercialApp.post("/api/ops/commercial/preview", async (c) => {
  const auth = await authorize(c, true);
  if (!auth.ok) return auth.response;
  try {
    const outcome = await runQuotaPreview(auth.db, parseBody(auth.rawBody), new Date());
    return outcome.ok
      ? c.json(outcome.value, 200, NO_STORE)
      : c.json({ error: outcome.error }, outcome.status, NO_STORE);
  } catch {
    return c.json({ error: "ops_control_plane_unavailable" }, 503, NO_STORE);
  }
});

opsCommercialApp.post("/api/ops/commercial/publish", async (c) => {
  const auth = await authorize(c, true);
  if (!auth.ok) return auth.response;
  try {
    const outcome = await runQuotaPublish(
      auth.db,
      parseBody(auth.rawBody),
      new Date(),
      `${OPS_ACTOR_PREFIX}:${auth.actor}`,
    );
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status, NO_STORE);
    return c.json({ ok: true, ...outcome.value }, 200, NO_STORE);
  } catch {
    return c.json({ error: "ops_control_plane_unavailable" }, 503, NO_STORE);
  }
});

opsCommercialApp.post("/api/ops/commercial/topup-packs", async (c) => {
  const auth = await authorize(c, true);
  if (!auth.ok) return auth.response;
  try {
    const outcome = await runTopupPackUpsert(
      auth.db,
      parseBody(auth.rawBody),
      `${OPS_ACTOR_PREFIX}:${auth.actor}`,
      new Date().toISOString(),
    );
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status, NO_STORE);
    return c.json({ ok: true, ...outcome.value }, 200, NO_STORE);
  } catch {
    return c.json({ error: "ops_control_plane_unavailable" }, 503, NO_STORE);
  }
});
