/** Review attempt budget: see docs/specs/architecture/review-budget.md. */

import {
  CHECK_TERMINALIZE_DEFAULT,
  RuntimeConfigError,
  UnknownWorkspaceError,
  getReviewAttemptCap,
  type DegradedReason,
} from "./dashboard/runtime-config-store";
import type { DashboardD1 } from "./dashboard/users";
import {
  MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH,
  MAX_CUSTOM_PROVIDER_COUNT,
  MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH,
  MAX_KEYS_PER_PROVIDER,
  MAX_PROVIDER_KEY_LENGTH,
} from "./dashboard/app-config-store";
import { MAX_CUSTOM_PROVIDER_MODEL_IDS } from "./contracts/provider-models";
import { MAX_EXEC_STDIN_BYTES } from "./contracts/exec-bounds";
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
 * Stdin bytes reserved for credential material sharing the exec transport with
 * the runner-input document: two provider blobs at the EXISTING per-provider
 * bounds (`MAX_KEYS_PER_PROVIDER` keys of `MAX_PROVIDER_KEY_LENGTH` each).
 */
export const ARTIFACT_STDIN_RESERVE_BYTES = 2 * MAX_KEYS_PER_PROVIDER * MAX_PROVIDER_KEY_LENGTH;

/**
 * The document WRITTEN to the sandbox stdin: the runner input, base64-encoded.
 * Its raw JSON ceiling is `floor((MAX_EXEC_STDIN_BYTES - reserve) / 4) * 3` —
 * 1,523,712 bytes, with base64 at exactly `MAX_EXEC_STDIN_BYTES - reserve`.
 */
export const RUNNER_DOCUMENT_MAX_BYTES =
  Math.floor((MAX_EXEC_STDIN_BYTES - ARTIFACT_STDIN_RESERVE_BYTES) / 4) * 3;

/** JSON room one model id needs beyond the id itself (quotes, separators, a label). */
const MODEL_ID_JSON_OVERHEAD_BYTES = 64;

/** JSON room one provider entry needs beyond its base URL and model ids. */
const PROVIDER_ENTRY_OVERHEAD_BYTES = 512;

/** The document's own fixed members: worktree path, deadline, nonce, seats, recheck budget. */
export const RUNNER_DOCUMENT_FRAMING_RESERVE_BYTES = 4 * 1024;

/**
 * Custom provider declarations at EVERY supported bound (`MAX_CUSTOM_PROVIDER_COUNT`
 * providers, each a base URL and up to `MAX_CUSTOM_PROVIDER_MODEL_IDS` ids of
 * `MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH` characters) plus their JSON shape.
 */
export const CUSTOM_PROVIDER_MAX_BYTES =
  MAX_CUSTOM_PROVIDER_COUNT *
  (MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH +
    MAX_CUSTOM_PROVIDER_MODEL_IDS * (MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH + MODEL_ID_JSON_OVERHEAD_BYTES) +
    PROVIDER_ENTRY_OVERHEAD_BYTES);

/**
 * Provider configuration the runner document carries OUTSIDE the artifact:
 * custom declarations at every supported bound plus the document framing. Model
 * overrides have no fixed bound, so the ADMISSION also measures the assembled
 * configuration exactly (`documentFitsTransport`) before anything is charged.
 */
export const PROVIDER_CONFIG_RESERVE_BYTES = CUSTOM_PROVIDER_MAX_BYTES + RUNNER_DOCUMENT_FRAMING_RESERVE_BYTES;

/**
 * The largest review ARTIFACT, i.e. the admission ceiling: the document ceiling
 * less the provider-configuration reserve — 1,302,528 bytes. Derived from the
 * exec stdin transport, NOT from the Workflow step result: a step hands over an
 * artifact REFERENCE, so `STEP_RESULT_MAX_BYTES` stays a separate step invariant
 * far above any reference. It is also the absent-row fallback of the workspace
 * adoption-input setting — one ceiling, never a parallel runtime copy.
 */
export const WORKFLOW_INPUT_MAX_BYTES = RUNNER_DOCUMENT_MAX_BYTES - PROVIDER_CONFIG_RESERVE_BYTES;

/**
 * Whether an admitted artifact plus the provider configuration the document will
 * carry fit the transport ceiling. Measured BEFORE charging, so a document that
 * cannot be written is refused as oversize input instead of failing after the
 * charge.
 */
export function documentFitsTransport(artifactBytes: number, providerConfigBytes: number): boolean {
  return (
    artifactBytes + providerConfigBytes + RUNNER_DOCUMENT_FRAMING_RESERVE_BYTES <= RUNNER_DOCUMENT_MAX_BYTES
  );
}

/** The smallest adoption-input bound a workspace may store: one byte. */
export const WORKSPACE_ADOPTION_INPUT_MIN_BYTES = 1;

/** The effective adoption-input bound plus whether the read could be trusted. */
export type WorkspaceAdoptionInputBound = {
  maxBytes: number;
  min: number;
  max: number;
  degraded: boolean;
  reason?: DegradedReason;
};

/**
 * The platform ceiling an absent or unreadable choice resolves to. A read that
 * could not be trusted still answers the SAME ceiling: it must never invent a
 * stricter bound the workspace never chose.
 */
function ceilingBound(reason?: DegradedReason): WorkspaceAdoptionInputBound {
  return {
    maxBytes: WORKFLOW_INPUT_MAX_BYTES,
    min: WORKSPACE_ADOPTION_INPUT_MIN_BYTES,
    max: WORKFLOW_INPUT_MAX_BYTES,
    degraded: reason !== undefined,
    ...(reason === undefined ? {} : { reason }),
  };
}

/**
 * The workspace's adoption-input bound — the tenant face's read. NULL (the
 * absent choice) is the platform ceiling with no degraded flag; a stored value
 * outside 1..ceiling, a missing or retired workspace, a row without the column,
 * or a failed read answers that same ceiling with `degraded: true` and never
 * throws — collection must still run.
 */
export async function getWorkspaceAdoptionInputMaxBytes(
  db: DashboardD1,
  workspaceId: string,
): Promise<WorkspaceAdoptionInputBound> {
  let row: { value?: unknown } | null;
  try {
    row = await db
      .prepare(
        "SELECT adoption_input_max_bytes AS value FROM workspaces WHERE id = ? AND deleted_at IS NULL",
      )
      .bind(workspaceId)
      .first<{ value?: unknown }>();
  } catch {
    return ceilingBound("read-failed");
  }
  if (row === null) return ceilingBound("malformed");
  if (row.value === undefined) return ceilingBound("malformed");
  if (row.value === null) return ceilingBound();
  if (
    typeof row.value === "number" &&
    Number.isInteger(row.value) &&
    row.value >= WORKSPACE_ADOPTION_INPUT_MIN_BYTES &&
    row.value <= WORKFLOW_INPUT_MAX_BYTES
  ) {
    return {
      maxBytes: row.value,
      min: WORKSPACE_ADOPTION_INPUT_MIN_BYTES,
      max: WORKFLOW_INPUT_MAX_BYTES,
      degraded: false,
    };
  }
  return ceilingBound("untrusted");
}

/**
 * The audit ledger's trust rule for a stored bound: a canonical in-range
 * integer is that value, anything else is NULL. Same rule as the concurrency
 * ledger, so a corrupt row cannot enter the audit as a number nobody chose.
 */
const storedAdoptionBoundSql = (value: string) => `CASE
      WHEN ${value} NOT GLOB '*[^0-9]*'
       AND CAST(${value} AS INTEGER) BETWEEN ${WORKSPACE_ADOPTION_INPUT_MIN_BYTES} AND ${WORKFLOW_INPUT_MAX_BYTES}
      THEN CAST(${value} AS INTEGER) ELSE NULL END`;

const WORKSPACE_ADOPTION_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  SELECT ?1, ?2, 'workspace.adoption_input_max_bytes.set', 'workspace', ?3,
         json_object('before', (SELECT ${storedAdoptionBoundSql("adoption_input_max_bytes")}
                                  FROM workspaces WHERE id = ?3),
                     'after', ?4),
         ?5
   WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?3 AND deleted_at IS NULL)`;

const WORKSPACE_ADOPTION_UPDATE_SQL = `
  UPDATE workspaces SET adoption_input_max_bytes = ?2
   WHERE id = ?1 AND deleted_at IS NULL`;

/**
 * Set the workspace's adoption-input bound. An integer outside 1..ceiling is
 * `invalid_value` with no row and no audit entry; an accepted value is audited
 * with the actor and stored in ONE batch, and an unknown or retired workspace
 * is `unknown_workspace`.
 */
export async function setWorkspaceAdoptionInputMaxBytes(
  db: DashboardD1,
  workspaceId: string,
  value: number,
  actor: string,
): Promise<number> {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < WORKSPACE_ADOPTION_INPUT_MIN_BYTES ||
    value > WORKFLOW_INPUT_MAX_BYTES
  ) {
    throw new RuntimeConfigError(
      "invalid_value",
      `adoption input bound must be an integer in ${WORKSPACE_ADOPTION_INPUT_MIN_BYTES}..${WORKFLOW_INPUT_MAX_BYTES}`,
    );
  }
  const now = new Date().toISOString();
  const [, update] = await db.batch([
    db.prepare(WORKSPACE_ADOPTION_AUDIT_SQL).bind(crypto.randomUUID(), actor, workspaceId, value, now),
    db.prepare(WORKSPACE_ADOPTION_UPDATE_SQL).bind(workspaceId, value),
  ]);
  if (update?.meta.changes === 1) return value;
  throw new UnknownWorkspaceError(workspaceId);
}

/**
 * The one warn a degraded cap read owes. Its fields are this module's payload,
 * so the consumer's log channel relays them without this module importing the
 * pipeline's field type.
 */
export type ReviewAttemptCapLogFields = {
  event: "review_attempt_cap_degraded";
  degraded_reason?: DegradedReason;
};

export type ReviewAttemptCapLog = {
  warn: (fields: ReviewAttemptCapLogFields, msg?: string) => void;
};

/**
 * The operator's end-to-end attempt cap, read ONCE when the attempt is created.
 * An absent row answers the documented default; a present-but-untrusted row or
 * a read failure THROWS after one structured warn, because admission must stay
 * retryable rather than invent a cap — an invented number would silently
 * shorten or extend every review that delivery owns.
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
 * the recheck document, the recheck status, the report document and the
 * applied-model document — local file reads, never a git-sized window. The
 * token-usage read rides the applied-model read's concurrent window, so the
 * count stays the sequential WINDOWS the tail can owe. */
export const POST_RUNNER_READ_TIMEOUT_MS = 30_000;
const POST_RUNNER_READ_COUNT = 3;
/** Worst case the post-runner tail owes those reads (ms). 90_000 at the current count. */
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
 * A maximal round requires this many billed windows, and windows that run
 * under a tighter per-command bound still bill at 120s here — a deliberate
 * over-count, so the TTL stays conservative: the four PR-context reads run
 * under `PR_CONTEXT_EXEC_TIMEOUT_MS`, the post-runner reads under
 * `POST_RUNNER_READ_TIMEOUT_MS`. Concurrent command groups bill ONE window:
 * the recheck document+status pair shares `recheck-reads`, and the
 * token-usage read rides `applied-model-read` the same way. `full-diff`
 * bills ONE complete diff stage: the `gh pr diff` exec and the oversized
 * fallback draw their timeouts from the SAME deadline window, so the stage
 * spends at most one 120s window however it splits between the refused
 * capture and the fallback — the fallback adds no window and the
 * TTL/backoff pins stay put. An uncounted window lets the row expire while
 * a legal review is still posting, so a new one must fail the consumer
 * suite until it is added here.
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
 * `processMessage`. Cloudflare caps a Queue consumer invocation at 15 minutes
 * (knowledge: best-practices/cf-queue-consumer-wall-clock). Execution runs on
 * the Workflow route against the attempt's frozen deadline; this constant
 * bounds the ADMISSION path — the guard TTL and the Check window — and is a
 * platform invariant, not a tuning knob and no longer the review ceiling.
 */
export const ROUND_BUDGET_MS = 900_000;

/**
 * Check execution window and attempt lease (ms): both share the SAME
 * platform cap as the round, so claim, adoption and recovery fencing cover
 * `execDeadline + reserve` measured from their actual origins. Derivation
 * outputs carry these as `checkWindowMs` / `checkLeaseMs`.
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
 * review, so it bills every timed sandbox step, the tier maximum, the inline
 * resolution tail and the untimed slack — 2292s quick, 2412s default, 2458s
 * deep. Pinned by the consumer suite, so a future step addition re-breaks.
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
 * the attempt's frozen deadline still needs — whichever is longer. The operator
 * cap may exceed the level's ceiling-derived TTL, so the row that serialises
 * the PR is widened to the attempt's actual hard stop instead of drifting
 * below it.
 */
export function reviewGuardTtlForDeadline(deadlineMs: number, nowMs: number, level: ReviewLevel): number {
  const attemptTtl = Math.ceil(Math.max(0, deadlineMs - nowMs) / 1000) + GUARD_RELEASE_MARGIN_S;
  return Math.max(reviewGuardTtlSeconds(level), attemptTtl);
}

/** What every round still owes AFTER the paid runner (ms); see the header table. */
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
 * the Check's live terminalize budget, or the documented default. The review
 * step's timeout derives from this, so the window that kills a step is never
 * narrower than the work still inside it.
 */
export function attemptPostRunnerReserveMs(checkBudgets: { terminalizeMs: number } | null): number {
  return postRunnerReserveMs(checkBudgets?.terminalizeMs ?? CHECK_TERMINALIZE_DEFAULT);
}

/**
 * The single runner-budget derivation for one attempt. `deadlineMs` is the
 * attempt's FROZEN absolute deadline (queue send stamp + the operator cap,
 * read once at admission and stored on the attempt — never re-derived here);
 * `roundStartMs` is the instant this preparation entry began, so the windows
 * other owners bill can still say what is left of it; `terminalizeMs` is the
 * live Check terminalize budget; `level` selects the tier maximum. Pure — the
 * caller supplies every instant.
 */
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
 * silently clamped to the table. The `requestedMs <= tierMaxMs` half of the
 * invariant holds because no allocation can carry a request the tier never
 * granted.
 */
export type RunnerBudgetOversize = {
  kind: "oversized";
  requestedBudgetMs: number;
  tierMaxMs: number;
};

/**
 * A malformed explicit request: non-finite or non-positive. Refused at the
 * shared entry BEFORE the tier bound and the cutoff math — a `NaN` request
 * must never ride the comparisons into an `allocated` with a `NaN` deadline,
 * and an explicit `0`/`negative` is `invalid`, not the `exhausted` a live
 * window would report.
 */
export type RunnerBudgetInvalid = {
  kind: "invalid";
  requestedBudgetMs: number;
};

export type RunnerBudgetOutcome = RunnerBudgetAnchor | RunnerBudgetRefusal | RunnerBudgetOversize | RunnerBudgetInvalid;

/**
 * The size facts of the SELECTED numstat (full or incremental — the consumer
 * reads it once for the seat partition and passes it through unchanged),
 * computed in the parser's single pass: `changedLines` is the textual
 * adds+deletions sum the attempt reports verbatim; `workUnits` is the
 * per-file-minimum unit count the request sizes from — one unit per
 * changed line, minimum one per file, so a binary `-/-` or zero-text row
 * still pays its unit. `null` is a known-unknown size, never a zero.
 */
export type ReviewDiffSize = {
  changedLines: number;
  workUnits: number;
};

/**
 * Parse the selected numstat stdout into `ReviewDiffSize`. `git apply
 * --numstat` emits one `<add>\t<del>\t<path>` row per file, every row
 * newline-terminated; a binary file prints `-\t-\t<path>`. `changedLines`
 * is the textual adds+deletions sum; `workUnits` sums one unit per changed
 * line, minimum one per file (a binary or `0\t0` row contributes 0 textual
 * lines and still pays its unit). Both scalars accumulate in this ONE
 * pass — there is no per-file array and no second traversal.
 *
 * `null` is a KNOWN-UNKNOWN size — never a fabricated count and never a
 * zero — returned when:
 *  - the stdout never arrived (`undefined`);
 *  - the stdout is empty while `provenEmpty` is false (empty-but-not-proven:
 *    an unproven empty read cannot be told apart from a lost or truncated
 *    one; only `provenEmpty`, the same round's diff-file evidence, settles
 *    that the diff itself is empty);
 *  - a non-empty stdout is not newline-terminated (the stream cut mid-row
 *    — a truncated tail row must not silently size the diff);
 *  - any row is malformed: other than the three expected fields, a path
 *    field absent or empty after trimming, or a count that is neither
 *    `-\t-` (binary) nor a non-empty digits-only non-negative integer;
 *  - any count or running total cannot be represented exactly as a safe
 *    integer — a value `Number()` rounds or a sum that overflows
 *    `Number.MAX_SAFE_INTEGER` is unknown size, never a corrupted count
 *    that would size the diff small.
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
 * `workUnits` for the round's log fields. The caller feeds `requestedBudgetMs`
 * into `anchorRunnerBudget` as `requestMs` — the ONE tier clamp still lives
 * there.
 */
export type RunnerBudgetRequest = {
  kind: "requested";
  requestedBudgetMs: number;
  workUnits: number | null;
};

/** The size-aware request, or the reused `invalid` refusal on malformed size input. */
export type RunnerBudgetRequestOutcome = RunnerBudgetRequest | RunnerBudgetInvalid;


/**
 * Derive the round's budget. The output names every window a consumer bills
 * from the same clock: the reserve, the absolute pre-runner cutoff, the
 * preparation budget, the tier maximum, the admission guard TTL, and the
 * Check window/lease that must cover `execDeadline + reserve`.
 */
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
 * Convert the selected numstat's size into the runner's requested budget.
 * The request is the tier ceiling at EVERY size: a review delivers what it
 * finds, so the budget bounds the render cycle, never the allocation — a
 * 44-line diff and a 5,000-unit diff receive the same window, and setup time
 * never competes with the seats' thinking time. `workUnits` survives on the
 * request for the round's log fields (`runner_work_units`); it no longer
 * shrinks the window. `null` (numstat absent or unavailable) is the same
 * ceiling with no measurement: an unmeasurable diff is never short-changed.
 *
 * Malformed size input — a non-integer or negative count, or a `changedLines`
 * that disagrees with the file lines — is refused with the existing
 * `invalid` vocabulary: invalid data is not treated as empty, and a
 * corrupted size must not launder into a request the review would trust.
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
 * Anchor the derived budget to the instant runner input is about to be
 * written (`anchorMs`). The request is the tier maximum — derivation policy;
 * a size-based allocation is a later caller's smaller `requestMs`. The single
 * `min()` lives HERE and nowhere else: neither the input write nor the exec
 * applies its own tier clamp or restarts the clock — both spend the same
 * `execDeadlineMs` passed on the wire. Three typed refusals: an explicit
 * `requestMs` that is non-finite or non-positive is `invalid` (rejected at
 * the entry, before any comparison can launder it into a deadline), a
 * request above `tierMaxMs` is `oversized` (the bound cannot be bypassed by
 * asking), and a nonpositive remainder is `exhausted`, so no paid exec ever
 * starts past the cutoff.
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
