-- 0181_workspace_mcp_tokens.sql — workspace-scoped remote MCP bearer tokens.
--
-- Each row holds one AES-256-GCM secretbox envelope under the row-bound AAD
-- `workspace_mcp_tokens.secret_enc:<id>`, a one-way SHA-256 `token_hash` for
-- O(1) bearer lookup, a metadata-only fingerprint, and its revocation state.
-- Active rows are capped per workspace by the store's conditional INSERT; the
-- index serves the active-first list, the per-workspace cap count, and the
-- lookup. No seed rows: workspace owners mint tokens through settings.

CREATE TABLE workspace_mcp_tokens (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  label        TEXT NOT NULL,
  secret_enc   TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  fingerprint  TEXT NOT NULL,
  scopes_json  TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT,
  revoked_by   TEXT
);

CREATE INDEX workspace_mcp_tokens_active
  ON workspace_mcp_tokens (workspace_id, revoked_at, created_at);
