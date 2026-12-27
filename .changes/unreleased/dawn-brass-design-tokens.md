---
category: Changed
---

- **Dawn Brass dual-theme design tokens**: Migrated the dashboard design system from Deep Navy + Gold to the Dawn Brass palette across all existing token names. The primary CTA is a monochrome solid (ivory `#EDE5D3` on `#0B1524` in dark, midnight `#13233A` on `#FAF7F0` in light, no brass border), the accent is twilight lavender, and brass is reserved for the brand star mark; the manual dark-default theme contract, the ops surface variant, and the `blue-700` focus-ring channel are unchanged. Regenerated `tokens.css`, SSR tokens, and the design-system fixture, and all text, tone, and chart contrast gates pass in both themes.
- **`DESIGN.md` v0.7 and color system ADR**: Updated `DESIGN.md` to v0.7 with frontmatter synced to the generated fixture, Dawn Brass palette and semantic-vocabulary documentation, and recomputed Appendix A contrast tables, and added the Dawn Brass color system architecture decision record.

<!-- CN -->
- **Dawn Brass 双主题设计 token**：将 Dashboard 设计系统从 Deep Navy + Gold 迁移至 Dawn Brass 色板，保留全部既有 token 名称。主按钮为单色实心（Dark 象牙 `#EDE5D3` 配 `#0B1524`，Light 藏青 `#13233A` 配 `#FAF7F0`，无黄铜边框），强调色为暮光淡紫，黄铜仅用于品牌星标；手动 dark 默认主题契约、ops 表面变体与 `blue-700` 焦点环通道保持不变。重新生成 `tokens.css`、SSR token 与设计系统 fixture，所有文本、状态色与图表对比度门槛在双主题下均通过。
- **`DESIGN.md` v0.7 与色彩系统 ADR**：将 `DESIGN.md` 更新至 v0.7，frontmatter 与生成的 fixture 双向同步，补充 Dawn Brass 色板与语义词汇说明，重算 Appendix A 对比度表，并新增 Dawn Brass 色彩系统架构决策记录。
