/** Review attempt budget: see docs/specs/architecture/review-budget.md. */

import { CHECK_TERMINALIZE_DEFAULT, getReviewAttemptCap, type DegradedReason } from "./dashboard/runtime-config-store";
import type { DashboardD1 } from "./dashboard/users";
import {
  MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH,
  MAX_CUSTOM_PROVIDER_COUNT,
  MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH,
} from "./dashboard/app-config-store";
import { MAX_CUSTOM_PROVIDER_MODEL_IDS } from "./contracts/provider-models";
import { MAX_RUNNER_INPUT_FILE_BYTES } from "./contracts/exec-bounds";
import { RUNNER_MAX_BUDGET_MS, type ReviewLevel } from "../packages/shared/src/runtime";
import type { LimitedBy } from "../packages/shared/src/budget-exhausted-wire";

/**
 * Cloudflare's non-stream Workflow step result limit and the explicit headroom
 * every step payload must leave for the platform's own wrapper. Shared here so
 * the Workflow (which bounds its handoffs) and the paid-result recovery (which
 * refuses a result that cannot cross that boundary) bound the SAME ceiling.
 */
export const STEP_RESULT_MAX_BYTES = 1_048_576;
export const STEP_RESULT_SAFETY_BYTES = 128 * 1024;

/**
 * The runner-input document's ceiling: the platform file cap. The document is
 * JSON streamed to a sandbox file by `Files.writeFile`.
 */
export const RUNNER_DOCUMENT_MAX_BYTES = MAX_RUNNER_INPUT_FILE_BYTES;

/** JSON room one model id needs beyond the id itself (quotes, separators, a label). */
const MODEL_ID_JSON_OVERHEAD_BYTES = 64;

const PROVIDER_ENTRY_OVERHEAD_BYTES = 512;

/** The document's own fixed members: worktree path, deadline, nonce, seats, recheck budget. */
export const RUNNER_DOCUMENT_FRAMING_RESERVE_BYTES = 4 * 1024;

export const CUSTOM_PROVIDER_MAX_BYTES =
  MAX_CUSTOM_PROVIDER_COUNT *
  (MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH +
    MAX_CUSTOM_PROVIDER_MODEL_IDS * (MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH + MODEL_ID_JSON_OVERHEAD_BYTES) +
    PROVIDER_ENTRY_OVERHEAD_BYTES);

export const PROVIDER_CONFIG_RESERVE_BYTES = CUSTOM_PROVIDER_MAX_BYTES + RUNNER_DOCUMENT_FRAMING_RESERVE_BYTES;

export const WORKFLOW_INPUT_MAX_BYTES = RUNNER_DOCUMENT_MAX_BYTES - PROVIDER_CONFIG_RESERVE_BYTES;

export function documentFitsTransport(artifactBytes: number, providerConfigBytes: number): boolean {
  return (
    artifactBytes + providerConfigBytes + RUNNER_DOCUMENT_FRAMING_RESERVE_BYTES <= RUNNER_DOCUMENT_MAX_BYTES
  );
}

/** This module's payload for the degraded-cap warn, relayed by the consumer's log channel. */
export type ReviewAttemptCapLogFields = {
  event: "review_attempt_cap_degraded";
  degraded_reason?: DegradedReason;
};

export type ReviewAttemptCapLog = {
  warn: (fields: ReviewAttemptCapLogFields, msg?: string) => void;
};

/**
 * The operator's end-to-end attempt cap, read ONCE when the attempt is created.
 * A degraded read THROWS after one structured warn; admission retries rather
 * than inventing a cap.
 */
export async function readReviewAttemptCapMs(db: DashboardD1, log: ReviewAttemptCapLog): Promise<number> {
  const cap = await getReviewAttemptCap(db);
  if (cap.degraded) {
    log.warn(
      { event: "review_attempt_cap_degraded", degraded_reason: cap.reason },
      "review attempt cap read degraded — admission retries instead of inventing a cap",
    );
    throw new Error("review attempt cap is not readable — the delivery must be retried, not capped");
  }
  return cap.capMs;
}

/** Per-call bound for the bounded reads issued AFTER the paid runner (ms):
 * local file reads, never a git-sized window. The token-usage read rides the
 * applied-model read's concurrent window, so the count stays the sequential
 * WINDOWS the tail can owe. */
export const POST_RUNNER_READ_TIMEOUT_MS = 30_000;
const POST_RUNNER_READ_COUNT = 3;
export const POST_RUNNER_READ_BUDGET_MS = POST_RUNNER_READ_COUNT * POST_RUNNER_READ_TIMEOUT_MS;
/** Whole inline-resolution budget (ms) across every entry of one message. */
export const INLINE_RESOLVE_BUDGET_MS = 12_000;
/**
 * Check begin-hook bound (spec: "the begin hook has ≤2 requests / 2 seconds
 * of consumer wait"). It rides the same round clock as the runner and is
 * billed in the reserve.
 */
export const CHECK_HOOK_TIMEOUT_MS = 2_000;
/**
 * gh/git per-call exec bound (ms): every sandbox exec carries an explicit
 * timeout so a hung gh/git call fails deterministically instead of silently
 * eating a container — and the admission guard bills each timed step at this
 * one conservative window even when a step's own bound is tighter.
 */
export const EXEC_TIMEOUT_GIT_MS = 120_000;
const GUARD_SLACK_MS = 120_000;

/**
 * The timed sandbox steps the admission guard bills, ONE conservative
 * `EXEC_TIMEOUT_GIT_MS` window each — the TTL's single source of truth.
 * Concurrent command groups bill ONE window (`recheck-reads`,
 * `applied-model-read`) and `full-diff` bills ONE complete stage including its
 * fallback. An uncounted window lets the row expire while a legal review is
 * still posting, so a new one must fail the consumer suite until it is added
 * here.
 */
export const GUARD_TIMED_SANDBOX_STEPS: readonly string[] = [
  "clone",
  "rev-parse",
  "compare-status",
  "full-diff",
  "increment-diff",
  "numstat",
  "pr-context-view",
  "pr-context-issue-1",
  "pr-context-issue-2",
  "pr-context-issue-3",
  "runner-input-write",
  "recheck-reads",
  "report-document-read",
  "applied-model-read",
];

/**
 * The Queue consumer's wall clock (ms), measured from the top of
 * `processMessage`. Cloudflare caps a Queue consumer invocation at 15 minutes;
 * this bounds the ADMISSION path — the guard TTL and the Check window — not
 * review execution.
 */
export const ROUND_BUDGET_MS = 900_000;

/**
 * Check execution window and attempt lease (ms): both share the SAME
 * platform cap as the round.
 */
export const CHECK_WINDOW_MS = ROUND_BUDGET_MS;

/**
 * Tail every round keeps after the paid seats (ms): mirrors the runner's
 * `PUBLICATION_TAIL_MS` so a finished seat still has room to publish its
 * report and comment before the exec window closes.
 */
export const PUBLICATION_TAIL_MS = 60_000;

/** Runner maximum for `level` — the naming SSOT consumers log against. */
export function runnerTimeoutMs(level: ReviewLevel): number {
  return RUNNER_MAX_BUDGET_MS[level];
}

/**
 * Admission row TTL (seconds) for `level`: the guard must outlive the whole
 * review. Pinned by the consumer suite, so a future step addition re-breaks.
 */
export function reviewGuardTtlSeconds(level: ReviewLevel): number {
  return Math.ceil(
    (RUNNER_MAX_BUDGET_MS[level] +
      GUARD_TIMED_SANDBOX_STEPS.length * EXEC_TIMEOUT_GIT_MS +
      INLINE_RESOLVE_BUDGET_MS +
      GUARD_SLACK_MS) /
      1000,
  );
}

const GUARD_RELEASE_MARGIN_S = 60;

/**
 * Admission row TTL (seconds) for ONE attempt: the level's own ceiling, or what
 * the attempt's frozen deadline still needs — whichever is longer.
 */
export function reviewGuardTtlForDeadline(deadlineMs: number, nowMs: number, level: ReviewLevel): number {
  const attemptTtl = Math.ceil(Math.max(0, deadlineMs - nowMs) / 1000) + GUARD_RELEASE_MARGIN_S;
  return Math.max(reviewGuardTtlSeconds(level), attemptTtl);
}

/** What every round still owes AFTER the paid runner (ms); see docs/specs/feature/review-lifecycle.md. */
export function postRunnerReserveMs(terminalizeMs: number): number {
  return (
    POST_RUNNER_READ_BUDGET_MS +
    INLINE_RESOLVE_BUDGET_MS +
    CHECK_HOOK_TIMEOUT_MS +
    GUARD_SLACK_MS +
    terminalizeMs
  );
}

/**
 * The full post-runner reserve ONE attempt owes after its runner deadline:
 * the Check's live terminalize budget, or the documented default.
 */
export function attemptPostRunnerReserveMs(checkBudgets: { terminalizeMs: number } | null): number {
  return postRunnerReserveMs(checkBudgets?.terminalizeMs ?? CHECK_TERMINALIZE_DEFAULT);
}

/** The single runner-budget derivation inputs; `deadlineMs` is the attempt's
 * FROZEN absolute deadline, never re-derived here. Pure — the caller supplies
 * every instant. */
export type ReviewBudgetInputs = {
  roundStartMs: number;
  deadlineMs: number;
  terminalizeMs: number;
  level: ReviewLevel;
};

/** The derived round clock and the windows other owners bill from it. */
export type ReviewBudget = {
  roundEndMs: number;
  reserveMs: number;
  runnerCutoffMs: number;
  preparationBudgetMs: number;
  tierMaxMs: number;
  guardTtlSeconds: number;
  checkWindowMs: number;
  checkLeaseMs: number;
};

/** A derived allocation — the only shape a paid exec may start from. */
export type RunnerBudgetAnchor = {
  kind: "allocated";
  requestedBudgetMs: number;
  effectiveBudgetMs: number;
  execDeadlineMs: number;
  limitedBy: LimitedBy;
};

/** A spent cutoff: the exhausted window, never a fabricated positive timeout. */
export type RunnerBudgetRefusal = {
  kind: "exhausted";
  remainingMs: number;
};

/**
 * A request above the tier maximum: refused inside the ONE derivation, never
 * silently clamped to the table.
 */
export type RunnerBudgetOversize = {
  kind: "oversized";
  requestedBudgetMs: number;
  tierMaxMs: number;
};

/**
 * A malformed explicit request: non-finite or non-positive, refused at the
 * shared entry BEFORE the tier bound and the cutoff math — a `NaN` request
 * must never ride the comparisons into an `allocated` with a `NaN` deadline.
 */
export type RunnerBudgetInvalid = {
  kind: "invalid";
  requestedBudgetMs: number;
};

export type RunnerBudgetOutcome = RunnerBudgetAnchor | RunnerBudgetRefusal | RunnerBudgetOversize | RunnerBudgetInvalid;

/**
 * The size facts of the SELECTED numstat (full or incremental, read once for
 * the seat partition and passed through unchanged): `changedLines` is the
 * textual adds+deletions sum; `workUnits` counts one unit per changed line,
 * minimum one per file. `null` is a known-unknown size, never a zero.
 */
export type ReviewDiffSize = {
  changedLines: number;
  workUnits: number;
};

/**
 * Parse the selected numstat stdout into `ReviewDiffSize` in ONE pass — both
 * scalars accumulate together. `git apply --numstat` emits one
 * `<add>\t<del>\t<path>` row per file, newline-terminated; a binary file
 * prints `-\t-\t<path>`. `null` is a KNOWN-UNKNOWN size — never a fabricated
 * count and never a zero — when the stdout is absent or truncated, empty while
 * `provenEmpty` is false, a row is malformed (field count, empty path, count
 * neither `-`/`-` nor digits), or a count/total is not a safe integer.
 */
export function parseNumstatSize(
  stdout: string | undefined,
  provenEmpty: boolean,
): ReviewDiffSize | null {
  if (stdout === undefined) return null;
  const rows = stdout.split("\n");
  if (rows[rows.length - 1] === "") rows.pop();
  if (rows.length === 0) {
    return provenEmpty ? { changedLines: 0, workUnits: 0 } : null;
  }
  if (!stdout.endsWith("\n")) return null;
  let changedLines = 0;
  let workUnits = 0;
  for (const row of rows) {
    const fields = row.split("\t");
    const [adds = "", dels = "", path = ""] = fields;
    if (fields.length !== 3 || path.trim() === "") return null;
    if (adds === "-" && dels === "-") {
      workUnits += 1;
      if (!Number.isSafeInteger(workUnits)) return null;
      continue;
    }
    if (!/^\d+$/.test(adds) || !/^\d+$/.test(dels)) return null;
    const added = Number(adds);
    const deleted = Number(dels);
    if (!Number.isSafeInteger(added) || !Number.isSafeInteger(deleted)) {
      return null;
    }
    changedLines += added + deleted;
    workUnits += Math.max(1, added + deleted);
    if (!Number.isSafeInteger(changedLines) || !Number.isSafeInteger(workUnits)) {
      return null;
    }
  }
  return { changedLines, workUnits };
}

/**
 * A computed request: the tier ceiling at every size, carrying the measured
 * `workUnits`; its `requestedBudgetMs` feeds `anchorRunnerBudget`, where the
 * ONE tier clamp lives.
 */
export type RunnerBudgetRequest = {
  kind: "requested";
  requestedBudgetMs: number;
  workUnits: number | null;
};

/** The size-aware request, or the reused `invalid` refusal on malformed size input. */
export type RunnerBudgetRequestOutcome = RunnerBudgetRequest | RunnerBudgetInvalid;


/** Derive the round's budget; the output names every window consumers bill from the same clock. */
export function deriveReviewBudget(inputs: ReviewBudgetInputs): ReviewBudget {
  const reserveMs = postRunnerReserveMs(inputs.terminalizeMs);
  const roundEndMs = inputs.deadlineMs;
  const runnerCutoffMs = roundEndMs - reserveMs;
  return {
    roundEndMs,
    reserveMs,
    runnerCutoffMs,
    preparationBudgetMs: runnerCutoffMs - inputs.roundStartMs,
    tierMaxMs: RUNNER_MAX_BUDGET_MS[inputs.level],
    guardTtlSeconds: reviewGuardTtlSeconds(inputs.level),
    checkWindowMs: CHECK_WINDOW_MS,
    checkLeaseMs: CHECK_WINDOW_MS,
  };
}

/**
 * Convert the selected numstat's size into the runner's requested budget: the
 * tier ceiling at EVERY size, carrying `workUnits` for the round's log fields
 * (`runner_work_units`); `null` size requests the same ceiling. Malformed size
 * input is refused as `invalid` — invalid data is not treated as empty.
 */
export function requestRunnerBudget(
  level: ReviewLevel,
  size: ReviewDiffSize | null,
): RunnerBudgetRequestOutcome {
  const tierMaxMs = RUNNER_MAX_BUDGET_MS[level];
  if (size === null) {
    return { kind: "requested", requestedBudgetMs: tierMaxMs, workUnits: null };
  }
  const { changedLines, workUnits } = size;
  const malformed =
    !Number.isSafeInteger(changedLines) ||
    changedLines < 0 ||
    !Number.isSafeInteger(workUnits) ||
    workUnits < changedLines;
  if (malformed) {
    return { kind: "invalid", requestedBudgetMs: Number.NaN };
  }
  return { kind: "requested", requestedBudgetMs: tierMaxMs, workUnits };
}

/**
 * Anchor the budget to `anchorMs`: the request defaults to `tierMaxMs`, and
 * the single `min()` against the remaining cutoff lives HERE and nowhere else.
 * Three typed refusals: `invalid` non-finite/non-positive `requestMs` before
 * comparisons, `oversized` above `tierMaxMs`, and `exhausted` nonpositive
 * remainder.
 */
export function anchorRunnerBudget(
  budget: ReviewBudget,
  anchorMs: number,
  requestMs?: number,
): RunnerBudgetOutcome {
  if (requestMs !== undefined && (!Number.isFinite(requestMs) || requestMs <= 0)) {
    return { kind: "invalid", requestedBudgetMs: requestMs };
  }
  const requestedBudgetMs = requestMs ?? budget.tierMaxMs;
  if (requestedBudgetMs > budget.tierMaxMs) {
    return { kind: "oversized", requestedBudgetMs, tierMaxMs: budget.tierMaxMs };
  }
  const effectiveBudgetMs = Math.min(requestedBudgetMs, budget.runnerCutoffMs - anchorMs);
  if (effectiveBudgetMs <= 0) {
    return { kind: "exhausted", remainingMs: budget.runnerCutoffMs - anchorMs };
  }
  return {
    kind: "allocated",
    requestedBudgetMs,
    effectiveBudgetMs,
    execDeadlineMs: anchorMs + effectiveBudgetMs,
    limitedBy: effectiveBudgetMs < requestedBudgetMs ? "derived-cap" : "tier-ceiling",
  };
}
