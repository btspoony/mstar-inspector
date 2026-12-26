/**
 * why: Recheck wire contract tests (spec review-lifecycle §7.3) —
 * `packages/shared/src/recheck-wire.ts` `validateRecheckDoc` against a trusted input.
 *
 * Document-level distrust fails the whole document closed; a row-level fault
 * (content or row identity) only drops that row into `rejected`, so the rest
 * of the report stands:
 *   - valid doc round-trips (typed, results preserved)
 *   - exact schema + HEAD equality (stale/foreign documents rejected)
 *   - at most 25 results; a foreign or duplicate row ID drops that row alone
 *   - every other rule degrades one row: it lands in `rejected` with its index
 *     and row ID and the surviving rows form `doc.results`
 *   - addressed requires verified-fix + eligible complete catalog slice:
 *     integer ordered range inside the appropriate old/new hunk, quote match
 *     after `normalizeQuoteText` 1–4096 chars, nonblank explanation ≤1200
 *   - removed/replaced proof must intersect the original concern's old
 *     range and demonstrate the structural change (deleted-file absence,
 *     or old lines no longer standing in the cited range's own new-side
 *     counterpart; a current hunk must exist for replaced-code)
 *   - dismissed requires non-fix-dismissal and never resolves; unverifiable
 *     may have no evidence
 *   - strict shapes (exact key sets — no remote IDs in output), closed
 *     enums, integer relatedCurrentFindingIndexes
 */
import { describe, expect, test } from "bun:test";
import {
  MODEL_ITEM_MAX_CHARS,
  MODEL_MAX_ITEMS,
  MODEL_TOTAL_MAX_CHARS,
  RECHECK_MAX_TARGETS,
  validateRecheckDoc,
  validateRecheckHeadCatalog,
  type Assessment,
  type EvidenceSlice,
  type RecheckGateResult,
  type RecheckInput,
  type RecheckTarget,
} from "../../packages/shared/src/recheck-wire";
import {
  RECHECK_HUNK,
  RECHECK_SHA,
  RECHECK_SLICES_PER_TARGET,
  maxRecheckInput,
} from "../helpers/recheck-wire-fixtures";

const SHA = RECHECK_SHA;
const HUNK: EvidenceSlice = RECHECK_HUNK;

const ORIGINAL = {
  title: "Null deref risk",
  body: "Dereferencing possibly-null value.",
  filePath: "src/a.ts",
  lineStart: 8,
  lineEnd: 10,
  mergeClass: "should-fix" as const,
  category: "logic",
  fingerprintHint: "fp-1",
};

const DELETED_FILE: EvidenceSlice = {
  id: "slice-del", headSha: SHA, baseSha: "b" + "0".repeat(39), path: "src/old.ts", oldPath: null,
  kind: "deleted-file",
  oldStart: 5, oldLines: ["old line 5", "old line 6"], newStart: 0, newLines: [], addedNewLines: [],
  oldBlobOid: "oid-old", headBlobOid: null,
  absentAtHead: true, complete: true,
};

const REPLACED_HUNK: EvidenceSlice = {
  id: "slice-rep", headSha: SHA, baseSha: "b" + "0".repeat(39), path: "src/old.ts", oldPath: "src/old.ts",
  kind: "hunk",
  oldStart: 5, oldLines: ["count = a + b;", "render();"], newStart: 5, newLines: ["total = a + b;", "render();"],
  addedNewLines: [5],
  oldBlobOid: "oid-old", headBlobOid: "oid-head",
  absentAtHead: false, complete: true,
};

const REMOVED_STILL_PRESENT: EvidenceSlice = {
  id: "slice-still", headSha: SHA, baseSha: "b" + "0".repeat(39), path: "src/a.ts", oldPath: null,
  kind: "hunk",
  oldStart: 8, oldLines: ["const a = 1;", "const b = 2;"], newStart: 8, newLines: ["const a = 0;", "const b = 2;"],
  addedNewLines: [8],
  oldBlobOid: "oid-old", headBlobOid: "oid-head",
  absentAtHead: false, complete: true,
};

const INSERTED_INSIDE: EvidenceSlice = {
  id: "slice-ins", headSha: SHA, baseSha: "b" + "0".repeat(39), path: "src/a.ts", oldPath: null,
  kind: "hunk",
  oldStart: 8, oldLines: ["const a = 1;", "const b = 2;", "const c = 3;"],
  newStart: 8, newLines: ["const a = 1;", "const inserted = 0;", "const b = 2;", "const c = 3;"],
  addedNewLines: [9],
  oldBlobOid: "oid-old", headBlobOid: "oid-head",
  absentAtHead: false, complete: true,
};

const TARGET: RecheckTarget = {
  rowId: "row-1",
  findingId: "f-1",
  original: ORIGINAL,
  firstSeenSha: SHA,
  lastAssessment: null,
  associationIds: ["assoc-1"],
};

const FOREIGN_HUNK: EvidenceSlice = {
  id: "slice-foreign", headSha: SHA, baseSha: "b" + "0".repeat(39), path: "src/other.ts", oldPath: null,
  kind: "hunk",
  oldStart: 8, oldLines: ["const a = 1;", "const b = 2;", "const c = 3;"],
  newStart: 8, newLines: ["const a = 1;", "const b = null ?? 2;", "const c = 3;"],
  addedNewLines: [9],
  oldBlobOid: "oid-old", headBlobOid: "oid-head",
  absentAtHead: false, complete: true,
};

const OLD_CONCERN_IN_OLD_TS = {
  ...ORIGINAL,
  title: "Removed helper",
  filePath: "src/old.ts",
  lineStart: 5,
  lineEnd: 6,
};

function input(overrides: Partial<RecheckInput> = {}): RecheckInput {
  return {
    schema: "mstar.recheck-input/v1",
    headSha: SHA,
    targets: [TARGET],
    evidence: [HUNK, DELETED_FILE, REPLACED_HUNK, REMOVED_STILL_PRESENT, INSERTED_INSIDE],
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

function evidence(overrides: Partial<Assessment["evidence"]> = {}): NonNullable<Assessment["evidence"]> {
  return {
    kind: "current-code",
    sliceId: "slice-1",
    startLine: 9,
    endLine: 9,
    quote: "const b = null ?? 2;",
    explanation: "The null check now guards the dereference.",
    ...overrides,
  } as NonNullable<Assessment["evidence"]>;
}

function addressedResult(overrides: Partial<Assessment> = {}): Assessment {
  return {
    rowId: "row-1",
    disposition: "addressed",
    reason: "verified-fix",
    evidence: evidence(),
    relatedCurrentFindingIndexes: [],
    ...overrides,
  };
}

const TARGET_2: RecheckTarget = { ...TARGET, rowId: "row-2", findingId: "f-2", associationIds: ["assoc-2"] };

const SURVIVOR: Assessment = {
  rowId: "row-2",
  disposition: "unverifiable",
  reason: "no-evidence",
  evidence: null,
  relatedCurrentFindingIndexes: [],
};

function pairedInput(overrides: Partial<RecheckInput> = {}): RecheckInput {
  return input({ targets: [TARGET, TARGET_2], ...overrides });
}

function expectDroppedRow(
  outcome: ReturnType<typeof validateRecheckDoc>,
  expected: { index: number; rowId: string | null; error: string },
): void {
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) return;
  expect(outcome.rejected).toHaveLength(1);
  expect(outcome.rejected[0]!.index).toBe(expected.index);
  expect(outcome.rejected[0]!.rowId).toBe(expected.rowId);
  expect(outcome.rejected[0]!.error).toContain(expected.error);
  expect(outcome.doc.results.map((row) => row.rowId)).toEqual([SURVIVOR.rowId]);
}

describe("validateRecheckDoc — acceptance", () => {
  test("a valid addressed doc round-trips typed with results preserved", () => {
    const doc = { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult()] };
    const result = validateRecheckDoc(doc, input());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.doc.schema).toBe("mstar.recheck/v1");
      expect(result.doc.headSha).toBe(SHA);
      expect(result.doc.results).toHaveLength(1);
      expect(result.doc.results[0]!.evidence!.sliceId).toBe("slice-1");
    }
  });

  test("accepts a may-fix original finding on the input wire", () => {
    const mayFixTarget: RecheckTarget = { ...TARGET, original: { ...ORIGINAL, mergeClass: "may-fix" } };
    const doc = { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult()] };
    const result = validateRecheckDoc(doc, input({ targets: [mayFixTarget] }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.doc.results).toHaveLength(1);
  });

  test("unverifiable with no evidence and dismissed with no evidence are valid", () => {
    const doc = {
      schema: "mstar.recheck/v1",
      headSha: SHA,
      results: [
        { rowId: "row-1", disposition: "unverifiable", reason: "no-evidence", evidence: null, relatedCurrentFindingIndexes: [] },
        { rowId: "row-1", disposition: "dismissed", reason: "non-fix-dismissal", evidence: null, relatedCurrentFindingIndexes: [] },
      ],
    };
    for (const single of doc.results) {
      const result = validateRecheckDoc({ schema: "mstar.recheck/v1", headSha: SHA, results: [single] }, input());
      expect(result.ok).toBe(true);
    }
  });

  test("empty results are valid (nothing to report)", () => {
    const result = validateRecheckDoc({ schema: "mstar.recheck/v1", headSha: SHA, results: [] }, input());
    expect(result.ok).toBe(true);
  });

  test("removed-code with a complete deleted-file slice proving absence is eligible", () => {
    const result = addressedResult({
      evidence: evidence({
        kind: "removed-code",
        sliceId: "slice-del",
        startLine: 5,
        endLine: 6,
        quote: "old line 5\nold line 6",
      }),
    });
    const outcome = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [result] },
      input({ targets: [{ ...TARGET, original: OLD_CONCERN_IN_OLD_TS }] }),
    );
    expect(outcome.ok).toBe(true);
  });

  test("replaced-code citing the replaced old range plus its current hunk is eligible", () => {
    const result = addressedResult({
      evidence: evidence({
        kind: "replaced-code",
        sliceId: "slice-rep",
        startLine: 5,
        endLine: 5,
        quote: "count = a + b;",
      }),
    });
    const outcome = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [result] },
      input({ targets: [{ ...TARGET, original: OLD_CONCERN_IN_OLD_TS }] }),
    );
    expect(outcome.ok).toBe(true);
  });
});

describe("validateRecheckDoc — schema/HEAD/duplicate/foreign rejection", () => {
  test("wrong schema is rejected", () => {
    const result = validateRecheckDoc({ schema: "mstar.recheck/v2", headSha: SHA, results: [] }, input());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("schema");
  });

  test("a stale document (HEAD mismatch) fails closed", () => {
    const doc = { schema: "mstar.recheck/v1", headSha: "f".repeat(40), results: [] };
    const result = validateRecheckDoc(doc, input());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("does not equal the input HEAD");
  });

  test("more than 25 results are rejected", () => {
    const results = Array.from({ length: RECHECK_MAX_TARGETS + 1 }, (_, i) => ({
      rowId: `row-${i}`,
      disposition: "unverifiable",
      reason: "no-evidence",
      evidence: null,
      relatedCurrentFindingIndexes: [],
    }));
    const result = validateRecheckDoc({ schema: "mstar.recheck/v1", headSha: SHA, results }, input());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("at most 25");
  });

  test("a duplicate row ID drops only the later copy", () => {
    const doc = {
      schema: "mstar.recheck/v1",
      headSha: SHA,
      results: [
        { rowId: "row-1", disposition: "unverifiable", reason: "no-evidence", evidence: null, relatedCurrentFindingIndexes: [] },
        { rowId: "row-1", disposition: "unverifiable", reason: "budget", evidence: null, relatedCurrentFindingIndexes: [] },
      ],
    };
    const result = validateRecheckDoc(doc, input());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.results.map((row) => row.rowId)).toEqual(["row-1"]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]!.index).toBe(1);
    expect(result.rejected[0]!.error).toContain("duplicate row ID");
  });

  test("a foreign row ID (not in the input targets) drops only that row", () => {
    const doc = {
      schema: "mstar.recheck/v1",
      headSha: SHA,
      results: [{ rowId: "row-999", disposition: "unverifiable", reason: "no-evidence", evidence: null, relatedCurrentFindingIndexes: [] }],
    };
    const result = validateRecheckDoc(doc, input());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.results).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]!.rowId).toBe("row-999");
    expect(result.rejected[0]!.error).toContain("foreign row");
  });

  test("a duplicate row ID carrying an extra key drops only the later copy — identity is decided before row shape", () => {
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [addressedResult(), { rowId: "row-1", extra: 1 }],
      },
      pairedInput(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.results.map((row) => row.rowId)).toEqual(["row-1"]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]!.error).toContain("duplicate row ID");
  });

  test("a foreign row ID carrying an extra key drops only that row — identity is decided before row shape", () => {
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [addressedResult(), { rowId: "row-999", extra: 1 }],
      },
      pairedInput(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.results.map((row) => row.rowId)).toEqual(["row-1"]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]!.rowId).toBe("row-999");
    expect(result.rejected[0]!.error).toContain("foreign row");
  });
});

describe("validateRecheckDoc — addressed eligibility", () => {
  test("addressed without verified-fix drops that row", () => {
    const result = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult({ reason: "no-evidence" }), SURVIVOR] },
      pairedInput(),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: 'addressed requires reason "verified-fix"' });
  });

  test("addressed with null evidence drops that row", () => {
    const result = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult({ evidence: null }), SURVIVOR] },
      pairedInput(),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "requires eligible evidence" });
  });

  test("addressed citing a foreign slice drops that row", () => {
    const result = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult({ evidence: evidence({ sliceId: "slice-nope" }) }), SURVIVOR] },
      pairedInput(),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "foreign slice" });
  });

  test("addressed citing an incomplete slice drops that row", () => {
    const incomplete = { ...HUNK, complete: false };
    const result = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult(), SURVIVOR] },
      pairedInput({ evidence: [incomplete] }),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "incomplete" });
  });

  test("a range outside the hunk new side drops that row", () => {
    const result = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult({ evidence: evidence({ startLine: 20, endLine: 21 }) }), SURVIVOR] },
      pairedInput(),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "not inside the hunk new side" });
  });

  test("an inverted range drops that row", () => {
    const result = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult({ evidence: evidence({ startLine: 9, endLine: 8 }) }), SURVIVOR] },
      pairedInput(),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "non-negative, ordered interval" });
  });

  test("a quote that does not match the cited lines drops that row", () => {
    const result = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult({ evidence: evidence({ quote: "const b = 2;" }) }), SURVIVOR] },
      pairedInput(),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "does not match the cited new-side lines" });
  });

  test("a multi-line quote must match the contiguous cited lines", () => {
    const ok = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [addressedResult({ evidence: evidence({ startLine: 8, endLine: 9, quote: "const a = 1;\nconst b = null ?? 2;" }) })],
      },
      input(),
    );
    expect(ok.ok).toBe(true);

    const bad = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({ evidence: evidence({ startLine: 8, endLine: 9, quote: "const b = null ?? 2;\nconst a = 1;" }) }),
          SURVIVOR,
        ],
      },
      pairedInput(),
    );
    expectDroppedRow(bad, { index: 0, rowId: "row-1", error: "does not match the cited new-side lines" });
  });

  test("current-code on a deleted-file slice drops that row", () => {
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({ evidence: evidence({ sliceId: "slice-del", startLine: 5, endLine: 5, quote: "old line 5" }) }),
          SURVIVOR,
        ],
      },
      pairedInput({ targets: [{ ...TARGET, original: OLD_CONCERN_IN_OLD_TS }, TARGET_2] }),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "current-code must cite a hunk or current-head-window slice" });
  });

  test("quote bounds (1–4096 chars) drop the offending row", () => {
    const empty = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult({ evidence: evidence({ quote: "" }) }), SURVIVOR] },
      pairedInput(),
    );
    expectDroppedRow(empty, { index: 0, rowId: "row-1", error: "quote must be" });

    const oversized = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult({ evidence: evidence({ quote: "x".repeat(4097) }) }), SURVIVOR] },
      pairedInput(),
    );
    expectDroppedRow(oversized, { index: 0, rowId: "row-1", error: "4096" });
  });

  test("a non-closure row may carry a whitespace-only or empty quote", () => {
    for (const [disposition, reason] of [
      ["dismissed", "non-fix-dismissal"],
      ["unverifiable", "no-evidence"],
    ] as const) {
      for (const quote of ["", "   ", "\t"]) {
        const result = validateRecheckDoc(
          {
            schema: "mstar.recheck/v1",
            headSha: SHA,
            results: [
              { rowId: "row-1", disposition, reason, evidence: evidence({ quote }), relatedCurrentFindingIndexes: [] },
              SURVIVOR,
            ],
          },
          pairedInput(),
        );

        expect(result.ok).toBe(true);
        if (!result.ok) continue;
        expect(result.rejected).toHaveLength(0);
        expect(result.doc.results.map((row) => row.rowId)).toEqual(["row-1", "row-2"]);
      }
    }
  });

  test("a blank or over-long explanation drops that row", () => {
    const blank = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult({ evidence: evidence({ explanation: "   " }) }), SURVIVOR] },
      pairedInput(),
    );
    expectDroppedRow(blank, { index: 0, rowId: "row-1", error: "nonblank" });

    const long = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult({ evidence: evidence({ explanation: "x".repeat(1201) }) }), SURVIVOR] },
      pairedInput(),
    );
    expectDroppedRow(long, { index: 0, rowId: "row-1", error: "1200" });
  });

  test("removed-code deleted-file slice without proven absence drops that row", () => {
    const present = { ...DELETED_FILE, absentAtHead: false };
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({
            evidence: evidence({ kind: "removed-code", sliceId: "slice-del", startLine: 5, endLine: 6, quote: "old line 5\nold line 6" }),
          }),
          SURVIVOR,
        ],
      },
      pairedInput({ evidence: [present], targets: [{ ...TARGET, original: OLD_CONCERN_IN_OLD_TS }, TARGET_2] }),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "must prove absence" });
  });

  test("removed-code citing old lines still present on the hunk new side drops that row", () => {
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({
            evidence: evidence({ kind: "removed-code", sliceId: "slice-still", startLine: 9, endLine: 9, quote: "const b = 2;" }),
          }),
          SURVIVOR,
        ],
      },
      pairedInput({ targets: [{ ...TARGET, original: { ...ORIGINAL, lineStart: 9, lineEnd: 9 } }, TARGET_2] }),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "still present" });
  });

  test("a trailing blank on a still-present removed-code quote cannot forge closure", () => {
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({
            evidence: evidence({ kind: "removed-code", sliceId: "slice-still", startLine: 9, endLine: 9, quote: "const b = 2; " }),
          }),
          SURVIVOR,
        ],
      },
      pairedInput({ targets: [{ ...TARGET, original: { ...ORIGINAL, lineStart: 9, lineEnd: 9 } }, TARGET_2] }),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "still present" });
  });

  test("replaced-code citing old lines still present on the hunk new side drops that row", () => {
    for (const quote of ["const b = 2;", "const b = 2; "]) {
      const result = validateRecheckDoc(
        {
          schema: "mstar.recheck/v1",
          headSha: SHA,
          results: [
            addressedResult({
              evidence: evidence({ kind: "replaced-code", sliceId: "slice-still", startLine: 9, endLine: 9, quote }),
            }),
            SURVIVOR,
          ],
        },
        pairedInput({ targets: [{ ...TARGET, original: { ...ORIGINAL, lineStart: 9, lineEnd: 9 } }, TARGET_2] }),
      );
      expectDroppedRow(result, { index: 0, rowId: "row-1", error: "still present" });
    }
  });

  test("an insertion INSIDE the cited block cannot forge a removal: every cited line must be gone", () => {
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({
            evidence: evidence({
              kind: "removed-code",
              sliceId: "slice-ins",
              startLine: 8,
              endLine: 10,
              quote: "const a = 1;\nconst b = 2;\nconst c = 3;",
            }),
          }),
          SURVIVOR,
        ],
      },
      pairedInput({
        targets: [{ ...TARGET, original: { ...ORIGINAL, lineStart: 8, lineEnd: 10 } }, TARGET_2],
      }),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "still present" });
  });

  test("a replaced range that keeps an identical context line still proves the replacement", () => {
    const replaced = {
      ...REPLACED_HUNK,
      id: "slice-rep-context",
      oldLines: ["count = a + b;", "render();"],
      newLines: ["total = a + b;", "render();", "audit();"],
      addedNewLines: [5, 7],
    };
    const outcome = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult({
        evidence: evidence({ kind: "replaced-code", sliceId: "slice-rep-context", startLine: 5, endLine: 6, quote: "count = a + b;\nrender();" }),
      })] },
      input({ evidence: [replaced], targets: [{ ...TARGET, original: OLD_CONCERN_IN_OLD_TS }] }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.rejected).toEqual([]);
  });

  test("a replaced range whose cited text recurs elsewhere in the hunk still proves the replacement", () => {
    const recurring = {
      ...REPLACED_HUNK,
      id: "slice-rep-recur",
      oldLines: ["count = a + b;", "render();"],
      newLines: ["total = a + b;", "render();", "count = a + b;"],
      addedNewLines: [5, 7],
    };
    const outcome = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult({
        evidence: evidence({ kind: "replaced-code", sliceId: "slice-rep-recur", startLine: 5, endLine: 6, quote: "count = a + b;\nrender();" }),
      })] },
      input({ evidence: [recurring], targets: [{ ...TARGET, original: OLD_CONCERN_IN_OLD_TS }] }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.rejected).toEqual([]);
  });

  test("current-code on a renamed file is eligible (the concern's old path identifies it)", () => {
    const renamed = { ...HUNK, path: "src/b.ts", oldPath: "src/a.ts" };
    const outcome = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [addressedResult()] },
      input({ evidence: [renamed] }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.rejected).toEqual([]);
    expect(outcome.doc.results).toHaveLength(1);
  });

  test("removed-code on a path unrelated to the original concern drops that row", () => {
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({
            evidence: evidence({ kind: "removed-code", sliceId: "slice-del", startLine: 5, endLine: 6, quote: "old line 5\nold line 6" }),
          }),
          SURVIVOR,
        ],
      },
      pairedInput(),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "does not match the original concern file" });
  });

  test("current-code citing an unrelated file drops that row (lines may move, files may not)", () => {
    const foreign = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [addressedResult({ evidence: evidence({ sliceId: "slice-foreign" }) }), SURVIVOR],
      },
      pairedInput({ evidence: [FOREIGN_HUNK] }),
    );
    expectDroppedRow(foreign, { index: 0, rowId: "row-1", error: "does not match the original concern file" });

    const moved = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({ evidence: evidence({ startLine: 9, endLine: 9, quote: "const b = null ?? 2;" }) }),
        ],
      },
      input({ targets: [{ ...TARGET, original: { ...ORIGINAL, lineStart: 10, lineEnd: 10 } }] }),
    );
    expect(moved.ok).toBe(true);
  });

  test("removed/replaced proof must intersect the original concern's old range", () => {
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({
            evidence: evidence({ kind: "replaced-code", sliceId: "slice-rep", startLine: 5, endLine: 5, quote: "count = a + b;" }),
          }),
          SURVIVOR,
        ],
      },
      pairedInput({ targets: [{ ...TARGET, original: { ...OLD_CONCERN_IN_OLD_TS, lineStart: 50, lineEnd: 60 } }, TARGET_2] }),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "does not intersect" });
  });

  test("replaced-code with no current hunk drops that row (use removed-code)", () => {
    const pureDeletion = { ...REPLACED_HUNK, newLines: [] };
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({
            evidence: evidence({ kind: "replaced-code", sliceId: "slice-rep", startLine: 5, endLine: 5, quote: "count = a + b;" }),
          }),
          SURVIVOR,
        ],
      },
      pairedInput({ evidence: [pureDeletion], targets: [{ ...TARGET, original: OLD_CONCERN_IN_OLD_TS }, TARGET_2] }),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "no current hunk" });
  });
});

describe("validateRecheckDoc — disposition/reason pairing and shapes", () => {
  test("dismissed requires the non-fix rationale", () => {
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          { rowId: "row-1", disposition: "dismissed", reason: "verified-fix", evidence: null, relatedCurrentFindingIndexes: [] },
          SURVIVOR,
        ],
      },
      pairedInput(),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: 'dismissed requires reason "non-fix-dismissal"' });
  });

  test("unverifiable with a closure rationale drops that row", () => {
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          { rowId: "row-1", disposition: "unverifiable", reason: "verified-fix", evidence: null, relatedCurrentFindingIndexes: [] },
          SURVIVOR,
        ],
      },
      pairedInput(),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "unverifiable requires" });
  });

  test("evidence citing a nonexistent slice drops the row even for unverifiable/dismissed", () => {
    for (const disposition of ["unverifiable", "dismissed"] as const) {
      const reason = disposition === "unverifiable" ? "no-evidence" : "non-fix-dismissal";
      const result = validateRecheckDoc(
        {
          schema: "mstar.recheck/v1",
          headSha: SHA,
          results: [
            {
              rowId: "row-1", disposition, reason,
              evidence: { kind: "current-code", sliceId: "slice-nope", startLine: 1, endLine: 1, quote: "x", explanation: "e" },
              relatedCurrentFindingIndexes: [],
            },
            SURVIVOR,
          ],
        },
        pairedInput(),
      );
      expectDroppedRow(result, { index: 0, rowId: "row-1", error: "foreign slice" });
    }
  });

  test("relatedCurrentFindingIndexes must be non-negative integers", () => {
    for (const indexes of [[-1], [1.5], ["0"]]) {
      const result = validateRecheckDoc(
        {
          schema: "mstar.recheck/v1",
          headSha: SHA,
          results: [addressedResult({ relatedCurrentFindingIndexes: indexes as number[] }), SURVIVOR],
        },
        pairedInput(),
      );
      expectDroppedRow(result, { index: 0, rowId: "row-1", error: "non-negative integers" });
    }
  });

  test("a remote ID smuggled into a result (extra key) drops that row", () => {
    const result = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          { ...addressedResult(), threadId: "PRRT_123" },
          SURVIVOR,
        ],
      },
      pairedInput(),
    );
    expectDroppedRow(result, { index: 0, rowId: "row-1", error: "exactly" });
  });

  test("a non-object row has no identity and only lands in rejected", () => {
    const result = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: SHA, results: [SURVIVOR, "nope"] },
      pairedInput(),
    );
    expectDroppedRow(result, { index: 1, rowId: null, error: "must be an object with exactly" });
  });

  test("non-object documents fail closed", () => {
    for (const value of [null, "doc", 42, [], { schema: "mstar.recheck/v1", headSha: SHA }]) {
      const result = validateRecheckDoc(value, input());
      expect(result.ok).toBe(false);
    }
  });
});

function expectEveryRowHasVerdict(
  limitInput: RecheckInput,
  gate: RecheckGateResult,
): void {
  expect(gate.ok).toBe(true);
  if (!gate.ok) return;
  const resultIds = gate.doc.results.map((row) => row.rowId);
  const rejectionIds = gate.rejected.flatMap((row) => (row.rowId === null ? [] : [row.rowId]));
  expect(new Set(resultIds).size).toBe(resultIds.length);
  expect(new Set(rejectionIds).size).toBe(rejectionIds.length);
  for (const rejection of gate.rejected) expect(rejection.error.length).toBeGreaterThan(0);
  const verdicted = new Set([...resultIds, ...rejectionIds]);
  const missing = limitInput.targets.filter((target) => !verdicted.has(target.rowId)).map((target) => target.rowId);
  expect(missing).toEqual([]);
}

describe("validateRecheckDoc — per-row verdicts at the documented input limits", () => {
  const LIMIT_INPUT = maxRecheckInput();

  function answers(override: { index: number; row: Record<string, unknown> } | null = null): Record<string, unknown>[] {
    return LIMIT_INPUT.targets.map((target, index) => {
      if (override !== null && override.index === index) return override.row;
      return {
        rowId: target.rowId,
        disposition: "unverifiable",
        reason: "no-evidence",
        evidence: null,
        relatedCurrentFindingIndexes: [],
      };
    });
  }

  test("the fixture rides the documented row, slice and character limits", () => {
    expect(LIMIT_INPUT.targets).toHaveLength(RECHECK_MAX_TARGETS);
    expect(LIMIT_INPUT.evidence).toHaveLength(RECHECK_MAX_TARGETS * RECHECK_SLICES_PER_TARGET);
    expect(LIMIT_INPUT.discussion.items.length).toBeLessThanOrEqual(MODEL_MAX_ITEMS);
    expect(LIMIT_INPUT.discussion.items.every((item) => item.body.length === MODEL_ITEM_MAX_CHARS)).toBe(true);
    const totalChars = LIMIT_INPUT.discussion.items.reduce((sum, item) => sum + item.body.length, 0);
    expect(totalChars).toBeLessThanOrEqual(MODEL_TOTAL_MAX_CHARS);
  });

  test("a document answering every row survives row for row", () => {
    const gate = validateRecheckDoc(
      { schema: "mstar.recheck/v1", headSha: LIMIT_INPUT.headSha, results: answers() },
      LIMIT_INPUT,
    );
    expectEveryRowHasVerdict(LIMIT_INPUT, gate);
    if (!gate.ok) return;
    expect(gate.doc.results).toHaveLength(RECHECK_MAX_TARGETS);
    expect(gate.rejected).toHaveLength(0);
  });

  test("one bad row at the limits keeps its reason and costs no other row", () => {
    const bad = LIMIT_INPUT.targets[7]!;
    const gate = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: LIMIT_INPUT.headSha,
        results: answers({
          index: 7,
          row: {
            rowId: bad.rowId,
            disposition: "addressed",
            reason: "no-evidence",
            evidence: null,
            relatedCurrentFindingIndexes: [],
          },
        }),
      },
      LIMIT_INPUT,
    );
    expectEveryRowHasVerdict(LIMIT_INPUT, gate);
    if (!gate.ok) return;
    expect(gate.doc.results).toHaveLength(RECHECK_MAX_TARGETS - 1);
    expect(gate.rejected).toHaveLength(1);
    expect(gate.rejected[0]!.rowId).toBe(bad.rowId);
    expect(gate.rejected[0]!.index).toBe(7);
    expect(gate.rejected[0]!.error).toContain('addressed requires reason "verified-fix"');
  });
});

describe("validateRecheckDoc — optional relatedCurrentFindingIndexes & HEAD slices", () => {
  const HEAD_WINDOW: EvidenceSlice = {
    id: "head-ev-1",
    headSha: SHA,
    baseSha: SHA,
    path: "src/a.ts",
    oldPath: null,
    kind: "current-head-window",
    oldStart: 8,
    oldLines: [],
    newStart: 8,
    newLines: ["const a = 1;", "const b = null ?? 2;", "const c = 3;"],
    addedNewLines: [],
    oldBlobOid: null,
    headBlobOid: null,
    absentAtHead: false,
    complete: true,
  };

  const ABSENT_SLICE: EvidenceSlice = {
    id: "head-ev-2",
    headSha: SHA,
    baseSha: SHA,
    path: "src/a.ts",
    oldPath: null,
    kind: "file-absent-at-head",
    oldStart: 0,
    oldLines: [],
    newStart: 0,
    newLines: [],
    addedNewLines: [],
    oldBlobOid: null,
    headBlobOid: null,
    absentAtHead: true,
    complete: true,
  };

  test("omitted relatedCurrentFindingIndexes is accepted and defaulted to []", () => {
    const outcome = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [{ rowId: "row-1", disposition: "unverifiable", reason: "no-evidence", evidence: null }],
      },
      input(),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.rejected).toEqual([]);
    expect(outcome.doc.results).toEqual([
      {
        rowId: "row-1",
        disposition: "unverifiable",
        reason: "no-evidence",
        evidence: null,
        relatedCurrentFindingIndexes: [],
      },
    ]);
  });

  test("explicitly invalid relatedCurrentFindingIndexes drops only that row", () => {
    const outcome = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          { rowId: "row-1", disposition: "unverifiable", reason: "no-evidence", evidence: null, relatedCurrentFindingIndexes: null },
          SURVIVOR,
        ],
      },
      pairedInput(),
    );
    expectDroppedRow(outcome, { index: 0, rowId: "row-1", error: "relatedCurrentFindingIndexes must be an array" });
  });

  test("current-code citing complete current-head-window with empty addedNewLines proves addressed", () => {
    const outcome = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          {
            rowId: "row-1",
            disposition: "addressed",
            reason: "verified-fix",
            evidence: {
              kind: "current-code",
              sliceId: "head-ev-1",
              startLine: 8,
              endLine: 9,
              quote: "const a = 1;\nconst b = null ?? 2;",
              explanation: "Null coalescing is present at HEAD.",
            },
          },
        ],
      },
      input({ evidence: [HEAD_WINDOW] }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.rejected).toEqual([]);
    expect(outcome.doc.results[0]!.relatedCurrentFindingIndexes).toEqual([]);
  });

  test("current-code citing incomplete current-head-window or wrong quote drops the row", () => {
    const incomplete = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({
            evidence: evidence({ sliceId: "head-ev-1", startLine: 8, endLine: 8, quote: "const a = 1;" }),
          }),
          SURVIVOR,
        ],
      },
      pairedInput({ evidence: [{ ...HEAD_WINDOW, complete: false }] }),
    );
    expectDroppedRow(incomplete, { index: 0, rowId: "row-1", error: "incomplete" });

    const badQuote = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({
            evidence: evidence({ sliceId: "head-ev-1", startLine: 8, endLine: 8, quote: "const a = 2;" }),
          }),
          SURVIVOR,
        ],
      },
      pairedInput({ evidence: [HEAD_WINDOW] }),
    );
    expectDroppedRow(badQuote, { index: 0, rowId: "row-1", error: "does not match" });

    const wrongPath = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({
            evidence: evidence({ sliceId: "head-ev-1", startLine: 8, endLine: 8, quote: "const a = 1;" }),
          }),
          SURVIVOR,
        ],
      },
      pairedInput({ evidence: [{ ...HEAD_WINDOW, path: "src/other.ts" }] }),
    );
    expectDroppedRow(wrongPath, { index: 0, rowId: "row-1", error: "does not match the original concern file" });
  });

  test("current-code citing a hunk with no addedNewLines intersection still drops the row", () => {
    const contextOnlyHunk: EvidenceSlice = { ...HUNK, addedNewLines: [] };
    const outcome = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [addressedResult(), SURVIVOR],
      },
      pairedInput({ evidence: [contextOnlyHunk] }),
    );
    expectDroppedRow(outcome, { index: 0, rowId: "row-1", error: "unchanged context lines" });
  });

  test("removed-code citing complete file-absent-at-head accepts 0-0 and empty quote", () => {
    const outcome = validateRecheckDoc(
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
              sliceId: "head-ev-2",
              startLine: 0,
              endLine: 0,
              quote: "",
              explanation: "The file no longer exists at HEAD.",
            },
          },
        ],
      },
      input({ evidence: [ABSENT_SLICE] }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.rejected).toEqual([]);
  });

  test("removed-code citing file-absent-at-head with absentAtHead=false, complete=false, or wrong path drops the row", () => {
    const baseRow = addressedResult({
      evidence: evidence({ kind: "removed-code", sliceId: "head-ev-2", startLine: 0, endLine: 0, quote: "" }),
    });
    expectDroppedRow(
      validateRecheckDoc(
        { schema: "mstar.recheck/v1", headSha: SHA, results: [baseRow, SURVIVOR] },
        pairedInput({ evidence: [{ ...ABSENT_SLICE, absentAtHead: false }] }),
      ),
      { index: 0, rowId: "row-1", error: "must prove absence at HEAD" },
    );
    expectDroppedRow(
      validateRecheckDoc(
        { schema: "mstar.recheck/v1", headSha: SHA, results: [baseRow, SURVIVOR] },
        pairedInput({ evidence: [{ ...ABSENT_SLICE, complete: false }] }),
      ),
      { index: 0, rowId: "row-1", error: "incomplete" },
    );
    expectDroppedRow(
      validateRecheckDoc(
        { schema: "mstar.recheck/v1", headSha: SHA, results: [baseRow, SURVIVOR] },
        pairedInput({ evidence: [{ ...ABSENT_SLICE, path: "src/other.ts" }] }),
      ),
      { index: 0, rowId: "row-1", error: "does not match the original concern file" },
    );
  });

  test("removed-code citing file-absent-at-head rejects negative, inverted, and non-zero line ranges", () => {
    const cases: Array<{ startLine: number; endLine: number; error: string }> = [
      { startLine: -1, endLine: -1, error: "non-negative, ordered interval" },
      { startLine: -1, endLine: 0, error: "non-negative, ordered interval" },
      { startLine: 2, endLine: 1, error: "non-negative, ordered interval" },
      { startLine: 0, endLine: 1, error: "range must be 0-0" },
      { startLine: 1, endLine: 1, error: "range must be 0-0" },
    ];
    for (const { startLine, endLine, error } of cases) {
      const row = addressedResult({
        evidence: evidence({
          kind: "removed-code",
          sliceId: "head-ev-2",
          startLine,
          endLine,
          quote: "",
        }),
      });
      expectDroppedRow(
        validateRecheckDoc(
          { schema: "mstar.recheck/v1", headSha: SHA, results: [row, SURVIVOR] },
          pairedInput({ evidence: [ABSENT_SLICE] }),
        ),
        { index: 0, rowId: "row-1", error },
      );
    }
  });

  test("non-addressed rows reject negative and inverted evidence ranges", () => {
    for (const [disposition, reason] of [
      ["dismissed", "non-fix-dismissal"],
      ["unverifiable", "no-evidence"],
    ] as const) {
      for (const [startLine, endLine] of [
        [-1, 0],
        [5, 4],
      ] as const) {
        const result = validateRecheckDoc(
          {
            schema: "mstar.recheck/v1",
            headSha: SHA,
            results: [
              {
                rowId: "row-1",
                disposition,
                reason,
                evidence: evidence({ startLine, endLine, quote: "const b = null ?? 2;" }),
                relatedCurrentFindingIndexes: [],
              },
              SURVIVOR,
            ],
          },
          pairedInput(),
        );
        expectDroppedRow(result, { index: 0, rowId: "row-1", error: "non-negative, ordered interval" });
      }
    }
  });

  test("normalizes leading ./ when matching original.filePath against slice.path and slice.oldPath", () => {
    const fooOriginal = { ...ORIGINAL, filePath: "./src/foo.ts" };
    const fooWindow: EvidenceSlice = { ...HEAD_WINDOW, path: "src/foo.ts" };
    const fooAbsent: EvidenceSlice = { ...ABSENT_SLICE, path: "src/foo.ts" };
    const fooTarget: RecheckTarget = { ...TARGET, original: fooOriginal };

    const windowOutcome = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({
            evidence: evidence({
              kind: "current-code",
              sliceId: "head-ev-1",
              startLine: 8,
              endLine: 9,
              quote: "const a = 1;\nconst b = null ?? 2;",
            }),
          }),
        ],
      },
      input({ targets: [fooTarget], evidence: [fooWindow] }),
    );
    expect(windowOutcome.ok).toBe(true);
    if (windowOutcome.ok) expect(windowOutcome.rejected).toEqual([]);

    const absentOutcome = validateRecheckDoc(
      {
        schema: "mstar.recheck/v1",
        headSha: SHA,
        results: [
          addressedResult({
            evidence: evidence({
              kind: "removed-code",
              sliceId: "head-ev-2",
              startLine: 0,
              endLine: 0,
              quote: "",
            }),
          }),
        ],
      },
      input({
        targets: [{ ...TARGET, original: { ...ORIGINAL, filePath: "././src/foo.ts" } }],
        evidence: [fooAbsent],
      }),
    );
    expect(absentOutcome.ok).toBe(true);
    if (absentOutcome.ok) expect(absentOutcome.rejected).toEqual([]);
  });
});

describe("validateRecheckHeadCatalog", () => {
  const headWindow: EvidenceSlice = {
    id: "head-ev-1",
    headSha: SHA,
    baseSha: SHA,
    path: "src/foo.ts",
    oldPath: null,
    kind: "current-head-window",
    oldStart: 8,
    oldLines: [],
    newStart: 8,
    newLines: ["const a = 1;"],
    addedNewLines: [],
    oldBlobOid: null,
    headBlobOid: null,
    absentAtHead: false,
    complete: true,
  };
  const absentSlice: EvidenceSlice = {
    id: "head-ev-2",
    headSha: SHA,
    baseSha: SHA,
    path: "src/gone.ts",
    oldPath: null,
    kind: "file-absent-at-head",
    oldStart: 0,
    oldLines: [],
    newStart: 0,
    newLines: [],
    addedNewLines: [],
    oldBlobOid: null,
    headBlobOid: null,
    absentAtHead: true,
    complete: true,
  };
  const catalog = (slices: unknown, headSha = SHA, schema = "mstar.recheck-head-catalog/v1") => ({
    schema,
    headSha,
    slices,
  });

  test("accepts valid current-head-window and file-absent-at-head slices", () => {
    const validated = validateRecheckHeadCatalog(catalog([headWindow, absentSlice]), SHA, new Set(["ev-1"]));
    expect(validated).toEqual([headWindow, absentSlice]);
  });

  test("fails closed on document-level mismatches", () => {
    const existing = new Set(["ev-1"]);
    expect(validateRecheckHeadCatalog(null, SHA, existing)).toEqual([]);
    expect(validateRecheckHeadCatalog([], SHA, existing)).toEqual([]);
    expect(validateRecheckHeadCatalog(catalog([headWindow], "c".repeat(40)), SHA, existing)).toEqual([]);
    expect(validateRecheckHeadCatalog(catalog([headWindow], SHA, "mstar.recheck-head-catalog/v0"), SHA, existing)).toEqual([]);
    expect(validateRecheckHeadCatalog({ ...catalog([headWindow]), extra: true }, SHA, existing)).toEqual([]);
    expect(validateRecheckHeadCatalog(catalog("not-an-array"), SHA, existing)).toEqual([]);
    expect(validateRecheckHeadCatalog(catalog([headWindow]), "", existing)).toEqual([]);
  });

  test("fails closed on invalid, colliding, non-head, wrong-kind, or unsafe-path slices", () => {
    const existing = new Set(["head-ev-existing"]);
    const badSlices: unknown[] = [
      { ...headWindow, id: "head-ev-existing" },
      { ...headWindow, id: "ev-1" },
      { ...headWindow, headSha: "c".repeat(40) },
      { ...headWindow, kind: "hunk", addedNewLines: [] },
      { ...headWindow, kind: "deleted-file", absentAtHead: true },
      { ...headWindow, path: "/etc/passwd" },
      { ...headWindow, path: "src/../secret.ts" },
      { ...headWindow, path: "src\\win.ts" },
      { ...headWindow, path: ".git/config" },
      { ...headWindow, path: ".GIT" },
      { ...headWindow, path: "src/\nfile.ts" },
      { ...headWindow, path: "./src/foo.ts" },
      { ...headWindow, oldPath: "src/foo.ts" },
      { ...headWindow, absentAtHead: true },
      { ...absentSlice, absentAtHead: false },
      { ...headWindow, addedNewLines: [8] },
      { ...headWindow, oldStart: -1 },
      { ...headWindow, newStart: 1.5 },
      { ...headWindow, extra: true },
    ];
    for (const bad of badSlices) {
      expect(validateRecheckHeadCatalog(catalog([headWindow, bad]), SHA, existing)).toEqual([]);
    }
    expect(validateRecheckHeadCatalog(catalog([headWindow, headWindow]), SHA, existing)).toEqual([]);
  });
});
