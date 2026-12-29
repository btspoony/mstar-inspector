---
category: Changed
---

- **Default review gate floor raised to 80:** The platform default Check Run minimum score (`DEFAULT_CHECK_MIN_SCORE`) is now `80` instead of `60`, matching the target column default and the dashboard score gate. Workspaces and targets that store an explicit `check_min_score` keep their configured floor.

<!-- CN -->
- **默认评审门禁下限提升至 80：** 平台默认的 Check Run 最低分（`DEFAULT_CHECK_MIN_SCORE`）从 `60` 调整为 `80`，与目标列默认值和控制台评分门禁保持一致。显式保存了 `check_min_score` 的工作区或目标继续沿用各自配置的下限。
