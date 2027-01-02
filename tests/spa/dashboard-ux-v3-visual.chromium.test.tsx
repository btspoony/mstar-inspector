import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import puppeteer, { type Browser } from "puppeteer-core";
import { t } from "../../src/i18n";
import type { DashboardUxV3Measure } from "./dashboard-ux-v3-visual";
import { DASHBOARD_UX_V3_NAMED_CHAINS, DASHBOARD_UX_V3_SCENARIO_TABLE } from "./dashboard-ux-v3-visual";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function chromeCandidates(): { found: string[]; searched: string[] } {
  const home = homedir();
  const searched: string[] = [];
  const found: string[] = [];
  const check = (candidate: string): void => {
    searched.push(candidate);
    if (existsSync(candidate)) found.push(candidate);
  };

  for (const envPath of [process.env.CHROME_PATH, process.env.PUPPETEER_EXECUTABLE_PATH]) {
    if (envPath) check(envPath);
  }
  for (const appBinary of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ]) {
    check(appBinary);
  }

  const scanTrees = [
    {
      parents: [path.join(home, ".omp", "puppeteer", "chrome")],
      suffixes: [
        ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
        ["chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
        ["chrome-linux64", "chrome"],
      ],
    },
    {
      parents: [path.join(home, ".cache", "puppeteer", "chrome")],
      suffixes: [
        ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
        ["chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
        ["chrome-linux64", "chrome"],
      ],
    },
  ];
  for (const tree of scanTrees) {
    for (const parent of tree.parents) {
      if (!existsSync(parent)) continue;
      for (const version of readdirSync(parent)) {
        for (const suffix of tree.suffixes) {
          check(path.join(parent, version, ...suffix));
        }
      }
    }
  }

  const flatCaches = [
    {
      parent: path.join(home, ".agent-browser", "browsers"),
      prefix: "chrome-",
      suffix: ["Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
    },
    {
      parent: path.join(home, ".agent-browser", "browsers"),
      prefix: "chrome-",
      suffix: ["chrome-linux64", "chrome"],
    },
  ];
  for (const cache of flatCaches) {
    if (!existsSync(cache.parent)) continue;
    for (const entry of readdirSync(cache.parent)) {
      if (entry.startsWith(cache.prefix)) check(path.join(cache.parent, entry, ...cache.suffix));
    }
  }

  return { found: [...new Set(found)], searched };
}

function pickChromeExecutable(): string | null {
  const { found } = chromeCandidates();
  if (found.length === 0) return null;
  return found.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]!;
}

const CHROME_EXECUTABLE = pickChromeExecutable();

test.skipIf(CHROME_EXECUTABLE === null && !process.env.CI)(
  "real Chromium layout matrix: 6 views × dark/light × en/zh_CN × 1440x900/375x812 (48 cells)",
  async () => {
    if (CHROME_EXECUTABLE === null) {
      throw new Error(
        `No local Chrome/Chromium executable found for the visual overflow matrix. Searched paths:\n${chromeCandidates().searched.join("\n")}`,
      );
    }
    expect(DASHBOARD_UX_V3_SCENARIO_TABLE).toHaveLength(48);
    const cells = DASHBOARD_UX_V3_SCENARIO_TABLE;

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
      const pageUrl = `${localUrl}tests/spa/dashboard-ux-v3-visual.html`;
      const origin = new URL(pageUrl).origin;

      browser = await puppeteer.launch({
        executablePath: CHROME_EXECUTABLE,
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      const browserVersion = await browser.version();

      const failures: string[] = [];
      const summary = {
        executablePath: CHROME_EXECUTABLE,
        browserVersion,
        measuredCells: 0,
        zeroDocumentOverflowCells: 0,
        zeroAllContainerOverflowCells: 0,
        centeredMetricCells: 0,
        toolbarLayoutPassCells: 0,
        mcpCardPassCells: 0,
        chainStructurePassCells: 0,
        chainValidationPassCells: 0,
        contrastPassCells: 0,
        maxDocumentOverflow: 0,
        maxContainerOverflow: 0,
        minTokenContrast: Number.POSITIVE_INFINITY,
        minRenderedTextContrast: Number.POSITIVE_INFINITY,
        totalProbes: 0,
        failures,
      };

      const labels = {
        save: {
          en: t("en", "common.save"),
          zh_CN: t("zh_CN", "common.save"),
        },
      };

      const workerCount = 4;
      await Promise.all(
        Array.from({ length: workerCount }, async (_, workerIndex) => {
          const page = await browser!.newPage();
          const pageErrors: string[] = [];
          page.on("pageerror", (error) => pageErrors.push(String(error)));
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

            for (let index = workerIndex; index < cells.length; index += workerCount) {
              const entry = cells[index]!;
              const label = entry.search.slice(1);
              const [width, height] = entry.viewport.split("x").map(Number);
              pageErrors.length = 0;
              try {
                await page.setViewport({ width: width!, height: height!, deviceScaleFactor: 1 });
                await page.goto(`${pageUrl}${entry.search}`, {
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
                  setTimeout(settle.resolve, 200);
                  await settle.promise;
                });

                const result = await page.evaluate(
                  async (input: { isBotChains: boolean; isMcp: boolean; saveLabel: string }) => {
                    const harness = window.__DASHBOARD_UX_V3_HARNESS__;
                    if (!harness) throw new Error("Dashboard UX v3 harness handle missing");
                    const measure: DashboardUxV3Measure = harness.measure();

                    const metricCells = Array.from(
                      document.querySelectorAll<HTMLElement>(
                        '[data-slot="metric"], [data-slot="insights-kpi"], [data-slot="insights-quality-kpi"], [data-slot="token-usage-kpi"]',
                      ),
                    );
                    const computedMetricAligned =
                      metricCells.length > 0 &&
                      metricCells.every((cell) => {
                        const style = getComputedStyle(cell);
                        const insightsKpi =
                          cell.matches('[data-slot="insights-kpi"]') ||
                          cell.matches('[data-slot="insights-quality-kpi"]') ||
                          cell.matches('[data-slot="token-usage-kpi"]');
                        if (insightsKpi) {
                          return (
                            (style.textAlign === "start" || style.textAlign === "left") &&
                            (style.alignItems === "flex-start" ||
                              style.alignItems === "start" ||
                              style.alignItems === "flow-start")
                          );
                        }
                        return style.textAlign === "center" && style.alignItems === "center";
                      });

                    const resolveColor = (cssValue: string): [number, number, number] => {
                      const probe = document.createElement("div");
                      probe.style.color = cssValue;
                      document.body.appendChild(probe);
                      const computed = getComputedStyle(probe).color;
                      probe.remove();
                      const canvas = document.createElement("canvas");
                      canvas.width = 1;
                      canvas.height = 1;
                      const ctx = canvas.getContext("2d")!;
                      ctx.fillStyle = computed;
                      ctx.fillRect(0, 0, 1, 1);
                      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
                      return [r!, g!, b!];
                    };
                    const luminance = ([r, g, b]: [number, number, number]): number => {
                      const channel = (value: number) => {
                        const v = value / 255;
                        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
                      };
                      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
                    };
                    const contrastRatio = (
                      foreground: [number, number, number],
                      background: [number, number, number],
                    ): number => {
                      const a = luminance(foreground);
                      const b = luminance(background);
                      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
                    };

                    const pairDefs: Array<[string, string]> = [
                      ["text-primary", "surface-page"],
                      ["text-primary", "surface-card"],
                      ["text-primary", "surface-inset"],
                      ["text-secondary", "surface-page"],
                      ["text-secondary", "surface-card"],
                      ["text-secondary", "surface-inset"],
                      ["text-muted", "surface-page"],
                      ["text-muted", "surface-card"],
                      ["text-muted", "surface-inset"],
                      ["tone-danger-fg", "tone-danger-bg"],
                      ["tone-success-fg", "tone-success-bg"],
                      ["tone-accent-fg", "tone-accent-bg"],
                      ["tone-warn-fg", "tone-warn-bg"],
                      ["tone-neutral-fg", "tone-neutral-bg"],
                      ["tone-danger-fg", "surface-page"],
                      ["tone-success-fg", "surface-page"],
                    ];
                    let minTokenContrast = Number.POSITIVE_INFINITY;
                    for (const [fg, bg] of pairDefs) {
                      const ratio = contrastRatio(
                        resolveColor(`var(--${fg})`),
                        resolveColor(`var(--${bg})`),
                      );
                      minTokenContrast = Math.min(minTokenContrast, ratio);
                    }

                    const effectiveBackground = (el: Element): [number, number, number] => {
                      let current: Element | null = el;
                      while (current !== null) {
                        const bg = getComputedStyle(current).backgroundColor;
                        if (bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent" && bg !== "") {
                          const canvas = document.createElement("canvas");
                          canvas.width = 1;
                          canvas.height = 1;
                          const ctx = canvas.getContext("2d")!;
                          ctx.fillStyle = bg;
                          ctx.fillRect(0, 0, 1, 1);
                          const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
                          return [r!, g!, b!];
                        }
                        current = current.parentElement;
                      }
                      return resolveColor("var(--surface-page)");
                    };
                    const textSelector = [
                      "h1",
                      '[data-slot="metric-value"]',
                      '[data-slot="insights-kpi"] span',
                      '[data-slot="insights-quality-kpi"] span',
                      '[data-slot="token-usage-kpi"] span',
                      '[data-slot="bot-default-chain-value"]',
                      '[data-slot="settings-row-value"]',
                    ].join(", ");
                    let minRenderedTextContrast = Number.POSITIVE_INFINITY;
                    for (const el of Array.from(document.querySelectorAll(textSelector)).slice(0, 20)) {
                      if ((el.textContent ?? "").trim() === "") continue;
                      const color = getComputedStyle(el).color;
                      const canvas = document.createElement("canvas");
                      canvas.width = 1;
                      canvas.height = 1;
                      const ctx = canvas.getContext("2d")!;
                      ctx.fillStyle = color;
                      ctx.fillRect(0, 0, 1, 1);
                      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
                      const ratio = contrastRatio([r!, g!, b!], effectiveBackground(el));
                      minRenderedTextContrast = Math.min(minRenderedTextContrast, ratio);
                    }

                    let surfaceCardComputedBoxes = 0;
                    if (input.isMcp) {
                      const panel = document.querySelector('[data-slot="workspace-mcp-panel"]');
                      for (const section of Array.from(panel?.querySelectorAll("section") ?? [])) {
                        const style = getComputedStyle(section);
                        if (
                          style.backgroundColor !== "rgba(0, 0, 0, 0)" &&
                          style.backgroundColor !== "transparent"
                        ) {
                          surfaceCardComputedBoxes += 1;
                        }
                      }
                    }

                    let chainChecks: Record<string, boolean> | null = null;
                    if (input.isBotChains) {
                      const sleep = (ms: number) => {
                        const timer = Promise.withResolvers<void>();
                        setTimeout(timer.resolve, ms);
                        return timer.promise;
                      };
                      const probeName = async (raw: string) => {
                        const nameInput = document.querySelector<HTMLInputElement>("#chain-create-name");
                        if (!nameInput) throw new Error("chain name input missing");
                        const setter = Object.getOwnPropertyDescriptor(
                          window.HTMLInputElement.prototype,
                          "value",
                        )?.set;
                        setter?.call(nameInput, raw);
                        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
                        await sleep(40);
                        const panel = document.querySelector('[data-slot="chain-create-panel"]')!;
                        const saveButton = Array.from(panel.querySelectorAll("button")).find(
                          (button) => button.textContent?.trim() === input.saveLabel,
                        ) as HTMLButtonElement | undefined;
                        return {
                          value: nameInput.value,
                          ariaInvalid: nameInput.getAttribute("aria-invalid"),
                          role:
                            document
                              .querySelector("#chain-create-name-validation")
                              ?.getAttribute("role") ?? null,
                          saveDisabled: saveButton?.disabled ?? null,
                        };
                      };
                      const lower = await probeName("SuperChain");
                      const empty = await probeName("");
                      const reserved = await probeName("default");
                      const duplicate = await probeName("Deep");
                      const invalidChars = await probeName("bad name");
                      const restored = await probeName("Other");
                      chainChecks = {
                        autoLowercase: lower.value === "superchain" && lower.ariaInvalid === "false" && lower.saveDisabled === false,
                        emptyInvalid: empty.ariaInvalid === "true" && empty.role === "alert" && empty.saveDisabled === true,
                        reservedInvalid: reserved.ariaInvalid === "true" && reserved.role === "alert" && reserved.saveDisabled === true,
                        duplicateInvalid: duplicate.value === "deep" && duplicate.ariaInvalid === "true" && duplicate.saveDisabled === true,
                        invalidCharsInvalid: invalidChars.ariaInvalid === "true" && invalidChars.saveDisabled === true,
                        validRestored: restored.value === "other" && restored.ariaInvalid === "false" && restored.role === "status" && restored.saveDisabled === false,
                      };
                    }

                    return {
                      measure,
                      computedMetricAligned,
                      minTokenContrast,
                      minRenderedTextContrast,
                      surfaceCardComputedBoxes,
                      chainChecks,
                      unmatchedRequests: [...harness.unmatchedRequests],
                    };
                  },
                  {
                    isBotChains: entry.view === "bot-chains",
                    isMcp: entry.view === "mcp",
                    saveLabel: labels.save[entry.locale],
                  },
                );

                const { measure } = result;
                summary.measuredCells += 1;
                summary.totalProbes += measure.containerOverflows.length;
                summary.maxDocumentOverflow = Math.max(summary.maxDocumentOverflow, measure.documentOverflow);
                if (measure.documentOverflow === 0) summary.zeroDocumentOverflowCells += 1;
                else failures.push(`${label}: documentOverflow=${measure.documentOverflow}`);

                let cellContainersZero = measure.containerOverflows.length > 0;
                for (const row of measure.containerOverflows) {
                  summary.maxContainerOverflow = Math.max(summary.maxContainerOverflow, row.overflow);
                  if (row.overflow !== 0 || row.slot.length === 0) {
                    cellContainersZero = false;
                    failures.push(`${label}: container ${row.slot} overflow=${row.overflow}`);
                  }
                }
                if (cellContainersZero) summary.zeroAllContainerOverflowCells += 1;

                const expectedMetricCount: Record<string, number> = {
                  "insights-trends": 3,
                  "insights-quality": 4,
                  "insights-usage": 4,
                  mcp: 0,
                  "bot-detail": 3,
                  "bot-chains": 3,
                };
                const wantMetrics = expectedMetricCount[entry.view]!;
                if (wantMetrics === 0) {
                  if (measure.metricCellCount !== 0) {
                    failures.push(`${label}: unexpected metricCellCount=${measure.metricCellCount}`);
                  } else {
                    summary.centeredMetricCells += 1;
                  }
                } else if (
                  measure.metricCellCount === wantMetrics &&
                  measure.metricAligned &&
                  result.computedMetricAligned
                ) {
                  summary.centeredMetricCells += 1;
                } else {
                  failures.push(
                      `${label}: metric alignment failed count=${measure.metricCellCount}/${wantMetrics} classAligned=${measure.metricAligned} computedAligned=${result.computedMetricAligned}`,
                  );
                }

                if (entry.view.startsWith("insights-")) {
                  const expectedSection = entry.view.slice("insights-".length);
                  const expectedUrlSection = expectedSection === "trends" ? null : expectedSection;
                  const toolbarOk =
                    measure.insightsTabCount === 3 &&
                    measure.activeInsightsSection === expectedSection &&
                    measure.urlSection === expectedUrlSection &&
                    measure.insightsControlsInHeaderRow === (entry.viewport === "1440x900");
                  if (toolbarOk) summary.toolbarLayoutPassCells += 1;
                  else {
                    failures.push(
                      `${label}: insights toolbar mismatch tabs=${measure.insightsTabCount} active=${measure.activeInsightsSection} urlSection=${measure.urlSection} headerRow=${measure.insightsControlsInHeaderRow}`,
                    );
                  }
                }

                if (entry.view === "mcp") {
                  if (
                    measure.surfaceCardBoxes === 3 &&
                    result.surfaceCardComputedBoxes === 3 &&
                    measure.mcpSettingsCards === 3
                  ) {
                    summary.mcpCardPassCells += 1;
                  } else {
                    failures.push(
                      `${label}: MCP settings cards class=${measure.surfaceCardBoxes} computed=${result.surfaceCardComputedBoxes} cards=${measure.mcpSettingsCards}`,
                    );
                  }
                }

                if (entry.view === "bot-detail" || entry.view === "bot-chains") {
                  if (!measure.botHeaderReadOnly) {
                    failures.push(`${label}: bot header is not read-only`);
                  }
                }

                if (entry.view === "bot-chains") {
                  const ids = measure.chainRows.map((row) => row.id);
                  const namedRemovable = measure.chainRows.slice(1).every((row) => row.removable && row.hasEdit);
                  if (
                    JSON.stringify(ids) === JSON.stringify(["default", ...DASHBOARD_UX_V3_NAMED_CHAINS]) &&
                    measure.firstChainRowIsDefault &&
                    measure.defaultRowRemovable === false &&
                    measure.chainRows[0]?.hasEdit === true &&
                    namedRemovable &&
                    measure.quotaCapInputWide === true
                  ) {
                    summary.chainStructurePassCells += 1;
                  } else {
                    failures.push(
                      `${label}: chain rows structure mismatch ${JSON.stringify({ ids, defaultRowRemovable: measure.defaultRowRemovable, quotaCapInputWide: measure.quotaCapInputWide })}`,
                    );
                  }

                  const cv = measure.chainValidation;
                  const checks = result.chainChecks;
                  if (
                    cv !== null &&
                    cv.open &&
                    cv.inputValue === "other" &&
                    cv.ariaInvalid === "false" &&
                    cv.role === "status" &&
                    cv.saveDisabled === false &&
                    cv.ruleText.length > 0 &&
                    checks !== null &&
                    Object.values(checks).every(Boolean)
                  ) {
                    summary.chainValidationPassCells += 1;
                  } else {
                    failures.push(
                      `${label}: chain validation mismatch ${JSON.stringify({ cv, checks })}`,
                    );
                  }
                }

                summary.minTokenContrast = Math.min(summary.minTokenContrast, result.minTokenContrast);
                summary.minRenderedTextContrast = Math.min(
                  summary.minRenderedTextContrast,
                  result.minRenderedTextContrast,
                );
                if (
                  result.minTokenContrast >= 4.5 && result.minRenderedTextContrast >= 4.5
                ) {
                  summary.contrastPassCells += 1;
                } else {
                  failures.push(
                    `${label}: contrast token=${result.minTokenContrast.toFixed(2)} rendered=${result.minRenderedTextContrast.toFixed(2)}`,
                  );
                }

                for (const unmatched of result.unmatchedRequests) {
                  failures.push(`${label}: unmatched fixture request ${unmatched}`);
                }
                for (const error of pageErrors) failures.push(`${label}: pageerror ${error}`);
              } catch (error) {
                failures.push(`${label}: threw ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          } finally {
            await page.close();
          }
        }),
      );

      console.log(`DASHBOARD_UX_V3_MATRIX_SUMMARY ${JSON.stringify(summary)}`);
      expect(summary.measuredCells).toBe(48);
      expect(summary.failures).toEqual([]);
      expect(summary.zeroDocumentOverflowCells).toBe(48);
      expect(summary.zeroAllContainerOverflowCells).toBe(48);
      expect(summary.centeredMetricCells).toBe(48);
      expect(summary.toolbarLayoutPassCells).toBe(24);
      expect(summary.mcpCardPassCells).toBe(8);
      expect(summary.chainStructurePassCells).toBe(8);
      expect(summary.chainValidationPassCells).toBe(8);
      expect(summary.contrastPassCells).toBe(48);
      expect(summary.maxDocumentOverflow).toBe(0);
      expect(summary.maxContainerOverflow).toBe(0);
      expect(summary.minTokenContrast).toBeGreaterThanOrEqual(4.5);
      expect(summary.minRenderedTextContrast).toBeGreaterThanOrEqual(4.5);
    } finally {
      if (browser !== null) await browser.close();
      await server.close();
    }
  },
  360_000,
);
