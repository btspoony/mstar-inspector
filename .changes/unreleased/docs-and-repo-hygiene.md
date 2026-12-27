---
category: Changed
---

- Refreshed the bilingual `README.md` and `README_CN.md` to describe the capabilities shipped on `main`: multi-seat sandbox review, primary/fallback multi-model chain, workspace and repository review rules and scope controls, base-branch instructions, Bot-PR review policy, Fix Prompt, rerun entry points and static badge, finding feedback and rule promotion, Quality Insights, Remote MCP with OAuth, and Pro plan details.
- Completed `.env.example` with the Worker environment variables and secrets inventory and safe placeholder values.
- Sanitized `docs/deploy.md` by replacing real Cloudflare D1 and KV resource IDs and the personal reviewer handle with placeholders that point readers to `wrangler.jsonc`.
- Sanitized the tracked design baseline and prototype fixtures to use synthetic operators, repositories, and GitHub App identifiers only.
- Public-repository hygiene Phase 1 is complete for documentation and design fixtures; decoupling real resource IDs from `wrangler.jsonc` and the CI templates remains for a later step.

<!-- CN -->
- 刷新双语 `README.md` 与 `README_CN.md`，覆盖 `main` 已交付的能力：多席位隔离沙箱审查、多模型主备切换链、工作区与仓库审查规则及范围控制、基线分支指令、Bot PR 审查策略、修复提示词、重跑入口与静态状态徽章、发现项反馈与规则晋升、质量洞察、带 OAuth 的远程 MCP，以及 Pro 套餐说明。
- 补全 `.env.example`，列出 Worker 环境变量与密钥清单，并使用安全的占位值。
- 清理 `docs/deploy.md`，将真实的 Cloudflare D1 与 KV 资源 ID 及个人审查者账号替换为占位符，并引导读者查看 `wrangler.jsonc`。
- 清理受版本控制的设计基线与原型夹具，统一使用合成的操作者、仓库与 GitHub App 标识。
- 公开仓库卫生治理第一阶段已完成文档与设计夹具部分；将真实资源 ID 从 `wrangler.jsonc` 与 CI 模板中解耦留待后续步骤。
