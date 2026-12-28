import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { t, type Locale } from "../../src/i18n";
import {
  aggregateProviderStatus,
  LoadedProvidersSection as ProvidersSection,
  ProvidersSection as CatalogProvidersSection,
} from "../../src/spa/pages/settings-providers";
import type {
  CatalogProvider,
  ProviderKeyRow,
  SettingsManagePayload, ProviderManagementPayload,
} from "../../src/spa/pages/data";
import { installDom } from "./dom";
import {
  PROVIDER_LIST_CAP,
  ProviderComboboxPanel,
} from "../../src/spa/components/provider-combobox";

const catalogEntry = (id: string, tier: "builtin" | "template", extra: Partial<CatalogProvider> = {}): CatalogProvider => ({
  id,
  label: `${id} label`,
  tier,
  base_url: null,
  api: null,
  models: [],
  verifiable: true,
  usage_probe: false,
  eligibility: "builtin",
  display_group: "catalog",
  ...extra,
});

const keyRow = (provider: string, keyId: string, overrides: Partial<ProviderKeyRow> = {}): ProviderKeyRow => ({
  provider,
  keyId,
  last4: `tail-${keyId}`,
  updatedAt: null,
  verifiedAt: null,
  verifiedStatus: null,
  ...overrides,
});

function managePayload(overrides: Partial<SettingsManagePayload & ProviderManagementPayload> = {}): SettingsManagePayload & ProviderManagementPayload {
  return {
    can_manage: true,
    can_edit_chain: false,
    viewer_relation: "created",
    installation: null,
    workspace_id: "ws_test",
    target_id: "rt-501",
    blocked: false as const,
    blocked_reason: null,
    app: {
      github_app_id: 1,
      status: "active",
      review_enabled: true,
      created_by: "mallory",
      last_webhook_at: null,
      scope: "owned" as const,
      id: "app-test",
      sandbox_image_id: "omp",
      review_trigger_mode: "every_push",
      review_level: null,
      default_review_level: "default",
      github_name: null,
      github_slug: null,
      github_description: null,
      github_html_url: null,
      github_avatar_url: null,
      github_metadata_synced_at: null,
      github_visibility: "unknown",
    },
    check_gate: { min_score: 80, pass_verdicts: ["ship it"] },
    keys: [],
    model_chain: null,
    model_limits_snapshot: "2026-01-01",
    model_roles: {},
    model_chains: [],
    custom_providers: [],
    configured_providers: [],
    provider_catalog: [],
    provider_catalog_version: "fixture-catalog",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: ["openai-completions"],
    sandbox_images: [{ id: "omp", enabled: true }],
    installations: [],
    ...overrides,
  };
}

function render(payload: SettingsManagePayload & ProviderManagementPayload, locale: Locale = "en"): string {
  return renderToStaticMarkup(
    createElement(ProvidersSection, {
      locale,
      base: "/dashboard/acme",
      payload,
      onVerify: async () => ({ kind: "success" as const, message: "" }),
      onSettings: async () => ({ kind: "success" as const, message: "" }),
      onPending: () => {},
      notice: null,
      removeOutcome: null,
      onOutcome: () => {},
      onReload: async () => {},
    }),
  );
}

const rowsOf = (html: string): string[] => html.split('data-slot="list-row"').slice(1);

const rowOf = (html: string, last4: string): string => {
  const row = rowsOf(html).find((candidate) => candidate.includes(last4));
  expect(row, `row for ${last4}`).toBeDefined();
  return row as string;
};

const groupOf = (html: string, label: string): string => {
  const at = html.indexOf(`>${label}<`);
  expect(at, `group ${label}`).toBeGreaterThan(-1);
  const start = html.lastIndexOf('data-slot="group-card"', at);
  const next = html.indexOf('data-slot="group-card"', at);
  return html.slice(start, next === -1 ? html.length : next);
};

const groupHeaderOf = (html: string, label: string): string => {
  const group = groupOf(html, label);
  const body = group.indexOf('data-slot="card-content"');
  expect(body, `body of ${label}`).toBeGreaterThan(-1);
  return group.slice(0, body);
};

async function renderExpanded(
  payload: SettingsManagePayload & ProviderManagementPayload,
  locale: Locale = "en",
): Promise<string> {
  const { win, cleanup } = installDom("http://localhost/dashboard/ws/settings");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => {
      root.render(
        createElement(ProvidersSection, {
          locale,
          base: "/dashboard/acme",
          payload,
          onVerify: async () => ({ kind: "success" as const, message: "" }),
          onSettings: async () => ({ kind: "success" as const, message: "" }),
          onPending: () => {},
          notice: null,
          removeOutcome: null,
          onOutcome: () => {},
          onReload: async () => {},
        }),
      );
    });
    const toggles = [...container.querySelectorAll('[data-slot="providers-manage"]')];
    expect(toggles.length).toBeGreaterThan(0);
    for (const toggle of toggles) {
      await act(async () => {
        (toggle as unknown as HTMLButtonElement).click();
      });
    }
    return container.innerHTML;
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
}

describe("grouping (AC-1)", () => {
  test("three keys of one provider render one collapsed group summary and three key rows after 管理", async () => {
    const payload = managePayload({
      provider_catalog: [catalogEntry("commandcode", "builtin")],
      keys: [keyRow("commandcode", "a"), keyRow("commandcode", "b"), keyRow("commandcode", "c")],
    });
    const html = render(payload);
    expect(html.split('data-slot="group-card"').length - 1).toBe(1);
    expect(html.split("commandcode label").length - 1).toBe(1);
    expect(html).toContain('data-slot="providers-summary"');
    expect(rowsOf(html)).toHaveLength(0);
    expect(rowsOf(await renderExpanded(payload))).toHaveLength(3);
  });

  test("a catalog entry with neither a key nor a declaration renders no group", () => {
    const html = render(managePayload({ provider_catalog: [catalogEntry("anthropic", "builtin")] }));
    expect(html).not.toContain('data-slot="group-card"');
    expect(html).toContain(t("en", "settings.noConfiguredProviders"));
  });
});

describe("status label and timestamp (AC-10, AC-11)", () => {
  const cases = [
    { status: "ok", verifiedAt: "2026-10-30T09:00:00.000Z", updatedAt: "2026-10-30T09:00:00.000Z" },
    { status: "reachable", verifiedAt: "2026-10-30T09:00:00.000Z", updatedAt: "2026-10-30T09:00:00.000Z" },
    { status: "failed", verifiedAt: null, updatedAt: "2026-10-30T09:00:00.000Z" },
    { status: null, verifiedAt: null, updatedAt: "2026-10-30T09:00:00.000Z" },
  ] as const;

  for (const locale of ["en", "zh_CN"] as const) {
    test(`each row carries exactly one locale status label (${locale})`, async () => {
      for (const { status, verifiedAt, updatedAt } of cases) {
        const html = await renderExpanded(
          managePayload({
            keys: [
              keyRow("p", "1", {
                verifiedStatus: status,
                verifiedAt,
                updatedAt,
              }),
            ],
          }),
          locale,
        );
        const row = rowOf(html, "tail-1");
        const label = t(locale, `settings.providers.status.${status ?? "unverified"}`);
        expect(row.split('data-tone="').length - 1).toBe(1);
        expect(row).toContain(`>${label}</span>`);
        for (const other of cases) {
          if ((other.status ?? "unverified") === (status ?? "unverified")) continue;
          expect(row).not.toContain(`>${t(locale, `settings.providers.status.${other.status ?? "unverified"}`)}</span>`);
        }
        const metaAt = row.indexOf('data-slot="list-row-meta"');
        expect(metaAt).toBeGreaterThan(row.indexOf('data-slot="list-row-status"'));
        expect(row.slice(metaAt)).toContain(
          status === "ok" ? t(locale, "settings.providers.verifiedAt", { time: "" }) : t(locale, "settings.updated", { time: "" }),
        );
      }
    });
  }
});

describe("aggregate provider status and tier badge removal", () => {
  test("template, builtin and custom cards render no tier badge and one aggregate status badge in the header", () => {
    const html = render(
      managePayload({
        provider_catalog: [catalogEntry("anthropic", "builtin"), catalogEntry("workers-ai", "template")],
        keys: [keyRow("anthropic", "a"), keyRow("workers-ai", "b")],
        custom_providers: [{ provider_id: "my-gateway", base_url: "https://gw.test/v1", api: "openai-completions", model_ids: [] }],
      }),
    );
    for (const label of ["workers-ai label", "anthropic label", "my-gateway"]) {
      const header = groupHeaderOf(html, label);
      expect(header.split('data-slot="status-badge"').length - 1, label).toBe(1);
      expect(header).not.toContain(t("en", "settings.providers.tier.template"));
      expect(header).not.toContain(t("en", "settings.providers.tier.builtin"));
      expect(header).not.toContain(t("en", "settings.providers.tier.custom"));
    }
    expect(groupOf(html, "workers-ai label")).not.toContain(t("en", "settings.providers.tier.template"));
  });

  test("aggregate status derives from key verification states on the client", () => {
    const statusOf = (statuses: Array<"ok" | "reachable" | "failed" | null>) =>
      aggregateProviderStatus(statuses.map((verifiedStatus) => ({ verifiedStatus })));
    expect(statusOf([])).toBe("unverified");
    expect(statusOf(["ok", "ok"])).toBe("ok");
    expect(statusOf(["ok", "failed", null])).toBe("failed");
    expect(statusOf(["ok", "reachable"])).toBe("reachable");
    expect(statusOf(["ok", null])).toBe("unverified");
    expect(statusOf([null, null])).toBe("unverified");

    const html = render(
      managePayload({
        keys: [
          keyRow("all-ok", "a1", { verifiedStatus: "ok" }),
          keyRow("all-ok", "a2", { verifiedStatus: "ok" }),
          keyRow("has-failed", "f1", { verifiedStatus: "failed" }),
          keyRow("has-failed", "f2", { verifiedStatus: "ok" }),
          keyRow("mixed", "m1", { verifiedStatus: "ok" }),
          keyRow("mixed", "m2", { verifiedStatus: "reachable" }),
        ],
      }),
    );
    for (const [id, status] of [
      ["all-ok", "ok"],
      ["has-failed", "failed"],
      ["mixed", "reachable"],
    ] as const) {
      const header = groupHeaderOf(html, id);
      const label = t("en", `settings.providers.status.${status}`);
      expect(header.split('data-slot="status-badge"').length - 1).toBe(1);
      expect(header).toContain(`>${label}</span>`);
    }
  });
});

describe("per-key disclosure", () => {
  test("each provider is collapsed by default to a summary row with status, active keys, + 添加 Key and 管理", () => {
    const html = render(
      managePayload({
        provider_catalog: [catalogEntry("workers-ai", "template", { usage_probe: true })],
        keys: [
          keyRow("workers-ai", "a", { verifiedStatus: "ok" }),
          keyRow("workers-ai", "b", { verifiedStatus: "ok" }),
        ],
      }),
    );
    expect(t("zh_CN", "settings.providers.manage")).toBe("管理");
    expect(t("zh_CN", "settings.providers.addKeyCta")).toBe("+ 添加 Key");
    expect(html).toContain('data-slot="providers-summary"');
    expect(rowsOf(html)).toHaveLength(0);
    expect(html).not.toContain('data-slot="providers-keys"');
    const header = groupHeaderOf(html, "workers-ai label");
    expect(header).toContain('data-slot="providers-manage"');
    expect(header).toContain('aria-expanded="false"');
    expect(header).toContain(`>${t("en", "settings.providers.manage")}</button>`);
    expect(header).toContain(`>${t("en", "settings.providers.addKeyCta")}</button>`);
    expect(header).toContain(t("en", "settings.providers.activeKeys", { count: 2 }));
    expect(header.split('data-slot="status-badge"').length - 1).toBe(1);
    expect(header).not.toContain(`>${t("en", "settings.remove")}</button>`);
    expect(header).not.toContain(`>${t("en", "settings.providers.usage.action")}</button>`);
  });

  test("管理 expands only that provider's single-key list with Usage/Remove preserved and toggles closed again", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws/settings");
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      const pendingActions: string[] = [];
      const verified: Array<Record<string, string>> = [];
      await act(async () => {
        root.render(
          createElement(ProvidersSection, {
            locale: "en" as const,
            base: "/dashboard/acme",
            payload: managePayload({
              provider_catalog: [
                catalogEntry("workers-ai", "template", { usage_probe: true }),
                catalogEntry("anthropic", "builtin"),
              ],
              keys: [
                keyRow("workers-ai", "a", { verifiedStatus: "ok", verifiedAt: "2026-10-30T09:00:00.000Z", updatedAt: "2026-10-30T09:00:00.000Z" }),
                keyRow("workers-ai", "b", { verifiedStatus: "reachable", updatedAt: "2026-10-30T08:00:00.000Z" }),
                keyRow("anthropic", "c", { verifiedStatus: "ok" }),
              ],
            }),
            onVerify: async (fields) => { verified.push(fields); return { kind: "success" as const, message: "" }; },
            onSettings: async () => ({ kind: "success" as const, message: "" }),
            onPending: (action) => { pendingActions.push(action.kind); },
            notice: null,
            removeOutcome: null,
            onOutcome: () => {},
            onReload: async () => {},
          }),
        );
      });

      const groups = [...container.querySelectorAll('[data-slot="group-card"]')];
      expect(groups).toHaveLength(2);
      expect(container.querySelector('[data-slot="providers-keys"]')).toBeNull();
      const manageOf = (group: (typeof groups)[number]): HTMLButtonElement =>
        group.querySelector('[data-slot="providers-manage"]') as unknown as HTMLButtonElement;

      // Expand the second provider only: the first stays collapsed.
      await act(async () => manageOf(groups[1]!).click());
      expect(manageOf(groups[1]!).getAttribute("aria-expanded")).toBe("true");
      expect(manageOf(groups[1]!).textContent).toBe(t("en", "settings.providers.collapse"));
      expect(groups[0]!.querySelector('[data-slot="providers-keys"]')).toBeNull();
      expect(groups[1]!.querySelectorAll('[data-slot="list-row"]')).toHaveLength(1);

      // Expand the first provider independently: both stay open independently.
      await act(async () => manageOf(groups[0]!).click());
      expect(groups[0]!.querySelectorAll('[data-slot="list-row"]')).toHaveLength(2);
      expect(groups[1]!.querySelectorAll('[data-slot="list-row"]')).toHaveLength(1);

      const region = groups[0]!.querySelector('[data-slot="providers-keys"]')!;
      expect(region.id).toBe(manageOf(groups[0]!).getAttribute("aria-controls") ?? "");
      const rows = [...region.querySelectorAll('[data-slot="list-row"]')];
      for (const row of rows) {
        expect(row.querySelector('[data-slot="list-row-status"]')).not.toBeNull();
        expect(row.querySelector('[data-slot="list-row-meta"]')).not.toBeNull();
        const labels = [...row.querySelectorAll("button")].map((button) => button.textContent);
        expect(labels).toEqual([
          t("en", "settings.providers.usage.action"),
          t("en", "settings.remove"),
        ]);
      }
      const removeButtons = [...region.querySelectorAll("button")].filter(
        (button) => button.textContent === t("en", "settings.remove"),
      );
      await act(async () => removeButtons[1]?.click());
      expect(pendingActions).toEqual(["remove-key"]);

      // Collapse the first again while the second stays open.
      await act(async () => manageOf(groups[0]!).click());
      expect(manageOf(groups[0]!).getAttribute("aria-expanded")).toBe("false");
      expect(groups[0]!.querySelector('[data-slot="providers-keys"]')).toBeNull();
      expect(groups[1]!.querySelectorAll('[data-slot="list-row"]')).toHaveLength(1);

      // + 添加 Key opens the verify-and-add dialog from the summary row and verifies the key.
      const addKeyButton = [...groups[0]!.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "settings.providers.addKeyCta"),
      ) as unknown as HTMLButtonElement | undefined;
      expect(addKeyButton).toBeDefined();
      await act(async () => addKeyButton!.click());
      await act(async () => {});
      const dialog = win.document.querySelector('[role="dialog"]') as HTMLElement | null;
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain(t("en", "settings.providers.addKeyTo", { label: "workers-ai label" }));
      const keyInput = dialog?.querySelector("input") as HTMLInputElement | null;
      expect(keyInput).not.toBeNull();
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
        setter?.call(keyInput, "sk-test-secret-key-1234");
        keyInput?.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });
      const submit = [...(dialog?.querySelectorAll("button") ?? [])].find(
        (button) => button.getAttribute("type") === "submit",
      );
      await act(async () => submit?.click());
      await act(async () => {});
      expect(verified).toEqual([{ provider: "workers-ai", key: "sk-test-secret-key-1234" }]);

      await act(async () => root.unmount());
    } finally {
      cleanup();
    }
  });
});

describe("declaration group with no key", () => {
  test("renders the empty state inside the expanded key list instead of an empty row container", async () => {
    const payload = managePayload({
      custom_providers: [{ provider_id: "my-gateway", base_url: "https://gw.test/v1", api: "openai-completions", model_ids: [] }],
    });
    expect(render(payload)).not.toContain(t("en", "settings.providers.empty"));
    const html = await renderExpanded(payload);
    expect(html).toContain(t("en", "settings.providers.empty"));
    expect(html).not.toContain('data-slot="list-row-group"');
    expect(rowsOf(html)).toHaveLength(0);
  });
});

describe("endpoint meta-line disclosure (AC-20 / I-000208)", () => {
  test("template and custom groups state api · base_url · models; builtin groups do not", () => {
    const html = render(
      managePayload({
        provider_catalog: [
          catalogEntry("anthropic", "builtin", { base_url: "https://api.anthropic.com", api: "anthropic" }),
          catalogEntry("workers-ai", "template", { base_url: "https://api.test", api: "openai-completions", models: ["a", "b"] }),
        ],
        keys: [keyRow("anthropic", "a"), keyRow("workers-ai", "b")],
      }),
    );
    expect(groupOf(html, "anthropic label")).not.toContain("settings.providers.expand");
    const templateGroup = groupOf(html, "workers-ai label");
    expect(templateGroup).toContain(">openai-completions</span>");
    expect(templateGroup).toContain(">https://api.test</span>");
    expect(templateGroup).toContain(t("en", "settings.providers.modelCount", { count: 2 }));
  });

  test("a one-key group and a one-model list read singular in en", () => {
    const html = render(
      managePayload({
        provider_catalog: [catalogEntry("workers-ai", "template", { base_url: "https://api.test", api: "openai-completions", models: ["only"] })],
        keys: [keyRow("workers-ai", "solo")],
      }),
    );
    const group = groupOf(html, "workers-ai label");
    expect(group).toContain(t("en", "settings.providers.activeKeys", { count: 1 }));
    expect(group).not.toContain("1 keys");
    expect(group).toContain("1 model");
    expect(group).not.toContain("1 models");
  });

  test("the expand control names the model-id region it toggles", () => {
    const html = render(
      managePayload({
        keys: [keyRow("p", "a")],
        custom_providers: [{ provider_id: "my-gateway", base_url: "https://gw.test/v1", api: "openai-completions", model_ids: ["m1", "m2"] }],
      }),
    );
    const modelsExpandAt = html.indexOf(`>${t("en", "settings.providers.expand")}</button>`);
    const modelsExpandTag = html.slice(html.lastIndexOf("<button", modelsExpandAt), modelsExpandAt);
    expect(modelsExpandTag).toContain('aria-expanded="false"');
    expect(modelsExpandTag).not.toContain("aria-controls");
    expect(html).not.toContain('id="provider-models-my-gateway"');
    expect(html).toContain(`>${t("en", "settings.providers.expand")}</button>`);
  });

  test("expanding states aria-expanded and names the model-id region it mounts", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws/settings");
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          createElement(ProvidersSection, {
            locale: "en" as const,
            base: "/dashboard/acme",
            payload: managePayload({
              custom_providers: [
                { provider_id: "my-gateway", base_url: "https://gw.test/v1", api: "openai-completions", model_ids: ["m1", "m2"] },
              ],
            }),
            onVerify: async () => ({ kind: "success" as const, message: "" }),
            onSettings: async () => ({ kind: "success" as const, message: "" }),
            onPending: () => {},
            notice: null,
            removeOutcome: null,
            onOutcome: () => {},
            onReload: async () => {},
          }),
        );
      });

      const toggle = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "settings.providers.expand"),
      );
      if (!(toggle instanceof win.HTMLElement)) throw new Error("expand control is missing");
      expect(toggle.getAttribute("aria-expanded")).toBe("false");

      await act(async () => {
        toggle.click();
      });

      const expanded = container.querySelector(`[aria-expanded="true"]`);
      if (!(expanded instanceof win.HTMLElement)) throw new Error("the control did not expand");
      const regionId = expanded.getAttribute("aria-controls");
      expect(regionId).toBe("provider-models-my-gateway");
      const region = regionId === null ? null : container.querySelector(`#${regionId}`);
      if (!(region instanceof win.HTMLElement)) throw new Error("the named region is missing");
      expect(region.textContent).toContain("m1");
      expect(region.textContent).toContain("m2");
      expect(expanded.textContent).toBe(t("en", "settings.providers.collapse"));

      await act(async () => {
        root.unmount();
      });
    } finally {
      cleanup();
    }
  });

  test("a large catalog vocabulary renders fully but the disclosure list carries the scroll bound", async () => {
    const modelIds = Array.from({ length: 594 }, (_, i) => `model-${i}`);
    const { win, cleanup } = installDom("http://localhost/dashboard/ws/settings");
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          createElement(ProvidersSection, {
            locale: "en" as const,
            base: "/dashboard/acme",
            payload: managePayload({
              provider_catalog: [
                catalogEntry("workers-ai", "template", {
                  base_url: "https://api.test",
                  api: "openai-completions",
                  models: modelIds,
                }),
              ],
              keys: [keyRow("workers-ai", "solo")],
            }),
            onVerify: async () => ({ kind: "success" as const, message: "" }),
            onSettings: async () => ({ kind: "success" as const, message: "" }),
            onPending: () => {},
            notice: null,
            removeOutcome: null,
            onOutcome: () => {},
            onReload: async () => {},
          }),
        );
      });

      const toggle = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "settings.providers.expand"),
      );
      if (!(toggle instanceof win.HTMLElement)) throw new Error("expand control is missing");
      await act(async () => {
        toggle.click();
      });

      const region = container.querySelector("#provider-models-workers-ai");
      if (!(region instanceof win.HTMLElement)) throw new Error("the model-id region is missing");
      expect(region.classList.contains("max-h-72")).toBe(true);
      expect(region.classList.contains("overflow-y-auto")).toBe(true);
      expect(region.children.length).toBe(modelIds.length);

      await act(async () => {
        root.unmount();
      });
    } finally {
      cleanup();
    }
  });

  test("the declaration is the authority for both the count and the disclosure list (I-000644)", async () => {
    const stored = ["decl-a", "decl-b", "decl-c", "decl-d", "decl-e"];
    const { win, cleanup } = installDom("http://localhost/dashboard/ws/settings");
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          createElement(ProvidersSection, {
            locale: "en" as const,
            base: "/dashboard/acme",
            payload: managePayload({
              provider_catalog: [
                catalogEntry("workers-ai", "template", {
                  base_url: "https://api.test",
                  api: "openai-completions",
                  models: ["catalog-a", "catalog-b"],
                }),
              ],
              keys: [keyRow("workers-ai", "solo")],
              custom_providers: [
                {
                  provider_id: "workers-ai",
                  base_url: "https://api.test",
                  api: "openai-completions",
                  model_ids: stored,
                },
              ],
            }),
            onVerify: async () => ({ kind: "success" as const, message: "" }),
            onSettings: async () => ({ kind: "success" as const, message: "" }),
            onPending: () => {},
            notice: null,
            removeOutcome: null,
            onOutcome: () => {},
            onReload: async () => {},
          }),
        );
      });

      expect(container.textContent).toContain(t("en", "settings.providers.modelCount", { count: stored.length }));
      expect(container.textContent).not.toContain(t("en", "settings.providers.modelCount", { count: 2 }));

      const toggle = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "settings.providers.expand"),
      );
      if (!(toggle instanceof win.HTMLElement)) throw new Error("expand control is missing");
      await act(async () => {
        toggle.click();
      });

      const region = container.querySelector("#provider-models-workers-ai");
      if (!(region instanceof win.HTMLElement)) throw new Error("the model-id region is missing");
      expect([...region.querySelectorAll("li")].map((li) => li.textContent)).toEqual(stored);

      await act(async () => {
        root.unmount();
      });
    } finally {
      cleanup();
    }
  });

  test("a provider with no declaration reports the catalog's vocabulary AS the catalog's", async () => {
    const html = render(
      managePayload({
        provider_catalog: [
          catalogEntry("workers-ai", "template", {
            base_url: "https://api.test",
            api: "openai-completions",
            models: ["catalog-a", "catalog-b"],
          }),
        ],
        keys: [keyRow("workers-ai", "solo")],
      }),
    );
    const group = groupOf(html, "workers-ai label");
    expect(group).toContain(t("en", "settings.providers.modelCount", { count: 2 }));
    expect(group).toContain(t("en", "settings.providers.catalogVocabulary"));
  });
});

describe("model picker trigger", () => {
  test("a declaration group renders the edit trigger in its meta line; a key-only template group renders none", () => {
    const html = render(
      managePayload({
        provider_catalog: [
          catalogEntry("workers-ai", "template", { base_url: "https://api.test", api: "openai-completions", models: ["a"] }),
        ],
        keys: [keyRow("workers-ai", "b")],
        custom_providers: [{ provider_id: "my-gateway", base_url: "https://gw.test/v1", api: "openai-completions", model_ids: ["m1"] }],
      }),
    );
    const trigger = `>${t("en", "settings.providers.models.trigger")}</button>`;
    expect(groupOf(html, "workers-ai label")).not.toContain(trigger);
    expect(groupOf(html, "my-gateway")).toContain(trigger);
  });
});

describe("remove routes stay intact", () => {
  test("a key row keeps its per-key remove control and a declaration keeps its card-level one", async () => {
    const html = await renderExpanded(
      managePayload({
        keys: [keyRow("p", "a")],
        custom_providers: [{ provider_id: "p", base_url: "https://gw.test/v1", api: "openai-completions", model_ids: [] }],
      }),
    );
    const row = rowOf(html, "tail-a");
    expect(row).toContain(`>${t("en", "settings.remove")}</button>`);
    const header = groupHeaderOf(html, "p");
    expect(header.split(`>${t("en", "settings.remove")}</button>`).length - 1).toBe(1);
  });
});

const mergedRow = (): CatalogProvider =>
  catalogEntry("merged-vendor", "template", {
    label: "Merged Vendor",
    base_url: "https://api.merged.test/v1",
    api: "openai-completions",
    models: ["default-a"],
    model_limits: { "anthropic-a": { contextWindow: 4242, maxTokens: 424 } },
    protocols: [
      { api: "openai-completions", base_url: "https://api.merged.test/v1", models: ["default-a"] },
      { api: "anthropic-messages", base_url: "https://api.merged.test/anthropic", models: ["anthropic-a"] },
    ],
  });

const legacyPayload = (baseUrl: string): SettingsManagePayload & ProviderManagementPayload =>
  managePayload({
    provider_catalog: [mergedRow()],
    keys: [keyRow("merged-vendor-anthropic", "k1")],
    custom_providers: [
      {
        provider_id: "merged-vendor-anthropic",
        base_url: baseUrl,
        api: "anthropic-messages",
        model_ids: ["anthropic-a"],
        legacy_of: "merged-vendor",
      },
    ],
  });

async function mountSection(payload: SettingsManagePayload & ProviderManagementPayload) {
  const { win, cleanup } = installDom("http://localhost/dashboard/ws/settings");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(
      createElement(ProvidersSection, {
        locale: "en" as const,
        base: "/dashboard/acme",
        payload,
        onVerify: async () => ({ kind: "success" as const, message: "" }),
        onSettings: async () => ({ kind: "success" as const, message: "" }),
        onPending: () => {},
        notice: null,
        removeOutcome: null,
        onOutcome: () => {},
        onReload: async () => {},
      }),
    );
  });
  await act(async () => {});
  const clickText = async (text: string) => {
    const button = [...win.document.querySelectorAll("button")].find((node) => node.textContent === text);
    if (!(button instanceof win.HTMLElement)) throw new Error(`no button labelled ${text}`);
    await act(async () => {
      button.click();
    });
    await act(async () => {});
  };
  return {
    win,
    container,
    clickText,
    cleanup: async () => {
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

describe("a declaration stored under a collapsed per-protocol id", () => {
  test("the card takes the provider's label, not the stored id, and states the stored endpoint", () => {
    const html = render(legacyPayload("https://api.merged.test/anthropic"));
    const group = groupOf(html, "Merged Vendor");
    expect(group).toContain("anthropic-messages");
    expect(group).toContain("https://api.merged.test/anthropic");
    expect(html).not.toContain("merged-vendor-anthropic");
  });

  test("the disclosure lists the matching protocol's vocabulary, not the row's default", async () => {
    const view = await mountSection(legacyPayload("https://api.merged.test/anthropic"));
    try {
      await view.clickText(t("en", "settings.providers.expand"));
      const region = [...view.container.querySelectorAll("li")].map((li) => li.textContent);
      expect(region).toEqual(["anthropic-a"]);
    } finally {
      await view.cleanup();
    }
  });

  test("the model dialog pre-fills the catalog size for the stored declaration", async () => {
    const view = await mountSection(legacyPayload("https://api.merged.test/anthropic"));
    try {
      await view.clickText(t("en", "settings.providers.models.trigger"));
      await view.clickText(t("en", "settings.providers.models.detailsToggle"));
      const field = view.win.document.querySelector(
        `input[aria-label="${t("en", "settings.providers.models.fields.contextWindow", { model: "anthropic-a" })}"]`,
      ) as HTMLInputElement | null;
      expect(field?.value).toBe("4242");
    } finally {
      await view.cleanup();
    }
  });

  test("a private endpoint reusing the stored id still pre-fills the row's size — the id is the key", async () => {
    const view = await mountSection(legacyPayload("https://private.example.com/v1"));
    try {
      await view.clickText(t("en", "settings.providers.models.trigger"));
      await view.clickText(t("en", "settings.providers.models.detailsToggle"));
      const field = view.win.document.querySelector(
        `input[aria-label="${t("en", "settings.providers.models.fields.contextWindow", { model: "anthropic-a" })}"]`,
      ) as HTMLInputElement | null;
      expect(field?.value).toBe("4242");
    } finally {
      await view.cleanup();
    }
  });
});

describe("sync trigger (I-000644)", () => {
  test("a declaration group offers 同步模型 beside 编辑模型; a provider with no declaration offers neither", () => {
    const html = render(
      managePayload({
        provider_catalog: [
          catalogEntry("workers-ai", "template", { base_url: "https://api.test", api: "openai-completions", models: ["a"] }),
        ],
        keys: [keyRow("workers-ai", "solo")],
        custom_providers: [{ provider_id: "my-gateway", base_url: "https://gw.test/v1", api: "openai-completions", model_ids: ["m1"] }],
      }),
    );
    const sync = `>${t("en", "settings.providers.sync.trigger")}</button>`;
    expect(groupOf(html, "my-gateway")).toContain(sync);
    expect(groupOf(html, "workers-ai label")).not.toContain(sync);
  });
});

describe("the section reads the catalog from the workspace it was handed", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("an embedded section addresses the catalog read to the caller's base, not the page's", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      urls.push(String(input));
      return Response.json({
        provider_catalog: [
          {
            id: "captured-provider",
            label: "Captured Workspace Provider",
            tier: "builtin",
            base_url: null,
            api: "openai-completions",
            models: ["captured-a"],
            model_limits: {},
            verifiable: true,
            usage_probe: false,
            display_group: "catalog",
          },
        ],
        model_limits_snapshot: "snapshot-captured",
      });
    }) as unknown as typeof fetch;
    // The page is mounted under /dashboard/ws; the section answers for /dashboard/beta.
    const { win, cleanup } = installDom("http://localhost/dashboard/ws/settings");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => {
        root.render(
          createElement(CatalogProvidersSection, {
            locale: "en" as const,
            base: "/dashboard/beta",
            payload: {
              ...managePayload(),
              provider_catalog_version: "captured-version",
              custom_providers: [
                { provider_id: "captured-provider", base_url: "https://captured.test/v1", api: "openai-completions", model_ids: ["captured-a"] },
              ],
            },
            onVerify: async () => ({ kind: "success" as const, message: "" }),
            onSettings: async () => ({ kind: "success" as const, message: "" }),
            onPending: () => {},
            notice: null,
            removeOutcome: null,
            onOutcome: () => {},
            onReload: async () => {},
          }),
        );
      });
      await act(async () => {});
      expect(urls).toEqual(["/dashboard/beta/api/provider-catalog?v=captured-version"]);
      expect(container.textContent).toContain("Captured Workspace Provider");
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

describe("provider combobox render bound", () => {
  const many: CatalogProvider[] = [
    ...Array.from({ length: 55 }, (_, index) =>
      catalogEntry(`catalog-${index}`, "template", { eligibility: "template" }),
    ),
    ...Array.from({ length: 5 }, (_, index) =>
      catalogEntry(`common-${index}`, "builtin", { display_group: "common" }),
    ),
  ];

  test("a catalog larger than the cap mounts only the capped rows and names the total", () => {
    const html = renderToStaticMarkup(
      createElement(ProviderComboboxPanel, {
        locale: "en",
        providers: many,
        query: "",
        value: undefined,
        imageId: "omp",
        listboxId: "lb",
        onSelect: () => {},
      }),
    );
    expect((html.match(/role="option"/g) ?? []).length).toBe(PROVIDER_LIST_CAP);
    // Common rows stay first, so every one of them survives the cap.
    for (const index of [0, 4]) {
      expect(html).toContain(`common-${index} label`);
    }
    expect(html).toContain(
      t("en", "settings.catalogTruncated", { count: many.length, cap: PROVIDER_LIST_CAP }),
    );
  });

  test("a query that narrows below the cap renders every match without the truncation copy", () => {
    const html = renderToStaticMarkup(
      createElement(ProviderComboboxPanel, {
        locale: "en",
        providers: many,
        query: "catalog-1",
        value: undefined,
        imageId: "omp",
        listboxId: "lb",
        onSelect: () => {},
      }),
    );
    const options = (html.match(/role="option"/g) ?? []).length;
    expect(options).toBe(11);
    expect(options).toBeLessThan(PROVIDER_LIST_CAP);
    expect(html).not.toContain(t("en", "settings.catalogTruncated", {
      count: many.length,
      cap: PROVIDER_LIST_CAP,
    }));
  });
});
