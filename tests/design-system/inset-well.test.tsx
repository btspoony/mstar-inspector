import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { InsetWell, InsetWellRow } from "../../src/design-system";

describe("InsetWell pattern", () => {
  test("list variant renders a framed resting sub-panel on surface-page with control radius", () => {
    const html = renderToStaticMarkup(
      createElement(
        InsetWell,
        { as: "ul", variant: "list" },
        createElement(InsetWellRow, { as: "li" }, "Row"),
      ),
    );
    expect(html).toContain("<ul");
    expect(html).toContain('data-slot="inset-well"');
    expect(html).toContain('data-well-variant="list"');
    expect(html).toContain("divide-y");
    expect(html).toContain("border-(--border-default)");
    expect(html).toContain("bg-(--surface-page)");
    expect(html).toContain("rounded-(--radius-control)");
    expect(html).toContain("overflow-hidden");
    expect(html).toContain('data-slot="inset-well-row"');
    expect(html).toContain("px-4 py-3.5");
    expect(html).toContain("hover:bg-(--surface-inset)");
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  test("dashed and plain variants frame notices and blocks without hover", () => {
    const dashed = renderToStaticMarkup(
      createElement(InsetWell, { variant: "dashed", "data-slot": "upgrade-notice" }, "Upgrade"),
    );
    expect(dashed).toContain('data-slot="upgrade-notice"');
    expect(dashed).toContain('data-well-variant="dashed"');
    expect(dashed).toContain("border-dashed");
    expect(dashed).toContain("border-(--border-default)");
    expect(dashed).toContain("bg-(--surface-page)");
    expect(dashed).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const plain = renderToStaticMarkup(createElement(InsetWell, { variant: "plain" }, "Block"));
    expect(plain).toContain('data-slot="inset-well"');
    expect(plain).toContain('data-well-variant="plain"');
    expect(plain).toContain("border-(--border-default)");
    expect(plain).toContain("bg-(--surface-page)");
    expect(plain).toContain("p-4");
  });

  test("InsetWellRow supports compact density, non-interactive rows, and data-slot overrides", () => {
    const html = renderToStaticMarkup(
      createElement(
        InsetWellRow,
        { as: "div", density: "compact", interactive: false, "data-slot": "custom-row" },
        "Empty",
      ),
    );
    expect(html).toContain("<div");
    expect(html).toContain('data-slot="custom-row"');
    expect(html).toContain("px-3.5 py-2.5");
    expect(html).not.toContain("hover:bg-(--surface-inset)");
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
