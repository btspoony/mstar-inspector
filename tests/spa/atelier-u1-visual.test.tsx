import { describe, expect, test } from "bun:test";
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
} from "./atelier-u1-visual";

describe("atelier-u1 visual scenarios and product DOM", () => {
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

  // happy-dom has no layout boxes; real overflow/geometry is asserted by the Chromium matrix sidecar.
  test("every view mounts its product DOM: shell chrome, queue groups/rounds, and member rows", async () => {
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

        const sidebar = document.querySelector('[data-slot="sidebar"][data-collapsed]');
        expect(sidebar?.getAttribute("data-collapsed")).toBe(view === "sidebar-collapsed" ? "true" : "false");
        expect(document.querySelector('[data-slot="topbar-breadcrumb"]')?.textContent?.trim()).toBeTruthy();
        expect(document.querySelector('[data-slot="reviewing-pulse"]')).not.toBeNull();

        if (view === "queue" || view === "sidebar-collapsed") {
          expect(document.querySelectorAll("[data-row-key]").length).toBe(6);
          expect(document.querySelectorAll('[data-group="reviewing"] [data-row-key]').length).toBe(2);
          expect(document.querySelectorAll('[data-slot="queue-round"]').length).toBe(3);
          // Fixture row 414 carries the unknown review state cue for mobile probes.
          expect(document.querySelectorAll('[data-slot="queue-reviewing-unknown"]').length).toBe(1);
          expect(document.querySelector('[role="navigation"]')).not.toBeNull();
        }
        if (view === "queue") {
          const groups = [...document.querySelectorAll("[data-group]")].map((el) =>
            el.getAttribute("data-group"),
          );
          expect(groups).toEqual(["reviewing", "attention", "ready"]);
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
          expect(document.querySelector('[data-slot="nav-reviewing-count"]')).not.toBeNull();
          const settled = document.documentElement.dataset.sidebarSettled;
          expect(settled).not.toBe("timeout");
          expect(settled === "true" || settled === "false").toBe(true);
        } else if (view === "settings-members") {
          const selectedTab = [...document.querySelectorAll('[role="tab"]')].find(
            (tab) => tab.getAttribute("aria-selected") === "true",
          );
          expect(selectedTab?.textContent).toBe(t("en", "workspace.tabMembers"));
          const memberRows = [...document.querySelectorAll('[data-slot="list-row"]')].map(
            (el) => el.textContent ?? "",
          );
          expect(memberRows.length).toBe(4);
          for (const login of ["synth-dana", "synth-lee", "synth-morgan", "synth-rin"]) {
            expect(memberRows.some((text) => text.includes(login))).toBe(true);
          }
          expect(container.querySelectorAll("h1").length).toBe(1);
        } else if (view === "legacy-members") {
          expect(container.textContent ?? "").toContain("synth-morgan");
          expect(container.querySelector("h1")).not.toBeNull();
        }

        const measure = measureAtelierU1();
        expect(typeof measure.documentOverflow).toBe("number");
        expect(measure.documentOverflow).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(measure.containerOverflows)).toBe(true);
        for (const entry of measure.containerOverflows) {
          expect(typeof entry.slot).toBe("string");
          expect(typeof entry.overflow).toBe("number");
          expect(entry.overflow).toBeGreaterThanOrEqual(0);
        }
        expect(typeof measure.reviewingCount).toBe("number");
        expect(measure.reviewingCount).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(measure.queueRowLineCounts)).toBe(true);
        for (const lines of measure.queueRowLineCounts) {
          expect(typeof lines).toBe("number");
          expect(lines).toBeGreaterThanOrEqual(0);
        }
        expect(typeof measure.queueRailsInFirstLine).toBe("boolean");
        expect(typeof measure.memberMetaOverlapCount).toBe("number");
        expect(measure.memberMetaOverlapCount).toBeGreaterThanOrEqual(0);
        expect(typeof measure.sidebarWidth).toBe("number");
        expect(measure.sidebarWidth).toBeGreaterThanOrEqual(0);
        expect(typeof measure.sidebarCollapsed).toBe("boolean");
        expect(typeof measure.sidebarReviewingCountVisible).toBe("boolean");
        expect(typeof measure.searchPlaceholderTruncated).toBe("boolean");
        expect(typeof measure.topbarHeight).toBe("number");
        expect(measure.topbarHeight).toBeGreaterThanOrEqual(0);
        expect(typeof measure.breadcrumbVisible).toBe("boolean");
        expect(typeof measure.pulseVisible).toBe("boolean");
        expect(typeof measure.activeTabVisible).toBe("boolean");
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
      expect(document.querySelector('[data-slot="reviewing-pulse"]')).toBeNull();
      expect(document.querySelector('[data-slot="nav-reviewing-count"]')).toBeNull();
      expect(document.querySelectorAll('[data-group="reviewing"] [data-row-key]').length).toBe(0);
      expect(document.querySelectorAll("[data-row-key]").length).toBe(0);
      expect(container.textContent).toContain(t("en", "pullRequests.forbiddenTitle"));
      expect(document.querySelector('[data-slot="topbar-breadcrumb"]')?.textContent?.trim()).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
      env.restore();
      cleanup();
    }
  }, 30_000);
});
