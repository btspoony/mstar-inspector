import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";

const boot: SpaBoot = {
  locale: "en",
  login: "dana",
  name: "Dana",
  workspaceRef: "ws_acme",
  deploymentMode: "self-hosted",
  memberships: [{ id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
};

const tagOf = (html: string, slot: string, element: "div" | "main" = "div"): string => {
  const match = html.match(new RegExp(`<${element}[^>]*data-slot="${slot}"[^>]*>`));
  expect(match, `a <${element}> carrying data-slot="${slot}" renders`).not.toBeNull();
  return match![0];
};

const tierAt = (pathname: string, bootOverrides: Partial<SpaBoot> = {}): string => {
  const markup = renderToStaticMarkup(
    createElement(Layout, {
      boot: { ...boot, ...bootOverrides },
      pathname,
      flash: null,
      children: createElement("p", null, "Page"),
    }),
  );
  const match = markup.match(/max-w-\[(1200|960)px\]/);
  expect(match, `the content wrapper resolves to a measure tier at ${pathname}`).not.toBeNull();
  return match![0];
};

const html = renderToStaticMarkup(
  createElement(
    Layout,
    { boot, pathname: "/dashboard", flash: null, children: createElement("p", null, "Page") },
  ),
);

describe("content measure tier (SSR)", () => {
  test("list/table faces take the wide tier at their real pathnames", () => {
    expect(tierAt("/dashboard/acme/repos")).toBe("max-w-[1200px]");
    expect(tierAt("/dashboard/acme/apps")).toBe("max-w-[1200px]");
    expect(tierAt("/dashboard/acme/members")).toBe("max-w-[1200px]");
    expect(tierAt("/dashboard/acme/bots")).toBe("max-w-[1200px]");
    expect(tierAt("/dashboard/acme/prs")).toBe("max-w-[1200px]");
    expect(tierAt("/dashboard/acme/insights")).toBe("max-w-[1200px]");
  });

  test("prose faces take the narrow tier", () => {
    expect(tierAt("/dashboard/acme/settings")).toBe("max-w-[960px]");
    expect(tierAt("/dashboard/apps/1")).toBe("max-w-[960px]");
  });

  test("a workspace-less boot sees the prose tier even at a list pathname", () => {
    expect(tierAt("/dashboard/acme/repos", { needsWorkspace: true })).toBe("max-w-[960px]");
  });

  test("a support-only boot sees the prose tier even at a list pathname", () => {
    expect(tierAt("/dashboard/acme/repos", { supportOnly: true })).toBe("max-w-[960px]");
  });
});

describe("dashboard shell scroll contract (SSR)", () => {
  test("provider and inset wrappers pin the viewport with hidden overflow", () => {
    const wrapper = tagOf(html, "sidebar-wrapper");
    expect(wrapper).toContain("h-svh");
    expect(wrapper).toContain("overflow-hidden");
    const inset = tagOf(html, "sidebar-inset", "main");
    expect(inset).toContain("h-svh");
    expect(inset).toContain("overflow-hidden");
  });

  test("the content wrapper is the sole vertical scroll container", () => {
    const scrollers = [...html.matchAll(/class="([^"]*overflow-y-auto[^"]*)"/g)].map((m) => m[1]);
    expect(scrollers).toHaveLength(1);
    expect(scrollers[0]).toContain("flex-1");
    expect(scrollers[0]).toContain("min-h-0");
    expect(tagOf(html, "sidebar-wrapper")).not.toContain("overflow-y-auto");
    expect(tagOf(html, "sidebar-inset", "main")).not.toContain("overflow-y-auto");
  });

  test("provider and inset unwrap for print", () => {
    expect(tagOf(html, "sidebar-wrapper")).toContain("print:h-auto");
    expect(tagOf(html, "sidebar-wrapper")).toContain("print:overflow-visible");
    expect(tagOf(html, "sidebar-inset", "main")).toContain("print:h-auto");
    expect(tagOf(html, "sidebar-inset", "main")).toContain("print:overflow-visible");
  });

  test("the content wrapper stops clipping when printed", () => {
    const scrollers = [...html.matchAll(/class="([^"]*overflow-y-auto[^"]*)"/g)].map((m) => m[1]);
    expect(scrollers[0]).toContain("print:overflow-visible");
  });

  test("the sidebar column stays in flow, height-ridden on the wrapper", () => {
    const sidebar = tagOf(html, "sidebar");
    expect(sidebar).toContain("h-full");
    expect(sidebar).not.toContain("h-svh");
    expect(tagOf(html, "sidebar-wrapper")).toMatch(/--sidebar-width:\s*220px/);
    expect(html.indexOf('data-slot="sidebar"')).toBeLessThan(html.indexOf('data-slot="sidebar-inset"'));
    expect(html).not.toContain('data-slot="sidebar-container"');
  });

  test("the top bar is a 44px shell surface with a hairline bottom border", () => {
    const header = html.match(/<header[^>]*>/)?.[0] ?? "";
    expect(header).toContain("h-11");
    expect(header).toContain("bg-(--surface-shell)");
    expect(header).toContain("border-(--border-subtle)");
  });
});
