---
category: Fixed
---

- **Reliable database upgrades on large workspaces:** Applying the pending database migrations (publication history, Pro unlimited members, and review rerun entry points) no longer fails with a D1 CPU-limit error on populated deployments. Rebuilding large tables now keeps child foreign-key lookups indexed, uses lightweight staging copies, and defers secondary index rebuilds until after the copy so upgrades succeed on Staging and Production. Final table constraints, triggers, and indexes are unchanged.

<!-- CN -->
- **大型工作区的数据库升级更可靠：** 在已有数据的部署上应用待执行的数据库迁移（发布历史、Pro 无限成员与审查重新运行入口）时，不再因 D1 CPU 时间超限而失败。重建大表时现在会保持子表外键查找走索引、使用轻量级复制表，并把二级索引的重建推迟到数据复制完成之后，使预发布与生产环境的升级顺利完成。最终表约束、触发器与索引保持不变。
