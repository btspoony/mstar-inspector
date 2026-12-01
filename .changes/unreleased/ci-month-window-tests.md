---
category: Fixed
---

- **Month-window fixtures no longer assume the run is past the 15th.** The quota-version fixture uses an instant already in force, and the archived-factor fixture writes `occurred_at` in the ISO-8601 form the production writers use, so both pass on the 1st of a month.

<!-- CN -->
- **月度窗口 fixture 不再假设运行日已过 15 日。** quota 版本 fixture 改用已生效的时刻；归档因子 fixture 的 `occurred_at` 改为生产写入使用的 ISO-8601 形式，因此两者在每月 1 日都能通过。
