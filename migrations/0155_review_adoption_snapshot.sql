-- 0155_review_adoption_snapshot.sql — the immutable workflow input a persisted
-- attempt needs to be adopted AFTER its Workflow instance is gone.
--
-- Adoption is collect → publish over an already durable paid result. `collect`
-- needs the prepared attempt (head, diff, targets, discussion, recheck input,
-- catalog exclusions, model chain), and after a crash that value exists nowhere:
-- it lived only in the Workflow step's recorded result. The live path therefore
-- writes it down once, after prepare and BEFORE the paid step, so a persisted
-- result with no publication can still be adopted by the scheduled route host.
--
-- `workflow_input_json` is that snapshot: `{version:1, ref, prepared}`. It holds
-- no RunnerConfig, credential, token or container handle; those stay in the
-- attempt's own sealed/launch rows. It is written once and never rewritten — the
-- writer refuses a different value for the same attempt (see
-- `storeWorkflowInput`), so a replay cannot redefine the adoption input.
--
-- `adoption_next_attempt_ms` is the dedicated lane's quiet-period/fairness due
-- time. The lane compares-and-swaps it before any work; it is NOT
-- `settle_attempt_ms`, because that column means generic settlement recovery
-- ownership and would withdraw the row from the publication lane.
--
-- Historical rows keep both columns NULL. They cannot reconstruct the prepared
-- attempt (the Workflow checkpoint is not durable state), so they retain their
-- previous handling: the live Workflow can still adopt from its own checkpoint,
-- and the scheduled host never guesses an input.
ALTER TABLE review_attempt_handoffs ADD COLUMN workflow_input_json TEXT;
ALTER TABLE review_attempt_handoffs ADD COLUMN adoption_next_attempt_ms INTEGER;

CREATE INDEX idx_review_attempt_handoffs_adoption
  ON review_attempt_handoffs (adoption_next_attempt_ms)
  WHERE adoption_next_attempt_ms IS NOT NULL;
