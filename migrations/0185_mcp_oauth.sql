-- 0185_mcp_oauth.sql — OAuth 2.1 PKCE state for remote MCP clients.
--
-- Three new tables only: registered public clients, short-lived authorization
-- requests, and single-use authorization codes bound to a workspace. Raw
-- authorization codes are never stored; `code_hash` holds their SHA-256 hex.
-- No seed rows and no ALTER on existing tables.

CREATE TABLE mcp_oauth_clients (
  client_id          TEXT PRIMARY KEY,
  client_name        TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  last_used_at       TEXT
);

CREATE TABLE mcp_oauth_auth_requests (
  id                    TEXT PRIMARY KEY,
  client_id             TEXT NOT NULL REFERENCES mcp_oauth_clients(client_id) ON DELETE CASCADE,
  redirect_uri          TEXT NOT NULL,
  code_challenge        TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
  state                 TEXT,
  scope                 TEXT NOT NULL,
  csrf_token_hash       TEXT,
  created_at            TEXT NOT NULL,
  expires_at            TEXT NOT NULL,
  consumed_at           TEXT
);

CREATE TABLE mcp_oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL REFERENCES mcp_oauth_clients(client_id) ON DELETE CASCADE,
  workspace_id   TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  actor          TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope          TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  used_at        TEXT
);

CREATE INDEX idx_mcp_oauth_auth_requests_expires_at
  ON mcp_oauth_auth_requests (expires_at);

CREATE INDEX idx_mcp_oauth_codes_workspace_id
  ON mcp_oauth_codes (workspace_id);

CREATE INDEX idx_mcp_oauth_codes_expires_at
  ON mcp_oauth_codes (expires_at);
