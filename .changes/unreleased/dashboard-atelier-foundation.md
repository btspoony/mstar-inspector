---
category: Changed
---

- **Deep Navy and Gold theme tokens**: Migrated the dashboard palette to Deep Navy + Gold (`DESIGN.md` v0.6) with Dark as default and a first-class Light theme. Regenerated `tokens.css`, SSR tokens, and the design-system fixture, added theme-invariant `brand-mark-navy` and `brand-mark-gold` tokens plus a theme-aware `on-danger-solid` label color for solid danger buttons, brought `--text-faint` up to WCAG AA (at least 4.5:1) in both themes, and verified every `chart-1`–`chart-6` fill at 3.0:1 or higher on page, card, and inset surfaces while keeping the blue focus ring.
- **Outfit and JetBrains Mono typography**: Switched `--font-sans` to self-hosted variable `Outfit` (weights 100–900, SIL Open Font License 1.1, with source checksum recorded) and `--font-mono` to a `JetBrains Mono` system-first stack, replacing the bundled Geist Sans files and font preload. CJK fallback stacks and code rendering remain intact.
- **shadcn bridge and flat primitives**: Re-pointed the shadcn theme bridge to the new semantic tokens for primary actions, hover states, focus rings, and sidebar surfaces, and removed heavy drop shadows and oversized radii from shared UI primitives in favor of flat surfaces and hairline borders without changing exported component APIs or `data-slot` attributes.
- **Atelier shell chrome and brand mark**: Refreshed the dashboard shell with a quiet 44px top bar, a 220px desktop sidebar with a 2px gold active-item indicator, a mobile Sheet drawer, and the canonical Navy square with a Gold four-point star brand mark. Shared page chrome (`PageHeader`, `MetricBand`, `GroupCard`, `SectionCard`, `DataTable`, and `ListRow`) now uses hairline dividers, tabular numerals, and flat hover rows with unchanged props and `data-slot` attributes.
- **Workspace switcher accessible name**: Removed the generic `aria-label` override on the `WorkspaceSwitcher` trigger button so its accessible name comes from visible content, including the current workspace name and localized plan label (or the switcher label text when no workspace is selected).

<!-- CN -->
- **Deep Navy + Gold 主题 token 体系**：将 Dashboard 配色迁移至 Deep Navy + Gold（`DESIGN.md` v0.6），Dark 为默认主题，Light 主题同等支持。重新生成 `tokens.css`、SSR token 与设计系统 fixture，新增两主题恒定的 `brand-mark-navy`、`brand-mark-gold` 品牌色 token，并为实心危险按钮新增随主题适配的 `on-danger-solid` 文字色；`--text-faint` 在两种主题下均达到 WCAG AA（不低于 4.5:1），所有 `chart-1`–`chart-6` 填充色在 page、card、inset 背景上均不低于 3.0:1，同时保留蓝色焦点环职责。
- **Outfit 与 JetBrains Mono 字体排版**：`--font-sans` 切换为自托管可变字体 `Outfit`（字重 100–900，SIL Open Font License 1.1，记录来源 sha256 校验值），`--font-mono` 切换为以 `JetBrains Mono` 为首选的系统字体栈，移除原打包的 Geist Sans 字体文件与 preload。保留中文回退字体栈与等宽代码渲染。
- **shadcn 主题桥与扁平化基础组件**：将 shadcn 主题桥重新映射到新语义 token（主按钮、悬停态、焦点环与侧栏表面），并清理共享 UI 基础组件的重阴影与过大圆角，统一采用平面层级与发丝线边框，导出的组件 API 与 `data-slot` 属性保持不变。
- **Atelier 外壳框架与品牌标识**：Dashboard 外壳采用 44px 简洁顶栏、220px 桌面侧栏（当前导航项带 2px 金色左条标识）与移动端 Sheet 抽屉，侧栏标识更新为标准 Navy 圆角方底配 Gold 四芒星。共享页面组件（`PageHeader`、`MetricBand`、`GroupCard`、`SectionCard`、`DataTable`、`ListRow`）统一为发丝线分隔、等宽数字与平面悬停行，props 与 `data-slot` 属性保持不变。
- **工作区切换器可访问名修复**：移除 `WorkspaceSwitcher` 触发按钮上的泛型 `aria-label` 覆盖，使其可访问名取自可见内容，包含当前工作区名称与本地化套餐标签（未选择工作区时则为切换器标签文本）。
