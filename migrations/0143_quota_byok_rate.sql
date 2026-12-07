-- 0143_quota_byok_rate.sql — the pinned BYOK rate becomes a quota-profile term.
--
-- A review through the workspace's own key is priced from the profile's level
-- weight and this rate, so the rate must be versioned beside the weights it
-- scales: an operator publishes a new profile to change it, and a workspace
-- bound to an older version keeps the rate it started the month with.
--
-- Integer basis points, `0..1500` (0.05 is the default 500). Zero is a real
-- free own-key review, never a missing value, so the column is NOT NULL with a
-- default rather than nullable. The default is applied by the DDL only: every
-- existing version reads 500 without an UPDATE, so no historical price or
-- ceiling is rewritten. The CHECK pins BOTH halves of the stored domain — the
-- integer type (SQLite's affinity would otherwise admit a REAL such as 1.5)
-- and the range — so a direct write that bypasses `isByokRateBps` still cannot
-- store a rate no reader can price.
ALTER TABLE quota_profiles ADD COLUMN byok_rate_bps INTEGER NOT NULL DEFAULT 500
  CHECK (typeof(byok_rate_bps) = 'integer' AND byok_rate_bps BETWEEN 0 AND 1500);
