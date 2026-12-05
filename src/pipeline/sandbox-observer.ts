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
import { appendAttemptEvents } from "../store/attempt-log-store";
import type { D1Like } from "../store/types";
import { redactExactSecrets, redactSecrets } from "./redact";
import { redactCompleteJsonLine, type ExecStreamEvidence, type MarkedRun, type ProvisionOutcome, type ReviewSandbox } from "./sandbox";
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
  /** The attempt log's binding — the observer is its only command writer. */
  db: D1Like;
};

type Queue = { db: D1Like; tail: Promise<void>; pending: number };

/** One queue per attempt; a second proxy over the same attempt appends to it. */
const queues = new Map<string, Queue>();

function queueOf(attemptId: string, db: D1Like): Queue {
  const existing = queues.get(attemptId);
  if (existing !== undefined) return existing;
  const queue: Queue = { db, tail: Promise.resolve(), pending: 0 };
  queues.set(attemptId, queue);
  return queue;
}

/**
 * Append one batch to the attempt's diagnostic queue and start draining it in
 * the background. The caller never waits; ordering of batches is preserved.
 */
export function enqueueSandboxDiagnostics(attemptId: string, db: D1Like, events: AttemptEventInput[]): void {
  if (events.length === 0) return;
  const queue = queueOf(attemptId, db);
  queue.pending += 1;
  queue.tail = queue.tail.then(async () => {
    try {
      await appendAttemptEvents(queue.db, events);
    } catch {
      // `appendAttemptEvents` never throws; the guard keeps the chain alive.
    } finally {
      queue.pending -= 1;
      if (queue.pending === 0 && queues.get(attemptId) === queue) queues.delete(attemptId);
    }
  });
}

/**
 * Drain what this attempt has queued, bounded by `budgetMs`. Called only after
 * the paid result/launch is durably recorded: the flush can delay work that no
 * deadline can still refuse, never a paid step or its completion.
 */
export async function flushSandboxDiagnostics(
  attemptId: string,
  budgetMs: number = EVENT_WRITE_WAIT_MS,
): Promise<boolean> {
  const queue = queues.get(attemptId);
  if (queue === undefined) return true;
  const { promise: expired, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => resolve(false), Math.max(0, budgetMs));
  try {
    return await Promise.race([queue.tail.then(() => true), expired]);
  } finally {
    clearTimeout(timer);
  }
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
  /** Build and queue one batch; every diagnostic failure stays here. */
  const record = (build: () => AttemptEventInput[]): void => {
    try {
      enqueueSandboxDiagnostics(observe.attemptId, observe.db, build());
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
        data: { runner_event: milestone.runner_event, line: milestone.line },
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
      let run: MarkedRun;
      try {
        run = await handle.runMarked(marker, command, opts, execObserve);
      } catch (err) {
        record(() => [
          commandEvent({
            method: "run_marked",
            result: "threw",
            paid,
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
            command,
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

    destroyMarked: (marker, retention) => handle.destroyMarked(marker, retention),
    destroy: () => handle.destroy(),
    ...(handle.revoke === undefined ? {} : { revoke: () => handle.revoke!() }),
  };
}
