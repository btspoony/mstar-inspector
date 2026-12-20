---
category: Added
---

- **Billing deployment-mode guard**: `BILLING_LIVEMODE` is now a deployment shape value (`false` locally and on staging, `true` in production). Public catalog requests, event envelopes and signed checkout/portal/cancel handoffs carry an optional `livemode` flag; catalog and event intake verify it after signature verification and fail closed with `403 livemode_mismatch` when a payload disagrees with the deployment mode.
- **Checkout kill-switch**: the `billing_checkout_open` server flag (absent means enabled) is exposed through the admin flags and the catalog response; while closed, checkout returns `403 billing_checkout_closed` while portal and cancel stay available, and the Plan & Usage screen hides the checkout action.
- **Entitlement and catalog edge fixes**: lapsed `past_due` and period-end subscriptions resolve to Free consistently in both plan-resolution paths while period-less operator overrides remain effective, and review-credit authorization refuses lapsed paid rows as `not-entitled` instead of granting free credits. Signed catalog snapshots dated more than five minutes ahead of the write clock are refused with `409 catalog_clock_skew`.

<!-- CN -->
- **计费部署模式校验**：`BILLING_LIVEMODE` 现在是部署形态值（本地与 staging 为 `false`，生产为 `true`）。公开目录请求、事件信封以及签名的 checkout/portal/cancel 交接载荷新增可选 `livemode` 字段；目录与事件入口在验签后核对，与部署模式不一致时 fail-closed 返回 `403 livemode_mismatch`。
- **结算入口开关**：新增服务端 flag `billing_checkout_open`（缺省视为开启），并在管理端 flag 与目录响应中暴露；关闭时 checkout 返回 `403 billing_checkout_closed`，portal 与 cancel 仍可用，Plan & Usage 页面隐藏 checkout 操作。
- **权益与目录边界修复**：过期的 `past_due` 与周期结束订阅在两条套餐解析路径中统一回落到 Free，无周期的运维覆盖保持有效；review-credit 授权对过期付费行返回 `not-entitled`，不再放出免费额度。签名目录快照的 `generatedAt` 超前写入时钟超过五分钟时以 `409 catalog_clock_skew` 拒绝。
