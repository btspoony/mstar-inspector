import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Element as DomElement, Window } from "happy-dom";
import { t, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { WorkspaceBillingTab } from "../../src/spa/pages/WorkspaceBillingTab";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { clearQueryCache } from "../../src/spa/query-cache";
import { installDom } from "./dom";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const lotRow = (i: number, overrides: Record<string, unknown> = {}) => ({
  id: `lot-${i}`,
  source: "top_up",
  grantedMicros: 10_000_000,
  remainingMicros: 5_000_000,
  expiresAt: "2027-01-01T00:00:00.000Z",
  createdAt: "2026-12-01T00:00:00.000Z",
  status: "active",
  ...overrides,
});

const ledgerRow = (i: number, overrides: Record<string, unknown> = {}) => ({
  id: `entry-${i}`,
  lotId: `lot-${i}`,
  lotSource: "top_up",
  kind: "consume",
  amountMicros: -1_250_000,
  createdAt: "2026-12-01T08:09:10.000Z",
  ...overrides,
});

const billingRead = (pendingFreeGrant: { amountMicros: number; expiresAt: string } | null = null) => ({
  plan: { id: "free", name: "Free" },
  subscription: {
    status: "active",
    paymentStatus: "current",
    currentPeriodStart: "2026-12-01T00:00:00.000Z",
    currentPeriodEnd: "2027-01-01T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    graceUntil: null,
  },
  credits: { balanceMicros: 20_000_000, reservedMicros: 0, includedRemainingMicros: 20_000_000 },
  pendingFreeGrant,
  lots: [],
  ledger: [],
});

type FetchHandler = (url: URL) => Response | Promise<Response>;

const DEFAULT_HANDLER: FetchHandler = (url) => {
  if (url.pathname.endsWith("/api/billing/lots")) return json({ items: [], nextCursor: null });
  if (url.pathname.endsWith("/api/billing/ledger")) return json({ items: [], nextCursor: null });
  if (url.pathname.endsWith("/api/billing")) return json(billingRead());
  return json({}, 404);
};

function stubFetch(calls: string[], handler: FetchHandler = DEFAULT_HANDLER): typeof fetch {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const raw = String(input);
    calls.push(raw);
    return handler(new URL(raw, "http://localhost"));
  }) as unknown as typeof fetch;
  return realFetch;
}

async function flush(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await act(async () => {});
}

async function click(win: Window, node: DomElement | null | undefined): Promise<void> {
  expect(node).toBeTruthy();
  const pointer = (type: string) =>
    new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  await act(async () => {
    node?.dispatchEvent(pointer("pointerdown"));
    node?.dispatchEvent(mouse("mousedown"));
    node?.dispatchEvent(pointer("pointerup"));
    node?.dispatchEvent(mouse("mouseup"));
    node?.dispatchEvent(mouse("click"));
  });
  await flush();
}

type MountOptions = {
  locale?: Locale;
  path?: string;
  deploymentMode?: SpaBoot["deploymentMode"];
  planId?: string | null;
  handler?: FetchHandler;
};

async function mountBilling(options: MountOptions = {}) {
  const locale = options.locale ?? "en";
  const path = options.path ?? "/dashboard/ws_acme/settings?tab=billing";
  const { win, cleanup } = installDom(`http://localhost${path}`);
  (win as unknown as { __BOOT__: Partial<SpaBoot> }).__BOOT__ = { locale };
  const calls: string[] = [];
  const realFetch = stubFetch(calls, options.handler);
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const render = async (
    deploymentMode: SpaBoot["deploymentMode"] = options.deploymentMode ?? "saas",
    planId: string | null = options.planId === undefined ? "free" : options.planId,
  ) => {
    await act(async () =>
      root.render(
        createElement(WorkspaceBillingTab, { locale, deploymentMode, planId }),
      ),
    );
    await flush();
  };
  await render();
  return {
    win: win as unknown as Window,
    container: container as unknown as DomElement,
    calls,
    rerender: render,
    async close() {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

const groupCards = (container: DomElement): DomElement[] =>
  [...container.querySelectorAll('section[data-slot="settings-card"]')] as DomElement[];

const cardAt = (container: DomElement, index: number): DomElement => {
  const cards = groupCards(container);
  expect(cards.length).toBe(2);
  return cards[index]!;
};

const listShell = (card: DomElement): DomElement =>
  card.querySelector('[data-slot="long-list-pagination"]') as unknown as DomElement;

const loadMoreButton = (card: DomElement): DomElement | null =>
  (card.querySelector('[data-slot="long-list-nav"] button') as DomElement | null) ?? null;

const urlsFor = (calls: string[], pathPart: string): URL[] =>
  calls
    .filter((url) => url.includes(pathPart))
    .map((url) => new URL(url, "http://localhost"));

describe("WorkspaceBillingTab", () => {
  test("renders two distinct GroupCards in lots-then-ledger order with localized headings", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const page = await mountBilling({ locale });
      try {
        const cards = groupCards(page.container);
        expect(cards).toHaveLength(2);
        const lotsTitle = t(locale, "workspace.billingLotsHeading");
        const ledgerTitle = t(locale, "workspace.billingLedgerHeading");
        expect(cards[0]!.getAttribute("aria-label")).toBe(lotsTitle);
        expect(cards[0]!.textContent).toContain(lotsTitle);
        expect(cards[1]!.getAttribute("aria-label")).toBe(ledgerTitle);
        expect(cards[1]!.textContent).toContain(ledgerTitle);
        expect(cards[1]!.textContent).toContain("Credits");
      } finally {
        await page.close();
      }
    }
  });

  test("never mounts or fetches for Unlimited or self-hosted", async () => {
    const unlimited = await mountBilling({ planId: "unlimited" });
    try {
      expect(unlimited.container.querySelector('[data-slot="workspace-billing-tab"]')).toBeNull();
      expect(unlimited.calls).toEqual([]);
    } finally {
      await unlimited.close();
    }
    const selfHosted = await mountBilling({ deploymentMode: "self-hosted", planId: "pro" });
    try {
      expect(selfHosted.container.querySelector('[data-slot="workspace-billing-tab"]')).toBeNull();
      expect(selfHosted.calls).toEqual([]);
    } finally {
      await selfHosted.close();
    }
  });

  test("shows the pending Free row only when pendingFreeGrant is non-null", async () => {
    const withPending = await mountBilling({
      handler: (url) => {
        if (url.pathname.endsWith("/api/billing/lots") || url.pathname.endsWith("/api/billing/ledger")) {
          return json({ items: [], nextCursor: null });
        }
        return json(billingRead({ amountMicros: 20_000_000, expiresAt: "2027-01-01T00:00:00.000Z" }));
      },
    });
    try {
      const pending = withPending.container.querySelector('[data-slot="pending-free-grant"]');
      expect(pending).not.toBeNull();
      expect(pending?.textContent).toContain("20.00");
      expect(pending?.textContent).toContain("2027-01-01");
    } finally {
      await withPending.close();
    }

    const withoutPending = await mountBilling();
    try {
      expect(withoutPending.container.querySelector('[data-slot="pending-free-grant"]')).toBeNull();
    } finally {
      await withoutPending.close();
    }
  });

  test("shows a retryable billing banner on /api/billing failure and clears it on retry", async () => {
    let shouldFail = true;
    const page = await mountBilling({
      handler: (url) => {
        if (url.pathname.endsWith("/api/billing/lots") || url.pathname.endsWith("/api/billing/ledger")) {
          return json({ items: [], nextCursor: null });
        }
        if (shouldFail) return json({ error: "boom" }, 500);
        return json(billingRead({ amountMicros: 20_000_000, expiresAt: "2027-01-01T00:00:00.000Z" }));
      },
    });
    try {
      const banner = page.container.querySelector('[data-slot="billing-banner"]');
      expect(banner).not.toBeNull();
      expect(banner?.querySelector('[role="alert"]')).not.toBeNull();
      shouldFail = false;
      await click(page.win, banner?.querySelector("button"));
      expect(page.container.querySelector('[data-slot="billing-banner"]')).toBeNull();
      expect(page.container.querySelector('[data-slot="pending-free-grant"]')).not.toBeNull();
    } finally {
      await page.close();
    }
  });

  test("status filters request status=active/inactive, omit status for all, reset pagination, and map badges", async () => {
    const page = await mountBilling({
      locale: "zh_CN",
      handler: (url) => {
        if (url.pathname.endsWith("/api/billing/lots")) {
          const status = url.searchParams.get("status");
          const items =
            status === "active"
              ? [lotRow(101, { status: "active" })]
              : status === "inactive"
                ? [lotRow(201, { id: "lot-d", status: "depleted", remainingMicros: 0 }), lotRow(202, { id: "lot-e", status: "expired" })]
                : [
                    lotRow(1, { id: "lot-active", status: "active" }),
                    lotRow(2, { id: "lot-depleted", status: "depleted", remainingMicros: 0 }),
                    lotRow(3, { id: "lot-expired", status: "expired" }),
                  ];
          const cursor = url.searchParams.get("cursor");
          return json({
            items: cursor !== null ? [lotRow(999, { status: "active" })] : items,
            nextCursor: cursor === null && status === null ? "lots-page-2" : null,
          });
        }
        return DEFAULT_HANDLER(url);
      },
    });
    try {
      const initialLotsUrls = urlsFor(page.calls, "/api/billing/lots");
      expect(initialLotsUrls).toHaveLength(1);
      expect(initialLotsUrls[0]!.searchParams.get("limit")).toBe("25");
      expect(initialLotsUrls[0]!.searchParams.get("status")).toBeNull();
      expect(initialLotsUrls[0]!.searchParams.get("cursor")).toBeNull();

      const badges = [...page.container.querySelectorAll('[data-slot="status-badge"]')];
      expect(badges.map((badge) => badge.textContent)).toEqual(["生效中", "已用尽", "已过期"]);
      expect(new Set(badges.map((badge) => badge.getAttribute("data-tone"))).size).toBe(3);

      // Load page 2 first so the cursor is non-null before switching filters.
      await click(page.win, loadMoreButton(cardAt(page.container, 0)));
      expect(urlsFor(page.calls, "/api/billing/lots").at(-1)!.searchParams.get("cursor")).toBe("lots-page-2");

      const beforeActive = urlsFor(page.calls, "/api/billing/lots").length;
      await click(page.win, page.container.querySelector('[data-filter="active"]'));
      const activeUrls = urlsFor(page.calls, "/api/billing/lots").slice(beforeActive);
      expect(activeUrls).toHaveLength(1);
      expect(activeUrls[0]!.searchParams.get("status")).toBe("active");
      expect(activeUrls[0]!.searchParams.get("cursor")).toBeNull();
      expect(activeUrls[0]!.searchParams.get("limit")).toBe("25");
      expect(page.container.querySelector('[data-filter="active"]')?.getAttribute("aria-pressed")).toBe("true");
      expect(page.container.querySelector('[data-filter="all"]')?.getAttribute("aria-pressed")).toBe("false");

      const beforeInactive = urlsFor(page.calls, "/api/billing/lots").length;
      await click(page.win, page.container.querySelector('[data-filter="inactive"]'));
      const inactiveUrls = urlsFor(page.calls, "/api/billing/lots").slice(beforeInactive);
      expect(inactiveUrls).toHaveLength(1);
      expect(inactiveUrls[0]!.searchParams.get("status")).toBe("inactive");
      expect(inactiveUrls[0]!.searchParams.get("cursor")).toBeNull();
      expect(page.container.querySelectorAll('[data-slot="lot-row"]')).toHaveLength(2);

      const beforeAll = urlsFor(page.calls, "/api/billing/lots").length;
      await click(page.win, page.container.querySelector('[data-filter="all"]'));
      const allUrls = urlsFor(page.calls, "/api/billing/lots").slice(beforeAll);
      expect(allUrls).toHaveLength(1);
      expect(allUrls[0]!.searchParams.get("status")).toBeNull();
      expect(allUrls[0]!.searchParams.get("cursor")).toBeNull();
      expect(page.container.querySelectorAll('[data-slot="lot-row"]')).toHaveLength(3);
      expect(page.container.textContent).not.toContain("top_up");
    } finally {
      await page.close();
    }
  });

  test("filter switch enters loading directly without empty or stale-error frames and keeps filter and new rows", async () => {
    const activeGate = Promise.withResolvers<Response>();
    const allGate = Promise.withResolvers<Response>();
    let allPending = false;
    const page = await mountBilling({
      handler: (url) => {
        if (!url.pathname.endsWith("/api/billing/lots")) return DEFAULT_HANDLER(url);
        const status = url.searchParams.get("status");
        if (status === "active") return activeGate.promise;
        if (status === "inactive") return json({ error: "down" }, 503);
        if (allPending) return allGate.promise;
        return json(
          {
            items: [lotRow(1, { id: "lot-1" }), lotRow(2, { id: "lot-2" })],
            nextCursor: null,
          },
          200,
        );
      },
    });
    try {
      const lotsCard = cardAt(page.container, 0);
      expect(lotsCard.querySelectorAll('[data-slot="lot-row"]')).toHaveLength(2);

      // First frame after switching to Active, before the response settles.
      await act(async () => {
        page.container
          .querySelector('[data-filter="active"]')
          ?.dispatchEvent(new page.win.MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      expect(page.container.querySelector('[data-filter="active"]')?.getAttribute("aria-pressed")).toBe("true");
      expect(listShell(lotsCard).getAttribute("data-state")).toBe("initial-loading");
      expect(listShell(lotsCard).getAttribute("aria-busy")).toBe("true");
      expect(lotsCard.querySelector('[data-slot="long-list-empty"]')).toBeNull();
      expect(lotsCard.querySelector('[data-slot="long-list-error"]')).toBeNull();

      await act(async () => {
        activeGate.resolve(json({ items: [lotRow(101, { id: "lot-active-new" })], nextCursor: null }));
      });
      await flush();
      expect(lotsCard.querySelectorAll('[data-slot="lot-row"]')).toHaveLength(1);
      expect(listShell(lotsCard).getAttribute("data-state")).toBe("end");
      expect(page.container.querySelector('[data-filter="active"]')?.getAttribute("aria-pressed")).toBe("true");

      // Produce a visible error face, then switch away while the next read is pending.
      await click(page.win, page.container.querySelector('[data-filter="inactive"]'));
      expect(listShell(lotsCard).getAttribute("data-state")).toBe("error");
      expect(lotsCard.querySelector('[data-slot="long-list-error"]')).not.toBeNull();

      allPending = true;
      await act(async () => {
        page.container
          .querySelector('[data-filter="all"]')
          ?.dispatchEvent(new page.win.MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      expect(page.container.querySelector('[data-filter="all"]')?.getAttribute("aria-pressed")).toBe("true");
      expect(listShell(lotsCard).getAttribute("data-state")).toBe("initial-loading");
      expect(lotsCard.querySelector('[data-slot="long-list-error"]')).toBeNull();
      expect(lotsCard.querySelector('[data-slot="long-list-empty"]')).toBeNull();

      await act(async () => {
        allGate.resolve(
          json(
            {
              items: [lotRow(1, { id: "lot-all-1" }), lotRow(2, { id: "lot-all-2" }), lotRow(3, { id: "lot-all-3" })],
              nextCursor: null,
            },
            200,
          ),
        );
      });
      await flush();
      expect(lotsCard.querySelectorAll('[data-slot="lot-row"]')).toHaveLength(3);
      expect(page.container.querySelector('[data-filter="all"]')?.getAttribute("aria-pressed")).toBe("true");
      const allUrls = urlsFor(page.calls, "/api/billing/lots");
      expect(allUrls.at(-1)!.searchParams.get("status")).toBeNull();
      expect(allUrls.at(-1)!.searchParams.get("cursor")).toBeNull();
    } finally {
      await page.close();
    }
  });

  test("loads more than 25 lots through nextCursor and reaches end state", async () => {
    const firstPage = Array.from({ length: 25 }, (_, i) => lotRow(i));
    const secondPage = Array.from({ length: 5 }, (_, i) => lotRow(i + 25));
    const page = await mountBilling({
      handler: (url) => {
        if (url.pathname.endsWith("/api/billing/lots")) {
          return url.searchParams.get("cursor") === "cursor-lots-2"
            ? json({ items: secondPage, nextCursor: null })
            : json({ items: firstPage, nextCursor: "cursor-lots-2" });
        }
        return DEFAULT_HANDLER(url);
      },
    });
    try {
      const lotsCard = cardAt(page.container, 0);
      expect(lotsCard.querySelectorAll('[data-slot="lot-row"]')).toHaveLength(25);
      expect(listShell(lotsCard).getAttribute("data-state")).toBe("ready");
      await click(page.win, loadMoreButton(lotsCard));
      expect(lotsCard.querySelectorAll('[data-slot="lot-row"]')).toHaveLength(30);
      const lotsUrls = urlsFor(page.calls, "/api/billing/lots");
      expect(lotsUrls).toHaveLength(2);
      expect(lotsUrls[1]!.searchParams.get("cursor")).toBe("cursor-lots-2");
      expect(lotsUrls[1]!.searchParams.get("limit")).toBe("25");
      expect(listShell(lotsCard).getAttribute("data-state")).toBe("end");
      expect(lotsCard.querySelector('[data-slot="long-list-status"]')?.textContent).toBe(
        t("en", "common.longList.noMore"),
      );
      expect(loadMoreButton(lotsCard)).toBeNull();
    } finally {
      await page.close();
    }
  });

  test("loads more than 50 ledger rows through nextCursor", async () => {
    const firstPage = Array.from({ length: 50 }, (_, i) => ledgerRow(i));
    const secondPage = Array.from({ length: 7 }, (_, i) => ledgerRow(i + 50));
    const page = await mountBilling({
      handler: (url) => {
        if (url.pathname.endsWith("/api/billing/ledger")) {
          return url.searchParams.get("cursor") === "ledger-page-2"
            ? json({ items: secondPage, nextCursor: null })
            : json({ items: firstPage, nextCursor: "ledger-page-2" });
        }
        return DEFAULT_HANDLER(url);
      },
    });
    try {
      const ledgerCard = cardAt(page.container, 1);
      expect(ledgerCard.querySelectorAll('[data-slot="ledger-row"]')).toHaveLength(50);
      await click(page.win, loadMoreButton(ledgerCard));
      expect(ledgerCard.querySelectorAll('[data-slot="ledger-row"]')).toHaveLength(57);
      const ledgerUrls = urlsFor(page.calls, "/api/billing/ledger");
      expect(ledgerUrls).toHaveLength(2);
      expect(ledgerUrls[1]!.searchParams.get("cursor")).toBe("ledger-page-2");
      expect(ledgerUrls[1]!.searchParams.get("limit")).toBe("50");
      expect(listShell(ledgerCard).getAttribute("data-state")).toBe("end");
    } finally {
      await page.close();
    }
  });

  test("failed ledger load-more retains rows, makes no automatic retry loop, and retries the same cursor", async () => {
    let failNext = true;
    const firstPage = Array.from({ length: 50 }, (_, i) => ledgerRow(i));
    const page = await mountBilling({
      handler: (url) => {
        if (url.pathname.endsWith("/api/billing/ledger")) {
          if (url.searchParams.get("cursor") === "same-cursor") {
            if (failNext) {
              failNext = false;
              return json({ error: "transient" }, 503);
            }
            return json({ items: [ledgerRow(51, { id: "entry-next" })], nextCursor: null });
          }
          return json({ items: firstPage, nextCursor: "same-cursor" });
        }
        return DEFAULT_HANDLER(url);
      },
    });
    try {
      const ledgerCard = cardAt(page.container, 1);
      expect(ledgerCard.querySelectorAll('[data-slot="ledger-row"]')).toHaveLength(50);

      await click(page.win, loadMoreButton(ledgerCard));
      expect(ledgerCard.querySelectorAll('[data-slot="ledger-row"]')).toHaveLength(50);
      expect(listShell(ledgerCard).getAttribute("data-state")).toBe("error");
      expect(ledgerCard.querySelector('[data-slot="long-list-error"]')).not.toBeNull();

      const ledgerCallCount = urlsFor(page.calls, "/api/billing/ledger").length;
      await flush(10);
      expect(urlsFor(page.calls, "/api/billing/ledger")).toHaveLength(ledgerCallCount);

      await click(page.win, ledgerCard.querySelector('[data-slot="long-list-error"] button'));
      const ledgerUrls = urlsFor(page.calls, "/api/billing/ledger");
      expect(ledgerUrls).toHaveLength(ledgerCallCount + 1);
      expect(ledgerUrls.at(-1)!.searchParams.get("cursor")).toBe("same-cursor");
      expect(ledgerUrls.at(-1)!.searchParams.get("limit")).toBe("50");
      expect(ledgerCard.querySelectorAll('[data-slot="ledger-row"]')).toHaveLength(51);
      expect(ledgerCard.querySelector('[data-slot="long-list-error"]')).toBeNull();
    } finally {
      await page.close();
    }
  });

  test("renders initial loading, loading-more, empty and initial error states through LongListPagination", async () => {
    // Never-resolving pages keep initial-loading visible.
    const loadingPage = await mountBilling({
      handler: (url) => {
        if (url.pathname.endsWith("/api/billing/lots") || url.pathname.endsWith("/api/billing/ledger")) {
          return new Promise<Response>(() => {});
        }
        return DEFAULT_HANDLER(url);
      },
    });
    try {
      for (const index of [0, 1]) {
        const shell = listShell(cardAt(loadingPage.container, index));
        expect(shell.getAttribute("data-state")).toBe("initial-loading");
        expect(shell.getAttribute("aria-busy")).toBe("true");
      }
    } finally {
      await loadingPage.close();
    }

    const emptyPage = await mountBilling();
    try {
      for (const index of [0, 1]) {
        const card = cardAt(emptyPage.container, index);
        expect(listShell(card).getAttribute("data-state")).toBe("empty");
        expect(card.querySelector('[data-slot="long-list-empty"]')).not.toBeNull();
        expect(loadMoreButton(card)).toBeNull();
      }
    } finally {
      await emptyPage.close();
    }

    let failInitial = true;
    const errorPage = await mountBilling({
      handler: (url) => {
        if (url.pathname.endsWith("/api/billing/lots")) {
          if (failInitial) return json({ error: "down" }, 500);
          return json({ items: [lotRow(1)], nextCursor: null });
        }
        return DEFAULT_HANDLER(url);
      },
    });
    try {
      const lotsCard = cardAt(errorPage.container, 0);
      expect(listShell(lotsCard).getAttribute("data-state")).toBe("error");
      expect(lotsCard.querySelector('[data-slot="long-list-error"]')).not.toBeNull();
      failInitial = false;
      await click(errorPage.win, lotsCard.querySelector('[data-slot="long-list-error"] button'));
      expect(lotsCard.querySelectorAll('[data-slot="lot-row"]')).toHaveLength(1);
      expect(listShell(lotsCard).getAttribute("data-state")).toBe("end");
    } finally {
      await errorPage.close();
    }

    // Loading-more keeps loaded rows and marks the list busy.
    const moreGate = Promise.withResolvers<Response>();
    const busyMore = await mountBilling({
      handler: (url) => {
        if (url.pathname.endsWith("/api/billing/ledger")) {
          if (url.searchParams.get("cursor") === "more-cursor") {
            return moreGate.promise;
          }
          return json({ items: [ledgerRow(1)], nextCursor: "more-cursor" });
        }
        return DEFAULT_HANDLER(url);
      },
    });
    try {
      const ledgerCard = cardAt(busyMore.container, 1);
      const button = loadMoreButton(ledgerCard);
      expect(button).not.toBeNull();
      await act(async () => {
        button?.dispatchEvent(new busyMore.win.MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      await flush(2);
      const shell = listShell(ledgerCard);
      expect(shell.getAttribute("data-state")).toBe("loading-more");
      expect(ledgerCard.querySelectorAll('[data-slot="ledger-row"]')).toHaveLength(1);
      await act(async () => {
        moreGate.resolve(json({ items: [ledgerRow(2)], nextCursor: null }));
      });
      await flush();
      expect(ledgerCard.querySelectorAll('[data-slot="ledger-row"]')).toHaveLength(2);
    } finally {
      await busyMore.close();
    }
  });

  test("localizes kind, source and status in EN/ZH, renders absolute UTC and signed amounts, and omits null lot source", async () => {
    const kinds = ["grant", "consume", "expire", "revoke", "adjust"] as const;
    for (const locale of ["en", "zh_CN"] as const) {
      const page = await mountBilling({
        locale,
        handler: (url) => {
          if (url.pathname.endsWith("/api/billing/ledger")) {
            return json({
              items: [
                ledgerRow(1, { kind: "grant", amountMicros: 2_500_000, lotSource: "subscription", createdAt: "2026-12-01T08:09:10.000Z" }),
                ledgerRow(2, { kind: "consume", amountMicros: -1_250_000, lotId: null, lotSource: null }),
                ...kinds.slice(2).map((kind, index) =>
                  ledgerRow(index + 3, { kind, amountMicros: 0, lotSource: null, lotId: null }),
                ),
              ],
              nextCursor: null,
            });
          }
          if (url.pathname.endsWith("/api/billing/lots")) {
            return json({ items: [lotRow(1, { source: "comp", status: "expired" })], nextCursor: null });
          }
          return json(billingRead());
        },
      });
      try {
        const ledgerCard = cardAt(page.container, 1);
        const rows = [...ledgerCard.querySelectorAll('[data-slot="ledger-row"]')];
        expect(rows).toHaveLength(5);
        const expectedKinds = [
          t(locale, "workspace.billingLedgerKindGrant"),
          t(locale, "workspace.billingLedgerKindConsume"),
          t(locale, "workspace.billingLedgerKindExpire"),
          t(locale, "workspace.billingLedgerKindRevoke"),
          t(locale, "workspace.billingLedgerKindAdjust"),
        ];
        rows.forEach((row, index) => {
          expect(row.textContent).toContain(expectedKinds[index]!);
        });
        expect(rows[0]!.querySelector("time")?.getAttribute("dateTime")).toBe("2026-12-01T08:09:10.000Z");
        expect(rows[0]!.querySelector("time")?.textContent).toBe("2026-12-01 08:09 UTC");
        expect(rows[0]!.textContent).toContain("+2.50 Credits");
        expect(rows[1]!.textContent).toContain("-1.25 Credits");
        expect(rows[0]!.lastElementChild?.className).toContain("text-(--tone-success-fg)");
        expect(rows[1]!.lastElementChild?.className).not.toContain("text-(--tone-success-fg)");
        expect(rows[0]!.className).toContain("grid-cols-12");
        expect(rows[0]!.querySelector('[data-slot="ledger-lot-source"]')?.textContent).toContain(
          t(locale, "workspace.billingLotSourceSubscription"),
        );
        expect(rows[1]!.querySelector('[data-slot="ledger-lot-source"]')).toBeNull();
        for (const raw of ["grant", "consume", "expire", "revoke", "adjust", "subscription", "top_up"]) {
          expect(ledgerCard.textContent).not.toContain(raw);
        }
        const lotSource = page.container.querySelector('[data-slot="lot-row"] [data-slot="status-badge"]');
        expect(lotSource?.textContent).toBe(t(locale, "workspace.billingLotStatusExpired"));
      } finally {
        await page.close();
      }
    }
  });
});

type Membership = NonNullable<SpaBoot["memberships"]>[number];

const settingsBoot = (memberships: Membership[]): SpaBoot => ({
  locale: "en",
  login: "dana",
  name: "Dana",
  workspaceRef: "ws_acme",
  deploymentMode: "saas",
  memberships,
});

const settingsMembership = (overrides: Partial<Membership> = {}): Membership => ({
  id: "ws_acme",
  slug: "acme",
  name: "Acme",
  role: "owner",
  plan: "Pro",
  planId: "pro",
  ...overrides,
});

describe("WorkspaceSettingsPage billing integration", () => {
  const mountSettings = async (url: string, memberships: Membership[], handler: FetchHandler) => {
    const { win, cleanup } = installDom(url);
    const boot = settingsBoot(memberships);
    (win as unknown as { __BOOT__: SpaBoot }).__BOOT__ = boot;
    const calls: string[] = [];
    const realFetch = stubFetch(calls, handler);
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot })));
    await flush();
    return {
      win: win as unknown as Window,
      container: container as unknown as DomElement,
      calls,
      async close() {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      },
    };
  };

  test("mounts WorkspaceBillingTab only on first Billing activation for SaaS Free/Pro", async () => {
    const memberships = [settingsMembership()];
    const page = await mountSettings(
      "http://localhost/dashboard/ws_acme/settings",
      memberships,
      DEFAULT_HANDLER,
    );
    try {
      expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).toBeNull();
      expect(page.calls.filter((url) => url.includes("/api/billing"))).toEqual([]);

      const tabs = page.container.querySelectorAll('[role="tab"]');
      await click(page.win, tabs[1] as unknown as DomElement);
      expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).not.toBeNull();
      expect(groupCards(page.container)).toHaveLength(2);
      expect(urlsFor(page.calls, "/api/billing/lots")).toHaveLength(1);
      expect(urlsFor(page.calls, "/api/billing/ledger")).toHaveLength(1);

      // Keep-alive after switching away and back, without re-fetching.
      await click(page.win, page.container.querySelectorAll('[role="tab"]')[2] as unknown as DomElement);
      expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).not.toBeNull();
      await click(page.win, page.container.querySelectorAll('[role="tab"]')[1] as unknown as DomElement);
      expect(urlsFor(page.calls, "/api/billing/lots")).toHaveLength(1);
    } finally {
      await page.close();
    }

    for (const bootMemberships of [
      [settingsMembership({ plan: "Unlimited", planId: "unlimited" })],
      [],
    ]) {
      const blocked = await mountSettings(
        "http://localhost/dashboard/ws_acme/settings?tab=billing",
        bootMemberships,
        DEFAULT_HANDLER,
      );
      try {
        expect(blocked.container.querySelector('[data-slot="workspace-billing-tab"]')).toBeNull();
        expect(blocked.calls.filter((url) => url.includes("/api/billing"))).toEqual([]);
      } finally {
        await blocked.close();
      }
    }
  });

  test("switching workspace resets billing rows, cursor and banner", async () => {
    const memberships = [
      settingsMembership(),
      settingsMembership({ id: "ws_beta", slug: "beta", name: "Beta", plan: "Free", planId: "free" }),
    ];
    const page = await mountSettings(
      "http://localhost/dashboard/ws_acme/settings?tab=billing",
      memberships,
      (url) => {
        const beta = url.pathname.startsWith("/dashboard/ws_beta/");
        if (url.pathname.endsWith("/api/billing/lots")) {
          if (beta) return json({ items: [lotRow(20, { source: "subscription" })], nextCursor: null });
          return url.searchParams.get("cursor") === "acme-next"
            ? json({ items: [lotRow(11)], nextCursor: null })
            : json({ items: [lotRow(10, { source: "top_up" })], nextCursor: "acme-next" });
        }
        if (url.pathname.endsWith("/api/billing/ledger")) {
          return json({ items: [], nextCursor: null });
        }
        return beta ? json(billingRead()) : json({ error: "acme billing read failed" }, 500);
      },
    );
    try {
      expect(page.container.querySelector('[data-slot="billing-banner"]')).not.toBeNull();
      expect(page.container.textContent).toContain(t("en", "workspace.billingLotSourceTopUp"));

      // Advance acme lots cursor so a non-reset pager would carry a cursor over.
      await click(page.win, loadMoreButton(cardAt(page.container, 0)));
      expect(urlsFor(page.calls, "/api/billing/lots").at(-1)!.searchParams.get("cursor")).toBe("acme-next");

      const betaLotsStart = urlsFor(page.calls, "/api/billing/lots").length;
      await act(async () => {
        page.win.history.pushState(null, "", "/dashboard/ws_beta/settings?tab=billing");
        page.win.dispatchEvent(new page.win.PopStateEvent("popstate"));
      });
      await flush();

      const betaLots = urlsFor(page.calls, "/api/billing/lots").slice(betaLotsStart);
      expect(betaLots.length).toBeGreaterThanOrEqual(1);
      for (const url of betaLots) {
        expect(url.pathname).toBe("/dashboard/ws_beta/api/billing/lots");
        expect(url.searchParams.get("cursor")).toBeNull();
      }
      expect(page.container.querySelector('[data-slot="billing-banner"]')).toBeNull();
      expect(page.container.textContent).not.toContain(t("en", "workspace.billingLotSourceTopUp"));
      expect(page.container.textContent).toContain(t("en", "workspace.billingLotSourceSubscription"));
    } finally {
      await page.close();
    }
  });
});

// Dynamic import of WorkspaceBillingProvider avoids breaking pre-existing billing-tab tests
// at the Task 1 red baseline while src/spa/workspace-billing.tsx does not yet exist.
describe("WorkspaceBillingTab Top-Up context integration, Past Due and cancellation", () => {
  async function mountUnderProvider(options: {
    locale?: "en" | "zh_CN";
    subscription?: Record<string, unknown>;
    path?: string;
  }) {
    const { WorkspaceBillingProvider } = await import("../../src/spa/workspace-billing");
    const locale = options.locale ?? "en";
    const path = options.path ?? "/dashboard/ws_acme/settings?tab=billing";
    const { win, cleanup } = installDom(`http://localhost${path}`);
    clearQueryCache();
    const boot: SpaBoot = {
      locale,
      login: "dana",
      name: "Dana",
      workspaceRef: "ws_acme",
      deploymentMode: "saas",
      memberships: [{ id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }],
    };
    (win as unknown as { __BOOT__: SpaBoot }).__BOOT__ = boot;

    const calls: Array<{ url: string; method: string }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      calls.push({ url: `${url.pathname}${url.search}`, method: (init?.method ?? "GET").toUpperCase() });
      if (url.pathname.endsWith("/api/billing/lots")) {
        return json({
          items: [
            {
              id: "lot_topup_never",
              source: "top_up",
              grantedMicros: 64_000_000,
              remainingMicros: 50_000_000,
              expiresAt: null,
              createdAt: "2026-12-10T00:00:00.000Z",
              status: "active",
            },
          ],
          nextCursor: null,
        });
      }
      if (url.pathname.endsWith("/api/billing/ledger")) return json({ items: [], nextCursor: null });
      if (url.pathname.endsWith("/api/billing/catalog")) {
        return json({
          checkoutOpen: true,
          plans: [],
          packs: [
            {
              id: "pack_billing_tab",
              name: "Billing Tab Pack",
              priceCents: 1500,
              creditMicros: 64_000_000,
              maxQuantity: 5,
              sortOrder: 10,
              packVersionId: "pack_billing_tab:v1",
            },
          ],
        });
      }
      if (url.pathname.endsWith("/api/settings/review-usage")) {
        return json({
          month: "2026-12",
          sharedReviews: 1,
          ownReviews: 0,
          sharedBot: "available",
          plan: { id: "pro", name: "Pro" },
          usageBreakdown: { sharedCreditsMicros: 5_000_000, ownCreditsMicros: 0 },
          quota: null,
        });
      }
      if (url.pathname.endsWith("/api/billing")) {
        const base = billingRead(null);
        return json({
          ...base,
          subscription: {
            status: "active",
            paymentStatus: "current",
            currentPeriodStart: "2026-12-01T00:00:00.000Z",
            currentPeriodEnd: "2027-01-01T00:00:00.000Z",
            cancelAtPeriodEnd: false,
            graceUntil: null,
            ...options.subscription,
          },
          plan: { id: "pro", name: "Pro" },
          billingConfigured: true,
          lowBalanceWarningPercent: 22,
          credits: { balanceMicros: 50_000_000, reservedMicros: 0, includedRemainingMicros: 50_000_000 },
        });
      }
      return json({ items: [], nextCursor: null });
    }) as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        createElement(
          WorkspaceBillingProvider,
          { boot, workspaceRef: "ws_acme" },
          createElement(WorkspaceBillingTab, { locale, deploymentMode: "saas", planId: "pro" }),
        ),
      );
    });
    await flush(12);

    return {
      win: win as unknown as Window,
      container: container as unknown as DomElement,
      calls,
      billingGets: () =>
        calls.filter((call) => call.method === "GET" && /\/api\/billing(\?|$)/.test(call.url)),
      mountSettings: async () => {
        await act(async () => {
          root.render(
            createElement(
              WorkspaceBillingProvider,
              { boot, workspaceRef: "ws_acme" },
              createElement(WorkspaceSettingsPage, { boot }),
            ),
          );
        });
        await flush(12);
      },
      close: async () => {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        clearQueryCache();
        cleanup();
      },
    };
  }

  for (const locale of ["en", "zh_CN"] as const) {
    const lifecycleCases = [
      {
        name: "Past Due",
        subscription: { paymentStatus: "past_due", graceUntil: "2027-01-15T00:00:00.000Z" },
      },
      { name: "cancellation scheduled", subscription: { cancelAtPeriodEnd: true } },
      { name: "cancelled", subscription: { status: "canceled" } },
    ];
    for (const lifecycle of lifecycleCases) {
      test(`renders Top-Up lots with never-expires label, one shared billing read and no legacy anchors on ${lifecycle.name} (${locale})`, async () => {
        const view = await mountUnderProvider({ locale, subscription: lifecycle.subscription });
        try {
          expect(view.container.querySelector('[data-slot="workspace-billing-tab"]')).not.toBeNull();
          expect(view.billingGets()).toHaveLength(1);

          const lotRows = [...view.container.querySelectorAll('[data-slot="lot-row"]')];
          expect(lotRows.length).toBeGreaterThanOrEqual(1);
          expect(lotRows[0]!.textContent).toContain(t(locale, "workspace.billingLotSourceTopUp"));
          expect(lotRows[0]!.textContent).toContain(t(locale, "workspace.billingLotNever"));
          expect(view.container.querySelector('a[href="#billing"], a[href="#records"]')).toBeNull();
        } finally {
          await view.close();
        }
      });
    }
  }

  test("settings ?tab=billing renders one shared billing read and never converts #billing/#records hashes into anchors", async () => {
    const view = await mountUnderProvider({
      locale: "en",
      subscription: { paymentStatus: "past_due", graceUntil: "2027-01-15T00:00:00.000Z" },
      path: "/dashboard/ws_acme/settings?tab=billing#billing",
    });
    try {
      await view.mountSettings();
      expect(view.win.location.search).toContain("tab=billing");
      expect(view.container.querySelector('[data-slot="workspace-billing-tab"]')).not.toBeNull();
      expect(view.container.querySelector('a[href="#billing"], a[href="#records"]')).toBeNull();
      expect(view.billingGets()).toHaveLength(1);
    } finally {
      await view.close();
    }
  });
});
