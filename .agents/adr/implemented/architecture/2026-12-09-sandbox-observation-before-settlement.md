# ADR: Restore observation before settling a lost sandbox exec

Status: implemented — attempt-scoped process evidence, a probe-only observation RPC, a launch-nonce-fenced recovered result, a publisher-liveness probe and a nonce-free teardown disposition carry a lost paid reply without a paid replay
Spec: docs/specs/architecture/ai-dense-review-logging.md § Process evidence and lost-reply recovery

## Problem

A lost `container.exec()` reply proves only that the caller lost the execution stream. It does not prove that the container stopped, that the runner exited, or that its result is unavailable. Before this decision, `SandboxV1.execStreaming` converted the stream failure to `reply-lost` (`src/pipeline/sandbox.ts`), `runPaidCommand` raised `PaidExecReplyLostError` (`src/pipeline/review-attempt.ts`), and the Workflow set `cleanup.stopPaidChild` (`src/workflow/review.ts`). Cleanup then called `sandbox.destroy()` directly (`cleanupAttempt`, `src/pipeline/review-attempt-execution.ts`).

That path destroyed the only remaining observation surface before recording the process state, exit status, or log tail. The [attempt-scoped sandbox decision](./2026-11-21-attempt-scoped-sandbox-for-workflows.md) correctly forbids restarting paid work after lost contact, but forbidding a replay does not require forgoing observation of the original process.

The incident on staging PR #1073 demonstrated the gap. Runner milestones showed both seats actively executing tools when the exec stream disappeared after 48.4 seconds. The Workflow returned `review.paid.reply_lost` about 49 seconds later without a status or log probe. Containers reported `SIGKILL` about 107 seconds later, inside the cleanup window; that signal is not evidence of the original fault's cause. The installed `@cloudflare/sandbox` package was already `1.0.3`, so an SDK upgrade alone cannot supply the missing protocol.

Cloudflare Sandbox SDK 1.0 scopes an `exec()` process handle to the request that created it. Cross-request observation uses files in the container: PID plus boot ID, stdout/stderr logs, and an atomically written exit code. The platform supports probing that state through a new exec, but it does not create this attempt-level protocol for the application. The existing marker proves container ownership, not runner liveness or outcome.

## Decision

The paid exec runs under an attempt-scoped evidence launcher and a lost reply is settled only after a probe-only observation of that evidence. Observation never starts, resumes, or reruns the paid runner.

### Process evidence

The launcher runs the runner in the foreground under an attempt-specific process directory, `/tmp/mstar-process/<sanitized-attempt-id>`. It records the process PID, the container boot ID, the start time in epoch milliseconds, a per-launch nonce, stdout and stderr diagnostic logs, and an atomically published exit code. The COMPLETE raw stdout document is published beside them, capped at `PROCESS_RESULT_MAX_BYTES`; a document past the cap publishes `result.overflow` instead, so a cut envelope can never be parsed as a smaller valid review. The paid stdout result envelope is untouched: diagnostics live in the evidence logs, not on stdout.

Every evidence file is namespaced by `attempt_id`, and the existing attempt marker remains the ownership fence. The launch nonce is minted by the caller before the paid exec and written into the directory after the stale-file clear and before the child starts, so a directory an earlier launch left behind can only carry that earlier launch's nonce. The launcher also records its OWN PID in `publisher` under the same boot identity and nonce before the child starts: it, not the runner, owns result and exit publication, and it routinely outlives the child while it waits for its copiers.

`ReviewSandbox.observeProcess` is a required, read-only member of the sandbox handle contract and `observeSandbox` forwards it like every other proxied call. It returns a closed state vocabulary and `lastOutputAtMs`, the epoch ms of the evidence stderr log's last write (or `null` when the probe could not read it):

- `running`: the recorded PID belongs to this boot ID and answers `kill -0`, or the launcher that publishes this launch's result and exit is still alive;
- `exited`: an exit code was atomically recorded, and exit evidence always wins;
- `lost`: both the recorded process and its publisher are gone without an exit code, after the probe re-reads `exit` once more;
- `unavailable`: the container, marker, process directory, or boot identity cannot be read.

Each response carries only bounded, redacted evidence: process state, PID, boot identity, start time, exit code when known, bounded stdout/stderr tails, the recorded nonce, and the evidence's completeness. A missing field stays unknown; it is never synthesized as zero, success, or stopped. The probe never provisions: a container that is not running answers `unavailable` and is never started.

### Recovery flow

When the paid exec reply is lost, the observation phase is bounded by the attempt's existing absolute deadline. The caller probes immediately and then every 500 ms while the process is `running`; it reattaches through the observation RPC to the same Durable Object and container and never calls `provision`.

Every answer is gated by this launch's nonce: an observation that does not carry exactly the nonce minted for this paid call, including one that carries none, belongs to another launch and is not evidence about this one. The nonce stays a comparison value: the nonce-bound result read is recorded in the command event with a fixed `<launch-nonce>` placeholder, and the durable teardown handoff carries a nonce-free projection (state, PID, boot ID, start time, exit code, completeness) rather than the observation object. A `lost`, `unavailable`, foreign-nonce, or post-deadline answer leaves the outcome unknown; the last observation is retained only when it carries this launch's nonce. An `exited` non-zero code, 124 included, is classified exactly as the normal path classifies it. Because the publisher can finish between the probe's first exit lookup and its final liveness check, the decision re-reads `exit` before answering `lost`: a commit that lands during the probe is observed, and the extra read is a single pass with no wait or retry. An `exited` zero is a result when the complete result document is accepted by one of the normal path's two parsers: a `mstar.review/v1` envelope is normalized in the collect path's safety order with the retained-document credential transform applied BEFORE its own clamps (the same transform the uninterrupted path applies), so an encoded credential is removed whole instead of being cut into an unrecognisable prefix, and a `mstar.review-budget-exhausted/v1` signal is returned unchanged and classified as budget exhaustion. Both accepted documents first pass the provisional document-only bound against the review step budget. The actual serialized execution — side documents and omitted count included — is measured only for the review-envelope branch, after its post-runner side reads and execution construction; the budget signal is thrown as `BudgetExhaustedError` before those reads, so it never reaches that later bound. A document rejected by both parsers stays unknown.

Teardown follows observation, not the stream error. The final observation's nonce-free projection and the lane's stop reason ride the failure and the persisted execution, so `cleanupAttempt` records them without probing a container it is about to destroy. A stop is proven by an `exited` observation or by an exhausted observation window under the originating invocation's explicit stop intent; an `unavailable` observation proves nothing, so capacity stays held. A platform exit observed later is labeled separately from an application exit code; a platform `SIGKILL` is not attributed to OOM without memory evidence.

### Boundaries

- **No paid replay:** observation neither resumes nor replaces the original process. A new paid attempt remains a separate, explicitly authorized action.
- **One clock:** observation, collection, settlement, and teardown share the existing frozen deadline and reserves; no reconnection loop receives a fresh budget.
- **D1 remains canonical:** every probe becomes an attempt-correlated `sandbox_process_observed` event. Workers Logs and Containers logs remain supplemental native surfaces.
- **Nonce is correlation, not content:** the launch nonce lives in the evidence directory and in the in-memory observation only. The result read that compares it is recorded with a fixed `<launch-nonce>` placeholder, and the durable teardown projection is nonce-free.
- **Terminal evidence survives the cut:** within the existing `DIAGNOSTIC_TOTAL_MAX_BYTES` handoff cap, repeated `running` observation batches are dropped first (oldest first), then other ordinary diagnostics (oldest first); the terminal observation and the nonce-bound result-read evidence are the last candidates, and if only they remain and the step result still cannot fit, the existing bounded fallback persists every batch out of band instead of dropping them from the record. No second queue and no larger budget.
- **No new configuration knob:** the observation window derives from existing budgets.
- **Projection completeness:** the Workers Logs projection for `sandbox_teardown` carries the durable `result`, `retention`, and `inflight_released` fields already present in D1, within the existing disclosure allowlist.

Ablation: the read-only observation RPC is retained because removing it recreates the unobservable teardown; the boot ID is retained because a PID alone can belong to an unrelated process after container replacement; the nonce is retained because a left-behind directory can otherwise answer with an internally consistent but foreign PID, start time, and exit code, while it is deliberately kept OUT of every durable event and handoff; the publisher PID is retained because the launcher reaps the runner before it commits the result, so runner liveness alone would declare a still-finalizing launch lost.

## Alternatives considered

- **Retry the paid exec automatically.** Rejected. Lost contact does not prove the original paid call stopped. A replay can duplicate model spend, tool side effects, and publication.
- **Destroy immediately, then inspect native logs.** Rejected. Destruction removes the container-side logs and process state before their last moments are captured. Native logs also have a shorter retention window and do not provide the attempt's result document.
- **Treat `reply-lost` as a terminal failure after a fixed delay.** Rejected. Waiting without observing recreates the current information gap. The delay consumes budget without establishing whether the process is alive or finished.
- **Upgrade `@cloudflare/sandbox`.** Rejected as the fix. The project already uses `1.0.3`; SDK 1.0 supplies the container primitives, not an automatic cross-request process handle.
- **Attach only to the original stream.** Rejected. SDK 1.0 scopes that handle to its originating request. A new exec against the same container is the supported way to inspect persistent process evidence.
- **Observe the original attempt through persistent process evidence.** Selected. It restores visibility without replaying paid work and produces evidence that can distinguish running, completed, lost, and unavailable outcomes.

## Consequences

A lost paid reply is no longer a blind teardown. The attempt records whether its paid process was still running, had exited with a code, or disappeared, and a completed result can still be collected and published without a second model call. The workflow observes the same attempt before teardown and never issues a second paid command; the existing at-most-once paid fence, billing behavior, and the normal uninterrupted path are unchanged.

The costs and residual limits are accepted and disclosed:

- **Log growth:** persistent stdout/stderr logs can fill the container disk. Each diagnostic log is bounded by `PROCESS_LOG_MAX_BYTES` and the chunk-copying writer keeps only its newest half once it outgrows that bound; the result document is capped at `PROCESS_RESULT_MAX_BYTES`. Moving durable output to a mounted bucket remains a separate capacity decision.
- **False liveness:** a live PID is not proof of useful progress. The observation lane never extends the frozen deadline because the process is still running; only an exit or the deadline ends it.
- **Partial evidence:** a disconnect can lose unflushed output. Tails and completeness flags make that gap visible; a partial result envelope is never parsed into a success.
- **Cleanup delay:** observing a live process can hold the PR guard longer than the previous blind teardown. That hold is bounded by the existing attempt clock, and capacity release still requires a stop proof.
- **Platform failure ambiguity:** container loss may prevent any final probe. The protocol establishes that observation failed; it cannot promise a root cause when the platform leaves no evidence.
- **Disclosure:** process evidence can contain secrets or untrusted model output. Exact-secret and secret-shape redaction applies before the evidence reaches D1 or Workers Logs, tails are bounded after redaction, and the projection allowlist carries teardown disposition fields only.
- **Identity:** a same-boot PID is not an executable identity, and the launch nonce is correlation, not authentication. It proves which launch wrote a directory; it does not prove the platform honest.

## References

- [Process evidence and lost-reply recovery](../../../../docs/specs/architecture/ai-dense-review-logging.md#process-evidence-and-lost-reply-recovery)
- [Cloudflare Sandbox 1.0: Run background processes](https://developers.cloudflare.com/sandbox/commands/run-background-processes/)
- [Cloudflare Sandbox 1.0: Follow a background process](https://developers.cloudflare.com/sandbox/commands/follow-a-background-process/)
- [Cloudflare Sandbox 1.0: Move background processes](https://developers.cloudflare.com/sandbox/sdk/migrate/background-processes/)
- [Attempt-scoped sandbox ADR](./2026-11-21-attempt-scoped-sandbox-for-workflows.md)
- [Paid review at-most-once ADR](./2026-11-21-paid-review-step-at-most-once.md)
- [Durable attempt event contract](./2026-12-06-durable-attempt-log-contract.md)
