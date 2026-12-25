
import { DurableObject } from "cloudflare:workers";
import { Files } from "@cloudflare/sandbox";
import type { SandboxObservation, SandboxProcessState } from "./sandbox-observation";
import type {
  Container,
  D1Database,
  DurableObjectNamespace,
  DurableObjectState,
  ExecProcess,
  Fetcher,
  Workflow,
} from "@cloudflare/workers-types";
import { REDACTED, redactCompleteJsonLine, redactExactSecrets, redactSecrets } from "./redact";
import type { CapabilityRecord } from "../../packages/shared/src/capability-token";
import {
  handleLlmProxyRequest,
  LLM_PROXY_CALLS_KEY,
  LLM_PROXY_RECORD_KEY,
} from "../worker/llm-proxy";
import {
  EGRESS_PASS_THROUGH_HOSTS,
  type EgressPassThroughProps,
} from "../worker/egress-pass-through";
import { reviewInputPassThroughTarget } from "../store/review-input-url";
import { ContainerNotRunningError, constantCause, execCause, execSensitiveValues } from "./sandbox-errors";
import {
  PROCESS_RESULT_MAX_BYTES,
  preemptSignalCommand,
  processEvidenceDir,
  readTokenUsageCommand,
} from "./gitops";
import { shellCommand, type ShellCommand } from "./shell-command";
import {
  FACT_MAX_ENTRIES,
  MILESTONE_MAX_ENTRIES,
  NOTICE_MAX_ENTRIES,
  RESULT_SUMMARY_MAX_BYTES,
  STDOUT_TAIL_BYTES,
} from "../contracts/log-event";
import { writeWorkerLog } from "../observability/workers-log";
import { parseBudgetExhaustedSignal, parseReviewOutput } from "../review/schema";

/** The Worker binding shape (pinned; `PipelineEnv.SANDBOX`). */
export type SandboxBinding = unknown;

/** Default run bound (ms) when a caller passes no explicit timeout. */
export const DEFAULT_EXEC_TIMEOUT_MS = 600_000;

/**
 * Upper bound on a `runCommand` `stdin` payload, re-exported from the neutral
 * contracts module so limit arithmetic never imports this binding module.
 */
import { MAX_EXEC_STDIN_BYTES, MAX_RUNNER_INPUT_FILE_BYTES } from "../contracts/exec-bounds";

export { MAX_EXEC_STDIN_BYTES, MAX_RUNNER_INPUT_FILE_BYTES };

/**
 * Upper bound on the ONE `exec` argument that carries the shell command.
 * Linux caps a single argument at `MAX_ARG_STRLEN` = 128 KiB; this leaves
 * headroom and fails where the diagnosis is readable, before `execve` returns
 * E2BIG.
 */
export const MAX_EXEC_COMMAND_BYTES = 96 * 1024;

/** Per-variable env bound, well below the same per-argument limit. */
export const MAX_EXEC_ENV_VALUE_BYTES = 8 * 1024;

/**
 * A shell command cleared for the sandbox sink (CWE-78 boundary). Branded so
 * a raw `string` is a type error at `ReviewSandbox.runCommand`: only the
 * pipeline/gitops.ts builders (allowlist + fail-closed before any shell
 * string exists) and audited in-repo constants mint it via `shellCommand()`.
 * The brand lives in ./shell-command (dependency-free) and is re-exported
 * here as part of the sandbox boundary surface.
 */
export { shellCommand, type ShellCommand };

type CommandOpts = {
  env?: Record<string, string>;
  cwd?: string;
  timeout?: number;
  deadlineEpochMs?: number;
  stdin?: string;
  /**
   * A read-only probe (marker read, process probe, result read). It spends the
   * caller's whole remaining window instead of the paid process's kill reserve,
   * because a probe is short, bounded host-side, and answers exactly the last
   * seconds a still-running child is most likely to exit in.
   */
  probeOnly?: boolean;
  /**
   * What the transparent observer records as this command when the real one
   * carries a transient correlation value (the launch nonce). Execution always
   * uses `command`; this is the diagnostic representation only.
   */
  diagnosticCommand?: string;
};

/** The process a `runMarked` exec opened; drained outside the exclusive gate. */
type OpenedExec = {
  process: ExecProcess;
  openedAtMs: number;
  deadlineMs: number | undefined;
  probeOnly: boolean;
  stdinPayload: Uint8Array | undefined;
  describeError: (err: unknown) => string;
};
type ExecDeadlineSpent = { kind: "deadline-spent"; remainingMs: number } & ExecStreamed;
/**
 * The process was opened and its reply never arrived inside the host timer. The
 * command may have run (and may have written a result), so this is NEVER a
 * "nothing ran" verdict: only a refusal that precedes the exec proves that.
 *
 * `cause` is bounded evidence and NEVER a second discriminant: callers classify
 * on `kind` alone.
 */
type ExecReplyLost = { kind: "reply-lost"; cause?: string } & ExecStreamed;

/**
 * What `provision` observed inside the DO's exclusive gate. `provisioned` means
 * the slot runs and its disk carries this attempt's marker; `unavailable` means
 * the start, the inactivity setting or the marker write did not answer inside
 * the caller's absolute deadline and NOTHING may be assumed about the slot;
 * `misconfigured` means the container has no image bound for this slot, a
 * terminal setup fault a retry cannot fix; `retired` means the durable fence is
 * set and nothing may ever start here.
 */
export type ProvisionOutcome =
  | { kind: "provisioned" }
  | { kind: "unavailable" }
  | {
      kind: "misconfigured";
      reason:
        | "image_missing"
        | "proxy_gateway_missing"
        | "proxy_intercept_failed"
        | "egress_mode_mismatch";
    }
  | { kind: "retired" };

/**
 * The closed outcome set of ONE marker-guarded operation, as classified at the
 * observation inside the exclusive gate. `container.running` is sampled once, on
 * entry: it separates `not-running` from everything else and is never used to
 * explain a failed marker read.
 *
 * Only `ran` and `deadline-spent` prove that nothing is running. `reply-lost`
 * covers an issued exec with no reply (the child may still be alive), so it is
 * never treated as "nothing ran".
 */
export type MarkedRun =
  | ({ kind: "ran"; stdout: string; stderr: string; exitCode: number } & ExecStreamed)
  | ({ kind: "reply-lost"; cause?: string } & ExecStreamed)
  | { kind: "not-running" }
  | { kind: "marker-mismatch" }
  | { kind: "marker-unreadable" }
  | { kind: "retired" }
  | ({ kind: "deadline-spent"; remainingMs: number } & ExecStreamed);

/** The answer of a detached paid exec: opened and draining in the background, or any refusal runMarked returns before the exec exists. */
export type DetachedStart =
  | { kind: "started"; pid: number | null }
  | Exclude<MarkedRun, { kind: "ran" }>;
/** The drained run of one detached paid exec, kept in this incarnation's memory until it is collected once. */
export type RunTaken = MarkedRun | { kind: "absent" };

/** The event the paid drain sends to the attempt's Workflow instance when it settles. */
export const RUNNER_SETTLED_EVENT = "runner-settled";
export type RunnerSettledAnnouncement =
  | { outcome: "settled"; source: "sandbox"; kind: MarkedRun["kind"]; exitCode: number | null }
  | { outcome: "lost"; source: "sandbox"; cause: string };

/**
 * The terminal state of a destruction attempt. `destroyed` and `stopped` both
 * mean the slot ends here and the fence is set; `unknown` means nothing was
 * proven, nothing was destroyed and the slot keeps whatever it holds.
 */
export type DestroyOutcome = "destroyed" | "stopped" | "unknown";

/**
 * The closed outcome of ONE preemption attempt: either the slot was stopped
 * through a proven path and its token document was read before destruction, or
 * the refusal names why nothing was signalled.
 */
export type PreemptOutcome =
  | {
      kind: "preempted";
      mode: "exec-kill" | "pgid-kill" | "forced-kill";
      exitCode: number | null;
      launchNonce: string | null;
      tokenUsage: string | null;
    }
  | { kind: "not-running" }
  | { kind: "marker-mismatch" }
  | { kind: "retired" }
  | { kind: "unavailable" };

/**
 * A command was addressed to a slot that is not running. Declared in the
 * dependency-free `./sandbox-errors` leaf so a caller that only classifies
 * outcomes never links the container binding; re-exported here as part of the
 * sandbox boundary surface.
 */
export { ContainerNotRunningError } from "./sandbox-errors";

/**
 * The observation vocabulary and its pure teardown projection live in the
 * dependency-free `./sandbox-observation` leaf: THIS module links the
 * workerd-only `cloudflare:workers` builtin, and a consumer that only needs the
 * projection must not link it. Re-exported here as part of the boundary.
 */
export type {
  SandboxObservation,
  SandboxProcessState,
  SandboxStopReason,
  SandboxTeardownObservation,
} from "./sandbox-observation";
export { isSandboxTeardownObservation, sandboxTeardownObservation } from "./sandbox-observation";

/**
 * Structured correlation and redaction for the ONE paid exec. Only
 * `runPaidCommand` supplies it: a non-paid command keeps the buffered path.
 */
export type ExecObserve = {
  /** The attempt whose rows a forwarded line correlates with. */
  attemptId: string;
  /** Exact secret values removed before any line reaches a log (SEC-01). */
  redact: readonly string[];
  /**
   * The nonce of THIS launch, written into the attempt's evidence by the
   * launcher before the child starts. A consumer that recovers from this
   * evidence must require the observation to return exactly this value: absent
   * or foreign evidence belongs to another launch.
   */
  launchNonce?: string;
};

/**
 * The paid result as the Durable Object saw it while it still held the whole
 * stdout: the last line is the producer's document, the rest is identity. The
 * applied model is `null` here — it is written to a side document a later
 * command reads, so it cannot be known when this exec answers.
 */
export type ResultSummary = {
  result_kind: "review_envelope" | "budget_exhausted_signal";
  schema: string;
  verdict: string | null;
  score_pct: number | null;
  findings: Record<string, number> | null;
  /**
   * Seat coverage in a SHALLOW, writer-survivable shape: `scope` is the
   * producer's scope list JSON-encoded into one string, because the event
   * writer drops an array at this nesting depth.
   */
  coverage: {
    seatsTotal: number;
    seatsCompleted: number;
    stoppedReason: "cap" | "failed" | null;
    unreviewed: Array<{ seat: string; scope: string; reason: string }>;
  } | null;
  budget: { seatsDispatched: number; seatsStopped: number } | null;
  applied_model: null;
  bytes: number;
  sha256: string;
  exit_code: number;
  omitted: string[];
  /** `false` when the omission list carries an overflow record for unnamed cuts. */
  omission_complete: boolean;
};

/**
 * What the paid exec saw, assembled where the uncut streams are. The Worker
 * observer never derives these from the bounded tails. `*_kept_bytes` is the
 * ORIGINAL stream bytes the retained tail represents (never the redacted
 * text's length), so redaction can neither inflate nor deflate the metadata.
 */
export type ExecStreamEvidence = {
  stdout_bytes: number;
  stderr_bytes: number;
  stdout_kept_bytes: number;
  stderr_kept_bytes: number;
  stdout_tail: string | null;
  stderr_tail: string | null;
  milestones: Array<{ ts_ms: number; runner_event: string; line: string }>;
  notices: Array<{ notice: string; detail: string }>;
  facts: Array<{ fact: string; line: string }>;
  result: ResultSummary | null;
};

/** Evidence rides only the paid exec; a buffered command never carries it. */
type ExecStreamed = { evidence?: ExecStreamEvidence | null };

/** The last N bytes of redacted stderr kept for the caller's own evidence. */
const STDERR_RETAIN_MAX_BYTES = 64 * 1024;

/** Forwarded arbitrary stderr lines; one `runner_stderr_capped` marker follows. */
const STDERR_LOG_MAX_LINES = 200;

/** One forwarded line's bound (redaction happens first, then this cut). */
const STDERR_LOG_MAX_CHARS = 512;

/** Progress lines have their own budget so an active seat stays visible. */
const PROGRESS_LOG_MAX_LINES = 100;

/** Heartbeats have their own budget so they never starve seat progress. */
const HEARTBEAT_LOG_MAX_LINES = 60;

/** A progress line is one small JSON object; anything longer is ordinary stderr. */
const RUNNER_PROGRESS_LINE_MAX_CHARS = 2_048;

/** An unterminated pending line may not grow without bound before its newline. */
const STDERR_PENDING_MAX_BYTES = 64 * 1024;

/** Recent redacted stderr carried by a lost-reply marker. */
const EXEC_LOST_EVIDENCE_MAX_CHARS = 4 * 1024;

/** Cleanup after a lost reply is best-effort; it may not hold the gate. */
const CANCEL_BOUND_MS = 1_000;

/** Evidence text standing in for a pending line whose head was trimmed. */
const PENDING_TRUNCATED_MARKER = "[runner_stderr_oversized]";

/**
 * A line that STARTS as JSON/array syntax is treated as structured evidence: it
 * may carry credentials escaped by JSON, so an incomplete one is never logged
 * or retained raw (its bytes are reported, its content is dropped).
 */
function looksStructured(line: string): boolean {
  const first = line.trimStart()[0];
  return first === "{" || first === "[";
}

/**
 * A JSON escape sequence inside a line that is NOT complete JSON. It may be a
 * prefixed or writer-truncated payload, so its boundary (and therefore any
 * credential inside it) cannot be proven: the content is dropped.
 */
const JSON_ESCAPE = /\\["\\/bfnrt]|\\u[0-9a-fA-F]{4}/;

function hasJsonEscapes(line: string): boolean {
  return JSON_ESCAPE.test(line);
}

type RunnerLineEvent = "review_stage" | "review_progress" | "runner_heartbeat";

/** The progress family a structured line belongs to, or `null` for non-progress. */
function runnerLineEvent(line: string): RunnerLineEvent | null {
  if (line.length > RUNNER_PROGRESS_LINE_MAX_CHARS || !line.includes('"event"')) return null;
  try {
    const parsed = JSON.parse(line) as { event?: unknown } | null;
    if (parsed === null || typeof parsed !== "object") return null;
    return parsed.event === "review_stage" ||
      parsed.event === "review_progress" ||
      parsed.event === "runner_heartbeat"
      ? parsed.event
      : null;
  } catch {
    return null;
  }
}

/**
 * Structured stderr lines whose `event` is a deciding runner fact (the closed
 * `runner_fact.fact` set in `src/contracts/log-event.ts`); `runner_fatal` is
 * converted to `fatal` before the check, so it is handled beside this set.
 */
const RUNNER_FACT_EVENTS: Record<string, true> = Object.freeze({
  recheck_skipped: true,
  recheck_fitted: true,
  recheck_seat_aborted: true,
  recheck_seat_retried: true,
  recheck_seat_failed: true,
  report_skipped: true,
  report_seat_aborted: true,
  report_seat_failed: true,
  credential_pool: true,
  custom_provider_collision: true,
});

/** The three plain-text seat lines the runner writes without JSON. */
const SEAT_ID_MAX_CHARS = 64;

function plainRunnerFact(line: string): { fact: string; line: string } | null {
  if (line.startsWith("review failed: no usable seat output")) {
    return { fact: "no_usable_seat", line: line.slice(0, STDERR_LOG_MAX_CHARS) };
  }
  if (!line.startsWith("review seat ")) return null;
  const rest = line.slice("review seat ".length);
  const capAt = rest.indexOf(" stopped by cap");
  const lostAt = rest.indexOf(" lost beside");
  const at = capAt >= 0 ? capAt : lostAt;
  if (at < 0) return null;
  const seat = rest.slice(0, at).slice(0, SEAT_ID_MAX_CHARS);
  const bounded = `review seat ${seat}${rest.slice(at)}`.slice(0, STDERR_LOG_MAX_CHARS);
  return { fact: capAt >= 0 ? "seat_stopped" : "seat_lost", line: bounded };
}

/** Lowercase hex SHA-256 of the UTF-8 input (workerd + bun compatible). */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8Encoder.encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** At most this many dropped seats are named individually; the rest are one counted digest. */
const OMITTED_SEAT_MAX_ENTRIES = 16;
/** Hex characters of a seat's SHA-256 digest kept as its stable omission id. */
const OMITTED_HASH_CHARS = 12;
/** Space always reserved for the `u:+<count>:<digest>` overflow record. */
const OMITTED_OVERFLOW_RESERVE_BYTES = 48;

/**
 * Cut the summary to `RESULT_SUMMARY_MAX_BYTES`, naming every cut: an
 * unreviewed seat is named by `u:<sha256-prefix>` (bounded, unambiguous), the
 * `coverage` and `findings` labels are always kept when those fields go, and
 * once the named seats hit their cap the remaining drops collapse into ONE
 * explicit `u:+<count>:<digest>` record with `omission_complete = false`.
 *
 * The overflow record's space is RESERVED while content is trimmed, so
 * appending it can never push the serialized summary back over the bound; the
 * omission truth is never trimmed (its metadata is bounded).
 *
 * Exported for the boundary regression.
 */
export async function boundResultSummary(summary: ResultSummary): Promise<ResultSummary> {
  const fits = (): boolean =>
    utf8Encoder.encode(JSON.stringify(summary)).byteLength + OMITTED_OVERFLOW_RESERVE_BYTES <=
    RESULT_SUMMARY_MAX_BYTES;
  const unnamedSeats: string[] = [];
  let namedSeats = 0;
  while (!fits()) {
    const coverage = summary.coverage;
    if (coverage !== null && coverage.unreviewed.length > 0) {
      const dropped = coverage.unreviewed[coverage.unreviewed.length - 1]!;
      summary.coverage = { ...coverage, unreviewed: coverage.unreviewed.slice(0, -1) };
      if (namedSeats < OMITTED_SEAT_MAX_ENTRIES) {
        const digest = (await sha256Hex(dropped.seat)).slice(0, OMITTED_HASH_CHARS);
        summary.omitted.push(`u:${digest}`);
        namedSeats += 1;
      } else {
        unnamedSeats.push(dropped.seat);
      }
      continue;
    }
    if (coverage !== null) {
      summary.coverage = null;
      summary.omitted.push("coverage");
      continue;
    }
    if (summary.findings !== null) {
      summary.findings = null;
      summary.omitted.push("findings");
      continue;
    }
    break;
  }
  if (unnamedSeats.length > 0) {
    const digest = (await sha256Hex(unnamedSeats.join("\u0000"))).slice(0, OMITTED_HASH_CHARS);
    summary.omitted.push(`u:+${unnamedSeats.length}:${digest}`);
    summary.omission_complete = false;
  }
  return summary;
}

/**
 * Parse the paid result from the whole stdout the exec produced. The last
 * non-blank line is the producer's document: the `mstar.review/v1` envelope or
 * the budget-exhausted signal. `null` when neither parses — then no
 * `runner_result` fact exists.
 */
async function summarizeResult(
  stdout: string,
  exitCode: number,
  secrets: readonly string[],
): Promise<ResultSummary | null> {
  const lines = stdout.trimEnd().split("\n");
  const last = (lines[lines.length - 1] ?? "").trim();
  if (last === "") return null;
  const redactText = (value: string): string => redactSecrets(redactExactSecrets(value, secrets));
  const identity = {
    applied_model: null,
    bytes: utf8Encoder.encode(stdout).byteLength,
    sha256: await sha256Hex(stdout),
    exit_code: exitCode,
    omission_complete: true,
  } as const;
  const envelope = parseReviewOutput(last);
  if (envelope.ok) {
    const counts: Record<string, number> = { "must-fix": 0, "should-fix": 0, "may-fix": 0, nit: 0 };
    for (const finding of envelope.output.findings) counts[finding.mergeClass] = (counts[finding.mergeClass] ?? 0) + 1;
    const omitted: string[] = ["applied_model"];
    const scorePct = envelope.output.tally?.scorePct ?? null;
    if (scorePct === null) omitted.push("score_pct");
    return boundResultSummary({
      result_kind: "review_envelope",
      schema: envelope.output.schema,
      verdict: envelope.output.verdict,
      score_pct: scorePct,
      findings: counts,
      coverage:
        envelope.coverage === null
          ? null
          : {
              seatsTotal: envelope.coverage.seatsTotal,
              seatsCompleted: envelope.coverage.seatsCompleted,
              stoppedReason: envelope.coverage.stoppedReason,
              unreviewed: envelope.coverage.unreviewed.map((entry) => ({
                seat: redactText(entry.seat),
                // Redact the raw scope values BEFORE encoding: JSON escaping
                // would otherwise hide an exact secret from the writer.
                scope: JSON.stringify(entry.scope.map(redactText)),
                reason: redactText(entry.reason),
              })),
            },
      budget: null,
      ...identity,
      omitted,
    });
  }
  const signal = parseBudgetExhaustedSignal(last);
  if (signal.ok) {
    return boundResultSummary({
      result_kind: "budget_exhausted_signal",
      schema: signal.signal.schema,
      verdict: null,
      score_pct: null,
      findings: null,
      coverage: null,
      budget: { seatsDispatched: signal.signal.seatsDispatched, seatsStopped: signal.signal.seatsStopped },
      ...identity,
      omitted: ["applied_model", "score_pct"],
    });
  }
  return null;
}

/** Terminal event for a paid exec whose dispatch never produced a process. */
function emitExecLost(observe: ExecObserve, cause: string): void {
  writeWorkerLog("info", {
    attempt_id: observe.attemptId,
    event: "runner_exec_lost",
    cause,
    recent_stderr: "",
  });
}

/**
 * The closed outcome of ONE marker-guarded runner-input file write. `failed`
 * carries a sanitized cause for the caller's failure row; the written bytes are
 * never part of it.
 */
export type WriteFileOutcome =
  | { kind: "written" }
  | { kind: "not-running" }
  | { kind: "marker-mismatch" }
  | { kind: "marker-unreadable" }
  | { kind: "deadline-spent"; remainingMs: number }
  | { kind: "retired" }
  | { kind: "failed"; cause: string };

/**
 * The cause of a write fault, proven input-free: our OWN sentence only. Neither
 * the SDK/transport message NOR its `code` is retained — `SandboxFileError.is`
 * is a structural guard, so a native error carrying that shape and an arbitrary
 * `E…` code could smuggle document text into the cause.
 */
function writeFailureCause(openedAtMs: number): string {
  return constantCause("the sandbox file write failed", openedAtMs);
}

/** Locked contract (compass contracts B). */
export type ReviewSandbox = {
  provision(
    marker: string,
    opts: { deadlineEpochMs: number; llmProxy?: { host: string } },
  ): Promise<ProvisionOutcome>;
  runCommand(
    command: ShellCommand,
    opts?: CommandOpts,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  runMarked(marker: string, command: ShellCommand, opts?: CommandOpts, observe?: ExecObserve): Promise<MarkedRun>;
  runDetached?(
    marker: string,
    command: ShellCommand,
    opts: CommandOpts | undefined,
    observe: ExecObserve,
  ): Promise<DetachedStart>;
  takeRun?(marker: string, attemptId: string): Promise<RunTaken>;
  /**
   * Stream the runner-input document to a sandbox file through the SDK's
   * `Files.writeFile` — no base64, no exec argument, no stdin pipe. The marker
   * proof runs first, so only the attempt's own container is written to.
   */
  writeFile(
    marker: string,
    path: string,
    content: Uint8Array,
    opts: { deadlineEpochMs: number },
  ): Promise<WriteFileOutcome>;
  /**
   * Read-only probe of this attempt's paid process. Every implementation and
   * proxy MUST answer it: a consumer holding the normal wrapped sandbox has to
   * be able to observe the attempt it just lost the reply from.
   */
  observeProcess(
    marker: string,
    attemptId: string,
    opts: { deadlineEpochMs: number; redact?: readonly string[] },
  ): Promise<SandboxObservation>;
  destroyMarked(marker: string, retention: RetentionProof): Promise<DestroyOutcome>;
  destroy(): Promise<void>;
  revoke?(): Promise<{ revoked: boolean; running: boolean }>;
  /**
   * Stop this attempt's paid process: a live `ExecProcess` is killed directly;
   * after a DO rebuild the recorded pid/pgid is signalled in-container. The
   * slot is destroyed only after the process exits or the grace forces it.
   */
  preempt?(marker: string, attemptId: string, opts: { graceMs: number }): Promise<PreemptOutcome>;
  /**
   * Freeze one capability record and reset the call counter in DO storage
   * before the paid step starts. The container never sees the real upstream
   * credentials; the proxy reads them on its behalf.
   */
  armLlmProxy?(record: CapabilityRecord): Promise<void>;
  /** Container-facing LLM proxy entrypoint, reached through `LlmProxyGateway`. */
  fetch?(request: Request): Promise<Response>;
};

/**
 * Why destroying this container cannot lose a result. A matching marker proves
 * WHICH container it is, never that anything in it is safe to discard, so the
 * caller must name a fact — and only two facts authorise destruction:
 *
 * - `retained`: the paid call RETURNED and its result is durably persisted.
 * - `no-paid-work`: the attempt never reached the paid call.
 *
 * Nothing else qualifies. A rejected exec, a lost reply, an output-stream
 * error, a timeout or a DO restart is not evidence that a child stopped, so
 * none of them authorises destruction — an unproven container is left to the
 * platform's inactivity reclamation instead.
 */
export type RetentionProof = { readonly kind: "retained" } | { readonly kind: "no-paid-work" };

function isRetentionProof(proof: RetentionProof | undefined): proof is RetentionProof {
  return proof?.kind === "retained" || proof?.kind === "no-paid-work";
}

const AWAIT_EXPIRED = Symbol("await-expired");

const KILL_GRACE_MS = 5_000;

/**
 * Printed on stderr by the wrapper's own refusal. Exit 125 alone proves
 * nothing — `timeout` also exits 125 when it cannot run the command, and the
 * command may `exit 125` itself — so a deadline refusal must be named.
 */
export const EXEC_DEADLINE_REFUSED_SENTINEL = "mstar-deadline-refused";

/**
 * The clock both wrappers evaluate in the container, so nothing derived from it
 * can drift between them.
 */
const EXEC_DEADLINE_CLOCK = [
  "grace_s=$((grace_ms / 1000))",
  "remaining=$((deadline_s - $(date +%s) - 1))",
  `if [ "$remaining" -le "$grace_s" ]; then echo ${EXEC_DEADLINE_REFUSED_SENTINEL} >&2; exit 125; fi`,
  "remaining=$((deadline_s - $(date +%s) - 1))",
  `if [ "$remaining" -le "$grace_s" ]; then echo ${EXEC_DEADLINE_REFUSED_SENTINEL} >&2; exit 125; fi`,
];

/**
 * The in-container deadline evaluation, run by the container's own shell:
 * `$1` = the absolute deadline in Unix SECONDS, `$2` = the SIGKILL grace in ms,
 * `$3` = the command. `container.exec`'s relative timeout restarts when the
 * process actually starts, so a host-side number can never be absolute; the
 * wrapper reads `date +%s` inside the container and a window at or below the
 * grace REFUSES with 125 and the sentinel on stderr, WITHOUT starting anything.
 *
 * The clock is sampled TWICE, the second time immediately before the exec: a
 * single early sample can be stale by a container suspension, and a duration
 * derived from it would let the child outlive the instant on resume. The first
 * sample still answers the cheap case (a window already spent when the shell
 * started) without paying the rest of the wrapper.
 *
 * Residual (documented in the review-budget deployment gate): a suspension
 * strictly between the FINAL sample and `exec timeout` still hands the child a
 * duration computed before the freeze. No shell can close that — it needs a
 * kernel-side watchdog the platform does not expose — and it is now a window of
 * a few syscalls rather than the whole request.
 *
 * Exported so the suite can execute the exact wrapper the container runs.
 */
export const EXEC_DEADLINE_WRAPPER = [
  "deadline_s=$1; grace_ms=$2; shift 2",
  ...EXEC_DEADLINE_CLOCK,
  'exec timeout --kill-after=$grace_s "$((remaining - grace_s))" /bin/sh -lc "$1"',
].join("; ");

/**
 * The same clock, for a paid command that must leave process evidence behind.
 * `$1` deadline seconds, `$2` grace ms, `$3` evidence directory, `$4` the
 * launcher script, `$5` the persisted-log byte bound, `$6` the result-document
 * cap, `$7` this launch's nonce, `$8` the command — the command stays LAST so
 * the argv keeps the sink where every probe expects it.
 */
export const EXEC_DEADLINE_EVIDENCE_WRAPPER = [
  "deadline_s=$1; grace_ms=$2; dir=$3; launch=$4; max=$5; cap=$6; nonce=$7; cmd=$8",
  ...EXEC_DEADLINE_CLOCK,
  'exec timeout --kill-after=$grace_s "$((remaining - grace_s))" /bin/sh -c "$launch" mstar-evidence "$dir" "$cmd" "$max" "$cap" "$nonce"',
].join("; ");

/**
 * How long a probe-only exec may outlive the caller's deadline before the host
 * abandons its drain: the wrapper's own `timeout --kill-after` needs a moment
 * to reap the probe, and nothing else is granted.
 */
export const PROBE_KILL_GRACE_MS = 1_000;

/**
 * The same clock for a PROBE-ONLY command: no kill reserve is subtracted, so
 * the read may spend the caller's WHOLE remaining window — a positive fraction
 * of a second included — and still answer in the last moments before the
 * deadline. The window is millisecond-precise here because whole seconds would
 * throw away the final second; `timeout` then kills the probe one second past
 * that window and the host-side await bounds it too. Only a spent deadline
 * refuses, with the same sentinel the paid wrapper uses.
 */
export const EXEC_PROBE_DEADLINE_WRAPPER = [
  "deadline_ms=$1; shift 1",
  "now_ms=$(date +%s%3N 2>/dev/null)",
  'case "$now_ms" in *[!0-9]*|"") now_ms="";; esac',
  // Only a plausible epoch-millisecond value is a clock: BSD `date` expands
  // `%3N` into a 19-digit number that is not epoch ms, so anything outside this
  // band falls back to whole seconds (which can overestimate the window by
  // under one second — the safe direction — and still refuses a spent one).
  'if [ -z "$now_ms" ] || [ "$now_ms" -lt 1000000000000 ] || [ "$now_ms" -gt 9999999999999 ]; then ' +
    'now_ms=$(($(date +%s) * 1000)); fi',
  "remaining_ms=$((deadline_ms - now_ms))",
  `if [ "$remaining_ms" -le 0 ]; then echo ${EXEC_DEADLINE_REFUSED_SENTINEL} >&2; exit 125; fi`,
  "secs=$(( (remaining_ms + 999) / 1000 ))",
  'if [ "$secs" -lt 1 ]; then secs=1; fi',
  'exec timeout --kill-after=1 "$secs" /bin/sh -lc "$1"',
].join("; ");

/** Returned tail bytes a probe carries; a caller needing more reads the marker path. */
export const PROCESS_TAIL_MAX_BYTES = 4 * 1024;

/** Persisted diagnostic-log bound; the writer rewrites a log to half when it outgrows this. */
export const PROCESS_LOG_MAX_BYTES = 256 * 1024;

/**
 * The paid exec's launcher (ADR sandbox-observation). `$1` = evidence
 * directory, `$2` = the command, `$3` = the diagnostic-log bound, `$4` = the
 * result-document cap (`PROCESS_RESULT_MAX_BYTES`, `./gitops`), `$5` = this
 * launch's nonce.
 *
 * The child's streams reach the caller through `tee -p` — byte-exact, so the
 * paid stdout result envelope is unchanged — while the same bytes reach
 * attempt-scoped evidence next to the PID, the container boot identity, the
 * start time, the launch nonce and an atomically published exit code:
 *
 * - `<dir>/launch-nonce`: written AFTER the stale-file clear and BEFORE the
 *   child starts, so a directory an earlier launch left behind can only ever
 *   carry that earlier launch's nonce.
 * - `<dir>/publisher`: the LAUNCHER's own PID, written before the child starts.
 *   It owns result and exit publication, so a probe that finds the runner gone
 *   with no exit must still ask whether this launcher can finalize.
 * - `<dir>/stdout`, `<dir>/stderr`: byte-exact DIAGNOSTIC logs, written by a
 *   `bounded` copier that cuts each log to its newest half while the child
 *   runs (and once more at EOF, so a fast exit is bounded too). It copies
 *   chunks, so an unterminated multi-megabyte document is never buffered.
 * - `<dir>/result`: the COMPLETE stdout document (byte-exact, capped). If it
 *   would exceed the cap, `<dir>/result.overflow` is published instead and no
 *   `result` exists — never a silently truncated document.
 *
 * `tee -p` is what decouples evidence from the caller: when the downstream
 * reader disappears, EPIPE on that pipe is tolerated and both evidence sinks
 * keep receiving the child's output, so the paid child is never killed by a
 * lost reply (the failure this protocol exists to survive). The child keeps
 * the caller's stdin (credential transport) because it runs in the FOREGROUND:
 * a backgrounded child would be handed /dev/null by a POSIX shell.
 *
 * Exported so the suite can execute the exact launcher the container runs.
 */
export const PROCESS_EVIDENCE_WRAPPER = [
  'dir=$1; cmd=$2; max=$3; cap=$4; nonce=$5; half=$((max / 2)); over=$((cap + 1))',
  'umask 077',
  'mkdir -p "$dir" || exit 126',
  'boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)',
  'if [ -n "$boot" ]; then printf %s "$boot" > "$dir/boot"; fi',
  'ms=$(date +%s%3N 2>/dev/null)',
  'case "$ms" in *[!0-9]*|"") ms=$(($(date +%s) * 1000));; esac',
  'printf %s "$ms" > "$dir/started"',
  'rm -f "$dir/exit" "$dir/pid" "$dir/publisher" "$dir/launch-nonce" "$dir/stdout" "$dir/stderr" "$dir/result" "$dir/result.overflow" "$dir"/out.fifo "$dir"/err.fifo "$dir"/out.evidence.fifo "$dir"/err.evidence.fifo "$dir"/out.result.fifo',
  // The launch identity is written BEFORE the child starts: a directory left by
  // an earlier launch is cleared here and can never answer with this nonce.
  'if [ -n "$nonce" ]; then printf %s "$nonce" > "$dir/launch-nonce"; fi',
  // This launcher is the evidence PUBLISHER: it outlives the child while it
  // waits for its copiers and publishes result/exit. Recording it under the
  // same boot and nonce lets a probe tell finalization from a lost process.
  'printf %s $$ > "$dir/publisher.part" && mv "$dir/publisher.part" "$dir/publisher"',
  // A `tee` that cannot tolerate a closed downstream pipe would die on EPIPE,
  // orphan the child's FIFO and kill the paid process. GNU/BSD `-p` keeps
  // writing the remaining sinks; the probe keeps a stricter platform honest.
  'tee_p=-p',
  'tee $tee_p /dev/null </dev/null >/dev/null 2>&1 || tee_p=',
  'mkfifo "$dir/out.fifo" "$dir/err.fifo" "$dir/out.evidence.fifo" "$dir/err.evidence.fifo" "$dir/out.result.fifo" || exit 126',
  // The ONLY writer of one diagnostic log. It copies fixed byte CHUNKS (never a
  // buffered line), so a multi-megabyte unterminated document costs one 64 KiB
  // buffer, bytes reach the log while the child runs, and appending + cutting
  // happen in the same synchronous step — no window can lose bytes and a fast
  // exit is still bounded. The file peaks at its bound plus ONE chunk between
  // a write and its trim, and settles at half the bound.
  //
  // `conv=notrunc` is REQUIRED: some dd implementations (uutils coreutils,
  // shipped by Ubuntu 26.04) truncate a regular-file stdout to the bytes of the
  // current copy, so the loop's final zero-byte read at EOF would erase the
  // whole log. POSIX `notrunc` keeps the append-only semantics on GNU, uutils
  // and BSD dd alike.
  'bounded() {',
  '  f=$1; lim=$2; half=$((lim / 2)); have=0',
  '  : > "$f"',
  '  while :; do',
  '    dd bs=65536 count=1 conv=notrunc 2>/dev/null >> "$f"',
  '    n=$(wc -c < "$f" 2>/dev/null) || break',
  '    if [ "$n" -eq "$have" ]; then break; fi',
  '    have=$n',
  '    if [ "$have" -gt "$lim" ]; then tail -c "$half" "$f" > "$f.part" && mv "$f.part" "$f"; have=$half; fi',
  '  done',
  '}',
  'head -c "$over" < "$dir/out.result.fifo" > "$dir/result.part" &',
  'res_head=$!',
  'bounded "$dir/stdout" "$max" < "$dir/out.evidence.fifo" >/dev/null &',
  'out_copy=$!',
  'bounded "$dir/stderr" "$max" < "$dir/err.evidence.fifo" >/dev/null &',
  'err_copy=$!',
  'tee $tee_p "$dir/out.evidence.fifo" "$dir/out.result.fifo" < "$dir/out.fifo" &',
  'out_tee=$!',
  'tee $tee_p "$dir/err.evidence.fifo" >&2 < "$dir/err.fifo" &',
  'err_tee=$!',
  `/bin/sh -c 'd=$2; printf %s $$ > "$d/pid.part" && mv "$d/pid.part" "$d/pid"; exec /bin/sh -lc "$1"' mstar-child "$cmd" "$dir" > "$dir/out.fifo" 2> "$dir/err.fifo"`,
  'code=$?',
  'wait "$out_tee" "$err_tee" "$out_copy" "$err_copy" "$res_head"',
  'rs=$(wc -c < "$dir/result.part" | tr -d " ")',
  'if [ "$rs" -gt "$cap" ]; then rm -f "$dir/result.part"; printf %s "$rs" > "$dir/result.overflow"; else mv "$dir/result.part" "$dir/result"; fi',
  'printf %s "$code" > "$dir/exit.part" && mv "$dir/exit.part" "$dir/exit"',
  'exit "$code"',
].join("\n");

/**
 * The `running`/`lost` decision once the first exit lookup found nothing. The
 * recorded runner PID alone is not enough: the launcher reaps it BEFORE it
 * drains its copiers and publishes result/exit, so a probe landing in that
 * ordinary finalization window must not call the paid process lost while its
 * publisher can still commit. `running` therefore covers both the child and
 * the publisher.
 *
 * The publisher can also commit and exit BETWEEN that first lookup and this
 * check, which would otherwise answer `lost` for a launch that did finalize.
 * So before answering `lost`, the exit file is read ONE more time: exit
 * evidence stays authoritative, and the extra read is a single pass — no wait
 * and no retry loop. The launcher writes `publisher` under the same boot and
 * launch nonce as the rest of the evidence.
 *
 * Composed into the probe and exported so the suite can execute the exact
 * decision against evidence on a host with no `/proc` boot identity.
 */
export const PROCESS_LIVENESS_WRAPPER = [
  'if kill -0 "$pid" 2>/dev/null; then printf \'state=running\\n\'; else',
  'pub=$(cat "$dir/publisher" 2>/dev/null)',
  'if [ -n "$pub" ] && kill -0 "$pub" 2>/dev/null; then printf \'state=running\\n\'; else',
  `if [ -f "$dir/exit" ]; then printf 'exit=%s\\n' "$(cat "$dir/exit")"; else printf 'state=lost\\n'; fi`,
  'fi',
  'fi',
].join("\n");

/**
 * The probe body: one read of the same evidence, in the same closed vocabulary.
 * Exit codes name WHY evidence is unusable (4 directory/PID/start, 5 boot
 * identity, 6 a boot that is not the one the evidence was recorded on), so the
 * caller maps them to `unavailable` instead of guessing a state. The recorded
 * launch nonce rides the answer unchanged (or is absent): the caller owns the
 * comparison, because only it knows which launch it is asking about.
 *
 * Exported so the suite can execute the exact probe the container runs.
 */
export const PROCESS_PROBE_WRAPPER = [
  '[ -d "$dir" ] || exit 4',
  'boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null) || exit 5',
  '[ -n "$boot" ] || exit 5',
  'rec=$(cat "$dir/boot" 2>/dev/null) || exit 5',
  '[ "$rec" = "$boot" ] || exit 6',
  'pid=$(cat "$dir/pid" 2>/dev/null) || exit 4',
  'started=$(cat "$dir/started" 2>/dev/null) || exit 4',
  `printf 'boot=%s\\npid=%s\\nstarted=%s\\n' "$boot" "$pid" "$started"`,
  'if [ -s "$dir/launch-nonce" ]; then printf "nonce=%s\\n" "$(cat "$dir/launch-nonce")"; fi',
  `if [ -f "$dir/exit" ]; then printf 'exit=%s\\n' "$(cat "$dir/exit")"; else\n${PROCESS_LIVENESS_WRAPPER}\nfi`,
  `if [ -f "$dir/stdout" ]; then printf 'out=%s\\n' "$(tail -c "$max" "$dir/stdout" | base64 | tr -d '\\n')"; fi`,
  `if [ -f "$dir/stderr" ]; then printf 'err=%s\\n' "$(tail -c "$max" "$dir/stderr" | base64 | tr -d '\\n')"; fi`,
  'if [ -f "$dir/stderr" ]; then m=$(date -r "$dir/stderr" +%s 2>/dev/null); case "$m" in *[!0-9]*|"") ;; *) printf "out_mtime=%s\\n" "$m";; esac; fi',
].join("\n");

/**
 * The probe command, with both values sanitized to `[A-Za-z0-9_/.-]` by
 * `processEvidenceDir`, so they need no shell quoting here.
 */
function processProbeCommand(dir: string, maxBytes: number): ShellCommand {
  return shellCommand(`dir=${dir}; max=${maxBytes}\n${PROCESS_PROBE_WRAPPER}`);
}

/** One probe document. `null` means the evidence contradicts itself. */
type ProbedProcess = {
  bootId: string;
  pid: number;
  startedAt: number;
  launchNonce: string | null;
  exitCode: number | null;
  lastOutputAtMs: number | null;
  state: "running" | "lost" | null;
  stdout: string | null;
  stderr: string | null;
};

/** Base64 log bytes back to text; `null` only when the probe omitted the field. */
function decodeProbedTail(encoded: string | undefined): string | null {
  if (encoded === undefined) return null;
  try {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

export function parseProbe(stdout: string): ProbedProcess | null {
  const fields = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at);
    if (!fields.has(key)) fields.set(key, line.slice(at + 1));
  }
  const bootId = fields.get("boot");
  const pid = Number(fields.get("pid"));
  const startedAt = Number(fields.get("started"));
  const rawExit = fields.get("exit");
  const rawMtime = fields.get("out_mtime");
  const rawState = fields.get("state");
  if (bootId === undefined || bootId === "") return null;
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!Number.isInteger(startedAt) || startedAt <= 0) return null;
  const exitCode = rawExit === undefined ? null : Number(rawExit);
  if (exitCode !== null && (!Number.isInteger(exitCode) || exitCode < 0)) return null;
  if (rawState !== undefined && rawState !== "running" && rawState !== "lost") return null;
  // No exit code AND no liveness answer: the evidence cannot state an outcome.
  if (exitCode === null && rawState === undefined) return null;
  return {
    bootId,
    pid,
    startedAt,
    launchNonce: fields.get("nonce") ?? null,
    exitCode,
    lastOutputAtMs:
      rawMtime !== undefined && /^\d+$/.test(rawMtime) && Number.isFinite(Number(rawMtime) * 1000)
        ? Number(rawMtime) * 1000
        : null,
    state: rawState ?? null,
    stdout: decodeProbedTail(fields.get("out")),
    stderr: decodeProbedTail(fields.get("err")),
  };
}

/**
 * The one "no evidence" answer. Frozen: it is handed to callers as-is, and
 * nothing may turn an unreadable probe into a state the evidence did not state.
 */
const UNAVAILABLE_OBSERVATION: SandboxObservation = Object.freeze({
  state: "unavailable",
  pid: null,
  bootId: null,
  startedAt: null,
  exitCode: null,
  lastOutputAtMs: null,
  launchNonce: null,
  stdoutTail: null,
  stderrTail: null,
  complete: false,
});

function normalizedTimeoutMs(requested: number | undefined): number {
  const ms = requested ?? DEFAULT_EXEC_TIMEOUT_MS;
  return Number.isFinite(ms) ? Math.max(1, ms) : DEFAULT_EXEC_TIMEOUT_MS;
}

/** The TERM/KILL builder's stdout: `pid=<n> pgid=<n>` then `signalled` or `gone`. */
function parseSignalStatus(stdout: string): "signalled" | "gone" | null {
  let ids = false;
  let status: "signalled" | "gone" | null = null;
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const match = /^pid=(\d+) pgid=(\d+)$/.exec(line);
    if (match !== null) {
      if (Number(match[1]) <= 0 || Number(match[2]) <= 0) return null;
      ids = true;
    } else if (line === "signalled" || line === "gone") {
      status = line;
    }
  }
  return ids ? status : null;
}

/** Bounded read of the token-usage document; absent or over-cap is `null`. */
function parseTokenUsageRead(stdout: string): string | null {
  const out = stdout.trimEnd();
  const split = out.lastIndexOf("\n");
  if (split < 0) return null;
  return out.slice(split + 1).trim() === "0" ? out.slice(0, split) : null;
}

async function boundedAwait<T>(work: Promise<T>, atMs: number): Promise<T | typeof AWAIT_EXPIRED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<typeof AWAIT_EXPIRED>((resolve) => {
        timer = setTimeout(() => resolve(AWAIT_EXPIRED), Math.max(0, atMs - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const MARKER_PATH = "/tmp/mstar-review-attempt";
const MARKER_READ_COMMAND = shellCommand(`[ -f '${MARKER_PATH}' ] || exit 3; cat -- '${MARKER_PATH}'`);
const MARKER_WRITE_COMMAND = shellCommand(
  `umask 077; printf '%s' "$MSTAR_ATTEMPT_MARKER" > '${MARKER_PATH}'`,
);

const REVOKED_KEY = "attempt-revoked";

const CONTAINER_IMAGE_KEY = "sandbox";
const EGRESS_MODE_KEY = "container-egress-mode";
const CONTAINER_INSTANCE = "basic" as const;
const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;

const utf8 = new TextDecoder();
const utf8Encoder = new TextEncoder();

/** The last `maxBytes` bytes of `text`, never a broken code point at the cut. */
function tailByBytes(text: string, maxBytes: number): string {
  const bytes = utf8Encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  return utf8.decode(bytes.slice(bytes.byteLength - maxBytes)).replace(/^\uFFFD+/, "");
}

/**
 * Every exact secret plus its JSON-escaped form: a prefixed or
 * writer-truncated diagnostic may carry either, and we cannot know which parse
 * boundary it crossed.
 */
function exactSecretForms(values: readonly string[]): string[] {
  const forms: string[] = [];
  for (const value of values) {
    if (value === "") continue;
    forms.push(value);
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== "" && escaped !== value) forms.push(escaped);
  }
  return forms;
}

async function writeExecStdin(stream: WritableStream | null, payload: Uint8Array): Promise<void> {
  if (stream === null) throw new Error("the container exec opened no stdin stream");
  const writer = stream.getWriter();
  await writer.write(payload);
  await writer.close();
}

/**
 * The review-sandbox Durable Object (wrangler `class_name: "SandboxV1"` — the
 * exported name must match wrangler.jsonc's containers/durable_objects/
 * migrations entries). Owns and starts its own container; the Worker reaches
 * its RPC methods through `getSandbox()`.
 *
 * The class carries a NEW name (and a new `new_sqlite_classes` migration tag)
 * on purpose: a container application cannot change its scheduling policy in
 * place or attach to a Durable Object namespace the 0.12-era application
 * already owns — the 1.0 replacement must be a new class/namespace, or the
 * deploy lands the new Worker version with no durable_object application
 * behind it (containers migration guide, migrate-to-durable-object-scheduling-policy).
 */
export class SandboxV1 extends DurableObject {
  private revoked = false;
  /** The paid exec this incarnation opened, so a preempt can kill the handle. */
  private active: {
    attemptId: string;
    marker: string;
    process: ExecProcess;
    launchNonce: string | null;
  } | null = null;
  /** The drained run of the paid exec this incarnation opened, until takeRun collects it once. */
  private drained: { attemptId: string; marker: string; run: MarkedRun } | null = null;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
    }
    void ctx.blockConcurrencyWhile(async () => {
      this.revoked = (await ctx.storage.get<boolean>(REVOKED_KEY)) === true;
    });
  }

  private get container(): Container {
    const container = this.ctx.container;
    if (!container) throw new Error("The container binding is not configured");
    return container;
  }

  private get workflowBinding(): Workflow | undefined {
    // The DurableObject base types env as the deployment-specific binding map.
    const env = this.env as { REVIEW_WORKFLOW?: Workflow } | undefined;
    return env?.REVIEW_WORKFLOW;
  }

  async armLlmProxy(record: CapabilityRecord): Promise<void> {
    if (!Number.isFinite(record.maxCalls) || record.maxCalls <= 0) {
      throw new Error("armLlmProxy: maxCalls must be a positive finite number");
    }
    if (!Number.isFinite(record.expiresAt) || record.expiresAt <= 0) {
      throw new Error("armLlmProxy: expiresAt must be a positive finite number");
    }
    if (record.attemptId.trim() === "" || record.tokenDigest.trim() === "") {
      throw new Error("armLlmProxy: attemptId and tokenDigest must be non-empty");
    }
    await this.ctx.storage.put(LLM_PROXY_RECORD_KEY, record);
    await this.ctx.storage.put(LLM_PROXY_CALLS_KEY, 0);
  }

  async fetch(request: Request): Promise<Response> {
    // The DO env is the deployment binding map; narrow to the optional
    // bindings the proxy reads.
    const env = this.env as {
      DB?: D1Database;
      DASHBOARD_ENCRYPTION_KEY?: string;
      KEY_COOLDOWN?: DurableObjectNamespace;
      DEPLOYMENT_MODE?: string;
    };
    return handleLlmProxyRequest(request, {
      storage: this.ctx.storage,
      revoked: this.revoked,
      db: env.DB,
      encryptionKey: env.DASHBOARD_ENCRYPTION_KEY,
      cooldownNamespace: env.KEY_COOLDOWN,
      deploymentMode: env.DEPLOYMENT_MODE === "saas" ? "saas" : "self-hosted",
      log: (fields, msg) => writeWorkerLog("warn", fields, msg),
    });
  }

  async provision(
    marker: string,
    opts: { deadlineEpochMs: number; llmProxy?: { host: string } },
  ): Promise<ProvisionOutcome> {
    const markerOpts = { env: { MSTAR_ATTEMPT_MARKER: marker } };
    this.assertBounds(MARKER_WRITE_COMMAND, markerOpts);
    return this.exclusive(async () => {
      if (this.revoked) return { kind: "retired" };
      const deadlineEpochMs = opts.deadlineEpochMs;
      const requestedEgressMode = opts.llmProxy === undefined ? "open" : "locked";
      try {
        const container = this.container;
        if (!container.running) {
          const image = container.images[CONTAINER_IMAGE_KEY];
          // A missing image is a terminal setup fault, never a transient start
          // failure: RETURN it (a throw here would be caught as `unavailable`).
          if (image === undefined) return { kind: "misconfigured", reason: "image_missing" };
          if (opts.llmProxy !== undefined) {
            // Loopback Fetcher for the intercepted proxy host: the DO's own
            // name is the sandbox id the gateway forwards back to this slot.
            const sandboxId = this.ctx.id?.name;
            const exports = this.ctx.exports as unknown as
              | {
                  LlmProxyGateway?: (opts: { props: { sandboxId: string } }) => Fetcher;
                  EgressPassThroughGateway?: (opts: {
                    props: EgressPassThroughProps;
                  }) => Fetcher;
                }
              | undefined;
            const gateway = exports?.LlmProxyGateway;
            const passThroughGateway = exports?.EgressPassThroughGateway;
            if (
              sandboxId === undefined ||
              sandboxId === "" ||
              gateway === undefined ||
              passThroughGateway === undefined
            ) {
              return { kind: "misconfigured", reason: "proxy_gateway_missing" };
            }
            const r2Target = reviewInputPassThroughTarget(
              (this.env ?? {}) as {
                REVIEW_INPUT_ACCOUNT_ID?: string;
                REVIEW_INPUT_BUCKET_NAME?: string;
              },
            );
            if (r2Target.kind === "invalid") {
              return { kind: "misconfigured", reason: "proxy_intercept_failed" };
            }
            try {
              await container.interceptOutboundHttps(
                opts.llmProxy.host,
                gateway({ props: { sandboxId } }),
              );
              for (const host of EGRESS_PASS_THROUGH_HOSTS) {
                await container.interceptOutboundHttps(
                  host,
                  passThroughGateway({ props: { host } }),
                );
              }
              if (r2Target.kind === "target") {
                await container.interceptOutboundHttps(
                  r2Target.host,
                  passThroughGateway({
                    props: {
                      host: r2Target.host,
                      allowedMethods: r2Target.allowedMethods,
                      allowedPathPrefix: r2Target.allowedPathPrefix,
                    },
                  }),
                );
              }
            } catch {
              return { kind: "misconfigured", reason: "proxy_intercept_failed" };
            }
          }
          await this.ctx.storage.put(EGRESS_MODE_KEY, requestedEgressMode);
          container.start({
            image,
            instance: CONTAINER_INSTANCE,
            enableInternet: opts.llmProxy === undefined,
          });
          const armed = await boundedAwait(
            container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
            deadlineEpochMs,
          );
          if (armed === AWAIT_EXPIRED) return { kind: "unavailable" };
        } else {
          // A running slot keeps the posture it started with; a flag flip
          // between provisions must not reuse it with the new snapshot's env.
          let stored: string | undefined;
          try {
            stored = await this.ctx.storage.get<string>(EGRESS_MODE_KEY);
          } catch {
            stored = undefined;
          }
          const mismatch =
            requestedEgressMode === "locked"
              ? stored !== "locked"
              : stored !== undefined && stored !== "open";
          if (mismatch) return { kind: "misconfigured", reason: "egress_mode_mismatch" };
        }
        // A running slot keeps its disk, so the marker is rewritten only when
        // the bytes are ABSENT or different; the fresh-disk case is the branch
        // above. An UNREADABLE marker is neither: writing over it would claim a
        // provision the slot never proved, so it is `unavailable` and the next
        // entry tries again.
        const current = await this.readMarker(container, deadlineEpochMs);
        if (current.kind === "unreadable") return { kind: "unavailable" };
        if (current.kind !== "bytes" || current.text !== marker) {
          const written = await this.writeMarker(container, markerOpts, deadlineEpochMs);
          if (!written) return { kind: "unavailable" };
        }
        const confirmed = await this.readMarker(container, deadlineEpochMs);
        if (confirmed.kind !== "bytes" || confirmed.text !== marker) {
          return { kind: "unavailable" };
        }
        return { kind: "provisioned" };
      } catch {
        return { kind: "unavailable" };
      }
    });
  }

  private gate: Promise<unknown> = Promise.resolve();

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.gate.then(run, run);
    this.gate = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async runCommand(
    command: ShellCommand,
    opts?: CommandOpts,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const prepared = { stdin: this.assertBounds(command, opts) };
    const container = await this.exclusive(async () => {
      // A retired slot is a different refusal from a stopped one: the fence is
      // permanent (a successor owns the PR or the container was destroyed), so
      // the caller must not treat it as a transient "provision me again".
      if (this.revoked) {
        throw new Error("this attempt was revoked by the successor that took its PR — nothing may start");
      }
      const handle = this.container;
      if (!handle.running) {
        throw new ContainerNotRunningError(
          "the attempt container is not running — only provisioning may start it",
        );
      }
      return handle;
    });
    const result = await this.execCommand(container, command, opts, prepared);
    if ("kind" in result && result.kind === "reply-lost") {
      throw new Error(
        `the exec was issued and its reply was lost — the command may have run${result.cause === undefined ? "" : ` — ${result.cause}`}`,
      );
    }
    if ("kind" in result) {
      throw new Error("the exec deadline was spent before the process started");
    }
    return result;
  }

  /**
   * Probe-only: it never starts a container. The caller's absolute deadline is
   * the ONE budget — the marker read and the command share it, and the proof
   * gets none of its own.
   */
  private openMarked(
    marker: string,
    command: ShellCommand,
    opts: CommandOpts | undefined,
    observe: ExecObserve,
  ): Promise<Exclude<MarkedRun, { kind: "ran" }> | { kind: "opened"; opened: OpenedExec; observe: ExecObserve }>;
  private openMarked(
    marker: string,
    command: ShellCommand,
    opts?: CommandOpts,
    observe?: ExecObserve,
  ): Promise<MarkedRun | { kind: "opened"; opened: OpenedExec; observe: ExecObserve }>;
  private async openMarked(
    marker: string,
    command: ShellCommand,
    opts?: CommandOpts,
    observe?: ExecObserve,
  ): Promise<MarkedRun | { kind: "opened"; opened: OpenedExec; observe: ExecObserve }> {
    return this.exclusive(
      async (): Promise<MarkedRun | { kind: "opened"; opened: OpenedExec; observe: ExecObserve }> => {
        if (this.revoked) return { kind: "retired" };
        const container = this.container;
        if (!container.running) return { kind: "not-running" };
        const deadlineEpochMs =
          opts?.deadlineEpochMs ?? Date.now() + normalizedTimeoutMs(opts?.timeout);
        // A probe may spend the whole window — any positive remainder, the final
        // second included; the paid exec keeps its kill reserve.
        const reserveMs = opts?.probeOnly === true ? 0 : KILL_GRACE_MS;
        if (deadlineEpochMs - Date.now() <= reserveMs) {
          return { kind: "deadline-spent", remainingMs: deadlineEpochMs - Date.now() };
        }
        const proof = await this.readMarker(container, deadlineEpochMs);
        if (proof.kind === "unreadable") return { kind: "marker-unreadable" };
        if (proof.kind !== "bytes" || proof.text !== marker) return { kind: "marker-mismatch" };
        if (deadlineEpochMs - Date.now() <= reserveMs) {
          return { kind: "deadline-spent", remainingMs: deadlineEpochMs - Date.now() };
        }
        const openedAtMs = Date.now();
        try {
          const opened = await this.openExec(
            container,
            command,
            { ...opts, deadlineEpochMs },
            undefined,
            observe,
          );
          if ("kind" in opened) return opened;
          if (observe === undefined) {
            // A non-paid command drains under the gate as before.
            const ran = await this.drainExec(opened);
            return "kind" in ran ? ran : ({ kind: "ran", ...ran } as const);
          }
          this.active = {
            attemptId: observe.attemptId,
            marker,
            process: opened.process,
            launchNonce: observe.launchNonce ?? null,
          };
          return { kind: "opened", opened, observe };
        } catch (err) {
          return {
            kind: "reply-lost",
            cause: execCause(err, openedAtMs, execSensitiveValues(command, opts)),
            ...(observe === undefined ? {} : { evidence: null }),
          };
        }
      },
    );
  }

  async runMarked(
    marker: string,
    command: ShellCommand,
    opts?: CommandOpts,
    observe?: ExecObserve,
  ): Promise<MarkedRun> {
    const gated = await this.openMarked(marker, command, opts, observe);
    if (gated.kind !== "opened") return gated;
    const { opened, observe: observer } = gated;
    // The paid exec is open: the gate is released so process observation and
    // preemption answer while this run drains outside it.
    try {
      const ran = await this.execStreaming(
        opened.process,
        opened.openedAtMs,
        opened.deadlineMs,
        opened.stdinPayload,
        observer,
        opened.describeError,
      );
      return "kind" in ran ? ran : ({ kind: "ran", ...ran } as const);
    } catch (err) {
      const failed = err as Error & { evidence?: ExecStreamEvidence | null };
      return {
        kind: "reply-lost",
        cause: opened.describeError(err),
        evidence: failed.evidence ?? null,
      };
    } finally {
      if (this.active?.process === opened.process) this.active = null;
    }
  }

  async runDetached(
    marker: string,
    command: ShellCommand,
    opts: CommandOpts | undefined,
    observe: ExecObserve,
  ): Promise<DetachedStart> {
    const gated = await this.openMarked(marker, command, opts, observe);
    if (gated.kind !== "opened") return gated;
    this.ctx.waitUntil(this.drainDetached(marker, gated));
    return { kind: "started", pid: gated.opened.process.pid ?? null };
  }

  private async drainDetached(
    marker: string,
    gated: { opened: OpenedExec; observe: ExecObserve },
  ): Promise<void> {
    const { opened, observe } = gated;
    let run: MarkedRun;
    try {
      const ran = await this.execStreaming(
        opened.process,
        opened.openedAtMs,
        opened.deadlineMs,
        opened.stdinPayload,
        observe,
        opened.describeError,
      );
      run = "kind" in ran ? ran : ({ kind: "ran", ...ran } as const);
    } catch (err) {
      const failed = err as Error & { evidence?: ExecStreamEvidence | null };
      run = {
        kind: "reply-lost",
        cause: opened.describeError(err),
        evidence: failed.evidence ?? null,
      };
    }
    try {
      if (this.active?.process === opened.process) {
        this.drained = { attemptId: observe.attemptId, marker, run };
        await this.announce(observe.attemptId, run);
      }
    } finally {
      if (this.active?.process === opened.process) this.active = null;
    }
  }

  private async announce(attemptId: string, run: MarkedRun): Promise<void> {
    const workflow = this.workflowBinding;
    if (workflow === undefined) return;
    const payload: RunnerSettledAnnouncement =
      run.kind === "ran"
        ? { outcome: "settled", source: "sandbox", kind: "ran", exitCode: run.exitCode }
        : {
            outcome: "lost",
            source: "sandbox",
            cause:
              run.kind === "reply-lost"
                ? (run.cause ?? "the paid exec reply was lost")
                : run.kind === "deadline-spent"
                  ? "the exec deadline was spent before the drain settled"
                  : `the drain ended ${run.kind}`,
          };
    try {
      const instance = await workflow.get(attemptId);
      await instance.sendEvent({ type: RUNNER_SETTLED_EVENT, payload });
    } catch (err) {
      writeWorkerLog("warn", {
        attempt_id: attemptId,
        event: "runner_settled_announce_failed",
        cause: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async takeRun(marker: string, attemptId: string): Promise<RunTaken> {
    const drained = this.drained;
    if (drained === null || drained.marker !== marker || drained.attemptId !== attemptId) {
      return { kind: "absent" };
    }
    this.drained = null;
    return drained.run;
  }

  /**
   * Write the runner-input document through the SDK's streaming `writeFile`.
   * Same fence as `runMarked`: the slot must be running and carry this
   * attempt's marker BEFORE a byte is written, so a replacement container can
   * never receive the document. A pre-start fault proves nothing ran; a fault
   * after the opening frame leaves a partial file, which the caller treats as a
   * failed preparation (nothing is charged and the runner never starts).
   */
  async writeFile(
    marker: string,
    path: string,
    content: Uint8Array,
    opts: { deadlineEpochMs: number },
  ): Promise<WriteFileOutcome> {
    if (content.byteLength > MAX_RUNNER_INPUT_FILE_BYTES) {
      throw new Error(
        `the runner input file is ${content.byteLength} bytes, above the ${MAX_RUNNER_INPUT_FILE_BYTES}-byte bound`,
      );
    }
    return this.exclusive(async () => {
      if (this.revoked) return { kind: "retired" };
      const container = this.container;
      if (!container.running) return { kind: "not-running" };
      const deadlineEpochMs = opts.deadlineEpochMs;
      if (deadlineEpochMs - Date.now() <= 0) {
        return { kind: "deadline-spent", remainingMs: deadlineEpochMs - Date.now() };
      }
      const proof = await this.readMarker(container, deadlineEpochMs);
      if (proof.kind === "unreadable") return { kind: "marker-unreadable" };
      if (proof.kind !== "bytes" || proof.text !== marker) return { kind: "marker-mismatch" };
      const remainingMs = deadlineEpochMs - Date.now();
      if (remainingMs <= 0) return { kind: "deadline-spent", remainingMs };
      const openedAtMs = Date.now();
      try {
        const written = await boundedAwait(
          new Files(container).writeFile(path, content, { signal: AbortSignal.timeout(remainingMs) }),
          deadlineEpochMs,
        );
        if (written === AWAIT_EXPIRED) return { kind: "deadline-spent", remainingMs: 0 };
        return { kind: "written" };
      } catch {
        if (deadlineEpochMs - Date.now() <= 0) return { kind: "deadline-spent", remainingMs: 0 };
        return { kind: "failed", cause: writeFailureCause(openedAtMs) };
      }
    });
  }

  /**
   * Read-only observation of this attempt's paid process (ADR
   * sandbox-observation). Probe-only, like `runMarked`: it never starts a
   * container and never touches the runner. The caller's absolute deadline is
   * the ONE budget — the marker proof, the probe and the tail reads all share
   * it, and none of them gets a bound of its own.
   *
   * `unavailable` is the answer whenever the evidence cannot speak: no
   * container, no matching marker, no directory, an unreadable boot identity
   * or a boot that is not the one the evidence was recorded on (a reused PID
   * never inherits an old attempt).
   *
   * The probe is PROBE-ONLY: it keeps the caller's full remaining window
   * instead of the paid process's kill reserve, so a child that is still
   * running four seconds before the deadline is still observed (and its exit
   * still collected) rather than declared unknown five seconds early.
   */
  async observeProcess(
    marker: string,
    attemptId: string,
    opts: { deadlineEpochMs: number; redact?: readonly string[] },
  ): Promise<SandboxObservation> {
    return this.exclusive(async () => {
      if (this.revoked) return UNAVAILABLE_OBSERVATION;
      let container: Container;
      try {
        container = this.container;
      } catch {
        return UNAVAILABLE_OBSERVATION;
      }
      if (!container.running) return UNAVAILABLE_OBSERVATION;
      const deadlineEpochMs = opts.deadlineEpochMs;
      if (!(deadlineEpochMs > Date.now())) return UNAVAILABLE_OBSERVATION;
      const proof = await this.readMarker(container, deadlineEpochMs);
      if (proof.kind !== "bytes" || proof.text !== marker) return UNAVAILABLE_OBSERVATION;
      if (!(deadlineEpochMs > Date.now())) return UNAVAILABLE_OBSERVATION;
      // Redaction must see a WHOLE secret, so the probe reads the 4 KiB tail
      // plus an overlap of the longest caller-supplied value (raw or escaped),
      // clamped to the per-env-value bound a credential actually travels in,
      // plus one redaction marker. Worst case the probe reads ~12 KiB; the
      // returned tail is still cut to 4 KiB after redaction.
      const exactValues = exactSecretForms(opts.redact ?? []);
      const overlap =
        Math.min(
          exactValues.reduce((longest, value) => Math.max(longest, value.length), 0),
          MAX_EXEC_ENV_VALUE_BYTES,
        ) + REDACTED.length;
      let probed: ProbedProcess | null = null;
      try {
        const read = await boundedAwait(
          this.execCommand(
            container,
            processProbeCommand(processEvidenceDir(attemptId), PROCESS_TAIL_MAX_BYTES + overlap),
            { deadlineEpochMs, probeOnly: true },
          ),
          deadlineEpochMs,
        );
        if (read !== AWAIT_EXPIRED && !("kind" in read) && read.exitCode === 0) probed = parseProbe(read.stdout);
      } catch {
        return UNAVAILABLE_OBSERVATION;
      }
      if (probed === null) return UNAVAILABLE_OBSERVATION;
      const state: SandboxProcessState =
        probed.exitCode !== null ? "exited" : probed.state === "running" ? "running" : "lost";
      // Exact secrets FIRST (the caller's own credential values carry no
      // recognisable shape), then the canonical shape pass, then the bound.
      const redactTail = (text: string): string =>
        tailByBytes(redactSecrets(redactExactSecrets(text, exactValues)), PROCESS_TAIL_MAX_BYTES);
      return {
        state,
        pid: probed.pid,
        bootId: probed.bootId,
        startedAt: probed.startedAt,
        exitCode: probed.exitCode,
        lastOutputAtMs: probed.lastOutputAtMs,
        launchNonce: probed.launchNonce,
        stdoutTail: probed.stdout === null ? null : redactTail(probed.stdout),
        stderrTail: probed.stderr === null ? null : redactTail(probed.stderr),
        complete: state === "exited",
      };
    });
  }

  async preempt(
    marker: string,
    attemptId: string,
    opts: { graceMs: number },
  ): Promise<PreemptOutcome> {
    const graceMs = Number.isFinite(opts.graceMs) ? Math.max(0, opts.graceMs) : 0;

    // Refusals and the marker proof run through the same gate as every other
    // container operation, so the proof still precedes the signal.
    const refusal = await this.exclusive(async (): Promise<PreemptOutcome | null> => {
      if (this.revoked) return { kind: "retired" };
      let container: Container;
      try {
        container = this.container;
      } catch {
        return { kind: "unavailable" };
      }
      if (!container.running) return { kind: "not-running" };
      const proof = await this.readMarker(container, Date.now() + DEFAULT_EXEC_TIMEOUT_MS);
      if (proof.kind !== "bytes" || proof.text !== marker) return { kind: "marker-mismatch" };
      return null;
    });
    if (refusal !== null) return refusal;
    const graceUntil = Date.now() + graceMs;

    let container: Container;
    try {
      container = this.container;
    } catch {
      return { kind: "unavailable" };
    }

    let mode: "exec-kill" | "pgid-kill" | "forced-kill";
    let exitCode: number | null = null;
    let launchNonce: string | null = null;

    const active = this.active;
    if (active !== null && active.attemptId === attemptId && active.marker === marker) {
      mode = "exec-kill";
      launchNonce = active.launchNonce;
      try {
        active.process.kill(15);
      } catch {
        // An already-dead handle still answers through its exit code below.
      }
      const exited = await boundedAwait(active.process.exitCode, graceUntil);
      if (exited === AWAIT_EXPIRED) {
        try {
          active.process.kill(9);
        } catch {
          // The exit code promise never settled; null is the honest answer.
        }
        mode = "forced-kill";
      } else {
        exitCode = exited;
      }
    } else {
      mode = "pgid-kill";
      const term = await this.exclusive(async () => {
        try {
          return await this.execCommand(container, preemptSignalCommand(attemptId, "TERM"), {
            deadlineEpochMs: Date.now() + graceMs,
            probeOnly: true,
          });
        } catch {
          return null;
        }
      });
      if (term === null || "kind" in term || term.exitCode !== 0) return { kind: "unavailable" };
      const status = parseSignalStatus(term.stdout);
      if (status === null) return { kind: "unavailable" };
      if (status === "gone") {
        // The pid was already dead: one probe reads the recorded exit, if any.
        const observed = await this.observeProcess(marker, attemptId, {
          deadlineEpochMs: Date.now() + DEFAULT_EXEC_TIMEOUT_MS,
        });
        exitCode = observed.state === "exited" ? observed.exitCode : null;
        launchNonce = observed.launchNonce;
      } else {
        for (;;) {
          const observed = await this.observeProcess(marker, attemptId, {
            deadlineEpochMs: graceUntil,
          });
          launchNonce = observed.launchNonce ?? launchNonce;
          if (observed.state === "exited") {
            exitCode = observed.exitCode;
            break;
          }
          if (observed.state === "lost") break;
          const remaining = graceUntil - Date.now();
          if (remaining <= 0) {
            // The grace passed while the pid was still alive: force it.
            mode = "forced-kill";
            await this.exclusive(async () => {
              try {
                await this.execCommand(container, preemptSignalCommand(attemptId, "KILL"), {
                  deadlineEpochMs: Date.now() + DEFAULT_EXEC_TIMEOUT_MS,
                  probeOnly: true,
                });
              } catch {
                // The force signal is best effort; teardown below still runs.
              }
            });
            break;
          }
          const { promise: wait, resolve: wake } = Promise.withResolvers<void>();
          setTimeout(wake, Math.min(250, remaining));
          await wait;
        }
      }
    }

    const tokenUsage = await this.exclusive(async (): Promise<string | null> => {
      let current: Container;
      try {
        current = this.container;
      } catch {
        await this.fence();
        return null;
      }
      let usage: string | null = null;
      if (current.running) {
        try {
          const read = await this.execCommand(current, readTokenUsageCommand(), {
            deadlineEpochMs: Date.now() + DEFAULT_EXEC_TIMEOUT_MS,
            probeOnly: true,
          });
          if (!("kind" in read) && read.exitCode === 0) usage = parseTokenUsageRead(read.stdout);
        } catch {
          usage = null;
        }
        await current.destroy();
      }
      await this.fence();
      if (this.active !== null && this.active.attemptId === attemptId && this.active.marker === marker) {
        this.active = null;
      }
      if (this.drained !== null && this.drained.attemptId === attemptId && this.drained.marker === marker) {
        this.drained = null;
      }
      return usage;
    });

    return { kind: "preempted", mode, exitCode, launchNonce, tokenUsage };
  }

  async destroyMarked(marker: string, retention: RetentionProof): Promise<DestroyOutcome> {
    if (!isRetentionProof(retention)) return "unknown";
    return this.exclusive(async () => {
      if (this.revoked === true) return "stopped";
      const container = this.container;
      if (!container.running) {
        await this.fence();
        return "stopped";
      }
      const deadlineEpochMs = Date.now() + DEFAULT_EXEC_TIMEOUT_MS;
      const proof = await this.readMarker(container, deadlineEpochMs);
      if (proof.kind !== "bytes" || proof.text !== marker) return "unknown";
      await container.destroy();
      await this.fence();
      return "destroyed";
    });
  }

  /**
   * Persist the fence FIRST, then raise the in-memory flag: a failed put must
   * leave both sides agreeing the slot is open (a later entry retries), never
   * the memory claiming a fence the storage does not hold.
   */
  private async fence(): Promise<void> {
    if (this.revoked) return;
    await this.ctx.storage.put(REVOKED_KEY, true);
    this.revoked = true;
  }

  private async readMarker(
    container: Container,
    deadlineEpochMs: number,
  ): Promise<{ kind: "bytes"; text: string } | { kind: "absent" } | { kind: "unreadable" }> {
    try {
      const read = await boundedAwait(
        this.execCommand(container, MARKER_READ_COMMAND, { deadlineEpochMs, probeOnly: true }),
        deadlineEpochMs,
      );
      if (read === AWAIT_EXPIRED || "kind" in read) return { kind: "unreadable" };
      if (read.exitCode === 3) return { kind: "absent" };
      return read.exitCode === 0 ? { kind: "bytes", text: read.stdout } : { kind: "unreadable" };
    } catch {
      return { kind: "unreadable" };
    }
  }

  private async writeMarker(
    container: Container,
    opts: { env: Record<string, string> },
    deadlineEpochMs: number,
  ): Promise<boolean> {
    try {
      const written = await boundedAwait(
        this.execCommand(container, MARKER_WRITE_COMMAND, { env: opts.env, deadlineEpochMs }),
        deadlineEpochMs,
      );
      return written !== AWAIT_EXPIRED && !("kind" in written) && written.exitCode === 0;
    } catch {
      return false;
    }
  }

  private assertBounds(command: ShellCommand, opts: CommandOpts | undefined): Uint8Array | undefined {
    const commandBytes = utf8Encoder.encode(command).byteLength;
    if (commandBytes > MAX_EXEC_COMMAND_BYTES) {
      throw new Error(`exec command is ${commandBytes} bytes, above the ${MAX_EXEC_COMMAND_BYTES}-byte bound`);
    }
    for (const [name, value] of Object.entries(opts?.env ?? {})) {
      const valueBytes = utf8Encoder.encode(value).byteLength;
      if (valueBytes > MAX_EXEC_ENV_VALUE_BYTES) {
        throw new Error(`exec env ${name} is ${valueBytes} bytes, above the ${MAX_EXEC_ENV_VALUE_BYTES}-byte bound`);
      }
    }
    const stdinPayload = opts?.stdin === undefined ? undefined : utf8Encoder.encode(opts.stdin);
    if (stdinPayload !== undefined && stdinPayload.byteLength > MAX_EXEC_STDIN_BYTES) {
      throw new Error(
        `the exec stdin payload is ${stdinPayload.byteLength} bytes, above the ${MAX_EXEC_STDIN_BYTES}-byte bound`,
      );
    }
    return stdinPayload;
  }

  private async openExec(
    container: Container,
    command: ShellCommand,
    opts: CommandOpts | undefined,
    prepared?: { stdin: Uint8Array | undefined },
    observe?: ExecObserve,
  ): Promise<OpenedExec | ExecDeadlineSpent | ExecReplyLost> {
    const stdinPayload = prepared === undefined ? this.assertBounds(command, opts) : prepared.stdin;
    const deadlineMs = opts?.deadlineEpochMs;
    const probeOnly = opts?.probeOnly === true;
    // A probe keeps the whole remaining window (any positive remainder, the
    // final second included); the paid exec keeps its kill reserve so
    // `timeout --kill-after` can still reap the child.
    const reserveMs = probeOnly ? 0 : KILL_GRACE_MS;
    if (deadlineMs !== undefined && deadlineMs - Date.now() <= reserveMs) {
      return {
        kind: "deadline-spent",
        remainingMs: deadlineMs - Date.now(),
        ...(observe === undefined ? {} : { evidence: null }),
      };
    }
    const evidenceDir = observe === undefined ? null : processEvidenceDir(observe.attemptId);
    const argv =
      deadlineMs === undefined
        ? [
            "timeout",
            `--kill-after=${KILL_GRACE_MS / 1000}`,
            String(normalizedTimeoutMs(opts?.timeout) / 1000),
            "/bin/sh",
            "-lc",
            command,
          ]
        : probeOnly
          ? ["/bin/sh", "-c", EXEC_PROBE_DEADLINE_WRAPPER, "mstar-probe", String(deadlineMs), command]
          : evidenceDir === null
            ? [
                "/bin/sh",
                "-c",
                EXEC_DEADLINE_WRAPPER,
                "mstar-deadline",
                String(Math.floor(deadlineMs / 1000)),
                String(KILL_GRACE_MS),
                command,
              ]
            : [
                "/bin/sh",
                "-c",
                EXEC_DEADLINE_EVIDENCE_WRAPPER,
                "mstar-deadline",
                String(Math.floor(deadlineMs / 1000)),
                String(KILL_GRACE_MS),
                evidenceDir,
                PROCESS_EVIDENCE_WRAPPER,
                String(PROCESS_LOG_MAX_BYTES),
                String(PROCESS_RESULT_MAX_BYTES),
                observe?.launchNonce ?? "",
                command,
              ];
    // `container.exec` itself can stall (readiness, supervisor). With an
    // absolute deadline the call is bounded host-side too, so a wedged platform
    // RPC cannot hold the DO's exclusive gate past the attempt's own instant.
    const execOptions = {
      cwd: opts?.cwd,
      env: opts?.env,
      ...(stdinPayload === undefined ? {} : { stdin: "pipe" as const }),
      ...(observe === undefined ? {} : { stdout: "pipe" as const, stderr: "pipe" as const }),
    };
    const openedAtMs = Date.now();
    const describeError = (err: unknown): string => execCause(err, openedAtMs, execSensitiveValues(command, opts));
    let opened: ExecProcess | typeof AWAIT_EXPIRED;
    try {
      opened =
        deadlineMs === undefined
          ? await container.exec(argv, execOptions)
          : await boundedAwait(container.exec(argv, execOptions), deadlineMs);
    } catch (err) {
      if (observe !== undefined) emitExecLost(observe, describeError(err));
      throw err;
    }
    if (opened === AWAIT_EXPIRED) {
      const cause = constantCause("the host timer expired before the exec dispatch answered", openedAtMs);
      if (observe !== undefined) emitExecLost(observe, cause);
      return { kind: "reply-lost", cause, ...(observe === undefined ? {} : { evidence: null }) };
    }
    return { process: opened, openedAtMs, deadlineMs, probeOnly, stdinPayload, describeError };
  }

  private async drainExec(
    opened: OpenedExec,
  ): Promise<{ stdout: string; stderr: string; exitCode: number } | ExecDeadlineSpent | ExecReplyLost> {
    const { process, openedAtMs, deadlineMs, probeOnly, stdinPayload } = opened;
    const drained = process.output();
    let stdinFailure: Error | undefined;
    if (stdinPayload !== undefined) {
      try {
        await writeExecStdin(process.stdin, stdinPayload);
      } catch {
        stdinFailure = new Error("exec stdin closed before the payload was delivered");
      }
    }
    const output =
      deadlineMs === undefined
        ? await drained
        : await boundedAwait(drained, deadlineMs + (probeOnly ? PROBE_KILL_GRACE_MS : KILL_GRACE_MS));
    if (output === AWAIT_EXPIRED) {
      return {
        kind: "reply-lost",
        cause: constantCause("the host timer expired while the exec output was being drained", openedAtMs),
      };
    }
    if (stdinFailure !== undefined && output.exitCode === 0) {
      throw stdinFailure;
    }
    // 125 alone proves nothing: `timeout` exits 125 when it cannot run the
    // command, and the command may `exit 125` itself. Only the wrapper's own
    // sentinel marks the refusal that ran BEFORE `exec`, so the command
    // provably never started. 124 stays a real timeout kill (the platform's
    // `timeout`), which is why the two codes differ.
    const stderrText = utf8.decode(output.stderr);
    if (output.exitCode === 125 && stderrText.includes(EXEC_DEADLINE_REFUSED_SENTINEL)) {
      return { kind: "deadline-spent", remainingMs: 0 };
    }
    const stdinNote = stdinFailure === undefined ? "" : `exec stdin: ${stdinFailure.message}`;
    return {
      stdout: utf8.decode(output.stdout),
      stderr:
        stdinNote === ""
          ? stderrText
          : stderrText.trimEnd() === ""
            ? stdinNote
            : `${stderrText.trimEnd()}\n${stdinNote}`,
      exitCode: output.exitCode,
    };
  }

  private async execCommand(
    container: Container,
    command: ShellCommand,
    opts: CommandOpts | undefined,
    prepared?: { stdin: Uint8Array | undefined },
    observe?: ExecObserve,
  ): Promise<{ stdout: string; stderr: string; exitCode: number } | ExecDeadlineSpent | ExecReplyLost> {
    const opened = await this.openExec(container, command, opts, prepared, observe);
    if ("kind" in opened) return opened;
    if (observe !== undefined) {
      try {
        return await this.execStreaming(
          opened.process,
          opened.openedAtMs,
          opened.deadlineMs,
          opened.stdinPayload,
          observe,
          opened.describeError,
        );
      } catch (err) {
        // A stream failure thrown out of the drain still carries what the
        // evidence assembly attached before rethrowing, so the caller
        // classifies the same reply lost AND records the bytes seen up to it.
        const failed = err as Error & { evidence?: ExecStreamEvidence | null };
        return {
          kind: "reply-lost",
          cause: opened.describeError(err),
          evidence: failed.evidence ?? null,
        };
      }
    }
    return this.drainExec(opened);
  }

  /**
   * The PAID exec's drain: both pipes are consumed WHILE the child runs, so
   * each redacted stderr line reaches the Worker log before the reply settles.
   * A failure keeps the row's classification unchanged — `reply-lost` with the
   * same bounded cause contract, no `process.kill()`: a lost reply never proves
   * the child stopped. The whole operation (streams, stdin delivery, exitCode,
   * cleanup) stays inside the caller's deadline.
   */
  private async execStreaming(
    process: ExecProcess,
    openedAtMs: number,
    deadlineMs: number | undefined,
    stdinPayload: Uint8Array | undefined,
    observe: ExecObserve,
    describeError: (err: unknown) => string,
  ): Promise<{ stdout: string; stderr: string; exitCode: number } | ExecDeadlineSpent | ExecReplyLost> {
    const log = (fields: Record<string, unknown>): void => {
      writeWorkerLog("info", { attempt_id: observe.attemptId, ...fields });
    };
    /** One retained piece of a stream: redacted text plus the original bytes it covers. */
    type TailSegment = { text: string; rawBytes: number; clean: boolean };
    const retained: TailSegment[] = [];
    let retainedStart = 0;
    let retainedBytes = 0;
    let stderrSeen = 0;
    let capped = false;
    let oversizedReported = false;
    let progressSeen = 0;
    let progressCapped = false;
    let heartbeatSeen = 0;
    let heartbeatCapped = false;
    let refused = false;
    let stderrPending = "";
    let pendingOversized = false;
    let incompletePendingReported = false;
    // Both the raw and the JSON-escaped form of every exact secret: a prefixed
    // or writer-truncated diagnostic may carry either, and we cannot know which
    // parse boundary it crossed.
    const exactValues = exactSecretForms(observe.redact);

    // The paid exec's evidence is maintained as bytes arrive (never awaited
    // inside the readers): byte counts, the redacted stdout tail, milestones,
    // forwarding/redaction notices and the deciding runner facts.
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutPending = "";
    const stdoutSegments: TailSegment[] = [];
    let stdoutTailStart = 0;
    let stdoutTailBytes = 0;
    const milestones: ExecStreamEvidence["milestones"] = [];
    const notices: ExecStreamEvidence["notices"] = [];
    let noticesDropped = 0;
    const facts: ExecStreamEvidence["facts"] = [];
    let factsDropped = 0;

    const redactLine = (line: string): string | null => {
      if (looksStructured(line)) return redactCompleteJsonLine(line, exactValues);
      if (hasJsonEscapes(line)) return null;
      return redactSecrets(redactExactSecrets(line, exactValues));
    };
    const pushNotice = (notice: string, detail: string): void => {
      if (notices.length < NOTICE_MAX_ENTRIES) {
        notices.push({ notice, detail });
        return;
      }
      const last = notices[NOTICE_MAX_ENTRIES - 1]!;
      if (last.notice === "truncated") {
        noticesDropped += 1;
        last.detail = `${noticesDropped} dropped`;
        return;
      }
      // The evicted retained entry AND the rejected one are both unrepresented.
      noticesDropped += 2;
      notices[NOTICE_MAX_ENTRIES - 1] = { notice: "truncated", detail: `${noticesDropped} dropped` };
    };
    const pushFact = (fact: string, line: string): void => {
      if (facts.length < FACT_MAX_ENTRIES) {
        facts.push({ fact, line });
        return;
      }
      const last = facts[FACT_MAX_ENTRIES - 1]!;
      if (last.fact === "truncated") {
        factsDropped += 1;
        last.line = `${factsDropped} dropped`;
        return;
      }
      factsDropped += 2;
      facts[FACT_MAX_ENTRIES - 1] = { fact: "truncated", line: `${factsDropped} dropped` };
    };

    /**
     * The last `limit` bytes of the joined segments, with the ORIGINAL bytes
     * those stored bytes represent. A segment whose redaction changed its text
     * (`clean: false`) cannot be mapped back byte-for-byte, so a partial cut of
     * one credits nothing; a clean segment credits exactly what survived.
     */
    const tailBySegments = (
      segments: ReadonlyArray<TailSegment>,
      limit: number,
      total: number,
    ): { text: string | null; rawBytes: number } => {
      const parts: string[] = [];
      let remaining = limit;
      let raw = 0;
      for (let index = segments.length - 1; index >= 0 && remaining > 0; index -= 1) {
        const segment = segments[index]!;
        const bytes = utf8Encoder.encode(segment.text).byteLength;
        if (bytes <= remaining) {
          parts.unshift(segment.text);
          // A fully retained segment represents its whole original content,
          // whatever redaction did to the text.
          raw += segment.rawBytes;
          remaining -= bytes;
          continue;
        }
        parts.unshift(tailByBytes(segment.text, remaining));
        raw += segment.clean ? Math.min(segment.rawBytes, remaining) : 0;
        remaining = 0;
      }
      const text = parts.join("");
      return text === "" ? { text: null, rawBytes: 0 } : { text, rawBytes: Math.min(raw, total) };
    };
    /**
     * Keep the retained segments within `limit` by trimming the OLDEST
     * segment's head. A clean segment maps byte-for-byte, so its original-byte
     * credit shrinks by exactly the removed text; a redaction-changed segment
     * cannot be mapped and is dropped whole.
     */
    const enforceRetainedBound = (
      segments: TailSegment[],
      start: number,
      total: number,
      limit: number,
    ): { start: number; total: number } => {
      while (total > limit && start < segments.length) {
        const first = segments[start]!;
        const bytes = utf8Encoder.encode(first.text).byteLength;
        const excess = total - limit;
        if (bytes <= excess || !first.clean) {
          total -= bytes;
          segments[start] = { text: "", rawBytes: 0, clean: true };
          start += 1;
          continue;
        }
        const text = tailByBytes(first.text, bytes - excess);
        const removed = bytes - utf8Encoder.encode(text).byteLength;
        segments[start] = { text, rawBytes: Math.max(0, first.rawBytes - removed), clean: true };
        total -= removed;
      }
      return { start, total };
    };
    const retain = (text: string, rawBytes: number, clean: boolean): void => {
      const bounded = tailByBytes(text, STDERR_RETAIN_MAX_BYTES);
      const cut = bounded !== text;
      retained.push({
        text: bounded,
        // A redaction-changed segment that had to be cut cannot be mapped to an
        // original suffix at all: credit nothing. A clean one keeps its suffix.
        rawBytes: cut ? (clean ? Math.min(rawBytes, utf8Encoder.encode(bounded).byteLength) : 0) : rawBytes,
        clean: clean && !cut,
      });
      retainedBytes += utf8Encoder.encode(bounded).byteLength;
      const boundedState = enforceRetainedBound(retained, retainedStart, retainedBytes, STDERR_RETAIN_MAX_BYTES);
      retainedStart = boundedState.start;
      retainedBytes = boundedState.total;
      if (retainedStart > 512) {
        retained.splice(0, retainedStart);
        retainedStart = 0;
      }
    };
    const retainStdout = (text: string, rawBytes: number, clean: boolean): void => {
      const bounded = tailByBytes(text, STDOUT_TAIL_BYTES);
      const cut = bounded !== text;
      stdoutSegments.push({
        text: bounded,
        rawBytes: cut ? (clean ? Math.min(rawBytes, utf8Encoder.encode(bounded).byteLength) : 0) : rawBytes,
        clean: clean && !cut,
      });
      stdoutTailBytes += utf8Encoder.encode(bounded).byteLength;
      const boundedState = enforceRetainedBound(stdoutSegments, stdoutTailStart, stdoutTailBytes, STDOUT_TAIL_BYTES);
      stdoutTailStart = boundedState.start;
      stdoutTailBytes = boundedState.total;
      if (stdoutTailStart > 512) {
        stdoutSegments.splice(0, stdoutTailStart);
        stdoutTailStart = 0;
      }
    };
    const consumeStdout = (text: string): void => {
      stdoutPending += text;
      let index = stdoutPending.indexOf("\n");
      while (index >= 0) {
        const line = stdoutPending.slice(0, index);
        stdoutPending = stdoutPending.slice(index + 1);
        const safe = redactLine(line);
        if (safe !== null) retainStdout(`${safe}\n`, utf8Encoder.encode(line).byteLength + 1, safe === line);
        index = stdoutPending.indexOf("\n");
      }
    };
    const stdoutTail = (): { text: string | null; rawBytes: number } => {
      const segments = stdoutSegments.slice(stdoutTailStart);
      if (stdoutPending !== "") {
        const safe = redactLine(stdoutPending);
        // An unterminated fragment keeps its exact bytes: no newline is invented.
        if (safe !== null) {
          segments.push({
            text: safe,
            rawBytes: utf8Encoder.encode(stdoutPending).byteLength,
            clean: safe === stdoutPending,
          });
        }
      }
      return tailBySegments(segments, STDOUT_TAIL_BYTES, stdoutBytes);
    };
    const pendingEvidence = (): string => {
      if (stderrPending === "") return "";
      if (pendingOversized) {
        // The head was trimmed before redaction could prove the remainder safe.
        if (!oversizedReported) {
          oversizedReported = true;
          log({ event: "runner_stderr_oversized", max_bytes: STDERR_PENDING_MAX_BYTES });
          pushNotice("stderr_oversized", `max_bytes=${STDERR_PENDING_MAX_BYTES}`);
        }
        return PENDING_TRUNCATED_MARKER;
      }
      if (looksStructured(stderrPending) || hasJsonEscapes(stderrPending)) {
        const safe = looksStructured(stderrPending)
          ? redactCompleteJsonLine(stderrPending, exactValues)
          : null;
        if (safe !== null) return safe;
        if (!incompletePendingReported) {
          incompletePendingReported = true;
          const bytes = utf8Encoder.encode(stderrPending).byteLength;
          log({ event: "runner_stderr_incomplete", bytes });
          pushNotice("stderr_incomplete", `bytes=${bytes}`);
        }
        return "";
      }
      return redactSecrets(redactExactSecrets(stderrPending, exactValues));
    };
    /** Original bytes the pending fragment contributes to the persisted tail. */
    const pendingRawBytes = (): number => {
      if (stderrPending === "" || pendingOversized) return 0;
      if (looksStructured(stderrPending)) {
        return redactCompleteJsonLine(stderrPending, exactValues) === null
          ? 0
          : utf8Encoder.encode(stderrPending).byteLength;
      }
      if (hasJsonEscapes(stderrPending)) return 0;
      return utf8Encoder.encode(stderrPending).byteLength;
    };
    const stderrTail = (): { text: string | null; rawBytes: number } => {
      const segments = retained.slice(retainedStart);
      if (stderrPending !== "") {
        const pending = pendingEvidence();
        if (pending !== "") {
          segments.push({
            text: pending,
            rawBytes: pendingRawBytes(),
            clean: pending === stderrPending,
          });
        }
      }
      return tailBySegments(segments, STDERR_RETAIN_MAX_BYTES, stderrBytes);
    };
    const recentStderr = (): string =>
      (retained
        .slice(retainedStart)
        .map((segment) => segment.text)
        .join("") + pendingEvidence()).slice(-EXEC_LOST_EVIDENCE_MAX_CHARS);
    const buildEvidence = async (
      exitCode: number | null,
      rawStdout?: string,
    ): Promise<ExecStreamEvidence | null> => {
      try {
        const stdout = stdoutTail();
        const stderr = stderrTail();
        return {
          stdout_bytes: stdoutBytes,
          stderr_bytes: stderrBytes,
          stdout_kept_bytes: stdout.rawBytes,
          stderr_kept_bytes: stderr.rawBytes,
          stdout_tail: stdout.text,
          stderr_tail: stderr.text,
          milestones,
          notices,
          facts,
          result:
            exitCode === null
              ? null
              : await summarizeResult(rawStdout ?? mergeStdout(), exitCode, exactValues),
        };
      } catch {
        // Evidence assembly is a diagnostic: a failure is `null`, never a
        // changed outcome.
        return null;
      }
    };
    const lost = async (cause: string): Promise<ExecReplyLost> => {
      log({ event: "runner_exec_lost", cause, recent_stderr: recentStderr() });
      return {
        kind: "reply-lost",
        cause: constantCause(cause, openedAtMs),
        evidence: await buildEvidence(null),
      };
    };

    const forwardNotice = (fields: Record<string, unknown>): void => {
      if (capped) return;
      stderrSeen += 1;
      if (stderrSeen > STDERR_LOG_MAX_LINES) {
        capped = true;
        log({ event: "runner_stderr_capped", max_lines: STDERR_LOG_MAX_LINES });
        pushNotice("stderr_capped", `max_lines=${STDERR_LOG_MAX_LINES}`);
        return;
      }
      log(fields);
    };
    const forwardStderr = (safe: string): void => {
      forwardNotice({ event: "runner_stderr", line: safe.slice(0, STDERR_LOG_MAX_CHARS) });
    };
    const forwardProgress = (safe: string): void => {
      if (progressSeen >= PROGRESS_LOG_MAX_LINES) {
        if (!progressCapped) {
          progressCapped = true;
          log({ event: "runner_progress_capped", max_lines: PROGRESS_LOG_MAX_LINES });
          pushNotice("progress_capped", `max_lines=${PROGRESS_LOG_MAX_LINES}`);
        }
        return;
      }
      progressSeen += 1;
      log({ event: "runner_progress", line: safe.slice(0, STDERR_LOG_MAX_CHARS) });
    };
    const forwardHeartbeat = (safe: string): void => {
      if (heartbeatSeen >= HEARTBEAT_LOG_MAX_LINES) {
        if (!heartbeatCapped) {
          heartbeatCapped = true;
          log({ event: "runner_heartbeat_capped", max_lines: HEARTBEAT_LOG_MAX_LINES });
          pushNotice("heartbeat_capped", `max_lines=${HEARTBEAT_LOG_MAX_LINES}`);
        }
        return;
      }
      heartbeatSeen += 1;
      log({ event: "runner_heartbeat", line: safe.slice(0, STDERR_LOG_MAX_CHARS) });
    };

    const onStderrLine = (raw: string, oversized: boolean, terminated: boolean): void => {
      if (raw.includes(EXEC_DEADLINE_REFUSED_SENTINEL)) refused = true;
      if (oversized) {
        // The head was trimmed before any redaction could prove the remainder
        // safe, so the WHOLE content is dropped: only the marker is evidence.
        if (!oversizedReported) {
          oversizedReported = true;
          log({ event: "runner_stderr_oversized", max_bytes: STDERR_PENDING_MAX_BYTES });
          pushNotice("stderr_oversized", `max_bytes=${STDERR_PENDING_MAX_BYTES}`);
        }
        return;
      }
      if (looksStructured(raw) || hasJsonEscapes(raw)) {
        const safe = looksStructured(raw) ? redactCompleteJsonLine(raw, exactValues) : null;
        if (safe === null) {
          forwardNotice({ event: "runner_stderr_incomplete", bytes: utf8Encoder.encode(raw).byteLength });
          pushNotice("stderr_incomplete", `bytes=${utf8Encoder.encode(raw).byteLength}`);
          return;
        }
        // Only a line the stream actually terminated contributes a newline.
        retain(terminated ? `${safe}\n` : safe, utf8Encoder.encode(raw).byteLength + (terminated ? 1 : 0), safe === raw);
        recordStructuredFact(raw, safe);
        const progressEvent = runnerLineEvent(raw);
        if (progressEvent !== null) {
          if (milestones.length < MILESTONE_MAX_ENTRIES) {
            milestones.push({
              ts_ms: Date.now(),
              runner_event: progressEvent,
              line: safe.slice(0, STDERR_LOG_MAX_CHARS),
            });
          }
          if (progressEvent === "runner_heartbeat") {
            forwardHeartbeat(safe);
            return;
          }
          forwardProgress(safe);
          return;
        }
        forwardStderr(safe);
        return;
      }
      const safe = redactSecrets(redactExactSecrets(raw, exactValues));
      retain(terminated ? `${safe}\n` : safe, utf8Encoder.encode(raw).byteLength + (terminated ? 1 : 0), safe === raw);
      const plainFact = plainRunnerFact(safe);
      if (plainFact !== null) pushFact(plainFact.fact, plainFact.line);
      forwardStderr(safe);
    };
    const recordStructuredFact = (raw: string, safe: string): void => {
      let parsed: { event?: unknown; kind?: unknown };
      try {
        parsed = JSON.parse(raw) as { event?: unknown; kind?: unknown };
      } catch {
        return;
      }
      if (parsed.event === "runner_fatal") {
        const kind = parsed.kind === "unhandled_rejection" ? "unhandled_rejection" : "uncaught_exception";
        pushFact("fatal", `${kind}: ${safe}`.slice(0, STDERR_LOG_MAX_CHARS));
        return;
      }
      if (typeof parsed.event === "string" && Object.hasOwn(RUNNER_FACT_EVENTS, parsed.event)) {
        pushFact(parsed.event, safe.slice(0, STDERR_LOG_MAX_CHARS));
      }
    };

    // Split complete lines FIRST, then apply the logical-line byte ceiling
    // before ANY sanitizer runs: the same bytes get the same disposition no
    // matter how the stream chunked them. Only the unterminated tail is trimmed.
    const consume = (text: string): void => {
      stderrPending += text;
      let index = stderrPending.indexOf("\n");
      while (index >= 0) {
        const line = stderrPending.slice(0, index);
        stderrPending = stderrPending.slice(index + 1);
        const oversized = pendingOversized || utf8Encoder.encode(line).byteLength > STDERR_PENDING_MAX_BYTES;
        pendingOversized = false;
        onStderrLine(line, oversized, true);
        index = stderrPending.indexOf("\n");
      }
      if (utf8Encoder.encode(stderrPending).byteLength > STDERR_PENDING_MAX_BYTES) {
        stderrPending = tailByBytes(stderrPending, STDERR_PENDING_MAX_BYTES);
        pendingOversized = true;
      }
    };

    const stdoutChunks: Uint8Array[] = [];
    const mergeStdout = (): string => {
      const total = stdoutChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of stdoutChunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return utf8.decode(merged);
    };
    const stdoutReader = process.stdout?.getReader() ?? null;
    const stderrReader = process.stderr?.getReader() ?? null;
    const stdoutDone = (async (): Promise<void> => {
      if (stdoutReader === null) return;
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await stdoutReader.read();
        if (done) {
          consumeStdout(decoder.decode());
          return;
        }
        if (value !== undefined) {
          stdoutBytes += value.byteLength;
          stdoutChunks.push(value);
          consumeStdout(decoder.decode(value, { stream: true }));
        }
      }
    })();
    const stderrDone = (async (): Promise<void> => {
      if (stderrReader === null) return;
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await stderrReader.read();
        if (done) {
          consume(decoder.decode());
          break;
        }
        if (value !== undefined) stderrBytes += value.byteLength;
        consume(decoder.decode(value, { stream: true }));
      }
      if (stderrPending !== "") {
        const oversized = pendingOversized;
        const line = stderrPending;
        stderrPending = "";
        onStderrLine(line, oversized, false);
      }
    })();

    // Observe the drains BEFORE waiting on stdin: a stalled credential write
    // must not hide a stream failure, an exit code or the deadline.
    let stdinFailure: Error | undefined;
    let stdinWriter: WritableStreamDefaultWriter<Uint8Array> | undefined;
    let stdinReleased = false;
    const stdinDone = (async (): Promise<void> => {
      if (stdinPayload === undefined) return;
      try {
        stdinWriter = (process.stdin?.getWriter() ?? undefined) as
          | WritableStreamDefaultWriter<Uint8Array>
          | undefined;
        if (stdinWriter === undefined) throw new Error("the container exec opened no stdin stream");
        await stdinWriter.write(stdinPayload);
        await stdinWriter.close();
      } catch {
        stdinFailure = new Error("exec stdin closed before the payload was delivered");
      }
    })();
    const releaseStdin = async (abort: boolean, atMs: number = Date.now()): Promise<void> => {
      if (stdinReleased || stdinWriter === undefined) return;
      stdinReleased = true;
      if (abort) {
        // Start the abort BEFORE any deadline guard: a spent cleanup budget may
        // skip WAITING for it, never the abort that releases the pending write.
        const aborted = stdinWriter.abort().then(
          () => undefined,
          () => undefined,
        );
        if (atMs > Date.now()) {
          await boundedAwait(aborted, atMs);
        }
      }
      try {
        stdinWriter.releaseLock();
      } catch {}
    };
    const streams = Promise.all([stdoutDone, stderrDone, process.exitCode]);
    const operation = Promise.all([streams, stdinDone]);
    // The bounded wait may abandon `operation`; its later rejection must not
    // surface as an unhandled rejection after the reply is already classified.
    void operation.catch(() => {});

    const cancelReaders = async (atMs: number = Date.now()): Promise<void> => {
      const cancelled = Promise.allSettled([stdoutReader?.cancel(), stderrReader?.cancel()]);
      if (atMs > Date.now()) await boundedAwait(cancelled, atMs);
    };
    let exitCode: number;
    try {
      const joined =
        deadlineMs === undefined ? await operation : await boundedAwait(operation, deadlineMs + KILL_GRACE_MS);
      if (joined === AWAIT_EXPIRED) {
        // ONE absolute cleanup instant for every pipe: drain, abort, cancel
        // share it and can never add their own full bounds.
        const cleanupDeadline = Date.now() + CANCEL_BOUND_MS;
        await releaseStdin(true, cleanupDeadline);
        await cancelReaders(cleanupDeadline);
        return lost("the host timer expired while the exec output was being drained");
      }
      exitCode = joined[0][2];
    } catch (err) {
      // One absolute cleanup instant, fixed when the failure is observed: the
      // healthy-reader drain, the stdin abort/release and the reader
      // cancellation all draw from it, so cleanup never costs N × the bound.
      const cleanupDeadline = Date.now() + CANCEL_BOUND_MS;
      // An early exitCode/stdout failure must not discard stderr bytes already
      // queued: give the healthy reader one bounded drain opportunity first.
      await boundedAwait(stderrDone.catch(() => undefined), cleanupDeadline);
      await releaseStdin(true, cleanupDeadline);
      await cancelReaders(cleanupDeadline);
      log({ event: "runner_exec_lost", cause: describeError(err), recent_stderr: recentStderr() });
      // The throw keeps its classification; the evidence rides the error so
      // `execCommand` returns it beside the same reply-lost answer. A frozen
      // error object cannot carry it — that may not change the error thrown.
      try {
        (err as Error & { evidence?: ExecStreamEvidence | null }).evidence = await buildEvidence(null);
      } catch {}
      throw err;
    }
    await releaseStdin(false);
    if (stdinFailure !== undefined && exitCode === 0) {
      log({
        event: "runner_exec_lost",
        cause: "exec stdin closed before the payload was delivered",
        recent_stderr: recentStderr(),
      });
      const carrier = stdinFailure as Error & { evidence?: ExecStreamEvidence | null };
      try {
        carrier.evidence = await buildEvidence(null);
      } catch {}
      throw stdinFailure;
    }
    if (exitCode === 125 && refused) {
      return { kind: "deadline-spent", remainingMs: 0, evidence: await buildEvidence(exitCode) };
    }
    const stdout = mergeStdout();
    const stderrText = retained
      .slice(retainedStart)
      .map((segment) => segment.text)
      .join("");
    const stdinNote = stdinFailure === undefined ? "" : `exec stdin: ${stdinFailure.message}`;
    const combined =
      stdinNote === ""
        ? stderrText
        : stderrText.trimEnd() === ""
          ? stdinNote
          : `${stderrText.trimEnd()}\n${stdinNote}`;
    return {
      stdout,
      stderr: combined === "" ? "" : tailByBytes(combined, STDERR_RETAIN_MAX_BYTES),
      exitCode,
      evidence: await buildEvidence(exitCode, stdout),
    };
  }

  async destroy(): Promise<void> {
    return this.exclusive(() => this.container.destroy());
  }

  async revoke(): Promise<{ revoked: boolean; running: boolean }> {
    return this.exclusive(async () => {
      if (this.ctx.container?.running === true) return { revoked: false, running: true };
      await this.fence();
      return { revoked: true, running: false };
    });
  }
}

/**
 * Compatibility class for the RETAINED legacy `v1` migration
 * (`new_sqlite_classes: ["Sandbox"]` in wrangler.jsonc). Wrangler replays
 * every unapplied migration on a first deploy, and a fresh account / DR
 * rebuild / recreated smoke Worker has no prior script — so the class the
 * migration names must stay exported from the Worker entry or the upload
 * fails. It serves no requests and configures nothing: no container, no
 * `this.ctx` use, no traffic path (the durable_objects binding points at
 * `SandboxV1` only) — `SandboxV1` is the only live implementation.
 * This export is PERSISTENT: the `v1` tag must stay declared forever and every
 * fresh worker replays it, so removing the class re-arms the upload rejection.
 * ops deletes the orphaned `mstar-inspector-sandbox` container application and
 * a later `v3` tag adds `deleted_classes: ["Sandbox"]` to stop NEW namespaces
 * carrying it — but the export stays (docs/deploy.md § Cloudflare resources).
 */
export class Sandbox extends DurableObject {
}

/**
 * Get (or create) a sandbox instance by id. The id MUST be unique per
 * attempt: a destroyed sandbox's id must never be reused
 * (attach-after-destroy behavior is unknown = ASSUMPTION; uniqueness wins).
 * DO names are case-sensitive-rejected by the platform — lowercase here
 * (0.12's `normalizeId` is gone).
 */
export async function getSandbox(binding: SandboxBinding, id: string): Promise<ReviewSandbox> {
  const namespace = binding as { getByName(name: string): ReviewSandbox };
  return namespace.getByName(id.toLowerCase());
}
