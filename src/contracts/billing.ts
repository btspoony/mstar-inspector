/**
 * Canonical public billing contract, version 1.
 *
 * The business runtime owns the commercial system of record. A
 * deployment-private adapter may translate provider events into this contract,
 * but only these generic, provider-free shapes cross the boundary: a versioned
 * envelope whose payload vocabulary is closed, and the catalog/lot/ledger
 * types every billing store shares.
 *
 * Pure: no D1 handle, no route, no provider knowledge. Money is integer
 * micro-Credits (1 Credit = 1_000_000) and an amount outside the safe-integer
 * domain is refused rather than rounded.
 */
import { normalizeRfc3339 } from "./rfc3339";

/**
 * The version every NEW event is written with. It changes when a field's
 * MEANING changes, never for a new event type.
 */
export const BILLING_EVENT_VERSION = 2;
/**
 * The versions `parseBillingEvent` accepts. Version 1 is stored history: it
 * ordered one tenant's events as one stream, and only an exact replay of an
 * already-stored version-1 delivery may use it.
 */
export type BillingEventVersion = 1 | 2;

export function isBillingEventVersion(value: unknown): value is BillingEventVersion {
  return value === 1 || value === 2;
}

/** Micro-Credits per Credit. The only commercial denomination is Credits. */
export const CREDIT_MICROS_PER_CREDIT = 1_000_000;

/** The BYOK rate when no pinned version names one (0.05), in basis points. */
export const DEFAULT_BYOK_RATE_BPS = 500;

/** Inclusive upper bound of a stored BYOK rate (0.15), in basis points. */
export const BYOK_RATE_MAX_BPS = 1_500;

export const BILLING_EVENT_SOURCES = Object.freeze(["gateway", "operator", "system"] as const);
export type BillingEventSource = (typeof BILLING_EVENT_SOURCES)[number];

export const BILLING_SUBSCRIPTION_STATUSES = Object.freeze([
  "active",
  "canceled",
  "expired",
  "refunded",
] as const);
export type BillingSubscriptionStatus = (typeof BILLING_SUBSCRIPTION_STATUSES)[number];

/** `past_due` keeps `active` entitlement; it is a payment state, not a plan state. */
export const BILLING_PAYMENT_STATUSES = Object.freeze(["current", "past_due"] as const);
export type BillingPaymentStatus = (typeof BILLING_PAYMENT_STATUSES)[number];

export const BILLING_LOT_SOURCES = Object.freeze(["free", "subscription", "comp", "top_up"] as const);
export type BillingLotSource = (typeof BILLING_LOT_SOURCES)[number];

export const BILLING_ENTRY_KINDS = Object.freeze([
  "grant",
  "consume",
  "expire",
  "revoke",
  "adjust",
] as const);
export type BillingEntryKind = (typeof BILLING_ENTRY_KINDS)[number];

export const BILLING_HOLD_STATUSES = Object.freeze(["active", "consumed", "released"] as const);
export type BillingHoldStatus = (typeof BILLING_HOLD_STATUSES)[number];

/**
 * The closed canonical event vocabulary. Top-up purchase/refund is
 * deliberately absent from Phase 1.
 */
export const BILLING_EVENT_TYPES = Object.freeze([
  "subscription.started",
  "subscription.renewed",
  "subscription.canceled",
  "subscription.past_due",
  "subscription.recovered",
  "subscription.expired",
  "subscription.refunded",
  "credit.comp_granted",
  "operator.plan_override",
] as const);
export type BillingEventType = (typeof BILLING_EVENT_TYPES)[number];

/**
 * One payload shape per event type. `catalogVersionId` and the operator
 * override's `expiresAt` may be omitted; `parseBillingEvent` normalizes an
 * omitted (or explicitly `undefined`) optional field to `null` before hashing,
 * so the omitted and explicit-null forms are the same event.
 */
export type BillingEventPayloads = {
  "subscription.started": {
    subscriptionRef: string;
    planId: string;
    periodStart: string;
    periodEnd: string;
    catalogVersionId?: string | null;
  };
  "subscription.renewed": {
    subscriptionRef: string;
    planId: string;
    periodStart: string;
    periodEnd: string;
    catalogVersionId?: string | null;
  };
  "subscription.canceled": { subscriptionRef: string };
  "subscription.past_due": { subscriptionRef: string };
  "subscription.recovered": { subscriptionRef: string };
  "subscription.expired": { subscriptionRef: string };
  /**
   * `subscriptionRef` + `periodStart` name the exact paid period being
   * refunded, so a refund that arrives for a subscription or a period the
   * tenant has since moved past is recognised as stale instead of being
   * applied to what replaced it.
   */
  "subscription.refunded": {
    subscriptionRef: string;
    periodStart: string;
    refundId: string;
    kind: "full" | "partial";
    amountCents: number;
    cumulativeAmountCents: number;
  };
  "credit.comp_granted": {
    grantId: string;
    amountMicros: number;
    expiresAt: string | null;
    reason: string;
  };
  "operator.plan_override": {
    planId: string;
    reason: string;
    expiresAt?: string | null;
  };
};
export type BillingEventPayload = BillingEventPayloads[BillingEventType];

/**
 * A validated envelope. The mapping keeps `type` and `payload` correlated, so
 * a caller that switches on `type` reads the matching payload fields.
 */
export type BillingEventEnvelope = {
  [T in BillingEventType]: {
    version: BillingEventVersion;
    source: BillingEventSource;
    sourceEventId: string;
    workspaceId: string;
    sequence: number;
    type: T;
    occurredAt: string;
    effectiveAt: string;
    payload: BillingEventPayloads[T];
  };
}[BillingEventType];

export type BillingEventParseResult =
  | { ok: true; event: BillingEventEnvelope; payloadHash: string }
  | { ok: false; code: BillingEventRejection; field: string };

export const BILLING_EVENT_REJECTIONS = Object.freeze([
  "version",
  "type",
  "source",
  "envelope",
  "payload",
  "money",
] as const);
export type BillingEventRejection = (typeof BILLING_EVENT_REJECTIONS)[number];

/** One frozen commercial term snapshot, pinned by a subscription period. */
export type BillingCatalogVersion = {
  id: string;
  planId: string;
  effectiveFrom: string;
  /** NULL means pricing is not configured; 0 is a real free price. */
  priceCents: number | null;
  includedMembers: number;
  /** The resolved App capability: Free is 0, NULL is genuinely uncapped. */
  appsPerWorkspace: number | null;
  /** The shared-bot capability frozen with the terms, never a live setting. */
  sharedBotAllowed: boolean;
  /** NULL together with `creditsUnlimited` is the legacy non-commercial state. */
  includedCreditMicros: number | null;
  creditsUnlimited: boolean;
  rpPerCredit: number;
  byokRateBps: number;
  createdAt: string;
};

/** One spendable grant. `id` is the deterministic grant identity. */
export type CreditLot = {
  id: string;
  workspaceId: string;
  source: BillingLotSource;
  grantedMicros: number;
  remainingMicros: number;
  /** NULL never expires; FEFO sorts non-expiring lots last. */
  expiresAt: string | null;
  sequence: number;
  catalogVersionId: string | null;
  sourceRef: string | null;
  createdAt: string;
};

/** One append-only ledger entry. `amountMicros` is signed; 0 is a zero-rate spend. */
export type CreditEntry = {
  id: string;
  workspaceId: string;
  /** Null only on a zero-amount consumption: nothing was allocated. */
  lotId: string | null;
  kind: BillingEntryKind;
  amountMicros: number;
  /** Set together on a consumption, referencing the RP usage fact. */
  reviewId: string | null;
  seq: number | null;
  executionToken: string | null;
  catalogVersionId: string | null;
  createdAt: string;
};

/** The single pre-start reservation of one review execution. */
export type CreditHold = {
  /** Also the durable attempt identity: one hold per execution, replay-safe. */
  executionToken: string;
  workspaceId: string;
  /** Zero for a zero-rate BYOK preflight; never negative. */
  amountMicros: number;
  status: BillingHoldStatus;
  catalogVersionId: string;
  reviewId: string | null;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
};

export const BILLING_COMMAND_KINDS = Object.freeze([
  "subscription.checkout",
  "subscription.portal",
  "subscription.cancel",
] as const);
export type BillingGatewayCommandKind = (typeof BILLING_COMMAND_KINDS)[number];

export type BillingGatewayCommandPayload =
  | { kind: "subscription.checkout"; planId: string; catalogVersionId: string }
  | { kind: "subscription.portal" }
  | { kind: "subscription.cancel"; atPeriodEnd: true };

export type BillingGatewayCommandStatus = "pending" | "sent" | "failed";

/** A command persisted before it is sent; a retry reuses `commandId`. */
export type BillingGatewayCommand = {
  commandId: string;
  workspaceId: string;
  payload: BillingGatewayCommandPayload;
  status: BillingGatewayCommandStatus;
  /** Canonical JSON response body once the gateway answered, else NULL. */
  response: string | null;
  createdAt: string;
  updatedAt: string;
};

/** A rebuildable read model for display and reconstruction, never enforcement. */
export type WorkspaceBillingProjection = {
  workspaceId: string;
  planId: string;
  subscriptionStatus: BillingSubscriptionStatus;
  paymentStatus: BillingPaymentStatus;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  graceUntil: string | null;
  catalogVersionId: string | null;
  balanceMicros: number;
  reservedMicros: number;
  includedRemainingMicros: number;
  updatedAt: string;
};

const ENVELOPE_KEYS = Object.freeze([
  "version",
  "source",
  "sourceEventId",
  "workspaceId",
  "sequence",
  "type",
  "occurredAt",
  "effectiveAt",
  "payload",
] as const);

type PayloadKeys = { required: readonly string[]; optional?: readonly string[] };

/**
 * The exact payload keys per type. Typed as a complete record over the closed
 * vocabulary, so adding an event type without its key list is a compile error.
 * An optional key is accepted omitted, absent-because-undefined or explicit;
 * every form normalizes to `null` before the payload is hashed.
 */
const PAYLOAD_KEYS: Record<BillingEventType, PayloadKeys> = {
  "subscription.started": {
    required: Object.freeze(["subscriptionRef", "planId", "periodStart", "periodEnd"]),
    optional: Object.freeze(["catalogVersionId"]),
  },
  "subscription.renewed": {
    required: Object.freeze(["subscriptionRef", "planId", "periodStart", "periodEnd"]),
    optional: Object.freeze(["catalogVersionId"]),
  },
  "subscription.canceled": { required: Object.freeze(["subscriptionRef"]) },
  "subscription.past_due": { required: Object.freeze(["subscriptionRef"]) },
  "subscription.recovered": { required: Object.freeze(["subscriptionRef"]) },
  "subscription.expired": { required: Object.freeze(["subscriptionRef"]) },
  "subscription.refunded": {
    required: Object.freeze([
      "subscriptionRef",
      "periodStart",
      "refundId",
      "kind",
      "amountCents",
      "cumulativeAmountCents",
    ]),
  },
  "credit.comp_granted": {
    required: Object.freeze(["grantId", "amountMicros", "expiresAt", "reason"]),
  },
  "operator.plan_override": {
    required: Object.freeze(["planId", "reason"]),
    optional: Object.freeze(["expiresAt"]),
  },
};

const MAX_ID_CHARS = 256;
const MAX_REASON_CHARS = 500;
const encoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_ID_CHARS;
}

function isIntAtLeast(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

/**
 * A timestamp reduced to its UTC ISO-8601 form, or null. Numeric offsets do
 * not sort as text against `Z`, so every stored instant (and therefore every
 * payload hash) is normalized once, here.
 */
function utcTime(value: unknown): string | null {
  return typeof value === "string" ? (normalizeRfc3339(value) ?? null) : null;
}

/** The first key that is missing or unexpected, or null when the set matches. */
function keyMismatch(
  raw: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): string | null {
  for (const key of required) if (!Object.hasOwn(raw, key)) return key;
  for (const key of Object.keys(raw)) {
    if (!required.includes(key) && !optional.includes(key)) return key;
  }
  return null;
}

function fail(code: BillingEventRejection, field: string): BillingEventParseResult {
  return { ok: false, code, field };
}

type PayloadResult =
  | { ok: true; payload: BillingEventPayload }
  | { ok: false; code: BillingEventRejection; field: string };

function payloadFail(code: BillingEventRejection, field: string): PayloadResult {
  return { ok: false, code, field };
}

/** Validate and normalize one payload against its type's exact key set. */
function parsePayload(type: BillingEventType, raw: Record<string, unknown>): PayloadResult {
  const keys = PAYLOAD_KEYS[type];
  const bad = keyMismatch(raw, keys.required, keys.optional);
  if (bad !== null) return payloadFail("payload", bad);

  switch (type) {
    case "subscription.started":
    case "subscription.renewed": {
      if (!isId(raw.subscriptionRef)) return payloadFail("payload", "subscriptionRef");
      if (!isId(raw.planId)) return payloadFail("payload", "planId");
      const periodStart = utcTime(raw.periodStart);
      if (periodStart === null) return payloadFail("payload", "periodStart");
      const periodEnd = utcTime(raw.periodEnd);
      if (periodEnd === null) return payloadFail("payload", "periodEnd");
      if (periodEnd <= periodStart) return payloadFail("payload", "periodEnd");
      const catalogVersionId = raw.catalogVersionId ?? null;
      if (!(catalogVersionId === null || isId(catalogVersionId))) {
        return payloadFail("payload", "catalogVersionId");
      }
      return {
        ok: true,
        payload: {
          subscriptionRef: raw.subscriptionRef,
          planId: raw.planId,
          periodStart,
          periodEnd,
          catalogVersionId,
        },
      };
    }
    case "subscription.canceled":
    case "subscription.past_due":
    case "subscription.recovered":
    case "subscription.expired": {
      if (!isId(raw.subscriptionRef)) return payloadFail("payload", "subscriptionRef");
      return { ok: true, payload: { subscriptionRef: raw.subscriptionRef } };
    }
    case "subscription.refunded": {
      if (!isId(raw.subscriptionRef)) return payloadFail("payload", "subscriptionRef");
      const periodStart = utcTime(raw.periodStart);
      if (periodStart === null) return payloadFail("payload", "periodStart");
      if (!isId(raw.refundId)) return payloadFail("payload", "refundId");
      if (raw.kind !== "full" && raw.kind !== "partial") {
        return payloadFail("payload", "kind");
      }
      if (!isIntAtLeast(raw.amountCents, 1)) return payloadFail("money", "amountCents");
      if (!isIntAtLeast(raw.cumulativeAmountCents, raw.amountCents)) {
        return payloadFail("money", "cumulativeAmountCents");
      }
      return {
        ok: true,
        payload: {
          subscriptionRef: raw.subscriptionRef,
          periodStart,
          refundId: raw.refundId,
          kind: raw.kind,
          amountCents: raw.amountCents,
          cumulativeAmountCents: raw.cumulativeAmountCents,
        },
      };
    }
    case "credit.comp_granted": {
      if (!isId(raw.grantId)) return payloadFail("payload", "grantId");
      if (!isIntAtLeast(raw.amountMicros, 1)) return payloadFail("money", "amountMicros");
      const expiresAt = raw.expiresAt === null ? null : utcTime(raw.expiresAt);
      if (raw.expiresAt !== null && expiresAt === null) {
        return payloadFail("payload", "expiresAt");
      }
      if (typeof raw.reason !== "string" || raw.reason.trim().length === 0) {
        return payloadFail("payload", "reason");
      }
      if (raw.reason.length > MAX_REASON_CHARS) return payloadFail("payload", "reason");
      return {
        ok: true,
        payload: {
          grantId: raw.grantId,
          amountMicros: raw.amountMicros,
          expiresAt,
          reason: raw.reason,
        },
      };
    }
    case "operator.plan_override": {
      if (!isId(raw.planId)) return payloadFail("payload", "planId");
      if (typeof raw.reason !== "string" || raw.reason.trim().length === 0) {
        return payloadFail("payload", "reason");
      }
      if (raw.reason.length > MAX_REASON_CHARS) return payloadFail("payload", "reason");
      const hasExpiry = raw.expiresAt !== null && raw.expiresAt !== undefined;
      const expiresAt = hasExpiry ? utcTime(raw.expiresAt) : null;
      if (hasExpiry && expiresAt === null) return payloadFail("payload", "expiresAt");
      return {
        ok: true,
        payload: { planId: raw.planId, reason: raw.reason, expiresAt },
      };
    }
  }
}

/** Lowercase hex SHA-256 of the UTF-8 input (workerd + bun compatible). */
async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The canonical payload string. The type rides in the identity: the same
 * source event retyped is a conflict, not a duplicate. Payload objects are
 * rebuilt above in a fixed key order and hold only scalars, so plain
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
  if (!isRecord(raw)) return fail("envelope", "event");
  const badKey = keyMismatch(raw, ENVELOPE_KEYS);
  if (badKey === "version" || badKey === "type" || badKey === "source" || badKey === "payload") {
    return fail(badKey, badKey);
  }
  if (badKey !== null) return fail("envelope", badKey);

  if (!isBillingEventVersion(raw.version)) return fail("version", "version");

  const type = raw.type;
  if (typeof type !== "string" || !(BILLING_EVENT_TYPES as readonly string[]).includes(type)) {
    return fail("type", "type");
  }
  const eventType = type as BillingEventType;

  const source = raw.source;
  if (
    typeof source !== "string" ||
    !(BILLING_EVENT_SOURCES as readonly string[]).includes(source)
  ) {
    return fail("source", "source");
  }
  // A gateway or system caller can never mint Credits or override a plan.
  const operatorOnly = eventType === "credit.comp_granted" || eventType === "operator.plan_override";
  if (operatorOnly && source !== "operator") return fail("source", "source");

  if (!isId(raw.sourceEventId)) return fail("envelope", "sourceEventId");
  if (!isId(raw.workspaceId)) return fail("envelope", "workspaceId");
  if (!isIntAtLeast(raw.sequence, 1)) return fail("envelope", "sequence");

  const occurredAt = utcTime(raw.occurredAt);
  if (occurredAt === null) return fail("envelope", "occurredAt");
  const effectiveAt = utcTime(raw.effectiveAt);
  if (effectiveAt === null) return fail("envelope", "effectiveAt");

  if (!isRecord(raw.payload)) return fail("payload", "payload");
  const parsed = parsePayload(eventType, raw.payload);
  if (!parsed.ok) return fail(parsed.code, parsed.field);

  const payloadHash = await sha256Hex(canonicalPayload(eventType, parsed.payload));
  return {
    ok: true,
    // The switch in `parsePayload` proves `payload` matches `eventType`.
    event: {
      version: raw.version,
      source: source as BillingEventSource,
      sourceEventId: raw.sourceEventId,
      workspaceId: raw.workspaceId,
      sequence: raw.sequence,
      type: eventType,
      occurredAt,
      effectiveAt,
      payload: parsed.payload,
    } as BillingEventEnvelope,
    payloadHash,
  };
}
