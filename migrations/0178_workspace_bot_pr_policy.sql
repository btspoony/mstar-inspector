-- 0178_workspace_bot_pr_policy.sql — per-workspace bot-PR review policy.
--
-- `review_bot_prs` selects whether bot-authored PRs are ignored (`ignore`, the
-- absent-row default), admitted only when listed (`allow_list`), or admitted
-- for all bots except this App's own bot login (`all`);
-- `review_bot_allowlist_json` stores the normalized JSON array of allowed bot
-- logins (ASCII lowercase, without trailing `[bot]`).
--
-- Both columns are nullable with no DEFAULT: an existing row reads as the
-- default through `src/store/workspace-bot-pr-policy.ts` and no row is
-- backfilled.
--
-- Append-only on the production DB: adds two nullable columns. No rows, no
-- backfill, no consumer change.

ALTER TABLE workspaces ADD COLUMN review_bot_prs TEXT
  CHECK (review_bot_prs IS NULL OR review_bot_prs IN ('ignore', 'allow_list', 'all'));
ALTER TABLE workspaces ADD COLUMN review_bot_allowlist_json TEXT;
