/**
 * Pending installation candidates live on their App's available card, and only
 * a candidate the server says may bind offers the action.
 *
 * The list used to offer a Bind action on every pending row: a member got a
 * 403, an owned-unshared App a 404 (the bind route refuses a non-shared App
 * outright), and two installations of one orphan shared App rendered as two
 * App rows. The server now states `can_bind` — the same manager fact the bind
 * route checks first — and the card renders the action only when it says so.
 * A candidate whose App claims per repository never takes the
 * installation-wide bind: it enters the existing scoped setup page.
 */
import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { AppsPage, AppsView } from "../../src/spa/pages/AppsPage";
import { AppInstallSection } from "../../src/spa/pages/SettingsPage";
import type { AppsPayload, AvailableAppCard, PendingBindRow } from "../../src/spa/pages/data";
import { withLocation } from "./browser-stub";
import { installDom, withMarkup } from "./dom";

const BOOT: SpaBoot = {
  locale: "en",
  login: "octocat",
  name: "The Octocat",
  workspaceRef: "acme",
  canCreateApp: true,
  memberships: [{ id: "ws_a", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
};

const card = (overrides: Partial<AvailableAppCard> = {}): AvailableAppCard => ({
  id: "app-shared",
  github_app_id: 4242,
  name: "Shared App",
  slug: "shared-app",
  avatar_url: null,
  description: null,
  owner_workspace_name: "Platform",
  owned: false,
  is_platform: false,
  installation: { state: "pending", next_step: "claim", confirmed: false, ready_bot_count: 0 },
  pending_installations: [],
  ...overrides,
});

const payload = (cards: AvailableAppCard[], extra: Partial<AppsPayload> = {}): AppsPayload => ({
  viewer: { login: "octocat", role: "admin" },
  apps: [],
  available_apps: cards,
  shared_bots: [],
  month_plan_rp: null,
  default_app: null,
  ...extra,
});

const pendingRow = (overrides: Partial<PendingBindRow> = {}): PendingBindRow => ({
  installation_id: 88001,
  account_login: "acme-org",
  seen_at: "2026-12-01T08:14:00Z",
  app_id: "app-shared",
  app_github_app_id: 4242,
  app_name: "Shared App",
  can_bind: true,
  claim_mode: "installation",
  ...overrides,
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

const bindActions = (html: string): number => html.split(t("en", "settings.claimAction")).length - 1;

/** Mount the real page over a stubbed list read, so the flow itself is exercised. */
async function mountPage(data: AppsPayload) {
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
  await act(async () => root.render(createElement(AppsPage, { boot: BOOT })));
  await act(async () => {});
  const buttons = [...win.document.querySelectorAll("button")].filter(
    (node) => node.textContent === t("en", "settings.claimAction"),
  );
  return {
    win,
    sent,
    buttons,
    text: () => win.document.body.textContent ?? "",
    /** One click on the nth bind action, by index — the node type is the DOM's. */
    click: async (index: number) => {
      const button = buttons[index];
      await act(async () => {
        button?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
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

describe("only a candidate the server says may bind offers the action", () => {
  test("a member gets the pending state with no action", () => {
    const html = render(
      payload([
        card({
          installation: { state: "pending", next_step: "claim", confirmed: false, ready_bot_count: 0 },
          pending_installations: [pendingRow({ can_bind: false })],
        }),
      ], {
        viewer: { login: "octocat", role: "member" },
      }),
    );
    expect(html).toContain("Shared App");
    expect(html).toContain(t("en", "settings.installPending"));
    expect(bindActions(html)).toBe(0);
  });

  test("a manager gets exactly one action for the same candidate", () => {
    const html = render(payload([card({ pending_installations: [pendingRow()] })]));
    expect(bindActions(html)).toBe(1);
  });

  test("an App with no served candidate offers nothing", () => {
    // The server excludes an App it cannot claim (the bind route answers 404
    // for it); the surface has nothing to render either way.
    const html = render(payload([card({ installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 } })]));
    expect(bindActions(html)).toBe(0);
    expect(html).not.toContain(t("en", "settings.installPending"));
  });

  test("two candidate installations of ONE App stay on that App's one card", async () => {
    const html = render(
      payload([
        card({
          pending_installations: [
            pendingRow({ installation_id: 88001, account_login: "acme-org" }),
            pendingRow({ installation_id: 88002, account_login: "acme-labs" }),
          ],
        }),
      ]),
    );
    await withMarkup(html, (container) => {
      const cards = [...container.querySelectorAll('[data-slot="available-app-card"]')];
      expect(cards).toHaveLength(1);
      expect(cards[0]?.textContent).toContain("Shared App");
      expect(cards[0]?.textContent).toContain("acme-org");
      expect(cards[0]?.textContent).toContain("acme-labs");
      // One action per installation, both inside the same card.
      expect(cards[0]?.querySelectorAll("button")).toHaveLength(2);
    });
  });

  test("the one bind flow posts to the registered route from the card", async () => {
    const page = await mountPage(payload([card({ pending_installations: [pendingRow()] })]));
    try {
      expect(page.buttons).toHaveLength(1);
      await page.click(0);
      const posts = page.sent.filter((request) => request.method === "POST");
      expect(posts.map((post) => post.url)).toEqual(["/dashboard/acme/api/apps/4242/bind-installation"]);
      expect(page.text()).toContain(t("en", "settings.installBindFailed"));
    } finally {
      await page.cleanup();
    }
  });

  test("a repo-claim candidate enters the scoped setup page and posts nothing", async () => {
    const page = await mountPage(
      payload([card({ pending_installations: [pendingRow({ claim_mode: "repo" })] })]),
    );
    try {
      // The installation-wide bind would overlap the per-repository claim
      // surface, so the card hands the caller the setup route instead.
      expect(page.buttons).toHaveLength(0);
      const setup = page.win.document.querySelector('[data-slot="claim-setup"]');
      expect(setup?.getAttribute("href")).toBe("/setup/app-shared?installation_id=88001&workspace=ws_a");
      await act(async () => {
        setup?.dispatchEvent(new page.win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await act(async () => {});
      expect(page.sent.filter((request) => request.method === "POST")).toHaveLength(0);
    } finally {
      await page.cleanup();
    }
  });
});

/**
 * I-000801: the bind busy row belongs to the request that owns it. The page
 * clears busy/error on every addressed-workspace change, so after A→B→A the
 * reader can start a second bind on the same base while the first one is still
 * airborne; the first one's `finally` used to re-enable every bind button.
 */
describe("bind busy ownership across an A→B→A switch", () => {
  const bootBoth: SpaBoot = {
    ...BOOT,
    memberships: [
      { id: "ws_a", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" },
      { id: "ws_b", slug: "beta", name: "Beta", role: "owner", plan: "Pro", planId: "pro" },
    ],
  };

  test("a repo-claim candidate on an owned App takes the same setup route — ownership is not the discriminator", async () => {
    const page = await mountPage(
      payload([
        card({
          owned: true,
          pending_installations: [pendingRow({ claim_mode: "repo", can_bind: true })],
        }),
      ]),
    );
    try {
      // The server's claim branch reads the App's credentials, and a
      // manifest-created (owned) App always has them — so an owned candidate
      // is a repo claim and must never reach the installation-wide bind.
      expect(page.buttons).toHaveLength(0);
      const setup = page.win.document.querySelector('[data-slot="claim-setup"]');
      expect(setup?.getAttribute("href")).toBe("/setup/app-shared?installation_id=88001&workspace=ws_a");
    } finally {
      await page.cleanup();
    }
  });

  test("a stale first request's finally cannot clear the newer bind's busy state", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const realFetch = globalThis.fetch;
    const pendingBinds: Array<(value: Response) => void> = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST") {
        const { promise, resolve } = Promise.withResolvers<Response>();
        pendingBinds.push(resolve);
        return await promise;
      }
      const body = String(input).includes("/dashboard/beta/")
        ? payload([card({ pending_installations: [pendingRow({ installation_id: 88002, account_login: "beta-org" })] })])
        : payload([card({ pending_installations: [pendingRow()] })]);
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async (): Promise<void> => {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
    };
    const bindButton = () =>
      [...win.document.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "settings.claimAction"),
      );
    const clickBind = async (): Promise<void> => {
      await act(async () => {
        bindButton()?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await settle();
    };
    const visit = async (pathname: string): Promise<void> => {
      win.history.pushState(null, "", pathname);
      await act(async () => root.render(createElement(AppsPage, { boot: bootBoth })));
      await settle();
    };
    try {
      await act(async () => root.render(createElement(AppsPage, { boot: bootBoth })));
      await settle();

      // First A bind; its answer is held.
      await clickBind();
      expect(bindButton()?.hasAttribute("disabled")).toBe(true);

      await visit("/dashboard/beta/apps");
      await visit("/dashboard/acme/apps");
      expect(bindButton()?.hasAttribute("disabled")).toBe(false);

      // Second A bind, still in flight when the first one settles.
      await clickBind();
      expect(pendingBinds).toHaveLength(2);
      expect(bindButton()?.hasAttribute("disabled")).toBe(true);

      pendingBinds[0]?.(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
      await settle();

      // The first request is stale by id: it cannot re-enable the row the
      // second request still owns.
      expect(bindButton()?.hasAttribute("disabled")).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

/**
 * The App install block's reachable seam: ONE bind, its answer landing. The
 * block renders one action per pending row and is re-created on a workspace
 * switch, so two of ITS binds are never concurrent in the product — the
 * request-id predicate both call sites delegate to is pinned as an internal
 * unit in `request-ownership.test.ts`, and its product-visible race is pinned
 * on the Apps list above. Here the block must at least settle its own busy row
 * through that predicate after a real answer.
 */
describe("the App install block settles its own bind", () => {
  test("one claim in flight disables the row and releases it when the answer lands", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps/app-1/settings");
    const realFetch = globalThis.fetch;
    const pendingBinds: Array<(value: Response) => void> = [];
    let reloads = 0;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST") {
        const { promise, resolve } = Promise.withResolvers<Response>();
        pendingBinds.push(resolve);
        return await promise;
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async (): Promise<void> => {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
    };
    const bindButton = () =>
      [...win.document.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "settings.claimAction"),
      );
    try {
      await act(async () =>
        root.render(
          createElement(AppInstallSection, {
            locale: "en",
            appId: "app-1",
            app: {
              id: "app-1",
              github_app_id: 4242,
              github_name: "Shared App",
              github_slug: "shared-app",
              github_avatar_url: null,
              scope: "shared",
            },
            installation: null,
            pendingInstallations: [
              { installation_id: 88001, account_login: "acme-org", seen_at: "2026-12-01T08:14:00Z", can_bind: true },
            ],
            blocked: false,
            onReload: async () => {
              reloads += 1;
              return true;
            },
          }),
        ),
      );
      await settle();
      expect(bindButton()?.hasAttribute("disabled")).toBe(false);

      await act(async () => {
        bindButton()?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await settle();
      expect(pendingBinds).toHaveLength(1);
      expect(bindButton()?.hasAttribute("disabled")).toBe(true);

      pendingBinds[0]?.(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
      await settle();
      expect(bindButton()?.hasAttribute("disabled")).toBe(false);
      expect(reloads).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

/**
 * AC-6 on the Apps list: the candidate speaks in claim terms — it says the
 * installation is available to claim and that GitHub comes back here, so the
 * reader knows the click finishes an install they just started.
 */
describe("claim copy on the candidate", () => {
  test("a repo-claim candidate reads as claimable, and the install hint names the return", () => {
    const html = render(payload([card({ pending_installations: [pendingRow({ claim_mode: "repo" })] })]));
    expect(html).toContain(t("en", "settings.installPending"));
    expect(html).toContain(t("en", "apps.installReturnHint"));
    // The hint turns on the one fact that decides the path — whether GitHub
    // brought the reader back — never on the App's age: a configured setup URL
    // returns a new and an old App alike.
    expect(html).toContain("When a setup URL is configured, GitHub returns you automatically");
    expect(html).toContain("if you land anywhere else, come back to this page and claim it");
    // The card states the repo-level claim's terms next to the action itself —
    // never the legacy whole-installation exclusivity copy, which a repo claim
    // does not honour (a claim takes repositories, not the installation).
    expect(html).toContain(t("en", "settings.claimRepoEligibility"));
    expect(html).toContain(t("en", "settings.claimRepoNote"));
    expect(html).toContain(t("en", "settings.claimIrreversible"));
    expect(html).not.toContain(t("en", "settings.claimExclusive"));
    expect(html).not.toContain(t("en", "settings.claimConflict"));
    expect(bindActions(html)).toBe(1);
  });

  test("a legacy candidate speaks in whole-installation terms, never the repo pair", () => {
    // An App without a stored client secret still takes the installation-wide
    // bind, so its card must state exclusivity and the conflict rule instead.
    const html = render(payload([card({ pending_installations: [pendingRow()] })]));
    expect(html).toContain(t("en", "settings.claimExclusive"));
    expect(html).toContain(t("en", "settings.claimConflict"));
    expect(html).toContain(t("en", "settings.claimIrreversible"));
    expect(html).not.toContain(t("en", "settings.claimRepoEligibility"));
    expect(html).not.toContain(t("en", "settings.claimRepoNote"));
    expect(bindActions(html)).toBe(1);
  });

  test("the claim action is the one control, and only when the server says so", () => {
    const manager = render(payload([card({ pending_installations: [pendingRow()] })]));
    expect(manager).toContain(t("en", "settings.claimAction"));
    const member = render(
      payload([card({ pending_installations: [pendingRow({ can_bind: false })] })], {
        viewer: { login: "octocat", role: "member" },
      }),
    );
    expect(member).not.toContain(t("en", "settings.claimAction"));
  });
});
