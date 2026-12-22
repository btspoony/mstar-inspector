import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Element as DomElement, Window } from "happy-dom";
import { t, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { WorkspacePlanUsage } from "../../src/spa/pages/WorkspacePlanUsage";
import { installDom } from "./dom";

const PATH = "http://localhost/dashboard/ws_acme/settings";
const BASE = "/dashboard/ws_acme";

type Call = { url: string; method: string; body: string };
type Handler = (call: Call) => Response | undefined;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const usagePayload = (overrides: Record<string, unknown> = {}) => ({
  month: "2026-11",
  sharedReviews: 12,
  ownReviews: 3,
  sharedBot: "available",
  plan: { id: "pro", name: "Pro" },
  usageBreakdown: { sharedCreditsMicros: 15_000_000, ownCreditsMicros: 1_500_000 },
  quota: null,
  ...overrides,
});

const billingPayload = (overrides: Record<string, unknown> = {}) => ({
  workspaceId: "ws_acme",
  plan: { id: "pro", name: "Pro" },
  subscription: {
    status: "active",
    paymentStatus: "current",
    currentPeriodStart: "2026-11-15T00:00:00.000Z",
    currentPeriodEnd: "2026-12-15T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    graceUntil: null,
  },
  credits: {
    balanceMicros: 83_500_000,
    reservedMicros: 5_000_000,
    includedRemainingMicros: 83_500_000,
  },
  lots: [
    {
      id: "lot-1",
      source: "subscription",
      grantedMicros: 100_000_000,
      remainingMicros: 83_500_000,
      expiresAt: "2026-12-15T00:00:00.000Z",
      createdAt: "2026-11-15T00:00:00.000Z",
    },
  ],
  ledger: [],
  updatedAt: "2026-11-16T00:00:00.000Z",
  ...overrides,
});

const catalogPayload = () => ({
  checkoutOpen: true,
  plans: [
    {
      id: "free",
      name: "Free",
      priceCents: 0,
      includedCreditMicros: 100_000_000,
      creditsUnlimited: false,
      includedMembers: 5,
      appsPerWorkspace: 0,
      sharedBotAllowed: false,
    },
    {
      id: "pro",
      name: "Pro",
      priceCents: 1200,
      includedCreditMicros: 1_000_000_000,
      creditsUnlimited: false,
      includedMembers: 5,
      appsPerWorkspace: null,
      sharedBotAllowed: true,
    },
  ],
});

function defaultHandler(
  options: {
    usage?: Record<string, unknown>;
    billing?: Record<string, unknown>;
    catalog?: Response;
  } = {},
): (call: Call) => Response | undefined {
  return (call) => {
    if (call.url.endsWith("/api/settings/review-usage")) {
      return json(options.usage ?? usagePayload());
    }
    if (call.url.endsWith("/api/billing")) {
      return json(options.billing ?? billingPayload());
    }
    if (call.url.endsWith("/api/billing/catalog")) {
      return options.catalog ?? json({ error: "billing_catalog_unavailable" }, 503);
    }
    return undefined;
  };
}

async function click(win: Window, node: unknown): Promise<void> {
  if (node === null || typeof node !== "object" || !("dispatchEvent" in node)) return;
  const target = node as DomElement;
  await act(async () => {
    target.dispatchEvent(
      new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as never,
    );
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {});
  }
}

type FormSubmission = {
  method: string;
  action: string;
  inputs: Record<string, string>;
};

const VALID_HANDOFF = {
  commandId: "cmd-1",
  handoffUrl: "https://billing.example/handoff",
  payload: "eyJ2ZXJzaW9uIjoxLCJraW5kIjoic3Vic2NyaXB0aW9uLnBvcnRhbCJ9",
  signature: "a".repeat(64),
};

const handoffJson = (overrides: Record<string, unknown> = {}): Response =>
  json({ ...VALID_HANDOFF, ...overrides });

async function mount(options: {
  locale?: Locale;
  deploymentMode?: SpaBoot["deploymentMode"];
  planId?: string | null;
  canManage?: boolean;
  workspaceName?: string;
  respond?: Handler;
  url?: string;
}) {
  const locale = options.locale ?? "en";
  const deploymentMode = options.deploymentMode ?? "saas";
  const { win, cleanup } = installDom(options.url ?? PATH);
  (win as unknown as { __BOOT__?: SpaBoot }).__BOOT__ = {
    locale,
    login: "dana",
    name: "Dana",
    workspaceRef: "ws_acme",
    deploymentMode,
    memberships: [{ id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }],
  };
  const calls: Call[] = [];
  const submissions: FormSubmission[] = [];
  const history = { replaced: [] as string[], pushed: 0 };
  const realReplaceState = win.history.replaceState;
  const realPushState = win.history.pushState;
  win.history.replaceState = (...args: Parameters<typeof realReplaceState>) => {
    if (typeof args[2] === "string") history.replaced.push(args[2]);
    realReplaceState.apply(win.history, args);
  };
  win.history.pushState = (...args: Parameters<typeof realPushState>) => {
    history.pushed += 1;
    realPushState.apply(win.history, args);
  };
  const realFetch = globalThis.fetch;
  const realSubmit = win.HTMLFormElement.prototype.submit;
  win.HTMLFormElement.prototype.submit = function recordSubmit(this: HTMLFormElement) {
    const inputs: Record<string, string> = {};
    for (const input of this.querySelectorAll("input")) {
      if (input.name !== "") inputs[input.name] = input.value;
    }
    submissions.push({
      method: this.method.toUpperCase(),
      action: this.action,
      inputs,
    });
  };
  const handler = options.respond ?? defaultHandler();
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      body: String(init?.body ?? ""),
    };
    calls.push(call);
    const response = handler(call);
    if (response !== undefined) return response;
    return json({ error: "unhandled" }, 404);
  }) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () =>
    root.render(
      createElement(WorkspacePlanUsage, {
        locale,
        deploymentMode,
        planId: options.planId === undefined ? "pro" : options.planId,
        canManage: options.canManage ?? true,
        workspaceName: options.workspaceName,
      }),
    ),
  );
  await flush();
  const node = container as unknown as DomElement;
  return {
    win,
    history,
    calls,
    submissions,
    node,
    text: () => node.textContent ?? "",
    buttonByText(label: string) {
      return [...node.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label) ?? null;
    },
    async close() {
      await act(async () => root.unmount());
      win.history.replaceState = realReplaceState;
      win.history.pushState = realPushState;
      win.HTMLFormElement.prototype.submit = realSubmit;
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

describe("WorkspacePlanUsage — commercial states", () => {
  test("Free shows plan/reset/allowance, shared-bot guidance and own-key credits without records", async () => {
    const view = await mount({
      locale: "zh_CN",
      planId: "free",
      respond: defaultHandler({
        usage: usagePayload({
          plan: { id: "free", name: "Free" },
          sharedBot: "not-in-plan",
          sharedReviews: 0,
          ownReviews: 640,
          usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 32_000_000 },
        }),
        billing: billingPayload({
          plan: { id: "free", name: "Free" },
          credits: { balanceMicros: 68_000_000, reservedMicros: 0, includedRemainingMicros: 68_000_000 },
        }),
      }),
    });
    try {
      const text = view.text();
      expect(text).toContain("Free");
      expect(text).toContain(t("zh_CN", "workspace.billingStatusActive"));
      expect(text).toContain(t("zh_CN", "workspace.planUsageResetOn", { date: "2026-12-01" }));
      expect(text).toContain(t("zh_CN", "workspace.planUsageAllowanceHeading"));
      expect(text).toContain("68.00 Credits");
      expect(text).toContain(t("zh_CN", "workspace.planUsageUsedOfTotal", { used: "32.00", total: "100.00" }));
      expect(text).toContain(t("zh_CN", "workspace.usageNotInPlan"));
      expect(text).toContain(t("zh_CN", "workspace.usageNotInPlanHint"));
      expect(text).toContain(t("zh_CN", "workspace.planUsageOwnLabel"));
      expect(text).toContain("640");
      expect(text).toContain("32.00 Credits");
      expect(text).not.toContain(t("zh_CN", "workspace.planUsageRecordsHeading"));
      expect(text).not.toContain(t("zh_CN", "workspace.billingLotsEmpty"));
      expect(text).not.toContain(t("zh_CN", "workspace.billingLedgerHeading"));
      expect(text).not.toContain(t("zh_CN", "workspace.billingManage"));
      expect(text).not.toContain(t("zh_CN", "workspace.billingCancel"));
      expect(text).not.toMatch(/\bRP\b/);
      expect(view.node.querySelector("details")).toBeNull();
      expect(view.node.querySelector('[data-slot="plan-usage-hero"]')).not.toBeNull();
      expect(view.node.querySelector('[data-slot="plan-usage-allowance"]')).not.toBeNull();
      expect(view.node.querySelector('[data-slot="plan-usage-breakdown"]')).not.toBeNull();
      expect(view.calls.some((call) => call.url.includes("/api/billing/ledger"))).toBe(false);
    } finally {
      await view.close();
    }
  });

  test("Free pending grant and lot rows stay out of the compact plan tab", async () => {
    const view = await mount({
      locale: "zh_CN",
      planId: "free",
      respond: defaultHandler({
        usage: usagePayload({
          plan: { id: "free", name: "Free" },
          sharedBot: "not-in-plan",
          sharedReviews: 0,
          ownReviews: 0,
          usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 0 },
        }),
        billing: billingPayload({
          plan: { id: "free", name: "Free" },
          credits: {
            balanceMicros: 100_000_000,
            reservedMicros: 0,
            includedRemainingMicros: 100_000_000,
          },
          lots: [],
          pendingFreeGrant: {
            amountMicros: 100_000_000,
            expiresAt: "2026-12-01T00:00:00.000Z",
          },
        }),
      }),
    });
    try {
      const text = view.text();
      expect(text).not.toContain(t("zh_CN", "workspace.billingPendingFreeGrant"));
      expect(text).not.toContain(t("zh_CN", "workspace.billingLotExpires"));
      expect(text).toContain("100.00 Credits");
      expect(text).not.toContain(t("zh_CN", "workspace.planUsageRecordsHeading"));
      expect(text).not.toContain(t("zh_CN", "workspace.planUsageLowBalance"));
      expect(text).not.toContain(t("zh_CN", "workspace.planUsageExhausted"));
      expect(text).not.toMatch(/\bRP\b/);
      expect(view.calls.some((call) => call.url.includes("/api/billing/ledger"))).toBe(false);
    } finally {
      await view.close();
    }
  });

  test("extra balance shows composition and configured low-balance warning only at threshold", async () => {
    const respond = (lowBalanceWarningPercent: number) =>
      defaultHandler({
        billing: billingPayload({
          credits: {
            balanceMicros: 100_000_000,
            reservedMicros: 5_000_000,
            includedRemainingMicros: 70_000_000,
          },
          lowBalanceWarningPercent,
        }),
      });
    const warned = await mount({ locale: "zh_CN", respond: respond(10) });
    try {
      const text = warned.text();
      expect(text).toContain(
        t("zh_CN", "workspace.planUsageComposition", {
          included: "70.00 Credits",
          extra: "30.00 Credits",
        }),
      );
      expect(text).toContain(t("zh_CN", "workspace.planUsageLowBalance"));
      expect(text).not.toContain(t("zh_CN", "workspace.planUsageExhausted"));
      expect(text).not.toMatch(/\bRP\b/);
    } finally {
      await warned.close();
    }

    const quiet = await mount({ locale: "zh_CN", respond: respond(90) });
    try {
      expect(quiet.text()).toContain(t("zh_CN", "workspace.planUsageComposition", {
        included: "70.00 Credits",
        extra: "30.00 Credits",
      }));
      expect(quiet.text()).not.toContain(t("zh_CN", "workspace.planUsageLowBalance"));
    } finally {
      await quiet.close();
    }
  });

  test("Free exhausted shows the error notice and suppresses the low-balance warning", async () => {
    const view = await mount({
      locale: "en",
      planId: "free",
      respond: defaultHandler({
        usage: usagePayload({
          plan: { id: "free", name: "Free" },
          sharedBot: "not-in-plan",
          sharedReviews: 0,
          ownReviews: 3,
          usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 100_000_000 },
        }),
        billing: billingPayload({
          plan: { id: "free", name: "Free" },
          credits: { balanceMicros: 0, reservedMicros: 0, includedRemainingMicros: 0 },
          lots: [],
          lowBalanceWarningPercent: 80,
        }),
      }),
    });
    try {
      const text = view.text();
      expect(text).toContain(t("en", "workspace.planUsageExhausted"));
      expect(text).not.toContain(t("en", "workspace.planUsageLowBalance"));
      expect(text).not.toMatch(/\bRP\b/);
    } finally {
      await view.close();
    }
  });

  test("Pro shows plan/status/period, manage + overflow, allowance, reserved note and usage rows without records", async () => {
    const view = await mount({ locale: "en" });
    try {
      const text = view.text();
      expect(text).toContain("Pro");
      expect(text).toContain(t("en", "workspace.billingStatusActive"));
      expect(text).toContain(
        t("en", "workspace.billingPeriodValue", { start: "2026-11-15", end: "2026-12-15" }),
      );
      expect(view.buttonByText(t("en", "workspace.billingManage"))).not.toBeNull();
      expect(view.node.querySelector('[data-slot="dropdown-menu-trigger"]')).not.toBeNull();
      expect(text).toContain("78.50 Credits");
      expect(text).toContain(t("en", "workspace.planUsageUsedOfTotal", { used: "16.50", total: "100.00" }));
      expect(text).toContain(
        t("en", "workspace.planUsageReservedNote", { amount: "5.00 Credits" }),
      );
      expect(text).toContain(t("en", "workspace.usageAvailable"));
      expect(text).toContain(t("en", "workspace.planUsageReviewCount", { count: 12 }));
      expect(text).toContain("15.00 Credits");
      expect(text).toContain(t("en", "workspace.planUsageReviewCount", { count: 3 }));
      expect(text).toContain("1.50 Credits");
      expect(text).not.toContain(t("en", "workspace.planUsageRecordsHeading"));
      expect(text).not.toContain(t("en", "workspace.billingLotsEmpty"));
      expect(text).not.toContain(t("en", "workspace.billingLedgerHeading"));
      expect(view.node.querySelectorAll('[data-slot="ledger-row"]')).toHaveLength(0);
      expect(text).not.toMatch(/\bRP\b/);
      expect(text).not.toMatch(/quota version|v2/i);
      expect(text).not.toMatch(/started reviews|published reviews/i);
      expect(view.node.querySelector("details")).toBeNull();
      expect(view.calls.some((call) => call.url.includes("/api/billing/ledger"))).toBe(false);
    } finally {
      await view.close();
    }
  });

  test("Pro exceptions are all visible without expanding anything", async () => {
    const view = await mount({
      locale: "en",
      respond: defaultHandler({
        billing: billingPayload({
          subscription: {
            status: "active",
            paymentStatus: "past_due",
            currentPeriodStart: "2026-11-15T00:00:00.000Z",
            currentPeriodEnd: "2026-12-31T00:00:00.000Z",
            cancelAtPeriodEnd: true,
            graceUntil: "2026-12-19T00:00:00.000Z",
          },
          credits: { balanceMicros: 0, reservedMicros: 500_000, includedRemainingMicros: 0 },
        }),
      }),
    });
    try {
      const text = view.text();
      expect(text).toContain(t("en", "workspace.billingPastDue", { date: "2026-12-19" }));
      expect(text).toContain(t("en", "workspace.billingCancelsAt", { date: "2026-12-31" }));
      expect(text).toContain(t("en", "workspace.planUsageExhausted"));
      expect(text).toContain(t("en", "workspace.planUsageReservedNote", { amount: "0.50 Credits" }));
      expect(text).toContain("0.00 Credits");
      expect(view.node.querySelector("details")).toBeNull();
    } finally {
      await view.close();
    }
  });

  test("Pro not-designated marks the shared row unavailable and keeps real own-key Credits", async () => {
    const view = await mount({
      locale: "zh_CN",
      respond: defaultHandler({
        usage: usagePayload({
          sharedBot: "not-designated",
          sharedReviews: 99,
          ownReviews: 4,
          usageBreakdown: { sharedCreditsMicros: 9_990_000, ownCreditsMicros: 700_000 },
        }),
      }),
    });
    try {
      const text = view.text();
      expect(text).toContain(t("zh_CN", "workspace.usageNotDesignated"));
      expect(text).toContain(t("zh_CN", "workspace.usageNotDesignatedHint"));
      expect(text).not.toContain("由你自有的 GitHub App 审查你的拉取请求");
      expect(t("zh_CN", "workspace.usageNotDesignatedHint")).toBe(
        "此平台尚未指定共享机器人。共享机器人由平台运营者指定；在此之前无法使用共享机器人审查。",
      );
      expect(t("zh_CN", "workspace.usageNotDesignatedHint")).not.toContain("GitHub App");
      expect(t("en", "workspace.usageNotDesignatedHint")).toBe(
        "No shared bot is designated on this platform. A platform operator designates it; until then shared-bot reviews are unavailable.",
      );
      expect(t("en", "workspace.usageNotDesignatedHint")).not.toContain("GitHub App");
      expect(text).toContain("4");
      expect(text).toContain("0.70 Credits");
      expect(text).not.toContain("99");
      expect(text).not.toContain("9.99 Credits");
      expect(text).toContain(t("zh_CN", "workspace.billingManage"));
    } finally {
      await view.close();
    }
  });

  test("Unlimited shows counts only — no Credits, allowance, period, controls or billing requests", async () => {
    const view = await mount({
      locale: "en",
      planId: "unlimited",
      respond: defaultHandler({
        usage: usagePayload({
          plan: { id: "pro", name: "Pro" },
          sharedReviews: 12,
          ownReviews: 3,
          usageBreakdown: { sharedCreditsMicros: 15_000_000, ownCreditsMicros: 1_500_000 },
        }),
      }),
    });
    try {
      const text = view.text();
      expect(text).toContain("Pro");
      expect(text).toContain(t("en", "workspace.planUsageNoLimit"));
      expect(text).toContain(t("en", "workspace.planUsageReviewCount", { count: 12 }));
      expect(text).toContain(t("en", "workspace.planUsageReviewCount", { count: 3 }));
      expect(text).not.toContain("Credits");
      expect(text).not.toContain("0.00");
      expect(text).not.toContain(t("en", "workspace.billingPeriodNone"));
      expect(text).not.toContain(t("en", "workspace.planUsageRecordsHeading"));
      expect(text).not.toContain(t("en", "workspace.billingLedgerHeading"));
      expect(text).not.toContain(t("en", "workspace.billingManage"));
      expect(view.node.querySelector('[data-slot="dropdown-menu-trigger"]')).toBeNull();
      expect(view.node.querySelector('[role="progressbar"]')).toBeNull();
      expect(view.calls.map((call) => call.url)).toEqual([`${BASE}/api/settings/review-usage`]);
    } finally {
      await view.close();
    }
  });

  test("live membership planId beats usage payload plan id for Free, and null fails closed without billing reads", async () => {
    const liveFree = await mount({
      locale: "en",
      planId: "free",
      respond: defaultHandler({ usage: usagePayload({ plan: { id: "pro", name: "Pro" } }) }),
    });
    try {
      expect(liveFree.text()).toContain(t("en", "workspace.planUsageResetOn", { date: "2026-12-01" }));
      expect(liveFree.node.querySelector('[data-slot="plan-usage-allowance"]')).not.toBeNull();
    } finally {
      await liveFree.close();
    }

    const missing = await mount({ locale: "en", planId: null });
    try {
      expect(missing.calls.some((call) => call.url.includes("/api/billing"))).toBe(false);
      expect(missing.text()).not.toContain("Credits");
      expect(missing.node.querySelector('[data-slot="plan-usage-allowance"]')).toBeNull();
    } finally {
      await missing.close();
    }
  });

  test("Self-hosted shows the own-bot count only and requests neither billing nor ledger", async () => {
    const view = await mount({
      locale: "zh_CN",
      deploymentMode: "self-hosted",
      respond: defaultHandler({
        usage: usagePayload({
          plan: { id: "unlimited", name: "Unlimited" },
          ownReviews: 80,
          sharedReviews: 3,
          sharedBot: "available",
        }),
      }),
    });
    try {
      const text = view.text();
      expect(text).toContain(t("zh_CN", "workspace.usageHeading"));
      expect(text).toContain(t("zh_CN", "workspace.usageOwnReviews"));
      expect(text).toContain("80");
      expect(text).not.toContain("Unlimited");
      expect(text).not.toContain(t("zh_CN", "workspace.planUsageSharedLabel"));
      expect(text).not.toContain("Credits");
      expect(text).not.toContain(t("zh_CN", "workspace.planUsageRecordsHeading"));
      expect(view.calls.map((call) => call.url)).toEqual([`${BASE}/api/settings/review-usage`]);
    } finally {
      await view.close();
    }
  });
});

describe("WorkspacePlanUsage — accounting tooltip", () => {
  test("the accounting tooltip opens on hover/focus/click, closes on Escape/blur/outside and avoids banned terms", async () => {
    const view = await mount({ locale: "en" });
    try {
      const trigger = () => view.buttonByText(t("en", "workspace.planUsageAccountingButton"));
      const tooltip = () => view.win.document.querySelector('[role="tooltip"]');
      expect(tooltip()).toBeNull();

      await act(async () => {
        trigger()?.dispatchEvent(new view.win.MouseEvent("mouseover", { bubbles: true }));
      });
      expect(tooltip()).not.toBeNull();
      expect(tooltip()?.textContent).toContain("reserved");
      expect(tooltip()?.textContent).not.toMatch(/\bRP\b/);
      expect(tooltip()?.textContent).not.toMatch(/quota version|v2|started reviews|published reviews/i);
      await act(async () => {
        trigger()?.parentElement?.dispatchEvent(new view.win.MouseEvent("mouseout", { bubbles: true }));
      });
      expect(tooltip()).toBeNull();

      await act(async () => {
        trigger()?.dispatchEvent(new view.win.FocusEvent("focusin", { bubbles: true }));
      });
      expect(tooltip()).not.toBeNull();
      await act(async () => {
        trigger()?.dispatchEvent(new view.win.FocusEvent("focusout", { bubbles: true }));
      });
      expect(tooltip()).toBeNull();

      await click(view.win, trigger());
      expect(tooltip()).not.toBeNull();
      await act(async () => {
        view.win.document.dispatchEvent(
          new view.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      });
      expect(tooltip()).toBeNull();

      await click(view.win, trigger());
      expect(tooltip()).not.toBeNull();
      await act(async () => {
        view.win.document.body.dispatchEvent(new view.win.MouseEvent("mousedown", { bubbles: true }));
      });
      expect(tooltip()).toBeNull();
    } finally {
      await view.close();
    }
  });

});

describe("WorkspacePlanUsage — billing return banner", () => {
  const CASES = [
    ["checkout_complete", "workspace.billingReturnCheckoutComplete"],
    ["portal_return", "workspace.billingReturnPortalReturn"],
    ["cancel_scheduled", "workspace.billingReturnCancelScheduled"],
    ["error", "workspace.billingReturnError"],
  ] as const;

  for (const [billing, key] of CASES) {
    test(`billing=${billing} strips foreign params before usage resolves and clears its own keys after the banner renders`, async () => {
      let searchDuringUsage = "";
      let hashDuringUsage = "";
      const respond = defaultHandler();
      const view = await mount({
        locale: "zh_CN",
        url: `${PATH}?session_id=sess_provider_1&sig=provider_signature&keep=1&billing=${billing}&code=provider_code&tab=plan-usage#records`,
        respond: (call) => {
          if (call.url.endsWith("/api/settings/review-usage")) {
            searchDuringUsage = window.location.search;
            hashDuringUsage = window.location.hash;
          }
          return respond(call);
        },
      });
      try {
        expect(searchDuringUsage).toBe(`?billing=${billing}&code=provider_code&tab=plan-usage`);
        expect(hashDuringUsage).toBe("#records");
        expect(view.text()).toContain(t("zh_CN", key));
        expect(view.win.location.search).toBe("?tab=plan-usage");
        expect(view.win.location.hash).toBe("#records");
        expect(view.win.location.pathname).toBe("/dashboard/ws_acme/settings");
        expect(view.history.replaced).toEqual([
          `/dashboard/ws_acme/settings?billing=${billing}&code=provider_code&tab=plan-usage#records`,
          "/dashboard/ws_acme/settings?tab=plan-usage#records",
        ]);
        expect(view.history.pushed).toBe(0);
        expect(view.text()).not.toContain("sess_provider_1");
        expect(view.text()).not.toContain("provider_signature");
      } finally {
        await view.close();
      }
    });
  }

  test("a return without foreign keys is rewritten once", async () => {
    const view = await mount({
      locale: "en",
      url: `${PATH}?billing=checkout_complete`,
    });
    try {
      expect(view.text()).toContain(t("en", "workspace.billingReturnCheckoutComplete"));
      expect(view.win.location.search).toBe("");
      expect(view.history.replaced).toEqual(["/dashboard/ws_acme/settings"]);
      expect(view.history.pushed).toBe(0);
    } finally {
      await view.close();
    }
  });

  test("a failed usage read keeps Inspector's keys until the retry shows the banner", async () => {
    let usageReads = 0;
    const base = defaultHandler();
    const view = await mount({
      locale: "en",
      url: `${PATH}?billing=checkout_complete&code=provider_code#records`,
      respond: (call) => {
        if (call.url.endsWith("/api/settings/review-usage")) {
          usageReads += 1;
          return usageReads === 1
            ? json({ error: "boom" }, 500)
            : json(usagePayload());
        }
        return base(call);
      },
    });
    try {
      expect(view.win.location.search).toBe("?billing=checkout_complete&code=provider_code");
      expect(view.text()).toContain(t("en", "common.loadFailed"));
      expect(view.text()).not.toContain(t("en", "workspace.billingReturnCheckoutComplete"));
      await click(view.win, view.buttonByText(t("en", "common.retry")));
      await flush();
      expect(view.text()).toContain(t("en", "workspace.billingReturnCheckoutComplete"));
      expect(view.win.location.search).toBe("");
      expect(view.win.location.hash).toBe("#records");
      expect(view.history.pushed).toBe(0);
    } finally {
      await view.close();
    }
  });

  test("foreign-only query parameters are stripped on mount with no banner", async () => {
    const view = await mount({
      locale: "en",
      url: `${PATH}?session_id=sess_provider_1&sig=provider_signature#records`,
    });
    try {
      for (const [, key] of CASES) expect(view.text()).not.toContain(t("en", key));
      expect(view.win.location.search).toBe("");
      expect(view.win.location.hash).toBe("#records");
      expect(view.win.location.pathname).toBe("/dashboard/ws_acme/settings");
      expect(view.history.replaced).toEqual(["/dashboard/ws_acme/settings#records"]);
      expect(view.history.pushed).toBe(0);
      expect(view.text()).not.toContain("sess_provider_1");
      expect(view.text()).not.toContain("provider_signature");
    } finally {
      await view.close();
    }
  });

  test("a self-hosted mount clears billing return keys without showing a banner", async () => {
    const view = await mount({
      locale: "en",
      deploymentMode: "self-hosted",
      url: `${PATH}?billing=checkout_complete&code=provider_code&sig=provider_signature#records`,
    });
    try {
      for (const [, key] of CASES) expect(view.text()).not.toContain(t("en", key));
      expect(view.win.location.search).toBe("");
      expect(view.win.location.hash).toBe("#records");
      expect(view.win.location.pathname).toBe("/dashboard/ws_acme/settings");
      expect(view.history.replaced).toEqual(["/dashboard/ws_acme/settings#records"]);
      expect(view.history.pushed).toBe(0);
      expect(view.text()).not.toContain("provider_signature");
    } finally {
      await view.close();
    }
  });

  test("a clean mount shows no return banner and leaves the URL untouched", async () => {
    const view = await mount({ locale: "en" });
    try {
      for (const [, key] of CASES) expect(view.text()).not.toContain(t("en", key));
      expect(view.win.location.search).toBe("");
      expect(view.history.replaced).toEqual([]);
      expect(view.history.pushed).toBe(0);
    } finally {
      await view.close();
    }
  });

  test("unknown billing values show no banner and clear the whole query", async () => {
    for (const billing of ["constructor", "__proto__", "toString"]) {
      const view = await mount({
        locale: "en",
        url: `${PATH}?billing=${billing}&session_id=sess_provider_1&keep=1`,
      });
      try {
        for (const [, key] of CASES) expect(view.text()).not.toContain(t("en", key));
        expect(view.win.location.search).toBe("");
        expect(view.text()).not.toContain(billing);
        expect(view.history.replaced.at(-1)).toBe("/dashboard/ws_acme/settings");
        expect(view.history.pushed).toBe(0);
      } finally {
        await view.close();
      }
    }
  });
});

describe("WorkspacePlanUsage — workspace-named copy", () => {
  const freeUsage = usagePayload({
    plan: { id: "free", name: "Free" },
    sharedBot: "not-in-plan",
    sharedReviews: 0,
    ownReviews: 0,
    usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 0 },
  });
  const freeBilling = billingPayload({
    plan: { id: "free", name: "Free" },
    credits: { balanceMicros: 50_000_000, reservedMicros: 0, includedRemainingMicros: 50_000_000 },
  });
  const freeRespond = () =>
    defaultHandler({ usage: freeUsage, billing: freeBilling, catalog: json(catalogPayload()) });

  test("PlanHero manage, cancel and checkout labels include the active workspace in EN and zh-CN", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const paid = await mount({
        locale,
        workspaceName: "Acme Studio",
        respond: defaultHandler({ catalog: json(catalogPayload()) }),
      });
      try {
        expect(
          paid.buttonByText(t(locale, "workspace.billingManageForWorkspace", { workspace: "Acme Studio" })),
        ).not.toBeNull();
        expect(paid.buttonByText(t(locale, "workspace.billingManage"))).toBeNull();

        const trigger = paid.node.querySelector('[data-slot="dropdown-menu-trigger"]') as DomElement;
        await act(async () => {
          trigger.dispatchEvent(
            new paid.win.PointerEvent("pointerdown", {
              bubbles: true,
              cancelable: true,
              button: 0,
              pointerType: "mouse",
            }) as never,
          );
        });
        const cancelLabel = t(locale, "workspace.billingCancelForWorkspace", { workspace: "Acme Studio" });
        const item = [...paid.win.document.querySelectorAll('[data-slot="dropdown-menu-item"]')].find(
          (node) => node.textContent?.trim() === cancelLabel,
        );
        expect(item).toBeDefined();
      } finally {
        await paid.close();
      }

      const free = await mount({ locale, planId: "free", workspaceName: "Acme Studio", respond: freeRespond() });
      try {
        expect(
          free.buttonByText(
            locale === "zh_CN"
              ? "为「Acme Studio」升级至 Pro ($12.00/月)"
              : "Upgrade Acme Studio to Pro ($12.00/mo)",
          ),
        ).not.toBeNull();
      } finally {
        await free.close();
      }
    }
  });

  test("billing return notices include the active workspace in EN and zh-CN", async () => {
    const cases = [
      ["checkout_complete", "workspace.billingReturnCheckoutCompleteForWorkspace"],
      ["portal_return", "workspace.billingReturnPortalReturnForWorkspace"],
      ["cancel_scheduled", "workspace.billingReturnCancelScheduledForWorkspace"],
      ["error", "workspace.billingReturnErrorForWorkspace"],
    ] as const;
    for (const locale of ["en", "zh_CN"] as const) {
      for (const [value, key] of cases) {
        const view = await mount({
          locale,
          workspaceName: "Acme Studio",
          url: `${PATH}?billing=${value}`,
        });
        try {
          expect(view.text()).toContain(t(locale, key, { workspace: "Acme Studio" }));
          expect(view.text()).not.toContain("{workspace}");
          expect(view.win.location.search).toBe("");
        } finally {
          await view.close();
        }
      }
    }
  });

  test("member behavior stays read-only when workspaceName is provided", async () => {
    const pro = await mount({ locale: "en", canManage: false, workspaceName: "Acme Studio" });
    try {
      expect(pro.node.querySelector('[data-slot="plan-usage-hero"]')).not.toBeNull();
      expect(pro.text()).not.toContain("Manage");
      expect(pro.node.querySelector('[data-slot="dropdown-menu-trigger"]')).toBeNull();
    } finally {
      await pro.close();
    }

    const free = await mount({
      locale: "zh_CN",
      planId: "free",
      canManage: false,
      workspaceName: "Acme Studio",
      respond: freeRespond(),
    });
    try {
      expect(free.buttonByText("为「Acme Studio」升级至 Pro ($12.00/月)")).toBeNull();
      expect(free.node.querySelector('[data-slot="plan-usage-hero"]')).not.toBeNull();
    } finally {
      await free.close();
    }
  });
});

describe("WorkspacePlanUsage — subscription commands", () => {
  test("an unsafe portal handoff never submits, and its retry reuses the same intent key", async () => {
    let portalAttempts = 0;
    const view = await mount({
      locale: "en",
      respond: (call) => {
        if (call.url.endsWith("/api/billing/subscription/portal")) {
          portalAttempts += 1;
          return portalAttempts === 1
            ? handoffJson({ handoffUrl: "javascript:alert(1)" })
            : handoffJson();
        }
        if (call.url.endsWith("/api/billing/subscription/cancel")) return handoffJson();
        if (call.url.endsWith("/api/settings/review-usage")) return json(usagePayload());
        if (call.url.endsWith("/api/billing")) return json(billingPayload());
        if (call.url.includes("/api/billing/ledger")) return json({ items: [], nextCursor: null });
        return undefined;
      },
    });
    try {
      await click(view.win, view.buttonByText(t("en", "workspace.billingManage")));
      await flush();
      expect(view.submissions).toEqual([]);
      expect(view.text()).toContain(t("en", "workspace.billingCommandFailed"));

      await click(view.win, view.buttonByText(t("en", "workspace.billingManage")));
      await flush();
      const posts = view.calls.filter((call) => call.method === "POST");
      expect(posts).toHaveLength(2);
      const [first, retry] = posts.map((call) => JSON.parse(call.body).intentKey);
      expect(retry).toBe(first as string);
      expect(view.submissions).toEqual([
        {
          method: "POST",
          action: VALID_HANDOFF.handoffUrl,
          inputs: { payload: VALID_HANDOFF.payload, signature: VALID_HANDOFF.signature },
        },
      ]);
      expect(view.node.querySelector("form[action]")).toBeNull();

      const trigger = view.node.querySelector('[data-slot="dropdown-menu-trigger"]') as DomElement;
      await act(async () => {
        trigger.dispatchEvent(
          new view.win.PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerType: "mouse",
          }) as never,
        );
      });
      await click(view.win, view.win.document.querySelector('[data-slot="dropdown-menu-item"]'));
      await flush();
      const cancel = view.calls.find((call) => call.url.endsWith("/api/billing/subscription/cancel"));
      expect(cancel).toBeDefined();
      const cancelBody = JSON.parse(cancel!.body) as { intentKey: string };
      expect(cancelBody.intentKey).not.toBe(first as string);
      expect(view.submissions).toHaveLength(2);
    } finally {
      await view.close();
    }
  });

  test("manage opens the portal with an intent key, and cancel posts at period end", async () => {
    let reads = 0;
    const view = await mount({
      locale: "en",
      respond: (call) => {
        if (call.url.endsWith("/api/billing/subscription/portal")) return handoffJson();
        if (call.url.endsWith("/api/billing/subscription/cancel")) return handoffJson();
        if (call.url.endsWith("/api/settings/review-usage")) return json(usagePayload());
        if (call.url.endsWith("/api/billing")) {
          reads += 1;
          return json(billingPayload());
        }
        if (call.url.includes("/api/billing/ledger")) return json({ items: [], nextCursor: null });
        return undefined;
      },
    });
    try {
      await click(view.win, view.buttonByText(t("en", "workspace.billingManage")));
      await flush();
      const posts = view.calls.filter((call) => call.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]!.url).toBe(`${BASE}/api/billing/subscription/portal`);
      expect(Object.keys(JSON.parse(posts[0]!.body) as Record<string, unknown>)).toEqual(["intentKey"]);
      expect(view.submissions).toEqual([
        {
          method: "POST",
          action: VALID_HANDOFF.handoffUrl,
          inputs: { payload: VALID_HANDOFF.payload, signature: VALID_HANDOFF.signature },
        },
      ]);

      const trigger = view.node.querySelector('[data-slot="dropdown-menu-trigger"]') as DomElement;
      await act(async () => {
        trigger.dispatchEvent(
          new view.win.PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerType: "mouse",
          }) as never,
        );
      });
      const item = view.win.document.querySelector('[data-slot="dropdown-menu-item"]');
      expect(item?.textContent).toContain(t("en", "workspace.billingCancel"));
      await click(view.win, item);
      await flush();
      const cancel = view.calls.find((call) => call.url.endsWith("/api/billing/subscription/cancel"));
      expect(cancel).toBeDefined();
      expect(JSON.parse(cancel!.body)).toEqual({ atPeriodEnd: true, intentKey: expect.any(String) });
      expect(view.submissions).toHaveLength(2);
      expect(view.submissions[1]).toEqual({
        method: "POST",
        action: VALID_HANDOFF.handoffUrl,
        inputs: { payload: VALID_HANDOFF.payload, signature: VALID_HANDOFF.signature },
      });
      expect(reads).toBe(1);
    } finally {
      await view.close();
    }
  });

  test("a plain member reads the Pro surface with no subscription controls", async () => {
    const view = await mount({ locale: "en", canManage: false });
    try {
      expect(view.text()).toContain("Pro");
      expect(view.text()).toContain("78.50 Credits");
      expect(view.buttonByText(t("en", "workspace.billingManage"))).toBeNull();
      expect(view.node.querySelector('[data-slot="dropdown-menu-trigger"]')).toBeNull();
    } finally {
      await view.close();
    }
  });
});

describe("WorkspacePlanUsage — catalog and checkout", () => {
  const freeUsage = usagePayload({
    plan: { id: "free", name: "Free" },
    sharedBot: "not-in-plan",
    sharedReviews: 0,
    ownReviews: 0,
    usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 0 },
  });
  const freeBilling = billingPayload({
    plan: { id: "free", name: "Free" },
    credits: { balanceMicros: 50_000_000, reservedMicros: 0, includedRemainingMicros: 50_000_000 },
    lots: [],
  });
  const subscribeLabel = (locale: Locale) =>
    locale === "zh_CN" ? "订阅 Pro ($12.00/月)" : "Subscribe to Pro ($12.00/mo)";

  test("Free shows the catalog upgrade CTA and checkout submits a signed handoff", async () => {
    const checkoutCalls: Call[] = [];
    const view = await mount({
      locale: "en",
      planId: "free",
      respond: (call) => {
        if (call.url.endsWith("/api/billing/subscription/checkout")) {
          checkoutCalls.push(call);
          return handoffJson();
        }
        if (call.url.endsWith("/api/settings/review-usage")) return json(freeUsage);
        if (call.url.endsWith("/api/billing")) return json(freeBilling);
        if (call.url.endsWith("/api/billing/catalog")) return json(catalogPayload());
        if (call.url.includes("/api/billing/ledger")) return json({ items: [], nextCursor: null });
        return undefined;
      },
    });
    try {
      const cta = view.buttonByText(subscribeLabel("en"));
      expect(cta).not.toBeNull();
      expect(view.buttonByText(t("en", "workspace.billingManage"))).toBeNull();
      await click(view.win, cta);
      await flush();
      expect(checkoutCalls).toHaveLength(1);
      expect(checkoutCalls[0]!.url).toBe(`${BASE}/api/billing/subscription/checkout`);
      const body = JSON.parse(checkoutCalls[0]!.body) as { planId: string; intentKey: string };
      expect(body.planId).toBe("pro");
      expect(typeof body.intentKey).toBe("string");
      expect(body.intentKey.length).toBeGreaterThan(0);
      expect(view.submissions).toEqual([
        {
          method: "POST",
          action: VALID_HANDOFF.handoffUrl,
          inputs: { payload: VALID_HANDOFF.payload, signature: VALID_HANDOFF.signature },
        },
      ]);
      expect(view.node.querySelector("form[action]")).toBeNull();
    } finally {
      await view.close();
    }
  });

  test("unconfigured billing skips the catalog and hides checkout", async () => {
    const view = await mount({
      locale: "en",
      planId: "free",
      respond: defaultHandler({
        usage: freeUsage,
        billing: { ...freeBilling, billingConfigured: false },
        catalog: json(catalogPayload()),
      }),
    });
    try {
      expect(view.calls.filter((call) => call.url.endsWith("/api/billing/catalog"))).toHaveLength(0);
      expect(view.buttonByText(subscribeLabel("en"))).toBeNull();
    } finally {
      await view.close();
    }
  });

  test("configured billing requests the catalog once", async () => {
    const view = await mount({
      locale: "en",
      planId: "free",
      respond: defaultHandler({
        usage: freeUsage,
        billing: { ...freeBilling, billingConfigured: true },
        catalog: json(catalogPayload()),
      }),
    });
    try {
      expect(view.calls.filter((call) => call.url.endsWith("/api/billing/catalog"))).toHaveLength(1);
    } finally {
      await view.close();
    }
  });

  test("legacy billing without billingConfigured requests the catalog once", async () => {
    const view = await mount({
      locale: "en",
      planId: "free",
      respond: defaultHandler({ usage: freeUsage, billing: freeBilling, catalog: json(catalogPayload()) }),
    });
    try {
      expect(view.calls.filter((call) => call.url.endsWith("/api/billing/catalog"))).toHaveLength(1);
    } finally {
      await view.close();
    }
  });

  test("a failed checkout retry reuses the same intent key and submits once it succeeds", async () => {
    let attempts = 0;
    const keys: string[] = [];
    const respond = (call: Call): Response | undefined => {
      if (call.url.endsWith("/api/billing/subscription/checkout")) {
        attempts += 1;
        const body = JSON.parse(call.body) as { intentKey: string };
        keys.push(body.intentKey);
        return attempts === 1
          ? json({ error: "billing_gateway_unavailable" }, 502)
          : handoffJson();
      }
      if (call.url.endsWith("/api/settings/review-usage")) return json(freeUsage);
      if (call.url.endsWith("/api/billing")) return json(freeBilling);
      if (call.url.endsWith("/api/billing/catalog")) return json(catalogPayload());
      if (call.url.includes("/api/billing/ledger")) return json({ items: [], nextCursor: null });
      return undefined;
    };
    const view = await mount({ locale: "en", planId: "free", respond });
    try {
      const cta = () => view.buttonByText(subscribeLabel("en"));
      await click(view.win, cta());
      await flush();
      expect(view.text()).toContain(t("en", "workspace.billingCommandFailed"));
      expect(view.submissions).toEqual([]);
      await click(view.win, cta());
      await flush();
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0] as string);
      expect(view.submissions).toHaveLength(1);
    } finally {
      await view.close();
    }
  });

  test("closed checkout hides the upgrade CTA while paid portal and cancel stay available", async () => {
    const free = await mount({
      locale: "en",
      planId: "free",
      respond: defaultHandler({
        usage: freeUsage,
        billing: freeBilling,
        catalog: json({ ...catalogPayload(), checkoutOpen: false }),
      }),
    });
    try {
      expect(free.buttonByText(subscribeLabel("en"))).toBeNull();
      expect(free.buttonByText(t("en", "workspace.billingManage"))).toBeNull();
    } finally {
      await free.close();
    }

    const paid = await mount({
      locale: "en",
      respond: (call) => {
        if (call.url.endsWith("/api/billing/subscription/portal")) return handoffJson();
        if (call.url.endsWith("/api/billing/subscription/cancel")) return handoffJson();
        if (call.url.endsWith("/api/settings/review-usage")) return json(usagePayload());
        if (call.url.endsWith("/api/billing")) return json(billingPayload());
        if (call.url.endsWith("/api/billing/catalog")) {
          return json({ ...catalogPayload(), checkoutOpen: false });
        }
        if (call.url.includes("/api/billing/ledger")) return json({ items: [], nextCursor: null });
        return undefined;
      },
    });
    try {
      const manage = paid.buttonByText(t("en", "workspace.billingManage"));
      expect(manage).not.toBeNull();
      await click(paid.win, manage);
      await flush();
      const trigger = paid.node.querySelector('[data-slot="dropdown-menu-trigger"]') as DomElement;
      await act(async () => {
        trigger.dispatchEvent(
          new paid.win.PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerType: "mouse",
          }) as never,
        );
      });
      await click(paid.win, paid.win.document.querySelector('[data-slot="dropdown-menu-item"]'));
      await flush();
      expect(paid.calls.some((call) => call.url.endsWith("/api/billing/subscription/portal"))).toBe(true);
      expect(paid.calls.some((call) => call.url.endsWith("/api/billing/subscription/cancel"))).toBe(true);
      expect(paid.submissions).toHaveLength(2);
    } finally {
      await paid.close();
    }
  });

  test("auto-hides the upgrade CTA when the catalog is empty or answers 503", async () => {
    for (const catalog of [
      json({ plans: [] }),
      json({ error: "billing_catalog_unavailable" }, 503),
    ]) {
      const view = await mount({
        locale: "en",
        planId: "free",
        respond: defaultHandler({ usage: freeUsage, billing: freeBilling, catalog }),
      });
      try {
        expect(view.buttonByText(subscribeLabel("en"))).toBeNull();
        const labels = [...view.node.querySelectorAll("button")].map(
          (entry) => entry.textContent ?? "",
        );
        expect(labels.some((label) => label.includes("Subscribe"))).toBe(false);
      } finally {
        await view.close();
      }
    }
  });

  test("gates portal, cancel and checkout on subscription status", async () => {
    const active = await mount({
      locale: "en",
      respond: defaultHandler({ catalog: json(catalogPayload()) }),
    });
    try {
      expect(active.buttonByText(t("en", "workspace.billingManage"))).not.toBeNull();
      expect(active.buttonByText(subscribeLabel("en"))).toBeNull();
    } finally {
      await active.close();
    }

    const expired = await mount({
      locale: "en",
      respond: defaultHandler({
        catalog: json(catalogPayload()),
        billing: billingPayload({
          subscription: {
            status: "expired",
            paymentStatus: "current",
            currentPeriodStart: "2026-10-15T00:00:00.000Z",
            currentPeriodEnd: "2026-11-15T00:00:00.000Z",
            cancelAtPeriodEnd: false,
            graceUntil: null,
          },
        }),
      }),
    });
    try {
      expect(expired.buttonByText(t("en", "workspace.billingManage"))).toBeNull();
      expect(expired.node.querySelector('[data-slot="dropdown-menu-trigger"]')).toBeNull();
      expect(expired.buttonByText(subscribeLabel("en"))).not.toBeNull();
    } finally {
      await expired.close();
    }

    const canceled = await mount({
      locale: "en",
      respond: defaultHandler({
        catalog: json(catalogPayload()),
        billing: billingPayload({
          subscription: {
            status: "canceled",
            paymentStatus: "current",
            currentPeriodStart: "2026-11-15T00:00:00.000Z",
            currentPeriodEnd: "2026-12-15T00:00:00.000Z",
            cancelAtPeriodEnd: true,
            graceUntil: null,
          },
        }),
      }),
    });
    try {
      expect(canceled.buttonByText(t("en", "workspace.billingManage"))).toBeNull();
      expect(canceled.node.querySelector('[data-slot="dropdown-menu-trigger"]')).toBeNull();
      expect(canceled.buttonByText(subscribeLabel("en"))).toBeNull();
    } finally {
      await canceled.close();
    }
  });
});

describe("WorkspacePlanUsage — p1 parity", () => {
  const HINT = {
    en: "Only owners and admins can manage the subscription.",
    zh_CN: "仅所有者或管理员可管理订阅",
  } as const;
  const COMPACT_NOTE = {
    en: "Credit lots and recent credit activity live in the separate Billing tab, keeping this page compact as history grows.",
    zh_CN: "说明：额度批次与近期额度变动已拆至独立「账单」Tab，使本页始终保持紧凑、不随历史增长。",
  } as const;

  const freeRespond = (priceCents = 1200): Handler =>
    defaultHandler({
      usage: usagePayload({
        plan: { id: "free", name: "Free" },
        sharedBot: "not-in-plan",
        sharedReviews: 0,
        usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 1_500_000 },
      }),
      billing: billingPayload({
        plan: { id: "free", name: "Free" },
        credits: { balanceMicros: 68_500_000, reservedMicros: 0, includedRemainingMicros: 68_500_000 },
      }),
      catalog: json({
        ...catalogPayload(),
        plans: catalogPayload().plans.map((plan) =>
          plan.id === "pro" ? { ...plan, priceCents } : plan,
        ),
      }),
    });

  test("Free and Pro members see the localized read-only hero hint in EN and zh-CN, without subscription controls", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      for (const planId of ["free", "pro"]) {
        const view = await mount({
          locale,
          planId,
          canManage: false,
          workspaceName: "Acme Studio",
          respond: freeRespond(),
        });
        try {
          const hero = view.node.querySelector('[data-slot="plan-usage-hero"]');
          expect(hero?.textContent).toContain(HINT[locale]);
          expect(view.buttonByText(HINT[locale])).toBeNull();
          expect(view.buttonByText(t(locale, "workspace.billingManage"))).toBeNull();
          expect(view.node.querySelector('[data-slot="plan-usage-hero"] [data-slot="dropdown-menu-trigger"]')).toBeNull();
          expect(view.text()).not.toContain("$12.00");
        } finally {
          await view.close();
        }
      }
    }
  });

  test("read-only hero hint is absent for managers, Unlimited and self-hosted", async () => {
    const unlimitedRespond = defaultHandler({
      usage: usagePayload({ plan: { id: "unlimited", name: "Unlimited" } }),
    });
    for (const locale of ["en", "zh_CN"] as const) {
      const cases: Array<Parameters<typeof mount>[0]> = [
        { locale, planId: "free", canManage: true, respond: freeRespond() },
        { locale, planId: "pro", canManage: true },
        {
          locale,
          planId: "unlimited",
          canManage: false,
          respond: defaultHandler({
            usage: usagePayload({ plan: { id: "unlimited", name: "Unlimited" } }),
          }),
        },
        { locale, planId: "unlimited", canManage: true, respond: unlimitedRespond },
        { locale, deploymentMode: "self-hosted", planId: null, canManage: false },
      ];
      for (const options of cases) {
        const view = await mount(options);
        try {
          expect(view.text()).not.toContain(HINT[locale]);
          expect(view.text()).not.toContain(HINT[locale === "en" ? "zh_CN" : "en"]);
        } finally {
          await view.close();
        }
      }
    }
  });

  test("Free upgrade CTA uses catalog priceCents with localized monthly suffix and parentheses", async () => {
    const en = await mount({ locale: "en", planId: "free", workspaceName: "Acme Studio", respond: freeRespond(2000) });
    try {
      expect(en.buttonByText("Upgrade Acme Studio to Pro ($20.00/mo)")).not.toBeNull();
    } finally {
      await en.close();
    }

    const zh = await mount({ locale: "zh_CN", planId: "free", workspaceName: "Test Free", respond: freeRespond(2000) });
    try {
      expect(zh.buttonByText("为「Test Free」升级至 Pro ($20.00/月)")).not.toBeNull();
    } finally {
      await zh.close();
    }
  });

  test("Free exposes the accounting tooltip with Free-specific shared-bot copy in EN and zh-CN", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const view = await mount({ locale, planId: "free", respond: freeRespond() });
      try {
        const trigger = view.buttonByText(t(locale, "workspace.planUsageAccountingButton"));
        expect(trigger).not.toBeNull();
        await click(view.win, trigger);
        const tooltip = view.win.document.querySelector('[role="tooltip"]');
        expect(tooltip).not.toBeNull();
        if (locale === "zh_CN") {
          expect(tooltip?.textContent).toContain("免费版不包含共享机器人");
          expect(tooltip?.textContent).not.toContain("0.25");
        } else {
          expect(tooltip?.textContent).toContain("reserved");
          expect(tooltip?.textContent).toMatch(/Free.*not include shared bots|Free excludes shared bots/);
          expect(tooltip?.textContent).not.toContain("0.25");
        }
      } finally {
        await view.close();
      }
    }

    const unlimited = await mount({
      locale: "en",
      planId: "unlimited",
      respond: defaultHandler({
        usage: usagePayload({ plan: { id: "unlimited", name: "Unlimited" } }),
      }),
    });
    try {
      expect(unlimited.buttonByText(t("en", "workspace.planUsageAccountingButton"))).toBeNull();
    } finally {
      await unlimited.close();
    }

    const selfHosted = await mount({ locale: "zh_CN", deploymentMode: "self-hosted", planId: null });
    try {
      expect(selfHosted.buttonByText(t("zh_CN", "workspace.planUsageAccountingButton"))).toBeNull();
    } finally {
      await selfHosted.close();
    }
  });

  test("Free and Pro plan tab ends with the explanatory Billing-tab note without mounting Billing or fetching records", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      for (const planId of ["free", "pro"]) {
        const view = await mount({
          locale,
          planId,
          respond: planId === "free" ? freeRespond() : defaultHandler({ catalog: json(catalogPayload()) }),
        });
        try {
          const root = view.node.querySelector('[data-slot="plan-usage"]');
          const note = [...(root?.querySelectorAll("p") ?? [])].find(
            (p) => p.textContent === COMPACT_NOTE[locale],
          );
          expect(note).toBeDefined();
          expect(root?.lastElementChild?.textContent).toBe(COMPACT_NOTE[locale]);
          expect(note?.querySelectorAll("a, button")).toHaveLength(0);
          expect(view.node.querySelector("a")).toBeNull();
          expect(view.text()).not.toContain(t(locale, "workspace.billingLotsEmpty"));
          expect(view.text()).not.toContain(t(locale, "workspace.billingLedgerHeading"));
          expect(view.calls.map((call) => call.url).join("\n")).not.toContain("/api/billing/ledger");
        } finally {
          await view.close();
        }
      }

      const unlimited = await mount({
        locale,
        planId: "unlimited",
        respond: defaultHandler({
          usage: usagePayload({ plan: { id: "unlimited", name: "Unlimited" } }),
        }),
      });
      try {
        expect(unlimited.text()).not.toContain(COMPACT_NOTE[locale]);
      } finally {
        await unlimited.close();
      }

      const selfHosted = await mount({ locale, deploymentMode: "self-hosted", planId: null });
      try {
        expect(selfHosted.text()).not.toContain(COMPACT_NOTE[locale]);
      } finally {
        await selfHosted.close();
      }
    }
  });
});
