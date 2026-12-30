---
category: Changed
---

- **Harness 7.0.0-rc.10 onboarding (Decision OS v2):** onboarded the four-corpus repository layout of `mstar-harness` `7.0.0-rc.10` (`a435d1b997709fb9a7df33f7e7b60e4733bb8d38`) — repository decision directory configuration, core decision files and precedents under `.agents/decisions/**`, the static `project-decision` router skill, and the updated `corpus-discovery` skill. Aligned all five pinned harness surfaces to `7.0.0-rc.10`: root `@mstar-harness/engine` range, `packages/runner` engine pin (`@oh-my-pi/pi-coding-agent` stays `19.9.0`), `sandbox-image/cli-global` CLI pin, `src/contracts/sandbox-images.ts` (`HARNESS_VERSION` and `harnessRef`), and `sandbox-image/Dockerfile` (pinned ref plus refreshed `# image-inputs:` fingerprint `4c5e9e93b424477db4672149ddb1f1db`), with the root, runner and CLI lockfiles re-resolved.

<!-- CN -->
- **Harness 7.0.0-rc.10 接入（Decision OS v2）：** 接入 `mstar-harness` `7.0.0-rc.10`（`a435d1b997709fb9a7df33f7e7b60e4733bb8d38`）的四语料库（four-corpus）仓库布局 —— 仓库决策目录配置、`.agents/decisions/**` 下的核心决策文件与先例、静态 `project-decision` 路由技能，以及更新后的 `corpus-discovery` 技能。将全部五处 harness 版本固定点对齐到 `7.0.0-rc.10`：根目录 `@mstar-harness/engine` 版本范围、`packages/runner` 引擎 pin（`@oh-my-pi/pi-coding-agent` 保持 `19.9.0`）、`sandbox-image/cli-global` CLI pin、`src/contracts/sandbox-images.ts`（`HARNESS_VERSION` 与 `harnessRef`），以及 `sandbox-image/Dockerfile`（固定 ref 与刷新后的 `# image-inputs:` 指纹 `4c5e9e93b424477db4672149ddb1f1db`），并重新解析根目录、runner 与 CLI 的 lockfile。
