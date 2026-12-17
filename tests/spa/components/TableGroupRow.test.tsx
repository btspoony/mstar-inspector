import { describe, expect, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Table, TableBody } from "../../../src/design-system";
import { TableGroupRow } from "../../../src/spa/components/TableGroupRow";

const render = (props: {
  colSpan: number;
  title: ReactNode;
  count: ReactNode;
  hint?: ReactNode;
}) =>
  renderToStaticMarkup(
    createElement(
      Table,
      null,
      createElement(TableBody, null, createElement(TableGroupRow, props)),
    ),
  );

describe("TableGroupRow", () => {
  test("renders the title and count inline beside each other, never trailing", () => {
    const html = render({ colSpan: 5, title: "Bots I created", count: 2 });
    expect(html).toContain('data-slot="table-group-row"');
    expect(html).toMatch(/colspan="5"/i);
    expect(html).toContain("inline-flex items-center gap-2");
    expect(html).not.toContain("justify-between");
    const titleAt = html.indexOf(">Bots I created<");
    const countAt = html.indexOf(">2<");
    expect(titleAt).toBeGreaterThanOrEqual(0);
    expect(countAt).toBeGreaterThan(titleAt);
    expect(countAt - titleAt).toBeLessThan(120);
  });

  test("omits the hint when absent and renders it when supplied", () => {
    expect(render({ colSpan: 2, title: "Owned", count: 0 })).not.toContain("Editable here");
    expect(render({ colSpan: 2, title: "Owned", count: 0, hint: "Editable here" })).toContain(
      "Editable here",
    );
  });
});
