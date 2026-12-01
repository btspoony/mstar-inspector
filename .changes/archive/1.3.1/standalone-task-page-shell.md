---
category: Changed
---

- **One standalone task-page shell.** Setup confirmation, claim result and claim notices now render through `taskPage`, a centered console-free shell whose layout follows the static `claim-flow.html` prototype.
- **Claimed installations are no longer re-offered, and claim copy follows the claim mode.** An installation this workspace has already claimed repositories from leaves its pending list, while other workspaces keep seeing it; the confirmation page states repository-scoped eligibility for repo claims and keeps the exclusivity and conflict copy for the legacy installation-wide claim.
- **App detail shows this workspace's claimed repositories.** A repository claim now leaves a persistent receipt on the App detail instead of existing only on the one-time result page.

<!-- CN -->
- **统一的独立任务页外壳。** 安装确认、认领结果与认领提示页统一经 `taskPage` 渲染：居中的无控制台外壳，布局以静态原型 `claim-flow.html` 为准。
- **已认领的安装不再重复提供，认领文案跟随认领模式。** 本工作区已从其认领过仓库的安装会离开本工作区的待认领列表，其他工作区仍可见；确认页对按仓库认领展示仓库范围的资格说明，整安装的旧式认领保留独占与冲突文案。
- **应用详情展示本工作区已认领的仓库。** 仓库认领在应用详情留下持久回执，而不再只存在于一次性的结果页。
