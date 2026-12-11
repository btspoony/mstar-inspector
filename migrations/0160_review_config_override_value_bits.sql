-- 0160_review_config_override_value_bits.sql — a legacy value write keeps
-- stating the override it always stated.
--
-- 0159's triggers sync `review_config_override_mask` with the legacy
-- `follow_workspace_defaults` switch in both directions, but the pre-0159
-- `setReviewConfig` wrote VALUE columns only. During a gradual deployment an
-- old instance can therefore write a value onto a row the new code had already
-- made partially inheriting: the bit stayed clear, the value was inert, and
-- the save the operator saw changed nothing.
--
-- These triggers close that window. An UPDATE that names a value column on a
-- row the legacy switch already detached (`follow_workspace_defaults = 0`),
-- leaves the mask as it found it and finds that setting's bit clear sets the
-- bit, so the value applies exactly where the legacy writer meant it. A row
-- still fully inheriting is 0159's switch-trigger case: a pre-0159 writer that
-- changes a policy states the switch with it. The new code states its mask in
-- the same UPDATE, so a guarded trigger never acts on its writes — a restore
-- names no value column at all.
--
-- The gate is one setting, as in 0159: writing either half sets both bits. A
-- pre-0159 non-following row answered both halves from its stored columns, so
-- that is what the legacy writer meant. (The route that answers settings
-- detects a half patch and pins the other half at its effective value before
-- it writes, so the live path never stores the dormant column this way.)
--
-- Forward-only.
CREATE TRIGGER review_targets_override_value_trigger_mode
AFTER UPDATE OF review_trigger_mode ON review_targets
WHEN NEW.follow_workspace_defaults = 0
   AND NEW.review_config_override_mask = OLD.review_config_override_mask
   AND (NEW.review_config_override_mask & 1) = 0
BEGIN
  UPDATE review_targets SET review_config_override_mask = review_config_override_mask | 1 WHERE id = NEW.id;
END;

CREATE TRIGGER review_targets_override_value_review_level
AFTER UPDATE OF review_level ON review_targets
WHEN NEW.follow_workspace_defaults = 0
   AND NEW.review_config_override_mask = OLD.review_config_override_mask
   AND (NEW.review_config_override_mask & 2) = 0
BEGIN
  UPDATE review_targets SET review_config_override_mask = review_config_override_mask | 2 WHERE id = NEW.id;
END;

CREATE TRIGGER review_targets_override_value_check_gate
AFTER UPDATE OF check_min_score, check_pass_verdicts ON review_targets
WHEN NEW.follow_workspace_defaults = 0
   AND NEW.review_config_override_mask = OLD.review_config_override_mask
   AND (NEW.review_config_override_mask & 12) <> 12
BEGIN
  UPDATE review_targets SET review_config_override_mask = review_config_override_mask | 12 WHERE id = NEW.id;
END;

CREATE TRIGGER review_targets_override_value_review_drafts
AFTER UPDATE OF review_drafts ON review_targets
WHEN NEW.follow_workspace_defaults = 0
   AND NEW.review_config_override_mask = OLD.review_config_override_mask
   AND (NEW.review_config_override_mask & 16) = 0
BEGIN
  UPDATE review_targets SET review_config_override_mask = review_config_override_mask | 16 WHERE id = NEW.id;
END;

CREATE TRIGGER review_targets_override_value_review_enabled
AFTER UPDATE OF review_enabled ON review_targets
WHEN NEW.follow_workspace_defaults = 0
   AND NEW.review_config_override_mask = OLD.review_config_override_mask
   AND (NEW.review_config_override_mask & 32) = 0
BEGIN
  UPDATE review_targets SET review_config_override_mask = review_config_override_mask | 32 WHERE id = NEW.id;
END;
