-- 0174_billing_credit_lots_workspace_sequence.sql — keyset order for tenant lot pages.
--
-- The tenant's paginated Credit lots read orders one workspace's lots by
-- `sequence DESC`; the existing FEFO index (`workspace_id, expires_at, sequence`)
-- cannot supply that order without a sort. This additive non-unique index serves
-- both the first page and the sequence keyset scan.
CREATE INDEX billing_credit_lots_workspace_sequence
  ON billing_credit_lots(workspace_id, sequence DESC);
