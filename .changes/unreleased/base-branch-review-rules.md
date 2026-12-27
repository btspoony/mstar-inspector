---
category: Added
---

- **Protected base-branch in-repo review instructions:** each review loads `.mstar-inspector.md` or `.github/mstar-inspector.md` strictly from the PR base commit SHA (never the PR head branch or worktree), with allowlisted paths, bounded size and surrogate-safe truncation, secret redaction, a fenced `<repo_base_review_rules>` prompt block subordinate to workspace rules and the JSON schema/secret redaction/evidence grounding, and fail-open behavior when the file is absent or unreadable.

<!-- CN -->
- **受保护基分支仓库内审查指令：** 每次审查仅从 PR 基提交 SHA（绝不从 PR head 分支或工作树）读取 `.mstar-inspector.md` 或 `.github/mstar-inspector.md`，限制为白名单路径、有界大小与不拆分代理对的截断、密钥脱敏，并以 `<repo_base_review_rules>` 围栏块注入提示词（从属于工作区规则与 JSON 输出结构、密钥脱敏和证据依据），文件缺失或不可读时 fail-open。
