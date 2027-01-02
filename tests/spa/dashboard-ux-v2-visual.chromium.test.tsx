import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import puppeteer, { type Browser } from "puppeteer-core";
import {
  DASHBOARD_UX_V2_BOT_FALLBACK_TABLE,
  DASHBOARD_UX_V2_MEMBER_EMPTY_TABLE,
  DASHBOARD_UX_V2_SCENARIO_TABLE,
  DASHBOARD_UX_V2_SINGLE_REPO_TABLE,
} from "./dashboard-ux-v2-visual";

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

  // Versioned cache directories: <parent>/<version>/<platform-subdir>?/binary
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

  // Single-glob layout caches: <parent>/<entry>/<binary...>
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
  "real Chromium layout matrix: zero overflow for 40 base + 8 member + 8 single-repo + 8 bot-fallback cells",
  async () => {
    if (CHROME_EXECUTABLE === null) {
      throw new Error(
        `No local Chrome/Chromium executable found for the visual overflow matrix. Searched paths:\n${chromeCandidates().searched.join("\n")}`,
      );
    }
    expect(DASHBOARD_UX_V2_SCENARIO_TABLE).toHaveLength(40);
    expect(DASHBOARD_UX_V2_MEMBER_EMPTY_TABLE).toHaveLength(8);
    expect(DASHBOARD_UX_V2_SINGLE_REPO_TABLE).toHaveLength(8);
    expect(DASHBOARD_UX_V2_BOT_FALLBACK_TABLE).toHaveLength(8);
    const cells = [
      ...DASHBOARD_UX_V2_SCENARIO_TABLE,
      ...DASHBOARD_UX_V2_MEMBER_EMPTY_TABLE,
      ...DASHBOARD_UX_V2_SINGLE_REPO_TABLE,
      ...DASHBOARD_UX_V2_BOT_FALLBACK_TABLE,
    ];

    const executablePath = CHROME_EXECUTABLE;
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
      const pageUrl = `${localUrl}tests/spa/dashboard-ux-v2-visual.html`;
      const origin = new URL(pageUrl).origin;

      browser = await puppeteer.launch({
        executablePath,
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      const browserVersion = await browser.version();

      const failures: string[] = [];
      const summary = {
        executablePath,
        browserVersion,
        measuredCells: 0,
        zeroDocumentOverflowCells: 0,
        zeroAllContainerOverflowCells: 0,
        maxDocumentOverflow: 0,
        maxContainerOverflow: 0,
        totalProbes: 0,
        insightsCellsChecked: 0,
        insightsLowerSectionPassCells: 0,
        insightsSvgTickPassCells: 0,
        minSvgTickGapPx: Number.POSITIVE_INFINITY,
        maxSvgTickCardOvershootPx: 0,
        failures,
      };

      const workerCount = 4;
      await Promise.all(
        Array.from({ length: workerCount }, async (_, workerIndex) => {
          const page = await browser!.newPage();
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
                setTimeout(settle.resolve, 350);
                await settle.promise;
              });
              const expectedInsights =
                entry.view === "insights"
                  ? { repo: entry.repo, botFallback: entry.botFallback }
                  : null;
              const measured = await page.evaluate(async (expected) => {
                const harness = window.__DASHBOARD_UX_V2_HARNESS__;
                if (!harness) throw new Error("Dashboard UX v2 harness handle missing");
                if (expected === null) {
                  const measure = harness.measure();
                  return { measure, insights: null };
                }

                const problems: string[] = [];
                let minTickGapPx = Number.POSITIVE_INFINITY;
                let maxCardOvershootPx = 0;
                let svgOk = true;
                let totalTickCount = 0;
                let maxDocumentOverflow = 0;
                const maxOverflowBySlot = new Map<string, number>();
                let lastMeasure = harness.measure();

                const accumulate = () => {
                  const current = harness.measure();
                  lastMeasure = current;
                  maxDocumentOverflow = Math.max(maxDocumentOverflow, current.documentOverflow);
                  for (const row of current.containerOverflows) {
                    maxOverflowBySlot.set(row.slot, Math.max(maxOverflowBySlot.get(row.slot) ?? 0, row.overflow));
                  }
                  return current;
                };

                const checkTicks = () => {
                  let sectionTicks = 0;
                  for (const svg of Array.from(document.querySelectorAll("svg.recharts-surface"))) {
                    const ticks = Array.from(
                      svg.querySelectorAll(".recharts-xAxis-tick-labels text.recharts-cartesian-axis-tick-value"),
                    );
                    sectionTicks += ticks.length;
                    totalTickCount += ticks.length;
                    const cardRight = (svg.closest("section") ?? svg).getBoundingClientRect().right;
                    let prevRight: number | null = null;
                    for (const tick of ticks) {
                      const text = tick.textContent ?? "";
                      if (!/^\d{1,2}\/\d{1,2}$/.test(text)) {
                        svgOk = false;
                        problems.push(`non-M/D x tick label: "${text}"`);
                      }
                      const rect = tick.getBoundingClientRect();
                      if (prevRight !== null) {
                        const gap = rect.left - prevRight;
                        minTickGapPx = Math.min(minTickGapPx, gap);
                        if (gap <= 0) {
                          svgOk = false;
                          problems.push(`overlapping x tick labels: gap=${gap.toFixed(2)}px near "${text}"`);
                        }
                      }
                      prevRight = rect.right;
                      const overshoot = rect.right - cardRight;
                      maxCardOvershootPx = Math.max(maxCardOvershootPx, overshoot);
                      if (overshoot > 0.5) {
                        svgOk = false;
                        problems.push(`x tick exceeds card right edge by ${overshoot.toFixed(2)}px: "${text}"`);
                      }
                    }
                  }
                  return sectionTicks;
                };

                const openSection = async (key: string, selector: string) => {
                  const button = document.querySelector<HTMLButtonElement>(`[role="tab"][data-section="${key}"]`);
                  if (!button) {
                    problems.push(`missing ${key} tab`);
                    return;
                  }
                  button.click();
                  for (let i = 0; i < 80 && document.querySelector(selector) === null; i += 1) {
                    const timer = Promise.withResolvers<void>();
                    setTimeout(timer.resolve, 25);
                    await timer.promise;
                  }
                  const firstFrame = Promise.withResolvers<void>();
                  requestAnimationFrame(() => requestAnimationFrame(() => firstFrame.resolve()));
                  await firstFrame.promise;
                  const settleDelay = Promise.withResolvers<void>();
                  setTimeout(settleDelay.resolve, 50);
                  await settleDelay.promise;
                  const secondFrame = Promise.withResolvers<void>();
                  requestAnimationFrame(() => requestAnimationFrame(() => secondFrame.resolve()));
                  await secondFrame.promise;
                };

                await openSection("trends", '[data-slot="insights-kpi-strip"]');
                let m = accumulate();
                if (m.detailsCount !== 0) problems.push(`trends detailsCount=${m.detailsCount}`);
                if (m.csvButtonCount !== 2) problems.push(`trends csvButtonCount=${m.csvButtonCount}`);
                if (m.tokenKpiCount !== 0) problems.push(`trends tokenKpiCount=${m.tokenKpiCount}`);
                if (m.documentOverflow !== 0) problems.push(`trends documentOverflow=${m.documentOverflow}`);
                checkTicks();

                await openSection("quality", '[data-slot="insights-quality-hotspots"]');
                m = accumulate();
                if (m.detailsCount !== 0) problems.push(`quality detailsCount=${m.detailsCount}`);
                if (m.hotspotRepoColumnVisible !== (expected.repo === "")) {
                  problems.push(`hotspotRepoColumnVisible=${m.hotspotRepoColumnVisible} (repo="${expected.repo}")`);
                }
                if (expected.botFallback) {
                  if (!m.botFallbackBotIdVisible || m.botNameVisible) {
                    problems.push(`bot fallback marker mismatch: fallback=${m.botFallbackBotIdVisible}, name=${m.botNameVisible}`);
                  }
                } else if (!m.botNameVisible || !m.botWorkspaceVisible) {
                  problems.push("bot name/workspace not both visible");
                }
                if (m.documentOverflow !== 0) problems.push(`quality documentOverflow=${m.documentOverflow}`);

                await openSection("usage", '[data-slot="token-usage-kpis"]');
                m = accumulate();
                if (m.detailsCount !== 0) problems.push(`usage detailsCount=${m.detailsCount}`);
                if (m.tokenKpiCount !== 4) problems.push(`tokenKpiCount=${m.tokenKpiCount}`);
                if (!m.tokenKpiAboveCharts) problems.push("token KPI strip is not above token charts");
                if (m.tokenKpiTitles.length !== 4 || m.tokenKpiTitles.some((t) => !t)) {
                  problems.push(`tokenKpiTitles=${JSON.stringify(m.tokenKpiTitles)}`);
                }
                if (
                  m.csvButtonCount !== 2 ||
                  m.csvButtonSamples.length === 0 ||
                  m.csvButtonSamples.some((s) => !s.ariaLabel || !s.title)
                ) {
                  problems.push(`csvButtonSamples=${JSON.stringify(m.csvButtonSamples)}`);
                }
                if (m.documentOverflow !== 0) problems.push(`usage documentOverflow=${m.documentOverflow}`);
                if (checkTicks() === 0 || totalTickCount === 0) {
                  svgOk = false;
                  problems.push("no rendered x tick labels found");
                }

                return {
                  measure: {
                    ...lastMeasure,
                    documentOverflow: maxDocumentOverflow,
                    containerOverflows: Array.from(maxOverflowBySlot, ([slot, overflow]) => ({ slot, overflow })),
                  },
                  insights: {
                    ok: problems.length === 0,
                    problems,
                    svgOk,
                    minTickGapPx,
                    maxCardOvershootPx,
                  },
                };
              }, expectedInsights);

              const { measure, insights } = measured;
              if (entry.view === "pr-detail") {
                const prProblems = await page.evaluate(async () => {
                  const problems: string[] = [];
                  const text = document.body.textContent ?? "";
                  if (/Scoring V2/.test(text)) problems.push("Scoring V2 present");
                  const scoreEvidence = document.querySelector('[data-slot="score-evidence-strip"]');
                  if (
                    scoreEvidence !== null &&
                    !/四维评分卡|4-Dimension Scorecard|四维评分依据|评分证据|Score evidence/.test(
                      scoreEvidence.textContent ?? "",
                    )
                  ) {
                    problems.push("scorecard title missing");
                  }
                  const reviewsTab = Array.from(
                    document.querySelectorAll<HTMLElement>('[role="tab"]'),
                  ).find((tab) => /Reviews|审查/.test(tab.textContent ?? ""));
                  if (reviewsTab !== undefined) {
                    const pointer = (type: string) =>
                      new PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
                    const mouse = (type: string) =>
                      new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
                    for (const event of [
                      pointer("pointerdown"),
                      mouse("mousedown"),
                      pointer("pointerup"),
                      mouse("mouseup"),
                      mouse("click"),
                    ]) {
                      reviewsTab.dispatchEvent(event);
                    }
                  }
                  const settle = Promise.withResolvers<void>();
                  setTimeout(settle.resolve, 250);
                  await settle.promise;
                  const rows = Array.from(document.querySelectorAll("li")).filter(
                    (li) => li.querySelector('[data-slot="review-head"]') !== null,
                  );
                  if (rows.length === 0) problems.push("no review rows");
                  for (const row of rows) {
                    const paddingLeft = parseFloat(getComputedStyle(row).paddingLeft);
                    if (paddingLeft < 16) problems.push(`review li padding-left=${paddingLeft}`);
                    const counts = row.querySelector('[data-slot="review-counts"]');
                    const children = Array.from(counts?.children ?? []);
                    for (let i = 1; i < children.length; i += 1) {
                      const prev = children[i - 1]!.getBoundingClientRect();
                      const cur = children[i]!.getBoundingClientRect();
                      const gap = cur.left - prev.right;
                      if (Math.abs(gap - 8) > 1.5) problems.push(`counts gap=${gap}`);
                    }
                    const time = row.querySelector('[data-slot="review-time"]');
                    if (time && getComputedStyle(time).textAlign !== "right") {
                      problems.push(`time align=${getComputedStyle(time).textAlign}`);
                    }
                  }
                  return problems;
                });
                for (const problem of prProblems) failures.push(`${label}: ${problem}`);
              }
              summary.measuredCells += 1;
              summary.totalProbes += measure.containerOverflows.length;
              summary.maxDocumentOverflow = Math.max(summary.maxDocumentOverflow, measure.documentOverflow);
              if (measure.documentOverflow === 0) summary.zeroDocumentOverflowCells += 1;
              else failures.push(`${label}: documentOverflow=${measure.documentOverflow}`);

              let cellContainersZero = measure.containerOverflows.length > 0;
              for (const row of measure.containerOverflows) {
                summary.maxContainerOverflow = Math.max(summary.maxContainerOverflow, row.overflow);
                if (row.overflow !== 0 || typeof row.slot !== "string" || row.slot.length === 0) {
                  cellContainersZero = false;
                  failures.push(`${label}: container ${row.slot} overflow=${row.overflow}`);
                }
              }
              if (cellContainersZero) summary.zeroAllContainerOverflowCells += 1;

              if (insights !== null) {
                summary.insightsCellsChecked += 1;
                if (Number.isFinite(insights.minTickGapPx)) {
                  summary.minSvgTickGapPx = Math.min(summary.minSvgTickGapPx, insights.minTickGapPx);
                }
                summary.maxSvgTickCardOvershootPx = Math.max(
                  summary.maxSvgTickCardOvershootPx,
                  insights.maxCardOvershootPx,
                );
                if (insights.svgOk) summary.insightsSvgTickPassCells += 1;
                if (insights.ok) summary.insightsLowerSectionPassCells += 1;
                for (const problem of insights.problems) failures.push(`${label}: ${problem}`);
              }
            }
          } finally {
            await page.close();
          }
        }),
      );

      console.log(`CHROMIUM_MATRIX_SUMMARY ${JSON.stringify(summary)}`);
      expect(summary.measuredCells).toBe(64);
      expect(summary.failures).toEqual([]);
      expect(summary.zeroDocumentOverflowCells).toBe(64);
      expect(summary.zeroAllContainerOverflowCells).toBe(64);
      expect(summary.maxDocumentOverflow).toBe(0);
      expect(summary.maxContainerOverflow).toBe(0);
      expect(summary.insightsCellsChecked).toBe(24);
      expect(summary.insightsLowerSectionPassCells).toBe(24);
      expect(summary.insightsSvgTickPassCells).toBe(24);
      expect(summary.minSvgTickGapPx).toBeGreaterThan(0);
      expect(summary.maxSvgTickCardOvershootPx).toBe(0);
    } finally {
      if (browser !== null) await browser.close();
      await server.close();
    }
  },
  240_000,
);
