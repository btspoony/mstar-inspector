---
category: Fixed
---

- **Review alert lane**: forward migration `0171_review_signal_outbox_halt_codes.sql` excludes every deliberate halt code from the outbox triggers and drains pending halt rows; `review_failures` stays intact.
- **Fault boundaries and webhook routing**: queue batches explicitly retry below the retry ceiling and throw at the ceiling; workflow clock reads stay inside the guarded flow and wait-runner platform faults are attributed; paid steps keep zero retries; webhook bot selection uses the workspace's effective review-depth settings.
- **Review engine and settlement**: rejected stale runners enqueue per-attempt preemption tasks, and adoption-expiry token usage is written atomically behind a per-call settlement receipt (`0172_review_settlement_receipt.sql`) so stale or conflicting replays cannot overwrite it. The admin data-upgrades list skips preflight for pending or completed items unless recheck is requested.
- **HTTP and refresh guards**: SPA `fetchJson`/`ErrorState` classify 401/403/5xx/network/contract errors with actionable copy; production routes include `/index.html`; a same-origin `Origin`/`Sec-Fetch-Site` mutation guard is mounted on the cookie-authenticated dashboard and admin apps; `refresh-catalog.yml` publishes a `catalog-refresh-gate` status bound to the pushed commit after its gate passes.

<!-- CN -->
- **Review 告警通道**：前向迁移 `0171_review_signal_outbox_halt_codes.sql` 将全部主动停机码从 outbox 触发器中排除，并清理待处理的停机行；`review_failures` 保持完整。
- **故障边界与 webhook 路由**：队列批次在重试上限以内显式重试、到达上限时抛出；工作流时钟读取留在受保护流程内并对 wait-runner 平台故障做归因；付费步骤保持零重试；webhook 机器人选择改用工作区生效的 review 深度配置。
- **Review 引擎与结算**：被拒绝的过期 runner 会为每次尝试入队抢占任务；adoption 过期时的 token 用量写入在同一原子批次中，并由每次调用的结算回执（`0172_review_settlement_receipt.sql`）保护，过期或冲突的重放无法覆盖。管理端 data-upgrades 列表对 pending/completed 项跳过预检，除非显式请求 recheck。
- **HTTP 与刷新校验**：SPA 的 `fetchJson`/`ErrorState` 对 401/403/5xx/网络/契约错误给出可操作的分类文案；生产路由补上 `/index.html`；基于 cookie 认证的 dashboard 与 admin 应用挂载同源 `Origin`/`Sec-Fetch-Site` 写请求校验；`refresh-catalog.yml` 在 gate 通过后为推送的提交发布 `catalog-refresh-gate` 状态。
