import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { DashboardPage } from "../../src/spa/pages";
import { HomePage } from "../../src/spa/pages/HomePage";
import { pageDocumentTitle } from "../../src/spa/document-title";
import { clearQueryCache } from "../../src/spa/query-cache";
import { matchRoute } from "../../src/spa/router";
import { DASHBOARD_ROOT_PATHS, SPA_PAGES, matchSpaRoute } from "../../src/spa/routes";
import { installDom, withMarkup } from "./dom";

const GUEST_BOOT: SpaBoot = { locale: "en", login: null, name: null };
const EN_MEMBER: SpaBoot = {
  locale: "en",
  login: "octocat",
  name: "Octocat",
  workspaceRef: "ws_acme",
  deploymentMode: "saas",
  memberships: [
    { id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" },
  ],
};

async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await act(async () => {});
}

describe("home route and document title", () => {
  test("/ and /index.html resolve to home; dashboard redirect roots are unchanged", () => {
    expect(SPA_PAGES).toContain("home");
    expect(matchSpaRoute("/")).toEqual({ page: "home", pathname: "/" });
    expect(matchSpaRoute("/index.html")).toEqual({ page: "home", pathname: "/index.html" });
    expect(matchRoute("/").page).toBe("home");
    expect(matchRoute("/index.html").page).toBe("home");
    for (const path of ["/dashboard", "/dashboard/apps"]) {
      expect(matchSpaRoute(path)).toBeNull();
      expect(DASHBOARD_ROOT_PATHS.has(path)).toBe(true);
    }
  });

  test("document title uses the localized home label", () => {
    expect(pageDocumentTitle("en", "home")).toBe("Home — Morning Star Inspector");
    expect(pageDocumentTitle("zh_CN", "home")).toBe("首页 — Morning Star Inspector");
  });
});

describe("HomePage markup", () => {
  for (const locale of ["en", "zh_CN"] as const) {
    test(`renders artwork, wordmark, subtitle and ${locale} CTA`, async () => {
      const markup = renderToStaticMarkup(<HomePage boot={{ ...GUEST_BOOT, locale }} />);
      await withMarkup(markup, (container) => {
        const hero = container.querySelector('[data-slot="home-hero"]');
        expect(hero).not.toBeNull();
        const img = hero!.querySelector("img");
        expect(img?.getAttribute("src")).toContain("hero-navy-gold");
        expect(img?.getAttribute("src")?.endsWith(".webp")).toBe(true);
        expect(img?.getAttribute("alt")).toBe(t(locale, "home.artworkAlt"));
        expect(hero!.textContent).toContain(t(locale, "nav.brand"));
        expect(hero!.textContent).toContain(t(locale, "home.subtitle"));
        const cta = hero!.querySelector('a[href="/dashboard"]');
        expect(cta?.textContent).toBe(t(locale, "home.enterDashboard"));
        expect(cta?.textContent).toBe(locale === "en" ? "Enter Dashboard →" : "进入 Dashboard →");
      });
    });
  }

  test("renders Dark/Light and ZH/EN controls posting to /dashboard/locale", async () => {
    for (const [locale, target, label] of [
      ["en", "zh_CN", "中文"],
      ["zh_CN", "en", "EN"],
    ] as const) {
      const markup = renderToStaticMarkup(<HomePage boot={{ ...GUEST_BOOT, locale }} />);
      await withMarkup(markup, (container) => {
        const form = container.querySelector('form[action="/dashboard/locale"]');
        expect(form?.getAttribute("method")?.toLowerCase()).toBe("post");
        expect(form?.querySelector('input[name="locale"]')?.getAttribute("value")).toBe(target);
        expect(form?.querySelector('button[type="submit"]')?.textContent).toBe(label);
        expect(
          container.querySelector('header button[aria-label]')?.getAttribute("aria-label"),
        ).toBe(t(locale, "nav.themeToggleAria", { mode: t(locale, "nav.themeDark"), target: t(locale, "nav.themeLight") }));
      });
    }
  });
});

describe("standalone home shell and redirect behavior", () => {
  test("unauthenticated / renders Hero without redirecting or mounting sidebar/billing chrome", async () => {
    const { win, cleanup } = installDom("http://localhost/");
    const replaced: string[] = [];
    const realReplace = win.location.replace.bind(win.location);
    win.location.replace = (url: string | URL) => {
      replaced.push(String(url));
    };
    const realFetch = globalThis.fetch;
    const billingReads: string[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.includes("/api/billing")) billingReads.push(`${init?.method ?? "GET"} ${url.pathname}`);
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    clearQueryCache();
    const host = win.document.createElement("div");
    win.document.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    try {
      await act(async () => {
        root.render(
          <Layout boot={GUEST_BOOT} pathname="/" flash={null}>
            <DashboardPage route={matchRoute("/")} boot={GUEST_BOOT} />
          </Layout>,
        );
      });
      await flush(6);
      expect(replaced).toEqual([]);
      expect(win.document.querySelector('[data-slot="home-hero"]')).not.toBeNull();
      expect(win.document.querySelector('[data-slot="sidebar"]')).toBeNull();
      expect(win.document.querySelector('[data-slot="sidebar-wrapper"]')).toBeNull();
      expect(win.document.querySelector('[data-slot="top-up-pill"]')).toBeNull();
      expect(win.document.querySelector('[data-slot="mobile-top-up-strip"]')).toBeNull();
      expect(billingReads).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      win.location.replace = realReplace;
      globalThis.fetch = realFetch;
      clearQueryCache();
      cleanup();
    }
  });

  test("needsWorkspace and supportOnly boots do not replace the home Hero", async () => {
    for (const flag of ["needsWorkspace", "supportOnly"] as const) {
      const boot: SpaBoot = { ...EN_MEMBER, [flag]: true };
      const { win, cleanup } = installDom("http://localhost/index.html");
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response("{}", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch;
      const host = win.document.createElement("div");
      win.document.body.appendChild(host);
      const root = createRoot(host as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <Layout boot={boot} pathname="/index.html" flash={null}>
              <DashboardPage route={matchRoute("/index.html")} boot={boot} />
            </Layout>,
          );
        });
        await flush();
        expect(win.document.querySelector('[data-slot="home-hero"]')).not.toBeNull();
        expect(win.document.body.textContent).not.toContain(t("en", "workspace.setupHeading"));
        expect(win.document.querySelector('[data-slot="sidebar"]')).toBeNull();
      } finally {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      }
    }
  });

  test("main.tsx exempts home (and login) from the unauthenticated login redirect only", () => {
    const source = readFileSync(join(import.meta.dir, "../../src/spa/main.tsx"), "utf8");
    expect(source).toContain('window.location.replace("/dashboard/login")');
    expect(source).toContain('route.page !== "login" && route.page !== "home"');
    expect(matchRoute("/dashboard/acme/repos").page).toBe("repos");
    expect(matchRoute("/dashboard").page).toBe("unknown");
  });

  test("theme toggle flips dark/light on documentElement and persists localStorage", async () => {
    const { win, cleanup } = installDom("http://localhost/");
    win.localStorage.removeItem("mstar.dashboard.theme");
    const host = win.document.createElement("div");
    win.document.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    try {
      await act(async () => {
        root.render(<HomePage boot={GUEST_BOOT} />);
      });
      const button = win.document.querySelector(
        'header button[aria-label]',
      ) as unknown as HTMLButtonElement;
      expect(button).not.toBeNull();
      expect(button.getAttribute("aria-label")).toBe(
        t("en", "nav.themeToggleAria", { mode: "dark", target: "light" }),
      );
      await act(async () => {
        button.click();
      });
      expect(win.document.documentElement.dataset.theme).toBe("light");
      expect(win.localStorage.getItem("mstar.dashboard.theme")).toBe("light");
      expect(button.getAttribute("aria-label")).toBe(
        t("en", "nav.themeToggleAria", { mode: "light", target: "dark" }),
      );
      await act(async () => {
        button.click();
      });
      expect(win.document.documentElement.dataset.theme).toBe("dark");
      expect(win.localStorage.getItem("mstar.dashboard.theme")).toBe("dark");
    } finally {
      await act(async () => root.unmount());
      win.localStorage.removeItem("mstar.dashboard.theme");
      cleanup();
    }
  });
});
