---
category: Added
---

- **False-positive promotion candidates on Quality Insights:** Quality Insights now shows a Promotion candidates card below quality metrics that lists repeated false-positive feedback groups as custom-rule or path-ignore candidates for the current workspace or repository scope, with feedback counts and sample notes. Owners and admins can edit the draft text, choose workspace or repository promotion scope, and promote the whole feedback group in one step, while members see a read-only view. If candidates fail to load, the card degrades locally without affecting quality metrics, and promotion is open to all tiers.
- **Remote MCP "Connect your coding agent" guide:** for Pro SaaS and self-hosted workspaces, the MCP access tokens settings row now includes a 30-second connect guide explaining OAuth 2.1 browser authorization (enter the MCP endpoint URL in an OAuth-capable client, approve in the browser, and revoke the resulting `OAuth: <client>` token from the list at any time). It offers one-click copyable setup snippets for Claude Code CLI, Cursor / Windsurf (`mcp.json`), and Codex / generic HTTP using the live endpoint URL, plus a ready-to-try sample prompt in English and Chinese. The existing Pro lock and manual token mint/revoke flow are unchanged.
- **Fix prompt scope and format selectors on pull request detail:** Copy Fix Prompt now lets reviewers choose a scope (all non-nit findings, must-fix only, or must-fix plus should-fix) and an output format (Markdown, compact checklist, or structured JSON with only safe finding fields). Default copy behavior is unchanged, and an empty selected scope shows a clear hint instead of copying nothing.

<!-- CN -->
- **质量洞察中的误报沉淀候选卡片：** 质量洞察在质量指标下方新增“误报沉淀候选”卡片，按当前工作区或仓库作用域展示可转化为自定义规则或路径忽略的反复误报反馈分组，并显示反馈数量与示例说明。所有者和管理员可编辑草稿内容、选择沉淀到整个工作区或当前仓库，并一键提升整组反馈；普通成员看到只读视图。候选加载失败时卡片在本地降级提示，不影响质量指标展示，且沉淀功能不设套餐门槛。
- **Remote MCP「连接你的编码助手」引导：** 在 Pro SaaS 与自托管工作区中，MCP 访问令牌设置行新增 30 秒连接引导，说明 OAuth 2.1 浏览器一键授权流程（在支持 OAuth 的客户端中填入 MCP 端点 URL 并在浏览器确认授权，签发的 `OAuth: <client>` 令牌可随时在下方列表撤销）。引导提供 Claude Code CLI、Cursor / Windsurf（`mcp.json`）和 Codex / 通用 HTTP 的一键复制配置片段（均使用实时端点 URL），以及中英文的快速试用提示词。原有 Pro 锁定提示与手动令牌创建/撤销流程保持不变。
- **Pull Request 详情页修复提示词范围与格式选择：** 「复制 AI 修复提示词」新增范围选择（全部非 nit 问题、仅必须修复、必须修复与建议修复）和输出格式选择（Markdown、精简任务清单，或仅包含安全发现字段的结构化 JSON）。默认复制行为保持不变；所选范围无匹配问题时会显示明确提示而不是复制空内容。
