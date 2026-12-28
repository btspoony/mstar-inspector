---
category: Added
---

- **PR latest review score:** pull request ledger rows now expose `latest_review.score`, the integer `tally.scorePct` (0–100) from the newest review envelope, or `null` when absent, malformed, or outside that range.
- **Insights hotspot repo dimension:** `quality_metrics.hotspot_files` rows now include `repo` (`owner/repo`) and group by `(repo, file_path)`, so the same file path in different repositories is reported separately with tie-break `total DESC, repo ASC, file_path ASC`.
- **Insights bot metadata:** `quality_metrics.by_bot` rows now include `bot_name`, `bot_workspace_name`, and `bot_scope`, populated only when the bot and its owning workspace are live and the bot is owned by the current workspace or shared platform-wide.

<!-- CN -->
- **PR 最新评审分数：** PR 台账行现在提供 `latest_review.score`，即最新评审 envelope 中的整数 `tally.scorePct`（0–100）；缺失、格式异常或超出范围时为 `null`。
- **Insights 热点文件仓库维度：** `quality_metrics.hotspot_files` 行新增 `repo`（`owner/repo`）并按 `(repo, file_path)` 分组，不同仓库中的同名文件分别统计，并列时按 `total DESC, repo ASC, file_path ASC` 排序。
- **Insights 机器人元数据：** `quality_metrics.by_bot` 行新增 `bot_name`、`bot_workspace_name` 与 `bot_scope`，仅在机器人及其所属工作区均未删除，且机器人为当前工作区拥有或已共享时返回，否则为 `null`。
