import { describe, expect, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Table, TableBody } from "../../../src/design-system";
import { TableGroupRow } from "../../../src/spa/components/TableGroupRow";
import { withMarkup } from "../dom";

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
  test("renders title and count in one grouped cell, title before count", async () => {
    const html = render({ colSpan: 5, title: "Bots I created", count: 2 });
    await withMarkup(html, (container) => {
      const groupRows = container.querySelectorAll('[data-slot="table-group-row"]');
      expect(groupRows).toHaveLength(1);
      const cells = groupRows[0]!.querySelectorAll("td[colspan='5']");
      expect(cells).toHaveLength(1);
      const text = cells[0]!.textContent ?? "";
      expect(text).toBe("Bots I created2");
      expect(text.indexOf("Bots I created")).toBeLessThan(text.indexOf("2"));
    });
  });

  test("omits the hint when absent and renders it when supplied", () => {
    expect(render({ colSpan: 2, title: "Owned", count: 0 })).not.toContain("Editable here");
    expect(render({ colSpan: 2, title: "Owned", count: 0, hint: "Editable here" })).toContain(
      "Editable here",
    );
  });
});
