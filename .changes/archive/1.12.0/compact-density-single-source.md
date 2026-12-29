---
category: Changed
---

- **Compact v0.9 density scale:** Locked the design-system token source to the approved prototype scale — controls `24/26/30/38px` (`control-h-xs/sm/md/lg`), tab strip `36px` (`tab-h`), rows `34/40px`, radii `6/10px` — and added additive `13px`/`11px` semantic typography roles (`copy-13`, `label-13`, `button-13`, `label-11`) with `body` on `copy-13`.
- **Single-source primitives and SPA cleanup:** Bound Button, Input, Select, Tabs, Table, Card, DropdownMenu, Sidebar, Sheet, StatusBadge, DataTable and SettingsRow to the semantic tokens, removed all sixteen `h-7.5` page overrides plus the `LoginPage` `h-10` (the CTA now uses `Button size="lg"`), and aligned the tab strip overrides on the `--tab-h` token.
- **Regression gate and documentation:** Added the `single-source-sizing` static rule (fails `h-7.5` overrides and core-primitive `h-9`/`h-10`/`text-sm`), regenerated `tokens.css`, SSR tokens, fixture and preview, synced `DESIGN.md` to v0.9, and added headless Chromium computed-style coverage for the locked scale.

<!-- CN -->
- **v0.9 紧凑密度标尺：** 将设计系统 token 源锁定为已批准原型的标尺——控件高度 `24/26/30/38px`（`control-h-xs/sm/md/lg`）、Tab 条 `36px`（`tab-h`）、表格行 `34/40px`、圆角 `6/10px`——并增量添加 `13px`/`11px` 语义字号角色（`copy-13`、`label-13`、`button-13`、`label-11`），`body` 默认使用 `copy-13`。
- **原语单一源与 SPA 清理：** 将 Button、Input、Select、Tabs、Table、Card、DropdownMenu、Sidebar、Sheet、StatusBadge、DataTable 与 SettingsRow 全部接回语义 token，清除全站 16 处 `h-7.5` 页面覆写与 `LoginPage` 的 `h-10`（主 CTA 直接使用 `Button size="lg"`），并将 Tab 条覆写统一到 `--tab-h`。
- **回归门禁与文档：** 新增 `single-source-sizing` 静态规则（拦截 `h-7.5` 覆写与核心原语中的 `h-9`/`h-10`/`text-sm`），重新生成 `tokens.css`、SSR token、fixture 与预览页，将 `DESIGN.md` 同步到 v0.9，并补充无头 Chromium 计算样式断言覆盖锁定标尺。
