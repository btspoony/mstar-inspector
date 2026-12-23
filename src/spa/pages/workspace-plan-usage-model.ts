import { isFreeTierPlan } from "../../dashboard/entitlement";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import type { SpaBoot } from "../boot";
import type {
  BillingCatalogPack,
  BillingCatalogPlan,
  BillingRead,
  ReviewUsage,
} from "./data";

export function sortBillingPacks(packs: readonly BillingCatalogPack[]): BillingCatalogPack[] {
  return [...packs].sort((a, b) => a.sortOrder - b.sortOrder);
}

export function entryBillingPack(
  packs: readonly BillingCatalogPack[],
): BillingCatalogPack | null {
  let entry: BillingCatalogPack | null = null;
  for (const pack of packs) {
    if (entry === null || pack.creditMicros < entry.creditMicros) entry = pack;
  }
  return entry;
}

/** Per-100-Credit USD rate, e.g. `$25.60`, derived purely from pack catalog fields. */
export function per100CreditsRateLabel(pack: BillingCatalogPack): string {
  return `$${((pack.priceCents * 1_000_000) / pack.creditMicros).toFixed(2)}`;
}

/** Whole-percent savings against the smallest-creditMicros entry pack, or null when none. */
export function packSavingsPercent(
  pack: BillingCatalogPack,
  baseline: BillingCatalogPack,
): number | null {
  if (pack.priceCents * baseline.creditMicros >= baseline.priceCents * pack.creditMicros) return null;
  const pct = Math.round(
    (1 - (pack.priceCents / pack.creditMicros) / (baseline.priceCents / baseline.creditMicros)) * 100,
  );
  return pct > 0 ? pct : null;
}

const TOP_UP_ERROR_KEYS: Record<string, DictionaryKey> = {
  billing_checkout_closed: "workspace.topUpErrorCheckoutClosed",
  billing_subscription_past_due: "workspace.topUpErrorSubscriptionPastDue",
  billing_pack_not_sellable: "workspace.topUpErrorPackNotSellable",
  billing_topup_not_applicable: "workspace.topUpErrorNotApplicable",
  billing_gateway_unconfigured: "workspace.topUpErrorGatewayUnconfigured",
};

export function topUpCheckoutErrorKey(body: string): DictionaryKey {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      const code = parsed.error;
      if (typeof code === "string" && code in TOP_UP_ERROR_KEYS) return TOP_UP_ERROR_KEYS[code]!;
    }
  } catch {
    // Non-JSON body falls through to the generic localized checkout failure copy.
  }
  return "workspace.topUpCheckoutFailed";
}

/** The commercial face one workspace's Plan & Usage view renders. */
export type CommercialView =
  | { kind: "self-hosted" }
  | { kind: "unlimited"; planName: string }
  | { kind: "free"; planName: string }
  | { kind: "metered"; planName: string };

export function derivePlanUsageView(input: {
  deploymentMode: SpaBoot["deploymentMode"];
  planId: string | null | undefined;
  usage: ReviewUsage;
  billing: BillingRead | null;
}): CommercialView {
  const { deploymentMode, planId, usage } = input;
  if (deploymentMode === "self-hosted" || planId == null) return { kind: "self-hosted" };
  if (planId === "unlimited") return { kind: "unlimited", planName: usage.plan.name };
  if (isFreeTierPlan(planId)) return { kind: "free", planName: usage.plan.name };
  return { kind: "metered", planName: usage.plan.name };
}

export type CheckoutTarget = {
  planId: string;
  planName: string;
  priceCents: number;
};

export type BillingActions = {
  portal: boolean;
  cancel: boolean;
  checkout: CheckoutTarget | null;
};

/**
 * Which commercial controls the subscription state allows.
 *
 * Portal and cancel belong to an active paid subscription only. Checkout is
 * offered to a Free workspace with a sellable catalog plan, and to an expired
 * or refunded paid subscription for resubscription; an empty catalog (or a
 * failed/503 catalog read) yields no upgrade target.
 */
export function deriveBillingActions(input: {
  view: CommercialView;
  subscription: BillingRead["subscription"];
  catalog: BillingCatalogPlan[];
  canManage: boolean;
  checkoutOpen: boolean;
}): BillingActions {
  if (!input.canManage) return { portal: false, cancel: false, checkout: null };
  const metered = input.view.kind === "metered";
  const status = input.subscription.status;
  const portal = metered && status === "active";
  const cancel = portal && !input.subscription.cancelAtPeriodEnd;
  const canResubscribe = status === "expired" || status === "refunded";
  const needsPlan = input.view.kind === "free" || (metered && canResubscribe);
  const target = needsPlan
    ? (input.catalog.find((plan) => plan.id !== "free") ?? null)
    : null;
  return {
    portal,
    cancel,
    checkout:
      input.checkoutOpen && target !== null
        ? { planId: target.id, planName: target.name, priceCents: target.priceCents }
        : null,
  };
}

export function billingActionLabels(
  locale: Locale,
  workspaceName?: string,
  checkout?: CheckoutTarget | null,
): { manage: string; cancel: string; checkout: string | null } {
  const name = workspaceName?.trim() ?? "";
  let checkoutLabel: string | null = null;
  if (checkout != null) {
    const price = `$${(checkout.priceCents / 100).toFixed(2)}${t(locale, "workspace.billingMonthlySuffix")}`;
    checkoutLabel =
      name === ""
        ? t(locale, "workspace.billingSubscribeAction", { plan: checkout.planName, price })
        : t(locale, "workspace.billingSubscribeForWorkspace", {
            workspace: name,
            plan: checkout.planName,
            price,
          });
  }
  return {
    manage:
      name === ""
        ? t(locale, "workspace.billingManage")
        : t(locale, "workspace.billingManageForWorkspace", { workspace: name }),
    cancel:
      name === ""
        ? t(locale, "workspace.billingCancel")
        : t(locale, "workspace.billingCancelForWorkspace", { workspace: name }),
    checkout: checkoutLabel,
  };
}

const BILLING_RETURN_COPY = new Map<
  string,
  { kind: "success" | "error"; key: DictionaryKey; workspaceKey: DictionaryKey }
>([
  [
    "checkout_complete",
    {
      kind: "success",
      key: "workspace.billingReturnCheckoutComplete",
      workspaceKey: "workspace.billingReturnCheckoutCompleteForWorkspace",
    },
  ],
  [
    "portal_return",
    {
      kind: "success",
      key: "workspace.billingReturnPortalReturn",
      workspaceKey: "workspace.billingReturnPortalReturnForWorkspace",
    },
  ],
  [
    "cancel_scheduled",
    {
      kind: "success",
      key: "workspace.billingReturnCancelScheduled",
      workspaceKey: "workspace.billingReturnCancelScheduledForWorkspace",
    },
  ],
  [
    "error",
    {
      kind: "error",
      key: "workspace.billingReturnError",
      workspaceKey: "workspace.billingReturnErrorForWorkspace",
    },
  ],
]);

export function deriveBillingReturnNotice(
  locale: Locale,
  billing: string | null,
  workspaceName?: string,
): { kind: "success" | "error"; message: string } | null {
  if (billing === null) return null;
  const entry = BILLING_RETURN_COPY.get(billing);
  if (entry === undefined) return null;
  const name = workspaceName?.trim() ?? "";
  return {
    kind: entry.kind,
    message: name === "" ? t(locale, entry.key) : t(locale, entry.workspaceKey, { workspace: name }),
  };
}

export type AllowanceSummary = {
  /** Available Credits after active reservations. */
  availableMicros: number;
  usedMicros: number;
  reservedMicros: number;
  totalMicros: number;
  usedFraction: number;
  reservedFraction: number;
  exhausted: boolean;
  /** Available Credits backed by the plan-included balance. */
  includedMicros: number;
  /** Available Credits from extra sources (comp, top-up). */
  extraMicros: number;
  showComposition: boolean;
  warning: boolean;
};

/**
 * The allowance read is the canonical balance minus active holds, with the
 * month's actual consumed debits as the used slice and those three as the
 * displayed total. No count is multiplied by a rate.
 */
export function deriveAllowanceSummary(
  usage: ReviewUsage,
  billing: BillingRead,
): AllowanceSummary {
  const usedMicros =
    usage.usageBreakdown.sharedCreditsMicros + usage.usageBreakdown.ownCreditsMicros;
  const reservedMicros = billing.credits.reservedMicros;
  const availableMicros = Math.max(0, billing.credits.balanceMicros - reservedMicros);
  const totalMicros = availableMicros + reservedMicros + usedMicros;
  const usedFraction = totalMicros > 0 ? Math.min(1, usedMicros / totalMicros) : 0;
  const reservedFraction =
    totalMicros > 0 ? Math.min(1 - usedFraction, reservedMicros / totalMicros) : 0;
  const exhausted = availableMicros === 0;
  const includedMicros = Math.min(
    billing.credits.balanceMicros,
    billing.credits.includedRemainingMicros,
  );
  const extraMicros = Math.max(
    0,
    billing.credits.balanceMicros - billing.credits.includedRemainingMicros,
  );
  const threshold = billing.lowBalanceWarningPercent;
  const warning =
    threshold !== null &&
    totalMicros > 0 &&
    !exhausted &&
    (BigInt(usedMicros) + BigInt(reservedMicros)) * 100n >=
      BigInt(threshold) * BigInt(totalMicros);
  return {
    availableMicros,
    usedMicros,
    reservedMicros,
    totalMicros,
    usedFraction,
    reservedFraction,
    exhausted,
    includedMicros,
    extraMicros,
    showComposition: extraMicros > 0,
    warning,
  };
}

export type UsageBreakdownModel = {
  showCredits: boolean;
  showTooltip: boolean;
  shared: {
    status: ReviewUsage["sharedBot"];
    available: boolean;
    count: number | null;
    creditsMicros: number | null;
    showHint: boolean;
  };
  own: {
    count: number;
    creditsMicros: number | null;
  };
};

export function deriveUsageBreakdown(
  view: CommercialView,
  usage: ReviewUsage,
): UsageBreakdownModel {
  const selfHosted = view.kind === "self-hosted";
  const unlimited = view.kind === "unlimited";
  const sharedAvailable = usage.sharedBot === "available";
  const showCredits = !selfHosted && !unlimited;
  const metered = view.kind === "metered";
  return {
    showCredits,
    showTooltip: !selfHosted && !unlimited,
    shared: {
      status: usage.sharedBot,
      available: sharedAvailable,
      count: selfHosted || !sharedAvailable ? null : usage.sharedReviews,
      creditsMicros:
        metered && sharedAvailable ? usage.usageBreakdown.sharedCreditsMicros : null,
      showHint: !selfHosted && !sharedAvailable,
    },
    own: {
      count: usage.ownReviews,
      creditsMicros: showCredits ? usage.usageBreakdown.ownCreditsMicros : null,
    },
  };
}

/** The UTC month after `YYYY-MM`, as the reset day the Free face states. */
export function nextUtcMonthStart(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (match === null) return month;
  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  if (monthNumber === 12) return `${year + 1}-01-01`;
  return `${year}-${String(monthNumber + 1).padStart(2, "0")}-01`;
}

export const TOP_UP_POLL_INTERVAL_MS = 3_000;
export const TOP_UP_POLL_TIMEOUT_MS = 30_000;

/** Best-effort per-workspace pre-checkout balance snapshot for return polling. */
export function writeTopUpBaselineSnapshot(
  workspaceRef: string | null | undefined,
  balanceMicros: number,
): void {
  if (!workspaceRef || !Number.isSafeInteger(balanceMicros) || balanceMicros < 0) return;
  try {
    window.sessionStorage?.setItem(`topup-baseline:${workspaceRef}`, String(balanceMicros));
  } catch {
    // Unavailable storage falls back to the first billing balance observed on return.
  }
}

export function readTopUpBaselineSnapshot(workspaceRef: string | null | undefined): number | null {
  if (!workspaceRef) return null;
  try {
    const raw = window.sessionStorage?.getItem(`topup-baseline:${workspaceRef}`);
    if (raw == null) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

export function clearTopUpBaselineSnapshot(workspaceRef: string | null | undefined): void {
  if (!workspaceRef) return;
  try {
    window.sessionStorage?.removeItem(`topup-baseline:${workspaceRef}`);
  } catch {
    // Unavailable storage already falls back to the first billing balance observed on return.
  }
}

/** Extracts the trailing PR number from a validated `from` path's `pr` query param. */
export function topUpReturnPrNumber(from: string): string | null {
  const queryIndex = from.indexOf("?");
  if (queryIndex === -1) return null;
  const hashIndex = from.indexOf("#", queryIndex);
  const query = from.slice(queryIndex + 1, hashIndex === -1 ? undefined : hashIndex);
  const pr = new URLSearchParams(query).get("pr");
  if (pr === null) return null;
  const tail = pr.split("/").filter((part) => part !== "").at(-1) ?? "";
  return /^\d+$/.test(tail) ? tail : null;
}
