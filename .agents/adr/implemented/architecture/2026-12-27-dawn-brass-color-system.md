# ADR: Dawn Brass dual-theme color system for the dashboard design tokens

Status: implemented — the 17-role Dawn Brass palette is the token source (`src/design-system/tokens/primitives.ts`, `src/design-system/tokens/semantic.ts`), regenerated into `src/spa/styles/tokens.css`, `src/dashboard/ssr-tokens.generated.ts`, and `src/design-system/fixture.json`, and raised onto `DESIGN.md` v0.7
Spec: docs/specs/feature/dashboard-spa-root.md § Summary

## Problem

The dashboard design system shipped Deep Navy + Gold (`DESIGN.md` v0.6). Gold carried several jobs at once: it was the brand accent, the primary-action fill, the hover step, the chart-1 fill, and a hue adjacent to the warning tone. A gold primary button with a brass border competed with status tones, while the light theme needed below-bar exceptions for its success and warn solids on the page plane. The brand star mark and the constructive accent shared the same family, so the system could not state which brass meant "brand" and which brass meant "act" or "warn".

The replacement had to satisfy fixed constraints:

- Every existing CSS variable name consumed by the SPA, the SSR views, the prototypes, and the ops surface variant stays unchanged; no token is added, removed, or renamed, and no page component changes in the token migration.
- The manual theme contract stays deterministic: dark on `:root` by default, light only through `:root[data-theme="light"]`, with the stored choice in the primary key `localStorage["mstar-theme"]` and legacy `localStorage["mstar.dashboard.theme"]` compatibility (read as fallback, mirrored on write), and no `prefers-color-scheme` fallback.
- The ops surface variant in `src/design-system/tokens/surface-variants.ts` keeps withholding the accent tone identically.
- Text and tone labels hold the 4.5-to-1 text bar, and every chart fill holds the 3-to-1 non-text bar on `surface-page`, `surface-card`, and `surface-inset` in both themes.
- The palette is generated from one hand-editable token source; `DESIGN.md` frontmatter stays in two-way sync with the generated fixture.

## Decision

**Adopt the 17-role Dawn Brass palette across both themes.** The roles are:

| Role | Dark (`:root`) | Light (`:root[data-theme="light"]`) |
|------|----------------|-------------------------------------|
| `page` | `#0b1524` | `#f6f3ec` |
| `shell` | `#111d2f` | `#ece7dc` |
| `raised` | `#17263b` | `#fffdf8` |
| `inset` | `#1e2e45` | `#e3ddd0` |
| `line` | `#2e3f57` | `#ccc4b3` |
| `control` | `#7c8ca6` | `#7a7467` |
| `ink` | `#f5f1e8` | `#13233a` |
| `secondary` | `#c9ced8` | `#34445a` |
| `muted` | `#a3aec0` | `#4a5463` |
| `accent` | `#bdb6ee` | `#474889` |
| `solid` | `#ede5d3` | `#13233a` |
| `on` | `#0b1524` | `#faf7f0` |
| `success` | `#6fddb4` | `#00654a` |
| `warn` | `#ffb86a` | `#764e00` |
| `danger` | `#ff8f9c` | `#a82239` |
| `focus` | `#ada3f5` | `#4f4fa8` |
| `star` | `#ebcb84` | `#946a1c` |

The 26 surviving primitive steps in `src/design-system/tokens/primitives.ts` are recolored from this table and keep their names; `src/design-system/tokens/semantic.ts` maps the semantic vocabulary onto those steps or approved literals; `src/design-system/tokens/components.ts` keeps its existing references. `resolveTheme` resolves every semantic and component token in both themes with no `var()` leftovers, and the ops remap in `surface-variants.ts` is unchanged.

The `line` role is expressed through harmonized alpha hairlines (`#f5f1e8` dark / `#13233a` light at `gray-alpha-400`, `gray-alpha-500`, and `border-subtle`), `control` has no independent token landing because control borders use `border-default`, and `background-300` / `surface-overlay` is a derived elevation step (`#20324b` dark / `#f2ede3` light) distinct from `raised` so hover and overlay states remain visible.

**The primary CTA is a pure monochrome solid.** `tone-accent-solid` is ivory `#ede5d3` in dark and midnight `#13233a` in light; `on-brand` is the matching label `#0b1524` / `#faf7f0`. `button-primary-bg` and `button-primary-border` both reference `tone-accent-solid`, so the button carries no brass edge. `button-primary-hover-bg` references `brand-600` (`#c9ced8` dark, `#34445a` light), a step distinct from rest that keeps the label above the text bar.

**The accent is twilight lavender and the brass star is confined to the brand mark.** `tone-accent-fg` resolves through `brand-700` to `#bdb6ee` in dark and `#474889` in light, with `tone-accent-border` and `tone-accent-bg` carrying the lavender family. `brand-mark-gold` is per-theme brass `#ebcb84` / `#946a1c` and `brand-mark-navy` is `#111d2f` / `#0b1524`; brass is not used as general accent, warning, or CTA paint. The brand mark is the sharp faceted-blade L3b geometry — a `brand-mark-navy` tile with a hairline inner stroke, two-tone lavender blade facets, and the `brand-mark-gold` four-point star — shared by the favicon, the SPA `Logo`, and the SSR `AUTH_MARK`, with facets painted from theme-aware tokens (`tone-accent-fg` on dark; `tone-accent-bg` / `tone-accent-border` on light).

**Focus stays on the `blue-700` channel.** `focus-ring` references `blue-700`, now `#ada3f5` in dark and `#4f4fa8` in light. The two-layer focus halo and the link/focus duty remain unchanged.

**The chart split keeps its contrast gate.** `chart-4` (`#e63946`) remains the only theme-fixed chart slot; dark `chart-1` links to `brand-600` and the other fills carry per-theme literals. No chart fill shares a colour with its mark in either theme. `chartFillContrast` in `scripts/design-system-check.ts` measures all 36 `CHART_PAIRS` pairings against the 3-to-1 non-text bar, and `tests/spa/tokens.test.ts` measures the text ladder, tone foreground pairs, tone solids, `on-brand`, and chart marks.

**Generated outputs and documentation move with the source.** `scripts/build-tokens.ts` regenerates `src/spa/styles/tokens.css` and `src/dashboard/ssr-tokens.generated.ts`; `scripts/build-fixture.ts` regenerates `src/design-system/fixture.json`; `scripts/design-system-check.ts` runs their `--check` drift modes, `documentSync`, `danglingReferences`, and the chart contrast gate. `DESIGN.md` v0.7 mirrors the fixture colors in both directions, documents the palette and semantic vocabulary, and recomputes the Appendix A contrast tables from the fixture values. Appendix B keeps the Signal Cyan candidates as history.

## Alternatives considered

- **Keep Deep Navy + Gold (v0.6).** Rejected: gold served as accent, CTA fill, hover step, chart fill, and warning-adjacent hue at once; the light theme needed below-bar exceptions for success and warn solids, and the brand star shared a family with constructive and warning UI.
- **Give the brass primary button a brass border.** Rejected: a monochrome ivory or midnight solid reads as the decisive action without competing with status tones; confining brass to `brand-mark-gold` keeps the star mark distinctive.
- **Use brass as the general accent or warning tone.** Rejected: hue proximity to `warn` makes constructive actions ambiguous. Twilight lavender keeps the accent separated from success, warn, and danger, and keeps the brass role exclusive to the brand mark.
- **Keep `brand-mark-navy` and `brand-mark-gold` theme-fixed.** Rejected: per-theme values keep the mark legible on both planes (`#ebcb84` on the dark shell, `#946a1c` on the light alabaster) and let the L3b faceted blade fills follow theme-aware accent tokens instead of forcing one gold to work on both.
- **Add, rename, or split tokens for the new roles.** Rejected: existing CSS variable names are consumed across the SPA, SSR views, prototypes, and the ops variant, and the migration is required to leave page code untouched; keeping the vocabulary also keeps `danglingReferences()` clean.
- **Hand-edit `tokens.css`, `ssr-tokens.generated.ts`, or `fixture.json`.** Rejected: the generators and their `--check` modes are the single path from the token source; hand edits fail drift checks and let the fixture and document diverge.
- **Adopt automatic `prefers-color-scheme` theming.** Rejected: the manual dark-default contract is deterministic in every browser and remains the documented contract.
- **Split light and dark into separate `DESIGN.dark.md` files.** Rejected: both palettes stay in one `DESIGN.md` under `themes:` with identical token names, which keeps the document-sync comparison and the single frontmatter reference grammar simple.

## Consequences

- Both themes switch to Dawn Brass through the existing token names; no page component, API, or component prop changes with the token migration.
- The primary CTA is a monochrome solid in both themes, brass appears only in `brand-mark-gold`, the accent is twilight lavender, and `focus-ring` stays on the `blue-700` channel.
- Every text, tone, and chart contrast invariant passes in both themes; the light success and warn solid exceptions are gone, and Appendix A in `DESIGN.md` proves the ratios from the generated fixture.
- The ops surface variant keeps withholding the accent tone, so the operator console stays neutral.
- Any palette retune must go through `src/design-system/tokens/`, then `scripts/build-tokens.ts`, `scripts/build-fixture.ts`, and `DESIGN.md`; `scripts/design-system-check.ts` fails on drift, dangling references, chart contrast below 3 to 1, or frontmatter divergence.
- `DESIGN.md` v0.7 is the standing palette reference; Signal Cyan remains recorded in Appendix B as history only.
- Reconsider if the dashboard adopts automatic OS theme switching, if the brand mark needs one theme-fixed gold across surfaces, or if a new tone role such as `info` joins the tone vocabulary.
