---
category: Fixed
---

- **Billing handoff CSP**: The dashboard content security policy now allows form submissions only to the exact validated HTTPS origin of the configured billing handoff URL; invalid, non-HTTPS, or relative values leave the policy unchanged.
- **Remote MCP token scopes**: OAuth and manually created MCP tokens now use `mcp:read` and `mcp:write` scopes. Legacy read tokens keep read-only access, write tools fail closed without `mcp:write`, and manual token creation accepts an explicit scope selection.
- **Automatic billing refunds**: A charged review execution is refunded exactly once when lifecycle reconciliation marks its publication permanently failed, and replays do not refund twice.
- **Rerun and maintenance gates**: Dashboard manual reruns and the remote MCP endpoint now honor the review workflow route gate and maintenance mode consistently with webhook processing.
- **Catalog refresh checks**: The catalog refresh workflow runs co-located source tests as well as the test directory.
- **Cleanup and deep links**: The unused review-bot settings route and unused dashboard translations were removed, and signed-out dashboard deep links keep safe `/dashboard/...` return paths with query strings through login.

<!-- CN -->

- **账单跳转 CSP**：Dashboard 的内容安全策略现在只允许向已配置的账单跳转地址的精确 HTTPS 源提交表单；无效、非 HTTPS 或相对地址不会改变该策略。
- **远程 MCP 令牌作用域**：OAuth 与手动创建的 MCP 令牌统一使用 `mcp:read` 与 `mcp:write` 作用域。旧的只读令牌保持只读权限，写操作在缺少 `mcp:write` 时默认拒绝，手动创建令牌支持显式选择作用域。
- **自动账单退款**：当生命周期协调将已计费的审查发布标记为永久失败时，会自动退款且只退一次；重放不会重复退款。
- **重跑与维护门禁**：Dashboard 手动重跑与远程 MCP 端点现在与 webhook 处理一致地遵守审查工作流路由门禁和维护模式。
- **目录刷新检查**：目录刷新工作流现在会同时运行与源码同目录的测试以及测试目录下的测试。
- **清理与深链**：移除了未使用的审查机器人设置路由与未使用的 Dashboard 文案，未登录的 Dashboard 深链在登录后保留安全的 `/dashboard/...` 路径及查询参数。
