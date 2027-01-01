import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import puppeteer, { type Browser } from "puppeteer-core";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function pickChromeExecutable(): string | null {
  const home = homedir();
  const found: string[] = [];
  const check = (candidate: string): void => {
    if (existsSync(candidate)) found.push(candidate);
  };
  for (const envPath of [process.env.CHROME_PATH, process.env.PUPPETEER_EXECUTABLE_PATH]) {
    if (envPath) check(envPath);
  }
  for (const binary of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    check(binary);
  }
  for (const parent of [
    path.join(home, ".omp", "puppeteer", "chrome"),
    path.join(home, ".cache", "puppeteer", "chrome"),
  ]) {
    if (!existsSync(parent)) continue;
    for (const version of readdirSync(parent)) {
      check(path.join(parent, version, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"));
      check(path.join(parent, version, "chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"));
      check(path.join(parent, version, "chrome-linux64", "chrome"));
    }
  }
  return found.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0] ?? null;
}

const CHROME_EXECUTABLE = pickChromeExecutable();

const SCENARIOS = [
  "login",
  "home",
  "pr-queue-empty",
  "settings-plan-usage",
  "settings-members",
  "settings-mcp",
  "bot-detail",
  "bot-chains",
  "apps",
  "insights-quality-calibration",
] as const;

const CELLS = SCENARIOS.flatMap((view) =>
  (["dark", "light"] as const).flatMap((theme) =>
    (["en", "zh_CN"] as const).flatMap((locale) =>
      (["1440x900", "375x812"] as const).map((viewport) => ({
        view,
        theme,
        locale,
        viewport,
        label: `${view}|${viewport}|${theme}|${locale}`,
        search: `?${new URLSearchParams({ view, theme, locale, viewport }).toString()}`,
      })),
    ),
  ),
);

const EXPECTED_DESKTOP: Readonly<Record<string, string>> = {
  bodyFontSize: "14px",
  bodyLineHeight: "21px",
  buttonDefaultHeight: "30px",
  buttonDefaultRadius: "6px",
  buttonSmHeight: "26px",
  buttonSmRadius: "6px",
  buttonLgHeight: "38px",
  buttonLgRadius: "6px",
  inputHeight: "34px",
  inputRadius: "6px",
  tabsListHeight: "36px",
  tabsTriggerFontSize: "13px",
  tableHeadRowHeight: "34px",
  tableHeadFontSize: "12px",
  settingsCardRadius: "10px",
  settingsRowTitleFontSize: "13px",
  settingsRowValueFontSize: "13px",
  statusBadgeFontSize: "12px",
};

const EXPECTED_MOBILE: Readonly<Record<string, string>> = {
  bodyFontSize: "14px",
  bodyLineHeight: "21px",
  buttonDefaultHeight: "44px",
  buttonDefaultRadius: "6px",
  buttonSmHeight: "44px",
  buttonSmRadius: "6px",
  buttonLgHeight: "44px",
  buttonLgRadius: "6px",
  inputHeight: "44px",
  inputRadius: "6px",
  tabsListHeight: "44px",
  tabsTriggerFontSize: "13px",
  tableHeadRowHeight: "34px",
  tableHeadFontSize: "12px",
  settingsCardRadius: "10px",
  settingsRowTitleFontSize: "13px",
  settingsRowValueFontSize: "13px",
  statusBadgeFontSize: "12px",
};

const EXPECTED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "1440x900": EXPECTED_DESKTOP,
  "375x812": EXPECTED_MOBILE,
};

const EXPECTED_PRIMITIVES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "1440x900": {
    ...EXPECTED_DESKTOP,
    selectHeight: "30px",
    selectRadius: "6px",
    cardRadius: "10px",
    cardPaddingTop: "16px",
    cardContentPaddingLeft: "16px",
  },
  "375x812": {
    ...EXPECTED_MOBILE,
    selectHeight: "44px",
    selectRadius: "6px",
    cardRadius: "10px",
    cardPaddingTop: "16px",
    cardContentPaddingLeft: "16px",
  },
};

test.skipIf(CHROME_EXECUTABLE === null && !process.env.CI)(
  "compact density v0.9 computed styles across dark/light x 1440x900/375x812 x en/zh_CN",
  async () => {
    if (CHROME_EXECUTABLE === null) throw new Error("No local Chrome/Chromium executable found");

    const server = await createServer({
      configFile: false,
      root: ROOT,
      plugins: [react(), tailwindcss()],
      resolve: {
        alias: [
          { find: /^@design-system$/, replacement: path.join(ROOT, "src/design-system/index.ts") },
          { find: /^@\//, replacement: path.join(ROOT, "src/spa") + "/" },
        ],
      },
      server: { host: "127.0.0.1", port: 0 },
    });

    let browser: Browser | null = null;
    try {
      await server.listen();
      const localUrl = server.resolvedUrls?.local?.[0];
      if (!localUrl) throw new Error("Vite did not report a local URL");
      const pageUrl = `${localUrl}tests/spa/dashboard-launch-v2-visual.html`;
      const origin = new URL(pageUrl).origin;

      browser = await puppeteer.launch({
        executablePath: CHROME_EXECUTABLE,
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });

      const failures: string[] = [];
      const observed: Record<string, Set<string>> = {};
      const note = (metric: string, value: string): void => {
        (observed[metric] ??= new Set()).add(value);
      };
      let measuredCells = 0;

      const workerCount = 4;
      await Promise.all(
        Array.from({ length: workerCount }, async (_, workerIndex) => {
          const page = await browser!.newPage();
          const pageErrors: string[] = [];
          page.on("pageerror", (error: unknown) =>
            pageErrors.push(error instanceof Error ? error.message : String(error)),
          );
          try {
            await page.setRequestInterception(true);
            page.on("request", (request) => {
              const url = request.url();
              if (url.startsWith(origin) || url.startsWith("data:") || url.startsWith("blob:")) {
                void request.continue().catch(() => {});
              } else {
                void request.abort().catch(() => {});
              }
            });

            for (let index = workerIndex; index < CELLS.length; index += workerCount) {
              const cell = CELLS[index]!;
              const [width, height] = cell.viewport.split("x").map(Number);
              pageErrors.length = 0;
              await page.setViewport({ width: width!, height: height!, deviceScaleFactor: 1 });
              await page.goto(`${pageUrl}${cell.search}`, {
                waitUntil: "domcontentloaded",
                timeout: 30_000,
              });
              await page.waitForFunction(
                () => document.documentElement.dataset.harnessReady === "true",
                { timeout: 30_000, polling: 50 },
              );
              await page.evaluate(async () => {
                await document.fonts.ready;
                const raf = Promise.withResolvers<void>();
                requestAnimationFrame(() => requestAnimationFrame(() => raf.resolve()));
                await raf.promise;
                const settle = Promise.withResolvers<void>();
                setTimeout(settle.resolve, 250);
                await settle.promise;
              });

              const result = await page.evaluate(() => {
                const problems: string[] = [];
                const metrics: Record<string, string> = {};
                const doc = document;
                const root = doc.documentElement;
                const text = doc.body.innerText ?? "";
                if (text.includes("Runtime Harness") || text.includes("Sandbox Runtime")) {
                  problems.push("visible runtime harness copy leaked");
                }
                const overflow = Math.max(0, root.scrollWidth - root.clientWidth);
                if (overflow !== 0) problems.push(`document horizontal overflow=${overflow}`);

                const bodyStyle = getComputedStyle(doc.body);
                metrics.bodyFontSize = bodyStyle.fontSize;
                metrics.bodyLineHeight = bodyStyle.lineHeight;

                const first = (selector: string): HTMLElement | null =>
                  doc.querySelector<HTMLElement>(selector);

                const buttonDefault = first('[data-slot="button"][data-size="default"]:not(.h-auto)');
                if (buttonDefault) {
                  metrics.buttonDefaultHeight = getComputedStyle(buttonDefault).height;
                  metrics.buttonDefaultRadius = getComputedStyle(buttonDefault).borderTopLeftRadius;
                }
                const buttonSm = first('[data-slot="button"][data-size="sm"]:not(.h-auto)');
                if (buttonSm) {
                  metrics.buttonSmHeight = getComputedStyle(buttonSm).height;
                  metrics.buttonSmRadius = getComputedStyle(buttonSm).borderTopLeftRadius;
                }
                const buttonLg = first('[data-slot="button"][data-size="lg"]:not(.h-auto)');
                if (buttonLg) {
                  metrics.buttonLgHeight = getComputedStyle(buttonLg).height;
                  metrics.buttonLgRadius = getComputedStyle(buttonLg).borderTopLeftRadius;
                }
                const input = first('[data-slot="input"]');
                if (input) {
                  metrics.inputHeight = getComputedStyle(input).height;
                  metrics.inputRadius = getComputedStyle(input).borderTopLeftRadius;
                }
                const tabsList = first('[data-slot="tabs-list"][data-orientation="horizontal"]');
                if (tabsList) {
                  metrics.tabsListHeight = getComputedStyle(tabsList).height;
                  const trigger = first('[data-slot="tabs-trigger"]');
                  if (trigger) metrics.tabsTriggerFontSize = getComputedStyle(trigger).fontSize;
                }
                const headRow = first('[data-slot="table-header"] tr');
                if (headRow) {
                  metrics.tableHeadRowHeight = getComputedStyle(headRow).height;
                  const th = first('[data-slot="table-head"]');
                  if (th) metrics.tableHeadFontSize = getComputedStyle(th).fontSize;
                }
                const bodyRow = first('[data-slot="table-body"] tr');
                if (bodyRow) {
                  const rowHeight = Number.parseFloat(getComputedStyle(bodyRow).height);
                  if (!(rowHeight >= 40)) problems.push(`table body row height=${rowHeight} < 40`);
                }
                const estimate = doc.querySelector<HTMLDetailsElement>('[data-slot="plan-estimate-breakdown"]');
                if (estimate) {
                  estimate.open = true;
                  const estimateRow = estimate.querySelector<HTMLElement>('[data-slot="table-body"] tr');
                  if (estimateRow) {
                    const estimateHeight = Number.parseFloat(getComputedStyle(estimateRow).height);
                    if (!(estimateHeight >= 40)) {
                      problems.push(`estimate body row height=${estimateHeight} < 40`);
                    }
                  }
                }
                const settingsCard = first('[data-slot="settings-card"]');
                if (settingsCard) metrics.settingsCardRadius = getComputedStyle(settingsCard).borderTopLeftRadius;
                const rowTitle = first('[data-slot="settings-row"] h3');
                if (rowTitle) metrics.settingsRowTitleFontSize = getComputedStyle(rowTitle).fontSize;
                const rowValue = first('[data-slot="settings-row-value"]');
                if (rowValue) metrics.settingsRowValueFontSize = getComputedStyle(rowValue).fontSize;
                const badge = first('[data-slot="status-badge"]');
                if (badge) metrics.statusBadgeFontSize = getComputedStyle(badge).fontSize;

                return { problems, metrics };
              });

              measuredCells += 1;
              for (const problem of result.problems) failures.push(`${cell.label}: ${problem}`);
              for (const error of pageErrors) failures.push(`${cell.label}: pageerror ${error}`);
              const expectedMap = EXPECTED[cell.viewport]!;
              for (const [metric, value] of Object.entries(result.metrics)) {
                note(`${cell.viewport}|${metric}`, value);
                const expected = expectedMap[metric];
                if (expected !== undefined && value !== expected) {
                  failures.push(`${cell.label}: ${metric}=${value} expected=${expected}`);
                }
              }
            }
          } finally {
            try {
              if (!page.isClosed()) await page.close();
            } catch {
              // Browser connection already gone under concurrent full-suite runs.
            }
          }
        }),
      );

      for (const [viewport, expectedMap] of Object.entries(EXPECTED)) {
        for (const metric of Object.keys(expectedMap)) {
          const values = observed[`${viewport}|${metric}`];
          if (values === undefined || values.size === 0) {
            failures.push(`metric ${viewport} ${metric} was never observed`);
          } else if (values.size !== 1 || [...values][0] !== expectedMap[metric]) {
            failures.push(
              `metric ${viewport} ${metric} observed=${[...values].join(",")} expected=${expectedMap[metric]}`,
            );
          }
        }
      }

      console.log(
        `COMPACT_DENSITY_CHROMIUM_SUMMARY ${JSON.stringify({
          measuredCells,
          metrics: Object.fromEntries(Object.entries(observed).map(([k, v]) => [k, [...v]])),
          failures,
        })}`,
      );
      expect(measuredCells).toBe(CELLS.length);
      expect(failures).toEqual([]);
    } finally {
      if (browser !== null) await browser.close();
      await server.close();
    }
  },
  360_000,
);

const PRIMITIVE_CELLS = (["dark", "light"] as const).flatMap((theme) =>
  (["en", "zh_CN"] as const).flatMap((locale) =>
    (["1440x900", "375x812"] as const).map((viewport) => ({
      theme,
      locale,
      viewport,
      label: `${viewport}|${theme}|${locale}`,
      search: `?${new URLSearchParams({ theme, locale, viewport }).toString()}`,
    })),
  ),
);

test.skipIf(CHROME_EXECUTABLE === null && !process.env.CI)(
  "compact density v0.9 primitives: SelectTrigger and Card join the locked scale across dark/light x viewports x locales",
  async () => {
    if (CHROME_EXECUTABLE === null) throw new Error("No local Chrome/Chromium executable found");

    const server = await createServer({
      configFile: false,
      root: ROOT,
      plugins: [react(), tailwindcss()],
      resolve: {
        alias: [
          { find: /^@design-system$/, replacement: path.join(ROOT, "src/design-system/index.ts") },
          { find: /^@\//, replacement: path.join(ROOT, "src/spa") + "/" },
        ],
      },
      server: { host: "127.0.0.1", port: 0 },
    });

    let browser: Browser | null = null;
    try {
      await server.listen();
      const localUrl = server.resolvedUrls?.local?.[0];
      if (!localUrl) throw new Error("Vite did not report a local URL");
      const pageUrl = `${localUrl}tests/spa/compact-density-visual.html`;
      const origin = new URL(pageUrl).origin;

      browser = await puppeteer.launch({
        executablePath: CHROME_EXECUTABLE,
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });

      const failures: string[] = [];
      const observed: Record<string, Set<string>> = {};
      const page = await browser.newPage();
      try {
        await page.setRequestInterception(true);
        page.on("request", (request) => {
          const url = request.url();
          if (url.startsWith(origin) || url.startsWith("data:") || url.startsWith("blob:")) {
            void request.continue().catch(() => {});
          } else {
            void request.abort().catch(() => {});
          }
        });

        for (const cell of PRIMITIVE_CELLS) {
          const [width, height] = cell.viewport.split("x").map(Number);
          await page.setViewport({ width: width!, height: height!, deviceScaleFactor: 1 });
          await page.goto(`${pageUrl}${cell.search}`, {
            waitUntil: "domcontentloaded",
            timeout: 30_000,
          });
          await page.waitForFunction(
            () => document.documentElement.dataset.harnessReady === "true",
            { timeout: 30_000, polling: 50 },
          );
          await page.evaluate(async () => {
            await document.fonts.ready;
            const raf = Promise.withResolvers<void>();
            requestAnimationFrame(() => requestAnimationFrame(() => raf.resolve()));
            await raf.promise;
            const settle = Promise.withResolvers<void>();
            setTimeout(settle.resolve, 150);
            await settle.promise;
          });

          const result = await page.evaluate(() => {
            const problems: string[] = [];
            const metrics: Record<string, string> = {};
            const doc = document;
            const root = doc.documentElement;
            if (root.dataset.theme !== new URLSearchParams(location.search).get("theme")) {
              problems.push(`theme=${root.dataset.theme}`);
            }
            const overflow = Math.max(0, root.scrollWidth - root.clientWidth);
            if (overflow !== 0) problems.push(`document horizontal overflow=${overflow}`);

            const bodyStyle = getComputedStyle(doc.body);
            metrics.bodyFontSize = bodyStyle.fontSize;
            metrics.bodyLineHeight = bodyStyle.lineHeight;

            const query = (selector: string): HTMLElement | null =>
              doc.querySelector<HTMLElement>(selector);
            const buttonDefault = query('[data-slot="button"][data-size="default"]');
            if (buttonDefault) {
              metrics.buttonDefaultHeight = getComputedStyle(buttonDefault).height;
              metrics.buttonDefaultRadius = getComputedStyle(buttonDefault).borderTopLeftRadius;
            }
            const buttonSm = query('[data-slot="button"][data-size="sm"]');
            if (buttonSm) {
              metrics.buttonSmHeight = getComputedStyle(buttonSm).height;
              metrics.buttonSmRadius = getComputedStyle(buttonSm).borderTopLeftRadius;
            }
            const buttonLg = query('[data-slot="button"][data-size="lg"]');
            if (buttonLg) {
              metrics.buttonLgHeight = getComputedStyle(buttonLg).height;
              metrics.buttonLgRadius = getComputedStyle(buttonLg).borderTopLeftRadius;
            }
            const input = query('[data-slot="input"]');
            if (input) {
              metrics.inputHeight = getComputedStyle(input).height;
              metrics.inputRadius = getComputedStyle(input).borderTopLeftRadius;
            }
            const select = query('[data-slot="select-trigger"]');
            if (select) {
              metrics.selectHeight = getComputedStyle(select).height;
              metrics.selectRadius = getComputedStyle(select).borderTopLeftRadius;
            }
            const tabsList = query('[data-slot="tabs-list"][data-orientation="horizontal"]');
            if (tabsList) {
              metrics.tabsListHeight = getComputedStyle(tabsList).height;
              const trigger = query('[data-slot="tabs-trigger"]');
              if (trigger) metrics.tabsTriggerFontSize = getComputedStyle(trigger).fontSize;
            }
            const headRow = query('[data-slot="table-header"] tr');
            if (headRow) {
              metrics.tableHeadRowHeight = getComputedStyle(headRow).height;
              const th = query('[data-slot="table-head"]');
              if (th) metrics.tableHeadFontSize = getComputedStyle(th).fontSize;
            }
            for (const row of doc.querySelectorAll<HTMLElement>('[data-slot="table-header"] tr')) {
              const rowHeight = getComputedStyle(row).height;
              if (rowHeight !== "34px") problems.push(`table header row height=${rowHeight} expected=34px`);
            }
            for (const th of doc.querySelectorAll<HTMLElement>('[data-slot="table-head"]')) {
              const fontSize = getComputedStyle(th).fontSize;
              if (fontSize !== "12px") problems.push(`table head font-size=${fontSize} expected=12px`);
            }
            const bodyRow = query('[data-slot="table-body"] tr');
            if (bodyRow) {
              const rowHeight = Number.parseFloat(getComputedStyle(bodyRow).height);
              if (!(rowHeight >= 40)) problems.push(`table body row height=${rowHeight} < 40`);
            }
            const settingsCard = query('[data-slot="settings-card"]');
            if (settingsCard) metrics.settingsCardRadius = getComputedStyle(settingsCard).borderTopLeftRadius;
            const card = query('[data-slot="card"]');
            if (card) {
              metrics.cardRadius = getComputedStyle(card).borderTopLeftRadius;
              metrics.cardPaddingTop = getComputedStyle(card).paddingTop;
            }
            const cardContent = query('[data-slot="card-content"]');
            if (cardContent) metrics.cardContentPaddingLeft = getComputedStyle(cardContent).paddingLeft;
            const rowTitle = query('[data-slot="settings-row"] h3');
            if (rowTitle) metrics.settingsRowTitleFontSize = getComputedStyle(rowTitle).fontSize;
            const rowValue = query('[data-slot="settings-row-value"]');
            if (rowValue) metrics.settingsRowValueFontSize = getComputedStyle(rowValue).fontSize;
            const badge = query('[data-slot="status-badge"]');
            if (badge) metrics.statusBadgeFontSize = getComputedStyle(badge).fontSize;
            return { problems, metrics };
          });

          for (const problem of result.problems) failures.push(`${cell.label}: ${problem}`);
          const expectedMap = EXPECTED_PRIMITIVES[cell.viewport]!;
          for (const [metric, value] of Object.entries(result.metrics)) {
            (observed[`${cell.viewport}|${metric}`] ??= new Set()).add(value);
            const expected = expectedMap[metric];
            if (expected !== undefined && value !== expected) {
              failures.push(`${cell.label}: ${metric}=${value} expected=${expected}`);
            }
          }
        }

        const popoverCell = PRIMITIVE_CELLS[0]!;
        const [popoverWidth, popoverHeight] = popoverCell.viewport.split("x").map(Number);
        await page.setViewport({ width: popoverWidth!, height: popoverHeight!, deviceScaleFactor: 1 });
        await page.goto(`${pageUrl}${popoverCell.search}`, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
        await page.waitForFunction(
          () => document.documentElement.dataset.harnessReady === "true",
          { timeout: 30_000, polling: 50 },
        );
        await page.click('[data-testid="popover-select-trigger"]');
        await page.waitForSelector('[data-slot="select-content"]', { visible: true, timeout: 10_000 });
        const selectContentRadius = await page.evaluate(
          () => getComputedStyle(document.querySelector('[data-slot="select-content"]')!).borderTopLeftRadius,
        );
        if (selectContentRadius !== "10px") {
          failures.push(`select-content radius=${selectContentRadius} expected=10px`);
        }
        await page.keyboard.press("Escape");
        await page.click('[data-testid="popover-menu-trigger"]');
        await page.waitForSelector('[data-slot="dropdown-menu-content"]', { visible: true, timeout: 10_000 });
        const menuContentRadius = await page.evaluate(
          () => getComputedStyle(document.querySelector('[data-slot="dropdown-menu-content"]')!).borderTopLeftRadius,
        );
        if (menuContentRadius !== "10px") {
          failures.push(`dropdown-menu-content radius=${menuContentRadius} expected=10px`);
        }
      } finally {
        if (!page.isClosed()) await page.close();
      }

      for (const [viewport, expectedMap] of Object.entries(EXPECTED_PRIMITIVES)) {
        for (const metric of Object.keys(expectedMap)) {
          const values = observed[`${viewport}|${metric}`];
          if (values === undefined || values.size === 0) {
            failures.push(`metric ${viewport} ${metric} was never observed`);
          } else if (values.size !== 1 || [...values][0] !== expectedMap[metric]) {
            failures.push(
              `metric ${viewport} ${metric} observed=${[...values].join(",")} expected=${expectedMap[metric]}`,
            );
          }
        }
      }

      console.log(
        `COMPACT_DENSITY_PRIMITIVES_SUMMARY ${JSON.stringify({
          measuredCells: PRIMITIVE_CELLS.length,
          metrics: Object.fromEntries(Object.entries(observed).map(([k, v]) => [k, [...v]])),
          failures,
        })}`,
      );
      expect(failures).toEqual([]);
    } finally {
      if (browser !== null) await browser.close();
      await server.close();
    }
  },
  120_000,
);
