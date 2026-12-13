---
category: Removed
---

- Removed three unused era-seeding declarations from `tests/store/migration.test.ts`: the shape-aware `familyTable` lookup and the `seedOwnershipRow` / `seedInstallationRow` helpers. No test called them; the shape logic they duplicated still lives in `appTable` and the migration file lists.

<!-- CN -->
- 删除 `tests/store/migration.test.ts` 中三处无调用的历史时期播种声明：按表结构查找的 `familyTable`，以及 `seedOwnershipRow` / `seedInstallationRow` 两个播种辅助函数。没有测试调用它们，其重复的表结构判断仍由 `appTable` 与迁移文件列表承担。
