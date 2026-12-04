---
category: Removed
---

- **Unused imports dropped across the inspector.** Nineteen imported bindings in
  twelve source files had no reader — the type checker reports each one as
  declared but never read. Two files lose their last import from a module (the
  engine barrel in `review-budget.ts`, the apps store in `check-reconcile.ts`);
  both modules only declare exports, so nothing import-time stops running.
  Behaviour is unchanged.

<!-- CN -->
- **清理 inspector 中 19 个未被使用的导入绑定，涉及 12 个源文件。** 这些绑定在类型
  检查器中都是「声明但从未读取」。其中两个文件因此不再导入某个模块（`review-budget.ts`
  的 engine 汇总导出、`check-reconcile.ts` 的 apps store）；这两个模块只声明导出，
  没有导入期副作用。行为不变。
