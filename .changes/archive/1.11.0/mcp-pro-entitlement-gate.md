---
category: Changed
---

- **Remote MCP is now a Pro feature on SaaS:** minting a new MCP token and every `/mcp` request require a paid plan (`pro` or `unlimited`); Free workspaces receive HTTP `403` with `{ "error": "mcp_requires_pro" }` from token minting and `/mcp`, downgrades take effect immediately for existing valid tokens, and rejected requests do not update `last_used_at`. Free workspaces can still list and revoke legacy tokens, self-hosted deployments remain unaffected, and Workspace Settings shows a Pro lock notice with an upgrade link to the Plan & Usage tab instead of the mint form.

<!-- CN -->
- **SaaS 上的 Remote MCP 现为 Pro 专属功能：** 铸造新的 MCP 令牌以及每次访问 `/mcp` 现在都要求付费套餐（`pro` 或 `unlimited`）；Free 工作区在铸造令牌和访问 `/mcp` 时会收到 HTTP `403` 与 `{ "error": "mcp_requires_pro" }`，降级对现有有效令牌立即生效，被拒绝的请求不会更新 `last_used_at`。Free 工作区仍可查看和撤销旧令牌，自托管部署不受影响，工作区设置页会显示 Pro 锁定提示和前往套餐与用量标签页的升级链接，而不是铸造表单。
