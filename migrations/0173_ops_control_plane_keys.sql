-- 0173_ops_control_plane_keys.sql — D1-backed Ops control-plane credentials.
--
-- Each row holds one AES-256-GCM secretbox envelope under the row-bound AAD
-- `ops_control_plane_keys.secret_enc:<id>`, a one-way metadata fingerprint,
-- and its revocation state. Active rows are capped at five by the store's
-- conditional INSERT; the index serves the active-first list and the cap
-- count. No seed rows: the operator mints keys through the console.

CREATE TABLE ops_control_plane_keys (
  id          TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  secret_enc  TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  revoked_at  TEXT,
  revoked_by  TEXT
);

CREATE INDEX ops_control_plane_keys_active_created
  ON ops_control_plane_keys (revoked_at, created_at);
