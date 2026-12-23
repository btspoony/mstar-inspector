import { describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { t, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { clearQueryCache } from "../../src/spa/query-cache";
import {
  WorkspaceBillingProvider,
  useWorkspaceBilling,
  type WorkspaceBillingContextValue,
} from "../../src/spa/workspace-billing";
import { TopUpCreditsModal } from "../../src/spa/components/TopUpCreditsModal";
import { installDom } from "./dom";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const PACKS = [
  {
    id: "pack_reg_alpha",
    name: "Regression Alpha Pack",
    creditMicros: 28_000_000,
    priceCents: 700,
    maxQuantity: 5,
    sortOrder: 10,
    packVersionId: "pack_reg_alpha:v1",
  },
  {
    id: "pack_reg_beta",
    name: "Regression Beta Pack",
    creditMicros: 90_000_000,
    priceCents: 2000,
    maxQuantity: 4,
    sortOrder: 20,
    packVersionId: "pack_reg_beta:v1",
  },
];

const billingPayload = (options: {
  paymentStatus?: string;
  graceUntil?: string | null;
  balanceMicros?: number;
}) => {
  const balanceMicros = options.balanceMicros ?? 100_000_000;
  return {
    workspaceId: "ws_acme",
    plan: { id: "pro", name: "Pro" },
    billingConfigured: true,
    subscription: {
      status: "active",
      paymentStatus: options.paymentStatus ?? "current",
      currentPeriodStart: "2026-12-01T00:00:00.000Z",
      currentPeriodEnd: "2027-01-01T00:00:00.000Z",
      cancelAtPeriodEnd: false,
      graceUntil: options.graceUntil ?? null,
    },
    credits: { balanceMicros, reservedMicros: 0, includedRemainingMicros: balanceMicros },
    lowBalanceWarningPercent: 20,
    pendingFreeGrant: null,
    lots: [],
    ledger: [],
  };
};

const usagePayload = {
  month: "2026-12",
  sharedReviews: 4,
  ownReviews: 1,
  sharedBot: "available",
  plan: { id: "pro", name: "Pro" },
  usageBreakdown: { sharedCreditsMicros: 10_000_000, ownCreditsMicros: 2_000_000 },
  quota: null,
};

const HANDOFF = {
  commandId: "cmd_topup_reg_1",
  handoffUrl: "https://billing-gateway.example.test/checkout/session",
  payload: "eyJ2ZXJzaW9uIjoxLCJraW5kIjoidG9wdXAifQ",
  signature: "c".repeat(64),
};

type BillingResponse = (readIndex: number) => Response;

type ScenarioOptions = {
  locale?: Locale;
  billingResponse?: BillingResponse;
  catalogResponse?: (readIndex: number) => Response;
};

async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await act(async () => {});
}

async function click(win: Window, node: Element | null | undefined): Promise<void> {
  expect(node).toBeTruthy();
  const pointer = (type: string) =>
    new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  await act(async () => {
    node?.dispatchEvent(pointer("pointerdown") as unknown as Event);
    node?.dispatchEvent(mouse("mousedown") as unknown as Event);
    node?.dispatchEvent(pointer("pointerup") as unknown as Event);
    node?.dispatchEvent(mouse("mouseup") as unknown as Event);
    node?.dispatchEvent(mouse("click") as unknown as Event);
  });
  await flush(15);
}

async function mountScenario(options: ScenarioOptions = {}) {
  const locale = options.locale ?? "en";
  const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/repos/7?pr=acme%2Fweb%2F42");
  clearQueryCache();
  const boot: SpaBoot = {
    locale,
    login: "synthetic-user",
    name: "Synthetic User",
    workspaceRef: "ws_acme",
    deploymentMode: "saas",
    supportGrants: [],
    memberships: [
      { id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" },
    ],
  };
  (win as unknown as { __BOOT__: SpaBoot }).__BOOT__ = boot;

  const events: string[] = [];
  let billingReads = 0;
  let catalogReads = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.pathname.endsWith("/api/billing/catalog")) {
      catalogReads += 1;
      events.push("GET /api/billing/catalog");
      return options.catalogResponse
        ? options.catalogResponse(catalogReads)
        : json({ checkoutOpen: true, plans: [], packs: PACKS });
    }
    if (url.pathname.endsWith("/api/billing/top-up/checkout") && method === "POST") {
      events.push("POST /api/billing/top-up/checkout");
      return json(HANDOFF);
    }
    if (url.pathname.endsWith("/api/settings/review-usage")) {
      events.push("GET review-usage");
      return json(usagePayload);
    }
    if (url.pathname.endsWith("/api/billing")) {
      billingReads += 1;
      events.push(`GET /api/billing#${billingReads}`);
      return options.billingResponse
        ? options.billingResponse(billingReads)
        : json(billingPayload({}));
    }
    return json({ error: "unhandled" }, 404);
  }) as typeof fetch;

  const submissions: string[] = [];
  const realSubmit = win.HTMLFormElement.prototype.submit;
  win.HTMLFormElement.prototype.submit = function recordSubmit(this: HTMLFormElement) {
    submissions.push(this.action);
  };

  let context: WorkspaceBillingContextValue | null = null;
  function Capture() {
    context = useWorkspaceBilling();
    return null;
  }

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(
      <WorkspaceBillingProvider boot={boot} workspaceRef="ws_acme">
        <Capture />
        <TopUpCreditsModal />
      </WorkspaceBillingProvider>,
    );
  });
  await flush(15);

  return {
    win: win as unknown as Window,
    events,
    submissions,
    billingReadCount: () => billingReads,
    catalogReadCount: () => catalogReads,
    openModal: async () => {
      await act(async () => {
        context?.openModal({ returnPath: "/dashboard/ws_acme/repos/7?pr=acme%2Fweb%2F42" });
      });
      await flush(10);
      const dialog = win.document.querySelector('[role="dialog"]') as HTMLElement | null;
      expect(dialog).not.toBeNull();
      return dialog!;
    },
    dialog: () => win.document.querySelector('[role="dialog"]') as HTMLElement | null,
    close: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      win.HTMLFormElement.prototype.submit = realSubmit;
      clearQueryCache();
      cleanup();
    },
  };
}

function checkoutButtons(dialog: HTMLElement | null): HTMLButtonElement[] {
  if (dialog === null) return [];
  return [...dialog.querySelectorAll("button")].filter(
    (button) => !button.matches('[role="radio"]') && /checkout/i.test(button.textContent ?? ""),
  ) as HTMLButtonElement[];
}

function buttonByText(dialog: HTMLElement | null, text: string): HTMLButtonElement | undefined {
  return [...(dialog?.querySelectorAll("button") ?? [])].find(
    (button) => button.textContent?.trim() === text,
  ) as HTMLButtonElement | undefined;
}

describe("TopUpCreditsModal QC regressions", () => {
  test("in-grace past_due (future graceUntil) renders packs and permits checkout", async () => {
    const futureGrace = new Date(Date.now() + 3_600_000).toISOString();
    const view = await mountScenario({
      billingResponse: () =>
        json(billingPayload({ paymentStatus: "past_due", graceUntil: futureGrace })),
    });
    try {
      const dialog = await view.openModal();
      expect(dialog.textContent).not.toContain(t("en", "workspace.topUpBlockedTitle"));
      expect(view.win.document.querySelectorAll('[role="dialog"] [role="radio"]').length).toBe(2);
      const checkout = checkoutButtons(dialog);
      expect(checkout).toHaveLength(1);

      await click(view.win, checkout[0]);
      expect(
        view.events.filter((entry) => entry === "POST /api/billing/top-up/checkout"),
      ).toHaveLength(1);
      expect(view.submissions).toEqual([HANDOFF.handoffUrl]);
    } finally {
      await view.close();
    }
  });

  for (const graceUntil of ["expired", null] as const) {
    test(`past_due with ${graceUntil ?? "null"} grace blocks checkout`, async () => {
      const graceIso = graceUntil === "expired" ? new Date(Date.now() - 3_600_000).toISOString() : null;
      const view = await mountScenario({
        billingResponse: () =>
          json(billingPayload({ paymentStatus: "past_due", graceUntil: graceIso })),
      });
      try {
        const dialog = await view.openModal();
        expect(dialog.textContent).toContain(t("en", "workspace.topUpBlockedTitle"));
        expect(dialog.textContent).toContain(t("en", "workspace.topUpPastDueBody"));
        expect(checkoutButtons(dialog)).toHaveLength(0);
        expect(buttonByText(dialog, t("en", "workspace.billingManage"))).toBeTruthy();
        expect(view.events).not.toContain("POST /api/billing/top-up/checkout");
      } finally {
        await view.close();
      }
    });
  }

  for (const locale of ["en", "zh_CN"] as const) {
    test(`failed billing read shows localized Retry instead of infinite loading and recovers via refreshBilling (${locale})`, async () => {
      let failBilling = true;
      const view = await mountScenario({
        locale,
        billingResponse: () =>
          failBilling
            ? json({ error: "internal_error" }, 500)
            : json(billingPayload({ paymentStatus: "current", balanceMicros: 60_000_000 })),
      });
      try {
        const dialog = await view.openModal();
        expect(dialog.textContent).toContain(t(locale, "workspace.topUpBillingLoadFailed"));
        expect(dialog.textContent).not.toContain(t(locale, "common.loading"));
        expect(checkoutButtons(dialog)).toHaveLength(0);
        const retry = buttonByText(dialog, t(locale, "common.retry"));
        expect(retry).toBeTruthy();

        const readsBeforeRetry = view.billingReadCount();
        failBilling = false;
        await click(view.win, retry);

        expect(view.billingReadCount()).toBe(readsBeforeRetry + 1);
        expect(dialog.textContent).not.toContain(t(locale, "workspace.topUpBillingLoadFailed"));
        expect(dialog.textContent).not.toContain(t(locale, "common.loading"));
        expect(checkoutButtons(dialog)).toHaveLength(1);
      } finally {
        await view.close();
      }
    });
  }

  for (const locale of ["en", "zh_CN"] as const) {
    test(`failed catalog read shows localized Retry and recovers while billing stays usable (${locale})`, async () => {
      let failCatalog = true;
      const view = await mountScenario({
        locale,
        catalogResponse: () =>
          failCatalog
            ? json({ error: "billing_catalog_unavailable" }, 503)
            : json({ checkoutOpen: true, plans: [], packs: PACKS }),
      });
      try {
        const dialog = await view.openModal();
        expect(dialog.textContent).toContain(t(locale, "workspace.billingCatalogLoadFailed"));
        expect(dialog.textContent).not.toContain(t(locale, "common.loading"));
        expect(checkoutButtons(dialog)).toHaveLength(0);
        const retry = buttonByText(dialog, t(locale, "common.retry"));
        expect(retry).toBeTruthy();

        const readsBeforeRetry = view.catalogReadCount();
        failCatalog = false;
        await click(view.win, retry);

        expect(view.catalogReadCount()).toBe(readsBeforeRetry + 1);
        expect(dialog.textContent).not.toContain(t(locale, "workspace.billingCatalogLoadFailed"));
        expect(view.win.document.querySelectorAll('[role="dialog"] [role="radio"]').length).toBe(2);
        expect(checkoutButtons(dialog)).toHaveLength(1);
      } finally {
        await view.close();
      }
    });
  }

  test("checkout refreshes billing first and stores the fresh balance as return baseline", async () => {
    const initialBalance = 100_000_000;
    const freshBalance = 80_000_000;
    const view = await mountScenario({
      billingResponse: (readIndex) =>
        json(billingPayload({ balanceMicros: readIndex === 1 ? initialBalance : freshBalance })),
    });
    try {
      const dialog = await view.openModal();
      expect(view.win.sessionStorage.getItem("topup-baseline:ws_acme")).toBeNull();

      await click(view.win, checkoutButtons(dialog)[0]);

      const refreshedReadIndex = view.events.findIndex((entry) => entry === "GET /api/billing#2");
      const postIndex = view.events.indexOf("POST /api/billing/top-up/checkout");
      expect(refreshedReadIndex).toBeGreaterThanOrEqual(0);
      expect(postIndex).toBeGreaterThan(refreshedReadIndex);
      expect(view.win.sessionStorage.getItem("topup-baseline:ws_acme")).toBe(String(freshBalance));
      expect(view.submissions).toEqual([HANDOFF.handoffUrl]);
    } finally {
      await view.close();
    }
  });

  test("failed pre-checkout refresh completes handoff without writing a stale baseline", async () => {
    const view = await mountScenario({
      billingResponse: (readIndex) =>
        readIndex === 1
          ? json(billingPayload({ balanceMicros: 100_000_000 }))
          : json({ error: "internal_error" }, 500),
    });
    try {
      const dialog = await view.openModal();
      await click(view.win, checkoutButtons(dialog)[0]);

      expect(view.events).toContain("GET /api/billing#2");
      expect(view.events).toContain("POST /api/billing/top-up/checkout");
      expect(view.win.sessionStorage.getItem("topup-baseline:ws_acme")).toBeNull();
      expect(view.submissions).toEqual([HANDOFF.handoffUrl]);
    } finally {
      await view.close();
    }
  });

  test("repeat purchase clears a pre-existing baseline before refresh and leaves none when refresh fails", async () => {
    const staleBaseline = 55_000_000;
    const view = await mountScenario({
      billingResponse: (readIndex) =>
        readIndex === 1
          ? json(billingPayload({ balanceMicros: 100_000_000 }))
          : json({ error: "internal_error" }, 500),
    });
    try {
      view.win.sessionStorage.setItem("topup-baseline:ws_acme", String(staleBaseline));
      const dialog = await view.openModal();
      expect(view.win.sessionStorage.getItem("topup-baseline:ws_acme")).toBe(String(staleBaseline));

      await click(view.win, checkoutButtons(dialog)[0]);

      expect(view.events).toContain("GET /api/billing#2");
      expect(view.events).toContain("POST /api/billing/top-up/checkout");
      expect(view.win.sessionStorage.getItem("topup-baseline:ws_acme")).toBeNull();
      expect(view.submissions).toEqual([HANDOFF.handoffUrl]);
    } finally {
      await view.close();
    }
  });
});
