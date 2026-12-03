---
category: Fixed
---

- **An unobservable paid outcome now remains pending instead of being misreported as a terminal failure.** An unclassified failure after launch records the observation and stops without writing a failure row, concluding the Check or releasing capacity; the same failure before the paid step remains terminal-known and releases the pull request's capacity.
- **A settlement that can never finish now stops with a named dead letter instead of blocking recovery.** A settlement missing only a locally abandoned Check or an unowned claim stamp is recorded as `check-local-abandoned` or `claim-stamp-unowned`, leaves the recovery selectors, and no longer consumes a bounded recovery batch. The duration report excludes locally abandoned Checks and counts dead-lettered settlements as unsettled.

<!-- CN -->
- **无法观测的付费结果现在会保持待定，而不再被误报为终态失败。** 启动后的未分类异常会记录观测并停止，不写失败行、不落 Check 结论、不释放容量；同样的异常若发生在付费步骤之前，仍按 terminal-known 处理并释放拉取请求容量。
- **永远无法完成的结算现在会以具名死信终止，而不再阻塞恢复。** 仅缺少已本地放弃的 Check 或无主 claim 标记的结算会记为 `check-local-abandoned` 或 `claim-stamp-unowned`，退出恢复选择器，且不再占用有界恢复批次。耗时报表会排除本地放弃的 Check，并把死信结算计入 unsettled。
