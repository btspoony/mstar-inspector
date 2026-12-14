---
category: Removed
---

- Removed dead inspector bindings found with the package `tsc --noEmit --noUnusedLocals --noUnusedParameters` runs: the unused `EvidenceSlice` type import in `packages/runner/src/recheck.ts`, and the unused `remainingOuterMs` / `remainingSoftMinutes` imports in `tests/review/runtime-omp.test.ts`. Also deleted the `parseApps — a pending row without can_bind is shown, not dropped` describe block: its three tests and the `pending_installations` field they exercised were removed with the installation-only App surfaces in `ae2326ed`, leaving only two unused fixtures and an obsolete comment. `sandbox-image/Dockerfile`'s generated `# image-inputs:` fingerprint moved with the runner source edit; the image inputs themselves are otherwise unchanged. No runtime behaviour, test expectation or public export changes.

<!-- CN -->
- 删除 inspector 的失效绑定（由包内 `tsc --noEmit --noUnusedLocals --noUnusedParameters` 发现）：`packages/runner/src/recheck.ts` 未使用的 `EvidenceSlice` 类型导入，以及 `tests/review/runtime-omp.test.ts` 中未使用的 `remainingOuterMs` / `remainingSoftMinutes` 导入。同时删除 `parseApps — a pending row without can_bind is shown, not dropped` describe 块：其三个测试与所测的 `pending_installations` 字段已在 `ae2326ed` 的 installation-only App 改造中移除，只剩两个未使用 fixture 和过时注释。因改动 runner 源码，`sandbox-image/Dockerfile` 中生成的 `# image-inputs:` 指纹已同步更新，镜像输入本身无其他变化。运行时行为、测试期望与公开导出均不变。
