import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepContext,
} from "cloudflare:workers";
import type { ReviewJobPayload } from "../contracts/review-job";
import {
  createProcessDeps,
  ensureRunnerConfig,
  hydrateAttemptHost,
} from "../pipeline/consumer";
import {
  cleanupAttempt,
  collectAttempt,
  prepareAttempt,
  publishAttempt,
  reviewAttempt,
  readDurablePaid,
  settleAttemptFailure,
  phaseFailureRecord,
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
  type ProcessOutcome,
  type ReviewOutcome,
  type TransientFacts,
} from "../pipeline/review-attempt-execution";
import { ConfigUnresolvedError } from "../pipeline/review-attempt";
import { RESULT_READ_NONCE_PLACEHOLDER } from "../pipeline/gitops";
import type { SandboxStopReason, SandboxTeardownObservation } from "../pipeline/sandbox";
import {
  acquireAttemptEventClock,
  drainSandboxDiagnostics,
  nextAttemptEventMs,
  readAttemptEventClock,
  releaseAttemptEventClock,
} from "../pipeline/sandbox-observer";
import { appendAttemptEvents, appendSettlementFinished } from "../store/attempt-log-store";
import type { AttemptEventInput } from "../contracts/log-event";
import { POST_RUNNER_READ_BUDGET_MS, STEP_RESULT_MAX_BYTES, STEP_RESULT_SAFETY_BYTES } from "../review-budget";
import {
  beginAttemptSettlement,
  deliveryKeyOf,
  markSuccessorDelivered,
  readAttemptHandoff,
  recordSuccessorIntent,
  successorIntentOf,
} from "../store/review-route-store";
import type { Env } from "../worker/env";
import type { PipelineEnv } from "../pipeline/review-attempt-execution";

/** The Worker env a Workflow instance sees (the platform binding intersection). */
export type ReviewWorkflowEnv = Env & PipelineEnv;

/** How the workflow re-admits a head that displaced the frozen identity. */
export type SuccessorQueue = (payload: ReviewJobPayload) => Promise<void>;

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

/** Aggregate diagnostic bytes one step result may carry. */
const DIAGNOSTIC_TOTAL_MAX_BYTES = 256 * 1024;
/** Best-effort prepare-path write budget when the handoff leaves the step result. */
const PREPARE_DIAGNOSTIC_BUDGET_MS = 2_000;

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
  prepared: PreparedAttempt | null,
): RecordedThrown {
  const effective = err instanceof PhaseTransientError ? err.cause : err;
  const failure = phaseFailureRecord(
    {
      phase,
      stage: transient?.stage ?? "pipeline",
      headSha: transient?.headSha ?? prepared?.headSha ?? null,
      runnerReturned: transient?.runnerReturned ?? prepared !== null,
      tier: ref.level,
      budgetMs: prepared?.runnerEffectiveMs ?? 0,
      ...(prepared === null ? {} : { limitedBy: prepared.runnerLimitedBy }),
      changedLines: prepared?.observedChangedLines ?? null,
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
          message: boundRecordedText(failure.message),
          ...(failure.cause === undefined ? {} : { cause: boundRecordedText(failure.cause) }),
          ...(failure.lastStage === undefined ? {} : { lastStage: boundRecordedText(failure.lastStage) }),
          ...(failure.errorClass === undefined ? {} : { errorClass: boundRecordedText(failure.errorClass) }),
        };
  const boundedTransient =
    transient === undefined
      ? undefined
      : {
          ...transient,
          ...(transient.lastStage === undefined ? {} : { lastStage: boundRecordedText(transient.lastStage) }),
          ...(transient.errorClass === undefined ? {} : { errorClass: boundRecordedText(transient.errorClass) }),
        };
  const cause = errorCauseText(effective);
  // An unclassified throw keeps no PhaseFailure, so its process evidence must
  // ride the recorded error itself or `ordinaryFailure` cannot restore it.
  const evidence = effective !== null && typeof effective === "object" ? teardownEvidenceOf(effective) : {};
  return {
    failure: boundedFailure,
    transient: boundedTransient,
    error: {
      name: boundRecordedText(effective instanceof Error ? effective.name : "Error"),
      message: boundRecordedText(effective instanceof Error ? effective.message : String(effective)),
      ...(cause === undefined ? {} : { cause: boundRecordedText(cause) }),
      ...evidence,
    },
  };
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
  outcome: PrepareStep,
  batches: AttemptEventInput[][],
): Promise<PhaseStepResult<PrepareStep> | PrepareStep> {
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
): AttemptEventInput {
  return {
    source: "workflow",
    event,
    attempt_id: ref.attemptId,
    delivery_key: deliveryKeyOf(ref.payload),
    workflow_instance: ref.attemptId,
    data: { step: name, step_attempt: attempt, ...data },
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

  const submitFailed = (attempt: number | null, err: unknown): void => {
    submitWorkflowEvents(deps, ref, [
      stepEventInput(ref, "workflow_step_failed", name, attempt, {
        error_class: errorClassOf(err) ?? null,
        detail: boundRecordedText(err instanceof Error ? err.message : String(err)),
      }),
    ]);
  };

  const traced = async (ctx: WorkflowStepContext): Promise<T> => {
    const attempt = ctx.attempt;
    latestAttempt = attempt;
    submitWorkflowEvents(deps, ref, [stepEventInput(ref, "workflow_step_started", name, attempt)]);
    try {
      const result = await callback(ctx);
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
        submitWorkflowEvents(deps, ref, [
          stepEventInput(ref, "workflow_step_failed", name, attempt, {
            error_class: recorded.error.name,
            detail: boundRecordedText(recorded.error.message),
          }),
        ]);
      }
      terminal.add(attempt);
      return result;
    } catch (err) {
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
    } else if (!terminal.has(latestAttempt) && !platformFailed.has(latestAttempt)) {
      platformFailed.add(latestAttempt);
      submitFailed(latestAttempt, err);
    }
    throw err;
  }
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
  // A resumed invocation must not issue timestamps before facts already written
  // for this attempt: acquire the shared clock (one owner) seeded from the
  // persisted floor. One bounded, best-effort read at workflow start, outside
  // every domain step. Overlapping invocations each hold their own owner, so a
  // tail release decrements rather than erasing a live clock.
  acquireAttemptEventClock(
    ref.attemptId,
    await readAttemptEventClock(deps.env.DB, ref.attemptId, deliveryKeyOf(ref.payload)),
  );
  const cleanup: CleanupInput = {};
  let prepared: PreparedAttempt | null = null;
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
    if ((await ensureHostChannel(deps, ref)) === "paused") {
      await settleSkippedRow(deps, ref.payload, ref.payload.head_sha, "review paused", { paused: true });
      return;
    }
    const step1 = await tracedStep<PhaseStepResult<PrepareStep> | PrepareStep>(
      deps,
      ref,
      step,
      "prepare",
      async (): Promise<PhaseStepResult<PrepareStep> | PrepareStep> => {
        try {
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
              const outcome: PrepareStep = { kind: "failed", failure };
              return boundPrepareResult(deps, ref, outcome, drainSandboxDiagnostics(ref.attemptId));
            }
            throw err;
          }
          const outcome = await prepareAttempt(deps, ref);
          // The recorded step result is the durable handoff: a replay reuses it.
          return boundPrepareResult(deps, ref, outcome, drainSandboxDiagnostics(ref.attemptId));
        } catch (err) {
          const batches = drainSandboxDiagnostics(ref.attemptId);
          const recorded = recordThrownFailure(ref, "prepare", transientFactsOf(err), err, null);
          if (recorded.failure === null) {
            // Transient/unclassified: the step MUST fail so the platform retries
            // it, and the ORIGINAL error (cause included) is what the retry sees.
            // The drained diagnostics are persisted best-effort first.
            await persistBatchesBounded(deps, batches, PREPARE_DIAGNOSTIC_BUDGET_MS);
            throw err;
          }
          // A classified terminal prepare failure may hand off a replayable record.
          const bounded = boundPhaseStepResult<PrepareStep, PhaseStepResult<PrepareStep>>(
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
    const step1IsResult = isPhaseStepResult<PrepareStep>(step1);
    if (step1IsResult) retainDiagnostics(step1.diagnostics);
    if (step1IsResult && step1.status === "thrown") {
      throw new RecordedFailureError(step1.recorded);
    }
    const prepareOutcome: PrepareStep = step1IsResult ? step1.outcome : step1;
    if (prepareOutcome.kind === "settled") return;
    if (prepareOutcome.kind === "failed") throw new PhaseFailed(prepareOutcome.failure);
    prepared = prepareOutcome.prepared;
    const handoff = prepared;
    cleanup.headSha = handoff.headSha;
    const remainingMs = Math.max(1, handoff.runnerDeadlineMs - Date.now());
    inPhase = "review";
    const reviewed = await tracedStep<PhaseStepResult<ReviewOutcome> | ReviewOutcome>(
      deps,
      ref,
      step,
      "review",
      {
        retries: { limit: 0, delay: 0 },
        timeout: remainingMs + POST_RUNNER_READ_BUDGET_MS,
      },
      async (): Promise<PhaseStepResult<ReviewOutcome> | ReviewOutcome> => {
        try {
          if ((await readDurablePaid(deps, ref.attemptId)).kind === "payable") {
            await ensureRunnerConfig(ref.payload, deps);
          }
          const outcome = await reviewAttempt(deps, ref, handoff);
          const bounded = boundPhaseStepResult(
            drainSandboxDiagnostics(ref.attemptId),
            (diagnostics) => ({ status: "ok" as const, outcome, diagnostics, recorded: null }),
            outcome,
          );
          if (bounded.fallback) {
            // The paid return path never waits: fire-and-forget, live-tail warned.
            warnFallbackDiagnostics(deps, ref, bounded.handoff);
            persistFallbackDiagnostics(deps, bounded.outOfBand);
          }
          return bounded.result;
        } catch (err) {
          // Review failures are not retried by policy: record them with the handoff.
          const transient = transientFactsOf(err);
          const recorded = recordThrownFailure(ref, "review", transient, err, handoff);
          const bounded = boundPhaseStepResult<ReviewOutcome, PhaseStepResult<ReviewOutcome>>(
            drainSandboxDiagnostics(ref.attemptId),
            (diagnostics) => ({ status: "thrown" as const, outcome: null, diagnostics, recorded }),
            { status: "thrown" as const, outcome: null, diagnostics: emptyHandoff(), recorded },
          );
          if (bounded.fallback) {
            warnFallbackDiagnostics(deps, ref, bounded.handoff);
            persistFallbackDiagnostics(deps, bounded.outOfBand);
          }
          return bounded.result;
        }
      },
    );
    const reviewedIsResult = isPhaseStepResult<ReviewOutcome>(reviewed);
    if (reviewedIsResult) retainDiagnostics(reviewed.diagnostics);
    if (reviewedIsResult && reviewed.status === "thrown") {
      throw new RecordedFailureError(reviewed.recorded);
    }
    const reviewOutcome: ReviewOutcome = reviewedIsResult ? reviewed.outcome : reviewed;
    if ("failure" in reviewOutcome) throw new PhaseFailed(reviewOutcome.failure);
    inPhase = "collect";
    const collected = await tracedStep<CollectStep>(deps, ref, step, "collect", () =>
      collectAttempt(deps, ref, handoff),
    );
    if (collected.kind === "settled") return;
    if (collected.kind === "failed") throw new PhaseFailed(collected.failure);
    inPhase = "publish";
    const published = await tracedStep<ProcessOutcome | PhaseFailureStep>(
      deps,
      ref,
      step,
      "publish",
      () => publishAttempt(deps, ref, collected.collected.publicationId),
    );
    if ("failure" in published) throw new PhaseFailed(published.failure);
  } catch (err) {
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
                headSha: transient?.headSha ?? prepared?.headSha ?? null,
                runnerReturned: transient?.runnerReturned ?? prepared !== null,
                tier: ref.level,
                budgetMs: prepared?.runnerEffectiveMs ?? 0,
                ...(prepared === null ? {} : { limitedBy: prepared.runnerLimitedBy }),
                changedLines: prepared?.observedChangedLines ?? null,
                sendAttemptPublicationId: transient?.sendAttemptPublicationId ?? null,
              },
              err instanceof PhaseTransientError ? err.cause : err,
            );
    if (failure?.headSha !== undefined && failure.headSha !== null) cleanup.headSha = failure.headSha;
    if (failure?.class === "unknown" && failure.containerStateUnknown) cleanup.unproven = true;
    // The settlement and the teardown share ONE effective failure: an
    // unclassified throw still settles as an ordinary failure, and any process
    // evidence it carries must reach cleanup just the same.
    const settleFailure = failure ?? ordinaryFailure(thrownError, inPhase, prepared, transient);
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
    await tracedStep<{ settled: true }>(
      deps,
      ref,
      step,
      "settle-failure",
      { retries: { limit: 1, delay: 1 }, timeout: "5 minutes" },
      async () => {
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
          return { settled: true };
        }
        if (handoff !== null) await beginAttemptSettlement(deps.env.DB, deliveryKey, Date.now());
        const outcome = await settleAttemptFailure(
          deps,
          ref,
          settleFailure,
          prepared,
        );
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
        if (failure === null && outcome.kind !== "unknown") throw thrownError;
        return { settled: true };
      },
    );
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
    try {
      await tracedStep<{ cleaned: true }>(
        deps,
        ref,
        step,
        "cleanup",
        { retries: { limit: 0, delay: 0 }, timeout: "5 minutes" },
        async () => {
          await cleanupAttempt(deps, ref, cleanup);
          return { cleaned: true };
        },
      );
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
  prepared: PreparedAttempt | null,
  transient?: PhaseTransientError["facts"],
): PhaseFailure {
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
    headSha: transient?.headSha ?? prepared?.headSha ?? null,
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
