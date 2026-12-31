# ADR: One durable, attempt-correlated event record for every review attempt

Status: implemented — shipped on `feat/v133-ai-dense-review-logging`: `review_attempt_events` (`migrations/0140_review_attempt_events.sql`, `migrations/0141_review_attempt_events_delivery_index.sql`), the envelope in `src/contracts/log-event.ts`, the writer and readers in `src/store/attempt-log-store.ts`, the sandbox observer in `src/pipeline/sandbox-observer.ts` and the emit-point inventory rule
Spec: docs/specs/architecture/ai-dense-review-logging.md § Storage, docs/specs/architecture/ai-dense-review-logging.md § Capture of container commands, docs/specs/architecture/ai-dense-review-logging.md § Redaction, docs/specs/architecture/ai-dense-review-logging.md § Persistence failure and latency, docs/specs/architecture/ai-dense-review-logging.md § Emit-point inventory

## Problem

Reconstructing one review attempt meant joining roughly six tables across two control planes — the D1 attempt tables and the sandbox Durable Object — and neither plane held the container's side of the story.

- **The attempt tables record outcomes, not what the attempt did.** They say a delivery was admitted, a Check concluded and a settlement landed. They do not say why a delivery ended where it did, which step failed on which `step.do` attempt, or what the runner decided.
- **The only container-side evidence was a permission-bound live tail.** Workers Logs keep seven days, need `Observability Write` for history, are cut at 256 KB and cannot be queried by attempt id from the product. An investigation depended on a tail that an operator may not be allowed to read.
- **Container output was discarded.** Every non-paid command of an attempt — the clone, fetch and diff reads, the base and merge reads, the post-runner document reads — returned its bytes to the caller's own use and then lost them. A failed diff capture left no trace of the command that failed.
- **The paid exec's stdout is the result carrier.** Nothing can be written to it for logging, so correlation could not ride on the runner's primary output.

## Decision

### The store is one D1 table on the existing binding

`migrations/0140_review_attempt_events.sql` creates `review_attempt_events` on the existing `DB` binding; no binding is added. `migrations/0141_review_attempt_events_delivery_index.sql` replaces the partial delivery index with the full `idx_review_attempt_events_delivery` on `(delivery_key, ts_ms, id)`, because SQLite cannot use a partial index for the unrestricted `WHERE delivery_key = ?` that `readDeliveryEvents` runs.

One envelope (`src/contracts/log-event.ts`, `AttemptEventName`, 55 names across nine `source` values) and one writer (`appendAttemptEvents` in `src/store/attempt-log-store.ts`) serve every emit point. The envelope is closed: an unknown key or enum member is refused by the validator and never stored (`I7`). Container-read values are string data under `data`; nothing read from the container selects an envelope enum (`I5`).

### Identity and ordering

- `attempt_id` is the correlation key; `delivery_key` and `workflow_instance` stand beside it. Events written before the attempt id exists carry `delivery_key` and a null `attempt_id`. `consumer_handoff_created` has exactly one writer and it passes `backfillDeliveryKey: true`, so the delivery's pre-admission rows are bound to the attempt in the same batch. `readAttemptEvents` selects both keys at once: one attempt, one query (`I1`).
- One logical clock serves each attempt (`nextAttemptEventMs`, `acquireAttemptEventClock`, `releaseAttemptEventClock`): the next stamp is `max(Date.now(), last issued + 1)`, so facts submitted in causal order carry strictly increasing timestamps even when two writers land in the same millisecond. The Workflow acquires the clock at start and seeds it from the persisted floor through `readAttemptEventClock`. The Check, lifecycle and route lanes join the same clock without owning it: inside their invocation-owned tail, a fact with a known attempt id reads that bounded persisted floor and is stamped `max(submittedAt, floor + 1)`; a null-attempt fact keeps its submission time.
- Every queue-derived consumer fact is stamped at least one millisecond after its message's enqueue timestamp, so it never sorts before the `webhook_enqueued` that produced it.
- A moved head keeps its identity: `workflow_review_classified{class:"moved_head"}` stores the claimed head in `claimed_head_sha` and the head actually checked out in `checked_out_head_sha`; `detail` is supplemental, and a 40-hex SHA there is still redacted.

### Bounded, and a cut is always stated

`ATTEMPT_MAX_EVENTS` is 512 total rows per attempt. Four rows are reserved for the `log_budget_exhausted` markers — one per `cut`: `events`, `chunks`, `backfill` and `handoff` — so ordinary events stop at 508 (`I8`). A marker is unique per attempt and `cut`, never masks another cut, and rides in the statement of the event it replaces (`I3`). `ATTEMPT_MAX_CHUNKS` caps `sandbox_output` at eight chunks of `CHUNK_MAX_BYTES`; `EVENT_DATA_MAX_BYTES` bounds each event's `data`. The budget is enforced inside the insert statement against committed rows, so two concurrent writers cannot both spend the same remaining capacity.

### One observer at the sandbox sink

Every container command goes through the handle `reviewAttemptSandbox` returns. `observeSandbox(handle, observe)` wraps that handle once with a transparent proxy over `provision`, `runCommand`, `runMarked`, `runDetached`, `takeRun` and `observeProcess`: same arguments, same result, the same error rethrown (`I6`). Each call emits exactly one `sandbox_command_finished` (`I9`); when the call is the one paid exec and carries `ExecStreamEvidence`, the same batch adds `sandbox_output`, `runner_milestone`, `sandbox_stream_notice`, `runner_fact` and one `runner_result`. `cleanupAttempt` records `sandbox_teardown`, and a successor's `revoke()` is recorded by `consumer_succession_probed`. `runDetached`, `takeRun`, `preempt` and `revoke` are forwarded untouched and record no command event of their own. A new command needs no emit point of its own.

`packages/runner`'s own deciding lines reach the record as data: `createSeatProgressReporter` in `packages/runner/src/runtime-omp.ts` carries the seat's resolved model chain in `review_progress`, and the Durable Object collects the bounded `facts`, `notices` and `result` inside `SandboxV1.execStreaming`.

### Redaction at two boundaries

- **The streamed paid exec** is redacted inside `SandboxV1` with the session's exact secret values and the secret shapes.
- **Buffered commands** are redacted on the Worker by the observer, where their raw bytes already arrive: a JSON line through `redactCompleteJsonLine` (`src/pipeline/redact.ts`, a leaf so the observer never imports the Durable Object), any other line through exact-value then shape redaction.
- Environment values are never recorded, only the names. Reserved keys are refused in `data`. A SHA identity skips the bare-hex shape only as a validated top-level scalar (`skipBareHex`); exact secrets still redact it (`I4`). One more exemption of the same kind covers the paid result: a top-level `sha256` under `runner_result.data` survives only as exactly 64 hexadecimal characters, because it is the Worker-generated digest of the paid exec's stdout; every other value, every other event and every nesting keep the redaction.

### Persistence is best-effort and bounded

`appendAttemptEvents` never throws. Its one deadline, `EVENT_WRITE_WAIT_MS`, starts at function entry and covers envelope and statement preparation as well as the D1 batch. A persistence fault — a write that fails, is abandoned, faults or never starts — is a durable fact first: one `side_store_fault` row with `store` `attempt_log`, itself an ordinary budgeted row, that preserves the `source` of the first valid envelope in the failed batch, so a reconcile-lane fault is the pair `(reconcile, side_store_fault)`, a webhook fault `(webhook, side_store_fault)`, a Check-lane fault `(check, side_store_fault)`, and likewise for every other source that writes through the store. The live-tail `attempt_log_persist_failed` warning stands alone only when that fault row itself cannot land. A batch refused whole by the envelope validator is not a persistence fault: no valid envelope exists to own a fault row, so the refusal is reported on the live tail alone and the call returns `0`.

- **The observer never persists on a command path.** Each observed call appends its batch to the attempt's buffer (`enqueueSandboxDiagnostics`) and returns. The `prepare` and `review` step callbacks drain it (`drainSandboxDiagnostics`) and return the batches as recorded step results, so a checkpoint replay still hands them over.
- **Every other emit point is fire-and-forget on the invocation's `waitUntil`.** The consumer gives each delivery invocation its own ordered queue and the webhook face gives each request one, shared by the route-gate refusal and `handleReviewJob`; the Workflow traces each `step.do` attempt through `tracedStep` on an ordered per-attempt queue with the invocation's `waitUntil`; each reconcile lane allocates one ordered tail per pass. No queue is module-global, so independent invocations never wait on one another, and a failed write never stops the next. Nothing on a review, command or paid-return path awaits a write.
- **The Workflow's `attempt-log` step is the one writer that awaits**, with one `EVENT_WRITE_WAIT_MS` budget per retained batch, and states a dropped batch durably with the `handoff` cut marker. It runs once, in the final `finally` after cleanup, so no diagnostic checkpoint precedes collect, publish, settlement, successor or cleanup, and its failure cannot change a domain outcome; the terminal fallback merges a leftover buffer with the retained handoff, so the prepare cut counters survive. One deliberate exception sits beside it: a retryable prepare failure leaves no recorded handoff to carry forward, so its drained diagnostics are written directly — bounded, best-effort, within `PREPARE_DIAGNOSTIC_BUDGET_MS` — before the step throws.
- **`workflow_settlement_finished` is an atomic self-guarded insert** (`appendSettlementFinished`): `kind` `unknown` lands only while no settlement row exists, a real outcome lands only while no real settlement row exists, and the replay-recovery row (`kind` `null`) lands once per lost settlement. A recorded recovery row fences only a late `unknown` original; a late `ok` or `budget-exhausted` original is not fenced by it, because that guard checks only for an existing real settlement row.

Retention is the fifteen-minute cron's `pruneAttemptEvents`: at most `PRUNE_BATCH_ROWS` rows older than `ATTEMPT_LOG_RETENTION_DAYS` per pass, oldest first, guarded so a fault never fails the cron. That is a throughput ceiling, not a retention guarantee: a sustained arrival rate above the pass ceiling leaves expired rows accumulating, so table size and the age of the oldest row must be monitored. `readAttemptEvents` and `readDeliveryEvents` are the read contract.

### The existing lines are classified, not rewritten

`deps.log` and `console` lines stay as supplemental live-tail output. Every review-pipeline log emit point is listed in the tracked emit-point inventory, `docs/specs/architecture/ai-dense-review-logging-emit-points.md`, and mapped to exactly one durable event or one live-tail-only exclusion from a closed set: `lane-ops`, `non-attempt`, `duplicated-detail`, `runner-stderr-tail`. The acceptance bar is that an attempt can be reconstructed from durable events alone (`I10`).

## Alternatives considered

**Stores (guide § Q2):**

- **A new R2 bucket.** A new resource and a binding in two config blocks, for records of a few hundred bytes that join the existing attempt tables.
- **The existing KV namespace.** No ordered range read with consistent listing and no multi-key write; an append-only stream per attempt does not fit.
- **Workers Logs alone.** Seven days, permission-bound history, and not queryable by attempt id from the product.
- **A second D1 database.** A second binding for one table that belongs beside the attempt tables.
- **Rewriting the roughly 275 existing log calls in place.** High regression churn for no reconstruction gain; the inventory classifies them instead.

**Capture designs (guide § Q3):**

- **Emit at each command call site.** About fifteen sites across two large files, each a chance to forget redaction or to await a write inside a decision branch, and each new command a chance to be missed.
- **Capture only the paid exec.** "All logs including container logs" means every container command of the attempt lifecycle.
- **Flush milestones or output to D1 from inside the Durable Object while the exec runs.** Puts a database dependency on the paid step's hot path and widens the Durable Object's contract for an eviction case no confirmed requirement asks for.
- **Capture on the Worker from raw `run.stdout` only.** Stdout is unredacted there and is the result carrier; one capture point misses every other command.
- **Record environment values.** They carry the installation token and provider keys; the names are enough to reconstruct what a command was given.
- **Await every write without a bound.** D1 allows a 30-second query; a degraded store could spend minutes of an attempt and change its outcome.
- **Emit a log line on stdout for correlation.** It would corrupt the paid result envelope.

## Consequences

- **Diagnostic evidence, never a metering source.** The event record reconstructs an attempt and nothing else. It does not count usage, feed billing or stand in for the aggregated record of `.agents/adr/implemented/architecture/2026-11-16-review-usage-is-aggregated.md`; a read of token facts is a `runner_token_usage` event, not an accounting input.
- **The retention duty is real.** D1 has no row TTL, so the cron's prune pass is the only bound on table growth; rows older than 30 days are deleted without an archive when the pass keeps up, and an investigation older than that has only the live tail.
- **No write latency on a command.** An observed command adds no store wait. The bounded waits are the `attempt-log` step (at most `EVENT_WRITE_WAIT_MS` per retained batch) and the prepare-failure path (`PREPARE_DIAGNOSTIC_BUDGET_MS`); every other write outlives its caller on `waitUntil`.
- **The inventory is a standing duty.** A new review-pipeline emit point joins the inventory in the change that adds it, a new cut kind reserves its own marker slot and lowers the ordinary cap by one, and a change to the envelope, an enum, a bound, the redaction rules or the retention period updates the spec and its tests in the same change.
- **Trace persistence is best-effort (I-000875, R17).** `waitUntil` keeps a queued write alive only as long as the platform honours it; a write cut short is a lost trace, never a changed outcome.
- **A step may be left started-only (I-000875, R18).** A platform timeout can leave `workflow_step_started` with no terminal event beside it.
- **Callers without a background sink are unprotected (I-000875, R19).** Nothing registers a direct caller's queued writes with `waitUntil`, so they can be cut off with the invocation.
- **A recovered settlement can degrade the durable kind (I-000875, R20).** Replay recovery may persist `workflow_settlement_finished` with `kind` `null` before a late original `unknown` event; the atomic guard then refuses that original. A late `ok` or `budget-exhausted` original still lands.
- **Cross-invocation order has a floor, not a lock (I-000875, R21).** The persisted clock floor orders invocations — the Workflow seeds its clock from it, and each reconcile lane reads it for every known-attempt fact — but an older in-flight write can still land after a newer one, a lane fact whose floor read times out or fails keeps its submission time, and equal timestamps fall back to the database id.
- **`side_store_fault` rows keep wall time (I-000875, R22).** They do not take the per-attempt logical timestamp.
- **An implicit clock owner can linger (I-000875, R23).** An implicit observer owner remains until the isolate ends, bounded by the attempts observed there.
- **Capture reasons are known values, not a closed enum (I-000875, R24).** `workflow_input_capture.reason` is the capture's actual reason string; the catalog lists the values the diff capture names without enforcing them.
- **The command buffer is attempt-keyed and assumes serialized callbacks (I-000875, QC3-05).** A drain removes every buffered batch for one attempt, so overlapping callbacks or invocations for one attempt are not supported: one can take or discard another's evidence, and a late callback can buffer after the drain with no consumer for its handoff.
- **The prune pass is a throughput ceiling (I-000875, QC3-06).** One 5 000-row pass every 15 minutes can fall behind a sustained arrival rate; expired rows then accumulate and the oldest retained row keeps aging.
- **Diagnostic aggregate sizing was not re-measured (I-000875, QC2-6).** `DIAGNOSTIC_TOTAL_MAX_BYTES` and the 1 MiB step-result bound were set at design time; no measurement on this branch shows how often real diagnostics reach them.
- **Evidence held by the sandbox Durable Object is lost with it.** An eviction or unreachable Object before the paid exec returns leaves `evidence_status: "unavailable"`; nothing is flushed while the exec runs. A buffered command whose reply is lost carries no output evidence.
