import { describe, expect, test } from "bun:test";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  Element as DomElement,
  HTMLInputElement as DomInput,
  Window as DomWindow,
} from "happy-dom";
import { t } from "../../src/i18n";
import { ChainsSection } from "../../src/spa/pages/SettingsPage";
import { BotSettingsView } from "../../src/spa/pages/BotSettingsPage";
import type { BotSettingsPayload, ModelOptionGroup } from "../../src/spa/pages/data";
import type { OpNotice } from "../../src/spa/pages/PageNotice";
import { installDom } from "./dom";

const GROUPS: ModelOptionGroup[] = [
  { provider: "openai", source: "verified", selectors: ["openai/o3", "openai/gpt-4o"] },
];

function payload(chains: Array<{ name: string; chain: string }> = []): BotSettingsPayload {
  return {
    can_manage: true,
    archived: false,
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
    model_chain: "openai/o3, openai/gpt-4o",
    model_roles: {},
    model_chains: chains.map((entry) => ({ ...entry, is_default: false, created_at: "t", updated_at: "t" })),
    custom_providers: [],
    configured_providers: [],
    provider_catalog_version: "fixture-catalog",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: [],
    sandbox_images: [{ id: "omp", enabled: true }],
    installations: [],
  };
}

const rowModels = (root: DomElement): string[] =>
  [...root.querySelectorAll("li .font-mono")].map((node) => node.textContent ?? "");

const buttonByText = (root: DomElement, label: string): DomElement | undefined =>
  [...root.querySelectorAll("button")].find((button) => button.textContent === label);

async function click(button: DomElement | null | undefined): Promise<void> {
  expect(button).not.toBeNull();
  await act(async () => {
    (button as unknown as HTMLButtonElement).click();
  });
  await act(async () => {});
}

async function setInput(win: DomWindow, input: DomInput, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  await act(async () => {});
}

describe("create-chain draft lifecycle", () => {
  test("catalog changes after opening the create panel do not overwrite the edited or reordered draft", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws/settings");
    const host = win.document.createElement("div");
    win.document.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const renderSection = (groups: ModelOptionGroup[]) =>
      createElement(ChainsSection, {
        locale: "en",
        payload: payload(),
        groups,
        onSettings: async (): Promise<OpNotice> => ({ kind: "success", message: "saved" }),
        onCreateDraft: async (): Promise<OpNotice> => ({ kind: "success", message: "created" }),
        onRemoveChain: () => {},
        notice: null,
        onOutcome: () => {},
      });
    const models = (panel: DomElement) =>
      [...panel.querySelectorAll("li .font-mono")].map((node) => node.textContent);

    try {
      await act(async () => root.render(renderSection(GROUPS)));
      await click(buttonByText(host, t("en", "settings.addChain")));
      const panel = host.querySelector('[data-slot="chain-create-panel"]') as unknown as DomElement;
      expect(models(panel)).toEqual(["openai/o3"]);
      await setInput(win, panel.querySelector("input#chain-create-name") as unknown as DomInput, "Fast-Triage");

      const picker = panel.querySelector('input[role="combobox"]') as unknown as DomInput;
      await act(async () => {
        picker.focus();
        picker.dispatchEvent(new win.FocusEvent("focusin", { bubbles: true }));
        Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set?.call(picker, "gpt-4o");
        picker.dispatchEvent(new win.Event("input", { bubbles: true }));
      });
      await act(async () => {
        picker.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      });
      await act(async () => {
        picker.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      await click(buttonByText(panel, t("en", "settings.addToChain")));
      expect(models(panel)).toEqual(["openai/o3", "openai/gpt-4o"]);
      await click(panel.querySelector('button[aria-label="' + t("en", "settings.moveChainDown") + '"]'));
      expect(models(panel)).toEqual(["openai/gpt-4o", "openai/o3"]);

      const refreshedGroups: ModelOptionGroup[] = [
        { provider: "anthropic", source: "verified", selectors: ["anthropic/claude-sonnet", "anthropic/haiku"] },
      ];
      await act(async () => root.render(renderSection(refreshedGroups)));
      const after = host.querySelector('[data-slot="chain-create-panel"]') as unknown as DomElement;
      expect((after.querySelector("input#chain-create-name") as unknown as DomInput).value).toBe("fast-triage");
      expect(models(after)).toEqual(["openai/gpt-4o", "openai/o3"]);
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });

  test("modelsLoading reload transitions keep a mounted draft panel while initial empty load shows loading", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws/settings");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;
    const host = win.document.createElement("div");
    win.document.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const view = (modelsLoading: boolean, groups: ModelOptionGroup[]) =>
      createElement(BotSettingsView, {
        locale: "en",
        base: "/dashboard/ws",
        payload: payload(),
        groups,
        modelsLoading,
        notice: null,
        onReload: async () => true,
      });
    try {
      await act(async () => root.render(view(true, [])));
      expect(host.querySelector('[data-slot="chain-create-panel"]')).toBeNull();

      await act(async () => root.render(view(false, GROUPS)));
      await click(buttonByText(host, t("en", "settings.addChain")));
      const nameInput = host.querySelector("input#chain-create-name") as unknown as DomInput;
      await setInput(win, nameInput, "reload-safe");

      await act(async () => root.render(view(true, GROUPS)));
      expect(host.querySelector('[data-slot="chain-create-panel"]')).not.toBeNull();
      expect((host.querySelector("input#chain-create-name") as unknown as DomInput).value).toBe("reload-safe");
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("a deferred create failure across catalog refresh keeps name/models and shows the inline error", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws/settings");
    const host = win.document.createElement("div");
    win.document.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const createGate = Promise.withResolvers<OpNotice>();
    const sent: Array<Record<string, string>> = [];
    const renderSection = (groups: ModelOptionGroup[]) =>
      createElement(ChainsSection, {
        locale: "en",
        payload: payload(),
        groups,
        onSettings: async (): Promise<OpNotice> => ({ kind: "success", message: "saved" }),
        onCreateDraft: (fields: Record<string, string>) => {
          sent.push(fields);
          return createGate.promise;
        },
        onRemoveChain: () => {},
        notice: null,
        onOutcome: () => {},
      });
    try {
      await act(async () => root.render(renderSection(GROUPS)));
      await click(buttonByText(host, t("en", "settings.addChain")));
      const panel = host.querySelector('[data-slot="chain-create-panel"]') as unknown as DomElement;
      await setInput(win, panel.querySelector("input#chain-create-name") as unknown as DomInput, "triage");
      await click(buttonByText(panel, t("en", "common.save")));
      expect(sent).toEqual([{ op: "add-chain", name: "triage", chain: "openai/o3" }]);

      await act(async () =>
        root.render(
          renderSection([{ provider: "ark", source: "verified", selectors: ["ark/new-model"] }]),
        ),
      );
      await act(async () => {
        createGate.resolve({ kind: "error", message: "Deferred create refused" });
        await createGate.promise;
      });
      await act(async () => {});

      const stillOpen = host.querySelector('[data-slot="chain-create-panel"]') as unknown as DomElement;
      expect(stillOpen).not.toBeNull();
      expect((stillOpen.querySelector("input#chain-create-name") as unknown as DomInput).value).toBe("triage");
      expect(rowModels(stillOpen)).toEqual(["openai/o3"]);
      expect(stillOpen.textContent).toContain("Deferred create refused");
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

describe("stored chain row save guard", () => {
  test("Esc or row toggle cannot dismiss a saving row; failure renders once inline and retry success leaves no stale notice", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws/settings");
    const host = win.document.createElement("div");
    win.document.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const firstSave = Promise.withResolvers<OpNotice>();
    const secondSave = Promise.withResolvers<OpNotice>();
    const gates = [firstSave, secondSave];
    let saveCalls = 0;
    const outcomes: string[] = [];

    function Harness() {
      const [notice, setNotice] = useState<OpNotice | null>(null);
      return createElement(ChainsSection, {
        locale: "en",
        payload: payload([{ name: "deep", chain: "openai/o3, openai/gpt-4o" }]),
        groups: GROUPS,
        onSettings: () => gates[saveCalls++]!.promise,
        onCreateDraft: async (): Promise<OpNotice> => ({ kind: "success", message: "created" }),
        onRemoveChain: () => {},
        notice,
        onOutcome: (next: OpNotice) => {
          outcomes.push(next.message);
          setNotice(next);
        },
      });
    }

    try {
      await act(async () => root.render(createElement(Harness)));
      const row = host.querySelector('[data-setting="model-chain-deep"]') as unknown as DomElement;
      await click(row.querySelector('[data-slot="settings-row-edit"]'));
      const editor = row.querySelector('[data-slot="settings-row-editor"]') as unknown as DomElement;
      await click(editor.querySelector('button[aria-label="' + t("en", "settings.moveChainDown") + '"]'));
      await click(buttonByText(editor, t("en", "common.save")));

      await act(async () => {
        editor.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(row.querySelector('[data-slot="settings-row-editor"]')).not.toBeNull();

      const otherEdit = host.querySelector('[data-setting="model-chain-default"] [data-slot="settings-row-edit"]');
      await click(otherEdit);
      expect(row.querySelector('[data-slot="settings-row-editor"]')).not.toBeNull();

      await act(async () => {
        firstSave.resolve({ kind: "error", message: "Row save refused" });
        await firstSave.promise;
      });
      await act(async () => {});

      const failedEditor = row.querySelector('[data-slot="settings-row-editor"]') as unknown as DomElement;
      expect(failedEditor).not.toBeNull();
      expect(outcomes).toEqual([]);
      const alerts = [...host.querySelectorAll('[role="alert"]')];
      expect(alerts).toHaveLength(1);
      expect(failedEditor.contains(alerts[0]!)).toBe(true);
      expect(alerts[0]?.textContent).toContain("Row save refused");

      await click(buttonByText(failedEditor, t("en", "common.save")));
      expect(saveCalls).toBe(2);
      await act(async () => {
        secondSave.resolve({ kind: "success", message: "Row save succeeded" });
        await secondSave.promise;
      });
      await act(async () => {});

      expect(row.querySelector('[data-slot="settings-row-editor"]')).toBeNull();
      expect(host.querySelectorAll('[role="alert"]')).toHaveLength(0);
      expect(host.textContent).not.toContain("Row save refused");
      expect(outcomes).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });
});
