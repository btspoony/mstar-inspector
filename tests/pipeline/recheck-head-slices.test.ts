import { describe, expect, test } from "bun:test";
import {
  HEAD_SLICE_ID_PREFIX,
  RECHECK_OUTPUT_PATH,
  type RecheckInput,
} from "../../packages/shared/src/recheck-wire";
import { readRecheckDoc } from "../../src/pipeline/review-attempt";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

function makeFullInput(): RecheckInput {
  return {
    schema: "mstar.recheck-input/v1",
    headSha: HEAD,
    targets: [
      {
        rowId: "row-head",
        findingId: "finding-head",
        original: {
          title: "Missing guard",
          body: "Guard the null user.",
          filePath: "src/head-only.ts",
          lineStart: 10,
          lineEnd: 10,
          mergeClass: "should-fix",
          category: "safety",
          fingerprintHint: "fp-head",
        },
        firstSeenSha: BASE,
        lastAssessment: null,
        associationIds: [],
      },
      {
        rowId: "row-worker",
        findingId: "finding-worker",
        original: {
          title: "Unsafe cast",
          body: "Validate token before decode.",
          filePath: "src/auth.ts",
          lineStart: 20,
          lineEnd: 20,
          mergeClass: "must-fix",
          category: "security",
          fingerprintHint: "fp-worker",
        },
        firstSeenSha: BASE,
        lastAssessment: null,
        associationIds: [],
      },
      {
        rowId: "row-foreign",
        findingId: "finding-foreign",
        original: {
          title: "Stale check",
          body: "Old branch check.",
          filePath: "src/other.ts",
          lineStart: 5,
          lineEnd: 5,
          mergeClass: "nit",
          category: "style",
          fingerprintHint: "fp-foreign",
        },
        firstSeenSha: BASE,
        lastAssessment: null,
        associationIds: [],
      },
    ],
    evidence: [
      {
        id: "ev-1",
        headSha: HEAD,
        baseSha: BASE,
        path: "src/auth.ts",
        oldPath: "src/auth.ts",
        kind: "hunk",
        oldStart: 19,
        oldLines: ["const claims = decode(token);"],
        newStart: 19,
        newLines: ["const claims = verifyAndDecode(token);"],
        addedNewLines: [19],
        oldBlobOid: null,
        headBlobOid: null,
        absentAtHead: false,
        complete: true,
      },
    ],
    discussion: {
      items: [],
      issueCoverage: "complete",
      issueModelCoverage: "complete",
      issueDigest: "sha256:empty",
      capturedMs: 1_000,
      threads: [],
    },
  };
}

function makeSandbox(docPayload: unknown, statusPayload: unknown = null) {
  return {
    runMarked: async (_marker: string, command: string) => {
      const isDoc = command.includes(RECHECK_OUTPUT_PATH);
      const payload = isDoc ? docPayload : statusPayload;
      if (payload === null) {
        return { kind: "ran" as const, exitCode: 0, stdout: "\n0\n", stderr: "" };
      }
      return {
        kind: "ran" as const,
        exitCode: 0,
        stdout: `${JSON.stringify(payload)}\n0\n`,
        stderr: "",
      };
    },
  };
}

describe("readRecheckDoc — legacy full-load fallback with HEAD_SLICE_ID_PREFIX", () => {
  test("accepts runner-synthesized head-ev-* row while rejecting tampered and foreign non-head diff slices", async () => {
    const full = makeFullInput();
    const doc = {
      schema: "mstar.recheck/v1",
      headSha: HEAD,
      results: [
        {
          rowId: "row-head",
          disposition: "addressed",
          reason: "verified-fix",
          evidence: {
            kind: "current-code",
            sliceId: `${HEAD_SLICE_ID_PREFIX}1`,
            startLine: 10,
            endLine: 10,
            quote: "if (!user) return;",
            explanation: "Null guard is present at HEAD.",
          },
        },
        {
          rowId: "row-worker",
          disposition: "addressed",
          reason: "verified-fix",
          evidence: {
            kind: "current-code",
            sliceId: "ev-1",
            startLine: 19,
            endLine: 19,
            quote: "const claims = fabricatedLine();",
            explanation: "Tampered quote does not match ev-1.",
          },
          relatedCurrentFindingIndexes: [],
        },
        {
          rowId: "row-foreign",
          disposition: "addressed",
          reason: "verified-fix",
          evidence: {
            kind: "current-code",
            sliceId: "ev-999",
            startLine: 5,
            endLine: 5,
            quote: "return true;",
            explanation: "Foreign non-head slice.",
          },
          relatedCurrentFindingIndexes: [],
        },
      ],
    };

    const read = await readRecheckDoc(makeSandbox(doc) as never, "m", {
      headSha: HEAD,
      rowIds: new Set(full.targets.map((t) => t.rowId)),
      full,
    });

    expect(read.docFailure).toBeNull();
    expect(read.doc?.results.map((r) => r.rowId)).toEqual(["row-head"]);
    expect(read.doc?.results[0]?.relatedCurrentFindingIndexes).toEqual([]);
    expect([...read.rejected].sort()).toEqual(["row-foreign", "row-worker"]);
  });

  test("preserves valid Worker diff-slice rows alongside head-ev-* rows and rejects duplicate rowIds", async () => {
    const full = makeFullInput();
    const doc = {
      schema: "mstar.recheck/v1",
      headSha: HEAD,
      results: [
        {
          rowId: "row-head",
          disposition: "addressed",
          reason: "verified-fix",
          evidence: {
            kind: "removed-code",
            sliceId: `${HEAD_SLICE_ID_PREFIX}2`,
            startLine: 0,
            endLine: 0,
            quote: "",
            explanation: "File is absent at HEAD.",
          },
          relatedCurrentFindingIndexes: [],
        },
        {
          rowId: "row-worker",
          disposition: "addressed",
          reason: "verified-fix",
          evidence: {
            kind: "current-code",
            sliceId: "ev-1",
            startLine: 19,
            endLine: 19,
            quote: "const claims = verifyAndDecode(token);",
            explanation: "Token is verified before decode.",
          },
          relatedCurrentFindingIndexes: [0],
        },
        {
          rowId: "row-head",
          disposition: "unverifiable",
          reason: "no-evidence",
          evidence: null,
          relatedCurrentFindingIndexes: [],
        },
      ],
    };

    const read = await readRecheckDoc(makeSandbox(doc) as never, "m", {
      headSha: HEAD,
      rowIds: new Set(full.targets.map((t) => t.rowId)),
      full,
    });

    expect(read.docFailure).toBeNull();
    expect(read.doc?.results.map((r) => r.rowId)).toEqual(["row-head", "row-worker"]);
    expect(read.doc?.results[1]?.relatedCurrentFindingIndexes).toEqual([0]);
    expect([...read.rejected]).toEqual(["row-head"]);
  });
});
