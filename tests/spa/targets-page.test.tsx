import { describe, expect, jest, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { type Element as DomElement, type Window as DomWindow } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import { PREFETCH_INTENT_MS, cachedApiJson } from "../../src/spa/query-cache";
import type { SpaBoot } from "../../src/spa/boot";
import {
  AddRepositoryDialogBody,
  AddRepositoryDialog,
  REPOSITORY_LIST_CAP,
  repositoryCountLabel,
  TargetDetailPage,
  TargetsPage,
  loadTargetDetail,
  TargetsView,
  targetsNavigation,
  targetStatusPill,
} from "../../src/spa/pages/TargetsPage";
import type { RepositoryOptionsState } from "../../src/spa/pages/TargetsPage";
import { RepositoryCombobox } from "../../src/spa/components/repository-combobox";
import {
  parseRepositoryApps,
  parseTargetCreate,
  parseTargetDetailTab,
  parseTargets,
  targetCreateRefusal,
  targetDetailTabQuery,
} from "../../src/spa/pages/data";
import { TargetSettingsTab } from "../../src/spa/pages/TargetSettingsTab";
import type {
  InstallationRepository,
  InstallationRepositoryOption,
  RepositoryAppOption,
  TargetListRow,
} from "../../src/spa/pages/data";
import { withLocation } from "./browser-stub";
import { installDom } from "./dom";
import { press } from "./pull-request-fixtures";

const row = (overrides: Partial<TargetListRow> = {}): TargetListRow => ({
  target_id: "t-1",
  repo_id: 501,
  repo_owner: "acme",
  repo_name: "api",
  bot_id: "bot-1",
  app_name: "Acme Inspector",
  review_enabled: 1,
  follow_workspace_defaults: 1,
  last_reviewed_at: null,
  reviews_total: 0,
  reviews_7d: 0,
  blocked: false,
  blocked_reason: null,
  ...overrides,
});

const app = (overrides: Partial<RepositoryAppOption> = {}): RepositoryAppOption => ({
  app_id: 9401,
  bot_id: "bot-1",
  name: "Acme Inspector",
  slug: "acme-inspector",
  avatar_url: null,
  description: null,
  owner_workspace_name: "Acme",
  owned: true,
  is_platform: false,
  installation: {
    state: "installed",
    next_step: null,
    confirmed: true,
    ready_bot_count: 1,
  },
  account_logins: ["acme"],
  ...overrides,
});

const availableCard = (
  overrides: Partial<{
    id: string;
    github_app_id: number;
    name: string;
    slug: string | null;
    owned: boolean;
    is_platform: boolean;
    state: "installed" | "pending" | "not_installed";
    connect_available: boolean;
  }> = {},
) => {
  const state = overrides.state ?? "installed";
  return {
    id: overrides.id ?? "bot-1",
    github_app_id: overrides.github_app_id ?? 9401,
    name: overrides.name ?? "Acme Inspector",
    slug: "slug" in overrides ? (overrides.slug ?? null) : "acme-inspector",
    avatar_url: null,
    description: null,
    owner_workspace_name: "Acme",
    owned: overrides.owned ?? true,
    is_platform: overrides.is_platform ?? false,
    ...(overrides.connect_available === undefined
      ? {}
      : { connect_available: overrides.connect_available }),
    installation:
      state === "installed"
        ? { state: "installed" as const, next_step: null, confirmed: true, ready_bot_count: 1 }
        : state === "pending"
          ? { state: "pending" as const, next_step: "bots" as const, confirmed: false, ready_bot_count: 0 }
          : { state: "not_installed" as const, next_step: "github" as const, confirmed: false, ready_bot_count: 0 },
    pending_installations: [],
  };
};

const offered = (
  row: InstallationRepositoryOption,
  claimed = false,
): InstallationRepository => ({ ...row, claimed, claim_state: "claimed" });

const repositories = (...rows: InstallationRepository[]): RepositoryOptionsState => ({
  state: "ok",
  repositories: rows,
  degraded: false,
});

function renderBody(props: {
  apps: RepositoryAppOption[];
  appId?: string;
  platformApp?: {
    id?: string;
    github_app_id?: number;
    name?: string;
    slug: string | null;
    installed: boolean;
  } | null;
  locked?: boolean;
  defaultAppId?: number | null;
  repos?: RepositoryOptionsState;
  existing?: number[];
  selected?: number[];
  notice?: { kind: "warn" | "error"; message: string } | null;
}): string {
  return withLocation("/dashboard/acme/repos", () =>
    renderToStaticMarkup(
      createElement(AddRepositoryDialogBody, {
        locale: "en",
        apps: props.apps,
        appId: props.appId ?? (props.apps[0] ? String(props.apps[0].app_id) : ""),
        platformApp: props.platformApp ?? null,
        locked: props.locked ?? false,
        defaultAppId: props.defaultAppId ?? null,
        repositories: props.repos ?? repositories(),
        existingRepoIds: new Set(props.existing ?? []),
        selectedRepoIds: new Set(props.selected ?? []),
        notice: props.notice ?? null,
        busy: false,
        onSelectApp: () => {},
        onToggleRepo: () => {},
        onRetryRepositories: () => {},
        onSubmit: () => {},
        onCancel: () => {},
      }),
    ),
  );
}

function stripTags(markup: string): string {
  return markup.replace(/<[^>]*>/g, "");
}

function rowMarkup(markup: string, identity: string): string {
  const rows = markup.split("<tr ").slice(1);
  const found = rows.find((part) => part.includes(identity));
  if (found === undefined) throw new Error(`no row names ${identity}`);
  return found;
}

function headers(markup: string): string[] {
  return [...markup.matchAll(/<th [^>]*>([\s\S]*?)<\/th>/g)].map((cell) => (cell[1] ?? "").trim());
}

function confirmDisabled(markup: string): boolean {
  const label = t("en", "targets.addDialog.confirm");
  const confirm = new RegExp(`<button[^>]*>${label}(?: \\(\\d+\\))?</button>`).exec(markup);
  if (confirm === null) throw new Error("the dialog rendered no confirm button");
  return /\sdisabled=""/.test(confirm[0]);
}

describe("repository list (static SSR)", () => {
  const renderView = (targets: TargetListRow[], onAdd?: () => void): string =>
    withLocation("/dashboard/acme/repos", () =>
      renderToStaticMarkup(
        createElement(TargetsView, { locale: "en", state: "ok", targets, onRetry: () => {}, onAdd }),
      ),
    );

  test("the fixed 所有仓库 aggregate row leads, and each live target gets one row", () => {
    const markup = renderView([
      row({ target_id: "t-1", repo_name: "api", last_reviewed_at: "2026-01-01 00:00:00" }),
      row({ target_id: "t-2", repo_id: 502, repo_name: "web", review_enabled: 0 }),
    ]);
    expect(markup.indexOf(t("en", "targets.allRepositories"))).toBeLessThan(markup.indexOf("acme/api"));
    expect(markup).toContain(t("en", "targets.allRepositoriesMeta"));
    expect(markup).toContain("2 repositories");
    expect(markup).toContain('href="/dashboard/acme/repos/all"');
    expect(markup).toContain('href="/dashboard/acme/repos/t-1"');
    expect(markup).toContain('href="/dashboard/acme/repos/t-2"');
    expect(markup).toContain(t("en", "targets.status.reviewable"));
    expect(markup).toContain(t("en", "targets.status.paused"));
    expect(markup).toContain("cursor-pointer");
  });

  test("a blocked target renders the blocked danger pill instead of Reviewable", () => {
    const blocked = row({ blocked: true, blocked_reason: "bot_not_shared" });
    const markup = renderView([blocked]);
    expect(markup).toContain(t("en", "targets.status.blocked"));
    expect(markup).not.toContain(t("en", "targets.status.reviewable"));
    expect(markup).toContain('data-tone="danger"');
  });

  test("the table speaks the review vocabulary: repository, state, totals, 7 days, last review", () => {
    const markup = renderView([row({ reviews_total: 7, reviews_7d: 2 })]);
    expect(headers(markup)).toEqual([
      t("en", "targets.columnRepository"),
      t("en", "targets.columnState"),
      t("en", "targets.columnReviews"),
      t("en", "targets.columnReviews7d"),
      t("en", "targets.columnLastReview"),
    ]);
    const targetRow = rowMarkup(markup, "acme/api");
    expect(targetRow).toContain("acme/api");
    expect(targetRow).toContain("Acme Inspector");
    expect(targetRow).toContain(">7<");
    expect(targetRow).toContain(">2<");
  });

  test("an empty workspace keeps the fixed row and states the empty case", () => {
    const markup = renderView([], () => {});
    expect(markup).toContain(t("en", "targets.allRepositories"));
    expect(markup).toContain("0 repositories");
    expect(markup).toContain(t("en", "targets.emptyTitle"));
    expect(markup).toContain(t("en", "targets.emptyDescription"));
    // R5: the empty state's single call to action is 添加仓库.
    const action = /<div data-slot="empty-state-action"[^>]*>([\s\S]*?)<\/div>/.exec(markup);
    if (action === null) throw new Error("the empty state rendered no action");
    expect(action[0]).toContain("<button ");
    expect(action[0]).toContain(`>${t("en", "targets.add")}</button>`);
  });

  test("the default face omits a pending target's row link", () => {
    const markup = renderView([
      row({ target_id: "t-web", repo_id: null, repo_owner: "acme", repo_name: "web" }),
    ]);
    expect(markup).not.toContain('href="/dashboard/acme/repos/t-web"');
    expect(markup).not.toContain("acme/web");
  });

  test("a target without repo_id but with owner/name is hidden from the default face", () => {
    const markup = renderView([row({ repo_id: null, repo_owner: "42ch-dev", repo_name: "nexus" })]);
    expect(markup).not.toContain("42ch-dev/nexus");
  });

  test("an all-pending workspace shows the available-empty copy on the default face", () => {
    const markup = renderView([
      row({ target_id: "t-web", repo_id: null, repo_owner: "acme", repo_name: "web" }),
    ]);
    expect(markup).toContain(t("en", "targets.filterEmptyAvailable"));
  });

  test("the table sums review volume from the row aggregates without a metric band", () => {
    const markup = renderView([
      row({ target_id: "t-1", reviews_total: 10, reviews_7d: 4 }),
      row({
        target_id: "t-2",
        repo_id: null,
        repo_owner: "acme",
        repo_name: "web",
        reviews_total: 3,
        reviews_7d: 1,
        last_reviewed_at: "2026-01-03 00:00:00",
      }),
      row({ target_id: "t-3", repo_id: null, repo_owner: null, repo_name: null }),
    ]);
    expect(markup).toContain(t("en", "targets.heading"));
    expect(markup).not.toContain("Repositories reviewed by this workspace and their review settings.");
    expect(markup).not.toContain('data-slot="page-header-subtitle"');
    expect(markup).not.toContain("acme/web");
    expect(markup).not.toContain('data-slot="metric-band"');
    expect(markup).not.toContain('data-slot="metric"');
    expect(markup).toContain(t("en", "targets.filterUninstalled", { count: 2 }));
  });

  test("an empty workspace renders no stat band", () => {
    const markup = renderView([]);
    expect(markup).not.toContain('data-slot="metric-band"');
    expect(markup).not.toContain('data-slot="metric"');
  });

  test("a load failure shows the error face with the fixed row still reachable", () => {
    const markup = withLocation("/dashboard/acme/repos", () =>
      renderToStaticMarkup(
        createElement(TargetsView, { locale: "en", state: "error", targets: null, onRetry: () => {} }),
      ),
    );
    expect(markup).toContain(t("en", "common.loadFailed"));
    expect(markup).toContain(t("en", "common.retry"));
  });
});

describe("the 待安装 filter (mounted)", () => {
  test("the filter carries the count, narrows the table, and keeps the payload order", async () => {
    const targets = [
      row({ target_id: "t-1", repo_name: "api", reviews_total: 5 }),
      row({ target_id: "t-2", repo_id: null, repo_name: "web", reviews_total: 3 }),
      row({ target_id: "t-3", repo_name: "docs", reviews_total: 1 }),
    ];
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/repos");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () =>
      root.render(createElement(TargetsView, { locale: "en", state: "ok", targets, onRetry: () => {} })),
    );
    try {
      const initial = container.textContent ?? "";
      expect(initial).toContain("acme/api");
      expect(initial).toContain("acme/docs");
      expect(initial).not.toContain("acme/web");

      const segment = [...container.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "targets.filterUninstalled", { count: 1 }),
      );
      expect(segment).toBeDefined();

      await act(async () => {
        segment?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      const text = container.textContent ?? "";
      expect(text).toContain("acme/web");
      expect(text).not.toContain("acme/api");
      expect(text).not.toContain("acme/docs");
      const pendingRow = rowMarkup(container.innerHTML, "acme/web");
      expect(pendingRow).toContain(t("en", "targets.status.uninstalled"));
      expect(pendingRow).toContain('data-tone="warn"');
      expect(text).toContain(t("en", "targets.allRepositories"));
      expect(text.indexOf(t("en", "targets.allRepositories"))).toBeLessThan(text.indexOf("acme/web"));

      const all = [...container.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "targets.filterAvailable"),
      );
      await act(async () => {
        all?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      const restored = container.textContent ?? "";
      expect(restored).not.toContain("acme/web");
      expect(restored.indexOf("acme/api")).toBeLessThan(restored.indexOf("acme/docs"));
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });

  test("a reload that empties the pending set restores the available face and drops the toggle", async () => {
    const targets = [
      row({ target_id: "t-1", repo_name: "api" }),
      row({ target_id: "t-2", repo_id: null, repo_name: "web" }),
      row({ target_id: "t-3", repo_name: "docs" }),
    ];
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/repos");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () =>
      root.render(createElement(TargetsView, { locale: "en", state: "ok", targets, onRetry: () => {} })),
    );
    try {
      const segment = [...container.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "targets.filterUninstalled", { count: 1 }),
      );
      await act(async () => {
        segment?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      const narrowed = container.textContent ?? "";
      expect(narrowed).toContain("acme/web");
      expect(narrowed).not.toContain("acme/api");
      expect(narrowed).not.toContain("acme/docs");
      expect(segment?.getAttribute("data-state")).toBe("on");

      const reloaded = targets.map((target) =>
        target.target_id === "t-2" ? { ...target, repo_id: 501 } : target,
      );
      await act(async () =>
        root.render(createElement(TargetsView, { locale: "en", state: "ok", targets: reloaded, onRetry: () => {} })),
      );

      const text = container.textContent ?? "";
      expect(text).toContain("acme/api");
      expect(text).toContain("acme/web");
      expect(text).toContain("acme/docs");
      const toggleLabels = [...container.querySelectorAll("button")].map((node) => node.textContent);
      expect(toggleLabels).not.toContain(t("en", "targets.filterAvailable"));
      expect(toggleLabels).not.toContain(t("en", "targets.filterUninstalled", { count: 0 }));

      const reloadedAgain = reloaded.map((target) =>
        target.target_id === "t-2" ? { ...target, repo_id: null } : target,
      );
      await act(async () =>
        root.render(
          createElement(TargetsView, { locale: "en", state: "ok", targets: reloadedAgain, onRetry: () => {} }),
        ),
      );
      const textAgain = container.textContent ?? "";
      expect(textAgain).toContain("acme/api");
      expect(textAgain).toContain("acme/docs");
      expect(textAgain).not.toContain("acme/web");
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

describe("the zero-target empty state (mounted)", () => {
  test("its 添加仓库 action opens the one add dialog the page mounts", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        return wireJson({
          viewer: { login: "mallory", role: "owner" },
          apps: [{ github_app_id: 9401, bot_id: "bot-1", github_name: "Acme Inspector", github_slug: "acme-inspector" }],
          available_apps: [availableCard()],
          shared_bots: [],
        });
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      return wireJson({});
    });
    try {
      expect(view.dialog()).toBeNull();
      const emptyState = view.win.document.querySelector('[data-slot="empty-state-action"]');
      const action = [...(emptyState?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      expect(action).toBeDefined();
      await view.click(action as unknown as DomElement | undefined);
      expect(view.dialog()?.textContent ?? "").toContain(t("en", "targets.addDialog.title"));
      expect(view.win.document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    } finally {
      await view.unmount();
    }
  });
});

describe("the zero-target onboarding card (Task 3)", () => {
  const installUrl = "https://github.com/apps/acme-inspector/installations/new";
  const renderEmpty = (onboarding?: { installHref: string | null; canManage: boolean }): string =>
    withLocation("/dashboard/acme/repos", () =>
      renderToStaticMarkup(
        createElement(TargetsView, {
          locale: "en",
          state: "ok",
          targets: [],
          onRetry: () => {},
          ...(onboarding === undefined ? {} : { onboarding }),
        }),
      ),
    );

  test("renders the 2-step card alongside the fixed row and the existing EmptyState semantics", () => {
    const raw = renderEmpty({ installHref: installUrl, canManage: true });
    const markup = raw.replaceAll("&amp;", "&").replaceAll("&lt;", "<");
    expect(markup).toContain('data-slot="repos-onboarding-card"');
    expect(markup).toContain(`aria-label="${t("en", "targets.emptyOnboarding.stepGroupLabel")}"`);
    expect(markup).toContain(t("en", "targets.emptyOnboarding.stepInstall"));
    expect(markup).toContain(t("en", "targets.emptyOnboarding.stepConfigure"));
    expect(markup).toContain(t("en", "targets.allRepositories"));
    expect(markup).toContain("0 repositories");
    expect(markup).toContain(t("en", "targets.emptyTitle"));
    expect(markup).toContain(t("en", "targets.emptyDescription"));
    const primary = /<a [^>]*data-slot="repos-onboarding-primary"[^>]*>/.exec(markup);
    expect(primary).not.toBeNull();
    expect(primary?.[0]).toContain(`href="${installUrl}"`);
    expect(primary?.[0]).not.toContain("target=");
    expect(markup).toContain('data-slot="repos-onboarding-manage" href="/dashboard/acme/apps"');
    expect(markup).toContain(t("en", "targets.emptyOnboarding.manage"));
    const pill = /<span [^>]*data-slot="repos-onboarding-pill"[^>]*>([\s\S]*?)<\/span>/.exec(markup);
    expect(pill).not.toBeNull();
    expect(pill?.[1]).toBe("< 30s · 1 OAuth");
    expect(pill?.[0]).toContain("ml-auto");
  });

  test("SaaS empty card renders the ZH < 30s · 1 次授权 pill in the stepper; self-hosted renders no pill", () => {
    const zhMarkup = withLocation("/dashboard/acme/repos", () =>
      renderToStaticMarkup(
        createElement(TargetsView, {
          locale: "zh_CN",
          state: "ok",
          targets: [],
          onRetry: () => {},
          deploymentMode: "saas",
          onboarding: { installHref: installUrl, canManage: true },
        }),
      ),
    ).replaceAll("&lt;", "<");
    expect(zhMarkup).toContain('data-slot="repos-onboarding-pill"');
    expect(zhMarkup).toContain("< 30s · 1 次授权");

    for (const locale of ["en", "zh_CN"] as const) {
      const shMarkup = withLocation("/dashboard/acme/repos", () =>
        renderToStaticMarkup(
          createElement(TargetsView, {
            locale,
            state: "ok",
            targets: [],
            onRetry: () => {},
            deploymentMode: "self-hosted",
            onboarding: { installHref: installUrl, canManage: true },
          }),
        ),
      ).replaceAll("&lt;", "<");
      expect(shMarkup).not.toContain('data-slot="repos-onboarding-pill"');
      expect(shMarkup).not.toContain("< 30s");
    }
  });

  test("renders a fallback button instead of an install link when installHref is null", () => {
    const markup = renderEmpty({ installHref: null, canManage: true });
    const primary = /<button [^>]*data-slot="repos-onboarding-primary"[^>]*>/.exec(markup);
    expect(primary).not.toBeNull();
    expect(primary?.[0]).toContain('type="button"');
    expect(markup).not.toContain('data-slot="repos-onboarding-primary" href=');
  });

  test("Member read-only disables the primary CTA and shows a role=note notice", () => {
    const markup = renderEmpty({ installHref: installUrl, canManage: false });
    expect(markup).toContain("disabled");
    expect(markup).not.toContain('data-slot="repos-onboarding-primary" href=');
    expect(markup).toContain('role="note"');
    expect(markup).toContain(t("en", "targets.emptyOnboarding.readOnly"));
  });

  test("direct TargetsView callers with pending+null appGithubId or installed+no onAdd never fall through to installations/new", () => {
    const cases = [
      { installationState: "pending" as const, appGithubId: null },
      { installationState: "installed" as const, appGithubId: 9401 },
    ];
    for (const item of cases) {
      const markup = withLocation("/dashboard/acme/repos", () =>
        renderToStaticMarkup(
          createElement(TargetsView, {
            locale: "en",
            state: "ok",
            targets: [],
            onRetry: () => {},
            onboarding: {
              installHref: installUrl,
              canManage: true,
              installationState: item.installationState,
              appGithubId: item.appGithubId,
              connectAvailable: true,
              connectError: true,
              onConnectExisting: () => {},
            },
          }),
        ),
      );
      expect(markup, item.installationState).not.toContain("installations/new");
      expect(markup, item.installationState).not.toContain('data-slot="repos-onboarding-connect"');
      expect(markup, item.installationState).not.toContain(t("en", "targets.emptyOnboarding.connectFailed"));
      const primary = /<button [^>]*data-slot="repos-onboarding-primary"[^>]*>/.exec(markup);
      expect(primary, item.installationState).not.toBeNull();
    }
  });

  test("empty TargetsPage reads /api/apps once for the slug and renders the same-tab GitHub link", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        return appsWirePayload([availableCard({ slug: "acme-inspector", state: "not_installed" })], {
          bot_id: "bot-1",
          github_app_id: 9401,
          platform_app: {
            id: "bot-1",
            github_app_id: 9401,
            name: "Acme Inspector",
            slug: "acme-inspector",
            installed: false,
          },
        });
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      return wireJson({});
    });
    try {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      const primary = view.win.document.querySelector('[data-slot="repos-onboarding-primary"]');
      expect(primary?.tagName).toBe("A");
      expect(primary?.getAttribute("href")).toBe(installUrl);
      expect(primary?.getAttribute("target")).toBeNull();
      const appsReads = view.sent.filter((wire) => wire.url.endsWith("/api/apps"));
      expect(appsReads).toHaveLength(1);
      expect(appsReads[0]?.method).toBe("GET");
      expect(view.sent.filter((wire) => wire.method !== "GET")).toHaveLength(0);
      const manage = view.win.document.querySelector('[data-slot="repos-onboarding-manage"]');
      expect(manage?.getAttribute("href")).toBe("/dashboard/acme/apps");
    } finally {
      await view.unmount();
    }
  });

  test("fallback primary button navigates in the same tab to /apps via spaClick", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) return appsWirePayload([availableCard()], null);
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      return wireJson({});
    });
    const scope = globalThis as unknown as Record<string, unknown>;
    const prevPopState = Object.getOwnPropertyDescriptor(scope, "PopStateEvent");
    scope.PopStateEvent = (view.win as unknown as Record<string, unknown>).PopStateEvent ?? view.win.Event;
    try {
      const primary = view.win.document.querySelector('[data-slot="repos-onboarding-primary"]');
      expect(primary?.tagName).toBe("BUTTON");
      await view.click(primary as unknown as DomElement | undefined);
      expect(view.win.location.pathname).toBe("/dashboard/acme/apps");
    } finally {
      if (prevPopState === undefined) delete scope.PopStateEvent;
      else Object.defineProperty(scope, "PopStateEvent", prevPopState);
      await view.unmount();
    }
  });

  test("Member empty workspace disables the CTA, shows the note and issues no writes", async () => {
    const memberBoot: SpaBoot = {
      ...BOOT,
      memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }],
    };
    const view = await mountTargets(createElement(TargetsPage, { boot: memberBoot }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        return appsWirePayload([availableCard()], {
          bot_id: "bot-1",
          github_app_id: 9401,
          platform_app: {
            id: "bot-1",
            github_app_id: 9401,
            name: "Acme Inspector",
            slug: "acme-inspector",
            installed: true,
          },
        });
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      return wireJson({});
    });
    try {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      const primary = view.win.document.querySelector('[data-slot="repos-onboarding-primary"]') as unknown as DomElement | null;
      expect(primary?.tagName).toBe("BUTTON");
      expect(primary?.hasAttribute("disabled")).toBe(true);
      expect(view.win.document.querySelector('[data-slot="repos-onboarding-card"] [role="note"]')?.textContent).toBe(
        t("en", "targets.emptyOnboarding.readOnly"),
      );
      expect(view.sent.some((wire) => wire.method !== "GET")).toBe(false);
      const addButtons = [...view.win.document.querySelectorAll("button")].filter(
        (button) => button.textContent === t("en", "targets.add"),
      );
      expect(addButtons).toHaveLength(0);
    } finally {
      await view.unmount();
    }
  });

  test("zh_CN empty workspace renders the Chinese stepper, CTA and secondary entry", async () => {
    const zhBoot: SpaBoot = { ...BOOT, locale: "zh_CN" };
    const view = await mountTargets(createElement(TargetsPage, { boot: zhBoot }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        return appsWirePayload([availableCard({ state: "not_installed" })], {
          bot_id: "bot-1",
          github_app_id: 9401,
          platform_app: {
            id: "bot-1",
            github_app_id: 9401,
            name: "Acme Inspector",
            slug: "acme-inspector",
            installed: false,
          },
        });
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      return wireJson({});
    });
    try {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      const card = view.win.document.querySelector('[data-slot="repos-onboarding-card"]');
      const text = card?.textContent ?? "";
      expect(text).toContain("安装 GitHub App");
      expect(text).toContain("选 Bot 并启用仓库");
      expect(text).toContain("前往 GitHub 安装官方应用");
      expect(text).toContain("前往应用与机器人管理");
    } finally {
      await view.unmount();
    }
  });

  test("a non-empty workspace issues no /api/apps mount read and renders no onboarding card", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) return appsWirePayload();
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [row()] });
      return wireJson({});
    });
    try {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(view.sent.filter((wire) => wire.url.endsWith("/api/apps"))).toHaveLength(0);
      expect(view.win.document.querySelector('[data-slot="repos-onboarding-card"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("SaaS empty workspace keeps primary CTA disabled while /api/apps is pending and switches to same-tab GitHub link once resolved", async () => {
    let resolveApps!: (response: Response) => void;
    const appsPromise = new Promise<Response>((resolve) => {
      resolveApps = resolve;
    });
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) return appsPromise;
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      return wireJson({});
    });
    const scope = globalThis as unknown as Record<string, unknown>;
    const prevPopState = Object.getOwnPropertyDescriptor(scope, "PopStateEvent");
    scope.PopStateEvent = (view.win as unknown as Record<string, unknown>).PopStateEvent ?? view.win.Event;
    try {
      const pendingPrimary = view.win.document.querySelector(
        '[data-slot="repos-onboarding-primary"]',
      ) as HTMLButtonElement | null;
      expect(pendingPrimary?.tagName).toBe("BUTTON");
      expect(pendingPrimary?.disabled).toBe(true);
      expect(pendingPrimary?.getAttribute("aria-busy")).toBe("true");
      await view.click(pendingPrimary as unknown as DomElement | undefined);
      expect(view.win.location.pathname).toBe("/dashboard/acme/repos");
      const manage = view.win.document.querySelector('[data-slot="repos-onboarding-manage"]');
      expect(manage?.getAttribute("href")).toBe("/dashboard/acme/apps");

      resolveApps(
        appsWirePayload([availableCard({ id: "plat-1", name: "Wood's Inspector", slug: "wood-s-inspector", is_platform: true, owned: false, state: "not_installed" })], {
          bot_id: "plat-1",
          github_app_id: 9401,
          platform_app: {
            id: "plat-1",
            github_app_id: 9401,
            name: "Wood's Inspector",
            slug: "wood-s-inspector",
            installed: false,
          },
        }),
      );
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});

      const resolvedPrimary = view.win.document.querySelector('[data-slot="repos-onboarding-primary"]');
      expect(resolvedPrimary?.tagName).toBe("A");
      expect(resolvedPrimary?.getAttribute("href")).toBe(
        "https://github.com/apps/wood-s-inspector/installations/new",
      );
      expect(resolvedPrimary?.getAttribute("target")).toBeNull();
    } finally {
      if (prevPopState === undefined) delete scope.PopStateEvent;
      else Object.defineProperty(scope, "PopStateEvent", prevPopState);
      await view.unmount();
    }
  });

  test("SaaS empty workspace falls back to enabled /apps button when platform_app or slug is null or /api/apps fails", async () => {
    const cases: Array<{ label: string; respond: () => Response }> = [
      {
        label: "platform_app null",
        respond: () =>
          appsWirePayload([availableCard()], {
            bot_id: "bot-1",
            github_app_id: 9401,
            platform_app: null,
          }),
      },
      {
        label: "slug null",
        respond: () =>
          appsWirePayload([availableCard({ slug: null, state: "not_installed" })], {
            bot_id: "bot-1",
            github_app_id: 9401,
            platform_app: {
              id: "bot-1",
              github_app_id: 9401,
              name: "Acme Inspector",
              slug: null,
              installed: false,
            },
          }),
      },
      {
        label: "http 503",
        respond: () => new Response("unavailable", { status: 503 }),
      },
    ];
    for (const item of cases) {
      const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
        if (wire.url.endsWith("/api/apps")) return item.respond();
        if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
        return wireJson({});
      });
      const scope = globalThis as unknown as Record<string, unknown>;
      const prevPopState = Object.getOwnPropertyDescriptor(scope, "PopStateEvent");
      scope.PopStateEvent = (view.win as unknown as Record<string, unknown>).PopStateEvent ?? view.win.Event;
      try {
        for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
        const primary = view.win.document.querySelector(
          '[data-slot="repos-onboarding-primary"]',
        ) as HTMLButtonElement | null;
        expect(primary?.tagName, item.label).toBe("BUTTON");
        expect(primary?.disabled, item.label).toBe(false);
        expect(primary?.getAttribute("aria-busy"), item.label).toBeNull();
        await view.click(primary as unknown as DomElement | undefined);
        expect(view.win.location.pathname, item.label).toBe("/dashboard/acme/apps");
      } finally {
        if (prevPopState === undefined) delete scope.PopStateEvent;
        else Object.defineProperty(scope, "PopStateEvent", prevPopState);
        await view.unmount();
      }
    }
  });

  test("TargetsView installLoading renders a disabled busy button without fallback navigation", () => {
    const markup = withLocation("/dashboard/acme/repos", () =>
      renderToStaticMarkup(
        createElement(TargetsView, {
          locale: "en",
          state: "ok",
          targets: [],
          onRetry: () => {},
          onboarding: { installHref: null, installLoading: true, canManage: true },
        }),
      ),
    );
    const primary = /<button [^>]*data-slot="repos-onboarding-primary"[^>]*>/.exec(markup);
    expect(primary).not.toBeNull();
    expect(primary?.[0]).toContain('disabled=""');
    expect(primary?.[0]).toContain('aria-busy="true"');
    expect(markup).not.toContain('data-slot="repos-onboarding-primary" href=');
  });

  test("switching empty workspaces mid-flight fetches the new workspace and unlocks its CTA with its own slug", async () => {
    const makeBoot = (ref: string): SpaBoot => ({
      locale: "en",
      login: "mallory",
      name: null,
      workspaceRef: ref,
      memberships: [
        { id: "ws-a", slug: "ws-a", name: "WS A", role: "owner", plan: "Free", planId: "free" },
        { id: "ws-b", slug: "ws-b", name: "WS B", role: "owner", plan: "Free", planId: "free" },
      ],
    });
    const appsBody = (slug: string, id: string, appId: number) =>
      appsWirePayload(
        [
          availableCard({
            id,
            github_app_id: appId,
            name: slug,
            slug,
            is_platform: true,
            owned: false,
            state: "not_installed",
          }),
        ],
        {
          bot_id: id,
          github_app_id: appId,
          platform_app: {
            id,
            github_app_id: appId,
            name: slug,
            slug,
            installed: false,
          },
        },
      );

    for (const order of ["A-then-B", "B-then-A"] as const) {
      let resolveA!: (response: Response) => void;
      let resolveB!: (response: Response) => void;
      const pendingA = new Promise<Response>((resolve) => {
        resolveA = resolve;
      });
      const pendingB = new Promise<Response>((resolve) => {
        resolveB = resolve;
      });
      const view = await mountTargets(
        createElement(TargetsPage, { boot: makeBoot("ws-a") }),
        (wire) => {
          if (wire.url.endsWith("/dashboard/ws-a/api/apps")) return pendingA;
          if (wire.url.endsWith("/dashboard/ws-b/api/apps")) return pendingB;
          if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
          return wireJson({});
        },
        "http://localhost/dashboard/ws-a/repos",
      );
      try {
        // Workspace A is empty and its /api/apps read is still pending.
        const pendingPrimaryA = view.win.document.querySelector(
          '[data-slot="repos-onboarding-primary"]',
        ) as HTMLButtonElement | null;
        expect(pendingPrimaryA?.tagName, order).toBe("BUTTON");
        expect(pendingPrimaryA?.disabled, order).toBe(true);
        expect(pendingPrimaryA?.getAttribute("aria-busy"), order).toBe("true");
        expect(view.sent.filter((w) => w.url.endsWith("/dashboard/ws-a/api/apps")), order).toHaveLength(1);

        // Switch to empty workspace B while A's /api/apps is still in flight.
        view.win.history.pushState(null, "", "/dashboard/ws-b/repos");
        await view.rerender(createElement(TargetsPage, { boot: makeBoot("ws-b") }));
        for (let flush = 0; flush < 6; flush += 1) await act(async () => {});

        expect(view.sent.filter((w) => w.url.endsWith("/dashboard/ws-b/api/apps")), order).toHaveLength(1);
        const pendingPrimaryB = view.win.document.querySelector(
          '[data-slot="repos-onboarding-primary"]',
        ) as HTMLButtonElement | null;
        expect(pendingPrimaryB?.tagName, order).toBe("BUTTON");
        expect(pendingPrimaryB?.disabled, order).toBe(true);
        expect(pendingPrimaryB?.getAttribute("aria-busy"), order).toBe("true");

        if (order === "A-then-B") {
          resolveA(appsBody("slug-a", "plat-a", 9401));
          for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
          // Stale A must be ignored: B's CTA stays busy and never shows slug-a.
          const stillPendingB = view.win.document.querySelector(
            '[data-slot="repos-onboarding-primary"]',
          ) as HTMLButtonElement | null;
          expect(stillPendingB?.tagName, order).toBe("BUTTON");
          expect(stillPendingB?.disabled, order).toBe(true);
          expect(stillPendingB?.getAttribute("href"), order).toBeNull();

          resolveB(appsBody("slug-b", "plat-b", 9402));
          for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
        } else {
          resolveB(appsBody("slug-b", "plat-b", 9402));
          for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
          const unlockedEarly = view.win.document.querySelector('[data-slot="repos-onboarding-primary"]');
          expect(unlockedEarly?.tagName, order).toBe("A");
          expect(unlockedEarly?.getAttribute("href"), order).toBe(
            "https://github.com/apps/slug-b/installations/new",
          );

          resolveA(appsBody("slug-a", "plat-a", 9401));
          for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
        }

        const resolvedPrimaryB = view.win.document.querySelector('[data-slot="repos-onboarding-primary"]');
        expect(resolvedPrimaryB?.tagName, order).toBe("A");
        expect(resolvedPrimaryB?.getAttribute("href"), order).toBe(
          "https://github.com/apps/slug-b/installations/new",
        );
        expect(resolvedPrimaryB?.getAttribute("target"), order).toBeNull();
      } finally {
        await view.unmount();
      }
    }
  });

  test("parseRepositoryApps round-trips default_app.platform_app.slug from GET /api/apps payload", () => {
    const parsed = parseRepositoryApps({
      viewer: { login: "alice", role: "owner" },
      apps: [],
      default_app: {
        bot_id: "plat-1",
        github_app_id: 9401,
        official_workspace: false,
        platform_app: {
          id: "plat-1",
          github_app_id: 9401,
          name: "Wood's Inspector",
          slug: "wood-s-inspector",
          installed: false,
        },
      },
      available_apps: [
        {
          id: "plat-1",
          github_app_id: 9401,
          name: "Wood's Inspector",
          slug: "wood-s-inspector",
          avatar_url: null,
          description: null,
          owner_workspace_name: null,
          owned: false,
          is_platform: true,
          installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 },
        },
      ],
      shared_bots: [],
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.defaultApp?.platform_app?.slug).toBe("wood-s-inspector");
    expect(parsed?.apps).toHaveLength(1);
  });

  test("self-hosted TargetsPage renders the own-GitHub-App card with same-tab /apps CTA in EN and ZH", async () => {
    for (const [locale, expected] of [
      [
        "en",
        {
          title: "Connect your own GitHub App to start reviewing",
          description:
            "Self-hosted mode uses only your own GitHub App and your own Bot API Key, with zero billing or shared-quota dependencies.",
          primary: "Configure own GitHub App",
        },
      ],
      [
        "zh_CN",
        {
          title: "连接自有 GitHub App 开始审查",
          description: "自托管模式下仅使用您自己的 GitHub App 与自有 Bot API Key，无任何商业计费或共享配额依赖。",
          primary: "配置自有 GitHub App",
        },
      ],
    ] as const) {
      const boot: SpaBoot = { ...BOOT, deploymentMode: "self-hosted", locale };
      const view = await mountTargets(createElement(TargetsPage, { boot }), (wire) => {
        if (wire.url.endsWith("/api/apps")) {
          return appsWirePayload([availableCard({ slug: "acme-inspector" })], {
            bot_id: "bot-1",
            github_app_id: 9401,
            platform_app: {
              id: "bot-1",
              github_app_id: 9401,
              name: "Acme Inspector",
              slug: "acme-inspector",
              installed: false,
            },
          });
        }
        if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
        return wireJson({});
      });
      try {
        for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
        const card = view.win.document.querySelector('[data-slot="repos-onboarding-card"]');
        const text = card?.textContent ?? "";
        expect(text).toContain(expected.title);
        expect(text).toContain(expected.description);
        expect(text).not.toContain("< 30s");
        expect(card?.querySelector('[data-slot="repos-onboarding-pill"]')).toBeNull();
        expect(text).not.toContain(t(locale, "targets.emptyOnboarding.title"));
        expect(text).not.toContain(t(locale, "targets.emptyOnboarding.primary"));
        expect(text).not.toContain("Credits");
        const primary = card?.querySelector('[data-slot="repos-onboarding-primary"]') as HTMLAnchorElement | null;
        expect(primary?.tagName).toBe("A");
        expect(primary?.textContent).toBe(expected.primary);
        expect(primary?.getAttribute("href")).toBe("/dashboard/acme/apps");
        expect(primary?.getAttribute("target")).toBeNull();
        expect(view.sent.every((wire) => wire.method === "GET" && !wire.url.includes("/api/billing"))).toBe(true);
      } finally {
        await view.unmount();
      }
    }
  });

  test("self-hosted primary CTA link navigates in the same tab to /apps via spaClick", async () => {
    const boot: SpaBoot = { ...BOOT, deploymentMode: "self-hosted" };
    const view = await mountTargets(createElement(TargetsPage, { boot }), (wire) => {
      if (wire.url.endsWith("/api/apps")) return appsWirePayload([availableCard()], null);
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      return wireJson({});
    });
    const scope = globalThis as unknown as Record<string, unknown>;
    const prevPopState = Object.getOwnPropertyDescriptor(scope, "PopStateEvent");
    scope.PopStateEvent = (view.win as unknown as Record<string, unknown>).PopStateEvent ?? view.win.Event;
    try {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      const primary = view.win.document.querySelector('[data-slot="repos-onboarding-primary"]');
      expect(primary?.tagName).toBe("A");
      expect(primary?.getAttribute("href")).toBe("/dashboard/acme/apps");
      await view.click(primary as unknown as DomElement | undefined);
      expect(view.win.location.pathname).toBe("/dashboard/acme/apps");
    } finally {
      if (prevPopState === undefined) delete scope.PopStateEvent;
      else Object.defineProperty(scope, "PopStateEvent", prevPopState);
      await view.unmount();
    }
  });

  test("self-hosted TargetsPage member gets the disabled self-hosted CTA with note and no link", async () => {
    const memberBoot: SpaBoot = {
      ...BOOT,
      deploymentMode: "self-hosted",
      memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }],
    };
    const view = await mountTargets(createElement(TargetsPage, { boot: memberBoot }), (wire) => {
      if (wire.url.endsWith("/api/apps")) return appsWirePayload([], null);
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      return wireJson({});
    });
    try {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      const card = view.win.document.querySelector('[data-slot="repos-onboarding-card"]');
      const primary = card?.querySelector('[data-slot="repos-onboarding-primary"]') as HTMLButtonElement | null;
      expect(primary?.tagName).toBe("BUTTON");
      expect(primary?.disabled).toBe(true);
      expect(primary?.textContent).toBe(t("en", "targets.emptyOnboarding.selfHostedPrimary"));
      expect(card?.querySelector('a[data-slot="repos-onboarding-primary"]')).toBeNull();
      expect(card?.querySelector('[role="note"]')?.textContent).toBe(t("en", "targets.emptyOnboarding.readOnly"));
    } finally {
      await view.unmount();
    }
  });

  test("parseRepositoryApps validates optional connect_available and fails closed on malformed values", () => {
    const payload = (connectAvailable?: unknown) => ({
      viewer: { login: "alice", role: "owner" },
      apps: [],
      default_app: null,
      available_apps: [
        {
          id: "plat-1",
          github_app_id: 9401,
          name: "Acme Inspector",
          slug: "acme-inspector",
          avatar_url: null,
          description: null,
          owner_workspace_name: null,
          owned: false,
          is_platform: true,
          ...(connectAvailable === undefined ? {} : { connect_available: connectAvailable }),
          installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 },
        },
      ],
      shared_bots: [],
    });
    expect(parseRepositoryApps(payload())?.apps[0]?.connect_available).toBeUndefined();
    expect(parseRepositoryApps(payload(true))?.apps[0]?.connect_available).toBe(true);
    expect(parseRepositoryApps(payload(false))?.apps[0]?.connect_available).toBe(false);
    for (const bad of ["true", 1, null, {}]) {
      expect(parseRepositoryApps(payload(bad))).toBeNull();
    }
  });

  test("not_installed with connect_available renders Install and Connect CTAs, POSTs connect-installations, and navigates same-tab", async () => {
    const navigated: string[] = [];
    const origAssign = targetsNavigation.assign;
    targetsNavigation.assign = (href: string) => {
      navigated.push(href);
    };
    const oauthUrl = "https://github.com/login/oauth/authorize?client_id=abc&state=xyz";
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        return appsWirePayload(
          [
            availableCard({
              id: "plat-1",
              github_app_id: 9401,
              slug: "acme-inspector",
              is_platform: true,
              owned: false,
              state: "not_installed",
              connect_available: true,
            }),
          ],
          {
            bot_id: "plat-1",
            github_app_id: 9401,
            platform_app: {
              id: "plat-1",
              github_app_id: 9401,
              name: "Acme Inspector",
              slug: "acme-inspector",
              installed: false,
            },
          },
        );
      }
      if (wire.url.endsWith("/api/apps/9401/connect-installations") && wire.method === "POST") {
        return wireJson({ authorize_url: oauthUrl });
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      return wireJson({});
    });
    try {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      const primary = view.win.document.querySelector('[data-slot="repos-onboarding-primary"]');
      expect(primary?.tagName).toBe("A");
      expect(primary?.getAttribute("href")).toBe(installUrl);
      expect(primary?.getAttribute("target")).toBeNull();

      const connectBtn = view.win.document.querySelector(
        '[data-slot="repos-onboarding-connect"]',
      ) as HTMLButtonElement | null;
      expect(connectBtn).not.toBeNull();
      expect(connectBtn?.textContent).toBe(t("en", "targets.emptyOnboarding.connectExisting"));
      await view.click(connectBtn as unknown as DomElement);
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});

      const posts = view.sent.filter(
        (wire) => wire.method === "POST" && wire.url.endsWith("/api/apps/9401/connect-installations"),
      );
      expect(posts).toHaveLength(1);
      expect(navigated).toEqual([oauthUrl]);
      expect(connectBtn?.disabled).toBe(true);
      await view.click(connectBtn as unknown as DomElement);
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(
        view.sent.filter(
          (wire) => wire.method === "POST" && wire.url.endsWith("/api/apps/9401/connect-installations"),
        ),
      ).toHaveLength(1);

      const pageShow = new view.win.Event("pageshow");
      Object.defineProperty(pageShow, "persisted", { value: true });
      await act(async () => {
        view.win.dispatchEvent(pageShow);
      });
      expect(connectBtn?.disabled).toBe(false);
    } finally {
      targetsNavigation.assign = origAssign;
      await view.unmount();
    }
  });

  test("connect existing shows inline error notice on invalid authorize_url or HTTP 500 and keeps page interactive", async () => {
    const navigated: string[] = [];
    const origAssign = targetsNavigation.assign;
    targetsNavigation.assign = (href: string) => {
      navigated.push(href);
    };
    const cases: Array<{ label: string; respond: () => Response }> = [
      { label: "foreign url", respond: () => wireJson({ authorize_url: "https://evil.example/oauth" }) },
      { label: "http 500", respond: () => wireJson({ error: "boom" }, 500) },
    ];
    try {
      for (const item of cases) {
        const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
          if (wire.url.endsWith("/api/apps")) {
            return appsWirePayload(
              [
                availableCard({
                  id: "plat-1",
                  github_app_id: 9401,
                  slug: "acme-inspector",
                  is_platform: true,
                  owned: false,
                  state: "not_installed",
                  connect_available: true,
                }),
              ],
              {
                bot_id: "plat-1",
                github_app_id: 9401,
                platform_app: {
                  id: "plat-1",
                  github_app_id: 9401,
                  name: "Acme Inspector",
                  slug: "acme-inspector",
                  installed: false,
                },
              },
            );
          }
          if (wire.url.endsWith("/api/apps/9401/connect-installations") && wire.method === "POST") {
            return item.respond();
          }
          if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
          return wireJson({});
        });
        try {
          for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
          const connectBtn = view.win.document.querySelector(
            '[data-slot="repos-onboarding-connect"]',
          ) as HTMLButtonElement | null;
          await view.click(connectBtn as unknown as DomElement);
          for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
          expect(navigated, item.label).toEqual([]);
          const cardText = view.win.document.querySelector('[data-slot="repos-onboarding-card"]')?.textContent ?? "";
          expect(cardText, item.label).toContain(t("en", "targets.emptyOnboarding.connectFailed"));
          expect(connectBtn?.disabled, item.label).toBe(false);
        } finally {
          await view.unmount();
        }
      }
    } finally {
      targetsNavigation.assign = origAssign;
    }
  });

  test("not_installed without connect_available hides the connect button", async () => {
    for (const connectAvailable of [false, undefined] as const) {
      const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
        if (wire.url.endsWith("/api/apps")) {
          return appsWirePayload(
            [
              availableCard({
                id: "plat-1",
                github_app_id: 9401,
                slug: "acme-inspector",
                is_platform: true,
                owned: false,
                state: "not_installed",
                ...(connectAvailable === undefined ? {} : { connect_available: connectAvailable }),
              }),
            ],
            {
              bot_id: "plat-1",
              github_app_id: 9401,
              platform_app: {
                id: "plat-1",
                github_app_id: 9401,
                name: "Acme Inspector",
                slug: "acme-inspector",
                installed: false,
              },
            },
          );
        }
        if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
        return wireJson({});
      });
      try {
        for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
        expect(view.win.document.querySelector('[data-slot="repos-onboarding-connect"]')).toBeNull();
        expect(view.win.document.querySelector('[data-slot="repos-onboarding-primary"]')?.getAttribute("href")).toBe(
          installUrl,
        );
      } finally {
        await view.unmount();
      }
    }
  });

  test("pending platform app links to /apps?install=<githubAppId>, never installations/new, and hides connect button", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        return appsWirePayload(
          [
            availableCard({
              id: "plat-1",
              github_app_id: 9401,
              slug: "acme-inspector",
              is_platform: true,
              owned: false,
              state: "pending",
              connect_available: true,
            }),
          ],
          {
            bot_id: "plat-1",
            github_app_id: 9401,
            platform_app: {
              id: "plat-1",
              github_app_id: 9401,
              name: "Acme Inspector",
              slug: "acme-inspector",
              installed: false,
            },
          },
        );
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      return wireJson({});
    });
    try {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      const primary = view.win.document.querySelector('[data-slot="repos-onboarding-primary"]');
      expect(primary?.tagName).toBe("A");
      expect(primary?.getAttribute("href")).toBe("/dashboard/acme/apps?install=9401");
      expect(primary?.textContent).toBe(t("en", "targets.emptyOnboarding.continueSetup"));
      expect(view.win.document.querySelector('[data-slot="repos-onboarding-connect"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("installed platform app triggers Add repository instead of installations/new and hides connect button", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        return appsWirePayload(
          [
            availableCard({
              id: "plat-1",
              github_app_id: 9401,
              slug: "acme-inspector",
              is_platform: true,
              owned: false,
              state: "installed",
              connect_available: true,
            }),
          ],
          {
            bot_id: "plat-1",
            github_app_id: 9401,
            platform_app: {
              id: "plat-1",
              github_app_id: 9401,
              name: "Acme Inspector",
              slug: "acme-inspector",
              installed: true,
            },
          },
        );
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.includes("/installation-repositories")) {
        return wireJson({ repositories: [], degraded: false });
      }
      return wireJson({});
    });
    try {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      const primary = view.win.document.querySelector(
        '[data-slot="repos-onboarding-primary"]',
      ) as HTMLButtonElement | null;
      expect(primary?.tagName).toBe("BUTTON");
      expect(primary?.textContent).toBe(t("en", "targets.add"));
      expect(view.win.document.querySelector('a[href*="installations/new"]')).toBeNull();
      expect(view.win.document.querySelector('[data-slot="repos-onboarding-connect"]')).toBeNull();
      await view.click(primary as unknown as DomElement);
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(view.win.document.querySelector('[data-slot="add-repository-body"]')).not.toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("member read-only and self-hosted hide connect button even when connect_available is true", async () => {
    const memberBoot: SpaBoot = {
      ...BOOT,
      memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }],
    };
    const memberView = await mountTargets(createElement(TargetsPage, { boot: memberBoot }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        return appsWirePayload(
          [
            availableCard({
              id: "plat-1",
              github_app_id: 9401,
              slug: "acme-inspector",
              is_platform: true,
              owned: false,
              state: "not_installed",
              connect_available: true,
            }),
          ],
          {
            bot_id: "plat-1",
            github_app_id: 9401,
            platform_app: {
              id: "plat-1",
              github_app_id: 9401,
              name: "Acme Inspector",
              slug: "acme-inspector",
              installed: false,
            },
          },
        );
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      return wireJson({});
    });
    try {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(memberView.win.document.querySelector('[data-slot="repos-onboarding-connect"]')).toBeNull();
      expect(
        memberView.win.document.querySelector('[data-slot="repos-onboarding-card"] [role="note"]')?.textContent,
      ).toBe(t("en", "targets.emptyOnboarding.readOnly"));
    } finally {
      await memberView.unmount();
    }

    const shBoot: SpaBoot = { ...BOOT, deploymentMode: "self-hosted" };
    const shView = await mountTargets(createElement(TargetsPage, { boot: shBoot }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        return appsWirePayload(
          [
            availableCard({
              id: "plat-1",
              github_app_id: 9401,
              slug: "acme-inspector",
              is_platform: true,
              owned: false,
              state: "not_installed",
              connect_available: true,
            }),
          ],
          null,
        );
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      return wireJson({});
    });
    try {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(shView.win.document.querySelector('[data-slot="repos-onboarding-connect"]')).toBeNull();
      expect(shView.win.document.querySelector('[data-slot="repos-onboarding-primary"]')?.getAttribute("href")).toBe(
        "/dashboard/acme/apps",
      );
      expect(shView.sent.every((wire) => !wire.url.includes("/api/billing"))).toBe(true);
    } finally {
      await shView.unmount();
    }
  });
});

describe("list helpers", () => {
  test("the count pill pluralizes on the live target count", () => {
    expect(repositoryCountLabel("en", 0)).toBe("0 repositories");
    expect(repositoryCountLabel("en", 1)).toBe("1 repository");
    expect(repositoryCountLabel("en", 3)).toBe("3 repositories");
    expect(repositoryCountLabel("zh_CN", 2)).toContain("2");
  });

  test("a paused target outranks its missing repository identity only after it", () => {
    expect(targetStatusPill("en", row({ repo_id: null })).label).toBe(t("en", "targets.status.uninstalled"));
    expect(targetStatusPill("en", row({ review_enabled: 0 })).label).toBe(t("en", "targets.status.paused"));
    expect(targetStatusPill("en", row()).label).toBe(t("en", "targets.status.reviewable"));
  });

  test("a blocked target renders the blocked danger pill instead of Reviewable", () => {
    const blocked = row({ blocked: true, blocked_reason: "bot_not_shared" });
    expect(targetStatusPill("en", blocked)).toEqual({
      tone: "danger",
      label: t("en", "targets.status.blocked"),
    });
    expect(targetStatusPill("zh_CN", blocked).label).toBe(t("zh_CN", "targets.status.blocked"));
    expect(targetStatusPill("en", { ...blocked, review_enabled: 0 }).label).toBe(t("en", "targets.status.paused"));
    expect(targetStatusPill("en", { ...blocked, repo_id: null }).label).toBe(t("en", "targets.status.uninstalled"));
  });

  test("the targets parser requires the blocked discriminator and rejects drifted states", () => {
    const base = row();
    const blocked = row({ blocked: true, blocked_reason: "bot_not_shared" });
    expect(parseTargets({ targets: [base] })).toEqual([base]);
    expect(parseTargets({ targets: [blocked] })).toEqual([blocked]);
    for (const patch of [
      { blocked: "true" },
      { blocked: undefined },
      { blocked_reason: "other" },
      { blocked: true, blocked_reason: null },
      { blocked: false, blocked_reason: "bot_not_shared" },
    ]) {
      expect(parseTargets({ targets: [{ ...base, ...patch }] }), JSON.stringify(patch)).toBeNull();
    }
  });
});

describe("add-repository dialog (static SSR)", () => {
  test("zero Apps: Step 1 renders inline empty card with jump link, Step 2 and confirm disabled", () => {
    const markup = renderBody({ apps: [] });
    expect(markup).toContain('data-slot="add-step-app"');
    expect(markup).toContain('data-slot="add-step-repositories"');
    expect(markup).not.toContain('data-slot="add-step-installations"');
    expect(markup).toContain(t("en", "targets.addDialog.noApps"));
    expect(markup).toContain(t("en", "targets.addDialog.goToApps"));
    expect(markup).toContain('href="/dashboard/acme/apps"');
    expect(markup).toContain('data-disabled="true"');
    expect(confirmDisabled(markup)).toBe(true);
  });

  test("renders exactly 2 steps (App cards -> Repositories) with zero installation step", () => {
    const single = renderBody({
      apps: [app()],
      repos: repositories(offered({ repo_id: 501, owner: "acme", name: "api" })),
    });
    const text = stripTags(single);
    expect(text).toContain(t("en", "targets.addDialog.stepApp"));
    expect(text).toContain(t("en", "targets.addDialog.stepRepos"));
    expect(single).toContain('data-slot="add-step-app"');
    expect(single).toContain('data-slot="add-step-repositories"');
    expect(single).not.toContain('data-slot="add-step-installations"');
    expect(single).toContain('data-slot="add-app-card"');
    expect(single).toContain('data-slot="add-manage-apps"');
    expect(single.indexOf('data-slot="add-step-app"')).toBeLessThan(
      single.indexOf('data-slot="add-step-repositories"'),
    );
  });

  test("several Apps render compact cards with installed sorted before uninstalled/pending", () => {
    const markup = renderBody({
      apps: [
        app({
          app_id: 9403,
          bot_id: "bot-3",
          name: "Pending App",
          installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
        }),
        app({ app_id: 9401, bot_id: "bot-1", name: "Acme Inspector" }),
        app({ app_id: 9402, bot_id: "bot-2", name: "Second App" }),
      ],
      appId: "9401",
    });
    expect(markup.indexOf("Acme Inspector")).toBeLessThan(markup.indexOf("Second App"));
    expect(markup.indexOf("Second App")).toBeLessThan(markup.indexOf("Pending App"));
    expect(markup).toContain('href="/dashboard/acme/apps?install=9403"');
  });

  test("floating combobox stays closed until focused or typed into", () => {
    const markup = renderBody({
      apps: [app()],
      repos: repositories(
        offered({ repo_id: 501, owner: "acme", name: "api" }),
        offered({ repo_id: 502, owner: "acme", name: "web" }),
      ),
    });
    expect(markup).toContain('id="add-repository-search"');
    expect(markup).toContain('data-slot="repo-combobox"');
    expect(markup).toContain('data-slot="repo-selected-tray"');
    expect(markup).not.toContain('data-slot="repo-combobox-popover"');
    expect(markup).not.toContain("acme/api");
    expect(markup).not.toContain("acme/web");
  });

  test("an App that grants no repository explains the dead end and disables confirm", () => {
    const markup = renderBody({ apps: [app()], repos: repositories() });
    expect(markup).toContain(t("en", "targets.addDialog.noInstallationRepos"));
    expect(markup).toContain('href="/dashboard/acme/apps/9401?tab=installations"');
    expect(confirmDisabled(markup)).toBe(true);
  });

  test("a repository fetch failure offers a retry and disables confirm", () => {
    const markup = renderBody({ apps: [app()], repos: { state: "error" } });
    expect(markup).toContain("Could not load this App");
    expect(markup).toContain(t("en", "common.retry"));
    expect(confirmDisabled(markup)).toBe(true);
  });

  test("a duplicate refusal reports what existed and keeps confirm usable for the rest", () => {
    const markup = renderBody({
      apps: [app()],
      selected: [502],
      notice: {
        kind: "warn",
        message: t("en", "targets.addDialog.duplicates", { names: "acme/api" }),
      },
    });
    expect(markup).toContain(t("en", "targets.addDialog.duplicates").replace("{names}", "acme/api"));
    expect(confirmDisabled(markup)).toBe(false);
  });

  test("the not-yet-added refusal parses the 404 shape and names the repositories", () => {
    expect(
      parseTargetCreate(JSON.stringify({ error: "target_repo_unclaimed", repo_ids: [802] })),
    ).toEqual({
      created: [],
      duplicates: [],
      refused: [],
      unclaimedRepoIds: [802],
      authorization: null,
      error: "target_repo_unclaimed",
      refusal: true,
    });
    expect(
      parseTargetCreate(
        JSON.stringify({
          error: "target_repo_unclaimed",
          created: [{ target_id: "t-9", repo_id: 801, repo_owner: "acme", repo_name: "api" }],
          duplicates: [],
          refused: [{ repo_id: 802, owner: "acme", name: "web" }],
        }),
      ),
    ).toMatchObject({ created: [{ repo_id: 801 }], refused: [{ repo_id: 802 }], unclaimedRepoIds: [] });

    const names = "acme/web";
    const markup = renderBody({
      apps: [app()],
      selected: [502],
      notice: {
        kind: "error",
        message: t("en", "targets.addDialog.unclaimed", { names }),
      },
    });
    expect(markup).toContain(
      t("en", "targets.addDialog.unclaimed").replace("{names}", names),
    );
    expect(markup).toContain(names);
    expect(confirmDisabled(markup)).toBe(false);
  });

  test("the refusal copy distinguishes not-yet-added from not-installed", () => {
    const names = "acme/web";
    const nameOf = (repoId: number): string | null => (repoId === 802 ? names : null);
    expect(
      targetCreateRefusal(
        { error: "target_repo_unclaimed", refused: [], unclaimedRepoIds: [802] },
        nameOf,
      ),
    ).toEqual({ key: "unclaimed", names: "acme/web" });
    expect(
      targetCreateRefusal(
        {
          error: "target_repo_unclaimed",
          refused: [
            { repo_id: 802, owner: "acme", name: "web" },
            { repo_id: 803, owner: "acme", name: "docs" },
            { repo_id: 804, owner: "acme", name: "site" },
          ],
          unclaimedRepoIds: [],
        },
        nameOf,
      ),
    ).toEqual({ key: "unclaimed", names: "acme/web" });
    expect(
      targetCreateRefusal(
        { error: "repository_not_installed", refused: [], unclaimedRepoIds: [802] },
        nameOf,
      ),
    ).toEqual({ key: "notInstalled", names: "acme/web" });
    expect(
      targetCreateRefusal({ error: "platform_app_required", refused: [], unclaimedRepoIds: [] }, nameOf),
    ).toBeNull();

    const markup = renderBody({
      apps: [app()],
      selected: [502],
      notice: {
        kind: "error",
        message: t("en", "targets.addDialog.notInstalled", { names }),
      },
    });
    expect(markup).toContain(
      t("en", "targets.addDialog.notInstalled").replace("{names}", names),
    );
    expect(markup).not.toContain(t("en", "targets.addDialog.unclaimed").replace("{names}", names));
  });

  test("a degraded answer says the list may be incomplete", () => {
    const markup = renderBody({
      apps: [app()],
      repos: {
        state: "ok",
        repositories: [offered({ repo_id: 501, owner: "acme", name: "api" })],
        degraded: true,
      },
    });
    expect(markup).toContain(t("en", "targets.addDialog.degraded"));
  });

  test("Free with the platform App installed: pins to the platform App card only", () => {
    const markup = renderBody({
      apps: [
        app({ is_platform: true }),
        app({ app_id: 9402, bot_id: "bot-2", name: "Second App" }),
      ],
      locked: true,
      defaultAppId: 9401,
      platformApp: { id: "bot-1", github_app_id: 9401, name: "Acme Inspector", slug: "acme-inspector", installed: true },
      repos: repositories(offered({ repo_id: 501, owner: "acme", name: "api" })),
    });
    expect(markup).toContain(t("en", "targets.addDialog.platformFixed"));
    expect(markup).toContain("Acme Inspector");
    expect(markup).not.toContain("Second App");
    expect(markup).toContain('data-slot="add-step-repositories" data-disabled="false"');
  });

  test("Free without the platform App: shows platformInstallRequired banner and dashed Apps install card", () => {
    const markup = renderBody({
      apps: [
        app({
          is_platform: true,
          installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 },
        }),
      ],
      locked: true,
      defaultAppId: 9401,
      platformApp: { id: "bot-1", github_app_id: 9401, name: "Acme Inspector", slug: "acme-inspector", installed: false },
    });
    expect(markup).toContain(t("en", "targets.addDialog.platformInstallRequired"));
    expect(markup).not.toContain(t("en", "targets.addDialog.platformUnavailable"));
    expect(markup).toContain('href="/dashboard/acme/apps?install=9401"');
    expect(markup).toContain('data-slot="add-step-repositories" data-disabled="true"');
    expect(confirmDisabled(markup)).toBe(true);
  });

  test("Free with a setup-incomplete (pending) platform App: shows platformInstallRequired and dashed continue card", () => {
    const markup = renderBody({
      apps: [
        app({
          is_platform: true,
          installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
        }),
      ],
      locked: true,
      defaultAppId: 9401,
      platformApp: { id: "bot-1", github_app_id: 9401, name: "Acme Inspector", slug: "acme-inspector", installed: true },
    });
    expect(markup).toContain(t("en", "targets.addDialog.platformInstallRequired"));
    expect(markup).not.toContain(t("en", "targets.addDialog.platformUnavailable"));
    expect(markup).not.toContain(t("en", "targets.addDialog.noApps"));
    expect(markup).toContain('data-state="pending"');
    expect(markup).toContain('data-installable="true"');
    expect(markup).toContain('href="/dashboard/acme/apps?install=9401"');
    expect(markup).toContain(t("en", "targets.addDialog.cardContinue"));
    expect(markup).toContain('data-slot="add-step-repositories" data-disabled="true"');
    expect(confirmDisabled(markup)).toBe(true);
  });

  test("Free with a pending platform App that has no install destination (slug === null) fails closed as platformUnavailable", () => {
    const markup = renderBody({
      apps: [
        app({
          slug: null,
          is_platform: true,
          installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
        }),
      ],
      locked: true,
      defaultAppId: 9401,
      platformApp: { id: "bot-1", github_app_id: 9401, name: "Acme Inspector", slug: null, installed: true },
    });
    expect(markup).toContain(t("en", "targets.addDialog.platformUnavailable"));
    expect(markup).not.toContain(t("en", "targets.addDialog.platformInstallRequired"));
    expect(markup).not.toContain('data-slot="add-app-card"');
    expect(markup).toContain('data-slot="add-step-repositories" data-disabled="true"');
    expect(confirmDisabled(markup)).toBe(true);
  });

  test("Free with no platform App: fails closed with platformUnavailable and zero cards", () => {
    const markup = renderBody({ apps: [app()], locked: true, platformApp: null });
    expect(markup).toContain(t("en", "targets.addDialog.platformUnavailable"));
    expect(markup).not.toContain(t("en", "targets.addDialog.platformInstallRequired"));
    expect(markup).not.toContain('data-slot="add-app-card"');
    expect(markup).toContain('data-slot="add-step-repositories" data-disabled="true"');
    expect(confirmDisabled(markup)).toBe(true);
  });

  test("Free with a platform App that has no install destination (slug === null) fails closed as platformUnavailable", () => {
    const markup = renderBody({
      apps: [
        app({
          slug: null,
          is_platform: true,
          installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 },
        }),
      ],
      locked: true,
      defaultAppId: 9401,
      platformApp: { id: "bot-1", github_app_id: 9401, name: "Acme Inspector", slug: null, installed: false },
    });
    expect(markup).toContain(t("en", "targets.addDialog.platformUnavailable"));
    expect(markup).not.toContain(t("en", "targets.addDialog.platformInstallRequired"));
    expect(markup).not.toContain('data-slot="add-app-card"');
    expect(confirmDisabled(markup)).toBe(true);
  });

  test("an installed platform App with no slug proceeds — the missing destination only blocks installing", () => {
    const markup = renderBody({
      apps: [app({ slug: null, is_platform: true })],
      locked: true,
      defaultAppId: 9401,
      platformApp: { id: "bot-1", github_app_id: 9401, name: "Acme Inspector", slug: null, installed: true },
      repos: repositories(offered({ repo_id: 501, owner: "acme", name: "api" })),
    });
    expect(markup).toContain(t("en", "targets.addDialog.platformFixed"));
    expect(markup).not.toContain(t("en", "targets.addDialog.platformUnavailable"));
    expect(markup).not.toContain(t("en", "targets.addDialog.platformInstallRequired"));
    expect(markup).toContain('data-slot="add-app-card"');
    expect(markup).toContain('data-slot="add-step-repositories" data-disabled="false"');
  });

  test("the locked dialog never falls back to another row when the pinned App is missing", () => {
    const markup = renderBody({
      apps: [app({ app_id: 9402, bot_id: "bot-2", name: "Second App" })],
      locked: true,
      defaultAppId: 9401,
      platformApp: { id: "bot-1", github_app_id: 9401, name: "Acme Inspector", slug: "acme-inspector", installed: true },
    });
    expect(markup).toContain(t("en", "targets.addDialog.platformUnavailable"));
    expect(markup).not.toContain("Second App");
    expect(markup).not.toContain('data-slot="add-app-card"');
    expect(confirmDisabled(markup)).toBe(true);
  });

  test("an unlocked dialog keeps its App cards whatever the platform block says", () => {
    const markup = renderBody({ apps: [app()], platformApp: null });
    expect(markup).toContain('data-slot="add-app-card"');
    expect(markup).not.toContain(t("en", "targets.addDialog.platformUnavailable"));
  });
});


type Wire = { url: string; method: string; body: string | null };

const wireJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const listing = (
  rows: Array<{
    repo_id: number;
    owner: string;
    name: string;
    claimed?: boolean;
    claim_state?: "claimed" | "unclaimed";
  }>,
) =>
  wireJson({
    repositories: rows.map((row) => ({ claimed: false, claim_state: "claimed", ...row })),
    degraded: false,
  });

const BOOT: SpaBoot = {
  locale: "en",
  login: "mallory",
  name: null,
  workspaceRef: "acme",
  memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
};

async function mountTargets(
  element: ReturnType<typeof createElement>,
  respond: (wire: Wire) => Response | Promise<Response>,
  url = "http://localhost/dashboard/acme/repos",
) {
  const { win, cleanup } = installDom(url);
  const realFetch = globalThis.fetch;
  const sent: Wire[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const wire: Wire = {
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : null,
    };
    sent.push(wire);
    return await respond(wire);
  }) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const settle = async () => {
    for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
  };
  await act(async () => root.render(element));
  await settle();
  return {
    win,
    sent,
    rerender: async (next: ReturnType<typeof createElement>) => {
      await act(async () => root.render(next));
      await settle();
    },
    dialog: (): DomElement | null => win.document.querySelector('[role="dialog"]') as unknown as DomElement | null,
    text: () => container.textContent ?? "",
    click: async (node: DomElement | null | undefined) => {
      await act(async () => {
        node?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await settle();
    },
    pickApp: async (label: string) => {
      const card = [...win.document.querySelectorAll('[role="dialog"] [data-slot="add-app-card"]')].find(
        (node) => (node.textContent ?? "").includes(label),
      );
      await act(async () => {
        card?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await settle();
    },
    unmount: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

const confirmButton = (win: DomWindow): DomElement | null => {
  const dialog = win.document.querySelector('[role="dialog"]');
  const label = t("en", "targets.addDialog.confirm");
  const buttons = [...(dialog?.querySelectorAll("button") ?? [])];
  return (
    buttons.find(
      (button) => button.textContent === label || (button.textContent ?? "").startsWith(`${label} (`),
    ) ?? null
  );
};

async function focusSearch(win: DomWindow): Promise<void> {
  const input = win.document.querySelector("#add-repository-search");
  await act(async () => {
    input?.dispatchEvent(new win.FocusEvent("focusin", { bubbles: true }));
  });
  for (let flush = 0; flush < 2; flush += 1) await act(async () => {});
}

async function filter(win: DomWindow, value: string): Promise<void> {
  const input = win.document.querySelector("#add-repository-search");
  const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    input?.dispatchEvent(new win.FocusEvent("focusin", { bubbles: true }));
    setValue?.call(input, value);
    input?.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  for (let flush = 0; flush < 2; flush += 1) await act(async () => {});
}

const many = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    repo_id: 500 + index,
    owner: "acme",
    name: `repo-${index}`,
  }));

const listed = (win: DomWindow): string[] =>
  [...win.document.querySelectorAll('[role="dialog"] [data-slot="repo-combobox-option"]')].map(
    (node) => node.textContent ?? "",
  );

const repoOption = (dialog: DomElement | null, label: string): DomElement | undefined =>
  [...(dialog?.querySelectorAll('[data-slot="repo-combobox-option"]') ?? [])].find((node) =>
    (node.textContent ?? "").includes(label),
  ) as unknown as DomElement | undefined;

const selectedAppCardName = (win: DomWindow): string =>
  win.document.querySelector('[role="dialog"] [data-slot="add-app-card"][data-selected="true"]')
    ?.textContent ?? "";

const appsWirePayload = (
  cards = [availableCard()],
  defaultApp: unknown = null,
) =>
  wireJson({
    viewer: { login: "mallory", role: "owner" },
    apps: cards.map((card) => ({
      github_app_id: card.github_app_id,
      bot_id: card.id,
      github_name: card.name,
      github_slug: card.slug,
      installations:
        card.installation.state === "installed"
          ? [{ installation_id: 901, account_login: "acme", seen_at: "2026-01-01 00:00:00" }]
          : [],
    })),
    available_apps: cards,
    default_app: defaultApp,
    shared_bots: [],
  });

describe("add-repository dialog (mounted)", () => {
  test("a stale repository read cannot overwrite the App now selected", async () => {
    let releaseFirst: () => void = () => {};
    const firstAnswer = new Promise<Response>((resolve) => {
      releaseFirst = () => resolve(listing([{ repo_id: 501, owner: "acme", name: "api" }]));
    });
    const view = await mountTargets(
      createElement(AddRepositoryDialog, {
        locale: "en",
        open: true,
        apps: [app(), app({ app_id: 9402, bot_id: "bot-2", name: "Second App" })],
        defaultApp: null,
        locked: false,
        existingRepoIds: new Set<number>(),
        onAdded: () => {},
        onClose: () => {},
      }),
      (wire) => {
        if (wire.url.endsWith("/api/apps/9401/installation-repositories")) return firstAnswer;
        if (wire.url.endsWith("/api/apps/9402/installation-repositories")) {
          return listing([{ repo_id: 502, owner: "acme", name: "web" }]);
        }
        return wireJson({});
      },
    );
    try {
      expect(view.sent.some((wire) => /\/api\/apps\/\d+$/.test(wire.url))).toBe(false);
      await view.pickApp("Second App");
      await filter(view.win, "web");
      expect(view.dialog()?.textContent ?? "").toContain("acme/web");

      releaseFirst();
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      await filter(view.win, "api");
      const text = view.dialog()?.textContent ?? "";
      expect(text).not.toContain("acme/api");
    } finally {
      await view.unmount();
    }
  });

  test("a duplicate refusal keeps the dialog open with its notice across the refresh", async () => {
    let releaseRefresh: () => void = () => {};
    const heldRefresh = new Promise<Response>((resolve) => {
      releaseRefresh = () => resolve(wireJson({ targets: [row()] }));
    });
    let afterPost = false;
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/targets") && wire.method === "POST") {
        afterPost = true;
        return wireJson({ created: [], duplicates: [{ repo_id: 501, owner: "acme", name: "api" }] }, 201);
      }
      if (wire.url.endsWith("/api/targets")) {
        return afterPost ? heldRefresh : wireJson({ targets: [] });
      }
      if (wire.url.endsWith("/api/apps")) return appsWirePayload();
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([{ repo_id: 501, owner: "acme", name: "api" }]);
      }
      return wireJson({});
    });
    try {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton);
      await filter(view.win, "api");
      await view.click(repoOption(view.dialog(), "acme/api"));
      await view.click(confirmButton(view.win));

      const pending = view.dialog();
      expect(pending).not.toBeNull();
      expect(pending?.textContent ?? "").toContain(
        t("en", "targets.addDialog.duplicates").replace("{names}", "acme/api"),
      );
      expect(view.win.document.querySelector('[data-slot="page-skeleton"]')).toBeNull();

      releaseRefresh();
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      const landed = view.dialog();
      expect(landed).not.toBeNull();
      expect(landed?.textContent ?? "").toContain(
        t("en", "targets.addDialog.duplicates").replace("{names}", "acme/api"),
      );
      expect(view.win.document.querySelector('[data-slot="page-skeleton"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("popover stays closed until focused, lists up to cap on empty query, and filters case-insensitively", async () => {
    const view = await mountTargets(
      createElement(AddRepositoryDialog, {
        locale: "en",
        open: true,
        apps: [app()],
        defaultApp: null,
        locked: false,
        existingRepoIds: new Set<number>(),
        onAdded: () => {},
        onClose: () => {},
      }),
      (wire) =>
        wire.url.endsWith("/installation-repositories") ? listing(many(45)) : wireJson({}),
    );
    try {
      expect(view.win.document.querySelector("#add-repository-search")).not.toBeNull();
      expect(listed(view.win)).toHaveLength(0);

      await focusSearch(view.win);
      expect(listed(view.win)).toHaveLength(REPOSITORY_LIST_CAP);

      await filter(view.win, "  repo-4  ");
      const narrowed = listed(view.win);
      expect(narrowed).toHaveLength(6);
      expect(narrowed.some((label) => label.includes("acme/repo-44"))).toBe(true);
      expect(narrowed.some((label) => label.includes("acme/repo-3"))).toBe(false);
      expect(view.dialog()?.textContent ?? "").toContain(
        t("en", "targets.addDialog.resultsCount", { count: 6 }),
      );

      await filter(view.win, "REPO-4");
      expect(listed(view.win)).toEqual(narrowed);

      await filter(view.win, "");
      expect(listed(view.win)).toHaveLength(REPOSITORY_LIST_CAP);
    } finally {
      await view.unmount();
    }
  });

  test("a broad query states the cap it applied and how many matched", async () => {
    const view = await mountTargets(
      createElement(AddRepositoryDialog, {
        locale: "en",
        open: true,
        apps: [app()],
        defaultApp: null,
        locked: false,
        existingRepoIds: new Set<number>(),
        onAdded: () => {},
        onClose: () => {},
      }),
      (wire) =>
        wire.url.endsWith("/installation-repositories") ? listing(many(45)) : wireJson({}),
    );
    try {
      await filter(view.win, "repo-");
      expect(listed(view.win)).toHaveLength(REPOSITORY_LIST_CAP);
      expect(view.dialog()?.textContent ?? "").toContain(
        t("en", "targets.addDialog.resultsTruncated", { cap: REPOSITORY_LIST_CAP, count: 45 }),
      );
    } finally {
      await view.unmount();
    }
  });

  test("a row hidden by a later query stays in the selected tray and reaches the submitted payload", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/targets") && wire.method === "POST") {
        return wireJson({ created: [], duplicates: [] }, 201);
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/api/apps")) return appsWirePayload();
      if (wire.url.endsWith("/installation-repositories")) return listing(many(45));
      return wireJson({});
    });
    try {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton);
      await filter(view.win, "repo-0");
      await view.click(repoOption(view.dialog(), "acme/repo-0"));
      await filter(view.win, "repo-44");
      expect(listed(view.win)).toHaveLength(1);
      const chips = [...view.win.document.querySelectorAll('[data-slot="repo-selected-chip"]')].map(
        (node) => node.textContent ?? "",
      );
      expect(chips).toEqual(["acme/repo-0"]);

      await view.click(confirmButton(view.win));
      const post = view.sent.find((wire) => wire.method === "POST");
      expect(JSON.parse(post?.body ?? "null")).toEqual({
        bot_id: "bot-1",
        repositories: [{ repo_id: 500, owner: "acme", name: "repo-0" }],
      });
    } finally {
      await view.unmount();
    }
  });

  test("a query matching nothing states it and leaves the controls usable", async () => {
    const view = await mountTargets(
      createElement(AddRepositoryDialog, {
        locale: "en",
        open: true,
        apps: [app()],
        defaultApp: null,
        locked: false,
        existingRepoIds: new Set<number>(),
        onAdded: () => {},
        onClose: () => {},
      }),
      (wire) =>
        wire.url.endsWith("/installation-repositories") ? listing(many(45)) : wireJson({}),
    );
    try {
      await filter(view.win, "no-such-repository");
      expect(listed(view.win)).toHaveLength(0);
      expect(view.dialog()?.textContent ?? "").toContain(
        t("en", "targets.addDialog.noMatch", { query: "no-such-repository" }),
      );
      const cancel = [...(view.dialog()?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "common.cancel"),
      );
      expect(cancel?.hasAttribute("disabled")).toBe(false);
      expect(confirmButton(view.win)?.hasAttribute("disabled")).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("an already-added row stays selected and disabled under a query", async () => {
    const view = await mountTargets(
      createElement(AddRepositoryDialog, {
        locale: "en",
        open: true,
        apps: [app()],
        defaultApp: null,
        locked: false,
        existingRepoIds: new Set<number>([541]),
        onAdded: () => {},
        onClose: () => {},
      }),
      (wire) =>
        wire.url.endsWith("/installation-repositories") ? listing(many(45)) : wireJson({}),
    );
    try {
      await filter(view.win, "repo-41");
      const options = [...view.win.document.querySelectorAll('[role="dialog"] [data-slot="repo-combobox-option"]')];
      expect(options).toHaveLength(1);
      expect(options[0]?.getAttribute("aria-selected")).toBe("true");
      expect(options[0]?.hasAttribute("disabled")).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("a repository the server reports as already added renders Added and is never selectable", async () => {
    const view = await mountTargets(
      createElement(AddRepositoryDialog, {
        locale: "en",
        open: true,
        apps: [app()],
        defaultApp: null,
        locked: false,
        existingRepoIds: new Set<number>(),
        onAdded: () => {},
        onClose: () => {},
      }),
      (wire) =>
        wire.url.endsWith("/installation-repositories")
          ? listing([
              { repo_id: 501, owner: "acme", name: "api", claimed: true },
              { repo_id: 502, owner: "acme", name: "web" },
            ])
          : wireJson({}),
    );
    try {
      await filter(view.win, "acme/");
      const options = [...view.win.document.querySelectorAll('[role="dialog"] [data-slot="repo-combobox-option"]')];
      expect(options).toHaveLength(2);
      expect(options[0]?.hasAttribute("disabled")).toBe(true);
      expect(options[1]?.hasAttribute("disabled")).toBe(false);
      expect(view.dialog()?.textContent ?? "").toContain(t("en", "targets.addDialog.alreadyAdded"));
    } finally {
      await view.unmount();
    }
  });

  test("an existing target and a server-reported added row are both tagged Added; a not-yet-added row stays selectable", async () => {
    const view = await mountTargets(
      createElement(AddRepositoryDialog, {
        locale: "en",
        open: true,
        apps: [app()],
        defaultApp: null,
        locked: false,
        existingRepoIds: new Set<number>([501]),
        onAdded: () => {},
        onClose: () => {},
      }),
      (wire) =>
        wire.url.endsWith("/installation-repositories")
          ? listing([
              { repo_id: 501, owner: "acme", name: "api" },
              { repo_id: 502, owner: "acme", name: "web", claimed: true },
            ])
          : wireJson({}),
    );
    try {
      await filter(view.win, "acme/");
      const text = view.dialog()?.textContent ?? "";
      expect(text).toContain(t("en", "targets.addDialog.alreadyAdded"));
      expect(text).not.toContain(t("en", "targets.addDialog.claimedElsewhere"));
    } finally {
      await view.unmount();
    }
  });

  test("a successful add leaves nothing selected for the next open", async () => {
    let added = false;
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/targets") && wire.method === "POST") {
        added = true;
        return wireJson({ created: [{ target_id: "t-new", repo_id: 501, repo_owner: "acme", repo_name: "api" }], duplicates: [] }, 201);
      }
      if (wire.url.endsWith("/api/targets")) {
        return wireJson({ targets: added ? [row({ repo_id: 501, repo_name: "api" })] : [] });
      }
      if (wire.url.endsWith("/api/apps")) return appsWirePayload();
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([{ repo_id: 501, owner: "acme", name: "api" }]);
      }
      return wireJson({});
    });
    const openDialog = async (): Promise<void> => {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);
    };
    try {
      await openDialog();
      await filter(view.win, "api");
      await view.click(repoOption(view.dialog(), "acme/api"));
      expect(confirmButton(view.win)?.hasAttribute("disabled")).toBe(false);
      await view.click(confirmButton(view.win));
      expect(view.dialog()).toBeNull();

      await openDialog();
      await filter(view.win, "api");
      const options = [...view.win.document.querySelectorAll('[role="dialog"] [data-slot="repo-combobox-option"]')];
      expect(options).toHaveLength(1);
      expect(options[0]?.getAttribute("aria-selected")).toBe("true");
      expect(options[0]?.hasAttribute("disabled")).toBe(true);
      expect(confirmButton(view.win)?.hasAttribute("disabled")).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("closing and reopening drops the selection; a partial refusal keeps it", async () => {
    let duplicates = false;
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/targets") && wire.method === "POST") {
        duplicates = true;
        return wireJson({ created: [], duplicates: [{ repo_id: 501, owner: "acme", name: "api" }] }, 201);
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/api/apps")) return appsWirePayload();
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([
          { repo_id: 501, owner: "acme", name: "api" },
          { repo_id: 502, owner: "acme", name: "web" },
        ]);
      }
      return wireJson({});
    });
    const openDialog = async (): Promise<void> => {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);
    };
    try {
      await openDialog();
      await filter(view.win, "api");
      await view.click(repoOption(view.dialog(), "acme/api"));
      const cancel = [...(view.dialog()?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "common.cancel"),
      );
      await view.click(cancel as unknown as DomElement | undefined);
      await openDialog();
      await filter(view.win, "api");
      expect(confirmButton(view.win)?.hasAttribute("disabled")).toBe(true);

      await view.click(repoOption(view.dialog(), "acme/api"));
      await view.click(confirmButton(view.win));
      expect(duplicates).toBe(true);
      expect(confirmButton(view.win)?.hasAttribute("disabled")).toBe(false);
      expect(repoOption(view.dialog(), "acme/api")?.getAttribute("aria-selected")).toBe("true");
    } finally {
      await view.unmount();
    }
  });

  test("reopening returns to the workspace default after another App was picked", async () => {
    const boot: SpaBoot = {
      ...BOOT,
      memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }],
    };
    const view = await mountTargets(createElement(TargetsPage, { boot }), (wire) => {
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/api/apps")) {
        return appsWirePayload(
          [
            availableCard(),
            availableCard({ id: "bot-2", github_app_id: 9402, name: "Second App", slug: "second-app" }),
          ],
          { bot_id: "bot-1", github_app_id: 9401, platform_app: null },
        );
      }
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([{ repo_id: 501, owner: "acme", name: "api" }]);
      }
      return wireJson({});
    });
    const open = async (): Promise<void> => {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);
    };
    try {
      await open();
      expect(selectedAppCardName(view.win)).toContain("Acme Inspector");
      await view.pickApp("Second App");
      expect(selectedAppCardName(view.win)).toContain("Second App");

      const cancel = [...(view.dialog()?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "common.cancel"),
      );
      await view.click(cancel as unknown as DomElement | undefined);
      await open();
      expect(selectedAppCardName(view.win)).toContain("Acme Inspector");
      expect(selectedAppCardName(view.win)).not.toContain("Second App");
    } finally {
      await view.unmount();
    }
  });
});

describe("target create parser", () => {
  test("keeps the created rows, not just their count", () => {
    const parsed = parseTargetCreate(
      JSON.stringify({
        created: [{ target_id: "t-9", repo_id: 901, repo_owner: "acme", repo_name: "new" }],
        duplicates: [{ repo_id: 501, owner: "acme", name: "api" }],
      }),
    );
    expect(parsed?.created).toEqual([
      { target_id: "t-9", repo_id: 901, repo_owner: "acme", repo_name: "new" },
    ]);
    expect(parsed?.duplicates).toEqual([{ repo_id: 501, owner: "acme", name: "api" }]);
  });

  test("a keyed refusal with no created list is readable, so the dialog reaches the resolver", () => {
    const parsed = parseTargetCreate(
      JSON.stringify({ key: "targets.addDialog.sharedBotNotInPlan", params: { plan: "free" }, message: "x" }),
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.created).toEqual([]);
    expect(parsed?.error).toBeNull();
    expect(parsed?.refusal).toBe(true);
  });

  test("an early platform token refusal (no created list, no key) is readable and keeps its token", () => {
    for (const token of ["platform_app_unavailable", "platform_app_not_installed", "platform_app_required"]) {
      const parsed = parseTargetCreate(JSON.stringify({ error: token }));
      expect(parsed, token).not.toBeNull();
      expect(parsed?.error).toBe(token);
      expect(parsed?.created).toEqual([]);
      expect(parsed?.duplicates).toEqual([]);
      expect(parsed?.refused).toEqual([]);
      expect(parsed?.refusal).toBe(true);
    }
  });

  test("a partial-outcome body is not a refusal, whatever it carries beside `created`", () => {
    const parsed = parseTargetCreate(
      JSON.stringify({
        error: "platform_app_required",
        created: [{ target_id: "t-9", repo_id: 901, repo_owner: "acme", repo_name: "new" }],
        refused: [{ repo_id: 502, owner: "acme", name: "web" }],
      }),
    );
    expect(parsed?.refusal).toBe(false);
    expect(parsed?.created).toHaveLength(1);
    expect(parsed?.refused).toHaveLength(1);
  });

  test("a body that is neither a partial outcome nor a structured refusal stays unreadable", () => {
    expect(parseTargetCreate(JSON.stringify({ message: "Server prose" }))).toBeNull();
    expect(parseTargetCreate(JSON.stringify({ created: "nope" }))).toBeNull();
    expect(parseTargetCreate("not json")).toBeNull();
  });
});

describe("add-repository authorization handoff", () => {
  const AUTHORIZE_URL = "https://github.com/login/oauth/authorize?client_id=acme-app&state=signed-state";

  async function submitAuthorization(view: Awaited<ReturnType<typeof mountTargets>>): Promise<void> {
    const addButton = [...view.win.document.querySelectorAll("button")].find(
      (button) => button.textContent === t("en", "targets.add"),
    );
    await view.click(addButton as unknown as DomElement | undefined);
    await filter(view.win, "api");
    await view.click(repoOption(view.dialog(), "acme/api"));
    await view.click(confirmButton(view.win));
  }

  test("an authorization_required answer navigates to GitHub's authorize URL", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/targets") && wire.method === "POST") {
        return wireJson({ authorization_required: true, authorize_url: AUTHORIZE_URL, repo_ids: [501] });
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/api/apps")) return appsWirePayload();
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([{ repo_id: 501, owner: "acme", name: "api", claim_state: "unclaimed" }]);
      }
      return wireJson({});
    });
    const assigned: string[] = [];
    const realAssign = view.win.location.assign.bind(view.win.location);
    view.win.location.assign = (url: string | URL) => void assigned.push(String(url));
    try {
      await submitAuthorization(view);
      expect(assigned).toEqual([AUTHORIZE_URL]);
      expect(view.sent.filter((wire) => wire.url.endsWith("/api/targets") && wire.method === "POST")).toHaveLength(1);
    } finally {
      view.win.location.assign = realAssign;
      await view.unmount();
    }
  });

  test("a foreign authorize URL is refused, with no navigation and no false success", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/targets") && wire.method === "POST") {
        return wireJson({
          authorization_required: true,
          authorize_url: "https://evil.example/steal?state=signed-state",
          repo_ids: [501],
        });
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/api/apps")) return appsWirePayload();
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([{ repo_id: 501, owner: "acme", name: "api", claim_state: "unclaimed" }]);
      }
      return wireJson({});
    });
    const assigned: string[] = [];
    const realAssign = view.win.location.assign.bind(view.win.location);
    view.win.location.assign = (url: string | URL) => void assigned.push(String(url));
    try {
      await submitAuthorization(view);
      expect(assigned).toEqual([]);
      expect(view.dialog()?.textContent ?? "").toContain(t("en", "common.saveFailed"));
    } finally {
      view.win.location.assign = realAssign;
      await view.unmount();
    }
  });
});

describe("the list failure face", () => {
  test("a workspace switch mid-read drops the answer for the workspace left behind", async () => {
    let releaseStale: () => void = () => {};
    const staleRead = new Promise<Response>((resolve) => {
      releaseStale = () => resolve(wireJson({ targets: [row()] }));
    });
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.startsWith("/dashboard/acme/api/targets")) return staleRead;
      if (wire.url.endsWith("/api/targets")) {
        return wireJson({ targets: [row({ target_id: "t-2", repo_owner: "beta", repo_name: "site" })] });
      }
      return wireJson({});
    });
    try {
      view.win.history.pushState(null, "", "/dashboard/beta/repos");
      await view.rerender(createElement(TargetsPage, { boot: BOOT }));
      expect(view.text()).toContain("beta/site");

      releaseStale();
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(view.text()).toContain("beta/site");
      expect(view.text()).not.toContain("acme/api");
    } finally {
      await view.unmount();
    }
  });

  test("a late-arriving App list adopts: the App step preselects it, never blank", async () => {
    let releaseApps: () => void = () => {};
    const heldApps = new Promise<Response>((resolve) => {
      releaseApps = () => resolve(appsWirePayload());
    });
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) return heldApps;
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([{ repo_id: 501, owner: "acme", name: "api" }]);
      }
      return wireJson({});
    });
    try {
      expect(view.text()).not.toContain(t("en", "common.loadFailed"));
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      expect(addButton).toBeDefined();

      await view.click(addButton as unknown as DomElement | undefined);
      // The read starts with the dialog, so the App step states that it is
      // loading instead of asserting the workspace has no App.
      expect(view.dialog()?.textContent ?? "").toContain(t("en", "common.loading"));
      expect(view.dialog()?.textContent ?? "").not.toContain(t("en", "targets.addDialog.noApps"));

      releaseApps();
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});

      const text = view.dialog()?.textContent ?? "";
      expect(text).not.toContain(t("en", "targets.addDialog.noApps"));
      expect(selectedAppCardName(view.win)).toContain("Acme Inspector");
      expect(view.sent.some((wire) => /\/api\/apps\/\d+$/.test(wire.url))).toBe(false);
      expect(view.sent.some((wire) => wire.url.endsWith("/installation-repositories"))).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("an ordinary load preselects the first App and enables Confirm once a row is chosen", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        return appsWirePayload([
          availableCard(),
          availableCard({ id: "bot-2", github_app_id: 9402, name: "Second App", slug: "second-app" }),
        ]);
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([{ repo_id: 501, owner: "acme", name: "api" }]);
      }
      return wireJson({});
    });
    try {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);

      expect(selectedAppCardName(view.win)).toContain("Acme Inspector");
      await filter(view.win, "api");
      expect(listed(view.win)).toHaveLength(1);

      expect(confirmButton(view.win)?.hasAttribute("disabled")).toBe(true);
      await view.click(repoOption(view.dialog(), "acme/api"));
      expect(confirmButton(view.win)?.hasAttribute("disabled")).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("a failed Apps read shows its failure and retry inside the open dialog, not noApps", async () => {
    let appsReads = 0;
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        appsReads += 1;
        return appsReads === 1 ? wireJson({ error: "boom" }, 500) : appsWirePayload();
      }
      if (wire.url.endsWith("/api/targets")) {
        return wireJson({ targets: [row({ repo_id: 501, repo_name: "api" })] });
      }
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([{ repo_id: 501, owner: "acme", name: "api" }]);
      }
      return wireJson({});
    });
    const retryInDialog = () =>
      [...(view.dialog()?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "common.retry"),
      );
    try {
      expect(view.text()).toContain("acme/api");
      expect(view.text()).not.toContain(t("en", "common.loadFailed"));
      expect(view.sent.some((wire) => wire.url.endsWith("/api/apps"))).toBe(false);
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      expect(addButton).toBeDefined();
      await view.click(addButton as unknown as DomElement | undefined);

      // The failed read degrades the dialog itself and leaves the list mounted.
      expect(view.text()).toContain("acme/api");
      expect(view.dialog()?.textContent ?? "").toContain(t("en", "targets.appsReadFailed"));
      expect(view.dialog()?.textContent ?? "").not.toContain(t("en", "targets.addDialog.noApps"));
      expect(retryInDialog()).toBeDefined();

      await view.click(retryInDialog() as unknown as DomElement | undefined);
      expect(appsReads).toBe(2);
      expect(view.dialog()?.textContent ?? "").not.toContain(t("en", "targets.appsReadFailed"));
      expect(view.dialog()?.querySelectorAll('[data-slot="add-app-card"]').length).toBeGreaterThan(0);
    } finally {
      await view.unmount();
    }
  });

  test("a Free locked dialog keeps the App-read failure and retry inside the modal", async () => {
    let appsReads = 0;
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        appsReads += 1;
        if (appsReads === 2) return wireJson({ error: "boom" }, 500);
        return appsWirePayload(
          [availableCard({ is_platform: true })],
          {
            bot_id: "bot-1",
            github_app_id: 9401,
            platform_app: {
              id: "bot-1",
              github_app_id: 9401,
              name: "Acme Inspector",
              slug: "acme-inspector",
              installed: true,
            },
          },
        );
      }
      if (wire.url.endsWith("/api/targets")) {
        return wireJson({ targets: [row({ repo_id: 501, repo_name: "api" })] });
      }
      return wireJson({});
    });
    const addButton = () =>
      [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
    const dialog = () => view.dialog();
    const appFailure = () => dialog()?.querySelector('[data-slot="add-apps-read-failed"]') ?? null;
    const retryInDialog = () =>
      [...(dialog()?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "common.retry"),
      );
    const cancelInDialog = () =>
      [...(dialog()?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "common.cancel"),
      );
    try {
      await view.click(addButton() as unknown as DomElement | undefined);
      expect(appsReads).toBe(1);
      expect(appFailure()).toBeNull();
      await view.click(cancelInDialog() as unknown as DomElement | undefined);
      expect(dialog()).toBeNull();

      // Reopen with the App read failing: the prior default still locks the
      // Free dialog, and the failure must still be visible inside it.
      await view.click(addButton() as unknown as DomElement | undefined);
      expect(appsReads).toBe(2);
      const failure = appFailure();
      expect(failure).not.toBeNull();
      // The asynchronous failure is announced through a live region.
      expect(failure?.getAttribute("role")).toBe("alert");
      expect(dialog()?.textContent ?? "").toContain(t("en", "targets.appsReadFailed"));
      expect(retryInDialog()).toBeDefined();

      await view.click(retryInDialog() as unknown as DomElement | undefined);
      expect(appsReads).toBe(3);
      expect(appFailure()).toBeNull();
      expect(dialog()?.querySelector('[data-slot="add-app-card"]')).not.toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("an unresolved membership still shows the App-read failure and retry in the modal", async () => {
    let appsReads = 0;
    const boot = { ...BOOT, memberships: [] };
    const view = await mountTargets(createElement(TargetsPage, { boot }), (wire) => {
      if (wire.url.endsWith("/api/apps")) {
        appsReads += 1;
        return appsReads === 1 ? wireJson({ error: "boom" }, 500) : appsWirePayload();
      }
      if (wire.url.endsWith("/api/targets")) {
        return wireJson({ targets: [row({ repo_id: 501, repo_name: "api" })] });
      }
      return wireJson({});
    });
    try {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);

      const failure = view.dialog()?.querySelector('[data-slot="add-apps-read-failed"]') ?? null;
      expect(failure).not.toBeNull();
      expect(failure?.getAttribute("role")).toBe("alert");
      expect(failure?.textContent ?? "").toContain(t("en", "targets.appsReadFailed"));
      expect(view.dialog()?.textContent ?? "").toContain(t("en", "targets.addDialog.workspaceUnknown"));
      const retry = [...(view.dialog()?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "common.retry"),
      );
      expect(retry).toBeDefined();
      await view.click(retry as unknown as DomElement | undefined);
      expect(appsReads).toBe(2);
      expect(view.dialog()?.querySelector('[data-slot="add-apps-read-failed"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("a failed list read offers no add dialog (an empty App list is not 'no apps')", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), () =>
      wireJson({ error: "boom" }, 500),
    );
    try {
      expect(view.text()).toContain(t("en", "common.loadFailed"));
      expect(
        [...view.win.document.querySelectorAll("button")].some(
          (button) => button.textContent === t("en", "targets.add"),
        ),
      ).toBe(false);
    } finally {
      await view.unmount();
    }
  });
});

describe("the Free add-repository face (mounted)", () => {
  const twoAppsWithPlatform = () =>
    appsWirePayload(
      [
        availableCard({ id: "bot-2", github_app_id: 9402, name: "Second App", slug: "second-app" }),
        availableCard({ is_platform: true }),
      ],
      {
        bot_id: "bot-1",
        github_app_id: 9401,
        platform_app: {
          id: "bot-1",
          github_app_id: 9401,
          name: "Acme Inspector",
          slug: "acme-inspector",
          installed: true,
        },
      },
    );

  test("the platform App's repositories are offered and the other App's are not", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/apps")) return twoAppsWithPlatform();
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/api/apps/9401/installation-repositories")) {
        return listing([{ repo_id: 501, owner: "acme", name: "api" }]);
      }
      if (wire.url.endsWith("/api/apps/9402/installation-repositories")) {
        return listing([{ repo_id: 502, owner: "acme", name: "web" }]);
      }
      return wireJson({});
    });
    try {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);

      const dialog = view.dialog();
      expect(dialog?.textContent ?? "").toContain(t("en", "targets.addDialog.platformFixed"));
      expect(dialog?.querySelectorAll('[data-slot="add-app-card"]')).toHaveLength(1);
      expect(dialog?.textContent ?? "").not.toContain("Second App");

      await filter(view.win, "acme");
      expect(listed(view.win)).toEqual(["acme/api"]);
    } finally {
      await view.unmount();
    }
  });

  test("a ref-less mount with no addressed workspace keeps the server's plan authority", async () => {
    const boot: SpaBoot = {
      locale: "en",
      login: "mallory",
      name: null,
      memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
    };
    const view = await mountTargets(
      createElement(TargetsPage, { boot }),
      (wire) => {
        if (wire.url.endsWith("/api/apps")) {
          return appsWirePayload([availableCard({ is_platform: true })], {
            bot_id: "bot-1",
            github_app_id: 9401,
            platform_app: { id: "bot-1", github_app_id: 9401, name: "Acme Inspector", slug: "acme-inspector", installed: true },
          });
        }
        if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
        if (wire.url.endsWith("/installation-repositories")) {
          return listing([{ repo_id: 501, owner: "acme", name: "api" }]);
        }
        return wireJson({});
      },
      "http://localhost/dashboard/repos",
    );
    try {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);

      const dialog = view.dialog();
      expect(dialog?.querySelector('[data-slot="add-app-card"]')).toBeNull();
      expect(dialog?.textContent ?? "").toContain(t("en", "targets.addDialog.workspaceUnknown"));
      expect(dialog?.textContent ?? "").not.toContain(t("en", "targets.addDialog.platformFixed"));
      expect(confirmButton(view.win)?.hasAttribute("disabled")).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("an explicit ref that matches no membership borrows no boot plan", async () => {
    const boot: SpaBoot = {
      ...BOOT,
      memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }],
    };
    const view = await mountTargets(
      createElement(TargetsPage, { boot }),
      (wire) => {
        if (wire.url.endsWith("/api/apps")) {
          return appsWirePayload([availableCard({ is_platform: true })], {
            bot_id: "bot-1",
            github_app_id: 9401,
            platform_app: { id: "bot-1", github_app_id: 9401, name: "Acme Inspector", slug: "acme-inspector", installed: true },
          });
        }
        if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
        return wireJson({});
      },
      "http://localhost/dashboard/ghost/repos",
    );
    try {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);
      const dialog = view.dialog();
      expect(dialog?.querySelector('[data-slot="add-app-card"]')).toBeNull();
      expect(dialog?.textContent ?? "").toContain(t("en", "targets.addDialog.workspaceUnknown"));
      expect(confirmButton(view.win)?.hasAttribute("disabled")).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("the addressed paid workspace unlocks, not the Free first row", async () => {
    const boot: SpaBoot = {
      ...BOOT,
      memberships: [
        { id: "beta", slug: "beta", name: "Beta", role: "owner", plan: "Free", planId: "free" },
        { id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" },
      ],
    };
    const view = await mountTargets(
      createElement(TargetsPage, { boot }),
      (wire) => {
        if (wire.url.endsWith("/api/apps")) return twoAppsWithPlatform();
        if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
        if (wire.url.endsWith("/installation-repositories")) {
          return listing([{ repo_id: 501, owner: "acme", name: "api" }]);
        }
        return wireJson({});
      },
      "http://localhost/dashboard/repos",
    );
    try {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);
      const dialog = view.dialog();
      expect(dialog?.querySelectorAll('[data-slot="add-app-card"]')).toHaveLength(2);
      expect(dialog?.textContent ?? "").not.toContain(t("en", "targets.addDialog.platformFixed"));
    } finally {
      await view.unmount();
    }
  });

  test("the addressed Free workspace locks, not the paid first row", async () => {
    const boot: SpaBoot = {
      ...BOOT,
      memberships: [
        { id: "beta", slug: "beta", name: "Beta", role: "owner", plan: "Pro", planId: "pro" },
        { id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" },
      ],
    };
    const view = await mountTargets(
      createElement(TargetsPage, { boot }),
      (wire) => {
        if (wire.url.endsWith("/api/apps")) return twoAppsWithPlatform();
        if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
        if (wire.url.endsWith("/installation-repositories")) {
          return listing([{ repo_id: 501, owner: "acme", name: "api" }]);
        }
        return wireJson({});
      },
      "http://localhost/dashboard/repos",
    );
    try {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);
      const dialog = view.dialog();
      expect(dialog?.querySelectorAll('[data-slot="add-app-card"]')).toHaveLength(1);
      expect(dialog?.textContent ?? "").toContain(t("en", "targets.addDialog.platformFixed"));
    } finally {
      await view.unmount();
    }
  });

  test("a switcher navigation re-reads the plan: Free locks, Pro unlocks, Free locks again", async () => {
    const boot: SpaBoot = {
      ...BOOT,
      memberships: [
        { id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" },
        { id: "beta", slug: "beta", name: "Beta", role: "owner", plan: "Pro", planId: "pro" },
      ],
    };
    const view = await mountTargets(createElement(TargetsPage, { boot }), (wire) => {
      if (wire.url.endsWith("/api/apps")) return twoAppsWithPlatform();
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([{ repo_id: 501, owner: "acme", name: "api" }]);
      }
      return wireJson({});
    });
    const switchTo = async (path: string): Promise<void> => {
      view.win.history.pushState(null, "", path);
      await view.rerender(createElement(TargetsPage, { boot }));
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
    };
    try {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);
      expect(view.dialog()?.querySelectorAll('[data-slot="add-app-card"]')).toHaveLength(1);

      await switchTo("/dashboard/beta/repos");
      expect(view.dialog()?.querySelectorAll('[data-slot="add-app-card"]')).toHaveLength(2);

      await switchTo("/dashboard/acme/repos");
      expect(view.dialog()?.querySelectorAll('[data-slot="add-app-card"]')).toHaveLength(1);
    } finally {
      await view.unmount();
    }
  });

  test("an unreadable default_app block fails the Apps read closed", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/api/apps")) {
        return wireJson({
          viewer: { login: "mallory", role: "owner" },
          apps: [{ github_app_id: 9401, bot_id: "bot-1", github_name: "Acme Inspector", github_slug: "acme-inspector" }],
          available_apps: [availableCard()],
          default_app: "not-a-block",
          shared_bots: [],
        });
      }
      return wireJson({});
    });
    try {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);
      expect(view.text()).toContain(t("en", "targets.appsReadFailed"));
      expect(view.dialog()?.textContent ?? "").toContain(t("en", "targets.appsReadFailed"));
      expect(view.dialog()?.textContent ?? "").not.toContain(t("en", "targets.addDialog.noApps"));
      expect(view.dialog()?.querySelector('[data-slot="add-app-card"]')).toBeNull();
      expect(confirmButton(view.win)?.hasAttribute("disabled")).toBe(true);
    } finally {
      await view.unmount();
    }
  });
});

describe("add-repository dialog preselect (S7)", () => {
  test("opens on the resolved default and keeps every installed App switchable", async () => {
    const view = await mountTargets(
      createElement(AddRepositoryDialog, {
        locale: "en",
        open: true,
        apps: [app(), app({ app_id: 9402, bot_id: "bot-2", name: "Second App", slug: "second-app" })],
        defaultApp: { bot_id: "bot-2", github_app_id: 9402, platform_app: null },
        locked: false,
        existingRepoIds: new Set<number>(),
        onAdded: () => {},
        onClose: () => {},
      }),
      (wire) =>
        wire.url.endsWith("/installation-repositories")
          ? listing([{ repo_id: 501, owner: "acme", name: "api" }])
          : wireJson({}),
    );
    try {
      expect(selectedAppCardName(view.win)).toContain("Second App");
      expect(view.sent.some((wire) => wire.url.endsWith("/api/apps/9402/installation-repositories"))).toBe(true);

      await view.pickApp("Acme Inspector");
      expect(selectedAppCardName(view.win)).toContain("Acme Inspector");
      expect(view.sent.some((wire) => wire.url.endsWith("/api/apps/9401/installation-repositories"))).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("falls back to the first installed card when the payload names an App no longer visible", async () => {
    const view = await mountTargets(
      createElement(AddRepositoryDialog, {
        locale: "en",
        open: true,
        apps: [app(), app({ app_id: 9402, bot_id: "bot-2", name: "Second App", slug: "second-app" })],
        defaultApp: { bot_id: "bot-gone", github_app_id: 9999, platform_app: null },
        locked: false,
        existingRepoIds: new Set<number>(),
        onAdded: () => {},
        onClose: () => {},
      }),
      (wire) =>
        wire.url.endsWith("/installation-repositories")
          ? listing([{ repo_id: 501, owner: "acme", name: "api" }])
          : wireJson({}),
    );
    try {
      expect(selectedAppCardName(view.win)).toContain("Acme Inspector");
      expect(view.sent.some((wire) => wire.url.endsWith("/api/apps/9401/installation-repositories"))).toBe(true);
      expect(view.sent.some((wire) => wire.url.endsWith("/api/apps/9999/installation-repositories"))).toBe(false);
    } finally {
      await view.unmount();
    }
  });
});

describe("target creation refusal copy (I-000779)", () => {
  const proBoot: SpaBoot = {
    ...BOOT,
    memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }],
  };
  const SHARED_BOT_PROSE =
    "This target was not created on the shared bot. The shared bot is not included in this workspace's plan (free). Use a GitHub App this workspace owns, or move the workspace to a plan that includes the shared bot.";

  const submitOnce = async (answer: () => Response): Promise<string> => {
    const view = await mountTargets(createElement(TargetsPage, { boot: proBoot }), (wire) => {
      if (wire.url.endsWith("/api/targets") && wire.method === "POST") return answer();
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/api/apps")) return appsWirePayload();
      if (wire.url.endsWith("/installation-repositories")) return listing([{ repo_id: 501, owner: "acme", name: "api" }]);
      return wireJson({});
    });
    try {
      const addButton = [...view.win.document.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "targets.add"),
      );
      await view.click(addButton as unknown as DomElement | undefined);
      await filter(view.win, "acme");
      await view.click(repoOption(view.dialog(), "acme/api"));
      await view.click(confirmButton(view.win));
      return view.dialog()?.textContent ?? "";
    } finally {
      await view.unmount();
    }
  };

  test("the shared-bot capability refusal renders its dictionary copy, never the body's message", async () => {
    const text = await submitOnce(() =>
      wireJson(
        {
          key: "targets.addDialog.sharedBotNotInPlan",
          params: { plan: "free" },
          message: `${SHARED_BOT_PROSE} (server prose)`,
        },
        400,
      ),
    );
    expect(text).toContain(t("en", "targets.addDialog.sharedBotNotInPlan", { plan: "free" }));
    expect(text).not.toContain("(server prose)");
    expect(text).not.toContain(t("en", "common.saveFailed"));
  });

  test("a keyless refusal (the App share route's shape) renders the write fallback, never the prose", async () => {
    const text = await submitOnce(() => wireJson({ error: "app is outside the official workspace" }, 409));
    expect(text).toContain(t("en", "common.saveFailed"));
    expect(text).not.toContain("app is outside the official workspace");
  });

  test("an unknown key and a non-interpolable params map render the write fallback", async () => {
    for (const body of [
      { key: "targets.addDialog.from_a_newer_server", message: "Server prose" },
      { key: "targets.addDialog.sharedBotNotInPlan", params: { plan: { id: "free" } }, message: "Server prose" },
    ]) {
      const text = await submitOnce(() => wireJson(body, 400));
      expect(text).toContain(t("en", "common.saveFailed"));
      expect(text).not.toContain("Server prose");
    }
  });

  test.each([
    ["platform_app_unavailable", "targets.addDialog.platformUnavailable"],
    ["platform_app_not_installed", "targets.addDialog.platformInstallRequired"],
    ["platform_app_required", "targets.addDialog.platformFixed"],
  ] as const)(
    "the early %s refusal (bare token, no created list) renders its own copy, not the fallback",
    async (token, key) => {
      const text = await submitOnce(() => wireJson({ error: token }, 409));
      expect(text).toContain(t("en", key));
      expect(text).not.toContain(t("en", "common.saveFailed"));
    },
  );

  test("a 2xx whose body is a refusal shape never reads as an empty successful creation", async () => {
    const cases = [
      { body: { error: "platform_app_required" }, copy: "targets.addDialog.platformFixed" },
      {
        body: { key: "targets.addDialog.sharedBotNotInPlan", params: { plan: "free" }, message: SHARED_BOT_PROSE },
        copy: "targets.addDialog.sharedBotNotInPlan",
      },
    ] as const;
    for (const { body, copy } of cases) {
      const text = await submitOnce(() => wireJson(body, 200));
      expect(text, JSON.stringify(body)).not.toBe("");
      expect(text).toContain(copy === "targets.addDialog.sharedBotNotInPlan"
        ? t("en", copy, { plan: "free" })
        : t("en", copy));
      expect(text).not.toContain(t("en", "common.saveFailed"));
    }
  });
});

describe("partial target creation (F-002/F-005)", () => {
  const proBoot: SpaBoot = {
    ...BOOT,
    memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }],
  };

  const appsWire = () => appsWirePayload();

  const installWire = (wire: Wire) =>
    wire.url.endsWith("/installation-repositories")
      ? listing([
          { repo_id: 501, owner: "acme", name: "api" },
          { repo_id: 502, owner: "acme", name: "web" },
          { repo_id: 503, owner: "acme", name: "site" },
        ])
      : wireJson({});

  const selectAll = async (
    win: DomWindow,
    click: (node: DomElement | null | undefined) => Promise<void>,
  ): Promise<void> => {
    const addButton = [...win.document.querySelectorAll("button")].find(
      (button) => button.textContent === t("en", "targets.add"),
    );
    await click(addButton as unknown as DomElement | undefined);
    await filter(win, "acme");
    for (const opt of [...win.document.querySelectorAll('[role="dialog"] [data-slot="repo-combobox-option"]')]) {
      await click(opt as unknown as DomElement);
    }
    await click(confirmButton(win));
  };

  test("created, duplicate and refused rows are all preserved and rendered", async () => {
    let afterPost = false;
    const view = await mountTargets(createElement(TargetsPage, { boot: proBoot }), (wire) => {
      if (wire.url.endsWith("/api/targets") && wire.method === "POST") {
        afterPost = true;
        return wireJson(
          {
            error: "platform_app_required",
            created: [{ target_id: "t-new", repo_id: 501, repo_owner: "acme", repo_name: "api" }],
            duplicates: [{ repo_id: 502, owner: "acme", name: "web" }],
            refused: [{ repo_id: 503, owner: "acme", name: "site" }],
          },
          409,
        );
      }
      if (wire.url.endsWith("/api/targets")) {
        return wireJson({
          targets: afterPost ? [row({ target_id: "t-501", repo_id: 501, repo_name: "api" })] : [],
        });
      }
      if (wire.url.endsWith("/api/apps")) return appsWire();
      return installWire(wire);
    });
    try {
      await selectAll(view.win, view.click);
      await filter(view.win, "acme");
      const dialog = view.dialog();
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent ?? "").toContain(t("en", "targets.addDialog.platformFixed"));
      expect(repoOption(dialog, "acme/api")?.getAttribute("aria-selected")).toBe("true");
      expect(repoOption(dialog, "acme/api")?.hasAttribute("disabled")).toBe(true);
      expect(repoOption(dialog, "acme/web")?.getAttribute("aria-selected")).toBe("true");
      expect(repoOption(dialog, "acme/web")?.hasAttribute("disabled")).toBe(true);
      expect(dialog?.textContent ?? "").toContain(t("en", "targets.addDialog.alreadyAdded"));
      expect(repoOption(dialog, "acme/site")?.getAttribute("aria-selected")).toBe("true");
      expect(repoOption(dialog, "acme/site")?.hasAttribute("disabled")).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("a duplicate locked under one App stays selectable under another", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: proBoot }), (wire) => {
      if (wire.url.endsWith("/api/targets") && wire.method === "POST") {
        return wireJson(
          {
            error: "platform_app_required",
            created: [],
            duplicates: [{ repo_id: 502, owner: "acme", name: "web" }],
            refused: [{ repo_id: 501, owner: "acme", name: "api" }],
          },
          409,
        );
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/api/apps")) {
        return appsWirePayload([
          availableCard(),
          availableCard({ id: "bot-2", github_app_id: 9402, name: "Second App", slug: "second-app" }),
        ]);
      }
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([
          { repo_id: 501, owner: "acme", name: "api" },
          { repo_id: 502, owner: "acme", name: "web" },
        ]);
      }
      return wireJson({});
    });
    try {
      await selectAll(view.win, view.click);
      await filter(view.win, "acme");
      const submitted = view.dialog();
      expect(repoOption(submitted, "acme/web")?.getAttribute("aria-selected")).toBe("true");
      expect(repoOption(submitted, "acme/web")?.hasAttribute("disabled")).toBe(true);

      await view.pickApp("Second App");
      await filter(view.win, "acme");
      const switched = view.dialog();
      expect(repoOption(switched, "acme/web")?.getAttribute("aria-selected")).toBe("false");
      expect(repoOption(switched, "acme/web")?.hasAttribute("disabled")).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("a failed refresh still locks committed rows and says they were added", async () => {
    let afterPost = false;
    const view = await mountTargets(createElement(TargetsPage, { boot: proBoot }), (wire) => {
      if (wire.url.endsWith("/api/targets") && wire.method === "POST") {
        afterPost = true;
        return wireJson(
          {
            error: "platform_app_unavailable",
            created: [{ target_id: "t-new", repo_id: 501, repo_owner: "acme", repo_name: "api" }],
            duplicates: [],
            refused: [{ repo_id: 502, owner: "acme", name: "web" }],
          },
          409,
        );
      }
      if (wire.url.endsWith("/api/targets")) {
        return afterPost ? wireJson({ error: "boom" }, 500) : wireJson({ targets: [] });
      }
      if (wire.url.endsWith("/api/apps")) return appsWire();
      return installWire(wire);
    });
    try {
      await selectAll(view.win, view.click);
      await filter(view.win, "acme");
      const dialog = view.dialog();
      expect(dialog).not.toBeNull();
      expect(repoOption(dialog, "acme/api")?.getAttribute("aria-selected")).toBe("true");
      expect(repoOption(dialog, "acme/api")?.hasAttribute("disabled")).toBe(true);
      expect(dialog?.textContent ?? "").toContain(t("en", "targets.addDialog.alreadyAdded"));
      expect(dialog?.textContent ?? "").toContain(t("en", "targets.addDialog.platformUnavailable"));
      expect(repoOption(dialog, "acme/web")?.getAttribute("aria-selected")).toBe("true");
      expect(repoOption(dialog, "acme/web")?.hasAttribute("disabled")).toBe(false);
    } finally {
      await view.unmount();
    }
  });
});

const WIRE_KEYS = [
  "trigger_mode",
  "review_level",
  "check_min_score",
  "check_pass_verdicts",
  "review_drafts",
  "review_enabled",
] as const;

function targetPayload(
  follow: 0 | 1,
  overrides: {
    review_enabled?: 0 | 1;
    verdictsReadable?: boolean;
    review_drafts?: boolean;
    overrideFlags?: Partial<Record<(typeof WIRE_KEYS)[number], boolean>>;
  } = {},
) {
  const readable = overrides.verdictsReadable ?? true;
  const draftSwitch: 0 | 1 = overrides.review_drafts === false ? 0 : 1;
  return {
    target: {
      target_id: "t-1",
      repo_owner: "acme",
      repo_name: "api",
      app_name: "Acme Inspector",
      app_id: null,
      app_avatar_url: null,
      review_enabled: overrides.review_enabled ?? 1,
      follow_workspace_defaults: follow,
      review_drafts: draftSwitch,
    },
    effective: {
      trigger_mode: "every_push" as const,
      review_level: "deep" as const,
      check_min_score: 45,
      check_pass_verdicts: readable ? ["ship it"] : [],
      check_pass_verdicts_readable: readable,
      review_drafts: overrides.review_drafts ?? true,
      review_enabled: (overrides.review_enabled ?? 1) === 1,
    },
    defaults: {
      trigger_mode: "open" as const,
      review_level: "default" as const,
      check_min_score: 60,
      check_pass_verdicts: ["ship it", "blocked"],
      check_pass_verdicts_readable: true,
      review_drafts: true,
      review_enabled: true,
    },
    overrides: Object.fromEntries(
      WIRE_KEYS.map((key) => [key, overrides.overrideFlags?.[key] ?? follow === 0]),
    ) as Record<(typeof WIRE_KEYS)[number], boolean>,
  };
}

function renderSettingsTab(
  follow: 0 | 1,
  reviewEnabled: 0 | 1 = 1,
  verdictsReadable = true,
): string {
  return withLocation("/dashboard/acme/repos/t-1", () =>
    renderToStaticMarkup(
      createElement(TargetSettingsTab, {
        locale: "en",
        payload: targetPayload(follow, {
          review_enabled: reviewEnabled,
          verdictsReadable,
        }),
        onReload: async () => true,
      }),
    ),
  );
}

describe("target settings tab (static SSR)", () => {
  test("an inheriting target shows one current value per row with Inherited badges and no global follow or bound-app card", () => {
    const markup = renderSettingsTab(1);
    expect(markup).toContain("Every push");
    expect(markup).toContain("Deep — most thorough, slower");
    expect(markup).toContain("Min score 45");
    expect(markup.match(/data-slot="repo-config-row"/g)).toHaveLength(5);
    expect(markup.match(/data-state="inherited"/g)).toHaveLength(5);
    expect(markup).not.toContain(t("en", "targets.settings.restore"));
    expect(markup).not.toContain("Following the workspace defaults");
    expect(markup).not.toContain(t("en", "targets.connection.boundApp"));
    expect(markup).toContain('href="/dashboard/acme/repos/all?tab=settings"');
    // Closed rows render no editor inputs; only the per-row Edit buttons exist.
    expect(markup).not.toContain('type="number"');
  });

  test("an overridden row shows the Overridden badge beside its name and offers Restore inheritance", () => {
    const markup = renderSettingsTab(0);
    expect(markup.match(/data-state="overridden"/g)).toHaveLength(5);
    expect(markup.match(new RegExp(t("en", "targets.settings.overriddenBadge"), "g"))?.length).toBe(5);
    expect(markup.match(/aria-label="Restore inheritance: /g)).toHaveLength(5);
  });

  test("the pause value reflects review_enabled", () => {
    const paused = renderSettingsTab(0, 0);
    expect(paused).toContain('data-setting="paused" data-state="overridden"');
    expect(paused).toContain(t("en", "targets.settings.pausedHintOn"));
    const running = renderSettingsTab(0, 1);
    expect(running).toContain(t("en", "targets.settings.pausedHintOff"));
    // Repository scope keeps the repository wording; the shared surface does not.
    expect(running).toContain(t("en", "targets.settings.pausedDesc"));
  });

  test("an unreadable stored gate fails closed, locks gate edit/restore, and keeps admission writable", () => {
    const markup = renderSettingsTab(0, 1, false);
    expect(markup).toContain('data-setting="gate" data-state="unreadable"');
    expect(markup).toContain(t("en", "targets.settings.unreadableBannerTitle"));
    expect(markup).toContain(t("en", "targets.settings.unreadableValue"));
    expect(markup).toMatch(/<button(?=[^>]*aria-label="Edit: Review gate")(?=[^>]*disabled="")[^>]*>/);
    expect(markup).toMatch(/<button(?=[^>]*aria-label="Restore inheritance: Review gate")(?=[^>]*disabled="")[^>]*>/);
    expect(markup).not.toContain('type="number"');
    expect(markup).not.toMatch(/<button(?=[^>]*aria-label="Edit: Review draft pull requests")(?=[^>]*disabled="")[^>]*>/);
  });
});

async function mountDetail(
  respond: (wire: Wire) => Response | Promise<Response>,
  options: { path?: string; targetId?: string; boot?: SpaBoot } = {},
) {
  const targetId = options.targetId ?? "t-1";
  const boot = options.boot ?? BOOT;
  const { win, cleanup } = installDom(
    `http://localhost${options.path ?? `/dashboard/acme/repos/${targetId}`}`,
  );
  const realFetch = globalThis.fetch;
  const sent: Wire[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const wire: Wire = {
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : null,
    };
    sent.push(wire);
    return await respond(wire);
  }) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const settle = async () => {
    for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
  };
  await act(async () => root.render(createElement(TargetDetailPage, { boot, targetId })));
  await settle();
  return {
    win,
    sent,
    rerender: async (next: string) => {
      await act(async () => root.render(createElement(TargetDetailPage, { boot, targetId: next })));
      await settle();
    },
    tabs: () => [...win.document.querySelectorAll('[role="tab"]')].map((node) => node.textContent),
    activeTab: () => win.document.querySelector('[role="tab"][data-state="active"]')?.textContent,
    text: () => container.textContent ?? "",
    unmount: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

describe("repository detail page (mounted)", () => {
  test("the page-level line tab bar keeps the spacing-4 gap to its content", async () => {
    const view = await mountDetail(
      (wire) => (wire.url.endsWith("/api/targets/t-1") ? wireJson(targetPayload(0)) : wireJson({}, 500)),
      { path: "/dashboard/acme/repos/t-1?tab=settings" },
    );
    try {
      const root = view.win.document.querySelector('[data-slot="tabs"]');
      expect(root?.className).toContain("gap-(--spacing-4)");
    } finally {
      await view.unmount();
    }
  });

  test("repository detail line tab strip is horizontally scrollable with a narrow-viewport scroll cue", async () => {
    const view = await mountDetail(
      (wire) => (wire.url.endsWith("/api/targets/t-1") ? wireJson(targetPayload(0)) : wireJson({}, 500)),
    );
    try {
      const list = view.win.document.querySelector('[data-slot="tabs-list"]')!;
      expect(list.className).toContain("overflow-x-auto");
      expect(list.className).toContain("min-w-0");
      expect(list.querySelectorAll('[role="tab"]')).toHaveLength(4);
      const cue = list.parentElement?.querySelector(":scope > [data-slot='tabs-scroll-cue']") ?? null;
      expect(cue).not.toBeNull();
      expect(cue!.getAttribute("aria-hidden")).toBe("true");
      expect(cue!.className).toContain("to-(--surface-page)");
      expect(cue!.className).toContain("sm:hidden");
    } finally {
      await view.unmount();
    }
  });

  test("the draft switch saves only review_drafts from the inline editor on an explicit target", async () => {
    let draftOn = true;
    const view = await mountDetail(
      (wire) => {
        if (wire.method === "POST") {
          expect(JSON.parse(wire.body ?? "null")).toEqual({ review_drafts: false });
          expect(wire.url).toBe("/dashboard/acme/api/targets/t-1");
          draftOn = false;
          return wireJson(targetPayload(0, { review_drafts: false }));
        }
        return wire.url.endsWith("/api/targets/t-1")
          ? wireJson(targetPayload(0, { review_drafts: draftOn }))
          : wireJson({}, 500);
      },
      { path: "/dashboard/acme/repos/t-1?tab=settings" },
    );
    const row = () =>
      view.win.document.querySelector('[data-slot="repo-config-row"][data-setting="drafts"]');
    const draftSwitch = (): HTMLInputElement | null =>
      row()?.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement | null;
    try {
      expect(row()?.getAttribute("data-state")).toBe("overridden");
      await press(view.win, row()?.querySelector('button[aria-label^="Edit:"]') as unknown as Element);
      expect(draftSwitch()?.checked).toBe(true);

      await press(view.win, draftSwitch() as unknown as Element);
      const saveButton = [...row()!.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "common.save"),
      );
      await press(view.win, saveButton as unknown as Element);
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});

      expect(view.sent.filter((wire) => wire.method === "POST")).toHaveLength(1);
      expect(view.win.document.querySelector('[data-slot="repo-config-editor"]')).toBeNull();
      expect(row()?.textContent).toContain(t("en", "targets.settings.switchOff"));
    } finally {
      await view.unmount();
    }
  });

  test("bare repository URL opens Pull requests first; Review configuration renders the loaded settings rows", async () => {
    const view = await mountDetail((wire) =>
      wire.url.endsWith("/api/targets/t-1")
        ? wireJson(targetPayload(1))
        : wire.url.includes("/api/pull-requests")
          ? wireJson({ pull_requests: [], repos: [] })
          : wireJson({}, 500),
    );
    try {
      expect(view.tabs()).toEqual([
        t("en", "targets.tabPullRequests"),
        t("en", "targets.tabInsights"),
        t("en", "targets.settings.heading"),
        t("en", "targets.connection.heading"),
      ]);
      expect(view.activeTab()).toBe(t("en", "targets.tabPullRequests"));
      expect(view.win.location.search).toBe("");

      const settingsTab = [...view.win.document.querySelectorAll('[role="tab"]')].find(
        (node) => node.textContent === t("en", "targets.settings.heading"),
      );
      await press(view.win, settingsTab as unknown as Element);
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(view.win.location.search).toBe("?tab=settings");
      expect(view.text()).toContain("Every push");
      expect(view.text()).toContain("Min score 45");
    } finally {
      await view.unmount();
    }
  });

  test("explicit ?tab=settings deep link opens Review configuration directly", async () => {
    const view = await mountDetail(
      (wire) => (wire.url.endsWith("/api/targets/t-1") ? wireJson(targetPayload(1)) : wireJson({}, 500)),
      { path: "/dashboard/acme/repos/t-1?tab=settings" },
    );
    try {
      expect(view.activeTab()).toBe(t("en", "targets.settings.heading"));
      expect(view.text()).toContain("Min score 45");
    } finally {
      await view.unmount();
    }
  });

  test("a member's bare repository URL keeps Pull requests default and turns the list 403 into a link to Review configuration", async () => {
    const memberBoot: SpaBoot = {
      ...BOOT,
      memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }],
    };
    const view = await mountDetail(
      (wire) => {
        if (wire.url.endsWith("/api/targets/t-1")) return wireJson(targetPayload(1));
        if (wire.url.includes("/pull-requests")) return wireJson({ error: "forbidden" }, 403);
        return wireJson({}, 500);
      },
      { boot: memberBoot },
    );
    const scope = globalThis as unknown as Record<string, unknown>;
    const prevPopState = scope.PopStateEvent;
    scope.PopStateEvent = view.win.PopStateEvent;
    try {
      expect(view.activeTab()).toBe(t("en", "targets.tabPullRequests"));
      expect(view.win.location.search).toBe("");
      expect(view.text()).toContain(t("en", "pullRequests.forbiddenTitle"));
      expect(view.text()).toContain(t("en", "pullRequests.forbiddenDescription"));
      expect(view.text()).not.toContain(t("en", "common.loadFailed"));
      expect(view.text()).not.toContain(t("en", "common.retry"));

      const link = [...view.win.document.querySelectorAll('[data-slot="empty-state"] a')].find(
        (node) => node.textContent === t("en", "pullRequests.openReviewConfig"),
      ) as unknown as Element | undefined;
      expect(link?.getAttribute("href")).toBe("/dashboard/acme/repos/t-1?tab=settings");
      await press(view.win, link);
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});

      expect(view.win.location.search).toBe("?tab=settings");
      expect(view.activeTab()).toBe(t("en", "targets.settings.heading"));
      expect(view.text()).toContain(t("en", "targets.settings.readOnlyNotice"));
    } finally {
      if (prevPopState === undefined) delete scope.PopStateEvent;
      else scope.PopStateEvent = prevPopState;
      await view.unmount();
    }
  });

  test("a read for the target the operator left cannot paint over the one now open", async () => {
    let releaseStale: () => void = () => {};
    const staleRead = new Promise<Response>((resolve) => {
      releaseStale = () => resolve(wireJson(targetPayload(1)));
    });
    const view = await mountDetail((wire) =>
      wire.url.endsWith("/api/targets/t-1") ? staleRead : wireJson(workspaceDefaults()),
    );
    try {
      await view.rerender("all");
      expect(view.text()).toContain(t("en", "targets.allRepositories"));

      releaseStale();
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(view.text()).toContain(t("en", "targets.allRepositories"));
      expect(view.text()).not.toContain("acme/api");
    } finally {
      await view.unmount();
    }
  });

  test("a 404 payload renders the not-found face with the way back to the list", async () => {
    const view = await mountDetail(() => wireJson({ error: "unknown target" }, 404));
    try {
      expect(view.text()).toContain(t("en", "common.error.notFoundTitle"));
      expect(view.text()).not.toContain(t("en", "common.retry"));
      expect(view.win.document.querySelector("a")?.getAttribute("href")).toBe("/dashboard/acme/repos");
    } finally {
      await view.unmount();
    }
  });
});

describe("repository review configuration rows (mounted)", () => {
  const rowBy = (win: DomWindow, setting: string) =>
    win.document.querySelector(`[data-slot="repo-config-row"][data-setting="${setting}"]`);
  const editButton = (win: DomWindow, setting: string) =>
    rowBy(win, setting)?.querySelector('button[aria-label^="Edit:"]') as unknown as Element | null | undefined;
  const restoreButton = (win: DomWindow, setting: string) =>
    rowBy(win, setting)?.querySelector('button[aria-label^="Restore inheritance:"]') as unknown as Element | null | undefined;
  const editorButton = (win: DomWindow, label: string): Element | undefined =>
    [...(win.document.querySelector('[data-slot="repo-config-editor"]')?.querySelectorAll("button") ?? [])].find(
      (node) => node.textContent === label,
    ) as unknown as Element | undefined;
  const fillInput = async (win: DomWindow, input: Element, value: string) => {
    const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    });
  };
  const posts = (view: { sent: Wire[] }) => view.sent.filter((wire) => wire.method === "POST");

  test("inline trigger edit saves only trigger_mode, closes in place, and restores focus; Escape cancels without saving", async () => {
    let mode = "every_push";
    let triggerOverridden = false;
    const view = await mountDetail(
      (wire) => {
        if (wire.method === "POST") {
          mode = JSON.parse(wire.body ?? "{}").trigger_mode;
          triggerOverridden = true;
          return wireJson(targetPayload(1));
        }
        const base = targetPayload(1);
        return wire.url.endsWith("/api/targets/t-1")
          ? wireJson({
              ...base,
              effective: { ...base.effective, trigger_mode: mode },
              overrides: { ...base.overrides, trigger_mode: triggerOverridden },
            })
          : wireJson({}, 500);
      },
      { path: "/dashboard/acme/repos/t-1?tab=settings" },
    );
    try {
      const edit = editButton(view.win, "trigger")!;
      await press(view.win, edit);
      const editor = view.win.document.querySelector('[data-slot="repo-config-editor"][data-setting="trigger"]');
      expect(editor).not.toBeNull();
      expect(editor?.contains(view.win.document.activeElement)).toBe(true);

      const manual = [...editor!.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "settings.triggerModeManual"),
      );
      await press(view.win, manual as unknown as Element);
      await press(view.win, editorButton(view.win, t("en", "common.save")) as unknown as Element);
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});

      expect(posts(view).map((wire) => JSON.parse(wire.body ?? "null"))).toEqual([{ trigger_mode: "manual" }]);
      expect(rowBy(view.win, "trigger")?.getAttribute("data-state")).toBe("overridden");
      expect((view.win.document.activeElement as unknown) === editButton(view.win, "trigger")).toBe(true);

      await press(view.win, editButton(view.win, "trigger"));
      await act(async () => {
        view.win.document.querySelector('[data-slot="repo-config-editor"]')?.dispatchEvent(
          new view.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      });
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(view.win.document.querySelector('[data-slot="repo-config-editor"]')).toBeNull();
      expect((view.win.document.activeElement as unknown) === editButton(view.win, "trigger")).toBe(true);
      expect(posts(view)).toHaveLength(1);
    } finally {
      await view.unmount();
    }
  });

  test("gate editor rejects out-of-range scores inline, warns on empty verdicts, and saves score plus verdicts together", async () => {
    const view = await mountDetail(
      (wire) =>
        wire.url.endsWith("/api/targets/t-1") ? wireJson(targetPayload(1)) : wireJson({}, 500),
      { path: "/dashboard/acme/repos/t-1?tab=settings" },
    );
    try {
      await press(view.win, editButton(view.win, "gate"));
      const score = view.win.document.querySelector('[data-slot="repo-config-editor"] input[type="number"]') as unknown as HTMLInputElement;
      await fillInput(view.win, score, "120");
      await press(view.win, editorButton(view.win, t("en", "common.save")));
      expect(posts(view)).toHaveLength(0);
      expect(view.win.document.querySelector('[data-slot="repo-config-editor"] [role="alert"]')?.textContent).toBe(
        t("en", "targets.settings.scoreError"),
      );
      expect((view.win.document.activeElement as unknown) === score).toBe(true);

      const verdictBoxes = [
        ...view.win.document.querySelectorAll('[data-slot="repo-config-editor"] input[type="checkbox"]'),
      ] as unknown as Element[];
      // targetPayload starts with only "ship it" checked; unchecking it leaves zero verdicts.
      await press(view.win, verdictBoxes[0]);
      expect(view.win.document.querySelector('[data-slot="repo-config-editor"] [role="status"]')?.textContent).toBe(
        t("en", "settings.reviewGateFailClosed"),
      );

      await fillInput(view.win, score, "90");
      await press(view.win, verdictBoxes[0]);
      await press(view.win, editorButton(view.win, t("en", "common.save")));
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(JSON.parse(posts(view)[0]?.body ?? "null")).toEqual({
        check_min_score: 90,
        check_pass_verdicts: ["ship it"],
      });
    } finally {
      await view.unmount();
    }
  });

  test("per-item restore sends exact wire keys for the gate pair and a single policy field without touching siblings", async () => {
    const partial = targetPayload(1, {
      overrideFlags: { trigger_mode: true, check_min_score: true, check_pass_verdicts: true },
    });
    const restored: string[][] = [];
    let currentOverrides = { ...partial.overrides };
    const view = await mountDetail(
      (wire) => {
        if (wire.method === "POST") {
          const keys = JSON.parse(wire.body ?? "{}").restore as string[];
          restored.push(keys);
          currentOverrides = Object.fromEntries(
            WIRE_KEYS.map((key) => [key, !keys.includes(key) && currentOverrides[key]]),
          ) as typeof currentOverrides;
          return wireJson({ ...partial, overrides: currentOverrides });
        }
        return wire.url.endsWith("/api/targets/t-1")
          ? wireJson({ ...partial, overrides: currentOverrides })
          : wireJson({}, 500);
      },
      { path: "/dashboard/acme/repos/t-1?tab=settings" },
    );
    try {
      expect(restoreButton(view.win, "drafts")).toBeNull();
      await press(view.win, restoreButton(view.win, "gate"));
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(rowBy(view.win, "gate")?.getAttribute("data-state")).toBe("inherited");
      expect(rowBy(view.win, "trigger")?.getAttribute("data-state")).toBe("overridden");

      await press(view.win, restoreButton(view.win, "trigger"));
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(restored).toEqual([
        ["check_min_score", "check_pass_verdicts"],
        ["trigger_mode"],
      ]);
      expect(view.text()).toContain("5 inherited · 0 overridden");
    } finally {
      await view.unmount();
    }
  });

  test("a legacy NULL depth shows the operator default, disables Save until touched, and saves touched Quick and Deep", async () => {
    const base = {
      ...targetPayload(1, { overrideFlags: { review_level: true } }),
      defaults: { ...targetPayload(1).defaults, review_level: "deep" as const },
    };
    let currentLevel: "deep" | null = null;
    const view = await mountDetail(
      (wire) => {
        if (wire.method === "POST") {
          const body = JSON.parse(wire.body ?? "null");
          if (body.restore) {
            currentLevel = "deep";
            return wireJson({
              ...base,
              effective: { ...base.effective, review_level: "deep" },
              overrides: { ...base.overrides, review_level: false },
            });
          }
          return wireJson(base);
        }
        return wire.url.endsWith("/api/targets/t-1")
          ? wireJson({
              ...base,
              effective: { ...base.effective, review_level: currentLevel },
              overrides: { ...base.overrides, review_level: currentLevel === null },
            })
          : wireJson({}, 500);
      },
      { path: "/dashboard/acme/repos/t-1?tab=settings" },
    );
    try {
      const row = () => rowBy(view.win, "depth");
      const editor = () => view.win.document.querySelector('[data-slot="repo-config-editor"][data-setting="depth"]');
      const saveButton = () =>
        editorButton(view.win, t("en", "common.save")) as unknown as HTMLButtonElement;
      const depthOptions = () => [...view.win.document.querySelectorAll('[role="option"]')];

      expect(row()?.getAttribute("data-state")).toBe("overridden");
      expect(row()?.textContent).toContain(t("en", "targets.settings.depthOperatorDefault"));
      expect(row()?.textContent).toContain(t("en", "targets.settings.depthOperatorDefaultHint"));
      expect(row()?.textContent).not.toContain("Standard — balanced depth (recommended)");

      await press(view.win, editButton(view.win, "depth"));
      expect(editor()?.textContent).toContain(t("en", "targets.settings.depthOperatorDefaultHint"));
      expect(saveButton().disabled).toBe(true);
      await press(view.win, saveButton());
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(posts(view)).toHaveLength(0);
      expect(editor()).not.toBeNull();

      const trigger = editor()?.querySelector('[role="combobox"]') as unknown as Element | null;
      expect(trigger?.textContent).toContain(t("en", "targets.settings.depthOperatorDefault"));
      expect(trigger?.textContent).not.toContain("Standard — balanced depth (recommended)");
      await press(view.win, trigger);
      expect(depthOptions().map((node) => node.textContent)).toEqual([
        "Quick — fast, single-pass review",
        "Standard — balanced depth (recommended)",
        "Deep — most thorough, slower",
      ]);
      await press(
        view.win,
        depthOptions().find((node) => node.textContent?.startsWith("Quick")) as unknown as Element | undefined,
      );
      expect(saveButton().disabled).toBe(false);

      await press(view.win, saveButton());
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(JSON.parse(posts(view)[0]?.body ?? "null")).toEqual({ review_level: "quick" });

      await press(view.win, editButton(view.win, "depth"));
      await press(view.win, editor()?.querySelector('[role="combobox"]') as unknown as Element);
      await press(
        view.win,
        depthOptions().find((node) => node.textContent?.startsWith("Deep")) as unknown as Element | undefined,
      );
      await press(view.win, saveButton());
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(JSON.parse(posts(view)[1]?.body ?? "null")).toEqual({ review_level: "deep" });

      await press(view.win, restoreButton(view.win, "depth"));
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(JSON.parse(posts(view)[2]?.body ?? "null")).toEqual({ restore: ["review_level"] });
      expect(row()?.getAttribute("data-state")).toBe("inherited");
      expect(row()?.textContent).toContain("Deep — most thorough, slower");
    } finally {
      await view.unmount();
    }
  });

  test("a legacy NULL depth offers Standard directly, and that save writes the concrete level", async () => {
    const base = targetPayload(1, { overrideFlags: { review_level: true } });
    const view = await mountDetail(
      (wire) => {
        if (wire.method === "POST") return wireJson(base);
        return wire.url.endsWith("/api/targets/t-1")
          ? wireJson({ ...base, effective: { ...base.effective, review_level: null } })
          : wireJson({}, 500);
      },
      { path: "/dashboard/acme/repos/t-1?tab=settings" },
    );
    try {
      await press(view.win, editButton(view.win, "depth"));
      const editor = () => view.win.document.querySelector('[data-slot="repo-config-editor"][data-setting="depth"]');
      const saveButton = () =>
        editorButton(view.win, t("en", "common.save")) as unknown as HTMLButtonElement;
      const direct = editor()?.querySelector('[data-slot="depth-use-standard"]') as unknown as Element | null;
      expect(direct?.textContent).toBe("Standard — balanced depth (recommended)");
      expect(saveButton().disabled).toBe(true);

      await press(view.win, direct);
      expect(saveButton().disabled).toBe(false);
      expect(editor()?.querySelector('[data-slot="depth-use-standard"]')).toBeNull();

      await press(view.win, saveButton());
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(JSON.parse(posts(view)[0]?.body ?? "null")).toEqual({ review_level: "default" });
    } finally {
      await view.unmount();
    }
  });

  test("depth inline editor saves the picked review_level through the house Select", async () => {
    const view = await mountDetail(
      (wire) => (wire.url.endsWith("/api/targets/t-1") ? wireJson(targetPayload(1)) : wireJson({}, 500)),
      { path: "/dashboard/acme/repos/t-1?tab=settings" },
    );
    try {
      await press(view.win, editButton(view.win, "depth"));
      await press(view.win, view.win.document.querySelector('[data-slot="repo-config-editor"] [role="combobox"]') as unknown as Element);
      const quick = [...view.win.document.querySelectorAll('[role="option"]')].find((node) =>
        node.textContent?.startsWith(t("en", "settings.reviewDepthQuick")),
      );
      await press(view.win, quick as unknown as Element);
      await press(view.win, editorButton(view.win, t("en", "common.save")) as unknown as Element);
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(JSON.parse(posts(view)[0]?.body ?? "null")).toEqual({ review_level: "quick" });
    } finally {
      await view.unmount();
    }
  });

  test("a refused save keeps the inline editor open with its draft and shows the server error", async () => {
    const view = await mountDetail(
      (wire) =>
        wire.method === "POST"
          ? wireJson({ error: "review_gate_unreadable" }, 400)
          : wire.url.endsWith("/api/targets/t-1")
            ? wireJson(targetPayload(1))
            : wireJson({}, 500),
      { path: "/dashboard/acme/repos/t-1?tab=settings" },
    );
    try {
      await press(view.win, editButton(view.win, "gate"));
      const score = view.win.document.querySelector('[data-slot="repo-config-editor"] input[type="number"]') as unknown as HTMLInputElement;
      await fillInput(view.win, score, "88");
      await press(view.win, editorButton(view.win, t("en", "common.save")));
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(view.win.document.querySelector('[data-slot="repo-config-editor"]')).not.toBeNull();
      expect(score.value).toBe("88");
      expect(view.win.document.querySelector('[data-slot="repo-config-editor"] [role="alert"]')?.textContent).toBe(
        t("en", "common.saveFailed"),
      );
    } finally {
      await view.unmount();
    }
  });

  test("a workspace member sees the read-only notice and disabled row actions with zero writes", async () => {
    const member = {
      ...BOOT,
      memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "member" as const, plan: "Free", planId: "free" }],
    };
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/repos/t-1?tab=settings");
    const realFetch = globalThis.fetch;
    const sent: Wire[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      sent.push({ url: String(input), method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null });
      return wireJson(targetPayload(0));
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(TargetDetailPage, { boot: member, targetId: "t-1" })));
    for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
    try {
      expect(container.textContent).toContain(t("en", "targets.settings.readOnlyNotice"));
      const buttons = [...container.querySelectorAll('[data-slot="repo-config-row"] button')];
      expect(buttons.length).toBe(10);
      expect(buttons.every((button) => (button as unknown as { disabled: boolean }).disabled)).toBe(true);
      expect(sent.filter((wire) => wire.method === "POST")).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});

const workspaceDefaults = (overrides: Record<string, unknown> = {}) => ({
  defaults: {
    trigger_mode: "open" as const,
    review_level: "default" as const,
    check_min_score: 60,
    check_pass_verdicts: ["ship it", "blocked"],
    check_pass_verdicts_readable: true,
    review_drafts: true,
    review_enabled: true,
    ...overrides,
  },
  target_count: 3,
});

describe("all-repositories detail (mounted)", () => {
  test("renders the shared five-card settings without inheritance presentation, plus the workspace tabs and live count", async () => {
    const view = await mountDetail(
      (wire) => (wire.url.endsWith("/api/targets/all") ? wireJson(workspaceDefaults()) : wireJson({}, 500)),
      { path: "/dashboard/acme/repos/all?tab=settings", targetId: "all" },
    );
    try {
      expect(view.text()).toContain(t("en", "targets.allRepositories"));
      expect(view.text()).toContain(t("en", "targets.repositoryCountMany", { count: 3 }));
      expect(view.tabs()).toEqual([
        t("en", "targets.tabPullRequests"),
        t("en", "targets.tabInsights"),
        t("en", "targets.settings.heading"),
      ]);
      expect(view.tabs()).not.toContain(t("en", "targets.connection.heading"));
      const rows = [...view.win.document.querySelectorAll('[data-slot="repo-config-row"]')];
      expect(rows.map((row) => row.getAttribute("data-setting"))).toEqual([
        "trigger",
        "depth",
        "gate",
        "drafts",
        "paused",
      ]);
      expect(view.text()).toContain(t("en", "settings.triggerModeOpen"));
      expect(view.text()).toContain(t("en", "settings.pauseReviews"));
      expect(view.text()).toContain(t("en", "settings.reviewDrafts"));
      expect(view.text()).toContain("Standard — balanced depth (recommended)");
      expect(view.text()).toContain(t("en", "targets.settings.gateScoreValue", { score: 60 }));
      expect(view.text()).not.toContain("Follow workspace defaults");
      expect(view.text()).not.toContain(t("en", "targets.settings.inheritedBadge"));
      expect(view.text()).not.toContain(t("en", "targets.settings.overriddenBadge"));
      expect(view.text()).not.toContain(t("en", "targets.settings.restore"));
      expect(view.win.document.querySelector('[data-state="inherited"]')).toBeNull();
      expect(view.win.document.querySelector('[data-state="overridden"]')).toBeNull();
      expect(rows.every((row) => !row.className.includes("tone-warn-solid"))).toBe(true);

      expect(view.win.document.querySelector('input[type="number"]')).toBeNull();
      await press(view.win, rows[2]?.querySelector('button[aria-label^="Edit:"]') as unknown as Element);
      const score = view.win.document.querySelector(
        '[data-slot="repo-config-editor"] input[type="number"]',
      ) as unknown as HTMLInputElement | null;
      expect(score?.value).toBe("60");
      expect(score?.disabled).toBe(false);
      expect(view.text()).not.toContain(t("en", "targets.settings.editHintInherited"));
      expect(view.text()).not.toContain(t("en", "targets.settings.editHintOverridden"));
    } finally {
      await view.unmount();
    }
  });

  test("a member's bare All repositories route turns the list 403 into a link to shared Review configuration", async () => {
    const memberBoot: SpaBoot = {
      ...BOOT,
      memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }],
    };
    const view = await mountDetail(
      (wire) => {
        if (wire.url.endsWith("/api/targets/all")) return wireJson(workspaceDefaults());
        if (wire.url.endsWith("/api/pull-requests")) return wireJson({ error: "forbidden" }, 403);
        return wireJson({}, 500);
      },
      { path: "/dashboard/acme/repos/all", targetId: "all", boot: memberBoot },
    );
    const scope = globalThis as unknown as Record<string, unknown>;
    const prevPopState = scope.PopStateEvent;
    scope.PopStateEvent = view.win.PopStateEvent;
    try {
      expect(view.activeTab()).toBe(t("en", "targets.tabPullRequests"));
      expect(view.text()).toContain(t("en", "pullRequests.forbiddenTitle"));
      expect(view.text()).not.toContain(t("en", "common.retry"));
      const link = [...view.win.document.querySelectorAll('[data-slot="empty-state"] a')].find(
        (node) => node.textContent === t("en", "pullRequests.openReviewConfig"),
      ) as unknown as Element | undefined;
      expect(link?.getAttribute("href")).toBe("/dashboard/acme/repos/all?tab=settings");
      await press(view.win, link);
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(view.activeTab()).toBe(t("en", "targets.settings.heading"));
      const editButtons = [
        ...view.win.document.querySelectorAll('[data-slot="repo-config-row"] button[aria-label^="Edit:"]'),
      ] as unknown as HTMLButtonElement[];
      expect(editButtons).toHaveLength(5);
      expect(editButtons.every((button) => button.disabled)).toBe(true);
    } finally {
      if (prevPopState === undefined) delete scope.PopStateEvent;
      else scope.PopStateEvent = prevPopState;
      await view.unmount();
    }
  });

  test("a non-manager gets the same defaults read-only", async () => {
    const member = {
      ...BOOT,
      memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "member" as const, plan: "Free", planId: "free" }],
    };
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/repos/all?tab=settings");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => wireJson(workspaceDefaults())) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async () => {
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
    };
    await act(async () =>
      root.render(createElement(TargetDetailPage, { boot: member, targetId: "all" })),
    );
    await settle();
    try {
      const editButtons = [
        ...win.document.querySelectorAll('[data-slot="repo-config-row"] button[aria-label^="Edit:"]'),
      ] as unknown as HTMLButtonElement[];
      expect(editButtons).toHaveLength(5);
      expect(editButtons.every((button) => button.disabled)).toBe(true);
      for (const button of editButtons) await press(win, button as unknown as Element);
      expect(win.document.querySelector('[data-slot="repo-config-editor"]')).toBeNull();
      expect(win.document.querySelector('[data-state="inherited"]')).toBeNull();
      expect(win.document.querySelector('[data-state="overridden"]')).toBeNull();
      expect(container.textContent).not.toContain(t("en", "targets.settings.restore"));
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("a card edit posts the picked field to the defaults route, reloads, and closes the editor", async () => {
    let mode = "open";
    const view = await mountDetail(
      (wire) => {
        if (wire.method === "POST") {
          expect(wire.url).toBe("/dashboard/acme/api/targets/defaults");
          expect(JSON.parse(wire.body ?? "null")).toEqual({ trigger_mode: "manual" });
          mode = "manual";
          return wireJson({ defaults: workspaceDefaults().defaults });
        }
        return wire.url.endsWith("/api/targets/all")
          ? wireJson(workspaceDefaults({ trigger_mode: mode }))
          : wireJson({}, 500);
      },
      { path: "/dashboard/acme/repos/all?tab=settings", targetId: "all" },
    );
    try {
      const row = () =>
        view.win.document.querySelector('[data-slot="repo-config-row"][data-setting="trigger"]');
      const edit = () => row()?.querySelector('button[aria-label^="Edit:"]') as unknown as Element | undefined;
      const editor = () => view.win.document.querySelector('[data-slot="repo-config-editor"]');
      await press(view.win, edit());
      const manual = [...(editor()?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent === t("en", "settings.triggerModeManual"),
      );
      await press(view.win, manual as unknown as Element);
      const save = [...(editor()?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent === t("en", "common.save"),
      );
      await press(view.win, save as unknown as Element);
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});

      expect(view.sent.filter((wire) => wire.method === "POST")).toHaveLength(1);
      expect(view.sent.filter((wire) => wire.url.endsWith("/api/targets/all"))).toHaveLength(2);
      expect(editor()).toBeNull();
      expect(row()?.textContent).toContain(t("en", "settings.triggerModeManual"));
      expect(row()?.getAttribute("data-state")).toBe("shared");
      expect(view.win.document.activeElement as unknown).toBe(edit());
    } finally {
      await view.unmount();
    }
  });

  test("shared gate edit validates inline, keeps a refused draft open, and cancel restores focus without a second write", async () => {
    const view = await mountDetail(
      (wire) =>
        wire.method === "POST"
          ? wireJson({ error: "review_gate_unreadable" }, 400)
          : wire.url.endsWith("/api/targets/all")
            ? wireJson(workspaceDefaults())
            : wireJson({}, 500),
      { path: "/dashboard/acme/repos/all?tab=settings", targetId: "all" },
    );
    const editor = () => view.win.document.querySelector('[data-slot="repo-config-editor"]');
    const editorButton = (label: string) =>
      [...(editor()?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent === label,
      ) as unknown as Element | undefined;
    const fillScore = async (value: string) => {
      const input = editor()?.querySelector('input[type="number"]') as unknown as HTMLInputElement;
      const setValue = Object.getOwnPropertyDescriptor(view.win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(input, value);
        input.dispatchEvent(new view.win.Event("input", { bubbles: true }) as unknown as Event);
      });
    };
    try {
      const edit = view.win.document.querySelector(
        '[data-slot="repo-config-row"][data-setting="gate"] button[aria-label^="Edit:"]',
      ) as unknown as Element;
      await press(view.win, edit);
      expect(editor()?.textContent).not.toContain(t("en", "targets.settings.editHintInherited"));

      await fillScore("120");
      await press(view.win, editorButton(t("en", "common.save")));
      expect(view.sent.filter((wire) => wire.method === "POST")).toHaveLength(0);
      expect(editor()?.querySelector('[role="alert"]')?.textContent).toBe(t("en", "targets.settings.scoreError"));

      await fillScore("75");
      await press(view.win, editorButton(t("en", "common.save")));
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(view.sent.filter((wire) => wire.method === "POST")).toHaveLength(1);
      expect(JSON.parse(view.sent.find((wire) => wire.method === "POST")?.body ?? "null")).toEqual({
        check_min_score: 75,
        check_pass_verdicts: ["ship it", "blocked"],
      });
      expect(editor()).not.toBeNull();
      expect((editor()?.querySelector('input[type="number"]') as unknown as HTMLInputElement).value).toBe("75");
      expect(editor()?.querySelector('[role="alert"]')?.textContent).toBe(t("en", "common.saveFailed"));

      await press(view.win, editorButton(t("en", "common.cancel")));
      expect(editor()).toBeNull();
      expect(view.win.document.activeElement as unknown).toBe(edit);
      expect(view.sent.filter((wire) => wire.method === "POST")).toHaveLength(1);
    } finally {
      await view.unmount();
    }
  });

  test("an unreadable shared gate locks its row edit without rendering a score editor or restore action", async () => {
    const view = await mountDetail(
      (wire) =>
        wire.url.endsWith("/api/targets/all")
          ? wireJson(workspaceDefaults({ check_pass_verdicts_readable: false, check_pass_verdicts: [] }))
          : wireJson({}, 500),
      { path: "/dashboard/acme/repos/all?tab=settings", targetId: "all" },
    );
    try {
      const gate = view.win.document.querySelector('[data-slot="repo-config-row"][data-setting="gate"]');
      expect(gate?.getAttribute("data-state")).toBe("unreadable");
      const edit = gate?.querySelector('button[aria-label^="Edit:"]') as unknown as HTMLButtonElement;
      expect(edit.disabled).toBe(true);
      expect(view.win.document.querySelector('input[type="number"]')).toBeNull();
      expect(gate?.querySelector('button[aria-label^="Restore"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("?tab=insights opens the insights tab, and picking a tab writes it to the address", async () => {
    const view = await mountDetail(
      (wire) => (wire.url.endsWith("/api/targets/all") ? wireJson(workspaceDefaults()) : wireJson({}, 500)),
      { path: "/dashboard/acme/repos/all?tab=insights", targetId: "all" },
    );
    try {
      expect(view.activeTab()).toBe(t("en", "targets.tabInsights"));
      const prs = [...view.win.document.querySelectorAll('[role="tab"]')].find(
        (node) => node.textContent === t("en", "targets.tabPullRequests"),
      );
      await act(async () => {
        prs?.dispatchEvent(
          new view.win.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }),
        );
        prs?.dispatchEvent(
          new view.win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      await act(async () => {});
      // Pull requests is the default tab, so selecting it clears the query param.
      expect(view.win.location.search).toBe("");
    } finally {
      await view.unmount();
    }
  });
});

describe("repository detail tab activation", () => {
  test("the hidden data tabs are not mounted, and a visited tab stays mounted", async () => {
    const view = await mountDetail(
      (wire) => {
        if (wire.url.endsWith("/api/targets/all")) return wireJson(workspaceDefaults());
        if (wire.url.includes("/api/pull-requests")) return wireJson({ pull_requests: [], repos: [] });
        if (wire.url.includes("/api/insights")) return wireJson({}, 500);
        return wireJson({}, 500);
      },
      { path: "/dashboard/acme/repos/all?tab=settings", targetId: "all" },
    );
    const reads = (needle: string) => view.sent.filter((wire) => wire.url.includes(needle)).length;
    const tab = (label: string) =>
      [...view.win.document.querySelectorAll('[role="tab"]')].find(
        (node) => node.textContent === label,
      );
    const open = async (label: string) => {
      const node = tab(label);
      await act(async () => {
        node?.dispatchEvent(new view.win.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
        node?.dispatchEvent(new view.win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
    };
    try {
      // Opening the settings face runs neither hidden tab's reads.
      expect(reads("/api/insights")).toBe(0);
      expect(reads("/api/pull-requests")).toBe(0);

      await open(t("en", "targets.tabInsights"));
      const insightsReads = reads("/api/insights");
      expect(insightsReads).toBeGreaterThan(0);

      await open(t("en", "targets.tabPullRequests"));
      expect(reads("/api/pull-requests")).toBeGreaterThan(0);

      await open(t("en", "targets.settings.heading"));
      await open(t("en", "targets.tabInsights"));
      // Keep-alive: returning to a visited tab reads nothing again.
      expect(reads("/api/insights")).toBe(insightsReads);
    } finally {
      await view.unmount();
    }
  });
});

describe("repository detail tab URL state", () => {
  test("parse and format round-trip, and the bare path is the pull-requests tab", () => {
    expect(parseTargetDetailTab("")).toBe("pull-requests");
    expect(parseTargetDetailTab("?tab=installations")).toBe("pull-requests");
    for (const tab of ["pull-requests", "insights", "settings", "connection"] as const) {
      expect(parseTargetDetailTab(targetDetailTabQuery(tab))).toBe(tab);
    }
    expect(targetDetailTabQuery("pull-requests")).toBe("");
    expect(targetDetailTabQuery("settings")).toBe("?tab=settings");
    expect(targetDetailTabQuery("insights")).toBe("?tab=insights");
    expect(targetDetailTabQuery("connection")).toBe("?tab=connection");
  });
});

describe("warm cache revalidation failures", () => {
  test("the repository list keeps its warm rows and announces the failed revalidation", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/repos");
    const realFetch = globalThis.fetch;
    jest.useFakeTimers();
    const startedAt = Date.now();
    jest.setSystemTime(startedAt);
    try {
      globalThis.fetch = (async () => wireJson({ targets: [row()] })) as unknown as typeof fetch;
      await cachedApiJson("/dashboard/acme/api/targets").promise;
      jest.setSystemTime(startedAt + 20_000);
      globalThis.fetch = (async () => wireJson({ error: "boom" }, 500)) as unknown as typeof fetch;

      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => root.render(createElement(TargetsPage, { boot: BOOT })));
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});

      const text = container.textContent ?? "";
      expect(text).toContain("api");
      expect(text).toContain(t("en", "common.loadFailed"));
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      jest.useRealTimers();
      cleanup();
    }
  });

  test("navigating from a warm target to an uncached target 404 ends in missing, not loading", async () => {
    const view = await mountDetail(
      (wire) => {
        if (wire.url.endsWith("/api/targets/t-2")) return wireJson({ error: "missing" }, 404);
        return wireJson(targetPayload(0));
      },
      { path: "/dashboard/acme/repos/t-1?tab=settings" },
    );
    try {
      expect(view.text()).toContain(t("en", "settings.reviewDrafts"));
      await view.rerender("t-2");
      expect(view.text()).toContain(t("en", "common.error.notFoundTitle"));
      expect(view.text()).not.toContain(t("en", "common.loading"));
      expect(view.text()).not.toContain(t("en", "settings.reviewDrafts"));
    } finally {
      await view.unmount();
    }
  });

  test("a warm target detail survives a 404 revalidation and shows a notice instead of missing", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/repos/t-1?tab=settings");
    const realFetch = globalThis.fetch;
    jest.useFakeTimers();
    const startedAt = Date.now();
    jest.setSystemTime(startedAt);
    try {
      globalThis.fetch = (async () => wireJson(targetPayload(0))) as unknown as typeof fetch;
      await cachedApiJson("/dashboard/acme/api/targets/t-1").promise;
      jest.setSystemTime(startedAt + 20_000);
      globalThis.fetch = (async () => wireJson({ error: "missing" }, 404)) as unknown as typeof fetch;

      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () =>
        root.render(createElement(TargetDetailPage, { boot: BOOT, targetId: "t-1" })),
      );
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});

      const text = container.textContent ?? "";
      expect(text).toContain(t("en", "settings.reviewDrafts"));
      expect(text).toContain(t("en", "common.loadFailed"));
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      jest.useRealTimers();
      cleanup();
    }
  });
});

/**
 * The repository detail page IS a cache consumer, so the row prefetch is kept —
 * and navigation must reuse it instead of issuing a second GET.
 */
describe("retained row prefetch feeds the destination read", () => {
  test("hovering a repository row leaves its policy read warm", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [row()] });
      if (wire.url.endsWith("/api/targets/t-1")) return wireJson(targetPayload(0));
      return wireJson({});
    });
    try {
      const link = [...view.win.document.querySelectorAll("a")].find(
        (anchor) => anchor.getAttribute("href") === "/dashboard/acme/repos/t-1",
      );
      expect(link).toBeDefined();
      jest.useFakeTimers();
      try {
        await act(async () => {
          link?.dispatchEvent(new view.win.MouseEvent("mouseover", { bubbles: true }));
        });
        jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
        for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      } finally {
        jest.useRealTimers();
      }
      const policyReads = () =>
        view.sent.filter((wire) => wire.url.endsWith("/api/targets/t-1")).length;
      expect(policyReads()).toBe(1);
      await loadTargetDetail("/dashboard/acme", "t-1");
      expect(policyReads()).toBe(1);
    } finally {
      await view.unmount();
    }
  });
});

/**
 * The row/link intent lifecycle: leaving or blurring before the intent delay
 * must cancel the speculative read, while a sustained row still warms it.
 */
describe("abandoned row intent spends no speculative read", () => {
  const twoRows = () => [row(), row({ target_id: "t-2", repo_id: 502, repo_name: "web" })];

  async function mountTwoRows() {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: twoRows() });
      return wireJson({});
    });
    const link = (targetId: string) =>
      [...view.win.document.querySelectorAll("a")].find(
        (anchor) => anchor.getAttribute("href") === `/dashboard/acme/repos/${targetId}`,
      );
    return { view, link };
  }

  test("leaving a row before the intent delay cancels its prefetch", async () => {
    const { view, link } = await mountTwoRows();
    try {
      const first = link("t-1");
      const firstRow = first?.closest("tr");
      const second = link("t-2");
      expect(first).toBeDefined();
      expect(firstRow).not.toBeNull();
      expect(second).toBeDefined();
      jest.useFakeTimers();
      try {
        await act(async () => {
          first?.dispatchEvent(new view.win.MouseEvent("mouseover", { bubbles: true }));
          firstRow?.dispatchEvent(
            new view.win.MouseEvent("mouseout", {
              bubbles: true,
              relatedTarget: view.win.document.body,
            }),
          );
          second?.dispatchEvent(new view.win.MouseEvent("mouseover", { bubbles: true }));
        });
        jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
        for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      } finally {
        jest.useRealTimers();
      }
      const policyReads = (targetId: string) =>
        view.sent.filter((wire) => wire.url === `/dashboard/acme/api/targets/${targetId}`);
      expect(policyReads("t-2")).toHaveLength(1);
      expect(policyReads("t-1")).toEqual([]);
    } finally {
      await view.unmount();
    }
  });

  test("blurring a row link before the intent delay cancels its prefetch", async () => {
    const { view, link } = await mountTwoRows();
    try {
      const first = link("t-1");
      const second = link("t-2");
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      jest.useFakeTimers();
      try {
        await act(async () => {
          first?.dispatchEvent(new view.win.FocusEvent("focusin", { bubbles: true }));
          first?.dispatchEvent(
            new view.win.FocusEvent("focusout", {
              bubbles: true,
              relatedTarget: view.win.document.body,
            }),
          );
          second?.dispatchEvent(new view.win.FocusEvent("focusin", { bubbles: true }));
        });
        jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
        for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      } finally {
        jest.useRealTimers();
      }
      const policyReads = (targetId: string) =>
        view.sent.filter((wire) => wire.url === `/dashboard/acme/api/targets/${targetId}`);
      expect(policyReads("t-2")).toHaveLength(1);
      expect(policyReads("t-1")).toEqual([]);
    } finally {
      await view.unmount();
    }
  });
});

describe("add-repository batch limits and close ownership", () => {
  const AUTHORIZE_URL = "https://github.com/login/oauth/authorize?client_id=acme-app&state=signed-state";

  async function openAndSelect(view: Awaited<ReturnType<typeof mountTargets>>): Promise<void> {
    const addButton = [...view.win.document.querySelectorAll("button")].find(
      (button) => button.textContent === t("en", "targets.add"),
    );
    await view.click(addButton as unknown as DomElement | undefined);
    await filter(view.win, "api");
    await view.click(repoOption(view.dialog(), "acme/api"));
  }

  test("the dialog states the 25-repository limit and maps the server refusal", async () => {
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/targets") && wire.method === "POST") {
        return wireJson({ error: "too_many_repositories" }, 400);
      }
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/api/apps")) return appsWirePayload();
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([{ repo_id: 501, owner: "acme", name: "api", claim_state: "unclaimed" }]);
      }
      return wireJson({});
    });
    try {
      await openAndSelect(view);
      expect(view.dialog()?.textContent ?? "").toContain(
        t("en", "targets.addDialog.limitHint", { limit: 25 }),
      );
      await view.click(confirmButton(view.win));
      expect(view.dialog()?.textContent ?? "").toContain(
        t("en", "targets.addDialog.tooManyRepositories", { limit: 25 }),
      );
    } finally {
      await view.unmount();
    }
  });

  test("at the 25-repository limit every unselected row is disabled", async () => {
    const repositories = [1, 2, 3].map((id) => ({
      repo_id: id,
      owner: "acme",
      name: `repo-${id}`,
      claimed: false,
      claim_state: "claimed" as const,
    }));
    const view = await mountTargets(
      createElement(RepositoryCombobox, {
        locale: "en",
        repositories,
        existingRepoIds: new Set<number>(),
        selectedRepoIds: new Set(Array.from({ length: 25 }, (_, index) => index + 100)),
        busy: false,
        onToggleRepo: () => {},
      }),
      () => wireJson({}),
    );
    try {
      const toggle = view.win.document.querySelector(
        `button[aria-label="${t("en", "targets.addDialog.toggleList")}"]`,
      );
      await view.click(toggle as unknown as DomElement | undefined);
      const options = [...view.win.document.querySelectorAll('[role="option"]')];
      expect(options).toHaveLength(3);
      expect(options.every((option) => option.hasAttribute("disabled"))).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("Cancel is disabled while busy and a late authorization answer cannot navigate after close", async () => {
    let resolvePost!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolvePost = resolve;
    });
    const view = await mountTargets(createElement(TargetsPage, { boot: BOOT }), (wire) => {
      if (wire.url.endsWith("/api/targets") && wire.method === "POST") return pending;
      if (wire.url.endsWith("/api/targets")) return wireJson({ targets: [] });
      if (wire.url.endsWith("/api/apps")) return appsWirePayload();
      if (wire.url.endsWith("/installation-repositories")) {
        return listing([{ repo_id: 501, owner: "acme", name: "api", claim_state: "unclaimed" }]);
      }
      return wireJson({});
    });
    const assigned: string[] = [];
    const realAssign = view.win.location.assign.bind(view.win.location);
    view.win.location.assign = (url: string | URL) => void assigned.push(String(url));
    try {
      await openAndSelect(view);
      await view.click(confirmButton(view.win));
      const cancel = [...(view.dialog()?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "common.cancel"),
      );
      expect(cancel?.hasAttribute("disabled")).toBe(true);

      await view.unmount();
      resolvePost(
        wireJson({ authorization_required: true, authorize_url: AUTHORIZE_URL, repo_ids: [501] }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(assigned).toEqual([]);
    } finally {
      view.win.location.assign = realAssign;
      await view.unmount();
    }
  });
});
