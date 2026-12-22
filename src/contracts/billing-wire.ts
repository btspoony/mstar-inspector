/**
 * Shared zod schemas for the three public billing wires: the inbound catalog
 * webhook, the inbound event intake and the signed browser handoff.
 *
 * Pure: no D1 handle, no route, no provider knowledge. zod lives only here on
 * the billing path; `./billing` stays zod-free for the SPA bundle.
 */
import { z } from "zod";
import {
  BILLING_EVENT_REJECTIONS,
  BILLING_EVENT_SOURCES,
  BILLING_EVENT_TYPES,
  type BillingEventEnvelope,
  type BillingEventPayload,
  type BillingEventPayloads,
  type BillingEventRejection,
  type BillingEventType,
  type BillingGatewayCommandPayload,
} from "./billing";
import { normalizeRfc3339 } from "./rfc3339";
import type {
  BillingCatalogApplyOutcome,
  BillingCatalogSnapshotInput,
} from "../store/billing-catalog";
import type { BillingEventOutcome } from "../store/billing-events";

export const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
/** Lowercase hex SHA-256 output: the only accepted signature spelling. */
export const BILLING_SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;

const MAX_ID_CHARS = 256;
const MAX_REASON_CHARS = 500;

const idString = z
  .string()
  .refine((value) => value.trim().length > 0 && value.length <= MAX_ID_CHARS);
/** Catalog ids keep the original raw 1..256 length rule without trimming. */
const catalogIdString = z.string().min(1).max(MAX_ID_CHARS);
const nonEmptyString = z.string().min(1);
const reasonString = z
  .string()
  .refine((value) => value.trim().length > 0 && value.length <= MAX_REASON_CHARS);
const hexSignature = z.string().regex(BILLING_SIGNATURE_PATTERN);
const base64url = z.string().regex(BASE64URL_PATTERN);

const RFC3339_ATOM = z.string().transform((value, ctx) => {
  const normalized = normalizeRfc3339(value);
  if (normalized === undefined) {
    ctx.addIssue({ code: "custom", message: "invalid RFC 3339 instant" });
    return z.NEVER;
  }
  return normalized;
});

function moneyAtLeast(min: number) {
  return z.number().refine((value) => Number.isSafeInteger(value) && value >= min);
}

const UTC_GENERATED_AT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

/**
 * Accept only a valid UTC ISO-8601 timestamp ending in `Z`. Offsets and
 * calendar roll-overs such as `2026-02-30T00:00:00Z` are refused before the
 * value reaches `normalizeRfc3339`.
 */
function normalizedUtcGeneratedAt(value: string): string | null {
  const match = UTC_GENERATED_AT.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  parsed.setUTCHours(hour, minute, second, 0);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day ||
    parsed.getUTCHours() !== hour ||
    parsed.getUTCMinutes() !== minute ||
    parsed.getUTCSeconds() !== second
  ) {
    return null;
  }
  return normalizeRfc3339(value) ?? null;
}

const utcGeneratedAt = z.string().transform((value, ctx) => {
  const normalized = normalizedUtcGeneratedAt(value);
  if (normalized === null) {
    ctx.addIssue({ code: "custom", message: "generatedAt must be a valid UTC timestamp" });
    return z.NEVER;
  }
  return normalized;
});

// Wire 1 — inbound catalog request and 200 response.

const BillingCatalogPlanSchema = z
  .strictObject({
    planId: catalogIdString,
    sku: catalogIdString,
    priceCents: moneyAtLeast(0).nullable(),
    currency: z.literal("USD"),
    billingPeriod: z.enum(["month", "year", "one_time"]),
    active: z.boolean(),
  })
  .superRefine((plan, ctx) => {
    if (plan.active && plan.priceCents === null) {
      ctx.addIssue({
        code: "custom",
        path: ["priceCents"],
        message: "an active plan needs a price",
      });
    }
    if (plan.planId === "free" && (plan.active !== true || plan.priceCents !== 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["planId"],
        message: "the free plan must be active and cost 0",
      });
    }
  });

const BillingCatalogPackSchema = z
  .strictObject({
    packId: catalogIdString,
    sku: catalogIdString,
    priceCents: moneyAtLeast(0).nullable(),
    currency: z.literal("USD"),
    billingPeriod: z.literal("one_time"),
    active: z.boolean(),
  })
  .superRefine((pack, ctx) => {
    if (pack.priceCents === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["priceCents"],
        message: "a pack price must be positive or null",
      });
    }
    if (pack.active && pack.priceCents === null) {
      ctx.addIssue({
        code: "custom",
        path: ["priceCents"],
        message: "an active pack needs a price",
      });
    }
  });

const BillingCatalogRequestShape = z
  .strictObject({
    version: z.literal(1),
    generatedAt: utcGeneratedAt,
    livemode: z.boolean().optional(),
    plans: z.array(BillingCatalogPlanSchema).min(1),
    packs: z.array(BillingCatalogPackSchema).optional(),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const plan of value.plans) {
      if (seen.has(plan.planId)) {
        ctx.addIssue({ code: "custom", path: ["plans"], message: "duplicate planId" });
        return;
      }
      seen.add(plan.planId);
    }
    const seenPacks = new Set<string>();
    for (const pack of value.packs ?? []) {
      if (seenPacks.has(pack.packId)) {
        ctx.addIssue({ code: "custom", path: ["packs"], message: "duplicate packId" });
        return;
      }
      seenPacks.add(pack.packId);
    }
  })
  .transform(
    (value): BillingCatalogSnapshotInput => ({
      version: 1,
      generatedAt: value.generatedAt,
      ...(value.livemode === undefined ? {} : { livemode: value.livemode }),
      plans: value.plans,
      ...(value.packs === undefined ? {} : { packs: value.packs }),
    }),
  );

export const BillingCatalogRequestSchema: z.ZodType<BillingCatalogSnapshotInput> =
  BillingCatalogRequestShape;

export const BillingCatalogResponseSchema = z.strictObject({
  ok: z.literal(true),
  generatedAt: RFC3339_ATOM,
  applied: moneyAtLeast(0),
  unchanged: moneyAtLeast(0),
  ignored: z.array(z.string()),
  catalogVersions: z.record(z.string(), z.string()),
  packVersions: z.record(z.string(), z.string()).optional(),
  ignoredPacks: z.array(z.string()).optional(),
});
export type BillingCatalogResponse = z.infer<typeof BillingCatalogResponseSchema>;

export function billingCatalogResponseBody(
  outcome: Extract<BillingCatalogApplyOutcome, { kind: "applied" | "replay" }>,
): BillingCatalogResponse {
  return {
    ok: true,
    generatedAt: outcome.generatedAt,
    applied: outcome.applied,
    unchanged: outcome.unchanged,
    ignored: outcome.ignored,
    catalogVersions: outcome.catalogVersions,
    ...(outcome.packVersions === undefined ? {} : { packVersions: outcome.packVersions }),
    ...(outcome.ignoredPacks === undefined ? {} : { ignoredPacks: outcome.ignoredPacks }),
  };
}

// Wire 2 — inbound canonical event envelope and receipt.

const SubscriptionPeriodPayloadSchema = z
  .strictObject({
    subscriptionRef: idString,
    planId: idString,
    periodStart: RFC3339_ATOM,
    periodEnd: RFC3339_ATOM,
    catalogVersionId: idString.nullable().optional(),
  })
  .transform(
    (payload): BillingEventPayloads["subscription.started"] => ({
      subscriptionRef: payload.subscriptionRef,
      planId: payload.planId,
      periodStart: payload.periodStart,
      periodEnd: payload.periodEnd,
      catalogVersionId: payload.catalogVersionId ?? null,
    }),
  );

const SubscriptionRefPayloadSchema = z.strictObject({ subscriptionRef: idString });

const RefundedPayloadSchema = z
  .strictObject({
    subscriptionRef: idString,
    periodStart: RFC3339_ATOM,
    refundId: idString,
    kind: z.enum(["full", "partial"]),
    amountCents: moneyAtLeast(1),
    cumulativeAmountCents: moneyAtLeast(1),
  })
  .transform(
    (payload): BillingEventPayloads["subscription.refunded"] => ({
      subscriptionRef: payload.subscriptionRef,
      periodStart: payload.periodStart,
      refundId: payload.refundId,
      kind: payload.kind,
      amountCents: payload.amountCents,
      cumulativeAmountCents: payload.cumulativeAmountCents,
    }),
  );

const CompGrantedPayloadSchema = z
  .strictObject({
    grantId: idString,
    amountMicros: moneyAtLeast(1),
    expiresAt: RFC3339_ATOM.nullable(),
    reason: reasonString,
  })
  .transform(
    (payload): BillingEventPayloads["credit.comp_granted"] => ({
      grantId: payload.grantId,
      amountMicros: payload.amountMicros,
      expiresAt: payload.expiresAt,
      reason: payload.reason,
    }),
  );

const PlanOverridePayloadSchema = z
  .strictObject({
    planId: idString,
    reason: reasonString,
    expiresAt: RFC3339_ATOM.nullable().optional(),
  })
  .transform(
    (payload): BillingEventPayloads["operator.plan_override"] => ({
      planId: payload.planId,
      reason: payload.reason,
      expiresAt: payload.expiresAt ?? null,
    }),
  );

const TopupPurchasedPayloadSchema = z
  .strictObject({
    purchaseRef: idString,
    packId: idString,
    packVersionId: idString,
    quantity: moneyAtLeast(1),
    amountCents: moneyAtLeast(1),
  })
  .transform(
    (payload): BillingEventPayloads["credit.top_up_purchased"] => ({
      purchaseRef: payload.purchaseRef,
      packId: payload.packId,
      packVersionId: payload.packVersionId,
      quantity: payload.quantity,
      amountCents: payload.amountCents,
    }),
  );

const TopupRefundedPayloadSchema = z
  .strictObject({
    purchaseRef: idString,
    refundId: idString,
    kind: z.enum(["full", "partial"]),
    amountCents: moneyAtLeast(1),
    cumulativeAmountCents: moneyAtLeast(1),
  })
  .transform(
    (payload): BillingEventPayloads["credit.top_up_refunded"] => ({
      purchaseRef: payload.purchaseRef,
      refundId: payload.refundId,
      kind: payload.kind,
      amountCents: payload.amountCents,
      cumulativeAmountCents: payload.cumulativeAmountCents,
    }),
  );

/**
 * One schema per event type. Typed as a complete mapped record over the closed
 * vocabulary, so adding an event type without its payload schema is a compile
 * error. Each transform rebuilds the payload literal in the fixed key order
 * `payload_hash` stores.
 */
const PAYLOAD_SCHEMAS: { [T in BillingEventType]: z.ZodType<BillingEventPayloads[T]> } = {
  "subscription.started": SubscriptionPeriodPayloadSchema,
  "subscription.renewed": SubscriptionPeriodPayloadSchema,
  "subscription.canceled": SubscriptionRefPayloadSchema,
  "subscription.past_due": SubscriptionRefPayloadSchema,
  "subscription.recovered": SubscriptionRefPayloadSchema,
  "subscription.expired": SubscriptionRefPayloadSchema,
  "subscription.refunded": RefundedPayloadSchema,
  "credit.comp_granted": CompGrantedPayloadSchema,
  "operator.plan_override": PlanOverridePayloadSchema,
  "credit.top_up_purchased": TopupPurchasedPayloadSchema,
  "credit.top_up_refunded": TopupRefundedPayloadSchema,
};

const eventVersion = z.union([z.literal(1), z.literal(2)]);
const eventSource = z.enum(BILLING_EVENT_SOURCES);

function envelopeBranch<T extends BillingEventType>(
  type: T,
  payload: z.ZodType<BillingEventPayloads[T]>,
) {
  return z.strictObject({
    version: eventVersion,
    type: z.literal(type),
    source: eventSource,
    sourceEventId: idString,
    workspaceId: idString,
    sequence: moneyAtLeast(1),
    occurredAt: RFC3339_ATOM,
    effectiveAt: RFC3339_ATOM,
    livemode: z.boolean().optional(),
    payload,
  });
}

/** Base envelope fields, checked before the typed payload union runs. */
const BillingEventBaseShape = z.strictObject({
  version: eventVersion,
  type: z.enum(BILLING_EVENT_TYPES),
  source: eventSource,
  sourceEventId: idString,
  workspaceId: idString,
  sequence: moneyAtLeast(1),
  occurredAt: RFC3339_ATOM,
  effectiveAt: RFC3339_ATOM,
  livemode: z.boolean().optional(),
  payload: z.unknown(),
});

const BillingEventTypedShape = z.discriminatedUnion("type", [
  envelopeBranch("subscription.started", PAYLOAD_SCHEMAS["subscription.started"]),
  envelopeBranch("subscription.renewed", PAYLOAD_SCHEMAS["subscription.renewed"]),
  envelopeBranch("subscription.canceled", PAYLOAD_SCHEMAS["subscription.canceled"]),
  envelopeBranch("subscription.past_due", PAYLOAD_SCHEMAS["subscription.past_due"]),
  envelopeBranch("subscription.recovered", PAYLOAD_SCHEMAS["subscription.recovered"]),
  envelopeBranch("subscription.expired", PAYLOAD_SCHEMAS["subscription.expired"]),
  envelopeBranch("subscription.refunded", PAYLOAD_SCHEMAS["subscription.refunded"]),
  envelopeBranch("credit.comp_granted", PAYLOAD_SCHEMAS["credit.comp_granted"]),
  envelopeBranch("operator.plan_override", PAYLOAD_SCHEMAS["operator.plan_override"]),
  envelopeBranch("credit.top_up_purchased", PAYLOAD_SCHEMAS["credit.top_up_purchased"]),
  envelopeBranch("credit.top_up_refunded", PAYLOAD_SCHEMAS["credit.top_up_refunded"]),
]).superRefine((event, ctx) => {
  const operatorOnly =
    event.type === "credit.comp_granted" || event.type === "operator.plan_override";
  if (operatorOnly && event.source !== "operator") {
    ctx.addIssue({
      code: "custom",
      path: ["source"],
      message: "only an operator event may mint Credits or override a plan",
    });
  }
  const gatewayOnly =
    event.type === "credit.top_up_purchased" || event.type === "credit.top_up_refunded";
  if (gatewayOnly && event.source !== "gateway") {
    ctx.addIssue({
      code: "custom",
      path: ["source"],
      message: "only a gateway event may record a Top-Up purchase or refund",
    });
  }
  if (
    (event.type === "subscription.started" || event.type === "subscription.renewed") &&
    event.payload.periodEnd <= event.payload.periodStart
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["payload", "periodEnd"],
      message: "periodEnd must be after periodStart",
    });
  }
  if (
    event.type === "subscription.refunded" &&
    event.payload.cumulativeAmountCents < event.payload.amountCents
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["payload", "cumulativeAmountCents"],
      message: "cumulativeAmountCents must cover amountCents",
    });
  }
});

/**
 * The base object runs first so a body with several envelope faults reports
 * the documented tier order even when its type has no matching union branch.
 */
const BillingEventEnvelopeShape = BillingEventBaseShape.pipe(BillingEventTypedShape);

export const BillingEventEnvelopeSchema: z.ZodType<BillingEventEnvelope> =
  BillingEventEnvelopeShape;

export const BillingEventReceiptSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("applied"), sequence: moneyAtLeast(1) }),
  z.strictObject({
    outcome: z.literal("deferred"),
    sequence: moneyAtLeast(1),
    dueAt: RFC3339_ATOM,
  }),
  z.strictObject({ outcome: z.literal("duplicate"), sequence: moneyAtLeast(1) }),
  z.strictObject({ outcome: z.literal("ignored_stale"), sequence: moneyAtLeast(1) }),
  z.strictObject({ outcome: z.literal("conflict") }),
  z.strictObject({
    outcome: z.literal("rejected"),
    code: z.enum(BILLING_EVENT_REJECTIONS),
    // The parser preserves an unknown key spelled "" as the field verbatim.
    field: z.string(),
  }),
  z.strictObject({ outcome: z.literal("refused") }),
]);
export type BillingEventReceipt = z.infer<typeof BillingEventReceiptSchema>;

/**
 * Outcome → HTTP status. A duplicate is a 200 (the sender's retry succeeded
 * vacuously), a conflict and a rejection are the sender's problem (409/400),
 * and a stale or deferred event was accepted and recorded, so it is a 200.
 */
export function statusOf(outcome: BillingEventOutcome): 200 | 400 | 409 | 500 {
  switch (outcome.kind) {
    case "applied":
    case "duplicate":
    case "deferred":
    case "ignored_stale":
      return 200;
    case "conflict":
      return 409;
    case "rejected":
      return 400;
    case "refused":
      return 500;
  }
}

/** The canonical answer: the outcome kind plus the event's own sequence. */
export function bodyOf(outcome: BillingEventOutcome): BillingEventReceipt {
  switch (outcome.kind) {
    case "applied":
      return { outcome: "applied", sequence: outcome.sequence };
    case "deferred":
      return { outcome: "deferred", sequence: outcome.sequence, dueAt: outcome.dueAt };
    case "duplicate":
      // The stored receipt's frozen position, so a sender can tell an exact
      // replay from a reordering without re-reading the inbox.
      return { outcome: "duplicate", sequence: outcome.sequence };
    case "ignored_stale":
      return { outcome: "ignored_stale", sequence: outcome.sequence };
    case "conflict":
      return { outcome: "conflict" };
    case "rejected":
      return { outcome: "rejected", code: outcome.code, field: outcome.field };
    case "refused":
      return { outcome: "refused" };
  }
}

export type BillingEventParseResult =
  | { ok: true; event: BillingEventEnvelope; payloadHash: string }
  | { ok: false; code: BillingEventRejection; field: string };

const MONEY_PAYLOAD_KEYS: Record<string, true> = {
  amountCents: true,
  cumulativeAmountCents: true,
  amountMicros: true,
};

type RejectionIssue = { tier: number; code: BillingEventRejection; field: string };

/** True when the raw input carries the payload as an object with this own key. */
function payloadHasOwnKey(raw: unknown, key: string): boolean {
  if (typeof raw !== "object" || raw === null || !("payload" in raw)) return false;
  const payload: unknown = raw.payload;
  return typeof payload === "object" && payload !== null && Object.hasOwn(payload, key);
}

/** Map one zod issue to the public rejection tier, code and field. */
function rejectionOfIssue(issue: z.core.$ZodIssue, raw: unknown): RejectionIssue {
  const path = issue.path;
  if (path.length === 0) {
    if (issue.code === "unrecognized_keys") {
      const key = issue.keys[0] ?? "event";
      if (key === "version") return { tier: 0, code: "version", field: key };
      if (key === "type") return { tier: 1, code: "type", field: key };
      if (key === "source") return { tier: 2, code: "source", field: key };
      if (key === "payload") return { tier: 4, code: "payload", field: key };
      return { tier: 3, code: "envelope", field: key };
    }
    return { tier: 3, code: "envelope", field: "event" };
  }

  const head = path[0];
  if (head === "payload") {
    if (issue.code === "unrecognized_keys") {
      const key = issue.keys[0] ?? "payload";
      // An unexpected key is a key-set fault, even when it is spelled like money.
      return { tier: 4, code: "payload", field: key };
    }
    if (path.length === 1) return { tier: 4, code: "payload", field: "payload" };
    const second = path[1];
    const key = typeof second === "string" ? second : String(second ?? "payload");
    const supplied = MONEY_PAYLOAD_KEYS[key] === true && payloadHasOwnKey(raw, key);
    return {
      tier: 4,
      code: supplied ? "money" : "payload",
      field: key,
    };
  }

  const key = typeof head === "string" ? head : String(head ?? "event");
  if (key === "version") return { tier: 0, code: "version", field: key };
  if (key === "type") return { tier: 1, code: "type", field: key };
  if (key === "source") return { tier: 2, code: "source", field: key };
  return { tier: 3, code: "envelope", field: key };
}

/** Tier-sorted rejection: a body with several faults reports the earliest one. */
function rejectionOf(issues: readonly z.core.$ZodIssue[], raw: unknown): {
  code: BillingEventRejection;
  field: string;
} {
  let best: RejectionIssue | null = null;
  for (const issue of issues) {
    const candidate = rejectionOfIssue(issue, raw);
    if (best === null || candidate.tier < best.tier) best = candidate;
  }
  if (best === null) return { code: "envelope", field: "event" };
  return { code: best.code, field: best.field };
}

const encoder = new TextEncoder();

/** Lowercase hex SHA-256 of the UTF-8 input (workerd + bun compatible). */
async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The canonical payload string. The type rides in the identity: the same
 * source event retyped is a conflict, not a duplicate. Payloads are rebuilt in
 * the schema transforms in a fixed key order and hold only scalars, so plain
 * `JSON.stringify` is deterministic.
 */
function canonicalPayload(type: BillingEventType, payload: BillingEventPayload): string {
  return JSON.stringify([type, payload]);
}

/**
 * Validate one inbound canonical event and hash its payload.
 *
 * Unknown envelope keys, unknown versions/types/sources, missing payload
 * fields, non-safe-integer money and non-RFC3339 instants are refused before
 * any write. `payload_hash` is the idempotency identity the inbox compares:
 * an identical replay hashes equal (no-op) and any changed field does not.
 */
export async function parseBillingEvent(raw: unknown): Promise<BillingEventParseResult> {
  const result = BillingEventEnvelopeSchema.safeParse(raw);
  if (!result.success) {
    const rejection = rejectionOf(result.error.issues, raw);
    return { ok: false, code: rejection.code, field: rejection.field };
  }
  const event = result.data;
  const payloadHash = await sha256Hex(canonicalPayload(event.type, event.payload));
  return { ok: true, event, payloadHash };
}

// Wire 3 — signed browser handoff.

export const BillingHandoffPayloadSchema = z.union([
  z.strictObject({
    version: z.literal(1),
    commandId: nonEmptyString,
    workspaceId: nonEmptyString,
    kind: z.literal("subscription.checkout"),
    planId: nonEmptyString,
    catalogVersionId: nonEmptyString,
    returnUrl: nonEmptyString,
    iat: moneyAtLeast(0),
    exp: moneyAtLeast(0),
    livemode: z.boolean().optional(),
  }),
  z.strictObject({
    version: z.literal(1),
    commandId: nonEmptyString,
    workspaceId: nonEmptyString,
    kind: z.literal("subscription.portal"),
    returnUrl: nonEmptyString,
    iat: moneyAtLeast(0),
    exp: moneyAtLeast(0),
    livemode: z.boolean().optional(),
  }),
  z.strictObject({
    version: z.literal(1),
    commandId: nonEmptyString,
    workspaceId: nonEmptyString,
    kind: z.literal("subscription.cancel"),
    atPeriodEnd: z.literal(true),
    returnUrl: nonEmptyString,
    iat: moneyAtLeast(0),
    exp: moneyAtLeast(0),
    livemode: z.boolean().optional(),
  }),
  z.strictObject({
    version: z.literal(1),
    commandId: nonEmptyString,
    workspaceId: nonEmptyString,
    kind: z.literal("credit.top_up_checkout"),
    packId: nonEmptyString,
    packVersionId: nonEmptyString,
    quantity: moneyAtLeast(1),
    returnUrl: nonEmptyString,
    iat: moneyAtLeast(0),
    exp: moneyAtLeast(0),
    livemode: z.boolean().optional(),
  }),
]);
export type BillingHandoffPayload = z.infer<typeof BillingHandoffPayloadSchema>;

export function buildBillingHandoffPayload(input: {
  commandId: string;
  workspaceId: string;
  command: BillingGatewayCommandPayload;
  returnUrl: string;
  iat: number;
  exp: number;
  livemode?: boolean;
}): BillingHandoffPayload {
  const { commandId, workspaceId, command, returnUrl, iat, exp, livemode } = input;
  const livemodeStamp = livemode === undefined ? {} : { livemode };
  switch (command.kind) {
    case "subscription.checkout":
      return {
        version: 1,
        commandId,
        workspaceId,
        kind: "subscription.checkout",
        planId: command.planId,
        catalogVersionId: command.catalogVersionId,
        returnUrl,
        iat,
        exp,
        ...livemodeStamp,
      };
    case "subscription.portal":
      return {
        version: 1,
        commandId,
        workspaceId,
        kind: "subscription.portal",
        returnUrl,
        iat,
        exp,
        ...livemodeStamp,
      };
    case "subscription.cancel":
      return {
        version: 1,
        commandId,
        workspaceId,
        kind: "subscription.cancel",
        atPeriodEnd: true,
        returnUrl,
        iat,
        exp,
        ...livemodeStamp,
      };
    case "credit.top_up_checkout":
      return {
        version: 1,
        commandId,
        workspaceId,
        kind: "credit.top_up_checkout",
        packId: command.packId,
        packVersionId: command.packVersionId,
        quantity: command.quantity,
        returnUrl,
        iat,
        exp,
        ...livemodeStamp,
      };
  }
}

export const BillingHandoffFormSchema = z.strictObject({
  payload: base64url,
  signature: hexSignature,
});

export const BillingHandoffRedirectSchema = z.strictObject({
  status: z.literal(303),
  location: z.string().regex(/^https:\/\//),
});
