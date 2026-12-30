import { describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

const {
  decodeWorkflowInput,
  expandNumstatChangedPaths,
  parseFullDiffChangedPaths,
  resolvePrChangedPaths,
  sanitizeChangedPaths,
} = await import("../../src/pipeline/review-attempt-execution");

describe("parseFullDiffChangedPaths", () => {
  test("parses diff --git, renames, C-quoted paths, binary/mode-only files and excludes /dev/null", () => {
    const diff = [
      "diff --git a/src/auth.ts b/src/auth.ts",
      "--- a/src/auth.ts",
      "+++ b/src/auth.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/old name.ts b/new name.ts",
      "similarity index 100%",
      "rename from old name.ts",
      "rename to new name.ts",
      'diff --git "a/ren\\tamed.txt" "b/ren\\tamed.txt"',
      "new file mode 100644",
      "Binary files /dev/null and b/ren\tamed.txt differ",
      "diff --git a/docs/readme.md b/docs/readme.md",
      "index 1111111..2222222 100644",
      "--- a/docs/readme.md",
      "+++ b/docs/readme.md",
      "diff --git a/scripts/run.sh b/scripts/run.sh",
      "old mode 100644",
      "new mode 100755",
      "diff --git a/removed.ts b/removed.ts",
      "deleted file mode 100644",
      "--- a/removed.ts",
      "+++ /dev/null",
    ].join("\n");
    const paths = sanitizeChangedPaths(parseFullDiffChangedPaths(diff));
    expect(paths).toEqual([
      "src/auth.ts",
      "new name.ts",
      "old name.ts",
      "ren\tamed.txt",
      "docs/readme.md",
      "scripts/run.sh",
      "removed.ts",
    ]);
  });

  test("ignores hunk content lines that look like file headers", () => {
    const diff = [
      "diff --git a/src/auth.ts b/src/auth.ts",
      "--- a/src/auth.ts",
      "+++ b/src/auth.ts",
      "@@ -1,2 +1,2 @@",
      "--- not-a-path",
      "+++ not-a-path",
    ].join("\n");
    const paths = sanitizeChangedPaths(parseFullDiffChangedPaths(diff));
    expect(paths).toEqual(["src/auth.ts"]);
    expect(paths).not.toContain("not-a-path");
  });

  test("decodes octal C-quoted UTF-8 paths", () => {
    const diff = [
      'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
      "--- /dev/null",
      '+++ "b/caf\\303\\251.txt"',
    ].join("\n");
    expect(sanitizeChangedPaths(parseFullDiffChangedPaths(diff))).toEqual(["café.txt"]);
  });

  test("decodes C-quoted \\a, \\b, \\f and \\v escapes", () => {
    const diff = [
      'diff --git "a/esc\\a\\b\\f\\v.txt" "b/esc\\a\\b\\f\\v.txt"',
      "--- /dev/null",
      '+++ "b/esc\\a\\b\\f\\v.txt"',
    ].join("\n");
    expect(sanitizeChangedPaths(parseFullDiffChangedPaths(diff))).toEqual(["esc\u0007\u0008\u000c\u000b.txt"]);
  });
});

describe("expandNumstatChangedPaths and sanitizeChangedPaths", () => {
  test("expands braced and plain renames", () => {
    expect(
      expandNumstatChangedPaths([
        "1\t1\tsrc/{old => new}/file.ts",
        "2\t0\tsrc/a.ts => src/b.ts",
        "3\t1\tdocs/guide.md",
      ]),
    ).toEqual(["src/old/file.ts", "src/new/file.ts", "src/a.ts", "src/b.ts", "docs/guide.md"]);
  });

  test("drops blank/multiline/dev-null, dedupes and bounds", () => {
    expect(
      sanitizeChangedPaths(["src/a.ts", "src/a.ts", "", "  ", "a\nb", "/dev/null", "src/b.ts"]),
    ).toEqual(["src/a.ts", "src/b.ts"]);
  });
});

describe("resolvePrChangedPaths — >2 MiB fallbacks", () => {
  test("full-diff parse wins when available", () => {
    expect(
      resolvePrChangedPaths({
        parsedFullPaths: ["src/a.ts"],
        sinceSha: "b".repeat(40),
        lineCommentDiffPrefix: undefined,
        numstatLines: ["1\t0\tREADME.md"],
      }),
    ).toEqual(["src/a.ts"]);
  });

  test("no increment base falls back to expanded numstat lines", () => {
    expect(
      resolvePrChangedPaths({
        parsedFullPaths: undefined,
        sinceSha: null,
        lineCommentDiffPrefix: "diff --git a/ignored.ts b/ignored.ts",
        numstatLines: ["1\t1\tsrc/{old => new}/file.ts", "2\t0\tREADME.md"],
      }),
    ).toEqual(["src/old/file.ts", "src/new/file.ts", "README.md"]);
  });

  test("incremental round unions the bounded prefix paths with incremental numstat lines", () => {
    expect(
      resolvePrChangedPaths({
        parsedFullPaths: undefined,
        sinceSha: "b".repeat(40),
        lineCommentDiffPrefix: [
          "diff --git a/src/auth.ts b/src/auth.ts",
          "--- a/src/auth.ts",
          "+++ b/src/auth.ts",
        ].join("\n"),
        numstatLines: ["2\t0\tsrc/auth.ts", "1\t0\tREADME.md"],
      }),
    ).toEqual(["src/auth.ts", "README.md"]);
  });

  test("drops an incomplete trailing prefix line before parsing", () => {
    expect(
      resolvePrChangedPaths({
        parsedFullPaths: undefined,
        sinceSha: "b".repeat(40),
        lineCommentDiffPrefix: [
          "diff --git a/src/auth.ts b/src/auth.ts",
          "--- a/src/auth.ts",
          "+++ b/src/au",
        ].join("\n"),
        numstatLines: [],
      }),
    ).toEqual(["src/auth.ts"]);
  });
});

describe("decodeWorkflowInput — prChangedPaths and ciStatus", () => {
  const PAYLOAD = {
    botRef: { appId: "app-1", botId: "bot-1" },
    targetId: "target-1",
    installation_id: 1,
    owner: "acme",
    repo: "widgets",
    pr_number: 7,
    head_sha: "a".repeat(40),
  } as never;
  const EXPECT = { attemptId: "attempt-1", payload: PAYLOAD, deadlineMs: 5000, reviewedHeadSha: "a".repeat(40) };
  const snapshot = (preparedExtra: Record<string, unknown> = {}) =>
    JSON.stringify({
      version: 1,
      ref: { attemptId: "attempt-1", payload: PAYLOAD, deadlineMs: 5000 },
      prepared: {
        headSha: "a".repeat(40),
        runnerDeadlineMs: 5000,
        diffText: "",
        targets: [],
        catalogExcluded: [],
        budgetExcluded: [],
        ...preparedExtra,
      },
    });

  test("round-trips valid optional fields and leaves absent fields absent", () => {
    const legacy = decodeWorkflowInput(snapshot(), EXPECT);
    expect(legacy).not.toBeNull();
    expect("prChangedPaths" in legacy!.prepared).toBe(false);
    expect("ciStatus" in legacy!.prepared).toBe(false);

    const decoded = decodeWorkflowInput(
      snapshot({ prChangedPaths: ["src/a.ts", "README.md"], ciStatus: "green" }),
      EXPECT,
    );
    expect(decoded).not.toBeNull();
    expect(decoded!.prepared.prChangedPaths).toEqual(["src/a.ts", "README.md"]);
    expect(decoded!.prepared.ciStatus).toBe("green");
  });

  test("refuses malformed optional fields", () => {
    for (const prChangedPaths of ["src/a.ts", ["a\nb"], [""], [1], {}]) {
      expect(decodeWorkflowInput(snapshot({ prChangedPaths }), EXPECT)).toBeNull();
    }
    for (const ciStatus of ["bogus", 1, null]) {
      expect(decodeWorkflowInput(snapshot({ ciStatus }), EXPECT)).toBeNull();
    }
  });
});
