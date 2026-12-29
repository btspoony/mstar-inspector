import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import puppeteer, { type Browser } from "puppeteer-core";
import { t, type Locale } from "../../src/i18n";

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

export const LAUNCH_V2_SCENARIOS = [
  "login",
  "home",
  "pr-queue-empty",
  "settings-plan-usage",
  "settings-billing",
  "settings-policy",
  "settings-mcp",
  "settings-members",
  "settings-general",
  "bot-detail",
  "bot-chains",
  "apps",
  "insights-quality-calibration",
] as const;

export type LaunchV2ScenarioName = (typeof LAUNCH_V2_SCENARIOS)[number];

const expandMatrixCells = (scenarios: readonly LaunchV2ScenarioName[]) =>
  scenarios.flatMap((view) =>
    (["dark", "light"] as const).flatMap((theme) =>
      (["en", "zh_CN"] as const).flatMap((locale) =>
        (["1440x900", "375x812"] as const).map((viewport) => {
          const params = new URLSearchParams({ view, theme, locale, viewport });
          return {
            group: view,
            theme,
            locale,
            viewport,
            label: `${view}|${viewport}|${theme}|${locale}`,
            search: `?${params.toString()}`,
          };
        }),
      ),
    ),
  );

export const LAUNCH_V2_MATRIX_CELLS = expandMatrixCells(LAUNCH_V2_SCENARIOS);

const CHROME_EXECUTABLE = pickChromeExecutable();

function expectedCopyFor(group: LaunchV2ScenarioName, locale: Locale) {
  const rLogin =
    locale === "zh_CN"
      ? {
          title: "量化并守护每次交付",
          subtitle: "使用自选模型，全自动审查并把关每一次 Pull Request。",
          primary: group === "login" ? "使用 GitHub 登录" : "进入控制台",
          trust: "只读隔离沙箱 · 自动跨轮复验 · 自选模型",
          footer: "使用 GitHub 账号创建工作区或加入团队。",
        }
      : {
          title: "Score and Secure your delivery",
          subtitle: "Autonomously reviews and secures every pull request with your own models.",
          primary: group === "login" ? "Sign in with GitHub" : "Enter Dashboard",
          trust: "Read-only sandbox · Cross-round re-check · Your own models",
          footer: "Sign in with GitHub to create a workspace or join a team.",
        };

  const settingsTabByView: Partial<Record<LaunchV2ScenarioName, Parameters<typeof t>[1]>> = {
    "settings-plan-usage": "workspace.tabPlanUsage",
    "settings-billing": "workspace.tabBilling",
    "settings-policy": "workspace.tabReviewPolicy",
    "settings-mcp": "workspace.tabMcp",
    "settings-members": "workspace.tabMembers",
    "settings-general": "workspace.tabConfiguration",
  };
  const settingsKey = settingsTabByView[group];

  return {
    lang: locale === "zh_CN" ? "zh-CN" : "en",
    rLogin,
    activeTabLabel: settingsKey
      ? t(locale, settingsKey)
      : group === "bot-detail"
        ? t(locale, "botDetail.tab.overview")
        : group === "bot-chains"
          ? t(locale, "botDetail.tab.config")
          : "",
    runtimeForbidden: [
      t(locale, "settings.runtimeHarness"),
      t(locale, "settings.runtimeHarnessValue", { id: "omp" }),
      t(locale, "bots.capabilitySandbox", { id: "omp" }),
      "Sandbox Runtime",
    ],
    groupReview: t(locale, "nav.groupReview"),
    groupConfigure: t(locale, "nav.groupConfigure"),
    emptyQueueTitle: t(locale, "pullRequests.emptyTitle"),
    zeroRepoCta: t(locale, "pullRequests.zeroRepoCta"),
    goToConfig: t(locale, "botDetail.goToConfig"),
    addChain: t(locale, "settings.addChain"),
    closeNewChain: t(locale, "settings.closeNewChain"),
    removeChainItem: t(locale, "settings.remove"),
    modelChainsTitle: t(locale, "settings.modelChains"),
    availableTitle: t(locale, "apps.availableTitle"),
    createdTitle: t(locale, "apps.createdTitle"),
    cardOwnerText: t(locale, "apps.cardOwner", { workspace: "Atelier Synth Workspace" }),
    planUsageTab: t(locale, "workspace.tabPlanUsage"),
    billingTab: t(locale, "workspace.tabBilling"),
  };
}

test("launch v2 matrix table covers 13 scenarios x 2 viewports x 2 themes x 2 locales = 104 unique cells", () => {
  expect(LAUNCH_V2_MATRIX_CELLS).toHaveLength(104);
  expect(new Set(LAUNCH_V2_MATRIX_CELLS.map((cell) => cell.label)).size).toBe(104);
  expect(new Set(LAUNCH_V2_MATRIX_CELLS.map((cell) => cell.search)).size).toBe(104);
  for (const name of LAUNCH_V2_SCENARIOS) {
    expect(LAUNCH_V2_MATRIX_CELLS.filter((cell) => cell.group === name)).toHaveLength(8);
  }
});

test.skipIf(CHROME_EXECUTABLE === null && !process.env.CI)(
  "real Chromium launch v2 visual matrix: 104 cells with zero horizontal overflow, R-LOGIN voice, localization and hidden runtime",
  async () => {
    if (CHROME_EXECUTABLE === null) {
      throw new Error(
        `No local Chrome/Chromium executable found. Searched:\n${chromeCandidates().searched.join("\n")}`,
      );
    }
    const screenshotDir = process.env.LAUNCH_V2_SCREENSHOT_DIR ?? null;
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
      const pageUrl = `${localUrl}tests/spa/dashboard-launch-v2-visual.html`;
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
      let minPrimaryContrast = Number.POSITIVE_INFINITY;
      let minSecondaryContrast = Number.POSITIVE_INFINITY;
      let minStepNumberContrast = Number.POSITIVE_INFINITY;
      let sheenCellsVerified = 0;
      let screenshotsWritten = 0;

      const allCells = LAUNCH_V2_MATRIX_CELLS;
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

            for (let index = workerIndex; index < allCells.length; index += workerCount) {
              const cell = allCells[index]!;
              const [width, height] = cell.viewport.split("x").map(Number);
              pageErrors.length = 0;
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
                const debugText = await page.evaluate(
                  () => document.body.innerText.slice(0, 600),
                );
                failures.push(
                  `${cell.label}: harness not ready (${String(error)}); body=${debugText}`,
                );
                continue;
              }
              await page.evaluate(async () => {
                await document.fonts.ready;
                const raf = Promise.withResolvers<void>();
                requestAnimationFrame(() => requestAnimationFrame(() => raf.resolve()));
                await raf.promise;
                const settle = Promise.withResolvers<void>();
                setTimeout(settle.resolve, 350);
                await settle.promise;
              });

              const expected = {
                group: cell.group,
                theme: cell.theme,
                locale: cell.locale,
                viewport: cell.viewport,
                ...expectedCopyFor(cell.group, cell.locale as Locale),
              };

              const check = await page.evaluate(async (exp) => {
                const problems: string[] = [];
                const doc = document;
                const root = doc.documentElement;
                const pause = (ms: number) => {
                  const timer = Promise.withResolvers<void>();
                  setTimeout(timer.resolve, ms);
                  return timer.promise;
                };
                const visibleText = doc.body.innerText ?? "";

                const readOverflow = () => {
                  const documentOverflow = Math.max(0, root.scrollWidth - root.clientWidth);
                  const probes = Array.from(
                    doc.querySelectorAll<HTMLElement>("header, [data-overflow-probe]"),
                  );
                  let maxContainerOverflow = 0;
                  const containerProblems: string[] = [];
                  for (const el of probes) {
                    const overflow = Math.max(0, el.scrollWidth - el.clientWidth);
                    maxContainerOverflow = Math.max(maxContainerOverflow, overflow);
                    if (overflow !== 0) {
                      const slot =
                        el.getAttribute("data-overflow-probe") ||
                        el.getAttribute("data-slot") ||
                        el.tagName;
                      containerProblems.push(`container ${slot} overflow=${overflow}`);
                    }
                  }
                  const content = doc.getElementById("content");
                  const scrollEl: HTMLElement = content?.parentElement ?? doc.getElementById("main") ?? root;
                  const scrollContainerOverflow = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
                  return { documentOverflow, maxContainerOverflow, scrollContainerOverflow, containerProblems };
                };

                if (root.dataset.theme !== exp.theme) {
                  problems.push(`theme=${root.dataset.theme} expected=${exp.theme}`);
                }
                if (root.lang !== exp.lang) problems.push(`lang=${root.lang} expected=${exp.lang}`);

                // Hidden runtime invariant on every user-facing surface.
                const lowerBody = visibleText.toLowerCase();
                for (const forbidden of exp.runtimeForbidden) {
                  if (visibleText.includes(forbidden)) {
                    problems.push(`visible runtime copy leaked: ${forbidden}`);
                  }
                }
                if (lowerBody.includes("runtime harness")) {
                  problems.push("visible 'runtime harness' copy leaked (case-insensitive)");
                }

                // Theme surface contrast sanity on surface-card.
                const resolveColor = (cssValue: string): [number, number, number] => {
                  const probe = doc.createElement("div");
                  probe.style.color = cssValue;
                  doc.body.appendChild(probe);
                  const computed = getComputedStyle(probe).color;
                  probe.remove();
                  const canvas = doc.createElement("canvas");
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
                const primaryContrast = contrastRatio(resolveColor("var(--text-primary)"), surfaceCard);
                const secondaryContrast = contrastRatio(resolveColor("var(--text-secondary)"), surfaceCard);
                if (primaryContrast < 4.5 || secondaryContrast < 4.5) {
                  problems.push(
                    `contrast on surface-card primary=${primaryContrast.toFixed(2)} secondary=${secondaryContrast.toFixed(2)}`,
                  );
                }

                const activeTabLabel = (): string =>
                  doc.querySelector('[role="tablist"] [role="tab"][data-state="active"]')?.textContent?.trim() ??
                  "";
                const expectActiveTab = (): void => {
                  if (exp.activeTabLabel !== "" && activeTabLabel() !== exp.activeTabLabel) {
                    problems.push(
                      `active tab="${activeTabLabel()}" expected="${exp.activeTabLabel}"`,
                    );
                  }
                };

                const harnessHandle = window.__DASHBOARD_LAUNCH_V2_HARNESS__;
                if (!harnessHandle) {
                  problems.push("missing __DASHBOARD_LAUNCH_V2_HARNESS__ handle");
                }

                let sheenVerified = false;
                if (exp.group === "login" || exp.group === "home") {
                  const r = exp.rLogin;
                  for (const line of [r.title, r.subtitle, r.primary, r.trust, r.footer]) {
                    if (!visibleText.includes(line)) problems.push(`missing R-LOGIN copy: ${line}`);
                    if (line.includes("—")) problems.push(`em-dash in R-LOGIN copy: ${line}`);
                  }
                  let hero: HTMLElement | null =
                    exp.group === "home" ? doc.querySelector<HTMLElement>('[data-slot="home-hero"]') : null;
                  if (exp.group === "login") {
                    let node = doc.querySelector('form[action="/dashboard/login"]')?.parentElement ?? null;
                    while (node && getComputedStyle(node).backgroundImage === "none") node = node.parentElement;
                    hero = node;
                  }
                  const sheenImage = hero ? getComputedStyle(hero).backgroundImage : "none";
                  sheenVerified = sheenImage !== "none";
                  if (!sheenVerified) {
                    problems.push(`${exp.group} dawnBrassHero computed backgroundImage is "${sheenImage}"`);
                  }
                }

                if (exp.locale === "zh_CN" && exp.group !== "login" && exp.group !== "home") {
                  if (visibleText.includes("sandbox_unavailable") || visibleText.includes("must-fix")) {
                    problems.push("raw sandbox_unavailable or must-fix code visible in zh_CN");
                  }
                  const labels = Array.from(doc.querySelectorAll('[data-slot="sidebar-group-label"]'))
                    .map((el) => el.textContent?.trim() ?? "")
                    .filter((text) => text !== "");
                  if (exp.viewport === "1440x900" && labels.length < 2) {
                    problems.push(`expected sidebar group labels on desktop, found ${labels.length}`);
                  }
                  for (const label of labels) {
                    if (label !== exp.groupReview && label !== exp.groupConfigure) {
                      problems.push(`unexpected sidebar group label: ${label}`);
                    }
                  }
                }

                if (exp.viewport === "375x812" && exp.group !== "login" && exp.group !== "home") {
                  const workspaceName = doc.querySelector('[data-slot="workspace-switcher-name"]');
                  const nameRect = workspaceName?.getBoundingClientRect();
                  const nameText = workspaceName?.textContent?.trim() ?? "";
                  if (!workspaceName || nameText === "" || nameRect === undefined || nameRect.width < 40) {
                    problems.push(`375px workspace name missing/too narrow: text=${nameText} w=${nameRect?.width}`);
                  }
                }

                const group = exp.group;
                let stepNumberContrast: number | null = null;
                if (group === "login") {
                  const form = doc.querySelector<HTMLFormElement>('form[action="/dashboard/login"]');
                  if (!form || form.method.toLowerCase() !== "post") {
                    problems.push("missing POST /dashboard/login form");
                  } else {
                    const button = form.querySelector("button");
                    if (button?.textContent?.trim() !== exp.rLogin.primary) {
                      problems.push(`login button="${button?.textContent?.trim()}" expected="${exp.rLogin.primary}"`);
                    }
                  }
                } else if (group === "home") {
                  const cta = doc.querySelector<HTMLAnchorElement>('[data-slot="home-hero"] a[href="/dashboard"]');
                  if (!cta || cta.textContent?.trim() !== exp.rLogin.primary) {
                    problems.push(`home CTA mismatch: ${cta?.textContent}`);
                  }
                } else if (group === "pr-queue-empty") {
                  const card = doc.querySelector('[data-slot="zero-repo-onboarding"]');
                  if (!card) {
                    problems.push("zero-repo-onboarding missing");
                  } else {
                    const text = card.textContent ?? "";
                    if (!text.includes("Morning Star Inspector") || text.includes("mstar-inspector")) {
                      problems.push(`zero-repo product name wrong: ${text.slice(0, 120)}`);
                    }
                    if (card.querySelectorAll("ol > li").length !== 3) {
                      problems.push("zero-repo onboarding does not render 3 steps");
                    }
                    if (visibleText.includes(exp.emptyQueueTitle)) {
                      problems.push("duplicate empty PR title still rendered in 0-repo state");
                    }
                    const stepNumber = card.querySelector<HTMLElement>('[data-slot="zero-repo-step-number"]');
                    const stepSurface = stepNumber?.closest("li");
                    if (!stepNumber || !stepSurface) {
                      problems.push("zero-repo step number missing");
                    } else {
                      const ratio = contrastRatio(
                        resolveColor(getComputedStyle(stepNumber).color),
                        resolveColor(getComputedStyle(stepSurface).backgroundColor),
                      );
                      stepNumberContrast = ratio;
                      if (ratio < 4.5) {
                        problems.push(
                          `zero-repo step number contrast=${ratio.toFixed(2)} < 4.5 on --surface-recessed`,
                        );
                      }
                    }
                  }
                  if (doc.querySelectorAll('[role="combobox"]').length !== 0) {
                    problems.push("0-repo filter combobox still rendered");
                  }
                } else if (group.startsWith("settings-")) {
                  expectActiveTab();
                  if (group === "settings-plan-usage") {
                    if (doc.querySelector('[data-slot="plan-usage-hero"]') === null) {
                      problems.push("plan-usage-hero missing");
                    }
                  } else if (group === "settings-billing") {
                    const panel = doc.querySelector('[data-slot="workspace-billing-tab"]');
                    if (panel === null) problems.push("workspace-billing-tab missing");
                    else if (panel.querySelector('[data-slot="billing-banner"]') !== null) {
                      problems.push("billing error banner rendered");
                    }
                  } else if (group === "settings-policy") {
                    if (doc.querySelector('[data-slot="workspace-review-policy"]') === null) {
                      problems.push("workspace-review-policy missing");
                    }
                    if (doc.querySelector('[data-slot="workspace-behavior-policy"]') === null) {
                      problems.push("workspace-behavior-policy missing");
                    }
                  } else if (group === "settings-mcp") {
                    const panel = doc.querySelector('[data-slot="workspace-mcp-panel"]');
                    if (panel === null) {
                      problems.push("workspace-mcp-panel missing");
                    } else {
                      if (!(panel.textContent ?? "").includes("Laptop CLI")) {
                        problems.push("MCP token rows not loaded");
                      }
                      const clientTabs = panel.querySelectorAll('[role="tab"][id^="mcp-client-tab-"]');
                      if (clientTabs.length < 2) problems.push(`MCP client tabs missing: ${clientTabs.length}`);
                      const clientList = clientTabs[0]?.parentElement;
                      if (clientList && getComputedStyle(clientList).flexWrap !== "nowrap") {
                        problems.push("MCP client tablist is not horizontal nowrap");
                      }
                      const guide = panel.querySelector('[data-slot="mcp-token-connect-guide"]');
                      const surfaceProbe = doc.createElement("div");
                      surfaceProbe.style.backgroundColor = "var(--surface-recessed)";
                      doc.body.appendChild(surfaceProbe);
                      const expectedBg = getComputedStyle(surfaceProbe).backgroundColor;
                      surfaceProbe.remove();
                      const wells = guide ? Array.from(guide.querySelectorAll<HTMLElement>("div")) : [];
                      const hasRecessedWell = wells.some(
                        (el) => getComputedStyle(el).backgroundColor === expectedBg,
                      );
                      if (!hasRecessedWell) problems.push("MCP --surface-recessed well background not applied");
                    }
                  } else if (group === "settings-members") {
                    if (!visibleText.includes("synth-owner") || !visibleText.includes("octo-reviewer")) {
                      problems.push("member rows missing from members settings tab");
                    }
                  } else if (group === "settings-general") {
                    const danger = doc.querySelector('[data-slot="workspace-danger-zone"]');
                    if (danger === null) {
                      problems.push("workspace-danger-zone missing");
                    } else {
                      if (danger.querySelector('button[data-variant="destructive"]') === null) {
                        problems.push("destructive delete trigger missing");
                      }
                      if (danger.querySelector('button[data-variant="destructive-outline"]') !== null) {
                        problems.push("legacy destructive-outline variant still rendered");
                      }
                    }
                  }
                } else if (group === "bot-detail") {
                  expectActiveTab();
                  const header = doc.querySelector<HTMLElement>('[data-slot="bot-detail-tab-header"]');
                  const list = header?.querySelector<HTMLElement>('[data-slot="tabs-list"][data-variant="line"]');
                  if (!header || !list) {
                    problems.push("bot detail line tabs header missing");
                  } else {
                    if (getComputedStyle(header).justifyContent !== "space-between") {
                      problems.push("bot detail tab header is not justify-between");
                    }
                    const btn = Array.from(header.querySelectorAll("button")).find(
                      (b) => b.textContent?.trim() === exp.goToConfig,
                    );
                    if (!btn) {
                      problems.push("Go to config action missing from bot detail tab header");
                    } else {
                      const btnRect = btn.getBoundingClientRect();
                      const listRect = list.getBoundingClientRect();
                      const headerRect = header.getBoundingClientRect();
                      if (btnRect.width === 0 || btnRect.right > headerRect.right + 1) {
                        problems.push(`Go to config button out of header bounds: ${btnRect.right} > ${headerRect.right}`);
                      }
                      if (exp.viewport === "1440x900" && btnRect.left < listRect.right) {
                        problems.push("Go to config button overlaps tabs on desktop instead of sitting right");
                      }
                    }
                  }
                  const grid = doc.querySelector<HTMLElement>('[data-slot="bot-overview-grid"]');
                  const cols = grid ? Array.from(grid.children) : [];
                  if (grid === null || cols.length < 2) {
                    problems.push("bot overview 2-column grid missing");
                  } else {
                    const first = cols[0]!.getBoundingClientRect();
                    const second = cols[1]!.getBoundingClientRect();
                    if (exp.viewport === "1440x900") {
                      if (!(second.left > first.left && Math.abs(first.top - second.top) < 4)) {
                        problems.push(`bot overview not side-by-side on 1440: top ${first.top}/${second.top}`);
                      }
                    } else if (!(second.top > first.top + 10)) {
                      problems.push(`bot overview not stacked on 375: top ${first.top}/${second.top}`);
                    }
                  }
                  const crumb = doc.querySelector('[data-slot="topbar-breadcrumb"]');
                  if (crumb && crumb.getBoundingClientRect().width > 0) {
                    const crumbText = crumb.textContent ?? "";
                    if (crumbText.includes("tgt_") || /bot[-_][a-z0-9]/i.test(crumbText)) {
                      problems.push(`bot-detail breadcrumb leaked internal id: ${crumbText}`);
                    }
                  }
                } else if (group === "bot-chains") {
                  expectActiveTab();
                  const editor = doc.querySelector('[data-slot="bot-chains-editor"]');
                  if (!editor) {
                    problems.push("bot-chains-editor missing");
                  } else {
                    const addButton = Array.from(
                      editor.querySelectorAll<HTMLButtonElement>('[data-slot="flow-section-header"] button'),
                    ).find(
                      (b) =>
                        b.textContent?.trim() === exp.addChain ||
                        b.textContent?.trim() === exp.closeNewChain,
                    );
                    if (!addButton) {
                      problems.push("Add chain action missing from section header row");
                    } else {
                      if (addButton.closest("h2")) {
                        problems.push("Add chain action is still inside h2");
                      }
                      const header = addButton.closest('[data-slot="flow-section-header"]');
                      const heading = header?.querySelector("h2");
                      if (heading?.textContent?.trim() !== exp.modelChainsTitle) {
                        problems.push(`Chains h2 heading text polluted: "${heading?.textContent}"`);
                      }
                      if (header && getComputedStyle(header).justifyContent !== "space-between") {
                        problems.push("Chains header row is not justify-between");
                      }
                    }
                    const lis = Array.from(editor.querySelectorAll("li")).filter((li) =>
                      Array.from(li.querySelectorAll("button")).some(
                        (b) => b.textContent?.trim() === exp.removeChainItem,
                      ),
                    );
                    if (lis.length < 2) problems.push(`ChainEditor draft rows missing: ${lis.length}`);
                    for (const li of lis) {
                      const btn = Array.from(li.querySelectorAll("button")).find(
                        (b) => b.textContent?.trim() === exp.removeChainItem,
                      )!;
                      const liRect = li.getBoundingClientRect();
                      const btnRect = btn.getBoundingClientRect();
                      if (btnRect.right > liRect.right - 8 || btnRect.left < liRect.left) {
                        problems.push(
                          `Remove button crowds/exceeds row border: right=${btnRect.right} liRight=${liRect.right}`,
                        );
                      }
                      if (li.scrollWidth > li.clientWidth + 1) {
                        problems.push(`chain row internal horizontal overflow: ${li.scrollWidth} > ${li.clientWidth}`);
                      }
                      if (exp.viewport === "375x812") {
                        const selectorSpan = li.querySelector("span.font-mono");
                        const spanRect = selectorSpan?.getBoundingClientRect();
                        const panelRight = liRect.right;
                        if (
                          btnRect.width <= 0 ||
                          btnRect.right > panelRight ||
                          panelRight - btnRect.right > 24
                        ) {
                          problems.push(
                            `375 Remove not right-aligned in model row: right=${btnRect.right} panelRight=${panelRight} gap=${panelRight - btnRect.right} width=${btnRect.width}`,
                          );
                        }
                        if (
                          spanRect &&
                          spanRect.width > 0 &&
                          !(btnRect.top >= spanRect.bottom - 1 || btnRect.left >= spanRect.right - 1)
                        ) {
                          problems.push(
                            `375 Remove overlaps selector text: btnLeft=${btnRect.left} btnTop=${btnRect.top} spanRight=${spanRect.right} spanBottom=${spanRect.bottom}`,
                          );
                        }
                      }
                    }
                  }
                } else if (group === "apps") {
                  if (!visibleText.includes("App ID 4803300")) {
                    problems.push("polished App ID 4803300 copy missing");
                  }
                  if (!visibleText.includes(exp.cardOwnerText)) {
                    problems.push(`polished cardOwner copy missing: ${exp.cardOwnerText}`);
                  }
                  if (doc.querySelector('[data-slot="default-app"] input[role="combobox"]') === null) {
                    problems.push("DefaultAppSelector missing");
                  }
                  const sections = Array.from(doc.querySelectorAll<HTMLElement>('section[data-slot="flow-section"]'));
                  const titles = sections.map(
                    (s) => s.querySelector('[data-slot="flow-section-header"] h2')?.textContent?.trim() ?? "",
                  );
                  if (!titles.includes(exp.availableTitle) || !titles.includes(exp.createdTitle)) {
                    problems.push(`Apps 2-section IA headings missing: ${titles.join(" | ")}`);
                  }
                  const createdSection = sections.find(
                    (s) => (s.querySelector("h2")?.textContent?.trim() ?? "") === exp.createdTitle,
                  );
                  const createForm = createdSection?.querySelector(
                    '[data-slot="flow-section-header"] [data-slot="create-app-form"]',
                  );
                  if (!createForm) {
                    problems.push("Create GitHub App form not in created section header row");
                  } else {
                    if (createForm.closest("h2")) {
                      problems.push("Create GitHub App form is still inside h2");
                    }
                    const header = createForm.closest('[data-slot="flow-section-header"]');
                    if (!header || getComputedStyle(header).justifyContent !== "space-between") {
                      problems.push("Apps created header action row is not justify-between");
                    }
                  }
                } else if (group === "insights-quality-calibration") {
                  // Quality face: strictly 4 equal-height KPI cards, categories localized.
                  const kpis = Array.from(
                    doc.querySelectorAll<HTMLElement>('[data-slot="insights-quality-kpi"]'),
                  );
                  if (kpis.length !== 4) problems.push(`expected 4 quality KPI cards, got ${kpis.length}`);
                  const heights = kpis.map((card) => card.getBoundingClientRect().height);
                  if (heights.length > 1 && Math.max(...heights) - Math.min(...heights) > 1) {
                    problems.push(`quality KPI cards unequal height: ${heights.join(",")}`);
                  }
                  if (exp.locale === "zh_CN") {
                    const catText = doc.querySelector('[data-slot="insights-quality-categories"]')?.textContent ?? "";
                    if (catText === "" || /\b(correctness|reliability|style|testing)\b/i.test(catText)) {
                      problems.push(`zh top categories leaked raw slugs or missing: ${catText.slice(0, 120)}`);
                    }
                  }

                  // Calibration sits in a sunken bar on the quality tab (not on trends).
                  const calibration = doc.querySelector('[data-slot="insights-calibration"]');
                  if (!calibration) {
                    problems.push("insights-calibration bar missing on quality tab");
                  } else {
                    const kpiCount = calibration.querySelectorAll('[data-slot="insights-calibration-kpi"]').length;
                    if (kpiCount !== 1) problems.push(`expected 1 calibration KPI, got ${kpiCount}`);
                    if (!(calibration.textContent ?? "").includes("84.2")) {
                      problems.push("calibration avg score 84.2 missing");
                    }
                    const details = calibration.querySelector<HTMLElement>('[data-slot="calibration-details"]');
                    if (!details || details.hidden !== true) {
                      problems.push("calibration details must be collapsed by default");
                    }
                    const toggle = calibration.querySelector<HTMLButtonElement>('[data-slot="calibration-details-toggle"]');
                    toggle?.click();
                    await pause(100);
                    const dims = calibration.querySelectorAll('[data-slot="calibration-dimension"]');
                    if (dims.length !== 4) problems.push(`expected 4 calibration dimensions, got ${dims.length}`);
                    const specValue = calibration
                      .querySelector('[data-slot="calibration-dimension"][data-dimension="spec_alignment"] [data-slot="calibration-dimension-value"]')
                      ?.textContent?.trim();
                    if (specValue !== "N/A") problems.push(`zero-applicable dimension expected N/A, got ${specValue}`);
                    if (
                      calibration.querySelector('[data-slot="calibration-status"][data-status="beta"]') === null ||
                      calibration.querySelector('[data-slot="calibration-status"][data-status="calibrated"]') === null
                    ) {
                      problems.push("Beta/Calibrated status pills missing on calibration summary");
                    }
                  }
                  const trendsTab = doc.querySelector<HTMLButtonElement>('[data-section="trends"]');
                  trendsTab?.click();
                  const deadline = Date.now() + 8_000;
                  while (
                    Date.now() < deadline &&
                    doc.querySelector('[data-section="trends"]')?.getAttribute("aria-selected") !== "true"
                  ) {
                    await pause(50);
                  }
                  await pause(250);
                  if (doc.querySelector('[data-slot="insights-calibration"]') !== null) {
                    problems.push("calibration must not render on the trends tab");
                  }
                  const trendsOverflow = readOverflow().documentOverflow;
                  if (trendsOverflow !== 0) {
                    problems.push(`documentOverflow=${trendsOverflow} on trends view`);
                  }
                  const qualityTab = doc.querySelector<HTMLButtonElement>('[data-section="quality"]');
                  qualityTab?.click();
                  const backDeadline = Date.now() + 8_000;
                  while (
                    Date.now() < backDeadline &&
                    (doc.querySelector('[data-section="quality"]')?.getAttribute("aria-selected") !== "true" ||
                      doc.querySelector('[data-slot="insights-quality"]') === null)
                  ) {
                    await pause(50);
                  }
                  await pause(250);
                }

                const overflow = readOverflow();
                if (overflow.documentOverflow !== 0) {
                  problems.push(`documentOverflow=${overflow.documentOverflow}`);
                }
                problems.push(...overflow.containerProblems);
                if (overflow.scrollContainerOverflow !== 0) {
                  problems.push(`shell scrollContainer overflow=${overflow.scrollContainerOverflow}`);
                }

                return {
                  problems,
                  documentOverflow: overflow.documentOverflow,
                  maxContainerOverflow: overflow.maxContainerOverflow,
                  scrollContainerOverflow: overflow.scrollContainerOverflow,
                  primaryContrast,
                  secondaryContrast,
                  stepNumberContrast,
                  sheenVerified,
                  unmatchedRequests: harnessHandle ? [...harnessHandle.unmatchedRequests] : ["no-handle"],
                };
              }, expected);

              measuredCells += 1;
              maxDocumentOverflow = Math.max(maxDocumentOverflow, check.documentOverflow);
              maxContainerOverflow = Math.max(maxContainerOverflow, check.maxContainerOverflow);
              maxScrollContainerOverflow = Math.max(maxScrollContainerOverflow, check.scrollContainerOverflow);
              minPrimaryContrast = Math.min(minPrimaryContrast, check.primaryContrast);
              minSecondaryContrast = Math.min(minSecondaryContrast, check.secondaryContrast);
              if (check.stepNumberContrast !== null) {
                minStepNumberContrast = Math.min(minStepNumberContrast, check.stepNumberContrast);
              }
              if (check.sheenVerified) sheenCellsVerified += 1;
              for (const problem of check.problems) failures.push(`${cell.label}: ${problem}`);
              for (const unmatched of check.unmatchedRequests) {
                failures.push(`${cell.label}: unmatched fixture request ${unmatched}`);
              }
              for (const error of pageErrors) failures.push(`${cell.label}: pageerror ${error}`);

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
        minPrimaryContrast: Number(minPrimaryContrast.toFixed(2)),
        minSecondaryContrast: Number(minSecondaryContrast.toFixed(2)),
        minStepNumberContrast: Number(minStepNumberContrast.toFixed(2)),
        sheenCellsVerified,
        screenshotsWritten,
        failures,
      };
      console.log(`LAUNCH_V2_CHROMIUM_MATRIX_SUMMARY ${JSON.stringify(summary)}`);
      expect(measuredCells).toBe(104);
      expect(failures).toEqual([]);
      expect(maxDocumentOverflow).toBe(0);
      expect(maxContainerOverflow).toBe(0);
      expect(maxScrollContainerOverflow).toBe(0);
      expect(minPrimaryContrast).toBeGreaterThanOrEqual(4.5);
      expect(minSecondaryContrast).toBeGreaterThanOrEqual(4.5);
      expect(minStepNumberContrast).toBeGreaterThanOrEqual(4.5);
      expect(sheenCellsVerified).toBe(16);
      if (screenshotDir !== null) expect(screenshotsWritten).toBe(104);
    } finally {
      if (browser !== null) await browser.close();
      await server.close();
    }
  },
  360_000,
);
