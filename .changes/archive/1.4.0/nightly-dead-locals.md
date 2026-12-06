---
category: Removed
---

- **Dead local bindings removed from the review pipeline, the worker sweep and the dashboard.** Six declarations had no reader — the type checker reports each as declared but never read: two empty-array locals in `src/pipeline/comment.ts` (dead before the early return), the `delivered` flag in `src/worker/sweep.ts` (set but never read), `month` in `src/admin/quota-versions.ts`, the `observedChangedLines` local in `src/pipeline/review-attempt-execution.ts`, and the `entries` capture in `scripts/check-adr-anchors.ts` (the `readdirSync` call and its refusal path stay). No behaviour changes.

<!-- CN -->
- **清理评审流水线、worker 扫描与 dashboard 中的无用局部变量。** 六个声明没有读取方——类型检查器均报告为「声明但从未读取」：`src/pipeline/comment.ts` 两个空数组局部量（位于提前返回之前，已无效）、`src/worker/sweep.ts` 的 `delivered` 标志（被赋值但从未读取）、`src/admin/quota-versions.ts` 的 `month`、`src/pipeline/review-attempt-execution.ts` 的 `observedChangedLines`，以及 `scripts/check-adr-anchors.ts` 对 `entries` 的捕获（`readdirSync` 调用与其拒绝路径保留）。行为不变。
