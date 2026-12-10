---
category: Changed
---

- **omp SDK 19.4.10**: the root and `packages/runner` `@oh-my-pi/pi-coding-agent` pins move from 19.4.9 to 19.4.10, and the affected lockfiles re-resolve so the `@oh-my-pi/*` family stays on a single 19.4.10 copy. Harness remains at 5.5.0. 19.4.10 lists coding-agent breaking changes around the Bash `async` flag, `bash.reapBackground`, and conversation-scoped extension widgets; this repository does not use those settings. The vendored provider-catalog snapshots are re-extracted from the installed `@oh-my-pi/pi-catalog` 19.4.10 using the existing models.dev 2026-12-09 input; the recorded source version, extraction date, and some model vocabulary move, including the new `google-ai-ultra` provider and Nano Banana 3. The `# image-inputs:` fingerprint is refreshed to `0241ab9638400ff65d906d1323197601` because the runner manifest and lockfiles are image inputs.

<!-- CN -->
- **omp SDK 升至 19.4.10**：根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.4.9 升到 19.4.10，相关 lock 重新解析，整组 `@oh-my-pi/*` 保持单一的 19.4.10 副本。Harness 仍为 5.5.0。19.4.10 的 coding-agent 破坏性变更涉及 Bash `async`、`bash.reapBackground` 以及按会话作用域的 extension widget，本仓库未使用这些设置。从已安装的 `@oh-my-pi/pi-catalog` 19.4.10 按既有 models.dev 2026-12-09 输入重新提取了 vendored provider-catalog 快照；源版本、提取日期和部分模型词汇有更新，包括新增的 `google-ai-ultra` 与 Nano Banana 3。因 runner 清单与 lock 是镜像输入，`# image-inputs:` 指纹刷新为 `0241ab9638400ff65d906d1323197601`。
