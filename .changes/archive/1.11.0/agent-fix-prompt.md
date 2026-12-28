---
category: Added
---

- **Agent fix prompt in PR review comments:** actionable findings now render a deterministic, secret-redacted, fence-safe, size-bounded collapsible "Fix prompt for AI coding agents" section inside the overall review comment, ordered `must-fix` -> `should-fix` -> `may-fix` (stable within each class, `nit` excluded by default, omitted when no actionable findings) with file/line location, title, body excerpt and verification instructions; dynamic backtick fences prevent fence breakout, and a strict remaining-character budget keeps comments under GitHub's 65,536-character limit without disturbing Inspector markers.

<!-- CN -->
- **PR 评审评论中的 Agent 修复提示词：** 可执行的 finding 现在会在整体评审评论中渲染一个确定、已脱敏、围栏安全且受长度预算约束的可折叠“Fix prompt for AI coding agents”区块，按 `must-fix` -> `should-fix` -> `may-fix` 排序（同类内保持稳定顺序，默认排除 `nit`，无可执行 finding 时省略），包含文件/行号位置、标题、正文摘要与验证说明；动态反引号围栏可防止围栏逃逸，严格的剩余字符预算确保评论不超过 GitHub 65,536 字符上限，同时不破坏 Inspector 机器标记。
