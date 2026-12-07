/**
 * The deployment-private payment gateway boundary: ONE generic HMAC scheme and
 * one outbound command client.
 *
 * Nothing here knows a provider, a credential shape or a provider vocabulary.
 * Only the canonical contract (`BillingGatewayCommandPayload`) crosses this
 * boundary, and the signature is computed over the exact bytes received — a
 * verifier that parsed and re-serialized would accept a body the sender never
 * signed.
 */
import { timingSafeEqual } from "../dashboard/session";
import type { BillingGatewayCommandPayload } from "../contracts/billing";

const enc = new TextEncoder();

export const BILLING_TIMESTAMP_HEADER = "x-billing-timestamp";
export const BILLING_SIGNATURE_HEADER = "x-billing-signature";
/** Skew allowance for a signed request, in seconds. */
export const BILLING_TIMESTAMP_WINDOW_SEC = 300;
export const BILLING_GATEWAY_TIMEOUT_MS = 10_000;

/** Lowercase hex SHA-256 output: the only accepted signature spelling. */
export const BILLING_SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;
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

/** The gateway bindings, or null when this deployment has not configured one. */
export type BillingGatewayConfig = { url: string; secret: string };

export type BillingGatewayEnv = {
  BILLING_GATEWAY_URL?: string;
  BILLING_GATEWAY_SECRET?: string;
};

/**
 * Resolve the generic gateway configuration. Plaintext transport and an empty
 * secret are treated as absent: both would sign nothing an operator can trust.
 */
export function billingGatewayConfig(env: BillingGatewayEnv): BillingGatewayConfig | null {
  const url = env.BILLING_GATEWAY_URL;
  const secret = env.BILLING_GATEWAY_SECRET;
  if (!url || !secret || !isHttpsUrl(url)) return null;
  return { url, secret };
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export type BillingGatewayCommandResult =
  | { ok: true; commandId: string; url: string }
  | {
      ok: false;
      commandId: string;
      code: "timeout" | "unavailable" | "invalid_response";
      status?: number;
    };

export type BillingGatewayClient = {
  send(input: {
    workspaceId: string;
    command: BillingGatewayCommandPayload;
    /** Callers that persist command identity before sending mint it here. */
    commandId?: string;
  }): Promise<BillingGatewayCommandResult>;
};

export type BillingGatewayClientOptions = {
  timeoutMs?: number;
  fetch?: typeof fetch;
};

/**
 * One outbound command client. Every send carries a unique `commandId`, a
 * fresh timestamp and the canonical command payload; the answer must echo the
 * command identity and return an https URL, so a stray or truncated response
 * can never be mistaken for a checkout link.
 */
export function createBillingGatewayClient(
  config: BillingGatewayConfig,
  options: BillingGatewayClientOptions = {},
): BillingGatewayClient {
  if (!isHttpsUrl(config.url)) throw new Error("the billing gateway URL must be https");
  const timeoutMs = options.timeoutMs ?? BILLING_GATEWAY_TIMEOUT_MS;
  const send = options.fetch ?? fetch;

  return {
    async send(input) {
      const commandId = input.commandId ?? crypto.randomUUID();
      const body = JSON.stringify({
        commandId,
        workspaceId: input.workspaceId,
        command: input.command,
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = await signBillingRequest(config.secret, timestamp, body);

      let response: Response;
      try {
        response = await send(config.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [BILLING_TIMESTAMP_HEADER]: timestamp,
            [BILLING_SIGNATURE_HEADER]: signature,
          },
          body,
          // The signed command and its headers must reach the configured
          // endpoint only: a redirect would carry both to a new destination
          // the URL check never saw.
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        return {
          ok: false,
          commandId,
          code: name === "TimeoutError" || name === "AbortError" ? "timeout" : "unavailable",
        };
      }

      if (!response.ok) return { ok: false, commandId, code: "unavailable", status: response.status };

      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        return { ok: false, commandId, code: "invalid_response", status: response.status };
      }
      if (typeof parsed !== "object" || parsed === null) {
        return { ok: false, commandId, code: "invalid_response", status: response.status };
      }
      const answer = parsed as { commandId?: unknown; url?: unknown };
      if (
        answer.commandId !== commandId ||
        typeof answer.url !== "string" ||
        !isHttpsUrl(answer.url)
      ) {
        return { ok: false, commandId, code: "invalid_response", status: response.status };
      }
      return { ok: true, commandId, url: answer.url };
    },
  };
}
