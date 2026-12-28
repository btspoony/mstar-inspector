import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import type { BotConfigSections } from "../../src/spa/pages/data";
import { SandboxSection } from "../../src/spa/pages/BotSettingsPage";
import type { OpNotice } from "../../src/spa/pages/PageNotice";
import { installDom } from "./dom";

const payload = (
  sandboxImageId: string,
  canManage: boolean,
): BotConfigSections & { can_manage: boolean } =>
  ({
    can_manage: canManage,
    app: { sandbox_image_id: sandboxImageId, github_slug: "acme" },
    sandbox_images: [
      { id: "omp", enabled: true },
      { id: "legacy", enabled: true },
    ],
  }) as unknown as BotConfigSections & { can_manage: boolean };

const noop = async () => ({ kind: "success" as const, message: "" });

const render = (locale: "en" | "zh_CN", sandboxImageId: string, canManage = true): string =>
  renderToStaticMarkup(
    createElement(SandboxSection, { locale, payload: payload(sandboxImageId, canManage), onSettings: noop }),
  );

describe("sandbox image section (SSR summary)", () => {
  test("the English face renders a settings-row summary naming the runtime harness, not the image", () => {
    const html = render("en", "omp");
    expect(html).toContain(t("en", "settings.runtimeHarness"));
    expect(html).toContain('data-slot="settings-row"');
    expect(html).toContain('data-slot="settings-row-value"');
    expect(html).not.toContain('role="combobox"');
    expect(html).not.toContain("Runtime image");
    expect(html).not.toContain("Runtime harness used for reviews by this bot.");
    expect(html).toContain("omp");
  });

  test("the Chinese face names the runtime harness, not the image", () => {
    const html = render("zh_CN", "omp");
    expect(html).toContain("运行时 harness");
    expect(html).not.toContain("运行时镜像");
    expect(html).toContain("omp");
  });

  test("the read-only face names the stored id and offers no save control", () => {
    const html = render("en", "other-runtime", false);
    expect(html).toContain(t("en", "settings.runtimeHarnessValue", { id: "other-runtime" }));
    expect(html).not.toContain(t("en", "common.save"));
  });
});

describe("runtime harness SettingsRow inline editor", () => {
  test("expands on 编辑, saves through op=save-sandbox-image and surfaces errors and success in the row", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/bots/bot-1");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const sent: Array<Record<string, string>> = [];
    const outcomes: OpNotice[] = [
      { kind: "error", message: "image unavailable" },
      { kind: "success", message: "Changes saved." },
    ];
    try {
      await act(async () =>
        root.render(
          createElement(SandboxSection, {
            locale: "en",
            payload: payload("legacy", true),
            onSettings: async (fields) => {
              sent.push(fields);
              return outcomes.shift() ?? { kind: "success", message: "Changes saved." };
            },
          }),
        ),
      );

      const row = container.querySelector('[data-slot="settings-row"]') as unknown as HTMLElement;
      expect(row).not.toBeNull();
      expect(row.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("legacy");
      expect(row.querySelector('[role="combobox"]')).toBeNull();

      const edit = row.querySelector('[data-slot="settings-row-edit"]') as HTMLButtonElement;
      await act(async () => edit.click());
      const editor = row.querySelector('[data-slot="settings-row-editor"]') as unknown as HTMLElement;
      expect(editor).not.toBeNull();
      const save = () =>
        [...editor.querySelectorAll("button")].find(
          (node) => node.textContent === t("en", "common.save"),
        ) as HTMLButtonElement;
      expect(save().disabled).toBe(true);

      const trigger = editor.querySelector('input[role="combobox"]') as unknown as HTMLElement;
      expect(trigger?.tagName).toBe("INPUT");
      expect(trigger?.getAttribute("aria-label")).toBe(t("en", "settings.runtimeHarness"));
      await act(async () => {
        trigger.dispatchEvent(
          new win.PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }) as unknown as Event,
        );
        trigger.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event);
      });
      const option = [...win.document.querySelectorAll('[role="option"]')].find(
        (node) => node.textContent === "omp",
      ) as unknown as HTMLElement;
      expect(option).toBeDefined();
      await act(async () => {
        option.dispatchEvent(
          new win.PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }) as unknown as Event,
        );
        option.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event);
      });
      expect(save().disabled).toBe(false);

      await act(async () => save().click());
      await act(async () => {});
      expect(sent).toEqual([{ op: "save-sandbox-image", sandbox_image_id: "omp" }]);
      expect(row.querySelector('[role="alert"]')?.textContent).toContain("image unavailable");
      expect(row.querySelector('[data-slot="settings-row-editor"]')).not.toBeNull();

      await act(async () => save().click());
      await act(async () => {});
      expect(sent).toHaveLength(2);
      expect(row.querySelector('[data-slot="settings-row-editor"]')).toBeNull();
      expect(row.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("omp");
      expect(row.textContent).toContain("Changes saved.");
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });
});
