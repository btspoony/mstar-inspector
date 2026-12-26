
import { describe, expect, mock, test } from "bun:test";
import { REVIEW_EMOJI } from "@mstar-harness/engine/review-qc";
import {
  filterLineCommentFindings,
  isDeterministicReviewValidationRejection,
  isLineCommentSendRefusal,
  parseDiffHunkRanges,
  postLineCommentsWithOctokit,
  PreparedSendRejected,
  PublicationDeadlineSpent,
  recoverLineCommentsWithOctokit,
  renderLineCommentText,
  type PostOctokit,
} from "../../src/pipeline/comment";
import { RecoveryBudgetRefused } from "../../src/contracts/recovery-budget";
import { buildLineCommentBody } from "../../src/pipeline/review-threads";
import { FINDING_BODY_MAX, type ReviewFinding } from "../../src/review/schema";

const SHA = "0123456789abcdef0123456789abcdef01234567";

const AUTH_DIFF = [
  "diff --git a/src/auth.ts b/src/auth.ts",
  "index 1111111..2222222 100644",
  "--- a/src/auth.ts",
  "+++ b/src/auth.ts",
  "@@ -10,3 +10,4 @@ function verify() {",
  " const a = 1;",
  "-old();",
  "+newOne();",
  "+newTwo();",
  " const b = 2;",
  "@@ -30,2 +33,5 @@ function audit() {",
  " const c = 3;",
  "+log(c);",
  "+log2(c);",
  "+log3(c);",
  " const d = 4;",
].join("\n");

const MIXED_DIFF = [
  "diff --git a/src/old-name.ts b/src/new-name.ts",
  "similarity index 90%",
  "rename from src/old-name.ts",
  "rename to src/new-name.ts",
  "index 3333333..4444444 100644",
  "--- a/src/old-name.ts",
  "+++ b/src/new-name.ts",
  "@@ -1,2 +1,3 @@",
  " ctx",
  "-old",
  "+new1",
  "+new2",
  "diff --git a/src/dead.ts b/src/dead.ts",
  "deleted file mode 100644",
  "index 5555555..0000000",
  "--- a/src/dead.ts",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-line1",
  "-line2",
  "diff --git a/assets/logo.png b/assets/logo.png",
  "index 6666666..7777777 100644",
  "Binary files a/assets/logo.png and b/assets/logo.png differ",
  "diff --git a/docs/guide.md b/docs/guide.md",
  "index 8888888..9999999 100644",
  "--- a/docs/guide.md",
  "+++ b/docs/guide.md",
  "@@ -5 +5,2 @@",
  " paragraph",
  "+added sentence",
].join("\n");

function findingAt(path: string | null, lineEnd: number | null, title = "F"): ReviewFinding {
  return {
    mergeClass: "must-fix",
    category: "logic",
    file_path: path,
    line_start: lineEnd,
    line_end: lineEnd,
    title,
    body: `${title} body.`,
  };
}

describe("parseDiffHunkRanges", () => {
  test("multi-hunk file: right-side ranges per hunk, context counted", () => {
    expect(parseDiffHunkRanges(AUTH_DIFF)).toEqual(
      new Map([["src/auth.ts", [[10, 13], [33, 37]]]]),
    );
  });

  test("rename binds the b-side (new) path; deleted and binary files carry no right ranges", () => {
    const ranges = parseDiffHunkRanges(MIXED_DIFF);
    expect(ranges.get("src/new-name.ts")).toEqual([[1, 3]]);
    expect(ranges.has("src/old-name.ts")).toBe(false);
    expect(ranges.has("src/dead.ts")).toBe(false);
    expect(ranges.has("assets/logo.png")).toBe(false);
    expect(ranges.get("docs/guide.md")).toEqual([[5, 6]]);
  });

  test("hunk-body content lines starting with '++' never masquerade as +++ file headers", () => {
    const tricky = [
      "diff --git a/src/tricky.ts b/src/tricky.ts",
      "index 1111111..2222222 100644",
      "--- a/src/tricky.ts",
      "+++ b/src/tricky.ts",
      "@@ -1,1 +1,2 @@",
      " const x = 1;",
      "+++ this is an ADDED content line (prefix + plus content '++ …')",
    ].join("\n");
    expect(parseDiffHunkRanges(tricky)).toEqual(new Map([["src/tricky.ts", [[1, 2]]]]));
  });

  test("new-file hunk (`@@ -0,0 +1,2 @@`) produces the [1,2] right range", () => {
    const empty = [
      "diff --git a/src/new.ts b/src/new.ts",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1,2 @@",
      "+one",
      "+two",
    ].join("\n");
    expect(parseDiffHunkRanges(empty)).toEqual(new Map([["src/new.ts", [[1, 2]]]]));
  });

  test("space-bearing b-side paths ride the UNQUOTED b/ strip and bind (git does not quote plain spaces) (T3-M2 / qc3 F-103)", () => {
    const spaces = [
      "diff --git a/src/space dir/has spaces.ts b/src/space dir/has spaces.ts",
      "index 1111111..2222222 100644",
      "--- a/src/space dir/has spaces.ts",
      "+++ b/src/space dir/has spaces.ts",
      "@@ -1,1 +1,2 @@",
      " const x = 1;",
      "+fixed",
    ].join("\n");
    expect(parseDiffHunkRanges(spaces)).toEqual(
      new Map([["src/space dir/has spaces.ts", [[1, 2]]]]),
    );
  });

  test("C-quoted b-side path whose JSON.parse succeeds unquotes via the best-effort branch (T3-M2 / qc3 F-103)", () => {
    const quoted = [
      'diff --git "a/with\\"quote.ts" "b/with\\"quote.ts"',
      "index 1111111..2222222 100644",
      '--- "a/with\\"quote.ts"',
      '+++ "b/with\\"quote.ts"',
      "@@ -1,1 +1,2 @@",
      " const x = 1;",
      "+fixed",
    ].join("\n");
    expect(parseDiffHunkRanges(quoted).has('b/with"quote.ts')).toBe(true);
  });

  test("unquotable quoted b-side path (octal escapes) keeps the raw quoted path → matches nothing (excluded)", () => {
    const unquotable = [
      "diff --git \"a/h\\303\\251.go\" \"b/h\\303\\251.go\"",
      "index 1111111..2222222 100644",
      "--- \"a/h\\303\\251.go\"",
      "+++ \"b/h\\303\\251.go\"",
      "@@ -1,1 +1,2 @@",
      " const x = 1;",
      "+fixed",
    ].join("\n");
    expect(parseDiffHunkRanges(unquotable).has('"b/h\\303\\251.go"')).toBe(true);
    expect(parseDiffHunkRanges(unquotable).has("h é.go")).toBe(false);
  });

  test("a prefix truncated mid-hunk drops the incomplete trailing hunk while retaining complete earlier hunks", () => {
    const midSecond = AUTH_DIFF.slice(0, AUTH_DIFF.indexOf("+log2(c);"));
    expect(parseDiffHunkRanges(midSecond)).toEqual(new Map([["src/auth.ts", [[10, 13]]]]));

    const midFirst = AUTH_DIFF.slice(0, AUTH_DIFF.indexOf("+newTwo();"));
    expect(parseDiffHunkRanges(midFirst).get("src/auth.ts") ?? []).toEqual([]);
  });
});

describe("line-comment send refusal classifiers", () => {
  const httpError = (status: number) => Object.assign(new Error("Validation Failed"), { status });

  test("deterministic review validation rejection is exactly HTTP 422, including response.status and cause shapes", () => {
    expect(isDeterministicReviewValidationRejection(httpError(422))).toBe(true);
    expect(
      isDeterministicReviewValidationRejection(Object.assign(new Error("Validation Failed"), { response: { status: 422 } })),
    ).toBe(true);
    expect(
      isDeterministicReviewValidationRejection(
        new Error("Request failed", { cause: Object.assign(new Error("Validation Failed"), { status: 422 }) }),
      ),
    ).toBe(true);
  });

  test("5xx, 429, network, timeout and status-less errors are never deterministic rejections", () => {
    for (const status of [500, 502, 503, 429, 400, 404]) {
      expect(isDeterministicReviewValidationRejection(httpError(status))).toBe(false);
    }
    expect(isDeterministicReviewValidationRejection(new Error("ECONNRESET"))).toBe(false);
    expect(
      isDeterministicReviewValidationRejection(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })),
    ).toBe(false);
    expect(
      isDeterministicReviewValidationRejection(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })),
    ).toBe(false);
    expect(isDeterministicReviewValidationRejection(undefined)).toBe(false);
    expect(isDeterministicReviewValidationRejection("no status")).toBe(false);
  });

  test("isLineCommentSendRefusal covers typed pre-send refusals and 422 only", () => {
    expect(isLineCommentSendRefusal(new PreparedSendRejected("target moved"))).toBe(true);
    expect(isLineCommentSendRefusal(new PublicationDeadlineSpent("deadline passed"))).toBe(true);
    expect(isLineCommentSendRefusal(httpError(422))).toBe(true);
    for (const status of [500, 502, 503, 429]) {
      expect(isLineCommentSendRefusal(httpError(status))).toBe(false);
    }
    expect(isLineCommentSendRefusal(new Error("socket hang up"))).toBe(false);
    expect(isLineCommentSendRefusal(undefined)).toBe(false);
  });
});

describe("filterLineCommentFindings", () => {
  test("base layer: no file_path / no line_end / line_end < 1 → excluded when diff evidence exists", () => {
    const findings = [
      findingAt(null, 5, "no-path"),
      findingAt("", 5, "empty-path"),
      findingAt("src/auth.ts", null, "no-line"),
      findingAt("src/auth.ts", 0, "zero-line"),
      findingAt("src/auth.ts", 11, "ok"),
    ];
    expect(filterLineCommentFindings(findings, AUTH_DIFF).map(({ finding }) => finding.title)).toEqual(["ok"]);
  });

  test("no diff evidence → no anchors for any finding", () => {
    const findings = [findingAt("src/auth.ts", 11, "ok")];
    expect(filterLineCommentFindings(findings)).toEqual([]);
    expect(filterLineCommentFindings(findings, undefined)).toEqual([]);
    expect(filterLineCommentFindings(findings, "")).toEqual([]);
  });

  test("hunk layer: b-side exact path match + line_end inside a right-side hunk range (boundaries inclusive)", () => {
    const findings = [
      findingAt("src/auth.ts", 10, "hunk-start"),
      findingAt("src/auth.ts", 13, "hunk-end"),
      findingAt("src/auth.ts", 14, "between-hunks"),
      findingAt("src/auth.ts", 35, "second-hunk"),
      findingAt("src/auth.ts", 100, "outside"),
      findingAt("src/other.ts", 11, "absent-path"),
      findingAt("src/old-name.ts", 2, "a-side-only"),
      findingAt("src/new-name.ts", 2, "renamed-hit"),
    ];
    expect(filterLineCommentFindings(findings, `${AUTH_DIFF}\n${MIXED_DIFF}`).map(({ finding }) => finding.title)).toEqual([
      "hunk-start",
      "hunk-end",
      "second-hunk",
      "renamed-hit",
    ]);
  });

  test("deleted and binary files have no right hunks → excluded", () => {
    const findings = [findingAt("src/dead.ts", 1, "deleted"), findingAt("assets/logo.png", 1, "binary")];
    expect(filterLineCommentFindings(findings, MIXED_DIFF)).toEqual([]);
  });

  test("unavailable diff fails closed: no anchor without diff evidence", () => {
    const findings = [findingAt("src/auth.ts", 100, "outside-hunk")];
    expect(filterLineCommentFindings(findings)).toEqual([]);
    expect(filterLineCommentFindings(findings, AUTH_DIFF)).toEqual([]);
  });

  test("a truncated diff prefix proves only the hunks it contains", () => {
    const truncated = AUTH_DIFF.slice(0, AUTH_DIFF.indexOf("@@ -30"));
    const findings = [
      findingAt("src/auth.ts", 10, "first-hunk-start"),
      findingAt("src/auth.ts", 13, "first-hunk-end"),
      findingAt("src/auth.ts", 35, "second-hunk"),
    ];
    expect(filterLineCommentFindings(findings, AUTH_DIFF).map(({ finding }) => finding.title)).toEqual([
      "first-hunk-start",
      "first-hunk-end",
      "second-hunk",
    ]);
    expect(filterLineCommentFindings(findings, truncated).map(({ finding }) => finding.title)).toEqual([
      "first-hunk-start",
      "first-hunk-end",
    ]);
  });

  test("multi-line range: both endpoints inside ONE right hunk survive; cross-hunk or non-ascending ranges fall back to the single-line anchor", () => {
    const ranged = (start: number | null, end: number): ReviewFinding => ({
      ...findingAt("src/auth.ts", end, "range-" + String(start) + "-" + String(end)),
      line_start: start,
      line_end: end,
    });
    const findings = [
      ranged(11, 13),
      ranged(10, 13),
      ranged(13, 13),
      ranged(9, 13),
      ranged(12, 35),
      ranged(null, 13),
    ];
    expect(filterLineCommentFindings(findings, AUTH_DIFF).map(({ finding, lineStart }) => [finding.title, lineStart])).toEqual([
      ["range-11-13", 11],
      ["range-10-13", 10],
      ["range-13-13", null],
      ["range-9-13", null],
      ["range-12-35", null],
      ["range-null-13", null],
    ]);
  });

  test("deleted and binary files stay excluded even when the finding carries a range", () => {
    const findings = [
      { ...findingAt("src/dead.ts", 2, "deleted"), line_start: 1, line_end: 2 },
      { ...findingAt("assets/logo.png", 2, "binary"), line_start: 1, line_end: 2 },
    ];
    expect(filterLineCommentFindings(findings, MIXED_DIFF)).toEqual([]);
  });

  test("a truncated prefix excludes findings in the incomplete trailing hunk and keeps complete-hunk findings", () => {
    const truncated = AUTH_DIFF.slice(0, AUTH_DIFF.indexOf("+log2(c);"));
    const findings = [
      findingAt("src/auth.ts", 10, "first-hunk-start"),
      findingAt("src/auth.ts", 13, "first-hunk-end"),
      findingAt("src/auth.ts", 33, "incomplete-hunk-start"),
      findingAt("src/auth.ts", 35, "incomplete-hunk-line"),
    ];
    expect(filterLineCommentFindings(findings, truncated).map(({ finding }) => finding.title)).toEqual([
      "first-hunk-start",
      "first-hunk-end",
    ]);
  });
});

describe("renderLineCommentText (the LineIntent.body payload — marker appended at send)", () => {
  test("title + merge-class tag + body, marker-LESS (the trusted thread marker rides §7.5 buildLineCommentBody)", () => {
    const body = renderLineCommentText(findingAt("src/auth.ts", 21, "Fractional expiry"));
    expect(body).toBe(
      `**Fractional expiry** · ${REVIEW_EMOJI["must-fix"]} must-fix\n\nFractional expiry body.`,
    );
    expect(body).not.toContain("mstar-inspector:");
  });

  test("assembled text clamps to FINDING_BODY_MAX (title+tag+body can exceed the per-field clamps)", () => {
    const head = `**big** · ${REVIEW_EMOJI["must-fix"]} must-fix\n\n`;
    const oversized = findingAt("src/auth.ts", 21, "big");
    oversized.body = "x".repeat(FINDING_BODY_MAX);
    const body = renderLineCommentText(oversized);
    expect(body).toBe(`${head}${"x".repeat(FINDING_BODY_MAX - head.length - 1)}…`);
    expect(body).toHaveLength(FINDING_BODY_MAX);
  });

  test("a suggestion fence wholly inside the budget is kept verbatim", () => {
    const body = "Prose before.\n\n  ```suggestion\nconst x = 1;\n  ```\n\nProse after.";
    const finding = findingAt("src/auth.ts", 21, "Fence inside");
    finding.body = body;
    expect(renderLineCommentText(finding)).toBe(
      `**Fence inside** · ${REVIEW_EMOJI["must-fix"]} must-fix\n\n${body}`,
    );
  });

  test("a fence straddling FINDING_BODY_MAX is dropped whole and the prose kept", () => {
    const head = `**Straddle** · ${REVIEW_EMOJI["must-fix"]} must-fix\n\n`;
    const fence = "```suggestion\nconst x = 1;\n```";
    const pad = FINDING_BODY_MAX - 25 - head.length - 2;
    const finding = findingAt("src/auth.ts", 21, "Straddle");
    finding.body = `${"A".repeat(pad)}\n\n${fence}\n\nafter`;
    const result = renderLineCommentText(finding);
    expect(result).toBe(`${head}${"A".repeat(pad)}\n\n\nafter`);
    expect(result).not.toContain("```");
    expect(result.length).toBeLessThanOrEqual(FINDING_BODY_MAX);
  });

  test("a fence-only body falls back to the title/tag line — no fence, no ellipsis", () => {
    const finding = findingAt("src/auth.ts", 21, "Fence only");
    finding.body = `\`\`\`suggestion\n${"const x = 1;\n".repeat(400)}\`\`\``;
    const result = renderLineCommentText(finding);
    expect(result).toBe(`**Fence only** · ${REVIEW_EMOJI["must-fix"]} must-fix`);
    expect(result).not.toContain("```");
    expect(result).not.toContain("…");
  });

  test("only the fence straddling the budget is dropped; a wholly-inside fence and the prose survive", () => {
    const head = `**Many** · ${REVIEW_EMOJI["must-fix"]} must-fix\n\n`;
    const kept = "```suggestion\nconst keep = true;\n```";
    const big = `\`\`\`suggestion\n${"const y = 2;\n".repeat(300)}\`\`\``;
    const finding = findingAt("src/auth.ts", 21, "Many");
    finding.body = `${kept}\n\n${"A".repeat(100)}\n\n${big}\n\ntail`;
    const result = renderLineCommentText(finding);
    expect(result).toBe(`${head}${kept}\n\n${"A".repeat(100)}\n\n\ntail`);
    expect(result.split("```suggestion").length - 1).toBe(1);
    expect(result).not.toContain("const y = 2;");
  });

  test("an unclosed suggestion fence under the budget is dropped before the marker is appended (QC R1)", () => {
    const finding = findingAt("src/auth.ts", 21, "Unclosed");
    finding.body = "Move this before the check.\n\n```suggestion\nconst x = 1;";
    const text = renderLineCommentText(finding);
    expect(text).toBe(`**Unclosed** · ${REVIEW_EMOJI["must-fix"]} must-fix\n\nMove this before the check.\n\n`);
    const sent = buildLineCommentBody({
      body: text,
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      associationId: "11111111-2222-4333-8444-555555555555",
    });
    expect(sent).not.toContain("```");
    expect(sent.trimEnd().endsWith(
      "<!-- mstar-inspector:thread:v1 publication=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee association=11111111-2222-4333-8444-555555555555 -->",
    )).toBe(true);
  });

  test("the §7.5 intent body builder strips forged markers and appends the trusted thread marker", async () => {
    const forged = `model text\n<!-- mstar-inspector:thread:v1 publication=00000000-0000-4000-8000-000000000000 association=00000000-0000-4000-8000-000000000001 -->`;
    const body = buildLineCommentBody({
      body: forged,
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      associationId: "11111111-2222-4333-8444-555555555555",
    });
    expect(body.split("mstar-inspector:thread:v1").length - 1).toBe(1);
    expect(body.trimEnd().endsWith(
      "<!-- mstar-inspector:thread:v1 publication=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee association=11111111-2222-4333-8444-555555555555 -->",
    )).toBe(true);
  });
});


type PullsCalls = {
  createReviewParams?: Record<string, unknown>;
  listCommentsForReviewParams?: Record<string, unknown>;
};

function mockPullsOctok(options: {
  createReviewError?: unknown;
  omitCreateReview?: boolean;
  createReviewResponse?: unknown;
  listCommentsForReviewError?: unknown;
  listCommentsForReviewResponse?: unknown;
}): { calls: PullsCalls; octokit: PostOctokit } {
  const calls: PullsCalls = {};
  const octokit: PostOctokit = {
    paginate: mock(async (): Promise<never> => {
      throw new Error("unexpected: the line-comments path never paginates issue comments");
    }),
    rest: {
      issues: {
        listComments: mock(async () => {
          throw new Error("unexpected: issues surface unused");
        }),
        updateComment: mock(async () => {
          throw new Error("unexpected: issues surface unused");
        }),
        createComment: mock(async () => {
          throw new Error("unexpected: issues surface unused");
        }),
      },
      pulls: {
        ...(options.omitCreateReview
          ? {}
          : {
              createReview: mock(async (params: Record<string, unknown>) => {
                calls.createReviewParams = params;
                if (options.createReviewError) throw options.createReviewError;
                return options.createReviewResponse ?? {};
              }),
            }),
        listCommentsForReview: mock(
          async (params: Record<string, unknown>): Promise<{
            data: Array<{ id?: unknown; path?: unknown; line?: unknown; original_line?: unknown; body?: unknown }>;
          }> => {
            calls.listCommentsForReviewParams = params;
            if (options.listCommentsForReviewError) throw options.listCommentsForReviewError;
            return (options.listCommentsForReviewResponse ?? { data: [] }) as {
              data: Array<{ id?: unknown; path?: unknown; line?: unknown; original_line?: unknown; body?: unknown }>;
            };
          },
        ),
      },
    },
  };
  return { calls, octokit };
}

describe("postLineCommentsWithOctokit (intent-prepared request-body pin, §7.7 step 10)", () => {
  const PUBLICATION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const intents = [
    {
      associationId: "11111111-2222-4333-8444-555555555555",
      findingRowId: "22222222-3333-4444-8555-666666666666",
      publicationId: PUBLICATION,
      scope: { appId: "app", installationId: 1, owner: "acme", repo: "widgets", prNumber: 42 },
      originalSha: SHA,
      round: 2,
      path: "src/auth.ts",
      line: 21,
      body: `**First** · ${REVIEW_EMOJI["must-fix"]} must-fix\n\nFirst body.`,
      bodySha256: "digest-1",
    },
    {
      associationId: "33333333-4444-4555-8666-777777777777",
      findingRowId: "44444444-5555-4666-8777-888888888888",
      publicationId: PUBLICATION,
      scope: { appId: "app", installationId: 1, owner: "acme", repo: "widgets", prNumber: 42 },
      originalSha: SHA,
      round: 2,
      path: "src/auth.ts",
      line: 33,
      body: `**Second** · ${REVIEW_EMOJI.nit} nit\n\nSecond body.`,
      bodySha256: "digest-2",
    },
  ];
  const input = {
    installationId: 1,
    owner: "acme",
    repo: "widgets",
    prNumber: 42,
    headSha: SHA,
    round: 2,
    publicationId: PUBLICATION,
    intents,
  };
  const echoResponse = {
    data: {
      id: 55,
      comments: [
        { id: 301, path: "src/auth.ts", line: 21 },
        { id: 302, path: "src/auth.ts", line: 33 },
      ],
    },
  };

  test("ONE createReview: commit_id pinned, event COMMENT, line-batch marker body, per-intent path/side/line/marker body", async () => {
    const { calls, octokit } = mockPullsOctok({ createReviewResponse: echoResponse });
    const result = await postLineCommentsWithOctokit(octokit, input);

    expect(calls.createReviewParams).toEqual({
      owner: "acme",
      repo: "widgets",
      pull_number: 42,
      commit_id: SHA,
      event: "COMMENT",
      body: "mstar-inspector line comments · round 2 · 0123456\n<!-- mstar-inspector:line-batch:v1 publication=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee -->",
      comments: [
        {
          path: "src/auth.ts",
          side: "RIGHT",
          line: 21,
          body: `**First** · ${REVIEW_EMOJI["must-fix"]} must-fix\n\nFirst body.\n\n<!-- mstar-inspector:thread:v1 publication=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee association=11111111-2222-4333-8444-555555555555 -->`,
        },
        {
          path: "src/auth.ts",
          side: "RIGHT",
          line: 33,
          body: `**Second** · ${REVIEW_EMOJI.nit} nit\n\nSecond body.\n\n<!-- mstar-inspector:thread:v1 publication=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee association=33333333-4444-4555-8666-777777777777 -->`,
        },
      ],
    });
    expect(result).toEqual({
      posted: [
        { associationId: "11111111-2222-4333-8444-555555555555", commentId: 301, path: "src/auth.ts", line: 21 },
        { associationId: "33333333-4444-4555-8666-777777777777", commentId: 302, path: "src/auth.ts", line: 33 },
      ],
      ambiguous: [],
      captured: true,
      reviewId: 55,
    });
    expect(calls.listCommentsForReviewParams).toBeUndefined();
  });

  test("comments-less create response: the review's comments connection is read once and maps both ids", async () => {
    const { calls, octokit } = mockPullsOctok({
      createReviewResponse: { data: { id: 55 } },
      listCommentsForReviewResponse: {
        data: [
          { id: 301, path: "src/auth.ts", line: 21 },
          { id: 302, path: "src/auth.ts", line: 33 },
        ],
      },
    });
    const result = await postLineCommentsWithOctokit(octokit, input);

    expect(calls.listCommentsForReviewParams).toEqual({
      owner: "acme",
      repo: "widgets",
      pull_number: 42,
      review_id: 55,
      per_page: 100,
    });
    expect(result).toEqual({
      posted: [
        { associationId: "11111111-2222-4333-8444-555555555555", commentId: 301, path: "src/auth.ts", line: 21 },
        { associationId: "33333333-4444-4555-8666-777777777777", commentId: 302, path: "src/auth.ts", line: 33 },
      ],
      ambiguous: [],
      captured: true,
      reviewId: 55,
    });
  });

  test("the review's comments connection reports null line/original_line — the marker maps every intent", async () => {
    const marked = (intent: (typeof intents)[number], id: number) => ({
      id,
      path: intent.path,
      line: null,
      original_line: null,
      side: null,
      body: buildLineCommentBody({
        body: intent.body,
        publicationId: PUBLICATION,
        associationId: intent.associationId,
      }),
    });
    const { octokit } = mockPullsOctok({
      createReviewResponse: { data: { id: 55 } },
      listCommentsForReviewResponse: { data: [marked(intents[0]!, 301), marked(intents[1]!, 302)] },
    });
    expect(await postLineCommentsWithOctokit(octokit, input)).toEqual({
      posted: [
        { associationId: "11111111-2222-4333-8444-555555555555", commentId: 301, path: "src/auth.ts", line: 21 },
        { associationId: "33333333-4444-4555-8666-777777777777", commentId: 302, path: "src/auth.ts", line: 33 },
      ],
      ambiguous: [],
      captured: true,
      reviewId: 55,
    });
  });

  test("an unmarked comment still maps through the row anchor (line or original_line)", async () => {
    const { octokit } = mockPullsOctok({
      createReviewResponse: { data: { id: 55 } },
      listCommentsForReviewResponse: {
        data: [
          { id: 301, path: "src/auth.ts", line: null, original_line: 21, body: "**First** · must-fix" },
          { id: 302, path: "src/auth.ts", line: 33, body: "**Second** · nit" },
        ],
      },
    });
    const result = await postLineCommentsWithOctokit(octokit, input);
    expect(result.posted.map((p) => [p.associationId, p.commentId])).toEqual([
      ["11111111-2222-4333-8444-555555555555", 301],
      ["33333333-4444-4555-8666-777777777777", 302],
    ]);
    expect(result.captured).toBe(true);
  });

  test("an unknown marker never fabricates a mapping and never falls back to the anchor", async () => {
    const stranger = buildLineCommentBody({
      body: "somebody else's comment",
      publicationId: PUBLICATION,
      associationId: "99999999-aaaa-4bbb-8ccc-dddddddddddd",
    });
    const { octokit } = mockPullsOctok({
      createReviewResponse: { data: { id: 55 } },
      listCommentsForReviewResponse: {
        data: [{ id: 301, path: "src/auth.ts", line: 21, original_line: 21, body: stranger }],
      },
    });
    const result = await postLineCommentsWithOctokit(octokit, input);
    expect(result.posted).toEqual([]);
    expect(result.ambiguous).toEqual(["src/auth.ts:21", "src/auth.ts:33"]);
    expect(result.captured).toBe(false);
  });

  test("a duplicated marker is ambiguous, never two ids for one association", async () => {
    const duplicated = buildLineCommentBody({
      body: intents[0]!.body,
      publicationId: PUBLICATION,
      associationId: intents[0]!.associationId,
    });
    const { octokit } = mockPullsOctok({
      createReviewResponse: { data: { id: 55 } },
      listCommentsForReviewResponse: {
        data: [
          { id: 301, path: "src/auth.ts", line: null, original_line: null, body: duplicated },
          { id: 302, path: "src/auth.ts", line: null, original_line: null, body: duplicated },
        ],
      },
    });
    const result = await postLineCommentsWithOctokit(octokit, input);
    expect(result.posted).toEqual([]);
    expect(result.ambiguous).toEqual(["src/auth.ts:21", "src/auth.ts:33"]);
    expect(result.captured).toBe(false);
  });

  test("an unreadable comments connection is never fatal: capture stays false and the review id is still reported", async () => {
    const { calls, octokit } = mockPullsOctok({
      createReviewResponse: { data: { id: 55 } },
      listCommentsForReviewError: Object.assign(new Error("Not Found"), { status: 404 }),
    });
    const result = await postLineCommentsWithOctokit(octokit, input);

    expect(calls.listCommentsForReviewParams).toBeDefined();
    expect(result).toEqual({ posted: [], ambiguous: [], captured: false, reviewId: 55 });
  });

  test("a malformed comments connection (non-array data) is a failed capture, not a crash", async () => {
    const { octokit } = mockPullsOctok({
      createReviewResponse: { data: { id: 55 } },
      listCommentsForReviewResponse: { data: null },
    });
    expect(await postLineCommentsWithOctokit(octokit, input)).toEqual({
      posted: [],
      ambiguous: [],
      captured: false,
      reviewId: 55,
    });
  });

  test("empty intent set → zero API calls", async () => {
    const { calls, octokit } = mockPullsOctok({});
    await postLineCommentsWithOctokit(octokit, { ...input, intents: [] });
    expect(calls.createReviewParams).toBeUndefined();
  });

  test("a non-unique path+line echo is ambiguous — never fabricated (§7.7 capture)", async () => {
    const duplicated = {
      data: {
        id: 55,
        comments: [
          { id: 301, path: "src/auth.ts", line: 21 },
          { id: 302, path: "src/auth.ts", line: 21 },
        ],
      },
    };
    const { octokit } = mockPullsOctok({ createReviewResponse: duplicated });
    const result = await postLineCommentsWithOctokit(octokit, input);
    expect(result.posted).toHaveLength(0);
    expect(result.ambiguous).toEqual(["src/auth.ts:21", "src/auth.ts:33"]);
    expect(result.captured).toBe(false);
  });

  test("missing pulls.createReview surface → named error (the consumer catch logs fallback)", async () => {
    const { octokit } = mockPullsOctok({ omitCreateReview: true });
    await expect(postLineCommentsWithOctokit(octokit, input)).rejects.toThrow(/missing rest\.pulls\.createReview/);
  });

  test("createReview rejection propagates (422 position validation / network — the consumer owns fallback)", async () => {
    const unprocessable = Object.assign(new Error("Validation Failed"), { status: 422 });
    const { octokit } = mockPullsOctok({ createReviewError: unprocessable });
    await expect(postLineCommentsWithOctokit(octokit, input)).rejects.toThrow("Validation Failed");
  });

  test("single-line intent: the comment object carries exactly path/side/line/body — no start_line key", async () => {
    const { calls, octokit } = mockPullsOctok({ createReviewResponse: echoResponse });
    await postLineCommentsWithOctokit(octokit, input);
    const comments = calls.createReviewParams!.comments as Record<string, unknown>[];
    expect(comments.map((comment) => Object.keys(comment).sort())).toEqual([
      ["body", "line", "path", "side"],
      ["body", "line", "path", "side"],
    ]);
    expect(comments.map(({ path, side, line }) => ({ path, side, line }))).toEqual([
      { path: "src/auth.ts", side: "RIGHT", line: 21 },
      { path: "src/auth.ts", side: "RIGHT", line: 33 },
    ]);
    expect(comments.every((comment) => typeof comment.body === "string" && comment.body.length > 0)).toBe(true);
  });

  test("a real range rides as start_line + start_side RIGHT alongside the anchored line", async () => {
    const { calls, octokit } = mockPullsOctok({ createReviewResponse: echoResponse });
    await postLineCommentsWithOctokit(octokit, {
      ...input,
      intents: [
        { ...intents[0]!, lineStart: 19, line: 21 },
        { ...intents[1]!, lineStart: 33, line: 37 },
      ],
    });
    const comments = calls.createReviewParams!.comments as Record<string, unknown>[];
    expect(
      comments.map(({ path, side, line, start_line, start_side }) => ({ path, side, line, start_line, start_side })),
    ).toEqual([
      { path: "src/auth.ts", side: "RIGHT", line: 21, start_line: 19, start_side: "RIGHT" },
      { path: "src/auth.ts", side: "RIGHT", line: 37, start_line: 33, start_side: "RIGHT" },
    ]);
  });

  test("a non-ascending range never rides the wire (GitHub range shape is start < line)", async () => {
    const { calls, octokit } = mockPullsOctok({ createReviewResponse: echoResponse });
    await postLineCommentsWithOctokit(octokit, { ...input, intents: [{ ...intents[0]!, lineStart: 21, line: 21 }] });
    const [comment] = calls.createReviewParams!.comments as Record<string, unknown>[];
    expect(comment === undefined ? null : "start_line" in comment).toBe(false);
  });

  test("a mixed truncated batch sends only the finding anchored in a complete hunk", async () => {
    const truncated = AUTH_DIFF.slice(0, AUTH_DIFF.indexOf("+log2(c);"));
    const anchors = filterLineCommentFindings(
      [findingAt("src/auth.ts", 13, "complete"), findingAt("src/auth.ts", 35, "incomplete")],
      truncated,
    );
    expect(anchors.map(({ finding }) => finding.title)).toEqual(["complete"]);
    const batchIntents = anchors.map(({ finding, lineStart }, index) => ({
      ...intents[0]!,
      associationId: `11111111-2222-4333-8444-55555555555${index}`,
      findingRowId: `22222222-3333-4444-8555-66666666666${index}`,
      path: finding.file_path!,
      line: finding.line_end!,
      ...(lineStart === null ? {} : { lineStart }),
    }));
    const { calls, octokit } = mockPullsOctok({ createReviewResponse: echoResponse });
    await postLineCommentsWithOctokit(octokit, { ...input, intents: batchIntents });
    const comments = calls.createReviewParams!.comments as Array<Record<string, unknown>>;
    expect(comments.map(({ path, line }) => ({ path, line }))).toEqual([{ path: "src/auth.ts", line: 13 }]);
    expect("start_line" in comments[0]!).toBe(false);
  });

  test("an all-invalid truncated batch produces no intents and makes zero line-comment API calls", async () => {
    const truncated = AUTH_DIFF.slice(0, AUTH_DIFF.indexOf("+log2(c);"));
    const anchors = filterLineCommentFindings([findingAt("src/auth.ts", 35, "incomplete-only")], truncated);
    expect(anchors).toEqual([]);
    const { calls, octokit } = mockPullsOctok({ createReviewResponse: echoResponse });
    await postLineCommentsWithOctokit(octokit, { ...input, intents: [] });
    expect(calls.createReviewParams).toBeUndefined();
  });
});

describe("recoverLineCommentsWithOctokit (read-only discovery readback, §7.9a condition 2)", () => {
  const publicationId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const input = {
    installationId: 1,
    owner: "acme",
    repo: "widgets",
    prNumber: 42,
    headSha: SHA,
    round: 2,
    publicationId,
    intents: [
      {
        associationId: "11111111-2222-4333-8444-555555555555",
        findingRowId: "22222222-3333-4444-8555-666666666666",
        publicationId,
        scope: { appId: "app", installationId: 1, owner: "acme", repo: "widgets", prNumber: 42 },
        originalSha: SHA,
        round: 2,
        path: "src/auth.ts",
        line: 21,
        body: "body",
        bodySha256: "digest-1",
      },
    ],
  };

  function octokitFailingWith(error: unknown): PostOctokit {
    return {
      paginate: mock(async () => {
        throw error;
      }),
      rest: {
        pulls: {
          listReviews: mock(async () => ({ data: [] })),
          listCommentsForReview: mock(async () => ({ data: [] })),
        },
      },
    } as unknown as PostOctokit;
  }

  test("a request-budget refusal reports its own reason, not a read failure", async () => {
    const refusal = Object.assign(new Error("Request failed"), {
      cause: new RecoveryBudgetRefused("recovery request budget exhausted"),
    });
    const result = await recoverLineCommentsWithOctokit(octokitFailingWith(refusal), input, "acme[bot]");
    expect(result).toMatchObject({ captured: false, posted: [], failure: "budget-refused" });
  });

  test("an ordinary failed read stays a readback-scope", async () => {
    const result = await recoverLineCommentsWithOctokit(octokitFailingWith(new Error("502")), input, "acme[bot]");
    expect(result.failure).toBe("readback-scope");
  });
});
