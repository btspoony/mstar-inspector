import { describe, expect, test } from "bun:test";

import { RECHECK_MAX_TARGETS, validateRecheckStructure } from "../../packages/shared/src/recheck-wire";

const HEAD = "a".repeat(40);
const ROWS = new Set(["row-1", "row-2"]);

function doc(results: unknown[]): unknown {
  return { schema: "mstar.recheck/v1", headSha: HEAD, results };
}

function result(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    rowId: "row-1",
    disposition: "addressed",
    reason: "verified-fix",
    evidence: {
      kind: "current-code",
      sliceId: "slice-1",
      startLine: 1,
      endLine: 3,
      quote: "fixed line",
      explanation: "the fix lands here",
    },
    relatedCurrentFindingIndexes: [],
    ...overrides,
  };
}

function expectRowRejected(candidate: Record<string, unknown>): void {
  const gate = validateRecheckStructure(doc([candidate]), { headSha: HEAD, rowIds: ROWS });
  if (!gate.ok) throw new Error(`expected a row-level rejection, got ${gate.error}`);
  expect(gate.doc.results).toHaveLength(0);
  expect(gate.rejected).toHaveLength(1);
}

describe("summary-path recheck structural gate", () => {
  test("a valid row survives", () => {
    const gate = validateRecheckStructure(doc([result()]), { headSha: HEAD, rowIds: ROWS });
    if (!gate.ok) throw new Error(gate.error);
    expect(gate.doc.results).toHaveLength(1);
    expect(gate.rejected).toHaveLength(0);
  });

  test("closed enums and disposition/reason pairing are enforced", () => {
    expectRowRejected(result({ disposition: "maybe" }));
    expectRowRejected(result({ reason: "because" }));
    expectRowRejected(result({ disposition: "dismissed", reason: "verified-fix" }));
    expectRowRejected(result({ disposition: "unverifiable", reason: "verified-fix" }));
  });

  test("addressed requires eligible evidence; evidence must have the exact shape", () => {
    expectRowRejected(result({ evidence: null }));
    expectRowRejected(result({ evidence: { ...result().evidence as object, kind: "made-up" } }));
    expectRowRejected(result({ evidence: { ...result().evidence as object, sliceId: "" } }));
    expectRowRejected(result({ evidence: { ...result().evidence as object, startLine: 1.5 } }));
    expectRowRejected(result({ evidence: { ...result().evidence as object, startLine: 5, endLine: 2 } }));
    expectRowRejected(result({ evidence: { ...result().evidence as object, quote: "   " } }));
    expectRowRejected(result({ evidence: { ...result().evidence as object, explanation: " ".repeat(4) } }));
    expectRowRejected(result({ evidence: { ...result().evidence as object, extra: true } }));
  });

  test("relatedCurrentFindingIndexes and result keys stay exact", () => {
    expectRowRejected(result({ relatedCurrentFindingIndexes: "0" }));
    expectRowRejected(result({ relatedCurrentFindingIndexes: [0, -1] }));
    expectRowRejected(result({ relatedCurrentFindingIndexes: [0, 1.5] }));
    expectRowRejected(result({ extra: true }));
  });

  test("duplicate/foreign rows drop alone; oversized, stale and extra-key documents fail closed", () => {
    const duplicate = validateRecheckStructure(doc([result(), result()]), { headSha: HEAD, rowIds: ROWS });
    expect(duplicate.ok).toBe(true);
    if (!duplicate.ok) throw new Error(duplicate.error);
    expect(duplicate.doc.results).toHaveLength(1);
    expect(duplicate.rejected).toHaveLength(1);
    expect(duplicate.rejected[0]!.error).toContain("duplicate row ID");
    const foreign = validateRecheckStructure(
      doc([result({ rowId: "row-9" })]),
      { headSha: HEAD, rowIds: ROWS },
    );
    expect(foreign.ok).toBe(true);
    if (!foreign.ok) throw new Error(foreign.error);
    expect(foreign.doc.results).toHaveLength(0);
    expect(foreign.rejected).toHaveLength(1);
    expect(foreign.rejected[0]!.error).toContain("foreign row");
    const huge = validateRecheckStructure(
      doc(Array.from({ length: RECHECK_MAX_TARGETS + 1 }, (_, index) => result({ rowId: `row-${index}` }))),
      { headSha: HEAD, rowIds: new Set(Array.from({ length: RECHECK_MAX_TARGETS + 1 }, (_, index) => `row-${index}`)) },
    );
    expect(huge.ok).toBe(false);
    const stale = validateRecheckStructure(
      { schema: "mstar.recheck/v1", headSha: "b".repeat(40), results: [] },
      { headSha: HEAD, rowIds: ROWS },
    );
    expect(stale.ok).toBe(false);
    const extraDocKey = validateRecheckStructure(
      { ...(doc([]) as Record<string, unknown>), extra: true },
      { headSha: HEAD, rowIds: ROWS },
    );
    expect(extraDocKey.ok).toBe(false);
  });
});
