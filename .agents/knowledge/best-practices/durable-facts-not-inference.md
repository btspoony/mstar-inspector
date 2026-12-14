---
module: review attempt lifecycle
date: 2026-11-21
last_updated: 2026-12-15
problem_type: best_practice
category: best-practices
severity: high
tags:
  - attempt-lifecycle
  - d1
  - state-machine
  - idempotency
  - evidence
applies_when:
  - designing the lifecycle of a paid, unobservable process
  - a decision currently rests on a counter, a timeout, an error class or a local flag
---

# Inference is not evidence: designing attempt lifecycles around durable facts

**Problem class:** a pipeline that must decide *what happened to a paid, unobservable process* — collect its result, destroy its container, release its capacity, settle its Check — keeps reaching for something cheap and available: a counter, a timestamp, a timeout, an error class, a local variable. Each of those is a guess dressed as an observation, and every one of them produced a defect that survived multiple review rounds.

**What the reviews actually found, in order of how late they were caught**

| Guess | What it looked like | The defect it caused |
|---|---|---|
| an in-memory counter | `inFlightRuns` | a container destroyed while its paid child still ran |
| a duration | "it has been longer than the timeout" | same, one layer up |
| a local flag | `runnerStartedAt` unset ⇒ never paid | a resumed host destroying a running attempt |
| an error class | `TypeError` ⇒ the call did not land | admitting a second run beside a live one |
| a message substring | `"already exists"` ⇒ the instance exists | believing a create succeeded when it did not |
| an entry mark | `settled_ms` written at the start | a settlement certified as done that never ran |
| "no row" | absent ⇒ nothing was provisioned | a second cleanup releasing capacity a first still owned |
| a derived key | recompute `attempt_key` at publication | associating the wrong Check row |

**The shape of the fix, stated once**

1. **A row, not a variable, owns the decision.** The attempt row carries its state, and the state schema couples each state to its facts (`CHECK ((result_json IS NOT NULL) = (state = 'persisted'))`). Recording an outcome *is* the transition; there is no state in which "terminal but missing its fact" can exist.
2. **Destruction is authorised by a claim, not by a read.** Cleanup writes the row into a cleanup-owned state and destroys only when that write reports the row. "There is no row" is a state read like any other and gets the same treatment.
3. **Only two facts authorise destruction:** the paid call returned a status and that outcome is durably written, or the attempt never reached the paid call. Everything else — rejected exec, lost reply, stream error, timeout, restart, expired lease — is `unknown`, and `unknown` destroys nothing and releases nothing.
4. **Every rejection is `unknown`.** Provisioning claim, marker claim, replay proof, launch claim, result write: six paths, one rule. A rejection does not tell you whether the effect landed.
5. **A phase records only what it observed.** The phase that sees a nonzero exit writes `failed`; nobody infers it later from a local absence.
6. **Identity is frozen at creation** (key *and* generation) and read from the row afterwards. A moved head is a new attempt, not a mutation of the old one.
7. **Completion is proven, not entered.** A mark either records which effects landed and replays the rest, or it does not exist.

**Why this matters more than the numbers**

The first production framing was "we need more than 900 s". The actual defect was that *execution lifetime was tied to a queue message*, which left every guarantee — one paid call, one hard stop, one owner — to be re-derived inside a box with no room for them. Fixing the number would have moved the boundary; the six-state row removed the need to guess.

**Transferable tests**

- *A test that cannot fail is not evidence.* Every contract claim needs a mutation: revert the fix, watch the named test go red. Review found three tests that asserted a shape both before and after the fix.
- *A record written after its effect cannot recover it.* Order every handoff record before the thing it protects.
- *A partial-completion record needs a named replayer*, or it is a silent stall. Name the owner, the quiet window and the row bound.
- *An interruption test beats a happy-path test* for anything that spans a process boundary: seed the failpoint where the host dies, not the state you hope it left.

**Known limits, recorded rather than papered over**

- A container suspended between reading its clock and starting its bound may overrun; no SDK watchdog exists.
- A stranded container has no verified absolute reclamation bound.
- Exact-value redaction misses a transformed echo; a shape pass corrupts the envelope.
- A settlement replayer grown under review pressure needs a design pass, not another patch.

## Terminal status and settlement evidence

Terminal failure and settlement recovery apply the same rule at a narrower boundary:

- **Persist the limiting clock before the side effect.** A stop fact records whether the tier ceiling or the derived cap limited the attempt; the Check category is a pure mapping from that fact, not from the phase window or whichever writer arrives first.
- **Bind the fact to the exact owned Check.** An early or late Check claim must freeze its own `(attempt_key, generation)` before the stop is recorded. Head SHA and “latest generation” are not ownership proofs.
- **A read used to justify a write must be lossless and atomic with its guard.** Read launch cardinality and the raw JSON leaf in one statement, preserve JSON text/type through the snapshot, and treat unreadable evidence as unknown rather than absent.
- **Only current proof discharges a current obligation.** A previously stored `check` effect cannot satisfy completeness after the Check reopens; the settlement write re-evaluates proof.
- **A terminal disposition needs an exact missing set.** Dead-lettering re-checks proof, refusal-marker presence, and recheck obligations in the same UPDATE. A marker or obligation that appears after the plan read leaves the row selected.

These rules turn recovery from “retry until something sticks” into a bounded state machine: usable evidence wins, stable unusable evidence permits the generic fallback, and unreadable evidence defers.

## Corollary: a surface may not claim more than its evidence

The same rule applies to what an operator *reads*, not only to what the system stores. Three shapes recurred across the duration report and its write control:

| Shape | What it looked like | What replaced it |
|---|---|---|
| A distribution that silently drops what it cannot measure | percentiles over a cohort whose end boundary was written early | five counted exclusions with a tested accounting identity, disclosed on the surface |
| A number the store may not hold | the card rendering its own save echo | re-read after save; on any doubt show *that it does not know*, never a candidate value |
| A statement broader than the record | "obligations are proven closed" / "every sample has a concluded Check" | the conditional the code actually implements |

Two rules fall out, both cheap to apply and expensive to skip:

1. **A rejection is not an observation.** A 4xx proves the store did not change *this time*; it says nothing about what happened between the last read and now. Re-read, or show unknown.
2. **A sentence must be derivable from the selection code.** If a claim needs a condition the code does not enforce, the sentence is wrong — not the code. "Where the attempt has a frozen Check" is honest; "every sample has a concluded Check" is not, even when most do.

The failure mode this prevents is quiet: nothing errors, no test turns red, and an operator makes a costly decision on a number that was never true.

## Settlement replay and admission boundaries

The settlement replayer is a state machine over durable facts, not a retry loop over timestamps. The following invariants held across its dead-letter, admission, and publication-ownership bugs:

1. **A terminal disposition is state, not a selector side effect.** Every selector and shared transition that can restart or rewrite the row must honor `settlement_dead_letter`; clearing one timestamp is not terminal if another lane can select the row again.
2. **Current proof outranks stored effects.** A `check` written by an earlier pass is a historical claim. Strip it and re-derive the frozen `(attempt_key, generation)` proof inside the settlement UPDATE and its completeness check.
3. **A preflight read is not a claim.** Re-evaluate launch, skip, settled, and dead-letter eligibility in the guarded transition that takes the row and in failure-changing writes. A no-match must stop before effects.
4. **A transaction is not a shared predicate.** Every statement in a guarded batch needs the same current authority; a zero-row UPDATE does not roll back a preceding INSERT. The effect mark must also prove the fact it certifies exists.
5. **Admission and the async handoff need one stable identity.** A fresh attachment UUID generated inside an enqueue hook cannot be found by the pre-hook admission check on redelivery. Reuse the ingress delivery id, and give an abandoned delivery one stable replacement generation so duplicates cannot pay twice.
6. **Replay identity, not execution policy.** The replacement preserves the admitted delivery key and head but uses the bot selected for the redelivery. A dedupe marker must carry the original identity and every signed discriminator, including the rerun id.
7. **Abandonment is delivery-scoped, not head-scoped.** The replayer records D1 abandonment and never mutates the head-wide KV claim. Worker admission lets `done` outrank abandonment and lets abandonment override a stale `1`; a late replayer write therefore cannot replace a newer claim.
8. **One marker must mean one owner across every write.** `settle_attempt_ms` identifies recovery ownership for journal staging, live settlement, Check intent, and dispatch. The dispatch claim re-checks the marker and lease liveness in the same UPDATE; an early read is not a fence.
9. **A zero-request pre-send refusal is not a failed attempt.** Release the exact lease without incrementing attempts, setting backoff, or writing a false dispatch reason. Apply this to terminalize, skip completion, and missing-adapter paths, or a one-attempt recovery budget is gone before recovery can send.
10. **A failed webhook has no automatic redelivery.** When a D1 admission fault rejects the request, document manual GitHub redelivery as the recovery owner or implement a durable retry path; never claim the platform will retry it.

These rules make the recovery boundary explicit: the store proves ownership, the write enforces it, and admission honors the durable fact rather than a timing assumption.

## Admission is a durable decision about an artifact

A deterministic pre-execution refusal is a decision, not an error string. The review input bound exposed four requirements that generalize to other admission gates:

1. **Decide before the side effect.** Measure and record admission before charging or starting the paid step. A terminal refusal must release its reservation and leave no usage row.
2. **The decision names the artifact, not merely its size.** Store the admitted bytes and bind them with a digest and head. A retry that rebuilds a larger or simply different snapshot must run the stored artifact or stop; it cannot inherit admission from an earlier measurement.
3. **Commit the decision and its required diagnostic together.** Carrier plus classified event belong in one batch. Recovery consumes the complete pair, never a half-written decision. A unique index makes repeated delivery idempotent without relying on callback ordering.
4. **Keep paid input and recovery projection distinct.** The full prepared input is stored as a private R2 object; Workflow handoffs carry only a small reference. Collect/publish applies its compact projection at the boundary, so neither paid replay nor scheduled recovery silently receives the other's representation.
5. **Classification and transport confirmation are separate facts.** A durable input refusal removes the need to wait for publication proof, but `conclusion_unproven` becomes false only after the remote Check identity, conclusion and text match. Missing or mismatched remote evidence stays unproven on every pass.

The general test is interruption at each boundary: after the object write, after the durable publication claim, after the pointer CAS, after the charge, and during Check recovery. Each test asserts the same decision and the same admitted bytes, not merely that a retry eventually returns.

## Cross-store publication needs a durable fence

R2 and D1 do not share a transaction. Moving full review-input bytes from D1 to R2 makes that boundary explicit:

1. **Insert a durable claim before writing the object.** `review_input_claims` names the fresh object key and attempt. The orphan reaper excludes both pointers and claims, so it cannot select an object whose writer is still in flight.
2. **Guard the pointer CAS with the claim.** The pointer becomes visible only while its claim still exists. Claim retirement and pointer publication therefore cannot cross: either the CAS sees the claim and the pointer protects the object, or retirement won and the writer starts with a fresh claim/key.
3. **Transfer protection explicitly.** A successful pointer CAS removes the claim; the pointer is then the reaper fence. A crash between CAS and claim removal leaves both, which is safe because retirement skips referenced claims.
4. **Never repair by rewriting a reaper-selectable key.** A missing published object is repaired through a fresh claimed key and pointer CAS. Unique keys alone are insufficient: a delayed reaper can delete a repaired object at the same key after its final head check.
5. **Bound every maintenance scan.** Release and retirement lanes persist a cursor, including past referenced or failing candidates. Orphan listing pages isolate candidate head/delete failures so a bad object cannot pin later pages; a page-level listing or fence-read failure still waits for a successful pass.
6. **Degraded policy is not a shorter policy.** A failed retention-setting read skips retention-dependent backfill, claim retirement and orphan deletion. It never authorizes deletion with a fallback window.

Time-based freshness checks are useful diagnostics but not a publication fence: any check-then-CAS sequence can pause past the retention window. The durable claim is what makes the interleaving safe. Keep transient object reads retryable before settlement, but never retry a definite missing/mismatched artifact as though it were transport failure.

## Guarded target ownership and authorization writes

Target writers apply the same rule at the other end of the lifecycle: a decision is durable only where the write enforces it. The live `review_targets` row is the ownership fact; an installation attachment proves only that the installation is visible. Six shapes hold across admission, creation, detach and reads:

1. **A guarded batch statement that changes zero rows is a refusal, not a no-op.** Each statement in a `db.batch` runs against the facts as of that statement, and a later success does not undo an earlier zero-change statement. End the batch with a probe that names a zero-change refusal instead of leaving a silent partial write — `createAdmittedTarget` in `src/dashboard/apps-store.ts` pairs the shared create/revive writes with `createTargetClassifySql` and `targetActorProbe`, and `remove` in `src/dashboard/targets-store.ts` distinguishes `forbidden` (lost authority) from `not_found` (already gone or superseded).
2. **One admission gate, parameterized only by proven authority.** `targetAdmissionGate` in `src/dashboard/targets-store.ts` refuses retired workspaces and any known-removed installation tombstone, and admits App ownership or a live legacy binding of the target's own installation. The unproven create (`repositoryProven` absent) accepts only those two branches; the proven create (`createAdmittedTarget` with `repositoryProven`) adds an attachment of the same installation, keeping a forged repository id out of a workspace that holds no installation of it. A bare attachment never admits a new target, and the gate is spliced into the INSERT, revival and classifier while `canUseRepo` applies the delivery-side `repoAdmissionSql` counterpart.
3. **The all-NULL placeholder is stricter than an owned target.** `canUseRepo` demands a live target matching the delivery's repository identity plus the delivery admission (`repoAdmissionSql`: attachment, live legacy binding, or App ownership), so one repository cannot ride on another target of the same workspace. The bot's single all-NULL placeholder names no repository anyone added: `bindRepoIdentity` admits it only under `standingAdmissionSql` (App ownership or a live legacy binding), re-checked inside the UPDATE alongside the single-placeholder and duplicate checks, and returns null on a zero-change race so the delivery drops like a miss.
4. **Creation and detach enforce authority inside the write.** `createAdmittedTarget` puts `managerGateSql`/`targetActorGateSql` on both the revival and INSERT, with duplicate, legacy-ambiguity, plan/platform and tenant gates still inside the batch, so a demotion or unshared App between the route read and the write refuses the row itself; the classifier names the gate that failed. `remove` soft-deletes the live target in one batch with the live owner/admin membership guard and an optimistic `updated_at = expectedUpdatedAt` stamp, so a demotion or a detach-then-revival between lookup and batch changes zero rows. Detach releases no separate claim: the live row is the ownership fact, while `workspace_installations`, history and `target_id` rows stay for revival.
5. **Read authorization facts per response; cache only upstream data.** `InstallationReposCacheBucket` in `src/dashboard/index.ts` holds GitHub's own repository listing, while live targets, attachments, legacy bindings and placeholder rows are re-read for every response. An in-memory authorization view invalidated on write cannot be authoritative: another isolate's write never reaches this isolate's cache, so a page built from it offers a repository another workspace already took.
6. **Association needs the strongest readable proof, and fails closed.** Credentialed attach/connect uses `proveInstallationVisible`: the App JWT confirms the installation belongs to this App and the user token sees it in `GET /user/installations`; an unreadable or not-visible proof refuses. Creating a repository target that is not already admitted needs GitHub's repository-admin bit for the acting user (`repositoryProven`); an installation or user-visible membership alone is never enough to add a repository.
