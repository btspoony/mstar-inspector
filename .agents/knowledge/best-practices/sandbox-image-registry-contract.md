---
module: sandbox-runtime
date: 2026-09-04
problem_type: best_practice
category: best-practices
severity: high
applies_when:
  - "Adding or changing a sandbox runtime image for review execution"
  - "Wiring App-selected runtime configuration into the review pipeline"
  - "Deciding what may be baked into a container image vs synthesized at runtime"
tags:
  - sandbox-image
  - registry
  - cloudflare-sandbox
  - omp
  - fail-closed
  - byok
---

# Sandbox image registry contract (App-selected runtime images)

## Context

2026-09-04 落地的 sandbox 镜像 registry 改造把 sandbox 运行时从「omp 专属 + 烤制 models.yml」改成 **Bot 选择的镜像 registry**：`review_bots.sandbox_image_id` 持久化选择（migration `0116_github_apps_sandbox_image_drop.sql` 把该列从 App 移到 Review Bot）、`src/contracts/sandbox-images.ts` 是零依赖 registry SSOT（dashboard Q2 不能 import `packages/runner`/`src/pipeline`）、部署仍只有一个 Cloudflare 容器类（`SandboxV1`，omp 镜像）。Future runtimes（Pi/AI SDK 等）按本契约扩展，不再改 omp 专属逻辑。

## Guidance

1. **Registry 形态**：`SandboxImageId` / `SandboxImageDefinition` / `DEFAULT_SANDBOX_IMAGE_ID="omp"` / `getSandboxImage(id)` / `enabledSandboxImages()`。closed lookup（未知/禁用 id 失败）、零 import（含 secrets、dashboard 数据）。omp entry **只携带构建输入**（Dockerfile/wrangler 路径 + pins）；**不声明任何 provider 或模型**——models.yml 由 App 自己的声明合成，内置 provider 由 omp catalog 解析。
2. **Bot 选择与校验**：`review_bots.sandbox_image_id TEXT NOT NULL DEFAULT 'omp'`（0018 引入、0116 移到 Review Bot，无 CHECK，store-enforced）。保存仅限 `canManageApp` + enabled registry id（400 zero-write）。**Pipeline 在 `assertAppConfigComplete` 之前** `resolveSandboxImage`（结构化非 secret 错误、`stage=pipeline`），严格先于 `acquireReviewGuard` 与 `getSandbox`——未知/禁用 id 永不启动容器。
3. **`getSandbox(binding, instanceId)` 不是 image picker**：它是 `namespace.getByName(id.toLowerCase())`——只按 id 拿一个 `SandboxV1` DO stub，不接收镜像参数。一个 Worker 一个 container class / 一个容器应用（`wrangler.jsonc` → `mstar-inspector-sandbox-v2`，`scheduling_policy: "durable_object"`），镜像由该 DO 自己的 `container.start({ image: container.images.sandbox, … })` 从 `containers[].images.sandbox`（`./sandbox-image/Dockerfile`）取。本仓校验持久化 id 后使用已部署 omp 镜像；第二 runtime 是后续 container-binding 变更（部署窗口 runner/input skew 契约见 `src/contracts/sandbox-images.ts` 头注：旧 worker/新镜像瞬态失败 self-heal via retry，启用第二个镜像或改容器目标必须重新验证该契约）。
4. **镜像里只有运行时，没有 App 配置**：Dockerfile（`sandbox-image/Dockerfile`）零 App secret/provider/model/`models.yml` COPY；`/opt/omp-agent` 仅空目录 + `PI_CODING_AGENT_DIR`；models.yml 每 review 合成（见 `omp-per-review-models-synthesis`）。parity 锁：`tests/contracts/sandbox-images.test.ts`（registry 路径 ↔ wrangler.jsonc + wrangler.smoke.jsonc；entry 形状 = 构建输入，无 provider 面）。
5. **加第二个 runtime 的清单**（每条都有部署窗口验证义务）：独立 Dockerfile（`sandbox-image/<runtime>/`）→ registry entry（stable id + 构建输入）→ 该 runtime 的 configuration synthesizer → runner 支持 → wrangler 双配置 + credentialed smoke（`scripts/sandbox-smoke.ts` + in-image `packages/runner/verify-synthesis.sh`）→ enabled。**runtime 本身不得出现在 Providers catalog**（runtime ≠ provider 目录 id）。

## Why This Matters

把「能跑」和「配了什么」分开后，App 配置（providers/models/keys）永不进入构建产物，镜像可以独立重建/部署；registry 的 closed lookup 让坏 id 在容器启动前 fail-closed。反例（registry 改造前的形态）：App 模型配置烤在镜像里 → 换 App 配置需要重建镜像、多 App 无法共存。

## When to Apply

- 任何 `src/contracts/sandbox-images.ts`、`sandbox-image/**`、`src/pipeline/consumer.ts` 镜像解析、`review_bots.sandbox_image_id` 相关改动
- 评估「要不要加新 runtime」时（先过上面第 5 条清单；未获用户批准的 runtime contract 前不启动）

## Examples

- Registry + 迁移 + 存取：`src/contracts/sandbox-images.ts`、`migrations/0018_app_sandbox_images.sql`、`src/dashboard/apps-store.ts`（`setSandboxImage`）
- 执行侧：`src/pipeline/consumer.ts`（`resolveSandboxImage`）、`packages/runner/src/models-synthesis.ts`
- 测试：`tests/contracts/sandbox-images.test.ts`、`tests/pipeline/consumer.test.ts`（invalid id fail-closed、zero-custom 空 base）
- 已知 open 项：部署窗口 credentialed build + in-image `packages/runner/verify-synthesis.sh` replay + sandbox smoke 尚未在真实镜像上完成验证（deferred）

## Promoted to

Source: dashboard 沙箱配置专项的 runtime-image contract §§（结构化重写，非整文复制；原 spec 过程本地存档，未入库）
