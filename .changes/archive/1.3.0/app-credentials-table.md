---
category: Fixed
---

- **OAuth client secret is creator-only.** The client-secret block renders only in the GitHub App section of an App the workspace owns; installed, blocked-manager and member faces never show it, whatever the payload states. Only the App creator gets the save/rotate input.
- **Stored credentials are one table.** Private key, webhook secret and OAuth client secret are listed together with their state.

<!-- CN -->
- **OAuth client secret 仅限 App 创建者。** 凭据区只出现在工作区拥有的 App 的 GitHub App 配置区；已安装、blocked-manager 与成员视图都不显示，无论 payload 内容如何。只有 App 创建者能拿到保存/轮换输入框。
- **已保存凭据统一展示。** 私钥、webhook secret 与 client secret 以一张表并列展示状态。
