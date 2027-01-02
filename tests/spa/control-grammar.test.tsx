import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Button, Tabs, TabsList, TabsTrigger } from "../../src/design-system";
import { FlowSection } from "../../src/design-system/patterns/flow-section";
import { PageHeader } from "../../src/spa/components/PageHeader";
import { AppInsightsTab } from "../../src/spa/pages/AppInsightsTab";

describe("unified tab and control grammar (AC-3)", () => {
  test("Tabs line variant is compact 13px on one hairline with a lavender active underline", () => {
    const html = renderToStaticMarkup(
      createElement(
        Tabs,
        { value: "one" },
        createElement(
          TabsList,
          { variant: "line" },
          createElement(TabsTrigger, { value: "one" }, "One"),
          createElement(TabsTrigger, { value: "two" }, "Two"),
        ),
      ),
    );
    const [listTag = ""] = html.match(/<div[^>]*data-slot="tabs-list"[^>]*>/) ?? [];
    expect(listTag).toContain("border-b");
    expect(listTag).toContain("border-(--border-subtle)");
    expect(listTag).toContain("p-0");

    const triggers = html.match(/<button[^>]*data-slot="tabs-trigger"[^>]*>/g) ?? [];
    expect(triggers).toHaveLength(2);
    for (const trigger of triggers) {
      expect(trigger).toContain("text-(length:--typo-label-13-size)");
      expect(trigger).not.toContain("--typo-heading-16");
      expect(trigger).toContain("text-(--text-muted)");
      expect(trigger).toContain("data-[state=active]:text-(--text-primary)");
      expect(trigger).toContain("after:bg-(--tone-accent-fg)");
      expect(trigger).toContain("after:bottom-0");
    }
  });

  test("PageHeader leaves the single page divider to TabsList or FlowSection, and FlowSection never doubles its last child's bottom rule", () => {
    const header = renderToStaticMarkup(createElement(PageHeader, { title: "Repo", actions: createElement(Button, null, "Run") }));
    const [headerTag = ""] = header.match(/<header[^>]*>/) ?? [];
    expect(headerTag).not.toContain("border-b");
    expect(header).toContain("ml-auto");
    expect(header).toContain("justify-end");

    const section = renderToStaticMarkup(createElement(FlowSection, { title: "Section" }, createElement("div", { className: "border-b" })));
    const [sectionTag = ""] = section.match(/<section[^>]*>/) ?? [];
    expect(sectionTag).toContain("border-b border-(--border-subtle)");
    expect(sectionTag).toContain("last:border-b-0");
    expect(sectionTag.replaceAll("&amp;", "&").replaceAll("&gt;", ">")).toContain("[&>:last-child]:border-b-0");
  });

  test("Button destructive is soft danger and disabled states use disabled tokens without opacity dimming", () => {
    const danger = renderToStaticMarkup(createElement(Button, { variant: "destructive" }, "Remove"));
    const disabled = renderToStaticMarkup(createElement(Button, { disabled: true }, "Saving"));
    expect(danger).toContain("bg-(--button-danger-bg)");
    expect(danger).toContain("text-(--button-danger-fg)");
    expect(danger).toContain("border-(--button-danger-border)");
    expect(danger).not.toContain("bg-destructive");
    expect(disabled).toContain("disabled:bg-(--button-disabled-bg)");
    expect(disabled).toContain("disabled:text-(--button-disabled-fg)");
    expect(disabled).toContain("disabled:opacity-100");
    expect(disabled).not.toContain("disabled:opacity-50");
  });

  test("AppInsightsTab workspace tabs use single-hairline line tabs and compact window/repo controls", () => {
    const html = renderToStaticMarkup(
      createElement(AppInsightsTab, {
        locale: "zh_CN",
        scope: { kind: "workspace" },
        search: { tab: "settings", window: "30", repo: "", pr: "", section: "quality" },
        onSearch: () => {},
        canManage: false,
      }),
    );
    expect(html).toContain('role="tablist"');
    const [tablistTag = ""] = html.match(/<div[^>]*role="tablist"[^>]*>/) ?? [];
    expect(tablistTag).toContain('data-variant="line"');
    expect(tablistTag).toContain('data-orientation="horizontal"');
    expect(tablistTag).toContain("group/tabs");
    expect(tablistTag).toContain("border-b-0");
    expect(tablistTag).toContain("border-(--border-subtle)");

    const tabs = html.match(/<button[^>]*role="tab"[^>]*>/g) ?? [];
    expect(tabs).toHaveLength(3);
    for (const tab of tabs) {
      expect(tab).toContain('data-slot="tabs-trigger"');
      expect(tab).toContain("text-(length:--typo-label-13-size)");
      expect(tab).not.toContain("heading-16");
      expect(tab).not.toContain("shadow-[inset_0_-2px");
    }
    const active = tabs.find((tag) => tag.includes('data-state="active"')) ?? "";
    expect(active).toContain('data-section="quality"');
    expect(active).toContain('aria-selected="true"');

    const [tabsRowTag = ""] = html.match(/<div[^>]*><div[^>]*role="tablist"/) ?? [];
    expect(tabsRowTag).toContain("border-b border-(--border-subtle)");
    const [segmentTag = ""] = html.match(/<div[^>]*data-slot="insights-window-segment"[^>]*>/) ?? [];
    expect(segmentTag).toContain('role="group"');
    expect(segmentTag).toContain("rounded-(--radius-pill)");
    const windowButtons = html.match(/<button[^>]*aria-pressed="(?:true|false)"[^>]*>/g) ?? [];
    expect(windowButtons).toHaveLength(3);
    expect(windowButtons.some((button) => button.includes('aria-pressed="true"'))).toBe(true);
    expect(windowButtons.every((button) => button.includes("orbit-segmented-item"))).toBe(true);
    expect(html).not.toContain('data-slot="toggle-group"');
    expect(html).not.toContain('data-slot="toggle-group-item"');
  });

  test("AppInsightsTab inside repository detail uses underline-free segment tabs so nested lines never double up", () => {
    const html = renderToStaticMarkup(
      createElement(AppInsightsTab, {
        locale: "zh_CN",
        scope: { kind: "target", targetId: "tgt_1" },
        search: { tab: "settings", window: "30", repo: "", pr: "", section: "quality" },
        onSearch: () => {},
        canManage: false,
      }),
    );
    const [toolbarTag = ""] = html.match(/<div[^>]*role="region"[^>]*>/) ?? [];
    expect(toolbarTag).not.toContain("border-b");
    const [tablistTag = ""] = html.match(/<div[^>]*role="tablist"[^>]*>/) ?? [];
    expect(tablistTag).toContain('data-variant="segment"');
    expect(tablistTag).not.toContain("border-b");
    const tabs = html.match(/<button[^>]*role="tab"[^>]*>/g) ?? [];
    expect(tabs).toHaveLength(3);
    for (const tab of tabs) {
      expect(tab).not.toContain("after:bg-");
      expect(tab).not.toContain("border-b-2");
    }
    expect(html).not.toContain('data-slot="searchable-combobox"');
  });
});
