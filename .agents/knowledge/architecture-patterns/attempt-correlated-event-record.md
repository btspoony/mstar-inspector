---
module: review attempt event record
date: 2026-12-06
last_updated: 2026-12-07
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - "Reconstructing what one attempt or job did across several execution planes (webhook, queue, workflow, container)"
  - "Several writers must contribute ordered facts to one durable record for one entity"
  - "Diagnostic persistence would otherwise compete with a paid or externally bounded execution"
tags:
  - observability
  - attempt-correlation
  - event-record
  - durable-log
  - bounded-evidence
  - redaction
related_components:
  - src/contracts/log-event.ts
  - src/store/attempt-log-store.ts
  - src/pipeline/sandbox-observer.ts
  - src/pipeline/sandbox.ts
  - src/workflow/review.ts
---

# One attempt, one ordered, closed event record

## Context

A review attempt crosses a webhook face, a queue consumer, a Cloudflare Workflow and a container. The
question after a bad attempt is never "which table has the answer"; it is "what did *this* attempt
do, in what order, and which step decided against it". The durable tables hold outcomes — admitted,
settled, concluded — and the raw text lived only in a permission-bound live tail with a short
retention window. Neither reconstructs an attempt, and the container's own side of the story is
exactly the part that was discarded.

Three pressures make the naive answer wrong:

- **Joining by time or a business key is inference.** Attempts share a head SHA and can be
  re-triggered, so "the row written around then" is a guess. See
  [`durable-facts-not-inference.md`](../best-practices/durable-facts-not-inference.md).
- **Observability that awaits the store can change the outcome it observes.** A slow or degraded
  store spends the paid step's deadline; a thrown write fails a delivery that otherwise succeeded.
- **Unbounded text inside a bounded window erases its own cause.** A tail keeps the end, so a cause
  that loses the race disappears. See
  [`bounded-failure-text-in-a-log-tail.md`](../best-practices/bounded-failure-text-in-a-log-tail.md).

The pattern that replaced guesswork: one correlation identity, one monotonic clock per attempt, a
closed envelope and catalog, a single transparent capture point, best-effort persistence off the
decision path, a record whose cuts are always stated, and redaction at the first boundary the bytes
cross. The current contract lives in
[`docs/specs/architecture/ai-dense-review-logging.md`](../../../docs/specs/architecture/ai-dense-review-logging.md);
this page carries the transferable method.

## Guidance

### 1. One correlation identity, present before the first fact

`attempt_id` is the key; `delivery_key` (the queue payload's identity) and `workflow_instance` (equal
to the attempt id, because the instance is created with it) ride beside it. Facts that precede the
attempt id — the enqueue, a guard-held delivery's admission decision — are written with the delivery
key and `attempt_id: null`, never with a fabricated id.

The write that creates the attempt binds those earlier rows in the same batch: `consumer_handoff_created`
is the one writer that passes `backfillDeliveryKey: true`, so pre-admission rows become attempt rows
atomically, oldest first within remaining capacity, with excess converted into a stated `backfill`
cut. Reads then need one key: `readAttemptEvents` selects the attempt's rows plus its still-unbound
delivery rows in one query, and `readDeliveryEvents` covers deliveries that never get an attempt.

The rule: **a fact is never left reachable only by timestamp or by a key that can be re-triggered.**
A terminal conclusion needs attempt-owned proof, not a head match — see
[`conclusion-needs-attempt-owned-proof.md`](../best-practices/conclusion-needs-attempt-owned-proof.md).

### 2. One logical clock per attempt, stamped at submission

The next stamp is `max(Date.now(), last issued + 1)` (`nextAttemptEventMs`), so facts submitted in
causal order carry strictly increasing timestamps even when two writers land in the same millisecond
or the wall clock is frozen. Two boundaries refine it:

- A queue-derived consumer fact is stamped `max(now, enqueue instant + 1)` so it is never older than
  the message that caused it, even in the same millisecond.
- A Workflow or reconcile-lane fact with a known attempt id is stamped
  `max(submittedAt, persistedFloor + 1)` after one bounded read of `readAttemptEventClock`.

The Workflow owns the clock for its attempt (`acquireAttemptEventClock` seeds it from the persisted
floor, `releaseAttemptEventClock` runs after the trace tail drains). Lanes read the floor and do not
own it. The database `id` breaks the remaining ties, and the store's write time is never used: it
orders by latency, not by causality. The floor is a floor, not a lock — an older in-flight write can
still land after a newer one, and a lane whose floor read fails keeps its submission time.

### 3. Closed envelope, closed catalog, complete inventory

The envelope has a fixed key set and closed enums: an unknown key, an unknown enum member, a negative
or non-integer duration and an oversized `data` object are rejected before storage
(`src/contracts/log-event.ts`). Values read from the container are string data under `data` and never
select an envelope enum. `source` is chosen by the emit point and preserved by the writer, so a fault
row keeps the lane that caused it.

The catalog is closed too, and every pre-existing log call is classified rather than rewritten: a
tracked inventory maps each review-pipeline emit point to exactly one durable event or one named
live-tail-only exclusion (`lane-ops`, `non-attempt`, `duplicated-detail`, `runner-stderr-tail`). A
side-effect fact keeps its own class instead of entering a failure partition — the reasoning is in
[`continuation-events-outside-the-failure-partition.md`](../best-practices/continuation-events-outside-the-failure-partition.md).

Membership is a standing duty, not a one-time migration: a new emit point joins the inventory in the
change that adds it, and a new cut kind reserves its own marker slot in the same change.

### 4. One transparent capture point at the sink

Every container command of the attempt goes through one handle (`reviewAttemptSandbox`).
`observeSandbox` wraps that handle once with a transparent proxy over `provision`, `runCommand` and
`runMarked`: the arguments are forwarded unchanged, the result returned unchanged, and the same error
rethrown. Each call emits exactly one `sandbox_command_finished`; when the call is the one paid exec
and carries `ExecStreamEvidence`, the same batch adds the stream, milestone, notice, fact and result
events.

This is the difference between "about fifteen call sites, each a chance to forget redaction or to
await a write inside a decision branch" and one place that cannot be forgotten. A new command needs
no emit point of its own, and the observer records only what the sink already holds: the command
head, the cwd, the environment variable *names*, the byte counts and the bounded tails.

### 5. Persistence is best-effort and off the decision path

The writer never throws. `appendAttemptEvents` has one deadline (`EVENT_WRITE_WAIT_MS`) counted from
function entry that covers envelope and statement preparation as well as the D1 batch, and returns
the number of rows written. A persistence fault is a durable fact first: one `side_store_fault` row
with `store: attempt_log`, `op: write`, preserving the emitting source.

The observer never persists on a command path. Each observed call appends one batch to the attempt's
in-memory buffer (`enqueueSandboxDiagnostics`) and returns; the `prepare` and `review` step callbacks
drain it (`drainSandboxDiagnostics`) into their recorded step results, so a checkpoint replay still
hands the batches over and the handoff is never process-local.

Every other live path is fire-and-forget on an invocation-owned ordered queue registered with
`waitUntil`: one queue per delivery invocation, one per webhook request, one per Workflow attempt,
one per reconcile pass. The queue is never module-global, a failed write never stops the next, and
nothing on the command, paid-return or review path awaits. The single writer that may await is the
dedicated `attempt-log` step, once, after the domain work, with one deadline per retained batch.

The invariant is the one to design around: **logging cannot change a review** — same args, same
result, same error, unchanged deadline, unchanged publication. `waitUntil` is best-effort, so the
honest residual is that a lost write is a lost diagnostic, never a changed outcome.

### 6. Bound the record, and state every cut

Per attempt: `ATTEMPT_MAX_EVENTS` (512) total rows including markers, with four slots reserved for
the `log_budget_exhausted` markers, so ordinary events stop at 508; `ATTEMPT_MAX_CHUNKS` (8) chunks of
`CHUNK_MAX_BYTES`; `EVENT_DATA_MAX_BYTES` (8 KiB) per `data`. The budget is enforced inside the
insert statement against committed rows, so two concurrent writers cannot both spend the same
capacity.

A cut is always stated: one marker per attempt and `cut` kind (`events`, `chunks`, `backfill`,
`handoff`), written in the statement of the event it replaces, so one cut never masks another. Counts
and limits travel in the marker.

Truncation metadata must be measurable, not asserted. Keep `bytes_total` beside `bytes_kept` and
derive `truncated`; a redacted segment credits the original bytes it stands for, never the redacted
text's length, so redaction can neither inflate nor deflate the accounting. The one insert that is
measured against bound rows alone is the handoff bind itself, because the backlog it is about to bind
must not spend the budget it measures — the same principle as
[`own-output-in-own-budget.md`](../logic-errors/own-output-in-own-budget.md).

### 7. Redact at the first boundary the bytes cross, and keep the exemption narrow

There are two boundaries, one per transport:

- **The streamed paid exec** is redacted inside the Durable Object (`SandboxV1.execStreaming`) with
  the session's exact secret values and the secret shapes, before anything leaves the container.
- **Buffered commands** are redacted by the observer on the Worker, where the raw bytes already
  arrive. A line that starts as JSON is decoded first (`redactCompleteJsonLine`, a leaf in
  `src/pipeline/redact.ts`) so a credential escaped inside an object key cannot survive; other lines
  take exact-value then shape redaction. A line that cannot be proven clean is replaced by the
  empty string in the retained tail; no marker is emitted, so an empty retained line is a
  refused-redaction drop, not program output.

Environment values are never recorded, only their names. Reserved keys are refused in `data`. The
only exemptions are narrow and validated: a top-level SHA identity scalar of exactly 40 or 64 hex
characters, and the result digest under `runner_result.data` of exactly 64 hex characters. Exact
secrets still redact them, no nested value inherits the exemption, and every other event keeps the
normal shape redaction. The streaming half of this rule is developed in
[`paid-exec-streaming-observability.md`](../best-practices/paid-exec-streaming-observability.md).

### 8. Match every read with an index that can serve it

The attempt read indexes on `(attempt_id, ts_ms, id)`. The delivery read is unrestricted
(`WHERE delivery_key = ?`), so it needs the full `(delivery_key, ts_ms, id)` index: a partial index
over `attempt_id IS NULL` cannot serve it, because SQLite only uses a partial index when the query's
predicate implies the index's. A partial index is a twin of the broader one, not a replacement; the
planner-proof discipline is in
[`hot-path-performance-contract-proofs.md`](../best-practices/hot-path-performance-contract-proofs.md)
§7.

### 9. Project native access without creating a second ledger

Keep the durable ledger canonical and treat native logs as a supplemental access projection. Emit
structured objects rather than pre-serialized JSON so the platform can index fields, but mirror only a
compact allowlist of correlation and filtering fields. Dispatch the canonical batch first, then mirror
best-effort under the same deadline; a missing mirror is not a missing durable event, and native
retention never replaces ledger retention.

Use `attempt_id` as the cross-surface key, keep the Workflow instance id equal to the attempt UUID, and
leave pre-attempt facts reachable by `delivery_key` until backfill binds them. Keep the Worker and
Container boundary explicit: sanitized runner stderr is forwarded to Workers Logs, while Container logs
cover the container application's own output and are not the transport for piped `exec()` streams.

Investigate in evidence order: Workflow instance history → Workers Logs projection → D1 Console ledger
→ Queues or Containers as needed. This narrows the canonical query without pretending the short-lived
projection is complete. The exact allowlist, retention and boundaries belong in the
[projection spec](../../../docs/specs/architecture/ai-dense-review-logging.md#cloudflare-native-projection);
the access decision and rejected alternatives belong in the
[implemented ADR](../../adr/implemented/architecture/2026-12-06-cloudflare-native-log-access.md).

## Why This Matters

Observability work fails in two ways that pass their tests. The first is changing the thing it
observes: an awaited write on a deadline, a throw that fails a delivery, a retry that re-runs a paid
step. The second is storing a plausible narrative instead of an observed fact: an inferred provider,
a zero for an unread value, a cut presented as completeness.

The record is only as useful as its honesty rules:

- `null` means not observed; it is never replaced by `0`, an empty string or a missing key.
- A cut is stated with its limit and its count.
- A container-read string is data, never a classification.
- A persistence failure is itself a durable fact, not silence.
- Settlement stays owned by the settlement replayer
  ([record](../../adr/implemented/architecture/2026-12-02-settlement-replayer-contract.md),
  [projection](../../adr/implemented/architecture/2026-12-02-pending-unknown-settlement-is-a-projection.md));
  an event is evidence, never a state transition or a metering input.

With those rules the acceptance bar is checkable: an attempt can be reconstructed from durable
events alone. Without them, every investigation depends on the live tail that may be unreadable, may
have rolled, and cannot be joined by attempt — the failure examined in
[`paid-review-unknown-settlement.md`](../runtime-errors/paid-review-unknown-settlement.md).

The costs are real and belong in the design, not only in the incident: retention is a prune
throughput ceiling rather than a guarantee, container-held evidence is lost with an eviction, and
`waitUntil` can be cut off with the invocation.

## When to Apply

- A system must answer "what did this attempt do?" across two or more execution planes.
- Adding a writer, lane or emit point to an existing attempt record.
- Observing a paid or externally bounded process without altering its outcome.
- Choosing what to do when bounded storage forces truncation.
- Deciding whether a legacy log line is durable evidence or a live-tail detail.

## Examples

### Before

Scattered call sites, a timestamp join, and a write on the decision path:

```ts
// one of many call sites; the fact carries no attempt identity, and the store
// is awaited inside the command that decides the outcome
try {
  const diff = await runCommand("git diff");
  deps.log.info(`diff captured: ${diff.length} bytes`);
} catch (err) {
  await db.insert("events", { ts: Date.now(), message: `clone failed: ${err}` });
}
```

### After

One capture point, one batch per command, and persistence outside the decision:

```ts
// the sink is wrapped once; every command of the attempt is observed there
const handle = observeSandbox(await reviewAttemptSandbox(deps, attempt), observe);

// the observer enqueues one stamped batch per command and returns; nothing awaits
enqueueSandboxDiagnostics(attempt.id, [
  buildAttemptEvent({ source: "sandbox", event: "sandbox_command_finished", ... }),
]);

// a queue-derived fact is never older than the message that caused it
const ts = Math.max(Date.now(), message.timestamp.getTime() + 1);
```

## Landed implementation and sources

| Concern | Symbol / path |
|---|---|
| Envelope, enums, bounds, validator | `src/contracts/log-event.ts` (`LOG_EVENT_VERSION`, `AttemptEventName`, `ATTEMPT_EVENT_SOURCES`, `buildAttemptEvent`) |
| Writer, guarded settlement insert, readers, prune | `src/store/attempt-log-store.ts` (`appendAttemptEvents`, `appendSettlementFinished`, `readAttemptEvents`, `readDeliveryEvents`, `pruneAttemptEvents`) |
| Observer, diagnostic buffer, shared clock | `src/pipeline/sandbox-observer.ts` (`observeSandbox`, `enqueueSandboxDiagnostics`, `drainSandboxDiagnostics`, `nextAttemptEventMs`, `acquireAttemptEventClock`, `readAttemptEventClock`, `releaseAttemptEventClock`) |
| Sandbox sink and evidence shape | `src/pipeline/review-attempt.ts` (`reviewAttemptSandbox`), `src/pipeline/sandbox.ts` (`ExecStreamEvidence`, `ResultSummary`) |
| Workflow trace queue, step-result handoff, `attempt-log` step | `src/workflow/review.ts` (`tracedStep`, `boundPhaseStepResult`, `PhaseStepResult`) |
| Table and indexes | `migrations/0140_review_attempt_events.sql`, `migrations/0141_review_attempt_events_delivery_index.sql` |
| Contract and inventory | `docs/specs/architecture/ai-dense-review-logging.md`, `docs/specs/architecture/ai-dense-review-logging-emit-points.md` |
| Decision record | `.agents/adr/implemented/architecture/2026-12-06-durable-attempt-log-contract.md` |
| Proof tests | `tests/contracts/log-event.test.ts`, `tests/store/attempt-log-store.test.ts`, `tests/pipeline/sandbox-observer.test.ts`, `tests/pipeline/attempt-log-reconstruction.test.ts` |

Related knowledge: streaming capture and redaction in
[`paid-exec-streaming-observability.md`](../best-practices/paid-exec-streaming-observability.md);
durable facts over inference in
[`durable-facts-not-inference.md`](../best-practices/durable-facts-not-inference.md); bounded producer
text in [`bounded-failure-text-in-a-log-tail.md`](../best-practices/bounded-failure-text-in-a-log-tail.md);
attempt-owned terminal proof in
[`conclusion-needs-attempt-owned-proof.md`](../best-practices/conclusion-needs-attempt-owned-proof.md).
