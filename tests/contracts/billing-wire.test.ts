import { describe, expect, test } from "bun:test";
import fixture from "../fixtures/billing-wire/request-response.json";
import { signBillingRequest } from "../../src/worker/billing-gateway";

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
  test("the synthetic secret and empty body reproduce the expected signature independently", async () => {
    const { secret, timestamp, rawBodyBytes, expectedSignature } = fixture.signature;
    expect(rawBodyBytes).toBe(0);
    expect(enc.encode(fixture.request.rawBody).length).toBe(rawBodyBytes);

    const input = signedInput(timestamp, fixture.request.rawBody);
    expect(input).toBe(`${timestamp}.`);
    expect(await oracleSignature(secret, input)).toBe(expectedSignature);
    expect(fixture.request.headers["x-billing-signature"]).toBe(expectedSignature);
  });

  test("the production signer agrees with the oracle for the empty body", async () => {
    const { secret, timestamp, expectedSignature } = fixture.signature;
    expect(await signBillingRequest(secret, timestamp, new Uint8Array())).toBe(expectedSignature);
    expect(await signBillingRequest(secret, timestamp, "")).toBe(expectedSignature);
  });

  test("the body bytes are covered, so a non-empty body signs differently", async () => {
    const { secret, timestamp, expectedSignature } = fixture.signature;
    const body = '{"synthetic":true}';
    const bodySignature = await oracleSignature(secret, signedInput(timestamp, body));
    expect(bodySignature).not.toBe(expectedSignature);
    expect(await signBillingRequest(secret, timestamp, body)).toBe(bodySignature);
  });

  test("the response example carries the documented USD-only catalog shape", () => {
    const body = fixture.response.body;
    expect(fixture.response.status).toBe(200);
    expect(fixture.response.contentType).toBe("application/json");
    expect(fixture.response.cacheControl).toBe("no-store");
    expect(body.version).toBe(2);
    expect(body.sequenceVersion).toBe(2);
    expect(body.supportedCurrencies).toEqual(["USD"]);
    expect(body.plans.length).toBeGreaterThan(0);
    for (const plan of body.plans) {
      expect(plan.currency).toBe("USD");
      expect(Number.isInteger(plan.priceCents)).toBe(true);
      expect(plan.active).toBe(true);
      expect(Object.keys(plan).sort()).toEqual(
        [
          "active",
          "appsPerWorkspace",
          "byokRateBps",
          "catalogVersionId",
          "createdAt",
          "creditsUnlimited",
          "currency",
          "effectiveFrom",
          "includedCreditMicros",
          "includedMembers",
          "name",
          "planId",
          "priceCents",
          "rpPerCredit",
          "sharedBotAllowed",
        ].sort(),
      );
    }
  });
});
