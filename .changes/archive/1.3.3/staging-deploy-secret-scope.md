---
category: Fixed
---

- **Staging deploy credentials are scoped to the steps that consume them.** Secrets are no longer exposed through a job-wide environment, every third-party action is pinned to a full commit SHA, and the optional alert webhook is bound or explicitly deleted inside its own step.

<!-- CN -->
- **staging 部署凭据现在只限定在消费它们的步骤内。** 密钥不再通过作业级环境暴露，所有第三方 action 都固定到完整 commit SHA；可选的告警 webhook 会在其自身步骤内绑定，或在未配置时显式删除。
