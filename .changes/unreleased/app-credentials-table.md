---
category: Fixed
---

- **OAuth client secret is creator-only.** The client-secret configuration renders only in the GitHub App section of an App you created. Installed, blocked-manager and member faces never show it, whatever the payload states.
- **Stored credentials are one table.** Private key, webhook secret and OAuth client secret are listed together with their state; only the client secret has an input, whose button reads Save or Rotate.

<!-- CN -->
- **OAuth client secret 仅限 App 创建者。** 该配置只出现在你创建的 App 的 GitHub App 配置区；已安装、blocked-manager 与成员视图都不显示，无论 payload 内容如何。
- **已保存凭据统一展示。** 私钥、webhook secret 与 client secret 以一张表并列展示状态；只有 client secret 带输入框，按钮按状态显示「保存」或「轮换」。
