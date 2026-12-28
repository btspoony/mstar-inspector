---
category: Fixed
---

- **Recheck now runs yield-only with short row keys and optional conflict indexes:** the dedicated `mstar-recheck-seat` agent runs with only `yield` enabled over the supplied evidence catalog and discussion context, maps finding row IDs to short keys (`r1..rN`) on the prompt boundary before remapping back for validation, and treats `relatedCurrentFindingIndexes` as optional (defaulting to `[]`).
- **Targets absent from the diff now get bounded HEAD context instead of premature drops:** the Worker forwards open findings with a non-null `filePath` even when the diff has no matching slice (while keeping `filePath === null` excluded), and the runner supplements bounded `current-head-window` or `file-absent-at-head` slices under `head-ev-`. On legacy full-load reads, `readRecheckDoc` structurally gates `head-ev-` rows while keeping full body-aware validation on Worker diff-slice rows.
- **Diff capture failures now block recheck assembly before the runner runs:** `diffCaptureFailure` (`overflow`, `unreadable`, or `empty` with non-empty `numstat`) is evaluated before assembling `recheckInput`, keeping affected rows `context-incomplete` instead of forwarding targets without a diff.
- **Review assignments now fence untrusted PR and linked-issue context:** `seatAssignment` and `deepAssignment` append a neutralized `<untrusted_pr_context>` block via `formatPrContextFence` when PR context is present and omit it when absent or empty; the report seat path is unchanged.

<!-- CN -->
- **Recheck 改为 yield-only 执行，并使用短行键与可选冲突索引：** 专用 `mstar-recheck-seat` 代理仅保留 `yield` 工具，仅基于输入的证据目录与讨论上下文完成复核；prompt 边界使用短键（`r1..rN`）并在校验前映射回真实行 ID，同时将 `relatedCurrentFindingIndexes` 视为可选字段（缺省为 `[]`）。
- **diff 中缺失切片的目标改为补充有界 HEAD 上下文而非提前丢弃：** 只要 `filePath` 非空，Worker 即使在 diff 中没有匹配切片也会继续转发该目标（`filePath === null` 仍保持排除），runner 会在 `head-ev-` 前缀下补充有界的 `current-head-window` 或 `file-absent-at-head` 切片。旧版 full-load 读取中，`readRecheckDoc` 对 `head-ev-` 行执行结构校验，对 Worker diff 切片行保留完整的 body-aware 校验。
- **diff 捕获失败现在会在 runner 运行前阻止组装 recheckInput：** `diffCaptureFailure`（`overflow`、`unreadable` 或 `numstat` 非空时的 `empty`）现已在组装 `recheckInput` 前完成判定，确保受影响行保持 `context-incomplete`，避免在缺少 diff 时继续转发目标。
- **review 任务提示词现在对不可信 PR 与关联 issue 上下文加栅栏：** 当存在 PR 上下文时，`seatAssignment` 与 `deepAssignment` 通过 `formatPrContextFence` 附加经中和处理的 `<untrusted_pr_context>` 块，缺失或为空时省略；report 席位路径保持不变。
