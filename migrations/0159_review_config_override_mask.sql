-- 0159_review_config_override_mask.sql — the review configuration splits into
-- six independently inheritable settings.
--
-- 0067 introduced `follow_workspace_defaults` as ONE switch for the whole
-- review configuration: a following target inherited every value, and the
-- first explicit save copied every value into its own row (0108 did the same
-- for the two admission facts). The review configuration needs the opposite:
-- trigger mode, review level, minimum score, pass verdicts, draft admission
-- and the business pause each inherit or override on their own.
--
-- `review_config_override_mask` is that state, one bit per setting:
--   1 trigger_mode, 2 review_level, 4 check_min_score,
--   8 check_pass_verdicts, 16 review_drafts, 32 review_enabled.
-- A set bit answers from the target row; a clear bit answers from `workspaces`.
-- `check_min_score` and `check_pass_verdicts` are one gate and are always
-- written and restored together, so a target can never half-own them.
--
-- The existing columns stay the stored overrides AND the fallback values, so
-- the resolution model is the 0067 one, extended from one switch to six bits.
--
-- Legacy mapping: `follow_workspace_defaults = 1` (fully inheriting) becomes
-- mask 0; `follow_workspace_defaults = 0` (a configuration 0108 copied into
-- the row) becomes all six bits — every value that row answered before still
-- answers from the row, so no live review changes.
--
-- `follow_workspace_defaults` stays readable for old readers as the
-- compatibility switch: 1 exactly when the mask is 0. The triggers keep it
-- coherent with the mask in both directions, so a legacy writer that sets the
-- switch still states the configuration it always stated, and a per-setting
-- write keeps the switch truthful. Each trigger is guarded on a real
-- disagreement, so a cascade cannot ping-pong even with recursive triggers on.
--
-- Forward-only.
ALTER TABLE review_targets ADD COLUMN review_config_override_mask INTEGER NOT NULL DEFAULT 0
  CHECK (review_config_override_mask BETWEEN 0 AND 63);

UPDATE review_targets
   SET review_config_override_mask = CASE WHEN follow_workspace_defaults = 1 THEN 0 ELSE 63 END;

-- A new row inserted through a legacy writer carries the switch, not the mask.
CREATE TRIGGER review_targets_override_mask_insert
AFTER INSERT ON review_targets
WHEN NEW.follow_workspace_defaults = 0 AND NEW.review_config_override_mask = 0
BEGIN
  UPDATE review_targets SET review_config_override_mask = 63 WHERE id = NEW.id;
END;

-- Per-setting writes state the mask; the switch follows it.
CREATE TRIGGER review_targets_override_mask_sync
AFTER UPDATE OF review_config_override_mask ON review_targets
WHEN NEW.follow_workspace_defaults <> (NEW.review_config_override_mask = 0)
BEGIN
  UPDATE review_targets
     SET follow_workspace_defaults = (NEW.review_config_override_mask = 0)
   WHERE id = NEW.id;
END;

-- Legacy writers state the switch; the mask follows it (0067's mapping) when
-- the two disagree in a way only a legacy write produces. The guard keeps the
-- mask-side sync above from re-entering here: it leaves a mask that already
-- states its own configuration alone.
CREATE TRIGGER review_targets_follow_sync
AFTER UPDATE OF follow_workspace_defaults ON review_targets
WHEN (NEW.follow_workspace_defaults = 0 AND NEW.review_config_override_mask = 0)
   OR (NEW.follow_workspace_defaults = 1 AND NEW.review_config_override_mask <> 0)
BEGIN
  UPDATE review_targets
     SET review_config_override_mask = (CASE WHEN NEW.follow_workspace_defaults = 1 THEN 0 ELSE 63 END)
   WHERE id = NEW.id;
END;
