import { describe, expect, test } from "bun:test";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import { SettingsRow, type SettingsRowSaveResult } from "../../src/spa/components/SettingsRow";
import { installDom } from "./dom";

async function click(win: Window, node: Element | null | undefined): Promise<void> {
  const pointer = (type: string) =>
    new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  await act(async () => {
    node?.dispatchEvent(pointer("pointerdown") as unknown as Event);
    node?.dispatchEvent(mouse("mousedown") as unknown as Event);
    node?.dispatchEvent(pointer("pointerup") as unknown as Event);
    node?.dispatchEvent(mouse("mouseup") as unknown as Event);
    node?.dispatchEvent(mouse("click") as unknown as Event);
  });
  await act(async () => {});
}

async function type(win: Window, input: HTMLInputElement | null, value: string): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(input, value);
    input?.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
}

async function submit(win: Window, form: Element | null): Promise<void> {
  await act(async () => {
    form?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
  });
}

const button = (container: Element, label: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label,
  );

async function mountRow(
  overrides: Partial<Parameters<typeof SettingsRow>[0]> = {},
  locale: "en" | "zh_CN" = "en",
) {
  const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings");
  const raw = win.document.createElement("div");
  win.document.body.appendChild(raw);
  const container = raw as unknown as Element;
  const root = createRoot(raw as unknown as Element);
  await act(async () =>
    root.render(
      createElement(SettingsRow, {
        locale,
        id: "workspace-name",
        title: "Workspace name",
        description: "Shown in the workspace switcher.",
        value: "Acme",
        ...overrides,
      }),
    ),
  );
  return {
    win,
    container,
    async close() {
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

const inputOf = (container: Element): HTMLInputElement | null =>
  container.querySelector("#workspace-name") as unknown as HTMLInputElement | null;

describe("SettingsRow", () => {
  test("view shows the value and quiet edit; edit starts at the stored value with Save disabled until trimmed and changed", async () => {
    const saved: string[] = [];
    const row = await mountRow({
      onSave: async (next) => {
        saved.push(next);
        return { ok: true, message: "Workspace name updated." };
      },
    });
    try {
      const { container, win } = row;
      expect(container.textContent).toContain("Workspace name");
      expect(container.textContent).toContain("Shown in the workspace switcher.");
      expect(container.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("Acme");
      expect(inputOf(container)).toBeNull();
      expect(button(container, t("en", "common.save"))).toBeUndefined();

      await click(win, button(container, t("en", "settingsRow.edit")));
      const input = inputOf(container);
      expect(input?.value).toBe("Acme");
      expect(win.document.activeElement?.getAttribute("id")).toBe("workspace-name");
      const save = button(container, t("en", "common.save"));
      expect(save?.disabled).toBe(true);
      expect(button(container, t("en", "common.cancel"))).toBeDefined();

      await type(win, input, "  Acme  ");
      expect(button(container, t("en", "common.save"))?.disabled).toBe(true);
      await type(win, input, "Acme Labs");
      expect(button(container, t("en", "common.save"))?.disabled).toBe(false);

      await submit(win, input?.closest("form") ?? null);
      expect(saved).toEqual(["Acme Labs"]);
      expect(inputOf(container)).toBeNull();
      expect(container.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("Acme Labs");
      expect(container.querySelector('[role="status"]')?.textContent).toBe("Workspace name updated.");
      expect(win.document.activeElement?.textContent?.trim()).toBe(t("en", "settingsRow.edit"));
    } finally {
      await row.close();
    }
  });

  test("invalid drafts keep Save disabled and surface validation or required copy", async () => {
    const saved: string[] = [];
    const row = await mountRow({
      onSave: async (next) => {
        saved.push(next);
        return { ok: true, message: "Saved." };
      },
      validate: (next) => (next.length > 5 ? "Too long." : null),
    });
    try {
      const { container, win } = row;
      await click(win, button(container, t("en", "settingsRow.edit")));
      const input = inputOf(container);
      await type(win, input, "Abcdef");
      expect(button(container, t("en", "common.save"))?.disabled).toBe(true);
      expect(container.querySelector('[role="alert"]')?.textContent).toBe("Too long.");

      await type(win, input, "   ");
      expect(button(container, t("en", "common.save"))?.disabled).toBe(true);
      await submit(win, input?.closest("form") ?? null);
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("en", "common.required"));
      expect(saved).toEqual([]);
    } finally {
      await row.close();
    }
  });

  test("cancel and Escape restore the stored value without saving", async () => {
    const saved: string[] = [];
    const row = await mountRow({
      onSave: async (next) => {
        saved.push(next);
        return { ok: true, message: "Saved." };
      },
    });
    try {
      const { container, win } = row;
      await click(win, button(container, t("en", "settingsRow.edit")));
      await type(win, inputOf(container), "Draft");
      await click(win, button(container, t("en", "common.cancel")));
      expect(container.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("Acme");

      await click(win, button(container, t("en", "settingsRow.edit")));
      const reopened = inputOf(container);
      expect(reopened?.value).toBe("Acme");
      await type(win, reopened, "Draft");
      await act(async () => {
        reopened?.dispatchEvent(
          new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event,
        );
      });
      expect(inputOf(container)).toBeNull();
      expect(container.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("Acme");
      expect(saved).toEqual([]);
      expect(win.document.activeElement?.textContent?.trim()).toBe(t("en", "settingsRow.edit"));
    } finally {
      await row.close();
    }
  });

  test("a pending conflict restores focus after busy clears without replacing the draft", async () => {
    const first = Promise.withResolvers<SettingsRowSaveResult>();
    let attempt = 0;
    const row = await mountRow({
      onSave: () => {
        attempt += 1;
        return attempt === 1 ? first.promise : Promise.resolve({ ok: true, message: "Saved." });
      },
    });
    try {
      const { container, win } = row;
      await click(win, button(container, t("en", "settingsRow.edit")));
      const input = inputOf(container);
      await type(win, input, "Atlas");
      const focusDisabled: boolean[] = [];
      const focus = input?.focus.bind(input);
      if (input) input.focus = () => {
        focusDisabled.push(input.disabled);
        if (!input.disabled) focus?.();
      };
      await submit(win, input?.closest("form") ?? null);

      expect(inputOf(container)?.disabled).toBe(true);
      await act(async () => {
        first.resolve({ ok: false, message: "This name was changed elsewhere.", conflict: true });
      });

      const rowNode = container.querySelector('[data-slot="settings-row"]');
      expect(rowNode?.getAttribute("data-state")).toBe("conflict");
      expect(inputOf(container)?.disabled).toBe(false);
      expect(inputOf(container)?.value).toBe("Atlas");
      expect(inputOf(container)?.getAttribute("aria-invalid")).toBe("true");
      expect(win.document.activeElement as unknown).toBe(inputOf(container));
      expect(focusDisabled).toEqual([false]);
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        "This name was changed elsewhere.",
      );

      await submit(win, input?.closest("form") ?? null);
      expect(rowNode?.getAttribute("data-state")).toBe("view");
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("Atlas");
      expect(container.querySelector('[role="status"]')?.textContent).toBe("Saved.");
    } finally {
      await row.close();
    }
  });

  test("a pending network failure restores focus after busy clears without replacing the draft", async () => {
    const first = Promise.withResolvers<SettingsRowSaveResult>();
    const row = await mountRow({
      onSave: () => first.promise,
    });
    try {
      const { container, win } = row;
      await click(win, button(container, t("en", "settingsRow.edit")));
      const input = inputOf(container);
      await type(win, input, "Acme Labs");
      const focusDisabled: boolean[] = [];
      const focus = input?.focus.bind(input);
      if (input) input.focus = () => {
        focusDisabled.push(input.disabled);
        if (!input.disabled) focus?.();
      };
      await submit(win, input?.closest("form") ?? null);
      expect(inputOf(container)?.disabled).toBe(true);
      await act(async () => {
        first.reject(new Error("offline"));
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("en", "common.saveFailed"));
      expect(inputOf(container)?.disabled).toBe(false);
      expect(inputOf(container)?.value).toBe("Acme Labs");
      expect(win.document.activeElement as unknown).toBe(inputOf(container));
      expect(focusDisabled).toEqual([false]);
    } finally {
      await row.close();
    }
  });

  test("busy disables controls and announces Saving once; success replaces it with the live status", async () => {
    const gate = Promise.withResolvers<SettingsRowSaveResult>();
    const row = await mountRow({ onSave: () => gate.promise });
    try {
      const { container, win } = row;
      await click(win, button(container, t("en", "settingsRow.edit")));
      const input = inputOf(container);
      await type(win, input, "Acme Labs");
      await submit(win, input?.closest("form") ?? null);

      expect(inputOf(container)?.disabled).toBe(true);
      expect(button(container, t("en", "common.cancel"))?.disabled).toBe(true);
      const saving = [...container.querySelectorAll('[role="status"]')].filter(
        (node) => node.textContent?.trim() === t("en", "common.saving"),
      );
      expect(saving).toHaveLength(1);

      await act(async () => {
        gate.resolve({ ok: true, message: "Saved." });
      });
      expect(
        [...container.querySelectorAll('[role="status"]')].filter(
          (node) => node.textContent?.trim() === t("en", "common.saving"),
        ),
      ).toHaveLength(0);
      expect(container.querySelector('[role="status"]')?.textContent).toBe("Saved.");
    } finally {
      await row.close();
    }
  });

  test("read-only rows render the action link and no edit affordance; disabled rows lock editing", async () => {
    const readOnly = await mountRow({
      id: "workspace-default-policy",
      title: "Workspace default review policy",
      value: "All repositories",
      action: createElement("a", { href: "/dashboard/ws_acme/repos/all?tab=settings" }, "View all"),
    });
    try {
      expect(readOnly.container.querySelector("a")?.getAttribute("href")).toBe(
        "/dashboard/ws_acme/repos/all?tab=settings",
      );
      expect(button(readOnly.container, t("en", "settingsRow.edit"))).toBeUndefined();
      expect(readOnly.container.querySelector("input")).toBeNull();
    } finally {
      await readOnly.close();
    }

    const locked = await mountRow({
      disabled: true,
      onSave: async () => ({ ok: true, message: "Saved." }),
    });
    try {
      expect(button(locked.container, t("en", "settingsRow.edit"))?.disabled).toBe(true);
    } finally {
      await locked.close();
    }
  });

  test("zh-CN uses the 编辑/取消/保存 labels", async () => {
    const row = await mountRow(
      {
        onSave: async () => ({ ok: true, message: "工作区名称已更新。" }),
      },
      "zh_CN",
    );
    try {
      const { container, win } = row;
      expect(button(container, "编辑")).toBeDefined();
      await click(win, button(container, "编辑"));
      expect(button(container, "取消")).toBeDefined();
      expect(button(container, "保存")).toBeDefined();
      expect(container.textContent).not.toContain("保存名称");
    } finally {
      await row.close();
    }
  });

  test("custom editor uses a 3-column summary, inset editor surface, Esc stopPropagation, and restore-default", async () => {
    let restored = 0;
    let customDraft = "a\nb";
    const saved: string[] = [];
    let bubbleCount = 0;
    const row = await mountRow({
      value: <span>Custom summary</span>,
      badge: createElement("span", { "data-slot": "test-badge" }, "Inherited"),
      onRestore: () => {
        restored += 1;
      },
      restoreLabel: "Restore default",
      editor: (
        <textarea
          id="custom-editor-input"
          defaultValue={customDraft}
          onChange={(event) => {
            customDraft = event.target.value;
          }}
        />
      ),
      onEditorSave: async () => {
        saved.push(customDraft);
        return { ok: true, message: "Custom saved" };
      },
    });
    try {
      const { container, win } = row;
      const rootNode = container.querySelector('[data-slot="settings-row"]')!;
      expect(rootNode.className).toContain("md:grid-cols-[minmax(180px,240px)_minmax(0,1fr)_auto]");
      expect(rootNode.className).not.toContain("md:border-l");
      expect(container.querySelector('[data-slot="test-badge"]')?.textContent).toBe("Inherited");
      expect(container.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("Custom summary");
      expect(container.querySelector("textarea")).toBeNull();

      const restore = button(container, "Restore default")!;
      await click(win, restore);
      expect(restored).toBe(1);

      await click(win, button(container, t("en", "settingsRow.edit")));
      const editorBox = container.querySelector('[data-slot="settings-row-editor"]')!;
      expect(editorBox).not.toBeNull();
      expect(editorBox.className).toContain("bg-(--surface-recessed)");
      expect(editorBox.querySelector("textarea")).not.toBeNull();

      win.document.body.addEventListener("keydown", () => {
        bubbleCount += 1;
      });
      await act(async () => {
        editorBox.querySelector("textarea")!.dispatchEvent(
          new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event,
        );
      });
      expect(container.querySelector('[data-slot="settings-row-editor"]')).toBeNull();
      expect(bubbleCount).toBe(0);

      await click(win, button(container, t("en", "settingsRow.edit")));
      const reopenedDraft = customDraft;
      expect(container.querySelector("textarea")).not.toBeNull();
      const form = container.querySelector('[data-slot="settings-row-editor"]')!;
      await act(async () => {
        form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      });
      expect(saved).toEqual([reopenedDraft]);
      expect(container.querySelector('[data-slot="settings-row-editor"]')).toBeNull();
      expect(container.querySelector('[role="status"]')?.textContent).toBe("Custom saved");
    } finally {
      await row.close();
    }
  });

  test("custom onEditorSave failure shows error in the editor; controlled open and external error work", async () => {
    function ControlledHarness() {
      const [open, setOpen] = useState(false);
      return createElement(SettingsRow, {
        locale: "en",
        id: "controlled-row",
        title: "Controlled setting",
        description: "Controlled description",
        value: "Stored",
        editing: open,
        onEdit: () => setOpen(true),
        onCancel: () => setOpen(false),
        error: open ? "External validation message" : null,
        editor: createElement("input", { id: "controlled-custom-input" }),
      });
    }
    const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings");
    const raw = win.document.createElement("div");
    win.document.body.appendChild(raw);
    const root = createRoot(raw as unknown as Element);
    const container = raw as unknown as Element;
    await act(async () => root.render(createElement(ControlledHarness)));
    try {
      await click(win, button(container, t("en", "settingsRow.edit")));
      expect(container.querySelector('[data-slot="settings-row-editor"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="settings-row-editor"] [role="alert"]')?.textContent).toBe(
        "External validation message",
      );
      await click(win, button(container, t("en", "common.cancel")));
      expect(container.querySelector('[data-slot="settings-row-editor"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }

    let apiCloseCancelled = 0;
    function ApiCloseHarness() {
      const [open, setOpen] = useState(false);
      return createElement(SettingsRow, {
        locale: "en",
        id: "api-close-row",
        title: "API close setting",
        description: "Controlled close via editor API",
        value: "Stored",
        editing: open,
        onEdit: () => setOpen(true),
        onCancel: () => {
          apiCloseCancelled += 1;
          setOpen(false);
        },
        editor: ({ close }) =>
          createElement("button", { type: "button", id: "editor-api-close", onClick: close }, "Close via API"),
      });
    }
    const apiDom = installDom("http://localhost/dashboard/ws_acme/settings");
    const apiHost = apiDom.win.document.createElement("div");
    apiDom.win.document.body.appendChild(apiHost);
    const apiContainer = apiHost as unknown as Element;
    const apiRoot = createRoot(apiHost as unknown as Element);
    await act(async () => apiRoot.render(createElement(ApiCloseHarness)));
    try {
      await click(apiDom.win, button(apiContainer, t("en", "settingsRow.edit")));
      expect(apiContainer.querySelector('[data-slot="settings-row-editor"]')).not.toBeNull();
      await click(apiDom.win, apiContainer.querySelector("#editor-api-close"));
      expect(apiCloseCancelled).toBe(1);
      expect(apiContainer.querySelector('[data-slot="settings-row-editor"]')).toBeNull();
    } finally {
      await act(async () => apiRoot.unmount());
      apiDom.cleanup();
    }

    let fail = true;
    const row = await mountRow({
      editor: createElement("input", { id: "async-custom-input" }),
      onEditorSave: async () =>
        fail
          ? { ok: false, message: "Rejected by server" }
          : { ok: true, message: "Accepted" },
    });
    try {
      await click(row.win, button(row.container, t("en", "settingsRow.edit")));
      await click(row.win, button(row.container, t("en", "common.save")));
      expect(row.container.querySelector('[data-slot="settings-row-editor"] [role="alert"]')?.textContent).toBe(
        "Rejected by server",
      );
      fail = false;
      await click(row.win, button(row.container, t("en", "common.save")));
      expect(row.container.querySelector('[data-slot="settings-row-editor"]')).toBeNull();
      expect(row.container.querySelector('[role="status"]')?.textContent).toBe("Accepted");
    } finally {
      await row.close();
    }
  });
});
