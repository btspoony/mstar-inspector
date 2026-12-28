/**
 * Fix-round-F3 pins for consolidated QC items 9, 12 and 13.
 *
 * 9.  ONE bot directory: the Apps page renders two stacked sections and no bot
 *     surface; the legacy `?tab=bots` spelling redirects to `/bots`.
 * 12. Identity is stated once on the creator face, and no surface renders a
 *     24h rejection figure.
 * 13. One Credits/ceiling presentation and effective multiplier semantics:
 *     the limit rides every month cell; an unshared bot is ×1 everywhere it is
 *     effective; a shared bot's stored multiplier shows through.
 */
import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Window as DomWindow } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import { AppsPage, AppsView, type DefaultAppWrite } from "../../src/spa/pages/AppsPage";
import type { SpaBoot } from "../../src/spa/boot";
import { DeliveryStatusView } from "../../src/spa/pages/AppDeliveryTab";
import { BotsView, type BotsReadState } from "../../src/spa/pages/BotsPage";
import { usageCeilingDisplay } from "../../src/spa/pages/credits";
import type { AppsPayload, AvailableAppCard, UsableBotsPayload } from "../../src/spa/pages/data";
import { AppDetailView } from "../../src/spa/pages/AppDetailPage";
import type { SettingsPayload } from "../../src/spa/pages/data";
import { legacyBotsTabRedirect } from "../../src/spa/routes";
import { withLocation } from "./browser-stub";
import { installDom } from "./dom";

// --------------------------------------------------------------------- item 9

const app = (overrides: Partial<AppsPayload["apps"][number]> = {}): AppsPayload["apps"][number] => ({
  github_app_id: 101,
  owned: true,
  installed: false,
  month: null,
  github_slug: "demo",
  github_name: null,
  github_avatar_url: null,
  status: "active",
  review_enabled: 1,
  created_by: "mallory",
  health: { latest: null, rejected24h: 0 },
  ...overrides,
});

const card = (overrides: Partial<AvailableAppCard> = {}): AvailableAppCard => ({
  id: "app-1",
  github_app_id: 101,
  name: "Demo App",
  slug: "demo",
  avatar_url: null,
  description: null,
  owner_workspace_name: "Acme",
  owned: true,
  is_platform: false,
  installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 },
  ...overrides,
});


describe("item 9 — one bot directory", () => {
  test("the Apps page renders the two sections and no bot surface", () => {
    const html = withLocation("/dashboard/acme/apps", () =>
      renderToStaticMarkup(
        createElement(AppsView, {
          locale: "en",
          state: "ok",
          payload: {
            viewer: { login: "mallory", role: "admin" },
            apps: [app({ installed: true })],
            available_apps: [card()],
            shared_bots: [],
            default_app: null,
          },
          canCreate: true,
          onRetry: () => {},
        }),
      ),
    );
    expect(html).toContain(t("en", "apps.availableTitle"));
    expect(html).toContain(t("en", "apps.createdTitle"));
    // No tab strip survives the split, and no bot surface rides along.
    expect((html.match(/role="tab"/g) ?? []).length).toBe(0);
    expect(html).not.toContain('data-slot="bots-filter"');
  });

  test("the legacy ?tab=bots spelling redirects to the same workspace's /bots", () => {
    expect(legacyBotsTabRedirect("/dashboard/acme/apps", "?tab=bots")).toBe("/dashboard/acme/bots");
    expect(legacyBotsTabRedirect("/dashboard/acme/apps", "?tab=bots&other=1")).toBe("/dashboard/acme/bots");
    expect(legacyBotsTabRedirect("/dashboard/acme/apps", "")).toBeNull();
    expect(legacyBotsTabRedirect("/dashboard/acme/apps", "?tab=installed")).toBeNull();
    expect(legacyBotsTabRedirect("/dashboard/acme/apps/1", "?tab=bots")).toBeNull();
    expect(legacyBotsTabRedirect("/dashboard/acme/bots", "?tab=bots")).toBeNull();
  });
});

// -------------------------------------------------------------------- item 12

describe("item 12 — the synced identity is stated once on the creator face", () => {
  const managePayload = {
    can_manage: true,
    viewer_relation: "created" as const,
    official_workspace: true,
    can_configure_bot: true,
    installation: null,
    blocked: false,
    blocked_reason: null,
    workspace_id: "ws-acme",
    app: {
      github_slug: "demo",
      id: "app-demo",
      github_app_id: 1,
      status: "active",
      review_enabled: true,
      created_by: "mallory",
      github_name: "Demo Inspector",
      github_description: null,
      github_html_url: "https://github.com/apps/demo",
      github_avatar_url: null,
      github_metadata_synced_at: null,
      last_webhook_at: null,
      scope: "owned" as const,
      sandbox_image_id: "omp",
      review_trigger_mode: "every_push" as const,
      review_level: null,
      default_review_level: "default",
      github_visibility: "unknown" as const,
    },
    check_gate: { min_score: 80, pass_verdicts: ["ship it"] },
    keys: [],
    model_chain: null,
    model_roles: {},
    model_chains: [],
    custom_providers: [],
    configured_providers: [],
    provider_catalog_version: "f3",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: [],
    sandbox_images: [{ id: "omp", enabled: true }],
    installations: [],
    chain: [],
    targets_many: false,
  };

  test("the name renders once — the page header — and the GitHub entry is an action link", () => {
    const html = withLocation("/dashboard/acme/apps/1?tab=settings", () =>
      renderToStaticMarkup(
        createElement(AppDetailView, {
          locale: "en",
          appId: "1",
          payload: managePayload as unknown as SettingsPayload,
          notice: null,
          search: { tab: "settings" as const, window: "30" as const, repo: "", pr: "" },
          onReload: async () => true,
          onSearch: () => {},
        }),
      ),
    );
    const occurrences = html.split(">Demo Inspector<").length - 1;
    expect(occurrences).toBe(1);
    // The GitHub entry is labelled by its ACTION, not the App's name.
    expect(html).toContain("Manage on GitHub");
    expect(html).toContain('href="https://github.com/settings/apps/demo"');
  });
});

describe("item 12 — no 24h figure anywhere on the delivery panel", () => {
  const deliveryPage = {
    rows: [
      {
        event_name: "pull_request",
        outcome: "rejected" as const,
        status_code: 401,
        repository_full_name: "acme/web",
        reason: "signature verification failed",
        created_at: "2026-01-01 00:00:00",
      },
    ],
    total: 7,
    repos: ["acme/web"],
    types: ["pull_request"],
  };

  test("a nonzero rejection history still renders no 24h figure — the log stays", () => {
    const markup = renderToStaticMarkup(
      createElement(DeliveryStatusView, {
        locale: "en",
        summary: { last_webhook_at: null },
        page: deliveryPage,
        filters: { repo: "", since: "", type: "" },
        offset: 0,
        loading: false,
        onFilter: () => {},
        onPage: () => {},
        onReload: () => {},
      }),
    );
    expect(markup).not.toContain("24h");
    expect(markup).not.toContain("24 小时");
    // The delivery log itself is untouched.
    expect(markup).toContain("signature verification failed");
    expect(markup).toContain("acme/web");
  });
});

// -------------------------------------------------------------------- item 13

const bot = (overrides: Partial<UsableBotsPayload["bots"][number]> = {}): UsableBotsPayload["bots"][number] => ({
  id: "bot-1",
  name: "Team bot",
  description: null,
  workspace_id: "ws",
  workspace_name: "Acme",
  owned: true,
  can_manage: true,
  scope: "owned",
  multiplier: 3,
  month_used_rp: 9000,
  effective_ceiling: null,
  archived: false,
  ...overrides,
});

const renderBots = (
  bots: UsableBotsPayload["bots"],
  plan: number | null,
  options: { locale?: SpaBoot["locale"]; sharedBotAllowed?: boolean; quotaError?: boolean } = {},
): string => {
  const { locale = "en", sharedBotAllowed = true, quotaError = false } = options;
  return withLocation("/dashboard/acme/bots", () =>
    renderToStaticMarkup(
      createElement(BotsView, {
        locale,
        base: "/dashboard/acme",
        state: {
          kind: "ok",
          payload: {
            workspace_id: "ws",
            plan_monthly_rp: plan,
            rp_per_credit: 1000,
            shared_bot_allowed: sharedBotAllowed,
            ...(quotaError ? { quota_error: true } : {}),
            bots,
          },
        } as BotsReadState,
        canCreate: false,
        onCreated: () => {},
      }),
    ),
  );
};

describe("item 13 — one ceiling presentation on /bots", () => {
  test("each row states ITS enforced ceiling, never the workspace plan's", () => {
    // The plan is 100,000 RP; the shared bot is capped at 3,000 by its owner.
    // The row must read the bot's 3.00, and the owned row its own unlimited.
    const plan = 100000;
    const sharedCapped = bot({
      id: "bot-shared",
      name: "Capped shared",
      owned: false,
      scope: "shared",
      month_used_rp: 90,
      effective_ceiling: 3000,
    });
    const withCeiling = renderBots([bot(), sharedCapped], plan);
    expect(withCeiling).toContain(t("en", "credits.usedThisMonthColumn"));
    const cappedRow = withCeiling.split("<tr ").find((part) => part.includes("Capped shared")) ?? "";
    expect(cappedRow).toContain("0.09 / 3.00");
    expect(cappedRow).not.toContain("Credits");
    expect(cappedRow).not.toContain("100.00");
    const ownedRow = withCeiling.split("<tr ").find((part) => part.includes("Team bot")) ?? "";
    expect(ownedRow).toContain("9.00 /");
    expect(ownedRow).not.toContain("9.00 / 3.00");
    expect(ownedRow).not.toContain("Credits");
    expect(ownedRow).toContain(`title="${t("en", "credits.unboundedOwn")}"`);
    expect(ownedRow).toContain(`<span class="sr-only">${t("en", "credits.unboundedOwn")}</span>`);
    expect(ownedRow).toContain('aria-hidden="true"');
  });

  test("a bot with no ceiling reads the unlimited form even when the plan has a finite one", () => {
    const shared = bot({
      id: "bot-shared",
      name: "Uncapped shared",
      owned: false,
      scope: "shared",
      month_used_rp: 90,
      effective_ceiling: null,
    });
    const html = renderBots([shared], 100000);
    const row = html.split("<tr ").find((part) => part.includes("Uncapped shared")) ?? "";
    expect(row).toContain("0.09 /");
    expect(row).toContain(`title="${t("en", "credits.unbounded")}"`);
    expect(row).toContain(`<span class="sr-only">${t("en", "credits.unbounded")}</span>`);
    expect(row).toContain('aria-hidden="true"');
    expect(row).not.toContain(t("en", "credits.unboundedOwn"));
    expect(html).not.toContain("3.00 Credits");
  });

  test.each(["en", "zh_CN"] as const)(
    "unlimited rows carry the localized title and sr-only label (%s)",
    (locale) => {
      const owned = bot({ id: "bot-own", name: "Own Bot", owned: true, month_used_rp: 9000, effective_ceiling: null });
      const shared = bot({
        id: "bot-shared",
        name: "Shared Bot",
        owned: false,
        scope: "shared",
        month_used_rp: 90,
        effective_ceiling: null,
      });
      const html = renderBots([owned, shared], 100000, { locale });
      const ownedRow = html.split("<tr ").find((part) => part.includes("Own Bot")) ?? "";
      const sharedRow = html.split("<tr ").find((part) => part.includes("Shared Bot")) ?? "";
      expect(ownedRow).toContain("9.00 /");
      expect(ownedRow).toContain(`title="${t(locale, "credits.unboundedOwn")}"`);
      expect(ownedRow).toContain(`<span class="sr-only">${t(locale, "credits.unboundedOwn")}</span>`);
      expect(ownedRow).toContain('aria-hidden="true"');
      expect(sharedRow).toContain("0.09 /");
      expect(sharedRow).toContain(`title="${t(locale, "credits.unbounded")}"`);
      expect(sharedRow).toContain(`<span class="sr-only">${t(locale, "credits.unbounded")}</span>`);
      expect(sharedRow).toContain('aria-hidden="true"');
    },
  );

  test("shared_bot_allowed false keeps the shared header with a Free notice row, keeping the owned group", () => {
    const shared = bot({
      id: "bot-shared",
      name: "Hidden shared",
      owned: false,
      scope: "shared",
      month_used_rp: 90,
      effective_ceiling: 3000,
    });
    const html = renderBots([bot({ name: "Owned team bot" }), shared], 100000, { sharedBotAllowed: false });
    expect(html).toContain("Owned team bot");
    const groupRows = html.split("<tr ").filter((part) => part.includes('data-slot="table-group-row"'));
    expect(groupRows).toHaveLength(2);
    const sharedHeader = groupRows.find((part) => part.includes(t("en", "bots.list.sharedSection"))) ?? "";
    expect(sharedHeader).toContain('data-slot="table-group-row"');
    expect(sharedHeader).toContain(">0</span>");
    expect(html.split('data-slot="shared-free-notice"')).toHaveLength(2);
    expect(html).toContain(t("en", "bots.sharedFree.upgradeBody"));
    expect(html).not.toContain("Hidden shared");
    expect(html).not.toContain('data-slot="metric-band"');
  });

  test("an unshared bot reports ×1 in the list; a shared one shows its stored multiplier", () => {
    const html = renderBots(
      [
        bot({ id: "bot-own", name: "Own bot", owned: true, scope: "owned", multiplier: 3 }),
        bot({ id: "bot-pub", name: "Published", owned: false, scope: "shared", multiplier: 4 }),
      ],
      null,
    );
    const ownRow = html.split("<tr ").find((part) => part.includes("Own bot")) ?? "";
    const pubRow = html.split("<tr ").find((part) => part.includes("Published")) ?? "";
    expect(ownRow).toContain("×1");
    expect(ownRow).not.toContain("×3");
    expect(pubRow).toContain("×4");
  });
});

describe("item 13 — the shared cell helper", () => {
  test.each(["en", "zh_CN"] as const)(
    "states the capped, unlimited, owned, unknown and absent forms (%s)",
    (locale) => {
      expect(
        usageCeilingDisplay(
          locale,
          { used_rp: 2000 },
          { owned: false, quotaError: false, ceilingRp: 5000, rpPerCredit: 1000 },
        ),
      ).toEqual({ kind: "text", text: "2.00 / 5.00" });
      expect(
        usageCeilingDisplay(
          locale,
          { used_rp: 2000 },
          { owned: false, quotaError: false, ceilingRp: null, rpPerCredit: 1000 },
        ),
      ).toEqual({ kind: "unlimited", used: "2.00", label: t(locale, "credits.unbounded") });
      expect(
        usageCeilingDisplay(
          locale,
          { used_rp: 2000 },
          { owned: true, quotaError: false, ceilingRp: 5000, rpPerCredit: 1000 },
        ),
      ).toEqual({ kind: "unlimited", used: "2.00", label: t(locale, "credits.unboundedOwn") });
      expect(
        usageCeilingDisplay(
          locale,
          { used_rp: 2000 },
          { owned: true, quotaError: true, ceilingRp: 5000, rpPerCredit: 1000 },
        ),
      ).toEqual({ kind: "unlimited", used: "2.00", label: t(locale, "credits.unboundedOwn") });
      expect(
        usageCeilingDisplay(
          locale,
          { used_rp: 2000 },
          { owned: false, quotaError: true, ceilingRp: null, rpPerCredit: 1000 },
        ),
      ).toEqual({ kind: "text", text: t(locale, "bots.monthUnknown") });
      expect(
        usageCeilingDisplay(locale, null, { owned: false, quotaError: false, ceilingRp: 5000 }),
      ).toEqual({ kind: "text", text: t(locale, "bots.monthNone") });
    },
  );
});

// ------------------------------------------ default-App selector (S5/S6/S9)

const selectorPayload = (overrides: Partial<AppsPayload> = {}): AppsPayload => ({
  viewer: { login: "mallory", role: "admin" },
  apps: [
    app({ github_app_id: 101, bot_id: "bot-1", github_name: "First App", github_slug: "first" }),
    app({ github_app_id: 102, bot_id: "bot-2", github_name: "Second App", github_slug: "second" }),
  ],
  shared_bots: [],
  available_apps: [],
  default_app: { bot_id: "bot-2", github_app_id: 102, platform_app: null },
  month_plan_rp: null,
  quota_error: false,
  ...overrides,
});

function renderApps(payload: AppsPayload, write: Partial<DefaultAppWrite> = {}): string {
  return withLocation("/dashboard/acme/apps", () =>
    renderToStaticMarkup(
      createElement(AppsView, {
        locale: "en",
        state: "ok",
        payload,
        canCreate: true,
        onRetry: () => {},
        defaultApp: {
          planFixed: false,
          saving: false,
          saved: false,
          failure: null,
          onChoose: () => {},
          ...write,
        },
      }),
    ),
  );
}

describe("default-App selector", () => {
  test("an owner/admin gets the labelled selector and no fixed-rule line", () => {
    const markup = renderApps(selectorPayload());
    expect(markup).toContain(t("en", "apps.defaultApp.label"));
    expect(markup).toContain('role="combobox"');
    expect(markup).not.toContain(t("en", "apps.defaultApp.planFixed"));
  });

  test("Free states the fixed rule and renders no control (S5)", () => {
    const markup = renderApps(selectorPayload(), { planFixed: true });
    expect(markup).toContain(t("en", "apps.defaultApp.planFixed"));
    expect(markup).not.toContain('data-slot="default-app"');
    expect(markup).not.toContain('role="combobox"');
  });

  test("a single visible App states the rule instead of a dead selector", () => {
    const markup = renderApps(
      selectorPayload({
        apps: [app({ github_app_id: 101, bot_id: "bot-1", github_name: "Only App", github_slug: "only" })],
        default_app: null,
      }),
    );
    expect(markup).toContain('data-slot="default-app-single"');
    expect(markup).toContain("Only App");
    expect(markup).not.toContain('role="combobox"');
    expect(markup).not.toContain(t("en", "common.saveFailed"));
  });

  test("single-App selector offers a save button only for an official workspace's shared active owned App not yet stored as platform default", () => {
    const officialUnstoredShared = renderApps(
      selectorPayload({
        apps: [
          app({
            github_app_id: 101,
            bot_id: "bot-1",
            github_name: "Only App",
            owned: true,
            scope: "shared",
            status: "active",
          }),
        ],
        default_app: { bot_id: "bot-1", github_app_id: 101, official_workspace: true, platform_app: null },
      }),
    );
    expect(officialUnstoredShared).toContain('data-slot="default-app-save"');
    expect(officialUnstoredShared).toContain(t("en", "apps.defaultApp.save"));

    // Non-official Pro / self-hosted workspace with platform_app === null must NOT show the save button.
    const nonOfficialOrSelfHosted = renderApps(
      selectorPayload({
        apps: [
          app({
            github_app_id: 101,
            bot_id: "bot-1",
            github_name: "Only App",
            owned: true,
            scope: "owned",
            status: "active",
          }),
        ],
        default_app: { bot_id: "bot-1", github_app_id: 101, official_workspace: false, platform_app: null },
      }),
    );
    expect(nonOfficialOrSelfHosted).toContain('data-slot="default-app-single"');
    expect(nonOfficialOrSelfHosted).not.toContain('data-slot="default-app-save"');

    // Official workspace whose sole owned active App is still unshared must NOT offer a button that 409s,
    // even when default_app.bot_id differs (e.g. null).
    for (const default_app of [
      { bot_id: "bot-1", github_app_id: 101, official_workspace: true, platform_app: null },
      { bot_id: null, github_app_id: null, official_workspace: true, platform_app: null },
    ]) {
      const officialUnshared = renderApps(
        selectorPayload({
          apps: [
            app({
              github_app_id: 101,
              bot_id: "bot-1",
              github_name: "Only App",
              owned: true,
              scope: "owned",
              status: "active",
            }),
          ],
          default_app,
        }),
      );
      expect(officialUnshared).not.toContain('data-slot="default-app-save"');
    }

    const alreadyStored = renderApps(
      selectorPayload({
        apps: [
          app({
            github_app_id: 101,
            bot_id: "bot-1",
            github_name: "Only App",
            owned: true,
            scope: "shared",
            status: "active",
          }),
        ],
        default_app: {
          bot_id: "bot-1",
          github_app_id: 101,
          official_workspace: true,
          platform_app: { id: "bot-1", github_app_id: 101, name: "Only App", slug: "only", installed: true },
        },
      }),
    );
    expect(alreadyStored).not.toContain('data-slot="default-app-save"');

    const installedOnly = renderApps(
      selectorPayload({
        apps: [
          app({
            github_app_id: 101,
            bot_id: "bot-1",
            github_name: "Only App",
            owned: false,
            scope: "shared",
            status: "active",
          }),
        ],
        default_app: { bot_id: "bot-1", github_app_id: 101, official_workspace: true, platform_app: null },
      }),
    );
    expect(installedOnly).not.toContain('data-slot="default-app-save"');

    const disabled = renderApps(
      selectorPayload({
        apps: [
          app({
            github_app_id: 101,
            bot_id: "bot-1",
            github_name: "Only App",
            owned: true,
            scope: "shared",
            status: "disabled",
          }),
        ],
        default_app: { bot_id: "bot-1", github_app_id: 101, official_workspace: true, platform_app: null },
      }),
    );
    expect(disabled).not.toContain('data-slot="default-app-save"');
  });

  test("a member renders neither the control nor the Free statement", () => {
    for (const planFixed of [false, true]) {
      const markup = renderApps(selectorPayload({ viewer: { login: "mallory", role: "member" } }), {
        planFixed,
      });
      expect(markup).not.toContain('role="combobox"');
      expect(markup).not.toContain(t("en", "apps.defaultApp.planFixed"));
    }
  });
});

const PRO_BOOT: SpaBoot = {
  locale: "en",
  login: "mallory",
  name: null,
  workspaceRef: "acme",
  memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }],
};

async function pickDefaultApp(win: DomWindow, label: string): Promise<void> {
  const trigger = win.document.querySelector('[data-slot="default-app"] input[role="combobox"]');
  await act(async () => {
    trigger?.dispatchEvent(
      new win.PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: "mouse",
      }),
    );
    trigger?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  const option = [...win.document.querySelectorAll('[role="option"]')].find(
    (node) => node.textContent === label,
  );
  await act(async () => {
    option?.dispatchEvent(
      new win.PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: "mouse",
      }),
    );
    option?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
}

async function mountApps(
  boot: SpaBoot,
  payload: AppsPayload,
  answer: unknown = payload,
  url = "http://localhost/dashboard/acme/apps",
) {
  const { win, cleanup } = installDom(url);
  const realFetch = globalThis.fetch;
  const sent: Array<{ url: string; method: string; body: string | null }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const wire = {
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : null,
    };
    sent.push(wire);
    return new Response(JSON.stringify(wire.method === "PATCH" ? answer : payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(createElement(AppsPage, { boot })));
  for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
  return {
    win,
    sent,
    trigger: (): string =>
      (container.querySelector('[data-slot="default-app"] input[role="combobox"]') as unknown as { value: string } | null)?.value ?? "",
    text: (): string => container.textContent ?? "",
    pick: (label: string): Promise<void> => pickDefaultApp(win, label),
    unmount: async (): Promise<void> => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

describe("default-App selector (mounted)", () => {
  test("Free manager sees the fixed rule only; a member and an unknown plan see no control", async () => {
    const free = await mountApps(
      {
        ...PRO_BOOT,
        memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
      },
      selectorPayload(),
    );
    try {
      expect(free.trigger()).toBe("");
      expect(free.text()).toContain(t("en", "apps.defaultApp.planFixed"));
    } finally {
      await free.unmount();
    }

    const member = await mountApps(
      {
        ...PRO_BOOT,
        memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "member", plan: "Pro", planId: "pro" }],
      },
      selectorPayload({ viewer: { login: "mallory", role: "member" } }),
    );
    try {
      expect(member.trigger()).toBe("");
      expect(member.text()).not.toContain(t("en", "apps.defaultApp.planFixed"));
    } finally {
      await member.unmount();
    }

    // Fail closed: a boot that lists no membership cannot name a plan.
    const unknownPlan = await mountApps(
      { locale: "en", login: "mallory", name: null, workspaceRef: "acme" },
      selectorPayload(),
    );
    try {
      expect(unknownPlan.trigger()).toBe("");
      expect(unknownPlan.text()).not.toContain(t("en", "apps.defaultApp.planFixed"));
    } finally {
      await unknownPlan.unmount();
    }
  });

  test("the addressed Pro workspace decides, not the Free first row", async () => {
    const view = await mountApps(
      {
        ...PRO_BOOT,
        memberships: [
          { id: "beta", slug: "beta", name: "Beta", role: "owner", plan: "Free", planId: "free" },
          { id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" },
        ],
      },
      selectorPayload(),
      { default_app: { bot_id: "bot-1", github_app_id: 101, platform_app: null } },
      "http://localhost/dashboard/apps",
    );
    try {
      expect(view.trigger()).toContain("Second App");
      await view.pick("First App");
      const write = view.sent.find((wire) => wire.method === "PATCH");
      expect(write?.url).toBe("/dashboard/api/default-app");
      expect(write?.body).toBe(JSON.stringify({ bot_id: "bot-1" }));
      expect(view.trigger()).toContain("First App");
    } finally {
      await view.unmount();
    }
  });

  test("an explicit unmatched ref renders no plan-derived control", async () => {
    const view = await mountApps(
      {
        ...PRO_BOOT,
        memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }],
      },
      selectorPayload(),
      undefined,
      "http://localhost/dashboard/ghost/apps",
    );
    try {
      expect(view.trigger()).toBe("");
      expect(view.text()).not.toContain(t("en", "apps.defaultApp.planFixed"));
      expect(view.text()).not.toContain(t("en", "apps.defaultApp.label"));
    } finally {
      await view.unmount();
    }
  });

  test("the addressed Free workspace decides, not the paid first row", async () => {
    const view = await mountApps(
      {
        ...PRO_BOOT,
        memberships: [
          { id: "beta", slug: "beta", name: "Beta", role: "owner", plan: "Pro", planId: "pro" },
          { id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" },
        ],
      },
      selectorPayload(),
      undefined,
      "http://localhost/dashboard/apps",
    );
    try {
      expect(view.trigger()).toBe("");
      expect(view.text()).toContain(t("en", "apps.defaultApp.planFixed"));
    } finally {
      await view.unmount();
    }
  });

  test("a ref-less mount with no addressed workspace borrows no first-row plan", async () => {
    const view = await mountApps(
      {
        ...PRO_BOOT,
        workspaceRef: undefined,
        memberships: [
          { id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" },
          { id: "beta", slug: "beta", name: "Beta", role: "owner", plan: "Pro", planId: "pro" },
        ],
      },
      selectorPayload(),
      undefined,
      "http://localhost/dashboard/apps",
    );
    try {
      // No plan fact for the page's own request: neither the Free rule nor a
      // writable selector may borrow rows[0].
      expect(view.text()).not.toContain(t("en", "apps.defaultApp.planFixed"));
      expect(view.text()).not.toContain(t("en", "apps.defaultApp.label"));
      expect(view.trigger()).toBe("");
    } finally {
      await view.unmount();
    }
  });

  test("the write re-renders from the returned block, not the chosen row", async () => {
    const view = await mountApps(
      PRO_BOOT,
      selectorPayload({
        apps: [
          ...selectorPayload().apps,
          app({ github_app_id: 103, bot_id: "bot-3", github_name: "Third App", github_slug: "third" }),
        ],
        default_app: { bot_id: "bot-1", github_app_id: 101, platform_app: null },
      }),
      // The server re-resolves to a third App: neither the initial bot-1 nor
      // the chosen bot-2, so an echo of either (or an ignored answer) shows.
      { default_app: { bot_id: "bot-3", github_app_id: 103, platform_app: null } },
    );
    try {
      expect(view.trigger()).toContain("First App");
      await view.pick("Second App");
      const write = view.sent.find((wire) => wire.method === "PATCH");
      expect(write?.url).toBe("/dashboard/acme/api/default-app");
      expect(write?.body).toBe(JSON.stringify({ bot_id: "bot-2" }));
      expect(view.trigger()).toContain("Third App");
      expect(view.trigger()).not.toContain("First App");
      expect(view.trigger()).not.toContain("Second App");
      expect(view.text()).toContain(t("en", "apps.defaultApp.saved"));
    } finally {
      await view.unmount();
    }
  });

  test("opens on the first visible App when the stored default is stale", async () => {
    const view = await mountApps(
      PRO_BOOT,
      selectorPayload({ default_app: { bot_id: "bot-gone", github_app_id: 999, platform_app: null } }),
    );
    try {
      expect(view.trigger()).toContain("First App");
    } finally {
      await view.unmount();
    }
  });

  test("single-App save button persists official default_app_id in one click and clears once platform_app resolves", async () => {
    const view = await mountApps(
      PRO_BOOT,
      selectorPayload({
        apps: [
          app({
            github_app_id: 101,
            bot_id: "bot-1",
            github_name: "Only App",
            owned: true,
            scope: "shared",
            status: "active",
          }),
        ],
        default_app: { bot_id: "bot-1", github_app_id: 101, official_workspace: true, platform_app: null },
      }),
      {
        default_app: {
          bot_id: "bot-1",
          github_app_id: 101,
          official_workspace: true,
          platform_app: { id: "bot-1", github_app_id: 101, name: "Only App", slug: "first", installed: true },
        },
      },
    );
    try {
      const saveBtn = view.win.document.querySelector('[data-slot="default-app-save"]');
      expect(saveBtn).not.toBeNull();
      await act(async () => {
        saveBtn?.dispatchEvent(new view.win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});

      const write = view.sent.find((wire) => wire.method === "PATCH");
      expect(write?.url).toBe("/dashboard/acme/api/default-app");
      expect(write?.body).toBe(JSON.stringify({ bot_id: "bot-1" }));
      expect(view.win.document.querySelector('[data-slot="default-app-save"]')).toBeNull();
      expect(view.text()).toContain(t("en", "apps.defaultApp.saved"));
    } finally {
      await view.unmount();
    }
  });

  test("multi-App official workspace with unstored platform default also offers 1-click save beside the dropdown", async () => {
    const view = await mountApps(
      PRO_BOOT,
      selectorPayload({
        apps: [
          app({
            github_app_id: 101,
            bot_id: "bot-1",
            github_name: "First App",
            owned: true,
            scope: "shared",
            status: "active",
          }),
          app({
            github_app_id: 102,
            bot_id: "bot-2",
            github_name: "Second App",
            owned: true,
            scope: "owned",
            status: "active",
          }),
        ],
        default_app: { bot_id: "bot-1", github_app_id: 101, official_workspace: true, platform_app: null },
      }),
      {
        default_app: {
          bot_id: "bot-1",
          github_app_id: 101,
          official_workspace: true,
          platform_app: { id: "bot-1", github_app_id: 101, name: "First App", slug: "first", installed: true },
        },
      },
    );
    try {
      expect(view.trigger()).toContain("First App");
      const saveBtn = view.win.document.querySelector('[data-slot="default-app-save"]');
      expect(saveBtn).not.toBeNull();
      await act(async () => {
        saveBtn?.dispatchEvent(new view.win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});

      const write = view.sent.find((wire) => wire.method === "PATCH");
      expect(write?.url).toBe("/dashboard/acme/api/default-app");
      expect(write?.body).toBe(JSON.stringify({ bot_id: "bot-1" }));
      expect(view.win.document.querySelector('[data-slot="default-app-save"]')).toBeNull();
      expect(view.text()).toContain(t("en", "apps.defaultApp.saved"));
    } finally {
      await view.unmount();
    }
  });

  test("non-official or self-hosted single-App workspace with platform_app null renders plain display with no save button", async () => {
    const view = await mountApps(
      PRO_BOOT,
      selectorPayload({
        apps: [
          app({
            github_app_id: 101,
            bot_id: "bot-1",
            github_name: "Only App",
            owned: true,
            scope: "owned",
            status: "active",
          }),
        ],
        default_app: { bot_id: "bot-1", github_app_id: 101, official_workspace: false, platform_app: null },
      }),
    );
    try {
      expect(view.win.document.querySelector('[data-slot="default-app-single"]')?.textContent).toContain("Only App");
      expect(view.win.document.querySelector('[data-slot="default-app-save"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });
});

/**
 * The default-App face's visible text: the selector's trigger when the
 * workspace offers a choice, or the single-App static rule's statement.
 */
function defaultAppText(container: {
  querySelector(selector: string): { textContent: string | null; value?: string } | null;
}): string {
  return (
    container.querySelector('[data-slot="default-app"] input[role="combobox"]')?.value ??
    container.querySelector('[data-slot="default-app-single"]')?.textContent ??
    ""
  );
}

describe("default-App write across a workspace switch (F6)", () => {
  test("a late answer for the previous workspace is dropped", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const realFetch = globalThis.fetch;
    let release: (value: Response) => void = () => {};
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const acmePayload = selectorPayload();
    const betaPayload = selectorPayload({
      apps: [app({ github_app_id: 201, bot_id: "beta-1", github_name: "Beta App", github_slug: "beta" })],
      default_app: { bot_id: "beta-1", github_app_id: 201, platform_app: null },
    });
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (init?.method === "PATCH") return held;
      const body = String(input).includes("/dashboard/beta/") ? betaPayload : acmePayload;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const boot: SpaBoot = {
      ...PRO_BOOT,
      memberships: [
        { id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" },
        { id: "beta", slug: "beta", name: "Beta", role: "owner", plan: "Pro", planId: "pro" },
      ],
    };
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async (): Promise<void> => {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
    };
    const trigger = (): string => defaultAppText(container);
    try {
      await act(async () => root.render(createElement(AppsPage, { boot })));
      await settle();
      expect(trigger()).toContain("Second App");

      await pickDefaultApp(win, "First App");
      win.history.pushState(null, "", "/dashboard/beta/apps");
      await act(async () => root.render(createElement(AppsPage, { boot })));
      await settle();
      expect(trigger()).toContain("Beta App");

      release(
        new Response(
          JSON.stringify({ default_app: { bot_id: "bot-2", github_app_id: 102, platform_app: null } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await settle();
      expect(trigger()).toContain("Beta App");
      expect(container.textContent ?? "").not.toContain(t("en", "apps.defaultApp.saved"));
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});

describe("default-App write after an A→B→A switch (F6)", () => {
  test("a stale A response that arrives last cannot overwrite the newer A save", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const realFetch = globalThis.fetch;
    const pendingWrites: Array<(value: Response) => void> = [];
    const acmePayload = selectorPayload();
    const betaPayload = selectorPayload({
      apps: [app({ github_app_id: 201, bot_id: "beta-1", github_name: "Beta App", github_slug: "beta" })],
      default_app: { bot_id: "beta-1", github_app_id: 201, platform_app: null },
    });
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        return await new Promise<Response>((resolve) => pendingWrites.push(resolve));
      }
      const body = String(input).includes("/dashboard/beta/") ? betaPayload : acmePayload;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const boot: SpaBoot = {
      ...PRO_BOOT,
      memberships: [
        { id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" },
        { id: "beta", slug: "beta", name: "Beta", role: "owner", plan: "Pro", planId: "pro" },
      ],
    };
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async (): Promise<void> => {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
    };
    const trigger = (): string => defaultAppText(container);
    const answer = (botId: string, githubAppId: number): Response =>
      new Response(JSON.stringify({ default_app: { bot_id: botId, github_app_id: githubAppId, platform_app: null } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    try {
      await act(async () => root.render(createElement(AppsPage, { boot })));
      await settle();
      expect(trigger()).toContain("Second App");

      // First A save; its answer is held.
      await pickDefaultApp(win, "First App");
      win.history.pushState(null, "", "/dashboard/beta/apps");
      await act(async () => root.render(createElement(AppsPage, { boot })));
      await settle();
      expect(trigger()).toContain("Beta App");

      win.history.pushState(null, "", "/dashboard/acme/apps");
      await act(async () => root.render(createElement(AppsPage, { boot })));
      await settle();
      expect(trigger()).toContain("Second App");

      // Second A save; its answer lands first, then the older one lands last.
      await pickDefaultApp(win, "First App");
      pendingWrites[1]?.(answer("bot-1", 101));
      await settle();
      expect(trigger()).toContain("First App");

      pendingWrites[0]?.(answer("bot-2", 102));
      await settle();
      expect(trigger()).toContain("First App");
      expect(trigger()).not.toContain("Second App");
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});

describe("Apps list read after a workspace switch (F-006)", () => {
  test("a late read from the workspace left behind cannot replace the current list", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const realFetch = globalThis.fetch;
    let releaseAcme: (value: Response) => void = () => {};
    const heldAcme = new Promise<Response>((resolve) => {
      releaseAcme = resolve;
    });
    const acmePayload = selectorPayload();
    const betaPayload = selectorPayload({
      apps: [app({ github_app_id: 201, bot_id: "beta-1", github_name: "Beta App", github_slug: "beta" })],
      default_app: { bot_id: "beta-1", github_app_id: 201, platform_app: null },
    });
    globalThis.fetch = (async (input: unknown) => {
      return String(input).includes("/dashboard/beta/")
        ? new Response(JSON.stringify(betaPayload), { status: 200, headers: { "Content-Type": "application/json" } })
        : heldAcme;
    }) as unknown as typeof fetch;
    const boot: SpaBoot = {
      ...PRO_BOOT,
      memberships: [
        { id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" },
        { id: "beta", slug: "beta", name: "Beta", role: "owner", plan: "Pro", planId: "pro" },
      ],
    };
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async (): Promise<void> => {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
    };
    const trigger = (): string => defaultAppText(container);
    try {
      await act(async () => root.render(createElement(AppsPage, { boot })));
      await settle();
      win.history.pushState(null, "", "/dashboard/beta/apps");
      await act(async () => root.render(createElement(AppsPage, { boot })));
      await settle();
      expect(trigger()).toContain("Beta App");

      releaseAcme(
        new Response(JSON.stringify(acmePayload), { status: 200, headers: { "Content-Type": "application/json" } }),
      );
      await settle();
      expect(trigger()).toContain("Beta App");
      expect(trigger()).not.toContain("Second App");
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});
