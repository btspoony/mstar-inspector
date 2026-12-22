import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Element as DomElement, Window } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { installDom } from "./dom";

const PATH = "/dashboard/ws_acme/settings";

const QUOTA = {
  usedRp: 750,
  limitRp: 2000,
  sharedRp: 620,
  byokRp: 130,
  rpPerCredit: 20,
  profileVersion: 2,
  profileFrom: "2026-11-01",
  resetOn: "2026-12-01",
};

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

const boot: SpaBoot = {
  locale: "en",
  login: "dana",
  name: "Dana",
  workspaceRef: "ws_acme",
  deploymentMode: "saas",
  memberships: [{ id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
};

const usage = (beta = false) => ({
  month: "2026-11",
  sharedReviews: beta ? 3 : 12,
  ownReviews: 0,
  sharedBot: "available",
  plan: { id: beta ? "free" : "pro", name: beta ? "Free" : "Pro" },
  usageBreakdown: beta
    ? { sharedCreditsMicros: 0, ownCreditsMicros: 10_000_000 }
    : { sharedCreditsMicros: 15_000_000, ownCreditsMicros: 1_500_000 },
  quota: QUOTA,
});

const billing = (beta = false) => ({
  workspaceId: beta ? "ws_beta" : "ws_acme",
  plan: { id: beta ? "free" : "pro", name: beta ? "Free" : "Pro" },
  subscription: {
    status: "active",
    paymentStatus: "current",
    currentPeriodStart: "2026-11-15T00:00:00.000Z",
    currentPeriodEnd: "2026-12-15T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    graceUntil: null,
  },
  credits: {
    balanceMicros: beta ? 40_000_000 : 83_500_000,
    reservedMicros: 0,
    includedRemainingMicros: beta ? 40_000_000 : 83_500_000,
  },
  lots: [],
  ledger: [],
  updatedAt: "2026-11-16T00:00:00.000Z",
});

function stubPageFetch(): typeof fetch {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/api/settings/review-usage")) {
      return json(usage(url.startsWith("/dashboard/ws_beta/")));
    }
    if (url.endsWith("/api/billing/catalog")) {
      return json({ plans: [] });
    }
    if (url.endsWith("/api/billing")) {
      return json(billing(url.startsWith("/dashboard/ws_beta/")));
    }
    if (url.includes("/api/billing/ledger")) {
      return json({ items: [], nextCursor: null });
    }
    return json({ grants: [] });
  }) as unknown as typeof fetch;
  return realFetch;
}

async function click(win: Window, node: DomElement | null | undefined): Promise<void> {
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
  await act(async () => {});
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {});
  }
}

const pageTabs = (container: DomElement): DomElement[] => [
  ...container.querySelectorAll('[role="tab"]'),
];

async function mountPage(locale: SpaBoot["locale"]) {
  const { win, cleanup } = installDom(`http://localhost${PATH}`);
  const realFetch = stubPageFetch();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () =>
    root.render(createElement(WorkspaceSettingsPage, { boot: { ...boot, locale } })),
  );
  await flush();
  return {
    win,
    container: container as unknown as DomElement,
    async close() {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

describe("workspace settings tabs", () => {
  test("both faces are in the bar, plan usage first, and neither ever prints the wire's unit", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const page = await mountPage(locale);
      expect(pageTabs(page.container).map((tab) => tab.textContent)).toEqual([
        t(locale, "workspace.tabPlanUsage"),
        t(locale, "workspace.tabConfiguration"),
      ]);
      expect(page.container.textContent).toContain("Pro");
      expect(page.container.textContent).toContain(
        t(locale, "workspace.planUsageUsedOfTotal", { used: "16.50", total: "100.00" }),
      );
      const content = page.container.textContent ?? "";
      expect(content).not.toMatch(/\bRP\b/);
      expect(content).not.toMatch(/quota version|v2/i);
      await page.close();
    }
  });

  test("the hidden face mounts only when opened and stays mounted afterwards", async () => {
    const page = await mountPage("en");
    const [quotaTab, configurationTab] = pageTabs(page.container);
    const panels = () => [...page.container.querySelectorAll('[data-slot="tabs-content"]')];

    // Opening the page fills the plan/usage face alone: the configuration rows
    // wait for the tab.
    expect(panels().map((node) => node.getAttribute("data-state"))).toEqual(["active", "inactive"]);
    expect(panels()[0]!.textContent).toContain(t("en", "workspace.planUsageAllowanceHeading"));
    expect(panels()[1]!.textContent).toBe("");
    expect(page.container.textContent ?? "").not.toContain(t("en", "workspace.defaultPolicyHeading"));

    await click(page.win, configurationTab);
    expect(panels().map((node) => node.getAttribute("data-state"))).toEqual(["inactive", "active"]);
    const configuration = panels()[1]!;
    expect(configuration.textContent).toContain(t("en", "workspace.defaultPolicyHeading"));
    expect(configuration.textContent).toContain(t("en", "workspace.nameHeading"));
    expect(panels()[0]!.textContent).toContain("83.50 Credits");

    await click(page.win, quotaTab);
    expect(panels().map((node) => node.getAttribute("data-state"))).toEqual(["active", "inactive"]);
    // The visited face is kept alive, not remounted.
    expect(panels()[1]).toBe(configuration);
    expect(configuration.textContent).toContain(t("en", "workspace.defaultPolicyHeading"));
    await page.close();
  });

  test("opening Configuration triggers no settings reads; a revisit re-reads nothing", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/api/settings/review-usage")) return json(usage());
      if (url.endsWith("/api/billing/catalog")) return json({ plans: [] });
      if (url.endsWith("/api/billing")) return json(billing());
      if (url.includes("/api/billing/ledger")) return json({ items: [], nextCursor: null });
      return json({ grants: [] });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot })));
      await flush();
      // The first paint owns the plan/usage face's review usage, billing,
      // ledger and catalog reads; catalog waits for billing configuration.
      expect(calls).toEqual([
        "/dashboard/ws_acme/api/settings/review-usage",
        "/dashboard/ws_acme/api/billing",
        "/dashboard/ws_acme/api/billing/ledger",
        "/dashboard/ws_acme/api/billing/catalog",
      ]);

      const tabs = () => [...container.querySelectorAll('[role="tab"]')];
      await click(win, tabs()[1]);
      expect(calls).toHaveLength(4);
      expect(calls.some((url) => /api\/settings\/(concurrency|multi-push|check-min-score)/.test(url))).toBe(
        false,
      );

      await click(win, tabs()[0]);
      await click(win, tabs()[1]);
      expect(calls).toHaveLength(4);
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("switching the workspace reloads the plan usage face with the new workspace's data", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const realFetch = stubPageFetch();
    const calls: string[] = [];
    const wrapped = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      calls.push(String(input));
      return wrapped(input as RequestInfo, init);
    }) as unknown as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const text = () => container.textContent ?? "";
    try {
      await act(async () =>
        root.render(
          createElement(WorkspaceSettingsPage, {
            boot: {
              ...boot,
              memberships: [
                ...(boot.memberships ?? []),
                { id: "ws_beta", slug: "beta", name: "Beta", role: "owner", plan: "Free", planId: "free" },
              ],
            },
          }),
        ),
      );
      await flush();
      expect(text()).toContain("83.50 Credits");
      expect(text()).toContain(
        t("en", "workspace.planUsageUsedOfTotal", { used: "16.50", total: "100.00" }),
      );

      await act(async () => {
        win.history.pushState(null, "", "/dashboard/ws_beta/settings");
        win.dispatchEvent(new win.Event("popstate"));
      });
      await flush();

      expect(calls).toContain("/dashboard/ws_beta/api/settings/review-usage");
      expect(calls).toContain("/dashboard/ws_beta/api/billing");
      expect(calls.filter((url) => url === "/dashboard/ws_beta/api/billing")).toHaveLength(1);
      expect(text()).toContain("40.00 Credits");
      expect(text()).toContain(
        t("en", "workspace.planUsageUsedOfTotal", { used: "10.00", total: "50.00" }),
      );
      expect(text()).not.toContain("83.50 Credits");
      expect(text()).not.toContain(
        t("en", "workspace.planUsageUsedOfTotal", { used: "16.50", total: "100.00" }),
      );

      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("PlanHero actions name the active workspace across switches in EN/ZH and stay read-only for members", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const { win, cleanup } = installDom(`http://localhost${PATH}`);
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith("/api/settings/review-usage")) return json(usage());
        if (url.endsWith("/api/billing/catalog")) return json({ plans: [] });
        if (url.endsWith("/api/billing")) return json(billing());
        if (url.includes("/api/billing/ledger")) return json({ items: [], nextCursor: null });
        return json({ grants: [] });
      }) as unknown as typeof fetch;
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      const manageLabel = (name: string) =>
        t(locale, "workspace.billingManageForWorkspace", { workspace: name });
      const manageButton = (name: string) =>
        [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === manageLabel(name));
      try {
        const memberships = [
          boot.memberships![0]!,
          { id: "ws_beta", slug: "beta", name: "Beta", role: "owner" as const, plan: "Pro", planId: "pro" },
        ];
        await act(async () =>
          root.render(createElement(WorkspaceSettingsPage, { boot: { ...boot, locale, memberships } })),
        );
        await flush();
        expect(manageButton("Acme")).toBeDefined();
        expect(manageButton("Beta")).toBeUndefined();

        await act(async () => {
          win.history.pushState(null, "", "/dashboard/ws_beta/settings");
          win.dispatchEvent(new win.Event("popstate"));
        });
        await flush();
        expect(manageButton("Beta")).toBeDefined();
        expect(manageButton("Acme")).toBeUndefined();

      } finally {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      }

      const memberDom = installDom(`http://localhost${PATH}`);
      const memberFetch = globalThis.fetch;
      globalThis.fetch = (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith("/api/settings/review-usage")) return json(usage());
        if (url.endsWith("/api/billing/catalog")) return json({ plans: [] });
        if (url.endsWith("/api/billing")) return json(billing());
        if (url.includes("/api/billing/ledger")) return json({ items: [], nextCursor: null });
        return json({ grants: [] });
      }) as unknown as typeof fetch;
      const memberContainer = memberDom.win.document.createElement("div");
      memberDom.win.document.body.appendChild(memberContainer);
      const memberRoot = createRoot(memberContainer as unknown as Element);
      try {
        await act(async () =>
          memberRoot.render(
            createElement(WorkspaceSettingsPage, {
              boot: {
                ...boot,
                locale,
                memberships: [{ ...boot.memberships![0]!, role: "member" }],
              },
            }),
          ),
        );
        await flush();
        const labels = [...memberContainer.querySelectorAll("button")].map((node) => node.textContent?.trim());
        expect(labels).not.toContain(manageLabel("Acme"));
        expect(memberContainer.querySelector('[data-slot="dropdown-menu-trigger"]')).toBeNull();
      } finally {
        await act(async () => memberRoot.unmount());
        globalThis.fetch = memberFetch;
        memberDom.cleanup();
      }
    }
  });

  test("the plan usage face rides the quota tab only in SaaS, and self-hosted starts no billing read", async () => {
    for (const [deploymentMode, present] of [
      ["saas", true],
      ["self-hosted", false],
    ] as const) {
      const { win, cleanup } = installDom(`http://localhost${PATH}`);
      const realFetch = globalThis.fetch;
      const calls: string[] = [];
      globalThis.fetch = (async (input: unknown) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/api/settings/review-usage")) return json(usage());
        if (url.endsWith("/api/billing/catalog")) return json({ plans: [] });
        if (url.endsWith("/api/billing")) return json(billing());
        if (url.includes("/api/billing/ledger")) return json({ items: [], nextCursor: null });
        return json({ grants: [] });
      }) as unknown as typeof fetch;
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () =>
          root.render(createElement(WorkspaceSettingsPage, { boot: { ...boot, deploymentMode } })),
        );
        await flush();
        const text = container.textContent ?? "";
        expect(text.includes(t("en", "workspace.planUsageRecordsHeading")), deploymentMode).toBe(present);
        expect(calls.includes("/dashboard/ws_acme/api/billing/catalog"), deploymentMode).toBe(present);
        expect(calls.includes("/dashboard/ws_acme/api/billing"), deploymentMode).toBe(present);
        expect(calls.includes("/dashboard/ws_acme/api/billing/ledger"), deploymentMode).toBe(present);
        expect(
          text.includes(
            t("en", deploymentMode === "self-hosted" ? "workspace.usageHeading" : "workspace.tabPlanUsage"),
          ),
        ).toBe(true);
      } finally {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      }
    }
  });

  test("a plain member sees no review-input-bound control", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const realFetch = stubPageFetch();
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () =>
        root.render(
          createElement(WorkspaceSettingsPage, {
            boot: { ...boot, memberships: [{ ...boot.memberships![0]!, role: "member" }] },
          }),
        ),
      );
      await flush();
      await click(win, pageTabs(container)[1]);
      expect(container.textContent).toContain(t("en", "workspace.settingsOwnerOnly"));
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("the tab bar and both faces keep the spacing-4 rhythm", async () => {
    const page = await mountPage("en");
    const tabsRoot = page.container.querySelector('[data-slot="tabs"]');
    expect(tabsRoot?.className).toContain("gap-(--spacing-4)");
    const panels = () => [...page.container.querySelectorAll('[data-slot="tabs-content"]')];
    expect(panels()[0]!.querySelector('[data-slot="plan-usage"]')?.className).toContain(
      "gap-(--spacing-4)",
    );

    await click(page.win, pageTabs(page.container)[1]);
    const configuration = panels()[1]!.querySelector('[data-slot="workspace-configuration"]');
    expect(configuration?.className).toContain("gap-(--spacing-4)");
    expect(configuration?.className).not.toContain("gap-6");
    await page.close();
  });
});
