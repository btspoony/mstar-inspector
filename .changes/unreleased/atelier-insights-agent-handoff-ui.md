---
category: Added
---

- **Quality Insights on the App insights tab:** the Insights tab now renders the summary's review quality metrics — addressed rate, dismissal / noise rate, recheck truthfulness with top unverifiable reasons, cost per addressed finding, top recurring categories, hotspot files and per-bot efficiency — on the same surface as the existing records view, with explicit empty states for each table and Credits formatting throughout. Quality data that is missing or fails its parse is omitted instead of showing fabricated figures.
- **Copy Fix Prompt on pull request detail:** when a pull request has actionable findings (anything above `nit`), the PR detail page offers a "Copy Fix Prompt" action that copies a deterministic prompt for AI coding agents, ordered `must-fix` -> `should-fix` -> `may-fix` with file/line location, title, body excerpt and verification instructions, and announces copied / failed feedback inline.
- **Bot multiplier write range `0.01–10`:** the shared Bot pricing form now bounds the multiplier input to `0.01–10`, shows a visible "Allowed range: 0.01–10." hint beside the field, and rejects values outside that range with an updated validation message.

<!-- CN -->
- **App 洞察页签中的质量洞察：** 洞察页签现在在原有记录视图同一平面上展示摘要中的评审质量指标——已解决率、驳回/噪声率、复核真实性及主要不可验证原因、每个已解决发现项的成本、高频问题分类、热点文件以及按 Bot 统计的效率，各表格均提供明确的空状态，金额统一以 Credits 格式呈现。缺失或解析失败的质量数据会被省略，不会显示虚构数字。
- **Pull request 详情页的“Copy Fix Prompt”：** 当 pull request 存在可执行发现项（`nit` 以上级别）时，PR 详情页提供“Copy Fix Prompt”操作，可复制一段确定、面向 AI 编程代理的提示词，按 `must-fix` -> `should-fix` -> `may-fix` 排序，包含文件/行号位置、标题、正文摘要与验证说明，并在页面内提示复制成功或失败。
- **Bot 乘数写入范围 `0.01–10`：** 共享 Bot 定价表单现在将乘数输入限制在 `0.01–10`，在输入框旁显示“Allowed range: 0.01–10.”范围提示，并在超出范围时给出更新后的校验提示。
