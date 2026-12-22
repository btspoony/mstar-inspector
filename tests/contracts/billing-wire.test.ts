import { describe, expect, test } from "bun:test";
import fixture from "../fixtures/billing-wire/request-response.json";
import {
  BillingCatalogRequestSchema,
  BillingCatalogResponseSchema,
  BillingEventEnvelopeSchema,
  BillingEventReceiptSchema,
  BillingHandoffFormSchema,
  BillingHandoffPayloadSchema,
  BillingHandoffRedirectSchema,
  buildBillingHandoffPayload,
  parseBillingEvent,
} from "../../src/contracts/billing-wire";
import { BILLING_EVENT_VERSION } from "../../src/contracts/billing";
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
      packs: Array<Record<string, unknown>>;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.generatedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(parsed.plans.map((plan) => plan.planId)).toEqual(["pro", "scale"]);
    expect(parsed.packs).toEqual([
      {
        packId: "topup_100",
        sku: "topup_100",
        priceCents: 1000,
        currency: "USD",
        billingPeriod: "one_time",
        active: true,
      },
    ]);

    const body = fixture.catalogResponse.body;
    expect(fixture.catalogResponse.status).toBe(200);
    expect(fixture.catalogResponse.contentType).toBe("application/json");
    expect(fixture.catalogResponse.cacheControl).toBe("no-store");
    expect(body).toEqual({
      ok: true,
      generatedAt: "2026-12-01T00:00:00.000Z",
      applied: 3,
      unchanged: 0,
      ignored: [],
      catalogVersions: {
        pro: "pro:2026-12-01T00:00:00.000Z",
        scale: "scale:2026-12-01T00:00:00.000Z",
      },
      packVersions: {
        topup_100: "topup_100:2026-12-01T00:00:00.000Z",
      },
    });
  });

  test("every fixture wire parses through the shared schemas", async () => {
    const catalogRequest = BillingCatalogRequestSchema.parse(
      JSON.parse(fixture.catalogRequest.rawBody) as unknown,
    );
    expect(catalogRequest.plans.map((plan) => plan.planId)).toEqual(["pro", "scale"]);
    expect(catalogRequest.packs?.map((pack) => pack.packId)).toEqual(["topup_100"]);
    expect(BillingCatalogResponseSchema.parse(fixture.catalogResponse.body)).toEqual({
      ok: true,
      generatedAt: "2026-12-01T00:00:00.000Z",
      applied: 3,
      unchanged: 0,
      ignored: [],
      catalogVersions: {
        pro: "pro:2026-12-01T00:00:00.000Z",
        scale: "scale:2026-12-01T00:00:00.000Z",
      },
      packVersions: {
        topup_100: "topup_100:2026-12-01T00:00:00.000Z",
      },
    });

    const envelope = BillingEventEnvelopeSchema.parse(
      JSON.parse(fixture.eventsRequest.rawBody) as unknown,
    );
    expect(envelope.type).toBe("subscription.started");
    expect(envelope.sequence).toBe(fixture.eventsResponse.body.sequence);
    expect(
      await oracleSignature(
        fixture.signature.secret,
        signedInput(fixture.signature.timestamp, fixture.eventsRequest.rawBody),
      ),
    ).toBe(fixture.eventsRequest.headers["x-billing-signature"]);
    expect(fixture.eventsRequest.headers["x-billing-timestamp"]).toBe(fixture.signature.timestamp);
    expect(BillingEventReceiptSchema.parse(fixture.eventsResponse.body)).toEqual({
      outcome: "applied",
      sequence: 1,
    });

    expect(fixture.eventReceipts.map((receipt) => receipt.status)).toEqual([
      200, 200, 200, 200, 409, 400, 500,
    ]);
    const outcomes = fixture.eventReceipts.map(
      (receipt) => BillingEventReceiptSchema.parse(receipt.body).outcome,
    );
    expect(outcomes).toEqual([
      "applied",
      "deferred",
      "duplicate",
      "ignored_stale",
      "conflict",
      "rejected",
      "refused",
    ]);
    for (const receipt of fixture.eventReceipts) {
      expect(BillingEventReceiptSchema.parse(receipt.body) as unknown).toEqual(receipt.body);
    }

    expect(
      JSON.stringify(BillingHandoffPayloadSchema.parse(fixture.handoffRequest.payloadJson)),
    ).toBe(JSON.stringify(fixture.handoffPayloads.checkout));
    for (const payload of Object.values(fixture.handoffPayloads)) {
      expect(JSON.stringify(BillingHandoffPayloadSchema.parse(payload))).toBe(
        JSON.stringify(payload),
      );
    }
    expect(fixture.handoffPayloads.checkout.kind).toBe("subscription.checkout");
    expect(fixture.handoffPayloads.portal.kind).toBe("subscription.portal");
    expect(fixture.handoffPayloads.cancel).toMatchObject({
      kind: "subscription.cancel",
      atPeriodEnd: true,
    });
    expect(fixture.handoffPayloads.topupCheckout).toMatchObject({
      version: 1,
      commandId: "ws_1:credit.top_up_checkout:8f14e45f-ceea-467f-a7ba-2d1c6d2c0a11",
      workspaceId: "ws_1",
      kind: "credit.top_up_checkout",
      packId: "topup_100",
      packVersionId: "topup_100:2026-12-01T00:00:00.000Z",
      quantity: 2,
    });
    expect("priceCents" in fixture.handoffPayloads.topupCheckout).toBe(false);
    expect("creditMicros" in fixture.handoffPayloads.topupCheckout).toBe(false);
    expect(Object.keys(fixture.handoffPayloads.topupCheckout).sort()).toEqual(
      [
        "version",
        "commandId",
        "workspaceId",
        "kind",
        "packId",
        "packVersionId",
        "quantity",
        "returnUrl",
        "iat",
        "exp",
      ].sort(),
    );

    const form = BillingHandoffFormSchema.parse(
      Object.fromEntries(new URLSearchParams(fixture.handoffRequest.formBody)),
    );
    expect(form).toEqual({
      payload: fixture.handoffRequest.payload,
      signature: fixture.handoffRequest.signature,
    });
    const redirect = BillingHandoffRedirectSchema.parse(fixture.handoffResponse);
    expect(redirect.status).toBe(303);
    expect(redirect.location).toBe("https://checkout.test/public-1");
  });

  test("catalogVersions is required and must map every plan to a version string", () => {
    const body = fixture.catalogResponse.body;
    const { catalogVersions: _omitted, ...withoutVersions } = body;
    expect(BillingCatalogResponseSchema.safeParse(withoutVersions).success).toBe(false);
    expect(BillingCatalogResponseSchema.safeParse({ ...body, catalogVersions: undefined }).success).toBe(
      false,
    );
    expect(BillingCatalogResponseSchema.safeParse({ ...body, catalogVersions: null }).success).toBe(
      false,
    );
    expect(BillingCatalogResponseSchema.safeParse({ ...body, catalogVersions: { pro: 1 } }).success).toBe(
      false,
    );
    expect(BillingCatalogResponseSchema.safeParse(body).success).toBe(true);
  });

  test("the catalog request accepts an optional livemode boolean and keeps it on the parsed snapshot", () => {
    const raw = JSON.parse(fixture.catalogRequest.rawBody) as Record<string, unknown>;
    expect(BillingCatalogRequestSchema.parse(raw)).not.toHaveProperty("livemode");
    for (const livemode of [true, false]) {
      expect(BillingCatalogRequestSchema.parse({ ...raw, livemode }).livemode, String(livemode)).toBe(
        livemode,
      );
    }
    for (const livemode of ["true", 1, null]) {
      expect(
        BillingCatalogRequestSchema.safeParse({ ...raw, livemode }).success,
        JSON.stringify(livemode),
      ).toBe(false);
    }
  });

  test("the event envelope accepts an optional livemode boolean without changing the payload hash", async () => {
    const raw = JSON.parse(fixture.eventsRequest.rawBody) as Record<string, unknown>;
    const baseline = await parseBillingEvent(raw);
    expect(baseline.ok).toBe(true);
    if (!baseline.ok) return;
    expect(baseline.event.livemode).toBeUndefined();
    for (const livemode of [true, false]) {
      const parsed = await parseBillingEvent({ ...raw, livemode });
      expect(parsed.ok, String(livemode)).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.event.livemode, String(livemode)).toBe(livemode);
      expect(parsed.payloadHash).toBe(baseline.payloadHash);
      expect(BillingEventEnvelopeSchema.safeParse({ ...raw, livemode }).success).toBe(true);
    }
    for (const livemode of ["true", 1, null]) {
      expect(
        BillingEventEnvelopeSchema.safeParse({ ...raw, livemode }).success,
        JSON.stringify(livemode),
      ).toBe(false);
    }
  });

  test("the catalog request accepts optional one-time packs and the response carries optional pack fields", () => {
    const raw = JSON.parse(fixture.catalogRequest.rawBody) as Record<string, unknown>;
    const withPacks = {
      ...raw,
      packs: [
        {
          packId: "topup_100",
          sku: "topup_100",
          priceCents: 1000,
          currency: "USD" as const,
          billingPeriod: "one_time" as const,
          active: true,
        },
      ],
    };
    const parsed = BillingCatalogRequestSchema.parse(withPacks);
    expect(parsed.packs).toEqual(withPacks.packs);

    for (const bad of [
      { ...withPacks, packs: [{ ...withPacks.packs[0], billingPeriod: "month" }] },
      { ...withPacks, packs: [{ ...withPacks.packs[0], active: true, priceCents: null }] },
      { ...withPacks, packs: [{ ...withPacks.packs[0], currency: "EUR" }] },
      {
        ...withPacks,
        packs: [withPacks.packs[0], withPacks.packs[0]],
      },
      // The frozen snapshot column is `price_cents IS NULL OR price_cents > 0`.
      { ...withPacks, packs: [{ ...withPacks.packs[0], active: true, priceCents: 0 }] },
      { ...withPacks, packs: [{ ...withPacks.packs[0], active: false, priceCents: 0 }] },
    ]) {
      expect(BillingCatalogRequestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const inactiveNull = {
      ...withPacks,
      packs: [{ ...withPacks.packs[0], active: false, priceCents: null }],
    };
    expect(BillingCatalogRequestSchema.safeParse(inactiveNull).success).toBe(true);

    const body = { ...fixture.catalogResponse.body, ok: true as const };
    expect(BillingCatalogResponseSchema.parse(body)).toEqual(body);
    expect(
      BillingCatalogResponseSchema.safeParse({
        ...body,
        packVersions: { topup_100: "topup_100:2026-12-01T00:00:00.000Z" },
        ignoredPacks: ["ghost"],
      }).success,
    ).toBe(true);
    expect(
      BillingCatalogResponseSchema.safeParse({ ...body, packVersions: { topup_100: 1 } })
        .success,
    ).toBe(false);
    expect(
      BillingCatalogResponseSchema.safeParse({ ...body, ignoredPacks: null }).success,
    ).toBe(false);
  });

  test("handoff payloads accept an optional livemode on every branch and the builder stamps only when passed", () => {
    const base = {
      commandId: "ws_1:subscription.checkout:fixture-intent",
      workspaceId: "ws_1",
      returnUrl: "https://inspector.test/dashboard/ws_ref/settings",
      iat: 1800000000,
      exp: 1800000300,
    };
    const commands: Array<Parameters<typeof buildBillingHandoffPayload>[0]["command"]> = [
      {
        kind: "subscription.checkout",
        planId: "pro",
        catalogVersionId: "pro:2026-12-01T00:00:00.000Z",
      },
      { kind: "subscription.portal" },
      { kind: "subscription.cancel", atPeriodEnd: true },
      {
        kind: "credit.top_up_checkout",
        packId: "topup_100",
        packVersionId: "topup_100:2026-12-01T00:00:00.000Z",
        quantity: 2,
      },
    ];
    for (const command of commands) {
      const unstamped = buildBillingHandoffPayload({ ...base, command });
      expect("livemode" in unstamped, command.kind).toBe(false);
      expect(BillingHandoffPayloadSchema.parse(unstamped)).toEqual(unstamped);
      for (const livemode of [true, false]) {
        const stamped = buildBillingHandoffPayload({ ...base, command, livemode });
        expect(stamped.livemode, command.kind).toBe(livemode);
        expect(BillingHandoffPayloadSchema.parse(stamped)).toEqual(stamped);
        expect(BillingHandoffPayloadSchema.safeParse({ ...stamped, livemode: "true" }).success).toBe(
          false,
        );
      }
    }
    for (const payload of Object.values(fixture.handoffPayloads)) {
      const parsed = BillingHandoffPayloadSchema.parse(payload);
      expect("livemode" in parsed).toBe(false);
      const stamped = { ...parsed, livemode: true };
      expect(BillingHandoffPayloadSchema.parse(stamped)).toEqual(stamped);
      expect(BillingHandoffPayloadSchema.safeParse({ ...parsed, livemode: "true" }).success).toBe(
        false,
      );
    }
  });
});

describe("the Top-Up checkout handoff wire", () => {
  const base = {
    commandId: "ws_1:credit.top_up_checkout:fixture-intent",
    workspaceId: "ws_1",
    command: {
      kind: "credit.top_up_checkout" as const,
      packId: "topup_100",
      packVersionId: "topup_100:2026-12-01T00:00:00.000Z",
      quantity: 2,
    },
    returnUrl: "https://inspector.test/dashboard/ws_ref/settings",
    iat: 1800000000,
    exp: 1800000300,
  };

  test("the builder emits packId, packVersionId and quantity in canonical key order", () => {
    const payload = buildBillingHandoffPayload(base);
    expect(payload).toEqual({
      version: 1,
      commandId: base.commandId,
      workspaceId: "ws_1",
      kind: "credit.top_up_checkout",
      packId: "topup_100",
      packVersionId: "topup_100:2026-12-01T00:00:00.000Z",
      quantity: 2,
      returnUrl: base.returnUrl,
      iat: 1800000000,
      exp: 1800000300,
    });
    expect(BillingHandoffPayloadSchema.parse(payload)).toEqual(payload);
    expect(JSON.stringify(BillingHandoffPayloadSchema.parse(payload))).toBe(JSON.stringify(payload));
  });

  test("the schema refuses a missing identity, a non-positive quantity and any client price or Credit field", () => {
    const valid = buildBillingHandoffPayload(base);
    expect(BillingHandoffPayloadSchema.safeParse({ ...valid, packId: "" }).success).toBe(false);
    expect(BillingHandoffPayloadSchema.safeParse({ ...valid, packVersionId: undefined }).success).toBe(
      false,
    );
    expect(BillingHandoffPayloadSchema.safeParse({ ...valid, quantity: 0 }).success).toBe(false);
    expect(BillingHandoffPayloadSchema.safeParse({ ...valid, quantity: 1.5 }).success).toBe(false);
    expect(BillingHandoffPayloadSchema.safeParse({ ...valid, priceCents: 1000 }).success).toBe(false);
    expect(BillingHandoffPayloadSchema.safeParse({ ...valid, creditMicros: 100_000_000 }).success).toBe(
      false,
    );
    expect(BillingHandoffPayloadSchema.safeParse({ ...valid, amountCents: 1000 }).success).toBe(false);
  });
});

describe("the Top-Up purchase and refund event wires", () => {
  const AT = "2026-12-05T00:00:00.000Z";

  function topupEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      version: BILLING_EVENT_VERSION,
      source: "gateway",
      sourceEventId: "evt-topup-1",
      workspaceId: "ws-1",
      sequence: 1,
      type: "credit.top_up_purchased",
      occurredAt: AT,
      effectiveAt: AT,
      payload: {
        purchaseRef: "buy-1",
        packId: "topup_100",
        packVersionId: `topup_100:${AT}`,
        quantity: 2,
        amountCents: 2000,
      },
      ...overrides,
    };
  }

  function topupRefundEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      version: BILLING_EVENT_VERSION,
      source: "gateway",
      sourceEventId: "evt-topup-refund-1",
      workspaceId: "ws-1",
      sequence: 2,
      type: "credit.top_up_refunded",
      occurredAt: AT,
      effectiveAt: AT,
      payload: {
        purchaseRef: "buy-1",
        refundId: "refund-1",
        kind: "partial",
        amountCents: 1000,
        cumulativeAmountCents: 400,
      },
      ...overrides,
    };
  }

  test("a gateway Top-Up purchase parses with its canonical payload key order", async () => {
    const reordered = await parseBillingEvent(
      topupEvent({
        payload: {
          amountCents: 2000,
          quantity: 2,
          packVersionId: `topup_100:${AT}`,
          packId: "topup_100",
          purchaseRef: "buy-1",
        },
      }),
    );
    const original = await parseBillingEvent(topupEvent());
    expect(reordered.ok).toBe(true);
    expect(original.ok).toBe(true);
    if (!reordered.ok || !original.ok) return;
    expect(Object.keys(reordered.event.payload)).toEqual([
      "purchaseRef",
      "packId",
      "packVersionId",
      "quantity",
      "amountCents",
    ]);
    expect(reordered.payloadHash).toBe(original.payloadHash);
  });

  test("a gateway Top-Up refund accepts amountCents as the original purchase total and fixes key order", async () => {
    const reordered = await parseBillingEvent(
      topupRefundEvent({
        payload: {
          cumulativeAmountCents: 400,
          amountCents: 1000,
          kind: "partial",
          refundId: "refund-1",
          purchaseRef: "buy-1",
        },
      }),
    );
    expect(reordered.ok).toBe(true);
    if (!reordered.ok) return;
    if (reordered.event.type !== "credit.top_up_refunded") {
      throw new Error(`expected credit.top_up_refunded, got ${reordered.event.type}`);
    }
    expect(Object.keys(reordered.event.payload)).toEqual([
      "purchaseRef",
      "refundId",
      "kind",
      "amountCents",
      "cumulativeAmountCents",
    ]);
    expect(reordered.event.payload.amountCents).toBe(1000);
    expect(reordered.event.payload.cumulativeAmountCents).toBe(400);
  });

  test("non-gateway Top-Up purchases and refunds are rejected at validation", async () => {
    for (const source of ["operator", "system"]) {
      expect(await parseBillingEvent(topupEvent({ source }))).toEqual({
        ok: false,
        code: "source",
        field: "source",
      });
      expect(await parseBillingEvent(topupRefundEvent({ source }))).toEqual({
        ok: false,
        code: "source",
        field: "source",
      });
    }
  });

  test("invalid quantities and money are refused before hashing", async () => {
    for (const quantity of [0, 1.5]) {
      expect(
        await parseBillingEvent(
          topupEvent({
            payload: {
              purchaseRef: "buy-1",
              packId: "topup_100",
              packVersionId: `topup_100:${AT}`,
              quantity,
              amountCents: 2000,
            },
          }),
        ),
      ).toEqual({ ok: false, code: "payload", field: "quantity" });
    }
    expect(
      await parseBillingEvent(
        topupEvent({
          payload: {
            purchaseRef: "buy-1",
            packId: "topup_100",
            packVersionId: `topup_100:${AT}`,
            quantity: 2,
            amountCents: Number.MAX_SAFE_INTEGER + 1,
          },
        }),
      ),
    ).toEqual({ ok: false, code: "money", field: "amountCents" });
    expect(
      await parseBillingEvent(
        topupRefundEvent({
          payload: {
            purchaseRef: "buy-1",
            refundId: "refund-1",
            kind: "partial",
            amountCents: 1000,
            cumulativeAmountCents: 0,
          },
        }),
      ),
    ).toEqual({ ok: false, code: "money", field: "cumulativeAmountCents" });
  });
});
