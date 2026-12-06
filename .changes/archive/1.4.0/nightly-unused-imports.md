---
category: Removed
---

- **Unused imports dropped across the inspector.** Eighteen imported bindings in
  eleven source files had no reader — the type checker reports each one as
  declared but never read. Two files lose their last import from a module (the
  engine barrel in `review-budget.ts`, the apps store in `check-reconcile.ts`);
  both modules only declare exports, so nothing import-time stops running.
  Behaviour is unchanged. `packages/runner` is deliberately untouched: it is a
  sandbox-image input, so the same edit there would force a container rebuild.

<!-- CN -->
- **清理 inspector 中 18 个未被使用的导入绑定，涉及 11 个源文件。** 这些绑定在类型
  检查器中都是「声明但从未读取」。其中两个文件因此不再导入某个模块（`review-budget.ts`
  的 engine 汇总导出、`check-reconcile.ts` 的 apps store）；这两个模块只声明导出，
  没有导入期副作用。行为不变。`packages/runner` 刻意未动：它是沙箱镜像的输入，
  同样的改动会强制重建容器。
