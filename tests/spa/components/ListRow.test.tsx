import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ListRow, ListRowGroup } from "../../../src/spa/components/ListRow";
import { StatusBadge } from "../../../src/design-system";

const PRIMITIVE_STEP = /--(?:background|gray|gray-alpha|brand|blue|red|amber|green|purple)-[0-9a-z]+/;

const html = renderToStaticMarkup(
  createElement(
    ListRowGroup,
    null,
    createElement(ListRow, {
      identity: "sk-proj-…4f2a",
      status: createElement(StatusBadge, { tone: "success" }, "Active"),
      meta: "Used 3 days ago",
      actions: createElement("button", null, "Revoke"),
    }),
    createElement(ListRow, {
      identity: "sk-live-…91cd",
      meta: "Never used",
    }),
  ),
);

const between = (from: string, to: string) => {
  const start = html.indexOf(from);
  const end = to ? html.indexOf(to) : html.length;
  return html.slice(start, end);
};

describe("ListRowGroup", () => {
  test("container divides rows by hairlines without an outer box or radius", () => {
    const groupTag = html.slice(0, html.indexOf(">"));
    const groupClasses = groupTag.match(/class="([^"]*)"/)?.[1]?.split(" ") ?? [];
    expect(html).toContain('data-slot="list-row-group"');
    expect(groupClasses).toContain("overflow-hidden");
    expect(groupClasses).toContain("divide-y");
    expect(groupClasses).toContain("divide-(--border-subtle)");
    expect(groupClasses.filter((name) => name.startsWith("border"))).toEqual([]);
    expect(groupClasses.filter((name) => name.startsWith("rounded"))).toEqual([]);
    expect(html).not.toMatch(PRIMITIVE_STEP);
  });

  test("rows are the group's children, divided from each other", () => {
    const group = between('data-slot="list-row-group"', "");
    expect(group).toContain("divide-y");
    expect(group.match(/data-slot="list-row"/g)).toHaveLength(2);
  });
});

describe("ListRow", () => {
  test("slots render in the fixed identity → status → meta → actions order", () => {
    const identity = html.indexOf('data-slot="list-row-identity"');
    const status = html.indexOf('data-slot="list-row-status"');
    const meta = html.indexOf('data-slot="list-row-meta"');
    const actions = html.indexOf('data-slot="list-row-actions"');
    expect(identity).toBeGreaterThan(-1);
    expect(identity).toBeLessThan(status);
    expect(status).toBeLessThan(meta);
    expect(meta).toBeLessThan(actions);
  });

  test("identity renders the caller's id on the mono stack", () => {
    const identity = between('data-slot="list-row-identity"', 'data-slot="list-row-status"');
    expect(identity).toContain("sk-proj-…4f2a");
    expect(identity).toContain("font-mono");
    expect(identity).toContain("min-w-19");
  });

  test("meta renders the caller's line in its own slot", () => {
    const meta = between('data-slot="list-row-meta"', 'data-slot="list-row-actions"');
    expect(meta).toContain("Used 3 days ago");
  });

  test("row padding, column gap and trailing action placement", () => {
    const row = between('data-slot="list-row"', 'data-slot="list-row-identity"');
    const rowClasses = row.match(/class="([^"]*)"/)?.[1]?.split(" ") ?? [];
    expect(row).not.toContain("py-[9px]");
    expect(rowClasses).not.toContain("bg-(--surface-inset)");
    expect(rowClasses).toContain("hover:bg-(--surface-inset)");
    expect(rowClasses).toContain("h-(--row-h-compact)");
    expect(rowClasses).toContain("max-md:h-auto");
    expect(rowClasses).not.toContain("min-h-(--row-h-compact)");
    expect(rowClasses).toContain("flex-wrap");
    expect(rowClasses).toContain("md:flex-nowrap");
    expect(row).toContain("px-3");
    expect(row).toContain("md:gap-x-3");
    const actions = between('data-slot="list-row-actions"', "</div>");
    expect(actions).toContain("ml-auto");
    expect(actions).toContain("Revoke");
  });

  test("mobile wraps meta onto its own auto-height line with min-w-0 truncation", () => {
    const row = between('data-slot="list-row"', 'data-slot="list-row-identity"');
    const identity = between('data-slot="list-row-identity"', 'data-slot="list-row-status"');
    const meta = between('data-slot="list-row-meta"', 'data-slot="list-row-actions"');
    expect(row).toContain('class="flex h-(--row-h-compact) max-md:h-auto');
    expect(row).not.toContain("min-h-(--row-h-compact)");
    expect(identity).toContain("min-w-19");
    expect(identity).toContain("truncate");
    expect(meta).toContain("max-md:basis-full");
    expect(meta).toContain("max-md:order-3");
    expect(meta).toContain("min-w-0");
    expect(meta).toContain("truncate");
    const actions = between('data-slot="list-row-actions"', "</div>");
    expect(actions).toContain("max-md:order-2");
  });

  test("an omitted meta slot renders no meta wrapper on narrow or wide screens", () => {
    const bare = renderToStaticMarkup(
      createElement(ListRow, { identity: "login-only", status: createElement("span", null, "Role") }),
    );
    expect(bare).not.toContain('data-slot="list-row-meta"');
  });

  test("an omitted slot renders no empty node", () => {
    const secondRow = html.slice(html.indexOf("sk-live-…91cd"));
    expect(secondRow).toContain('data-slot="list-row-meta"');
    expect(secondRow).not.toContain('data-slot="list-row-status"');
    expect(secondRow).not.toContain('data-slot="list-row-actions"');
  });

  test("the actions slot separates multiple controls with the control gap", () => {
    const actions = between('data-slot="list-row-actions"', "</div>");
    expect(actions).toContain("gap-(--spacing-2)");
  });

  test("no literal color values", () => {
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(html).not.toContain("rgb(");
  });
});
