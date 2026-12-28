/**
 * The Apps continuation panel: `?install=<numeric GitHub App id>` opens the
 * three-step installation flow (GitHub → workspace claim → Bots) over the C4
 * setup read, and only an explicit confirm through the C5 chain write completes
 * it.
 *
 * Every fact asserted here comes from a served payload that passed the real
 * `parseAppInstallationSetup` / `parseAppChainSave`: the panel never infers
 * "installed" from a list row's `installed` flag or from a Bot existing, and a
 * URL intent is never a completed claim.
 */
import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { Element as DomElement, Window } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { AppsPage } from "../../src/spa/pages/AppsPage";
import { InstalledAppFace, InstalledChainSection } from "../../src/spa/pages/AppDetailPage";
import {
  AppInstallationFlow,
  ContinueInstallationCta,
  InstallationFlowView,
  mergeHiddenSelectedIds,
} from "../../src/spa/pages/AppInstallationFlow";
import { parseInstallIntent, withoutInstallIntent } from "../../src/spa/pages/app-install-intent";
import {
  parseAppChainSave,
  parseAppInstallationSetup,
  type AppInstallation,
  type AppInstallationSetupPayload,
  type AppsPayload,
  type AvailableAppCard,
  type InstallationBotChoice,
  type ReviewEstimates,
  type SettingsManagePayload,
  type SharedBotEligibility,
} from "../../src/spa/pages/data";
import { withLocation } from "./browser-stub";
import { installDom, withMarkup } from "./dom";

const GITHUB_ID = 4242;
const APP_ROW_ID = "app-row-1";
const WORKSPACE_ID = "ws_0123456789abcdefghijkl";
const WORKSPACE_REF = "acme";

const BOOT: SpaBoot = {
  locale: "en",
  login: "octocat",
  name: "The Octocat",
  workspaceRef: WORKSPACE_REF,
  canCreateApp: true,
  memberships: [
    { id: WORKSPACE_ID, slug: WORKSPACE_REF, name: "Acme", role: "owner", plan: "Pro", planId: "pro" },
  ],
};

const MEMBER_BOOT: SpaBoot = {
  ...BOOT,
  canCreateApp: false,
  memberships: [
    { id: WORKSPACE_ID, slug: WORKSPACE_REF, name: "Acme", role: "member", plan: "Pro", planId: "pro" },
  ],
};

// ---------------------------------------------------------------- fixtures

const card = (overrides: Partial<AvailableAppCard> = {}): AvailableAppCard => ({
  id: APP_ROW_ID,
  github_app_id: GITHUB_ID,
  name: "Demo App",
  slug: "demo-app",
  avatar_url: null,
  description: null,
  owner_workspace_name: null,
  owned: true,
  is_platform: false,
  installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 },
  ...overrides,
});

const readyChoice = (id: string, overrides: Partial<InstallationBotChoice> = {}): InstallationBotChoice => ({
  id,
  name: id,
  description: null,
  owned: true,
  can_manage: true,
  readiness: { ready: true, reason: null },
  ...overrides,
});

const unreadyChoice = (id: string, reason: InstallationBotChoice["readiness"]["reason"]): InstallationBotChoice =>
  readyChoice(id, { readiness: { ready: false, reason } });

/** A served setup payload, parsed through the frozen C4 parser. */
function servedSetup(raw: unknown): AppInstallationSetupPayload {
  // Every fixture states both recovery flags; the shared defaults keep the
  // claim-era fixtures readable.
  const withCredentials =
    typeof raw === "object" && raw !== null
      ? {
          connect_available: false,
          legacy_bind_available: false,
          shared_bot_allowed: true,
          ...(raw as Record<string, unknown>),
        }
      : raw;
  const parsed = parseAppInstallationSetup(withCredentials);
  if (parsed === null) throw new Error("fixture does not satisfy parseAppInstallationSetup");
  return parsed;
}

const NOT_INSTALLED = servedSetup({
  app: card(),
  can_manage: true,
  selected_bot_ids: [],
  bots: [readyChoice("ready-bot")],
  });



/** Connected, chain copied but never confirmed: the whole draft is ready. */
const CONNECTED_READY = servedSetup({
  app: card({
    installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 1 },
  }),
  can_manage: true,
  selected_bot_ids: ["ready-bot"],
  bots: [readyChoice("ready-bot"), readyChoice("spare-bot")],
  });

/** Connected, one selected Bot cannot review yet: confirm must stay off. */
const CONNECTED_UNREADY = servedSetup({
  app: card({
    installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 1 },
  }),
  can_manage: true,
  selected_bot_ids: ["ready-bot", "draft-bot"],
  bots: [
    readyChoice("ready-bot"),
    unreadyChoice("draft-bot", "model_chain_missing"),
    readyChoice("spare-bot"),
  ],
  });

/** Connected with nothing configured: the inline-create face, no Bots detour. */
const CONNECTED_ZERO_READY = servedSetup({
  app: card({
    installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
  }),
  can_manage: true,
  selected_bot_ids: [],
  bots: [unreadyChoice("draft-bot", "provider_configuration_missing")],
  });

/** Downgraded workspace: selected shared Bot is retained, not addable. */
const CONNECTED_RETAINED = servedSetup({
  app: card({
    installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 2 },
  }),
  can_manage: true,
  selected_bot_ids: ["ready-bot", "shared-bot"],
  bots: [readyChoice("ready-bot"), readyChoice("spare-bot")],
  retained_bots: [readyChoice("shared-bot", { name: "Shared Reviewer", owned: false, can_manage: false })],
  });

const INSTALLED: AppInstallation = {
  state: "installed",
  next_step: null,
  confirmed: true,
  ready_bot_count: 1,
};

const INSTALLED_SETUP = servedSetup({
  app: card({ installation: INSTALLED }),
  can_manage: true,
  selected_bot_ids: ["ready-bot"],
  bots: [readyChoice("ready-bot")],
  });

/** The Apps list itself: one served card, no created rows. */
const listPayload = (installation: AppInstallation = NOT_INSTALLED.app.installation): AppsPayload => ({
  viewer: { login: "octocat", role: "admin" },
  apps: [],
  available_apps: [card({ installation })],
  shared_bots: [],
  default_app: { bot_id: null, github_app_id: null, platform_app: null },
  month_plan_rp: null,
});

/** A confirmed chain write, parsed through the frozen C5 parser. */
function chainAnswer(botIds: string[], installation: AppInstallation = INSTALLED) {
  const raw = {
    saved: true,
    refresh_needed: false,
    chain: botIds.map((botId, index) => ({
      position: index + 1,
      bot_id: botId,
      name: botId,
      description: null,
      provider_workspace: "Acme",
      owned: true,
      available: true,
      scope: "owned" as const,
      multiplier: 1,
      month_used_rp: 0,
      effective_monthly_rp: null,
      archived: false,
      default_chain: null,
      runtime: "omp",
    })),
    installation,
  };
  return parseAppChainSave(raw) ?? raw;
}

// ------------------------------------------------------------------ stubs

type Route =
  | Response
  | Promise<Response>
  | ((url: string) => Response | Promise<Response>);

type Routes = {
  list?: Route;
  setup?: Route;
  /** GET /api/review-bots/:id/bot — the embedded editor's own read. */
  bot?: Route;
  /** GET /api/review-bots/:id/models. */
  models?: Route;
  /** GET /api/provider-catalog?v= — the providers section's catalog read. */
  catalog?: Route;
  patch?: (url: string, body: unknown) => Response | Promise<Response>;
  post?: (url: string, body: string) => Response | Promise<Response>;
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const call = async (route: Route | undefined, url: string): Promise<Response> =>
  route === undefined ? json({}, 404) : typeof route === "function" ? await route(url) : await route;

type Sent = { url: string; method: string; body: unknown };

function stubFetch(routes: Routes) {
  const realFetch = globalThis.fetch;
  const sent: Sent[] = [];
  const bodyOf = (init?: RequestInit): unknown => {
    const raw = init?.body;
    if (raw === undefined || raw === null) return null;
    if (typeof raw === "string") {
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    // The pinned form posts carry urlencoded parameters, not a JSON body.
    if (raw instanceof URLSearchParams) return raw.toString();
    return null;
  };
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = bodyOf(init);
    sent.push({ url, method, body });
    if (method === "PATCH") return routes.patch === undefined ? json({}, 404) : await routes.patch(url, body);
    if (method === "POST") {
      return routes.post === undefined ? json({}, 404) : await routes.post(url, String(body));
    }
    if (url.includes("/installation-setup")) return await call(routes.setup, url);
    if (/\/api\/review-bots\/[^/]+\/bot$/.test(url)) return await call(routes.bot, url);
    if (/\/api\/review-bots\/[^/]+\/models$/.test(url)) return await call(routes.models, url);
    if (url.includes("/api/provider-catalog")) return await call(routes.catalog, url);
    return await call(routes.list, url);
  }) as unknown as typeof fetch;
  return {
    sent,
    restore: () => {
      globalThis.fetch = realFetch;
    },
  };
}

// ------------------------------------------------------------- mount helper

async function mountFlow(path: string, routes: Routes, boot: SpaBoot = BOOT) {
  const { win, cleanup } = installDom(`http://localhost${path}`);
  const stub = stubFetch(routes);
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const settle = async (): Promise<void> => {
    for (let flush = 0; flush < 8; flush += 1) await act(async () => {});
  };
  const render = async (): Promise<void> => {
    await act(async () => root.render(createElement(AppsPage, { boot })));
    await settle();
  };
  await render();
  return {
    win,
    container,
    stub,
    render,
    settle,
    /** Re-address the page the way the router does: history, then `popstate`. */
    navigate: async (path: string): Promise<void> => {
      win.history.pushState(null, "", path);
      await act(async () => {
        win.dispatchEvent(new win.Event("popstate"));
      });
      await settle();
    },
    text: (): string => win.document.body.textContent ?? "",
    node: (selector: string) => win.document.querySelector(selector),
    nodes: (selector: string) => [...win.document.querySelectorAll(selector)],
    button: (label: string) =>
      [...win.document.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === label || node.getAttribute("aria-label") === label,
      ),
    click: async (target: unknown) => {
      await act(async () => {
        // happy-dom's own event constructors, so the handler sees a real event.
        (
          target as { dispatchEvent?: (event: unknown) => unknown } | undefined
        )?.dispatchEvent?.(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      await settle();
    },
    /** Leave the page but keep the DOM and the stub alive for a late answer. */
    unmount: async (): Promise<void> => {
      await act(async () => root.unmount());
    },
    async cleanup() {
      stub.restore();
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

const selectedDraft = (page: Awaited<ReturnType<typeof mountFlow>>): string[] =>
  page.nodes('[data-slot="install-draft-row"]').map((row) => row.getAttribute("data-bot-id") ?? "");

const confirmButton = (page: Awaited<ReturnType<typeof mountFlow>>) =>
  page.button(t("en", "apps.installFlow.confirm"));

type ChainEditorDriver = {
  win: Window;
  node: (selector: string) => DomElement | null;
  nodes: (selector: string) => DomElement[];
  button: (label: string) => DomElement | undefined;
  click: (target: unknown) => Promise<void>;
};

async function chooseChainModel(page: ChainEditorDriver): Promise<void> {
  expect(page.node(`[role="combobox"][aria-label="${t("en", "settings.runtimeHarness")}"]`) !== null).toBe(false);
  if (page.node('[data-slot="settings-row-editor"]') === null) {
    await page.click(page.node('[data-setting="model-chain-default"] [data-slot="settings-row-edit"]'));
  }
  const trigger = page.node(
    `[role="combobox"][aria-label="${t("en", "settings.modelChainField")}"]`,
  );
  expect(trigger !== null).toBe(true);
  if (trigger === null) throw new Error("model chain combobox missing");
  await act(async () => {
    trigger.dispatchEvent(
      new page.win.PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
    );
    trigger.dispatchEvent(new page.win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  const option = page.nodes('[role="option"]').find((node) => node.textContent === "gpt-4o");
  if (option === undefined) throw new Error("gpt-4o option missing");
  await act(async () => {
    option?.dispatchEvent(
      new page.win.PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
    );
    option?.dispatchEvent(new page.win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  await page.click(page.button(t("en", "settings.addToChain")));
}

function chainSaveButton(page: ChainEditorDriver) {
  const editor = page.node('[data-slot="settings-row-editor"]');
  return [...(editor?.querySelectorAll("button") ?? [])].find(
    (node) => node.textContent?.trim() === t("en", "common.save"),
  );
}

const stepStatus = (page: Awaited<ReturnType<typeof mountFlow>>, step: string): string | null =>
  page.node(`[data-slot="install-step"][data-step="${step}"]`)?.getAttribute("data-status") ?? null;

// ------------------------------------------------------------ the address

describe("the install intent in the address", () => {
  test("the numeric GitHub App id opens the panel and reads that App's setup", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(NOT_INSTALLED),
    });
    try {
      expect(page.stub.sent.some((request) => request.url === `/dashboard/${WORKSPACE_REF}/api/apps/${GITHUB_ID}/installation-setup`)).toBe(true);
      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
      expect(page.node('[data-slot="installation-flow"]')?.getAttribute("data-app-id")).toBe(APP_ROW_ID);
    } finally {
      await page.cleanup();
    }
  });

  test("a non-numeric or non-positive install value opens no panel and reads nothing", async () => {
    for (const raw of ["abc", "0", "-3", "4.2", ""]) {
      const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${raw}`, {
        list: () => json(listPayload()),
        setup: () => json(NOT_INSTALLED),
      });
      try {
        expect(page.node('[data-slot="installation-flow"]'), `install=${raw}`).toBeNull();
        expect(page.stub.sent.some((request) => request.url.includes("/installation-setup"))).toBe(false);
      } finally {
        await page.cleanup();
      }
    }
  });

  test("the available cards keep rendering while the panel is open", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(NOT_INSTALLED),
    });
    try {
      expect(page.nodes('[data-slot="available-app-card"]')).toHaveLength(1);
      expect(page.text()).toContain("Demo App");
    } finally {
      await page.cleanup();
    }
  });

  test("cancel leaves no implicit confirmation, even with a ready draft", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}&view=all#available`, {
      list: () => json(listPayload(CONNECTED_READY.app.installation)),
      setup: () => json(CONNECTED_READY),
    });
    try {
      expect(selectedDraft(page)).toEqual(["ready-bot"]);
      await page.click(page.button(t("en", "common.cancel")));
      expect(page.node('[data-slot="installation-flow"]')).toBeNull();
      expect(page.win.location.search).toBe("?view=all");
      expect(page.win.location.hash).toBe("#available");
      expect(page.stub.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
    } finally {
      await page.cleanup();
    }
  });

  test("the intent helpers read and drop exactly the install parameter", () => {
    expect(parseInstallIntent("?install=4242")).toBe(4242);
    expect(parseInstallIntent("?foo=1&install=7")).toBe(7);
    expect(parseInstallIntent("?install=abc")).toBeNull();
    expect(parseInstallIntent("?install=0")).toBeNull();
    expect(parseInstallIntent("?install=1e3")).toBeNull();
    expect(parseInstallIntent("")).toBeNull();
    expect(withoutInstallIntent("/dashboard/acme/apps", "?install=9&foo=1", "#x")).toBe(
      "/dashboard/acme/apps?foo=1#x",
    );
    expect(withoutInstallIntent("/dashboard/acme/apps", "?install=9", "")).toBe("/dashboard/acme/apps");
    expect(withoutInstallIntent("/dashboard/acme/apps", "?foo=1", "")).toBeNull();
  });
});

// ------------------------------------------------------------ static faces

describe("the three steps", () => {
  const view = (payload: AppInstallationSetupPayload, draft: string[] = payload.selected_bot_ids): string =>
    withLocation(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, () =>
      renderToStaticMarkup(
        createElement(InstallationFlowView, {
          locale: "en",
          payload,
          draft,
          busy: false,
          notice: null,
          onAdd: () => {},
          onRemove: () => {},
          onMove: () => {},
          onConfigure: () => {},
          onConfirm: () => {},
          onRetryRead: () => {},
          onClose: () => {},
        }),
      ),
    );


  test("no connection offers GitHub's install page for the App slug", async () => {
    const html = view(NOT_INSTALLED);
    expect(html).toContain("https://github.com/apps/demo-app/installations/new");
    expect(html).toContain(t("en", "apps.installReturnHint"));
  });

  test("install-github opens GitHub in the same tab (no target=_blank)", async () => {
    const html = view(NOT_INSTALLED);
    expect(html).not.toContain('target="_blank"');
    await withMarkup(html, (container) => {
      const link = container.querySelector('a[data-slot="install-github"]');
      expect(link).not.toBeNull();
      expect(link?.getAttribute("href")).toBe("https://github.com/apps/demo-app/installations/new");
      expect(link?.getAttribute("target")).toBeNull();
      expect(link?.querySelector("svg")).toBeNull();
    });
  });

  test("an App with no slug states the metadata recovery instead of a malformed link", async () => {
    const html = view(servedSetup({
      app: card({ slug: null }),
      can_manage: true,
      selected_bot_ids: [],
      bots: [readyChoice("ready-bot")],
      }));
    expect(html).not.toContain("https://github.com/apps/");
    expect(html).toContain('data-slot="install-metadata-missing"');
    expect(html).toContain(t("en", "apps.cardMetadata"));
  });





});

describe("the Bots step Free shared-bot callout", () => {
  const renderView = (
    payload: AppInstallationSetupPayload,
    locale: "en" | "zh_CN" = "en",
  ): string =>
    withLocation(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, () =>
      renderToStaticMarkup(
        createElement(InstallationFlowView, {
          locale,
          payload,
          draft: payload.selected_bot_ids,
          busy: false,
          notice: null,
          onAdd: () => {},
          onRemove: () => {},
          onMove: () => {},
          onConfigure: () => {},
          onConfirm: () => {},
          onRetryRead: () => {},
          onClose: () => {},
        }),
      ),
    );

  const freePayload = (input: { canManage: boolean; owned: boolean; allowed?: boolean }) =>
    servedSetup({
      app: card({
        installation: {
          state: "pending",
          next_step: "bots",
          confirmed: false,
          ready_bot_count: input.owned ? 1 : 0,
        },
      }),
      can_manage: input.canManage,
      shared_bot_allowed: input.allowed ?? false,
      selected_bot_ids: input.owned ? ["ready-bot"] : [],
      bots: input.owned ? [readyChoice("ready-bot", { can_manage: input.canManage })] : [],
    });

  test("Free with zero owned bots shows the manager callout and keeps in-place Bot creation open", async () => {
    const html = renderView(freePayload({ canManage: true, owned: false }));
    await withMarkup(html, (container) => {
      const step = container.querySelector('[data-step="bots"]');
      expect(step).not.toBeNull();
      const callout = step?.querySelector('[data-slot="install-free-callout"]');
      expect(callout).not.toBeNull();
      expect(callout?.textContent).toContain(t("en", "bots.sharedFree.title"));
      expect(callout?.textContent).toContain(t("en", "bots.sharedFree.body"));
      const link = callout?.querySelector("a");
      expect(link?.getAttribute("href")).toBe("/dashboard/acme/settings?tab=plan-usage");
      expect(link?.textContent).toBe(t("en", "bots.sharedFree.upgradeAction"));
      expect(callout?.textContent).not.toContain(t("en", "bots.sharedFree.memberHint"));
      expect(step?.querySelector('[data-slot="install-create-bot"]')).not.toBeNull();
    });
  });

  test("Free with owned bots still shows the callout without blocking selection or confirm", async () => {
    const html = renderView(freePayload({ canManage: true, owned: true }));
    await withMarkup(html, (container) => {
      const step = container.querySelector('[data-step="bots"]');
      const callout = step?.querySelector('[data-slot="install-free-callout"]');
      expect(callout).not.toBeNull();
      expect(step?.querySelectorAll('[data-slot="install-draft-row"]')).toHaveLength(1);
      expect(step?.querySelector('[data-slot="install-create-bot"]')).toBeNull();
      const confirm = [...(container.querySelectorAll("button") as unknown as HTMLButtonElement[])].find(
        (button) => button.textContent === t("en", "apps.installFlow.confirm"),
      );
      expect(confirm).toBeDefined();
      expect(confirm?.hasAttribute("disabled")).toBe(false);
    });
  });

  test("Free members get read-only callout text with no upgrade link, with or without owned bots", async () => {
    for (const owned of [false, true]) {
      const html = renderView(freePayload({ canManage: false, owned }));
      await withMarkup(html, (container) => {
        const step = container.querySelector('[data-step="bots"]');
        const callout = step?.querySelector('[data-slot="install-free-callout"]');
        expect(callout).not.toBeNull();
        expect(callout?.querySelector("a, button")).toBeNull();
        expect(callout?.textContent).toContain(t("en", "bots.sharedFree.body"));
        expect(callout?.textContent).toContain(t("en", "bots.sharedFree.memberHint"));
      });
    }
  });

  test("Pro install flow renders no Free callout for manager or member", async () => {
    for (const canManage of [true, false]) {
      for (const owned of [false, true]) {
        const html = renderView(freePayload({ canManage, owned, allowed: true }));
        await withMarkup(html, (container) => {
          expect(container.querySelector('[data-step="bots"]')).not.toBeNull();
          expect(container.querySelector('[data-slot="install-free-callout"]')).toBeNull();
        });
      }
    }
  });

  test("the Free callout renders its zh_CN copy", async () => {
    const managerHtml = renderView(freePayload({ canManage: true, owned: false }), "zh_CN");
    await withMarkup(managerHtml, (container) => {
      const callout = container.querySelector('[data-step="bots"] [data-slot="install-free-callout"]');
      expect(callout?.textContent).toContain(t("zh_CN", "bots.sharedFree.title"));
      expect(callout?.textContent).toContain(t("zh_CN", "bots.sharedFree.body"));
      expect(callout?.textContent).toContain(t("zh_CN", "bots.sharedFree.upgradeAction"));
      expect(callout?.textContent).not.toContain(t("en", "bots.sharedFree.title"));
    });
    const memberHtml = renderView(freePayload({ canManage: false, owned: true }), "zh_CN");
    expect(memberHtml).toContain(t("zh_CN", "bots.sharedFree.memberHint"));
    expect(memberHtml).not.toContain(t("en", "bots.sharedFree.body"));
  });
});

// -------------------------------------------------------------- the draft

describe("the Bots step", () => {
  test("the served chain preselects as a draft and nothing is submitted", async () => {
    let patchCalls = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(CONNECTED_READY.app.installation)),
      setup: () => json(CONNECTED_READY),
      patch: () => {
        patchCalls += 1;
        return json(chainAnswer(["ready-bot"]));
      },
    });
    try {
      expect(selectedDraft(page)).toEqual(["ready-bot"]);
      expect(patchCalls).toBe(0);
      expect(stepStatus(page, "bots")).toBe("current");
    } finally {
      await page.cleanup();
    }
  });

  test("confirm is offered only for a nonempty, ready draft", async () => {
    const ready = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_READY),
    });
    try {
      expect(confirmButton(ready)?.hasAttribute("disabled")).toBe(false);
    } finally {
      await ready.cleanup();
    }

    const unready = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_UNREADY),
    });
    try {
      // The unready row names its own reason; the gate stays closed.
      expect(unready.text()).toContain(t("en", "apps.installFlow.readiness.modelChainMissing"));
      expect(confirmButton(unready)?.hasAttribute("disabled")).toBe(true);

      await unready.click(unready.button(t("en", "apps.chain.removeBot", { bot: "draft-bot" })));
      expect(selectedDraft(unready)).toEqual(["ready-bot"]);
      expect(confirmButton(unready)?.hasAttribute("disabled")).toBe(false);

      await unready.click(unready.button(t("en", "apps.chain.removeBot", { bot: "ready-bot" })));
      expect(selectedDraft(unready)).toEqual([]);
      expect(confirmButton(unready)?.hasAttribute("disabled")).toBe(true);
      expect(unready.text()).toContain(t("en", "apps.installFlow.draftEmpty"));
    } finally {
      await unready.cleanup();
    }
  });

  test("a shared Bot with unfinished owner configuration names its own reason, while a revoked share stays unavailable", async () => {
    const sharedFields = { owned: false, can_manage: false };
    const setup = servedSetup({
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 1 },
      }),
      can_manage: true,
      selected_bot_ids: ["ready-bot", "shared-new", "shared-gone"],
      bots: [
        readyChoice("ready-bot"),
        { ...unreadyChoice("shared-new", "shared_unconfigured"), ...sharedFields },
        { ...unreadyChoice("shared-gone", "unavailable"), ...sharedFields },
      ],
    });
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(setup),
    });
    try {
      expect(page.text()).toContain(t("en", "apps.installFlow.readiness.sharedUnconfigured"));
      expect(page.text()).toContain(t("en", "apps.installFlow.readiness.unavailable"));
      expect(page.text()).not.toContain(t("en", "apps.installFlow.configureNamed", { bot: "shared-new" }));
      expect(t("zh_CN", "apps.installFlow.readiness.sharedUnconfigured")).not.toBe(
        t("zh_CN", "apps.installFlow.readiness.unavailable"),
      );
    } finally {
      await page.cleanup();
    }
  });

  test("a ready Bot can be added and the draft reordered", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_READY),
    });
    try {
      await page.click(page.button(t("en", "apps.chain.addNamed", { bot: "spare-bot" })));
      expect(selectedDraft(page)).toEqual(["ready-bot", "spare-bot"]);

      await page.click(page.button(t("en", "apps.chain.moveUp", { bot: "spare-bot" })));
      expect(selectedDraft(page)).toEqual(["spare-bot", "ready-bot"]);
    } finally {
      await page.cleanup();
    }
  });

  test("the panel's own re-read keeps the draft the reader arranged", async () => {
    let setupReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      // The served chain stays the shorter one: only the reader added spare-bot.
      setup: () => {
        setupReads += 1;
        return json(CONNECTED_READY);
      },
    });
    try {
      await page.click(page.button(t("en", "apps.chain.addNamed", { bot: "spare-bot" })));
      expect(selectedDraft(page)).toEqual(["ready-bot", "spare-bot"]);

      // A step that only looks stuck gets a re-read, not a new draft.
      await page.click(page.button(t("en", "apps.installFlow.refreshRead")));
      expect(setupReads).toBe(2);
      expect(selectedDraft(page)).toEqual(["ready-bot", "spare-bot"]);
    } finally {
      await page.cleanup();
    }
  });

  test("a failed panel refresh says so with a retry and keeps the arranged draft", async () => {
    let setupReads = 0;
    let setupFails = false;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => {
        setupReads += 1;
        return setupFails ? json({ message: "unavailable" }, 503) : json(CONNECTED_READY);
      },
    });
    try {
      await page.click(page.button(t("en", "apps.chain.addNamed", { bot: "spare-bot" })));
      expect(selectedDraft(page)).toEqual(["ready-bot", "spare-bot"]);

      setupFails = true;
      await page.click(page.button(t("en", "apps.installFlow.refreshRead")));
      expect(setupReads).toBe(2);
      expect(page.text()).toContain(t("en", "apps.installation.readFailed"));
      expect(page.node('[role="alert"]')).not.toBeNull();
      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
      expect(selectedDraft(page)).toEqual(["ready-bot", "spare-bot"]);

      // The failure notice's own retry re-reads again and clears once it succeeds.
      setupFails = false;
      await page.click(page.button(t("en", "common.retry")));
      expect(setupReads).toBe(3);
      expect(page.text()).not.toContain(t("en", "apps.installation.readFailed"));
      expect(selectedDraft(page)).toEqual(["ready-bot", "spare-bot"]);
    } finally {
      await page.cleanup();
    }
  });

  test("a failed stale-notice retry surfaces the read failure without resubmitting", async () => {
    let setupReads = 0;
    let patchCalls = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => {
        setupReads += 1;
        return setupReads === 1 ? json(CONNECTED_READY) : json({ message: "unavailable" }, 503);
      },
      patch: () => {
        patchCalls += 1;
        return json(
          parseAppChainSave({
            saved: true,
            refresh_needed: true,
            key: "apps.installation.savedRefreshNeeded",
            message: "Bot selection was saved.",
          }),
        );
      },
    });
    try {
      await page.click(page.button(t("en", "apps.chain.addNamed", { bot: "spare-bot" })));
      await page.click(confirmButton(page));
      expect(page.text()).toContain(t("en", "apps.installation.savedRefreshNeeded"));

      await page.click(page.button(t("en", "common.retry")));
      expect(setupReads).toBe(2);
      expect(patchCalls).toBe(1);
      expect(page.text()).toContain(t("en", "apps.installation.readFailed"));
      expect(page.node('[role="alert"]')).not.toBeNull();
      expect(selectedDraft(page)).toEqual(["ready-bot", "spare-bot"]);
    } finally {
      await page.cleanup();
    }
  });

  test("a failed background return re-read stays silent and keeps the draft", async () => {
    let setupReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => {
        setupReads += 1;
        return setupReads === 1 ? json(CONNECTED_READY) : json({ message: "unavailable" }, 503);
      },
    });
    try {
      await page.click(page.button(t("en", "apps.chain.addNamed", { bot: "spare-bot" })));
      await act(async () => {
        page.win.dispatchEvent(new page.win.Event("focus"));
      });
      await page.settle();

      expect(setupReads).toBe(2);
      expect(page.text()).not.toContain(t("en", "apps.installation.readFailed"));
      expect(page.node('[role="alert"]')).toBeNull();
      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
      expect(selectedDraft(page)).toEqual(["ready-bot", "spare-bot"]);
    } finally {
      await page.cleanup();
    }
  });

  test("a draft containing a retained shared Bot is confirmable and can be kept", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(CONNECTED_RETAINED.app.installation)),
      setup: () => json(CONNECTED_RETAINED),
      patch: () => json(chainAnswer(["ready-bot", "shared-bot"], {
        state: "installed", next_step: null, confirmed: true, ready_bot_count: 2,
      })),
    });
    try {
      expect(selectedDraft(page)).toEqual(["ready-bot", "shared-bot"]);
      const retainedRow = page.node('[data-slot="install-draft-row"][data-bot-id="shared-bot"]');
      expect(retainedRow?.textContent).toContain("Shared Reviewer");
      expect(retainedRow?.textContent).toContain(t("en", "apps.installFlow.ready"));
      expect(confirmButton(page)?.hasAttribute("disabled")).toBe(false);
      await page.click(confirmButton(page));
      const patches = page.stub.sent.filter((request) => request.method === "PATCH");
      expect(patches[0]?.body).toEqual({
        botIds: ["ready-bot", "shared-bot"],
        confirmInstallation: true,
      });
    } finally {
      await page.cleanup();
    }
  });

  test("a retained shared Bot can be removed and never becomes addable", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(CONNECTED_RETAINED.app.installation)),
      setup: () => json(CONNECTED_RETAINED),
      patch: () => json(chainAnswer(["ready-bot"])),
    });
    try {
      await page.click(page.button(t("en", "apps.chain.removeBot", { bot: "Shared Reviewer" })));
      expect(selectedDraft(page)).toEqual(["ready-bot"]);
      expect(page.button(t("en", "apps.chain.addNamed", { bot: "Shared Reviewer" }))).toBeUndefined();
      expect(page.button(t("en", "apps.chain.addNamed", { bot: "spare-bot" }))).toBeDefined();
      expect(confirmButton(page)?.hasAttribute("disabled")).toBe(false);
      await page.click(confirmButton(page));
      const patches = page.stub.sent.filter((request) => request.method === "PATCH");
      expect(patches[0]?.body).toEqual({ botIds: ["ready-bot"], confirmInstallation: true });
    } finally {
      await page.cleanup();
    }
  });

  test("an explicit confirm mounts the selected Bots in draft order", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_READY),
      patch: () => json(chainAnswer(["spare-bot", "ready-bot"])),
    });
    try {
      await page.click(page.button(t("en", "apps.chain.addNamed", { bot: "spare-bot" })));
      await page.click(page.button(t("en", "apps.chain.moveUp", { bot: "spare-bot" })));
      await page.click(confirmButton(page));
      const patches = page.stub.sent.filter((request) => request.method === "PATCH");
      expect(patches.map((request) => request.url)).toEqual([
        `/dashboard/${WORKSPACE_REF}/api/apps/${GITHUB_ID}/chain`,
      ]);
      expect(patches[0]?.body).toEqual({ botIds: ["spare-bot", "ready-bot"], confirmInstallation: true });
    } finally {
      await page.cleanup();
    }
  });

  test("no ready Bot renders the inline create placeholder instead of a Bots detour", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_ZERO_READY),
    });
    try {
      expect(page.node('[data-slot="install-create-bot"]')).not.toBeNull();
      expect(page.text()).toContain(t("en", "apps.installFlow.createBotTitle"));
      expect(page.text()).toContain(t("en", "apps.installFlow.readiness.providerMissing"));
      expect(page.win.document.querySelector(`a[href*="/bots"]`)).toBeNull();
      expect(confirmButton(page)?.hasAttribute("disabled")).toBe(true);
    } finally {
      await page.cleanup();
    }
  });
});

// ---------------------------------------------------- confirm and its faces

describe("confirm outcomes", () => {
  test("confirmed success closes the panel, strips only install and refreshes the page", async () => {
    let listReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}&view=all#available`, {
      list: () => {
        listReads += 1;
        return json(listPayload(listReads === 1 ? CONNECTED_READY.app.installation : INSTALLED));
      },
      setup: () => json(CONNECTED_READY),
      patch: () => json(chainAnswer(["ready-bot"])),
    });
    try {
      expect(listReads).toBe(1);
      await page.click(confirmButton(page));

      expect(page.node('[data-slot="installation-flow"]')).toBeNull();
      expect(page.win.location.search).toBe("?view=all");
      expect(page.win.location.hash).toBe("#available");
      expect(listReads).toBe(2);
      expect(page.text()).toContain(t("en", "apps.installFlow.installed"));
      expect(page.nodes('[data-slot="available-app-card"]')[0]?.getAttribute("data-state")).toBe("installed");
    } finally {
      await page.cleanup();
    }
  });

  test("the confirming re-read keeps the Apps face mounted instead of flashing a skeleton", async () => {
    let listReads = 0;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: async () => {
        listReads += 1;
        if (listReads === 1) return json(listPayload());
        await held;
        return json(listPayload(INSTALLED));
      },
      setup: () => json(CONNECTED_READY),
      patch: () => json(chainAnswer(["ready-bot"])),
    });
    try {
      const listFace = page.node('[data-slot="available-app-card"]');
      expect(listFace).not.toBeNull();

      await page.click(confirmButton(page));

      // The re-read is still in flight: the list face is the frame, not a skeleton.
      expect(listReads).toBe(2);
      expect(page.node('[data-slot="page-skeleton"]')).toBeNull();
      expect(page.node('[data-slot="available-app-card"]')).not.toBeNull();

      release();
      await page.settle();
      expect(page.text()).toContain(t("en", "apps.installFlow.installed"));
      expect(page.node('[data-slot="available-app-card"]')?.getAttribute("data-state")).toBe("installed");
    } finally {
      await page.cleanup();
    }
  });

  test("an unreadable background answer keeps the Apps face mounted and says the re-read failed", async () => {
    let listReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => {
        listReads += 1;
        return listReads === 1 ? json(listPayload()) : json({ viewer: { role: "admin" }, apps: "nope" });
      },
      setup: () => json(CONNECTED_READY),
      patch: () => json(chainAnswer(["ready-bot"])),
    });
    try {
      expect(page.node('[data-slot="available-app-card"]')).not.toBeNull();
      await page.click(confirmButton(page));

      // The parse failed, but the page it would replace stays: the list face is
      // still the frame and the failure is stated as a notice.
      expect(listReads).toBe(2);
      expect(page.node('[data-slot="page-skeleton"]')).toBeNull();
      expect(page.node('[data-slot="available-app-card"]')).not.toBeNull();
      expect(page.text()).toContain(t("en", "common.errorContract"));
    } finally {
      await page.cleanup();
    }
  });

  test("a saved-but-stale answer keeps the panel open and retries the read only", async () => {
    let setupReads = 0;
    let patchCalls = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => {
        setupReads += 1;
        return json(CONNECTED_READY);
      },
      patch: () => {
        patchCalls += 1;
        return json(
          parseAppChainSave({
            saved: true,
            refresh_needed: true,
            key: "apps.installation.savedRefreshNeeded",
            message: "Bot selection was saved.",
          }),
        );
      },
    });
    try {
      expect(setupReads).toBe(1);
      await page.click(confirmButton(page));

      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
      expect(page.text()).toContain(t("en", "apps.installation.savedRefreshNeeded"));
      expect(patchCalls).toBe(1);

      await page.click(page.button(t("en", "common.retry")));
      expect(setupReads).toBe(2);
      expect(patchCalls).toBe(1);
      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
    } finally {
      await page.cleanup();
    }
  });

  test("a saved-but-stale retry keeps the draft the reader arranged", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_READY),
      patch: () =>
        json(
          parseAppChainSave({
            saved: true,
            refresh_needed: true,
            key: "apps.installation.savedRefreshNeeded",
            message: "Bot selection was saved.",
          }),
        ),
    });
    try {
      await page.click(page.button(t("en", "apps.chain.addNamed", { bot: "spare-bot" })));
      await page.click(confirmButton(page));
      expect(page.text()).toContain(t("en", "apps.installation.savedRefreshNeeded"));

      // The stale notice's Retry re-reads the step it could not confirm; the
      // arrangement the write carried stands.
      await page.click(page.button(t("en", "common.retry")));
      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
      expect(selectedDraft(page)).toEqual(["ready-bot", "spare-bot"]);
    } finally {
      await page.cleanup();
    }
  });


  test("a refusal maps to its keyed copy and leaves the panel open", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_READY),
      patch: () => json({ key: "apps.installation.connectionRequired" }, 409),
    });
    try {
      await page.click(confirmButton(page));
      expect(page.text()).toContain(t("en", "apps.installation.connectionRequired"));
      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
      expect(page.win.location.search).toBe(`?install=${GITHUB_ID}`);
      expect(confirmButton(page)?.hasAttribute("disabled")).toBe(false);
    } finally {
      await page.cleanup();
    }
  });


  test("a setup read failure is a retry face, never an empty successful panel", async () => {
    let reads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => {
        reads += 1;
        return reads === 1 ? json({}, 503) : json(CONNECTED_READY);
      },
    });
    try {
      expect(page.node('[data-slot="installation-flow"]')).toBeNull();
      expect(page.node('[data-slot="error-state"]')).not.toBeNull();
      await page.click(page.button(t("en", "common.retry")));
      expect(reads).toBe(2);
      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
    } finally {
      await page.cleanup();
    }
  });
});

// --------------------------------------------------- never infers installed

describe("installed is never inferred", () => {
  test("an installed list row and a ready Bot leave the Bots step unproven", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      // The list says installed and a ready Bot exists; the setup read says the
      // chain is not confirmed. The panel speaks for the setup read.
      list: () => json(listPayload(INSTALLED)),
      setup: () => json(CONNECTED_READY),
    });
    try {
      expect(stepStatus(page, "bots")).toBe("current");
      expect(page.nodes('[data-slot="install-step"][data-step="bots"][data-status="proven"]')).toHaveLength(0);
    } finally {
      await page.cleanup();
    }
  });

  test("only a fresh installed setup read marks the Bots step proven", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(INSTALLED)),
      setup: () => json(INSTALLED_SETUP),
    });
    try {
      expect(stepStatus(page, "github")).toBe("proven");
      expect(stepStatus(page, "bots")).toBe("proven");
      expect(confirmButton(page)).toBeUndefined();
    } finally {
      await page.cleanup();
    }
  });

  test("the GitHub id in the address is the numeric id, never the App row id", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_READY),
    });
    try {
      // The read and the write address the numeric GitHub App id.
      expect(page.stub.sent.some((request) => request.url.endsWith(`/api/apps/${GITHUB_ID}/installation-setup`))).toBe(true);
    } finally {
      await page.cleanup();
    }
  });
});

// ------------------------------------------------------- request ownership

describe("request ownership", () => {
  test("a stale setup read cannot replace the current workspace's panel", async () => {
    const held: Array<(value: Response) => void> = [];
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => {
        const { promise, resolve } = Promise.withResolvers<Response>();
        held.push(resolve);
        return promise;
      },
    });
    try {
      expect(held).toHaveLength(1);

      // A→B→A: the first A read is now stale by token. (An address change
      // re-reads through both the panel mount and the list's reload, so only
      // the ownership rule — not the count — is the invariant here.)
      await page.navigate("/dashboard/beta/apps?install=7777");
      await page.navigate(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`);
      expect(held.length).toBeGreaterThan(1);

      // The stale first answer lands late and must not paint the panel.
      held[0]?.(json(CONNECTED_UNREADY));
      await page.settle();
      expect(page.node('[data-slot="installation-flow"]')).toBeNull();

      // The newest read is the one this address is waiting on.
      const latest = held[held.length - 1];
      latest?.(json(CONNECTED_READY));
      await page.settle();
      expect(page.node('[data-slot="installation-flow"]')?.getAttribute("data-state")).toBe("pending");
    } finally {
      await page.cleanup();
    }
  });

  test("an unmount retires an in-flight read", async () => {
    const held: Array<(value: Response) => void> = [];
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => {
        const { promise, resolve } = Promise.withResolvers<Response>();
        held.push(resolve);
        return promise;
      },
    });
    expect(held).toHaveLength(1);
    await page.cleanup();
    held[0]?.(json(CONNECTED_READY));
    await page.settle();
    expect(page.win.document.querySelector('[data-slot="installation-flow"]')).toBeNull();
  });

  test("a stale confirm cannot close or clear the panel after a workspace switch", async () => {
    const held: Array<(value: Response) => void> = [];
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_READY),
      patch: () => {
        const { promise, resolve } = Promise.withResolvers<Response>();
        held.push(resolve);
        return promise;
      },
    });
    try {
      await page.click(confirmButton(page));
      expect(held).toHaveLength(1);

      await page.navigate("/dashboard/beta/apps?install=7777");

      // The answer belongs to the workspace that asked; it must not close the
      // panel the reader is now looking at, nor claim success.
      held[0]?.(json(chainAnswer(["ready-bot"])));
      await page.settle();
      expect(page.win.location.search).toBe("?install=7777");
      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
      expect(page.text()).not.toContain(t("en", "apps.installFlow.installed"));
    } finally {
      await page.cleanup();
    }
  });

  test("a new App intent in the same workspace does not inherit the last confirm's busy state", async () => {
    const held: Array<(value: Response) => void> = [];
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_READY),
      patch: () => {
        const { promise, resolve } = Promise.withResolvers<Response>();
        held.push(resolve);
        return promise;
      },
    });
    try {
      await page.click(confirmButton(page));
      expect(held).toHaveLength(1);

      // Another card in the same workspace: the page does not reload, the
      // panel is re-addressed in place.
      await page.navigate("/dashboard/acme/apps?install=7777");

      const next = confirmButton(page);
      expect(next).toBeDefined();
      expect(next?.hasAttribute("disabled")).toBe(false);
      expect(page.text()).not.toContain(t("en", "apps.installFlow.confirming"));

      // The abandoned write still lands, and still may not speak here.
      held[0]?.(json(chainAnswer(["ready-bot"])));
      await page.settle();
      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
      expect(page.text()).not.toContain(t("en", "apps.installFlow.installed"));
    } finally {
      await page.cleanup();
    }
  });

  test("a switch does not leave the new address's panel busy from the confirm it left", async () => {
    const held: Array<(value: Response) => void> = [];
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_READY),
      patch: () => {
        const { promise, resolve } = Promise.withResolvers<Response>();
        held.push(resolve);
        return promise;
      },
    });
    try {
      await page.click(confirmButton(page));
      expect(held).toHaveLength(1);
      // The first address is busy while its write is unanswered.
      expect(confirmButton(page)).toBeUndefined();

      await page.navigate("/dashboard/beta/apps?install=7777");

      // The new address has its own read and its own draft: the previous
      // visit's write cannot hold its confirm closed.
      const next = confirmButton(page);
      expect(next).toBeDefined();
      expect(next?.hasAttribute("disabled")).toBe(false);
      expect(page.text()).not.toContain(t("en", "apps.installFlow.confirming"));
    } finally {
      await page.cleanup();
    }
  });

});

// ------------------------------------------------------ App detail reconfirm

describe("the App detail's reconfirmation CTA", () => {
  const payload = (installation: SettingsManagePayload["installation"]): SettingsManagePayload => ({
    can_manage: true,
    can_edit_chain: true,
    viewer_relation: "installed",
    official_workspace: false,
    can_configure_bot: true,
    installation,
    blocked: false,
    blocked_reason: null,
    workspace_id: WORKSPACE_ID,
    target_id: "rt-1",
    app: {
      github_slug: "demo-app",
      id: APP_ROW_ID,
      github_app_id: GITHUB_ID,
      status: "active",
      review_enabled: true,
      created_by: "octocat",
      github_name: "Demo App",
      github_description: null,
      github_html_url: "https://github.com/apps/demo-app",
      github_avatar_url: null,
      github_metadata_synced_at: "2026-11-01T00:00:00Z",
      last_webhook_at: null,
      scope: "owned",
      sandbox_image_id: "omp",
      review_trigger_mode: "every_push",
      review_level: null,
      default_review_level: "default",
      github_visibility: "unknown",
    },
    check_gate: null,
    keys: [],
    model_chain: null,
    model_roles: {},
    model_chains: [],
    custom_providers: [],
    configured_providers: [],
    provider_catalog_version: "fixture-catalog",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: [],
    sandbox_images: [{ id: "omp", enabled: true }],
    installations: [],
    chain: [],
  });

  async function mountFace(route: Route) {
    const { win, cleanup } = installDom(`http://localhost/dashboard/${WORKSPACE_REF}/apps/${APP_ROW_ID}`);
    const stub = stubFetch({ setup: route });
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async (): Promise<void> => {
      for (let flush = 0; flush < 8; flush += 1) await act(async () => {});
    };
    await act(async () =>
      root.render(
        createElement(InstalledAppFace, {
          locale: "en",
          appId: APP_ROW_ID,
          payload: payload({ id: 8801, account_login: "acme-org", removed: false }),
          notice: null,
          onReload: async () => true,
        }),
      ),
    );
    await settle();
    return {
      win,
      stub,
      settle,
      cta: () => win.document.querySelector('[data-slot="continue-installation"]'),
      retry: () =>
        [...win.document.querySelectorAll("button")].find(
          (node) => node.textContent?.trim() === t("en", "common.retry"),
        ),
      async cleanup() {
        stub.restore();
        await act(async () => root.unmount());
        cleanup();
      },
    };
  }

  test("a bound installation that is not confirmed offers the continuation link", async () => {
    const face = await mountFace(() => json(CONNECTED_READY));
    try {
      expect(face.stub.sent[0]?.url).toBe(`/dashboard/${WORKSPACE_REF}/api/apps/${GITHUB_ID}/installation-setup`);
      // The link re-addresses the page it was reached from, carrying the
      // numeric GitHub App id as the intent.
      expect(face.cta()?.getAttribute("href")).toBe(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`);
      expect(face.win.document.body.textContent).toContain(t("en", "apps.installFlow.continue"));
    } finally {
      await face.cleanup();
    }
  });

  test("a confirmed installation offers no CTA", async () => {
    const face = await mountFace(() => json(INSTALLED_SETUP));
    try {
      expect(face.cta()).toBeNull();
      expect(face.win.document.body.textContent).not.toContain(t("en", "apps.installFlow.continue"));
    } finally {
      await face.cleanup();
    }
  });

  test("a read failure is a quiet retry, never a false installed", async () => {
    let reads = 0;
    const face = await mountFace(() => {
      reads += 1;
      return reads === 1 ? json({ key: "apps.installation.readFailed" }, 503) : json(CONNECTED_READY);
    });
    try {
      expect(face.cta()).toBeNull();
      expect(face.win.document.body.textContent).toContain(t("en", "apps.installation.readFailed"));
      const retry = face.retry();
      expect(retry).toBeDefined();
      await act(async () => {
        retry?.dispatchEvent(new face.win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await face.settle();
      expect(reads).toBe(2);
      expect(face.cta()).not.toBeNull();
    } finally {
      await face.cleanup();
    }
  });
});

// -------------------------------------------------------- flow controller

describe("the controller owns its own read", () => {
  test("a mount without an address intent still reads the given App and never confirms", async () => {
    const sent: Sent[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      sent.push({ url: String(input), method: init?.method ?? "GET", body: null });
      return json(NOT_INSTALLED);
    }) as unknown as typeof fetch;
    const html = withLocation(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, () =>
      renderToStaticMarkup(
        createElement(AppInstallationFlow, {
          locale: "en",
          base: `/dashboard/${WORKSPACE_REF}`,
          githubAppId: GITHUB_ID,
          onClose: () => {},
          onInstalled: () => {},
        }),
      ),
    );
    globalThis.fetch = realFetch;
    // A static render runs no effects: the panel states its loading face and
    // issues no write.
    expect(html).toContain(t("en", "common.loading"));
    expect(sent).toHaveLength(0);
  });
});

// --------------------------------------------- inline create and configure

/**
 * The zero-ready-Bot face: the panel creates or resumes a Bot in place and
 * configures it through the same sections the Bot page renders. Every fact
 * asserted here is served — the 201 id, the settings read, the model options,
 * the catalog, the readiness re-read — and every address is asserted, because
 * the embedded panel must speak to ITS workspace rather than whichever page
 * happens to host it.
 */
describe("inline creation and configuration", () => {
  const botSettings = (id: string, overrides: Record<string, unknown> = {}) => ({
    can_manage: true,
    archived: false,
    owned: true,
    app: {
      id,
      name: id,
      github_app_id: null,
      status: "active",
      scope: "owned",
      sandbox_image_id: "omp",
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
    model_chain: "gpt-4o",
    model_roles: {},
    model_chains: [],
    custom_providers: [],
    configured_providers: [],
    provider_catalog_version: "catalog-1",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: [],
    sandbox_images: [{ id: "omp", enabled: true }, { id: "legacy", enabled: true }],
    ...overrides,
  });
  const CATALOG = { provider_catalog: [], model_limits_snapshot: "limits-1" };
  const MODELS = { groups: [{ provider: "openai", source: "verified", selectors: ["gpt-4o"] }] };
  const settingsBody = botSettings("bot-new", { provider_catalog_version: "catalog-2" });

  /** Connected, the chain still unproven, and one owned Bot still unconfigured. */
  const PARTIAL = servedSetup({
    app: card({
      installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 1 },
    }),
    can_manage: true,
    selected_bot_ids: ["bot-new", "draft-bot"],
    bots: [readyChoice("bot-new"), unreadyChoice("draft-bot", "provider_configuration_missing")],
    });

  /** The same chain once the server reports both Bots ready. */
  const PARTIAL_READY = servedSetup({
    app: card({
      installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 2 },
    }),
    can_manage: true,
    selected_bot_ids: ["bot-new", "draft-bot"],
    bots: [readyChoice("bot-new"), readyChoice("draft-bot")],
    });

  const memberZeroReady = servedSetup({
    app: card({
      installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
    }),
    can_manage: false,
    selected_bot_ids: [],
    bots: [
      readyChoice("draft-bot", {
        owned: false,
        can_manage: false,
        readiness: { ready: false, reason: "unavailable" },
      }),
    ],
    });

  const typeInto = async (
    page: Awaited<ReturnType<typeof mountFlow>>,
    selector: string,
    value: string,
  ): Promise<void> => {
    const input = page.win.document.querySelector(selector);
    const setValue = Object.getOwnPropertyDescriptor(page.win.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(input, value);
      input?.dispatchEvent(new page.win.Event("input", { bubbles: true }));
    });
  };

  /** Create a Bot through the panel's own dialog, exactly as the reader would. */
  const createBot = async (
    page: Awaited<ReturnType<typeof mountFlow>>,
    name: string,
  ): Promise<void> => {
    await page.click(page.button(t("en", "bots.create.open")));
    await typeInto(page, "#create-bot-name", name);
    const form = page.win.document.querySelector('[data-slot="dialog-content"] form');
    await act(async () => {
      form?.dispatchEvent(new page.win.Event("submit", { bubbles: true, cancelable: true }));
    });
    await page.settle();
  };

  const configureButton = (page: Awaited<ReturnType<typeof mountFlow>>, bot: string) =>
    page.button(t("en", "apps.installFlow.configureNamed", { bot }));

  test("a created Bot is configured in place, re-read, and only the reader confirms", async () => {
    let created = false;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(CONNECTED_ZERO_READY.app.installation)),
      setup: () => json(created ? PARTIAL : CONNECTED_ZERO_READY),
      bot: () => json(settingsBody),
      models: () => json(MODELS),
      catalog: () => json(CATALOG),
      post: (url) => {
        if (url === `/dashboard/${WORKSPACE_REF}/api/review-bots`) {
          created = true;
          return json({ id: "bot-new" }, 201);
        }
        return json({ key: "common.saveFailed" }, 500);
      },
      patch: () => json(chainAnswer(["bot-new"])),
    });
    try {
      await createBot(page, "Reviewer");

      // The 201 id opens the embedded editor, addressed to the panel's base.
      const editor = page.node('[data-slot="install-configure"]');
      expect(editor?.getAttribute("data-bot-id")).toBe("bot-new");
      expect(editor?.getAttribute("data-phase")).toBe("ready");
      const urls = page.stub.sent.map((request) => request.url);
      expect(urls).toContain(`/dashboard/${WORKSPACE_REF}/api/review-bots/bot-new/bot`);
      expect(urls).toContain(`/dashboard/${WORKSPACE_REF}/api/review-bots/bot-new/models`);
      expect(urls).toContain(`/dashboard/${WORKSPACE_REF}/api/provider-catalog?v=catalog-2`);

      const creations = page.stub.sent.filter((request) => request.url === `/dashboard/${WORKSPACE_REF}/api/review-bots`);
      expect(creations).toHaveLength(1);
      expect(creations[0]?.body).toEqual({ name: "Reviewer" });

      // The new Bot is part of the chain being assembled, unproven for now.
      expect(selectedDraft(page)).toEqual(["bot-new"]);
      // Nothing was confirmed by configuring: the write is the reader's.
      expect(page.stub.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);

      await page.click(page.button(t("en", "apps.installFlow.configDone")));
      expect(page.node('[data-slot="install-configure"]')).toBeNull();

      // Configuring arms nothing by itself: the re-read said the Bot is ready,
      // and the confirm is still the reader's own press.
      const confirm = confirmButton(page);
      expect(confirm?.hasAttribute("disabled")).toBe(false);
      expect(page.stub.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);

      await page.click(confirm);
      const patches = page.stub.sent.filter((request) => request.method === "PATCH");
      expect(patches.map((request) => request.url)).toEqual([
        `/dashboard/${WORKSPACE_REF}/api/apps/${GITHUB_ID}/chain`,
      ]);
      expect(patches[0]?.body).toEqual({ botIds: ["bot-new"], confirmInstallation: true });
      expect(page.node('[data-slot="installation-flow"]')).toBeNull();
    } finally {
      await page.cleanup();
    }
  });

  test("a 201 without a usable id is a creation failure, never an editor", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_ZERO_READY),
      post: () => json({ name: "Reviewer" }, 201),
    });
    try {
      await createBot(page, "Reviewer");
      expect(page.text()).toContain(t("en", "bots.create.failed"));
      expect(page.node('[data-slot="install-configure"]')).toBeNull();
      // No id, no Bot to configure: the panel reads nothing under that name.
      expect(page.stub.sent.some((request) => /\/api\/review-bots\/[^/]+/.test(request.url))).toBe(false);
      expect(selectedDraft(page)).toEqual([]);
    } finally {
      await page.cleanup();
    }
  });

  test("a failed settings read keeps the created id and retries the same Bot", async () => {
    let botReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_ZERO_READY),
      bot: () => {
        botReads += 1;
        return botReads === 1 ? json({ unexpected: true }) : json(settingsBody);
      },
      models: () => json(MODELS),
      catalog: () => json(CATALOG),
      post: () => json({ id: "bot-new" }, 201),
    });
    try {
      await createBot(page, "Reviewer");
      expect(page.node('[data-slot="install-configure"]')?.getAttribute("data-phase")).toBe("failed");
      expect(page.text()).toContain(t("en", "apps.installFlow.configReadFailed"));

      await page.click(page.button(t("en", "common.retry")));
      expect(botReads).toBe(2);
      const editor = page.node('[data-slot="install-configure"]');
      expect(editor?.getAttribute("data-bot-id")).toBe("bot-new");
      expect(editor?.getAttribute("data-phase")).toBe("ready");
      // Retrying configures the Bot it already created — never a second one.
      expect(page.stub.sent.filter((request) => request.method === "POST")).toHaveLength(1);
    } finally {
      await page.cleanup();
    }
  });

  test("an owned unconfigured Bot is resumed in place without creating another", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_ZERO_READY),
      bot: () => json(botSettings("draft-bot", { provider_catalog_version: "catalog-3" })),
      models: () => json(MODELS),
      catalog: () => json(CATALOG),
    });
    try {
      await page.click(configureButton(page, "draft-bot") ?? null);
      const editor = page.node('[data-slot="install-configure"]');
      expect(editor?.getAttribute("data-bot-id")).toBe("draft-bot");
      expect(editor?.getAttribute("data-phase")).toBe("ready");
      expect(
        page.stub.sent.some((request) => request.url === `/dashboard/${WORKSPACE_REF}/api/review-bots/draft-bot/bot`),
      ).toBe(true);
      // Resuming is a configuration, not a creation.
      expect(page.stub.sent.filter((request) => request.method === "POST")).toHaveLength(0);
      // The create entry steps aside while its Bot is being configured.
      expect(page.node('[data-slot="install-create-bot"]')).toBeNull();
    } finally {
      await page.cleanup();
    }
  });

  test("an unready Bot in a partial chain is configurable from its own row", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(PARTIAL.app.installation)),
      setup: () => json(PARTIAL),
      bot: () => json(botSettings("draft-bot", { provider_catalog_version: "catalog-4" })),
      models: () => json(MODELS),
      catalog: () => json(CATALOG),
    });
    try {
      expect(confirmButton(page)?.hasAttribute("disabled")).toBe(true);
      expect(page.text()).toContain(t("en", "apps.installFlow.readiness.providerMissing"));
      // One control per Bot: the row carries the action, so the resume list
      // does not repeat it.
      expect(page.nodes('[data-slot="install-create-actions"]')).toHaveLength(0);

      await page.click(configureButton(page, "draft-bot") ?? null);
      expect(page.node('[data-slot="install-configure"]')?.getAttribute("data-bot-id")).toBe("draft-bot");
      expect(page.stub.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
    } finally {
      await page.cleanup();
    }
  });

  test("the Bots step re-reads the installation and arms the confirm from the answer", async () => {
    let setupReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(PARTIAL.app.installation)),
      setup: () => {
        setupReads += 1;
        return json(setupReads === 1 ? PARTIAL : PARTIAL_READY);
      },
    });
    try {
      expect(setupReads).toBe(1);
      expect(confirmButton(page)?.hasAttribute("disabled")).toBe(true);

      await page.click(page.button(t("en", "apps.installFlow.refreshRead")));
      expect(setupReads).toBe(2);
      // The reader's arrangement survives; only the server's readiness decides.
      expect(selectedDraft(page)).toEqual(["bot-new", "draft-bot"]);
      expect(confirmButton(page)?.hasAttribute("disabled")).toBe(false);
    } finally {
      await page.cleanup();
    }
  });

  test("a Bot the reader removed stays out of the draft when a configuration step settles", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(CONNECTED_UNREADY.app.installation)),
      // The refresh still reports the removed Bot ready, as the server would.
      setup: () => json(CONNECTED_UNREADY),
      bot: () => json(botSettings("draft-bot", { provider_catalog_version: "catalog-8" })),
      models: () => json(MODELS),
      catalog: () => json(CATALOG),
      post: (url) => (url.endsWith("/settings") ? json({ saved: true }) : json({}, 404)),
    });
    try {
      expect(selectedDraft(page)).toEqual(["ready-bot", "draft-bot"]);
      await page.click(page.button(t("en", "apps.chain.removeBot", { bot: "ready-bot" })));
      expect(selectedDraft(page)).toEqual(["draft-bot"]);

      await page.click(configureButton(page, "draft-bot") ?? null);
      await chooseChainModel(page);
      await page.click(chainSaveButton(page));

      // Settling the step re-reads the installation; the row the reader
      // dropped is not restored, and the row they kept is still there.
      expect(selectedDraft(page)).toEqual(["draft-bot"]);
      expect(page.stub.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
    } finally {
      await page.cleanup();
    }
  });

  test("a refused config save keeps the operator in place with keyed copy", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_ZERO_READY),
      bot: () => json(botSettings("draft-bot", { provider_catalog_version: "catalog-5" })),
      models: () => json(MODELS),
      catalog: () => json(CATALOG),
      post: (url) =>
        url.endsWith("/settings") ? json({ key: "settings.error.botArchived" }, 403) : json({}, 404),
    });
    try {
      await page.click(configureButton(page, "draft-bot") ?? null);
      await chooseChainModel(page);
      await page.click(chainSaveButton(page));

      expect(page.text()).toContain(t("en", "settings.error.botArchived"));
      expect(page.text()).not.toContain('"key"');
      expect(page.node('[data-slot="install-configure"]')).not.toBeNull();
      expect(page.stub.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
    } finally {
      await page.cleanup();
    }
  });

  test("a saved config the reload cannot confirm says so and never resubmits", async () => {
    let botReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_ZERO_READY),
      bot: () => {
        botReads += 1;
        return botReads === 1
          ? json(botSettings("draft-bot", { provider_catalog_version: "catalog-6" }))
          : json({ unreadable: true });
      },
      models: () => json(MODELS),
      catalog: () => json(CATALOG),
      post: (url) => (url.endsWith("/settings") ? json({ saved: true }) : json({}, 404)),
    });
    try {
      await page.click(configureButton(page, "draft-bot") ?? null);
      await chooseChainModel(page);
      await page.click(chainSaveButton(page));

      expect(page.text()).toContain(t("en", "bots.staleAfterSave"));
      // One write: the stale read is reported, never answered with a retry POST.
      expect(page.stub.sent.filter((request) => request.url.endsWith("/settings"))).toHaveLength(1);
      expect(page.stub.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
      expect(page.node('[data-slot="install-configure"]')).not.toBeNull();
    } finally {
      await page.cleanup();
    }
  });

  test("a save in flight cannot be sent twice", async () => {
    const held: Array<(value: Response) => void> = [];
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_ZERO_READY),
      bot: () => json(botSettings("draft-bot", { provider_catalog_version: "catalog-7" })),
      models: () => json(MODELS),
      catalog: () => json(CATALOG),
      post: (url) => {
        if (!url.endsWith("/settings")) return json({}, 404);
        const { promise, resolve } = Promise.withResolvers<Response>();
        held.push(resolve);
        return promise;
      },
    });
    try {
      await page.click(configureButton(page, "draft-bot") ?? null);
      await chooseChainModel(page);
      const save = chainSaveButton(page);
      expect(save?.hasAttribute("disabled")).toBe(false);
      await page.click(save);
      expect(held).toHaveLength(1);
      expect(save?.hasAttribute("disabled")).toBe(true);
      // A second press while the first answer is outstanding writes nothing.
      await page.click(save);
      expect(held).toHaveLength(1);

      held[0]?.(json({ saved: true }));
      await page.settle();
    } finally {
      await page.cleanup();
    }
  });

  test("a member's zero-ready panel offers no create, no configure and sends no write", async () => {
    const page = await mountFlow(
      `/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`,
      { list: () => json(listPayload()), setup: () => json(memberZeroReady) },
      MEMBER_BOOT,
    );
    try {
      // The step still states what is missing and why nothing here is theirs.
      expect(page.text()).toContain(t("en", "apps.installFlow.createBotTitle"));
      expect(page.text()).toContain(t("en", "apps.installation.managerRequired"));
      expect(page.button(t("en", "bots.create.open"))).toBeUndefined();
      expect(configureButton(page, "draft-bot")).toBeUndefined();
      expect(page.stub.sent.filter((request) => request.method !== "GET")).toHaveLength(0);
      expect(page.stub.sent.some((request) => request.url.includes("/api/review-bots"))).toBe(false);
    } finally {
      await page.cleanup();
    }
  });

  test("a creation answered after the reader left cannot open this address's editor", async () => {
    const held: Array<(value: Response) => void> = [];
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_ZERO_READY),
      bot: () => json(settingsBody),
      models: () => json(MODELS),
      catalog: () => json(CATALOG),
      post: () => {
        const { promise, resolve } = Promise.withResolvers<Response>();
        held.push(resolve);
        return promise;
      },
    });
    try {
      await createBot(page, "Reviewer");
      expect(held).toHaveLength(1);

      // A→B→A: the second visit is a new address answering with its own read.
      await page.navigate("/dashboard/beta/apps?install=7777");
      await page.navigate(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`);
      held[0]?.(json({ id: "bot-new" }, 201));
      await page.settle();

      // The abandoned creation may not join this draft or open this editor.
      expect(page.node('[data-slot="install-configure"]')).toBeNull();
      expect(selectedDraft(page)).toEqual([]);
    } finally {
      await page.cleanup();
    }
  });

  test("an unmount drops a creation still in flight", async () => {
    const held: Array<(value: Response) => void> = [];
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_ZERO_READY),
      bot: () => json(settingsBody),
      models: () => json(MODELS),
      catalog: () => json(CATALOG),
      post: () => {
        const { promise, resolve } = Promise.withResolvers<Response>();
        held.push(resolve);
        return promise;
      },
    });
    await createBot(page, "Reviewer");
    expect(held).toHaveLength(1);
    // The page leaves while the creation is still unanswered.
    await page.unmount();
    held[0]?.(json({ id: "bot-new" }, 201));
    await page.settle();
    expect(page.win.document.querySelector('[data-slot="install-configure"]')).toBeNull();
  });
});

// ------------------------------------------------------ the continuation link

describe("the continuation link's own workspace", () => {
  /** The CTA mounted at `at` under the workspace base its caller captured. */
  async function mountCta(at: string, base: string) {
    const { win, cleanup } = installDom(`http://localhost${at}`);
    const stub = stubFetch({ setup: () => json(CONNECTED_READY) });
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(ContinueInstallationCta, { locale: "en", base, githubAppId: GITHUB_ID })));
    for (let flush = 0; flush < 8; flush += 1) await act(async () => {});
    return {
      win,
      stub,
      cta: () => win.document.querySelector('[data-slot="continue-installation"]'),
      async cleanup() {
        await act(async () => root.unmount());
        stub.restore();
        cleanup();
      },
    };
  }

  test("the read and the link answer for the base the caller captured", async () => {
    const face = await mountCta(`/dashboard/beta/apps/${APP_ROW_ID}`, "/dashboard/beta");
    try {
      // The read and the link answer for the same captured workspace.
      expect(face.stub.sent[0]?.url).toBe(`/dashboard/beta/api/apps/${GITHUB_ID}/installation-setup`);
      expect(face.cta()?.getAttribute("href")).toBe(`/dashboard/beta/apps?install=${GITHUB_ID}`);
    } finally {
      await face.cleanup();
    }
  });

  test("the continuation link navigates in place instead of reloading the document", async () => {
    const face = await mountCta(`/dashboard/${WORKSPACE_REF}/apps/${APP_ROW_ID}`, `/dashboard/${WORKSPACE_REF}`);
    const scope = globalThis as unknown as Record<string, unknown>;
    const prevPopState = Object.getOwnPropertyDescriptor(scope, "PopStateEvent");
    scope.PopStateEvent = (face.win as unknown as Record<string, unknown>).PopStateEvent ?? face.win.Event;
    try {
      const cta = face.cta();
      expect(cta?.getAttribute("href")).toBe(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`);
      const event = new face.win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      await act(async () => {
        cta?.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(face.win.location.pathname).toBe(`/dashboard/${WORKSPACE_REF}/apps`);
      expect(face.win.location.search).toBe(`?install=${GITHUB_ID}`);
    } finally {
      if (prevPopState === undefined) delete scope.PopStateEvent;
      else Object.defineProperty(scope, "PopStateEvent", prevPopState);
      await face.cleanup();
    }
  });

  test("an answer for a workspace this page no longer addresses paints nothing", async () => {
    // The page has moved to acme while the CTA was mounted for beta: the
    // answer computed for beta may not decide this page's continuation.
    const face = await mountCta(`/dashboard/${WORKSPACE_REF}/apps/${APP_ROW_ID}`, "/dashboard/beta");
    try {
      expect(face.stub.sent[0]?.url).toBe(`/dashboard/beta/api/apps/${GITHUB_ID}/installation-setup`);
      expect(face.cta()).toBeNull();
      expect(face.win.document.body.textContent).not.toContain(t("en", "apps.installFlow.continue"));
      expect(face.win.document.body.textContent).not.toContain(t("en", "apps.installation.readFailed"));
    } finally {
      await face.cleanup();
    }
  });
});

// -------------------------------------- unconnected recovery + saved outcomes

const RECOVERY_CONNECT = servedSetup({
  app: card(),
  can_manage: true,
  connect_available: true,
  legacy_bind_available: false,
  selected_bot_ids: [],
  bots: [readyChoice("ready-bot")],
});

const RECOVERY_LEGACY = servedSetup({
  app: card(),
  can_manage: true,
  connect_available: false,
  legacy_bind_available: true,
  selected_bot_ids: [],
  bots: [readyChoice("ready-bot")],
});

const MEMBER_RECOVERY = servedSetup({
  app: card(),
  can_manage: false,
  connect_available: true,
  legacy_bind_available: true,
  selected_bot_ids: [],
  bots: [readyChoice("ready-bot", { owned: false, can_manage: false })],
});

const AUTHORIZE_URL =
  "https://github.com/login/oauth/authorize?client_id=fixture&state=signed";

describe("the unconnected installation recovery", () => {
  test("a consumer with no attachment starts the connect authorization", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(RECOVERY_CONNECT),
      post: (url) =>
        url.includes("/connect-installations") ? json({ authorize_url: AUTHORIZE_URL }) : json({}, 404),
    });
    const assigned: string[] = [];
    const realAssign = page.win.location.assign.bind(page.win.location);
    page.win.location.assign = (url: string | URL) => void assigned.push(String(url));
    try {
      const button = page.button(t("en", "settings.installConnect"));
      expect(button).not.toBeUndefined();
      await page.click(button);
      expect(
        page.stub.sent.some(
          (request) => request.method === "POST" && request.url.endsWith("/connect-installations"),
        ),
      ).toBe(true);
      expect(assigned).toEqual([AUTHORIZE_URL]);
    } finally {
      page.win.location.assign = realAssign;
      await page.cleanup();
    }
  });

  test("a secret-less App binds an existing installation by id", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(RECOVERY_LEGACY),
      post: (url) =>
        url.includes("/bind-installation") ? json({ authorize_url: AUTHORIZE_URL }) : json({}, 404),
    });
    const assigned: string[] = [];
    const realAssign = page.win.location.assign.bind(page.win.location);
    page.win.location.assign = (url: string | URL) => void assigned.push(String(url));
    try {
      const input = page.node('input[aria-label="Installation ID"]') as unknown as HTMLInputElement | null;
      expect(input).not.toBeNull();
      // React's value tracker ignores a plain assignment; use the native setter
      // the way a keystroke would, then dispatch the input event it listens to.
      const setValue = Object.getOwnPropertyDescriptor(page.win.HTMLInputElement.prototype, "value")?.set;
      setValue?.call(input, "4201");
      await act(async () => {
        input!.dispatchEvent(new page.win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await page.settle();
      await page.click(page.button(t("en", "settings.installBindAction")));
      const bind = page.stub.sent.find(
        (request) => request.method === "POST" && request.url.endsWith("/bind-installation"),
      );
      expect(bind).toBeDefined();
      expect(String(bind!.body)).toContain("installationId=4201");
      expect(assigned).toEqual([AUTHORIZE_URL]);
    } finally {
      page.win.location.assign = realAssign;
      await page.cleanup();
    }
  });

  test("a member sees neither recovery action", async () => {
    const page = await mountFlow(
      `/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`,
      { list: () => json(listPayload()), setup: () => json(MEMBER_RECOVERY) },
      MEMBER_BOOT,
    );
    try {
      expect(page.node('[data-slot="install-recovery"]')).toBeNull();
      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
    } finally {
      await page.cleanup();
    }
  });

  test("a saved selection the server still reports unfinished claims nothing", async () => {
    let setupReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => {
        setupReads += 1;
        return json(CONNECTED_READY);
      },
      patch: () =>
        json(
          chainAnswer(["ready-bot"], {
            state: "pending",
            next_step: "bots",
            confirmed: false,
            ready_bot_count: 1,
          }),
        ),
    });
    try {
      await page.click(confirmButton(page));
      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
      expect(page.text()).toContain(t("en", "apps.installFlow.notConfirmed"));
      expect(page.text()).not.toContain(t("en", "apps.installFlow.installed"));
      expect(setupReads).toBe(1);
    } finally {
      await page.cleanup();
    }
  });

  test("an unreadable save answer is a failure, never an installed claim", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(CONNECTED_READY),
      patch: () => json({ saved: true, refresh_needed: false, chain: "nope" }),
    });
    try {
      await page.click(confirmButton(page));
      expect(page.node('[data-slot="installation-flow"]')).not.toBeNull();
      expect(page.text()).toContain(t("en", "common.saveFailed"));
      expect(page.text()).not.toContain(t("en", "apps.installFlow.installed"));
    } finally {
      await page.cleanup();
    }
  });
});
// ------------------------------------------ explicit installation state

/** The panel's own section heading — the state the server states. */
const flowHeading = (page: Awaited<ReturnType<typeof mountFlow>>): string =>
  page
    .node('[data-slot="installation-flow"]')
    ?.closest('[data-slot="flow-section"]')
    ?.querySelector("h2")?.textContent ?? "";

const flowSummary = (page: Awaited<ReturnType<typeof mountFlow>>): string =>
  page
    .node('[data-slot="installation-flow"]')
    ?.closest('[data-slot="flow-section"]')
    ?.querySelector("p")?.textContent ?? "";

describe("the panel states the server's installation fact", () => {
  test("not_installed names the GitHub install as the next work", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => json(NOT_INSTALLED),
    });
    try {
      expect(flowHeading(page)).toBe(t("en", "apps.installFlow.titleNotInstalled"));
      expect(flowSummary(page)).toBe(
        t("en", "apps.installFlow.summaryNotInstalled", { app: "Demo App" }),
      );
      expect(page.node('[data-slot="install-github"]')).not.toBeNull();
    } finally {
      await page.cleanup();
    }
  });

  test("pending keeps the finish heading and names the Bots choice", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(CONNECTED_READY.app.installation)),
      setup: () => json(CONNECTED_READY),
    });
    try {
      expect(flowHeading(page)).toBe(t("en", "apps.installFlow.title"));
      expect(flowSummary(page)).toBe(
        t("en", "apps.installFlow.summaryPending", { app: "Demo App" }),
      );
      expect(stepStatus(page, "bots")).toBe("current");
    } finally {
      await page.cleanup();
    }
  });

  test("installed states completion instead of offering the finish step", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(INSTALLED)),
      setup: () => json(INSTALLED_SETUP),
    });
    try {
      expect(flowHeading(page)).toBe(t("en", "apps.installFlow.titleInstalled"));
      expect(flowSummary(page)).toBe(
        t("en", "apps.installFlow.summaryInstalled", { app: "Demo App" }),
      );
      expect(confirmButton(page)).toBeUndefined();
    } finally {
      await page.cleanup();
    }
  });
});

describe("a proven GitHub step offers no recovery", () => {
  const withRecovery = (base: AppInstallationSetupPayload): AppInstallationSetupPayload =>
    servedSetup({ ...base, connect_available: true, legacy_bind_available: true });

  test("a connected installation keeps the connect and bind entries out", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(CONNECTED_READY.app.installation)),
      setup: () => json(withRecovery(CONNECTED_READY)),
    });
    try {
      // The server offers both entries because the App's credentials exist;
      // the step fact, not the credential, decides whether they are shown.
      expect(stepStatus(page, "github")).toBe("proven");
      expect(page.node('[data-slot="install-recovery"]')).toBeNull();
      expect(page.button(t("en", "settings.installConnect"))).toBeUndefined();
      expect(page.node('input[aria-label="Installation ID"]')).toBeNull();
    } finally {
      await page.cleanup();
    }
  });

  test("an installed installation keeps them out too", async () => {
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(INSTALLED)),
      setup: () => json(withRecovery(INSTALLED_SETUP)),
    });
    try {
      expect(stepStatus(page, "github")).toBe("proven");
      expect(page.node('[data-slot="install-recovery"]')).toBeNull();
      expect(page.text()).not.toContain(t("en", "settings.installConnectBody"));
    } finally {
      await page.cleanup();
    }
  });
});

describe("returning to the page", () => {
  /** First read pending, later reads installed: GitHub finished while away. */
  const awayRoutes = (counts: { list: number; setup: number }): Routes => ({
    list: () => {
      counts.list += 1;
      return json(listPayload(counts.list === 1 ? CONNECTED_READY.app.installation : INSTALLED));
    },
    setup: () => {
      counts.setup += 1;
      return json(counts.setup === 1 ? CONNECTED_READY : INSTALLED_SETUP);
    },
  });

  test("a bfcache restore re-reads the list and the setup", async () => {
    const counts = { list: 0, setup: 0 };
    const page = await mountFlow(
      `/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`,
      awayRoutes(counts),
    );
    try {
      expect(counts).toEqual({ list: 1, setup: 1 });
      expect(stepStatus(page, "bots")).toBe("current");

      await act(async () => {
        // A bfcache restore is the only pageshow that is a return.
        page.win.dispatchEvent(Object.assign(new page.win.Event("pageshow"), { persisted: true }));
      });
      await page.settle();

      expect(counts).toEqual({ list: 2, setup: 2 });
      expect(page.node('[data-slot="available-app-card"]')?.getAttribute("data-state")).toBe(
        "installed",
      );
      expect(stepStatus(page, "bots")).toBe("proven");
      expect(flowHeading(page)).toBe(t("en", "apps.installFlow.titleInstalled"));
    } finally {
      await page.cleanup();
    }
  });

  test("a tab or window return is the same re-read", async () => {
    const counts = { list: 0, setup: 0 };
    const page = await mountFlow(
      `/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`,
      awayRoutes(counts),
    );
    try {
      await act(async () => {
        page.win.document.dispatchEvent(new page.win.Event("visibilitychange"));
      });
      await page.settle();
      expect(counts.setup).toBe(2);
      expect(stepStatus(page, "bots")).toBe("proven");

      await act(async () => {
        page.win.dispatchEvent(new page.win.Event("focus"));
      });
      await page.settle();
      expect(counts).toEqual({ list: 3, setup: 3 });
    } finally {
      await page.cleanup();
    }
  });

  test("the document's own pageshow is not a return", async () => {
    let setupReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => {
        setupReads += 1;
        return json(CONNECTED_READY);
      },
    });
    try {
      expect(setupReads).toBe(1);
      await act(async () => {
        page.win.dispatchEvent(new page.win.Event("pageshow"));
      });
      await page.settle();
      // The document's first pageshow is its load, already read once.
      expect(setupReads).toBe(1);

      await act(async () => {
        page.win.dispatchEvent(Object.assign(new page.win.Event("pageshow"), { persisted: true }));
      });
      await page.settle();
      expect(setupReads).toBe(2);
    } finally {
      await page.cleanup();
    }
  });

  test("a return to the open Bots step keeps the draft and notice being answered", async () => {
    let setupReads = 0;
    const returned = servedSetup({
      ...CONNECTED_READY,
      bots: [...CONNECTED_READY.bots, readyChoice("new-bot")],
    });
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => {
        setupReads += 1;
        return json(setupReads === 1 ? CONNECTED_READY : returned);
      },
      patch: () =>
        json(
          parseAppChainSave({
            saved: true,
            refresh_needed: true,
            key: "apps.installation.savedRefreshNeeded",
            message: "Bot selection was saved.",
          }),
        ),
    });
    try {
      await page.click(page.button(t("en", "apps.chain.addNamed", { bot: "spare-bot" })));
      await page.click(confirmButton(page));
      expect(page.text()).toContain(t("en", "apps.installation.savedRefreshNeeded"));

      await act(async () => {
        page.win.dispatchEvent(new page.win.Event("focus"));
      });
      await page.settle();

      // The read happened, but it painted nothing over the reader's work: the
      // unsaved draft and the unresolved notice stand, and only the Bot that
      // became ready while away joined the end.
      expect(setupReads).toBe(2);
      expect(selectedDraft(page)).toEqual(["ready-bot", "spare-bot", "new-bot"]);
      expect(page.text()).toContain(t("en", "apps.installation.savedRefreshNeeded"));
    } finally {
      await page.cleanup();
    }
  });

  test("a return that finishes the installation drops the stale draft and notice", async () => {
    let setupReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload()),
      setup: () => {
        setupReads += 1;
        return json(setupReads === 1 ? CONNECTED_READY : INSTALLED_SETUP);
      },
      patch: () =>
        json(
          parseAppChainSave({
            saved: true,
            refresh_needed: true,
            key: "apps.installation.savedRefreshNeeded",
            message: "Bot selection was saved.",
          }),
        ),
    });
    try {
      await page.click(page.button(t("en", "apps.chain.addNamed", { bot: "spare-bot" })));
      await page.click(confirmButton(page));
      expect(page.text()).toContain(t("en", "apps.installation.savedRefreshNeeded"));

      await act(async () => {
        page.win.dispatchEvent(new page.win.Event("focus"));
      });
      await page.settle();

      expect(stepStatus(page, "bots")).toBe("proven");
      expect(page.text()).not.toContain(t("en", "apps.installation.savedRefreshNeeded"));
    } finally {
      await page.cleanup();
    }
  });

  test("a return with no continuation panel re-reads nothing", async () => {
    let listReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps`, {
      list: () => {
        listReads += 1;
        return json(listPayload());
      },
    });
    try {
      expect(listReads).toBe(1);
      await act(async () => {
        page.win.dispatchEvent(new page.win.Event("pageshow"));
        page.win.dispatchEvent(new page.win.Event("focus"));
      });
      await page.settle();
      expect(listReads).toBe(1);
    } finally {
      await page.cleanup();
    }
  });
});

describe("streamlined Bots step (compare cards + 1-Paste quick setup)", () => {
  const ESTIMATES: ReviewEstimates = {
    byokRateBps: 10000,
    shared: {
      quick: { costMicros: 800_000, reviews: 123 },
      standard: { costMicros: 1_200_000, reviews: 87 },
      deep: { costMicros: 2_400_000, reviews: 41 },
    },
    byok: {
      quick: { costMicros: 1_600_000, reviews: 300 },
      standard: { costMicros: 2_500_000, reviews: 217 },
      deep: { costMicros: 5_000_000, reviews: 108 },
    },
  };

  const ELIGIBLE: SharedBotEligibility = {
    allowed: true,
    reason: "eligible",
    minGithubAgeDays: 30,
    currentAccountAgeDays: 60,
    remainingDays: 0,
  };

  const LOCKED_NEW_ACCOUNT: SharedBotEligibility = {
    allowed: false,
    reason: "account_too_new",
    minGithubAgeDays: 30,
    currentAccountAgeDays: 5,
    remainingDays: 25,
  };

  const sharedReadyBot = readyChoice("official-shared", {
    name: "Official Shared",
    owned: false,
    can_manage: false,
    eligible: true,
  });

  const renderView = (payload: AppInstallationSetupPayload, locale: "en" | "zh_CN" = "en"): string =>
    withLocation(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, () =>
      renderToStaticMarkup(
        createElement(InstallationFlowView, {
          locale,
          payload,
          draft: payload.selected_bot_ids,
          busy: false,
          notice: null,
          onAdd: () => {},
          onRemove: () => {},
          onMove: () => {},
          onConfigure: () => {},
          onConfirm: () => {},
          onRetryRead: () => {},
          onClose: () => {},
        }),
      ),
    );

  const streamlinedPending = (input: {
    eligibility?: SharedBotEligibility;
    estimates?: ReviewEstimates | null;
    bots?: InstallationBotChoice[];
    selected?: string[];
    canManage?: boolean;
  }) => {
    const bots = input.bots ?? [readyChoice("ready-bot"), sharedReadyBot];
    const selected = input.selected ?? ["ready-bot"];
    return servedSetup({
      app: card({
        installation: {
          state: "pending",
          next_step: "bots",
          confirmed: false,
          ready_bot_count: selected.length,
        },
      }),
      can_manage: input.canManage ?? true,
      shared_bot_allowed: input.eligibility?.allowed ?? true,
      ...(input.eligibility === undefined ? {} : { shared_bot_eligibility: input.eligibility }),
      ...(input.estimates === undefined ? {} : { review_estimates: input.estimates }),
      selected_bot_ids: selected,
      bots: input.canManage === false
        ? bots.map((bot) => ({ ...bot, can_manage: false }))
        : bots,
    });
  };

  test("reuses BotCompareCards and live review_estimates without the legacy Free callout", async () => {
    const payload = streamlinedPending({ eligibility: ELIGIBLE, estimates: ESTIMATES });
    const html = renderView(payload);
    await withMarkup(html, (container) => {
      const group = container.querySelector('[role="radiogroup"]');
      expect(group).not.toBeNull();
      expect(group?.querySelector('[data-choice="shared"]')?.getAttribute("aria-checked")).toBe("true");
      expect(container.querySelector('[data-slot="install-free-callout"]')).toBeNull();
      // Live numbers come straight from review_estimates, never hardcoded.
      expect(container.textContent).toContain("87");
      expect(container.textContent).toContain("217");
      expect(container.querySelector('[data-slot="byok-advantage-badge"]')).not.toBeNull();
      expect(container.textContent).not.toMatch(/\bRP\b/);
      // Existing draft list and confirm stay mounted.
      expect(container.querySelectorAll('[data-slot="install-draft-row"]')).toHaveLength(1);
      // Streamlined advanced entry is folded, not four inline sections up front.
      expect(container.querySelector('[data-slot="install-advanced-config"]')).not.toBeNull();
    });
  });

  test("renders zero Credits estimate UI when review_estimates is null", async () => {
    const html = renderView(streamlinedPending({ eligibility: ELIGIBLE, estimates: null }));
    expect(html).not.toContain('data-slot="review-estimate-strip"');
    expect(html).not.toContain('data-slot="byok-advantage-badge"');
    expect(html).not.toContain("Credits/review");
    expect(html).not.toMatch(/\bRP\b/);
  });

  test("locked shared eligibility selects BYOK, keeps the existing ready Bot selected behind the create toggle, and locks the shared card", async () => {
    const payload = streamlinedPending({ eligibility: LOCKED_NEW_ACCOUNT, estimates: ESTIMATES, selected: [] });
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(payload.app.installation)),
      setup: () => json(payload),
    });
    try {
      const sharedCard = page.node('[data-choice="shared"]');
      const byokCard = page.node('[data-choice="byok"]');
      expect(sharedCard?.getAttribute("aria-disabled")).toBe("true");
      expect(sharedCard?.getAttribute("aria-checked")).toBe("false");
      expect(page.node('[data-slot="shared-card"]')?.textContent).toContain("25");
      expect(byokCard?.getAttribute("aria-checked")).toBe("true");
      expect(page.node('[data-slot="existing-byok-row"]')).not.toBeNull();
      expect(page.node('[data-slot="use-existing-byok"]')?.textContent).toBe(
        t("en", "onboarding.selectedLabel"),
      );
      expect(page.node('[data-slot="quick-setup-api-key"]')).toBeNull();
      await page.click(page.node('[data-slot="toggle-new-byok-form"]'));
      expect(page.node('[data-slot="quick-setup-api-key"]')).not.toBeNull();
      // Provider allowlist: no google/Gemini/openrouter buttons.
      const providers = page.nodes('[data-slot="quick-setup-provider"]').map(
        (node) => node.getAttribute("data-provider"),
      );
      expect(providers).not.toContain("google");
      expect(providers).not.toContain("openrouter");
      // Shared rows are never offered as addable while locked.
      expect(page.text()).not.toContain(
        t("en", "apps.chain.addNamed", { bot: "Official Shared" }),
      );
      const addButtons = page.nodes('[data-slot="install-add-bots"] button').map(
        (node) => node.getAttribute("aria-label"),
      );
      expect(addButtons).not.toContain(t("en", "apps.chain.addNamed", { bot: "Official Shared" }));
      expect(page.node('[data-slot="install-advanced-config"]')?.textContent).toContain(
        t("en", "apps.installFlow.advancedConfig"),
      );
    } finally {
      await page.cleanup();
    }
  });

  test("zh_CN renders the locked card and quick setup copy", () => {
    const html = renderView(
      streamlinedPending({ eligibility: LOCKED_NEW_ACCOUNT, estimates: null, selected: [], bots: [sharedReadyBot] }),
      "zh_CN",
    );
    expect(html).toContain(t("zh_CN", "onboarding.quickSetupTitle"));
    expect(html).not.toContain('data-slot="review-estimate-strip"');
  });

  test("member read-only disables compare radios and quick setup inputs", async () => {
    const html = renderView(
      streamlinedPending({
        eligibility: LOCKED_NEW_ACCOUNT,
        estimates: ESTIMATES,
        canManage: false,
        selected: [],
        bots: [sharedReadyBot],
      }),
    );
    await withMarkup(html, (container) => {
      expect(container.querySelector('[data-choice="byok"]')?.getAttribute("aria-disabled")).toBe("true");
      const verify = container.querySelector('[data-slot="quick-setup-verify"]') as HTMLButtonElement | null;
      expect(verify?.disabled).toBe(true);
    });
  });

  test("a QuickSetupPanel onReady bot joins the draft and is confirmable via PATCH chain", async () => {
    const payload = streamlinedPending({
      eligibility: LOCKED_NEW_ACCOUNT,
      estimates: ESTIMATES,
      bots: [],
      selected: [],
    });
    let listReads = 0;
    let setupReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => {
        listReads += 1;
        return json(listPayload(listReads === 1 ? payload.app.installation : INSTALLED));
      },
      setup: () => {
        setupReads += 1;
        return json(payload);
      },
      post: (url) => {
        if (url.endsWith("/api/review-bots/quick-setup/verify")) {
          return json({ ok: true, models: ["deepseek-chat", "deepseek-reasoner"], defaultModel: "deepseek-chat" });
        }
        if (url.endsWith("/api/review-bots/quick-setup")) {
          return json({
            id: "quick-bot-1",
            name: "Quick Reviewer",
            readiness: { ready: true, reason: null },
            defaultChain: "deepseek/deepseek-chat",
          });
        }
        return json({}, 404);
      },
      patch: () => json(chainAnswer(["quick-bot-1"])),
    });
    try {
      const keyInput = page.node('[data-slot="quick-setup-api-key"]') as HTMLInputElement | null;
      expect(keyInput).not.toBeNull();
      const setValue = Object.getOwnPropertyDescriptor(
        page.win.HTMLInputElement.prototype,
        "value",
      )?.set;
      await act(async () => {
        setValue?.call(keyInput, "sk-test-quick-setup");
        keyInput?.dispatchEvent(new page.win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await page.click(page.node('[data-slot="quick-setup-verify"]'));
      expect(page.node('[data-slot="quick-setup-models"]')).not.toBeNull();
      await page.click(page.node('[data-slot="quick-setup-create"]'));

      expect(selectedDraft(page)).toEqual(["quick-bot-1"]);
      expect(page.text()).toContain("Quick Reviewer");
      expect(setupReads).toBeGreaterThanOrEqual(2);
      const confirm = confirmButton(page);
      expect(confirm?.hasAttribute("disabled")).toBe(false);
      await page.click(confirm);
      const patches = page.stub.sent.filter((request) => request.method === "PATCH");
      expect(patches).toHaveLength(1);
      expect(patches[0]?.body).toEqual({
        botIds: ["quick-bot-1"],
        confirmInstallation: true,
      });
    } finally {
      await page.cleanup();
    }
  });

  test("fresh install with eligible shared bot checks card, preselects draft and enables Confirm at once", async () => {
    const payload = streamlinedPending({
      eligibility: ELIGIBLE,
      estimates: ESTIMATES,
      selected: [],
    });
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(payload.app.installation)),
      setup: () => json(payload),
      patch: () => json(chainAnswer(["official-shared"])),
    });
    try {
      expect(page.node('[data-choice="shared"]')?.getAttribute("aria-checked")).toBe("true");
      expect(selectedDraft(page)).toEqual(["official-shared"]);
      expect(page.node('[data-slot="install-draft-empty"]')).toBeNull();
      expect(page.node('[data-slot="quick-setup-api-key"]')).toBeNull();
      const confirm = confirmButton(page);
      expect(confirm?.hasAttribute("disabled")).toBe(false);

      await page.click(confirm);
      const patches = page.stub.sent.filter((request) => request.method === "PATCH");
      expect(patches).toHaveLength(1);
      expect(patches[0]?.body).toMatchObject({ botIds: ["official-shared"] });
    } finally {
      await page.cleanup();
    }
  });

  test("selecting the shared card replaces draft with the eligible shared Bot without duplicates", async () => {
    const payload = streamlinedPending({
      eligibility: ELIGIBLE,
      estimates: ESTIMATES,
      selected: ["ready-bot"],
    });
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(payload.app.installation)),
      setup: () => json(payload),
    });
    try {
      await page.click(page.node('[data-choice="byok"]'));
      expect(selectedDraft(page)).toEqual(["ready-bot"]);
      expect(page.node('[data-slot="existing-byok-row"]')).not.toBeNull();
      expect(page.node('[data-slot="use-existing-byok"]')?.textContent).toBe(
        t("en", "onboarding.selectedLabel"),
      );
      expect(page.node('[data-slot="quick-setup-api-key"]')).toBeNull();
      await page.click(page.node('[data-slot="toggle-new-byok-form"]'));
      expect(page.node('[data-slot="quick-setup-api-key"]')).not.toBeNull();
      await page.click(page.node('[data-choice="shared"]'));
      expect(selectedDraft(page)).toEqual(["official-shared"]);
      await page.click(page.node('[data-choice="shared"]'));
      expect(selectedDraft(page)).toEqual(["official-shared"]);
    } finally {
      await page.cleanup();
    }
  });

  test("re-clicking the already-selected shared card keeps a customized draft while switching cards replaces it", async () => {
    const payload = streamlinedPending({
      eligibility: ELIGIBLE,
      estimates: ESTIMATES,
      bots: [readyChoice("ready-bot"), sharedReadyBot],
      selected: ["official-shared"],
    });
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(payload.app.installation)),
      setup: () => json(payload),
    });
    try {
      expect(selectedDraft(page)).toEqual(["official-shared"]);
      await page.click(page.button(t("en", "apps.chain.addNamed", { bot: "ready-bot" })));
      expect(selectedDraft(page)).toEqual(["official-shared", "ready-bot"]);

      await page.click(page.node('[data-choice="shared"]'));
      expect(selectedDraft(page)).toEqual(["official-shared", "ready-bot"]);

      await page.click(page.node('[data-choice="byok"]'));
      expect(selectedDraft(page)).toEqual(["ready-bot"]);
    } finally {
      await page.cleanup();
    }
  });

  test("BYOK click on a shared-preselected draft drops bot-shared and keeps Confirm disabled until BYOK creation", async () => {
    const sharedBot = readyChoice("bot-shared", {
      name: "Shared Reviewer",
      owned: false,
      can_manage: false,
      eligible: true,
    });
    const payload = streamlinedPending({
      eligibility: ELIGIBLE,
      estimates: ESTIMATES,
      bots: [sharedBot],
      selected: ["bot-shared"],
    });
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(payload.app.installation)),
      setup: () => json(payload),
      post: (url) => {
        if (url.endsWith("/api/review-bots/quick-setup/verify")) {
          return json({ ok: true, models: ["deepseek-chat"], defaultModel: "deepseek-chat" });
        }
        if (url.endsWith("/api/review-bots/quick-setup")) {
          return json({
            id: "byok-created-1",
            name: "Created BYOK",
            readiness: { ready: true, reason: null },
            defaultChain: "deepseek/deepseek-chat",
          });
        }
        return json({}, 404);
      },
      patch: () => json(chainAnswer(["byok-created-1"])),
    });
    try {
      expect(selectedDraft(page)).toEqual(["bot-shared"]);
      expect(confirmButton(page)?.hasAttribute("disabled")).toBe(false);

      await page.click(page.node('[data-choice="byok"]'));
      expect(selectedDraft(page)).toEqual([]);
      expect(confirmButton(page)?.hasAttribute("disabled")).toBe(true);

      const keyInput = page.node('[data-slot="quick-setup-api-key"]') as HTMLInputElement | null;
      expect(keyInput).not.toBeNull();
      const setValue = Object.getOwnPropertyDescriptor(page.win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(keyInput, "sk-test-byok-reconcile");
        keyInput?.dispatchEvent(new page.win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await page.click(page.node('[data-slot="quick-setup-verify"]'));
      await page.click(page.node('[data-slot="quick-setup-create"]'));

      expect(selectedDraft(page)).toEqual(["byok-created-1"]);
      expect(confirmButton(page)?.hasAttribute("disabled")).toBe(false);
    } finally {
      await page.cleanup();
    }
  });

  test("QuickSetupPanel onReady replaces a pre-existing bot-shared draft with the created bot id", async () => {
    const sharedBot = { ...sharedReadyBot, id: "bot-shared" };
    const payload = streamlinedPending({
      eligibility: LOCKED_NEW_ACCOUNT,
      estimates: ESTIMATES,
      bots: [sharedBot],
      selected: ["bot-shared"],
    });
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(payload.app.installation)),
      setup: () => json(payload),
      post: (url) => {
        if (url.endsWith("/api/review-bots/quick-setup/verify")) {
          return json({ ok: true, models: ["deepseek-chat"], defaultModel: "deepseek-chat" });
        }
        if (url.endsWith("/api/review-bots/quick-setup")) {
          return json({
            id: "quick-bot-replace",
            name: "Replacement BYOK",
            readiness: { ready: true, reason: null },
            defaultChain: "deepseek/deepseek-chat",
          });
        }
        return json({}, 404);
      },
      patch: () => json(chainAnswer(["quick-bot-replace"])),
    });
    try {
      expect(page.node('[data-slot="quick-setup-api-key"]')).not.toBeNull();
      expect(selectedDraft(page)).toEqual(["bot-shared"]);

      const keyInput = page.node('[data-slot="quick-setup-api-key"]') as HTMLInputElement | null;
      expect(keyInput).not.toBeNull();
      const setValue = Object.getOwnPropertyDescriptor(page.win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(keyInput, "sk-test-quick-replace");
        keyInput?.dispatchEvent(new page.win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await page.click(page.node('[data-slot="quick-setup-verify"]'));
      await page.click(page.node('[data-slot="quick-setup-create"]'));

      expect(selectedDraft(page)).toEqual(["quick-bot-replace"]);
      expect(confirmButton(page)?.hasAttribute("disabled")).toBe(false);
    } finally {
      await page.cleanup();
    }
  });

  test("locked shared Bots cannot be added to draft, while owned Bots still can", async () => {
    const shared = { ...sharedReadyBot, eligible: false };
    const payload = servedSetup({
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
      }),
      can_manage: true,
      shared_bot_allowed: false,
      shared_bot_eligibility: LOCKED_NEW_ACCOUNT,
      review_estimates: ESTIMATES,
      selected_bot_ids: [],
      bots: [shared, readyChoice("owned-ready")],
    });
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(payload.app.installation)),
      setup: () => json(payload),
    });
    try {
      expect(page.button(t("en", "apps.chain.addNamed", { bot: shared.name }))).toBeUndefined();
      await page.click(page.button(t("en", "apps.chain.addNamed", { bot: "owned-ready" })));
      expect(selectedDraft(page)).toEqual(["owned-ready"]);
      expect(confirmButton(page)?.hasAttribute("disabled")).toBe(false);
    } finally {
      await page.cleanup();
    }
  });

  test("QuickSetupPanel advanced entry opens FlowBotConfigurator in place", async () => {
    const payload = streamlinedPending({
      eligibility: LOCKED_NEW_ACCOUNT,
      estimates: null,
      bots: [unreadyChoice("draft-bot", "provider_configuration_missing")],
      selected: [],
    });
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(payload.app.installation)),
      setup: () => json(payload),
      bot: () =>
        json({
          can_manage: true,
          archived: false,
          owned: true,
          app: {
            id: "draft-bot",
            name: "draft-bot",
            github_app_id: null,
            status: "active",
            scope: "owned",
            sandbox_image_id: "omp",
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
          model_chain: "gpt-4o",
          model_roles: {},
          model_chains: [],
          custom_providers: [],
          configured_providers: [],
          provider_catalog_version: "catalog-1",
          provider_eligibility: {},
          model_role_ids: [],
          custom_provider_api_ids: [],
          sandbox_images: [{ id: "omp", enabled: true }],
        }),
      models: () => json({ groups: [{ provider: "openai", source: "verified", selectors: ["gpt-4o"] }] }),
    });
    try {
      await page.click(page.node('[data-slot="quick-setup-advanced"]'));
      await page.settle();
      expect(page.node('[data-slot="install-configure"]')?.getAttribute("data-bot-id")).toBe("draft-bot");
      expect(page.win.location.pathname).toBe(`/dashboard/${WORKSPACE_REF}/apps`);
    } finally {
      await page.cleanup();
    }
  });

  const fillQuickSetupField = async (
    page: ChainEditorDriver & { settle: () => Promise<void> },
    selector: string,
    value: string,
  ): Promise<void> => {
    const field = page.node(selector) as unknown as HTMLInputElement | HTMLSelectElement | null;
    expect(field).not.toBeNull();
    if (field === null) return;
    const proto =
      field.tagName === "SELECT" ? page.win.HTMLSelectElement : page.win.HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set;
    await act(async () => {
      setter?.call(field, value);
      field.dispatchEvent(
        new page.win.Event(
          field.tagName === "SELECT" ? "change" : "input",
          { bubbles: true },
        ) as unknown as Event,
      );
    });
    await page.settle();
  };

  test("Quick Setup retains key, Base URL, provider and verified models across card toggles and resets on another App", async () => {
    const payload = streamlinedPending({
      eligibility: ELIGIBLE,
      estimates: ESTIMATES,
      bots: [sharedReadyBot],
      selected: [],
    });
    const otherAppPayload = {
      ...payload,
      app: { ...payload.app, id: "app-row-other", github_app_id: 7777 },
    };
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(payload.app.installation)),
      setup: (url) => json(url.includes("/api/apps/7777/") ? otherAppPayload : payload),
      post: (url) =>
        url.endsWith("/api/review-bots/quick-setup/verify")
          ? json({ ok: true, models: ["model-alpha", "model-beta"], defaultModel: "model-beta" })
          : json({}, 404),
    });
    try {
      expect(page.node('[data-choice="shared"]')?.getAttribute("aria-checked")).toBe("true");
      expect(page.node('[data-slot="quick-setup-api-key"]')).toBeNull();

      await page.click(page.node('[data-choice="byok"]'));
      await page.click(page.node('[data-slot="quick-setup-provider"][data-provider="custom"]'));
      await fillQuickSetupField(page, '[data-slot="quick-setup-base-url"]', "https://custom.example.test/v1");
      await fillQuickSetupField(page, '[data-slot="quick-setup-api-key"]', "sk-card-toggle-key");
      await page.click(page.node('[data-slot="quick-setup-verify"]'));
      expect((page.node('[data-slot="quick-setup-models"]') as unknown as HTMLSelectElement).value).toBe("model-beta");
      await fillQuickSetupField(page, '[data-slot="quick-setup-models"]', "model-alpha");

      await page.click(page.node('[data-choice="shared"]'));
      expect(page.node('[data-slot="quick-setup-api-key"]')).toBeNull();
      await page.click(page.node('[data-choice="byok"]'));

      expect((page.node('[data-slot="quick-setup-api-key"]') as unknown as HTMLInputElement).value).toBe(
        "sk-card-toggle-key",
      );
      expect((page.node('[data-slot="quick-setup-base-url"]') as unknown as HTMLInputElement).value).toBe(
        "https://custom.example.test/v1",
      );
      expect(
        page.node('[data-slot="quick-setup-provider"][data-provider="custom"]')?.getAttribute("aria-pressed"),
      ).toBe("true");
      const models = page.node('[data-slot="quick-setup-models"]') as unknown as HTMLSelectElement;
      expect(models.value).toBe("model-alpha");
      expect([...models.querySelectorAll("option")].map((option) => option.getAttribute("value"))).toEqual([
        "model-alpha",
        "model-beta",
      ]);

      await page.navigate(`/dashboard/${WORKSPACE_REF}/apps?install=7777`);
      await page.click(page.node('[data-choice="byok"]'));
      const otherKey = page.node('[data-slot="quick-setup-api-key"]') as HTMLInputElement | null;
      expect(otherKey?.value).toBe("");
      expect(page.node('[data-slot="quick-setup-models"]')).toBeNull();
    } finally {
      await page.cleanup();
    }
  });

  test("Use existing then reopening the new-Bot form after create keeps form state and the created Bot", async () => {
    const ownedExisting = readyChoice("own-ready", { name: "Existing Owned" });
    const createdBot = readyChoice("created-quick-1", { name: "Created Quick" });
    const initialPayload = streamlinedPending({
      eligibility: LOCKED_NEW_ACCOUNT,
      estimates: ESTIMATES,
      bots: [ownedExisting],
      selected: ["own-ready"],
    });
    let setupReads = 0;
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(initialPayload.app.installation)),
      setup: () => {
        setupReads += 1;
        return json(
          setupReads === 1
            ? initialPayload
            : { ...initialPayload, bots: [createdBot, ownedExisting] },
        );
      },
      post: (url) => {
        if (url.endsWith("/api/review-bots/quick-setup/verify")) {
          return json({ ok: true, models: ["m-alpha", "m-beta"], defaultModel: "m-alpha" });
        }
        if (url.endsWith("/api/review-bots/quick-setup")) {
          return json({
            id: createdBot.id,
            name: createdBot.name,
            readiness: { ready: true, reason: null },
            defaultChain: "openai/m-beta",
          });
        }
        return json({}, 404);
      },
    });
    try {
      await page.click(page.node('[data-slot="toggle-new-byok-form"]'));
      await fillQuickSetupField(page, '[data-slot="quick-setup-api-key"]', "sk-create-reopen-key");
      await page.click(page.node('[data-slot="quick-setup-verify"]'));
      await fillQuickSetupField(page, '[data-slot="quick-setup-models"]', "m-beta");
      await page.click(page.node('[data-slot="quick-setup-create"]'));

      expect(selectedDraft(page)).toEqual(["created-quick-1"]);
      expect((page.node('[data-slot="quick-setup-api-key"]') as unknown as HTMLInputElement).value).toBe(
        "sk-create-reopen-key",
      );

      await page.click(page.node('[data-slot="use-existing-byok"]'));
      expect(page.node('[data-slot="quick-setup-api-key"]')).toBeNull();
      expect(selectedDraft(page)).toEqual(["created-quick-1"]);

      await page.click(page.node('[data-slot="toggle-new-byok-form"]'));
      expect((page.node('[data-slot="quick-setup-api-key"]') as unknown as HTMLInputElement).value).toBe(
        "sk-create-reopen-key",
      );
      expect((page.node('[data-slot="quick-setup-models"]') as unknown as HTMLSelectElement).value).toBe("m-beta");
      expect((page.node('[data-slot="quick-setup-create"]') as unknown as HTMLButtonElement).disabled).toBe(true);
      expect(selectedDraft(page)).toEqual(["created-quick-1"]);
      expect(
        page.stub.sent.find((request) => request.url.endsWith("/api/review-bots/quick-setup"))?.body,
      ).toEqual({ providerId: "openai", apiKey: "sk-create-reopen-key", modelId: "m-beta" });
    } finally {
      await page.cleanup();
    }
  });

  test("in-card Use existing keeps chip-added draft rows when the BYOK Bot is already selected", async () => {
    const existingBot = readyChoice("own-ready", { name: "Existing Owned" });
    const spareBot = readyChoice("spare-ready", { name: "Spare Ready" });
    const payload = streamlinedPending({
      eligibility: LOCKED_NEW_ACCOUNT,
      estimates: ESTIMATES,
      bots: [existingBot, spareBot, sharedReadyBot],
      selected: ["own-ready"],
    });
    const page = await mountFlow(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, {
      list: () => json(listPayload(payload.app.installation)),
      setup: () => json(payload),
    });
    try {
      expect(selectedDraft(page)).toEqual(["own-ready"]);
      await page.click(page.node('[data-slot="use-existing-byok"]'));
      expect(selectedDraft(page)).toEqual(["own-ready"]);

      await page.click(page.button(t("en", "apps.chain.addNamed", { bot: spareBot.name })));
      expect(selectedDraft(page)).toEqual(["own-ready", "spare-ready"]);

      await page.click(page.node('[data-slot="use-existing-byok"]'));
      expect(selectedDraft(page)).toEqual(["own-ready", "spare-ready"]);
      expect(page.node('[data-slot="use-existing-byok"]')?.textContent).toBe(
        t("en", "onboarding.selectedLabel"),
      );
    } finally {
      await page.cleanup();
    }
  });
});

describe("CP2 memo-002 installation flow parity", () => {
  const ELIGIBLE_SHARED: SharedBotEligibility = {
    allowed: true,
    reason: "eligible",
    minGithubAgeDays: 30,
    currentAccountAgeDays: 90,
    remainingDays: 0,
  };
  const ESTIMATES: ReviewEstimates = {
    byokRateBps: 800,
    shared: {
      quick: { costMicros: 500_000, reviews: 20 },
      standard: { costMicros: 1_000_000, reviews: 10 },
      deep: { costMicros: 4_000_000, reviews: 2 },
    },
    byok: {
      quick: { costMicros: 40_000, reviews: 250 },
      standard: { costMicros: 80_000, reviews: 125 },
      deep: { costMicros: 320_000, reviews: 31 },
    },
  };
  const MEMBER_SHARED = readyChoice("official-shared", {
    name: "Official Shared",
    owned: false,
    can_manage: false,
    eligible: false,
  });

  const memberStreamlinedRaw = () => ({
    app: card({
      installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
    }),
    can_manage: false,
    connect_available: false,
    legacy_bind_available: false,
    shared_bot_allowed: true,
    shared_bot_eligibility: ELIGIBLE_SHARED,
    review_estimates: ESTIMATES,
    selected_bot_ids: [],
    bots: [MEMBER_SHARED],
  });

  const renderView = (
    payload: AppInstallationSetupPayload,
    draft: string[],
    extra: { planId?: string | null; deploymentMode?: "self-hosted" | "saas" } = {},
  ): string =>
    withLocation(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, () =>
      renderToStaticMarkup(
        createElement(InstallationFlowView, {
          locale: "en",
          payload,
          draft,
          busy: false,
          notice: null,
          planId: extra.planId,
          deploymentMode: extra.deploymentMode,
          onAdd: () => {},
          onRemove: () => {},
          onMove: () => {},
          onConfigure: () => {},
          onConfirm: () => {},
          onRetryRead: () => {},
          onClose: () => {},
        }),
      ),
    );

  async function mountController(
    raw: Record<string, unknown>,
    boot: SpaBoot,
    basePath = `/dashboard/${WORKSPACE_REF}`,
  ) {
    const { win, cleanup } = installDom(
      `http://localhost${basePath}/apps?install=${GITHUB_ID}`,
    );
    Object.assign(win, { __BOOT__: boot });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("/installation-setup")) return Response.json(raw);
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    return {
      container,
      close: async () => {
        await act(async () => root.unmount());
        cleanup();
        globalThis.fetch = realFetch;
      },
      mount: async () => {
        await act(async () =>
          root.render(
            createElement(AppInstallationFlow, {
              locale: "en",
              base: basePath,
              githubAppId: GITHUB_ID,
              onClose: () => {},
              onInstalled: () => {},
            }),
          ),
        );
        for (let flush = 0; flush < 8; flush += 1) await act(async () => {});
      },
    };
  }

  test("free-honest-hint renders only for plan free in InstallationFlowView", async () => {
    const payload = servedSetup({
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 1 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      shared_bot_eligibility: ELIGIBLE_SHARED,
      review_estimates: ESTIMATES,
      selected_bot_ids: ["ready-bot"],
      bots: [readyChoice("ready-bot")],
    });
    for (const extra of [
      { planId: "free" as const, deploymentMode: "saas" as const, show: true },
      { planId: "pro" as const, deploymentMode: "saas" as const, show: false },
      { planId: "unlimited" as const, deploymentMode: "saas" as const, show: false },
      { planId: null, deploymentMode: "self-hosted" as const, show: false },
    ]) {
      const html = renderView(payload, ["ready-bot"], extra);
      await withMarkup(html, (container) => {
        expect(container.querySelector('[data-slot="free-honest-hint"]') !== null).toBe(extra.show);
      });
    }
  });

  test("InstallationFlowView passes spendable_credit_micros through to BotCompareCards and never prints 9.60", async () => {
    const payload = servedSetup({
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 1 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      shared_bot_eligibility: ELIGIBLE_SHARED,
      review_estimates: {
        byokRateBps: 800,
        shared: {
          quick: { costMicros: 300_000, reviews: 33 },
          standard: { costMicros: 600_000, reviews: 16 },
          deep: { costMicros: 2_400_000, reviews: 4 },
        },
        byok: {
          quick: { costMicros: 40_000, reviews: 250 },
          standard: { costMicros: 80_000, reviews: 125 },
          deep: { costMicros: 320_000, reviews: 31 },
        },
      },
      spendable_credit_micros: 10_000_000,
      selected_bot_ids: ["ready-bot"],
      bots: [readyChoice("ready-bot")],
    });
    const html = renderView(payload, ["ready-bot"], { planId: "free", deploymentMode: "saas" });
    await withMarkup(html, (container) => {
      expect(container.querySelector('[data-choice="shared"] [data-variant="card"]')?.textContent).toContain(
        "10.00 Credits",
      );
      expect(container.querySelector('[data-choice="byok"] [data-variant="card"]')?.textContent).toContain(
        "10.00 Credits",
      );
      expect(container.querySelector('[data-slot="free-honest-hint"]')?.textContent).toBe(
        t("en", "onboarding.freeSharedCreditsHint", { credits: "10.00", shared: 16 }),
      );
      expect(container.textContent).not.toContain("9.60");
    });
  });

  test("AppInstallationFlow controller passes boot plan so Pro/self-hosted show no Free hint", async () => {
    const raw = {
      ...memberStreamlinedRaw(),
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 1 },
      }),
      can_manage: true,
      selected_bot_ids: ["official-shared"],
      bots: [{ ...MEMBER_SHARED, eligible: true, can_manage: false }],
    };
    for (const testCase of [
      {
        boot: {
          ...BOOT,
          deploymentMode: "saas" as const,
          memberships: [
            { id: WORKSPACE_ID, slug: WORKSPACE_REF, name: "Acme", role: "owner" as const, plan: "Free", planId: "free" },
          ],
        },
        show: true,
      },
      {
        boot: {
          ...BOOT,
          deploymentMode: "saas" as const,
          memberships: [
            { id: WORKSPACE_ID, slug: WORKSPACE_REF, name: "Acme", role: "owner" as const, plan: "Pro", planId: "pro" },
          ],
        },
        show: false,
      },
      {
        boot: { ...BOOT, deploymentMode: "self-hosted" as const, memberships: [] },
        show: false,
      },
    ]) {
      const page = await mountController(raw, testCase.boot);
      try {
        await page.mount();
        expect(page.container.querySelector('[data-slot="free-honest-hint"]') !== null).toBe(testCase.show);
      } finally {
        await page.close();
      }
    }
  });

  test("self-hosted and Unlimited legacy branches render no Free/Pro upgrade callout", async () => {
    const legacyLocked = servedSetup({
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
      }),
      can_manage: true,
      shared_bot_allowed: false,
      selected_bot_ids: [],
      bots: [],
    });
    for (const extra of [
      { deploymentMode: "self-hosted" as const, planId: null },
      { deploymentMode: "saas" as const, planId: "unlimited" },
    ]) {
      const html = renderView(legacyLocked, [], extra);
      expect(html).not.toContain('data-slot="install-free-callout"');
      expect(html).not.toContain(t("en", "bots.sharedFree.body"));
      expect(html).not.toContain(t("en", "bots.sharedFree.upgradeAction"));
    }
    // Control: legacy Free keeps the callout.
    expect(renderView(legacyLocked, [], { deploymentMode: "saas", planId: "free" })).toContain(
      'data-slot="install-free-callout"',
    );
  });

  test("self-hosted streamlined flow mounts own-Bot card only even with shared_bot_allowed and shared rows", async () => {
    const shElig: SharedBotEligibility = {
      allowed: true,
      reason: "not_in_plan",
      minGithubAgeDays: 0,
      currentAccountAgeDays: null,
      remainingDays: null,
    };
    const sharedReadyBot = readyChoice("official-shared", {
      name: "Official Shared",
      owned: false,
      can_manage: false,
      eligible: true,
    });
    const unreadyOwn = readyChoice("own-unready", {
      name: "own-unready",
      readiness: { ready: false, reason: "provider_configuration_missing" },
    });
    const payload = servedSetup({
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      shared_bot_eligibility: shElig,
      review_estimates: null,
      selected_bot_ids: [],
      bots: [sharedReadyBot, unreadyOwn],
    });
    const renderSh = (canManage: boolean, draft: string[]) =>
      renderToStaticMarkup(
        createElement(InstallationFlowView, {
          locale: "en",
          payload: { ...payload, can_manage: canManage },
          base: `/dashboard/${WORKSPACE_REF}`,
          deploymentMode: "self-hosted",
          planId: null,
          draft,
          busy: false,
          notice: null,
          onAdd: () => {},
          onRemove: () => {},
          onMove: () => {},
          onConfigure: () => {},
          onConfirm: () => {},
          onRetryRead: () => {},
          onClose: () => {},
        }),
      );
    const html = withLocation(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, () => renderSh(true, []));
    await withMarkup(html, (container) => {
      expect(container.querySelector('[data-slot="install-bot-choice"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="install-create-bot"]')).toBeNull();
      expect(container.querySelector('[data-choice="shared"]')).toBeNull();
      expect(container.querySelector('[data-choice="byok"]')?.getAttribute("aria-checked")).toBe("true");
      expect(container.textContent).toContain("Own Bot (API Key)");
      expect(container.querySelector('[data-slot="quick-setup-api-key"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="review-estimate-strip"]')).toBeNull();
      expect(container.querySelector('[data-slot="byok-advantage-badge"]')).toBeNull();
      expect(container.querySelector('[data-slot="free-honest-hint"]')).toBeNull();
      expect(container.querySelector('[data-slot="install-free-callout"]')).toBeNull();
      // The ready shared row is never offered in the add list either.
      expect(container.querySelector('[data-slot="install-add-bots"]')).toBeNull();
      expect(container.textContent).not.toContain("Credits");
      expect(container.textContent).not.toContain(t("en", "apps.installFlow.streamlinedHint"));
      const confirm = [...container.querySelectorAll("button")].find(
        (b) => b.textContent === t("en", "apps.installFlow.confirm"),
      );
      expect(confirm?.hasAttribute("disabled")).toBe(true);
    });

    // Even if a shared id is passed in the draft, self-hosted Confirm stays closed.
    const sharedDraftHtml = withLocation(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, () =>
      renderSh(true, [sharedReadyBot.id]),
    );
    await withMarkup(sharedDraftHtml, (container) => {
      const confirm = [...container.querySelectorAll("button")].find(
        (b) => b.textContent === t("en", "apps.installFlow.confirm"),
      );
      expect(confirm?.hasAttribute("disabled")).toBe(true);
    });

    // Member read-only face stays read-only.
    const memberHtml = withLocation(`/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`, () =>
      renderSh(false, []),
    );
    await withMarkup(memberHtml, (container) => {
      expect(container.querySelector('[data-choice="shared"]')).toBeNull();
      expect(container.querySelector('[data-choice="byok"]')?.getAttribute("aria-disabled")).toBe("true");
      expect(container.querySelector('[data-slot="install-member"]')).not.toBeNull();
      expect(
        [...container.querySelectorAll("button")].some((b) => b.textContent === t("en", "apps.installFlow.confirm")),
      ).toBe(false);
    });
  });

  test("self-hosted existing ready Bot row is Selected, collapses the new-Bot form, and shows no duplicate add chip", async () => {
    const shElig: SharedBotEligibility = {
      allowed: true,
      reason: "not_in_plan",
      minGithubAgeDays: 0,
      currentAccountAgeDays: null,
      remainingDays: null,
    };
    const sharedBot = readyChoice("shared-row", {
      name: "Official Shared",
      owned: false,
      can_manage: false,
      eligible: true,
    });
    const ownedBot = readyChoice("own-ready", { name: "Studio Bot" });
    const raw = {
      ...memberStreamlinedRaw(),
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      shared_bot_eligibility: shElig,
      review_estimates: null,
      selected_bot_ids: [],
      bots: [sharedBot, ownedBot],
    };
    const boot: SpaBoot = { ...BOOT, deploymentMode: "self-hosted", memberships: [] };
    const { win, cleanup } = installDom(`http://localhost/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`);
    Object.assign(win, { __BOOT__: boot });
    const stub = stubFetch({ setup: () => json(raw) });
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async () => {
      for (let flush = 0; flush < 8; flush += 1) await act(async () => {});
    };
    const clickNode = async (node: unknown) => {
      await act(async () => {
        (node as { dispatchEvent?: (event: unknown) => unknown } | null)?.dispatchEvent?.(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      await settle();
    };
    const useButton = () => container.querySelector('[data-slot="use-existing-byok"]') as unknown as HTMLButtonElement | null;
    const toggle = () =>
      container.querySelector('[data-slot="toggle-new-byok-form"]') as unknown as HTMLButtonElement | null;
    try {
      await act(async () =>
        root.render(
          createElement(AppInstallationFlow, {
            locale: "en",
            base: `/dashboard/${WORKSPACE_REF}`,
            githubAppId: GITHUB_ID,
            onClose: () => {},
            onInstalled: () => {},
          }),
        ),
      );
      await settle();
      expect(container.querySelector('[data-slot="existing-byok-row"]')).not.toBeNull();
      expect(useButton()?.textContent).toBe(t("en", "onboarding.selectedLabel"));
      expect(toggle()?.textContent).toBe(t("en", "onboarding.createNewByok"));
      expect(container.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();
      expect(container.querySelector('[data-slot="install-add-bots"]')).toBeNull();
      const draftIds = () =>
        [...container.querySelectorAll('[data-slot="install-draft-row"]')].map((row) => row.getAttribute("data-bot-id"));
      expect(draftIds()).toEqual(["own-ready"]);

      await clickNode(toggle());
      expect(container.querySelector('[data-slot="quick-setup-api-key"]')).not.toBeNull();
      expect(useButton()?.textContent).toBe(t("en", "onboarding.useExistingByok"));

      await clickNode(useButton());
      expect(container.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();
      expect(useButton()?.textContent).toBe(t("en", "onboarding.selectedLabel"));
      expect(draftIds()).toEqual(["own-ready"]);
    } finally {
      await act(async () => root.unmount());
      stub.restore();
      cleanup();
    }
  });

  test("SaaS free existing ready Bot row matches self-hosted parity: Selected, collapsed Quick Setup, deselects while creating", async () => {
    const freeBoot: SpaBoot = {
      ...BOOT,
      deploymentMode: "saas",
      memberships: [
        { id: WORKSPACE_ID, slug: WORKSPACE_REF, name: "Acme", role: "owner", plan: "Free", planId: "free" },
      ],
    };
    const sharedBot = readyChoice("official-shared", {
      name: "Official Shared",
      owned: false,
      can_manage: false,
      eligible: true,
    });
    const ownedBot = readyChoice("own-ready", { name: "Studio Bot" });
    const raw = {
      ...memberStreamlinedRaw(),
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      shared_bot_eligibility: ELIGIBLE_SHARED,
      review_estimates: ESTIMATES,
      selected_bot_ids: [],
      bots: [sharedBot, ownedBot],
    };
    const { win, cleanup } = installDom(`http://localhost/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`);
    Object.assign(win, { __BOOT__: freeBoot });
    const stub = stubFetch({ setup: () => json(raw) });
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async () => {
      for (let flush = 0; flush < 8; flush += 1) await act(async () => {});
    };
    const clickNode = async (node: unknown) => {
      await act(async () => {
        (node as { dispatchEvent?: (event: unknown) => unknown } | null)?.dispatchEvent?.(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      await settle();
    };
    const useButton = () =>
      container.querySelector('[data-slot="use-existing-byok"]') as unknown as HTMLButtonElement | null;
    const toggle = () =>
      container.querySelector('[data-slot="toggle-new-byok-form"]') as unknown as HTMLButtonElement | null;
    try {
      await act(async () =>
        root.render(
          createElement(AppInstallationFlow, {
            locale: "en",
            base: `/dashboard/${WORKSPACE_REF}`,
            githubAppId: GITHUB_ID,
            onClose: () => {},
            onInstalled: () => {},
          }),
        ),
      );
      await settle();
      expect(container.querySelector('[data-choice="shared"]')?.getAttribute("aria-checked")).toBe("true");
      expect(container.querySelector('[data-slot="existing-byok-row"]')).toBeNull();
      expect(container.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();

      await clickNode(container.querySelector('[data-choice="byok"]'));
      expect(container.querySelector('[data-slot="existing-byok-row"]')).not.toBeNull();
      expect(useButton()?.textContent).toBe(t("en", "onboarding.selectedLabel"));
      expect(toggle()?.textContent).toBe(t("en", "onboarding.createNewByok"));
      expect(container.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();
      const draftIds = () =>
        [...container.querySelectorAll('[data-slot="install-draft-row"]')].map((row) => row.getAttribute("data-bot-id"));
      expect(draftIds()).toEqual(["own-ready"]);

      await clickNode(toggle());
      expect(container.querySelector('[data-slot="quick-setup-api-key"]')).not.toBeNull();
      expect(useButton()?.textContent).toBe(t("en", "onboarding.useExistingByok"));

      await clickNode(useButton());
      expect(container.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();
      expect(useButton()?.textContent).toBe(t("en", "onboarding.selectedLabel"));
      expect(draftIds()).toEqual(["own-ready"]);
    } finally {
      await act(async () => root.unmount());
      stub.restore();
      cleanup();
    }
  });

  test("SaaS locked shared mount with a ready owned Bot selects it in the draft by default", async () => {
    const lockedElig: SharedBotEligibility = {
      allowed: false,
      reason: "account_too_new",
      minGithubAgeDays: 30,
      currentAccountAgeDays: 25,
      remainingDays: 5,
    };
    const sharedBot = readyChoice("official-shared", {
      name: "Official Shared",
      owned: false,
      can_manage: false,
      eligible: false,
    });
    const ownedBot = readyChoice("own-ready", { name: "Studio Bot" });
    const raw = {
      ...memberStreamlinedRaw(),
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
      }),
      can_manage: true,
      shared_bot_allowed: false,
      shared_bot_eligibility: lockedElig,
      review_estimates: ESTIMATES,
      selected_bot_ids: [],
      bots: [sharedBot, ownedBot],
    };
    const { win, cleanup } = installDom(`http://localhost/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`);
    Object.assign(win, { __BOOT__: BOOT });
    const stub = stubFetch({ setup: () => json(raw) });
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () =>
        root.render(
          createElement(AppInstallationFlow, {
            locale: "en",
            base: `/dashboard/${WORKSPACE_REF}`,
            githubAppId: GITHUB_ID,
            onClose: () => {},
            onInstalled: () => {},
          }),
        ),
      );
      for (let flush = 0; flush < 8; flush += 1) await act(async () => {});
      expect(container.querySelector('[data-choice="byok"]')?.getAttribute("aria-checked")).toBe("true");
      expect(container.querySelector('[data-slot="use-existing-byok"]')?.textContent).toBe(
        t("en", "onboarding.selectedLabel"),
      );
      expect(container.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();
      const draftIds = [...container.querySelectorAll('[data-slot="install-draft-row"]')].map(
        (row) => row.getAttribute("data-bot-id"),
      );
      expect(draftIds).toEqual(["own-ready"]);
      const confirm = [...container.querySelectorAll("button")].find(
        (b) => b.textContent === t("en", "apps.installFlow.confirm"),
      );
      expect(confirm?.hasAttribute("disabled")).toBe(false);
    } finally {
      await act(async () => root.unmount());
      stub.restore();
      cleanup();
    }
  });

  test("planId derivation fails closed for an unmatched addressed workspace ref (view and controller)", async () => {
    const freeBoot: SpaBoot = {
      ...BOOT,
      deploymentMode: "saas",
      workspaceRef: WORKSPACE_REF,
      memberships: [
        { id: WORKSPACE_ID, slug: WORKSPACE_REF, name: "Acme", role: "owner", plan: "Free", planId: "free" },
      ],
    };
    const payload = servedSetup({
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 1 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      shared_bot_eligibility: ELIGIBLE_SHARED,
      review_estimates: ESTIMATES,
      selected_bot_ids: ["ready-bot"],
      bots: [readyChoice("ready-bot")],
    });
    const { win, cleanup } = installDom(`http://localhost/dashboard/other-ws/apps?install=${GITHUB_ID}`);
    Object.assign(win, { __BOOT__: freeBoot });
    try {
      const unmatched = renderToStaticMarkup(
        createElement(InstallationFlowView, {
          locale: "en",
          base: "/dashboard/other-ws",
          deploymentMode: "saas",
          payload,
          draft: ["ready-bot"],
          busy: false,
          notice: null,
          onAdd: () => {},
          onRemove: () => {},
          onMove: () => {},
          onConfigure: () => {},
          onConfirm: () => {},
          onRetryRead: () => {},
          onClose: () => {},
        }),
      );
      expect(unmatched).not.toContain('data-slot="free-honest-hint"');

      const matched = renderToStaticMarkup(
        createElement(InstallationFlowView, {
          locale: "en",
          base: `/dashboard/${WORKSPACE_REF}`,
          deploymentMode: "saas",
          payload,
          draft: ["ready-bot"],
          busy: false,
          notice: null,
          onAdd: () => {},
          onRemove: () => {},
          onMove: () => {},
          onConfigure: () => {},
          onConfirm: () => {},
          onRetryRead: () => {},
          onClose: () => {},
        }),
      );
      expect(matched).toContain('data-slot="free-honest-hint"');
    } finally {
      cleanup();
    }

    const raw = {
      ...memberStreamlinedRaw(),
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 1 },
      }),
      can_manage: true,
      selected_bot_ids: ["ready-bot"],
      bots: [readyChoice("ready-bot")],
    };
    const controllerUnmatched = await mountController(raw, freeBoot, "/dashboard/other-ws");
    try {
      await controllerUnmatched.mount();
      expect(controllerUnmatched.container.querySelector('[data-slot="free-honest-hint"]')).toBeNull();
    } finally {
      await controllerUnmatched.close();
    }
    const controllerMatched = await mountController(raw, freeBoot);
    try {
      await controllerMatched.mount();
      expect(controllerMatched.container.querySelector('[data-slot="free-honest-hint"]')).not.toBeNull();
    } finally {
      await controllerMatched.close();
    }
  });

  test("self-hosted controller creates a Quick Setup Bot and Confirms its id without billing reads", async () => {
    const shElig: SharedBotEligibility = {
      allowed: true,
      reason: "not_in_plan",
      minGithubAgeDays: 0,
      currentAccountAgeDays: null,
      remainingDays: null,
    };
    const sharedBot = readyChoice("shared-row", {
      name: "Official Shared",
      owned: false,
      can_manage: false,
      eligible: true,
    });
    const raw = {
      ...memberStreamlinedRaw(),
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      shared_bot_eligibility: shElig,
      review_estimates: null,
      selected_bot_ids: [],
      bots: [sharedBot],
    };
    const boot: SpaBoot = { ...BOOT, deploymentMode: "self-hosted", memberships: [] };
    const { win, cleanup } = installDom(`http://localhost/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`);
    Object.assign(win, { __BOOT__: boot });
    let patchBody: unknown = null;
    let installed = false;
    const stub = stubFetch({
      setup: () => json(raw),
      post: (url) =>
        url.endsWith("/quick-setup/verify")
          ? json({ ok: true, models: ["model-alpha"], defaultModel: "model-alpha" })
          : json({
              id: "bot-quick-sh",
              name: "Self-hosted Quick Bot",
              readiness: { ready: true, reason: null },
              defaultChain: "model-alpha",
            }),
      patch: (_url, body) => {
        patchBody = body;
        return json(chainAnswer(["bot-quick-sh"]));
      },
    });
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async () => {
      for (let flush = 0; flush < 8; flush += 1) await act(async () => {});
    };
    const clickNode = async (node: unknown) => {
      await act(async () => {
        (node as { dispatchEvent?: (event: unknown) => unknown } | null)?.dispatchEvent?.(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      await settle();
    };
    try {
      await act(async () =>
        root.render(
          createElement(AppInstallationFlow, {
            locale: "en",
            base: `/dashboard/${WORKSPACE_REF}`,
            githubAppId: GITHUB_ID,
            onClose: () => {},
            onInstalled: () => {
              installed = true;
            },
          }),
        ),
      );
      await settle();
      expect(container.querySelector('[data-choice="shared"]')).toBeNull();
      expect(container.querySelector('[data-choice="byok"]')?.getAttribute("aria-checked")).toBe("true");

      const input = container.querySelector('input[data-slot="quick-setup-api-key"]') as unknown as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setter?.call(input, "sk-selfhosted-key");
        input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await clickNode(container.querySelector('button[data-slot="quick-setup-verify"]'));
      await clickNode(container.querySelector('button[data-slot="quick-setup-create"]'));

      const draftIds = [...container.querySelectorAll('[data-slot="install-draft-row"]')].map((row) =>
        row.getAttribute("data-bot-id"),
      );
      expect(draftIds).toEqual(["bot-quick-sh"]);
      const confirm = [...container.querySelectorAll("button")].find(
        (b) => b.textContent === t("en", "apps.installFlow.confirm"),
      ) as HTMLButtonElement | undefined;
      expect(confirm?.disabled).toBe(false);
      await clickNode(confirm);
      expect(patchBody).toEqual({ botIds: ["bot-quick-sh"], confirmInstallation: true });
      expect(installed).toBe(true);
      expect(stub.sent.every((req) => !req.url.includes("/api/billing"))).toBe(true);
    } finally {
      await act(async () => root.unmount());
      stub.restore();
      cleanup();
    }
  });

  test("self-hosted applyReadiness joins only newly-ready owned ids into the draft and Confirm", async () => {
    const shElig: SharedBotEligibility = {
      allowed: true,
      reason: "not_in_plan",
      minGithubAgeDays: 0,
      currentAccountAgeDays: null,
      remainingDays: null,
    };
    const sharedFields = { owned: false, can_manage: false, eligible: true };
    const before = {
      ...memberStreamlinedRaw(),
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      shared_bot_eligibility: shElig,
      review_estimates: null,
      selected_bot_ids: [],
      bots: [
        unreadyChoice("own-new", "provider_configuration_missing"),
        { ...unreadyChoice("shared-new", "unavailable"), ...sharedFields },
      ],
    };
    const after = {
      ...before,
      bots: [readyChoice("own-new"), readyChoice("shared-new", sharedFields)],
    };
    const boot: SpaBoot = { ...BOOT, deploymentMode: "self-hosted", memberships: [] };
    const { win, cleanup } = installDom(`http://localhost/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`);
    Object.assign(win, { __BOOT__: boot });
    let setupReads = 0;
    let patchBody: unknown = null;
    const stub = stubFetch({
      setup: () => json(setupReads++ === 0 ? before : after),
      patch: (_url, body) => {
        patchBody = body;
        return json(chainAnswer(["own-new"]));
      },
    });
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async () => {
      for (let flush = 0; flush < 8; flush += 1) await act(async () => {});
    };
    const clickNode = async (node: unknown) => {
      await act(async () => {
        (node as { dispatchEvent?: (event: unknown) => unknown } | null)?.dispatchEvent?.(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      await settle();
    };
    const draftIds = () =>
      [...container.querySelectorAll('[data-slot="install-draft-row"]')].map((row) =>
        row.getAttribute("data-bot-id"),
      );
    try {
      await act(async () =>
        root.render(
          createElement(AppInstallationFlow, {
            locale: "en",
            base: `/dashboard/${WORKSPACE_REF}`,
            githubAppId: GITHUB_ID,
            onClose: () => {},
            onInstalled: () => {},
          }),
        ),
      );
      await settle();
      expect(draftIds()).toEqual([]);

      const refresh = [...container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === t("en", "apps.installFlow.refreshRead"),
      );
      expect(refresh).toBeDefined();
      await clickNode(refresh);
      expect(setupReads).toBe(2);
      // The shared Bot that became ready stays out; the owned ready Bot joins.
      expect(draftIds()).toEqual(["own-new"]);
      const confirm = [...container.querySelectorAll("button")].find(
        (b) => b.textContent === t("en", "apps.installFlow.confirm"),
      );
      expect((confirm as HTMLButtonElement | undefined)?.disabled).toBe(false);

      await clickNode(confirm);
      expect(patchBody).toEqual({ botIds: ["own-new"], confirmInstallation: true });
      expect(stub.sent.every((req) => !req.url.includes("/api/billing"))).toBe(true);
    } finally {
      await act(async () => root.unmount());
      stub.restore();
      cleanup();
    }
  });

  test("self-hosted confirm preserves hidden non-owned shared chain rows in original position", async () => {
    const shElig: SharedBotEligibility = {
      allowed: true,
      reason: "not_in_plan",
      minGithubAgeDays: 0,
      currentAccountAgeDays: null,
      remainingDays: null,
    };
    const sharedBot = readyChoice("shared-hidden", {
      name: "Official Shared",
      owned: false,
      can_manage: false,
      eligible: true,
    });
    const ownedBot = readyChoice("own-ready", {
      name: "Own Ready",
      owned: true,
      can_manage: true,
      eligible: true,
    });
    const raw = {
      ...memberStreamlinedRaw(),
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 2 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      shared_bot_eligibility: shElig,
      review_estimates: null,
      selected_bot_ids: ["shared-hidden", "own-ready"],
      bots: [sharedBot, ownedBot],
    };
    const boot: SpaBoot = { ...BOOT, deploymentMode: "self-hosted", memberships: [] };
    const { win, cleanup } = installDom(`http://localhost/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`);
    Object.assign(win, { __BOOT__: boot });
    const patchBodies: unknown[] = [];
    let installed = false;
    const makeChainResponse = (installation: AppInstallation) => ({
      saved: true,
      refresh_needed: false,
      chain: [
        {
          position: 1,
          bot_id: "shared-hidden",
          name: "Official Shared",
          description: null,
          provider_workspace: "Official",
          owned: false,
          available: true,
          scope: "shared" as const,
          multiplier: 1,
          month_used_rp: 0,
          effective_monthly_rp: null,
          archived: false,
          default_chain: null,
          runtime: "omp",
        },
        {
          position: 2,
          bot_id: "own-ready",
          name: "Own Ready",
          description: null,
          provider_workspace: "Acme",
          owned: true,
          available: true,
          scope: "owned" as const,
          multiplier: 1,
          month_used_rp: 0,
          effective_monthly_rp: null,
          archived: false,
          default_chain: null,
          runtime: "omp",
        },
      ],
      installation,
    });
    const pendingInstall: AppInstallation = {
      state: "pending",
      next_step: "bots",
      confirmed: false,
      ready_bot_count: 2,
    };
    const installedState: AppInstallation = {
      state: "installed",
      next_step: null,
      confirmed: true,
      ready_bot_count: 2,
    };
    const stub = stubFetch({
      setup: () => json(raw),
      patch: (_url, body) => {
        patchBodies.push(body);
        const installation = patchBodies.length === 1 ? pendingInstall : installedState;
        return json(makeChainResponse(installation));
      },
    });
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async () => {
      for (let flush = 0; flush < 8; flush += 1) await act(async () => {});
    };
    const clickNode = async (node: unknown) => {
      await act(async () => {
        (node as { dispatchEvent?: (event: unknown) => unknown } | null)?.dispatchEvent?.(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      await settle();
    };
    const draftIds = () =>
      [...container.querySelectorAll('[data-slot="install-draft-row"]')].map((row) =>
        row.getAttribute("data-bot-id"),
      );
    try {
      await act(async () =>
        root.render(
          createElement(AppInstallationFlow, {
            locale: "en",
            base: `/dashboard/${WORKSPACE_REF}`,
            githubAppId: GITHUB_ID,
            onClose: () => {},
            onInstalled: () => {
              installed = true;
            },
          }),
        ),
      );
      await settle();
      expect(draftIds()).toEqual(["own-ready"]);

      const confirm = () =>
        [...container.querySelectorAll("button")].find(
          (b) => b.textContent === t("en", "apps.installFlow.confirm"),
        ) as HTMLButtonElement | undefined;
      expect(confirm()?.disabled).toBe(false);

      // Pending response keeps the hidden shared row out of the visible self-hosted draft.
      await clickNode(confirm());
      expect(patchBodies[0]).toEqual({
        botIds: ["shared-hidden", "own-ready"],
        confirmInstallation: true,
      });
      expect(installed).toBe(false);
      expect(draftIds()).toEqual(["own-ready"]);
      expect(confirm()?.disabled).toBe(false);

      // Second confirm completes with the full chain still intact.
      await clickNode(confirm());
      expect(patchBodies[1]).toEqual({
        botIds: ["shared-hidden", "own-ready"],
        confirmInstallation: true,
      });
      expect(installed).toBe(true);
    } finally {
      await act(async () => root.unmount());
      stub.restore();
      cleanup();
    }
  });

  test("mergeHiddenSelectedIds deduplicates visibleDraft upfront so hidden rows keep their slots", () => {
    const sharedHidden = readyChoice("shared-hidden", { owned: false, can_manage: false, eligible: true });
    const own1 = readyChoice("own-1");
    const own2 = readyChoice("own-2");

    const withMiddleHidden = servedSetup({
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 3 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      selected_bot_ids: ["own-1", "shared-hidden", "own-2"],
      bots: [own1, sharedHidden, own2],
    });
    expect(mergeHiddenSelectedIds(withMiddleHidden, ["own-1", "own-1", "own-2"])).toEqual([
      "own-1",
      "shared-hidden",
      "own-2",
    ]);

    const withTrailingHidden = servedSetup({
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 3 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      selected_bot_ids: ["own-1", "own-2", "shared-hidden"],
      bots: [own1, own2, sharedHidden],
    });
    expect(mergeHiddenSelectedIds(withTrailingHidden, ["own-1", "own-1", "own-2"])).toEqual([
      "own-1",
      "own-2",
      "shared-hidden",
    ]);

    const withoutHidden = servedSetup({
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 2 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      selected_bot_ids: ["own-1", "own-2"],
      bots: [own1, own2],
    });
    expect(mergeHiddenSelectedIds(withoutHidden, ["own-1", "own-1", "own-2"])).toEqual([
      "own-1",
      "own-2",
    ]);
  });

  test("self-hosted pending save does not resurrect a newly created owned Bot removed before next confirm", async () => {
    const shElig: SharedBotEligibility = {
      allowed: true,
      reason: "not_in_plan",
      minGithubAgeDays: 0,
      currentAccountAgeDays: null,
      remainingDays: null,
    };
    const sharedBot = readyChoice("shared-hidden", {
      name: "Official Shared",
      owned: false,
      can_manage: false,
      eligible: true,
    });
    const ownExisting = readyChoice("own-existing", {
      name: "Own Existing",
      owned: true,
      can_manage: true,
      eligible: true,
    });
    const raw = {
      ...memberStreamlinedRaw(),
      app: card({
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 2 },
      }),
      can_manage: true,
      shared_bot_allowed: true,
      shared_bot_eligibility: shElig,
      review_estimates: null,
      selected_bot_ids: ["shared-hidden", "own-existing"],
      bots: [sharedBot, ownExisting],
    };
    const boot: SpaBoot = { ...BOOT, deploymentMode: "self-hosted", memberships: [] };
    const { win, cleanup } = installDom(`http://localhost/dashboard/${WORKSPACE_REF}/apps?install=${GITHUB_ID}`);
    Object.assign(win, { __BOOT__: boot });
    const patchBodies: unknown[] = [];
    let installed = false;
    let setupCall = 0;
    const pendingRefresh = new Promise<Response>(() => {});
    const pendingInstall: AppInstallation = {
      state: "pending",
      next_step: "bots",
      confirmed: false,
      ready_bot_count: 2,
    };
    const installedState: AppInstallation = {
      state: "installed",
      next_step: null,
      confirmed: true,
      ready_bot_count: 2,
    };
    const chainRow = (position: number, botId: string, name: string, owned: boolean) => ({
      position,
      bot_id: botId,
      name,
      description: null,
      provider_workspace: owned ? "Acme" : "Official",
      owned,
      available: true,
      scope: owned ? ("owned" as const) : ("shared" as const),
      multiplier: 1,
      month_used_rp: 0,
      effective_monthly_rp: null,
      archived: false,
      default_chain: null,
      runtime: "omp",
    });
    const stub = stubFetch({
      // Keep the post-create refreshReadiness pending so payload.bots still omits bot-quick-sh.
      setup: () => (setupCall++ === 0 ? json(raw) : pendingRefresh),
      post: (url) =>
        url.endsWith("/quick-setup/verify")
          ? json({ ok: true, models: ["model-alpha"], defaultModel: "model-alpha" })
          : json({
              id: "bot-quick-sh",
              name: "Self-hosted Quick Bot",
              readiness: { ready: true, reason: null },
              defaultChain: "model-alpha",
            }),
      patch: (_url, body) => {
        patchBodies.push(body);
        if (patchBodies.length === 1) {
          return json({
            saved: true,
            refresh_needed: false,
            chain: [
              chainRow(1, "shared-hidden", "Official Shared", false),
              chainRow(2, "bot-quick-sh", "Self-hosted Quick Bot", true),
            ],
            installation: pendingInstall,
          });
        }
        return json({
          saved: true,
          refresh_needed: false,
          chain: [
            chainRow(1, "shared-hidden", "Official Shared", false),
            chainRow(2, "own-existing", "Own Existing", true),
          ],
          installation: installedState,
        });
      },
    });
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async () => {
      for (let flush = 0; flush < 8; flush += 1) await act(async () => {});
    };
    const clickNode = async (node: unknown) => {
      await act(async () => {
        (node as { dispatchEvent?: (event: unknown) => unknown } | null)?.dispatchEvent?.(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      await settle();
    };
    const draftIds = () =>
      [...container.querySelectorAll('[data-slot="install-draft-row"]')].map((row) =>
        row.getAttribute("data-bot-id"),
      );
    const confirm = () =>
      [...container.querySelectorAll("button")].find(
        (b) => b.textContent === t("en", "apps.installFlow.confirm"),
      ) as HTMLButtonElement | undefined;
    try {
      await act(async () =>
        root.render(
          createElement(AppInstallationFlow, {
            locale: "en",
            base: `/dashboard/${WORKSPACE_REF}`,
            githubAppId: GITHUB_ID,
            onClose: () => {},
            onInstalled: () => {
              installed = true;
            },
          }),
        ),
      );
      await settle();
      expect(draftIds()).toEqual(["own-existing"]);

      // Toggle new Quick Setup form and create bot-quick-sh (refreshReadiness stays pending).
      const toggleBtn = container.querySelector('[data-slot="toggle-new-byok-form"]');
      expect(toggleBtn).not.toBeNull();
      await clickNode(toggleBtn);

      const input = container.querySelector('input[data-slot="quick-setup-api-key"]') as unknown as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setter?.call(input, "sk-selfhosted-key");
        input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await clickNode(container.querySelector('button[data-slot="quick-setup-verify"]'));
      await clickNode(container.querySelector('button[data-slot="quick-setup-create"]'));

      expect(draftIds()).toEqual(["bot-quick-sh"]);
      await clickNode(confirm());
      expect(patchBodies[0]).toEqual({
        botIds: ["shared-hidden", "bot-quick-sh"],
        confirmInstallation: true,
      });
      expect(installed).toBe(false);

      // Remove the newly created owned Bot (its aria-label uses its id while absent from payload.bots)
      // and switch back to the existing owned Bot.
      const removeCreated = [...container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === t("en", "apps.chain.removeBot", { bot: "bot-quick-sh" }),
      );
      expect(removeCreated).toBeDefined();
      await clickNode(removeCreated);
      const useExisting = container.querySelector('[data-slot="use-existing-byok"]');
      expect(useExisting).not.toBeNull();
      await clickNode(useExisting);
      expect(draftIds()).toEqual(["own-existing"]);

      await clickNode(confirm());
      expect(patchBodies[1]).toEqual({
        botIds: ["shared-hidden", "own-existing"],
        confirmInstallation: true,
      });
      expect(installed).toBe(true);
    } finally {
      await act(async () => root.unmount());
      stub.restore();
      cleanup();
    }
  });

  test("InstalledChainSection self-hosted hides shared rows and the Credits column", () => {
    const chain = [
      {
        position: 1,
        bot_id: "shared-chain-bot",
        name: "Official Shared Reviewer",
        description: null,
        provider_workspace: "Platform",
        owned: false,
        available: true,
        scope: "shared" as const,
        multiplier: 0.6,
        month_used_rp: 4500,
        effective_monthly_rp: null,
        archived: false,
        default_chain: "gpt-4o",
        runtime: "omp",
      },
      {
        position: 2,
        bot_id: "own-chain-bot",
        name: "Own Chain Bot",
        description: null,
        provider_workspace: "Acme",
        owned: true,
        available: true,
        scope: "owned" as const,
        multiplier: 1,
        month_used_rp: 6200,
        effective_monthly_rp: null,
        archived: false,
        default_chain: "gpt-4o",
        runtime: "omp",
      },
    ];
    const renderChain = (deploymentMode: "self-hosted" | "saas") =>
      withLocation("/dashboard/acme/apps/app-row-1", () =>
        renderToStaticMarkup(
          createElement(InstalledChainSection, {
            locale: "en",
            appId: "app-row-1",
            chain,
            canEditChain: true,
            usableBots: [],
            rpPerCredit: 1000,
            deploymentMode,
            onReordered: async () => true,
          }),
        ),
      );
    const shHtml = renderChain("self-hosted");
    expect(shHtml).toContain('data-slot="installed-chain-header"');
    expect(shHtml).toContain("Own Chain Bot");
    expect(shHtml).not.toContain("Official Shared Reviewer");
    expect(shHtml).not.toContain(t("en", "credits.usedThisMonthColumn"));
    expect(shHtml).not.toContain("Credits");
    expect(shHtml).not.toContain("×0.6");

    const saasHtml = renderChain("saas");
    expect(saasHtml).toContain("Own Chain Bot");
    expect(saasHtml).toContain("Official Shared Reviewer");
    expect(saasHtml).toContain(t("en", "credits.usedThisMonthColumn"));
  });

  test("member-readonly keeps the checked shared card with no empty draft line in both branches", async () => {
    const streamlined = renderView(servedSetup(memberStreamlinedRaw()), []);
    await withMarkup(streamlined, (container) => {
      const shared = container.querySelector('[data-choice="shared"]');
      expect(shared?.getAttribute("aria-checked")).toBe("true");
      expect(shared?.getAttribute("aria-disabled")).toBe("true");
      expect(container.querySelector('[data-slot="install-draft-empty"]')).toBeNull();
      expect(container.textContent).not.toContain(t("en", "apps.installFlow.draftEmpty"));
    });

    const legacy = renderView(
      servedSetup({
        app: card({
          installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
        }),
        can_manage: false,
        shared_bot_allowed: true,
        selected_bot_ids: [],
        bots: [MEMBER_SHARED],
      }),
      [],
    );
    await withMarkup(legacy, (container) => {
      expect(container.querySelector('[data-slot="install-draft"]')).toBeNull();
      expect(container.textContent).not.toContain(t("en", "apps.installFlow.draftEmpty"));
    });
  });

  test("member-readonly streamlined advanced-config Create bot trigger is disabled", async () => {
    const page = await mountController(memberStreamlinedRaw(), MEMBER_BOOT);
    try {
      await page.mount();
      const details = page.container.querySelector('[data-slot="install-advanced-config"]');
      expect(details).not.toBeNull();
      expect((details?.querySelector("fieldset") as HTMLFieldSetElement | null)?.disabled).toBe(true);
      const trigger = [...details!.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "bots.create.open"),
      ) as HTMLButtonElement | undefined;
      expect(trigger).toBeDefined();
      expect(trigger!.disabled).toBe(true);
      await act(async () => {
        trigger!.click();
      });
      expect(page.container.ownerDocument.querySelectorAll('[role="dialog"]')).toHaveLength(0);
    } finally {
      await page.close();
    }
  });
});
