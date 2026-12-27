---
category: Fixed
---

- **Manual rerun recovery, claim release resilience, and additive per-bot addressed-finding attribution:** owed-Check recovery now preserves a manual rerun's `rerun_request_id`, so recovered Checks keep the `#manual:<rerun_request_id>` attempt key and distinct same-head reruns never collide; terminal manual rerun claim release retries once on a transient D1 fault and logs a structured `manual_rerun_claim_release_failed` warning instead of masking settlement; the Check reconciler pass reconciles orphaned active claims from D1 terminal evidence (expiry, matching review row, terminal manual rerun Check, or post-claim failure without a live inflight row); and `by_bot[].addressed_findings` in Quality Insights attributes each addressed finding to at most one originating bot, making the per-bot counts additive with `addressed_count`.

<!-- CN -->
- **手动重新审查恢复、认领释放容错与按 Bot 可加的已解决发现项归因：** owed-Check 恢复现在保留手动重新审查的 `rerun_request_id`，恢复后的 Check 继续使用 `#manual:<rerun_request_id>` 尝试键，同一 head 上的多次不同重新审查不再冲突；手动重新审查认领的终态释放在瞬时 D1 故障时会立即重试一次，持久故障则记录结构化 `manual_rerun_claim_release_failed` 警告，不再掩盖结算结果；Check 协调器每轮都会根据 D1 终态证据回收遗留的活跃认领（已过期、存在匹配 review 行、手动重新审查 Check 已终态，或认领后出现失败记录且无活跃 inflight 行）；Quality Insights 中的 `by_bot[].addressed_findings` 现将每个已解决发现项至多归因给一个来源 Bot，使各 Bot 计数与 `addressed_count` 保持可加。
