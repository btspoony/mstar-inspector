# ADR: Per-PR review coordinator and detached paid runner

Status: implemented — one SQLite-backed `PrReviewCoordinator` Durable Object per pull request owns the generation fence, adaptive debounce, liveness watchdog and throttled Check progress; the paid exec runs detached and the Workflow waits for `RUNNER_SETTLED_EVENT`
Spec: docs/specs/feature/review-lifecycle.md § 7.9 App-owned Check attempt fencing and conclusions, docs/specs/architecture/review-budget.md § Deployment gate — the review route

## Problem

A second push to a busy pull request used to wait behind the first attempt on the level-specific guard-retry ladder, and the paid review ran inside a Workflow `step.do`. That spent a queue consumer's wall-clock bound and a Workflow running slot for the whole paid run, while a newer commit could not start until the older holder's lease expired or its stop was proven. A hung runner had no liveness owner, and a superseded attempt's Check could only report a generic failure. The per-PR `review_inflight` row was the only coordination point, so it could not express "the newer generation replaces this attempt" without waiting for a stop proof.

## Decision

### One coordinator per pull request

`PrReviewCoordinator` (`src/pipeline/pr-coordinator.ts`) is a SQLite-backed Durable Object addressed by `(installation_id, owner, repo, pr_number)` and bound as `PR_COORDINATOR` in both deployment environments. `wrangler.jsonc`'s migration tag `v3` adds it to `new_sqlite_classes` beside the `Sandbox` (`v1`) and `SandboxV1` (`v2`) classes; `src/worker/entry.ts` exports it. The binding is optional in fetch-path unit tests: when it is absent, `handleReviewJob` keeps the direct `REVIEW_QUEUE.send` path.

`ingestPush` is storage-only. It loads the pull request's state, increments the generation, stores the latest payload and arms `task:debounce`, then answers `{ generation, preempting }`. No D1, GitHub or queue call runs on that path. One `alarm()` multiplexes the stored task schedule — `debounce`, `preempt`, `watchdog:<attemptId>`, `progress:<attemptId>` and `drain:<attemptId>` — and every mutation batch re-arms the alarm to the earliest due task. A first push with no active attempt enqueues immediately; rapid pushes while an attempt is active coalesce into ONE enqueue of the latest head after `rapid_push_debounce_ms` (platform key `review.multi_push.rapid_push_debounce_ms`, [platform scheduling runtime](2026-12-17-platform-scheduling-runtime.md)), and `coalesce_wait` defers the newer head until `attemptFinished`. `pull_request.closed` calls `prClosed`: with no active attempt it deletes the Coordinator's storage immediately, with one it defers the delete until `attemptFinished` drains the attempt.

### The paid exec is detached

The attempt-scoped sandbox decision (`2026-11-21-attempt-scoped-sandbox-for-workflows.md`) keeps the marker fence and the refusal to restart paid work; this record narrows only its blocking-run assumption. `SandboxV1.runDetached` opens the paid exec and returns `{ kind: "started", pid }`; the drain runs under `ctx.waitUntil` and sends `RUNNER_SETTLED_EVENT` (`runner-settled`) to the attempt's Workflow instance when the streams settle. `takeRun` hands the drained `MarkedRun` back once and then answers `absent`; the Workflow falls back to the existing evidence lane (`recoverPaidRun`) when the event or the drained run is lost. `container.signal(...)` and `container.monitor(...)` are never called, and `instance.terminate()` is never called.

`runReviewAttemptWorkflow` (`src/workflow/review.ts`) runs `prepare`, `launch-runner`, `wait-runner` (`step.waitForEvent("wait-runner", { type: RUNNER_SETTLED_EVENT })`), `settle-runner`, `generation-fence`, `collect`, `publish`, `settle-failure` and `cleanup`. The paid exec no longer blocks a `step.do`: `wait-runner` suspends the instance instead of holding a running slot.

### Fence before kill

When a newer generation is admitted, `fire` enqueues the newer payload BEFORE the `preempt` task runs. The preempt task calls `preemptAttempt` (`src/pipeline/preempt.ts`), whose only production caller is `PrReviewCoordinator`; `settlePreemptedAttempt` (`src/pipeline/preempted-settlement.ts`) writes the failure row, the `launched` → `failed` transition and the attributable token usage in ONE D1 batch. The older attempt then wakes with `outcome: "preempted"` (or is refused by the `generation-fence` step's `isCurrent` answer), publishes nothing, writes `review.superseded.preempted`, closes its Check `neutral` through `CHECK_SUMMARIES.preempted`, and cleans up.

A liveness watchdog probes the active attempt's process every `review.liveness.heartbeat_timeout_ms` through `observeProcess`; `lastOutputAtMs` older than the timeout arms the same preempt task with `reason: "watchdog"`, which settles `review.runner.unresponsive` — an infrastructure failure the sweep counts. An `exited` or `lost` observation re-sends `runner-settled`; `unavailable` re-arms once more; a null `lastOutputAtMs` never preempts. Check progress is PATCHed at most once per `review.check.progress_interval_ms`.

### Generation-based admission

The queue's capacity backpressure is only `system-cap` and `workspace-cap`; the cap-only ladder also covers storage errors and legacy `pr-held` refusals. `CAP_RETRY_DELAYS_SECONDS` is one five-rung schedule, `[15, 30, 60, 120, 240]` seconds, for every level; `max_retries: 5` and `QUEUE_MAX_ATTEMPTS = 6` are unchanged. A message carrying a newer `generation` takes the pull request's `review_inflight` row over from an older generation — the workspace cap is widened by `review.preemption.drain_cushion` extra slots while the preempted attempt drains — and a stale generation acks `superseded` with no retry. A legacy message with no generation keeps the stop-proof succession path.

`handleReviewJob` hands every accepted job to `PR_COORDINATOR.ingestPush` when the binding exists and returns; the `webhook_enqueued` event carries `coordinator_generation` on that path and no generation on the legacy queue-send path. Explicit intents (`@m-inspector` and `check_run.rerequested`) arrive as `kind: "explicit"`: the live `head.sha` is resolved inside the alarm, the generation is bumped and the debounce is zero.

## Alternatives considered

- **Keep the blocking `runMarked` inside the paid `step.do`.** It holds a Workflow running slot and a queue consumer for the whole paid run, and a second push still waits out the level-specific ladder.
- **Use `container.monitor()` or `container.signal()`.** Measured on the target image: `container.signal(15)` did not reach the Bun child and `container.monitor()` never settled. `SandboxV1`'s own drain sends the event instead.
- **Push heartbeats from `SandboxV1` to the Coordinator.** It would make the sandbox Durable Object depend on the Coordinator binding. Liveness is pulled through `observeProcess` and `lastOutputAtMs`, so `SandboxV1` never talks to the Coordinator.
- **Terminate the old Workflow instance.** `instance.terminate()` is never called; a terminated instance loses the paid state that the evidence lane and the settlement need.
- **A per-level cap ladder.** The cap ladder is a platform queue behavior, not an operator knob; one schedule for every level keeps `max_retries` and the drop semantics unchanged.

## Consequences

- The Coordinator's storage is one pull request's generation, latest payload, active attempt and task schedule; it is deleted on `pull_request.closed` once the active attempt has finished.
- `review.superseded.preempted` is a halt code: a deliberate supersession stays out of the 24 h infrastructure alert total. `review.runner.unresponsive` is not in `REVIEW_HALT_CODES`: a watchdog stop is counted.
- The live drained run is memory-only until `takeRun`; the evidence lane covers the window between drain completion and collection.
- The `durable_object_io_tasks_prevent_eviction` compatibility flag is required: without it a Durable Object can be evicted while the detached drain's `waitUntil` promise is pending, and the `runner-settled` event would be lost. `compatibility_date` is unchanged.
- Legacy no-generation messages still take the cap-only `pr-held` retry and the stop-proof succession; only a generation-carrying delivery takes the row over.

## Risks

Real multi-push timing, `sendEvent` latency and container-eviction behavior are unverified in a deployed environment: the evidence is isolated tests and traces. A lost `runner-settled` event is covered by the Workflow's `waitForEvent` timeout and the watchdog's re-send, not by a second paid launch. A watchdog stop is self-healed by the existing owed-head lane, not by a Coordinator-initiated retry.
