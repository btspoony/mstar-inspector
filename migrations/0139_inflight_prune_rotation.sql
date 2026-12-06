-- 0139_inflight_prune_rotation.sql — keep the expired-lease purge bounded.
--
-- The purge inspects a capped slice per sweep and resumes after the last
-- (expires_at, key) it inspected, so a protected prefix costs one pass per
-- rotation instead of one pass per sweep. Additive and idempotent.
--
-- No foreign keys: deleting every row of the table must not reset the rotation.

CREATE TABLE IF NOT EXISTS inflight_prune_cursor (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  expires_at      TEXT    NOT NULL,
  installation_id INTEGER NOT NULL,
  owner           TEXT    NOT NULL,
  repo            TEXT    NOT NULL,
  pr_number       INTEGER NOT NULL
);

-- The purge's range seek and order: `expires_at <= now`, then the full key.
CREATE INDEX IF NOT EXISTS idx_review_inflight_prune
  ON review_inflight(expires_at, installation_id, owner, repo, pr_number);
