---
category: Changed
---

- **Pro workspaces now allow unlimited members** instead of capping at five. `plans` gains an explicit `sellable` flag (`free` and `pro` are sellable, the operator-only `unlimited` tier is not), `pro.included_members` is `NULL` (unlimited members) while `free` stays capped at five, and `billing_catalog_versions.included_members` is nullable. The billing catalog wire accepts a nullable `includedMembers`, so `pro` remains sellable and quotable with `includedMembers: null`.

<!-- CN -->
- **Pro 工作区成员数不再受 5 人上限限制**。`plans` 新增显式 `sellable` 标记（`free` 与 `pro` 可售，运营专用的 `unlimited` 不可售），`pro.included_members` 改为 `NULL`（无限成员），`free` 仍保持 5 人上限，`billing_catalog_versions.included_members` 支持可空。计费目录接口接受可空的 `includedMembers`，`pro` 以 `includedMembers: null` 保持可售与可报价。
