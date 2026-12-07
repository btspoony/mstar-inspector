import { describe, expect, test } from "bun:test";
import {
  BILLING_SIGNATURE_HEADER,
  BILLING_TIMESTAMP_HEADER,
  BILLING_TIMESTAMP_WINDOW_SEC,
  billingGatewayConfig,
  createBillingGatewayClient,
  signBillingRequest,
  verifyBillingRequest,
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

describe("billing gateway configuration", () => {
  test("requires an https URL and a secret", () => {
    expect(billingGatewayConfig({})).toBeNull();
    expect(billingGatewayConfig({ BILLING_GATEWAY_URL: "https://gw.example.com/pay" })).toBeNull();
    expect(billingGatewayConfig({ BILLING_GATEWAY_SECRET: SECRET })).toBeNull();
    expect(
      billingGatewayConfig({ BILLING_GATEWAY_URL: "http://gw.example.com/pay", BILLING_GATEWAY_SECRET: SECRET }),
    ).toBeNull();
    expect(
      billingGatewayConfig({ BILLING_GATEWAY_URL: "not a url", BILLING_GATEWAY_SECRET: SECRET }),
    ).toBeNull();
    expect(
      billingGatewayConfig({ BILLING_GATEWAY_URL: "https://gw.example.com/pay", BILLING_GATEWAY_SECRET: SECRET }),
    ).toEqual({ url: "https://gw.example.com/pay", secret: SECRET });
  });
});

describe("the outbound gateway client", () => {
  function clientWith(fetchImpl: typeof fetch, options: { timeoutMs?: number } = {}) {
    return createBillingGatewayClient(
      { url: "https://gw.example.com/pay", secret: SECRET },
      { fetch: fetchImpl, ...options },
    );
  }

  const COMMAND = { kind: "subscription.checkout" as const, planId: "pro", catalogVersionId: "cat-1" };

  test("sends a signed request with a unique command id and accepts a matching answer", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      const body = JSON.parse(String(init.body)) as { commandId: string };
      return Response.json({ commandId: body.commandId, url: "https://gw.example.com/checkout/abc" });
    }) as unknown as typeof fetch;

    const result = await clientWith(fetchImpl).send({ workspaceId: "default", command: COMMAND });
    expect(result).toEqual({
      ok: true,
      commandId: expect.any(String),
      url: "https://gw.example.com/checkout/abc",
    });
    expect(seen).toHaveLength(1);
    const headers = seen[0]!.init.headers as Record<string, string>;
    expect(headers[BILLING_TIMESTAMP_HEADER]).toBeDefined();
    expect(headers[BILLING_SIGNATURE_HEADER]).toMatch(/^[0-9a-f]{64}$/);
    const body = JSON.parse(String(seen[0]!.init.body)) as Record<string, unknown>;
    expect(body.workspaceId).toBe("default");
    expect(body.command).toEqual(COMMAND);
  });

  test("every send mints a different command id unless the caller supplies one", async () => {
    const ids: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { commandId: string };
      ids.push(body.commandId);
      return Response.json({ commandId: body.commandId, url: "https://gw.example.com/x" });
    }) as unknown as typeof fetch;
    const client = clientWith(fetchImpl);

    await client.send({ workspaceId: "default", command: COMMAND });
    await client.send({ workspaceId: "default", command: COMMAND });
    await client.send({ workspaceId: "default", command: COMMAND, commandId: "cmd-fixed" });

    expect(new Set(ids).size).toBe(3);
    expect(ids[2]).toBe("cmd-fixed");
  });

  test("a mismatched, non-https or malformed answer is an invalid response", async () => {
    // Each answer is built from the request's own command id where it can be.
    const answers: Array<(commandId: string) => string> = [
      () => JSON.stringify({ commandId: "someone-else", url: "https://gw.example.com/x" }),
      (id) => JSON.stringify({ commandId: id }),
      (id) => JSON.stringify({ commandId: id, url: "http://gw.example.com/x" }),
      () => "not json",
      () => "null",
    ];
    for (const answer of answers) {
      const fetchImpl = (async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { commandId: string };
        return new Response(answer(body.commandId), { status: 200 });
      }) as unknown as typeof fetch;
      const result = await clientWith(fetchImpl).send({ workspaceId: "default", command: COMMAND });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("invalid_response");
    }
  });

  test("an error status is unavailable with its status, and a timeout is a timeout", async () => {
    const failing = (async () => new Response("nope", { status: 502 })) as unknown as typeof fetch;
    const refused = await clientWith(failing).send({ workspaceId: "default", command: COMMAND });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.code).toBe("unavailable");
      expect(refused.status).toBe(502);
    }

    const hanging = (async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    }) as unknown as typeof fetch;
    const timedOut = await clientWith(hanging).send({ workspaceId: "default", command: COMMAND });
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.code).toBe("timeout");
  });

  test("a signed request never follows a redirect", async () => {
    let seen: RequestInit | undefined;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      seen = init;
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/x" } });
    }) as unknown as typeof fetch;

    const result = await clientWith(fetchImpl).send({ workspaceId: "default", command: COMMAND });

    // The signed body and headers may only reach the configured endpoint.
    expect(seen?.redirect).toBe("manual");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unavailable");
      expect(result.status).toBe(302);
    }
  });

  test("a non-https endpoint is refused at construction", () => {
    expect(() =>
      createBillingGatewayClient({ url: "http://gw.example.com/pay", secret: SECRET }),
    ).toThrow();
  });
});
