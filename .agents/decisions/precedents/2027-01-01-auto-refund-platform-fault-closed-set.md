---
status: active
principles: [P1, P4]
subsystems: [billing-credits-admin, review-pipeline-sandbox]
reconsider_trigger: "The closed set of deterministic platform-fault failure codes changes, or a charged terminal failure outside the set becomes a repeatable no-deliverable outcome that warrants automatic return."
source_type: owner-decision
---

# Auto-refund the deterministic platform-fault closed set instead of manual operator compensation

## Ruling

When a charged review ends on a failure code in the deterministic platform-fault closed set and publishes no deliverable, Credits are returned through the closed-set-constrained automatic refund (`refundPlatformFaultExecution`), not through a manual operator `comp` grant.

## Context

`AUTO_REFUND_FAILURE_CODES` names the eight platform-fault failure codes whose charge stands even though the review published nothing; `isAutoRefundFailureCode` is the only membership test. The refund appends one deterministic non-expiring `comp` lot and its `grant` entry for the consumed Credits, guards its publication check inside the refund write batch, and is called from every terminal failure writer that can produce a closed-set code. Manual compensation leaves tenants waiting on an operator for failures that are not their fault, and has no at-most-once guarantee across concurrent settlement and reconciliation passes.

## Counter-example

Tenant-caused failures and outcomes that delivered value stay outside the closed set (`review.superseded.preempted`, `review.output.degraded_published`, `review.github.cleanup_limited`) and receive no automatic refund. A publication that is durable or still sendable blocks the refund until manual compensation; zero-rate or uncharged attempts return a no-op.

## Evidence

- `.agents/adr/implemented/architecture/2026-12-31-auto-refund-platform-fault-closed-set.md`.
- `docs/specs/architecture/billing-and-credits.md` § Charging posture for started reviews, § Credit lots, FEFO and expiry.
- `src/contracts/failure-codes.ts` (`AUTO_REFUND_FAILURE_CODES`, `isAutoRefundFailureCode`).
- `src/store/billing-refund.ts` (`refundPlatformFaultExecution`).
