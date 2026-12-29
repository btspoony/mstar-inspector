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
  DASHBOARD_UX_SETTINGS_SCENARIO_TABLE,
  type DashboardUxSettingsMeasure,
} from "./dashboard-ux-settings-visual";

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
  "real Chromium U4 layout matrix: 88 cells with zero document/container overflow and Dawn Brass contrast",
  async () => {
    if (CHROME_EXECUTABLE === null) {
      throw new Error(
        `No local Chrome/Chromium executable found for the visual overflow matrix. Searched paths:\n${chromeCandidates().searched.join("\n")}`,
      );
    }
    const cells = DASHBOARD_UX_SETTINGS_SCENARIO_TABLE;
    expect(cells).toHaveLength(88);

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
      const pageUrl = `${localUrl}tests/spa/dashboard-ux-settings-visual.html`;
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
        contrastPassCells: 0,
        maxDocumentOverflow: 0,
        maxContainerOverflow: 0,
        minPrimaryContrast: Number.POSITIVE_INFINITY,
        minSecondaryContrast: Number.POSITIVE_INFINITY,
        totalProbes: 0,
        failures,
      };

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

            for (let index = workerIndex; index < cells.length; index += workerCount) {
              const entry = cells[index]!;
              const label = `${entry.view}|${entry.theme}|${entry.locale}|${entry.viewport}`;
              const [width, height] = entry.viewport.split("x").map(Number);
              pageErrors.length = 0;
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
                setTimeout(settle.resolve, 250);
                await settle.promise;
              });

              const measured = await page.evaluate(() => {
                const harness = window.__DASHBOARD_UX_SETTINGS_HARNESS__;
                if (!harness) throw new Error("U4 settings visual harness handle missing");
                const measure: DashboardUxSettingsMeasure = harness.measure();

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

                const surfaceCard = resolveColor("var(--surface-card)");
                const primaryContrast = contrastRatio(
                  resolveColor("var(--text-primary)"),
                  surfaceCard,
                );
                const secondaryContrast = contrastRatio(
                  resolveColor("var(--text-secondary)"),
                  surfaceCard,
                );
                return {
                  measure,
                  primaryContrast,
                  secondaryContrast,
                  unmatchedRequests: [...harness.unmatchedRequests],
                };
              });

              const { measure, primaryContrast, secondaryContrast, unmatchedRequests } = measured;
              for (const unmatched of unmatchedRequests) {
                failures.push(`${label}: unmatched fixture request ${unmatched}`);
              }
              const falsifierProblems = await page.evaluate((view) => {
                const problems: string[] = [];
                const isSettings = view.startsWith("settings-") || view === "repo-settings";
                if (isSettings) {
                  const probe = document.createElement("div");
                  probe.style.backgroundColor = "var(--surface-card)";
                  document.body.appendChild(probe);
                  const cardBg = getComputedStyle(probe).backgroundColor;
                  probe.remove();
                  const cards = Array.from(
                    document.querySelectorAll<HTMLElement>('section[data-slot="settings-card"]'),
                  );
                  if (cards.length === 0) problems.push(`${view}: no settings-card`);
                  for (const card of cards) {
                    const style = getComputedStyle(card);
                    if (style.backgroundColor !== cardBg) {
                      problems.push(`${view}: settings-card bg ${style.backgroundColor} != ${cardBg}`);
                    }
                    if (style.borderTopWidth !== "1px") {
                      problems.push(`${view}: settings-card border ${style.borderTopWidth}`);
                    }
                    if (parseFloat(style.borderRadius) <= 0) {
                      problems.push(`${view}: settings-card radius ${style.borderRadius}`);
                    }
                  }
                  if (document.querySelector('[data-slot="flow-section"]')) {
                    problems.push(`${view}: flow-section present`);
                  }
                  for (const row of Array.from(
                    document.querySelectorAll<HTMLElement>(
                      '[data-slot="settings-row"], [data-slot="repo-config-row"]',
                    ),
                  )) {
                    if (row.closest('section[data-slot="settings-card"]') === null) {
                      problems.push(`${view}: naked row`);
                    }
                  }
                  const expectedCounts: Record<string, number> = {
                    "settings-review-policy": 3,
                    "settings-mcp": 3,
                    "settings-general": 2,
                    "repo-settings": 3,
                  };
                  if (
                    expectedCounts[view] !== undefined &&
                    cards.length !== expectedCounts[view]
                  ) {
                    problems.push(
                      `${view}: expected ${expectedCounts[view]} settings-card, got ${cards.length}`,
                    );
                  }
                  if (view === "settings-members") {
                    const firstTable = document.querySelector(
                      'section[data-slot="settings-card"] table tbody',
                    );
                    const roleLefts = Array.from(firstTable?.querySelectorAll("tr") ?? []).map(
                      (tr) => tr.querySelectorAll("td")[1]?.getBoundingClientRect().left ?? NaN,
                    );
                    if (
                      roleLefts.length === 0 ||
                      roleLefts.some((left) => Math.abs(left - roleLefts[0]!) > 0.5)
                    ) {
                      problems.push(`${view}: role column misaligned ${roleLefts.join(",")}`);
                    }
                    if (
                      document.querySelector(
                        '[data-slot="settings-card-header"] [data-slot="seat-chip"]',
                      ) === null
                    ) {
                      problems.push(`${view}: seat chip not in card header`);
                    }
                    if (
                      document.querySelector(
                        '[data-slot="settings-card-header"] [data-slot="members-invite-trigger"]',
                      ) === null
                    ) {
                      problems.push(`${view}: invite not in card header`);
                    }
                  }
                }
                if (view === "bots") {
                  const headers = Array.from(document.querySelectorAll("thead th")).map((th) =>
                    (th.textContent ?? "").trim(),
                  );
                  if (headers.some((header) => /共享状态|Sharing/i.test(header))) {
                    problems.push("bots: Sharing column present");
                  }
                  const firstCellBadges = Array.from(document.querySelectorAll("tbody tr")).filter(
                    (tr) => tr.querySelector('td [data-slot="status-badge"]') !== null,
                  ).length;
                  if (firstCellBadges === 0) problems.push("bots: no inline badge in name cell");
                }
                if (view === "bot-detail") {
                  const header = document.querySelector('[data-slot="bot-detail-tab-header"]');
                  const buttons = Array.from(header?.querySelectorAll("button") ?? []).filter(
                    (button) => button.getAttribute("role") !== "tab",
                  );
                  if (buttons.length > 0) {
                    problems.push(`bot-detail: extra header buttons ${buttons.length}`);
                  }
                }
                return problems;
              }, entry.view);
              for (const problem of falsifierProblems) failures.push(`${label}: ${problem}`);
              summary.measuredCells += 1;
              summary.totalProbes += measure.containerOverflows.length;
              summary.maxDocumentOverflow = Math.max(summary.maxDocumentOverflow, measure.documentOverflow);
              summary.minPrimaryContrast = Math.min(summary.minPrimaryContrast, primaryContrast);
              summary.minSecondaryContrast = Math.min(summary.minSecondaryContrast, secondaryContrast);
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

              if (primaryContrast >= 4.5 && secondaryContrast >= 4.5) {
                summary.contrastPassCells += 1;
              } else {
                failures.push(
                  `${label}: contrast primary=${primaryContrast.toFixed(2)} secondary=${secondaryContrast.toFixed(2)} on surface-card`,
                );
              }
              for (const error of pageErrors) failures.push(`${label}: pageerror ${error}`);
            }
          } finally {
            await page.close();
          }
        }),
      );

      console.log(`DASHBOARD_UX_SETTINGS_MATRIX_SUMMARY ${JSON.stringify(summary)}`);
      expect(summary.measuredCells).toBe(88);
      expect(summary.failures).toEqual([]);
      expect(summary.zeroDocumentOverflowCells).toBe(88);
      expect(summary.zeroAllContainerOverflowCells).toBe(88);
      expect(summary.contrastPassCells).toBe(88);
      expect(summary.maxDocumentOverflow).toBe(0);
      expect(summary.maxContainerOverflow).toBe(0);
      expect(summary.minPrimaryContrast).toBeGreaterThanOrEqual(4.5);
      expect(summary.minSecondaryContrast).toBeGreaterThanOrEqual(4.5);
    } finally {
      if (browser !== null) await browser.close();
      await server.close();
    }
  },
  240_000,
);
