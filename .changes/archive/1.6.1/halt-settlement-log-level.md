---
category: Fixed
---

- Fixed normal review supersessions being emitted as error-level logs, which made Cloudflare's error-log collector open an Ops Alert for every preemption; halt-code settlements now log at warn level while real failures stay error-level.
- Fixed the monitoring console labeling `review.superseded.preempted` and `review.runner.unresponsive` signals as "unknown review failure"; both now map to their own causes, display titles and operator sentences.

<!-- CN -->
- 修复正常评审被新提交取代（preemption）被按 error 级日志输出、导致 Cloudflare error-log 采集器对每次取代都生成 Ops Alert 的问题；halt 码结算现在记录为 warn 级，真实失败仍为 error 级。
- 修复监控控制台把 `review.superseded.preempted` 与 `review.runner.unresponsive` 信号标为 "unknown review failure" 的问题；两者现在映射到各自的 cause、展示标题与面向运维的说明。
