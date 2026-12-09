import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PageHeader } from "../../../src/spa/components/PageHeader";
import { MetricBand } from "../../../src/spa/components/MetricBand";
import { StatusBadge } from "../../../src/design-system/patterns/status-badge";

const render = (props: Parameters<typeof PageHeader>[0]) =>
  renderToStaticMarkup(createElement(PageHeader, props));

describe("PageHeader", () => {
  test("the title is the band's one heading", () => {
    const html = render({ title: "Apps" });
    expect(html).toStartWith('<header data-slot="page-header"');
    expect(html.match(/<h1 /g)).toHaveLength(1);
    expect(html).toContain('<h1 data-slot="page-header-title"');
    expect(html).toContain(">Apps</h1>");
  });

  test("subtitle is optional and follows the title", () => {
    const bare = render({ title: "Apps" });
    expect(bare).not.toContain('data-slot="page-header-subtitle"');

    const html = render({ title: "Members", description: "Visible to members" });
    expect(html).toContain('data-slot="page-header-subtitle"');
    expect(html).toContain(">Visible to members</p>");
    expect(html.indexOf("<h1")).toBeLessThan(html.indexOf("Visible to members"));
  });

  test("actions sit beside the title, above the subtitle, grouped so tags cannot drift apart", () => {
    const html = render({
      title: "Apps",
      actions: [
        createElement(StatusBadge, { key: "status", tone: "success" }, "Active"),
        createElement(StatusBadge, { key: "origin", tone: "accent" }, "Installed"),
      ],
      description: "One per repository",
    });
    // Both tags share one flex group inside the title row; each is not its own
    // row child, which is what let wrapping split them across lines.
    const groupStart = html.indexOf('data-slot="page-header-actions"');
    const group = html.slice(groupStart, html.indexOf("</div>", groupStart));
    expect(groupStart).toBeGreaterThan(html.indexOf("</h1>"));
    expect(group).toContain("flex");
    expect(group).toContain("flex-wrap");
    expect(group).toContain("Active");
    expect(group).toContain("Installed");
    expect(html.indexOf("Active")).toBeLessThan(html.indexOf("One per repository"));
    expect(html.indexOf("Installed")).toBeLessThan(html.indexOf("One per repository"));
  });

  test("back-link slot renders above the title", () => {
    const html = render({
      title: "demo",
      backLink: createElement("a", { href: "/dashboard/apps" }, "Back to Apps"),
    });
    expect(html).toContain('<a href="/dashboard/apps">Back to Apps</a>');
    expect(html.indexOf("Back to Apps")).toBeLessThan(html.indexOf("<h1"));
  });

  test("the metric band rides the same plane, under the title block", () => {
    const html = render({
      title: "Apps",
      description: "Each App serves many repositories",
      metrics: createElement(MetricBand, {
        metrics: [
          { key: "Apps", value: 3 },
          { key: "Enabled", value: 2 },
        ],
      }),
    });
    const band = html.indexOf('data-slot="metric-band"');
    expect(band).toBeGreaterThan(html.indexOf("Each App serves many repositories"));
    expect(band).toBeLessThan(html.lastIndexOf("</header>"));
  });

  test("renders no wrapper content of its own", () => {
    const html = render({ title: "Apps" });
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<a ");
    expect(html.match(/<header /g)).toHaveLength(1);
  });
});
