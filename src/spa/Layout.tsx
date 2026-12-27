import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { LogOut, Menu, Moon, PanelLeftClose, PanelLeftOpen, Sun } from "lucide-react";
import { Button, Sheet, SheetTrigger, SidebarInset, SidebarProvider } from "@design-system";
import { t } from "../i18n";
import type { SpaBoot } from "./boot";
import { AppSidebar, AppSidebarSheet, MobileTopUpStrip } from "./components/AppSidebar";
import { WorkspaceSwitcher } from "./components/WorkspaceSwitcher";
import { SupportNotice } from "./components/SupportNotice";
import { TopUpCreditsModal } from "./components/TopUpCreditsModal";
import type { FlashKind } from "./flash";
import { PageNotice } from "./pages/PageNotice";
import { parsePullRequestList } from "./pages/data";
import { documentFaceOf, pageDocumentTitle } from "./document-title";
import { matchSpaRoute, workspaceRefOf } from "./routes";
import { cachedApiJson, clearQueryCache } from "./query-cache";
import {
  buildBreadcrumbModel,
  buildNavbarModel,
  buildSidebarModel,
  buildWorkspaceSwitcherModel,
  countLiveReviewing,
  LOCATION_UPDATED_EVENT,
  PULL_REQUESTS_UPDATED_EVENT,
  workspaceMembershipForRef,
} from "./shell";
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

function LoginChrome({ children }: { children: ReactNode }) {
  return <div className="min-h-svh bg-(--surface-page) text-(--text-primary) font-sans">{children}</div>;
}

function isEditingElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  const editable = target.getAttribute("contenteditable");
  return (
    (target as HTMLElement).isContentEditable === true ||
    (editable !== null && editable !== "false") ||
    target.closest('[contenteditable]:not([contenteditable="false"])') !== null
  );
}

function isBracketIgnored(target: EventTarget | null): boolean {
  if (isEditingElement(target) || isEditingElement(document.activeElement)) return true;
  return document.querySelector('[role="dialog"], [role="alertdialog"], [data-slot="sheet-content"]') !== null;
}

function DashboardChrome({ boot, pathname, flash, children }: LayoutProps) {
  const sidebar = buildSidebarModel(boot, pathname);
  const page = matchSpaRoute(pathname)?.page ?? null;
  const proseFace = boot.needsWorkspace === true || boot.supportOnly === true;
  const memberships = useLiveMemberships(boot);
  const switcher = buildWorkspaceSwitcherModel({ ...boot, memberships }, pathname);
  const navbar = buildNavbarModel(boot);
  const flashNotice = flash === null ? null : FLASH_NOTICE[flash];
  const [theme, setTheme] = useState<Theme>(effectiveTheme);
  const [navOpen, setNavOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [search, setSearch] = useState(() => (typeof window === "undefined" ? "" : window.location.search));
  const [reviewingCount, setReviewingCount] = useState(0);
  const openedPathname = useRef(pathname);

  const workspaceRef = workspaceRefOf(pathname);
  const membership = workspaceMembershipForRef(
    { ...boot, memberships },
    workspaceRef ?? boot.workspaceRef ?? null,
  );
  const canManage = membership?.role === "owner" || membership?.role === "admin";
  const breadcrumb = buildBreadcrumbModel(boot.locale, pathname, search);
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
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "[" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isBracketIgnored(event.target)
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
    if (!canManage) return;
    let active = true;
    let stamp = 0;
    const read = (force: boolean) => {
      const mine = ++stamp;
      const url = `${apiBase()}/api/pull-requests`;
      cachedApiJson<unknown>(url, force ? { force: true } : {}).promise.then(
        (data) => {
          if (!active || mine !== stamp) return;
          const parsed = parsePullRequestList(data);
          setReviewingCount(parsed === null ? 0 : countLiveReviewing(parsed.rows));
        },
        () => {
          if (active && mine === stamp) setReviewingCount(0);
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
  }, [canManage, workspaceRef]);

  function onNavOpenChange(open: boolean): void {
    if (open) openedPathname.current = window.location.pathname;
    setNavOpen(open);
  }

  useEffect(() => {
    setNavOpen(false);
  }, [pathname]);

  // Keep the Sheet modal in sync with the md: visibility boundary: crossing
  // into desktop must never leave an invisible Sheet locking focus/scroll.
  useEffect(() => {
    if (!navOpen) return;
    const mql = window.matchMedia("(min-width: 768px)");
    const closeOnDesktop = () => {
      if (mql.matches) setNavOpen(false);
    };
    closeOnDesktop();
    mql.addEventListener("change", closeOnDesktop);
    return () => mql.removeEventListener("change", closeOnDesktop);
  }, [navOpen]);

  function toggleTheme() {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    persistTheme(next);
  }

  return (
    <WorkspaceBillingProvider boot={boot} workspaceRef={workspaceRefOf(pathname)}>
      <Sheet open={navOpen} onOpenChange={onNavOpenChange}>
        <SidebarProvider
          defaultOpen
          style={{ "--sidebar-width": "220px" } as CSSProperties}
          className="h-svh overflow-hidden print:h-auto print:overflow-visible"
        >
          <a
            href="#content"
            className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-(--radius-control) focus:bg-(--surface-raised) focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-(--text-primary) focus:no-underline"
          >
            {t(boot.locale, "nav.skipToContent")}
          </a>
          <AppSidebar model={{ ...sidebar, reviewingCount }} collapsed={sidebarCollapsed} />
          <AppSidebarSheet
            model={{ ...sidebar, reviewingCount }}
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
            <header className="flex h-11 shrink-0 items-center justify-between gap-1 border-b border-(--border-subtle) bg-(--surface-shell) px-2 sm:gap-2 sm:px-4">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
                <SheetTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="shrink-0 md:hidden"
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
                  className="hidden shrink-0 md:inline-flex"
                  aria-label={collapseLabel}
                  aria-expanded={!sidebarCollapsed}
                  title={`${collapseLabel} ([)`}
                  onClick={() => setSidebarCollapsed((open) => !open)}
                >
                  {sidebarCollapsed ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
                </Button>
                <div className="w-20 min-w-0 shrink sm:w-32 md:w-28 lg:w-48 xl:w-64 [&_button]:w-full [&_button]:max-w-full">
                  <WorkspaceSwitcher model={switcher} boot={boot} />
                </div>
                <nav
                  data-slot="topbar-breadcrumb"
                  aria-label={t(boot.locale, "nav.breadcrumbLabel")}
                  className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-xs whitespace-nowrap sm:gap-1.5 md:text-sm"
                >
                  {breadcrumb.map((segment, index) => (
                    <Fragment key={`${segment.label}-${index}`}>
                      {index > 0 ? (
                        <span aria-hidden="true" className="shrink-0 text-(--text-faint)">
                          /
                        </span>
                      ) : null}
                      {segment.href ? (
                        <a
                          href={segment.href}
                          onClick={(event) => spaClick(segment.href ?? "", event)}
                          className="min-w-0 truncate text-(--text-muted) no-underline hover:text-(--text-primary) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring)"
                        >
                          {segment.label}
                        </a>
                      ) : (
                        <span
                          aria-current={segment.current ? "page" : undefined}
                          className="min-w-0 truncate font-medium text-(--text-primary)"
                        >
                          {segment.label}
                        </span>
                      )}
                    </Fragment>
                  ))}
                </nav>
              </div>
              <div className="flex shrink-0 items-center gap-0.5 sm:gap-2">
                {canManage && reviewingCount > 0 ? (
                  <span
                    data-slot="reviewing-pulse"
                    title={t(boot.locale, "nav.reviewingCount", { count: reviewingCount })}
                    className="inline-flex max-w-24 shrink-0 items-center gap-1 text-xs text-(--tone-accent-fg) sm:max-w-none sm:gap-1.5"
                  >
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 animate-pulse rounded-full bg-(--tone-accent-solid) motion-reduce:animate-none"
                    />
                    <span className="truncate tabular-nums sm:hidden">
                      {t(boot.locale, "nav.reviewingShort", { count: reviewingCount })}
                    </span>
                    <span className="hidden truncate tabular-nums sm:inline">
                      {t(boot.locale, "nav.reviewingCount", { count: reviewingCount })}
                    </span>
                  </span>
                ) : null}
                <Button type="button" variant="ghost" size="sm" className="px-1.5 has-[>svg]:px-1.5 sm:px-3 sm:has-[>svg]:px-2.5" onClick={toggleTheme} aria-label={t(boot.locale, "nav.themeToggleAria", { mode: t(boot.locale, theme === "dark" ? "nav.themeDark" : "nav.themeLight"), target: t(boot.locale, theme === "dark" ? "nav.themeLight" : "nav.themeDark") })}>
                  {theme === "dark" ? <Moon aria-hidden="true" /> : <Sun aria-hidden="true" />}
                </Button>
                <form
                  className="m-0"
                  method="post"
                  action="/dashboard/locale"
                  onSubmit={() => rememberLocaleChoice(navbar.languageTarget)}
                >
                  <input type="hidden" name="locale" value={navbar.languageTarget} />
                  <Button type="submit" variant="ghost" size="sm" className="px-1.5 text-xs sm:px-3 sm:text-sm">
                    {navbar.languageLabel}
                  </Button>
                </form>
                {navbar.accountLabel ? (
                  <span className="hidden max-w-48 truncate text-sm text-muted-foreground xl:inline">{navbar.accountLabel}</span>
                ) : null}
                {boot.login ? (
                  <Button asChild variant="ghost" size="sm" className="px-1.5 has-[>svg]:px-1.5 sm:px-3 sm:has-[>svg]:px-2.5">
                    <a href="/dashboard/logout" aria-label={navbar.logoutLabel} onClick={() => clearQueryCache()}>
                      <LogOut aria-hidden="true" className="sm:hidden" />
                      <span className="hidden sm:inline">{navbar.logoutLabel}</span>
                    </a>
                  </Button>
                ) : null}
              </div>
            </header>
            <MobileTopUpStrip />
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 md:p-6 print:overflow-visible">
              <div
                id="content"
                tabIndex={-1}
                className={`mx-auto w-full outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring) focus-visible:ring-inset ${!proseFace && (page === "repos" || page === "apps" || page === "members" || page === "bots" || page === "prs" || page === "insights") ? "max-w-[1200px]" : "max-w-[960px]"}`}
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
