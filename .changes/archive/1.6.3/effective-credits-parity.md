---
category: Added
---

- **Effective Credits parity and pending Free allowance.** `GET /api/billing` now computes an unminted current-month Free allowance read-only (zero database writes) so displayed available Credits match execution preflight authorization before the first review of the month, and exposes `pendingFreeGrant` metadata alongside an inline pending-activation row and credit composition breakdown in `WorkspacePlanUsage`.
- **Configurable low-balance warning threshold.** Added a platform-wide low-balance warning threshold (`1..99%` of used plus reserved share) configurable under `/_internal_admin/runtime`, surfacing a warning banner on tenant Plan & Usage when reached.

<!-- CN -->
- **有效可用额度一致口径与待激活 Free 月度额度。** `GET /api/billing` 现对当月尚未铸造批次的 Free 工作区以纯只读方式（零写库）补齐应得月度额度，使页面展示可用额度在首次审查前即与执行预检一致；同时返回 `pendingFreeGrant` 元数据，并在 `WorkspacePlanUsage` 中清晰展示待激活说明与额度构成。
- **可配置的低余额预警阈值。** 在 `/_internal_admin/runtime` 新增平台级低余额预警阈值配置（`1..99%`，按已用加预留占比计算），达到阈值时在租户「套餐与用量」页面展示提醒。
