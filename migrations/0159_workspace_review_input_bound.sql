-- 0159_workspace_review_input_bound.sql — the workspace's adoption-input
-- byte bound.
--
-- `encodeWorkflowInput` refuses a workflow input above the platform step-result
-- ceiling. Before this column that refusal was platform-wide, so a workspace
-- could not choose a smaller bound than the ceiling its reviews never use.
--
--   workspaces.adoption_input_max_bytes  INTEGER (nullable) —
--                    the largest adoption input this workspace hands a step.
--                    NULL = the platform ceiling (`WORKFLOW_INPUT_MAX_BYTES`,
--                    917 504 bytes = `STEP_RESULT_MAX_BYTES` minus
--                    `STEP_RESULT_SAFETY_BYTES` in `src/review-budget.ts`).
--                    No DEFAULT clause: an absent choice must keep reading the
--                    CURRENT platform ceiling, so NULL is the absent state.
--
-- The CHECK keeps a stored value an integer in 1..the platform ceiling. The
-- literal below is the value of `WORKFLOW_INPUT_MAX_BYTES`; the migration test
-- derives its expectations from that constant so the two cannot drift apart.
--
-- Append-only on the production DB: one nullable ADD COLUMN, no rebuild, no
-- data rewrite, no backfill, no cascade. Forward-only (SQLite has no down).

ALTER TABLE workspaces ADD COLUMN adoption_input_max_bytes INTEGER
  CHECK (adoption_input_max_bytes BETWEEN 1 AND 917504
         AND adoption_input_max_bytes = CAST(adoption_input_max_bytes AS INTEGER));
