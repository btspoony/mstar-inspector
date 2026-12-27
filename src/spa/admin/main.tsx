import {
  StrictMode,
  Suspense,
  lazy,
  createElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type MouseEvent,
} from "react";
import { createRoot } from "react-dom/client";
import { Moon, Sun } from "lucide-react";
import "../styles/fonts.css";
import "../styles/tokens.css";
import "../styles/shadcn-theme.css";
import { t, type Locale } from "../../i18n";
import { otherLocale } from "../shell";
import { readBoot } from "../boot";
import { bootstrapSpa } from "../bootstrap";
import { rememberLocaleChoice } from "../locale-sync";
import { effectiveTheme, persistTheme, type Theme } from "../theme";
import { PageSkeleton } from "../components/state/PageSkeleton";
import { ADMIN_PAGES, type AdminPageId } from "./pages";

// Every console screen is its own chunk: the shell paints first, then the
// addressed screen's code arrives.
const FlagsPage = lazy(() =>
  import("./FlagsPage").then((module) => ({ default: module.FlagsPage })),
);
const RuntimePage = lazy(() =>
  import("./RuntimePage").then((module) => ({ default: module.RuntimePage })),
);
const WorkspacesPage = lazy(() =>
  import("./WorkspacesPage").then((module) => ({ default: module.WorkspacesPage })),
);
const BotsPage = lazy(() =>
  import("./BotsPage").then((module) => ({ default: module.BotsPage })),
);
const UsagePage = lazy(() =>
  import("./UsagePage").then((module) => ({ default: module.UsagePage })),
);
const QuotaVersionsPage = lazy(() =>
  import("./QuotaVersionsPage").then((module) => ({ default: module.QuotaVersionsPage })),
);
const UsersPage = lazy(() =>
  import("./UsersPage").then((module) => ({ default: module.UsersPage })),
);
const SupportGrantsPage = lazy(() =>
  import("./SupportGrantsPage").then((module) => ({ default: module.SupportGrantsPage })),
);
const OpsKeysPage = lazy(() =>
  import("./OpsKeysPage").then((module) => ({ default: module.OpsKeysPage })),
);
const DataUpgradePage = lazy(() =>
  import("./DataUpgradePage").then((module) => ({ default: module.DataUpgradePage })),
);

const SCREENS: Record<AdminPageId, ComponentType<{ locale: Locale }>> = {
  flags: FlagsPage,
  runtime: RuntimePage,
  workspaces: WorkspacesPage,
  bots: BotsPage,
  usage: UsagePage,
  "quota-versions": QuotaVersionsPage,
  users: UsersPage,
  "support-grants": SupportGrantsPage,
  "ops-keys": OpsKeysPage,
  "data-upgrades": DataUpgradePage,
};

function useAdminPathname(): string {
  const [pathname, setPathname] = useState(() => window.location.pathname);
  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  return pathname;
}

/**
 * Console navigation keeps the document: push the console address, then fire
 * the same synthetic `popstate` the dashboard router fires, so both routers
 * observe one navigation contract. Modified and middle clicks stay native.
 */
function adminNavigate(href: string, event: MouseEvent<HTMLAnchorElement>): void {
  if (event.defaultPrevented) return;
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const url = new URL(href, window.location.origin);
  if (url.origin !== window.location.origin || !url.pathname.startsWith("/_internal_admin")) return;
  event.preventDefault();
  if (url.pathname === window.location.pathname) return;
  window.history.pushState(null, "", href);
  window.dispatchEvent(new window.PopStateEvent("popstate"));
}

export function App() {
  const boot = readBoot();
  const locale = boot.locale;
  const pathname = useAdminPathname();
  const [theme, setTheme] = useState<Theme>(() => effectiveTheme());
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  function toggleTheme(): void {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    persistTheme(next);
  }

  const segment = pathname.split("/").filter(Boolean)[1];
  const page =
    ADMIN_PAGES.find((entry) => entry.id === segment) ?? ADMIN_PAGES[0];
  const announcedOn = useRef(page.id);
  useLayoutEffect(() => {
    if (announcedOn.current === page.id) return;
    announcedOn.current = page.id;
    document.getElementById("main")?.focus();
  }, [page.id]);

  return (
    <div className="admin">
      <header className="admin-header border-b border-(--border-default)">
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div>
            <h1>{t(locale, "admin.header.title")}</h1>
            <p className="muted">{boot.login ?? t(locale, "admin.header.signedOut")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <a href="/dashboard" className="whitespace-nowrap shrink-0">{t(locale, "admin.header.dashboardLink")}</a>
            <form
              className="m-0 shrink-0"
              method="post"
              action="/dashboard/locale"
              onSubmit={() => rememberLocaleChoice(otherLocale(locale))}
            >
              <input type="hidden" name="locale" value={otherLocale(locale)} />
              <button type="submit" className="admin-locale-switch whitespace-nowrap shrink-0">
                {t(locale, "nav.language")}
              </button>
            </form>
            <button
              type="button"
              data-slot="admin-theme-toggle"
              className="admin-locale-switch shrink-0"
              onClick={toggleTheme}
              aria-label={t(locale, "nav.themeToggleAria", {
                mode: t(locale, theme === "dark" ? "nav.themeDark" : "nav.themeLight"),
                target: t(locale, theme === "dark" ? "nav.themeLight" : "nav.themeDark"),
              })}
            >
              {theme === "dark" ? <Moon aria-hidden="true" /> : <Sun aria-hidden="true" />}
            </button>
          </div>
        </div>
      </header>
      <nav className="admin-nav">
        {ADMIN_PAGES.map((entry) => (
          <a
            key={entry.id}
            href={`/_internal_admin/${entry.id}`}
            aria-current={entry.id === page.id ? "page" : undefined}
            onClick={(event) => adminNavigate(`/_internal_admin/${entry.id}`, event)}
          >
            {t(locale, entry.labelKey)}
          </a>
        ))}
      </nav>
      <main
        id="main"
        tabIndex={-1}
        className="admin-main rounded-(--radius-container) border border-(--border-default) outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring) focus-visible:ring-inset"
      >
        <Suspense fallback={<PageSkeleton locale={locale} kind="table" />}>
          {createElement(SCREENS[page.id], { locale })}
        </Suspense>
      </main>
    </div>
  );
}

const root = typeof document === "undefined" ? null : document.getElementById("root");
if (root) {
  void bootstrapSpa(root, readBoot().locale, "admin", (element) => {
    createRoot(element).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  });
}
