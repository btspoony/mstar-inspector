import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DASHBOARD_THEME_SCRIPT } from "../../src/dashboard/views";
import {
  effectiveTheme,
  LEGACY_THEME_STORAGE_KEY,
  persistTheme,
  storedTheme,
  THEME_STORAGE_KEY,
} from "../../src/spa/theme";
import { installDom } from "./dom";

function readSource(path: string): string {
  return readFileSync(join(import.meta.dir, path), "utf8");
}

function inlineThemeScript(html: string): string {
  const match = /<script>\s*([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error("inline pre-paint theme script missing");
  return match[1]!;
}

function runPrePaint(
  script: string,
  values: Record<string, string>,
): { dataset: Record<string, string> } {
  const storage = {
    getItem: (key: string) => values[key] ?? null,
  };
  const dataset: Record<string, string> = {};
  new Function("localStorage", "document", script)(storage, {
    documentElement: { dataset },
  });
  return { dataset };
}

describe("spa theme storage", () => {
  test("storedTheme prefers the primary key and falls back to the legacy key", () => {
    const { win, cleanup } = installDom("http://localhost/");
    try {
      win.localStorage.clear();
      expect(storedTheme()).toBeNull();
      expect(effectiveTheme()).toBe("dark");

      win.localStorage.setItem(LEGACY_THEME_STORAGE_KEY, "light");
      expect(storedTheme()).toBe("light");
      expect(effectiveTheme()).toBe("light");

      win.localStorage.setItem(THEME_STORAGE_KEY, "dark");
      expect(storedTheme()).toBe("dark");

      win.localStorage.setItem(THEME_STORAGE_KEY, "neon");
      win.localStorage.setItem(LEGACY_THEME_STORAGE_KEY, "light");
      expect(storedTheme()).toBe("light");

      win.localStorage.setItem(LEGACY_THEME_STORAGE_KEY, "neon");
      expect(storedTheme()).toBeNull();
      expect(effectiveTheme()).toBe("dark");
    } finally {
      cleanup();
    }
  });

  test("persistTheme mirror-writes both the primary and legacy keys", () => {
    const { win, cleanup } = installDom("http://localhost/");
    try {
      win.localStorage.clear();
      persistTheme("light");
      expect(win.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
      expect(win.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe("light");
      persistTheme("dark");
      expect(win.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
      expect(win.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe("dark");
    } finally {
      cleanup();
    }
  });

  test("unreadable storage degrades to the dark default without throwing", () => {
    const { cleanup } = installDom("http://localhost/");
    const scope = globalThis as unknown as Record<string, unknown>;
    const previous = Object.getOwnPropertyDescriptor(scope, "localStorage");
    Object.defineProperty(scope, "localStorage", {
      configurable: true,
      get() {
        throw new Error("storage blocked");
      },
    });
    try {
      expect(storedTheme()).toBeNull();
      expect(effectiveTheme()).toBe("dark");
      expect(() => persistTheme("light")).not.toThrow();
    } finally {
      if (previous === undefined) delete scope.localStorage;
      else Object.defineProperty(scope, "localStorage", previous);
      cleanup();
    }
  });
});

describe("pre-paint theme bootstrap", () => {
  const scripts: Array<[string, string]> = [
    ["index.html", inlineThemeScript(readSource("../../src/spa/index.html"))],
    ["admin.html", inlineThemeScript(readSource("../../src/spa/admin.html"))],
    ["DASHBOARD_THEME_SCRIPT", DASHBOARD_THEME_SCRIPT],
  ];

  for (const [label, script] of scripts) {
    test(`${label} applies the primary key, the legacy fallback, and leaves unset on none`, () => {
      expect(runPrePaint(script, { "mstar-theme": "light", "mstar.dashboard.theme": "dark" }).dataset.theme).toBe(
        "light",
      );
      expect(runPrePaint(script, { "mstar.dashboard.theme": "light" }).dataset.theme).toBe("light");
      expect(runPrePaint(script, { "mstar-theme": "bogus", "mstar.dashboard.theme": "dark" }).dataset.theme).toBe(
        "dark",
      );
      expect(runPrePaint(script, {}).dataset.theme).toBeUndefined();
      expect(runPrePaint(script, { "mstar-theme": "bogus" }).dataset.theme).toBeUndefined();
    });
  }

  test("theme surfaces never consult prefers-color-scheme", () => {
    for (const source of [
      readSource("../../src/spa/index.html"),
      readSource("../../src/spa/admin.html"),
      DASHBOARD_THEME_SCRIPT,
    ]) {
      expect(source).not.toContain("prefers-color-scheme");
    }
  });
});
