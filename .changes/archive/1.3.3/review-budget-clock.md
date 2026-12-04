---
category: Fixed
---

- **Queue wait no longer counts against a review's time cap.** The absolute deadline is frozen from the first admission's entry instant (`created_ms + capMs`) rather than the original queue-send time, so a delayed delivery still receives its full configured cap. The admin duration report uses the same admission instant for its queue-wait phase.
- **A budget-stopped Check now names the limit that actually applied.** The runner's `limitedBy` value selects `cap-stop` or `budget-stop` instead of inferring the category from the phase window, and a late settlement cannot mint a second Check generation over an already terminal attempt.

<!-- CN -->
- **队列等待不再计入审查时间上限。** 绝对截止时间从首次准入的进入时刻（`created_ms + capMs`）冻结，而不是原始入队时间，因此延迟投递仍能获得完整配置上限。管理端耗时报表也使用同一准入时刻计算排队等待阶段。
- **因预算停止的 Check 现在会标明实际生效的限制。** runner 的 `limitedBy` 值决定 `cap-stop` 或 `budget-stop`，不再根据阶段窗口推断；迟到的结算也不会再对已终态的尝试创建第二个 Check generation。
