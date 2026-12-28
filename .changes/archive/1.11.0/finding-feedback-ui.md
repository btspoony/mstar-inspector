---
category: Added
---

- **Finding feedback HTTP API:** workspace- and target-scoped routes to read pull request feedback, record or clear a per-finding signal (`helpful`, `false_positive`, `intentional`, `noisy_style`), list promotion candidates, and promote feedback into a workspace or target custom rule or path ignore; responses are `Cache-Control: private, no-store`, writes require a manager member, and there is no tier gate. Findings responses now include `review_finding_id`.
- **Finding feedback in Atelier Stream:** pull request detail adds 1-click signal controls per finding (click the active signal to clear it, non-managers see a read-only badge) and an inline **Promote to rule** panel for dismissal signals with an editable custom-rule or path-ignore draft, workspace/target scope selection, promoted status, and success/failure notices.
- **Precision KPI and Top False-Positive Categories in Quality Insights:** when feedback summary data is present, Quality Insights adds a **Precision** KPI with signal context counts (`—` when there is no denominator) and a **Top False-Positive Categories** table with an explicit empty state; payloads without feedback summary render unchanged. Chinese KPI labels are aligned to `已解决率` / `驳回率`. Finding feedback and promotion are core quality features open to all tiers.

<!-- CN -->
- **发现项反馈 HTTP API：** 新增按工作区与目标作用域读取 pull request 反馈、记录或清除单个发现项信号（`helpful`、`false_positive`、`intentional`、`noisy_style`）、列出提升候选，以及将反馈提升为工作区或目标级自定义规则或路径忽略的接口；所有响应均为 `Cache-Control: private, no-store`，写入需要管理员成员，且不设套餐门槛。发现项列表响应现在包含 `review_finding_id`。
- **Atelier Stream 中的发现项反馈：** pull request 详情页为每个发现项提供一键信号控件（再次点击当前信号即可清除，非管理员仅见只读标识），并针对驳回类信号提供内联的“提升为规则”面板，支持编辑自定义规则或路径忽略草稿、选择工作区/目标作用范围，并展示已提升状态及成功/失败提示。
- **质量洞察中的准确率指标与主要误报类别：** 当存在反馈摘要数据时，质量洞察新增“准确率”指标（附各信号计数上下文，无分母时显示 `—`）与“主要误报类别”表格（提供明确的空状态）；不含反馈摘要的旧数据渲染保持不变。中文质量洞察 KPI 标签统一为 `已解决率` / `驳回率`。发现项反馈与规则提升为核心质量能力，对所有套餐开放。
