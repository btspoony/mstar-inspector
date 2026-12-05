/**
 * T5 — the Apps page's two stacked sections. These are behavioural pins on the
 * C1 payload: AVAILABLE APPS renders one card per server-served identity
 * (platform first, server order, never a second catalog), each card states one
 * of the three installation facts with its own action, the pending account
 * candidates ride on their card, and MY CREATED below keeps the owned-App list
 * with the ONE creation action. No tabs, no header metrics, no header create.
 */
import { describe, expect, jest, spyOn, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { type Element as DomElement } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { AppsPage, AppsView } from "../../src/spa/pages/AppsPage";
import type { AppsPayload, AvailableAppCard, PendingBindRow } from "../../src/spa/pages/data";
import { PREFETCH_INTENT_MS } from "../../src/spa/query-cache";
import { withLocation } from "./browser-stub";
import { installDom, withMarkup } from "./dom";

const card = (overrides: Partial<AvailableAppCard> = {}): AvailableAppCard => ({
  id: "app-1",
  github_app_id: 101,
  name: "Demo App",
  slug: "demo-app",
  avatar_url: null,
  description: "Reviews with the demo Bot.",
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
  // A resolved read always states the default block; `null` is the platform
  // fact, never a missing field.
  default_app: { bot_id: null, github_app_id: null, platform_app: null },
  // The route always states the plan fact: `null` is its known-unlimited
  // spelling, and a payload without it is the unknown state.
  month_plan_rp: null,
  ...extra,
});

type ViewOverrides = {
  canCreate?: boolean;
  canManage?: boolean;
  createBlock?: "plan" | "role" | "workspace" | null;
  claimWorkspaceId?: string | null;
};

const render = (data: AppsPayload, overrides: ViewOverrides = {}): string =>
  withLocation("/dashboard/acme/apps", () =>
    renderToStaticMarkup(
      createElement(AppsView, {
        locale: "en",
        state: "ok",
        payload: data,
        canCreate: overrides.canCreate ?? true,
        canManage: overrides.canManage,
        createBlock: overrides.createBlock,
        claimWorkspaceId: overrides.claimWorkspaceId ?? "ws_a",
        onRetry: () => {},
      }),
    ),
  );

const PENDING: PendingBindRow = {
  installation_id: 88123,
  account_login: "acme-org",
  seen_at: "2026-12-01T08:14:00Z",
  app_id: "app-1",
  app_github_app_id: 101,
  app_name: "Demo App",
  can_bind: true,
  claim_mode: "installation",
};

const BOOT: SpaBoot = {
  locale: "en",
  login: "octocat",
  name: "The Octocat",
  workspaceRef: "acme",
  canCreateApp: true,
  memberships: [{ id: "ws_a", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }],
};

describe("two stacked sections, no tabs", () => {
  test("the available section reads above the created list and no tab strip renders", () => {
    const html = render(payload([card()]));
    const available = html.indexOf(t("en", "apps.availableTitle"));
    const created = html.indexOf(t("en", "apps.createdTitle"));
    expect(available).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(available);
    expect(html).not.toContain('role="tab"');
    expect(html).not.toContain('data-slot="tabs"');
  });

  test("the header states the page title and description only", async () => {
    const html = render(payload([card()]));
    expect(html).toContain(t("en", "apps.heading"));
    expect(html).toContain(t("en", "apps.headingDescription"));
    expect(html).not.toContain('data-slot="metric-band"');
    await withMarkup(html, (container) => {
      const header = container.querySelector('[data-slot="page-header"]');
      expect(header).not.toBeNull();
      // Neither a create control nor a metric figure stands in the header.
      expect(header?.querySelectorAll("button")).toHaveLength(0);
      expect(header?.querySelectorAll("form")).toHaveLength(0);
    });
  });
});

describe("one card per available App", () => {
  test("the cards follow the server's order and keep the platform App first", async () => {
    const html = render(
      payload([
        card({ id: "app-platform", github_app_id: 900, name: "Platform App", is_platform: true }),
        card({ id: "app-zeta", github_app_id: 202, name: "Zeta App" }),
        card({ id: "app-alpha", github_app_id: 303, name: "Alpha App" }),
      ]),
    );
    await withMarkup(html, (container) => {
      const ids = [...container.querySelectorAll('[data-slot="available-app-card"]')].map((node) =>
        node.getAttribute("data-app-id"),
      );
      // The client renders the served order; it invents no second catalog.
      expect(ids).toEqual(["app-platform", "app-zeta", "app-alpha"]);
    });
  });

  test("the official card says so, and every card states its GitHub App id and owner", async () => {
    const html = render(
      payload([
        card({ id: "app-platform", github_app_id: 901, name: "Primary App", is_platform: true }),
        card({ id: "app-2", github_app_id: 202, name: "Second App", owner_workspace_name: "Beta" }),
      ]),
    );
    // The badge belongs to the official card alone — a card NAMED "Platform"
    // says nothing about its status.
    await withMarkup(html, (container) => {
      const badges = [...container.querySelectorAll('[data-slot="available-app-card"]')].map(
        (node) =>
          [...node.querySelectorAll("span")].filter(
            (span) => span.textContent === t("en", "apps.cardPlatform"),
          ).length,
      );
      expect(badges).toEqual([1, 0]);
    });
    expect(html).toContain(t("en", "apps.appId", { id: 202 }));
    expect(html).toContain(t("en", "apps.cardOwner", { workspace: "Beta" }));
    // A card states one installation fact, and only one.
    expect(html).toContain(t("en", "apps.cardStateNotInstalled"));
  });
});

describe("three installation facts and their actions", () => {
  test("not installed offers Install", () => {
    const html = render(payload([card()]));
    expect(html).toContain(t("en", "apps.cardStateNotInstalled"));
    expect(html).toContain(t("en", "apps.cardInstall"));
    expect(html).not.toContain(t("en", "apps.cardStatePending"));
  });

  test("a claim step reads as incomplete and offers Continue", () => {
    const html = render(
      payload([
        card({
          installation: { state: "pending", next_step: "claim", confirmed: false, ready_bot_count: 0 },
        }),
      ]),
    );
    expect(html).toContain(t("en", "apps.cardStatePending"));
    expect(html).toContain(t("en", "apps.cardContinue"));
    expect(html).toContain(t("en", "apps.cardNextClaim"));
    expect(html).not.toContain(t("en", "apps.cardStateInstalled"));
  });

  test("a Bot step reads as incomplete and names the Bot selection", () => {
    const html = render(
      payload([
        card({
          installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 2 },
        }),
      ]),
    );
    expect(html).toContain(t("en", "apps.cardStatePending"));
    expect(html).toContain(t("en", "apps.cardContinue"));
    expect(html).toContain(t("en", "apps.cardNextBots"));
    expect(html).not.toContain(t("en", "apps.cardNextClaim"));
  });

  test("an installed App opens its existing detail face", () => {
    const html = render(
      payload([
        card({
          installation: { state: "installed", next_step: null, confirmed: true, ready_bot_count: 1 },
        }),
      ]),
    );
    expect(html).toContain(t("en", "apps.cardStateInstalled"));
    expect(html).toContain('href="/dashboard/acme/apps/101?from=installed"');
    expect(html).toContain(t("en", "apps.cardOpen"));
    // An installed App is never sent back through the install step.
    expect(html).not.toContain("?install=");
  });
});

describe("the card action is the scoped continuation", () => {
  test("Install navigates to the Apps page carrying the numeric GitHub App id", () => {
    const html = render(payload([card()]));
    expect(html).toContain(`href="/dashboard/acme/apps?install=101"`);
    expect(html).toContain('data-slot="app-card-continue"');
  });

  test("the address keeps unrelated search state, the fragment and every install intent already there", async () => {
    const { win, cleanup } = installDom(
      "http://localhost/dashboard/acme/apps?foo=1&tab=created&install=9#available",
    );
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
      const action = container.querySelector('[data-slot="app-card-continue"]');
      // The retired list tab is dropped; the unrelated parameter, the fragment
      // and the card's own install intent survive.
      expect(action?.getAttribute("href")).toBe("/dashboard/acme/apps?foo=1&install=101#available");
      // The address itself is normalised on arrival, losing nothing else.
      expect(win.location.search).toBe("?foo=1&install=9");
      expect(win.location.hash).toBe("#available");
    } finally {
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

describe("members read the cards without an action", () => {
  test("no install, continue or claim control renders for a member", () => {
    const html = render(
      payload([
        card({
          installation: { state: "pending", next_step: "claim", confirmed: false, ready_bot_count: 0 },
          pending_installations: [{ ...PENDING, can_bind: false }],
        }),
      ]),
      { canManage: false, canCreate: false, createBlock: "role" },
    );
    expect(html).toContain(t("en", "apps.cardStatePending"));
    expect(html).toContain(t("en", "apps.cardManager"));
    expect(html).not.toContain('data-slot="app-card-continue"');
    expect(html).not.toContain(t("en", "settings.claimAction"));
  });
});

/** Mount the page over a stubbed list read and return the claim controls. */
async function mountCards(data: AppsPayload, boot: SpaBoot = BOOT) {
  const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
  const realFetch = globalThis.fetch;
  const sent: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    sent.push({ url: String(input), method: init?.method ?? "GET" });
    if ((init?.method ?? "GET") === "POST") return new Response('{"error":"unknown app"}', { status: 404 });
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(createElement(AppsPage, { boot })));
  await act(async () => {});
  const claimButtons = (): DomElement[] =>
    [...win.document.querySelectorAll("button")].filter(
      (node) => node.textContent === t("en", "settings.claimAction"),
    );
  return {
    win,
    sent,
    claimButtons,
    link: (slot: string): DomElement | null => win.document.querySelector(`[data-slot="${slot}"]`),
    text: (): string => win.document.body.textContent ?? "",
    async click(node: DomElement | null | undefined) {
      await act(async () => {
        node?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await act(async () => {});
    },
    async cleanup() {
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

describe("pending account candidates ride on their card", () => {
  test("a legacy shared candidate carries the account and the installation-wide terms", () => {
    const html = render(payload([card({ pending_installations: [PENDING] })]));
    expect(html).toContain("acme-org");
    expect(html).toContain(t("en", "settings.installPending"));
    expect(html).toContain(t("en", "settings.claimExclusive"));
    expect(html).toContain(t("en", "settings.claimIrreversible"));
    expect(html).not.toContain(t("en", "settings.claimRepoEligibility"));
    expect(html.split(t("en", "settings.claimAction")).length - 1).toBe(1);
  });

  test("one claim click posts to the registered bind route and stays on the page", async () => {
    const page = await mountCards(payload([card({ pending_installations: [PENDING] })]));
    try {
      expect(page.claimButtons()).toHaveLength(1);
      await page.click(page.claimButtons()[0]);
      const posts = page.sent.filter((request) => request.method === "POST");
      expect(posts.map((post) => post.url)).toEqual(["/dashboard/acme/api/apps/101/bind-installation"]);
      expect(page.win.location.pathname).toBe("/dashboard/acme/apps");
      expect(page.text()).toContain(t("en", "settings.installBindFailed"));
    } finally {
      await page.cleanup();
    }
  });

  test("a repo-claim candidate enters the scoped setup page instead of binding", async () => {
    const page = await mountCards(
      payload([
        card({
          id: "app-repo",
          pending_installations: [{ ...PENDING, app_id: "app-repo", claim_mode: "repo" }],
        }),
      ]),
    );
    try {
      // No installation-wide bind for an App whose claims are per repository.
      expect(page.claimButtons()).toHaveLength(0);
      const link = page.link("claim-setup");
      expect(link?.getAttribute("href")).toBe("/setup/app-repo?installation_id=88123&workspace=ws_a");
      expect(link?.textContent).toBe(t("en", "settings.claimAction"));
      expect(page.text()).toContain(t("en", "settings.claimRepoEligibility"));
      expect(page.text()).toContain(t("en", "settings.claimIrreversible"));
      await page.click(link);
      expect(page.sent.filter((request) => request.method === "POST")).toHaveLength(0);
    } finally {
      await page.cleanup();
    }
  });

  test("a candidate the server refuses to bind offers no action at all", () => {
    const html = render(payload([card({ pending_installations: [{ ...PENDING, can_bind: false }] })]));
    expect(html).toContain(t("en", "settings.installPending"));
    expect(html).not.toContain(t("en", "settings.claimAction"));
  });

  test("two candidates of one App stay on that App's one card", async () => {
    const html = render(
      payload([
        card({
          pending_installations: [
            { ...PENDING, installation_id: 88001, account_login: "acme-org" },
            { ...PENDING, installation_id: 88002, account_login: "acme-labs" },
          ],
        }),
      ]),
    );
    await withMarkup(html, (container) => {
      const cards = container.querySelectorAll('[data-slot="available-app-card"]');
      expect(cards).toHaveLength(1);
      expect(cards[0]?.textContent).toContain("acme-org");
      expect(cards[0]?.textContent).toContain("acme-labs");
      expect(cards[0]?.querySelectorAll("button")).toHaveLength(2);
    });
  });
});

describe("the honest unavailable faces", () => {
  test("an unsynced App states the missing metadata instead of a dead install link", () => {
    const html = render(payload([card({ slug: null, name: "Unsynced App" })]));
    expect(html).toContain(t("en", "apps.cardMetadata"));
    expect(html).not.toContain("?install=");
  });

  test("when installable cards exist, a missing platform App does not render a contradictory unavailable banner", () => {
    const html = render(payload([card({ id: "app-2", github_app_id: 202, name: "Only App" })]));
    expect(html).not.toContain('data-slot="platform-unavailable"');
    expect(html).not.toContain(t("en", "apps.platformUnavailable"));
    expect(html).toContain("Only App");
  });

  test("a resolved platform App renders no unavailable notice, and an empty catalog renders available-empty only", () => {
    const withCard = render(
      payload([card()], {
        default_app: {
          bot_id: "app-1",
          github_app_id: 101,
          platform_app: { id: "app-1", github_app_id: 101, name: "Demo App", slug: "demo-app", installed: true },
        },
      }),
    );
    expect(withCard).not.toContain(t("en", "apps.platformUnavailable"));

    const emptyCatalog = render(
      payload([], {
        default_app: {
          bot_id: "app-1",
          github_app_id: 101,
          platform_app: { id: "app-1", github_app_id: 101, name: "Demo App", slug: "demo-app", installed: true },
        },
      }),
    );
    expect(emptyCatalog).not.toContain('data-slot="platform-unavailable"');
    expect(emptyCatalog).toContain('data-slot="available-empty"');
    expect(emptyCatalog).toContain(t("en", "apps.availableEmpty"));
  });

  test("an empty catalog with no platform App renders platform-unavailable alone without a duplicate available-empty line", () => {
    const html = render(payload([]));
    expect(html).toContain('data-slot="platform-unavailable"');
    expect(html).toContain(t("en", "apps.platformUnavailable"));
    expect(html).not.toContain('data-slot="available-empty"');
    expect(html).not.toContain(t("en", "apps.availableEmpty"));
  });

  test("a failed read is an error face with retry, never an empty catalog", () => {
    const html = withLocation("/dashboard/acme/apps", () =>
      renderToStaticMarkup(
        createElement(AppsView, {
          locale: "en",
          state: "error",
          payload: null,
          canCreate: true,
          onRetry: () => {},
        }),
      ),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain(t("en", "common.retry"));
    expect(html).not.toContain(t("en", "apps.availableEmpty"));
  });
});

describe("creation lives in the lower section only", () => {
  test("an eligible owner/admin gets the manifest action below the created heading", () => {
    const html = render(payload([card()]));
    const created = html.indexOf(t("en", "apps.createdTitle"));
    const action = html.indexOf('action="/dashboard/acme/manifest/start"');
    expect(action).toBeGreaterThan(created);
    // Exactly one creation action on the page, and no repository-add path.
    expect(html.split(t("en", "apps.create")).length - 1).toBe(1);
    expect(html).not.toContain('href="/dashboard/acme/repos"');
    expect(html.slice(0, created)).not.toContain("<form");
  });

  test("a Free workspace shows one centered Pro upgrade line with no redundant created-empty line or manifest action", async () => {
    const html = render(payload([card()]), { canCreate: false, createBlock: "plan" });
    expect(html).toContain(t("en", "apps.createdUpgradeNotice"));
    expect(html).toContain("platform operator");
    expect(html).not.toContain('data-slot="created-empty"');
    expect(html).not.toContain(t("en", "apps.createdEmpty"));
    expect(html).not.toContain("/manifest/start");
    // No invented billing destination.
    expect(html).not.toContain("billing");
    expect(html).not.toContain("checkout");
    await withMarkup(html, (container) => {
      const notice = container.querySelector('[data-slot="upgrade-notice"]');
      expect(notice).not.toBeNull();
      expect(notice?.className).toContain("text-center");
      expect(notice?.querySelectorAll("p")).toHaveLength(1);
    });
  });

  test("a member is pointed at a workspace owner/admin", () => {
    const html = render(payload([card()]), { canCreate: false, canManage: false, createBlock: "role" });
    expect(html).toContain(t("en", "apps.createUnavailable.role"));
    expect(html).not.toContain("/manifest/start");
    expect(html).not.toContain(t("en", "apps.createdUpgradeNotice"));
  });

  test("an unresolved workspace states the missing workspace", () => {
    const html = render(payload([card()]), { canCreate: false, createBlock: "workspace" });
    expect(html).toContain(t("en", "apps.createUnavailable.workspace"));
    expect(html).not.toContain("/manifest/start");
  });

  test("the created list links owned Apps with their created origin", () => {
    const html = render(payload([card()], { apps: [appRow()] }));
    expect(html).toContain('href="/dashboard/acme/apps/101?from=created"');
    expect(html).toContain(t("en", "apps.appId", { id: 101 }));
  });

  test("a workspace with no owned App states the empty created list", () => {
    const html = render(payload([card()], { apps: [] }));
    expect(html).toContain(t("en", "apps.createdEmpty"));
  });
});

describe("the default selector sits inside the available section", () => {
  const proBootApps = (): AppsPayload =>
    payload([card()], {
      apps: [
        appRow({ github_app_id: 101, bot_id: "bot-1", github_name: "First App", github_slug: "first" }),
        appRow({ github_app_id: 102, bot_id: "bot-2", github_name: "Second App", github_slug: "second" }),
      ],
      default_app: { bot_id: "bot-2", github_app_id: 102, platform_app: null },
    });

  test("the stateful page places the selector in the available section", async () => {
    const page = await mountCards(proBootApps());
    try {
      const selector = page.link("default-app");
      expect(selector).not.toBeNull();
      const availableHeading = [...page.win.document.querySelectorAll("h2")].find(
        (node) => node.textContent === t("en", "apps.availableTitle"),
      );
      const createdHeading = [...page.win.document.querySelectorAll("h2")].find(
        (node) => node.textContent === t("en", "apps.createdTitle"),
      );
      expect(availableHeading).toBeDefined();
      expect(createdHeading).toBeDefined();
      // The selector precedes the created heading, i.e. lives in section one.
      expect(
        availableHeading!.compareDocumentPosition(selector!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        createdHeading!.compareDocumentPosition(selector!) & Node.DOCUMENT_POSITION_PRECEDING,
      ).toBeTruthy();
    } finally {
      await page.cleanup();
    }
  });
});

describe("the retired faces are gone", () => {
  test("no metric figure, no 24h rejection count and no tab copy renders", () => {
    const html = render(payload([card()], { apps: [appRow({ health: { latest: null, rejected24h: 5 } })] }));
    expect(html).not.toContain("24h");
    expect(html).not.toContain('data-slot="metric-band"');
    expect(html).not.toContain('data-slot="create-app-chooser"');
    expect(html).not.toContain('data-slot="shared-apps"');
  });
});

/**
 * A browser Back/Forward onto the legacy `?tab=bots` address must land on
 * `/bots`. The redirect is a history-handler contract, not a state comparison:
 * the retired tab resolves to nothing on this page, so no render pass would
 * ever re-run it.
 */
describe("a history entry carrying the legacy bots tab redirects", () => {
  test("Back/Forward onto ?tab=bots lands on /bots", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const realFetch = globalThis.fetch;
    const replace = spyOn(win.location, "replace");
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
      win.history.pushState(null, "", "/dashboard/acme/apps?tab=bots");
      await act(async () => win.dispatchEvent(new win.Event("popstate")));
      await act(async () => {});
      expect(replace.mock.calls[0]?.[0]).toBe("/dashboard/acme/bots");
    } finally {
      replace.mockRestore();
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

/**
 * The App detail page reads cold, so a row hover has no cache consumer to warm;
 * it must not spend a request the destination never reuses.
 */
describe("App rows issue no speculative detail read", () => {
  test("hovering an App open action issues no detail request", async () => {
    const installed = card({
      installation: { state: "installed", next_step: null, confirmed: true, ready_bot_count: 1 },
    });
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const realFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return new Response(JSON.stringify(payload([installed])), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(createElement(AppsPage, { boot: BOOT })));
      await act(async () => {});
      const open = container.querySelector('[data-slot="app-card-open"]');
      expect(open).not.toBeNull();
      jest.useFakeTimers();
      try {
        await act(async () => {
          open?.dispatchEvent(new win.MouseEvent("mouseover", { bubbles: true }));
          open?.dispatchEvent(new win.FocusEvent("focus", { bubbles: true }));
        });
        jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
        for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      } finally {
        jest.useRealTimers();
      }
      expect(requested.filter((url) => url.endsWith("/api/apps/101"))).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });
});
