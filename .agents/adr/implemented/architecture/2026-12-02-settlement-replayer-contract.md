# ADR: Bound the settlement replayer with an effect allowlist, Check proof and a named dead letter
Status: implemented — the contract lands with migration `0132_settlement_dead_letter.sql` and the replayer changes in the same change; the tests cited below prove each rule
Date: 2026-12-02
Spec: docs/specs/architecture/review-budget.md § Deployment gate — the review route
Decision source: compass D4–D6, D10, D11 of iteration v1.31-high-issue-closure; issue I-000665

## Problem

The route's recovery pass (`reconcileReviewRoute`, the incomplete-settlement lane) is the third and last owner of a settlement that outlived both the step retry and a resumed instance. It had no stated bounds, so three defects shared one cause — the pass decided from a proxy instead of a proof:

- **An unbounded queue.** A settlement whose only missing effect was the commit's failed-claim stamp, and which this pass did not own, had its `settling_ms` cleared with no reason recorded. Nothing could select the row afterwards and nothing could say why. A settlement that started before any launch row existed failed the lane's launch condition and was `continue`d on every pass — selected forever, never replayed, competing with fresh work for the 25-row budget.
- **A proxy for proof.** The pass recorded `check` whenever the attempt's Check row carried `terminal_ms`. But `markCheckLocalError` and `parkCheckCorrection` also set `terminal_ms`, with `recovery_state = 'local-error'`; only `recordCheckObservation` writes `terminal_ms` together with `recovery_state IN ('done','remote-unconfirmed')`, and only when the remote payload agrees with the frozen intent. A locally parked Check therefore completed the mark, and with it the operator's duration sample, while no conclusion had been delivered — exactly the "store what you expect, read it as what happened" mistake the [evidence-coupled transition record](2026-11-22-durable-proof-by-guarded-transition.md) forbids. The read also happened before the settlement UPDATE, so a Check reopened between the two was still certified.
- **No owner for a pre-launch failure, and no authority for a late write.** A settlement whose attempt never got a launch row had no replay path; and a post-deadline Check write had no stated authority, which invited reusing `execution_deadline_ms` as a settlement window.

## Decision

The replayer is bounded by five rules. The normative text is the spec section above; this record states the decision and its cost.

1. **Effect allowlist.** The pass produces `failure-row` (the guarded settlement record insert), `recheck-row` and `recheck-attribution`, and `claim-stamp` only when its own insert created the record. It records `check` and never produces a Check conclusion; it never produces `skip` or `publication`. It refuses before any write on a `launched` launch row (unknown paid state), on a `provisioned` or `abandoned` launch row, and on a handoff whose landed effects carry `skip`.
2. **Check proof.** `CheckProof` is `remote-observed | local-abandoned | absent`, read over the attempt's frozen `(attempt_key, attempt_generation)` pair. Only `remote-observed` lands `check`, and the proof is evaluated inside the settlement UPDATE (`CHECK_REMOTE_OBSERVED_SQL` in both the `settled_effects` merge and the `settled_ms` completeness check), never before it.
3. **Dead letter.** `review_attempt_handoffs.settlement_dead_letter` holds one of two reasons, `check-local-abandoned` or `claim-stamp-unowned`, written with `settling_ms = NULL` and never with `settled_ms`. `deadLetterSettlement` replaces the reasonless `closeUnownedSettlement`. Any other missing effect keeps the row selected.
4. **Launch-less replay.** A settlement whose attempt has no launch row replays from `settled_effects` and the attempt-keyed `review_failures` row; its Check obligation is empty. The pass never writes a launch row, so the six-state retention contract is untouched.
5. **Settlement authority.** A post-deadline Check write is authorized by `settling_ms` and by the recovery lease (`review_checks.lease_until_ms = now + CHECK_LEASE_MS`). `execution_deadline_ms` is never assigned by a settlement claim.

Each rule has a test that fails when the rule is removed:

| Rule | Test |
|---|---|
| Refusals | `tests/pipeline/route-recovery-settlement.test.ts` — `the pass refuses an unknown paid state and a skipped delivery before writing anything` (unchanged) |
| Dead letter, unowned stamp | `tests/store/review-route-store.test.ts` `deadLetterSettlement`; `tests/pipeline/route-recovery-settlement.test.ts` — `a settlement whose claim stamp never landed leaves the lane as a named dead letter` |
| Queue liveness | `tests/pipeline/route-recovery-settlement.test.ts` — `a dead-lettered row stops competing with fresh work` (fails when the `settling_ms = NULL` write is removed) |
| Launch-less replay | `tests/pipeline/route-recovery-settlement.test.ts` — `a pre-launch partial settlement replays without a launch row` |
| Check proof | `tests/store/review-route-store.test.ts` `Check proof`; `tests/pipeline/route-recovery-settlement.test.ts` — `no mark completes over an open Check; the pass finishes it once the Check is terminal`, `a locally abandoned Check never completes the mark and dead-letters the settlement`, `a Check reopened between plan and write is not certified` (fails when the in-statement guard is removed) |
| Duration report | `tests/worker/admin-duration-report.test.ts` — the `local-error` sibling of `check-open-at-settle: a Check not proven closed at the settle instant is not measured`, and `a dead-lettered settlement counts under unsettled, never as a bucket` |

## Alternatives considered

- **Keep `terminal_ms` as the proof.** No migration, no new read. It loses because `terminal_ms` has three writers and two of them are local abandonment: the mark would still complete over an undelivered conclusion. The falsification test of the evidence-coupled record fails outright.
- **A sentinel in `settled_effects`.** Record `check-local-abandoned` inside the JSON list instead of a column. No migration either, but `settled_effects` is a set of landed effects that the completeness check unions; a sentinel there must be excluded by every reader, the list has no closed vocabulary a query can name, and the operator's report could not select dead letters without parsing JSON per row.
- **A `settlement_until_ms` column.** A dedicated settlement window so a late Check write has an explicit clock. Rejected with D11: it recreates the two-clock ambiguity D4 rejects (which clock authorized the write) and adds a column where two existing facts — the settlement mark and the recovery lease — already authorize the write.
- **Clear `settling_ms` without a reason.** The existing shape, which already frees the queue. Rejected because the row becomes invisible: nothing can select it, nothing says why it stopped, and the `unsettled` count in the duration report grows with no explanation.
- **Give the replayer a launch row for pre-launch failures.** Would let the existing launch-condition lane cover them, but the replayer is not a launcher: a launch row is evidence a delivery was attempted, and fabricating one breaks the six-state retention contract (D6).

## Consequences

- The queue is bounded: every selected settlement leaves the selection set through `settled_ms` or through a named dead letter, and a dead-lettered row is never selected again. Fresh work is no longer starved by a row that can never finish.
- The operator's duration report stops measuring locally parked Checks: `checkClosedAt` requires `recovery_state IN ('done','remote-unconfirmed')`, so such rows count under `check-open-at-settle`, and dead letters count under `unsettled`. Samples move out of the buckets; they are not lost.
- Two residuals are now named and queryable rather than silent: a Check parked locally (`check-local-abandoned`) and a claim stamp this pass cannot land (`claim-stamp-unowned`). Both stay `settled_ms IS NULL` forever until an owner acts; the contract does not create that owner.
- `attemptCheckIsOpen` and `closeUnownedSettlement` are removed; `settlementPlan` no longer reads Check state and `settlementStatement` carries the proof. One migration, `0132`, additive and nullable; existing rows read as never dead-lettered.
- No `review_checks` column is added for proof, a window or the stop fact, and `execution_deadline_ms` stays immutable.

## Risks

- **The in-statement guard is the whole proof.** Moving the `UNION SELECT 'check'` out of the `settled_ms` check reintroduces the read-then-write window; the TOCTOU mutation case is the tripwire and must stay in the suite.
- **A dead letter is terminal for the pass.** If a `local-abandoned` Check is later reopened (`reopenTerminalCorrection` clears `terminal_ms`), the handoff stays dead-lettered because `settling_ms` is NULL. Accepted: reopening creates a new attempt rather than resurrecting the settled one, and the alternative — re-selecting every dead letter — is the unbounded queue this record closes.
- **Proof is only as good as its one writer.** If a second writer ever sets `recovery_state IN ('done','remote-unconfirmed')` with `terminal_ms`, the proof map is wrong; the plan's STOP condition covers the implementing change, later changes must re-check it.
