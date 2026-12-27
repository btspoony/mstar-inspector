import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const REPO = new URL("../../", import.meta.url).pathname;
const REL = "src/design-system/baseline/reference.html";
const BASELINE = join(REPO, REL);

describe("baseline reference", () => {
  test("exists as a non-empty HTML document", () => {
    expect(existsSync(BASELINE)).toBe(true);
    expect(statSync(BASELINE).isFile()).toBe(true);
    const html = readFileSync(BASELINE, "utf8");
    expect(html.length).toBeGreaterThan(0);
    expect(html.trimEnd().endsWith("</html>")).toBe(true);
  });

  test("names its origin, revision and date", () => {
    const header = /<!doctype html>\s*<!--([\s\S]*?)-->/.exec(readFileSync(BASELINE, "utf8"))?.[1] ?? "";
    expect(header).toContain("Origin:   the design-system prototype");
    expect(header).toContain("r3");
    expect(header).toContain("2026-10-31");
  });

  test("is tracked by git", () => {
    const proc = Bun.spawnSync(["git", "ls-files", "--error-unmatch", REL], {
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, `git ls-files failed: ${proc.stderr.toString()}`).toBe(0);
  });
});

/**
 * The design assets are PUBLIC (tracked, served as a static baseline and read as
 * an acceptance fixture). They must therefore carry synthetic operators only:
 * a real account login, installation id or App id here is reconnaissance value,
 * not design content (I-000921).
 */
describe("design assets name synthetic operators only", () => {
  /**
   * Every tracked design asset is scanned, not a hand-picked list: the
   * prototypes are static HTML that a new file would silently escape, so the
   * set is DERIVED from `git ls-files`. `.html` and `.json` are the asset
   * extensions (a `.ts` consumer is source, not a design asset).
   */
  const assets = (): string[] => {
    const proc = Bun.spawnSync(["git", "ls-files", "src/design-system"], {
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, `git ls-files failed: ${proc.stderr.toString()}`).toBe(0);
    return proc.stdout
      .toString()
      .split("\n")
      .filter((rel) => rel.endsWith(".html") || rel.endsWith(".json"));
  };
  // The operator identities and the production App ids this repo actually uses;
  // the assertion fails if any of them is reintroduced into a design asset.
  const FORBIDDEN = [
    "btspoony",
    "btang-lab",
    "42ch-dev",
    "4482910",
    "4482918",
    "4482925",
    "81504921",
    "81504933",
    "170871484",
    "mstar-inspector",
    "mstar-reviewer",
    "mstar-harness",
    "mstar-factory",
    "mstar-policy-service",
  ];

  test("the scan covers every tracked asset, not only the listed ones", () => {
    const found = assets();
    expect(found.length).toBeGreaterThan(0);
    // A file the guard cannot see is a file that leaks: naming prototypes that
    // exist keeps the derived set honest.
    expect(found).toContain("src/design-system/prototypes/add-repository.html");
    expect(found).toContain("src/design-system/prototypes/app-chain-dialogs.html");
    expect(found).toContain("src/design-system/baseline/reference.html");
  });

  test("no tracked design asset names a real operator identity or App id", () => {
    const hits: string[] = [];
    for (const rel of assets()) {
      const text = readFileSync(join(REPO, rel), "utf8");
      for (const token of FORBIDDEN) if (text.includes(token)) hits.push(`${rel} names ${token}`);
    }
    expect(hits).toEqual([]);
  });
});
