/**
 * The Apps address contract after the IA change: the Installed/Created tabs
 * retired, so a bookmark naming one loses that spelling and nothing else —
 * the card's `install` intent and every unrelated parameter stay. Membership is
 * a served card fact, never inferred from `apps[].installed` or a Bot, and an
 * owned App is correctly discoverable above while it stays manageable below.
 */
import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { t, isDictionaryKey } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { AppsPage, AppsView, withoutRetiredListTab } from "../../src/spa/pages/AppsPage";
import type { AppsPayload, AvailableAppCard } from "../../src/spa/pages/data";
import { withLocation } from "./browser-stub";
import { installDom, withMarkup } from "./dom";

const card = (overrides: Partial<AvailableAppCard> = {}): AvailableAppCard => ({
  id: "app-1",
  github_app_id: 101,
  name: "Demo App",
  slug: "demo-app",
  avatar_url: null,
  description: null,
  owner_workspace_name: "Acme",
  owned: true,
  is_platform: false,
  installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 },
  pending_installations: [],
  ...overrides,
});

const appRow = (overrides: Partial<AppsPayload["apps"][number]> = {}): AppsPayload["apps"][number] => ({
  github_app_id: 101,
  owned: true,
  installed: false,
  month: null,
  github_slug: "demo-app",
  github_name: "Demo App",
  github_avatar_url: null,
  status: "active",
  review_enabled: 1,
  created_by: "mallory",
  health: { latest: null, rejected24h: 0 },
  ...overrides,
});

const payload = (cards: AvailableAppCard[], extra: Partial<AppsPayload> = {}): AppsPayload => ({
  viewer: { login: "mallory", role: "admin" },
  apps: [],
  available_apps: cards,
  shared_bots: [],
  default_app: { bot_id: null, github_app_id: null, platform_app: null },
  month_plan_rp: null,
  ...extra,
});

const render = (data: AppsPayload): string =>
  withLocation("/dashboard/acme/apps", () =>
    renderToStaticMarkup(
      createElement(AppsView, {
        locale: "en",
        state: "ok",
        payload: data,
        canCreate: true,
        claimWorkspaceId: "ws_a",
        onRetry: () => {},
      }),
    ),
  );

const BOOT: SpaBoot = {
  locale: "en",
  login: "octocat",
  name: "The Octocat",
  workspaceRef: "acme",
  canCreateApp: true,
  memberships: [{ id: "ws_a", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }],
};

describe("the retired list tabs", () => {
  test("installed and created are removed from the address, other state kept", () => {
    const cases: Array<[string, string | null]> = [
      ["?tab=installed", "/dashboard/acme/apps"],
      ["?tab=created", "/dashboard/acme/apps"],
      ["?tab=created&install=42", "/dashboard/acme/apps?install=42"],
      ["?foo=1&tab=installed&install=42", "/dashboard/acme/apps?foo=1&install=42"],
      ["?install=42", null],
      ["?foo=1", null],
      // The legacy bots tab belongs to its redirect, not to this normalisation.
      ["?tab=bots", null],
    ];
    for (const [search, expected] of cases) {
      expect(withLocation(`/dashboard/acme/apps${search}`, () => withoutRetiredListTab())).toBe(expected);
    }
  });

  test("the address fragment survives the retirement untouched", () => {
    const at = (search: string, hash: string, expected: string | null): void => {
      expect(
        withLocation(`/dashboard/acme/apps${search}${hash}`, () => withoutRetiredListTab()),
      ).toBe(expected);
    };
    at("?tab=created", "#available", "/dashboard/acme/apps#available");
    at("?tab=installed&install=42", "#available", "/dashboard/acme/apps?install=42#available");
    at("?install=42", "#available", null);
  });

  test("mounting on a retired tab rewrites the address in place", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps?tab=created&install=42");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(payload([card()])), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(createElement(AppsPage, { boot: BOOT })));
      await act(async () => {});
      // The install intent survives; only the retired tab spelling is gone.
      expect(win.location.search).toBe("?install=42");
    } finally {
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

describe("membership is a card fact, never inferred locally", () => {
  test("an App row marked installed does not make its card installed", () => {
    const html = render(payload([card()], { apps: [appRow({ installed: true })] }));
    expect(html).toContain(t("en", "apps.cardStateNotInstalled"));
    expect(html).not.toContain(t("en", "apps.cardStateInstalled"));
  });

  test("an App row without a card never invents one", async () => {
    const html = render(payload([], { apps: [appRow({ installed: true })] }));
    await withMarkup(html, (container) => {
      expect(container.querySelectorAll('[data-slot="available-app-card"]')).toHaveLength(0);
      // It is still manageable below, where ownership — not installation — is the fact.
      expect(container.textContent).toContain("Demo App");
    });
  });

  test("an owned App is discoverable above and manageable below", async () => {
    const html = render(payload([card()], { apps: [appRow()] }));
    await withMarkup(html, (container) => {
      const cards = container.querySelectorAll('[data-slot="available-app-card"]');
      expect(cards).toHaveLength(1);
      expect(container.querySelector('a[href="/dashboard/acme/apps/101?from=created"]')).not.toBeNull();
    });
  });

  test("a pending candidate names its App from the card, never a local id", async () => {
    const html = render(
      payload([
        card({
          id: "app-local-1",
          pending_installations: [
            {
              installation_id: 9,
              account_login: "acme",
              seen_at: "2026-12-01T00:00:00Z",
              app_id: "app-local-1",
              app_github_app_id: 101,
              app_name: "Row Label",
              can_bind: true,
              claim_mode: "installation",
            },
          ],
        }),
      ]),
    );
    await withMarkup(html, (container) => {
      const rendered = container.querySelector('[data-slot="available-app-card"]')?.textContent ?? "";
      // The App identity is the served card's; the candidate row contributes
      // only the account it belongs to.
      expect(rendered).toContain("Demo App");
      expect(rendered).toContain("acme");
      // The row's local ids address data, never copy.
      expect(rendered).not.toContain("Row Label");
      expect(rendered).not.toContain("app-local-1");
    });
  });
});

describe("the two section headings", () => {
  test("both sections are titled, in reading order, with no tab strip", () => {
    const html = render(payload([card()]));
    const available = html.indexOf(t("en", "apps.availableTitle"));
    const created = html.indexOf(t("en", "apps.createdTitle"));
    expect(available).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(available);
    expect(html.match(/role="tab"/g) ?? []).toHaveLength(0);
    // The list-tab copy is retired from the dictionary, so it cannot come back
    // through a stale caller either.
    expect(isDictionaryKey("apps.tabInstalled")).toBe(false);
    expect(isDictionaryKey("apps.tabCreated")).toBe(false);
  });
});
