---
module: review succession (inflight admission)
date: 2026-12-06
problem_type: best_practice
category: best-practices
severity: high
applies_when:
  - A successor or retry is gated by a lease, TTL or grace window while the holder's process state is unobservable
  - A proof is consulted by both a read and a guarded write
  - A predicate compares against a stored epoch-millisecond column
tags:
  - succession
  - hard-stop
  - guard-ttl
  - guarded-transition
  - d1
  - clock
related_components:
  - pipeline-consumer
  - inflight-store
  - review-checks
  - review-budget
---

# Post-deadline succession needs a stop proof, not a lease clock

## Context

When a paid attempt's outcome is unobservable, admission holds the pull request until the guard row expires. The guard's TTL is `max(level floor, deadline − now + 60 s)` (`reviewGuardTtlForDeadline` in `src/review-budget.ts`), so on the default cap the retry stays blocked for roughly twenty minutes after the attempt's own frozen deadline — while its Check has already turned red. The only probe that can clear that hold runs on the expired guard alone.

The guard is not a bug: it prevents a second paid run against an attempt whose container may still be executing. The tempting narrow fix — probe once `deadline + grace` has elapsed, or on the deadline alone — is rejected by the standing record `.agents/adr/implemented/architecture/2026-11-22-durable-proof-by-guarded-transition.md`: a lease or a deadline is a scheduling input, never proof that a process stopped.

How the hold ends with no retry, and why retrying an unobservable paid outcome is the expensive path, is `runtime-errors/paid-review-unknown-settlement.md`.

## Guidance

1. **Widen when the probe runs, never what admits.** The probe is due when the guard row expired **or** the held attempt's hard stop is proven: its frozen `review_attempt_handoffs.deadline_ms` has elapsed **and** its Check is terminal under remote observation (`review_checks.terminal_ms IS NOT NULL` with `recovery_state IN ('done','remote-unconfirmed')`). Admission itself still requires `no-container` or `revoked` from the live probe (`priorAttemptStopEvidence`); `running`, `unavailable`, and a thrown `revoke()` keep the hold.

2. **One fragment serves the read and the write.** `priorHardStopSql(alias, nowBind)` in `src/store/inflight-store.ts` is shared by `readPriorHardStop` and by the takeover guard in `ACQUIRE_SQL`. A proof consulted in two places drifts the first time one place is edited; the write-side copy is also what refuses a Check reopened between the probe and the takeover.

3. **Evaluate the proof inside the transition that uses it.** The takeover's `WHERE` carries the fragment as a second branch, so the proof is re-read at the write. A `recovery_state` that moved from `done` to `pending` in between refuses the takeover instead of admitting a successor against a Check that no longer proves anything.

4. **Bind the comparison in the column's own unit.** `deadline_ms` is `INTEGER` epoch milliseconds (`migrations/0084_review_attempt_deadline.sql`), while the guard's `acquires_at` / `expires_at` are ISO strings. Bind `nowMs` wherever the fragment is bound. SQLite orders every integer below every text, so an ISO string bound against the integer column makes `deadline_ms <= ?` true for a deadline that has not elapsed — a future deadline would authorize the takeover.

5. **One clock sample per decision.** The consumer samples `probeNowMs` once and passes it to both `priorAttemptProbeDue` and the re-acquire (`now: new Date(probeNowMs).toISOString()`). Two `Date.now()` calls let a deadline pass between the probe's read and the guarded write, so the probe answers due and the takeover's own earlier instant does not — the delivery loses the takeover it had already proven and the retry waits out the full guard again.

6. **A failed read is not a state.** An empty `heldAttemptId` answers "not due" without a query, and a thrown `readPriorHardStop` read answers `false`. Unreadable proof leaves the hold in place; it never converts into an admission.

```ts
export function priorHardStopSql(alias: string, nowBind: string): string {
  return `EXISTS (SELECT 1 FROM review_attempt_handoffs h
           WHERE h.attempt_id = ${alias}.attempt_id
             AND h.deadline_ms IS NOT NULL AND h.deadline_ms <= ${nowBind})
  AND EXISTS (SELECT 1 FROM review_launches l
                JOIN review_checks c
                  ON c.attempt_key = l.attempt_key AND c.generation = l.attempt_generation
               WHERE l.attempt_id = ${alias}.attempt_id
                 AND c.terminal_ms IS NOT NULL
                 AND c.recovery_state IN ('done', 'remote-unconfirmed'))`;
}

// due = expired guard OR a proven hard stop; admission still asks the container
const due = held.heldExpired || (await readPriorHardStop(db, held.heldAttemptId, probeNowMs));
```

## Why This Matters

Both directions are expensive, and the guard sits between them.

- Admitting without a stop proof starts a second paid run against a container that may still hold the PR's one slot; it can also strand the live attempt's teardown, whose proof was the container it just lost.
- Refusing with a stop proof leaves the release waiting a full guard TTL after the Check is already red. The operator's retry is accepted and then does nothing for twenty minutes, which reads as a lost comment rather than a deliberate hold.

Every failure mode here is boundary-shaped: the deadline is one millisecond inside or outside, the Check is `done` or `local-abandoned`, the clock crosses during one round trip, another attempt's handoff has an elapsed deadline. A suite that only exercises the steady state stays green for all of them, so the predicate needs cases that cross each boundary exactly once.

## When to Apply

- Any retry or succession gate whose holder's liveness is not directly observable: queue consumers, lease-based admission, workflow succession, lock stores.
- Any proof that must hold both at read time and at write time — read it once for the decision and again inside the guarded transition.
- Any comparison against a stored epoch-millisecond column, especially in a statement that also binds ISO strings.
- Any decision assembled from two statements in one request, where the second statement re-derives an instant the first already used.

## Examples

### Before

The probe is reachable only through the expired guard, and the guard compares the deadline against the ISO instant the rest of the statement already binds:

```ts
if (!admission.ok && admission.reason === "pr-held" && admission.heldExpired) {
  // probe only here
}
```

```sql
WHERE review_inflight.expires_at <= ?
  AND NOT (<pending unknown paid state>)
  AND (review_inflight.attempt_id = ? OR ...)
```

### After

A second branch admits a held attempt whose hard stop is proven, with the deadline compared in epoch milliseconds and one clock sample reused by the re-acquire:

```ts
const probeNowMs = Date.now();
if (!admission.ok && admission.reason === "pr-held"
    && (await priorAttemptProbeDue(deps.env.DB, admission, probeNowMs))) {
  const evidence = await priorAttemptStopEvidence(deps.env.DB, deps.getSandbox, deps.env.SANDBOX, admission.heldAttemptId);
  if (evidence === "no-container" || evidence === "revoked") {
    admission = await acquireInflight(deps.env.DB, inflightKey, {
      ...admissionOpts,
      now: new Date(probeNowMs).toISOString(),
      priorStopped: { attemptId: admission.heldAttemptId },
    });
  }
}
```

### Verification anchors

| Property | Pinned by |
|---|---|
| A proven hard stop takes over while the lease is live | `tests/pipeline/successor-evidence.test.ts` — "the container proves the stop: a fresh attempt is started and the inflight row names it" |
| A delivery before the deadline probes nothing, even with another attempt's elapsed handoff present | same file — "a delivery before the frozen deadline probes nothing" |
| A deadline crossed during the initial admission still takes over in that delivery | same file — "a deadline crossed during the initial admission still takes over in that delivery" |
| An attempt that never activated is claimed without addressing a container | same file — "an attempt that never activated is claimed without addressing a container" |
| `running` and a thrown `revoke()` keep the hold | same file — "a running container keeps the PR, its row and one delayed retry"; "a thrown revoke keeps the PR and its row" |
| An unanchored deadline, a future deadline, and a proof flipped between read and write all refuse | `src/store/inflight-store.test.ts` — "an unanchored deadline leaves the row guarded"; "the proof is re-read at the write: a deadline moving to the future refuses the takeover"; "an expired guard does not admit on a future deadline" |
| A paid-unknown attempt with no handoff keeps holding after its lease | `tests/pipeline/route-recovery-guard.test.ts` |
