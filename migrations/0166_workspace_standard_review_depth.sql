-- 0166_workspace_standard_review_depth.sql — make Standard the concrete
-- account review-depth default instead of following the operator default.
UPDATE workspaces SET default_review_level = 'default' WHERE default_review_level IS NULL;
