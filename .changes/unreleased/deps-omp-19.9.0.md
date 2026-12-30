---
category: Changed
---

- **omp SDK 19.9.0**: the root and `packages/runner` `@oh-my-pi/pi-coding-agent` pins move from 19.8.15 to 19.9.0, and the lockfiles re-resolve the `@oh-my-pi/*` family to 19.9.0. The vendored provider-catalog snapshots are re-extracted from the installed `@oh-my-pi/pi-catalog` 19.9.0, including the generated model-limits table. The `# image-inputs:` fingerprint is refreshed to `00531673dd7f1f3846502791ae8fc0df`. The harness pins stay at 7.0.0-rc.3.

<!-- CN -->
- **omp SDK 升至 19.9.0**：根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.8.15 升到 19.9.0，lockfile 将 `@oh-my-pi/*` 重新解析到 19.9.0。vendored provider-catalog 快照按已安装的 `@oh-my-pi/pi-catalog` 19.9.0 重新提取，并同步生成的 model-limits 表。`# image-inputs:` 指纹刷新为 `00531673dd7f1f3846502791ae8fc0df`。harness pin 仍为 7.0.0-rc.3。
