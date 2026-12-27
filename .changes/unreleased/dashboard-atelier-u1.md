---
category: Added
---

- **Workspace PR queue and Quality Insights:** Workspace managers now land directly on the grouped PR queue at `/dashboard/<workspace>/prs`, with workspace members landing on `/dashboard/<workspace>/repos`. The queue groups pull requests into Reviewing, Needs attention, and Ready / Completed using real review fields, with state filter pills and live counts, repository filtering, keyword search, refresh, and `j` / `k` / `Enter` keyboard triage. A new `/dashboard/<workspace>/insights` page brings workspace-level quality insights into the main navigation.
- **Grouped collapsible sidebar and quiet top bar:** The desktop sidebar groups destinations under Review and Configure, collapses to icons via the top bar button or the `[` shortcut, and keeps the mobile drawer. The 44px top bar adds clickable breadcrumbs and a live reviewing indicator when reviews are running, alongside the L3b brand mark and workspace switcher.
- **Members inside Settings and bookmark compatibility:** Workspace members management now lives on the Members tab of Settings (`/dashboard/<workspace>/settings?tab=members`). Existing `/repos`, repository detail, and `/members` bookmark URLs continue to work unchanged.

<!-- CN -->
- **工作区 PR 队列与质量洞察：** 工作区管理员现在登录后直接进入 `/dashboard/<workspace>/prs` 分组 PR 队列，普通成员落在 `/dashboard/<workspace>/repos`。队列基于真实审查字段将 PR 分为 Reviewing、Needs attention 与 Ready / Completed 三组，提供带实时数量的状态筛选胶囊、仓库筛选、关键词搜索、刷新以及 `j` / `k` / `Enter` 键盘分诊。新增 `/dashboard/<workspace>/insights` 页面，将工作区级质量洞察纳入主导航。
- **分组可折叠侧栏与简洁顶栏：** 桌面侧栏按 Review 与 Configure 分组，可通过顶栏按钮或 `[` 快捷键折叠为图标，并保留移动端抽屉。44px 顶栏新增可点击面包屑，以及仅在审查进行中出现的实时 reviewing 指示器，同时保留 L3b 品牌标识与工作区切换器。
- **成员管理并入设置与书签兼容：** 工作区成员管理现位于设置的成员页签（`/dashboard/<workspace>/settings?tab=members`）。既有 `/repos`、仓库详情与 `/members` 书签 URL 继续正常使用。
