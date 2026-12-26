---
category: Added
---

- Added a **workspace-level Bot-PR review policy** (`ignore` by default, `allow_list`, or `all`) configurable by workspace owners and admins under **Settings → Configuration** (`GET`/`PUT /:workspaceRef/api/settings/bot-pr-policy`), with a conditional allowlist for external `[bot]` authors (up to 50 normalized logins, 100 characters each) while always excluding this App's own bot account and bot comments.

<!-- CN -->
- 新增**工作区级 Bot PR 审查策略**（默认 `ignore`，支持 `allow_list` 与 `all`），工作区所有者与管理员可在**设置 → 配置**页面管理（`GET`/`PUT /:workspaceRef/api/settings/bot-pr-policy`）。选择 `allow_list` 时可配置外部 `[bot]` 白名单（最多 50 项、每项不超过 100 个字符），同时始终排除本 App 自身的 Bot 账号与 Bot 评论以防止自循环。
