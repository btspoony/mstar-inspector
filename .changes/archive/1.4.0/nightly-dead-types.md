---
category: Removed
---

- Removed **five unreferenced type declarations**: `ReviewBotRow` in the dashboard apps store, `ReviewLaunchOutcome` in the review-attempt pipeline, `ReviewFindingRoundRow` and `ReviewThreadRow` in the store row types, and `VersionSurfaceKind` in the release-surfaces script. Each had zero references across the worker, scripts and tests (verified with a whole-repo symbol scan and `tsc --noUnusedLocals`); types are erased, so no behaviour changes.

<!-- CN -->
- 清理 **五个无人引用的类型声明**：dashboard 应用存储里的 `ReviewBotRow`、评审尝试流水线里的 `ReviewLaunchOutcome`、store 行类型里的 `ReviewFindingRoundRow` 与 `ReviewThreadRow`，以及发布面脚本里的 `VersionSurfaceKind`。经全仓符号扫描与 `tsc --noUnusedLocals` 确认均无引用；类型在编译期擦除，行为不变。
