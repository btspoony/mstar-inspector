/**
 * The one sink every container command of an attempt passes through. The
 * handle `reviewAttemptSandbox` returns is wrapped once, here, as a
 * TRANSPARENT proxy: arguments and results are forwarded untouched, the same
 * error object is rethrown, and every other member passes straight through.
 * Each proxied call records one `sandbox_command_finished`; the paid exec's
 * evidence adds its output, milestones, notices, facts and result to the same
 * batch. Persistence is best-effort and never changes the command outcome.
 */
import { COMMAND_HEAD_BYTES, COMMAND_TAIL_BYTES, type AttemptEventInput } from "../contracts/log-event";
import { appendAttemptEvents } from "../store/attempt-log-store";
import type { D1Like } from "../store/types";
import { redactDocument, redactExactSecrets, redactSecrets } from "./redact";
import type { ReviewAttemptProgress } from "./review-attempt";
import type { ExecStreamEvidence, MarkedRun, ProvisionOutcome, ReviewSandbox } from "./sandbox";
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
 * One buffered output line redacted at the boundary it crosses: a JSON line is
 * decoded and redacted value by value, plain text takes the secret shapes and
 * the session's exact values. A line that starts as structured data but does
 * not parse cannot be proven clean, so it is dropped.
 */
function redactBufferedLine(line: string, secrets: readonly string[]): string {
  const start = line.trimStart()[0];
  if (start === "{" || start === "[") {
    try {
      JSON.parse(line);
    } catch {
      return "";
    }
    return redactDocument(line, secrets, "text").value;
  }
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
  const emit = (events: AttemptEventInput[]): Promise<number> =>
    appendAttemptEvents(observe.db, events);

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
      error_code:
        input.result === "reply_lost" && input.paid ? "review.paid.reply_lost" : null,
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
    for (const [stream, total, tail] of [
      ["stdout", evidence.stdout_bytes, evidence.stdout_tail],
      ["stderr", evidence.stderr_bytes, evidence.stderr_tail],
    ] as const) {
      const content = tail ?? "";
      events.push({
        source: "sandbox",
        event: "sandbox_output",
        attempt_id: observe.attemptId,
        workflow_instance: observe.attemptId,
        stage: observe.progress.failureStage,
        secrets,
        content,
        data: {
          stream,
          bytes_total: total,
          bytes_kept: byteLength(content),
          truncated: byteLength(content) < total,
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
      let outcome: ProvisionOutcome;
      try {
        outcome = await handle.provision(marker, opts);
      } catch (err) {
        await emit([
          commandEvent({
            method: "provision",
            result: "threw",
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
            cause: causeOf(err, observe.progress.secretValues),
            evidenceStatus: "none",
          }),
        ]);
        throw err;
      }
      await emit([
        commandEvent({
          method: "provision",
          result: outcome.kind,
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
          cause: null,
          evidenceStatus: "none",
        }),
      ]);
      return outcome;
    },

    runCommand: async (command: ShellCommand, opts) => {
      const startedAt = Date.now();
      const secrets = observe.progress.secretValues;
      try {
        const result = await handle.runCommand(command, opts);
        await emit([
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
            stdoutTail: bufferedTail(result.stdout, secrets),
            stderrTail: bufferedTail(result.stderr, secrets),
            cause: null,
            evidenceStatus: "none",
          }),
        ]);
        return result;
      } catch (err) {
        await emit([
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
            cause: causeOf(err, secrets),
            evidenceStatus: "none",
          }),
        ]);
        throw err;
      }
    },

    runMarked: async (marker, command, opts, execObserve) => {
      const startedAt = Date.now();
      const paid = execObserve !== undefined;
      const secrets = observe.progress.secretValues;
      let run: MarkedRun;
      try {
        run = await handle.runMarked(marker, command, opts, execObserve);
      } catch (err) {
        await emit([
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
            cause: causeOf(err, secrets),
            evidenceStatus: paid ? "unavailable" : "none",
          }),
        ]);
        throw err;
      }
      const result = markedResult(run);
      const evidence = "evidence" in run ? run.evidence ?? null : null;
      const ran = run.kind === "ran" ? run : null;
      const events = [
        commandEvent({
          method: "run_marked",
          result,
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
      await emit(events);
      return run;
    },

    destroyMarked: (marker, retention) => handle.destroyMarked(marker, retention),
    destroy: () => handle.destroy(),
    ...(handle.revoke === undefined ? {} : { revoke: () => handle.revoke!() }),
  };
}
