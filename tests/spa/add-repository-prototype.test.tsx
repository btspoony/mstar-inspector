import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { type Element as DomElement, type Window as DomWindow } from "happy-dom";
import { t, type DictionaryKey, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import {
  REPOSITORY_LIST_CAP,
  TargetsPage,
  orderRepositoryApps,
} from "../../src/spa/pages/TargetsPage";
import { parseRepositoryApps, type RepositoryAppOption } from "../../src/spa/pages/data";
import { installDom } from "./dom";

type FixtureApp = {
  id: string;
  github_app_id: number;
  name: string;
  slug: string | null;
  avatar_url: string | null;
  description: string | null;
  owner_workspace_name: string | null;
  owned: boolean;
  is_platform: boolean;
  installation: {
    state: "installed" | "pending" | "not_installed";
    next_step: "github" | "claim" | "bots" | null;
    confirmed: boolean;
    ready_bot_count: number;
  };
  account_logins: string[];
  expectedInstallRoute?: string;
};

type FixtureRepo = {
  repo_id: number;
  owner: string;
  name: string;
  added: boolean;
  claimed: boolean;
};

type FixtureScenario = {
  locked: boolean;
  defaultAppId: number | null;
  expectedSelectedAppId: number | null;
  step2Enabled: boolean;
  expectedCardOrder?: number[];
  expectedBannerKey?: DictionaryKey;
  expectedEmptyKey?: DictionaryKey;
  expectedAppsRoute?: string;
  expectedInstallRoute?: string;
  platformApp?: {
    slug: string | null;
    installed: boolean;
  } | null;
  apps: FixtureApp[];
  repositoriesByApp: Record<string, FixtureRepo[]>;
};

type PrototypeFixture = {
  version: number;
  prototype: string;
  repositoryListCap: number;
  slots: {
    required: string[];
    forbidden: string[];
  };
  popoverContract: {
    floating: boolean;
    openOnFocus: boolean;
    stayOpenOnSelect: boolean;
    closeOnEscape: boolean;
    closeOnOutsidePointerDown: boolean;
    keyboardNav: string[];
    maxVisibleRows: number;
  };
  scenarios: {
    multi: FixtureScenario;
    "none-installed": FixtureScenario;
    "free-locked": {
      locked: true;
      variants: {
        installed: FixtureScenario;
        not_installed: FixtureScenario;
        pending: FixtureScenario;
      };
    };
    empty: FixtureScenario;
  };
  interactions: Array<Record<string, unknown>>;
};

const FIXTURE: PrototypeFixture = JSON.parse(
  readFileSync(
    new URL("../../src/design-system/prototypes/add-repository.fixture.json", import.meta.url),
    "utf8",
  ),
) as PrototypeFixture;

const wireJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function scenarioByPath(name: string): FixtureScenario {
  if (name === "multi") return FIXTURE.scenarios.multi;
  if (name === "none-installed") return FIXTURE.scenarios["none-installed"];
  if (name === "empty") return FIXTURE.scenarios.empty;
  if (name === "free-locked.installed") return FIXTURE.scenarios["free-locked"].variants.installed;
  if (name === "free-locked.not_installed") {
    return FIXTURE.scenarios["free-locked"].variants.not_installed;
  }
  if (name === "free-locked.pending") {
    return FIXTURE.scenarios["free-locked"].variants.pending;
  }
  throw new Error(`unknown fixture scenario: ${name}`);
}

function buildAppsApiPayload(scenario: FixtureScenario) {
  const platform = scenario.apps.find((app) => app.is_platform) ?? null;
  const defaultCard =
    scenario.defaultAppId === null
      ? null
      : (scenario.apps.find((app) => app.github_app_id === scenario.defaultAppId) ?? null);
  return {
    viewer: { login: "mallory", role: "owner" },
    apps: scenario.apps.map((app) => ({
      github_app_id: app.github_app_id,
      bot_id: app.id,
      github_name: app.name,
      github_slug: app.slug,
      installations: app.account_logins.map((login, idx) => ({
        installation_id: 9000 + idx,
        account_login: login,
        seen_at: "2026-01-01 00:00:00",
      })),
    })),
    available_apps: scenario.apps.map((app) => ({
      id: app.id,
      github_app_id: app.github_app_id,
      name: app.name,
      slug: app.slug,
      avatar_url: app.avatar_url,
      description: app.description,
      owner_workspace_name: app.owner_workspace_name,
      owned: app.owned,
      is_platform: app.is_platform,
      installation: app.installation,
      pending_installations: [],
    })),
    default_app: {
      bot_id: defaultCard?.id ?? null,
      github_app_id: scenario.defaultAppId,
      platform_app:
        scenario.platformApp === null
          ? null
          : platform
            ? {
                id: platform.id,
                github_app_id: platform.github_app_id,
                name: platform.name,
                slug: scenario.platformApp ? scenario.platformApp.slug : platform.slug,
                installed:
                  scenario.platformApp !== undefined
                    ? scenario.platformApp.installed
                    : platform.installation.state === "installed",
              }
            : null,
    },
    shared_bots: [],
  };
}

function buildTargetsApiPayload(scenario: FixtureScenario) {
  const addedTargets: Array<Record<string, unknown>> = [];
  for (const [appId, repos] of Object.entries(scenario.repositoriesByApp)) {
    const app = scenario.apps.find((candidate) => String(candidate.github_app_id) === appId);
    for (const repo of repos) {
      if (!repo.added) continue;
      addedTargets.push({
        target_id: `t-${repo.repo_id}`,
        repo_id: repo.repo_id,
        repo_owner: repo.owner,
        repo_name: repo.name,
        bot_id: app?.id ?? "bot-unknown",
        app_name: app?.name ?? appId,
        review_enabled: 1,
        follow_workspace_defaults: 1,
        last_reviewed_at: null,
        reviews_total: 0,
        reviews_7d: 0,
      });
    }
  }
  return { targets: addedTargets };
}

async function mountScenario(
  scenario: FixtureScenario,
  locale: Locale = "en",
  options?: {
    onPostTargets?: () => Promise<Response>;
    /** Per-read override; `undefined` keeps the fixture payload. */
    onInstallationRepositories?: (call: number) => Response | undefined;
  },
) {
  const boot: SpaBoot = {
    locale,
    login: "mallory",
    name: null,
    workspaceRef: "acme",
    memberships: [
      {
        id: "acme",
        slug: "acme",
        name: "Acme",
        role: "owner",
        plan: scenario.locked ? "Free" : "Pro",
        planId: scenario.locked ? "free" : "pro",
      },
    ],
  };
  const { win, cleanup } = installDom("http://localhost/dashboard/acme/repos");
  const scope = globalThis as unknown as Record<string, unknown>;
  const prevPopState = Object.getOwnPropertyDescriptor(scope, "PopStateEvent");
  scope.PopStateEvent = (win as unknown as Record<string, unknown>).PopStateEvent ?? win.Event;
  const realFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string }> = [];
  let repositoryReads = 0;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method });
    if (url.endsWith("/api/targets")) {
      if (method === "POST" && options?.onPostTargets) return options.onPostTargets();
      return wireJson(buildTargetsApiPayload(scenario));
    }
    if (url.endsWith("/api/apps")) return wireJson(buildAppsApiPayload(scenario));
    const repoMatch = /\/api\/apps\/(\d+)\/installation-repositories(\?.*)?$/.exec(url);
    if (repoMatch) {
      repositoryReads += 1;
      const override = options?.onInstallationRepositories?.(repositoryReads);
      if (override !== undefined) return override;
      const appRepos = scenario.repositoriesByApp[repoMatch[1] ?? ""] ?? [];
      return wireJson({
        repositories: appRepos.map((repo) => ({
          repo_id: repo.repo_id,
          owner: repo.owner,
          name: repo.name,
          claimed: repo.claimed,
          claim_state: repo.claimed ? "claimed" : "unclaimed",
        })),
        degraded: false,
      });
    }
    return wireJson({});
  }) as unknown as typeof fetch;

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const settle = async () => {
    for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
  };
  await act(async () => root.render(createElement(TargetsPage, { boot })));
  await settle();

  const click = async (node: DomElement | null | undefined) => {
    await act(async () => {
      node?.dispatchEvent(
        new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
      );
    });
    await settle();
  };

  const addButton = [...win.document.querySelectorAll("button")].find(
    (btn) => btn.textContent === t(locale, "targets.add"),
  );
  await click(addButton as unknown as DomElement | undefined);

  const dialog = (): DomElement | null =>
    win.document.querySelector('[role="dialog"]') as unknown as DomElement | null;

  const searchInput = (): DomElement | null =>
    win.document.querySelector("#add-repository-search") as unknown as DomElement | null;

  const focusSearch = async () => {
    const input = searchInput();
    await act(async () => {
      input?.dispatchEvent(new win.FocusEvent("focusin", { bubbles: true }));
    });
    await settle();
  };

  const typeQuery = async (value: string) => {
    const input = searchInput();
    const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      input?.dispatchEvent(new win.FocusEvent("focusin", { bubbles: true }));
      setValue?.call(input, value);
      input?.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    await settle();
  };

  const pressKey = async (key: string) => {
    const input = searchInput();
    await act(async () => {
      input?.dispatchEvent(
        new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    });
    await settle();
  };

  const confirmButton = (): DomElement | null => {
    const baseLabel = t(locale, "targets.addDialog.confirm");
    const buttons = [...(dialog()?.querySelectorAll("button") ?? [])];
    return (
      (buttons.find(
        (btn) =>
          btn.textContent === baseLabel || (btn.textContent ?? "").startsWith(`${baseLabel} (`),
      ) as unknown as DomElement | undefined) ?? null
    );
  };

  return {
    win,
    requests,
    dialog,
    searchInput,
    focusSearch,
    typeQuery,
    pressKey,
    click,
    confirmButton,
    unmount: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      if (prevPopState === undefined) delete scope.PopStateEvent;
      else Object.defineProperty(scope, "PopStateEvent", prevPopState);
      cleanup();
    },
  };
}

function popoverOf(win: DomWindow): DomElement | null {
  return win.document.querySelector('[data-slot="repo-combobox-popover"]') as unknown as DomElement | null;
}

function optionsOf(win: DomWindow): DomElement[] {
  return [...win.document.querySelectorAll('[data-slot="repo-combobox-option"]')] as unknown as DomElement[];
}

function chipsOf(win: DomWindow): DomElement[] {
  return [...win.document.querySelectorAll('[data-slot="repo-selected-chip"]')] as unknown as DomElement[];
}

describe("add-repository dialog prototype acceptance contract", () => {
  test("live REPOSITORY_LIST_CAP matches fixture.repositoryListCap and popoverContract.maxVisibleRows", () => {
    expect(REPOSITORY_LIST_CAP).toBe(FIXTURE.repositoryListCap);
    expect(REPOSITORY_LIST_CAP).toBe(FIXTURE.popoverContract.maxVisibleRows);
  });

  test("orderRepositoryApps stably partitions installed cards ahead of non-installed cards", () => {
    const sample: RepositoryAppOption[] = FIXTURE.scenarios.multi.apps.map((app) => ({
      app_id: app.github_app_id,
      bot_id: app.id,
      name: app.name,
      slug: app.slug,
      avatar_url: app.avatar_url,
      description: app.description,
      owner_workspace_name: app.owner_workspace_name,
      owned: app.owned,
      is_platform: app.is_platform,
      installation: app.installation,
      account_logins: app.account_logins,
    }));
    const shuffled = [sample[3]!, sample[0]!, sample[2]!, sample[1]!];
    expect(orderRepositoryApps(shuffled).map((app) => app.app_id)).toEqual([
      170871484,
      900102,
      900309,
      900205,
    ]);
    expect(orderRepositoryApps(sample).map((app) => app.app_id)).toEqual(
      FIXTURE.scenarios.multi.expectedCardOrder ?? [],
    );
  });

  test("scenario: multi satisfies all required/forbidden slots, card order, preselection, and floating popover contract", async () => {
    const scenario = FIXTURE.scenarios.multi;
    const view = await mountScenario(scenario, "en");
    try {
      const dlg = view.dialog();
      expect(dlg !== null).toBe(true);
      expect(view.requests.some((req) => /\/api\/apps\/\d+$/.test(req.url))).toBe(false);

      for (const forbidden of FIXTURE.slots.forbidden) {
        expect(dlg?.querySelector(`[data-slot="${forbidden}"]`) === null, forbidden).toBe(true);
      }

      const cards = [...(dlg?.querySelectorAll('[data-slot="add-app-card"]') ?? [])];
      expect(cards.map((card) => Number(card.getAttribute("data-app-id")))).toEqual(
        scenario.expectedCardOrder ?? [],
      );

      const selectedCard = dlg?.querySelector('[data-slot="add-app-card"][data-selected="true"]');
      expect(Number(selectedCard?.getAttribute("data-app-id"))).toBe(
        scenario.expectedSelectedAppId ?? -1,
      );

      const step2 = dlg?.querySelector('[data-slot="add-step-repositories"]');
      expect(step2?.getAttribute("data-disabled")).toBe(String(!scenario.step2Enabled));

      // Popover opens on focus, floats absolutely, and exposes all required slots once an item is selected.
      expect(popoverOf(view.win) === null).toBe(true);
      await view.focusSearch();
      const pop = popoverOf(view.win);
      expect(pop !== null).toBe(true);
      expect(pop?.getAttribute("class") ?? "").toContain("absolute");
      expect(pop?.getAttribute("class") ?? "").toContain("shadow-(--shadow-pop)");
      expect(pop?.getAttribute("class") ?? "").toContain("border-(--border-strong)");

      await view.click(optionsOf(view.win)[0]);
      for (const required of FIXTURE.slots.required) {
        expect(
          dlg?.querySelector(`[data-slot="${required}"]`) !== null,
          `missing required slot ${required}`,
        ).toBe(true);
      }

      // Outside pointerdown closes the popover while keeping the dialog open.
      if (FIXTURE.popoverContract.closeOnOutsidePointerDown) {
        await act(async () => {
          view.win.document.body.dispatchEvent(
            new view.win.PointerEvent("pointerdown", { bubbles: true, cancelable: true }),
          );
        });
        for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
        expect(popoverOf(view.win) === null).toBe(true);
        expect(view.dialog() !== null).toBe(true);
      }

      // Top-right manage-apps link closes dialog and navigates to /dashboard/acme/apps.
      const manageLink = dlg?.querySelector('[data-slot="add-manage-apps"]') as unknown as DomElement | null;
      expect(manageLink?.getAttribute("href")).toBe("/dashboard/acme/apps");
      await view.click(manageLink);
      expect(view.dialog() === null).toBe(true);
      expect(view.win.location.pathname).toBe("/dashboard/acme/apps");
    } finally {
      await view.unmount();
    }
  });

  test("scenario: none-installed renders hint banner, disables Step 2 and Confirm, and avoids repo fetch", async () => {
    const scenario = FIXTURE.scenarios["none-installed"];
    const view = await mountScenario(scenario, "en");
    try {
      const dlg = view.dialog();
      expect(dlg !== null).toBe(true);
      expect(dlg?.textContent ?? "").toContain(t("en", scenario.expectedBannerKey!));
      expect(dlg?.querySelector('[data-slot="add-app-card"][data-selected="true"]') === null).toBe(
        true,
      );
      expect(
        dlg?.querySelector('[data-slot="add-step-repositories"]')?.getAttribute("data-disabled"),
      ).toBe("true");
      expect(view.confirmButton()?.hasAttribute("disabled")).toBe(true);
      expect(view.requests.some((req) => req.url.endsWith("/installation-repositories"))).toBe(
        false,
      );
      for (const forbidden of FIXTURE.slots.forbidden) {
        expect(dlg?.querySelector(`[data-slot="${forbidden}"]`) === null).toBe(true);
      }
    } finally {
      await view.unmount();
    }
  });

  test("scenario: free-locked.installed locks to the platform App and enables Step 2", async () => {
    const scenario = FIXTURE.scenarios["free-locked"].variants.installed;
    const view = await mountScenario(scenario, "en");
    try {
      const dlg = view.dialog();
      expect(dlg?.textContent ?? "").toContain(t("en", scenario.expectedBannerKey!));
      const cards = [...(dlg?.querySelectorAll('[data-slot="add-app-card"]') ?? [])];
      expect(cards).toHaveLength(1);
      expect(Number(cards[0]?.getAttribute("data-app-id"))).toBe(
        scenario.expectedSelectedAppId ?? -1,
      );
      expect(cards[0]?.getAttribute("data-selected")).toBe("true");
      expect(
        dlg?.querySelector('[data-slot="add-step-repositories"]')?.getAttribute("data-disabled"),
      ).toBe("false");
      await view.focusSearch();
      expect(optionsOf(view.win)).toHaveLength(5);
    } finally {
      await view.unmount();
    }
  });

  test("scenario: free-locked.not_installed shows platformInstallRequired banner and disables Step 2", async () => {
    const scenario = FIXTURE.scenarios["free-locked"].variants.not_installed;
    const view = await mountScenario(scenario, "en");
    try {
      const dlg = view.dialog();
      expect(dlg?.textContent ?? "").toContain(t("en", scenario.expectedBannerKey!));
      const cards = [...(dlg?.querySelectorAll('[data-slot="add-app-card"]') ?? [])];
      expect(cards).toHaveLength(1);
      expect(cards[0]?.getAttribute("href")).toBe(`/dashboard/acme${scenario.expectedInstallRoute}`);
      expect(
        dlg?.querySelector('[data-slot="add-step-repositories"]')?.getAttribute("data-disabled"),
      ).toBe("true");
      expect(view.confirmButton()?.hasAttribute("disabled")).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("Contract A8: Free-plan uninstalled platform App with slug === null fails closed as platformUnavailable", async () => {
    const baseScenario = FIXTURE.scenarios["free-locked"].variants.not_installed;
    const sluglessScenario: FixtureScenario = {
      ...baseScenario,
      apps: baseScenario.apps.map((app) => ({ ...app, slug: null })),
    };
    const view = await mountScenario(sluglessScenario, "en");
    try {
      const dlg = view.dialog();
      expect(dlg?.textContent ?? "").toContain(t("en", "targets.addDialog.platformUnavailable"));
      expect(dlg?.textContent ?? "").not.toContain(
        t("en", "targets.addDialog.platformInstallRequired"),
      );
      expect(dlg?.querySelectorAll('[data-slot="add-app-card"]')).toHaveLength(0);
      expect(
        dlg?.querySelector('[data-slot="add-step-repositories"]')?.getAttribute("data-disabled"),
      ).toBe("true");
      expect(view.confirmButton()?.hasAttribute("disabled")).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("scenario: free-locked.pending shows platformInstallRequired banner, dashed continue card, disables Step 2, and routes on click", async () => {
    const scenario = FIXTURE.scenarios["free-locked"].variants.pending;
    expect(scenario.platformApp?.installed).toBe(true);
    const view = await mountScenario(scenario, "en");
    try {
      const dlg = view.dialog();
      expect(dlg !== null).toBe(true);
      const text = dlg?.textContent ?? "";
      expect(text).toContain(t("en", scenario.expectedBannerKey!));
      expect(text).not.toContain(t("en", "targets.addDialog.platformUnavailable"));
      expect(text).not.toContain(t("en", "targets.addDialog.noApps"));

      const cards = [...(dlg?.querySelectorAll('[data-slot="add-app-card"]') ?? [])];
      expect(cards).toHaveLength(1);
      const card = cards[0] as unknown as DomElement;
      expect(card.getAttribute("data-state")).toBe("pending");
      expect(card.getAttribute("data-installable")).toBe("true");
      expect(card.getAttribute("href")).toBe(`/dashboard/acme${scenario.expectedInstallRoute}`);
      expect(card.textContent ?? "").toContain(t("en", "targets.addDialog.cardContinue"));

      expect(
        dlg?.querySelector('[data-slot="add-step-repositories"]')?.getAttribute("data-disabled"),
      ).toBe("true");
      expect(view.confirmButton()?.hasAttribute("disabled")).toBe(true);
      expect(view.requests.some((req) => req.url.endsWith("/installation-repositories"))).toBe(
        false,
      );

      await view.click(card);
      expect(view.dialog() === null).toBe(true);
      expect(`${view.win.location.pathname}${view.win.location.search}`).toBe(
        `/dashboard/acme${scenario.expectedInstallRoute}`,
      );
    } finally {
      await view.unmount();
    }
  });

  test("Contract A8: Free-plan pending platform App with slug === null fails closed as platformUnavailable", async () => {
    const baseScenario = FIXTURE.scenarios["free-locked"].variants.pending;
    const sluglessScenario: FixtureScenario = {
      ...baseScenario,
      platformApp: baseScenario.platformApp ? { ...baseScenario.platformApp, slug: null } : null,
      apps: baseScenario.apps.map((app) => ({ ...app, slug: null })),
    };
    const view = await mountScenario(sluglessScenario, "en");
    try {
      const dlg = view.dialog();
      expect(dlg?.textContent ?? "").toContain(t("en", "targets.addDialog.platformUnavailable"));
      expect(dlg?.textContent ?? "").not.toContain(
        t("en", "targets.addDialog.platformInstallRequired"),
      );
      expect(dlg?.querySelectorAll('[data-slot="add-app-card"]')).toHaveLength(0);
      expect(
        dlg?.querySelector('[data-slot="add-step-repositories"]')?.getAttribute("data-disabled"),
      ).toBe("true");
      expect(view.confirmButton()?.hasAttribute("disabled")).toBe(true);
      expect(view.requests.some((req) => req.url.endsWith("/installation-repositories"))).toBe(
        false,
      );
    } finally {
      await view.unmount();
    }
  });

  test("scenario: empty renders inline empty card in Step 1, disables Step 2, and closes dialog on jump", async () => {
    const scenario = FIXTURE.scenarios.empty;
    const view = await mountScenario(scenario, "en");
    try {
      const dlg = view.dialog();
      expect(dlg?.querySelector('[data-slot="add-step-app"]') !== null).toBe(true);
      expect(dlg?.textContent ?? "").toContain(t("en", scenario.expectedEmptyKey!));
      expect(
        dlg?.querySelector('[data-slot="add-step-repositories"]')?.getAttribute("data-disabled"),
      ).toBe("true");
      expect(view.confirmButton()?.hasAttribute("disabled")).toBe(true);
      const goLink = [...(dlg?.querySelectorAll("a") ?? [])].find(
        (anchor) => anchor.textContent === t("en", "targets.addDialog.goToApps"),
      ) as unknown as DomElement | undefined;
      expect(goLink?.getAttribute("href")).toBe(`/dashboard/acme${scenario.expectedAppsRoute}`);
      expect(goLink?.hasAttribute("type")).toBe(false);
      await view.click(goLink);
      expect(view.dialog() === null).toBe(true);
      expect(view.win.location.pathname).toBe(`/dashboard/acme${scenario.expectedAppsRoute}`);
    } finally {
      await view.unmount();
    }
  });

  test("fixture interactions: focus-shows-10, query-u-truncates-to-10, query-ss-shows-5-with-disabled-pills", async () => {
    const focusSpec = FIXTURE.interactions.find((entry) => entry.id === "focus-shows-10");
    const queryUSpec = FIXTURE.interactions.find((entry) => entry.id === "query-u-truncates-to-10");
    const querySsSpec = FIXTURE.interactions.find(
      (entry) => entry.id === "query-ss-shows-5-with-disabled-pills",
    );
    expect(focusSpec !== undefined).toBe(true);
    expect(queryUSpec !== undefined).toBe(true);
    expect(querySsSpec !== undefined).toBe(true);
    const view = await mountScenario(FIXTURE.scenarios.multi, "zh_CN");
    try {
      await view.focusSearch();
      expect(popoverOf(view.win) !== null).toBe(true);
      expect(optionsOf(view.win)).toHaveLength(Number(focusSpec!.expectedVisibleCount));
      expect(popoverOf(view.win)?.textContent ?? "").toContain(
        t("zh_CN", focusSpec!.expectedHeaderKey as DictionaryKey, {
          count: Number(focusSpec!.expectedTotalCount),
          cap: FIXTURE.repositoryListCap,
        }),
      );

      await view.typeQuery(String(queryUSpec!.query));
      expect(popoverOf(view.win) !== null).toBe(true);
      expect(optionsOf(view.win)).toHaveLength(Number(queryUSpec!.expectedVisibleCount));
      expect(popoverOf(view.win)?.textContent ?? "").toContain(
        t("zh_CN", queryUSpec!.expectedHeaderKey as DictionaryKey, {
          count: Number(queryUSpec!.expectedTotalMatches),
          cap: FIXTURE.repositoryListCap,
        }),
      );

      await view.typeQuery(String(querySsSpec!.query));
      const rows = optionsOf(view.win);
      const expectedOptions = querySsSpec!.expectedOptions as Array<{
        fullName: string;
        disabled: boolean;
        badgeKey: DictionaryKey | null;
      }>;
      expect(rows).toHaveLength(Number(querySsSpec!.expectedVisibleCount));
      expect(popoverOf(view.win)?.textContent ?? "").toContain(
        t("zh_CN", querySsSpec!.expectedHeaderKey as DictionaryKey, {
          count: Number(querySsSpec!.expectedTotalMatches),
        }),
      );
      for (let index = 0; index < expectedOptions.length; index += 1) {
        const expected = expectedOptions[index]!;
        const row = rows[index]!;
        expect(row.textContent ?? "").toContain(expected.fullName);
        expect(row.hasAttribute("disabled")).toBe(expected.disabled);
        expect(row.querySelector("mark")?.textContent?.toLowerCase()).toBe(
          String(querySsSpec!.query).toLowerCase(),
        );
        if (expected.badgeKey !== null) {
          expect(row.textContent ?? "").toContain(t("zh_CN", expected.badgeKey));
        }
      }
    } finally {
      await view.unmount();
    }
  });

  test("fixture interaction: multi-select-chips-and-confirm-count", async () => {
    const spec = FIXTURE.interactions.find(
      (entry) => entry.id === "multi-select-chips-and-confirm-count",
    );
    expect(spec !== undefined).toBe(true);
    const view = await mountScenario(FIXTURE.scenarios.multi, "zh_CN");
    try {
      await view.focusSearch();
      for (const fullName of spec!.selectFullNames as string[]) {
        const option = optionsOf(view.win).find((row) => (row.textContent ?? "").includes(fullName));
        expect(option !== undefined, fullName).toBe(true);
        await view.click(option);
      }
      expect(popoverOf(view.win) !== null).toBe(Boolean(spec!.popoverRemainsOpen));
      expect(chipsOf(view.win).map((chip) => chip.textContent ?? "")).toEqual(
        spec!.expectedChips as string[],
      );
      expect(view.confirmButton()?.textContent).toBe(
        t("zh_CN", spec!.expectedConfirmKey as DictionaryKey, {
          count: Number(spec!.expectedConfirmCount),
        }),
      );

      const removeName = String(spec!.removeFullName);
      const chipToRemove = chipsOf(view.win).find((chip) =>
        (chip.textContent ?? "").includes(removeName),
      );
      const removeBtn = chipToRemove?.querySelector("button") as unknown as DomElement | null;
      await view.click(removeBtn);

      expect(chipsOf(view.win).map((chip) => chip.textContent ?? "")).toEqual(
        spec!.expectedChipsAfterRemove as string[],
      );
      expect(view.confirmButton()?.textContent).toBe(
        t("zh_CN", spec!.expectedConfirmKey as DictionaryKey, {
          count: Number(spec!.expectedConfirmCountAfterRemove),
        }),
      );
    } finally {
      await view.unmount();
    }
  });

  test("fixture interaction: keyboard-select-and-escape-close", async () => {
    const spec = FIXTURE.interactions.find(
      (entry) => entry.id === "keyboard-select-and-escape-close",
    );
    expect(spec !== undefined).toBe(true);
    const view = await mountScenario(FIXTURE.scenarios.multi, "en");
    try {
      await view.focusSearch();
      for (const key of spec!.keysToSelect as string[]) {
        await view.pressKey(key);
      }
      expect(popoverOf(view.win) !== null).toBe(Boolean(spec!.expectedPopoverOpenAfterSelect));
      expect(chipsOf(view.win).map((chip) => chip.textContent ?? "")).toContain(
        String(spec!.expectedSelectedFullName),
      );

      await view.pressKey(String(spec!.closeKey));
      expect(popoverOf(view.win) !== null).toBe(Boolean(spec!.expectedPopoverOpenAfterEscape));
      // Pressing Escape while the combobox popover is open closes only the popover, never the dialog.
      expect(view.dialog() !== null).toBe(true);
      expect(chipsOf(view.win).map((chip) => chip.textContent ?? "")).toEqual(
        spec!.expectedChipsAfterEscape as string[],
      );
    } finally {
      await view.unmount();
    }
  });

  test("fixture interaction: pending-and-not-installed-cards-route-to-apps-install", async () => {
    const spec = FIXTURE.interactions.find(
      (entry) => entry.id === "pending-and-not-installed-cards-route-to-apps-install",
    );
    expect(spec !== undefined).toBe(true);
    const cases = spec!.cases as Array<{
      scenario: string;
      github_app_id: number;
      state: string;
      expectedRouteSuffix: string;
      closesDialog: boolean;
    }>;

    for (const item of cases) {
      const view = await mountScenario(scenarioByPath(item.scenario), "en");
      try {
        const card = view
          .dialog()
          ?.querySelector(
            `[data-slot="add-app-card"][data-app-id="${item.github_app_id}"]`,
          ) as unknown as DomElement | null;
        expect(card !== null, `${item.scenario}:${item.github_app_id}`).toBe(true);
        expect(card?.getAttribute("data-state")).toBe(item.state);
        expect(card?.getAttribute("href")).toBe(`/dashboard/acme${item.expectedRouteSuffix}`);

        await view.click(card);
        if (item.closesDialog) {
          expect(view.dialog() === null, `${item.scenario}:${item.github_app_id}`).toBe(true);
        }
        expect(`${view.win.location.pathname}${view.win.location.search}`).toBe(
          `/dashboard/acme${item.expectedRouteSuffix}`,
        );
      } finally {
        await view.unmount();
      }
    }
  });

  test("focusin leaving combobox closes the floating popover without closing the dialog, while popover mousedown keeps input focus", async () => {
    const view = await mountScenario(FIXTURE.scenarios.multi, "en");
    try {
      await view.focusSearch();
      const pop = popoverOf(view.win);
      expect(pop !== null).toBe(true);

      // Clicking the popover header strip / container must preventDefault on mousedown so input focus is preserved.
      const header = pop?.querySelector('[role="presentation"]') as unknown as DomElement | null;
      expect(header !== null).toBe(true);
      let headerMouseDownPrevented = false;
      await act(async () => {
        const event = new view.win.MouseEvent("mousedown", { bubbles: true, cancelable: true });
        header?.dispatchEvent(event);
        headerMouseDownPrevented = event.defaultPrevented;
      });
      expect(headerMouseDownPrevented).toBe(true);
      expect(popoverOf(view.win) !== null).toBe(true);

      // Highlight an option so we also confirm activeIndex resets when focus leaves.
      await view.pressKey("ArrowDown");
      expect(view.searchInput()?.hasAttribute("aria-activedescendant")).toBe(true);

      // Tabbing backwards to a Step 1 App card moves focusin outside rootRef and dismisses the popover.
      const appCard = view.dialog()?.querySelector('[data-slot="add-app-card"]') as unknown as DomElement | null;
      expect(appCard !== null).toBe(true);
      await act(async () => {
        appCard?.dispatchEvent(new view.win.FocusEvent("focusin", { bubbles: true }));
      });
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(popoverOf(view.win) === null).toBe(true);
      expect(view.dialog() !== null).toBe(true);
      expect(view.searchInput()?.getAttribute("aria-expanded")).toBe("false");
      expect(view.searchInput()?.hasAttribute("aria-activedescendant")).toBe(false);

      // Re-open, activate a row, and simulate Tab moving focus forward to the footer Cancel button.
      await view.focusSearch();
      await view.pressKey("ArrowDown");
      expect(popoverOf(view.win) !== null).toBe(true);
      expect(view.searchInput()?.hasAttribute("aria-activedescendant")).toBe(true);
      const cancelBtn = [...(view.dialog()?.querySelectorAll("button") ?? [])].find(
        (btn) => btn.textContent === t("en", "common.cancel"),
      ) as unknown as DomElement | undefined;
      expect(cancelBtn !== undefined).toBe(true);
      await act(async () => {
        cancelBtn?.dispatchEvent(new view.win.FocusEvent("focusin", { bubbles: true }));
      });
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(popoverOf(view.win) === null).toBe(true);
      expect(view.dialog() !== null).toBe(true);
      expect(view.searchInput()?.hasAttribute("aria-activedescendant")).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("ArrowDown and ArrowUp skip disabled rows and keep aria-activedescendant aligned to enabled options only", async () => {
    const baseMulti = FIXTURE.scenarios.multi;
    const mixedScenario: FixtureScenario = {
      ...baseMulti,
      repositoriesByApp: {
        ...baseMulti.repositoriesByApp,
        "170871484": [
          { repo_id: 501, owner: "acme", name: "already-added-first", added: true, claimed: false },
          { repo_id: 502, owner: "acme", name: "enabled-alpha", added: false, claimed: false },
          { repo_id: 503, owner: "acme", name: "claimed-middle", added: false, claimed: true },
          { repo_id: 504, owner: "acme", name: "enabled-beta", added: false, claimed: false },
          { repo_id: 505, owner: "acme", name: "already-added-last", added: true, claimed: false },
        ],
      },
    };
    const view = await mountScenario(mixedScenario, "en");
    try {
      const optionByRepoId = (repoId: number): DomElement | undefined =>
        optionsOf(view.win).find((row) => row.getAttribute("data-repo-id") === String(repoId));

      // Closed + ArrowDown opens and jumps straight past leading disabled row 501 to enabled row 502.
      await view.pressKey("ArrowDown");
      expect(popoverOf(view.win) !== null).toBe(true);
      const alpha = optionByRepoId(502);
      const beta = optionByRepoId(504);
      expect(alpha?.getAttribute("data-active")).toBe("true");
      expect(view.searchInput()?.getAttribute("aria-activedescendant")).toBe(alpha?.getAttribute("id"));

      // ArrowDown skips middle claimed row 503 and lands on enabled row 504.
      await view.pressKey("ArrowDown");
      expect(beta?.getAttribute("data-active")).toBe("true");
      expect(alpha?.getAttribute("data-active")).toBe("false");
      expect(view.searchInput()?.getAttribute("aria-activedescendant")).toBe(beta?.getAttribute("id"));

      // ArrowDown at last enabled row does not step onto trailing disabled row 505.
      await view.pressKey("ArrowDown");
      expect(beta?.getAttribute("data-active")).toBe("true");
      expect(optionByRepoId(505)?.getAttribute("data-active")).toBe("false");
      expect(view.searchInput()?.getAttribute("aria-activedescendant")).toBe(beta?.getAttribute("id"));

      // ArrowUp skips middle claimed row 503 back to enabled row 502.
      await view.pressKey("ArrowUp");
      expect(alpha?.getAttribute("data-active")).toBe("true");
      expect(view.searchInput()?.getAttribute("aria-activedescendant")).toBe(alpha?.getAttribute("id"));

      // ArrowUp at first enabled row does not step onto leading disabled row 501.
      await view.pressKey("ArrowUp");
      expect(alpha?.getAttribute("data-active")).toBe("true");
      expect(optionByRepoId(501)?.getAttribute("data-active")).toBe("false");
      expect(view.searchInput()?.getAttribute("aria-activedescendant")).toBe(alpha?.getAttribute("id"));

      // Closing and opening with ArrowUp jumps directly to last enabled row 504 (skipping trailing 505).
      await view.pressKey("Escape");
      expect(popoverOf(view.win) === null).toBe(true);
      await view.pressKey("ArrowUp");
      expect(popoverOf(view.win) !== null).toBe(true);
      const betaAfterReopen = optionByRepoId(504);
      expect(betaAfterReopen?.getAttribute("data-active")).toBe("true");
      expect(view.searchInput()?.getAttribute("aria-activedescendant")).toBe(
        betaAfterReopen?.getAttribute("id"),
      );

      // Filtering so every visible row is disabled leaves aria-activedescendant unset on ArrowDown/ArrowUp.
      await view.typeQuery("already-added");
      expect(optionsOf(view.win)).toHaveLength(2);
      await view.pressKey("ArrowDown");
      expect(view.searchInput()?.hasAttribute("aria-activedescendant")).toBe(false);
      expect(optionsOf(view.win).some((row) => row.getAttribute("data-active") === "true")).toBe(false);
      await view.pressKey("ArrowUp");
      expect(view.searchInput()?.hasAttribute("aria-activedescendant")).toBe(false);
      expect(optionsOf(view.win).some((row) => row.getAttribute("data-active") === "true")).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("parseRepositoryApps normalizes empty-string slug to null before falling back to github_app_id for name", () => {
    const parsed = parseRepositoryApps({
      available_apps: [
        {
          id: "bot-empty-slug",
          github_app_id: 777123,
          name: "",
          slug: "",
          avatar_url: null,
          description: null,
          owner_workspace_name: null,
          owned: true,
          is_platform: false,
          installation: {
            state: "not_installed",
            next_step: "github",
            confirmed: false,
            ready_bot_count: 0,
          },
          pending_installations: [],
        },
      ],
      default_app: null,
      apps: [],
    });
    expect(parsed !== null).toBe(true);
    expect(parsed?.apps[0]?.slug).toBeNull();
    expect(parsed?.apps[0]?.name).toBe("777123");
  });

  test("installed App cards are disabled and ignore clicks while POST /api/targets is in flight", async () => {
    const scenario = FIXTURE.scenarios.multi;
    const deferred: { resolve: ((res: Response) => void) | null } = { resolve: null };
    const view = await mountScenario(scenario, "en", {
      onPostTargets: () =>
        new Promise<Response>((resolve) => {
          deferred.resolve = resolve;
        }),
    });
    try {
      const dlg = view.dialog();
      expect(dlg !== null).toBe(true);

      const primaryCard = () =>
        view
          .dialog()
          ?.querySelector('[data-slot="add-app-card"][data-app-id="170871484"]') as unknown as DomElement | null;
      const secondaryCard = () =>
        view
          .dialog()
          ?.querySelector('[data-slot="add-app-card"][data-app-id="900102"]') as unknown as DomElement | null;

      expect(primaryCard() !== null).toBe(true);
      expect(secondaryCard() !== null).toBe(true);
      expect(primaryCard()?.getAttribute("data-selected")).toBe("true");
      expect(secondaryCard()?.getAttribute("data-selected")).toBe("false");
      expect(primaryCard()?.hasAttribute("disabled")).toBe(false);
      expect(secondaryCard()?.hasAttribute("disabled")).toBe(false);

      await view.focusSearch();
      const firstEnabledOption = optionsOf(view.win).find((row) => !row.hasAttribute("disabled"));
      expect(firstEnabledOption !== undefined).toBe(true);
      await view.click(firstEnabledOption);

      const repoFetchesBeforeSubmit = view.requests.filter((req) =>
        req.url.endsWith("/installation-repositories"),
      ).length;

      await view.click(view.confirmButton());
      expect(
        view.requests.some((req) => req.method === "POST" && req.url.endsWith("/api/targets")),
      ).toBe(true);
      expect(deferred.resolve !== null).toBe(true);

      // While POST /api/targets is in flight, installed App cards are disabled and clicking another App is a no-op.
      expect(primaryCard()?.hasAttribute("disabled")).toBe(true);
      expect(secondaryCard()?.hasAttribute("disabled")).toBe(true);

      await view.click(secondaryCard());
      expect(primaryCard()?.getAttribute("data-selected")).toBe("true");
      expect(secondaryCard()?.getAttribute("data-selected")).toBe("false");
      expect(
        view.requests.filter((req) => req.url.endsWith("/installation-repositories")).length,
      ).toBe(repoFetchesBeforeSubmit);

      // Resolve the in-flight POST so the dialog closes cleanly.
      await act(async () => {
        deferred.resolve?.(
          wireJson(
            {
              created: [{ target_id: "t-new", repo_id: 1001, owner: "acme", name: "repo" }],
              duplicates: [],
            },
            201,
          ),
        );
      });
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(view.dialog() === null).toBe(true);
    } finally {
      deferred.resolve?.(wireJson({ created: [], duplicates: [] }, 201));
      await view.unmount();
    }
  });

  test("the repositories step re-reads through ?refresh=1 on demand", async () => {
    const view = await mountScenario(FIXTURE.scenarios.multi, "en");
    try {
      const repoCalls = () =>
        view.requests.filter((req) => req.url.includes("/installation-repositories"));
      expect(repoCalls()).toHaveLength(1);
      expect(repoCalls()[0]?.url).not.toContain("refresh=1");

      const refresh = [...(view.dialog()?.querySelectorAll("button") ?? [])].find(
        (button) =>
          button.getAttribute("aria-label") === t("en", "targets.addDialog.refreshRepos"),
      );
      await view.click(refresh as unknown as DomElement);

      expect(repoCalls()).toHaveLength(2);
      expect(repoCalls()[1]?.url).toContain("refresh=1");
    } finally {
      await view.unmount();
    }
  });

  test("a refresh drops selections whose repository access was revoked", async () => {
    const scenario = FIXTURE.scenarios.multi;
    const full = scenario.repositoriesByApp[String(scenario.expectedSelectedAppId)] ?? [];
    const granted = full.slice(1);
    const view = await mountScenario(scenario, "en", {
      onInstallationRepositories: (call) => {
        const repositories = call === 1 ? full : granted;
        return wireJson({
          repositories: repositories.map((repo) => ({
            repo_id: repo.repo_id,
            owner: repo.owner,
            name: repo.name,
            claimed: repo.claimed,
            claim_state: repo.claimed ? "claimed" : "unclaimed",
          })),
          degraded: false,
        });
      },
    });
    try {
      await view.focusSearch();
      await view.click(optionsOf(view.win)[0]);
      expect(view.dialog()?.textContent ?? "").toContain(
        t("en", "targets.addDialog.selectedCount", { count: 1 }),
      );

      const refresh = [...(view.dialog()?.querySelectorAll("button") ?? [])].find(
        (button) =>
          button.getAttribute("aria-label") === t("en", "targets.addDialog.refreshRepos"),
      );
      await view.click(refresh as unknown as DomElement);

      // The revoked repository is no longer offered, so it leaves the count
      // and the confirmation gate instead of being silently dropped on submit.
      const text = view.dialog()?.textContent ?? "";
      expect(text).not.toContain(t("en", "targets.addDialog.selectedCount", { count: 1 }));
      expect(view.confirmButton()?.hasAttribute("disabled")).toBe(true);
      await view.click(view.confirmButton());
      expect(
        view.requests.some(
          (request) => request.method === "POST" && request.url.endsWith("/api/targets"),
        ),
      ).toBe(false);
    } finally {
      await view.unmount();
    }
  });
});
