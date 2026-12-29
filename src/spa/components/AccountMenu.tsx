import { Languages, LogOut } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@design-system";
import { t, type Locale } from "../../i18n";
import { clearQueryCache } from "../query-cache";
import { rememberLocaleChoice } from "../locale-sync";

export function AccountMenu({
  locale,
  login,
  name,
  languageLabel,
  languageTarget,
  registerLocaleForm,
}: {
  locale: Locale;
  login: string;
  name: string | null;
  languageLabel?: string;
  languageTarget?: Locale;
  registerLocaleForm?: (node: HTMLFormElement | null) => void;
}) {
  const displayName = name !== null && name.trim() !== "" ? name : login;
  const initials = login.slice(0, 2).toUpperCase();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-slot="account-menu-trigger"
          aria-label={t(locale, "nav.accountMenuAria")}
          title={displayName}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-(--border-strong) bg-(--surface-inset) text-xs font-semibold text-(--text-primary) outline-none transition-colors duration-(--duration-fast) ease-(--ease-in-out) hover:border-(--tone-accent-fg) focus-visible:ring-2 focus-visible:ring-(--focus-ring)"
        >
          {initials}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={6}
        data-slot="account-menu-content"
        className="w-56 rounded-(--radius-control) border-(--border-default) bg-popover p-1.5 text-popover-foreground shadow-(--shadow-pop)"
      >
        <div data-slot="account-menu-identity" className="mb-1 border-b border-(--border-subtle) px-2 py-2">
          <div className="truncate text-sm font-semibold text-(--text-primary)">{displayName}</div>
          <div className="truncate text-xs text-(--text-muted)">@{login}</div>
        </div>
        {languageLabel !== undefined && languageTarget !== undefined ? (
          <form
            ref={registerLocaleForm}
            className="m-0"
            method="post"
            action="/dashboard/locale"
            onSubmit={() => rememberLocaleChoice(languageTarget)}
          >
            <input type="hidden" name="locale" value={languageTarget} />
            <DropdownMenuItem asChild>
              <button
                type="submit"
                data-slot="account-menu-language"
                className="flex w-full items-center gap-2"
              >
                <Languages aria-hidden="true" />
                <span>{languageLabel}</span>
              </button>
            </DropdownMenuItem>
          </form>
        ) : null}
        <DropdownMenuItem asChild>
          <a
            href="/dashboard/logout"
            data-slot="account-menu-logout"
            aria-label={t(locale, "nav.logout")}
            onClick={() => clearQueryCache()}
            className="text-(--tone-danger-fg)"
          >
            <LogOut aria-hidden="true" />
            <span>{t(locale, "nav.logout")}</span>
          </a>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
