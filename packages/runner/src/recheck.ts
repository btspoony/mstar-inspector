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
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent";
import { runStructuredSubagent, type StructuredSubagentResult } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { PR_REVIEW_TIER_BUDGETS } from "@mstar-harness/engine/review-qc";
import {
  fitRecheckInput,
  HEAD_SLICE_ID_PREFIX,
  normalizeMatchPath,
  recheckAssignment,
  RECHECK_ASSIGNMENT_MAX_BYTES,
  RECHECK_MAX_RUNTIME_MS,
  RECHECK_MIN_REMAINING_MS,
  RECHECK_STATUS_ERROR_MAX_CHARS,
  validateRecheckDoc,
  type EvidenceSlice,
  type RecheckDoc,
  type RecheckGateResult,
  type RecheckInput,
  type RecheckStatus,
  type RecheckStatusReason,
  type RecheckTarget,
} from "../../shared/src/recheck-wire";
import { redactSecretShapes } from "../../shared/src/secret-shapes";
import { RUNNER_MAX_BUDGET_MS, type ReviewLevel } from "../../shared/src/runtime";
import { logRunnerEvent } from "./logging";
import type { SubagentUsageSource } from "./token-usage";

export { recheckAssignment, RECHECK_ASSIGNMENT_MAX_BYTES };

/** Dedicated yield-only OMP agent installed for the recheck seat. */
export const RECHECK_AGENT_NAME = "mstar-recheck-seat";

/** Context lines added above and below a target's range when reading current HEAD. */
export const HEAD_WINDOW_RADIUS = 30;
/** Byte cap for one supplemented current-HEAD window slice (JSON-encoded). */
export const HEAD_WINDOW_MAX_BYTES = 8 * 1024;
/** Aggregate byte cap across all supplemented current-HEAD slices (JSON-encoded). */
export const HEAD_CATALOG_MAX_BYTES = 64 * 1024;

const HEAD_FILE_MAX_BYTES = 2 * 1024 * 1024;
const HEAD_BINARY_SNIFF_BYTES = 8 * 1024;
const UTF8_ENCODER = new TextEncoder();
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function jsonByteLength(value: unknown): number {
  return UTF8_ENCODER.encode(JSON.stringify(value)).length;
}

function validateRepoRelativePath(rawPath: string): string | null {
  if (rawPath.length === 0) return null;
  if (isAbsolute(rawPath) || rawPath.startsWith("/") || rawPath.includes("\\")) return null;
  if (CONTROL_CHAR_RE.test(rawPath)) return null;
  const rawSegments = rawPath.split("/");
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "" || segment === "..") return null;
    if (segment === ".") continue;
    segments.push(segment);
  }
  if (segments.length === 0) return null;
  if (segments[0]!.toLowerCase() === ".git") return null;
  return segments.join("/");
}

function isAllowedResolvedPath(resolved: string, realRoot: string): boolean {
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (resolved === realRoot) return true;
  if (!resolved.startsWith(rootPrefix)) return false;
  return validateRepoRelativePath(relative(realRoot, resolved).split(sep).join("/")) !== null;
}

function deepestExistingAncestorIsInside(candidate: string, realRoot: string): boolean {
  let current = candidate;
  for (;;) {
    try {
      const resolved = realpathSync(current);
      return isAllowedResolvedPath(resolved, realRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
}

function isTargetCoveredBySlices(target: RecheckTarget, slices: readonly EvidenceSlice[]): boolean {
  const filePath = target.original.filePath;
  if (filePath === null) return true;
  const targetPath = normalizeMatchPath(filePath);
  const { lineStart, lineEnd } = target.original;
  for (const slice of slices) {
    if (slice.complete !== true) continue;
    const matchesPath =
      normalizeMatchPath(slice.path) === targetPath ||
      (slice.oldPath !== null && normalizeMatchPath(slice.oldPath) === targetPath);
    if (!matchesPath) continue;
    if (slice.kind === "file-absent-at-head" && slice.absentAtHead) return true;
    if (lineStart === null && lineEnd === null) return true;
    const start = lineStart ?? lineEnd!;
    const end = lineEnd ?? lineStart!;
    if (slice.oldLines.length > 0 && slice.oldStart >= 1) {
      const oldEnd = slice.oldStart + slice.oldLines.length - 1;
      if (start >= slice.oldStart && end <= oldEnd) return true;
    }
    if (slice.newLines.length > 0 && slice.newStart >= 1) {
      const newEnd = slice.newStart + slice.newLines.length - 1;
      if (start >= slice.newStart && end <= newEnd) return true;
    }
  }
  return false;
}

function readUtf8TextFile(path: string): string | null {
  let bytes: Uint8Array;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > HEAD_FILE_MAX_BYTES) return null;
    bytes = readFileSync(path);
  } catch {
    return null;
  }
  const sniffLen = Math.min(bytes.length, HEAD_BINARY_SNIFF_BYTES);
  for (let i = 0; i < sniffLen; i += 1) {
    if (bytes[i] === 0) return null;
  }
  try {
    return UTF8_FATAL_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

function splitFileLines(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.split("\n");
}

/**
 * Supplement missing evidence slices directly from the trusted current-HEAD
 * worktree so targets absent from the diff (reverted files, empty diff, or
 * hunks outside the cited line range) still receive verifiable context.
 */
export function supplementHeadEvidence(
  input: RecheckInput,
  worktreePath: string | undefined,
): RecheckInput {
  if (worktreePath === undefined || worktreePath.length === 0) return input;
  let realRoot: string;
  try {
    realRoot = realpathSync(worktreePath);
  } catch {
    return input;
  }
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  const existingIds = new Set(input.evidence.map((slice) => slice.id));
  let nextId = 1;
  const allocId = (): string => {
    let id: string;
    do {
      id = `${HEAD_SLICE_ID_PREFIX}${nextId++}`;
    } while (existingIds.has(id));
    existingIds.add(id);
    return id;
  };

  const added: EvidenceSlice[] = [];
  const allSlices: EvidenceSlice[] = [...input.evidence];
  let bytesUsed = 0;

  for (const target of input.targets) {
    if (bytesUsed >= HEAD_CATALOG_MAX_BYTES) break;
    const rawFilePath = target.original.filePath;
    if (rawFilePath === null) continue;
    if (isTargetCoveredBySlices(target, allSlices)) continue;

    const normalizedPath = validateRepoRelativePath(rawFilePath);
    if (normalizedPath === null) continue;
    const full = resolve(realRoot, normalizedPath);
    if (!full.startsWith(rootPrefix)) continue;
    if (!deepestExistingAncestorIsInside(full, realRoot)) continue;

    let entryStat: ReturnType<typeof lstatSync>;
    try {
      entryStat = lstatSync(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const absentSlice: EvidenceSlice = {
          id: allocId(),
          headSha: input.headSha,
          baseSha: input.headSha,
          path: normalizedPath,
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
        const size = jsonByteLength(absentSlice);
        if (bytesUsed + size <= HEAD_CATALOG_MAX_BYTES) {
          added.push(absentSlice);
          allSlices.push(absentSlice);
          bytesUsed += size;
        }
      }
      continue;
    }

    let readPath = full;
    if (entryStat.isSymbolicLink()) {
      let resolvedTarget: string;
      try {
        resolvedTarget = realpathSync(full);
      } catch {
        continue;
      }
      if (!resolvedTarget.startsWith(rootPrefix)) continue;
      if (!isAllowedResolvedPath(resolvedTarget, realRoot)) continue;
      readPath = resolvedTarget;
    } else if (!entryStat.isFile()) {
      continue;
    }

    const content = readUtf8TextFile(readPath);
    if (content === null || content.length === 0) continue;
    const lines = splitFileLines(content);
    if (lines.length === 0) continue;

    const { lineStart, lineEnd } = target.original;
    let start: number;
    let end: number;
    let winStart: number;
    let winEnd: number;
    if (lineStart === null && lineEnd === null) {
      start = 1;
      winStart = 1;
      winEnd = Math.min(lines.length, 1 + HEAD_WINDOW_RADIUS * 2);
      end = winEnd;
    } else {
      start = Math.max(1, lineStart ?? lineEnd!);
      end = Math.max(start, lineEnd ?? lineStart!);
      winStart = Math.max(1, start - HEAD_WINDOW_RADIUS);
      if (winStart > lines.length) continue;
      winEnd = Math.min(lines.length, end + HEAD_WINDOW_RADIUS);
    }

    const remaining = HEAD_CATALOG_MAX_BYTES - bytesUsed;
    const sliceByteCap = Math.min(HEAD_WINDOW_MAX_BYTES, remaining);
    if (sliceByteCap <= 0) break;

    const id = allocId();
    const buildSlice = (lo: number, hi: number, complete: boolean): EvidenceSlice => ({
      id,
      headSha: input.headSha,
      baseSha: input.headSha,
      path: normalizedPath,
      oldPath: null,
      kind: "current-head-window",
      oldStart: lo,
      oldLines: [],
      newStart: lo,
      newLines: lines.slice(lo - 1, hi),
      addedNewLines: [],
      oldBlobOid: null,
      headBlobOid: null,
      absentAtHead: false,
      complete,
    });

    const totalLines = winEnd - winStart + 1;
    const anchorStart = Math.min(start, winEnd);
    const anchorEnd = Math.max(anchorStart, Math.min(end, winEnd));
    const leftCtx = Math.max(0, anchorStart - winStart);
    const rightCtx = Math.max(0, winEnd - anchorEnd);
    const rangeForTrim = (trim: number): [number, number] => {
      if (trim <= leftCtx + rightCtx) {
        let lo = winStart;
        let hi = winEnd;
        const diff = leftCtx - rightCtx;
        let rem = trim;
        if (diff > 0) {
          const take = Math.min(diff, rem);
          lo += take;
          rem -= take;
        } else if (diff < 0) {
          const take = Math.min(-diff, rem);
          hi -= take;
          rem -= take;
        }
        const leftExtra = Math.ceil(rem / 2);
        lo += leftExtra;
        hi -= rem - leftExtra;
        return [lo, hi];
      }
      return [anchorStart, anchorEnd - (trim - (leftCtx + rightCtx))];
    };

    const maxPossibleLines = Math.max(1, Math.floor(sliceByteCap / 3) + 1);
    let finalSlice: EvidenceSlice | null = null;
    let finalSize = 0;

    if (totalLines <= maxPossibleLines) {
      const fullCandidate = buildSlice(winStart, winEnd, true);
      const fullSize = jsonByteLength(fullCandidate);
      if (fullSize <= sliceByteCap) {
        finalSlice = fullCandidate;
        finalSize = fullSize;
      }
    }

    if (finalSlice === null) {
      let lowKeep = 1;
      let highKeep = Math.min(totalLines - 1, maxPossibleLines);
      while (lowKeep <= highKeep) {
        const midKeep = Math.floor((lowKeep + highKeep) / 2);
        const [lo, hi] = rangeForTrim(totalLines - midKeep);
        const candidate = buildSlice(lo, hi, false);
        const size = jsonByteLength(candidate);
        if (size <= sliceByteCap) {
          finalSlice = candidate;
          finalSize = size;
          lowKeep = midKeep + 1;
        } else {
          highKeep = midKeep - 1;
        }
      }
    }
    if (finalSlice === null) continue;
    if (bytesUsed + finalSize > HEAD_CATALOG_MAX_BYTES) continue;
    added.push(finalSlice);
    allSlices.push(finalSlice);
    bytesUsed += finalSize;
  }

  return added.length === 0 ? input : { ...input, evidence: [...input.evidence, ...added] };
}

function remapShortRowIds(
  raw: unknown,
  toRealRowId: ReadonlyMap<string, string>,
  realRowIds: ReadonlySet<string>,
): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const doc = raw as Record<string, unknown>;
  if (!Array.isArray(doc.results)) return raw;
  const remappedResults = doc.results.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
    const obj = entry as Record<string, unknown>;
    if (typeof obj.rowId !== "string" || obj.rowId.length === 0) return entry;
    const mapped = toRealRowId.get(obj.rowId);
    if (mapped !== undefined) return { ...obj, rowId: mapped };
    if (realRowIds.has(obj.rowId)) {
      let foreign = `foreign:${obj.rowId}`;
      while (realRowIds.has(foreign)) foreign = `foreign:${foreign}`;
      return { ...obj, rowId: foreign };
    }
    return entry;
  });
  return { ...doc, results: remappedResults };
}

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
        required: ["rowId", "disposition", "reason", "evidence"],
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

/** What the seat always resolves: the document (or null), the attributable status, any runner-supplemented HEAD slices, and each round's settled usage slice. */
export type RecheckSeatResult = {
  doc: RecheckDoc | null;
  status: RecheckStatus;
  headSlices?: EvidenceSlice[];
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
  worktreePath?: string;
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
  const supplemented =
    input.worktreePath === undefined
      ? input.input
      : supplementHeadEvidence(input.input, input.worktreePath);
  const headSlices = supplemented.evidence.slice(input.input.evidence.length);
  const ask = fitRecheckInput(supplemented, assignmentMaxBytes);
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
  const toRealRowId = new Map<string, string>();
  const realRowIds = new Set<string>();
  const promptTargets = ask.input.targets.map((target, index) => {
    const shortKey = `r${index + 1}`;
    toRealRowId.set(shortKey, target.rowId);
    realRowIds.add(target.rowId);
    return { ...target, rowId: shortKey };
  });
  const promptInput: RecheckInput = { ...ask.input, targets: promptTargets };
  const runOnce = async (roundMaxRuntimeMs: number): Promise<RecheckSeatResult> => {
    let gate: RecheckGateResult;
    let usage: SubagentUsageSource | undefined;
    try {
      const result = await runSeat({
        session: input.session,
        invocationKind: "task",
        assignment: recheckAssignment(promptInput),
        agent: RECHECK_AGENT_NAME,
        model: input.model,
        outputSchema: RECHECK_OUTPUT_SCHEMA,
        schemaMode: "strict",
        enableLsp: false,
        enableIrc: false,
        maxRuntimeMs: roundMaxRuntimeMs,
        signal: input.signal,
      });
      usage = result.result;
      gate = validateRecheckDoc(
        remapShortRowIds(recheckStructuredData(result.result), toRealRowId, realRowIds),
        ask.input,
      );
    } catch (error) {
      usage ??= settledChildResult(error);
      if (input.signal.aborted) {
        logRunnerEvent({ event: "recheck_seat_aborted", reason: "aborted" });
        return { doc: null, status: { schema: "mstar.recheck-status/v1", headSha, outcome: "skipped", reason: "aborted", rejected: 0, rejected_row_ids: [], rejected_unnamed: 0, error: null }, ...(usage === undefined ? {} : { usages: [usage] }) };
      }
      const settled = settledChildResult(error);
      const yielded = usableRecheckData(settled);
      if (yielded !== undefined) {
        gate = validateRecheckDoc(remapShortRowIds(yielded, toRealRowId, realRowIds), ask.input);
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
    if (gate.rejected.length > 0) {
      logRunnerEvent({
        event: "recheck_rows_rejected",
        headSha,
        rejected: gate.rejected.length,
        rejected_row_ids: gate.rejected
          .flatMap((row) => (row.rowId === null ? [] : [row.rowId]))
          .sort(),
        errors: gate.rejected.slice(0, 10).map((row) => ({
          index: row.index,
          rowId: row.rowId,
          error: redactedStatusError(row.error),
        })),
      });
    }
    return {
      doc: gate.doc,
      status: recheckRoundStatus(gate, ask.input.targets.length, headSha),
      ...(headSlices.length > 0 ? { headSlices } : {}),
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
