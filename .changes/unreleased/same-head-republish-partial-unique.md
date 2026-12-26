---
category: Fixed
---

- **Same-head republish after a terminal publication failure:** a PR head whose publication journal row reached terminal `failed` (free or expired lease, owner attempt with no open settlement handoff) is atomically moved to `superseded` and a fresh `prepared` publication generation stages for the same head; existing `superseded` history no longer blocks staging. Non-terminal rows keep immutable-payload fencing, and a `failed` row with a live lease or open settlement handoff stays protected (returned unchanged, enforced at the DB layer by the partial unique index `idx_publication_active_key`). Active-row selection prefers non-terminal rows and breaks `created_ms` ties deterministically by `id DESC`.

<!-- CN -->
- **终态发布失败后支持同 head 重新发布：** 当 PR head 的发布日志行处于终态 `failed`（租约空闲或已过期，且所属 attempt 没有未结的 settlement handoff）时，该行会被原子地转为 `superseded`，并为同一 head 暂存一条新的 `prepared` 发布代次；已有的 `superseded` 历史也不再阻塞暂存。非终态行仍保留不可变 payload 栅栏；持有有效租约或存在未结 settlement handoff 的 `failed` 行继续受保护（原样返回，并由部分唯一索引 `idx_publication_active_key` 在数据库层保证互斥）。活跃行选择优先非终态行，并按 `id DESC` 对 `created_ms` 平局进行确定性决胜。
