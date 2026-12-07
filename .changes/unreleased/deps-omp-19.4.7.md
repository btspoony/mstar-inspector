---
category: Changed
---

- **omp SDK 19.4.7**: the root and `packages/runner` `@oh-my-pi/pi-coding-agent` pins move from 19.4.6 to 19.4.7, and the affected lockfiles re-resolve so the `@oh-my-pi/*` family stays on a single 19.4.7 copy. Harness remains at 5.4.1. 19.4.7 advertises no new breaking changes over 19.4.6 (optional extension/API additions, an Exa search default change, and assorted TUI, session, worktree, and memory fixes), so no runtime contract change is included. The vendored provider-catalog snapshots are re-extracted from the installed `@oh-my-pi/pi-catalog` 19.4.7 using the existing models.dev 2026-12-06 input; only the recorded source version and extraction date move, and the package vocabulary is unchanged. The `# image-inputs:` fingerprint is refreshed because the runner manifest, lockfiles, and catalog snapshot headers are image inputs.

<!-- CN -->
- **omp SDK 升至 19.4.7**：根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.4.6 升到 19.4.7，相关 lock 重新解析，整组 `@oh-my-pi/*` 保持单一的 19.4.7 副本。Harness 仍为 5.4.1。19.4.7 相对 19.4.6 没有新的破坏性变更（可选 extension/API 增量、Exa 搜索默认值调整，以及若干 TUI / session / worktree / 内存修复），因此没有运行时契约改动。从已安装的 `@oh-my-pi/pi-catalog` 19.4.7 按既有 models.dev 2026-12-06 输入重新提取了 vendored provider-catalog 快照；仅记录的源版本与提取日期更新，包内词汇没有变化。因 runner 清单、lock 与 catalog 快照头都是镜像输入，同步刷新了 `# image-inputs:` 指纹。
