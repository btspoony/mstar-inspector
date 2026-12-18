# ADR: A settlement adopts a persisted paid result and states an owed disposition

Status: implemented — the settlement reads the launch row before failure classification, publishes a durable paid result through collect/publish, and records an owed disposition with its real recovery owner instead of claiming completion
Spec: docs/specs/feature/review-lifecycle.md § 7.7 Publication journal, complete payload and crash recovery

## Problem

A Workflow platform failure can arrive after the paid review callback completed and the paid result is already durable. Settlement previously classified that failure from the step's throw: a `persisted` launch row reached the generic class branch, so a valid, already-paid result could be recorded as a failure (failure row, failed Check) or left `unknown` with no durable disposition. The result existed and nothing was owed to the provider, yet the attempt's records said otherwise.

The same gap appeared at settlement's end: an `unknown` settlement returned `{ settled: true }` while the handoff kept `settling_ms` set and `settled_ms` NULL, with no failure row and no recovery fact. That shape is the operator-console recurrence: it is indistinguishable both from a completed settlement and from an unexplained inflight hold.

## Decision

1. **Read the paid-state fence before classifying.** `settleAttemptFailureResult` reads the launch row first. When the failing phase is `review`, the record's class is `failure`, the prepared handoff is available, and `launchVerdict` answers `persisted`, the settlement adopts the result instead of classifying the platform error.
2. **Adoption uses the ordinary phases.** It resumes this attempt's already-staged prepared publication when one exists (`stagedPublicationFor`, matched on the same App/installation/owner/repo/PR scope, head, kind and admitted attempt); otherwise it calls `collectAttempt` and `publishAttempt`. It issues no paid call and adds no second publication, credential or Check-conclusion path: the outcome is the collect/publish outcome, so when publication concludes the Check converges from the published review.
3. **Mere row presence is not success.** A non-`failure` class or a missing prepared handoff never enters adoption. A `persisted` row whose stored execution cannot be read back makes the launch read itself throw — the step then settles `unknown`, never a success. Inside the adopted branch, a failed journal resume, collection or publication that throws returns `unknown`; a typed failure it produces is handed back to the ordinary classification. `settleGateRefusal` opts out (`adoptPersisted: false`) because its refusal already concluded the collect phase and re-entering adoption would collect the same row twice.
4. **An adoption that ran but did not conclude is owed, not settled.** `settled: true` requires a concluded outcome. When the settlement's outcome remains `unknown`, the `settle-failure` step writes `workflow_settlement_unobserved` (paid-state fence, `disposition: "owed"`, `owner`), returns `{ settled: false, settlement: "owed" }`, and still records `workflow_settlement_finished` with `kind` `unknown` as the conclusion it reached. Its step result never claims completion.
5. **The owner is the lane that selects the state.** The `settle-failure` step names the owner from the settlement's own discharge while its work is not discharged (`settlement.discharge.owner`: `publication-recovery`, `check-reconciler`, `adoption-lane` or `operator`), and otherwise from the paid-state fence (`fence.owner`: `incomplete-settlement` for a persisted row or `review.container.lost_after_claim`, `lost-reply-sweep` for `review.paid.reply_lost`, `operator` for a `payable`, `unreadable` or `review.container.lost_before_paid` state, because no automatic lane selects those). An operator-owned disposition is escalated on the error channel once its row lands; a refused row escalates as `workflow_diagnostic_gap` instead.

## Alternatives considered

- **Let the platform failure stand and settle it through the generic class branch.** Rejected: it records a failure and concludes the Check for work that was paid and published; a valid result is lost or must be reviewed again, and the user is told a completed review failed.
- **Re-run the paid review step.** Rejected: the at-most-once decision forbids a second paid launch for one attempt, and the durable result already exists.
- **Give settlement its own publication routine.** Rejected: it duplicates the journal, proof, round and line-comment logic, and two paths could publish the same result under different ownership.
- **Return `{ settled: true }` for an unknown settlement and let the recovery lane infer it.** Rejected: the handoff then reads as a completed settlement with an unexplained inflight hold, and the step result asserts a completion that did not happen.
- **Name `incomplete-settlement` for every owed settlement.** Rejected: the lost-reply sweep and the incomplete lane select different launch states, and a `provisioned`, `abandoned` or unreadable fence is selected by neither. A label must name a selector that actually reaches the state.

## Consequences

- A platform failure after a persisted paid review is settled by attempting publication of that review through the ordinary phases, without a second paid call. A concluded publication writes no failure row or failed Check and is not owed. If the journal resume, collection or publication throws, the settlement stays `unknown` and owed, recorded by `workflow_settlement_unobserved`; a typed phase failure returns to ordinary classification.
- A persisted row that cannot be read back stays unresolved; it is never adopted as success and never writes a failure row.
- Replaying the settlement resumes the same staged journal and is idempotent: the publication lands once, and a terminal Check refuses a second conclusion.
- An `unknown` settlement is durably owed with the fence and owner an operator or lane needs, and the `settle-failure` step no longer reports `settled: true`.
- Adoption is tested before the class order in the linked section; every record that is not a `review`-phase `failure` over a `persisted` fence reaches that order unchanged.
- The diagnostic events are defined in `docs/specs/architecture/ai-dense-review-logging.md` § Event catalog: `workflow_settlement_unobserved` states the owed disposition, and `workflow_pre_return_checkpoint` / `workflow_platform_boundary_failed` state the paid step's boundary.

## Addendum (QC fix wave 1)

- A returned `unknown` outcome and a THROWN launch decode refusal are different facts. The settlement
  reads the fence with one bounded re-read; when the fence stays unreadable (a store fault or a
  decoder refusal) it returns `unknown` with fence `unreadable` instead of throwing past the owed
  diagnostic. Nothing publishes, concludes the Check or releases the fence.
- An adopted publication is only "concluded" when the publish phase discharged its work. A send whose
  proof, lifecycle apply or Check obligation is still owed is reported owed under
  `publication-recovery` or `check-reconciler`.
- Adoption resolves the attempt's journal in ANY phase: `prepared` is sent, advanced phases keep their
  publication ID. A transient pre-journal fault hands the step back to its own bounded retry; the
  route's generic replay never terminalizes an adoption-capable persisted result.

## Addendum 2 — the scheduled host adopts (QC3-05)

The live step chain was the only adoption path, so a persisted result whose instance died had none.
The Workflow now writes its prepared attempt to `review_attempt_handoffs.workflow_input_json` (and arms
`adoption_next_attempt_ms`) BEFORE the paid step, refusing to pay when it cannot. (Superseded by
Addendum 7: the document lives in the private review-input bucket and the row holds its key; the inline
column remains readable only for rows written before that store existed.) `reconcileReviewRoute`
owns those rows through a compare-and-swap on `adoption_next_attempt_ms`, reusing the same journal
resolution, `collectAttempt` and `publishAttempt`; it never prepares, reviews or resolves a runner
config. `settle_attempt_ms` stays untouched, generic replay is fenced out of this shape, and at the
frozen deadline the existing failure settlement (not an extension) concludes it.

## Addendum 3 — one owner, and no invented success

Adoption is exclusive: `adoption_fence` (owner + expiry) is taken by CAS by the live collect entry and
by the scheduled claim, and the selector/claim/live-entry share one free-fence predicate. A live owner
blocks the scheduled lane; a stale owner is replaceable; release clears only its own owner.

A journal phase is not a success by itself: `applied` is owed to the Check reconciler until the Check's
discharge is durable, and `failed` is owed to the publication lane until its terminal mark and
settlement are. Route events emit effects only from durable receipts (a `confirmed`/`applied` journal,
a recorded failure row), never from a delivery acknowledgement.

## Addendum 4 — claim tokens, guarded expiry and exact receipts

The scheduled claim's due instant is its token: staging, re-arming and the terminal expiry write all
carry it, and each of those writes re-checks it in SQL. A replaced host therefore cannot stage, re-arm
or write a failure. The expiry failure row and its settlement mark land in one guarded batch whose
insert receipt (`meta.changes === 1`) is the only proof that this pass recorded the failure; cleanup and
any `failure-row` effect follow that receipt alone.

## Addendum 5 — close-out rules

Owed, not ok: a denied collect entry or a same-attempt staging loser returns an owed disposition naming
its real owner. A pre-send rejection discharges only with a durable terminal journal plus durable
Check/handoff effects. `applied`/`failed` are read together with the handoff's `settled_ms`. The snapshot
is validated against the authoritative handoff (the handoff's `reviewedHeadSha` whenever it exists,
the payload head otherwise), and cleanup identity comes from that row, never from snapshot nesting. Diagnostics withhold all
derived text until a usable exact set is loaded, and the producer applies exact redaction before any
bound.

## Addendum 6 — two-phase expiry and its recovery exception

The expiry batch is two-phase: it records the failure and its effects, and leaves `settled_ms` unset
until the handoff's required obligations are proven by the existing Check/KV/final-mark steps. Cleanup
follows the final settled proof. An interruption between the insert and that proof is recoverable by the
generic lane ONLY for the exact attempt-keyed `review.publish.deadline_spent` row with a set
`settling_ms`, no journal and an incomplete effect set; adoption itself is not reopened.

## Addendum 7 — the prepared attempt moves to private object storage

The prepared attempt is no longer written inline. The prepare step stores the `{version, ref, prepared}`
document in the private review-input R2 bucket under a FRESH key (`review-input/<attempt_id>/<uuid>`),
fences that key with a durable claim inserted BEFORE the object exists, and records the key in
`review_attempt_handoffs.workflow_input_key` beside `adoption_next_attempt_ms` — all before the paid
step. The step result still carries only a reference; the paid step and the scheduled host resolve the
object, verify it against the recorded admission, and refuse a missing, unreadable or unverified body.
D1 stays the authority: the key makes an object readable, and only the admission decision makes it
runnable. Settlement and cleanup ATTEMPT that deletion independently of teardown — a fault leaves the
object and its pointer durable for the release duty to retry — and a retention-guarded sweep deletes
only objects no row points at and no claim fences. Keys are never content addresses and
never rewritten: an object whose bytes are gone is repaired by moving the pointer to a fresh claimed key.
A scheduled adoption that finds a pointer or object no read can produce at/after the attempt's frozen
deadline is never repaired: it lands the guarded adoption-expiry failure, keyed by the handoff and the
admission, while a transient read rejection re-arms.

`workflow_input_json` is retained for rows written before the store existed: those bytes stay readable,
the reconciler's backfill promotes them (object put, then a pointer compare-and-swap that clears the
inline value), and a later release may drop the column only behind a guard that refuses while any
non-null value remains. Rolling back to a pre-R2 version is NOT lossless once an R2-only attempt exists:
such a row is snapshot-less to the old adoption selectors, so it stalls while its deadline is open and
the pre-R2 unpublished lane records a terminal failure once that deadline passes. The pointer and the
object survive, but a forward deploy cannot resume work the old Worker already concluded. An R2-aware
rollback or forward fix is required; a pre-R2 rollback needs a verified drain in which no pointer-backed
attempt still owes publication or settlement.
