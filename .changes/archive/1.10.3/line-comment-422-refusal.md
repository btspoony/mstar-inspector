---
category: Fixed
---

- **Deterministic line-comment 422 refusals now retire their batch immediately:** when GitHub rejects a line-comment review with HTTP 422, the live publish phase and M8 reconcile classify the send as refused, release the dispatch intent, and terminally mark the batch `refused` so it leaves recovery selection with no further discovery polling or resend. The overall review publication and Check are unaffected.
- **Ambiguous line-comment failures stay discovery-only:** HTTP 5xx, 429, network errors, timeouts, and status-less errors keep the send `unknown` with its dispatch intent retained, so recovery only runs read-only discovery and never sends a second review. Typed pre-send refusals remain refused without retiring the batch.
- **Truncated overflow diff prefixes no longer anchor incomplete hunks:** a hunk's right-side range is recorded only after its body is fully consumed, so a trailing hunk cut by the prefix boundary is excluded while complete hunks still anchor; an all-invalid batch makes no line-comment API call.

<!-- CN -->
- **确定性 line-comment 422 拒绝现在会立即退役批次：** 当 GitHub 以 HTTP 422 拒绝 line-comment review 时，live 发布阶段与 M8 reconcile 都会把发送归类为 refused，释放 dispatch intent，并将批次终态标记为 `refused`，使其离开 recovery 选择集，不再产生后续 discovery 轮询或重发。整体 review 发布与 Check 不受影响。
- **模糊的 line-comment 失败保持只读 discovery：** HTTP 5xx、429、网络错误、超时以及无状态码错误保持发送为 `unknown` 并保留 dispatch intent，recovery 只执行只读 discovery，绝不会再次发送 review。typed pre-send 拒绝仍为 refused，但不会退役批次。
- **截断的 overflow diff 前缀不再锚定不完整 hunk：** 只有在 hunk body 完整消费后才记录其右侧范围，因此被前缀边界截断的尾部 hunk 会被排除，完整 hunk 仍正常锚定；全部无效的批次不会发起任何 line-comment API 调用。
