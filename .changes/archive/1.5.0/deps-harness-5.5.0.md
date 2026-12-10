---
category: Changed
---

- **Harness 5.5.0**: the root engine pin, the runner's exact engine pin, the sandbox CLI pin, `HARNESS_VERSION`, and the image clone all move from 5.4.1 to 5.5.0, with `harnessRef` set to the dereferenced `v5.5.0` commit `c8653c125fed7f3fe01f29d0eb82b416ef095fb5`. 5.5.0 makes `@mstar-harness/engine` subpath-only and removes the root barrel, so inspector imports move to the owning subpaths: review vocabulary to `@mstar-harness/engine/review-qc`, artifact-store helpers to `@mstar-harness/engine/workflow`, and `resolveHarnessDir` to `@mstar-harness/engine/kernel`. The omp SDK pin is unchanged at 19.4.8. Affected lockfiles re-resolve, and the `# image-inputs:` fingerprint is refreshed because the runner / CLI manifests and lockfiles are image inputs.

<!-- CN -->
- **Harness 升至 5.5.0**：根目录 engine、runner 精确 pin、sandbox CLI、`HARNESS_VERSION` 与镜像 clone 均从 5.4.1 升到 5.5.0，`harnessRef` 使用已解引用的 `v5.5.0` 提交 `c8653c125fed7f3fe01f29d0eb82b416ef095fb5`。5.5.0 将 `@mstar-harness/engine` 改为仅子路径导出并移除根 barrel，因此 inspector 的导入改到对应子路径：评审词汇到 `@mstar-harness/engine/review-qc`，artifact-store 辅助到 `@mstar-harness/engine/workflow`，`resolveHarnessDir` 到 `@mstar-harness/engine/kernel`。omp SDK pin 保持 19.4.8 不变。相关 lock 重新解析；因 runner / CLI 清单与 lock 是镜像输入，同步刷新了 `# image-inputs:` 指纹。
