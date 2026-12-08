import { describe, expect, test } from "bun:test";
import {
  BILLING_EVENT_VERSION,
  BYOK_RATE_MAX_BPS,
  CREDIT_MICROS_PER_CREDIT,
  DEFAULT_BYOK_RATE_BPS,
  parseBillingEvent,
  type BillingEventPayloads,
  type BillingEventParseResult,
} from "../../src/contracts/billing";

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
