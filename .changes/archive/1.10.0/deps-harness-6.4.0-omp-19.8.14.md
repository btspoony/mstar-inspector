---
category: Changed
---

- **harness 6.4.0 + omp SDK 19.8.14**: the root and `packages/runner` `@mstar-harness/engine` pins move from 6.1.2 to 6.4.0 (`^6.4.0` at the root), `sandbox-image/cli-global` moves `@mstar-harness/cli` from 6.1.2 to 6.4.0, and `HARNESS_VERSION` plus `harnessRef` move to 6.4.0 and the dereferenced tag commit `fb6a2050684cf4290663ac0d8ff48644e50385e7`. The Dockerfile clone ref and its anchor comment follow the same tag. The root and `packages/runner` `@oh-my-pi/pi-coding-agent` pins move from 19.8.10 to 19.8.14, and the lockfiles re-resolve the `@oh-my-pi/*` family to 19.8.14. The vendored provider-catalog snapshots, including `provider-model-limits.generated.ts`, are re-extracted from the installed `@oh-my-pi/pi-catalog` 19.8.14. The `# image-inputs:` fingerprint is refreshed to `aaf2520be47a27811e98c3d804e991c4`.

<!-- CN -->
- **harness 升至 6.4.0，omp SDK 升至 19.8.14**：根目录与 `packages/runner` 的 `@mstar-harness/engine` pin 从 6.1.2 升到 6.4.0（根目录为 `^6.4.0`），`sandbox-image/cli-global` 的 `@mstar-harness/cli` 从 6.1.2 升到 6.4.0，`HARNESS_VERSION` 与 `harnessRef` 改为 6.4.0 及该 tag 解引用后的提交 `fb6a2050684cf4290663ac0d8ff48644e50385e7`。Dockerfile 的 clone ref 与锚点注释同步到同一 tag。根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.8.10 升到 19.8.14，lockfile 将 `@oh-my-pi/*` 重新解析到 19.8.14。vendored provider-catalog 快照（含 `provider-model-limits.generated.ts`）按已安装的 `@oh-my-pi/pi-catalog` 19.8.14 重新提取。`# image-inputs:` 指纹刷新为 `aaf2520be47a27811e98c3d804e991c4`。
