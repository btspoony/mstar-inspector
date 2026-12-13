---
category: Removed
---

- Removed dead declarations from the inspector source and tests, found with the package `tsc --noEmit --noUnusedLocals --noUnusedParameters` runs: the unused `EvidenceSlice` type import in `packages/runner/src/recheck.ts`, the never-read `prepared` parameter of `settleAttemptFailureCore` (both call sites updated), and the `source` binding inside a zero-assertion SPA token test. That test's only assertion was the prose pin deliberately retired in `52773e0b`, so the empty test is deleted. The untouched `cause` callback parameter is renamed `_cause` to satisfy the unused-parameter convention. No runtime behaviour, test expectation or public export changes.

<!-- CN -->
- 删除 inspector 源码与测试中的失效声明（由包内 `tsc --noEmit --noUnusedLocals --noUnusedParameters` 发现）：`packages/runner/src/recheck.ts` 未使用的 `EvidenceSlice` 类型导入、`settleAttemptFailureCore` 从未读取的 `prepared` 参数（两处调用点已同步），以及 SPA token 测试中零断言循环里的 `source`。该测试唯一断言是 `52773e0b` 已刻意移除的散文锚点，故整个空测试删除；未使用的 `cause` 回调参数改名为 `_cause` 以符合未用参数惯例。运行时行为、测试期望与公开导出均不变。
