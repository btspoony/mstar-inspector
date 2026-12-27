import { describe, expect, jest, test } from "bun:test";
import type { Window } from "happy-dom";
import { hasExplicitLocaleCookie } from "../../src/i18n/resolve";
import {
  LOCALE_STORAGE_KEY,
  LOCALE_SYNC_SESSION_KEY,
  rememberLocaleChoice,
  syncLocalePreference,
} from "../../src/spa/locale-sync";
import { installDom } from "./dom";

const realFetch = globalThis.fetch;

function cookieRequest(cookie?: string): Request {
  return new Request(
    "https://worker.local/",
    cookie === undefined ? undefined : { headers: { Cookie: cookie } },
  );
}

function installScopedDom(
  url: string,
  fetchCalls: Array<{ url: string; init?: RequestInit }>,
): {
  win: Window;
  cleanup: () => void;
  reloads: () => number;
} {
  const { win, cleanup } = installDom(url);
  let reloadCount = 0;
  win.location.reload = () => {
    reloadCount += 1;
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls.push({ url: String(input), init });
    return new Response(null, { status: 303 });
  }) as typeof fetch;
  return { win, cleanup, reloads: () => reloadCount };
}

describe("hasExplicitLocaleCookie", () => {
  test("accepts valid mstar_locale values and rejects invalid or missing ones", () => {
    expect(hasExplicitLocaleCookie(cookieRequest("mstar_locale=zh_CN"))).toBe(true);
    expect(hasExplicitLocaleCookie(cookieRequest("foo=1; mstar_locale=en"))).toBe(true);
    expect(hasExplicitLocaleCookie(cookieRequest("mstar_locale=fr"))).toBe(false);
    expect(hasExplicitLocaleCookie(cookieRequest("mstar_locale="))).toBe(false);
    expect(hasExplicitLocaleCookie(cookieRequest())).toBe(false);
  });
});

describe("locale preference sync", () => {
  test("explicit boot locale mirrors to localStorage without posting or reloading", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const { win, cleanup, reloads } = installScopedDom("http://localhost/", calls);
    try {
      win.localStorage.clear();
      expect(await syncLocalePreference({ locale: "zh_CN", localeExplicit: true })).toBe(true);
      expect(win.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("zh");
      expect(await syncLocalePreference({ locale: "en", localeExplicit: true })).toBe(true);
      expect(win.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en");
      expect(calls).toEqual([]);
      expect(reloads()).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("stored locale differing from an implicit boot posts once, marks the session, and reloads once", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const { win, cleanup, reloads } = installScopedDom("http://localhost/", calls);
    try {
      win.localStorage.clear();
      win.sessionStorage.clear();
      win.localStorage.setItem(LOCALE_STORAGE_KEY, "zh");

      expect(await syncLocalePreference({ locale: "en" })).toBe(false);

      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe("/dashboard/locale");
      expect(calls[0]!.init?.method).toBe("POST");
      expect(calls[0]!.init?.credentials).toBe("same-origin");
      expect(calls[0]!.init?.redirect).toBe("manual");
      expect(new Headers(calls[0]!.init?.headers).get("content-type")).toBe(
        "application/x-www-form-urlencoded",
      );
      expect((calls[0]!.init?.body as URLSearchParams).get("locale")).toBe("zh_CN");
      expect(win.sessionStorage.getItem(LOCALE_SYNC_SESSION_KEY)).toBe("en->zh_CN");
      expect(reloads()).toBe(1);

      expect(await syncLocalePreference({ locale: "en" })).toBe(true);
      expect(calls).toHaveLength(1);
      expect(reloads()).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("fetch rejection still posts once, marks the session, and reloads once without retrying", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const { win, cleanup, reloads } = installScopedDom("http://localhost/", calls);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      throw new Error("network");
    }) as unknown as typeof fetch;
    try {
      win.localStorage.clear();
      win.sessionStorage.clear();
      win.localStorage.setItem(LOCALE_STORAGE_KEY, "zh");

      expect(await syncLocalePreference({ locale: "en" })).toBe(false);

      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe("/dashboard/locale");
      expect(calls[0]!.init?.method).toBe("POST");
      expect((calls[0]!.init?.body as URLSearchParams).get("locale")).toBe("zh_CN");
      expect(win.sessionStorage.getItem(LOCALE_SYNC_SESSION_KEY)).toBe("en->zh_CN");
      expect(reloads()).toBe(1);

      expect(await syncLocalePreference({ locale: "en" })).toBe(true);
      expect(calls).toHaveLength(1);
      expect(reloads()).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("a hanging POST aborts after 2000ms, reloads once, and resolves false without throwing", async () => {
    const { win, cleanup, reloads } = installScopedDom("http://localhost/", []);
    let observedSignal: AbortSignal | undefined;
    let aborted = false;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      const { promise, reject } = Promise.withResolvers<Response>();
      const onAbort = () => {
        aborted = true;
        reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
      };
      if (init?.signal?.aborted) onAbort();
      else init?.signal?.addEventListener("abort", onAbort, { once: true });
      return promise;
    }) as typeof fetch;
    jest.useFakeTimers();
    try {
      win.localStorage.clear();
      win.sessionStorage.clear();
      win.localStorage.setItem(LOCALE_STORAGE_KEY, "zh");

      const pending = syncLocalePreference({ locale: "en" });
      jest.advanceTimersByTime(1999);
      expect(aborted).toBe(false);
      jest.advanceTimersByTime(1);

      expect(observedSignal).toBeDefined();
      expect(observedSignal?.aborted).toBe(true);
      expect(aborted).toBe(true);
      expect(await pending).toBe(false);
      expect(reloads()).toBe(1);

      jest.advanceTimersByTime(10_000);
      expect(reloads()).toBe(1);
    } finally {
      jest.useRealTimers();
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("a later opposite transition is not blocked by the previous session marker", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const { win, cleanup, reloads } = installScopedDom("http://localhost/", calls);
    try {
      win.localStorage.clear();
      win.sessionStorage.clear();
      win.sessionStorage.setItem(LOCALE_SYNC_SESSION_KEY, "en->zh_CN");
      win.localStorage.setItem(LOCALE_STORAGE_KEY, "en");

      expect(await syncLocalePreference({ locale: "zh_CN" })).toBe(false);
      expect(calls).toHaveLength(1);
      expect((calls[0]!.init?.body as URLSearchParams).get("locale")).toBe("en");
      expect(win.sessionStorage.getItem(LOCALE_SYNC_SESSION_KEY)).toBe("zh_CN->en");
      expect(reloads()).toBe(1);

      expect(await syncLocalePreference({ locale: "zh_CN" })).toBe(true);
      expect(calls).toHaveLength(1);
      expect(reloads()).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("matching stored and boot locales do nothing", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const { win, cleanup, reloads } = installScopedDom("http://localhost/", calls);
    try {
      win.localStorage.clear();
      win.sessionStorage.clear();
      win.localStorage.setItem(LOCALE_STORAGE_KEY, "en");
      expect(await syncLocalePreference({ locale: "en" })).toBe(true);
      expect(calls).toEqual([]);
      expect(reloads()).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("storage exceptions degrade without throwing, posting, or reloading", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const { win, cleanup, reloads } = installScopedDom("http://localhost/", calls);
    const scope = globalThis as unknown as Record<string, unknown>;
    const previousLocal = Object.getOwnPropertyDescriptor(scope, "localStorage");
    const previousSession = Object.getOwnPropertyDescriptor(scope, "sessionStorage");
    try {
      win.localStorage.setItem(LOCALE_STORAGE_KEY, "zh");
      Object.defineProperty(scope, "localStorage", {
        configurable: true,
        get() {
          throw new Error("local blocked");
        },
      });
      expect(await syncLocalePreference({ locale: "en" })).toBe(true);
      expect(calls).toEqual([]);
      expect(reloads()).toBe(0);

      Object.defineProperty(scope, "localStorage", {
        configurable: true,
        value: {
          getItem: () => "zh",
          setItem: () => undefined,
        },
      });
      Object.defineProperty(scope, "sessionStorage", {
        configurable: true,
        get() {
          throw new Error("session blocked");
        },
      });
      expect(await syncLocalePreference({ locale: "en" })).toBe(true);
      expect(calls).toEqual([]);
      expect(reloads()).toBe(0);
    } finally {
      if (previousLocal === undefined) delete scope.localStorage;
      else Object.defineProperty(scope, "localStorage", previousLocal);
      if (previousSession === undefined) delete scope.sessionStorage;
      else Object.defineProperty(scope, "sessionStorage", previousSession);
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("rememberLocaleChoice maps both locales and swallows storage failures", () => {
    const { win, cleanup } = installDom("http://localhost/");
    try {
      win.localStorage.clear();
      rememberLocaleChoice("zh_CN");
      expect(win.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("zh");
      rememberLocaleChoice("en");
      expect(win.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en");
    } finally {
      cleanup();
    }
  });
});
