---
category: Removed
---

- Removed dashboard helpers left unreferenced by the batched-read migration (#507): `installationsRosterVisibleTo` and `viewerRelationRead` in the dashboard routes, and `readBotSetupConfigs` in the app-config store, together with the imports only they kept alive. Each had zero references across worker, SPA, scripts and tests (whole-repo symbol scan plus `tsc --noUnusedLocals --noUnusedParameters`); the live paths use the batched replacements, so no behaviour changes.

<!-- CN -->
- 清理 #507 批量读取改造后遗留的无引用 dashboard 辅助函数：路由文件里的 `installationsRosterVisibleTo`、`viewerRelationRead`，以及应用配置存储里的 `readBotSetupConfigs`，并移除仅被它们引用的导入。经全仓符号扫描与 `tsc --noUnusedLocals --noUnusedParameters` 确认零引用；线上路径已改用批量版本，行为不变。
