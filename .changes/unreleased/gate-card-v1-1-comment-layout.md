---
category: Changed
---

- **Gate Card V1.1 comment layout:** GitHub review comments now render the top metadata line as ``Round N · `<sha7>` · since `<base7>` · Gate <floor>[ passed]`` (no confidence suffix), drop the visible bottom `Review N · commit` trailer, render the Linked-issue AC GitHub Alert (`> [!WARNING]` on failing/partial rounds, `> [!TIP]` when clean) with its collapsed AC checklist / `Verified checks` fold directly below the Score breakdown, promote the collapsed `📋 Fix prompt for AI coding agents (N items)` fold and the single-line action bar under `**What this PR does**`, render findings as `Why` + `Fix` only, remove `## 🛠️ Plan to fix`, and merge prior findings and rejected leads into one collapsed `Revalidated findings & rejected leads` fold without internal jargon. Report text neutralization now preserves legitimate single-level `- ` bullets while neutralizing embedded headings, fences, tables, quotes, ordered lists and nested bullets.
- **Report seat prompt and sandbox image inputs:** the runner report prompt asks for a 1–2 sentence `overview` and `planToFix: "none"`; the sandbox image `# image-inputs:` fingerprint is refreshed to `8d2b8324404fbc6eec9202e7dac58e74`.

<!-- CN -->
- **Gate Card V1.1 评论布局：** GitHub 评审评论的顶部元数据行改为 ``Round N · `<sha7>` · since `<base7>` · Gate <floor>[ passed]``（不再带 confidence 后缀），移除正文底部可见的 `Review N · commit` 尾行，在 Score breakdown 下方渲染 Linked-issue AC 的 GitHub Alert（未通过/部分通过为 `> [!WARNING]`，全部通过为 `> [!TIP]`）及其折叠的 AC 清单 / `Verified checks`，将折叠的 `📋 Fix prompt for AI coding agents (N items)` 与单行操作栏提升到 `**What this PR does**` 下方，finding 仅渲染 `Why` + `Fix`，移除 `## 🛠️ Plan to fix`，并把历史 finding 与被否决线索合并为单个折叠的 `Revalidated findings & rejected leads` 区块且不暴露内部术语。报告文本的中和规则现在保留合法的单层 `- ` 列表项，同时继续中和内嵌的标题、代码围栏、表格、引用、有序列表与嵌套列表。
- **报告 seat 提示词与沙箱镜像输入：** runner 的报告提示词改为要求 1–2 句 `overview` 与 `planToFix: "none"`；沙箱镜像的 `# image-inputs:` 指纹刷新为 `8d2b8324404fbc6eec9202e7dac58e74`。
