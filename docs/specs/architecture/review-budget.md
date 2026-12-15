# Review budget — one derivation from the attempt's frozen deadline

## Scope

The attempt's one absolute deadline, the runner's wall-clock allocation inside it, the tier
ceilings, the per-tier size curve, and the typed `budget-exhausted` stop. The review lifecycle that
consumes these windows lives in [`review-lifecycle.md`](../feature/review-lifecycle.md).

## Current state

Owner module: `src/review-budget.ts`; status: implemented.

### One absolute deadline

An attempt's hard stop is ONE absolute instant, frozen when its delivery is first
admitted:

```
deadlineMs = created_ms + capMs
```

`created_ms` is the first admission's entry instant — the instant the claiming
delivery froze its cap from — stored on the handoff row and identical on every
later delivery, and `capMs` is the operator's end-to-end cap: the system row
`review.attempt.duration_cap_ms` in `review_runtime_settings`, whose absent-row
default is `1 200 000 ms` (20 minutes — see
[`docs/runtime-configuration.md`](../../runtime-configuration.md)). The instant
is recorded on the delivery's handoff row and written as the Check attempt row's
`execution_deadline_ms`, so a redelivery, a recovery replay and the independent
Check reconciler all read the same value. No step re-derives it, and a
present-but-untrusted cap leaves admission retryable instead of inventing one.

Queue wait before admission is not part of the cap: `enqueued_ms` is stored
beside the origin for the duration report's queue-wait phase, and a delivery
admitted long after its send still receives the whole cap.

The Queue consumer's 900 000 ms invocation cap remains an **admission**
invariant — the guard TTL's FLOOR and the Check attach window derive from it —
and no longer bounds execution; the guard row itself is widened to the frozen
deadline below.

The runner budget is derived from that instant, never typed per tier:

```
reserveMs       = 90 000 (bounded output reads)
                + 12 000 (inline resolution)
                +  2 000 (Check begin)
                + 120 000 (Worker tail slack)
                + terminalizeMs            (live Check terminalize window, 1 000–30 000)
runnerCutoffMs  = deadlineMs − reserveMs
The reserve bills the whole post-runner tail; the `queued` → `in_progress`
promotion and every pre-runner sandbox step (clone, captures, numstat, the input
write) spend the round's own clock BEFORE the cutoff, so none of them is billed
twice. The terminalize term is the message's LIVE budget, never the documented
default: an operator who raises the setting owes the difference out of the
runner window. Tier maxima are table policy sized INSIDE the cutoff for every
supported terminalize value — `quick < default < deep <= cap − reserve` over the
whole `[1 000, 30 000]` range — and the table is a CEILING the derivation
enforces, not a reservation.
```

At the 20-minute default and the 10 000 ms terminalize default the reserve is
234 000 ms and the cutoff is 966 000 ms; at the supported 30 000 ms maximum it is
254 000 ms and the cutoff is 946 000 ms. The tier table below is unchanged: every
tier maximum fits inside the cutoff at each supported terminalize value.

The paid `review` step's platform timeout is derived from the same ledger:
`timeout = max(1, runnerDeadlineMs + attemptPostRunnerReserveMs(ref.checkBudgets) − now)`,
where `attemptPostRunnerReserveMs` is `postRunnerReserveMs` with the delivery's
live `terminalizeMs` — the same value that attempt's own Check writes use,
falling back together to `CHECK_TERMINALIZE_DEFAULT`. The timeout therefore
covers the runner's deadline plus the COMPLETE post-runner reserve (bounded
reads, inline resolution, Check begin hook, Worker tail slack and Check
terminalize), never the 90 000 ms read window alone. A narrower step timeout
would kill the pre-return checkpoint, the diagnostic handoff and the
publication/Check tail the reserve exists to fund. A deadline already spent
leaves the step its 1 ms minimum; the paid-entry ladder still refuses to start
work past the cutoff.

The paid exec is started with the remaining time to its anchored instant
(`min(tier request, cutoff − anchor)`) and the sandbox's own timeout kills a hung
child there. That bound is taken at the LAST possible instant — after the
one-way launch claim succeeds, because the claim is a D1 round trip inside the
attempt's clock — and a window the claim spent refuses the exec instead of
issuing a zero-length one. The guarded request carries that instant as an
absolute epoch, never a duration: the container's OWN SHELL computes the bound
immediately before it starts the command (`remaining = deadline − date +%s`) and
reserves the 5 s SIGKILL grace — SIGTERM at `deadline − 5 s`, SIGKILL at the
deadline. A remainder at or below the grace writes the wrapper's own sentinel
to stderr and exits 125 without starting anything, and only that sentinel makes
it the same confirmed cap stop — 124 stays the platform `timeout`'s own kill. A
relative `timeout` restarts when the process starts, so no host-side number can
be absolute; the DO's early `deadline-spent` answer is only a fast path. A
returned status (`124` included)
is a confirmed stop and is recorded as one; a lost reply is `unknown` — the
settlement writes no Check conclusion, destroys nothing and releases nothing.
The originating invocation's cleanup is the one stop owner: it destroys the
attempt's container and releases capacity only after that destroy resolves.
Every other unknown — a launch-fence store fault, a concurrent invocation, a
replay fence — keeps the veto, and the lost-reply lane only ever selects a
`launched` row that still has `result_outcome IS NULL`; a persisted row whose
replay read faulted stays a veto and is never picked up by that sweep.

A handoff row written before the deadline column existed carries
`deadline_ms = NULL`. It means "not yet anchored": the next admission anchors
it ONCE from that row's own `created_ms` (the only instant the attempt actually
had) and the store's conditional write makes the first writer win, so every
delivery of that attempt reads the same instant. A row that is still unanchored
after that write refuses to run.

**Row state beside the payload.** `payload_json` holds the queue payload, which
is what a recovery re-enqueue sends and what the delivery key hashes, so the
attempt's observation and the reviewed head are stored under their own keys in
the same JSON and stripped before a payload is read back — neither may change an
existing attempt's delivery identity. A stored observation whose code is off the
failure-code vocabulary reads as nothing observed. The recovery pass composes its
failure row from the observation — the observed cause is the operator's, the code
is the throw site's — and falls back to its own deadline sentence only when none
exists; it attributes the row to the reviewed head, never to the frozen Check
identity, which admission can pin to an older commit than the checkout landed on.

A failure row written by a lane in words the phase cannot improve on ("publication
never started …") must stand: a phase arriving after it records no observation. The
lost-reply lane's own placeholder row is the exception — it exists precisely
because no observation had arrived, so the late-observation sync rewrites that
exact shape (its code, one of its two fallback sentences, its summary) in place and
never touches a row any other producer wrote.

An attempt id is an opaque string, so a predicate that matches the attempt's
`<attempt>:<stage>` sub-record namespace builds its `LIKE` pattern with `\`, `%`
and `_` escaped and declares `ESCAPE '\'`; without both, an id containing one of
those characters would match more than itself.

| Tier | `tierMaxMs` | Guard TTL floor |
|------|-------------|-------------------|
| `quick` | 480 000 | 2 292 s |
| `default` | 600 000 | 2 412 s |
| `deep` | 646 000 | 2 458 s |

### Allocation inside the tier

The diff size is known before the runner starts because the numstat is already read for the seat
partition. That size allocates the budget within the tier:

- One work unit per textual changed line, with a minimum of one unit per file.
- The floor is priced per tier by the seats that tier dispatches, never by one model call. No
  allocation reads it any more: the request is the tier ceiling at every size, and every ceiling
  already clears its own floor, so the floor survives as the documented lower bound the ceiling
  must fund — a constant nothing reads is not an invariant:
  `floor(tier) = 60 000 + PR_REVIEW_TIER_BUDGETS[tier].maxSeats × 220 000`, clamped to
  `tierMaxMs`. The 60 000 ms tail mirrors the runner's `PUBLICATION_TAIL_MS`. The 220 000 ms seat
  figure is measured, not a guess: over 30 days of successful reviews (n = 1 361) the round
  duration sat at p50 304 584 ms and p90 508 800 ms, so the earlier 150 000 ms price put the
  two-seat `default` floor at 360 000 ms — above the median round but below the p90, cutting
  into the slowest tenth of ordinary rounds. The observed failure was sharper still: one head
  was stopped at 362 s and then passed inside the same budget. The seat counts come from the
  engine table — quick 1, default 2, deep 4.
- `requestedMs = floor(tier) + floor((tierMax − floor(tier)) × min(units, 5 000) / 5 000)`.
- The resulting smallest allocations are quick 280 000, default 500 000 and deep 646 000 ms. `deep`
  dispatches four seats whose pre-clamp floor is 940 000 ms (four seat prices plus the 60 000 ms
  tail), above its 646 000 ms ceiling, so its floor clamps to the ceiling and its curve has no ramp.
- 5 000 work units is the saturation point: real PRs cluster at 100–1 000 changed lines, so the
  curve lifts them off their floor. The old 20 000-unit boundary reached them as well, but added
  only about 2.4–24 s across 100–1 000 units — too little to change what a round could finish.
- Unknown size (absent, malformed, truncated, non-safe-integer counts) requests `tierMaxMs`; it never
  shrinks a review.
- `parseNumstatSize` returns `{ changedLines, workUnits }` in one pass, or `null`. A non-empty stdout
  that does not end with a newline is treated as truncated, because the sandbox exec reports no
  truncation flag.
- An explicit request above `tierMaxMs` is refused as `oversized`, not clamped. A non-finite or
  non-positive request is refused as `invalid`.

### Exhaustion outcome

A wall-clock stop is a terminal execution outcome, **outside** the review verdict envelope.

| Field | Rule |
|-------|------|
| `kind` | `"budget-exhausted"` |
| `cause` | `runner-deadline` \| `consumer-deadline` \| `sandbox-kill` |
| `budgetWindow` | `runner` \| `preparation` |
| `limitedBy` | `tier-ceiling` \| `derived-cap` — decided by the one `min()` in `anchorRunnerBudget`; selects the Check category |
| `tier`, `budgetMs` | Always present, from this attempt's derivation |
| `seatsDispatched`, `seatsStopped` | Required keys, nullable; only actual primary review seats and deadline stops are counted |
| `changedLines` | Required key, nullable; from the round's textual numstat, never the allocator's work units |

A runner stop's Check category is a pure map from `limitedBy`: a `derived-cap` runner stop is a
`cap-stop` (the platform's maximum review duration), a `tier-ceiling` runner stop a `budget-stop`
(the tier's own ceiling). The outcome travels as one lease-free stop fact on the attempt's handoff
row before any Check write, so the live lane and the reconciler derive the same category from the
same record.

The runner reports, the Worker publishes:

- The runner emits an exit-0 stdout document `{ schema: "mstar.review-budget-exhausted/v1",
  seatsDispatched, seatsStopped }` with safe-integer counts and `0 <= stopped <= dispatched`. It
  never computes a tier budget or a Check conclusion. The Worker validates the document by exact
  schema literal and own keys.
- A positively identified cap stop decides its wave: it outranks a differently-failed sibling (whose
  loss is still reported), and a deadline stop outranks an earlier deep-parent yield.
- The Worker normalizes the runner signal, the consumer deadline refusal, the sandbox `124` kill,
  the anchor refusal and an expired execution deadline into the one typed outcome, and resolves it
  **before** verdict parsing, journal staging, any new review comment, recheck/resolve mutation and
  success bookkeeping.
- The outcome outranks a prior generation's same-head publication proof; the exhaustion attempt
  freezes its own Check intent and never rewrites an older Check or comment.
- The Check concludes `failure`. Full form when the runner window and all counters are observed:
  “Review budget exhausted: <tier> review stopped at <budget>s with <seatsStopped>/<seatsDispatched>
  seats stopped before finishing (<changedLines> changed lines) — a time-budget failure, not a verdict
  on the PR; shrink the diff or use a tier whose ceiling covers it.” Short form when any counter is
  unobservable: “Review budget exhausted: <tier> review reached its <budget>s <budget window> budget
  (<cause>) — a time-budget failure, not a verdict on the PR; shrink the diff or use a tier whose
  ceiling covers it.” Neither form implies a rerun would succeed.
- A confirmed exhaustion is ACKed without another paid queue retry. The failure row carries only
  trusted budget fields and fixed diagnostics; provider stderr stays in the logs.
- `incomplete` keeps its narrower meaning: a run that published partial work under a healthy budget.

## Invariants

- Every tier maximum satisfies `tierMaxMs <= deadlineMs − reserveMs` at the documented absent-row
  cap for the whole supported `terminalizeMs` range. A test asserts it, so a table that advertises a
  budget the attempt cannot finish fails CI instead of shipping.
- A round's allocation is clamped by exactly one `min()`, inside `anchorRunnerBudget`; the tier
  table's own `deep` floor clamp (see Current state) is fixed derivation, not a per-round clamp. A
  second clamp at a call site is a defect: it makes an unreachable tier value look shipped.
- The tier `terminalizeMs` range has one owner — the operator-facing settings store; the derivation
  imports none of it, names the bounds in a comment, and the table test exercises both store
  endpoints. Widening the store's range past the shipped deep ceiling fails the proof, never drifts
  silently.
- The guard TTL's FLOOR is `ceil((tierMax + 14 × 120 000 + 12 000 + 120 000) / 1000)`, derived from
  the tier ceiling. The row taken for one attempt is
  `max(floor, ceil((deadline − now) / 1000) + 60)`, so an operator cap above the level ceiling can
  never let the row that serialises the PR expire before the attempt's own stop.
- The allocation never reaches the admission windows: the guard TTL is widened to the attempt's
  frozen deadline (never shortened by a small PR), and the Check row's lease IS that same deadline.
- The deadline is written once: the admission handoff freezes it, a redelivery or a recovery
  re-enqueue replays it, and the Check row carries the same instant for the independent reconciler.
  A step that re-derives it, or a redelivery that refreshes it, is a defect.

## Deployment gate — the review route

The Workflow route (`src/workflow/review.ts`, handed off by the queue consumer) is
wired as the production queue path, and this page is where an operator reads what
must hold before it carries real deliveries. **Do not enable the route for real
traffic until every claim below holds with its test.** Each claim is proven by an
interruption test that simulates what it names. Where the proof is narrower than
the claim, the table says so; a narrower proof is never labelled a full one.

| # | Recovery claim | Test | What the test demonstrates |
|---|---|---|---|
| 1 | A comment delivery whose claim was already consumed is still recoverable: a redelivery that finds an `owed`/`ambiguous`/`failed` handoff reaches create, and an interruption between consuming the claim and writing the handoff leaves a row the reconciler hands back. | `tests/pipeline/route-recovery-handoff.test.ts` — all four cases | The pre-handoff case is **exercised**: a normal queued claim is consumed by the real consumer, its handoff insert is made to hang (the host dies there), the test observes the state the code produced, then recovers through the reconciler and replays admission. Reverting the consumer to clearing the payload at consumption fails it. |
| 2 | The settle-once mark proves **completion**, not entry: an interruption after the mark but before the failure row / Check terminal leaves the settlement replayable; the step survives one transient error. | `tests/pipeline/route-recovery-settlement.test.ts` — the named settle-once, racing-execution, lost-stamp, refusal, ordering and dead-letter cases | The mark records **which effects landed** (`settled_effects`) and completes only when the union of every execution's effects covers the settlement's obligation; two racing executions accumulate instead of overwriting. A lost claim stamp is recorded, not swallowed, and the recovery pass either finishes it or leaves it as a named dead letter (see below). The refusal case drives all four refused shapes — an unknown paid state, a provisioned launch, an abandoned launch and a skipped delivery — and asserts none is stamped, written or dead-lettered; another proves the ordering directly: an open Check keeps the mark incomplete until the Check conclusion is remote-observed. The retry is a model of the platform's policy, not the platform. |
| 3 | The successor outbox row exists **before** the moved-head settlement that terminalizes the old Check. | `tests/pipeline/route-recovery-successor.test.ts` — both claim-3 cases | The outbox is read **inside** the `terminalize` call; moving the record after terminalization fails the test. The second case kills the host before the successor step and recovers the owed row. |
| 4 | The successor dedupe key fences sends and identifies its owner; the stored winning payload is what gets sent; a replay of one intent admits once. | `tests/pipeline/route-recovery-successor.test.ts` — both claim-4 cases | The first case drives the real workflow `recordSuccessor` against a competing stored winner: sending the locally built payload instead fails the test. The second covers a replay (one admission) and two independent origins on one head (separate keys, serialized by the guard). |
| 5 | Error classification carries proof: a `TypeError` is not evidence a create did not land, and "already exists" is not evidence the same instance exists — this attempt's own instance id is read back, or the outcome is unknown. | `tests/pipeline/route-recovery-handoff.test.ts` — all three claim-5 cases | Lying errors are injected and the handoff state distinguishes ambiguous from confirmed. The platform's own `status()` semantics remain a gate item below. |
| 6 | The paid call cannot start or end past the frozen instant **when the request queues, the marker proof takes time, or the container's request is delayed** — the remaining window is re-derived inside the container, kill grace subtracted. | `tests/pipeline/route-recovery-deadline.test.ts` — both claim-6 cases | The exact wrapper is executed with a controlled clock: the duration handed to `timeout` is `deadline − now − 1 − grace` from the CONTAINER's clock, and a window at or below the grace starts nothing. This bounds queueing and hand-off. It does **not** bound a platform suspension of the container between its final clock sample and the process start — that is claim 9, and no shell can bound it. |
| 7 | The guard window and the attempt's instant come from **one** settled value, including a legacy row anchored concurrently by two callers. | `tests/pipeline/route-recovery-deadline.test.ts` — the claim-7 case | A competing first-writer anchor is injected during this delivery's cap read; the actual admission lease and the attempt's instant are compared afterwards. |
| 8 | A widened guard never ack-and-forgets a queued retry, and while a paid exec's state is unknown the PR and its capacity are not reassigned. | `tests/pipeline/route-recovery-guard.test.ts` — all seven cases | The obligation is written and the comment claim handed back **before** the ack; a failing obligation write produces no ack; a delivered row is re-armed by a later drop; a re-arm during a send is **not buried** by that send's delivered mark (the outbox row carries a generation, the sender carries it, and a stale generation neither sends nor delivers); an expired lease over an unaccounted paid exec holds both the PR and its capacity. **What is not proved:** that a permanently held guard eventually delivers — each re-arm costs one full cap-only ladder (`CAP_RETRY_DELAYS_SECONDS`: 15 s → 30 s → 60 s → 120 s → 240 s, the same five rungs for every level) plus the recovery quiet window, so delivery depends on the guard releasing within that cadence; a newer generation takes the `review_inflight` row over instead of waiting on that ladder, and the tests show the obligation survives, not that capacity ever frees. |
| 9 | A clock sample taken before a container suspension cannot start the paid command after the deadline. | `tests/pipeline/route-recovery-deadline.test.ts` — the claim-9 case | The controlled `date` returns a pre-deadline stamp, blocks past the deadline, and the paid command is shown never to start; the wrapper's second sample is what refuses it. **Not** proven: a suspension strictly between the *final* clock sample and `exec timeout` — that window still hands the child a duration computed before the freeze, and whether it ever matters is platform-dependent (the scheduler must not suspend the container there). See the residual below. |

**What replays an incomplete settlement.** A partial settlement is recorded, not
assumed away, and three owners cover it in order — each named, none implied:

1. the Workflow **step retry** (`retries: { limit: 1 }`) covers one transient
   fault *inside* the step;
2. a **resumed instance** re-executes a step whose result was lost, while the
   instance is still alive;
3. the route's **recovery pass** (`reconcileReviewRoute`, run from the scheduled
   sweep) owns the settlement that outlived both — a persistent fault, or an
   instance the platform failed. It selects handoffs whose `settling_ms` is set
   and `settled_ms` is still NULL (quiet for `HANDOFF_RECOVERY_AFTER_MS` = 5
   minutes, at most `ROUTE_RECOVERY_LIMIT` = 25 rows per pass), under six
   rules — [decision record](../../../.agents/adr/implemented/architecture/2026-12-02-settlement-replayer-contract.md):
   - **the effect allowlist.** The pass produces exactly `failure-row` (the
     guarded settlement record insert, `settlementRecordInsertStatement`),
     `recheck-row` and `recheck-attribution` (`ensureRecheckAccounting`), and
     `claim-stamp` — the DELIVERY-scoped abandonment
     (`review_settlement_abandonments`), recorded idempotently by ANY pass once
     the failure record is durable. It records `check` and never produces a
     Check conclusion; it never produces `skip` or `publication`. It refuses
     before any write: a launch row in
     `launched` with no outcome (the unknown paid state — the container may
     still be running), a `provisioned` or `abandoned` launch row (a delivery
     that never provisioned is not a failure), and a handoff whose
     `settled_effects` carries `skip` (a moved head, left to the successor
     outbox).
     A write that affects no row is a REFUSAL, never a landed effect: the
     guarded failure insert reports whether it wrote the record, found it
     already durable, or no longer matched its guard, and a refused batch stops
     the pass before `failure-row` enters its plan — so no later mark or
     dead-letter computation can certify a record that was never written. The
     refusal round's accounting (`ensureRecheckAccounting`) re-evaluates the
     same guard inside EACH of its writes: the duty row and its
     `${attemptId}:recheck` row are one guarded batch, and the attribution fact
     plus both discharges are another. The first batch is then PROVEN by reading
     the duty (and the owed row) back — renewed eligibility is not evidence that
     a refused insert landed — and an unproven batch stops the round before the
     attribution line is emitted or anything is discharged. The duty and marker
     DELETEs require the durable attribution fact and the owed row inside their
     own predicates, so a second batch can never discharge an obligation whose
     `${attemptId}:recheck` row is missing. A replay that loses the row after the
     take therefore lands no accounting at all; the row stays selected, keeps its
     duty and marker, and the next pass finishes the round. (The attribution
     LINE is at-least-once by contract — a line whose fact did not land is
     re-emitted, never the reverse.)
     The commit's claim is a DELIVERY-scoped D1 fact, never the head-wide KV
     key: the pass records `review_settlement_abandonments(delivery_key,
     attempt_id, created_ms)` in the SAME batch as the `claim-stamp` effect
     (`ON CONFLICT(delivery_key) DO NOTHING`). KV has no compare-and-set, so a
     delayed or overlapping pass writing the shared key could overwrite a newer
     delivery's `1` — or a completed `done` — for the same commit; the replayer
     therefore never writes that key at all. The fact grants no ownership (it
     is scoped to one queue message), so any pass may record it, and a refused
     or faulted D1 write stops the pass before `claim-stamp` is certified — the
     row stays owed and a later pass finishes it. Admission reads the fact to
     let a redelivery enqueue over a stale `1`, and NEVER overrides `done`.
     Admission and the persisted handoff share ONE stable ingress identity: the
     webhook stamps the payload's `attachDeliveryId` from GitHub's
     `x-github-delivery` header (a random UUID only for a caller with no
     delivery header) BEFORE `handleReviewJob` runs, and the pre-enqueue hook
     reuses it, so `deliveryKeyOf` answers the same key for the first enqueue,
     the queued handoff, the replayer's abandonment and the redelivery. A fresh
     random id per invocation would name a delivery the redelivery can never
     look up.
     The abandonment row also carries the delivery's ONE replacement generation
     (`replacement_attach_delivery_id`). A redelivery over the stale `1` must
     NOT re-enqueue the abandoned delivery's key: that key lands on the
     abandoned handoff's `created` state and is acked without a replacement. So
     admission atomically claims (or reads back) the replacement attachment id
     and enqueues `{...payload, attachDeliveryId: replacement}` — a DIFFERENT
     `deliveryKeyOf`, so the consumer starts one replacement attempt and stops
     every duplicate on that handoff's `created` state. The first claimant mints
     the id; later redeliveries reuse it. A claim fault is retryable (the
     original payload is never enqueued under an abandonment): the webhook
     answers a retryable non-2xx and **manual GitHub redelivery** retries the
     claim — GitHub does not retry a failed webhook delivery on its own.
     The abandonment is read for EVERY non-`done` KV outcome — `1`,
     missing/expired, `failed`, `degraded`, any other value, or a KV read fault
     — because any of them can front an abandoned delivery; `done` alone
     outranks it. A D1 fault on that read is NOT a conservative enqueue: the
     webhook answers a retryable non-2xx with an actionable sentence and sends
     nothing, because the abandoned payload must never be enqueued. The
     supported recovery is **manual GitHub redelivery** — the operator
     redelivers the event once D1 answers, and the redelivery reuses the
     delivery's persisted replacement id (a claim UPDATE that committed before
     a lost reply is read back, not re-minted). The Check-rerun delivery marker
     stores the ADMITTED payload (versioned), not the request's freshly
     resolved head, so a watermark fault or advance cannot make an abandoned
     rerun look healthy: the guard reads THAT delivery's abandonment and only a
     successful read that finds none allows the healthy-duplicate 200. A
     faulting read or an unreadable marker answers the retryable non-2xx with
     nothing sent — never a fall-through that could send a duplicate. A
     supported version missing any identity field it needs to reconstruct the
     delivery (`head_sha`, `attachDeliveryId`, `botRef.appId`, a positive
     integer `rerun_check_run_id`) is unreadable under that same rule, and a
     marker whose delivery scope (installation, owner, repo, PR,
     `botRef.appId`, `targetId`, `rerun_check_run_id`) disagrees with the
     redelivery is retried, not sent. The signed rerun id is what separates the
     rerun's claim key from the ordinary head's, so a missing or a different id
     must never be replayed against the ordinary key. A legacy bare marker uses the current request's key
     with the SAME success-only rule: only a successful read that finds no
     abandonment may skip, and a fault answers the retryable non-2xx so a
     manual redelivery can still recover it. A recovery replays the admitted
     head and attachment id but executes with the Bot selected for THIS
     redelivery, because `botId` is not part of `deliveryKeyOf` and a stale
     execution choice must not outlive a scope change.
     The abandonment INSERT and the `claim-stamp` effect it certifies carry the
     SAME in-statement lane authority, and the effect additionally proves the
     matching abandonment row exists: the replayer's replay uses its own
     eligibility predicate, every other lane the open-row one, so a row another
     owner settled or dead-lettered at the batch records neither. Both
     statements are in one D1 transaction, but a zero-change UPDATE rolls
     nothing back — an INSERT evaluated against a wider predicate could leave
     admission-visible evidence for an attempt the pass refused.
     The `claim-stamp-unowned` dead-letter arm remains for a caller that cannot
     record the abandonment; the route always can, so it records and continues.
   - **Check proof.** The one effect this pass cannot produce is the Check
     conclusion, so it records `check` only from the attempt's frozen
     `(attempt_key, attempt_generation)` pair, read as a three-value proof
     (`CheckProof`): a Check row with `terminal_ms` and
     `recovery_state IN ('done','remote-unconfirmed')` is `remote-observed`;
     `terminal_ms` with `recovery_state = 'local-error'` is `local-abandoned`
     (the row was parked locally, not concluded); no pair, or `terminal_ms`
     NULL, is `absent`. Only `remote-observed` lands `check`, and the proof is
     read INSIDE the settlement UPDATE — never before it — so no
     read-then-write window remains. A `check` stored by an EARLIER settlement
     write, or supplied by a caller, is discarded before the proof is
     re-derived: the current write's proof is authoritative, so a Check that
     reopened or was parked locally after that write neither lands nor
     certifies. The check reconciler
     (`reconcileReviewChecks`) attempts to close that row at its lease; a later
     pass records the conclusion only after it selects the row and its write
     succeeds, and only once the proof is `remote-observed` — **no mark
     completes over an open Check**, and none over a locally abandoned one.
   - **the dead letter.** `deadLetterSettlement` leaves the lane by name only
     on an exact missing-set match: the missing set is exactly `["check"]` and
     the Check proof is `local-abandoned`, or it is exactly `["claim-stamp"]`
     and this pass does not own the record. The stamp arm is preserved for a
     caller that cannot record the delivery-scoped abandonment; the route always
     can, so it records the fact and continues instead of naming the arm. The
     write re-evaluates the row's
     CURRENT missing set: its arm's own condition (`CHECK_REMOTE_OBSERVED_SQL`
     for the stamp arm, `recovery_state = 'local-error'` for the check arm) and
     the refusal fact the plan read — the `review_refusal_pending` marker's
     exact presence or absence. A marker that was present at the read must
     still be present AND owe nothing further: its attribution line and, when
     its duty shipped a failure, the `${attemptId}:recheck` row must be
     durable. A marker that appeared after the read may not have registered its
     duty yet, so attribution presence alone never proves its obligations
     durable. A marker already present at the read whose
     `review_recheck_duties` row does not exist is not dead-letter eligible: the
     recheck accounting owner (`ensureRecheckAccounting`) registers that duty
     and finishes the round first, so the call writes nothing and the row stays
     selected. A Check that reopened or concluded, or a refusal that started or
     cleared, between the read and the UPDATE writes nothing and leaves the row
     selected. It writes
     `review_attempt_handoffs.settlement_dead_letter` (`TEXT NULL`,
     CHECK-constrained to `'check-local-abandoned'` or `'claim-stamp-unowned'`,
     and to NULL whenever `settled_ms` is set) together with
     `settling_ms = NULL`; `settled_effects` keeps what landed, and
     `settled_ms` stays NULL —
     the report counts it under `unsettled`. The disposition is TERMINAL: the
     row leaves both `listIncompleteSettlements` and
     `listUnpublishedLaunchSettlements` (each excludes a named dead letter),
     `beginAttemptSettlement` cannot re-open it (`settling_ms` is never written
     on a named row), and the shared settlement statements never rewrite its
     stored effects. A missing `check` whose proof is `absent`, any multi-effect
     missing set and any other missing effect are never dead-lettered; that row
     stays selected. The ROW guard is the LANE's shape, never the arm's: the
     replayer's launch term applies to the incomplete lane only, because the
     lost-reply lane reaches the same write over the `launched` launch it
     releases, and borrowing the replayer's term there would refuse its
     authorized arm.
     `check-local-abandoned` has no authorized revival in this contract:
     `reopenTerminalCorrection` reopens only `remote-unconfirmed`, never
     `local-error`, so such a handoff stays dead-lettered until an owner acts.
   - **launch-less replay.** A selected settlement whose attempt has no
     `review_launches` row replays from the handoff's `settled_effects` (what
     landed) and the attempt-keyed `review_failures` row (whether the failure is
     already recorded); its Check obligation is empty because no pair is
     frozen. The pass never writes a launch row.
   - **settlement authority.** Post-deadline Check writes are authorized by
     `settling_ms` (the settlement started) and by the recovery lease
     (`review_checks.lease_until_ms = now + CHECK_LEASE_MS`, which lets this
     holder write). `execution_deadline_ms` is never assigned by a settlement
     claim. A recovery take (`settle_attempt_ms`) is a stronger fact: the
     recovery pass owns the attempt, so a live claimant's Check terminalization
     refuses to send. The guard reads the REVIEW attempt id, never the Check
     row's own id; the live settlement's own claims carry no marker and keep
     terminalizing inline. The terminal dispatch claim is ONE write: it
     re-proves the exact Check lease is still live and, for a live caller, that
     the named review attempt carries no take — a take that lands after the
     early marker read still refuses the send. Live Check intent writes carry
     the same predicate; the check reconciler declares itself `recovery` and is
     never fenced.
   - **liveness scope.** Fair ordering is the queue's only guarantee: a pass
     stamps `settle_attempt_ms` on the attempt it ACCEPTS, and on a
     still-eligible attempt whose deciding read faulted — the fault spends the
     stamp so the row is retried behind fresher work rather than dropped, while
     a refused row is never stamped — so an already-attempted row yields to rows
     not yet attempted, and fresh work is never starved behind it. The take
     re-evaluates the row's CURRENT shape inside the write (settled, named dead
     letter, landed `skip`, launch state), and the effects that follow carry
     the same guard: a row that becomes a refused shape after the deciding
     read is neither stamped nor written. A refused row (a landed `skip`, a `launched`,
     `provisioned` or `abandoned` launch) is never stamped and the selector
     excludes its shape, so it can neither reorder the queue nor take a batch
     slot. A terminal disposition is guaranteed only when a selected row reaches
     an effect plan, matches one of the two exact dead-letter arms, is not
     refused for a refusal marker with no accounting duty, and its guarded
     UPDATE writes; it then leaves the selection set on that pass and is never
     selected again.
     Refused rows (`launched`, `provisioned` or `abandoned`, or landed `skip`)
     are excluded from this lane's selector while the refusal holds and stay
     with their existing owners: this pass is not what moves them. A `skip` is
     owed to the successor outbox; a `launched` row (`paid-unknown`) and a
     `provisioned` or `abandoned` row (`never-paid`, `owned-by-cleanup`) belong
     to the launch row's retention and cleanup owner. A missing `check` with
     `absent` proof stays with the check reconciler, which attempts closure at
     its lease but may not reach it; a refusal marker whose accounting duty is
     not recorded yet stays with the recheck accounting owner, which registers
     it. Those, a retryable fault inside the pass, and selection-budget delay
     (25 rows per pass) leave an ACCEPTED but unresolved row selected with no
     fixed completion bound. The cadence is the sweep's: each sweep is an opportunity to
     select up to 25 eligible rows after the 5-minute quiet window, not a
     guaranteed per-row reconsideration, and selection-budget delay is
     unbounded. A later pass records a conclusion only after it selects the row
     and its write succeeds; a persistent retryable fault can still prevent
     recording. No fixed per-row completion interval is promised.
   It lands the effects that need no dead host's memory — the failure row, marked
   `settlement replay: …`, and the delivery-scoped abandonment — and completes
   the mark only when the UNION of every execution's effects covers the
   settlement's obligation (row, the Check when the attempt had one, the claim
   fact when the delivery names a commit). A completed settlement is immutable: the
   statement's own predicate requires `settled_ms IS NULL`, so a later
   execution can neither merge an effect into nor strip the stored
   `settled_effects` of a row that already completed. A named dead letter is
   fenced by the same statement (`settlement_dead_letter IS NULL`).

   The persisted-but-unpublished lane (a paid result with no staged publication)
   moves an accepted row into this FAIR lane BEFORE it writes effects: ONE
   guarded transition writes `settling_ms` and `settle_attempt_ms` together and
   re-evaluates the selector's own ownership at that boundary — still open and
   never started, `state = 'created'`, a `persisted` launch, its frozen deadline
   passed, no landed `skip`, no named dead letter and no journal of its own — so
   a row that gained its own publication after selection is neither stamped nor
   diagnosed. A no-match writes nothing at all: no `publication never started`
   failure and no settlement for work the publication lane owns. The take's
   `settle_attempt_ms` is the RECOVERY OWNERSHIP MARKER: a live consumer starts
   a settlement with `settling_ms` alone and never stamps it, so only a
   recovered take fences a live write. Staging is fenced from the other side:
   when the payload names its attempt, `stagePublication`'s INSERT is refused
   if that attempt was recovery-owned, settled, or dead-lettered — never on
   `settling_ms` alone. That ownership recheck runs AGAIN after the existing
   journal is read: a promotion can win between the INSERT's fence and the
   conflict read, and a caller that then treated the foreign row as its own
   would go on to write losing effects. Whichever write wins first owns the
   row — a staged journal blocks the promotion, a recovery take blocks the
   journal — and the ownership refusal OUTRANKS an existing journal: a
   recovery-owned attempt answers `null` even when another attempt's immutable
   row exists for the same scope+head+kind, and that row is never modified or
   adopted. A caller that loses the race yields without publishing: collect
   returns settled, and the degraded notice treats the refusal as a
   settlement-owned outcome — no Check conclusion, no publication effect and no
   `IDEM_DEGRADED` claim, with its staging lease released in `finally`. The
   same marker fences the other writes a losing caller could attempt: the
   degraded PRE-STAGE target-contention path answers `settlement-owned` when
   recovery owns the attempt (otherwise it keeps the existing failed-publication
   behavior), Check terminalization refuses to send for a recovery-owned review
   attempt, the live publication settlement's write predicate requires
   `settle_attempt_ms IS NULL`, and the final degraded KV claim is skipped when
   the pre-read sees recovery ownership. That KV skip is BEST-EFFORT: KV has no
   compare-and-set, so a value written after a later take is still safe —
   admission reads the delivery's abandonment for every non-`done` outcome
   (`degraded` included) and starts the replacement generation. Only an eligible
   caller that hits a journal conflict keeps the existing "immutable payload
   wins" behavior. A full batch of older
   rows whose abandonment write keeps faulting therefore leaves the unpublished
   batch on the next sweep, and a younger healthy row gets its turn. The
   selector keeps a `failure-row`-without-`claim-stamp` row because that
   missing fact is recoverable work — any pass may record it — not a reason to
   hide the row.

**The settlement record is one guarded insert.** A settlement record is the row
keyed by the ATTEMPT itself, or — for a build before that key — a row carrying the
attempt in `track_id`, outside the attempt's `<attempt>:<stage>` sub-record
namespace, in a stage the settlement writes: a per-round or diagnostic row
(`usage`, `recheck`, `rate-limit`) is attributed to the attempt but never settles
it, even when only its `track_id` names the attempt. The insert is guarded by that
same existence predicate and evaluated inside the write, so existence is a fact of
the batch — a concurrent settlement cannot slip a record in between the decision
and the statement. Its `changes` is the only proof that THIS pass created the
record; `ON CONFLICT(id)`
keeps two simultaneous replays harmless. A retry under the SAME attempt id
therefore adds no second record, while a retry under a NEW attempt id is a
different attempt and legitimately gets its own.

A REFUSED round's accounting is a separate durability problem, because the round
sent nothing and may owe a failure row plus its attribution. Its intent is a
marker row (`review_refusal_pending`) written before any effect, and the presence
of that marker — not of the duty row whose insert may never have committed — is
what tells every settlement lane the attempt still owes its round's effects. The
duty row carries what to write, the failure row and the attribution row carry what
already landed, and only the failure lane reads them: the publication lane must
never be blocked by round accounting, because a clean review's accounting is
best-effort. A row is owed only when the duty says one was SHIPPED; a cancelled
round, or one that sent nothing, owes the attribution alone. The live settlement
and the recovery pass share one plan, so neither can discharge an incomplete
ledger.

**What these tests cannot prove, and must be observed on the platform before
enabling.** The tests own the database, the clock and the command line; they do
not own Cloudflare's behaviour. Before the route carries real deliveries:

- a Workflow **step** that was interrupted mid-callback re-executes its callback
  on resume (claims 2 and 3 assume this, and that a completed step's result is
  not re-run);
- `step.do` **retries** honour the declared `retries.limit` (claim 2's transient
  case is a model of that policy, not the platform's implementation);
- a thrown error that crossed a step boundary or a retry is rebuilt without its
  prototype, so settlement reads a throw's facts as plain data, never through
  `instanceof`;
- `Workflow.get(id).status()` **rejects** for an id that has no instance
  (claim 5's proof reads that answer; if it synthesizes a status, the probe
  confirms nothing);
- a queue **redelivery** preserves the message body (the delivery key depends on
  it) and a re-enqueue is at-least-once;
- the container's shell and GNU `timeout` behave as the image pins them.

**Accepted residual (claim 9).** A suspension strictly between the *final* clock
sample and `exec timeout` still hands the child a duration computed before the
freeze — if that happens, the paid process can run past the frozen instant by
that duration. No shell can close it (it needs a kernel-side watchdog the
sandbox SDK does not expose), and the second sample narrows the window to a few
syscalls instead of the whole request. The claim-9 test proves only the
observable half: a **stale sample** cannot start the paid command after the
deadline. The absolute guarantee therefore depends on the platform's scheduler
not suspending a container in that narrow window; if the platform later exposes
a kernel-side deadline, the wrapper's second sample is what it replaces.

## Where it lives

- `src/review-budget.ts` — the cap's read and structured warn, the derivation, constants and types
  above, and `attemptPostRunnerReserveMs`, the full-reserve helper the paid review step's timeout uses.
- `src/dashboard/runtime-config-store.ts` — the `review.attempt.duration_cap_ms` row's parse, the
  absent-row default and the degraded answer.
- `src/pipeline/consumer.ts` — freezes `deadlineMs` on the delivery's handoff row at admission, extends
  the lease to that settled value, and records a terminal guard drop as an owed retry.
- `src/store/review-route-store.ts` — the handoff, settle-once (completion) mark, successor outbox and
  the comment-claim payload lifecycle the recovery pass replays.
- `src/store/review-input-store.ts` — the private object store: fresh-key publication behind a durable
  claim, pointer reads/release/repoint, the legacy-inline backfill, the settlement release duty, and the
  retention-guarded orphan sweep and claim retirement.
- `migrations/0163_review_input_object_pointer.sql` — the pointer, its index and the publication-claim
  table. Additive: the legacy inline column is retained for reads and the backfill's cutover.
- `src/store/review-input-store.test.ts` and `tests/store/review-input-pointer-migration.test.ts` — the
  store contracts and the migration shape (including the ordered claim-retirement page plan).
- `src/pipeline/route-reconcile.ts` — the pass that delivers what an interrupted host left owed:
  successors, unconfirmed handoffs and orphaned comment claims, and the one that maintains the stored
  review inputs.
- `src/workflow/review.ts` — the five durable phases, the settlement step and the successor step.
- `src/store/inflight-store.ts` — the guard row; an expired row whose paid state is unknown holds the
  PR and its capacity until a fact says the paid process stopped. A FAILED attempt is one exception:
  its outcome is terminal and the release that wrote it also shortened the lease, so the row stops
  counting toward the caps while the row itself STAYS — a same-PR successor must still prove the
  container's stop before it takes the PR. A lost PAID reply is the other: the originating invocation's
  cleanup destroys the attempt's container (the stop proof) and only then deletes the row. A
  `persisted` launch is the third: its result is already durable, so no container state can change
  what was reviewed — the successor probe runs the retention-authorised teardown
  (`discardReviewAttempt`, which destroys AND fences) and revokes the launch, which is what releases
  the PR even when the old container still reports `running`.
- `src/pipeline/review-attempt-execution.ts` — derives each phase's windows from that instant and
  writes it as the Check row's `execution_deadline_ms`; writes the moved-head successor intent before
  it terminalizes the old Check; marks a settlement complete only at its own end.
- `src/pipeline/review-attempt.ts` — takes the exec bound after the launch claim, at the last instant
  before the send, and carries it into the container as an absolute epoch.
- `src/pipeline/sandbox.ts` — hands the epoch to the container's shell, which re-derives the bound
  from a fresh clock sample and reserves the kill grace out of it.
- `tests/pipeline/review-budget.test.ts` — the tier-table and allocation cases.
- `tests/pipeline/hard-stop.test.ts` — the container stop, the lost reply, the resume and the cap's
  read path.
- `tests/pipeline/route-recovery-*.test.ts` — the nine recovery claims above, one file per claim group.
- `docs/specs/architecture/review-budget.md` — this page.

## Change obligations

A change to the cap's read or absent-row default, the cap's clock origin, the reserve ledger, the
tier table, the per-tier floors, the saturation point or the refusal vocabulary updates this page,
`docs/runtime-configuration.md` and `tests/pipeline/review-budget.test.ts` in the same change.

A change to the review-input store's ownership, key format, publication order, release path or
retention window updates this page, `docs/deploy.md` § R2 review-input bucket,
`docs/runtime-configuration.md` (the orphan-retention setting) and
`src/store/review-input-store.test.ts` in the same change.

## Known limits

- The runner-side derivation of the `incomplete` verdict remains staged in the runner
  (`packages/runner/src/runtime-omp.ts`); `@mstar-harness/engine` owning it is an open
  follow-up, not part of this implementation.
- A truncation exactly at a line boundary cannot be detected: the platform supplies no truncation
  flag.
- The cap's own terminal Check category (`cap stop`) and its customer wording are owned by the
  operator duration plan. Until that lands, an attempt that cannot start or finish inside the frozen
  deadline reports the existing `budget-exhausted` outcome, whose Check summary names the budget
  window rather than the cap.
- A delivery the guard refuses is retried on the cap-only ladder `CAP_RETRY_DELAYS_SECONDS`
  (15 s → 30 s → 60 s → 120 s → 240 s, every level), which is shorter than every level's guard TTL
  floor. A delivery carrying a newer generation does not wait on it: it takes the `review_inflight`
  row over, and a stale generation acks `superseded`. With an operator cap above the floor the live
  row can outlast the ladder, so the last retry is ack-recorded as held rather than reclaiming the
  row — never a second execution. That drop is not the end of the obligation: it is recorded once per
  delivery in the successor outbox, and the route's recovery pass re-enqueues it after the guard has
  had time to release (claim 8).

## Settlement recovery owners (QC fix wave 1)

- `incomplete-settlement` selects a handoff whose launch row is absent, `failed` or `persisted`, and
  lost-reply-sweep selects `launched` without a result. A snapshot-backed row qualifies only through
  its own guarded expiry record (`expiryRecoverableSql`) or a pending refusal; otherwise it is the
  adoption lane's. A `provisioned` or `abandoned` row is selected by neither and is reported as
  operator-owned; an absent row is NOT operator-owned (cleanup may later turn it abandoned, and the
  diagnostic says which state was seen).
- A failure replay may not consume an attempt that still owns its publication: a non-terminal
  same-attempt journal, or a landed `publication` effect, keeps it out of both the selection and the
  write fence.
- A persisted result that never started publishing and landed no effect is adoption-capable, not a
  failure: ownership is `adoptionOwnedSql` in `src/store/review-route-store.ts` — a stored adoption
  input, a `persisted` launch, and neither a failure row nor a pending refusal — and
  `listAdoptionSettlements` selects it under that predicate. The generic lanes leave it owed, so
  nothing forecloses a later adoption of the same paid work. The settlement itself retries adoption
  within its step's bounded `retries`, and a transient pre-journal fault therefore costs no paid work.
- A persisted result whose publication never started and whose adoption faults on every pass keeps the
  documented crash-window lane (the unpublished selector) — that lane's failure is the deliberate
  terminal decision, not a generic replay of a caught read fault.

## The persisted-adoption lane (QC3-05 decision)

A paid result can be durable while its Workflow instance is gone. `collect` needs the prepared attempt,
which existed only in the step's recorded result, so the live path writes it down ONCE as a CHUNK
MANIFEST. Fixed 1 MiB chunks live under content-addressed keys
(`review-input-chunks/<sha256>`); a small manifest object under a fresh
`review-input-manifests/<appId>/<owner>/<repo>/<pr>/<head>/<attemptId>/<uuid>` key names their order and
the full snapshot's identity (bytes, SHA-256). Legacy whole-object pointers
(`review-input/<attemptId>/<uuid>`) and inline `workflow_input_json` rows stay readable and releasable;
the prefixes never overlap. The manifest key's path components are validated, never escaped, and a row
records the manifest key in `review_attempt_handoffs.workflow_input_key` while arming
`adoption_next_attempt_ms` — all BEFORE the paid step.

Publication is chunk-first, then manifest, then the pointer. Every chunk put is fenced by a durable
per-publication claim (`review_input_chunk_claims`), and an existing content-addressed object is reused
only after its size and digest verify; a conflicting object faults and is never overwritten. The
manifest's own key is fenced by `review_input_claims`. The pointer CAS additionally requires THIS
publication's live claim on every chunk it references; a retired claim makes the CAS insert nothing and
the publisher retries with a fresh manifest after re-ensuring its chunks, so it can never publish a
manifest whose chunks the GC removed. GC takes a deletion lock (`review_input_chunk_deletions`) before
deleting a chunk and re-checks that no manifest reference and no publication claim exists; a publisher
that claimed first is seen and the GC aborts, while a GC that locked first makes the publisher's claim
insert zero rows. A failed R2 delete keeps the lock only until the retention-bounded retirement pass.

Input ADMISSION is decided inside the prepare phase BEFORE any billing: the exact snapshot is inspected
against the platform ceiling `WORKFLOW_INPUT_MAX_BYTES` — the only limit; the workspace-configured
column is retired. The ceiling is derived from the INITIAL Worker preparation bound, not from the
sandbox transport and not from the Workflow step result: preparation still materializes the full input
in Worker memory, so `RUNNER_DOCUMENT_MAX_BYTES = MAX_RUNNER_INPUT_FILE_BYTES` (8 MiB) remains the
document/preparation ceiling and
`WORKFLOW_INPUT_MAX_BYTES = RUNNER_DOCUMENT_MAX_BYTES - PROVIDER_CONFIG_RESERVE_BYTES` (8,167,424
bytes). The README is honest about this: presigned URL delivery removes the Worker's second full read and
the full sandbox file write, NOT the initial preparation memory. `PROVIDER_CONFIG_RESERVE_BYTES` (221,184) is a NOMINAL reserve for the COMMON declaration
shape — `MAX_CUSTOM_PROVIDER_COUNT` providers, each a 2,048-byte base URL, up to
`MAX_CUSTOM_PROVIDER_MODEL_IDS` ids of `MAX_CUSTOM_PROVIDER_MODEL_ID_LENGTH` characters, plus JSON
shape and 4 KiB of fixed document members. It is not a bound on every accepted declaration: a
provider's `models_meta` repeats per-model entries (names and other metadata) and model overrides have
no fixed bound, so an ACCEPTED configuration can legitimately exceed the nominal reserve. The reserve
therefore never proves transport safety by itself: the admission ALWAYS measures the assembled
configuration exactly (`documentFitsTransport(artifactBytes, providerConfigBytes)`) BEFORE charging,
and an artifact plus its real configuration that does not fit is refused as a combined review-input
transport overflow attributed to `provider_config` (never to the artifact's heaviest fields, which may
have fit on their own). That measurement is BOUND into the
decision (provider-config bytes and digest), so a replay that resolves a different configuration is
refused before any new paid step — the stored-artifact path and the crash window (artifact stored, no
decision) re-prove the configuration rather than trusting a mutable settings read. PAYMENT is never
inferred from the admission: only a durable usage row for the attempt's own execution token counts as
"already charged". After the charge, a different OR unverifiable configuration classifies as
`review.input.config_changed` ("already charged … could not be verified … nothing further was
charged"); without charge
evidence a configuration that cannot fit is the ordinary pre-charge `review.input.oversized`
refusal, and one that still fits REBINDS the uncharged decision to the configuration the next charge
will use. The rebind is a CAS on the binding the caller read, and the refusal is guarded in its own
write (`NOT EXISTS` a usage row for the attempt's token), so a charge that races either step wins and
the honest post-charge classification applies; every lost write re-reads the durable facts instead of
assuming payment. A cached prepare replay (the step result replayed after the RP usage write failed)
therefore resolves the uncharged decision in the review step itself: rebind, charge ONCE through the
production charge path, then run — or record the existing atomic refusal and run nothing. The charge
is decided on CHARGE EVIDENCE, not on the binding: a replay whose configuration is unchanged is just
as uncharged. And the charge itself carries the decision guard in its usage INSERT — the attempt
unsettled, no no-charge refusal, and (when bound) exactly this provider configuration — so the
binding, the settlement, the refusal and the charge are ONE write-time authority in both orderings
(refusal then charge, charge then refusal). A lost guard writes no usage row and rolls the WHOLE charge batch
back — the RP-only month-profile pin, the Credit hold finalization and the ledger debit are all
dependent on the OWN usage row landing, so a lost decision leaves no pin, no consumed hold and no
debit. The caller then re-reads the durable facts and proceeds only when the durable usage row is its
own and the durable binding is still the configuration it billed; nothing executes on a decision that
moved. The fresh prepare charges with ITS measured configuration digest (never a fresh competitor
read); a bare pipeline call that owns no handoff row keeps the exempt path. An admission written
before the binding existed is UNBOUND, not "matching": while it is UNCHARGED the transport fit is
checked FIRST (an oversized configuration is the ordinary pre-charge refusal), then it is rebound to
the measured configuration before it may bill. Once CHARGED, an unbound admission is frozen: there is
no digest to prove what was billed, so it deterministically refuses — it is never rebound after
payment, and a real matching digest is required for the already-charged review path. Because the RP-only
metering catch absorbs a lost-decision charge fault and still returns `prepared`, the review-step
guard — not the prepare — is what prevents an uncharged execution. The refusal's recorded head is the
RESOLVED admitted head, never a nullable event head. The artifact-only window likewise refuses an artifact above the platform ceiling with the existing
atomic `review.input.oversized` record (that ceiling as the limit), never a retryable fault. A snapshot
above `WORKFLOW_INPUT_MAX_BYTES` is a DETERMINISTIC refusal — the
phase returns a terminal `review.input.oversized` record without charging, so the reservation the
preflight made is surrendered and no paid call starts. Its carrier and its one classified diagnostic
(measured bytes, limit and the heaviest retained field NAMES — attribution hints, never a partition and
never a value) commit in ONE D1 batch, and a replay CONSUMES the first recorded refusal instead of
re-reading the mutable bound.

An admission is bound to the ARTIFACT it approved: the FULL serialized snapshot (report context, target
bodies, recheck targets and evidence) is stored as the attempt's workflow input BEFORE the charge and
the decision records its digest, head, bytes and effective limit. The Workflow's `prepare` step hands
over only a REFERENCE (attempt, head, bytes, digest) — the `STEP_RESULT_MAX_BYTES` bound applies to
that step result, never to the input — and the `review` step resolves the reference from D1 before any
paid launch; an absent, corrupt or mismatched artifact throws (no paid work, no second artifact), and a
rebuilt snapshot that differs never replaces the admitted input. Scheduled collect resolves the same
artifact by the attempt's stored row, with no projection: the full input is what both the paid step and
recovery work from. An admitted snapshot keeps the existing charge path unchanged. A snapshot that cannot be serialized,
does not round-trip, cannot be stored or would redefine an existing input also REFUSES the paid step;
only the size refusal is terminal-by-classification — the others remain ordinary retryable failures.

`reconcileReviewRoute` runs the adoption family before the generic lanes:

- Selection needs a `persisted` launch, a stored snapshot, a due
  `adoption_next_attempt_ms <= now`, no landed `skip`/`publication` effect, and no journal past
  `prepared` (`sending`/`unknown`/`confirmed`/`applied` belong to publication/Check recovery).
- Ownership is a compare-and-swap on `adoption_next_attempt_ms`; `settle_attempt_ms` is untouched, so
  the publication and Check lanes keep their authority. A CAS loser does no work.
- The lane builds its own deps (`createProcessDeps` + `hydrateAttemptHost`) and calls the SAME journal
  resolution, `collectAttempt` and `publishAttempt` the live settlement uses. It never prepares,
  reviews or resolves a runner config, so it cannot pay again.
- A transient store read REJECTION before any journal re-arms the due time and keeps the result
  adoptable; a TYPED collect/publish failure goes through the existing failure settlement. A DEFINITE
  unusable artifact never becomes usable by waiting: a pointer the store answers `pointer-unreadable`
  or `object-missing`, or a body no admission verifies, re-arms inside the window and at/after the
  attempt's frozen deadline lands the guarded adoption-expiry failure (identity from the handoff and
  the admission, never from bytes nobody can verify), after which the settled-cleanup lane tears it
  down. The clock is never extended.
- The artifact is verified against its admission (head, UTF-8 size, digest) BEFORE both adoption
  branches: a same-attempt, same-head replacement with different bytes is never collected or
  published. A mismatch inside the window re-arms; at/after the deadline it settles the SAME terminal
  failure on the ADMISSION's head with no prepared bytes, then cleans up; a `failed` journal is
  settlement-only at ANY point in the window — it published no body, so the expiry guard admits it and
  the attempt lands its OWN terminal failure and cleanup (a non-failed journal still owns the
  outcome). The mismatch therefore cannot hold an already-paid result open without a terminal
  disposition, and never publishes unapproved content.

Generic isolation: a snapshot-backed persisted attempt with no refusal, no failure record and no
landed effect is excluded from `listIncompleteSettlements`, `replayEligibleSql`,
`listUnpublishedLaunchSettlements` and their write guards, so generic failure replay can never consume
it.

Compatibility: historical rows have both columns NULL and keep the old behavior. They cannot
reconstruct the prepared attempt — the Workflow checkpoint is not durable state — so the scheduled
host never guesses one; only the live instance can still adopt them.

### Object ownership, retention, privacy and rollback

**Ownership.** The bucket is private — no custom domain, no `r2.dev` endpoint, no public access. The
Worker binding reads and writes it; the sandbox reaches it only through short-lived presigned GET URLs.
`src/store/review-input-store.ts` owns the object layout, and a handoff row's `workflow_input_key` is the
only name an object has. Chunks are content addresses by construction; a manifest key is fresh at every
publication, and legacy whole-object keys stay unique. An object alone proves neither admission nor
payment: D1's admission decision and usage rows stay the authority. Settlement and cleanup clear the
pointer AND the manifest reference rows in ONE finality-guarded D1 batch first, then delete the manifest
and unlocked chunks best-effort; the cursor-paged release duty and the manifest/chunk orphan lanes retry
the R2 deletes after their retention windows, so no live pointer can lose its refs and no private byte is
silently leaked.

**Retention.** `platform.reconcile.artifacts.orphan_retention_ms` (24 h default, 1 h–30 d) is ONE
window for three duties: a publication claim must age that far before the claim-retirement lane may drop
it; an object no row points at and no claim fences is deleted only once it is that old; and a key at
least that old is never published into (the store abandons it and mints another). A reconciled pass runs
four bounded lanes. Release, claim retirement and the orphan sweep each keep a persisted cursor. Release
and the orphan sweep survive a PER-CANDIDATE fault: a row's own delete fault (release), or a failed head
or rejected delete (the sweep skips that key and falls back to per-key deletes after a rejected batch),
is counted while the cursor still advances, so one bad key cannot starve the rows behind it and the
failures return after the cursor wraps. Only a page-level fault — a lane's own listing or page query,
before any candidate is processed — ends that pass with the cursor unchanged, so later pages wait until a
pass succeeds; claim retirement also does not catch a per-claim D1 delete error, so that fault stalls the
same way. The backfill has NO cursor: it selects the OLDEST batch (`created_ms, delivery_key`) on every
pass and a fault aborts that pass, so a persistent fault on an early legacy row can keep later rows
un-promoted — they stay readable inline until it clears. An unreadable or DEGRADED policy read runs no
retention-dependent work at all — backfill, claim retirement and the orphan sweep each wait for a
trustworthy window instead of applying the default, which can be shorter than the configured one — while
the row-finality-driven release still runs.

**Privacy.** The bytes never enter a Workflow step result, a log line, an error, a diagnostic or an exec
argument: the step result carries only the reference (attempt, head, bytes, digest), and the sandbox
receives a small descriptor FILE with short-lived presigned manifest/chunk URLs plus runtime-only
fields. The runner validates every response, redirects are refused, and every URL is redacted from
errors. Presigned URLs are never logged, stored, or passed through argv, env or stdin. Credentials keep
their separate stdin channel and are never part of the input document or descriptor.

**Crash windows.** Publication is claim → object → pointer CAS → claim release → admission record, all
before the paid step; the CAS itself refuses a key whose claim was retired while the writer was paused.
A death after the claim leaves a key no sweep may take until the window passes; a death after the object
leaves unpointed bytes under a live claim, reachable as an orphan only after that claim retires; a death
after the pointer but BEFORE the claim release leaves both durable — the pointer is the stronger fence,
the orphan sweep still excludes the claimed key, and the retirement lane skips (never deletes) a claim
any row points at, so it is harmless and goes on a later pass once the pointer is cleared; a death after
the pointer but before the admission record is the documented stored-artifact window the next prepare
pass adopts and records; a pointer whose object is gone is repaired by MOVING it to a fresh claimed key,
never by rewriting the old one, while the attempt is still inside its window — at/after its frozen
deadline the definite fault expires through the adoption-expiry batch (see the adoption bullets above).
The launch fence and the attempt's own usage row stay the paid step's authority, so no window pays twice.

**Rollback.** The migration is additive: `workflow_input_json` is retained, still readable, and the
reconciler's backfill is the cutover; no release may drop it until a guarded migration refuses while any
non-null legacy value remains. A pre-R2 version is NOT a lossless rollback target once R2-only attempts
exist: it reads only the inline column, so a promoted attempt (inline value cleared, pointer set) is
snapshot-less to its adoption selectors. While the attempt's deadline is open the result merely stalls,
the object staying private and unswept; once the deadline passes the pre-R2 unpublished lane records a
terminal failure for work it cannot see, and the pointer and object cannot undo that row. Roll back only
to an R2-aware version or forward-fix; a pre-R2 rollback requires a verified drain in which no
pointer-backed attempt still owes publication or settlement.

### Exclusive adoption ownership and terminal rules

`review_attempt_handoffs.adoption_fence` names the host that owns one attempt's adoption right now
(JSON `{owner, until}`): the live Workflow (`owner` = the attempt id, `until` = its frozen deadline) or
the scheduled lane (`owner` = `adoption`, `until` = its retry instant). The selector, the CAS and the
live collect entry share ONE predicate: the fence is free when it is absent, expired, or already held
by the asking owner. A live owner blocks the scheduled lane entirely; a stale owner is replaceable by
CAS; a release only clears its own owner. The live collect entry acquires before it reads or stages,
and a live host that cannot acquire hands off — it publishes nothing and concludes no Check.

Terminal rules: `applied` is NOT a silent success — it is owed to the Check reconciler until the Check's
own discharge is durable. A `failed` journal is owed to the publication lane until its terminal mark
and settlement are durable. An expired journal-free row settles through an explicitly classifiable
`failure`/`publish` record and cleanup, never a plain `Error` (which classifies as null); a journal
that appeared since the CAS keeps its own recovery and receives no failure effects.

Effects are emitted from durable receipts only: the route reports `publication` when the attempt's
journal is `confirmed`/`applied`, and `failure-row` only when the settlement's record exists.

### Claim tokens and the expiry write guard

The adoption claim's due instant IS its identity: `claimAdoption` writes
`adoption_next_attempt_ms = T` and `adoption_fence = {owner:'adoption', until:T}`, and every later write
of that pass carries `T` as its token. `stagePublication` refuses an INSERT when a PRESENT fence's
owner/until differs from the caller's token (a replaced host cannot stage after a takeover); an absent
fence keeps the legacy behavior. `advanceAdoption` requires the same token before re-arming, and the
expiry failure row plus its settle-once mark land in ONE guarded D1 batch whose predicate re-proves
the snapshot, the persisted launch, the absence of any same-attempt journal, the absence of a
`skip`/`publication` effect AND the exact claim token. The batch's `meta.changes === 1` is the only
`failure-row` receipt: a pre-existing row or an ON CONFLICT no-op proves nothing. Cleanup runs only
when that receipt exists; a lost guard leaves the row (and its container) to its actual owner.

### Final adoption rules (QC3 close-out)

- A host that cannot take the lane is OWED, never `ok`: a denied live collect entry and a same-attempt
  staging loser both return an unknown/owed disposition carried through `adoptStoredResult` to the
  Workflow, naming the publication/adoption owner that must finish the attempt.
- A pre-send rejection discharges only when `markPublicationFailed` landed the terminal journal AND
  the Check/handoff effects are durable; a refused mark stays owed to the publication lane.
- An `applied`/`failed` journal is consulted together with the handoff's own `settled_ms`, never on
  phase alone: `ok` requires a durable completion fact.
- The snapshot is validated against the AUTHORITATIVE row: payload identity, frozen deadline, and the
  handoff's `reviewedHeadSha` whenever it exists (the payload head otherwise) — a delivery whose event
  head went stale still reviews, and snapshots, the head the checkout landed on. Cleanup's
  inflight identity is rebuilt from the handoff payload and attempt id, never from snapshot nesting; an
  unverifiable identity refuses with no side effects.
- Diagnostics are withheld, not guessed: until a USABLE exact credential set is loaded (the read is
  bounded at 500 ms), a failed step writes fixed fields only (`error_class` null, a fixed withheld
  detail). Producer-side exact redaction runs on the complete text before any bound.

### Terminal expiry is two-phase

The guarded expiry batch records `failure-row` (and its effects) while leaving `settled_ms` NULL until
every obligation the handoff's own plan requires is proven; the existing post-insert Check/KV steps and
the final mark complete it, and cleanup follows only the final settled proof. If the pass is interrupted
after the insert, the row stays recoverable through ONE narrow exception to the adoption exclusion: a
snapshot-backed row with the exact attempt-keyed `review.publish.deadline_spent` failure row, a set
`settling_ms`, no journal and an incomplete effect set may be finished by the generic incomplete lane.
No other snapshot-backed row is reopened.
