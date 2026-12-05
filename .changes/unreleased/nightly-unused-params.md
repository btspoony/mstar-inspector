---
category: Removed
---

- Removed **unused parameters and one dead type import**: `type EvidenceSlice` in the runner's recheck imports, the unused `progress` parameter of `settleGateRefusal` and `publishPhase`, the unused `marker` parameter of the sandbox `writeMarker`, and the unused `budget` parameter of `reviewerForPair`. Call sites updated; no behaviour change.

<!-- CN -->
- 清理 **未使用的形参与一个失效的类型导入**：runner recheck 导入中的 `type EvidenceSlice`，`settleGateRefusal` 与 `publishPhase` 未使用的 `progress` 形参，sandbox `writeMarker` 未使用的 `marker` 形参，以及 `reviewerForPair` 未使用的 `budget` 形参。调用点已同步，行为不变。
