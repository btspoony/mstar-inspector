/**
 * The one sink every container command of an attempt passes through. The
 * handle `reviewAttemptSandbox` returns is wrapped once, here, as a
 * TRANSPARENT proxy: arguments and results are forwarded untouched, the same
 * error object is rethrown, and every other member passes straight through.
 *
 * A proxied call never waits for its diagnostics. Event construction, parsing
 * and redaction run inside a fail-soft boundary (a diagnostic must never
 * replace a command result), and persistence goes through a per-attempt queue
 * that drains in the background. `flushSandboxDiagnostics` is the only wait,
 * bounded and called at a safe point after the paid result is durable.
 */
import {
  COMMAND_HEAD_BYTES,
  COMMAND_TAIL_BYTES,
  EVENT_WRITE_WAIT_MS,
  type AttemptEventInput,
} from "../contracts/log-event";
import type { D1Like } from "../store/types";
import { redactCompleteJsonLine, redactExactSecrets, redactSecrets } from "./redact";
import type {
  ExecStreamEvidence,
  MarkedRun,
  ProvisionOutcome,
  ReviewSandbox,
  SandboxObservation,
} from "./sandbox";
import type { ReviewAttemptProgress } from "./review-attempt";
import type { ShellCommand } from "./shell-command";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type SandboxObserve = {
  attemptId: string;
  /**
   * Held by reference: `secretValues` is REPLACED as the session's secrets
   * become known, so the observer must read it at each call, never capture it.
   */
  progress: ReviewAttemptProgress;
};

/**
 * The attempt's drained-but-unpersisted diagnostic batches. One inner array is
 * one proxied call (the writer's own batch); keyed by attempt so every proxy
 * over it — prepare and review — appends to the same list.
 */
const pending = new Map<string, AttemptEventInput[][]>();

/**
 * The shared event clock of one attempt: the last issued millisecond and the
 * number of owners still using it. Every writer of an attempt's facts draws
 * from it (the observer's batches and the Workflow's trace queue), so facts
 * submitted in causal order carry strictly increasing timestamps even while
 * the wall clock is frozen or two writers land in the same millisecond.
 */
type AttemptEventClock = { last: number; owners: number };
const eventClocks = new Map<string, AttemptEventClock>();

/**
 * The next strictly increasing event millisecond for this attempt. An attempt
 * with no acquired owner (an observer used outside a Workflow) gets ONE
 * implicit observer owner, so a later invocation release cannot delete a clock
 * that is still stamping.
 */
export function nextAttemptEventMs(attemptId: string): number {
  const clock = eventClocks.get(attemptId) ?? { last: 0, owners: 1 };
  clock.last = Math.max(Date.now(), clock.last + 1);
  eventClocks.set(attemptId, clock);
  return clock.last;
}

/**
 * One invocation takes ownership of the attempt's clock and raises it to the
 * persisted floor. Overlapping invocations of the same attempt each hold an
 * owner, so an older invocation's tail release cannot erase a live clock.
 */
export function acquireAttemptEventClock(attemptId: string, floorMs: number | null): void {
  const clock = eventClocks.get(attemptId) ?? { last: 0, owners: 0 };
  if (floorMs !== null && floorMs > clock.last) clock.last = floorMs;
  clock.owners += 1;
  eventClocks.set(attemptId, clock);
}

/** Drop one owner; the clock is deleted only when none remains. */
export function releaseAttemptEventClock(attemptId: string): void {
  const clock = eventClocks.get(attemptId);
  if (clock === undefined) return;
  clock.owners -= 1;
  if (clock.owners <= 0) eventClocks.delete(attemptId);
}

/**
 * The persisted logical floor for an attempt's VISIBLE rows (bound plus the
 * delivery key's unbound rows), so a resumed invocation can never issue a
 * timestamp before a fact it already wrote. One bounded, best-effort read
 * (`EVENT_WRITE_WAIT_MS`); a timeout or failure returns `null` and the clock
 * falls back to wall time.
 */
export async function readAttemptEventClock(
  db: D1Like,
  attemptId: string,
  deliveryKey: string | null,
): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = Promise.withResolvers<null>();
    timer = setTimeout(() => timeout.resolve(null), EVENT_WRITE_WAIT_MS);
    const read = db
      .prepare(
        `SELECT MAX(ts_ms) AS floor FROM review_attempt_events
          WHERE attempt_id = ? OR (attempt_id IS NULL AND delivery_key = ?)`,
      )
      .bind(attemptId, deliveryKey)
      .first<{ floor: number | null }>();
    const row = await Promise.race([read, timeout.promise]);
    return row?.floor ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Append one command's batch to the attempt's diagnostic buffer. Purely
 * synchronous: the command path never waits for (or touches) persistence.
 */
export function enqueueSandboxDiagnostics(attemptId: string, events: AttemptEventInput[]): void {
  if (events.length === 0) return;
  // The attempt-log step persists these later; stamping HERE keeps a sandbox
  // fact in its enqueue-time place beside the Workflow steps around it. One
  // stamp per batch, issued by the shared attempt clock.
  const tsMs = nextAttemptEventMs(attemptId);
  const stamped = events.map((event) => (event.ts_ms === undefined ? { ...event, ts_ms: tsMs } : event));
  const list = pending.get(attemptId);
  if (list === undefined) pending.set(attemptId, [stamped]);
  else list.push(stamped);
}

/**
 * Take every buffered batch for the attempt and clear it. The caller records
 * them in a Workflow step result so they survive checkpoint replay, and a later
 * step persists each batch with its own store budget. Exact secret values never
 * leave this isolate: every stored string was redacted at construction, so the
 * handed-off events carry no `secrets`.
 */
export function drainSandboxDiagnostics(attemptId: string): AttemptEventInput[][] {
  const batches = pending.get(attemptId);
  if (batches === undefined) return [];
  pending.delete(attemptId);
  return batches.map((batch) =>
    batch.map((event) => {
      const copy = { ...event };
      delete copy.secrets;
      return copy;
    }),
  );
}

function tailByBytes(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  return decoder.decode(bytes.slice(bytes.byteLength - maxBytes)).replace(/^\uFFFD+/, "");
}

function headByBytes(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  return decoder.decode(bytes.subarray(0, maxBytes)).replace(/\uFFFD+$/, "");
}

/**
 * One buffered output line redacted at the boundary it crosses. A JSON line is
 * decoded and redacted key by key and value by value (so an escaped credential
 * in an object key cannot survive decoding); plain text takes the secret shapes
 * and the session's exact values. A line that starts as structured data but
 * cannot be proven clean is dropped.
 */
function redactBufferedLine(line: string, secrets: readonly string[]): string {
  const start = line.trimStart()[0];
  if (start === "{" || start === "[") return redactCompleteJsonLine(line, secrets) ?? "";
  return redactExactSecrets(redactSecrets(line), secrets);
}

/** The bounded tail of one buffered output, redacted line by line first. */
function bufferedTail(text: string, secrets: readonly string[]): string | null {
  if (text === "") return null;
  const redacted = text
    .split("\n")
    .map((line) => redactBufferedLine(line, secrets))
    .join("\n");
  return tailByBytes(redacted, COMMAND_TAIL_BYTES);
}

function commandHead(command: string, secrets: readonly string[]): string {
  return headByBytes(redactExactSecrets(redactSecrets(command), secrets), COMMAND_HEAD_BYTES);
}

function causeOf(err: unknown, secrets: readonly string[]): string {
  return redactExactSecrets(redactSecrets(err instanceof Error ? err.message : String(err)), secrets);
}

function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

/** The closed `data.result` vocabulary for one marked run. */
function markedResult(run: MarkedRun): string {
  if (run.kind === "ran") return run.exitCode === 124 ? "timeout_kill" : "ran";
  return run.kind.replace("-", "_");
}

function outcomeOf(result: string): "ok" | "failed" | "unknown" {
  if (result === "ran" || result === "provisioned") return "ok";
  if (result === "reply_lost") return "unknown";
  return "failed";
}

export function observeSandbox(handle: ReviewSandbox, observe: SandboxObserve): ReviewSandbox {
  /** Build and buffer one batch; every diagnostic failure stays here. */
  const record = (build: () => AttemptEventInput[]): void => {
    try {
      enqueueSandboxDiagnostics(observe.attemptId, build());
    } catch {
      // A diagnostic must never surface as a command result or error.
    }
  };

  const commandEvent = (input: {
    method: "provision" | "run_command" | "run_marked";
    result: string;
    paid: boolean;
    command: string;
    cwd: string | null;
    envKeys: string[];
    startedAt: number;
    exitCode: number | null;
    stdoutBytes: number | null;
    stderrBytes: number | null;
    stdoutTail: string | null;
    stderrTail: string | null;
    cause: string | null;
    evidenceStatus: "captured" | "unavailable" | "none";
  }): AttemptEventInput => {
    const secrets = observe.progress.secretValues;
    return {
      source: "sandbox",
      event: "sandbox_command_finished",
      attempt_id: observe.attemptId,
      workflow_instance: observe.attemptId,
      stage: observe.progress.failureStage,
      outcome: outcomeOf(input.result),
      error_code: input.result === "reply_lost" && input.paid ? "review.paid.reply_lost" : null,
      duration_ms: Math.max(0, Date.now() - input.startedAt),
      secrets,
      data: {
        method: input.method,
        paid: input.paid,
        command: commandHead(input.command, secrets),
        cwd: input.cwd,
        env_keys: input.envKeys,
        result: input.result,
        exit_code: input.exitCode,
        stdout_bytes: input.stdoutBytes,
        stderr_bytes: input.stderrBytes,
        stdout_tail: input.stdoutTail,
        stderr_tail: input.stderrTail,
        cause: input.cause,
        evidence_status: input.evidenceStatus,
        stage: observe.progress.failureStage,
      },
    };
  };

  /**
   * One observation probe as durable evidence: the closed state plus the
   * bounded, redacted fields the probe actually answered. The launch nonce is
   * deliberately absent — it is an ownership proof for recovery, not content.
   * The probe already bounded each tail (4 KiB); only redaction happens here, so
   * any further cut is made and reported by the event builder's own
   * `EVENT_DATA_MAX_BYTES` mechanism rather than silently in this proxy.
   */
  const observationEvent = (
    observation: SandboxObservation | null,
    startedAt: number,
  ): AttemptEventInput => {
    const secrets = observe.progress.secretValues;
    const state = observation?.state ?? "unavailable";
    const tail = (text: string | null): string | null =>
      text === null || text === "" ? null : redactExactSecrets(redactSecrets(text), secrets);
    return {
      source: "sandbox",
      event: "sandbox_process_observed",
      attempt_id: observe.attemptId,
      workflow_instance: observe.attemptId,
      stage: observe.progress.failureStage,
      outcome: state === "exited" || state === "running" ? "ok" : "unknown",
      duration_ms: Math.max(0, Date.now() - startedAt),
      data: {
        state,
        pid: observation?.pid ?? null,
        boot_id: observation?.bootId ?? null,
        started_at: observation?.startedAt ?? null,
        exit_code: observation?.exitCode ?? null,
        complete: observation?.complete ?? false,
        stdout_tail: tail(observation?.stdoutTail ?? null),
        stderr_tail: tail(observation?.stderrTail ?? null),
      },
    };
  };

  const streamEvents = (evidence: ExecStreamEvidence): AttemptEventInput[] => {
    const secrets = observe.progress.secretValues;
    const events: AttemptEventInput[] = [];
    for (const [stream, total, kept, tail] of [
      ["stdout", evidence.stdout_bytes, evidence.stdout_kept_bytes, evidence.stdout_tail],
      ["stderr", evidence.stderr_bytes, evidence.stderr_kept_bytes, evidence.stderr_tail],
    ] as const) {
      const bytesKept = Math.min(kept, total);
      events.push({
        source: "sandbox",
        event: "sandbox_output",
        attempt_id: observe.attemptId,
        workflow_instance: observe.attemptId,
        stage: observe.progress.failureStage,
        secrets,
        content: tail ?? "",
        data: {
          stream,
          bytes_total: total,
          bytes_kept: bytesKept,
          truncated: bytesKept < total,
        },
      });
    }
    for (const milestone of evidence.milestones) {
      events.push({
        source: "runner",
        event: "runner_milestone",
        attempt_id: observe.attemptId,
        workflow_instance: observe.attemptId,
        stage: observe.progress.failureStage,
        secrets,
        // The envelope time is the Worker's enqueue instant (stamped by the
        // queue); the container's clock is evidence, never causal order.
        data: { runner_event: milestone.runner_event, line: milestone.line, runner_ts_ms: milestone.ts_ms },
      });
    }
    for (const notice of evidence.notices) {
      events.push({
        source: "sandbox",
        event: "sandbox_stream_notice",
        attempt_id: observe.attemptId,
        workflow_instance: observe.attemptId,
        stage: observe.progress.failureStage,
        secrets,
        data: { notice: notice.notice, detail: notice.detail },
      });
    }
    for (const fact of evidence.facts) {
      events.push({
        source: "runner",
        event: "runner_fact",
        attempt_id: observe.attemptId,
        workflow_instance: observe.attemptId,
        stage: observe.progress.failureStage,
        secrets,
        data: { fact: fact.fact, line: fact.line },
      });
    }
    if (evidence.result !== null) {
      events.push({
        source: "runner",
        event: "runner_result",
        attempt_id: observe.attemptId,
        workflow_instance: observe.attemptId,
        stage: observe.progress.failureStage,
        secrets,
        data: { ...evidence.result },
      });
    }
    return events;
  };

  return {
    provision: async (marker, opts) => {
      const startedAt = Date.now();
      let outcome: ProvisionOutcome | undefined;
      let failure: unknown;
      let threw = false;
      try {
        outcome = await handle.provision(marker, opts);
      } catch (err) {
        threw = true;
        failure = err;
      }
      record(() => [
        commandEvent({
          method: "provision",
          result: threw ? "threw" : outcome!.kind,
          paid: false,
          command: marker,
          cwd: null,
          envKeys: [],
          startedAt,
          exitCode: null,
          stdoutBytes: null,
          stderrBytes: null,
          stdoutTail: null,
          stderrTail: null,
          cause: threw ? causeOf(failure, observe.progress.secretValues) : null,
          evidenceStatus: "none",
        }),
      ]);
      if (threw) throw failure;
      return outcome!;
    },

    runCommand: async (command: ShellCommand, opts) => {
      const startedAt = Date.now();
      try {
        const result = await handle.runCommand(command, opts);
        record(() => [
          commandEvent({
            method: "run_command",
            result: "ran",
            paid: false,
            command,
            cwd: opts?.cwd ?? null,
            envKeys: Object.keys(opts?.env ?? {}),
            startedAt,
            exitCode: result.exitCode,
            stdoutBytes: byteLength(result.stdout),
            stderrBytes: byteLength(result.stderr),
            stdoutTail: bufferedTail(result.stdout, observe.progress.secretValues),
            stderrTail: bufferedTail(result.stderr, observe.progress.secretValues),
            cause: null,
            evidenceStatus: "none",
          }),
        ]);
        return result;
      } catch (err) {
        record(() => [
          commandEvent({
            method: "run_command",
            result: "threw",
            paid: false,
            command,
            cwd: opts?.cwd ?? null,
            envKeys: Object.keys(opts?.env ?? {}),
            startedAt,
            exitCode: null,
            stdoutBytes: null,
            stderrBytes: null,
            stdoutTail: null,
            stderrTail: null,
            cause: causeOf(err, observe.progress.secretValues),
            evidenceStatus: "none",
          }),
        ]);
        throw err;
      }
    },

    runMarked: async (marker, command, opts, execObserve) => {
      const startedAt = Date.now();
      const paid = execObserve !== undefined;
      // The nonce-bearing result read must never become event content: its
      // diagnostic representation stands in for the real command here.
      const recordedCommand = opts?.diagnosticCommand ?? command;
      let run: MarkedRun;
      try {
        run = await handle.runMarked(marker, command, opts, execObserve);
      } catch (err) {
        record(() => [
          commandEvent({
            method: "run_marked",
            result: "threw",
            paid,
            command: recordedCommand,
            cwd: opts?.cwd ?? null,
            envKeys: Object.keys(opts?.env ?? {}),
            startedAt,
            exitCode: null,
            stdoutBytes: null,
            stderrBytes: null,
            stdoutTail: null,
            stderrTail: null,
            cause: causeOf(err, observe.progress.secretValues),
            evidenceStatus: paid ? "unavailable" : "none",
          }),
        ]);
        throw err;
      }
      record(() => {
        const secrets = observe.progress.secretValues;
        const evidence = "evidence" in run ? run.evidence ?? null : null;
        const ran = run.kind === "ran" ? run : null;
        const events = [
          commandEvent({
            method: "run_marked",
            result: markedResult(run),
            paid,
            command: recordedCommand,
            cwd: opts?.cwd ?? null,
            envKeys: Object.keys(opts?.env ?? {}),
            startedAt,
            exitCode: ran === null ? null : ran.exitCode,
            stdoutBytes:
              evidence !== null ? evidence.stdout_bytes : ran === null ? null : byteLength(ran.stdout),
            stderrBytes:
              evidence !== null ? evidence.stderr_bytes : ran === null ? null : byteLength(ran.stderr),
            stdoutTail:
              evidence !== null
                ? evidence.stdout_tail === null
                  ? null
                  : tailByBytes(evidence.stdout_tail, COMMAND_TAIL_BYTES)
                : ran === null
                  ? null
                  : bufferedTail(ran.stdout, secrets),
            stderrTail:
              evidence !== null
                ? evidence.stderr_tail === null
                  ? null
                  : tailByBytes(evidence.stderr_tail, COMMAND_TAIL_BYTES)
                : ran === null
                  ? null
                  : bufferedTail(ran.stderr, secrets),
            cause: run.kind === "reply-lost" ? (run.cause ?? null) : null,
            evidenceStatus: evidence !== null ? "captured" : paid ? "unavailable" : "none",
          }),
        ];
        if (evidence !== null) events.push(...streamEvents(evidence));
        return events;
      });
      return run;
    },

    writeFile: (marker, path, content, opts) => handle.writeFile(marker, path, content, opts),

    destroyMarked: (marker, retention) => handle.destroyMarked(marker, retention),
    observeProcess: async (marker, attemptId, opts) => {
      const startedAt = Date.now();
      try {
        const observation = await handle.observeProcess(marker, attemptId, opts);
        record(() => [observationEvent(observation, startedAt)]);
        return observation;
      } catch (err) {
        // A probe that could not answer observed nothing: the closed
        // `unavailable` state is the honest record of that attempt.
        record(() => [observationEvent(null, startedAt)]);
        throw err;
      }
    },
    destroy: () => handle.destroy(),
    ...(handle.runDetached === undefined
      ? {}
      : {
          runDetached: (...args: Parameters<NonNullable<ReviewSandbox["runDetached"]>>) =>
            handle.runDetached!(...args),
        }),
    ...(handle.takeRun === undefined
      ? {}
      : {
          takeRun: (...args: Parameters<NonNullable<ReviewSandbox["takeRun"]>>) => handle.takeRun!(...args),
        }),
    ...(handle.preempt === undefined
      ? {}
      : {
          preempt: (marker: string, attemptId: string, opts: { graceMs: number }) =>
            handle.preempt!(marker, attemptId, opts),
        }),
    ...(handle.revoke === undefined ? {} : { revoke: () => handle.revoke!() }),
    ...(handle.armLlmProxy === undefined
      ? {}
      : {
          armLlmProxy: (...args: Parameters<NonNullable<ReviewSandbox["armLlmProxy"]>>) =>
            handle.armLlmProxy!(...args),
        }),
  };
}
