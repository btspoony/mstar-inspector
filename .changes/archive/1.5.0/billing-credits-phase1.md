---
category: Added
---

- **Business-owned billing and Credits.** SaaS workspaces now have one commercial system of record: immutable catalog snapshots, a canonical subscription-event inbox, included Credit grants, an append-only Credit ledger with first-expired-first-out consumption, execution authorization before a review starts, and refund, grace and expiry handling. Credits are the only tenant-visible denomination; RP stays internal. The payment integration remains deployment-private and self-hosted operation stays free of gateway and Credit dependencies.
- **Tenant and operator billing surfaces.** The workspace settings quota tab shows Credits, lots, ledger entries and subscription actions on SaaS, and is absent on self-hosted. Operators can publish a versioned BYOK basis-point rate, set the past-due grace window and issue audited Credits grants; the rate is validated to the `0..0.15` domain and the grace window to `1..720` hours.

<!-- CN -->
- **业务侧账单与 Credits。** SaaS 工作区现在拥有唯一的商业事实来源：不可变目录快照、规范订阅事件收件箱、包含的 Credit 授予、只追加且按先到期先消耗的 Credit 账本、审查启动前授权，以及退款、宽限与到期处理。Credits 是租户唯一可见的计价单位，RP 仅作内部使用；支付集成仍部署在私有侧，自托管运行不依赖网关或 Credit。
- **租户与运营方账单界面。** SaaS 的工作区设置配额页展示 Credits、授信批次、账本条目和订阅操作，自托管下不渲染。运营方可发布带版本的 BYOK 基点费率、设置逾期宽限时长并发放有审计记录的 Credits 授予；费率校验限定 `0..0.15`，宽限时长限定 `1..720` 小时。
