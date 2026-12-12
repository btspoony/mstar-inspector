---
category: Removed
---

- Removed **six declarations nothing reads**: the `FindingRow` row type in `src/store/types.ts`, `D1SessionConstraint` in `src/store/d1-session.ts`, `WebhookPrepareStep` in `src/contracts/log-event.ts`, and the unused test helpers `resetFakeSandboxState` / `markerGate` in `tests/helpers/consumer-fixtures.ts` and `isShimRename` in `tests/helpers/sandbox-shim.ts`; the `WEBHOOK_PREPARE_STEPS` constant stays. Types are erased at compile time and the helpers had no importer, so behaviour is unchanged.
- Verified by a repo-wide grep for every name (no hits), `bun run typecheck`, the ADR-anchor and investigate-skill gates, and the full `bun test --isolate` suite; its only failure is a pre-existing `/bin/sh: source: not found` environment issue reproduced on the untouched baseline.

<!-- CN -->
- 删除 **六个零引用声明**：`src/store/types.ts` 的 `FindingRow` 行类型、`src/store/d1-session.ts` 的 `D1SessionConstraint`、`src/contracts/log-event.ts` 的 `WebhookPrepareStep`，以及测试助手 `resetFakeSandboxState`、`markerGate`（`tests/helpers/consumer-fixtures.ts`）与 `isShimRename`（`tests/helpers/sandbox-shim.ts`）；`WEBHOOK_PREPARE_STEPS` 常量保留。类型在编译期擦除，助手无任何导入方，行为不变。
- 验证：全仓 grep 六个符号 0 处、`bun run typecheck`、`check-adr-anchors`、`check-investigate-live-review-skill` 及全量 `bun test --isolate`（唯一失败为基线同样复现的 `/bin/sh: source: not found` 环境问题）。
