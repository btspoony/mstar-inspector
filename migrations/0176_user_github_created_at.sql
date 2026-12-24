-- 0176_user_github_created_at.sql — GitHub account creation instant on users.
--
-- `users.github_created_at` is nullable: a row that never completed OAuth
-- sign-in, or a profile reply without a valid RFC3339 `created_at`, has no
-- proven account age. OAuth sign-in and the App-user callback write it with
-- non-null-overwrites semantics and never clear a previously captured value.
-- No index is required: eligibility reads the column by user row, never by
-- ordering or range.
ALTER TABLE users ADD COLUMN github_created_at TEXT;
