---
category: Fixed
---

- **Billing catalog availability**: Plan & Usage now waits for the billing read to confirm gateway configuration before requesting the catalog, preventing an expected `503` on unconfigured deployments while preserving fail-closed catalog and subscription commands.

<!-- CN -->
- **计费目录可用性**：Plan & Usage 现在等待计费读取确认网关配置后再请求目录，避免未配置部署出现预期的 `503`，同时保持目录与订阅命令的 fail-closed 行为。
