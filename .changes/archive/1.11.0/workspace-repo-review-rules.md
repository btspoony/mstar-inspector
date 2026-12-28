---
category: Added
---

- Added **workspace and repository review rules and scope controls** for workspace owners and admins: custom review rules, ignored path globs, target-branch filters, and review output language, configured via `GET`/`PUT /:workspaceRef/api/settings/review-rules` and per-repository `GET`/`PUT /:workspaceRef/api/targets/:targetId/review-rules`, with repository fields inheriting workspace defaults until overridden or restored, filtered diffs and findings, zero-LLM short-circuit when all changed files are ignored, and an Atelier Stream settings card in the workspace defaults and repository settings tabs.

<!-- CN -->
- 新增**工作区与仓库审查规则与范围控制**：工作区所有者与管理员可配置自定义审查规则、忽略路径 glob、目标分支过滤与审查输出语言，通过 `GET`/`PUT /:workspaceRef/api/settings/review-rules` 管理默认值，并通过 `GET`/`PUT /:workspaceRef/api/targets/:targetId/review-rules` 按仓库覆盖或恢复继承；审查时按 glob 过滤 diff 与发现项，全部变更文件被忽略时跳过模型调用，并在工作区默认设置与仓库设置标签页提供 Atelier Stream 配置卡片。
