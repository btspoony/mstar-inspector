-- 0169_workspace_multi_push.sql — per-workspace multi-push policy.
--
-- `multi_push_strategy` picks whether a newer push preempts the running review
-- (`preempt`, the default) or waits for it (`coalesce_wait`);
-- `rapid_push_debounce_ms` is the debounce window for consecutive pushes
-- (default 8000 ms, 0..60000).
--
-- Both columns are nullable with no DEFAULT: an existing row reads as the
-- default through `src/dashboard/runtime-config-store.ts` and no row is
-- backfilled.
--
-- Append-only on the production DB: adds two nullable, CHECK-constrained
-- columns. No rows, no backfill, no consumer change.

ALTER TABLE workspaces ADD COLUMN multi_push_strategy TEXT
  CHECK (multi_push_strategy IS NULL OR multi_push_strategy IN ('preempt', 'coalesce_wait'));
ALTER TABLE workspaces ADD COLUMN rapid_push_debounce_ms INTEGER
  CHECK (rapid_push_debounce_ms IS NULL OR rapid_push_debounce_ms BETWEEN 0 AND 60000);
