/**
 * ONE bot route, two faces. These pins mount `BotDetailPage` against a
 * stubbed network and assert the face contract end to end:
 *
 *   owner    — 概览/配置 tabs, the full config machinery, pricing and archive;
 *   consumer — no tab bar, a read-only notice for shared bots, and NONE of the
 *              owner's provider/seat/chain/pricing machinery (absence, not disabled);
 *   unshared — the multiplier is ×1, disabled, with the shared-only note;
 *   archived — the banner to both faces, restore for the owner, a locked
 *              config face, and nothing at all for the consumer.
 * See docs/specs/feature/app-detail-visibility.md.
 */
import { describe, expect, test } from "bun:test";
import type { Element as DomElement, HTMLElement as DomHTMLElement, Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { BotDetailPage } from "../../src/spa/pages/BotDetailPage";
import { installDom } from "./dom";

const BOOT: SpaBoot = { locale: "en", login: "mallory", name: "Mallory" };

function botPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    can_manage: true,
    owned: true,
    archived: false,
    official_workspace: true,
    app: {
      github_app_id: null,
      id: "bot-1",
      name: "Team bot",
      description: "The team's review bot.",
      status: null,
      scope: "owned",
      sandbox_image_id: "omp",
      multiplier: 1,
      monthly_rp: null,
      last_webhook_at: null,
      github_name: null,
      github_slug: null,
      github_description: null,
      github_html_url: null,
      github_avatar_url: null,
      github_metadata_synced_at: null,
    },
    installations: [],
    keys: [],
    model_chain: "anthropic/claude",
    model_roles: {},
    model_chains: [],
    custom_providers: [],
    configured_providers: [],
    provider_catalog_version: "fixture-catalog",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: [],
    sandbox_images: [{ id: "omp", enabled: true }],
    overview: {
      provider_workspace: "Acme",
      month_used_rp: 1240,
      plan_monthly_rp: null,
      effective_ceiling: null,
      default_chain: "anthropic/claude",
      mounted_apps: [{ id: "app-1", github_app_id: 4803300, name: "Wood's Inspector" }],
    },
    ...overrides,
  };
}

const CONSUMER = botPayload({
  can_manage: false,
  owned: false,
  official_workspace: undefined,
  app: { ...(botPayload().app as Record<string, unknown>), scope: "shared", multiplier: 4 },
  overview: {
    provider_workspace: "platform",
    month_used_rp: 90,
    plan_monthly_rp: 5000,
    // The bot's own ceiling binds this workspace: it wins over the plan.
    effective_ceiling: 3000,
    default_chain: "anthropic/claude",
    mounted_apps: [{ id: "app-1", github_app_id: 4803300, name: "Wood's Inspector" }],
  },
});

async function openConfigTab(win: ReturnType<typeof installDom>["win"], container: Element): Promise<void> {
  const tab = [...container.querySelectorAll('[role="tab"]')].find(
    (node) => node.textContent === t("en", "botDetail.tab.config"),
  );
  if (tab === undefined) return;
  const pointer = (type: string) => new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const events = [pointer("pointerdown"), mouse("mousedown"), pointer("pointerup"), mouse("mouseup"), mouse("click")] as unknown as Event[];
  await act(async () => {
    for (const event of events) tab.dispatchEvent(event);
  });
  for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
}

async function mountBot(
  payload: Record<string, unknown>,
  {
    openConfig = true,
    onPricingSave,
  }: {
    openConfig?: boolean;
    onPricingSave?: (body: Record<string, unknown>) => Record<string, unknown>;
  } = {},
) {
  const { win, cleanup } = installDom("https://worker.local/dashboard/acme/bots/bot-1");
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  const settingsPosts: Array<Record<string, string>> = [];
  let currentPayload = payload;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/review-bots/bot-1/settings") && init?.method === "POST") {
      const fields = Object.fromEntries(new URLSearchParams(String(init.body ?? "")).entries());
      settingsPosts.push(fields);
      if (fields.op === "save-chain" && fields.name === undefined) {
        const overview = currentPayload.overview as Record<string, unknown> | undefined;
        currentPayload = {
          ...currentPayload,
          model_chain: fields.model_chain ?? null,
          overview: overview ? { ...overview, default_chain: fields.model_chain ?? null } : overview,
        };
      }
      return Response.json({ ok: true });
    }
    if (url.endsWith("/api/review-bots/bot-1/profile") && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      const app = currentPayload.app as Record<string, unknown>;
      currentPayload = {
        ...currentPayload,
        app: {
          ...app,
          name: body.name ?? app.name,
          description: body.description === undefined ? app.description : body.description,
        },
      };
      return Response.json({ ok: true });
    }
    if (onPricingSave !== undefined && url.endsWith("/api/review-bots/bot-1/pricing") && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      currentPayload = onPricingSave(body);
      return Response.json({ ok: true });
    }
    if (url.includes("/api/review-bots/bot-1/bot")) return Response.json(currentPayload);
    if (url.endsWith("/api/review-bots/bot-1/models")) return Response.json({ groups: [] });
    if (url.includes("/api/provider-catalog")) {
      return Response.json({ provider_catalog: [], model_limits_snapshot: "fixture-snapshot" });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => root.render(createElement(BotDetailPage, { boot: BOOT, botId: "bot-1" })));
    for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
    if (openConfig) await openConfigTab(win, container as unknown as Element);
  } catch (err) {
    globalThis.fetch = realFetch;
    throw err;
  }
  return {
    win,
    container,
    calls,
    settingsPosts,
    text: () => container.textContent ?? "",
    async close() {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

const NO_RP = /\bRP\b/;

async function openRowEditor(container: DomElement, title: string): Promise<HTMLElement> {
  const row = [...container.querySelectorAll('[data-slot="settings-row"]')].find(
    (node) => node.querySelector("h3")?.textContent === title,
  );
  expect(row, `settings row ${title}`).toBeDefined();
  const edit = row!.querySelector('[data-slot="settings-row-edit"]') as unknown as DomHTMLElement | null;
  expect(edit, `edit button on ${title}`).not.toBeNull();
  await act(async () => edit!.click());
  const editor = row!.querySelector('[data-slot="settings-row-editor"]');
  expect(editor, `open editor on ${title}`).not.toBeNull();
  return editor as unknown as HTMLElement;
}

function typeInput(win: Window, input: Element, value: string): Promise<void> {
  return act(async () => {
    const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
}

function multiplierSurfaces(container: Element): { band: string; capability: string[] } {
  const band = container.querySelector('[data-slot="metric-band"]')?.textContent ?? "";
  const value = container.querySelector('[data-slot="bot-multiplier-value"]')?.textContent ?? "";
  const capability = value === "" ? [] : [`${t("en", "bots.fieldMultiplier")}: ${value}`];
  return { band, capability };
}

describe("the owner face", () => {
  test("renders 概览/配置 tabs with both faces' sections, Credits at two decimals", async () => {
    const face = await mountBot(botPayload());
    try {
      const tabs = [...(face.container.querySelector('[role="tablist"]')?.querySelectorAll('[role="tab"]') ?? [])].map(
        (tab) => tab.textContent,
      );
      expect(tabs).toEqual([t("en", "botDetail.tab.overview"), t("en", "botDetail.tab.config")]);

      const text = face.text();
      // 概览: usage, capability, mounts, share state.
      expect(text).toContain(t("en", "botDetail.usage.title"));
      expect(text).toContain(t("en", "bots.fieldCapability"));
      expect(text).toContain(t("en", "bots.fieldMounted"));
      expect(text).toContain(t("en", "bots.fieldSharing"));
      // 配置: identity, pricing, providers, chains, seats, danger zone.
      expect(text).toContain(t("en", "botDetail.identity.title"));
      expect(text).toContain(t("en", "botDetail.share.title"));
      expect(text).toContain(t("en", "botDetail.overrides.title"));
      expect(text).toContain(t("en", "settings.providers.title"));
      expect(text).toContain(t("en", "settings.modelChains"));
      expect(text).toContain(t("en", "settings.seats"));
      expect(text).not.toContain(t("en", "settings.runtimeHarness"));
      expect(text).not.toContain(t("en", "bots.capabilitySandbox", { id: "omp" }));
      expect(text).toContain(t("en", "botDetail.archive.dangerTitle"));
      // The common header carries the mount identity: the name, the muted
      // internal id, and the provider workspace — visible chrome, not a URL.
      expect(text).toContain("bot-1");
      expect(text).toContain("Acme");
      // The metric band and the usage rows speak Credits at two decimals.
      expect(text).toContain("1.24 Credits");
      expect(text).toContain(t("en", "credits.usedThisMonth"));
      // No RP unit anywhere on the rendered page.
      expect(text).not.toMatch(NO_RP);
    } finally {
      await face.close();
    }
  });

  test("model chains render as one unified SettingsRow list with non-removable Default and inline builder", async () => {
    const face = await mountBot(
      botPayload({
        model_chain: "anthropic/claude, openai/gpt-4o",
        model_chains: [
          { name: "fast-triage", chain: "openai/gpt-4o", is_default: false, created_at: "t", updated_at: "t" },
        ],
      }),
    );
    try {
      await openConfigTab(face.win, face.container as unknown as Element);
      const defaultRow = face.container.querySelector('[data-setting="model-chain-default"]') as unknown as HTMLElement | null;
      const namedRow = face.container.querySelector('[data-setting="model-chain-fast-triage"]') as unknown as HTMLElement | null;
      expect(defaultRow).not.toBeNull();
      expect(namedRow).not.toBeNull();
      expect(defaultRow!.textContent).toContain(t("en", "settings.defaultChainBadge"));
      expect(defaultRow!.textContent).toContain("anthropic/claude → openai/gpt-4o");
      expect(defaultRow!.textContent).not.toContain(t("en", "settings.remove"));
      expect(namedRow!.textContent).toContain("fast-triage");
      expect(namedRow!.textContent).toContain(t("en", "settings.remove"));
      expect(namedRow!.textContent).toContain(t("en", "settingsRow.edit"));

      const chainsSection = defaultRow!.closest('[data-slot="flow-section"]') as HTMLElement;
      expect(chainsSection.querySelector('[role="tablist"]')).toBeNull();
      expect(chainsSection.querySelector('input[role="combobox"]')).toBeNull();

      const editButton = defaultRow!.querySelector('[data-slot="settings-row-edit"]') as unknown as HTMLButtonElement;
      await act(async () => editButton.click());
      const editor = defaultRow!.querySelector('[data-slot="settings-row-editor"]') as unknown as HTMLElement | null;
      expect(editor).not.toBeNull();
      expect(editor!.className).toContain("bg-(--surface-recessed)");
      expect(editor!.closest('[data-slot="model-chain-item"]')).not.toBeNull();
      expect(editor!.querySelector('input[role="combobox"]')).not.toBeNull();
    } finally {
      await face.close();
    }
  });

  test("an unshared owner sees the multiplier ×1 disabled with the shared-only note", async () => {
    const face = await mountBot(botPayload());
    try {
      await openRowEditor(face.container, t("en", "botDetail.share.multiplier"));
      const input = face.container.querySelector(
        `input[aria-label="${t("en", "botDetail.share.multiplier")}"]`,
      ) as HTMLInputElement | null;
      expect(input).not.toBeNull();
      expect(input?.disabled).toBe(true);
      expect(input?.value).toBe("1");
      expect(face.text()).toContain(t("en", "botDetail.share.inactiveHint"));
    } finally {
      await face.close();
    }
  });

  test("an unshared bot with a stored multiplier is effectively ×1 everywhere it is presented", async () => {
    // Every EFFECTIVE presentation reads ×1: the metric band, the capability
    // line — and the DISABLED pricing input, because an unshared bot has no
    // consumer. The stored 3 survives as the draft the input binds once
    // sharing switches back on.
    const priced = botPayload({
      app: { ...(botPayload().app as Record<string, unknown>), scope: "owned", multiplier: 3 },
    });
    const face = await mountBot(priced);
    try {
      await openRowEditor(face.container, t("en", "botDetail.share.multiplier"));
      const text = face.text();
      const capability = text.split(t("en", "bots.fieldMultiplier"));
      // Header metric + capability line both read ×1, never ×3.
      expect(text).not.toContain("×3");
      expect(text).toContain("×1");
      expect(capability.length).toBeGreaterThan(1);
      const input = face.container.querySelector(
        `input[aria-label="${t("en", "botDetail.share.multiplier")}"]`,
      ) as HTMLInputElement | null;
      expect(input?.disabled).toBe(true);
      expect(input?.value).toBe("1");
    } finally {
      await face.close();
    }
  });

  test("sharing a stored-3 bot shows ×3 on display surfaces and keeps 3 in the input", async () => {
    // The draft is kept, not overwritten: once shared, both the owner's display
    // surfaces and the now-editable input present the stored 3.
    const shared3 = botPayload({
      app: { ...(botPayload().app as Record<string, unknown>), scope: "shared", multiplier: 3 },
    });
    const face = await mountBot(shared3);
    try {
      await openRowEditor(face.container, t("en", "botDetail.share.multiplier"));
      const input = face.container.querySelector(
        `input[aria-label="${t("en", "botDetail.share.multiplier")}"]`,
      ) as HTMLInputElement | null;
      expect(input?.disabled).toBe(false);
      expect(input?.value).toBe("3");
      const shown = multiplierSurfaces(face.container as unknown as Element);
      expect(shown.band).toContain(`${t("en", "bots.fieldMultiplier")}×3`);
      expect(shown.capability).toEqual([`${t("en", "bots.fieldMultiplier")}: ×3`]);
      expect(face.text()).not.toContain("×1");
    } finally {
      await face.close();
    }
  });

  test("an owner-shared bot shows stored 0.6 and reflects a saved refresh to 3", async () => {
    const face = await mountBot(
      botPayload({ app: { ...(botPayload().app as Record<string, unknown>), scope: "shared", multiplier: 0.6 } }),
      {
        onPricingSave: (body) =>
          botPayload({
            app: {
              ...(botPayload().app as Record<string, unknown>),
              scope: "shared",
              multiplier: Number(body.multiplier ?? 0.6),
            },
          }),
      },
    );
    try {
      const editor = await openRowEditor(face.container, t("en", "botDetail.share.multiplier"));
      const input = editor.querySelector(
        `input[aria-label="${t("en", "botDetail.share.multiplier")}"]`,
      ) as unknown as HTMLInputElement;
      expect(input.disabled).toBe(false);
      expect(input.value).toBe("0.6");
      const initial = multiplierSurfaces(face.container as unknown as Element);
      expect(initial.band).toContain(`${t("en", "bots.fieldMultiplier")}×0.6`);
      expect(initial.capability).toEqual([`${t("en", "bots.fieldMultiplier")}: ×0.6`]);

      await typeInput(face.win, input, "3");
      const save = [...editor.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "common.save"),
      ) as HTMLButtonElement | undefined;
      expect(save).toBeDefined();
      await act(async () => save?.click());
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});

      const updated = multiplierSurfaces(face.container as unknown as Element);
      expect(updated.band).toContain(`${t("en", "bots.fieldMultiplier")}×3`);
      expect(updated.band).not.toContain("×0.6");
      expect(updated.capability).toEqual([`${t("en", "bots.fieldMultiplier")}: ×3`]);
      const reopened = await openRowEditor(face.container, t("en", "botDetail.share.multiplier"));
      expect(
        (reopened.querySelector(`input[aria-label="${t("en", "botDetail.share.multiplier")}"]`) as unknown as HTMLInputElement).value,
      ).toBe("3");
    } finally {
      await face.close();
    }
  });

  test("a shared owner keeps the multiplier editable", async () => {
    const shared = botPayload({
      app: { ...(botPayload().app as Record<string, unknown>), scope: "shared", multiplier: 2 },
    });
    const face = await mountBot(shared);
    try {
      await openRowEditor(face.container, t("en", "botDetail.share.multiplier"));
      const input = face.container.querySelector(
        `input[aria-label="${t("en", "botDetail.share.multiplier")}"]`,
      ) as HTMLInputElement | null;
      expect(input?.disabled).toBe(false);
      expect(input?.value).toBe("2");
      expect(face.text()).not.toContain(t("en", "botDetail.share.inactiveHint"));
    } finally {
      await face.close();
    }
  });
});

describe("the overview default chain row", () => {
  test("states identity once and places the default chain once inside the overview cards, without a floating strip", async () => {
    const base = botPayload();
    const chain = "openai/gpt-5, anthropic/claude";
    const face = await mountBot(
      {
        ...base,
        model_chain: chain,
        model_chains: [{ name: "deep-review", chain: "anthropic/claude", is_default: false }],
        overview: { ...(base.overview as Record<string, unknown>), default_chain: chain },
      },
      { openConfig: false },
    );
    try {
      const text = face.text();
      const value = face.container.querySelector('[data-slot="bot-default-chain-value"]');
      expect(value?.textContent).toBe("openai/gpt-5 → anthropic/claude");
      expect(face.container.querySelector('[data-slot="page-header"] [data-slot="bot-default-chain"]')).toBeNull();
      expect(face.container.querySelector('[data-slot="page-header"] a[href$="/bots"]')).not.toBeNull();
      expect(face.container.querySelector('[data-slot="page-header-actions"]')).not.toBeNull();
      expect(text.split("openai/gpt-5").length - 1).toBe(1);
      expect(text).not.toContain(
        t("en", "bots.capabilityDefaultChain", { models: "openai/gpt-5, anthropic/claude" }),
      );
      // Identity, mounted and sharing facts stay intact.
      expect(text).toContain("Team bot");
      expect(text).toContain("The team's review bot.");
      expect(text).toContain("bot-1");
      expect(text).toContain(t("en", "bots.fieldMounted"));
      expect(text).toContain(t("en", "bots.fieldSharing"));
      expect(multiplierSurfaces(face.container as unknown as Element).capability).toHaveLength(1);
      expect(text).toContain("deep-review");
    } finally {
      await face.close();
    }
  });

  test("keeps the overview default chain row read-only with no edit button or inline editor", async () => {
    const face = await mountBot(botPayload(), { openConfig: false });
    try {
      const strip = face.container.querySelector('[data-slot="bot-default-chain"]') as unknown as HTMLElement;
      expect(strip).not.toBeNull();
      expect(strip.closest('[data-slot="bot-overview-card"]')).not.toBeNull();
      expect(strip.querySelector('[data-slot="bot-default-chain-value"]')?.textContent).toBe("anthropic/claude");
      expect(strip.querySelector('[data-slot="settings-row"]')).toBeNull();
      expect(strip.querySelector('[data-slot="settings-row-edit"]')).toBeNull();
      expect(strip.querySelector('[data-slot="settings-row-editor"]')).toBeNull();
      expect(strip.querySelectorAll("button, input, select, [role='combobox']")).toHaveLength(0);
      expect(face.settingsPosts).toEqual([]);
    } finally {
      await face.close();
    }
  });

  test("shows the unset copy when the header default chain is empty", async () => {
    const base = botPayload();
    const face = await mountBot(
      {
        ...base,
        model_chain: "",
        overview: { ...(base.overview as Record<string, unknown>), default_chain: "" },
      },
      { openConfig: false },
    );
    try {
      expect(face.container.querySelector('[data-slot="bot-default-chain-value"]')?.textContent).toBe(
        t("en", "bots.capabilityChainUnset"),
      );
    } finally {
      await face.close();
    }
  });

  test("owner tab bar uses line tabs with no extra config toggle button and a 2-column overview grid", async () => {
    const face = await mountBot(botPayload(), { openConfig: false });
    try {
      const pathname = face.win.location.pathname;
      const tabList = face.container.querySelector('[role="tablist"]')!;
      expect(tabList.getAttribute("data-variant")).toBe("line");
      expect(tabList.className).not.toContain("bg-muted");

      const tabHeader = face.container.querySelector('[data-slot="bot-detail-tab-header"]')!;
      expect(tabHeader).not.toBeNull();
      expect(tabHeader.className.split(/\s+/)).toContain("justify-between");
      expect(tabHeader.contains(tabList)).toBe(true);

      const overviewPanel = [...face.container.querySelectorAll('[role="tabpanel"]')].find(
        (node) => node.getAttribute("data-state") === "active",
      )!;
      const grid = overviewPanel.querySelector('[data-slot="bot-overview-grid"]')!;
      expect(grid).not.toBeNull();
      const gridClasses = grid.className.split(/\s+/);
      expect(gridClasses).toContain("grid-cols-1");
      expect(gridClasses).toContain("md:grid-cols-2");
      const sectionTitles = [...grid.querySelectorAll('[data-slot="bot-overview-card"] h3')].map(
        (node) => node.textContent,
      );
      expect(sectionTitles).toEqual([
        t("en", "botDetail.usage.title"),
        t("en", "bots.fieldMounted"),
        t("en", "bots.fieldCapability"),
      ]);

      expect(
        [...tabHeader.querySelectorAll("button")].find(
          (button) => button.textContent === t("en", "botDetail.goToConfig"),
        ),
      ).toBeUndefined();
      await openConfigTab(face.win, face.container as unknown as Element);

      const tabs = [...face.container.querySelectorAll('[role="tab"]')];
      const overviewTab = tabs.find((tab) => tab.textContent === t("en", "botDetail.tab.overview"));
      const configTab = tabs.find((tab) => tab.textContent === t("en", "botDetail.tab.config"));
      expect(configTab?.getAttribute("aria-selected")).toBe("true");
      expect(configTab?.getAttribute("data-state")).toBe("active");
      expect(overviewTab?.getAttribute("data-state")).toBe("inactive");
      expect(face.settingsPosts).toEqual([]);
      expect(face.win.location.pathname).toBe(pathname);
      expect(face.container.querySelector('[data-slot="bot-default-chain"] button')).toBeNull();

      expect(
        [...tabHeader.querySelectorAll("button")].find(
          (button) => button.textContent === t("en", "botDetail.backToOverview"),
        ),
      ).toBeUndefined();
      const overviewTabButton = [...tabHeader.querySelectorAll('[role="tab"]')].find(
        (tab) => tab.textContent === t("en", "botDetail.tab.overview"),
      ) as unknown as HTMLElement;
      const pointer = (type: string) =>
        new face.win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
      const mouse = (type: string) =>
        new face.win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
      const events = [
        pointer("pointerdown"),
        mouse("mousedown"),
        pointer("pointerup"),
        mouse("mouseup"),
        mouse("click"),
      ] as unknown as Event[];
      await act(async () => {
        for (const event of events) overviewTabButton.dispatchEvent(event);
      });
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(overviewTab?.getAttribute("data-state")).toBe("active");
      expect(face.win.location.pathname).toBe(pathname);
    } finally {
      await face.close();
    }
  });

  test("bot scalar settings render unified settings-row summaries without flat inputs and edit inline", async () => {
    const face = await mountBot(
      botPayload({
        app: { ...(botPayload().app as Record<string, unknown>), scope: "shared", multiplier: 2, monthly_rp: 12340 },
      }),
    );
    try {
      for (const title of [
        t("en", "botDetail.identity.name"),
        t("en", "botDetail.identity.description"),
        t("en", "botDetail.share.switch"),
        t("en", "botDetail.share.multiplier"),
        t("en", "botDetail.share.monthlyCap"),
      ]) {
        const row = [...face.container.querySelectorAll('[data-slot="settings-row"]')].find(
          (node) => node.querySelector("h3")?.textContent === title,
        );
        expect(row, `summary row for ${title}`).toBeDefined();
        expect(row!.querySelector('[data-slot="settings-row-value"]')?.textContent).toBeTruthy();
        expect(row!.querySelector('[data-slot="settings-row-editor"]')).toBeNull();
        expect(row!.querySelectorAll("input, textarea, select")).toHaveLength(0);
      }

      const nameEditor = await openRowEditor(face.container, t("en", "botDetail.identity.name"));
      const nameInput = nameEditor.querySelector("input") as HTMLInputElement;
      expect(nameInput.value).toBe("Team bot");
      await typeInput(face.win, nameInput, "Renamed bot");
      const nameSave = [...nameEditor.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "common.save"),
      ) as HTMLButtonElement;
      await act(async () => nameSave.click());
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      const nameRow = [...face.container.querySelectorAll('[data-slot="settings-row"]')].find(
        (node) => node.querySelector("h3")?.textContent === t("en", "botDetail.identity.name"),
      )!;
      expect(nameRow.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("Renamed bot");
    } finally {
      await face.close();
    }
  });

  test("the consumer face shows the default chain once without an edit affordance", async () => {
    const face = await mountBot(CONSUMER);
    try {
      const value = face.container.querySelector('[data-slot="bot-default-chain-value"]');
      expect(value?.textContent).toBe("anthropic/claude");
      expect(face.text().split("anthropic/claude").length - 1).toBe(1);
      expect(face.text()).not.toContain(t("en", "botDetail.editDefaultChain"));
      expect(face.text()).not.toContain(t("en", "botDetail.goToConfig"));
      const strip = face.container.querySelector('[data-slot="bot-default-chain"]');
      expect(strip?.querySelector('[data-slot="settings-row-edit"]')).toBeNull();
      expect(strip?.querySelectorAll("button, input, select, [role='combobox']")).toHaveLength(0);
    } finally {
      await face.close();
    }
  });
});

describe("mounted App links", () => {
  test("a mounted App opens in place instead of reloading the document", async () => {
    const face = await mountBot(botPayload(), { openConfig: false });
    try {
      const link = [...face.container.querySelectorAll("a")].find(
        (node) => node.textContent === "Wood's Inspector",
      );
      expect(link).toBeDefined();
      const event = new face.win.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      const scope = globalThis as unknown as Record<string, unknown>;
      const prevPopState = Object.getOwnPropertyDescriptor(scope, "PopStateEvent");
      scope.PopStateEvent = (face.win as unknown as Record<string, unknown>).PopStateEvent ?? face.win.Event;
      try {
        await act(async () => {
          link?.dispatchEvent(event);
        });
      } finally {
        if (prevPopState === undefined) delete scope.PopStateEvent;
        else Object.defineProperty(scope, "PopStateEvent", prevPopState);
      }
      expect(event.defaultPrevented).toBe(true);
      expect(face.win.location.pathname).toBe("/dashboard/acme/apps/4803300");
    } finally {
      await face.close();
    }
  });
});

describe("the config-only reads", () => {
  test("opening 概览 reads neither the model options nor the provider catalog", async () => {
    const face = await mountBot(botPayload(), { openConfig: false });
    try {
      expect(face.text()).toContain(t("en", "bots.fieldCapability"));
      expect(face.text()).not.toContain(t("en", "settings.providers.title"));
      expect(face.calls.some((url) => url.endsWith("/api/review-bots/bot-1/models"))).toBe(false);
      expect(face.calls.some((url) => url.includes("/api/provider-catalog"))).toBe(false);
    } finally {
      await face.close();
    }
  });
});

describe("the consumer face", () => {
  test("a member of the owning workspace gets the same read-only face, no machinery", async () => {
    // The route's member answer: owned but not manageable, and no
    // `official_workspace` fact (the switch is a manager surface).
    const face = await mountBot({
      ...botPayload({ can_manage: false, model_chains: [] }),
      official_workspace: undefined,
    });
    try {
      expect(face.container.querySelector('[role="tablist"]')).toBeNull();
      expect(face.container.querySelector(`input[aria-label="${t("en", "botDetail.share.multiplier")}"]`)).toBeNull();
      expect(face.text()).not.toContain(t("en", "botDetail.share.switch"));
      expect(face.text()).not.toContain(t("en", "botDetail.consumer.readOnlyNotice"));
    } finally {
      await face.close();
    }
  });

  test("has no tab bar and none of the owner's machinery — absence, not disabled", async () => {
    const face = await mountBot(CONSUMER);
    try {
      expect(face.container.querySelector('[role="tablist"]')).toBeNull();
      const text = face.text();
      expect(text).toContain(t("en", "botDetail.consumer.readOnlyNotice"));
      // The read-only sections stay.
      expect(text).toContain(t("en", "botDetail.usage.title"));
      expect(text).toContain(t("en", "bots.fieldCapability"));
      expect(text).toContain(t("en", "bots.fieldMounted"));
      // Absent by absence: no providers, seats, chains, pricing, identity,
      // archive or tab labels anywhere in the markup.
      for (const absent of [
        t("en", "settings.providers.title"),
        t("en", "settings.seats"),
        t("en", "settings.modelChains"),
        t("en", "botDetail.share.title"),
        t("en", "botDetail.overrides.title"),
        t("en", "botDetail.identity.title"),
        t("en", "botDetail.archive.open"),
        t("en", "botDetail.archive.dangerTitle"),
        t("en", "botDetail.tab.overview"),
        t("en", "botDetail.tab.config"),
      ]) {
        expect(text.includes(absent), absent).toBe(false);
      }
      // No control carries the owner's write affordances either.
      expect(face.container.querySelector(`input[aria-label="${t("en", "botDetail.share.multiplier")}"]`)).toBeNull();
      expect(face.container.querySelector(`input[aria-label="${t("en", "botDetail.identity.name")}"]`)).toBeNull();
      expect(face.text()).not.toMatch(NO_RP);
    } finally {
      await face.close();
    }
  });

  test("spend reads against the enforced ceiling and the multiplier is visible", async () => {
    const face = await mountBot(CONSUMER);
    try {
      const text = face.text();
      // 90 RP at the 1,000 fallback rate, and the BOT's 3,000 RP ceiling — not
      // the 5,000 RP plan allowance, which is a separate limit.
      expect(text).toContain("0.09 Credits");
      expect(text).toContain("3.00 Credits");
      expect(text).toContain("2.91 Credits");
      expect(text).not.toContain("5.00 Credits");
      // The band states the month's spend alone; the enforced ceiling rides the
      // usage rows above, never the figure.
      const band = face.container.querySelector('[data-slot="metric-band"]')?.textContent ?? "";
      expect(band).toContain("0.09 Credits");
      expect(band).not.toContain("0.09 Credits / 3.00 Credits");
      // Item 13: a shared bot's stored multiplier shows through.
      expect(text).toContain("×4");
      // The billing source names the providing workspace.
      expect(text).toContain(t("en", "botDetail.usage.source"));
      expect(text).toContain("platform");
    } finally {
      await face.close();
    }
  });

  test("the served credit rate converts the consumer's spend and ceiling", async () => {
    const face = await mountBot({ ...CONSUMER, rp_per_credit: 500 });
    try {
      const text = face.text();
      expect(text).toContain("0.18 Credits");
      expect(text).toContain("6.00 Credits");
    } finally {
      await face.close();
    }
  });
});

describe("the archived faces", () => {
  test("the owner sees the banner, the restore action, and a locked config face", async () => {
    const face = await mountBot(botPayload({ archived: true }));
    try {
      const text = face.text();
      expect(text).toContain(t("en", "botDetail.archive.ownerBanner"));
      expect(text).toContain(t("en", "botDetail.archive.lockedNotice"));
      const restore = [...(face.container.querySelectorAll("button") as unknown as HTMLButtonElement[])].find(
        (button) => button.textContent === t("en", "botDetail.archive.restore"),
      );
      expect(restore).toBeDefined();
      // The config face is a read-only fieldset: sections visible, controls locked.
      const fieldset = face.container.querySelector("fieldset[disabled]");
      expect(fieldset).not.toBeNull();
      expect(fieldset?.querySelector('[data-setting="bot-profile-name"]')).not.toBeNull();
      expect(fieldset?.querySelectorAll('[data-slot="settings-row-editor"]')).toHaveLength(0);
      // 概览 stays readable.
      expect(text).toContain(t("en", "botDetail.usage.title"));
      expect(text).toContain("1.24 Credits");
      // The archive action itself is gone once archived — restore is the write.
      expect(text).not.toContain(t("en", "botDetail.archive.open"));
    } finally {
      await face.close();
    }
  });

  test("the consumer sees the banner and no config at all", async () => {
    const face = await mountBot(botPayload({ ...CONSUMER, archived: true }));
    try {
      const text = face.text();
      expect(text).toContain(t("en", "botDetail.archive.consumerBanner"));
      expect(text).not.toContain(t("en", "botDetail.archive.ownerBanner"));
      expect(face.container.querySelector('[role="tablist"]')).toBeNull();
      expect(face.container.querySelector("fieldset")).toBeNull();
      expect(text).not.toContain(t("en", "botDetail.identity.title"));
      expect(text).not.toContain(t("en", "botDetail.archive.open"));
    } finally {
      await face.close();
    }
  });
});

describe("a confirmed archive whose re-read fails", () => {
  test("the confirmation names the selection consequence in both locales", () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const hint = t(locale, "botDetail.archive.dangerHint");
      expect(hint).toMatch(locale === "en" ? /selected/i : /选中/);
      // The confirmation must also name what archiving costs other workspaces:
      // the bot becomes unselectable for new chains.
      expect(hint).toMatch(locale === "en" ? /can no longer add it to a bot chain/i : /无法再把它加入机器人链/);
      // ...and that a workspace already mounting it keeps seeing the badge.
      expect(hint).toMatch(locale === "en" ? /workspaces using it see/i : /使用它的工作区会看到/);
      // The other consequences stay named: the archived badge and restore.
      expect(hint).toMatch(locale === "en" ? /archived/i : /已归档/);
      expect(hint).toMatch(locale === "en" ? /restore/i : /恢复/);
    }
  });

  test("the config save buttons render the generic save label", async () => {
    const face = await mountBot(
      botPayload({ app: { ...(botPayload().app as Record<string, unknown>), scope: "shared", multiplier: 2 } }),
    );
    try {
      // Scalar rows keep Save inside their inline editors until opened; the
      // labels they do render on Save are the generic key in both dictionaries.
      const scalarRows = [...face.container.querySelectorAll('[data-setting="bot-profile-name"], [data-setting="bot-profile-description"], [data-setting="bot-pricing-multiplier"], [data-setting="bot-pricing-cap"]')];
      expect(scalarRows).toHaveLength(4);
      for (const row of scalarRows) {
        expect(row.querySelectorAll("input, textarea")).toHaveLength(0);
        const labels = [...row.querySelectorAll("button")].map((button) => button.textContent);
        expect(labels.filter((label) => label === t("en", "common.save"))).toHaveLength(0);
      }
      const editor = await openRowEditor(face.container, t("en", "botDetail.identity.name"));
      const saveLabels = [...editor.querySelectorAll("button")].map((button) => button.textContent);
      expect(saveLabels).toContain(t("en", "common.save"));
      expect(t("zh_CN", "common.save").length).toBeGreaterThan(0);
    } finally {
      await face.close();
    }
  });
  test("locks the face to the archived state instead of leaving the old config editable", async () => {
    const { win, cleanup } = installDom("https://worker.local/dashboard/acme/bots/bot-1");
    const realFetch = globalThis.fetch;
    let archivedWritten = false;
    let archivePatches = 0;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/review-bots/bot-1/bot")) {
        // The archive landed; the follow-up read of it does not.
        return archivedWritten
          ? new Response("unavailable", { status: 503 })
          : Response.json(botPayload());
      }
      if (url.endsWith("/api/review-bots/bot-1/archive") && init?.method === "PATCH") {
        archivedWritten = true;
        archivePatches += 1;
        return Response.json({ ok: true });
      }
      if (url.endsWith("/api/review-bots/bot-1/models")) return Response.json({ groups: [] });
      if (url.includes("/api/provider-catalog")) {
        return Response.json({ provider_catalog: [], model_limits_snapshot: "fixture-snapshot" });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const click = async (node: Element | null | undefined) => {
      await act(async () => {
        node?.dispatchEvent(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event,
        );
      });
      await act(async () => {});
    };
    const buttonWith = (label: string, scope: ParentNode) =>
      [...scope.querySelectorAll("button")].find((button) => button.textContent === label);
    try {
      await act(async () => root.render(createElement(BotDetailPage, { boot: BOOT, botId: "bot-1" })));
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      await openConfigTab(win, container as unknown as Element);

      await click(buttonWith(t("en", "botDetail.archive.open"), container as unknown as ParentNode));

      // THE DIALOG, tested as a dialog: it is open and it states the three
      // consequences — selection stops, other workspaces can no longer chain
      // it, and it can be restored.
      const dialog = win.document.body.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      const hint = t("en", "botDetail.archive.dangerHint");
      expect(dialog?.textContent).toContain(hint);
      expect(dialog?.textContent).toMatch(/stops being selected by any review/);
      expect(dialog?.textContent).toMatch(/can no longer add it to a bot chain/);
      // A workspace already mounting the bot keeps seeing the 已归档 badge.
      expect(dialog?.textContent).toMatch(/workspaces using it see .Archived/);
      expect(dialog?.textContent).toMatch(/restore it at any time/);
      // Merely OPENING the confirmation issues no write.
      expect(archivePatches).toBe(0);

      // CANCELLING it issues none either, and the page is unchanged.
      await click(buttonWith(t("en", "common.cancel"), win.document.body as unknown as ParentNode));
      expect(archivePatches).toBe(0);
      expect(container.textContent).toContain(t("en", "botDetail.archive.open"));

      // Re-open and CONFIRM: exactly one write, after the confirmation only.
      await click(buttonWith(t("en", "botDetail.archive.open"), container as unknown as ParentNode));
      expect(archivePatches).toBe(0);
      await click(buttonWith(t("en", "botDetail.archive.confirm"), win.document.body as unknown as ParentNode));
      expect(archivePatches).toBe(1);

      // The confirmed state wins over the payload the page could not re-read:
      // the config is locked, the archive action is gone, and the failure is
      // stated with a reload path.
      expect(archivedWritten).toBe(true);
      const fieldset = container.querySelector("fieldset[disabled]");
      expect(fieldset).not.toBeNull();
      expect(fieldset?.querySelector('[data-setting="bot-profile-name"]')).not.toBeNull();
      expect(fieldset?.querySelectorAll('[data-slot="settings-row-editor"]')).toHaveLength(0);
      expect(container.textContent).not.toContain(t("en", "botDetail.archive.open"));
      expect(container.textContent).toContain(t("en", "botDetail.archive.staleAfterArchive"));
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});

describe("a confirmed restore whose re-read fails", () => {
  test("keeps the face locked until a later re-read succeeds", async () => {
    const { win, cleanup } = installDom("https://worker.local/dashboard/acme/bots/bot-1");
    const realFetch = globalThis.fetch;
    // The stub tracks the last confirmed write: reads serve the state that
    // write established, except the restore re-read the test fails on purpose.
    let lastArchived: boolean | null = null;
    let readFails = true;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/review-bots/bot-1/archive") && init?.method === "PATCH") {
        lastArchived = JSON.parse(String(init.body)).archived === true;
        return Response.json({ ok: true });
      }
      if (url.includes("/api/review-bots/bot-1/bot")) {
        // The restore landed; the follow-up read of it does not — until it does.
        if (lastArchived === false && readFails) return new Response("unavailable", { status: 503 });
        return Response.json(botPayload({ archived: lastArchived !== false }));
      }
      if (url.endsWith("/api/review-bots/bot-1/models")) return Response.json({ groups: [] });
      if (url.includes("/api/provider-catalog")) {
        return Response.json({ provider_catalog: [], model_limits_snapshot: "fixture-snapshot" });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const click = async (node: Element | null | undefined) => {
      await act(async () => {
        node?.dispatchEvent(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event,
        );
      });
      await act(async () => {});
    };
    const buttonWith = (label: string, scope: ParentNode) =>
      [...scope.querySelectorAll("button")].find((button) => button.textContent === label);
    try {
      await act(async () => root.render(createElement(BotDetailPage, { boot: BOOT, botId: "bot-1" })));
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      await openConfigTab(win, container as unknown as Element);

      // The restore write succeeds but its re-read fails: the confirmed write
      // wins over the stale payload, so the config stays LOCKED even though the
      // stored bot is no longer archived.
      await click(buttonWith(t("en", "botDetail.archive.restore"), container as unknown as ParentNode));
      await act(async () => {});

      expect(lastArchived === false).toBe(true);
      const fieldset = container.querySelector("fieldset[disabled]");
      expect(fieldset).not.toBeNull();
      expect(fieldset?.querySelector('[data-setting="bot-profile-name"]')).not.toBeNull();
      expect(fieldset?.querySelectorAll('[data-slot="settings-row-editor"]')).toHaveLength(0);
      expect(container.textContent).toContain(t("en", "botDetail.archive.lockedNotice"));
      // The failure is stated with a refresh path, the same as the archive mirror.
      expect(container.textContent).toContain(t("en", "botDetail.archive.staleAfterArchive"));

      // The only remaining writer on the locked face is the archive section:
      // archiving again re-reads successfully, and its restore completes the
      // round trip. Once a re-read succeeds the lock must clear.
      await click(buttonWith(t("en", "botDetail.archive.open"), container as unknown as ParentNode));
      await click(buttonWith(t("en", "botDetail.archive.confirm"), win.document.body as unknown as ParentNode));
      expect(lastArchived === true).toBe(true);
      readFails = false;
      await click(buttonWith(t("en", "botDetail.archive.restore"), container as unknown as ParentNode));
      await act(async () => {});

      expect(container.querySelector("fieldset[disabled]")).toBeNull();
      expect(container.textContent).not.toContain(t("en", "botDetail.archive.lockedNotice"));
      expect(container.textContent).not.toContain(t("en", "botDetail.archive.staleAfterArchive"));
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});

/**
 * QC F3-2: the ceiling semantics follow OWNERSHIP, not management rights. A
 * plain member of the bot's own workspace still reads own-bot unlimited, even
 * when a stored ceiling exists for that workspace; `can_manage` only decides
 * which controls render.
 */
describe("ceiling semantics follow ownership, not manage permission", () => {
  test("an owning-workspace member reads own-bot unlimited against a stored ceiling", async () => {
    const memberPayload = botPayload({
      can_manage: false,
      owned: true,
      official_workspace: undefined,
      overview: {
        provider_workspace: "Acme",
        month_used_rp: 1240,
        plan_monthly_rp: 100000,
        // A ceiling the relay would enforce on a CONSUMER; the owner is not.
        effective_ceiling: 3000,
        default_chain: "anthropic/claude",
        mounted_apps: [],
      },
    });
    const face = await mountBot(memberPayload);
    try {
      const text = face.text();
      // The band reports the spend; the owner's ceiling stays out of it.
      const band = face.container.querySelector('[data-slot="metric-band"]')?.textContent ?? "";
      expect(band).toContain("1.24 Credits");
      expect(band).not.toContain(t("en", "credits.unboundedOwn"));
      // Neither the finite ceiling nor the unknown marker may appear.
      expect(text).not.toContain("1.24 Credits / 3.00 Credits");
      expect(text).not.toContain(t("en", "bots.monthUnknown"));
      // Still the read-only face: the ceiling fact does not hand out controls.
      expect(face.container.querySelector('[role="tablist"]')).toBeNull();
      expect(text).not.toContain(t("en", "botDetail.consumer.readOnlyNotice"));
    } finally {
      await face.close();
    }
  });

  test("the same stored ceiling reads finite for a real consumer", async () => {
    const face = await mountBot(CONSUMER);
    try {
      const band = face.container.querySelector('[data-slot="metric-band"]')?.textContent ?? "";
      expect(band).toContain("0.09 Credits");
      expect(band).not.toContain("0.09 Credits / 3.00 Credits");
      expect(face.text()).toContain("3.00 Credits");
    } finally {
      await face.close();
    }
  });
});
