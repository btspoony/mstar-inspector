# ADR: Recover persisted review publications through evidence-gated republishing

Status: implemented — migration `migrations/0142_publication_recovery_action.sql`, the three-valued publication evidence, the fenced recovery action, complete-absence certification, the conditional stored-payload republish, explicit-trigger re-arm, and owed-Check debt ship with the cases cited below
Date: 2026-12-07
Spec: docs/specs/feature/review-lifecycle.md § 7.7a Publication evidence, bounded action and the conditional republish
Decision source: the staging incident of 2026-12-07 — publication `b6d7bc7f-2134-4e28-bfea-fcd66e94991a` on `btspoony/mstar-factory#32` failed with `PhaseTransientError: error code: 502`, and five later passes could only adopt or park the paid result

## Problem

A paid review completes and persists its full publication payload while the GitHub publish call fails ambiguously. Discovery adopts an exact existing publication, but it cannot safely republish after authoritative absence, and a same-head retrigger is acknowledged without visible progress. Treating every ambiguous send as permanently non-retryable prevents duplicates but leaves the user without the result they paid for. Treating an empty or failed discovery as proof of absence creates the opposite failure: duplicate comments, and a repeated paid review if the normal review path restarts.

Both properties must hold at once: finish the durable publication when evidence permits, and never turn uncertainty into a second send or a second model charge.

## Decision

Keep the publication UUID, immutable payload, original paid attempt, proof, round, target comment, line intents, lifecycle snapshot, and lease identities. Add a durable three-valued publication evidence class (`published`, `confirmed-absent`, `unconfirmable`), a fenced recovery action with its own generation, and one durable dispatch fact. These are three independent facts; none implies the next.

A recovery action first re-reads the row under a new epoch, then performs exact, provenance-validating discovery. One exact match is adopted through the existing proof/apply/Check-correction path. A complete authoritative absence observation, dispatch quiescence, and a still-current payload authorize one conditional republish of the stored body under the same publication identity. API errors, incomplete pagination, inaccessible IDs, ambiguous candidates, proof-write failures, stale snapshots, and unknown dispatch quiescence stay `unconfirmable` and authorize no send.

The dispatch fact is written by whoever sends: the consumer's first publication and the recovery lane share one classifier. A typed pre-dispatch stop records `zero-dispatch`, a received HTTP response (a 502 included) records `completed`, and every other failure records `possibly-sent`. Absence evidence must match that stored fact verbatim; it can never assert its own quiescence, and the authorization write flips the fact so a crash after authorization cannot re-use the old certificate.

An explicit user retrigger activates one new bounded recovery cycle for the same publication under a separate trigger budget, cooldown, and coalescing rule. It does not reset historical automatic attempts, erase audit evidence, create another publication, or invoke the model. Automatic recovery and operator recovery remain distinct, audited entry points with the same evidence gate.

Every accepted trigger ends in a visible Check, an already-visible publication, or durable operator-visible debt when Check creation is impossible. A publication failure is not a code-gate failure, and publication success is not automatically gate success.

## Alternatives considered

### Exhausted discovery becomes `failed`; the next trigger runs a new review

Rejected. Discovery failure does not prove absence. This can duplicate a remotely created review, charges for the same head twice, changes shared prepared/confirmed exhaustion semantics, and can create recovery queue entries that no consumer handles.

### Keep every ambiguous publication non-retryable and only show a failure Check

Rejected as the target product. It prevents duplicates but does not finish the user's already-paid result. It converts a transient publication failure into a permanent manual dead end, and it was the superseded visibility-only direction.

### Resend whenever `sending` is observed or its lease expires

Rejected. Lease expiry proves loss of local ownership, not remote quiescence or absence. A crashed sender or lost response may already have created or updated the comment.

### Create a new publication identity for manual republish

Rejected. It breaks immutable scope/head/kind uniqueness, marker attribution, proof linkage, line-intent foreign keys, lifecycle replay, and same-run Check correction.

### Rebuild the publication from the current GitHub plan or prose body

Rejected. The journal carries the complete validated artifact, original findings, preallocated IDs, line intents, lifecycle snapshots, target, round, and digest. Reconstruction can change the reviewed result and cannot prove identity.

## Consequences

- A 502 or lost response never causes a same-retry blind resend or another model invocation. The 502 case is quiescent but remains `unconfirmable` until a complete, stable, exact-App observation proves absence — or adopts the comment that landed.
- Exact App, publication UUID, head, kind, round, target semantics, and body digest are required for adoption; incomplete or ambiguous discovery never authorizes a send.
- Complete authoritative absence plus dispatch quiescence permits exactly one fenced stored-payload republish under the original publication identity; a typed zero-dispatch refusal refunds the attempt into a fenced recoverable state instead of spending it.
- An explicit retrigger reactivates bounded recovery for the same publication without resetting history or bypassing cooldown, evidence, or ownership gates; each attempt is one audit row keyed by the trigger.
- Late proof corrects the linked Check on the same owned run; no duplicate publication or Check is created. A delivery that cannot produce a Check leaves an owed-Check row rather than silence.
- Degraded publications reuse the evidence gate without creating normal review rows.
- Existing rows migrate conservatively: a persisted proof reads `published`, every other row `unconfirmable`, and an exhausted legacy `local-error` row starts `blocked`, never `confirmed-absent`.
- Additive rollout and rollback preserve payloads, proofs, IDs, epochs, and audit evidence. Rollback disables the action behavior and keeps the data.
- The cost is real: GitHub comment creation has no provider idempotency key, so complete enumeration, exact identity, quiescence, target/version checks, and fences reduce but cannot eliminate a stale in-flight remote request racing a republish. A complete absence scan may exceed the bounded request budget on a very large PR, and the row then stays visibly blocked for operator recovery rather than weakening completeness. Additive action/evidence state increases schema and operational complexity, justified by the otherwise absent distinction between observed absence and permission to send. A retrigger can create retry pressure, which is why the separate trigger budget, cooldown, and coalescing are mandatory.
