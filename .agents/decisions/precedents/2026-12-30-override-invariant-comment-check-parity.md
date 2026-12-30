---
status: active
principles: [P1, P4, P6]
subsystems: [review-pipeline-sandbox, worker-webhooks]
reconsider_trigger: "The review gate or Check conclusion contract changes, or a renderer can no longer consume the same persisted gatePassed decision."
source_type: owner-decision
---

# Comment and Check gate status share one decision

## Ruling

The PR review comment header stays parity-locked with `evaluateReviewGate` Check Run outcomes through `gatePassed`. `needs fixes`, `blocked`, and `incomplete` never render `Gate <floor> passed`, regardless of numeric score or a configured passing-verdict list.

## Context

A score-only header heuristic once displayed a passed gate while the authoritative Check concluded failure. Deriving both surfaces from one gate decision preserves the Override Invariant and prevents an untrusted or incomplete review from looking approved.

## Counter-example

Execution failure diagnostics may explain why a Check failed, and a legacy snapshot without a persisted gate decision may use the engine's built-in verdict veto plus score-floor fallback. Neither permits a separate comment-side success heuristic.

## Evidence

- `docs/specs/feature/review-lifecycle.md` § 7.9 App-owned Check attempt fencing and conclusions (Gate decision matrix).
- `docs/specs/architecture/github-review-comment-mapping.md` § Comment body.
- `src/pipeline/checks.ts` (`evaluateReviewGate`).
- `src/pipeline/comment.ts` (`buildPreparedReviewBody`).
