---
category: Fixed
---

- **Stale failed publication journals now settle:** when a new review attempt stages against a historical failed publication journal for the same head, the old journal is moved to `superseded` with its audit intact and the attempt settles as a terminal failure instead of staying recovery-held forever. Non-terminal journals keep their immutable payload and still never send a second publication.
- **Failed attempts tear down paid launches:** terminal failures after a paid launch now record `sandbox_teardown`, revoke the launch, clear the sealed gate credentials, settle the attempt handoff with a failure row, and emit the failure signal (deliberate halt codes stay suppressed).
- **Deadline-boundary Check settlement no longer throws:** a settlement begin at the frozen deadline reclaims its own expired Check attempt without minting a duplicate generation, and past-deadline claim probes refuse deterministically.

<!-- CN -->
- **陈旧的失败发布日志现在可以正常结算：** 新评审尝试为同一 head 暂存发布日志时，若撞到历史 `failed` 发布日志，旧日志会以保留审计信息的方式迁移为 `superseded`，该尝试按终态失败结算，不再永久停留在 recovery-held。非终态日志仍保持不可变 payload，且绝不会发送第二条发布。
- **失败尝试会清理已付费启动：** 付费启动后的终态失败现在会记录 `sandbox_teardown`、撤销 launch、清除封存的 gate 凭据、以 failure 行结算尝试 handoff，并发出失败信号（刻意停机码仍被抑制）。
- **deadline 边界的 Check 结算不再抛错：** 在冻结 deadline 处的结算 begin 会回收自身已过期的 Check 尝试且不产生重复 generation，越过 deadline 的 claim 探测则以确定性方式拒绝。
