---
category: Removed
---

- Removed four App-store convenience reads that no file references: `getMountedAppIdForBot`, `listAppIdentities`, `listRepoClaimsByApp` and `readDefaultChainSummary`. The live paths use `repoClaimsByAppStatement` and `readDefaultChainSummaryStatement` inside their batches, or the batched installation reads, so no caller remains; a whole-repo symbol scan over worker, SPA, scripts and tests plus `tsc --noUnusedLocals --noUnusedParameters` confirms the bodies and their SQL have no other consumer. The feature spec that named the removed claim read now names the statement form. No behaviour changes.

<!-- CN -->
- 清理四个无人引用的 App 存储便捷读取：`getMountedAppIdForBot`、`listAppIdentities`、`listRepoClaimsByApp`、`readDefaultChainSummary`。线上路径使用批量中的 `repoClaimsByAppStatement`、`readDefaultChainSummaryStatement` 或现有安装批量读取，已无调用方；经全仓符号扫描（worker、SPA、scripts、tests）与 `tsc --noUnusedLocals --noUnusedParameters` 确认方法体及其 SQL 无其他消费者。列出被删 claim 读取的 feature spec 已改为 statement 形式。行为不变。