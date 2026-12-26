---
category: Changed
---

- **Atelier root Hero:** the bare SPA root (`/` and `/index.html`) now renders a minimal Atelier Navy + Gold Hero outside the Dashboard shell, with bundled hero artwork and an Enter Dashboard CTA. Root routing boundary documented: production `inspector.mstar.page/*` remains served by the marketing Worker, while staging and self-hosted bare `/` is served by the Inspector SPA; bare `/` no longer auto-redirects unauthenticated visitors to login.
- **Bot detail default chain dedup:** the default chain is stated once in a header strip with an Edit default chain shortcut that opens and focuses the chain editor, removing the repeated default-chain line from the capability summary.
- **Provider status and key disclosure:** provider cards now show one aggregate key status (failed, verified, endpoint reachable, or unverified), move per-key details behind an explicit Manage keys / Hide keys disclosure, and drop the unexplained template tier badge.
- **Outline button shadow cleanup:** removed the default drop shadow from `outline` and `destructive-outline` button variants.
- **Atelier Stream page pass:** refactored page-level layout and surfaces across Repositories (Targets), PRs (Pull request detail), Insights, Apps and App detail, Settings and Provider settings, Members, Onboarding, and Login/Auth onto the shared Atelier primitives and tokens.

<!-- CN -->
- **Atelier 根路径 Hero：** SPA 裸根路径（`/` 与 `/index.html`）现在在 Dashboard 外壳之外渲染极简 Atelier 深蓝金 Hero，包含内置主视觉插画与进入 Dashboard 主按钮。已记录根路径路由边界：生产环境 `inspector.mstar.page/*` 仍由营销站点 Worker 承接，预发布与自托管环境的裸 `/` 由 Inspector SPA 承接；未登录访问裸 `/` 不再自动跳转登录页。
- **Bot 详情默认链去重：** 默认链统一在页头信息条展示一次，并提供“编辑默认链”入口直接打开并聚焦链编辑器，移除了能力摘要中重复的默认链文案。
- **Provider 状态聚合与密钥披露：** Provider 卡片改为展示单一聚合密钥状态（失败、已验证、端点可达或未验证），单个密钥明细收进“管理密钥 / 收起密钥”折叠区，并移除了含义不明的模板角标。
- **Outline 按钮阴影清理：** 移除 `outline` 与 `destructive-outline` 按钮变体的默认投影。
- **Atelier Stream 页面改造：** 将仓库、PR（Pull request 详情）、Insights、Apps 与 App 详情、Settings 与 Provider 设置、成员、Onboarding 及登录/Auth 页面的布局与表面统一迁移到共享 Atelier 原语与语义 token。
