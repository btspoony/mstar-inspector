---
module: admin-webhook-cron-hot-paths
date: 2026-12-06
problem_type: best_practice
category: best-practices
severity: medium
tags:
  - d1
  - n+1
  - cron
  - hot-path
  - index-plan
  - best-effort
applies_when:
  - collapsing sequential D1 reads on a Worker hot path
  - hoisting loop-invariant reads in a nested selection walk
  - grouping per-event bookkeeping writes that must not change the response
  - adding or reshaping a Cron maintenance lane with protected rows
---

# Hot-path performance changes that keep their contract proofs

## Context

A performance pass that only counts round trips can speed a request up and still
break the contract silently: a zero-read fast path acquires a read, refusal
ordering moves because a fail-closed decode now runs earlier, a "batch" widens a
write failure domain, or a bounded prune never drains because the rows that
cannot be deleted sit in front of the cap. The operator runtime card, the PR
webhook's bot selection, and the Cron sweep lanes each needed fewer round trips,
and each needed the old guarantees to remain provable afterwards.

## Guidance

### 1. Keep a zero-read shortcut a ZERO-read path

An own-bot delivery returns before any quota read; that shortcut is the reason
the shared-bot quota cost is acceptable. Preserve it structurally, not by
happening to pass:

- Keep the shortcut before the reads, not inside them. `selectReviewBot`
  (`src/worker/select-review-bot.ts`) returns for an own bot and for
  `self-hosted` before `readSharedBotPlan` or `readSharedBotReads` is called.
- Check the cheapest gate first. `readSharedBotPlan` runs once per delivery, and
  a plan without the shared-bot capability is refused (or falls through to an own
  bot further down) before any quota statement is issued, even when the quota
  tables are unreadable.
- Never widen the zero-read query to make the shared path cheaper. `CHAIN_SQL`
  may project `r.multiplier` because `review_bots` is already joined; a
  `LEFT JOIN bot_quota_overrides` would charge the shortcut a quota read even
  when the row is never used.
- Prove the shortcut by statement counting, not by behavior. A test that only
  shows the delivery succeeded cannot tell a real shortcut from a workspace with
  room; `tests/worker/select-review-bot.test.ts` pins the count and asserts zero
  matches for the quota-table set.

### 2. Snapshot what the loop cannot change

When a nested walk re-reads the same workspace-level facts for every candidate,
hoist them into one snapshot at the first point they are needed:

- `readSharedBotReads` reads the profile and plan ceilings, the chain's overrides,
  and the chain's month usage in one `db.batch()`, plus one workspace-wide sum.
  Nothing writes between candidates, so every candidate is judged against the
  same values the old code would have re-read.
- `reads ??= await ...` makes the snapshot lazy: an own-bot or `self-hosted`
  delivery never pays for it, and a plan without the capability never reaches it.
- Do the same per request. `readRuntimeSnapshot` (`src/admin/index.ts`) issues one
  batch of the runtime card's seven reads and parses the results with pure
  helpers; a failed batch degrades to explicit nulls instead of a half-read card.
- State where a fail-closed decode now throws. Hoisting moves the throw from
  mid-loop to the first eligible candidate; if that changes a refusal ordering,
  split the capability gate out of the snapshot so the refusal still happens
  first.

### 3. Bind a chain as one JSON parameter, not N parameters

A statement bound once per element is capped by the driver's parameter limit, so
a long chain becomes a latent failure rather than a slow query. Bind the chain
once:

```ts
const botIdsJson = JSON.stringify(botIds);
db.prepare(
  `SELECT bot_id, monthly_rp FROM bot_quota_overrides
    WHERE workspace_id = ?1 AND bot_id IN (SELECT value FROM json_each(?2))`,
).bind(workspaceId, botIdsJson);
```

The parameter count stays constant regardless of chain length, and `json_each`
keeps the set semantics of `IN (?, ?, ...)` without chunking or extra round
trips. Regression-test the longest supported chain, not a two-bot one.

### 4. Group best-effort writes, then name the failure domain

Four independent bookkeeping writes on the webhook face were four round trips.
Grouping them is right only if the group's failure is acceptable:

- `appsStore.recordWebhookBookkeeping` → `runWebhookBookkeeping`
  (`src/dashboard/apps-store.ts`) issues the delivery row, the optional pull
  request upsert, the `last_webhook_at` touch, and the optional installation
  upserts as one `db.batch()`.
- `db.batch` is transactional, so one fault leaves the whole group unwritten.
  That is acceptable here because the response is already decided and every
  member is best-effort; each member still reports under its own warn event.
- Never group a write the response depends on with best-effort members. The
  reject path awaits its delivery record alone and runs no other write.
- Choose explicitly between `Promise.all` (partial success, several failure
  domains) and `db.batch` (all-or-nothing, one failure domain), and record the
  reason next to the group. Batching store-owned methods can also mean
  re-spelling their SQL in the caller; that cost belongs in the decision.

### 5. A maintenance budget is configuration, not a constant

A hard-coded cap turns a platform guess into an untunable code path. Put the
budget on the operator settings surface and read it once per invocation:

- `pruneExpiredInflight(db, Date.now(), settings.inflightPruneCap)` takes its cap
  from `platform.sweep.inflight_prune_cap` (`SWEEP_RULES` in
  `src/dashboard/runtime-config-store.ts`): absent row falls back to `100`,
  bounds are `1..500`, and `parseSweepSettings` also falls back on a read failure
  or an out-of-range stored value.
- The sweep reads its settings once; derived parsed values (including
  `parseSweepSettings`) are threaded through the run instead of re-reading a key
  per lane.
- Test with a non-default cap, not the fallback. A suite that only exercises the
  default cannot show the setting is actually bound to the delete.

### 6. Bound the prune, and rotate past a prefix it cannot delete

A capped `ORDER BY … LIMIT` over the deletable set cannot make progress when the
rows it must keep are larger than the cap: every pass inspects the same protected
prefix. Split selection from deletion instead:

- `pruneExpiredInflight` (`src/store/inflight-store.ts`) selects a capped slice
  ordered by `(expires_at, installation_id, owner, repo, pr_number)` after a
  persisted cursor (`inflight_prune_cursor`, `migrations/0139_inflight_prune_rotation.sql`),
  so successive sweeps walk the table and each rotation costs one inspection
  pass over the protected prefix.
- Re-apply the stop-proof guards in `PRUNE_DELETE_SQL`, after selection. Guards
  applied only to the candidate query would block the prefix out of every slice;
  re-checking at delete time also covers a lease renewed or a launch recorded
  between the select and the delete.
- Exclude `PAID_STATE_UNKNOWN` rows and attempts with an unrevoked
  `review_launches` lock: they are another attempt's stop proof.
- Return the driver's `meta.changes` and keep the lane warn-only, so a prune
  fault cannot stop the rest of the sweep.
- Base sweep fairness — a limited, ordered, index-matched slice and drain/fairness
  tests — is in `bounded-background-sweeps.md`; this rule is the extra case where
  some expired rows must survive.

### 7. Prove a planner choice with seeded data, then ANALYZE

`EXPLAIN QUERY PLAN` on an empty schema says more about the fixture than about
production. In `tests/store/perf-cron-index-plans.test.ts` every plan assertion:

- Seeds the distribution the index exists for before asserting — for example
  400 closed checks plus 2 open due, or 400 quota bindings over 50 workspaces
  with a few rows in the previewed month.
- Calls `ANALYZE` after seeding, so the planner's statistics describe that
  distribution.
- Asserts the statement the store function actually emits (capture the
  `prepare` wrapper), not a hand-copied SQL string that can drift from the code.
- Names the index it expects (`idx_review_launches_lost_reply`,
  `idx_review_attempt_handoffs_unpublished`, the `review_checks` pair), so a
  dropped or renamed index fails the test rather than silently scanning.

Partial indexes are twins of a broader index; `idx_review_checks_open_due`
covers the open subset of `idx_check_recovery`. A query-shape change needs its
plan assertion re-run, because the cost model can switch plans without the SQL
being wrong.

## Why This Matters

Round-trip counts are easy to reduce and hard to keep honest. The invariants
above make each speedup falsifiable with cheap evidence — statement counts,
seeded query plans, and a non-default configured cap — so a reviewer sees a
preserved contract rather than an unverifiable benchmark claim.

## When to Apply

- Collapsing sequential D1 reads into a batch on a request or queue hot path.
- Hoisting loop-invariant reads in a nested selection or quota walk.
- Grouping per-event bookkeeping writes that must not change the response.
- Adding or reshaping a Cron/background maintenance lane whose candidates
  include rows that must be preserved.

## Examples

### Before

```ts
for (const bot of sharedBots) {
  const profile = await readProfile(db, workspaceId);          // repeated
  const override = await readOverride(db, workspaceId, bot.id); // N binds
  const usage = await readUsage(db, workspaceId, bot.id);
  // ...
}
```

### After

```ts
const botIdsJson = JSON.stringify(sharedBotIds);
const [profile, overrides, usage] = await db.batch([
  profileStatement(db, workspaceId),
  db.prepare(
    `SELECT bot_id, monthly_rp FROM bot_quota_overrides
      WHERE workspace_id = ?1 AND bot_id IN (SELECT value FROM json_each(?2))`,
  ).bind(workspaceId, botIdsJson),
  db.prepare(
    `SELECT bot_id, COALESCE(SUM(rp), 0) AS total FROM usage_events
      WHERE workspace_id = ?1 AND bot_id IN (SELECT value FROM json_each(?2))
      GROUP BY bot_id`,
  ).bind(workspaceId, botIdsJson),
]);
// Per-bot decisions are pure over the snapshot; no read inside the loop.
```
