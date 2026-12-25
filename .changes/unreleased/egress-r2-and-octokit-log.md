---
category: Fixed
---

- **Flag-on sandbox R2 egress:** Under `platform.llm_proxy_enabled`, `SandboxV1.provision` now registers a scoped `GET`-only `<REVIEW_INPUT_ACCOUNT_ID>.r2.cloudflarestorage.com` pass-through intercept restricted to the configured bucket's `review-input/`, `review-input-manifests/`, and `review-input-chunks/` prefixes (with traversal/encoding rejection and env cross-checks), failing closed if `REVIEW_INPUT_ACCOUNT_ID` or `REVIEW_INPUT_BUCKET_NAME` is invalid.
- **Octokit request logger:** Silenced `@octokit/rest`'s default `console.error`/`console.warn` logger in `createReviewCommenter` so expected or recovered HTTP 4xx/5xx responses (such as 422 during line fallback) no longer emit raw request-failure lines (`<METHOD> <path> - <status> with id <requestId> in <ms>ms`) that bypass structured logging and redaction or trigger false error-log alerts; callers still receive every thrown error.

<!-- CN -->
- **启用 LLM 代理时的沙箱 R2 出站：** 开启 `platform.llm_proxy_enabled` 时，`SandboxV1.provision` 会注册受限的仅限 `GET` 的 `<REVIEW_INPUT_ACCOUNT_ID>.r2.cloudflarestorage.com` 透传拦截，作用域严格限定在所配置存储桶的 `review-input/`、`review-input-manifests/` 与 `review-input-chunks/` 前缀内（拒绝路径穿越与编码绕过，并对环境变量做二次校验），若 `REVIEW_INPUT_ACCOUNT_ID` 或 `REVIEW_INPUT_BUCKET_NAME` 非法则快速失败。
- **Octokit 请求日志：** 在 `createReviewCommenter` 中静默 `@octokit/rest` 默认的 `console.error`/`console.warn` 日志器，避免预期内或已恢复的 HTTP 4xx/5xx（如行评论回退时的 422）输出原始请求失败日志（`<METHOD> <path> - <status> with id <requestId> in <ms>ms`）绕过结构化脱敏日志并触发误报；所有异常仍照常抛给调用方。
