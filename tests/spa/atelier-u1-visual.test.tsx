import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { initLocaleMessages, t } from "../../src/i18n";
import { installDom } from "./dom";
import {
  ATELIER_U1_LOCALES,
  ATELIER_U1_SCENARIO_TABLE,
  ATELIER_U1_THEMES,
  ATELIER_U1_VIEWPORTS,
  ATELIER_U1_VIEWS,
  AtelierU1HarnessApp,
  installAtelierU1Environment,
  measureAtelierU1,
  parseAtelierU1Config,
  type AtelierU1Measure,
} from "./atelier-u1-visual";

const htmlPath = join(import.meta.dir, "atelier-u1-visual.html");

function expectStableMeasureShape(measure: AtelierU1Measure): void {
  expect(Object.keys(measure).sort()).toEqual([
    "activeTabVisible",
    "breadcrumbVisible",
    "containerOverflows",
    "documentOverflow",
    "memberMetaOverlapCount",
    "pulseVisible",
    "queueRailsInFirstLine",
    "queueRowLineCounts",
    "reviewingCount",
    "searchPlaceholderTruncated",
    "sidebarCollapsed",
    "sidebarReviewingCountVisible",
    "sidebarWidth",
    "topbarHeight",
  ]);
  expect(typeof measure.topbarHeight).toBe("number");
  expect(typeof measure.breadcrumbVisible).toBe("boolean");
  expect(typeof measure.pulseVisible).toBe("boolean");
  expect(typeof measure.activeTabVisible).toBe("boolean");
  expect(typeof measure.documentOverflow).toBe("number");
  expect(typeof measure.reviewingCount).toBe("number");
  expect(Array.isArray(measure.queueRowLineCounts)).toBe(true);
  for (const count of measure.queueRowLineCounts) expect(typeof count).toBe("number");
  expect(typeof measure.queueRailsInFirstLine).toBe("boolean");
  expect(typeof measure.memberMetaOverlapCount).toBe("number");
  expect(typeof measure.sidebarWidth).toBe("number");
  expect(typeof measure.sidebarCollapsed).toBe("boolean");
  expect(typeof measure.sidebarReviewingCountVisible).toBe("boolean");
  expect(typeof measure.searchPlaceholderTruncated).toBe("boolean");
  expect(Array.isArray(measure.containerOverflows)).toBe(true);
  expect(measure.containerOverflows.length).toBeGreaterThan(0);
  for (const entry of measure.containerOverflows) {
    expect(Object.keys(entry).sort()).toEqual(["overflow", "slot"]);
    expect(typeof entry.slot).toBe("string");
    expect(entry.slot.length).toBeGreaterThan(0);
    expect(typeof entry.overflow).toBe("number");
  }
}

describe("atelier-u1 visual harness contract", () => {
  test("scenario table covers every view × theme × locale × viewport including intermediate widths exactly once", () => {
    const expectedKeys: string[] = [];
    for (const view of ATELIER_U1_VIEWS) {
      for (const theme of ATELIER_U1_THEMES) {
        for (const locale of ATELIER_U1_LOCALES) {
          for (const viewport of ATELIER_U1_VIEWPORTS) {
            expectedKeys.push(`${view}|${theme}|${locale}|${viewport}`);
          }
        }
      }
    }
    expect(expectedKeys.length).toBe(100);
    expect(ATELIER_U1_SCENARIO_TABLE.length).toBe(expectedKeys.length);

    const actualKeys = ATELIER_U1_SCENARIO_TABLE.map(
      (entry) => `${entry.view}|${entry.theme}|${entry.locale}|${entry.viewport}`,
    );
    expect(new Set(actualKeys).size).toBe(expectedKeys.length);
    expect(actualKeys.slice().sort()).toEqual(expectedKeys.slice().sort());

    for (const base of ["1440x900", "375x812"] as const) {
      expect(ATELIER_U1_VIEWPORTS).toContain(base);
    }
    for (const intermediate of ["768x900", "1024x900", "1180x900"] as const) {
      expect(ATELIER_U1_VIEWPORTS).toContain(intermediate);
      expect(actualKeys).toContain(`queue|dark|en|${intermediate}`);
      expect(parseAtelierU1Config(`?view=queue&viewport=${intermediate}`).viewport).toBe(intermediate);
    }

    for (const entry of ATELIER_U1_SCENARIO_TABLE) {
      expect(parseAtelierU1Config(entry.search)).toEqual({
        view: entry.view,
        theme: entry.theme,
        locale: entry.locale,
        viewport: entry.viewport,
        scenario: "default",
      });
    }
  });

  test("html documents every query parameter and the configFile:false Vite command", () => {
    const html = readFileSync(htmlPath, "utf8");
    expect(html).toMatch(/configFile:\s*false/);
    expect(html).toContain("tests/spa/atelier-u1-visual.html");
    for (const value of [...ATELIER_U1_VIEWS, ...ATELIER_U1_THEMES, ...ATELIER_U1_LOCALES, "1440x900", "375x812"]) {
      expect(html).toContain(value);
    }
  });

  test("every view mounts with a stable measure() shape and zero DOM overflow in happy-dom", async () => {
    for (const view of ATELIER_U1_VIEWS) {
      const { win, cleanup } = installDom("http://localhost/tests/spa/atelier-u1-visual.html");
      const env = installAtelierU1Environment(`?view=${view}&theme=dark&locale=en&viewport=1440x900`);
      await initLocaleMessages(env.boot.locale, "workspace");

      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);

      try {
        await act(async () => {
          root.render(<AtelierU1HarnessApp boot={env.boot} config={env.config} />);
        });
        for (let tick = 0; tick < 6; tick += 1) {
          await act(async () => Bun.sleep(5));
        }

        const harness = window.__ATELIER_U1_HARNESS__;
        if (!harness) throw new Error(`harness global missing for ${view}`);
        const measure = harness.measure();
        expectStableMeasureShape(measure);
        expect(measure).toEqual(measureAtelierU1(document));
        for (const entry of measure.containerOverflows) {
          expect(entry.overflow).toBe(0);
        }
        expect(measure.documentOverflow).toBe(0);
        expect(measure.queueRailsInFirstLine).toBe(true);
        expect(measure.memberMetaOverlapCount).toBe(0);
        expect(measure.searchPlaceholderTruncated).toBe(false);
        expect(measure.sidebarCollapsed).toBe(view === "sidebar-collapsed");
        // happy-dom has no layout boxes, so measured widths are 0; Chromium matrix asserts real widths.
        expect(measure.sidebarWidth).toBe(0);
        expect(measure.queueRowLineCounts.every((count) => Number.isInteger(count) && count >= 1)).toBe(true);

        expect(measure.breadcrumbVisible).toBe(true);
        expect(measure.pulseVisible).toBe(true);
        if (view === "queue") {
          expect(measure.reviewingCount).toBe(2);
          expect(measure.queueRowLineCounts.length).toBe(6);
          // Fixture row 414 carries the unknown review state cue for mobile probes.
          expect(document.querySelectorAll('[data-slot="queue-reviewing-unknown"]').length).toBe(1);
          expect(measure.queueRowLineCounts.length).toBe(
            document.querySelectorAll("[data-row-key]").length,
          );
          const groups = [...document.querySelectorAll("[data-group]")].map((el) =>
            el.getAttribute("data-group"),
          );
          expect(groups).toEqual(["reviewing", "attention", "ready"]);
          expect(document.querySelector('[data-slot="reviewing-pulse"]')).not.toBeNull();
          expect(document.querySelector('[role="navigation"]')).not.toBeNull();
          expect(document.querySelector('[data-slot="page-header-title"]')?.textContent).toBe(
            t("en", "pullRequests.queueTitle"),
          );
          const subtitle = document.querySelector('[data-slot="page-header-subtitle"]')?.textContent ?? "";
          expect(subtitle).toContain("Atelier Synth Workspace");
          expect(subtitle).toContain("6");
          expect(subtitle).toContain("2");
          const headerLabels = [
            ...document.querySelectorAll('[data-slot="queue-column-header"] [data-column]'),
          ].map((el) => el.textContent?.trim());
          expect(headerLabels).toEqual([
            t("en", "pullRequests.columnPr"),
            t("en", "pullRequests.columnState"),
            t("en", "pullRequests.columnReviewing"),
            t("en", "pullRequests.columnRound"),
            t("en", "pullRequests.filterSeverity"),
            t("en", "pullRequests.columnVerdict"),
            t("en", "pullRequests.columnLastSeen"),
            t("en", "pullRequests.columnFailures"),
          ]);
        } else if (view === "queue-detail") {
          expect(document.querySelector('[data-slot="topbar-breadcrumb"]')?.textContent).toContain("#418");
          expect(container.textContent ?? "").toContain("Add workspace billing export filter");
        } else if (view === "sidebar-collapsed") {
          expect(document.querySelector('[data-collapsed="true"]')).not.toBeNull();
          expect(measure.sidebarCollapsed).toBe(true);
          expect(measure.sidebarReviewingCountVisible).toBe(true);
          expect(measure.queueRowLineCounts.length).toBe(6);
        } else if (view === "settings-members") {
          const selectedTab = [...document.querySelectorAll('[role="tab"]')].find(
            (tab) => tab.getAttribute("aria-selected") === "true",
          );
          expect(selectedTab?.textContent).toBe(t("en", "workspace.tabMembers"));
          expect(measure.activeTabVisible).toBe(true);
          expect(container.textContent ?? "").toContain("synth-morgan");
          expect(container.querySelectorAll("h1").length).toBe(1);
        } else if (view === "legacy-members") {
          expect(container.textContent ?? "").toContain("synth-morgan");
          expect(container.querySelector("h1")).not.toBeNull();
        }
      } finally {
        await act(async () => root.unmount());
        env.restore();
        cleanup();
      }
    }
  }, 30_000);

  test("member-readonly scenario answers 403 and hides pulse, sidebar count, and live rows", async () => {
    const { win, cleanup } = installDom("http://localhost/tests/spa/atelier-u1-visual.html");
    const env = installAtelierU1Environment(
      "?view=queue&theme=light&locale=en&viewport=375x812&scenario=member-readonly",
    );
    await initLocaleMessages(env.boot.locale, "workspace");

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => {
        root.render(<AtelierU1HarnessApp boot={env.boot} config={env.config} />);
      });
      for (let tick = 0; tick < 8; tick += 1) {
        await act(async () => Bun.sleep(5));
      }
      const measure = window.__ATELIER_U1_HARNESS__!.measure();
      expect(measure.pulseVisible).toBe(false);
      expect(document.querySelector('[data-slot="reviewing-pulse"]')).toBeNull();
      expect(document.querySelector('[data-slot="nav-reviewing-count"]')).toBeNull();
      expect(measure.reviewingCount).toBe(0);
      expect(document.querySelectorAll("[data-row-key]").length).toBe(0);
      expect(container.textContent).toContain(t("en", "pullRequests.forbiddenTitle"));
      expect(measure.breadcrumbVisible).toBe(true);
    } finally {
      await act(async () => root.unmount());
      env.restore();
      cleanup();
    }
  }, 30_000);
});
