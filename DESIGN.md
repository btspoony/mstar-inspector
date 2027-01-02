---
version: "1.0"
name: mstar-inspector Console
description: "Dawn Brass v1.0 dual-theme design system for the mstar-inspector developer dashboard, aligned with inspector.mstar.page. Calm, authoritative, state through color + copy; a midnight navy surface ladder in dark (warm alabaster in light) carrying a deep recessed well plane (surface-recessed), solid slate and warm-stone hairlines, a twilight lavender accent, a pure monochrome primary CTA (ivory in dark, midnight navy in light), and brass reserved for the brand star mark, with focus reserved for links and keyboard focus. v1.0 carries the Dawn Brass v1.0 dark/light palette (four distinct text steps, AA >= 4.5:1 on every text/surface and tone pair), eight canonical typography roles with legacy aliases kept deprecated, two-tier radii with no r2 alias, bare StatusBadge defaults, and the full-system orbit-notch optical rim grammar. Dark is the default theme — deterministic in every browser; the navbar theme toggle stores a manual choice (localStorage mstar.dashboard.theme, light|dark) and the stored choice wins; unset renders dark (the OS preference is not consulted); light is a first-class face, not a parity checkbox. Supersedes the earlier theme lock (2026-09-04, user instruction). Upstream direction: baseline reference → token source → generated stylesheet and fixture → this document; the document is raised onto the fixture, never the reverse."

# Runtime default = dark. Top-level colors: mirrors themes.dark.colors so
# {colors.X} component refs resolve to the console default. Light values
# live under themes.light.colors.
defaultTheme: dark
themeMechanism: "manual data-theme override (navbar toggle); unset = dark default"

colors:
  # survivor — surface planes (Dawn Brass midnight solids ladder)
  background-100: "#0e1420"
  background-200: "#192334"
  background-300: "#1f2b3f"
  gray-200: "#1b2638"
  gray-600: "#8c9cb3"
  gray-700: "#a0aec2"
  gray-900: "#cfd7e3"
  gray-1000: "#f3efe6"
  gray-alpha-400: "#2b384d"
  gray-alpha-500: "#3d4f6a"
  brand-600: "#cfd7e3"
  brand-700: "#b8b0ee"
  blue-700: "#b8b0ee"
  red-100: "#2e151d"
  red-400: "#6f313e"
  red-700: "#f47c8b"
  amber-100: "#2d1f0e"
  amber-400: "#6e4a1b"
  amber-600: "#f2b45a"
  amber-700: "#f2b45a"
  green-100: "#0f2b25"
  green-300: "#1e5c4c"
  green-400: "#1e5c4c"
  green-700: "#5ad2a7"
  green-800: "#5ad2a7"
  purple-700: "#c4b5fd"
  # semantic — surfaces
  surface-recessed: "#070b12"
  surface-page: "#0e1420"
  surface-shell: "#090e17"
  surface-raised: "#192334"
  surface-card: "#131b29"
  surface-inset: "#1b2638"
  surface-overlay: "#1f2b3f"
  surface-scrim: "#05080fc2"
  border-subtle: "#1d2738"
  border-default: "#2b384d"
  border-strong: "#3d4f6a"
  text-primary: "#f3efe6"
  text-secondary: "#cfd7e3"
  text-muted: "#a0aec2"
  text-faint: "#8c9cb3"
  tone-neutral-bg: "#1b2638"
  tone-neutral-border: "#2b384d"
  tone-neutral-fg: "#cfd7e3"
  tone-neutral-solid: "#a0aec2"
  tone-accent-bg: "#1f1d38"
  tone-accent-border: "#4f4a7e"
  tone-accent-fg: "#b8b0ee"
  tone-accent-solid: "#ede5d3"
  tone-success-bg: "#0f2b25"
  tone-success-border: "#1e5c4c"
  tone-success-fg: "#5ad2a7"
  tone-success-solid: "#5ad2a7"
  tone-warn-bg: "#2d1f0e"
  tone-warn-border: "#6e4a1b"
  tone-warn-fg: "#f2b45a"
  tone-warn-solid: "#f2b45a"
  tone-danger-bg: "#2e151d"
  tone-danger-border: "#6f313e"
  tone-danger-fg: "#f47c8b"
  tone-danger-solid: "#f47c8b"
  chart-1: "#b8b1eb"
  chart-2: "#52cfa3"
  chart-3: "#ebb065"
  chart-4: "#f07b8a"
  chart-5: "#7aa2f7"
  chart-6: "#b794f4"
  chart-1-mark: "#b8b0ee"
  chart-2-mark: "#5ad2a7"
  chart-3-mark: "#f2b45a"
  chart-4-mark: "#f47c8b"
  chart-5-mark: "#b8b0ee"
  chart-6-mark: "#c4b5fd"
  brand-mark-navy: "#090e17"
  brand-mark-gold: "#e5c06e"
  on-brand: "#090e17"
  on-danger-solid: "#090e17"
  focus-ring: "#b8b0ee"

themes:
  default: dark
  mechanism: "manual data-theme override (navbar toggle); unset = dark default"
  # Manual theme contract: the navbar toggle stores light|dark under the
  # primary key localStorage["mstar-theme"] and mirrors the legacy key
  # localStorage["mstar.dashboard.theme"]; the pre-paint script on every face
  # reads mstar-theme first and falls back to mstar.dashboard.theme, then
  # applies documentElement[data-theme] before first paint; the stored choice
  # wins and unset renders dark — no OS fallback, deterministic across
  # browsers (v0.3.4, 2026-09-16).
  dark:
    colors:
      # survivor — surface planes (Dawn Brass midnight solids ladder)
      background-100: "#0e1420"
      background-200: "#192334"
      background-300: "#1f2b3f"
      gray-200: "#1b2638"
      gray-600: "#8c9cb3"
      gray-700: "#a0aec2"
      gray-900: "#cfd7e3"
      gray-1000: "#f3efe6"
      gray-alpha-400: "#2b384d"
      gray-alpha-500: "#3d4f6a"
      brand-600: "#cfd7e3"
      brand-700: "#b8b0ee"
      blue-700: "#b8b0ee"
      red-100: "#2e151d"
      red-400: "#6f313e"
      red-700: "#f47c8b"
      amber-100: "#2d1f0e"
      amber-400: "#6e4a1b"
      amber-600: "#f2b45a"
      amber-700: "#f2b45a"
      green-100: "#0f2b25"
      green-300: "#1e5c4c"
      green-400: "#1e5c4c"
      green-700: "#5ad2a7"
      green-800: "#5ad2a7"
      purple-700: "#c4b5fd"
      # semantic — surfaces
      surface-recessed: "#070b12"
      surface-page: "#0e1420"
      surface-shell: "#090e17"
      surface-raised: "#192334"
      surface-card: "#131b29"
      surface-inset: "#1b2638"
      surface-overlay: "#1f2b3f"
      surface-scrim: "#05080fc2"
      border-subtle: "#1d2738"
      border-default: "#2b384d"
      border-strong: "#3d4f6a"
      text-primary: "#f3efe6"
      text-secondary: "#cfd7e3"
      text-muted: "#a0aec2"
      text-faint: "#8c9cb3"
      tone-neutral-bg: "#1b2638"
      tone-neutral-border: "#2b384d"
      tone-neutral-fg: "#cfd7e3"
      tone-neutral-solid: "#a0aec2"
      tone-accent-bg: "#1f1d38"
      tone-accent-border: "#4f4a7e"
      tone-accent-fg: "#b8b0ee"
      tone-accent-solid: "#ede5d3"
      tone-success-bg: "#0f2b25"
      tone-success-border: "#1e5c4c"
      tone-success-fg: "#5ad2a7"
      tone-success-solid: "#5ad2a7"
      tone-warn-bg: "#2d1f0e"
      tone-warn-border: "#6e4a1b"
      tone-warn-fg: "#f2b45a"
      tone-warn-solid: "#f2b45a"
      tone-danger-bg: "#2e151d"
      tone-danger-border: "#6f313e"
      tone-danger-fg: "#f47c8b"
      tone-danger-solid: "#f47c8b"
      chart-1: "#b8b1eb"
      chart-2: "#52cfa3"
      chart-3: "#ebb065"
      chart-4: "#f07b8a"
      chart-5: "#7aa2f7"
      chart-6: "#b794f4"
      chart-1-mark: "#b8b0ee"
      chart-2-mark: "#5ad2a7"
      chart-3-mark: "#f2b45a"
      chart-4-mark: "#f47c8b"
      chart-5-mark: "#b8b0ee"
      chart-6-mark: "#c4b5fd"
      brand-mark-navy: "#090e17"
      brand-mark-gold: "#e5c06e"
      on-brand: "#090e17"
      on-danger-solid: "#090e17"
      focus-ring: "#b8b0ee"
  light:
    colors:
      # survivor — surface planes (Dawn Brass alabaster ladder)
      background-100: "#faf9f6"
      background-200: "#f4f2ec"
      background-300: "#ffffff"
      gray-200: "#e6e2d9"
      gray-600: "#556275"
      gray-700: "#465366"
      gray-900: "#303f54"
      gray-1000: "#121e30"
      gray-alpha-400: "#cfc9bc"
      gray-alpha-500: "#b4ac9c"
      brand-600: "#303f54"
      brand-700: "#474889"
      blue-700: "#4f4fa8"
      red-100: "#fbe9ec"
      red-400: "#e3a7b2"
      red-700: "#b4233c"
      amber-100: "#fcf0dc"
      amber-400: "#e5c388"
      amber-600: "#8c5400"
      amber-700: "#8c5400"
      green-100: "#e2f5ec"
      green-300: "#9bd9c3"
      green-400: "#9bd9c3"
      green-700: "#0b6b4f"
      green-800: "#0b6b4f"
      purple-700: "#6d4fa8"
      # semantic — surfaces
      surface-recessed: "#f2f0ea"
      surface-page: "#faf9f6"
      surface-shell: "#ece9e2"
      surface-raised: "#f4f2ec"
      surface-card: "#ffffff"
      surface-inset: "#e6e2d9"
      surface-overlay: "#ffffff"
      surface-scrim: "#121e3052"
      border-subtle: "#e3dfd7"
      border-default: "#cfc9bc"
      border-strong: "#b4ac9c"
      text-primary: "#121e30"
      text-secondary: "#303f54"
      text-muted: "#465366"
      text-faint: "#556275"
      tone-neutral-bg: "#e6e2d9"
      tone-neutral-border: "#cfc9bc"
      tone-neutral-fg: "#465366"
      tone-neutral-solid: "#556275"
      tone-accent-bg: "#ecebf7"
      tone-accent-border: "#b8b5de"
      tone-accent-fg: "#474889"
      tone-accent-solid: "#121e30"
      tone-success-bg: "#e2f5ec"
      tone-success-border: "#9bd9c3"
      tone-success-fg: "#0b6b4f"
      tone-success-solid: "#0b6b4f"
      tone-warn-bg: "#fcf0dc"
      tone-warn-border: "#e5c388"
      tone-warn-fg: "#8c5400"
      tone-warn-solid: "#8c5400"
      tone-danger-bg: "#fbe9ec"
      tone-danger-border: "#e3a7b2"
      tone-danger-fg: "#b4233c"
      tone-danger-solid: "#b4233c"
      chart-1: "#3d3f7d"
      chart-2: "#0f7256"
      chart-3: "#9a5b08"
      chart-4: "#b92b43"
      chart-5: "#2e5fa8"
      chart-6: "#5b3e96"
      chart-1-mark: "#474889"
      chart-2-mark: "#0b6b4f"
      chart-3-mark: "#8c5400"
      chart-4-mark: "#b4233c"
      chart-5-mark: "#4f4fa8"
      chart-6-mark: "#6d4fa8"
      brand-mark-navy: "#121e30"
      brand-mark-gold: "#865a0d"
      on-brand: "#faf9f6"
      on-danger-solid: "#faf9f6"
      focus-ring: "#4f4fa8"

typography:
  display-24:
    fontFamily: '"Outfit", "Avenir Next", system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: "24px"
    lineHeight: "30px"
    letterSpacing: "-0.02em"
  title-16:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "16px"
    lineHeight: "24px"
    letterSpacing: "-0.01em"
  body-14:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "14px"
    lineHeight: "21px"
    letterSpacing: "0"
  dense-13:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "13px"
    lineHeight: "18px"
    letterSpacing: "0"
  meta-12:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "12px"
    lineHeight: "16px"
    letterSpacing: "0"
  micro-11:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "11px"
    lineHeight: "14px"
    letterSpacing: "0.02em"
  numeral-28:
    fontFamily: '"Outfit", "Avenir Next", system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: "28px"
    lineHeight: "30px"
    letterSpacing: "-0.02em"
  mono-12:
    fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    fontSize: "12px"
    lineHeight: "18px"
    letterSpacing: "0"
  heading-32:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "32px"
    fontWeight: "600"
    lineHeight: "1.2"
    letterSpacing: "-0.02em"
  heading-24:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "24px"
    fontWeight: "600"
    lineHeight: "1.25"
    letterSpacing: "-0.01em"
  heading-20:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "20px"
    fontWeight: "600"
    lineHeight: "1.3"
    letterSpacing: "-0.01em"
  heading-16:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "16px"
    fontWeight: "600"
    lineHeight: "1.4"
    letterSpacing: "0"
  label-14:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "14px"
    fontWeight: "500"
    lineHeight: "1.4"
    letterSpacing: "0"
  label-13:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "13px"
    fontWeight: "500"
    lineHeight: "1.4"
    letterSpacing: "0"
  label-12:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "12px"
    fontWeight: "500"
    lineHeight: "1.4"
    letterSpacing: "0.01em"
  label-11:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "11px"
    fontWeight: "500"
    lineHeight: "1.35"
    letterSpacing: "0.01em"
  copy-16:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "16px"
    fontWeight: "400"
    lineHeight: "1.6"
    letterSpacing: "0"
  copy-14:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "14px"
    fontWeight: "400"
    lineHeight: "1.55"
    letterSpacing: "0"
  copy-13:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "13px"
    fontWeight: "400"
    lineHeight: "1.5"
    letterSpacing: "0"
  button-14:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "14px"
    fontWeight: "500"
    lineHeight: "1.4"
    letterSpacing: "0"
  button-13:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "13px"
    fontWeight: "500"
    lineHeight: "1.4"
    letterSpacing: "0"
  button-12:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    fontSize: "12px"
    fontWeight: "500"
    lineHeight: "1.4"
    letterSpacing: "0"
  mono-13:
    fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    fontSize: "13px"
    fontWeight: "400"
    lineHeight: "1.5"
    letterSpacing: "0"

spacing:
  base: 4px
  1: 4px
  2: 8px
  3: 12px
  4: 16px
  6: 24px
  8: 32px
  10: 40px
  16: 64px
  24: 96px

# Two-tier radius (AD-574): sm is the control tier (buttons, inputs, menu
# items), md the container tier (cards, dialogs, panels) at exactly +4px,
# full is pill-only (badges, avatars, spinners).
rounded:
  sm: 6px
  md: 10px
  full: 9999px

# Theme-independent; short, physical, token-only. Movement animates
# transform/opacity only; interaction transitions reuse duration/ease tokens;
# everything folds under prefers-reduced-motion.
motion:
  duration-fast: "120ms"
  duration-base: "160ms"
  duration-slow: "240ms"
  ease-out: "cubic-bezier(0.22, 1, 0.36, 1)"
  ease-in-out: "cubic-bezier(0.65, 0, 0.35, 1)"
  reduced-motion: "prefers-reduced-motion: reduce folds every duration to 1ms — entrances render their end state, transitions become immediate"

# Tinted shadows — cool slate, never pure black — layered over tonal
# surfaces; dark relies on surface steps + hairlines first, shadows stay
# whisper-quiet. The pop pair is the r3 baseline's (v0.5 raised it onto the
# fixture).
elevation:
  shadow-card:
    dark: "0 1px 2px #02061766, 0 2px 8px #02061733"
    light: "0 1px 2px #10192814, 0 2px 8px #1019280f"
  shadow-pop:
    dark: "0 8px 24px #02061799, 0 2px 6px #02061766"
    light: "0 8px 24px #1019281f, 0 2px 6px #10192814"

components:
  # The component layer restated in this file's variant shape. Values follow
  # the active theme; hover on the primary action is the brand-600 step.
  button-primary:
    backgroundColor: "{colors.tone-accent-solid}"
    textColor: "{colors.on-brand}"
    borderColor: "{colors.tone-accent-solid}"
    hoverBackground: "{colors.brand-600}"
    typography: "{typography.button-13}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: 30px
  button-secondary:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.text-primary}"
    borderColor: "{colors.border-default}"
    typography: "{typography.button-13}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: 30px
  button-ghost:
    textColor: "{colors.text-muted}"
    typography: "{typography.button-13}"
    rounded: "{rounded.sm}"
    height: 30px
  button-danger:
    backgroundColor: "{colors.tone-danger-bg}"
    textColor: "{colors.tone-danger-fg}"
    borderColor: "{colors.tone-danger-border}"
    typography: "{typography.button-13}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: 30px
  button-disabled:
    backgroundColor: "{colors.surface-inset}"
    textColor: "{colors.text-faint}"
    borderColor: "{colors.border-default}"
    typography: "{typography.button-13}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: 30px
  # Sizes ride the control-height tokens; only typography/padding/height vary.
  button-sm:
    typography: "{typography.button-12}"
    rounded: "{rounded.sm}"
    padding: "0 9px"
    height: 26px
  button-lg:
    typography: "{typography.button-13}"
    rounded: "{rounded.sm}"
    padding: "0 16px"
    height: 38px
  button-xs:
    typography: "{typography.button-12}"
    rounded: "{rounded.sm}"
    padding: "0 8px"
    height: 24px
  input:
    backgroundColor: "{colors.surface-page}"
    textColor: "{colors.text-primary}"
    borderColor: "{colors.border-default}"
    placeholderColor: "{colors.text-faint}"
    typography: "{typography.button-13}"
    rounded: "{rounded.sm}"
    padding: "0 10px"
    height: 30px
  card:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.text-primary}"
    borderColor: "{colors.border-default}"
    rounded: "{rounded.md}"
    padding: 16px
  # Pattern faces — composed from the vocabulary; the {path} refs they keep
  # must resolve (no component-to-component refs, no spacing refs: the
  # frontmatter reference grammar is colors/typography/rounded only).
  group-card:
    backgroundColor: "{colors.surface-card}"
    borderColor: "{colors.border-default}"
    rounded: "{rounded.md}"
    headerPadding: "14px 16px"
    bodyPadding: "0 16px 14px"
    titleTypography: "{typography.heading-16}"
    subtitleTypography: "{typography.label-12}"
    subtitleTextColor: "{colors.text-muted}"
    headerAction: "button-sm — the 26px control face"
  list-row:
    borderColor: "{colors.border-default}"
    rounded: "{rounded.sm}"
    rowBackgroundColor: "{colors.surface-inset}"
    rowPadding: "9px 12px"
    separator: "1px border-subtle"
    identityTypography: "{typography.label-14}"
    identityFontFamily: "font-mono"
    identityMinWidth: 76px
    statusSlot: "the tone system pill"
    metaTypography: "{typography.label-12}"
    metaTextColor: "{colors.text-muted}"
    action: "ghost button-sm"
    slotOrder: "identity, status, meta, actions"
    columnGap: 12px
  step-dialog:
    surface: "inherits ui/dialog DialogContent — container radius, shadow-pop, sm:max-w-lg, p-6"
    titleTypography: "{typography.heading-16}"
    descriptionTypography: "{typography.label-12}"
    descriptionTextColor: "{colors.text-muted}"
    stepIndicatorTypography: "{typography.label-12}"
    stepIndicatorTextColor: "{colors.text-muted}"
    stepIndicatorActiveTextColor: "{colors.tone-accent-fg}"
    footerAlign: "right"
    footerGap: 8px
---
<!-- COMPLETENESS_LEVEL: 3 — last audited 2026-10-31 -->

# mstar-inspector Console

mstar-inspector Console is the design system for the developer dashboard
(`/dashboard`): Dawn Brass — a midnight navy surface ladder in dark (warm
alabaster in light) carrying a twilight lavender accent, a pure monochrome
primary CTA, and brass reserved for the brand star mark; dense data surfaces
with quiet hairline separation, and motion that clarifies change without
decorating. Boldness is carried by the midnight-to-brass contrast, the brand
accent, and the two-tier radius — never by sacrificing density, scannability,
or dual-theme legibility. The audience is the operator who deployed the
inspector — not a marketing surface.

**v0.7** migrated this document and the token source from Deep Navy + Gold to
Dawn Brass onto the generated fixture. **v0.8** aligns the console with
`inspector.mstar.page` Dawn Brass v0.8: a deeper `surface-recessed` well plane,
dark `surface-card` settled on the shell slate (`#111d2f`), opaque slate and
warm-stone hairlines in place of milky alpha edges, and a harmonious 6-slot
chart palette distinct from every mark. **v0.9** compacts the density scale to
the approved prototype: 24/26/30/38px controls, 36px tab strip, 34/40px rows,
6/10px radii, and additive 13px/11px semantic typography roles (`copy-13`,
`label-13`, `button-13`, `label-11`) with `body` on `copy-13`. The palette keeps the D14 band-rule
reduction's 26 surviving step names, the semantic layer is the vocabulary every
component consumes, and this file states what the machine truth already holds:
where the two disagree, the fixture wins and this document is wrong.

**v1.0 (Dawn Brass v1.0)** retunes every surface, border, text, tone, chart,
brand and focus token to the Dawn Brass v1.0 table: dark ships
`surface-recessed #070b12`, `surface-shell #090e17`, `surface-page #0e1420`,
`surface-card #131b29`, `surface-raised #192334`, `surface-inset #1b2638`,
`surface-overlay #1f2b3f`, four distinct text steps (`text-primary #f3efe6`,
`text-secondary #cfd7e3`, `text-muted #a0aec2`, `text-faint #8c9cb3`), brand
gold `#e5c06e` and focus `#b8b0ee`; light ships warm vellum
`surface-shell #ece9e2`, page `#faf9f6`, card `#ffffff`, raised `#f4f2ec`,
inset `#e6e2d9`, overlay `#ffffff`, four distinct text steps (`#121e30`,
`#303f54`, `#465366`, `#556275`), brand gold `#865a0d` and focus `#4f4fa8`.
Every `text-*` on `surface-page/card/shell/overlay/inset` and every
`tone-*-fg` on `tone-*-bg` pair clears WCAG AA ≥ 4.5:1 in both themes — the
`design-system-check.ts` gate measures all of them. The frontmatter below is
the synced source of the exact per-token values; where older prose in this
document still quotes a v0.9 hex, the frontmatter and token source govern.

## Upstream direction — baseline → tokens → fixture → this document

One direction, four stations. Nothing is ever edited downstream and pushed
back up:

1. **Baseline** — `src/design-system/baseline/reference.html`, the approved
   r3 prototype surface (origin and revision in its header), committed and
   read-only. It is the design; where it is silent, the decision and its
   reason live in this document or in the recorded compass decisions it
   cites (D14/D14a/D15/D16).
2. **Token source** — `src/design-system/tokens/`, the only hand-editable
   artifact of the system. Three layers, both themes, TypeScript-checked.
3. **Generated artifacts** — `src/spa/styles/tokens.css`
   (`bun scripts/build-tokens.ts`), `src/design-system/fixture.json`
   (`bun scripts/build-fixture.ts`) and `dist/design-preview.html`
   (`bun scripts/build-design-preview.tsx`, which `bun run build:spa` runs
   before vite), each with a `--check` drift mode.
   The two committed ones are never hand-edited; a regenerated diff that does
   not match fails the build. The preview is build material, so its check
   asserts coverage instead: every declared token carries an entry, in both
   themes, at its resolved value, with a specimen its family can draw. Its
   coverage check runs on the generating path too, so a build that cannot draw
   the page fails instead of emitting a partial one — and it lands in `dist/`,
   beside the served `dist/spa/` tree rather than inside it.
4. **This document** — raised onto the fixture, never the reverse. The
   `fixture → DESIGN.md` link of `bun scripts/design-system-check.ts`
   compares every fixture token that has a frontmatter slot, both ways: a
   value the document has not caught up with, and a palette step the source
   dropped that the document still declares, both fail the check.

`mstar design-md validate .` is the local second gate: frontmatter shape and
that every `{path}` component reference resolves. A green validate on its own
is not acceptance — the chain check must also be green.

## Recorded divergences from the baseline

The baseline is the r3 prototype surface; the shipped console is the product.
Seven structural places where the product does not mirror it are **intent, not
accident** — recorded here with what ships and why, so the next change reads
them as decisions instead of re-deriving them. A divergence not listed below
has no decision behind it: that is a defect, reported rather than absorbed.
All seven were verified against the shipped code: six on 2026-11-01, and the
Apps install-state IA on 2026-12-03.

- **Apps list columns** — five, not the baseline's four: identity (avatar,
  name link, App id), status pill, health, creator, detail link. The health
  cell carries the latest delivery and its outcome, with the 24h rejection
  count folded into it and painted in the danger token only when it is
  non-zero. Creator is **who, not when**: an admin scans ownership without
  opening each App. The detail link is an explicit destination, the same href
  as the name. The dedicated 24h column stays folded because a non-zero count
  carries danger, not because five columns beat four.
- **Seats** — the settings flow carries a role-to-chain mapping the baseline
  omits: one select per audit seat, each resolving to Default or a named
  chain. Seats follow the chains they bind, so the section sits after them.
- **GitHub link placement** — the App's GitHub name in the identity section is
  the anchor: a manager lands on the GitHub App settings URL, a member on the
  public page. The detail header's action slot carries the status badge and no
  GitHub button — a header button duplicated the anchor and could not carry
  the manager/member split.
- **App detail section order** — identity, installations, runtime & harness,
  providers, chains, seats, destructive ops. Providers before chains, seats
  after chains, destructive ops last. The baseline specimen is shorter and
  omits providers and seats.
- **Sidebar** — the live sidebar IA is two groups, six items plus the footer:
  `审查` holds `PR 队列` and `质量洞察`; `配置` holds `仓库`, `机器人`, `应用`
  and `设置`; the platform operator entry `平台运营` sits in the footer,
  outside the item list. The baseline §7 sidebar is a pattern specimen with
  five links under three headings (工作区, 设置, 支持); model providers live
  inside an App's settings tab and help & tickets has no face, so the shipped
  groups follow the live shell model (`buildSidebarModel`) instead.
- **Apps page IA** — two sections, not the baseline's one list. **Available
  Apps** stands above and answers "what can this workspace install": the
  workspace's Default App selector (managers and owners only), then one card
  per App the read offers — the workspace's own rows, the shared catalog and
  the resolved platform App, deduplicated, platform first — each carrying its
  install state as a badge (Not installed / Setup incomplete / Installed), the
  next step in one sentence, and one action (Install, Continue or Open) that
  follows the App's claim mode. **My created Apps** below answers "what does
  this workspace configure". The two answer different questions, so they are
  two sections rather than one list with a filter: a reader who has created
  nothing still sees what is installable, and an installation in progress is a
  state on its card, never a page-level mode that hides the other Apps.
- **Empty face** — the Apps empty state owns the one create action, in every
  state, and the header carries no action slot at all, so the page never
  renders two submits. The action stays where the guidance is, and when
  creation is not available the same slot says why instead of disappearing:
  the plan gate renders a single-line centred upgrade notice, the role and workspace gates render
  a sentence. The creation entry never hides the section that will hold the
  workspace's first App, and the Available Apps section keeps its own empty
  sentence, so an empty console still states both what is installable and what
  can be created.

## Theme contract

Dark is the default console theme — deterministic in every browser. The
`prefers-color-scheme` OS fallback is gone (v0.3.4, 2026-09-16, user feedback
round): with no stored choice every face renders dark regardless of the OS
preference. A manual **navbar theme toggle** stores `light` | `dark` under the
primary key `localStorage["mstar-theme"]`, mirroring the legacy
`localStorage["mstar.dashboard.theme"]` key on every write; the pre-paint
script on every face reads `mstar-theme` first, falls back to
`mstar.dashboard.theme` for existing visitors, and applies
`documentElement.dataset.theme` before first paint; the stored choice wins.
Supersedes the earlier theme lock (2026-09-04, user instruction).

Tailwind's `dark:` variant is bound to that same condition: `@custom-variant
dark` in `src/spa/styles/shadcn-theme.css` keys on
`:root:not([data-theme="light"])` — dark is the attribute's *absence*, so the
never-toggled visitor is covered. The authored-source ban stands (the cascade
is the one theme mechanism); the binding only makes the spellings a text scan
cannot see — a runtime-composed class name, a copy-in upstream component —
follow the stored theme instead of the OS.

Dual-theme values live in this file under `themes.dark` / `themes.light`
(same token **names**, different values). Top-level `colors:` equals
`themes.dark.colors` so `{colors.X}` component refs resolve to the runtime
default. Implementation maps these names to CSS custom properties in
`src/spa/styles/tokens.css` — dark on `:root`, light only via the
stored-choice branch `:root[data-theme="light"]`, and the SPA `body` canvas is
painted `var(--surface-page)`. Light is a **first-class face** (compass D8):
it gets its own acceptance pass, not a parity checkbox — see the
Light theme section below.

A separate `DESIGN.dark.md` is intentionally not used: both palettes live in
one file under `themes:`.

## The three token layers

| Layer | Count | Contains | May reference |
|-------|-------|----------|---------------|
| primitive | 33 | 26 palette steps, 3 font stacks, 4 breakpoints | nothing — raw values only |
| semantic | 185 | 52 colour tokens, 7 control/tab/row heights, 3 radii, 9 spacing steps, 107 typography properties (8 canonical roles + deprecated aliases), 5 motion values, 2 shadows | the primitive layer |
| component | 35 | button variants and sizes, the text field, the card | **the semantic layer only**, with two recorded carve-outs: `button-primary-hover-bg` names the primitive `brand-600` (the monochrome solid hover step: `#cfd7e3` in dark, `#303f54` in light, distinct from the ivory/midnight `tone-accent-solid` fill, while the ops variant can still re-map it), and the padding values (`button-padding-xs/sm/md/lg`, `field-padding`) are literals, not tokens |

The boundary rule is a **fact** of the tree as of 2026-11-01 (the console
migration): component and page
code consume the **semantic** layer only (`var(--surface-card)`, never
`var(--background-200)`). The operator console migrated first (`admin.html`
reads the semantic layer and the shared utility vocabulary), and the last
page-layer stylesheet (`src/spa/pages.module.css`) followed in the same plan,
so no file outside `src/design-system/` names a primitive palette step any more.
The SSR face landed with the dashboard surface pass (2026-11-01):
`src/dashboard/views.ts` paints from the
semantic and component layers, reading the generated value table rather than a
hand copy of the palette.

`tests/design-system/boundary.test.ts` enforces three things: the **module
import specifier** for TypeScript files under `src/` outside `src/design-system/`
(`@design-system` only); the **token layer** — no consumer file (`.ts`, `.tsx`,
`.css`, `.html`) may name a palette step, with the generated stylesheet as the
single declaration site; and the **theme mechanism** — no file under `src/`,
the module included, may author a `dark:` utility, because the token cascade is
the single sanctioned way to paint a theme face and an authored split bypasses
it (twenty-one utilities had drifted that way by 2026-11-01). Tailwind's
`dark:` is bound with `@custom-variant` to the cascade's own root condition —
`:root:not([data-theme="light"])`, since dark is the attribute's *absence* — so
a `dark:` the text scan cannot see (a runtime-composed class name, a copy-in
upstream component) follows the stored theme rather than the OS. The first two
read source text, so a stylesheet, an HTML shell and an inline `style`
attribute are all in scope. The palette is
therefore droppable: the D14 reduction deleted 62 of the 96 steps the old
stylesheet declared without touching a component face.

## Colors — palette by band rule (D14)

The palette is decided by **bands, not a hand-picked list**. Bands decide the
survivors; survivors decide the palette:

| Band | Rule |
|------|------|
| Surface planes | the neutral solids ladder: `background-100/200/300`, `gray-200` |
| Text | `gray-600` (faint) → `gray-700` (muted) → `gray-900` (secondary) → `gray-1000` (primary) |
| Hairlines | `gray-alpha-400/500` (solid slate/warm stone in v0.8: `#2e3f57` / `#ccc4b3` at 400, `#3d5270` / `#b3aa96` at 500; D14 step names kept) plus the literal subtle edge `border-subtle` |
| Tone background | the family 100 step |
| Tone border | the family 300–400 band |
| Tone foreground | family 700 in dark; 700–800 in light where 700 fails 4.5:1 on the tone background — `green-800` is the one survivor kept for exactly this pair (in Dawn Brass it carries the same `#00654a` as light `green-700`) |
| Tone solid | family 700; light may take the 600 step (`amber-600`) — except the monochrome accent solid (`#ede5d3` / `#13233a`), which is the approved literal CTA fill |
| Chart slot | a closed pair: fill = a per-theme calibrated literal for large-area fills and swatches (six harmonious hues, every one ≥4.01:1 at 2-dp rounding on page, card and inset in v0.8, zero theme-fixed slots), mark = the family 700 step (strictly distinct from every fill in its theme) |

**Survivors (26):** `background-100/200/300`; `gray-200/600/700/900/1000`;
`gray-alpha-400/500`; `brand-600/700`; `blue-700`; `red-100/400/700`;
`amber-100/400/600/700`; `green-100/300/400/700/800`; `purple-700`. The teal
and pink families are gone entirely: their last two steps left with the
chart-vocabulary closure (2026-10-31), which moved
`src/spa/components/charts/charts.css` onto the six closed chart slots (see
the chart split below — so no palette step answers a chart family any more).
In v0.7 `brand-600` carries the monochrome solid hover step (`#c9ced8` dark /
`#34445a` light) and `brand-700` carries the twilight lavender accent
(`#bdb6ee` / `#474889`); the neutral ladder carries midnight navy in dark and
warm alabaster in light; `blue-700` carries the focus role (`#ada3f5` /
`#4f4fa8`), and the brass `star` role lives in `brand-mark-gold` (`#ebcb84` /
`#946a1c`) alone. In v0.8 `gray-alpha-400/500` keep their survivor names but
carry opaque hairline solids (`#2e3f57` / `#ccc4b3` and `#3d5270` / `#b3aa96`),
so `border-default` and `border-strong` paint solid slate or warm stone instead
of ivory or navy alpha washes.

Every removed step recorded the D14 zero-reference search before it left
(`grep -rnF "(--<step>)" src tests scripts` and the declaration-site search
over `tokens.css`, `DESIGN.md` and `src/design-system`, both empty) — an
observation, not an assertion. 62 of the 96 declared steps went that way.

### The D14a transitional live list

**Closed 2026-11-01.** The list was the band rule's escape hatch: a step
dropped by it survived only while a plan that had not run yet still read it,
and it left in the commit that migrated that last consumer.

The last two were `gray-800` and `gray-alpha-200`, read only by
`src/spa/admin.html`'s inline shell. The console migration moved that shell
onto the semantic layer (`text-secondary`, `surface-overlay`, `text-muted`, plus the
shared primitive's own hairline and radius utilities), so both declarations
left the source, the generated stylesheet and this frontmatter in that one
commit. Nothing in the tree names either step now, and `transitionalSteps` in
`src/design-system/tokens/primitives.ts` is empty.

The zero-reference searches recorded at that commit:

```text
$ grep -rnF -e "(--gray-800)" -e "(--gray-alpha-200)" src tests scripts
(no output — no consumer, in code or in tests)

$ grep -rnE -- "--(gray-800|gray-alpha-200)\s*:" src/spa/styles/tokens.css DESIGN.md src/design-system
src/design-system/baseline/reference.html:43: … --gray-700: #8b95a3; --gray-800: #ccd5e1; --gray-900: …
```

The single declaration hit is the committed baseline reference
(`src/design-system/baseline/reference.html`), which captures the palette as it
stood before the reduction and keeps its own dump — it is the document the
system was converged onto, not a declaration the app reads. Neither the token
source, the generated stylesheet, this document nor any consumer names the two
steps any more.

The rule the empty list still states: a step may be added back only together
with a named closing plan, and the generated stylesheet prints that owner above
the declaration. A new consumer of a transitional step is a defect, not a
loophole.

### Composition rule

A semantic colour references a primitive step when its value equals that step
in that theme; otherwise it carries the **approved literal** — never a nearby
step re-snapped to fit. The literals include `surface-recessed`, dark `surface-card`, `surface-shell`, `surface-scrim`,
`border-subtle`, the accent tone faces (`tone-accent-bg`, `tone-accent-border`
and the monochrome `tone-accent-solid`), all chart fills and the brand-mark
tokens. Carve-outs keep the rule honest:

- **Chart fills are all literals in v0.8.** Every `chart-1..6` fill is a per-theme
  calibrated literal, while every `chart-*-mark` stays linked to its family 700
  step — see the chart split section below.
- **`on-brand` is a per-theme label face**, not a palette reference: midnight
  ink `#0b1524` on the ivory dark `tone-accent-solid` (`#ede5d3`) and warm
  white `#faf7f0` on the midnight light `tone-accent-solid` (`#13233a`). Its
  sibling `on-danger-solid` is the label on `tone-danger-solid` — `#0b1524` in
  dark (on light red `#ff8f9c`) and `#faf7f0` in light (on deep red `#a82239`).
- **`brand-mark-navy` and `brand-mark-gold` are per-theme brand assets**:
  `#111d2f` and `#ebcb84` in dark, `#0b1524` and `#946a1c` in light, so the
  brand mark keeps its navy-and-brass identity without a literal hex in
  component code. Brass is confined to this mark: `brand-mark-gold` is never
  general warn or accent UI text.
- **The primary CTA is a pure monochrome solid**: `tone-accent-solid` carries
  `#ede5d3` (ivory) in dark and `#13233a` (midnight) in light with no brass
  border (`button-primary-border` equals the fill), while `tone-accent-fg` /
  `tone-accent-border` / `tone-accent-bg` carry the twilight lavender accent
  (`#bdb6ee` / `#5a548c` / `#24213f` dark, `#474889` / `#b9b6e0` / `#ecebf7`
  light).

## The semantic vocabulary

### Surfaces

- `surface-recessed` — the sunken well plane (code wells, finding `fix` wells,
  `ScoreGateBar` gate tracks): dark `#08101c`, light `#eae4d8`. In dark it drops
  below `surface-page` (`#0b1524`) for deep-cut wells; in light it is a warm
  recessed stone reserved for sunken wells and tracks, distinct from the page
  canvas and the brighter `#fffdf8` card plane.
- `surface-page` (the canvas: dark `#0b1524`, light `#f6f3ec`) →
  `surface-shell` (sidebar and topbar band: dark `#111d2f`, light `#efeae0`).
- `surface-card` (bounded data/chart cards, summary cards: dark `#111d2f` on
  the shell slate, light `#fffdf8`) and `surface-raised` (popovers, `⌘K` panel,
  floating rows: dark `#17263b`, light `#fffdf8`). Dark cards deliberately share
  the shell slate so bounded blocks read by their hairline, radius and content
  rather than a milky elevated wash; `surface-overlay` (secondary hover and
  overlay step: dark `#20324b`, light `#ece7dc`) stays distinct from both
  `surface-card` and `surface-raised` so hover and overlay states remain visible.
- `surface-inset` — inner input wells, secondary capsules and quiet rows: dark
  `#1e2e45`, light `#e3ddd0`.

Container grammar (Goal Contract §3.3): unframed Atelier hairline sections are
the default for top-level groups; settings pages are the exception — every
logical settings group renders inside one `SettingsCard` (`surface-card` +
`1px solid border-subtle` + container radius, see [SettingsCard](#settingscard)),
stacked at `spacing-4`. Bordered frames are also used for data charts, code
wells, summary cards, dialogs and onboarding cards — never stacked two or three
bordered frames deep.

`surface-scrim` is not a plane but the veil under an overlay: a midnight navy veil
(`#0b1524ad`) in dark and a midnight-navy-tinted veil (`#13233a52`) in light. It is one
of the few tokens that darkens in both themes, because a scrim must darken what
sits behind it — a light veil would erase light's hairline-drawn cards and give
the raised card above it no separation. One name, two values; overlays read it,
never a literal.

### Borders

`border-subtle` (dividers inside a surface: dark `#1f3046`, light `#ddd6c7`) →
`border-default` (the standard hairline: dark `#2e3f57`, light `#ccc4b3`) →
`border-strong` (emphasis edges: dark `#3d5270`,
light `#b3aa96`). In v0.8 all three are **opaque solid steps**, never alpha
washes: dark hairlines are solid midnight slate that stay crisp on `#111d2f`
cards without the milky haze of ivory alpha, and light hairlines are solid warm
stone (`#ddd6c7` → `#ccc4b3` → `#b3aa96`) on warm alabaster planes. `border-default`
and `border-strong` still reference `gray-alpha-400/500`, whose D14 survivor
names are kept even though their values are now opaque solids.

### Text ladder

`text-primary` → `text-secondary` → `text-muted` → `text-faint`. Faint is the
quietest step of the ladder (timestamps, placeholders, disabled labels) and
meets WCAG AA ≥4.5:1 in both themes on `surface-card` (6.18 dark, 6.19 light),
`surface-page` (6.60 / 5.88) and `surface-inset` (5.45 / 4.79) — see Appendix A.
In Dawn Brass `text-muted` resolves to `gray-700` and `text-faint` to
`gray-600` in both themes, so the last two steps stay distinct by value as well
as hierarchy. Body copy remains primary or secondary by hierarchy, not by
contrast rescue.

### Tone × strength

State is a tone, not a component: `tone-{neutral,accent,success,warn,danger}`
in three strengths — **quiet** (tint withheld; edge and label carry the
meaning), **soft** (the tinted pill: `-{bg}` fill, `-{border}` edge, `-{fg}`
label), **solid** (the `-{solid}` fill with a `surface-page` label; the accent
solid's real label is `on-brand`). The label on a solid is the page ink
because a tone fg is chosen to sit on its tint, not on its own solid step.
There is deliberately **no second badge or notice component set** beside the
tone system — a notice is the soft strength of its tone at `copy-14`; a status
pill is the tone system at `label-12` on the pill radius. The accent tone
doubles as the brand surface: its `-fg` / `-border` / `-bg` carry the twilight
lavender accent (`#bdb6ee` / `#5a548c` / `#24213f` dark, `#474889` / `#b9b6e0` /
`#ecebf7` light), while its `-solid` is the **monochrome primary-action fill**
— ivory `#ede5d3` in dark, midnight `#13233a` in light — labelled with
`on-brand` and carrying no brass edge.

### focus-ring

Links and keyboard focus resolve to `focus-ring` = `blue-700` in **both**
themes — `#ada3f5` in dark and `#4f4fa8` in light, a twilight periwinkle on the
`blue-700` channel. The standing repo contract keeps the brand accent off every
focus face; `focus-ring` stays dedicated to links and keyboard focus.
The two-layer focus halo is composed from `focus-ring` + the surface the
control sits on (`0 0 0 2px <surface>, 0 0 0 4px var(--focus-ring)`), so no
shadow token is needed for it.

### The chart split (fill vs mark)

`chart-{1..6}` is the **fill** face — used by both the large-area bar/area
paint and the legend swatch so the legend always matches the bars.
`chart-{1..6}-mark` is the family 700 **mark** face declared in the token
layer for future emphasis or stroke faces, not the current legend swatch.

In v0.8 all twelve chart fills are per-theme calibrated **literals** — zero
theme-fixed slots (dark and light `chart-1..6` differ in all six slots) and
zero links to `brand-600` or other palette steps on fills, so a palette step
retune never moves a chart series. Marks stay linked to family 700.

| Slot | Dark fill | Light fill | Semantic role |
|------|-----------|------------|---------------|
| `chart-1` | `#b8b1eb` | `#3d3f7d` | primary series / estimated cost (USD) / input tokens — twilight lavender / deep indigo |
| `chart-2` | `#52cfa3` | `#0f7256` | pass / cache read / resolved — mint emerald |
| `chart-3` | `#ebb065` | `#9a5b08` | suggest-fix / output tokens / findings — warm amber ochre |
| `chart-4` | `#f07b8a` | `#b92b43` | must-fix / high severity — restrained coral rose (`#e63946` alarm red retired) |
| `chart-5` | `#7aa2f7` | `#2e5fa8` | review count / cache write — periwinkle blue |
| `chart-6` | `#b794f4` | `#5b3e96` | nit / optional improvement — soft violet |

Rationale: v0.7's fills (grey `brand-600` `#c9ced8` for dark `chart-1`, harsh
signal red `#e63946` for `chart-4` in both themes) read either as uncoloured
chrome or as an alarming error wall on a cost chart. v0.8 gives `chart-1` the
twilight lavender family (and insights `costSeries` moves to `slot: 1`), retunes
`chart-4` to a restrained coral rose that still reads as the highest-severity
slot beside amber `chart-3`, and spaces all six hues so adjacent series stay
separable without neon saturation.

Every fill is strictly distinct from **every** `chart-{1..6}-mark` in its theme
(not merely from its own slot's mark). The gate's `fills → surfaces` link
(`CHART_PAIRS`, `CHART_CONTRAST_MIN` = 3) measures every one of the six fills on
`surface-page`, `surface-card` and `surface-inset` in **both** themes (36
pairings). On top of that 3:1 gate bar, v0.8 holds all 36 pairings at **≥4.01:1
(2-dp rounded)** — the tightest pair is light `chart-3` on `surface-inset` at
4.006:1 (4.01 at 2 dp), comfortably above WCAG 1.4.11's 3:1 non-text floor.

## The ops surface variant (D15)

"Plainer" for the operator console is one re-map, not a second system:
`data-surface="ops"` on the **admin document root** (the root, not a page
wrapper, so Radix portals — flag-confirm dialog, dropdowns, tooltips —
inherit it) re-maps a closed set of tokens to neutral emphasis:

| Base token | Ops value |
|------------|-----------|
| `tone-accent-bg` / `-border` / `-fg` / `-solid` | the `tone-neutral-*` equivalents |
| `button-primary-bg` | `tone-neutral-bg` |
| `button-primary-fg` | `text-primary` |
| `button-primary-border` | `border-strong` |
| `button-primary-hover-bg` | `surface-overlay` (a derived neutral step distinct from card and inset, so no accent leaks back through the hover) |

Every value is a reference to a token that already exists — a literal here
would be a new colour, which D15 forbids. The whole accent tone is withheld,
not individual steps; admin code may not reference `tone-accent-*` or brand
step names, and the generated `:root[data-surface="ops"]` block is asserted
by test. Requesting the accent *tone* is not naming a token: `StatusBadge
tone="accent"` stays a legal call-site request, and this re-map is what
withholds the paint.

## Control heights, rows and radii

Four named control heights — `control-h-xs` 24px, `control-h-sm` 26px,
`control-h-md` 30px, `control-h-lg` 38px — a `tab-h` 36px tab strip height,
and two row heights — `row-h-compact` 34px, `row-h-comfort` 40px. A control
picks a height token, never a raw number.

Radius is two tiers (AD-574): `radius-control` 6px — **the control tier**
(buttons, inputs, selects, tab triggers, menu items; the user-directly-manipulated
face) — and `radius-container` 10px — **the container tier** (cards, dialogs,
popovers, panels), always exactly +4px above the control tier so nesting reads
as deliberate. `radius-pill` (9999px) stays pill-only for badges, avatars and
spinners, while the orbit-notch grammar paints capsule `999px` chrome on
buttons, inputs, pickers, segmented switches and feedback pills. No `--r2`,
`--r1` or `--r3` alias exists; the shadcn bridge maps `--radius-lg`/`--radius-xl`
onto the container tier so copy-in faces land without hand edits. Micro inner
corners (checkbox checks, nested chips) are documented exceptions inside
controls.

## Light theme — a first-class face

Light gets its own acceptance pass (compass D8), and it earns it — the faces
that differ by more than value:

- **The primary CTA inverts to midnight navy**: `tone-accent-solid` is
  `#13233a` in light (a literal, not the dark ivory) with the `on-brand` label
  `#faf7f0` — 14.77:1. In dark the same pair is ivory `#ede5d3` with midnight
  ink `#0b1524` — 14.60:1. `button-primary-border` duplicates the fill in both
  themes, so no brass edge appears.
- **`tone-accent-fg` deepens to `brand-700` light `#474889`** on the lavender
  `#ecebf7` tint (6.96:1), while light `brand-600` is `#34445a` for the
  primary hover step.
- **`tone-success-fg` takes `green-800`** (`#00654a`, the same value as light
  `green-700` in Dawn Brass) on the `#e0f5ec` success tint (6.23:1).
- **`tone-warn-solid` takes `amber-600`** (`#764e00`, the same value as light
  `amber-700`) and light `tone-danger-solid` is `red-700` `#a82239`; every
  tone solid clears 4.5:1 against `surface-page` in both themes, and the
  accent solid is labelled with `on-brand` (see Appendix A).
- **`surface-card` lifts off the page**: light `surface-page` is warm alabaster
  `#f6f3ec`, `surface-card` / `surface-raised` are `#fffdf8`, `surface-overlay`
  is the derived elevation/hover step `#ece7dc`, `surface-shell` is `#efeae0`,
  `surface-recessed` is the sunken well plane `#eae4d8`, and `surface-inset` is
  `#e3ddd0`. A card reads by its hairline, radius and brighter fill rather than
  by elevation.
- **Brand mark tokens follow the theme**: `brand-mark-navy` is `#0b1524` and
  `brand-mark-gold` is `#946a1c` in light (dark `#111d2f` / `#ebcb84`),
  keeping brass confined to the star mark.
- **Charts**: light fills are deep, ink-rich literals (`#3d3f7d`, `#0f7256`,
  `#9a5b08`, `#b92b43`, `#2e5fa8`, `#5b3e96`) calibrated for pale warm planes,
  so every fill clears ≥4.01:1 (2-dp rounded) on page, card and inset and none
  shares a colour with a mark (see the chart split above).

## Typography

Frontmatter `typography:` is the SSOT. The canonical authoring vocabulary is
the **8 non-overlapping type roles**; each carries `family`, `size`, `line`
and `tracking` only, never a `-weight` slot (weights `400`/`500`/`600` are
applied through utilities at the call site):

| Role | Family | Size / Line | Tracking | Usage |
|------|--------|-------------|----------|-------|
| `typo-display-24` | `font-display` | `24px / 30px` | `-0.02em` | page titles, detail title |
| `typo-title-16` | `font-sans` | `16px / 24px` | `-0.01em` | section headers, decision brief headline, brand name |
| `typo-body-14` | `font-sans` | `14px / 21px` | `0` | PR titles, body prose, finding titles, primary buttons |
| `typo-dense-13` | `font-sans` | `13px / 18px` | `0` | controls, filter tabs, dense row signals, nav items |
| `typo-meta-12` | `font-sans` | `12px / 16px` | `0` | metadata, table headers (normal case), badges, legends |
| `typo-micro-11` | `font-sans` | `11px / 14px` | `0.02em` | keycaps, micro plan tag, wordmark subtitle |
| `typo-numeral-28` | `font-display` | `28px / 30px` | `-0.02em` | insights KPI values, detail score numeral |
| `typo-mono-12` | `font-mono` | `12px / 18px` | `0` | `#PR`, commit SHA, rounds, file paths, tabular counts |

`font-sans` is the system UI Latin+CJK stack (`system-ui, -apple-system,
BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB",
"Microsoft YaHei", "Noto Sans CJK SC", sans-serif`). `font-display` leads with
the self-hosted **Outfit** latin variable woff2
(`src/spa/assets/fonts/outfit-latin-variable.woff2`, 32,292 bytes, weights
100–900, SIL OFL 1.1, `fonts.css` header) followed by `"Avenir Next"` and the
system CJK fallbacks, and is reserved for display and numeral roles. `font-mono`
prefers `JetBrains Mono` from the system stack and falls back to
`"SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` — no
JetBrains Mono binary is bundled. `@font-face` keeps `font-display: swap` and
a unicode-range that excludes CJK codepoints, so zh text falls back to the
system CJK entries of `--font-sans` with zero external fetches.

**Legacy aliases (deprecated).** `heading-32/24/20/16`, `label-14/13/12/11`,
`copy-16/14/13`, `button-14/13/12` and `mono-13` remain declared with their
current family/size/weight/line/tracking values as deprecated compatibility
aliases while Track 2/3 pages migrate to the eight canonical roles; `copy-13`
remains the SPA `body` default until that migration completes. They are retired
when no consumer names them.

Dashboard numerals: `font-variant-numeric: tabular-nums` on counts, ids, and
any column of figures a user might scan or compare.

## Spacing & Layout

Frontmatter `spacing:` is the SSOT (base 4px, 9 numbered steps).

Rhythm:

- Small inside a group: `spacing-2`–`spacing-3` (8–12px).
- Medium between related groups: `spacing-4` (16px).
- Large between sections: `spacing-8`+ (32px+).

Card padding: `spacing-6` (24px) default; `spacing-4` (16px) compact;
`spacing-8` (32px) hero. Page gutter: `spacing-6`. Content max-width 960px
on stacked pages; full-bleed shell + inner max-width on the SPA layout.

The SPA measures the inner content column by task, centred with
`mx-auto w-full` (below the measure the column fills the available width):
list and insights faces take `1280px`, the detail reading sheet `880px`,
settings/config faces `800–960px` (960px) and onboarding `560–720px` (720px).
The former global 1080px cap is retired.

## Breakpoints

| Token | Min width | Layout |
|-------|-----------|--------|
| `sm` | 640px | Single column; sections stack; full-width cards |
| `md` | 768px | Two-column cards; table still stacks to cards if needed |
| `lg` | 900px | Shell with sidebar + main; three-column section grids |
| `xl` | 1280px | Wide console; optional extra gutter |

Manifest SSR views stay single column at every width. Breakpoints are
body-only by the spec: they reach the document through the layout rules
above, and the source declares them as `breakpoint-*` primitives.

## Elevation

Tonal surfaces first, shadows second. Dark definition comes from surface
steps + hairlines; shadows are quiet cool-slate tints, never pure black.
Light shadows tint with the `#101928` base. Elevation marks an overlay, not a
container: content on a page is defined by its surface step and hairline.
The values below are the r3 baseline's (the v0.3 pair in this document was
superseded by the fixture in v0.5).

| Token | Dark | Light | Use |
|-------|------|-------|-----|
| `shadow-card` | `0 1px 2px #02061766, 0 2px 8px #02061733` | `0 1px 2px #10192814, 0 2px 8px #1019280f` | hand-drawn SSR boxes only; the component card carries none |
| `shadow-pop` | `0 8px 24px #02061799, 0 2px 6px #02061766` | `0 8px 24px #1019281f, 0 2px 6px #10192814` | popovers, dropdowns, dialogs, toasts |

Pair each elevation with the container radius tier. Never stack `shadow-pop`
on nested surfaces.

## Motion

Motion clarifies change, never decorates. Zero dependencies; CSS
transitions/keyframes only.

| Token | Value | Use |
|-------|-------|-----|
| `duration-fast` | 120ms | press / micro feedback (`:active` scale) |
| `duration-base` | 160ms | hover / focus color, border, shadow transitions |
| `duration-slow` | 240ms | entrances, popovers, overlays (transform/opacity) |
| `ease-out` | `cubic-bezier(0.22, 1, 0.36, 1)` | entrances and anything that decelerates |
| `ease-in-out` | `cubic-bezier(0.65, 0, 0.35, 1)` | symmetric state transitions |

Discipline:

- Entrance animations are **not currently active**: the `animate-in/out`
  classes copied from shadcn/ui emit no CSS in Tailwind 4 core (that plugin
  family lives in `tw-animate-css`, deliberately not a dependency), so those
  surfaces appear/disappear instantly. A future motion pass must be
  zero-dependency keyframes consuming `duration-slow` with a
  `prefers-reduced-motion` guard.
- Movement-type animation animates `transform` / `opacity` only.
- Color / border / shadow transitions consume the duration + ease tokens —
  no raw ms or cubic-bezier literals in component sources.
- `prefers-reduced-motion: reduce` folds **everything**: the stylesheet drops
  all three durations to 1ms, so entrances render their end state and
  transitions become immediate.
- Entrances trigger via IntersectionObserver; never a `window` scroll
  listener. No infinite loops except semantic state indicators (spinners).

## Orbit-notch (r6)

`src/spa/styles/shadcn-theme.css` owns the full-system **orbit-notch** optical
rim grammar; every T1-owned source carries zero vertical left/right edge
highlight bars.

1. **Rest** — calm hairlines plus a transparent `1px` border reserve on
   borderless interactive elements, so hover never shifts layout.
2. **Whisper orbital hover** — a `1px` `conic-gradient` rim (`42–54%` brass
   `brand-mark-gold` flowing into `34–46%` lavender `tone-accent-fg` across the
   border box) on nav items, buttons, inputs, pickers, palette items, checkboxes
   and toggles; row hover suppresses the adjacent divider hairlines. On the
   desktop expanded sidebar (`@media (min-width: 851px)`), nav hover shares the
   open-right `18px 0 0 18px` (`border-right: 0`) silhouette and arc angle
   (`--orbit-rim-nav-tab` / `--orbit-fill-nav-tab`) fading seamlessly to opaque
   `surface-shell` at calmer contrast than the active `surface-page` tab; the
   collapsed rail and mobile drawer share the closed `999px` pill silhouette.
3. **Active / focus** — the desktop expanded sidebar renders a fused
   concave-fillet tab that erases the shell seam (`margin-right: -1px` with
   radial fillets), scoped strictly inside `@media (min-width: 851px)`. The
   collapsed rail and the mobile drawer (outside the media block) keep the
   closed `999px` orbit pill fallback. Capsule `999px` chrome covers topbar
   controls, buttons, inputs, pickers, segmented switches and feedback pills;
   line tabs carry a `bottom: 0` brass-to-lavender gradient indicator; expanded
   cards take an orbital rim; a unified `:focus-visible` ring paints on
   `focus-ring` and suppresses the inner rectangular outline on field inputs.

`@media (prefers-reduced-motion: reduce)` disables every orbit transition.
The ticket-stub semicircular notch pattern is exported as `.orbit-ticket-notch`
with `--ticket-notch-*` tokens and reserved for Track 2 focused queue rows and
the P6 override callout; T1 shell chrome never applies it.

## Components

Component tokens live in frontmatter `components:` and reference
`{colors.X}` (the dark default; values follow the active theme through the
var chain). The generated component layer (`--button-*`, `--field-*`,
`--card-*`) is composed from the semantic layer, never from a primitive and
never from a literal — the frontmatter entries below restate it in the
variant shape this file's schema uses.

### Button

Variants: `button-primary` (monochrome solid `tone-accent-solid` + `on-brand`
label — ivory `#ede5d3` on `#0b1524` in dark, midnight `#13233a` on `#faf7f0`
in light; hover is the `brand-600` step `#c9ced8` dark / `#34445a` light — and
`border` duplicates the fill so the ops variant can change the edge alone),
`button-secondary` (raised surface + default hairline edge, distinct from
`surface-card` containers, rendered through `--button-secondary-bg` /
`--button-secondary-border`), `button-ghost`
(muted label, no fill), `button-danger` (the danger tone's soft faces),
`button-disabled` (inset fill + faint label + `not-allowed`; a disabled
placeholder must never look like a clickable primary). Sizes ride the height
tokens: default `md` 30px (`button-13` label, `0 12px`), `button-lg` 38px
(`button-13` label, `0 16px`) — the login CTA face — `button-sm` 26px
(`button-12` label, `0 9px`) — the SPA `ui/button` `size="sm"` face — and
`button-xs` 24px (`button-12` label, `0 8px`) — the SPA `size="xs"` ghost
face, the in-row action. The SSR dashboard's 26px header face reads the same
size tokens (`button-height-sm`, `button-padding-sm`, `button-radius`).

**States** (all enabled variants): hover steps the fill one plane
(primary → `brand-600`, secondary → `surface-overlay`); active holds;
disabled takes `button-disabled` with `cursor: not-allowed`;
focus-visible wears the two-layer halo (`focus-ring` + the sitting surface).
Transitions on color/border/shadow consume `duration-base` + `ease-in-out`;
press feedback uses `duration-fast`.

**Save-outcome face** (the SPA primitive's one extra prop, `status`):
`loading` renders a leading spinner glyph and sets `aria-busy` — the
motion folds under `prefers-reduced-motion` while the glyph still reads —
`success` a leading check, `error` a leading alert. The glyphs are
decorative (`aria-hidden`; the label and the card's live region carry the
announcement) and `data-status` exposes the face for tests. The outcome
copy never duplicates onto the button: a success keeps its sentence beside
the button as assistive text in a live region, and an error keeps the
persistent Notice face below the row.

### Input

`field-*` in the component layer (`input` here): page fill, primary text,
`border-default` edge, `text-faint` placeholder, `button-13`, control radius,
30px, `0 10px`. Mobile keeps a 16px base font to prevent iOS zoom, stepping to
13px at `md`. States: hover holds the edge; focus wears `focus-ring` in
the two-layer halo; error takes the danger tone's border + a `copy-14`
message below; disabled takes the inset face.

### Card

`surface-card` fill, `border-default` hairline, container radius, `spacing-4`
(16px) padding, and **no elevation**: a hairline plus the surface step carries
the definition, so a card sitting on a page never lifts off it. The border
colour is always named — preflight leaves `border-color` at `currentColor`, so
a width-only border would paint the hairline in the text colour. Tier wrappers
(`SectionCard`) vary the hairline strength (emphasis vs standard) rather than
the elevation, and never invent a third radius.

### SettingsCard

`SettingsCard` (`src/design-system/patterns/settings-card.tsx`, exported from
`@design-system`) is the unified `.pn` settings surface shared by every
workspace settings tab and single-repository settings:
`surface-card` fill, 1px `border-subtle` hairline (danger tone:
`tone-danger-border` with a danger-tinted header band and danger title), and
container radius. The header band is `px-5 py-3.5` with a bottom hairline and
carries the title (`label-14` semibold), an optional subtitle (`label-12` in
`text-muted`), an optional inline badge and an optional trailing action. The
body is `px-5 py-4` (`max-sm:px-3.5 max-sm:py-3.5`) or `p-0` when `flush` for
edge-to-edge `DataTable` / `SettingsRow` lists; `SettingsRow` rows keep their
own `px-5 py-3.5` inset and bottom hairline, and a `DataTable` inside a flush
card drops its own border and radius (`bare`). A settings page never mixes
`FlowSection`, `GroupCard`/`ListRow` and `SettingsCard`: each logical group is
one `SettingsCard` stacked at `gap-4`.

### InsetWell

`InsetWell` and `InsetWellRow` (`src/design-system/patterns/inset-well.tsx`,
exported from `@design-system`) are the canonical resting sub-panel sitting
inside a `surface-card` container or dialog so nested lists, rosters, picker
groups and empty/upgrade notices stay clearly bounded without hover. The well
paints `surface-page` with a `1px` `border-default` hairline on the control
radius (`6px`) in three variants: `list` (`divide-y` with `border-subtle` and
`overflow-hidden`), `dashed` (`border-dashed`, centered notice slot) and
`plain` (`p-4` block). `InsetWellRow` supplies `default` (`px-4 py-3.5`) or
`compact` (`px-3.5 py-2.5`) padding with contained `surface-inset` hover.

### ReviewHistoryRow

A PR-detail review-history `<li>` uses `px-4 py-3.5` padding and two lines. Line
1 holds the round chip, the verdict `StatusBadge` and the severity counts in a
`gap-x-2` flex row — counts are never glued with `·`. Line 2 holds the commit
SHA link, the deduplicated model attribution (strip a synthetic `b<N>-` prefix
and collapse equal model/provider pairs) and the duration, separated by `·`.
The right side holds the score chip and a right-aligned relative timestamp
(`text-right`; no fixed width and no centering).

### Inline Shared badge

Shared bots carry one soft accent `StatusBadge` (`tone="accent"
strength="soft"`, label `共享` / `Shared`) inline beside the bot name on the bot
list and the per-bot efficiency table. There is no `Sharing` column, no raw
`bot_scope` line and no `Not shared` tag; archived and lock badges sit inline
beside the name.

### List page

`PageHeader` carries the page title. Descriptions are Default-Omit: a
`description`, `subtitle` or `emptyDescription` is omitted unless it states one
of five non-obvious facts — irreversible consequence, permission/read-only
boundary, inheritance/activation rule, timezone/unit scope, or action
prerequisite/URL stability — and copy never references hidden or retired
controls or out-of-plan capabilities. An optional compact inline metric chip
may sit beside the title, and the body is a list, table or Groups — never a
stat panel. A list page does not render `StatGrid`/`StatCard` or `MetricBand`,
and does not hand-spell a page title outside `PageHeader`.

Grouped tables put each group count inline beside its group title with
`TableGroupRow`; a count is never a trailing right-aligned span across value
columns (`justify-between`). When a column or list heading states a uniform
unit such as Credits, the header carries `(Credits)` once and cells show pure
values; accessible labels (`title`, `sr-only`, `aria-label`) preserve the full
unit and unlimited/own-bot semantics.

Long lists use Plan 1's shared `LongListPagination` and follow
[Long lists and pagination](#long-lists-and-pagination); the billing ledger's
rows follow [Ledger rows](#ledger-rows).

The confirmed prototype baseline for the list, settings-row and subscription
faces is
[`src/design-system/prototypes/console-ux-unification.html`](src/design-system/prototypes/console-ux-unification.html)
(rev-5, tracked byte-identical to the retained baseline record); it is design
context, not a shipped component.

### Settings-row page

`PageHeader` plus tabs or sections; every logical group renders inside a
`SettingsCard`. Simple scalar values use `SettingsRow`;
complex forms use one dirty-state primary `保存`/`Save` per section and viewport
with `取消`/`Cancel`, disabled until the draft changes and preserving the draft
on cancel or failed save. Allowed save-button values are exactly `保存`,
`保存中…`, `Save` and `Saving…`. Danger actions stay isolated in their own
bordered section with the existing typed confirmation. The row states and the
separate admin Runtime cards are specified in
[Settings rows and commercial faces](#settings-rows-and-commercial-faces).

### Subscription and usage page

The workspace settings page is a tabbed settings-row page whose tab set follows
the live membership plan: SaaS Free and metered plans get three tabs — Plan &
Usage, Billing, Configuration — `unlimited` hides Billing, and self-hosted
shows Review usage and Configuration only. The active tab is URL-synced through
`?tab=`, and each tab mounts on its first selection, so opening the page runs
no hidden tab's reads.

- **Plan & Usage** keeps the one adaptive commercial view: plan hero/status,
  allowance progress, shared/own breakdown and subscription controls
  (`WorkspacePlanUsage`, see
  [Settings rows and commercial faces](#settings-rows-and-commercial-faces)).
  It shows no records.
- **Billing** (`WorkspaceBillingTab`) is the lazy records tab: exactly two
  SettingsCards — Credit lots, then Credit ledger — each a `LongListPagination`
  load-more list over a keyset route. Lots carry a status filter and a status
  `StatusBadge`; ledger rows follow [Ledger rows](#ledger-rows); both follow
  [Long lists and pagination](#long-lists-and-pagination).

Records are never a collapsed panel, and they live only in the Billing tab of a
plan that has one. Copy never exposes internal terms (RP, quota versions, raw
enum identifiers); Unlimited and self-hosted render no Billing tab, Unlimited
omits Credits, allowance, period and subscription controls, and self-hosted's
Review usage renders only the own-bot review count.

### Entity-detail page

`PageHeader` plus a summary or `MetricBand` where appropriate, then tabs,
sections and related lists. Related lists follow the
[List page](#list-page) grammar and use `LongListPagination` when long; the
detail header never grows a duplicate navigation header. The pull-request
detail face keeps its `record-detail` pattern face below.

### Composition primitives

Three presentational primitives are the sanctioned spelling for a dashboard
page's header, table and status pill: `PageHeader`, `DataTable` and
`StatusBadge`. They render from props only — no hooks, no fetch — and resolve
no copy: the page passes its `t()` results in.

**Rule.** Pages compose from these primitives (plus `SectionCard` /
`SectionCardTitle`) and one of the four page prototypes — List page,
Settings-row page, Subscription and usage page or Entity-detail page — so every
page starts from a `PageHeader` and never re-introduces a stat panel.
Re-spelling a primitive's class chain in a page is the duplication this layer
exists to prevent; a page whose shape genuinely differs is reported, not
absorbed by a page-specific prop.

**The fixed type scale** — `heading-24` (page title), `heading-16` (section
titles), `label-14` (`SettingsCard` and `Card` titles semibold), `label-13`
(body/control labels, tabs, settings rows), `label-12` (muted micro labels),
`label-11` (badges and table headers); `copy-13` is the body default and no
surface drops below `label-11`.

**The three spacing steps** — `spacing-6` (24px) between a page's blocks,
`spacing-4` (16px) between related groups, `spacing-3` (12px) inside a header
column. Tighter gaps inside one primitive are that primitive's own
micro-rhythm, not a page-level choice.

**StatusBadge** maps its `tone` prop onto the tone system and now defaults to
the **bare** strength: icon + word + tone foreground (`tone-*-fg`), with no
pill fill and no pill radius. `soft` (tone `-bg`/`-border`/`-fg` at pill
radius) is reserved for `must-fix` severity and the detail hero `blocked`
verdict; `quiet` and `solid` remain available as explicit strengths. The
caller passes the label and owns what a status means; `brand` is an accent
surface, never an alert.

**Documented gaps.** Two remain, and this iteration closed neither: the
outside-card section heading was closed before it, by the r3 shell pass.
`FlowSection` owns that heading — it stacks the `heading-16` title and its
optional `label-12` subtitle vertically (`flex-col gap-1`) above the section
body — and `WorkspaceSetupPage` composes it, spelling no heading typography of
its own (`tests/spa/workspace-setup-page.test.ts` pins it), so the entry
claiming the page spells the chain by hand is gone. `MembersPage` still
spells its own pending-invitations section heading by hand, but not on the
`heading-16` chain: `font-medium text-base` is the same 16px size at weight
500 and Tailwind's 1.5 line height, where the chain is 600 at 1.4. `LoginPage`
keeps its centred `heading-32` hero, hand-spelled on `CardTitle`: the rare hero
step, not a page title, and no primitive owns it.

### Long lists and pagination

`src/spa/components/LongListPagination.tsx` is the single shared long-list
shell and the only pager in the SPA: no second pager, no infinite-scroll
listener, no hook that owns request or cursor state. The caller owns the
request state and passes the active mode's props; the component fetches
nothing.

- **Header outside the list.** The page header and toolbar (filters, search,
  actions) sit outside the list container, never inside the scrolling rows.
- **Mode choice.** Load-more is for append-oriented activity feeds — the
  Credit lots and the Credit ledger — where the user keeps their place in a
  growing history. Paged previous/next is for navigable server tables with a
  known total.
  A page picks one mode per list; a mode switch is not a per-row affordance.
- **One control cluster.** Controls sit in one `nav` below the rows, never
  above them and never duplicated top and bottom. Controls are native
  `<button>` elements: load-more is a single `加载更多` / `Load more`
  button; paged mode is previous/next buttons around a clamped
  `page / pageCount` indicator with `pageCount = max(1, ceil(total / pageSize))`.
- **Six states.** Initial loading, ready, loading-more (or page-loading),
  empty, error with retry, and end. Initial loading and empty replace the
  rows; loading-more keeps the loaded rows and disables only the append
  action; end reads `没有更多了` / `No more items`; a paged navigation
  failure keeps the current page and disables navigation until retry or
  success; an error keeps already-loaded items, shows the message plus a
  retry action, and a load-more retry repeats the same cursor. There is no
  automatic fetch and no failure that silently drops rows.
- **Row rhythm and tokens.** Row hairlines and the existing vocabulary only:
  `spacing-3` inside a row, `spacing-4` between groups, existing type and
  color tokens. No new component tokens; reduced motion is respected through
  the existing motion tokens.
- **Keyboard, focus and live region.** The caller retains semantic
  list/table markup (`ul`/`ol`/`table`) around the rendered rows. The
  container carries `aria-busy` for the active load; a polite live
  `role="status"` announces loading, the loaded count or page range, the end
  state and errors. Focus stays on the triggering control after a response;
  on failure it moves to the retry control. Controls are reachable and
  operable by keyboard with the existing `focus-ring`.

### Pattern faces

Faces composed from the vocabulary above and the four page prototypes; they
own no component tokens of their own beyond what the component layer already
declares. List and paging faces live in
[Long lists and pagination](#long-lists-and-pagination) and
[Ledger rows](#ledger-rows) — the list and subscription prototypes link there
instead of restating them — and the settings/commercial faces live in
[Settings rows and commercial faces](#settings-rows-and-commercial-faces):

- **Table** — container radius + hairline shell; header row `row-h-compact`
  (34px) at `label-11`; cells `copy-13`; data rows `row-h-comfort` (40px);
  row hairline
  `border-subtle`; row hover `surface-inset`. Tabular figures on numeric
  columns. A row may expand to a details row: `DataTable` takes an opt-in
  `details` renderer plus `expandedKey`, and the open row is followed by
  one row whose single cell spans every column — a plain cell the toggle's
  `aria-controls` names while it is open, holding no interactive content;
  the toggle that opened it is the way back. The page owns which row is
  open — the primitive stays hook-free — and a caller passing neither prop
  renders the plain table, byte-identical, with no second row.
- **Sidebar / console chrome** — `surface-shell` band, `border-default`
  hairline, `dense-13` labels, live IA two groups (审查 / 配置), six items and
  the footer `平台运营`. Active item: on the desktop expanded rail
  (`@media (min-width: 851px)`) the fused concave-fillet orbit-notch tab
  erases the seam; the collapsed rail and mobile drawer keep the closed
  `999px` orbit pill. No vertical edge marker exists; expanded desktop hover
  shares the open-right `18px` whisper arc (`--orbit-rim-nav-tab` /
  `--orbit-fill-nav-tab`, fading to `surface-shell`), collapsed/mobile hover
  shares the `999px` pill rim, and muted meta uses `text-secondary`.
- **Tabs** — two faces, one component, chosen by `variant` at the
  consumption site: the **page-level line tab** (full-width list over a
  bottom hairline, `label-13` triggers, 36px `tab-h` bar, active =
  `text-primary` + 2px underline) and the **embedded segmented pill**
  (`surface-inset` strip, 36px `tab-h` bar, `label-13` triggers on the
  control radius, active segment = `surface-card` fill + `text-primary`). Page IA navigates with
  the line face; intra-card segmentation keeps the pill; a face never mixes
  the two vocabularies.
- **Notice** — the soft strength of its tone at `copy-14`, control radius,
  `spacing-4` padding. Always state what happened and what to do next on
  error. A success notice on the op-outcome channel expires on its own after
  ~3s; `warn` and `error` persist until the next op replaces them.
- **field-row** — one labelled control plus the action that submits it, on a
  single line: the control stack (`label-14`, 6px, then the control) and the
  `button-md` action share a `flex-wrap items-end spacing-2` row, so
  `items-end` lands the button's bottom edge on the **control's** bottom edge.
  A help or range line under the field (12px, `text-muted`) therefore sits
  **outside** the stack, below the row — inside it, `items-end` aligns the
  button to that line instead and the row reads visibly crooked. The button
  never takes a hand-tuned margin to compensate, and the row wraps as a whole
  at narrow widths. A second control in the same row repeats the same stack,
  never a bare label.
- **group-card** — a set of children under one parent object: `surface-card`
  + container radius + `border-default` hairline, the symmetric card padding
  split into a header band (`14px 16px`) and body (`0 16px 14px`), title on
  `heading-16`, subtitle on `label-12` in `text-muted`, the header action a
  `button-sm`. No divider under the header — the `list-row` container border
  inside the body carries the separation.
- **list-row** — isomorphic rows inside a group: an in-card inset container
  on `border-default` with the micro-corner exception at the control radius;
  rows on `surface-inset` at `9px 12px`, separated by a 1px `border-subtle`
  hairline; slot order identity → status → meta → actions on a 12px column
  gap; identity `label-14` in the mono stack at 76px minimum; the status
  slot is the tone-system pill (no dot added); meta `label-12` in
  `text-muted`; the trailing action a ghost `button-sm` — except a
  confirm-gated removal, which renders the destructive variant so the row's
  only action cannot read as a harmless one-click.
- **step-dialog** — multi-step entry inheriting `ui/dialog`'s `DialogContent`
  (container radius through the bridge, `shadow-pop`, `sm:max-w-lg`, `p-6`),
  re-deriving none of it: title `heading-16`; description `label-12` in
  `text-muted`; step indicator `label-12` — the current step in
  `tone-accent-fg`, the rest `text-muted`, rendered only when
  `steps.length > 1`, out-of-range `currentStep` clamped so exactly one step
  is always current; footer right-aligned with a `spacing-2` (8px) gap, the
  caller rendering the disabled submit and in-progress copy — the shell
  holds no busy state.
- **record-detail** — the pull-request detail face: address header (state pill,
  short-sha chip, `heading-20` title, `label-12` meta line), the metric band,
  the embedded segmented pill over the three record families (counts as text,
  one danger dot per actionable family), severity-ruled finding cards grouped
  must-fix → should-fix → nit → other, review and failure records with folded
  bodies, and an aside carrying the PR facts plus one merged activity timeline.
  The aside is full-width below `xl` and 256px wide at `xl` and up. A **proposal
  reference, not a shipped component**:
  [`src/design-system/prototypes/record-detail.html`](src/design-system/prototypes/record-detail.html)
  is the approved static prototype (it reads this document's tokens), while the
  shipped detail face is `src/spa/pages/PullRequestDetail.tsx` (its list face
  lives in `src/spa/pages/AppPullRequestsTab.tsx`).

### Ledger rows

The billing ledger (the Billing tab) is the first load-more consumer of
`LongListPagination`, and its rows are real projected `billing_credit_entries`
— never invented events, merged entries or a collapsed-records section.

- **One row per entry.** Every ledger entry renders as its own row; a
  "collapsed records" or summary-only disclosure never replaces the entries.
  History is append-only and immutable, so a row is never edited in place.
- **Hierarchy.** Each row leads with the localized entry type and an
  absolute date/time; then the signed Credit amount with an explicit `+` for
  positive entries and tabular figures; then a muted lot source when the
  entry has one. The ledger heading carries `(Credits)` once and rows show
  pure signed amounts with an accessible `"<signed> Credits"` label. Missing
  lot context is omitted, never replaced by a placeholder label or a
  fabricated source.
- **Localized vocabulary.** Render `BILLING_ENTRY_KINDS` and
  `BILLING_LOT_SOURCES` only through typed dictionary-key maps; no raw enum
  identifier reaches the screen. Amounts use the existing micro-Credit
  formatter (`1 Credit = 1_000_000` micro-Credits). No balance-after field,
  pricing derivation or running total is invented.
- **Long labels.** Long type or source labels wrap or truncate with an
  accessible full-text title; truncation never hides the only readable form
  of the label from assistive technology.
- **Rhythm.** Row hairlines, `spacing-3` inside a row and `spacing-4`
  between groups, with existing type and color tokens only; the surrounding
  list states, keyboard, focus and live-region rules are those of
  Long lists and pagination.

Credit lot rows share the same rhythm and list states in the same tab. Each row
leads with the localized lot source and a status `StatusBadge` — `active` on
success, `depleted` on neutral, `expired` on warn — then the expiry day (or
`never` / `永不过期`), then `{remaining} / {granted}` Credits with tabular
figures, the unit stated once by the amount copy rather than repeated in a
cell. Source and status resolve through typed dictionary-key maps; a lot is
never summarised away, and a pending Free grant that is not minted yet is one
plain row above the list, never a fabricated lot row. The status filter sits
in the card header as `aria-pressed` buttons.

### Settings rows and commercial faces

`src/spa/components/SettingsRow.tsx` is the workspace Configuration inline-edit
row for the workspace name and the read-only policy link. It owns no component
tokens: title, description, current value and a quiet ghost
`修改`/`Edit` action on the resting face; an inline `Input` on the editing face
with dirty-only primary `保存`/`Save`, `取消`/`Cancel`, Escape-to-cancel and
focus restoration; validation on the trimmed draft; a persistent `role="alert"`
with `aria-invalid` and the preserved draft on an error or conflict; and a
polite live-region confirmation on success. A read-only row omits the edit
control and carries its trailing link as `action`. Destructive workspace
actions stay in a separate danger-bordered section with their existing typed
confirmation. The admin Runtime scheduling cards are separate, always-visible
section forms: `RuntimePage.tsx` renders `SectionCard`, `Input` and `Select`
directly with their own dirty state and save/cancel controls; they do not use
`SettingsRow`.

The commercial surfaces share the existing vocabulary and add no tokens:

- **Members seat chip** — a `label-12`, `tabular-nums`, neutral pill in the
  Members card header badge slot reads only accepted members, and shows
  `count / limit` only for a positive SaaS member limit; self-hosted and
  unlimited plans read as the count alone. It never carries a plan badge or
  review count. The Members and Pending invitations cards are flush
  `SettingsCard` + `DataTable` surfaces; the invite action sits in the Members
  card header action slot.
- **Settings tabs** — the page-level line tab (`label-13` triggers, 36px `tab-h` bar) carries
  Plan & Usage, Billing and Configuration; the set follows the live membership
  plan, never the plan display name. `?tab=` names the active tab; a click
  rewrites it with `history.replaceState`, so the URL changes without adding a
  history entry. An invalid or unavailable tab value selects Plan & Usage, the
  canonical fallback, and rewrites `?tab=` to that selected id; an address with
  no `tab` key keeps it missing. A valid deep link and a back/forward return
  therefore always open the tab the address names. A tab mounts on its first
  selection and stays mounted.
- **Plan & Usage** — `WorkspacePlanUsage` is one adaptive view inside the
  first settings tab, not separate card stacks. `SettingsCard` blocks carry the
  plan hero/status, allowance progress, shared/own breakdown and the
  subscription controls; records are the Billing tab's. Exceptions (`past_due`,
  `cancelAtPeriodEnd`, exhausted allowance and reserved Credits) are inline
  Notices or notes that never require expansion; the accounting help is a
  non-modal tooltip opening on hover/focus/click and closing on Escape, blur or
  outside click. Unlimited omits Credit amounts, allowance/progress, period and
  subscription controls; self-hosted's Review usage renders only the own-bot
  review count and no billing surface. Copy never exposes RP, quota versions or
  a raw enum value; strategy and status labels resolve through typed
  dictionary-key maps.
- **Billing** — `WorkspaceBillingTab` is a SaaS tab for every plan except
  `unlimited`. Two SettingsCards in a fixed order: Credit lots (an All / Active /
  Expired-or-depleted filter as `aria-pressed` header buttons, lot rows per
  [Ledger rows](#ledger-rows)) and Credit ledger. Each list pages through
  `LongListPagination` load-more; a failed load keeps its rows, announces the
  error with a retry that repeats the same cursor, and never refetches on its
  own. A failed Credit-position read is a `role="alert"` banner with Retry
  above the cards, never an empty tab.
- **Workspace plan pills** — the top-bar `WorkspaceSwitcher` trigger chip
  names the current workspace's plan, and each option in its menu carries a
  pill with that workspace's own plan (12px text, `border-primary/40`,
  `text-primary`, pill radius), so a reader compares plans before switching.
  Both are SaaS-only: self-hosted renders neither. A switch drops the billing
  return parameters so a stale return banner never follows into another
  workspace, and keeps `?tab=`.
- **Workspace-targeted subscription copy** — every subscription action and
  return notice on Plan & Usage names the workspace it acts on when the
  membership name is known (`Manage {workspace} subscription`,
  `Upgrade {workspace} to {plan} ({price})`,
  `Cancel {workspace} subscription at period end`, and the four return
  notices), and falls back to the plain wording only when no name is
  available. `{price}` includes the localized monthly suffix (`/mo` in en,
  `/月` in zh-CN). A reader with several workspaces never has to infer which
  subscription a button changes.

## Voice & content

- Sentences over labels: notices state what happened and what to do next.
- Numbers stay tabular and unit-suffixed (`3 apps`, `12 findings`).
- Error copy never blames the user; actions are verbs ("Retry", "Remove").
- zh-CN copy mirrors en structure; i18n keys move atomically.

## Implementation mapping

| DESIGN.md | Implementation |
|-----------|----------------|
| `themes.<theme>.colors.X` | `--X` custom properties: dark on `:root`, light on `:root[data-theme="light"]` (`src/spa/styles/tokens.css`, generated) |
| `spacing.N` | `--spacing-N` |
| `rounded.sm` / `md` / `full` | `--radius-control` / `--radius-container` / `--radius-pill` |
| `typography.T` | `--typo-T-*` (family from `--font-sans` = Outfit + system/CJK fallbacks, or `--font-mono` = JetBrains Mono system-first stack) |
| `motion.X` | `--duration-*` / `--ease-*` on `:root` (theme-independent); the reduce media query folds durations to 1ms |
| `elevation.shadow-*` | `--shadow-card`, `--shadow-pop` — dark on `:root`, light on the stored-light branch |
| `components.C` | `--button-*` / `--field-*` / `--card-*`, referencing semantic vars only |

The chain commands: `bun scripts/build-tokens.ts [--check]`,
`bun scripts/build-fixture.ts [--check]`,
`bun scripts/build-design-preview.tsx [--check]`, and
`bun scripts/design-system-check.ts` (all five links — the four generated ones
above, plus every hand-written stylesheet and HTML shell under `src/spa`, whose
`var(--x)` targets must still exist — the one entry point CI runs), plus
`mstar design-md validate .` (local only; the CLI installs from GitHub, so CI
does not take on that network dependency). `bun run build:spa`
is the build: it runs the preview generator (which refuses to emit a page it
cannot draw) and then vite, so every build writes `dist/design-preview.html`
beside the served `dist/spa/` tree. The SSR
`views.ts` STYLE carries the same chain's third output: its value table is
generated from this source (`src/dashboard/ssr-tokens.generated.ts`), so the
zero-build face paints what the SPA paints instead of copying it.

## shadcn/ui mapping layer

Tailwind v4 + shadcn/ui (New York) read **semantic** CSS variables from
`src/spa/styles/shadcn-theme.css`; the bridge is read-only and names no
palette step:

| shadcn variable | tokens.css |
|-----------------|------------|
| `--background` / `--foreground` | `--surface-page` / `--text-primary` |
| `--card` / `--card-foreground` | `--surface-card` / `--text-primary` |
| `--popover` / `--popover-foreground` | `--surface-raised` / `--text-primary` |
| `--primary` / `--primary-foreground` | `--button-primary-bg` / `--button-primary-fg` |
| `--primary-hover` | `--button-primary-hover-bg` (`brand-600`) |
| `--secondary` / `--secondary-hover` | `--surface-card` / `--surface-overlay` |
| `--muted` / `--muted-foreground` | `--surface-inset` / `--text-secondary` |
| `--accent` / `--accent-foreground` | `--surface-overlay` / `--text-primary` |
| `--destructive` / `--destructive-foreground` | `--tone-danger-solid` / `--on-danger-solid` |
| `--destructive-hover` | derived: `color-mix` of the solid with 12% `text-primary` (fallback = the solid) — the reduction removed the step the old hover named |
| `--border` / `--input` | `--border-default` |
| `--ring` / `--sidebar-ring` | `--focus-ring` (focus duty stays on the `blue-700` channel app-wide) |
| `--radius` | `--radius-control` |
| `--sidebar` | `--surface-shell` |
| `--sidebar-primary` | `--tone-accent-solid` (the active-row tint derives through this key) |
| `--sidebar-accent` | `--surface-overlay` |

The primary pair names the **component** tokens rather than the accent pair
directly: `--primary` / `--primary-foreground` are what `Button`'s default
variant paints, and the D15 ops variant re-maps `button-primary-*` alone, so
this is the hop that makes the console's primary action quiet. Off the ops
surface the pair resolves to `tone-accent-solid` / `on-brand` exactly as before
(`tests/spa/tokens.test.ts` asserts the resolution, not the declaration).

The primitives live under `src/design-system/primitives/`, and consumers reach
them one way only: the `@design-system` alias onto `src/design-system/index.ts`,
mapped in `tsconfig.json`, `tsconfig.spa.json` and `vite.config.ts` (a deep
import fails typecheck and falls through the dev-server regex). The module
imports nothing from `src/spa/`; because it sits outside the Vite root,
`shadcn-theme.css` names it as a Tailwind source. Radix primitives use pinned
`@radix-ui/react-*` packages.

### Inspiration (awesome-design-md)

Patterns borrowed at the token level (not pixel copies): **Linear** —
sidebar-first IA, low-chrome surfaces, one decisive accent for constructive
actions; **Vercel** — developer-console typography (`mono-13` for ids), tight
`spacing-4` rhythm, hairline borders; **Supabase** — table-forward density,
semantic reds/ambers for operational state without decorative gradients.

## Appendix A — per-theme contrast proof (D16)

Ratios are WCAG 2.x relative-luminance over the fixture values (text bar
≥4.5:1, non-text bar ≥3:1), each measured on the face the pair actually sits
on. Pairs below their bar are **listed with their disposition, not buried**.

### on-brand (the label on the accent solid)

| Pair | Dark | Light | Disposition |
|------|------|-------|-------------|
| `on-brand` on `tone-accent-solid` | 14.60 | 14.77 | passes both themes — midnight ink `#0b1524` on ivory `#ede5d3` (dark), warm white `#faf7f0` on midnight `#13233a` (light) |

### destructive (the label the filled danger button paints)

The `destructive` Button variant paints `text-destructive-foreground` on
`bg-destructive`; `src/spa/styles/shadcn-theme.css` resolves that pair to
`on-danger-solid` on `tone-danger-solid`, and the hover face is the derived
12% mix. Measured on those rendered faces:

| Pair | Dark | Light | Disposition |
|------|------|-------|-------------|
| `destructive-foreground` on `tone-danger-solid` | 8.42 | 6.65 | passes both themes |
| `destructive-foreground` on the derived hover face (`#fe9ba5` / `#962239`) | 9.11 | 7.59 | passes both themes |

`on-danger-solid` is a dedicated theme-varying label token (`#0b1524` in dark,
`#faf7f0` in light), separate from the per-theme `on-brand` CTA label: dark
`tone-danger-solid` (`#ff8f9c`) needs dark ink while light
`tone-danger-solid` (`#a82239`) needs light ink. Pointing the bridge at
`on-danger-solid` keeps the filled danger button ≥4.5:1 on both rest and hover
in both themes without coupling danger labels to the monochrome CTA label face.

The destructive variant keeps its single token chain without an authored
`dark:` fill split: the token cascade is the one sanctioned theme mechanism.
`tests/spa/tokens.test.ts` reads the label class out of the component and
measures that class, so a raw colour fails the test instead of passing it.

### Tone fg pairs (the soft strength — the reading face)

| Tone | Dark | Light | Disposition |
|------|------|-------|-------------|
| neutral | 8.68 | 5.67 | passes |
| accent | 8.13 | 6.96 | passes |
| success | 8.28 | 6.23 | passes |
| warn | 8.41 | 6.53 | passes |
| danger | 7.16 | 6.00 | passes |

### Tone solid pairs

Dark and light non-accent solids below use `surface-page` as the label face;
the accent solid's real label is `on-brand` (its `surface-page` ratio is listed
for completeness, but the accent button label is always `on-brand`):

| Tone | Dark (`surface-page` label) | Light (`surface-page` label) | Disposition |
|------|------|-------|-------------|
| neutral | 8.17 | 6.92 | passes both themes |
| accent | 14.60 (and `on-brand` label 14.60) | 14.26 with `surface-page`; `on-brand` label = **14.77** | passes with its `on-brand` label in both themes |
| success | 11.05 | 6.40 | passes both themes |
| warn | 10.74 | 6.63 | passes both themes |
| danger | 8.42 | 6.42 | passes against `surface-page`; the filled button uses `on-danger-solid` (see the destructive section above) |

Every tone solid clears 4.5:1 against `surface-page` in both themes; no
below-4.5 exception remains in either theme. The soft strength is the reading
face (all tone fg pairs ≥5.67), and the accent solid's real label is `on-brand`.

### Chart marks vs `surface-card` (non-text bar)

| Mark | Dark | Light | Disposition |
|------|------|-------|-------------|
| `chart-1-mark` | 8.94 | 8.08 | passes |
| `chart-2-mark` | 10.22 | 6.98 | passes |
| `chart-3-mark` | 9.93 | 7.22 | passes |
| `chart-4-mark` | 7.79 | 7.00 | passes |
| `chart-5-mark` | 7.52 | 6.85 | passes |
| `chart-6-mark` | 9.17 | 6.20 | passes |

### Chart fills vs surfaces (page / card / inset, non-text bar ≥ 3:1 gate, v0.8 ≥ 4.01:1 at 2 dp)

Measured by `chartFillContrast` over all 36 `CHART_PAIRS` pairings — every
fill clears 3:1 on every plane in both themes, and every 2-dp-rounded ratio is
≥ 4.01 (minimum: light `chart-3` on `surface-inset`, 4.006 unrounded):

| Fill | Dark page / card / inset | Light page / card / inset |
|------|--------------------------|---------------------------|
| `chart-1` | 9.178 / 8.485 / 6.871 | 8.592 / 9.366 / 7.037 |
| `chart-2` | 9.427 / 8.716 / 7.058 | 5.321 / 5.800 / 4.357 |
| `chart-3` | 9.530 / 8.810 / 7.135 | 4.892 / 5.332 / 4.006 |
| `chart-4` | 6.892 / 6.372 / 5.160 | 5.431 / 5.920 / 4.448 |
| `chart-5` | 7.270 / 6.721 / 5.443 | 5.710 / 6.225 / 4.677 |
| `chart-6` | 7.459 / 6.896 / 5.585 | 7.361 / 8.025 / 6.029 |

### Text ladder vs `surface-card` (page in parentheses; text bar)

| Token | Dark | Light | Disposition |
|-------|------|-------|-------------|
| `text-primary` | 15.04 (16.06) | 16.74 (15.90) | passes |
| `text-secondary` | 11.91 (12.71) | 10.69 (10.15) | passes |
| `text-muted` | 7.67 (8.19) | 7.81 (7.42) | passes |
| `text-faint` | 6.18 (6.60) | 6.19 (5.88) | passes AA in both themes — also 5.45 on dark inset and 4.79 on light inset; tertiary marks by hierarchy, no longer a contrast exception |

In Dawn Brass `text-muted` resolves to `gray-700` (`#a0aec2` dark, `#465366`
light) and `text-faint` to `gray-600` (`#8c9cb3` dark, `#556275` light), so
faint stays the quieter step in both themes. Light `surface-card` is `#ffffff`
and `surface-page` is `#faf9f6`, so the light card ratio is slightly higher than
the page ratio for every ladder step; in dark the card plane is lighter than the
page, so the page ratio is higher.

## Appendix B — Historical Signal Cyan palette candidates (superseded in v0.6)

Recorded for provenance only: these three Signal Cyan calibration candidates
belonged to the pre-v0.6 direction (AD-571). v0.6 replaced them with Deep Navy
+ Gold, which v0.7 then replaced with Dawn Brass; the cyan `brand-600` /
`brand-700` values are history, not the active palette.

| Candidate | Dark 700 | Light 700 | Verdict |
|-----------|----------|-----------|---------|
| **A — Tailwind cyan anchors (pre-v0.6 choice)** | `#22d3ee` | `#0e7490` | Historical pre-v0.6 choice; superseded by Deep Navy + Gold in v0.6 and Dawn Brass in v0.7. |
| B — teal-leaning cyan | `#2dd4bf` | `#0d9488` | Rejected: ΔE vs green-700 collapses to 39–44 (Δhue ~31–33°) — too close to the success scale; light on-card contrast fails the text bar. |
| C — blue-leaning cyan (sky) | `#38bdf8` | `#0369a1` | Rejected: hue 198–210° sits in blue-700's link/focus territory — blurs the brand-vs-link distinction AD-571 keeps separate. |


<!-- LEVEL3_PLACEHOLDER: DESIGN.dark.md dual-file parity remains the only
unimplemented Level 3 item (intentionally deferred — themes live in one
file). Elevation, Motion, Shapes, and Voice & Content are in place as of
v0.8. See mstar-design-md completeness-checklist § Level 3. -->
