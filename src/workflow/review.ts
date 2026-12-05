import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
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
  type AttemptRef,
  type CleanupInput,
  type AttemptPhase,
  type PhaseFailure,
  type PreparedAttempt,
  type ProcessDeps,
} from "../pipeline/review-attempt-execution";
import { ConfigUnresolvedError } from "../pipeline/review-attempt";
import { drainSandboxDiagnostics } from "../pipeline/sandbox-observer";
import { appendAttemptEvents } from "../store/attempt-log-store";
import type { AttemptEventInput } from "../contracts/log-event";
import { POST_RUNNER_READ_BUDGET_MS } from "../review-budget";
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

/**
 * Persist the attempt's buffered command batches in their own best-effort step.
 *
 * The batches are drained inside `prepare`/`review` and returned as those
 * steps' RECORDED results, so a checkpoint replay still hands them over; they
 * are never a process-local handoff. Each command keeps its own
 * `appendAttemptEvents` call (and its own 500 ms store budget), and the step's
 * checkpoint reports the real number of rows written. The step is outside the
 * paid step's timeout, a failed write or step changes no outcome, and an empty
 * handoff records no step.
 *
 * Tradeoff: the batches live in Workflow state between the two steps. Their
 * payloads are already bounded (per-command head/tails, at most one paid
 * evidence set) and redacted, so the state cost is one bounded attempt log,
 * not a copy of the stream.
 */
async function persistAttemptDiagnostics(
  deps: ProcessDeps,
  step: WorkflowStep,
  batches: ReadonlyArray<ReadonlyArray<AttemptEventInput>>,
): Promise<void> {
  if (batches.length === 0) return;
  try {
    await step.do("attempt-log", { retries: { limit: 0, delay: 0 }, timeout: "1 minute" }, async () => {
      let persisted = 0;
      for (const batch of batches) {
        try {
          persisted += await appendAttemptEvents(deps.env.DB, batch);
        } catch {
          // Best-effort: `appendAttemptEvents` never throws; this is belt and braces.
        }
      }
      return { persisted };
    });
  } catch {
    // A diagnostic step failure must not change the attempt's outcome.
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
  const cleanup: CleanupInput = {};
  let prepared: PreparedAttempt | null = null;
  let inPhase: AttemptPhase = "prepare";
  /** Recorded prepare batch set; a review throw still persists it. */
  let recordedBatches: AttemptEventInput[][] = [];
  let diagnosticsPersisted = false;
  /** In-memory fallback only; the recorded step results carry the real handoff. */
  let fallback: AttemptEventInput[][] = [];
  try {
    if ((await ensureHostChannel(deps, ref)) === "paused") {
      await settleSkippedRow(deps, ref.payload, ref.payload.head_sha, "review paused", { paused: true });
      return;
    }
    const step1 = await step.do("prepare", async () => {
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
          return { outcome: { kind: "failed" as const, failure }, diagnostics: drainSandboxDiagnostics(ref.attemptId) };
        }
        throw err;
      }
      const outcome = await prepareAttempt(deps, ref);
      // The recorded step result is the durable handoff: a replay reuses it.
      return { outcome, diagnostics: drainSandboxDiagnostics(ref.attemptId) };
    });
    recordedBatches = step1.diagnostics;
    if (step1.outcome.kind === "settled") {
      // Every command batch the prepare phase issued is still persisted.
      await persistAttemptDiagnostics(deps, step, step1.diagnostics);
      diagnosticsPersisted = true;
      return;
    }
    if (step1.outcome.kind === "failed") {
      await persistAttemptDiagnostics(deps, step, step1.diagnostics);
      diagnosticsPersisted = true;
      throw new PhaseFailed(step1.outcome.failure);
    }
    prepared = step1.outcome.prepared;
    const handoff = prepared;
    cleanup.headSha = handoff.headSha;
    const remainingMs = Math.max(1, handoff.runnerDeadlineMs - Date.now());
    inPhase = "review";
    const reviewed = await step.do(
      "review",
      {
        retries: { limit: 0, delay: 0 },
        timeout: remainingMs + POST_RUNNER_READ_BUDGET_MS,
      },
      async () => {
        if ((await readDurablePaid(deps, ref.attemptId)).kind === "payable") {
          await ensureRunnerConfig(ref.payload, deps);
        }
        const outcome = await reviewAttempt(deps, ref, handoff);
        // Handoff with the outcome: a returned failure result still records it.
        return { outcome, diagnostics: drainSandboxDiagnostics(ref.attemptId) };
      },
    );
    await persistAttemptDiagnostics(deps, step, [...step1.diagnostics, ...reviewed.diagnostics]);
    diagnosticsPersisted = true;
    if ("failure" in reviewed.outcome) throw new PhaseFailed(reviewed.outcome.failure);
    inPhase = "collect";
    const collected = await step.do("collect", () => collectAttempt(deps, ref, handoff));
    if (collected.kind === "settled") return;
    if (collected.kind === "failed") throw new PhaseFailed(collected.failure);
    inPhase = "publish";
    const published = await step.do("publish", () =>
      publishAttempt(deps, ref, collected.collected.publicationId),
    );
    if ("failure" in published) throw new PhaseFailed(published.failure);
  } catch (err) {
    const transient = transientFactsOf(err);
    const failure =
      err instanceof PhaseFailed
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
    const moved = failure?.class === "moved-head" ? { headSha: failure.headSha } : null;
    // A callback that threw before returning its recorded handoff (an
    // unexpected fault) still leaves its batch in this isolate's buffer; the
    // prepare batches already recorded in the step result are added back, and
    // nothing is persisted twice when the normal path already ran.
    fallback = drainSandboxDiagnostics(ref.attemptId);
    if (!diagnosticsPersisted) {
      await persistAttemptDiagnostics(deps, step, [...recordedBatches, ...fallback]);
      diagnosticsPersisted = true;
    }
    fallback = [];
    await step.do(
      "settle-failure",
      { retries: { limit: 1, delay: 1 }, timeout: "5 minutes" },
      async () => {
        const deliveryKey = deliveryKeyOf(ref.payload);
        const handoff = await readAttemptHandoff(deps.env.DB, deliveryKey);
        if (handoff !== null && handoff.settledMs !== null) return { settled: true };
        if (handoff !== null) await beginAttemptSettlement(deps.env.DB, deliveryKey, Date.now());
        const outcome = await settleAttemptFailure(
          deps,
          ref,
          failure ??
            ordinaryFailure(
              err instanceof PhaseTransientError ? err.cause : err,
              inPhase,
              prepared,
              transient,
            ),
          prepared,
        );
        if (failure === null && outcome.kind !== "unknown") {
          throw (err instanceof PhaseTransientError ? err.cause : err);
        }
        return { settled: true };
      },
    );
    if (moved !== null) {
      await step.do("successor", { retries: { limit: 0, delay: 0 }, timeout: "5 minutes" }, async () => {
        await recordSuccessor(deps, ref, moved, enqueueSuccessor);
        return { recorded: true };
      });
    }
  } finally {
    await step.do("cleanup", { retries: { limit: 0, delay: 0 }, timeout: "5 minutes" }, async () => {
      await cleanupAttempt(deps, ref, cleanup);
      return { cleaned: true };
    });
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
    const deps = createProcessDeps(this.env);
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
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.log.warn(
      { ...fields, event: "review_successor_enqueue_failed", head_sha: moved.headSha },
      `the moved head's successor is recorded and owed — the recovery pass will deliver it (${detail})`,
    );
  }
}
