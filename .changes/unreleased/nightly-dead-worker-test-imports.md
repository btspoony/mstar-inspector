---
category: Removed
---

- Removed sixteen unused imports across seven worker test files, found with `tsc --noEmit -p tsconfig.json --noUnusedLocals --noUnusedParameters`: `syncReviewBotColumn` and `DashboardD1` in `tests/worker/app-config.test.ts`, `execMigrationScript` in `apps-store.test.ts`, `syncReviewBotColumn` in `dashboard.test.ts`, `applyPublishedLifecycle` in `lifecycle-reconcile.test.ts`, `readFileSync`/`join` in `operator-access.test.ts`, `readFileSync`/`DashboardD1` in `post-mutation-accept.test.ts`, and `ChecksAdapter`, `createMigratedTestD1`, `reviewEnvelope` plus the `AdoptOutcome`/`BeginOutcome`/`CompleteOutcome`/`FetchOutcome` types in `check-reconcile.test.ts`. Pure test-side import deletion: no behaviour, expectation or fixture change.

<!-- CN -->
- 删除七个 worker 测试文件中十六处未使用导入（由 `tsc --noEmit -p tsconfig.json --noUnusedLocals --noUnusedParameters` 发现）：`tests/worker/app-config.test.ts` 的 `syncReviewBotColumn` 与 `DashboardD1`、`apps-store.test.ts` 的 `execMigrationScript`、`dashboard.test.ts` 的 `syncReviewBotColumn`、`lifecycle-reconcile.test.ts` 的 `applyPublishedLifecycle`、`operator-access.test.ts` 的 `readFileSync`/`join`、`post-mutation-accept.test.ts` 的 `readFileSync`/`DashboardD1`，以及 `check-reconcile.test.ts` 的 `ChecksAdapter`、`createMigratedTestD1`、`reviewEnvelope` 和 `AdoptOutcome`/`BeginOutcome`/`CompleteOutcome`/`FetchOutcome` 类型。纯测试侧导入删除，行为、期望与 fixture 均不变。
