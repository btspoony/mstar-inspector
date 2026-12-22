/**
 * Canonical public billing contract, version 1.
 *
 * The business runtime owns the commercial system of record. A
 * deployment-private adapter may translate provider events into this contract,
 * but only these generic, provider-free shapes cross the boundary: a versioned
 * envelope whose payload vocabulary is closed, and the catalog/lot/ledger
 * types every billing store shares.
 *
 * Pure: no D1 handle, no route, no provider knowledge. The zod wire schemas
 * and `parseBillingEvent` live in `./billing-wire` so this module stays
 * zod-free for SPA consumers.
 */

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

/**
 * Whether one paid subscription row still entitles its workspace at `atIso`.
 * A `past_due` row is covered only inside its pinned grace window; a
 * period-less operator override (all four provider-billing fields explicitly
 * null) is covered until replaced; every other status is covered only inside
 * its current billing period. THE rule shared by `creditEntitlementRefusal`
 * and the dashboard plan resolvers.
 */
export function isPaidRowEntitledAt(
  row: {
    payment_status: string;
    grace_until: string | null;
    current_period_end: string | null;
    subscription_ref?: string | null;
    catalog_version_id?: string | null;
    current_period_start?: string | null;
  },
  atIso: string,
): boolean {
  if (row.payment_status === "past_due") {
    return row.grace_until !== null && row.grace_until > atIso;
  }
  if (
    row.subscription_ref === null &&
    row.catalog_version_id === null &&
    row.current_period_start === null &&
    row.current_period_end === null
  ) {
    return true;
  }
  return row.current_period_end !== null && row.current_period_end > atIso;
}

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
 * The closed canonical event vocabulary. Top-Up purchase and refund are
 * gateway-owned financial facts; every other event keeps its own source.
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
  "credit.top_up_purchased",
  "credit.top_up_refunded",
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
  "credit.top_up_purchased": {
    purchaseRef: string;
    packId: string;
    packVersionId: string;
    quantity: number;
    amountCents: number;
  };
  /**
   * `amountCents` is the ORIGINAL purchase total, not the refunded amount;
   * `cumulativeAmountCents` is the cumulative refunded total after this event.
   */
  "credit.top_up_refunded": {
    purchaseRef: string;
    refundId: string;
    kind: "full" | "partial";
    amountCents: number;
    cumulativeAmountCents: number;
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
    livemode?: boolean;
    payload: BillingEventPayloads[T];
  };
}[BillingEventType];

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

export const BILLING_COMMAND_KINDS = Object.freeze([
  "subscription.checkout",
  "subscription.portal",
  "subscription.cancel",
  "credit.top_up_checkout",
] as const);

export type BillingGatewayCommandPayload =
  | { kind: "subscription.checkout"; planId: string; catalogVersionId: string }
  | { kind: "subscription.portal" }
  | { kind: "subscription.cancel"; atPeriodEnd: true }
  | {
      kind: "credit.top_up_checkout";
      packId: string;
      packVersionId: string;
      quantity: number;
    };

export type BillingGatewayCommandStatus = "pending" | "sent" | "failed";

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
