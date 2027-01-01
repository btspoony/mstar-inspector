import { describe, expect, jest, test } from "bun:test";
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { PREFETCH_INTENT_MS } from "../../src/spa/query-cache";
import { installDom } from "./dom";
import { press } from "./pull-request-fixtures";

const boot: SpaBoot = {
  locale: "en",
  login: "dana",
  name: "Dana",
  workspaceRef: "ws_acme",
  deploymentMode: "self-hosted",
  memberships: [{ id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
};

const shell = (pathname: string) =>
  createElement(Layout, {
    boot,
    pathname,
    flash: null,
    children: createElement("p", null, "Page"),
  });

type DomWindow = { document: { getElementById(id: string): unknown } };

const mainOf = (win: DomWindow): unknown => win.document.getElementById("main");

const title = (page: string) =>
  t("en", "common.pageTitle", { page, brand: t("en", "nav.brand") });

describe("dashboard shell accessibility", () => {
  test("the sidebar is a named navigation landmark and a skip link targets the content region", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(shell("/dashboard/acme/apps")));

      const landmarks = win.document.querySelectorAll('[role="navigation"]');
      expect(landmarks).toHaveLength(1);
      expect(landmarks[0]?.getAttribute("aria-label")).toBe(t("en", "nav.primary"));
      const groupLabels = [...landmarks[0]?.querySelectorAll('[data-slot="sidebar-group-label"]') ?? []].map(
        (node) => node.textContent,
      );
      expect(groupLabels).toEqual(["Review", "Configure"]);

      const header = win.document.querySelector("header");
      expect(header?.className).toContain("h-13");
      expect(header?.className).toContain("desktop:h-14");
      expect(header?.className).toContain("bg-(--surface-shell)");
      expect(header?.className).toContain("border-(--border-subtle)");
      const switcherTrigger = header?.querySelector('[data-slot="dropdown-menu-trigger"]');
      expect(switcherTrigger).not.toBeNull();
      expect(switcherTrigger?.getAttribute("aria-label")).toBeNull();
      expect(switcherTrigger?.textContent).toContain("Acme");

      const focusables = container.querySelectorAll('a[href], button, [tabindex]:not([tabindex="-1"])');
      expect((focusables[0] as unknown as Element | undefined)?.getAttribute("href")).toBe("#content");
      expect(focusables[0]?.textContent).toBe(t("en", "nav.skipToContent"));

      const content = win.document.getElementById("content");
      expect(content).not.toBeNull();
      expect(content?.getAttribute("tabindex")).toBe("-1");
      const main = mainOf(win) as { tagName: string; getAttribute(name: string): string | null } | null;
      expect(main).not.toBeNull();
      expect(main?.tagName).toBe("MAIN");
      expect(main?.getAttribute("tabindex")).toBe("-1");
      expect((main as unknown as { contains(node: unknown): boolean }).contains(content)).toBe(true);
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });

  test("hovering a sidebar destination warms its page reads", async () => {
    const realFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(shell("/dashboard/acme/apps")));
      const link = [...container.querySelectorAll("a")].find(
        (anchor) => anchor.getAttribute("href") === "/dashboard/acme/apps",
      );
      expect(link).toBeDefined();
      jest.useFakeTimers();
      try {
        await act(async () => {
          link?.dispatchEvent(new win.MouseEvent("mouseover", { bubbles: true }));
        });
        // Speculation waits for sustained intent before it reads.
        expect(requested).not.toContain("/dashboard/acme/api/apps");
        jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
        for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      } finally {
        jest.useRealTimers();
      }
      expect(requested).toContain("/dashboard/acme/api/apps");
      expect(requested).toContain("/dashboard/acme/api/review-bots");
    } finally {
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });

  test("the sidebar has no standalone Members link while the PR Queue entry prefetches no member read", async () => {
    const realFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(shell("/dashboard/acme/apps")));
      expect(
        [...container.querySelectorAll("a")].some(
          (anchor) => anchor.getAttribute("href") === "/dashboard/acme/members",
        ),
      ).toBe(false);
      const link = [...container.querySelectorAll('[data-slot="sidebar-content"] a')].find(
        (anchor) => anchor.getAttribute("href") === "/dashboard/acme/prs",
      );
      expect(link).toBeDefined();
      jest.useFakeTimers();
      try {
        await act(async () => {
          link?.dispatchEvent(new win.MouseEvent("mouseover", { bubbles: true }));
          link?.dispatchEvent(new win.FocusEvent("focus", { bubbles: true }));
        });
        jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
        for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      } finally {
        jest.useRealTimers();
      }
      expect(requested.filter((url) => url.includes("/api/members"))).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });

  test("the mobile navigation sheet closes on nav selection, Escape, and the close button, and tears down across the 851px breakpoint", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const scope = globalThis as unknown as Record<string, unknown>;
    const prevPopState = scope.PopStateEvent;
    scope.PopStateEvent = win.PopStateEvent;
    let desktopMatches = false;
    const mqlListeners = new Set<(event: { matches: boolean }) => void>();
    const prevMatchMedia = win.matchMedia;
    win.matchMedia = ((query: string) => ({
      get matches() {
        return query === "(min-width: 851px)" ? desktopMatches : false;
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => mqlListeners.add(listener),
      removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => mqlListeners.delete(listener),
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof win.matchMedia;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const trigger = () =>
      container.querySelector(`button[aria-label="${t("en", "nav.menuTrigger")}"]`) as unknown as Element | null;
    const dialog = () => win.document.querySelector('[role="dialog"]') as unknown as Element | null;
    const overlay = () => win.document.querySelector('[data-slot="sheet-overlay"]');
    const settle = async () => {
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      for (let attempt = 0; attempt < 10 && dialog() !== null; attempt += 1) {
        const tick = Promise.withResolvers<void>();
        setTimeout(tick.resolve, 0);
        await act(async () => tick.promise);
      }
      for (let drain = 0; drain < 4; drain += 1) {
        const tick = Promise.withResolvers<void>();
        setTimeout(tick.resolve, 0);
        await act(async () => tick.promise);
      }
    };
    try {
      await act(async () => root.render(shell("/dashboard/acme/apps")));
      expect(dialog()).toBeNull();
      expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelector('[data-slot="sidebar"]')?.className).toContain("mobile:hidden");

      await press(win, trigger());
      expect(dialog()).not.toBeNull();
      expect(dialog()?.getAttribute("data-state")).toBe("open");
      expect(trigger()?.getAttribute("aria-expanded")).toBe("true");
      expect(dialog()?.querySelector(`nav[aria-label="${t("en", "nav.mobileNavigation")}"]`)).not.toBeNull();
      const navLabels = [
        ...win.document.querySelectorAll("nav[aria-label], [role='navigation'][aria-label]"),
      ].map((node) => node.getAttribute("aria-label"));
      for (const label of [t("en", "nav.primary"), t("en", "nav.mobileNavigation")]) {
        expect(navLabels).toContain(label);
      }
      expect(new Set(navLabels).size).toBe(navLabels.length);

      const reposLink = [...(dialog()?.querySelectorAll("nav a") ?? [])].find(
        (node) => node.getAttribute("href") === "/dashboard/acme/repos",
      ) as unknown as Element | undefined;
      await press(win, reposLink);
      await settle();
      expect(win.location.pathname).toBe("/dashboard/acme/repos");
      expect(dialog()).toBeNull();
      expect(overlay()).toBeNull();
      expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
      expect(win.document.activeElement === (mainOf(win) as unknown)).toBe(true);

      await press(win, trigger());
      expect(dialog()).not.toBeNull();
      await act(async () => {
        win.document.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await settle();
      expect(dialog()).toBeNull();
      expect(overlay()).toBeNull();
      expect(win.document.activeElement === (trigger() as unknown)).toBe(true);

      await press(win, trigger());
      const closeButton = win.document.querySelector('[data-slot="sheet-content"] > button') as unknown as Element | undefined;
      await press(win, closeButton);
      await settle();
      expect(dialog()).toBeNull();
      expect(overlay()).toBeNull();
      expect(win.document.activeElement === (trigger() as unknown)).toBe(true);

      // Crossing into the desktop breakpoint closes the Sheet rather than leaving a hidden modal.
      await press(win, trigger());
      expect(dialog()).not.toBeNull();
      expect(overlay()).not.toBeNull();
      await act(async () => {
        desktopMatches = true;
        for (const listener of mqlListeners) listener({ matches: true });
      });
      await settle();
      expect(dialog()).toBeNull();
      expect(overlay()).toBeNull();
      expect(trigger()?.getAttribute("aria-expanded")).toBe("false");

      // Returning to a narrow viewport can open and use the drawer again.
      await act(async () => {
        desktopMatches = false;
        for (const listener of mqlListeners) listener({ matches: false });
      });
      await press(win, trigger());
      expect(dialog()).not.toBeNull();
      expect(trigger()?.getAttribute("aria-expanded")).toBe("true");

      await act(async () => root.render(shell("/dashboard/acme/apps/1")));
      await act(async () => {});
      await press(win, trigger());
      expect(dialog()).not.toBeNull();
      const breadcrumbNav = win.document.querySelector('nav[data-slot="topbar-breadcrumb"]');
      expect(breadcrumbNav?.getAttribute("aria-label")).toBe(t("en", "nav.breadcrumbLabel"));
      const detailNavLabels = [
        ...win.document.querySelectorAll("nav[aria-label], [role='navigation'][aria-label]"),
      ].map((node) => node.getAttribute("aria-label"));
      for (const label of [
        t("en", "nav.primary"),
        t("en", "nav.mobileNavigation"),
        t("en", "nav.breadcrumbLabel"),
      ]) {
        expect(detailNavLabels).toContain(label);
      }
      expect(new Set(detailNavLabels).size).toBe(detailNavLabels.length);
    } finally {
      win.matchMedia = prevMatchMedia;
      if (prevPopState === undefined) delete scope.PopStateEvent;
      else scope.PopStateEvent = prevPopState;
      await act(async () => root.unmount());
      cleanup();
    }
  });

  test("a client-side navigation names the destination and moves focus into it", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(shell("/dashboard/acme/apps")));
      expect(win.document.title).toBe(title(t("en", "nav.apps")));
      expect(win.document.activeElement === mainOf(win)).toBe(false);

      await act(async () => root.render(shell("/dashboard/acme/members")));
      expect(win.document.title).toBe(title(t("en", "nav.members")));
      expect(win.document.activeElement === mainOf(win)).toBe(true);

      await act(async () => root.render(shell("/dashboard/acme/settings")));
      expect(win.document.title).toBe(title(t("en", "nav.settings")));
      expect(win.document.activeElement === mainOf(win)).toBe(true);
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });

  test("the login face carries neither the shell landmark nor a skip link", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/login");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(shell("/dashboard/login")));
      expect(win.document.querySelector('[role="navigation"]')).toBeNull();
      expect(win.document.querySelector('a[href="#content"]')).toBeNull();
      expect(win.document.getElementById("main")).toBeNull();
      expect(win.document.getElementById("content")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });

  test("StrictMode's development double mount still leaves the first paint alone", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () =>
        root.render(createElement(StrictMode, null, shell("/dashboard/acme/apps"))),
      );
      expect(win.document.title).toBe(title(t("en", "nav.apps")));
      expect(win.document.activeElement === mainOf(win)).toBe(false);

      await act(async () =>
        root.render(createElement(StrictMode, null, shell("/dashboard/acme/members"))),
      );
      expect(win.document.title).toBe(title(t("en", "nav.members")));
      expect(win.document.activeElement === mainOf(win)).toBe(true);
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });

  test("a page rendered instead of the route's own names itself in the title", async () => {
    const supportBoot: SpaBoot = { ...boot, login: null, supportOnly: true, memberships: undefined };
    const faceShell = (pathname: string) =>
      createElement(Layout, {
        boot: supportBoot,
        pathname,
        flash: null,
        children: createElement("p", null, "Support"),
      });
    const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/apps");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(faceShell("/dashboard/ws_acme/apps")));
      await act(async () => root.render(faceShell("/dashboard/ws_acme/members")));
      expect(win.document.title).toBe(title(t("en", "support.heading")));
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });
});
