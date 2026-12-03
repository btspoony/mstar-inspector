# ADR: A pending unknown settlement is a read projection

Status: implemented — shipped with the pending-settlement block on the pull-request failures surface
Spec: docs/specs/feature/review-lifecycle.md § 7.7 Publication journal, complete payload and crash recovery

## Problem

A paid review attempt whose outcome could not be observed settles `unknown`:
the launch row stays `launched` with no `result_outcome`, an observation and one
`review_unresolved` warning are recorded, and nothing else is written. The PR's
slot stays held by `PAID_STATE_UNKNOWN` past the admission lease's expiry, and
only the lost-reply lane — the `*/15` sweep, once `now − review.lostReply.settle_ms
≥ deadline_ms` — can settle it. Until then the operator saw nothing: the failures
surface lists recorded `review_failures` rows, and this attempt has none by
design. A terminally failed paid attempt stayed invisible for 43 minutes while
holding the PR's slot, and the head's `reviewing` badge kept reading `live`
because an inflight row existed, so the surface implied work in progress that
nothing was doing.

Every fact the operator needs was already durable — the handoff row's observation
and `settling_ms`, the launch row's state and `launched_at_ms`, the handoff's
`deadline_ms`, and the inflight row's expiry — but no read named them together as
one attempt's state.

## Decision

The pending unknown settlement is a projection over durable rows, read on the
pull-request failures surface. Nothing is written earlier than today.

### One projection, selected by the settlement's own predicate

`pendingUnknownSettlementsSql` (`src/dashboard/apps-store.ts`) is the pending
SELECT over `review_attempt_handoffs h JOIN review_launches l ON l.attempt_id =
h.attempt_id LEFT JOIN review_inflight i` (installation / lower-cased owner /
lower-cased repo / `pr_number` from `json_extract(h.payload_json, …)`, AND
`i.attempt_id = h.attempt_id`), added by `listPullRequestFailures` as the fourth
statement of the failures section's batch when a settle window is supplied.
Selection is exactly the shape the settlement left behind: the shared
`pendingUnknownPredicate(h)` from `src/store/inflight-store.ts` (the same text as
`PAID_STATE_UNKNOWN`), `h.settling_ms IS NOT NULL AND h.settled_ms IS NULL`, and
the addressed PR's identity from `payload_json`. Nothing about an observation's
class, an error's text or a filename is read: a row is pending because its rows
say so.

The predicate backs both capacity guards and the projection, so their meaning of
"pending unknown" moves together. The lost-reply lane still spells the same
shape in its own statements (`listLostReplyLaunchSettlements`,
`LAUNCH_STILL_LIVE_SQL`); a change here must be mirrored there.

### Scope is bound to the payload's original target

Handoffs carry no `target_id`, so the projection joins `review_targets` on
`t.id = json_extract(h.payload_json, '$.targetId')`: the target that owned the
review at admission. The workspace-or-target arm `ledgerScopeSql` expresses for a
ledger row is then applied to THAT row (`t.workspace_id = ?` for a workspace,
`t.id = ? AND t.workspace_id = ?` for a target), with `deleted_at IS NULL`.

The owner of a handoff is never resolved by matching the current `app_id`,
`installation_id`, `owner` and `repo`: that shape answers publication ownership,
and used for authorization it lets a soft-deleted target re-added under another
workspace inherit the old pending observation and the capacity hold. A
soft-deleted target keeps its own workspace from listing its pending row, exactly
as every other ledger surface does.

A payload without `targetId` — a genuinely target-less legacy handoff — joins
nothing and is excluded under every scope. It never infers authorization from a
target created afterwards, so those rows stay invisible on this surface: residual
R-4 (medium), accepted by the plan rather than answered with an ops-only surface.

### The page states eligibility and the cadence, never a settlement instant

The row reports the observation (`code`, `message`, `cause`), the attempt id, the
launch and deadline instants, the settle window it was read with (and whether
that read degraded to the default), `settlement_eligible_at_ms = deadline_ms +
settle_ms`, and `capacity_held`. The surface renders the eligible instant, the
sweep cadence (it runs every 15 minutes) and the condition the selection
enforces — a pass settles an eligible row when it reaches and processes it —
because nothing more is guaranteed: one pass selects at most 25 attempts, and a
failed selection or a failed per-row batch leaves an eligible row pending. It
never names a settlement instant or a "next sweep" that settles the row. A
legacy attempt with no frozen deadline has no eligible instant at all and says
so.

A degraded window is labelled as such: when `settle_degraded` is true the
rendered instant is marked an estimate, because `getLostReplySettleMs` fell back
to the 15-minute default after a failed or invalid read while the sweep may be
running with a different window. Capacity is stated as its own fact
(`capacity_held`), never as a release time tied to eligibility.

`capacity_held` is `inflight_expires_at !== null` on the row joined for THIS
attempt. `ACQUIRE_SQL`'s `NOT EXISTS (paid unknown)` guard keeps any other
attempt from replacing that row while the launch row holds, so the joined row is
the one holding the slot.

### One batch, one bounded window

`pullRequestRecordsRoute` awaits `getLostReplySettleMs` first — one settings read
— and then adds the pending SELECT as the fourth statement of the failures
section's existing `db.batch`. The SELECT shares that batch and adds no round
trip of its own; the settings read is one additional D1 call before it, and the
SPA prefetches the failures family on every successful pull-request open, so it
is on the normal page-load path. Neither cost was measured. The projection is
capped at 25 rows per PR: a pending settlement is not a record section and is
never paged away by the failures pager.

## Alternatives considered

- **Write an early `review_failures` row at settlement.** Rejected: settlement
  records are attempt-keyed guarded inserts, so a row written early suppresses
  the real settlement's record; and it would name an attempted effect as an
  observed one, which is the distinction the whole failure-class contract is
  built on.
- **Add a status column or a pending-settlements table.** Rejected: no confirmed
  requirement needs one. Every fact the surface shows is already durable on the
  handoff, launch and inflight rows; a second copy needs a writer in the
  settlement path, a migration, and a reconciliation duty the projection does
  not have.
- **Show it only as a head badge.** Rejected: a badge states that something is
  off but not which attempt, what was observed, when it launched, when it became
  eligible, or that the slot is still held — the five facts an operator needs to
  decide whether to wait for the sweep.
- **Resolve the handoff's owner through the current App + installation +
  repository identity.** Rejected: that answers publication ownership, not
  tenancy. A target soft-deleted while its attempt is pending, then re-added
  under another workspace, matches the same App and repository names, so the old
  pending observation and capacity hold would appear in the new tenant's page.
- **Compute eligibility in the sweep or on the server clock.** Rejected: the
  sweep's cadence and the operator's clock are different instants. The page
  states the eligible instant the selection code enforces and leaves the
  comparison to the reader's clock.

## Consequences

- **Five operator facts, one row.** Each pending attempt shows its attempt id,
  its observation (code, message, cause), its launch and deadline instants, its
  eligible instant with the settle window's health, and that it holds the PR's
  slot. A surface that drops one of them no longer explains the hold.
- **Wording rule.** The projection cannot promise a settlement instant or a
  settlement pass, so the copy states eligibility, the 15-minute cadence and
  that a pass settles an eligible row only when it reaches and processes it;
  capacity is stated as its own fact and a degraded window is labelled an
  estimate. Naming a settlement instant, or a "next sweep" that settles the row,
  would claim more than the selection proves.
- **One predicate for capacity and projection.** `pendingUnknownPredicate(alias)`
  (`src/store/inflight-store.ts`) unifies "launched with no outcome" for
  `PAID_STATE_UNKNOWN` bound to `r`, `ACQUIRE_SQL`'s conflict guard bound to
  `review_inflight`, and `pendingUnknownSettlementsSql` bound to `h`. The
  lost-reply lane keeps its own literal copies of the same shape
  (`listLostReplyLaunchSettlements`, `LAUNCH_STILL_LIVE_SQL`); any change to the
  helper must be mirrored there.
- **Residual R-1.** The PR head's `reviewing` badge still reads `live` while a
  pending unknown settlement holds the slot, because an inflight row exists. The
  pending block is what explains the hold; the badge itself stays as-is.
- **Residual R-4.** A genuinely target-less legacy handoff — a payload with no
  `targetId` — can never be listed, because authorizing it would need the
  current-target inference this record rejects. Its attempt is still settled by
  the lost-reply lane; only this surface stays silent about it. No ops-only
  surface answers it in this plan.
- **Binding is original-target only.** A future reader that wants to resolve the
  handoff's owner must use `payload_json.$.targetId`. Matching the current App and
  repository names instead would move one workspace's pending observation and
  capacity hold into another workspace after a soft-delete and re-add.
- **Evidence.** `tests/dashboard/apps-store.test.ts`, "a pending unknown
  settlement is listed with its observation, deadline, eligible instant and held
  capacity", "a healthy in-flight attempt and a settled failure are not pending",
  "a legacy unanchored pending row with an original target reports no eligible
  instant", "a target-less legacy handoff is excluded from the workspace-scoped
  pending projection" and "a soft-deleted target re-added under another workspace
  does not leak its pending row"; `tests/dashboard/workspace-scope-routes.test.ts`
  and `tests/dashboard/target-scope-routes.test.ts`, "the failures page carries
  pending unknown settlements, never another scope's"; the SPA interaction case,
  `tests/spa/pull-request-detail-interaction.test.tsx`, "the failures family
  lists a pending unknown settlement with its eligible instant and attempt id".
- **No migration, no new writer.** The projection adds a read and a response
  field only; a future change that makes it a write belongs to the settlement
  lane, not to this surface.
