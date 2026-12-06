---
category: Removed
---

- Removed the `countLive` convenience read from the review-targets store. The list pill's count is read through `countLiveStatement` in the dashboard's batched read (`src/dashboard/index.ts`), so the async wrapper had no caller: a whole-repo symbol scan over worker, SPA, scripts and tests finds only the definition, and the object method is invisible to `tsc --noUnusedLocals`. The two feature specs that named it now name the statement form. No behaviour changes.

<!-- CN -->
- 清理 review-targets 存储里的 `countLive` 便捷读取。列表计数在 dashboard 批量读取中通过 `countLiveStatement` 取得（`src/dashboard/index.ts`），异步包装已无调用方：全仓符号扫描（worker、SPA、scripts、tests）只剩定义，且对象方法不会被 `tsc --noUnusedLocals` 发现。两份列出该符号的 feature spec 已改为 statement 形式。行为不变。