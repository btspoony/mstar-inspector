-- When the due scan last tried this deferred row, ISO-8601 UTC. NULL means
-- "never attempted", which sorts before any timestamp so a row that keeps
-- failing yields the next tick to rows that have not been tried yet.
ALTER TABLE billing_deferred_events ADD COLUMN last_attempt_at TEXT;
