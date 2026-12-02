# ADR: Bound the settlement replayer with an effect allowlist, Check proof and a named dead letter
Status: proposed — the contract is decided (compass D10, D11) but its migration, runtime change and tests are pending plan Tasks 2–3; Task 3 promotes this record to implemented/ once they land
Date: 2026-12-02
Spec: docs/specs/architecture/review-budget.md § Deployment gate — the review route
Decision source: compass D4–D6, D10, D11 of iteration v1.31-high-issue-closure; issue I-000665

## Problem

The route's recovery pass (`reconcileReviewRoute`, the incomplete-settlement lane) is the third and last owner of a settlement that outlived both the step retry and a resumed instance. It has no stated bounds, so three defects share one cause — the pass decides from a proxy instead of a proof:

- **An unbounded queue.** A settlement whose only missing effect is the commit's failed-claim stamp, and which this pass does not own, has its `settling_ms` cleared with no reason recorded. Nothing can select the row afterwards and nothing can say why. A settlement that started before any launch row existed fails the lane's launch condition and is `continue`d on every pass — selected forever, never replayed, competing with fresh work for the 25-row budget.
- **A proxy for proof.** The pass records `check` whenever the attempt's Check row carries `terminal_ms`. But `markCheckLocalError` and `parkCheckCorrection` also set `terminal_ms`, with `recovery_state = 'local-error'`; only `recordCheckObservation` writes `terminal_ms` together with `recovery_state IN ('done','remote-unconfirmed')`, and only when the remote payload agrees with the frozen intent. A locally parked Check therefore completes the mark, and with it the operator's duration sample, while no conclusion has been delivered — the "store what you expect, read it as what happened" mistake the [evidence-coupled transition record](../implemented/architecture/2026-11-22-durable-proof-by-guarded-transition.md) forbids. The read also happens before the settlement UPDATE, so a Check reopened between the two is still certified.
- **No owner for a pre-launch failure, and no authority for a late write.** A settlement whose attempt never got a launch row has no replay path; and a post-deadline Check write has no stated authority, which invites reusing `execution_deadline_ms` as a settlement window.

## Proposal

Bound the replayer with five rules. The normative text will be the spec section above; this record states the decision and its cost.

1. **Effect allowlist.** The pass produces `failure-row` (the guarded settlement record insert), `recheck-row` and `recheck-attribution`, and `claim-stamp` only when its own insert created the record. It records `check` and never produces a Check conclusion; it never produces `skip` or `publication`. It refuses before any write on a `launched` launch row (unknown paid state), on a `provisioned` or `abandoned` launch row, and on a handoff whose landed effects carry `skip`.
2. **Check proof.** `CheckProof` is `remote-observed | local-abandoned | absent`, read over the attempt's frozen `(attempt_key, attempt_generation)` pair. Only `remote-observed` lands `check`, and the proof is evaluated inside the settlement UPDATE (`CHECK_REMOTE_OBSERVED_SQL` in both the `settled_effects` merge and the `settled_ms` completeness check), never before it.
3. **Dead letter.** `review_attempt_handoffs.settlement_dead_letter` holds one of two reasons, `check-local-abandoned` or `claim-stamp-unowned`, written with `settling_ms = NULL` and never with `settled_ms`. `deadLetterSettlement` replaces the reasonless `closeUnownedSettlement` and fires only on an exact missing-set match: `missing == ["check"]` with proof `local-abandoned`, or `missing == ["claim-stamp"]` with `owned === false`. A missing `check` with `absent` proof, any multi-effect missing set and any other missing effect keep the row selected.
4. **Launch-less replay.** A settlement whose attempt has no launch row replays from `settled_effects` and the attempt-keyed `review_failures` row; its Check obligation is empty. The pass never writes a launch row, so the six-state retention contract is untouched.
5. **Settlement authority.** A post-deadline Check write is authorized by `settling_ms` and by the recovery lease (`review_checks.lease_until_ms = now + CHECK_LEASE_MS`). `execution_deadline_ms` is never assigned by a settlement claim.

What this buys, and what it does not. A selected row that reaches an effect plan and matches a dead-letter arm leaves the selection set on that pass and is never selected again, so fresh work is no longer starved by a row that can never finish. Refused rows (`launched`, `provisioned`, `abandoned`, landed `skip`) and a missing `check` with `absent` proof stay selected; they keep their existing owners — the successor outbox, the launch row's retention and cleanup owner, the check reconciler — and yield under the per-pass `settle_attempt_ms` stamp. The operator's duration report will stop measuring locally parked Checks: `checkClosedAt` will require `recovery_state IN ('done','remote-unconfirmed')`, so such rows count under `check-open-at-settle` and dead letters under `unsettled`; samples move out of the buckets, they are not lost. Two residuals become named and queryable instead of silent; both stay `settled_ms IS NULL` until an owner acts, and this contract creates no such owner.

## Alternatives considered

- **Keep `terminal_ms` as the proof.** No migration, no new read. It loses because `terminal_ms` has three writers and two of them are local abandonment: the mark would still complete over an undelivered conclusion. The falsification test of the evidence-coupled record fails outright.
- **A sentinel in `settled_effects`.** Record `check-local-abandoned` inside the JSON list instead of a column. No migration either, but `settled_effects` is a set of landed effects that the completeness check unions; a sentinel there must be excluded by every reader, the list has no closed vocabulary a query can name, and the operator's report could not select dead letters without parsing JSON per row.
- **A `settlement_until_ms` column.** A dedicated settlement window so a late Check write has an explicit clock. Rejected with D11: it recreates the two-clock ambiguity D4 rejects (which clock authorized the write) and adds a column where two existing facts — the settlement mark and the recovery lease — already authorize the write.
- **Clear `settling_ms` without a reason.** The existing shape, which already frees the queue. Rejected because the row becomes invisible: nothing can select it, nothing says why it stopped, and the `unsettled` count in the duration report grows with no explanation.
- **Dead-letter on any missing effect.** Would free the queue fastest. Rejected: a missing `check` with `absent` proof is still owed to the check reconciler and may land on a later pass; dead-lettering it would abandon an obligation that can still be discharged.
- **Give the replayer a launch row for pre-launch failures.** Would let the existing launch-condition lane cover them, but the replayer is not a launcher: a launch row is evidence a delivery was attempted, and fabricating one breaks the six-state retention contract (D6).

## Acceptance criteria

All pending Task 2 (migration `0132_settlement_dead_letter.sql`, `deadLetterSettlement`, lane condition, launch-less replay) and Task 3 (Check proof, in-statement guard, `check-local-abandoned` arm, duration report). This record is promoted to `implemented/` only after each cited case exists and passes:

| Rule | Test |
|---|---|
| Refusals | `tests/pipeline/route-recovery-settlement.test.ts` — `the pass refuses an unknown paid state and a skipped delivery before writing anything` (exists; must stay green) |
| Dead letter, exact arms | `tests/store/review-route-store.test.ts` `deadLetterSettlement` — unowned `claim-stamp` arm dead-letters; owned, missing `failure-row` and settled answer `null` and write nothing (Task 2). `Check proof` `describe` — `readAttemptCheckProof` answers all three values (Task 3) |
| Dead letter, unowned stamp | `tests/pipeline/route-recovery-settlement.test.ts` — `a settlement whose claim stamp never landed leaves the lane as a named dead letter` (Task 2) |
| Queue liveness | `tests/pipeline/route-recovery-settlement.test.ts` — `a dead-lettered row stops competing with fresh work`, failing when the `settling_ms = NULL` write is removed (Task 2) |
| Launch-less replay | `tests/pipeline/route-recovery-settlement.test.ts` — `a pre-launch partial settlement replays without a launch row` (Task 2) |
| Check proof | `tests/pipeline/route-recovery-settlement.test.ts` — `no mark completes over an open Check; the pass finishes it once the Check is terminal` (exists; terminal step gains `recovery_state = 'done'`), `a locally abandoned Check never completes the mark and dead-letters the settlement`, `a Check reopened between plan and write is not certified`, failing when the in-statement guard is removed (Task 3) |
| Duration report | `tests/worker/admin-duration-report.test.ts` — the `local-error` sibling of `check-open-at-settle: a Check not proven closed at the settle instant is not measured`, and `a dead-lettered settlement counts under unsettled, never as a bucket` (Task 3) |

## Risks

- **The in-statement guard is the whole proof.** Moving the `UNION SELECT 'check'` out of the `settled_ms` check reintroduces the read-then-write window; the TOCTOU mutation case is the tripwire and must stay in the suite.
- **A dead letter has no authorized revival.** `reopenTerminalCorrection` reopens only `remote-unconfirmed`, never `local-error`, so a `check-local-abandoned` handoff stays dead-lettered and `settled_ms IS NULL` with no path back. Accepted as the price of a bounded queue; whether such a Check needs an operator owner is a product question this record does not decide.
- **Liveness is bounded, not universal.** Refused rows and `absent`-proof rows remain selected indefinitely under their existing owners; the pass only guarantees that they do not block unattempted rows. If an owner lane stalls, so does that row.
- **Proof is only as good as its one writer.** If a second writer ever sets `recovery_state IN ('done','remote-unconfirmed')` with `terminal_ms`, the proof map is wrong; the plan's STOP condition covers the implementing change, later changes must re-check it.
