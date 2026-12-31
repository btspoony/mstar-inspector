/**
 * why: The doc-link gate's decision seam (`scripts/check-doc-links.ts`).
 *
 * A dead relative link, anchor, section pointer, repo path, script invocation or
 * unconfigured Wrangler command is invisible until a reader follows it. Each
 * case is proved from a throwaway fixture tree — never this repository.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = join(import.meta.dir, "check-doc-links.ts");

function baseFiles(): Record<string, string> {
  return {
    "docs/guide.md": [
      "# Guide",
      "",
      "## Keep this heading",
      "",
      "See [other](other.md) and [anchor](other.md#target-heading) and [same](#keep-this-heading).",
      "",
      "Pointer: `other.md` § Target heading.",
      "",
      "Path: `src/a.ts`. Glob: `src/**` and `packages/foo/{a,b}.ts`.",
      "",
      "Run `bun scripts/check-x.ts`.",
      "",
      "```bash",
      "wrangler deploy --config wrangler.local.jsonc",
      "```",
      "",
    ].join("\n"),
    "docs/other.md": ["# Other", "", "## Target heading", "", "Text.", ""].join("\n"),
    "docs/deploy.md": [
      "# Deploy",
      "",
      "```bash",
      "wrangler d1 execute db --remote --config wrangler.local.jsonc",
      "```",
      "",
      "A prose mention of `wrangler deploy` is not a command.",
      "",
    ].join("\n"),
    "src/a.ts": "export const a = 1;\n",
    "scripts/check-x.ts": "export const check = true;\n",
    ".agents/skills/demo/SKILL.md": [
      "# Skill",
      "",
      "```bash",
      "wrangler d1 execute db --remote --config wrangler.local.jsonc",
      "```",
      "",
    ].join("\n"),
  };
}

function fixture(overrides: Record<string, string | null> = {}): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "doc-links-"));
  const files = { ...baseFiles(), ...overrides };
  for (const [path, content] of Object.entries(files)) {
    if (content === null) continue;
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

describe("check-doc-links", () => {
  test("a clean fixture passes", () => {
    const { root, cleanup } = fixture();
    try {
      const { code, out } = run(root);
      expect(code).toBe(0);
      expect(out).toContain("doc links ok");
    } finally {
      cleanup();
    }
  });

  test("a broken relative markdown link fails", () => {
    const { root, cleanup } = fixture({
      "docs/guide.md": `${baseFiles()["docs/guide.md"]}\n[missing](nope.md)\n`,
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("docs/guide.md:");
      expect(out).toContain("markdown-link  nope.md missing file");
    } finally {
      cleanup();
    }
  });

  test("a broken GitHub anchor fails", () => {
    const { root, cleanup } = fixture({
      "docs/guide.md": `${baseFiles()["docs/guide.md"]}\n[bad](other.md#absent-heading)\n`,
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("anchor  other.md#absent-heading not a heading in docs/other.md");
    } finally {
      cleanup();
    }
  });

  test("a missing section heading fails and a numeric section shorthand passes", () => {
    const files = baseFiles();
    files["docs/other.md"] = ["# Other", "", "## Target heading", "", "### 2.3 Numbered section", ""].join("\n");
    files["docs/guide.md"] += "\nPointers: `other.md` § Missing heading, and `other.md` § 2.3.\n";
    const { root, cleanup } = fixture(files);
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("section-pointer  other.md § Missing heading");
      expect(out).not.toContain("2.3");
    } finally {
      cleanup();
    }
  });

  test("a missing backticked repo path fails", () => {
    const { root, cleanup } = fixture({
      "docs/guide.md": `${baseFiles()["docs/guide.md"]}\nPath: \`src/missing.ts\`.\n`,
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("repo-path  src/missing.ts");
    } finally {
      cleanup();
    }
  });

  test("a broken bun scripts invocation fails", () => {
    const { root, cleanup } = fixture({
      "docs/guide.md": `${baseFiles()["docs/guide.md"]}\nRun \`bun scripts/missing.ts\`.\n`,
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("bun-script  scripts/missing.ts");
    } finally {
      cleanup();
    }
  });

  test("a fenced wrangler command missing --config fails", () => {
    const files = baseFiles();
    files["docs/deploy.md"] = [
      "# Deploy",
      "",
      "```bash",
      "wrangler d1 execute db --remote",
      "```",
      "",
      "A prose mention of `wrangler deploy` is not a command.",
      "",
    ].join("\n");
    const { root, cleanup } = fixture(files);
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("docs/deploy.md:4  wrangler-config  wrangler d1 execute db --remote");
      expect(out).not.toContain("wrangler deploy");
    } finally {
      cleanup();
    }
  });

  test("account-level create and list commands need no --config; config-reading commands still fail", () => {
    const files = baseFiles();
    files["docs/deploy.md"] = [
      "# Deploy",
      "",
      "```bash",
      "wrangler kv namespace create KV",
      "wrangler d1 create db --location apac",
      "wrangler queues create review-queue",
      "wrangler r2 bucket create review-input",
      "wrangler deploy --env production",
      "wrangler deployments list --env production",
      "wrangler workflows instances describe wf id",
      "```",
      "",
    ].join("\n");
    files["docs/release.md"] = ["# Release", "", "Run `bunx wrangler containers list --json` to list images.", ""].join("\n");
    const { root, cleanup } = fixture(files);
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).not.toContain("wrangler kv namespace create");
      expect(out).not.toContain("wrangler d1 create");
      expect(out).not.toContain("wrangler queues create");
      expect(out).not.toContain("wrangler r2 bucket create");
      expect(out).not.toContain("containers list");
      expect(out).toContain("wrangler-config  wrangler deploy --env production");
      expect(out).toContain("wrangler-config  wrangler deployments list --env production");
      expect(out).toContain("wrangler-config  wrangler workflows instances describe wf id");
    } finally {
      cleanup();
    }
  });

  test("a skill allowed-command span missing --config fails; a prose mention does not", () => {
    const files = baseFiles();
    files[".agents/skills/demo/SKILL.md"] = [
      "# Skill",
      "",
      "Allowed: `wrangler workflows instances describe` and `wrangler tail`.",
      "",
    ].join("\n");
    const { root, cleanup } = fixture(files);
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("wrangler-config  wrangler workflows instances describe");
      expect(out).not.toContain("wrangler tail");
    } finally {
      cleanup();
    }
  });

  test("changelog, archived, historical-banner and target-repo files are excluded", () => {
    const broken = "[broken](missing.md)\n";
    const { root, cleanup } = fixture({
      "CHANGELOG.md": broken,
      ".changes/archive/1.0.0/note.md": broken,
      ".github/mstar-inspector.md": broken,
      "docs/historical.md": `> **ARCHIVED 2026-01-01** historical note\n\n${broken}`,
      ".agents/adr/archived/architecture/2026-01-01-old.md": `# ADR: old\n\nStatus: implemented\nArchived: 2026-01-01 — gone\n\n${broken}`,
      ".agents/knowledge/old.md": `> **ARCHIVED 2026-08-26** old\n\n${broken}`,
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(0);
      expect(out).toContain("doc links ok");
    } finally {
      cleanup();
    }
  });
});
