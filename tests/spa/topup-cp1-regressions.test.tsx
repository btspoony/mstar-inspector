import { describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Element as DomElement, Window } from "happy-dom";
import { t, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { TopUpCreditsModal } from "../../src/spa/components/TopUpCreditsModal";
import { WorkspacePlanUsage } from "../../src/spa/pages/WorkspacePlanUsage";
import { WorkspaceBillingProvider } from "../../src/spa/workspace-billing";
import { clearQueryCache } from "../../src/spa/query-cache";
import { installDom } from "./dom";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const PACKS = [
  {
    id: "pack_synth_regression",
    name: "Regression Pack",
    creditMicros: 80_000_000,
    priceCents: 2000,
    maxQuantity: 8,
    sortOrder: 10,
    packVersionId: "pack_synth_regression:v1",
  },
];

const usagePayload = {
  month: "2026-12",
  sharedReviews: 12,
  ownReviews: 1,
  sharedBot: "available",
  plan: { id: "pro", name: "Pro" },
  usageBreakdown: { sharedCreditsMicros: 15_000_000, ownCreditsMicros: 1_500_000 },
  quota: null,
};

const billingPayload = (pastDue: boolean, balanceMicros: number) => ({
  workspaceId: "ws_acme",
  plan: { id: "pro", name: "Pro" },
  billingConfigured: true,
  subscription: {
    status: "active",
    paymentStatus: pastDue ? "past_due" : "current",
    currentPeriodStart: "2026-12-01T00:00:00.000Z",
    currentPeriodEnd: "2027-01-01T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    graceUntil: pastDue ? new Date(Date.now() - 3_600_000).toISOString() : null,
  },
  credits: { balanceMicros, reservedMicros: 0, includedRemainingMicros: balanceMicros },
  lowBalanceWarningPercent: 22,
  pendingFreeGrant: null,
  lots: [],
  ledger: [],
});

async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await act(async () => {});
}

async function click(win: Window, node: DomElement | null | undefined): Promise<void> {
  expect(node).toBeTruthy();
  await act(async () => {
    node?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as never);
  });
  await flush(8);
}

async function mountPage(options: {
  locale?: Locale;
  pastDue?: boolean;
  balanceMicros?: number;
} = {}) {
  const locale = options.locale ?? "en";
  const pastDue = options.pastDue ?? false;
  const balanceMicros = options.balanceMicros ?? 80_000_000;
  const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings?tab=plan-usage");
  clearQueryCache();
  const boot: SpaBoot = {
    locale,
    login: "synthetic-user",
    name: "Synthetic User",
    workspaceRef: "ws_acme",
    deploymentMode: "saas",
    memberships: [
      { id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" },
    ],
  };
  Object.assign(win, { __BOOT__: boot });

  const portalPosts: string[] = [];
  const submissions: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.pathname.endsWith("/api/billing/catalog")) {
      return json({ checkoutOpen: true, plans: [], packs: PACKS });
    }
    if (method === "POST" && url.pathname.endsWith("/api/billing/subscription/portal")) {
      portalPosts.push(url.pathname);
      return json({
        commandId: "cmd_portal_regression",
        handoffUrl: "https://billing.example.test/portal",
        payload: "payload",
        signature: "a".repeat(64),
      });
    }
    if (url.pathname.endsWith("/api/settings/review-usage")) return json(usagePayload);
    if (url.pathname.endsWith("/api/billing/lots") || url.pathname.endsWith("/api/billing/ledger")) {
      return json({ items: [], nextCursor: null });
    }
    if (url.pathname.endsWith("/api/billing")) return json(billingPayload(pastDue, balanceMicros));
    return json({ error: "unhandled" }, 404);
  }) as typeof fetch;

  const realSubmit = win.HTMLFormElement.prototype.submit;
  win.HTMLFormElement.prototype.submit = function recordSubmit(this: HTMLFormElement) {
    submissions.push(this.action);
  };

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(
      <WorkspaceBillingProvider boot={boot} workspaceRef="ws_acme">
        <WorkspacePlanUsage
          locale={locale}
          deploymentMode="saas"
          planId="pro"
          canManage={true}
          workspaceName="Acme"
          workspaceRef="ws_acme"
        />
        <TopUpCreditsModal />
      </WorkspaceBillingProvider>,
    );
  });
  await flush(12);

  const node = container as unknown as DomElement;
  return {
    win: win as unknown as Window,
    node,
    portalPosts,
    submissions,
    dialogs: () => Array.from(win.document.querySelectorAll('[role="dialog"]')) as unknown as DomElement[],
    buttonByText: (label: string, scope: DomElement = node) =>
      Array.from(scope.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === label,
      ) ?? null,
    async close() {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      win.HTMLFormElement.prototype.submit = realSubmit;
      clearQueryCache();
      cleanup();
    },
  };
}

describe("CP1 Past Due badge and blocked modal face", () => {
  for (const locale of ["en", "zh_CN"] as const) {
    test(`Past Due hero badge replaces Active and modal shows blocked title with Manage CTA (${locale})`, async () => {
      const view = await mountPage({ locale, pastDue: true });
      try {
        const hero = view.node.querySelector('[data-region="plan-usage-hero"]');
        expect(hero).not.toBeNull();
        const badge = hero!.querySelector('[data-slot="status-badge"]');
        expect(badge?.textContent?.trim()).toBe(t(locale, "workspace.billingStatusPastDue"));
        expect(badge?.getAttribute("data-tone")).toBe("danger");
        expect(badge?.textContent).not.toContain(t(locale, "workspace.billingStatusActive"));

        await click(
          view.win,
          view.buttonByText(t(locale, "workspace.topUpCta")),
        );
        expect(view.dialogs()).toHaveLength(1);
        const dialog = view.dialogs()[0]!;
        expect(dialog.textContent).toContain(t(locale, "workspace.topUpBlockedTitle"));
        expect(dialog.textContent).toContain(t(locale, "workspace.topUpPastDueBody"));
        expect(dialog.textContent).not.toContain(t(locale, "workspace.topUpModalDescription"));

        await click(
          view.win,
          view.buttonByText(t(locale, "workspace.billingManage"), dialog),
        );
        expect(view.portalPosts).toHaveLength(1);
        expect(view.submissions).toHaveLength(1);
        expect(view.submissions[0]!.startsWith("https://")).toBe(true);
      } finally {
        await view.close();
      }
    });
  }
});

describe("CP1 Low notice action composition", () => {
  test("the Low Top-Up action renders inside the notice and opens the shared modal", async () => {
    const view = await mountPage({ balanceMicros: 5_000_000 });
    try {
      const notice = [...view.node.querySelectorAll('[role="status"]')].find((element) =>
        element.textContent?.includes(t("en", "workspace.planUsageLowBalance")),
      );
      expect(notice).toBeTruthy();
      const cta = view.buttonByText(t("en", "workspace.topUpCta"), notice!);
      expect(cta).not.toBeNull();

      await click(view.win, cta);
      expect(view.dialogs()).toHaveLength(1);
      expect(view.dialogs()[0]!.textContent).toContain(t("en", "workspace.topUpModalTitle"));
    } finally {
      await view.close();
    }
  });
});
