---
category: Fixed
---

- **Page-level tab spacing alignment.** Aligned page-level `variant="line"` `<Tabs>` spacing to `--spacing-4` (16px) across `WorkspaceSettingsPage` (including the workspace configuration section stack), `AppDetailPage`, and `TargetsPage`, matching the section-to-section vertical rhythm.
- **Deterministic CI test stability.** Replaced the hex-colliding `"bbb"` sentinel in `tests/pipeline/reply-lost-cleanup.test.ts` with a non-hex sentinel to prevent collisions with random publication UUIDs, and hardened Miniflare integration test timeouts and disposal in `tests/integration/billing-gateway-roundtrip.test.ts`.

<!-- CN -->
- **页面级 Tab 间距对齐。** 将 `WorkspaceSettingsPage`（含工作区配置区块栈）、`AppDetailPage` 与 `TargetsPage` 中页面级 `variant="line"` `<Tabs>` 与下方内容区的间距统一对齐为 `--spacing-4`（16px），与各区块间垂直节奏保持一致。
- **CI 测试稳定性修复。** 将 `tests/pipeline/reply-lost-cleanup.test.ts` 中可能与随机发布 UUID 碰撞的十六进制哨兵 `"bbb"` 替换为非十六进制哨兵，并加固 `tests/integration/billing-gateway-roundtrip.test.ts` 的 Miniflare 集成测试超时与清理逻辑。
