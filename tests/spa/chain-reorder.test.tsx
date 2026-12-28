import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { t } from "../../src/i18n";
import { ChainsSection } from "../../src/spa/pages/SettingsPage";
import type { BotConfigSections, ModelOptionGroup } from "../../src/spa/pages/data";
import type { OpNotice } from "../../src/spa/pages/PageNotice";
import { installDom } from "./dom";

const groups: ModelOptionGroup[] = [
  { provider: "anthropic", source: "verified", selectors: ["anthropic/a", "anthropic/b", "anthropic/c"] },
];

function payload(modelChain: string | null): BotConfigSections {
  return {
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
    model_chain: modelChain,
    model_roles: {},
    model_chains: [],
    custom_providers: [],
    configured_providers: [],
    provider_catalog_version: "fixture-catalog",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: ["openai-completions"],
    sandbox_images: [{ id: "omp", enabled: true }],
    installations: [],
  };
}

async function mount(stored: string) {
  const { win, cleanup } = installDom("http://localhost/dashboard/ws/settings");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const saved: string[] = [];
  await act(async () => {
    root.render(
      createElement(ChainsSection, {
        locale: "en" as const,
        payload: payload(stored),
        groups,
        onSettings: async (fields: Record<string, string>) => {
          if (fields.op === "save-chain") saved.push(fields.model_chain ?? "");
          const notice: OpNotice = { kind: "success", message: "saved" };
          return notice;
        },
        onCreateDraft: async () => ({ kind: "success" as const, message: "" }),
        onRemoveChain: () => {},
        notice: null,
        onOutcome: () => {},
      }),
    );
  });
  await act(async () => {});
  const buttons = (root?: unknown): HTMLButtonElement[] =>
    [...((root ?? container) as ParentNode).querySelectorAll("button")] as unknown as HTMLButtonElement[];
  const editor = () => container.querySelector('[data-slot="settings-row-editor"]') as unknown as HTMLElement | null;
  const click = async (button: { click: () => void } | undefined) => {
    if (button === undefined) throw new Error("button is missing");
    await act(async () => {
      button.click();
    });
    await act(async () => {});
  };
  const openDefaultEditor = async () => {
    const edit = container.querySelector(
      '[data-setting="model-chain-default"] [data-slot="settings-row-edit"]',
    ) as unknown as { click: () => void } | null;
    if (edit === null) throw new Error("default chain edit button is missing");
    await click(edit);
  };
  await openDefaultEditor();
  const labelled = (label: string) =>
    buttons(editor() ?? container).filter((button) => button.getAttribute("aria-label") === label);
  const rowSelectors = () =>
    [...(editor()?.querySelectorAll("li .font-mono") ?? [])].map((node) => node.textContent);
  const saveButton = () =>
    buttons(editor() ?? container).find((button) => button.textContent === t("en", "common.save"));
  return {
    win,
    container,
    saved,
    labelled,
    rowSelectors,
    buttons,
    editor,
    openDefaultEditor,
    click,
    saveButton,
    save: async () => {
      const save = saveButton();
      if (save === undefined) throw new Error("save button is missing");
      await click(save);
    },
    cleanup: async () => {
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

const UP = "settings.moveChainUp";
const DOWN = "settings.moveChainDown";

describe("chain row reordering (I-000645)", () => {
  test("a move-up followed by save posts the chain in the new order", async () => {
    const view = await mount("anthropic/a, anthropic/b, anthropic/c");
    try {
      expect(view.rowSelectors()).toEqual(["anthropic/a", "anthropic/b", "anthropic/c"]);

      await view.click(view.labelled(t("en", UP))[1]!);
      expect(view.rowSelectors()).toEqual(["anthropic/b", "anthropic/a", "anthropic/c"]);
      expect(view.saved).toEqual([]);

      await view.save();
      expect(view.saved).toEqual(["anthropic/b, anthropic/a, anthropic/c"]);
    } finally {
      await view.cleanup();
    }
  });

  test("a move-down swaps the other way and still saves the local order", async () => {
    const view = await mount("anthropic/a, anthropic/b, anthropic/c");
    try {
      await view.click(view.labelled(t("en", DOWN))[0]!);
      expect(view.rowSelectors()).toEqual(["anthropic/b", "anthropic/a", "anthropic/c"]);
      await view.save();
      expect(view.saved).toEqual(["anthropic/b, anthropic/a, anthropic/c"]);
    } finally {
      await view.cleanup();
    }
  });

  test("save stays disabled until the chain changes; cancel closes without saving and reopen restores the stored order", async () => {
    const view = await mount("anthropic/a, anthropic/b");
    try {
      expect(view.saveButton()?.disabled).toBe(true);
      await view.click(view.labelled(t("en", DOWN))[0]!);
      expect(view.rowSelectors()).toEqual(["anthropic/b", "anthropic/a"]);
      expect(view.saveButton()?.disabled).toBe(false);
      const cancel = view
        .buttons(view.editor() ?? view.container)
        .find((button) => button.textContent === t("en", "common.cancel"));
      expect(cancel).toBeDefined();
      await view.click(cancel!);
      expect(view.editor()).toBeNull();
      expect(view.saved).toEqual([]);

      await view.openDefaultEditor();
      expect(view.rowSelectors()).toEqual(["anthropic/a", "anthropic/b"]);
      expect(view.saveButton()?.disabled).toBe(true);
      expect(view.saved).toEqual([]);
    } finally {
      await view.cleanup();
    }
  });

  test("Escape closes the inline builder without saving; remove keeps at least 1 model", async () => {
    const view = await mount("anthropic/a, anthropic/b");
    try {
      const removeButtons = () =>
        view
          .buttons(view.editor() ?? view.container)
          .filter((button) => button.textContent === t("en", "settings.remove"));
      expect(removeButtons().map((node) => node.disabled)).toEqual([false, false]);
      await view.click(removeButtons()[1]!);
      expect(view.rowSelectors()).toEqual(["anthropic/a"]);
      expect(removeButtons().map((node) => node.disabled)).toEqual([true]);

      await act(async () => {
        view.editor()!.dispatchEvent(
          new view.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event,
        );
      });
      expect(view.editor()).toBeNull();
      expect(view.saved).toEqual([]);
    } finally {
      await view.cleanup();
    }
  });

  test("the first row's up and the last row's down are disabled; the others are not", async () => {
    const view = await mount("anthropic/a, anthropic/b, anthropic/c");
    try {
      const up = view.labelled(t("en", UP));
      const down = view.labelled(t("en", DOWN));
      expect(up).toHaveLength(3);
      expect(down).toHaveLength(3);
      const disabled = (nodes: HTMLButtonElement[]) => nodes.map((node) => node.disabled);
      expect(disabled(up)).toEqual([true, false, false]);
      expect(disabled(down)).toEqual([false, false, true]);
    } finally {
      await view.cleanup();
    }
  });

  test("a single-row chain disables both ends", async () => {
    const view = await mount("anthropic/a");
    try {
      expect(view.labelled(t("en", UP)).map((node) => node.disabled)).toEqual([true]);
      expect(view.labelled(t("en", DOWN)).map((node) => node.disabled)).toEqual([true]);
    } finally {
      await view.cleanup();
    }
  });

  test("focus stays on the moved row's own control after the swap", async () => {
    const view = await mount("anthropic/a, anthropic/b, anthropic/c");
    try {
      const control = view.labelled(t("en", UP))[1]!;
      control.focus();
      expect((view.win.document.activeElement as unknown) === control).toBe(true);
      await view.click(control);
      const after = view.labelled(t("en", UP))[0]!;
      expect((view.win.document.activeElement as unknown) === after).toBe(true);
      expect(view.rowSelectors()).toEqual(["anthropic/b", "anthropic/a", "anthropic/c"]);
    } finally {
      await view.cleanup();
    }
  });
});
