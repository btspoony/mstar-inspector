---
module: review settlement (paid review step)
date: 2026-12-03
problem_type: runtime_error
category: runtime-errors
severity: high
symptoms:
  - "A pull request's review Workflow instance shows `WorkflowInternalError` on the `review` step with no second attempt"
  - "No `review_failures` row appears, the Check stays open, `review_inflight` keeps the row, and the attempt's container is not destroyed"
  - "A re-triggered review is refused admission as `pr-held` even though the lease's `expires_at` has passed"
  - "The pending-settlement block on the pull-request failures surface lists the attempt with its observation, attempt id, launch/deadline/eligible instants and whether capacity is still held"
root_cause: "The settled class is `terminal-unknown`: a zero-retry paid step threw an unclassified error, so the launch row stays `launched` with no outcome and no returned runner; that fence deliberately settles with observation only and lets the lost-reply sweep end it after `deadline_ms + review.lostReply.settle_ms`."
resolution_type: workflow_improvement
related_components:
  - workflow
  - review-attempt-settlement
  - inflight-store
  - route-reconcile
  - dashboard
  - cloudflare-workers-observability
tags:
  - paid-step
  - unknown-settlement
  - lost-reply
  - capacity-hold
  - observability
  - d1
---

# Paid review unknown outcome: the zero-retry step, the held slot and the lost-reply clock

## Problem

A review attempt's paid `review` step throws `WorkflowInternalError`. `review` declares `retries: { limit: 0 }` (`src/workflow/review.ts`), so the first attempt leaves the step and reaches settlement, where the launch row reading `launched` with `result_outcome IS NULL` and no returned runner makes the outcome unobservable. The settlement answers `terminal-unknown`: it records the observation and stops. The pull request's capacity slot then stays held past its admission lease until the lost-reply sweep settles the row, a whole post-deadline window later.

## Symptoms

- Workflow instance history shows `WorkflowInternalError` on `review`, with the delivery plus zero retries — there is no second attempt to read.
- No `review_failures` row, no Check conclusion, no launch release and no container destruction: the settlement's class is recorded, not concluded.
- A re-triggered review is refused admission (`pr-held`, `heldExpired: true`) even after `review_inflight.expires_at` has passed, because the hold is not the lease.
- The pull-request failures surface carries a pending-settlement block for the attempt: attempt id, observation code/cause/message, launch instant, `deadline_ms`, the settlement-eligible instant (`deadline_ms` + the settle window), an estimate marker when that window could not be read, and whether capacity is still held.
- The only free-text trace is the `review_unresolved` warning, which lives in Worker logs — and those are routinely unreachable (see below).

## What Didn't Work

- **Waiting for a step retry.** `review` is `limit: 0`; only `prepare`, `collect` and `publish` inherit the platform default (5 retries) and only for unclassified throws. A throw inside `review` is single-attempt by declaration.
- **Reading `review_failures` as proof of the failure.** This class writes no failure row before the lost-reply lane; an empty table is the expected state, not a missing write.
- **Retriggering immediately.** Admission refuses while the paid state is unknown, because the hold predicate is not `expires_at`:
  `PAID_STATE_UNKNOWN` = `review_launches` row with `state = 'launched'` and `result_outcome IS NULL` (`src/store/inflight-store.ts`).
- **Treating lease expiry as release.** TTL ends only the lease-based hold. An `owned-by-cleanup` row whose abandoned launch is still activated and unrevoked proves nothing either, so it holds capacity too.
- **Assuming one qualifying sweep settles it.** Eligibility (past `deadline_ms + settle window`) only admits the row: each pass selects at most `ROUTE_RECOVERY_LIMIT` (25) rows per family, and a fault in the selector skips the whole lane for that pass.
- **Querying Worker custom logs first.** The telemetry query endpoint (`POST /accounts/{account_id}/workers/observability/telemetry/query`) documents `Observability Write` / `Workers Observability Write`; Wrangler's OAuth login does not carry them, so `403 Forbidden` is the permission boundary, not missing logging. Workers Logs retain at most 7 days, `wrangler tail` is live-only, and no Logpush or Tail Worker is configured.

## Solution

Read the incident through the settlement contract instead of the failure table, and let the lane do the settling.

1. **Classify from the durable rows.** `settleAttemptFailure` tests, in order: the `moved-head` skip, the sealed-set guard, the paid-state fence (`launchVerdict` + `PhaseFailure.runnerReturned`), and only then the typed record. A `launched` row with no outcome and no returned runner is `terminal-unknown` whatever record exists — even a budget stop.
2. **Let settlement record the observation only.** The unobservable branch records `attemptObservation` (`code`, sanitized `message`, clamped `cause`) onto the attempt handoff, emits one `review_unresolved` warn naming the launch verdict, and returns `{ kind: "unknown" }`. It writes no failure row, concludes no Check, releases nothing and destroys nothing; the Workflow instance completes with that answer.
3. **Predict the settlement instant.** The row is eligible at `deadline_ms + review.lostReply.settle_ms`: setting key `review.lostReply.settle_ms`, default `900000`, accepted range `180000..3600000`. The window is read once per pass, never cached, so an operator change applies to the next sweep and never moves a live child's stop earlier. An absent row means the default; a malformed, untrusted or unreadable value also means the default, flagged `degraded`.
4. **Watch the lane, not a single pass.** The `*/15` pass calls `settleLostReplies`, which selects at most 25 candidates. Per row it batches the guarded failure record, the launch move and the inflight expiry, then lands the settlement effects (Check, teardown). A pass that did not settle the row never revokes its launch — that would retire the attempt and lose the container's stop proof — and a lost observation read does not gate the release: the release stands and the incomplete-settlement lane owes the record.

```text
eligible  : now - review.lostReply.settle_ms >= deadline_ms
pending   : handoff.settling_ms IS NOT NULL AND settled_ms IS NULL
            AND launch.state = 'launched' AND launch.result_outcome IS NULL
hold      : inflight.expires_at > now OR launched-without-outcome
```

5. **Read the operator surfaces in evidence order.** Workflow instance history → the D1 handoff observation (`review_attempt_handoffs.payload_json.$.attemptObservation`) → the `review_failures` row after settlement → the pending-settlement block. The pending projection is a read model over durable rows, shipped as `listPullRequestFailures`'s fourth batch statement (`pendingUnknownSettlementsSql` in `src/dashboard/apps-store.ts`) and bound to the `targetId` recorded on the handoff payload at admission — never the current App/repository identity. A legacy payload with no `targetId` joins no target and is excluded under every scope instead of being guessed into one.
6. **Only then reach for logs.** A dedicated token carrying the documented permission, or a durable export (Logpush or a Tail Worker), is a separate production change; neither is implied by the incident.

## Reading the streamed evidence

A paid attempt that ends without a returned runner still leaves a stream from the exec. Read it as evidence about the process, never as the settlement verdict.

| Channel | What it proves | What it does not prove |
|---------|----------------|-----------------------|
| `runner_heartbeat` | the paid process was alive at the last beat | that the model was producing anything |
| `runner_progress` | the runner reported a stage or model step | that the run will finish; a quiet stretch is not a wedge |
| `runner_stderr` | what the child wrote to its error stream | that the child stopped |
| `runner_fatal` | the runner declared its own fatal exit | the settlement class — that stays the launch verdict's answer |
| `runner_exec_lost` | the host lost the exec reply or its output stream | that the child died |
| `recent_stderr` | the bounded stderr tail attached to the attempt record | the full run |

- **`Network connection lost` is a transport observation, not a root cause.** It names where the reply channel broke between host and container, not what the paid process did. Record it as the observation it is; the class remains `terminal-unknown` until a launch fact says otherwise.
- **Liveness is not progress, and silence is not a wedge.** A beating heartbeat beside a quiet `runner_progress` is a running attempt. Declaring a wedged call belongs to the watchdog, not to an operator reading a gap in progress events.
- **No streamed channel releases capacity or destroys a container.** Only the retention proofs `retained` and `no-paid-work` authorise teardown (`RetentionProof` in `src/pipeline/sandbox.ts`); a lost reply, an output-stream error, a timeout, a fatal event or a DO restart proves nothing about whether the child stopped.
- **The stream expires; the durable rows do not.** Capture the last heartbeat instant, the fatal text and the stderr tail in the incident note while the incident is open: Worker logs retain at most 7 days and `wrangler tail` is live-only, while the Workflow history and the handoff observation stay readable.

## Why This Works

The hold is the safety rule, not a leak. When the paid exec's outcome is unobservable, the paid child may still be running; releasing the slot would admit a second paid run against the same pull request and risk paying twice, and destroying the container would discard the only proof that it stopped. Deferring every effect to the lost-reply window is what keeps the attempt retryable and its teardown provable while the paid state is unknown.

Recording the observation without a failure row is the same rule applied to evidence: a failure row is the durable terminal record the publication and Check paths act on, so writing one from an unobservable paid outcome would publish a conclusion the system cannot prove. The observation lives on the handoff, which is exactly what the pending projection reads before terminalization, so operators see the pending state without the system pretending to know more.

The clock is anchored on the attempt's frozen `deadline_ms` because the deadline already contains the runner budget and kill grace. Measuring from the deadline keeps the post-deadline grace independent of admission-time scheduling, and reading the window per pass keeps the sweep correct after an operator change.

## Prevention

- On a review incident, check the launch row's verdict first. A `launched` row with no outcome means "wait for the settlement instant", not "retry"; name the instant (`deadline_ms + settle window`, UTC) in the incident note.
- Keep new paid steps at `retries: { limit: 0 }` and route unclassified throws through the same fence. A retry of an ambiguous paid outcome is a double-charge, not a recovery.
- Treat capacity as held while `PAID_STATE_UNKNOWN` matches, or while an `owned-by-cleanup` launch is activated and unrevoked — for admission decisions, `expires_at` alone is not the answer.
- Configure log access before the next incident: an account-scoped token with the query permission or a durable export. Workers Logs expire after at most 7 days, so capture the Workflow history and handoff observation during the incident.
- Regression checks worth keeping: a launched row with no outcome and no returned runner settles as unknown and keeps the hold; the lost-reply selector never settles a row before `deadline_ms + window`; the pending projection excludes a payload without `targetId` under every scope.
