---
category: Fixed
---

- **Line comments on large pull requests**: retain the bounded diff prefix captured on diff overflow as line-anchor evidence alongside the preferred full diff. Only findings proven by right-side hunks in that evidence enter `lineIntents`: mixed overflow batches send only valid inline comments, while an unavailable diff or all-invalid input makes no line-comment API call and still publishes the overall review. Residual 422 or network failures after a validated batch still fall back to overall-only delivery; valid findings beyond the retained prefix may be omitted in that round.

<!-- CN -->
- **大型 PR 的行内评论**：保留 diff 读取溢出时已捕获的 bounded prefix 作为行号锚点证据（完整 diff 仍优先）。只有被该证据中右侧 hunk 证实的发现才会进入 `lineIntents`：混合溢出的输入只发送有效的行内评论，而 diff 证据不可用或输入全部无效时不会调用行内评论 API，整体评审评论仍会正常发布。已通过校验的批次若仍遇到 422 或网络失败，仍回退为仅发布整体评论；位于已保留 prefix 之后的有效发现可能在本轮被省略。
