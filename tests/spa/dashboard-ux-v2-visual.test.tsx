import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { initLocaleMessages, t } from "../../src/i18n";
import { installDom } from "./dom";
import type { DashboardUxV2Environment, DashboardUxV2Measure } from "./dashboard-ux-v2-visual";
import {
  DASHBOARD_UX_V2_BOT_FALLBACK_ID,
  DASHBOARD_UX_V2_BOT_FALLBACK_TABLE,
  DASHBOARD_UX_V2_LOCALES,
  DASHBOARD_UX_V2_MEMBER_EMPTY_TABLE,
  DASHBOARD_UX_V2_SCENARIO_TABLE,
  DASHBOARD_UX_V2_SINGLE_REPO,
  DASHBOARD_UX_V2_SINGLE_REPO_TABLE,
  DASHBOARD_UX_V2_THEMES,
  DASHBOARD_UX_V2_VIEWPORTS,
  DASHBOARD_UX_V2_VIEWS,
  DashboardUxV2HarnessApp,
  installDashboardUxV2Environment,
  measureDashboardUxV2,
  parseDashboardUxV2Config,
} from "./dashboard-ux-v2-visual";

type HarnessHandle = { config?: unknown; measure: () => DashboardUxV2Measure; ready: boolean };

async function mountScenario(entry: (typeof DASHBOARD_UX_V2_SCENARIO_TABLE)[number]) {
  const { win, cleanup } = installDom("http://localhost/dashboard/atelier-synth/prs");
  let env: DashboardUxV2Environment | null = null;
  let root: Root | null = null;
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const doc = win.document as unknown as Document;
  const harnessWindow = win as unknown as Window & { __DASHBOARD_UX_V2_HARNESS__?: HarnessHandle };

  await initLocaleMessages(entry.locale, "workspace");
  env = installDashboardUxV2Environment(entry.search);
  root = createRoot(host as unknown as Element);
  const mountedRoot = root;
  await act(async () => {
    mountedRoot.render(createElement(DashboardUxV2HarnessApp, { boot: env!.boot, config: env!.config }));
  });
  for (let tick = 0; tick < 100 && harnessWindow.__DASHBOARD_UX_V2_HARNESS__?.ready !== true; tick += 1) {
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

async function showInsightsSection(
  doc: Document,
  key: "trends" | "quality" | "usage",
  locale: "en" | "zh_CN",
  ready: () => boolean,
): Promise<void> {
  const button = [...doc.querySelectorAll<HTMLButtonElement>('[role="tablist"] [role="tab"]')].find(
    (el) => el.textContent === t(locale, `insights.section.${key}`),
  );
  expect(button).not.toBeUndefined();
  await act(async () => {
    button!.click();
  });
  for (let tick = 0; tick < 50 && !ready(); tick += 1) {
    await act(async () => Bun.sleep(10));
  }
}

function expectTopbarWorkspaceSwitcher(doc: Document): void {
  const header = doc.querySelector("header");
  expect(header).not.toBeNull();
  const buttons = [...header!.querySelectorAll("button")];
  expect(buttons.some((button) => (button.textContent ?? "").includes("Atelier Synth Workspace"))).toBe(true);
  expect(header!.querySelector("h1")).toBeNull();
}

function expectMeasureShape(measure: DashboardUxV2Measure): void {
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
  expect(typeof measure.scrollContainer.tagName).toBe("string");
  for (const key of ["scrollHeight", "clientHeight", "scrollWidth", "clientWidth"] as const) {
    expect(typeof measure.scrollContainer[key]).toBe("number");
    expect(measure.scrollContainer[key]).toBeGreaterThanOrEqual(0);
  }
  expect(typeof measure.detailsCount).toBe("number");
  expect(typeof measure.csvButtonCount).toBe("number");
  expect(Array.isArray(measure.csvButtonSamples)).toBe(true);
  expect(typeof measure.tokenKpiCount).toBe("number");
  expect(Array.isArray(measure.tokenKpiTitles)).toBe(true);
  expect(typeof measure.tokenKpiAboveCharts).toBe("boolean");
  expect(typeof measure.hotspotRepoColumnVisible).toBe("boolean");
  expect(typeof measure.botNameVisible).toBe("boolean");
  expect(typeof measure.botWorkspaceVisible).toBe("boolean");
  expect(typeof measure.botFallbackBotIdVisible).toBe("boolean");
}

describe("dashboard-ux-v2 visual scenario table and measure contract", () => {
  test("scenario table covers all 5 required views across dark/light, en/zh_CN and 1440x900/375x812 exactly once", () => {
    expect([...DASHBOARD_UX_V2_VIEWS]).toEqual([
      "pr-queue",
      "pr-queue-empty",
      "pr-detail",
      "insights",
      "topbar",
    ]);
    expect(DASHBOARD_UX_V2_THEMES).toEqual(["dark", "light"]);
    expect(DASHBOARD_UX_V2_LOCALES).toEqual(["en", "zh_CN"]);
    expect(DASHBOARD_UX_V2_VIEWPORTS).toEqual(["1440x900", "375x812"]);

    const expected: string[] = [];
    for (const view of DASHBOARD_UX_V2_VIEWS) {
      for (const theme of DASHBOARD_UX_V2_THEMES) {
        for (const locale of DASHBOARD_UX_V2_LOCALES) {
          for (const viewport of DASHBOARD_UX_V2_VIEWPORTS) {
            expected.push(`${view}|${theme}|${locale}|${viewport}`);
          }
        }
      }
    }
    const actual = DASHBOARD_UX_V2_SCENARIO_TABLE.map(
      (entry) => `${entry.view}|${entry.theme}|${entry.locale}|${entry.viewport}`,
    );
    expect(expected.length).toBe(40);
    expect(DASHBOARD_UX_V2_SCENARIO_TABLE.length).toBe(40);
    expect(new Set(actual).size).toBe(40);
    expect(actual.slice().sort()).toEqual(expected.slice().sort());

    for (const entry of DASHBOARD_UX_V2_SCENARIO_TABLE) {
      expect(parseDashboardUxV2Config(entry.search)).toEqual({
        view: entry.view,
        theme: entry.theme,
        locale: entry.locale,
        viewport: entry.viewport,
        member: false,
        repo: "",
        botFallback: false,
      });
    }

    expect(parseDashboardUxV2Config("?view=unknown&theme=neon&locale=fr&viewport=99x99")).toEqual({
      view: "pr-queue",
      theme: "dark",
      locale: "en",
      viewport: "1440x900",
      member: false,
      repo: "",
      botFallback: false,
    });

    expect(DASHBOARD_UX_V2_MEMBER_EMPTY_TABLE.length).toBe(8);
    for (const entry of DASHBOARD_UX_V2_MEMBER_EMPTY_TABLE) {
      expect(entry.view).toBe("pr-queue-empty");
      expect(parseDashboardUxV2Config(entry.search).member).toBe(true);
    }

    expect(DASHBOARD_UX_V2_SINGLE_REPO_TABLE.length).toBe(8);
    for (const entry of DASHBOARD_UX_V2_SINGLE_REPO_TABLE) {
      expect(entry.view).toBe("insights");
      const parsed = parseDashboardUxV2Config(entry.search);
      expect(parsed.repo).toBe(DASHBOARD_UX_V2_SINGLE_REPO);
      expect(parsed.botFallback).toBe(false);
    }

    expect(DASHBOARD_UX_V2_BOT_FALLBACK_TABLE.length).toBe(8);
    for (const entry of DASHBOARD_UX_V2_BOT_FALLBACK_TABLE) {
      expect(entry.view).toBe("insights");
      const parsed = parseDashboardUxV2Config(entry.search);
      expect(parsed.repo).toBe("");
      expect(parsed.botFallback).toBe(true);
    }
  });

  // happy-dom has no layout boxes: shape-only measure() checks here are NOT overflow evidence.
  // Zero document/container overflow is asserted in dashboard-ux-v2-visual.chromium.test.tsx.
  test("40 base + 8 member + 8 single-repo + 8 bot-fallback cells mount product DOM and expose stable measure()", async () => {
    const allEntries = [
      ...DASHBOARD_UX_V2_SCENARIO_TABLE,
      ...DASHBOARD_UX_V2_MEMBER_EMPTY_TABLE,
      ...DASHBOARD_UX_V2_SINGLE_REPO_TABLE,
      ...DASHBOARD_UX_V2_BOT_FALLBACK_TABLE,
    ];
    for (const entry of allEntries) {
      const mounted = await mountScenario(entry);
      const { doc, host, env, harnessWindow, win } = mounted;
      try {
        expect(harnessWindow.__DASHBOARD_UX_V2_HARNESS__?.ready).toBe(true);
        expect(doc.documentElement.dataset.harnessReady).toBe("true");
        expect(doc.documentElement.dataset.theme).toBe(entry.theme);
        expect(doc.documentElement.dataset.viewport).toBe(entry.viewport);
        expect(doc.documentElement.lang).toBe(entry.locale === "zh_CN" ? "zh-CN" : "en");
        expect(harnessWindow.__DASHBOARD_UX_V2_HARNESS__?.config).toEqual(env.config);

        expectTopbarWorkspaceSwitcher(doc);
        const locale = entry.locale;

        if (entry.view === "pr-queue") {
          expect(doc.querySelector('[data-slot="topbar-breadcrumb"]')).toBeNull();
          expect(doc.querySelector('[data-slot="page-header-title"]')?.textContent).toBe(
            t(locale, "pullRequests.queueTitle"),
          );
          const groups = [...doc.querySelectorAll("[data-group]")].map((el) => el.getAttribute("data-group"));
          expect(groups).toEqual(["attention", "reviewing", "ready", "done"]);
          const severityCells = [...doc.querySelectorAll('[data-slot="queue-severity"] [data-severity]')];
          expect(severityCells.length).toBeGreaterThan(0);
          for (const cell of severityCells) {
            expect(Number(cell.textContent?.trim())).toBeGreaterThan(0);
          }
          expect(doc.querySelectorAll('[data-slot="queue-score"]').length).toBe(6);
          const failureTexts = [...doc.querySelectorAll('[data-slot="queue-failures"]')].map((el) =>
            el.textContent?.trim(),
          );
          expect(failureTexts).toContain(t(locale, "pullRequests.failureCountBadge", { count: 1 }));
          expect(failureTexts).toContain(t(locale, "pullRequests.failureCountBadge", { count: 2 }));
          expect(doc.querySelector('[data-filter="all"]')?.getAttribute("aria-pressed")).toBe("true");
          expect(doc.querySelector('[data-slot="searchable-combobox"] input[role="combobox"]')).not.toBeNull();
          expect(doc.querySelector('input[type="search"]')).not.toBeNull();
        } else if (entry.view === "pr-queue-empty") {
          expect(doc.querySelector('[data-slot="topbar-breadcrumb"]')).toBeNull();
          expect(doc.querySelector('[data-slot="page-header"] h1')?.textContent).toBe(t(locale, "pullRequests.queueTitle"));
          expect(doc.querySelector('[data-slot="pr-queue-stream"]')).toBeNull();
          expect(doc.querySelector("[data-filter]")).toBeNull();
          expect(doc.textContent ?? "").not.toContain(t(locale, "pullRequests.emptyTitle"));
          const card = doc.querySelector('[data-slot="zero-repo-onboarding"]');
          expect(card).not.toBeNull();
          expect(card?.textContent).toContain("Morning Star Inspector");
          expect(card?.textContent).not.toContain("mstar-inspector");
          expect(card?.querySelectorAll("ol li").length).toBe(3);
          if (entry.member) {
            const notice = card?.querySelector('[data-slot="zero-repo-readonly-notice"]');
            expect(notice).not.toBeNull();
            expect(notice?.textContent).toContain(t(locale, "pullRequests.zeroRepoReadonlyTitle"));
            expect(card?.querySelector("a")).toBeNull();
          } else {
            expect(doc.querySelector('[data-slot="zero-repo-readonly-notice"]')).toBeNull();
            const cta = card?.querySelector("a");
            expect(cta?.getAttribute("href")).toBe("/dashboard/atelier-synth/repos");
            expect(cta?.textContent?.trim()).toBe(t(locale, "pullRequests.zeroRepoCta"));
          }
        } else if (entry.view === "pr-detail") {
          expect(doc.querySelectorAll('[data-slot="finding-select"]').length).toBe(4);
          for (const box of doc.querySelectorAll<HTMLInputElement>('[data-slot="finding-select"]')) {
            expect(box.checked).toBe(true);
          }
          const trigger = doc.querySelector('[data-slot="copy-fix-prompt"]');
          expect(trigger?.textContent?.trim()).toBe(t(locale, "pullRequests.fixPrompt.label"));
          expect(trigger?.getAttribute("title")).toBe(
            t(locale, "pullRequests.fixPrompt.labelWithCount", { count: 4 }),
          );
          expect(doc.querySelector('[data-slot="fix-prompt-drawer"]')).not.toBeNull();
          const textarea = doc.querySelector<HTMLTextAreaElement>('[data-slot="fix-prompt-textarea"]');
          expect((textarea?.value.length ?? 0) > 0).toBe(true);
          const breadcrumb = doc.querySelector('[data-slot="topbar-breadcrumb"]');
          expect(breadcrumb?.querySelector("a")?.getAttribute("href")).toBe("/dashboard/atelier-synth/prs");
        } else if (entry.view === "insights") {
          expect(doc.querySelector('[data-slot="topbar-breadcrumb"]')).toBeNull();
          const tabs = [...doc.querySelectorAll('[role="tablist"] [role="tab"]')];
          expect(tabs).toHaveLength(3);
          const tablist = doc.querySelector('[role="tablist"]');
          expect(tablist?.parentElement?.className).toContain("flex-wrap");
          expect(tablist?.parentElement?.className).toContain("justify-between");

          const combo = doc.querySelector<HTMLInputElement>('[data-slot="searchable-combobox"] input[role="combobox"]');
          expect(combo).not.toBeNull();
          expect(combo?.disabled).toBe(false);
          if (entry.repo !== "") expect(combo?.value).toBe(entry.repo);

          // Default trends section: 3 KPI + 2 CSV charts only.
          expect(doc.querySelectorAll('[data-slot="insights-kpi"]')).toHaveLength(3);
          const trendGrids = doc.querySelectorAll('[data-slot="charts-grid"]');
          expect(trendGrids).toHaveLength(1);
          expect(trendGrids[0]?.className).toContain("lg:grid-cols-2");
          expect(doc.querySelector('[data-slot="token-usage-kpis"]')).toBeNull();
          expect(doc.querySelector('[data-slot="insights-quality"]')).toBeNull();
          expect(doc.querySelectorAll("details")).toHaveLength(0);
          const trendMeasure = measureDashboardUxV2(doc);
          expect(trendMeasure.detailsCount).toBe(0);
          expect(trendMeasure.csvButtonCount).toBe(2);
          expect(trendMeasure.tokenKpiCount).toBe(0);

          await showInsightsSection(
            doc,
            "quality",
            locale,
            () => doc.querySelector('[data-slot="insights-quality-hotspots"]') !== null &&
              doc.querySelectorAll('[data-slot="insights-quality-kpi"]').length === 4,
          );
          expect(doc.querySelectorAll('[data-slot="insights-quality-kpi"]')).toHaveLength(4);
          expect(doc.querySelector('[data-slot="insights-kpi-strip"]')).toBeNull();
          expect(doc.querySelector('[data-slot="token-usage-kpis"]')).toBeNull();
          expect(doc.querySelectorAll("details")).toHaveLength(0);
          const hotspotEl = doc.querySelector('[data-slot="insights-quality-hotspots"]');
          const hotspots = hotspotEl?.textContent ?? "";
          const hotspotHeaders = [...(hotspotEl?.querySelectorAll("th") ?? [])].map((th) => th.textContent?.trim());
          if (entry.repo === "") {
            expect(hotspotHeaders).toContain(t(locale, "insights.quality.repo"));
            expect(hotspots).toContain("synth-labs/web");
            expect(hotspots).toContain("synth-labs/api");
          } else {
            expect(entry.repo).toBe(DASHBOARD_UX_V2_SINGLE_REPO);
            expect(hotspotHeaders).not.toContain(t(locale, "insights.quality.repo"));
            expect(hotspots).toContain("src/export/query.ts");
            expect(hotspots).not.toContain("src/webhooks/handler.ts");
          }
          const bots = doc.querySelector('[data-slot="insights-quality-bots"]')?.textContent ?? "";
          if (entry.botFallback) {
            expect(bots).toContain(DASHBOARD_UX_V2_BOT_FALLBACK_ID);
            expect(bots).not.toContain("Review Bot Alpha");
          } else {
            expect(bots).toContain("Review Bot Alpha");
            expect(bots).toContain("Synth Bot Workspace");
          }
          const qualityMeasure = measureDashboardUxV2(doc);
          expect(qualityMeasure.detailsCount).toBe(0);
          expect(qualityMeasure.csvButtonCount).toBe(0);
          expect(qualityMeasure.tokenKpiCount).toBe(0);
          expect(qualityMeasure.hotspotRepoColumnVisible).toBe(entry.repo === "");
          expect(qualityMeasure.botNameVisible).toBe(!entry.botFallback);
          expect(qualityMeasure.botWorkspaceVisible).toBe(!entry.botFallback);
          expect(qualityMeasure.botFallbackBotIdVisible).toBe(entry.botFallback);

          await showInsightsSection(
            doc,
            "usage",
            locale,
            () => doc.querySelectorAll('[data-slot="token-usage-kpi"]').length === 4,
          );
          const tokenKpis = doc.querySelector('[data-slot="token-usage-kpis"]');
          expect(tokenKpis?.querySelectorAll('[data-slot="token-usage-kpi"]')).toHaveLength(4);
          expect(doc.querySelector('[data-slot="insights-kpi-strip"]')).toBeNull();
          expect(doc.querySelector('[data-slot="insights-quality"]')).toBeNull();
          expect(doc.querySelectorAll("details")).toHaveLength(0);
          const tokenGrid = tokenKpis?.parentElement?.querySelector('[data-slot="charts-grid"]');
          expect(tokenGrid).not.toBeNull();
          expect(tokenGrid?.className).toContain("lg:grid-cols-2");
          if (tokenKpis && tokenGrid) {
            expect(Boolean(tokenKpis.compareDocumentPosition(tokenGrid) & win.Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
              true,
            );
          }
          const usageMeasure = measureDashboardUxV2(doc);
          expect(usageMeasure.detailsCount).toBe(0);
          expect(usageMeasure.csvButtonCount).toBe(2);
          expect(usageMeasure.tokenKpiCount).toBe(4);
          expect(usageMeasure.tokenKpiTitles).toEqual([
            "740000",
            "5.76",
            String(740000 / 42),
            String(5.76 / 42),
          ]);
          expect(usageMeasure.tokenKpiAboveCharts).toBe(true);
          for (const sample of [...trendMeasure.csvButtonSamples, ...usageMeasure.csvButtonSamples]) {
            expect(sample.ariaLabel).toBe(t(locale, "insights.downloadCsv"));
            expect(sample.title).toBe(t(locale, "insights.downloadCsv"));
          }

          // C-1 axis labels: fixture buckets are full ISO timestamps, rendered ticks must be short M/D.
          const xTickTexts = [...doc.querySelectorAll(".recharts-xAxis-tick-labels .recharts-cartesian-axis-tick-value")].map(
            (el) => el.textContent ?? "",
          );
          expect(xTickTexts.length).toBeGreaterThan(0);
          for (const text of xTickTexts) expect(text).toMatch(/^\d{1,2}\/\d{1,2}$/);
        } else {
          const breadcrumb = doc.querySelector('[data-slot="topbar-breadcrumb"]');
          expect(breadcrumb).not.toBeNull();
          const link = breadcrumb?.querySelector("a");
          expect(link?.getAttribute("href")).toBe("/dashboard/atelier-synth/prs");
          expect(link?.textContent?.trim()).toBe(t(locale, "nav.prs"));
          expect(breadcrumb?.querySelector('[aria-current="page"]')?.textContent?.trim()).toBe("#418");
        }

        expect(host.querySelector('[data-overflow-probe="view-content"]')).not.toBeNull();
        const measure = measureDashboardUxV2(doc);
        expectMeasureShape(measure);
        expectMeasureShape(harnessWindow.__DASHBOARD_UX_V2_HARNESS__!.measure());
        if (entry.view !== "insights") {
          expect(measure.hotspotRepoColumnVisible).toBe(false);
        }
      } finally {
        await mounted.close();
      }
    }
  }, 120_000);

  test("toggling a finding checkbox updates selection while the auto-selected drawer keeps open findings", async () => {
    const base = DASHBOARD_UX_V2_SCENARIO_TABLE.find(
      (entry) => entry.view === "pr-detail" && entry.theme === "light" && entry.locale === "en" && entry.viewport === "375x812",
    )!;
    const mounted = await mountScenario(base);
    try {
      const { doc } = mounted;
      const firstTitle = "Use a parameterized query for workspace export filter";
      const textarea = () => doc.querySelector<HTMLTextAreaElement>('[data-slot="fix-prompt-textarea"]')!;
      expect(textarea().value).toContain(firstTitle);

      const firstCheckbox = doc.querySelector<HTMLInputElement>('[data-slot="finding-select"]')!;
      await act(async () => {
        firstCheckbox.click();
      });
      expect(firstCheckbox.checked).toBe(false);
      const trigger = doc.querySelector('[data-slot="copy-fix-prompt"]');
      expect(trigger?.textContent?.trim()).toBe(t("en", "pullRequests.fixPrompt.label"));
      expect(trigger?.getAttribute("title")).toBe(
        t("en", "pullRequests.fixPrompt.labelWithCount", { count: 4 }),
      );
      // Handoff auto-select (zero findings checked at open) pipes every open finding
      // to the drawer, so toggling the page checkbox while the sheet is open does not
      // remove it from the prompt preview.
      expect(textarea().value).toContain(firstTitle);
    } finally {
      await mounted.close();
    }
  }, 30_000);
});
