---
category: Fixed
---

- **Root SPA routing & CSP:** Served `/` through the Worker with per-request nonce CSP, security headers, signed-in redirect to the workspace landing route, and the dashboard maintenance fence, with disjoint `_headers` asset rules (#698).
- **Proxy alias compatibility:** Propagated non-secret alias `compat` metadata into runner synthesis and injected `x-opencode-session` on proxied requests to prevent redundant thinking-capability 400 probes and improve prompt-cache reuse (#704).
- **Review finding path grounding:** Validated reported finding paths against repository HEAD and the PR diff before synthesis, dropping provably ungrounded findings and marking reviews incomplete when blocking or all findings are dropped (#713).
- **Check settlement lease continuity:** Switched live check settlement leases to a deterministic per-attempt holder (`consumer:attempt:<reviewAttemptId>`) with epoch-bumped same-attempt resumption and atomic own-lease release on owed checks so isolate recycles no longer stall checks until deadline (#712).

<!-- CN -->
- **根路径 SPA 路由与 CSP：** 将 `/` 纳入 Worker 路由，补齐按请求生成的 nonce CSP、安全响应头、已登录重定向及维护期拦截，并保持 `_headers` 静态资源规则互不重叠（#698）。
- **代理别名兼容性：** 向 runner 模型合成传递非敏感的别名 `compat` 元数据，并在代理请求上注入 `x-opencode-session`，消除冗余 thinking 能力探测 400 并提升 prompt cache 命中率（#704）。
- **评审发现路径核验：** 在汇总前校验评审发现引用的文件路径是否存在于仓库 HEAD 或 PR diff，丢弃可证实无依据的发现；若阻断性发现或全部发现被丢弃则标记评审为 incomplete（#713）。
- **Check 结算租约连续性：** 将在线 Check 结算租约切换为确定性的按 attempt 持有者（`consumer:attempt:<reviewAttemptId>`），支持同 attempt 恢复接管（递增 `lease_epoch`）并在欠结 Check 路径上原子释放自有租约，消除 isolate 回收导致的 Check 僵死等待（#712）。
