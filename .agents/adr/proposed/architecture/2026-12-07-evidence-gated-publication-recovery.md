# ADR: Recover persisted review publications through evidence-gated republishing

Status: proposed — target product direction approved; implementation and staged rollout are pending
Date: 2026-12-07

## Problem

A paid review can complete and persist its full publication payload while the GitHub publish call
fails ambiguously. The existing recovery can discover an exact publication, but it cannot safely
republish after authoritative absence, and a same-head retrigger can be acknowledged without visible
progress. Treating every ambiguous send as permanently non-retryable prevents duplicates but leaves
the user without the result they already paid for. Treating an empty or failed discovery as proof of
absence creates the opposite failure: duplicate comments and repeated paid review if the normal
review path is restarted.

The standing decision must preserve both properties: finish the durable publication when evidence
permits, and never turn uncertainty into a second send or a second model charge.

## Proposal

Keep the publication UUID, immutable payload, original paid attempt, proof, round, target comment,
line intents, lifecycle snapshot, and existing lease identities. Add a durable three-valued publication
evidence class (`published`, `confirmed-absent`, `unconfirmable`) and a fenced recovery action.

A recovery action first re-reads the row under a new epoch, then performs exact, provenance-validating
discovery. One exact match is adopted through the existing proof/apply/Check-correction path. A
complete authoritative absence observation, dispatch quiescence, and a still-current payload permit
one conditional republish of the stored body under the same publication identity. API errors,
incomplete pagination, inaccessible IDs, ambiguous candidates, proof-write failures, stale snapshots,
and unknown dispatch quiescence remain unconfirmable and authorize no send.

An explicit user retrigger may activate a new bounded recovery cycle for the same publication under
a separate trigger budget, cooldown, and coalescing rule. It does not reset historical automatic
attempts, erase audit evidence, create another publication, or invoke the model. Automatic recovery
and operator recovery remain distinct, audited entry points with the same evidence gate.

Every accepted trigger ends in a visible Check, an already-visible publication, or durable
operator-visible debt when Check creation is impossible. A publication failure is not a code-gate
failure, and publication success is not automatically gate success.

## Alternatives considered

### Exhausted discovery becomes `failed`; the next trigger runs a new review

Rejected. Discovery failure does not prove absence. This can duplicate a remotely created review,
charges for the same head twice, changes shared prepared/confirmed exhaustion semantics, and can
create recovery queue entries that no consumer handles.

### Keep every ambiguous publication non-retryable and only show a failure Check

Rejected as the target product. It prevents duplicates but does not finish the user's already-paid
result. It converts a transient publication failure into a permanent manual dead end and was the
superseded visibility-only direction.

### Resend whenever `sending` is observed or its lease expires

Rejected. Lease expiry proves loss of local ownership, not remote quiescence or absence. A crashed
sender or lost response may already have created or updated the comment.

### Create a new publication identity for manual republish

Rejected. It breaks immutable scope/head/kind uniqueness, marker attribution, proof linkage,
line-intent foreign keys, lifecycle replay, and same-run Check correction.

### Rebuild the publication from the current GitHub plan or prose body

Rejected. The journal carries the complete validated artifact, original findings, preallocated IDs,
line intents, lifecycle snapshots, target, round, and digest. Reconstruction can change the reviewed
result and cannot prove identity.

## Acceptance criteria

- A 502 or lost response never causes a same-retry blind resend or another model invocation.
- Exact App, publication UUID, head, kind, round, target semantics, and body digest are required for
  adoption; incomplete or ambiguous discovery never authorizes a send.
- Complete authoritative absence plus dispatch quiescence permits exactly one fenced stored-payload
  republish under the original publication identity.
- An explicit retrigger can reactivate bounded recovery for the same publication without resetting
  history or bypassing cooldown, evidence, or ownership gates.
- Late proof corrects the linked Check on the same owned run; no duplicate publication or Check is
  created.
- Degraded publications reuse the evidence gate without creating normal review rows.
- No Check adapter leaves durable operator-visible debt rather than silent acceptance.
- Existing rows migrate conservatively: legacy `unknown/local-error` starts unconfirmable and blocked,
  never confirmed-absent.
- Additive rollout and rollback preserve payloads, proofs, IDs, epochs, and audit evidence.

## Risks

- GitHub comment creation has no provider idempotency key. Complete enumeration, exact identity,
  quiescence, target/version checks, and fences reduce but cannot eliminate a stale in-flight remote
  request racing a republish.
- A complete absence scan may exceed the existing bounded request budget on a very large PR. The row
  must remain visibly blocked for operator recovery rather than weakening completeness.
- Exact App provenance and stable pagination require additional read budget and careful classification.
- Additive action/evidence state increases schema and operational complexity. It is justified by the
  otherwise absent distinction between observed absence and permission to send.
- A retrigger can create retry pressure. A separate trigger budget, cooldown, and coalescing are
  mandatory; an ordinary mention must not become an unbounded send loop.
