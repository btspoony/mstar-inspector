---
category: Changed
---

- **OpenCode is now the only built-in provider, and it runs against its upstream runtime identity.** The OpenCode key, chain and model records keep their stored id, while reviews reach omp as `opencode-zen`; the other former built-in providers remain in the catalog as templates under their upstream ids, with metadata taken from the installed omp record, so their provider and model metadata is still discoverable and materializable as custom declarations. Vendors whose native protocol has no declaration equivalent (Google, Azure, OpenRouter, Cloudflare AI Gateway) stay discoverable as catalog-only entries that route to the custom-endpoint form instead of materialization, and their keys are verified through that declaration rather than a built-in spec. Cursor is removed from the catalog: its runtime protocol (`cursor-agent`) has no custom-declaration equivalent and no stored data exists to migrate.

<!-- CN -->
- **OpenCode 现在是唯一的内置 provider，并按其上游运行时身份运行。** OpenCode 的 key、模型链与模型记录继续使用原存储 id，审查运行时则以 `opencode-zen` 访问；其余原内置 provider 以上游 id 保留在目录模板层，元数据取自当前安装的 omp 记录，仍可发现其 provider 与模型元数据，并可作为自定义声明物化使用。原生协议没有声明等价物的厂商（Google、Azure、OpenRouter、Cloudflare AI Gateway）以 catalog-only 条目保留可发现性，走自定义端点表单而不是物化，其 key 也通过该声明验证而非内置规格。Cursor 从目录中移除：其运行时协议（`cursor-agent`）没有对应的自定义声明等价物，且没有存量数据需要迁移。
