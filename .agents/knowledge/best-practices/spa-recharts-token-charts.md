---
module: spa / recharts chart layer (token discipline + client DOM pin face)
date: 2026-09-10
last_updated: 2027-01-01
problem_type: best_practice
category: best-practices
severity: medium
tags:
  - recharts
  - charts
  - client-dom-pins
  - css-vars
  - tokens
  - react-19
  - bundle-budget
related_components:
  - src/spa/components/charts/StackedBarChart.tsx
  - src/spa/components/charts/TrendChart.tsx
  - src/spa/components/charts/useContainerWidth.ts
  - src/spa/components/charts/charts.css
  - tests/spa/charts-recharts.test.tsx
---

# Recharts on the Worker-served SPA: version line, SSR pin face, CSS-class token delivery

## Context

The 2026-09-10 insights chart-library migration replaced the hand-rolled SVG chart layer (the zero-dependency paradigm in `spa-hand-rolled-svg-charts.md`) with recharts after the user judged the hand-rolled charts visually insufficient. The current dependency line is recharts **3.x** (installed **3.11.3** in `package.json`); the SSR limitation below still holds, so the chart suite mounts a DOM before importing recharts and asserts the client-rendered surface.

## Guidance

- **Version line: recharts 3.x, client-DOM only.** recharts 3 reads its SSR flag when the module is imported and renders an **empty wrapper div under `renderToStaticMarkup`** — the redux store never initializes server-side (`RootSurface` returns null); upstream issues #5997 / #6139, maintainer position: SSR "never explicitly supported". Reproduced across 6 render variants (renderToStaticMarkup/renderToString × Bar/Line/Area × animation on/off ± axes). Do not SSR-pin charts or import recharts before DOM installation: `tests/spa/charts-recharts.test.tsx` and `charts.test.ts` call `installDom(...)` first, then dynamically import the chart modules and assert the mounted DOM surface.
- **visx `@visx/xychart` is not an SSR-pin fallback either**: static output is only the transparent hit-rect. Only visx low-level primitives (`@visx/shape`/`axis`/`scale`) render statically, which forfeits the out-of-box tooltip/axis surface — that is hand-rolled assembly again.
- **Probe before you pin.** A scratch probe (final-state geometry present? real `<path>`/`<rect>` coordinates? tick text flows?) gated the dependency commit and converted a would-be mid-migration disaster into a one-task STOP + architect re-decision. Keep the probe as a permanent regression pin: it kills the empty-wrapper face (`<recharts-surface>` + viewBox + geometry paths with numeric x/y + tick text) and the zero-height animation-frame face.
- **Token colors ride CSS class rules, not props — and this beats presentation attributes.** recharts serializes `fill`/`stroke` props as SVG **presentation attributes** (verified in `Rectangle.js`: `filterProps` → attributes, not inline styles). `var()` in presentation attributes is the known dead-paint trap (`ui-bugs/svg-var-presentation-attributes.md`), but you cannot use inline style props through recharts props either. The escape hatch: **author CSS rules beat presentation attributes in the cascade** — route colors through `className` on `<Bar>`/`<Cell>`/axis chrome and declare `.chart-fill-* { fill: var(--token) }` in a plain stylesheet (scoped under a wrapper class for axis internals). Map semantic keys → classes through a **closed vocabulary map** with a documented neutral fallback; keep the page-level semantic mapping (`SEVERITY_BAR_COLORS`) so components stay generic. Re-grep the built CSS for the class rules as the kill-proof.
- **Pin-path discipline**: fixed numeric `width`/`height` (fluid scaling rides the `useContainerWidth` hook's measured width while SSR/default stays `DEFAULT_CHART_WIDTH = 560`; `ResponsiveContainer` stays banned from render paths and needs no jsdom to prove); `isAnimationActive={false}` on every series (SSR animation frames are empty geometry); named/aliased imports only (tree-shaking); recharts-touching test files are `.tsx` and install a DOM before dynamically importing recharts.
- **A11y forwarding is real but pin it**: recharts forwards `role`/`aria-label` onto the svg and renders `title` as an svg `<title>` child (`Surface.js`) — but only a positive `<title>` pin makes that contract load-bearing (it survives until someone drops the prop; mutation-check your pins).
- **Bundle accounting**: measure per-chunk `gzip -6` (reconcile against vite's log figure once, then keep one method); state the budget as an **increment cap** against a named baseline commit, not an absolute total. The 2.15.4 line measured +94,734 B gzip JS against a +150 KB cap; re-measure on any bump. Chart pins couple to recharts-internal class names (`recharts-rectangle`, `recharts-cartesian-*`, …) — a version bump must re-verify the chart pin suite (`charts.css` names its coupled version).

## Why This Matters

Server-side rendering of recharts 3 is the trap: it installs cleanly, type-checks cleanly, and renders nothing server-side — discoverable only if an SSR-string pin renders charts. The client-DOM mount path (`installDom` then dynamic import), the probe-first gate and the CSS-class token delivery make the library adoption compatible with the repo's no-raw-hex, dual-theme invariants.

## When to Apply

Any SPA chart work under `src/spa/components/charts/`; any recharts version bump; any new chart consumer that wants token colors or a tooltip; any future re-evaluation of the chart-library line (start from the probe, not from npm's latest tag).

## Stacked-chart addendum（2026-09-12）

堆叠图表迭代把两卡换成按天堆叠柱图（`StackedBarChart.tsx`，BarChart 聚合组件退役），以下纪律在 2.15.x 线上实测并延续到当前的 3.x 客户端 DOM 测试面：

- **`stackId` 堆叠是同一 Bar 原语**——客户端 DOM mount 后可从渲染 HTML pin「自底向上相邻段 y+h 闭合」+「各段高度与计数成比例」以防御堆叠序/计数回归；每 `Bar` 仍 `isAnimationActive={false}`。
- **图例用零依赖范式的 HTML 行（`.chart-legend` + `.chart-swatch-*` twins），不用 recharts `<Legend>`**——swatch 色需要 token class 面，recharts Legend 是自带定位 wrapper 的未样式化面，与固定高度布局叠加徒增 pin 脆弱性。
- **hostile-label escape pin 面扩大**：分类是 open-set wire 字符串（schema `z.string().optional()`），现在到达 HTML 图例 span + tooltip `name` attr + 轴 tspan 三个面——escape pin 必须覆盖三者（React 默认转义仍生效，pin 是防回归的回归护栏）。
- **退役聚合组件时的连带面**：删除组件会连带删掉它的 describe 块——charts.css 填充规则绑定 pin、hostile-label escape pin、tooltip token styling pin、轴 thinning pin 都可能藏在里面；退役前盘点「该 describe 还 pin 了什么」，逐项重述到新组件（QC 三席各自抓到一两条，fix 轮才清干净）。
- **文字计数底线在堆叠下换脸**：per-bar LabelList 退役（堆叠段内文字不可读），aria/文字并存底线由 `<title>` 正 pin + y 轴刻度文字 + 页级汇总行 + tooltip 承接——pin 这四者而非段落计数。
- **图例零过滤**：series 图例项按窗口内总量 > 0 过滤（`seriesWithFindings`），轴/堆叠保持全桶时间连续性——「图例仅列窗口内出现分类」的契约措辞落地在页层。
- **组件 props 与 wire 类型对齐**：闭包词表 `series: {key,label,fillClass}[]` + 页层持语义映射；组件内部 `DistributionBucket` 类型与 `data.ts` wire 守卫保持同形（可选字段松弛会被 review 抓）。
- **已知残余**：~~`formatBucketDateLabel` 与 TrendChart 的 formatter 逐字节重复~~——**已闭合（2026-09-16）**：共享 formatter 抽至 `charts/dateLabel.ts`（两处本地副本删除），同时把日期面钉死为跨语言的数字 `M/D`（locale prop 随之退役）。

### Measured-width addendum（2026-09-16）

用户反馈图表文字过大/拥挤：固定 560×166 svg 被 `style={{width:"100%",height:"auto"}}` wrapper 拉到全宽卡片（~970px @1280 viewport），viewBox 放大 ~1.7×，设计的 10px 刻度文字实际渲染 ~17px。以下为实测成立的修正纪律：

- **真尺寸渲染的 sanctioned pattern 是 `useContainerWidth` hook（`charts/useContainerWidth.ts`）**：fixed numeric width/height props **保持不变**（pin-path 不破），变的只是 width 数字的来源——客户端测容器实际宽度（`ResizeObserver` + `useLayoutEffect`，四舍五入取整），SSR/静态面永不测量、保持设计的 `DEFAULT_CHART_WIDTH = 560`。**`ResponsiveContainer` 仍然禁用**——该 hook 不是它的回归。
- **零宽读数必须忽略**（隐藏/脱离容器会报 0）：hook 忽略 `<=0` 读数，图表面保持默认 560，绝不塌缩为零宽。
- **`typeof ResizeObserver === "undefined"` 守卫**让 SSR 面（无 effect）与老 webview 同落 560 默认面——SSR geometry pins 无需改动。无 DOM runner 的测试环境下，observer 接线以 `attachWidthObserver`（hook 的导出接线缝）+ stubbed ResizeObserver 单测钉住。
- **跨语言日期面**：轴 + tooltip 日期统一 `formatDateLabel`（`charts/dateLabel.ts`）钉死数字 `M/D`（无前导零，无 Intl，bun SSR / workerd / browser 逐字节一致）——`M月D日` 随 locale prop 一并退役。
