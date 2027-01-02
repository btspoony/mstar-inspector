import { describe, expect, test } from "bun:test";
import type { Window as DomWindow } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { initLocaleMessages, t } from "../../src/i18n";
import { normalizeChainNameInput, validateChainName } from "../../src/spa/pages/SettingsPage";
import { installDom } from "./dom";
import type { DashboardUxV3Environment, DashboardUxV3Measure } from "./dashboard-ux-v3-visual";
import {
  DASHBOARD_UX_V3_LOCALES,
  DASHBOARD_UX_V3_NAMED_CHAINS,
  DASHBOARD_UX_V3_SCENARIO_TABLE,
  DASHBOARD_UX_V3_THEMES,
  DASHBOARD_UX_V3_VIEWS,
  DASHBOARD_UX_V3_VIEWPORTS,
  DashboardUxV3HarnessApp,
  installDashboardUxV3Environment,
  measureDashboardUxV3,
  parseDashboardUxV3Config,
  targetUrlForV3View,
  type DashboardUxV3ScenarioEntry,
} from "./dashboard-ux-v3-visual";

type HarnessHandle = { config?: unknown; measure: () => DashboardUxV3Measure; ready: boolean };

async function mountScenario(entry: DashboardUxV3ScenarioEntry) {
  const { win, cleanup } = installDom(`http://localhost${targetUrlForV3View(entry)}`);
  let env: DashboardUxV3Environment | null = null;
  let root: Root | null = null;
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const doc = win.document as unknown as Document;
  const harnessWindow = win as unknown as Window & { __DASHBOARD_UX_V3_HARNESS__?: HarnessHandle };

  await initLocaleMessages(entry.locale, "workspace");
  env = installDashboardUxV3Environment(entry.search);
  root = createRoot(host as unknown as Element);
  const mountedRoot = root;
  await act(async () => {
    mountedRoot.render(createElement(DashboardUxV3HarnessApp, { boot: env!.boot, config: env!.config }));
  });
  for (let tick = 0; tick < 500 && harnessWindow.__DASHBOARD_UX_V3_HARNESS__?.ready !== true; tick += 1) {
    await act(async () => Bun.sleep(10));
  }

  return {
    win,
    doc,
    host,
    env,
    harnessWindow,
    close: async () => {
      if (root !== null) {
        const r = root;
        await act(async () => r.unmount());
        root = null;
      }
      env?.restore();
      cleanup();
    },
  };
}

function representativeEntries(): DashboardUxV3ScenarioEntry[] {
  return DASHBOARD_UX_V3_VIEWS.flatMap((view) => [
    DASHBOARD_UX_V3_SCENARIO_TABLE.find(
      (entry) => entry.view === view && entry.locale === "en" && entry.theme === "dark" && entry.viewport === "1440x900",
    )!,
    DASHBOARD_UX_V3_SCENARIO_TABLE.find(
      (entry) => entry.view === view && entry.locale === "zh_CN" && entry.theme === "light" && entry.viewport === "375x812",
    )!,
  ]);
}

function entryFor(
  view: DashboardUxV3ScenarioEntry["view"],
  locale: "en" | "zh_CN" = "en",
): DashboardUxV3ScenarioEntry {
  return DASHBOARD_UX_V3_SCENARIO_TABLE.find((entry) => entry.view === view && entry.locale === locale)!;
}

function typeInput(win: DomWindow, input: HTMLInputElement, value: string): Promise<void> {
  return act(async () => {
    const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function clickElement(node: Element): Promise<void> {
  await act(async () => {
    (node as HTMLElement).click();
  });
  await act(async () => Bun.sleep(20));
}

function expectMeasureShape(measure: DashboardUxV3Measure): void {
  expect(typeof measure.documentOverflow).toBe("number");
  expect(measure.documentOverflow).toBeGreaterThanOrEqual(0);
  expect(Array.isArray(measure.containerOverflows)).toBe(true);
  expect(measure.containerOverflows.length).toBeGreaterThan(0);
  for (const row of measure.containerOverflows) {
    expect(row.slot.length).toBeGreaterThan(0);
    expect(typeof row.overflow).toBe("number");
  }
  expect(typeof measure.metricCellCount).toBe("number");
  expect(typeof measure.metricAligned).toBe("boolean");
  expect(measure.insightsControlsInHeaderRow === null || typeof measure.insightsControlsInHeaderRow === "boolean").toBe(true);
  expect(Array.isArray(measure.chainRows)).toBe(true);
  expect(typeof measure.firstChainRowIsDefault).toBe("boolean");
  expect(typeof measure.botHeaderReadOnly).toBe("boolean");
  expect(typeof measure.surfaceCardBoxes).toBe("number");
}

function expectAlignedKpis(doc: Document, selector: string, count: number, align: "start" | "center"): void {
  const cells = [...doc.querySelectorAll(selector)];
  expect(cells).toHaveLength(count);
  for (const cell of cells) {
    expect(cell.className).toContain(align === "start" ? "items-start" : "items-center");
    expect(cell.className).toContain(align === "start" ? "text-start" : "text-center");
  }
}

describe("dashboard-ux-v3 visual scenario table and measure contract", () => {
  test("scenario table covers all 6 views across dark/light, en/zh_CN and 1440x900/375x812 exactly once (48 cells)", () => {
    expect([...DASHBOARD_UX_V3_VIEWS]).toEqual([
      "insights-trends",
      "insights-quality",
      "insights-usage",
      "mcp",
      "bot-detail",
      "bot-chains",
    ]);
    expect(DASHBOARD_UX_V3_THEMES).toEqual(["dark", "light"]);
    expect(DASHBOARD_UX_V3_LOCALES).toEqual(["en", "zh_CN"]);
    expect(DASHBOARD_UX_V3_VIEWPORTS).toEqual(["1440x900", "375x812"]);

    const expected: string[] = [];
    for (const view of DASHBOARD_UX_V3_VIEWS) {
      for (const theme of DASHBOARD_UX_V3_THEMES) {
        for (const locale of DASHBOARD_UX_V3_LOCALES) {
          for (const viewport of DASHBOARD_UX_V3_VIEWPORTS) {
            expected.push(`${view}|${theme}|${locale}|${viewport}`);
          }
        }
      }
    }
    const actual = DASHBOARD_UX_V3_SCENARIO_TABLE.map(
      (entry) => `${entry.view}|${entry.theme}|${entry.locale}|${entry.viewport}`,
    );
    expect(DASHBOARD_UX_V3_SCENARIO_TABLE).toHaveLength(48);
    expect(new Set(actual).size).toBe(48);
    expect(actual.slice().sort()).toEqual(expected.slice().sort());

    for (const entry of DASHBOARD_UX_V3_SCENARIO_TABLE) {
      expect(parseDashboardUxV3Config(entry.search)).toEqual({
        view: entry.view,
        theme: entry.theme,
        locale: entry.locale,
        viewport: entry.viewport,
      });
    }
    expect(parseDashboardUxV3Config("?view=unknown&theme=neon&locale=fr&viewport=99x99")).toEqual({
      view: "insights-trends",
      theme: "dark",
      locale: "en",
      viewport: "1440x900",
    });
  });

  // happy-dom has no layout boxes: geometry (overflow, toolbar row) is asserted in
  // dashboard-ux-v3-visual.chromium.test.tsx. Here we pin structure and measure shape.
  test("12 representative cells (6 views × en/zh_CN) mount product DOM with required structure and measure shape", async () => {
    for (const entry of representativeEntries()) {
      const mounted = await mountScenario(entry);
      const { doc, harnessWindow } = mounted;
      try {
        expect(harnessWindow.__DASHBOARD_UX_V3_HARNESS__?.ready, `ready ${entry.view}/${entry.locale}`).toBe(true);
        expect(doc.documentElement.dataset.harnessReady).toBe("true");
        expect(doc.documentElement.dataset.theme).toBe(entry.theme);
        expect(doc.documentElement.dataset.viewport).toBe(entry.viewport);
        expect(doc.documentElement.lang).toBe(entry.locale === "zh_CN" ? "zh-CN" : "en");

        const measure = measureDashboardUxV3(doc);
        expectMeasureShape(measure);
        expectMeasureShape(harnessWindow.__DASHBOARD_UX_V3_HARNESS__!.measure());
        expect(doc.querySelectorAll('[data-overflow-probe]').length).toBeGreaterThanOrEqual(2);
        expect((doc.body.textContent ?? "").includes("Runtime Harness")).toBe(false);

        const locale = entry.locale;
        if (entry.view.startsWith("insights-")) {
          const section = entry.view.slice("insights-".length);
          expect(measure.insightsTabCount).toBe(3);
          expect(measure.activeInsightsSection).toBe(section);
          expect(measure.insightsTabCount > 0).toBe(true);
          const tabs = [...doc.querySelectorAll('[role="tab"][data-section]')];
          expect(tabs.map((el) => el.getAttribute("data-section"))).toEqual(["trends", "quality", "usage"]);
          const sectionKeys = {
            trends: "insights.section.trends",
            quality: "insights.section.quality",
            usage: "insights.section.usage",
          } as const;
          for (const tab of tabs) {
            const key = sectionKeys[tab.getAttribute("data-section") as keyof typeof sectionKeys];
            expect(tab.textContent?.trim()).toBe(t(locale, key));
          }
          const tabsRow = tabs[0]!.closest('[role="tablist"]')!.parentElement!;
          expect(tabsRow.className).toContain("flex-wrap");
          expect(tabsRow.className).toContain("justify-between");
          expect(doc.querySelector('[data-slot="insights-header"] [data-slot="insights-window-segment"]')).not.toBeNull();
          expect(measure.metricAligned).toBe(true);
          if (section === "trends") {
            expect(measure.metricCellCount).toBe(3);
            expectAlignedKpis(doc, '[data-slot="insights-kpi"]', 3, "start");
            expect(doc.querySelectorAll('[data-slot="chart-csv"]')).toHaveLength(2);
            expect(measure.urlSection).toBeNull();
          } else if (section === "quality") {
            expect(measure.metricCellCount).toBe(4);
            expectAlignedKpis(doc, '[data-slot="insights-quality-kpi"]', 4, "start");
            expect(measure.urlSection).toBe("quality");
            expect(doc.querySelector('[data-slot="insights-quality-hotspots"]')).not.toBeNull();
            expect(doc.querySelector('[data-slot="insights-quality-bots"]')?.textContent).toContain("Review Bot Alpha");
          } else {
            expect(measure.metricCellCount).toBe(4);
            expectAlignedKpis(doc, '[data-slot="token-usage-kpi"]', 4, "start");
            expect(measure.urlSection).toBe("usage");
            expect(doc.querySelectorAll('[data-slot="chart-csv"]')).toHaveLength(2);
          }
        } else if (entry.view === "mcp") {
          expect(measure.surfaceCardBoxes).toBe(3);
          expect(measure.mcpSettingsCards).toBe(3);
          const panel = doc.querySelector('[data-slot="workspace-mcp-panel"]')!;
          for (const flow of panel.querySelectorAll('section[data-slot="settings-card"]')) {
            expect(flow.className).toContain("bg-(--surface-card)");
            expect(flow.className).toContain("border-(--border-subtle)");
          }
          expect(doc.querySelector('[data-slot="mcp-endpoint-section"]')).not.toBeNull();
          expect(doc.querySelector('[data-slot="mcp-token-connect-guide"]')).not.toBeNull();
          expect(doc.querySelector('[data-slot="mcp-api-key-section"]')).not.toBeNull();
          expect(panel.textContent).toContain("Laptop CLI");
        } else if (entry.view === "bot-detail") {
          expect(measure.botHeaderReadOnly).toBe(true);
          expect(measure.metricCellCount).toBe(3);
          expect(measure.metricAligned).toBe(true);
          expectAlignedKpis(doc, '[data-slot="metric-band"] [data-slot="metric"]', 3, "center");
          expect(doc.querySelector('[data-slot="bot-default-chain"] button')).toBeNull();
          // Shared header has no inline chain SettingsRow editor; chains live under 配置.
          expect(doc.querySelector('[data-slot="bot-default-chain"] [data-slot="settings-row"]')).toBeNull();
        } else {
          expect(measure.botHeaderReadOnly).toBe(true);
          expect(measure.chainRows.map((row) => row.id)).toEqual(["default", ...DASHBOARD_UX_V3_NAMED_CHAINS]);
          expect(measure.firstChainRowIsDefault).toBe(true);
          expect(measure.defaultRowRemovable).toBe(false);
          expect(measure.chainRows[0]!.hasEdit).toBe(true);
          expect(measure.chainRows[0]!.models).toContain("→");
          for (const named of measure.chainRows.slice(1)) {
            expect(named.removable).toBe(true);
            expect(named.hasEdit).toBe(true);
          }
          // Retired chain-picker tab strip is gone; rows replace tabs.
          const chainsHeading = [...doc.querySelectorAll("h2")].find(
            (h) => h.textContent?.trim() === t(locale, "settings.modelChains"),
          );
          expect(chainsHeading?.querySelector("button")).toBeNull();
          const chainsSection = chainsHeading?.closest("section");
          expect(chainsSection).toBeDefined();
          expect(chainsSection!.querySelector('[role="tablist"]')).toBeNull();
          expect(measure.quotaCapInputWide).toBe(true);
          expect(measure.chainValidation).toMatchObject({
            open: true,
            inputValue: "other",
            ariaInvalid: "false",
            role: "status",
            saveDisabled: false,
            message: t(locale, "settings.chainNameAvailable", { name: "other" }),
            ruleText: t(locale, "settings.chainNameRule"),
          });
        }
      } finally {
        await mounted.close();
      }
    }
  }, 180_000);

  test("Insights toolbar tab clicks sync ?section=quality and ?section=usage preserving window/repo", async () => {
    const entry = entryFor("insights-trends", "en");
    const mounted = await mountScenario(entry);
    const { doc, win } = mounted;
    try {
      await act(async () => {
        win.history.replaceState(null, "", "/dashboard/atelier-synth/insights?window=7&repo=synth-labs%2Fweb");
        win.dispatchEvent(new win.PopStateEvent("popstate"));
      });
      await act(async () => Bun.sleep(30));
      const qualityTab = doc.querySelector<HTMLButtonElement>('[role="tab"][data-section="quality"]')!;
      await clickElement(qualityTab);
      let search = new URLSearchParams(win.location.search);
      expect(search.get("section")).toBe("quality");
      expect(search.get("window")).toBe("7");
      expect(search.get("repo")).toBe("synth-labs/web");
      expect(measureDashboardUxV3(doc).activeInsightsSection).toBe("quality");
      expectAlignedKpis(doc, '[data-slot="insights-quality-kpi"]', 4, "start");

      const usageTab = doc.querySelector<HTMLButtonElement>('[role="tab"][data-section="usage"]')!;
      await clickElement(usageTab);
      search = new URLSearchParams(win.location.search);
      expect(search.get("section")).toBe("usage");
      expect(search.get("window")).toBe("7");
      expect(search.get("repo")).toBe("synth-labs/web");
      expectAlignedKpis(doc, '[data-slot="token-usage-kpi"]', 4, "start");

      const trendsTab = doc.querySelector<HTMLButtonElement>('[role="tab"][data-section="trends"]')!;
      await clickElement(trendsTab);
      expect(measureDashboardUxV3(doc).activeInsightsSection).toBe("trends");
      expectAlignedKpis(doc, '[data-slot="insights-kpi"]', 3, "start");
    } finally {
      await mounted.close();
    }
  }, 30_000);

  test("bot-detail config tab switches to unified model chain list with read-only header intact", async () => {
    const mounted = await mountScenario(entryFor("bot-detail", "zh_CN"));
    const { doc, win } = mounted;
    try {
      const configTab = [...doc.querySelectorAll('[role="tab"]')].find(
        (tab) => tab.textContent?.trim() === t("zh_CN", "botDetail.tab.config"),
      ) as HTMLElement | undefined;
      expect(configTab).toBeDefined();
      const pointer = (type: string) =>
        new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
      const mouse = (type: string) =>
        new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
      const events = [
        pointer("pointerdown"),
        mouse("mousedown"),
        pointer("pointerup"),
        mouse("mouseup"),
        mouse("click"),
      ] as unknown as Event[];
      await act(async () => {
        for (const event of events) configTab!.dispatchEvent(event);
      });
      for (let tick = 0; tick < 100 && doc.querySelectorAll('[data-setting^="model-chain-"]').length < 3; tick += 1) {
        await act(async () => Bun.sleep(20));
      }
      const measure = measureDashboardUxV3(doc);
      expect(measure.botHeaderReadOnly).toBe(true);
      expect(measure.chainRows.map((row) => row.id)).toEqual(["default", ...DASHBOARD_UX_V3_NAMED_CHAINS]);
      expect(measure.defaultRowRemovable).toBe(false);
    } finally {
      await mounted.close();
    }
  }, 60_000);

  test("new chain input auto-lowercases and gates Save for empty, reserved, duplicate and invalid names in both locales", async () => {
    expect(normalizeChainNameInput("Fast-TRIAGE")).toBe("fast-triage");
    for (const locale of ["en", "zh_CN"] as const) {
      const mounted = await mountScenario(entryFor("bot-chains", locale));
      const { doc, win } = mounted;
      try {
        const input = () => doc.querySelector<HTMLInputElement>("#chain-create-name")!;
        const validation = () => measureDashboardUxV3(doc).chainValidation!;

        await typeInput(win, input(), "MyChain");
        expect(input().value).toBe("mychain");
        expect(validation()).toMatchObject({ ariaInvalid: "false", role: "status", saveDisabled: false });
        expect(validation().message).toBe(t(locale, "settings.chainNameAvailable", { name: "mychain" }));

        await typeInput(win, input(), "");
        expect(validation()).toMatchObject({ ariaInvalid: "true", role: "alert", saveDisabled: true });
        expect(validation().message).toBe(t(locale, "settings.chainNameEmpty"));
        expect(validateChainName("", ["deep"], locale).ok).toBe(false);

        await typeInput(win, input(), "default");
        expect(validation()).toMatchObject({ ariaInvalid: "true", role: "alert", saveDisabled: true });
        expect(validation().message).toBe(t(locale, "settings.chainNameReserved"));

        await typeInput(win, input(), "Deep");
        expect(input().value).toBe("deep");
        expect(validation()).toMatchObject({ ariaInvalid: "true", role: "alert", saveDisabled: true });
        expect(validation().message).toBe(t(locale, "settings.chainNameDuplicate", { name: "deep" }));

        await typeInput(win, input(), "bad_name");
        expect(validation()).toMatchObject({ ariaInvalid: "true", role: "alert", saveDisabled: true });
        expect(validation().message).toBe(t(locale, "settings.chainNameInvalid"));
      } finally {
        await mounted.close();
      }
    }
  }, 120_000);
});
