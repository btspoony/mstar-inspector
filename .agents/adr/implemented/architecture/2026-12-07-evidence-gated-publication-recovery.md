# ADR: Recover persisted review publications through evidence-gated republishing

Status: implemented — migrations `0142`–`0145` (publication evidence/action/trigger audit, owed-Check debt, M7 lane rotation, pre-send send authority) ship with the three-valued publication evidence, the fenced recovery action, complete-absence certification, the conditional stored-payload republish, explicit-trigger re-arm, owed-Check debt, and minimum-budget lane rotation, each covered by the cases cited below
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

The authorization is bound to one remote operation derived from the certificate (`absent` → create, a verified previous target → update), together with the App identity, the target body digest and previous round, and the head. The sender re-reads the head after its candidate scan and immediately before the write and re-classifies every marker; any drift is a typed refusal that reports whether a request already left, never a re-plan. Drift refunds the attempt, drops the certificate, records the real dispatch state and returns the action to discovery. A create whose response was lost may claim the single new comment id it left behind only while that durable pre-send authorization still stands, and the authorization is a separate column from the discovery's adoption candidate: a candidate write can no longer erase the right to claim the comment the authorized create produced, and a failed proof write no longer loses it.

Exactly two deliveries are explicit and may re-arm a parked row on the same publication — a mention carrying a comment id and a `check_run.rerequested` carrying the run id it asked to rerun — each identified by that stable content-derived id (`comment:<id>`, `rerun:<run id>`) rather than the delivery, so redelivery replays one stored audit outcome while a new generation is a new trigger. Neither path reaches the model or writes usage. When the round cannot fund a cold Check row and a due debt, the reconcile lane rotates whole passes through a persisted one-row cursor, reserves a nonzero debt share only while work is due, clamps ordinary timeouts and stage boundaries to the debt's window, and states the physical residual: one non-preemptible D1 statement can still consume the round, so the guards are stage boundaries, not hard real-time.

Every accepted trigger ends in a visible Check, an already-visible publication, or durable operator-visible debt; the debt row is keyed by the trigger, allows an unknown head and publication, persists the planned Check id before the create, never infers a head from a moving watermark, and closes only on an exact link or a definite correction decision (`decided`/`reopened`/`undetermined`). Operator override is its own audited entry point: `POST /_internal_admin/api/lifecycle/retry` requires the authenticated actor and a written reason, writes the append-only audit row in the same batch, refuses terminal/live/unknown rows without changing anything, and refuses an association retry until it has an audit trail. A publication failure is not a code-gate failure, and publication success is not automatically gate success.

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
- An explicit retrigger reactivates bounded recovery for the same publication without resetting history or bypassing cooldown, evidence, or ownership gates; each attempt is one audit row keyed by the trigger's stable identity (`comment:<id>` or `rerun:<run id>`), so a redelivered event replays its outcome and no model call or usage row is written.
- Late proof corrects the linked Check on the same owned run; no duplicate publication or Check is created. A delivery that cannot produce a Check leaves an owed-Check row rather than silence; that row may carry an unknown head and publication, is keyed by the trigger, persists the planned Check id before the create, never infers a head from a moving watermark, and closes only on an exact link or a definite (`decided`/`reopened`) correction decision — an `undetermined` read keeps it due.
- Operator recovery is its own audited entry point (`POST /_internal_admin/api/lifecycle/retry`) requiring an authenticated actor and a written reason, writing its append-only audit row in the same batch as the state transition; it refuses terminal, live-leased, suspended or unknown rows without changing anything, and an association retry is refused until it has an audit trail of its own.
- A certified send executes exactly the operation the certificate authorized, against the App, body digest, previous round and head it recorded, re-proving the head and every marker immediately before the write; drift refuses and returns to discovery instead of re-planning. A lost-response create may claim its single new comment id only while the durable pre-send authorization stands, which survives a candidate write and a failed proof because authorization and adoption candidate are separate facts.
- Degraded publications reuse the evidence gate without creating normal review rows.
- Existing rows migrate conservatively: a persisted proof reads `published`, every other row `unconfirmable`, an exhausted legacy `local-error` row starts `blocked`, never `confirmed-absent`, and `send_authorized_ms` is reconstructed only from the states the single-column era proves — an `adopted`-without-proof row gets the candidate only and must re-earn a send right.
- At the minimum Check budget the reconcile lane rotates whole passes between the ordinary batch and the due debt, keeping a nonzero reserve for the debt only while work is due and yielding ordinary work at each stage boundary. The residual is explicit: a single non-preemptible D1 statement can still consume the round, so those guards are stage boundaries, not a hard real-time guarantee for the debt's window.
- Additive rollout and rollback preserve payloads, proofs, IDs, epochs, and audit evidence: `0142` adds the evidence/action/dispatch/trigger state, `0143` the trigger-keyed owed-Check debt, `0144` the M7 lane cursor, and `0145` the independent pre-send authorization. Rollback disables the action behavior and keeps the data.
- The cost is real: GitHub comment creation has no provider idempotency key, so complete enumeration, exact identity, quiescence, target/version checks, and fences reduce but cannot eliminate a stale in-flight remote request racing a republish. A complete absence scan may exceed the bounded request budget on a very large PR, and the row then stays visibly blocked for operator recovery rather than weakening completeness. Additive action/evidence state increases schema and operational complexity, justified by the otherwise absent distinction between observed absence and permission to send. A retrigger can create retry pressure, which is why the separate trigger budget, cooldown, and coalescing are mandatory. Serving the due Check debt fairly costs ordinary throughput at the minimum round — whole passes alternate, so a backlog of healthy rows advances half as often — and the yield guards bound when the ordinary lane stops, not how long one statement runs, so the debt's window can still be lost to a single slow write.
