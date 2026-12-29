import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { SidebarProvider } from "@design-system";
import { AppSidebar } from "../../../src/spa/components/AppSidebar";
import { NAV_ITEMS } from "../../../src/i18n/nav";
import { buildSidebarModel, type SidebarModel } from "../../../src/spa/shell";
import { clearQueryCache } from "../../../src/spa/query-cache";
import { t } from "../../../src/i18n";
import type { SpaBoot } from "../../../src/spa/boot";
import { installDom } from "../dom";

const model: SidebarModel = {
  brand: "Brand",
  brandHref: "/dashboard",
  navLabel: "Nav",
  mobileNavLabel: "Mobile nav",
  items: [],
};

const render = (sidebar: SidebarModel) =>
  renderToStaticMarkup(
    createElement(SidebarProvider, { defaultOpen: true }, createElement(AppSidebar, { model: sidebar })),
  );

const operatorModel = buildSidebarModel(
  {
    locale: "en",
    login: "mallory",
    name: null,
    isOperator: true,
    memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
  },
  "/dashboard/acme/apps",
);

async function mountSidebar(sidebar: SidebarModel): Promise<{ container: Element; cleanup: () => Promise<void> }> {
  const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(
      createElement(SidebarProvider, { defaultOpen: true }, createElement(AppSidebar, { model: sidebar })),
    );
  });
  return {
    container: container as unknown as Element,
    cleanup: async () => {
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

describe("AppSidebar brand mark and active navigation", () => {
  test("renders the canonical Navy and Gold 4-point star and the 2px Dawn Brass active bar on brand tokens", () => {
    const html = render({
      ...model,
      items: [
        { href: "/dashboard/acme/apps", label: "Apps", current: true },
        { href: "/dashboard/acme/bots", label: "Bots", current: false },
      ],
    });
    const svg = html.match(/<svg[^>]*viewBox="0 0 512 512"[^>]*>[\s\S]*?<\/svg>/)?.[0] ?? "";
    expect(svg).not.toBe("");
    expect(svg).toContain('aria-hidden="true"');
    expect(svg).toContain('fill="var(--brand-mark-navy)"');
    expect(svg).toContain('fill="var(--brand-mark-gold)"');
    expect(svg).toContain("M256 104L286 224L374 256L286 288L256 408L226 288L138 256L226 224Z");
    for (const points of [
      "54,256 174,136 192,136 116,256",
      "54,256 116,256 192,376 174,376",
      "458,256 338,136 320,136 396,256",
      "458,256 396,256 320,376 338,376",
    ]) {
      expect(svg).toContain(`points="${points}"`);
    }
    expect(svg).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const activeLink = html.match(/<a[^>]*data-active="true"[^>]*>/)?.[0] ?? "";
    expect(activeLink).toContain('aria-current="page"');
    expect(activeLink).toContain("relative");
    expect(activeLink).toContain("data-[active=true]:before:w-0.5");
    expect(activeLink).toContain("data-[active=true]:before:bg-(--brand-mark-gold)");
    const inactiveLink = html.match(/<a[^>]*href="\/dashboard\/acme\/bots"[^>]*>/)?.[0] ?? "";
    expect(inactiveLink).toContain('data-active="false"');
  });
});

describe("AppSidebar platform-operations entry", () => {
  test("renders the footer link when the model carries one", () => {
    const html = render({
      ...model,
      operatorLink: { href: "/_internal_admin", label: "Platform operations" },
    });
    expect(html).toContain('data-slot="sidebar-footer"');
    expect(html).toContain('href="/_internal_admin"');
    expect(html).toContain("Platform operations");
  });

  test("renders no console link when the model has none", () => {
    expect(render(model)).not.toContain("/_internal_admin");
  });
});

describe("product nav containment (I-000253)", () => {
  test("the nav is the grouped product items in Review and Configure order, with no standalone Members", async () => {
    const { container, cleanup } = await mountSidebar(operatorModel);
    try {
      const labels = [...container.querySelectorAll('[data-slot="sidebar-content"] [data-slot="sidebar-menu-button"]')].map(
        (button) => button.textContent,
      );
      expect(labels).toEqual([
        t("en", "nav.prs"),
        t("en", "nav.insights"),
        t("en", "nav.targets"),
        t("en", "nav.bots"),
        t("en", "nav.apps"),
        t("en", "nav.settings"),
      ]);
      expect(labels).toEqual(["PR Queue", "Insights", "Repositories", "Bots", "Apps", "Settings"]);
      const groupLabels = [...container.querySelectorAll('[data-slot="sidebar-group-label"]')].map(
        (label) => label.textContent,
      );
      expect(groupLabels).toEqual(["Review", "Configure"]);
    } finally {
      await cleanup();
    }
  });

  test("every nav item renders a glyph — no family ships an icon-less entry", async () => {
    const { container, cleanup } = await mountSidebar(operatorModel);
    try {
      const links = [
        ...container.querySelectorAll('[data-slot="sidebar-content"] [data-slot="sidebar-menu-button"]'),
      ];
      expect(links).toHaveLength(NAV_ITEMS.length);
      for (const link of links) {
        expect(link.querySelector("svg"), `${link.textContent} has no icon`).not.toBeNull();
      }
    } finally {
      await cleanup();
    }
  });

  test("the operator entry renders under the footer, outside the product menu", async () => {
    const { container, cleanup } = await mountSidebar(operatorModel);
    try {
      const footer = container.querySelector('[data-slot="sidebar-footer"]');
      const productMenu = container.querySelector('[data-slot="sidebar-content"] [data-slot="sidebar-menu"]');
      const entry = container.querySelector('a[href="/_internal_admin"]');
      expect(entry).not.toBeNull();
      expect(footer?.contains(entry ?? null)).toBe(true);
      expect(productMenu?.contains(entry ?? null)).toBe(false);
    } finally {
      await cleanup();
    }
  });

  test("without an operator entry the product list markup is unchanged", async () => {
    const list = async (sidebar: SidebarModel): Promise<string> => {
      const { container, cleanup } = await mountSidebar(sidebar);
      try {
        return container.querySelector('[data-slot="sidebar-content"]')?.innerHTML ?? "";
      } finally {
        await cleanup();
      }
    };
    expect(await list({ ...operatorModel, operatorLink: undefined })).toBe(await list(operatorModel));
  });
});

// Dynamic import keeps pre-existing AppSidebar tests loadable at the Task 1 red baseline
// while WorkspaceBillingProvider does not yet exist in src/spa.
describe("AppSidebar Top-Up ambient pill placement", () => {
  test("renders the Credits pill in sidebar-footer (not sidebar-content) from WorkspaceBillingContext", async () => {
    const { WorkspaceBillingProvider } = await import("../../../src/spa/workspace-billing");
    for (const locale of ["en", "zh_CN"] as const) {
      const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/repos/1");
      clearQueryCache();
      const boot: SpaBoot = {
        locale,
        login: "synthetic-sidebar",
        name: "Synthetic Sidebar",
        workspaceRef: "ws_acme",
        deploymentMode: "saas",
        supportGrants: [],
        memberships: [{ id: "ws_acme", slug: "acme", name: "Acme", role: "member", planId: "pro", plan: "Pro" }],
      };
      (win as unknown as { __BOOT__: typeof boot }).__BOOT__ = boot;
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: unknown) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path.endsWith("/api/billing/catalog")) return Response.json({ checkoutOpen: true, plans: [], packs: [] });
        if (path.endsWith("/api/settings/review-usage")) {
          return Response.json({
            month: "2026-12",
            sharedReviews: 1,
            ownReviews: 0,
            sharedBot: "available",
            plan: { id: "pro", name: "Pro" },
            usageBreakdown: { sharedCreditsMicros: 5_000_000, ownCreditsMicros: 0 },
            quota: null,
          });
        }
        return Response.json({
          workspaceId: "ws_acme",
          plan: { id: "pro", name: "Pro" },
          billingConfigured: true,
          subscription: {
            status: "active",
            paymentStatus: "current",
            currentPeriodStart: null,
            currentPeriodEnd: null,
            cancelAtPeriodEnd: false,
            graceUntil: null,
          },
          credits: { balanceMicros: 42_000_000, reservedMicros: 0, includedRemainingMicros: 42_000_000 },
          lowBalanceWarningPercent: 20,
          pendingFreeGrant: null,
          lots: [],
          ledger: [],
        });
      }) as typeof fetch;

      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            createElement(
              SidebarProvider,
              { defaultOpen: true },
              createElement(
                WorkspaceBillingProvider,
                { boot, workspaceRef: "ws_acme" },
                createElement(AppSidebar, { model }),
              ),
            ),
          );
        });
        for (let i = 0; i < 10; i += 1) await act(async () => {});

        const footerPill = container.querySelector('[data-slot="sidebar-footer"] [data-slot="top-up-pill"]');
        expect(footerPill).not.toBeNull();
        expect(container.querySelector('[data-slot="sidebar-content"] [data-slot="top-up-pill"]')).toBeNull();
      } finally {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        clearQueryCache();
        cleanup();
      }
    }
  });
});
