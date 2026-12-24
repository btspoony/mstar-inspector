---
category: Added
---

- **Free shared-bot runtime controls**: Operators can toggle the Free shared-bot runtime switch and configure the GitHub account-age threshold (default 30 days; `0` disables the age check) without a deploy, with changes audited and exposed in the Operator Admin UI. **Rollout note**: existing Free workspace owners must sign in with GitHub once more to record `github_created_at` before the shared-bot age check can pass; until then the shared bot is fail-closed for them.
- **Deterministic Credit review estimates**: Onboarding/setup, bot list, billing and review-usage responses now include deterministic `review_estimates` for SaaS Free and Pro plans (omitted for Unlimited and self-hosted deployments).
- **1-Paste BYOK Quick Setup**: Added verify and create endpoints (`POST /api/review-bots/quick-setup/verify` and `POST /api/review-bots/quick-setup`) for materializable providers.
- **One-screen onboarding setup admit**: Added the single-OAuth setup admit ticket (`__Host-mstar-setup-admit` cookie) with `GET /api/setup/admit-state` and `POST /api/setup/complete` endpoints.

<!-- CN -->
- **Free 共享 Bot 运行时控制**：Operator 无需重新部署即可开关 Free 共享 Bot 运行时开关并配置 GitHub 账号年龄阈值（默认 30 天，`0` 表示关闭年龄校验），变更记录审计日志并在 Operator Admin UI 中提供控制项。**上线提示**：存量 Free 工作区所有者需重新使用 GitHub 登录一次以记录 `github_created_at`，否则无法通过共享 Bot 的年龄校验；在此之前，共享 Bot 对他们保持 fail-closed（默认拒绝）状态。
- **确定性 Credit 评审次数预估**：onboarding/setup、Bot 列表、billing 与 review-usage 响应新增确定性的 `review_estimates` 字段，面向 SaaS Free 和 Pro 套餐（Unlimited 及自托管部署不返回）。
- **1-Paste BYOK 快速配置**：为可实体化（materializable）的 provider 新增校验与创建端点（`POST /api/review-bots/quick-setup/verify` 和 `POST /api/review-bots/quick-setup`）。
- **单屏 onboarding setup admit**：新增单次 OAuth setup admit 票据（`__Host-mstar-setup-admit` Cookie）以及 `GET /api/setup/admit-state` 和 `POST /api/setup/complete` 端点。
