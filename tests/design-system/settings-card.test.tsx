import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SettingsCard } from "../../src/design-system";

describe("SettingsCard pattern", () => {
  test("default card renders the .pn surface, standardized header and padded body", () => {
    const html = renderToStaticMarkup(
      createElement(
        SettingsCard,
        { title: "Members", subtitle: "Team access", badge: "3 / 10", action: "Invite" },
        "Body",
      ),
    );
    expect(html).toContain('data-slot="settings-card"');
    expect(html).toContain('data-tone="default"');
    expect(html).toContain("bg-(--surface-card)");
    expect(html).toContain("border-(--border-subtle)");
    expect(html).toContain("rounded-(--radius-container)");
    expect(html).toContain("px-5 py-3.5");
    expect(html).toContain("px-5 py-4");
    expect(html).not.toContain('data-tone="danger"');
  });

  test("danger tone uses the danger border and tinted header with a flush body", () => {
    const html = renderToStaticMarkup(
      createElement(
        SettingsCard,
        { title: "Danger zone", tone: "danger", flush: true },
        "Row",
      ),
    );
    expect(html).toContain('data-tone="danger"');
    expect(html).toContain("border-(--tone-danger-border)");
    expect(html).toContain("bg-(--tone-danger-bg)");
    expect(html).toContain("text-(--tone-danger-fg)");
    expect(html).toContain("p-0");
    expect(html).not.toContain("px-5 py-4");
  });
});
