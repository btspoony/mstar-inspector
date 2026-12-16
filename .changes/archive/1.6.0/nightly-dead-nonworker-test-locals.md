---
category: Removed
---

- Removed unused locals from the dashboard, review, and store test suites: dead bindings kept only for their side effects (now bare awaits), an unused claim-seeding helper, an unused store constructor and budget constant, a dead migration helper import, and four unused run-input captures.

<!-- CN -->
- 移除 dashboard、review、store 测试套件中未使用的局部变量：仅为副作用保留的绑定改为裸 await、一个未被调用的 claim 造数 helper、未使用的 store 构造与预算常量、一个失效的迁移 helper 导入，以及四处未使用的 run-input 捕获。
