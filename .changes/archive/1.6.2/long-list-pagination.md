---
category: Added
---

- **Unified long-list pagination and keyset-paginated billing ledger.** Added the shared `LongListPagination` component and `GET /api/billing/ledger` keyset pagination endpoint, migrating existing delivery, pull request, and operator admin pagers onto one consistent pagination experience.
- **Console UX grammar gate and 32-cell design preview matrix.** Codified the four console page prototypes in `DESIGN.md` with a tracked baseline prototype, added static UX grammar checks to `scripts/design-system-check.ts`, and added an exact-coverage 32-cell preview matrix verification in `scripts/build-design-preview.tsx`.

<!-- CN -->
- **统一长列表分页与账单流水游标分页。** 新增全站复用的 `LongListPagination` 组件与基于游标分页的 `GET /api/billing/ledger` 接口，并将现有的投递记录、PR 详情及运营管理后台分页器迁移至统一交互体验。
- **控制台 UX 语法门禁与 32 格设计预览矩阵。** 在 `DESIGN.md` 中固化 4 类控制台页面原型及基线原型文件，在 `scripts/design-system-check.ts` 中新增静态 UX 语法检查，并在 `scripts/build-design-preview.tsx` 中新增 32 格全覆盖预览矩阵校验。
