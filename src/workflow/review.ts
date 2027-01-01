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

const DIAGNOSTIC_TOTAL_MAX_BYTES = 256 * 1024;
const PREPARE_DIAGNOSTIC_BUDGET_MS = 2_000;

const SECRETS_READ_BUDGET_MS = 500;

const SETTLEMENT_ADOPTION_PASSES = 2;

type DiagnosticHandoff = {
  diagnostics: AttemptEventInput[][];
  dropped_batches: number;
  dropped_events: number;
  dropped_bytes: number;
};

type RecordedThrown = {
  failure: PhaseFailure | null;
  transient: TransientFacts | undefined;
  error: {
    name: string;
    message: string;
    cause?: string;
    observation?: SandboxTeardownObservation;
    stopReason?: SandboxStopReason;
  };
};

type BoundaryFacts = {
  lastOperation: string;
  persisted: "persisted" | "unknown";
  persistedAtMs: number | null;
  checkpointed: boolean;
};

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

const RECORDED_TEXT_MAX_BYTES = 16 * 1024;
const RECORDED_TRUNCATION_MARKER = "…[truncated]";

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

function diagnosticPriority(batch: AttemptEventInput[]): "repeated" | "ordinary" | "terminal" {
  let repeated = batch.length > 0;
  for (const event of batch) {
    if (event.event === "sandbox_process_observed") {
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
    return { result: plain, handoff: fallbackHandoff(), fallback: true, outOfBand: batches };
  }
}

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

function recordThrownFailure(
  ref: AttemptRef,
  phase: AttemptPhase,
  transient: TransientFacts | undefined,
  err: unknown,
  summary: ReviewExecutionSummary | null,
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

async function stepSanitizer(
  deps: ProcessDeps,
  attemptId: string,
): Promise<(text: string) => string | null> {
  const read = await boundedBestEffort(diagnosticSanitizer(deps, attemptId), SECRETS_READ_BUDGET_MS);
  return read === null ? (): null => null : read.value;
}

function rebuiltError(record: RecordedThrown["error"]): Error {
  const rebuilt = new Error(record.message);
  rebuilt.name = record.name;
  if (record.cause !== undefined) rebuilt.cause = record.cause;
  if (record.stopReason !== undefined) {
    Object.assign(rebuilt, { observation: record.observation, stopReason: record.stopReason });
  }
  return rebuilt;
}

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
  }
}

const traceQueues = new WeakMap<ProcessDeps, { tail: Promise<unknown> }>();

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
      { require: "workflow_pre_return_checkpoint" },
    );
    facts.checkpointed = written > 0;
  } catch {
    facts.checkpointed = false;
  }
}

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

function warnDiagnosticGap(deps: ProcessDeps, ref: AttemptRef, cause: string, message: string): void {
  deps.log.error(
    { ...payloadIdentityFields(ref.payload), attempt_id: ref.attemptId, error_cause: cause },
    message,
  );
}

async function recordSettlementUnobserved(
  deps: ProcessDeps,
  ref: AttemptRef,
  step: string,
  attempt: number | null,
  failure: PhaseFailure,
  facts: {
    fence: SettlementFence;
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
  let latestAttempt: number | null = null;
  const terminal = new Set<number>();
  const platformFailed = new Set<number>();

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
      if (platformFailed.has(attempt)) return result;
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
    if (latestAttempt === null) {
      submitFailed(null, err);
    } else if (terminal.has(latestAttempt)) {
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
  let pendingHandoff: DiagnosticHandoff = emptyHandoff();
  const retainDiagnostics = (handoff: DiagnosticHandoff): void => {
    pendingHandoff = mergeHandoffs(pendingHandoff, handoff);
  };
  try {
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
            await persistAdoptionInput(deps, ref);
            const admission = await readInputAdmission(deps.env.DB, ref.attemptId);
            if (admission === null) {
              throw new Error("the admitted input has no decision on the attempt — refusing the paid step");
            }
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
            await persistBatchesBounded(deps, batches, PREPARE_DIAGNOSTIC_BUDGET_MS);
            throw err;
          }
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
    const admittedDeadlineMs = ref.deadlineMs;
    const admission = await readInputAdmission(deps.env.DB as never, ref.attemptId);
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
    if ("failure" in published) throw new PhaseFailed(published.failure);
  } catch (err) {
    if (waitPlatformFaulted) throw waitPlatformFault;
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
    if (failure?.class === "unknown" && failure.paidChildMayRun === true) {
      cleanup.stopPaidChild = true;
    }
    if (settleFailure?.stopReason !== undefined) {
      cleanup.stopReason = settleFailure.stopReason;
      cleanup.observation = settleFailure.observation ?? null;
    }
    const moved = failure?.class === "moved-head" ? { headSha: failure.headSha } : null;
    movedHeadFailure = moved;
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
        const settledFailure = failure ?? ordinaryFailure(thrownError, inPhase, summary, transient);
        const settlement = await settleAttemptFailureResult(deps, ref, settledFailure, summary);
        const outcome = settlement.outcome;
        settlementAttempt += 1;
        if (settlement.adoptionRetryable && settlementAttempt < SETTLEMENT_ADOPTION_PASSES) {
          throw new Error(
            "settlement adoption faulted before the publication journal existed — the step's one bounded retry re-attempts it",
          );
        }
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
        if (failure === null && outcome.kind !== "unknown" && !settlement.adopted) throw thrownError;
        if (outcome.kind !== "unknown" && settlement.discharge.discharged) {
          return { settled: true, settlement: "concluded" as const };
        }
        const handoffOwner = settlement.discharge.discharged ? null : settlement.discharge.owner;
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
            const stopEvidence = cleanup.stopPaidChild === true || cleanup.observation != null;
            if (handedOff || (settlementOwed && !stopEvidence)) {
              return { cleaned: false, skipped: true };
            }
            await cleanupAttempt(deps, ref, cleanup);
            return { cleaned: true, skipped: false };
          },
        );
        cleanupCompleted = cleaned.cleaned === true && cleaned.skipped === false;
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
        warnDroppedDiagnostics(deps, ref, pendingHandoff);
        await persistAttemptDiagnostics(deps, step, ref.attemptId, pendingHandoff);
      } finally {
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
