---
module: spa / self-hosted brand typeface pipeline
date: 2026-09-10
problem_type: developer_experience
category: developer-experience
severity: low
tags:
  - fonts
  - outfit
  - vite
  - unicode-range
  - font-display
  - budget-pin
last_updated: 2027-01-01
---

# Dashboard 自托管品牌字体管线（设计语言 v2 落地契约）

## Context

当前品牌字体是 **Outfit**（variable，weight 100–900，SIL OFL 1.1）。约束：零新 npm 依赖、Workers Assets 伺服、双语（zh 回退系统栈）、体积预算 ≤150KB。

## Guidance

- **资产管线**：vite `publicDir: false` → 字体必须走**模块图**：woff2 落 `src/spa/assets/fonts/`，`src/spa/styles/fonts.css` 写 `@font-face`，`url()` 由 vite 处理成 hashed `dist/spa/app-assets/*.woff2`（wrangler `directory: dist/spa` 伺服）。**不要**试图用 `public/`。
- **字重经济**：只 vendored 一个 latin variable face `outfit-latin-variable.woff2`（32,292 字节，覆盖 100–900 全字重）；JetBrains Mono 只作为 `--font-mono` 的系统栈首选，不打包 mono 二进制。
- **zh 排除**：`@font-face` 的 `unicode-range` 只覆盖 latin/latin-ext 区段（U+0000-024F 等）——纯中文页面**一个字体字节都不下载**；测试按解码后的 range 区间逐码点探针（U+3000/U+4E00/U+FF0C 必须不在覆盖内）。
- **`font-display: swap`** 单 face 生效；SPA 与 SSR 面（`views.ts`）共同使用 Outfit，SSR `<style>` 以 `/app-assets/outfit-latin-variable.woff2` 的 `@font-face` 开头且同样排除 CJK。
- **防伪/溯源 pin**：测试断言 woff2 magic bytes + 总量 ≤150,000 字节；`fonts.css` 头注记录 `outfit-latin-variable.woff2` 的 sha256，与产品站 vendored 字体逐字节一致（重算命令 `shasum -a 256`）。
- **license**：OFL.txt 与二进制同目录 vendored（自托管=再分发，license 是硬前置）。
- **tabular-nums**：字体原生带 tnum 表；既有 `tabular-nums` 工具类直接生效，无需 per-page CSS——选型时把「原生 tnum」当硬指标。

## Why This Matters

字体是「提升最大、风险最低」的视觉一刀，但管线选择（模块图 vs public/、子集策略、预算治理）决定它是一次性资产还是长期负债。本仓的 pin 面（magic bytes/预算/range 探针/sha256）让字体回归可机器防守。

## When to Apply

- 换字体/加字重/扩子集时，全部按本管线与 pin 面执行。
- 任何新 woff2 进入仓库前：license + sha256 + 预算三件事先落。
