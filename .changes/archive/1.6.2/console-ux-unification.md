---
category: Changed
---

- **Unified console UX across Members, Plan & Usage, and Workspace Configuration.** Replaced the Members summary stat grid with an inline header seat chip (keeping plan status in the top-bar workspace switcher and removing review counts from Members); merged usage and billing cards into an adaptive `WorkspacePlanUsage` view (`Free`, `Pro`, `Unlimited`, `Self-hosted`) with an always-visible paginated billing/credit ledger; adopted inline `SettingsRow` editing, dirty-state save guards, verb-only save buttons, and localized enum labels across settings surfaces.
- **Migrated platform scheduling knobs to operator runtime settings.** Moved review concurrency, multi-push strategy, and rapid-push debounce from tenant workspace settings to `/_internal_admin/runtime` (`review_runtime_settings`), and removed the legacy workspace `check-min-score` settings card.

<!-- CN -->
- **统一成员、套餐与用量及工作区配置页面 UX。** 移除成员页冗余的统计卡片和审查次数，将成员数/席位收口至页头标签（套餐状态统一保留在顶栏工作区切换器）；将用量与计费卡片整合为按套餐自适应的 `WorkspacePlanUsage` 视图（支持 `Free`、`Pro`、`Unlimited`、`Self-hosted`），并将账单与额度记录改为默认常显的分页列表；在设置页面统一采用 `SettingsRow` 行内编辑、脏状态保存守卫、纯动词保存按钮与枚举文案本地化。
- **平台调度参数迁移至运营运行时配置。** 将审查并发数、多推策略与连推防抖从租户工作区设置迁移至运营管理后台 `/_internal_admin/runtime`（`review_runtime_settings`），并移除旧版工作区 `check-min-score` 配置卡片。
