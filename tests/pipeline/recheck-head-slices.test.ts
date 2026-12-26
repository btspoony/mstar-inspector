import { describe, expect, test } from "bun:test";
import {
  HEAD_SLICE_ID_PREFIX,
  RECHECK_HEAD_CATALOG_PATH,
  RECHECK_OUTPUT_PATH,
  type EvidenceSlice,
  type RecheckHeadCatalog,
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

function makeHeadCatalog(slices: EvidenceSlice[], headSha = HEAD): RecheckHeadCatalog {
  return {
    schema: "mstar.recheck-head-catalog/v1",
    headSha,
    slices,
  };
}

function makeSandbox(
  docPayload: unknown,
  headCatalogPayload: unknown = null,
  statusPayload: unknown = null,
  seenCommands?: string[],
) {
  return {
    runMarked: async (_marker: string, command: string) => {
      seenCommands?.push(command);
      const isDoc = command.includes(RECHECK_OUTPUT_PATH);
      const isHeadCatalog = command.includes(RECHECK_HEAD_CATALOG_PATH);
      const payload = isDoc ? docPayload : isHeadCatalog ? headCatalogPayload : statusPayload;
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

  test("legacy full-load with ONLY diff slices accepts runner-emitted head-ev-* sidecar slices and rejects forged, tampered, wrong-kind, path-mismatch, and quote-mismatch rows", async () => {
    const full = makeFullInput();
    const headCatalog = makeHeadCatalog([makeHeadWindowSlice(), makeAbsentSlice()]);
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

    const accepted = await readRecheckDoc(makeSandbox(validDoc, headCatalog) as never, "m", {
      headSha: HEAD,
      rowIds: new Set(full.targets.map((t) => t.rowId)),
      full,
    });
    expect(accepted.docFailure).toBeNull();
    expect(accepted.doc?.results.map((r) => r.rowId)).toEqual(["row-head", "row-absent", "row-worker"]);
    expect([...accepted.rejected]).toEqual([]);

    const forgedDoc = {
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
            explanation: "Forged slice absent from sidecar.",
          },
          relatedCurrentFindingIndexes: [],
        },
      ],
    };
    const forged = await readRecheckDoc(makeSandbox(forgedDoc, headCatalog) as never, "m", {
      headSha: HEAD,
      rowIds: new Set(full.targets.map((t) => t.rowId)),
      full,
    });
    expect(forged.docFailure).toBeNull();
    expect(forged.doc?.results).toEqual([]);
    expect([...forged.rejected]).toEqual(["row-head"]);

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

    const rejected = await readRecheckDoc(makeSandbox(tamperedDoc, headCatalog) as never, "m", {
      headSha: HEAD,
      rowIds: new Set(full.targets.map((t) => t.rowId)),
      full,
    });
    expect(rejected.docFailure).toBeNull();
    expect(rejected.doc?.results).toEqual([]);
    expect([...rejected.rejected].sort()).toEqual(["row-absent", "row-head", "row-worker"]);
  });

  test("legacy full-load rejects head-ev-* rows when the sidecar is missing, corrupt, or from a stale HEAD", async () => {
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
            quote: "if (!user) return null;",
            explanation: "Cites head slice.",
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
            explanation: "Cites absent slice.",
          },
          relatedCurrentFindingIndexes: [],
        },
      ],
    };

    for (const badCatalog of [
      null,
      makeHeadCatalog([makeHeadWindowSlice(), makeAbsentSlice()], BASE),
    ]) {
      const result = await readRecheckDoc(makeSandbox(doc, badCatalog) as never, "m", {
        headSha: HEAD,
        rowIds: new Set(full.targets.map((t) => t.rowId)),
        full,
      });
      expect(result.docFailure).toBeNull();
      expect(result.doc?.results).toEqual([]);
      expect([...result.rejected].sort()).toEqual(["row-absent", "row-head"]);
    }

    const corruptSandbox = {
      runMarked: async (_marker: string, command: string) => {
        if (command.includes(RECHECK_OUTPUT_PATH)) {
          return { kind: "ran" as const, exitCode: 0, stdout: `${JSON.stringify(doc)}\n0\n`, stderr: "" };
        }
        if (command.includes(RECHECK_HEAD_CATALOG_PATH)) {
          return { kind: "ran" as const, exitCode: 0, stdout: `{not-json\n0\n`, stderr: "" };
        }
        return { kind: "ran" as const, exitCode: 0, stdout: "\n0\n", stderr: "" };
      },
    };
    const corrupt = await readRecheckDoc(corruptSandbox as never, "m", {
      headSha: HEAD,
      rowIds: new Set(full.targets.map((t) => t.rowId)),
      full,
    });
    expect(corrupt.docFailure).toBeNull();
    expect(corrupt.doc?.results).toEqual([]);
    expect([...corrupt.rejected].sort()).toEqual(["row-absent", "row-head"]);
  });

  test("summary admission (expectation.full === null) skips sidecar read and accepts runner-validated head-ev-* rows", async () => {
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

    const seenCommands: string[] = [];
    const result = await readRecheckDoc(makeSandbox(doc, null, null, seenCommands) as never, "m", {
      headSha: HEAD,
      rowIds: new Set(["row-head"]),
      full: null,
    });

    expect(seenCommands.some((cmd) => cmd.includes(RECHECK_HEAD_CATALOG_PATH))).toBe(false);
    expect(result.docFailure).toBeNull();
    expect(result.doc?.results).toHaveLength(1);
    expect(result.doc?.results[0]?.rowId).toBe("row-head");
    expect([...result.rejected]).toEqual(["row-head"]);
  });
});
