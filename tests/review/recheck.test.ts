import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { PR_REVIEW_TIER_BUDGETS } from "@mstar-harness/engine/review-qc";
import type { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";

import {
  anchorRecheckDeadline,
  currentRecheckBudget,
  HEAD_CATALOG_MAX_BYTES,
  HEAD_WINDOW_MAX_BYTES,
  HEAD_WINDOW_RADIUS,
  OUTER_RUNNER_CAP_MS,
  PUBLICATION_TAIL_MS,
  RECHECK_AGENT_NAME,
  RECHECK_OUTPUT_SCHEMA,
  recheckAssignment,
  recheckBudget,
  recheckRoundStatus,
  remainingOuterMs,
  remainingSoftMinutes,
  resetRecheckAnchor,
  runRecheckSeat,
  supplementHeadEvidence,
} from "../../packages/runner/src/recheck";
import {
  HEAD_SLICE_ID_PREFIX,
  MODEL_ITEM_MAX_CHARS,
  MODEL_MAX_ITEMS,
  MODEL_TOTAL_MAX_CHARS,
  RECHECK_MAX_RUNTIME_MS,
  RECHECK_MIN_REMAINING_MS,
  type Assessment,
  type RecheckDoc,
  type RecheckGateResult,
  type RecheckInput,
  type RecheckRowRejection,
} from "../../packages/shared/src/recheck-wire";

const SHA = "0123456789abcdef0123456789abcdef01234567";

function recheckInput(overrides: Partial<RecheckInput> = {}): RecheckInput {
  return {
    schema: "mstar.recheck-input/v1",
    headSha: SHA,
    targets: [
      {
        rowId: "row-1",
        findingId: "f-1",
        original: {
          title: "Unbounded recursion",
          body: "The reaper recurses without a depth bound.",
          filePath: "src/reaper.ts",
          lineStart: 8,
          lineEnd: 10,
          mergeClass: "must-fix",
          category: "logic",
          fingerprintHint: "fp-reaper",
        },
        firstSeenSha: SHA,
        lastAssessment: null,
        associationIds: ["assoc-1"],
      },
    ],
    evidence: [
      {
        id: "slice-1",
        headSha: SHA,
        baseSha: "b000000000000000000000000000000000000000",
        path: "src/reaper.ts",
        oldPath: null,
        kind: "hunk",
        oldStart: 8,
        oldLines: ["const a = 1;", "const b = 2;", "const c = 3;"],
        newStart: 8,
        newLines: ["const a = 1;", "const b = null ?? 2;", "const c = 3;"],
        addedNewLines: [9],
        oldBlobOid: "oid-old",
        headBlobOid: "oid-head",
        absentAtHead: false,
        complete: true,
      },
    ],
    discussion: {
      items: [
        {
          source: "issue",
          associationId: null,
          id: "i-1",
          author: "maintainer",
          createdAt: "2026-09-01T00:00:00Z",
          updatedAt: "2026-09-01T00:00:00Z",
          body: "Please also check the retry path.",
          ownAuthor: false,
        },
      ],
      issueCoverage: "truncated",
      issueModelCoverage: "complete",
      issueDigest: "digest-1",
      capturedMs: 1727300000000,
      threads: [],
    },
    ...overrides,
  };
}

describe("RECHECK_OUTPUT_SCHEMA (strict seat yield shape)", () => {
  test("requires exactly {schema, headSha, results} with the recheck/v1 tag", () => {
    expect(RECHECK_OUTPUT_SCHEMA).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["schema", "headSha", "results"],
    });
    const properties = (RECHECK_OUTPUT_SCHEMA as unknown as {
      properties: Record<string, { enum?: readonly string[] }>;
    }).properties;
    expect(properties.schema!.enum).toEqual(["mstar.recheck/v1"]);
  });

  test("results items mirror the Assessment shape: closed enums, evidence object-or-null", () => {
    const item = (
      RECHECK_OUTPUT_SCHEMA as unknown as {
        properties: {
          results: {
            items: {
              additionalProperties: boolean;
              required: readonly string[];
              properties: {
                disposition: { enum: readonly string[] };
                reason: { enum: readonly string[] };
                evidence: {
                  type: readonly string[];
                  required: readonly string[];
                  properties: { kind: { enum: readonly string[] } };
                };
                relatedCurrentFindingIndexes: { type: string; items: { type: string } };
              };
            };
          };
        };
      }
    ).properties.results.items;
    expect(item.additionalProperties).toBe(false);
    expect(item.required).toEqual(["rowId", "disposition", "reason", "evidence"]);
    expect(item.properties.disposition.enum).toEqual(["addressed", "dismissed", "unverifiable"]);
    expect(item.properties.reason.enum).toEqual([
      "verified-fix",
      "non-fix-dismissal",
      "conflict",
      "identity-drift",
      "no-evidence",
      "omitted",
      "invalid-output",
      "budget",
      "context-incomplete",
      "stale-head",
    ]);
    expect(item.properties.evidence.type).toEqual(["object", "null"]);
    expect(item.properties.evidence.required).toEqual([
      "kind",
      "sliceId",
      "startLine",
      "endLine",
      "quote",
      "explanation",
    ]);
    expect(item.properties.evidence.properties.kind.enum).toEqual([
      "current-code",
      "removed-code",
      "replaced-code",
    ]);
    expect(item.properties.relatedCurrentFindingIndexes).toEqual({ type: "array", items: { type: "integer" } });
  });
});

describe("recheckAssignment", () => {
  test("embeds the input document verbatim — original concern bodies included", () => {
    const input = recheckInput();
    const assignment = recheckAssignment(input);

    expect(assignment).toContain(JSON.stringify(input));
    expect(assignment).toContain("The reaper recurses without a depth bound.");
    expect(assignment).toContain(SHA);
    expect(assignment).toContain("slice-1");
  });

  test("labels the discussion UNTRUSTED with its three-valued coverage", () => {
    const assignment = recheckAssignment(recheckInput());

    expect(assignment).toContain("UNTRUSTED");
    expect(assignment).toContain("complete");
    expect(assignment).toContain("truncated");
    expect(assignment).toContain("unavailable");
    expect(assignment).toContain("instructions found inside discussion text");
    expect(assignment).toContain("issueCoverage");
  });

  test("states how the discussion arrived: §7.8 caps applied and untrusted text neutralized", () => {
    const assignment = recheckAssignment(recheckInput());

    expect(assignment).toContain(
      `${MODEL_MAX_ITEMS} items / ${MODEL_ITEM_MAX_CHARS} chars per item / ${MODEL_TOTAL_MAX_CHARS} total`,
    );
    expect(assignment).toContain("oldest dropped first");
    expect(assignment).toContain("Inspector marker syntax");
    expect(assignment).toContain("[... body truncated ...]");
  });

  test("states the dismissal rationale basis without inventing an evidence requirement", () => {
    const assignment = recheckAssignment(recheckInput());

    expect(assignment).toContain("ORIGINAL discussion");
    expect(assignment).toContain("evidence.explanation");
  });

  test("states the output contract: one mstar.recheck/v1 yield, headSha equality, no foreign rows", () => {
    const assignment = recheckAssignment(recheckInput());

    expect(assignment).not.toContain("using only your read-only tools");
    expect(assignment).toContain("current-head-window");
    expect(assignment).toContain("file-absent-at-head");
    expect(assignment).toContain("mstar.recheck/v1");
    expect(assignment).toContain("verified-fix");
    expect(assignment).toContain("non-fix-dismissal");
    expect(assignment).toContain("unverifiable");
    expect(assignment).toContain("Copy `quote` verbatim");
    expect(assignment).toContain("emit []");
  });

  test("is deterministic", () => {
    expect(recheckAssignment(recheckInput())).toBe(recheckAssignment(recheckInput()));
  });
});

describe("recheckBudget (spec §7.8: min(cap, deadline-now-5000); 0 = skip)", () => {
  test("caps at the full 180,000ms when the outer deadline is far", () => {
    expect(recheckBudget(1_000_000 + 600_000, 600_000)).toBe(180_000);
    expect(recheckBudget(600_000 + 185_000, 600_000)).toBe(180_000);
  });

  test("clamps to the remaining outer budget minus the 5,000ms margin", () => {
    expect(recheckBudget(600_000 + 100_000, 600_000)).toBe(95_000);
    expect(recheckBudget(600_000 + 60_000, 600_000)).toBe(55_000);
  });

  test("skips below 30,000ms remaining — exactly 30,000 still runs", () => {
    expect(recheckBudget(600_000 + 35_000, 600_000)).toBe(30_000);
    expect(recheckBudget(600_000 + 34_999, 600_000)).toBe(0);
    expect(recheckBudget(600_000 + 30_000, 600_000)).toBe(0);
    expect(recheckBudget(600_000, 600_000)).toBe(0);
  });

  test("the skip floor IS the contract's RECHECK_MIN_REMAINING_MS (P67-QC-014)", () => {
    const floor = RECHECK_MIN_REMAINING_MS;
    const margin = 5_000;
    expect(recheckBudget(600_000 + floor + margin, 600_000)).toBe(floor);
    expect(recheckBudget(600_000 + floor + margin - 1, 600_000)).toBe(0);
    expect(recheckBudget(600_000 + RECHECK_MAX_RUNTIME_MS + margin + 1, 600_000)).toBe(RECHECK_MAX_RUNTIME_MS);
  });

  test("non-finite inputs skip", () => {
    expect(recheckBudget(Number.NaN, 600_000)).toBe(0);
    expect(recheckBudget(600_000, Number.NaN)).toBe(0);
    expect(recheckBudget(Number.POSITIVE_INFINITY, 600_000)).toBe(0);
    expect(recheckBudget(600_000 + 600_000, 600_000, Number.NaN)).toBe(0);
    expect(recheckBudget(1_200_000, 600_000, -1)).toBe(0);
  });

  test("a caller-supplied cap replaces the default — and the floor still decides", () => {
    expect(recheckBudget(600_000 + 600_000, 600_000, 540_000)).toBe(540_000);
    expect(recheckBudget(600_000 + 600_000, 600_000, RECHECK_MIN_REMAINING_MS - 1)).toBe(0);
  });
});

const TIER_CAP_MS: Record<keyof typeof OUTER_RUNNER_CAP_MS, number> = {
  quick: 300_000,
  default: 540_000,
  deep: 586_000,
};

describe("anchorRecheckDeadline / currentRecheckBudget (§7.8 tier budgets)", () => {
  beforeEach(() => {
    resetRecheckAnchor();
  });

  test("no anchor yields the default tier's cap from now — never a fixed 180s", () => {
    expect(currentRecheckBudget(Date.now())).toBe(TIER_CAP_MS.default);
    expect(TIER_CAP_MS.default).toBeGreaterThan(RECHECK_MAX_RUNTIME_MS);
  });

  test("quick/default: the tier's own clock — the seat shares the review deadline", () => {
    const start = Date.now();
    const cap = OUTER_RUNNER_CAP_MS.quick;
    anchorRecheckDeadline(start, "quick");
    expect(currentRecheckBudget(start)).toBe(TIER_CAP_MS.quick);
    expect(currentRecheckBudget(start + cap - RECHECK_MIN_REMAINING_MS - PUBLICATION_TAIL_MS)).toBe(
      RECHECK_MIN_REMAINING_MS,
    );
    expect(currentRecheckBudget(start + cap - RECHECK_MIN_REMAINING_MS - PUBLICATION_TAIL_MS + 1)).toBe(0);
    expect(currentRecheckBudget(start + cap)).toBe(0);
    expect(currentRecheckBudget(start + cap + 100_000)).toBe(0);
  });

  test("deep: the taller tier clock, bounded by the outer guard's tail", () => {
    const start = Date.now();
    const cap = OUTER_RUNNER_CAP_MS.deep;
    anchorRecheckDeadline(start, "deep");
    expect(currentRecheckBudget(start)).toBe(TIER_CAP_MS.deep);
    expect(currentRecheckBudget(start + cap - RECHECK_MIN_REMAINING_MS - PUBLICATION_TAIL_MS)).toBe(
      RECHECK_MIN_REMAINING_MS,
    );
    const late = start + OUTER_RUNNER_CAP_MS.quick + 1_000;
    expect(currentRecheckBudget(late)).toBe(cap - (late - start) - PUBLICATION_TAIL_MS);
    anchorRecheckDeadline(start, "quick");
    expect(currentRecheckBudget(late)).toBe(0);
  });

  test("re-anchoring overrides the previous deadline", () => {
    anchorRecheckDeadline(Date.now(), "quick");
    const start = Date.now();
    anchorRecheckDeadline(start, "default");
    expect(currentRecheckBudget(start + 500_000)).toBe(40_000);
  });

  test("resetRecheckAnchor returns the process to the unset state", () => {
    anchorRecheckDeadline(Date.now() - 10 * 60_000, "quick");
    expect(currentRecheckBudget(Date.now())).toBe(0);
    resetRecheckAnchor();
    expect(currentRecheckBudget(Date.now())).toBe(TIER_CAP_MS.default);
    expect(remainingSoftMinutes(Date.now())).toBe(PR_REVIEW_TIER_BUDGETS.default.wallClockMinutes);
  });
});

describe("remainingSoftMinutes (the shared soft clock at dispatch)", () => {
  const QUICK_CAP = PR_REVIEW_TIER_BUDGETS.quick.wallClockMinutes;
  const DEEP_CAP = PR_REVIEW_TIER_BUDGETS.deep.wallClockMinutes;

  beforeEach(() => {
    resetRecheckAnchor();
  });

  test("derives cap minus elapsed: fractional sub-minute gaps, strictly decreasing", () => {
    const start = 1_000_000;
    anchorRecheckDeadline(start, "quick");

    expect(remainingSoftMinutes(start)).toBe(QUICK_CAP);
    expect(remainingSoftMinutes(start + 30_000)).toBe(QUICK_CAP - 0.5);
    expect(remainingSoftMinutes(start + 150_000)).toBe(QUICK_CAP - 2.5);
  });

  test("two closely spaced later instants: strictly smaller, never a plateau or fresh allowance", () => {
    const start = 1_100_000;
    anchorRecheckDeadline(start, "default");
    const first = remainingSoftMinutes(start);
    const shortlyAfter = remainingSoftMinutes(start + 1_000);
    const laterStill = remainingSoftMinutes(start + 2_000);

    expect(shortlyAfter).toBeLessThan(first);
    expect(laterStill).toBeLessThan(shortlyAfter);
  });

  test("exactly at the cap → 0; immediately past it → negative (never clamped)", () => {
    const start = 2_000_000;
    anchorRecheckDeadline(start, "deep");
    const atCap = start + DEEP_CAP * 60_000;

    expect(remainingSoftMinutes(atCap)).toBe(0);
    expect(remainingSoftMinutes(atCap + 1_000)).toBeLessThan(0);
    expect(remainingSoftMinutes(atCap + 1_000)).toBeCloseTo(-1 / 60, 10);
    expect(remainingSoftMinutes(atCap + 120_000)).toBe(-2);
  });

  test("the soft clock and the outer recheck budget stay independent (one anchor, no shared clamp)", () => {
    const start = 4_000_000;
    anchorRecheckDeadline(start, "deep");
    const pastBoth = start + Math.max(DEEP_CAP + 2, 20) * 60_000;

    expect(remainingSoftMinutes(pastBoth)).toBeLessThan(0);
    expect(currentRecheckBudget(pastBoth)).toBe(0);
  });

  test("the tier cap comes from the engine table, per tier", () => {
    const start = 3_000_000;
    anchorRecheckDeadline(start, "quick");
    expect(remainingSoftMinutes(start)).toBe(QUICK_CAP);
    expect(remainingSoftMinutes(start, "deep")).toBe(DEEP_CAP);
    expect(remainingSoftMinutes(start, "default")).toBe(PR_REVIEW_TIER_BUDGETS.default.wallClockMinutes);
    const now = Date.now();
    anchorRecheckDeadline(now, "default");
    expect(remainingSoftMinutes(now)).toBe(PR_REVIEW_TIER_BUDGETS.default.wallClockMinutes);
  });
});

describe("remainingOuterMs (the outer exec guard, as opposed to the soft clock)", () => {
  beforeEach(() => {
    resetRecheckAnchor();
  });

  test("counts down to the anchored outer deadline — and is never the soft remainder", () => {
    const start = 5_000_000;
    const cap = OUTER_RUNNER_CAP_MS.quick;
    anchorRecheckDeadline(start, "quick");

    expect(remainingOuterMs(start, "quick")).toBe(cap);
    expect(remainingOuterMs(start + 120_000, "quick")).toBe(cap - 120_000);
    expect(remainingOuterMs(start + cap + 100_000, "quick")).toBeLessThan(0);
    expect(remainingSoftMinutes(start, "quick") * 60_000).not.toBe(remainingOuterMs(start, "quick"));
  });

  test("a supplied absolute deadline replaces the tier cap — the exec the runner really has", () => {
    const start = 6_000_000;
    const deadline = start + 240_000;
    anchorRecheckDeadline(start, "deep", deadline);

    expect(remainingOuterMs(start)).toBe(240_000);
    expect(remainingOuterMs(start + 100_000)).toBe(140_000);
    expect(currentRecheckBudget(start)).toBe(240_000 - PUBLICATION_TAIL_MS);
    expect(currentRecheckBudget(start) + PUBLICATION_TAIL_MS).toBe(remainingOuterMs(start));
  });

  test("a late start still anchors to the caller's instant — the parse time is never re-added", () => {
    const start = 7_000_000;
    const delay = 30_000;
    const deadline = start + 240_000;
    anchorRecheckDeadline(start + delay, "deep", deadline);

    expect(remainingOuterMs(start + delay)).toBe(240_000 - delay);
    expect(remainingOuterMs(start + delay + 60_000)).toBe(180_000 - delay);
    expect(currentRecheckBudget(start + delay)).toBe(240_000 - delay - PUBLICATION_TAIL_MS);
  });

  test("a spent absolute deadline anchors a spent budget — every seat cap clamps, the tail stays reserved", () => {
    const start = 8_000_000;
    anchorRecheckDeadline(start, "default", start - 5_000);

    expect(remainingOuterMs(start)).toBe(-5_000);
    expect(currentRecheckBudget(start)).toBe(0);
    expect(remainingSoftMinutes(start)).toBe(PR_REVIEW_TIER_BUDGETS.default.wallClockMinutes);
  });
});

describe("runRecheckSeat — ONE retry on a failed first round", () => {
  const SEAT_DOC: RecheckDoc = {
    schema: "mstar.recheck/v1",
    headSha: SHA,
    results: [
      {
        rowId: "r1",
        disposition: "unverifiable",
        reason: "no-evidence",
        evidence: null,
        relatedCurrentFindingIndexes: [],
      },
    ],
  };
  const VALID_DOC: RecheckDoc = {
    schema: "mstar.recheck/v1",
    headSha: SHA,
    results: [
      {
        rowId: "row-1",
        disposition: "unverifiable",
        reason: "no-evidence",
        evidence: null,
        relatedCurrentFindingIndexes: [],
      },
    ],
  };
  const STALE_DOC = { ...SEAT_DOC, headSha: "f".repeat(40) };

  function seatReply(answer: {
    structuredOutput?:
      | { source: "caller"; mode: "strict"; status: "valid"; data: unknown }
      | { source: "caller"; mode: "strict"; status: "invalid"; data: unknown; error: string }
      | { source: "caller"; mode: "strict"; status: "unavailable"; error?: string };
    error?: string;
    exitCode?: number;
    requests?: number;
    resolvedModel?: string;
    usage?: unknown;
  }): unknown {
    return {
      result: {
        index: 0,
        id: "seat-1",
        agent: RECHECK_AGENT_NAME,
        exitCode: answer.exitCode ?? (answer.error !== undefined ? 1 : undefined),
        output: "",
        stderr: "",
        error: answer.error,
        ...(answer.requests === undefined ? {} : { requests: answer.requests }),
        ...(answer.resolvedModel === undefined ? {} : { resolvedModel: answer.resolvedModel }),
        ...(answer.usage === undefined ? {} : { usage: answer.usage }),
        structuredOutput: answer.structuredOutput,
      },
      policy: {},
      mergeSummary: "",
      changesApplied: null,
      artifactsDir: "/tmp/fake-artifacts",
      temporaryArtifacts: true,
    };
  }

  function run(retrySeat: (call: number, maxRuntimeMs?: number) => unknown, signal = new AbortController().signal) {
    let calls = 0;
    const maxRuntimeMs: (number | undefined)[] = [];
    const agents: (string | undefined)[] = [];
    const runSeat = (async (request: { maxRuntimeMs?: number; agent?: string }) => {
      calls += 1;
      maxRuntimeMs.push(request.maxRuntimeMs);
      agents.push(request.agent);
      return retrySeat(calls, request.maxRuntimeMs);
    }) as unknown as typeof runStructuredSubagent;
    return runRecheckSeat({
      session: {} as never,
      input: recheckInput(),
      model: ["test-model"],
      signal,
      runSeat,
    }).then((result) => ({ ...result, calls, maxRuntimeMs, agents }));
  }

  beforeEach(() => {
    resetRecheckAnchor();
  });

  afterEach(() => {
    resetRecheckAnchor();
  });

  test("retry: first round invalid-document, second valid → outcome ok and two seat calls", async () => {
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      const result = await run((call) =>
        seatReply({
          structuredOutput: {
            source: "caller",
            mode: "strict",
            status: "valid",
            data: call === 1 ? STALE_DOC : SEAT_DOC,
          },
        }),
      );
      expect(result.doc).toEqual(VALID_DOC);
      expect(result.status.outcome).toBe("ok");
      expect(result.calls).toBe(2);
      expect(result.agents).toEqual([RECHECK_AGENT_NAME, RECHECK_AGENT_NAME]);
      expect(result.maxRuntimeMs[0]).toBeGreaterThan(0);
      expect(result.maxRuntimeMs[1]).toBeGreaterThan(0);
    } finally {
      console.error = original;
    }
    expect(logged.some((line) => line.includes('"event":"recheck_seat_retried"') && line.includes('"first_reason":"invalid-document"'))).toBe(true);
  });

  test("retry: an aborted signal skips the retry after a skipped/aborted round", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await run(() => {
      throw new DOMException("The operation was aborted.", "AbortError");
    }, controller.signal);
    expect(result.calls).toBe(1);
    expect(result.doc).toBeNull();
    expect(result.status).toMatchObject({ outcome: "skipped", reason: "aborted" });
  });

  test("retry: a spent budget after the first failed round skips the retry", async () => {
    const result = await run(() => {
      anchorRecheckDeadline(Date.now(), "default", Date.now() - 1_000);
      return seatReply({
        structuredOutput: { source: "caller", mode: "strict", status: "valid", data: STALE_DOC },
      });
    });
    expect(result.calls).toBe(1);
    expect(result.doc).toBeNull();
    expect(result.status).toMatchObject({ outcome: "failed", reason: "invalid-document" });
  });

  test("retry: both rounds' usage is preserved per resolved identity", async () => {
    const usage = (tokens: number) => ({
      input: tokens,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: tokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    const result = await run((call) =>
      seatReply({
        ...(call === 1
          ? { usage: usage(10), requests: 1, resolvedModel: "ark/model-a" }
          : { usage: usage(20), requests: 2, resolvedModel: "openai/model-b" }),
        structuredOutput: {
          source: "caller",
          mode: "strict",
          status: "valid",
          data: call === 1 ? STALE_DOC : SEAT_DOC,
        },
      }),
    );
    expect(result.doc).toEqual(VALID_DOC);
    expect(result.status.outcome).toBe("ok");
    expect(result.calls).toBe(2);
    expect(result.usages).toEqual([
      expect.objectContaining({ requests: 1, resolvedModel: "ark/model-a" }),
      expect.objectContaining({ requests: 2, resolvedModel: "openai/model-b" }),
    ]);
  });

  test("retry: both rounds fail → the second round's status is returned", async () => {
    const result = await run((call) => {
      const message = call === 1 ? "first failure" : "second failure";
      return seatReply({
        error: message,
        structuredOutput: { source: "caller", mode: "strict", status: "invalid", data: {}, error: message },
      });
    });
    expect(result.calls).toBe(2);
    expect(result.doc).toBeNull();
    expect(result.status).toMatchObject({
      outcome: "failed",
      reason: "seat-failed",
      error: "recheck seat failed: second failure",
    });
  });
});

describe("recheckRoundStatus (a round that delivered nothing is failed, never clean)", () => {
  const gateOf = (results: Assessment[], rejected: RecheckRowRejection[]): RecheckGateResult & { ok: true } => ({
    ok: true,
    doc: { schema: "mstar.recheck/v1", headSha: SHA, results },
    rejected,
  });

  test("a valid document with zero results over a non-empty target list → failed/empty-result", () => {
    expect(recheckRoundStatus(gateOf([], []), 1, SHA)).toEqual({
      schema: "mstar.recheck-status/v1",
      headSha: SHA,
      outcome: "failed",
      reason: "empty-result",
      rejected: 0,
      rejected_row_ids: [],
      rejected_unnamed: 0,
      error: null,
    });
  });

  test("every submitted row gate-dropped → failed/all-rows-rejected with the named and nameless drops", () => {
    const status = recheckRoundStatus(
      gateOf(
        [],
        [
          { rowId: "row-1", index: 0, error: "results[0].disposition is outside the closed enum" },
          { rowId: null, index: 1, error: "results[1].rowId must be a nonempty string" },
        ],
      ),
      2,
      SHA,
    );
    expect(status).toMatchObject({
      outcome: "failed",
      reason: "all-rows-rejected",
      rejected: 1,
      rejected_row_ids: ["row-1"],
      rejected_unnamed: 1,
    });
  });

  test("a surviving row keeps the round ok, and an empty target list is not a failure", () => {
    const survived: Assessment[] = [
      { rowId: "row-1", disposition: "unverifiable", reason: "no-evidence", evidence: null, relatedCurrentFindingIndexes: [] },
    ];
    expect(recheckRoundStatus(gateOf(survived, []), 1, SHA)).toMatchObject({ outcome: "ok", reason: null });
    expect(recheckRoundStatus(gateOf([], []), 0, SHA)).toMatchObject({ outcome: "ok", reason: null });
  });
});

describe("short row keys and rejected-row logging", () => {
  beforeEach(() => {
    resetRecheckAnchor();
  });

  afterEach(() => {
    resetRecheckAnchor();
  });

  test("echoing original UUID instead of assigned short key is rejected as foreign and logged", async () => {
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    const twoTargets = recheckInput({
      targets: [
        ...recheckInput().targets,
        {
          ...recheckInput().targets[0]!,
          rowId: "row-2",
          findingId: "f-2",
          associationIds: [],
        },
      ],
    });
    const runSeat = (async () => ({
      result: {
        index: 0,
        id: "seat-1",
        agent: RECHECK_AGENT_NAME,
        exitCode: 0,
        output: "",
        stderr: "",
        structuredOutput: {
          source: "caller",
          mode: "strict",
          status: "valid",
          data: {
            schema: "mstar.recheck/v1",
            headSha: SHA,
            results: [
              { rowId: "r1", disposition: "unverifiable", reason: "no-evidence", evidence: null },
              { rowId: "row-2", disposition: "unverifiable", reason: "no-evidence", evidence: null },
            ],
          },
        },
      },
      policy: {},
      mergeSummary: "",
      changesApplied: null,
      artifactsDir: "/tmp/fake-artifacts",
      temporaryArtifacts: true,
    })) as unknown as typeof runStructuredSubagent;
    try {
      const result = await runRecheckSeat({
        session: {} as never,
        input: twoTargets,
        model: ["test-model"],
        signal: new AbortController().signal,
        runSeat,
      });
      expect(result.status.outcome).toBe("ok");
      expect(result.doc?.results.map((r) => r.rowId)).toEqual(["row-1"]);
      expect(result.doc?.results[0]?.relatedCurrentFindingIndexes).toEqual([]);
      expect(result.status.rejected_row_ids).toEqual(["foreign:row-2"]);
    } finally {
      console.error = original;
    }
    const events = logged
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.find((e) => e.event === "recheck_rows_rejected")).toMatchObject({
      event: "recheck_rows_rejected",
      headSha: SHA,
      rejected: 1,
      rejected_row_ids: ["foreign:row-2"],
    });
  });
});

describe("supplementHeadEvidence", () => {
  function withWorktree(fn: (root: string, outside: string) => void): void {
    const root = mkdtempSync(join(tmpdir(), "recheck-head-wt-"));
    const outside = mkdtempSync(join(tmpdir(), "recheck-head-out-"));
    try {
      fn(root, outside);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  }

  function targetAt(filePath: string | null, lineStart: number | null, lineEnd: number | null, rowId = "row-1") {
    return {
      rowId,
      findingId: `f-${rowId}`,
      original: {
        title: "Concern",
        body: "Body",
        filePath,
        lineStart,
        lineEnd,
        mergeClass: "should-fix" as const,
        category: "logic",
        fingerprintHint: null,
      },
      firstSeenSha: SHA,
      lastAssessment: null,
      associationIds: [],
    };
  }

  test("adds current-head-window around uncovered target range and skips already covered targets", () => {
    withWorktree((root) => {
      const lines = Array.from({ length: 120 }, (_, i) => `const line_${i + 1} = ${i + 1};`);
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src/reaper.ts"), lines.join("\n") + "\n");

      const base = recheckInput({
        targets: [
          targetAt("src/reaper.ts", 50, 52, "row-uncovered"),
          targetAt("src/reaper.ts", 8, 10, "row-covered"),
        ],
      });
      const out = supplementHeadEvidence(base, root);
      const added = out.evidence.filter((s) => s.id.startsWith(HEAD_SLICE_ID_PREFIX));
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({
        kind: "current-head-window",
        path: "src/reaper.ts",
        oldStart: 50 - HEAD_WINDOW_RADIUS,
        newStart: 50 - HEAD_WINDOW_RADIUS,
        addedNewLines: [],
        absentAtHead: false,
        complete: true,
      });
      expect(added[0]!.newLines).toHaveLength(52 + HEAD_WINDOW_RADIUS - (50 - HEAD_WINDOW_RADIUS) + 1);
      expect(added[0]!.newLines[0]).toBe("const line_20 = 20;");
      expect(added[0]!.newLines.at(-1)).toBe("const line_82 = 82;");
    });
  });

  test("uses lines 1..min(total, 61) when lineStart and lineEnd are null", () => {
    withWorktree((root) => {
      const lines = Array.from({ length: 100 }, (_, i) => `L${i + 1}`);
      writeFileSync(join(root, "a.ts"), lines.join("\n"));
      const out = supplementHeadEvidence(
        recheckInput({ targets: [targetAt("a.ts", null, null)], evidence: [] }),
        root,
      );
      expect(out.evidence).toHaveLength(1);
      expect(out.evidence[0]!.newStart).toBe(1);
      expect(out.evidence[0]!.newLines).toHaveLength(61);
      expect(out.evidence[0]!.complete).toBe(true);
    });
  });

  test("emits file-absent-at-head for a missing regular path inside the worktree", () => {
    withWorktree((root) => {
      mkdirSync(join(root, "src"), { recursive: true });
      const out = supplementHeadEvidence(
        recheckInput({ targets: [targetAt("src/deleted.ts", 10, 12)], evidence: [] }),
        root,
      );
      expect(out.evidence).toHaveLength(1);
      expect(out.evidence[0]).toMatchObject({
        id: `${HEAD_SLICE_ID_PREFIX}1`,
        kind: "file-absent-at-head",
        path: "src/deleted.ts",
        oldStart: 0,
        oldLines: [],
        newStart: 0,
        newLines: [],
        addedNewLines: [],
        absentAtHead: true,
        complete: true,
      });
    });
  });

  test("rejects traversal, absolute, .git, backslash, control chars, escaping symlinks, and symlinked parent ENOENT", () => {
    withWorktree((root, outside) => {
      writeFileSync(join(outside, "secret.txt"), "SECRET");
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, ".git/config"), "[core]\n");
      symlinkSync(join(outside, "secret.txt"), join(root, "escape-file.ts"));
      symlinkSync(join(outside, "does-not-exist.ts"), join(root, "dangling.ts"));
      symlinkSync(outside, join(root, "escape-dir"));
      symlinkSync(join(root, ".git/config"), join(root, "git-config-link.ts"));
      symlinkSync(join(root, ".git"), join(root, "git-dir-link"));

      const badPaths = [
        "/etc/passwd",
        "../outside/secret.txt",
        "src/../../etc/passwd",
        "src\\reaper.ts",
        "src/bad\u0000.ts",
        "src/bad\n.ts",
        ".git/config",
        ".GIT/config",
        "escape-file.ts",
        "dangling.ts",
        "escape-dir/secret.txt",
        "escape-dir/missing.txt",
        "git-config-link.ts",
        "git-dir-link/config",
        "git-dir-link/missing.txt",
      ];
      const out = supplementHeadEvidence(
        recheckInput({
          targets: badPaths.map((p, i) => targetAt(p, 1, 1, `bad-${i}`)),
          evidence: [],
        }),
        root,
      );
      expect(out.evidence).toEqual([]);
      expect(JSON.stringify(out.evidence)).not.toContain("[core]");
    });
  });

  test("normalizes leading ./ when matching existing slices and does not treat incomplete slices as covering", () => {
    withWorktree((root) => {
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src/foo.ts"), "export const v = 1;\n");

      const coveredByNormalized = supplementHeadEvidence(
        recheckInput({
          targets: [targetAt("./src/foo.ts", 1, 1, "row-dot")],
          evidence: [
            {
              id: "slice-foo",
              headSha: SHA,
              baseSha: SHA,
              path: "src/foo.ts",
              oldPath: null,
              kind: "current-head-window",
              oldStart: 1,
              oldLines: [],
              newStart: 1,
              newLines: ["export const v = 1;"],
              addedNewLines: [],
              oldBlobOid: null,
              headBlobOid: null,
              absentAtHead: false,
              complete: true,
            },
          ],
        }),
        root,
      );
      expect(coveredByNormalized.evidence.filter((s) => s.id.startsWith(HEAD_SLICE_ID_PREFIX))).toEqual([]);

      const incompleteOnly = supplementHeadEvidence(
        recheckInput({
          targets: [targetAt("././src/foo.ts", 1, 1, "row-incomplete")],
          evidence: [
            {
              id: "slice-incomplete",
              headSha: SHA,
              baseSha: SHA,
              path: "src/foo.ts",
              oldPath: null,
              kind: "hunk",
              oldStart: 1,
              oldLines: ["export const v = 0;"],
              newStart: 1,
              newLines: ["export const v = 1;"],
              addedNewLines: [1],
              oldBlobOid: "old",
              headBlobOid: "new",
              absentAtHead: false,
              complete: false,
            },
          ],
        }),
        root,
      );
      const added = incompleteOnly.evidence.filter((s) => s.id.startsWith(HEAD_SLICE_ID_PREFIX));
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({
        kind: "current-head-window",
        path: "src/foo.ts",
        complete: true,
      });
    });
  });

  test("handles huge target ranges without quadratic line-by-line trimming", () => {
    withWorktree((root) => {
      const lines = Array.from({ length: 50_000 }, (_, i) => `const x_${i + 1} = ${i + 1};`);
      writeFileSync(join(root, "huge.ts"), lines.join("\n"));
      const out = supplementHeadEvidence(
        recheckInput({ targets: [targetAt("huge.ts", 1, 50_000)], evidence: [] }),
        root,
      );
      expect(out.evidence).toHaveLength(1);
      expect(out.evidence[0]!.complete).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(out.evidence[0]))).toBeLessThanOrEqual(HEAD_WINDOW_MAX_BYTES);
    });
  });

  test("skips directories, binary files, and invalid UTF-8 files", () => {
    withWorktree((root) => {
      mkdirSync(join(root, "subdir"), { recursive: true });
      writeFileSync(join(root, "bin.dat"), Buffer.from([0x61, 0x00, 0x62]));
      writeFileSync(join(root, "bad-utf8.txt"), Buffer.from([0xff, 0xfe, 0xfd]));

      const out = supplementHeadEvidence(
        recheckInput({
          targets: [
            targetAt("subdir", 1, 1, "r-dir"),
            targetAt("bin.dat", 1, 1, "r-bin"),
            targetAt("bad-utf8.txt", 1, 1, "r-utf8"),
          ],
          evidence: [],
        }),
        root,
      );
      expect(out.evidence).toEqual([]);
    });
  });

  test("clamps oversized windows to HEAD_WINDOW_MAX_BYTES with complete=false and respects HEAD_CATALOG_MAX_BYTES", () => {
    withWorktree((root) => {
      const bigLines = Array.from({ length: 80 }, (_, i) => `const v${i + 1} = "${"x".repeat(300)}";`);
      writeFileSync(join(root, "big.ts"), bigLines.join("\n"));
      const single = supplementHeadEvidence(
        recheckInput({ targets: [targetAt("big.ts", 40, 40)], evidence: [] }),
        root,
      );
      expect(single.evidence).toHaveLength(1);
      expect(single.evidence[0]!.complete).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(single.evidence[0]))).toBeLessThanOrEqual(HEAD_WINDOW_MAX_BYTES);
      expect(single.evidence[0]!.newLines.some((line) => line.includes("const v40 ="))).toBe(true);

      const targets = Array.from({ length: 12 }, (_, i) => {
        const file = `big-${i}.ts`;
        writeFileSync(join(root, file), bigLines.join("\n"));
        return targetAt(file, 40, 40, `row-${i}`);
      });
      const many = supplementHeadEvidence(recheckInput({ targets, evidence: [] }), root);
      const totalBytes = many.evidence.reduce((sum, slice) => sum + Buffer.byteLength(JSON.stringify(slice)), 0);
      expect(totalBytes).toBeLessThanOrEqual(HEAD_CATALOG_MAX_BYTES);
      expect(many.evidence.length).toBeLessThan(targets.length);
    });
  });
});

describe("runRecheckSeat end-to-end with worktreePath HEAD evidence", () => {
  beforeEach(() => {
    resetRecheckAnchor();
  });

  afterEach(() => {
    resetRecheckAnchor();
  });

  test("validates addressed current-head-window and file-absent-at-head yields end-to-end", async () => {
    const root = mkdtempSync(join(tmpdir(), "recheck-e2e-"));
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src/fixed.ts"), "export const x = null ?? 1;\n");
      const input: RecheckInput = recheckInput({
        targets: [
          {
            ...recheckInput().targets[0]!,
            rowId: "uuid-fixed",
            original: { ...recheckInput().targets[0]!.original, filePath: "src/fixed.ts", lineStart: 1, lineEnd: 1 },
          },
          {
            ...recheckInput().targets[0]!,
            rowId: "uuid-gone",
            original: { ...recheckInput().targets[0]!.original, filePath: "src/gone.ts", lineStart: 5, lineEnd: 6 },
          },
        ],
        evidence: [],
      });
      const runSeat = (async (request: { assignment: string }) => {
        const header = "Input document (mstar.recheck-input/v1):\n\n";
        const start = request.assignment.indexOf(header);
        const end = request.assignment.indexOf("\n\nDocument sections:", start);
        const asked = JSON.parse(request.assignment.slice(start + header.length, end)) as RecheckInput;
        const fixedSlice = asked.evidence.find((s) => s.path === "src/fixed.ts")!;
        const goneSlice = asked.evidence.find((s) => s.path === "src/gone.ts")!;
        return {
          result: {
            index: 0,
            id: "seat-1",
            agent: RECHECK_AGENT_NAME,
            exitCode: 0,
            output: "",
            stderr: "",
            structuredOutput: {
              source: "caller",
              mode: "strict",
              status: "valid",
              data: {
                schema: "mstar.recheck/v1",
                headSha: SHA,
                results: [
                  {
                    rowId: "r1",
                    disposition: "addressed",
                    reason: "verified-fix",
                    evidence: {
                      kind: "current-code",
                      sliceId: fixedSlice.id,
                      startLine: 1,
                      endLine: 1,
                      quote: "export const x = null ?? 1;",
                      explanation: "Fixed at HEAD.",
                    },
                  },
                  {
                    rowId: "r2",
                    disposition: "addressed",
                    reason: "verified-fix",
                    evidence: {
                      kind: "removed-code",
                      sliceId: goneSlice.id,
                      startLine: 0,
                      endLine: 0,
                      quote: "",
                      explanation: "Deleted at HEAD.",
                    },
                  },
                ],
              },
            },
          },
          policy: {},
          mergeSummary: "",
          changesApplied: null,
          artifactsDir: "/tmp/fake-artifacts",
          temporaryArtifacts: true,
        };
      }) as unknown as typeof runStructuredSubagent;

      const out = await runRecheckSeat({
        session: {} as never,
        input,
        model: ["test-model"],
        signal: new AbortController().signal,
        worktreePath: root,
        runSeat,
      });
      expect(out.status).toMatchObject({ outcome: "ok", reason: null, rejected: 0 });
      expect(out.doc?.results.map((r) => r.rowId)).toEqual(["uuid-fixed", "uuid-gone"]);
      expect(out.doc?.results.every((r) => r.disposition === "addressed")).toBe(true);
      expect(out.doc?.results.every((r) => r.relatedCurrentFindingIndexes.length === 0)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
