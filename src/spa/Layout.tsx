import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Menu, Moon, PanelLeftClose, PanelLeftOpen, Sun } from "lucide-react";
import { Button, Sheet, SheetTrigger, SidebarInset, SidebarProvider } from "@design-system";
import { t } from "../i18n";
import type { SpaBoot } from "./boot";
import { AppSidebar, AppSidebarSheet, MobileTopUpStrip } from "./components/AppSidebar";
import { AccountMenu } from "./components/AccountMenu";
import { CommandPalette } from "./components/CommandPalette";
import { WorkspaceSwitcher } from "./components/WorkspaceSwitcher";
import { SupportNotice } from "./components/SupportNotice";
import { TopUpCreditsModal } from "./components/TopUpCreditsModal";
import type { FlashKind } from "./flash";
import { PageNotice } from "./pages/PageNotice";
import { botNameLabelOf, parsePullRequestList, parseTargets, scopedPullRequestsUrl, targetRepoLabelOf } from "./pages/data";
import { documentFaceOf, pageDocumentTitle } from "./document-title";
import { matchSpaRoute, workspaceRefOf, type SpaPageId, type SpaRoute } from "./routes";
import { cachedApiJson } from "./query-cache";
import {
  BREADCRUMB_LABELS_EVENT,
  buildBreadcrumbModel,
  buildNavbarModel,
  buildSidebarModel,
  buildWorkspaceSwitcherModel,
  countLiveReviewing,
  LOCATION_UPDATED_EVENT,
  PULL_REQUESTS_UPDATED_EVENT,
  workspaceMembershipForRef,
  type BreadcrumbLabelsEventDetail,
} from "./shell";
import { isShortcutSuppressed } from "./shortcuts";
import { spaClick } from "./spa-click";
import { apiBase } from "./workspace-base";
import { rememberLocaleChoice } from "./locale-sync";
import { effectiveTheme, persistTheme, type Theme } from "./theme";
import { WorkspaceBillingProvider } from "./workspace-billing";
import { useLiveMemberships, WorkspaceMembershipsProvider } from "./workspace-memberships";

type LayoutProps = {
  boot: SpaBoot;
  pathname: string;
  flash: FlashKind | null;
  children: ReactNode;
};

const FLASH_NOTICE: Record<
  FlashKind,
  { kind: "success" | "warn"; key: "notice.success.workspaceDeleted" | "notice.warn.workspaceUnavailable" }
> = {
  workspaceDeleted: { kind: "success", key: "notice.success.workspaceDeleted" },
  workspaceUnavailable: { kind: "warn", key: "notice.warn.workspaceUnavailable" },
};

/** Task-driven content measures: scanning lists use the wide measure, detail
 * pages keep the reading sheet, config rows stay calm and onboarding narrow. */
const CONTENT_MEASURE = {
  list: "max-w-[1280px]",
  reading: "max-w-[880px]",
  config: "max-w-[960px]",
  onboarding: "max-w-[720px]",
} as const;

const CONFIG_PAGES: Partial<Record<SpaPageId, true>> = {
  apps: true,
  settings: true,
  members: true,
};

export function contentMeasureOf(route: SpaRoute | null, search: string): string {
  if (route === null) return CONTENT_MEASURE.list;
  if (route.page === "onboarding") return CONTENT_MEASURE.onboarding;
  if (CONFIG_PAGES[route.page] === true) return CONTENT_MEASURE.config;
  if (route.page === "app-detail" || route.page === "bot-detail") return CONTENT_MEASURE.reading;
  if (route.page === "repos" && route.targetId !== undefined) return CONTENT_MEASURE.reading;
  if (route.page === "prs" && new URLSearchParams(search).get("pr") !== null) {
    return CONTENT_MEASURE.reading;
  }
  return CONTENT_MEASURE.list;
}

function LoginChrome({ children }: { children: ReactNode }) {
  return <div className="min-h-svh bg-(--surface-page) text-(--text-primary) font-sans">{children}</div>;
}

function DashboardChrome({ boot, pathname, flash, children }: LayoutProps) {
  const sidebar = buildSidebarModel(boot, pathname);
  const routeMatch = matchSpaRoute(pathname);
  const memberships = useLiveMemberships(boot);
  const switcher = buildWorkspaceSwitcherModel({ ...boot, memberships }, pathname);
  const navbar = buildNavbarModel(boot);
  const flashNotice = flash === null ? null : FLASH_NOTICE[flash];
  const [theme, setTheme] = useState<Theme>(effectiveTheme);
  const [navOpen, setNavOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [search, setSearch] = useState(() => (typeof window === "undefined" ? "" : window.location.search));
  const contentMeasure = contentMeasureOf(routeMatch, search);
  const [reviewingCount, setReviewingCount] = useState(0);
  const [reposCount, setReposCount] = useState(0);
  const openedPathname = useRef(pathname);
  const localeFormRef = useRef<HTMLFormElement>(null);
  const [pushedLabels, setPushedLabels] = useState<{
    repos: Record<string, string>;
    bots: Record<string, string>;
    apps: Record<string, string>;
  }>({ repos: {}, bots: {}, apps: {} });

  const workspaceRef = workspaceRefOf(pathname);
  const membership = workspaceMembershipForRef(
    { ...boot, memberships },
    workspaceRef ?? boot.workspaceRef ?? null,
  );
  const canManage = membership?.role === "owner" || membership?.role === "admin";
  const base = apiBase(pathname);
  const listUrl = scopedPullRequestsUrl(base, { kind: "workspace" });
  let entityLabels: { repoLabel?: string | null; botLabel?: string | null; appLabel?: string | null } = {};
  if (routeMatch?.page === "repos" && routeMatch.targetId !== undefined) {
    const targetId = routeMatch.targetId;
    entityLabels = {
      repoLabel:
        pushedLabels.repos[targetId] ??
        targetRepoLabelOf(cachedApiJson<unknown>(`${base}/api/targets/${encodeURIComponent(targetId)}`).snapshot, targetId) ??
        targetRepoLabelOf(cachedApiJson<unknown>(`${base}/api/targets`).snapshot, targetId),
    };
  } else if (routeMatch?.page === "bot-detail") {
    const botId = routeMatch.botId;
    entityLabels = {
      botLabel:
        pushedLabels.bots[botId] ??
        botNameLabelOf(cachedApiJson<unknown>(`${base}/api/review-bots`).snapshot, botId),
    };
  } else if (routeMatch?.page === "app-detail") {
    entityLabels = { appLabel: pushedLabels.apps[routeMatch.appId] ?? null };
  }
  const breadcrumb = buildBreadcrumbModel(boot.locale, pathname, search, entityLabels);
  const collapseLabel = t(
    boot.locale,
    sidebarCollapsed ? "nav.expandSidebar" : "nav.collapseSidebar",
  );

  useEffect(() => {
    const onLocationChange = () => setSearch(window.location.search);
    setSearch(window.location.search);
    window.addEventListener("popstate", onLocationChange);
    window.addEventListener(LOCATION_UPDATED_EVENT, onLocationChange);
    return () => {
      window.removeEventListener("popstate", onLocationChange);
      window.removeEventListener(LOCATION_UPDATED_EVENT, onLocationChange);
    };
  }, [pathname]);

  useEffect(() => {
    const onLabels = (event: Event) => {
      const detail = (event as CustomEvent<BreadcrumbLabelsEventDetail>).detail;
      if (!detail) return;
      setPushedLabels((prev) => ({
        repos:
          detail.targetId !== undefined && detail.repoLabel
            ? { ...prev.repos, [detail.targetId]: detail.repoLabel }
            : prev.repos,
        bots:
          detail.botId !== undefined && detail.botLabel
            ? { ...prev.bots, [detail.botId]: detail.botLabel }
            : prev.bots,
        apps:
          detail.appId !== undefined && detail.appLabel
            ? { ...prev.apps, [detail.appId]: detail.appLabel }
            : prev.apps,
      }));
    };
    window.addEventListener(BREADCRUMB_LABELS_EVENT, onLabels);
    return () => window.removeEventListener(BREADCRUMB_LABELS_EVENT, onLabels);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "[" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isShortcutSuppressed(event.target)
      ) {
        return;
      }
      event.preventDefault();
      setSidebarCollapsed((collapsed) => !collapsed);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    setReviewingCount(0);
    setReposCount(0);
    if (!canManage) return;
    let active = true;
    let stamp = 0;
    const read = (force: boolean) => {
      const mine = ++stamp;
      const url = scopedPullRequestsUrl(apiBase(), { kind: "workspace" });
      cachedApiJson<unknown>(url, force ? { force: true } : {}).promise.then(
        (data) => {
          if (!active || mine !== stamp) return;
          const parsed = parsePullRequestList(data);
          if (parsed !== null) setReviewingCount(countLiveReviewing(parsed.rows));
        },
        () => {
          // A transient failure or 403 never zeroes a live indicator; only
          // workspace change or losing canManage (effect re-run) resets it.
        },
      );
    };
    read(false);
    const onRefresh = () => read(true);
    window.addEventListener(PULL_REQUESTS_UPDATED_EVENT, onRefresh);
    window.addEventListener("popstate", onRefresh);
    return () => {
      active = false;
      stamp += 1;
      window.removeEventListener(PULL_REQUESTS_UPDATED_EVENT, onRefresh);
      window.removeEventListener("popstate", onRefresh);
    };
  }, [canManage, listUrl]);

  useEffect(() => {
    setReposCount(0);
    if (boot.needsWorkspace === true || boot.supportOnly === true) return;
    let active = true;
    void fetch(`${apiBase()}/api/targets`, { credentials: "same-origin" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!active) return;
        const rows = parseTargets(data);
        if (rows !== null) setReposCount(rows.length);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [boot.needsWorkspace, boot.supportOnly, workspaceRef]);

  function onNavOpenChange(open: boolean): void {
    if (open) openedPathname.current = window.location.pathname;
    setNavOpen(open);
  }

  useEffect(() => {
    setNavOpen(false);
  }, [pathname]);

  // Keep the Sheet modal in sync with the 851px visibility boundary: crossing
  // into desktop must never leave an invisible Sheet locking focus/scroll.
  useEffect(() => {
    if (!navOpen) return;
    const mql = window.matchMedia("(min-width: 851px)");
    const closeOnDesktop = () => {
      if (mql.matches) setNavOpen(false);
    };
    closeOnDesktop();
    mql.addEventListener("change", closeOnDesktop);
    return () => mql.removeEventListener("change", closeOnDesktop);
  }, [navOpen]);

  const applyTheme = useCallback((next: Theme) => {
    setTheme(next);
    document.documentElement.dataset.theme = next;
    persistTheme(next);
  }, []);

  function toggleTheme() {
    applyTheme(theme === "dark" ? "light" : "dark");
  }

  const switchLocale = useCallback(() => {
    localeFormRef.current?.requestSubmit();
  }, []);

  return (
    <WorkspaceBillingProvider boot={boot} workspaceRef={workspaceRefOf(pathname)}>
      <Sheet open={navOpen} onOpenChange={onNavOpenChange}>
        <SidebarProvider
          defaultOpen
          style={{ "--sidebar-width": "214px" } as CSSProperties}
          className="h-svh overflow-hidden print:h-auto print:overflow-visible"
        >
          <a
            href="#content"
            className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-(--radius-control) focus:bg-(--surface-raised) focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-(--text-primary) focus:no-underline"
          >
            {t(boot.locale, "nav.skipToContent")}
          </a>
          <AppSidebar model={{ ...sidebar, reviewingCount, reposCount }} collapsed={sidebarCollapsed} />
          <AppSidebarSheet
            model={{ ...sidebar, reviewingCount, reposCount }}
            onNavigate={() => setNavOpen(false)}
            onCloseAutoFocus={(event) => {
              if (openedPathname.current === window.location.pathname) return;
              // Radix defers its trigger focus into setTimeout(0); suppress it
              // on a route change and land on #main once the trap has unwound.
              event.preventDefault();
              window.setTimeout(() => document.getElementById("main")?.focus(), 0);
            }}
          />
          <SidebarInset
            id="main"
            tabIndex={-1}
            className="h-svh overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring) focus-visible:ring-inset print:h-auto print:overflow-visible"
          >
            <header className="flex h-13 shrink-0 items-center justify-between gap-1 border-b border-(--border-subtle) bg-(--surface-shell) px-2 sm:gap-2 sm:px-4 desktop:h-14">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
                <SheetTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="max-md:min-h-11 max-md:min-w-11 shrink-0 desktop:hidden"
                    aria-label={t(boot.locale, "nav.menuTrigger")}
                  >
                    <Menu aria-hidden="true" />
                  </Button>
                </SheetTrigger>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  data-slot="sidebar-collapse-toggle"
                  className="hidden shrink-0 desktop:inline-flex"
                  aria-label={collapseLabel}
                  aria-expanded={!sidebarCollapsed}
                  title={`${collapseLabel} ([)`}
                  onClick={() => setSidebarCollapsed((open) => !open)}
                >
                  {sidebarCollapsed ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
                </Button>
                <div className="w-36 min-w-0 shrink sm:w-48 md:w-52 lg:w-64 [&_button]:w-full [&_button]:max-w-full">
                  <WorkspaceSwitcher model={switcher} boot={boot} />
                </div>
                {breadcrumb.length > 1 ? (
                  <nav
                    data-slot="topbar-breadcrumb"
                    aria-label={t(boot.locale, "nav.breadcrumbLabel")}
                    // Keep the PR `#N` current crumb on mobile per the 375px
                    // contract; other trails collapse like p1 so the switcher
                    // never squeezes or clips the current crumb.
                    className={`${breadcrumb[breadcrumb.length - 1]?.label.startsWith("#") ? "flex" : "hidden sm:flex"} min-w-0 flex-1 items-center gap-1 overflow-hidden text-xs whitespace-nowrap max-sm:flex-none sm:gap-1.5 md:text-sm`}
                  >
                    {breadcrumb.map((segment, index) => (
                      <Fragment key={`${segment.label}-${index}`}>
                        {index > 0 ? (
                          <span aria-hidden="true" className="hidden shrink-0 text-(--text-faint) sm:inline">
                            /
                          </span>
                        ) : null}
                        {segment.href ? (
                          <a
                            href={segment.href}
                            onClick={(event) => spaClick(segment.href ?? "", event)}
                            className="hidden min-w-0 truncate text-(--text-muted) no-underline hover:text-(--text-primary) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring) sm:block"
                          >
                            {segment.label}
                          </a>
                        ) : (
                          <span
                            aria-current={segment.current ? "page" : undefined}
                            className="max-w-full min-w-0 shrink-0 truncate font-medium text-(--text-primary)"
                          >
                            {segment.label}
                          </span>
                        )}
                      </Fragment>
                    ))}
                  </nav>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-0.5 sm:gap-2">
                {canManage && reviewingCount > 0 ? (
                  <span
                    data-slot="reviewing-pulse"
                    title={t(boot.locale, "nav.reviewingCount", { count: reviewingCount })}
                    className="inline-flex h-7 max-w-24 max-sm:hidden shrink-0 items-center gap-1.5 rounded-(--radius-pill) border border-(--tone-warn-border) bg-(--tone-warn-bg) px-2 text-(length:--typo-label-12-size) font-medium text-(--tone-warn-fg) sm:max-w-none"
                  >
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 animate-pulse rounded-full bg-(--tone-warn-fg) motion-reduce:animate-none"
                    />
                    <span className="hidden truncate tabular-nums sm:inline">
                      {t(boot.locale, "nav.reviewingCount", { count: reviewingCount })}
                    </span>
                  </span>
                ) : null}
                <CommandPalette
                  boot={boot}
                  pathname={pathname}
                  theme={theme}
                  onThemeChange={applyTheme}
                  onSwitchLocale={switchLocale}
                />
                <Button type="button" variant="ghost" size="icon-sm" className="max-md:min-h-11 max-md:min-w-11" onClick={toggleTheme} aria-label={t(boot.locale, "nav.themeToggleAria", { mode: t(boot.locale, theme === "dark" ? "nav.themeDark" : "nav.themeLight"), target: t(boot.locale, theme === "dark" ? "nav.themeLight" : "nav.themeDark") })}>
                  {theme === "dark" ? <Moon aria-hidden="true" /> : <Sun aria-hidden="true" />}
                </Button>
                {boot.login ? (
                  <>
                    <AccountMenu
                      locale={boot.locale}
                      login={boot.login}
                      name={boot.name}
                      languageLabel={navbar.languageLabel}
                      languageTarget={navbar.languageTarget}
                    />
                    {/* Always-mounted so the command palette can submit a locale switch while the menu is closed. */}
                    <form
                      ref={localeFormRef}
                      className="hidden"
                      method="post"
                      action="/dashboard/locale"
                      onSubmit={() => rememberLocaleChoice(navbar.languageTarget)}
                      aria-hidden="true"
                    >
                      <input type="hidden" name="locale" value={navbar.languageTarget} />
                    </form>
                  </>
                ) : (
                  <form
                    className="m-0"
                    method="post"
                    action="/dashboard/locale"
                    onSubmit={() => rememberLocaleChoice(navbar.languageTarget)}
                  >
                    <input type="hidden" name="locale" value={navbar.languageTarget} />
                    <Button type="submit" variant="ghost" size="sm" className="max-md:min-h-11 px-1.5 text-xs sm:px-3 sm:text-sm">
                      {navbar.languageLabel}
                    </Button>
                  </form>
                )}
              </div>
            </header>
            <MobileTopUpStrip />
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-4 pt-2 md:p-6 print:overflow-visible">
              <div
                id="content"
                tabIndex={-1}
                className={`mx-auto w-full ${contentMeasure} outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring) focus-visible:ring-inset`}
              >
                <SupportNotice boot={boot} pathname={pathname} />
                {flashNotice ? (
                  <PageNotice kind={flashNotice.kind} message={t(boot.locale, flashNotice.key)} />
                ) : null}
                {children}
              </div>
            </div>
          </SidebarInset>
        </SidebarProvider>
      </Sheet>
      <TopUpCreditsModal />
    </WorkspaceBillingProvider>
  );
}

export function Layout({ boot, pathname, flash: bootFlash, children }: LayoutProps) {
  const route = matchSpaRoute(pathname);
  const [flash, setFlash] = useState(bootFlash);
  const shownOn = useRef(pathname);
  useLayoutEffect(() => {
    if (shownOn.current === pathname) return;
    shownOn.current = pathname;
    setFlash(null);
  }, [pathname]);
  const announcedOn = useRef(pathname);
  const page = route?.page ?? null;
  const face = documentFaceOf(boot);
  useLayoutEffect(() => {
    document.documentElement.lang = boot.locale === "zh_CN" ? "zh-CN" : "en";
    document.title = pageDocumentTitle(boot.locale, page, face);
    if (announcedOn.current === pathname) return;
    announcedOn.current = pathname;
    document.getElementById("main")?.focus();
  }, [pathname, boot.locale, page, face]);
  if (route?.page === "login" || route?.page === "home") {
    return <LoginChrome>{children}</LoginChrome>;
  }
  return (
    <WorkspaceMembershipsProvider boot={boot}>
      <DashboardChrome boot={boot} pathname={pathname} flash={flash}>
        {children}
      </DashboardChrome>
    </WorkspaceMembershipsProvider>
  );
}
