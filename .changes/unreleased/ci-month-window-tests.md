---
category: Fixed
---

- **Month-window tests no longer depend on the calendar day.** The quota-version fixture uses an instant already in force instead of a fixed 15th of the month, and the archived-factor fixture writes `occurred_at` as an ISO-8601 instant instead of SQLite's `datetime('now')`, whose space-separated form sorted before the month window on the 1st.

<!-- CN -->
- **月度窗口测试不再依赖日期。** quota 版本 fixture 改用已生效的时刻，不再固定为本月 15 日；归档因子 fixture 的 `occurred_at` 改为 ISO-8601 时刻，替代在每月 1 日会排到月度窗口之前的 SQLite `datetime('now')`。
