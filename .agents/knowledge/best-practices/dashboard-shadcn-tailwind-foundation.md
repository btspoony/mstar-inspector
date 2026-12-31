---
module: dashboard / visual foundation (shadcn + Tailwind v4 on Worker-served Vite SPA)
date: 2026-09-04
last_updated: 2026-11-01
problem_type: best_practice
category: best-practices
severity: medium
tags:
  - shadcn
  - tailwind-v4
  - vite
  - react19
  - design-tokens
  - dark-theme
  - css-modules
  - worker
related_components:
  - src/spa/styles/shadcn-theme.css
  - src/spa/styles/tokens.css
  - DESIGN.md
  - src/design-system/primitives/
  - vite.config.ts
---

# shadcn/ui + Tailwind v4 foundation on a Worker-served Vite SPA

## Context

The dashboard SPA (React 19 + Vite 8, served by the Worker from `build:spa` output) had zero UI library and hand-rolled CSS modules. The 2026-09 design-system rework introduced shadcn/ui + Tailwind CSS v4 as the permanent visual foundation without breaking existing pages mid-migration (subsequent passes restyle their own surfaces).

## Guidance

- **Bridge, don't replace**: existing `tokens.css` custom properties stay the source of truth; a `shadcn-theme.css` layer maps shadcn CSS variables (`--background`, `--foreground`, …) onto tokens via `@theme inline`. shadcn components then inherit the project palette. Dark is primary and the OS preference is never consulted: `:root` carries the dark values, `:root[data-theme="light"]` re-declares the light ones, and an unset attribute renders dark in every browser (the earlier `prefers-color-scheme` fallback left with the deterministic-dark default; the `dark:` variant is bound to the same condition — see `tailwind-dark-variant-vs-data-theme`). A navbar toggle persists `localStorage["mstar.dashboard.theme"]`, applied pre-paint by an inline bootstrap in `src/spa/index.html` before `<!--SPA_BOOT-->`; `DESIGN.md` documents the mapping table (L2 completeness).
- **SSR faces share the theme mechanism (dashboard UI/UX polish pass)**: the legacy manifest views (`src/dashboard/views.ts`, dark `:root` default) gained the same structure as the SPA — `:root` dark defaults, a `:root[data-theme="light"]` branch re-declaring only the names that differ (the recorded light hexes, no token migration), a documented no-op `:root[data-theme="dark"] {}` so every stored choice maps to a branch, and the pre-paint bootstrap snippet inside the `page()` wrapper so ONE insertion covers all SSR faces (zero client runtime beyond the snippet). The OS preference is not consulted on this face either. Both inline bootstraps are covered by the strict CSP in `src/worker/security-headers.ts`: `contentSecurityPolicy` keeps `script-src 'self'` and adds only a per-request nonce (or static hashes), `spa-dispatch.ts` nonce-annotates inline bootstrap scripts for the SPA and the SSR theme snippet uses a static hash, so neither `unsafe-inline` nor a wildcard is allowed.
- **Primitives live in the design system, exact-pinned**: the shadcn-derived components live in `src/design-system/primitives/` and read the semantic token layer only; consumers reach them through the single `@design-system` entry, and the copy-in script is retired (their supersede headers stay as provenance). Every new dep (`tailwindcss@4.x`, `@radix-ui/react-*`, `class-variance-authority`, `lucide-react`, …) pinned exact — no `^`/`~`.
- **Dual-track transition is explicit**: CSS modules and Tailwind coexist during migration; new surfaces are Tailwind-token-only; legacy chrome modules get deleted with test locks (`existsSync === false` assertions) when their surface is reworked.
- **Path aliases**: `@/` → `src/spa` and `@design-system` → `src/design-system/index.ts` are mapped in `tsconfig.json`, `tsconfig.spa.json` and the vite resolve (and so `bun test`); a deep `@design-system/*` import has no mapping on purpose, so it fails typecheck. Keep the three in sync or imports break only at build. Tailwind needs `@source "../../design-system"` in `shadcn-theme.css`: the module sits outside the Vite root, so automatic content detection never sees its classes.
- **Do not** fork a primitive by editing it in place; extend via a wrapper component (hand-written, in `src/spa/components/`). Radix Select cannot use `""` as a value — use a sentinel (`"all"`) mapped to omission server-side.

## Why This Matters

The bridge approach let UI work land in five separate passes without a big-bang restyle: each page migrates in its own pass while sharing one token source. Generated-component discipline + exact pins keep the supply chain auditable (Workers image has no runtime network for UI deps anyway).

## When to Apply

Any new dashboard surface, any new shadcn component need, any DESIGN.md token change. Regenerating the catalog/components must reproduce byte-identical output.

## Examples

- `src/spa/styles/shadcn-theme.css` — bridge layer (17 vars spot-verified against tokens.css).
- `tests/spa/shell.test.tsx` — negative-regex locks for native controls.


## v0.3 design-language additions (2026-09-10)

- **Token architecture (AD-573)**: semantic var names frozen; new tokens enter as additive namespaces (`--brand-*`/`--shadow-*`/`--duration-*`/`--ease-*`). Value changes sync across THREE sites — DESIGN.md frontmatter / tokens.css (both light branches byte-identical) / views.ts STYLE subset — with parity pins extended to the **reference level** (`--button-primary-bg: var(--brand-700)` in views.ts vs tokens), not just hex values (hex-only pins miss reference drift; QC F-002).
- **SectionCard two-tier idiom (AD-591)**: `src/spa/components/SectionCard.tsx` is the single-point tier idiom (`tier: "primary" | "secondary"` composing `Card` from `@design-system` — the primitives are module internals now, reached through the barrel only). The r3 tiers differ by hairline strength alone: primary = `border-(--border-strong)`; secondary = `border-(--border-default)`, with no elevation on either (an inline card never lifts off the page; elevation belongs to the overlays). Each tier names its border colour because bare `border` carries width only and preflight leaves `border-color` at currentColor — see ui-bugs/tailwind4-compiled-css-traps. Pages must not hand-assemble tier classNames (pinned).
- **Radius two-tier (AD-574)**: `--radius-control` (8px, control tier) / `--radius-container` (12px, container tier) are the live steps — `--radius-pill` stays pill-only; `@theme inline` remaps `--radius-sm` onto the control tier and `--radius-lg/xl` onto the container tier so copy-in cards land correctly. The pre-redesign `--rounded-sm`/`--rounded-md` aliases left with their last reader (`src/spa/pages.module.css`, 2026-11); the bridge's copy-in `calc(-2px)` offset is long gone.
- **Copy-in supersede scope**: the restyled sensitive subset (button/card/input/table/skeleton/tabs/sidebar/select/dropdown-menu/dialog) was "copy-then-locally-revised" — each carries a supersede header, and the copy-in script is retired, so no future regen can clobber them silently.
- **Motion tokens**: `--duration-fast/base/slow` + `--ease-*` with a token-level 1ms reduced-motion fold; raw `duration-200/300/500`/`ease-linear` faces all swept to token consumers (required sweep completed).
