---
category: Changed
---

- **harness 6.1.2 + omp SDK 19.8.10**: the root and `packages/runner` `@mstar-harness/engine` pins move from 6.1.1 to 6.1.2 (`^6.1.2` at the root), `sandbox-image/cli-global` moves `@mstar-harness/cli` from 6.1.1 to 6.1.2, and `HARNESS_VERSION` plus `harnessRef` move to 6.1.2 and the dereferenced tag commit `aeca6b6b257826f0107bce7c030dc043d0962546`. The Dockerfile clone ref and its anchor comment follow the same tag. The root and `packages/runner` `@oh-my-pi/pi-coding-agent` pins move from 19.8.9 to 19.8.10, and the lockfiles re-resolve the `@oh-my-pi/*` family to 19.8.10. The vendored provider-catalog snapshots are re-extracted from the installed `@oh-my-pi/pi-catalog` 19.8.10. The `# image-inputs:` fingerprint is refreshed to `2ca4474ed7f568f7e83a5f6babe9a14a`.

<!-- CN -->
- **harness 升至 6.1.2，omp SDK 升至 19.8.10**：根目录与 `packages/runner` 的 `@mstar-harness/engine` pin 从 6.1.1 升到 6.1.2（根目录为 `^6.1.2`），`sandbox-image/cli-global` 的 `@mstar-harness/cli` 从 6.1.1 升到 6.1.2，`HARNESS_VERSION` 与 `harnessRef` 改为 6.1.2 及该 tag 解引用后的提交 `aeca6b6b257826f0107bce7c030dc043d0962546`。Dockerfile 的 clone ref 与锚点注释同步到同一 tag。根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.8.9 升到 19.8.10，lockfile 将 `@oh-my-pi/*` 重新解析到 19.8.10。vendored provider-catalog 快照按已安装的 `@oh-my-pi/pi-catalog` 19.8.10 重新提取。`# image-inputs:` 指纹刷新为 `2ca4474ed7f568f7e83a5f6babe9a14a`。
