/**
 * why: the split only pays off if the first paint stops shipping route pages,
 * Recharts, the admin console copy and the inactive locale. Source-shape
 * assertions cannot prove a chunk boundary, so this builds the real Vite
 * output, follows the entry's TRANSITIVE STATIC import graph, and measures what
 * the browser loads before any dynamic import resolves.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const REPO = new URL("../../", import.meta.url).pathname;
const DIST = join(REPO, "dist/spa");
const ASSETS = join(DIST, "app-assets");

/**
 * Pre-split observation from `bun run build:spa` before Task 2: the workspace
 * document loaded `main` (178,843 gzip bytes) and the shared `PageSkeleton`
 * chunk (203,045 gzip bytes) = 381,888 bytes of JavaScript.
 */
const PRE_SPLIT_ENTRY_GZIP = 381_888;

/**
 * Code that must live outside the static entry graph. The string markers are
 * literals unique to the owning chunk: i18n keys for pages (the page modules
 * carry their own keys) and library/console copy for the rest. A marker found
 * in the graph means that code was folded into the entry.
 */
const NON_ENTRY_CODE: ReadonlyArray<{ name: string; marker: string }> = [
  { name: "Recharts", marker: "recharts" },
  { name: "the inactive (zh_CN) locale", marker: "运行时 harness" },
  { name: "admin console copy", marker: "Queued work is not cancelled." },
  { name: "TargetsPage", marker: "targets.tabInsights" },
  { name: "AppsPage", marker: "apps.availableTitle" },
  { name: "SettingsPage", marker: "settings.confirmRemoveCustomTitle" },
  { name: "AppInstallationFlow", marker: "apps.installFlow.addTitle" },
];

let entryFiles: string[] = [];
let graph: Set<string>;
let assetText = new Map<string, string>();

/** JS files the document itself asks for: module scripts + modulepreloads. */
function htmlEntryFiles(html: string): string[] {
  return [...new Set([...html.matchAll(/\/app-assets\/([^"]+\.js)/g)].map((match) => match[1]!))];
}

/**
 * The chunk's static imports/re-exports. Dynamic imports use backticks and
 * `import(...)`, so they are never collected here.
 */
function staticImportTargets(code: string): string[] {
  const specifiers: string[] = [];
  for (const match of code.matchAll(/\bfrom\s*["']([^"']+)["']/g)) specifiers.push(match[1]!);
  for (const match of code.matchAll(/\bimport\s*["']([^"']+)["']/g)) specifiers.push(match[1]!);
  return specifiers.filter((specifier) => specifier.startsWith("./") && specifier.endsWith(".js"));
}

beforeAll(() => {
  const build = Bun.spawnSync(["bun", "run", "build:spa"], {
    cwd: REPO,
    // `bun test` exports NODE_ENV=test; the measurement must be the production
    // bundle the edge actually serves, not React's development build.
    env: { ...process.env, NODE_ENV: "production" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(build.exitCode, build.stderr.toString()).toBe(0);

  entryFiles = htmlEntryFiles(readFileSync(join(DIST, "index.html"), "utf8"));
  for (const file of readdirSync(ASSETS).filter((name) => name.endsWith(".js"))) {
    assetText.set(file, readFileSync(join(ASSETS, file), "utf8"));
  }

  graph = new Set(entryFiles);
  const queue = [...entryFiles];
  while (queue.length > 0) {
    const file = queue.pop()!;
    const code = assetText.get(file);
    if (code === undefined) throw new Error(`entry graph names a missing asset: ${file}`);
    for (const specifier of staticImportTargets(code)) {
      const target = specifier.slice(2);
      if (graph.has(target)) continue;
      graph.add(target);
      queue.push(target);
    }
  }
});

function gzipOf(file: string): number {
  return gzipSync(readFileSync(join(ASSETS, file))).length;
}

describe("workspace entry bundle budget", () => {
  test("index.html has a nonempty static entry graph", () => {
    expect(entryFiles.length).toBeGreaterThan(0);
    expect(graph.size).toBeGreaterThanOrEqual(entryFiles.length);
  });

  test("entry gzip drops at least 50% versus the pre-split baseline", () => {
    const entryGzip = [...graph].reduce((total, file) => total + gzipOf(file), 0);
    expect(entryGzip).toBeLessThanOrEqual(PRE_SPLIT_ENTRY_GZIP / 2);
  });

  test.each(NON_ENTRY_CODE)("$name stays outside the static entry graph", ({ marker }: { marker: string }) => {
    const inGraph = [...graph].filter((file) => assetText.get(file)?.includes(marker));
    expect(inGraph).toEqual([]);
    const outsideGraph = [...assetText].filter(
      ([file, code]) => !graph.has(file) && code.includes(marker),
    );
    expect(outsideGraph.length).toBeGreaterThan(0);
  });
});
