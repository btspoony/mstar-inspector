---
category: Changed
---

- **harness engine, CLI and image ref move to 5.0.1**: the root and `packages/runner` manifests move `@mstar-harness/engine` from `^5.0.0`/`5.0.0` to `^5.0.1`/`5.0.1`, and both lockfiles re-resolve. The image pin moves with them — `HARNESS_VERSION`/`harnessRef` (tag v5.0.1, deref `2d6dbe36f65db88dc2a887feb224c151a384703b`), the global-install `@mstar-harness/cli` 5.0.1 and its lock, and the Dockerfile clone ref. The omp SDK stays on 19.4.0. The `# image-inputs:` fingerprint is refreshed in the same commit because `packages/runner/package.json` and its lockfile are image inputs.

<!-- CN -->
- **harness engine、CLI 与镜像 ref 升至 5.0.1**：根目录与 `packages/runner` 的 `@mstar-harness/engine` pin 从 `^5.0.0`/`5.0.0` 升到 `^5.0.1`/`5.0.1`，两个 lock 重新解析。镜像 pin 一并移动——`HARNESS_VERSION`/`harnessRef`（tag v5.0.1，deref `2d6dbe36f65db88dc2a887feb224c151a384703b`）、全局安装的 `@mstar-harness/cli` 5.0.1 及其 lock、以及 Dockerfile 克隆 ref。omp SDK 仍停留在 19.4.0。同一提交中刷新了 `# image-inputs:` 指纹，因为 `packages/runner/package.json` 及其 lock 是镜像输入。
