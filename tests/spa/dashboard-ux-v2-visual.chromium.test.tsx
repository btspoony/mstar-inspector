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
  DASHBOARD_UX_V2_MEMBER_EMPTY_TABLE,
  DASHBOARD_UX_V2_SCENARIO_TABLE,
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
      ],
    },
    {
      parents: [path.join(home, ".cache", "puppeteer", "chrome")],
      suffixes: [
        ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
        ["chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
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
  ];
  for (const cache of flatCaches) {
    if (!existsSync(cache.parent)) continue;
    for (const entry of readdirSync(cache.parent)) {
      if (entry.startsWith(cache.prefix)) check(path.join(cache.parent, entry, ...cache.suffix));
    }
  }

  return { found: [...new Set(found)], searched };
}

function pickChromeExecutable(): string {
  const { found, searched } = chromeCandidates();
  if (found.length === 0) {
    throw new Error(
      `No local Chrome/Chromium executable found for the visual overflow matrix. Searched paths:\n${searched.join("\n")}`,
    );
  }
  return found.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]!;
}

test(
  "real Chromium layout matrix: documentOverflow === 0 and every containerOverflow === 0 for all 40 base + 8 member cells",
  async () => {
    expect(DASHBOARD_UX_V2_SCENARIO_TABLE).toHaveLength(40);
    expect(DASHBOARD_UX_V2_MEMBER_EMPTY_TABLE).toHaveLength(8);
    const cells = [...DASHBOARD_UX_V2_SCENARIO_TABLE, ...DASHBOARD_UX_V2_MEMBER_EMPTY_TABLE];

    const executablePath = pickChromeExecutable();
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
              const measure = await page.evaluate(() => {
                const harness = window.__DASHBOARD_UX_V2_HARNESS__;
                if (!harness) throw new Error("Dashboard UX v2 harness handle missing");
                return harness.measure();
              });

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
            }
          } finally {
            await page.close();
          }
        }),
      );

      console.log(`CHROMIUM_MATRIX_SUMMARY ${JSON.stringify(summary)}`);
      expect(summary.measuredCells).toBe(48);
      expect(summary.failures).toEqual([]);
      expect(summary.zeroDocumentOverflowCells).toBe(48);
      expect(summary.zeroAllContainerOverflowCells).toBe(48);
      expect(summary.maxDocumentOverflow).toBe(0);
      expect(summary.maxContainerOverflow).toBe(0);
    } finally {
      if (browser !== null) await browser.close();
      await server.close();
    }
  },
  180_000,
);
