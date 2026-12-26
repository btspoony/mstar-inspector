import { describe, expect, test } from "bun:test";
import {
  HEAD_SLICE_ID_PREFIX,
  RECHECK_OUTPUT_PATH,
  type EvidenceSlice,
  type RecheckInput,
} from "../../packages/shared/src/recheck-wire";
import { readRecheckDoc } from "../../src/pipeline/review-attempt";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

function makeFullInput(extraEvidence: EvidenceSlice[] = []): RecheckInput {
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
        rowId: "row-absent",
        findingId: "finding-absent",
        original: {
          title: "Removed helper bug",
          body: "Old helper leaked state.",
          filePath: "src/removed.ts",
          lineStart: 5,
          lineEnd: 5,
          mergeClass: "nit",
          category: "style",
          fingerprintHint: "fp-absent",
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
      ...extraEvidence,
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

function makeHeadWindowSlice(id = `${HEAD_SLICE_ID_PREFIX}1`, path = "src/head-only.ts"): EvidenceSlice {
  return {
    id,
    headSha: HEAD,
    baseSha: HEAD,
    path,
    oldPath: null,
    kind: "current-head-window",
    oldStart: 10,
    oldLines: [],
    newStart: 10,
    newLines: ["if (!user) return null;"],
    addedNewLines: [],
    oldBlobOid: null,
    headBlobOid: null,
    absentAtHead: false,
    complete: true,
  };
}

function makeAbsentSlice(id = `${HEAD_SLICE_ID_PREFIX}2`, path = "src/removed.ts"): EvidenceSlice {
  return {
    id,
    headSha: HEAD,
    baseSha: HEAD,
    path,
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

describe("readRecheckDoc — closed catalog validation for head slices", () => {
  test("legacy full-load rejects forged head-ev-* slice IDs absent from the trusted catalog (even for an all-head document)", async () => {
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
            sliceId: `${HEAD_SLICE_ID_PREFIX}99`,
            startLine: 10,
            endLine: 10,
            quote: "if (!user) return null;",
            explanation: "Forged uncataloged head slice.",
          },
          relatedCurrentFindingIndexes: [],
        },
      ],
    };

    const result = await readRecheckDoc(makeSandbox(doc) as never, "m", {
      headSha: HEAD,
      rowIds: new Set(full.targets.map((t) => t.rowId)),
      full,
    });

    expect(result.docFailure).toBeNull();
    expect(result.doc?.results).toEqual([]);
    expect([...result.rejected]).toEqual(["row-head"]);
  });

  test("legacy full-load accepts cataloged head-ev-* slices and rejects wrong kind, path mismatch, and quote mismatch", async () => {
    const full = makeFullInput([makeHeadWindowSlice(), makeAbsentSlice()]);
    const validDoc = {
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
            quote: "if (!user) return null;",
            explanation: "Guard is present at HEAD.",
          },
          relatedCurrentFindingIndexes: [],
        },
        {
          rowId: "row-absent",
          disposition: "addressed",
          reason: "verified-fix",
          evidence: {
            kind: "removed-code",
            sliceId: `${HEAD_SLICE_ID_PREFIX}2`,
            startLine: 0,
            endLine: 0,
            quote: "",
            explanation: "File absent at HEAD.",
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
            explanation: "Token verified before decode.",
          },
          relatedCurrentFindingIndexes: [],
        },
      ],
    };

    const accepted = await readRecheckDoc(makeSandbox(validDoc) as never, "m", {
      headSha: HEAD,
      rowIds: new Set(full.targets.map((t) => t.rowId)),
      full,
    });
    expect(accepted.docFailure).toBeNull();
    expect(accepted.doc?.results.map((r) => r.rowId)).toEqual(["row-head", "row-absent", "row-worker"]);
    expect([...accepted.rejected]).toEqual([]);

    const tamperedDoc = {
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
            quote: "wrong quote",
            explanation: "Quote mismatch.",
          },
          relatedCurrentFindingIndexes: [],
        },
        {
          rowId: "row-absent",
          disposition: "addressed",
          reason: "verified-fix",
          evidence: {
            kind: "current-code",
            sliceId: `${HEAD_SLICE_ID_PREFIX}2`,
            startLine: 0,
            endLine: 0,
            quote: "",
            explanation: "Wrong evidence kind for file-absent-at-head.",
          },
          relatedCurrentFindingIndexes: [],
        },
        {
          rowId: "row-worker",
          disposition: "addressed",
          reason: "verified-fix",
          evidence: {
            kind: "current-code",
            sliceId: `${HEAD_SLICE_ID_PREFIX}1`,
            startLine: 10,
            endLine: 10,
            quote: "if (!user) return null;",
            explanation: "Path mismatch against src/auth.ts.",
          },
          relatedCurrentFindingIndexes: [],
        },
      ],
    };

    const rejected = await readRecheckDoc(makeSandbox(tamperedDoc) as never, "m", {
      headSha: HEAD,
      rowIds: new Set(full.targets.map((t) => t.rowId)),
      full,
    });
    expect(rejected.docFailure).toBeNull();
    expect(rejected.doc?.results).toEqual([]);
    expect([...rejected.rejected].sort()).toEqual(["row-absent", "row-head", "row-worker"]);
  });

  test("summary admission (expectation.full === null) still validates structurally and accepts runner-validated head-ev-* rows", async () => {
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
            quote: "if (!user) return null;",
            explanation: "Validated by runner against HEAD checkout.",
          },
          relatedCurrentFindingIndexes: [],
        },
        {
          rowId: "row-head",
          disposition: "unverifiable",
          reason: "omitted",
          evidence: null,
          relatedCurrentFindingIndexes: [],
        },
      ],
    };

    const result = await readRecheckDoc(makeSandbox(doc) as never, "m", {
      headSha: HEAD,
      rowIds: new Set(["row-head"]),
      full: null,
    });

    expect(result.docFailure).toBeNull();
    expect(result.doc?.results).toHaveLength(1);
    expect(result.doc?.results[0]?.rowId).toBe("row-head");
    expect([...result.rejected]).toEqual(["row-head"]);
  });
});
