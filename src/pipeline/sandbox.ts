
import { DurableObject } from "cloudflare:workers";
import type { Container, DurableObjectState, ExecProcess } from "@cloudflare/workers-types";
import { redactExactSecrets, redactSecrets } from "./redact";
import { ContainerNotRunningError, constantCause, execCause, execSensitiveValues } from "./sandbox-errors";
import { shellCommand, type ShellCommand } from "./shell-command";

/** The Worker binding shape (pinned; `PipelineEnv.SANDBOX`). */
export type SandboxBinding = unknown;

/** Default run bound (ms) when a caller passes no explicit timeout. */
export const DEFAULT_EXEC_TIMEOUT_MS = 600_000;

/**
 * Upper bound on a `runCommand` `stdin` payload. The pipe carries two payload
 * classes: the credential transport — at most MAX_KEYS_PER_PROVIDER keys of
 * MAX_PROVIDER_KEY_LENGTH per provider, over the BYOK allowlist plus
 * MAX_CUSTOM_PROVIDER_COUNT custom declarations (~1 MB worst case) — and the
 * runner-input document (the recheck input is capped at 512 KiB, ~683 KiB once
 * base64-encoded). This cap sits above both and fails closed BEFORE a process
 * starts, so a runaway payload can never reach the pipe.
 */
export const MAX_EXEC_STDIN_BYTES = 2 * 1024 * 1024;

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
};

type ExecDeadlineSpent = { kind: "deadline-spent"; remainingMs: number };
/**
 * The process was opened and its reply never arrived inside the host timer. The
 * command may have run (and may have written a result), so this is NEVER a
 * "nothing ran" verdict: only a refusal that precedes the exec proves that.
 *
 * `cause` is bounded evidence and NEVER a second discriminant: callers classify
 * on `kind` alone.
 */
type ExecReplyLost = { kind: "reply-lost"; cause?: string };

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
  | { kind: "misconfigured" }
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
  | { kind: "ran"; stdout: string; stderr: string; exitCode: number }
  | { kind: "reply-lost"; cause?: string }
  | { kind: "not-running" }
  | { kind: "marker-mismatch" }
  | { kind: "marker-unreadable" }
  | { kind: "retired" }
  | { kind: "deadline-spent"; remainingMs: number };

/**
 * The terminal state of a destruction attempt. `destroyed` and `stopped` both
 * mean the slot ends here and the fence is set; `unknown` means nothing was
 * proven, nothing was destroyed and the slot keeps whatever it holds.
 */
export type DestroyOutcome = "destroyed" | "stopped" | "unknown";

/**
 * A command was addressed to a slot that is not running. Declared in the
 * dependency-free `./sandbox-errors` leaf so a caller that only classifies
 * outcomes never links the container binding; re-exported here as part of the
 * sandbox boundary surface.
 */
export { ContainerNotRunningError } from "./sandbox-errors";

/**
 * Structured correlation and redaction for the ONE paid exec. Only
 * `runPaidCommand` supplies it: a non-paid command keeps the buffered path.
 */
export type ExecObserve = {
  /** The attempt whose rows a forwarded line correlates with. */
  attemptId: string;
  /** Exact secret values removed before any line reaches a log (SEC-01). */
  redact: readonly string[];
};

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
 * Redact one COMPLETE structured stderr line. JSON is decoded FIRST: an exact
 * credential containing a quote or backslash is escaped by the writer's
 * `JSON.stringify`, so matching the serialized text alone would miss it. Keys,
 * string values, and scalar TEXT are redacted (exact, then shape) and the
 * value re-serialized. Traversal is depth/work bounded and any failure returns
 * `null` (the caller drops that line and emits a marker), so a diagnostic can
 * never turn a completed exec into a lost reply. A key that collides after
 * redaction gets a deterministic `#n` suffix.
 */
const JSON_MAX_DEPTH = 32;
const JSON_MAX_NODES = 4_096;

function redactCompleteJsonLine(line: string, redact: readonly string[]): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const budget = { nodes: JSON_MAX_NODES };
  const redactValue = (value: unknown, depth: number): unknown => {
    if (budget.nodes <= 0 || depth > JSON_MAX_DEPTH) throw new Error("diagnostic exceeds sanitizer bounds");
    budget.nodes -= 1;
    if (typeof value === "string") return redactSecrets(redactExactSecrets(value, redact));
    if (typeof value === "number" || typeof value === "boolean" || value === null) {
      // A digit-only credential can be represented as a JSON number; redact the
      // emitted scalar text, not the (already type-changed) value.
      const text = value === null ? "null" : String(value);
      const safe = redactSecrets(redactExactSecrets(text, redact));
      return safe === text ? value : safe;
    }
    if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
    if (typeof value === "object") {
      // Own-key-only dictionary, so an own `__proto__` field survives as data.
      const out = Object.create(null) as Record<string, unknown>;
      let index = 0;
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        const base = redactSecrets(redactExactSecrets(key, redact));
        let safeKey = base;
        let suffix = index;
        while (Object.prototype.hasOwnProperty.call(out, safeKey)) {
          safeKey = `${base}#${suffix}`;
          suffix += 1;
        }
        out[safeKey] = redactValue(item, depth + 1);
        index += 1;
      }
      return out;
    }
    return value;
  };
  try {
    return JSON.stringify(redactValue(parsed, 0));
  } catch {
    return null;
  }
}

/** Terminal event for a paid exec whose dispatch never produced a process. */
function emitExecLost(observe: ExecObserve, cause: string): void {
  console.log(
    JSON.stringify({ attempt: observe.attemptId, event: "runner_exec_lost", cause, recent_stderr: "" }),
  );
}

/** Locked contract (compass contracts B). */
export type ReviewSandbox = {
  provision(marker: string, opts: { deadlineEpochMs: number }): Promise<ProvisionOutcome>;
  runCommand(
    command: ShellCommand,
    opts?: CommandOpts,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  runMarked(marker: string, command: ShellCommand, opts?: CommandOpts, observe?: ExecObserve): Promise<MarkedRun>;
  destroyMarked(marker: string, retention: RetentionProof): Promise<DestroyOutcome>;
  destroy(): Promise<void>;
  revoke?(): Promise<{ revoked: boolean; running: boolean }>;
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
  "grace_s=$((grace_ms / 1000))",
  "remaining=$((deadline_s - $(date +%s) - 1))",
  `if [ "$remaining" -le "$grace_s" ]; then echo ${EXEC_DEADLINE_REFUSED_SENTINEL} >&2; exit 125; fi`,
  "remaining=$((deadline_s - $(date +%s) - 1))",
  `if [ "$remaining" -le "$grace_s" ]; then echo ${EXEC_DEADLINE_REFUSED_SENTINEL} >&2; exit 125; fi`,
  'exec timeout --kill-after=$grace_s "$((remaining - grace_s))" /bin/sh -lc "$1"',
].join("; ");

function normalizedTimeoutMs(requested: number | undefined): number {
  const ms = requested ?? DEFAULT_EXEC_TIMEOUT_MS;
  return Number.isFinite(ms) ? Math.max(1, ms) : DEFAULT_EXEC_TIMEOUT_MS;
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
const CONTAINER_INSTANCE = "basic" as const;
const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;

const utf8 = new TextDecoder();
const utf8Encoder = new TextEncoder();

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

  async provision(marker: string, opts: { deadlineEpochMs: number }): Promise<ProvisionOutcome> {
    const markerOpts = { env: { MSTAR_ATTEMPT_MARKER: marker } };
    this.assertBounds(MARKER_WRITE_COMMAND, markerOpts);
    return this.exclusive(async () => {
      if (this.revoked) return { kind: "retired" };
      const deadlineEpochMs = opts.deadlineEpochMs;
      try {
        const container = this.container;
        if (!container.running) {
          const image = container.images[CONTAINER_IMAGE_KEY];
          // A missing image is a terminal setup fault, never a transient start
          // failure: RETURN it (a throw here would be caught as `unavailable`).
          if (image === undefined) return { kind: "misconfigured" };
          container.start({ image, instance: CONTAINER_INSTANCE, enableInternet: true });
          const armed = await boundedAwait(
            container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
            deadlineEpochMs,
          );
          if (armed === AWAIT_EXPIRED) return { kind: "unavailable" };
        }
        // A running slot keeps its disk, so the marker is rewritten only when
        // the bytes are ABSENT or different; the fresh-disk case is the branch
        // above. An UNREADABLE marker is neither: writing over it would claim a
        // provision the slot never proved, so it is `unavailable` and the next
        // entry tries again.
        const current = await this.readMarker(container, deadlineEpochMs);
        if (current.kind === "unreadable") return { kind: "unavailable" };
        if (current.kind !== "bytes" || current.text !== marker) {
          const written = await this.writeMarker(container, marker, markerOpts, deadlineEpochMs);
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
  async runMarked(
    marker: string,
    command: ShellCommand,
    opts?: CommandOpts,
    observe?: ExecObserve,
  ): Promise<MarkedRun> {
    return this.exclusive(async () => {
      if (this.revoked) return { kind: "retired" };
      const container = this.container;
      if (!container.running) return { kind: "not-running" };
      const deadlineEpochMs =
        opts?.deadlineEpochMs ?? Date.now() + normalizedTimeoutMs(opts?.timeout);
      if (deadlineEpochMs - Date.now() <= KILL_GRACE_MS) {
        return { kind: "deadline-spent", remainingMs: deadlineEpochMs - Date.now() };
      }
      const proof = await this.readMarker(container, deadlineEpochMs);
      if (proof.kind === "unreadable") return { kind: "marker-unreadable" };
      if (proof.kind !== "bytes" || proof.text !== marker) return { kind: "marker-mismatch" };
      if (deadlineEpochMs - Date.now() <= KILL_GRACE_MS) {
        return { kind: "deadline-spent", remainingMs: deadlineEpochMs - Date.now() };
      }
      const openedAtMs = Date.now();
      try {
        const ran = await this.execCommand(container, command, { ...opts, deadlineEpochMs }, undefined, observe);
        return "kind" in ran ? ran : ({ kind: "ran", ...ran } as const);
      } catch (err) {
        return {
          kind: "reply-lost",
          cause: execCause(err, openedAtMs, execSensitiveValues(command, opts)),
        };
      }
    });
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
        this.execCommand(container, MARKER_READ_COMMAND, { deadlineEpochMs }),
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
    marker: string,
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

  private async execCommand(
    container: Container,
    command: ShellCommand,
    opts: CommandOpts | undefined,
    prepared?: { stdin: Uint8Array | undefined },
    observe?: ExecObserve,
  ): Promise<{ stdout: string; stderr: string; exitCode: number } | ExecDeadlineSpent | ExecReplyLost> {
    const stdinPayload = prepared === undefined ? this.assertBounds(command, opts) : prepared.stdin;
    const deadlineMs = opts?.deadlineEpochMs;
    if (deadlineMs !== undefined && deadlineMs - Date.now() <= KILL_GRACE_MS) {
      return { kind: "deadline-spent", remainingMs: deadlineMs - Date.now() };
    }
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
        : [
            "/bin/sh",
            "-c",
            EXEC_DEADLINE_WRAPPER,
            "mstar-deadline",
            String(Math.floor(deadlineMs / 1000)),
            String(KILL_GRACE_MS),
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
      return { kind: "reply-lost", cause };
    }
    const process = opened;
    if (observe !== undefined) {
      try {
        return await this.execStreaming(process, openedAtMs, deadlineMs, stdinPayload, observe, describeError);
      } catch (err) {
        return { kind: "reply-lost", cause: describeError(err) };
      }
    }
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
      deadlineMs === undefined ? await drained : await boundedAwait(drained, deadlineMs + KILL_GRACE_MS);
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
      console.log(JSON.stringify({ attempt: observe.attemptId, ...fields }));
    };
    const retained: string[] = [];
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
    const exactValues: string[] = [];
    for (const value of observe.redact) {
      if (value === "") continue;
      exactValues.push(value);
      const escaped = JSON.stringify(value).slice(1, -1);
      if (escaped !== "" && escaped !== value) exactValues.push(escaped);
    }

    const tailByBytes = (text: string, maxBytes: number): string => {
      const bytes = utf8Encoder.encode(text);
      if (bytes.byteLength <= maxBytes) return text;
      return utf8.decode(bytes.slice(bytes.byteLength - maxBytes)).replace(/^\uFFFD+/, "");
    };
    const retain = (line: string): void => {
      // Reserve one byte for the newline this line contributes.
      const bounded = tailByBytes(line, STDERR_RETAIN_MAX_BYTES - 2);
      retained.push(bounded);
      retainedBytes += utf8Encoder.encode(bounded).byteLength + 1;
      while (retainedBytes > STDERR_RETAIN_MAX_BYTES && retainedStart < retained.length) {
        const evicted = retained[retainedStart]!;
        retainedBytes -= utf8Encoder.encode(evicted).byteLength + 1;
        // Release the reference immediately; compaction can wait.
        retained[retainedStart] = "";
        retainedStart += 1;
      }
      if (retainedStart > 512) {
        retained.splice(0, retainedStart);
        retainedStart = 0;
      }
    };
    const pendingEvidence = (): string => {
      if (stderrPending === "") return "";
      if (pendingOversized) {
        // The head was trimmed before redaction could prove the remainder safe.
        if (!oversizedReported) {
          oversizedReported = true;
          log({ event: "runner_stderr_oversized", max_bytes: STDERR_PENDING_MAX_BYTES });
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
          log({ event: "runner_stderr_incomplete", bytes: utf8Encoder.encode(stderrPending).byteLength });
        }
        return "";
      }
      return redactSecrets(redactExactSecrets(stderrPending, exactValues));
    };
    const recentStderr = (): string =>
      (
        retained
          .slice(retainedStart)
          .map((line) => `${line}\n`)
          .join("") + pendingEvidence()
      ).slice(-EXEC_LOST_EVIDENCE_MAX_CHARS);
    const lost = (cause: string): ExecReplyLost => {
      log({ event: "runner_exec_lost", cause, recent_stderr: recentStderr() });
      return { kind: "reply-lost", cause: constantCause(cause, openedAtMs) };
    };

    const forwardNotice = (fields: Record<string, unknown>): void => {
      if (capped) return;
      stderrSeen += 1;
      if (stderrSeen > STDERR_LOG_MAX_LINES) {
        capped = true;
        log({ event: "runner_stderr_capped", max_lines: STDERR_LOG_MAX_LINES });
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
        }
        return;
      }
      heartbeatSeen += 1;
      log({ event: "runner_heartbeat", line: safe.slice(0, STDERR_LOG_MAX_CHARS) });
    };

    const onStderrLine = (raw: string, oversized: boolean): void => {
      if (raw.includes(EXEC_DEADLINE_REFUSED_SENTINEL)) refused = true;
      if (oversized) {
        // The head was trimmed before any redaction could prove the remainder
        // safe, so the WHOLE content is dropped: only the marker is evidence.
        if (!oversizedReported) {
          oversizedReported = true;
          log({ event: "runner_stderr_oversized", max_bytes: STDERR_PENDING_MAX_BYTES });
        }
        return;
      }
      if (looksStructured(raw) || hasJsonEscapes(raw)) {
        const safe = looksStructured(raw) ? redactCompleteJsonLine(raw, exactValues) : null;
        if (safe === null) {
          forwardNotice({ event: "runner_stderr_incomplete", bytes: utf8Encoder.encode(raw).byteLength });
          return;
        }
        retain(safe);
        const progressEvent = runnerLineEvent(raw);
        if (progressEvent === "runner_heartbeat") {
          forwardHeartbeat(safe);
          return;
        }
        if (progressEvent !== null) {
          forwardProgress(safe);
          return;
        }
        forwardStderr(safe);
        return;
      }
      const safe = redactSecrets(redactExactSecrets(raw, exactValues));
      retain(safe);
      forwardStderr(safe);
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
        onStderrLine(line, oversized);
        index = stderrPending.indexOf("\n");
      }
      if (utf8Encoder.encode(stderrPending).byteLength > STDERR_PENDING_MAX_BYTES) {
        stderrPending = tailByBytes(stderrPending, STDERR_PENDING_MAX_BYTES);
        pendingOversized = true;
      }
    };

    const stdoutChunks: Uint8Array[] = [];
    const stdoutReader = process.stdout?.getReader() ?? null;
    const stderrReader = process.stderr?.getReader() ?? null;
    const stdoutDone = (async (): Promise<void> => {
      if (stdoutReader === null) return;
      for (;;) {
        const { done, value } = await stdoutReader.read();
        if (done) return;
        if (value !== undefined) stdoutChunks.push(value);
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
        consume(decoder.decode(value, { stream: true }));
      }
      if (stderrPending !== "") {
        const oversized = pendingOversized;
        const line = stderrPending;
        stderrPending = "";
        onStderrLine(line, oversized);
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
      throw err;
    }
    await releaseStdin(false);
    if (stdinFailure !== undefined && exitCode === 0) {
      log({
        event: "runner_exec_lost",
        cause: "exec stdin closed before the payload was delivered",
        recent_stderr: recentStderr(),
      });
      throw stdinFailure;
    }
    if (exitCode === 125 && refused) {
      return { kind: "deadline-spent", remainingMs: 0 };
    }
    const total = stdoutChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of stdoutChunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const stderrText = retained
      .slice(retainedStart)
      .map((line) => `${line}\n`)
      .join("");
    const stdinNote = stdinFailure === undefined ? "" : `exec stdin: ${stdinFailure.message}`;
    const combined =
      stdinNote === ""
        ? stderrText
        : stderrText.trimEnd() === ""
          ? stdinNote
          : `${stderrText.trimEnd()}\n${stdinNote}`;
    return {
      stdout: utf8.decode(merged),
      stderr: combined === "" ? "" : tailByBytes(combined, STDERR_RETAIN_MAX_BYTES),
      exitCode,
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
