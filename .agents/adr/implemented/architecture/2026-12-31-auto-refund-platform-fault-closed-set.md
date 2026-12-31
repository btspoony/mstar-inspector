# ADR: Auto-refund the closed set of platform-fault failures without a deliverable

Status: implemented — `refundPlatformFaultExecution` appends one deterministic, non-expiring `comp` lot `refund:<executionToken>` and its `grant` entry for the Credits a charged attempt consumed, only when the terminal failure is in `AUTO_REFUND_FAILURE_CODES` and the attempt has no `review_publications` row; live settlement, preemption settlement and route reconciliation all call the same idempotent action
Spec: docs/specs/architecture/billing-and-credits.md § Charging posture for started reviews, docs/specs/architecture/billing-and-credits.md § Credit lots, FEFO and expiry

## Problem

A SaaS review is authorized before its sandbox exists and charged when the paid step starts: `authorizeReviewExecution` opens a Credit hold and `chargeUsage` consumes it. Keeping that pre-launch charge prevents concurrent overspend and stops a deliberately triggered preemption from being free. The charge then stands even when the review ends on a deterministic platform fault and publishes nothing — a stopped runner, an unreadable result, an exhausted publish deadline, a GitHub rate limit, a lost paid reply, a spent runner budget, an internal failure, or provider configuration that changed after the charge.

Until now the only remedy was manual: an operator issued a `comp` Credit lot through the Comp Grant form. That leaves tenants waiting for a human after failures that are not their fault, and the failure summaries falsely imply the charged work is kept.

The constraint is at-most-once money movement. Recovery passes, live settlement retries and route reconciliation can all observe the same failed attempt again, including concurrently, and the append-only `billing_credit_entries` ledger has no unique index for a refund (`adjust` entries are unconstrained). The consumed lot may also have expired between the charge and the refund — a review crossing the UTC month boundary is the ordinary case — so restoring the original lot can silently leave the tenant with expired Credits. `migrations/**` must not change for this fix.

## Decision

`src/contracts/failure-codes.ts` declares the closed set `AUTO_REFUND_FAILURE_CODES` with the eight terminal platform-fault codes: `review.runner.unresponsive`, `review.output.invalid`, `review.publish.deadline_spent`, `review.github.rate_limited`, `review.paid.reply_lost`, `review.budget.runner_spent`, `review.internal.unclassified` and `review.input.config_changed`. `isAutoRefundFailureCode` is the only membership test. The same module's `FAILURE_SUMMARIES` states for each of the eight that a charged attempt is automatically refunded when nothing was published and that returned Credits do not expire.

`refundPlatformFaultExecution` in `src/store/billing-refund.ts` is the one refund writer. It receives the attempt id and the terminal failure code, and:

- returns a no-op for any code outside the closed set before reading or writing anything;
- refuses a refund when `review_publications` holds any row for the attempt, matched by the stored `payload_json` `admittedAttemptId` (else `attemptId`) — any phase counts as a durable deliverable, so the prepared/sending/failed journal of a lost publication also blocks the refund;
- sums the `consume` entries for `executionToken` (default `usage-attempt:<attemptId>`) in BigInt and returns a no-op when no charge landed or the consumed amount is zero (a zero-rate BYOK review);
- composes one `db.batch()` that inserts the deterministic lot `refund:<executionToken>` (`source = 'comp'`, `expires_at = NULL`, `remaining_micros = granted_micros` = consumed micros), its deterministic `grant` entry of the same id carrying the `executionToken`, and `billingProjectionStatement` for the workspace. The original consumption entries and lots are never rewritten.

The refund lot is what handles an expired original lot cleanly: the ledger keeps the historical consumption and expiry, while the refund is spendable because it never expires. Because the per-workspace `sequence` is derived from the existing lots, the lot joins FEFO after the dated grants. Refunded Credits count toward `balance_micros` and are spendable, but not toward `included_remaining_micros`, which counts only `free` and `subscription` lots.

At-most-once is enforced in the database, not by writer discipline. `billing_credit_lots.id` and `billing_credit_entries.id` are primary keys, both inserts are guarded on the deterministic ids not existing, and the entry insert selects only from an existing same-workspace lot. A replay, a retry and two concurrent recovery passes therefore produce at most one lot, one entry and one balance restoration; a later caller sees zero inserted changes and reports `already-refunded`.

The action is wired into every terminal failure writer that can produce a closed-set code: `settleAttemptFailureCore` (both the budget stop and the general/expiry failure paths, including a pre-existing expiry row whose refund may still be owed), `settlePreemptedAttempt` for the watchdog `review.runner.unresponsive` case, and `route-reconcile`'s `landSettlementEffects` plus `settleUnusableAdoption`. Every call is idempotent, so an incomplete settlement replayed by the reconciler, the lost-reply lane or the adoption lane converges to one refund without a second entry. `review.superseded.preempted`, `review.output.degraded_published`, `review.github.cleanup_limited` and every attempt with a publication row return a no-op; those outcomes keep the manual Comp Grant path.

No schema change and no change to `chargeUsage`'s pre-launch charge point were required. The dashboard read paths are untouched, so no dashboard D1 wave is added and the wire contract fixture is unchanged.

## Alternatives considered

- **Move `chargeUsage` after a successful publish and release the hold on failure.** Rejected: it reopens concurrent overspend and the lost-reply reconciliation boundary, and it weakens the existing pre-launch billing invariant. It also changes the meaning of a started review for every failure path, not just the eight closed code outcomes.
- **Restore the original consumed lot.** Rejected as the sole mechanism: an expired original lot would accept the restore and remain unspendable, and the lot's `remaining_micros <= granted_micros` and FEFO trigger semantics make the restore path conditional and racy. A deterministic non-expiring refund lot is uniform across live and expired originals and needs no trigger change.
- **Write a positive `adjust` entry and let the existing consume trigger move the balance.** Rejected: the `billing_credit_entries_consume` trigger fires only for `kind = 'consume'`. An `adjust` entry without a companion lot write would leave lot, ledger and projection inconsistent, and adding a trigger would require a migration.
- **Rely on application reads to avoid a second refund.** Rejected: settlement and reconciliation can run concurrently, so a check-then-insert in application code is not an at-most-once fence. Deterministic primary keys plus guarded inserts make the duplicate a database no-op.
- **Refund every failure without a deliverable.** Rejected: `review.superseded.preempted` is a user push replacing the attempt and `review.output.degraded_published` posted a deliverable; refunding them would reward preemption and deny the delivered work. `review.github.cleanup_limited` already published the review. The closed set stays limited to outcomes the tenant did not cause and received nothing for.

## Consequences

A charged review that ends on one of the eight platform faults with no publication restores its exact consumed Credits as non-expiring spendable Credits, and the failure sentence tells the author so. Replays, retries, live settlement recovery, preemption settlement and route reconciliation are all safe: each calls the same idempotent action and at most one refund lot and entry ever land. The ledger remains append-only and every balance move has its entry; the projection refresh rides the same batch as the refund. Zero-rate consumptions, uncharged SaaS attempts (for example, a proxy-mode segment review with no `usage-attempt` consumption) and attempts with any publication row return a no-op.

The costs and limits are explicit. The refund is a `comp` lot, so it does not replenish a monthly `free` or `subscription` allowance in `included_remaining_micros` and it never expires, which is slightly more generous than the original grant. The refund matches the `consume` sum by `executionToken`; the review-level `usage-attempt:<attemptId>` token is the one charged path, while proxy segment tokens are outside this closed-set settlement. Determining "no deliverable" by any `review_publications` row is conservative: a failed or prepared journal blocks a refund even when no comment reached GitHub, leaving those cases to manual Comp Grant. A refund write failure propagates to the settlement lane so the attempt stays owed and the idempotent pass retries it rather than silently swallowing the Credit. The closed set remains a deliberate code-level list: a new terminal platform failure code must be added to `AUTO_REFUND_FAILURE_CODES` and its summary updated together, and the existing failure-code contract test keeps the summaries plain and free of mechanism terms.

## References

- [Billing and Credits spec](../../../../docs/specs/architecture/billing-and-credits.md#charging-posture-for-started-reviews)
- [Billing entitlement boundary ADR](./2026-12-07-billing-entitlement-boundary.md)
- [Paid review at-most-once ADR](./2026-11-21-paid-review-step-at-most-once.md)
- [Settlement replayer contract ADR](./2026-12-02-settlement-replayer-contract.md)
