---
category: Changed
---

- **Bun 1.4.5 across CI and the executor image**: every GitHub Actions job moves `bun-version` from `1.4.0` to `1.4.5`, and the sandbox image copies `docker.io/oven/bun:1.4.5-debian` with its digest re-resolved and the in-build `bun --version` assertion moved to match. CI now exercises the runtime the deployed runner actually executes instead of only the previous one.

<!-- CN -->
- **CI 与 executor 镜像统一到 Bun 1.4.5**：所有 GitHub Actions job 的 `bun-version` 从 `1.4.0` 升到 `1.4.5`，沙箱镜像改为复制 `docker.io/oven/bun:1.4.5-debian`（digest 已重新解析），镜像内 `bun --version` 构建断言同步更新。CI 现在验证的是部署 runner 实际执行的运行时，而不再只是旧版本。
