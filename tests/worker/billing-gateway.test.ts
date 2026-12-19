import { describe, expect, test } from "bun:test";
import {
  billingGatewaySecret,
  billingHandoffConfig,
  billingLivemode,
  livemodeAdmitted,
  signBillingHandoffPayload,
  signBillingRequest,
  verifyBillingRequest,
  BILLING_TIMESTAMP_WINDOW_SEC,
} from "../../src/worker/billing-gateway";

const SECRET = ["billing", "gateway", "test", "secret", "32-bytes"].join("-");
const NOW_MS = Date.parse("2026-12-05T00:00:00.000Z");
const NOW_SEC = Math.floor(NOW_MS / 1000);
const BODY = JSON.stringify({ hello: "world", amountMicros: 5 });

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("billing request signatures", () => {
  test("signs exactly timestamp + '.' + raw body", async () => {
    const signature = await signBillingRequest(SECRET, "1700000000", BODY);
    expect(signature).toBe(await hmacHex(SECRET, `1700000000.${BODY}`));
  });

  test("verifies a correct signature inside the window", async () => {
    const timestamp = String(NOW_SEC);
    const signature = await signBillingRequest(SECRET, timestamp, BODY);
    expect(
      await verifyBillingRequest({ secret: SECRET, timestamp, signature, rawBody: BODY, nowMs: NOW_MS }),
    ).toBe("ok");
  });

  test("a body that differs from the signed bytes fails", async () => {
    const timestamp = String(NOW_SEC);
    const signature = await signBillingRequest(SECRET, timestamp, BODY);
    // Re-serializing with different whitespace is exactly the bug this guards.
    const reserialized = JSON.stringify(JSON.parse(BODY), null, 2);
    expect(
      await verifyBillingRequest({
        secret: SECRET,
        timestamp,
        signature,
        rawBody: reserialized,
        nowMs: NOW_MS,
      }),
    ).toBe("mismatch");
  });

  test("a different secret fails", async () => {
    const timestamp = String(NOW_SEC);
    const signature = await signBillingRequest(`${SECRET}-other`, timestamp, BODY);
    expect(
      await verifyBillingRequest({ secret: SECRET, timestamp, signature, rawBody: BODY, nowMs: NOW_MS }),
    ).toBe("mismatch");
  });

  test("refuses a timestamp outside the window in both directions", async () => {
    const old = String(NOW_SEC - BILLING_TIMESTAMP_WINDOW_SEC - 1);
    const future = String(NOW_SEC + BILLING_TIMESTAMP_WINDOW_SEC + 1);
    for (const timestamp of [old, future]) {
      const signature = await signBillingRequest(SECRET, timestamp, BODY);
      expect(
        await verifyBillingRequest({ secret: SECRET, timestamp, signature, rawBody: BODY, nowMs: NOW_MS }),
      ).toBe("stale");
    }
  });

  test("missing headers and malformed signatures are refused before any HMAC", async () => {
    const timestamp = String(NOW_SEC);
    expect(await verifyBillingRequest({ secret: SECRET, timestamp, signature: null, rawBody: BODY })).toBe(
      "missing",
    );
    expect(await verifyBillingRequest({ secret: SECRET, timestamp: null, signature: "a".repeat(64), rawBody: BODY })).toBe(
      "missing",
    );
    for (const signature of ["not-hex", "A".repeat(64), "a".repeat(63), ""]) {
      expect(
        await verifyBillingRequest({ secret: SECRET, timestamp, signature, rawBody: BODY, nowMs: NOW_MS }),
      ).toBe("malformed");
    }
    expect(
      await verifyBillingRequest({ secret: SECRET, timestamp: "12x", signature: "a".repeat(64), rawBody: BODY }),
    ).toBe("malformed");
  });

  test("the signature is hex HMAC-SHA256 of the raw bytes, not of a decoded string", async () => {
    const timestamp = String(NOW_SEC);
    const bytes = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);
    const signature = await signBillingRequest(SECRET, timestamp, bytes);
    expect(
      await verifyBillingRequest({ secret: SECRET, timestamp, signature, rawBody: bytes, nowMs: NOW_MS }),
    ).toBe("ok");
  });
});

describe("billing handoff configuration and payload signatures", () => {
  test("the shared secret is present only when non-empty", () => {
    expect(billingGatewaySecret({})).toBeNull();
    expect(billingGatewaySecret({ BILLING_GATEWAY_SECRET: "" })).toBeNull();
    expect(billingGatewaySecret({ BILLING_GATEWAY_SECRET: SECRET })).toBe(SECRET);
  });

  test("requires an absolute https handoff URL and a secret", () => {
    expect(billingHandoffConfig({})).toBeNull();
    expect(billingHandoffConfig({ BILLING_HANDOFF_URL: "https://gw.example.com/pay" })).toBeNull();
    expect(billingHandoffConfig({ BILLING_GATEWAY_SECRET: SECRET })).toBeNull();
    expect(
      billingHandoffConfig({ BILLING_HANDOFF_URL: "http://gw.example.com/pay", BILLING_GATEWAY_SECRET: SECRET }),
    ).toBeNull();
    expect(
      billingHandoffConfig({ BILLING_HANDOFF_URL: "/api/billing/handoff", BILLING_GATEWAY_SECRET: SECRET }),
    ).toBeNull();
    expect(
      billingHandoffConfig({ BILLING_HANDOFF_URL: "not a url", BILLING_GATEWAY_SECRET: SECRET }),
    ).toBeNull();
    expect(
      billingHandoffConfig({ BILLING_HANDOFF_URL: "https://gw.example.com/pay", BILLING_GATEWAY_SECRET: SECRET }),
    ).toEqual({ handoffUrl: "https://gw.example.com/pay", secret: SECRET });
  });

  test("signs the UTF-8 payload directly without a timestamp prefix", async () => {
    const payload = "eyJ2ZXJzaW9uIjoxLCJraW5kIjoic3Vic2NyaXB0aW9uLnBvcnRhbCJ9";
    const signature = await signBillingHandoffPayload(SECRET, payload);
    expect(signature).toBe(await hmacHex(SECRET, payload));
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    expect(signature).not.toBe(await hmacHex(SECRET, `1700000000.${payload}`));
  });
});

describe("billing livemode admission", () => {
  test("only the literal true opts the deployment into live mode", () => {
    expect(billingLivemode({ BILLING_LIVEMODE: "true" })).toBe(true);
    for (const value of [undefined, "", "false", "TRUE", "1", " true"]) {
      expect(billingLivemode({ BILLING_LIVEMODE: value }), String(value)).toBe(false);
    }
  });

  test("the six env × payload cases fail closed", () => {
    const cases: Array<[boolean, boolean | undefined, boolean]> = [
      [true, true, true],
      [true, false, false],
      [true, undefined, false],
      [false, true, false],
      [false, false, true],
      [false, undefined, true],
    ];
    for (const [expected, actual, admitted] of cases) {
      expect(livemodeAdmitted(expected, actual), `${expected}/${String(actual)}`).toBe(admitted);
    }
  });
});
