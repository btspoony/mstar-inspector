---
category: Changed
---

- **Topbar deduplication and detail breadcrumbs:** Top-level dashboard pages no longer repeat their page title in the top bar, while detail views show a clickable breadcrumb trail (for example, Pull requests back to the queue with the current PR number beside it). The workspace switcher stays in the top bar on all pages.
- **Searchable repository filter:** The repository filter on the PR queue and quality insights now uses a searchable combobox (`SearchableCombobox`) with keyboard navigation and an "all repositories" option. It is an accessible text input (`role="combobox"`) backed by an ARIA listbox.
- **Grouped PR queue and queue filters:** The PR queue groups rows into Reviewing, Needs attention, Ready, and Done with default filter `All`, and removes merged/closed PRs from the active groups. State renders as a tone icon rather than a repeated badge; severity counts render only non-zero entries as colored dots with plain numbers, alongside review score, round, and `Failures ×N` badges only when failures exist. Keyboard shortcuts support `/` to focus search, `j`/`k` to move the active row, `Enter` to open, `[` to collapse the sidebar, and `Esc` to return from detail (closing an open drawer first).
- **Zero-repository onboarding:** Opening the PR queue in a workspace with zero connected repositories shows a three-step onboarding card with a direct repository setup link for owners/admins, and a read-only status notice for members.
- **Per-finding Fix Prompt selection:** PR detail findings have checkboxes with open findings selected by default, and the action bar button shows the selected count (`Copy Fix Prompt (N)`). Clicking it opens the Fix Prompt preview drawer preloaded with only the selected findings, keeping scope and format selectors and copy fallback behavior intact.
- **Insights charts, CSV export, and attribution:** Quality insights drop expanded chart data tables in favor of two-column chart grids on desktop (single column on mobile), add a per-chart `Download CSV` button using the shared CSV builder, and place the four-cell Token KPI strip above the token charts. Hotspot files show their repository column on the multi-repository workspace view (hidden for a single repository or target), bot efficiency shows bot name and workspace name (falling back to `bot_id` when names are absent), and all new fields degrade safely when omitted by older payloads. Full ISO timestamp buckets render short `M/D` date labels and thin X-axis ticks to the measured chart width so labels stay legible without overlapping or overflowing.

<!-- CN -->
- **顶栏去重与详情面包屑：** 一级页面不再在顶栏重复显示页面标题；详情页顶栏展示可点击面包屑（如 `Pull requests` 返回队列，旁边显示当前 PR 编号）。工作区切换器在所有页面保留在顶栏中。
- **可搜索仓库筛选：** PR 队列与质量洞察的仓库筛选改用可搜索下拉框（`SearchableCombobox`），支持键盘导航和「全部仓库」选项，采用带 ARIA listbox 的无障碍文本输入框（`role="combobox"`）。
- **分组 PR 队列与筛选：** PR 队列按「审查中 / 需要关注 / 可合并 / 已完成」分组，默认筛选为「全部」，`merged` / `closed` PR 不再进入活跃分组。状态改为图标加屏幕阅读器标签；严重程度只渲染非零项（色点 + 纯数字），并展示审查分数、轮次以及仅在非零时出现的 `失败 ×N` 徽章。支持快捷键：`/` 聚焦搜索、`j`/`k` 切换选中行、`Enter` 打开、`[` 折叠侧栏、`Esc` 从详情返回（抽屉打开时优先关闭抽屉）。
- **零仓库接入引导：** 工作区尚无接入仓库时打开 PR 队列，管理员/所有者看到三步引导卡并可一键直达仓库接入；普通成员看到只读提示。
- **按条勾选生成修复提示词：** PR 详情的 finding 支持逐条勾选（默认选中未解决项），操作条主按钮实时显示选中数量（`Copy Fix Prompt (N)`），点击后打开只包含所选 finding 的预览抽屉，保留既有范围、格式选择与复制降级逻辑。
- **洞察双栏图表、CSV 导出与归属展示：** 质量洞察移除展开的图表数据表，改为桌面双栏、移动端单栏的图表网格；每张图表右上角提供 CSV 导出按钮（复用共享 CSV 构建器）；Token 四格 KPI 条移至图表上方。多仓库工作区视图的热点文件表显示所属仓库列（单仓或仓库级视图隐藏）；机器人效率优先展示名称与工作区名称（缺失时回退 `bot_id`）；新增可选字段在旧响应缺失时安全回退。完整 ISO 时间戳桶以短格式 `M/D` 展示日期标签，并按图表实测宽度抽稀横轴刻度，避免标签重叠或溢出。
