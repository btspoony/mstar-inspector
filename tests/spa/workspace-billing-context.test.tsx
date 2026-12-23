import { afterEach, describe, expect, test } from "bun:test";
import { StrictMode, act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { clearQueryCache } from "../../src/spa/query-cache";
import {
  WorkspaceBillingProvider,
  useWorkspaceBilling,
  type WorkspaceBillingContextValue,
} from "../../src/spa/workspace-billing";
import { installDom } from "./dom";

/**
 * Pinned context interface consumed by these tests (plan Task 2):
 * - `WorkspaceBillingProvider` accepts `{ boot, workspaceRef?, children }`.
 * - `WorkspaceBillingContextValue` exposes `billing`, `usage`, `canManage`,
 *   `modalOpen`, `openModal(options?: { returnPath?: string })`, `closeModal()`,
 *   and `refreshBilling(): Promise<void>`.
 * - `Layout` mounts the provider inside `DashboardChrome` (never on excluded faces).
 */

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const billingPayload = (planId: string, balanceMicros: number, overrides: Record<string, unknown> = {}) => ({
  workspaceId: "ws_synth",
  plan: { id: planId, name: planId === "free" ? "Free" : planId === "unlimited" ? "Unlimited" : "Pro" },
  billingConfigured: true,
  subscription: {
    status: "active",
    paymentStatus: "current",
    currentPeriodStart: "2026-12-01T00:00:00.000Z",
    currentPeriodEnd: "2027-01-01T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    graceUntil: null,
  },
  credits: { balanceMicros, reservedMicros: 0, includedRemainingMicros: balanceMicros },
  lowBalanceWarningPercent: 22,
  pendingFreeGrant: null,
  lots: [],
  ledger: [],
  ...overrides,
});

const usagePayload = (planId = "pro") => ({
  month: "2026-12",
  sharedReviews: 5,
  ownReviews: 2,
  sharedBot: planId === "free" ? "not-in-plan" : "available",
  plan: { id: planId, name: planId === "free" ? "Free" : "Pro" },
  usageBreakdown: { sharedCreditsMicros: 12_000_000, ownCreditsMicros: 3_000_000 },
  quota: null,
});

const catalogPayload = () => ({
  checkoutOpen: true,
  plans: [
    {
      id: "pro",
      name: "Pro",
      priceCents: 2900,
      includedMembers: 5,
      includedCreditMicros: 200_000_000,
      creditsUnlimited: false,
      appsPerWorkspace: 3,
      sharedBotAllowed: true,
    },
  ],
  packs: [
    {
      id: "pack_ctx_a",
      name: "Context Pack A",
      priceCents: 1500,
      creditMicros: 60_000_000,
      maxQuantity: 6,
      sortOrder: 10,
      packVersionId: "pack_ctx_a:v1",
    },
  ],
});

type Membership = NonNullable<SpaBoot["memberships"]>[number];

const member = (overrides: Partial<Membership> = {}): Membership => ({
  id: "ws_acme",
  slug: "acme",
  name: "Acme",
  role: "owner",
  plan: "Pro",
  planId: "pro",
  ...overrides,
});

const makeBoot = (overrides: Partial<SpaBoot> = {}): SpaBoot => ({
  locale: "en",
  login: "synthetic-owner",
  name: "Synthetic Owner",
  workspaceRef: "ws_acme",
  deploymentMode: "saas",
  supportGrants: [],
  memberships: [member()],
  ...overrides,
});

type FetchRecord = { url: string; path: string; method: string };
type FetchHandler = (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await act(async () => {});
}

function installFetch(handler: FetchHandler): { calls: FetchRecord[]; restore: () => void } {
  const realFetch = globalThis.fetch;
  const calls: FetchRecord[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const raw = String(input);
    const url = new URL(raw, "http://localhost");
    calls.push({ url: raw, path: url.pathname, method: (init?.method ?? "GET").toUpperCase() });
    const custom = handler(url, init);
    if (custom !== undefined) return custom;
    if (url.pathname.endsWith("/api/billing/catalog")) return json(catalogPayload());
    if (url.pathname.endsWith("/api/settings/review-usage")) {
      return json(usagePayload(url.pathname.includes("beta") ? "free" : "pro"));
    }
    if (url.pathname.endsWith("/api/billing")) return json(billingPayload("pro", 50_000_000));
    if (url.pathname.endsWith("/api/billing/lots") || url.pathname.endsWith("/api/billing/ledger")) {
      return json({ items: [], nextCursor: null });
    }
    return json({ error: "not_found" }, 404);
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = realFetch;
    },
  };
}

function billingCalls(calls: FetchRecord[]): FetchRecord[] {
  return calls.filter(
    (call) =>
      call.method === "GET" &&
      (call.path.endsWith("/api/billing") || call.path.includes("/api/billing/")),
  );
}

type Capture = { current: WorkspaceBillingContextValue | null };

function contextOf(capture: Capture): WorkspaceBillingContextValue {
  if (capture.current === null) throw new Error("billing context was not mounted");
  return capture.current;
}

function Probe({ slot, capture }: { slot: string; capture: Capture }) {
  const value = useWorkspaceBilling();
  useEffect(() => {
    capture.current = value;
  });
  return (
    <output data-probe={slot}>
      {JSON.stringify({
        balance: value.billing?.credits.balanceMicros ?? null,
        planId: value.billing?.plan.id ?? null,
        usageMonth: value.usage?.month ?? null,
        canManage: value.canManage,
        modalOpen: value.modalOpen,
      })}
    </output>
  );
}

const readProbe = (win: Window, slot: string) => {
  const node = win.document.querySelector(`[data-probe="${slot}"]`);
  expect(node).not.toBeNull();
  return JSON.parse(node!.textContent || "{}") as {
    balance: number | null;
    planId: string | null;
    usageMonth: string | null;
    canManage: boolean;
    modalOpen: boolean;
  };
};

async function mountProvider(options: {
  boot?: SpaBoot;
  path?: string;
  workspaceRef?: string | null;
  handler?: FetchHandler;
}) {
  const path = options.path ?? "/dashboard/ws_acme/settings?tab=plan-usage";
  const { win, cleanup } = installDom(`http://localhost${path}`);
  clearQueryCache();
  const fetchStub = installFetch(options.handler ?? (() => undefined));
  const boot = options.boot ?? makeBoot();
  (win as unknown as { __BOOT__: SpaBoot }).__BOOT__ = boot;
  const capture: Capture = { current: null };
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const workspaceRef = options.workspaceRef === undefined ? "ws_acme" : options.workspaceRef;

  await act(async () => {
    root.render(
      <WorkspaceBillingProvider boot={boot} workspaceRef={workspaceRef}>
        <Probe slot="one" capture={capture} />
      </WorkspaceBillingProvider>,
    );
  });
  await flush(10);

  return {
    win: win as unknown as Window,
    boot,
    calls: fetchStub.calls,
    capture,
    read: (slot = "one") => readProbe(win as unknown as Window, slot),
    rerenderWorkspace: async (nextPath: string, nextRef: string | null) => {
      await act(async () => {
        win.history.pushState(null, "", nextPath);
        win.dispatchEvent(new win.PopStateEvent("popstate"));
        root.render(
          <WorkspaceBillingProvider boot={boot} workspaceRef={nextRef}>
            <Probe slot="one" capture={capture} />
          </WorkspaceBillingProvider>,
        );
      });
      await flush(4);
    },
    close: async () => {
      await act(async () => root.unmount());
      fetchStub.restore();
      clearQueryCache();
      cleanup();
    },
  };
}

afterEach(() => {
  clearQueryCache();
});

describe("WorkspaceBillingProvider shared reads and state", () => {
  test("deduplicates billing, catalog and usage reads across two consumers and StrictMode", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings?tab=plan-usage");
    clearQueryCache();
    const fetchStub = installFetch(() => undefined);
    const captureA: Capture = { current: null };
    const captureB: Capture = { current: null };
    const host = win.document.createElement("div");
    win.document.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <WorkspaceBillingProvider boot={makeBoot()} workspaceRef="ws_acme">
              <Probe slot="a" capture={captureA} />
              <Probe slot="b" capture={captureB} />
            </WorkspaceBillingProvider>
          </StrictMode>,
        );
      });
      await flush(12);

      expect(readProbe(win as unknown as Window, "a").balance).toBe(50_000_000);
      expect(readProbe(win as unknown as Window, "b").balance).toBe(50_000_000);
      expect(contextOf(captureA)).toBe(contextOf(captureB));
      const getCount = (suffix: string) =>
        fetchStub.calls.filter((call) => call.method === "GET" && call.path.endsWith(suffix)).length;
      expect(getCount("/api/billing")).toBe(1);
      expect(getCount("/api/billing/catalog")).toBe(1);
      expect(getCount("/api/settings/review-usage")).toBe(1);
      expect(readProbe(win as unknown as Window, "a").usageMonth).toBe("2026-12");
    } finally {
      await act(async () => root.unmount());
      fetchStub.restore();
      clearQueryCache();
      cleanup();
    }
  });

  test("exposes modal open/close controls and updates modalOpen predictably", async () => {
    const view = await mountProvider({});
    try {
      expect(view.read().modalOpen).toBe(false);
      await act(async () => {
        contextOf(view.capture).openModal();
      });
      expect(view.read().modalOpen).toBe(true);
      await act(async () => {
        contextOf(view.capture).closeModal();
      });
      expect(view.read().modalOpen).toBe(false);
      await act(async () => {
        contextOf(view.capture).openModal({ returnPath: "/dashboard/ws_acme/repos/7" });
      });
      expect(view.read().modalOpen).toBe(true);
    } finally {
      await view.close();
    }
  });

  test("refreshBilling bypasses fresh cache with one forced read and publishes updated balance", async () => {
    let billingReads = 0;
    const view = await mountProvider({
      handler: (url) => {
        if (url.pathname.endsWith("/api/billing") && !url.pathname.endsWith("/catalog")) {
          billingReads += 1;
          return json(billingPayload("pro", billingReads === 1 ? 50_000_000 : 75_000_000));
        }
        return undefined;
      },
    });
    try {
      expect(view.read().balance).toBe(50_000_000);
      expect(billingReads).toBe(1);
      const before = view.calls.length;
      await act(async () => {
        await contextOf(view.capture).refreshBilling();
      });
      await flush(8);
      expect(view.read().balance).toBe(75_000_000);
      const newBillingGets = view.calls.slice(before).filter((call) => call.path.endsWith("/api/billing"));
      expect(newBillingGets).toHaveLength(1);
    } finally {
      await view.close();
    }
  });

  test("refreshCatalog retries a failed catalog read and clears catalogFailed", async () => {
    let catalogReads = 0;
    const view = await mountProvider({
      handler: (url) => {
        if (url.pathname.endsWith("/api/billing/catalog")) {
          catalogReads += 1;
          return catalogReads === 1
            ? json({ error: "billing_catalog_unavailable" }, 503)
            : json(catalogPayload());
        }
        return undefined;
      },
    });
    try {
      expect(catalogReads).toBe(1);
      expect(contextOf(view.capture).catalogFailed).toBe(true);
      expect(contextOf(view.capture).catalog).toBeNull();

      await act(async () => {
        await contextOf(view.capture).refreshCatalog();
      });
      await flush(8);

      expect(catalogReads).toBe(2);
      expect(contextOf(view.capture).catalogFailed).toBe(false);
      expect(contextOf(view.capture).catalog?.packs.map((pack) => pack.id)).toEqual(["pack_ctx_a"]);
    } finally {
      await view.close();
    }
  });

  test("background refreshBilling failure preserves loaded billing without raising billingFailed", async () => {
    let failBilling = false;
    const view = await mountProvider({
      handler: (url) => {
        if (url.pathname.endsWith("/api/billing") && !url.pathname.endsWith("/catalog")) {
          return failBilling
            ? json({ error: "internal_error" }, 500)
            : json(billingPayload("pro", 50_000_000));
        }
        return undefined;
      },
    });
    try {
      expect(view.read().balance).toBe(50_000_000);
      failBilling = true;
      await act(async () => {
        const result = await contextOf(view.capture).refreshBilling();
        expect(result).toBeNull();
      });
      await flush(8);
      expect(view.read().balance).toBe(50_000_000);
      expect(contextOf(view.capture).billingFailed).toBe(false);
    } finally {
      await view.close();
    }
  });

  test("resets billing and modal state on workspace switch without leaking the prior workspace role", async () => {
    const { promise: betaResponse, resolve: releaseBeta } = Promise.withResolvers<Response>();
    const memberships = [
      member({ id: "ws_alpha", slug: "alpha", name: "Alpha", role: "owner", planId: "pro", plan: "Pro" }),
      member({ id: "ws_beta", slug: "beta", name: "Beta", role: "member", planId: "free", plan: "Free" }),
    ];
    const view = await mountProvider({
      boot: makeBoot({ memberships, workspaceRef: "ws_alpha" }),
      path: "/dashboard/ws_alpha/settings?tab=plan-usage",
      workspaceRef: "ws_alpha",
      handler: (url) => {
        if (url.pathname === "/dashboard/ws_alpha/api/billing") return json(billingPayload("pro", 50_000_000));
        if (url.pathname === "/dashboard/ws_beta/api/billing") return betaResponse;
        return undefined;
      },
    });
    try {
      expect(view.read().balance).toBe(50_000_000);
      expect(view.read().canManage).toBe(true);
      await act(async () => {
        contextOf(view.capture).openModal();
      });
      expect(view.read().modalOpen).toBe(true);

      await view.rerenderWorkspace("/dashboard/ws_beta/settings?tab=plan-usage", "ws_beta");

      const midSwitch = view.read();
      expect(midSwitch.balance).toBeNull();
      expect(midSwitch.canManage).toBe(false);
      expect(midSwitch.modalOpen).toBe(false);

      await act(async () => {
        releaseBeta(json(billingPayload("free", 30_000_000)));
      });
      await flush(10);
      expect(view.read().balance).toBe(30_000_000);
      expect(view.read().planId).toBe("free");
      expect(view.read().canManage).toBe(false);
    } finally {
      await view.close();
    }
  });
});

describe("WorkspaceBillingProvider excluded states issue zero billing reads", () => {
  const cases: Array<{
    name: string;
    path: string;
    workspaceRef: string | null;
    boot: SpaBoot;
  }> = [
    {
      name: "self-hosted",
      path: "/dashboard/ws_acme/settings",
      workspaceRef: "ws_acme",
      boot: makeBoot({ deploymentMode: "self-hosted" }),
    },
    {
      name: "unlimited",
      path: "/dashboard/ws_acme/settings",
      workspaceRef: "ws_acme",
      boot: makeBoot({ memberships: [member({ plan: "Unlimited", planId: "unlimited" })] }),
    },
    {
      name: "login",
      path: "/dashboard/login",
      workspaceRef: null,
      boot: makeBoot({ workspaceRef: undefined, memberships: [] }),
    },
    {
      name: "needsWorkspace",
      path: "/dashboard/ws_acme/settings",
      workspaceRef: "ws_acme",
      boot: makeBoot({ needsWorkspace: true }),
    },
    {
      name: "supportOnly",
      path: "/dashboard/ws_acme/settings",
      workspaceRef: "ws_acme",
      boot: makeBoot({ supportOnly: true }),
    },
    {
      name: "unresolved membership",
      path: "/dashboard/ws_unknown/settings",
      workspaceRef: "ws_unknown",
      boot: makeBoot({ memberships: [member()] }),
    },
  ];

  for (const item of cases) {
    test(`provider direct: zero billing reads on ${item.name} even after refreshBilling()`, async () => {
      const view = await mountProvider({
        path: item.path,
        workspaceRef: item.workspaceRef,
        boot: item.boot,
      });
      try {
        expect(billingCalls(view.calls)).toEqual([]);
        expect(view.read().balance).toBeNull();
        await act(async () => {
          await contextOf(view.capture).refreshBilling();
        });
        await flush(4);
        expect(billingCalls(view.calls)).toEqual([]);
        if (item.name === "unresolved membership") expect(view.read().canManage).toBe(false);
      } finally {
        await view.close();
      }
    });

    test(`real Layout: zero billing reads and no ambient pill on ${item.name}`, async () => {
      const { win, cleanup } = installDom(`http://localhost${item.path}`);
      clearQueryCache();
      const fetchStub = installFetch(() => undefined);
      const host = win.document.createElement("div");
      win.document.body.appendChild(host);
      const root = createRoot(host as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <Layout boot={item.boot} pathname={item.path.split("?")[0]!} flash={null}>
              <div>page</div>
            </Layout>,
          );
        });
        await flush(10);
        expect(billingCalls(fetchStub.calls)).toEqual([]);
        expect(win.document.querySelector('[data-slot="top-up-pill"]')).toBeNull();
        expect(win.document.querySelector('[data-slot="mobile-top-up-strip"]')).toBeNull();
      } finally {
        await act(async () => root.unmount());
        fetchStub.restore();
        clearQueryCache();
        cleanup();
      }
    });
  }
});
