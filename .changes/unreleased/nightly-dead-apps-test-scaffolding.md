---
category: Removed
---

- Removed the claim-candidate test scaffolding left behind in `tests/spa/apps-page-faces.test.tsx` by the installation-only App surfaces (`ae2326ed`): the now-empty `pending account candidates ride on their card` describe block, the stale header-comment clause about pending account candidates, the never-passed `claimWorkspaceId` view override, and the unused `sent` / `text()` / `click()` members of the local `mountCards` helper (with its write-tracking fetch stub). No test assertion, runtime behaviour or public export changes; the remaining 24 tests in the file pass unchanged.

<!-- CN -->
- 删除 `tests/spa/apps-page-faces.test.tsx` 中因 installation-only App 改造（`ae2326ed`）遗留的 claim 候选测试脚手架：已清空的 `pending account candidates ride on their card` describe 块、文件头注释中过时的 pending 候选描述、从未传入的 `claimWorkspaceId` 视图覆盖项，以及本地 `mountCards` 辅助函数中未使用的 `sent` / `text()` / `click()` 成员（连同其记录写请求的 fetch 桩）。测试断言、运行时行为与公开导出均不变，文件内其余 24 个测试全部通过。
