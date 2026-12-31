import { Fragment, useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { t } from "../../i18n";
import styles from "../pages.module.css";
import { Button } from "@design-system";
import { Logo } from "../components/AppSidebar";
import { otherLocale } from "../shell";
import { rememberLocaleChoice } from "../locale-sync";
import { effectiveTheme, persistTheme, type Theme } from "../theme";
import type { SpaBoot } from "../boot";

export function GitHubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

const RETURN_PATH_BASE = "https://placeholder.invalid";

/**
 * Accepts only a same-origin `/dashboard/...` path (optional query) with no
 * authority, backslash, or dot segments — mirrors the server's safeReturnPath
 * so the login POST cannot be turned into an open redirect.
 */
function safeLoginReturnTo(search: string): string | null {
  const raw = new URLSearchParams(search).get("return_to");
  if (raw === null || raw.length === 0 || raw.length > 512) return null;
  if (raw.includes("//") || raw.includes("\\")) return null;
  const queryAt = raw.indexOf("?");
  const rawPath = queryAt === -1 ? raw : raw.slice(0, queryAt);
  if (rawPath === "/dashboard/logout" || rawPath.startsWith("/dashboard/logout/")) return null;
  if (rawPath !== "/dashboard" && !rawPath.startsWith("/dashboard/")) return null;
  for (const segment of rawPath.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === "." || decoded === ".." || decoded.includes("\\") || decoded.includes("/")) {
      return null;
    }
  }
  let url: URL;
  try {
    url = new URL(raw, RETURN_PATH_BASE);
  } catch {
    return null;
  }
  if (url.origin !== RETURN_PATH_BASE) return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.pathname !== rawPath) return null;
  if (url.pathname !== "/dashboard" && !url.pathname.startsWith("/dashboard/")) return null;
  return `${url.pathname}${url.search}`;
}

/**
 * Login landing face (p1 `.lgn`): borderless centered Dawn Brass Hero, 40px
 * brand lockup, gold-dot trust strip and bordered top-right tool buttons.
 * Keeps the GitHub POST form, the signed-in `/dashboard` redirect, and the
 * theme/locale switches intact.
 */
export function LoginPage({ boot }: { boot: SpaBoot }) {
  const locale = boot.locale;
  const [theme, setTheme] = useState<Theme>(() => effectiveTheme());
  const returnTo =
    typeof window === "undefined" ? null : safeLoginReturnTo(window.location.search);
  const loginAction =
    returnTo === null ? "/dashboard/login" : `/dashboard/login?return_to=${encodeURIComponent(returnTo)}`;

  useEffect(() => {
    if (boot.login) window.location.replace(returnTo ?? "/dashboard");
  }, [boot.login, returnTo]);

  function toggleTheme(): void {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    persistTheme(next);
  }

  const trustItems = t(locale, "login.trust")
    .split("·")
    .map((item) => item.trim());

  return (
    <div
      className={`relative flex min-h-svh flex-col items-center justify-center px-5 py-12 text-center text-(--text-primary) ${styles.dawnBrassHero}`}
    >
      <div className="absolute top-4 right-4 flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="icon-sm"
          onClick={toggleTheme}
          aria-label={t(locale, "nav.themeToggleAria", {
            mode: t(locale, theme === "dark" ? "nav.themeDark" : "nav.themeLight"),
            target: t(locale, theme === "dark" ? "nav.themeLight" : "nav.themeDark"),
          })}
        >
          {theme === "dark" ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
        </Button>
        <form
          className="m-0"
          method="post"
          action="/dashboard/locale"
          onSubmit={() => rememberLocaleChoice(otherLocale(locale))}
        >
          <input type="hidden" name="locale" value={otherLocale(locale)} />
          <Button type="submit" variant="outline" size="sm">
            {t(locale, "nav.language")}
          </Button>
        </form>
      </div>
      <div className={`flex w-full max-w-md flex-col items-center ${styles.loginEnter}`}>
        <div className="mb-5 flex items-center justify-center gap-2.5">
          <span className="inline-flex shrink-0 [&_svg]:size-10">
            <Logo />
          </span>
          <span className="text-base font-semibold tracking-tight text-(--text-primary)">
            {t(locale, "nav.brand")}
          </span>
        </div>
        <h1 className="mb-2.5 text-2xl font-semibold tracking-tight text-(--text-primary) sm:text-3xl">
          {t(locale, "login.title")}
        </h1>
        <p className="mb-6 text-sm text-(--text-muted)">{t(locale, "login.description")}</p>
        <form className="w-full max-w-64" method="post" action={loginAction}>
          <Button type="submit" size="lg" className="w-full [&_svg]:size-4">
            <GitHubMark />
            {t(locale, "login.signIn")}
          </Button>
        </form>
        <div className="mt-6 w-full border-t border-(--border-subtle) pt-4 text-center text-xs text-(--text-muted)">
          {trustItems.map((item, index) => (
            <Fragment key={item}>
              {index > 0 ? (
                <>
                  {" "}
                  <span aria-hidden="true" className="text-(--brand-mark-gold)">
                    ·
                  </span>{" "}
                </>
              ) : null}
              <span>{item}</span>
            </Fragment>
          ))}
        </div>
        <p className="mt-3 text-xs leading-relaxed text-(--text-muted)">
          {t(locale, "login.openAccess")}
        </p>
      </div>
    </div>
  );
}
