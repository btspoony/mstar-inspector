import { describe, expect, test } from "bun:test";
import {
  BILLING_EVENT_TYPES,
  BILLING_EVENT_VERSION,
  BYOK_RATE_MAX_BPS,
  CREDIT_MICROS_PER_CREDIT,
  DEFAULT_BYOK_RATE_BPS,
  type BillingEventEnvelope,
  type BillingEventPayloads,
  type BillingEventSource,
  type BillingEventType,
} from "../../src/contracts/billing";
import {
  BillingEventReceiptSchema,
  parseBillingEvent,
  type BillingEventParseResult,
} from "../../src/contracts/billing-wire";

const STARTED: BillingEventPayloads["subscription.started"] = {
  subscriptionRef: "sub-1",
  planId: "pro",
  periodStart: "2026-12-01T00:00:00.000Z",
  periodEnd: "2027-01-01T00:00:00.000Z",
  catalogVersionId: null,
};

function baseEvent(): Record<string, unknown> {
  return {
    version: BILLING_EVENT_VERSION,
    source: "gateway",
    sourceEventId: "evt-1",
    workspaceId: "ws-1",
    sequence: 1,
    type: "subscription.started",
    occurredAt: "2026-12-01T00:00:00.000Z",
    effectiveAt: "2026-12-01T00:00:00.000Z",
    payload: { ...STARTED },
  };
}

/** The base event with `overrides` merged in and `omit` keys removed. */
function eventOf(overrides: Record<string, unknown>, omit: readonly string[] = []): Record<string, unknown> {
  const event = { ...baseEvent(), ...overrides };
  for (const key of omit) delete event[key];
  return event;
}

async function parsed(
  overrides: Record<string, unknown> = {},
  omit: readonly string[] = [],
): Promise<{
  event: Extract<BillingEventParseResult, { ok: true }>["event"];
  payloadHash: string;
}> {
  const result = await parseBillingEvent(eventOf(overrides, omit));
  if (!result.ok) throw new Error(`expected a parsed event, got ${result.code}/${result.field}`);
  return result;
}

async function rejected(
  overrides: Record<string, unknown> = {},
  omit: readonly string[] = [],
): Promise<Extract<BillingEventParseResult, { ok: false }>> {
  const result = await parseBillingEvent(eventOf(overrides, omit));
  if (result.ok) throw new Error("expected a rejection");
  return result;
}

/**
 * One fixed sample per event type, each hash captured from the pre-schema
 * parser. `payload_hash` is the persisted idempotency identity, so these
 * bytes must stay stable. The table covers the closed vocabulary in order.
 */
const GOLDEN_PAYLOAD_HASHES: ReadonlyArray<{
  type: BillingEventType;
  source: BillingEventSource;
  payload: Record<string, unknown>;
  hash: string;
}> = [
  {
    type: "subscription.started",
    source: "gateway",
    payload: {
      subscriptionRef: "sub-started",
      planId: "pro",
      periodStart: "2026-12-01T00:00:00.000Z",
      periodEnd: "2027-01-01T00:00:00.000Z",
      catalogVersionId: "pro:2026-12-01T00:00:00.000Z",
    },
    hash: "0cc5de9a0e804cc95d29d5f41f0f8eed73f4b4005f757d16b20600c60b206170",
  },
  {
    type: "subscription.renewed",
    source: "gateway",
    payload: {
      subscriptionRef: "sub-renewed",
      planId: "pro",
      periodStart: "2027-01-01T00:00:00.000Z",
      periodEnd: "2027-02-01T00:00:00.000Z",
    },
    hash: "b7c1dcaeae116333dfe6deb3558bd3e5e45cfd738809f74a80d9aaf1a3856165",
  },
  {
    type: "subscription.canceled",
    source: "gateway",
    payload: { subscriptionRef: "sub-canceled" },
    hash: "d6b855c25dce05863197634b00020437f616e719c3878fed38901dd8f32a6344",
  },
  {
    type: "subscription.past_due",
    source: "gateway",
    payload: { subscriptionRef: "sub-past-due" },
    hash: "c4ce5a2d0dfb4b0aeef31c20c0d201a42156fba06fa73a5ad7f4e39e5766a0d6",
  },
  {
    type: "subscription.recovered",
    source: "gateway",
    payload: { subscriptionRef: "sub-recovered" },
    hash: "cf016197457e8890cd9ccd6120eb5b4ec5ec1854e6e4b0b0301fe2c4926cdbe7",
  },
  {
    type: "subscription.expired",
    source: "gateway",
    payload: { subscriptionRef: "sub-expired" },
    hash: "6fadd417ab8ce07b9139483e95700ab832e320ccc587d6680cf0eea7a2594cbb",
  },
  {
    type: "subscription.refunded",
    source: "gateway",
    payload: {
      subscriptionRef: "sub-refunded",
      periodStart: "2026-12-05T00:00:00.000Z",
      refundId: "refund-1",
      kind: "partial",
      amountCents: 500,
      cumulativeAmountCents: 1200,
    },
    hash: "44c49991dc909dd8137afd868e647d320db0a3b5ebfcdcca1f775bce1fde8379",
  },
  {
    type: "credit.comp_granted",
    source: "operator",
    payload: {
      grantId: "grant-1",
      amountMicros: 5_000_000,
      expiresAt: "2027-03-01T00:00:00.000Z",
      reason: "support",
    },
    hash: "c026ec5785c8b3ef8b158c738604140ae76c0acfbb2a6bb24e5663803881dd31",
  },
  {
    type: "operator.plan_override",
    source: "operator",
    payload: {
      planId: "pro",
      reason: "support",
      expiresAt: "2027-03-01T00:00:00.000Z",
    },
    hash: "89bca26458fe98866d5ab2ada44bbd37d765326d9b75fbc69981d2341f64638d",
  },
  {
    type: "credit.top_up_purchased",
    source: "gateway",
    payload: {
      purchaseRef: "buy-1",
      packId: "topup_100",
      packVersionId: "topup_100:2026-12-01T00:00:00.000Z",
      quantity: 2,
      amountCents: 2000,
    },
    hash: "6f062bb4a500aaa2a6b36c4b7f0e85325e1ed28a8bedd45498123fd32e3a650c",
  },
  {
    type: "credit.top_up_refunded",
    source: "gateway",
    payload: {
      purchaseRef: "buy-1",
      refundId: "refund-1",
      kind: "partial",
      amountCents: 2000,
      cumulativeAmountCents: 500,
    },
    hash: "5a554ab8ae5cf83b445d6f0bc7b99cbee34e0908e2e95dd9e9d4cb9e173eabc6",
  },
];

describe("billing contract constants", () => {
  test("the denominations and rate bounds are the published ones", () => {
    expect(BILLING_EVENT_VERSION).toBe(2);
    expect(CREDIT_MICROS_PER_CREDIT).toBe(1_000_000);
    expect(DEFAULT_BYOK_RATE_BPS).toBe(500);
    expect(BYOK_RATE_MAX_BPS).toBe(1_500);
  });
});

describe("parseBillingEvent — a valid canonical event", () => {
  test("returns the envelope, normalized instants and a hex payload hash", async () => {
    const { event, payloadHash } = await parsed();

    expect(event.type).toBe("subscription.started");
    expect(event.source).toBe("gateway");
    expect(event.sequence).toBe(1);
    expect(event.occurredAt).toBe("2026-12-01T00:00:00.000Z");
    expect(payloadHash).toMatch(/^[\da-f]{64}$/);
  });

  test("an offset timestamp normalizes to UTC before it is stored or hashed", async () => {
    const offset = await parsed({ occurredAt: "2026-12-01T02:00:00+02:00" });
    const utc = await parsed({ occurredAt: "2026-12-01T00:00:00.000Z" });

    expect(offset.event.occurredAt).toBe("2026-12-01T00:00:00.000Z");
    expect(offset.payloadHash).toBe(utc.payloadHash);
  });
});

describe("parseBillingEvent — livemode envelope field", () => {
  test("the typed envelope reads and constructs livemode without changing the payload hash", async () => {
    const baseline = await parsed();
    expect(baseline.event.livemode).toBeUndefined();
    for (const livemode of [true, false] as const) {
      const { event, payloadHash } = await parsed({ livemode });
      expect(event.livemode).toBe(livemode);
      expect(payloadHash).toBe(baseline.payloadHash);
    }
    const constructed: BillingEventEnvelope = { ...baseline.event, livemode: true };
    expect(constructed.livemode).toBe(true);
  });
});

describe("parseBillingEvent — optional payload fields", () => {
  test("an omitted catalog version is the same event as an explicit null", async () => {
    const omitted = await parsed({
      payload: {
        subscriptionRef: STARTED.subscriptionRef,
        planId: STARTED.planId,
        periodStart: STARTED.periodStart,
        periodEnd: STARTED.periodEnd,
      },
    });
    const explicit = await parsed();
    const undefinedField = await parsed({ payload: { ...STARTED, catalogVersionId: undefined } });

    if (omitted.event.type !== "subscription.started") throw new Error("type narrowed away");
    expect(omitted.event.payload.catalogVersionId).toBeNull();
    expect(omitted.payloadHash).toBe(explicit.payloadHash);
    expect(undefinedField.payloadHash).toBe(explicit.payloadHash);
  });

  test("an operator plan override may omit its expiry", async () => {
    const omitted = await parsed({
      type: "operator.plan_override",
      source: "operator",
      payload: { planId: "pro", reason: "support" },
    });
    const explicit = await parsed({
      type: "operator.plan_override",
      source: "operator",
      payload: { planId: "pro", reason: "support", expiresAt: null },
    });

    if (omitted.event.type !== "operator.plan_override") throw new Error("type narrowed away");
    expect(omitted.event.payload.expiresAt).toBeNull();
    expect(omitted.payloadHash).toBe(explicit.payloadHash);
  });
});

describe("parseBillingEvent — version, type and envelope closure", () => {
  test("refuses an unknown version and a missing version", async () => {
    expect(await rejected({ version: 3 })).toEqual({ ok: false, code: "version", field: "version" });
    expect(await rejected({}, ["version"])).toEqual({
      ok: false,
      code: "version",
      field: "version",
    });
  });

  test("accepts the historical version 1 and keeps the parsed version", async () => {
    const historical = await parsed({ version: 1 });
    const current = await parsed();

    expect(historical.event.version).toBe(1);
    expect(current.event.version).toBe(2);
    // The version is envelope metadata, not payload: both forms hash alike.
    expect(historical.payloadHash).toBe(current.payloadHash);
  });

  test("refuses an unknown or missing type", async () => {
    expect(await rejected({ type: "subscription.paused" })).toEqual({
      ok: false,
      code: "type",
      field: "type",
    });
    expect(await rejected({}, ["type"])).toEqual({
      ok: false,
      code: "type",
      field: "type",
    });
  });

  test("refuses an unknown envelope key", async () => {
    expect(await rejected({ extra: true })).toEqual({
      ok: false,
      code: "envelope",
      field: "extra",
    });
  });

  test("refuses a missing required envelope field", async () => {
    expect(await rejected({}, ["sourceEventId"])).toEqual({
      ok: false,
      code: "envelope",
      field: "sourceEventId",
    });
    expect(await rejected({}, ["payload"])).toEqual({
      ok: false,
      code: "payload",
      field: "payload",
    });
  });

  test("refuses a non-integer or non-positive sequence", async () => {
    expect(await rejected({ sequence: 0 })).toEqual({
      ok: false,
      code: "envelope",
      field: "sequence",
    });
    expect(await rejected({ sequence: 1.5 })).toEqual({
      ok: false,
      code: "envelope",
      field: "sequence",
    });
  });

  test("refuses an unparseable instant", async () => {
    expect(await rejected({ effectiveAt: "yesterday" })).toEqual({
      ok: false,
      code: "envelope",
      field: "effectiveAt",
    });
  });

  test("refuses a non-object input", async () => {
    expect(await parseBillingEvent(null)).toEqual({ ok: false, code: "envelope", field: "event" });
  });

  test("a multi-fault body reports the earliest base-field tier", async () => {
    expect(
      await rejected({ version: 3, type: "subscription.paused", source: "bogus" }),
    ).toEqual({ ok: false, code: "version", field: "version" });
    expect(await rejected({ type: "subscription.paused", source: "bogus" })).toEqual({
      ok: false,
      code: "type",
      field: "type",
    });
  });
});

describe("parseBillingEvent — rejected receipts", () => {
  test("an unknown empty key keeps the empty field and its receipt parses", async () => {
    const envelope = await rejected({ "": true });
    expect(envelope).toEqual({ ok: false, code: "envelope", field: "" });
    const payload = await rejected({ payload: { ...STARTED, "": true } });
    expect(payload).toEqual({ ok: false, code: "payload", field: "" });
    for (const result of [envelope, payload]) {
      const receipt = { outcome: "rejected" as const, code: result.code, field: result.field };
      expect(BillingEventReceiptSchema.parse(receipt)).toEqual(receipt);
    }
  });
});

describe("parseBillingEvent — payload validation", () => {
  test("refuses a missing or unexpected payload field", async () => {
    expect(await rejected({ payload: { ...STARTED, planId: undefined } })).toEqual({
      ok: false,
      code: "payload",
      field: "planId",
    });
    expect(await rejected({ payload: { ...STARTED, note: "x" } })).toEqual({
      ok: false,
      code: "payload",
      field: "note",
    });
  });

  test("refuses a period that does not advance", async () => {
    expect(
      await rejected({ payload: { ...STARTED, periodEnd: STARTED.periodStart } }),
    ).toEqual({ ok: false, code: "payload", field: "periodEnd" });
  });

  test("refuses a refund whose cumulative total is below the amount", async () => {
    expect(
      await rejected({
        type: "subscription.refunded",
        payload: {
          subscriptionRef: "sub-1",
          periodStart: "2026-12-05T00:00:00.000Z",
          refundId: "refund-1",
          kind: "partial",
          amountCents: 500,
          cumulativeAmountCents: 400,
        },
      }),
    ).toEqual({ ok: false, code: "money", field: "cumulativeAmountCents" });
  });
});

describe("parseBillingEvent — safe integer money", () => {
  test("refuses a fractional, zero or unsafe amount", async () => {
    const grant = (amountMicros: unknown): Record<string, unknown> => ({
      type: "credit.comp_granted",
      source: "operator",
      payload: { grantId: "grant-1", amountMicros, expiresAt: null, reason: "support" },
    });

    expect(await rejected(grant(1.5))).toEqual({
      ok: false,
      code: "money",
      field: "amountMicros",
    });
    expect(await rejected(grant(0))).toEqual({ ok: false, code: "money", field: "amountMicros" });
    expect(await rejected(grant(Number.MAX_SAFE_INTEGER + 1))).toEqual({
      ok: false,
      code: "money",
      field: "amountMicros",
    });
  });

  test("refuses a fractional cent amount", async () => {
    expect(
      await rejected({
        type: "subscription.refunded",
        payload: {
          subscriptionRef: "sub-1",
          periodStart: "2026-12-05T00:00:00.000Z",
          refundId: "refund-1",
          kind: "full",
          amountCents: 0.5,
          cumulativeAmountCents: 1,
        },
      }),
    ).toEqual({ ok: false, code: "money", field: "amountCents" });
  });

  test("distinguishes an unexpected, missing or invalid supplied money key", async () => {
    expect(await rejected({ payload: { ...STARTED, amountCents: 1 } })).toEqual({
      ok: false,
      code: "payload",
      field: "amountCents",
    });
    expect(
      await rejected({
        type: "subscription.refunded",
        payload: {
          subscriptionRef: "sub-1",
          periodStart: "2026-12-05T00:00:00.000Z",
          refundId: "refund-1",
          kind: "full",
          cumulativeAmountCents: 1,
        },
      }),
    ).toEqual({ ok: false, code: "payload", field: "amountCents" });
    expect(
      await rejected({
        type: "subscription.refunded",
        payload: {
          subscriptionRef: "sub-1",
          periodStart: "2026-12-05T00:00:00.000Z",
          refundId: "refund-1",
          kind: "full",
          amountCents: 0.5,
          cumulativeAmountCents: 1,
        },
      }),
    ).toEqual({ ok: false, code: "money", field: "amountCents" });
  });
});

describe("parseBillingEvent — operator-only events", () => {
  const GRANT: BillingEventPayloads["credit.comp_granted"] = {
    grantId: "grant-1",
    amountMicros: 5_000_000,
    expiresAt: null,
    reason: "support",
  };

  test("a comp grant from a gateway or system caller is refused", async () => {
    expect(
      await rejected({ type: "credit.comp_granted", source: "gateway", payload: { ...GRANT } }),
    ).toEqual({ ok: false, code: "source", field: "source" });
    expect(
      await rejected({ type: "credit.comp_granted", source: "system", payload: { ...GRANT } }),
    ).toEqual({ ok: false, code: "source", field: "source" });
  });

  test("an operator comp grant parses with a null expiry", async () => {
    const { event } = await parsed({
      type: "credit.comp_granted",
      source: "operator",
      payload: { ...GRANT },
    });
    expect(event.type).toBe("credit.comp_granted");
    if (event.type !== "credit.comp_granted") throw new Error("type narrowed away");
    expect(event.payload.amountMicros).toBe(5_000_000);
    expect(event.payload.expiresAt).toBeNull();
  });

  test("an empty reason or junk expiry is refused", async () => {
    expect(
      await rejected({
        type: "credit.comp_granted",
        source: "operator",
        payload: { ...GRANT, reason: "  " },
      }),
    ).toEqual({ ok: false, code: "payload", field: "reason" });
    expect(
      await rejected({
        type: "credit.comp_granted",
        source: "operator",
        payload: { ...GRANT, expiresAt: "soon" },
      }),
    ).toEqual({ ok: false, code: "payload", field: "expiresAt" });
  });
});

describe("parseBillingEvent — payload hashing", () => {
  test("key order does not change the hash", async () => {
    const reordered = await parsed({
      payload: {
        catalogVersionId: null,
        periodEnd: STARTED.periodEnd,
        periodStart: STARTED.periodStart,
        planId: STARTED.planId,
        subscriptionRef: STARTED.subscriptionRef,
      },
    });
    expect(reordered.payloadHash).toBe((await parsed()).payloadHash);
  });

  test("a changed amount changes the hash", async () => {
    const grant = async (amountMicros: number): Promise<string> =>
      (
        await parsed({
          type: "credit.comp_granted",
          source: "operator",
          payload: { grantId: "grant-1", amountMicros, expiresAt: null, reason: "support" },
        })
      ).payloadHash;

    expect(await grant(1_000_000)).not.toBe(await grant(2_000_000));
  });

  test("the same payload under a different event type is not the same event", async () => {
    const canceled = await parsed({
      type: "subscription.canceled",
      payload: { subscriptionRef: "sub-1" },
    });
    const expired = await parsed({
      type: "subscription.expired",
      payload: { subscriptionRef: "sub-1" },
    });
    expect(canceled.payloadHash).not.toBe(expired.payloadHash);
  });
});

describe("parseBillingEvent — payload hash stability", () => {
  test("every payload sample parses", async () => {
    expect(GOLDEN_PAYLOAD_HASHES.map((row) => row.type)).toEqual([...BILLING_EVENT_TYPES]);
    for (const row of GOLDEN_PAYLOAD_HASHES) {
      const result = await parseBillingEvent(
        eventOf({ type: row.type, source: row.source, payload: row.payload }),
      );
      expect(result.ok).toBe(true);
    }
  });

  test("payload hashes are stable bytes per event type", async () => {
    for (const row of GOLDEN_PAYLOAD_HASHES) {
      const result = await parseBillingEvent(
        eventOf({ type: row.type, source: row.source, payload: row.payload }),
      );
      if (!result.ok) throw new Error(`expected a parsed ${row.type} event`);
      expect(result.payloadHash).toBe(row.hash);
    }
  });

  test("every payload schema refuses an unknown key with its own name", async () => {
    for (const row of GOLDEN_PAYLOAD_HASHES) {
      expect(
        await rejected({
          type: row.type,
          source: row.source,
          payload: { ...row.payload, unexpected: true },
        }),
      ).toEqual({ ok: false, code: "payload", field: "unexpected" });
    }
  });
});
