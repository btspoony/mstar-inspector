/**
 * The observation vocabulary of ONE attempt's paid process, as a
 * DEPENDENCY-FREE leaf.
 *
 * The Durable Object module (`./sandbox`) links the workerd-only
 * `cloudflare:workers` builtin at module-link time, so any module that imports
 * it — even for a pure helper — cannot load outside the Worker runtime. The
 * attempt modules and their non-preload test consumers need the projection and
 * its guard, so they live here instead. Keep this module free of runtime
 * imports.
 */

/**
 * The closed observation vocabulary of ONE attempt's paid process:
 * `running` (the recorded PID answers on the recorded boot, or its launcher is
 * still alive to publish the result and exit), `exited` (an exit code was
 * atomically published), `lost` (both the process and its publisher are gone
 * with no exit code) and `unavailable` (the marker, container, evidence
 * directory or boot identity could not be read).
 */
export type SandboxProcessState = "running" | "exited" | "lost" | "unavailable";

/**
 * What a probe of an attempt's process evidence says. Every field the evidence
 * does not answer stays `null`: a missing exit code is never synthesized as
 * zero or success, and a replaced boot never inherits a reused PID. Log tails
 * are bounded and redacted before they leave the Durable Object.
 */
export type SandboxObservation = {
  state: SandboxProcessState;
  pid: number | null;
  bootId: string | null;
  /** Epoch milliseconds, recorded by the launcher inside the container. */
  startedAt: number | null;
  exitCode: number | null;
  /** Epoch ms of the evidence stderr log's last write (the runner heartbeats on stderr); null when the probe could not read it. */
  lastOutputAtMs: number | null;
  /**
   * The per-launch nonce this evidence carries, or `null` when no launcher
   * recorded one. It is minted by the caller BEFORE the paid exec and written
   * into the evidence by the launcher itself, so a directory left by an earlier
   * launch can only carry ITS nonce — which is how a consumer refuses stale
   * evidence whose PID, start and exit still look internally consistent.
   */
  launchNonce: string | null;
  stdoutTail: string | null;
  stderrTail: string | null;
  /**
   * The OUTCOME is established (an exit code was recorded). `running` may still
   * produce evidence and `lost`/`unavailable` have no outcome, so those are
   * never complete; a tail cut at its byte bound does not change this flag.
   */
  complete: boolean;
};

/**
 * The DURABLE projection of an observation: what teardown needs to record, and
 * nothing the launch used to correlate. The launch nonce is a comparison value,
 * never durable data, and the tails are diagnostics of the probe rather than
 * teardown facts (ADR sandbox-observation).
 */
export type SandboxTeardownObservation = {
  state: SandboxProcessState;
  pid: number | null;
  bootId: string | null;
  startedAt: number | null;
  exitCode: number | null;
  complete: boolean;
};

/** Project an observation onto its durable, nonce-free shape (extra fields drop). */
export function sandboxTeardownObservation(
  observation: SandboxTeardownObservation,
): SandboxTeardownObservation {
  const { state, pid, bootId, startedAt, exitCode, complete } = observation;
  return { state, pid, bootId, startedAt, exitCode, complete };
}

/** Shape check for a teardown observation crossing a durable boundary. */
export function isSandboxTeardownObservation(value: unknown): value is SandboxTeardownObservation {
  if (value === null || typeof value !== "object") return false;
  const stored = value as Record<string, unknown>;
  const state = stored.state;
  if (state !== "running" && state !== "exited" && state !== "lost" && state !== "unavailable") return false;
  const nullableString = (field: unknown): boolean => field === null || typeof field === "string";
  const nullableNumber = (field: unknown): boolean =>
    field === null || (typeof field === "number" && Number.isFinite(field));
  return (
    nullableNumber(stored.pid) &&
    nullableString(stored.bootId) &&
    nullableNumber(stored.startedAt) &&
    nullableNumber(stored.exitCode) &&
    typeof stored.complete === "boolean"
  );
}

/**
 * Why the recovered observation lane stopped looking at the paid process. It is
 * the teardown input's own account: `none` means no observation ever existed
 * (the normal reply path), never a synthesized state.
 */
export type SandboxStopReason =
  | "exited"
  | "lost"
  | "unavailable"
  | "deadline_exhausted"
  | "result_uncollectible"
  | "none";
