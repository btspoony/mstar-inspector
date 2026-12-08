---
category: Changed
---

- **Canonical billing events are version 2, and each source owns its own ordered stream.** The gateway, operator and system identities no longer compete for one number: `sequence` is unique and monotonic inside `(workspaceId, source)`, Inspector allocates the operator and system streams from a per-source counter in the applying batch, and the gateway catalog feed declares `version: 2` plus `sequenceVersion: 2` so an adapter can refuse an incompatible deployment before it admits a snapshot. Stored version-1 rows are never renumbered: an exact replay returns its stored sequence as a `duplicate`, while a newly seen version-1 delivery is rejected with code `version` and writes nothing. Duplicate receipts now carry the stored `sequence`.

<!-- CN -->
- **规范账单事件升级为 version 2，每个来源各自维护有序序列。** 网关、运营方与系统不再争用同一个序号：`sequence` 在 `(workspaceId, source)` 内唯一且按分配顺序单调递增，Inspector 在应用批次内从按来源计数的计数器分配 operator 与 system 流，网关目录 feed 声明 `version: 2` 与 `sequenceVersion: 2`，适配方可在接受快照前拒绝不兼容的部署。已存储的 version-1 行永不重新编号：完全相同的重放以其原有 `sequence` 返回 `duplicate`，而新出现的 version-1 投递以 `version` 码被拒绝且不写入任何行。重复回执现在携带已存储的 `sequence`。
