---
category: Fixed
---

- **An abandoned review delivery now recovers exactly once on redelivery instead of being skipped forever.** Admission creates one replacement generation for each non-`done` claim, later redeliveries reuse it, comment-trigger claims are requeued, and the claim is retained when the replacement send fails. A failure to read the abandonment record returns a retryable 503 without sending anything.
- **A Check update that provably sent no request no longer burns a retry.** A missing client, a pre-send fence or the terminal dispatch-claim refusal releases the exact lease without spending an attempt, including when `review.check.max_attempts` is `1`, so the next reconciler tick can perform the single update instead of stranding the Check in `local-error`.

<!-- CN -->
- **被放弃的审查投递现在会在重投时恰好恢复一次，而不再永远跳过。** 准入会为每个非 `done` 的 claim 创建一个 replacement 代次，后续重投复用该 id；评论触发的 claim 会重新入队，且 replacement 发送失败时保留 claim。读取放弃记录失败时返回可重试的 503，且不发送任何内容。
- **可证明未发出请求的 Check 更新不再消耗重试次数。** 缺少客户端、发送前栅栏或终端派发 claim 拒绝时，会释放精确租约而不消耗 attempt；即使 `review.check.max_attempts` 为 `1`，下一个 reconciler tick 也能完成唯一一次更新，而不是把 Check 永久留在 `local-error`。
