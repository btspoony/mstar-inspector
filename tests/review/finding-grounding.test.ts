import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CALIBRATION_STATUSES,
  SCORING_V2_CALIBRATION_STATUS,
  SCORING_V2_SCORE_VERSION,
  synthesizeReview,
  validateMstarReviewV1,
  type MstarReviewFinding,
} from "@mstar-harness/engine/review-qc";
import {
  applyFindingGrounding,
  buildGroundedFileSet,
  groundFindings,
} from "../../packages/runner/src/finding-grounding";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWorktree(files: Record<string, string>): string {
  const root = makeTempDir("finding-grounding-repo-");
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function makeDiff(text: string): string {
  const dir = makeTempDir("finding-grounding-diff-");
  const path = join(dir, "pr.diff");
  writeFileSync(path, text);
  return path;
}

function missingDiff(): string {
  return join(makeTempDir("finding-grounding-nodiff-"), "missing.diff");
}

function finding(overrides: Partial<MstarReviewFinding> & { title: string; body: string }): MstarReviewFinding {
  return { mergeClass: "must-fix", ...overrides };
}

function captureErrorEvents<T>(run: () => T): { result: T; lines: string[] } {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    return { result: run(), lines };
  } finally {
    console.error = original;
  }
}

function droppedEvents(lines: readonly string[]): Array<{
  event: string;
  count: number;
  blockingCount: number;
  droppedPaths: string[];
}> {
  return lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.event === "ungrounded_findings_dropped")
    .map((entry) => entry as {
      event: string;
      count: number;
      blockingCount: number;
      droppedPaths: string[];
    });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Probe whether the platform enforces chmod 0o000 on directories (root and some filesystems do not). */
function permissionBitsEnforced(): boolean {
  if (process.getuid?.() === 0) return false;
  const probe = mkdtempSync(join(tmpdir(), "finding-grounding-perm-"));
  const locked = join(probe, "locked");
  try {
    mkdirSync(locked);
    writeFileSync(join(locked, "b.ts"), "export const b = 2;\n");
    chmodSync(locked, 0o000);
    try {
      readdirSync(locked);
      return false;
    } catch {
      return true;
    }
  } finally {
    try {
      chmodSync(locked, 0o755);
    } catch {}
    rmSync(probe, { recursive: true, force: true });
  }
}

const PERMISSION_BITS_ENFORCED = permissionBitsEnforced();


describe("buildGroundedFileSet", () => {
  test("walks a non-git worktree and skips .git, node_modules, .omp, and symlinks", () => {
    const root = makeWorktree({
      "src/a.ts": "export const a = 1;\n",
      "README.md": "# demo\n",
      "node_modules/pkg/index.js": "module.exports = {};\n",
      ".omp/state.json": "{}\n",
      ".git/HEAD": "ref: refs/heads/main\n",
    });
    symlinkSync("a.ts", join(root, "src/link.ts"));
    const grounded = buildGroundedFileSet(root, missingDiff());
    expect(grounded.readable).toBe(true);
    expect([...grounded.files].sort()).toEqual(["README.md", "src/a.ts"]);
  });

  test("prefers git ls-files in a git worktree and walks when the index is empty", () => {
    const tracked = makeTempDir("finding-grounding-git-");
    const init = Bun.spawnSync(["git", "-C", tracked, "init", "-q"], { stdout: "pipe", stderr: "pipe" });
    expect(init.exitCode).toBe(0);
    mkdirSync(join(tracked, "src"), { recursive: true });
    writeFileSync(join(tracked, "src/tracked.ts"), "export const tracked = 1;\n");
    writeFileSync(join(tracked, "src/untracked.ts"), "export const untracked = 1;\n");
    const add = Bun.spawnSync(["git", "-C", tracked, "add", "src/tracked.ts"], { stdout: "pipe", stderr: "pipe" });
    expect(add.exitCode).toBe(0);
    expect([...buildGroundedFileSet(tracked, missingDiff()).files]).toEqual(["src/tracked.ts"]);

    const emptyIndex = makeTempDir("finding-grounding-git-empty-");
    const initEmpty = Bun.spawnSync(["git", "-C", emptyIndex, "init", "-q"], { stdout: "pipe", stderr: "pipe" });
    expect(initEmpty.exitCode).toBe(0);
    mkdirSync(join(emptyIndex, "src"), { recursive: true });
    writeFileSync(join(emptyIndex, "src/loose.ts"), "export const loose = 1;\n");
    expect([...buildGroundedFileSet(emptyIndex, missingDiff()).files]).toEqual(["src/loose.ts"]);
  });

  test("falls back to the filesystem walk when git fails while .git exists", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    writeFileSync(join(root, ".git"), "gitdir: /definitely/not/a/repository\n");
    const grounded = buildGroundedFileSet(root, missingDiff());
    expect(grounded.readable).toBe(true);
    expect([...grounded.files]).toEqual(["src/a.ts"]);
  });

  test("parses diff headers, deletions, renames, and copies while ignoring /dev/null", () => {
    const diffPath = makeDiff(
      [
        "diff --git a/src/added.ts b/src/added.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/src/added.ts",
        "@@ -0,0 +1 @@",
        "+export const added = 1;",
        "diff --git a/src/deleted.ts b/src/deleted.ts",
        "deleted file mode 100644",
        "--- a/src/deleted.ts",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-export const gone = 1;",
        "diff --git a/src/old-name.ts b/src/new-name.ts",
        "similarity index 100%",
        "rename from src/old-name.ts",
        "rename to src/new-name.ts",
        "diff --git a/src/base.ts b/src/copied.ts",
        "similarity index 100%",
        "copy from src/base.ts",
        "copy to src/copied.ts",
      ].join("\n"),
    );
    const emptyWorktree = makeTempDir("finding-grounding-empty-");
    const grounded = buildGroundedFileSet(emptyWorktree, diffPath);
    expect(grounded.readable).toBe(true);
    expect([...grounded.files].sort()).toEqual([
      "src/added.ts",
      "src/base.ts",
      "src/copied.ts",
      "src/deleted.ts",
      "src/new-name.ts",
      "src/old-name.ts",
    ]);
  });

  test("is unavailable when the worktree is empty and the diff cannot be read", () => {
    const emptyWorktree = makeTempDir("finding-grounding-empty-");
    const empty = buildGroundedFileSet(emptyWorktree, missingDiff());
    expect(empty.files.size).toBe(0);
    expect(empty.readable).toBe(false);

    const missingWorktree = join(makeTempDir("finding-grounding-missing-"), "no-repo");
    const missing = buildGroundedFileSet(missingWorktree, missingDiff());
    expect(missing.files.size).toBe(0);
    expect(missing.readable).toBe(false);
  });

  test("is unavailable when the worktree is empty and the diff yields no paths", () => {
    const emptyWorktree = makeTempDir("finding-grounding-empty-");
    const emptyDiff = makeDiff("");
    const grounded = buildGroundedFileSet(emptyWorktree, emptyDiff);
    expect(grounded.files.size).toBe(0);
    expect(grounded.readable).toBe(false);

    const findings = [finding({ file_path: "src/ghost.ts", title: "Ghost", body: "Ghost." })];
    const outcome = groundFindings(findings, { worktreePath: emptyWorktree, diffPath: emptyDiff });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.findings).toEqual(findings);
    expect(outcome.dropped).toEqual([]);
  });

  test.skipIf(!PERMISSION_BITS_ENFORCED)("is unavailable when the filesystem walk hits an unreadable directory", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n", "locked/b.ts": "export const b = 2;\n" });
    const locked = join(root, "locked");
    chmodSync(locked, 0o000);
    try {
      const grounded = buildGroundedFileSet(root, missingDiff());
      expect(grounded.readable).toBe(false);
      const findings = [finding({ file_path: "locked/b.ts", title: "Hidden", body: "Hidden." })];
      const outcome = groundFindings(findings, { worktreePath: root, diffPath: missingDiff() });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.findings).toEqual(findings);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test("uses a readable diff alone when the worktree is missing", () => {
    const diffPath = makeDiff("diff --git a/src/only-in-diff.ts b/src/only-in-diff.ts\n--- a/src/only-in-diff.ts\n+++ b/src/only-in-diff.ts\n");
    const missingWorktree = join(makeTempDir("finding-grounding-missing-"), "no-repo");
    const grounded = buildGroundedFileSet(missingWorktree, diffPath);
    expect(grounded.readable).toBe(true);
    expect([...grounded.files]).toEqual(["src/only-in-diff.ts"]);
  });

  test("honors MSTAR_REVIEW_DIFF_PATH when diffPath is omitted", () => {
    const diffPath = makeDiff("--- a/src/from-env.ts\n+++ b/src/from-env.ts\n");
    const emptyWorktree = makeTempDir("finding-grounding-empty-");
    const previous = process.env.MSTAR_REVIEW_DIFF_PATH;
    process.env.MSTAR_REVIEW_DIFF_PATH = diffPath;
    try {
      const grounded = buildGroundedFileSet(emptyWorktree);
      expect(grounded.readable).toBe(true);
      expect(grounded.files.has("src/from-env.ts")).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.MSTAR_REVIEW_DIFF_PATH;
      else process.env.MSTAR_REVIEW_DIFF_PATH = previous;
    }
  });
});

describe("groundFindings", () => {
  test("keeps a valid file_path present in HEAD", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const valid = finding({ file_path: "src/a.ts", title: "Real issue", body: "The file exists." });
    const outcome = groundFindings([valid], { worktreePath: root, diffPath: missingDiff() });
    expect(outcome.status).toBe("grounded");
    expect(outcome.findings).toEqual([valid]);
    expect(outcome.dropped).toEqual([]);
  });

  test("keeps a deleted file that exists only in the diff", () => {
    const root = makeWorktree({ "src/index.ts": "export {};\n" });
    const diffPath = makeDiff("diff --git a/src/old.ts b/src/old.ts\n--- a/src/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const old = 1;\n");
    const deleted = finding({ file_path: "src/old.ts", title: "Removed export", body: "Deleted in this PR." });
    const outcome = groundFindings([deleted], { worktreePath: root, diffPath });
    expect(outcome.findings).toEqual([deleted]);
    expect(outcome.dropped).toEqual([]);
  });

  test("keeps a valid file_path with a real Evidence anchor", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const anchored = finding({
      file_path: "src/a.ts",
      title: "Anchored issue",
      body: "- **Evidence**: `src/a.ts:10` shows the unbounded loop.",
    });
    const outcome = groundFindings([anchored], { worktreePath: root, diffPath: missingDiff() });
    expect(outcome.findings).toEqual([anchored]);
    expect(outcome.dropped).toEqual([]);
  });

  test("does not drop a grounded finding whose Fix sketch proposes a new file", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const withSketch = finding({
      file_path: "src/a.ts",
      title: "Missing coverage",
      body: [
        "- **Evidence**: `src/a.ts:1` has no matching test.",
        "- **Fix sketch**: create `tests/new-helper.test.ts` to cover the branch.",
      ].join("\n"),
    });
    const pathlessSketchOnly = finding({
      title: "Missing coverage",
      body: [
        "- **Problem**: the branch is untested.",
        "- **Fix sketch**: add `tests/new-helper.test.ts`.",
      ].join("\n"),
    });
    const outcome = groundFindings([withSketch, pathlessSketchOnly], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.findings).toEqual([withSketch, pathlessSketchOnly]);
    expect(outcome.dropped).toEqual([]);
  });

  test("keeps a pathless architectural finding with no concrete file citations", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const architectural = finding({
      title: "Retry loop is unbounded",
      body: "The queue consumer retries forever and can starve healthy work.",
    });
    const outcome = groundFindings([architectural], { worktreePath: root, diffPath: missingDiff() });
    expect(outcome.findings).toEqual([architectural]);
    expect(outcome.dropped).toEqual([]);
  });

  test("does not treat package specifiers, URLs, globs, or commands as missing files", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const prose = finding({
      title: "Dependency and docs mismatch",
      body: [
        "- **Evidence**: `@openuidev/lang-core` and `zod` are imported in the changed code;",
        "  see https://example.com/a.ts and `https://example.com/other.ts`.",
        "  The glob `src/**/*.ts` is not covered, and `bun test tests/a.test.ts` fails on Node.js.",
      ].join("\n"),
    });
    const outcome = groundFindings([prose], { worktreePath: root, diffPath: missingDiff() });
    expect(outcome.findings).toEqual([prose]);
    expect(outcome.dropped).toEqual([]);
  });

  test("keeps a finding when at least one Evidence path exists", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const mixed = finding({
      title: "Partially grounded",
      body: "- **Evidence**: `src/a.ts:1` and `src/ghost.ts:9` are both involved.",
    });
    const outcome = groundFindings([mixed], { worktreePath: root, diffPath: missingDiff() });
    expect(outcome.findings).toEqual([
      { ...mixed, file_path: "src/a.ts", line_start: 1, line_end: 1 },
    ]);
    expect(outcome.dropped).toEqual([]);
  });

  test("drops a pathless finding when all concrete Evidence paths are missing", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const hallucinated = finding({
      title: "Ghost evidence",
      body: "- **Evidence**: `src/ghost.ts:12` and `missing.cjs` do not exist.",
    });
    const outcome = groundFindings([hallucinated], { worktreePath: root, diffPath: missingDiff() });
    expect(outcome.findings).toEqual([]);
    expect(outcome.dropped).toEqual([
      { finding: hallucinated, paths: ["src/ghost.ts", "missing.cjs"] },
    ]);
  });

  test("drops a finding whose explicit file_path is missing", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const ghost = finding({
      file_path: "src/missing.ts",
      title: "Missing file",
      body: "- **Evidence**: `src/missing.ts:1`.",
    });
    const outcome = groundFindings([ghost], { worktreePath: root, diffPath: missingDiff() });
    expect(outcome.findings).toEqual([]);
    expect(outcome.dropped).toEqual([{ finding: ghost, paths: ["src/missing.ts"] }]);
  });

  test("normalizes cited paths before checking and rejects traversal", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const keepPaths = ["./src/a.ts", "/src/a.ts", "src/a.ts:10-12", "src/a.ts#L10", "`src/a.ts`", "src/a.ts:10:4"];
    for (const filePath of keepPaths) {
      const outcome = groundFindings(
        [finding({ file_path: filePath, title: "Real", body: "Real file." })],
        { worktreePath: root, diffPath: missingDiff() },
      );
      expect(outcome.dropped).toEqual([]);
    }
    const dropPaths = ["../etc/passwd", "src/../src/a.ts"];
    for (const filePath of dropPaths) {
      const invalid = finding({ file_path: filePath, title: "Invalid", body: "Invalid path." });
      const outcome = groundFindings([invalid], { worktreePath: root, diffPath: missingDiff() });
      expect(outcome.dropped).toEqual([{ finding: invalid, paths: [filePath] }]);
      expect(outcome.findings).toEqual([]);
    }
  });

  test("treats URL, package, glob, shell, and external absolute file_path forms as absent explicit paths", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const nonRepoPaths = [
      "https://example.com/a.ts",
      "@openuidev/lang-core",
      "zod",
      "src/**/*.ts",
      "bun test tests/x.test.ts",
      "/etc/hosts",
    ];
    for (const filePath of nonRepoPaths) {
      const kept = finding({ file_path: filePath, title: "Non-repo path", body: "No concrete evidence." });
      const outcome = groundFindings([kept], { worktreePath: root, diffPath: missingDiff() });
      expect(outcome.findings).toEqual([kept]);
      expect(outcome.dropped).toEqual([]);
    }
    const evidenceMissing = finding({
      file_path: "https://example.com/a.ts",
      title: "Falls through to Evidence",
      body: "- **Evidence**: `src/ghost.ts:4`.",
    });
    const dropped = groundFindings([evidenceMissing], { worktreePath: root, diffPath: missingDiff() });
    expect(dropped.findings).toEqual([]);
    expect(dropped.dropped).toEqual([{ finding: evidenceMissing, paths: ["src/ghost.ts"] }]);
  });

  test("normalizes a worktree-absolute file_path to a repo-relative path", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const variants = [join(root, "src/a.ts"), join(realpathSync(root), "src/a.ts")];
    for (const filePath of variants) {
      const absolute = finding({ file_path: filePath, title: "Absolute path", body: "Real file." });
      const outcome = groundFindings([absolute], { worktreePath: root, diffPath: missingDiff() });
      expect(outcome.findings).toEqual([absolute]);
      expect(outcome.dropped).toEqual([]);
    }
  });
  test("keeps Evidence citations written as worktree-absolute paths", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const variants = [join(root, "src/a.ts:10"), join(realpathSync(root), "src/a.ts:10")];
    for (const cited of variants) {
      const absolute = finding({
        title: "Absolute evidence",
        body: `- **Evidence**: \`${cited}\` is unbounded.`,
      });
      const outcome = groundFindings([absolute], { worktreePath: root, diffPath: missingDiff() });
      expect(outcome.findings).toEqual([
        { ...absolute, file_path: "src/a.ts", line_start: 10, line_end: 10 },
      ]);
      expect(outcome.dropped).toEqual([]);
    }
  });

  test("keeps an explicit file_path that names a grounded directory", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    for (const dirPath of ["src/", "src"]) {
      const directory = finding({ file_path: dirPath, title: "Directory anchor", body: "Anchored to src." });
      const outcome = groundFindings([directory], { worktreePath: root, diffPath: missingDiff() });
      expect(outcome.findings).toEqual([directory]);
      expect(outcome.dropped).toEqual([]);
    }
    const ghostDir = finding({ file_path: "ghost/", title: "Missing directory", body: "No such dir." });
    const dropped = groundFindings([ghostDir], { worktreePath: root, diffPath: missingDiff() });
    expect(dropped.findings).toEqual([]);
    expect(dropped.dropped).toEqual([{ finding: ghostDir, paths: ["ghost/"] }]);
  });

  test("skips bare shell commands in Evidence instead of treating their arguments as citations", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const bareCommand = finding({
      title: "Test failure",
      body: "- **Evidence**: bun test tests/a.test.ts fails.",
    });
    const promptCommand = finding({
      title: "Diff mismatch",
      body: "- **Evidence**: $ git diff src/missing.ts shows nothing.",
    });
    const outcome = groundFindings([bareCommand, promptCommand], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.findings).toEqual([bareCommand, promptCommand]);
    expect(outcome.dropped).toEqual([]);
  });
  test("strips backticked arguments and package runners inside bare shell commands", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const backtickedArg = finding({
      title: "Backticked command argument",
      body: "- **Evidence**: bun test `tests/a.test.ts` fails.",
    });
    const promptBacktickedArg = finding({
      title: "Prompt command argument",
      body: "- **Evidence**: $ git diff `src/missing.ts` shows nothing.",
    });
    const packageRunner = finding({
      title: "Package runner",
      body: "- **Evidence**: bunx eslint src/missing.ts reports an error.",
    });
    const outcome = groundFindings([backtickedArg, promptBacktickedArg, packageRunner], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.findings).toEqual([backtickedArg, promptBacktickedArg, packageRunner]);
    expect(outcome.dropped).toEqual([]);
  });

  test("strips pure tool commands regardless of subcommand, pattern, or executable path", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const shapes = [
      "cargo test tests/missing.rs fails.",
      "deno run src/missing.ts exits nonzero.",
      "grep timeout src/missing.ts.",
      "rg TODO src/missing.ts.",
      "awk '{print}' src/missing.ts.",
      "vitest run tests/missing.test.ts.",
      "mocha tests/missing.test.ts.",
      "playwright test tests/missing.spec.ts.",
      "turbo run src/missing.ts.",
      "docker build -f docker/missing.Dockerfile .",
      "make -f build/missing.mk test",
      "npx ./node_modules/.bin/eslint src/missing.ts.",
      "bunx ./node_modules/.bin/eslint src/missing.ts.",
      "git restore src/missing.ts.",
      "git switch src/missing.ts.",
      "git apply patches/missing.patch.",
      "echo x >> src/missing.ts.",
      "find src -name missing.ts.",
    ];
    const findings = shapes.map((shape, index) =>
      finding({
        title: `Command shape ${index + 1}`,
        body: `- **Evidence**: ${shape}`,
      }),
    );
    const outcome = groundFindings(findings, { worktreePath: root, diffPath: missingDiff() });
    expect(outcome.findings).toEqual(findings);
    expect(outcome.dropped).toEqual([]);
  });

  test("keeps citations in prose after ordinary command-like words", () => {
    const absentRoot = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    for (const word of ["export", "find", "echo", "touch", "cat", "node"]) {
      const prose = finding({
        title: `Prose after ${word}`,
        body: `- **Evidence**: the ${word} at src/handler.ts:10 is unbounded.`,
      });
      const outcome = groundFindings([prose], { worktreePath: absentRoot, diffPath: missingDiff() });
      expect(outcome.findings).toEqual([]);
      expect(outcome.dropped).toEqual([{ finding: prose, paths: ["src/handler.ts"] }]);
    }
    const presentRoot = makeWorktree({ "src/handler.ts": "export const handler = 1;\n" });
    const grounded = finding({
      title: "Prose after export with real file",
      body: "- **Evidence**: the export at src/handler.ts:10 is unbounded.",
    });
    const kept = groundFindings([grounded], { worktreePath: presentRoot, diffPath: missingDiff() });
    expect(kept.findings).toEqual([
      { ...grounded, file_path: "src/handler.ts", line_start: 10, line_end: 10 },
    ]);
    expect(kept.dropped).toEqual([]);
  });

  test("matches basename-only and diff-prefixed Evidence citations against grounded files", () => {
    const root = makeWorktree({ "src/utils.ts": "export const util = 1;\n" });
    const basenameShorthand = finding({
      title: "Basename shorthand",
      body: "- **Evidence**: `utils.ts:88` is unbounded.",
    });
    const diffPrefixed = finding({
      title: "Diff-prefixed",
      body: "- **Evidence**: `a/src/utils.ts:10` is unbounded.",
    });
    const outcome = groundFindings([basenameShorthand, diffPrefixed], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.findings).toEqual([
      { ...basenameShorthand, file_path: "src/utils.ts", line_start: 88, line_end: 88 },
      { ...diffPrefixed, file_path: "src/utils.ts", line_start: 10, line_end: 10 },
    ]);
    expect(outcome.dropped).toEqual([]);
  });

  test("ignores IP:port and version-like path tokens in Evidence", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const nonPaths = finding({
      title: "Environment note",
      body: "- **Evidence**: requests to 127.0.0.1:8080 and tag release/2.0 are involved.",
    });
    const outcome = groundFindings([nonPaths], { worktreePath: root, diffPath: missingDiff() });
    expect(outcome.findings).toEqual([nonPaths]);
    expect(outcome.dropped).toEqual([]);
  });
  test("keeps tracked files under version-like directories and ignores version strings", () => {
    const root = makeWorktree({ "docs/v1.2/notes.md": "# notes\n", "src/a.ts": "export const a = 1;\n" });
    const explicit = finding({
      file_path: "docs/v1.2/notes.md",
      title: "Versioned docs",
      body: "The notes file is real.",
    });
    const mixedEvidence = finding({
      title: "Mixed evidence",
      body: "- **Evidence**: `docs/v1.2/notes.md:10` and `src/ghost.ts:20` are both involved.",
    });
    const versionOnly = finding({
      title: "Version tag note",
      body: "- **Evidence**: the tag release/2.0 is referenced.",
    });
    const outcome = groundFindings([explicit, mixedEvidence, versionOnly], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.findings).toEqual([
      explicit,
      { ...mixedEvidence, file_path: "docs/v1.2/notes.md", line_start: 10, line_end: 10 },
      versionOnly,
    ]);
    expect(outcome.dropped).toEqual([]);
  });

  test("skips Fix and Proposed fix sections when looking for citations", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const fixSection = finding({
      title: "Missing helper",
      body: ["- **Problem**: the branch is untested.", "- **Fix**: add `tests/new-helper.test.ts`."].join("\n"),
    });
    const proposedSection = finding({
      title: "Missing guard",
      body: ["- **Problem**: no guard.", "- **Proposed fix**: create `src/proposed-guard.ts`."].join("\n"),
    });
    const outcome = groundFindings([fixSection, proposedSection], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.findings).toEqual([fixSection, proposedSection]);
    expect(outcome.dropped).toEqual([]);
  });
  test("skips singular and plural Suggestion/Recommendation/Remediation proposal sections", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const findings: MstarReviewFinding[] = [];
    for (const label of [
      "Suggestion",
      "Suggestions",
      "Recommendation",
      "Recommendations",
      "Remediation",
      "Remediations",
    ]) {
      findings.push(
        finding({
          title: `${label} bullet`,
          body: [
            "- **Problem**: the branch is untested.",
            `- **${label}**: create \`src/new-${label.toLowerCase()}.ts\` to cover it.`,
          ].join("\n"),
        }),
        finding({
          title: `${label} bold`,
          body: [
            "- **Problem**: no guard.",
            `**${label}**: add \`tests/new-${label.toLowerCase()}.test.ts\`.`,
          ].join("\n"),
        }),
      );
    }
    const outcome = groundFindings(findings, { worktreePath: root, diffPath: missingDiff() });
    expect(outcome.findings).toEqual(findings);
    expect(outcome.dropped).toEqual([]);
  });

  test("preserves original order of kept findings", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const first = finding({ file_path: "src/a.ts", title: "First", body: "Kept." });
    const ghost = finding({ file_path: "src/ghost.ts", title: "Ghost", body: "Dropped." });
    const second = finding({ file_path: "src/a.ts", title: "Second", body: "Kept too." });
    const outcome = groundFindings([first, ghost, second], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.findings).toEqual([first, second]);
    expect(outcome.dropped.map((entry) => entry.finding)).toEqual([ghost]);
  });

  test("returns unavailable and keeps findings when grounded data is unreadable", () => {
    const emptyWorktree = makeTempDir("finding-grounding-empty-");
    const findings = [
      finding({ file_path: "src/ghost.ts", title: "Ghost", body: "- **Evidence**: `src/ghost.ts:1`." }),
      finding({ title: "Pathless", body: "No paths here." }),
    ];
    const outcome = groundFindings(findings, { worktreePath: emptyWorktree, diffPath: missingDiff() });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.findings).toEqual(findings);
    expect(outcome.dropped).toEqual([]);
  });

  test("fills null or blank file_path and line range from grounded Evidence citations", () => {
    const root = makeWorktree({
      "src/foo.ts": "export const foo = 1;\n",
      "src/bar.ts": "export const bar = 2;\n",
    });
    const rangeFinding = finding({
      file_path: null,
      title: "Range in Evidence",
      body: "- **Evidence**: `src/foo.ts:12-20` leaks a handle.",
    });
    const hashSingleFinding = finding({
      file_path: null,
      title: "Hash line in Evidence",
      body: "- **Evidence**: see `src/bar.ts#L42` for the bug.",
    });
    const hashRangeFinding = finding({
      file_path: "   ",
      title: "Hash range with L prefix",
      body: "- **Evidence**: see `src/bar.ts#L10-L15`.",
    });
    const hashShortRangeFinding = finding({
      file_path: undefined,
      title: "Hash range without second L",
      body: "- **Evidence**: see `src/bar.ts#L3-7`.",
    });
    const colFinding = finding({
      file_path: "",
      title: "Line and column citation",
      body: "- **Evidence**: `src/foo.ts:8:5` throws on empty input.",
    });
    const outcome = groundFindings(
      [rangeFinding, hashSingleFinding, hashRangeFinding, hashShortRangeFinding, colFinding],
      { worktreePath: root, diffPath: missingDiff() },
    );
    expect(outcome.dropped).toEqual([]);
    expect(outcome.findings).toEqual([
      { ...rangeFinding, file_path: "src/foo.ts", line_start: 12, line_end: 20 },
      { ...hashSingleFinding, file_path: "src/bar.ts", line_start: 42, line_end: 42 },
      { ...hashRangeFinding, file_path: "src/bar.ts", line_start: 10, line_end: 15 },
      { ...hashShortRangeFinding, file_path: "src/bar.ts", line_start: 3, line_end: 7 },
      { ...colFinding, file_path: "src/foo.ts", line_start: 8, line_end: 8 },
    ]);
    // Input findings are not mutated.
    expect(rangeFinding.file_path).toBeNull();
    expect(rangeFinding.line_start).toBeUndefined();
    expect(hashSingleFinding.file_path).toBeNull();
  });

  test("ignores invalid or inverted line ranges while still filling grounded file_path", () => {
    const root = makeWorktree({ "src/foo.ts": "export const foo = 1;\n" });
    const zeroLine = finding({
      file_path: null,
      title: "Zero line",
      body: "- **Evidence**: `src/foo.ts:0`.",
    });
    const invertedRange = finding({
      file_path: null,
      title: "Inverted range",
      body: "- **Evidence**: `src/foo.ts:20-12`.",
    });
    const outcome = groundFindings([zeroLine, invertedRange], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.dropped).toEqual([]);
    expect(outcome.findings).toEqual([
      { ...zeroLine, file_path: "src/foo.ts" },
      { ...invertedRange, file_path: "src/foo.ts" },
    ]);
    expect(outcome.findings[0]?.line_start).toBeUndefined();
    expect(outcome.findings[1]?.line_start).toBeUndefined();
  });

  test("prefers Evidence section over other non-skipped body sections when filling file_path", () => {
    const root = makeWorktree({
      "src/caller.ts": "export const caller = 1;\n",
      "src/target.ts": "export const target = 2;\n",
    });
    const prioritized = finding({
      file_path: null,
      title: "See src/caller.ts:1 for symptom",
      body: [
        "- **Problem**: fails when invoked from `src/caller.ts:5`.",
        "- **Evidence**: `src/target.ts:18-24` drops the error.",
        "- **Fix sketch**: update `src/proposed.ts:9`.",
      ].join("\n"),
    });
    const fromOtherSection = finding({
      file_path: null,
      title: "Missing guard",
      body: "- **Problem**: `src/caller.ts:7-9` skips validation.",
    });
    const outcome = groundFindings([prioritized, fromOtherSection], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.dropped).toEqual([]);
    expect(outcome.findings).toEqual([
      { ...prioritized, file_path: "src/target.ts", line_start: 18, line_end: 24 },
      { ...fromOtherSection, file_path: "src/caller.ts", line_start: 7, line_end: 9 },
    ]);
  });

  test("resolves unique basename in Evidence to canonical path and refuses to guess ambiguous basenames", () => {
    const root = makeWorktree({
      "src/unique/only.ts": "export const only = 1;\n",
      "src/a/shared.ts": "export const a = 1;\n",
      "src/b/shared.ts": "export const b = 2;\n",
    });
    const uniqueBase = finding({
      file_path: null,
      title: "Unique basename",
      body: "- **Evidence**: `only.ts:14` throws.",
    });
    const ambiguousBase = finding({
      file_path: null,
      title: "Ambiguous basename",
      body: "- **Evidence**: `shared.ts:14` throws.",
    });
    const ambiguousWithQualified = finding({
      file_path: null,
      title: "Ambiguous plus qualified",
      body: "- **Evidence**: `shared.ts:14` (specifically `src/b/shared.ts:22-25`) throws.",
    });
    const outcome = groundFindings([uniqueBase, ambiguousBase, ambiguousWithQualified], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.dropped).toEqual([]);
    expect(outcome.findings).toEqual([
      { ...uniqueBase, file_path: "src/unique/only.ts", line_start: 14, line_end: 14 },
      ambiguousBase,
      { ...ambiguousWithQualified, file_path: "src/b/shared.ts", line_start: 22, line_end: 25 },
    ]);
    expect(outcome.findings[1]?.file_path).toBeNull();
  });

  test("strips a/ and b/ diff prefixes to canonical path and prefers Evidence line range upgrade", () => {
    const root = makeWorktree({ "src/foo.ts": "export const foo = 1;\n" });
    const diffPrefixed = finding({
      file_path: null,
      title: "Diff prefix",
      body: "- **Evidence**: `b/src/foo.ts` fails; specifically `b/src/foo.ts:30-35`.",
    });
    const outcome = groundFindings([diffPrefixed], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.dropped).toEqual([]);
    expect(outcome.findings).toEqual([
      { ...diffPrefixed, file_path: "src/foo.ts", line_start: 30, line_end: 35 },
    ]);
  });

  test("still drops null file_path with only ungrounded candidates and keeps pathless architectural findings", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const ungrounded = finding({
      file_path: null,
      title: "Hallucinated location",
      body: "- **Evidence**: `src/nonexistent.ts:12` is broken.",
    });
    const architectural = finding({
      file_path: null,
      title: "Global timeout policy missing",
      body: "Retries lack backoff across the whole worker pipeline.",
    });
    const outcome = groundFindings([ungrounded, architectural], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.dropped).toEqual([{ finding: ungrounded, paths: ["src/nonexistent.ts"] }]);
    expect(outcome.findings).toEqual([architectural]);
  });

  test("never overwrites non-null file_path or existing line_start", () => {
    const root = makeWorktree({
      "src/explicit.ts": "export const explicit = 1;\n",
      "src/other.ts": "export const other = 2;\n",
    });
    const explicitFile = finding({
      file_path: "src/explicit.ts",
      title: "Explicit path",
      body: "- **Evidence**: `src/other.ts:12-20`.",
    });
    const explicitLine = finding({
      file_path: null,
      line_start: 5,
      line_end: 9,
      title: "Explicit line",
      body: "- **Evidence**: `src/other.ts:12-20`.",
    });
    const outcome = groundFindings([explicitFile, explicitLine], {
      worktreePath: root,
      diffPath: missingDiff(),
    });
    expect(outcome.dropped).toEqual([]);
    expect(outcome.findings).toEqual([
      explicitFile,
      { ...explicitLine, file_path: "src/other.ts", line_start: 5, line_end: 9 },
    ]);
    expect(outcome.findings[0]).toBe(explicitFile);
  });
});

describe("applyFindingGrounding", () => {
  test("drops the mstar-factory#127 shape and re-synthesizes an incomplete envelope", () => {
    const root = makeWorktree({
      "package.json": "{}\n",
      "src/index.ts": "export {};\n",
    });
    const bugOne = finding({
      mergeClass: "must-fix",
      title: "BUG-01: release config is never loaded",
      body: [
        "The release flow never configures the package.",
        "",
        "- **Evidence**: `release-it.conf.cjs:40` defines no hook and `prompts.cjs` is never required.",
        "- **Fix sketch**: add the missing config.",
        "",
        "BODY_SENTINEL_DO_NOT_LOG",
      ].join("\n"),
    });
    const bugTwo = finding({
      mergeClass: "should-fix",
      title: "BUG-02: tag verification is skipped",
      body: [
        "Tag verification is skipped.",
        "",
        "- **Evidence**: `scripts/verify-release-tags.cjs:16` is absent from the repository.",
      ].join("\n"),
    });
    const envelope = synthesizeReview({
      findings: [bugOne, bugTwo],
      summary_md: "BUG-01 and BUG-02 are blocking.",
      target: { owner: "btspoony", repo: "mstar-factory", pr: 127 },
    });
    expect(envelope.verdict).toBe("blocked");
    expect(validateMstarReviewV1(envelope).ok).toBe(true);
    const bugOneBefore = structuredClone(bugOne);
    const bugTwoBefore = structuredClone(bugTwo);
    const findingsBefore = structuredClone(envelope.findings);

    const { result, lines } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );

    expect(result.verdict).toBe("incomplete");
    expect(result.tally?.tally.mustFix).toBe(0);
    expect(result.tally?.tally.shouldFix).toBe(0);
    expect(result.findings).toEqual([]);
    expect(result).not.toHaveProperty("summary_md");
    expect(result.summary_md).toBeUndefined();
    expect(validateMstarReviewV1(result).ok).toBe(true);
    expect(result.target).toEqual(envelope.target);
    expect(result.incomplete?.reason.trim()).not.toBe("");
    expect(result.incomplete?.reason).not.toMatch(/[\r\n]/);
    expect(result.incomplete?.unscanned.length).toBeGreaterThan(0);
    for (const entry of result.incomplete?.unscanned ?? []) {
      expect(entry.trim()).not.toBe("");
      expect(entry).not.toMatch(/[\r\n]/);
    }

    const events = droppedEvents(lines);
    expect(events).toHaveLength(1);
    expect(events[0]?.count).toBe(2);
    expect(events[0]?.blockingCount).toBe(2);
    expect(events[0]?.droppedPaths).toEqual([
      "release-it.conf.cjs",
      "prompts.cjs",
      "scripts/verify-release-tags.cjs",
    ]);
    const logText = lines.join("\n");
    expect(logText).not.toContain("BODY_SENTINEL_DO_NOT_LOG");
    expect(logText).not.toContain("BUG-01");

    // The input envelope and its findings are never mutated.
    expect(envelope.verdict).toBe("blocked");
    expect(bugOne).toEqual(bugOneBefore);
    expect(bugTwo).toEqual(bugTwoBefore);
    expect(envelope.findings).toHaveLength(2);
    expect(envelope.findings).toEqual(findingsBefore);
  });

  test("returns the original envelope unchanged when nothing is dropped", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const envelope = synthesizeReview({
      findings: [finding({ file_path: "src/a.ts", title: "Real", body: "- **Evidence**: `src/a.ts:1`." })],
    });
    const { result, lines } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );
    expect(result).toBe(envelope);
    expect(lines).toEqual([]);
  });

  test("propagates enriched fallback file_path into synthesizeReview even when nothing is dropped", () => {
    const root = makeWorktree({ "src/foo.ts": "export const foo = 1;\n" });
    const original = finding({
      file_path: null,
      title: "Fallback anchor",
      body: "- **Evidence**: `src/foo.ts:12-20` leaks a handle.",
    });
    const envelope = {
      ...synthesizeReview({
        findings: [],
        summary_md: "Review summary.",
        target: { owner: "acme", repo: "demo", pr: 11 },
      }),
      findings: [original],
    };
    const { result, lines } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );
    expect(result).not.toBe(envelope);
    expect(result.findings).toEqual([
      { ...original, file_path: "src/foo.ts", line_start: 12, line_end: 20 },
    ]);
    expect(result.summary_md).toBe("Review summary.");
    expect(result.target).toEqual({ owner: "acme", repo: "demo", pr: 11 });
    expect(result.incomplete).toBeUndefined();
    expect(lines).toEqual([]);
    expect(validateMstarReviewV1(result).ok).toBe(true);
    // Input envelope is not mutated.
    expect(envelope.findings[0]?.file_path).toBeNull();
  });

  test("returns the original envelope when grounding is unavailable", () => {
    const emptyWorktree = makeTempDir("finding-grounding-empty-");
    const envelope = synthesizeReview({
      findings: [finding({ file_path: "src/ghost.ts", title: "Ghost", body: "- **Evidence**: `src/ghost.ts:1`." })],
    });
    const { result, lines } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: emptyWorktree, diffPath: missingDiff() }),
    );
    expect(result).toBe(envelope);
    expect(lines).toEqual([]);
  });

  test("drops an ungrounded nit beside a valid should-fix and re-tallies kept findings", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const valid = finding({
      mergeClass: "should-fix",
      file_path: "src/a.ts",
      title: "Grounded should-fix",
      body: "- **Evidence**: `src/a.ts:1` has an issue.",
    });
    const ghost = finding({
      mergeClass: "nit",
      file_path: "src/ghost.ts",
      title: "Ungrounded nit",
      body: "- **Evidence**: `src/ghost.ts:9`.",
    });
    const envelope = synthesizeReview({ findings: [valid, ghost] });
    expect(envelope.verdict).toBe("needs fixes");

    const { result, lines } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );

    expect(result.verdict).toBe("needs fixes");
    expect(result.incomplete).toBeUndefined();
    expect(result.tally?.tally.shouldFix).toBe(1);
    expect(result.tally?.tally.nit).toBe(0);
    expect(result.findings).toEqual([valid]);
    expect(validateMstarReviewV1(result).ok).toBe(true);
    const events = droppedEvents(lines);
    expect(events).toHaveLength(1);
    expect(events[0]?.count).toBe(1);
    expect(events[0]?.blockingCount).toBe(0);
    expect(events[0]?.droppedPaths).toEqual(["src/ghost.ts"]);
  });

  test("drops a may-fix beside a valid must-fix without forcing incomplete", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const valid = finding({ mergeClass: "must-fix", file_path: "src/a.ts", title: "Real", body: "Real." });
    const ghost = finding({ mergeClass: "may-fix", file_path: "src/ghost.ts", title: "Ghost", body: "Ghost." });
    const envelope = synthesizeReview({ findings: [valid, ghost] });
    const { result } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );
    expect(result.verdict).toBe("blocked");
    expect(result.incomplete).toBeUndefined();
    expect(result.tally?.tally.mustFix).toBe(1);
    expect(result.tally?.tally.mayFix).toBe(0);
    expect(result.findings).toEqual([valid]);
  });

  test("marks the envelope incomplete when every finding is dropped, even non-blocking only", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const ghost = finding({
      mergeClass: "nit",
      file_path: "src/ghost.ts",
      title: "Only nit",
      body: "- **Evidence**: `src/ghost.ts:1`.",
    });
    const envelope = synthesizeReview({ findings: [ghost] });
    expect(envelope.verdict).toBe("ship it");

    const { result } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );
    expect(result.verdict).toBe("incomplete");
    expect(result.findings).toEqual([]);
    expect(result.tally?.tally.nit).toBe(0);
    expect(validateMstarReviewV1(result).ok).toBe(true);
  });

  test("preserves an existing incomplete fact when only non-blocking findings are dropped", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const valid = finding({ mergeClass: "should-fix", file_path: "src/a.ts", title: "Real", body: "Real." });
    const ghost = finding({ mergeClass: "nit", file_path: "src/ghost.ts", title: "Ghost", body: "Ghost." });
    const originalIncomplete = { reason: "budget stopped the run", unscanned: ["second half"] };
    const envelope = synthesizeReview({ findings: [valid, ghost], incomplete: originalIncomplete });

    const { result } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );
    expect(result.verdict).toBe("incomplete");
    expect(result.incomplete).toEqual(originalIncomplete);
    expect(result.findings).toEqual([valid]);
    expect(result.tally?.tally.shouldFix).toBe(1);
    expect(result.tally?.tally.nit).toBe(0);
    expect(validateMstarReviewV1(result).ok).toBe(true);
  });

  test("preserves summary_md that does not reference any dropped finding", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const envelope = synthesizeReview({
      findings: [finding({ file_path: "src/ghost.ts", title: "Ghost", body: "- **Evidence**: `src/ghost.ts:1`." })],
      summary_md: "Original review narrative.",
      target: { owner: "acme", repo: "demo", pr: 9, head_sha: "abc123" },
    });
    const { result } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );
    expect(result.summary_md).toBe("Original review narrative.");
    expect(result.target).toEqual({ owner: "acme", repo: "demo", pr: 9, head_sha: "abc123" });
    expect(result.verdict).toBe("incomplete");
    expect(validateMstarReviewV1(result).ok).toBe(true);
  });

  test("omits summary_md that references a dropped finding's title or path", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const droppedBodySentinel = "DROPPED_BODY_SENTINEL_DO_NOT_NARRATE";
    const ghost = finding({
      file_path: "src/ghost.ts",
      title: "Ghost blocker",
      body: `- **Evidence**: \`src/ghost.ts:1\`.\n\n${droppedBodySentinel}`,
    });
    const summaries = [
      "## Review\n\nGhost blocker must be fixed.",
      "## Review\n\nSee src/ghost.ts for the blocker.",
      "## Review\n\nghost blocker must be fixed.",
    ];
    for (const summary of summaries) {
      const envelope = synthesizeReview({
        findings: [ghost],
        summary_md: summary,
        target: { owner: "acme", repo: "demo", pr: 9 },
      });
      const { result } = captureErrorEvents(() =>
        applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
      );
      expect(result).not.toHaveProperty("summary_md");
      expect(result.summary_md).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(droppedBodySentinel);
      expect(validateMstarReviewV1(result).ok).toBe(true);
    }
  });


  test("omits summary_md that references a dropped finding by an a/b path alias or basename", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const aliasGhost = finding({
      mergeClass: "must-fix",
      title: "Alias ghost",
      body: "- **Evidence**: `a/src/ghost.ts:1`.",
    });
    const aliasEnvelope = synthesizeReview({
      findings: [aliasGhost],
      summary_md: "## Review\n\nSee src/ghost.ts for the blocker.",
      target: { owner: "acme", repo: "demo", pr: 9 },
    });
    const alias = captureErrorEvents(() =>
      applyFindingGrounding(aliasEnvelope, { worktreePath: root, diffPath: missingDiff() }),
    );
    expect(alias.result).not.toHaveProperty("summary_md");
    expect(alias.result.summary_md).toBeUndefined();
    expect(alias.result.target).toEqual({ owner: "acme", repo: "demo", pr: 9 });
    expect(validateMstarReviewV1(alias.result).ok).toBe(true);

    const basenameGhost = finding({
      mergeClass: "must-fix",
      file_path: "src/ghost.ts",
      title: "Basename ghost",
      body: "- **Evidence**: `src/ghost.ts:1`.",
    });
    const basenameEnvelope = synthesizeReview({
      findings: [basenameGhost],
      summary_md: "## Review\n\nSee ghost.ts for the blocker.",
    });
    const basename = captureErrorEvents(() =>
      applyFindingGrounding(basenameEnvelope, { worktreePath: root, diffPath: missingDiff() }),
    );
    expect(basename.result).not.toHaveProperty("summary_md");
    expect(basename.result.summary_md).toBeUndefined();
    expect(validateMstarReviewV1(basename.result).ok).toBe(true);
  });

  test("preserves an existing incomplete fact when a blocking finding is dropped", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const valid = finding({ mergeClass: "should-fix", file_path: "src/a.ts", title: "Real", body: "Real." });
    const ghost = finding({ mergeClass: "must-fix", file_path: "src/ghost.ts", title: "Ghost", body: "Ghost." });
    const originalIncomplete = { reason: "budget stopped the run", unscanned: ["second half"] };
    const envelope = synthesizeReview({ findings: [valid, ghost], incomplete: originalIncomplete });

    const { result } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );
    expect(result.verdict).toBe("incomplete");
    expect(result.incomplete).toEqual(originalIncomplete);
    expect(result.findings).toEqual([valid]);
    expect(result.tally?.tally.shouldFix).toBe(1);
    expect(validateMstarReviewV1(result).ok).toBe(true);
  });

  test("preserves coverage_notes and truncated_scopes when enrichment re-synthesizes", () => {
    const root = makeWorktree({ "src/foo.ts": "export const foo = 1;\n" });
    const original = finding({
      file_path: null,
      title: "Fallback anchor",
      body: "- **Evidence**: `src/foo.ts:12-20` leaks a handle.",
    });
    const envelope = {
      ...synthesizeReview({
        findings: [],
        coverage_notes: ["Checked auth middleware."],
        truncated_scopes: ["src/large.ts (truncated)"],
      }),
      findings: [original],
    };
    const { result } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );

    expect(result.coverage_notes).toEqual(["Checked auth middleware."]);
    expect(result.truncated_scopes).toEqual(["src/large.ts (truncated)"]);
    expect(validateMstarReviewV1(result).ok).toBe(true);
  });

  test("filters invalid coverage_notes and truncated_scopes when enrichment re-synthesizes", () => {
    const root = makeWorktree({ "src/foo.ts": "export const foo = 1;\n" });
    const original = finding({
      file_path: null,
      title: "Fallback anchor",
      body: "- **Evidence**: `src/foo.ts:12-20` leaks a handle.",
    });
    const envelope = {
      ...synthesizeReview({ findings: [] }),
      findings: [original],
      coverage_notes: ["Checked auth middleware.", "   "],
      truncated_scopes: ["src/large.ts (truncated)", "a\nb"],
    };
    const { result } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );

    expect(result.coverage_notes).toEqual(["Checked auth middleware."]);
    expect(result.truncated_scopes).toEqual(["src/large.ts (truncated)"]);
    expect(validateMstarReviewV1(result).ok).toBe(true);
  });

  test("preserves coverage_notes and truncated_scopes when dropped findings re-synthesize", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const valid = finding({ file_path: "src/a.ts", title: "Real", body: "Real." });
    const ghost = finding({ file_path: "src/ghost.ts", title: "Ghost", body: "Ghost." });
    const envelope = synthesizeReview({
      findings: [valid, ghost],
      coverage_notes: ["Checked auth middleware."],
      truncated_scopes: ["src/large.ts (truncated)"],
    });
    const { result } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );

    expect(result.findings).toEqual([valid]);
    expect(result.coverage_notes).toEqual(["Checked auth middleware."]);
    expect(result.truncated_scopes).toEqual(["src/large.ts (truncated)"]);
    expect(validateMstarReviewV1(result).ok).toBe(true);
  });

  test("preserves Scoring V2 tally and finding fields through enrichment and drop re-synthesis", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const scoring = { reviewLevel: "default" as const, hasSpec: true, hasExecutableChanges: true };
    const valid = finding({
      mergeClass: "should-fix",
      file_path: "src/a.ts",
      title: "Real",
      body: "Real.",
      confidence: "high",
      evidence_tier: "executed",
    });
    const ghost = finding({
      mergeClass: "nit",
      file_path: "src/ghost.ts",
      title: "Ghost",
      body: "Ghost.",
      confidence: "low",
      evidence_tier: "single-file-static",
    });
    const envelope = synthesizeReview({ findings: [valid, ghost], scoring });
    expect(envelope.tally?.confidence).toBeDefined();
    const { result } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff(), scoring }),
    );
    expect(result.findings).toEqual([valid]);
    expect(result.tally?.confidence).toBeDefined();
    expect(result.tally?.dimensions).toBeDefined();
    expect(result.tally?.calibration_status).toBe(SCORING_V2_CALIBRATION_STATUS);
    expect(CALIBRATION_STATUSES as readonly (string | undefined)[]).toContain(result.tally?.calibration_status);
    expect(result.tally?.score_version).toBe(SCORING_V2_SCORE_VERSION);
    expect(result.tally?.band).toBeDefined();
    expect(validateMstarReviewV1(result).ok).toBe(true);

    const enrichOnly = {
      ...synthesizeReview({ findings: [], scoring }),
      findings: [
        finding({
          file_path: null,
          title: "Fallback anchor",
          body: "- **Evidence**: `src/a.ts:1` leaks a handle.",
          confidence: "low",
          evidence_tier: "single-file-static",
        }),
      ],
    };
    const enriched = captureErrorEvents(() =>
      applyFindingGrounding(enrichOnly, { worktreePath: root, diffPath: missingDiff(), scoring }),
    ).result;
    expect(enriched.findings[0]!.confidence).toBe("low");
    expect(enriched.findings[0]!.evidence_tier).toBe("single-file-static");
    expect(enriched.tally?.confidence).toBeDefined();
    expect(enriched.tally?.dimensions).toBeDefined();
    expect(validateMstarReviewV1(enriched).ok).toBe(true);
  });

  test("recomputes partial-seat-coverage cap and capped scorePct through enrichment and drop re-synthesis", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const scoring = {
      reviewLevel: "default" as const,
      hasSpec: true,
      hasExecutableChanges: true,
      coverage: {
        seatsTotal: 2,
        seatsCompleted: 1,
        stoppedReason: null,
        unreviewed: [{ seat: "review", scope: ["src/a.ts"], reason: "omitted" }],
      },
    };
    const valid = finding({
      mergeClass: "should-fix",
      file_path: "src/a.ts",
      title: "Real",
      body: "Real.",
      confidence: "high",
      evidence_tier: "executed",
    });
    const ghost = finding({
      mergeClass: "nit",
      file_path: "src/ghost.ts",
      title: "Ghost",
      body: "Ghost.",
      confidence: "low",
      evidence_tier: "single-file-static",
    });
    const envelope = synthesizeReview({ findings: [valid, ghost], scoring });
    expect(envelope.tally?.caps).toContain("partial-seat-coverage");
    expect(envelope.tally?.scorePct).toBeLessThanOrEqual(85);

    const dropped = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff(), scoring }),
    ).result;
    expect(dropped.findings).toEqual([valid]);
    expect(dropped.tally?.caps).toContain("partial-seat-coverage");
    expect(dropped.tally?.scorePct).toBeLessThanOrEqual(85);
    expect(dropped.tally?.score_version).toBe(SCORING_V2_SCORE_VERSION);
    expect(validateMstarReviewV1(dropped).ok).toBe(true);

    const enrichOnly = {
      ...synthesizeReview({ findings: [], scoring }),
      findings: [
        finding({
          mergeClass: "should-fix",
          file_path: null,
          title: "Fallback anchor",
          body: "- **Evidence**: `src/a.ts:1` leaks a handle.",
          confidence: "low",
          evidence_tier: "single-file-static",
        }),
      ],
    };
    const enriched = captureErrorEvents(() =>
      applyFindingGrounding(enrichOnly, { worktreePath: root, diffPath: missingDiff(), scoring }),
    ).result;
    expect(enriched.findings[0]!.file_path).toBe("src/a.ts");
    expect(enriched.tally?.caps).toContain("partial-seat-coverage");
    expect(enriched.tally?.scorePct).toBeLessThanOrEqual(85);
    expect(enriched.tally?.score_version).toBe(SCORING_V2_SCORE_VERSION);
    expect(validateMstarReviewV1(enriched).ok).toBe(true);
  });

  test("caps the delivery score for an incomplete verdict", () => {
    const envelope = synthesizeReview({
      findings: [],
      incomplete: { reason: "budget stopped the run", unscanned: ["second half"] },
      scoring: {},
    });
    expect(envelope.verdict).toBe("incomplete");
    expect(envelope.tally?.caps).toContain("incomplete-verdict");
    expect(envelope.tally?.scorePct).toBeLessThanOrEqual(80);
  });

  test("bounds droppedPaths to 10 entries of 200 chars and leaks no finding body text", () => {
    const root = makeWorktree({ "src/a.ts": "export const a = 1;\n" });
    const longPath = `src/${"a".repeat(240)}.ts`;
    const findings: MstarReviewFinding[] = [
      finding({
        file_path: longPath,
        title: "Long path ghost",
        body: "BODY_SENTINEL_123",
      }),
      ...Array.from({ length: 11 }, (_, index) =>
        finding({
          file_path: `src/ghost-${index}.ts`,
          title: `Ghost ${index}`,
          body: "BODY_SENTINEL_123",
        }),
      ),
    ];
    const envelope = synthesizeReview({ findings });
    const { result, lines } = captureErrorEvents(() =>
      applyFindingGrounding(envelope, { worktreePath: root, diffPath: missingDiff() }),
    );
    const events = droppedEvents(lines);
    expect(events).toHaveLength(1);
    expect(events[0]?.count).toBe(12);
    expect(events[0]?.blockingCount).toBe(12);
    expect(events[0]?.droppedPaths).toHaveLength(10);
    for (const path of events[0]?.droppedPaths ?? []) {
      expect(path.length).toBeLessThanOrEqual(200);
      expect(path).not.toMatch(/[\r\n]/);
    }
    expect(events[0]?.droppedPaths[0]?.length).toBe(200);
    expect(lines.join("\n")).not.toContain("BODY_SENTINEL_123");
    expect(result.incomplete?.unscanned.length).toBeLessThanOrEqual(10);
    for (const entry of result.incomplete?.unscanned ?? []) {
      expect(entry.length).toBeLessThanOrEqual(200);
      expect(entry).not.toMatch(/[\r\n]/);
    }
    expect(validateMstarReviewV1(result).ok).toBe(true);
  });
});
