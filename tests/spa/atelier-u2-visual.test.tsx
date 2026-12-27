import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { initLocaleMessages } from "../../src/i18n";
import { installDom } from "./dom";
import type { AtelierU2Environment, AtelierU2Measure } from "./atelier-u2-visual";
import {
  ATELIER_U2_LOCALES,
  ATELIER_U2_SCENARIO_TABLE,
  ATELIER_U2_THEMES,
  ATELIER_U2_VIEWPORTS,
  ATELIER_U2_VIEWS,
  AtelierU2HarnessApp,
  installAtelierU2Environment,
  measureAtelierU2,
  parseAtelierU2Config,
} from "./atelier-u2-visual";

describe("atelier-u2 visual scenario table and measure contract", () => {
  test("scenario table covers pr-detail, fix-prompt-drawer, home and admin across theme, locale, and viewport exactly once", () => {
    expect(ATELIER_U2_VIEWS).toContain("pr-detail");
    expect(ATELIER_U2_VIEWS).toContain("fix-prompt-drawer");
    expect(ATELIER_U2_VIEWS).toContain("home");
    expect(ATELIER_U2_VIEWS).toContain("admin");
    expect(ATELIER_U2_THEMES).toEqual(["dark", "light"]);
    expect(ATELIER_U2_LOCALES).toEqual(["en", "zh_CN"]);
    expect(ATELIER_U2_VIEWPORTS).toEqual(["1440x900", "375x812"]);

    const expected: string[] = [];
    for (const view of ATELIER_U2_VIEWS) {
      for (const theme of ATELIER_U2_THEMES) {
        for (const locale of ATELIER_U2_LOCALES) {
          for (const viewport of ATELIER_U2_VIEWPORTS) {
            expected.push(`${view}|${theme}|${locale}|${viewport}`);
          }
        }
      }
    }
    const actual = ATELIER_U2_SCENARIO_TABLE.map(
      (entry) => `${entry.view}|${entry.theme}|${entry.locale}|${entry.viewport}`,
    );
    expect(ATELIER_U2_SCENARIO_TABLE.length).toBe(expected.length);
    expect(new Set(actual).size).toBe(expected.length);
    expect(actual.slice().sort()).toEqual(expected.slice().sort());

    const parsed = parseAtelierU2Config(
      "?view=fix-prompt-drawer&theme=light&locale=zh_CN&viewport=375x812",
    );
    expect(parsed).toEqual({
      view: "fix-prompt-drawer",
      theme: "light",
      locale: "zh_CN",
      viewport: "375x812",
    });
    expect(parseAtelierU2Config("?view=unknown&theme=neon&locale=fr&viewport=99x99")).toEqual({
      view: "pr-detail",
      theme: "dark",
      locale: "en",
      viewport: "1440x900",
    });
  });

  test("every mounted scenario renders product DOM and exposes measure() with overflow shape", async () => {
    const sample = [
      ATELIER_U2_SCENARIO_TABLE.find(
        (entry) => entry.view === "pr-detail" && entry.locale === "en" && entry.viewport === "1440x900",
      )!,
      ATELIER_U2_SCENARIO_TABLE.find(
        (entry) => entry.view === "pr-detail" && entry.locale === "zh_CN" && entry.theme === "light" && entry.viewport === "375x812",
      )!,
      ATELIER_U2_SCENARIO_TABLE.find(
        (entry) => entry.view === "fix-prompt-drawer" && entry.locale === "en" && entry.viewport === "375x812",
      )!,
      ATELIER_U2_SCENARIO_TABLE.find(
        (entry) => entry.view === "fix-prompt-drawer" && entry.locale === "zh_CN" && entry.theme === "light",
      )!,
      ATELIER_U2_SCENARIO_TABLE.find(
        (entry) => entry.view === "home" && entry.locale === "en" && entry.theme === "dark",
      )!,
      ATELIER_U2_SCENARIO_TABLE.find(
        (entry) => entry.view === "home" && entry.locale === "zh_CN" && entry.theme === "light" && entry.viewport === "375x812",
      )!,
      ATELIER_U2_SCENARIO_TABLE.find(
        (entry) => entry.view === "admin" && entry.locale === "en" && entry.theme === "dark",
      )!,
      ATELIER_U2_SCENARIO_TABLE.find(
        (entry) => entry.view === "admin" && entry.locale === "zh_CN" && entry.theme === "light" && entry.viewport === "375x812",
      )!,
    ];

    for (const entry of sample) {
      const { win, cleanup } = installDom("http://localhost/dashboard/atelier-synth/prs");
      let env: AtelierU2Environment | null = null;
      let root: Root | null = null;
      const host = win.document.createElement("div");
      win.document.body.appendChild(host);
      const doc = win.document as unknown as Document;
      const harnessWindow = win as unknown as {
        __ATELIER_U2_HARNESS__?: { measure: () => AtelierU2Measure };
      };
      try {
        await initLocaleMessages(entry.locale, entry.view === "admin" ? "admin" : "workspace");
        env = installAtelierU2Environment(entry.search);
        expect(doc.documentElement.dataset.theme).toBe(entry.theme);
        expect(doc.documentElement.dataset.surface).toBe(entry.view === "admin" ? "ops" : "workspace");
        expect(doc.documentElement.dataset.viewport).toBe(entry.viewport);
        expect(harnessWindow.__ATELIER_U2_HARNESS__).toBeDefined();

        root = createRoot(host as unknown as Element);
        const mountedRoot = root;
        await act(async () => {
          mountedRoot.render(createElement(AtelierU2HarnessApp, { boot: env!.boot, config: env!.config }));
        });
        for (let i = 0; i < 5; i += 1) await act(async () => {});

        if (entry.view === "pr-detail") {
          expect(host.querySelector('[data-slot="pr-detail-actionbar"]')).not.toBeNull();
          expect(host.querySelector('[data-slot="metric-band"]')).not.toBeNull();
          expect(host.querySelector('[data-slot="severity-group"]')).not.toBeNull();
        } else if (entry.view === "home") {
          expect(host.querySelector('[data-slot="home-hero"]')).not.toBeNull();
          expect(host.querySelector('[data-slot="home-summary-card"]')).not.toBeNull();
          expect(host.querySelector('[data-slot="home-hero-score"]')).toBeNull();
        } else if (entry.view === "admin") {
          const toggle = host.querySelector('[data-slot="admin-theme-toggle"]');
          expect(toggle).not.toBeNull();
          expect(host.querySelector(".admin-nav")).not.toBeNull();
          expect(doc.documentElement.dataset.theme).toBe(entry.theme);
        } else {
          expect(doc.querySelector('[data-slot="fix-prompt-drawer"]')).not.toBeNull();
          const textarea = doc.querySelector<HTMLTextAreaElement>(
            '[data-slot="fix-prompt-textarea"]',
          );
          expect(textarea?.readOnly).toBe(true);
          expect((textarea?.value.length ?? 0) > 0).toBe(true);
        }

        for (const measure of [measureAtelierU2(doc), harnessWindow.__ATELIER_U2_HARNESS__!.measure()]) {
          expect(typeof measure.documentOverflow).toBe("number");
          expect(measure.documentOverflow).toBeGreaterThanOrEqual(0);
          expect(Array.isArray(measure.containerOverflows)).toBe(true);
          expect(measure.containerOverflows.length).toBeGreaterThan(0);
          for (const row of measure.containerOverflows) {
            expect(typeof row.slot).toBe("string");
            expect(row.slot.length).toBeGreaterThan(0);
            expect(typeof row.overflow).toBe("number");
            expect(row.overflow).toBeGreaterThanOrEqual(0);
          }
        }

        await act(async () => {
          mountedRoot.unmount();
        });
        root = null;
      } finally {
        if (root !== null) await act(async () => root!.unmount());
        env?.restore();
        cleanup();
      }
    }
  }, 30_000);
});
