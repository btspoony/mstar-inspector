import { describe, expect, test } from "bun:test";
import type { BillingCatalogPlan, BillingRead, ReviewUsage } from "../../src/spa/pages/data";
import { t } from "../../src/i18n";
import {
  billingActionLabels,
  deriveAllowanceSummary,
  deriveBillingActions,
  deriveBillingReturnNotice,
  derivePlanUsageView,
  deriveUsageBreakdown,
  nextUtcMonthStart,
} from "../../src/spa/pages/workspace-plan-usage-model";

const usage = (overrides: Partial<ReviewUsage> = {}): ReviewUsage => ({
  month: "2026-11",
  sharedReviews: 12,
  ownReviews: 3,
  sharedBot: "available",
  plan: { id: "pro", name: "Pro" },
  usageBreakdown: { sharedCreditsMicros: 1_500_000, ownCreditsMicros: 150_000 },
  quota: null,
  ...overrides,
});

const billing = (overrides: Partial<BillingRead> = {}): BillingRead => ({
  plan: { id: "pro", name: "Pro" },
  billingConfigured: true,
  subscription: {
    status: "active",
    paymentStatus: "current",
    currentPeriodStart: "2026-11-15T00:00:00.000Z",
    currentPeriodEnd: "2026-12-15T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    graceUntil: null,
  },
  credits: {
    balanceMicros: 6_850_000,
    reservedMicros: 200_000,
    includedRemainingMicros: 6_850_000,
  },
  pendingFreeGrant: null,
  lowBalanceWarningPercent: null,
  lots: [],
  ledger: [],
  ...overrides,
});

describe("derivePlanUsageView", () => {
  test("self-hosted wins first even with a commercial plan and billing read", () => {
    expect(
      derivePlanUsageView({
        deploymentMode: "self-hosted",
        planId: "pro",
        usage: usage({ plan: { id: "pro", name: "Pro" } }),
        billing: billing(),
      }),
    ).toEqual({ kind: "self-hosted" });
  });

  test("SaaS branches on live membership planId, never display name or usage payload plan id", () => {
    expect(
      derivePlanUsageView({
        deploymentMode: "saas",
        planId: "free",
        usage: usage({ plan: { id: "pro", name: "Pro" } }),
        billing: null,
      }).kind,
    ).toBe("free");
    expect(
      derivePlanUsageView({
        deploymentMode: "saas",
        planId: "unlimited",
        usage: usage({ plan: { id: "pro", name: "Pro" } }),
        billing: null,
      }),
    ).toEqual({ kind: "unlimited", planName: "Pro" });
    expect(
      derivePlanUsageView({
        deploymentMode: "saas",
        planId: "pro",
        usage: usage({ plan: { id: "free", name: "Free" } }),
        billing: null,
      }),
    ).toEqual({ kind: "metered", planName: "Free" });
    expect(
      derivePlanUsageView({
        deploymentMode: "saas",
        planId: "studio",
        usage: usage({ plan: { id: "studio", name: "Free" } }),
        billing: null,
      }),
    ).toEqual({ kind: "metered", planName: "Free" });
    expect(
      derivePlanUsageView({
        deploymentMode: "saas",
        planId: "custom",
        usage: usage({ plan: { id: "custom", name: "Unlimited" } }),
        billing: null,
      }),
    ).toEqual({ kind: "metered", planName: "Unlimited" });
  });

  test("missing/null membership planId fails closed to non-commercial view, never free or paid", () => {
    for (const planId of [null, undefined]) {
      expect(
        derivePlanUsageView({
          deploymentMode: "saas",
          planId,
          usage: usage({ plan: { id: "pro", name: "Pro" } }),
          billing: null,
        }),
      ).toEqual({ kind: "self-hosted" });
    }
  });
});

describe("deriveBillingActions", () => {
  const catalog: BillingCatalogPlan[] = [
    {
      id: "free",
      name: "Free",
      priceCents: 0,
      includedMembers: 5,
      includedCreditMicros: 100_000_000,
      creditsUnlimited: false,
      appsPerWorkspace: 0,
      sharedBotAllowed: false,
    },
    {
      id: "pro",
      name: "Pro",
      priceCents: 1200,
      includedMembers: 5,
      includedCreditMicros: 1_000_000_000,
      creditsUnlimited: false,
      appsPerWorkspace: 5,
      sharedBotAllowed: true,
    },
  ];

  test("checkoutOpen false hides checkout without touching portal or cancel", () => {
    const activePaid = billing();
    const metered = { kind: "metered", planName: "Pro" } as const;
    expect(
      deriveBillingActions({
        view: metered,
        subscription: activePaid.subscription,
        catalog,
        canManage: true,
        checkoutOpen: false,
      }),
    ).toEqual({ portal: true, cancel: true, checkout: null });
    expect(
      deriveBillingActions({
        view: metered,
        subscription: { ...activePaid.subscription, cancelAtPeriodEnd: true },
        catalog,
        canManage: true,
        checkoutOpen: false,
      }),
    ).toEqual({ portal: true, cancel: false, checkout: null });
    expect(
      deriveBillingActions({
        view: { kind: "free", planName: "Free" },
        subscription: activePaid.subscription,
        catalog,
        canManage: true,
        checkoutOpen: false,
      }).checkout,
    ).toBeNull();
    expect(
      deriveBillingActions({
        view: { kind: "free", planName: "Free" },
        subscription: activePaid.subscription,
        catalog,
        canManage: true,
        checkoutOpen: true,
      }).checkout,
    ).toEqual({ planId: "pro", planName: "Pro", priceCents: 1200 });
  });
});

describe("deriveAllowanceSummary", () => {
  test("splits available, reserved and actual used debits into one total", () => {
    const summary = deriveAllowanceSummary(usage(), billing());
    expect(summary).toEqual({
      availableMicros: 6_650_000,
      usedMicros: 1_650_000,
      reservedMicros: 200_000,
      totalMicros: 8_500_000,
      usedFraction: 1_650_000 / 8_500_000,
      reservedFraction: 200_000 / 8_500_000,
      exhausted: false,
      includedMicros: 6_850_000,
      extraMicros: 0,
      showComposition: false,
      warning: false,
    });
  });

  test("composition splits included and extra balance only when extra exists", () => {
    const mixed = deriveAllowanceSummary(
      usage(),
      billing({
        credits: { balanceMicros: 8_000_000, reservedMicros: 0, includedRemainingMicros: 5_000_000 },
      }),
    );
    expect(mixed.includedMicros).toBe(5_000_000);
    expect(mixed.extraMicros).toBe(3_000_000);
    expect(mixed.showComposition).toBe(true);

    const capped = deriveAllowanceSummary(
      usage(),
      billing({
        credits: { balanceMicros: 4_000_000, reservedMicros: 0, includedRemainingMicros: 6_000_000 },
      }),
    );
    expect(capped.includedMicros).toBe(4_000_000);
    expect(capped.extraMicros).toBe(0);
    expect(capped.showComposition).toBe(false);
  });

  test("warning compares used plus reserved share against the threshold unless exhausted", () => {
    const near = usage({
      usageBreakdown: { sharedCreditsMicros: 5_000_000, ownCreditsMicros: 0 },
    });
    const credits = {
      balanceMicros: 3_000_000,
      reservedMicros: 2_000_000,
      includedRemainingMicros: 3_000_000,
    };
    const warned = deriveAllowanceSummary(
      near,
      billing({ credits, lowBalanceWarningPercent: 80 }),
    );
    expect(warned.usedFraction + warned.reservedFraction).toBe(7_000_000 / 8_000_000);
    expect(warned.warning).toBe(true);
    expect(
      deriveAllowanceSummary(near, billing({ credits, lowBalanceWarningPercent: 90 })).warning,
    ).toBe(false);
    expect(
      deriveAllowanceSummary(near, billing({ credits, lowBalanceWarningPercent: null })).warning,
    ).toBe(false);

    const exhausted = deriveAllowanceSummary(
      near,
      billing({
        credits: { balanceMicros: 2_000_000, reservedMicros: 2_000_000, includedRemainingMicros: 2_000_000 },
        lowBalanceWarningPercent: 80,
      }),
    );
    expect(exhausted.exhausted).toBe(true);
    expect(exhausted.warning).toBe(false);
  });

  test("warning compares the exact consumed share at equality and just below", () => {
    const atThreshold = deriveAllowanceSummary(
      usage({ usageBreakdown: { sharedCreditsMicros: 7_000_000, ownCreditsMicros: 0 } }),
      billing({
        credits: {
          balanceMicros: 3_000_000,
          reservedMicros: 1_000_000,
          includedRemainingMicros: 3_000_000,
        },
        lowBalanceWarningPercent: 80,
      }),
    );
    expect(atThreshold.usedMicros + atThreshold.reservedMicros).toBe(8_000_000);
    expect(atThreshold.totalMicros).toBe(10_000_000);
    expect(atThreshold.usedFraction + atThreshold.reservedFraction).toBeLessThan(0.8);
    expect(atThreshold.warning).toBe(true);

    const justBelow = deriveAllowanceSummary(
      usage({ usageBreakdown: { sharedCreditsMicros: 7_000_000, ownCreditsMicros: 0 } }),
      billing({
        credits: {
          balanceMicros: 3_000_000,
          reservedMicros: 999_999,
          includedRemainingMicros: 3_000_000,
        },
        lowBalanceWarningPercent: 80,
      }),
    );
    expect(justBelow.usedMicros + justBelow.reservedMicros).toBe(7_999_999);
    expect(justBelow.totalMicros).toBe(10_000_000);
    expect(justBelow.warning).toBe(false);
  });

  test("reservations cannot push available below zero or fractions past one", () => {
    const summary = deriveAllowanceSummary(
      usage({ usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 0 } }),
      billing({
        credits: { balanceMicros: 0, reservedMicros: 500_000, includedRemainingMicros: 0 },
      }),
    );
    expect(summary.availableMicros).toBe(0);
    expect(summary.totalMicros).toBe(500_000);
    expect(summary.usedFraction).toBe(0);
    expect(summary.reservedFraction).toBe(1);
    expect(summary.exhausted).toBe(true);
  });

  test("zero available Credits is exhausted even before any activity", () => {
    const summary = deriveAllowanceSummary(
      usage({ usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 0 } }),
      billing({
        credits: { balanceMicros: 0, reservedMicros: 0, includedRemainingMicros: 0 },
      }),
    );
    expect(summary.totalMicros).toBe(0);
    expect(summary.exhausted).toBe(true);
  });
});

describe("deriveUsageBreakdown", () => {
  test("Free shows own count and real own credits, never shared credits", () => {
    const model = deriveUsageBreakdown(
      { kind: "free", planName: "Free" },
      usage({ sharedBot: "not-in-plan", usageBreakdown: { sharedCreditsMicros: 9_000_000, ownCreditsMicros: 40_000 } }),
    );
    expect(model.showCredits).toBe(true);
    expect(model.showTooltip).toBe(true);
    expect(model.shared).toEqual({
      status: "not-in-plan",
      available: false,
      count: null,
      creditsMicros: null,
      showHint: true,
    });
    expect(model.own).toEqual({ count: 3, creditsMicros: 40_000 });
  });

  test("Pro shows both rows and the accounting tooltip; not-designated hides only shared", () => {
    const available = deriveUsageBreakdown({ kind: "metered", planName: "Pro" }, usage());
    expect(available.showCredits).toBe(true);
    expect(available.showTooltip).toBe(true);
    expect(available.shared).toEqual({
      status: "available",
      available: true,
      count: 12,
      creditsMicros: 1_500_000,
      showHint: false,
    });
    expect(available.own).toEqual({ count: 3, creditsMicros: 150_000 });

    const notDesignated = deriveUsageBreakdown(
      { kind: "metered", planName: "Pro" },
      usage({
        sharedBot: "not-designated",
        usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 150_000 },
      }),
    );
    expect(notDesignated.shared).toEqual({
      status: "not-designated",
      available: false,
      count: null,
      creditsMicros: null,
      showHint: true,
    });
    expect(notDesignated.own).toEqual({ count: 3, creditsMicros: 150_000 });
  });

  test("Unlimited keeps counts and drops every Credit amount", () => {
    const model = deriveUsageBreakdown(
      { kind: "unlimited", planName: "Unlimited" },
      usage(),
    );
    expect(model.showCredits).toBe(false);
    expect(model.showTooltip).toBe(false);
    expect(model.shared.count).toBe(12);
    expect(model.shared.creditsMicros).toBeNull();
    expect(model.own).toEqual({ count: 3, creditsMicros: null });
  });

  test("self-hosted carries no shared row and no credits", () => {
    const model = deriveUsageBreakdown({ kind: "self-hosted" }, usage());
    expect(model.showCredits).toBe(false);
    expect(model.showTooltip).toBe(false);
    expect(model.shared.count).toBeNull();
    expect(model.shared.creditsMicros).toBeNull();
    expect(model.own).toEqual({ count: 3, creditsMicros: null });
  });
});

describe("workspace-targeted subscription copy", () => {
  const checkout = { planId: "pro", planName: "Pro", priceCents: 1200 };

  test("manage, cancel and checkout labels name the workspace when given and fall back otherwise", () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const named = billingActionLabels(locale, "Acme Studio", checkout);
      expect(named.manage).toContain("Acme Studio");
      expect(named.cancel).toContain("Acme Studio");
      expect(named.checkout).toBe(
        locale === "zh_CN"
          ? "为「Acme Studio」升级至 Pro ($12.00/月)"
          : "Upgrade Acme Studio to Pro ($12.00/mo)",
      );
      expect(`${named.manage}${named.cancel}${named.checkout}`).not.toContain("{workspace}");

      const generic = billingActionLabels(locale, undefined, checkout);
      expect(generic.manage).toBe(t(locale, "workspace.billingManage"));
      expect(generic.cancel).toBe(t(locale, "workspace.billingCancel"));
      expect(generic.checkout).toBe(
        locale === "zh_CN" ? "订阅 Pro ($12.00/月)" : "Subscribe to Pro ($12.00/mo)",
      );
      expect(billingActionLabels(locale, undefined, null).checkout).toBeNull();
    }
    expect(
      billingActionLabels("zh_CN", "Test Free", { ...checkout, priceCents: 2000 }).checkout,
    ).toBe("为「Test Free」升级至 Pro ($20.00/月)");
    expect(billingActionLabels("zh_CN", "Acme Studio", checkout).manage).not.toBe(
      billingActionLabels("en", "Acme Studio", checkout).manage,
    );
  });

  test("billing return notices name the workspace for every return state and fall back cleanly", () => {
    const cases = [
      ["checkout_complete", "workspace.billingReturnCheckoutComplete"],
      ["portal_return", "workspace.billingReturnPortalReturn"],
      ["cancel_scheduled", "workspace.billingReturnCancelScheduled"],
      ["error", "workspace.billingReturnError"],
    ] as const;
    for (const locale of ["en", "zh_CN"] as const) {
      for (const [value, fallbackKey] of cases) {
        const notice = deriveBillingReturnNotice(locale, value, "Acme Studio");
        expect(notice).not.toBeNull();
        expect(notice?.message).toContain("Acme Studio");
        expect(notice?.message).not.toContain("{workspace}");
        expect(notice?.kind).toBe(value === "error" ? "error" : "success");
        expect(deriveBillingReturnNotice(locale, value)?.message).toBe(t(locale, fallbackKey));
      }
      expect(deriveBillingReturnNotice(locale, null, "Acme Studio")).toBeNull();
      expect(deriveBillingReturnNotice(locale, "__proto__", "Acme Studio")).toBeNull();
    }
  });
});

describe("nextUtcMonthStart", () => {
  test("advances within the year and rolls December over", () => {
    expect(nextUtcMonthStart("2026-11")).toBe("2026-12-01");
    expect(nextUtcMonthStart("2026-12")).toBe("2027-01-01");
    expect(nextUtcMonthStart("not-a-month")).toBe("not-a-month");
  });
});
