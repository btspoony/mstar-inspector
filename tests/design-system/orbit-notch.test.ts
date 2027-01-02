import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { StatusBadge, buttonVariants } from "../../src/design-system";
import { components } from "../../src/design-system/tokens/components";

const REPO = join(import.meta.dir, "../..");

const read = (path: string): string => readFileSync(join(REPO, path), "utf8");

/** Innermost-brace-safe extraction of every at-rule body whose header matches `header`. */
function atRuleBodies(css: string, header: RegExp): string[] {
  const bodies: string[] = [];
  for (const match of css.matchAll(new RegExp(header.source, "g"))) {
    const open = css.indexOf("{", (match.index ?? 0) + match[0].length);
    if (open === -1) continue;
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          bodies.push(css.slice(open + 1, i));
          break;
        }
      }
    }
  }
  return bodies;
}

/** T1-owned source files; static HTML prototypes are design artifacts, not SPA source. */
function ownedSourceFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(css|ts|tsx)$/.test(entry.name)) files.push(full);
    }
  };
  walk(join(REPO, "src/spa/styles"));
  walk(join(REPO, "src/design-system"));
  files.push(
    join(REPO, "src/spa/Layout.tsx"),
    join(REPO, "src/spa/components/AppSidebar.tsx"),
    join(REPO, "src/spa/components/CommandPalette.tsx"),
  );
  return files;
}

const THEME_CSS = read("src/spa/styles/shadcn-theme.css");
const FUSED_MEDIA_HEADER = /@media\s*\(\s*min-width\s*:\s*851px\s*\)/;
const FUSED_MEDIA_BODIES = atRuleBodies(THEME_CSS, FUSED_MEDIA_HEADER);
const FUSED_MEDIA = FUSED_MEDIA_BODIES.join("\n");

describe("orbit-notch: zero vertical edge highlight bars", () => {
  test("no T1-owned source carries inset 2px 0 or a 2/3px left border bar", () => {
    const violations: string[] = [];
    for (const file of ownedSourceFiles()) {
      const source = readFileSync(file, "utf8");
      const patterns = [/inset[_ ]2px[_ ]0\b/i, /border-left\s*:\s*[23]px\b/i];
      for (const pattern of patterns) {
        if (pattern.test(source)) violations.push(`${relative(REPO, file)} :: ${pattern}`);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("orbit-notch CSS grammar in shadcn-theme.css", () => {
  test("the desktop fused concave-fillet tab is scoped to @media (min-width: 851px) with a -1px seam erase", () => {
    expect(FUSED_MEDIA_BODIES.length).toBeGreaterThan(0);
    expect(FUSED_MEDIA).toMatch(/margin-right\s*:\s*-1px\b/);
  });

  test("mobile drawer/overlay rules are not inside the 851px media block", () => {
    expect(FUSED_MEDIA_BODIES.length).toBeGreaterThan(0);
    for (const body of FUSED_MEDIA_BODIES) {
      expect(body).not.toMatch(/position\s*:\s*fixed\b/);
      expect(body).not.toMatch(/z-index\s*:\s*45\b/);
    }
  });

  test("prefers-reduced-motion: reduce disables transitions", () => {
    const bodies = atRuleBodies(THEME_CSS, /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
    expect(bodies.length).toBeGreaterThan(0);
    const body = bodies.join("\n");
    expect(body).toMatch(/transition/);
    expect(body).toMatch(/(?:none|0(?:\.0+)?m?s)\b/);
  });

  test("exports a ticket-stub notch pattern class or token", () => {
    expect(THEME_CSS).toMatch(/\.orbit-ticket-notch\b|--ticket-notch-[a-z0-9-]+\s*:/i);
  });

  test("declares capsule 999px chrome and a bottom-0 gradient tab indicator", () => {
    expect(THEME_CSS).toMatch(/999px/);
    expect(THEME_CSS).toMatch(/bottom\s*:\s*0\b/);
    expect(THEME_CSS).toMatch(/gradient\(/);
  });

  test("declares a unified :focus-visible ring on the focus token", () => {
    const rules = [...THEME_CSS.matchAll(/([^{}]*:focus-visible[^{}]*)\{([^{}]*)\}/g)];
    expect(rules.length).toBeGreaterThan(0);
    const ringRule = rules.find(
      ([, selector, body]) =>
        /(?:outline|box-shadow|ring)\s*:/.test(body ?? "") &&
        /(?:--focus-ring|--ring\b)/.test(body ?? "") &&
        selector !== undefined,
    );
    expect(ringRule).toBeDefined();
  });

  test("sidebar hover shares the active silhouette on desktop and pill fallback elsewhere", () => {
    expect(THEME_CSS).toMatch(/\[data-slot="sidebar-menu-button"\],\s*\.orbit-nav-item\s*\{[^}]*border-radius:\s*999px/);
    expect(FUSED_MEDIA).toMatch(/border-radius:\s*18px\s+0\s+0\s+18px/);
    expect(FUSED_MEDIA).toMatch(/border-right:\s*0\b/);
    expect(FUSED_MEDIA).toContain("var(--orbit-fill-nav-tab)");
    expect(FUSED_MEDIA).toContain("var(--orbit-rim-nav-tab)");
    const navFillDecls = [...THEME_CSS.matchAll(/--orbit-fill-nav(?:-tab)?\s*:\s*([^;]+);/g)].map(
      (match) => match[1] ?? "",
    );
    expect(navFillDecls).toHaveLength(4);
    for (const value of navFillDecls) {
      expect(value).not.toContain("--surface-raised");
    }
  });

  test("button-secondary stays legible inside surface-card panels through tokens and primitive", () => {
    expect(components["button-secondary-bg"]).not.toBe(components["card-bg"]);
    const secondaryClasses = buttonVariants({ variant: "secondary" });
    expect(secondaryClasses).toContain("border-(--button-secondary-border)");
    expect(THEME_CSS).toMatch(/--secondary:\s*var\(--button-secondary-bg\)/);
    expect(THEME_CSS).toContain('[data-variant="secondary"]:not(:disabled):hover');
  });
});

describe("StatusBadge bare default", () => {
  test("defaults strength to bare and renders icon/word without the pill fill", () => {
    const html = renderToStaticMarkup(createElement(StatusBadge, { tone: "neutral" }, "x"));
    expect(html).toContain('data-strength="bare"');
    const classes = /class="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(classes).not.toContain("rounded-(--radius-pill)");
    expect(classes).not.toMatch(/(?:^|\s)bg-\(--tone-/);
  });
});

describe("orbit-notch shell contracts", () => {
  test("Layout resolves task-driven measures and drops the global 1080px cap", () => {
    const layout = read("src/spa/Layout.tsx");
    expect(layout).not.toContain("max-w-[1080px]");
    const widths = [...layout.matchAll(/max-w-\[(\d+)px\]/g)].map((match) => Number(match[1]));
    expect(widths).toContain(1280);
    expect(widths).toContain(880);
    expect(
      widths.some((width) => width >= 800 && width <= 960 && width !== 880),
      `settings/config measure in 800-960px, saw ${widths.join(", ")}`,
    ).toBe(true);
    expect(
      widths.some((width) => width >= 560 && width <= 720),
      `onboarding measure in 560-720px, saw ${widths.join(", ")}`,
    ).toBe(true);
  });

  test("AppSidebar replaces the active vertical gold bar and keeps the sidebar IA hooks", () => {
    const sidebar = read("src/spa/components/AppSidebar.tsx");
    expect(sidebar).not.toContain("before:w-0.5");
    const goldBeforeLines = sidebar
      .split("\n")
      .filter((line) => line.includes("before:") && line.includes("brand-mark-gold"));
    expect(goldBeforeLines).toEqual([]);
    expect(sidebar).toContain("model.groups");
    expect(sidebar).toContain("model.operatorLink");
  });
});
