import { useState } from "react";
import { Check, Moon, Sun } from "lucide-react";
import { Button } from "@design-system";
import { t } from "../../i18n";
import type { SpaBoot } from "../boot";
import { Logo } from "../components/AppSidebar";
import { otherLocale } from "../shell";

type Theme = "light" | "dark";

const THEME_STORAGE_KEY = "mstar.dashboard.theme";

function storedTheme(): Theme {
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return value === "light" || value === "dark" ? value : "dark";
  } catch {
    return "dark";
  }
}

export function HomePage({ boot }: { boot: SpaBoot }) {
  const locale = boot.locale;
  const [theme, setTheme] = useState<Theme>(storedTheme);

  function toggleTheme(): void {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Storage can be unavailable in private contexts; the toggle still applies.
    }
  }

  return (
    <div data-slot="home-hero" className="flex min-h-svh flex-col bg-(--surface-page) text-(--text-primary)">
      <header className="flex items-center justify-end gap-2 px-6 py-4">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={toggleTheme}
          aria-label={t(locale, "nav.themeToggleAria", {
            mode: t(locale, theme === "dark" ? "nav.themeDark" : "nav.themeLight"),
            target: t(locale, theme === "dark" ? "nav.themeLight" : "nav.themeDark"),
          })}
        >
          {theme === "dark" ? <Moon aria-hidden="true" /> : <Sun aria-hidden="true" />}
        </Button>
        <form className="m-0" method="post" action="/dashboard/locale">
          <input type="hidden" name="locale" value={otherLocale(locale)} />
          <Button type="submit" variant="ghost" size="sm">
            {t(locale, "nav.language")}
          </Button>
        </form>
      </header>
      <main className="flex flex-1 items-center justify-center px-6 pb-16">
        <div className="flex w-full max-w-3xl flex-col items-center gap-6 text-center">
          <div className="flex items-center gap-3">
            <Logo />
            <h1 className="text-2xl font-semibold tracking-tight">{t(locale, "nav.brand")}</h1>
          </div>
          <p className="max-w-2xl text-base text-(--text-secondary)">{t(locale, "home.subtitle")}</p>
          <Button asChild size="lg">
            <a href="/dashboard">{t(locale, "home.enterDashboard")}</a>
          </Button>
          <div
            data-slot="home-hero-preview"
            aria-hidden="true"
            className="mt-4 w-full max-w-xl overflow-hidden rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) text-left shadow-(--shadow-card)"
          >
            <div className="flex items-center justify-between border-b border-(--border-subtle) bg-(--surface-shell) px-5 py-3">
              <div className="flex items-center gap-1.5">
                <span className="size-2 rounded-(--radius-pill) bg-(--border-strong)" />
                <span className="size-2 rounded-(--radius-pill) bg-(--border-strong)" />
                <span className="size-2 rounded-(--radius-pill) bg-(--brand-mark-gold)" />
              </div>
              <span className="font-mono text-xs text-(--text-muted)">PR 418</span>
            </div>
            <div className="p-6">
              <div className="flex items-center justify-between gap-4">
                <div className="flex items-baseline gap-3">
                  <span
                    data-slot="home-hero-score"
                    className="text-5xl font-semibold tracking-tight text-(--text-primary)"
                  >
                    94
                  </span>
                  <span className="font-mono text-sm text-(--text-muted)">/ 100</span>
                </div>
                <div className="flex items-center gap-3">
                  <span className="inline-flex items-center gap-1.5 rounded-(--radius-pill) border border-(--tone-success-border) bg-(--tone-success-bg) px-3 py-1 text-xs font-medium text-(--tone-success-fg)">
                    <Check className="size-3.5" />
                    80
                  </span>
                  <span className="flex size-11 items-center justify-center rounded-(--radius-control) border border-(--tone-accent-border) bg-(--tone-accent-bg) text-(--brand-mark-gold)">
                    <svg viewBox="0 0 24 24" className="size-6" fill="currentColor">
                      <path d="M12 2l2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4L12 2z" />
                    </svg>
                  </span>
                </div>
              </div>
              <div className="mt-5 h-1.5 w-full overflow-hidden rounded-(--radius-pill) bg-(--surface-inset)">
                <div className="h-full w-11/12 rounded-(--radius-pill) bg-(--tone-accent-solid)" />
              </div>
              <div className="mt-5 flex items-center justify-between gap-4 border-t border-(--border-subtle) pt-4">
                <div className="flex items-center gap-2">
                  <span className="size-2 rounded-(--radius-pill) bg-(--tone-success-fg)" />
                  <span className="h-1.5 w-12 rounded-(--radius-pill) bg-(--border-default)" />
                </div>
                <div className="flex items-center gap-2">
                  <span className="size-2 rounded-(--radius-pill) bg-(--brand-mark-gold)" />
                  <span className="h-1.5 w-10 rounded-(--radius-pill) bg-(--border-default)" />
                </div>
                <div className="flex items-center gap-2">
                  <span className="size-2 rounded-(--radius-pill) bg-(--tone-accent-fg)" />
                  <span className="h-1.5 w-14 rounded-(--radius-pill) bg-(--border-default)" />
                </div>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
