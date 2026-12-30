
import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import {
  CALIBRATION_STATUSES,
  REVIEW_EMOJI,
  SCORING_V2_CALIBRATION_STATUS,
  SCORING_V2_SCORE_VERSION,
  renderReviewMarkdown,
} from "@mstar-harness/engine/review-qc";
import type { ReportDoc } from "../../packages/shared/src/report-wire";
import {
  buildDashboardPrUrl,
  buildDegradedBody,
  buildPreparedDegradedBody,
  buildPreparedReviewBody,
  buildPublicationMarker,
  buildRevalidatedSection,
  buildRerunBadgeUrl,
  buildReviewBody,
  CLOSURE_MAX_ROWS,
  createReviewCommenter,
  DEGRADED_EXCERPT_LIMIT,
  dispatchFactOfSendFailure,
  findDegradedComment,
  findDegradedComments,
  findReviewComment,
  parseDegradedRound,
  parsePublicationMarker,
  parseReviewRound,
  planDegradedUpsert,
  planUpsert,
  planReviewUpsertWithOctokit,
  postPreparedDegradedWithOctokit,
  postPreparedReviewWithOctokit,
  PublicationAuthorityUnavailable,
  PublicationDeadlineSpent,
  PublicationDispatchDrift,
  PreparedSendRejected,
  deleteDegradedCommentWithOctokit,
  resolveDashboardPrUrlForScope,
  REVIEW_BODY_LIMIT,
  safeDeploymentMode,
  SUMMARY_MD_LIMIT,
  truncateSummary,
  type ClosureCoverage,
  type ClosureRow,
  type CommenterFetch,
  type PostOctokit,
  type RerunBadge,
} from "../../src/pipeline/comment";
import { FINDING_BODY_MAX, type ReviewFinding, type ReviewOutput } from "../../src/review/schema";
import type { D1Like } from "../../src/store/types";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { PUBLIC_ORIGIN_KEY } from "../../src/dashboard/runtime-config-store";
import type { Scope } from "../../packages/shared/src/recheck-wire";
import { testAppPem } from "../helpers/rsa-key";
import { sha256Hex } from "../../src/pipeline/review-threads";
import {
  createSeededTestD1,
  TEST_APP_ID,
  TEST_OWNER,
  TEST_PR_NUMBER,
  TEST_REPO,
} from "../helpers/consumer-fixtures";
import type { TestD1 } from "../store/helpers";

function finding(mergeClass: ReviewFinding["mergeClass"], title: string): ReviewFinding {
  return {
    mergeClass,
    category: "bug",
    file_path: "src/auth.ts",
    line_start: 21,
    line_end: 21,
    title,
    body: `\`${title}\` body.`,
  };
}

describe("truncateSummary", () => {
  test("keeps summaries at or under the 8000-char budget verbatim", () => {
    expect(truncateSummary("short")).toBe("short");
    expect(truncateSummary("x".repeat(SUMMARY_MD_LIMIT))).toHaveLength(SUMMARY_MD_LIMIT);
  });

  test("truncates over-budget summaries to the 8000-char budget", () => {
    const long = "x".repeat(SUMMARY_MD_LIMIT + 100);
    const truncated = truncateSummary(long);
    expect(truncated.length).toBe(SUMMARY_MD_LIMIT);
    expect(truncated.startsWith("x".repeat(SUMMARY_MD_LIMIT - 1))).toBe(true);
    expect(truncated.endsWith("…")).toBe(true);
  });

  test("a cut between the halves of an emoji at the budget edge posts readable text", () => {
    const narrative = `${"x".repeat(SUMMARY_MD_LIMIT - 2)}😀${"y".repeat(200)}`;
    const truncated = truncateSummary(narrative);
    expect(truncated.length).toBeLessThanOrEqual(SUMMARY_MD_LIMIT);
    expect(truncated.endsWith("…")).toBe(true);
    expect(new TextDecoder().decode(new TextEncoder().encode(truncated))).toBe(truncated);
  });

  test("a cut between the halves of an emoji behind a fence closer posts readable text", () => {
    const narrative = `\`\`\`\n${"x".repeat(SUMMARY_MD_LIMIT - 10)}😀${"y".repeat(200)}`;
    const truncated = truncateSummary(narrative);
    expect(truncated.length).toBeLessThanOrEqual(SUMMARY_MD_LIMIT);
    expect(truncated.endsWith("\n```…")).toBe(true);
    expect(new TextDecoder().decode(new TextEncoder().encode(truncated))).toBe(truncated);
  });

  test("a cut inside an unclosed fence closes it, so the rest of the body is not code", () => {
    const narrative = `Intro.\n\n\`\`\`ts\n${"const x = 1;\n".repeat(900)}\`\`\`\n\nTail.`;
    const truncated = truncateSummary(narrative);
    const fenceLines = truncated.split("\n").filter((line) => /^ {0,3}`{3,}/.test(line));
    expect(truncated.length).toBe(SUMMARY_MD_LIMIT);
    expect(truncated.endsWith("…")).toBe(true);
    expect(fenceLines).toHaveLength(2);
  });

  test("a cut inside a fence inside a fold closes the fence before the fold", () => {
    const narrative = `<details>\n<summary>Plan</summary>\n\n\`\`\`md\n${"step\n".repeat(3000)}\`\`\`\n</details>`;
    const truncated = truncateSummary(narrative);
    expect(truncated.length).toBeLessThanOrEqual(SUMMARY_MD_LIMIT);
    expect(truncated.endsWith("```\n\n</details>…")).toBe(true);
    expect((truncated.match(/<details>/g) ?? []).length).toBe((truncated.match(/<\/details>/g) ?? []).length);
  });

  test("a cut inside a tilde fence inside a fold closes the fence before the fold", () => {
    const narrative = `<details>\n<summary>Plan</summary>\n\n~~~md\n${"step\n".repeat(3000)}~~~\n</details>`;
    const truncated = truncateSummary(narrative);
    expect(truncated.length).toBeLessThanOrEqual(SUMMARY_MD_LIMIT);
    expect(truncated.endsWith("~~~\n\n</details>…")).toBe(true);
    expect((truncated.match(/<details>/g) ?? []).length).toBe((truncated.match(/<\/details>/g) ?? []).length);
  });

  test("a narrative without a fence or fold is byte-identical", () => {
    const narrative = "Two issues found.\n\n- **auth**: expiry\n- 100% covered\n";
    expect(truncateSummary(narrative)).toBe(narrative);
  });

  test("an unclosed fence under the budget is closed too", () => {
    expect(truncateSummary("Intro\n```\ncmd")).toBe("Intro\n```\ncmd\n```");
  });

  test("the closer counts against the budget even when the narrative alone fits", () => {
    const narrative = `\`\`\`\n${"x".repeat(SUMMARY_MD_LIMIT - 4)}`;
    expect(narrative).toHaveLength(SUMMARY_MD_LIMIT);
    const truncated = truncateSummary(narrative);
    expect(truncated.length).toBeLessThanOrEqual(SUMMARY_MD_LIMIT);
    expect(truncated).toContain("\n```");
  });
});

describe("buildReviewBody", () => {
  const output: ReviewOutput = {
    schema: "mstar.review/v1",
    verdict: "needs fixes",
    summary_md: "Two issues found in the diff.",
    findings: [finding("should-fix", "Fractional expiry comparison")],
  };

  test("the engine renders the verdict head, the narrative and one finding block", () => {
    const body = buildReviewBody(output);
    expect(body.startsWith("## ⚠️ Verdict: `needs fixes`")).toBe(true);
    expect(body).not.toContain("## 📋 Review");
    expect(body).toContain("## ⚠️ Verdict: `needs fixes`\n\nTwo issues found in the diff.\n\n### Findings");
    expect(body).toContain("#### 🟠 `src/auth.ts:21` — Fractional expiry comparison");
    expect(body).toContain("- **Why**: `Fractional expiry comparison` body. (`bug`)");
    expect(body).toBe(renderReviewMarkdown(output));
  });

  test("multi-line finding.body collapses into a single Why bullet", () => {
    const body = buildReviewBody({
      ...output,
      findings: [
        {
          ...finding("must-fix", "Timing leak"),
          body: "compares with ===\ntiming leak",
        },
      ],
    });
    expect(body).toContain("- **Why**: compares with === timing leak (`bug`)");
    expect(body).not.toContain("- **Why**:\n");
  });

  test("a metadata-only legacy finding body renders none instead of falling back to raw labels", () => {
    const body = buildReviewBody({
      ...output,
      findings: [
        {
          ...finding("must-fix", "Legacy shape"),
          body: "- **Confidence**: HIGH\n- **Evidence tier**: direct\n- **Merge class**: must-fix",
        },
      ],
    });
    expect(body).toContain("- **Why**: none (`bug`)");
    expect(body).not.toContain("Confidence");
    expect(body).not.toContain("Evidence tier");
  });

  test("a finding's suggestion fence renders only in the inline path, never in the summary", () => {
    const bt = "```";
    const fenced: ReviewOutput = {
      ...output,
      findings: [
        {
          ...finding("should-fix", "Fractional expiry comparison"),
          body: "Before the fence.\n\n" + bt + "suggestion\nfixed code here\n" + bt + "\n\nAfter the fence.",
        },
      ],
    };
    const stored = JSON.parse(JSON.stringify(fenced)) as ReviewOutput;
    const body = buildReviewBody(fenced);
    expect(body).not.toContain(bt + "suggestion");
    expect(body).not.toContain("fixed code here");
    expect(body).toContain("Before the fence.");
    expect(body).toContain("After the fence.");
    expect(fenced.findings[0]!.body).toBe(stored.findings[0]!.body);
    expect(buildReviewBody(output)).toBe(renderReviewMarkdown(output));
  });

  test("suggestion fences inside finding.fix are dropped like summary_md and finding.body", () => {
    const bt = "```";
    const fenced: ReviewOutput = {
      ...output,
      findings: [
        {
          ...finding("should-fix", "Fractional expiry comparison"),
          fix: "Apply this.\n\n" + bt + "suggestion\nfixed code here\n" + bt + "\n\nDone.",
        },
      ],
    };
    const stored = JSON.parse(JSON.stringify(fenced)) as ReviewOutput;
    const body = buildReviewBody(fenced);
    expect(body).not.toContain(bt + "suggestion");
    expect(body).not.toContain("fixed code here");
    expect(body).toContain("- **Fix**:");
    expect(body).toContain("Apply this.");
    expect(body).toContain("Done.");
    expect(fenced.findings[0]!.fix).toBe(stored.findings[0]!.fix);
  });

  test("REVIEW_EMOJI.nit is the Gate Card V1 neutral circle", () => {
    expect(REVIEW_EMOJI.nit).toBe("\u26AA");
  });

  test("render options propagate round, headSha, gateFloor and emptyFindingsText", () => {
    const body = buildReviewBody(
      {
        ...output,
        findings: [],
        tally: {
          verdict: "needs fixes",
          scorePct: 45,
          tally: { mustFix: 0, shouldFix: 2, nit: 1 },
          chatHeader: "unused here",
        },
      },
      0,
      undefined,
      REVIEW_BODY_LIMIT,
      null,
      undefined,
      null,
      { round: 2, headSha: "0123456789abcdef", gateFloor: 60, emptyFindingsText: "No findings here." },
    );
    expect(body).toContain("## ⚠️ Verdict: `needs fixes` · 45 / 100\n\nRound 2 · `0123456` · Gate 60");
    expect(body).toContain("| 🔴 Must-fix | 🟠 Should-fix | 🟡 May-fix | ⚪ Nit |");
    expect(body).toContain("### Findings\n\nNo findings here.");
  });

  test("an unclosed suggestion fence at the summary budget cannot swallow a following finding (qc re-check)", () => {
    const narrative = "Intro prose.\n\n\u0060\u0060\u0060suggestion\n" + "x".repeat(SUMMARY_MD_LIMIT) + "\nEnd of narrative.";
    const body = buildReviewBody({
      ...output,
      summary_md: narrative,
      findings: [finding("must-fix", "Survivor finding")],
    });
    expect(body).not.toContain("\u0060\u0060\u0060suggestion");
    expect(body).toContain("Survivor finding");
    expect(body).toContain("Survivor finding\u0060 body.");
    expect(body).toContain("Intro prose.");
  });

  test("a summary cut inside a fence keeps the findings outside the code block", () => {
    const body = buildReviewBody({
      ...output,
      summary_md: `Intro.\n\n\`\`\`ts\n${"const x = 1;\n".repeat(900)}`,
    });
    const findingsAt = body.indexOf("### Findings");
    expect(findingsAt).toBeGreaterThan(-1);
    const fenceLines = body.slice(0, findingsAt).split("\n").filter((line) => /^ {0,3}`{3,}/.test(line));
    expect(fenceLines).toHaveLength(2);
  });

  test("nothing is duplicated: verdict, score and each finding title appear exactly once", () => {
    const body = buildReviewBody({
      ...output,
      findings: [finding("must-fix", "Unbounded loop"), finding("nit", "Naming")],
      tally: {
        verdict: "needs fixes",
        scorePct: 45,
        tally: { mustFix: 1, shouldFix: 0, nit: 1 },
        chatHeader: "unused here",
      },
    });
    expect(body.match(/Verdict:/g)).toHaveLength(1);
    expect(body.match(/45 \/ 100/g)).toHaveLength(1);
    expect(body.match(/^#### .*Unbounded loop$/gm)).toHaveLength(1);
    expect(body.match(/^#### .*Naming$/gm)).toHaveLength(1);
    expect(body).not.toContain("**Tally:**");
  });

  test("blocked and ship it verdicts never carry REQUEST_CHANGES/APPROVE mapping", () => {
    for (const verdict of ["blocked", "ship it"] as const) {
      const body = buildReviewBody({ ...output, verdict });
      expect(body).toContain(`Verdict: \`${verdict}\``);
      expect(body).not.toContain("REQUEST_CHANGES");
      expect(body).not.toContain("APPROVE");
    }
  });

  test("the tally table renders when the envelope carries one, and only then", () => {
    const withTally = buildReviewBody({
      ...output,
      tally: {
        verdict: "needs fixes",
        scorePct: 45,
        tally: { mustFix: 0, shouldFix: 2, nit: 1 },
        chatHeader: "unused here",
      },
    });
    expect(withTally).toContain("## ⚠️ Verdict: `needs fixes` · 45 / 100");
    expect(withTally).toContain("| 🔴 Must-fix | 🟠 Should-fix | 🟡 May-fix | ⚪ Nit |");
    expect(withTally).toContain("| 0 | **2** | 0 | **1** |");
    expect(buildReviewBody(output)).not.toContain("| 🔴 Must-fix |");
  });

  test("finding blocks keep the envelope's order, never re-sorted by merge class", () => {
    const body = buildReviewBody({
      ...output,
      findings: [finding("nit", "First by impact"), finding("must-fix", "Second by impact")],
    });
    expect(body.indexOf("First by impact")).toBeGreaterThan(-1);
    expect(body.indexOf("Second by impact")).toBeGreaterThan(body.indexOf("First by impact"));
  });

  test("no summary_md → the verdict head flows straight into `### Findings`, never a fabricated summary", () => {
    const body = buildReviewBody({ ...output, summary_md: undefined });
    expect(body).toContain("## ⚠️ Verdict: `needs fixes`\n\n### Findings");
    expect(body).not.toContain("## 📋 Review");
  });

  test("carries NO line-comment fields (overall review body only)", () => {
    const body = buildReviewBody(output);
    expect(body).not.toContain("line_comment");
    expect(body).not.toContain('"position"');
    expect(body).not.toContain('"side"');
    expect(body).not.toContain('"line"');
  });

  test("empty findings → the always-present `### Findings` section carries the engine's empty text", () => {
    const body = buildReviewBody({ ...output, findings: [] });
    expect(body).not.toContain("## 📋 Review");
    expect(body).toContain("### Findings\n\nNo open findings — all prior items are resolved.");
  });

  test("omitted-findings count renders as a footer after the engine body (B4)", () => {
    const body = buildReviewBody(output, 10);
    expect(body.endsWith("\n\n*(+10 more findings omitted)*")).toBe(true);
  });

  test("no footer when nothing was omitted (B4)", () => {
    const body = buildReviewBody(output, 0);
    expect(body).not.toContain("more findings omitted");
  });

  test("a summary that restates the fact pair is stripped, so the pair renders once", () => {
    const incomplete = { reason: "runner timed out", unscanned: ["tests/a.ts"] };
    const body = buildReviewBody({
      ...output,
      verdict: "incomplete",
      findings: [],
      incomplete,
      summary_md: "The runner died.\n\ncause: runner timed out\nunscanned: tests/a.ts",
    });
    expect(body.match(/^cause:/gm)).toHaveLength(1);
    expect(body.match(/^unscanned:/gm)).toHaveLength(1);
    expect(body).toContain("The runner died.");
  });

  test("an echo of the UNBOUNDED fact is stripped too, so a long reason cannot duplicate", () => {
    const longReason = "r".repeat(900);
    const body = buildReviewBody({
      ...output,
      verdict: "incomplete",
      findings: [],
      incomplete: { reason: longReason, unscanned: ["tests/a.ts"] },
      summary_md: `The run died.\n\ncause: ${longReason}\nunscanned: tests/a.ts`,
    });
    expect(body).toContain("The run died.");
    expect(body.match(/^cause: /gm)).toHaveLength(1);
    expect(body.match(/^unscanned: /gm)).toHaveLength(1);
  });

  test("an over-budget unchecked scope still names entries and counts the rest", () => {
    const scopes = Array.from({ length: 40 }, (_, index) => `src/very-long-directory-name/file-${index}.ts`);
    const body = buildReviewBody({
      ...output,
      verdict: "incomplete",
      findings: [],
      incomplete: { reason: "runner timed out", unscanned: scopes },
    });
    const line = body.split("\n").find((l) => l.startsWith("unscanned: "))!;
    expect(line.length).toBeLessThanOrEqual("unscanned: ".length + 500);
    expect(line).toMatch(/file-\d+\.ts/);
    expect(line).toContain("more)");
  });

  test("an empty unscanned scope stays empty through the bound", () => {
    const body = buildReviewBody({
      ...output,
      verdict: "incomplete",
      findings: [],
      incomplete: { reason: "runner timed out", unscanned: [] },
    });
    expect(body).toContain("unscanned: none");
    expect(body.match(/^unscanned: /gm)).toHaveLength(1);
  });

  test("a single scope too long to fit is still named, cut to the budget", () => {
    const one = `src/${"n".repeat(1200)}.ts`;
    const body = buildReviewBody({
      ...output,
      verdict: "incomplete",
      findings: [],
      incomplete: { reason: "runner timed out", unscanned: [one] },
    });
    const line = body.split("\n").find((l) => l.startsWith("unscanned: "))!;
    expect(line).toContain("src/");
    expect(line.endsWith("…")).toBe(true);
    expect((line.match(/<details>/g) ?? []).length).toBe(0);
  });

  test("the fact-line cut never leaves a lone surrogate", () => {
    const reason = "\u{1F600}".repeat(400);
    const body = buildReviewBody({
      ...output,
      verdict: "incomplete",
      findings: [],
      incomplete: { reason, unscanned: ["a.ts"] },
    });
    const line = body.split("\n").find((l) => l.startsWith("cause: "))!;
    expect(line).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(line).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(line.endsWith("…")).toBe(true);
  });

  test("bounding the fact keeps the envelope's tally mirror in step", () => {
    const raw = "r".repeat(900);
    const body = buildReviewBody({
      ...output,
      verdict: "incomplete",
      findings: [],
      incomplete: { reason: raw, unscanned: ["a.ts"] },
      tally: {
        verdict: "incomplete",
        scorePct: 50,
        band: "fail",
        tally: { mustFix: 0, shouldFix: 0, nit: 0 },
        chatHeader: "incomplete · 50% (fail)",
        incomplete: { reason: raw, unscanned: ["a.ts"] },
      },
    });
    expect(body.match(/^cause: /gm)).toHaveLength(1);
    expect(body).not.toContain(raw.slice(0, 600));
  });
  test("a summary line that only opens with the label is the model's own content", () => {
    const incomplete = { reason: "runner timed out", unscanned: [] };
    const body = buildReviewBody({
      ...output,
      verdict: "incomplete",
      findings: [],
      incomplete,
      summary_md: "  cause: runner timed out (indented snippet)\nCause: capitalised prose",
    });
    expect(body).toContain("  cause: runner timed out (indented snippet)");
    expect(body).toContain("Cause: capitalised prose");
    expect(body.match(/^cause:/gm)).toHaveLength(1);
  });

  test("a narrative over the summary budget is cut, so the tail survives the body clamp", () => {
    const body = buildReviewBody({ ...output, summary_md: "x".repeat(REVIEW_BODY_LIMIT * 2) }, 3);
    expect(body).toContain("more findings omitted");
    expect(body.length).toBeLessThanOrEqual(REVIEW_BODY_LIMIT);
  });

  test("an over-long incomplete reason is bounded, so the tail survives the body clamp", () => {
    const body = buildReviewBody(
      {
        ...output,
        verdict: "incomplete",
        findings: [],
        incomplete: { reason: "z".repeat(REVIEW_BODY_LIMIT * 2), unscanned: ["a.ts"] },
      },
      1,
    );
    expect(body).toContain("more findings omitted");
    expect(body.length).toBeLessThanOrEqual(REVIEW_BODY_LIMIT);
    expect(body.match(/^cause: /gm)).toHaveLength(1);
  });

  test("a narrative carrying its own fold is closed when the body truncates it", () => {
    const narrative = `<details><summary>deep</summary>\n\n${"w".repeat(SUMMARY_MD_LIMIT * 2)}`;
    const body = buildReviewBody({ ...output, summary_md: narrative });
    expect((body.match(/<details>/g) ?? []).length).toBe((body.match(/<\/details>/g) ?? []).length);
  });

  test("bounding the fact never touches the stored document", () => {
    const raw = "r".repeat(900);
    const stored: ReviewOutput = {
      ...output,
      verdict: "incomplete",
      findings: [],
      incomplete: { reason: raw, unscanned: ["a.ts", "b.ts"] },
    };
    const snapshot = JSON.stringify(stored);
    buildReviewBody(stored);
    expect(JSON.stringify(stored)).toBe(snapshot);
    expect(stored.incomplete!.reason).toBe(raw);
  });

  test("incomplete verdict renders the engine's cause + unscanned pair exactly once", () => {
    const incomplete = { reason: "runner timed out", unscanned: ["tests/a.ts", "src/b.ts"] };
    const body = buildReviewBody({ ...output, verdict: "incomplete", findings: [], incomplete });
    expect(body).toContain("cause: runner timed out\nunscanned: tests/a.ts, src/b.ts");
    expect(body.match(/^cause:/gm)).toHaveLength(1);
    expect(body.match(/^unscanned:/gm)).toHaveLength(1);
    expect(body.indexOf("Verdict: `incomplete`")).toBeLessThan(body.indexOf("cause: runner timed out"));
    expect(body.indexOf("cause: runner timed out")).toBeLessThan(body.indexOf("### Findings"));
  });

  test("other verdicts never gain the fact pair", () => {
    for (const verdict of ["ship it", "needs fixes", "blocked"] as const) {
      const body = buildReviewBody({ ...output, verdict });
      expect(body).not.toContain("cause:");
      expect(body).not.toContain("unscanned:");
    }
  });

  test("a settled verdict publishes a narrative that looks like a fact pair verbatim", () => {
    const narrative = "Runner recovered.\n\ncause: runner timed out\nunscanned: tests/a.ts";
    const body = buildReviewBody({ ...output, verdict: "needs fixes", findings: [], summary_md: narrative });
    expect(body).toContain(narrative);
    expect(body.match(/^cause: /gm)).toHaveLength(1);
    expect(body.match(/^unscanned: /gm)).toHaveLength(1);
    expect(body.indexOf("cause: runner timed out")).toBeGreaterThan(body.indexOf("Verdict: `needs fixes`"));
  });
});

describe("review comment upsert (T5)", () => {
  const output: ReviewOutput = {
    schema: "mstar.review/v1",
    verdict: "blocked",
    summary_md: "One must-fix blocks the merge.",
    findings: [],
  };

  describe("parseReviewRound", () => {
    test("parses a well-formed marker", () => {
      expect(parseReviewRound("<!-- mstar-inspector:review:v1 round=3 -->\nReview 3 · commit abc1234")).toBe(3);
    });

    test("returns null for a body without the marker", () => {
      expect(parseReviewRound("## ⛔ Verdict: `blocked`")).toBeNull();
      expect(parseReviewRound("")).toBeNull();
    });

    test("returns null for a malformed marker (treated as a miss)", () => {
      expect(parseReviewRound("<!-- mstar-inspector:review:v1 round=abc -->")).toBeNull();
      expect(parseReviewRound("<!-- mstar-inspector:review:v1 -->")).toBeNull();
      expect(parseReviewRound("<!-- mstar-inspector:review:v1 round= -->")).toBeNull();
    });
  });

  const botMarker = (id: number, round: number) => ({
    id,
    body: `<!-- mstar-inspector:review:v1 round=${round} -->\nReview ${round}`,
    user: { type: "Bot" },
  });

  describe("findReviewComment", () => {
    test("finds the first bot-authored comment whose body starts with the marker prefix", () => {
      const comments = [
        { id: 1, body: "a human comment", user: { type: "User" } },
        botMarker(2, 2),
        botMarker(3, 1),
      ];
      expect(findReviewComment(comments)).toEqual({ id: 2, body: comments[1]!.body });
    });

    test("returns null when no comment carries the marker", () => {
      expect(findReviewComment([{ id: 1, body: "hello", user: { type: "User" } }, { id: 2, body: null }])).toBeNull();
      expect(findReviewComment([])).toBeNull();
    });

    test("a human-planted marker (user.type User) is NEVER a hit (qc2 F-002)", () => {
      const comments = [{ id: 7, body: "<!-- mstar-inspector:review:v1 round=2 -->\nplanted", user: { type: "User" } }];
      expect(findReviewComment(comments)).toBeNull();
    });

    test("a comment with no user info is not provably app-authored → miss", () => {
      expect(findReviewComment([{ id: 7, body: "<!-- mstar-inspector:review:v1 round=1 -->" }])).toBeNull();
    });

    test("excluded ids are skipped (403/404 recovery replans past dead comments)", () => {
      const comments = [botMarker(2, 2), botMarker(3, 1)];
      expect(findReviewComment(comments, new Set([2]))).toEqual({ id: 3, body: comments[1]!.body });
      expect(findReviewComment(comments, new Set([2, 3]))).toBeNull();
    });
  });

  describe("planUpsert", () => {
    test("no marker comment → create with round=1", () => {
      expect(planUpsert([{ id: 1, body: "a human comment" }])).toEqual({ action: "create", round: 1 });
      expect(planUpsert([])).toEqual({ action: "create", round: 1 });
    });

    test("bot marker comment with round N → update that comment with round N+1", () => {
      expect(planUpsert([botMarker(7, 2)])).toEqual({ action: "update", commentId: 7, round: 3 });
    });

    test("malformed marker is treated as a miss → create with round=1", () => {
      expect(planUpsert([{ id: 7, body: "<!-- mstar-inspector:review:v1 round=abc -->", user: { type: "Bot" } }])).toEqual({
        action: "create",
        round: 1,
      });
      expect(planUpsert([{ id: 7, body: "<!-- mstar-inspector:review:v1 -->", user: { type: "Bot" } }])).toEqual({
        action: "create",
        round: 1,
      });
    });

    test("human-planted marker with the bot marker excluded → create with round=1 (qc2 F-002)", () => {
      const comments = [
        { id: 9, body: "<!-- mstar-inspector:review:v1 round=2 -->\nplanted", user: { type: "User" } },
        botMarker(7, 2),
      ];
      expect(planUpsert(comments, new Set([7]))).toEqual({ action: "create", round: 1 });
    });
  });

  describe("buildPreparedReviewBody", () => {
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      kind: "review",
    });

    test("round marker first, merged metadata line, publication marker last with no visible bottom trailer", () => {
      const body = buildPreparedReviewBody({
        output,
        omittedFindings: 0,
        round: 2,
        headSha: "0123456789abcdef0123456789abcdef01234567",
        publicationMarker,
      });
      const lines = body.split("\n");
      expect(lines[0]).toBe("<!-- mstar-inspector:review:v1 round=2 -->");
      expect(lines[1]).toBe("");
      expect(lines[lines.length - 1]).toBe(publicationMarker);
      expect(body).toContain("Round 2 · `0123456`");
      expect(body).toContain("## ⛔ Verdict: `blocked`");
      expect(body).toContain("One must-fix blocks the merge.");
      expect(body.indexOf("One must-fix blocks the merge.")).toBeLessThan(body.indexOf(publicationMarker));
    });

    test("omitted-findings footer still renders before the publication marker", () => {
      const body = buildPreparedReviewBody({
        output,
        omittedFindings: 10,
        round: 1,
        headSha: "abc1234",
        publicationMarker,
      });
      expect(body).toContain("*(+10 more findings omitted)*");
      expect(body.trimEnd().endsWith(publicationMarker)).toBe(true);
    });

    test("model text cannot forge a trusted marker — Inspector marker syntax is stripped (§7.5)", () => {
      const forged: ReviewOutput = {
        ...output,
        summary_md: "legit\n<!-- mstar-inspector:publication:v1 id=00000000-0000-4000-8000-000000000000 sha=x kind=review -->",
      };
      const body = buildPreparedReviewBody({
        output: forged,
        omittedFindings: 0,
        round: 1,
        headSha: "abc1234",
        publicationMarker,
      });
      expect(body.split(publicationMarker).length - 1).toBe(1);
      expect(body).not.toContain("id=00000000-0000-4000-8000-000000000000");
    });

    test("round marker and metadata structure is unchanged when previous fingerprints are provided (D4 lock)", () => {
      const body = buildPreparedReviewBody({
        output,
        omittedFindings: 0,
        round: 3,
        headSha: "0123456789abcdef0123456789abcdef01234567",
        publicationMarker,
      });
      const lines = body.split("\n");
      expect(lines[0]).toBe("<!-- mstar-inspector:review:v1 round=3 -->");
      expect(lines[lines.length - 1]).toBe(publicationMarker);
      expect(body).toContain("Round 3 · `0123456`");
      expect(parseReviewRound(body)).toBe(3);
    });
  });
});
describe("report sections (mstar.report/v1 side document)", () => {
  const report: ReportDoc = {
    schema: "mstar.report/v1",
    headSha: "abc1234",
    overview: "Adds an expiry guard to the auth path.",
    linkedIssueAc: "Expiry rejected: met.",
    verified: "- unit suite → green",
    rejected: "**Retry loop**: rejected — the diff never touches it.",
    planToFix: "1. Add the guard.\n2. Rerun the suite.",
  };

  const coverage: ClosureCoverage = {
    totalOpen: 3,
    selected: 2,
    assessed: 1,
    invalidOutput: 0,
    omitted: 1,
    capped: 1,
    contextCoverage: "complete",
  };

  test("buildRevalidatedSection renders one merged human-readable fold with resolved/dismissed counts", () => {
    const rows: ClosureRow[] = [
      {
        title: "A | b",
        disposition: "addressed",
        reason: "verified-fix",
        evidenceKind: "current-code",
        thread: "not yet resolved",
      },
      { title: "C", disposition: "dismissed", reason: "non-fix-dismissal", evidenceKind: null, thread: "-" },
      { title: "D", disposition: "unverifiable", reason: "no-evidence", evidenceKind: null, thread: "-" },
    ];
    const md = buildRevalidatedSection(coverage, rows);
    expect(md.startsWith("<details><summary>Revalidated findings & rejected leads (1 resolved · 1 dismissed)</summary>")).toBe(true);
    expect(md).toContain("- **Resolved**: A | b — fixed in diff, checked against current code, not yet resolved.");
    expect(md).toContain("- **Dismissed**: C — not a real issue.");
    expect(md).toContain("- **Unverifiable**: D — no supporting evidence found.");
    for (const banned of ["invalid-output", "recheckable", "over cap", "context coverage", "Bot-PR", "RP"]) {
      expect(md).not.toContain(banned);
    }
  });

  test("a prior-finding title cannot open an HTML fold around the later sections", () => {
    const rows: ClosureRow[] = [
      {
        title: "<details><summary>prior</summary>",
        disposition: "unverifiable",
        reason: "no-evidence",
        evidenceKind: null,
        thread: "-",
      },
    ];
    const revalidated = buildRevalidatedSection(coverage, rows);
    expect(revalidated).toContain("&lt;details>&lt;summary>prior&lt;/summary>");
    expect(revalidated.match(/<details>/g)).toHaveLength(1);
    expect(revalidated).not.toContain("<details><summary>prior");

    const body = buildReviewBody(
      {
        schema: "mstar.review/v1",
        verdict: "needs fixes",
        summary_md: "One issue.",
        findings: [
          {
            mergeClass: "should-fix",
            title: "Fractional expiry",
            body: "b",
            file_path: "src/auth.ts",
            line_start: 21,
            line_end: 21,
          },
        ],
      },
      0,
      { report: { ...report, planToFix: "none" }, revalidated },
    );
    expect(body.match(/<details><summary>Revalidated findings & rejected leads/g)).toHaveLength(1);
    const injected = body.indexOf("&lt;details>");
    expect(injected).toBeGreaterThan(-1);
    expect(body.indexOf("### Findings")).toBeLessThan(
      body.indexOf("<summary>Revalidated findings & rejected leads"),
    );
    expect(body.indexOf("- **Dismissed lead**:")).toBeGreaterThan(injected);
    expect(body).not.toContain("<details><summary>prior");
  });

  test("a dismissed row never claims the defect still stands", () => {
    const rows: ClosureRow[] = [
      { title: "C", disposition: "dismissed", reason: "non-fix-dismissal", evidenceKind: null, thread: "-" },
    ];
    const revalidated = buildRevalidatedSection(coverage, rows);
    expect(revalidated).not.toContain("still present");
    expect(revalidated).toContain("- **Dismissed**: C — not a real issue.");
  });

  test("buildRevalidatedSection marks rows past the display cap", () => {
    const rows: ClosureRow[] = Array.from({ length: CLOSURE_MAX_ROWS + 2 }, (_, i) => ({
      title: `finding ${i}`,
      disposition: "unverifiable" as const,
      reason: "no-evidence" as const,
      evidenceKind: null,
      thread: "-",
    }));
    const md = buildRevalidatedSection(coverage, rows);
    expect(md).toContain("- **Prior rounds**: 2 more earlier finding(s) not shown.");
    expect(md).not.toContain(`- **Unverifiable**: finding ${CLOSURE_MAX_ROWS}`);
  });

  test("buildRevalidatedSection writes `none` when the round had no prior finding", () => {
    const firstRound: ClosureCoverage = {
      totalOpen: 0,
      selected: 0,
      assessed: 0,
      invalidOutput: 0,
      omitted: 0,
      capped: 0,
      contextCoverage: "complete",
    };
    expect(buildRevalidatedSection(firstRound, [])).toContain(
      "<details><summary>Revalidated findings & rejected leads (0 prior)</summary>",
    );
    expect(buildRevalidatedSection(firstRound, [])).toContain("- **Prior rounds**: None");
  });

  test("rows all over the cap still state the coverage, table or not", () => {
    const overCap: ClosureCoverage = {
      totalOpen: 4,
      selected: 0,
      assessed: 0,
      invalidOutput: 0,
      omitted: 0,
      capped: 4,
      contextCoverage: "complete",
    };
    const md = buildRevalidatedSection(overCap, []);
    expect(md).toContain("- **Prior rounds**: 4 earlier findings not shown this round.");
    expect(md).not.toContain("invalid-output");
  });

  test("a body with report parts carries exactly ONE prior-findings table", () => {
    const rows: ClosureRow[] = [
      {
        title: "Fractional expiry comparison",
        disposition: "addressed",
        reason: "verified-fix",
        evidenceKind: "diff",
        thread: "-",
      },
    ];
    const body = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "needs fixes", summary_md: "One issue.", findings: [] },
      0,
      { report, revalidated: buildRevalidatedSection(coverage, rows) },
    );
    expect(body.match(/<summary>Revalidated findings & rejected leads/g)).toHaveLength(1);
    expect(body).toContain("- **Resolved**: Fractional expiry comparison — fixed in diff.");
    expect(body).not.toContain("thread resolved");
  });

  test("a complete context fold drops the Coverage line and a truncated context keeps it", () => {
    const rows: ClosureRow[] = [
      { title: "Resolved one", disposition: "addressed", reason: "verified-fix", evidenceKind: "diff", thread: "-" },
    ];
    const completeCoverage: ClosureCoverage = {
      totalOpen: 1,
      selected: 1,
      assessed: 1,
      invalidOutput: 0,
      omitted: 0,
      capped: 0,
      contextCoverage: "complete",
    };
    const complete = buildRevalidatedSection(completeCoverage, rows);
    expect(complete).not.toContain("- **Coverage**");
    expect(complete).toContain("- **Resolved**: Resolved one — fixed in diff.");
    const truncated = buildRevalidatedSection({ ...completeCoverage, contextCoverage: "truncated" }, rows);
    expect(truncated).toContain("- **Coverage**: assessed 1 of 1 prior finding(s) this round");
    expect(truncated).toContain("Review context was truncated.");
  });

  test("buildReviewBody places every section at its template anchor", () => {
    const body = buildReviewBody(
      {
        schema: "mstar.review/v1",
        verdict: "needs fixes",
        summary_md: "Two issues found.",
        findings: [
          {
            mergeClass: "should-fix",
            title: "Fractional expiry",
            body: "b",
            file_path: "src/auth.ts",
            line_start: 21,
            line_end: 21,
          },
        ],
      },
      0,
      { report, revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>" },
    );
    const order = [
      "## ⚠️ Verdict: `needs fixes`",
      "> [!WARNING]",
      "Linked-issue AC",
      "AC checklist & verified scope",
      "**What this PR does**",
      "Two issues found.",
      "### Findings",
      "#### 🟠 `src/auth.ts:21` — Fractional expiry",
      "<summary>Revalidated findings & rejected leads",
    ];
    const positions = order.map((needle) => body.indexOf(needle));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(body).not.toContain("## 🛠️ Plan to fix");
    expect(body).not.toContain("Expand fix plan");
  });

  test("planToFix is never rendered and the merged fold carries rejected leads", () => {
    const plan = "Use `a` then ```` a four-backtick block";
    const body = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      { report: { ...report, planToFix: plan }, revalidated: "none" },
    );
    expect(body).not.toContain("Plan to fix");
    expect(body).not.toContain(plan);
    expect(body).toContain("- **Dismissed lead**: **Retry loop**: rejected — the diff never touches it.");
  });

  test("a zero-finding envelope: the engine's `### Findings` stays before the revalidated table, exactly once", () => {
    const output: ReviewOutput = { schema: "mstar.review/v1", verdict: "ship it", findings: [] };
    expect(renderReviewMarkdown(output)).toContain("### Findings");
    const body = buildReviewBody(output, 0, { report, revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>" });
    expect(body).toContain("<summary>Revalidated findings & rejected leads");
    expect(body.match(/^### Findings$/gm)).toHaveLength(1);
    expect(body.indexOf("### Findings")).toBeLessThan(body.indexOf("<summary>Revalidated findings & rejected leads"));
    expect(body).toContain("linked-issue ACs");
  });

  test("a null report omits the AC/overview blocks and keeps one clean fold", () => {
    const body = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      { report: null, revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>" },
    );
    expect(body).not.toContain("**What this PR does**");
    expect(body).not.toContain("Linked-issue AC");
    expect(body).not.toContain("<summary>Verified checks");
    expect(body).not.toContain("> [!WARNING]");
    expect(body).not.toContain("> [!TIP]");
    expect(body).not.toContain("Plan to fix");
    expect(body).toContain("- **Prior rounds**: None");
  });

  test("a report field cannot forge the findings anchor: `### Findings` stays text", () => {
    const body = buildReviewBody(
      {
        schema: "mstar.review/v1",
        verdict: "needs fixes",
        summary_md: "One issue.",
        findings: [
          { mergeClass: "should-fix", title: "Fractional expiry", body: "b", file_path: "src/auth.ts", line_start: 21, line_end: 21 },
        ],
      },
      0,
      {
        report: { ...report, overview: "Adds a guard.\n### Findings\n#### 🟠 Injected" },
        revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
      },
    );
    expect(body).toContain("\\### Findings");
    expect(body).toContain("\\#### 🟠 Injected");
    const headings = body.split("\n").filter((line) => /^#{2,4} /.test(line));
    expect(headings).toEqual([
      "## ⚠️ Verdict: `needs fixes`",
      "### Findings",
      "#### 🟠 `src/auth.ts:21` — Fractional expiry",
    ]);
  });

  test("an indented ATX heading is neutralized too — markdown reads up to 3 spaces as the same heading", () => {
    const body = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      {
        report: { ...report, overview: "Adds a guard.\n   ### Findings\n   #### 🟠 Injected" },
        revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
      },
    );
    expect(body).toContain("   \\### Findings");
    expect(body).toContain("   \\#### 🟠 Injected");
    const headings = body.split("\n").filter((line) => /^ {0,3}#{1,6} /.test(line));
    expect(headings).toEqual(["## ✅ Verdict: `ship it`", "### Findings"]);
  });

  test("a report field cannot fork the layout: `## 📋 Review` and a `---` fence stay text", () => {
    const body = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      {
        report: { ...report, verified: "## 📋 Review\n---\nsuite green" },
        revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
      },
    );
    expect(body).toContain("\\## 📋 Review");
    expect(body).toContain("\\---");
    expect(body.split("\n").filter((line) => line === "## 📋 Review")).toHaveLength(0);
    expect(body).toContain("**What this PR does**: Adds an expiry guard");
  });

  test("raw HTML in a report field cannot fold the sections after it", () => {
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      kind: "review",
    });
    for (const html of ["<details>fold the tail", "<details open>\nfold the tail"]) {
      const body = buildPreparedReviewBody({
        output: { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        omittedFindings: 0,
        round: 1,
        headSha: "0123456789abcdef0123456789abcdef01234567",
        publicationMarker,
        reportParts: {
          report: { ...report, verified: `- ${html}`, rejected: "R&D &lt;details&gt;" },
          revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
        },
      });
      expect(body).toContain("&lt;details");
      expect(body.match(/<details/g)).toHaveLength(2);
      expect(body.match(/<\/details>/g)).toHaveLength(2);
      expect(body.indexOf("- **Dismissed lead**:")).toBeGreaterThan(body.indexOf("&lt;details"));
      expect(body.trimEnd().endsWith(publicationMarker)).toBe(true);
      expect(body).toContain("R&amp;D &amp;lt;details&amp;gt;");
    }
  });

  test("an unclosed code fence in a report field cannot swallow the sections after it", () => {
    for (const fence of ["~~~", "```"]) {
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        {
          report: { ...report, verified: `- suite green\n${fence}\ntail`, planToFix: "none" },
          revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
        },
      );
      expect(body).toContain(`\n\\${fence}\ntail\n`);
      expect(body.split("\n").filter((line) => /^ {0,3}(`{3,}|~{3,})/.test(line))).toHaveLength(0);
    }
  });

  test("a GFM delimiter row and a bare ATX heading are neutralized as structure", () => {
    const cases: Array<[string, string]> = [
      ["Name | Value\n-|-", "\\-|-"],
      ["Name | Value\n--|--", "\\--|--"],
      ["Name | Value\n:---|---:", "\\:---|---:"],
      ["Name | Value\n--- | ---", "\\--- | ---"],
      ["Name | Value\n| --- | --- |", "\\| --- | --- |"],
      ["a | b\n---|---", "\\---|---"],
      ["###", "\\###"],
    ];
    for (const [field, escaped] of cases) {
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        {
          report: { ...report, verified: field },
          revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
        },
      );
      expect({ field, escaped: body.includes(escaped) }).toEqual({ field, escaped: true });
    }
  });

  test("every thematic-break form is neutralized: `***`, `___` and spaced runs", () => {
    for (const rule of ["***", "___", "- - -", "* * *", "_ _ _", "----", "==="]) {
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        {
          report: { ...report, verified: `suite green\n${rule}\ntail` },
          revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
        },
      );
      expect(body).toContain(`\\${rule}`);
    }
    const safe = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      {
        report: { ...report, verified: "suite green\n-- two dashes" },
        revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
      },
    );
    expect(safe).toContain("\n-- two dashes\n");
  });

  test("CRLF and lone-CR line endings are normalized before neutralization", () => {
    const cases: Array<[string, string]> = [
      ["suite green\r\n---\r\ntail", "\\---"],
      ["suite green\r\n===\r\ntail", "\\==="],
      ["suite green\r\n-\r\ntail", "\\-"],
      ["suite green\r---\rtail", "\\---"],
    ];
    for (const [field, escaped] of cases) {
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        { report: { ...report, verified: field, planToFix: "none" }, revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>" },
      );
      expect(body).toContain(`\n${escaped}\ntail\n`);
      const unexpectedList = body
        .split("\n")
        .filter((line) => /^ {0,3}([-=]+[ \t]*$|[-*+](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$))/.test(line))
        .filter((line) => !/^[-] (?:✅|❌|⚠️|unit suite|suite green)/u.test(line))
        .filter((line) => !/^[-] \*\*/.test(line));
      expect(unexpectedList).toHaveLength(0);
      expect(body.split("\n").filter((line) => /^ {0,3}#{1,6} /.test(line))).toEqual([
        "## ✅ Verdict: `ship it`",
        "### Findings",
      ]);
    }
  });

  test("a block marker in a report field is text: a table row, quote or list item cannot absorb the lines under it", () => {
    const cases: Array<[string, string[]]> = [
      ["| a | b |\n|---||---|\ntail", ["\\| a | b |", "\\|---||---|"]],
      ["> quoted\nabsorbed", ["\\> quoted"]],
      ["- bullet\nabsorbed", ["- bullet"]],
      ["- 1. item\nabsorbed", ["- 1\\. item"]],
      ["  - nested\nabsorbed", ["  \\- nested"]],
      ["* bullet\nabsorbed", ["\\* bullet"]],
      ["+ bullet\nabsorbed", ["\\+ bullet"]],
      ["1. step\nabsorbed", ["1\\. step"]],
      ["1) step\nabsorbed", ["1\\) step"]],
      ["-\nabsorbed", ["\\-"]],
      ["*\nabsorbed", ["\\*"]],
      ["+\nabsorbed", ["\\+"]],
      ["1.\nabsorbed", ["1\\."]],
      ["1)\nabsorbed", ["1\\)"]],
    ];
    for (const [field, escaped] of cases) {
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        {
          report: { ...report, linkedIssueAc: "Expiry rejected: unmet", verified: field, planToFix: "none" },
          revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
        },
      );
      for (const line of escaped) expect(body).toContain(`\n${line}\n`);
      const payloadStart = body.indexOf("**Verified checks:**");
      const payloadEnd = body.indexOf("**What this PR does**");
      expect(payloadStart).toBeGreaterThanOrEqual(0);
      expect(payloadEnd).toBeGreaterThan(payloadStart);
      const payloadLines = body.slice(payloadStart, payloadEnd).split("\n");
      expect(payloadLines.length).toBeGreaterThan(0);
      const unexpectedBlock = payloadLines
        .filter((line) => /^ {0,3}([|>]|[-*+](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$))/.test(line))
        .filter((line) => !/^- /.test(line));
      expect(unexpectedBlock).toHaveLength(0);
      expect(body.split("\n").filter((line) => /^ {0,3}#{1,6} /.test(line))).toEqual([
        "## ✅ Verdict: `ship it`",
        "### Findings",
      ]);
    }
  });

  test("every setext-underline form is neutralized — a lone `=` or `-` shapes the line above too", () => {
    for (const underline of ["===", "=", "-------", "-", "  ==="]) {
      const indent = underline.slice(0, underline.length - underline.trimStart().length);
      const marker = underline.slice(indent.length);
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        {
          report: { ...report, verified: `suite green\n${underline}\ntail` },
          revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
        },
      );
      expect(body).toContain(`\n${indent}\\${marker}\ntail\n`);
      expect(body.split("\n").filter((line) => /^ {0,3}[-=]+\s*$/.test(line))).toHaveLength(0);
      expect(body.split("\n").filter((line) => /^#{2,4} /.test(line))).toEqual([
        "## ✅ Verdict: `ship it`",
        "### Findings",
      ]);
    }
  });

  test("a report section is never prepended above the engine's layout, and composition logs nothing", () => {
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message: string) => warns.push(String(message));
    try {
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        { report, revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>" },
      );
      expect(body.startsWith("## ✅ Verdict: `ship it`")).toBe(true);
      expect(body.indexOf("**What this PR does**")).toBeGreaterThan(body.indexOf("## ✅ Verdict: `ship it`"));
      expect(body.indexOf("**What this PR does**")).toBeLessThan(body.indexOf("### Findings"));
      expect(body).toContain("linked-issue ACs");
      expect(warns).toEqual([]);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("a plan containing a fence is not rendered", () => {
    const body = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      { report: { ...report, planToFix: "```ts\nx\n```" }, revalidated: "none" },
    );
    expect(body).not.toContain("````md");
    expect(body).not.toContain("```ts\nx\n```");
  });

  test("buildPreparedReviewBody + reportParts: the sections land inside the trusted frame", () => {
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      kind: "review",
    });
    const body = buildPreparedReviewBody({
      output: { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      omittedFindings: 0,
      round: 1,
      headSha: "0123456789abcdef0123456789abcdef01234567",
      publicationMarker,
      reportParts: { report, revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>" },
    });
    expect(body.startsWith("<!-- mstar-inspector:review:v1 round=1 -->")).toBe(true);
    expect(body.trimEnd().endsWith(publicationMarker)).toBe(true);
    expect(body).toContain("**What this PR does**: Adds an expiry guard");
    expect(body).toContain("linked-issue ACs");
  });

  test("buildPreparedReviewBody without reportParts keeps the merged metadata line and no bottom trailer", () => {
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      kind: "review",
    });
    const input = {
      output: { schema: "mstar.review/v1", verdict: "ship it" as const, findings: [] },
      omittedFindings: 0,
      round: 1,
      headSha: "0123456789abcdef0123456789abcdef01234567",
      publicationMarker,
    } satisfies Parameters<typeof buildPreparedReviewBody>[0];
    const body = buildPreparedReviewBody(input);
    expect(body).not.toContain("Linked-issue AC");
    expect(body).not.toContain("<summary>Revalidated findings");
    expect(body).toContain("Round 1 · `0123456`");
    expect(body.trimEnd().endsWith(publicationMarker)).toBe(true);
  });

  test("safety: report payloads stay text while legitimate single-level bullets render clean", () => {
    const payloads = [
      "<details><summary>inject</summary>",
      "### Findings",
      "```\ncode",
      "~~~",
      "| a | b |\n|---|---|",
      "> quote",
      "1. ordered",
      "---",
    ];
    for (const payload of payloads) {
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        {
          report: {
            schema: "mstar.report/v1",
            headSha: "abc1234",
            overview: "Adds a guard.",
            linkedIssueAc: "none",
            verified: `- legitimate bullet\n- ${payload}`,
            rejected: "none",
            planToFix: "none",
          },
          revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
        },
      );
      expect(body).toContain("- legitimate bullet");
      expect(body).not.toMatch(/^- bullet/);
      expect(body.split("\n").filter((line) => /^ {0,3}(`{3,}|~{3,}|> |\|)/.test(line))).toHaveLength(0);
      if (payload.startsWith("<details")) expect(body).toContain("&lt;details");
    }
    const nested = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: "abc1234",
          overview: "Adds a guard.",
          linkedIssueAc: "none",
          verified: "- outer\n- nested\n",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "none",
      },
    );
    expect(nested).toContain("- outer");

    const indented = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: "abc1234",
          overview: "Adds a guard.",
          linkedIssueAc: "none",
          verified: "- outer\n  - nested\n",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "none",
      },
    );
    expect(indented).toContain("- outer");
    expect(indented).toContain("  \\- nested");
    expect(indented.split("\n").filter((line) => /^ {0,3}- nested$/.test(line))).toHaveLength(0);
  });

  test("AC alert: clean TIP renders expanded ACs with a separate Verified fold; absent AC omits the block", () => {
    const clean = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: "e7c109b",
          overview: "Fixes it.",
          linkedIssueAc: "- AC-1 — met\n- AC-2 — met",
          verified: "- suite green",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "none",
      },
    );
    expect(clean).toContain("> [!TIP]");
    expect(clean).toContain("All 2 / 2 linked-issue ACs verified");
    expect(clean).toContain("<details><summary>Verified checks (1 check)</summary>");
    expect(clean.indexOf("**What this PR does**")).toBeGreaterThan(clean.indexOf("Verified checks"));

    const noAc = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: "c81e42a",
          overview: "Cleans helpers.",
          linkedIssueAc: "none",
          verified: "- checked",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "none",
      },
    );
    expect(noAc).not.toContain("Linked-issue AC");
    expect(noAc).toContain("<details><summary>Verified checks (1 check)</summary>");
  });

  test("S1: alert renders directly below the Score breakdown when the tally carries scorePct", () => {
    const body = buildReviewBody(
      {
        schema: "mstar.review/v1",
        verdict: "needs fixes",
        summary_md: "Two regressions remain.",
        findings: [finding("must-fix", "Non-constant-time HMAC comparison")],
        tally: {
          verdict: "needs fixes",
          scorePct: 52,
          tally: { mustFix: 1, shouldFix: 1, mayFix: 0, nit: 0 },
          chatHeader: "needs fixes · 52%",
          confidence: { pct: 76, tier: "medium" },
          dimensions: {
            correctness: { applicable: true, weight: 45, score: 52, factors: ["must-fix-finding", "should-fix-finding"] },
            security_contracts: { applicable: true, weight: 25, score: 55, factors: ["must-fix-finding"] },
            spec_alignment: { applicable: true, weight: 15, score: 60, factors: ["unmet-ac-unsafe", "unmet-ac-safe"] },
            verification_hygiene: { applicable: true, weight: 15, score: 85, factors: ["ci-failing"] },
          },
          calibration_status: SCORING_V2_CALIBRATION_STATUS,
          score_version: SCORING_V2_SCORE_VERSION,
        },
      },
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: "a4f9c2e",
          overview: "Refactors webhook HMAC verification.",
          linkedIssueAc: "- AC-1 — met\n- AC-2 — unmet\n- AC-3 — cut",
          verified: "- Raw bytes read before parse.",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "none",
      },
      65500,
      null,
      undefined,
      null,
      { round: 1, headSha: "a4f9c2e000000000000000000000000000000000", gateFloor: 80 },
    );
    const breakdownAt = body.indexOf("<details><summary>Score breakdown</summary>");
    const breakdownEnd = body.indexOf("</details>", breakdownAt) + "</details>".length;
    const alertAt = body.indexOf("> [!WARNING]");
    expect(breakdownAt).toBeGreaterThan(-1);
    expect(alertAt).toBe(breakdownEnd + "\n\n".length);
    expect(body).toContain("| 🔴 Must-fix | 🟠 Should-fix | 🟡 May-fix | ⚪ Nit |");
    expect(alertAt).toBeGreaterThan(breakdownAt);
    expect(body).toContain("Round 1 · `a4f9c2e` · Gate 80");
  });

  test("TIP requires every linked-issue AC line to be met", () => {
    const body = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: "e7c109b",
          overview: "Fixes it.",
          // A line without met/unmet/cut must not count toward "All met".
          linkedIssueAc: "- AC-1 — met\n- AC-2 — note only",
          verified: "none",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "none",
      },
    );
    expect(body).not.toContain("> [!TIP]");
    expect(body).toContain("> [!WARNING]");
    expect(body).toContain("Linked-issue AC: 1 / 2 passed");
  });

  test("AC parsing never counts negated or qualified met as passed", () => {
    for (const [ac, count] of [
      ["- AC-1 — not met", "0 / 1 passed"],
      ["- AC-1 — not fully met", "0 / 1 passed"],
      ["- AC-1 — not completely met", "0 / 1 passed"],
      ["- AC-1 — not yet met", "0 / 1 passed"],
      ["- AC-1 — never met", "0 / 1 passed"],
      ["- AC-1 — partially met", "0 / 1 passed"],
      ["- AC-1 — partial", "0 / 1 passed"],
    ] as const) {
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        {
          report: {
            schema: "mstar.report/v1",
            headSha: "e7c109b",
            overview: "Fixes it.",
            linkedIssueAc: ac,
            verified: "none",
            rejected: "none",
            planToFix: "none",
          },
          revalidated: "none",
        },
      );
      expect(body).not.toContain("> [!TIP]");
      expect(body).not.toMatch(/All \d+ \/ \d+ linked-issue ACs verified/);
      expect(body).toContain("> [!WARNING]");
      expect(body).toContain(`Linked-issue AC: ${count}`);
    }

    const mixed = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: "e7c109b",
          overview: "Fixes it.",
          linkedIssueAc: "- AC-1 — met\n- AC-2 — not met\n- AC-3 — partially met",
          verified: "none",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "none",
      },
    );
    expect(mixed).not.toContain("> [!TIP]");
    expect(mixed).toContain("Linked-issue AC: 1 / 3 passed");
    expect(mixed).toContain("❌ AC-2 — not met");
    expect(mixed).toContain("⚠️ AC-3 — partially met");
  });

  test("AC parsing counts negative-phrased criteria ending in met as passed", () => {
    for (const ac of [
      "- No breaking API changes — met",
      "- Failed publication does not insert a result — met",
    ] as const) {
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        {
          report: {
            schema: "mstar.report/v1",
            headSha: "e7c109b",
            overview: "Fixes it.",
            linkedIssueAc: ac,
            verified: "none",
            rejected: "none",
            planToFix: "none",
          },
          revalidated: "none",
        },
      );
      expect(body).toContain("> [!TIP]");
      expect(body).toContain("All 1 / 1 linked-issue ACs verified");
      expect(body).toContain(`> - ✅ ${ac.slice(2)}`);
      expect(body).not.toContain("> [!WARNING]");
    }
  });

  test("AC parsing fails safe on qualified or pre-decorated lines", () => {
    for (const [ac, rendered] of [
      ["- AC-1 — not ready; unit tests met", "- ❌ AC-1 — not ready; unit tests met"],
      ["- AC-1 — partly met", "- ⚠️ AC-1 — partly met"],
      ["- AC-1 — met in part", "- ⚠️ AC-1 — met in part"],
      ["✅ AC-1 — not fully met", "- ❌ AC-1 — not fully met"],
      ["- AC-1 — not fully met", "- ❌ AC-1 — not fully met"],
      ["- AC-1 — never met", "- ❌ AC-1 — never met"],
    ] as const) {
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        {
          report: {
            schema: "mstar.report/v1",
            headSha: "e7c109b",
            overview: "Fixes it.",
            linkedIssueAc: ac,
            verified: "none",
            rejected: "none",
            planToFix: "none",
          },
          revalidated: "none",
        },
      );
      expect(body).not.toContain("> [!TIP]");
      expect(body).not.toMatch(/All \d+ \/ \d+ linked-issue ACs verified/);
      expect(body).toContain("> [!WARNING]");
      expect(body).toContain("Linked-issue AC: 0 / 1 passed");
      expect(body).toContain(rendered);
    }
  });

  test("AC parsing reads a status word followed by a reason as that status", () => {
    for (const ac of [
      "- AC-1 — met: tests pass",
      "- AC-1 — met - verified by unit suite",
      "- AC-1 — met; unit tests pass",
    ] as const) {
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        {
          report: {
            schema: "mstar.report/v1",
            headSha: "e7c109b",
            overview: "Fixes it.",
            linkedIssueAc: ac,
            verified: "none",
            rejected: "none",
            planToFix: "none",
          },
          revalidated: "none",
        },
      );
      expect(body).toContain("> [!TIP]");
      expect(body).toContain("All 1 / 1 linked-issue ACs verified");
      expect(body).toContain(`> - ✅ ${ac.slice(2)}`);
      expect(body).not.toContain("> [!WARNING]");
    }
  });

  test("AC parsing fails safe when the status before a reason is unmet or cut", () => {
    for (const [ac, rendered] of [
      ["- AC-1 — unmet: fails", "- ❌ AC-1 — unmet: fails"],
      ["- AC-1 — cut: out of scope", "- ⚠️ AC-1 — cut: out of scope"],
    ] as const) {
      const body = buildReviewBody(
        { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
        0,
        {
          report: {
            schema: "mstar.report/v1",
            headSha: "e7c109b",
            overview: "Fixes it.",
            linkedIssueAc: ac,
            verified: "none",
            rejected: "none",
            planToFix: "none",
          },
          revalidated: "none",
        },
      );
      expect(body).not.toContain("> [!TIP]");
      expect(body).not.toMatch(/All \d+ \/ \d+ linked-issue ACs verified/);
      expect(body).toContain("> [!WARNING]");
      expect(body).toContain("Linked-issue AC: 0 / 1 passed");
      expect(body).toContain(rendered);
    }
  });

  test("AC parsing takes the first explicit status segment when later segments mention met", () => {
    const body = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: "e7c109b",
          overview: "Fixes it.",
          linkedIssueAc: "- AC-1 — unmet: met on Linux only - check macOS",
          verified: "none",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "none",
      },
    );
    expect(body).not.toContain("> [!TIP]");
    expect(body).not.toContain("✅ AC-1");
    expect(body).toContain("> [!WARNING]");
    expect(body).toContain("Linked-issue AC: 0 / 1 passed");
    expect(body).toContain("- ❌ AC-1 — unmet: met on Linux only - check macOS");
  });

  test("AC parsing treats a prose segment mentioning partial as prose and reads a later met", () => {
    const ac = "- AC-1 — partial refunds are logged — met";
    const body = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: "e7c109b",
          overview: "Fixes it.",
          linkedIssueAc: ac,
          verified: "none",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "none",
      },
    );
    expect(body).toContain("> [!TIP]");
    expect(body).toContain("All 1 / 1 linked-issue ACs verified");
    expect(body).toContain(`> - ✅ ${ac.slice(2)}`);
    expect(body).not.toContain("> [!WARNING]");
  });

  test("AC parsing leaves met prose as unknown", () => {
    const body = buildReviewBody(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: "e7c109b",
          overview: "Fixes it.",
          linkedIssueAc: "- AC-1 — met the goal",
          verified: "none",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "none",
      },
    );
    expect(body).not.toContain("> [!TIP]");
    expect(body).toContain("> [!WARNING]");
    expect(body).toContain("Linked-issue AC: 0 / 1 passed");
    expect(body).toContain("- ❌ AC-1 — met the goal");
  });

  test("sinceSha merges into the top metadata line between the sha and the gate", () => {
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      kind: "review",
    });
    const body = buildPreparedReviewBody({
      output: { schema: "mstar.review/v1", verdict: "ship it" as const, findings: [] },
      omittedFindings: 0,
      round: 4,
      headSha: "0123456789abcdef0123456789abcdef01234567",
      publicationMarker,
      sinceSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    expect(body).toContain("Round 4 · `0123456` · since `bbbbbbb`");
  });

  test("0-finding ship-it bodies get round-specific empty text", () => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha,
      kind: "review",
    });
    const output: ReviewOutput = { schema: "mstar.review/v1", verdict: "ship it", findings: [] };
    const round1 = buildPreparedReviewBody({ output, omittedFindings: 0, round: 1, headSha, publicationMarker });
    expect(round1).toContain("### Findings\n\nNo open findings — ready to merge.");
    const round2 = buildPreparedReviewBody({ output, omittedFindings: 0, round: 2, headSha, publicationMarker });
    expect(round2).toContain("### Findings\n\nNo open findings — all Round 1 items are resolved.");
  });

  test("buildPreparedReviewBody propagates round, headSha, gateFloor and emptyFindingsText into the Gate Card head", () => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha,
      kind: "review",
    });
    const body = buildPreparedReviewBody({
      output: { schema: "mstar.review/v1", verdict: "ship it" as const, findings: [] },
      omittedFindings: 0,
      round: 5,
      headSha,
      publicationMarker,
      gateFloor: 60,
      emptyFindingsText: "Nothing to report.",
    });
    expect(body).toContain("## ✅ Verdict: `ship it`\n\nRound 5 · `0123456` · Gate 60");
    expect(body).toContain("### Findings\n\nNothing to report.");
    expect(body).not.toContain("## 📋 Review");
  });
});

describe("REVIEW_BODY_LIMIT clamp (qc2 F-003 / qc3 F-304)", () => {
  const fenceLines = (text: string): string[] => text.split("\n").filter((line) => /^ {0,3}`{3,}/.test(line));

  const output: ReviewOutput = {
    schema: "mstar.review/v1",
    verdict: "blocked",
    summary_md: "x".repeat(REVIEW_BODY_LIMIT + 5000),
    findings: [],
  };

  test("an over-limit assembled body is clamped under the GitHub 65536-char cap, marker/header/publication marker intact", () => {
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      kind: "review",
    });
    const body = buildPreparedReviewBody({
      output,
      omittedFindings: 0,
      round: 4,
      headSha: "0123456789abcdef0123456789abcdef01234567",
      publicationMarker,
    });
    expect(body.length).toBeLessThan(65536);
    expect(body.startsWith("<!-- mstar-inspector:review:v1 round=4 -->\n")).toBe(true);
    expect(body.trimEnd().endsWith(publicationMarker)).toBe(true);
    expect(body).toContain("…");
  });

  test("an over-limit core keeps the merged fold, header and marker intact", () => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha,
      kind: "review",
    });
    const report: ReportDoc = {
      schema: "mstar.report/v1",
      headSha,
      overview: "Adds an expiry guard.",
      linkedIssueAc: "Expiry rejected: met.",
      verified: "- suite → green",
      rejected: "none",
      planToFix: "x".repeat(REVIEW_BODY_LIMIT + 5000),
    };
    const revalidated = buildRevalidatedSection(
      { totalOpen: 1, selected: 1, assessed: 1, invalidOutput: 0, omitted: 0, capped: 0, contextCoverage: "complete" },
      [{ title: "Prior finding", disposition: "addressed", reason: "verified-fix", evidenceKind: "diff", thread: "-" }],
    );
    const reportParts = { report: { ...report, rejected: "none" }, revalidated };
    const small: ReviewOutput = {
      schema: "mstar.review/v1",
      verdict: "blocked",
      summary_md: "Clamped.",
      findings: [
        {
          mergeClass: "must-fix",
          title: "Long finding",
          file_path: "src/auth.ts",
          line_start: 1,
          line_end: 1,
          body: "x".repeat(REVIEW_BODY_LIMIT),
        },
      ],
    };

    const inner = buildReviewBody(small, 0, reportParts);
    const prepared = buildPreparedReviewBody({ output: small, omittedFindings: 0, round: 7, headSha, publicationMarker, reportParts });
    for (const clamped of [inner, prepared]) {
      expect(clamped.length).toBeLessThan(65536);
      expect(clamped).not.toContain("Plan to fix");
      expect((clamped.match(/<details>/g) ?? []).length).toBe(
        (clamped.match(/<\/details>/g) ?? []).length,
      );
      expect(clamped).toContain("- **Resolved**: Prior finding — fixed in diff.");
    }
    expect(prepared).toContain("Round 7 · `0123456`");
    expect(prepared.trimEnd().endsWith(publicationMarker)).toBe(true);
  });

  test("a clamp cut inside a tilde fence closes it", () => {
    const body = buildReviewBody({
      schema: "mstar.review/v1",
      verdict: "needs fixes",
      findings: [
        {
          mergeClass: "must-fix",
          title: "Tilde fence",
          file_path: "src/auth.ts",
          line_start: 1,
          line_end: 1,
          body: `~~~\n${"x".repeat(REVIEW_BODY_LIMIT)}`,
        },
      ],
    });
    expect(body.length).toBeLessThanOrEqual(REVIEW_BODY_LIMIT);
    expect(body).toContain("…");
    expect(body.split("\n").filter((line) => /^ {0,3}~{3,}/.test(line))).toHaveLength(2);
  });

  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  test("a clamp cut between the halves of an emoji leaves no lone surrogate", () => {
    const AT = "\u27E6finding-body\u27E7";
    const review = (body: string) =>
      buildReviewBody({
        schema: "mstar.review/v1",
        verdict: "blocked",
        summary_md: "x",
        findings: [{ mergeClass: "must-fix", title: "Emoji", file_path: "src/a.ts", line_start: 1, line_end: 1, body }],
      });
    const bodyAt = review(`${AT}${"y".repeat(REVIEW_BODY_LIMIT)}`).indexOf(AT);
    expect(bodyAt).toBeGreaterThan(0);
    const pad = "y".repeat(REVIEW_BODY_LIMIT);
    const firstDropped = REVIEW_BODY_LIMIT - 1 - bodyAt;
    const withEmoji = (highAt: number): string => `${pad.slice(0, highAt)}😀${pad.slice(highAt + 2)}`;
    const split = review(withEmoji(firstDropped - 1));
    expect(split.endsWith("…")).toBe(true);
    expect(split.length).toBe(REVIEW_BODY_LIMIT - 1);
    expect(split).not.toMatch(loneSurrogate);

    const whole = review(withEmoji(firstDropped - 2));
    expect(whole).toContain("😀");
    expect(whole).not.toMatch(loneSurrogate);
  });

  test("a clamp cut inside an open fence leaves no lone surrogate", () => {
    const AT = "\u27E6finding-body\u27E7";
    const review = (bodies: string[]) =>
      buildReviewBody({
        schema: "mstar.review/v1",
        verdict: "blocked",
        summary_md: "x",
        findings: bodies.map((body) => ({ mergeClass: "must-fix", title: "Emoji", file_path: "src/a.ts", line_start: 1, line_end: 1, body })),
      });
    const fence = "```\nts\n";
    const pad = "y".repeat(REVIEW_BODY_LIMIT);
    const bodyAt = review([fence, `${AT}${pad}`]).indexOf(AT);
    expect(bodyAt).toBeGreaterThan(0);
    const plain = review([fence, pad]);
    expect(plain.endsWith("\n```…")).toBe(true);
    const kept = plain.lastIndexOf("y") - bodyAt;
    expect(kept).toBeGreaterThan(0);
    const split = review([fence, `${pad.slice(0, kept)}😀${pad.slice(kept + 2)}`]);
    expect(split.endsWith("\n```…")).toBe(true);
    expect(split.length).toBeLessThanOrEqual(REVIEW_BODY_LIMIT);
    expect(split).not.toMatch(loneSurrogate);
  });

  test("within-limit bodies pass through verbatim", () => {
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha: "abc1234",
      kind: "review",
    });
    const small: ReviewOutput = { ...output, summary_md: "small" };
    const body = buildPreparedReviewBody({
      output: small,
      omittedFindings: 0,
      round: 1,
      headSha: "abc1234",
      publicationMarker,
    });
    expect(body).not.toContain("…");
    expect(body).toContain("small");
  });

  const reportDoc: ReportDoc = {
    schema: "mstar.report/v1",
    headSha: "abc1234",
    overview: "Adds an expiry guard to the auth path.",
    linkedIssueAc: "Expiry rejected: met.",
    verified: "- unit suite → green",
    rejected: "**Retry loop**: rejected — the diff never touches it.",
    planToFix: "1. Add the guard.\n2. Rerun the suite.",
  };
    const reportTailHeadings = [
      "> [!WARNING]",
      "AC checklist & verified scope",
      "**What this PR does**",
      "<summary>Revalidated findings & rejected leads",
    ];

  test("a body over the limit shortens the core, never the report tail", () => {
    const long: ReviewOutput = {
      schema: "mstar.review/v1",
      verdict: "needs fixes",
      findings: [
        {
          mergeClass: "must-fix",
          title: "Long finding",
          file_path: "src/auth.ts",
          line_start: 1,
          line_end: 1,
          body: "x".repeat(REVIEW_BODY_LIMIT),
        },
      ],
    };
    const body = buildReviewBody(long, 0, {
      report: reportDoc,
      revalidated:
        "<details><summary>Revalidated findings & rejected leads (1 prior)</summary>\n\n- **Unverifiable**: Old finding — no supporting evidence found.\n\n</details>",
    });
    expect(body.length).toBeLessThanOrEqual(REVIEW_BODY_LIMIT);
    expect(body).toContain("…");
    for (const heading of reportTailHeadings) expect(body).toContain(heading);
    expect(body.endsWith("</details>")).toBe(true);
    expect(body).toContain("- **Dismissed lead**: **Retry loop**: rejected — the diff never touches it.");
  });

  test("an over-budget body keeps the omitted-findings footer and the sections that disclose what was cut", () => {
    const findings: ReviewFinding[] = Array.from({ length: 27 }, (_, index) => ({
      mergeClass: "should-fix",
      category: "bug",
      file_path: `src/module-${index}.ts`,
      line_start: 1,
      line_end: 2,
      title: `Finding ${index}`,
      body: "x".repeat(FINDING_BODY_MAX),
    }));
    const output: ReviewOutput = {
      schema: "mstar.review/v1",
      verdict: "needs fixes",
      summary_md: "n".repeat(SUMMARY_MD_LIMIT),
      findings,
    };
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const body = buildPreparedReviewBody({
      output,
      omittedFindings: 3,
      round: 9,
      headSha,
      publicationMarker: buildPublicationMarker({
        publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        headSha,
        kind: "review",
      }),
      reportParts: {
        report: reportDoc,
        revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
      },
    });
    expect(body.length).toBeLessThanOrEqual(REVIEW_BODY_LIMIT);
    expect(body).toContain("*(+3 more findings omitted)*");
    expect(body).toContain("<summary>Revalidated findings & rejected leads");
    for (const heading of reportTailHeadings) expect(body).toContain(heading);
  });

  test("an oversized plan is ignored without dropping any report section", () => {
    const small: ReviewOutput = { schema: "mstar.review/v1", verdict: "blocked", summary_md: "Clamped.", findings: [] };
    const body = buildReviewBody(small, 0, {
      report: { ...reportDoc, planToFix: "x".repeat(REVIEW_BODY_LIMIT * 2) },
      revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
    });
    expect(body.length).toBeLessThanOrEqual(REVIEW_BODY_LIMIT);
    for (const heading of reportTailHeadings) expect(body).toContain(heading);
    expect((body.match(/<details>/g) ?? []).length).toBe(
      (body.match(/<\/details>/g) ?? []).length,
    );
    expect(body).not.toContain("Plan to fix");
  });

  test("a limit that forces degradation still keeps the merged fold and stays inside it", () => {
    const small: ReviewOutput = { schema: "mstar.review/v1", verdict: "blocked", summary_md: "Clamped.", findings: [] };
    const limit = 500;
    const body = buildReviewBody(
      small,
      0,
      {
        report: {
          ...reportDoc,
          linkedIssueAc: "a".repeat(400),
          verified: "b".repeat(400),
          rejected: "c".repeat(400),
          planToFix: "x".repeat(REVIEW_BODY_LIMIT),
        },
        revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
      },
      limit,
    );
    expect(body.length).toBeLessThanOrEqual(limit);
    expect(body).toContain("<details><summary>Revalidated findings & rejected leads");
    expect(body).not.toContain("Plan to fix");
  });

  test("without report parts the body is the pre-report shape, unchanged", () => {
    const small: ReviewOutput = { schema: "mstar.review/v1", verdict: "ship it", summary_md: "Fine.", findings: [] };
    expect(buildReviewBody(small, 2)).toBe(
      `${renderReviewMarkdown(small)}\n\n*(+2 more findings omitted)*`,
    );
    expect(buildReviewBody(small)).not.toContain("### Linked-issue AC");
  });
});

describe("agent fix prompt section", () => {
  const pr = { owner: "acme", repo: "widgets", prNumber: 42, headSha: "0123456789abcdef0123456789abcdef01234567" };
  const promptOpen = "<details><summary>📋 Fix prompt for AI coding agents (2 items)</summary>";
  const promptSummary = "<summary>📋 Fix prompt for AI coding agents (2 items)</summary>";
  const verification =
    "Fix the root cause of each item, add or update targeted regression tests, and run relevant checks without weakening existing assertions.";
  const output: ReviewOutput = {
    schema: "mstar.review/v1",
    verdict: "needs fixes",
    summary_md: "Two issues found in the diff.",
    findings: [
      finding("nit", "Naming nit"),
      finding("should-fix", "Fractional expiry comparison"),
      finding("must-fix", "Unbounded loop"),
    ],
  };
  const promptBlock = (body: string): string => {
    const start = body.indexOf(promptOpen);
    const end = body.indexOf("</details>", start);
    return start < 0 || end < 0 ? "" : body.slice(start, end + "</details>".length);
  };

  test("buildReviewBody places the ordered prompt block directly below the overview and above findings", () => {
    const body = buildReviewBody(
      output,
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: pr.headSha,
          overview: "Adds an expiry guard.",
          linkedIssueAc: "none",
          verified: "none",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
      },
      REVIEW_BODY_LIMIT,
      null,
      { pr },
    );
    expect(body.split(promptOpen)).toHaveLength(2);
    const block = promptBlock(body);
    expect(block).toContain("acme/widgets#42");
    expect(block).toContain("(head 0123456)");
    expect(block).not.toContain(pr.headSha);
    expect(block).toContain(verification);
    const mustFixAt = block.indexOf("[must-fix]");
    const shouldFixAt = block.indexOf("[should-fix]");
    expect(mustFixAt).toBeGreaterThan(-1);
    expect(shouldFixAt).toBeGreaterThan(mustFixAt);
    expect(block).not.toContain("Naming nit");
    expect(body.indexOf(promptSummary)).toBeGreaterThan(body.indexOf("**What this PR does**"));
    expect(body.indexOf(promptSummary)).toBeLessThan(body.indexOf("### Findings"));
  });

  test("no prompt for empty findings or nit-only output", () => {
    const empty = buildReviewBody(
      { ...output, verdict: "ship it", findings: [] },
      0,
      undefined,
      REVIEW_BODY_LIMIT,
      null,
      { pr },
    );
    expect(empty).not.toContain("<summary>📋 Fix prompt for AI coding agents");
    const nitOnly = buildReviewBody(
      { ...output, verdict: "ship it", findings: [finding("nit", "Naming nit")] },
      0,
      undefined,
      REVIEW_BODY_LIMIT,
      null,
      { pr },
    );
    expect(nitOnly).not.toContain("<summary>📋 Fix prompt for AI coding agents");
  });

  test("tight limit keeps the assembled body within the limit and truncates or drops the prompt", () => {
    const longOutput: ReviewOutput = {
      ...output,
      findings: [{ ...finding("must-fix", "Unbounded loop"), body: "x".repeat(2000) }],
    };
    const base = buildReviewBody(longOutput);
    const tight = base.length + 2 + 600;
    const truncated = buildReviewBody(
      longOutput,
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: pr.headSha,
          overview: "Adds an expiry guard.",
          linkedIssueAc: "none",
          verified: "none",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
      },
      tight,
      null,
      { pr },
    );
    expect(truncated.length).toBeLessThanOrEqual(tight);
    expect(truncated).toContain("<summary>📋 Fix prompt for AI coding agents");
    const dropped = buildReviewBody(
      longOutput,
      0,
      {
        report: {
          schema: "mstar.report/v1",
          headSha: pr.headSha,
          overview: "Adds an expiry guard.",
          linkedIssueAc: "none",
          verified: "none",
          rejected: "none",
          planToFix: "none",
        },
        revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
      },
      REVIEW_BODY_LIMIT,
      null,
      { pr },
    );
    expect(dropped).toContain("<summary>📋 Fix prompt for AI coding agents");
  });

  test("buildPreparedReviewBody with pr keeps trusted markers, order, and finds the comment", () => {
    const round = 4;
    const publicationId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const publicationMarker = buildPublicationMarker({ publicationId, headSha: pr.headSha, kind: "review" });
    const report: ReportDoc = {
      schema: "mstar.report/v1",
      headSha: pr.headSha,
      overview: "Adds an expiry guard.",
      linkedIssueAc: "Expiry rejected: met.",
      verified: "- suite → green",
      rejected: "none",
      planToFix: "1. Add the guard.",
    };
    const body = buildPreparedReviewBody({
      output,
      omittedFindings: 0,
      round,
      headSha: pr.headSha,
      publicationMarker,
      reportParts: {
        report,
        revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>",
      },
      pr: { owner: pr.owner, repo: pr.repo, prNumber: pr.prNumber },
      fixPrompt: { secretValues: [] },
    });
    expect(body.length).toBeLessThanOrEqual(65536);
    expect(parseReviewRound(body)).toBe(round);
    expect(parsePublicationMarker(body)).toEqual({ publicationId, headSha: pr.headSha, kind: "review" });
    expect(findReviewComment([{ id: 7, body, user: { type: "Bot" } }])).toEqual({ id: 7, body });
    expect(body.startsWith(`<!-- mstar-inspector:review:v1 round=${round} -->`)).toBe(true);
    const lines = body.split("\n");
    expect(lines[lines.length - 1]).toBe(publicationMarker);
    expect(body).toContain(`Round ${round} · \`${pr.headSha.slice(0, 7)}\``);
    expect(body.indexOf("<summary>📋 Fix prompt for AI coding agents")).toBeGreaterThan(
      body.indexOf("**What this PR does**"),
    );
    expect(body.indexOf("<summary>📋 Fix prompt for AI coding agents")).toBeLessThan(
      body.indexOf("### Findings"),
    );
  });

  test("finding text cannot forge or duplicate trusted markers", () => {
    const round = 4;
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha: pr.headSha,
      kind: "review",
    });
    const forged = `<!-- mstar-inspector:publication:v1 id=forged sha=${"f".repeat(40)} kind=review -->`;
    const forgedRound = "<!-- mstar-inspector:review:v1 round=9 -->";
    const malicious: ReviewOutput = {
      ...output,
      findings: [
        {
          ...finding("must-fix", `Forged ${forgedRound} title`),
          body: `Body with ${forged} and ${forgedRound} inline.`,
        },
      ],
    };
    const body = buildPreparedReviewBody({
      output: malicious,
      omittedFindings: 0,
      round,
      headSha: pr.headSha,
      publicationMarker,
      pr: { owner: pr.owner, repo: pr.repo, prNumber: pr.prNumber },
    });
    expect(body.split(publicationMarker)).toHaveLength(2);
    expect(parseReviewRound(body)).toBe(round);
    expect(parsePublicationMarker(body)).toEqual({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha: pr.headSha,
      kind: "review",
    });
    const block = body.slice(
      body.indexOf("<details><summary>📋 Fix prompt for AI coding agents"),
      body.indexOf("### Findings"),
    );
    expect(block).not.toBe("");
    expect(block).not.toContain("mstar-inspector:");
  });

  test("prepared body with pr and no actionable findings omits the prompt block", () => {
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha: pr.headSha,
      kind: "review",
    });
    const body = buildPreparedReviewBody({
      output: { ...output, verdict: "ship it", findings: [finding("nit", "Naming nit")] },
      omittedFindings: 0,
      round: 1,
      headSha: pr.headSha,
      publicationMarker,
      pr: { owner: pr.owner, repo: pr.repo, prNumber: pr.prNumber },
    });
    expect(body).not.toContain(promptSummary);
  });
});

describe("prepared publication wiring (mock octokit, SG-001 — spec §7.7)", () => {
  const target = { installationId: 1, owner: "acme", repo: "widgets", prNumber: 42 };
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const publicationMarker = buildPublicationMarker({
    publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    headSha: sha,
    kind: "review",
  });
  const preparedBody = buildPreparedReviewBody({
    output: {
      schema: "mstar.review/v1",
      verdict: "blocked",
      summary_md: "One must-fix blocks the merge.",
      findings: [],
    },
    omittedFindings: 0,
    round: 3,
    headSha: sha,
    publicationMarker,
  });
  const sendInput = {
    ...target,
    headSha: sha,
    round: 3,
    targetCommentId: 7,
    body: preparedBody,
    publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    // The sender's exact App identity, required to attribute an adoption.
    githubAppId: 1001,
    appLogin: "acme-inspector[bot]",
  };

  type Calls = {
    listRoute?: unknown;
    listParams?: Record<string, unknown>;
    updateParams?: Record<string, unknown>;
    createParams?: Record<string, unknown>;
  };

  type MockComment = {
    id: number;
    body?: string | null;
    user?: { type?: string; login?: string } | null;
    /** The RAW REST shape the provider returns (snake_case). */
    performed_via_github_app?: { id?: number } | null;
  };

  function mockOctok(comments: MockComment[], updateError?: unknown, scanDelayMs = 0) {
    const calls: Calls = {};
    const octokit: PostOctokit = {
      paginate: mock(
        async (route: unknown, params: Record<string, unknown>): Promise<MockComment[]> => {
          calls.listRoute = route;
          calls.listParams = params;
          if (scanDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, scanDelayMs));
          return comments;
        },
      ),
      rest: {
        issues: {
          listComments: mock(async (_params: Record<string, unknown>) => {
            throw new Error("unexpected: listComments is driven through paginate");
          }),
          updateComment: mock(async (params: Record<string, unknown>) => {
            calls.updateParams = params;
            if (updateError) throw updateError;
            return {};
          }),
          createComment: mock(async (params: Record<string, unknown>) => {
            calls.createParams = params;
            return { data: { id: 101 } };
          }),
        },
      },
    };
    return { calls, octokit };
  }

  test("plan: paginates the full comment list with the issues.listComments call shape (WF-001)", async () => {
    const { calls, octokit } = mockOctok([]);
    await planReviewUpsertWithOctokit(octokit, target);
    expect(calls.listRoute).toBe(octokit.rest.issues.listComments);
    expect(calls.listParams).toEqual({
      owner: "acme",
      repo: "widgets",
      issue_number: 42,
      per_page: 100,
    });
  });

  test("plan: create on a miss; update (commentId, round=N+1) on a bot marker hit", async () => {
    const miss = await planReviewUpsertWithOctokit(mockOctok([{ id: 1, body: "a human comment" }]).octokit, target);
    expect(miss).toEqual({ action: "create", round: 1 });
    const hit = await planReviewUpsertWithOctokit(
      mockOctok([{ id: 7, body: "<!-- mstar-inspector:review:v1 round=2 -->\nReview 2", user: { type: "Bot" } }]).octokit,
      target,
    );
    expect(hit).toEqual({ action: "update", commentId: 7, round: 3 });
  });

  test("send (create plan): publishes the EXACT prepared body and returns the response id", async () => {
    const { calls, octokit } = mockOctok([]);
    const result = await postPreparedReviewWithOctokit(octokit, { ...sendInput, targetCommentId: null });
    expect(result).toEqual({ commentId: 101 });
    expect(calls.updateParams).toBeUndefined();
    expect(calls.createParams).toMatchObject({ owner: "acme", repo: "widgets", issue_number: 42 });
    expect(calls.createParams!.body).toBe(preparedBody);
  });

  test("send (update plan): the target's expected previous version is verified, then patched with the exact body", async () => {
    const { calls, octokit } = mockOctok([
      { id: 7, body: "<!-- mstar-inspector:review:v1 round=2 -->\nRound 2", user: { type: "Bot" } },
    ]);
    const result = await postPreparedReviewWithOctokit(octokit, sendInput);
    expect(result).toEqual({ commentId: 7 });
    expect(calls.createParams).toBeUndefined();
    expect(calls.updateParams).toMatchObject({ owner: "acme", repo: "widgets", comment_id: 7 });
    expect(calls.updateParams!.body).toBe(preparedBody);
  });

  test("send: an exact-body replay on the target is ADOPTED without mutation (response-lost recovery)", async () => {
    const { calls, octokit } = mockOctok([
      { id: 7, body: preparedBody, user: { type: "Bot", login: "acme-inspector[bot]" } },
    ]);
    const result = await postPreparedReviewWithOctokit(octokit, sendInput);
    expect(result).toEqual({ commentId: 7 });
    expect(calls.updateParams).toBeUndefined();
    expect(calls.createParams).toBeUndefined();
  });

  test("send: an exact body from a FOREIGN App is never adopted — nothing sent, no proof", async () => {
    // Same bot login, DIFFERENT raw App id: the id wins and the adoption refuses.
    const { calls, octokit } = mockOctok([
      {
        id: 7,
        body: preparedBody,
        user: { type: "Bot", login: "acme-inspector[bot]" },
        performed_via_github_app: { id: 2002 },
      },
    ]);
    const failure = await postPreparedReviewWithOctokit(octokit, sendInput).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PublicationAuthorityUnavailable);
    expect((failure as Error).message).toMatch(/cannot be verified — nothing was sent/);
    expect(calls.updateParams).toBeUndefined();
    expect(calls.createParams).toBeUndefined();
  });

  test("send: an exact body with NO verifiable App identity is never adopted", async () => {
    const { calls, octokit } = mockOctok([{ id: 7, body: preparedBody, user: { type: "Bot" } }]);
    const failure = await postPreparedReviewWithOctokit(octokit, { ...sendInput, githubAppId: undefined, appLogin: undefined }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(PublicationAuthorityUnavailable);
    expect(calls.updateParams).toBeUndefined();
    expect(calls.createParams).toBeUndefined();
  });

  test("send: the raw performed_via_github_app id alone authorizes an adoption", async () => {
    // A different login is irrelevant when the provider states OUR App id.
    const { calls, octokit } = mockOctok([
      {
        id: 7,
        body: preparedBody,
        user: { type: "Bot", login: "renamed-installer[bot]" },
        performed_via_github_app: { id: 1001 },
      },
    ]);
    await expect(postPreparedReviewWithOctokit(octokit, sendInput)).resolves.toEqual({ commentId: 7 });
    expect(calls.updateParams).toBeUndefined();
    expect(calls.createParams).toBeUndefined();
  });

  test("send: a stated App id with no expected App id is unverifiable, so no adoption", async () => {
    const { calls, octokit } = mockOctok([
      { id: 7, body: preparedBody, user: { type: "Bot", login: "acme-inspector[bot]" }, performed_via_github_app: { id: 1001 } },
    ]);
    const failure = await postPreparedReviewWithOctokit(octokit, { ...sendInput, githubAppId: undefined }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(PublicationAuthorityUnavailable);
    expect(calls.updateParams).toBeUndefined();
    expect(calls.createParams).toBeUndefined();
  });

  test("send: an exact body carrying ANOTHER publication's marker is never adopted", async () => {
    const { calls, octokit } = mockOctok([
      { id: 7, body: preparedBody, user: { type: "Bot", login: "acme-inspector[bot]" } },
    ]);
    const failure = await postPreparedReviewWithOctokit(octokit, {
      ...sendInput,
      publicationId: "ffffffff-0000-4000-8000-000000000000",
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PublicationAuthorityUnavailable);
    expect(calls.updateParams).toBeUndefined();
    expect(calls.createParams).toBeUndefined();
  });

  test("send: the frozen instant is checked AFTER the scan, at the mutation itself", async () => {
    const { calls, octokit } = mockOctok(
      [{ id: 7, body: "<!-- mstar-inspector:review:v1 round=2 -->\nRound 2", user: { type: "Bot" } }],
      undefined,
      40,
    );
    await expect(
      postPreparedReviewWithOctokit(octokit, { ...sendInput, notAfterMs: Date.now() + 20 }),
    ).rejects.toBeInstanceOf(PublicationDeadlineSpent);

    expect(calls.updateParams).toBeUndefined();
    expect(calls.createParams).toBeUndefined();
  });

  test("send: a spent instant refuses the create fallback too — nothing is created", async () => {
    const { calls, octokit } = mockOctok([]);
    await expect(
      postPreparedReviewWithOctokit(octokit, { ...sendInput, targetCommentId: null, notAfterMs: Date.now() - 1 }),
    ).rejects.toBeInstanceOf(PublicationDeadlineSpent);
    expect(calls.createParams).toBeUndefined();
  });

  test("send (degraded): the same instant refuses its mutation", async () => {
    const { calls, octokit } = mockOctok([]);
    await expect(
      postPreparedDegradedWithOctokit(octokit, {
        appId: "11111111-2222-3333-4444-555555555555",
        installationId: 123,
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: "a".repeat(40),
        round: 1,
        targetCommentId: null,
        body: "<!-- mstar-inspector:review-degraded:v1 round=1 -->\nDegraded",
        publicationId: "pub-degraded",
        notAfterMs: Date.now() - 1,
      }),
    ).rejects.toBeInstanceOf(PublicationDeadlineSpent);
    expect(calls.createParams).toBeUndefined();
    expect(calls.updateParams).toBeUndefined();
  });

  test("send: a changed target (newer round / replaced body) is a definitive rejection — never overwritten", async () => {
    const newer = mockOctok([{ id: 7, body: "<!-- mstar-inspector:review:v1 round=9 -->\nnewer", user: { type: "Bot" } }]);
    // The unified candidate classification reports a newer round as the
    // conflict it is (the observer draws the same line before certification).
    await expect(postPreparedReviewWithOctokit(newer.octokit, sendInput)).rejects.toThrow(/newer round/);
    const human = mockOctok([{ id: 7, body: "<!-- mstar-inspector:review:v1 round=2 -->", user: { type: "User" } }]);
    await expect(postPreparedReviewWithOctokit(human.octokit, sendInput)).rejects.toThrow(/expected previous version/);
  });

  test("send: a bot marker appearing after a create plan is adopted only on an exact-body match, else rejected", async () => {
    const foreign = mockOctok([{ id: 9, body: "<!-- mstar-inspector:review:v1 round=5 -->\nsomeone else", user: { type: "Bot" } }]);
    // Round 5 is newer than this publication's round 3: the creation is
    // refused as that conflict, never as an adoptable marker.
    await expect(postPreparedReviewWithOctokit(foreign.octokit, { ...sendInput, targetCommentId: null })).rejects.toThrow(
      /newer round/,
    );
    const replay = mockOctok([
      { id: 9, body: preparedBody, user: { type: "Bot", login: "acme-inspector[bot]" } },
    ]);
    await expect(postPreparedReviewWithOctokit(replay.octokit, { ...sendInput, targetCommentId: null })).resolves.toEqual({
      commentId: 9,
    });
  });

  test("a create response WITHOUT a comment id is an unprovable publication → throws (§7.7 step 8)", async () => {
    const { octokit } = mockOctok([]);
    (octokit.rest.issues.createComment as ReturnType<typeof mock>).mockImplementation(async () => ({}));
    await expect(postPreparedReviewWithOctokit(octokit, { ...sendInput, targetCommentId: null })).rejects.toThrow(
      /unprovable publication/,
    );
  });

  test("updateComment 404 on the target → create fallback with the SAME prepared body (round preserved, WF-003)", async () => {
    const notFound = Object.assign(new Error("not found"), { status: 404 });
    const { calls, octokit } = mockOctok(
      [{ id: 7, body: "<!-- mstar-inspector:review:v1 round=2 -->\nRound 2", user: { type: "Bot" } }],
      notFound,
    );
    await postPreparedReviewWithOctokit(octokit, sendInput);
    expect(calls.updateParams).toMatchObject({ comment_id: 7 });
    expect(calls.createParams!.body).toBe(preparedBody);
  });

  test("updateComment 403 (foreign App's bot marker) → create fallback with the SAME prepared body (qc2 F-002)", async () => {
    const forbidden = Object.assign(new Error("forbidden"), { status: 403 });
    const { calls, octokit } = mockOctok(
      [{ id: 7, body: "<!-- mstar-inspector:review:v1 round=2 -->\nforeign bot", user: { type: "Bot" } }],
      forbidden,
    );
    await postPreparedReviewWithOctokit(octokit, sendInput);
    expect(calls.createParams!.body).toBe(preparedBody);
  });

  test("updateComment 403 with retry-after (secondary rate limit) → rethrows unchanged, never a CREATE fallback", async () => {
    const limited = Object.assign(new Error("You have exceeded a secondary rate limit"), {
      status: 403,
      response: { headers: { "retry-after": "60" } },
    });
    const { calls, octokit } = mockOctok(
      [{ id: 7, body: "<!-- mstar-inspector:review:v1 round=2 -->\nReview 2", user: { type: "Bot" } }],
      limited,
    );
    await expect(postPreparedReviewWithOctokit(octokit, sendInput)).rejects.toBe(limited);
    expect(calls.updateParams).toMatchObject({ comment_id: 7 });
    expect(calls.createParams).toBeUndefined();
  });

  test("non-403/404 updateComment errors rethrow (no fallback)", async () => {
    const { octokit } = mockOctok(
      [{ id: 7, body: "<!-- mstar-inspector:review:v1 round=2 -->\nReview 2", user: { type: "Bot" } }],
      new Error("rate limited"),
    );
    await expect(postPreparedReviewWithOctokit(octokit, sendInput)).rejects.toThrow("rate limited");
  });

  test("blocked and ship it both send with NO review event, never REQUEST_CHANGES/APPROVE (mapping spec §2)", async () => {
    for (const verdict of ["blocked", "ship it"] as const) {
      const marker = buildPublicationMarker({ publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", headSha: sha, kind: "review" });
      const body = buildPreparedReviewBody({
        output: { schema: "mstar.review/v1", verdict, summary_md: "x", findings: [] },
        omittedFindings: 0,
        round: 1,
        headSha: sha,
        publicationMarker: marker,
      });
      const { calls, octokit } = mockOctok([]);
      await postPreparedReviewWithOctokit(octokit, { ...sendInput, body, targetCommentId: null });
      for (const captured of [calls.listParams, calls.updateParams, calls.createParams]) {
        if (captured === undefined) continue;
        expect("event" in captured).toBe(false);
        expect(JSON.stringify(captured)).not.toContain("REQUEST_CHANGES");
        expect(JSON.stringify(captured)).not.toContain("APPROVE");
      }
      expect(calls.createParams).toBeDefined();
      expect(String(calls.createParams!.body)).toContain(`Verdict: \`${verdict}\``);
    }
  });

  test("deep envelope sends COMMENT-only via the Issues API: pulls.createReview never touched", async () => {
    const marker = buildPublicationMarker({ publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", headSha: sha, kind: "review" });
    const body = buildPreparedReviewBody({
      output: {
        schema: "mstar.review/v1",
        verdict: "needs fixes",
        summary_md: "Deep three-stage parent-session review.",
        findings: [],
      },
      omittedFindings: 0,
      round: 1,
      headSha: sha,
      publicationMarker: marker,
    });
    const { calls, octokit } = mockOctok([]);
    const createReview = mock(async () => {
      throw new Error("pulls.createReview must never be called (SEC-01: COMMENT-only posting)");
    });
    const withPulls = { ...octokit, rest: { ...octokit.rest, pulls: { createReview } } };
    await postPreparedReviewWithOctokit(withPulls, { ...sendInput, body, targetCommentId: null });
    expect(createReview).not.toHaveBeenCalled();
    expect(calls.createParams).toBeDefined();
    expect(String(calls.createParams!.body)).toContain("Deep three-stage parent-session review.");
  });
});

describe("certified recovery dispatch (QC2-01/QC2-02: one certified operation)", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const publicationId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const marker = buildPublicationMarker({ publicationId, headSha: sha, kind: "review" });
  const body = buildPreparedReviewBody({
    output: {
      schema: "mstar.review/v1",
      verdict: "blocked",
      summary_md: "One must-fix blocks the merge.",
      findings: [],
    },
    omittedFindings: 0,
    round: 3,
    headSha: sha,
    publicationMarker: marker,
  });
  const previousRound = {
    id: 7,
    body: "<!-- mstar-inspector:review:v1 round=2 -->\nRound 2",
    user: { type: "Bot", login: "acme-inspector[bot]" },
  };
  const sendInput = {
    installationId: 1,
    owner: "acme",
    repo: "widgets",
    prNumber: 42,
    headSha: sha,
    round: 3,
    targetCommentId: 7,
    body,
    publicationId,
    githubAppId: 1001,
    appLogin: "acme-inspector[bot]",
  };
  // SHA-256 of `previousRound.body`: the certified target content.
  const PREVIOUS_ROUND_SHA256 = "8bbbe0124d5e6d1d6ef4bfe81f3bf2d260db3970e3807e30596f7004c3a45609";
  const updateCertificate = {
    operation: "update" as const,
    evidenceDigest: "d".repeat(64),
    targetBodySha256: PREVIOUS_ROUND_SHA256,
  };
  const createCertificate = {
    operation: "create" as const,
    evidenceDigest: "e".repeat(64),
    targetBodySha256: null,
  };

  type MockComment = {
    id: number;
    body?: string | null;
    user?: { type?: string; login?: string } | null;
    performed_via_github_app?: { id?: number } | null;
  };

  function certifiedOctok(options: {
    comments: MockComment[];
    updateError?: unknown;
    head?: string | null;
    withHead?: boolean;
  }) {
    const calls: {
      update?: Record<string, unknown>;
      create?: Record<string, unknown>;
      headReads: number;
      /** Read order: the head must be re-read AFTER the comment scan. */
      order: string[];
    } = { headReads: 0, order: [] };
    const octokit: PostOctokit = {
      paginate: mock(async () => {
        calls.order.push("scan");
        return options.comments;
      }),
      rest: {
        issues: {
          listComments: mock(async () => {
            throw new Error("unexpected: listComments is driven through paginate");
          }),
          updateComment: mock(async (params: Record<string, unknown>) => {
            calls.update = params;
            if (options.updateError !== undefined) throw options.updateError;
            return {};
          }),
          createComment: mock(async (params: Record<string, unknown>) => {
            calls.create = params;
            return { data: { id: 501 } };
          }),
        },
        ...(options.withHead === false
          ? {}
          : {
              pulls: {
                get: mock(async () => {
                  calls.headReads += 1;
                  calls.order.push("head");
                  return { data: { head: { sha: options.head === undefined ? sha : options.head } } };
                }),
              },
            }),
      },
    };
    return { calls, octokit };
  }

  async function refusal(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(
      (value) => value,
      (error: unknown) => error,
    );
  }

  test("a certified update whose target vanished refuses — never a create", async () => {
    const { calls, octokit } = certifiedOctok({ comments: [] });
    const failure = await refusal(
      postPreparedReviewWithOctokit(octokit, { ...sendInput, authorizedDispatch: updateCertificate }),
    );
    expect(failure).toBeInstanceOf(PublicationDispatchDrift);
    expect((failure as PublicationDispatchDrift).dispatched).toBe(false);
    expect(calls.update).toBeUndefined();
    expect(calls.create).toBeUndefined();
  });

  test("a certified update refused 403/404 refuses — never a create fallback", async () => {
    for (const status of [404, 403]) {
      const { calls, octokit } = certifiedOctok({
        comments: [previousRound],
        updateError: Object.assign(new Error("refused"), { status }),
      });
      const failure = await refusal(
        postPreparedReviewWithOctokit(octokit, { ...sendInput, authorizedDispatch: updateCertificate }),
      );
      expect(failure).toBeInstanceOf(PublicationDispatchDrift);
      // The request DID reach the provider and was refused: a completed exchange.
      expect((failure as PublicationDispatchDrift).dispatched).toBe(true);
      // The refusal is self-describing, so the generic classifier proves the
      // exchange completed instead of recording a possibly-sent fiction.
      expect(dispatchFactOfSendFailure(failure)).toMatchObject({ state: "completed" });
      expect(calls.update).toMatchObject({ comment_id: 7 });
      expect(calls.create).toBeUndefined();
    }
  });

  test("a certified update proved undispatchable is not a completed exchange", async () => {
    const { octokit } = certifiedOctok({ comments: [] });
    const failure = await refusal(
      postPreparedReviewWithOctokit(octokit, { ...sendInput, authorizedDispatch: updateCertificate }),
    );
    expect((failure as PublicationDispatchDrift).status).toBeUndefined();
    expect(dispatchFactOfSendFailure(failure)).toMatchObject({ state: "possibly-sent" });
  });

  test("a certified send re-reads the head and refuses on a moved or unreadable head", async () => {
    const moved = certifiedOctok({ comments: [previousRound], head: "f".repeat(40) });
    const failure = await refusal(
      postPreparedReviewWithOctokit(moved.octokit, { ...sendInput, authorizedDispatch: updateCertificate }),
    );
    expect(failure).toBeInstanceOf(PublicationDispatchDrift);
    expect(moved.calls.headReads).toBe(1);
    expect(moved.calls.update).toBeUndefined();
    expect(moved.calls.create).toBeUndefined();

    const unreadable = certifiedOctok({ comments: [previousRound], withHead: false });
    const unreadableFailure = await refusal(
      postPreparedReviewWithOctokit(unreadable.octokit, { ...sendInput, authorizedDispatch: updateCertificate }),
    );
    expect(unreadableFailure).toBeInstanceOf(PublicationDispatchDrift);
    expect(unreadable.calls.update).toBeUndefined();
    expect(unreadable.calls.create).toBeUndefined();
  });

  test("a certified create whose target reappeared refuses — never an update", async () => {
    const { calls, octokit } = certifiedOctok({ comments: [previousRound] });
    const failure = await refusal(
      postPreparedReviewWithOctokit(octokit, { ...sendInput, authorizedDispatch: createCertificate }),
    );
    expect(failure).toBeInstanceOf(PublicationDispatchDrift);
    expect(calls.update).toBeUndefined();
    expect(calls.create).toBeUndefined();
  });

  test("a certified create adopts the exact body found at the target instead of writing", async () => {
    const { calls, octokit } = certifiedOctok({
      comments: [{ id: 7, body, user: { type: "Bot", login: "acme-inspector[bot]" } }],
    });
    await expect(
      postPreparedReviewWithOctokit(octokit, { ...sendInput, authorizedDispatch: createCertificate }),
    ).resolves.toEqual({ commentId: 7 });
    expect(calls.update).toBeUndefined();
    expect(calls.create).toBeUndefined();
  });

  test("degraded: a certified update never creates when its target is gone", async () => {
    const { calls, octokit } = certifiedOctok({ comments: [] });
    const failure = await refusal(
      postPreparedDegradedWithOctokit(octokit, {
        appId: "11111111-2222-3333-4444-555555555555",
        installationId: 1,
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: sha,
        round: 2,
        targetCommentId: 7,
        body: "<!-- mstar-inspector:review-degraded:v1 round=2 -->\nDegraded",
        publicationId: "pub-degraded",
        authorizedDispatch: updateCertificate,
      }),
    );
    expect(failure).toBeInstanceOf(PublicationDispatchDrift);
    expect(calls.create).toBeUndefined();
    expect(calls.update).toBeUndefined();
  });

  test("a certified update re-reads the head AFTER the scan and refuses a same-round body change", async () => {
    // Same round, DIFFERENT content: the certificate bound the observed body.
    const rewritten = {
      id: 7,
      body: "<!-- mstar-inspector:review:v1 round=2 -->\nRound 2 rewritten",
      user: { type: "Bot", login: "acme-inspector[bot]" },
    };
    const { calls, octokit } = certifiedOctok({ comments: [rewritten] });
    const failure = await refusal(
      postPreparedReviewWithOctokit(octokit, { ...sendInput, authorizedDispatch: updateCertificate }),
    );
    expect(failure).toBeInstanceOf(PublicationDispatchDrift);
    expect(calls.order).toEqual(["scan", "head"]);
    expect(calls.update).toBeUndefined();
    expect(calls.create).toBeUndefined();
  });

  test("a certified update refuses a conflicting marker that appeared after certification", async () => {
    const newer = { id: 9, body: "<!-- mstar-inspector:review:v1 round=9 -->\nRound 9", user: { type: "Bot", login: "acme-inspector[bot]" } };
    const newerSend = certifiedOctok({ comments: [previousRound, newer] });
    expect(
      await refusal(postPreparedReviewWithOctokit(newerSend.octokit, { ...sendInput, authorizedDispatch: updateCertificate })),
    ).toBeInstanceOf(PublicationDispatchDrift);
    expect(newerSend.calls.update).toBeUndefined();

    // Another comment carrying THIS publication id is a duplicate, not a base.
    const duplicateBody = `${previousRound.body}\n${buildPublicationMarker({ publicationId, headSha: sha, kind: "review" })}`;
    const sameId = { id: 8, body: duplicateBody, user: { type: "Bot", login: "acme-inspector[bot]" } };
    const sameIdSend = certifiedOctok({ comments: [previousRound, sameId] });
    expect(
      await refusal(postPreparedReviewWithOctokit(sameIdSend.octokit, { ...sendInput, authorizedDispatch: updateCertificate })),
    ).toBeInstanceOf(PublicationDispatchDrift);
    expect(sameIdSend.calls.update).toBeUndefined();
  });

  test("degraded: a certified update refuses a same-round body change", async () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const targetBody = "<!-- mstar-inspector:review-degraded:v1 round=1 -->\nDegraded 1";
    const rewritten = { id: 7, body: "<!-- mstar-inspector:review-degraded:v1 round=1 -->\nDegraded 1 rewritten", user: { type: "Bot" } };
    const { calls, octokit } = certifiedOctok({ comments: [rewritten] });
    const failure = await refusal(
      postPreparedDegradedWithOctokit(octokit, {
        appId: "11111111-2222-3333-4444-555555555555",
        installationId: 1,
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: sha,
        round: 2,
        targetCommentId: 7,
        body: "<!-- mstar-inspector:review-degraded:v1 round=2 -->\nDegraded 2",
        publicationId: "pub-degraded",
        authorizedDispatch: {
          operation: "update",
          evidenceDigest: "d".repeat(64),
          targetBodySha256: await sha256Hex(targetBody),
        },
      }),
    );
    expect(failure).toBeInstanceOf(PublicationDispatchDrift);
    expect(calls.update).toBeUndefined();
    expect(calls.create).toBeUndefined();
  });

  test("a create send classifies every candidate: duplicates and out-of-order conflicts never get claimed", async () => {
    // Two comments already carry the exact body: claiming one of them would be
    // an arbitrary pick, so nothing is adopted.
    const duplicate = certifiedOctok({ comments: [
      { id: 11, body, user: { type: "Bot", login: "acme-inspector[bot]" } },
      { id: 12, body, user: { type: "Bot", login: "acme-inspector[bot]" } },
    ] });
    const duplicateFailure = await refusal(
      postPreparedReviewWithOctokit(duplicate.octokit, { ...sendInput, targetCommentId: null }),
    );
    expect(duplicateFailure).toBeInstanceOf(PreparedSendRejected);
    expect(String((duplicateFailure as Error).message)).toMatch(/duplicate publication/);
    expect(duplicate.calls.create).toBeUndefined();

    // The conflicting marker comes FIRST: the old first-match loop would have
    // thrown here anyway, but the exact body behind it must never be adopted.
    const ordered = certifiedOctok({ comments: [
      { id: 13, body: "<!-- mstar-inspector:review:v1 round=5 -->\nsomeone else", user: { type: "Bot" } },
      { id: 14, body, user: { type: "Bot", login: "acme-inspector[bot]" } },
    ] });
    const orderedFailure = await refusal(
      postPreparedReviewWithOctokit(ordered.octokit, { ...sendInput, targetCommentId: null }),
    );
    expect(orderedFailure).toBeInstanceOf(PreparedSendRejected);
    expect(ordered.calls.create).toBeUndefined();
  });

  test("degraded: duplicate exact candidates are refused before claiming", async () => {
    const body = "<!-- mstar-inspector:review-degraded:v1 round=1 -->\nDegraded 1";
    const { calls, octokit } = certifiedOctok({ comments: [
      { id: 21, body, user: { type: "Bot" } },
      { id: 22, body, user: { type: "Bot" } },
    ] });
    const failure = await refusal(
      postPreparedDegradedWithOctokit(octokit, {
        appId: "11111111-2222-3333-4444-555555555555",
        installationId: 1,
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: sha,
        round: 1,
        targetCommentId: null,
        body,
        publicationId: "pub-degraded",
      }),
    );
    expect(failure).toBeInstanceOf(PreparedSendRejected);
    expect(String((failure as Error).message)).toMatch(/duplicate publication/);
    expect(calls.create).toBeUndefined();
  });

  test("a certified update refuses a foreign App at the target and accepts this App's login", async () => {
    // Same bot login, DIFFERENT App id: the id wins (the observer's rule).
    const foreign = certifiedOctok({
      comments: [{ ...previousRound, performed_via_github_app: { id: 2002 } }],
    });
    expect(
      await refusal(postPreparedReviewWithOctokit(foreign.octokit, { ...sendInput, authorizedDispatch: updateCertificate })),
    ).toBeInstanceOf(PublicationDispatchDrift);
    expect(foreign.calls.update).toBeUndefined();

    // No stated App id, but this App's own login: still this App's comment.
    const ours = certifiedOctok({ comments: [previousRound] });
    await expect(
      postPreparedReviewWithOctokit(ours.octokit, { ...sendInput, authorizedDispatch: updateCertificate }),
    ).resolves.toEqual({ commentId: 7 });
    expect(ours.calls.update).toMatchObject({ comment_id: 7 });
  });

  test("a non-Bot conflict (copied publication marker / newer round) drifts a certified update", async () => {
    const copied = certifiedOctok({
      comments: [
        previousRound,
        {
          id: 31,
          body: `${previousRound.body}\n${buildPublicationMarker({ publicationId, headSha: sha, kind: "review" })}`,
          user: { type: "User", login: "someone" },
        },
      ],
    });
    expect(
      await refusal(postPreparedReviewWithOctokit(copied.octokit, { ...sendInput, authorizedDispatch: updateCertificate })),
    ).toBeInstanceOf(PublicationDispatchDrift);
    expect(copied.calls.update).toBeUndefined();

    const humanNewer = certifiedOctok({
      comments: [previousRound, { id: 32, body: "<!-- mstar-inspector:review:v1 round=9 -->\nround 9", user: { type: "User" } }],
    });
    expect(
      await refusal(postPreparedReviewWithOctokit(humanNewer.octokit, { ...sendInput, authorizedDispatch: updateCertificate })),
    ).toBeInstanceOf(PublicationDispatchDrift);
    expect(humanNewer.calls.update).toBeUndefined();
  });

  test("the exact-body adoption at the target is gated by uniqueness and conflicts too", async () => {
    const exactTarget = { id: 7, body, user: { type: "Bot", login: "acme-inspector[bot]" } };
    // A duplicate exact copy elsewhere: neither may be claimed.
    const duplicate = certifiedOctok({
      comments: [exactTarget, { id: 41, body, user: { type: "Bot", login: "acme-inspector[bot]" } }],
    });
    expect(
      await refusal(postPreparedReviewWithOctokit(duplicate.octokit, { ...sendInput, authorizedDispatch: updateCertificate })),
    ).toMatchObject({ name: "PublicationDispatchDrift" });
    expect(duplicate.calls.update).toBeUndefined();

    // A newer round elsewhere: the certified state moved, nothing is claimed.
    const newer = certifiedOctok({
      comments: [exactTarget, { id: 42, body: "<!-- mstar-inspector:review:v1 round=9 -->\nround 9", user: { type: "Bot" } }],
    });
    expect(
      await refusal(postPreparedReviewWithOctokit(newer.octokit, { ...sendInput, authorizedDispatch: updateCertificate })),
    ).toMatchObject({ name: "PublicationDispatchDrift" });
    expect(newer.calls.update).toBeUndefined();
    expect(newer.calls.create).toBeUndefined();
  });

  test("the dispatch fence re-checks the live certificate, not only the lease", async () => {
    const claim = { holder: "recovery", epoch: 3, untilMs: 10_000 };
    const guardRow = {
      holder: "recovery",
      lease_epoch: 3,
      lease_until_ms: 10_000,
      // A refund/drift moved the action after authorization: the certificate no
      // longer authorizes this send even though the lease is still live.
      recovery_action: "ready-to-send",
      action_evidence_digest: updateCertificate.evidenceDigest,
    };
    const db = {
      prepare: () => ({ bind: () => ({ first: async () => guardRow }) }),
    } as unknown as D1Like;
    const { calls, octokit } = certifiedOctok({ comments: [previousRound] });
    const failure = await refusal(
      postPreparedReviewWithOctokit(octokit, { ...sendInput, authorizedDispatch: updateCertificate }, {
        kind: "journal",
        db,
        nowMs: () => 1_000,
        publicationId,
        claim,
        evidenceDigest: updateCertificate.evidenceDigest,
      }),
    );
    expect(failure).toBeInstanceOf(PublicationAuthorityUnavailable);
    expect(calls.update).toBeUndefined();
    expect(calls.create).toBeUndefined();
  });
});


const botReviewMarker = (id: number, round: number) => ({
  id,
  body: `<!-- mstar-inspector:review:v1 round=${round} -->\nReview ${round}`,
  user: { type: "Bot" },
});

type Calls = {
  listRoute?: unknown;
  listParams?: Record<string, unknown>;
  updateParams?: Record<string, unknown>;
  createParams?: Record<string, unknown>;
};

type MockComment = { id: number; body?: string | null; user?: { type?: string } | null };

const degradedBotMarker = (id: number, round: number) => ({
  id,
  body: `<!-- mstar-inspector:review-degraded:v1 round=${round} -->\n**Review degraded: output failed schema validation**`,
  user: { type: "Bot" },
});

describe("parseDegradedRound / findDegradedComment / planDegradedUpsert", () => {
  test("parses a well-formed degraded marker; null on malformed / absent", () => {
    expect(parseDegradedRound("<!-- mstar-inspector:review-degraded:v1 round=2 -->\nbody")).toBe(2);
    expect(parseDegradedRound("<!-- mstar-inspector:review-degraded:v1 round=abc -->")).toBeNull();
    expect(parseDegradedRound("no marker")).toBeNull();
  });

  test("chain separation: a real review marker is a MISS for the degraded scan and vice versa", () => {
    expect(findDegradedComment([botReviewMarker(7, 2)])).toBeNull();
    expect(findReviewComment([degradedBotMarker(7, 2)])).toBeNull();
    expect(planDegradedUpsert([botReviewMarker(7, 2)])).toEqual({ action: "create", round: 1 });
    expect(planUpsert([degradedBotMarker(7, 2)])).toEqual({ action: "create", round: 1 });
  });

  test("bot-authorship gate + prefix restriction + create/update plan mirror the review chain", () => {
    expect(findDegradedComment([{ id: 9, body: "<!-- mstar-inspector:review-degraded:v1 round=5 -->\nplanted", user: { type: "User" } }])).toBeNull();
    expect(planDegradedUpsert([degradedBotMarker(7, 5)])).toEqual({ action: "update", commentId: 7, round: 6 });
    expect(planDegradedUpsert([{ id: 8, body: "a human comment", user: { type: "User" } }])).toEqual({
      action: "create",
      round: 1,
    });
    expect(planDegradedUpsert([degradedBotMarker(7, 2), degradedBotMarker(8, 1)], new Set([7]))).toEqual({
      action: "update",
      commentId: 8,
      round: 2,
    });
  });

  test("findDegradedComments collects ALL bot-authored degraded markers (Bugbot round-2 fix)", () => {
    expect(findDegradedComments([degradedBotMarker(7, 2), degradedBotMarker(8, 1)])).toEqual([
      { id: 7, body: degradedBotMarker(7, 2).body },
      { id: 8, body: degradedBotMarker(8, 1).body },
    ]);
    expect(
      findDegradedComments([
        { id: 1, body: "a human comment", user: { type: "User" } },
        botReviewMarker(9, 3),
        degradedBotMarker(7, 2),
      ]),
    ).toEqual([{ id: 7, body: degradedBotMarker(7, 2).body }]);
    expect(findDegradedComments([])).toEqual([]);
  });
});

describe("buildDegradedBody", () => {
  const input = { error: "not valid ReviewOutput JSON", rawOutput: "not json at all", round: 2 };

  test("marker line, headline, error line, and the raw excerpt behind a details collapse", () => {
    const body = buildDegradedBody(input);
    const lines = body.split("\n");
    expect(lines[0]).toBe("<!-- mstar-inspector:review-degraded:v1 round=2 -->");
    expect(lines[1]).toBe("**Review degraded: output failed schema validation**");
    expect(body).toContain("not valid ReviewOutput JSON");
    expect(body).toContain("<details>");
    expect(body).toContain("not json at all");
  });

  test("excerpt is REDACTED BEFORE truncation — a secret never survives, whole or partial (AL-1)", () => {
    const secret = "ghp_" + "a".repeat(36);
    const inside = buildDegradedBody({ ...input, rawOutput: `${"x".repeat(500)} ${secret} ${"y".repeat(2000)}` });
    expect(inside).not.toContain(secret);
    expect(inside).toContain("[REDACTED]");
    const straddling = buildDegradedBody({ ...input, rawOutput: `${"x".repeat(980)} ${secret}` });
    expect(straddling).not.toContain(secret);
    expect(straddling).not.toContain("ghp_");
  });

  test("the ERROR line is redacted too — a zod `received` token never reaches the body (AL-1)", () => {
    const token = "ghp_" + "b".repeat(36);
    const body = buildDegradedBody({
      ...input,
      error: `schema validation failed at verdict: Invalid enum value. Expected 'ship it' | 'needs fixes' | 'blocked', received '${token}'`,
    });
    expect(body).not.toContain(token);
    expect(body).not.toContain("ghp_");
    expect(body).toContain("[REDACTED]");
  });

  test("excerpt ≤ 1000 chars; over-budget output is truncated with an ellipsis", () => {
    const body = buildDegradedBody({ ...input, rawOutput: "y".repeat(5000) });
    const excerpt = body.slice(body.indexOf("```\n") + 4, body.lastIndexOf("\n```"));
    expect(excerpt.length).toBe(DEGRADED_EXCERPT_LIMIT);
    expect(excerpt.endsWith("…")).toBe(true);
  });

  test("the code fence sizes past the excerpt's longest backtick run (runner prints fenced JSON)", () => {
    const body = buildDegradedBody({ ...input, rawOutput: "```json\n{\"broken\": true}\n```" });
    expect(body).toContain("````");
    const excerpt = body.slice(body.indexOf("````\n") + 5, body.lastIndexOf("\n````"));
    expect(excerpt).toContain('```json');
  });

  test("an absurdly long parse error still keeps the body under REVIEW_BODY_LIMIT", () => {
    const body = buildDegradedBody({ ...input, error: "z".repeat(REVIEW_BODY_LIMIT), round: 1 });
    expect(body.length).toBeLessThan(REVIEW_BODY_LIMIT);
  });
});

describe("prepared degraded publication wiring (mock octokit, spec §7.7)", () => {
  const degradeTarget = { installationId: 1, owner: "acme", repo: "widgets", prNumber: 42 };
  const preparedDegradedBody = buildPreparedDegradedBody({
    error: "not valid ReviewOutput JSON",
    rawOutput: "not json at all",
    round: 3,
    publicationMarker: buildPublicationMarker({
      publicationId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      kind: "degraded",
    }),
  });
  const sendInput = {
    ...degradeTarget,
    appId: "11111111-2222-3333-4444-555555555555",
    headSha: "0123456789abcdef0123456789abcdef01234567",
    round: 3,
    targetCommentId: 7 as number | null,
    body: preparedDegradedBody,
    publicationId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
  };

  function mockOctok(comments: MockComment[], updateError?: unknown) {
    const calls: Calls = {};
    const octokit: PostOctokit = {
      paginate: mock(
        async (route: unknown, params: Record<string, unknown>): Promise<MockComment[]> => {
          calls.listRoute = route;
          calls.listParams = params;
          return comments;
        },
      ),
      rest: {
        issues: {
          listComments: mock(async (_params: Record<string, unknown>) => {
            throw new Error("unexpected: listComments is driven through paginate");
          }),
          updateComment: mock(async (params: Record<string, unknown>) => {
            calls.updateParams = params;
            if (updateError) throw updateError;
            return {};
          }),
          createComment: mock(async (params: Record<string, unknown>) => {
            calls.createParams = params;
            return { data: { id: 202 } };
          }),
        },
      },
    };
    return { calls, octokit };
  }

  test("no degraded marker → createComment with the EXACT prepared degraded body", async () => {
    const { calls, octokit } = mockOctok([{ id: 1, body: "a human comment" }]);
    const result = await postPreparedDegradedWithOctokit(octokit, { ...sendInput, targetCommentId: null });
    expect(result).toEqual({ posted: true, commentId: 202 });
    expect(calls.createParams).toMatchObject({ owner: "acme", repo: "widgets", issue_number: 42 });
    expect(calls.createParams!.body).toBe(preparedDegradedBody);
  });

  test("a REAL review marker does not satisfy the degraded scan — still creates", async () => {
    const { calls, octokit } = mockOctok([botReviewMarker(7, 3)]);
    await postPreparedDegradedWithOctokit(octokit, { ...sendInput, targetCommentId: null });
    expect(calls.updateParams).toBeUndefined();
    expect(calls.createParams!.body).toBe(preparedDegradedBody);
  });

  test("degraded marker hit → the expected previous version is verified then patched with the exact body", async () => {
    const { calls, octokit } = mockOctok([degradedBotMarker(7, 2)]);
    const result = await postPreparedDegradedWithOctokit(octokit, sendInput);
    expect(result).toEqual({ posted: true, commentId: 7 });
    expect(calls.updateParams).toMatchObject({ comment_id: 7 });
    expect(calls.updateParams!.body).toBe(preparedDegradedBody);
  });

  test("404 on the planned target → create fallback with the SAME prepared body (round preserved)", async () => {
    const notFound = Object.assign(new Error("not found"), { status: 404 });
    const recovery = mockOctok([degradedBotMarker(7, 2)], notFound);
    const result = await postPreparedDegradedWithOctokit(recovery.octokit, sendInput);
    expect(result).toEqual({ posted: true, commentId: 202 });
    expect(recovery.calls.createParams!.body).toBe(preparedDegradedBody);
  });

  test("403 with retry-after (secondary rate limit) on the degraded target → rethrows unchanged, never a CREATE fallback", async () => {
    const limited = Object.assign(new Error("You have exceeded a secondary rate limit"), {
      status: 403,
      response: { headers: { "retry-after": "60" } },
    });
    const throttled = mockOctok([degradedBotMarker(7, 2)], limited);
    await expect(postPreparedDegradedWithOctokit(throttled.octokit, sendInput)).rejects.toBe(limited);
    expect(throttled.calls.updateParams).toMatchObject({ comment_id: 7 });
    expect(throttled.calls.createParams).toBeUndefined();
  });

  test("a changed target (non-degraded body / wrong round) is a definitive rejection", async () => {
    const newer = mockOctok([{ id: 7, body: "<!-- mstar-inspector:review-degraded:v1 round=9 -->\nnewer", user: { type: "Bot" } }]);
    await expect(postPreparedDegradedWithOctokit(newer.octokit, sendInput)).rejects.toThrow(/newer round/);
  });
});

describe("deleteDegradedComment wiring (mock octokit, Bugbot lifecycle)", () => {
  const degradeInput = {
    appId: "11111111-2222-3333-4444-555555555555",
    installationId: 1,
    owner: "acme",
    repo: "widgets",
    prNumber: 42,
    error: "",
    rawOutput: "",
  };

  type DeleteCalls = {
    listParams?: Record<string, unknown>;
    deleteParams: Array<Record<string, unknown>>;
  };

  function mockOctok(comments: MockComment[], deleteError?: unknown) {
    const calls: DeleteCalls = { deleteParams: [] };
    const octokit: PostOctokit = {
      paginate: mock(
        async (_route: unknown, params: Record<string, unknown>): Promise<MockComment[]> => {
          calls.listParams = params;
          return comments;
        },
      ),
      rest: {
        issues: {
          listComments: mock(async () => {
            throw new Error("unexpected: listComments is driven through paginate");
          }),
          updateComment: mock(async () => {
            throw new Error("unexpected: no update on the delete path");
          }),
          createComment: mock(async () => {
            throw new Error("unexpected: no create on the delete path");
          }),
          deleteComment: mock(async (params: Record<string, unknown>) => {
            calls.deleteParams.push(params);
            if (deleteError && calls.deleteParams.length === 1) throw deleteError;
            return {};
          }),
        },
      },
    };
    return { calls, octokit };
  }

  test("a bot-authored degraded comment is deleted via the Issues comments API", async () => {
    const { calls, octokit } = mockOctok([degradedBotMarker(7, 2)]);
    const outcome = await deleteDegradedCommentWithOctokit(octokit, degradeInput);
    expect(calls.listParams).toEqual({ owner: "acme", repo: "widgets", issue_number: 42, per_page: 100 });
    expect(calls.deleteParams).toEqual([{ owner: "acme", repo: "widgets", comment_id: 7 }]);
    expect(outcome).toEqual({ deleted: 1, skipped: 0, errors: [], rateLimited: { primary: 0, secondary: 0 } });
  });

  test("no degraded comment → no delete call, zero outcome", async () => {
    const { calls, octokit } = mockOctok([{ id: 1, body: "a human comment", user: { type: "User" } }]);
    const outcome = await deleteDegradedCommentWithOctokit(octokit, degradeInput);
    expect(calls.deleteParams).toEqual([]);
    expect(outcome).toEqual({ deleted: 0, skipped: 0, errors: [], rateLimited: { primary: 0, secondary: 0 } });
  });

  test("a human-planted degraded marker is never deleted (bot-authorship gate)", async () => {
    const { calls, octokit } = mockOctok([
      { id: 9, body: "<!-- mstar-inspector:review-degraded:v1 round=5 -->\nplanted", user: { type: "User" } },
    ]);
    const outcome = await deleteDegradedCommentWithOctokit(octokit, degradeInput);
    expect(calls.deleteParams).toEqual([]);
    expect(outcome).toEqual({ deleted: 0, skipped: 0, errors: [], rateLimited: { primary: 0, secondary: 0 } });
  });

  test("foreign-first ordering: first match 403, second ours → ours deleted, no throw", async () => {
    const { calls, octokit } = mockOctok(
      [degradedBotMarker(7, 2), degradedBotMarker(8, 1)],
      Object.assign(new Error("forbidden"), { status: 403 }),
    );
    const outcome = await deleteDegradedCommentWithOctokit(octokit, degradeInput);
    expect(calls.deleteParams).toEqual([
      { owner: "acme", repo: "widgets", comment_id: 7 },
      { owner: "acme", repo: "widgets", comment_id: 8 },
    ]);
    expect(outcome).toEqual({ deleted: 1, skipped: 1, errors: [], rateLimited: { primary: 0, secondary: 0 } });
  });

  test("a secondary-rate-limit 403 is counted as rateLimited.secondary, never as a skip or an error", async () => {
    const limited = Object.assign(new Error("You have exceeded a secondary rate limit"), {
      status: 403,
      response: { headers: { "retry-after": "60" } },
    });
    const { calls, octokit } = mockOctok([degradedBotMarker(7, 2), degradedBotMarker(8, 1)], limited);
    const outcome = await deleteDegradedCommentWithOctokit(octokit, degradeInput);
    expect(calls.deleteParams).toEqual([
      { owner: "acme", repo: "widgets", comment_id: 7 },
      { owner: "acme", repo: "widgets", comment_id: 8 },
    ]);
    expect(outcome).toEqual({ deleted: 1, skipped: 0, errors: [], rateLimited: { primary: 0, secondary: 1 } });
  });

  test("a 429 is counted as rateLimited.primary and never inflates the secondary count", async () => {
    const limited = Object.assign(new Error("API rate limit exceeded for installation"), { status: 429 });
    const { calls, octokit } = mockOctok([degradedBotMarker(7, 2), degradedBotMarker(8, 1)], limited);
    const outcome = await deleteDegradedCommentWithOctokit(octokit, degradeInput);
    expect(calls.deleteParams).toEqual([
      { owner: "acme", repo: "widgets", comment_id: 7 },
      { owner: "acme", repo: "widgets", comment_id: 8 },
    ]);
    expect(outcome).toEqual({ deleted: 1, skipped: 0, errors: [], rateLimited: { primary: 1, secondary: 0 } });
  });

  test("multiple own markers → all deleted", async () => {
    const { calls, octokit } = mockOctok([degradedBotMarker(7, 2), degradedBotMarker(8, 1)]);
    const outcome = await deleteDegradedCommentWithOctokit(octokit, degradeInput);
    expect(calls.deleteParams).toEqual([
      { owner: "acme", repo: "widgets", comment_id: 7 },
      { owner: "acme", repo: "widgets", comment_id: 8 },
    ]);
    expect(outcome).toEqual({ deleted: 2, skipped: 0, errors: [], rateLimited: { primary: 0, secondary: 0 } });
  });

  test("non-403 error on one match → others still attempted, error surfaced in the outcome", async () => {
    const { calls, octokit } = mockOctok(
      [degradedBotMarker(7, 2), degradedBotMarker(8, 1)],
      new Error("rate limited"),
    );
    const outcome = await deleteDegradedCommentWithOctokit(octokit, degradeInput);
    expect(calls.deleteParams).toEqual([
      { owner: "acme", repo: "widgets", comment_id: 7 },
      { owner: "acme", repo: "widgets", comment_id: 8 },
    ]);
    expect(outcome).toEqual({ deleted: 1, skipped: 1, errors: ["rate limited"], rateLimited: { primary: 0, secondary: 0 } });
  });

  test("missing octokit surface → outcome error, never throws", async () => {
    const bare = {} as PostOctokit;
    const outcome = await deleteDegradedCommentWithOctokit(bare, degradeInput);
    expect(outcome).toEqual({ deleted: 0, skipped: 0, errors: [expect.stringContaining("missing rest.issues")], rateLimited: { primary: 0, secondary: 0 } });
  });
});

describe("missing octokit surface → per-chain error noun (review feedback fix)", () => {
  test("the review chain names the review comment; the degraded chain names the degraded comment", async () => {
    const bare = {} as PostOctokit;
    await expect(
      postPreparedReviewWithOctokit(bare, {
        installationId: 1,
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: "0123456789abcdef0123456789abcdef01234567",
        round: 1,
        targetCommentId: null,
        body: "prepared",
        publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      }),
    ).rejects.toThrow(/cannot publish the prepared review/);
    await expect(
      postPreparedDegradedWithOctokit(bare, {
        appId: "11111111-2222-3333-4444-555555555555",
        installationId: 1,
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: "0123456789abcdef0123456789abcdef01234567",
        round: 1,
        targetCommentId: null,
        body: "prepared degraded",
        publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      }),
    ).rejects.toThrow(/cannot publish the prepared degraded comment/);
  });
});

describe("createReviewCommenter — bounded transport seam + live App identity (§7.11.1/§7.5)", () => {
  const ENV = { APP_ID: "1001", PRIVATE_KEY: "" };
  const SCOPE = { appId: "app-1", installationId: 123, owner: "acme", repo: "widgets", prNumber: 42 };

  type SeamCall = { url: string; method: string; signal: AbortSignal | null };
  function recordingFetch(): { calls: SeamCall[]; impl: CommenterFetch } {
    const calls: SeamCall[] = [];
    const impl: CommenterFetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET", signal: init?.signal ?? null });
      if (url.endsWith("/app")) {
        return new Response(JSON.stringify({ id: 1001, slug: "acme-inspector" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          token: "ghs_test",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          repositories: [{ id: 1, name: "widgets" }],
          permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write" },
          repository_selection: "selected",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    return { calls, impl };
  }

  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  function severGlobalFetch(): void {
    globalThis.fetch = (async (_input: unknown, _init?: RequestInit): Promise<Response> => {
      throw new Error("global fetch must not be used — the request escaped the bounded seam");
    }) as typeof fetch;
  }

  test("the identity probe uses GET /app and returns the LIVE App id + slug", async () => {
    const { calls, impl } = recordingFetch();
    severGlobalFetch();
    const commenter = createReviewCommenter({ ...ENV, PRIVATE_KEY: await testAppPem() }, { fetchImpl: impl });

    expect(await commenter.getAppIdentity!()).toEqual({ githubAppId: 1001, slug: "acme-inspector" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.github.com/app");
    expect(calls[0]!.method).toBe("GET");
    expect(await commenter.getAppIdentity!()).toEqual({ githubAppId: 1001, slug: "acme-inspector" });
    expect(calls).toHaveLength(1);
  });

  test("the token mint and every token-authenticated call travel through the seam, never the global fetch", async () => {
    const { calls, impl } = recordingFetch();
    severGlobalFetch();
    const commenter = createReviewCommenter({ ...ENV, PRIVATE_KEY: await testAppPem() }, { fetchImpl: impl });

    const grant = await commenter.getInstallationToken({ scope: SCOPE, purpose: "review-write" });
    expect(grant.token).toBe("ghs_test");
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://api.github.com/app/installations/123/access_tokens",
    ]);
  });

  test("getCiStatus bounds token mint plus CI fetch under one short timeout and clears its timer", async () => {
    const pem = await testAppPem();
    jest.useFakeTimers();
    try {
      const pending = Promise.withResolvers<Response>();
      const commenter = createReviewCommenter(
        { ...ENV, PRIVATE_KEY: pem },
        { fetchImpl: () => pending.promise },
      );
      const promise = commenter.getCiStatus!({ scope: SCOPE, headSha: "a".repeat(40) });
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      expect(jest.getTimerCount()).toBeGreaterThan(0);
      jest.advanceTimersByTime(2_500);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      await expect(promise).resolves.toBe("none");
      expect(jest.getTimerCount()).toBe(0);
      pending.resolve(new Response("late", { status: 500 }));
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    } finally {
      jest.useRealTimers();
    }
  });

  test("getCiStatus honours a caller timeoutMs and skips fetch when non-positive", async () => {
    let fetchCalled = false;
    const commenter = createReviewCommenter(
      { ...ENV, PRIVATE_KEY: await testAppPem() },
      {
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response("nope", { status: 500 });
        },
      },
    );
    expect(
      await commenter.getCiStatus!({ scope: SCOPE, headSha: "a".repeat(40), timeoutMs: 0 }),
    ).toBe("none");
    expect(fetchCalled).toBe(false);
  });

  test("a non-blank answer that is not the expected shape fails closed to null (identity unavailable)", async () => {
    severGlobalFetch();
    const commenter = createReviewCommenter(
      { ...ENV, PRIVATE_KEY: await testAppPem() },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ id: 1001, slug: "" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
    );

    expect(await commenter.getAppIdentity!()).toBeNull();
  });

  test("observePublication walks the complete REST comments and re-reads the PR head", async () => {
    const head = "0123456789abcdef0123456789abcdef01234567";
    const body = [
      "<!-- mstar-inspector:review:v1 round=2 -->",
      "",
      "Review body.",
      "",
      buildPublicationMarker({ publicationId: "pub-1", headSha: head, kind: "review" }),
    ].join("\n");
    const urls: string[] = [];
    const impl: CommenterFetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/app")) {
        return new Response(JSON.stringify({ id: 1001, slug: "acme-inspector" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/access_tokens")) {
        return new Response(
          JSON.stringify({
            token: "ghs_test",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            repositories: [{ id: 1, name: "widgets" }],
            permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write" },
            repository_selection: "selected",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/issues/42/comments")) {
        return new Response(
          JSON.stringify([
            {
              id: 77,
              body,
              user: { login: "acme-inspector[bot]", type: "Bot" },
              performed_via_github_app: { id: 1001 },
            },
          ]),
          // One page, no Link header: the provider says the walk ended here.
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/pulls/42")) {
        return new Response(JSON.stringify({ head: { sha: head } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected request ${url}`);
    };
    severGlobalFetch();
    const commenter = createReviewCommenter({ ...ENV, PRIVATE_KEY: await testAppPem() }, { fetchImpl: impl });

    const observation = await commenter.observePublication!({
      installationId: 123,
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
      githubAppId: 1001,
      publicationId: "pub-1",
      headSha: head,
      kind: "review",
      round: 2,
      targetCommentId: null,
      body,
      bodySha256: await sha256Hex(body),
    });

    expect(observation.kind).toBe("found");
    if (observation.kind !== "found") throw new Error(`expected an exact hit, got ${observation.kind}`);
    expect(observation.commentId).toBe(77);
    expect(observation.evidence.exactCandidateProvenance).toBe("app-id");
    expect(observation.evidence.headSha).toBe(head);
    expect(urls.some((url) => url.includes("/pulls/42"))).toBe(true);
  });

  test("without the seam the instance still uses the runtime global fetch (consumer default unchanged)", async () => {
    const globalCalls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      globalCalls.push(String(input));
      return new Response(JSON.stringify({ id: 1001, slug: "acme-inspector" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const commenter = createReviewCommenter({ ...ENV, PRIVATE_KEY: await testAppPem() });
    expect(await commenter.getAppIdentity!()).toEqual({ githubAppId: 1001, slug: "acme-inspector" });
    expect(globalCalls).toEqual(["https://api.github.com/app"]);
  });

  test("silences @octokit/rest default console.error/warn on HTTP 422 in a fresh module load while still throwing", async () => {
    // @octokit/core binds console.error/console.warn at module load time, so
    // an in-process spy installed after comment.ts is imported cannot observe
    // the default logger. Run in a fresh Bun process and patch console first.
    const pem = await testAppPem();
    const script = `
const errorCalls = [];
const warnCalls = [];
console.error = (...args) => { errorCalls.push(args); };
console.warn = (...args) => { warnCalls.push(args); };
globalThis.fetch = async () => {
  throw new Error("global fetch must not be used");
};

const { createReviewCommenter } = await import("./src/pipeline/comment.ts");
const env = { APP_ID: "1001", PRIVATE_KEY: process.env.TEST_APP_PEM };
const scope = { appId: "app-1", installationId: 123, owner: "acme", repo: "widgets", prNumber: 42 };

const rest422Fetch = async (input) => {
  const url = String(input);
  if (url.includes("/access_tokens")) {
    return new Response(
      JSON.stringify({
        token: "ghs_test",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        repositories: [{ id: 1, name: "widgets" }],
        permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write" },
        repository_selection: "selected",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  return new Response(
    JSON.stringify({ message: "Validation Failed", errors: [{ message: "Line could not be resolved" }] }),
    { status: 422, headers: { "content-type": "application/json" } },
  );
};
const auth422Fetch = async () =>
  new Response(
    JSON.stringify({ message: "Validation Failed" }),
    { status: 422, headers: { "content-type": "application/json" } },
  );

let restStatus = null;
try {
  await createReviewCommenter(env, { fetchImpl: rest422Fetch }).planReviewUpsert({
    ...scope,
    body: "review body",
    round: 1,
  });
} catch (err) {
  restStatus = err?.status ?? null;
}

let authStatus = null;
try {
  await createReviewCommenter(env, { fetchImpl: auth422Fetch }).getInstallationToken({
    scope,
    purpose: "review-write",
  });
} catch (err) {
  authStatus = err?.status ?? null;
}

process.stdout.write(JSON.stringify({ restStatus, authStatus, errorCalls: errorCalls.length, warnCalls: warnCalls.length }));
`;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, TEST_APP_PEM: pem },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(new TextDecoder().decode(proc.stderr)).toBe("");
    const result = JSON.parse(new TextDecoder().decode(proc.stdout)) as {
      restStatus: number | null;
      authStatus: number | null;
      errorCalls: number;
      warnCalls: number;
    };
    expect(result).toEqual({
      restStatus: 422,
      authStatus: 422,
      errorCalls: 0,
      warnCalls: 0,
    });
  });
});

describe("dashboard PR details URL", () => {
  const BADGE: RerunBadge = {
    publicOrigin: "https://reviews.example.com",
    workspaceRef: "ws/alpha",
    targetId: "target/alpha",
    owner: TEST_OWNER,
    repo: TEST_REPO,
    prNumber: TEST_PR_NUMBER,
  };
  const BADGE_URL =
    `https://reviews.example.com/dashboard/ws%2Falpha/repos/target%2Falpha` +
    `?tab=pull-requests&pr=${TEST_OWNER}/${TEST_REPO}/${TEST_PR_NUMBER}`;
  const SCOPE: Scope = {
    appId: TEST_APP_ID,
    installationId: 123,
    owner: TEST_OWNER,
    repo: TEST_REPO,
    prNumber: TEST_PR_NUMBER,
  };
  const TARGET_ID = `target-${TEST_APP_ID}`;
  const PR_URL =
    `https://reviews.example.com/dashboard/default/repos/${TARGET_ID}` +
    `?tab=pull-requests&pr=${TEST_OWNER}/${TEST_REPO}/${TEST_PR_NUMBER}`;

  function setOrigin(db: TestD1, origin: string): void {
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES (?, ?, '2026-12-27T00:00:00.000Z', 'operator')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(PUBLIC_ORIGIN_KEY, origin);
  }

  function setSuppression(db: TestD1, suppress: boolean): void {
    db.raw
      .prepare(
        `INSERT INTO workspace_rerun_badge_settings
           (workspace_id, suppress_public_repo_badge, updated_by, updated_at)
         VALUES ('default', ?, 'owner', '2026-12-27T00:00:00.000Z')
         ON CONFLICT(workspace_id) DO UPDATE SET suppress_public_repo_badge = excluded.suppress_public_repo_badge`,
      )
      .run(suppress ? 1 : 0);
  }

  async function seedPrivacy(db: TestD1, repoPrivate: number | null): Promise<void> {
    await createReviewBotsStore(db).upsertPullRequest({
      appId: TEST_APP_ID,
      targetId: TARGET_ID,
      owner: TEST_OWNER,
      repo: TEST_REPO,
      prNumber: TEST_PR_NUMBER,
      state: "open",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      updatedAt: "2026-12-27T00:00:00.000Z",
      repoPrivate,
    });
  }

  test("builds the exact PR detail URL without rerun and delegates the rerun badge", () => {
    expect(buildDashboardPrUrl(BADGE)).toBe(BADGE_URL);
    expect(BADGE_URL).not.toContain("rerun=1");
    expect(buildRerunBadgeUrl(BADGE)).toBe(`${BADGE_URL}&rerun=1`);
  });

  test("safeDeploymentMode defaults unset and invalid values to self-hosted", () => {
    expect(safeDeploymentMode("saas")).toBe("saas");
    expect(safeDeploymentMode("self-hosted")).toBe("self-hosted");
    expect(safeDeploymentMode(undefined)).toBe("self-hosted");
    expect(safeDeploymentMode("invalid")).toBe("self-hosted");
  });

  test("resolver returns undefined when public_origin is null or the active target is absent", async () => {
    const db = await createSeededTestD1();
    expect(await resolveDashboardPrUrlForScope(db, "self-hosted", SCOPE)).toBeUndefined();

    setOrigin(db, "https://reviews.example.com");
    expect(
      await resolveDashboardPrUrlForScope(db, "self-hosted", { ...SCOPE, owner: "other-owner" }),
    ).toBeUndefined();

    db.raw.prepare("UPDATE review_targets SET deleted_at = datetime('now') WHERE app_id = ?").run(TEST_APP_ID);
    expect(await resolveDashboardPrUrlForScope(db, "self-hosted", SCOPE)).toBeUndefined();
  });

  test("resolver returns the URL when suppression is off regardless of privacy", async () => {
    const db = await createSeededTestD1();
    setOrigin(db, "https://reviews.example.com");
    setSuppression(db, false);
    await seedPrivacy(db, 0);
    expect(await resolveDashboardPrUrlForScope(db, "self-hosted", SCOPE)).toBe(PR_URL);
  });

  test("resolver fails closed when suppression is on and repo_private is 0 or NULL", async () => {
    const publicDb = await createSeededTestD1();
    setOrigin(publicDb, "https://reviews.example.com");
    setSuppression(publicDb, true);
    await seedPrivacy(publicDb, 0);
    expect(await resolveDashboardPrUrlForScope(publicDb, "self-hosted", SCOPE)).toBeUndefined();

    const unknownDb = await createSeededTestD1();
    setOrigin(unknownDb, "https://reviews.example.com");
    setSuppression(unknownDb, true);
    await seedPrivacy(unknownDb, null);
    expect(await resolveDashboardPrUrlForScope(unknownDb, "self-hosted", SCOPE)).toBeUndefined();
  });

  test("resolver returns the URL when suppression is on and repo_private is 1", async () => {
    const db = await createSeededTestD1();
    setOrigin(db, "https://reviews.example.com");
    setSuppression(db, true);
    await seedPrivacy(db, 1);
    expect(await resolveDashboardPrUrlForScope(db, "self-hosted", SCOPE)).toBe(PR_URL);
  });

  test("resolver fails open on a lookup exception", async () => {
    const db = await createSeededTestD1();
    setOrigin(db, "https://reviews.example.com");
    const failing: D1Like = {
      prepare: (query: string) => {
        if (query.includes("review_targets")) throw new Error("d1 down");
        return db.prepare(query);
      },
      batch: (statements) => db.batch(statements),
    };
    expect(await resolveDashboardPrUrlForScope(failing, "self-hosted", SCOPE)).toBeUndefined();
  });
});

describe("Gate Card V1.1 placement and legacy V1 identity (contract §5)", () => {
  const report: ReportDoc = {
    schema: "mstar.report/v1",
    headSha: "abc1234",
    overview: "Adds an expiry guard to the auth path.",
    linkedIssueAc: "Expiry rejected: met.",
    verified: "- unit suite → green",
    rejected: "**Retry loop**: rejected — the diff never touches it.",
    planToFix: "1. Add the guard.\n2. Rerun the suite.",
  };
  const v2Output: ReviewOutput = {
    schema: "mstar.review/v1",
    verdict: "ship it",
    summary_md: "One minor caching issue.",
    findings: [
      {
        mergeClass: "may-fix",
        category: "perf",
        file_path: "src/cache/manifest.ts",
        line_start: 42,
        line_end: 42,
        title: "Cache parsed manifest between invocations",
        body: "Repeatedly parses the same manifest on warm calls.",
      },
    ],
    tally: {
      verdict: "ship it",
      scorePct: 94,
      tally: { mustFix: 0, shouldFix: 0, mayFix: 1, nit: 0 },
      chatHeader: "ship it · 94% (mergeable)",
      band: "mergeable",
      confidence: { pct: 87, tier: "high" },
      dimensions: {
        correctness: { applicable: true, weight: 45, score: 94, factors: ["may-fix-finding"] },
        security_contracts: { applicable: false, weight: 25, score: null, factors: [] },
        spec_alignment: { applicable: true, weight: 15, score: 100, factors: [] },
        verification_hygiene: { applicable: true, weight: 15, score: 100, factors: [] },
      },
      calibration_status: SCORING_V2_CALIBRATION_STATUS,
      score_version: SCORING_V2_SCORE_VERSION,
    },
  };

  test("Gate Card V1.1 keeps head/meta/table/breakdown intact and places the overview after </details>", () => {
    const body = buildReviewBody(
      v2Output,
      0,
      { report, revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>" },
      REVIEW_BODY_LIMIT,
      null,
      undefined,
      null,
      { round: 2, headSha: "e7c109b123456789", gateFloor: 80 },
    );
    expect(body.startsWith("## ✅ Verdict: `ship it` · 94 / 100")).toBe(true);
    expect(body).not.toContain("High confidence");
    expect(body).toContain("Round 2 · `e7c109b` · Gate 80 passed");
    expect(body).not.toContain("Confidence 87%");
    expect(body).toContain("| 🔴 Must-fix | 🟠 Should-fix | 🟡 May-fix | ⚪ Nit |");
    expect(body).toContain("<details><summary>Score breakdown</summary>");
    expect(body).toContain(`- Review confidence: 87% (High), ${SCORING_V2_CALIBRATION_STATUS} calibration.`);
    expect(CALIBRATION_STATUSES).toContain(SCORING_V2_CALIBRATION_STATUS);
    expect(body).toContain("- Confidence limits: none.");
    const detailsClose = body.indexOf("</details>");
    const overviewAt = body.indexOf("**What this PR does**: Adds an expiry guard to the auth path.");
    const findingsAt = body.indexOf("### Findings");
    expect(overviewAt).toBeGreaterThan(detailsClose);
    expect(overviewAt).toBeLessThan(findingsAt);
    expect(body.split("\n").filter((line) => line === "### Findings")).toHaveLength(1);
  });

  test("Gate Card V1.1 renders the delivery score cap only for the capped score version", () => {
    const capped: ReviewOutput = {
      ...v2Output,
      tally: { ...v2Output.tally!, scorePct: 85, caps: ["partial-seat-coverage"] },
    };
    const body = buildReviewBody(capped);
    expect(body).toContain("- Confidence limits: some seats unfinished.");
    expect(body).toContain("- Delivery score cap: 85 (see confidence limits).");

    const legacy: ReviewOutput = {
      ...v2Output,
      tally: {
        ...v2Output.tally!,
        scorePct: 85,
        caps: ["partial-seat-coverage"],
        score_version: "scoring-v2.0-beta.2",
      },
    };
    const legacyBody = buildReviewBody(legacy);
    expect(legacyBody).toContain("- Confidence limits: some seats unfinished.");
    expect(legacyBody).not.toContain("Delivery score cap");

    const unversioned = buildReviewBody({
      ...v2Output,
      tally: { ...v2Output.tally!, scorePct: 85, caps: ["partial-seat-coverage"], score_version: undefined },
    });
    expect(unversioned).not.toContain("Delivery score cap");
  });

  test("Gate Card V1.1 renders the 80 ceiling for an incomplete verdict cap", () => {
    const capped: ReviewOutput = {
      ...v2Output,
      tally: {
        ...v2Output.tally!,
        verdict: "incomplete",
        scorePct: 80,
        caps: ["incomplete-verdict"],
        score_version: SCORING_V2_SCORE_VERSION,
      },
    };
    const body = buildReviewBody(capped);
    expect(body).toContain("<details><summary>Score breakdown</summary>");
    expect(body).toContain("- Delivery score cap: 80 (see confidence limits).");
  });

  test("legacy V1 output with confidence-free tally has no score breakdown and is byte-identical to the renderer", () => {
    const legacy: ReviewOutput = {
      schema: "mstar.review/v1",
      verdict: "needs fixes",
      summary_md: "Two issues found in the diff.",
      findings: [finding("should-fix", "Fractional expiry comparison")],
      tally: {
        verdict: "needs fixes",
        scorePct: 45,
        tally: { mustFix: 0, shouldFix: 2, nit: 1 },
        chatHeader: "unused here",
      },
    };
    const body = buildReviewBody(legacy);
    expect(body).toBe(renderReviewMarkdown(legacy));
    expect(body).not.toContain("<details><summary>Score breakdown</summary>");
  });

  test("Gate Card V1.1 clamps under REVIEW_BODY_LIMIT while preserving markers and closing </details>", () => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha,
      kind: "review",
    });
    const body = buildPreparedReviewBody({
      output: { ...v2Output, summary_md: "x".repeat(REVIEW_BODY_LIMIT + 5_000) },
      omittedFindings: 0,
      round: 2,
      headSha,
      publicationMarker,
      reportParts: { report, revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>" },
      gateFloor: 80,
    });
    expect(body.length).toBeLessThanOrEqual(REVIEW_BODY_LIMIT);
    expect(body.startsWith("<!-- mstar-inspector:review:v1 round=2 -->\n")).toBe(true);
    expect(body.trimEnd().endsWith(publicationMarker)).toBe(true);
    const opens = (body.match(/<details>/g) ?? []).length;
    const closes = (body.match(/<\/details>/g) ?? []).length;
    expect(opens).toBe(closes);
  });

  test("overview placement after </details> is deterministic for the empty-confidence/dimensions-less case (legacy byte-identical path)", () => {
    const legacyWithReport = buildReviewBody(
      {
        schema: "mstar.review/v1",
        verdict: "needs fixes",
        summary_md: "Two issues found in the diff.",
        findings: [finding("should-fix", "Fractional expiry comparison")],
        tally: {
          verdict: "needs fixes",
          scorePct: 45,
          tally: { mustFix: 0, shouldFix: 2, nit: 1 },
          chatHeader: "unused here",
        },
      },
      0,
      { report, revalidated: "<details><summary>Revalidated findings</summary>\n\nnone\n\n</details>" },
    );
    expect(legacyWithReport).not.toContain("<details><summary>Score breakdown</summary>");
    expect(legacyWithReport.indexOf("**What this PR does**")).toBeGreaterThan(legacyWithReport.indexOf("| 0 | **2** | 0 | **1** |"));
    expect(legacyWithReport.indexOf("**What this PR does**")).toBeLessThan(legacyWithReport.indexOf("### Findings"));
  });

  describe("gatePassed parity (Override Invariant)", () => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const publicationMarker = buildPublicationMarker({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha,
      kind: "review",
    });
    const reviewFor = (
      verdict: "needs fixes" | "blocked" | "incomplete" | "ship it",
      scorePct: number,
    ): ReviewOutput => ({
      ...v2Output,
      verdict,
      ...(verdict === "incomplete"
        ? { incomplete: { reason: "runner timed out", unscanned: ["tests/a.ts"] } }
        : {}),
      tally: { ...v2Output.tally!, verdict, scorePct },
    });

    for (const verdict of ["needs fixes", "blocked", "incomplete"] as const) {
      test(`${verdict} at or above the floor never renders 'passed' even with gatePassed: true`, () => {
        const body = buildReviewBody(
          reviewFor(verdict, 94),
          0,
          undefined,
          REVIEW_BODY_LIMIT,
          null,
          undefined,
          null,
          { round: 2, headSha, gateFloor: 80, gatePassed: true },
        );
        expect(body).toContain("Gate 80");
        expect(body).not.toContain("Gate 80 passed");
      });
    }

    test("blocked through buildPreparedReviewBody with gatePassed: true never renders 'passed'", () => {
      const body = buildPreparedReviewBody({
        output: reviewFor("blocked", 94),
        omittedFindings: 0,
        round: 2,
        headSha,
        publicationMarker,
        gateFloor: 80,
        gatePassed: true,
      });
      expect(body).toContain("Gate 80");
      expect(body).not.toContain("Gate 80 passed");
    });

    test("ship it at or above the floor renders 'passed' with gatePassed: true", () => {
      const body = buildReviewBody(
        reviewFor("ship it", 94),
        0,
        undefined,
        REVIEW_BODY_LIMIT,
        null,
        undefined,
        null,
        { round: 2, headSha, gateFloor: 80, gatePassed: true },
      );
      expect(body).toContain("Gate 80 passed");
    });

    test("ship it at or above the floor renders 'passed' when gatePassed is omitted (rc.9 fallback)", () => {
      const body = buildReviewBody(
        reviewFor("ship it", 94),
        0,
        undefined,
        REVIEW_BODY_LIMIT,
        null,
        undefined,
        null,
        { round: 2, headSha, gateFloor: 80 },
      );
      expect(body).toContain("Gate 80 passed");
    });

    test("ship it at or above the floor omits 'passed' when buildPreparedReviewBody receives gatePassed: false", () => {
      const body = buildPreparedReviewBody({
        output: reviewFor("ship it", 94),
        omittedFindings: 0,
        round: 2,
        headSha,
        publicationMarker,
        gateFloor: 80,
        gatePassed: false,
      });
      expect(body).toContain("Gate 80");
      expect(body).not.toContain("Gate 80 passed");
    });

    test("ship it below the floor omits 'passed' with gatePassed: false", () => {
      const body = buildPreparedReviewBody({
        output: reviewFor("ship it", 45),
        omittedFindings: 0,
        round: 2,
        headSha,
        publicationMarker,
        gateFloor: 80,
        gatePassed: false,
      });
      expect(body).toContain("Gate 80");
      expect(body).not.toContain("Gate 80 passed");
    });
  });
});
