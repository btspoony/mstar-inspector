---
category: Removed
---

- Removed dashboard helpers left unreferenced by the batched-read migration (#507): `installationsRosterVisibleTo` and `viewerRelationRead` in the dashboard routes, `readBotSetupConfigs` in the app-config store, and the `listInstallationsWithClaim` app-store method whose only caller was the roster helper — the live path reads `installationsWithClaimStatement`. Also removed `countUsageEventsSince` in the usage store, whose only importer was the dashboard routes, and the imports only these kept alive. Each had zero remaining references across worker, SPA, scripts and tests (whole-repo symbol scan plus `tsc --noUnusedLocals --noUnusedParameters`); the live paths use the existing statement forms, so no behaviour changes. The two feature specs that listed the removed symbols were updated.

<!-- CN -->
- 清理 #507 批量读取改造后遗留的无引用 dashboard 辅助代码：路由文件里的 `installationsRosterVisibleTo`、`viewerRelationRead`，应用配置存储里的 `readBotSetupConfigs`，以及仅被 roster 辅助函数调用的 `listInstallationsWithClaim` 方法（线上路径使用 `installationsWithClaimStatement`）；同时移除仅被 dashboard 路由导入的 `countUsageEventsSince` 及仅被这些代码引用的导入。经全仓符号扫描与 `tsc --noUnusedLocals --noUnusedParameters` 确认零引用；线上路径均使用现有 statement 形式，行为不变。两个列出被删符号的 feature spec 已同步更新。
