
import type { ThemeName } from "./primitives";

const v = (name: string): string => `var(--${name})`;

const commonSemantics = {
  "control-h-xs": "24px",
  "control-h-sm": "32px",
  "control-h-md": "40px",
  "row-h-compact": "38px",
  "row-h-comfort": "48px",

  "radius-control": "8px",
  "radius-container": "12px",
  "radius-pill": "9999px",

  "spacing-1": "4px",
  "spacing-2": "8px",
  "spacing-3": "12px",
  "spacing-4": "16px",
  "spacing-6": "24px",
  "spacing-8": "32px",
  "spacing-10": "40px",
  "spacing-16": "64px",
  "spacing-24": "96px",

  "typo-heading-32-family": v("font-sans"),
  "typo-heading-32-size": "32px",
  "typo-heading-32-weight": "600",
  "typo-heading-32-line": "1.2",
  "typo-heading-32-tracking": "-0.02em",
  "typo-heading-24-family": v("font-sans"),
  "typo-heading-24-size": "24px",
  "typo-heading-24-weight": "600",
  "typo-heading-24-line": "1.25",
  "typo-heading-24-tracking": "-0.01em",
  "typo-heading-20-family": v("font-sans"),
  "typo-heading-20-size": "20px",
  "typo-heading-20-weight": "600",
  "typo-heading-20-line": "1.3",
  "typo-heading-20-tracking": "-0.01em",
  "typo-heading-16-family": v("font-sans"),
  "typo-heading-16-size": "16px",
  "typo-heading-16-weight": "600",
  "typo-heading-16-line": "1.4",
  "typo-heading-16-tracking": "0",
  "typo-label-14-family": v("font-sans"),
  "typo-label-14-size": "14px",
  "typo-label-14-weight": "500",
  "typo-label-14-line": "1.4",
  "typo-label-14-tracking": "0",
  "typo-label-12-family": v("font-sans"),
  "typo-label-12-size": "12px",
  "typo-label-12-weight": "500",
  "typo-label-12-line": "1.4",
  "typo-label-12-tracking": "0.01em",
  "typo-copy-16-family": v("font-sans"),
  "typo-copy-16-size": "16px",
  "typo-copy-16-weight": "400",
  "typo-copy-16-line": "1.6",
  "typo-copy-16-tracking": "0",
  "typo-copy-14-family": v("font-sans"),
  "typo-copy-14-size": "14px",
  "typo-copy-14-weight": "400",
  "typo-copy-14-line": "1.55",
  "typo-copy-14-tracking": "0",
  "typo-button-14-family": v("font-sans"),
  "typo-button-14-size": "14px",
  "typo-button-14-weight": "500",
  "typo-button-14-line": "1.4",
  "typo-button-14-tracking": "0",
  "typo-button-12-family": v("font-sans"),
  "typo-button-12-size": "12px",
  "typo-button-12-weight": "500",
  "typo-button-12-line": "1.4",
  "typo-button-12-tracking": "0",
  "typo-mono-13-family": v("font-mono"),
  "typo-mono-13-size": "13px",
  "typo-mono-13-weight": "400",
  "typo-mono-13-line": "1.5",
  "typo-mono-13-tracking": "0",

  "duration-fast": "120ms",
  "duration-base": "160ms",
  "duration-slow": "240ms",
  "ease-out": "cubic-bezier(0.22, 1, 0.36, 1)",
  "ease-in-out": "cubic-bezier(0.65, 0, 0.35, 1)",
} as const;

/** The `@media (prefers-reduced-motion: reduce)` fold: end state, never a delay. */
export const reducedMotionDurations: Readonly<Record<string, string>> = {
  "duration-fast": "1ms",
  "duration-base": "1ms",
  "duration-slow": "1ms",
};

const darkSemantics = {
  "surface-page": v("background-100"),
  "surface-shell": "#10243f",
  "surface-raised": "#11243e",
  "surface-card": v("background-200"),
  "surface-inset": v("gray-200"),
  "surface-overlay": v("background-300"),

  "surface-scrim": "#081322ad",

  "border-subtle": "#ffffff14",
  "border-default": v("gray-alpha-400"),
  "border-strong": v("gray-alpha-500"),

  "text-primary": v("gray-1000"),
  "text-secondary": v("gray-900"),
  "text-muted": v("gray-700"),
  "text-faint": v("gray-600"),

  "tone-neutral-bg": v("gray-200"),
  "tone-neutral-border": v("gray-alpha-400"),
  "tone-neutral-fg": v("gray-900"),
  "tone-neutral-solid": v("gray-700"),
  "tone-accent-bg": "#29251d",
  "tone-accent-border": "#6e5422",
  "tone-accent-fg": v("brand-700"),
  "tone-accent-solid": v("brand-700"),
  "tone-success-bg": v("green-100"),
  "tone-success-border": v("green-400"),
  "tone-success-fg": v("green-700"),
  "tone-success-solid": v("green-700"),
  "tone-warn-bg": v("amber-100"),
  "tone-warn-border": v("amber-400"),
  "tone-warn-fg": v("amber-700"),
  "tone-warn-solid": v("amber-700"),
  "tone-danger-bg": v("red-100"),
  "tone-danger-border": v("red-400"),
  "tone-danger-fg": v("red-700"),
  "tone-danger-solid": v("red-700"),

  "chart-1": v("brand-600"),
  "chart-2": "#16a34a",
  "chart-3": "#d97706",
  "chart-4": "#e5484d",
  "chart-5": "#4a8fd4",
  "chart-6": "#a855f7",
  "chart-1-mark": v("brand-700"),
  "chart-2-mark": v("green-700"),
  "chart-3-mark": v("amber-700"),
  "chart-4-mark": v("red-700"),
  "chart-5-mark": v("blue-700"),
  "chart-6-mark": v("purple-700"),

  "brand-mark-navy": "#10243f",
  "brand-mark-gold": "#e6b450",
  "on-brand": "#10243f",
  "focus-ring": v("blue-700"),

  "shadow-card": "0 1px 2px #02061766, 0 2px 8px #02061733",
  "shadow-pop": "0 8px 24px #02061799, 0 2px 6px #02061766",
} as const;

type SemanticColorName = keyof typeof darkSemantics;
export type SemanticName = SemanticColorName | keyof typeof commonSemantics;

const lightSemantics: Readonly<Record<SemanticColorName, string>> = {
  "surface-page": v("background-100"),
  "surface-shell": "#edf1f6",
  "surface-raised": "#f6f8fb",
  "surface-card": v("background-100"),
  "surface-inset": v("background-200"),
  "surface-overlay": v("background-300"),
  "surface-scrim": "#10243f52",

  "border-subtle": "#1019280f",
  "border-default": v("gray-alpha-400"),
  "border-strong": v("gray-alpha-500"),

  "text-primary": v("gray-1000"),
  "text-secondary": v("gray-900"),
  "text-muted": v("gray-700"),
  "text-faint": v("gray-600"),

  "tone-neutral-bg": v("gray-200"),
  "tone-neutral-border": v("gray-alpha-400"),
  "tone-neutral-fg": v("gray-700"),
  "tone-neutral-solid": v("gray-600"),
  "tone-accent-bg": "#faf3e3",
  "tone-accent-border": "#d9b45c",
  "tone-accent-fg": v("brand-700"),
  "tone-accent-solid": "#e6b450",
  "tone-success-bg": v("green-100"),
  "tone-success-border": v("green-300"),
  "tone-success-fg": v("green-800"),
  "tone-success-solid": v("green-700"),
  "tone-warn-bg": v("amber-100"),
  "tone-warn-border": "#fde68a",
  "tone-warn-fg": v("amber-700"),
  "tone-warn-solid": v("amber-600"),
  "tone-danger-bg": v("red-100"),
  "tone-danger-border": "#fecaca",
  "tone-danger-fg": v("red-700"),
  "tone-danger-solid": "#dc2626",

  "chart-1": "#a87400",
  "chart-2": "#15803d",
  "chart-3": "#c26a00",
  "chart-4": "#e5484d",
  "chart-5": "#2563a8",
  "chart-6": "#9333ea",
  "chart-1-mark": v("brand-700"),
  "chart-2-mark": v("green-700"),
  "chart-3-mark": v("amber-700"),
  "chart-4-mark": v("red-700"),
  "chart-5-mark": v("blue-700"),
  "chart-6-mark": v("purple-700"),

  "brand-mark-navy": "#10243f",
  "brand-mark-gold": "#e6b450",
  "on-brand": "#10243f",
  "focus-ring": v("blue-700"),

  "shadow-card": "0 1px 2px #10192814, 0 2px 8px #1019280f",
  "shadow-pop": "0 8px 24px #1019281f, 0 2px 6px #10192814",
};

/** One theme's complete semantic layer: the shared half plus its own colours. */
export function semanticTokens(theme: ThemeName): Readonly<Record<SemanticName, string>> {
  const colours = theme === "dark" ? darkSemantics : lightSemantics;
  return { ...commonSemantics, ...colours };
}

export type SemanticTokens = Readonly<Record<SemanticName, string>>;
