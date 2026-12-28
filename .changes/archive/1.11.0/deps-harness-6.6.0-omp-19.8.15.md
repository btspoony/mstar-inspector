---
category: Changed
---

- **harness 6.6.0 + omp SDK 19.8.15**: the root and `packages/runner` `@mstar-harness/engine` pins move from 6.4.0 to 6.6.0 (`^6.6.0` at the root), `sandbox-image/cli-global` moves `@mstar-harness/cli` from 6.4.0 to 6.6.0, and `HARNESS_VERSION` plus `harnessRef` move to 6.6.0 and the dereferenced tag commit `eef9ec4332c630a25315c610cffa3d07d08bb002`. The Dockerfile clone ref and its anchor comment follow the same tag. The root and `packages/runner` `@oh-my-pi/pi-coding-agent` pins move from 19.8.14 to 19.8.15, and the lockfiles re-resolve the `@oh-my-pi/*` family to 19.8.15. The vendored provider-catalog snapshots are re-extracted from the installed `@oh-my-pi/pi-catalog` 19.8.15. The `# image-inputs:` fingerprint is refreshed to `b7631eee10d9a7c8a983ea22d2c868cc`.

<!-- CN -->
- **harness 升至 6.6.0，omp SDK 升至 19.8.15**：根目录与 `packages/runner` 的 `@mstar-harness/engine` pin 从 6.4.0 升到 6.6.0（根目录为 `^6.6.0`），`sandbox-image/cli-global` 的 `@mstar-harness/cli` 从 6.4.0 升到 6.6.0，`HARNESS_VERSION` 与 `harnessRef` 改为 6.6.0 及该 tag 解引用后的提交 `eef9ec4332c630a25315c610cffa3d07d08bb002`。Dockerfile 的 clone ref 与锚点注释同步到同一 tag。根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.8.14 升到 19.8.15，lockfile 将 `@oh-my-pi/*` 重新解析到 19.8.15。vendored provider-catalog 快照按已安装的 `@oh-my-pi/pi-catalog` 19.8.15 重新提取。`# image-inputs:` 指纹刷新为 `b7631eee10d9a7c8a983ea22d2c868cc`。
