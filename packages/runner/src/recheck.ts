/**
 * why: Bounded recheck model seat (spec review-lifecycle §7.8) —
 * the concurrent side channel that reassesses previously published findings
 * while the normal review seats run, without touching the mstar.review/v1
 * envelope, the seat prompts, or the deep parent's yield stream.
 *
 * Wire vocabulary (types, limits, `validateRecheckDoc`) is IMPORTED from the
 * zero-runtime-dependency contract `packages/shared/src/recheck-wire.ts` — the single
 * normative CODE copy of spec §7.3. Nothing here restates it. The sandbox
 * image mirrors the repository's `packages/` layout for this import
 * (`COPY packages/shared/src`, sandbox-image/Dockerfile; the admission is
 * guarded by tests/review/runtime-boundary.test.ts).
 *
 * Budget (spec §7.8): existing outer runner caps remain quick/default
 * 600,000ms and deep 840,000ms. The seat's cap is the anchored TIER's own
 * clock (`PR_REVIEW_TIER_BUDGETS[level].wallClockMinutes` — quick 300,000ms,
 * default 600,000ms, deep 900,000ms), bounded by
 * `outerDeadline - now - PUBLICATION_TAIL_MS` so publication keeps its tail;
 * `recheckBudget(outerDeadline, now, cap)` then clamps to that cap and to
 * `outerDeadline - now - 5000`, 0 = skip (below 30,000ms remaining). The
 * runner anchors the ABSOLUTE outer deadline once per process
 * (`anchorRecheckDeadline(startMs, level, outerDeadlineEpochMs?)` — a supplied
 * deadline replaces the tier cap, so a shortened round plans against the exec
 * it really runs under, and a start delayed by the input parse still ends at
 * that same instant); the seat evaluates
 * `currentRecheckBudget(Date.now())` at start so a late start shrinks toward
 * the shared deadline — a fresh cap after the normal review is structurally
 * impossible (the seat only ever starts concurrently, and the caller awaits
 * it on that same budget; it aborts the seat only on review failure or when
 * the outer deadline leaves no room). `RECHECK_MAX_RUNTIME_MS` survives only
 * as `recheckBudget`'s DEFAULT cap: a seat that must read up to 25 prior
 * findings cannot work inside a fixed 180s while the review seats get the
 * tier's full clock (I-000431).
 *
 * Failure contract: ANY seat failure/timeout/invalid payload logs one
 * structured stderr event and resolves `{ doc: null, status }` — it never
 * throws and never loses the review. A first round whose status outcome is
 * `failed` is retried ONCE while the signal is live and the budget remains.
 * The status document is the attributable record (outcome + reason + error)
 * the runner writes for D1; the stderr event stays for container logs.
 * Validation is `validateRecheckDoc` against the FITTED assignment the seat
 * received (a slice the fit omitted is not citable proof), fail-closed at
 * document level, row-level drops (including foreign or duplicate row IDs)
 * named in `status.rejected_row_ids` and counted by `status.rejected`; the
 * strict outputSchema only enforces shape.
 *
 * Shared soft clock: the same `anchorRecheckDeadline` call also anchors the
 * tier's SOFT clock, and `remainingSoftMinutes(now)` is its pure view — one
 * anchor per review serves both the recheck budget (outer, hard) and the seat
 * dispatch head (soft).
 */
import type { ToolSession } from "@oh-my-pi/pi-coding-agent";
import { runStructuredSubagent, type StructuredSubagentResult } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { PR_REVIEW_TIER_BUDGETS } from "@mstar-harness/engine/review-qc";
import {
  fitRecheckInput,
  recheckAssignment,
  RECHECK_ASSIGNMENT_MAX_BYTES,
  RECHECK_MAX_RUNTIME_MS,
  RECHECK_MIN_REMAINING_MS,
  RECHECK_STATUS_ERROR_MAX_CHARS,
  validateRecheckDoc,
  type RecheckDoc,
  type RecheckGateResult,
  type RecheckInput,
  type RecheckStatus,
  type RecheckStatusReason,
} from "../../shared/src/recheck-wire";
import { redactSecretShapes } from "../../shared/src/secret-shapes";
import { RUNNER_MAX_BUDGET_MS, type ReviewLevel } from "../../shared/src/runtime";
import { logRunnerEvent } from "./logging";
import type { SubagentUsageSource } from "./token-usage";

export { recheckAssignment, RECHECK_ASSIGNMENT_MAX_BYTES };

/**
 * Strict shape schema for the recheck seat's structured yield. The enum
 * literals mirror the closed §7.3 vocabularies — the fail-closed SSOT for
 * every value rule (reason/disposition pairing, evidence proof, HEAD
 * equality, row membership) stays `validateRecheckDoc`; strict mode here
 * only guarantees the SHAPE before that validator runs.
 */
export const RECHECK_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["schema", "headSha", "results"],
  properties: {
    schema: { enum: ["mstar.recheck/v1"] },
    headSha: { type: "string" },
    results: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["rowId", "disposition", "reason", "evidence", "relatedCurrentFindingIndexes"],
        properties: {
          rowId: { type: "string" },
          disposition: { enum: ["addressed", "dismissed", "unverifiable"] },
          reason: {
            enum: [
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
            ],
          },
          evidence: {
            type: ["object", "null"],
            additionalProperties: false,
            required: ["kind", "sliceId", "startLine", "endLine", "quote", "explanation"],
            properties: {
              kind: { enum: ["current-code", "removed-code", "replaced-code"] },
              sliceId: { type: "string" },
              startLine: { type: "integer" },
              endLine: { type: "integer" },
              quote: { type: "string" },
              explanation: { type: "string" },
            },
          },
          relatedCurrentFindingIndexes: { type: "array", items: { type: "integer" } },
        },
      },
    },
  },
} as const;

const RECHECK_START_MARGIN_MS = 5_000;

/**
 * Outer runner caps per review level (spec §7.8) — the worker's shipped tier
 * maxima (`RUNNER_MAX_BUDGET_MS` in the shared module, quick 480,000ms /
 * default 600,000ms / deep 646,000ms), reached here because the in-image
 * runner graph cannot import the workerd derivation (`src/review-budget.ts`)
 * itself. Exported under this name so the module's tests and the fallback
 * below derive from the one table instead of restating it.
 */
export const OUTER_RUNNER_CAP_MS: Record<ReviewLevel, number> = RUNNER_MAX_BUDGET_MS;

let anchoredDeadlineMs: number | undefined;

let anchoredSoftStartMs: number | undefined;
let anchoredSoftLevel: ReviewLevel | undefined;

/**
 * Anchor the ABSOLUTE outer review deadline for this process:
 * the runner calls this ONCE per process at start (`startMs` = process
 * start, `level` = review tier). The recheck seat's budget is derived from
 * this deadline, so the seat can never outlive — or restart past — the
 * review's own wall-clock cap. `outerDeadlineEpochMs` is the caller's own exec
 * deadline in `Date.now()` ms when it supplies one (a shortened round): the
 * anchor takes that instant VERBATIM and never re-derives it from `now`, so a
 * start delayed by the input parse still ends where the exec ends instead of
 * pushing the deadline back by the delay. An instant already in the past
 * anchors a SPENT budget — `remainingOuterMs` goes negative and every seat cap
 * clamps to its floor, with `PUBLICATION_TAIL_MS` still reserved.
 * ABSENT = `startMs + OUTER_RUNNER_CAP_MS[level]`. Re-anchoring overrides
 * (assignment, not error).
 */
export function anchorRecheckDeadline(startMs: number, level: ReviewLevel, outerDeadlineEpochMs?: number): void {
  anchoredDeadlineMs = outerDeadlineEpochMs ?? startMs + OUTER_RUNNER_CAP_MS[level];
  anchoredSoftStartMs = startMs;
  anchoredSoftLevel = level;
}

/**
 * Drop every anchor: the process returns to the unanchored state (the default
 * tier's full cap from "now", the default tier's full soft cap). Tests use it
 * between cases instead of choreographing a "neutral" far-future anchor, so no
 * case depends on another's leftover state — bun's module registry is
 * process-global, so that state is shared across test files.
 */
export function resetRecheckAnchor(): void {
  anchoredDeadlineMs = undefined;
  anchoredSoftStartMs = undefined;
  anchoredSoftLevel = undefined;
}

/**
 * Minutes left of the tier's SHARED soft wall-clock cap at `nowMs` — the
 * figure that rides a seat's dispatch head and the deep parent's assignment.
 * Pure `(anchor, now)` derivation (no ambient clock); NEGATIVE = the review is
 * already over its tier cap, reported as an overrun rather than clamped to 0
 * (the cap is a convergence target, never a hard stop). Unanchored → the
 * tier's full cap. `level` overrides the anchored tier for callers that
 * dispatch a different tier than the process anchor. Tier minutes come from
 * the engine budget table — the single numeric source.
 */
export function remainingSoftMinutes(nowMs: number, level?: ReviewLevel): number {
  const tier = level ?? anchoredSoftLevel ?? "default";
  const capMinutes = PR_REVIEW_TIER_BUDGETS[tier].wallClockMinutes;
  const startMs = anchoredSoftStartMs ?? nowMs;
  return capMinutes - (nowMs - startMs) / 60_000;
}

/**
 * Milliseconds left of the OUTER exec guard at `nowMs` — the budget a seat's
 * hard cap derives from, as opposed to the soft convergence target
 * `remainingSoftMinutes` reports. Same anchor and same purity; unanchored
 * (direct runtime/test use) → the tier's full cap from `nowMs`, mirroring
 * `currentRecheckBudget`'s convention. `level` only picks that unanchored
 * cap, so it defaults to the anchored tier — an anchored caller need not name
 * one.
 */
export function remainingOuterMs(nowMs: number, level: ReviewLevel = anchoredSoftLevel ?? "default"): number {
  return (anchoredDeadlineMs ?? nowMs + OUTER_RUNNER_CAP_MS[level]) - nowMs;
}

/**
 * The tail of the outer guard a seat leaves for the runner's own work after it
 * stops (merge, synthesize, validate, publish) — reserved by both the review
 * seat fan-out and the recheck seat. A seat that claimed it could deliver its
 * findings after the run had already published.
 */
export const PUBLICATION_TAIL_MS = 60_000;

/**
 * The recheck budget available at `nowMs` given the anchored deadline and
 * TIER. The cap is the tier's own wall clock
 * (`PR_REVIEW_TIER_BUDGETS[level].wallClockMinutes`) — the same clock the
 * review seats run on, because a recheck round re-reads up to 25 published
 * findings and a fixed 180s killed it mid-read (I-000431) — bounded by
 * `outerDeadline - now - PUBLICATION_TAIL_MS` so the tail keeps its
 * publication room. Unanchored → the tier's unanchored budget, its cap bounded
 * by the unanchored outer guard less the publication tail, mirroring
 * `remainingOuterMs`. Pure view over `recheckBudget` — exported for tests;
 * `runRecheckSeat` calls it internally.
 */
export function currentRecheckBudget(nowMs: number): number {
  const level = anchoredSoftLevel ?? "default";
  const outerDeadlineMs = anchoredDeadlineMs ?? nowMs + OUTER_RUNNER_CAP_MS[level];
  const tierCapMs = PR_REVIEW_TIER_BUDGETS[level].wallClockMinutes * 60_000;
  return recheckBudget(
    outerDeadlineMs,
    nowMs,
    Math.min(tierCapMs, outerDeadlineMs - nowMs - PUBLICATION_TAIL_MS),
  );
}

/**
 * Recheck wall-clock budget (spec §7.8): `min(capMs, outerDeadline - now -
 * 5000)`; 0 = skip. Below `RECHECK_MIN_REMAINING_MS` of remaining budget the
 * seat is skipped entirely — a seat that cannot plausibly finish must not eat
 * the tail of the outer deadline. The floor is the contract constant (spec
 * §7.3), never a re-typed literal. `capMs` defaults to
 * `RECHECK_MAX_RUNTIME_MS`, the fixed fallback for a caller with no tier.
 */
export function recheckBudget(
  outerDeadlineMs: number,
  nowMs: number,
  capMs: number = RECHECK_MAX_RUNTIME_MS,
): number {
  if (!Number.isFinite(outerDeadlineMs) || !Number.isFinite(nowMs) || !Number.isFinite(capMs)) return 0;
  const budget = Math.min(capMs, outerDeadlineMs - nowMs - RECHECK_START_MARGIN_MS);
  if (budget < RECHECK_MIN_REMAINING_MS) return 0;
  return budget;
}

/**
 * safety: Redact secret-shaped spans, then bound the result — never the reverse: a
 * secret straddling the cut would survive as a fragment. The patterns are the
 * SHARED canonical list (`packages/shared/src/secret-shapes.ts`): the runner
 * is packaged beside `packages/shared` in the sandbox image and cannot import
 * the Worker's `src/pipeline/redact.ts`, so it consumes the same list instead
 * of keeping a narrower copy of its own.
 */
function redactedStatusError(text: string): string {
  return redactSecretShapes(text).slice(0, RECHECK_STATUS_ERROR_MAX_CHARS);
}

function recheckFailureEvidence(single: Partial<StructuredSubagentResult["result"]>): string {
  const structuredError = single.structuredOutput?.error;
  return (
    (typeof structuredError === "string" ? structuredError : "") ||
    (typeof single.abortReason === "string" ? single.abortReason : "") ||
    (typeof single.error === "string" ? single.error : "") ||
    (typeof single.stderr === "string" ? single.stderr.slice(-200) : "") ||
    (typeof single.exitCode === "number" ? `exit ${single.exitCode}` : "")
  );
}

function settledChildResult(error: unknown): Partial<StructuredSubagentResult["result"]> | undefined {
  const settled = (error as { result?: unknown } | null | undefined)?.result;
  return typeof settled === "object" && settled !== null && !Array.isArray(settled)
    ? (settled as Partial<StructuredSubagentResult["result"]>)
    : undefined;
}

function usableRecheckData(single: Partial<StructuredSubagentResult["result"]> | undefined): unknown {
  const structured = single?.structuredOutput;
  return structured?.status === "valid" && structured.data !== undefined ? structured.data : undefined;
}

function recheckStructuredData(single: Partial<StructuredSubagentResult["result"]>): unknown {
  const data = usableRecheckData(single);
  if (data !== undefined) return data;
  const evidence = recheckFailureEvidence(single) || "exit unknown";
  if (single.error) {
    throw new Error(`recheck seat failed: ${evidence}`);
  }
  throw new Error(
    `recheck seat produced no valid structured output (status ${single.structuredOutput?.status ?? "absent"}): ` +
      evidence,
  );
}

/** What the seat always resolves: the document (or null), the attributable status, and each round's settled usage slice. */
export type RecheckSeatResult = {
  doc: RecheckDoc | null;
  status: RecheckStatus;
  usages?: SubagentUsageSource[];
};

/**
 * The status a gate-accepted round reports (spec §7.8). Two empty shapes share
 * one verdict: every submitted row was dropped by the gate (`all-rows-rejected`),
 * or the seat answered a non-empty target list with zero rows (`empty-result`).
 * Either way the round produced nothing usable, so it is a FAILED round — the
 * consumer writes its `review_failures` row and blames the sent rows
 * `invalid-output`. Reporting `ok` would make such a round indistinguishable
 * from a clean one, and its rows would read "never ran".
 * Exported so that split is testable without the seat's SDK session.
 */
export function recheckRoundStatus(
  gate: Extract<RecheckGateResult, { ok: true }>,
  targetCount: number,
  headSha: string,
): RecheckStatus {
  const rejectedRowIds = gate.rejected
    .flatMap((row) => (row.rowId === null ? [] : [row.rowId]))
    .sort();
  const allRowsRejected = gate.doc.results.length === 0 && gate.rejected.length > 0;
  const emptyResult =
    gate.doc.results.length === 0 && gate.rejected.length === 0 && targetCount > 0;
  const failureReason: RecheckStatusReason | null = allRowsRejected
    ? "all-rows-rejected"
    : emptyResult
      ? "empty-result"
      : null;
  return {
    schema: "mstar.recheck-status/v1",
    headSha,
    outcome: failureReason === null ? "ok" : "failed",
    reason: failureReason,
    rejected: rejectedRowIds.length,
    rejected_row_ids: rejectedRowIds,
    rejected_unnamed: gate.rejected.length - rejectedRowIds.length,
    error: null,
  };
}

/**
 * Run the bounded recheck seat (spec §7.8) against `session` —
 * the caller owns concurrency (started alongside the review work, awaited on
 * its own budget; `signal` aborts it on review failure or an exhausted outer
 * deadline) and this function NEVER
 * throws: every exit path resolves `{ doc, status }`, where `doc` is null
 * unless a validated document came back and `status` says why. The budget is
 * evaluated from the anchored outer deadline at start; 0 = skip (logged, no
 * seat started).
 */
export async function runRecheckSeat(input: {
  session: ToolSession;
  input: RecheckInput;
  model: string[];
  signal: AbortSignal;
  assignmentMaxBytes?: number;
  runSeat?: typeof runStructuredSubagent;
}): Promise<RecheckSeatResult> {
  const headSha = input.input.headSha;
  const assignmentMaxBytes = input.assignmentMaxBytes ?? RECHECK_ASSIGNMENT_MAX_BYTES;
  const runSeat = input.runSeat ?? runStructuredSubagent;
  const nowMs = Date.now();
  const maxRuntimeMs = currentRecheckBudget(nowMs);
  if (maxRuntimeMs === 0) {
    const error = redactedStatusError(
      `recheck seat skipped (tail): the review's outer deadline left ${remainingOuterMs(nowMs)}ms, ` +
        `the seat needs at least ${RECHECK_MIN_REMAINING_MS + PUBLICATION_TAIL_MS}ms`,
    );
    logRunnerEvent({ event: "recheck_skipped", reason: "budget", cause: "tail", error });
    return { doc: null, status: { schema: "mstar.recheck-status/v1", headSha, outcome: "skipped", reason: "budget", rejected: 0, rejected_row_ids: [], rejected_unnamed: 0, error } };
  }
  const ask = fitRecheckInput(input.input, assignmentMaxBytes);
  if (!ask.ok) {
    const error = redactedStatusError(
      `recheck seat skipped (config): assignment exceeds the seat's context budget: targets + discussion need ` +
        `at least ${ask.requiredBytes} bytes, the budget is ${assignmentMaxBytes}`,
    );
    logRunnerEvent({ event: "recheck_skipped", reason: "budget", cause: "config", error });
    return { doc: null, status: { schema: "mstar.recheck-status/v1", headSha, outcome: "skipped", reason: "budget", rejected: 0, rejected_row_ids: [], rejected_unnamed: 0, error } };
  }
  if (ask.omittedSlices > 0) {
    logRunnerEvent({ event: "recheck_fitted", omitted: ask.omittedSlices, budget: assignmentMaxBytes });
  }
  const runOnce = async (roundMaxRuntimeMs: number): Promise<RecheckSeatResult> => {
    let gate: RecheckGateResult;
    let usage: SubagentUsageSource | undefined;
    try {
      const result = await runSeat({
        session: input.session,
        invocationKind: "task",
        assignment: recheckAssignment(ask.input),
        agent: "mstar-review-seat",
        model: input.model,
        outputSchema: RECHECK_OUTPUT_SCHEMA,
        schemaMode: "strict",
        enableLsp: false,
        enableIrc: false,
        maxRuntimeMs: roundMaxRuntimeMs,
        signal: input.signal,
      });
      usage = result.result;
      gate = validateRecheckDoc(recheckStructuredData(result.result), ask.input);
    } catch (error) {
      usage ??= settledChildResult(error);
      if (input.signal.aborted) {
        logRunnerEvent({ event: "recheck_seat_aborted", reason: "aborted" });
        return { doc: null, status: { schema: "mstar.recheck-status/v1", headSha, outcome: "skipped", reason: "aborted", rejected: 0, rejected_row_ids: [], rejected_unnamed: 0, error: null }, ...(usage === undefined ? {} : { usages: [usage] }) };
      }
      const settled = settledChildResult(error);
      const yielded = usableRecheckData(settled);
      if (yielded !== undefined) {
        gate = validateRecheckDoc(yielded, ask.input);
      } else {
        const message = redactedStatusError(
          (settled === undefined ? "" : recheckFailureEvidence(settled)) ||
            (error instanceof Error ? error.message : String(error)) ||
            "exit unknown",
        );
        logRunnerEvent({ event: "recheck_seat_failed", error: message });
        return { doc: null, status: { schema: "mstar.recheck-status/v1", headSha, outcome: "failed", reason: "seat-failed", rejected: 0, rejected_row_ids: [], rejected_unnamed: 0, error: message }, ...(usage === undefined ? {} : { usages: [usage] }) };
      }
    }
    if (!gate.ok) {
      const error = redactedStatusError(gate.error);
      logRunnerEvent({ event: "recheck_seat_failed", error: `recheck document failed validation: ${error}` });
      return { doc: null, status: { schema: "mstar.recheck-status/v1", headSha, outcome: "failed", reason: "invalid-document", rejected: 0, rejected_row_ids: [], rejected_unnamed: 0, error }, ...(usage === undefined ? {} : { usages: [usage] }) };
    }
    return {
      doc: gate.doc,
      status: recheckRoundStatus(gate, input.input.targets.length, headSha),
      ...(usage === undefined ? {} : { usages: [usage] }),
    };
  };
  const first = await runOnce(maxRuntimeMs);
  if (first.status.outcome !== "failed" || input.signal.aborted) return first;
  const retryMaxRuntimeMs = currentRecheckBudget(Date.now());
  if (retryMaxRuntimeMs <= 0) return first;
  logRunnerEvent({ event: "recheck_seat_retried", first_reason: first.status.reason });
  const second = await runOnce(retryMaxRuntimeMs);
  const usages = [...(first.usages ?? []), ...(second.usages ?? [])];
  return { ...second, ...(usages.length === 0 ? {} : { usages }) };
}
