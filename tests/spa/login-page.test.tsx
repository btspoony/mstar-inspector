import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import type { SpaBoot } from "../../src/spa/boot";
import { LoginPage } from "../../src/spa/pages/LoginPage";
import { installDom } from "./dom";

const GUEST: SpaBoot = { locale: "en", login: null, name: null };

let cleanupDom: (() => void) | null = null;

afterEach(() => {
  cleanupDom?.();
  cleanupDom = null;
});

function mount(url = "http://localhost/dashboard/login") {
  const { win, cleanup } = installDom(url);
  let cleaned = false;
  const dispose = (): void => {
    if (cleaned) return;
    cleaned = true;
    cleanup();
    if (cleanupDom === dispose) cleanupDom = null;
  };
  cleanupDom = dispose;
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  return { win, root, cleanup: dispose };
}

describe("LoginPage R-LOGIN face and real auth behavior", () => {
  test("renders exact R-LOGIN copy, L3b lockup, GitHub POST form and Dawn Brass sheen in both locales", async () => {
    const cases = [
      {
        locale: "en",
        title: "Score and Secure your delivery",
        subtitle: "Autonomously reviews and secures every pull request with your own models.",
        cta: "Sign in with GitHub",
        trust: "Read-only sandbox · Cross-round re-check · Your own models",
        footer: "Sign in with GitHub to create a workspace or join a team.",
      },
      {
        locale: "zh_CN",
        title: "量化并守护每次交付",
        subtitle: "使用自选模型，全自动审查并把关每一次 Pull Request。",
        cta: "使用 GitHub 登录",
        trust: "只读隔离沙箱 · 自动跨轮复验 · 自选模型",
        footer: "使用 GitHub 账号创建工作区或加入团队。",
      },
    ] as const;
    for (const item of cases) {
      const { win, root } = mount();
      try {
        await act(async () => {
          root.render(<LoginPage boot={{ ...GUEST, locale: item.locale }} />);
        });
        const text = win.document.body.textContent ?? "";
        expect(win.document.body.textContent).toContain("Morning Star Inspector");
        expect(text).toContain(item.title);
        expect(text).toContain(item.subtitle);
        expect(text).toContain(item.trust);
        expect(text).toContain(item.footer);
        expect(text).not.toContain("—");
        expect(win.document.querySelector("h1, h2, [data-slot='card-title']")?.textContent).toBe(item.title);

        const form = win.document.querySelector('form[action="/dashboard/login"]');
        expect(form?.getAttribute("method")?.toLowerCase()).toBe("post");
        const submit = form?.querySelector('button[type="submit"]');
        expect(submit?.textContent).toBe(item.cta);
        expect(submit?.querySelector("svg")).not.toBeNull();
      } finally {
        await act(async () => root.unmount());
      }
    }
  });

  test("guest stays on login while signed-in boot redirects to /dashboard", async () => {
    const guest = mount();
    const guestReplaced: string[] = [];
    const realGuestReplace = guest.win.location.replace.bind(guest.win.location);
    guest.win.location.replace = (url: string | URL) => {
      guestReplaced.push(String(url));
    };
    try {
      await act(async () => {
        guest.root.render(<LoginPage boot={GUEST} />);
      });
      expect(guestReplaced).toEqual([]);
    } finally {
      await act(async () => guest.root.unmount());
      guest.win.location.replace = realGuestReplace;
    }
    cleanupDom?.();
    cleanupDom = null;

    const signedIn = mount();
    const replaced: string[] = [];
    const realReplace = signedIn.win.location.replace.bind(signedIn.win.location);
    signedIn.win.location.replace = (url: string | URL) => {
      replaced.push(String(url));
    };
    try {
      await act(async () => {
        signedIn.root.render(<LoginPage boot={{ ...GUEST, login: "octocat", name: "Octocat" }} />);
      });
      expect(replaced).toEqual(["/dashboard"]);
    } finally {
      await act(async () => signedIn.root.unmount());
      signedIn.win.location.replace = realReplace;
    }
  });

  test("the sign-in form preserves a safe /dashboard/... return_to and drops an unsafe one", async () => {
    const readLoginFormReturnTo = (win: Window): string | null => {
      const form = win.document.querySelector(
        'form[action^="/dashboard/login"]',
      ) as unknown as HTMLFormElement | null;
      if (form === null) throw new Error("no login form rendered");
      const action = form.getAttribute("action") ?? "";
      const url = new URL(action, win.location.origin);
      const hidden = form.querySelector('input[name="return_to"]') as unknown as HTMLInputElement | null;
      return url.searchParams.get("return_to") ?? (hidden !== null ? hidden.value : null);
    };

    const deepLink = "/dashboard/acme/pull-requests?pr=o/r/1&rerun=1";
    const safe = mount(
      `http://localhost/dashboard/login?return_to=${encodeURIComponent(deepLink)}`,
    );
    try {
      await act(async () => {
        safe.root.render(<LoginPage boot={GUEST} />);
      });
      expect(readLoginFormReturnTo(safe.win)).toBe(deepLink);
    } finally {
      await act(async () => safe.root.unmount());
      safe.cleanup();
    }

    for (const unsafe of [
      "//evil.example/dashboard/acme",
      "https://evil.example/dashboard/acme",
      "/dashboard/../setup/app",
      "/dashboard/logout",
      "/dashboard/logout?x=1",
    ]) {
      const bad = mount(
        `http://localhost/dashboard/login?return_to=${encodeURIComponent(unsafe)}`,
      );
      try {
        await act(async () => {
          bad.root.render(<LoginPage boot={GUEST} />);
        });
        expect(readLoginFormReturnTo(bad.win), unsafe).toBeNull();
      } finally {
        await act(async () => bad.root.unmount());
        bad.cleanup();
      }
    }
  });

  test("theme toggle flips data-theme/persists and locale form posts target locale", async () => {
    const { win, root } = mount();
    win.localStorage.removeItem("mstar-theme");
    win.localStorage.removeItem("mstar.dashboard.theme");
    win.localStorage.removeItem("mstar-locale");
    try {
      await act(async () => {
        root.render(<LoginPage boot={GUEST} />);
      });
      const themeButton = win.document.querySelector(
        'button[aria-label]',
      ) as unknown as HTMLButtonElement;
      expect(themeButton).not.toBeNull();
      // p1 theme icon shows the target mode: dark shows Sun, light shows Moon.
      expect(themeButton.querySelector("svg")?.getAttribute("class")).toContain("lucide-sun");
      await act(async () => {
        themeButton.click();
      });
      expect(win.document.documentElement.dataset.theme).toBe("light");
      expect(themeButton.querySelector("svg")?.getAttribute("class")).toContain("lucide-moon");
      expect(win.localStorage.getItem("mstar-theme")).toBe("light");
      expect(win.localStorage.getItem("mstar.dashboard.theme")).toBe("light");

      const localeForm = win.document.querySelector(
        'form[action="/dashboard/locale"]',
      ) as unknown as HTMLFormElement;
      expect(localeForm.getAttribute("method")?.toLowerCase()).toBe("post");
      expect(localeForm.querySelector('input[name="locale"]')?.getAttribute("value")).toBe("zh_CN");
      await act(async () => {
        localeForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(win.localStorage.getItem("mstar-locale")).toBe("zh");
    } finally {
      await act(async () => root.unmount());
      win.localStorage.removeItem("mstar-theme");
      win.localStorage.removeItem("mstar.dashboard.theme");
      win.localStorage.removeItem("mstar-locale");
    }
  });
});
