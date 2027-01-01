import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { DashboardPage } from "../../src/spa/pages";
import { HomePage } from "../../src/spa/pages/HomePage";
import { documentFaceOf, pageDocumentTitle } from "../../src/spa/document-title";
import { clearQueryCache } from "../../src/spa/query-cache";
import { matchRoute, unauthenticatedRedirect } from "../../src/spa/router";
import { DASHBOARD_ROOT_PATHS, SPA_PAGES, matchSpaRoute } from "../../src/spa/routes";
import { installDom, withMarkup } from "./dom";

const FIXTURE = JSON.parse(
  readFileSync(new URL("../../src/design-system/fixture.json", import.meta.url), "utf8"),
) as { themes: Record<"dark" | "light", { semantic: Record<string, string> }> };

function relativeLuminance(hex: string): number {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`Expected #rrggbb token value, got "${hex}"`);
  const channels = hex
    .slice(1)
    .match(/.{2}/g)!
    .map((pair) => {
      const value = Number.parseInt(pair, 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(foreground: string, background: string): number {
  const fgLum = relativeLuminance(foreground);
  const bgLum = relativeLuminance(background);
  return (Math.max(fgLum, bgLum) + 0.05) / (Math.min(fgLum, bgLum) + 0.05);
}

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

  test("home title ignores boot face flags while non-home faces keep them", () => {
    expect(pageDocumentTitle("en", "home", "workspace-setup")).toBe("Home — Morning Star Inspector");
    expect(pageDocumentTitle("en", "home", "support")).toBe("Home — Morning Star Inspector");
    expect(pageDocumentTitle("zh_CN", "home", "workspace-setup")).toBe("首页 — Morning Star Inspector");
    expect(pageDocumentTitle("zh_CN", "home", "support")).toBe("首页 — Morning Star Inspector");
    for (const boot of [{ needsWorkspace: true }, { supportOnly: true }] as const) {
      expect(pageDocumentTitle("en", "home", documentFaceOf(boot))).toBe(
        "Home — Morning Star Inspector",
      );
      expect(pageDocumentTitle("zh_CN", "home", documentFaceOf(boot))).toBe(
        "首页 — Morning Star Inspector",
      );
    }
    expect(pageDocumentTitle("en", "repos", documentFaceOf({ needsWorkspace: true }))).toBe(
      pageDocumentTitle("en", "repos", "workspace-setup"),
    );
    expect(pageDocumentTitle("en", "repos", documentFaceOf({ supportOnly: true }))).toBe(
      pageDocumentTitle("en", "repos", "support"),
    );
    expect(pageDocumentTitle("en", "repos", documentFaceOf({ needsWorkspace: true }))).not.toBe(
      pageDocumentTitle("en", "repos"),
    );
    expect(pageDocumentTitle("en", "repos", documentFaceOf({ supportOnly: true }))).not.toBe(
      pageDocumentTitle("en", "repos"),
    );
  });
});

describe("HomePage markup", () => {
  for (const locale of ["en", "zh_CN"] as const) {
    test(`renders Dawn Brass delivery summary card, wordmark, hero heading and ${locale} CTA`, async () => {
      const markup = renderToStaticMarkup(<HomePage boot={{ ...GUEST_BOOT, locale }} />);
      expect(markup).not.toContain("home-hero-score");
      expect(markup).not.toContain(">94<");
      await withMarkup(markup, (container) => {
        const hero = container.querySelector('[data-slot="home-hero"]');
        expect(hero).not.toBeNull();
        expect(hero!.querySelector('[data-slot="home-hero-score"]')).toBeNull();
        const card = hero!.querySelector('[data-slot="home-summary-card"]');
        expect(card).not.toBeNull();
        expect(card?.getAttribute("aria-hidden")).toBeNull();
        // Only the hero lockup carries the brand Logo; the summary card has no duplicate.
        expect(card?.querySelector("svg")).toBeNull();
        expect(hero!.querySelectorAll('svg[viewBox="0 0 512 512"]')).toHaveLength(1);
        expect(hero!.querySelector("img")).toBeNull();
        expect(card?.querySelector("ul")?.className).toContain("sm:grid-cols-3");
        const featureCells = card?.querySelectorAll("ul > li") ?? [];
        expect(featureCells).toHaveLength(3);
        for (const cell of featureCells) {
          expect(cell.getAttribute("class")).toContain("bg-(--surface-recessed)");
        }
        expect(card?.textContent).toContain(t(locale, "home.summary.title"));
        expect(card?.textContent).toContain(t(locale, "home.summary.description"));
        expect(card?.textContent).toContain(
          locale === "en" ? "From review to verified fix" : "从审查发现到验证修复",
        );
        expect(card?.textContent).not.toContain("闭环");
        for (const item of ["review", "fixPrompt", "insights"] as const) {
          expect(card?.textContent).toContain(t(locale, `home.summary.items.${item}.title`));
          expect(card?.textContent).toContain(t(locale, `home.summary.items.${item}.body`));
        }
        expect(hero!.textContent).toContain(t(locale, "nav.brand"));
        const heading = hero!.querySelector("h1");
        expect(heading?.textContent).toBe(t(locale, "home.title"));
        expect(heading?.textContent).toBe(
          locale === "en" ? "The verification loop for code" : "自动化研发的验证回路",
        );
        expect(hero!.textContent).toContain(
          locale === "en"
            ? "Read-only sandbox · Cross-round re-check · Your own models"
            : "只读隔离沙箱 · 自动跨轮复验 · 自选模型",
        );
        expect(hero!.textContent).toContain(
          locale === "en"
            ? "Sign in with GitHub to create a workspace or join a team."
            : "使用 GitHub 账号创建工作区或加入团队。",
        );
        const cta = hero!.querySelector('a[href="/dashboard"]');
        expect(heading?.nextElementSibling).toBe(cta);
        expect(cta?.textContent).toBe(t(locale, "home.enterDashboard"));
        expect(cta?.textContent).toBe(locale === "en" ? "Enter Dashboard" : "进入控制台");
      });
    });
  }

  test("summary text-primary and text-secondary tokens clear 4.5:1 on surface-card in both themes", () => {
    for (const theme of ["dark", "light"] as const) {
      const semantic = FIXTURE.themes[theme]?.semantic ?? {};
      const card = semantic["surface-card"] ?? "";
      expect(contrastRatio(semantic["text-primary"] ?? "", card)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(semantic["text-secondary"] ?? "", card)).toBeGreaterThanOrEqual(4.5);
    }
  });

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

  test("sets initial lang and localized title on / and /index.html for en and zh_CN", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    try {
      for (const pathname of ["/", "/index.html"]) {
        for (const locale of ["en", "zh_CN"] as const) {
          for (const flags of [{}, { needsWorkspace: true }, { supportOnly: true }]) {
            const boot: SpaBoot = { ...EN_MEMBER, ...flags, locale };
            const { win, cleanup } = installDom(`http://localhost${pathname}`);
            win.document.documentElement.lang = "initial-stale";
            const host = win.document.createElement("div");
            win.document.body.appendChild(host);
            const root = createRoot(host as unknown as Element);
            try {
              await act(async () => {
                root.render(
                  <Layout boot={boot} pathname={pathname} flash={null}>
                    <DashboardPage route={matchRoute(pathname)} boot={boot} />
                  </Layout>,
                );
              });
              expect(win.document.documentElement.lang).toBe(locale === "zh_CN" ? "zh-CN" : "en");
              expect(win.document.title).toBe(
                pageDocumentTitle(locale, "home", documentFaceOf(boot)),
              );
              expect(win.document.activeElement).toBe(win.document.body);
            } finally {
              await act(async () => root.unmount());
              cleanup();
            }
          }
        }
      }
    } finally {
      globalThis.fetch = realFetch;
      clearQueryCache();
    }
  });

  test("unauthenticated visits stay on home and login, and redirect everything else", () => {
    expect(unauthenticatedRedirect(null, matchRoute("/"))).toBeNull();
    expect(unauthenticatedRedirect(null, matchRoute("/index.html"))).toBeNull();
    expect(unauthenticatedRedirect(null, matchRoute("/dashboard/login"))).toBeNull();
    expect(matchRoute("/dashboard/acme/repos").page).toBe("repos");
    expect(matchRoute("/dashboard").page).toBe("unknown");
    expect(unauthenticatedRedirect(null, matchRoute("/dashboard/acme/repos"))).toBe(
      "/dashboard/login",
    );
    expect(unauthenticatedRedirect(null, matchRoute("/dashboard"))).toBe("/dashboard/login");
    expect(unauthenticatedRedirect("octocat", matchRoute("/dashboard/acme/repos"))).toBeNull();
  });

  test("theme toggle flips dark/light on documentElement and persists both storage keys", async () => {
    const { win, cleanup } = installDom("http://localhost/");
    win.localStorage.removeItem("mstar-theme");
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
      expect(win.localStorage.getItem("mstar-theme")).toBe("light");
      expect(win.localStorage.getItem("mstar.dashboard.theme")).toBe("light");
      expect(button.getAttribute("aria-label")).toBe(
        t("en", "nav.themeToggleAria", { mode: "light", target: "dark" }),
      );
      await act(async () => {
        button.click();
      });
      expect(win.document.documentElement.dataset.theme).toBe("dark");
      expect(win.localStorage.getItem("mstar-theme")).toBe("dark");
      expect(win.localStorage.getItem("mstar.dashboard.theme")).toBe("dark");
    } finally {
      await act(async () => root.unmount());
      win.localStorage.removeItem("mstar-theme");
      win.localStorage.removeItem("mstar.dashboard.theme");
      cleanup();
    }
  });

  test("submitting the home locale switch writes the target locale to mstar-locale", async () => {
    for (const [locale, expected] of [
      ["en", "zh"],
      ["zh_CN", "en"],
    ] as const) {
      const { win, cleanup } = installDom("http://localhost/");
      win.localStorage.removeItem("mstar-locale");
      const host = win.document.createElement("div");
      win.document.body.appendChild(host);
      const root = createRoot(host as unknown as Element);
      try {
        await act(async () => {
          root.render(<HomePage boot={{ ...GUEST_BOOT, locale }} />);
        });
        const form = win.document.querySelector(
          'form[action="/dashboard/locale"]',
        ) as unknown as HTMLFormElement;
        expect(form).not.toBeNull();
        await act(async () => {
          form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        });
        expect(win.localStorage.getItem("mstar-locale")).toBe(expected);
      } finally {
        await act(async () => root.unmount());
        win.localStorage.removeItem("mstar-locale");
        cleanup();
      }
    }
  });
});
