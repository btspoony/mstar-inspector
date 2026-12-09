# ADR: Restore observation before settling a lost sandbox exec

Status: proposed — the attempt-scoped observation protocol is not implemented; the current lost-reply path still settles and destroys without reattaching
Spec: docs/specs/architecture/ai-dense-review-logging.md § Capture of container commands

## Problem

A lost `container.exec()` reply proves only that the caller lost the execution stream. It does not prove that the container stopped, that the runner exited, or that its result is unavailable. Today `SandboxV1.execStreaming` converts the stream failure to `reply-lost` (`src/pipeline/sandbox.ts`), `runPaidCommand` raises `PaidExecReplyLostError` (`src/pipeline/review-attempt.ts`), and the Workflow sets `cleanup.stopPaidChild` (`src/workflow/review.ts`). Cleanup then calls `sandbox.destroy()` directly (`cleanupAttempt`, `src/pipeline/review-attempt-execution.ts`).

That path destroys the only remaining observation surface before recording the process state, exit status, or log tail. The [attempt-scoped sandbox decision](../../implemented/architecture/2026-11-21-attempt-scoped-sandbox-for-workflows.md) correctly forbids restarting paid work after lost contact, but forbidding a replay does not require forgoing observation of the original process.

The incident on staging PR #1073 demonstrated the gap. Runner milestones showed both seats actively executing tools when the exec stream disappeared after 48.4 seconds. The Workflow returned `review.paid.reply_lost` about 49 seconds later without a status or log probe. Containers reported `SIGKILL` about 107 seconds later, inside the cleanup window; that signal is not evidence of the original fault's cause. The installed `@cloudflare/sandbox` package is already `1.0.3`, so an SDK upgrade alone cannot supply the missing protocol.

Cloudflare Sandbox SDK 1.0 scopes an `exec()` process handle to the request that created it. Cross-request observation uses files in the container: PID plus boot ID, stdout/stderr logs, and an atomically written exit code. The platform supports probing that state through a new exec, but it does not create this attempt-level protocol for the application. The current marker proves container ownership, not runner liveness or outcome.

## Proposal

Introduce an attempt-scoped observation protocol in `SandboxV1` and make lost-reply handling pass through it before failure settlement or teardown. Observation must never start, resume, or rerun the paid runner.

### Process evidence

Launch the runner under the SDK 1.0 background-process pattern with an attempt-specific process directory. Record the process group ID, the container boot ID, start time, stdout log, stderr log, and an atomically published exit-code file. Preserve the existing paid stdout result envelope; diagnostics stay on stderr and in the process logs. Every evidence file is namespaced by `attempt_id` and the existing attempt marker remains the ownership fence.

Expose a read-only observation RPC that returns a closed state vocabulary:

- `running`: the recorded PID belongs to this boot ID and answers `kill -0`;
- `exited`: an exit code was atomically recorded;
- `lost`: the recorded process is gone without an exit code;
- `unavailable`: the container, marker, process directory, or boot identity cannot be read.

Each response carries only bounded, redacted evidence: process state, PID, boot identity, start time, exit code when known, bounded stdout/stderr tails, and the evidence's completeness. A result document may be collected only under the existing marker and retention guards. A missing field stays unknown; it is never synthesized as zero, success, or stopped.

### Recovery flow

When the paid exec reply is lost, enter an observation phase bounded by the attempt's existing absolute deadline and the shared post-runner reserve. Reattach through a new RPC to the same Durable Object and container; do not call `provision`, because provisioning may start a container.

If the process is `running`, read incremental logs and continue observing until it exits, the observation window ends, or the frozen attempt deadline arrives. If it is `exited`, collect its logs and valid result documents under the existing guards. If it is `lost` or `unavailable`, retain the evidence already captured and settle the unknown outcome without claiming a cause that was not observed.

Teardown follows observation, not the stream error. Destroy the container only after a confirmed stop or after the observation window is exhausted, and record the last observed state, log tails, and the teardown reason in the same attempt ledger. A platform exit observed later must be labeled separately from an application exit code; a platform `SIGKILL` must not be attributed to OOM without memory evidence.

### Boundaries

- **No paid replay:** observation neither resumes nor replaces the original process. A new paid attempt remains a separate, explicitly authorized action.
- **One clock:** observation, collection, settlement, and teardown share the existing frozen deadline and reserves; no reconnection loop receives a fresh budget.
- **D1 remains canonical:** every observation attempt and its result becomes an attempt-correlated event. Workers Logs and Containers logs remain supplemental native surfaces.
- **No new configuration knob:** the observation window derives from existing budgets. If the reserve cannot fit the protocol, the budget derivation changes rather than an unbounded wait appearing.
- **Projection completeness:** the Workers Logs projection for `sandbox_teardown` must include the durable `result`, `retention`, and `inflight_released` fields already present in D1, within the existing disclosure allowlist.

Ablation: the read-only observation RPC is retained because removing it recreates the unobservable teardown; the boot ID is retained because a PID alone can belong to an unrelated process after container replacement.

## Alternatives considered

- **Retry the paid exec automatically.** Rejected. Lost contact does not prove the original paid call stopped. A replay can duplicate model spend, tool side effects, and publication.
- **Destroy immediately, then inspect native logs.** Rejected. Destruction removes the container-side logs and process state before their last moments are captured. Native logs also have a shorter retention window and do not provide the attempt's result document.
- **Treat `reply-lost` as a terminal failure after a fixed delay.** Rejected. Waiting without observing recreates the current information gap. The delay consumes budget without establishing whether the process is alive or finished.
- **Upgrade `@cloudflare/sandbox`.** Rejected as the fix. The project already uses `1.0.3`, the current latest release at the time of this record. SDK 1.0 supplies the container primitives, not an automatic cross-request process handle.
- **Attach only to the original stream.** Rejected. SDK 1.0 scopes that handle to its originating request. A new exec against the same container is the supported way to inspect persistent process evidence.
- **Observe the original attempt through persistent process evidence.** Selected. It restores visibility without replaying paid work and produces evidence that can distinguish running, completed, lost, and unavailable outcomes.

## Acceptance criteria

- Inject an exec stream failure while the fake runner is still active. The workflow performs an observation RPC against the same attempt before teardown and records the observed `running` state; it never issues a second paid command.
- Let the observed runner complete after the stream failure. The workflow reads the recorded exit code, bounded logs, and valid result documents, then follows the existing result-persistence path without a new model call.
- Kill the observed process without an exit-code file. Observation reports `lost`, preserves the available log tail, and does not report `exited` or invent an exit code.
- Make the container or marker unreadable. Observation reports `unavailable`; settlement keeps the outcome unknown and records the failed observation rather than claiming the container stopped.
- Simulate a different boot ID with a reused PID. Observation refuses to treat that PID as the original process.
- Exercise a deadline exhausted during observation. No step receives a renewed budget, teardown records the exhausted observation window and last known state, and no paid replay occurs.
- Assert that the normal successful path, existing at-most-once paid fence, and billing behavior are unchanged.
- Assert that attempt events include each observation attempt, its bounded evidence, and the final observation/teardown disposition, and that the Workers Logs projection carries the teardown fields allowed by the existing event contract.
- Run the focused sandbox, workflow, reply-lost cleanup, event reconstruction, and anchor checks. Update the [logging spec](../../../../docs/specs/architecture/ai-dense-review-logging.md) and this record's status in the same change that implements the protocol.

## Risks

- **Log growth:** persistent stdout/stderr files can fill the container disk. The implementation must bound retained output and document the limit; moving durable output to a mounted bucket is a separate capacity decision.
- **False liveness:** a live PID is not proof of useful progress. Observation must retain milestones and the last activity time, and must not extend the frozen deadline because output continues.
- **Partial evidence:** a disconnect can lose unflushed output. Tails and completeness flags must make that gap visible; collection must not parse a partial result envelope as success.
- **Cleanup delay:** observing a live process can hold the PR guard longer than today. That hold is bounded by the existing attempt clock and reserve, and capacity release still requires a stop proof.
- **Platform failure ambiguity:** container loss may prevent any final probe. The protocol can establish that observation failed, but cannot promise a root cause when the platform leaves no evidence.
- **Disclosure:** logs can contain secrets or untrusted model output. The existing exact-secret and secret-shape redaction applies before any process evidence reaches D1 or Workers Logs, and new fields require an allowlist review.

## References

- [Cloudflare Sandbox 1.0: Run background processes](https://developers.cloudflare.com/sandbox/commands/run-background-processes/)
- [Cloudflare Sandbox 1.0: Follow a background process](https://developers.cloudflare.com/sandbox/commands/follow-a-background-process/)
- [Cloudflare Sandbox 1.0: Move background processes](https://developers.cloudflare.com/sandbox/sdk/migrate/background-processes/)
- [Attempt-scoped sandbox ADR](../../implemented/architecture/2026-11-21-attempt-scoped-sandbox-for-workflows.md)
- [Paid review at-most-once ADR](../../implemented/architecture/2026-11-21-paid-review-step-at-most-once.md)
- [Durable attempt event contract](../../implemented/architecture/2026-12-06-durable-attempt-log-contract.md)
