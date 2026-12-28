---
category: Added
---

- **Finding fix suggestions:** pull request findings responses now include `fix` (`string | null`), projecting the optional model-authored fix suggestion stored with each finding; absent, blank, non-text, or malformed values return `null`, and the recheck pipeline never receives the field.

<!-- CN -->
- **发现项修复建议：** pull request 发现项响应现在包含 `fix`（`string | null`），投影随每个发现项保存的可选模型修复建议；缺失、空白、非文本或格式非法的值返回 `null`，复查流水线不会收到该字段。
