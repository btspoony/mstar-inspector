---
category: Changed
---

- **omp SDK 19.8.0**: the root and `packages/runner` `@oh-my-pi/pi-coding-agent` pins move from 19.7.1 to 19.8.0, and the affected lockfiles re-resolve so the `@oh-my-pi/*` family stays on a single 19.8.0 copy. Harness remains at 5.6.0. The vendored provider-catalog snapshots are re-extracted from the installed `@oh-my-pi/pi-catalog` 19.8.0 using the existing models.dev 2026-12-17 input; the recorded source version, extraction date, and some model vocabulary move. The `# image-inputs:` fingerprint is refreshed to `f4b5c24271802695502049b3d6d5bcce` because the runner manifest and lockfile are image inputs.

<!-- CN -->
- **omp SDK 升至 19.8.0**：根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.7.1 升到 19.8.0，相关 lock 重新解析，整组 `@oh-my-pi/*` 保持单一的 19.8.0 副本。Harness 仍为 5.6.0。从已安装的 `@oh-my-pi/pi-catalog` 19.8.0 按既有 models.dev 2026-12-17 输入重新提取了 vendored provider-catalog 快照；源版本、提取日期和部分模型词汇有更新。因 runner 清单与 lock 是镜像输入，`# image-inputs:` 指纹刷新为 `f4b5c24271802695502049b3d6d5bcce`。
