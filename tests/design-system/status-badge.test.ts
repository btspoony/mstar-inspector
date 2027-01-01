import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  StatusBadge,
  type StatusStrength,
  type StatusTone,
} from "../../src/design-system";
import { PALETTE_UTILITY_SOURCE } from "../helpers/tailwind-palette";

const TONES: readonly StatusTone[] = ["neutral", "accent", "success", "warn", "danger"];
const STRENGTHS: readonly StatusStrength[] = ["bare", "quiet", "soft", "solid"];

const PALETTE_UTILITY = new RegExp(PALETTE_UTILITY_SOURCE);

const render = (tone: StatusTone, extra: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(StatusBadge, { tone, ...extra }, "Active"));

const classList = (html: string): string => / class="([^"]*)"/.exec(html)?.[1] ?? "";

const paints = (classes: string, property: "bg" | "border" | "text"): string[] =>
  [
    ...classes.matchAll(
      new RegExp(`(?<![\\w-])${property}-\\(--([a-z0-9-]+)\\)|(?<![\\w-])${property}-(transparent)`, "g"),
    ),
  ].map((match) => match[1] ?? (match[2] as string));

describe("StatusBadge", () => {
  test("every tone × strength renders its own identity, the caller's label, and the strength's paint", () => {
    const faces = new Set<string>();
    for (const tone of TONES) {
      for (const strength of STRENGTHS) {
        const html = render(tone, { strength });
        const face = `${tone} × ${strength}`;
        expect(html, face).toContain(`data-tone="${tone}" data-strength="${strength}"`);
        expect(html, face).toContain(">Active</span>");
        faces.add(html);

        const classes = classList(html);
        const [fill] = paints(classes, "bg");
        const [edge] = paints(classes, "border");
        const [label] = paints(classes, "text");

        expect(classes, face).not.toMatch(/#[0-9a-f]{3,8}\b/i);
        expect(classes, face).not.toMatch(PALETTE_UTILITY);

        if (strength === "bare") {
          expect(fill, face).toBeUndefined();
          expect(edge, face).toBeUndefined();
          expect(label, face).toBe(`tone-${tone}-fg`);
          expect(classes, face).not.toContain("rounded-(--radius-pill)");
        }
        if (strength === "quiet") {
          expect(fill, face).toBe("transparent");
          expect(edge, face).toBe(`tone-${tone}-border`);
          expect(label, face).toBe(`tone-${tone}-fg`);
        }
        if (strength === "soft") {
          expect(fill, face).toBe(`tone-${tone}-bg`);
          expect(edge, face).toBe(`tone-${tone}-border`);
          expect(label, face).toBe(`tone-${tone}-fg`);
        }
        if (strength === "solid") {
          expect(fill, face).toBe(`tone-${tone}-solid`);
          expect(edge, face).toBe("transparent");
          expect(label, face).toBe(tone === "accent" ? "on-brand" : "surface-page");
        }
      }
    }
    expect(faces.size).toBe(TONES.length * STRENGTHS.length);
  });

  test("strength defaults to the bare status face", () => {
    const html = render("success");
    expect(html).toContain('data-strength="bare"');
    expect(classList(html)).not.toContain("rounded-(--radius-pill)");
  });

  test("bare uses 12px/16px/500 with a 14px tone glyph and 5px gap", () => {
    for (const tone of TONES) {
      const html = render(tone);
      const classes = classList(html);
      expect(classes, tone).toContain("text-(length:--typo-meta-12-size)");
      expect(classes, tone).toContain("leading-(--typo-meta-12-line)");
      expect(classes, tone).toContain("font-medium");
      expect(classes, tone).toContain("gap-1.25");
      expect(html, tone).toContain('data-slot="status-badge-icon"');
      expect(html, tone).toContain('aria-hidden="true"');
      expect(html, tone).toContain("size-3.5");
      expect(html, tone).not.toMatch(/(?:^|\s)(bg|border)-/);
      expect(html, tone).toContain(`text-(--tone-${tone}-fg)`);
    }
  });

  test("each tone carries its own default glyph", () => {
    expect(render("neutral")).toContain('stroke-dasharray="3"');
    expect(render("accent")).toContain('d="M12 3a9 9 0 0 1 9 9"');
    expect(render("success")).toContain('d="M8.5 12.2l2.3 2.3 4.8-5"');
    expect(render("warn")).toContain('d="M12 8.5v4.5M12 15.8v0.2"');
    expect(render("danger")).toContain('d="M8.5 12h7"');
  });

  test("icon overrides the bare glyph and icon={null} hides it", () => {
    const custom = render("success", {
      icon: createElement("svg", { "data-slot": "custom-glyph" }),
    });
    expect(custom).toContain('data-slot="custom-glyph"');
    expect(custom).not.toContain('data-slot="status-badge-icon"');

    const hidden = render("success", { icon: null });
    expect(hidden).not.toContain('data-slot="status-badge-icon"');
    expect(hidden).toContain(">Active</span>");
  });

  test("quiet, soft and solid faces keep their pill chrome without a glyph", () => {
    for (const strength of ["quiet", "soft", "solid"] as const) {
      const html = render("neutral", { strength });
      expect(html, strength).not.toContain('data-slot="status-badge-icon"');
      expect(classList(html), strength).toContain("rounded-(--radius-pill)");
    }
  });

  test("a caller cannot spoof the semantic identity", () => {
    const html = render("danger", {
      strength: "quiet",
      "data-tone": "success",
      "data-strength": "solid",
    });
    expect(html).toContain('data-tone="danger" data-strength="quiet"');
    expect(html).not.toContain('data-tone="success"');
    expect(html).not.toContain('data-strength="solid"');
    expect(html.split('data-tone="').length - 1).toBe(1);
    expect(html.split('data-strength="').length - 1).toBe(1);
  });

  test("className merges over the face; other span props pass through", () => {
    const html = render("warn", { className: "ml-2", title: "Paused reviews" });
    expect(html).toContain('title="Paused reviews"');
    expect(html).toContain("ml-2");
    expect(html).toContain('data-tone="warn" data-strength="bare"');
  });
});
