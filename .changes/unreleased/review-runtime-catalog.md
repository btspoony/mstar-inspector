---
category: Changed
---

- **The review runtime and provider catalog are refreshed.** Reviews now use harness engine 5.1.0 and omp SDK 19.4.1 across the root, runner and sandbox image, and the vendored provider/model catalog is re-extracted from the models.dev 2026-12-03 snapshot and the installed omp catalog. Command Code's default transport now uses `openai-completions`, and the provider buckets, model ids and model-limit tables move with the source data.

<!-- CN -->
- **审查运行时与 provider 目录已刷新。** 审查在根依赖树、runner 与沙盒镜像中统一使用 harness engine 5.1.0 和 omp SDK 19.4.1；内置 provider/模型目录按 models.dev 2026-12-03 快照与当前安装的 omp 目录重新抽取。Command Code 的默认传输改用 `openai-completions`，provider 分桶、模型 id 与模型限制表随源数据更新。
