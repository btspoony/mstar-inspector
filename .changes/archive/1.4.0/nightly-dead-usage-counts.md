---
category: Removed
---

- **Dead per-bucket count queries removed from the usage-bot attribution upgrade.** The
  four single-bucket `COUNT(*)` statements were superseded when the preflight and verify
  counts moved to the one `PERMANENTLY_UNATTRIBUTABLE_SQL` aggregate; nothing read them.
  No behaviour changes — the upgrade still reports the same buckets and scans the same
  rows.

<!-- CN -->
- **删除 usage-bot attribution 升级中已废弃的分桶计数查询。** 四个单桶 `COUNT(*)`
  语句在 preflight/verify 计数改为统一的 `PERMANENTLY_UNATTRIBUTABLE_SQL` 聚合后
  已无读取方。行为不变：升级仍报告相同的分桶并扫描相同的行。
