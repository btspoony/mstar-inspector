---
category: Added
---

- **Cloudflare-native review log access.** Worker diagnostics are emitted as structured objects, each validated attempt event is mirrored to Workers Logs as compact redacted metadata, and structured runner stderr carries `attempt_id` through the existing sanitized forwarding path. The operator runbook covers Workflows, D1 Console, Queues, Containers, Issues and Monitors. D1 remains the canonical 30-day-eligibility ledger; Workers and Containers logs remain a supplemental seven-day projection.

<!-- CN -->
- **Cloudflare 原生审查日志访问。** Worker 诊断改为输出结构化对象，每个通过校验的尝试事件都会以精简且已脱敏的元数据镜像到 Workers Logs，结构化 runner stderr 通过现有脱敏转发路径携带 `attempt_id`。运维 runbook 覆盖 Workflows、D1 Console、Queues、Containers、Issues 和 Monitors。D1 仍是规范性的 30 天可清理事件账本；Workers 与 Containers 日志仍是补充性的 7 天投影。
