import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
  type WorkflowStepContext,
} from "cloudflare:workers";
import type { ReviewJobPayload } from "../contracts/review-job";
import {
  createProcessDeps,
  ensureRunnerConfig,
  hydrateAttemptHost,
} from "../pipeline/consumer";
import {
  boundedBestEffort,
  cleanupAttempt,
  collectAttempt,
  launchReviewAttempt,
  prepareAttempt,
  publishAttempt,
  settleReviewAttempt,
  readDurablePaid,
  settleAttemptFailureResult,
  inputRefusalPhaseFailure,
  loadAdmittedArtifact,
  reviewExecutionSummaryOf,
  runnerSummaryOf,
  type ArtifactRef,
  type ReviewExecutionSummary,
  decodeWorkflowInput,
  phaseFailureRecord,
  failureCodeOf,
  errorClassOf,
  safeStringify,
  PhaseTransientError,
  transientFactsOf,
  settleSkippedRow,
  payloadIdentityFields,
  teardownEvidenceOf,
  type AttemptRef,
  type CleanupInput,
  type AttemptPhase,
  type CollectStep,
  type PhaseFailure,
  type PhaseFailureStep,
  type PreparedAttempt,
  type PrepareStep,
  type ProcessDeps,
  type PublishResult,
  type ReviewOutcome,
  type RunnerLaunch,
  type TransientFacts,
  type PublishDischarge,
  type SettlementFence,
  settlementFenceOf,
  diagnosticSanitizer,
  sealedSecretValues,
} from "../pipeline/review-attempt-execution";
import { ConfigUnresolvedError } from "../pipeline/review-attempt";
import type { LlmProxyPolicy } from "../../packages/shared/src/llm-proxy-policy";
import { redactExactSecrets, redactSecrets } from "../pipeline/redact";
import { RESULT_READ_NONCE_PLACEHOLDER } from "../pipeline/gitops";
import { coordinatorOf, type PreemptionState, type RunnerSettledEvent } from "../pipeline/pr-coordinator";
import { RUNNER_SETTLED_EVENT, type SandboxStopReason, type SandboxTeardownObservation } from "../pipeline/sandbox";
import { FAILURE_SUMMARIES } from "../contracts/failure-codes";
import {
  acquireAttemptEventClock,
  drainSandboxDiagnostics,
  nextAttemptEventMs,
  readAttemptEventClock,
  releaseAttemptEventClock,
} from "../pipeline/sandbox-observer";
import { appendAttemptEvents, appendSettlementFinished } from "../store/attempt-log-store";
import type { AttemptEventInput } from "../contracts/log-event";
import {
  attemptPostRunnerReserveMs,
  EXEC_TIMEOUT_GIT_MS,
  STEP_RESULT_MAX_BYTES,
  STEP_RESULT_SAFETY_BYTES,
} from "../review-budget";
import {
  acquireAdoptionFence,
  containerLossRetryIntentOf,
  readInputAdmission,
  readInputRefusal,
  beginAttemptSettlement,
  deliveryKeyOf,
  releaseAdoptionFence,
  reserveAttemptHandoff,
  markSuccessorDelivered,
  readAttemptHandoff,
  recordSuccessorIntent,
  successorIntentOf,
} from "../store/review-route-store";
import { assertStoredReviewInputPresent, readWorkflowInput } from "../store/review-input-store";
import type { Env } from "../worker/env";
import type { PipelineEnv } from "../pipeline/review-attempt-execution";

/** The Worker env a Workflow instance sees (the platform binding intersection). */
export type ReviewWorkflowEnv = Env & PipelineEnv;

/**
 * What the `prepare` step hands over: a REFERENCE to the artifact D1 holds, never
 * the input itself. The step-result bound stays far above it, so a legitimate
 * large review input no longer competes with the platform's step-result limit.
 */
export type WorkflowPrepareStep =
  | Extract<PrepareStep, { kind: "settled" }>
  | Extract<PrepareStep, { kind: "failed" }>
  | {
      kind: "prepared";
      artifact: ArtifactRef;
      llmProxy?: { enabled: boolean; policy: LlmProxyPolicy };
    };

/** How the workflow re-admits a head that displaced the frozen identity. */
export type SuccessorQueue = (payload: ReviewJobPayload) => Promise<void>;

type CoordinatorRpc = {
  runnerLaunched(args: {
    attemptId: string;
    generation: number;
    headSha: string;
    startedAtMs: number;
    payload: ReviewJobPayload;
    usageWorkspaceId: string;
  }): Promise<void>;
  isCurrent(args: { attemptId: string; generation: number }): Promise<boolean>;
  preemptionState?(args: { attemptId: string; generation: number }): Promise<PreemptionState | null>;
  attemptFinished(args: { attemptId: string; generation: number }): Promise<void>;
};

/**
 * A phase's classified terminal failure, raised INSIDE the Workflow (never
 * inside a `step.do` callback) so the existing try/catch/finally shape keeps
 * running while the facts themselves crossed the step boundary as data.
 */
export class PhaseFailed extends Error {
  constructor(readonly failure: PhaseFailure) {
    super(failure.message);
    this.name = "PhaseFailed";
  }
}

export type WaitedRunner = RunnerSettledEvent | { outcome: "timeout" };

function preemptedFailure(
  ref: AttemptRef,
  summary: ReviewExecutionSummary,
  waited: Extract<RunnerSettledEvent, { outcome: "preempted" }>,
): PhaseFailure {
  const code = waited.reason === "generation" ? "review.superseded.preempted" : "review.runner.unresponsive";
  return {
    class: "failure",
    phase: "review",
    stage: "pipeline",
    headSha: summary.headSha,
    runnerReturned: true,
    message: FAILURE_SUMMARIES[code],
    cause: code,
    sendAttemptPublicationId: null,
    code,
    supersededByHeadSha: waited.supersededBy?.headSha ?? null,
  };
}

/**
 * The sandbox drain can announce an exit-143 runner before the Coordinator's
 * preempted event wakes the Workflow. Re-read the Coordinator's persisted
 * preemption state before settling the runner failure so the preempted
 * classification and its newer head do not depend on wake ordering.
 */
async function preemptedAfterSettle(
  deps: ProcessDeps,
  coordKey: { installation_id: number; owner: string; repo: string; pr_number: number },
  ref: AttemptRef,
  summary: ReviewExecutionSummary,
): Promise<PhaseFailure | null> {
  const generation = ref.payload.generation;
  if (generation === undefined) return null;
  const coordinator = coordinatorOf(deps.env, coordKey) as CoordinatorRpc | null;
  if (coordinator?.preemptionState === undefined) return null;
  try {
    const state = await coordinator.preemptionState({ attemptId: ref.attemptId, generation });
    if (state === null) return null;
    return preemptedFailure(ref, summary, {
      outcome: "preempted",
      reason: state.reason,
      supersededBy: state.supersededBy,
    });
  } catch (err) {
    deps.log.warn(
      {
        ...payloadIdentityFields(ref.payload),
        attempt_id: ref.attemptId,
        error_cause: err instanceof Error ? err.message : String(err),
      },
      "coordinator preemption read failed — using the runner failure",
    );
    return null;
  }
}

/** Aggregate diagnostic bytes one step result may carry. */
const DIAGNOSTIC_TOTAL_MAX_BYTES = 256 * 1024;
/** Best-effort prepare-path write budget when the handoff leaves the step result. */
const PREPARE_DIAGNOSTIC_BUDGET_MS = 2_000;

/** The sealed set is a diagnostic aid: a slow read is withheld, never awaited. */
const SECRETS_READ_BUDGET_MS = 500;

/** Bounded adoption passes: the settle-failure step's own retry limit is one less. */
const SETTLEMENT_ADOPTION_PASSES = 2;

/** Recorded diagnostics + an explicit statement of what was dropped to fit. */
type DiagnosticHandoff = {
  diagnostics: AttemptEventInput[][];
  dropped_batches: number;
  dropped_events: number;
  dropped_bytes: number;
};

/** A thrown phase failure, serializable so a replay re-raises the same record. */
type RecordedThrown = {
  failure: PhaseFailure | null;
  transient: TransientFacts | undefined;
  error: {
    name: string;
    message: string;
    cause?: string;
    /** Process evidence the throw site observed; survives the rebuild. */
    observation?: SandboxTeardownObservation;
    stopReason?: SandboxStopReason;
  };
};

/**
 * What the paid callback can still state about itself: the last application
 * operation it ran and whether a durable paid result exists. It is written
 * BEFORE the result returns, so a platform failure of the COMPLETED step is
 * attributed instead of silent.
 */
type BoundaryFacts = {
  lastOperation: string;
  persisted: "persisted" | "unknown";
  persistedAtMs: number | null;
  checkpointed: boolean;
};

/** One phase step's recorded result: a normal outcome or a thrown failure. */
type PhaseStepResult<Outcome> =
  | { status: "ok"; outcome: Outcome; diagnostics: DiagnosticHandoff; recorded: null }
  | { status: "thrown"; outcome: null; diagnostics: DiagnosticHandoff; recorded: RecordedThrown };

class RecordedFailureError extends Error {
  constructor(readonly record: RecordedThrown) {
    super(record.error.message);
    this.name = record.error.name;
  }
}

const handoffEncoder = new TextEncoder();
const handoffDecoder = new TextDecoder();

/** Conservative per-field cap so the terminal thrown wrapper always fits. */
const RECORDED_TEXT_MAX_BYTES = 16 * 1024;
const RECORDED_TRUNCATION_MARKER = "…[truncated]";

/**
 * Truncate one variable-length recorded string to its byte budget, keeping a
 * valid UTF-8 prefix and an explicit marker. A multi-MiB upstream error message
 * therefore cannot make the terminal thrown wrapper cross the step-result
 * bound, while classification fields (`class`, `code`, `phase`, `stage`,
 * `headSha`, flags) are never touched.
 */
function boundRecordedText(text: string): string {
  const bytes = handoffEncoder.encode(text);
  if (bytes.byteLength <= RECORDED_TEXT_MAX_BYTES) return text;
  const budget =
    RECORDED_TEXT_MAX_BYTES - handoffEncoder.encode(RECORDED_TRUNCATION_MARKER).byteLength;
  if (budget <= 0) return RECORDED_TRUNCATION_MARKER;
  const prefix = handoffDecoder.decode(bytes.subarray(0, budget)).replace(/\uFFFD+$/, "");
  return `${prefix}${RECORDED_TRUNCATION_MARKER}`;
}

function serializedBytes(value: unknown): number {
  return handoffEncoder.encode(JSON.stringify(value) ?? "").byteLength;
}

function emptyHandoff(): DiagnosticHandoff {
  return { diagnostics: [], dropped_batches: 0, dropped_events: 0, dropped_bytes: 0 };
}

function isPhaseStepResult<Outcome>(value: unknown): value is PhaseStepResult<Outcome> {
  return typeof value === "object" && value !== null && "status" in value;
}

/**
 * Which class one diagnostic batch belongs to for the handoff cut. `repeated`
 * holds interchangeable `running` probes; `terminal` holds the evidence that
 * explains a settled attempt (a terminal process observation, or the
 * nonce-bound result read, recognized by the observer's fixed placeholder in
 * its recorded command); everything else is ordinary diagnostics.
 */
function diagnosticPriority(batch: AttemptEventInput[]): "repeated" | "ordinary" | "terminal" {
  let repeated = batch.length > 0;
  for (const event of batch) {
    if (event.event === "sandbox_process_observed") {
      // Any state other than `running` is terminal evidence.
      if (event.data?.state === "running") continue;
      return "terminal";
    }
    if (
      event.event === "sandbox_command_finished" &&
      typeof event.data?.command === "string" &&
      event.data.command.includes(RESULT_READ_NONCE_PLACEHOLDER)
    ) {
      return "terminal";
    }
    repeated = false;
  }
  return repeated ? "repeated" : "ordinary";
}

/**
 * Which diagnostic batches the handoff gives up, IN ORDER: repeated `running`
 * probes first (oldest first), then ordinary diagnostics (oldest first), and —
 * only when `includeTerminal` says the hard bound leaves no choice — the
 * terminal observation and the result-read evidence, newest first. Kept batches
 * keep their causal order, and the cut accounting is unchanged.
 */
function diagnosticDropOrder(batches: AttemptEventInput[][], includeTerminal: boolean): number[] {
  const priorities = batches.map(diagnosticPriority);
  const order: number[] = [];
  for (const wanted of ["repeated", "ordinary"] as const) {
    for (let index = 0; index < batches.length; index += 1) {
      if (priorities[index] === wanted) order.push(index);
    }
  }
  if (includeTerminal) {
    for (let index = batches.length - 1; index >= 0; index -= 1) {
      if (priorities[index] === "terminal") order.push(index);
    }
  }
  return order;
}

/** The handoff of one drop set: retained batches in causal order plus the cut. */
function handoffOf(
  batches: AttemptEventInput[][],
  sizes: readonly number[],
  dropped: ReadonlySet<number>,
): DiagnosticHandoff {
  const kept: AttemptEventInput[][] = [];
  let droppedBatches = 0;
  let droppedEvents = 0;
  let droppedBytes = 0;
  batches.forEach((batch, index) => {
    if (!dropped.has(index)) {
      kept.push(batch);
      return;
    }
    droppedBatches += 1;
    droppedEvents += batch.length;
    droppedBytes += sizes[index]!;
  });
  return {
    diagnostics: kept,
    dropped_batches: droppedBatches,
    dropped_events: droppedEvents,
    dropped_bytes: droppedBytes,
  };
}

/**
 * Bound the COMPLETE serialized step result: the existing phase result plus
 * its diagnostic batches, against the platform's 1 MiB non-stream limit with a
 * safety margin. Batches are dropped whole in `diagnosticDropOrder`; every
 * dropped batch, event and byte is reported so the truncation is never silent.
 *
 * Used for the (small) thrown-failure wrapper and the outer-catch fallback; the
 * normal outcome wrapper is measured exactly by `boundPhaseStepResult`.
 */
function boundDiagnostics(base: unknown, batches: AttemptEventInput[][]): DiagnosticHandoff {
  const sizes = batches.map(serializedBytes);
  const baseBytes = serializedBytes(base);
  const limit = STEP_RESULT_MAX_BYTES - STEP_RESULT_SAFETY_BYTES;
  const dropped = new Set<number>();
  let diagnosticBytes = sizes.reduce((sum, size) => sum + size, 0);
  for (const index of diagnosticDropOrder(batches, true)) {
    if (baseBytes + diagnosticBytes <= limit && diagnosticBytes <= DIAGNOSTIC_TOTAL_MAX_BYTES) break;
    dropped.add(index);
    diagnosticBytes -= sizes[index]!;
  }
  return handoffOf(batches, sizes, dropped);
}

/**
 * Bound a normal phase result by its ACTUAL serialized shape: wrapper fields,
 * diagnostics array, separators and drop metadata included. If no wrapper fits
 * (the outcome alone is near the platform limit), the original outcome is
 * returned unchanged and the batches are handed back for out-of-band
 * best-effort persistence — logging metadata never rejects a valid outcome.
 *
 * Exported for the boundary regression.
 */
export function boundPhaseStepResult<Outcome, Plain = Outcome>(
  batches: AttemptEventInput[][],
  wrapper: (handoff: DiagnosticHandoff) => PhaseStepResult<Outcome>,
  plain: Plain,
): {
  result: PhaseStepResult<Outcome> | Plain;
  handoff: DiagnosticHandoff;
  fallback: boolean;
  outOfBand: AttemptEventInput[][];
} {
  const sizes = batches.map(serializedBytes);
  const limit = STEP_RESULT_MAX_BYTES - STEP_RESULT_SAFETY_BYTES;
  const dropped = new Set<number>();
  let diagnosticBytes = sizes.reduce((sum, size) => sum + size, 0);
  const order = diagnosticDropOrder(batches, false);
  let cursor = 0;
  const dropNext = (): boolean => {
    const index = order[cursor];
    if (index === undefined) return false;
    cursor += 1;
    dropped.add(index);
    diagnosticBytes -= sizes[index]!;
    return true;
  };
  // Aggregate diagnostic cap first (repeated running probes, then ordinary
  // diagnostics), then fit the wrapper through the same order.
  while (diagnosticBytes > DIAGNOSTIC_TOTAL_MAX_BYTES && dropNext()) {}
  const fallbackHandoff = (): DiagnosticHandoff => handoffOf(batches, sizes, new Set(batches.keys()));
  if (diagnosticBytes > DIAGNOSTIC_TOTAL_MAX_BYTES) {
    return { result: plain, handoff: fallbackHandoff(), fallback: true, outOfBand: batches };
  }
  for (;;) {
    const handoff = handoffOf(batches, sizes, dropped);
    const result = wrapper(handoff);
    if (serializedBytes(result) <= limit) return { result, handoff, fallback: false, outOfBand: [] };
    if (dropNext()) continue;
    // Only the terminal observation and the result read remain: hand the
    // batches to the existing out-of-band fallback instead of dropping the
    // evidence that explains the attempt. Its counts state the whole cut.
    return { result: plain, handoff: fallbackHandoff(), fallback: true, outOfBand: batches };
  }
}

/** Best-effort, bounded sequential persistence of batches outside a step result. */
async function persistBatchesBounded(
  deps: ProcessDeps,
  batches: ReadonlyArray<ReadonlyArray<AttemptEventInput>>,
  budgetMs: number,
): Promise<number> {
  const deadline = Date.now() + budgetMs;
  let persisted = 0;
  for (const batch of batches) {
    if (Date.now() >= deadline) break;
    try {
      persisted += await appendAttemptEvents(deps.env.DB, batch);
    } catch {
      // Best-effort.
    }
  }
  return persisted;
}

/**
 * A near-limit outcome returns UNCHANGED, so its batches are persisted outside
 * the paid path. They ride the invocation's background lifetime; the paid
 * return never waits for the store.
 */
export function persistFallbackDiagnostics(deps: ProcessDeps, batches: AttemptEventInput[][]): void {
  if (batches.length === 0) return;
  deps.background?.waitUntil(persistBatchesBounded(deps, batches, PREPARE_DIAGNOSTIC_BUDGET_MS));
}

/**
 * The fallback warning is count-only and MUST fire before the best-effort write:
 * if that write is lost (review is fire-and-forget), this live-tail line is the
 * only record that diagnostics existed. Exported for the fallback regression.
 */
export function warnFallbackDiagnostics(deps: ProcessDeps, ref: AttemptRef, handoff: DiagnosticHandoff): void {
  if (handoff.dropped_batches === 0) return;
  deps.log.warn(
    {
      ...payloadIdentityFields(ref.payload),
      attempt_id: ref.attemptId,
      error_cause: `attempt_log_fallback batches=${handoff.dropped_batches} events=${handoff.dropped_events} bytes=${handoff.dropped_bytes}`,
    },
    "diagnostics persisted out of band, best-effort: the phase outcome plus its wrapper would approach the Workflow step result bound, and a lost write leaves only this warning",
  );
}

function mergeHandoffs(a: DiagnosticHandoff, b: DiagnosticHandoff): DiagnosticHandoff {
  return {
    diagnostics: [...a.diagnostics, ...b.diagnostics],
    dropped_batches: a.dropped_batches + b.dropped_batches,
    dropped_events: a.dropped_events + b.dropped_events,
    dropped_bytes: a.dropped_bytes + b.dropped_bytes,
  };
}

function warnDroppedDiagnostics(deps: ProcessDeps, ref: AttemptRef, handoff: DiagnosticHandoff): void {
  if (handoff.dropped_batches === 0) return;
  deps.log.warn(
    {
      ...payloadIdentityFields(ref.payload),
      attempt_id: ref.attemptId,
      error_cause: `attempt_log_truncated batches=${handoff.dropped_batches} events=${handoff.dropped_events} bytes=${handoff.dropped_bytes}`,
    },
    "diagnostic batches dropped to keep the Workflow step result under its bound",
  );
}

/** The structured, replayable record of a thrown phase failure. */
function recordThrownFailure(
  ref: AttemptRef,
  phase: AttemptPhase,
  transient: TransientFacts | undefined,
  err: unknown,
  summary: ReviewExecutionSummary | null,
  /** Exact-then-shape on COMPLETE text, or null when no usable set exists. */
  sanitize?: (text: string) => string | null,
): RecordedThrown {
  const clean = (text: string): string =>
    sanitize === undefined ? text : (sanitize(text) ?? "withheld: no usable sealed credential set");
  const effective = err instanceof PhaseTransientError ? err.cause : err;
  const failure = phaseFailureRecord(
    {
      phase,
      stage: transient?.stage ?? "pipeline",
      headSha: transient?.headSha ?? summary?.headSha ?? null,
      runnerReturned: transient?.runnerReturned ?? summary !== null,
      tier: ref.level,
      budgetMs: summary?.runnerEffectiveMs ?? 0,
      ...(summary === null ? {} : { limitedBy: summary.runnerLimitedBy }),
      changedLines: summary?.observedChangedLines ?? null,
      sendAttemptPublicationId: transient?.sendAttemptPublicationId ?? null,
      ...(transient?.rateLimited === undefined ? {} : { rateLimited: transient.rateLimited }),
    },
    effective,
  );
  const boundedFailure =
    failure === null
      ? null
      : {
          ...failure,
          message: boundRecordedText(clean(failure.message)),
          ...(failure.cause === undefined ? {} : { cause: boundRecordedText(clean(failure.cause)) }),
          ...(failure.lastStage === undefined ? {} : { lastStage: boundRecordedText(clean(failure.lastStage)) }),
          ...(failure.errorClass === undefined ? {} : { errorClass: boundRecordedText(clean(failure.errorClass)) }),
        };
  const boundedTransient =
    transient === undefined
      ? undefined
      : {
          ...transient,
          ...(transient.lastStage === undefined ? {} : { lastStage: boundRecordedText(clean(transient.lastStage)) }),
          ...(transient.errorClass === undefined ? {} : { errorClass: boundRecordedText(clean(transient.errorClass)) }),
        };
  const cause = errorCauseText(effective);
  // An unclassified throw keeps no PhaseFailure, so its process evidence must
  // ride the recorded error itself or `ordinaryFailure` cannot restore it.
  const evidence = effective !== null && typeof effective === "object" ? teardownEvidenceOf(effective) : {};
  return {
    failure: boundedFailure,
    transient: boundedTransient,
    error: {
      name: boundRecordedText(clean(effective instanceof Error ? effective.name : "Error")),
      message: boundRecordedText(clean(effective instanceof Error ? effective.message : String(effective))),
      ...(cause === undefined ? {} : { cause: boundRecordedText(clean(cause)) }),
      ...evidence,
    },
  };
}

/** A bounded exact-then-shape sanitizer for recorded step failures. */
async function stepSanitizer(
  deps: ProcessDeps,
  attemptId: string,
): Promise<(text: string) => string | null> {
  const read = await boundedBestEffort(diagnosticSanitizer(deps, attemptId), SECRETS_READ_BUDGET_MS);
  return read === null ? (): null => null : read.value;
}

/** Rebuild the live error, including the recorded cause, so ordinary settlement
 * and the settlement callback's rethrow see the fault the phase actually hit. */
function rebuiltError(record: RecordedThrown["error"]): Error {
  const rebuilt = new Error(record.message);
  rebuilt.name = record.name;
  if (record.cause !== undefined) rebuilt.cause = record.cause;
  if (record.stopReason !== undefined) {
    Object.assign(rebuilt, { observation: record.observation, stopReason: record.stopReason });
  }
  return rebuilt;
}

/**
 * Prepare may await its bounded out-of-band write; a near-limit outcome is
 * returned UNCHANGED and its diagnostics are persisted here, best-effort.
 */
async function boundPrepareResult(
  deps: ProcessDeps,
  ref: AttemptRef,
  outcome: WorkflowPrepareStep,
  batches: AttemptEventInput[][],
): Promise<PhaseStepResult<WorkflowPrepareStep> | WorkflowPrepareStep> {
  const bounded = boundPhaseStepResult(
    batches,
    (diagnostics) => ({ status: "ok" as const, outcome, diagnostics, recorded: null }),
    outcome,
  );
  if (bounded.fallback) {
    warnFallbackDiagnostics(deps, ref, bounded.handoff);
    await persistBatchesBounded(deps, bounded.outOfBand, PREPARE_DIAGNOSTIC_BUDGET_MS);
  }
  return bounded.result;
}

/**
 * Persist the attempt's recorded command batches in their own best-effort step.
 *
 * The batches are drained inside `prepare`/`review`, BOUNDED together with the
 * existing step result, and returned as those steps' recorded results, so a
 * checkpoint replay still hands them over. Each command keeps its own
 * `appendAttemptEvents` call (and its own 500 ms store budget); the checkpoint
 * reports the REAL number of rows written and the explicit truncation metadata.
 * A failed write or step changes no outcome.
 *
 * Tradeoff: the retained batches live in Workflow state between two steps.
 * Their payloads are bounded and redacted, and the complete serialized step
 * result has an explicit platform-limit safety budget; anything dropped is
 * stated, never silent.
 */
async function persistAttemptDiagnostics(
  deps: ProcessDeps,
  step: WorkflowStep,
  attemptId: string,
  handoff: DiagnosticHandoff,
): Promise<void> {
  if (handoff.diagnostics.length === 0 && handoff.dropped_batches === 0) return;
  try {
    await step.do("attempt-log", { retries: { limit: 0, delay: 0 }, timeout: "1 minute" }, async () => {
      let persisted = 0;
      if (handoff.dropped_batches > 0) {
        // R14: state the handoff cut durably BEFORE the retained batches. The
        // marker is best-effort; a spent attempt budget leaves the checkpoint
        // and the live-tail warning as the record.
        try {
          persisted += await appendAttemptEvents(deps.env.DB, [
            {
              source: "log",
              event: "log_budget_exhausted",
              attempt_id: attemptId,
              workflow_instance: attemptId,
              data: {
                cut: "handoff",
                limit: DIAGNOSTIC_TOTAL_MAX_BYTES,
                events: handoff.dropped_events,
                dropped_batches: handoff.dropped_batches,
                dropped_bytes: handoff.dropped_bytes,
              },
              ts_ms: nextAttemptEventMs(attemptId),
            },
          ]);
        } catch {
          // Best-effort.
        }
      }
      for (const batch of handoff.diagnostics) {
        try {
          persisted += await appendAttemptEvents(deps.env.DB, batch);
        } catch {
          // Best-effort: `appendAttemptEvents` never throws; this is belt and braces.
        }
      }
      return {
        persisted,
        dropped_batches: handoff.dropped_batches,
        dropped_events: handoff.dropped_events,
        dropped_bytes: handoff.dropped_bytes,
      };
    });
  } catch {
    // A diagnostic step failure must not change the attempt's outcome.
  }
}

/**
 * One attempt's ordered diagnostic queue, keyed by the invocation's own deps so
 * a workflow instance's facts chain together and nothing process-global leaks.
 */
const traceQueues = new WeakMap<ProcessDeps, { tail: Promise<unknown> }>();

/**
 * Submit one diagnostic task after every earlier one for this attempt. The
 * task's timestamp is fixed HERE, at submission, and the chain is registered
 * with the invocation's `waitUntil`; no step callback or paid return path
 * awaits it (spec § Persistence failure and latency). A failed task is a lost
 * diagnostic, never a changed outcome.
 */
function enqueueTrace(
  deps: ProcessDeps,
  attemptId: string,
  task: (tsMs: number) => Promise<unknown>,
): void {
  const tsMs = nextAttemptEventMs(attemptId);
  const queue = traceQueues.get(deps) ?? { tail: Promise.resolve() };
  traceQueues.set(deps, queue);
  const next = queue.tail.then(() => task(tsMs)).catch(() => undefined);
  queue.tail = next;
  deps.background?.waitUntil(next);
}

/**
 * Release the attempt's logical clock only once every submitted trace write has
 * drained. A resumed invocation then re-seeds from the persisted floor instead
 * of starting before facts the previous invocation already wrote.
 */
function releaseTraceClockWhenDrained(deps: ProcessDeps, attemptId: string): void {
  const tail = traceQueues.get(deps)?.tail ?? Promise.resolve();
  const drained = tail.then(() => releaseAttemptEventClock(attemptId));
  deps.background?.waitUntil(drained);
  void drained.catch(() => undefined);
}

function stepEventInput(
  ref: AttemptRef,
  event: "workflow_step_started" | "workflow_step_completed" | "workflow_step_failed",
  name: string,
  attempt: number | null,
  data: Record<string, unknown> = {},
  /** Exact credentials the writer must redact against — a TOP-LEVEL field. */
  secrets?: readonly string[],
): AttemptEventInput {
  return {
    source: "workflow",
    event,
    attempt_id: ref.attemptId,
    delivery_key: deliveryKeyOf(ref.payload),
    workflow_instance: ref.attemptId,
    data: { step: name, step_attempt: attempt, ...data },
    ...(secrets === undefined ? {} : { secrets }),
  };
}

function submitWorkflowEvents(
  deps: ProcessDeps,
  ref: AttemptRef,
  events: readonly AttemptEventInput[],
): void {
  enqueueTrace(deps, ref.attemptId, (tsMs) =>
    appendAttemptEvents(
      deps.env.DB,
      events.map((event) => ({ ...event, ts_ms: tsMs })),
    ),
  );
}

function successorEventInput(
  ref: AttemptRef,
  outcome: "none" | "enqueued" | "owed",
  headSha: string | null,
): AttemptEventInput {
  return {
    source: "workflow",
    event: "workflow_successor_recorded",
    attempt_id: ref.attemptId,
    delivery_key: deliveryKeyOf(ref.payload),
    workflow_instance: ref.attemptId,
    data: { outcome, head_sha: headSha },
  };
}

function boundaryEventData(
  step: string,
  attempt: number | null,
  facts: BoundaryFacts,
): Record<string, unknown> {
  return {
    step,
    step_attempt: attempt,
    last_operation: boundRecordedText(facts.lastOperation),
    persisted: facts.persisted,
    persisted_at_ms: facts.persistedAtMs,
  };
}

/**
 * The application-owned pre-return checkpoint: one bounded, awaited row that
 * states the last operation and whether the paid result is durable. It must
 * land BEFORE the callback returns, because the platform can fail a completed
 * step and nothing else of this invocation survives.
 *
 * A refused write is stated on the facts (the boundary event then says so) and
 * escalates only at the boundary, where no actionable diagnostic exists.
 */
async function recordPreReturnCheckpoint(
  deps: ProcessDeps,
  ref: AttemptRef,
  step: string,
  attempt: number | null,
  facts: BoundaryFacts,
): Promise<void> {
  try {
    const written = await appendAttemptEvents(
      deps.env.DB,
      [
        {
          source: "workflow",
          event: "workflow_pre_return_checkpoint",
          attempt_id: ref.attemptId,
          delivery_key: deliveryKeyOf(ref.payload),
          workflow_instance: ref.attemptId,
          data: boundaryEventData(step, attempt, facts),
          ts_ms: nextAttemptEventMs(ref.attemptId),
        },
      ],
      // A budget cut marker is not the checkpoint: only this row proves the
      // fact landed, and `checkpointed` must never be claimed on a marker.
      { require: "workflow_pre_return_checkpoint" },
    );
    facts.checkpointed = written > 0;
  } catch {
    // A diagnostic never changes the paid outcome.
    facts.checkpointed = false;
  }
}

/**
 * A completed callback whose step the platform then rejected. This is the
 * `WorkflowInternalError` boundary: the application work succeeded and the
 * platform owns the failure, so one durable fact names both sides — IDs, last
 * application operation, persisted-result status, platform error class.
 *
 * The write is awaited, not queued: the instance is about to fail and a
 * `waitUntil` task may never run. A refused write is escalated to the error
 * channel with the same IDs, because a live line is then the only record.
 *
 * The platform's CLASS is the only derived text kept: its message is dropped
 * entirely (fixed facts over raw text), and the class goes through the exact
 * sealed set before the shape pass. When the set cannot be opened neither is
 * written.
 */
async function recordPlatformBoundaryFailure(
  deps: ProcessDeps,
  ref: AttemptRef,
  step: string,
  attempt: number | null,
  facts: BoundaryFacts,
  err: unknown,
): Promise<void> {
  const read = await boundedBestEffort(diagnosticSanitizer(deps, ref.attemptId), SECRETS_READ_BUDGET_MS);
  const sanitize =
    read === null ? (_text: string): string | null => null : read.value;
  const platformClass = sanitize(errorClassOf(err) ?? "unknown");
  /**
   * Only a bare class NAME may be persisted. The raw platform class is free
   * text (a nested message can ride in it), so anything that is not a plain
   * `SomethingError` token collapses to the fixed `other`.
   */
  const safeClass = platformClass !== null && /^[A-Za-z][A-Za-z0-9.]*Error$/.test(platformClass)
    ? platformClass
    : "other";
  let persisted = false;
  try {
    persisted =
      (await appendAttemptEvents(
        deps.env.DB,
        [
          {
            source: "workflow",
            event: "workflow_platform_boundary_failed",
            attempt_id: ref.attemptId,
            delivery_key: deliveryKeyOf(ref.payload),
            workflow_instance: ref.attemptId,
            data: {
              ...boundaryEventData(step, attempt, facts),
              checkpoint: facts.checkpointed ? "recorded" : "refused",
              platform_error_class: safeClass,
            },
            ts_ms: nextAttemptEventMs(ref.attemptId),
          },
        ],
        { require: "workflow_platform_boundary_failed" },
      )) > 0;
  } catch {
    persisted = false;
  }
  if (persisted) return;
  warnDiagnosticGap(
    deps,
    ref,
    `workflow_diagnostic_gap step=${step} step_attempt=${attempt} last_operation=${facts.lastOperation} persisted=${facts.persisted} platform_error_class=${safeClass}`,
    "the platform failed a completed step and no diagnostic could be persisted — this line is the only record",
  );
}

/** The error channel is the last surface a refused diagnostic write can reach. */
function warnDiagnosticGap(deps: ProcessDeps, ref: AttemptRef, cause: string, message: string): void {
  deps.log.error(
    { ...payloadIdentityFields(ref.payload), attempt_id: ref.attemptId, error_cause: cause },
    message,
  );
}

/**
 * The `unknown` settlement leaves the attempt unsettled on purpose — a paid
 * child may still run, so nothing may be certified or released — but that
 * disposition must be durable and correlated, or the handoff reads as an
 * unexplained hold (PR #7 recurrence: `settling_ms` set, `settled_ms` NULL, no
 * failure row, no reconcile event).
 *
 * The event names every ID an operator needs to join the records: attempt,
 * Workflow, step, head and launch fence (the Check joins through the launch
 * row's frozen attempt identity). A COMPOSITE Check key is deliberately not
 * persisted — the redaction boundary would cut the head sha inside it, so the
 * unfaded parts could not be trusted either. It carries NO failure message:
 * classification and IDs are enough, and the settlement's own observation
 * already holds the sanitized story.
 *
 * The fence, the sanitized class and the discharge come from the SETTLEMENT, so
 * this never re-reads (or re-decodes) the paid execution to describe it.
 */
async function recordSettlementUnobserved(
  deps: ProcessDeps,
  ref: AttemptRef,
  step: string,
  attempt: number | null,
  failure: PhaseFailure,
  facts: {
    fence: SettlementFence;
    /** The launch's own persisted instant the settlement read, or null. */
    persistedAtMs: number | null;
    errorClass: string | null;
    discharge: PublishDischarge;
  },
): Promise<void> {
  const { fence } = facts;
  const discharge = facts.discharge.discharged ? null : facts.discharge;
  const owner = discharge === null ? fence.owner : discharge.owner;
  const headSha = failure.headSha ?? ref.payload.head_sha ?? null;
  let written = false;
  try {
    written =
      (await appendAttemptEvents(
        deps.env.DB,
        [
          {
            source: "workflow",
            event: "workflow_settlement_unobserved",
            attempt_id: ref.attemptId,
            delivery_key: deliveryKeyOf(ref.payload),
            workflow_instance: ref.attemptId,
            outcome: "unknown",
            error_code: failureCodeOf(failure),
            data: {
              step,
              step_attempt: attempt,
              phase: failure.phase,
              stage: failure.stage,
              class: failure.class,
              error_class: facts.errorClass,
              launch: fence.launch,
              launch_detail: fence.code,
              persisted_at_ms: facts.persistedAtMs,
              disposition: "owed",
              owner,
              ...(discharge === null ? {} : { discharge: discharge.reason }),
              head_sha: headSha,
            },
            ts_ms: nextAttemptEventMs(ref.attemptId),
          },
        ],
        { require: "workflow_settlement_unobserved" },
      )) > 0;
  } catch {
    written = false;
  }
  if (written) {
    // A state no selector reaches is the operator's to settle: the durable row
    // states it, and this line makes it impossible to miss.
    if (owner === "operator") {
      warnDiagnosticGap(
        deps,
        ref,
        `workflow_settlement_operator_owned step=${step} step_attempt=${attempt} launch=${fence.launch} ${
          fence.code === null ? "" : `launch_detail=${fence.code} `
        }code=${failureCodeOf(failure)}`,
        "the settlement owes a conclusion and no automatic recovery lane selects this launch state — an operator must settle this attempt explicitly",
      );
    }
    return;
  }
  warnDiagnosticGap(
    deps,
    ref,
    `workflow_diagnostic_gap settlement_unobserved step=${step} step_attempt=${attempt} launch=${fence.launch} code=${failureCodeOf(failure)}`,
    "a settlement concluded nothing and its disposition could not be persisted — this line is the only record",
  );
}

/**
 * Wrap one domain `step.do` once: the original config object and callback
 * arguments pass through unchanged, the same error object is rethrown, and the
 * trace is recorded INSIDE the callback so every retry attempt is visible. The
 * diagnostic `attempt-log` step is deliberately not traced.
 */
async function tracedStep<T>(
  deps: ProcessDeps,
  ref: AttemptRef,
  step: WorkflowStep,
  name: string,
  configOrCallback: unknown,
  maybeCallback?: unknown,
  boundary?: BoundaryFacts,
): Promise<T> {
  const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as (
    ctx: WorkflowStepContext,
  ) => Promise<T>;
  /** The most recent callback attempt; null when the platform never ran one. */
  let latestAttempt: number | null = null;
  /** Attempts with a terminal event (`completed` or `failed`), one per attempt. */
  const terminal = new Set<number>();
  /** Attempts the platform failed while the callback was still in flight. */
  const platformFailed = new Set<number>();

  /**
   * The attempt's sealed credential set, read ONCE per traced step. A
   * `workflow_step_failed` row is a durable free-text surface, so the message
   * only joins it when the exact set is available to redact against; otherwise
   * the fixed classification stands alone.
   */
  /** Unknown until a usable exact set is loaded; `unavailable` withholds all free text. */
  let stepSecrets: readonly string[] | null = null;
  let secretsState: "unknown" | "ready" | "unavailable" = "unknown";
  let secretsRead = false;
  const loadSecrets = async (force = false): Promise<void> => {
    if (secretsRead && !force) return;
    secretsRead = true;
    try {
      // Bounded: a slow key/D1 read must never delay the paid callback or a
      // fixed-fact event. A timeout is the same "cannot be opened" answer.
      const read = await boundedBestEffort(sealedSecretValues(deps, ref.attemptId), SECRETS_READ_BUDGET_MS);
      if (read === null) {
        stepSecrets = null;
        secretsState = "unavailable";
        return;
      }
      stepSecrets = read.value ?? null;
      // An EMPTY set before the callback ran is not authoritative: the callback
      // may create the seal, so the failure path reloads it.
      secretsState = stepSecrets !== null && stepSecrets.length === 0 && !force ? "unknown" : "ready";
    } catch {
      stepSecrets = null;
      secretsState = "unavailable";
    }
  };
  const submitFailed = (attempt: number | null, err: unknown, message?: string): void => {
    const raw = message ?? (err instanceof Error ? err.message : String(err));
    const rawClass = errorClassOf(err) ?? null;
    // Producer-side EXACT redaction on the COMPLETE text first (the writer's own
    // pass is shape-first), then the bound. Until a USABLE exact set exists —
    // unknown or unavailable — nothing derived is written at all.
    const usable = secretsState === "ready" && stepSecrets !== null;
    const exact = usable ? redactSecrets(redactExactSecrets(raw, stepSecrets!)) : null;
    const exactClass =
      usable && rawClass !== null ? redactSecrets(redactExactSecrets(rawClass, stepSecrets!)) : null;
    submitWorkflowEvents(deps, ref, [
      stepEventInput(
        ref,
        "workflow_step_failed",
        name,
        attempt,
        {
          error_class: exactClass,
          ...(exact === null
            ? { detail: "withheld: no usable sealed credential set for this step" }
            : { detail: boundRecordedText(exact) }),
        },
        usable ? stepSecrets! : undefined,
      ),
    ]);
  };

  const traced = async (ctx: WorkflowStepContext): Promise<T> => {
    const attempt = ctx.attempt;
    latestAttempt = attempt;
    submitWorkflowEvents(deps, ref, [stepEventInput(ref, "workflow_step_started", name, attempt)]);
    await loadSecrets();
    try {
      const result = await callback(ctx);
      // The callback may have created the seal (prepare does): reload before any
      // post-callback diagnostic decides there is nothing to redact against.
      if (secretsState !== "ready") await loadSecrets(true);
      // The platform may already have failed this attempt (a timed-out
      // callback that settles late): it owns the single terminal fact.
      if (platformFailed.has(attempt)) return result;
      // A terminal phase hands its failure over as DATA: the callback returned
      // a recorded-thrown wrapper instead of throwing. The step did fail, and
      // the wrapper is returned unchanged so no platform retry is invited.
      const recorded = isPhaseStepResult(result) && result.status === "thrown" ? result.recorded : null;
      if (recorded === null) {
        submitWorkflowEvents(deps, ref, [stepEventInput(ref, "workflow_step_completed", name, attempt)]);
      } else {
        submitFailed(attempt, rebuiltError(recorded.error), recorded.error.message);
      }
      terminal.add(attempt);
      return result;
    } catch (err) {
      // The callback may have created the seal after the pre-callback lookup:
      // never let a stale empty set stand in for a post-callback failure.
      if (secretsState !== "ready") await loadSecrets(true);
      if (!platformFailed.has(attempt)) {
        submitFailed(attempt, err);
        terminal.add(attempt);
      }
      throw err;
    }
  };
  // `step.do` is a callable RPC proxy: it implements `apply` and nothing else,
  // so it must be CALLED on `step` — `step.do.bind(step)` throws before any
  // callback runs (I-000914).
  type CallableStep = {
    do(name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown>;
  };
  const callable = step as unknown as CallableStep;
  try {
    return (await (typeof configOrCallback === "function"
      ? callable.do(name, traced)
      : callable.do(name, configOrCallback, traced))) as T;
  } catch (err) {
    // The platform rejected the step itself (a timeout, an interruption, or a
    // failure before the callback ran). The callback's own throw already owns
    // its terminal event, so only a silent attempt is recorded here.
    if (latestAttempt === null) {
      submitFailed(null, err);
    } else if (terminal.has(latestAttempt)) {
      // The callback COMPLETED and the platform then rejected its result. The
      // caller that states its boundary facts owns the terminal diagnostic;
      // today that is the paid review step, where silence used to be the only
      // record (WorkflowInternalError after a persisted run).
      if (boundary !== undefined) {
        await recordPlatformBoundaryFailure(deps, ref, name, latestAttempt, boundary, err);
      }
    } else if (!platformFailed.has(latestAttempt)) {
      platformFailed.add(latestAttempt);
      submitFailed(latestAttempt, err);
    }
    throw err;
  }
}


/**
 * The immutable adoption input, written ONCE before the paid step. A persisted
 * result whose instance is gone can then still be collected by the scheduled
 * host instead of being reported as a failed review.
 *
 * A snapshot that cannot be encoded, does not round-trip, cannot be stored or
 * would redefine an attempt's existing input REFUSES the paid step: paying for
 * a result nobody can publish is the fault this record exists to prevent.
 */
/**
 * The attempt's own route row. Admission writes it before the instance exists;
 * a host that replays or constructs the instance directly must still own it,
 * because the adoption snapshot lives there. Idempotent by delivery key.
 */
async function ensureHandoffRow(deps: ProcessDeps, ref: AttemptRef): Promise<void> {
  const nowMs = Date.now();
  await reserveAttemptHandoff(deps.env.DB, {
    deliveryKey: deliveryKeyOf(ref.payload),
    attemptId: ref.attemptId,
    payload: ref.payload,
    nowMs,
    createdMs: nowMs,
    enqueuedMs: null,
    deadlineMs: ref.deadlineMs,
  });
}

async function persistAdoptionInput(
  deps: ProcessDeps,
  ref: AttemptRef,
): Promise<void> {
  // Admission stored this attempt's artifact BEFORE the charge, and the prepare
  // step ran on exactly that artifact. This step only proves the durable bytes
  // still round-trip to this attempt and takes the adoption fence; it never
  // re-serializes, re-reads the bound or stores a second value.
  const stored = await readWorkflowInput(deps.env.REVIEW_INPUT_BUCKET, deps.env.DB, ref.attemptId);
  if (stored.kind !== "ok") {
    throw new Error(
      stored.kind === "absent"
        ? "the admitted adoption input is missing from the attempt — refusing the paid step"
        : `the admitted adoption input could not be read (${stored.fault}) — refusing the paid step`,
    );
  }
  if (!stored.verified) {
    throw new Error("the admitted adoption input does not match its stored address — refusing the paid step");
  }
  const json = stored.json;
  const handoff = await readAttemptHandoff(deps.env.DB, deliveryKeyOf(ref.payload));
  if (
    decodeWorkflowInput(json, {
      attemptId: ref.attemptId,
      payload: ref.payload,
      deadlineMs: ref.deadlineMs,
      reviewedHeadSha: handoff?.reviewedHeadSha ?? null,
    }) === null
  ) {
    throw new Error("the admission input did not round-trip — refusing the paid step");
  }
  // The live host OWNS the adoption right until its own frozen deadline: the
  // scheduled lane may not race a running Workflow for the same attempt.
  await acquireAdoptionFence(deps.env.DB, {
    attemptId: ref.attemptId,
    owner: ref.attemptId,
    untilMs: ref.deadlineMs,
    nowMs: Date.now(),
  });
}

/**
 * Compose the attempt's five phases as durable steps. Exported (not only a
 * method) so the whole route can be driven with a step double: the phases are
 * the same calls either way.
 *
 * A terminal outcome is a step RETURN VALUE, and the failure signal is raised
 * outside the callback so a replayed step re-raises the same one. The current
 * phase is assigned BEFORE each step boundary, because a platform failure of
 * the step itself — the callback never ran — still has to be attributed to the
 * phase the instance was in.
 *
 * Runner config is resolved by the step that spends it, and only while the row
 * is still `payable`: a checkpointed prepare may be replayed on a host that
 * never ran it, but an already-paid attempt must not come to depend on a
 * configuration that may since have been removed.
 */
export async function runReviewAttemptWorkflow(
  deps: ProcessDeps,
  ref: AttemptRef,
  step: WorkflowStep,
  enqueueSuccessor: SuccessorQueue,
): Promise<void> {
  const cleanup: CleanupInput = {};
  let handedOff = false;
  let settlementOwed = false;
  let settlementConcluded = false;
  let movedHeadFailure: { headSha: string | null } | null = null;
  let prePaidContainerLoss: { headSha: string | null } | null = null;
  let cleanupCompleted = false;
  let waitPlatformFault: unknown;
  let waitPlatformFaulted = false;
  let summary: ReviewExecutionSummary | null = null;
  let inPhase: AttemptPhase = "prepare";
  /**
   * Diagnostics retained across phases. A checkpoint here would spend the
   * attempt's remaining deadline before collect/publish/settlement, so the
   * accumulated handoff is flushed once in the final `finally`.
   */
  let pendingHandoff: DiagnosticHandoff = emptyHandoff();
  const retainDiagnostics = (handoff: DiagnosticHandoff): void => {
    pendingHandoff = mergeHandoffs(pendingHandoff, handoff);
  };
  try {
    // A resumed invocation must not issue timestamps before facts already written
    // for this attempt: acquire the shared clock (one owner) seeded from the
    // persisted floor. One bounded, best-effort read inside the guarded body.
    // Overlapping invocations each hold their own owner, so a tail release
    // decrements rather than erasing a live clock.
    acquireAttemptEventClock(
      ref.attemptId,
      await readAttemptEventClock(deps.env.DB, ref.attemptId, deliveryKeyOf(ref.payload)),
    );
    if ((await ensureHostChannel(deps, ref)) === "paused") {
      await settleSkippedRow(deps, ref.payload, ref.payload.head_sha, "review paused", { paused: true });
      return;
    }
    await ensureHandoffRow(deps, ref);
    const step1 = await tracedStep<PhaseStepResult<WorkflowPrepareStep> | WorkflowPrepareStep>(
      deps,
      ref,
      step,
      "prepare",
      async (): Promise<PhaseStepResult<WorkflowPrepareStep> | WorkflowPrepareStep> => {
        try {
          // A committed refusal is the attempt's first durable decision: consume
          // it BEFORE resolving config, preflighting Credits or checking out a
          // head, so a replay reports the same typed refusal even when the
          // config has since broken.
          const committed = await readInputRefusal(deps.env.DB, ref.attemptId);
          if (committed !== null) {
            const refused: WorkflowPrepareStep = {
              kind: "failed",
              failure: inputRefusalPhaseFailure(ref, committed.headSha, committed),
            };
            return boundPrepareResult(deps, ref, refused, drainSandboxDiagnostics(ref.attemptId));
          }
          try {
            await ensureRunnerConfig(ref.payload, deps);
          } catch (err) {
            const failure = phaseFailureRecord(
              {
                phase: "prepare",
                stage: "pipeline",
                headSha: null,
                runnerReturned: false,
                tier: ref.level,
                budgetMs: 0,
                changedLines: null,
                sendAttemptPublicationId: null,
              },
              new ConfigUnresolvedError(err instanceof Error ? err.message : String(err)),
            );
            if (failure !== null) {
              const configFailed: WorkflowPrepareStep = { kind: "failed", failure };
              return boundPrepareResult(deps, ref, configFailed, drainSandboxDiagnostics(ref.attemptId));
            }
            throw err;
          }
          const outcome = await prepareAttempt(deps, ref);
          if (outcome.kind === "prepared") {
            // The adoption input is durable BEFORE any paid work: a later host can
            // collect the result even if this instance dies after the paid step.
            await persistAdoptionInput(deps, ref);
            const admission = await readInputAdmission(deps.env.DB, ref.attemptId);
            if (admission === null) {
              throw new Error("the admitted input has no decision on the attempt — refusing the paid step");
            }
            // The step result is the REFERENCE, never the input: the artifact
            // stays in D1 and every step that needs it loads it by this identity.
            const artifactStep: WorkflowPrepareStep = {
              kind: "prepared",
              artifact: {
                attemptId: ref.attemptId,
                headSha: admission.headSha,
                bytes: admission.bytes,
                digest: admission.digest,
              },
              ...(outcome.llmProxy === undefined ? {} : { llmProxy: outcome.llmProxy }),
            };
            return boundPrepareResult(deps, ref, artifactStep, drainSandboxDiagnostics(ref.attemptId));
          }
          // The recorded step result is the durable handoff: a replay reuses it.
          return boundPrepareResult(deps, ref, outcome, drainSandboxDiagnostics(ref.attemptId));
        } catch (err) {
          const batches = drainSandboxDiagnostics(ref.attemptId);
          const recorded = recordThrownFailure(
            ref,
            "prepare",
            transientFactsOf(err),
            err,
            null,
            await stepSanitizer(deps, ref.attemptId),
          );
          if (recorded.failure === null) {
            // Transient/unclassified: the step MUST fail so the platform retries
            // it, and the ORIGINAL error (cause included) is what the retry sees.
            // The drained diagnostics are persisted best-effort first.
            await persistBatchesBounded(deps, batches, PREPARE_DIAGNOSTIC_BUDGET_MS);
            throw err;
          }
          // A classified terminal prepare failure may hand off a replayable record.
          const bounded = boundPhaseStepResult<WorkflowPrepareStep, PhaseStepResult<WorkflowPrepareStep>>(
            batches,
            (diagnostics) => ({ status: "thrown" as const, outcome: null, diagnostics, recorded }),
            { status: "thrown" as const, outcome: null, diagnostics: emptyHandoff(), recorded },
          );
          if (bounded.fallback) {
            warnFallbackDiagnostics(deps, ref, bounded.handoff);
            await persistBatchesBounded(deps, bounded.outOfBand, PREPARE_DIAGNOSTIC_BUDGET_MS);
          }
          return bounded.result;
        }
      },
    );
    const step1IsResult = isPhaseStepResult<WorkflowPrepareStep>(step1);
    if (step1IsResult) retainDiagnostics(step1.diagnostics);
    if (step1IsResult && step1.status === "thrown") {
      throw new RecordedFailureError(step1.recorded);
    }
    const prepareOutcome: WorkflowPrepareStep = step1IsResult ? step1.outcome : step1;
    if (prepareOutcome.kind === "settled") return;
    if (prepareOutcome.kind === "failed") throw new PhaseFailed(prepareOutcome.failure);
    // The snapshot was decoded against the deadline it was ADMITTED with; a
    // later in-flight adjustment of the attempt's clock never changes that
    // identity, so collect decodes under the admitted value.
    const admittedDeadlineMs = ref.deadlineMs;
    // A NEW admission carries the small runner summary, so the paid step never
    // loads the full artifact. A legacy admission (written before the summary)
    // still loads it exactly once and derives the same summary.
    const admission = await readInputAdmission(deps.env.DB as never, ref.attemptId);
    // The cached step result is a REFERENCE, never authority: it must name the
    // same artifact the admission approved before anything paid can use it.
    if (
      admission !== null &&
      (prepareOutcome.artifact.attemptId !== ref.attemptId ||
        prepareOutcome.artifact.headSha !== admission.headSha ||
        prepareOutcome.artifact.bytes !== admission.bytes ||
        prepareOutcome.artifact.digest !== admission.digest)
    ) {
      throw new Error("the cached artifact reference does not match its recorded decision — refusing the paid step");
    }
    const storedSummary = admission === null ? null : runnerSummaryOf(admission);
    const legacyPrepared =
      storedSummary === null ? await loadAdmittedArtifact(deps, ref, prepareOutcome.artifact) : null;
    const runnerSummary = storedSummary ?? reviewExecutionSummaryOf(legacyPrepared!);
    summary = runnerSummary;
    if (
      runnerSummary.manifestBytes !== undefined &&
      !(await assertStoredReviewInputPresent(deps.env.REVIEW_INPUT_BUCKET, deps.env.DB, ref.attemptId))
    ) {
      throw new Error("the admitted artifact or one of its chunks is missing — refusing the paid step");
    }
    cleanup.headSha = runnerSummary.headSha;
    inPhase = "review";
    /**
     * Facts the review callback states before its result returns. A platform
     * failure of the COMPLETED step reads them instead of leaving silence.
     */
    const reviewBoundary: BoundaryFacts = {
      lastOperation: "review.not_entered",
      persisted: "unknown",
      persistedAtMs: null,
      checkpointed: false,
    };
    const runRunnerStep = async <T extends object>(
      name: string,
      config: WorkflowStepConfig,
      work: (ctx: WorkflowStepContext) => Promise<T>,
    ): Promise<PhaseStepResult<T> | T> =>
      tracedStep<PhaseStepResult<T> | T>(
        deps,
        ref,
        step,
        name,
        config,
        async (ctx: WorkflowStepContext): Promise<PhaseStepResult<T> | T> => {
          try {
            const outcome = await work(ctx);
            const bounded = boundPhaseStepResult(
              drainSandboxDiagnostics(ref.attemptId),
              (diagnostics) => ({ status: "ok" as const, outcome, diagnostics, recorded: null }),
              outcome,
            );
            if (bounded.fallback) {
              warnFallbackDiagnostics(deps, ref, bounded.handoff);
              persistFallbackDiagnostics(deps, bounded.outOfBand);
            }
            const record = outcome as Record<string, unknown>;
            const persisted = record.state === "persisted" && typeof record.persistedAtMs === "number";
            if (persisted) {
              reviewBoundary.lastOperation = "review.persisted";
              reviewBoundary.persisted = "persisted";
              reviewBoundary.persistedAtMs = record.persistedAtMs as number;
            } else {
              reviewBoundary.lastOperation =
                name === "launch-runner" && record.kind === "launched" ? "review.launched" : "review.failed";
              reviewBoundary.persisted = "unknown";
              reviewBoundary.persistedAtMs = null;
            }
            await recordPreReturnCheckpoint(deps, ref, name, ctx.attempt, reviewBoundary);
            return bounded.result;
          } catch (err) {
            const transient = transientFactsOf(err);
            const recorded = recordThrownFailure(
              ref,
              "review",
              transient,
              err,
              summary,
              await stepSanitizer(deps, ref.attemptId),
            );
            const bounded = boundPhaseStepResult<T, PhaseStepResult<T>>(
              drainSandboxDiagnostics(ref.attemptId),
              (diagnostics) => ({ status: "thrown" as const, outcome: null, diagnostics, recorded }),
              { status: "thrown" as const, outcome: null, diagnostics: emptyHandoff(), recorded },
            );
            if (bounded.fallback) {
              warnFallbackDiagnostics(deps, ref, bounded.handoff);
              persistFallbackDiagnostics(deps, bounded.outOfBand);
            }
            reviewBoundary.lastOperation = "review.threw";
            await recordPreReturnCheckpoint(deps, ref, name, ctx.attempt, reviewBoundary);
            return bounded.result;
          }
        },
        reviewBoundary,
      );
    const postRunnerReserveMs = attemptPostRunnerReserveMs(ref.checkBudgets);
    const postRunnerTimeoutMs = (): number =>
      Math.max(postRunnerReserveMs, runnerSummary.runnerDeadlineMs + postRunnerReserveMs - Date.now());
    const coordKey = {
      installation_id: ref.payload.installation_id,
      owner: ref.payload.owner,
      repo: ref.payload.repo,
      pr_number: ref.payload.pr_number,
    };
    const launchTimeoutMs = Math.max(
      1,
      Math.min(postRunnerTimeoutMs(), EXEC_TIMEOUT_GIT_MS * 2),
    );
    const launched = await runRunnerStep<ReviewOutcome | RunnerLaunch>(
      "launch-runner",
      { retries: { limit: 0, delay: 0 }, timeout: launchTimeoutMs },
      async (): Promise<ReviewOutcome | RunnerLaunch> => {
        const coordinator = coordinatorOf(deps.env, coordKey) as CoordinatorRpc | null;
        const generation = ref.payload.generation;
        if (coordinator !== null && generation !== undefined) {
          let current = false;
          try {
            current = await coordinator.isCurrent({ attemptId: ref.attemptId, generation });
          } catch (err) {
            deps.log.warn(
              {
                ...payloadIdentityFields(ref.payload),
                attempt_id: ref.attemptId,
                error_cause: err instanceof Error ? err.message : String(err),
              },
              "coordinator generation fence read failed — the attempt is refused before launch",
            );
          }
          if (!current) {
            return {
              kind: "failed",
              failure: {
                ...preemptedFailure(ref, runnerSummary, {
                  outcome: "preempted",
                  reason: "generation",
                  supersededBy: null,
                }),
                runnerReturned: false,
              },
            };
          }
        }
        reviewBoundary.lastOperation = "review.payable_read";
        if ((await readDurablePaid(deps, ref.attemptId)).kind === "payable") {
          await ensureRunnerConfig(ref.payload, deps);
        }
        reviewBoundary.lastOperation = "review.runner";
        return launchReviewAttempt(
          deps,
          ref,
          legacyPrepared ?? summary!,
          prepareOutcome.artifact,
          prepareOutcome.llmProxy,
        );
      },
    );
    const launchedIsResult = isPhaseStepResult<ReviewOutcome | RunnerLaunch>(launched);
    if (launchedIsResult) retainDiagnostics(launched.diagnostics);
    if (launchedIsResult && launched.status === "thrown") {
      throw new RecordedFailureError(launched.recorded);
    }
    const isFailureStep = (value: ReviewOutcome | RunnerLaunch): value is PhaseFailureStep =>
      "kind" in value && value.kind === "failed";
    const launchOutcome: ReviewOutcome | RunnerLaunch = launchedIsResult ? launched.outcome : launched;
    if (isFailureStep(launchOutcome)) throw new PhaseFailed(launchOutcome.failure);
    let reviewOutcome: ReviewOutcome;
    if (!("kind" in launchOutcome)) {
      reviewOutcome = launchOutcome;
    } else {
      const launch = launchOutcome;
      try {
        await (coordinatorOf(deps.env, coordKey) as CoordinatorRpc | null)?.runnerLaunched({
          attemptId: ref.attemptId,
          generation: ref.payload.generation ?? 0,
          headSha: runnerSummary.headSha,
          startedAtMs: Date.now(),
          payload: ref.payload,
          usageWorkspaceId: ref.usageWorkspaceId,
        });
      } catch (err) {
        deps.log.warn(
          {
            ...payloadIdentityFields(ref.payload),
            attempt_id: ref.attemptId,
            error_cause: err instanceof Error ? err.message : String(err),
          },
          "coordinator runnerLaunched failed — the review continues",
        );
      }
      submitWorkflowEvents(deps, ref, [
        stepEventInput(ref, "workflow_step_started", "wait-runner", null),
      ]);
      let waited: WaitedRunner;
      try {
        const event = await step.waitForEvent<RunnerSettledEvent>("wait-runner", {
          type: RUNNER_SETTLED_EVENT,
          timeout: postRunnerTimeoutMs(),
        });
        waited = event.payload;
      } catch (err) {
        if (!(err instanceof Error && err.name === "WorkflowTimeoutError")) {
          waitPlatformFault = err;
          waitPlatformFaulted = true;
          deps.log.warn(
            {
              ...payloadIdentityFields(ref.payload),
              event: "review_wait_platform_fault",
              attempt_id: ref.attemptId,
              error_cause: `${err instanceof Error ? err.name : typeof err}: ${redactSecrets(
                err instanceof Error ? err.message : String(err),
              )}`,
            },
            "wait-runner platform fault — rethrowing without settlement so a live runner is never raced",
          );
          throw err;
        }
        waited = { outcome: "timeout" };
      }
      submitWorkflowEvents(deps, ref, [
        stepEventInput(ref, "workflow_step_completed", "wait-runner", null),
      ]);
      if (waited.outcome === "preempted") {
        throw new PhaseFailed(preemptedFailure(ref, runnerSummary, waited));
      }
      const settled = await runRunnerStep<ReviewOutcome>(
        "settle-runner",
        { retries: { limit: 0, delay: 0 }, timeout: postRunnerTimeoutMs() },
        () =>
          settleReviewAttempt(
            deps,
            ref,
            legacyPrepared ?? runnerSummary,
            prepareOutcome.artifact,
            launch,
          ),
      );
      const settledIsResult = isPhaseStepResult<ReviewOutcome>(settled);
      if (settledIsResult) retainDiagnostics(settled.diagnostics);
      if (settledIsResult && settled.status === "thrown") {
        const preempted = await preemptedAfterSettle(deps, coordKey, ref, runnerSummary);
        if (preempted !== null) throw new PhaseFailed(preempted);
        throw new RecordedFailureError(settled.recorded);
      }
      reviewOutcome = settledIsResult ? settled.outcome : settled;
      if (isFailureStep(reviewOutcome)) {
        const preempted = await preemptedAfterSettle(deps, coordKey, ref, runnerSummary);
        throw new PhaseFailed(preempted ?? reviewOutcome.failure);
      }
      const fence = await tracedStep<{ current: boolean }>(
        deps,
        ref,
        step,
        "generation-fence",
        { retries: { limit: 2, delay: 1 }, timeout: "1 minute" },
        async () => {
          const coordinator = coordinatorOf(deps.env, coordKey) as CoordinatorRpc | null;
          const generation = ref.payload.generation;
          if (coordinator === null || generation === undefined) return { current: true };
          return { current: await coordinator.isCurrent({ attemptId: ref.attemptId, generation }) };
        },
      );
      if (!fence.current) {
        throw new PhaseFailed(
          preemptedFailure(ref, runnerSummary, {
            outcome: "preempted",
            reason: "generation",
            supersededBy: null,
          }),
        );
      }
    }
    if (isFailureStep(reviewOutcome)) throw new PhaseFailed(reviewOutcome.failure);
    inPhase = "collect";
    // Collect genuinely needs the full snapshot; it loads it on demand here,
    // never as part of the paid step's runner-input construction.
    const admittedRef = { ...ref, deadlineMs: admittedDeadlineMs };
    const collected = await tracedStep<CollectStep>(deps, ref, step, "collect", async () =>
      collectAttempt(
        deps,
        admittedRef,
        legacyPrepared ?? (await loadAdmittedArtifact(deps, admittedRef, prepareOutcome.artifact)),
      ),
    );
    if (collected.kind === "settled") {
      if (collected.discharge !== undefined && !collected.discharge.discharged) {
        handedOff = true;
        await recordSettlementUnobserved(deps, ref, "collect", null, {
          class: "unknown",
          phase: "collect",
          stage: "pipeline",
          headSha: summary.headSha,
          runnerReturned: true,
          containerStateUnknown: false,
          message: "collection handed the attempt to its current owner",
          code: "review.internal.unclassified",
        }, {
          fence: settlementFenceOf(reviewOutcome.state === "persisted" ? {
            state: "persisted",
            claimedAtMs: 0,
            launchedAtMs: 0,
            persistedAtMs: reviewOutcome.persistedAtMs,
            execution: { run: { stdout: "", stderr: "", exitCode: 0 }, recheck: null, report: null, appliedProvider: null },
            checkOwedMs: null,
          } : null),
          persistedAtMs: reviewOutcome.state === "persisted" ? reviewOutcome.persistedAtMs : null,
          errorClass: null,
          discharge: collected.discharge,
        });
        return;
      }
      return;
    }
    if (collected.kind === "failed") throw new PhaseFailed(collected.failure);
    inPhase = "publish";
    const published = await tracedStep<PublishResult | PhaseFailureStep>(
      deps,
      ref,
      step,
      "publish",
      () => publishAttempt(deps, ref, collected.collected.publicationId),
    );
    // An `ok` here is a delivery acknowledgement: what it discharged is owed or
    // not, and the publication/Check lanes hold whatever it left (their own
    // durable marks were written by the phase).
    if ("failure" in published) throw new PhaseFailed(published.failure);
  } catch (err) {
    if (waitPlatformFaulted) throw waitPlatformFault;
    // A recorded thrown failure is re-raised OUTSIDE its step as plain data:
    // its classification and transient facts survive replay unchanged.
    const recorded = err instanceof RecordedFailureError ? err.record : null;
    const thrownError =
      recorded !== null
        ? rebuiltError(recorded.error)
        : err instanceof PhaseTransientError
          ? err.cause
          : err;
    const transient = recorded?.transient ?? transientFactsOf(err);
    const failure =
      recorded !== null
        ? recorded.failure
        : err instanceof PhaseFailed
          ? err.failure
          : phaseFailureRecord(
              {
                phase: inPhase,
                stage: transient?.stage ?? "pipeline",
                headSha: transient?.headSha ?? summary?.headSha ?? null,
                runnerReturned: transient?.runnerReturned ?? summary !== null,
                tier: ref.level,
                budgetMs: summary?.runnerEffectiveMs ?? 0,
                ...(summary === null ? {} : { limitedBy: summary.runnerLimitedBy }),
                changedLines: summary?.observedChangedLines ?? null,
                sendAttemptPublicationId: transient?.sendAttemptPublicationId ?? null,
              },
              err instanceof PhaseTransientError ? err.cause : err,
            );
    if (failure?.headSha !== undefined && failure.headSha !== null) cleanup.headSha = failure.headSha;
    if (failure?.class === "unknown" && failure.containerStateUnknown) cleanup.unproven = true;
    // The settlement and the teardown share ONE effective failure: an
    // unclassified throw still settles as an ordinary failure, and any process
    // evidence it carries must reach cleanup just the same.
    const settleFailure = failure ?? ordinaryFailure(thrownError, inPhase, summary, transient);
    if (
      failure !== null &&
      failure.class === "container-lost" &&
      failureCodeOf(failure) === "review.container.lost_before_paid"
    ) {
      prePaidContainerLoss = {
        headSha: failure.headSha ?? summary?.headSha ?? ref.payload.head_sha ?? null,
      };
    }
    // The originating invocation issued the paid exec and lost its reply: the
    // child may still run and its result can never be collected, so cleanup
    // destroys the container as the stop proof before releasing the guard
    // (I-000913). A fencing unknown never sets this.
    if (failure?.class === "unknown" && failure.paidChildMayRun === true) {
      cleanup.stopPaidChild = true;
    }
    // The recovery lane's final observation can ride ANY failure class: a
    // recovered non-zero exit, budget signal or unconfirmed completion still
    // observed the process exit. Forward it so teardown records the truth
    // instead of synthesizing "unavailable".
    if (settleFailure?.stopReason !== undefined) {
      cleanup.stopReason = settleFailure.stopReason;
      cleanup.observation = settleFailure.observation ?? null;
    }
    const moved = failure?.class === "moved-head" ? { headSha: failure.headSha } : null;
    movedHeadFailure = moved;
    // A callback that threw before returning its recorded handoff (an
    // unexpected fault) still leaves its batch in this isolate's buffer. Merge
    // it with the retained handoff through the counter-preserving path: the
    // prepare cuts survive, and only the NEW drops are added.
    const fallback = drainSandboxDiagnostics(ref.attemptId);
    if (fallback.length > 0) {
      const bounded = boundDiagnostics({ kind: "failure" }, [
        ...pendingHandoff.diagnostics,
        ...fallback,
      ]);
      pendingHandoff = mergeHandoffs(
        {
          diagnostics: [],
          dropped_batches: pendingHandoff.dropped_batches,
          dropped_events: pendingHandoff.dropped_events,
          dropped_bytes: pendingHandoff.dropped_bytes,
        },
        bounded,
      );
    }
    /** This invocation's settlement passes: the first one may hand back to the retry. */
    let settlementAttempt = 0;
    const settlementResult = await tracedStep<{ settled: boolean; settlement: "concluded" | "owed"; cleanupHeld?: boolean }>(
      deps,
      ref,
      step,
      "settle-failure",
      { retries: { limit: 1, delay: 1 }, timeout: "5 minutes" },
      async (ctx: WorkflowStepContext) => {
        const deliveryKey = deliveryKeyOf(ref.payload);
        const handoff = await readAttemptHandoff(deps.env.DB, deliveryKey);
        if (handoff !== null && handoff.settledMs !== null) {
          // The settlement already completed; an interruption before the step
          // checkpoint may have lost its fact. The recovery write is fenced by
          // the store: it lands only while no REAL settlement row exists.
          enqueueTrace(deps, ref.attemptId, (tsMs) =>
            appendSettlementFinished(deps.env.DB, {
              source: "workflow",
              event: "workflow_settlement_finished",
              attempt_id: ref.attemptId,
              delivery_key: deliveryKey,
              workflow_instance: ref.attemptId,
              data: {
                kind: null,
                detail: "settlement already marked on the handoff — recovery records the settled effects",
              },
              ts_ms: tsMs,
            }),
          );
          return { settled: true, settlement: "concluded" as const };
        }
        if (handoff !== null) await beginAttemptSettlement(deps.env.DB, deliveryKey, Date.now());
        // Adoption is a first-class result: a persisted paid result that this
        // settlement published is a NORMAL step outcome, so the unrecognized
        // error that brought the instance here is not rethrown afterwards.
        const settledFailure = failure ?? ordinaryFailure(thrownError, inPhase, summary, transient);
        const settlement = await settleAttemptFailureResult(deps, ref, settledFailure, summary);
        const outcome = settlement.outcome;
        /**
         * A persisted result whose adoption faulted BEFORE any journal existed:
         * the step's own bounded `retries` are the no-paid-replay route that can
         * still publish it, so every pass but the last hands the step back to
         * the platform, and the last one states the owed outcome.
         *
         * The owed row is NOT a failure: the route's generic replay leaves a
         * persisted result with no journal untouched (`adoptablePersistedSql`),
         * so nothing forecloses a later adoption of the same paid work.
         */
        settlementAttempt += 1;
        if (settlement.adoptionRetryable && settlementAttempt < SETTLEMENT_ADOPTION_PASSES) {
          throw new Error(
            "settlement adoption faulted before the publication journal existed — the step's one bounded retry re-attempts it",
          );
        }
        // A real return: the store's atomic guard decides whether the fact
        // lands and embeds the handoff's effects in the same statement. No
        // separate read runs in the ordered chain.
        enqueueTrace(deps, ref.attemptId, (tsMs) =>
          appendSettlementFinished(deps.env.DB, {
            source: "workflow",
            event: "workflow_settlement_finished",
            attempt_id: ref.attemptId,
            delivery_key: deliveryKey,
            workflow_instance: ref.attemptId,
            data: { kind: outcome.kind },
            ts_ms: tsMs,
          }),
        );
        // Only a genuinely unadopted conclusion rethrows the step's own error:
        // an adoption already published the durable result and the workflow
        // must return normally from this step.
        if (failure === null && outcome.kind !== "unknown" && !settlement.adopted) throw thrownError;
        if (outcome.kind !== "unknown" && settlement.discharge.discharged) {
          return { settled: true, settlement: "concluded" as const };
        }
        // The settlement did NOT discharge its work: a publish acknowledgment
        // whose proof/lifecycle/Check effects are still owed, or a conclusion
        // that reached none. Its handoff (`settling_ms`, written above) is the
        // recovery lane's entry, and the owed row names that lane.
        const handoffOwner = settlement.discharge.discharged ? null : settlement.discharge.owner;
        // Every unobserved outcome stays owed, operator-owned included: the row that
        // declares the attempt owed must not tear its own launch down.
        if (outcome.kind === "unknown" || (handoffOwner !== null && settlement.fence.owner !== "operator")) {
          settlementOwed = true;
        }
        await recordSettlementUnobserved(deps, ref, "settle-failure", ctx.attempt, settledFailure, {
          fence: settlement.fence,
          persistedAtMs: settlement.persistedAtMs,
          errorClass: settlement.errorClass,
          discharge: settlement.discharge,
        });
        return {
          settled: false,
          settlement: "owed" as const,
          ...(settlementOwed ? { cleanupHeld: true } : {}),
        };
      },
    );
    settlementOwed = settlementOwed || settlementResult.cleanupHeld === true;
    settlementConcluded = settlementResult.settled === true;
    if (moved !== null) {
      await tracedStep<{ recorded: true }>(
        deps,
        ref,
        step,
        "successor",
        { retries: { limit: 0, delay: 0 }, timeout: "5 minutes" },
        async () => {
          await recordSuccessor(deps, ref, moved, enqueueSuccessor);
          return { recorded: true };
        },
      );
    }
  } finally {
    // The live host's adoption right ends with its own instance; a successor
    // host (the scheduled lane) may then take the attempt by CAS.
    await releaseAdoptionFence(deps.env.DB, {
      attemptId: ref.attemptId,
      owner: ref.attemptId,
      nowMs: Date.now(),
    }).catch(() => false);
    await (coordinatorOf(deps.env, {
      installation_id: ref.payload.installation_id,
      owner: ref.payload.owner,
      repo: ref.payload.repo,
      pr_number: ref.payload.pr_number,
    }) as CoordinatorRpc | null)
      ?.attemptFinished({ attemptId: ref.attemptId, generation: ref.payload.generation ?? 0 })
      .catch(() => undefined);
    try {
      if (!waitPlatformFaulted) {
        const cleaned = await tracedStep<{ cleaned: boolean; skipped: boolean }>(
          deps,
          ref,
          step,
          "cleanup",
          { retries: { limit: 0, delay: 0 }, timeout: "5 minutes" },
          async () => {
            // An owed settlement keeps its launch for the lane that owns it — but
            // stop evidence only THIS invocation holds is never held with it: a
            // lost paid reply must still be stopped here, and a recovered process
            // observation is the only proof of that stop any host will ever have.
            const stopEvidence = cleanup.stopPaidChild === true || cleanup.observation != null;
            if (handedOff || (settlementOwed && !stopEvidence)) {
              return { cleaned: false, skipped: true };
            }
            await cleanupAttempt(deps, ref, cleanup);
            return { cleaned: true, skipped: false };
          },
        );
        cleanupCompleted = cleaned.cleaned === true && cleaned.skipped === false;
        // Re-admission runs ONLY after the lost container was cleaned up and the
        // terminal failure settled with nothing owed: one bounded replacement.
        if (
          cleanupCompleted &&
          !settlementOwed &&
          settlementConcluded &&
          movedHeadFailure === null &&
          prePaidContainerLoss !== null &&
          ref.payload.container_loss_retry_of === undefined
        ) {
          const loss = prePaidContainerLoss;
          await tracedStep<{ recorded: true }>(
            deps,
            ref,
            step,
            "container-loss-retry",
            { retries: { limit: 0, delay: 0 }, timeout: "5 minutes" },
            async () => {
              await recordContainerLossRetry(deps, ref, loss, enqueueSuccessor);
              return { recorded: true };
            },
          );
        }
      }
    } finally {
      try {
        // The one diagnostic checkpoint: all domain work (including cleanup)
        // has had its opportunity, and the write cannot change the outcome.
        warnDroppedDiagnostics(deps, ref, pendingHandoff);
        await persistAttemptDiagnostics(deps, step, ref.attemptId, pendingHandoff);
      } finally {
        // Every fact of the attempt has been submitted; the shared clock stops
        // only after the trace tail actually drains.
        releaseTraceClockWhenDrained(deps, ref.attemptId);
      }
    }
  }
}

/**
 * A thrown error with no failure record: the rebuilt object is used for its
 * MESSAGE only — extracted without `instanceof`, with a leading `"<name>: "`
 * stripped — and settled as the ordinary branch those errors take.
 *
 * `runnerReturned` is the one fact the throw site may outrank the attempt row
 * with: a rebuilt throw from the engine (a step that timed out) observed
 * nothing, while the settlement's `paid-unknown` guard reads that field to
 * decide whether an unconfirmed row may be concluded.
 */
export function ordinaryFailure(
  err: unknown,
  phase: AttemptPhase,
  summaryOrPrepared: ReviewExecutionSummary | PreparedAttempt | null,
  transient?: PhaseTransientError["facts"],
): PhaseFailure {
  const summary =
    summaryOrPrepared === null
      ? null
      : "recheckPresent" in summaryOrPrepared
        ? summaryOrPrepared
        : reviewExecutionSummaryOf(summaryOrPrepared);
  let raw: string;
  try {
    raw = err instanceof Error ? String(err.message) : safeStringify(err);
  } catch {
    raw = "(unprintable throw value)";
  }
  const errorClass = transient?.errorClass ?? errorClassOf(err);
  const message = raw.replace(/^[A-Za-z][\w.]*Error: /, "");
  // The rebuilt throw still carries the throw site's process evidence.
  const evidence = err !== null && typeof err === "object" ? teardownEvidenceOf(err) : {};
  return {
    class: "failure",
    phase,
    stage: transient?.stage ?? "pipeline",
    headSha: transient?.headSha ?? summary?.headSha ?? null,
    runnerReturned: transient?.runnerReturned ?? false,
    message,
    cause: errorCauseText(err) ?? (errorClass === undefined ? message : `${errorClass}: ${message}`),
    ...(transient?.lastStage === undefined ? {} : { lastStage: transient.lastStage }),
    ...(errorClass === undefined ? {} : { errorClass }),
    sendAttemptPublicationId: transient?.sendAttemptPublicationId ?? null,
    rateLimited: transient?.rateLimited ?? null,
    ...evidence,
  };
}

function errorCauseText(err: unknown): string | undefined {
  if (err === null || typeof err !== "object") return undefined;
  try {
    if (!("cause" in err)) return undefined;
    const cause = (err as Error).cause;
    return typeof cause === "string" && cause !== "" ? cause : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One instance per admitted attempt. The instance id IS the attempt id, so the
 * platform's own id uniqueness is a second fence under the consumer's D1 claim,
 * and a restart addresses the same attempt.
 */
export class ReviewWorkflow extends WorkflowEntrypoint<ReviewWorkflowEnv, AttemptRef> {
  async run(event: Readonly<WorkflowEvent<AttemptRef>>, step: WorkflowStep): Promise<void> {
    // Trace writes are diagnostics: they ride the invocation's own lifetime and
    // never delay a step.
    const deps = createProcessDeps(this.env, undefined, undefined, {
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });
    const queue = this.env.REVIEW_QUEUE;
    await runReviewAttemptWorkflow(deps, event.payload, step, (payload) =>
      queue.send(payload).then(() => undefined),
    );
  }
}

async function ensureHostChannel(deps: ProcessDeps, ref: AttemptRef): Promise<"ready" | "paused"> {
  if (deps.appCommenters.has(ref.payload.botRef.appId)) return "ready";
  return hydrateAttemptHost(ref.payload, deps);
}

async function recordSuccessor(
  deps: ProcessDeps,
  ref: AttemptRef,
  moved: { headSha: string | null },
  enqueueSuccessor: SuccessorQueue,
): Promise<void> {
  const fields = { ...payloadIdentityFields(ref.payload), attempt_id: ref.attemptId };
  if (moved.headSha === null) {
    deps.log.warn(
      { ...fields, event: "review_moved_head_no_successor" },
      "the attempt row carries another caller's identity and the checkout never observed a head — nothing to re-admit",
    );
    submitWorkflowEvents(deps, ref, [successorEventInput(ref, "none", null)]);
    return;
  }
  const intent = successorIntentOf(ref.payload, moved.headSha);
  if (intent === null) return;
  const stored = await recordSuccessorIntent(deps.env.DB, {
    dedupeKey: intent.dedupeKey,
    payload: intent.payload,
    nowMs: Date.now(),
  });
  try {
    await enqueueSuccessor(stored.payload);
    await markSuccessorDelivered(deps.env.DB, intent.dedupeKey, stored.generation, Date.now());
    deps.log.warn(
      { ...fields, event: "review_moved_head_successor", head_sha: moved.headSha },
      "moved head settled as skipped — the observed head was re-admitted so a new attempt owns it",
    );
    submitWorkflowEvents(deps, ref, [successorEventInput(ref, "enqueued", moved.headSha)]);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(
      { ...fields, event: "review_successor_enqueue_failed", head_sha: moved.headSha },
      `the moved head's successor is recorded and owed — the recovery pass will deliver it (${detail})`,
    );
    submitWorkflowEvents(deps, ref, [successorEventInput(ref, "owed", moved.headSha)]);
  }
}

function containerLossRetryEventInput(
  ref: AttemptRef,
  outcome: "enqueued" | "owed",
  headSha: string | null,
): AttemptEventInput {
  return {
    ...successorEventInput(ref, outcome, headSha),
    data: { outcome, head_sha: headSha, container_loss_retry_of: ref.attemptId },
  };
}

/**
 * Persist and deliver the single replacement delivery for a confirmed
 * pre-paid container loss through the same durable successor outbox the
 * moved-head path uses, so a transient queue failure stays owed for
 * `reconcileReviewRoute`.
 */
async function recordContainerLossRetry(
  deps: ProcessDeps,
  ref: AttemptRef,
  loss: { headSha: string | null },
  enqueueSuccessor: SuccessorQueue,
): Promise<void> {
  const fields = { ...payloadIdentityFields(ref.payload), attempt_id: ref.attemptId };
  const intent = containerLossRetryIntentOf(ref.payload, ref.attemptId, loss.headSha);
  if (intent === null) return;
  const stored = await recordSuccessorIntent(deps.env.DB, {
    dedupeKey: intent.dedupeKey,
    payload: intent.payload,
    nowMs: Date.now(),
  });
  try {
    await enqueueSuccessor(stored.payload);
    await markSuccessorDelivered(deps.env.DB, intent.dedupeKey, stored.generation, Date.now());
    deps.log.warn(
      { ...fields, event: "review_container_loss_retry_enqueued", head_sha: stored.payload.head_sha },
      "confirmed pre-paid container loss re-admitted as one bounded replacement delivery",
    );
    submitWorkflowEvents(deps, ref, [containerLossRetryEventInput(ref, "enqueued", stored.payload.head_sha)]);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(
      { ...fields, event: "review_container_loss_retry_owed", head_sha: stored.payload.head_sha },
      `the container-loss replacement is recorded and owed — the recovery pass will deliver it (${detail})`,
    );
    submitWorkflowEvents(deps, ref, [containerLossRetryEventInput(ref, "owed", stored.payload.head_sha)]);
  }
}
