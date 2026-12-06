---
category: Removed
---

- **Unused imports dropped from the SPA after the claim-flow work.** Nine imported bindings in `src/spa/Layout.tsx`, `src/spa/pages/SettingsPage.tsx` and `src/spa/pages/TargetsPage.tsx` had no reader — the type checker reports each one as declared but never read. `SettingsPage` also stops importing two modules outright (`../delivery-outcome`, `./settings-providers`): both are still loaded by other pages, so no import-time behaviour changes.

<!-- CN -->
- **清理 SPA 在 claim-flow 改造后遗留的未使用导入。** `src/spa/Layout.tsx`、`src/spa/pages/SettingsPage.tsx`、`src/spa/pages/TargetsPage.tsx` 中共九个导入绑定没有读取方——类型检查器均报告为「声明但从未读取」。`SettingsPage` 还整体不再导入两个模块（`../delivery-outcome`、`./settings-providers`）；它们仍被其他页面加载，导入期行为不变。
