import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import * as AppInstallIdentityModule from "../../src/spa/components/AppInstallIdentity";
import * as AppDetailPageModule from "../../src/spa/pages/AppDetailPage";
import { AppDetailPage, AppDetailView, InstalledAppFace } from "../../src/spa/pages/AppDetailPage";
import * as AppsPageModule from "../../src/spa/pages/AppsPage";
import { AppsPage, AppsView } from "../../src/spa/pages/AppsPage";
import { BotsPage } from "../../src/spa/pages/BotsPage";
import { MembersPage } from "../../src/spa/pages/MembersPage";
import { SettingsView } from "../../src/spa/pages/SettingsPage";
import * as SettingsPageModule from "../../src/spa/pages/SettingsPage";
import { TargetsPage } from "../../src/spa/pages/TargetsPage";
import { TargetsView, targetStatusPill } from "../../src/spa/pages/TargetsPage";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import type {
  AppsPayload,
  AvailableAppCard,
  SettingsPayload,
  TargetListRow,
} from "../../src/spa/pages/data";
import { withLocation } from "./browser-stub";
import { installDom, withMarkup } from "./dom";

const SRC_DIR = join(import.meta.dir, "..", "..", "src");
const pageSource = (name: string): string => readFileSync(join(SRC_DIR, "spa", "pages", name), "utf8");

const HOSTILE_DESCRIPTION = "[Docs](https://example.com) <script>alert(1)</script> [Install](https://evil.test)";

const targetRow = (overrides: Partial<TargetListRow> = {}): TargetListRow => ({
  target_id: "t-1",
  repo_id: 501,
  repo_owner: "acme",
  repo_name: "api",
  bot_id: "bot-1",
  app_name: "Acme Inspector",
  review_enabled: 1,
  follow_workspace_defaults: 1,
  last_reviewed_at: null,
  reviews_total: 4,
  reviews_7d: 2,
  blocked: false,
  blocked_reason: null,
  ...overrides,
});

const renderTargets = (
  targets: TargetListRow[],
  locale: "en" | "zh_CN" = "en",
): string =>
  withLocation("/dashboard/acme/repos", () =>
    renderToStaticMarkup(
      createElement(TargetsView, {
        locale,
        state: "ok",
        targets,
        onRetry: () => {},
      }),
    ),
  );

const availableCard = (overrides: Partial<AvailableAppCard> = {}): AvailableAppCard => ({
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
  ...overrides,
});

const appsPayload = (cards: AvailableAppCard[]): AppsPayload => ({
  viewer: { login: "mallory", role: "admin" },
  apps: [],
  available_apps: cards,
  shared_bots: [],
  default_app: { bot_id: null, github_app_id: null, platform_app: null },
  month_plan_rp: null,
});

const renderApps = (cards: AvailableAppCard[], locale: "en" | "zh_CN" = "en"): string =>
  withLocation("/dashboard/acme/apps", () =>
    renderToStaticMarkup(
      createElement(AppsView, {
        locale,
        state: "ok",
        payload: appsPayload(cards),
        canCreate: true,
        canManage: true,
        createBlock: null,
        onRetry: () => {},
      }),
    ),
  );

const identityApp = {
  github_slug: "demo-app",
  id: "app-demo",
  github_app_id: 101,
  status: "active",
  review_enabled: true,
  created_by: "mallory",
  created_at: "2026-01-01 00:00:00",
  github_name: "Demo App",
  github_description: null as string | null,
  github_html_url: "https://github.com/apps/demo-app",
  github_avatar_url: null,
  github_metadata_synced_at: null,
};

function creatorDetailPayload(description: string): SettingsPayload {
  return {
    can_manage: true,
    can_edit_chain: false,
    viewer_relation: "created",
    workspace_id: "ws_0123456789abcdefghijkl",
    target_id: "rt-1",
    blocked: false,
    blocked_reason: null,
    official_workspace: false,
    can_configure_bot: false,
    installation: { id: 88123456, account_login: "acme", removed: false },
    check_gate: { min_score: 80, pass_verdicts: ["ship it"] },
    app: {
      ...identityApp,
      github_description: description,
      last_webhook_at: null,
      scope: "owned",
      sandbox_image_id: "omp",
      review_trigger_mode: "every_push",
      review_level: null,
      default_review_level: "default",
      github_visibility: "unknown",
    },
    keys: [],
    model_chain: null,
    model_roles: {},
    model_chains: [],
    custom_providers: [],
    configured_providers: [],
    provider_catalog_version: "fixture",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: [],
    sandbox_images: [{ id: "omp", enabled: true }],
    installations: [],
  } as unknown as SettingsPayload;
}

function installedDetailPayload(): SettingsPayload {
  return {
    can_manage: false,
    can_edit_chain: false,
    viewer_relation: "installed",
    workspace_id: "ws_0123456789abcdefghijkl",
    blocked: false,
    blocked_reason: null,
    rp_per_credit: 500,
    installation: { id: 88123456, account_login: "acme", removed: false },
    app: identityApp,
    chain: [],
    installations: [],
  } as unknown as SettingsPayload;
}

function renderCreatorDetail(description: string): string {
  return withLocation("/dashboard/acme/apps/101", () =>
    renderToStaticMarkup(
      createElement(AppDetailView, {
        locale: "en",
        appId: "101",
        payload: creatorDetailPayload(description),
        notice: null,
        search: { tab: "settings", window: "30", repo: "", pr: "" },
        onReload: async () => true,
        onSearch: () => {},
      }),
    ),
  );
}

function renderInstalledDetail(locale: "en" | "zh_CN" = "en"): string {
  return withLocation("/dashboard/acme/apps/101", () =>
    renderToStaticMarkup(
      createElement(InstalledAppFace, {
        locale,
        appId: "101",
        payload: installedDetailPayload(),
        notice: null,
        onReload: async () => true,
      }),
    ),
  );
}

function deepestWithText(root: Element, needles: readonly string[]): Element | null {
  const matches = [...root.querySelectorAll("*")].filter((node) => {
    const text = node.textContent ?? "";
    return needles.every((needle) => text.includes(needle));
  });
  matches.sort((left, right) => (left.textContent ?? "").length - (right.textContent ?? "").length);
  return matches[0] ?? null;
}

function collectStringKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  const keys: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (typeof child === "string") keys.push(path);
    else keys.push(...collectStringKeys(child, path));
  }
  return keys;
}

function findSanitizer(): ((raw: string | null) => string | null) | undefined {
  const candidates: unknown[] = [
    AppsPageModule,
    AppDetailPageModule,
    SettingsPageModule,
    AppInstallIdentityModule,
  ].map((mod) => Reflect.get(mod, "sanitizeAppDescription") as unknown);
  return candidates.find(
    (candidate): candidate is (raw: string | null) => string | null => typeof candidate === "function",
  );
}

describe("repositories topology contract", () => {
  test("TargetsView exposes Repository, App, Bot, Policy and Status markers with inherited and custom policy labels", async () => {
    const inherited = targetRow({
      target_id: "t-inherit",
      repo_name: "api",
      app_name: "Acme Inspector",
      bot_id: "bot-1",
      follow_workspace_defaults: 1,
    });
    const custom = targetRow({
      target_id: "t-custom",
      repo_id: 502,
      repo_name: "web",
      app_name: "Beta Reviewer",
      bot_id: "bot-2",
      follow_workspace_defaults: 0,
    });

    const en = renderTargets([inherited, custom], "en");
    await withMarkup(en, (container) => {
      const headers = [...container.querySelectorAll("th")].map((node) => (node.textContent ?? "").trim());
      expect(headers.join(" ")).toMatch(/7\s*d|7\s*天|last 7 days|近\s*7\s*天/i);
      const rows = [...container.querySelectorAll("tbody tr")];
      expect(rows).toHaveLength(2);
      const r1 = rows.find((row) => (row.textContent ?? "").includes("acme/api"));
      const r2 = rows.find((row) => (row.textContent ?? "").includes("acme/web"));
      expect(r1).toBeDefined();
      expect(r2).toBeDefined();
      expect(r1?.textContent ?? "").toContain("acme/api");
      expect(r1?.textContent ?? "").toContain("Acme Inspector");
      expect(r1?.textContent ?? "").toContain("bot-1");
      expect(r1?.textContent ?? "").toMatch(/inherit|workspace default/i);
      expect(r1?.textContent ?? "").toContain(targetStatusPill("en", inherited).label);
      expect(r2?.textContent ?? "").toContain("Beta Reviewer");
      expect(r2?.textContent ?? "").toContain("bot-2");
      expect(r2?.textContent ?? "").toMatch(/custom|override/i);
    });

    const zh = renderTargets([inherited, custom], "zh_CN");
    await withMarkup(zh, (container) => {
      const rows = [...container.querySelectorAll("tbody tr")];
      const r1 = rows.find((row) => (row.textContent ?? "").includes("acme/api"));
      const r2 = rows.find((row) => (row.textContent ?? "").includes("acme/web"));
      expect(r1?.textContent ?? "").toContain("继承工作区");
      expect(r2?.textContent ?? "").toContain("自定义");
    });
  });

  test("targetStatusPill, the awaiting-install filter and the onboarding card keep working", async () => {
    expect(targetStatusPill("en", targetRow({ repo_id: null }))).toEqual({
      tone: "warn",
      label: t("en", "targets.status.uninstalled"),
    });
    expect(targetStatusPill("en", targetRow({ review_enabled: 0 }))).toEqual({
      tone: "neutral",
      label: t("en", "targets.status.paused"),
    });
    expect(targetStatusPill("en", targetRow({ blocked: true }))).toEqual({
      tone: "danger",
      label: t("en", "targets.status.blocked"),
    });
    expect(targetStatusPill("en", targetRow())).toEqual({
      tone: "success",
      label: t("en", "targets.status.reviewable"),
    });

    const installed = targetRow({ target_id: "t-1", repo_name: "api" });
    const uninstalled = targetRow({ target_id: "t-2", repo_id: null, repo_name: "web" });
    const filterLabel = t("en", "targets.filterUninstalled", { count: 1 });
    expect(renderTargets([installed, uninstalled])).toContain(filterLabel);

    const { win, cleanup } = installDom("http://localhost/dashboard/acme/repos");
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () =>
        root.render(
          createElement(TargetsView, {
            locale: "en",
            state: "ok",
            targets: [installed, uninstalled],
            onRetry: () => {},
          }),
        ),
      );
      await act(async () => {});
      const toggle = [...container.querySelectorAll("button")].find(
        (node) => (node.textContent ?? "").trim() === filterLabel,
      );
      expect(toggle).toBeDefined();
      await act(async () => {
        toggle?.click();
      });
      const visible = [...container.querySelectorAll("tbody tr")].map((row) => row.textContent ?? "").join(" ");
      expect(visible).toContain("acme/web");
      expect(visible).not.toContain("acme/api");
      await act(async () => root.unmount());
    } finally {
      cleanup();
    }

    expect(renderTargets([])).toContain('data-slot="repos-onboarding-card"');
  });
});

describe("apps plain-text description and install/health split", () => {
  test("hostile App descriptions render as plain text and sanitizeAppDescription is exported", async () => {
    const sanitize = findSanitizer();
    expect(typeof sanitize).toBe("function");
    expect(sanitize, "sanitizeAppDescription export").toBeDefined();
    const cleanHostile = sanitize?.(HOSTILE_DESCRIPTION) ?? "";
    expect(cleanHostile).toContain("Docs");
    expect(cleanHostile).toContain("Install");
    expect(cleanHostile).not.toContain("](");
    expect(cleanHostile).not.toContain("https://");
    expect(cleanHostile).not.toMatch(/<script|<a\b/i);
    expect(sanitize?.("[Docs](https://example.com)")).toBe("Docs");
    expect(sanitize?.("[Install](https://evil.test)")).toBe("Install");
    expect(sanitize?.("<b>bold</b>")).toBe("bold");
    expect(sanitize?.("   ")).toBeFalsy();
    expect(sanitize?.("")).toBeFalsy();
    expect(sanitize?.(null)).toBeFalsy();

    const html = renderApps([availableCard({ description: HOSTILE_DESCRIPTION })]);
    await withMarkup(html, (container) => {
      const card = container.querySelector('[data-slot="available-app-card"]');
      expect(card).not.toBeNull();
      expect(card?.textContent ?? "").not.toContain("](");
      expect(card?.textContent ?? "").not.toContain("https://");
      expect(card?.innerHTML ?? "").not.toMatch(/<script/i);
      const description = deepestWithText(card as Element, ["Docs", "Install"]);
      expect(description, "plain-text description node").not.toBeNull();
      expect(description?.textContent ?? "").toContain("Docs");
      expect(description?.textContent ?? "").toContain("Install");
      expect(description?.textContent ?? "").not.toMatch(/<script|<a\b|\]\(|https?:\/\//i);
      expect(description?.innerHTML ?? "").not.toMatch(/<a\b|<\/?script|https?:\/\/|\]\(/i);
      expect(description?.querySelectorAll("a")).toHaveLength(0);
    });

    const detailHtml = renderCreatorDetail(HOSTILE_DESCRIPTION);
    await withMarkup(detailHtml, (container) => {
      const description = deepestWithText(container, ["Docs", "Install"]);
      expect(description, "App detail plain-text description node").not.toBeNull();
      expect(description?.textContent ?? "").toContain("Docs");
      expect(description?.textContent ?? "").toContain("Install");
      expect(description?.textContent ?? "").not.toMatch(/<script|<a\b|\]\(|https?:\/\//i);
      expect(description?.innerHTML ?? "").not.toMatch(/<a\b|<\/?script|https?:\/\/|\]\(/i);
      expect(description?.querySelectorAll("a")).toHaveLength(0);
    });

    for (const source of [
      pageSource("AppsPage.tsx"),
      pageSource("AppDetailPage.tsx"),
      pageSource("SettingsPage.tsx"),
      readFileSync(join(SRC_DIR, "spa", "components", "AppInstallIdentity.tsx"), "utf8"),
    ]) {
      expect(source).not.toContain("dangerouslySetInnerHTML");
    }
  });

  test("Apps list and App detail separate installation status from runtime health using existing payload fields", async () => {
    const readyCard = availableCard({
      id: "app-ready",
      github_app_id: 101,
      installation: { state: "installed", next_step: null, confirmed: true, ready_bot_count: 1 },
    });
    const degradedCard = availableCard({
      id: "app-degraded",
      github_app_id: 102,
      installation: { state: "installed", next_step: null, confirmed: true, ready_bot_count: 0 },
    });
    const payload: AppsPayload = {
      ...appsPayload([readyCard, degradedCard]),
      apps: [
        {
          github_app_id: 101,
          owned: true,
          installed: true,
          month: null,
          github_slug: "demo-app",
          github_name: "Demo App",
          github_avatar_url: null,
          status: "active",
          review_enabled: 1,
          created_by: "mallory",
          health: {
            latest: { event_name: "pull_request", outcome: "ok", status_code: 200, created_at: "2026-12-01T00:00:00Z" },
            rejected24h: 0,
          },
        },
        {
          github_app_id: 102,
          owned: true,
          installed: true,
          month: null,
          github_slug: "other-app",
          github_name: "Other App",
          github_avatar_url: null,
          status: "active",
          review_enabled: 1,
          created_by: "mallory",
          health: {
            latest: {
              event_name: "pull_request",
              outcome: "rejected",
              status_code: 500,
              created_at: "2026-12-01T00:00:00Z",
            },
            rejected24h: 3,
          },
        },
      ],
    };
    const html = withLocation("/dashboard/acme/apps", () =>
      renderToStaticMarkup(
        createElement(AppsView, {
          locale: "en",
          state: "ok",
          payload,
          canCreate: true,
          canManage: true,
          createBlock: null,
          onRetry: () => {},
        }),
      ),
    );
    await withMarkup(html, (container) => {
      const healthTexts: string[] = [];
      for (const id of ["app-ready", "app-degraded"]) {
        const card = container.querySelector(`[data-slot="available-app-card"][data-app-id="${id}"]`);
        expect(card, `${id} card`).not.toBeNull();
        const install = card?.querySelector('[data-slot="app-install-status"]');
        const health = card?.querySelector('[data-slot="app-runtime-health"]');
        expect(install, `${id} install status container`).not.toBeNull();
        expect(health, `${id} runtime health container`).not.toBeNull();
        expect(install).not.toBe(health);
        expect(install?.contains(health as Node) ?? false).toBe(false);
        expect(health?.contains(install as Node) ?? false).toBe(false);
        const installText = install?.textContent ?? "";
        const healthText = health?.textContent ?? "";
        expect(installText).toMatch(/install(?:ation)? status/i);
        expect(healthText).toMatch(/runtime health/i);
        expect(healthText.replace(/runtime health/i, "").trim().length).toBeGreaterThan(0);
        healthTexts.push(healthText);
      }
      // Health derives from existing payload fields (installation.ready_bot_count / apps[].health).
      expect(healthTexts[0]).not.toBe(healthTexts[1]);
    });

    const zh = renderApps([readyCard], "zh_CN");
    expect(zh).toContain("安装状态");
    expect(zh).toContain("运行健康");

    const detail = renderInstalledDetail("en");
    await withMarkup(detail, (container) => {
      const install = container.querySelector('[data-slot="app-install-status"]');
      const health = container.querySelector('[data-slot="app-runtime-health"]');
      expect(install, "App detail install status container").not.toBeNull();
      expect(health, "App detail runtime health container").not.toBeNull();
      expect(install).not.toBe(health);
      expect(install?.contains(health as Node) ?? false).toBe(false);
      expect(health?.contains(install as Node) ?? false).toBe(false);
      expect(install?.textContent ?? "").toMatch(/install(?:ation)? status/i);
      const healthText = health?.textContent ?? "";
      expect(healthText).toMatch(/runtime health/i);
      expect(healthText.replace(/runtime health/i, "").trim().length).toBeGreaterThan(0);
    });

    const detailZh = renderInstalledDetail("zh_CN");
    expect(detailZh).toContain("安装状态");
    expect(detailZh).toContain("运行健康");
  });
});

describe("orbit-notch configuration polish", () => {
  const CONFIG_PAGES = [
    "BotsPage.tsx",
    "BotDetailPage.tsx",
    "BotSettingsPage.tsx",
    "SettingsPage.tsx",
    "WorkspaceSettingsPage.tsx",
    "WorkspaceDefaultsTab.tsx",
    "WorkspaceBillingTab.tsx",
    "MembersPage.tsx",
  ];
  const ORBIT_HOOK = /orbit-(?:picker|field|toggle|checkbox|capsule|btn)/;
  const T1_ORBIT_PRIMITIVE = /\b(?:Button|SettingsRow|SettingsCard|SearchableCombobox)\b/;

  test("configuration pages remove edge bars and width overrides and use orbit-notch hooks over T1 mobile targets", () => {
    for (const component of [TargetsPage, AppsPage, AppDetailPage, BotsPage, SettingsView, WorkspaceSettingsPage, MembersPage]) {
      expect(typeof component).toBe("function");
    }

    const themeCss = readFileSync(join(SRC_DIR, "spa", "styles", "shadcn-theme.css"), "utf8");
    const mediaMatch = /@media\s*\(\s*max-width\s*:\s*850px\s*\)\s*\{/.exec(themeCss);
    expect(mediaMatch, "T1 mobile media rule").not.toBeNull();
    const mediaStart = (mediaMatch?.index ?? 0) + (mediaMatch?.[0].length ?? 1) - 1;
    let depth = 0;
    let mediaEnd = -1;
    for (let index = mediaStart; index < themeCss.length; index += 1) {
      const char = themeCss[index];
      if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          mediaEnd = index;
          break;
        }
      }
    }
    expect(mediaEnd, "T1 mobile media block closes").toBeGreaterThan(mediaStart);
    const mobileBlock = themeCss.slice(mediaStart, mediaEnd + 1);
    expect(mobileBlock, "T1 mobile block declares 44px min-height").toMatch(/min-height\s*:\s*44px/);

    for (const name of CONFIG_PAGES) {
      const source = pageSource(name);
      expect(source, name).not.toMatch(/inset\s+2px\s+0/);
      expect(source, name).not.toMatch(/border-left\s*:\s*[23]px\s+solid/);
      expect(source, name).not.toContain("max-w-[1080px]");
      if (name === "SettingsPage.tsx") {
        // SettingsPage composes T1 orbit components (Button/SettingsRow) instead of raw orbit classes.
        expect(source, `${name} composes T1 orbit components`).toMatch(T1_ORBIT_PRIMITIVE);
      } else {
        expect(source, `${name} uses an orbit-notch hook`).toMatch(ORBIT_HOOK);
      }
      for (const match of source.matchAll(/style\s*=\s*\{\s*\{([\s\S]*?)\}\s*\}/g)) {
        const styleBody = match[1] ?? "";
        for (const size of styleBody.matchAll(/\b(?:minHeight|height)\s*:\s*["']?(\d+)(?:px)?["']?/g)) {
          expect(Number(size[1]), `${name} inline style override below 44px`).toBeGreaterThanOrEqual(44);
        }
      }
      for (const match of source.matchAll(/style\s*=\s*["']([^"']*)["']/g)) {
        const styleBody = match[1] ?? "";
        for (const size of styleBody.matchAll(/\b(?:min-height|height)\s*:\s*(\d+)(?:px)?/g)) {
          expect(Number(size[1]), `${name} inline style override below 44px`).toBeGreaterThanOrEqual(44);
        }
      }
    }
  });
});

describe("disjoint T3 copy module", () => {
  test("insights-config-copy exists with en + zh_CN copy and a lookup helper, and T3 pages consume it", async () => {
    const copyPath = join(SRC_DIR, "i18n", "insights-config-copy.ts");
    expect(existsSync(copyPath), "src/i18n/insights-config-copy.ts").toBe(true);
    const copySource = readFileSync(copyPath, "utf8");
    expect(copySource).toMatch(/\ben\b\s*:/);
    expect(copySource).toMatch(/\bzh_CN\b\s*:/);

    // Static import cannot be used: this contract is authored before the copy module exists.
    const imported: unknown = await import(copyPath);
    const mod: Record<string, unknown> = typeof imported === "object" && imported !== null ? { ...imported } : {};
    const values = Object.values(mod);
    const nested = values.find((value) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      return typeof Reflect.get(value, "en") === "object" && typeof Reflect.get(value, "zh_CN") === "object";
    });
    const findCopyObject = (locale: string): object | undefined => {
      if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
        const candidate = Reflect.get(nested, locale);
        return typeof candidate === "object" && candidate !== null ? candidate : undefined;
      }
      const direct = mod[locale];
      return typeof direct === "object" && direct !== null ? direct : undefined;
    };
    const enCopy = findCopyObject("en");
    const zhCopy = findCopyObject("zh_CN");
    expect(enCopy, "en copy object").toBeDefined();
    expect(zhCopy, "zh_CN copy object").toBeDefined();
    expect(Object.keys(enCopy ?? {}).length).toBeGreaterThan(0);
    expect(Object.keys(zhCopy ?? {}).length).toBeGreaterThan(0);
    const keys = collectStringKeys(enCopy);
    expect(keys.length).toBeGreaterThan(0);

    const helpers = values.filter(
      (value): value is (...args: unknown[]) => unknown => typeof value === "function",
    );
    const lookupWorks = helpers.some((helper) =>
      keys.some((key) => {
        try {
          const enText = helper("en", key);
          const zhText = helper("zh_CN", key);
          return (
            typeof enText === "string" &&
            enText.length > 0 &&
            typeof zhText === "string" &&
            zhText.length > 0
          );
        } catch {
          return false;
        }
      }),
    );
    expect(lookupWorks, "typed lookup helper resolves en and zh_CN copy").toBe(true);

    const COPY_CONSUMERS = [
      "AppInsightsTab.tsx",
      "TargetsPage.tsx",
      "AppsPage.tsx",
      "AppDetailPage.tsx",
      "TargetSettingsTab.tsx",
      "WorkspaceDefaultsTab.tsx",
    ];
    for (const name of COPY_CONSUMERS) {
      expect(
        /from\s+["'][^"']*insights-config-copy["']/.test(pageSource(name)),
        `${name} imports insights-config-copy`,
      ).toBe(true);
    }

    const T3_PAGES = [
      "InsightsPage.tsx",
      "AppInsightsTab.tsx",
      "TargetsPage.tsx",
      "TargetConnectionTab.tsx",
      "TargetSettingsTab.tsx",
      "AppsPage.tsx",
      "AppDetailPage.tsx",
      "BotsPage.tsx",
      "BotDetailPage.tsx",
      "BotSettingsPage.tsx",
      "SettingsPage.tsx",
      "WorkspaceSettingsPage.tsx",
      "WorkspaceDefaultsTab.tsx",
      "WorkspaceBillingTab.tsx",
      "MembersPage.tsx",
    ];
    for (const name of T3_PAGES) {
      const source = pageSource(name);
      expect(source, `${name} imports src/i18n/en or zh-CN directly`).not.toMatch(
        /(?:from\s+|import\s*)["'][^"']*i18n\/(?:en|zh-CN)(?:\.ts)?["']/,
      );
    }
  });
});
