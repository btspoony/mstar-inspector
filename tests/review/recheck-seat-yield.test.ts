/**
 * why: The recheck seat's yield boundary at the documented input limits.
 *
 * One fake structured-subagent result per case, driven through the REAL
 * `runRecheckSeat` (`packages/runner/src/recheck.ts`), so each candidate mode
 * is pinned to the status the shipped code actually reports:
 *
 *   (a) a valid document over a max-size input survives whole (25/25);
 *   (b) one malformed row among 25 keeps the other 24 (row-level degradation);
 *   (c) an absent yield — the SDK's `unavailable` status with no error text and
 *       the child capped by its own wall clock — loses the whole round as
 *       `seat-failed`, whose message names that cap (I-000431);
 *   (d) a strict-schema rejection ALSO reports `seat-failed`, but carries the
 *       validator text — which is what separates it from (c) in the record;
 *   (e) a document-level distrust (stale HEAD) is `invalid-document`, a
 *       different reason, never `seat-failed`;
 *   (f) a round with no budget is `skipped`/`budget` and starts no seat;
 *   (g) a caller abort is `skipped`/`aborted`, not a blamed round;
 *   (h) with no cap reason and no stderr the message still names the child's
 *       exit code, so no lost round is attributed to nothing at all;
 *   (h2) an absent exit code still names the `unknown` fallback;
 *   (i) the dispatched cap is the anchored TIER's clock: quick's 5-minute
 *       clock sits inside its 10-minute outer window, so the tier — not the
 *       outer guard or the retired fixed 180s — decides the figure;
 *   (j) a late dispatch still clears the contract floor instead of skipping;
 *   (k) the dispatch/skip boundary sits exactly at the floor plus the
 *       publication tail of outer time (90,001ms dispatches, 89,999ms skips);
 *   (l) a child that reports `error` beside a cap reason is attributed to the
 *       cap, not the bare error text;
 *   (m) a child error alone is carried, never degraded to `exit <code>`;
 *   (n) a child that reports `error` while yielding a valid document keeps
 *       the document — `error` only attributes an unusable payload;
 *   (o) the validator's own text outranks the cap reason and the child error.
 *
 * The budget cases ask the same seat within `RECHECK_ASSIGNMENT_MAX_BYTES`: the
 * documented limits still reach every row, the fit covers rows before it
 * deepens any row, and a round whose target core cannot fit is
 * `skipped`/`budget` with no seat started. The yield is validated against the
 * catalog the seat RECEIVED, so a citation of a slice the fit omitted drops
 * that row instead of counting it `addressed`.
 *
 * No case returns `doc: null` with `outcome: "ok"`/`reason: null` — a lost
 * round is always attributable. The consumer's row accounting for (c)/(e) is
 * pinned by tests/pipeline/consumer-recheck-status.test.ts ("a failed seat
 * status with no document makes the round attributable").
 *
 * The fake seat rides the `runSeat` seam `runRecheckSeat` takes: this file
 * installs no `mock.module`, so it cannot leak a stub into a sibling file
 * whose imports resolve the same SDK specifier.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";

import type { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import {
  fitRecheckInput,
  MODEL_ITEM_MAX_CHARS,
  MODEL_MAX_ITEMS,
  MODEL_TOTAL_MAX_CHARS,
  RECHECK_MAX_TARGETS,
  RECHECK_MIN_REMAINING_MS,
  RECHECK_STATUS_ERROR_MAX_CHARS,
  validateRecheckDoc,
  type EvidenceSlice,
  type RecheckInput,
} from "../../packages/shared/src/recheck-wire";
import {
  anchorRecheckDeadline,
  OUTER_RUNNER_CAP_MS,
  RECHECK_ASSIGNMENT_MAX_BYTES,
  resetRecheckAnchor,
  runRecheckSeat,
} from "../../packages/runner/src/recheck";

type FakeSeatResult = {
  error?: string;
  exitCode?: number;
  abortReason?: string;
  stderr: string;
  structuredOutput?:
    | { source: "caller"; mode: "strict"; status: "valid"; data: unknown }
    | { source: "caller"; mode: "strict"; status: "invalid"; data: unknown; error: string }
    | { source: "caller"; mode: "strict"; status: "unavailable"; error?: string };
};

let seatResult: FakeSeatResult;
let seatAnswer: ((asked: RecheckInput) => FakeSeatResult) | null = null;
let seatReject: unknown = null;
const seatCalls: { assignment: string; maxRuntimeMs?: number }[] = [];

const fakeRunSeat = (async (request: { assignment: string; maxRuntimeMs?: number }) => {
  seatCalls.push(request);
  if (seatReject !== null) throw seatReject;
  const reply = seatAnswer === null ? seatResult : seatAnswer(askedDocument(request.assignment));
  return {
    result: {
      index: 0,
      id: `seat-${seatCalls.length}`,
      agent: "mstar-review-seat",
      exitCode: reply.exitCode ?? (reply.error !== undefined ? 1 : undefined),
      output: "",
      stderr: reply.stderr,
      error: reply.error,
      abortReason: reply.abortReason,
      structuredOutput: reply.structuredOutput,
    },
    policy: {},
    mergeSummary: "",
    changesApplied: null,
    artifactsDir: "/tmp/fake-artifacts",
    temporaryArtifacts: true,
  };
}) as unknown as typeof runStructuredSubagent;

const SHA = "0123456789abcdef0123456789abcdef01234567";

function maxSizeInput(): RecheckInput {
  const linesPerSide = 12;
  const lineOf = (row: number, slice: number, side: "old" | "new", index: number): string =>
    `const ${side}Value_${row}_${slice}_${index} = computeSomething("srcreaper.ts", ${index}); // srcreaper-core-module`;
  const targets = Array.from({ length: RECHECK_MAX_TARGETS }, (_, row) => ({
    rowId: `row-${row}`,
    findingId: `f-${row}`,
    original: {
      title: `Prior finding ${row}`,
      body: `The previously published concern ${row}: the reaper recurses without a depth bound and the retry path is unbounded. `.repeat(4),
      filePath: `src/file-${row}.ts`,
      lineStart: 1,
      lineEnd: linesPerSide,
      mergeClass: "must-fix" as const,
      category: "logic",
      fingerprintHint: `fp-${row}`,
    },
    firstSeenSha: SHA,
    lastAssessment: null,
    associationIds: [`assoc-${row}`],
  }));
  const evidence = targets.flatMap((target, row) =>
    Array.from({ length: 4 }, (_, slice) => ({
      id: `slice-${row}-${slice}`,
      headSha: SHA,
      baseSha: "b" + "0".repeat(39),
      path: target.original.filePath,
      oldPath: null,
      kind: "hunk" as const,
      oldStart: 1,
      oldLines: Array.from({ length: linesPerSide }, (_, index) => lineOf(row, slice, "old", index)),
      newStart: 1,
      newLines: Array.from({ length: linesPerSide }, (_, index) => lineOf(row, slice, "new", index)),
      addedNewLines: [1],
      oldBlobOid: "oid-old",
      headBlobOid: "oid-head",
      absentAtHead: false,
      complete: true,
    })),
  );
  const itemsPerCapture = Math.min(MODEL_MAX_ITEMS, Math.floor(MODEL_TOTAL_MAX_CHARS / MODEL_ITEM_MAX_CHARS));
  return {
    schema: "mstar.recheck-input/v1",
    headSha: SHA,
    targets,
    evidence,
    discussion: {
      items: Array.from({ length: itemsPerCapture }, (_, index) => ({
        source: "issue" as const,
        associationId: null,
        id: `comment-${index}`,
        author: "maintainer",
        createdAt: "2026-11-01T00:00:00Z",
        updatedAt: "2026-11-01T00:00:00Z",
        body: `discussion body ${index} `.padEnd(MODEL_ITEM_MAX_CHARS, "x"),
        ownAuthor: false,
      })),
      issueCoverage: "truncated" as const,
      issueModelCoverage: "complete" as const,
      issueDigest: "digest-1",
      capturedMs: 1762000000000,
      threads: [],
    },
  };
}

function row(rowId: string): Record<string, unknown> {
  return {
    rowId,
    disposition: "unverifiable",
    reason: "no-evidence",
    evidence: null,
    relatedCurrentFindingIndexes: [],
  };
}

function doc(results: unknown[], headSha = SHA): Record<string, unknown> {
  return { schema: "mstar.recheck/v1", headSha, results };
}

const INPUT = maxSizeInput();

beforeEach(() => {
  resetRecheckAnchor();
  seatCalls.length = 0;
  seatReject = null;
  seatAnswer = null;
  seatResult = { stderr: "", structuredOutput: { source: "caller", mode: "strict", status: "unavailable" } };
});

afterEach(() => {
  resetRecheckAnchor();
});

async function run(signal = new AbortController().signal) {
  return runRecheckSeat({ session: {} as never, input: INPUT, model: ["test-model"], signal, runSeat: fakeRunSeat });
}

function thrownSeatError(message: string, settled?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), settled === undefined ? {} : { result: settled });
}

const shortKeyOf = (index: number): string => `r${index + 1}`;
const shortKeyFor = (rowId: string): string => {
  const index = INPUT.targets.findIndex((target) => target.rowId === rowId);
  if (index < 0) throw new Error(`unknown target rowId: ${rowId}`);
  return shortKeyOf(index);
};

describe("recheck seat yield at the documented input limits", () => {
  test("(a) a valid document over the max-size input survives whole — 25/25 assessed", async () => {
    const results = INPUT.targets.map((_, index) => row(shortKeyOf(index)));
    seatResult = {
      stderr: "",
      structuredOutput: { source: "caller", mode: "strict", status: "valid", data: doc(results) },
    };
    const { doc: seatDoc, status } = await run();
    expect(seatDoc?.results).toHaveLength(RECHECK_MAX_TARGETS);
    expect(status).toMatchObject({ outcome: "ok", reason: null, rejected: 0, rejected_row_ids: [], rejected_unnamed: 0 });
  });

  test("(b) one malformed row among 25 keeps the other 24 — the bad row is named, not the round", async () => {
    const results = INPUT.targets.map((_, index) => row(shortKeyOf(index)));
    results[7] = { ...row(shortKeyFor("row-7")), threadId: 1234 };
    seatResult = {
      stderr: "",
      structuredOutput: { source: "caller", mode: "strict", status: "valid", data: doc(results) },
    };
    const { doc: seatDoc, status } = await run();
    expect(seatDoc?.results).toHaveLength(RECHECK_MAX_TARGETS - 1);
    expect(seatDoc?.results.some((entry) => entry.rowId === "row-7")).toBe(false);
    expect(status).toMatchObject({ outcome: "ok", reason: null, rejected: 1, rejected_row_ids: ["row-7"] });
  });

  test("(c) an absent yield loses the whole round: seat-failed naming the child's cap", async () => {
    seatResult = {
      stderr: "",
      exitCode: 1,
      abortReason: "Subagent runtime limit exceeded (task.maxRuntimeMs=540000)",
      structuredOutput: { source: "caller", mode: "strict", status: "unavailable" },
    };
    const { doc: seatDoc, status } = await run();
    expect(seatDoc).toBeNull();
    expect(status.outcome).toBe("failed");
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toBe(
      "recheck seat produced no valid structured output (status unavailable): " +
        "Subagent runtime limit exceeded (task.maxRuntimeMs=540000)",
    );
    expect(status.rejected + status.rejected_unnamed).toBe(0);
  });

  test("(b2) a duplicate rowId keeps the first occurrence and drops only the later copy — the round stays ok", async () => {
    const results = INPUT.targets.map((_, index) => row(shortKeyOf(index)));
    results[RECHECK_MAX_TARGETS - 1] = row(shortKeyFor("row-0"));
    seatResult = {
      stderr: "",
      structuredOutput: { source: "caller", mode: "strict", status: "valid", data: doc(results) },
    };
    const { doc: seatDoc, status } = await run();
    expect(seatDoc?.results).toHaveLength(RECHECK_MAX_TARGETS - 1);
    expect(seatDoc?.results[0]?.rowId).toBe("row-0");
    expect(status).toMatchObject({ outcome: "ok", reason: null, rejected: 1, rejected_row_ids: ["row-0"] });
    expect(seatCalls).toHaveLength(1);
  });

  test("(d) a strict-schema rejection is ALSO seat-failed, but carries the validator text", async () => {
    const failure = "results[0].rowId is not a string";
    seatResult = {
      stderr: failure,
      error: failure,
      structuredOutput: { source: "caller", mode: "strict", status: "invalid", data: {}, error: failure },
    };
    const { doc: seatDoc, status } = await run();
    expect(seatDoc).toBeNull();
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toBe(`recheck seat failed: ${failure}`);
    expect(status.error).not.toBe("recheck seat produced no valid structured output (status unavailable)");
  });

  test("(e) a document-level distrust is invalid-document, a different reason", async () => {
    const results = INPUT.targets.map((target) => row(target.rowId));
    seatResult = {
      stderr: "",
      structuredOutput: {
        source: "caller",
        mode: "strict",
        status: "valid",
        data: doc(results, "f".repeat(40)),
      },
    };
    const { doc: seatDoc, status } = await run();
    expect(seatDoc).toBeNull();
    expect(status.reason).toBe("invalid-document");
    expect(status.error).toContain("stale document");
  });

  test("(f) a round with no budget is skipped/budget and starts no seat", async () => {
    anchorRecheckDeadline(Date.now() - OUTER_RUNNER_CAP_MS.default + 10_000, "default");
    const { doc: seatDoc, status } = await run();
    expect(seatDoc).toBeNull();
    expect(status).toMatchObject({ outcome: "skipped", reason: "budget" });
    expect(status.error).toContain("(tail)");
    expect(seatCalls).toHaveLength(0);
  });

  test("(g) a caller abort is skipped/aborted — the rows are not blamed", async () => {
    const controller = new AbortController();
    controller.abort();
    seatReject = new DOMException("The operation was aborted.", "AbortError");
    const { doc: seatDoc, status } = await run(controller.signal);
    expect(seatDoc).toBeNull();
    expect(status).toMatchObject({ outcome: "skipped", reason: "aborted" });
  });

  test("every lost round is attributable: doc null never pairs with outcome ok", async () => {
    for (const structuredOutput of [
      { source: "caller", mode: "strict", status: "unavailable" } as const,
      { source: "caller", mode: "strict", status: "invalid", data: {}, error: "schema" } as const,
    ]) {
      seatResult = { stderr: "", structuredOutput };
      const { doc: seatDoc, status } = await run();
      expect(seatDoc).toBeNull();
      expect(status.outcome).toBe("failed");
      expect(status.reason).not.toBeNull();
    }
  });

  test("(h) no cap reason and no stderr still names the child's exit code", async () => {
    seatResult = {
      stderr: "",
      exitCode: 1,
      structuredOutput: { source: "caller", mode: "strict", status: "unavailable" },
    };
    const { status } = await run();
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toBe("recheck seat produced no valid structured output (status unavailable): exit 1");
  });

  test("(h2) an absent exit code still names the unknown fallback", async () => {
    seatResult = {
      stderr: "",
      structuredOutput: { source: "caller", mode: "strict", status: "unavailable" },
    };
    const { status } = await run();
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toBe("recheck seat produced no valid structured output (status unavailable): exit unknown");
  });

  test("(l) a child error beside a cap reason is attributed to the cap, not the error text", async () => {
    seatResult = {
      stderr: "",
      error: "auth failed",
      abortReason: "Subagent runtime limit exceeded (task.maxRuntimeMs=540000)",
      structuredOutput: { source: "caller", mode: "strict", status: "unavailable" },
    };
    const { status } = await run();
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toContain("Subagent runtime limit exceeded (task.maxRuntimeMs=540000)");
    expect(status.error).not.toContain("auth failed");
  });

  test("(m) a child error alone is carried, never degraded to a bare exit code", async () => {
    seatResult = {
      stderr: "",
      error: "provider 401: invalid api key",
      exitCode: 1,
      structuredOutput: { source: "caller", mode: "strict", status: "unavailable" },
    };
    const { status } = await run();
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toBe(
      "recheck seat failed: provider 401: invalid api key",
    );
  });

  test("(n) a child that reports error but yields a valid document keeps the document", async () => {
    const results = INPUT.targets.map((_, index) => row(shortKeyOf(index)));
    seatResult = {
      stderr: "",
      error: "trailing warning",
      structuredOutput: { source: "caller", mode: "strict", status: "valid", data: doc(results) },
    };
    const { doc: seatDoc, status } = await run();
    expect(seatDoc?.results).toHaveLength(RECHECK_MAX_TARGETS);
    expect(status).toMatchObject({ outcome: "ok", reason: null });
  });

  test("(o) the validator's own text outranks the cap reason and the child error", async () => {
    seatResult = {
      stderr: "",
      error: "child error text",
      abortReason: "Subagent runtime limit exceeded (task.maxRuntimeMs=540000)",
      structuredOutput: { source: "caller", mode: "strict", status: "invalid", data: {}, error: "rowId missing" },
    };
    const { status } = await run();
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toBe("recheck seat failed: rowId missing");
  });

  test("(p) a thrown SDK error names its settled child's cap reason", async () => {
    seatReject = thrownSeatError("structured subagent failed: unavailable", {
      abortReason: "runtime-limit",
      exitCode: 1,
    });
    const { doc: seatDoc, status } = await run();
    expect(seatDoc).toBeNull();
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toContain("runtime-limit");
  });

  test("(q) a thrown SDK error falls back to its settled stderr tail", async () => {
    seatReject = thrownSeatError("structured subagent failed", { stderr: "OOM", exitCode: 137 });
    const { status } = await run();
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toBe("OOM");
  });

  test("(r) a plain thrown Error keeps its message", async () => {
    seatReject = new Error("boom");
    const { status } = await run();
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toBe("boom");
  });

  test("(s) an empty thrown message still names a cause, never an empty string", async () => {
    seatReject = new Error("");
    const { status } = await run();
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toBe("exit unknown");
  });

  test("(t) an empty settled result keeps the rejection's own message", async () => {
    seatReject = thrownSeatError("boom", {});
    const { status } = await run();
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toBe("boom");
  });

  test("(u) a foreign settled result keeps the rejection's own message, never throws", async () => {
    seatReject = Object.assign(new Error("boom"), { result: "not a settled result" });
    const { doc: seatDoc, status } = await run();
    expect(seatDoc).toBeNull();
    expect(status.reason).toBe("seat-failed");
    expect(status.error).toBe("boom");
  });

  test("(v) a non-coercible settled exit code never throws and still names a cause", async () => {
    seatReject = thrownSeatError("settled failure", { exitCode: Symbol("not an exit code") });
    const thrown = await run();
    expect(thrown.doc).toBeNull();
    expect(thrown.status.reason).toBe("seat-failed");
    expect(thrown.status.error).toBe("settled failure");

    seatReject = null;
    seatResult = {
      stderr: "",
      exitCode: Symbol("not an exit code") as unknown as number,
      structuredOutput: { source: "caller", mode: "strict", status: "unavailable" },
    };
    const resolved = await run();
    expect(resolved.status.reason).toBe("seat-failed");
    expect(resolved.status.error).toBe(
      "recheck seat produced no valid structured output (status unavailable): exit unknown",
    );
  });

  test("(w) a rejection carrying a valid settled document returns it through the validator", async () => {
    const results = INPUT.targets.map((_, index) => row(shortKeyOf(index)));
    seatReject = thrownSeatError("isolation merge failed", {
      structuredOutput: { source: "caller", mode: "strict", status: "valid", data: doc(results) },
    });
    const yielded = await run();
    expect(yielded.doc?.results).toHaveLength(RECHECK_MAX_TARGETS);
    expect(yielded.status).toMatchObject({ outcome: "ok", reason: null });

    seatReject = thrownSeatError("isolation merge failed", {
      structuredOutput: { source: "caller", mode: "strict", status: "valid", data: doc(results, "f".repeat(40)) },
    });
    const stale = await run();
    expect(stale.doc).toBeNull();
    expect(stale.status.reason).toBe("invalid-document");
    expect(stale.status.error).toContain("stale document");
  });
});

describe("the recheck seat's wall clock comes from the anchored tier", () => {
  beforeEach(() => {
    resetRecheckAnchor();
    seatCalls.length = 0;
  });

  afterEach(() => {
    resetRecheckAnchor();
    jest.useRealTimers();
  });

  test("(i) the dispatched cap is the tier's clock, not the outer guard", async () => {
    anchorRecheckDeadline(Date.now(), "quick");
    seatAnswer = answerAll;
    await run();
    expect(seatCalls).toHaveLength(1);
    expect(seatCalls[0]!.maxRuntimeMs).toBe(300_000);
  });

  test("(j) a late dispatch keeps the contract floor instead of skipping", async () => {
    anchorRecheckDeadline(Date.now() - OUTER_RUNNER_CAP_MS.default + 100_000, "default");
    seatAnswer = answerAll;
    const { status } = await run();
    expect(status.outcome).not.toBe("skipped");
    expect(seatCalls).toHaveLength(1);
    const cap = seatCalls[0]!.maxRuntimeMs!;
    expect(cap).toBeGreaterThanOrEqual(RECHECK_MIN_REMAINING_MS);
    expect(cap).toBeLessThan(60_000);
  });

  test("(k) the dispatch/skip boundary is the floor plus the publication tail", async () => {
    jest.useFakeTimers();
    seatResult = { stderr: "", structuredOutput: { source: "caller", mode: "strict", status: "valid", data: doc([]) } };
    const now = Date.now();

    anchorRecheckDeadline(now - OUTER_RUNNER_CAP_MS.default + 90_001, "default");
    expect((await run()).status.outcome).not.toBe("skipped");
    expect(seatCalls[0]!.maxRuntimeMs).toBe(30_001);

    seatCalls.length = 0;
    anchorRecheckDeadline(now - OUTER_RUNNER_CAP_MS.default + 89_999, "default");
    const { doc: seatDoc, status } = await run();
    expect(seatDoc).toBeNull();
    expect(seatCalls).toHaveLength(0);
    expect(status).toMatchObject({ outcome: "skipped", reason: "budget" });
    expect(status.error).toContain("left 89999ms");
    expect(status.error).toContain("at least 90000ms");
  });
});

function askedDocument(assignment: string): RecheckInput {
  const header = "Input document (mstar.recheck-input/v1):\n\n";
  const start = assignment.indexOf(header);
  const end = assignment.indexOf("\n\nDocument sections:", start);
  if (start < 0 || end < 0) throw new Error("the assignment embeds no recheck input document");
  return JSON.parse(assignment.slice(start + header.length, end)) as RecheckInput;
}

function answerAll(asked: RecheckInput): FakeSeatResult {
  return {
    stderr: "",
    structuredOutput: {
      source: "caller",
      mode: "strict",
      status: "valid",
      data: doc(asked.targets.map((target) => row(target.rowId))),
    },
  };
}

function addressedRow(rowId: string, slice: EvidenceSlice): Record<string, unknown> {
  const line = slice.newStart;
  return {
    rowId,
    disposition: "addressed",
    reason: "verified-fix",
    evidence: {
      kind: "current-code",
      sliceId: slice.id,
      startLine: line,
      endLine: line,
      quote: slice.newLines[0]!,
      explanation: "the added line bounds the recursion depth",
    },
    relatedCurrentFindingIndexes: [],
  };
}

describe("the ask fits the seat's context budget", () => {
  test("a max-size round is asked inside the budget, every row still reachable", async () => {
    seatAnswer = answerAll;
    const { doc: seatDoc, status } = await run();
    expect(seatCalls).toHaveLength(1);
    const assignment = seatCalls[0]!.assignment;

    expect(Buffer.byteLength(assignment)).toBeLessThanOrEqual(RECHECK_ASSIGNMENT_MAX_BYTES);
    const asked = askedDocument(assignment);
    expect(asked.targets.map((target) => target.rowId)).toEqual(INPUT.targets.map((_, index) => shortKeyOf(index)));
    expect(asked.evidence.length).toBeGreaterThan(0);
    expect(asked.evidence.length).toBeLessThan(INPUT.evidence.length);
    for (const slice of asked.evidence) expect(INPUT.evidence).toContainEqual(slice);
    expect(seatDoc?.results).toHaveLength(RECHECK_MAX_TARGETS);
    expect(seatDoc?.results.map((entry) => entry.rowId)).toEqual(INPUT.targets.map((target) => target.rowId));
    expect(status).toMatchObject({ outcome: "ok", reason: null });
  });

  test("the fit covers rows before it deepens any row — no row starves in row order", async () => {
    seatResult = answerAll(INPUT);
    await run();
    const asked = askedDocument(seatCalls[0]!.assignment);

    const firstPerRow = INPUT.targets.map(
      (target) => INPUT.evidence.find((slice) => slice.path === target.original.filePath)!,
    );
    const expected = [...firstPerRow, ...INPUT.evidence.filter((slice) => !firstPerRow.includes(slice))];
    expect(asked.evidence.length).toBeLessThan(INPUT.evidence.length);
    const position = new Map(expected.map((slice, index) => [slice.id, index]));
    let at = -1;
    for (const slice of asked.evidence) {
      const next = position.get(slice.id)!;
      expect(next).toBeGreaterThan(at);
      expect(expected[next]).toEqual(slice);
      at = next;
    }
    expect(asked.targets.map((target) => target.rowId)).toEqual(INPUT.targets.map((_, index) => shortKeyOf(index)));
    expect(new Set(asked.evidence.map((slice) => slice.path)).size).toBe(asked.evidence.length);
  });

  test("an oversized slice is skipped past, not stopped at: a later row's smaller slice still fits", () => {
    const sliceAt = (id: string, path: string, lines: number): EvidenceSlice => ({
      id,
      headSha: SHA,
      baseSha: "b" + "0".repeat(39),
      path,
      oldPath: null,
      kind: "hunk",
      oldStart: 1,
      oldLines: Array.from(
        { length: lines },
        (_, index) => `const oldValue_${id}_${index} = computeSomething("srcreaper.ts", ${index}); // srcreaper-core-module`,
      ),
      newStart: 1,
      newLines: Array.from(
        { length: lines },
        (_, index) => `const newValue_${id}_${index} = computeSomething("srcreaper.ts", ${index}); // srcreaper-core-module`,
      ),
      addedNewLines: [1],
      oldBlobOid: "oid-old",
      headBlobOid: "oid-head",
      absentAtHead: false,
      complete: true,
    });
    const largeSlice = sliceAt("slice-large", "src/large.ts", 80);
    const smallSlice = sliceAt("slice-small", "src/small.ts", 1);
    const target = (rowId: string, filePath: string) => ({
      rowId,
      findingId: `f-${rowId}`,
      original: {
        title: `Prior finding ${rowId}`,
        body: `The previously published concern ${rowId}.`,
        filePath,
        lineStart: 1,
        lineEnd: 1,
        mergeClass: "must-fix" as const,
        category: "logic",
        fingerprintHint: `fp-${rowId}`,
      },
      firstSeenSha: SHA,
      lastAssessment: null,
      associationIds: [`assoc-${rowId}`],
    });
    const input: RecheckInput = {
      schema: "mstar.recheck-input/v1",
      headSha: SHA,
      targets: [target("row-large", "src/large.ts"), target("row-small", "src/small.ts")],
      evidence: [largeSlice, smallSlice],
      discussion: { items: [], issueCoverage: "complete", issueModelCoverage: "complete", issueDigest: "digest-1", capturedMs: 0, threads: [] },
    };
    const probe = fitRecheckInput(input, 0);
    if (probe.ok) throw new Error("the fixture's core fits a zero budget");
    const smallBytes = Buffer.byteLength(JSON.stringify(smallSlice));
    const fit = fitRecheckInput(input, probe.requiredBytes + smallBytes);
    if (!fit.ok) throw new Error("the fixture's core does not fit its own required budget");
    expect(fit.input.evidence.map((slice) => slice.id)).toEqual([smallSlice.id]);
    expect(fit.omittedSlices).toBe(1);
  });

  test("a citation of a slice the fit omitted drops that row instead of publishing it addressed", async () => {
    let starvedRowId = "";
    seatAnswer = (asked) => {
      const starvedIndex = asked.targets.findIndex(
        (target) => !asked.evidence.some((slice) => slice.path === target.original.filePath),
      );
      if (starvedIndex < 0) throw new Error("the fit starved no row");
      const starved = asked.targets[starvedIndex]!;
      const omitted = INPUT.evidence.find(
        (slice) => slice.path === starved.original.filePath && slice.addedNewLines.includes(slice.newStart),
      )!;
      starvedRowId = INPUT.targets[starvedIndex]!.rowId;
      const claimed = asked.targets.map((target) =>
        target.rowId === starved.rowId ? addressedRow(target.rowId, omitted) : row(target.rowId),
      );
      const fullClaimed = asked.targets.map((target, index) =>
        target.rowId === starved.rowId
          ? addressedRow(INPUT.targets[index]!.rowId, omitted)
          : row(INPUT.targets[index]!.rowId),
      );
      const full = validateRecheckDoc(doc(fullClaimed), INPUT);
      if (!full.ok) throw new Error(full.error);
      if (full.rejected.length > 0) throw new Error(full.rejected[0]!.error);
      return {
        stderr: "",
        structuredOutput: { source: "caller", mode: "strict", status: "valid", data: doc(claimed) },
      };
    };

    const { doc: seatDoc, status } = await run();
    expect(seatCalls).toHaveLength(1);
    expect(seatDoc!.results.map((result) => result.rowId)).not.toContain(starvedRowId);
    expect(seatDoc!.results.some((result) => result.disposition === "addressed")).toBe(false);
    expect(seatDoc!.results).toHaveLength(RECHECK_MAX_TARGETS - 1);
    expect(status).toMatchObject({
      outcome: "ok",
      reason: null,
      rejected: 1,
      rejected_row_ids: [starvedRowId],
      rejected_unnamed: 0,
    });
  });

  test("a citation of a slice the seat received publishes the row as addressed", async () => {
    let servedRowId = "";
    let retainedSliceId = "";
    seatAnswer = (asked) => {
      const servedIndex = asked.targets.findIndex((target) =>
        asked.evidence.some((slice) => slice.path === target.original.filePath),
      );
      if (servedIndex < 0) throw new Error("the fit served no row");
      const served = asked.targets[servedIndex]!;
      const retained = asked.evidence.find(
        (slice) => slice.path === served.original.filePath && slice.addedNewLines.includes(slice.newStart),
      )!;
      servedRowId = INPUT.targets[servedIndex]!.rowId;
      retainedSliceId = retained.id;
      const claimed = asked.targets.map((target) =>
        target.rowId === served.rowId ? addressedRow(target.rowId, retained) : row(target.rowId),
      );
      return {
        stderr: "",
        structuredOutput: { source: "caller", mode: "strict", status: "valid", data: doc(claimed) },
      };
    };

    const { doc: seatDoc, status } = await run();
    const published = seatDoc!.results.find((result) => result.rowId === servedRowId);
    expect(published?.disposition).toBe("addressed");
    expect(published?.reason).toBe("verified-fix");
    expect(published?.evidence?.sliceId).toBe(retainedSliceId);
    expect(seatDoc!.results).toHaveLength(RECHECK_MAX_TARGETS);
    expect(status).toMatchObject({
      outcome: "ok",
      reason: null,
      rejected: 0,
      rejected_row_ids: [],
      rejected_unnamed: 0,
    });
  });

  test("a round whose targets alone overrun the budget is skipped, never a lost 180s seat", async () => {
    const oversized = maxSizeInput();
    oversized.targets[0]!.original.body = "x".repeat(RECHECK_ASSIGNMENT_MAX_BYTES);
    seatResult = { stderr: "", structuredOutput: { source: "caller", mode: "strict", status: "unavailable" } };
    const { doc: seatDoc, status } = await runRecheckSeat({
      session: {} as never,
      input: oversized,
      model: ["test-model"],
      signal: new AbortController().signal,
      runSeat: fakeRunSeat,
    });
    expect(seatCalls).toHaveLength(0);
    expect(seatDoc).toBeNull();
    expect(status).toMatchObject({ outcome: "skipped", reason: "budget" });
    expect(status.error).toContain("context budget");
    expect(status.error!.length).toBeLessThanOrEqual(RECHECK_STATUS_ERROR_MAX_CHARS);
  });
});

describe("the ask budget is the operator's setting, not a runner constant", () => {
  test("a larger budget retains more slices than the documented default", async () => {
    seatAnswer = answerAll;
    await run();
    const defaultRetained = askedDocument(seatCalls[0]!.assignment).evidence.length;
    seatCalls.length = 0;

    seatAnswer = answerAll;
    const { status } = await runRecheckSeat({
      session: {} as never,
      input: INPUT,
      model: ["test-model"],
      signal: new AbortController().signal,
      assignmentMaxBytes: 262_144,
      runSeat: fakeRunSeat,
    });
    expect(seatCalls).toHaveLength(1);
    const assignment = seatCalls[0]!.assignment;
    expect(Buffer.byteLength(assignment)).toBeLessThanOrEqual(262_144);
    expect(askedDocument(assignment).evidence.length).toBeGreaterThan(defaultRetained);
    expect(status).toMatchObject({ outcome: "ok", reason: null });
  });

  test("a smaller budget trips the skipped/budget path before any seat starts", async () => {
    seatResult = {
      stderr: "",
      structuredOutput: { source: "caller", mode: "strict", status: "unavailable" },
    };
    const { doc: seatDoc, status } = await runRecheckSeat({
      session: {} as never,
      input: INPUT,
      model: ["test-model"],
      signal: new AbortController().signal,
      assignmentMaxBytes: 8_192,
      runSeat: fakeRunSeat,
    });
    expect(seatCalls).toHaveLength(0);
    expect(seatDoc).toBeNull();
    expect(status).toMatchObject({ outcome: "skipped", reason: "budget" });
    expect(status.error).toContain("(config)");
    expect(status.error).toContain("at least");
    expect(status.error).toContain("the budget is 8192");
  });

  test("a fitted ask and both budget skips leave an attributable record", async () => {
    const errorsOf = async (body: () => Promise<unknown>) => {
      const written: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        written.push(args.map(String).join(" "));
      };
      try {
        await body();
      } finally {
        console.error = original;
      }
      return written.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>);
    };

    seatResult = answerAll(INPUT);
    const fitted = await errorsOf(() => run());
    const asked = askedDocument(seatCalls[0]!.assignment);
    expect(fitted).toContainEqual({
      event: "recheck_fitted",
      omitted: INPUT.evidence.length - asked.evidence.length,
      budget: RECHECK_ASSIGNMENT_MAX_BYTES,
    });

    const starved = await errorsOf(() =>
      runRecheckSeat({
        session: {} as never,
        input: INPUT,
        model: ["test-model"],
        signal: new AbortController().signal,
        assignmentMaxBytes: 8_192,
        runSeat: fakeRunSeat,
      }),
    );
    expect(starved.find((line) => line.event === "recheck_skipped")).toMatchObject({
      reason: "budget",
      cause: "config",
    });

    anchorRecheckDeadline(Date.now() - OUTER_RUNNER_CAP_MS.default + 10_000, "default");
    const tail = await errorsOf(() => run());
    expect(tail.find((line) => line.event === "recheck_skipped")).toMatchObject({
      reason: "budget",
      cause: "tail",
    });
  });
});
