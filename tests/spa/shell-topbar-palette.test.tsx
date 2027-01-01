import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { BotDetailPage } from "../../src/spa/pages/BotDetailPage";
import { AccountMenu } from "../../src/spa/components/AccountMenu";
import { CommandPalette } from "../../src/spa/components/CommandPalette";
import { cachedApiJson, clearQueryCache, retainedPayloadCount } from "../../src/spa/query-cache";
import { apiBase } from "../../src/spa/workspace-base";
import { botNameLabelOf, scopedPullRequestsUrl, targetRepoLabelOf } from "../../src/spa/pages/data";
import { BREADCRUMB_LABELS_EVENT, buildSidebarModel } from "../../src/spa/shell";
import { installDom } from "./dom";

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

const baseBoot = (overrides: Partial<SpaBoot> = {}): SpaBoot => ({
  locale: "zh_CN",
  login: "octocat",
  name: "The Octocat",
  workspaceRef: "acme",
  deploymentMode: "saas",
  memberships: [{ id: "acme", slug: "acme", name: "Atelier Synth Engineering", role: "owner", plan: "Pro", planId: "pro" }],
  ...overrides,
});

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await act(async () => Bun.sleep(0));
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  clearQueryCache();
});

async function mountNode(
  node: ReactNode,
  url: string,
  options: { fetchBody?: (url: string) => unknown; seed?: (trackFetches: (active: boolean) => void) => Promise<void> } = {},
) {
  const { win, cleanup } = installDom(url);
  const scope = globalThis as unknown as Record<string, unknown>;
  const prevPopState = scope.PopStateEvent;
  scope.PopStateEvent = win.PopStateEvent;
  const realFetch = globalThis.fetch;
  const fetchCalls: string[] = [];
  let trackFetches = true;
  const stubFetch = (async (input: RequestInfo | URL) => {
    const href = String(input);
    if (trackFetches) fetchCalls.push(href);
    return json(options.fetchBody?.(href) ?? {});
  }) as unknown as typeof fetch;
  globalThis.fetch = stubFetch;
  clearQueryCache();
  Object.defineProperty(win, "innerWidth", { value: 375, configurable: true });
  if (options.seed) {
    await options.seed((active) => {
      trackFetches = active;
    });
  }
  trackFetches = true;
  globalThis.fetch = stubFetch;

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root: Root = createRoot(container as unknown as Element);
  cleanups.push(async () => {
    await act(async () => root.unmount());
    globalThis.fetch = realFetch;
    if (prevPopState === undefined) delete scope.PopStateEvent;
    else scope.PopStateEvent = prevPopState;
    clearQueryCache();
    cleanup();
  });
  await act(async () => root.render(node));
  await settle();
  return { win, container, root, fetchCalls };
}

type Dispatchable = { dispatchEvent: (...args: never[]) => unknown };

function keydown(win: Window, target: Dispatchable, key: string, init: Record<string, unknown> = {}): Promise<void> {
  const event = new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init } as never);
  return act(async () => {
    target.dispatchEvent(event as never);
  });
}

// happy-dom does not implement native Tab traversal; step along the dialog's
// tabbable DOM order when (and only when) no trap handler prevented default.
function pressTab(win: Window, shiftKey = false): Promise<void> {
  return act(async () => {
    const dialog = document.querySelector('[data-slot="command-palette-dialog"]');
    const active = document.activeElement as HTMLElement | null;
    if (dialog === null || active === null) throw new Error("palette dialog must be open with focus inside");
    const event = new win.KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
    (active as unknown as Dispatchable).dispatchEvent(event as never);
    if (event.defaultPrevented) return;
    const stops = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => el.tabIndex >= 0);
    const current = stops.indexOf(active);
    const next = (current + (shiftKey ? -1 : 1) + stops.length) % stops.length;
    stops[next]?.focus();
  });
}

describe("Task 2 shell, breadcrumb labels and 375px switcher", () => {
  test("sidebar nav groups localize to 审查 / 配置 in zh_CN and Review / Configure in en", async () => {
    expect(buildSidebarModel(baseBoot(), "/dashboard/acme/prs").groups?.map((group) => group.label)).toEqual([
      "审查",
      "配置",
    ]);
    expect(buildSidebarModel(baseBoot({ locale: "en" }), "/dashboard/acme/prs").groups?.map((group) => group.label)).toEqual([
      "Review",
      "Configure",
    ]);
    const { win } = await mountNode(createElement(Layout, { boot: baseBoot(), pathname: "/dashboard/acme/prs", flash: null, children: createElement("p", null, "body") }), "http://localhost/dashboard/acme/prs");
    const labels = [...win.document.querySelectorAll('[data-slot="sidebar-group-label"]')].map((node) => node.textContent);
    expect(labels).toEqual(["审查", "配置"]);
  });

  test("defensive label derivation reads target/bot payloads and returns null for malformed shapes", () => {
    expect(targetRepoLabelOf({ targets: [{ target_id: "tgt_1", repo_owner: "acme", repo_name: "web" }] }, "tgt_1")).toBe("acme/web");
    expect(targetRepoLabelOf({ target: { target_id: "tgt_1", repo_owner: "acme", repo_name: "api" } }, "tgt_1")).toBe("acme/api");
    expect(targetRepoLabelOf({ targets: [{ target_id: "tgt_1", repo_owner: null }] }, "tgt_1")).toBeNull();
    expect(targetRepoLabelOf(null, "tgt_1")).toBeNull();
    expect(botNameLabelOf({ bots: [{ id: "bot-1", name: "Reviewer" }] }, "bot-1")).toBe("Reviewer");
    expect(botNameLabelOf({ app: { id: "bot-1", name: "Chain Bot" } }, "bot-1")).toBe("Chain Bot");
    expect(botNameLabelOf({ bots: [{ id: "bot-1", name: "  " }] }, "bot-1")).toBeNull();
  });

  test("topbar breadcrumbs show cached owner/repo, bot name and #N without leaking opaque ids or firing reads", async () => {
    const targetDetailUrl = "/dashboard/acme/api/targets/tgt_web";
    const botsListUrl = "/dashboard/acme/api/review-bots";
    const { win, root, fetchCalls } = await mountNode(
      createElement(Layout, { boot: baseBoot(), pathname: "/dashboard/acme/repos/tgt_web", flash: null, children: createElement("p", null, "body") }),
      "http://localhost/dashboard/acme/repos/tgt_web",
      {
        fetchBody: (href) => {
          if (href.includes("/api/targets/tgt_web")) return { target: { target_id: "tgt_web", repo_owner: "acme", repo_name: "web" } };
          if (href.endsWith("/api/review-bots")) return { bots: [{ id: "bot-synth", name: "Atelier Reviewer" }] };
          return {};
        },
        seed: async (trackFetches) => {
          trackFetches(false);
          await cachedApiJson(targetDetailUrl).promise;
          await cachedApiJson(botsListUrl).promise;
        },
      },
    );
    const repoCrumb = win.document.querySelector('[data-slot="topbar-breadcrumb"]');
    expect(repoCrumb?.textContent).toContain("acme/web");
    expect(repoCrumb?.textContent).not.toContain("tgt_");
    const repoFetches = fetchCalls.filter((url) => url.includes(targetDetailUrl)).length;
    expect(repoFetches).toBe(0);

    await act(async () => {
      win.history.pushState(null, "", "/dashboard/acme/repos/tgt_web?pr=acme%2Fweb%2F42");
      root.render(
        createElement(Layout, {
          boot: baseBoot(),
          pathname: "/dashboard/acme/repos/tgt_web",
          flash: null,
          children: createElement("p", null, "body"),
        }),
      );
      win.dispatchEvent(new win.PopStateEvent("popstate"));
    });
    await settle();
    expect(win.document.querySelector('[data-slot="topbar-breadcrumb"]')?.textContent).toContain("#42");

    // Bot breadcrumb resolves from cached /api/review-bots snapshot without reading bot API again.
    const botFetchesBefore = fetchCalls.filter((url) => url.endsWith(botsListUrl)).length;
    await act(async () => {
      win.history.pushState(null, "", "/dashboard/acme/bots/bot-synth");
      root.render(
        createElement(Layout, {
          boot: baseBoot(),
          pathname: "/dashboard/acme/bots/bot-synth",
          flash: null,
          children: createElement("p", null, "body"),
        }),
      );
      win.dispatchEvent(new win.PopStateEvent("popstate"));
    });
    await settle();
    const botCrumb = win.document.querySelector('[data-slot="topbar-breadcrumb"]');
    expect(botCrumb?.textContent).toContain("Atelier Reviewer");
    expect(botCrumb?.textContent).not.toContain("bot-");
    expect(fetchCalls.filter((url) => url.endsWith(botsListUrl)).length).toBe(botFetchesBefore);
  });

  test("cold-load bot breadcrumb issues zero bot API fetches, shows clean fallback, and resolves via label event", async () => {
    const pathname = "/dashboard/acme/bots/app_dash_primary";
    const { win, root, fetchCalls } = await mountNode(
      createElement(Layout, {
        boot: baseBoot({ locale: "en" }),
        pathname,
        flash: null,
        children: createElement("h1", null, "Body"),
      }),
      `http://localhost${pathname}`,
    );
    expect(fetchCalls.filter((href) => href.includes("/api/review-bots"))).toHaveLength(0);
    const crumb = win.document.querySelector('[data-slot="topbar-breadcrumb"]');
    expect(crumb).not.toBeNull();
    expect(crumb?.querySelector('[aria-current="page"]')?.textContent).toBe(t("en", "nav.botDetailFallback"));
    expect(crumb?.textContent).not.toContain("app_dash_primary");

    await act(async () => {
      win.dispatchEvent(
        new win.CustomEvent(BREADCRUMB_LABELS_EVENT, {
          detail: { botId: "app_dash_primary", botLabel: "Dawn Brass Primary" },
        }),
      );
    });
    await settle();
    expect(crumb?.querySelector('[aria-current="page"]')?.textContent).toBe("Dawn Brass Primary");
    expect(fetchCalls.filter((href) => href.includes("/api/review-bots"))).toHaveLength(0);

    // Opaque bot_* id on cold load likewise renders the clean current fallback, never the raw id.
    const botPath = "/dashboard/acme/bots/bot_missing_1";
    await act(async () => {
      win.history.pushState(null, "", botPath);
      root.render(
        createElement(Layout, {
          boot: baseBoot({ locale: "en" }),
          pathname: botPath,
          flash: null,
          children: createElement("h1", null, "Body"),
        }),
      );
      win.dispatchEvent(new win.PopStateEvent("popstate"));
    });
    await settle();
    const fallbackCrumb = win.document.querySelector('[data-slot="topbar-breadcrumb"]');
    expect(fallbackCrumb?.querySelector('[aria-current="page"]')?.textContent).toBe(
      t("en", "nav.botDetailFallback"),
    );
    expect(fallbackCrumb?.textContent ?? "").not.toContain("bot_");
    expect(fetchCalls.filter((href) => href.includes("/api/review-bots"))).toHaveLength(0);
  });

  test("real BotDetailPage /bot parse updates Layout breadcrumb with zero extra requests", async () => {
    const botId = "app_dash_primary";
    const pathname = `/dashboard/acme/bots/${botId}`;
    const body = {
      can_manage: true,
      owned: true,
      archived: false,
      app: {
        github_app_id: null,
        id: botId,
        name: "Dawn Brass Primary",
        description: null,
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
    };
    const { win, fetchCalls } = await mountNode(
      createElement(Layout, {
        boot: baseBoot({ locale: "en" }),
        pathname,
        flash: null,
        children: createElement(BotDetailPage, { boot: baseBoot({ locale: "en" }), botId }),
      }),
      `http://localhost${pathname}`,
      {
        fetchBody: (href) => (href.endsWith(`/api/review-bots/${botId}/bot`) ? body : {}),
      },
    );
    const current = () => win.document.querySelector('[data-slot="topbar-breadcrumb"] [aria-current="page"]');
    expect(current()?.textContent).toBe("Dawn Brass Primary");
    expect(fetchCalls.filter((href) => href.endsWith(`/api/review-bots/${botId}/bot`))).toHaveLength(1);
    expect(fetchCalls.filter((href) => href.endsWith("/api/review-bots"))).toHaveLength(0);
  });

  test("375px switcher keeps the workspace name visible and hides the trigger plan chip", async () => {
    const { win } = await mountNode(
      createElement(Layout, { boot: baseBoot(), pathname: "/dashboard/acme/repos", flash: null, children: createElement("p", null, "body") }),
      "http://localhost/dashboard/acme/repos",
    );
    expect(win.innerWidth).toBe(375);
    const header = win.document.querySelector("header");
    const trigger = header?.querySelector('[data-slot="dropdown-menu-trigger"]');
    const nameNode = trigger?.querySelector('[data-slot="workspace-switcher-name"]');
    expect(nameNode?.textContent).toBe("Atelier Synth Engineering");
    expect(nameNode?.getAttribute("title")).toBe("Atelier Synth Engineering");
    expect(nameNode?.className).not.toContain("truncate");
    expect(nameNode?.className).toContain("break-words");
    expect(nameNode?.className).not.toContain("hidden");
    const planChip = [...(trigger?.querySelectorAll("span") ?? [])].find(
      (node) => node.textContent === t("zh_CN", "nav.planPro"),
    );
    expect(planChip).toBeDefined();
    expect(planChip?.className).toContain("hidden");
    expect(planChip?.className).toContain("sm:inline-flex");
    expect(trigger?.parentElement?.className).toContain("w-36");
    expect(trigger?.parentElement?.className).toContain("min-w-0");
    expect(trigger?.parentElement?.className).not.toContain("w-20");
  });
});

describe("AccountMenu avatar popover", () => {
  test("Enter/Space open, Esc and click-outside close, and logout link clears query cache", async () => {
    const { win, container } = await mountNode(
      createElement(AccountMenu, { locale: "en", login: "octocat", name: "The Octocat" }),
      "http://localhost/dashboard/acme/prs",
    );
    const trigger = container.querySelector('[data-slot="account-menu-trigger"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-label")).toBe("Account menu");
    expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");
    const content = () => win.document.querySelector('[data-slot="account-menu-content"]');
    expect(content()).toBeNull();

    await keydown(win, trigger!, "Enter");
    await settle(4);
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(content()).not.toBeNull();
    const identity = win.document.querySelector('[data-slot="account-menu-identity"]');
    expect(identity?.textContent).toContain("The Octocat");
    expect(identity?.textContent).toContain("@octocat");

    const logout = win.document.querySelector('[data-slot="account-menu-logout"]');
    expect(logout?.getAttribute("href")).toBe("/dashboard/logout");
    expect(logout?.getAttribute("aria-label")).toBe("Logout");
    expect(logout?.textContent).toContain("Logout");

    // Seed retained cache so clearQueryCache has observable effect.
    globalThis.fetch = (async () => json({ ok: true })) as unknown as typeof fetch;
    await cachedApiJson("/api/cache-probe").promise;
    expect(retainedPayloadCount()).toBeGreaterThan(0);
    const guard = (event: { target?: unknown; preventDefault(): void }) => {
      const target = event.target;
      if (
        target !== null &&
        typeof target === "object" &&
        "getAttribute" in target &&
        typeof target.getAttribute === "function" &&
        target.getAttribute("href") === "/dashboard/logout"
      ) {
        event.preventDefault();
      }
    };
    win.document.addEventListener("click", guard as never);
    await act(async () => {
      logout?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as never);
    });
    await settle(4);
    win.document.removeEventListener("click", guard as never);
    expect(retainedPayloadCount()).toBe(0);

    // Space reopens, Escape closes.
    await keydown(win, trigger!, " ");
    await settle(4);
    expect(content()).not.toBeNull();
    await keydown(win, win.document, "Escape");
    await settle(6);
    expect(content()).toBeNull();

    // Reopen via Enter and close on outside pointerdown.
    await keydown(win, trigger!, "Enter");
    await settle(4);
    expect(content()).not.toBeNull();
    await act(async () => {
      win.document.body.dispatchEvent(new win.PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }) as never);
    });
    await settle(6);
    expect(content()).toBeNull();
  });

  test("CommandPalette language switch submits the always-mounted locale form while the account menu is closed", async () => {
    const { win } = await mountNode(
      createElement(Layout, {
        boot: baseBoot({ locale: "en" }),
        pathname: "/dashboard/acme/prs",
        flash: null,
        children: createElement("p", null, "body"),
      }),
      "http://localhost/dashboard/acme/prs",
    );
    const form = win.document.querySelector('header form[action="/dashboard/locale"]') as unknown as HTMLFormElement | null;
    expect(form).not.toBeNull();
    expect(form?.className).toContain("hidden");
    expect(win.document.querySelector('[data-slot="account-menu-content"]')).toBeNull();
    let submitted = 0;
    const guard = (event: Event) => {
      submitted += 1;
      event.preventDefault();
    };
    form!.addEventListener("submit", guard);

    await keydown(win, win, "k", { ctrlKey: true });
    await settle(4);
    const field = win.document.querySelector('[role="dialog"] input') as HTMLInputElement | null;
    const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(field, "language");
      field?.dispatchEvent(new win.Event("input", { bubbles: true }) as never);
    });
    await settle(4);
    await keydown(win, field!, "Enter");
    await settle(6);
    expect(submitted).toBe(1);
    form!.removeEventListener("submit", guard);
  });

  test("Layout topbar drops bare account text and top-level logout link in favor of AccountMenu", async () => {
    const { win } = await mountNode(
      createElement(Layout, { boot: baseBoot({ locale: "en" }), pathname: "/dashboard/acme/prs", flash: null, children: createElement("p", null, "body") }),
      "http://localhost/dashboard/acme/prs",
    );
    const header = win.document.querySelector("header");
    expect(header?.textContent).not.toContain("The Octocat (octocat)");
    expect(header?.querySelector('a[href="/dashboard/logout"]')).toBeNull();
    expect(header?.querySelector('[data-slot="account-menu-trigger"]')).not.toBeNull();
    expect(header?.querySelector('[data-slot="command-palette-trigger"]')).not.toBeNull();
  });
});

describe("CommandPalette", () => {
  const prPayload = {
    pull_requests: [
      {
        number: 418,
        owner: "acme",
        repo: "web",
        title: "Fix webhook retry",
        state: "open",
        head_sha: "abc1234",
        first_seen_at: "2026-12-28T00:00:00Z",
        last_seen_at: "2026-12-28T01:00:00Z",
        reviewing: { state: "none" },
        latest_review: null,
        failure_count: 0,
      },
    ],
    repos: ["acme/web"],
  };

  async function mountPalette() {
    const themeCalls: string[] = [];
    let localeCalls = 0;
    const boot = baseBoot({ locale: "en" });
    const view = await mountNode(
      createElement(CommandPalette, {
        boot,
        pathname: "/dashboard/acme/prs",
        theme: "dark",
        onThemeChange: (next: string) => themeCalls.push(next),
        onSwitchLocale: () => {
          localeCalls += 1;
        },
      }),
      "http://localhost/dashboard/acme/prs",
    );
    const base = apiBase("/dashboard/acme/prs");
    globalThis.fetch = (async () => json(prPayload)) as unknown as typeof fetch;
    await cachedApiJson(scopedPullRequestsUrl(base, { kind: "workspace" })).promise;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      view.fetchCalls.push(String(input));
      return json({});
    }) as typeof fetch;
    const input = () => view.win.document.querySelector('[role="dialog"] input') as HTMLInputElement | null;
    const options = () => [...view.win.document.querySelectorAll('[role="dialog"] [role="option"]')];
    const dialog = () => view.win.document.querySelector('[data-slot="command-palette-dialog"]');
    const typeQuery = async (value: string) => {
      const field = input();
      const setValue = Object.getOwnPropertyDescriptor(view.win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(field, value);
        field?.dispatchEvent(new view.win.Event("input", { bubbles: true }) as never);
      });
    };
    const selectedIndex = () => options().findIndex((node) => node.getAttribute("aria-selected") === "true");
    return {
      ...view,
      themeCalls,
      get localeCalls() {
        return localeCalls;
      },
      input,
      options,
      dialog,
      typeQuery,
      selectedIndex,
    };
  }

  test("opens via trigger button and Ctrl+K/⌘K, navigates with ArrowUp/ArrowDown and jumps to nav on Enter", async () => {
    const view = await mountPalette();
    const trigger = view.container.querySelector('[data-slot="command-palette-trigger"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.dispatchEvent(new view.win.MouseEvent("click", { bubbles: true, cancelable: true }) as never);
    });
    await settle(4);
    expect(view.dialog()).not.toBeNull();
    await keydown(view.win, view.input()!, "Escape");
    await settle(6);
    expect(view.dialog()).toBeNull();

    const beforeOpenFetches = view.fetchCalls.length;
    await keydown(view.win, view.win, "k", { ctrlKey: true });
    await settle(4);
    expect(view.dialog()).not.toBeNull();
    expect(view.win.document.activeElement === (view.input() as unknown)).toBe(true);
    // Palette reads cached snapshots only — opening issues zero new API reads.
    expect(view.fetchCalls.length).toBe(beforeOpenFetches);

    const initialLabels = view.options().map((node) => node.textContent);
    expect(initialLabels.some((label) => label?.includes("PR Queue"))).toBe(true);
    expect(initialLabels.some((label) => label?.includes("#418 Fix webhook retry"))).toBe(true);
    expect(view.selectedIndex()).toBe(0);
    const activeDescendant = () => view.input()?.getAttribute("aria-activedescendant") ?? null;
    expect(activeDescendant()).toBe(view.options()[0]?.id ?? null);
    const optionIds = view.options().map((node) => node.id);
    expect(optionIds.every((id) => id.length > 0)).toBe(true);
    expect(new Set(optionIds).size).toBe(optionIds.length);
    const prOptionId = view.options().find((node) => node.textContent?.includes("#418"))?.id ?? "";

    await keydown(view.win, view.input()!, "ArrowDown");
    expect(view.selectedIndex()).toBe(1);
    expect(activeDescendant()).toBe(view.options()[1]?.id ?? null);
    expect(view.options()[1]?.getAttribute("aria-selected")).toBe("true");
    await keydown(view.win, view.input()!, "ArrowUp");
    expect(view.selectedIndex()).toBe(0);
    expect(activeDescendant()).toBe(view.options()[0]?.id ?? null);

    // Filter to PR #418: option id is stable across filtering and aria-activedescendant tracks it.
    await view.typeQuery("#418");
    expect(view.options()).toHaveLength(1);
    expect(view.options()[0]?.id).toBe(prOptionId);
    expect(activeDescendant()).toBe(prOptionId);
    await keydown(view.win, view.input()!, "Enter");
    await settle(4);
    expect(view.dialog()).toBeNull();
    expect(view.win.location.pathname).toBe("/dashboard/acme/prs");
    expect(new URLSearchParams(view.win.location.search).get("pr")).toBe("acme/web/418");

    // ⌘K reopens, filter to a nav destination and jump with Enter.
    await keydown(view.win, view.win, "k", { metaKey: true });
    await settle(4);
    await view.typeQuery("Insights");
    expect(view.options().some((node) => node.textContent?.includes("Insights"))).toBe(true);
    await keydown(view.win, view.input()!, "Enter");
    await settle(4);
    expect(view.dialog()).toBeNull();
    expect(view.win.location.pathname).toBe("/dashboard/acme/insights");
  });

  test("palette trigger and items carry the orbit-notch hooks with the active row marked", async () => {
    const view = await mountPalette();
    const trigger = view.container.querySelector('[data-slot="command-palette-trigger"]');
    expect(trigger?.className).toContain("orbit-capsule");
    await keydown(view.win, view.win, "k", { metaKey: true });
    await settle(4);
    expect(view.dialog()?.querySelector(".orbit-palette-search")).not.toBeNull();
    const options = view.options();
    expect(options.length).toBeGreaterThan(0);
    for (const option of options) expect(option.className).toContain("orbit-palette-item");
    expect(options[0]?.getAttribute("data-active")).toBe("true");
  });

  test("palette toggles Dark/Light theme and switches locale via callbacks", async () => {
    const view = await mountPalette();
    await keydown(view.win, view.win, "k", { metaKey: true });
    await settle(4);
    await view.typeQuery("Theme:");
    expect(view.options()).toHaveLength(1);
    await keydown(view.win, view.input()!, "Enter");
    await settle(4);
    expect(view.themeCalls).toEqual(["light"]);
    expect(view.dialog()).toBeNull();

    await keydown(view.win, view.win, "k", { ctrlKey: true });
    await settle(4);
    await view.typeQuery("Language:");
    expect(view.options()).toHaveLength(1);
    await keydown(view.win, view.input()!, "Enter");
    await settle(4);
    expect(view.localeCalls).toBe(1);
    expect(view.dialog()).toBeNull();
  });

  test("cold cache renders a localized PR empty-state hint with zero new requests", async () => {
    const view = await mountNode(
      createElement(CommandPalette, {
        boot: baseBoot({ locale: "en" }),
        pathname: "/dashboard/acme/prs",
        theme: "dark",
        onThemeChange: () => {},
        onSwitchLocale: () => {},
      }),
      "http://localhost/dashboard/acme/prs",
    );
    await keydown(view.win, view.win, "k", { metaKey: true });
    await settle(4);
    const input = view.win.document.querySelector('[role="dialog"] input') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    const hint = () => view.win.document.querySelector('[data-slot="command-palette-pr-empty"]');
    expect(hint()?.textContent).toBe(t("en", "nav.commandPalettePrEmpty"));
    expect(hint()?.getAttribute("role")).toBe("status");
    expect(hint()?.getAttribute("aria-live")).toBe("polite");
    expect(view.fetchCalls.filter((href) => href.includes("pull-requests"))).toHaveLength(0);

    await act(async () => {
      await view.root.render(
        createElement(CommandPalette, {
          boot: baseBoot({ locale: "zh_CN" }),
          pathname: "/dashboard/acme/prs",
          theme: "dark",
          onThemeChange: () => {},
          onSwitchLocale: () => {},
        }),
      );
    });
    await settle(2);
    expect(hint()?.textContent).toBe(t("zh_CN", "nav.commandPalettePrEmpty"));
    expect(view.fetchCalls.filter((href) => href.includes("pull-requests"))).toHaveLength(0);
  });

  test("options use roving tabindex: Tab/Shift+Tab reach options, arrows move focus, Enter/Space activate, Esc closes", async () => {
    const view = await mountPalette();
    await keydown(view.win, view.win, "k", { metaKey: true });
    await settle(4);
    expect(document.activeElement).toBe(view.input());
    const checkRoving = () => {
      const opts = view.options();
      const activeTabbable = opts.filter((node) => node.getAttribute("tabindex") === "0");
      expect(activeTabbable).toHaveLength(1);
      for (const node of opts) {
        expect(node.getAttribute("tabindex")).toBe(
          node.getAttribute("aria-selected") === "true" ? "0" : "-1",
        );
      }
    };
    checkRoving();

    // Tab from combobox input reaches the active option (native / Radix path).
    await pressTab(view.win);
    expect(document.activeElement).toBe(view.options()[0] as unknown as Element);

    // ArrowDown on the focused option moves focus and aria-activedescendant together.
    await keydown(view.win, view.options()[0]!, "ArrowDown");
    expect(view.options()[1]?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(view.options()[1] as unknown as Element);
    expect(view.input()?.getAttribute("aria-activedescendant")).toBe(view.options()[1]?.id ?? null);
    checkRoving();

    // Shift+Tab from the active option returns to the combobox input; Tab returns to that same active option.
    await pressTab(view.win, true);
    expect(document.activeElement).toBe(view.input());
    await pressTab(view.win);
    expect(document.activeElement).toBe(view.options()[1] as unknown as Element);
    checkRoving();

    // Escape from a focused option closes the dialog.
    await keydown(view.win, view.options()[1]!, "Escape");
    await settle(4);
    expect(view.dialog()).toBeNull();

    // Space on a focused option activates its action and closes the dialog.
    await keydown(view.win, view.win, "k", { ctrlKey: true });
    await settle(4);
    await view.typeQuery("Theme:");
    expect(view.options()).toHaveLength(1);
    await pressTab(view.win);
    expect(document.activeElement).toBe(view.options()[0] as unknown as Element);
    await keydown(view.win, view.options()[0]!, " ");
    await settle(4);
    expect(view.themeCalls).toEqual(["light"]);
    expect(view.dialog()).toBeNull();

    // Enter on a focused option likewise activates its action.
    await keydown(view.win, view.win, "k", { metaKey: true });
    await settle(4);
    await view.typeQuery("Language:");
    expect(view.options()).toHaveLength(1);
    await pressTab(view.win);
    await keydown(view.win, view.options()[0]!, "Enter");
    await settle(4);
    expect(view.localeCalls).toBe(1);
    expect(view.dialog()).toBeNull();
  });
});
