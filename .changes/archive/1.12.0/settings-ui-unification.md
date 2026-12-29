---
category: Changed
---

- **Unified workspace settings card grammar:** Added the reusable `SettingsCard` pattern (default and danger tones, standardized header band, flush body) to the design system and moved all six workspace settings tabs plus single-repository settings onto it. Review policy renders three cards (`Triggers & gate`, `Eligibility & automation`, `Rules & scope`), MCP wraps its three sections in cards with the refresh action in the API key header, members render two flush `DataTable` cards with the seat chip and invite action in the header, and General pairs workspace details with a danger-toned delete card.
- **PR detail, insights and bots:** Review history rows use `px-4 py-3.5` padding with a two-line hierarchy, spaced severity counts, deduplicated model attribution and right-aligned relative time; the scorecard title drops the `Scoring V2` prefix; Insights shows an inline soft `Shared` badge instead of raw `bot_scope`; the bot list drops the Sharing column and shows shared bots with an inline badge; bot detail removes the redundant config-toggle button.
- **Design system persistence:** Promoted `SettingsCard`, tracked the settings p1 prototype with its machine fixture and contract test, synced the dashboard polish prototype, and captured the settings card and row grammar in `.agents/knowledge/best-practices/unified-settings-card-and-row-grammar.md`.

<!-- CN -->
- **工作区设置统一卡片语法：** 将可复用的 `SettingsCard` 模式（默认与危险色调、标准化标题栏、flush 主体）沉淀到设计系统，并把工作区设置全 6 个 Tab 与单仓设置统一迁入该卡片。审查策略渲染 3 张卡片（`审查触发与门禁`、`准入与自动化行为`、`审查规则与范围`），MCP 将 3 个分区收进卡片且刷新按钮归位到 API Key 标题栏，成员页渲染 2 张 flush `DataTable` 卡片且席位芯片与邀请按钮位于标题栏，常规页将工作区信息与危险色调删除卡片并列。
- **PR 详情、质量洞察与机器人：** 审查记录行使用 `px-4 py-3.5` 内边距与双行层级、带间距的严重度统计、去重后的模型归属与右对齐相对时间；评分卡标题移除 `Scoring V2` 前缀；质量洞察用柔和 `共享` 内联徽标替代原始 `bot_scope`；机器人列表移除「共享状态」列并以名称旁内联徽标标识共享机器人；机器人详情移除多余的配置切换按钮。
- **设计系统落盘：** 提升 `SettingsCard`，落盘设置 p1 原型及其机器 Fixture 与契约测试，同步 dashboard-launch-polish 原型，并在 `.agents/knowledge/best-practices/unified-settings-card-and-row-grammar.md` 沉淀设置卡片与行语法。
