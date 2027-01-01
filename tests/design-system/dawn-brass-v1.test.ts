import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import {
  THEMES,
  resolveTheme,
  tokenLayers,
  tokenNames,
  type ThemeName,
} from "../../src/design-system/tokens";

const REPO = join(import.meta.dir, "../..");

const PALETTE: Record<ThemeName, Record<string, string>> = {
  dark: {
    "surface-recessed": "#070b12",
    "surface-shell": "#090e17",
    "surface-page": "#0e1420",
    "surface-card": "#131b29",
    "surface-raised": "#192334",
    "surface-inset": "#1b2638",
    "surface-overlay": "#1f2b3f",
    "surface-scrim": "#05080fc2",
    "border-subtle": "#1d2738",
    "border-default": "#2b384d",
    "border-strong": "#3d4f6a",
    "text-primary": "#f3efe6",
    "text-secondary": "#cfd7e3",
    "text-muted": "#a0aec2",
    "text-faint": "#8c9cb3",
    "focus-ring": "#b8b0ee",
    "brand-mark-gold": "#e5c06e",
    "brand-mark-navy": "#090e17",
    "on-brand": "#090e17",
    "tone-neutral-fg": "#cfd7e3",
    "tone-neutral-bg": "#1b2638",
    "tone-neutral-border": "#2b384d",
    "tone-accent-fg": "#b8b0ee",
    "tone-accent-bg": "#1f1d38",
    "tone-accent-border": "#4f4a7e",
    "tone-accent-solid": "#ede5d3",
    "tone-success-fg": "#5ad2a7",
    "tone-success-bg": "#0f2b25",
    "tone-success-border": "#1e5c4c",
    "tone-warn-fg": "#f2b45a",
    "tone-warn-bg": "#2d1f0e",
    "tone-warn-border": "#6e4a1b",
    "tone-danger-fg": "#f47c8b",
    "tone-danger-bg": "#2e151d",
    "tone-danger-border": "#6f313e",
    "chart-1": "#b8b1eb",
    "chart-2": "#52cfa3",
    "chart-3": "#ebb065",
    "chart-4": "#f07b8a",
    "chart-5": "#7aa2f7",
    "chart-6": "#b794f4",
  },
  light: {
    "surface-recessed": "#f2f0ea",
    "surface-shell": "#ece9e2",
    "surface-page": "#faf9f6",
    "surface-card": "#ffffff",
    "surface-raised": "#f4f2ec",
    "surface-inset": "#e6e2d9",
    "surface-overlay": "#ffffff",
    "surface-scrim": "#121e3052",
    "border-subtle": "#e3dfd7",
    "border-default": "#cfc9bc",
    "border-strong": "#b4ac9c",
    "text-primary": "#121e30",
    "text-secondary": "#303f54",
    "text-muted": "#465366",
    "text-faint": "#556275",
    "focus-ring": "#4f4fa8",
    "brand-mark-gold": "#865a0d",
    "brand-mark-navy": "#121e30",
    "on-brand": "#faf9f6",
    "tone-neutral-fg": "#465366",
    "tone-neutral-bg": "#e6e2d9",
    "tone-neutral-border": "#cfc9bc",
    "tone-accent-fg": "#474889",
    "tone-accent-bg": "#ecebf7",
    "tone-accent-border": "#b8b5de",
    "tone-accent-solid": "#121e30",
    "tone-success-fg": "#0b6b4f",
    "tone-success-bg": "#e2f5ec",
    "tone-success-border": "#9bd9c3",
    "tone-warn-fg": "#8c5400",
    "tone-warn-bg": "#fcf0dc",
    "tone-warn-border": "#e5c388",
    "tone-danger-fg": "#b4233c",
    "tone-danger-bg": "#fbe9ec",
    "tone-danger-border": "#e3a7b2",
    "chart-1": "#3d3f7d",
    "chart-2": "#0f7256",
    "chart-3": "#9a5b08",
    "chart-4": "#b92b43",
    "chart-5": "#2e5fa8",
    "chart-6": "#5b3e96",
  },
};

const ROLES = [
  { role: "typo-display-24", family: "font-display", size: "24px", line: "30px", tracking: "-0.02em" },
  { role: "typo-title-16", family: "font-sans", size: "16px", line: "24px", tracking: "-0.01em" },
  { role: "typo-body-14", family: "font-sans", size: "14px", line: "21px", tracking: "0" },
  { role: "typo-dense-13", family: "font-sans", size: "13px", line: "18px", tracking: "0" },
  { role: "typo-meta-12", family: "font-sans", size: "12px", line: "16px", tracking: "0" },
  { role: "typo-micro-11", family: "font-sans", size: "11px", line: "14px", tracking: "0.02em" },
  { role: "typo-numeral-28", family: "font-display", size: "28px", line: "30px", tracking: "-0.02em" },
  { role: "typo-mono-12", family: "font-mono", size: "12px", line: "18px", tracking: "0" },
] as const;

const LEGACY_ALIASES = [
  "typo-heading-32-size",
  "typo-label-11-size",
  "typo-copy-14-size",
  "typo-button-13-size",
  "typo-mono-13-size",
] as const;

const CONTRAST_PAIRS: readonly (readonly [string, string])[] = [
  ...["text-primary", "text-secondary", "text-muted", "text-faint"].flatMap((text) =>
    ["surface-page", "surface-card", "surface-shell", "surface-overlay"].map(
      (surface) => [text, surface] as const,
    ),
  ),
  ...["neutral", "accent", "success", "warn", "danger"].map(
    (tone) => [`tone-${tone}-fg`, `tone-${tone}-bg`] as const,
  ),
  ["brand-mark-gold", "surface-page"],
  ["brand-mark-gold", "surface-card"],
  ["brand-mark-gold", "surface-shell"],
  ["on-brand", "tone-accent-solid"],
];

const rgb = (hex: string): [number, number, number] => {
  const value = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-f]{6}$/i.test(value)) throw new Error(`expected a 6-digit hex colour, got ${hex}`);
  return [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16) / 255) as [number, number, number];
};

const luminance = (hex: string): number => {
  const [r, g, b] = rgb(hex).map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  ) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrast = (foreground: string, background: string): number => {
  const [hi, lo] = [luminance(foreground), luminance(background)].sort((a, b) => b - a) as [
    number,
    number,
  ];
  return (hi + 0.05) / (lo + 0.05);
};

describe("Dawn Brass v1.0 palette", () => {
  for (const theme of THEMES) {
    test(`${theme} resolves the exact canonical values`, () => {
      const semantic = resolveTheme(theme).semantic;
      for (const [name, expected] of Object.entries(PALETTE[theme])) {
        expect(semantic[name]?.toLowerCase(), `${theme} --${name}`).toBe(expected.toLowerCase());
      }
    });
  }

  test("every text, tone and brand pair clears WCAG AA 4.5:1 in both themes", () => {
    for (const theme of THEMES) {
      const semantic = resolveTheme(theme).semantic;
      for (const [fg, bg] of CONTRAST_PAIRS) {
        const foreground = semantic[fg];
        const background = semantic[bg];
        expect(foreground, `${theme} --${fg} is not declared`).toBeDefined();
        expect(background, `${theme} --${bg} is not declared`).toBeDefined();
        const ratio = contrast(foreground as string, background as string);
        expect(ratio, `${theme} ${fg} on ${bg} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe("Dawn Brass v1.0 typography roles", () => {
  test("the 8 canonical roles are declared in semantic tokens without weight fields", () => {
    const names = new Set(tokenNames().semantic);
    for (const { role } of ROLES) {
      for (const field of ["family", "size", "line", "tracking"]) {
        expect(names.has(`${role}-${field}`), `--${role}-${field}`).toBe(true);
      }
      expect(names.has(`${role}-weight`), `--${role}-weight must not exist`).toBe(false);
    }
  });

  for (const theme of THEMES) {
    test(`${theme} canonical roles resolve family, size, line and tracking from the spec`, () => {
      const resolved = resolveTheme(theme);
      const semantic = resolved.semantic;
      for (const role of ROLES) {
        expect(semantic[`${role.role}-family`], `${theme} --${role.role}-family`).toBe(
          resolved.primitive[role.family],
        );
        expect(semantic[`${role.role}-size`], `${theme} --${role.role}-size`).toBe(role.size);
        expect(semantic[`${role.role}-line`], `${theme} --${role.role}-line`).toBe(role.line);
        expect(semantic[`${role.role}-tracking`], `${theme} --${role.role}-tracking`).toBe(
          role.tracking,
        );
      }
    });
  }

  test("font stacks follow the spec: system-ui body, Outfit display", () => {
    for (const theme of THEMES) {
      const primitive = resolveTheme(theme).primitive;
      expect(primitive["font-sans"]?.trimStart().startsWith("system-ui"), `${theme} font-sans`).toBe(
        true,
      );
      expect(primitive["font-display"], `${theme} font-display`).toContain('"Outfit"');
    }
  });

  test("legacy typography aliases stay declared for downstream pages", () => {
    const names = new Set(tokenNames().semantic);
    for (const alias of LEGACY_ALIASES) {
      expect(names.has(alias), `--${alias}`).toBe(true);
      for (const theme of THEMES) {
        expect(tokenLayers(theme).semantic[alias], `${theme} --${alias}`).toBeDefined();
      }
    }
  });
});

describe("Dawn Brass v1.0 radii", () => {
  test("the 2-tier semantic radii resolve to 6px, 10px and 9999px", () => {
    for (const theme of THEMES) {
      const semantic = resolveTheme(theme).semantic;
      expect(semantic["radius-control"], `${theme} radius-control`).toBe("6px");
      expect(semantic["radius-container"], `${theme} radius-container`).toBe("10px");
      expect(semantic["radius-pill"], `${theme} radius-pill`).toBe("9999px");
    }
  });

  test("no r2 token exists and tokens.css declares no --r2", () => {
    const names = tokenNames();
    expect(names.primitive).not.toContain("r2");
    expect(names.semantic).not.toContain("r2");
    const css = readFileSync(join(REPO, "src/spa/styles/tokens.css"), "utf8");
    expect(css).not.toMatch(/--r2\s*:/);
  });
});
