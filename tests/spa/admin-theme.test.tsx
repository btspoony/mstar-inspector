import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import { App } from "../../src/spa/admin/main";
import type { SpaBoot } from "../../src/spa/boot";
import { installDom } from "./dom";

const realFetch = globalThis.fetch;

type Mounted = {
  win: Window;
  container: HTMLElement;
  cleanup: () => Promise<void>;
};

async function mountApp(boot: SpaBoot, seed?: (storage: Storage) => void): Promise<Mounted> {
  const { win, cleanup } = installDom("http://localhost/_internal_admin/flags");
  const storage = win.localStorage as unknown as Storage;
  storage.removeItem("mstar-theme");
  storage.removeItem("mstar.dashboard.theme");
  seed?.(storage);
  const bootHost = globalThis as { window?: { __BOOT__?: SpaBoot } };
  bootHost.window!.__BOOT__ = boot;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    void input;
    void init;
    return new Response(JSON.stringify({ flags: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(createElement(App)));
  await act(async () => {});
  return {
    win,
    container: container as unknown as HTMLElement,
    cleanup: async () => {
      await act(async () => root.unmount());
      storage.removeItem("mstar-theme");
      storage.removeItem("mstar.dashboard.theme");
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

function themeButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector(
    'header button[data-slot="admin-theme-toggle"]',
  ) as unknown as HTMLButtonElement | null;
  if (!button) throw new Error("admin theme toggle button missing");
  return button;
}

function expectedAria(locale: "en" | "zh_CN", mode: "dark" | "light"): string {
  return t(locale, "nav.themeToggleAria", {
    mode: t(locale, mode === "dark" ? "nav.themeDark" : "nav.themeLight"),
    target: t(locale, mode === "dark" ? "nav.themeLight" : "nav.themeDark"),
  });
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("admin App theme toggle", () => {
  test("defaults to dark, flips to light and back, persists both keys, and updates aria-label", async () => {
    const { win, container, cleanup } = await mountApp({ locale: "en", login: "op", name: null });
    try {
      expect(win.document.documentElement.dataset.theme).toBe("dark");
      const button = themeButton(container);
      expect(button.type).toBe("button");
      expect(button.getAttribute("aria-label")).toBe(expectedAria("en", "dark"));
      const header = container.querySelector("header.admin-header")!;
      expect(header.className).not.toContain("flex-wrap");
      const layoutWrapper = Array.from(header.children).find(
        (el) => el.tagName === "DIV" && el.className.includes("flex w-full flex-wrap items-center justify-between gap-2"),
      );
      expect(layoutWrapper).toBeDefined();
      const dashboardLink = header.querySelector<HTMLAnchorElement>('a[href="/dashboard"]')!;
      expect(dashboardLink.className).toContain("whitespace-nowrap shrink-0");
      const localeForm = header.querySelector<HTMLFormElement>('form[action="/dashboard/locale"]')!;
      expect(localeForm).not.toBeNull();
      expect(localeForm.className).toContain("shrink-0");
      const localeButton = localeForm.querySelector("button")!;
      expect(localeButton.className).toContain("whitespace-nowrap shrink-0");
      expect(button.className).toContain("shrink-0");

      await act(async () => {
        button.click();
      });
      expect(win.document.documentElement.dataset.theme).toBe("light");
      expect(win.localStorage.getItem("mstar-theme")).toBe("light");
      expect(win.localStorage.getItem("mstar.dashboard.theme")).toBe("light");
      expect(button.getAttribute("aria-label")).toBe(expectedAria("en", "light"));

      await act(async () => {
        button.click();
      });
      expect(win.document.documentElement.dataset.theme).toBe("dark");
      expect(win.localStorage.getItem("mstar-theme")).toBe("dark");
      expect(win.localStorage.getItem("mstar.dashboard.theme")).toBe("dark");
      expect(button.getAttribute("aria-label")).toBe(expectedAria("en", "dark"));
    } finally {
      await cleanup();
    }
  });

  test("honours a pre-seeded legacy mstar.dashboard.theme without primary and localized label", async () => {
    const { win, container, cleanup } = await mountApp(
      { locale: "zh_CN", login: "op", name: null },
      (storage) => storage.setItem("mstar.dashboard.theme", "light"),
    );
    try {
      expect(win.document.documentElement.dataset.theme).toBe("light");
      expect(themeButton(container).getAttribute("aria-label")).toBe(expectedAria("zh_CN", "light"));
    } finally {
      await cleanup();
    }
  });
});
