import { describe, expect, test } from "bun:test";
import fixture from "../fixtures/billing-wire/request-response.json";
import { signBillingHandoffPayload, signBillingRequest } from "../../src/worker/billing-gateway";

const enc = new TextEncoder();

/**
 * The wire oracle: HMAC-SHA256 over `timestamp + "." + raw body bytes`, rendered
 * as lowercase bare hex. Written against WebCrypto directly so it shares no
 * code with the production signer.
 */
async function oracleSignature(secret: string, signedInput: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(signedInput)));
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function signedInput(timestamp: string, rawBody: string): string {
  return `${timestamp}.${rawBody}`;
}

describe("the shared billing wire fixture", () => {
  test("the synthetic secret and catalog raw body reproduce the expected signature independently", async () => {
    const { secret, timestamp, rawBodyBytes, expectedSignature } = fixture.signature;
    expect(rawBodyBytes).toBe(enc.encode(fixture.catalogRequest.rawBody).length);

    const input = signedInput(timestamp, fixture.catalogRequest.rawBody);
    expect(await oracleSignature(secret, input)).toBe(expectedSignature);
    expect(fixture.catalogRequest.headers["x-billing-signature"]).toBe(expectedSignature);
    expect(fixture.catalogRequest.headers["x-billing-timestamp"]).toBe(timestamp);
    expect(fixture.catalogRequest.headers["content-type"]).toBe("application/json");
  });

  test("the production signer agrees with the oracle for the catalog body", async () => {
    const { secret, timestamp, expectedSignature } = fixture.signature;
    expect(await signBillingRequest(secret, timestamp, fixture.catalogRequest.rawBody)).toBe(
      expectedSignature,
    );
  });

  test("the body bytes are covered, so a changed body signs differently", async () => {
    const { secret, timestamp, expectedSignature } = fixture.signature;
    const body = '{"synthetic":true}';
    const bodySignature = await oracleSignature(secret, signedInput(timestamp, body));
    expect(bodySignature).not.toBe(expectedSignature);
    expect(await signBillingRequest(secret, timestamp, body)).toBe(bodySignature);
  });

  test("the handoff payload decodes to payloadJson, signs, and matches the form body", async () => {
    const { secret } = fixture.signature;
    const { payload, signature, formBody, payloadJson } = fixture.handoffRequest;
    expect(fixture.handoffRequest.method).toBe("POST");
    expect(fixture.handoffRequest.path).toBe("/api/billing/handoff");
    expect(fixture.handoffRequest.contentType).toBe("application/x-www-form-urlencoded");
    expect(payload).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    expect(await oracleSignature(secret, payload)).toBe(signature);
    expect(await signBillingHandoffPayload(secret, payload)).toBe(signature);
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    expect(decoded).toEqual(payloadJson);
    expect(formBody).toBe(`payload=${payload}&signature=${signature}`);
    expect(fixture.handoffResponse).toEqual({
      status: 303,
      location: "https://checkout.test/public-1",
    });
  });

  test("the catalog request and response examples carry the documented webhook shape", () => {
    expect(fixture.catalogRequest.method).toBe("POST");
    expect(fixture.catalogRequest.path).toBe("/api/billing/catalog");
    const parsed = JSON.parse(fixture.catalogRequest.rawBody) as {
      version: number;
      generatedAt: string;
      plans: Array<Record<string, unknown>>;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.generatedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(parsed.plans.map((plan) => plan.planId)).toEqual(["pro", "scale"]);

    const body = fixture.catalogResponse.body;
    expect(fixture.catalogResponse.status).toBe(200);
    expect(fixture.catalogResponse.contentType).toBe("application/json");
    expect(fixture.catalogResponse.cacheControl).toBe("no-store");
    expect(body).toEqual({
      ok: true,
      generatedAt: "2026-12-01T00:00:00.000Z",
      applied: 2,
      unchanged: 0,
      ignored: [],
      catalogVersions: {
        pro: "pro:2026-12-01T00:00:00.000Z",
        scale: "scale:2026-12-01T00:00:00.000Z",
      },
    });
  });
});
