---
module: review_targets compatibility triggers for the review configuration override mask
date: 2026-12-11
problem_type: database_issue
category: database-issues
severity: high
resolution_type: migration
root_cause: "A SQLite trigger cannot see which code issued an UPDATE, only the columns it named and the old and new row; and recursive_triggers=OFF stops a trigger from running twice in one statement but does not stop one trigger from firing another, so a compatibility pair is safe only when each trigger's own write leaves the other trigger's WHEN false"
symptoms:
  - "A save the operator confirmed changes nothing: the value column is written, the override bit stays clear, and the workspace default keeps answering"
  - "A body that writes and restores one setting leaves it overridden: the mask nets to zero while the value column is still written"
  - "Without guards, a save fails under recursive_triggers ON with too many levels of trigger recursion"
tags:
  - sqlite
  - triggers
  - recursive-triggers
  - d1
  - rolling-deployment
  - override-mask
related_components:
  - migrations/0159_review_config_override_mask.sql
  - migrations/0160_review_config_override_value_bits.sql
  - src/dashboard/targets-store.ts
  - src/dashboard/index.ts
---

# A compatibility column kept truthful by triggers: what `recursive_triggers` does not stop

## Problem

`0159_review_config_override_mask.sql` replaces one global switch (`review_targets.follow_workspace_defaults`) with a per-setting mask (`review_config_override_mask`) and keeps the switch as a compatibility view for instances still running the previous code. Two columns that must agree are then written by a legacy writer stating the switch, a legacy writer writing value columns only, and the new code stating the mask. A trigger cannot see who is writing, only the columns the statement named and the old and new row, so every rule has to be a shape of write.

## Symptoms

- A value lands on a setting whose bit is clear; nothing errors and the row keeps answering from `workspaces`.
- A request that writes and restores one setting leaves it overridden.
- Without guards, a save fails under `recursive_triggers = ON` with `too many levels of trigger recursion` (newer builds: `triggers nested too deep`).

## What Didn't Work

- **Syncing the switch only.** A legacy writer that names a value column stores a value onto a partially overridden row with the bit still clear.
- **Counting on `recursive_triggers = OFF`.** `OFF` does not stop the chain: when trigger A's body writes the column trigger B watches, B runs. It stops a trigger that already ran in the statement from running again, so an unguarded pair ends in whatever state the last hop wrote; with `ON` the same pair recurses until SQLite aborts. The setting belongs to the connection, not the schema.
- **Letting new code emit a legacy-shaped write.** The value-column triggers recognise a legacy writer by a value column named and the mask left as found. A half gate patch and a body that writes and restores one setting both have that shape.

## Solution

**Asymmetric guards** (`review_targets_override_mask_sync`, `review_targets_follow_sync`): each watches the column the other writes, fires only on a real disagreement, and writes the value that makes the other trigger's `WHEN` false. Mask → switch projects six bits onto one flag; switch → mask saturates to `0` or `63`:

```sql
-- review_targets_override_mask_sync
WHEN NEW.follow_workspace_defaults <> (NEW.review_config_override_mask = 0)
-- review_targets_follow_sync
WHEN (NEW.follow_workspace_defaults = 0 AND NEW.review_config_override_mask = 0)
   OR (NEW.follow_workspace_defaults = 1 AND NEW.review_config_override_mask <> 0)
```

**A follow-up migration, never an edit to an applied one.** The value-column triggers are `0160_review_config_override_value_bits.sql`. D1 records applied migrations by file name, so a trigger appended to `0159` reaches no database that already applied it.

**Legacy value writes set their own bit.** One trigger per setting (`review_targets_override_value_*`), guarded on three facts: the switch is off, the mask is unchanged by the statement, and the bit is clear. It sets that bit only (both halves for the gate).

**New writers stay out of the legacy shape.** `setReviewConfig` in `src/dashboard/targets-store.ts` writes value and mask in one statement. The route in `src/dashboard/index.ts` pins the other gate half before a half patch (`gatePin`) and refuses a body that writes and restores one setting (`invalid conflicting settings`).

## Why This Works

Each trigger's action produces a state in which the other trigger's `WHEN` is false, so the pair cannot re-enter itself under either setting. The classification of a writer is a fact a trigger can observe, which is why the new code must state its mask in the same `UPDATE`.

## How to verify

- Apply the real migration files and repeat every write with the connection default and after `PRAGMA recursive_triggers = ON`; every row must match. `tests/store/review-config-override-migration.test.ts` runs the real SQL under the connection default only. The `ON` pass is manual verification, not part of the automated suite: set `PRAGMA recursive_triggers = ON` on the test handle's `db.raw` connection and repeat the same writes.
- When a trigger changes, ask whether its action makes the other trigger's `WHEN` true. With guards, `0159` and `0160` agree under `OFF` and `ON`; without them, `OFF` runs each trigger once and `ON` raises the recursion error (observed on SQLite 3.50, 3.51 and 3.54).
- Assert the writer side from the route: `tests/worker/target-settings-routes.test.ts` covers the half-gate pin and the refused write-and-restore body; `tests/dashboard/targets-store.test.ts` covers that a restore rewrites no column.

## Prevention

- Never rely on the `recursive_triggers` default; guards make a mutual pair safe.
- A trigger writes only the column the other trigger watches.
- Any writer that names a value column without stating the mask is a legacy writer to the triggers — operator data-upgrade paths included.
- A trigger that has to change ships as a new numbered migration.

## Limits: rollback and old readers

Triggers protect what is written, not what is read. There is no down migration: code that predates the mask resolves through the switch, so a partially overridden row reads as overriding everything. During a rolling deployment an old instance answers every setting from the row on such a target.

The decision and its full cost live in `.agents/adr/implemented/architecture/2026-12-11-per-setting-review-configuration.md`; the contract is `docs/specs/feature/repository-target-model.md` § Effective settings.
