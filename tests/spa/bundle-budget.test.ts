/**
 * why: the split only pays off if the first paint stops shipping route pages,
 * Recharts, the admin console copy and the inactive locale. Source-shape
 * assertions cannot prove a chunk boundary, so this builds the real Vite
 * output and measures what `index.html` makes the browser fetch.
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

/** A workspace-only Chinese string, absent from the English entry. */
const INACTIVE_LOCALE_MARKER = "运行时 harness";
/** Admin-only English copy (never rendered by the workspace shell). */
const ADMIN_MARKER = "Queued work is not cancelled.";

let entryFiles: string[] = [];
let entryText = "";
let assetText = new Map<string, string>();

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

  const html = readFileSync(join(DIST, "index.html"), "utf8");
  entryFiles = [
    ...new Set([...html.matchAll(/\/app-assets\/([^"]+\.js)/g)].map((match) => match[1]!)),
  ];
  entryText = entryFiles.map((file) => readFileSync(join(ASSETS, file), "utf8")).join("\n");

  for (const file of readdirSync(ASSETS).filter((name) => name.endsWith(".js"))) {
    assetText.set(file, readFileSync(join(ASSETS, file), "utf8"));
  }
});

function chunksContaining(marker: string): string[] {
  return [...assetText]
    .filter(([, code]) => code.includes(marker))
    .map(([file]) => file);
}

function gzipOf(file: string): number {
  return gzipSync(readFileSync(join(ASSETS, file))).length;
}

describe("workspace entry bundle budget", () => {
  test("entry gzip drops at least 50% versus the pre-split baseline", () => {
    const entryGzip = entryFiles.reduce((total, file) => total + gzipOf(file), 0);
    expect(entryGzip).toBeLessThanOrEqual(PRE_SPLIT_ENTRY_GZIP / 2);
  });

  test("Recharts arrives only with the lazily loaded insights tab", () => {
    expect(entryText).not.toContain("recharts");
    const rechartsChunks = chunksContaining("recharts");
    expect(rechartsChunks.length).toBeGreaterThan(0);
    expect(rechartsChunks.some((file) => entryFiles.includes(file))).toBe(false);
  });

  test("the inactive locale is its own chunk, never part of the entry", () => {
    expect(entryText).not.toContain(INACTIVE_LOCALE_MARKER);
    const localeChunks = chunksContaining(INACTIVE_LOCALE_MARKER);
    expect(localeChunks.length).toBeGreaterThan(0);
    expect(localeChunks.some((file) => entryFiles.includes(file))).toBe(false);
  });

  test("admin console copy stays out of the workspace entry", () => {
    expect(entryText).not.toContain(ADMIN_MARKER);
    const adminChunks = chunksContaining(ADMIN_MARKER);
    expect(adminChunks.length).toBeGreaterThan(0);
    expect(adminChunks.some((file) => entryFiles.includes(file))).toBe(false);
  });

  test("route pages and the installation flow are not part of the entry", () => {
    for (const chunk of ["TargetsPage", "AppsPage", "SettingsPage", "AppInstallationFlow"]) {
      expect(entryFiles.some((file) => file.startsWith(`${chunk}-`))).toBe(false);
    }
  });
});
