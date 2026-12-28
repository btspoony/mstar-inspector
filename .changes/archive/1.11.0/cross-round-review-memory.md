---
category: Added
---

- **Cross-round review memory:** each new review round now receives a bounded, untrusted-DATA-fenced summary of this pull request's prior `open` / `dismissed` findings and negative developer feedback (`false_positive`, `intentional`, `noisy_style`) in both the seat and deep prompts, so the same issue is not re-reported under a new wording and dismissed items stop recurring. The wire contract caps entries at 30 items, 6000 characters, and 200-character titles and feedback notes, excludes raw finding bodies, strips controls, neutralizes fence breakouts, and keeps the block subordinate to the JSON schema, secret redaction, and evidence grounding.
- **Tenant-isolated prior-findings read:** the store query matches the exact workspace, live target, live workspace, pull request, and case-insensitive owner/repo scope, includes negative-feedback rows even when addressed, orders negative feedback above dismissed above open with newest first, and fails open with a warning on read errors. Free text is redacted with secret-shape and exact-secret redaction before serialization.
- **Compatible snapshot and artifact pass-through:** an empty or absent prior-findings list omits the field entirely so first-round snapshots stay byte-identical and legacy snapshots decode unchanged; the runner strictly validates the field in input JSON and stored snapshots. No database migration, no Pro gate, and no new configuration surface — prior-finding memory is available to every plan tier.

<!-- CN -->
- **跨轮次审查记忆：** 每轮新的审查现在会在席位与深度提示词中同时注入一段有界、按不可信数据围栏包裹的摘要，覆盖本 pull request 先前的 `open` / `dismissed` 发现项以及负向开发者反馈（`false_positive`、`intentional`、`noisy_style`），避免同一问题换种说法被重复报告，并让已驳回项不再复现。线协议上限为 30 条、6000 字符，标题与反馈备注各 200 字符，不包含原始发现项正文，会剥离控制字符并中和围栏突破，同时声明该区块从属于 JSON 输出 schema、密钥脱敏与证据依据。
- **租户隔离的先前发现项读取：** 存储查询严格匹配工作区、存活目标、存活工作区、pull request，以及大小写不敏感的 owner/repo 范围，即使状态为已解决也包含带负向反馈的记录，排序为负向反馈优先于已驳回、已驳回优先于未解决，同级按最新优先；读取失败时记录警告并失败开放。自由文本在序列化前会先经密钥形态与精确密钥脱敏。
- **兼容的快照与产物透传：** 先前发现项列表为空或缺失时完全省略该字段，首轮快照保持字节一致、旧快照仍可正常解码；runner 会在输入 JSON 与已存快照中严格校验该字段。无需数据库迁移、不设 Pro 套餐门槛、不新增配置项——跨轮次审查记忆对所有套餐开放。
