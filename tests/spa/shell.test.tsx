import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  accountDisplay,
  buildBreadcrumbModel,
  buildNavbarModel,
  buildSidebarModel,
  countLiveReviewing,
  isNavCurrent,
  otherLocale,
  PULL_REQUESTS_UPDATED_EVENT,
  workspaceMembershipForRef,
} from "../../src/spa/shell";
import { NAV_ITEMS, t } from "../../src/i18n";
import { injectSpaBoot, SPA_BOOT_MARKER, type SpaBoot } from "../../src/spa/boot";
import { matchSpaRoute } from "../../src/spa/routes";

const member: SpaBoot = { locale: "en", login: "mallory", name: "Mallory" };
const admin: SpaBoot = { locale: "zh_CN", login: "octocat", name: "The Octocat" };

const SCOPED_HREFS = (ws: string) => [
  `/dashboard/${ws}/prs`,
  `/dashboard/${ws}/insights`,
  `/dashboard/${ws}/repos`,
  `/dashboard/${ws}/bots`,
  `/dashboard/${ws}/apps`,
  `/dashboard/${ws}/settings`,
];

describe("shell models", () => {
  test("nav is grouped into Review (PR Queue, Insights) and Configure (Repositories, Bots, Apps, Settings)", () => {
    expect(NAV_ITEMS.map((item) => item.href)).toEqual([
      "/dashboard/prs",
      "/dashboard/insights",
      "/dashboard/repos",
      "/dashboard/bots",
      "/dashboard/apps",
      "/dashboard/settings",
    ]);
    expect(NAV_ITEMS.map((item) => item.labelKey)).toEqual([
      "nav.prs",
      "nav.insights",
      "nav.targets",
      "nav.bots",
      "nav.apps",
      "nav.settings",
    ]);
    expect(NAV_ITEMS.map((item) => item.group)).toEqual([
      "review",
      "review",
      "configure",
      "configure",
      "configure",
      "configure",
    ]);

    const sidebar = buildSidebarModel(admin, "/dashboard/acme/prs");
    expect(sidebar.groups?.map((group) => group.label)).toEqual(["审查", "配置"]);
    expect(buildSidebarModel(member, "/dashboard/acme/prs").groups?.map((group) => group.label)).toEqual([
      "Review",
      "Configure",
    ]);
    expect(sidebar.groups?.map((group) => group.items.map((item) => item.label))).toEqual([
      ["PR 队列", "质量洞察"],
      ["仓库", "机器人", "应用", "设置"],
    ]);
    expect(sidebar.groups?.map((group) => group.items.map((item) => item.href))).toEqual([
      ["/dashboard/acme/prs", "/dashboard/acme/insights"],
      ["/dashboard/acme/repos", "/dashboard/acme/bots", "/dashboard/acme/apps", "/dashboard/acme/settings"],
    ]);
  });

  test("a plain member and an admin see the same grouped entries; Members leaves the sidebar but /members stays routable", () => {
    const plain = buildSidebarModel({ ...member, workspaceRef: "acme" }, "/dashboard/acme/apps");
    expect(plain.items.map((item) => item.label)).toEqual([
      "PR Queue",
      "Insights",
      "Repositories",
      "Bots",
      "Apps",
      "Settings",
    ]);
    expect(plain.items.map((item) => item.href)).toEqual(SCOPED_HREFS("acme"));

    const scoped = buildSidebarModel(admin, "/dashboard/acme/settings");
    expect(scoped.items.map((item) => item.href)).toEqual(SCOPED_HREFS("acme"));
    expect(scoped.items.map((item) => item.label)).toEqual(["PR 队列", "质量洞察", "仓库", "机器人", "应用", "设置"]);
    expect(scoped.items.some((item) => item.href.endsWith("/members"))).toBe(false);
    expect(matchSpaRoute("/dashboard/acme/members")?.page).toBe("members");
    expect(matchSpaRoute("/dashboard/acme/members")).toMatchObject({ workspaceRef: "acme" });
  });

  test("navbar is slim: theme + Lang + account + logout only", () => {
    const navbar = buildNavbarModel(admin);
    expect(navbar.languageLabel).toBe("EN");
    expect(navbar.languageTarget).toBe("en");
    expect(navbar.accountLabel).toBe("The Octocat (octocat)");
    expect(navbar.logoutLabel).toBe("退出登录");
    expect(Object.keys(navbar)).toEqual(["languageLabel", "languageTarget", "accountLabel", "logoutLabel"]);
  });

  test("brand lives in the sidebar model", () => {
    expect(buildSidebarModel(member, "/dashboard/apps").brand).toBe(t("en", "nav.brand"));
    expect(buildSidebarModel(admin, "/dashboard/acme/members").brand).toBe(t("zh_CN", "nav.brand"));
  });

  test("the wordmark follows the workspace repository overview", () => {
    expect(buildSidebarModel(member, "/dashboard/apps").brandHref).toBe("/dashboard");
    expect(buildSidebarModel(admin, "/dashboard/acme/repos").brandHref).toBe("/dashboard/acme/repos");
    expect(
      buildSidebarModel(admin, "/dashboard/acme/apps/acme-app/settings").brandHref,
    ).toBe("/dashboard/acme/repos");
  });

  test("language toggle targets the other locale", () => {
    expect(otherLocale("en")).toBe("zh_CN");
    expect(otherLocale("zh_CN")).toBe("en");
    const navbar = buildNavbarModel({ ...member, locale: "en" });
    expect(navbar.languageLabel).toBe("中文");
    expect(navbar.languageTarget).toBe("zh_CN");
  });

  test("account chrome is {name (login)}", () => {
    expect(accountDisplay(admin)).toBe("The Octocat (octocat)");
    expect(accountDisplay({ login: "mallory", name: "mallory" })).toBe("mallory");
    expect(accountDisplay({ login: null, name: null })).toBeNull();
  });

  test("logged-out navbar has no account label", () => {
    const navbar = buildNavbarModel({ locale: "en", login: null, name: null });
    expect(navbar.accountLabel).toBeNull();
  });

  test("Repositories is current on the overview and dashboard roots", () => {
    expect(isNavCurrent("/dashboard/repos", "/dashboard/repos")).toBe(true);
    expect(isNavCurrent("/dashboard/repos", "/dashboard/repos/12345")).toBe(true);
    expect(isNavCurrent("/dashboard/repos", "/dashboard")).toBe(true);
    expect(isNavCurrent("/dashboard/acme/repos", "/dashboard")).toBe(true);
    expect(isNavCurrent("/dashboard/repos", "/dashboard/apps")).toBe(true);
    expect(isNavCurrent("/dashboard/apps", "/dashboard/acme/apps")).toBe(false);
  });

  test("root highlights Repositories only", () => {
    for (const boot of [member, { ...member, workspaceRef: "acme" }]) {
      const root = buildSidebarModel(boot, "/dashboard");
      expect(root.items.filter((item) => item.current).map((item) => item.href)).toEqual([
        boot.workspaceRef === "acme" ? "/dashboard/acme/repos" : "/dashboard/repos",
      ]);
    }
  });

  test("isNavCurrent supports workspace PR queue (including ?pr= detail) and insights", () => {
    expect(isNavCurrent("/dashboard/acme/prs", "/dashboard/acme/prs")).toBe(true);
    expect(isNavCurrent("/dashboard/acme/prs", "/dashboard/acme/prs?pr=acme/api/418")).toBe(true);
    expect(isNavCurrent("/dashboard/acme/prs", "/dashboard/acme/insights")).toBe(false);
    expect(isNavCurrent("/dashboard/acme/insights", "/dashboard/acme/insights")).toBe(true);
    expect(isNavCurrent("/dashboard/acme/insights", "/dashboard/acme/prs")).toBe(false);
  });

  test("each surface lights exactly one entry — its own", () => {
    const cases: Array<[string, string]> = [
      ["/dashboard/acme/prs", "/dashboard/acme/prs"],
      ["/dashboard/acme/prs?pr=acme/api/418", "/dashboard/acme/prs"],
      ["/dashboard/acme/insights", "/dashboard/acme/insights"],
      ["/dashboard/acme/apps", "/dashboard/acme/apps"],
      ["/dashboard/acme/apps/12345", "/dashboard/acme/apps"],
      ["/dashboard/acme/repos", "/dashboard/acme/repos"],
      ["/dashboard/acme/repos/12345", "/dashboard/acme/repos"],
      ["/dashboard/acme/bots", "/dashboard/acme/bots"],
      ["/dashboard/acme/settings", "/dashboard/acme/settings"],
    ];
    for (const [pathname, current] of cases) {
      const sidebar = buildSidebarModel(admin, pathname);
      const active = sidebar.items.filter((item) => item.current).map((item) => item.href);
      expect(active, pathname).toEqual([current]);
      expect(sidebar.groups?.flatMap((group) => group.items).filter((item) => item.current).map((item) => item.href)).toEqual([current]);
    }
  });

  test("a workspace page keeps every nav entry inside its workspace", () => {
    const sidebar = buildSidebarModel(admin, "/dashboard/acme/apps");
    expect(sidebar.items.map((item) => item.href)).toEqual(SCOPED_HREFS("acme"));
    expect(sidebar.items.find((item) => item.href === "/dashboard/acme/apps")?.current).toBe(true);
    const detail = buildSidebarModel(admin, "/dashboard/acme/apps/acme-app/settings");
    expect(detail.items.find((item) => item.href === "/dashboard/acme/apps")?.current).toBe(true);
    expect(detail.items.filter((item) => item.current)).toHaveLength(1);
  });

  test("a pathname naming a workspace names its own nav scope and brand link", () => {
    const sidebar = buildSidebarModel({ ...admin, workspaceRef: "other" }, "/dashboard/acme/prs");
    expect(sidebar.brandHref).toBe("/dashboard/acme/repos");
    expect(sidebar.items.map((item) => item.href)).toEqual(SCOPED_HREFS("acme"));
    expect(sidebar.items.find((item) => item.href === "/dashboard/acme/prs")?.current).toBe(true);
  });

  test("the page's own workspace wins over the boot ref (one workspace identity per page)", () => {
    const sidebar = buildSidebarModel({ ...admin, workspaceRef: "other" }, "/dashboard/acme/apps");
    expect(sidebar.items.map((item) => item.href)).toEqual(SCOPED_HREFS("acme"));
    expect(sidebar.brandHref).toBe("/dashboard/acme/repos");
  });

  test("the boot ref still scopes a pathname that names no workspace", () => {
    const sidebar = buildSidebarModel({ ...admin, workspaceRef: "acme" }, "/dashboard/apps");
    expect(sidebar.brandHref).toBe("/dashboard/acme/repos");
    expect(sidebar.items.map((item) => item.href)).toEqual(SCOPED_HREFS("acme"));
  });

  test("with no boot ref the login's first membership supplies the id, not its slug", () => {
    const sidebar = buildSidebarModel(
      {
        ...admin,
        memberships: [{ id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
      },
      "/dashboard/apps",
    );
    expect(sidebar.items.map((item) => item.href)).toEqual(SCOPED_HREFS("ws_acme"));
  });

  test("no boot ref → the legacy paths are unchanged", () => {
    const sidebar = buildSidebarModel(admin, "/dashboard/apps");
    expect(sidebar.brandHref).toBe("/dashboard");
    expect(sidebar.items.map((item) => item.href)).toEqual([
      "/dashboard/prs",
      "/dashboard/insights",
      "/dashboard/repos",
      "/dashboard/bots",
      "/dashboard/apps",
      "/dashboard/settings",
    ]);
  });

  test("topbar breadcrumb model resolves queue detail, insights, settings members, and other page titles", () => {
    const queueList = buildBreadcrumbModel("zh_CN", "/dashboard/acme/prs", "");
    expect(queueList.map((seg) => seg.label)).toEqual(["PR 队列"]);
    const queueDetail = buildBreadcrumbModel("zh_CN", "/dashboard/acme/prs", "?pr=acme/api/418");
    expect(queueDetail.map((seg) => seg.label)).toEqual(["PR 队列", "#418"]);
    expect(queueDetail[0]?.href).toBe("/dashboard/acme/prs");
    expect(buildBreadcrumbModel("zh_CN", "/dashboard/acme/insights", "").map((seg) => seg.label)).toEqual(["质量洞察"]);
    const members = buildBreadcrumbModel("zh_CN", "/dashboard/acme/settings", "?tab=members");
    expect(members.map((seg) => seg.label)).toEqual(["设置", "成员"]);
    expect(members[0]?.href).toBe("/dashboard/acme/settings");
    expect(buildBreadcrumbModel("zh_CN", "/dashboard/acme/settings", "?tab=billing").map((seg) => seg.label)).toEqual(["设置"]);
    expect(buildBreadcrumbModel("en", "/dashboard/acme/repos", "").map((seg) => seg.label)).toEqual(["Repositories"]);
  });

  test("breadcrumbs prefer human repo and bot labels and never leak opaque tgt_* or bot-* ids", () => {
    const repoSegments = buildBreadcrumbModel("zh_CN", "/dashboard/acme/repos/tgt_web", "", {
      repoLabel: "acme/web",
    });
    expect(repoSegments.map((seg) => seg.label)).toEqual(["仓库", "acme/web"]);
    expect(repoSegments[0]?.href).toBe("/dashboard/acme/repos");

    const repoPr = buildBreadcrumbModel("zh_CN", "/dashboard/acme/repos/tgt_web", "?pr=acme%2Fweb%2F42", {
      repoLabel: "acme/web",
    });
    expect(repoPr.map((seg) => seg.label)).toEqual(["仓库", "acme/web", "#42"]);

    const unresolvedRepo = buildBreadcrumbModel("zh_CN", "/dashboard/acme/repos/tgt_web", "");
    expect(unresolvedRepo.map((seg) => seg.label)).toEqual(["仓库"]);
    expect(unresolvedRepo.map((seg) => seg.label).join(" ")).not.toContain("tgt_");

    const botSegments = buildBreadcrumbModel("zh_CN", "/dashboard/acme/bots/bot-synth", "", {
      botLabel: "Atelier Reviewer",
    });
    expect(botSegments.map((seg) => seg.label)).toEqual(["机器人", "Atelier Reviewer"]);
    const unresolvedBot = buildBreadcrumbModel("zh_CN", "/dashboard/acme/bots/bot-synth", "");
    expect(unresolvedBot.map((seg) => seg.label).join(" ")).not.toContain("bot-");
  });

  test("bot breadcrumb never leaks app_*, bot_*, tgt_* or UUID ids while unresolved, and resolves cached names", () => {
    for (const botId of ["app_dash_primary", "bot_primary_1", "tgt_bot_9", "550e8400-e29b-41d4-a716-446655440000"]) {
      for (const locale of ["en", "zh_CN"] as const) {
        for (const botLabel of [undefined, null, botId] as const) {
          const cold = buildBreadcrumbModel(locale, `/dashboard/acme/bots/${encodeURIComponent(botId)}`, "", { botLabel });
          const text = cold.map((seg) => seg.label).join(" ");
          expect(text).not.toContain(botId);
          expect(text).not.toMatch(/(?:app_|bot[-_]|tgt_|[0-9a-f]{8}-[0-9a-f]{4}-)/i);
          expect(cold.map((seg) => seg.label)).toEqual([t(locale, "nav.bots"), t(locale, "nav.botDetailFallback")]);
          expect(cold[0]).toMatchObject({ current: false, href: "/dashboard/acme/bots" });
          expect(cold[1]).toMatchObject({ current: true });
        }
        const resolved = buildBreadcrumbModel(locale, `/dashboard/acme/bots/${encodeURIComponent(botId)}`, "", {
          botLabel: "Dawn Brass Primary",
        });
        expect(resolved.map((seg) => seg.label)).toEqual([t(locale, "nav.bots"), "Dawn Brass Primary"]);
      }
    }
  });

  test("/repos/all stays matched for redirect and its breadcrumb never renders the retired 所有仓库 label", () => {
    expect(matchSpaRoute("/dashboard/acme/repos/all")).toMatchObject({
      page: "repos",
      targetId: "all",
      workspaceRef: "acme",
    });
    for (const search of ["", "?tab=settings", "?tab=insights"]) {
      for (const locale of ["en", "zh_CN"] as const) {
        const segments = buildBreadcrumbModel(locale, "/dashboard/acme/repos/all", search);
        expect(segments.map((seg) => seg.label)).toEqual([t(locale, "nav.targets")]);
        expect(segments.map((seg) => seg.label)).not.toContain(t("zh_CN", "targets.allRepositories"));
        expect(segments.map((seg) => seg.label)).not.toContain("All repositories");
      }
    }
  });

  test("reviewing count counts only live rows and exposes the refresh event name", () => {
    expect(PULL_REQUESTS_UPDATED_EVENT).toBe("mstar:pull-requests-updated");
    expect(
      countLiveReviewing([
        { reviewing: { state: "live", head_sha: "abc", acquired_at: "2026-12-28T00:00:00Z" } },
        { reviewing: { state: "none" } },
        { reviewing: { state: "unknown" } },
      ]),
    ).toBe(1);
    expect(countLiveReviewing([])).toBe(0);
  });

  test("workspaceMembershipForRef resolves by id or slug and carries the role", () => {
    const boot: SpaBoot = {
      ...member,
      memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }],
    };
    expect(workspaceMembershipForRef(boot, "ws-1")?.slug).toBe("acme");
    expect(workspaceMembershipForRef(boot, "acme")?.role).toBe("member");
    expect(workspaceMembershipForRef(boot, "ghost")).toBeNull();
    expect(workspaceMembershipForRef(boot, null)).toBeNull();
  });
});

describe("navbar theme toggle", () => {
  const layoutSource = () => readFileSync(join(import.meta.dir, "../../src/spa/Layout.tsx"), "utf8");
  const shellSource = () => readFileSync(join(import.meta.dir, "../../src/spa/index.html"), "utf8");

  test("the theme toggle writes documentElement.dataset.theme — client state only, no reload", () => {
    const source = layoutSource();
    expect(source).toContain("document.documentElement.dataset.theme");
    expect(source).not.toContain("reload");
  });

  test("theme toggle never renders the retired visible-label key", () => {
    const source = layoutSource();
    expect(source).not.toContain('{t(boot.locale, "nav.themeToggle")}');
  });

  test("pre-paint bootstrap reads the primary and legacy theme keys", () => {
    const shell = shellSource();
    expect(shell).toContain('localStorage.getItem("mstar-theme")');
    expect(shell).toContain('localStorage.getItem("mstar.dashboard.theme")');
  });

  test("toggle copy is complete in both locales (aria + toggled-state semantics; the visible label key is retired)", () => {
    expect(t("en", "nav.themeToggleAria", { mode: "dark", target: "light" })).toBe(
      "Display theme: dark. Activate to switch to light.",
    );
    expect(t("zh_CN", "nav.themeToggleAria", { mode: "深色", target: "浅色" })).toBe(
      "当前显示模式：深色，点击切换为浅色",
    );
    expect(t("en", "nav.themeDark")).toBe("dark");
    expect(t("en", "nav.themeLight")).toBe("light");
    expect(t("zh_CN", "nav.themeDark")).toBe("深色");
    expect(t("zh_CN", "nav.themeLight")).toBe("浅色");
  });
});

describe("injectSpaBoot", () => {
  test("replaces the marker with window.__BOOT__", () => {
    const html = `<head>${SPA_BOOT_MARKER}</head>`;
    const out = injectSpaBoot(html, member);
    expect(out).toContain("window.__BOOT__=");
    expect(out).toContain('"login":"mallory"');
    expect(out).not.toContain(SPA_BOOT_MARKER);
  });

  test("escapes < so a name cannot break out of the script tag", () => {
    const html = `<head>${SPA_BOOT_MARKER}</head>`;
    const out = injectSpaBoot(html, { ...member, name: "</script><b>xss</b>" });
    expect(out).not.toContain("</script><b>");
    expect(out).toContain("\\u003c/script>");
  });

  test("without a nonce the boot tag stays unchanged", () => {
    const html = `<head>${SPA_BOOT_MARKER}</head>`;
    expect(injectSpaBoot(html, member)).toBe(
      `<head><script>window.__BOOT__=${JSON.stringify(member)};</script></head>`,
    );
  });

  test("with a nonce the boot tag carries it", () => {
    const html = `<head>${SPA_BOOT_MARKER}</head>`;
    const out = injectSpaBoot(html, member, "abc123+/=");
    expect(out).toContain('<script nonce="abc123+/=">window.__BOOT__=');
    expect(out).not.toContain("<script>window.__BOOT__=");
  });
});

