/**
 * why: The ADR anchor checker's decision seam (`scripts/check-adr-anchors.ts`).
 *
 * A `path:line` or `Spec:` heading that no longer resolves is invisible until a
 * reader follows it, and `mstar lint --type adr` checks structure only. Each
 * case is proved from a throwaway fixture tree — never this repository.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = join(import.meta.dir, "check-adr-anchors.ts");
const ADR = ".agents/adr/implemented/architecture/";
const SPEC = "# Sample\n\n## Real heading\n\nbody\n";
const SOURCE = "one\ntwo\nthree\n";

function fixture(files: Record<string, string>): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "adr-anchors-"));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function run(root: string): { code: number; out: string } {
  const proc = Bun.spawnSync(["bun", script, "--root", root], {
    cwd: tmpdir(),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode!, out: proc.stdout.toString() + proc.stderr.toString() };
}

describe("check-adr-anchors", () => {
  test("a broken path:line and a missing Spec: heading each fail, named by adr and markdown line", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "src/thing.ts": SOURCE,
      [`${ADR}2026-01-01-broken.md`]: [
        "# ADR: broken",
        "Status: implemented",
        "Spec: docs/specs/feature/sample.md § Missing heading",
        "",
        "The claim lives at `src/thing.ts:99`.",
        "",
      ].join("\n"),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ADR}2026-01-01-broken.md:3  docs/specs/feature/sample.md § Missing heading`);
      expect(out).toContain(`${ADR}2026-01-01-broken.md:5  src/thing.ts:99`);
    } finally {
      cleanup();
    }
  });

  test("resolvable anchors pass, and a fenced Spec: template is not an anchor", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "src/thing.ts": SOURCE,
      [`${ADR}2026-01-02-clean.md`]: [
        "# ADR: clean",
        "Status: implemented",
        "Spec: docs/specs/feature/sample.md § Real heading",
        "",
        "The claim lives at `src/thing.ts:2`.",
        "",
        "```markdown",
        "Spec: <path> § <section heading>",
        "```",
        "",
      ].join("\n"),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(0);
      expect(out).toBe("");
    } finally {
      cleanup();
    }
  });
});
