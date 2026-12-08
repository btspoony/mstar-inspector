---
category: Fixed
---

- **A new period now keeps an unrecovered dunning in the same write.** When the live subscription is active, names the same `subscriptionRef`, and is `past_due` with a pinned grace deadline, `subscription.started`/`subscription.renewed` carries that exact status and deadline into the new period's row — immediately on arrival and on deferred activation — so a paid period can no longer reopen admission while the payment problem is unresolved. The included allowance is still granted, reservations stay refused once the preserved deadline has passed, and only a same-reference `subscription.recovered` clears the dunning. A different reference, an inactive row, a `current` row or a `past_due` without grace still starts `current`. The inbox lookup that previously re-derived this state is gone; the live row is the authority.

<!-- CN -->
- **新周期在同一批次内保留未恢复的欠费状态。** 当现有订阅处于 `active`、`subscriptionRef` 相同、且为带已固定宽限期的 `past_due` 时，`subscription.started`/`subscription.renewed` 会把相同的状态与精确期限带入新周期行——到货即时处理与延迟激活一致——因此已付款周期不会在付款问题未解决时重新开放准入。包含额度仍然发放；保留的期限一过，预留继续被拒绝；只有同引用的 `subscription.recovered` 会清除欠费。不同引用、非活动行、`current` 行或缺少宽限期的 `past_due` 仍从 `current` 开始。原先从 inbox 反推该状态的查询已移除，现有行即为唯一依据。
