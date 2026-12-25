-- Per-call proxy ledger for multi-bot model-config-only fallback and
-- segment-scoped Credit hold attribution. No plaintext credential bytes.
CREATE TABLE proxy_call_ledger (
  attempt_id TEXT NOT NULL,
  call_seq INTEGER NOT NULL,
  segment_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('byok', 'shared')),
  multiplier REAL NOT NULL CHECK (multiplier > 0),
  provider TEXT NOT NULL,
  model TEXT,
  key_id TEXT,
  config_digest TEXT NOT NULL,
  started_at TEXT NOT NULL,
  outcome TEXT NOT NULL,
  token_usage_json TEXT,
  PRIMARY KEY (attempt_id, call_seq)
);
CREATE INDEX proxy_call_ledger_segment ON proxy_call_ledger(segment_id);

ALTER TABLE billing_credit_holds ADD COLUMN bot_id TEXT;
ALTER TABLE billing_credit_holds ADD COLUMN segment_id TEXT;
