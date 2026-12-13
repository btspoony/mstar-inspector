---
category: Removed
---

- Removed **three zero-reader declarations** left behind in the test surface: `VIEWS` in `tests/spa/tokens.test.ts`, `postMutation` in `tests/worker/post-mutation-accept.test.ts`, and `APP_AVATAR_URL` (plus the `appAvatarUrl` import only it used) in `tests/worker/settings-github-metadata.test.ts`. A whole-repo symbol scan finds only each definition; all three are plain values/helpers with no compile-time assertion role, so this is a pure test-side deletion with no behaviour change.

<!-- CN -->
- 删除测试面遗留的**三处零读取声明**：`tests/spa/tokens.test.ts` 的 `VIEWS`、`tests/worker/post-mutation-accept.test.ts` 的 `postMutation`，以及 `tests/worker/settings-github-metadata.test.ts` 的 `APP_AVATAR_URL`（连同仅它使用的 `appAvatarUrl` 导入）。全仓符号扫描仅剩各自定义；三者均为普通值/helper，不承担编译期断言，属纯测试侧删除，行为不变。
