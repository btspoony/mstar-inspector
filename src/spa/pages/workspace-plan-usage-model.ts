import type { SpaBoot } from "../boot";
import type { BillingCatalogPlan, BillingRead, ReviewUsage } from "./data";

/** The commercial face one workspace's Plan & Usage view renders. */
export type CommercialView =
  | { kind: "self-hosted" }
  | { kind: "unlimited"; planName: string }
  | { kind: "free"; planName: string }
  | { kind: "metered"; planName: string };

export function derivePlanUsageView(input: {
  deploymentMode: SpaBoot["deploymentMode"];
  usage: ReviewUsage;
  billing: BillingRead | null;
}): CommercialView {
  const { deploymentMode, usage } = input;
  if (deploymentMode === "self-hosted") return { kind: "self-hosted" };
  if (usage.plan.id === "unlimited") return { kind: "unlimited", planName: usage.plan.name };
  if (usage.plan.id === "free") return { kind: "free", planName: usage.plan.name };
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
    showTooltip: metered,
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
