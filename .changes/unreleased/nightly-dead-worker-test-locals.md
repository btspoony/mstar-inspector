---
category: Removed
---

- Removed unused bindings from the worker test suites: dead destructured locals, unused constants and imports, an unused query helper and env factory, and trailing callback parameters nothing read. Side-effecting setup calls (claims, seeds) are kept as bare awaits.

<!-- CN -->
- 移除 worker 测试套件中未使用的绑定：无用的解构局部变量、未使用的常量与导入、一个未被调用的查询 helper 与 env 工厂，以及无人读取的尾部回调形参。有副作用的初始化调用（claim、seed）保留为不带绑定的 await。
