import { useState } from "react";
import { Moon, Sun } from "lucide-react";
import { Button } from "@design-system";
import { t } from "../../i18n";
import styles from "../pages.module.css";
import type { SpaBoot } from "../boot";
import { Logo } from "../components/AppSidebar";
import { otherLocale } from "../shell";
import { rememberLocaleChoice } from "../locale-sync";
import { effectiveTheme, persistTheme, type Theme } from "../theme";

const SUMMARY_ITEMS = ["review", "fixPrompt", "insights"] as const;

export function HomePage({ boot }: { boot: SpaBoot }) {
  const locale = boot.locale;
  const [theme, setTheme] = useState<Theme>(() => effectiveTheme());

  function toggleTheme(): void {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    persistTheme(next);
  }

  return (
    <div data-slot="home-hero" className={`flex min-h-svh flex-col text-(--text-primary) ${styles.dawnBrassHero}`}>
      <header className="flex items-center justify-end gap-2 px-6 py-4">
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
      </header>
      <main className="flex flex-1 items-center justify-center px-6 pb-16">
        <div className="flex w-full max-w-3xl flex-col items-center gap-6 text-center">
          <div className="flex items-center gap-3">
            <Logo />
            <span className="text-base font-semibold tracking-tight">{t(locale, "nav.brand")}</span>
          </div>
          <h1 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">{t(locale, "login.title")}</h1>
          <p className="max-w-2xl text-base text-(--text-secondary)">{t(locale, "home.subtitle")}</p>
          <Button asChild size="lg">
            <a href="/dashboard">{t(locale, "home.enterDashboard")}</a>
          </Button>
          <p className="text-xs leading-relaxed text-(--text-muted)">{t(locale, "login.trust")}</p>
          <section
            data-slot="home-summary-card"
            className="mt-4 w-full max-w-3xl rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-6 text-left sm:p-8"
          >
            <h2 className="text-lg font-semibold text-(--text-primary)">
              {t(locale, "home.summary.title")}
            </h2>
            <p className="mt-3 text-sm text-(--text-secondary)">
              {t(locale, "home.summary.description")}
            </p>
            <ul className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-3">
              {SUMMARY_ITEMS.map((item) => (
                <li
                  key={item}
                  className="rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) p-3"
                >
                  <h3 className="text-sm font-semibold text-(--text-primary)">
                    {t(locale, `home.summary.items.${item}.title`)}
                  </h3>
                  <p className="mt-1 text-sm text-(--text-secondary)">
                    {t(locale, `home.summary.items.${item}.body`)}
                  </p>
                </li>
              ))}
            </ul>
          </section>
          <p className="text-xs leading-relaxed text-(--text-muted)">{t(locale, "login.openAccess")}</p>
        </div>
      </main>
    </div>
  );
}
