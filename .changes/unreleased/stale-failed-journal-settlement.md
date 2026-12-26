---
category: Fixed
---

- **Stale failed publication journals now settle:** when a new review attempt stages against a historical failed publication journal for the same head, the old journal is moved to `superseded` (only once the previous attempt's settlement handoff is settled) with its audit intact and the attempt settles as a terminal failure instead of staying recovery-held forever. While the old handoff is still open the old journal stays `failed`, and the attempt still settles terminally. Non-terminal journals keep their immutable payload and still never send a second publication.
- **Failed attempts tear down paid launches:** terminal failures after a paid launch now record `sandbox_teardown`; once the container stop is proven and no consumer still needs the sealed set (settled handoff, no owed Check, no pending refusal or recheck duty), the launch is revoked and the sealed gate credentials are cleared. The attempt handoff settles with a failure row and the failure signal is emitted (deliberate halt codes stay suppressed).
- **Deadline-boundary Check settlement no longer throws:** a settlement begin at the frozen deadline reclaims its own expired Check attempt without minting a duplicate generation, and past-deadline claim probes refuse deterministically.
- **Same-head republishing stays blocked after a failed journal:** a new commit/head is required before this head can be reviewed again; a fresh attempt on the same head settles as a terminal failure instead of publishing.

<!-- CN -->
- **陈旧的失败发布日志现在可以正常结算：** 新评审尝试为同一 head 暂存发布日志时，若撞到历史 `failed` 发布日志，且旧尝试的结算 handoff 已结算，旧日志会以保留审计信息的方式迁移为 `superseded`，该尝试按终态失败结算，不再永久停留在 recovery-held；若旧 handoff 仍未结算，旧日志保持 `failed`，该尝试同样按终态失败结算。非终态日志仍保持不可变 payload，且绝不会发送第二条发布。
- **失败尝试会清理已付费启动：** 付费启动后的终态失败现在会记录 `sandbox_teardown`；只有在容器停止被证明、且没有消费者仍需读取封存凭据（handoff 已结算、无欠付 Check、无待处理拒绝或复查义务）时，才会撤销 launch 并清除封存的 gate 凭据。尝试 handoff 以 failure 行结算，并发出失败信号（刻意停机码仍被抑制）。
- **deadline 边界的 Check 结算不再抛错：** 在冻结 deadline 处的结算 begin 会回收自身已过期的 Check 尝试且不产生重复 generation，越过 deadline 的 claim 探测则以确定性方式拒绝。
- **失败日志之后同一 head 的重新发布仍被阻止：** 在该 head 上产生新 commit 之前无法重新评审；同一 head 的新尝试会按终态失败结算，而不会发布。
