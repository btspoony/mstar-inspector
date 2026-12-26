import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Menu, Moon, Sun } from "lucide-react";
import { Button, Sheet, SheetTrigger, SidebarInset, SidebarProvider } from "@design-system";
import { t } from "../i18n";
import type { SpaBoot } from "./boot";
import { AppSidebar, AppSidebarSheet, MobileTopUpStrip } from "./components/AppSidebar";
import { WorkspaceSwitcher } from "./components/WorkspaceSwitcher";
import { SupportNotice } from "./components/SupportNotice";
import { TopUpCreditsModal } from "./components/TopUpCreditsModal";
import type { FlashKind } from "./flash";
import { PageNotice } from "./pages/PageNotice";
import { documentFaceOf, pageDocumentTitle } from "./document-title";
import { matchSpaRoute, workspaceRefOf } from "./routes";
import { clearQueryCache } from "./query-cache";
import { buildNavbarModel, buildSidebarModel, buildWorkspaceSwitcherModel } from "./shell";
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

type Theme = "light" | "dark";

const THEME_STORAGE_KEY = "mstar.dashboard.theme";

function storedTheme(): Theme | null {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : null;
  } catch {
    return null;
  }
}

function effectiveTheme(): Theme {
  return storedTheme() ?? "dark";
}

function LoginChrome({ children }: { children: ReactNode }) {
  return <div className="min-h-svh bg-(--surface-page) text-(--text-primary) font-sans">{children}</div>;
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
  const openedPathname = useRef(pathname);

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
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
    }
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
          <AppSidebar model={sidebar} />
          <AppSidebarSheet
            model={sidebar}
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
            <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-(--border-subtle) bg-(--surface-shell) px-4">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <SheetTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="md:hidden"
                    aria-label={t(boot.locale, "nav.menuTrigger")}
                  >
                    <Menu aria-hidden="true" />
                  </Button>
                </SheetTrigger>
                <WorkspaceSwitcher model={switcher} boot={boot} />
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={toggleTheme} aria-label={t(boot.locale, "nav.themeToggleAria", { mode: t(boot.locale, theme === "dark" ? "nav.themeDark" : "nav.themeLight"), target: t(boot.locale, theme === "dark" ? "nav.themeLight" : "nav.themeDark") })}>
                  {theme === "dark" ? <Moon aria-hidden="true" /> : <Sun aria-hidden="true" />}
                </Button>
                <form className="m-0" method="post" action="/dashboard/locale">
                  <input type="hidden" name="locale" value={navbar.languageTarget} />
                  <Button type="submit" variant="ghost" size="sm">
                    {navbar.languageLabel}
                  </Button>
                </form>
                {navbar.accountLabel ? (
                  <span className="hidden max-w-48 truncate text-sm text-muted-foreground sm:inline">{navbar.accountLabel}</span>
                ) : null}
                {boot.login ? (
                  <Button asChild variant="ghost" size="sm">
                    <a href="/dashboard/logout" onClick={() => clearQueryCache()}>
                      {navbar.logoutLabel}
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
                className={`mx-auto w-full outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring) focus-visible:ring-inset ${!proseFace && (page === "repos" || page === "apps" || page === "members" || page === "bots") ? "max-w-[1200px]" : "max-w-[960px]"}`}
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
