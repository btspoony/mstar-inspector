/**
 * The deployment-private payment gateway boundary: ONE generic HMAC scheme for
 * signed inbound webhooks and browser handoff payloads.
 *
 * Nothing here knows a provider, a credential shape or a provider vocabulary.
 * Signatures are computed over the exact bytes received — a verifier that
 * parsed and re-serialized would accept a body the sender never signed.
 */
import { base64urlEncode, timingSafeEqual } from "../dashboard/session";
import { BILLING_SIGNATURE_PATTERN, type BillingHandoffPayload } from "../contracts/billing-wire";

const enc = new TextEncoder();

export const BILLING_TIMESTAMP_HEADER = "x-billing-timestamp";
export const BILLING_SIGNATURE_HEADER = "x-billing-signature";
/** Skew allowance for a signed request, in seconds. */
export const BILLING_TIMESTAMP_WINDOW_SEC = 300;

const TIMESTAMP_PATTERN = /^\d{1,12}$/;

async function hmacSha256(secret: string, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

/** `timestamp + "." + rawBody`, with the body's bytes appended untouched. */
function signedPayload(timestamp: string, rawBody: Uint8Array | string): Uint8Array<ArrayBuffer> {
  const prefix = enc.encode(`${timestamp}.`);
  const body = typeof rawBody === "string" ? enc.encode(rawBody) : rawBody;
  const payload = new Uint8Array(new ArrayBuffer(prefix.length + body.length));
  payload.set(prefix, 0);
  payload.set(body, prefix.length);
  return payload;
}

function hexOf(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

function bytesOfHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** The signature of one request: hex HMAC-SHA256 over `timestamp.rawBody`. */
export async function signBillingRequest(
  secret: string,
  timestamp: string,
  rawBody: Uint8Array | string,
): Promise<string> {
  return hexOf(await hmacSha256(secret, signedPayload(timestamp, rawBody)));
}

/**
 * Why a signed request was refused. The distinctions exist for the route's
 * response mapping and for tests; none of them ever names a secret value.
 */
export type BillingSignatureCheck = "ok" | "missing" | "malformed" | "stale" | "mismatch";

/**
 * Verify one inbound request. The body is hashed as given, so the caller must
 * pass the bytes it received and parse them only after `"ok"`.
 */
export async function verifyBillingRequest(input: {
  secret: string;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  rawBody: Uint8Array | string;
  nowMs?: number;
  windowSec?: number;
}): Promise<BillingSignatureCheck> {
  const timestamp = input.timestamp ?? null;
  const signature = input.signature ?? null;
  if (timestamp === null || signature === null) return "missing";
  if (!TIMESTAMP_PATTERN.test(timestamp) || !BILLING_SIGNATURE_PATTERN.test(signature)) {
    return "malformed";
  }
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const windowSec = input.windowSec ?? BILLING_TIMESTAMP_WINDOW_SEC;
  // A future timestamp is refused on the same bound: a skewed clock must not
  // extend the window, and both directions are one comparison.
  if (Math.abs(nowSec - Number(timestamp)) > windowSec) return "stale";
  const expected = await hmacSha256(input.secret, signedPayload(timestamp, input.rawBody));
  return timingSafeEqual(bytesOfHex(signature), expected) ? "ok" : "mismatch";
}

/** The browser handoff bindings, or null when this deployment has no HTTPS target or secret. */
export type BillingHandoffConfig = { handoffUrl: string; secret: string };

export type BillingHandoffEnv = {
  BILLING_HANDOFF_URL?: string;
  BILLING_GATEWAY_SECRET?: string;
};

export function billingGatewaySecret(env: { BILLING_GATEWAY_SECRET?: string }): string | null {
  const secret = env.BILLING_GATEWAY_SECRET;
  return secret ? secret : null;
}

/** True only when this deployment opts in to live payments; every other value is test mode. */
export function billingLivemode(env: { BILLING_LIVEMODE?: string }): boolean {
  return env.BILLING_LIVEMODE === "true";
}

/**
 * Fail closed: a live deployment admits only a live payload, and a test
 * deployment admits an explicit false or an absent flag but never a live one.
 */
export function livemodeAdmitted(expected: boolean, actual: boolean | undefined): boolean {
  return expected ? actual === true : actual === undefined || actual === false;
}

/**
 * Resolve the browser handoff configuration. A relative or plaintext URL and
 * an empty secret are treated as absent: neither can sign a payable handoff.
 */
export function billingHandoffConfig(env: BillingHandoffEnv): BillingHandoffConfig | null {
  const handoffUrl = env.BILLING_HANDOFF_URL;
  const secret = billingGatewaySecret(env);
  if (!handoffUrl || secret === null || !isHttpsUrl(handoffUrl)) return null;
  return { handoffUrl, secret };
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** Hex HMAC-SHA256 over the UTF-8 payload string, signed without a timestamp prefix. */
export async function signBillingHandoffPayload(secret: string, payload: string): Promise<string> {
  return hexOf(await hmacSha256(secret, enc.encode(payload)));
}

/** One handoff payload as the unpadded base64url UTF-8 JSON the browser posts back. */
export function encodeBillingHandoffPayload(payload: BillingHandoffPayload): string {
  return base64urlEncode(enc.encode(JSON.stringify(payload)));
}
