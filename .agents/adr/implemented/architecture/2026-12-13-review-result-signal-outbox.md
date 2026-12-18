# ADR: Review results leave Inspector through a trigger-owned outbox and one bounded sender
Status: implemented — migration `0167_review_signal_outbox.sql`, the three capture triggers, the version bindings, the `review-result/v1` sender lane and the settings-gated seven-day backfill are the standing review-result monitoring contract
Spec: docs/specs/architecture/review-result-signals.md § Terminal facts and the outbox, docs/specs/architecture/review-result-signals.md § Version capture, docs/specs/architecture/review-result-signals.md § Sender acknowledgement and backoff, docs/specs/architecture/review-result-signals.md § Seven-day backfill, docs/specs/architecture/review-result-signals.md § Operator settings

## Problem

An external monitoring consumer needs to know when a review's outcome becomes
terminal — a failure settled, a success settled, a settlement dead-lettered, a
delivery refused before any attempt — with enough identity to file one incident
per product, cause and build. Inspector already records those facts durably, but
only inside `review_attempt_handoffs` and `review_failures`, which the monitoring
consumer never reads, and no lane sent them anywhere.

Three properties were non-negotiable:

- **Atomic with the fact.** A signal must exist the instant the terminal fact is
  durable. A crash between "settle" and "enqueue a signal" must be impossible,
  because a lost terminal fact is a missed incident and a settlement happens on
  the review's critical path.
- **No free text, no tenant data beyond an allowed reference.** The monitoring
  consumer must own every human-readable sentence; Inspector may send only closed
  enums and shape-checked identifiers.
- **Idempotent and bounded in both directions.** A settlement can be replayed, a
  sender can retry, and a seven-day backfill must not duplicate a signal the live
  path already wrote nor replay a review.

## Decision

**The database writes the outbox row, not the settlement code.** Three triggers in
`0167_review_signal_outbox.sql` insert exactly one `review_signal_outbox` row when
an attempt reaches a terminal settlement, when a settlement is dead-lettered, and
when an unowned failure row is inserted. Every settlement path — live, recovery
replayer, adoption expiry, dead letter — therefore lands a signal without knowing
that signals exist, and a future path cannot forget one. The triggers may only
write literals, `COALESCE`s with constant defaults and `NOT NULL` source columns,
so a trigger can never roll back the settlement that fired it; a malformed source
row is refused by the sender instead.

**The row is a snapshot.** Cause, stage, owner, repository, PR number, head sha,
the two instants and the version are copied into the outbox. A sender that read
them through a join would silently lose the cause once a retention runbook
deletes the failure rows, and would re-read `payload_json` on every retry. Rows
are never deleted: `sent` and `failed` are the replay source and the audit trail.

**The terminal outcome is read from the attempt's own record, never from a stray row.** The
settlement-record selection mirrors `SETTLEMENT_RECORD_EXISTS`, including the
attribution-excluded stages (`recheck`, `usage`, `rate-limit`), and cause, stage
and head all read the same selected row. A publication-only success therefore
emits `cause`/`stage` NULL rather than inheriting a non-fatal row; a degraded
publication — whose `<attemptId>:parse` row is durable before it settles with
`publication` — emits a FAILURE with that row's code and stage, snapshotted at
settlement because the later `degraded_published` reclassify runs after the
trigger. A dead letter with no attributable row carries the closed
`review.internal.unclassified` cause so it stays postable, and its stamps are
clamped to the handoff's `created_ms` so second-precision `julianday('now')` can
never record before the attempt. The success pass excludes any handoff that
carries its own failure evidence, so a later failed attempt on an
already-backfilled pull request is never stolen.

**The version is the build that ran the attempt.** `app_version` is bound by the
statement that creates the fact (`reserveAttemptHandoff`, `createFailureStore`),
not by the build that happens to settle it, and not from the deployment. A
pre-0167 row and every backfilled signal read `unknown`; nothing is inferred from
a deploy date, and staging and production legitimately share one version group
until the package version moves.

**One sender, queue acknowledgement.** The `*/15` sweep's signal lane enqueues
each due row as the raw `review-result/v1` JSON body onto the optional Cloudflare
Queue producer (`REVIEW_SIGNAL_QUEUE`; staging `review-signal-queue`, production
`review-signal-queue-production`) in `sendBatch` chunks of at most 100 messages.
A resolved `sendBatch` is the enqueue acknowledgement; a rejected chunk takes one
bounded exponential backoff step capped at six hours, and the attempt cap files
`exhausted`. Every transition is a guarded `UPDATE … WHERE state = 'pending'`, so
overlapping sweeps cannot rewrite a resolved row. The lane is warn-only: it never
changes `runSweep`'s result, a review outcome or a settlement, and it never logs
row values or driver text unredacted.

**Backfill is the same outbox, filled from durable facts.** Three bounded
statements select settled failures, the successes of pull requests that carry a
backfilled failure, and unowned pre-attempt failures from inside the authorized
window. Each is `INSERT OR IGNORE` on the outbox primary key and carries a
`NOT EXISTS` on the same event id. That second guard is the one deviation from the
first draft of the design: without it the `LIMIT cap` re-selects the already
written head on every pass and the backlog never drains, so "bounded" and
"resumable" could not both hold. The success pass is restricted to pull requests
with a backfilled failure so a seven-day window does not emit one signal per
successful review, and `maintenance_deferred` rows are excluded because they
already have their own lane.

**An id outside the wire charset is derived, not dropped.** A halt row written without a comment
id names itself with a JSON delivery key, whose quotes and brackets the wire
charset forbids. That id is sent as `rf-sha256:<64 lowercase hex>` — SHA-256 of
the original outbox id — so the signal survives with a stable, collision-resistant
key. Valid ids are sent unchanged.

**The lane is off unless bound.** The optional `REVIEW_SIGNAL_QUEUE` producer
binding must be present. Absent (for example a self-hosted deployment that
removed the producer entry), the outbox simply accumulates; a self-hosted
deployment that keeps the top-level entry must create `review-signal-queue` or
remove the entry. The five `review.signal.*` settings bound the sender and gate
the backfill; an untrusted or unreadable read answers the documented defaults
with `degraded: true` and the backfill OFF.

## Alternatives considered

- **A companion statement added to every settlement batch.** The signal write would
  live at `markAttemptSettled`, `landFailureEffect`, `settleAttemptIfDischarged`,
  `settlementStatementIfDischarged` and their external batch callers. Every future
  settlement path could forget it, and the review's critical path would carry a new
  obligation per call site. The trigger is one write point the database cannot skip.
- **A join at send time instead of a snapshot.** Saves nine columns and loses the
  cause the moment retention deletes the failure row, and re-reads the payload on
  every retry. Rejected: the sender must be self-sufficient.
- **A second code path for backfill.** Reusing the outbox keeps one row shape, one
  sender, one idempotency key and one acknowledgement contract. A separate
  "historical" path would need its own dedupe against the live path.
- **Success signals for every successful review in the window.** One signal per
  merge, most of which recover nothing, and a Linear write per signal. Restricting
  successes to pull requests with a backfilled failure keeps the window honest.
- **Log-derived version inference (nearest Cloudflare deployment before
  `occurred_at`).** Not recorded, not reliable, and would attribute a settlement to
  the wrong build. The version column on the fact's own row is the honest answer.
- **Hashing the repository instead of sending `owner/repo#n`.** The stricter
  boundary the standing ADR assumed. The owner confirmed on 2026-12-13 that the
  reference, a head-sha prefix, the environment and a receiver-built GitHub link
  may enter the monitoring consumer and Linear; the shape-checked repository
  field is the result.

## Consequences

- **At-least-once, not exactly once.** A settled row can be enqueued twice (a
  sweep retried after a lost acknowledgement); the consumer's derived `event_id`
  makes the second a `noop`. A queue message followed by a consumer failure is an
  operator replay, the same residual window the v2 alert path has.
- **D1 `meta.changes` counts trigger-written rows.** A one-row settlement update
  that also inserts an outbox row reports `2`. The settlement writers therefore
  read their receipt from `RETURNING`, never from an exact count; any future
  exact-count guard on a trigger-bearing statement is wrong on D1.
- **One incident per product + cause + version.** A staging and a production
  deployment on the same package version share one Issue — the cross-environment
  aggregation the owner asked for, with that caveat stated.
- **The receiver must be at or past its rollback floor before signals flow.** A
  v4 row that reaches a pre-floor ledger stalls `claimNext`; the receiver's P1
  change exists for exactly that reason.
- **A halted delivery's event id is a hash, not its row id.** An operator reading
  the outbox sees the derived id for that one shape; the receiver never renders
  `event_id`, so no human-facing text changes.
- **Rollback is code, never schema.** The migration is forward-only; a rollback is
  the pre-0167 binary over the kept schema, which leaves the outbox untouched and
  stops adding rows.
- **Pre-0167 dead letters stay unbackfilled.** `review_attempt_handoffs` carries
  no immutable dead-letter timestamp, so on 2026-12-13 the owner accepted and
  disclosed the one-time transition gap rather than adding a fourth backfill
  statement, a new timestamp column or an inferred historical instant: dead
  letters that landed before `0167` inside the initial seven-day window remain
  unbackfilled, while post-`0167` dead letters are captured live by
  `review_signal_on_settlement_dead_letter`
  ([review-result-signals.md § Seven-day backfill](../../../../docs/specs/architecture/review-result-signals.md#seven-day-backfill)).
