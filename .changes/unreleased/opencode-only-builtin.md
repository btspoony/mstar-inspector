---
category: Changed
---

- **OpenCode is now the only built-in provider, and it runs against its upstream runtime identity.** The OpenCode key, chain and model records keep their stored id, while reviews reach omp as `opencode-zen`; the other former built-in providers remain in the catalog as templates under their upstream ids, so their provider and model metadata is still discoverable and materializable as custom declarations. Cursor is removed from the catalog: its runtime protocol (`cursor-agent`) has no custom-declaration equivalent and no stored data exists to migrate.

<!-- CN -->
- **OpenCode 现在是唯一的内置 provider，并按其上游运行时身份运行。** OpenCode 的 key、模型链与模型记录继续使用原存储 id，审查运行时则以 `opencode-zen` 访问；其余原内置 provider 以上游 id 保留在目录模板层，仍可发现其 provider 与模型元数据，并可作为自定义声明物化使用。Cursor 从目录中移除：其运行时协议（`cursor-agent`）没有对应的自定义声明等价物，且没有存量数据需要迁移。
