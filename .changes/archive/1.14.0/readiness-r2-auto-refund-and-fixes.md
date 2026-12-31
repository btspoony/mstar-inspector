---
category: Changed
---

- **Automatic Credit refunds for platform-fault reviews:** a charged review attempt that finishes in any of the eight closed platform-fault no-deliverable failure codes without a durable publication now automatically returns its charged Credits to the workspace exactly once, keyed by the execution token, so retries, recovery and reconciliation never refund twice; preempted, degraded-published, cleanup-limited and already-published attempts are excluded, the eight failure summaries state the automatic return, and the new implemented ADR carries the contract.
- **Billing catalog and Free shared-bot refusal safety:** the dashboard catalog no longer appends an immutable catalog snapshot from a degraded Free shared-bot switch read, and webhook Free shared-bot eligibility refusals (GitHub account age gate or platform disable) now carry their own truthful failure code and copy instead of the platform-closed delivery deferral; the billing-wire single-source ADR's Unlimited banner wording now matches the shipped Free/metered behavior.
- **MCP OAuth concurrent tabs and manual rerun sweep:** MCP OAuth CSRF state is isolated per authorization request so two picker tabs no longer invalidate each other, and the orphaned manual rerun claim reconciler bounds its per-pass D1 work before the ordinary and owed lanes while keeping the deterministic transition rules unchanged.
- **Unwired export decisions and Top-Up paired proof:** the four unwired exports received explicit wiring-or-removal decisions with citing specs and knowledge aligned, and the peer-server interface plus round-trip suite now cover the Top-Up checkout handoff, pack-bearing catalog sync, `credit.top_up_purchased` and `credit.top_up_refunded` with synthetic fixtures only.

<!-- CN -->
- **平台故障审查的自动退回 Credits：** 已扣费的审查尝试若终态落入 8 个平台故障无交付闭集且没有 durable publication，现在会按 `executionToken` 幂等地向工作区恰好退回一次对应 Credits，重试、恢复与对账不会重复退款；抢先取消、已降级发布、清理受限以及已发布的尝试均不退款，8 条失败摘要如实说明自动退回，并新增已实现的 ADR 固化该契约。
- **计费 Catalog 与 Free 共享 Bot 拒绝安全：** 仪表盘 Catalog 在 Free 共享 Bot 开关处于退化读时不再追加不可变 catalog 快照；Webhook Free 共享 Bot 资格拒绝（GitHub 账号年龄门禁或平台禁用）现使用各自真实的失败码与文案，不再复用平台关闭的交付延后文案；billing-wire 单一来源 ADR 中 Unlimited 工作区 banner 的表述也已与 Free/metered 的实际行为一致。
- **MCP OAuth 并发标签页与手动重跑扫表：** MCP OAuth 的 CSRF state 按授权请求隔离，两个 picker 标签页不再互相失效；手动重跑孤儿认领的协调器在 ordinary 与 owed lane 之前限制每轮 D1 查询工作量，同时保持确定性状态迁移规则不变。
- **未接线导出裁决与 Top-Up 配对证明：** 4 个未接线导出逐一给出接线或移除的显式裁决，并同步引用它们的 spec 与 knowledge；peer-server 接口与往返测试套件现以合成 fixture 覆盖 Top-Up checkout handoff、带 pack 的 catalog sync、`credit.top_up_purchased` 与 `credit.top_up_refunded`。
