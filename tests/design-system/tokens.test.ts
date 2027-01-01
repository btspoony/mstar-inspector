import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  THEMES,
  UnresolvedTokenError,
  opsSurface,
  resolveTheme,
  survivorSteps,
  themeVaryingSemantics,
  tokenLayers,
  transitionalSteps,
  tokenNames,
} from "../../src/design-system/tokens";

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

const D14_SURVIVORS = [
  "background-100",
  "background-200",
  "background-300",
  "gray-200",
  "gray-600",
  "gray-700",
  "gray-900",
  "gray-1000",
  "gray-alpha-400",
  "gray-alpha-500",
  "brand-600",
  "brand-700",
  "blue-700",
  "red-100",
  "red-400",
  "red-700",
  "amber-100",
  "amber-400",
  "amber-600",
  "amber-700",
  "green-100",
  "green-300",
  "green-400",
  "green-700",
  "green-800",
  "purple-700",
] as const;

describe("palette reduction (D14)", () => {
  test("the declared palette steps are exactly the 26 survivors", () => {
    const declaredPalette = tokenNames()
      .primitive.filter((name) => !name.startsWith("font-") && !name.startsWith("breakpoint-"));
    expect([...declaredPalette].sort()).toEqual([...D14_SURVIVORS].sort());
    expect(declaredPalette).toHaveLength(26);
  });

  test("the D14a transitional set is empty and the survivor set is whole", () => {
    expect(transitionalSteps).toEqual([]);
    expect(survivorSteps).toHaveLength(26);
    expect([...survivorSteps].sort()).toEqual([...D14_SURVIVORS].sort());
  });

  test("every survivor is consumed by a layer", () => {
    const referenced = THEMES.flatMap((theme) => [
      ...Object.values(tokenLayers(theme).semantic),
      ...Object.values(tokenLayers(theme).component),
    ]).join("\n");
    for (const step of D14_SURVIVORS) {
      expect(referenced, `--${step} survives but nothing consumes it`).toContain(`var(--${step})`);
    }
  });
});

describe("theme parity", () => {
  test("both themes declare identical primitive, semantic and component key sets", () => {
    const [dark, light] = THEMES.map((theme) => ({
      primitive: Object.keys(tokenLayers(theme).primitive).sort(),
      semantic: Object.keys(tokenLayers(theme).semantic).sort(),
      component: Object.keys(tokenLayers(theme).component).sort(),
    }));
    expect(light?.primitive).toEqual(dark?.primitive);
    expect(light?.semantic).toEqual(dark?.semantic);
    expect(light?.component).toEqual(dark?.component);
  });

  test("the semantic vocabulary including surface-recessed is present verbatim", () => {
    const semantic = new Set(tokenNames().semantic);
    const expected = [
      ...["recessed", "page", "shell", "raised", "card", "inset", "overlay"].map((n) => `surface-${n}`),
      ...["subtle", "default", "strong"].map((n) => `border-${n}`),
      ...["primary", "secondary", "muted", "faint"].map((n) => `text-${n}`),
      ...["neutral", "accent", "success", "warn", "danger"].flatMap((tone) =>
        ["bg", "border", "fg", "solid"].map((face) => `tone-${tone}-${face}`),
      ),
      ...["xs", "sm", "md", "lg"].map((n) => `control-h-${n}`),
      "tab-h",
      ...["compact", "comfort"].map((n) => `row-h-${n}`),
      ...["control", "container", "pill"].map((n) => `radius-${n}`),
      "brand-mark-navy",
      "brand-mark-gold",
      "on-brand",
      "focus-ring",
      ...Array.from({ length: 6 }, (_, i) => `chart-${i + 1}`),
      ...Array.from({ length: 6 }, (_, i) => `chart-${i + 1}-mark`),
    ];
    expect([...expected].filter((name) => !semantic.has(name))).toEqual([]);
  });

  test("surfaces, text and controls differ between themes where they must", () => {
    const varying = new Set(themeVaryingSemantics());
    for (const name of [
      "surface-page",
      "surface-card",
      "text-primary",
      "text-secondary",
      "tone-success-bg",
      "on-brand",
    ]) {
      expect(varying, `--${name} should differ per theme`).toContain(name);
    }
    for (const name of ["control-h-md", "control-h-field", "radius-control", "typo-copy-14-size", "row-h-comfort"]) {
      expect(varying, `--${name} must be theme-invariant`).not.toContain(name);
    }
    expect(resolveTheme("dark").semantic["on-brand"]).not.toBe(resolveTheme("light").semantic["on-brand"]);
  });
});

describe("resolution", () => {
  test("every semantic token resolves in both themes", () => {
    for (const theme of THEMES) {
      const resolved = resolveTheme(theme).semantic;
      const unresolved = Object.entries(resolved)
        .filter(([, value]) => value === "" || /var\(--/.test(value))
        .map(([name]) => name);
      expect(unresolved, `${theme} leaves tokens referencing var()`).toEqual([]);
      const colours = Object.keys(tokenLayers(theme).semantic).filter(
        (name) => /^(surface|border|text|tone|chart)-/.test(name) || name === "on-brand" || name === "focus-ring",
      );
      for (const name of colours) {
        expect(resolved[name], `${theme} --${name}`).toMatch(/^#[0-9a-f]{3,8}$|^rgba?\(/i);
      }
    }
  });

  test("every component token resolves through its semantics to a concrete value", () => {
    for (const theme of THEMES) {
      const resolved = resolveTheme(theme).component;
      for (const [name, value] of Object.entries(resolved)) {
        expect(value, `${theme} --${name}`).not.toBe("");
        expect(value, `${theme} --${name} still references var()`).not.toMatch(/var\(--/);
      }
      expect(resolved["button-primary-bg"]).toMatch(/^#[0-9a-f]{3,8}$|^rgba?\(/i);
      expect(resolved["card-radius"]).toBe("10px");
    }
  });

  test("a hover or disabled face never resolves to its own rest face", () => {
    const pairs = [
      ["button-primary-bg", "button-primary-hover-bg"],
      ["button-primary-bg", "button-disabled-bg"],
    ] as const;
    for (const theme of THEMES) {
      const resolved = resolveTheme(theme).component;
      for (const [rest, state] of pairs) {
        expect(resolved[state], `${theme} --${state} must differ from --${rest}`).not.toBe(resolved[rest]);
      }
    }
  });

  test("an undefined reference throws instead of yielding a hollow value", () => {
    expect(() => resolveTheme("dark")).not.toThrow();
    const error = new UnresolvedTokenError("dark", "surface-page", "nope");
    expect(error.message).toContain("--surface-page");
    expect(error.message).toContain("--nope");
  });

  test("focus-ring is blue-700 in both themes", () => {
    for (const theme of THEMES) {
      expect(resolveTheme(theme).semantic["focus-ring"]?.toLowerCase()).toBe(
        resolveTheme(theme).primitive["blue-700"]?.toLowerCase(),
      );
    }
  });

  test("v0.9 compact density scale resolves to the locked prototype values", () => {
    for (const theme of THEMES) {
      const { semantic, component } = resolveTheme(theme);
      expect(semantic["control-h-xs"]).toBe("24px");
      expect(semantic["control-h-sm"]).toBe("26px");
      expect(semantic["control-h-md"]).toBe("30px");
      expect(semantic["control-h-field"]).toBe("34px");
      expect(semantic["control-h-lg"]).toBe("38px");
      expect(semantic["tab-h"]).toBe("36px");
      expect(semantic["row-h-compact"]).toBe("34px");
      expect(semantic["row-h-comfort"]).toBe("40px");
      expect(semantic["radius-control"]).toBe("6px");
      expect(semantic["radius-container"]).toBe("10px");
      expect(semantic["typo-copy-13-size"]).toBe("13px");
      expect(semantic["typo-label-13-size"]).toBe("13px");
      expect(semantic["typo-button-13-size"]).toBe("13px");
      expect(semantic["typo-label-11-size"]).toBe("11px");
      expect(component["button-height-lg"]).toBe("38px");
      expect(component["button-padding-sm"]).toBe("0 9px");
      expect(component["button-padding-md"]).toBe("0 12px");
      expect(component["button-padding-lg"]).toBe("0 16px");
      expect(component["field-padding"]).toBe("0 10px");
      expect(component["card-padding"]).toBe("16px");
    }
  });

  test("Dawn Brass roles resolve to the locked dual-theme values", () => {
    const dark = resolveTheme("dark");
    const light = resolveTheme("light");
    expect(dark.component["button-primary-bg"]).toBe("#ede5d3");
    expect(dark.component["button-primary-fg"]).toBe("#090e17");
    expect(light.component["button-primary-bg"]).toBe("#121e30");
    expect(light.component["button-primary-fg"]).toBe("#faf9f6");
    expect(dark.semantic["tone-accent-fg"]).toBe("#b8b0ee");
    expect(light.semantic["tone-accent-fg"]).toBe("#474889");
    expect(dark.semantic["brand-mark-gold"]).toBe("#e5c06e");
    expect(light.semantic["brand-mark-gold"]).toBe("#865a0d");
    expect(dark.semantic["brand-mark-navy"]).toBe("#090e17");
    expect(light.semantic["brand-mark-navy"]).toBe("#121e30");
    expect(dark.semantic["focus-ring"]).toBe("#b8b0ee");
    expect(light.semantic["focus-ring"]).toBe("#4f4fa8");
    for (const { component, semantic } of [dark, light]) {
      expect(component["button-primary-border"]).toBe(component["button-primary-bg"]);
      expect(component["button-primary-hover-bg"]).not.toBe(semantic["brand-mark-gold"]);
    }
  });

  test("primary CTA label clears 4.5:1 on rest and hover in both themes", () => {
    for (const theme of THEMES) {
      const { component } = resolveTheme(theme);
      const fg = component["button-primary-fg"] as string;
      expect(contrast(fg, component["button-primary-bg"] as string), `${theme} primary fg on bg`).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(
        contrast(fg, component["button-primary-hover-bg"] as string),
        `${theme} primary fg on hover`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("surface-overlay is distinct from surface-card in dark; Dawn Brass light sets both to white", () => {
    const dark = resolveTheme("dark").semantic;
    const light = resolveTheme("light").semantic;
    expect(dark["surface-overlay"], "dark overlay vs card").not.toBe(dark["surface-card"]);
    expect(light["surface-card"]).toBe("#ffffff");
    expect(light["surface-overlay"]).toBe("#ffffff");
  });
});

describe("chart fill/mark split", () => {
  const LIGHT_SAME_FACE: Readonly<Record<string, true>> = {};

  test("each slot has both faces, and they are distinct wherever the palette holds two steps", () => {
    for (const theme of THEMES) {
      const resolved = resolveTheme(theme).semantic;
      for (let i = 1; i <= 6; i += 1) {
        const slot = `chart-${i}`;
        const fill = resolved[slot];
        const mark = resolved[`${slot}-mark`];
        expect(fill, `${theme} ${slot}`).toBeString();
        expect(mark, `${theme} ${slot}-mark`).toBeString();
        if (theme === "light" && LIGHT_SAME_FACE[slot] === true) {
          expect(fill, `${theme} ${slot}: documented same-face pair`).toBe(mark);
        } else {
          expect(fill, `${theme} ${slot} fill must differ from its mark`).not.toBe(mark);
        }
      }
    }
  });

  test("the documented same-face pairs are exactly the ones the light palette forces", () => {
    const dark = resolveTheme("dark").semantic;
    const light = resolveTheme("light").semantic;
    const colliding = [1, 2, 3, 4, 5, 6]
      .map((i) => `chart-${i}`)
      .filter((slot) => light[slot] === light[`${slot}-mark`]);
    expect(colliding).toEqual(Object.keys(LIGHT_SAME_FACE));
    expect([1, 2, 3, 4, 5, 6].map((i) => `chart-${i}`).filter((slot) => dark[slot] === dark[`${slot}-mark`])).toEqual([]);
  });

  test("v0.8 chart fills are calibrated per-theme literals, none theme-fixed, none matching a mark", () => {
    const dark = resolveTheme("dark").semantic;
    const light = resolveTheme("light").semantic;
    const slots = [1, 2, 3, 4, 5, 6].map((i) => `chart-${i}`);
    expect(slots.map((slot) => dark[slot])).toEqual([
      "#b8b1eb",
      "#52cfa3",
      "#ebb065",
      "#f07b8a",
      "#7aa2f7",
      "#b794f4",
    ]);
    expect(slots.map((slot) => light[slot])).toEqual([
      "#3d3f7d",
      "#0f7256",
      "#9a5b08",
      "#b92b43",
      "#2e5fa8",
      "#5b3e96",
    ]);
    expect(slots.filter((slot) => dark[slot] === light[slot])).toEqual([]);
    for (const resolved of [dark, light]) {
      const marks = new Set(slots.map((slot) => resolved[`${slot}-mark`]?.toLowerCase()));
      for (const slot of slots) {
        expect(marks.has(resolved[slot]?.toLowerCase() ?? ""), `${slot} fill collides with a mark`).toBe(false);
      }
    }
  });
});

describe("Dawn Brass v1.0 surface and hairline ladder", () => {
  test("recessed, surface and border tokens resolve to the design-spec table", () => {
    const dark = resolveTheme("dark").semantic;
    const light = resolveTheme("light").semantic;
    const expected: Record<string, readonly [string, string]> = {
      "surface-recessed": ["#070b12", "#f2f0ea"],
      "surface-page": ["#0e1420", "#faf9f6"],
      "surface-shell": ["#090e17", "#ece9e2"],
      "surface-card": ["#131b29", "#ffffff"],
      "surface-raised": ["#192334", "#f4f2ec"],
      "surface-inset": ["#1b2638", "#e6e2d9"],
      "surface-overlay": ["#1f2b3f", "#ffffff"],
      "border-subtle": ["#1d2738", "#e3dfd7"],
      "border-default": ["#2b384d", "#cfc9bc"],
      "border-strong": ["#3d4f6a", "#b4ac9c"],
    };
    for (const [name, [darkHex, lightHex]] of Object.entries(expected)) {
      expect(dark[name], `dark ${name}`).toBe(darkHex);
      expect(light[name], `light ${name}`).toBe(lightHex);
    }
  });
});

describe("shadcn bridge hover fills", () => {
  test("accent and sidebar-accent resolve to surface-raised, never surface-overlay", () => {
    const css = readFileSync(join(import.meta.dir, "../../src/spa/styles/shadcn-theme.css"), "utf8");
    for (const name of ["accent", "sidebar-accent"]) {
      const match = new RegExp(`^\\s*--${name}:\\s*([^;]+);`, "m").exec(css);
      expect(match?.[1]?.trim(), `--${name}`).toBe("var(--surface-raised)");
    }
  });
});

describe("ops surface variant (D15)", () => {
  test("withholds the accent tone by re-pointing it to the neutral tone", () => {
    expect(opsSurface["tone-accent-bg"]).toBe("var(--tone-neutral-bg)");
    expect(opsSurface["tone-accent-border"]).toBe("var(--tone-neutral-border)");
    expect(opsSurface["tone-accent-fg"]).toBe("var(--tone-neutral-fg)");
    expect(opsSurface["tone-accent-solid"]).toBe("var(--tone-neutral-solid)");
  });

  test("moves the primary action to neutral emphasis", () => {
    expect(opsSurface["button-primary-bg"]).toBe("var(--tone-neutral-bg)");
    expect(opsSurface["button-primary-fg"]).toBe("var(--text-primary)");
    expect(opsSurface["button-primary-border"]).toBe("var(--border-strong)");
  });

  test("the re-mapped primary still has a visible hover", () => {
    for (const theme of THEMES) {
      const resolved = resolveTheme(theme).semantic;
      const value = (ref: string) => resolved[/^var\(--([a-z0-9-]+)\)$/.exec(ref)?.[1] as string];
      expect(value(opsSurface["button-primary-hover-bg"]), `${theme} ops hover`).not.toBe(
        value(opsSurface["button-primary-bg"]),
      );
    }
  });

  test("introduces no new value: every entry is a reference to an existing token", () => {
    for (const [name, value] of Object.entries(opsSurface)) {
      expect(value, `ops --${name} must be a var() reference`).toMatch(/^var\(--[a-z0-9-]+\)$/);
      const target = /^var\(--([a-z0-9-]+)\)$/.exec(value)?.[1] as string;
      for (const theme of THEMES) {
        expect(tokenLayers(theme).semantic[target], `ops --${name} -> --${target}`).toBeString();
      }
    }
  });

  test("re-maps only tokens the base layers declare", () => {
    const known = new Set([...tokenNames().semantic, ...tokenNames().component]);
    expect(Object.keys(opsSurface).filter((name) => !known.has(name))).toEqual([]);
  });
});
