import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import { SeatsSection } from "../../src/spa/pages/SettingsPage";
import type { BotConfigSections } from "../../src/spa/pages/data";
import type { OpNotice } from "../../src/spa/pages/PageNotice";
import { withMarkup } from "./dom";

const ROLES = ["mstar-review-seat", "deep-seat", "docs-seat"];

const seatsHtml = (): string =>
  renderToStaticMarkup(
    createElement(SeatsSection, {
      locale: "en",
      payload: {
        app: {
          github_app_id: 1,
          status: "active",
          last_webhook_at: null,
          scope: "owned",
          id: "app-test",
          sandbox_image_id: "omp",
          github_name: null,
          github_slug: null,
          github_description: null,
          github_html_url: null,
          github_avatar_url: null,
          github_metadata_synced_at: null,
        },
        keys: [],
        model_chain: null,
        model_roles: {},
        model_chains: [],
        custom_providers: [],
        configured_providers: [],
        provider_catalog_version: "fixture-catalog",
        provider_eligibility: {},
        model_role_ids: ROLES,
        custom_provider_api_ids: ["openai-completions"],
        sandbox_images: [{ id: "omp", enabled: true }],
        installations: [],
      } satisfies BotConfigSections,
      onSettings: async () => ({ kind: "success", message: "saved" }) satisfies OpNotice,
    }),
  );

describe("I-000648: a seat and its chain are one scannable row", () => {
  test("each seat is one row carrying both its identity and its select", async () => {
    const rows = await withMarkup(seatsHtml(), (container) =>
      [...container.querySelectorAll("label")].map((label) => ({
        text: (label.textContent ?? "").trim(),
        classes: [...label.classList],
        selects: label.querySelectorAll('[role="combobox"]').length,
      })),
    );

    expect(rows).toHaveLength(ROLES.length);
    for (const [index, role] of ROLES.entries()) {
      const row = rows[index]!;
      expect(row.text.startsWith(`${role} — `), role).toBe(true);
      expect(row.selects, role).toBe(1);
      expect(row.classes, role).not.toContain("flex-col");
      expect(row.text.length, role).toBeGreaterThan(role.length + 3);
    }
  });

  test("the save action belongs to the section, not to the last seat's row", async () => {
    const save = await withMarkup(seatsHtml(), (container) => {
      const button =
        [...container.querySelectorAll("button")].find(
          (node) => node.textContent === t("en", "common.save"),
        ) ?? null;
      return {
        exists: button !== null,
        disabled: (button as HTMLButtonElement | null)?.disabled ?? false,
        insideSeatRow: button?.closest("label") !== null,
        classes: [...(button?.parentElement?.classList ?? [])],
        rows: container.querySelectorAll("label").length,
      };
    });

    expect(save.exists).toBe(true);
    expect(save.disabled).toBe(true);
    expect(save.insideSeatRow).toBe(false);
    expect(save.classes).toContain("justify-end");
    expect(save.rows).toBe(ROLES.length);
  });
});
