import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import puppeteer, { type Browser } from "puppeteer-core";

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

export const LAUNCH_V1_MATRIX_GROUPS = [
  { name: "pr-queue", query: { view: "pr-queue" } },
  { name: "pr-detail-score-94", query: { view: "pr-detail", drawer: "0", score: "94" } },
  { name: "pr-detail-score-54", query: { view: "pr-detail", drawer: "0", score: "54" } },
  { name: "pr-detail-no-score", query: { view: "pr-detail", drawer: "0" } },
  { name: "pr-detail-rerun", query: { view: "pr-detail", drawer: "0", score: "94", rerun: "1" } },
  { name: "insights-trends", query: { view: "insights", section: "trends" } },
  { name: "insights-quality", query: { view: "insights", section: "quality" } },
  { name: "insights-usage", query: { view: "insights", section: "usage" } },
  { name: "command-palette", query: { view: "pr-queue", palette: "1" } },
] as const;

const expandMatrixCells = (groups: ReadonlyArray<{ name: string; query: Record<string, string> }>) =>
  groups.flatMap((group) =>
    (["dark", "light"] as const).flatMap((theme) =>
      (["en", "zh_CN"] as const).flatMap((locale) =>
        (["1440x900", "375x812"] as const).map((viewport) => {
          const params = new URLSearchParams({
            theme,
            locale,
            viewport,
            ...group.query,
          });
          return {
            group: group.name,
            theme,
            locale,
            viewport,
            label: `${group.name}|${viewport}|${theme}|${locale}`,
            search: `?${params.toString()}`,
          };
        }),
      ),
    ),
  );

export const LAUNCH_V1_MATRIX_CELLS = expandMatrixCells(LAUNCH_V1_MATRIX_GROUPS);

// Synthetic route-fulfill scenario (score=72 injects latest_review.score + confidence/dimensions in the harness fetch mock).
export const LAUNCH_V1_SCORED_SCENARIO_CELLS = expandMatrixCells([
  { name: "pr-detail-scored", query: { view: "pr-detail", drawer: "0", score: "72", rerun: "1" } },
]);

const CHROME_EXECUTABLE = pickChromeExecutable();

test("launch v1 matrix table covers 9 scenario variants x 2 viewports x 2 themes x 2 locales = 72 unique cells", () => {
  expect(LAUNCH_V1_MATRIX_CELLS).toHaveLength(72);
  expect(new Set(LAUNCH_V1_MATRIX_CELLS.map((cell) => cell.label)).size).toBe(72);
  for (const name of [
    "pr-queue",
    "pr-detail-score-94",
    "pr-detail-score-54",
    "pr-detail-no-score",
    "pr-detail-rerun",
    "insights-trends",
    "insights-quality",
    "insights-usage",
    "command-palette",
  ]) {
    expect(LAUNCH_V1_MATRIX_CELLS.filter((cell) => cell.group === name)).toHaveLength(8);
  }
  expect(LAUNCH_V1_SCORED_SCENARIO_CELLS).toHaveLength(8);
  for (const cell of LAUNCH_V1_SCORED_SCENARIO_CELLS) {
    expect(cell.group).toBe("pr-detail-scored");
    expect(new URLSearchParams(cell.search).get("rerun")).toBe("1");
    expect(new URLSearchParams(cell.search).get("score")).toBe("72");
  }
});

test.skipIf(CHROME_EXECUTABLE === null && !process.env.CI)(
  "real Chromium Launch V1 visual matrix: 72 cells with zero horizontal overflow and intact hero/rerun/palette states",
  async () => {
    if (CHROME_EXECUTABLE === null) {
      throw new Error(
        `No local Chrome/Chromium executable found. Searched:\n${chromeCandidates().searched.join("\n")}`,
      );
    }
    const screenshotDir = process.env.LAUNCH_V1_SCREENSHOT_DIR ?? null;
    if (screenshotDir !== null) mkdirSync(screenshotDir, { recursive: true });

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
        executablePath: CHROME_EXECUTABLE,
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      const browserVersion = await browser.version();
      const failures: string[] = [];
      let measuredCells = 0;
      let maxDocumentOverflow = 0;
      let maxContainerOverflow = 0;
      let maxScrollContainerOverflow = 0;
      let screenshotsWritten = 0;

      const allCells = [...LAUNCH_V1_MATRIX_CELLS, ...LAUNCH_V1_SCORED_SCENARIO_CELLS];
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

            for (let index = workerIndex; index < allCells.length; index += workerCount) {
              const cell = allCells[index]!;
              const [width, height] = cell.viewport.split("x").map(Number);
              await page.setViewport({ width: width!, height: height!, deviceScaleFactor: 1 });
              await page.goto(`${pageUrl}${cell.search}`, {
                waitUntil: "domcontentloaded",
                timeout: 30_000,
              });
              try {
                await page.waitForFunction(
                  () => document.documentElement.dataset.harnessReady === "true",
                  { timeout: 30_000, polling: 50 },
                );
              } catch (error) {
                failures.push(`${cell.label}: harness not ready (${String(error)})`);
                continue;
              }
              await page.evaluate(async () => {
                await document.fonts.ready;
                const raf = Promise.withResolvers<void>();
                requestAnimationFrame(() => requestAnimationFrame(() => raf.resolve()));
                await raf.promise;
                const settle = Promise.withResolvers<void>();
                setTimeout(settle.resolve, 450);
                await settle.promise;
              });

              if (cell.group.startsWith("insights-")) {
                const section = cell.group.slice("insights-".length);
                await page
                  .waitForFunction(
                    (sec) => {
                      const el = document.querySelector(`[role="tab"][data-section="${sec}"]`);
                      if (!el) return false;
                      return parseFloat(getComputedStyle(el, "::after").opacity) === 1;
                    },
                    { timeout: 5_000 },
                    section,
                  )
                  .catch(() => {});
              }
              const check = await page.evaluate((expected) => {
                const problems: string[] = [];
                const doc = document;
                const root = doc.documentElement;
                const documentOverflow = Math.max(0, root.scrollWidth - root.clientWidth);
                if (documentOverflow !== 0) problems.push(`documentOverflow=${documentOverflow}`);

                const probes = Array.from(
                  doc.querySelectorAll(
                    'header, [data-overflow-probe], [data-slot="score-gate-bar"], [data-slot="verdict-summary"], [data-slot="rerun-confirmation-banner"]',
                  ),
                );
                let maxContainerOverflow = 0;
                for (const el of probes) {
                  const overflow = Math.max(0, el.scrollWidth - el.clientWidth);
                  maxContainerOverflow = Math.max(maxContainerOverflow, overflow);
                  if (overflow !== 0) {
                    const tag = el.getAttribute("data-slot") ?? el.getAttribute("data-overflow-probe") ?? el.tagName;
                    problems.push(`container ${tag} overflow=${overflow}`);
                  }
                }

                const content = doc.getElementById("content");
                const scrollEl: HTMLElement = content?.parentElement ?? doc.getElementById("main") ?? root;
                const scrollContainerOverflow = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
                if (scrollContainerOverflow !== 0) {
                  problems.push(`shell scrollContainer horizontal overflow=${scrollContainerOverflow}`);
                }

                if (root.dataset.theme !== expected.theme) {
                  problems.push(`theme=${root.dataset.theme} expected=${expected.theme}`);
                }
                const expectedLang = expected.locale === "zh_CN" ? "zh-CN" : "en";
                if (root.lang !== expectedLang) problems.push(`lang=${root.lang} expected=${expectedLang}`);

                const group = expected.group;
                if (expected.viewport === "375x812") {
                  const workspaceName = doc.querySelector('[data-slot="workspace-switcher-name"]');
                  const nameRect = workspaceName?.getBoundingClientRect();
                  const nameText = workspaceName?.textContent?.trim() ?? "";
                  if (
                    !workspaceName ||
                    nameText === "" ||
                    nameRect === undefined ||
                    nameRect.width < 80 ||
                    nameRect.width > window.innerWidth * 0.6 ||
                    nameRect.height <= 0
                  ) {
                    problems.push(
                      `375px workspace name illegible: text=${nameText} w=${nameRect?.width} h=${nameRect?.height}`,
                    );
                  } else if (workspaceName.scrollWidth > workspaceName.clientWidth + 1) {
                    problems.push(
                      `375px workspace name truncated: sw=${workspaceName.scrollWidth} cw=${workspaceName.clientWidth} text=${nameText}`,
                    );
                  }
                  if (!expected.group.startsWith("pr-detail")) {
                    const crumbNav = doc.querySelector('[data-slot="topbar-breadcrumb"]');
                    if (crumbNav !== null && crumbNav.getBoundingClientRect().width !== 0) {
                      problems.push(`375px non-PR breadcrumb should be hidden, width=${crumbNav.getBoundingClientRect().width}`);
                    }
                  }
                }
                if (group.startsWith("pr-detail")) {
                  const locations = Array.from(doc.querySelectorAll<HTMLElement>('[data-slot="finding-location"]'));
                  const longLocation = locations.find(
                    (el) => el.textContent?.trim() === "src/server/routes/webhook.test.ts:64",
                  );
                  if (!longLocation) {
                    problems.push(`long finding-location badge missing: count=${locations.length}`);
                  } else {
                    if (longLocation.scrollWidth > longLocation.clientWidth) {
                      problems.push(
                        `finding-location truncated: sw=${longLocation.scrollWidth} cw=${longLocation.clientWidth} text=${longLocation.textContent}`,
                      );
                    }
                    const locationStyle = getComputedStyle(longLocation);
                    if (
                      locationStyle.textOverflow === "ellipsis" ||
                      locationStyle.overflowX === "hidden" ||
                      locationStyle.whiteSpace === "nowrap"
                    ) {
                      problems.push(
                        `finding-location ellipsis/nowrap style: textOverflow=${locationStyle.textOverflow} overflowX=${locationStyle.overflowX} whiteSpace=${locationStyle.whiteSpace}`,
                      );
                    }
                  }
                  for (const card of Array.from(doc.querySelectorAll<HTMLElement>('[data-slot="finding"]'))) {
                    const titleEl = card.querySelector<HTMLElement>('[data-slot="finding-title"]');
                    const badge = card.querySelector<HTMLElement>('[data-slot="finding-location"]');
                    if (!titleEl) {
                      problems.push("finding-title missing in finding card");
                      continue;
                    }
                    const titleText = titleEl.textContent?.trim() ?? "";
                    const titleRect = titleEl.getBoundingClientRect();
                    const titleStyle = getComputedStyle(titleEl);
                    if (
                      titleText === "" ||
                      titleRect.width === 0 ||
                      titleRect.height === 0 ||
                      titleEl.scrollWidth > titleEl.clientWidth ||
                      titleEl.scrollHeight > titleEl.clientHeight + 1 ||
                      titleStyle.textOverflow === "ellipsis" ||
                      titleStyle.overflowX === "hidden" ||
                      titleStyle.overflowY === "hidden"
                    ) {
                      problems.push(
                        `finding title clipped/truncated: text=${titleText} sw=${titleEl.scrollWidth} cw=${titleEl.clientWidth} sh=${titleEl.scrollHeight} ch=${titleEl.clientHeight} overflow=${titleStyle.overflowX}/${titleStyle.overflowY} textOverflow=${titleStyle.textOverflow}`,
                      );
                    }
                    if (badge) {
                      const badgeRect = badge.getBoundingClientRect();
                      if (
                        titleRect.left < badgeRect.right &&
                        titleRect.right > badgeRect.left &&
                        titleRect.top < badgeRect.bottom &&
                        titleRect.bottom > badgeRect.top
                      ) {
                        problems.push(
                          `finding title and badge rects intersect: title=${titleRect.left},${titleRect.top}..${titleRect.right},${titleRect.bottom} badge=${badgeRect.left},${badgeRect.top}..${badgeRect.right},${badgeRect.bottom} text=${titleText}`,
                        );
                      }
                      const badgeLine = badge.textContent?.match(/:\d+/)?.[0] ?? null;
                      const badgeStyle = getComputedStyle(badge);
                      let lineVisible = badgeLine !== null && badge.textContent?.includes(badgeLine) === true;
                      const lastText = badge.lastChild;
                      if (lineVisible && lastText && lastText.nodeType === Node.TEXT_NODE && lastText.textContent) {
                        const range = doc.createRange();
                        range.setStart(lastText, lastText.textContent.length - 1);
                        range.setEnd(lastText, lastText.textContent.length);
                        const endRect = range.getBoundingClientRect();
                        lineVisible =
                          endRect.width > 0 &&
                          endRect.left >= badgeRect.left - 1 &&
                          endRect.right <= badgeRect.right + 1 &&
                          endRect.bottom <= badgeRect.bottom + 1;
                      } else {
                        lineVisible = false;
                      }
                      if (
                        !lineVisible ||
                        badge.scrollWidth > badge.clientWidth ||
                        badgeStyle.textOverflow === "ellipsis" ||
                        badgeStyle.overflowX === "hidden" ||
                        badgeStyle.whiteSpace === "nowrap"
                      ) {
                        problems.push(
                          `finding badge :line not fully visible: text=${badge.textContent} sw=${badge.scrollWidth} cw=${badge.clientWidth} whiteSpace=${badgeStyle.whiteSpace}`,
                        );
                      }
                    }
                  }
                  const current = doc.querySelector('[data-slot="topbar-breadcrumb"] [aria-current="page"]');
                  if (expected.viewport === "375x812") {
                    if (!current || current.textContent?.trim() !== "#418") {
                      problems.push(`375px PR detail current breadcrumb missing #418: ${current?.textContent}`);
                    } else {
                      const rect = current.getBoundingClientRect();
                      const navRect = current.closest("nav")!.getBoundingClientRect();
                      if (
                        current.scrollWidth > current.clientWidth ||
                        rect.width < 15 ||
                        rect.left < navRect.left - 0.5 ||
                        rect.right > navRect.right + 0.5
                      ) {
                        problems.push(
                          `375px #418 truncated: cw=${current.clientWidth} sw=${current.scrollWidth} w=${rect.width} rect=${rect.left}..${rect.right} nav=${navRect.left}..${navRect.right}`,
                        );
                      }
                    }
                  }
                }
                if (group === "pr-detail-score-94" || group === "pr-detail-score-54") {
                  const expectedScore = group === "pr-detail-score-94" ? "94" : "54";
                  const bar = doc.querySelector('[data-slot="score-gate-bar"]');
                  const value = doc.querySelector('[data-slot="score-gate-value"]')?.textContent?.trim();
                  const track = doc.querySelector('[data-slot="score-gate-track"]');
                  if (!bar || value !== expectedScore || track?.getAttribute("aria-valuenow") !== expectedScore) {
                    problems.push(`score gate mismatch: value=${value}`);
                  }
                  if (doc.querySelector('[data-slot="fix-prompt-drawer"]') !== null) {
                    problems.push("unexpected fix prompt drawer open");
                  }
                } else if (group === "pr-detail-no-score") {
                  if (doc.querySelector('[data-slot="verdict-summary"]') === null) {
                    problems.push("missing verdict-summary strip");
                  }
                  if (doc.querySelector('[data-slot="score-gate-bar"]') !== null) {
                    problems.push("unexpected score-gate-bar on scoreless detail");
                  }
                } else if (group === "pr-detail-rerun" || group === "pr-detail-scored") {
                  const banner = doc.querySelector('[data-slot="rerun-confirmation-banner"]');
                  const rect = banner?.getBoundingClientRect();
                  if (!banner || rect === undefined || rect.height === 0 || rect.width === 0) {
                    problems.push("rerun-confirmation-banner missing or hidden");
                  }
                  if (new URLSearchParams(window.location.search).get("rerun") !== "1") {
                    problems.push("window.location lost ?rerun=1");
                  }
                  const scoreBar = doc.querySelector('[data-slot="score-gate-bar"]');
                  const scoreValue = doc.querySelector('[data-slot="score-gate-value"]')?.textContent?.trim();
                  const expectedScore = group === "pr-detail-scored" ? "72" : "94";
                  if (scoreBar === null || scoreValue !== expectedScore) {
                    problems.push(`ScoreGateBar missing or wrong score alongside rerun banner: ${scoreValue}`);
                  }
                } else if (group.startsWith("insights-")) {
                  const section = group.slice("insights-".length);
                  const active = doc.querySelector(`[role="tab"][data-section="${section}"]`);
                  if (active?.getAttribute("aria-selected") !== "true") {
                    problems.push(`insights tab ${section} not selected`);
                  }
                  if (active) {
                    const after = getComputedStyle(active, "::after");
                    const underlineW = parseFloat(after.width);
                    const underlineH = parseFloat(after.height);
                    if (!(underlineW > 0) || !(underlineH >= 2) || parseFloat(after.opacity) !== 1) {
                      problems.push(
                        `insights active underline invisible: w=${after.width} h=${after.height} opacity=${after.opacity} bottom=${after.bottom}`,
                      );
                    }
                  }
                  if (section !== "quality") {
                    const hLines = Array.from(doc.querySelectorAll(".recharts-cartesian-grid-horizontal line"));
                    if (hLines.length === 0) problems.push("missing horizontal chart grid lines");
                    const expectedStroke = expected.theme === "dark" ? "rgb(31, 48, 70)" : "rgb(221, 214, 199)";
                    const expectedToken = expected.theme === "dark" ? "#1f3046" : "#ddd6c7";
                    const tokenHex = getComputedStyle(root).getPropertyValue("--border-subtle").trim().toLowerCase();
                    if (tokenHex !== expectedToken) {
                      problems.push(`--border-subtle=${tokenHex} expected=${expectedToken}`);
                    }
                    for (const line of hLines) {
                      const cs = getComputedStyle(line);
                      if (cs.stroke !== expectedStroke) {
                        problems.push(`grid computed stroke=${cs.stroke} expected=${expectedStroke}`);
                        break;
                      }
                      if (!cs.strokeDasharray.includes("3")) {
                        problems.push(`grid dasharray=${cs.strokeDasharray}`);
                        break;
                      }
                    }
                  }
                  if (expected.locale === "zh_CN" && section === "trends") {
                    const verdictP = Array.from(doc.querySelectorAll("p")).find((p) =>
                      (p.textContent ?? "").startsWith("结论："),
                    );
                    const lineText = verdictP?.textContent ?? "";
                    if (
                      verdictP === undefined ||
                      !lineText.includes("可合并") ||
                      !lineText.includes("需修复") ||
                      /ship it|needs fixes|blocked|incomplete/i.test(lineText)
                    ) {
                      problems.push(`zh trends verdict line not localized: ${lineText}`);
                    }
                  }
                  if (expected.locale === "zh_CN" && section === "quality") {
                    const catText = doc.querySelector('[data-slot="insights-quality-categories"]')?.textContent ?? "";
                    for (const label of ["可靠性", "代码风格", "测试"]) {
                      if (!catText.includes(label)) problems.push(`zh top category missing label ${label}`);
                    }
                    if (/\b(reliability|style|testing)\b/i.test(catText)) {
                      problems.push(`zh top category leaked raw slug: ${catText}`);
                    }
                  }
                } else if (group === "command-palette") {
                  const dialog = doc.querySelector('[data-slot="command-palette-dialog"]');
                  const rect = dialog?.getBoundingClientRect();
                  if (!dialog || rect === undefined || rect.width === 0) {
                    problems.push("command-palette-dialog missing or zero-size");
                  } else if (rect.left < 15.5 || rect.right > window.innerWidth - 15.5) {
                    problems.push(
                      `palette missing viewport gutter: left=${rect.left.toFixed(1)} right=${rect.right.toFixed(1)} innerWidth=${window.innerWidth}`,
                    );
                  }
                  if (doc.querySelectorAll('[data-slot="command-palette-option"]').length === 0) {
                    problems.push("command palette has zero options");
                  }
                }

                if (group.startsWith("pr-detail") && expected.locale === "zh_CN") {
                  const band = doc.querySelector('[data-slot="metric-band"]');
                  const bandText = band?.textContent ?? "";
                  const firstValue = doc.querySelector('[data-slot="metric-value"]')?.textContent?.trim() ?? "";
                  if (!firstValue.includes("需修复") || /needs fixes|ship it|must-fix/i.test(bandText)) {
                    problems.push(`zh PR metric band not localized: ${bandText}`);
                  }
                }

                return { problems, documentOverflow, maxContainerOverflow, scrollContainerOverflow };
              }, { group: cell.group, theme: cell.theme, locale: cell.locale, viewport: cell.viewport });

              measuredCells += 1;
              maxDocumentOverflow = Math.max(maxDocumentOverflow, check.documentOverflow);
              maxContainerOverflow = Math.max(maxContainerOverflow, check.maxContainerOverflow);
              maxScrollContainerOverflow = Math.max(maxScrollContainerOverflow, check.scrollContainerOverflow);
              for (const problem of check.problems) failures.push(`${cell.label}: ${problem}`);

              if (screenshotDir !== null) {
                const file = path.join(
                  screenshotDir,
                  `${cell.group}__${cell.viewport}__${cell.theme}__${cell.locale}.png`,
                );
                await page.screenshot({ path: file, fullPage: false });
                screenshotsWritten += 1;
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

      const summary = {
        executablePath: CHROME_EXECUTABLE,
        browserVersion,
        measuredCells,
        maxDocumentOverflow,
        maxContainerOverflow,
        maxScrollContainerOverflow,
        screenshotsWritten,
        failures,
      };
      console.log(`LAUNCH_V1_CHROMIUM_MATRIX_SUMMARY ${JSON.stringify(summary)}`);
      expect(measuredCells).toBe(allCells.length);
      expect(measuredCells).toBe(80);
      expect(failures).toEqual([]);
      expect(maxDocumentOverflow).toBe(0);
      expect(maxContainerOverflow).toBe(0);
      expect(maxScrollContainerOverflow).toBe(0);
      if (screenshotDir !== null) expect(screenshotsWritten).toBe(80);
    } finally {
      if (browser !== null) await browser.close();
      await server.close();
    }
  },
  360_000,
);
