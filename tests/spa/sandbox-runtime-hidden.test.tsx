import { describe, expect, test } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { Window } from "happy-dom";
import { t, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { InstalledChainSection } from "../../src/spa/pages/AppDetailPage";
import { AppInstallationFlow } from "../../src/spa/pages/AppInstallationFlow";
import { BotDetailPage } from "../../src/spa/pages/BotDetailPage";
import { BotSettingsView } from "../../src/spa/pages/BotSettingsPage";
import { OnboardingPage } from "../../src/spa/pages/OnboardingPage";
import {
  parseBotSettings,
  type AppChainEntry,
} from "../../src/spa/pages/data";
import { installDom } from "./dom";

const LOCALES: readonly Locale[] = ["en", "zh_CN"];

function botPayload(botId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    can_manage: true,
    owned: true,
    archived: false,
    official_workspace: true,
    app: {
      github_app_id: null,
      id: botId,
      name: botId,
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
    model_chain: "gpt-4o",
    model_roles: {},
    model_chains: [],
    custom_providers: [],
    configured_providers: [],
    provider_catalog_version: "fixture-catalog",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: [],
    sandbox_images: [{ id: "omp", enabled: true }, { id: "legacy", enabled: true }],
    overview: {
      provider_workspace: "Acme",
      month_used_rp: 0,
      plan_monthly_rp: null,
      effective_ceiling: null,
      default_chain: "gpt-4o",
      mounted_apps: [],
    },
    ...overrides,
  };
}

function expectNoRuntimeCopy(text: string, locale: Locale): void {
  expect(text).not.toContain(t(locale, "settings.runtimeHarness"));
  expect(text).not.toContain(t(locale, "settings.runtimeHarnessValue", { id: "omp" }));
  expect(text).not.toContain(t(locale, "bots.capabilitySandbox", { id: "omp" }));
  expect(text).not.toContain("Sandbox Runtime");
}

type FetchHandler = (url: string, init?: RequestInit) => unknown | Promise<unknown>;

async function flush(): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await act(async () => {
      await Bun.sleep(5);
    });
  }
}

async function mountDomPage(url: string, node: ReactNode, handler: FetchHandler) {
  const { win, cleanup } = installDom(url);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = await handler(href, init);
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => {
      root.render(node);
    });
    await flush();
  } catch (error) {
    await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    cleanup();
    throw error;
  }

  return {
    win,
    container: container as unknown as Element,
    bodyText: () => win.document.body.textContent ?? "",
    clickButton: async (label: string): Promise<void> => {
      const button = [...win.document.querySelectorAll("button")].find(
        (candidate) => candidate.textContent?.trim() === label,
      );
      if (button === undefined) throw new Error(`button not rendered: ${label}`);
      await act(async () => {
        button?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await flush();
    },
    close: async (): Promise<void> => {
      await act(async () => root.unmount());
      globalThis.fetch = previousFetch;
      cleanup();
    },
  };
}

async function openConfigTab(win: Window, container: Element, locale: Locale): Promise<void> {
  const tab = [...container.querySelectorAll('[role="tab"]')].find(
    (node) => node.textContent === t(locale, "botDetail.tab.config"),
  );
  if (tab === undefined) throw new Error("config tab not rendered");
  const pointer = (type: string) => new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const events = [
    pointer("pointerdown"),
    mouse("mousedown"),
    pointer("pointerup"),
    mouse("mouseup"),
    mouse("click"),
  ] as unknown as Event[];
  await act(async () => {
    for (const event of events) tab.dispatchEvent(event as unknown as globalThis.Event);
  });
  await flush();
}

const GROUPS = [{ provider: "openai", source: "verified" as const, selectors: ["gpt-4o"] }];

function setupBody(): Record<string, unknown> {
  return {
    app: {
      id: "app-row-1",
      github_app_id: 4242,
      name: "Demo App",
      slug: "demo-app",
      avatar_url: null,
      description: null,
      owner_workspace_name: null,
      owned: true,
      is_platform: false,
      installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
    },
    can_manage: true,
    connect_available: false,
    legacy_bind_available: false,
    shared_bot_allowed: true,
    selected_bot_ids: [],
    bots: [
      {
        id: "draft-bot",
        name: "draft-bot",
        description: null,
        owned: true,
        can_manage: true,
        readiness: { ready: false, reason: "provider_configuration_missing" },
      },
    ],
    retained_bots: [],
  };
}

function admitBody(): Record<string, unknown> {
  return {
    status: "ready",
    repositories: [{ repo_id: 1, owner: "acme", name: "repo-1", alreadyAdded: false }],
    excludedNonAdminCount: 0,
    excludedOtherWorkspaceCount: 0,
    precheckDefault: true,
  };
}

function bootFor(locale: Locale): SpaBoot {
  return {
    locale,
    login: "octocat",
    name: "Octo",
    workspaceRef: "acme",
    deploymentMode: "saas",
    memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
  };
}

describe("OD-001: Sandbox Runtime is hidden on every user-facing Bot surface", () => {
  test("data.ts still parses sandbox_image_id and sandbox_images", () => {
    const parsed = parseBotSettings(botPayload("bot-1"));
    expect(parsed).not.toBeNull();
    expect(parsed?.app.sandbox_image_id).toBe("omp");
    expect(parsed?.sandbox_images).toEqual([
      { id: "omp", enabled: true },
      { id: "legacy", enabled: true },
    ]);
  });

  for (const locale of LOCALES) {
    test(`BotSettingsView omits SandboxSection in ${locale} for manager and reader`, () => {
      for (const canManage of [true, false]) {
        const payload = parseBotSettings(botPayload("bot-1", { can_manage: canManage }));
        if (payload === null) throw new Error("bot fixture failed to parse");
        const markup = renderToStaticMarkup(
          createElement(BotSettingsView, {
            locale,
            base: "/dashboard/acme",
            payload,
            groups: GROUPS,
            notice: null,
            onReload: async () => true,
          }),
        );
        expect(markup).toContain(t(locale, "settings.modelChains"));
        expectNoRuntimeCopy(markup, locale);
      }
    });

    test(`BotDetailPage omits capabilitySandbox and runtime settings in ${locale}`, async () => {
      const payload = botPayload("bot-1");
      const page = await mountDomPage(
        "https://worker.local/dashboard/acme/bots/bot-1",
        createElement(BotDetailPage, { boot: bootFor(locale), botId: "bot-1" }),
        async (url) => {
          if (url.includes("/api/review-bots/bot-1/bot")) return payload;
          if (url.endsWith("/api/review-bots/bot-1/models")) return { groups: GROUPS };
          if (url.includes("/api/provider-catalog")) {
            return { provider_catalog: [], model_limits_snapshot: "fixture" };
          }
          return new Response("not found", { status: 404 });
        },
      );
      try {
        expect(page.bodyText()).toContain(t(locale, "bots.fieldCapability"));
        expectNoRuntimeCopy(page.bodyText(), locale);

        await openConfigTab(page.win, page.container, locale);
        expect(page.bodyText()).toContain(t(locale, "settings.modelChains"));
        expectNoRuntimeCopy(page.bodyText(), locale);
      } finally {
        await page.close();
      }
    });

    test(`AppInstallationFlow omits runtime harness including inline Bot editor in ${locale}`, async () => {
      const page = await mountDomPage(
        "https://worker.local/dashboard/acme/apps?install=4242",
        createElement(AppInstallationFlow, {
          locale,
          base: "/dashboard/acme",
          githubAppId: 4242,
          onClose: () => {},
          onInstalled: () => {},
        }),
        async (url) => {
          if (url.includes("/api/apps/4242/installation-setup")) return setupBody();
          if (url.endsWith("/api/review-bots/draft-bot/bot")) return botPayload("draft-bot");
          if (url.endsWith("/api/review-bots/draft-bot/models")) return { groups: GROUPS };
          if (url.includes("/api/provider-catalog")) {
            return { provider_catalog: [], model_limits_snapshot: "fixture" };
          }
          return new Response("not found", { status: 404 });
        },
      );
      try {
        await page.clickButton(t(locale, "apps.installFlow.configureNamed", { bot: "draft-bot" }));
        expect(page.container.querySelector('[data-slot="install-configure"]')?.getAttribute("data-phase")).toBe("ready");
        expect(page.bodyText()).toContain(t(locale, "settings.modelChains"));
        expect(page.container.querySelector(`[role="combobox"][aria-label="${t(locale, "settings.runtimeHarness")}"]`) === null).toBe(true);
        expectNoRuntimeCopy(page.bodyText(), locale);
      } finally {
        await page.close();
      }
    });

    test(`OnboardingPage omits runtime harness in ${locale}`, async () => {
      const page = await mountDomPage(
        "https://worker.local/dashboard/acme/onboarding?app=12345&installation=777",
        createElement(OnboardingPage, { boot: bootFor(locale) }),
        async (url) => {
          if (url.includes("/api/setup/admit-state")) return admitBody();
          if (url.includes("/api/apps/12345/installation-setup")) {
            return {
              ...setupBody(),
              app: {
                id: "app-row-1",
                github_app_id: 12345,
                name: "mstar-inspector",
                slug: "mstar-inspector",
                avatar_url: null,
                description: null,
                owner_workspace_name: null,
                owned: false,
                is_platform: true,
                installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 },
              },
              bots: [
                {
                  id: "bot-shared",
                  name: "Official Shared Reviewer",
                  description: null,
                  owned: false,
                  can_manage: false,
                  readiness: { ready: true, reason: null },
                  eligible: true,
                },
              ],
              review_estimates: {
                byokRateBps: 800,
                shared: {
                  quick: { costMicros: 500_000, reviews: 480 },
                  standard: { costMicros: 1_000_000, reviews: 240 },
                  deep: { costMicros: 4_000_000, reviews: 60 },
                },
                byok: {
                  quick: { costMicros: 40_000, reviews: 6000 },
                  standard: { costMicros: 80_000, reviews: 3000 },
                  deep: { costMicros: 320_000, reviews: 12_000 },
                },
              },
              shared_bot_eligibility: {
                allowed: true,
                reason: "eligible",
                minGithubAgeDays: 30,
                currentAccountAgeDays: 420,
                remainingDays: 0,
              },
            };
          }
          return new Response("not found", { status: 404 });
        },
      );
      try {
        expect(page.container.querySelector('[data-slot="onboarding-repos"]') !== null).toBe(true);
        expect(page.container.querySelector('[data-slot="onboarding-submit"]') !== null).toBe(true);
        expectNoRuntimeCopy(page.bodyText(), locale);
      } finally {
        await page.close();
      }
    });

    test(`AppDetailPage chain row omits runtime dt/dd in ${locale}`, () => {
      const row: AppChainEntry = {
        position: 1,
        bot_id: "bot-chain-1",
        name: "Chain bot",
        description: null,
        provider_workspace: "Acme",
        owned: true,
        available: true,
        scope: "owned",
        multiplier: 1,
        month_used_rp: 0,
        effective_monthly_rp: null,
        archived: false,
        default_chain: "openai/gpt-5",
        runtime: "omp",
      };
      const markup = renderToStaticMarkup(
        createElement(InstalledChainSection, {
          locale,
          appId: "app-row-1",
          chain: [row],
          canEditChain: false,
          usableBots: [],
          onReordered: async () => {},
        }),
      );
      for (const label of [
        t(locale, "apps.chain.columnPosition"),
        t(locale, "apps.chain.detailBotId"),
        t(locale, "apps.chain.detailOrigin"),
        t(locale, "settings.defaultChain"),
        t(locale, "apps.chain.columnMultiplier"),
        t(locale, "apps.chain.detailCeiling"),
      ]) {
        expect(markup).toContain(label);
      }
      expect(markup).not.toContain(">omp</dd>");
      expectNoRuntimeCopy(markup, locale);
    });
  }
});
