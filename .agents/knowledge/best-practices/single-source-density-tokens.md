---
module: design system — compact v0.9 density scale and single-source sizing gate
date: 2026-12-29
problem_type: best_practice
category: best-practices
severity: high
applies_when:
  - A primitive or page hardcodes a control height, row height, radius or label size instead of consuming the semantic token
  - A compact prototype must be applied without regressing existing 14px/16px typography roles or SSR token output
  - A page-level utility override (for example `h-7.5`) fights the design-system control scale
tags:
  - design-system
  - tokens
  - density
  - static-gate
related_components:
  - src/design-system/tokens/semantic.ts
  - src/design-system/tokens/components.ts
  - src/design-system/ux-rules.ts
  - scripts/design-system-check.ts
  - src/spa/styles/shadcn-theme.css
---

# Single-source compact density tokens

## Context

The console rendered looser than the approved prototype because three layers
drifted independently: semantic tokens still carried roomy shadcn defaults
(40px controls, 48px rows, 12px container radius), core primitives hardcoded
`h-10` / `h-9` / `text-sm` / `rounded-sm`, and pages patched the mismatch with
sixteen `h-7.5` overrides plus a `LoginPage` `h-10`. Fixing only the tokens
would leave the primitive and page overrides masking the new scale.

## Rule

- **One token scale owns every control dimension.** `control-h-xs` 24px,
  `control-h-sm` 26px, `control-h-md` 30px, `control-h-lg` 38px, `tab-h` 36px,
  `row-h-compact` 34px, `row-h-comfort` 40px, `radius-control` 6px,
  `radius-container` 10px, `radius-pill` 9999px. A control consumes a height
  token, never a raw Tailwind height class.
- **Typography roles are additive.** Keep the existing 14px/16px roles for
  compatibility and add `typo-copy-13-*` (body default, `line-height: 1.5`),
  `typo-label-13-*`, `typo-button-13-*` and `typo-label-11-*` (badges, table
  headers). `body` consumes `typo-copy-13-*`; mobile inputs keep a 16px base
  font and step down to 13px at `md` to avoid iOS zoom.
- **Component layer follows semantics.** `button-height-lg` and
  `button-padding-lg` join the existing component tokens; `card-padding` moves
  to `spacing-4` and `card-radius` to `radius-container`. Generated
  `tokens.css`, SSR tokens, `fixture.json` and `DESIGN.md` frontmatter are
  regenerated in one direction and never hand-edited.
- **No page-level sizing patches.** Pages consume primitives and tokens; the
  static `single-source-sizing` rule in `ux-rules.ts` fails
  `scripts/design-system-check.ts` on any `h-7.5` under `src/spa` or
  `src/design-system`, and on hardcoded `h-9` / `h-10` / `text-sm` inside the
  core primitives (`file:` pseudo-classes remain legal).

## Verification

- Static gate: `bun scripts/design-system-check.ts` (`single-source-sizing`
  findings must be zero).
- Token chain: `bun scripts/build-tokens.ts --check`,
  `bun scripts/build-fixture.ts --check`, `bun scripts/build-design-preview.tsx --check`,
  `mstar lint . --type design-md`.
- Computed styles: real headless Chromium assertions cover
  `tests/spa/compact-density.chromium.test.tsx` across dark/light ×
  `1440x900` / `375x812` × `en` / `zh_CN`.
