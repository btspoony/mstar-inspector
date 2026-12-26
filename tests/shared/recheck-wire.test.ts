import { describe, expect, test } from "bun:test";
import {
  HEAD_SLICE_ID_PREFIX,
  normalizeQuoteText,
  validateRecheckDoc,
  validateRecheckStructure,
  type Assessment,
  type EvidenceSlice,
  type RecheckInput,
  type RecheckTarget,
} from "../../packages/shared/src/recheck-wire";
import { RECHECK_HUNK as HUNK, RECHECK_SHA as SHA } from "../helpers/recheck-wire-fixtures";

const QUOTE = HUNK.newLines.join("\n");

function target(n: number): RecheckTarget {
  return {
    rowId: `row-${n}`,
    findingId: `f-${n}`,
    original: {
      title: `Concern ${n}`,
      body: "Dereferencing possibly-null value.",
      filePath: "src/a.ts",
      lineStart: 8,
      lineEnd: 10,
      mergeClass: "should-fix",
      category: "logic",
      fingerprintHint: `fp-${n}`,
    },
    firstSeenSha: SHA,
    lastAssessment: null,
    associationIds: [],
  };
}

function addressed(rowId: string, quote: string = QUOTE): Assessment {
  return {
    rowId,
    disposition: "addressed",
    reason: "verified-fix",
    evidence: {
      kind: "current-code",
      sliceId: "slice-1",
      startLine: 8,
      endLine: 10,
      quote,
      explanation: "The null check now guards the dereference.",
    },
    relatedCurrentFindingIndexes: [],
  };
}

function input(overrides: Partial<RecheckInput> = {}): RecheckInput {
  return {
    schema: "mstar.recheck-input/v1",
    headSha: SHA,
    targets: [target(1)],
    evidence: [HUNK],
    discussion: {
      items: [],
      issueCoverage: "complete",
      issueModelCoverage: "complete",
      issueDigest: "digest",
      capturedMs: 1,
      threads: [],
    },
    ...overrides,
  };
}

describe("validateRecheckDoc — per-row degradation", () => {
  test("one imprecise quote drops only that row", () => {
    const targets = Array.from({ length: 25 }, (_, n) => target(n + 1));
    const badQuote = QUOTE.replace("null ??", "null ?");
    const results = targets.map((t, i) => addressed(t.rowId, i === 3 ? badQuote : QUOTE));

    const outcome = validateRecheckDoc({ schema: "mstar.recheck/v1", headSha: SHA, results }, input({ targets }));

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.doc.results).toHaveLength(24);
    expect(outcome.rejected).toHaveLength(1);
    expect(outcome.rejected[0]!.index).toBe(3);
    expect(outcome.rejected[0]!.rowId).toBe("row-4");
    expect(outcome.doc.results.some((row) => row.rowId === "row-4")).toBe(false);
  });

  test("CRLF line endings and trailing blanks still prove addressed", () => {
    const noisy = "const a = 1;   \r\nconst b = null ?? 2;\t\r\nconst c = 3;\r\n";
    const outcome = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressed("row-1", noisy)] },
      input(),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.doc.results).toHaveLength(1);
    expect(outcome.doc.results[0]!.disposition).toBe("addressed");
    expect(outcome.rejected).toHaveLength(0);
  });

  test("a foreign rowId drops only that row", () => {
    const targets = [target(1), target(2)];
    const results = [addressed("row-1"), addressed("row-999"), addressed("row-2")];

    const outcome = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results },
      input({ targets }),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.doc.results.map((row) => row.rowId)).toEqual(["row-1", "row-2"]);
    expect(outcome.rejected).toHaveLength(1);
    expect(outcome.rejected[0]!.index).toBe(1);
    expect(outcome.rejected[0]!.rowId).toBe("row-999");
    expect(outcome.rejected[0]!.error).toContain("foreign row");
  });

  test("a duplicate rowId drops only the later copy", () => {
    const targets = [target(1), target(2)];
    const results = [addressed("row-1"), addressed("row-1"), addressed("row-2")];

    const outcome = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results },
      input({ targets }),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.doc.results.map((row) => row.rowId)).toEqual(["row-1", "row-2"]);
    expect(outcome.rejected).toHaveLength(1);
    expect(outcome.rejected[0]!.index).toBe(1);
    expect(outcome.rejected[0]!.rowId).toBe("row-1");
    expect(outcome.rejected[0]!.error).toContain("duplicate row ID");
  });

  test("a foreign rowId with an extra key still drops only that row before row shape", () => {
    const targets = [target(1), target(2)];
    const results = [addressed("row-1"), { rowId: "row-999", extra: 1 }, addressed("row-2")];

    const outcome = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results },
      input({ targets }),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.doc.results.map((row) => row.rowId)).toEqual(["row-1", "row-2"]);
    expect(outcome.rejected[0]!.error).toContain("foreign row");
  });

  test("a duplicate rowId with an extra key still drops only the later copy before row shape", () => {
    const targets = [target(1), target(2)];
    const results = [addressed("row-1"), { rowId: "row-1", extra: 1 }, addressed("row-2")];

    const outcome = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results },
      input({ targets }),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.doc.results.map((row) => row.rowId)).toEqual(["row-1", "row-2"]);
    expect(outcome.rejected[0]!.error).toContain("duplicate row ID");
  });

  test("a whitespace-only quote cannot cite a blank line and close the row", () => {
    const blankLine: EvidenceSlice = {
      ...HUNK,
      oldLines: ["const a = 1;", "// spacer", "const c = 3;"],
      newLines: ["const a = 1;", "", "const c = 3;"],
    };
    const survivor = blankLine.newLines.join("\n");
    for (const quote of [" ", "\t", "\n"]) {
      const blankCitation = {
        ...addressed("row-1", quote),
        evidence: { ...addressed("row-1", quote).evidence!, startLine: 9, endLine: 9 },
      };
      const outcome = validateRecheckDoc(
        {
          schema: "mstar.recheck/v1",
          headSha: SHA,
          results: [blankCitation, addressed("row-2", survivor)],
        },
        input({ targets: [target(1), target(2)], evidence: [blankLine] }),
      );

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.rejected).toHaveLength(1);
      expect(outcome.rejected[0]!.rowId).toBe("row-1");
      expect(outcome.rejected[0]!.error).toContain("nonblank");
      expect(outcome.doc.results.map((row) => row.rowId)).toEqual(["row-2"]);
    }
  });
});

describe("validateRecheckStructure — row-level rowId isolation", () => {
  const rowIds = new Set(["row-1", "row-2"]);

  test("a foreign rowId drops only that row", () => {
    const outcome = validateRecheckStructure(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressed("row-1"), addressed("row-999"), addressed("row-2")] },
      { headSha: SHA, rowIds },
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.doc.results.map((row) => row.rowId)).toEqual(["row-1", "row-2"]);
    expect(outcome.rejected).toHaveLength(1);
    expect(outcome.rejected[0]!.index).toBe(1);
    expect(outcome.rejected[0]!.error).toContain("foreign row");
  });

  test("a duplicate rowId drops only the later copy", () => {
    const outcome = validateRecheckStructure(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressed("row-1"), addressed("row-1"), addressed("row-2")] },
      { headSha: SHA, rowIds },
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.doc.results.map((row) => row.rowId)).toEqual(["row-1", "row-2"]);
    expect(outcome.rejected).toHaveLength(1);
    expect(outcome.rejected[0]!.index).toBe(1);
    expect(outcome.rejected[0]!.error).toContain("duplicate row ID");
  });

  test("omitted relatedCurrentFindingIndexes defaults to [] and removed-code 0-0 blank quote passes structure gate", () => {
    expect(HEAD_SLICE_ID_PREFIX).toBe("head-ev-");
    const outcome = validateRecheckStructure(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          {
            rowId: "row-1",
            disposition: "addressed",
            reason: "verified-fix",
            evidence: {
              kind: "removed-code",
              sliceId: `${HEAD_SLICE_ID_PREFIX}1`,
              startLine: 0,
              endLine: 0,
              quote: "",
              explanation: "Absent at HEAD.",
            },
          },
          {
            rowId: "row-2",
            disposition: "unverifiable",
            reason: "no-evidence",
            evidence: null,
          },
        ],
      },
      { headSha: SHA, rowIds },
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.rejected).toEqual([]);
    expect(outcome.doc.results.map((row) => row.relatedCurrentFindingIndexes)).toEqual([[], []]);
  });
});

describe("normalizeQuoteText", () => {
  test("unifies newlines, strips line-trailing blanks and one final newline", () => {
    expect(normalizeQuoteText("a  \r\nb\t\nc\r\n")).toBe("a\nb\nc");
    expect(normalizeQuoteText("  indented")).toBe("  indented");
  });

  test("a lone CR is a line ending, and only ONE trailing newline is dropped", () => {
    expect(normalizeQuoteText("a\rb")).toBe("a\nb");
    expect(normalizeQuoteText("a\n\n")).toBe("a\n");
  });
});
