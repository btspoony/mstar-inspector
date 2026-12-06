---
category: Added
---

- **Insights now charts token usage and estimated cost over time, for one repository or the whole workspace.** The token-usage card on the 洞察 tab gains a stacked token chart (input / cache read / cache write / output), a stacked estimated-cost chart with USD decimal formatting, and a summary line with window totals, attempt count, and per-attempt averages, alongside the existing per-provider/model table. Attempt counts and averages are labelled as attempts with recorded usage, since failed or interrupted attempts may leave no usage row. Each chart ships a collapsible "View chart data" table exposing every bucket's values without the svg. The workspace scope reads the new workspace token-usage face and honors the repo filter; the estimate is labelled as catalogue pricing, not an invoice.

<!-- CN -->
- **洞察页新增按时间分桶的 Token 用量与预估费用图表，覆盖单个仓库与整个工作区两种范围。** 洞察标签页的 Token 用量卡片新增堆叠 Token 图（输入 / 缓存读取 / 缓存写入 / 输出）、按 USD 小数格式化的堆叠预估费用图，以及包含窗口合计、尝试次数与平均每次尝试的汇总行，并保留原有的按供应商/模型表格。尝试次数与平均值均标注为"有用量记录的尝试"，因为失败或中断的尝试可能没有用量记录。每张图表附带可折叠的"查看图表数据"表格，无需图形即可读取每个分桶的数值。工作区范围读取新的工作区级 Token 用量接口并支持仓库筛选；预估费用已明确标注为目录定价估算，并非账单。
