import { useState } from "react";
import { Moon, Sun } from "lucide-react";
import { Button } from "@design-system";
import { t } from "../../i18n";
import heroArtwork from "../assets/hero-navy-gold.webp";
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
          <img
            src={heroArtwork}
            alt={t(locale, "home.artworkAlt")}
            width={1248}
            height={832}
            className="mt-4 w-full max-w-2xl rounded-(--radius-control) border border-(--border-subtle)"
          />
        </div>
      </main>
    </div>
  );
}
