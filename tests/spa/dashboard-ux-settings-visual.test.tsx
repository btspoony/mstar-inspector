import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { initLocaleMessages, t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { installDom } from "./dom";
import type {
  DashboardUxSettingsEnvironment,
  DashboardUxSettingsMeasure,
} from "./dashboard-ux-settings-visual";
import {
  DASHBOARD_UX_SETTINGS_LOCALES,
  DASHBOARD_UX_SETTINGS_SCENARIO_TABLE,
  DASHBOARD_UX_SETTINGS_THEMES,
  DASHBOARD_UX_SETTINGS_VIEWPORTS,
  DASHBOARD_UX_SETTINGS_VIEWS,
  DashboardUxSettingsHarnessApp,
  installDashboardUxSettingsEnvironment,
  measureDashboardUxSettings,
  parseDashboardUxSettingsConfig,
  scenarioDomReady,
  targetUrlForView,
} from "./dashboard-ux-settings-visual";

type HarnessHandle = {
  config?: unknown;
  measure: () => DashboardUxSettingsMeasure;
  unmatchedRequests: string[];
  ready: boolean;
};

async function mountScenario(
  entry: (typeof DASHBOARD_UX_SETTINGS_SCENARIO_TABLE)[number],
  options: { bootOverride?: Partial<SpaBoot>; waitForReady?: boolean } = {},
) {
  const { win, cleanup } = installDom(`http://localhost${targetUrlForView(entry)}`);
  let env: DashboardUxSettingsEnvironment | null = null;
  let root: Root | null = null;
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const doc = win.document as unknown as Document;
  const harnessWindow = win as unknown as Window & {
    __DASHBOARD_UX_SETTINGS_HARNESS__?: HarnessHandle;
  };

  await initLocaleMessages(entry.locale, "workspace");
  env = installDashboardUxSettingsEnvironment(entry.search);
  const boot = options.bootOverride ? { ...env.boot, ...options.bootOverride } : env.boot;
  root = createRoot(host as unknown as Element);
  const mountedRoot = root;
  await act(async () => {
    mountedRoot.render(
      createElement(DashboardUxSettingsHarnessApp, { boot, config: env!.config }),
    );
  });
  if (options.waitForReady !== false) {
    for (
      let tick = 0;
      tick < 150 && harnessWindow.__DASHBOARD_UX_SETTINGS_HARNESS__?.ready !== true;
      tick += 1
    ) {
      await act(async () => Bun.sleep(10));
    }
  } else {
    for (let tick = 0; tick < 10; tick += 1) await act(async () => Bun.sleep(10));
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

function expectMeasureShape(measure: DashboardUxSettingsMeasure): void {
  expect(Object.keys(measure).sort()).toEqual(["containerOverflows", "documentOverflow"]);
  expect(typeof measure.documentOverflow).toBe("number");
  expect(Number.isFinite(measure.documentOverflow)).toBe(true);
  expect(measure.documentOverflow).toBeGreaterThanOrEqual(0);
  expect(Array.isArray(measure.containerOverflows)).toBe(true);
  expect(measure.containerOverflows.length).toBeGreaterThan(0);
  for (const row of measure.containerOverflows) {
    expect(Object.keys(row).sort()).toEqual(["overflow", "slot"]);
    expect(typeof row.slot).toBe("string");
    expect(row.slot.length).toBeGreaterThan(0);
    expect(typeof row.overflow).toBe("number");
    expect(row.overflow).toBeGreaterThanOrEqual(0);
  }
}

describe("dashboard-ux-settings visual scenario table and measure contract", () => {
  test("scenario table covers all 11 U4 views across dark/light, en/zh_CN and 1440x900/375x812 exactly once (88 cells)", () => {
    expect([...DASHBOARD_UX_SETTINGS_VIEWS]).toEqual([
      "settings-plan",
      "settings-review-policy",
      "settings-mcp",
      "settings-members",
      "settings-general",
      "repos",
      "repo-settings",
      "review-rules",
      "bot-detail",
      "bots",
      "apps",
    ]);
    expect(DASHBOARD_UX_SETTINGS_THEMES).toEqual(["dark", "light"]);
    expect(DASHBOARD_UX_SETTINGS_LOCALES).toEqual(["en", "zh_CN"]);
    expect(DASHBOARD_UX_SETTINGS_VIEWPORTS).toEqual(["1440x900", "375x812"]);

    const expected: string[] = [];
    for (const view of DASHBOARD_UX_SETTINGS_VIEWS) {
      for (const theme of DASHBOARD_UX_SETTINGS_THEMES) {
        for (const locale of DASHBOARD_UX_SETTINGS_LOCALES) {
          for (const viewport of DASHBOARD_UX_SETTINGS_VIEWPORTS) {
            expected.push(`${view}|${theme}|${locale}|${viewport}`);
          }
        }
      }
    }
    const actual = DASHBOARD_UX_SETTINGS_SCENARIO_TABLE.map(
      (entry) => `${entry.view}|${entry.theme}|${entry.locale}|${entry.viewport}`,
    );
    expect(expected).toHaveLength(88);
    expect(DASHBOARD_UX_SETTINGS_SCENARIO_TABLE).toHaveLength(88);
    expect(new Set(actual).size).toBe(88);
    expect(actual.slice().sort()).toEqual(expected.slice().sort());

    for (const entry of DASHBOARD_UX_SETTINGS_SCENARIO_TABLE) {
      expect(parseDashboardUxSettingsConfig(entry.search)).toEqual({
        view: entry.view,
        theme: entry.theme,
        locale: entry.locale,
        viewport: entry.viewport,
      });
      expect(entry.search).toContain(`view=${entry.view}`);
    }

    expect(parseDashboardUxSettingsConfig("?view=unknown&theme=neon&locale=fr&viewport=99x99")).toEqual({
      view: "settings-plan",
      theme: "dark",
      locale: "en",
      viewport: "1440x900",
    });
  });

  // happy-dom has no layout boxes: shape-only measure() checks here are NOT overflow evidence.
  // Zero document/container overflow and Dawn Brass contrast run in the Chromium test.
  test("all 88 cells mount real product DOM, expose harness readiness, and return a stable measure() shape", async () => {
    for (const entry of DASHBOARD_UX_SETTINGS_SCENARIO_TABLE) {
      const mounted = await mountScenario(entry);
      const { doc, host, env, harnessWindow } = mounted;
      try {
        const cellLabel = `${entry.view}|${entry.theme}|${entry.locale}|${entry.viewport}`;
        expect(harnessWindow.__DASHBOARD_UX_SETTINGS_HARNESS__?.ready, cellLabel).toBe(true);
        expect(doc.documentElement.dataset.harnessReady).toBe("true");
        expect(doc.documentElement.dataset.theme).toBe(entry.theme);
        expect(doc.documentElement.dataset.surface).toBe("workspace");
        expect(doc.documentElement.dataset.viewport).toBe(entry.viewport);
        expect(doc.documentElement.lang).toBe(entry.locale === "zh_CN" ? "zh-CN" : "en");
        expect(harnessWindow.__DASHBOARD_UX_SETTINGS_HARNESS__?.config).toEqual(env.config);
        expect(doc.querySelector("header")).not.toBeNull();
        expect(host.querySelector('[data-overflow-probe="view-content"]')).not.toBeNull();
        expect(scenarioDomReady(entry)).toBe(true);

        const measure = measureDashboardUxSettings(doc);
        expectMeasureShape(measure);
        expectMeasureShape(harnessWindow.__DASHBOARD_UX_SETTINGS_HARNESS__!.measure());
        expect(harnessWindow.__DASHBOARD_UX_SETTINGS_HARNESS__!.measure()).toEqual(measure);
        expect(env.unmatchedRequests, cellLabel).toEqual([]);
        expect(harnessWindow.__DASHBOARD_UX_SETTINGS_HARNESS__!.unmatchedRequests, cellLabel).toEqual([]);

        const locale = entry.locale;
        if (
          entry.view === "settings-plan" ||
          entry.view === "settings-review-policy" ||
          entry.view === "settings-mcp" ||
          entry.view === "settings-members" ||
          entry.view === "settings-general"
        ) {
          const pageTabs = [
            ...doc.querySelectorAll('[data-slot="tabs-list"] [role="tab"]'),
          ].map((node) => node.textContent?.trim());
          expect(pageTabs).toEqual([
            t(locale, "workspace.tabPlanUsage"),
            t(locale, "workspace.tabBilling"),
            t(locale, "workspace.tabReviewPolicy"),
            t(locale, "workspace.tabMcp"),
            t(locale, "workspace.tabMembers"),
            t(locale, "workspace.tabConfiguration"),
          ]);
        }
        if (entry.view === "settings-review-policy") {
          const panel = doc.querySelector('[data-slot="workspace-review-policy"]')!;
          const totalRows =
            panel.querySelectorAll('[data-slot="repo-config-row"]').length +
            panel.querySelectorAll('[data-slot="settings-row"]').length;
          expect(totalRows).toBe(11);
          expect(panel.querySelectorAll('[data-slot="settings-row-editor"]')).toHaveLength(0);
        } else if (entry.view === "settings-mcp") {
          const guide = doc.querySelector('[data-slot="mcp-token-connect-guide"]')!;
          const subTabs = guide.querySelector('[role="tablist"]')!;
          expect(subTabs.className).toContain("flex");
          expect(subTabs.className).toContain("max-w-full");
          expect(subTabs.querySelectorAll('[role="tab"]')).toHaveLength(3);
        } else if (entry.view === "repos") {
          expect(doc.querySelector('a[href*="/repos/all"]')).toBeNull();
          expect(doc.querySelectorAll('a[href^="/dashboard/atelier-synth/repos/"]').length).toBe(3);
        } else if (entry.view === "repo-settings") {
          const tabs = [...doc.querySelectorAll('[role="tab"]')].map((n) => n.textContent?.trim());
          expect(tabs).toEqual([
            t(locale, "targets.tabPullRequests"),
            t(locale, "targets.tabInsights"),
            t(locale, "targets.settings.heading"),
            t(locale, "targets.connection.heading"),
          ]);
          expect(t(locale, "targets.connection.heading")).not.toBe(
            locale === "zh_CN" ? "连接" : "Connection",
          );
        } else if (entry.view === "review-rules") {
          const rows = [...doc.querySelectorAll('[data-slot="review-rules-card"] [data-slot="settings-row"]')];
          expect(rows).toHaveLength(4);
          for (const row of rows) {
            expect(row.querySelector('[data-slot="settings-row-value"]')?.textContent?.length).toBeGreaterThan(0);
          }
        } else if (entry.view === "bot-detail") {
          expect(doc.querySelector('[data-slot="bot-default-chain-value"]')?.textContent?.trim()).toBe(
            t(locale, "botDetail.defaultChainReadonly", { models: "anthropic/claude-sonnet-4 → openai/gpt-5.2" }),
          );
          expect(doc.querySelectorAll('[data-slot="providers-summary"]')).toHaveLength(2);
          expect(doc.querySelectorAll('[data-slot="providers-keys"]')).toHaveLength(0);
        } else if (entry.view === "bots") {
          const groups = [...doc.querySelectorAll('[data-slot="table-group-row"]')];
          expect(groups.map((n) => n.textContent)).toEqual([
            `${t(locale, "bots.list.ownedSection")}2`,
            `${t(locale, "bots.list.sharedSection")}1`,
          ]);
        } else if (entry.view === "apps") {
          const defaultApp = doc.querySelector('[data-slot="default-app"]')!;
          const combo = defaultApp.querySelector<HTMLInputElement>('input[role="combobox"]')!;
          expect(combo.getAttribute("aria-label")).toBe(t(locale, "apps.defaultApp.label"));
          expect(combo.value).toBe("Atelier Reviewer App");
          expect(doc.body.textContent?.indexOf(t(locale, "apps.availableTitle"))).toBeLessThan(
            doc.body.textContent?.indexOf(t(locale, "apps.createdTitle")) ?? -1,
          );
        }
      } finally {
        await mounted.close();
      }
    }
  }, 240_000);

  test("MCP tab is omitted on Free plan and Free users fall back to plan-usage", async () => {
    const entry = DASHBOARD_UX_SETTINGS_SCENARIO_TABLE.find(
      (item) => item.view === "settings-mcp" && item.locale === "en" && item.viewport === "375x812",
    )!;
    const mounted = await mountScenario(entry, {
      waitForReady: false,
      bootOverride: {
        memberships: [
          {
            id: "atelier-synth",
            slug: "atelier-synth",
            name: "Atelier Synth Workspace",
            role: "owner",
            plan: "Free",
            planId: "free",
          },
        ],
      },
    });
    try {
      const tabs = [...mounted.doc.querySelectorAll('[data-slot="tabs-list"] [role="tab"]')].map(
        (node) => node.textContent?.trim(),
      );
      expect(tabs).not.toContain(t("en", "workspace.tabMcp"));
      expect(tabs).toHaveLength(5);
      expect(mounted.doc.querySelector('[data-slot="plan-usage"]')).not.toBeNull();
    } finally {
      await mounted.close();
    }
  }, 30_000);

  test("fetch stub fails closed with 404 and records unmatched API paths", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/atelier-synth/settings");
    let env: DashboardUxSettingsEnvironment | null = null;
    try {
      env = installDashboardUxSettingsEnvironment("?view=settings-plan");
      const res = await win.fetch("/dashboard/atelier-synth/api/unmatched-probe");
      expect(res.status).toBe(404);
      expect(env.unmatchedRequests).toEqual(["GET /dashboard/atelier-synth/api/unmatched-probe"]);
    } finally {
      env?.restore();
      cleanup();
    }
  });

  test("Manage expands one provider summary row to its single-key list without touching the second provider", async () => {
    const entry = DASHBOARD_UX_SETTINGS_SCENARIO_TABLE.find(
      (item) => item.view === "bot-detail" && item.locale === "zh_CN" && item.theme === "dark",
    )!;
    const mounted = await mountScenario(entry);
    try {
      const manageButtons = [
        ...mounted.doc.querySelectorAll<HTMLButtonElement>('[data-slot="providers-manage"]'),
      ];
      await act(async () => manageButtons[0]!.click());
      const firstGroup = manageButtons[0]!.closest('[data-slot="group-card"]')!;
      const secondGroup = manageButtons[1]!.closest('[data-slot="group-card"]')!;
      expect(firstGroup.querySelector('[data-slot="providers-keys"]')).not.toBeNull();
      expect(firstGroup.querySelectorAll('[data-slot="providers-keys"] [data-slot="list-row"]')).toHaveLength(1);
      expect(secondGroup.querySelector('[data-slot="providers-keys"]')).toBeNull();
      expect(mounted.env.unmatchedRequests).toEqual([]);
    } finally {
      await mounted.close();
    }
  }, 30_000);
});
