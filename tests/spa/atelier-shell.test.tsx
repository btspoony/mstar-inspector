import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Window } from "happy-dom";
import { t, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { PrQueuePage } from "../../src/spa/pages/PrQueuePage";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { clearQueryCache } from "../../src/spa/query-cache";
import { PULL_REQUESTS_UPDATED_EVENT } from "../../src/spa/shell";
import type { PullRequestRow } from "../../src/spa/pages/data";
import { press, scene } from "./pull-request-fixtures";
import { installDom } from "./dom";

const prRow = (number: number, state: "live" | "none"): PullRequestRow => ({
  number,
  owner: "acme",
  repo: "api",
  title: `Change ${number}`,
  state: "open",
  head_sha: `head-${number}`,
  first_seen_at: "2026-12-28T00:00:00Z",
  last_seen_at: "2026-12-28T00:00:00Z",
  reviewing:
    state === "live"
      ? { state: "live", head_sha: `head-${number}`, acquired_at: "2026-12-28T00:00:00Z" }
      : { state: "none" },
  latest_review: null,
  failure_count: 0,
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type MountOptions = {
  url: string;
  role?: "owner" | "admin" | "member";
  locale?: Locale;
  memberships?: SpaBoot["memberships"];
  children?: (boot: SpaBoot) => ReactNode;
  pullRequestHandler?: (url: string) => Response | Promise<Response>;
  onFetch?: (url: string) => Response | undefined;
};

type MountedShell = {
  win: Window;
  container: Element;
  requested: string[];
  setPullRequestResponse: (response: (url: string) => Response | Promise<Response>) => void;
  goTo: (pathAndSearch: string) => Promise<void>;
  settle: () => Promise<void>;
  unmount: () => Promise<void>;
};

const mounted: MountedShell[] = [];

afterEach(async () => {
  while (mounted.length > 0) await mounted.pop()!.unmount();
});

async function mountShell(options: MountOptions): Promise<MountedShell> {
  const { url, role = "owner", locale = "zh_CN" } = options;
  clearQueryCache();
  const { win, cleanup } = installDom(url);
  const realFetch = globalThis.fetch;
  const scope = globalThis as unknown as Record<string, unknown>;
  const prevPopState = scope.PopStateEvent;
  scope.PopStateEvent = win.PopStateEvent;

  const requested: string[] = [];
  let pullRequestResponse: (url: string) => Response | Promise<Response> =
    options.pullRequestHandler ?? (() => json({ pull_requests: [], repos: [] }));
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    const custom = options.onFetch?.(url);
    if (custom !== undefined) return custom;
    if (url.includes("/api/pull-requests")) return Promise.resolve(pullRequestResponse(url));
    return json({});
  }) as typeof fetch;

  const boot: SpaBoot = {
    locale,
    login: "dana",
    name: "Dana",
    workspaceRef: "acme",
    deploymentMode: "self-hosted",
    memberships: options.memberships ?? [
      { id: "acme", slug: "acme", name: "Acme", role, plan: "Free", planId: "free" },
    ],
  };
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root: Root = createRoot(container as unknown as Element);
  const renderChildren = () =>
    options.children?.(boot) ??
    createElement(
      "div",
      null,
      createElement("input", { "data-testid": "field-input" }),
      createElement("textarea", { "data-testid": "field-textarea" }),
      createElement("select", { "data-testid": "field-select" }),
      createElement("div", { contentEditable: true, suppressContentEditableWarning: true, "data-testid": "field-editable" }),
      createElement("p", null, "Page"),
    );

  const settle = async () => {
    for (let tick = 0; tick < 3; tick += 1) {
      await act(async () => Bun.sleep(0));
    }
  };

  await act(async () => {
    root.render(
      createElement(Layout, {
        boot,
        pathname: new URL(url).pathname,
        flash: null,
        children: renderChildren(),
      }),
    );
  });
  await settle();

  const handle: MountedShell = {
    win,
    container: container as unknown as Element,
    requested,
    setPullRequestResponse: (response) => {
      pullRequestResponse = response;
    },
    goTo: async (pathAndSearch: string) => {
      const next = new URL(pathAndSearch, "http://localhost");
      win.history.pushState(null, "", next.pathname + next.search);
      await act(async () => {
        root.render(
          createElement(Layout, {
            boot,
            pathname: next.pathname,
            flash: null,
            children: renderChildren(),
          }),
        );
        win.dispatchEvent(new win.PopStateEvent("popstate"));
      });
      await settle();
    },
    settle,
    unmount: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      if (prevPopState === undefined) delete scope.PopStateEvent;
      else scope.PopStateEvent = prevPopState;
      clearQueryCache();
      cleanup();
    },
  };
  mounted.push(handle);
  return handle;
}

function dispatchOn(target: { dispatchEvent: (...args: never[]) => unknown }, event: unknown): void {
  (target.dispatchEvent as (value: unknown) => unknown)(event);
}

async function click(win: Window, target: Element | null | undefined): Promise<void> {
  await act(async () => {
    if (target !== null && target !== undefined) {
      dispatchOn(target, new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    }
  });
  await act(async () => {});
}

async function keyBracket(
  win: Window,
  target?: { dispatchEvent: (...args: never[]) => unknown } | null,
  init: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {},
): Promise<void> {
  await act(async () => {
    dispatchOn(target ?? win, new win.KeyboardEvent("keydown", { key: "[", bubbles: true, cancelable: true, ...init }));
  });
}

const sidebarOf = (shell: MountedShell): Element | null => shell.container.querySelector('[data-slot="sidebar"]');
const breadcrumbOf = (shell: MountedShell): Element | null =>
  shell.container.querySelector('[data-slot="topbar-breadcrumb"]');

describe("Atelier topbar and grouped sidebar", () => {
  test("44px header, WorkspaceSwitcher accessible name without aria-label override, groups, and queue breadcrumb", async () => {
    const shell = await mountShell({ url: "http://localhost/dashboard/acme/prs" });
    const header = shell.container.querySelector("header");
    expect(header?.className).toContain("h-11");
    const trigger = header?.querySelector('[data-slot="dropdown-menu-trigger"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-label")).toBeNull();
    expect(trigger?.textContent).toContain("Acme");

    expect(breadcrumbOf(shell)).toBeNull();
    expect(header?.contains(trigger ?? null)).toBe(true);
    expect(sidebarOf(shell)?.getAttribute("data-collapsed")).toBe("false");
    const labels = [...shell.container.querySelectorAll('[data-slot="sidebar-group-label"]')].map((n) => n.textContent);
    expect(labels).toEqual(["Review", "Configure"]);
    const navLinks = [...shell.container.querySelectorAll('[data-slot="sidebar-content"] a')].map((a) =>
      a.getAttribute("href"),
    );
    expect(navLinks).toEqual([
      "/dashboard/acme/prs",
      "/dashboard/acme/insights",
      "/dashboard/acme/repos",
      "/dashboard/acme/bots",
      "/dashboard/acme/apps",
      "/dashboard/acme/settings",
    ]);
  });

  test("?pr= detail breadcrumb shows #418 and its queue link navigates back to the list; insights and settings members breadcrumbs", async () => {
    const shell = await mountShell({ url: "http://localhost/dashboard/acme/prs" });
    await shell.goTo("/dashboard/acme/prs?pr=acme/api/418");
    expect(breadcrumbOf(shell)?.textContent).toContain("PR 队列");
    expect(breadcrumbOf(shell)?.textContent).toContain("#418");

    const queueLink = [...(breadcrumbOf(shell)?.querySelectorAll("a") ?? [])].find((a) =>
      a.textContent?.includes("PR 队列"),
    );
    expect(queueLink).toBeDefined();
    await click(shell.win, queueLink);
    await shell.settle();
    expect(shell.win.location.pathname).toBe("/dashboard/acme/prs");
    expect(shell.win.location.search).toBe("");
    expect(breadcrumbOf(shell)).toBeNull();

    await shell.goTo("/dashboard/acme/insights");
    expect(breadcrumbOf(shell)).toBeNull();

    await shell.goTo("/dashboard/acme/settings?tab=members");
    expect(breadcrumbOf(shell)?.textContent).toContain("设置");
    expect(breadcrumbOf(shell)?.textContent).toContain("成员");
    const settingsLink = [...(breadcrumbOf(shell)?.querySelectorAll("a") ?? [])].find((a) =>
      a.textContent?.includes("设置"),
    );
    await click(shell.win, settingsLink);
    await shell.settle();
    expect(shell.win.location.search).toBe("");
    expect(breadcrumbOf(shell)).toBeNull();
  });

  test("top-level pages omit topbar-breadcrumb while detail pages render clickable breadcrumbs and keep switcher", async () => {
    const shell = await mountShell({ url: "http://localhost/dashboard/acme/prs" });
    for (const segment of ["prs", "insights", "repos", "bots", "apps", "settings"]) {
      await shell.goTo(`/dashboard/acme/${segment}`);
      expect(breadcrumbOf(shell), segment).toBeNull();
      const header = shell.container.querySelector("header");
      const switcher = header?.querySelector('[data-slot="dropdown-menu-trigger"]');
      expect(switcher).not.toBeNull();
      expect(switcher?.textContent).toContain("Acme");
    }

    await shell.goTo("/dashboard/acme/prs?pr=owner/repo/1474");
    const prLink = [...(breadcrumbOf(shell)?.querySelectorAll("a") ?? [])].find(
      (a) => a.textContent === "PR 队列",
    );
    expect(prLink?.getAttribute("href")).toBe("/dashboard/acme/prs");
    expect(breadcrumbOf(shell)?.querySelector('[aria-current="page"]')?.textContent).toBe("#1474");

    await shell.goTo("/dashboard/acme/repos/t-1?repo=acme/api");
    expect(breadcrumbOf(shell)?.querySelector("a")?.textContent).toBe("仓库");
    expect(breadcrumbOf(shell)?.querySelector("a")?.getAttribute("href")).toBe("/dashboard/acme/repos");
    expect(breadcrumbOf(shell)?.querySelector('[aria-current="page"]')?.textContent).toBe("acme/api");

    await shell.goTo("/dashboard/acme/bots/bot-7");
    expect(breadcrumbOf(shell)?.querySelector("a")?.textContent).toBe("机器人");
    expect(breadcrumbOf(shell)?.querySelector("a")?.getAttribute("href")).toBe("/dashboard/acme/bots");
    expect(breadcrumbOf(shell)?.querySelector('[aria-current="page"]')?.textContent).toBe("bot-7");

    await shell.goTo("/dashboard/acme/apps/app-9");
    expect(breadcrumbOf(shell)?.querySelector("a")?.textContent).toBe("应用");
    expect(breadcrumbOf(shell)?.querySelector("a")?.getAttribute("href")).toBe("/dashboard/acme/apps");
    expect(breadcrumbOf(shell)?.querySelector('[aria-current="page"]')?.textContent).toBe("app-9");
  });

  test("collapse button and [ toggle the sidebar, ignoring modifier keys, form fields, contenteditable, and open dialogs", async () => {
    const shell = await mountShell({ url: "http://localhost/dashboard/acme/prs" });
    const toggle = () => shell.container.querySelector('[data-slot="sidebar-collapse-toggle"]');
    expect(toggle()?.getAttribute("aria-label")).toBe(t("zh_CN", "nav.collapseSidebar"));
    expect(toggle()?.getAttribute("title")).toContain("[");

    await click(shell.win, toggle());
    expect(sidebarOf(shell)?.getAttribute("data-collapsed")).toBe("true");
    expect(toggle()?.getAttribute("aria-label")).toBe(t("zh_CN", "nav.expandSidebar"));
    await click(shell.win, toggle());
    expect(sidebarOf(shell)?.getAttribute("data-collapsed")).toBe("false");

    await keyBracket(shell.win);
    expect(sidebarOf(shell)?.getAttribute("data-collapsed")).toBe("true");
    await keyBracket(shell.win);
    expect(sidebarOf(shell)?.getAttribute("data-collapsed")).toBe("false");

    await keyBracket(shell.win, shell.win, { metaKey: true });
    expect(sidebarOf(shell)?.getAttribute("data-collapsed")).toBe("false");

    for (const selector of ["[data-testid=field-input]", "[data-testid=field-textarea]", "[data-testid=field-select]", "[data-testid=field-editable]"]) {
      const field = shell.container.querySelector(selector) as unknown as HTMLElement | null;
      expect(field).not.toBeNull();
      await act(async () => field?.focus());
      await keyBracket(shell.win, field);
      await keyBracket(shell.win);
      expect(sidebarOf(shell)?.getAttribute("data-collapsed"), selector).toBe("false");
      await act(async () => field?.blur());
    }

    const dialog = shell.win.document.createElement("div");
    dialog.setAttribute("role", "dialog");
    shell.win.document.body.appendChild(dialog);
    await keyBracket(shell.win, shell.win.document.body);
    expect(sidebarOf(shell)?.getAttribute("data-collapsed")).toBe("false");
    dialog.remove();

    await keyBracket(shell.win);
    expect(sidebarOf(shell)?.getAttribute("data-collapsed")).toBe("true");
  });

  test("reviewing pulse appears only for managers with live reviewing rows and updates on the refresh event", async () => {
    const shell = await mountShell({ url: "http://localhost/dashboard/acme/prs" });
    shell.setPullRequestResponse(() =>
      json({ pull_requests: [prRow(418, "live"), prRow(419, "none")], repos: ["acme/api"] }),
    );
    await act(async () => {
      dispatchOn(shell.win, new shell.win.CustomEvent(PULL_REQUESTS_UPDATED_EVENT));
    });
    await shell.settle();

    const pulse = shell.container.querySelector('[data-slot="reviewing-pulse"]');
    expect(pulse).not.toBeNull();
    expect(pulse?.classList.contains("hidden")).toBe(false);
    expect(pulse?.textContent).toContain("1");
    expect(shell.requested.some((url) => url.includes("/dashboard/acme/api/pull-requests"))).toBe(true);
    expect(shell.container.querySelector('[data-slot="nav-reviewing-count"]')?.textContent).toBe("1");

    await click(shell.win, shell.container.querySelector('[data-slot="sidebar-collapse-toggle"]'));
    const collapsedSidebar = sidebarOf(shell);
    expect(collapsedSidebar?.getAttribute("data-collapsed")).toBe("true");
    expect(collapsedSidebar?.className).toContain("w-14");
    const collapsedBadge = collapsedSidebar?.querySelector('[data-slot="nav-reviewing-count"]');
    expect(collapsedBadge?.textContent).toBe("1");
    expect(collapsedBadge?.className).not.toContain("sr-only");
    for (const button of collapsedSidebar?.querySelectorAll('[data-slot="sidebar-menu-button"]') ?? []) {
      expect(button.className).toContain("justify-center");
    }

    shell.setPullRequestResponse(() =>
      json({ pull_requests: [prRow(418, "live"), prRow(420, "live")], repos: ["acme/api"] }),
    );
    await act(async () => {
      dispatchOn(shell.win, new shell.win.CustomEvent(PULL_REQUESTS_UPDATED_EVENT));
    });
    await shell.settle();
    expect(shell.container.querySelector('[data-slot="reviewing-pulse"]')?.textContent).toContain("2");
  });

  test("reviewing pulse stays hidden with zero live rows, on 403, and on invalid payloads", async () => {
    for (const response of [
      () => json({ pull_requests: [prRow(419, "none")], repos: ["acme/api"] }),
      () => json({ error: "forbidden" }, 403),
      () => json({ unexpected: true }),
    ]) {
      const shell = await mountShell({ url: "http://localhost/dashboard/acme/prs" });
      shell.setPullRequestResponse(response);
      await act(async () => {
        dispatchOn(shell.win, new shell.win.CustomEvent(PULL_REQUESTS_UPDATED_EVENT));
      });
      await shell.settle();
      expect(shell.container.querySelector('[data-slot="reviewing-pulse"]')).toBeNull();
      await shell.unmount();
      mounted.splice(mounted.indexOf(shell), 1);
    }
  });

  test("reviewing pulse keeps previous count on transient 500/parse failure and reads workspace-scoped URL on popstate", async () => {
    const shell = await mountShell({
      url: "http://localhost/dashboard/acme/prs",
      pullRequestHandler: () =>
        json({ pull_requests: [prRow(418, "live"), prRow(419, "none")], repos: ["acme/api"] }),
    });
    try {
      const pulse = () => shell.container.querySelector('[data-slot="reviewing-pulse"]');
      expect(pulse()?.textContent).toContain("1");
      expect(
        shell.requested.some((url) => url.includes("/dashboard/acme/api/pull-requests")),
      ).toBe(true);

      shell.setPullRequestResponse(() => json({ error: "server" }, 500));
      await act(async () => {
        dispatchOn(shell.win, new shell.win.CustomEvent(PULL_REQUESTS_UPDATED_EVENT));
      });
      await shell.settle();
      expect(pulse()?.textContent).toContain("1");

      shell.setPullRequestResponse(() => json({ unexpected: true }));
      await act(async () => {
        dispatchOn(shell.win, new shell.win.CustomEvent(PULL_REQUESTS_UPDATED_EVENT));
      });
      await shell.settle();
      expect(pulse()?.textContent).toContain("1");

      const before = shell.requested.filter((url) =>
        url.includes("/dashboard/acme/api/pull-requests"),
      ).length;
      shell.setPullRequestResponse(() =>
        json({ pull_requests: [prRow(418, "live"), prRow(420, "live")], repos: ["acme/api"] }),
      );
      await act(async () => {
        shell.win.history.pushState(null, "", "/dashboard/acme/prs?pr=&tab=all");
        dispatchOn(shell.win, new shell.win.PopStateEvent("popstate"));
      });
      await shell.settle();
      expect(pulse()?.textContent).toContain("2");
      expect(
        shell.requested.filter((url) => url.includes("/dashboard/acme/api/pull-requests")).length,
      ).toBeGreaterThan(before);
    } finally {
      await shell.unmount();
      mounted.splice(mounted.indexOf(shell), 1);
    }
  });

  test("a plain member never triggers a pull-requests read for the pulse or sidebar count", async () => {
    const shell = await mountShell({ url: "http://localhost/dashboard/acme/prs", role: "member" });
    shell.setPullRequestResponse(() => json({ pull_requests: [prRow(418, "live")], repos: ["acme/api"] }));
    await act(async () => {
      dispatchOn(shell.win, new shell.win.CustomEvent(PULL_REQUESTS_UPDATED_EVENT));
      dispatchOn(shell.win, new shell.win.PopStateEvent("popstate"));
    });
    await shell.settle();
    expect(shell.container.querySelector('[data-slot="reviewing-pulse"]')).toBeNull();
    expect(shell.container.querySelector('[data-slot="nav-reviewing-count"]')).toBeNull();
    expect(shell.requested.some((url) => url.includes("/api/pull-requests"))).toBe(false);
  });

  test("breadcrumb tracks PrQueuePage replaceState on row open and Back to list without popstate", async () => {
    const shell = await mountShell({
      url: "http://localhost/dashboard/acme/prs",
      pullRequestHandler: () =>
        json({ pull_requests: [prRow(418, "none")], repos: ["acme/api"] }),
      onFetch: (raw) => {
        const pathname = new URL(raw, "http://localhost").pathname;
        if (pathname.endsWith("/pull-requests/acme/api/418")) {
          return json(
            scene({}, { owner: "acme", repo: "api", number: 418, title: "Change 418" }, null).detail,
          );
        }
        if (/\/pull-requests\/acme\/api\/418\/(findings|reviews|failures)$/.test(pathname)) {
          return json({ items: [], total: 0 });
        }
        if (pathname.endsWith("/feedback")) return json({ items: [] });
        return undefined;
      },
      children: (boot) => createElement(PrQueuePage, { boot }),
    });

    expect(breadcrumbOf(shell)).toBeNull();

    const titleButton = [...shell.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Change 418",
    );
    expect(titleButton).toBeDefined();
    await press(shell.win, titleButton);
    await shell.settle();

    expect(shell.win.location.search).toContain("pr=acme");
    expect(breadcrumbOf(shell)?.textContent).toContain("#418");
    expect(
      breadcrumbOf(shell)?.querySelector('[aria-current="page"]')?.textContent,
    ).toBe("#418");

    const backButton = [...shell.container.querySelectorAll("button")].find(
      (button) => button.textContent === t("zh_CN", "pullRequests.backToList"),
    );
    expect(backButton).toBeDefined();
    await press(shell.win, backButton);
    await shell.settle();

    expect(new URLSearchParams(shell.win.location.search).get("pr")).toBeNull();
    expect(breadcrumbOf(shell)).toBeNull();
  });

  test("breadcrumb tracks WorkspaceSettingsPage tab replaceState without popstate", async () => {
    const shell = await mountShell({
      url: "http://localhost/dashboard/acme/settings",
      children: (boot) => createElement(WorkspaceSettingsPage, { boot }),
    });

    const breadcrumbText = () => breadcrumbOf(shell)?.textContent ?? "";
    expect(breadcrumbOf(shell)).toBeNull();

    const tabs = () => [...shell.container.querySelectorAll('[role="tab"]')];
    const membersTab = tabs().find(
      (node) => node.textContent === t("zh_CN", "workspace.tabMembers"),
    );
    expect(membersTab).toBeDefined();
    await press(shell.win, membersTab);
    await shell.settle();

    expect(new URLSearchParams(shell.win.location.search).get("tab")).toBe("members");
    expect(breadcrumbText()).toContain(t("zh_CN", "nav.members"));
    expect(
      breadcrumbOf(shell)?.querySelector('[aria-current="page"]')?.textContent,
    ).toBe(t("zh_CN", "nav.members"));

    const usageTab = tabs().find(
      (node) => node.textContent === t("zh_CN", "workspace.usageHeading"),
    );
    expect(usageTab).toBeDefined();
    await press(shell.win, usageTab);
    await shell.settle();

    expect(new URLSearchParams(shell.win.location.search).get("tab")).toBe("plan-usage");
    expect(breadcrumbOf(shell)).toBeNull();
  });

  test("reviewing count resets on workspace switch and ignores a late previous-workspace response", async () => {
    const gates: Array<{ url: string; resolve: (response: Response) => void }> = [];
    const shell = await mountShell({
      url: "http://localhost/dashboard/acme/prs",
      memberships: [
        { id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" },
        { id: "beta", slug: "beta", name: "Beta", role: "owner", plan: "Free", planId: "free" },
      ],
      pullRequestHandler: (url) => {
        const gate = Promise.withResolvers<Response>();
        gates.push({ url, resolve: gate.resolve });
        return gate.promise;
      },
    });

    const pulse = () => shell.container.querySelector('[data-slot="reviewing-pulse"]');
    const aGates = gates.filter((gate) =>
      gate.url.includes("/dashboard/acme/api/pull-requests"),
    );
    expect(aGates.length).toBeGreaterThan(0);

    await shell.goTo("/dashboard/beta/prs");
    expect(pulse()).toBeNull();

    const bGates = gates.filter((gate) =>
      gate.url.includes("/dashboard/beta/api/pull-requests"),
    );
    expect(bGates.length).toBeGreaterThan(0);
    await act(async () => {
      for (const gate of bGates) {
        gate.resolve(
          json({
            pull_requests: [prRow(11, "live"), prRow(12, "live")],
            repos: ["acme/api"],
          }),
        );
      }
      await Bun.sleep(0);
    });
    await shell.settle();
    expect(pulse()?.textContent).toContain(t("zh_CN", "nav.reviewingCount", { count: 2 }));

    await act(async () => {
      for (const gate of aGates) {
        gate.resolve(json({ pull_requests: [prRow(13, "live")], repos: ["acme/api"] }));
      }
      await Bun.sleep(0);
    });
    await shell.settle();
    expect(pulse()?.textContent).toContain(t("zh_CN", "nav.reviewingCount", { count: 2 }));
    expect(shell.container.querySelector('[data-slot="nav-reviewing-count"]')?.textContent).toBe("2");
  });
});
