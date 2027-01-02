---
category: Changed
---

- **Dawn Brass v1.0 dashboard design system**: the console now ships the Dawn Brass v1.0 dual-theme system across sign-in, home, workspaces, the PR queue and PR detail, and Insights & Configuration (`#797`–`#801`): midnight-navy and light-alabaster surface ladders, a twilight-lavender accent with brass reserved for the brand mark, eight typography roles, two-tier radii, the orbit-notch shell, and harmonized sidebar hover arcs, secondary buttons and inset wells.
- **Pre-release hardening**: button hover and disabled borders keep their variant styling; workspace switches clear stale promotion candidates, bot/member pages ignore out-of-order responses, and Insights KPI cards omit synthetic deltas; removing a member, deleting a user, or demoting a member revokes their workspace MCP tokens, OAuth consent discloses requested scopes and defaults to `mcp:read`, and OAuth register/authorize are per-IP rate limited with stale unused-client pruning; PR queue verdict grouping and accessibility details in the sidebar, queue table and PR detail checkbox were corrected; staging deploys treat a no-push image as unchanged and validate required secrets before remote D1 migrations; unreleased changelog, design docs, the token generator header, test guards and i18n parity/dead-key checks were brought up to date, and root `@mstar-harness/engine` and `happy-dom` are pinned exactly.

<!-- CN -->
- **Dawn Brass v1.0 Dashboard 设计系统**：控制台在登录、首页、工作区、PR 队列与 PR 详情以及 Insights 与配置界面全面采用 Dawn Brass v1.0 双主题体系（`#797`–`#801`）：午夜海军蓝与浅色雪花石膏表面阶梯、暮紫强调色并将黄铜保留给品牌星标、八级排版角色、两级圆角、orbit-notch 外壳，并对齐侧边栏悬停弧线、次级按钮与内嵌凹槽样式。
- **发布前加固**：按钮悬停与禁用边框保持各自变体样式；切换工作区会清空过期的推广候选，Bot/成员页面忽略乱序响应，Insights KPI 卡片不再显示虚构的环比；移除成员、删除用户或降级成员时会撤销其工作区 MCP 令牌，OAuth 授权页披露请求的作用域并默认 `mcp:read`，OAuth 注册/授权按 IP 限流并清理过期的未使用客户端；修正 PR 队列判定分组以及侧边栏、队列表格与 PR 详情复选框的无障碍细节；staging 部署将未推送镜像视为未变更，并在远程 D1 迁移前校验必需密钥；同步更新未发布变更日志、设计文档、token 生成器注释、测试守卫与 i18n 对齐/死键检查，并将根目录 `@mstar-harness/engine` 与 `happy-dom` 固定为精确版本。
