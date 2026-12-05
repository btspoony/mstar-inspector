-- Non-secret key suffix cache on provider key tables for decrypt-free summary reads.
-- Pre-existing encrypted rows retain last4 = NULL and fall back to decrypt on read.

ALTER TABLE bot_provider_keys ADD COLUMN last4 TEXT NULL;
ALTER TABLE bot_custom_provider_keys ADD COLUMN last4 TEXT NULL;
