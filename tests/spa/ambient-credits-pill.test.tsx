import { describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { clearQueryCache } from "../../src/spa/query-cache";
import { installDom } from "./dom";

/**
 * Ambient pill DOM contract pinned by these tests (AC-I2-3, Task 4):
 * - Desktop pill root: `[data-slot="top-up-pill"]` inside `[data-slot="sidebar-footer"]`.
 * - Mobile strip directly below `<header>`: `[data-slot="mobile-top-up-strip"]`,
 *   immediately following `<header>` in DOM order.
 * - Both carry `data-balance-tier` in `{ "healthy", "low", "exhausted" }` derived
 *   from billing balance and `lowBalanceWarningPercent`.
 * - `Layout` supplies `WorkspaceBillingProvider` and mounts `TopUpCreditsModal`
 *   for SaaS commercial workspaces.
 */

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function press(win: Window, target: Element | null | undefined): Promise<void> {
  expect(target).toBeTruthy();
  await act(async () => {
    target!.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  });
  for (let i = 0; i < 8; i += 1) await act(async () => {});
}

async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await act(async () => {});
}

type Scenario = {
  locale?: "en" | "zh_CN";
  deploymentMode?: "saas" | "self-hosted";
  planId?: string | null;
  role?: "owner" | "admin" | "member";
  balanceMicros?: number;
  usedMicros?: number;
  lowBalanceWarningPercent?: number | null;
  path?: string;
  workspaceRef?: string;
  memberships?: SpaBoot["memberships"];
  needsWorkspace?: boolean;
  supportOnly?: boolean;
};

async function mountShell(options: Scenario = {}) {
  const locale = options.locale ?? "en";
  const deploymentMode = options.deploymentMode ?? "saas";
  const planId = options.planId === undefined ? "pro" : options.planId;
  const role = options.role ?? "owner";
  const lowBalanceWarningPercent =
    options.lowBalanceWarningPercent === undefined ? 22 : options.lowBalanceWarningPercent;
  const path = options.path ?? "/dashboard/ws_acme/repos/1";
  const workspaceRef = options.workspaceRef ?? "ws_acme";

  const { win, cleanup } = installDom(`http://localhost${path}`);
  clearQueryCache();
  (win as unknown as Window & { innerWidth: number }).innerWidth = 390;
  const memberships =
    options.memberships !== undefined
      ? options.memberships
      : planId === null || workspaceRef !== "ws_acme" && options.memberships === undefined
        ? []
        : [
            {
              id: workspaceRef,
              slug: "acme",
              name: "Acme",
              role,
              plan: planId === "unlimited" ? "Unlimited" : planId === "free" ? "Free" : "Pro",
              planId,
            },
          ];

  const boot: SpaBoot = {
    locale,
    login: "synthetic-shell",
    name: "Synthetic Shell",
    workspaceRef: workspaceRef === "" ? undefined : workspaceRef,
    deploymentMode,
    supportGrants: [],
    memberships,
    ...(options.needsWorkspace ? { needsWorkspace: true } : {}),
    ...(options.supportOnly ? { supportOnly: true } : {}),
  };
  (win as unknown as { __BOOT__: SpaBoot }).__BOOT__ = boot;

  const calls: Array<{ url: string; method: string }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    calls.push({ url: `${url.pathname}${url.search}`, method: (init?.method ?? "GET").toUpperCase() });
    if (url.pathname.endsWith("/api/billing/catalog")) {
      return json({ checkoutOpen: true, plans: [], packs: [] });
    }
    if (url.pathname.endsWith("/api/settings/review-usage")) {
      return json({
        month: "2026-12",
        sharedReviews: 1,
        ownReviews: 0,
        sharedBot: planId === "free" ? "not-in-plan" : "available",
        plan: { id: planId ?? "pro", name: "Pro" },
        usageBreakdown: {
          sharedCreditsMicros: options.usedMicros ?? 10_000_000,
          ownCreditsMicros: 0,
        },
        quota: null,
      });
    }
    if (url.pathname.endsWith("/api/billing/lots") || url.pathname.endsWith("/api/billing/ledger")) {
      return json({ items: [], nextCursor: null });
    }
    if (url.pathname.endsWith("/api/billing")) {
      const balance = options.balanceMicros ?? 90_000_000;
      return json({
        workspaceId: workspaceRef || "ws_acme",
        plan: { id: planId ?? "pro", name: planId === "free" ? "Free" : planId === "unlimited" ? "Unlimited" : "Pro" },
        billingConfigured: true,
        subscription: {
          status: "active",
          paymentStatus: "current",
          currentPeriodStart: "2026-12-01T00:00:00.000Z",
          currentPeriodEnd: "2027-01-01T00:00:00.000Z",
          cancelAtPeriodEnd: false,
          graceUntil: null,
        },
        credits: { balanceMicros: balance, reservedMicros: 0, includedRemainingMicros: balance },
        lowBalanceWarningPercent,
        pendingFreeGrant: null,
        lots: [],
        ledger: [],
      });
    }
    return json({ items: [], nextCursor: null });
  }) as typeof fetch;

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const pathname = path.split("?")[0]!;
  await act(async () => {
    root.render(
      <Layout boot={boot} pathname={pathname} flash={null}>
        <div data-testid="page-body">synthetic page</div>
      </Layout>,
    );
  });
  await flush(12);

  const billingGets = () =>
    calls.filter((call) => call.method === "GET" && /\/api\/billing(\?|$)/.test(call.url));

  const doc = win.document as unknown as Document;
  return {
    win: win as unknown as Window & typeof globalThis,
    boot,
    calls,
    billingGets,
    pathname: () => win.location.pathname,
    search: () => win.location.search,
    desktopPill: () => doc.querySelector('[data-slot="top-up-pill"]'),
    footerPill: () => doc.querySelector('[data-slot="sidebar-footer"] [data-slot="top-up-pill"]'),
    mobileStrip: () => doc.querySelector('[data-slot="mobile-top-up-strip"]'),
    dialog: () => doc.querySelector('[role="dialog"]'),
    close: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      clearQueryCache();
      cleanup();
    },
  };
}

describe("Ambient Credits pill placement and balance tiers", () => {
  test("renders desktop sidebar-footer pill and mobile strip directly below header, plus pill inside mobile drawer", async () => {
    const view = await mountShell({ locale: "en", planId: "pro", balanceMicros: 90_000_000 });
    try {
      expect(view.footerPill()).not.toBeNull();
      const header = (view.win.document as unknown as Document).querySelector("header");
      expect(header).not.toBeNull();
      expect(header!.nextElementSibling).toBe(view.mobileStrip());
      expect(view.billingGets().length).toBeGreaterThanOrEqual(1);

      const doc = view.win.document as unknown as Document;
      const menuButton = doc.querySelector(`button[aria-label="${t("en", "nav.menuTrigger")}"]`);
      expect(menuButton).not.toBeNull();
      await press(view.win, menuButton);
      await flush(8);
      const drawerDialog = [...doc.querySelectorAll('[role="dialog"]')].find((node) =>
        node.querySelector('[data-slot="sidebar-content"]'),
      );
      expect(drawerDialog).toBeTruthy();
      expect(drawerDialog!.querySelector('[data-slot="top-up-pill"]')).not.toBeNull();
    } finally {
      await view.close();
    }
  });

  for (const locale of ["en", "zh_CN"] as const) {
    for (const threshold of [18, 32]) {
      test(`healthy/low/exhausted tiers honor runtime threshold ${threshold} (${locale})`, async () => {
        const total = 100_000_000;
        const healthyUsed = Math.max(1_000_000, Math.floor((total * threshold) / 100) - 2_000_000);
        const lowUsed = Math.min(total - 2_000_000, Math.floor((total * threshold) / 100) + 2_000_000);
        const cases = [
          { tier: "healthy", balanceMicros: total - healthyUsed, usedMicros: healthyUsed },
          { tier: "low", balanceMicros: total - lowUsed, usedMicros: lowUsed },
          { tier: "exhausted", balanceMicros: 0, usedMicros: total },
        ];
        for (const item of cases) {
          const view = await mountShell({
            locale,
            planId: "free",
            lowBalanceWarningPercent: threshold,
            balanceMicros: item.balanceMicros,
            usedMicros: item.usedMicros,
          });
          try {
            const pill = view.desktopPill();
            expect(pill, `pill rendered for ${item.tier}`).not.toBeNull();
            expect(pill!.getAttribute("data-balance-tier")).toBe(item.tier);
          } finally {
            await view.close();
          }
        }
      });
    }
  }
});

describe("Ambient Credits pill click behavior by tier and role", () => {
  test("exhausted + admin clicks directly open TopUpCreditsModal on a non-settings page without navigating", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const view = await mountShell({ locale, planId: "pro", role: "owner", balanceMicros: 0, usedMicros: 100_000_000 });
      try {
        const beforePath = view.win.location.pathname;
        await press(view.win, view.desktopPill());
        expect(view.win.location.pathname).toBe(beforePath);
        expect(view.dialog()).not.toBeNull();
      } finally {
        await view.close();
      }
    }
  });

  test("exhausted + admin mobile strip also opens TopUpCreditsModal directly", async () => {
    const view = await mountShell({ locale: "en", planId: "free", role: "admin", balanceMicros: 0, usedMicros: 50_000_000 });
    try {
      await press(view.win, view.mobileStrip());
      expect(view.dialog()).not.toBeNull();
      expect(view.win.location.pathname).toBe("/dashboard/ws_acme/repos/1");
    } finally {
      await view.close();
    }
  });

  for (const tier of ["healthy", "low"]) {
    test(`clicking ${tier} pill navigates to Plan & Usage instead of opening modal directly`, async () => {
      const threshold = 25;
      const usedMicros =
        tier === "healthy" ? 10_000_000 : Math.floor((100_000_000 * threshold) / 100) + 5_000_000;
      const balanceMicros = 100_000_000 - usedMicros;
      const view = await mountShell({
        locale: "en",
        planId: "pro",
        role: "owner",
        lowBalanceWarningPercent: threshold,
        balanceMicros,
        usedMicros,
      });
      try {
        expect(view.desktopPill()).not.toBeNull();
        await press(view.win, view.desktopPill());
        expect(view.dialog()).toBeNull();
        expect(view.pathname()).toBe("/dashboard/ws_acme/settings");
        expect(new URLSearchParams(view.search()).get("tab")).toBe("plan-usage");
      } finally {
        await view.close();
      }
    });
  }

  test("member on exhausted credits navigates to Plan & Usage (never opens purchase modal)", async () => {
    const view = await mountShell({
      locale: "zh_CN",
      planId: "free",
      role: "member",
      balanceMicros: 0,
      usedMicros: 50_000_000,
    });
    try {
      expect(view.desktopPill()).not.toBeNull();
      await press(view.win, view.desktopPill());
      expect(view.dialog()).toBeNull();
      expect(view.pathname()).toBe("/dashboard/ws_acme/settings");
      expect(new URLSearchParams(view.search()).get("tab")).toBe("plan-usage");
    } finally {
      await view.close();
    }
  });
});

describe("Ambient Credits pill and billing read suppression", () => {
  const excludedCases: Array<{ name: string; scenario: Scenario }> = [
    {
      name: "self-hosted",
      scenario: { deploymentMode: "self-hosted", planId: null },
    },
    {
      name: "unlimited",
      scenario: { planId: "unlimited", balanceMicros: 500_000_000 },
    },
    {
      name: "login",
      scenario: { path: "/dashboard/login", workspaceRef: "", memberships: [] },
    },
    {
      name: "needsWorkspace",
      scenario: { needsWorkspace: true, memberships: [] },
    },
    {
      name: "supportOnly",
      scenario: { supportOnly: true },
    },
    {
      name: "unresolved workspace membership",
      scenario: {
        path: "/dashboard/ws_missing/repos/1",
        workspaceRef: "ws_missing",
        memberships: [
          { id: "ws_other", slug: "other", name: "Other", role: "owner", planId: "pro", plan: "Pro" },
        ],
      },
    },
  ];

  for (const item of excludedCases) {
    test(`no pill or mobile strip and zero GET /api/billing on ${item.name}`, async () => {
      const view = await mountShell(item.scenario);
      try {
        expect(view.desktopPill()).toBeNull();
        expect(view.mobileStrip()).toBeNull();
        expect(view.billingGets()).toEqual([]);
      } finally {
        await view.close();
      }
    });
  }
});
