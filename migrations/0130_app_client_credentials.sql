-- 0130_app_client_credentials.sql — a GitHub App keeps its OAuth client credentials.
--
-- `client_id` is the App's public identifier: it travels in every authorize URL
-- and is never a secret, so it is stored plainly and never returned as anything
-- but what it is. `client_secret_enc` is the OAuth client secret, sealed by
-- `createSecretbox` (AES-256-GCM) under AAD
-- `github_apps.client_secret_enc:<app id>` — the same `<table>.<column>:<row id>`
-- shape `private_key_enc` and `webhook_secret_enc` already use, so a value
-- lifted from one App's row cannot be decrypted as another's.
--
-- Both columns are nullable with no default and no backfill: NULL means "not
-- configured yet". An App created before this migration keeps working on the
-- org-admin path and simply reads as not configured; the App creator fills the
-- pair once from the settings page.
--
-- Apply-once, like every ALTER ADD in migrations/ (0117): D1's ledger applies a
-- file at most once, and a second apply aborts on the existing column instead of
-- adding a second one or touching a row.
--
-- Must apply AFTER 0129.

ALTER TABLE github_apps ADD COLUMN client_id TEXT;
ALTER TABLE github_apps ADD COLUMN client_secret_enc TEXT;
